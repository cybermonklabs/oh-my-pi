/**
 * A process with one AgentSession whose teardown postmortem runs on SIGTERM, as print mode registers it
 * (`session.dispose({ reason })`, no deadline of its own), for `../agent-session-dispose-signal.test.ts`.
 *
 * DISPOSE_SIGNAL_MODE=formatting: a completed background result is still being formatted (its artifact allocation
 * held for DISPOSE_SIGNAL_HOLD_MS) when the process sends itself SIGTERM.
 * DISPOSE_SIGNAL_MODE=late: the job finishes during the teardown, from the session's `session_shutdown` handler, and
 * its format step and the handler then hold past postmortem's cleanup deadline.
 * DISPOSE_SIGNAL_MODE=joined: as formatting, but an ordinary dispose (no reason, as print mode's own end of a run)
 * begins first and its `session_shutdown` handler holds it; the signal's dispose joins that one.
 * DISPOSE_SIGNAL_MODE=joined-late: an ordinary dispose begins and its handler holds it, the signal's dispose joins it,
 * and only then does the job finish: its result starts formatting after the join.
 * DISPOSE_SIGNAL_MODE=delivered: the control. The job finishes and a turn delivers its result to the transcript
 * before the process sends itself SIGTERM.
 * DISPOSE_SIGNAL_MODE=exit-report: as late, but the process starts the dispose for an ending process itself
 * (`session.dispose({ reason: SIGTERM })`, no signal), which arms the session's exit report; once the job's result is
 * formatting, the report has that job to name, and the process exits when the test says so:
 * DISPOSE_SIGNAL_EXIT=natural by `process.exit(0)` (the `exit` event), =hard by `postmortem.exitProcess(0)`
 * (postmortem's exit reports; the event is skipped). DISPOSE_SIGNAL_SYNC_REPORT=1 adds the control: one more report,
 * written with `fs.writeSync(2)` and registered after the session's on both paths, as the session's was before it
 * used the bounded stderr queue. Before it exits, DISPOSE_SIGNAL_EARLY_FLUSH=1 runs the logger's last flush
 * (`logger.flushForExit`) first, and DISPOSE_SIGNAL_CLOSE_STDERR=1 then closes fd 2. DISPOSE_SIGNAL_SECOND_WAIT adds
 * the controls of the test's time bounds, a second wait of 500 ms: =span within the exit's steps, after the session's
 * report (an `exit` listener, or an exit report, registered after it); =tail after the EXITED line.
 * `agent-session-dispose-signal-native-log.ts` starts this process with the addon's native log exports changed.
 * DISPOSE_SIGNAL_LOG_DIR: the directory omp's logger writes its log file to.
 * DISPOSE_SIGNAL_OWNED=1: the session owns its job manager, as a main session does (sdk.ts).
 * DISPOSE_SIGNAL_STORE=file: the session writes a journal on disk, after a seed turn, which the test reads after the
 * exit (with OMP_SESSION_STORAGE=file); otherwise the store is in memory.
 * DISPOSE_SIGNAL_JOURNAL=held (with the file store): the journal's append of a line that holds the result waits for an
 * acknowledgement that never comes, so storage never confirms the write. =released: the same append is acknowledged
 * as soon as it arrives, the control for the held journal.
 *
 * Writes one line per observation to stdout, synchronously, so a line survives the exit:
 *   FORMATTING <ms>          the format step reached the held allocation
 *   KEPT <ms> <json>         a custom entry holding the result reached the transcript
 *   NOTICE <ms> <json>       a notice a subscriber saw
 *   JOURNAL <ms> <path>      the journal the file store writes, once it holds the seed turn
 *   PUBLISH <ms>             the journal received the append of a line that holds the result (DISPOSE_SIGNAL_JOURNAL)
 *   SHUTDOWN <ms>            the ordinary dispose reached the held `session_shutdown` handler (joined modes)
 *   SIGNAL <ms>, STILL-ALIVE
 *   ARMED <ms>               the exit-report mode's report is armed; it then waits for a line on stdin and exits
 *   EXITING <ms>             the exit-report mode's last line before it exits
 *   EXITED <ms>              the exit-report mode's exit steps ended: its last `exit` listener ran, or the hard exit
 *                            called `process.reallyExit`
 *   FD2 open|closed          just before EXITED, with DISPOSE_SIGNAL_CLOSE_STDERR=1: whether fd 2 stayed closed
 * A signal exit ends through postmortem's hard exit, which skips the `exit` event: the test gives this process its
 * TMPDIR and removes it.
 */
