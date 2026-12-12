/**
 * Prompt completion reporting for RPC mode.
 *
 * Every accepted `prompt`/`abort_and_prompt` that is not answered synchronously
 * with `data.agentInvoked: false` gets exactly one `prompt_result` frame, emitted
 * once its local work finishes or the run carrying its claimed or queued message
 * yields. Hosts correlate on the command `id` instead of inferring ownership of
 * an `agent_end` that carries no prompt identity.
 */
import { AsyncLocalStorage } from "node:async_hooks";
import type { AgentMessage } from "@oh-my-pi/pi-agent-core";
import type { AssistantMessage } from "@oh-my-pi/pi-ai";
import * as AIError from "@oh-my-pi/pi-ai/error";
import { stripRawHttpRequestDiagnostics } from "@oh-my-pi/pi-ai/utils/http-inspector";
import { toError } from "@oh-my-pi/pi-utils";
import { type AgentSessionEvent, PromptDroppedError } from "../../session/agent-session";
import type { PromptOwnership } from "../../session/agent-session-types";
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
	/** `agent_start` count used by local/builtin work that has no direct message claim. */
	startsAtBegin: number;
	/** Outcome captured at this prompt's own yield, retained until its work settles. */
	ownOutcome?: RunOutcome;
	/** Last queued message: hidden companions precede the prompt whose delivery determines completion. */
	queuedMessage?: AgentMessage;
	/** Prompt work has settled; its result is waiting for the yield carrying that work. */
	waiting: boolean;
	/** Its claim or local/builtin run had started when work settled, not merely unrelated live work. */
	ownRunStarted: boolean;
	/** The cost gate's latest refusal at acceptance; a newer one can refuse this prompt before dispatch. */
	refusalAtBegin: CostCapRefusal | undefined;
	/** Direct pipelines require a message claim; localWork disables this for scheduled builtin work. */
	requiresClaim: boolean;
	/** Exact message of a successful run claim, never an admission or a rejected busy claim. */
	claimedMessage?: AgentMessage;
	/** Run identified by the claimed message's events, including its retry/compaction attempts. */
	claimedRun?: ClaimedRun;
}

/**
 * Correlates accepted prompts with the run that carries their work and emits
 * their `prompt_result`. Fed every session event through {@link observe}.
 *
 * A prompt reports when the agent yields its work (`agent_end` with `yielded`),
 * not when the session is done: background jobs may still wake the session
 * later, which `sessionSettled` on the frame reports.
 *
 * Direct pipelines stay unclaimed through preprocessing and startup-write
 * waits. Their successful claim identifies an exact message and run, so an
 * unrelated start or yield cannot settle them. Queued prompts report at the
 * first yield after their own message leaves the queue. Local/builtin commands
 * that schedule work without a message claim use run starts since localWork.
 */
export class RpcPromptResults {
	#agentStarts = 0;
	#currentRun: ClaimedRun | undefined;
	#runActive = false;
	#messageRuns = new WeakMap<AgentMessage, ClaimedRun>();
	#recordedEnds = new WeakSet<Extract<AgentSessionEvent, { type: "agent_end" }>>();
	#open = new Map<RpcPromptTicket, OpenPrompt>();
	#pendingReports = 0;
	#reportsDrained: PromiseWithResolvers<void> | undefined;
	readonly #session: SessionSettleState;
	readonly #output: (frame: RpcPromptResultFrame) => void;
	readonly #scheduledTurn: RpcScheduledTurnProbe | undefined;
	readonly #costCapRefusal: (() => CostCapRefusal | undefined) | undefined;
	readonly #settledWithoutRun: (() => void) | undefined;
	readonly #isQueued: ((message: AgentMessage) => boolean) | undefined;
	#refusalAtRunStart: CostCapRefusal | undefined;

