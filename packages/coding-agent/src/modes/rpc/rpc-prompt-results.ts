/**
 * Prompt completion reporting for RPC mode.
 *
 * Every accepted `prompt`/`abort_and_prompt` that is not answered synchronously
 * with `data.agentInvoked: false` gets exactly one `prompt_result` frame, emitted
 * once all work the prompt caused has settled: local commands, failures, and
 * drops before dispatch report their own outcome without waiting for a run.
 * Prompts that started or joined a run report at its yield (`agent_pause` with
 * `yielded`, or `agent_end`). Hosts correlate on the command `id`.
 *
 * A prompt whose own run started reports that run's yield, even while a steer or
 * follow-up stays queued. A prompt whose message went onto the steer/follow-up
 * queue reports at the first yield after its own message left the queue, and
 * `aborted` once a host queue edit takes that message back.
 */
import { AsyncLocalStorage } from "node:async_hooks";
import { setImmediate as nextImmediate } from "node:timers/promises";
import type { AgentMessage, AgentRouteStop } from "@oh-my-pi/pi-agent-core";
import type { AssistantMessage } from "@oh-my-pi/pi-ai";
import * as AIError from "@oh-my-pi/pi-ai/error";
import { stripRawHttpRequestDiagnostics } from "@oh-my-pi/pi-ai/utils/http-inspector";
import { toError } from "@oh-my-pi/pi-utils";
import { type AgentSessionEvent, PromptDroppedError } from "../../session/agent-session";
import type { CostCapRefusal } from "../../session/cost-gate";
import { InputSessionChangedError } from "../../session/input-lifetime";
import { isSessionSettled, type SessionSettleState } from "../../session/session-settle";
import { rpcBusyCode } from "./rpc-busy-code";
import type { RpcScheduledTurnProbe } from "./rpc-session-settle";
import type { RpcPromptError, RpcPromptResultFrame, RpcPromptStatus } from "./rpc-types";

/** A prompt accepted by RPC mode whose `prompt_result` is still owed; see {@link RpcPromptResults.begin}. */
export interface RpcPromptTicket {
	readonly id: string | undefined;
}

interface RunOutcome {
	status: RpcPromptStatus;
	error?: RpcPromptError;
}

interface InputHookWork {
	parent: RpcPromptTicket;
	admissionOrCompletion: PromiseWithResolvers<void>;
	tasksSettled: boolean;
	running: boolean;
	/** A queued message stays tracked through withdrawal or the yield after delivery. */
	queued: Map<AgentMessage, boolean>;
}

type PromptReport = { agentInvoked: boolean; outcome: RunOutcome } | "input-hook";

interface OpenPrompt {
	/**
	 * Unscoped tickets: the `agent_start` count at acceptance, taken again just before each claim of the prompt's
	 * own run ({@link RpcPromptResults.claiming}); a later start begins a run this prompt may own. Undefined for a
	 * scoped (native) ticket, which observes its own run through the prompt scope.
	 */
	startsAtBegin: number | undefined;
	/** Outcome of the run that carried this prompt's work, once the agent yielded it. */
	ownOutcome?: RunOutcome;
	/** The session admitted the prompt ({@link RpcPromptResults.admitted}); a drop before that never invoked the agent. */
	admitted: boolean;
	/** Hook work contributes to agentInvoked when the input proceeds to another route. */
	inputHook?: RpcPromptTicket;
	/** Hook tickets collect work without writing a wire result of their own. */
	hookWork?: InputHookWork;
	report?: PromptReport;
	/** The prompt's own message on the steer or follow-up queue: the last message `onPromptQueued` reported. */
	queuedMessage?: AgentMessage;
	/** Runs when a host withdraws the prompt’s queued message. */
	onWithdrawn?: () => void;
	/** The agent emitted the queued record, which is distinct from removing it. */
	queuedDelivered?: true;
	/** An extension send from this prompt was accepted before its command handler returned. */
	extensionWorkAccepted?: true;
	detachHold?: Promise<void>;
	/** Settled before the yield that carries its work (see {@link RpcPromptResults.observe}). */
	waiting: boolean;
	/**
	 * This prompt started a run, so its next yield reports it. A prompt that joined a live run
	 * without a tracked message instead reports at the first yield that leaves no queued work.
	 */
	ownRunStarted: boolean;
	/** The cost gate's latest refusal at acceptance; a newer one refused this prompt before dispatch. */
	refusalAtBegin: CostCapRefusal | undefined;
}

