/**
 * Print mode (single-shot): Send prompts, output result, exit.
 *
 * Used for:
 * - `omp -p "prompt"` - text output
 * - `omp --mode json "prompt"` - JSON event stream
 */
import type { AgentMessage, AgentRouteStop } from "@oh-my-pi/pi-agent-core";
import type { AssistantMessage, ImageContent } from "@oh-my-pi/pi-ai";
import { errorDisplayText } from "@oh-my-pi/pi-ai/error/error-text";
import { httpErrorReason } from "@oh-my-pi/pi-ai/error/http-body";
import { presentNarrationAsAnswer } from "@oh-my-pi/pi-ai/utils/narration";
import { $flag, formatDuration, logger, postmortem, sanitizeText, stringifyDeepJson } from "@oh-my-pi/pi-utils";
import { headlessSlashCommandHost } from "../extensibility/extensions/send-user-input-handler";
import { HINDSIGHT_NOTICE_SOURCE } from "../hindsight/state";
import type { MCPManager } from "../mcp/manager";
import { resolveMCPTimeoutMs } from "../mcp/timeout";
import {
	type AgentSession,
	type AgentSessionEvent,
	PromptDroppedError,
	SHUTDOWN_CONSOLIDATE_BUDGET_MS,
} from "../session/agent-session";
import { COST_GATE_NOTICE_SOURCE } from "../session/cost-gate";
import { CREDENTIAL_DISABLED_NOTICE_SOURCE } from "../session/credential-disabled-notice";
import { isSilentAbort } from "../session/messages";
import { SessionExclusiveStopError } from "../session/session-manager";
import { attachStorageUserWarnings, writeStorageWarningToStderr } from "../session/storage-user-warnings";
import { RETRY_NOTICE_SOURCE } from "../session/turn-recovery";
import { flushTelemetryExport } from "../telemetry-export";
import { parseSlashCommand, parseSubcommand } from "../slash-commands/helpers/parse";
import type { SlashCommandRuntime } from "../slash-commands/types";
import { reconnectMcpManagerServer } from "../mcp/oauth-reauth";
import {
	disposalFailures,
	formatPersistenceDurabilityFailure,
	formatPersistenceFailure,
	formatPersistenceNotice,
} from "./persistence-failure";
import { initializeExtensions } from "./runtime-init";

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
	/** If true, include thinking blocks in text output */
	printThoughts?: boolean;
	/** Whether the caller explicitly started the headless plan flow. */
	planYolo?: boolean;
	/** Manager returned by session creation; only print mode waits for its servers. */
	mcpManager?: MCPManager;
	/** `--max-time` deadline (epoch ms). It aborts running turns; the background-job wait enforces it itself. */
	deadline?: number;
}

/** Matches the longest built-in provider request deadline while bounding tool-loop stalls. */
export const PRINT_MODE_ADVISOR_DRAIN_TIMEOUT_MS = 10 * 60_000;
/** Error exits cannot hold automation for the full normal drain budget. */
export const PRINT_MODE_ERROR_ADVISOR_DRAIN_TIMEOUT_MS = 30_000;
/** Largest setTimeout delay before 32-bit overflow (Node/Bun fire in ~1 ms past this). */
const MAX_TIMER_MS = 2_147_483_647;
/** Exit status of a run the cost gate stopped (`--max-cost` / `session.maxCost` reached). */
export const PRINT_MODE_COST_CAP_EXIT_CODE = 3;

/** Sanitize untrusted text (server names, errors) into one stderr-safe line. */
function singleLine(text: string): string {
	return sanitizeText(text).replace(/[\r\n\t]+/g, " ");
}

/**
 * The failed turns the saved conversation keeps before `answer` in its run, in order. A retry that kept a failed turn
 * (its tool calls never ran, so their synthetic results replay safely) and a malformed call's continuation go on from
 * that turn, and mark it `continued` in the session once the answer settles: the model takes its text as said, and
 * `answer` holds only the rest. Text mode held that text back while it streamed, so it prints it before `answer`. A
 * kept turn whose mark could not be saved is not printed: a reloaded session leaves it out, and the warning that names
 * the lost mark quotes its text. The walk stops at the input that started the run, and at an earlier finished answer:
 * a turn kept before that one (a job's result woke the session for another turn since) is not what `answer` went on
 * from. Empty when `messages` does not hold `answer`.
 */
