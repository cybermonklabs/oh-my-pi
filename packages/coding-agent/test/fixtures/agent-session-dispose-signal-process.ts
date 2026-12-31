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
import { postmortem } from "@oh-my-pi/pi-utils";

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
const FINISHES_IN_TEARDOWN = MODE === "late" || MODE === "joined-late";
const MARKER = "DISPOSE-SIGNAL-RESULT";
const JOB_ID = "dispose-signal-task";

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
if (MODE === "late" || JOINED) testSetSessionShutdownHandlerTimeoutMs(120_000);
const runtime = new ExtensionRuntime();
const extension = await loadExtensionFromFactory(
	pi => {
		pi.on("session_shutdown", async () => {
			if (JOINED) {
				out(`SHUTDOWN ${ms()}`);
				shutdown.resolve();
				await new Promise<never>(() => {});
			}
			if (MODE !== "late") return;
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
