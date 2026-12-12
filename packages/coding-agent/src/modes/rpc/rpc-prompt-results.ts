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
import type { AgentMessage } from "@oh-my-pi/pi-agent-core";
import type { AssistantMessage } from "@oh-my-pi/pi-ai";
import * as AIError from "@oh-my-pi/pi-ai/error";
import { stripRawHttpRequestDiagnostics } from "@oh-my-pi/pi-ai/utils/http-inspector";
import { toError } from "@oh-my-pi/pi-utils";
import { type AgentSessionEvent, PromptDroppedError } from "../../session/agent-session";
import type { PromptOptions } from "../../session/agent-session-types";
import type { CostCapRefusal } from "../../session/cost-gate";
import { isSessionSettled, type SessionSettleState } from "../../session/session-settle";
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

interface ClaimedRun {
	outcome?: RunOutcome;
}

interface OpenPrompt {
	/** Legacy builtin/scheduled-work boundary; direct prompt pipelines require an explicit claim. */
	startsAtBegin: number;
	/** The first yield carrying this prompt's own work, retained until its promise settles. */
	ownOutcome?: RunOutcome;
	/** The prompt's own message on the steer or follow-up queue: the last message `onPromptQueued` reported. */
	queuedMessage?: AgentMessage;
	/** Settled before the yield that carries its work (see {@link RpcPromptResults.observe}). */
	waiting: boolean;
	/**
	 * A run had started since acceptance when it settled waiting: that run carries its work, so its next
	 * yield reports it. Otherwise it joined a live run and, with no message of its own on a queue,
	 * reports at the first yield that leaves no steer/follow-up queued, however many runs start first.
	 */
	ownRunStarted: boolean;
	/** The cost gate's latest refusal at acceptance; a newer one refused this prompt before dispatch. */
	refusalAtBegin: CostCapRefusal | undefined;
	/** Explicit prompt pipelines cannot adopt runs observed before their successful claim. */
	requiresClaim: boolean;
	claimedMessage?: AgentMessage;
}

/**
 * Correlates accepted prompts with the run that carries their work and emits
 * their `prompt_result`. Fed every session event through {@link observe}.
 *
 * A prompt reports when the agent **yields** its work (`agent_pause` with
 * `yielded`, or the run's `agent_end`), not when the session is done: a paused
 * run may still be resumed by queued input, a peer message, a background job or
 * a child agent (see {@link RpcSessionSettleWatcher}), which `sessionSettled`
 * on the frame reports.
 *
 * A direct prompt owns only the run whose exact message its successful claim
 * reports. Observations made while it is unclaimed cannot settle it. A
 * prompt queued into a live run (steer/follow-up) resolves while that run
 * streams and reports at the first yield after its own message left the queue;
 * other queued input does not delay it, and a host queue edit that takes its
 * message back reports it `aborted` (see {@link withdraw}).
 */
export class RpcPromptResults {
	#agentStarts = 0;
	#currentRun: ClaimedRun | undefined;
	#messageRuns = new WeakMap<AgentMessage, ClaimedRun>();
	#open = new Map<RpcPromptTicket, OpenPrompt>();
	#pendingReports = 0;
	#reportsDrained: PromiseWithResolvers<void> | undefined;
	readonly #session: SessionSettleState;
	readonly #output: (frame: RpcPromptResultFrame) => void;
	readonly #scheduledTurn: RpcScheduledTurnProbe | undefined;
	readonly #costCapRefusal: (() => CostCapRefusal | undefined) | undefined;
	readonly #isQueued: ((message: AgentMessage) => boolean) | undefined;
	readonly #sessionSettled: (() => boolean) | undefined;
	readonly #settledWithoutRun: (() => void) | undefined;
	#refusalAtRunStart: CostCapRefusal | undefined;