function keptFailedTurns(messages: readonly AgentMessage[], answer: AssistantMessage): AssistantMessage[] {
	const kept: AssistantMessage[] = [];
	for (let index = messages.lastIndexOf(answer) - 1; index >= 0; index--) {
		const message = messages[index]!;
		if (message.role === "user") break;
		if (message.role !== "assistant") continue;
		if (message.stopReason === "stop") break;
		if ((message.stopReason === "error" || message.stopReason === "aborted") && message.continued === true) {
			kept.unshift(message);
		}
	}
	return kept;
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
 */
export function printableEvent(event: AgentSessionEvent): unknown {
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
 * JSON mode writes every event of the run, the whole conversation again in `agent_end`: an event
 * nested past `JSON.stringify`'s recursion (a tool call's arguments are any JSON) skips the attempt
 * that would run out of stack (1.5 s or more each time) and goes to the deep writer.
 */
const EVENT_JSON = { probeDepth: true } as const;

/**
 * Serialized print-mode stdout.
 *
 * process.stdout.write is fire-and-forget: a large final record (e.g. a
 * multi-MB agent_end) can be dropped when the process exits before the pipe
 * drains, truncating the record mid-line while the process still exits 0.
 * Each line waits on the previous write's completion callback so records stay
 * ordered and honor backpressure; shutdown blocks on {@link drained}. Same
 * truncation class as issue #5309 (issue #7635).
 */
class SerialStdout {
	#tail: Promise<void> = Promise.resolve();

	writeLine(text: string): void {
		this.#tail = this.#tail.then(() => {
			const { promise, resolve, reject } = Promise.withResolvers<void>();
			process.stdout.write(text, err => {
				if (err) reject(err);
				else resolve();
			});
			return promise;
		});
	}

	/** Settles once every line written so far has drained; rejects with the first write error. */
	drained(): Promise<void> {
		return this.#tail;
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
	// The storage provider's warnings go to stderr: stdout is the answer (or the JSON stream).
	const detachStorageWarnings = attachStorageUserWarnings(writeStorageWarningToStderr);
	try {
		return await runPrintModeCore(session, options, stdout, () => signalReason !== undefined);
	} finally {
		detachStorageWarnings();
		cancelSignalTeardown();
	}
}