/**
 * Correlates accepted prompts with the run that carries their work and emits
 * their `prompt_result`. Fed every session event through {@link observe}.
 *
 * A prompt reports when the agent **yields** its work (`agent_end` with
 * `yielded`), not when the session is done: background jobs may still wake the
 * session later (see {@link RpcSessionSettleWatcher}), which `sessionSettled`
 * on the frame reports.
 *
 * A native (scoped) prompt that starts a run is associated with that run by its execution scope; an unscoped
 * one owns the first run that starts after its last claim of the agent (after its acceptance, when its dispatch
 * reports no claim). Either way neither a late `agent_end` from an earlier run nor a run the agent started while
 * the prompt waited or set up its turn settles it, and it reports that run's yield even while a steer or
 * follow-up stays queued. An unrelated yield cannot settle a command still waiting to submit its input. A queued
 * prompt reports at the first yield after its own message left the queue (other queued input does not delay it),
 * or reports `aborted` when a host queue edit takes its message back (see {@link withdraw}).
 */
export class RpcPromptResults {
	#agentStarts = 0;
	#open = new Map<RpcPromptTicket, OpenPrompt>();
	readonly #promptScope = new AsyncLocalStorage<RpcPromptTicket>();
	#activeAgentPrompt: RpcPromptTicket | undefined;
	readonly #session: SessionSettleState;
	readonly #output: (frame: RpcPromptResultFrame) => void;
	readonly #scheduledTurn: RpcScheduledTurnProbe | undefined;
	readonly #costCapRefusal: (() => CostCapRefusal | undefined) | undefined;
	readonly #isStoppedAttempt: ((message: AssistantMessage) => boolean) | undefined;
	readonly #isQueued: ((message: AgentMessage) => boolean) | undefined;
	readonly #sessionSettled: (() => boolean) | undefined;
	readonly #settledWithoutRun: (() => void) | undefined;
	#refusalAtRunStart: CostCapRefusal | undefined;

	/**
	 * @param session read for queue state and, at report time, the `sessionSettled` predicate.
	 * @param scheduledTurn reports a host-scheduled turn not yet admitted (not settled).
	 * @param hooks.costCapRefusal the session's latest cost-gate refusal; a new one before a prompt's run ends makes its outcome `cost_cap`.
	 * @param hooks.isStoppedAttempt whether the last reply of a run is a failed attempt that a stop ended during its
	 *   wait for a retry; its prompt is aborted.
	 * @param hooks.isQueued whether `message` is still on the steer or follow-up queue; without it, a queued
	 *   prompt's own message is not tracked (see {@link queued}).
	 * @param hooks.sessionSettled reports whether the session is settled when a `prompt_result` is written,
	 *   allowing the settle watcher to mark activity when `false` is reported.
	 * @param hooks.settledWithoutRun a prompt reported without starting a run (refused, aborted before
	 *   dispatch, completed locally, failed, or its queued message taken back): no `agent_end` follows, so
	 *   the host re-checks session settlement here.
	 */
	constructor(
		session: SessionSettleState,
		output: (frame: RpcPromptResultFrame) => void,
		scheduledTurn?: RpcScheduledTurnProbe,
		hooks?: {
			costCapRefusal?: () => CostCapRefusal | undefined;
			isStoppedAttempt?: (message: AssistantMessage) => boolean;
			isQueued?: (message: AgentMessage) => boolean;
			sessionSettled?: () => boolean;
			settledWithoutRun?: () => void;
		},
	) {
		this.#session = session;
		this.#output = output;
		this.#scheduledTurn = scheduledTurn;
		this.#costCapRefusal = hooks?.costCapRefusal;
		this.#isStoppedAttempt = hooks?.isStoppedAttempt;
		this.#isQueued = hooks?.isQueued;
		this.#sessionSettled = hooks?.sessionSettled;
		this.#settledWithoutRun = hooks?.settledWithoutRun;
	}

