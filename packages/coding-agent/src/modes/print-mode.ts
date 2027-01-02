/**
 * Print mode (single-shot): Send prompts, output result, exit.
 *
 * Used for:
 * - `omp -p "prompt"` - text output
 * - `omp --mode json "prompt"` - JSON event stream
 */
import type { AgentMessage } from "@oh-my-pi/pi-agent-core";
import type { AssistantMessage, AudioContent, ImageContent } from "@oh-my-pi/pi-ai";
import { presentNarrationAsAnswer } from "@oh-my-pi/pi-ai/utils/narration";
import { $flag, isRecord, logger, postmortem, sanitizeText, stringifyJsonLine } from "@oh-my-pi/pi-utils";
import { headlessSlashCommandHost } from "../extensibility/extensions/send-user-input-handler";
import { getSkillSlashCommandName } from "../extensibility/skills";
import { HINDSIGHT_NOTICE_SOURCE } from "../hindsight/state";
import type { MCPManager } from "../mcp/manager";
import { resolveMCPTimeoutMs } from "../mcp/timeout";
import { MNEMOPI_NOTICE_SOURCE } from "../mnemopi/embedding-notice";
import {
	type AgentSession,
	type AgentSessionEvent,
	isHandedBackPromptError,
	PromptDroppedError,
	RESULT_LEFT_OUT_NOTICE_SOURCE,
	SHUTDOWN_CONSOLIDATE_BUDGET_MS,
} from "../session/agent-session";
import { toWireEvent } from "../session/loop-end-wire";
import { COST_GATE_NOTICE_SOURCE } from "../session/cost-gate";
import { CREDENTIAL_DISABLED_NOTICE_SOURCE } from "../session/credential-disabled-notice";
import { SessionExclusiveStopError } from "../session/session-manager";
import { OUTPUT_SCHEMA_NO_RESULT_EXIT_CODE } from "../cli/output-schema";
import { isSilentAbort, USER_INTERRUPT_LABEL } from "../session/messages";
import { flushTelemetryExport } from "../telemetry-export";
import { parseSlashCommand, parseSubcommand } from "../slash-commands/helpers/parse";
import type { SlashCommandRuntime } from "../slash-commands/types";
import type { RetryAttempt } from "../session/turn-recovery";
import { SPOTLIGHT_NOTICE_SOURCE } from "../spotlight/session";
import { finalizeSubprocessOutput } from "../task/executor";
import type { StructuredSubagentSchemaMode, YieldItem } from "../task/task-details";
import {
	endedByDeliberateStop,
	MAX_YIELD_TOOL_ERRORS,
	remindUntilYield,
	supersedesYield,
	toolResultText,
} from "../task/yield-driver";
import { endsRunOnYield, yieldItem } from "../task/yield-sections";
import { resetYieldTurnState } from "../tools/yield";
import { reconnectMcpManagerServer } from "../mcp/oauth-reauth";
import {
	formatPersistenceDurabilityFailure,
	formatPersistenceFailure,
	formatPersistenceNotice,
	writeStderrLineFlushed,
} from "./persistence-failure";
import { initializeExtensions } from "./runtime-init";
import { submitCliPrompt } from "./skill-command";

import { cfgPlanDefaultOnStartup, cfgPlanEnabled } from "../plan-mode/settings";
import { cfgAsyncPrintWake } from "../tools/settings";

/**
 * Options for print mode.
 */
export interface PrintModeOptions {
	/** Output mode: "text" for final response only, "json" for all events */
	mode: "text" | "json";
	/** Array of additional prompts to send after initialMessage */
	messages?: string[];
	/** First message to send (may contain @file content) */
	initialMessage?: string;
	/** Images to attach to the initial message */
	initialImages?: ImageContent[];
	/** Audio recordings to attach to the initial message */
	initialAudios?: AudioContent[];
	/** Offset in `initialMessage` where the positional prompt starts, after stdin and `@file` text. */
	initialCommandStart?: number;
	/** If true, include thinking blocks in text output */
	printThoughts?: boolean;
	/** Whether the caller explicitly started the headless plan flow. */
	planYolo?: boolean;
	/** Whether `--model` holds the run to one model: a prompt that fails then ends the run with that failure. */
	holdsOneModel?: boolean;
	/** Manager returned by session creation; only print mode waits for its servers. */
	mcpManager?: MCPManager;
	/** `--max-time` deadline (epoch ms). It aborts running turns; the background-job wait enforces it itself. */
	deadline?: number;
	/** `--output-schema`: the run's result is its `yield`, checked against this schema; without an accepted one it exits 4. */
	outputSchema?: unknown;
	/** Pass the session's `outputSchemaMode`; unset, the result is checked permissively, as the SDK's default. */
	outputSchemaMode?: StructuredSubagentSchemaMode;
}

/** Matches the longest built-in provider request deadline while bounding tool-loop stalls. */
export const PRINT_MODE_ADVISOR_DRAIN_TIMEOUT_MS = 10 * 60_000;
/** Error exits cannot hold automation for the full normal drain budget. */
export const PRINT_MODE_ERROR_ADVISOR_DRAIN_TIMEOUT_MS = 30_000;
/** Largest setTimeout delay before 32-bit overflow (Node/Bun fire in ~1 ms past this). */
const MAX_TIMER_MS = 2_147_483_647;
/** Exit status of a run the cost gate stopped (`--max-cost` / `session.maxCost` reached). */
export const PRINT_MODE_COST_CAP_EXIT_CODE = 3;

/**
 * `reached` resolves once the `--max-time` deadline (epoch ms) passes, never without one; `cancel` stops the timer.
 * `setTimeout` overflows past 2^31-1 ms and fires in ~1 ms (#12375), and `--max-time 600h` is valid: wait in
 * bounded slices and recheck the absolute deadline after each one.
 */
function untilDeadline(deadline: number | undefined): { reached: Promise<true>; cancel: () => void } {
	const reached = Promise.withResolvers<true>();
	let timer: NodeJS.Timeout | undefined;
	const arm = (): void => {
		if (deadline === undefined) return;
		const remaining = deadline - Date.now();
		if (remaining <= 0) reached.resolve(true);
		else timer = setTimeout(arm, Math.min(remaining, MAX_TIMER_MS));
	};
	arm();
	return { reached: reached.promise, cancel: () => clearTimeout(timer) };
}

/** Sanitize untrusted text (server names, errors) into one stderr-safe line. */
function singleLine(text: string): string {
	return sanitizeText(text).replace(/[\r\n\t]+/g, " ");
}