async function runPrintModeCore(
	session: AgentSession,
	options: PrintModeOptions,
	stdout: SerialStdout,
	signalTeardownActive: () => boolean,
): Promise<number> {
	const { mode, messages = [], initialMessage, initialImages, printThoughts, planYolo = false } = options;
	session.disableStopTimeTodoReminders();

	// Emit session header for JSON mode
	if (mode === "json") {
		const header = session.sessionManager.getHeader();
		if (header) {
			stdout.writeLine(`${JSON.stringify(header)}\n`);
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

	// process.stderr.write is fire-and-forget as well: a diagnostic buffered
	// behind a backpressured pipe would still be undelivered when runPrintMode
	// returns, and the caller drains stdout only. Serialize the persistence
	// diagnostics and await the tail before returning.
	let stderrTail: Promise<void> = Promise.resolve();
	const writeStderrLine = (line: string): void => {
		stderrTail = stderrTail
			.then(async () => {
				if (process.stderr.write(`${line}\n`)) return;
				const { promise, resolve } = Promise.withResolvers<void>();
				// A closed stream never emits `drain`; resolve on error/close too so
				// an undeliverable diagnostic cannot strand the tail.
				const settle = (): void => {
					process.stderr.off("drain", settle);
					process.stderr.off("error", settle);
					process.stderr.off("close", settle);
					resolve();
				};
				process.stderr.on("drain", settle);
				process.stderr.on("error", settle);
				process.stderr.on("close", settle);
				await promise;
			})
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
		// A `/compact` or `/handoff` is recorded as the CLI's; another pass holding the session refuses it as a
		// notice, not a failure, so the run still exits 0.
		maintenanceInitiator: "print",
		refreshCommands: () => {},
		reloadPlugins: () => Promise.resolve(),
		mcpManager,
		reconnectMcpServer,
		// `/retry` only schedules its continuation (`session.retry()` posts a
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
	let droppedInput: PromptDroppedError | undefined;
	// The route stop the last run ended with, when the router let no request go out. Only a run that starts clears
	// it: an input that starts none (a local extension command) leaves the last run's outcome as the result.
	let lastRunRouteStop: AgentRouteStop | undefined;
	// The print-mode-dispatched commands. Only commands whose runtime hooks
	// are real in the headless runtime belong here: each runs a session API
	// (`/mcp reauth` engine, `session.compact`, `session.handoff`,
	// `session.retry`). Commands whose hooks would be stubs
	// (`/reload-plugins` and friends) stay undispatched, and so does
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
		// (`session.retry()` posts the continuation as a post-prompt task),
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
		// A recovery command may have repaired a server the strict gate
		// failed on, so the gate re-evaluates before the next model turn.
		return true;
	};

	// Always subscribe to enable session persistence via _handleAgentEvent.
	// Subscribed before initializeExtensions so events from a turn a
	// session_start/resources_discover handler triggers are not lost.
	session.subscribe(event => {
		if (event.type === "agent_start") lastRunRouteStop = undefined;
		else if (event.type === "agent_end") lastRunRouteStop = event.stop;
		// In JSON mode, output all events
		if (mode === "json") {
			stdout.writeLine(`${stringifyDeepJson(printableEvent(event), EVENT_JSON)}\n`);
			// A retry's end that could not save a record of the turn says so on stderr too, as text mode does: a
			// caller that reads only the exit and stderr would take the saved transcript for whole.
			if (event.type === "notice" && event.source === RETRY_NOTICE_SOURCE) {
				writeStderrLine(`Warning: ${singleLine(event.message)}`);
			}
		} else if (event.type === "notice" && event.source === RETRY_NOTICE_SOURCE) {
			// Text mode renders no session notices, but a run must not exit on its error while the saved transcript
			// silently lacks that error, the user's stop or a retry's outcome; nor exit as a success then (below).
			writeStderrLine(`Warning: ${singleLine(event.message)}`);
		} else if (
			event.type === "notice" &&
			(event.source === CREDENTIAL_DISABLED_NOTICE_SOURCE ||
				event.source === COST_GATE_NOTICE_SOURCE ||
				event.source === HINDSIGHT_NOTICE_SOURCE)
		) {
			// Text mode renders no session notices, but an automatic sign-out must not stay
			// hidden behind a sibling account that quietly answers the prompt, a run must
			// say when it crossed its cost thresholds, and a memory failure must not pass
			// as an answer that used memories.
			writeStderrLine(event.source === COST_GATE_NOTICE_SOURCE ? event.message : `Warning: ${event.message}`);
		} else if (event.type === "auto_retry_start") {
			// Text mode shows only `Working...` while a turn runs; a turn stuck retrying
			// (offline, an outage) must say why instead of looking like a slow answer,
			// and how long it waits, as the terminal's retry line does.
			writeStderrLine(
				`Retrying (${event.attempt}/${event.maxAttempts}) in ${formatDuration(event.delayMs)}: ${singleLine(httpErrorReason(event.errorMessage))}`,
			);
		}
	});
	// Warnings that a record of a failed turn was not saved, given before this run: they are not its own.
	const unsavedRecordWarningsBefore = session.unsavedRecordWarnings;
	// Set up extensions for print mode (no UI, no command context)
	await initializeExtensions(session, {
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
	});

	// `plan.defaultOnStartup` opens fresh *interactive* sessions in plan mode so a
	// human can review the plan before it executes. Headless print mode has no
	// surface to review, approve, or exit a plan from, and the turn carries no
	// deterministic way out of plan mode — the model must voluntarily emit a valid
	// `xd://propose` execute-dispatch, and when it does not the run strands until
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

	// Discriminates a store failure from any other dispose rejection below.
	let persistenceFailure: Error | undefined;
	session.sessionManager.onPersistenceError(error => {
		persistenceFailure = error;
		writeStderrLine(formatPersistenceFailure(error));
	});
	session.sessionManager.onPersistenceNotice(notice => {
		writeStderrLine(`Warning: ${formatPersistenceNotice(notice)}`);
	});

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
	 * gate, the working indicator, and the uncommitted text output. Returns
	 * whether the turn may run.
	 */
	const prepareAgentTurn = async (): Promise<boolean> => {
		await ensureReadiness();
		if (strict && unavailable.length > 0) {
			reportStrictFailure();
			return false;
		}
		writeTextWorkingIndicator();
		if (mode === "text") session.setTextOutputCommitted(false);
		return true;
	};
	/** Prompt the model with one input, gated on strict MCP readiness. */
	const promptTurn = async (text: string, images?: PrintModeOptions["initialImages"]): Promise<void> => {
		if (!(await prepareAgentTurn())) return;
		admittedAgentTurn = true;
		costCapRefusalBeforeTurn = session.costCapRefusal;
		// The CLI's input: from outside the session.
		try {
			await logger.time("print:prompt", () =>
				session.prompt(
					text,
					images !== undefined
						? { images, origin: "outside", throwOnDrop: true }
						: { origin: "outside", throwOnDrop: true },
				),
			);
		} catch (error) {
			if (!(error instanceof PromptDroppedError)) throw error;
			// The session handed the input back with no turn. A cost-cap refusal reports itself below. Any other drop
			// leaves this input unserved, so no earlier answer is printed as its result; a signal's teardown still owns
			// the error report and the exit status then.
			if (session.costCapRefusal !== costCapRefusalBeforeTurn) return;
			droppedInput = error;
			if (!signalTeardownActive()) writeStderrLine(`Error: ${error.message}`);
		}
	};

	// Inputs run in order. The merged stdin/@file message is never dispatched
	// (see dispatchCliMessage): it always prompts the model with its text.
	if (initialMessage !== undefined) {
		await promptTurn(initialMessage, initialImages);
	}
	// Remaining messages are CLI-authored: dispatch the recovery command as
	// reached, prompt everything else.
	for (const message of messages) {
		if (strictMCPFailure || droppedInput) break;
		if (await dispatchCliMessage(message)) {
			readinessDirty = true;
			continue;
		}
		await promptTurn(message);
	}
	// A run with no model turn (every input consumed locally, or none) still
	// reports strict unreadiness: `OMP_MCP_REQUIRE_READY=1 omp -p '/mcp reauth
	// foo'` that failed to repair its server exits with the strict error, not
	// only the builtin's own failure.
	if (strict && !admittedAgentTurn && !strictMCPFailure) {
		await ensureReadiness();
		if (unavailable.length > 0) reportStrictFailure();
	}

	// Opt-in (`async.printWake` / `--wait-async`): background jobs the run started
	// would otherwise be cancelled by the dispose below. Keep the process alive and
	// let each job's async-result wake the same session for another turn, until no
	// owned job or delivery remains (a follow-up turn may start new jobs). This runs
	// before the headless advisor drain because these follow-ups are primary turns
	// whose answer print mode still reports. The `--max-time` deadline only aborts
	// running turns, not idle waiting or a retry backoff sleep, so every wait here
	// races it; reaching it cancels the jobs and any pending retry (dispose below)
	// and fails the run.
	let asyncWaitExpired = false;
	if (admittedAgentTurn && !strictMCPFailure && !droppedInput && cfgAsyncPrintWake.get(session.settings)) {
		const { deadline } = options;
		const deadlineReached = Promise.withResolvers<true>();
		// setTimeout overflows past 2^31-1 ms and fires in ~1 ms (#12375), and `--max-time 600h`
		// is valid: wait in bounded slices and recheck the absolute deadline after each one.
		let deadlineTimer: NodeJS.Timeout | undefined;
		const armDeadline = (): void => {
			if (deadline === undefined) return;
			const remaining = deadline - Date.now();
			if (remaining <= 0) deadlineReached.resolve(true);
			else deadlineTimer = setTimeout(armDeadline, Math.min(remaining, MAX_TIMER_MS));
		};
		armDeadline();
		// Dispose cancels the jobs and retry recovery; an abandoned wait then resolves or rejects unobserved.
		const expires = async (work: Promise<void>): Promise<boolean> => {
			if (!(await Promise.race([work.then(() => false), deadlineReached.promise]))) return false;
			work.catch(() => {});
			return true;
		};
		try {
			// Without owned jobs a late primary turn is not this wait's business: it keeps its own exit path.
			asyncWaitExpired = (await expires(session.waitForIdle())) && session.hasPendingAsyncWork();
			while (!asyncWaitExpired && session.hasPendingAsyncWork() && !session.isDisposed && !signalTeardownActive()) {
				// Checked synchronously too: an already-due timer fires only in the timers
				// phase, after a settle of finished work would have resolved. The deadline
				// stops new waits; a settle that already finished is kept: its follow-up turn
				// ran under the agent-loop deadline (which aborts a turn that crosses it), so
				// its answer is complete.
				if (deadline !== undefined && Date.now() >= deadline) {
					asyncWaitExpired = true;
					break;
				}
				asyncWaitExpired = await expires(session.settleAsyncWork());
			}
		} finally {
			clearTimeout(deadlineTimer);
		}
		if (asyncWaitExpired) {
			writeStderrLine("Error: --max-time reached before background work settled; any running jobs were cancelled.");
		}
	}

	// From this point onward a late blocker must be recorded without starting a
	// primary turn whose response print mode would never emit.
	session.prepareForHeadlessAdvisorDrain();
	// Past --max-time a follow-up turn can still sit in retry backoff, which this wait
	// includes and only dispose cancels: skip it so teardown can run.
	if (!asyncWaitExpired) await session.waitForIdle();

	// A request refused during the last admitted turn ends the run short of an
	// answer; the refusal (already on stderr, or a `cost-gate` notice in the JSON
	// stream) is the outcome, with its own exit code.
	const costCapped = admittedAgentTurn && !strictMCPFailure && session.costCapRefusal !== costCapRefusalBeforeTurn;
	// A run the route hook stopped before any request ends with no assistant message: reading the session's
	// last assistant message would print an earlier turn's answer (or nothing on a fresh session) and exit 0.
	const routeStop = admittedAgentTurn && !strictMCPFailure && !costCapped ? lastRunRouteStop : undefined;
	// Read via the session accessor, not the raw state tail: a classifier
	// refusal is pruned from active context at settle, and an aborted turn
	// can trail synthetic tool results — both would hide the terminal
	// assistant message (and its error) from a last-element read.
	// After a dropped input the last assistant message answers an earlier input, not that one: it is not the result.
	const assistantMsg =
		admittedAgentTurn && !routeStop && !droppedInput ? session.getLastAssistantMessage() : undefined;
	// The terminal stop reason decides the process exit code in every output
	// mode: `--mode json` used to report success for the same turn-fatal error
	// text mode exits 1 on (issue #11498). Silent aborts (plan-mode compaction
	// transitions) and aborts initiated by signal teardown stay non-fatal here;
	// postmortem owns the signal-specific exit code (130/143/129).
	const terminalFailure =
		!strictMCPFailure &&
		!costCapped &&
		!signalTeardownActive() &&
		(routeStop !== undefined ||
			(assistantMsg !== undefined &&
				(assistantMsg.stopReason === "error" || assistantMsg.stopReason === "aborted") &&
				!isSilentAbort(assistantMsg)));
	// In text mode, output the final response. A terminal failure prints only
	// the error line below; JSON mode already emitted the assistant message and
	// stop reason through the event subscription.
	if (mode === "text" && !terminalFailure && !strictMCPFailure && !asyncWaitExpired && !costCapped && !droppedInput) {
		if (assistantMsg) {
			if (
				assistantMsg.errorMessage &&
				assistantMsg.stopReason !== "error" &&
				assistantMsg.stopReason !== "aborted"
			) {
				process.stderr.write(`${sanitizeText(assistantMsg.errorDisplayMessage ?? assistantMsg.errorMessage)}\n`);
			}

			// Output text content; narration the provider returned as thinking is part of the reply. So is the text of a
			// failed turn the run kept and went on from, held back while it streamed: it comes first.
			for (const message of [...keptFailedTurns(session.state.messages, assistantMsg), assistantMsg]) {
				for (const content of presentNarrationAsAnswer(message).content) {
					if (content.type === "text") {
						stdout.writeLine(`${sanitizeText(content.text)}\n`);
					} else if (printThoughts && content.type === "thinking" && content.thinking.trim().length > 0) {
						stdout.writeLine(`${sanitizeText(content.thinking)}\n`);
					}
				}
			}
		}
		session.setTextOutputCommitted(true);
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
	await stdout.drained();
	// Dispose before returning the status instead of hard-exiting ahead of it:
	// the awaited `dispose()` runs the browser reaper (releaseTabsForOwner), so
	// an OMP-owned Chromium cannot survive the exit (issue #5643).
	//
	// A latched store failure rethrows from `dispose()`; report it as lost
	// durability rather than letting it escape as a raw fatal dump. The latch
	// holds the latest failure, which may not be the one the observer first heard.
	// So does an `OMP_SESSION_EXCLUSIVE=1` stop that left entries unsaved, whose
	// stop line on stderr already names the reason.
	let durabilityFailure = false;
	try {
		await session.dispose({ mnemopiConsolidateTimeoutMs: SHUTDOWN_CONSOLIDATE_BUDGET_MS });
	} catch (error) {
		// A disposal that also could not finish a transition's writes rejects with both failures in one error, so
		// the question each check asks is asked of what that rejection holds (see `disposalFailures`).
		const failures = disposalFailures(error);
		if (failures.some(failure => failure instanceof SessionExclusiveStopError)) durabilityFailure = true;
		else {
			const latched = persistenceFailure && session.sessionManager.getPersistenceFailure();
			if (!latched || !failures.includes(latched)) throw error;
			durabilityFailure = true;
			// The store is still failing at teardown, so this is the moment the
			// transcript stops being retryable and becomes lost.
			writeStderrLine(formatPersistenceDurabilityFailure(latched.message));
			await stderrTail;
		}
	}

	// Text mode reports the terminal failure on stderr exactly as before: same
	// line, same ordering after dispose, without terminating the process here.
	if (mode === "text" && terminalFailure) {
		const errorLine = routeStop
			? routeStop.reason
			: assistantMsg && (errorDisplayText(assistantMsg) || `Request ${assistantMsg.stopReason}`);
		if (errorLine && !process.stderr.write(`${sanitizeText(errorLine)}\n`)) {
			const { promise, resolve } = Promise.withResolvers<void>();
			process.stderr.once("drain", resolve);
			await promise;
		}
	}

	await stderrTail;
	// A signal's teardown owns the exit status of a run whose input it dropped (postmortem: 130/143/129).
	const droppedFailure = droppedInput !== undefined && !signalTeardownActive();
	// A run whose saved transcript lacks a record of a failed turn (the turn, a retry's outcome, the continuation from
	// it) told the user so on stderr; it does not exit as a success either: a caller that reads only the exit status
	// would take the transcript for whole, and `omp --continue` would rebuild a different conversation.
	const unsavedRecords = session.unsavedRecordWarnings > unsavedRecordWarningsBefore && !signalTeardownActive();
	if (
		terminalFailure ||
		durabilityFailure ||
		strictMCPFailure ||
		builtinFailed ||
		asyncWaitExpired ||
		droppedFailure ||
		unsavedRecords
	) {
		return 1;
	}
	return costCapped ? PRINT_MODE_COST_CAP_EXIT_CODE : 0;
}
