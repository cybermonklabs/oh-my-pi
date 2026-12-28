/**
 * A subagent run that ends on an error leaves one line in the parent process's log naming it, so a
 * lead reading the log can tell a death from an agent that went quiet. On 2026-12-25 a subagent's
 * first transcript write failed inside `SessionManager.open` (PostgreSQL 25P03) and the run ended
 * with exit 1, no final message and no transcript row; the day's log held 628 "Session persistence
 * error." lines carrying that error and exactly one line anywhere that named both a subagent and it.
 *
 * The line carries the subagent's registry id (its `agent://` id) and agent name, the session id and
 * session file when one was allocated (else the transcript path the run planned), what the store
 * holds of that transcript, the error's class and message, and how long the run lasted. It is
 * written for every end on an error: one in the run's setup, one its drive reported, and an end that
 * threw instead of returning a result.
 *
 * A run that ends normally, one its caller cancelled, one its request budget stopped and a launch
 * refused because another agent holds the id write no such line: none of them is this run dying, and
 * a lead must keep them apart. The budget row ends on a provider error as well as its budget abort,
 * so a guard that read only the error would write a line there.
 *
 * Every row runs the real executor against pi-ai's mock model, over a file session store whose write
 * of the child's transcript fails; no PostgreSQL.
 */
import { afterEach, beforeEach, expect, it, vi } from "bun:test";
import * as fsSync from "node:fs";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { unregisterCustomApis } from "@oh-my-pi/pi-ai/api-registry";
import { createMockModel, type MockResponse, registerMockApi } from "@oh-my-pi/pi-ai/providers/mock";
import { closeModelCache } from "@oh-my-pi/pi-catalog/model-cache";
import { ModelRegistry } from "@oh-my-pi/pi-coding-agent/config/model-registry";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { AgentLifecycleManager } from "@oh-my-pi/pi-coding-agent/registry/agent-lifecycle";
import { AgentRegistry } from "@oh-my-pi/pi-coding-agent/registry/agent-registry";
import { AgentSession } from "@oh-my-pi/pi-coding-agent/session/agent-session";
import { AgentStorage } from "@oh-my-pi/pi-coding-agent/session/agent-storage";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import {
	FileSessionStorage,
	SessionLockError,
	type SessionStorage,
	type WriteTextAtomicOptions,
} from "@oh-my-pi/pi-coding-agent/session/session-storage";
import { runSubprocess } from "@oh-my-pi/pi-coding-agent/task/executor";
import { logSubagentRunDeath, watchSubagentRunDeath } from "@oh-my-pi/pi-coding-agent/task/run-death";
import type { AgentDefinition } from "@oh-my-pi/pi-coding-agent/task/types";
import type { SingleResult } from "@oh-my-pi/pi-tui/tools/task";
import { __resetDirsFromEnvForTests, logger, setAgentDir, TempDir } from "@oh-my-pi/pi-utils";
import { createInMemoryAuthStorage } from "../helpers/agent-session-setup";

/**
 * The message every death line carries, as `SUBAGENT_RUN_DEATH_MESSAGE` (src/task/run-death.ts)
 * sets it. Written out here, not imported, so this file also runs against a build without the line.
 */
const DEATH_MESSAGE = "Subagent run ended on an error";
const MOCK_API_SOURCE = "test/subagent-death-log";

const ENV_KEYS = ["HOME", "PI_CODING_AGENT_DIR", "OMP_PROFILE", "PI_PROFILE"] as const;
const LOCK_DETAIL = "another writer holds the publish lock";
const PROVIDER_DEATH = "the provider died mid-stream";
/** A write that landed and lost its acknowledgement; its readback then found another session. */
const ACK_LOST = "the store lost the write's acknowledgement";
const AGENT: AgentDefinition = {
	name: "task",
	description: "test",
	systemPrompt: "test",
	tools: ["read"],
	source: "bundled",
};
/** A run reaches the model, a tool call and a report in well under this. */
const CASE_TIMEOUT_MS = 30_000;

let tmp: TempDir;
let savedEnv: Record<string, string | undefined> = {};
let deaths: logger.SinkLogEvent[] = [];
let stopCapture: (() => void) | undefined;
/** Where this test's file transport writes, read by the rows that check the disk. */
let logDir = "";
/** Wall clock around the run under test: the line's own duration must fall inside it. */
let startedAt = 0;

function restoreEnvValue(key: string, value: string | undefined): void {
	for (const env of [process.env, Bun.env]) {
		if (value === undefined) delete env[key];
		else env[key] = value;
	}
}

beforeEach(async () => {
	tmp = TempDir.createSync("@omp-subagent-death-log-");
	savedEnv = Object.fromEntries(ENV_KEYS.map(key => [key, process.env[key]]));
	const home = tmp.join("home");
	await fs.mkdir(home, { recursive: true });
	restoreEnvValue("HOME", home);
	vi.spyOn(os, "homedir").mockReturnValue(home);
	setAgentDir(path.join(home, ".omp", "agent"));
	AgentRegistry.resetGlobalForTests();
	AgentLifecycleManager.resetGlobalForTests();
	registerMockApi(MOCK_API_SOURCE);
	deaths = [];
	logDir = tmp.join("logs");
	// This run's own file transport: the rows that read the disk read only what they wrote.
	logger.setTransports({ console: false, file: logDir });
	stopCapture = logger.registerLogSink(event => {
		if (event.message === DEATH_MESSAGE) deaths.push(event);
	});
});

afterEach(async () => {
	stopCapture?.();
	stopCapture = undefined;
	logger.setTransports({ console: false, file: true });
	await AgentLifecycleManager.global().dispose();
	AgentLifecycleManager.resetGlobalForTests();
	AgentRegistry.resetGlobalForTests();
	unregisterCustomApis(MOCK_API_SOURCE);
	vi.restoreAllMocks();
	for (const key of ENV_KEYS) restoreEnvValue(key, savedEnv[key]);
	__resetDirsFromEnvForTests();
	AgentStorage.close();
	closeModelCache();
	await tmp.remove();
});

/**
 * A file store that fails its write of `target`, as a held publish lock does: the class a session
 * open still rejects on (session-manager-open-refused-first-write.test.ts), unlike the PostgreSQL
 * outages this build absorbs. Every other path is written as usual, so the run's own directories and
 * artifacts are untouched.
 */