/** Drop the provider-opaque replay payload (e.g. encrypted reasoning items) before printing. */
function stripProviderPayload<T extends AgentMessage>(message: T): T {
	if (!("providerPayload" in message) || message.providerPayload === undefined) return message;
	const { providerPayload: _providerPayload, ...rest } = message;
	return rest as T;
}

/**
 * Shape an event for `--mode json` output.
 *
 * Removes two classes of bloat so transcripts grow linearly with conversation
 * size instead of quadratically (a single long turn used to re-serialize its
 * whole in-progress message on every streamed delta, producing multi-GB logs):
 * - `message_update` snapshots (`message`, `assistantMessageEvent.partial`,
 *   and the `done`/`error` payloads) are dropped; only the incremental delta
 *   is printed. The authoritative message follows in `message_end`.
 * - `providerPayload` is transport-native replay state, opaque and useless
 *   outside this process.
 * - Loop pauses and the run's end keep the JSON stream's per-loop `agent_end`
 *   shape (`isTerminal`, `yielded`, `awaitingAsyncWork`; see `loop-end-wire.ts`).
 */
export function printableEvent(sessionEvent: AgentSessionEvent): unknown {
	const event = toWireEvent(sessionEvent);
	switch (event.type) {
		case "tool_stream_update":
			return { type: event.type, toolCallId: event.toolCallId, toolName: event.toolName };
		case "message_update": {
			const streamEvent = event.assistantMessageEvent;
			if (streamEvent.type === "done" || streamEvent.type === "error") {
				return {
					type: "message_update",
					assistantMessageEvent: { type: streamEvent.type, reason: streamEvent.reason },
				};
			}
			const { partial: _partial, ...rest } = streamEvent;
			return { type: "message_update", assistantMessageEvent: rest };
		}
		case "message_start":
		case "message_end":
			return { ...event, message: stripProviderPayload(event.message) };
		case "turn_end":
			return {
				...event,
				message: stripProviderPayload(event.message),
				toolResults: event.toolResults.map(stripProviderPayload),
			};
		case "agent_end":
			return { ...event, messages: event.messages.map(stripProviderPayload) };
		default:
			return event;
	}
}

/**
 * Serialized print-mode stdout.
 *
 * process.stdout.write is fire-and-forget: a large final record (e.g. a
 * multi-MB agent_end) can be dropped when the process exits before the pipe
 * drains, truncating the record mid-line while the process still exits 0.
 * Only one write is in flight. Coalesce records already waiting behind it,
 * never delaying an isolated record to fill a batch. Shutdown blocks on
 * {@link drained}. Same truncation class as issue #5309 (issue #7635).
 */
class SerialStdout {
	#tail: Promise<void> = Promise.resolve();
	#queued?: { text: string };
	#failure?: { error: unknown };