import * as fs from "node:fs";
import { Agent } from "@oh-my-pi/pi-agent-core";
import { createMockModel } from "@oh-my-pi/pi-ai/providers/mock";
import { getBundledModel } from "@oh-my-pi/pi-catalog/models";
import { AsyncJobManager } from "@oh-my-pi/pi-coding-agent/async";
import { ModelRegistry } from "@oh-my-pi/pi-coding-agent/config/model-registry";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { ExtensionRuntime, loadExtensionFromFactory } from "@oh-my-pi/pi-coding-agent/extensibility/extensions/loader";
import {
	ExtensionRunner,
	testSetSessionShutdownHandlerTimeoutMs,
} from "@oh-my-pi/pi-coding-agent/extensibility/extensions/runner";
import { AgentSession } from "@oh-my-pi/pi-coding-agent/session/agent-session";
import { AuthStorage } from "@oh-my-pi/pi-coding-agent/session/auth-storage";
import { convertToLlm } from "@oh-my-pi/pi-coding-agent/session/messages";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import { FileSessionStorage, type SessionStorageWriter } from "@oh-my-pi/pi-coding-agent/session/session-storage";
import { EventBus } from "@oh-my-pi/pi-coding-agent/utils/event-bus";
import { __ompNativeLogWriteStderr } from "@oh-my-pi/pi-natives";
import { logger, postmortem } from "@oh-my-pi/pi-utils";

const started = performance.now();
const ms = (): number => Math.round(performance.now() - started);
const out = (line: string): void => {
	try {
		fs.writeSync(1, `${line}\n`);
	} catch {}
};
const HOLD_MS = Number(process.env.DISPOSE_SIGNAL_HOLD_MS ?? "30000");
const MODE = process.env.DISPOSE_SIGNAL_MODE ?? "formatting";
const OWNED = process.env.DISPOSE_SIGNAL_OWNED === "1";
const FILE_STORE = process.env.DISPOSE_SIGNAL_STORE === "file";
const JOURNAL = process.env.DISPOSE_SIGNAL_JOURNAL;
const JOINED = MODE === "joined" || MODE === "joined-late";
const FINISHES_IN_TEARDOWN = MODE === "late" || MODE === "joined-late" || MODE === "exit-report";
const MARKER = "DISPOSE-SIGNAL-RESULT";
const JOB_ID = "dispose-signal-task";
const EXIT_PATH = process.env.DISPOSE_SIGNAL_EXIT === "hard" ? "hard" : "natural";
const SYNC_REPORT_LINE = "DISPOSE-SIGNAL-SYNC-REPORT";
const EARLIER_LINE = "DISPOSE-SIGNAL-EARLIER-LINE";

if (process.env.DISPOSE_SIGNAL_LOG_DIR) logger.setTransports({ file: process.env.DISPOSE_SIGNAL_LOG_DIR });

/** A journal on disk that applies appends in order; the append of a line holding `marker` waits for `release`. */
class HeldJournal extends FileSessionStorage {
	readonly release = Promise.withResolvers<void>();

	constructor(readonly marker: string) {
		super();
	}

	override openWriter(...args: Parameters<FileSessionStorage["openWriter"]>): SessionStorageWriter {
		const writer = super.openWriter(...args);
		let pending = Promise.resolve();
		return {
			append: line => {
				pending = pending.then(async () => {
					if (line.includes(this.marker)) {
						out(`PUBLISH ${ms()}`);
						await this.release.promise;
					}
					await writer.append(line);
				});
				return pending;
			},
			flush: async () => {
				await pending;
				await writer.flush();
			},
			isOpen: () => writer.isOpen(),
			close: async () => {
				await pending;
				await writer.close();
			},
			getError: () => writer.getError(),
		};
	}
}

postmortem.installProcessHandlers();