	/**
	 * @param session read for queue state and, at report time, the `sessionSettled` predicate.
	 * @param scheduledTurn reports a host-scheduled turn not yet admitted (not settled).
	 * @param hooks.costCapRefusal the session's latest cost-gate refusal; a new one before a prompt's run ends makes its outcome `cost_cap`.
	 * @param hooks.isQueued whether `message` is still on the steer or follow-up queue; without it, a queued
	 *   prompt's own message is not tracked (see {@link queued}).
	 * @param hooks.sessionSettled reports whether the session is settled when a `prompt_result` is written,
	 *   allowing the settle watcher to mark activity when `false` is reported.
	 * @param hooks.settledWithoutRun a prompt reported without starting a run (refused, aborted before
	 *   dispatch, completed locally, failed, or its queued message taken back): no `agent_end` follows,
	 *   so the host re-checks session settlement here.
	 */
	constructor(
		session: SessionSettleState,
		output: (frame: RpcPromptResultFrame) => void,
		scheduledTurn?: RpcScheduledTurnProbe,
		hooks?: {
			costCapRefusal?: () => CostCapRefusal | undefined;
			isQueued?: (message: AgentMessage) => boolean;
			sessionSettled?: () => boolean;
			settledWithoutRun?: () => void;
		},
	) {
		this.#session = session;
		this.#output = output;
		this.#scheduledTurn = scheduledTurn;
		this.#costCapRefusal = hooks?.costCapRefusal;
		this.#isQueued = hooks?.isQueued;
		this.#sessionSettled = hooks?.sessionSettled;
		this.#settledWithoutRun = hooks?.settledWithoutRun;
	}