	/** Open a ticket before the prompt starts any work. Close it with exactly one report or {@link discard}. */
	begin(id: string | undefined, options?: { scoped?: boolean }): RpcPromptTicket {
		const ticket: RpcPromptTicket = { id };
		this.#open.set(ticket, {
			startsAtBegin: options?.scoped ? undefined : this.#agentStarts,
			refusalAtBegin: this.#costCapRefusal?.(),
			admitted: false,
			waiting: false,
			ownRunStarted: false,
		});
		return ticket;
	}

	beginInputHook(ticket: RpcPromptTicket): RpcPromptTicket | undefined {
		const open = this.#open.get(ticket);
		if (!open) return undefined;
		const hook = this.begin(ticket.id, { scoped: true });
		this.#open.get(hook)!.hookWork = {
			parent: ticket,
			admissionOrCompletion: Promise.withResolvers<void>(),
			tasksSettled: false,
			running: false,
			queued: new Map(),
		};
		open.inputHook = hook;
		return hook;
	}

	/** Waits for the first admitted send, or for all sends to settle without reaching admission. */
	waitForInputHookAdmission(ticket: RpcPromptTicket): Promise<void> | undefined {
		return this.#open.get(ticket)?.hookWork?.admissionOrCompletion.promise;
	}

	/** The input handler has returned and every send it started has settled or queued its message. */
	inputHookTasksSettled(ticket: RpcPromptTicket): void {
		const hook = this.#open.get(ticket)?.hookWork;
		if (!hook) return;
		hook.tasksSettled = true;
		hook.admissionOrCompletion.resolve();
		this.#flushReport(hook.parent);
	}

	settleInputHook(ticket: RpcPromptTicket): void {
		const open = this.#open.get(ticket);
		if (!open) return;
		open.report ??= "input-hook";
		this.#flushReport(ticket);
	}

	/** Close a locally consumed input that sent no work and owes no receipt. */
	discard(ticket: RpcPromptTicket): void {
		const hook = this.#open.get(ticket)?.inputHook;
		if (hook) {
			this.#open.get(hook)?.hookWork?.admissionOrCompletion.resolve();
			this.#open.delete(hook);
		}
		this.#open.delete(ticket);
	}

	/** The session admitted the prompt (`PromptOptions.onPromptAdmitted`): a drop from now on invoked the agent. */
	admitted(ticket: RpcPromptTicket): void {
		const open = this.#open.get(ticket);
		if (open) open.admitted = true;
	}

	/**
	 * The prompt is about to claim the agent for its own run (`PromptOptions.onRunClaim`). A claim lets no other run
	 * start first, so its own run is the first to start after the last call: a run the agent started while the prompt
	 * waited for admission or set up its turn is not its outcome, even one that already yielded.
	 */
	claiming(ticket: RpcPromptTicket): void {
		const open = this.#open.get(ticket);
		if (!open) return;
		// A scoped ticket owns only the run its own scope starts after this claim.
		if (open.startsAtBegin === undefined) open.ownRunStarted = false;
		else open.startsAtBegin = this.#agentStarts;
		open.ownOutcome = undefined;
	}

	/**
	 * The prompt pushed `messages` onto the steer or follow-up queue (`PromptOptions.onPromptQueued`);
	 * its own message is the last. It then reports at the first yield after that message left the
	 * queue, or `aborted` when {@link withdraw} sees a queue edit take it back.
	 */
	queued(ticket: RpcPromptTicket, messages: readonly AgentMessage[], onWithdrawn?: () => void): void {
		const open = this.#open.get(ticket);
		const message = messages.at(-1);
		if (open && this.#isQueued && message) {
			if (open.hookWork) {
				open.hookWork.queued.set(message, false);
				open.extensionWorkAccepted = true;
				open.hookWork.admissionOrCompletion.resolve();
				return;
			}
			open.queuedMessage = message;
			open.onWithdrawn = onWithdrawn;
			open.queuedDelivered = undefined;
			open.ownOutcome = undefined;
		}
	}

	observeQueuedInput(messages: readonly AgentMessage[], delivered: boolean, withoutTurn?: true): void {
		for (const [ticket, open] of this.#open) {
			if (open.detachHold) continue;
			const hook = open.hookWork;
			if (hook) {
				for (const message of messages) {
					if (!hook.queued.has(message)) continue;
					if (withoutTurn) open.ownOutcome ??= { status: "completed" };
					if (delivered && !withoutTurn) hook.queued.set(message, true);
					else this.#settleHookMessage(hook, message);
				}
				continue;
			}
			if (!open.queuedMessage || !messages.includes(open.queuedMessage)) continue;
			if (withoutTurn) {
				this.#report(ticket, true, { status: "completed" });
				this.#settledWithoutRun?.();
			} else if (delivered) open.queuedDelivered = true;
			else {
				open.onWithdrawn?.();
				this.dropped(ticket);
			}
		}
	}

	queueExtensionWork(messages: readonly AgentMessage[]): void {
		const ticket = this.#promptScope.getStore();
		if (ticket) this.queued(ticket, messages);
	}

	hasQueuedWork(ticket: RpcPromptTicket): boolean {
		return this.#open.get(ticket)?.queuedMessage !== undefined;
	}

	hasAgentWork(ticket: RpcPromptTicket): boolean {
		const open = this.#open.get(ticket);
		return (
			open !== undefined &&
			(this.#hasStarted(open) || open.queuedMessage !== undefined || open.extensionWorkAccepted === true)
		);
	}

	withPrompt<T>(ticket: RpcPromptTicket, run: () => T): T {
		return this.#promptScope.run(ticket, run);
	}

	trackExtensionAgentWork(task: Promise<unknown>): void {
		const ticket = this.#promptScope.getStore();
		const open = ticket && this.#open.get(ticket);
		if (!open) return;
		void task.then(
			() => {
				open.extensionWorkAccepted = true;
				open.hookWork?.admissionOrCompletion.resolve();
			},
			() => {},
		);
	}

	/**
	 * The prompt's work reached the agent (dispatched or queued). Reports now if
	 * its own run already settled, otherwise at the next terminal `agent_end`.
	 */
	settle(ticket: RpcPromptTicket): void {
		const open = this.#open.get(ticket);
		if (!open) return;
		if (open.detachHold) {
			void open.detachHold.then(() => this.settle(ticket));
			return;
		}
		if (open.ownOutcome) {
			this.#report(ticket, true, open.ownOutcome);
		} else if (
			this.#session.isStreaming ||
			this.#hasStarted(open) ||
			(open.queuedMessage !== undefined && this.#isQueued?.(open.queuedMessage) === true)
		) {
			// Queued into a live run, its own run paused for agent-owned follow-up work (e.g. a retry),
			// or its own message still queued on an idle session (held by an abort).
			open.waiting = true;
			open.ownRunStarted = this.#hasStarted(open);
		} else {
			// Idle with no run started since acceptance or its claim: the cost gate refused the work, or an
			// abort won the race before it reached the agent. A prompt that reports its
			// own drop goes through `dropped()` instead.
			this.#report(ticket, true, this.#costCapOutcome(open.refusalAtBegin) ?? { status: "aborted" });
			this.#settledWithoutRun?.();
		}
	}

	/**
	 * The prompt was dropped before a run carried it: `aborted`, or `cost_cap` when
	 * the cost gate refused its own dispatch. A run that starts or yields later is
	 * not its outcome. It invoked the agent only if the session had admitted it.
	 */
	dropped(ticket: RpcPromptTicket, refusal?: CostCapRefusal): void {
		const open = this.#open.get(ticket);
		if (!open) return;
		this.#report(ticket, open.admitted, refusal === undefined ? { status: "aborted" } : costCapOutcome(refusal));
		this.#settledWithoutRun?.();
	}

	/** A stale send refused before delivery does not replace an earlier run's outcome. */
	refuseStaleSend(ticket: RpcPromptTicket): void {
		if (this.#open.get(ticket)?.ownOutcome) this.settle(ticket);
		else this.dropped(ticket);
	}

	/** The prompt was handled locally without an agent turn. */
	completeLocal(ticket: RpcPromptTicket): void {
		this.#report(ticket, false, { status: "completed" });
		this.#settledWithoutRun?.();
	}

	/** The prompt failed before reaching the agent; `code` classifies the failure when one applies. */
	fail(ticket: RpcPromptTicket, message: string, code?: RpcPromptError["code"]): void {
		const error: RpcPromptError = { message, retryable: false };
		if (code) error.code = code;
		this.#report(ticket, false, { status: "error", error });
		this.#settledWithoutRun?.();
	}

	/**
	 * Hold receipts for work the switch is about to discard. The restored agent can
	 * emit events before the switch commits, but its yields belong to other work.
	 */
	holdDetachedWork() {
		const held = Promise.withResolvers<void>();
		const detached: RpcPromptTicket[] = [];
		for (const [ticket, open] of this.#open) {
			if (
				open.waiting ||
				ticket === this.#activeAgentPrompt ||
				open.queuedMessage !== undefined ||
				open.extensionWorkAccepted === true
			) {
				open.detachHold = held.promise;
				detached.push(ticket);
				// The switch already stopped the old run. Only undelivered queue entries
				// can return on rollback.
				if (open.hookWork) this.#abortHookRun(open, open.hookWork);
			}
		}
		const release = () => {
			for (const ticket of detached) {
				const open = this.#open.get(ticket);
				if (open?.detachHold !== held.promise) continue;
				open.detachHold = undefined;
				this.#flushReport(open.hookWork?.parent ?? ticket);
			}
			held.resolve();
		};
		return {
			abort: () => {
				for (const ticket of detached) {
					const open = this.#open.get(ticket);
					if (!open) continue;
					if (open.hookWork) this.#detachHookWork(open, open.hookWork);
					else if (open.waiting) this.#report(ticket, true, { status: "aborted" });
					else open.ownOutcome ??= { status: "aborted" };
				}
				release();
			},
			release,
		};
	}

	/** Abort open prompts after a transition that detaches their run. */
	abortOpen(): void {
		for (const [ticket, open] of this.#open) {
			if (open.hookWork) this.#detachHookWork(open, open.hookWork);
			else if (open.waiting) this.#report(ticket, true, { status: "aborted" });
			else if (this.#hasStarted(open) || open.queuedMessage || open.extensionWorkAccepted)
				open.ownOutcome ??= { status: "aborted" };
		}
	}

	/** The session has disposed its agent and can no longer deliver queued work or send events. */
	async close(): Promise<void> {
		for (const open of this.#open.values()) {
			open.detachHold = undefined;
			if (open.hookWork) {
				open.hookWork.tasksSettled = true;
				this.#detachHookWork(open, open.hookWork);
			}
		}
		for (const [ticket, open] of this.#open) {
			if (!open.hookWork) this.#report(ticket, true, open.ownOutcome ?? { status: "aborted" });
		}
		// Drain receipt callbacks before the output writer stops accepting frames.
		await nextImmediate();
	}

	/**
	 * Run a host queue edit (`remove_queued_message`, `abort_and_restore_queue`). Every prompt whose
	 * own queued message the edit took back reports `aborted`: the agent never read that message,
	 * so no run reports it.
	 */
	withdraw<T>(edit: () => T): T {
		const queued: [RpcPromptTicket, AgentMessage][] = [];
		for (const [ticket, open] of this.#open) {
			if (open.queuedMessage && this.#isQueued?.(open.queuedMessage)) queued.push([ticket, open.queuedMessage]);
			for (const [message, delivered] of open.hookWork?.queued ?? []) {
				if (!delivered && this.#isQueued?.(message)) queued.push([ticket, message]);
			}
		}
		const result = edit();
		let withdrawn = false;
		for (const [ticket, message] of queued) {
			if (this.#isQueued?.(message)) continue;
			const open = this.#open.get(ticket);
			if (!open) continue;
			if (open.hookWork) this.#settleHookMessage(open.hookWork, message);
			else {
				open.onWithdrawn?.();
				this.#report(ticket, true, { status: "aborted" });
			}
			withdrawn = true;
		}
		if (withdrawn) this.#settledWithoutRun?.();
		return result;
	}

	/** Track run boundaries; call after the event has been written so `prompt_result` follows its `agent_end`. */
	observe(event: AgentSessionEvent): void {
		if (event.type === "agent_start") {
			this.#agentStarts++;
			this.#activeAgentPrompt = this.#promptScope.getStore();
			const open = this.#activeAgentPrompt && this.#open.get(this.#activeAgentPrompt);
			if (open) {
				open.ownRunStarted = true;
				if (open.hookWork) {
					open.hookWork.running = true;
					open.hookWork.admissionOrCompletion.resolve();
				}
			}
			this.#refusalAtRunStart = this.#costCapRefusal?.();
			return;
		}
		if (event.type !== "agent_end" && (event.type !== "agent_pause" || !event.yielded)) return;
		const runTicket = this.#activeAgentPrompt;
		if (event.type === "agent_end") this.#activeAgentPrompt = undefined;
		if (this.#open.size === 0) return;
		// A request the cost gate refused during this run is its outcome, whatever message ended it.
		const outcome =
			this.#costCapOutcome(this.#refusalAtRunStart) ??
			runOutcome(event.messages, event.stop, this.#isStoppedAttempt);
		// A joined prompt with no message of its own on a queue waits until no steer/follow-up stays queued.
		const queueDrained = this.#session.queuedMessageCount === 0;
		for (const [ticket, open] of this.#open) {
			if (open.detachHold) continue;
			if (open.hookWork) {
				this.#observeHookYield(open, open.hookWork, ticket === runTicket, outcome);
				continue;
			}
			if (open.startsAtBegin === undefined && open.queuedMessage && !open.queuedDelivered) {
				if (this.#isQueued?.(open.queuedMessage) !== true) this.dropped(ticket);
				continue;
			}
			if (this.#ownsYield(open)) {
				if (open.waiting) this.#report(ticket, true, outcome);
				else open.ownOutcome ??= outcome;
			} else if (open.waiting && !open.queuedMessage && queueDrained) {
				this.#report(ticket, true, outcome);
			}
		}
	}

	#observeHookYield(open: OpenPrompt, hook: InputHookWork, ownsRun: boolean, outcome: RunOutcome): void {
		let carriedHookWork = ownsRun && hook.running;
		if (ownsRun) hook.running = false;
		for (const [message, delivered] of hook.queued) {
			if (delivered) {
				carriedHookWork = true;
				hook.queued.delete(message);
			} else if (!this.#isQueued?.(message)) {
				hook.queued.delete(message);
			}
		}
		if (carriedHookWork) {
			// Keep the first error, or an abort of work the agent actually took.
			const previous = open.ownOutcome?.status;
			if (
				previous !== "error" &&
				(outcome.status === "error" || previous === undefined || previous === "completed")
			) {
				open.ownOutcome = outcome;
			}
		}
		this.#flushReport(hook.parent);
	}

	#settleHookMessage(hook: InputHookWork, message: AgentMessage): void {
		hook.queued.delete(message);
		this.#flushReport(hook.parent);
	}

	#abortHookRun(open: OpenPrompt, hook: InputHookWork): void {
		let interrupted = hook.running;
		hook.running = false;
		for (const [message, delivered] of hook.queued) {
			if (!delivered) continue;
			hook.queued.delete(message);
			interrupted = true;
		}
		if (interrupted && open.ownOutcome?.status !== "error") open.ownOutcome = { status: "aborted" };
	}

	#detachHookWork(open: OpenPrompt, hook: InputHookWork): void {
		this.#abortHookRun(open, hook);
		hook.queued.clear();
		this.#flushReport(hook.parent);
	}

	/**
	 * Whether this yield carries the prompt's work: with a queued message of its own, once the agent
	 * took that message off the queue; once settled waiting, only if its own run had started by then
	 * ({@link OpenPrompt.ownRunStarted}), so a joined prompt keeps waiting for a drained queue across
	 * later runs. A scoped prompt can only own a run associated with its dispatch.
	 */
	#ownsYield(open: OpenPrompt): boolean {
		if (open.queuedMessage) {
			return (
				open.queuedDelivered === true ||
				(open.startsAtBegin !== undefined && this.#isQueued?.(open.queuedMessage) !== true)
			);
		}
		if (open.waiting) return open.ownRunStarted;
		return this.#hasStarted(open);
	}

	#hasStarted(open: OpenPrompt): boolean {
		return open.startsAtBegin === undefined ? open.ownRunStarted : this.#agentStarts > open.startsAtBegin;
	}

	/** The `cost_cap` outcome when the cost gate refused a request after `since`. */
	#costCapOutcome(since: CostCapRefusal | undefined): RunOutcome | undefined {
		const refusal = this.#costCapRefusal?.();
		if (refusal === undefined || refusal === since) return undefined;
		return costCapOutcome(refusal);
	}

	#report(ticket: RpcPromptTicket, agentInvoked: boolean, outcome: RunOutcome): void {
		const open = this.#open.get(ticket);
		if (!open || open.hookWork) return;
		open.report ??= { agentInvoked, outcome };
		this.#flushReport(ticket);
	}

	#flushReport(ticket: RpcPromptTicket): void {
		const open = this.#open.get(ticket);
		const report = open?.report;
		if (!report || open.detachHold) return;
		const hookTicket = open.inputHook;
		const inputHook = hookTicket && this.#open.get(hookTicket);
		const hook = inputHook?.hookWork;
		if (hook && (!hook.tasksSettled || hook.running || hook.queued.size > 0 || inputHook?.detachHold)) return;
		const hookInvokedAgent = hookTicket !== undefined && this.hasAgentWork(hookTicket);
		const outcome: RunOutcome =
			report === "input-hook" || (hookInvokedAgent && !report.agentInvoked && report.outcome.status === "completed")
				? (inputHook?.ownOutcome ?? { status: "aborted" })
				: report.outcome;
		const agentInvoked = report === "input-hook" || report.agentInvoked || hookInvokedAgent;
		this.discard(ticket);
		// A prompt command's response is written after the handler's remaining
		// microtasks; deferring to the next macrotask keeps every prompt_result
		// behind the response for the same id and lets queue drains land before
		// `sessionSettled` is read.
		setImmediate(() => {
			const frame: RpcPromptResultFrame = {
				type: "prompt_result",
				id: ticket.id,
				agentInvoked,
				status: outcome.status,
				sessionSettled: this.#sessionSettled?.() ?? isSessionSettled(this.#session, this.#scheduledTurn),
			};
			if (outcome.error) frame.error = outcome.error;
			this.#output(frame);
		});
	}
}

function costCapOutcome(refusal: CostCapRefusal): RunOutcome {
	return { status: "error", error: { message: refusal.message, retryable: false, code: "cost_cap" } };
}

/** The error of a prompt whose run its route hook ended before any request. ACP mode answers with it too. */
export function routeStopError(stop: AgentRouteStop): RpcPromptError {
	const { reason, retryable, code, route, retryAtMs } = stop;
	return { message: reason, retryable, code, route, ...(retryAtMs !== undefined ? { retryAtMs } : {}) };
}

/**
 * Outcome of a run: the stop its route hook ended it with, else what its final assistant message says. A run stopped
 * during its wait for a retry still ends with the failed attempt (`isStoppedAttempt`): it is aborted, so no host sends
 * the prompt again.
 */
function runOutcome(
	messages: readonly AgentMessage[],
	stop: AgentRouteStop | undefined,
	isStoppedAttempt: ((message: AssistantMessage) => boolean) | undefined,
): RunOutcome {
	if (stop) return { status: "error", error: routeStopError(stop) };
	for (let index = messages.length - 1; index >= 0; index--) {
		const message = messages[index];
		if (message.role !== "assistant") continue;
		if (isStoppedAttempt?.(message)) return { status: "aborted" };
		if (message.stopReason === "error") return { status: "error", error: promptError(message) };
		if (message.stopReason === "aborted") return { status: "aborted" };
		return { status: "completed" };
	}
	return { status: "completed" };
}

function promptError(message: AssistantMessage): RpcPromptError {
	const errorId = AIError.classifyMessage({
		api: message.api,
		provider: message.provider,
		model: message.model,
		errorId: message.errorId,
		errorMessage: message.errorMessage,
		errorClassificationMessage: message.errorClassificationMessage,
		errorStatus: message.errorStatus,
		errorRequiresCompaction: message.errorRequiresCompaction,
		heldByModelCallGuard: message.heldByModelCallGuard,
	});
	const error: RpcPromptError = {
		message: message.errorMessage ? stripRawHttpRequestDiagnostics(message.errorMessage) : "Provider request failed",
		provider: message.provider,
		model: message.model,
		retryable: AIError.is(errorId, AIError.Flag.Transient),
	};
	// A gateway can relay the refusal as a transient 5xx, and a resubmission sends the refused content again.
	if (AIError.isCyberPolicyRefusal(message)) {
		error.retryable = false;
		error.code = "cyber_policy";
	}
	if (message.errorStatus !== undefined) error.httpStatus = message.errorStatus;
	return error;
}

type RpcExtensionUserMessageScope = {
	hasAgentMessageTask: boolean;
	pendingAgentMessageTasks: Set<Promise<void>>;
	closed: boolean;
};

/**
 * Tracks extension-originated messages while an RPC prompt is executing.
 * A slash command can resolve the outer prompt as local-only while also
 * scheduling agent work through pi.sendUserMessage() or pi.sendMessage()
 * with triggerTurn; that prompt's result must wait for the agent work.
 */
export class RpcExtensionUserMessageTracker {
	readonly #promptScope = new AsyncLocalStorage<RpcExtensionUserMessageScope>();

	markAgentMessageTask(): void {
		const scope = this.#activeScope();
		if (scope) scope.hasAgentMessageTask = true;
	}

	trackAgentMessageTask(task: Promise<unknown>): void {
		const scope = this.#activeScope();
		if (scope) this.#trackAgentMessageTaskForScope(scope, task);
	}

	#activeScope(): RpcExtensionUserMessageScope | undefined {
		const scope = this.#promptScope.getStore();
		// A sendUserInput already admitted into this scope can still run its own
		// input hooks and send again while the original handler has returned.
		if (scope && (!scope.closed || scope.pendingAgentMessageTasks.size > 0)) return scope;
	}

	#trackAgentMessageTaskForScope(scope: RpcExtensionUserMessageScope, task: Promise<unknown>): void {
		const scopedTask = task.then(
			() => {
				scope.hasAgentMessageTask = true;
			},
			() => {},
		);
		scope.pendingAgentMessageTasks.add(scopedTask);
		void scopedTask.finally(() => {
			scope.pendingAgentMessageTasks.delete(scopedTask);
		});
	}

	async #waitForAgentMessageTasks(scope: RpcExtensionUserMessageScope): Promise<void> {
		while (scope.pendingAgentMessageTasks.size > 0) {
			await Promise.allSettled(Array.from(scope.pendingAgentMessageTasks));
		}
	}

	watchPrompt<T>(startPrompt: () => Promise<T>): {
		prompt: Promise<T>;
		hasAgentMessageTask: () => boolean;
		waitForAgentMessageTasks: () => Promise<void>;
	} {
		const scope: RpcExtensionUserMessageScope = {
			hasAgentMessageTask: false,
			pendingAgentMessageTasks: new Set(),
			closed: false,
		};
		let prompt: Promise<T>;
		try {
			prompt = this.#promptScope.run(scope, startPrompt);
		} catch (error) {
			scope.closed = true;
			throw error;
		}
		return {
			prompt: prompt.finally(() => {
				scope.closed = true;
			}),
			hasAgentMessageTask: () => scope.hasAgentMessageTask,
			waitForAgentMessageTasks: () => this.#waitForAgentMessageTasks(scope),
		};
	}
}

