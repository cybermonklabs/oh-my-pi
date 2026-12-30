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
import type { AgentMessage, AgentRouteStop } from "@oh-my-pi/pi-agent-core";
import type { AssistantMessage } from "@oh-my-pi/pi-ai";
import * as AIError from "@oh-my-pi/pi-ai/error";
import { toError } from "@oh-my-pi/pi-utils";
import { type AgentSessionEvent, PromptDroppedError } from "../../session/agent-session";
import type { CostCapRefusal } from "../../session/cost-gate";
import { isSessionSettled, type SessionSettleState } from "../../session/session-settle";
import { sessionMessagePersistenceKey } from "../../session/turn-persistence";
import type { RateLimitEnd } from "../../session/turn-recovery";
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

interface OpenPrompt {
	/**
	 * `agent_start` count at acceptance, taken again just before each claim of the prompt's own run
	 * ({@link RpcPromptResults.claiming}); a later start begins a run this prompt may own.
	 */
	startsAtBegin: number;
	/** Outcome of the first run started after `startsAtBegin`, once the agent yielded it. */
	ownOutcome?: RunOutcome;
	/** The session admitted the prompt ({@link RpcPromptResults.admitted}); a drop before that never invoked the agent. */
	admitted: boolean;
	/** The prompt's own message on the steer or follow-up queue: the last message `onPromptQueued` reported. */
	queuedMessage?: AgentMessage;
	/** Runs when a host queue edit takes {@link queuedMessage} back. */
	onWithdrawn?: () => void;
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
 * A prompt dispatched as a fresh turn owns the first run that starts after its
 * last claim of the agent (after its acceptance, when its dispatch reports no
 * claim), so neither a late `agent_end` from an earlier run nor a run the agent
 * started while the prompt waited or set up its turn settles it, and it
 * reports that run's yield even while a steer or follow-up stays queued. A
 * prompt queued into a live run (steer/follow-up) resolves while that run
 * streams and reports at the first yield after its own message left the queue;
 * other queued input does not delay it, and a host queue edit that takes its
 * message back reports it `aborted` (see {@link withdraw}).
 */
export class RpcPromptResults {
	#agentStarts = 0;
	#open = new Map<RpcPromptTicket, OpenPrompt>();
	readonly #session: SessionSettleState;
	readonly #output: (frame: RpcPromptResultFrame) => void;
	readonly #scheduledTurn: RpcScheduledTurnProbe | undefined;
	readonly #costCapRefusal: (() => CostCapRefusal | undefined) | undefined;
	readonly #rateLimitEnd: (() => RateLimitEnd | undefined) | undefined;
	readonly #isStoppedAttempt: ((message: AssistantMessage) => boolean) | undefined;
	readonly #isQueued: ((message: AgentMessage) => boolean) | undefined;
	readonly #sessionSettled: (() => boolean) | undefined;
	readonly #settledWithoutRun: (() => void) | undefined;
	#refusalAtRunStart: CostCapRefusal | undefined;