	writeLine(text: string): void {
		if (this.#failure) return;
		// Cap combined chunks in UTF-16 code units without scanning UTF-8 bytes.
		// Large records pass through intact, without copying them into another string.
		if (this.#queued && this.#queued.text.length + text.length <= 16 * 1024) {
			this.#queued.text += text;
			return;
		}
		const batch = { text };
		this.#queued = batch;
		this.#tail = this.#tail.then(async () => {
			if (this.#queued === batch) this.#queued = undefined;
			if (this.#failure) return;
			try {
				const { promise, resolve, reject } = Promise.withResolvers<void>();
				process.stdout.write(batch.text, err => (err ? reject(err) : resolve()));
				await promise;
			} catch (error) {
				// Stop at the first failed write, even if shutdown hasn't joined the tail yet.
				this.#failure = { error };
			}
		});
	}

	/** Settles once every line written so far has drained; rejects with the first write error. */
	async drained(): Promise<void> {
		await this.#tail;
		if (this.#failure) throw this.#failure.error;
	}
}

/**
 * Run in print (single-shot) mode.
 *
 * Sends prompts, writes the selected output format, disposes the session, and
 * returns the process exit code for the completed turn.
 */
export async function runPrintMode(session: AgentSession, options: PrintModeOptions): Promise<number> {
	const stdout = new SerialStdout();
	// A signal (SIGINT/SIGTERM/SIGHUP) landing mid-turn drives the exit code
	// through postmortem (130/143/129). Record the reason so the aborted-response
	// branch below never races that with its own ordinary failure status.
	let signalReason: postmortem.Reason | undefined;
	const cancelSignalTeardown = postmortem.register("print-mode-session", async reason => {
		signalReason = reason;
		// Join stdout only after dispose: event forwarding stays live through its
		// bounded run drain, so a tool settling there still enqueues its terminal
		// record. Postmortem exits once this callback settles (issue #18450).
		try {
			await session.dispose({ reason, mnemopiConsolidateTimeoutMs: SHUTDOWN_CONSOLIDATE_BUDGET_MS });
		} catch (error) {
			// The disposal failure stays primary; a write error behind it is secondary.
			await stdout.drained().catch(() => {});
			throw error;
		}
		await stdout.drained();
	});
	try {
		return await runPrintModeCore(session, options, stdout, () => signalReason !== undefined);
	} finally {
		cancelSignalTeardown();
	}
}

async function runPrintModeCore(
	session: AgentSession,
	options: PrintModeOptions,
	stdout: SerialStdout,
	signalTeardownActive: () => boolean,
): Promise<number> {
	const {
		mode,
		messages = [],
		initialMessage,
		initialImages,
		initialAudios,
		initialCommandStart,
		printThoughts,
		planYolo = false,
	} = options;
	session.disableStopTimeTodoReminders();

	// Emit session header for JSON mode
	if (mode === "json") {
		const header = session.sessionManager.getHeader();
		if (header) {
			stdout.writeLine(`${stringifyJsonLine(header)}\n`);
		}
	}
	// The live MCP manager `/mcp` works on, for a dispatched built-in and an extension's `sendUserInput` alike.
	const mcpManager = options.mcpManager;
	const reconnectMcpServer: SlashCommandRuntime["reconnectMcpServer"] = mcpManager
		? async (name, selected) => {
				const state = await reconnectMcpManagerServer(mcpManager, name, selected);
				if (state) {
					// Print mode wires no tools-changed callback; refresh the
					// session binding so later prompts see the recovered tools.
					await session.refreshMCPTools(mcpManager.getTools());
				}
				return state;
			}
		: undefined;
	// `plan.defaultOnStartup` opens fresh *interactive* sessions in plan mode so a
	// human can review the plan before it executes. Headless print mode has no
	// surface to review, approve, or exit a plan from, and the turn carries no
	// deterministic way out of plan mode — the model must voluntarily submit a
	// valid plan with `propose`, and when it does not the run strands until
	// the deadline (issue #8272). So do not honor the startup default here; the
	// supported headless plan flow is `--plan-yolo` (auto-approve → implement),
	// which is wired independently through the prewalk coordinator.
	const planStartupIgnored =
		cfgPlanDefaultOnStartup.get(session.settings) &&
		cfgPlanEnabled.get(session.settings) &&
		session.sessionManager.buildSessionContext().messages.length === 0 &&
		!session.sessionManager.getEntries().some(entry => entry.type === "mode_change") &&
		!planYolo;
	if (planStartupIgnored) {
		process.stderr.write(
			"Note: plan.defaultOnStartup is ignored in print mode (no interactive surface to review the plan). Use --plan-yolo for a headless plan flow.\n",
		);
	}

	// process.stderr.write is fire-and-forget as well: a diagnostic buffered
	// behind a backpressured pipe would still be undelivered when runPrintMode
	// returns, and the caller drains stdout only. Serialize the persistence
	// diagnostics and await the tail before returning.
	let stderrTail: Promise<void> = Promise.resolve();
	const writeStderrLine = (line: string): void => {
		stderrTail = stderrTail
			.then(() => writeStderrLineFlushed(line))
			// A stderr that throws (EPIPE) must not poison the tail: it would skip
			// every later diagnostic and reject the awaited tail below.
			.catch(() => {});
	};
	// Route slash input through the shared dispatcher so builtins run locally
	// (e.g. `/mcp reauth <name>` opens the browser) instead of prompting the
	// model with the literal text. Unknown or non-slash input falls through to
	// the model; a `{ prompt }` residual is forwarded. Diagnostics go to stderr
	// so stdout stays pure model output (critical in JSON mode).
	// The runtime is rebuilt per dispatch: an earlier positional message (e.g.
	// `/move`, `/wt`) may have changed the session cwd, and manager state may
	// have moved since the last one.
	const builtinRuntimeFor = (): SlashCommandRuntime => ({
		session,
		sessionManager: session.sessionManager,
		settings: session.settings,
		cwd: session.sessionManager.getCwd(),
		output: writeStderrLine,
		// The CLI's command: input from outside the session.
		origin: "outside",
		refreshCommands: () => {},
		reloadPlugins: restartExtensions => session.reloadSources(restartExtensions),
		mcpManager,
		reconnectMcpServer,
		// `/retry` only schedules its continuation (`session.retryWithOutcome()` posts a
		// post-prompt task) and returns before the retried turn streams: hold
		// the dispatch open until the session is idle — same pairing as the
		// ACP runtime — or the next CLI-authored message would prompt ~1ms
		// later and race the just-scheduled turn it should follow.
		keepTurnOpenUntilIdle: async () => {
			await session.waitForIdle();
		},
	});
	// Whether a dispatched command consumed an input but failed (usage error,
	// unknown server, refused operation). Print mode is automation surface: a
	// failed `/mcp reauth` must not exit 0, or scripts treat a failed
	// reauthorization as success.
	let builtinFailed = false;
	// Whether any input reached the model as a prompt this invocation. A run
	// where every input was consumed locally creates no assistant turn, so the
	// persisted previous turn must not be reprinted or its old stop reason
	// reused as this run's exit status.
	let admittedAgentTurn = false;
	// The session's cost-cap refusal when the last admitted turn started; a newer one stopped that turn.
	let costCapRefusalBeforeTurn = session.costCapRefusal;
	// The drop of an input the session handed back unserved (it was disposing, say): no earlier answer is printed as
	// that input's, and the run fails unless a signal's teardown owns its exit.
	let droppedInput: Error | undefined;
	/**
	 * Whether a turn ended short of an answer: an error or an abort that is neither silent (plan-mode compaction
	 * transitions) nor a signal teardown's, which postmortem reports with its own exit code (130/143/129).
	 */
	const endedInFailure = (message: AssistantMessage | undefined): boolean =>
		message !== undefined &&
		(message.stopReason === "error" || message.stopReason === "aborted") &&
		!isSilentAbort(message) &&
		!signalTeardownActive();
	// The settled reply of a failed prompt in a run held to one model: the run's result until a `/retry` serves that
	// prompt again. No later prompt runs, and no turn a background job would wake takes its place.
	let failedPrompt: AssistantMessage | undefined;
	// The last reply the session settled, and the failed reply that a turn the current input did not ask for followed
	// (a `session_stop` continuation, a hook's `sendMessage` with `triggerTurn`, a peer's aside). The first such failure
	// stays the input's result: the exit code is the asked model's last error, not the answer of a turn after it.
	let lastSettledReply: AssistantMessage | undefined;
	let failureBeforeUnaskedTurn: AssistantMessage | undefined;
	// The failure a role or list run's `/retry` served again when its attempt settled no reply of the model's: the
	// run's result until a later reply settles. A held run keeps it in `failedPrompt` instead.
	let retriedFailure: AssistantMessage | undefined;
	/** Starts an input: no reply has settled for it, and no unasked turn has followed a failure of it. */
	const startInput = (): void => {
		lastSettledReply = undefined;
		failureBeforeUnaskedTurn = undefined;
	};
	/**
	 * Takes a `/retry`'s result from its attempt's own end, never from a reply found in the session: a failed reply the
	 * model settled; else the failure it served again when the model settled none (a `--max-time` cut before or while
	 * the model replied, say; an abort is no reply of the model's, and a failure only the saved transcript held prints
	 * its own error); else nothing failed (an answer, or a terminal `yield` of its replayed tool calls). In a run held to
	 * one model, a failure that a turn the retry did not ask for then followed stays the result, as it does for a prompt.
	 */
	const settleRetry = async (attempt: RetryAttempt): Promise<void> => {
		const end = await attempt.ended;
		const reply = end.kind === "reply" && end.reply.stopReason !== "aborted" ? end.reply : undefined;
		const failure = reply
			? endedInFailure(reply)
				? reply
				: undefined
			: end.kind === "yield"
				? undefined
				: attempt.retried;
		if (options.holdsOneModel) failedPrompt = failureBeforeUnaskedTurn ?? failure;
		// A role or list run latches nothing: the model's reply to the retry is its last reply in the session.
		else retriedFailure = reply ? undefined : failure;
	};
	// The print-mode-dispatched commands. Only commands whose runtime hooks
	// are real in the headless runtime belong here: each runs a session API
	// (`/mcp reauth` engine, `session.compact`,
	// `session.retry`). Commands whose hooks would be stubs
	// (`/reload keep` and friends) stay undispatched, and so does
	// `/stats`: its dashboard server is in-process (`Bun.serve` inside this
	// one-shot run), so launching it would open a browser tab that dies with
	// the process and report a success the run cannot deliver. Keeping the
	// process alive until the dashboard closes is a separate design
	// decision; until then `/stats` keeps the historic prompt-the-literal
	// behavior of every undispatched command.
	// Matched with the dispatcher's own parser, so `/compact:focus` and
	// `/compact focus` are treated alike; `/mcp` dispatches only `reauth`.
	const PRINT_DISPATCHED_COMMANDS: Record<string, true> = { compact: true, handoff: true, retry: true };
	/**
	 * Dispatch a CLI-authored message as a local command, if it is one.
	 * Only CLI-authored input (`messages`, the positional/-p args) is ever
	 * dispatched. The merged stdin/@file `initialMessage` is attacker-shaped
	 * end to end — `curl … | omp "summarize"` must never run a slash payload
	 * from the pipe as a command — so it always prompts the model as text.
	 * Commands outside the dispatched list keep the historic behavior of
	 * prompting the model with the literal text. Returns whether the message
	 * was consumed locally.
	 */
	const dispatchCliMessage = async (message: string): Promise<boolean> => {
		const parsed = parseSlashCommand(message);
		const dispatched =
			parsed !== null &&
			(parsed.name === "mcp"
				? parseSubcommand(parsed.args).verb === "reauth"
				: Object.hasOwn(PRINT_DISPATCHED_COMMANDS, parsed.name));
		if (!dispatched) return false;
		// `/retry` schedules its model turn outside `promptTurn`
		// (`session.retryWithOutcome()` posts the continuation as a post-prompt task),
		// so run `promptTurn`'s pre-turn prep BEFORE the command executes:
		// the readiness binding (`waitForStartup` + `refreshMCPTools`), the
		// strict `OMP_MCP_REQUIRE_READY` gate, the working indicator, and
		// the uncommitted text output. Without it the retried turn would
		// stream without the MCP tools turn one gets, strict automation
		// would pass on a run it should fail, and turn recovery would treat
		// buffered text as already committed.
		if (parsed.name === "retry" && !(await prepareAgentTurn())) {
			// The strict gate refused the turn the command would schedule:
			// reported, consumed without executing, and the run exits 1.
			return true;
		}
		const { executeAcpBuiltinSlashCommand } = await import("../slash-commands/acp-builtins");
		const refusalBeforeCommand = session.costCapRefusal;
		// A `/retry` is an input of its own: an unasked turn after its attempt's failure leaves that failure the result.
		if (parsed.name === "retry") startInput();
		const result = await executeAcpBuiltinSlashCommand(message, builtinRuntimeFor());
		// The allow-list only matches registered commands, so `false` (not a
		// command) and a `{ prompt }` residual cannot occur; stay defensive.
		if (result === false || "prompt" in result) return false;
		if (result.failed) builtinFailed = true;
		// A builtin that scheduled a real agent turn (`/retry`) admitted that
		// turn: its answer (and stop reason) belong to this run.
		if (result.agentInvoked) {
			admittedAgentTurn = true;
			costCapRefusalBeforeTurn = refusalBeforeCommand;
		}
		if (result.retry) await settleRetry(result.retry);
		// A recovery command may have repaired a server the strict gate
		// failed on, so the gate re-evaluates before the next model turn.
		return true;
	};

	// Discriminates a store failure from any other dispose rejection below.
	let persistenceFailure: Error | undefined;
	session.sessionManager.onPersistenceError(error => {
		persistenceFailure = error;
		writeStderrLine(formatPersistenceFailure(error.message));
	});
	session.sessionManager.onPersistenceNotice(
		notice => writeStderrLine(`Warning: ${formatPersistenceNotice(notice)}`),
		{ includeArchive: true, includeColdStore: true },
	);

	// An --output-schema run's result is the yield that ended its last prompt.
	const schemaRun = options.outputSchema !== undefined;
	const yieldItems: YieldItem[] = [];
	let yielded = false;
	/** A terminal yield is recorded but a newer loop started after it: the result is owed again. */
	let yieldOutdated = false;
	/** Forget the recorded result, sections included: a fresh one must replace it. */
	const forgetYield = (): void => {
		yieldItems.length = 0;
		yielded = false;
		yieldOutdated = false;
		resetYieldTurnState(session.getToolByName("yield"));
	};
	/** Set once the model has had {@link MAX_YIELD_TOOL_ERRORS} yield calls in a row rejected; the run is stopped. */
	let invalidYieldLoop: string | undefined;
	let consecutiveYieldErrors = 0;
	/** A tool result the loop synthesized for a call it cancelled (--max-time, an interrupt), not one the tool returned. */
	const isSyntheticToolResultDetails = (details: unknown): boolean =>
		isRecord(details) && details.__synthetic === true;
	/** Whether the recorded yield was the forced last reminder's: its run is over, whatever is queued. */
	let yieldedForced = false;
	/**
	 * Records the run's yields and decides when a recorded one stops being the result.
	 * - A background result that lands after it (`supersedesYield`) makes its payload wrong: the yield is dropped.
	 * - Any other new model loop that starts while it is recorded (a steer, follow-up, IRC wake or advisor
	 *   continuation the session runs after a terminal yield) means the result is owed again, so `yielded`
	 *   clears and a reminder asks for it if the loop ends without one. Sections and data-less finalizes stay,
	 *   but a complete result (terminal, with `data`) is dropped: a later section must replace it, and the
	 *   assembly would otherwise keep preferring it. The forced last reminder's yield is exempt, and a section
	 *   recorded after it does not end that exemption.
	 * The run's own prompt forgets the previous result first, and reminders are sent while nothing is recorded, so
	 * neither trips this. A loop that starts after the reminder ladder has finished leaves no reminder to ask.
	 */
	const trackYield = (event: AgentSessionEvent): void => {
		if (event.type === "message_start" && (yielded || yieldOutdated) && supersedesYield(event.message)) {
			forgetYield();
		} else if (event.type === "agent_start" && yielded && !yieldedForced) {
			yielded = false;
			yieldOutdated = true;
			const kept = yieldItems.filter(
				item => (Array.isArray(item.type) && item.type.length > 0) || item.data === undefined,
			);
			yieldItems.length = 0;
			yieldItems.push(...kept);
		} else if (event.type === "tool_execution_end" && event.toolName === "yield") {
			// A call cancelled by an abort (Esc, --max-time, a terminal yield's sibling cancel, this run's own stop)
			// was never rejected by the tool.
			const cancelled = session.isAborting || isSyntheticToolResultDetails(event.result?.details);
			if (!event.isError) consecutiveYieldErrors = 0;
			else if (invalidYieldLoop === undefined && !cancelled && ++consecutiveYieldErrors >= MAX_YIELD_TOOL_ERRORS) {
				// Rejected calls spend no schema retry and no reminder, so only this cutoff ends the loop.
				const lastError = toolResultText(event.result);
				invalidYieldLoop = `the model submitted invalid yield results ${consecutiveYieldErrors} times; stopped to avoid an infinite submit loop.${lastError ? ` Last yield error: ${singleLine(lastError)}` : ""}`;
				// A user-interrupt abort also folds a background result into context instead of waking a paid turn.
				session.abort({ reason: USER_INTERRUPT_LABEL }).catch(() => {});
			}
			const item = event.isError ? undefined : yieldItem(event.result?.details);
			if (item) {
				const ends = endsRunOnYield(item, session.forcedFinalYield);
				// The forced last reminder's yield ended the run: a section a later loop sends cannot replace it.
				if (!ends && yielded && yieldedForced) return;
				yieldItems.push(item);
				yieldOutdated = false;
				yieldedForced = session.forcedFinalYield;
				yielded = ends;
			}
		}
	};

	// Always subscribe to enable session persistence via _handleAgentEvent
	session.subscribe(event => {
		if (schemaRun) trackYield(event);
		if (event.type === "message_end" && event.message.role === "assistant") {
			lastSettledReply = event.message;
			retriedFailure = undefined;
		} else if (
			event.type === "message_start" &&
			(event.message.role === "custom" || event.message.role === "user") &&
			// An automatic retry's or fallback walk's turn is the asked turn going on.
			!session.isRetrying &&
			endedInFailure(lastSettledReply)
		) {
			failureBeforeUnaskedTurn ??= lastSettledReply;
		}
		// In JSON mode, output all events
		if (mode === "json") {
			stdout.writeLine(`${stringifyJsonLine(printableEvent(event))}\n`);
		} else if (
			event.type === "notice" &&
			(event.source === CREDENTIAL_DISABLED_NOTICE_SOURCE ||
				event.source === COST_GATE_NOTICE_SOURCE ||
				event.source === HINDSIGHT_NOTICE_SOURCE ||
				event.source === MNEMOPI_NOTICE_SOURCE ||
				event.source === SPOTLIGHT_NOTICE_SOURCE ||
				event.source === RESULT_LEFT_OUT_NOTICE_SOURCE)
		) {
			// Text mode renders no session notices, but an automatic sign-out must not stay
			// hidden behind a sibling account that quietly answers the prompt, a run must
			// say when it crossed its cost thresholds, a memory failure must not pass
			// as an answer that used memories, Spotlight must say when it lost its
			// credential or Cloud access and fell back to unranked cuts, and a background
			// result the exit could not write to the transcript must not vanish into the log.
			writeStderrLine(event.source === COST_GATE_NOTICE_SOURCE ? event.message : `Warning: ${event.message}`);
		} else if (event.type === "auto_retry_start") {
			// Text mode shows only `Working...` while a turn runs; a turn stuck retrying
			// (offline, an outage) must say why instead of looking like a slow answer.
			writeStderrLine(`Retrying (${event.attempt}/${event.maxAttempts}): ${singleLine(event.errorMessage)}`);
		}
		if (event.type === "retry_fallback_succeeded") {
			// In every mode: the answer came from a later entry of a model list or chain, not the model the run started on.
			writeStderrLine(`Answered by fallback model ${event.model}`);
		}
	});

	// Extensions start only now: a turn a `session_start` handler's send starts reports through the subscription above.
	// Its sends are awaited before the first prompt, as subagents do: a send that starts a turn would otherwise race
	// that prompt, which then fails as busy. `--max-time` bounds extension startup and that wait: past it the run
	// fails, and a send still pending (held by an `input` handler, say) stops before it dispatches.
	// The clock decides, not only the timer: a handler that holds the event loop past the deadline goes on
	// before the timer can fire. Once seen, the stop holds, whatever the clock reads later.
	// A session with no extension runner (one built without `createAgentSession`, which always makes one) has no
	// extension startup, so none to cut. Its command-line inputs then run also past `--max-time`: only the agent's
	// own deadline and the checks after the inputs bound the run.
	const extensionStartup = session.extensionRunner !== undefined;
	const startupDeadline = untilDeadline(options.deadline);
	const startupStopped = new Error("--max-time reached before the extension input was sent.");
	let startupStop: Error | undefined;
	// Closed once startup ends in time: input a command-line turn sends later is not startup input.
	let startupOpen = true;
	const stopStartupInput = (): Error | undefined => {
		if (startupOpen && options.deadline !== undefined && Date.now() >= options.deadline) startupStop = startupStopped;
		return startupStop;
	};
	let startupSends: Promise<unknown>[] | undefined = [];
	// Set up extensions for print mode (no UI, no command context)
	const initialized = initializeExtensions(session, {
		mode: mode === "json" ? "json" : "print",
		reportSendError: (action, err) => {
			process.stderr.write(
				`Extension ${action === "extension_send" ? "sendMessage" : "sendUserMessage"} failed: ${err.message}\n`,
			);
		},
		reportRuntimeError: err => {
			process.stderr.write(`Extension error (${err.extensionPath}): ${err.error}\n`);
		},
		slashCommandHost: headlessSlashCommandHost(session, { mcpManager, reconnectMcpServer }),
		trackExtensionSend: task => {
			startupSends?.push(task.catch(() => {}));
		},
		sendUserInputStop: stopStartupInput,
	}).then(() => false);
	// Past the deadline, initialization goes on unobserved until teardown disposes the session.
	initialized.catch(() => {});
	let startupExpired = false;
	try {
		if (extensionStartup) {
			startupExpired =
				(await Promise.race([initialized, startupDeadline.reached])) || stopStartupInput() !== undefined;
			while (startupSends.length > 0 && !startupExpired) {
				const sends = Promise.all(startupSends.splice(0)).then(() => false);
				startupExpired = (await Promise.race([sends, startupDeadline.reached])) || stopStartupInput() !== undefined;
			}
		}
	} finally {
		startupDeadline.cancel();
	}
	startupSends = undefined;
	if (startupExpired) {
		startupStop = startupStopped;
		writeStderrLine("Error: --max-time reached before the extension sends made at startup ended.");
	} else {
		startupOpen = false;
	}
	// A yield loop a startup turn ran into stopped that turn only: the command-line inputs still run, each owing
	// its own result.
	invalidYieldLoop = undefined;
	consecutiveYieldErrors = 0;

	const timeoutMs = resolveMCPTimeoutMs();
	const strict = $flag("OMP_MCP_REQUIRE_READY");
	let strictMCPFailure = false;
	// Warn once per unavailable server across evaluations: readiness is
	// re-evaluated after a dispatched recovery command, and a still-broken
	// server must not repeat its warning on every pass.
	const warnedUnavailable = new Set<string>();
	/** Await manager startup and bind its current tool set; report unavailable server names. */
	const evaluateReadiness = async (): Promise<string[]> => {
		if (!options.mcpManager) return [];
		const readiness = await options.mcpManager.waitForStartup(timeoutMs);
		// The manager's initial callback may have fired before SDK wiring, or a
		// reconnect may have fired it without awaiting the session mutation.
		// Refresh is serialized by AgentSession, so turn one sees the final snapshot.
		await session.refreshMCPTools(options.mcpManager.getTools());
		const unavailable: string[] = [];
		for (const name of readiness.pending) {
			const server = singleLine(name);
			unavailable.push(server);
			if (warnedUnavailable.has(server)) continue;
			warnedUnavailable.add(server);
			const after = timeoutMs > 0 ? ` after ${timeoutMs}ms` : "";
			writeStderrLine(`Warning: MCP server "${server}" not ready${after}; its tools are unavailable for this run.`);
		}
		for (const { name, error } of readiness.failed) {
			const server = singleLine(name);
			unavailable.push(server);
			if (warnedUnavailable.has(server)) continue;
			warnedUnavailable.add(server);
			writeStderrLine(
				`Warning: MCP server "${server}" failed to connect: ${singleLine(error)}; its tools are unavailable for this run.`,
			);
		}
		return unavailable;
	};
	// Readiness is evaluated lazily — before the first model turn, and again
	// after a dispatched recovery command — never up front: `/mcp reauth` must
	// run before the strict gate decides, or strict automation could never
	// repair the very server the gate failed on.
	let unavailable: string[] = [];
	let readinessDirty = true;
	const ensureReadiness = async (): Promise<void> => {
		if (!readinessDirty) return;
		unavailable = await evaluateReadiness();
		readinessDirty = false;
	};
	const reportStrictFailure = (): void => {
		if (strictMCPFailure) return;
		writeStderrLine(`Error: MCP servers not ready: ${unavailable.join(", ")}`);
		strictMCPFailure = true;
	};

	let wroteTextWorkingIndicator = false;
	const writeTextWorkingIndicator = (): void => {
		if (mode !== "text" || wroteTextWorkingIndicator) return;
		process.stderr.write("Working...\n");
		wroteTextWorkingIndicator = true;
	};
	/**
	 * Pre-turn prep shared by `promptTurn` and the dispatched
	 * turn-scheduling commands (`/retry`): readiness binding, the strict
	 * gate, the working indicator, and the text output sink. Returns whether
	 * the turn may run. Text mode prints nothing until the run settles; JSON
	 * mode streams live, and its consumer drops an attempt whose error
	 * `message_end` is followed by `auto_retry_start`.
	 */
	const prepareAgentTurn = async (): Promise<boolean> => {
		await ensureReadiness();
		if (strict && unavailable.length > 0) {
			reportStrictFailure();
			return false;
		}
		writeTextWorkingIndicator();
		session.setTextOutput(mode === "text" ? "buffered" : "discardable");
		return true;
	};
	// Read only once a prompt parses as `/skill:<name>`.
	const cliPromptHost = {
		session,
		get skillCommands() {
			return new Map(
				session.skillsSettings?.enableSkillCommands === false
					? []
					: session.skills.map(skill => [getSkillSlashCommandName(skill), skill] as const),
			);
		},
	};
	/**
	 * Records an input the session handed back with no turn: dropped, or refused before its start (no model, no
	 * credential). A cost-cap refusal reports itself later. Any other one leaves this input unserved, so no earlier
	 * answer is printed as its result; a signal's teardown still owns the error report and the exit status then.
	 */
	const recordUnservedInput = (error: unknown): void => {
		if (!(error instanceof PromptDroppedError || (error instanceof Error && isHandedBackPromptError(error)))) {
			throw error;
		}
		if (session.costCapRefusal !== costCapRefusalBeforeTurn) return;
		droppedInput = error;
		if (!signalTeardownActive()) writeStderrLine(`Error: ${error.message}`);
	};
	/**
	 * Prompt the model with one input, gated on strict MCP readiness. A `/skill:<name>` in the positional text (from
	 * `commandStart`) runs that skill; stdin and `@file` text never select one.
	 */
	const promptTurn = async (
		text: string,
		images?: PrintModeOptions["initialImages"],
		commandStart?: number,
		audios?: PrintModeOptions["initialAudios"],
	): Promise<void> => {
		if (!(await prepareAgentTurn())) return;
		admittedAgentTurn = true;
		costCapRefusalBeforeTurn = session.costCapRefusal;
		// Each prompt owes its own result; a `/retry` goes on with the same prompt.
		if (schemaRun) {
			forgetYield();
			consecutiveYieldErrors = 0;
		}
		const previousReply = session.getLastAssistantMessage();
		startInput();
		try {
			await logger.time("print:prompt", () =>
				submitCliPrompt(cliPromptHost, text, { images, audios, commandStart, throwOnDrop: true }),
			);
		} catch (error) {
			recordUnservedInput(error);
			return;
		}
		// `prompt` resolves once the turn's retries and recovery settled, so its last reply is the prompt's outcome.
		const reply = session.getLastAssistantMessage();
		// Only a run held to one model latches a failed prompt; a role or list run goes on to its later prompts.
		if (options.holdsOneModel) {
			if (failureBeforeUnaskedTurn) failedPrompt = failureBeforeUnaskedTurn;
			else if (reply !== previousReply && endedInFailure(reply)) failedPrompt = reply;
		}
	};

	// Inputs run in order. The merged stdin/@file message is never dispatched
	// (see dispatchCliMessage): it always prompts the model with its text. A run whose extension
	// startup --max-time cut runs none of them.
	if (initialMessage !== undefined && !startupExpired) {
		await promptTurn(initialMessage, initialImages, initialCommandStart, initialAudios);
	}
	// Remaining messages are CLI-authored: dispatch the recovery command as
	// reached, prompt everything else.
	for (const message of messages) {
		if (startupExpired || strictMCPFailure || invalidYieldLoop !== undefined || droppedInput) break;
		if (await dispatchCliMessage(message)) {
			readinessDirty = true;
			continue;
		}
		// A failed prompt of a run held to one model is the run's result: a later prompt's answer would take its
		// place and exit 0. A command (`/retry`) may still follow it.
		if (failedPrompt) break;
		await promptTurn(message);
	}
	// A run with no model turn (every input consumed locally, or none) still
	// reports strict unreadiness: `OMP_MCP_REQUIRE_READY=1 omp -p '/mcp reauth
	// foo'` that failed to repair its server exits with the strict error, not
	// only the builtin's own failure.
	if (strict && !admittedAgentTurn && !strictMCPFailure && !startupExpired) {
		await ensureReadiness();
		if (unavailable.length > 0) reportStrictFailure();
	}

	// Default (`async.printWake`, forced by `--wait-async`): background jobs the run started
	// would otherwise be cancelled by the dispose below. Keep the process alive until
	// the run ends: each job's async-result (or a child agent's message) resumes the
	// same run for another loop, and the session ends the run once no wake source
	// remains. This runs before the headless advisor drain because these follow-ups
	// are primary turns whose answer print mode still reports. The `--max-time`
	// deadline only aborts running turns, not a paused run or a retry backoff sleep,
	// so the wait races it; reaching it cancels the jobs and any pending retry
	// (dispose below) and fails the run. Signal teardown disposes the session, which
	// ends the wait. A startup wait past the deadline fails the run the same way.
	let asyncWaitExpired = startupExpired;
	const printWake =
		admittedAgentTurn &&
		!strictMCPFailure &&
		!droppedInput &&
		failedPrompt === undefined &&
		cfgAsyncPrintWake.get(session.settings);
	const waitForRunEnd = async (): Promise<void> => {
		// A stopped invalid-yield loop ends the run: dispose cancels the jobs it would have waited for. So does a
		// startup past --max-time, in every output mode: dispose stops a startup turn still running.
		if (invalidYieldLoop !== undefined || startupExpired) return;
		if (!printWake) {
			// A loop the session runs after a terminal yield (a steer) is still the run's turn, not background work.
			if (schemaRun) await session.waitForIdle();
			return;
		}
		const deadline = untilDeadline(options.deadline);
		// Dispose cancels the jobs and retry recovery; an abandoned wait then resolves or rejects unobserved.
		const expires = async (work: Promise<void>): Promise<boolean> => {
			if (!(await Promise.race([work.then(() => false), deadline.reached]))) return false;
			work.catch(() => {});
			return true;
		};
		try {
			// A run that ended just as the deadline fired is complete: its answer stands.
			asyncWaitExpired = (await expires(session.waitForRunEnd())) && session.isRunActive;
		} finally {
			deadline.cancel();
		}
		if (asyncWaitExpired) {
			writeStderrLine("Error: --max-time reached before the run ended; unfinished holding jobs were cancelled.");
		}
	};
	await waitForRunEnd();

	// A model that ends without the yield an --output-schema run needs gets the subagent reminders. Each
	// reminder is another turn of this run: `--max-time` aborts it, and the background wait follows it.
	if (schemaRun && admittedAgentTurn && !strictMCPFailure && !droppedInput && failedPrompt === undefined) {
		await remindUntilYield({
			session,
			structured: true,
			yielded: () => yielded,
			stopped: () =>
				signalTeardownActive() ||
				invalidYieldLoop !== undefined ||
				droppedInput !== undefined ||
				failedPrompt !== undefined ||
				endedByDeliberateStop(session) ||
				session.costCapRefusal !== costCapRefusalBeforeTurn ||
				(options.deadline !== undefined && Date.now() >= options.deadline),
			send: async (reminder, promptOptions) => {
				startInput();
				try {
					await session.prompt(reminder, { ...promptOptions, runCommands: false });
				} catch (error) {
					recordUnservedInput(error);
					return;
				}
				// Forced for the reminder's own turn only: a turn a background result starts may send sections again.
				session.forcedFinalYield = false;
				await waitForRunEnd();
				// Only a run held to one model latches a failed turn; a role or list run's result stays its last reply.
				if (options.holdsOneModel && failureBeforeUnaskedTurn) failedPrompt = failureBeforeUnaskedTurn;
			},
		});
	}

	// From this point onward a late blocker must be recorded without starting a
	// primary turn whose response print mode would never emit.
	session.prepareForHeadlessAdvisorDrain();
	// Past --max-time a follow-up turn can still sit in retry backoff, which this wait
	// includes and only dispose cancels: skip it so teardown can run.
	if (!asyncWaitExpired) await session.waitForIdle();

	// Read via the session accessor, not the raw state tail: a classifier
	// refusal is pruned from active context at settle, and an aborted turn
	// can trail synthetic tool results — both would hide the terminal
	// assistant message (and its error) from a last-element read.
	// After a dropped input the last assistant message answers an earlier input, not that one: it is not the result.
	// A failed prompt stays the result whatever replied after it; a `/retry` the model settled no reply to leaves the
	// failure it served again the result until a later reply.
	const assistantMsg =
		failedPrompt ??
		retriedFailure ??
		(admittedAgentTurn && !droppedInput ? session.getLastAssistantMessage() : undefined);
	// A request refused during the last admitted turn ends the run short of an
	// answer; the refusal (already on stderr, or a `cost-gate` notice in the JSON
	// stream) is the outcome, with its own exit code.
	const costCapped = admittedAgentTurn && !strictMCPFailure && session.costCapRefusal !== costCapRefusalBeforeTurn;
	// The terminal stop reason decides the process exit code in every output
	// mode: `--mode json` used to report success for the same turn-fatal error
	// text mode exits 1 on (issue #11498).
	const terminalFailure =
		invalidYieldLoop === undefined && !strictMCPFailure && !costCapped && endedInFailure(assistantMsg);
	const answered = !terminalFailure && !strictMCPFailure && !asyncWaitExpired && !costCapped && !droppedInput;

	// An --output-schema run reports its yield, never the assistant's prose.
	let schemaResult: string | undefined;
	let schemaFailed = false;
	if (schemaRun && answered && !signalTeardownActive()) {
		const finalized = yielded
			? finalizeSubprocessOutput({
					rawOutput: "",
					exitCode: 0,
					stderr: "",
					doneAborted: false,
					signalAborted: false,
					yieldItems,
					outputSchema: options.outputSchema,
					outputSchemaMode: options.outputSchemaMode,
				})
			: undefined;
		if (invalidYieldLoop !== undefined) {
			schemaFailed = true;
			writeStderrLine(`Error: ${invalidYieldLoop}`);
		} else if (finalized?.abortedViaYield) {
			// With printWake off nothing waits for the background work, so the model's own stated blocker is the report.
			schemaFailed = true;
			writeStderrLine(`Error: ${singleLine(finalized.stderr)}`);
		} else if (!printWake && session.isRunActive) {
			// A background result may still supersede the recorded yield, and nothing waits for it.
			schemaFailed = true;
			writeStderrLine(
				"Error: the run still has background work (jobs, subagents or pending results) and async.printWake is off; pass --wait-async to wait for it.",
			);
		} else if (!finalized) {
			schemaFailed = true;
			writeStderrLine("Error: the run ended without a yield result.");
		} else {
			const structured = finalized.structuredOutput;
			if (finalized.exitCode !== 0) {
				schemaFailed = true;
				writeStderrLine(`Error: ${singleLine(finalized.stderr)}`);
			} else {
				schemaResult = JSON.stringify(structured?.data);
				if (structured?.status === "invalid") {
					writeStderrLine(
						`Warning: the result does not match --output-schema: ${singleLine(structured.error ?? "")}`,
					);
				}
			}
		}
	}

	// In text mode, output the final response. A terminal failure prints only
	// the error line below; JSON mode already emitted the assistant message and
	// stop reason through the event subscription.
	if (mode === "text" && answered) {
		if (assistantMsg) {
			if (
				assistantMsg.errorMessage &&
				assistantMsg.stopReason !== "error" &&
				assistantMsg.stopReason !== "aborted"
			) {
				process.stderr.write(`${sanitizeText(assistantMsg.errorMessage)}\n`);
			}

			// Output text content; narration the provider returned as thinking is part of the reply.
			// An --output-schema run prints only its result.
			if (!schemaRun) {
				for (const content of presentNarrationAsAnswer(assistantMsg).content) {
					if (content.type === "text") {
						stdout.writeLine(`${sanitizeText(content.text)}\n`);
					} else if (printThoughts && content.type === "thinking" && content.thinking.trim().length > 0) {
						stdout.writeLine(`${sanitizeText(content.thinking)}\n`);
					}
				}
			}
		}
		if (schemaResult !== undefined) stdout.writeLine(`${schemaResult}\n`);
		session.setTextOutput("committed");
	}

	// A turn-fatal exit cannot hold automation for the full normal drain budget. A run
	// past --max-time skips the drain entirely: its jobs are still live until dispose.
	if (!strictMCPFailure && !asyncWaitExpired) {
		// Print mode's drain budget covers a fallback-chain switch; the reviewer's
		// verdict is the point of a headless advisor run, so wait through recovery,
		// and wait on `strict` reviewers past the budget like every primary boundary.
		await session.waitForAdvisorCatchup(
			terminalFailure || costCapped || droppedInput
				? PRINT_MODE_ERROR_ADVISOR_DRAIN_TIMEOUT_MS
				: PRINT_MODE_ADVISOR_DRAIN_TIMEOUT_MS,
			{ waitThroughRecovery: true, strictWithoutDeadline: true },
		);
	}
	// Error spans must reach the exporter; the postmortem `exit` handler can't await.
	if (terminalFailure) await flushTelemetryExport();

	// Block shutdown until every serialized stdout write (including the final
	// agent_end and late JSON advisor events) has drained; process.exit would
	// otherwise discard the buffered tail and truncate the last record.
	// Dispose before returning the status instead of hard-exiting ahead of it:
	// the awaited `dispose()` runs the browser reaper (releaseTabsForOwner), so
	// an OMP-owned Chromium cannot survive the exit (issue #5643).
	//
	// A latched store failure rethrows from `dispose()`; report it as lost
	// durability rather than letting it escape as a raw fatal dump. The latch
	// holds the latest failure, which may not be the one the observer first heard.
	// An exclusive stop already wrote its reason to stderr.
	let durabilityFailure = false;
	try {
		await stdout
			.drained()
			.finally(() => session.dispose({ mnemopiConsolidateTimeoutMs: SHUTDOWN_CONSOLIDATE_BUDGET_MS }));
	} catch (error) {
		if (error instanceof SessionExclusiveStopError) durabilityFailure = true;
		else {
			const latched = persistenceFailure && session.sessionManager.getPersistenceFailure();
			if (!latched || error !== latched) throw error;
			durabilityFailure = true;
			writeStderrLine(formatPersistenceDurabilityFailure(latched.message));
			await stderrTail;
		}
	}

	// Event forwarding stays live during disposal (e.g. a settling tool).
	await stdout.drained();

	// The terminal failure goes to stderr in both modes, after dispose, without terminating the process here: text
	// mode prints it as before, and JSON mode keeps its event on stdout and adds the same line for the caller's log.
	if (terminalFailure && assistantMsg) {
		const errorLine = sanitizeText(assistantMsg.errorMessage || `Request ${assistantMsg.stopReason}`);
		if (!process.stderr.write(`${errorLine}\n`)) {
			const { promise, resolve } = Promise.withResolvers<void>();
			process.stderr.once("drain", resolve);
			await promise;
		}
	}

	await stderrTail;
	// A run without a valid result exits 4, even when a command was refused or persistence failed: the schema
	// check runs only when no turn failed, no wait expired and strict MCP held, so it outranks only those two.
	if (schemaFailed) return OUTPUT_SCHEMA_NO_RESULT_EXIT_CODE;
	// A signal's teardown owns the exit status of a run whose input it dropped (postmortem: 130/143/129).
	const droppedFailure = droppedInput !== undefined && !signalTeardownActive();
	if (
		terminalFailure ||
		durabilityFailure ||
		strictMCPFailure ||
		builtinFailed ||
		asyncWaitExpired ||
		droppedFailure
	) {
		return 1;
	}
	return costCapped ? PRINT_MODE_COST_CAP_EXIT_CODE : 0;
}