/**
 * Route a started prompt's resolution into its `prompt_result`: `false` without
 * extension-scheduled agent work completes locally, agent work settles through
 * the run, and a drop before dispatch reports its own outcome. Other rejections
 * are reported via `onError` and as a failed result.
 */
export function reportPromptResult(input: {
	ticket: RpcPromptTicket;
	prompt: Promise<boolean>;
	results: RpcPromptResults;
	onError: (error: Error) => void;
	hasExtensionAgentMessageTask?: () => boolean;
	waitForExtensionAgentMessageTasks?: () => Promise<void>;
}): void {
	void input.prompt
		.then(async agentInvoked => {
			if (!agentInvoked) await input.waitForExtensionAgentMessageTasks?.();
			if (agentInvoked || input.hasExtensionAgentMessageTask?.()) input.results.settle(input.ticket);
			else input.results.completeLocal(input.ticket);
		})
		.catch(cause => {
			if (cause instanceof PromptDroppedError) return input.results.dropped(input.ticket, cause.refusal);
			if (cause instanceof InputSessionChangedError) return input.results.refuseStaleSend(input.ticket);
			const error = toError(cause);
			input.onError(error);
			input.results.fail(input.ticket, error.message, rpcBusyCode(error));
		});
}

/**
 * Start a prompt under extension-message tracking and report its `prompt_result`.
 *
 * `startPrompt` receives an admission callback to forward as
 * `PromptOptions.onPromptAdmitted` and a claim callback to forward as
 * `PromptOptions.onRunClaim`, which binds the result to the prompt's own run.
 * The returned promise resolves once the prompt is admitted, or once it
 * settles without ever being admitted; it never rejects, since drops and
 * failures already report their `prompt_result`.
 * Await it to acknowledge the command only after admission.
 */
export function watchAndReportPromptResult(input: {
	ticket: RpcPromptTicket;
	startPrompt: (onPromptAdmitted: () => void, onRunClaim: () => void) => Promise<boolean>;
	results: RpcPromptResults;
	onError: (error: Error) => void;
	extensionUserMessageTracker: RpcExtensionUserMessageTracker;
}): Promise<void> {
	const admitted = Promise.withResolvers<void>();
	const trackedPrompt = input.extensionUserMessageTracker.watchPrompt(() =>
		input.results.withPrompt(input.ticket, () =>
			input.startPrompt(
				() => {
					input.results.admitted(input.ticket);
					admitted.resolve();
				},
				() => input.results.claiming(input.ticket),
			),
		),
	);
	reportPromptResult({
		ticket: input.ticket,
		prompt: trackedPrompt.prompt,
		results: input.results,
		onError: input.onError,
		hasExtensionAgentMessageTask: () =>
			input.results.hasQueuedWork(input.ticket) || trackedPrompt.hasAgentMessageTask(),
		waitForExtensionAgentMessageTasks: trackedPrompt.waitForAgentMessageTasks,
	});
	const settled = () => admitted.resolve();
	void trackedPrompt.prompt.then(settled, settled);
	return admitted.promise;
}