	/**
	 * @param session read for queue state and, at report time, the `sessionSettled` predicate.
	 * @param scheduledTurn reports a host-scheduled turn not yet admitted (not settled).
	 * @param hooks.costCapRefusal the session's latest cost-gate refusal; a new one during the owned run makes its outcome `cost_cap`.
	 * @param hooks.settledWithoutRun a prompt reported without starting a run: no `agent_end` follows, so the host re-checks settlement here.
	 * @param hooks.isQueued tests whether this prompt's exact queued message still awaits delivery.
	 */
	constructor(
		session: SessionSettleState,
		output: (frame: RpcPromptResultFrame) => void,
		scheduledTurn?: RpcScheduledTurnProbe,
		hooks?: {
			costCapRefusal?: () => CostCapRefusal | undefined;
			settledWithoutRun?: () => void;
			isQueued?: (message: AgentMessage) => boolean;
		},
	) {
		this.#session = session;
		this.#output = output;
		this.#scheduledTurn = scheduledTurn;
		this.#costCapRefusal = hooks?.costCapRefusal;
		this.#settledWithoutRun = hooks?.settledWithoutRun;
		this.#isQueued = hooks?.isQueued;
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

	/** Require an exact message claim before a direct pipeline can own any run outcome. */
	unclaimed(ticket: RpcPromptTicket): void {
		const open = this.#open.get(ticket);
		if (!open) return;
		open.requiresClaim = true;
		open.ownOutcome = undefined;
		open.ownRunStarted = false;
	}

	/** Bind a successful claim, including events that arrived before its callback. */
	claimed(ticket: RpcPromptTicket, message: AgentMessage): void {
		const open = this.#open.get(ticket);
		if (!open) return;
		open.claimedMessage = message;
		open.claimedRun = this.#messageRuns.get(message);
		if (open.claimedRun?.outcome) open.ownOutcome ??= open.claimedRun.outcome;
	}

	/** Builtins such as /retry own scheduled work instead of a direct prompt claim. */
	localWork(ticket: RpcPromptTicket): void {
		const open = this.#open.get(ticket);
		if (!open) return;
		open.requiresClaim = false;
		open.startsAtBegin = this.#agentStarts;
		open.ownOutcome = undefined;
		open.refusalAtBegin = this.#costCapRefusal?.();
	}

	queued(ticket: RpcPromptTicket, messages: readonly AgentMessage[]): void {
		const open = this.#open.get(ticket);
		if (open) open.queuedMessage = messages.at(-1);
	}

	/** Queue edits identify the removed message, never a different prompt's text. */
	withdraw(messages: readonly AgentMessage[]): void {
		for (const [ticket, open] of this.#open) {
			if (open.queuedMessage && messages.includes(open.queuedMessage)) {
				this.#report(ticket, true, { status: "aborted" });
			}
		}
	}

	/** Prompt work reached the agent; report its captured outcome or wait for its own yield. */
	settle(ticket: RpcPromptTicket): void {
		const open = this.#open.get(ticket);
		if (!open) return;
		if (open.requiresClaim && !open.claimedMessage && !open.queuedMessage) {
			this.dropped(ticket);
			return;
		}
		if (open.ownOutcome) {
			this.#report(ticket, true, open.ownOutcome);
		} else if (
			open.claimedMessage ||
			this.#session.isStreaming ||
			this.#agentStarts > open.startsAtBegin ||
			(open.queuedMessage && this.#isQueued?.(open.queuedMessage))
		) {
			open.waiting = true;
			open.ownRunStarted = !!open.claimedMessage || (!open.requiresClaim && this.#agentStarts > open.startsAtBegin);
		} else {
			this.#report(ticket, true, this.#costCapOutcome(open.refusalAtBegin) ?? { status: "aborted" });
			this.#settledWithoutRun?.();
		}
	}

	dropped(ticket: RpcPromptTicket, refusal?: CostCapRefusal): void {
		this.#report(ticket, true, refusal ? costCapOutcome(refusal) : { status: "aborted" });
		this.#settledWithoutRun?.();
	}

	/** The prompt was handled locally without an agent turn. */
	completeLocal(ticket: RpcPromptTicket): void {
		this.#report(ticket, false, { status: "completed" });
	}

	/** The prompt failed before reaching the agent. */
	fail(ticket: RpcPromptTicket, message: string): void {
		this.#report(ticket, false, { status: "error", error: { message, retryable: false } });
	}

	/**
	 * Abort open work after a session transition detaches the agent, so its
	 * interrupted run will not publish a terminal `agent_end`. An unclaimed
	 * pipeline keeps its ticket until its own cancellation or dispatch settles.
	 */
	abortOpen(): void {
		this.#runActive = false;
		for (const [ticket, open] of this.#open) {
			if (open.waiting && (!open.requiresClaim || open.claimedMessage || open.queuedMessage)) {
				this.#report(ticket, true, { status: "aborted" });
			} else if (
				open.claimedMessage ||
				open.queuedMessage ||
				(!open.requiresClaim && this.#agentStarts > open.startsAtBegin)
			) {
				open.ownOutcome ??= { status: "aborted" };
			}
		}
	}

	/** Track run boundaries after event output so `prompt_result` follows its `agent_end`. */
	observe(event: AgentSessionEvent): void {
		if (event.type === "agent_start") {
			this.#agentStarts++;
			// Retry/compaction attempts retain their claim until the classified yield.
			if (!this.#runActive) this.#currentRun = {};
			this.#runActive = true;
			this.#refusalAtRunStart = this.#costCapRefusal?.();
			return;
		}
		if (event.type === "message_start" && this.#currentRun) {
			if (event.message.role === "assistant" || event.message.role === "toolResult") return;
			this.#messageRuns.set(event.message, this.#currentRun);
			for (const open of this.#open.values()) {
				if (open.claimedMessage === event.message) open.claimedRun = this.#currentRun;
			}
			return;
		}
		if (event.type !== "agent_end") return;
		this.recordOutcome(event);
		if (!(event.yielded ?? event.isTerminal !== false)) return;
		for (const [ticket, open] of this.#open) {
			if (open.waiting && open.ownOutcome) this.#report(ticket, true, open.ownOutcome);
		}
	}

	/** Capture ownership before event presentation is deferred behind other in-flight work. */
	recordOutcome(event: Extract<AgentSessionEvent, { type: "agent_end" }>): void {
		if (this.#recordedEnds.has(event)) return;
		this.#recordedEnds.add(event);
		// Older sessions omit `yielded`; only their terminal ends were yields.
		if (!(event.yielded ?? event.isTerminal !== false)) return;
		this.#runActive = false;
		const outcome = this.#costCapOutcome(this.#refusalAtRunStart) ?? runOutcome(event.messages);
		if (this.#currentRun) this.#currentRun.outcome = outcome;
		const queueDrained = this.#session.queuedMessageCount === 0;
		for (const open of this.#open.values()) {
			let owns: boolean;
			if (open.queuedMessage) {
				owns = this.#isQueued?.(open.queuedMessage) !== true;
			} else if (open.requiresClaim) {
				owns = open.claimedRun === this.#currentRun && open.claimedRun !== undefined;
			} else {
				owns = open.waiting ? open.ownRunStarted : this.#agentStarts > open.startsAtBegin;
			}
			if (owns || (!open.requiresClaim && open.waiting && !open.queuedMessage && queueDrained)) {
				open.ownOutcome ??= outcome;
			}
		}
	}

	/** The `cost_cap` outcome when the cost gate refused a request after `since`. */
	#costCapOutcome(since: CostCapRefusal | undefined): RunOutcome | undefined {
		const refusal = this.#costCapRefusal?.();
		return refusal === undefined || refusal === since ? undefined : costCapOutcome(refusal);
	}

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
					sessionSettled: isSessionSettled(this.#session, this.#scheduledTurn),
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

type RpcExtensionUserMessageScope = {
	active: boolean;
	ownership?: PromptOwnership;
	hasAgentMessageTask: boolean;
	pendingAgentMessageTasks: Set<Promise<void>>;
	dropped?: PromptDroppedError;
};

/**
 * Tracks extension-originated messages while an RPC prompt is executing.
 * A slash command can finish locally while scheduling agent work through
 * pi.sendUserMessage() or pi.sendMessage() with triggerTurn; its result must
 * wait for that work and retain the same message/run ownership callbacks.
 */
export class RpcExtensionUserMessageTracker {
	#scope = new AsyncLocalStorage<RpcExtensionUserMessageScope>();

	promptOptions(): PromptOwnership | undefined {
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
		if (!scope?.active) return;
		const scopedTask = task.then(
			() => {
				scope.hasAgentMessageTask = true;
			},
			error => {
				if (error instanceof PromptDroppedError) scope.dropped = error;
			},
		);
		scope.pendingAgentMessageTasks.add(scopedTask);
		void scopedTask.finally(() => scope.pendingAgentMessageTasks.delete(scopedTask));
	}

	async #waitForAgentMessageTasks(scope: RpcExtensionUserMessageScope): Promise<void> {
		while (scope.pendingAgentMessageTasks.size > 0) {
			await Promise.allSettled(Array.from(scope.pendingAgentMessageTasks));
		}
	}

	watchPrompt<T>(
		startPrompt: () => Promise<T>,
		ownership?: PromptOwnership,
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
 * Route a started prompt's resolution into its `prompt_result`: local-only
 * work completes locally, agent work settles through its owned run, and a
 * rejection reports a failed result (and a command error when still owed).
 */
export function reportPromptResult(input: {
	ticket: RpcPromptTicket;
	prompt: Promise<boolean>;
	results: RpcPromptResults;
	/** Optional command-error response; omit when the command already responded. */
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
 * Forward the admission and claim callbacks to the prompt pipeline. The returned
 * promise resolves at admission or when work settles before admission, and never
 * rejects: failures already go to `onError` and the original `prompt_result`.
 * Ordinary `prompt` awaits it before responding; `abort_and_prompt` does not.
 */
export function watchAndReportPromptResult(input: {
	ticket: RpcPromptTicket;
	startPrompt: (onPromptAdmitted: () => void, onPromptClaimed: (message: AgentMessage) => void) => Promise<boolean>;
	results: RpcPromptResults;
	onError?: (error: Error) => void;
	extensionUserMessageTracker: RpcExtensionUserMessageTracker;
}): Promise<void> {
	const admitted = Promise.withResolvers<void>();
	input.results.unclaimed(input.ticket);
	const onPromptClaimed = (message: AgentMessage) => input.results.claimed(input.ticket, message);
	const tracked = input.extensionUserMessageTracker.watchPrompt(
		() => input.startPrompt(admitted.resolve, onPromptClaimed),
		{ onPromptClaimed, onPromptQueued: messages => input.results.queued(input.ticket, messages) },
	);
	reportPromptResult({
		ticket: input.ticket,
		prompt: tracked.prompt,
		results: input.results,
		onError: input.onError,
		hasExtensionAgentMessageTask: tracked.hasAgentMessageTask,
		waitForExtensionAgentMessageTasks: tracked.waitForAgentMessageTasks,
		droppedExtensionPrompt: tracked.droppedPrompt,
	});
	const settled = () => admitted.resolve();
	void tracked.prompt.then(settled, settled);
	return admitted.promise;
}