const cwd = fs.mkdtempSync(`${process.env.TMPDIR ?? "/tmp"}/dispose-signal-`);
const model = getBundledModel("anthropic", "claude-sonnet-4-5");
if (!model) throw new Error("the bundled model is missing");
const mock = createMockModel({ handler: () => ({ content: ["DISPOSE-SIGNAL-SEED"] }) });
const agent = new Agent({
	getApiKey: () => "test-key",
	initialState: { model, systemPrompt: ["Test"], tools: [] },
	convertToLlm,
	streamFn: mock.stream,
});
const authStorage = await AuthStorage.create(":memory:");
authStorage.keys.setRuntime("anthropic", "test-key");
const modelRegistry = new ModelRegistry(authStorage);
// The seed turn of the file store runs on the bundled model.
const settings = Settings.isolated({ "compaction.enabled": false, "todo.enabled": false });
settings.setModelRole("default", `${model.provider}/${model.id}`);
const manager = new AsyncJobManager({});
AsyncJobManager.setInstance(manager);
const journal = JOURNAL === undefined ? undefined : new HeldJournal(MARKER);
if (JOURNAL === "released") journal?.release.resolve();
const sessionManager = FILE_STORE
	? SessionManager.create(cwd, `${cwd}/journals`, journal)
	: SessionManager.inMemory(cwd);

// The late case's job waits for the teardown to begin; the session's shutdown handler lets it finish, waits until its
// result formats, and then holds the teardown past postmortem's deadline. A joined case's handler holds the ordinary
// dispose, and the joined-late job finishes once the signal's dispose has joined it.
const finish = Promise.withResolvers<void>();
const formatting = Promise.withResolvers<void>();
const shutdown = Promise.withResolvers<void>();
const signalJoined = Promise.withResolvers<void>();
// The handler outlasts postmortem's deadline only past the 2 s a shutdown handler is given by default.
if (MODE === "late" || MODE === "exit-report" || JOINED) testSetSessionShutdownHandlerTimeoutMs(120_000);
const runtime = new ExtensionRuntime();
const extension = await loadExtensionFromFactory(
	pi => {
		pi.on("session_shutdown", async () => {
			if (JOINED) {
				out(`SHUTDOWN ${ms()}`);
				shutdown.resolve();
				await new Promise<never>(() => {});
			}
			if (MODE !== "late" && MODE !== "exit-report") return;
			finish.resolve();
			await formatting.promise;
			await new Promise<never>(() => {});
		});
	},
	cwd,
	new EventBus(),
	runtime,
	"teardown-holder",
);
const session = new AgentSession({
	agent,
	sessionManager,
	settings,
	modelRegistry,
	extensionRunner: new ExtensionRunner([extension], runtime, cwd, sessionManager, modelRegistry),
	agentId: "SubAgent",
	...(OWNED ? { ownedAsyncJobManager: manager } : { asyncJobManager: manager }),
});

if (FILE_STORE) {
	await session.prompt("Persist a seed turn.");
	await sessionManager.flush();
	const file = sessionManager.getSessionFile();
	if (!file || !fs.readFileSync(file, "utf8").includes("DISPOSE-SIGNAL-SEED")) {
		throw new Error("the seed turn did not reach the journal");
	}
	out(`JOURNAL ${ms()} ${file}`);
}

session.subscribe(event => {
	if (event.type === "notice") {
		out(`NOTICE ${ms()} ${JSON.stringify({ level: event.level, source: event.source, message: event.message })}`);
	}
});
const append = sessionManager.appendCustomMessageEntry.bind(sessionManager);
const kept = Promise.withResolvers<void>();
Reflect.set(
	sessionManager,
	"appendCustomMessageEntry",
	(...args: Parameters<SessionManager["appendCustomMessageEntry"]>) => {
		const text = JSON.stringify(args[1]);
		if (text.includes(MARKER)) {
			out(`KEPT ${ms()} ${JSON.stringify({ noted: text.includes("Full output not saved") })}`);
			kept.resolve();
		}
		return append(...args);
	},
);
const allocate = sessionManager.allocateArtifactPath.bind(sessionManager);
Reflect.set(
	sessionManager,
	"allocateArtifactPath",
	async (...args: Parameters<SessionManager["allocateArtifactPath"]>) => {
		out(`FORMATTING ${ms()}`);
		formatting.resolve();
		await Bun.sleep(HOLD_MS);
		return allocate(...args);
	},
);