class LockedTranscript extends FileSessionStorage {
	readonly target: string;
	attempts = 0;

	constructor(target: string) {
		super();
		this.target = path.resolve(target);
	}

	override async writeTextAtomic(fpath: string, content: string, options?: WriteTextAtomicOptions): Promise<void> {
		if (path.resolve(fpath) !== this.target) {
			await super.writeTextAtomic(fpath, content, options);
			return;
		}
		this.attempts++;
		throw new SessionLockError(this.target, LOCK_DETAIL);
	}
}

/**
 * A file store whose write of `target` lands a valid session header there and then fails: the
 * acknowledgement is lost and the readback finds another session, so the open rejects while the
 * store holds a transcript at that key. Nothing here can say whose it is, so the run's death may
 * not call its transcript absent.
 */
class LostAcknowledgement extends FileSessionStorage {
	readonly target: string;

	constructor(target: string) {
		super();
		this.target = path.resolve(target);
	}

	override async writeTextAtomic(fpath: string, content: string, options?: WriteTextAtomicOptions): Promise<void> {
		if (path.resolve(fpath) !== this.target) {
			await super.writeTextAtomic(fpath, content, options);
			return;
		}
		const header = {
			type: "session",
			version: 3,
			id: "01a2ae00-0000-7000-8000-00000000beef",
			timestamp: new Date().toISOString(),
			cwd: "/elsewhere",
		};
		await fs.mkdir(path.dirname(this.target), { recursive: true });
		await fs.writeFile(this.target, `${JSON.stringify(header)}\n`);
		throw new SessionLockError(this.target, ACK_LOST);
	}
}

/**
 * A store that answers about its keys from an index of its own, as `IndexedSessionStorage` does
 * over a remote backend: the key's write failed here and the index says it holds nothing, while
 * the backend may hold the header the write landed there.
 */
class IndexedAnswer extends LockedTranscript {
	isLoaded(): boolean {
		return true;
	}
}

/**
 * A file store that writes a transcript at `target`, takes every permission off its directory, and
 * then fails the open: the store holds the key and nothing in this process can look at it. The
 * directory stays sealed until {@link unseal}, so the run's death is reported while the look fails,
 * as it would with a transcript directory a lead's own account cannot read.
 */
class SealedTranscript extends FileSessionStorage {
	readonly target: string;
	readonly #dir: string;

	constructor(target: string) {
		super();
		this.target = path.resolve(target);
		this.#dir = path.dirname(this.target);
	}