	/** Open a ticket before the prompt starts any work. Close it with exactly one report or {@link discard}. */
	begin(id: string | undefined, requiresClaim = false): RpcPromptTicket {
		const ticket: RpcPromptTicket = { id };
		this.#open.set(ticket, {
			startsAtBegin: this.#agentStarts,
			refusalAtBegin: this.#costCapRefusal?.(),
			waiting: false,
			ownRunStarted: false,
			requiresClaim,
		});
		return ticket;
	}

	/** Drop a ticket whose command was rejected before it was accepted (no `prompt_result` is owed). */
	discard(ticket: RpcPromptTicket): void {
		this.#open.delete(ticket);
	}

	/**
	 * Switch a direct prompt pipeline to explicit claims before it starts. A
	 * builtin/local command keeps its existing own-work contract until then.
	 * Discard observations made during native input preprocessing.
	 */
	unclaimed(ticket: RpcPromptTicket): void {
		const open = this.#open.get(ticket);
		if (!open) return;
		open.requiresClaim = true;
		open.ownOutcome = undefined;
		open.ownRunStarted = false;
	}

	/** Bind only the successful claim's exact message, irrespective of agent_start timing. */
	claimed(ticket: RpcPromptTicket, message: AgentMessage): void {
		const open = this.#open.get(ticket);
		if (!open) return;
		open.claimedMessage = message;
		const outcome = this.#messageRuns.get(message)?.outcome;
		if (outcome) open.ownOutcome ??= outcome;
	}

	/** Builtins such as /retry own their scheduled work rather than a direct prompt claim. */
	localWork(ticket: RpcPromptTicket): void {
		const open = this.#open.get(ticket);
		if (!open) return;
		open.requiresClaim = false;
		open.startsAtBegin = this.#agentStarts;
		open.ownOutcome = undefined;
		open.refusalAtBegin = this.#costCapRefusal?.();
	}

	/**
	 * The prompt pushed `messages` onto the steer or follow-up queue (`PromptOptions.onPromptQueued`);
	 * its own message is the last. It then reports at the first yield after that message left the
	 * queue, or `aborted` when {@link withdraw} sees a queue edit take it back.
	 */
	queued(ticket: RpcPromptTicket, messages: readonly AgentMessage[]): void {
		const open = this.#open.get(ticket);
		if (open && this.#isQueued) open.queuedMessage = messages.at(-1);
	}

	/**
	 * The prompt's work reached the agent (dispatched or queued). Reports now if
	 * its own run already yielded, otherwise at the next yield.
	 */
	settle(ticket: RpcPromptTicket): void {
		const open = this.#open.get(ticket);
		if (!open) return;
		if (open.requiresClaim && !open.claimedMessage && !open.queuedMessage) {
			// Explicit pipelines report their own pre-dispatch drop through dropped().
			// Neither streaming state nor a session-wide cost refusal proves ownership.
			this.dropped(ticket);
			return;
		}
		if (open.ownOutcome) {
			this.#report(ticket, true, open.ownOutcome);
		} else if (
			open.claimedMessage !== undefined ||
			this.#session.isStreaming ||
			this.#agentStarts > open.startsAtBegin ||
			(open.queuedMessage !== undefined && this.#isQueued?.(open.queuedMessage) === true)
		) {
			// Queued into a live run, its own run paused for agent-owned follow-up work (e.g. a retry),
			// or its own message still queued on an idle session (held by an abort).
			open.waiting = true;
			open.ownRunStarted =
				open.claimedMessage !== undefined || (!open.requiresClaim && this.#agentStarts > open.startsAtBegin);
		} else {
			// Idle with no run since acceptance: the cost gate refused the work, or an
			// abort won the race before it reached the agent. A prompt that reports its
			// own drop goes through `dropped()` instead.
			this.#report(ticket, true, this.#costCapOutcome(open.refusalAtBegin) ?? { status: "aborted" });
			this.#settledWithoutRun?.();
		}
	}

	/**
	 * The prompt was dropped before it reached the agent: `aborted`, or `cost_cap`
	 * when the cost gate refused its own dispatch. No run carries it, so a run
	 * that starts or yields later is not its outcome.
	 */
	dropped(ticket: RpcPromptTicket, refusal?: CostCapRefusal): void {
		if (!this.#open.has(ticket)) return;
		this.#report(ticket, true, refusal === undefined ? { status: "aborted" } : costCapOutcome(refusal));
		this.#settledWithoutRun?.();
	}

	/** The prompt was handled locally without an agent turn. */
	completeLocal(ticket: RpcPromptTicket): void {
		this.#report(ticket, false, { status: "completed" });
		this.#settledWithoutRun?.();
	}

	/** The prompt failed before reaching the agent. */
	fail(ticket: RpcPromptTicket, message: string): void {
		this.#report(ticket, false, { status: "error", error: { message, retryable: false } });
		this.#settledWithoutRun?.();
	}

	/**
	 * Mark every open prompt aborted after a session transition (host command or
	 * extension). Transitions detach the agent before aborting it, so the
	 * interrupted run never publishes an `agent_end` for them.
	 */
	abortOpen(): void {
		for (const [ticket, open] of this.#open) {
			if (open.waiting && (!open.requiresClaim || open.claimedMessage || open.queuedMessage)) {
				this.#report(ticket, true, { status: "aborted" });
			}
			// A command still executing a local session change keeps its ticket
			// for the work it starts afterwards. Held admissions unwind via dropped().
			else if (
				open.claimedMessage ||
				open.queuedMessage ||
				(!open.requiresClaim && this.#agentStarts > open.startsAtBegin)
			) {
				open.ownOutcome ??= { status: "aborted" };
			}
		}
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
		}
		const result = edit();
		let withdrawn = false;
		for (const [ticket, message] of queued) {
			if (this.#isQueued?.(message)) continue;
			this.#report(ticket, true, { status: "aborted" });
			withdrawn = true;
		}
		if (withdrawn) this.#settledWithoutRun?.();
		return result;
	}

	/** Track run boundaries; call after the event has been written so `prompt_result` follows its yield. */
	observe(event: AgentSessionEvent): void {
		if (event.type === "agent_start") {
			this.#agentStarts++;
			this.#currentRun = {};
			this.#refusalAtRunStart = this.#costCapRefusal?.();
			return;
		}
		if (event.type === "message_start" && this.#currentRun) {
			if (event.message.role === "assistant" || event.message.role === "toolResult") return;
			this.#messageRuns.set(event.message, this.#currentRun);
			return;
		}
		if (this.#open.size === 0) return;
		if (event.type !== "agent_end" && (event.type !== "agent_pause" || !event.yielded)) return;
		// A request the cost gate refused during this run is its outcome, whatever message ended it.
		const outcome = this.#costCapOutcome(this.#refusalAtRunStart) ?? runOutcome(event.messages);
		if (this.#currentRun) this.#currentRun.outcome = outcome;
		// A joined prompt with no message of its own on a queue waits until no steer/follow-up stays queued.
		const queueDrained = this.#session.queuedMessageCount === 0;
		for (const [ticket, open] of this.#open) {
			if (this.#ownsYield(open)) {
				if (open.waiting) this.#report(ticket, true, outcome);
				else open.ownOutcome ??= outcome;
			} else if (!open.requiresClaim && open.waiting && !open.queuedMessage && queueDrained) {
				this.#report(ticket, true, outcome);
			}
		}
	}

	/**
	 * Whether this yield carries the prompt's work: with a queued message of its own, once the agent
	 * took that message off the queue; once settled waiting, only if its own run had started by then
	 * ({@link OpenPrompt.ownRunStarted}), so a joined prompt keeps waiting for a drained queue across
	 * later runs; before it settles, once a run started after acceptance (recorded as `ownOutcome`).
	 */
	#ownsYield(open: OpenPrompt): boolean {
		if (open.queuedMessage) return this.#isQueued?.(open.queuedMessage) !== true;
		if (open.requiresClaim) return open.claimedMessage !== undefined && this.#messageRuns.has(open.claimedMessage);
		if (open.waiting) return open.ownRunStarted;
		return this.#agentStarts > open.startsAtBegin;
	}

	/** The `cost_cap` outcome when the cost gate refused a request after `since`. */
	#costCapOutcome(since: CostCapRefusal | undefined): RunOutcome | undefined {
		const refusal = this.#costCapRefusal?.();
		if (refusal === undefined || refusal === since) return undefined;
		return costCapOutcome(refusal);
	}

	/** Flush deferred results before the RPC output channel closes during teardown. */
	drain(): Promise<void> {
		if (this.#pendingReports === 0) return Promise.resolve();
		this.#reportsDrained ??= Promise.withResolvers<void>();
		return this.#reportsDrained.promise;
	}

	#report(ticket: RpcPromptTicket, agentInvoked: boolean, outcome: RunOutcome): void {
		if (!this.#open.delete(ticket)) return;
		this.#pendingReports++;
		// A prompt command's response is written after the handler's remaining
		// microtasks; deferring to the next macrotask keeps every prompt_result
		// behind the response for the same id and lets queue drains land before
		// `sessionSettled` is read.
		setImmediate(() => {
			try {
				const frame: RpcPromptResultFrame = {
					type: "prompt_result",
					id: ticket.id,
					agentInvoked,
					status: outcome.status,
					sessionSettled: this.#sessionSettled?.() ?? isSessionSettled(this.#session, this.#scheduledTurn),
				};
				if (outcome.error) frame.error = outcome.error;
				this.#output(frame);
			} finally {
				if (--this.#pendingReports === 0) {
					this.#reportsDrained?.resolve();
					this.#reportsDrained = undefined;
				}
			}
		});
	}
}

function costCapOutcome(refusal: CostCapRefusal): RunOutcome {
	return { status: "error", error: { message: refusal.message, retryable: false, code: "cost_cap" } };
}

/** Outcome of a run, read from its final assistant message. */
function runOutcome(messages: readonly AgentMessage[]): RunOutcome {
	for (let index = messages.length - 1; index >= 0; index--) {
		const message = messages[index];
		if (message.role !== "assistant") continue;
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
	});
	const error: RpcPromptError = {
		message: message.errorMessage ? stripRawHttpRequestDiagnostics(message.errorMessage) : "Provider request failed",
		provider: message.provider,
		model: message.model,
		retryable: AIError.is(errorId, AIError.Flag.Transient),
	};
	if (message.errorStatus !== undefined) error.httpStatus = message.errorStatus;
	return error;
}

type RpcPromptOwnership = Pick<PromptOptions, "onPromptClaimed" | "onPromptQueued">;

type RpcExtensionUserMessageScope = {
	active: boolean;
	ownership?: RpcPromptOwnership;
	hasAgentMessageTask: boolean;
	pendingAgentMessageTasks: Set<Promise<void>>;
	dropped?: PromptDroppedError;
};

/**
 * Tracks extension-originated messages while an RPC prompt is executing.
 * A slash command can resolve the outer prompt as local-only while also
 * scheduling agent work through pi.sendUserMessage() or pi.sendMessage()
 * with triggerTurn; that prompt's result must wait for the agent work.
 */
export class RpcExtensionUserMessageTracker {
	#scope = new AsyncLocalStorage<RpcExtensionUserMessageScope>();

	/** Capture at send creation, not after its promise resolves or across other prompts. */
	promptOptions(): RpcPromptOwnership | undefined {
		const scope = this.#scope.getStore();
		if (!scope?.active || !scope.ownership) return undefined;
		return {
			onPromptClaimed: message => {
				scope.hasAgentMessageTask = true;
				scope.ownership?.onPromptClaimed?.(message);
			},
			onPromptQueued: messages => {
				scope.hasAgentMessageTask = true;
				scope.ownership?.onPromptQueued?.(messages);
			},
		};
	}

	markAgentMessageTask(): void {
		const scope = this.#scope.getStore();
		if (scope?.active) scope.hasAgentMessageTask = true;
	}

	trackAgentMessageTask(task: Promise<unknown>): void {
		const scope = this.#scope.getStore();
		if (scope?.active) this.#trackAgentMessageTaskForScope(scope, task);
	}

	#trackAgentMessageTaskForScope(scope: RpcExtensionUserMessageScope, task: Promise<unknown>): void {
		const scopedTask = task.then(
			() => {
				scope.hasAgentMessageTask = true;
			},
			error => {
				if (error instanceof PromptDroppedError) scope.dropped = error;
			},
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

	watchPrompt<T>(
		startPrompt: () => Promise<T>,
		ownership?: RpcPromptOwnership,
	): {
		prompt: Promise<T>;
		hasAgentMessageTask: () => boolean;
		waitForAgentMessageTasks: () => Promise<void>;
		droppedPrompt: () => PromptDroppedError | undefined;
	} {
		const scope: RpcExtensionUserMessageScope = {
			active: true,
			ownership,
			hasAgentMessageTask: false,
			pendingAgentMessageTasks: new Set(),
		};
		let prompt: Promise<T>;
		try {
			prompt = this.#scope.run(scope, startPrompt);
		} catch (error) {
			scope.active = false;
			throw error;
		}
		return {
			prompt: prompt.finally(() => {
				scope.active = false;
			}),
			hasAgentMessageTask: () => scope.hasAgentMessageTask,
			waitForAgentMessageTasks: () => this.#waitForAgentMessageTasks(scope),
			droppedPrompt: () => scope.dropped,
		};
	}
}

/**
 * Route a started prompt's resolution into its `prompt_result`: `false` without
 * extension-scheduled agent work completes locally, agent work settles through
 * the run, and a drop before dispatch reports its own outcome. Other rejections
 * fail the result and call `onError` when a command-error response is still owed.
 */
export function reportPromptResult(input: {
	ticket: RpcPromptTicket;
	prompt: Promise<boolean>;
	results: RpcPromptResults;
	onError?: (error: Error) => void;
	hasExtensionAgentMessageTask?: () => boolean;
	waitForExtensionAgentMessageTasks?: () => Promise<void>;
	droppedExtensionPrompt?: () => PromptDroppedError | undefined;
}): void {
	void input.prompt
		.then(async agentInvoked => {
			if (!agentInvoked) await input.waitForExtensionAgentMessageTasks?.();
			const extensionInvoked = input.hasExtensionAgentMessageTask?.() === true;
			const dropped = input.droppedExtensionPrompt?.();
			if (dropped && !agentInvoked && !extensionInvoked) return input.results.dropped(input.ticket, dropped.refusal);
			if (agentInvoked || extensionInvoked) input.results.settle(input.ticket);
			else input.results.completeLocal(input.ticket);
		})
		.catch(cause => {
			if (cause instanceof PromptDroppedError) return input.results.dropped(input.ticket, cause.refusal);
			const error = toError(cause);
			input.onError?.(error);
			input.results.fail(input.ticket, error.message);
		});
}

/**
 * Start a prompt under extension-message tracking and report its `prompt_result`.
 *
 * `startPrompt` receives one ownership object to forward into the prompt options:
 * admission, successful claim, and exact queued messages. The returned promise
 * resolves once the prompt is admitted, or once it settles without admission;
 * it never rejects, since drops and failures already report their `prompt_result`.
 * Await it to acknowledge the command only after admission.
 */
export function watchAndReportPromptResult(input: {
	ticket: RpcPromptTicket;
	startPrompt: (
		ownership: Pick<PromptOptions, "onPromptAdmitted" | "onPromptClaimed" | "onPromptQueued">,
	) => Promise<boolean>;
	results: RpcPromptResults;
	onError?: (error: Error) => void;
	extensionUserMessageTracker: RpcExtensionUserMessageTracker;
}): Promise<void> {
	const admitted = Promise.withResolvers<void>();
	input.results.unclaimed(input.ticket);
	const ownership = {
		onPromptAdmitted: admitted.resolve,
		onPromptClaimed: (message: AgentMessage) => input.results.claimed(input.ticket, message),
		onPromptQueued: (messages: readonly AgentMessage[]) => input.results.queued(input.ticket, messages),
	};
	const trackedPrompt = input.extensionUserMessageTracker.watchPrompt(() => input.startPrompt(ownership), ownership);
	reportPromptResult({
		ticket: input.ticket,
		prompt: trackedPrompt.prompt,
		results: input.results,
		onError: input.onError,
		hasExtensionAgentMessageTask: trackedPrompt.hasAgentMessageTask,
		waitForExtensionAgentMessageTasks: trackedPrompt.waitForAgentMessageTasks,
		droppedExtensionPrompt: trackedPrompt.droppedPrompt,
	});
	const settled = () => admitted.resolve();
	void trackedPrompt.prompt.then(settled, settled);
	return admitted.promise;
}