	/**
	 * @param session read for queue state and, at report time, the `sessionSettled` predicate.
	 * @param scheduledTurn reports a host-scheduled turn not yet admitted (not settled).
	 * @param hooks.costCapRefusal the session's latest cost-gate refusal; a new one before a prompt's run ends makes its outcome `cost_cap`.
	 * @param hooks.rateLimitEnd the latest turn the limit on its rate-limit waits ended; its error gets `retryAtMs`.
	 * @param hooks.isStoppedAttempt whether an answer of the run's end is a failed attempt that a stop ended during its
	 *   wait for a retry; its prompt is aborted.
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
			rateLimitEnd?: () => RateLimitEnd | undefined;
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
		this.#rateLimitEnd = hooks?.rateLimitEnd;
		this.#isStoppedAttempt = hooks?.isStoppedAttempt;
		this.#isQueued = hooks?.isQueued;
		this.#sessionSettled = hooks?.sessionSettled;
		this.#settledWithoutRun = hooks?.settledWithoutRun;
	}

	/** Open a ticket before the prompt starts any work. Close it with exactly one report or {@link discard}. */
	begin(id: string | undefined): RpcPromptTicket {
		const ticket: RpcPromptTicket = { id };
		this.#open.set(ticket, {
			startsAtBegin: this.#agentStarts,
			refusalAtBegin: this.#costCapRefusal?.(),
			admitted: false,
			waiting: false,
			ownRunStarted: false,
		});
		return ticket;
	}

	/** Drop a ticket whose command was rejected before it was accepted (no `prompt_result` is owed). */
	discard(ticket: RpcPromptTicket): void {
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
		open.startsAtBegin = this.#agentStarts;
		open.ownOutcome = undefined;
	}

	/**
	 * The prompt pushed `messages` onto the steer or follow-up queue (`PromptOptions.onPromptQueued`);
	 * its own message is the last. It then reports at the first yield after that message left the
	 * queue, or `aborted` when {@link withdraw} sees a queue edit take it back.
	 *
	 * @param onWithdrawn runs when that edit takes the message back (a loop gives the prompt back)
	 */
	queued(ticket: RpcPromptTicket, messages: readonly AgentMessage[], onWithdrawn?: () => void): void {
		const open = this.#open.get(ticket);
		if (!open || !this.#isQueued) return;
		open.queuedMessage = messages.at(-1);
		open.onWithdrawn = onWithdrawn;
	}

	/**
	 * The prompt's work reached the agent (dispatched or queued). Reports now if
	 * its own run already yielded, otherwise at the next yield.
	 */
	settle(ticket: RpcPromptTicket): void {
		const open = this.#open.get(ticket);
		if (!open) return;
		if (open.ownOutcome) {
			this.#report(ticket, true, open.ownOutcome);
		} else if (
			this.#session.isStreaming ||
			this.#agentStarts > open.startsAtBegin ||
			(open.queuedMessage !== undefined && this.#isQueued?.(open.queuedMessage) === true)
		) {
			// Queued into a live run, its own run paused for agent-owned follow-up work (e.g. a retry),
			// or its own message still queued on an idle session (held by an abort).
			open.waiting = true;
			open.ownRunStarted = this.#agentStarts > open.startsAtBegin;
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
	 * Mark every open prompt aborted after a session transition (host command or
	 * extension). Transitions detach the agent before aborting it, so the
	 * interrupted run never publishes an `agent_end` for them.
	 */
	abortOpen(): void {
		for (const [ticket, open] of this.#open) {
			if (open.waiting) this.#report(ticket, true, { status: "aborted" });
			// A prompt with no run started since it was accepted was not detached: a
			// command still running (for example the extension command that made the
			// change) keeps its ticket for the run it starts in the new session.
			else if (this.#agentStarts > open.startsAtBegin) open.ownOutcome ??= { status: "aborted" };
		}
	}

	/**
	 * Run a host queue edit (`remove_queued_message`, `abort_and_restore_queue`). Every prompt whose
	 * own queued message the edit took back reports `aborted`: the agent never read that message,
	 * so no run reports it.
	 */
	withdraw<T>(edit: () => T): T {
		const queued: [RpcPromptTicket, OpenPrompt][] = [];
		for (const [ticket, open] of this.#open) {
			if (open.queuedMessage && this.#isQueued?.(open.queuedMessage)) queued.push([ticket, open]);
		}
		const result = edit();
		let withdrawn = false;
		for (const [ticket, open] of queued) {
			if (this.#isQueued?.(open.queuedMessage!)) continue;
			open.onWithdrawn?.();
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
			this.#refusalAtRunStart = this.#costCapRefusal?.();
			return;
		}
		if (this.#open.size === 0) return;
		if (event.type !== "agent_end" && (event.type !== "agent_pause" || !event.yielded)) return;
		// A request the cost gate refused during this run is its outcome, whatever message ended it.
		// A run its route hook ended before any request carries the stop (on its `agent_end`; a pause has none): a
		// cooling route is a retryable outcome with its route and deadline, not a completed run.
		const stop = event.type === "agent_end" ? event.stop : undefined;
		const outcome = stop
			? { status: "error" as const, error: routeStopError(stop) }
			: (this.#costCapOutcome(this.#refusalAtRunStart) ??
				runOutcome(event.messages, this.#rateLimitEnd?.(), this.#isStoppedAttempt));
		// A joined prompt with no message of its own on a queue waits until no steer/follow-up stays queued.
		const queueDrained = this.#session.queuedMessageCount === 0;
		for (const [ticket, open] of this.#open) {
			if (this.#ownsYield(open)) {
				if (open.waiting) this.#report(ticket, true, outcome);
				else open.ownOutcome ??= outcome;
			} else if (open.waiting && !open.queuedMessage && queueDrained) {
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
		if (open.waiting) return open.ownRunStarted;
		return this.#agentStarts > open.startsAtBegin;
	}

	/** The `cost_cap` outcome when the cost gate refused a request after `since`. */
	#costCapOutcome(since: CostCapRefusal | undefined): RunOutcome | undefined {
		const refusal = this.#costCapRefusal?.();
		if (refusal === undefined || refusal === since) return undefined;
		return costCapOutcome(refusal);
	}

	#report(ticket: RpcPromptTicket, agentInvoked: boolean, outcome: RunOutcome): void {
		if (!this.#open.delete(ticket)) return;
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
	return { status: "error", error: costCapError(refusal) };
}

/** The error of a prompt whose next model request the cost gate refused. ACP mode answers with it too. */
export function costCapError(refusal: CostCapRefusal): RpcPromptError {
	return { message: refusal.message, retryable: false, code: "cost_cap" };
}

/** The error of a prompt whose run its route hook ended before any request. ACP mode answers with it too. */
export function routeStopError(stop: AgentRouteStop): RpcPromptError {
	return {
		message: stop.reason,
		retryable: stop.retryable,
		code: stop.code,
		route: stop.route,
		...(stop.retryAtMs !== undefined ? { retryAtMs: stop.retryAtMs } : {}),
	};
}

/**
 * Outcome of a run, read from its final assistant message. A run stopped during its wait for a retry still ends with the
 * failed attempt (`isStoppedAttempt`): it is aborted.
 */
function runOutcome(
	messages: readonly AgentMessage[],
	rateLimitEnd: RateLimitEnd | undefined,
	isStoppedAttempt: ((message: AssistantMessage) => boolean) | undefined,
): RunOutcome {
	for (let index = messages.length - 1; index >= 0; index--) {
		const message = messages[index];
		if (message.role !== "assistant") continue;
		if (isStoppedAttempt?.(message)) return { status: "aborted" };
		if (message.stopReason === "error") return { status: "error", error: promptError(message, rateLimitEnd) };
		if (message.stopReason === "aborted") return { status: "aborted" };
		return { status: "completed" };
	}
	return { status: "completed" };
}

/**
 * The error of a prompt whose final assistant message is a failed model call, with `retryAtMs` when `rateLimitEnd`
 * is the end of that call's turn. ACP mode answers with it too.
 */
export function promptError(message: AssistantMessage, rateLimitEnd?: RateLimitEnd): RpcPromptError {
	const errorId = AIError.classifyMessage({
		api: message.api,
		provider: message.provider,
		model: message.model,
		errorId: message.errorId,
		errorMessage: message.errorMessage,
		errorStatus: message.errorStatus,
<<<<<<< HEAD
		errorRequiresCompaction: message.errorRequiresCompaction,
||||||| 571236a1085b
=======
		errorRetryAfterMs: message.errorRetryAfterMs,
		// A held call's reply is no provider refusal: no blocked-content flag from its reason's text.
		heldByModelCallGuard: message.heldByModelCallGuard,
>>>>>>> 899836acd5f0
	});
	// `errorMessage` is the provider's own text: omp's dump path and other
	// local display text live only in `errorDisplayMessage`, never sent here.
	const error: RpcPromptError = {
		message: message.errorMessage || "Provider request failed",
		provider: message.provider,
		model: message.model,
		retryable: AIError.is(errorId, AIError.Flag.Transient),
	};
	// A cyber-policy refusal (a gateway's 5xx or transient wording included): resubmitting the same content is
	// refused again and adds to the organization's record.
	if (AIError.isCyberPolicyRefusal(message)) {
		error.retryable = false;
		error.code = "cyber_policy";
	}
	if (message.errorStatus !== undefined) error.httpStatus = message.errorStatus;
	if (rateLimitEnd && sessionMessagePersistenceKey(rateLimitEnd.message) === sessionMessagePersistenceKey(message)) {
		error.retryAtMs = rateLimitEnd.retryAtMs;
	}
	return error;
}

type RpcExtensionUserMessageScope = {
	hasAgentMessageTask: boolean;
	pendingAgentMessageTasks: Set<Promise<void>>;
};

/**
 * Tracks extension-originated messages while an RPC prompt is executing.
 * A slash command can resolve the outer prompt as local-only while also
 * scheduling agent work through pi.sendUserMessage() or pi.sendMessage()
 * with triggerTurn; that prompt's result must wait for the agent work.
 */
export class RpcExtensionUserMessageTracker {
	#activePromptScopes = new Set<RpcExtensionUserMessageScope>();

	markAgentMessageTask(): void {
		for (const scope of this.#activePromptScopes) {
			scope.hasAgentMessageTask = true;
		}
	}

	trackAgentMessageTask(task: Promise<unknown>): void {
		for (const scope of this.#activePromptScopes) {
			this.#trackAgentMessageTaskForScope(scope, task);
		}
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
		};
		this.#activePromptScopes.add(scope);
		let prompt: Promise<T>;
		try {
			prompt = startPrompt();
		} catch (error) {
			this.#activePromptScopes.delete(scope);
			throw error;
		}
		return {
			prompt: prompt.finally(() => {
				this.#activePromptScopes.delete(scope);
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
		input.startPrompt(
			() => {
				input.results.admitted(input.ticket);
				admitted.resolve();
			},
			() => input.results.claiming(input.ticket),
		),
	);
	reportPromptResult({
		ticket: input.ticket,
		prompt: trackedPrompt.prompt,
		results: input.results,
		onError: input.onError,
		hasExtensionAgentMessageTask: trackedPrompt.hasAgentMessageTask,
		waitForExtensionAgentMessageTasks: trackedPrompt.waitForAgentMessageTasks,
	});
	const settled = () => admitted.resolve();
	void trackedPrompt.prompt.then(settled, settled);
	return admitted.promise;
}