	/** Give the permissions back, so the test can read the key and its own temp tree can be removed. */
	async unseal(): Promise<void> {
		await fs.chmod(this.#dir, 0o700);
	}

	override async writeTextAtomic(fpath: string, content: string, options?: WriteTextAtomicOptions): Promise<void> {
		if (path.resolve(fpath) !== this.target) {
			await super.writeTextAtomic(fpath, content, options);
			return;
		}
		await fs.mkdir(this.#dir, { recursive: true });
		await fs.writeFile(this.target, content);
		await fs.chmod(this.#dir, 0o000);
		throw new SessionLockError(this.target, LOCK_DETAIL);
	}
}

interface ChildRun {
	id: string;
	/** One scripted reply per request; a `read` tool call keeps the turn going. */
	reply: (turn: number) => MockResponse;
	storage?: SessionStorage;
	/** Where the run keeps its artifacts, the transcript among them; the shared one by default. */
	artifactsDir?: string;
	/** The launch a watching thread placed this run under; without one the run mints its own. */
	launchToken?: string;
	settings?: Record<string, unknown>;
	structured?: boolean;
	signal?: AbortSignal;
	/** The child's tools; the default agent has `read` only, and a row that yields needs `yield`. */
	tools?: string[];
	/** `false` ends the agent with its run, so its session is disposed in the run's own cleanup. */
	keepAlive?: boolean;
	/** How long the run's cleanups get before it defers them, and with them the release of its id. */
	cleanupGraceMs?: number;
	/** Run on each model call, so a row can cancel its run from inside one. */
	onCall?: () => void;
}

/** The child's transcript path under the artifacts directory, as the run computes it for a file store. */
function transcriptPath(id: string): string {
	return path.join(tmp.join("artifacts"), `${id}.jsonl`);
}

/** Runs one subagent to its end; the parent's death lines land in {@link deaths}. */
async function runChild(run: ChildRun): Promise<SingleResult> {
	const cwd = tmp.join("home", "work");
	await fs.mkdir(cwd, { recursive: true });
	const artifactsDir = run.artifactsDir ?? tmp.join("artifacts");
	await fs.mkdir(artifactsDir, { recursive: true });
	await Bun.write(path.join(cwd, "notes.txt"), "notes\n");
	const authStorage = createInMemoryAuthStorage();
	authStorage.keys.setRuntime("mock", "test-key");
	let turn = 0;
	const model = createMockModel({
		handler: () => {
			turn++;
			run.onCall?.();
			return run.reply(turn);
		},
	});
	const modelRegistry = new ModelRegistry(authStorage);
	vi.spyOn(modelRegistry, "getAvailable").mockReturnValue([model]);
	const settings = Settings.isolated({
		"task.agentIdleTtlMs": 0,
		"async.enabled": false,
		"compaction.enabled": false,
		"retry.enabled": false,
		"todo.enabled": false,
		"todo.reminders": false,
		"advisor.enabled": false,
		...run.settings,
	});
	startedAt = Date.now();
	try {
		return await runSubprocess({
			cwd,
			artifactsDir,
			agent: run.tools ? { ...AGENT, tools: run.tools } : AGENT,
			task: "Report once.",
			index: 0,
			id: run.id,
			launchToken: run.launchToken,
			modelOverride: `${model.provider}/${model.id}`,
			authStorage,
			modelRegistry,
			settings,
			sessionStorage: run.storage,
			structured: run.structured,
			signal: run.signal,
			keepAlive: run.keepAlive,
			cleanupGraceMs: run.cleanupGraceMs,
			enableLsp: false,
			enableMCP: false,
			enableIrc: false,
		});
	} finally {
		authStorage.close();
	}
}

/**
 * The death lines on disk, as the file transport serialized them. A record the serializer refuses
 * reaches the sinks and no file, which is invisible to a test that reads the sinks alone, so the
 * rows about values the reporter cannot read check here.
 */
async function deathLinesOnDisk(id: string): Promise<Array<Record<string, unknown>>> {
	logger.flush();
	const files = await fs.readdir(logDir).catch(() => []);
	const texts = await Promise.all(files.map(file => Bun.file(path.join(logDir, file)).text()));
	return texts
		.join("")
		.split("\n")
		.filter(line => line.includes(DEATH_MESSAGE) && line.includes(`"id":"${id}"`))
		.map(line => JSON.parse(line) as Record<string, unknown>);
}

/**
 * The same lines, each read as far as it parses: `"unparseable"` for a line JSON cannot read.
 * A row about a record that may have been written into another record's line needs the file as it
 * is, because {@link deathLinesOnDisk} throws on such a line instead of reporting it.
 */
async function deathStagesOnDisk(id: string): Promise<string[]> {
	logger.flush();
	const files = await fs.readdir(logDir).catch(() => []);
	const texts = await Promise.all(files.map(file => Bun.file(path.join(logDir, file)).text()));
	return texts
		.join("")
		.split("\n")
		.filter(line => line.includes(DEATH_MESSAGE) && line.includes(`"id":"${id}"`))
		.map(line => {
			try {
				return String((JSON.parse(line) as Record<string, unknown>).stage);
			} catch {
				return "unparseable";
			}
		});
}

/** The one death line's level and fields, so a failure prints the whole record. */
function theDeathLine(): Record<string, unknown> {
	expect(deaths.map(event => event.message)).toEqual([DEATH_MESSAGE]);
	const record = deaths[0];
	return { level: record?.level, ...record?.context };
}

/** Whether the line's duration is the run's: inside the wall clock this test measured around it. */
function durationIsTheRun(line: Record<string, unknown>): boolean {
	const durationMs = line.durationMs;
	return typeof durationMs === "number" && durationMs > 0 && durationMs <= Date.now() - startedAt;
}

/** Yield to the event loop until `done()` holds, at most `turns` times: a counted wait, never a timed one. */
async function until(done: () => boolean, what: string, turns = 5000): Promise<void> {
	for (let turn = 0; turn < turns; turn++) {
		if (done()) return;
		await Promise.resolve();
	}
	throw new Error(`waited ${turns} turns for ${what}`);
}

/** A reply that ends the turn with a report. */
function report(): MockResponse {
	return { content: ["the report"] };
}

/** A reply that calls `read`, so the turn goes on and the run spends another request. */
function readCall(turn: number): MockResponse {
	return { content: [{ type: "toolCall", id: `read-${turn}`, name: "read", arguments: { path: "notes.txt" } }] };
}

/**
 * A row whose instrument is a directory's mode bits. A privileged user is not constrained by
 * them, so `chmod 0o500`/`0o000` denies nothing and the row would pass or fail for reasons of its
 * own; root is real for a Docker-based local run and for a self-hosted runner, and CI's
 * main-push runner is self-hosted. Windows has no directory mode bits at all.
 */
const posixPermissionIt = it.skipIf(process.platform === "win32" || process.getuid?.() === 0);

it(
	"names the subagent, its planned transcript and the error when its first transcript write fails",
	async () => {
		const storage = new LockedTranscript(transcriptPath("DeadChild"));
		const result = await runChild({ id: "DeadChild", reply: report, storage });

		// The run died on that write: its caller got exit 1, and the store saw one attempt.
		expect({ exitCode: result.exitCode, attempts: storage.attempts }).toEqual({ exitCode: 1, attempts: 1 });
		const line = theDeathLine();
		const expected: Record<string, unknown> = {
			level: "error",
			id: "DeadChild",
			agent: "task",
			stage: "setup",
			// No session was allocated, so the line names where its transcript would have been.
			sessionId: undefined,
			sessionFile: transcriptPath("DeadChild"),
			transcript: "absent",
			errorClass: "SessionLockError",
			error: expect.stringContaining(LOCK_DETAIL),
			missingYield: undefined,
			// Every line carries the launch it belongs to, so a counter groups a launch's lines.
			launch: true,
			durationMs: true,
		};
		const actual: Record<string, unknown> = {
			...line,
			launch: typeof line.launch === "string" && line.launch.length > 0,
			durationMs: durationIsTheRun(line),
		};
		expect(actual).toEqual(expected);
	},
	CASE_TIMEOUT_MS,
);

it(
	"names the stored transcript when the run dies after its transcript opened",
	async () => {
		const result = await runChild({ id: "LateDeath", reply: () => ({ throw: PROVIDER_DEATH }) });

		expect(result.exitCode).toBe(1);
		const line = theDeathLine();
		expect({
			level: line.level,
			id: line.id,
			stage: line.stage,
			agent: line.agent,
			sessionFile: line.sessionFile,
			transcript: line.transcript,
			sessionId: typeof line.sessionId === "string" && line.sessionId.length > 0,
			error: typeof line.error === "string" && line.error.includes(PROVIDER_DEATH),
			durationMs: durationIsTheRun(line),
		}).toEqual({
			level: "error",
			id: "LateDeath",
			stage: "drive",
			agent: "task",
			sessionFile: transcriptPath("LateDeath"),
			transcript: "confirmed",
			sessionId: true,
			error: true,
			durationMs: true,
		});
	},
	CASE_TIMEOUT_MS,
);

it(
	"names the subagent when the run's end throws instead of returning its result",
	async () => {
		const thrown = new TypeError("the registry refused the run's history");
		vi.spyOn(AgentRegistry.prototype, "setHistory").mockImplementation(() => {
			throw thrown;
		});

		await expect(runChild({ id: "EndThrew", reply: report })).rejects.toBe(thrown);
		const line = theDeathLine();
		expect({
			level: line.level,
			id: line.id,
			stage: line.stage,
			transcript: line.transcript,
			errorClass: line.errorClass,
			error: line.error,
			durationMs: durationIsTheRun(line),
		}).toEqual({
			level: "error",
			id: "EndThrew",
			stage: "teardown",
			transcript: "confirmed",
			errorClass: "TypeError",
			error: thrown.message,
			durationMs: true,
		});
	},
	CASE_TIMEOUT_MS,
);

it(
	"writes no line for a run that ends normally, nor for a later launch refused for its id",
	async () => {
		const result = await runChild({ id: "Alive", reply: report });
		expect({ exitCode: result.exitCode, aborted: result.aborted ?? false, error: result.error }).toEqual({
			exitCode: 0,
			aborted: false,
			error: undefined,
		});
		expect(deaths).toEqual([]);

		// The agent stays live under its id, so a second launch of it is refused before it holds anything.
		const refused = await runChild({ id: "Alive", reply: report });
		expect({ exitCode: refused.exitCode, error: refused.error ?? "" }).toEqual({
			exitCode: 1,
			error: expect.stringContaining("already owned by another session generation") as unknown as string,
		});
		expect(deaths).toEqual([]);
	},
	CASE_TIMEOUT_MS,
);

it(
	"writes no line for a run its request budget stopped, even when that run also ends on an error",
	async () => {
		const result = await runChild({
			id: "Spender",
			// No `yield` tool: the run's last reply would be its result, and this child never gives one.
			structured: false,
			// Budget 1 stops the free-running turn at its second request; the forced wrap-up turn then
			// fails at the provider, so the run carries an error as well as its budget abort.
			reply: turn => (turn >= 3 ? { throw: PROVIDER_DEATH } : readCall(turn)),
			settings: { "task.softRequestBudget": 1 },
		});

		expect({
			exitCode: result.exitCode,
			aborted: result.aborted,
			budgetCrossed: result.budgetCrossed,
			hasError: result.error !== undefined,
		}).toEqual({ exitCode: 1, aborted: true, budgetCrossed: true, hasError: true });
		expect(result.abortReason ?? "").toContain("Soft request budget exceeded");
		expect(deaths).toEqual([]);
	},
	CASE_TIMEOUT_MS,
);

it(
	"writes no line for a run its caller cancelled",
	async () => {
		const caller = new AbortController();
		const result = await runChild({
			id: "Cancelled",
			structured: false,
			onCall: () => caller.abort(),
			// Long enough that the cancellation, not the reply, ends the run; the mock honours the signal.
			reply: () => ({ content: ["too late"], delayMs: 10_000 }),
			signal: caller.signal,
		});

		expect({ exitCode: result.exitCode, aborted: result.aborted }).toEqual({ exitCode: 1, aborted: true });
		expect(deaths).toEqual([]);
	},
	CASE_TIMEOUT_MS,
);

it(
	"keeps the run's own failure, and reads the transcript as unknown, when the store cannot answer",
	async () => {
		// The instrument may never replace the fault it reports: a store that throws when asked what
		// it holds must cost the line its transcript field, nothing else.
		vi.spyOn(SessionManager.prototype, "persistenceView").mockImplementation(() => {
			throw new Error("the store could not answer what it holds");
		});

		const result = await runChild({ id: "StoreMute", reply: () => ({ throw: PROVIDER_DEATH }) });

		expect({
			exitCode: result.exitCode,
			error: typeof result.error === "string" && result.error.includes(PROVIDER_DEATH),
		}).toEqual({ exitCode: 1, error: true });
		const line = theDeathLine();
		expect({
			id: line.id,
			transcript: line.transcript,
			error: typeof line.error === "string" && line.error.includes(PROVIDER_DEATH),
		}).toEqual({ id: "StoreMute", transcript: "unknown", error: true });
	},
	CASE_TIMEOUT_MS,
);

it(
	"reads the transcript as unknown when a rejected open left one at its key",
	async () => {
		const result = await runChild({
			id: "AckLost",
			reply: report,
			storage: new LostAcknowledgement(transcriptPath("AckLost")),
		});

		expect(result.exitCode).toBe(1);
		const line = theDeathLine();
		expect({
			id: line.id,
			sessionId: line.sessionId,
			sessionFile: line.sessionFile,
			transcript: line.transcript,
		}).toEqual({
			id: "AckLost",
			sessionId: undefined,
			sessionFile: transcriptPath("AckLost"),
			// The write may have landed: a rejected open never reads as a stored transcript, and
			// never as an absent one while the store holds something at that key.
			transcript: "unknown",
		});
	},
	CASE_TIMEOUT_MS,
);

it(
	"writes no line when the teardown of a cancelled run throws",
	async () => {
		const thrown = new TypeError("the registry refused the run's history");
		vi.spyOn(AgentRegistry.prototype, "setHistory").mockImplementation(() => {
			throw thrown;
		});
		const caller = new AbortController();

		await expect(
			runChild({
				id: "CancelledTeardown",
				structured: false,
				onCall: () => caller.abort(),
				reply: () => ({ content: ["too late"], delayMs: 10_000 }),
				signal: caller.signal,
			}),
		).rejects.toBe(thrown);
		// A cancellation stays a cancellation: a teardown that fails does not make it a death.
		expect(deaths).toEqual([]);
	},
	CASE_TIMEOUT_MS,
);

it(
	"writes no line when the teardown of a budget-stopped run throws",
	async () => {
		const thrown = new TypeError("the registry refused the run's history");
		vi.spyOn(AgentRegistry.prototype, "setHistory").mockImplementation(() => {
			throw thrown;
		});

		await expect(
			runChild({
				id: "SpenderTeardown",
				structured: false,
				reply: turn => (turn >= 3 ? { throw: PROVIDER_DEATH } : readCall(turn)),
				settings: { "task.softRequestBudget": 1 },
			}),
		).rejects.toBe(thrown);
		expect(deaths).toEqual([]);
	},
	CASE_TIMEOUT_MS,
);

it(
	"names the subagent when releasing its id throws after a finished run",
	async () => {
		// The release runs in the end's own finally, after the result: an error there reaches the
		// caller in place of the result, so it is the run's end on an error too.
		const thrown = new TypeError("the registry refused to release the launch");
		vi.spyOn(AgentRegistry.prototype, "releaseLaunch").mockImplementationOnce(() => {
			throw thrown;
		});

		await expect(runChild({ id: "ReleaseThrew", reply: report })).rejects.toBe(thrown);
		const line = theDeathLine();
		expect({ level: line.level, id: line.id, errorClass: line.errorClass, error: line.error }).toEqual({
			level: "error",
			id: "ReleaseThrew",
			errorClass: "TypeError",
			error: thrown.message,
		});
	},
	CASE_TIMEOUT_MS,
);

it(
	"marks a run that ended without ever submitting its result, instead of reading as a crash",
	async () => {
		// A structured child that goes quiet exits 1 with the missing-yield warning. That is the very
		// population this line exists to tell apart, so it is named and marked, not hidden.
		const result = await runChild({ id: "WentQuiet", reply: () => ({ content: ["   "] }) });

		expect({ exitCode: result.exitCode, missingYield: result.missingYield }).toEqual({
			exitCode: 1,
			missingYield: "initial",
		});
		const line = theDeathLine();
		expect({ id: line.id, stage: line.stage, missingYield: line.missingYield }).toEqual({
			id: "WentQuiet",
			stage: "drive",
			missingYield: "initial",
		});
	},
	CASE_TIMEOUT_MS,
);

it(
	"names the class of a failure the drive caught as an object",
	async () => {
		// A provider's failure reaches the drive as text and the line then names no class; one the
		// drive catches is an object, and its class is what a lead filters on.
		const thrown = new RangeError("the drive lost its session");
		vi.spyOn(AgentSession.prototype, "waitForIdle").mockImplementationOnce(() => {
			throw thrown;
		});

		const result = await runChild({ id: "DriveThrew", structured: false, reply: report });

		expect(result.exitCode).toBe(1);
		const line = theDeathLine();
		expect({ id: line.id, stage: line.stage, errorClass: line.errorClass, error: line.error }).toEqual({
			id: "DriveThrew",
			stage: "drive",
			errorClass: "RangeError",
			error: thrown.message,
		});
	},
	CASE_TIMEOUT_MS,
);

it(
	"names a run whose cleanup threw after an ordinary success",
	async () => {
		// The run itself succeeded and was never aborted, so its cleanup failing is this run ending
		// on an error. Nothing may read "no abort reason" as an abort here.
		const thrown = new TypeError("the lifecycle refused to adopt the agent");
		vi.spyOn(AgentLifecycleManager.prototype, "adopt").mockImplementation(() => {
			throw thrown;
		});

		await expect(runChild({ id: "CleanupThrew", reply: report })).rejects.toBe(thrown);
		const line = theDeathLine();
		expect({
			id: line.id,
			stage: line.stage,
			// The caller got this error in place of its result: a run the parent lost.
			callerHeldResult: line.callerHeldResult,
			errorClass: line.errorClass,
			error: line.error,
		}).toEqual({
			id: "CleanupThrew",
			stage: "teardown",
			callerHeldResult: false,
			errorClass: "TypeError",
			error: thrown.message,
		});
	},
	CASE_TIMEOUT_MS,
);

it(
	"writes no line for a run cancelled while its end was still running",
	async () => {
		// The drive settled unaborted and the cancellation arrived during the teardown: the run's
		// state now, not the drive's earlier reading, decides that this is no death.
		const thrown = new TypeError("the registry refused the run's history");
		const caller = new AbortController();
		vi.spyOn(AgentRegistry.prototype, "setHistory").mockImplementation(() => {
			caller.abort();
			throw thrown;
		});

		await expect(runChild({ id: "CancelledLate", reply: report, signal: caller.signal })).rejects.toBe(thrown);
		expect(deaths).toEqual([]);
	},
	CASE_TIMEOUT_MS,
);

it(
	"never reads a rejected open as absent when only a store's index could answer",
	async () => {
		// An indexed store answers from its index, which the backend can be ahead of: the headline
		// shape, a failure inside the open, may not send a lead away from a transcript that is there.
		const result = await runChild({
			id: "IndexOnly",
			reply: report,
			storage: new IndexedAnswer(transcriptPath("IndexOnly")),
		});

		expect(result.exitCode).toBe(1);
		const line = theDeathLine();
		expect({ id: line.id, sessionFile: line.sessionFile, transcript: line.transcript }).toEqual({
			id: "IndexOnly",
			sessionFile: transcriptPath("IndexOnly"),
			transcript: "unknown",
		});
	},
	CASE_TIMEOUT_MS,
);

it(
	"names a run its own drive stopped for invalid yields when its cleanup then threw",
	async () => {
		// Six invalid yield calls stop the drive through the monitor's own signal, with `aborted`
		// false: the run produced no result, so a cleanup that then throws is its end failing, and
		// the monitor's signal may not be read as a cancellation.
		const thrown = new TypeError("the lifecycle refused to adopt the agent");
		vi.spyOn(AgentLifecycleManager.prototype, "adopt").mockImplementation(() => {
			throw thrown;
		});

		await expect(
			runChild({
				id: "InvalidYields",
				tools: ["read", "yield"],
				// Arguments that are not JSON: every call is a yield tool error.
				reply: turn => ({ content: [{ type: "toolCall", id: `yield-${turn}`, name: "yield", arguments: "{" }] }),
			}),
		).rejects.toBe(thrown);
		const line = theDeathLine();
		expect({ id: line.id, stage: line.stage, errorClass: line.errorClass, error: line.error }).toEqual({
			id: "InvalidYields",
			stage: "teardown",
			errorClass: "TypeError",
			error: thrown.message,
		});
	},
	CASE_TIMEOUT_MS,
);

it(
	"names a run whose deferred release of its id fails after the result",
	async () => {
		// A one-shot run disposes its session in its own cleanup; held past the grace, that cleanup
		// is deferred and the release of the id waits behind it, so the release fails after the
		// caller already has its result. It belongs in the log, not in an unhandled rejection.
		const held = Promise.withResolvers<void>();
		vi.spyOn(AgentSession.prototype, "dispose").mockImplementationOnce(() => held.promise);
		const thrown = new TypeError("the registry refused to release the launch");
		vi.spyOn(AgentRegistry.prototype, "releaseLaunch").mockImplementationOnce(() => {
			throw thrown;
		});

		const result = await runChild({
			id: "DeferredRelease",
			structured: false,
			keepAlive: false,
			cleanupGraceMs: 50,
			reply: report,
		});

		expect({ exitCode: result.exitCode, deathsBeforeRelease: deaths.length }).toEqual({
			exitCode: 0,
			deathsBeforeRelease: 0,
		});
		held.resolve();
		await until(() => deaths.length > 0, "the deferred release's death line");
		const line = theDeathLine();
		expect({
			id: line.id,
			stage: line.stage,
			// The caller already had its result: this one is not a run the parent lost.
			callerHeldResult: line.callerHeldResult,
			errorClass: line.errorClass,
			error: line.error,
		}).toEqual({
			id: "DeferredRelease",
			stage: "teardown",
			callerHeldResult: true,
			errorClass: "TypeError",
			error: thrown.message,
		});
	},
	CASE_TIMEOUT_MS,
);

it(
	"writes no line when the teardown of a launch refused for its id throws",
	async () => {
		// The agent that holds the id owns everything keyed by it: a second launch that was refused
		// writes nothing under it, not even when its own teardown fails.
		const first = await runChild({ id: "RefusedTeardown", reply: report });
		expect(first.exitCode).toBe(0);
		// The second launch takes the id's launch slot and is then refused for the id itself (the
		// live agent holds it), so it holds a reservation whose release can fail.
		vi.spyOn(AgentRegistry.prototype, "reserveLaunch").mockReturnValue("refused-launch-token");
		const thrown = new TypeError("the registry refused to release the launch");
		vi.spyOn(AgentRegistry.prototype, "releaseLaunch").mockImplementation(() => {
			throw thrown;
		});

		await expect(runChild({ id: "RefusedTeardown", reply: report })).rejects.toBe(thrown);
		expect(deaths).toEqual([]);
	},
	CASE_TIMEOUT_MS,
);

it(
	"keeps the caller's own error, and still names the death, when the thrown value cannot be described",
	async () => {
		// The failure is described inside the reporter, through a reader that cannot throw: the
		// caller receives the very error its end threw, and the line says what it could not read.
		class Undescribable extends Error {
			override get message(): string {
				throw new Error("this error cannot describe itself");
			}
		}
		const thrown = new Undescribable();
		vi.spyOn(AgentRegistry.prototype, "setHistory").mockImplementation(() => {
			throw thrown;
		});

		await expect(runChild({ id: "Undescribable", reply: report })).rejects.toBe(thrown);
		const line = theDeathLine();
		expect({ id: line.id, stage: line.stage, error: line.error }).toEqual({
			id: "Undescribable",
			stage: "teardown",
			error: "an unprintable object",
		});
		// And on disk: a line only the sinks received would be invisible to a lead.
		const stored = await deathLinesOnDisk("Undescribable");
		expect(stored.map(record => ({ stage: record.stage, error: record.error }))).toEqual([
			{ stage: "teardown", error: "an unprintable object" },
		]);
	},
	CASE_TIMEOUT_MS,
);

it(
	"leaves a run successful when its session disposal fails, whether or not the failure can be described",
	async () => {
		// A cleanup failure after the result is reported, not raised: the run finished. A rejection
		// whose own `message` throws must not change that, and must not be logged in place of it.
		class Undescribable extends Error {
			override get message(): string {
				throw new Error("this error cannot describe itself");
			}
		}
		vi.spyOn(AgentSession.prototype, "dispose").mockImplementationOnce(() =>
			Promise.reject(new Error("the session refused to be disposed")),
		);
		const printable = await runChild({ id: "DisposeFailed", structured: false, keepAlive: false, reply: report });

		vi.spyOn(AgentSession.prototype, "dispose").mockImplementationOnce(() => Promise.reject(new Undescribable()));
		const undescribable = await runChild({
			id: "DisposeUndescribable",
			structured: false,
			keepAlive: false,
			reply: report,
		});

		expect({ printable: printable.exitCode, undescribable: undescribable.exitCode }).toEqual({
			printable: 0,
			undescribable: 0,
		});
		expect(deaths).toEqual([]);
	},
	CASE_TIMEOUT_MS,
);

it(
	"names the lost run itself when its end threw a value that refuses every question",
	async () => {
		// The line that says the caller lost its result may not be costed by the thrown value: with
		// the release deferred, losing it would leave the later release failure, which carries
		// `callerHeldResult: true`, standing in for a run that was lost.
		const held = Promise.withResolvers<void>();
		vi.spyOn(AgentSession.prototype, "dispose").mockImplementationOnce(() => held.promise);
		const hostile = new Proxy(new Error("the end threw this"), {
			getPrototypeOf(): never {
				throw new Error("this value refuses the question");
			},
		});
		vi.spyOn(AgentRegistry.prototype, "setHistory").mockImplementation(() => {
			throw hostile;
		});
		let releases = 0;
		vi.spyOn(AgentRegistry.prototype, "releaseLaunch").mockImplementation(() => {
			releases++;
			throw new TypeError("the registry refused to release the launch");
		});

		const caught = await runChild({
			id: "HostileEnd",
			structured: false,
			keepAlive: false,
			cleanupGraceMs: 50,
			reply: report,
		}).then(
			() => undefined,
			(error: unknown) => error,
		);
		held.resolve();
		await until(() => releases > 0, "the deferred release of the id");

		expect(caught === hostile).toBe(true);
		expect(
			deaths.map(event => ({
				id: event.context?.id,
				stage: event.context?.stage,
				callerHeldResult: event.context?.callerHeldResult,
				error: event.context?.error,
			})),
		).toEqual([
			// Both ends are named, in the order they happened: the lost run first, then the release
			// that failed after it. Nothing suppresses the second, so a first line that never landed
			// cannot take the run's death with it.
			{ id: "HostileEnd", stage: "teardown", callerHeldResult: false, error: "an unprintable object" },
			{
				id: "HostileEnd",
				stage: "teardown",
				// The caller holds the error its end threw, not a result: the deferred failure reads
				// what the caller actually got rather than assuming its own path's usual answer.
				callerHeldResult: false,
				error: "the registry refused to release the launch",
			},
		]);
	},
	CASE_TIMEOUT_MS,
);

it(
	"writes the line to the log file when the thrown value answers with something other than text",
	async () => {
		// A `name` or `message` that is not a string does not throw, so no guard fires; the file
		// transport's serializer refuses the record and the line reaches no disk, while the sinks
		// show it. Both fields are taken as text or not at all.
		const hostile = new Proxy(new Error("ignored"), {
			get(target, property, receiver): unknown {
				if (property === "name" || property === "message") return 1n;
				return Reflect.get(target, property, receiver) as unknown;
			},
		});
		vi.spyOn(AgentRegistry.prototype, "setHistory").mockImplementation(() => {
			throw hostile;
		});

		const caught = await runChild({ id: "NotText", reply: report }).then(
			() => undefined,
			(error: unknown) => error,
		);

		expect(caught === hostile).toBe(true);
		const stored = await deathLinesOnDisk("NotText");
		expect(
			stored.map(record => ({
				stage: record.stage,
				callerHeldResult: record.callerHeldResult,
				error: record.error,
				errorClass: record.errorClass,
				errorIsText: typeof record.error === "string",
			})),
		).toEqual([
			{
				stage: "teardown",
				callerHeldResult: false,
				error: "an unprintable object",
				errorClass: undefined,
				errorIsText: true,
			},
		]);
	},
	CASE_TIMEOUT_MS,
);

it(
	"writes the line to the log file when the run's own fallback text is not text",
	async () => {
		// A setup failure's fallback is built from the thrown value (`err.stack || err.message`), so
		// a `message` that answers with an object makes the fallback an object too. Taken as it is,
		// it reaches the record and the file transport's serializer refuses the whole line.
		const hostile = new Proxy(new Error("ignored"), {
			get(target, property, receiver): unknown {
				if (property === "message" || property === "stack") return { trim: () => "", count: 1n };
				return Reflect.get(target, property, receiver) as unknown;
			},
		});
		vi.spyOn(SessionManager, "open").mockImplementation(() => {
			throw hostile;
		});

		const result = await runChild({ id: "FallbackNotText", reply: report });

		expect(result.exitCode).toBe(1);
		const stored = await deathLinesOnDisk("FallbackNotText");
		expect(
			stored.map(record => ({
				stage: record.stage,
				errorIsText: typeof record.error === "string",
				error: record.error,
			})),
		).toEqual([{ stage: "setup", errorIsText: true, error: "an unprintable object" }]);
	},
	CASE_TIMEOUT_MS,
);

posixPermissionIt(
	"names a run's death even when the log file cannot be written, and names its later end too",
	async () => {
		// The logger swallows a file it cannot open, so nothing downstream can know the line landed.
		// A run must still be named — to the sinks a lead's tooling reads — and a first line that
		// reached no disk may not silence the second.
		// A log directory the transport cannot write its file into.
		await fs.mkdir(logDir, { recursive: true });
		await fs.chmod(logDir, 0o500);
		const thrown = new TypeError("the registry refused the run's history");
		vi.spyOn(AgentRegistry.prototype, "setHistory").mockImplementation(() => {
			throw thrown;
		});

		await expect(runChild({ id: "NoLogFile", reply: () => ({ throw: PROVIDER_DEATH }) })).rejects.toBe(thrown);

		// Nothing on disk: the transport could not open its file in a directory it cannot write.
		const onDisk = await deathLinesOnDisk("NoLogFile");
		await fs.chmod(logDir, 0o700);
		expect(onDisk).toEqual([]);
		// Both ends named all the same, where a reader can still see them.
		expect(deaths.map(event => ({ id: event.context?.id, stage: event.context?.stage }))).toEqual([
			{ id: "NoLogFile", stage: "drive" },
			{ id: "NoLogFile", stage: "teardown" },
		]);
	},
	CASE_TIMEOUT_MS,
);

it(
	"writes a lost run's two lines under one launch, which is what a counter groups by",
	async () => {
		// Nothing suppresses the second line, so one lost run can write a `drive` line and a
		// `teardown` line. A count of lines reads two runs lost; a count of launches reads one,
		// which is why the record carries the launch on every line and whatever route it took.
		const thrown = new TypeError("the registry refused the run's history");
		vi.spyOn(AgentRegistry.prototype, "setHistory").mockImplementation(() => {
			throw thrown;
		});

		await expect(runChild({ id: "TwoLines", reply: () => ({ throw: PROVIDER_DEATH }) })).rejects.toBe(thrown);

		const stored = await deathLinesOnDisk("TwoLines");
		expect(stored.map(record => [record.stage, record.callerHeldResult])).toEqual([
			["drive", undefined],
			["teardown", false],
		]);
		const launches = new Set(stored.map(record => `${String(record.id)}/${String(record.launch)}`));
		expect({
			lines: stored.length,
			lostRuns: launches.size,
			everyLineCarriesALaunch: stored.every(record => typeof record.launch === "string" && record.launch !== ""),
		}).toEqual({ lines: 2, lostRuns: 1, everyLineCarriesALaunch: true });
	},
	CASE_TIMEOUT_MS,
);

posixPermissionIt(
	"reads the transcript as unknown when the store could not look at the key, and never as absent",
	async () => {
		// A transcript that is there and a transcript nobody could look at are different facts, and
		// `fs.existsSync` answers `false` for both: a directory this process has no permission on
		// (EACCES) reads exactly as a file that was never written. A lead told `absent` stops
		// looking for a transcript that is sitting there.
		const sealedDir = tmp.join("sealed");
		const storage = new SealedTranscript(path.join(sealedDir, "Sealed.jsonl"));
		let result: SingleResult;
		try {
			result = await runChild({ id: "Sealed", reply: report, storage, artifactsDir: sealedDir });
		} finally {
			// Back to readable, for the control below and for this test's own temp tree.
			await storage.unseal();
		}

		expect(result.exitCode).toBe(1);
		// The control for this instrument: with access back, the key is there, so `absent` was
		// never the truth about it. A row that only checked the line would pass against a store
		// that had genuinely stored nothing.
		expect(await Bun.file(storage.target).exists()).toBe(true);
		const line = theDeathLine();
		expect({ stage: line.stage, sessionFile: line.sessionFile, transcript: line.transcript }).toEqual({
			stage: "setup",
			sessionFile: storage.target,
			transcript: "unknown",
		});
	},
	CASE_TIMEOUT_MS,
);

posixPermissionIt(
	"leaves a death the log file refused still owed to disk, and names its launch once one lands",
	async () => {
		// What `watch.named` decides is whether main's worker-loss path writes the one record left
		// for a run whose own thread is gone. A line that reached the sinks and no file leaves the
		// log holding nothing, so it may not count: by the time that path runs, the file is often
		// writable again, and the record a lead reads is the one it would write.
		await fs.mkdir(logDir, { recursive: true });
		await fs.chmod(logDir, 0o500);
		const watch = watchSubagentRunDeath("Unwritten");
		try {
			const storage = new LockedTranscript(transcriptPath("Unwritten"));
			const result = await runChild({
				id: "Unwritten",
				reply: report,
				storage,
				launchToken: watch.token,
			});
			await fs.chmod(logDir, 0o700);

			expect(result.exitCode).toBe(1);
			// Named to the sinks all the same: nothing suppresses the line (M5's rule), and the
			// transport could not open a file in a directory it cannot write.
			expect(deaths.map(event => [event.context?.id, event.context?.stage])).toEqual([["Unwritten", "setup"]]);
			expect(await deathLinesOnDisk("Unwritten")).toEqual([]);
			// So the launch is still owed a record, and the path that reads this still fires.
			expect(watch.named).toBe(false);

			// That path's own line, with the directory writable again: it lands, and only now is
			// the launch named.
			logSubagentRunDeath({
				id: "Unwritten",
				agent: AGENT.name,
				stage: "worker-lost",
				launch: watch.token,
				transcript: "unknown",
				error: "Subagent worker 1 exited mid-run: worker is gone",
				durationMs: 1,
			});
			expect((await deathLinesOnDisk("Unwritten")).map(record => record.stage)).toEqual(["worker-lost"]);
			expect(watch.named).toBe(true);
		} finally {
			watch.close();
			await fs.chmod(logDir, 0o700).catch(() => {});
		}
	},
	CASE_TIMEOUT_MS,
);

posixPermissionIt(
	"reads an opened transcript as unknown, never absent, when the store could not look at it",
	async () => {
		// The neighbour of the rejected-open row above: this run's transcript opened, so the line
		// asks the session's own view of it. That view also answered from a boolean `existsSync`,
		// so a transcript whose directory this process lost access to read `absent` — the same
		// wrong fact about a transcript that is there, one branch over.
		const sealedDir = tmp.join("opened-sealed");
		await fs.mkdir(sealedDir, { recursive: true });
		try {
			const result = await runChild({
				id: "OpenedSealed",
				artifactsDir: sealedDir,
				// Access goes once the transcript exists and the run is at its first request.
				onCall: () => fsSync.chmodSync(sealedDir, 0o000),
				reply: () => ({ throw: PROVIDER_DEATH }),
			});
			expect(result.exitCode).toBe(1);
		} finally {
			await fs.chmod(sealedDir, 0o700);
		}

		// The control: with access back, the transcript is there, so `absent` was never its state.
		expect(await Bun.file(path.join(sealedDir, "OpenedSealed.jsonl")).exists()).toBe(true);
		const line = theDeathLine();
		expect({ stage: line.stage, transcript: line.transcript }).toEqual({
			stage: "drive",
			transcript: "unknown",
		});
	},
	CASE_TIMEOUT_MS,
);

it(
	"keeps a record left half in the log file out of the next record's line",
	async () => {
		// A write that takes part of a record and stops (a full disk) leaves the file ending
		// mid-line. The next record appended there is glued to that tail, which makes one line
		// that parses as nothing: the file then holds the death twice over and a reader finds it
		// neither time. `written` has to mean a whole record a reader can read.
		const realWriteSync = fsSync.writeSync as unknown as (...args: unknown[]) => number;
		let halved = false;
		vi.spyOn(fsSync, "writeSync").mockImplementation(((...args: unknown[]): number => {
			const [fd, data] = args;
			const record = Buffer.isBuffer(data) ? data : undefined;
			if (!halved && record?.toString("utf8").includes(DEATH_MESSAGE)) {
				halved = true;
				// Twelve bytes land and the disk is full: the file now ends inside the record.
				realWriteSync(fd, record.subarray(0, 12));
				throw Object.assign(new Error("ENOSPC: no space left on device, write"), { code: "ENOSPC" });
			}
			return realWriteSync(...args);
		}) as unknown as typeof fsSync.writeSync);

		const watch = watchSubagentRunDeath("HalfWritten");
		try {
			const result = await runChild({
				id: "HalfWritten",
				reply: report,
				storage: new LockedTranscript(transcriptPath("HalfWritten")),
				launchToken: watch.token,
			});
			expect({ exitCode: result.exitCode, halved }).toEqual({ exitCode: 1, halved: true });
			// Half a record is no record: the launch is still owed one, so the loss path fires.
			expect(watch.named).toBe(false);

			logSubagentRunDeath({
				id: "HalfWritten",
				agent: AGENT.name,
				stage: "worker-lost",
				launch: watch.token,
				transcript: "unknown",
				error: "Subagent worker 1 exited mid-run: worker is gone",
				durationMs: 1,
			});
			// One line, and it parses: the recovery record is a line of its own, not a tail on the
			// broken one.
			expect(await deathStagesOnDisk("HalfWritten")).toEqual(["worker-lost"]);
			expect(watch.named).toBe(true);
		} finally {
			watch.close();
		}
	},
	CASE_TIMEOUT_MS,
);

it(
	"writes a death to the file the log pathname names, not to one replaced from under it",
	async () => {
		// An append descriptor outlives the name it was opened on. With the active log replaced,
		// every later record went to an inode nothing will open again while the write returned as
		// it always did, so the line read `written` and the file a reader opens stayed empty.
		const first = await runChild({
			id: "Replaced",
			reply: report,
			storage: new LockedTranscript(transcriptPath("Replaced")),
		});
		expect(first.exitCode).toBe(1);
		logger.flush();
		const [active] = await fs.readdir(logDir);
		expect(typeof active).toBe("string");
		const activePath = path.join(logDir, active ?? "");
		// Another process takes that name away and puts a fresh file there.
		await fs.rm(activePath);
		await fs.writeFile(activePath, "");

		const watch = watchSubagentRunDeath("Replaced");
		try {
			logSubagentRunDeath({
				id: "Replaced",
				agent: AGENT.name,
				stage: "worker-lost",
				launch: watch.token,
				transcript: "unknown",
				error: "Subagent worker 1 exited mid-run: worker is gone",
				durationMs: 1,
			});
			// In the file that name holds now, and reported as written because it is there.
			expect(await deathStagesOnDisk("Replaced")).toEqual(["worker-lost"]);
			expect({ file: deaths.at(-1)?.file, named: watch.named }).toEqual({ file: "written", named: true });
		} finally {
			watch.close();
		}
	},
	CASE_TIMEOUT_MS,
);