postmortem.register("print-mode-session", async reason => {
	const disposal = session.dispose({ reason });
	signalJoined.resolve();
	await disposal;
});

manager.register(
	"task",
	"subagent",
	async () => {
		if (FINISHES_IN_TEARDOWN) await finish.promise;
		return MARKER + "x".repeat(128_000);
	},
	{ id: JOB_ID, ownerId: "SubAgent" },
);
if (!FINISHES_IN_TEARDOWN) await formatting.promise;
if (MODE === "exit-report") {
	// The dispose arms the exit report and keeps what is formatting at its start: nothing yet. Its shutdown handler
	// then lets the job finish and holds the teardown, so the result formatting from here is left for the report.
	session.dispose({ reason: postmortem.Reason.SIGTERM }).catch(() => {});
	await formatting.promise;
	if (process.env.DISPOSE_SIGNAL_SYNC_REPORT === "1") {
		let written = false;
		const syncReport = (): void => {
			if (written) return;
			written = true;
			try {
				fs.writeSync(2, `${SYNC_REPORT_LINE}\n`);
			} catch {}
		};
		process.once("exit", syncReport);
		postmortem.registerExitReport(syncReport);
	}
	const secondWait = process.env.DISPOSE_SIGNAL_SECOND_WAIT;
	const waitAgain = (): void => {
		Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 500);
	};
	const closeStderr = process.env.DISPOSE_SIGNAL_CLOSE_STDERR === "1";
	const markExited = (): void => {
		if (closeStderr) {
			let open = true;
			try {
				fs.fstatSync(2);
			} catch {
				open = false;
			}
			out(`FD2 ${open ? "open" : "closed"}`);
		}
		out(`EXITED ${ms()}`);
	};
	if (EXIT_PATH === "hard") {
		if (secondWait === "span") postmortem.registerExitReport(waitAgain);
		const reallyExit = process.reallyExit.bind(process);
		process.reallyExit = ((code?: number) => {
			markExited();
			if (secondWait === "tail") waitAgain();
			reallyExit(code);
		}) as typeof process.reallyExit;
	} else {
		if (secondWait === "span") process.on("exit", waitAgain);
		process.on("exit", markExited);
		if (secondWait === "tail") process.on("exit", waitAgain);
	}
	// The test fills stderr now, then lets this process exit.
	out(`ARMED ${ms()}`);
	await Bun.stdin.stream().getReader().read();
	out(`EXITING ${ms()}`);
	if (process.env.DISPOSE_SIGNAL_EARLY_FLUSH === "1") logger.flushForExit();
	const earlier = process.env.DISPOSE_SIGNAL_EARLIER;
	if (earlier === "pending" || earlier === "drains") {
		// A line in the addon's stderr queue that the logger's last flush counts as not taken, on the full pipe.
		__ompNativeLogWriteStderr(EARLIER_LINE);
		out(`FIRST ${logger.flushForExit()}`);
		if (earlier === "drains") {
			// The test reads stderr until it holds that line, fills stderr again, and then writes this file.
			const refilled = `${process.env.TMPDIR}/earlier-refilled`;
			const until = performance.now() + 5_000;
			while (!fs.existsSync(refilled) && performance.now() < until) Bun.sleepSync(2);
			if (!fs.existsSync(refilled)) throw new Error("the test did not refill stderr");
			// The addon's writer counts the line as written just after its write returns.
			Bun.sleepSync(100);
		}
	}
	if (closeStderr) {
		// A warning is written at once, so the log file is open before fd 2 closes and cannot take fd 2 for itself.
		logger.warn("The dispose-signal fixture closes its stderr");
		fs.closeSync(2);
	}
	if (EXIT_PATH === "hard") postmortem.exitProcess(0);
	process.exit(0);
}
if (MODE === "delivered") {
	await kept.promise;
	await session.waitForIdle();
}
if (JOINED) {
	// The ordinary dispose a run's end starts; the signal below joins it while its handler holds it.
	session.dispose().catch(() => {});
	await shutdown.promise;
}
out(`SIGNAL ${ms()}`);
process.kill(process.pid, "SIGTERM");
if (MODE === "joined-late") {
	await signalJoined.promise;
	finish.resolve();
}
await Bun.sleep(60_000);
out("STILL-ALIVE");
process.exit(0);
