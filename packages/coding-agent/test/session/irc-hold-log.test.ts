/**
 * A branch that holds an incoming IRC (`agent://`) message instead of handing it to a turn now leaves a debug record
 * naming the recipient session, the message ids, the gate it read and the place the message is in; a session that
 * discards such messages with itself names them too. Without it a held message and a delivered one leave the same log.
 * Each line is true when written; none says what happens later. The records are read from the log file at its default
 * level, as a pod keeps them, and each is checked against a schema written here, apart from the source: fixed event
 * messages, closed values, no free text, so no line can claim what will release a record.
 */
import { afterEach, expect, it, spyOn } from "bun:test";
import * as fs from "node:fs/promises";
import * as path from "node:path";
import { setImmediate } from "node:timers/promises";
import {
	Agent,
	AgentBusyError,
	ASIDE_MESSAGE_COMMIT,
	ASIDE_MESSAGE_DISCARD,
	type StreamFn,
} from "@oh-my-pi/pi-agent-core";
import { createMockModel } from "@oh-my-pi/pi-ai/providers/mock";
import { ModelRegistry } from "@oh-my-pi/pi-coding-agent/config/model-registry";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { AgentRegistry } from "@oh-my-pi/pi-coding-agent/registry/agent-registry";
import { AgentSession } from "@oh-my-pi/pi-coding-agent/session/agent-session";
import { AuthStorage } from "@oh-my-pi/pi-coding-agent/session/auth-storage";
import { SESSION_ACTIVATION_CUSTOM_TYPE } from "@oh-my-pi/pi-coding-agent/session/exit-diagnostics";
import { IrcBridge, type IrcBridgeHost } from "@oh-my-pi/pi-coding-agent/session/irc-bridge";
import { convertToLlm } from "@oh-my-pi/pi-coding-agent/session/messages";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import { ModelRouter } from "@oh-my-pi/pi-coding-agent/session/model-router";
import { PrewalkCoordinator } from "@oh-my-pi/pi-coding-agent/session/prewalk";
import { SessionMaintenance } from "@oh-my-pi/pi-coding-agent/session/session-maintenance";
import { logger, TempDir } from "@oh-my-pi/pi-utils";

const HELD = "IRC records held";
const HANDED_OFF = "IRC record handed off";
const DISCARDED = "IRC records discarded";
/** What a discarding branch read: the records' generation changed, the session is disposed, the agent disconnected. */
const DISCARD_REASONS = ["transcript-replaced", "session-disposed", "agent-disconnected"];
/** The lines this commit writes about records, each checked by {@link checkSchema}. */
const RECORD_LINES = [HELD, HANDED_OFF, DISCARDED];
/** The gates a hold names: each states what the deciding branch read, nothing about what releases the record. */
const REASONS = [
	"streaming",
	"abort-in-progress",
	"stop-poll-kept",
	"mode-exit",
	"awaiting-assignment",
	"context-replacement",
	"admitted-submission",
	"wake-hold",
	"agent-disconnected",
	"session-transition",
	"pooled",
	"pool-rebuild",
	"turn-setup",
	"acp-defers-agent-turns",
	"route-stopped",
	"follow-up",
];
/** The places a held record can be: the bridge's two boundary queues, its parked wakes, a transition's rollback
 *  snapshot, a running wake's hands. */
const LOCATIONS = ["bridge-interrupt", "bridge-aside", "parked-wake", "rollback-snapshot", "wake-batch"];
/** The fields a hold line carries beside the session: a line with one of them is about a record. */
const HOLD_FIELDS = ["ids", "records", "location", "reason"];
/** Transcript ids for the bare bridges some cases build, shaped as the session manager makes them. */
const BARE_BEFORE = "00000000-0000-4000-8000-000000000001";
const BARE_AFTER = "00000000-0000-4000-8000-000000000002";
const BARE_ORDER = "00000000-0000-4000-8000-000000000003";
const BARE_STEER = "00000000-0000-4000-8000-000000000004";
const BARE_MOVING = "00000000-0000-4000-8000-000000000005";
/** A transcript id, as the session manager makes them. */
const SESSION_ID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
/** The transcript files this case keeps sessions in, each by its exact path ({@link registerTranscript}). */
const transcriptFiles = new Set<string>();
/** Names `file` as a transcript file the case keeps a session in, so an exit marker may name it, whatever its path. */
function registerTranscript(file: string | undefined): void {
	if (file === undefined) throw new Error("a session kept in files has a transcript file");
	transcriptFiles.add(file);
}
/**
 * What a field of a known line may hold: one of these values, a string the pattern matches whole, a count, or exactly
 * a transcript file the case registered.
 */
type FieldValues = readonly unknown[] | RegExp | "count" | "transcript";
/**
 * Every other line the suite writes that names IRC in its message or carries a hold's field, with each field it carries
 * and the values that field may hold. A line that names neither IRC, nor a record, nor any hold field is about
 * something else, so it is not checked here. No entry has free text or a record id, so none can claim a release.
 */
const OTHER_LINES: Array<{ message: string; fields: Record<string, FieldValues> }> = [
	{ message: "IRC wake turn dropped with its session", fields: { sessionId: SESSION_ID } },
	{
		message: "agent_end maintenance routing",
		fields: { goalModeEnabled: [true, false], reason: ["no-assistant-message"], sessionId: SESSION_ID },
	},
	// A disposed session's exit marker: the close reason, the kind of teardown, and how many tool calls were pending.
	{
		message: "Session exit recorded",
		fields: {
			kind: ["normal", "fatal", "process_exit", "signal"],
			pendingToolCalls: "count",
			reason: [
				"dispose",
				"pre_exit",
				"exit",
				"sigint",
				"sigterm",
				"sighup",
				"uncaught_exception",
				"unhandled_rejection",
				"manual",
			],
			sessionId: SESSION_ID,
		},
	},
	// The same marker from a session a case keeps in files, with the file it closed: exactly a transcript file the case
	// registered, the session manager's or a switch's target.
	{
		message: "Session exit recorded",
		fields: {
			kind: ["normal", "fatal", "process_exit", "signal"],
			pendingToolCalls: "count",
			reason: ["dispose"],
			sessionFile: "transcript",
			sessionId: SESSION_ID,
		},
	},
];

/**
 * Whether `value` is one `allowed` lists, a string the pattern matches whole, a count where one is allowed, or a
 * transcript file the case registered where one is allowed.
 */
function fieldMatches(value: unknown, allowed: FieldValues | unknown): boolean {
	if (allowed === "count") return Number.isSafeInteger(value) && (value as number) >= 0;
	if (allowed === "transcript") return typeof value === "string" && transcriptFiles.has(value);
	if (allowed instanceof RegExp) return typeof value === "string" && allowed.test(value);
	if (Array.isArray(allowed)) return allowed.includes(value);
	return value === allowed;
}

/** Whether a line's fields are exactly `spec`'s, each holding a value `spec` allows. */
function fieldsMatch(fields: Record<string, unknown>, spec: Record<string, unknown>): boolean {
	const keys = Object.keys(fields).sort();
	return keys.join() === Object.keys(spec).sort().join() && keys.every(key => fieldMatches(fields[key], spec[key]));
}
/** What the logger writes on every line, whatever the call passed. */
const ENVELOPE = ["level", "message", "pid", "timestamp"];

interface LogRecord {
	message: string;
	level?: string;
	pid?: unknown;
	sessionId?: string;
	reason?: string;
	location?: string;
	records?: number;
	ids?: string[];
}

const cleanups: Array<() => Promise<void> | void> = [];
/** The logs dirs this case made, and how many record lines its last read of each one saw. */
const caseLogsDirs = new Set<string>();
const lastRead = new Map<string, number>();
/** The logs dir the case made last: the lines of a session made after it go there, its disposal's too. */
let activeLogsDir: string | undefined;

afterEach(async () => {
	// Before the cleanups, which dispose the sessions: every record line in the log was read by the case. A case that
	// asserts on its reads and leaves a line unread would otherwise pass without naming it.
	let failure: unknown;
	for (const logsDir of caseLogsDirs) {
		try {
			// A case that removed its logs dir (the schema control) has no lines left to count.
			if (!(await fs.stat(logsDir).catch(() => undefined))) continue;
			const unread = (await readRecordLines(logsDir)).slice(lastRead.get(logsDir) ?? 0);
			expect(unread.map(({ message, reason, location, ids }) => ({ message, reason, location, ids }))).toEqual([]);
		} catch (error) {
			failure ??= error;
		}
	}
	caseLogsDirs.clear();
	lastRead.clear();
	// Every cleanup runs, a failing one too; the first failure fails the case once all have run.
	for (const cleanup of cleanups.splice(0).reverse()) {
		try {
			await cleanup();
		} catch (error) {
			failure ??= error;
		}
	}
	// After the cleanups, which restore OMP_LOG_LEVEL: the default transport reads it.
	logger.setTransports({ file: true });
	// After the cleanups too: a disposal writes an exit marker that names its transcript, and a cleanup checks it.
	transcriptFiles.clear();
	activeLogsDir = undefined;
	if (failure !== undefined) throw failure;
});

/**
 * A temp dir whose `logs/` receives this test's records, at the file transport's default level. Once the case and the
 * sessions it made have ended, every line in it is checked again ({@link heldRecords}), so a line written after the
 * case's last read fails the case too.
 */
function useLogsDir(): { dir: string; logsDir: string } {
	const previousLevel = process.env.OMP_LOG_LEVEL;
	delete process.env.OMP_LOG_LEVEL;
	cleanups.push(() => {
		if (previousLevel !== undefined) process.env.OMP_LOG_LEVEL = previousLevel;
	});
	const dir = TempDir.createSync("@pi-irc-hold-log-");
	cleanups.push(() => dir.remove());
	const logsDir = path.join(dir.path(), "logs");
	caseLogsDirs.add(logsDir);
	// Pushed after the removal and before any session the case makes, so it runs after their disposal and before the
	// removal. It reads without marking the read: the count check has already run.
	cleanups.push(async () => {
		try {
			await readRecordLines(logsDir);
		} finally {
			expectedLines.delete(logsDir);
		}
	});
	logger.setTransports({ console: false, file: logsDir });
	activeLogsDir = logsDir;
	return { dir: dir.path(), logsDir };
}

/** Lines a case expects in a logs dir beside the hold lines, each with free text the case itself chose. */
const expectedLines = new Map<string, Array<{ message: string; fields: Record<string, FieldValues | unknown> }>>();

/**
 * Declares a line the case expects in `logsDir` that names IRC with free text, such as the error a case throws into a
 * wake. {@link heldRecords} passes that line only with exactly these field values (and the session the log context
 * adds), so no other text under its message passes.
 */
function expectLine(logsDir: string, message: string, fields: Record<string, FieldValues | unknown>): void {
	expectedLines.set(logsDir, [...(expectedLines.get(logsDir) ?? []), { message, fields }]);
}

/** The record lines in `logsDir`, each checked, without marking them read ({@link heldRecords} marks). */
async function readRecordLines(logsDir: string): Promise<LogRecord[]> {
	logger.flush();
	const names = await fs.readdir(logsDir).catch(() => [] as string[]);
	const lines: string[] = [];
	for (const name of names) {
		for (const line of (await Bun.file(path.join(logsDir, name)).text()).trim().split("\n")) {
			if (line) lines.push(line);
		}
	}
	const records = lines.map(line => JSON.parse(line) as LogRecord);
	const holds = records.filter(record => RECORD_LINES.includes(record.message));
	for (const record of holds) checkSchema(record);
	// Any other line that names IRC, carries a hold's fields or names a record a hold line named is checked too, whatever
	// its text: it must be one of the other known lines, with exactly its fields, and no value of it may name IRC or a
	// held record; or exactly a line the case expects ({@link expectLine}). So no line beside them can claim a release.
	const ids = new Set(holds.flatMap(record => record.ids ?? []));
	for (const [index, record] of records.entries()) {
		if (RECORD_LINES.includes(record.message)) continue;
		const namesIrc = /\birc\b/i.test(record.message);
		const holdFields = HOLD_FIELDS.some(key => key in record);
		const namesRecord = [...ids].some(id => lines[index]!.includes(id));
		if (!namesIrc && !holdFields && !namesRecord) continue;
		// The process that wrote it, never text: a call's fields can override the logger's, as they can the session.
		expect({ message: record.message, pid: record.pid }).toEqual({ message: record.message, pid: process.pid });
		const fields = Object.fromEntries(Object.entries(record).filter(([key]) => !ENVELOPE.includes(key)));
		const expected = (expectedLines.get(logsDir) ?? []).some(
			line =>
				line.message === record.message &&
				Object.keys(fields).every(key => key in line.fields || key === "sessionId") &&
				// The session the log context adds is a transcript id, unless the case declared it.
				("sessionId" in line.fields ||
					fields.sessionId === undefined ||
					fieldMatches(fields.sessionId, SESSION_ID)) &&
				Object.entries(line.fields).every(([key, value]) => fieldMatches(fields[key], value)),
		);
		if (expected && !namesRecord) continue;
		const keys = Object.keys(fields).sort();
		const known = OTHER_LINES.some(line => line.message === record.message && fieldsMatch(fields, line.fields));
		expect({
			message: record.message,
			keys,
			namesRecord,
			// A known line's `sessionFile` is a transcript file the case registered; its directory may have any name.
			valuesNameIrc: /\birc\b/i.test(JSON.stringify(known ? { ...fields, sessionFile: undefined } : fields)),
		}).toEqual({
			message: record.message,
			keys: known ? keys : ["(a known line's fields, each with a value it may hold)"],
			namesRecord: false,
			valuesNameIrc: false,
		});
	}
	return holds;
}

/** The record lines in `logsDir`, each checked, marked as read by the case ({@link afterEach} counts them). */
async function heldRecords(logsDir: string): Promise<LogRecord[]> {
	const holds = await readRecordLines(logsDir);
	lastRead.set(logsDir, holds.length);
	return holds;
}

/**
 * A hold line is `HELD` with exactly the envelope, the session, a closed reason and place, and the ids and their
 * count; the parent steer's hand-off is `HANDED_OFF` with the same fields. A free-text field, a longer message or
 * another value fails here, so no line can claim what releases a record.
 */
function checkSchema(record: LogRecord): void {
	expect(RECORD_LINES).toContain(record.message);
	expect(record.level).toBe("debug");
	const keys = [
		...ENVELOPE,
		"sessionId",
		"reason",
		// The discard line names no place: the records are in no queue any more.
		...(record.message === DISCARDED ? [] : ["location"]),
		"records",
		"ids",
	];
	expect(Object.keys(record).sort()).toEqual(keys.sort());
	// A transcript id, never text: a value that is not one fails, whatever it says.
	expect(record.sessionId).toMatch(SESSION_ID);
	// The process that wrote it, never text: a call's fields can override the logger's.
	expect(record.pid).toBe(process.pid);
	if (record.message === HANDED_OFF) {
		expect([record.reason, record.location, record.records]).toEqual(["parent-steer", "agent-steering", 1]);
	} else if (record.message === HELD) {
		expect(REASONS).toContain(record.reason ?? "");
		expect(LOCATIONS).toContain(record.location ?? "");
	} else {
		expect(DISCARD_REASONS).toContain(record.reason ?? "");
	}
	expect(record.ids?.every(id => typeof id === "string")).toBe(true);
	expect(record.records).toBe(record.ids?.length);
}

interface Harness {
	session: AgentSession;
	modelRegistry: ModelRegistry;
	/** `agent_start` events the session published: one per run. */
	runs: () => number;
	/** Bodies of every message the model was sent, one array per call. */
	calls: () => string[];
	/** For each call in {@link calls}, the run it was made in: the count of `agent_start` events when it was made. */
	callRuns: () => number[];
}

async function createSession(
	dir: string,
	options: {
		agentId?: string;
		awaitingAssignment?: boolean;
		providerSessionId?: string;
		streamFn?: (stream: StreamFn) => StreamFn;
		allowSessionModelFallback?: boolean;
		settings?: Parameters<typeof Settings.isolated>[0];
		/** Keeps the session in files under this dir, as a switch to a transcript file needs. */
		sessionsDir?: string;
	} = {},
): Promise<Harness> {
	const auth = await AuthStorage.create(path.join(dir, "auth.db"));
	const model = createMockModel({ handler: { content: ["done"] } });
	auth.keys.setRuntime(model.provider, "test-key");
	const wrap = options.streamFn ?? ((stream: StreamFn) => stream);
	const modelRegistry = new ModelRegistry(auth, path.join(dir, "models.yml"));
	let runs = 0;
	const callRuns: number[] = [];
	const tracked: StreamFn = (...args) => {
		callRuns.push(runs);
		return model.stream(...args);
	};
	const session = new AgentSession({
		agent: new Agent({
			getApiKey: () => "test-key",
			initialState: { model, systemPrompt: ["Test"], tools: [], messages: [] },
			convertToLlm,
			streamFn: wrap(tracked),
		}),
		sessionManager: options.sessionsDir
			? SessionManager.create(dir, options.sessionsDir)
			: SessionManager.inMemory(dir),
		settings: Settings.isolated({ "compaction.enabled": false, ...options.settings }),
		modelRegistry,
		...(options.agentId ? { agentId: options.agentId } : {}),
		...(options.awaitingAssignment ? { awaitingAssignment: true } : {}),
		...(options.providerSessionId ? { providerSessionId: options.providerSessionId } : {}),
		...(options.allowSessionModelFallback ? { allowSessionModelFallback: true } : {}),
	});
	// Its exit marker names the transcript file the session manager made.
	if (options.sessionsDir) registerTranscript(session.sessionManager.getSessionFile());
	// Its disposal writes to the logs dir the session was made under, which a later cleanup reads, though the case made
	// another one after it.
	const logsDir = activeLogsDir;
	cleanups.push(async () => {
		if (logsDir) logger.setTransports({ console: false, file: logsDir });
		await session.dispose();
		auth.close();
	});
	session.subscribe(event => {
		if (event.type === "agent_start") runs++;
	});
	return {
		session,
		modelRegistry,
		runs: () => runs,
		calls: () => model.calls.map(call => JSON.stringify(call.context.messages)),
		callRuns: () => [...callRuns],
	};
}

/** Registers `id` as a subagent of `parentId`, so a message from anyone else is a peer's. */
function registerSubagent(id: string, parentId: string): void {
	const registry = AgentRegistry.global();
	registry.register({ id, displayName: "task", kind: "sub", parentId, session: null });
	cleanups.push(() => {
		registry.unregister(id);
	});
}

/** A stream wrapper that holds the first model call until `release` resolves, so a turn stays in flight. */
function gatedFirstCall(): { wrap: (stream: StreamFn) => StreamFn; started: Promise<void>; release: () => void } {
	const started = Promise.withResolvers<void>();
	const gate = Promise.withResolvers<void>();
	let first = true;
	return {
		wrap:
			stream =>
			async (...args) => {
				if (first) {
					first = false;
					started.resolve();
					await gate.promise;
				}
				return stream(...args);
			},
		started: started.promise,
		release: () => gate.resolve(),
	};
}

/** A line about records: the gate and place a branch read, or the discard of the records with their session. */
type HoldLine = { reason?: string; location?: string; ids?: string[] } | { discarded?: string; ids?: string[] };

/**
 * The reason, place and ids of every line, in order, each checked as {@link heldRecords} does and named under
 * `sessionId` (a transcript id): a record under the wrong session sends a reader to the wrong log.
 */
async function heldReasons(logsDir: string, sessionId: string): Promise<HoldLine[]> {
	const held = await heldRecords(logsDir);
	for (const record of held) expect(record.sessionId).toBe(sessionId);
	return held.map(({ message, reason, location, ids }) =>
		message === DISCARDED ? { discarded: reason, ids } : { reason, location, ids },
	);
}

/** The lines written to `logsDir` since the case last read it, read as {@link heldReasons} reads them. */
async function heldSinceLastRead(logsDir: string, sessionId: string): Promise<HoldLine[]> {
	const from = lastRead.get(logsDir) ?? 0;
	return (await heldReasons(logsDir, sessionId)).slice(from);
}

/** The transcript id records of `session` are logged under. */
function transcriptOf(session: AgentSession): string {
	return session.sessionManager.getSessionId();
}

/**
 * Names the method that wrote each hold record, in order. A recheck of the same gate writes nothing, so where a branch
 * logs its own decision and a later recheck would find the same gate, only the writer shows the branch logged it.
 */
function traceHoldWriters(): () => string[] {
	const writers: string[] = [];
	const debug = logger.debug.bind(logger);
	const spy = spyOn(logger, "debug").mockImplementation(((message: string, ...rest: unknown[]) => {
		if (message === HELD) {
			const frames = (new Error().stack ?? "").split("\n").map(line => line.trim());
			// The helpers that log for a caller are not the writer: `logHold`, `#logIrcHold`.
			const at = frames.findLastIndex(line => /\blog(Irc)?Hold\b/.test(line));
			writers.push(frames[at + 1]?.match(/^at (\S+)/)?.[1] ?? "unknown");
		}
		return (debug as (...args: unknown[]) => void)(message, ...rest);
	}) as typeof logger.debug);
	cleanups.push(() => spy.mockRestore());
	return () => [...writers];
}

/**
 * Yields to the event loop until `count` hold records are in the log. The waits a test releases settle over a few
 * event-loop turns, not one; the cap only turns a hold that never comes into a failed assertion instead of a hang.
 */
async function waitForHolds(logsDir: string, count: number): Promise<void> {
	for (let turn = 0; turn < 2000 && (await readRecordLines(logsDir)).length < count; turn++) await setImmediate();
	expect((await readRecordLines(logsDir)).length).toBeGreaterThanOrEqual(count);
}

/** The last request is the first to carry `body`: no request before it did. */
function expectFirstCarriedByLast(calls: string[], callRuns: number[], body: string): void {
	expect(callRuns).toHaveLength(calls.length);
	expect(calls.at(-1)).toContain(body);
	expect(calls.slice(0, -1).some(call => call.includes(body))).toBe(false);
}

/** The message's own turn: the last request is the first to carry `body`, and the first request of a run of its own. */
function expectOwnTurn(calls: string[], callRuns: number[], body: string): void {
	expectFirstCarriedByLast(calls, callRuns, body);
	expect(callRuns.slice(0, -1).includes(callRuns[callRuns.length - 1]!)).toBe(false);
}

/** A run already under way takes the message: the last request is the first to carry `body`, in a run that made a
 *  request before it. */
function expectTakenByLastRequest(calls: string[], callRuns: number[], body: string): void {
	expectFirstCarriedByLast(calls, callRuns, body);
	expect(callRuns.slice(0, -1).includes(callRuns[callRuns.length - 1]!)).toBe(true);
}

/** Yields to the event loop until `done` holds; the cap turns a condition that never comes into a failed assertion. */
async function until(done: () => boolean): Promise<void> {
	for (let turn = 0; turn < 2000 && !done(); turn++) await setImmediate();
	expect(done()).toBe(true);
}

/** How many of the session's messages carry `body`. */
function messagesWith(session: AgentSession, body: string): number {
	return session.agent.state.messages.filter(message => JSON.stringify(message).includes(body)).length;
}

/** How many tries of the queued-message drain the scheduler logged as failed: each failure latches the drain. */
async function failedDrainTries(logsDir: string): Promise<number> {
	logger.flush();
	let count = 0;
	for (const name of await fs.readdir(logsDir)) {
		for (const line of (await Bun.file(path.join(logsDir, name)).text()).split("\n")) {
			if (!line) continue;
			const record = JSON.parse(line) as { message: string; source?: string };
			if (record.message === "agent.continue failed after scheduling" && record.source === "queued-message-drain")
				count++;
		}
	}
	return count;
}

/** An incoming message from `from`, which is nobody's parent here, so a peer's. */
function peerMessage(id: string, body: string, to = "main") {
	return { id, from: "Peer", to, body, ts: Date.now() };
}

/** A run the session's own checks did not start, as a continuation scheduled by turn recovery starts one. */
function startRivalRun(session: AgentSession): Promise<void> {
	return session.agent.prompt({ role: "user", content: "RIVAL_RUN", timestamp: Date.now() });
}

/** Waits until no run, prompt setup or wake turn holds the session. */
async function settle(session: AgentSession): Promise<void> {
	do {
		await session.waitForIdle();
		await setImmediate();
	} while (session.isStreaming);
}

/** Holds every wake turn in its work-pool yield wait: the window after it is tracked, before its checks. */
function holdWorkPoolYieldWait(session: AgentSession): {
	reached: Promise<void>;
	release: () => void;
	restore: () => void;
} {
	const reached = Promise.withResolvers<void>();
	const change = Promise.withResolvers<void>();
	const spy = spyOn(session, "whenWorkPoolYieldSettled").mockImplementation(() => {
		reached.resolve();
		return change.promise;
	});
	return { reached: reached.promise, release: () => change.resolve(), restore: () => spy.mockRestore() };
}

/** Holds the first session transition between its agent disconnect and its generation bump. */
function holdSessionTransition(session: AgentSession): {
	reached: Promise<void>;
	release: () => void;
	restore: () => void;
} {
	const reached = Promise.withResolvers<void>();
	const release = Promise.withResolvers<void>();
	let held = true;
	const spy = spyOn(session.sessionManager, "flush").mockImplementation(async () => {
		if (!held) return;
		held = false;
		reached.resolve();
		await release.promise;
	});
	return { reached: reached.promise, release: () => release.resolve(), restore: () => spy.mockRestore() };
}

/** Holds the first armed idle compaction a wake waits out. */
function holdIdleCompaction(): {
	reached: Promise<void>;
	released: Promise<void>;
	arm: () => void;
	release: () => void;
	restore: () => void;
} {
	const reached = Promise.withResolvers<void>();
	const release = Promise.withResolvers<void>();
	let armed = false;
	let held = false;
	const spy = spyOn(SessionMaintenance.prototype, "waitForContextReplacement").mockImplementation(() => {
		if (!armed || held) return undefined;
		held = true;
		reached.resolve();
		return release.promise;
	});
	return {
		reached: reached.promise,
		released: release.promise,
		arm: () => {
			armed = true;
		},
		release: () => release.resolve(),
		restore: () => spy.mockRestore(),
	};
}

it("logs a message held for a streaming recipient's next step boundary under the recipient's session, then delivers it once", async () => {
	const { dir, logsDir } = useLogsDir();
	const gated = gatedFirstCall();
	const { session, calls } = await createSession(dir, { streamFn: gated.wrap });
	const run = session.prompt("work");
	try {
		await gated.started;
		// The sender's records name the sender; the hold is the recipient's.
		await logger.withContext({ sessionId: "sender-session" }, () =>
			session.deliverIrcMessage(peerMessage("held-1", "HELD_BODY")),
		);

		expect(await heldReasons(logsDir, transcriptOf(session))).toEqual([
			{ reason: "streaming", location: "bridge-interrupt", ids: ["held-1"] },
		]);
	} finally {
		gated.release();
		await run;
	}
	await settle(session);
	// The step boundary the line names: the same run's next request, which carries it.
	expect(calls()).toHaveLength(2);
	expect(calls()[1]).toContain("HELD_BODY");
	expect(messagesWith(session, "HELD_BODY")).toBe(1);
});

it("logs a parent's message handed off to the agent's steering queue, and no later line for it", async () => {
	const { dir, logsDir } = useLogsDir();
	registerSubagent("SteeredChild", "SteeringParent");
	const gated = gatedFirstCall();
	const { session, calls, callRuns } = await createSession(dir, { agentId: "SteeredChild", streamFn: gated.wrap });
	const run = session.prompt("work");
	try {
		await gated.started;
		await session.deliverIrcMessage({
			id: "steer-1",
			from: "SteeringParent",
			to: "SteeredChild",
			body: "STEER_BODY",
			ts: Date.now(),
		});
		expect(await heldReasons(logsDir, transcriptOf(session))).toEqual([
			{ reason: "parent-steer", location: "agent-steering", ids: ["steer-1"] },
		]);
		expect(session.agent.peekSteeringQueue().some(message => session.isParentIrcSteer(message))).toBe(true);
	} finally {
		gated.release();
		await run;
	}
	await settle(session);
	// The steer left the bridge at delivery, so the hold it had there is the only one logged for it.
	expect(await heldReasons(logsDir, transcriptOf(session))).toEqual([
		{ reason: "parent-steer", location: "agent-steering", ids: ["steer-1"] },
	]);
	expectTakenByLastRequest(calls(), callRuns(), "STEER_BODY");
});

it("logs a broadcast leg from the parent as held in the bridge's queue, not as a steer", async () => {
	const { dir, logsDir } = useLogsDir();
	registerSubagent("BroadcastChild", "BroadcastParent");
	const gated = gatedFirstCall();
	const { session, calls } = await createSession(dir, { agentId: "BroadcastChild", streamFn: gated.wrap });
	const run = session.prompt("work");
	try {
		await gated.started;
		// A broadcast asks no one in particular, so even the parent's goes to the bridge's queue, where rechecks see it.
		await session.deliverIrcMessage({
			id: "broadcast-1",
			from: "BroadcastParent",
			to: "BroadcastChild",
			body: "BROADCAST_BODY",
			broadcast: true,
			ts: Date.now(),
		});
		expect(await heldReasons(logsDir, transcriptOf(session))).toEqual([
			{ reason: "streaming", location: "bridge-interrupt", ids: ["broadcast-1"] },
		]);
		expect(session.agent.peekSteeringQueue().some(message => session.isParentIrcSteer(message))).toBe(false);
	} finally {
		gated.release();
		await run;
	}
	await settle(session);
	expect(calls()).toHaveLength(2);
	expect(calls()[1]).toContain("BROADCAST_BODY");
});

it("logs a parent's steer once, though a mode exit holds it past the run it was steered into", async () => {
	const { dir, logsDir } = useLogsDir();
	registerSubagent("LateSteerChild", "LateSteerParent");
	const { session, calls, callRuns } = await createSession(dir, { agentId: "LateSteerChild" });
	const modeDone = Promise.withResolvers<void>();
	let teardown: Promise<void> | undefined;
	let delivery: Promise<"injected" | "woken"> | undefined;
	// Delivered from the run's own end, while its bracket still reads as streaming: the steer joins the steering
	// queue, and the mode exit begun here holds it after the run it was meant for has ended.
	const unsubscribe = session.agent.subscribe(event => {
		if (event.type !== "agent_end" || teardown) return;
		teardown = session.runModeExitTeardown(() => modeDone.promise);
		delivery = session.deliverIrcMessage({
			id: "late-steer-1",
			from: "LateSteerParent",
			to: "LateSteerChild",
			body: "LATE_STEER_BODY",
			ts: Date.now(),
		});
	});
	cleanups.push(unsubscribe);
	try {
		await session.prompt("OLD_TURN");
		expect(await delivery).toBe("injected");
		expect(session.agent.state.isStreaming).toBe(false);
		// The steer waits for the teardown, which no line claims: the one line says the bridge holds it no more.
		expect(await heldReasons(logsDir, transcriptOf(session))).toEqual([
			{ reason: "parent-steer", location: "agent-steering", ids: ["late-steer-1"] },
		]);
		expect(calls()).toHaveLength(1);
	} finally {
		modeDone.resolve();
		await teardown;
	}
	await settle(session);
	expect(await heldReasons(logsDir, transcriptOf(session))).toEqual([
		{ reason: "parent-steer", location: "agent-steering", ids: ["late-steer-1"] },
	]);
	expectOwnTurn(calls(), callRuns(), "LATE_STEER_BODY");
});

it("logs a message to an idle recipient as held only by its wake's turn setup, and that wake's turn takes it", async () => {
	const { dir, logsDir } = useLogsDir();
	const { session, calls } = await createSession(dir);

	expect(await session.deliverIrcMessage(peerMessage("woken-1", "WOKEN_BODY"))).toBe("woken");
	await settle(session);

	expect(calls()).toHaveLength(1);
	expect(calls()[0]).toContain("WOKEN_BODY");
	expect(await heldReasons(logsDir, transcriptOf(session))).toEqual([
		{ reason: "turn-setup", location: "wake-batch", ids: ["woken-1"] },
	]);
});

it("logs a wake whose turn setup waits on the deferred extensions, before the wait, and its turn takes it after", async () => {
	const { dir, logsDir } = useLogsDir();
	const { session, calls } = await createSession(dir);
	const loading = Promise.withResolvers<void>();
	const loaded = Promise.withResolvers<void>();
	session.setDeferredExtensionLoader(async () => {
		loading.resolve();
		await loaded.promise;
	});
	try {
		expect(await session.deliverIrcMessage(peerMessage("setup-1", "SETUP_BODY"))).toBe("woken");
		await loading.promise;
		// The wake waits in its setup: no request, no copy in the transcript, and the line says where the record is.
		expect(session.hasPendingDeferredExtensions).toBe(true);
		expect(calls()).toEqual([]);
		expect(messagesWith(session, "SETUP_BODY")).toBe(0);
		expect(await heldReasons(logsDir, transcriptOf(session))).toEqual([
			{ reason: "turn-setup", location: "wake-batch", ids: ["setup-1"] },
		]);
	} finally {
		loaded.resolve();
	}
	await settle(session);
	expect(calls()).toHaveLength(1);
	expect(calls()[0]).toContain("SETUP_BODY");
	expect(await heldReasons(logsDir, transcriptOf(session))).toEqual([
		{ reason: "turn-setup", location: "wake-batch", ids: ["setup-1"] },
	]);
});

it("logs a peer message parked under a driven run's wake hold, and wakes it once the hold is released", async () => {
	const { dir, logsDir } = useLogsDir();
	registerSubagent("HoldChild", "HoldParent");
	const { session, calls, callRuns } = await createSession(dir, { agentId: "HoldChild" });
	const release = session.holdIrcWakes();

	await session.deliverIrcMessage(peerMessage("peer-1", "PEER_BODY", "HoldChild"));
	await settle(session);

	expect(await heldReasons(logsDir, transcriptOf(session))).toEqual([
		{ reason: "wake-hold", location: "parked-wake", ids: ["peer-1"] },
	]);
	expect(calls()).toEqual([]);

	release();
	await settle(session);
	expectOwnTurn(calls(), callRuns(), "PEER_BODY");
	// The wake that takes it holds it in its own hands while it sets up its turn.
	expect(await heldSinceLastRead(logsDir, transcriptOf(session))).toEqual([
		{ reason: "turn-setup", location: "wake-batch", ids: ["peer-1"] },
	]);
});

it("logs a peer message that a driven run's last step boundary leaves for a wake turn of its own", async () => {
	const { dir, logsDir } = useLogsDir();
	registerSubagent("DrivenChild", "DrivenParent");
	const gated = gatedFirstCall();
	const { session, calls, callRuns } = await createSession(dir, { agentId: "DrivenChild", streamFn: gated.wrap });
	const release = session.holdIrcWakes();
	const run = session.prompt("work");
	try {
		await gated.started;
		await session.deliverIrcMessage(peerMessage("driven-1", "DRIVEN_BODY", "DrivenChild"));
	} finally {
		gated.release();
		await run;
	}
	await settle(session);

	// Received while the run streamed; left by its last boundary, whose result must not answer it; parked by the hold.
	expect(await heldReasons(logsDir, transcriptOf(session))).toEqual([
		{ reason: "streaming", location: "bridge-interrupt", ids: ["driven-1"] },
		{ reason: "stop-poll-kept", location: "bridge-interrupt", ids: ["driven-1"] },
		{ reason: "wake-hold", location: "parked-wake", ids: ["driven-1"] },
	]);
	expect(calls().some(body => body.includes("DRIVEN_BODY"))).toBe(false);

	release();
	await settle(session);
	expectOwnTurn(calls(), callRuns(), "DRIVEN_BODY");
	// The wake that takes it holds it in its own hands while it sets up its turn.
	expect(await heldSinceLastRead(logsDir, transcriptOf(session))).toEqual([
		{ reason: "turn-setup", location: "wake-batch", ids: ["driven-1"] },
	]);
});

it("logs a wake parked while a pooled yield contract owns the worker, which wakes once the contract clears", async () => {
	const { dir, logsDir } = useLogsDir();
	const writers = traceHoldWriters();
	const { session, calls, callRuns } = await createSession(dir, { agentId: "PoolWorker" });
	await session.setWorkPoolYieldItems([{ id: "pool#1", index: 1 }]);

	await session.deliverIrcMessage(peerMessage("pooled-1", "POOLED", "PoolWorker"));
	await settle(session);

	// The wake parks it; the drain at the wake's settle finds the same gate and adds nothing.
	expect(await heldReasons(logsDir, transcriptOf(session))).toEqual([
		{ reason: "turn-setup", location: "wake-batch", ids: ["pooled-1"] },
		{ reason: "pooled", location: "parked-wake", ids: ["pooled-1"] },
	]);
	expect(writers()).toEqual(["#runIrcWake", "#runIrcWake"]);
	expect(calls()).toEqual([]);

	await session.setWorkPoolYieldItems([]);
	await settle(session);
	expectOwnTurn(calls(), callRuns(), "POOLED");
	// The wake that takes it holds it in its own hands while it sets up its turn.
	expect(await heldSinceLastRead(logsDir, transcriptOf(session))).toEqual([
		{ reason: "turn-setup", location: "wake-batch", ids: ["pooled-1"] },
	]);
});

it("logs messages to a subagent whose assignment has not been prompted yet: its first request takes the parent's, a wake of its own the peer's", async () => {
	const { dir, logsDir } = useLogsDir();
	registerSubagent("FreshChild", "FreshParent");
	const { session, calls, runs } = await createSession(dir, { agentId: "FreshChild", awaitingAssignment: true });

	await session.deliverIrcMessage(peerMessage("early-1", "EARLY_PEER", "FreshChild"));
	await session.deliverIrcMessage({
		id: "early-2",
		from: "FreshParent",
		to: "FreshChild",
		body: "EARLY_PARENT",
		ts: 1,
	});
	await settle(session);

	expect(await heldReasons(logsDir, transcriptOf(session))).toEqual([
		{ reason: "awaiting-assignment", location: "parked-wake", ids: ["early-1"] },
		{ reason: "awaiting-assignment", location: "bridge-aside", ids: ["early-2"] },
	]);
	expect(calls()).toEqual([]);

	// The assignment's turn takes the parent's message in its first request, and the recheck at its settle gives the
	// peer's a wake of its own: the second request.
	const runsBefore = runs();
	await session.prompt("ASSIGNMENT");
	await settle(session);
	expect(runs()).toBe(runsBefore + 2);
	expect(calls()[0]).toContain("ASSIGNMENT");
	expect(calls()[0]).toContain("EARLY_PARENT");
	expect(calls()[0]).not.toContain("EARLY_PEER");
	expect(calls()[1]).toContain("EARLY_PEER");
	// The wake that takes it holds it in its own hands while it sets up its turn.
	expect(await heldSinceLastRead(logsDir, transcriptOf(session))).toEqual([
		{ reason: "turn-setup", location: "wake-batch", ids: ["early-1"] },
	]);
});

it("logs a parked wake whose hold ends while a turn streams as held by that turn, and a wake of its own takes it after", async () => {
	const { dir, logsDir } = useLogsDir();
	registerSubagent("DrainChild", "DrainParent");
	const gated = gatedFirstCall();
	const { session, calls, callRuns } = await createSession(dir, { agentId: "DrainChild", streamFn: gated.wrap });
	const release = session.holdIrcWakes();
	await session.deliverIrcMessage(peerMessage("drain-1", "DRAIN", "DrainChild"));
	const run = session.prompt("work");
	try {
		await gated.started;
		// The hold ends while a turn streams: the resume leaves the parked wake for that turn's settle.
		release();
		expect(await heldReasons(logsDir, transcriptOf(session))).toEqual([
			{ reason: "wake-hold", location: "parked-wake", ids: ["drain-1"] },
			{ reason: "streaming", location: "parked-wake", ids: ["drain-1"] },
		]);
	} finally {
		gated.release();
		await run;
	}
	await settle(session);
	expectOwnTurn(calls(), callRuns(), "DRAIN");
	expect(calls()).toHaveLength(2);
	expect(await heldReasons(logsDir, transcriptOf(session))).toEqual([
		{ reason: "wake-hold", location: "parked-wake", ids: ["drain-1"] },
		{ reason: "streaming", location: "parked-wake", ids: ["drain-1"] },
		{ reason: "turn-setup", location: "wake-batch", ids: ["drain-1"] },
	]);
});

it("logs a wake held by a mode exit's teardown, and gives it a turn once that teardown ends", async () => {
	const { dir, logsDir } = useLogsDir();
	const { session, calls, callRuns } = await createSession(dir);

	await session.runModeExitTeardown(async () => {
		await session.deliverIrcMessage(peerMessage("mode-1", "MODE_BODY"));
		expect(await heldReasons(logsDir, transcriptOf(session))).toEqual([
			{ reason: "mode-exit", location: "bridge-aside", ids: ["mode-1"] },
		]);
	});
	await settle(session);

	expectOwnTurn(calls(), callRuns(), "MODE_BODY");
	// The wake that takes it holds it in its own hands while it sets up its turn.
	expect(await heldSinceLastRead(logsDir, transcriptOf(session))).toEqual([
		{ reason: "turn-setup", location: "wake-batch", ids: ["mode-1"] },
	]);
});

it("logs a parked peer message the resume inside a mode exit leaves pending", async () => {
	const { dir, logsDir } = useLogsDir();
	registerSubagent("ModeChild", "ModeParent");
	const { session, calls, callRuns } = await createSession(dir, { agentId: "ModeChild" });
	const release = session.holdIrcWakes();
	await session.deliverIrcMessage(peerMessage("mode-2", "MODE_HELD", "ModeChild"));
	await settle(session);

	// The hold's release resumes the parked record while the teardown's suppression still holds it.
	await session.runModeExitTeardown(async () => {
		release();
	});
	await settle(session);

	expect(await heldReasons(logsDir, transcriptOf(session))).toEqual([
		{ reason: "wake-hold", location: "parked-wake", ids: ["mode-2"] },
		{ reason: "mode-exit", location: "parked-wake", ids: ["mode-2"] },
		{ reason: "turn-setup", location: "wake-batch", ids: ["mode-2"] },
	]);
	expectOwnTurn(calls(), callRuns(), "MODE_HELD");
});

it("logs a wake an ACP client's deferral keeps for that client's next turn", async () => {
	const { dir, logsDir } = useLogsDir();
	const writers = traceHoldWriters();
	const { session, calls } = await createSession(dir);
	session.setClientBridge({ capabilities: {}, deferAgentInitiatedTurns: true });

	await session.deliverIrcMessage(peerMessage("acp-1", "ACP_BODY"));
	await settle(session);

	expect(await heldReasons(logsDir, transcriptOf(session))).toEqual([
		{ reason: "turn-setup", location: "wake-batch", ids: ["acp-1"] },
		{ reason: "acp-defers-agent-turns", location: "bridge-aside", ids: ["acp-1"] },
	]);
	expect(writers()).toEqual(["#runIrcWake", "#runIrcWake"]);
	expect(calls()).toEqual([]);

	// The client's own prompt takes it.
	await session.prompt("CLIENT_TURN");
	await settle(session);
	expect(calls()[0]).toContain("ACP_BODY");
});

it("logs a parked wake an ACP client's deferral holds, in the parked queue, then as an aside once a client prompt settles", async () => {
	const { dir, logsDir } = useLogsDir();
	registerSubagent("AcpChild", "AcpParent");
	const { session, calls } = await createSession(dir, { agentId: "AcpChild" });
	session.setClientBridge({ capabilities: {}, deferAgentInitiatedTurns: true });
	const release = session.holdIrcWakes();
	await session.deliverIrcMessage(peerMessage("acp-parked-1", "ACP_PARKED", "AcpChild"));
	await settle(session);

	// The hold ends with the client deferring agent-initiated turns: the wake stays parked, where no client prompt takes
	// it, and the line says so. The recheck at the first client prompt's settle hands it a wake, which the deferral turns
	// into a queued aside; the next client prompt takes it there.
	release();
	await settle(session);
	await session.prompt("CLIENT_TURN");
	await settle(session);
	expect(calls()).toHaveLength(1);
	expect(calls()[0]).not.toContain("ACP_PARKED");
	expect(await heldReasons(logsDir, transcriptOf(session))).toEqual([
		{ reason: "wake-hold", location: "parked-wake", ids: ["acp-parked-1"] },
		{ reason: "acp-defers-agent-turns", location: "parked-wake", ids: ["acp-parked-1"] },
		{ reason: "turn-setup", location: "wake-batch", ids: ["acp-parked-1"] },
		{ reason: "acp-defers-agent-turns", location: "bridge-aside", ids: ["acp-parked-1"] },
	]);

	await session.prompt("SECOND_CLIENT_TURN");
	await settle(session);
	expect(calls()[1]).toContain("SECOND_CLIENT_TURN");
	expect(calls()[1]).toContain("ACP_PARKED");
});

it("logs a wake deferred behind a run that claimed the session while the wake waited", async () => {
	const { dir, logsDir } = useLogsDir();
	const writers = traceHoldWriters();
	const gated = gatedFirstCall();
	const { session, calls, callRuns } = await createSession(dir, { streamFn: gated.wrap });
	const yieldWait = holdWorkPoolYieldWait(session);
	let run: Promise<void> | undefined;
	try {
		await session.deliverIrcMessage(peerMessage("wake-stream-1", "WAKE_STREAM"));
		await yieldWait.reached;
		run = startRivalRun(session);
		await gated.started;

		yieldWait.release();
		await waitForHolds(logsDir, 1);
		expect(await heldReasons(logsDir, transcriptOf(session))).toEqual([
			{ reason: "turn-setup", location: "wake-batch", ids: ["wake-stream-1"] },
			{ reason: "streaming", location: "bridge-aside", ids: ["wake-stream-1"] },
		]);
	} finally {
		yieldWait.release();
		yieldWait.restore();
		gated.release();
		await run;
	}
	await settle(session);

	expect(writers()).toEqual(["#runIrcWake", "#runIrcWake"]);
	expectTakenByLastRequest(calls(), callRuns(), "WAKE_STREAM");
});

it("logs a wake held by an idle compaction, then by the submission admitted during it, whose turn takes it", async () => {
	const { dir, logsDir } = useLogsDir();
	const { session, calls } = await createSession(dir);
	const compaction = holdIdleCompaction();
	// A prompt admitted during the compaction waits at the same barrier before it starts its run.
	const cleanupSpy = spyOn(SessionMaintenance.prototype, "waitForMaintenanceCleanup").mockImplementation(async () => {
		await compaction.released;
		return undefined;
	});
	compaction.arm();
	let run: Promise<boolean> | undefined;
	try {
		await session.deliverIrcMessage(peerMessage("compact-1", "COMPACT_BODY"));
		await compaction.reached;
		expect(await heldReasons(logsDir, transcriptOf(session))).toEqual([
			{ reason: "context-replacement", location: "wake-batch", ids: ["compact-1"] },
		]);

		run = session.prompt("work");
		await until(() => session.hasAdmittedSubmission);
		expect(calls()).toEqual([]);
		compaction.release();
		await waitForHolds(logsDir, 2);
		expect(await heldReasons(logsDir, transcriptOf(session))).toEqual([
			{ reason: "context-replacement", location: "wake-batch", ids: ["compact-1"] },
			{ reason: "admitted-submission", location: "bridge-aside", ids: ["compact-1"] },
		]);
	} finally {
		compaction.release();
		compaction.restore();
		cleanupSpy.mockRestore();
		await run;
	}
	await settle(session);

	// The submission's own turn takes the message: its first request carries it.
	expect(calls()[0]).toContain("COMPACT_BODY");
});

it("logs a wake that lost the prompt race to a run its turn observer started", async () => {
	const { dir, logsDir } = useLogsDir();
	const writers = traceHoldWriters();
	const gated = gatedFirstCall();
	const { session, calls, runs } = await createSession(dir, { streamFn: gated.wrap });
	let run: Promise<void> | undefined;
	// The observer runs between the wake's last check and its dispatch: a run it starts wins the agent.
	session.setIrcWakeTurnObserver(() => {
		run = startRivalRun(session);
		return undefined;
	});
	try {
		await session.deliverIrcMessage(peerMessage("busy-1", "BUSY_BODY"));
		await gated.started;
		session.setIrcWakeTurnObserver(undefined);
		await waitForHolds(logsDir, 1);
		expect(await heldReasons(logsDir, transcriptOf(session))).toEqual([
			{ reason: "turn-setup", location: "wake-batch", ids: ["busy-1"] },
			{ reason: "streaming", location: "bridge-aside", ids: ["busy-1"] },
		]);
	} finally {
		session.setIrcWakeTurnObserver(undefined);
		gated.release();
		await run;
	}
	await settle(session);

	expect(writers()).toEqual(["#runIrcWake", "#runIrcWake"]);
	// The run that won takes it at its next boundary: its own second call, with no turn of its own.
	expect(runs()).toBe(1);
	expect(calls()[0]).toContain("RIVAL_RUN");
	expect(calls()[0]).not.toContain("BUSY_BODY");
	expect(calls()[1]).toContain("BUSY_BODY");
});

it("logs a wake that lost the prompt race to a pooled run as parked, then each gate a recheck reads, and wakes it after the contract clears", async () => {
	const { dir, logsDir } = useLogsDir();
	const writers = traceHoldWriters();
	const gated = gatedFirstCall();
	const { session, calls, callRuns } = await createSession(dir, { agentId: "RacePoolWorker", streamFn: gated.wrap });
	let run: Promise<void> | undefined;
	session.setIrcWakeTurnObserver(() => {
		void session.setWorkPoolYieldItems([{ id: "pool#1", index: 1 }]);
		run = startRivalRun(session);
		return undefined;
	});
	try {
		await session.deliverIrcMessage(peerMessage("race-pool-1", "RACE_POOL", "RacePoolWorker"));
		await gated.started;
		session.setIrcWakeTurnObserver(undefined);
		await waitForHolds(logsDir, 1);
	} finally {
		session.setIrcWakeTurnObserver(undefined);
		gated.release();
		await run;
	}
	await settle(session);

	// The lost race parks it for the contract. The drain at the wake's settle finds the rival's run streaming; the one at
	// the rival's settle finds the contract. The record stays parked throughout.
	expect(await heldReasons(logsDir, transcriptOf(session))).toEqual([
		{ reason: "turn-setup", location: "wake-batch", ids: ["race-pool-1"] },
		{ reason: "pooled", location: "parked-wake", ids: ["race-pool-1"] },
		{ reason: "streaming", location: "parked-wake", ids: ["race-pool-1"] },
		{ reason: "pooled", location: "parked-wake", ids: ["race-pool-1"] },
	]);
	expect(writers()).toEqual(["#runIrcWake", "#runIrcWake", "#resumeStrandedIrcAsides", "#resumeStrandedIrcAsides"]);
	expect(calls().some(body => body.includes("RACE_POOL"))).toBe(false);

	await session.setWorkPoolYieldItems([]);
	await settle(session);
	expectOwnTurn(calls(), callRuns(), "RACE_POOL");
	// The wake that takes it holds it in its own hands while it sets up its turn.
	expect(await heldSinceLastRead(logsDir, transcriptOf(session))).toEqual([
		{ reason: "turn-setup", location: "wake-batch", ids: ["race-pool-1"] },
	]);
});

it("logs a wake whose records go back to a session transition that has disconnected the agent, which discards them", async () => {
	const { dir, logsDir } = useLogsDir();
	const { session, calls } = await createSession(dir);
	// The records belong to the session the transition replaces, so their holds name it.
	const outgoing = transcriptOf(session);
	const yieldWait = holdWorkPoolYieldWait(session);
	const transition = holdSessionTransition(session);
	try {
		await session.deliverIrcMessage(peerMessage("trans-1", "TRANS_BODY"));
		await yieldWait.reached;
		const started = session.newSession();
		await transition.reached;

		// The wake leaves its wait while the transition has disconnected the agent and not yet bumped
		// the generation, so it hands the records back to the transition instead of prompting them.
		// The transition is released at once: its generation bump discards the records. The hold line must already be
		// written, or the message leaves no trace at all.
		yieldWait.release();
		transition.release();
		expect(await started).toBe(true);
	} finally {
		yieldWait.release();
		yieldWait.restore();
		transition.release();
		transition.restore();
	}
	await settle(session);

	expect(await heldReasons(logsDir, outgoing)).toEqual([
		{ reason: "turn-setup", location: "wake-batch", ids: ["trans-1"] },
		{ reason: "agent-disconnected", location: "bridge-aside", ids: ["trans-1"] },
		{ discarded: "transcript-replaced", ids: ["trans-1"] },
	]);
	expect(calls()).toEqual([]);
	expect(JSON.stringify(session.agent.state.messages)).not.toContain("TRANS_BODY");
});

it("names the transcript a message was delivered to, after a new session has re-keyed the recipient", async () => {
	const { dir, logsDir } = useLogsDir();
	const { session } = await createSession(dir);
	const outgoing = transcriptOf(session);
	const yieldWait = holdWorkPoolYieldWait(session);
	// The new session's transcript is installed, but the generation is not bumped yet.
	const reached = Promise.withResolvers<void>();
	const resume = Promise.withResolvers<void>();
	const resetSpy = spyOn(PrewalkCoordinator.prototype, "resetForNewSession").mockImplementationOnce(async () => {
		reached.resolve();
		await resume.promise;
	});
	try {
		await session.deliverIrcMessage(peerMessage("rekeyed-1", "REKEYED_BODY"));
		await yieldWait.reached;
		const started = session.newSession();
		await reached.promise;
		expect(transcriptOf(session)).not.toBe(outgoing);

		yieldWait.release();
		await waitForHolds(logsDir, 1);
		resume.resolve();
		expect(await started).toBe(true);
	} finally {
		yieldWait.release();
		yieldWait.restore();
		resume.resolve();
		resetSpy.mockRestore();
	}
	await settle(session);

	expect(await heldReasons(logsDir, outgoing)).toEqual([
		{ reason: "turn-setup", location: "wake-batch", ids: ["rekeyed-1"] },
		{ reason: "agent-disconnected", location: "bridge-aside", ids: ["rekeyed-1"] },
		{ discarded: "transcript-replaced", ids: ["rekeyed-1"] },
	]);
});

it("logs each message a transition holds with the agent disconnected under the transcript it was delivered to, either side of the re-key", async () => {
	const { dir, logsDir } = useLogsDir();
	registerSubagent("MixedChild", "MixedParent");
	const { session } = await createSession(dir, { agentId: "MixedChild" });
	const outgoing = transcriptOf(session);
	const release = session.holdIrcWakes();
	// The transition installs the new transcript, then waits before it bumps the generation.
	const reached = Promise.withResolvers<void>();
	const resume = Promise.withResolvers<void>();
	const resetSpy = spyOn(PrewalkCoordinator.prototype, "resetForNewSession").mockImplementationOnce(async () => {
		reached.resolve();
		await resume.promise;
	});
	try {
		await session.deliverIrcMessage(peerMessage("mixed-old", "MIXED_OLD", "MixedChild"));
		const started = session.newSession();
		await reached.promise;
		const incoming = transcriptOf(session);
		expect(incoming).not.toBe(outgoing);
		await session.deliverIrcMessage(peerMessage("mixed-new", "MIXED_NEW", "MixedChild"));
		await waitForHolds(logsDir, 4);

		// Both are parked; releasing the hold leaves them to the transition. Each line names the transcript its message
		// was sent to: naming the session's transcript at the time of the line would put the old one under the new.
		release();
		await waitForHolds(logsDir, 5);
		// The transition's abort held the old one before the new one came.
		const held = await heldRecords(logsDir);
		expect(held.map(({ sessionId, reason, ids, records }) => ({ sessionId, reason, ids, records }))).toEqual([
			{ sessionId: outgoing, reason: "wake-hold", ids: ["mixed-old"], records: 1 },
			{ sessionId: outgoing, reason: "abort-in-progress", ids: ["mixed-old"], records: 1 },
			{ sessionId: outgoing, reason: "agent-disconnected", ids: ["mixed-old"], records: 1 },
			{ sessionId: incoming, reason: "wake-hold", ids: ["mixed-new"], records: 1 },
			{ sessionId: incoming, reason: "agent-disconnected", ids: ["mixed-new"], records: 1 },
		]);
		resume.resolve();
		expect(await started).toBe(true);
	} finally {
		release();
		resume.resolve();
		resetSpy.mockRestore();
	}
	await settle(session);
	// The transition commits and discards each message under the transcript it was sent to.
	const read = lastRead.get(logsDir) ?? 0;
	const discards = (await heldRecords(logsDir)).slice(read);
	expect(discards.map(({ message, sessionId, reason, ids }) => ({ message, sessionId, reason, ids }))).toEqual([
		{ message: DISCARDED, sessionId: outgoing, reason: "transcript-replaced", ids: ["mixed-old"] },
		{ message: DISCARDED, sessionId: transcriptOf(session), reason: "transcript-replaced", ids: ["mixed-new"] },
	]);
});

it("logs a parked wake held again by a pool contract installed while it woke", async () => {
	const { dir, logsDir } = useLogsDir();
	const writers = traceHoldWriters();
	const { session, calls, callRuns } = await createSession(dir, { agentId: "RepoolWorker" });
	await session.setWorkPoolYieldItems([{ id: "pool#1", index: 1 }]);
	await session.deliverIrcMessage(peerMessage("repool-1", "REPOOL", "RepoolWorker"));
	await settle(session);
	expect(await heldReasons(logsDir, transcriptOf(session))).toEqual([
		{ reason: "turn-setup", location: "wake-batch", ids: ["repool-1"] },
		{ reason: "pooled", location: "parked-wake", ids: ["repool-1"] },
	]);

	// The first contract clears, so the record leaves its queue for a wake; a second contract is installed before
	// that wake's checks run. The hold that parks it again is a new one: a reader must see when this wait began.
	const yieldWait = holdWorkPoolYieldWait(session);
	try {
		void session.setWorkPoolYieldItems([]);
		await yieldWait.reached;
		await session.setWorkPoolYieldItems([{ id: "pool#2", index: 2 }]);
		yieldWait.release();
		await waitForHolds(logsDir, 2);
	} finally {
		yieldWait.release();
		yieldWait.restore();
	}
	await settle(session);

	expect(await heldReasons(logsDir, transcriptOf(session))).toEqual([
		{ reason: "turn-setup", location: "wake-batch", ids: ["repool-1"] },
		{ reason: "pooled", location: "parked-wake", ids: ["repool-1"] },
		{ reason: "turn-setup", location: "wake-batch", ids: ["repool-1"] },
		{ reason: "pooled", location: "parked-wake", ids: ["repool-1"] },
	]);
	expect(writers()).toEqual(["#runIrcWake", "#runIrcWake", "#runIrcWake", "#runIrcWake"]);
	expect(calls()).toEqual([]);

	await session.setWorkPoolYieldItems([]);
	await settle(session);
	expectOwnTurn(calls(), callRuns(), "REPOOL");
	// The wake that takes it holds it in its own hands while it sets up its turn.
	expect(await heldSinceLastRead(logsDir, transcriptOf(session))).toEqual([
		{ reason: "turn-setup", location: "wake-batch", ids: ["repool-1"] },
	]);
});

it("logs a parked wake whose pool contract clears during a turn as held by that turn, whose settle wakes it", async () => {
	const { dir, logsDir } = useLogsDir();
	const writers = traceHoldWriters();
	const gated = gatedFirstCall();
	const { session, calls, callRuns, runs } = await createSession(dir, {
		agentId: "TurnPoolWorker",
		streamFn: gated.wrap,
	});
	await session.setWorkPoolYieldItems([{ id: "pool#1", index: 1 }]);
	await session.deliverIrcMessage(peerMessage("turn-pool-1", "TURN_POOL", "TurnPoolWorker"));
	await settle(session);
	const runsBefore = runs();
	const run = session.prompt("work");
	try {
		await gated.started;
		// No step boundary takes a parked wake: with the contract gone, the turn's settle is what can.
		await session.setWorkPoolYieldItems([]);
	} finally {
		gated.release();
		await run;
	}
	await settle(session);

	expect(await heldReasons(logsDir, transcriptOf(session))).toEqual([
		{ reason: "turn-setup", location: "wake-batch", ids: ["turn-pool-1"] },
		{ reason: "pooled", location: "parked-wake", ids: ["turn-pool-1"] },
		{ reason: "streaming", location: "parked-wake", ids: ["turn-pool-1"] },
		{ reason: "turn-setup", location: "wake-batch", ids: ["turn-pool-1"] },
	]);
	expect(writers()).toEqual(["#runIrcWake", "#runIrcWake", "#resumeStrandedIrcAsides", "#runIrcWake"]);
	// The prompt's turn, then the wake's own turn: the message is in the second request and not the first.
	expect(runs()).toBe(runsBefore + 2);
	expect(calls()).toHaveLength(2);
	expectOwnTurn(calls(), callRuns(), "TURN_POOL");
});

it("logs a parked wake whose pool contract clears during a turn as held by that turn, then parked again by the wake hold still on it", async () => {
	const { dir, logsDir } = useLogsDir();
	registerSubagent("HoldPoolWorker", "HoldPoolParent");
	const writers = traceHoldWriters();
	const gated = gatedFirstCall();
	const { session, calls, callRuns } = await createSession(dir, { agentId: "HoldPoolWorker", streamFn: gated.wrap });
	await session.setWorkPoolYieldItems([{ id: "pool#1", index: 1 }]);
	await session.deliverIrcMessage(peerMessage("hold-pool-1", "HOLD_POOL", "HoldPoolWorker"));
	await settle(session);
	const release = session.holdIrcWakes();
	const run = session.prompt("work");
	try {
		await gated.started;
		await session.setWorkPoolYieldItems([]);
	} finally {
		gated.release();
		await run;
	}
	await settle(session);

	// The contract's clear rechecks it while the turn runs. The turn's settle takes it out for a wake, which the wake hold
	// parks again: a new hold.
	expect(await heldReasons(logsDir, transcriptOf(session))).toEqual([
		{ reason: "turn-setup", location: "wake-batch", ids: ["hold-pool-1"] },
		{ reason: "pooled", location: "parked-wake", ids: ["hold-pool-1"] },
		{ reason: "streaming", location: "parked-wake", ids: ["hold-pool-1"] },
		{ reason: "wake-hold", location: "parked-wake", ids: ["hold-pool-1"] },
	]);
	expect(writers()).toEqual(["#runIrcWake", "#runIrcWake", "#resumeStrandedIrcAsides", "#runIrcWake"]);
	expect(calls().some(body => body.includes("HOLD_POOL"))).toBe(false);

	release();
	await settle(session);
	expectOwnTurn(calls(), callRuns(), "HOLD_POOL");
	// The wake that takes it holds it in its own hands while it sets up its turn.
	expect(await heldSinceLastRead(logsDir, transcriptOf(session))).toEqual([
		{ reason: "turn-setup", location: "wake-batch", ids: ["hold-pool-1"] },
	]);
});

it("logs a wake a compaction held, then the session transition it waits out once that compaction ends", async () => {
	const { dir, logsDir } = useLogsDir();
	const { session, calls } = await createSession(dir);
	const outgoing = transcriptOf(session);
	const compaction = holdIdleCompaction();
	const transition = holdSessionTransition(session);
	try {
		compaction.arm();
		await session.deliverIrcMessage(peerMessage("after-compaction-1", "AFTER_COMPACTION"));
		await compaction.reached;
		const started = session.newSession();
		await transition.reached;

		// The compaction ends while the transition applies: the wake now waits for the transition, and says so.
		compaction.release();
		await waitForHolds(logsDir, 2);
		transition.release();
		expect(await started).toBe(true);
	} finally {
		compaction.release();
		compaction.restore();
		transition.release();
		transition.restore();
	}
	await settle(session);

	expect(await heldReasons(logsDir, outgoing)).toEqual([
		{ reason: "context-replacement", location: "wake-batch", ids: ["after-compaction-1"] },
		{ reason: "session-transition", location: "wake-batch", ids: ["after-compaction-1"] },
		{ discarded: "transcript-replaced", ids: ["after-compaction-1"] },
	]);
	expect(calls()).toEqual([]);
});

it("logs a parked peer message the resume leaves to a session transition that has disconnected the agent", async () => {
	const { dir, logsDir } = useLogsDir();
	registerSubagent("MovingChild", "MovingParent");
	const { session } = await createSession(dir, { agentId: "MovingChild" });
	const outgoing = transcriptOf(session);
	const release = session.holdIrcWakes();
	await session.deliverIrcMessage(peerMessage("moving-1", "MOVING_BODY", "MovingChild"));
	await settle(session);
	const transition = holdSessionTransition(session);
	try {
		const started = session.newSession();
		await transition.reached;
		// The hold ends while the transition has disconnected the agent: the resume leaves the record to it.
		release();
		transition.release();
		expect(await started).toBe(true);
	} finally {
		transition.release();
		transition.restore();
	}
	await settle(session);

	expect(await heldReasons(logsDir, outgoing)).toEqual([
		{ reason: "wake-hold", location: "parked-wake", ids: ["moving-1"] },
		{ reason: "abort-in-progress", location: "parked-wake", ids: ["moving-1"] },
		{ reason: "agent-disconnected", location: "parked-wake", ids: ["moving-1"] },
		{ discarded: "transcript-replaced", ids: ["moving-1"] },
	]);
});

it("delivers a message whose envelope reads its own id twice differently, and logs the id it was given", async () => {
	const { dir, logsDir } = useLogsDir();
	const gated = gatedFirstCall();
	const { session, calls, callRuns } = await createSession(dir, { streamFn: gated.wrap });
	const run = session.prompt("work");
	// A sender's envelope is read once, when the record is built: a second read could answer differently, or throw,
	// after the record is queued, and the delivery is the sender's answer.
	let reads = 0;
	const envelope = {
		get id(): string {
			if (reads++ === 0) return "twice-1";
			throw new Error("envelope read again");
		},
		from: "Peer",
		to: "main",
		body: "TWICE_BODY",
		ts: Date.now(),
	};
	try {
		await gated.started;
		expect(await session.deliverIrcMessage(envelope)).toBe("injected");
		expect(await heldReasons(logsDir, transcriptOf(session))).toEqual([
			{ reason: "streaming", location: "bridge-interrupt", ids: ["twice-1"] },
		]);
	} finally {
		gated.release();
		await run;
	}
	await settle(session);
	expectTakenByLastRequest(calls(), callRuns(), "TWICE_BODY");
});

it("logs a peer message left to a session transition that aborted the turn it was queued for, and its discard, not an extension aside's", async () => {
	const { dir, logsDir } = useLogsDir();
	const { session, calls } = await createSession(dir);
	const outgoing = transcriptOf(session);
	const gated = gatedFirstCall();
	session.agent.streamFn = gated.wrap(session.agent.streamFn);
	const run = session.prompt("work").catch(() => {});
	const transition = holdSessionTransition(session);
	try {
		await gated.started;
		await session.deliverIrcMessage(peerMessage("aborted-1", "ABORTED_BODY"));
		// An extension's own aside under the IRC custom type, queued beside it: the transition discards it too, and no
		// line names it.
		await session.sendCustomMessage(
			{
				customType: "irc:incoming",
				content: "EXTENSION_ASIDE",
				display: true,
				details: { id: "extension-aside", from: "Peer", message: "EXTENSION_ASIDE" },
			},
			{ deliverAs: "aside" },
		);
		expect(await heldReasons(logsDir, outgoing)).toEqual([
			{ reason: "streaming", location: "bridge-interrupt", ids: ["aborted-1"] },
		]);

		// The transition aborts the run it was queued for, and owns the record from then on: the drain that follows
		// that abort has no turn to hand it to, and no boundary of the aborted turn will come.
		const started = session.newSession();
		gated.release();
		await transition.reached;
		await waitForHolds(logsDir, 2);
		transition.release();
		expect(await started).toBe(true);
	} finally {
		gated.release();
		transition.release();
		transition.restore();
		await run;
	}
	await settle(session);

	expect(await heldReasons(logsDir, outgoing)).toEqual([
		{ reason: "streaming", location: "bridge-interrupt", ids: ["aborted-1"] },
		{ reason: "abort-in-progress", location: "bridge-interrupt", ids: ["aborted-1"] },
		{ reason: "agent-disconnected", location: "bridge-interrupt", ids: ["aborted-1"] },
		{ discarded: "transcript-replaced", ids: ["aborted-1"] },
	]);
	expect(calls().some(body => body.includes("ABORTED_BODY"))).toBe(false);
	expect(calls().some(body => body.includes("EXTENSION_ASIDE"))).toBe(false);
});

it("logs the gate a wake-hold release reads for a peer the stop poll kept, which then gets a wake of its own", async () => {
	const { dir, logsDir } = useLogsDir();
	registerSubagent("ReleasedChild", "ReleasedParent");
	const writers = traceHoldWriters();
	const gated = gatedFirstCall();
	const { session, calls, runs } = await createSession(dir, { agentId: "ReleasedChild", streamFn: gated.wrap });
	const release = session.holdIrcWakes();
	// The hold ends right after the run's last stop poll, before the run settles: the recheck that release makes finds
	// the run still in flight.
	const unsubscribe = session.agent.subscribe(event => {
		if (event.type === "agent_end") release();
	});
	cleanups.push(unsubscribe);
	const runsBefore = runs();
	const run = session.prompt("work");
	try {
		await gated.started;
		await session.deliverIrcMessage(peerMessage("released-1", "RELEASED_BODY", "ReleasedChild"));
	} finally {
		gated.release();
		await run;
	}
	await settle(session);

	// The release's recheck finds the run in flight and says so; the settle gives the message a wake of its own.
	expect(await heldReasons(logsDir, transcriptOf(session))).toEqual([
		{ reason: "streaming", location: "bridge-interrupt", ids: ["released-1"] },
		{ reason: "stop-poll-kept", location: "bridge-interrupt", ids: ["released-1"] },
		{ reason: "streaming", location: "bridge-interrupt", ids: ["released-1"] },
		{ reason: "turn-setup", location: "wake-batch", ids: ["released-1"] },
	]);
	expect(writers()).toEqual(["deliver", "drainPending", "#resumeStrandedIrcAsides", "#runIrcWake"]);
	expect(runs()).toBe(runsBefore + 2);
	expect(calls()[0]).not.toContain("RELEASED_BODY");
	expect(calls()[1]).toContain("RELEASED_BODY");
});

it("logs a peer message held by a queued follow-up, whose resume turn it then follows", async () => {
	const { dir, logsDir } = useLogsDir();
	registerSubagent("FollowChild", "FollowParent");
	const { session, calls, runs } = await createSession(dir, { agentId: "FollowChild" });
	// A turn first, so the tail is an assistant message a follow-up-only resume may continue from.
	await session.prompt("work");
	await settle(session);
	const release = session.holdIrcWakes();
	await session.deliverIrcMessage(peerMessage("follow-1", "FOLLOW_BODY", "FollowChild"));
	await settle(session);
	session.agent.followUp({ role: "user", content: "FOLLOW_UP_TEXT", timestamp: Date.now() });

	release();
	await settle(session);

	expect(await heldReasons(logsDir, transcriptOf(session))).toEqual([
		{ reason: "wake-hold", location: "parked-wake", ids: ["follow-1"] },
		{ reason: "follow-up", location: "parked-wake", ids: ["follow-1"] },
	]);
	expect(calls().some(body => body.includes("FOLLOW_BODY"))).toBe(false);
	// The follow-up's resume turn goes first. The message is a parked wake, which no turn takes as an aside: the
	// recheck at that turn's settle gives it a turn of its own.
	const runsBefore = runs();
	const before = calls().length;
	await session.resume();
	await settle(session);
	expect(runs()).toBe(runsBefore + 2);
	const taken = calls().slice(before);
	const followUp = taken.findIndex(body => body.includes("FOLLOW_UP_TEXT"));
	expect(followUp).toBeGreaterThanOrEqual(0);
	expect(taken.findIndex(body => body.includes("FOLLOW_BODY"))).toBeGreaterThan(followUp);
	// The wake that takes it holds it in its own hands while it sets up its turn.
	expect(await heldSinceLastRead(logsDir, transcriptOf(session))).toEqual([
		{ reason: "turn-setup", location: "wake-batch", ids: ["follow-1"] },
	]);
});

it("logs a parked peer message the resume leaves pending because the last run ended on a route stop", async () => {
	const { dir, logsDir } = useLogsDir();
	registerSubagent("StoppedChild", "StoppedParent");
	const { session, calls, callRuns, runs } = await createSession(dir, { agentId: "StoppedChild" });
	// The loop logs the stop with the router's text, which names the route this case made cool.
	expectLine(logsDir, "Agent loop stopped before the model call", {
		reason:
			/^Every model this turn can use is cooling; the soonest, mock\/mock-model \(429\), cools until \d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\.\d{3}Z, past retry\.maxDelayMs \(\d+ms\), so the turn ends without a request\.$/,
	});
	// Every route is cooling past the wait bound, so the run's route hook ends it before any request.
	const chooseSpy = spyOn(ModelRouter.prototype, "choose").mockImplementation(async () => ({
		kind: "blocked",
		cooling: { route: "mock/mock-model", untilMs: Date.now() + 3_600_000, cause: "429" },
	}));
	try {
		await session.prompt("work");
		await settle(session);
		expect(session.lastRouteStop?.code).toBe("model_cooldown");

		const release = session.holdIrcWakes();
		await session.deliverIrcMessage(peerMessage("stopped-1", "STOPPED_BODY", "StoppedChild"));
		await settle(session);
		// A wake now would end on the same stop, so the resume at the hold's release leaves the record pending.
		release();
		await settle(session);
	} finally {
		chooseSpy.mockRestore();
	}

	expect(await heldReasons(logsDir, transcriptOf(session))).toEqual([
		{ reason: "wake-hold", location: "parked-wake", ids: ["stopped-1"] },
		{ reason: "route-stopped", location: "parked-wake", ids: ["stopped-1"] },
	]);
	expect(calls()).toEqual([]);

	// The next prompt goes first; the recheck at its turn's settle gives the parked wake a turn of its own.
	const runsBefore = runs();
	await session.prompt("next");
	await settle(session);
	expect(runs()).toBe(runsBefore + 2);
	expect(calls()).toHaveLength(2);
	expect(calls()[0]).toContain("next");
	expectOwnTurn(calls(), callRuns(), "STOPPED_BODY");
	// The wake that takes it holds it in its own hands while it sets up its turn.
	expect(await heldSinceLastRead(logsDir, transcriptOf(session))).toEqual([
		{ reason: "turn-setup", location: "wake-batch", ids: ["stopped-1"] },
	]);
});

it("logs a batch holding messages delivered to two transcripts as one record per transcript, and no record no delivery made", async () => {
	const { logsDir } = useLogsDir();
	// A bridge whose session is re-keyed between two deliveries, as a /new re-keys it before its generation bump.
	let transcript = BARE_BEFORE;
	const host = {
		agent: { steer: () => {} },
		sessionManager: { getSessionId: () => transcript },
		isDisposed: () => false,
		isStreaming: () => true,
		planModeEnabled: () => false,
		emitSessionEvent: async () => {},
		wakeForIrc: () => {},
	} as unknown as IrcBridgeHost;
	const bridge = new IrcBridge(host);
	await bridge.deliver(peerMessage("batch-before", "BATCH_BEFORE"));
	transcript = BARE_AFTER;
	await bridge.deliver(peerMessage("batch-after", "BATCH_AFTER"));
	// An extension's own send queued beside them, under the IRC custom type and with an id of its own: the bridge did
	// not make it, so neither its type nor its details make it an IRC record.
	bridge.queueAside([
		{
			role: "custom",
			customType: "irc:incoming",
			content: "EXT",
			display: true,
			details: { id: "ext-1", from: "Peer", message: "EXT" },
			timestamp: 1,
		},
	]);

	bridge.logHold("session-transition", bridge.pendingRecords());

	const held = await heldRecords(logsDir);
	expect(held.map(({ sessionId, reason, ids, records }) => ({ sessionId, reason, ids, records }))).toEqual([
		{ sessionId: BARE_BEFORE, reason: "streaming", ids: ["batch-before"], records: 1 },
		{ sessionId: BARE_AFTER, reason: "streaming", ids: ["batch-after"], records: 1 },
		{ sessionId: BARE_BEFORE, reason: "session-transition", ids: ["batch-before"], records: 1 },
		{ sessionId: BARE_AFTER, reason: "session-transition", ids: ["batch-after"], records: 1 },
	]);
});

it("logs a wake's records handed back to a session transition when it hands them back, while another wake is still in flight", async () => {
	const { dir, logsDir } = useLogsDir();
	const writers = traceHoldWriters();
	const { session, calls } = await createSession(dir);
	const outgoing = transcriptOf(session);
	// Each of the first two wakes waits in its own yield wait, so one can leave it while the other stays.
	const waits = [Promise.withResolvers<void>(), Promise.withResolvers<void>()];
	const reached = [Promise.withResolvers<void>(), Promise.withResolvers<void>()];
	let wakes = 0;
	const spy = spyOn(session, "whenWorkPoolYieldSettled").mockImplementation(() => {
		const wake = wakes++;
		if (wake > 1) return Promise.resolve();
		reached[wake]!.resolve();
		return waits[wake]!.promise;
	});
	cleanups.push(() => spy.mockRestore());
	const transition = holdSessionTransition(session);
	try {
		await session.deliverIrcMessage(peerMessage("first-1", "FIRST_BODY"));
		await reached[0]!.promise;
		const started = session.newSession();
		await transition.reached;
		await session.deliverIrcMessage(peerMessage("second-1", "SECOND_BODY"));
		await reached[1]!.promise;

		// The first wake hands its records back while the second still holds a bracket open, so no drain follows: the
		// line must come from the hand-back, or none comes before the transition discards them.
		waits[0]!.resolve();
		await waitForHolds(logsDir, 1);
		expect(await heldReasons(logsDir, outgoing)).toEqual([
			{ reason: "turn-setup", location: "wake-batch", ids: ["first-1"] },
			{ reason: "agent-disconnected", location: "bridge-aside", ids: ["first-1"] },
		]);

		waits[1]!.resolve();
		await waitForHolds(logsDir, 2);
		transition.release();
		expect(await started).toBe(true);
	} finally {
		for (const wait of waits) wait.resolve();
		transition.release();
		transition.restore();
	}
	await settle(session);

	expect(await heldReasons(logsDir, outgoing)).toEqual([
		{ reason: "turn-setup", location: "wake-batch", ids: ["first-1"] },
		{ reason: "agent-disconnected", location: "bridge-aside", ids: ["first-1"] },
		{ reason: "turn-setup", location: "wake-batch", ids: ["second-1"] },
		{ reason: "agent-disconnected", location: "bridge-aside", ids: ["second-1"] },
		{ discarded: "transcript-replaced", ids: ["first-1", "second-1"] },
	]);
	expect(writers()).toEqual(["#runIrcWake", "#handBackWakeRecords", "#runIrcWake", "#handBackWakeRecords"]);
	expect(calls()).toEqual([]);
});

it("logs each gate a peer the stop poll kept meets in the run's tail: a mode exit, then the run still in flight", async () => {
	const { dir, logsDir } = useLogsDir();
	registerSubagent("TailChild", "TailParent");
	const writers = traceHoldWriters();
	const gated = gatedFirstCall();
	const { session, calls, runs } = await createSession(dir, { agentId: "TailChild", streamFn: gated.wrap });
	const release = session.holdIrcWakes();
	// After the run's last stop poll, before it settles: a mode exit whose teardown releases the wake hold.
	let teardown: Promise<void> | undefined;
	const unsubscribe = session.agent.subscribe(event => {
		if (event.type === "agent_end" && !teardown) {
			teardown = session.runModeExitTeardown(async () => {
				release();
			});
		}
	});
	cleanups.push(unsubscribe);
	const runsBefore = runs();
	const run = session.prompt("work");
	try {
		await gated.started;
		await session.deliverIrcMessage(peerMessage("tail-1", "TAIL_BODY", "TailChild"));
	} finally {
		gated.release();
		await run;
	}
	await teardown;
	await settle(session);

	// The teardown's end finds the run still in flight; the settle gives the message a wake of its own.
	expect(await heldReasons(logsDir, transcriptOf(session))).toEqual([
		{ reason: "streaming", location: "bridge-interrupt", ids: ["tail-1"] },
		{ reason: "stop-poll-kept", location: "bridge-interrupt", ids: ["tail-1"] },
		{ reason: "mode-exit", location: "bridge-interrupt", ids: ["tail-1"] },
		{ reason: "streaming", location: "bridge-interrupt", ids: ["tail-1"] },
		{ reason: "turn-setup", location: "wake-batch", ids: ["tail-1"] },
	]);
	expect(writers()).toEqual([
		"deliver",
		"drainPending",
		"#resumeStrandedIrcAsides",
		"#resumeStrandedIrcAsides",
		"#runIrcWake",
	]);
	expect(runs()).toBe(runsBefore + 2);
	expect(calls()[0]).not.toContain("TAIL_BODY");
	expect(calls()[1]).toContain("TAIL_BODY");
});

it("logs a peer message an earlier run's stop poll kept as held by the running turn, whose boundary takes it", async () => {
	const { dir, logsDir } = useLogsDir();
	registerSubagent("EarlierChild", "EarlierParent");
	const writers = traceHoldWriters();
	const gated = gatedFirstCall();
	const { session, calls, runs } = await createSession(dir, { agentId: "EarlierChild", streamFn: gated.wrap });
	const release = session.holdIrcWakes();
	// A mode exit begun after the first run's stop poll keeps the message queued past that run's settle.
	const teardownDone = Promise.withResolvers<void>();
	let teardown: Promise<void> | undefined;
	const unsubscribe = session.agent.subscribe(event => {
		if (event.type === "agent_end" && !teardown) teardown = session.runModeExitTeardown(() => teardownDone.promise);
	});
	cleanups.push(unsubscribe);
	const run = session.prompt("work");
	try {
		await gated.started;
		await session.deliverIrcMessage(peerMessage("earlier-1", "EARLIER_BODY", "EarlierChild"));
	} finally {
		gated.release();
		await run;
	}
	await settle(session);

	// A run that no prompt setup folded it into, as a recovery continuation starts one. The teardown ends while it
	// streams: that run's poll did not keep the message, so its boundary takes it.
	const rivalGate = gatedFirstCall();
	session.agent.streamFn = rivalGate.wrap(session.agent.streamFn);
	const runsBefore = runs();
	const callsBefore = calls().length;
	const rival = startRivalRun(session);
	try {
		await rivalGate.started;
		teardownDone.resolve();
		await teardown;
		release();
	} finally {
		teardownDone.resolve();
		rivalGate.release();
		await rival;
	}
	await settle(session);

	expect(await heldReasons(logsDir, transcriptOf(session))).toEqual([
		{ reason: "streaming", location: "bridge-interrupt", ids: ["earlier-1"] },
		{ reason: "stop-poll-kept", location: "bridge-interrupt", ids: ["earlier-1"] },
		{ reason: "mode-exit", location: "bridge-interrupt", ids: ["earlier-1"] },
		{ reason: "streaming", location: "bridge-interrupt", ids: ["earlier-1"] },
	]);
	expect(writers()).toEqual(["deliver", "drainPending", "#resumeStrandedIrcAsides", "#resumeStrandedIrcAsides"]);
	// One run: its first request comes before the boundary, and the request after its stop poll carries the message.
	expect(runs()).toBe(runsBefore + 1);
	const rivalCalls = calls().slice(callsBefore);
	expect(rivalCalls).toHaveLength(2);
	expect(rivalCalls[0]).toContain("RIVAL_RUN");
	expect(rivalCalls[0]).not.toContain("EARLIER_BODY");
	expect(rivalCalls[1]).toContain("EARLIER_BODY");
});

it("logs a message an ACP client's deferral keeps as held by that deferral again, once a mode exit that held it ends", async () => {
	const { dir, logsDir } = useLogsDir();
	const writers = traceHoldWriters();
	const { session, calls } = await createSession(dir);
	session.setClientBridge({ capabilities: {}, deferAgentInitiatedTurns: true });
	await session.deliverIrcMessage(peerMessage("acp-exit-1", "ACP_EXIT"));
	await settle(session);
	// A resume inside the teardown finds the mode exit; the one at its end finds the client's deferral again.
	const hold = session.holdIrcWakes();
	await session.runModeExitTeardown(async () => {
		hold();
	});
	await settle(session);

	expect(await heldReasons(logsDir, transcriptOf(session))).toEqual([
		{ reason: "turn-setup", location: "wake-batch", ids: ["acp-exit-1"] },
		{ reason: "acp-defers-agent-turns", location: "bridge-aside", ids: ["acp-exit-1"] },
		{ reason: "mode-exit", location: "bridge-aside", ids: ["acp-exit-1"] },
		{ reason: "acp-defers-agent-turns", location: "bridge-aside", ids: ["acp-exit-1"] },
	]);
	expect(writers()).toEqual(["#runIrcWake", "#runIrcWake", "#resumeStrandedIrcAsides", "#resumeStrandedIrcAsides"]);
	expect(calls()).toEqual([]);

	await session.prompt("CLIENT_TURN");
	await settle(session);
	expect(calls()[0]).toContain("ACP_EXIT");
});

it("reads a sender's envelope in the order the record always read it", async () => {
	const { logsDir } = useLogsDir();
	// The id getter changes what `from` answers: the rendered message must name the sender `from` gave before the id
	// was read, as the record has always read the envelope.
	let rendered = "";
	let from = "original-sender";
	const host = {
		agent: {},
		sessionManager: { getSessionId: () => BARE_ORDER },
		isDisposed: () => false,
		isStreaming: () => true,
		planModeEnabled: () => false,
		emitSessionEvent: async (event: { message: { content: string } }) => {
			rendered = event.message.content;
		},
		wakeForIrc: () => {},
	} as unknown as IrcBridgeHost;
	await new IrcBridge(host).deliver({
		get id() {
			from = "mutated-sender";
			return "order-1";
		},
		get from() {
			return from;
		},
		to: "main",
		body: "ORDER_BODY",
		ts: 1,
	});
	expect(rendered).toContain("original-sender");
	expect(rendered).not.toContain("mutated-sender");
	expect(await heldReasons(logsDir, BARE_ORDER)).toEqual([
		{ reason: "streaming", location: "bridge-interrupt", ids: ["order-1"] },
	]);
});

it("logs a peer the stop poll kept as held by the running loop when the hold is released, which a later stop poll of that run takes", async () => {
	const { dir, logsDir } = useLogsDir();
	registerSubagent("SameRunChild", "SameRunParent");
	const first = Promise.withResolvers<void>();
	const firstGate = Promise.withResolvers<void>();
	const second = Promise.withResolvers<void>();
	const secondGate = Promise.withResolvers<void>();
	let requests = 0;
	const { session, calls, runs } = await createSession(dir, {
		agentId: "SameRunChild",
		streamFn:
			stream =>
			async (...args) => {
				requests++;
				if (requests === 1) {
					first.resolve();
					await firstGate.promise;
				}
				if (requests === 2) {
					second.resolve();
					await secondGate.promise;
				}
				return stream(...args);
			},
	});
	const release = session.holdIrcWakes();
	const run = session.prompt("ORIGINAL_RUN");
	try {
		await first.promise;
		await session.deliverIrcMessage(peerMessage("same-run-1", "SAME_RUN_PEER", "SameRunChild"));
		session.agent.followUp({ role: "user", content: "SAME_RUN_FOLLOWUP", timestamp: Date.now() });
		firstGate.resolve();
		await second.promise;
		// The first stop poll kept the peer and took the follow-up, so the loop goes on. With the hold released, its
		// next stop poll takes the peer.
		release();
	} finally {
		release();
		firstGate.resolve();
		secondGate.resolve();
		await run;
	}
	await settle(session);

	expect(await heldReasons(logsDir, transcriptOf(session))).toEqual([
		{ reason: "streaming", location: "bridge-interrupt", ids: ["same-run-1"] },
		{ reason: "stop-poll-kept", location: "bridge-interrupt", ids: ["same-run-1"] },
		{ reason: "streaming", location: "bridge-interrupt", ids: ["same-run-1"] },
	]);
	expect(runs()).toBe(1);
	expect(calls()).toHaveLength(3);
	expect(calls()[1]).toContain("SAME_RUN_FOLLOWUP");
	expect(calls()[1]).not.toContain("SAME_RUN_PEER");
	expect(calls()[2]).toContain("SAME_RUN_PEER");
});

it("logs a peer an earlier stop poll kept as held by the next prompt's setup, which takes it", async () => {
	const { dir, logsDir } = useLogsDir();
	registerSubagent("SetupChild", "SetupParent");
	const gate = gatedFirstCall();
	const { session, modelRegistry, calls, runs } = await createSession(dir, {
		agentId: "SetupChild",
		streamFn: gate.wrap,
	});
	const releaseWake = session.holdIrcWakes();
	// A mode exit begun after the first run's stop poll keeps the peer queued past that run's settle.
	const modeDone = Promise.withResolvers<void>();
	let teardown: Promise<void> | undefined;
	const unsubscribe = session.agent.subscribe(event => {
		if (event.type === "agent_end" && !teardown) teardown = session.runModeExitTeardown(() => modeDone.promise);
	});
	cleanups.push(unsubscribe);
	const run = session.prompt("FIRST_RUN");
	try {
		await gate.started;
		await session.deliverIrcMessage(peerMessage("setup-peer-1", "SETUP_PEER", "SetupChild"));
	} finally {
		gate.release();
		await run;
	}
	await settle(session);
	releaseWake();

	// The next prompt is in its setup, before its run starts, when the teardown ends.
	const entered = Promise.withResolvers<void>();
	const continueSetup = Promise.withResolvers<void>();
	const getApiKey = modelRegistry.getApiKey.bind(modelRegistry);
	const key = spyOn(modelRegistry, "getApiKey").mockImplementationOnce(async (...args) => {
		entered.resolve();
		await continueSetup.promise;
		return getApiKey(...args);
	});
	const next = session.prompt("NEXT_PROMPT");
	try {
		await entered.promise;
		expect(session.agent.state.isStreaming).toBe(false);
		modeDone.resolve();
		await teardown;
	} finally {
		modeDone.resolve();
		continueSetup.resolve();
		key.mockRestore();
		await next;
	}
	await settle(session);

	expect(await heldReasons(logsDir, transcriptOf(session))).toEqual([
		{ reason: "streaming", location: "bridge-interrupt", ids: ["setup-peer-1"] },
		{ reason: "stop-poll-kept", location: "bridge-interrupt", ids: ["setup-peer-1"] },
		{ reason: "mode-exit", location: "bridge-interrupt", ids: ["setup-peer-1"] },
		{ reason: "streaming", location: "bridge-interrupt", ids: ["setup-peer-1"] },
	]);
	expect(runs()).toBe(2);
	expect(calls()).toHaveLength(2);
	expect(calls()[1]).toContain("NEXT_PROMPT");
	expect(calls()[1]).toContain("SETUP_PEER");
});

it("logs a queued aside a pool contract holds in the bridge's aside queue, where a pooled turn takes it before the contract clears", async () => {
	const { dir, logsDir } = useLogsDir();
	const { session, calls } = await createSession(dir, { agentId: "AsidePool" });
	// Queued as an aside during the teardown; the contract installed before it ends holds it at the teardown's resume.
	await session.runModeExitTeardown(async () => {
		await session.deliverIrcMessage(peerMessage("pool-aside-1", "POOL_ASIDE", "AsidePool"));
		await session.setWorkPoolYieldItems([{ id: "active#1", index: 1 }]);
	});
	await settle(session);
	expect(await heldReasons(logsDir, transcriptOf(session))).toEqual([
		{ reason: "mode-exit", location: "bridge-aside", ids: ["pool-aside-1"] },
		{ reason: "pooled", location: "bridge-aside", ids: ["pool-aside-1"] },
	]);
	expect(calls()).toEqual([]);

	// The pooled turn takes it while the same contract is installed: a queued aside, not a parked wake.
	await session.prompt("POOLED_ASSIGNMENT");
	await settle(session);
	expect(session.getWorkPoolYieldItems()).toEqual([{ id: "active#1", index: 1 }]);
	expect(calls()[0]).toContain("POOLED_ASSIGNMENT");
	expect(calls()[0]).toContain("POOL_ASIDE");
});

it("logs a wake held by a pooled contract's prompt rebuild, in its own hands, then by the contract that parks it", async () => {
	const { dir, logsDir } = useLogsDir();
	const writers = traceHoldWriters();
	const { session, calls } = await createSession(dir, { agentId: "PoolRebuilder" });
	const entered = Promise.withResolvers<void>();
	const proceed = Promise.withResolvers<void>();
	const refreshBaseSystemPrompt = session.refreshBaseSystemPrompt.bind(session);
	const refresh = spyOn(session, "refreshBaseSystemPrompt").mockImplementationOnce(async (...args) => {
		entered.resolve();
		await proceed.promise;
		return refreshBaseSystemPrompt(...args);
	});
	const pool = session.setWorkPoolYieldItems([{ id: "active#1", index: 1 }]);
	try {
		await entered.promise;
		// The wake waits for the rebuild with the records in its own hands: the line must come before that wait.
		expect(await session.deliverIrcMessage(peerMessage("rebuild-1", "REBUILD_BODY", "PoolRebuilder"))).toBe("woken");
		expect(await heldReasons(logsDir, transcriptOf(session))).toEqual([
			{ reason: "pool-rebuild", location: "wake-batch", ids: ["rebuild-1"] },
		]);
		expect(calls()).toEqual([]);
	} finally {
		proceed.resolve();
		await pool;
		refresh.mockRestore();
	}
	await settle(session);

	expect(await heldReasons(logsDir, transcriptOf(session))).toEqual([
		{ reason: "pool-rebuild", location: "wake-batch", ids: ["rebuild-1"] },
		{ reason: "turn-setup", location: "wake-batch", ids: ["rebuild-1"] },
		{ reason: "pooled", location: "parked-wake", ids: ["rebuild-1"] },
	]);
	expect(writers()).toEqual(["#runIrcWake", "#runIrcWake", "#runIrcWake"]);
	expect(calls()).toEqual([]);
});

it("logs no turn-setup for a wake whose pool rebuild wait outlasts its session: a /new that commits, a dispose", async () => {
	for (const end of ["new", "dispose"] as const) {
		const { dir, logsDir } = useLogsDir();
		const { session, calls } = await createSession(dir);
		const outgoing = transcriptOf(session);
		const entered = Promise.withResolvers<void>();
		const proceed = Promise.withResolvers<void>();
		const refreshBaseSystemPrompt = session.refreshBaseSystemPrompt.bind(session);
		const refresh = spyOn(session, "refreshBaseSystemPrompt").mockImplementationOnce(async (...args) => {
			entered.resolve();
			await proceed.promise;
			return refreshBaseSystemPrompt(...args);
		});
		const pool = session.setWorkPoolYieldItems([{ id: "outlived#1", index: 1 }]);
		let disposing: Promise<void> | undefined;
		try {
			await entered.promise;
			expect(await session.deliverIrcMessage(peerMessage(`outlived-${end}`, "OUTLIVED_BODY"))).toBe("woken");
			expect(await heldReasons(logsDir, outgoing)).toEqual([
				{ reason: "pool-rebuild", location: "wake-batch", ids: [`outlived-${end}`] },
			]);
			if (end === "new") {
				expect(await session.newSession()).toBe(true);
				expect(session.isSessionTransitioning).toBe(false);
				expect(transcriptOf(session)).not.toBe(outgoing);
			} else {
				disposing = session.dispose();
				expect(session.isDisposed).toBe(true);
			}
		} finally {
			proceed.resolve();
			await Promise.allSettled([pool, disposing]);
			refresh.mockRestore();
		}
		await settle(session);
		// The records went with the transcript, or with the session, and the wake that held them says so.
		expect(calls()).toEqual([]);
		expect(messagesWith(session, "OUTLIVED_BODY")).toBe(0);
		expect(await heldReasons(logsDir, outgoing)).toEqual([
			{ reason: "pool-rebuild", location: "wake-batch", ids: [`outlived-${end}`] },
			{ discarded: end === "new" ? "transcript-replaced" : "session-disposed", ids: [`outlived-${end}`] },
		]);
	}
});

it("logs a wake whose setup throws, a busy error from another agent's run too, as held by that setup only, and keeps one copy", async () => {
	const { dir } = useLogsDir();
	const stream = gatedFirstCall();
	const other = await createSession(dir, { streamFn: stream.wrap });
	const otherRun = other.session.prompt("OTHER_AGENT_RUN");
	try {
		await stream.started;
		const busy = await other.session.agent.prompt("COLLIDING_PROMPT").catch((error: Error) => error);
		expect(busy?.name).toBe("AgentBusyError");
		for (const cause of [new Error("the deferred extensions failed to load"), busy as Error]) {
			const { dir: recipientDir, logsDir } = useLogsDir();
			const { session, calls } = await createSession(recipientDir);
			expectLine(logsDir, "IRC wake turn failed", { error: String(cause) });
			// A host's deferred setup callback can throw before it returns a promise, whatever it caught.
			session.setDeferredExtensionLoader(() => {
				throw cause;
			});
			expect(await session.deliverIrcMessage(peerMessage("setup-throws", "SETUP_THROWS_BODY"))).toBe("woken");
			await settle(session);
			expect(await heldReasons(logsDir, transcriptOf(session))).toEqual([
				{ reason: "turn-setup", location: "wake-batch", ids: ["setup-throws"] },
			]);
			expect(calls()).toEqual([]);
			// The failed setup wrote the record to the transcript, and nothing queued it again.
			expect(messagesWith(session, "SETUP_THROWS_BODY")).toBe(1);
		}
	} finally {
		stream.release();
		await otherRun;
	}
});

it("logs a message held by an abort's cleanup after the turn it was sent into has stopped, and its own turn after", async () => {
	const { dir, logsDir } = useLogsDir();
	const gated = gatedFirstCall();
	const { session, calls, callRuns } = await createSession(dir, { streamFn: gated.wrap });
	const transcript = transcriptOf(session);
	// The abort's cleanup waits on the compaction abort, and the run stops while it waits.
	const cleanupEntered = Promise.withResolvers<void>();
	const releaseCleanup = Promise.withResolvers<void>();
	const compaction = spyOn(SessionMaintenance.prototype, "abortCompaction").mockImplementationOnce(() => {
		cleanupEntered.resolve();
		return releaseCleanup.promise;
	});
	cleanups.push(() => compaction.mockRestore());
	const run = session.prompt("ABORTED_RUN");
	let aborting: Promise<void> | undefined;
	const held = [
		{ reason: "streaming", location: "bridge-interrupt", ids: ["abort-held"] },
		{ reason: "abort-in-progress", location: "bridge-interrupt", ids: ["abort-held"] },
	];
	try {
		await gated.started;
		await session.deliverIrcMessage(peerMessage("abort-held", "ABORT_HELD_BODY"));
		aborting = session.abort();
		await cleanupEntered.promise;
		gated.release();
		await run;
		expect(session.isStreaming).toBe(false);
		expect(session.hasQueuedIrcFrom("Peer")).toBe(true);
		expect(await heldReasons(logsDir, transcript)).toEqual(held);
	} finally {
		gated.release();
		releaseCleanup.resolve();
		await run;
		await aborting;
	}
	await settle(session);
	expect(await heldReasons(logsDir, transcript)).toEqual([
		...held,
		{ reason: "turn-setup", location: "wake-batch", ids: ["abort-held"] },
	]);
	expectOwnTurn(calls(), callRuns(), "ABORT_HELD_BODY");
});

it("logs a parked message from a subagent's parent as held by the streaming turn, whose settle wakes it past a hold that parks only peers", async () => {
	const { dir, logsDir } = useLogsDir();
	const gated = gatedFirstCall();
	registerSubagent("ParentWakeChild", "ParentWakeParent");
	const { session, calls, runs } = await createSession(dir, { agentId: "ParentWakeChild", streamFn: gated.wrap });
	await session.setWorkPoolYieldItems([{ id: "pool#1", index: 1 }]);
	await session.deliverIrcMessage({
		id: "parent-park-1",
		from: "ParentWakeParent",
		to: "ParentWakeChild",
		body: "PARENT_PARKED",
		ts: Date.now(),
	});
	await settle(session);
	const release = session.holdIrcWakes();
	const running = session.prompt("POOLED_REQUEST");
	try {
		await gated.started;
		await session.setWorkPoolYieldItems([]);
		expect(await heldReasons(logsDir, transcriptOf(session))).toEqual([
			{ reason: "turn-setup", location: "wake-batch", ids: ["parent-park-1"] },
			{ reason: "pooled", location: "parked-wake", ids: ["parent-park-1"] },
			{ reason: "streaming", location: "parked-wake", ids: ["parent-park-1"] },
		]);
		gated.release();
		await running;
		await settle(session);
		// The turn's settle wakes it with the hold still on: the hold parks only peers.
		expect(runs()).toBe(2);
		expect(calls()[0]).not.toContain("PARENT_PARKED");
		expect(calls()[1]).toContain("PARENT_PARKED");
	} finally {
		gated.release();
		release();
		await running;
	}
	// The wake that takes it holds it in its own hands while it sets up its turn.
	expect(await heldSinceLastRead(logsDir, transcriptOf(session))).toEqual([
		{ reason: "turn-setup", location: "wake-batch", ids: ["parent-park-1"] },
	]);
});

it("logs a peer parked under a wake hold as held by the streaming turn when a pool contract comes, and wakes it after the contract clears", async () => {
	const { dir, logsDir } = useLogsDir();
	const gated = gatedFirstCall();
	registerSubagent("HoldThenPoolChild", "HoldThenPoolParent");
	const { session, calls, callRuns } = await createSession(dir, {
		agentId: "HoldThenPoolChild",
		streamFn: gated.wrap,
	});
	const release = session.holdIrcWakes();
	await session.deliverIrcMessage(peerMessage("hold-pool-1", "HOLD_THEN_POOL", "HoldThenPoolChild"));
	await settle(session);
	const running = session.prompt("STREAMING_REQUEST");
	try {
		await gated.started;
		// The contract's resume finds the turn streaming and says so; the record stays parked.
		await session.setWorkPoolYieldItems([{ id: "pool#1", index: 1 }]);
		expect(await heldReasons(logsDir, transcriptOf(session))).toEqual([
			{ reason: "wake-hold", location: "parked-wake", ids: ["hold-pool-1"] },
			{ reason: "streaming", location: "parked-wake", ids: ["hold-pool-1"] },
		]);
	} finally {
		gated.release();
		release();
		await running;
	}
	await settle(session);
	// The turn that ran while the contract held took no parked wake.
	expect(calls().some(body => body.includes("HOLD_THEN_POOL"))).toBe(false);
	expect(await heldSinceLastRead(logsDir, transcriptOf(session))).toEqual([
		{ reason: "pooled", location: "parked-wake", ids: ["hold-pool-1"] },
	]);

	await session.setWorkPoolYieldItems([]);
	await settle(session);
	expectOwnTurn(calls(), callRuns(), "HOLD_THEN_POOL");
	// The wake that takes it holds it in its own hands while it sets up its turn.
	expect(await heldSinceLastRead(logsDir, transcriptOf(session))).toEqual([
		{ reason: "turn-setup", location: "wake-batch", ids: ["hold-pool-1"] },
	]);
});

it("logs nothing for an extension's aside under the IRC custom type that a hold keeps beside a peer message", async () => {
	const { dir, logsDir } = useLogsDir();
	const gate = gatedFirstCall();
	const { session, calls } = await createSession(dir, { streamFn: gate.wrap });
	const run = session.prompt("WORK_WITH_MIXED_ASIDES");
	try {
		await gate.started;
		await session.deliverIrcMessage(peerMessage("genuine-irc", "GENUINE_IRC"));
		await session.sendCustomMessage(
			{
				customType: "irc:incoming",
				content: "FORGED_EXTENSION",
				display: true,
				details: { id: "forged-irc", from: "Peer", message: "FORGED_EXTENSION" },
			},
			{ deliverAs: "aside" },
		);
		// Two rechecks over both queued records: inside a mode exit, and at its end with the turn still running.
		await session.runModeExitTeardown(async () => {
			session.holdIrcWakes()();
		});
		expect(await heldReasons(logsDir, transcriptOf(session))).toEqual([
			{ reason: "streaming", location: "bridge-interrupt", ids: ["genuine-irc"] },
			{ reason: "mode-exit", location: "bridge-interrupt", ids: ["genuine-irc"] },
			{ reason: "streaming", location: "bridge-interrupt", ids: ["genuine-irc"] },
		]);
	} finally {
		gate.release();
		await run;
	}
	await settle(session);
	expect(calls().at(-1)).toContain("FORGED_EXTENSION");
	expect(calls().at(-1)).toContain("GENUINE_IRC");
});

it("logs a wake held in its own hands by a session switch that has bumped the generation and not settled", async () => {
	const { dir, logsDir } = useLogsDir();
	const { session, calls, callRuns } = await createSession(dir);
	const outgoing = transcriptOf(session);
	const setupEntered = Promise.withResolvers<void>();
	const releaseSetup = Promise.withResolvers<void>();
	const switchEntered = Promise.withResolvers<void>();
	const releaseSwitch = Promise.withResolvers<void>();
	const switchError = new Error("the switch rolls back");
	const setup = spyOn(session, "applyPendingPrompt").mockImplementationOnce(async () => {
		setupEntered.resolve();
		await releaseSetup.promise;
	});
	const setFile = spyOn(session.sessionManager, "setSessionFile").mockImplementationOnce(async () => {
		switchEntered.resolve();
		await releaseSwitch.promise;
		throw switchError;
	});
	let transition: Promise<unknown> | undefined;
	try {
		expect(await session.deliverIrcMessage(peerMessage("switch-wait-1", "SWITCH_WAIT_BODY"))).toBe("woken");
		await setupEntered.promise;
		transition = session.switchSession(path.join(dir, "switch-target.jsonl")).catch(error => error);
		await switchEntered.promise;
		// The wake's setup ends after the switch bumped the generation: it waits for the switch with the record in hand.
		releaseSetup.resolve();
		await waitForHolds(logsDir, 1);
		expect(await heldReasons(logsDir, outgoing)).toEqual([
			{ reason: "turn-setup", location: "wake-batch", ids: ["switch-wait-1"] },
			{ reason: "session-transition", location: "wake-batch", ids: ["switch-wait-1"] },
		]);
		expect(session.isSessionTransitioning).toBe(true);
		expect(calls()).toEqual([]);
	} finally {
		releaseSetup.resolve();
		releaseSwitch.resolve();
		await transition;
		setFile.mockRestore();
		setup.mockRestore();
	}
	// The switch rolled back, so the generation still owns the record and the wake goes on.
	expect(await transition).toBe(switchError);
	await settle(session);
	expect(transcriptOf(session)).toBe(outgoing);
	expectOwnTurn(calls(), callRuns(), "SWITCH_WAIT_BODY");
	// The wake that takes it holds it in its own hands while it sets up its turn.
	expect(await heldSinceLastRead(logsDir, transcriptOf(session))).toEqual([
		{ reason: "turn-setup", location: "wake-batch", ids: ["switch-wait-1"] },
	]);
});

it("logs the gates a peer the stop poll kept meets, which plan mode then folds at the settle with no turn", async () => {
	const { dir, logsDir } = useLogsDir();
	const gated = gatedFirstCall();
	registerSubagent("PlanSettleChild", "PlanSettleParent");
	const { session, calls, runs } = await createSession(dir, { agentId: "PlanSettleChild", streamFn: gated.wrap });
	const release = session.holdIrcWakes();
	const unsubscribe = session.agent.subscribe(event => {
		if (event.type !== "agent_end") return;
		session.setPlanModeState({ enabled: true, planFilePath: path.join(dir, "plan.md") });
		release();
	});
	cleanups.push(unsubscribe);
	const run = session.prompt("FINISH_RUN");
	try {
		await gated.started;
		await session.deliverIrcMessage(peerMessage("plan-settle-1", "PLAN_SETTLE_BODY", "PlanSettleChild"));
	} finally {
		gated.release();
		await run;
		release();
	}
	await settle(session);
	expect(await heldReasons(logsDir, transcriptOf(session))).toEqual([
		{ reason: "streaming", location: "bridge-interrupt", ids: ["plan-settle-1"] },
		{ reason: "stop-poll-kept", location: "bridge-interrupt", ids: ["plan-settle-1"] },
		{ reason: "streaming", location: "bridge-interrupt", ids: ["plan-settle-1"] },
	]);
	expect(runs()).toBe(1);
	expect(calls()).toHaveLength(1);
	expect(calls()[0]).not.toContain("PLAN_SETTLE_BODY");
	expect(messagesWith(session, "PLAN_SETTLE_BODY")).toBe(1);
});

it("logs a parked wake held by its pool contract, which plan mode folds with no turn when the contract clears", async () => {
	const { dir, logsDir } = useLogsDir();
	const { session, calls, runs } = await createSession(dir);
	await session.setWorkPoolYieldItems([{ id: "pool#1", index: 1 }]);
	await session.deliverIrcMessage(peerMessage("plan-pool-1", "PLAN_POOL_BODY"));
	await settle(session);
	expect(await heldReasons(logsDir, transcriptOf(session))).toEqual([
		{ reason: "turn-setup", location: "wake-batch", ids: ["plan-pool-1"] },
		{ reason: "pooled", location: "parked-wake", ids: ["plan-pool-1"] },
	]);

	session.setPlanModeState({ enabled: true, planFilePath: path.join(dir, "plan.md") });
	await session.setWorkPoolYieldItems([]);
	await settle(session);
	expect(calls()).toEqual([]);
	expect(runs()).toBe(0);
	expect(messagesWith(session, "PLAN_POOL_BODY")).toBe(1);
});

it("logs a descendant's message before the assignment as a queued aside, which the assignment's turn takes", async () => {
	const { dir, logsDir } = useLogsDir();
	registerSubagent("AssignedChild", "AssignedParent");
	registerSubagent("AssignedGrandchild", "AssignedChild");
	const { session, calls } = await createSession(dir, { agentId: "AssignedChild", awaitingAssignment: true });
	await session.deliverIrcMessage({
		id: "descendant-1",
		from: "AssignedGrandchild",
		to: "AssignedChild",
		body: "DESCENDANT_BODY",
		ts: Date.now(),
	});
	expect(await heldReasons(logsDir, transcriptOf(session))).toEqual([
		{ reason: "awaiting-assignment", location: "bridge-aside", ids: ["descendant-1"] },
	]);

	await session.prompt("ASSIGNMENT");
	await settle(session);
	expect(calls()).toHaveLength(1);
	expect(calls()[0]).toContain("ASSIGNMENT");
	expect(calls()[0]).toContain("DESCENDANT_BODY");
});

it("logs a record held by an admitted submission, which wakes at that submission's settle when its prompt fails", async () => {
	const { dir, logsDir } = useLogsDir();
	const { session, modelRegistry, calls, runs } = await createSession(dir);
	const compaction = holdIdleCompaction();
	const maintenance = spyOn(SessionMaintenance.prototype, "waitForMaintenanceCleanup").mockImplementation(async () => {
		await compaction.released;
	});
	const keyEntered = Promise.withResolvers<void>();
	const failKey = Promise.withResolvers<void>();
	const error = new Error("the admitted prompt fails its preflight");
	const key = spyOn(modelRegistry, "getApiKey").mockImplementationOnce(async () => {
		keyEntered.resolve();
		await failKey.promise;
		throw error;
	});
	let submitted: Promise<unknown> | undefined;
	compaction.arm();
	try {
		await session.deliverIrcMessage(peerMessage("admitted-fail-1", "ADMITTED_FAIL_IRC"));
		await compaction.reached;
		submitted = session.prompt("FAILED_PROMPT").catch(failure => failure);
		await until(() => session.hasAdmittedSubmission);
		compaction.release();
		await keyEntered.promise;
		await waitForHolds(logsDir, 2);
		expect(await heldReasons(logsDir, transcriptOf(session))).toEqual([
			{ reason: "context-replacement", location: "wake-batch", ids: ["admitted-fail-1"] },
			{ reason: "admitted-submission", location: "bridge-aside", ids: ["admitted-fail-1"] },
		]);
		expect(calls()).toEqual([]);
	} finally {
		compaction.release();
		failKey.resolve();
		await submitted;
		key.mockRestore();
		compaction.restore();
		maintenance.mockRestore();
	}
	expect(await submitted).toBe(error);
	await settle(session);
	expect(runs()).toBe(1);
	expect(calls()).toHaveLength(1);
	expect(calls()[0]).toContain("ADMITTED_FAIL_IRC");
	expect(calls()[0]).not.toContain("FAILED_PROMPT");
	// The wake that takes it holds it in its own hands while it sets up its turn.
	expect(await heldSinceLastRead(logsDir, transcriptOf(session))).toEqual([
		{ reason: "turn-setup", location: "wake-batch", ids: ["admitted-fail-1"] },
	]);
});

it("logs a wake held by a later pool rebuild after an earlier one has finished", async () => {
	const { dir, logsDir } = useLogsDir();
	const { session, calls, callRuns } = await createSession(dir);
	const firstEntered = Promise.withResolvers<void>();
	const firstDone = Promise.withResolvers<void>();
	const secondEntered = Promise.withResolvers<void>();
	const secondDone = Promise.withResolvers<void>();
	const refresh = session.refreshBaseSystemPrompt.bind(session);
	const stub = spyOn(session, "refreshBaseSystemPrompt")
		.mockImplementationOnce(async (...args) => {
			firstEntered.resolve();
			await firstDone.promise;
			return refresh(...args);
		})
		.mockImplementationOnce(async (...args) => {
			secondEntered.resolve();
			await secondDone.promise;
			return refresh(...args);
		});
	let second: Promise<void> | undefined;
	const first = session.setWorkPoolYieldItems([{ id: "pool#1", index: 1 }]);
	try {
		await firstEntered.promise;
		second = session.setWorkPoolYieldItems([]);
		firstDone.resolve();
		await first;
		await secondEntered.promise;
		await session.deliverIrcMessage(peerMessage("second-rebuild", "SECOND_REBUILD_BODY"));
		expect(calls()).toEqual([]);
		expect(await heldReasons(logsDir, transcriptOf(session))).toEqual([
			{ reason: "pool-rebuild", location: "wake-batch", ids: ["second-rebuild"] },
		]);
	} finally {
		firstDone.resolve();
		secondDone.resolve();
		await first;
		await second;
		stub.mockRestore();
	}
	await settle(session);
	expectOwnTurn(calls(), callRuns(), "SECOND_REBUILD_BODY");
	// The wake that takes it holds it in its own hands while it sets up its turn.
	expect(await heldSinceLastRead(logsDir, transcriptOf(session))).toEqual([
		{ reason: "turn-setup", location: "wake-batch", ids: ["second-rebuild"] },
	]);
});

it("logs no pool-rebuild for the resume of a contract change that rolls back", async () => {
	const { dir, logsDir } = useLogsDir();
	const { session, calls, callRuns } = await createSession(dir);
	const refreshEntered = Promise.withResolvers<void>();
	const failRefresh = Promise.withResolvers<void>();
	const error = new Error("the provisional refresh fails");
	const stub = spyOn(session, "refreshBaseSystemPrompt").mockImplementationOnce(async () => {
		refreshEntered.resolve();
		await failRefresh.promise;
		throw error;
	});
	let pool: Promise<unknown> | undefined;
	try {
		await session.runModeExitTeardown(async () => {
			await session.deliverIrcMessage(peerMessage("rebuild-rollback", "REBUILD_ROLLBACK_BODY"));
			pool = session.setWorkPoolYieldItems([{ id: "pool#1", index: 1 }]).catch(error => error);
			await refreshEntered.promise;
		});
		expect(await heldReasons(logsDir, transcriptOf(session))).toEqual([
			{ reason: "mode-exit", location: "bridge-aside", ids: ["rebuild-rollback"] },
			{ reason: "pooled", location: "bridge-aside", ids: ["rebuild-rollback"] },
		]);
	} finally {
		failRefresh.resolve();
		await pool;
		stub.mockRestore();
	}
	expect(await pool).toBe(error);
	await settle(session);
	expectOwnTurn(calls(), callRuns(), "REBUILD_ROLLBACK_BODY");
	expect(await heldReasons(logsDir, transcriptOf(session))).toEqual([
		{ reason: "mode-exit", location: "bridge-aside", ids: ["rebuild-rollback"] },
		{ reason: "pooled", location: "bridge-aside", ids: ["rebuild-rollback"] },
		{ reason: "turn-setup", location: "wake-batch", ids: ["rebuild-rollback"] },
	]);
});

it("leaves no rebuild counted after a contract change and its rollback both fail", async () => {
	const { dir, logsDir } = useLogsDir();
	const { session, calls, callRuns } = await createSession(dir);
	const error = new Error("both refreshes fail");
	const fail = async () => {
		throw error;
	};
	const stub = spyOn(session, "refreshBaseSystemPrompt").mockImplementationOnce(fail).mockImplementationOnce(fail);
	try {
		await expect(session.setWorkPoolYieldItems([{ id: "pool#1", index: 1 }])).rejects.toBe(error);
		await session.whenWorkPoolYieldSettled();
	} finally {
		stub.mockRestore();
	}
	await session.deliverIrcMessage(peerMessage("after-double-failure", "AFTER_FAILURE_BODY"));
	await settle(session);
	expectOwnTurn(calls(), callRuns(), "AFTER_FAILURE_BODY");
	// Only its own wake's setup: no pool-rebuild line, which a counter left standing would write.
	expect(await heldReasons(logsDir, transcriptOf(session))).toEqual([
		{ reason: "turn-setup", location: "wake-batch", ids: ["after-double-failure"] },
	]);
});

it("logs a wake whose session a completed transition has replaced as held in its setup, then discarded with it", async () => {
	const { dir, logsDir } = useLogsDir();
	const { session, calls } = await createSession(dir);
	const outgoing = transcriptOf(session);
	const setupEntered = Promise.withResolvers<void>();
	const releaseSetup = Promise.withResolvers<void>();
	const setup = spyOn(session, "applyPendingPrompt").mockImplementationOnce(async () => {
		setupEntered.resolve();
		await releaseSetup.promise;
	});
	try {
		expect(await session.deliverIrcMessage(peerMessage("already-switched", "OUTGOING_BODY"))).toBe("woken");
		await setupEntered.promise;
		// The transition completes while the wake is in its setup: nothing is pending when the wake looks.
		expect(await session.newSession()).toBe(true);
		expect(session.isSessionTransitioning).toBe(false);
		expect(transcriptOf(session)).not.toBe(outgoing);
	} finally {
		releaseSetup.resolve();
		setup.mockRestore();
	}
	await settle(session);
	expect(calls()).toEqual([]);
	expect(messagesWith(session, "OUTGOING_BODY")).toBe(0);
	// The setup's line, written before the transition completed, then the discard: the records went with the
	// transcript, so no branch held them again.
	expect(await heldReasons(logsDir, outgoing)).toEqual([
		{ reason: "turn-setup", location: "wake-batch", ids: ["already-switched"] },
		{ discarded: "transcript-replaced", ids: ["already-switched"] },
	]);
});

it("logs a peer message held by a queued follow-up whose drain is latched after a failed continue, which an explicit prompt moves", async () => {
	const { dir, logsDir } = useLogsDir();
	registerSubagent("BlockedChild", "BlockedParent");
	const { session, calls, runs } = await createSession(dir, { agentId: "BlockedChild" });
	await session.prompt("BASELINE");
	await settle(session);
	const failed = Promise.withResolvers<void>();
	const attempt = spyOn(session.agent, "continue").mockImplementationOnce(async () => {
		failed.resolve();
		throw new Error("drain fails before the continuation claims the queue");
	});
	cleanups.push(() => attempt.mockRestore());
	await session.runModeExitTeardown(async () => {
		session.agent.followUp({ role: "user", content: "FAILED_FOLLOWUP", timestamp: Date.now() });
	});
	await failed.promise;
	await settle(session);
	expect(session.agent.peekFollowUpQueue()).toHaveLength(1);
	const release = session.holdIrcWakes();
	await session.deliverIrcMessage(peerMessage("drain-blocked-1", "DRAIN_BLOCKED_BODY", "BlockedChild"));
	await settle(session);
	release();
	// Two more rechecks while the drain stays latched: no continuation is tried, and the line, already written, is not
	// written again. The latch is the scheduler's: it logs the try that failed.
	for (let i = 0; i < 2; i++) await session.runModeExitTeardown(async () => {});
	await settle(session);
	expect(attempt).toHaveBeenCalledTimes(1);
	expect(runs()).toBe(1);
	expect(calls()).toHaveLength(1);
	expect(await heldReasons(logsDir, transcriptOf(session))).toEqual([
		{ reason: "wake-hold", location: "parked-wake", ids: ["drain-blocked-1"] },
		{ reason: "follow-up", location: "parked-wake", ids: ["drain-blocked-1"] },
	]);
	expect(await failedDrainTries(logsDir)).toBe(1);

	await session.prompt("EXPLICIT_RESTART");
	await settle(session);
	const after = calls().slice(1);
	expect(after[0]).toContain("EXPLICIT_RESTART");
	expect(after[0]).not.toContain("DRAIN_BLOCKED_BODY");
	expect(after.findIndex(body => body.includes("DRAIN_BLOCKED_BODY"))).toBeGreaterThan(0);
	expect(session.ircWakesPending).toBe(false);
	// The wake that takes it holds it in its own hands while it sets up its turn.
	expect(await heldSinceLastRead(logsDir, transcriptOf(session))).toEqual([
		{ reason: "turn-setup", location: "wake-batch", ids: ["drain-blocked-1"] },
	]);
});

it("logs a follow-up hold once, and not again when the drain's latch is set or cleared after it, which the scheduler logs", async () => {
	const { dir, logsDir } = useLogsDir();
	registerSubagent("LatchChild", "LatchParent");
	const { session, calls } = await createSession(dir, { agentId: "LatchChild" });
	await session.prompt("BASELINE");
	await settle(session);
	const release = session.holdIrcWakes();
	await session.deliverIrcMessage(peerMessage("latch-1", "LATCH_BODY", "LatchChild"));
	await settle(session);
	session.agent.followUp({ role: "user", content: "LATCH_FOLLOWUP", timestamp: Date.now() });
	release();
	await settle(session);
	const held = [
		{ reason: "wake-hold", location: "parked-wake", ids: ["latch-1"] },
		{ reason: "follow-up", location: "parked-wake", ids: ["latch-1"] },
	];
	expect(await heldReasons(logsDir, transcriptOf(session))).toEqual(held);

	// A second follow-up schedules the idle drain, which fails before it takes the queue and sets the latch; a recheck
	// after it finds the same gate and place. Promoting the follow-up clears the latch and tries the drain again, which
	// fails too. The follow-up still holds the record all along, and its line stays the last.
	const failed = Promise.withResolvers<void>();
	const retried = Promise.withResolvers<void>();
	const attempt = spyOn(session.agent, "continue")
		.mockImplementationOnce(async () => {
			failed.resolve();
			throw new Error("drain fails before the continuation claims the queue");
		})
		.mockImplementationOnce(async () => {
			retried.resolve();
			throw new Error("the retry fails the same way");
		});
	cleanups.push(() => attempt.mockRestore());
	await session.followUp("SECOND_FOLLOWUP");
	await failed.promise;
	await settle(session);
	await session.runModeExitTeardown(async () => {});
	await settle(session);
	expect(attempt).toHaveBeenCalledTimes(1);
	expect(await heldReasons(logsDir, transcriptOf(session))).toEqual(held);
	expect(session.promoteQueuedMessage("SECOND_FOLLOWUP")).toBe(true);
	await retried.promise;
	await settle(session);
	expect(attempt).toHaveBeenCalledTimes(2);
	expect(session.hasQueuedIrcFrom("Peer")).toBe(true);
	expect(await heldReasons(logsDir, transcriptOf(session))).toEqual(held);
	expect(await failedDrainTries(logsDir)).toBe(2);
	expect(calls()).toHaveLength(1);
});

it("logs one line per place for records one recheck holds across the bridge's queues", async () => {
	const { dir, logsDir } = useLogsDir();
	registerSubagent("SplitChild", "SplitParent");
	const { session, calls } = await createSession(dir, { agentId: "SplitChild" });
	const outgoing = transcriptOf(session);
	const release = session.holdIrcWakes();
	cleanups.push(release);
	await session.deliverIrcMessage(peerMessage("split-parked", "SPLIT_PARKED", "SplitChild"));
	await settle(session);
	const gated = gatedFirstCall();
	session.agent.streamFn = gated.wrap(session.agent.streamFn);
	const run = session.prompt("work").catch(() => {});
	const transition = holdSessionTransition(session);
	try {
		await gated.started;
		await session.deliverIrcMessage(peerMessage("split-queued", "SPLIT_QUEUED", "SplitChild"));
		// The transition's abort ends the run; the drain after it holds both records for the transition in one call.
		const started = session.newSession();
		gated.release();
		await transition.reached;
		await waitForHolds(logsDir, 6);
		transition.release();
		expect(await started).toBe(true);
	} finally {
		gated.release();
		transition.release();
		transition.restore();
		await run;
	}
	await settle(session);
	expect(await heldReasons(logsDir, outgoing)).toEqual([
		{ reason: "wake-hold", location: "parked-wake", ids: ["split-parked"] },
		{ reason: "streaming", location: "bridge-interrupt", ids: ["split-queued"] },
		{ reason: "abort-in-progress", location: "bridge-interrupt", ids: ["split-queued"] },
		{ reason: "abort-in-progress", location: "parked-wake", ids: ["split-parked"] },
		{ reason: "agent-disconnected", location: "bridge-interrupt", ids: ["split-queued"] },
		{ reason: "agent-disconnected", location: "parked-wake", ids: ["split-parked"] },
		{ discarded: "transcript-replaced", ids: ["split-queued", "split-parked"] },
	]);
	expect(calls().some(body => body.includes("SPLIT_"))).toBe(false);
});

it("names the recipient's transcript on a parent steer's hand-off line where no log context names a session", async () => {
	const { logsDir } = useLogsDir();
	registerSubagent("BareChild", "BareParent");
	// A bridge outside any session's log context: only the line's own field can name the transcript.
	const steers: unknown[] = [];
	const host = {
		agent: { steer: (message: unknown) => steers.push(message), peekSteeringQueue: () => steers },
		sessionManager: { getSessionId: () => BARE_STEER },
		isDisposed: () => false,
		isStreaming: () => true,
		planModeEnabled: () => false,
		emitSessionEvent: async () => {},
		wakeForIrc: () => {},
	} as unknown as IrcBridgeHost;
	const bridge = new IrcBridge(host);
	expect(
		await bridge.deliver({ id: "bare-steer-1", from: "BareParent", to: "BareChild", body: "BARE", ts: Date.now() }),
	).toBe("injected");
	expect(steers).toHaveLength(1);
	expect(await heldReasons(logsDir, BARE_STEER)).toEqual([
		{ reason: "parent-steer", location: "agent-steering", ids: ["bare-steer-1"] },
	]);
});

it("logs the same gate again, at the place no queue holds, for a record a drain took out of a bare bridge's queue", async () => {
	const { logsDir } = useLogsDir();
	const host = {
		agent: { steer: () => {} },
		sessionManager: { getSessionId: () => BARE_MOVING },
		isDisposed: () => false,
		isStreaming: () => true,
		planModeEnabled: () => false,
		emitSessionEvent: async () => {},
		wakeForIrc: () => {},
	} as unknown as IrcBridgeHost;
	const bridge = new IrcBridge(host);
	expect(await bridge.deliver(peerMessage("moved-1", "MOVED_BODY"))).toBe("injected");
	// A recheck that finds the record queued at the same gate adds nothing.
	bridge.logHold("streaming", bridge.pendingRecords());
	// The drain hands it to a wake: it is in no queue now, where no boundary poll can reach it, so the same gate read
	// there is a different hold.
	const taken = bridge.drainPending();
	expect(taken).toHaveLength(1);
	bridge.logHold("streaming", taken);
	expect(await heldReasons(logsDir, BARE_MOVING)).toEqual([
		{ reason: "streaming", location: "bridge-interrupt", ids: ["moved-1"] },
		{ reason: "streaming", location: "wake-batch", ids: ["moved-1"] },
	]);
});

it("logs a parent's steer handed off only while it is in the steering queue, not one a queue subscriber took out again", async () => {
	const { dir, logsDir } = useLogsDir();
	registerSubagent("TakenSteerChild", "TakenSteerParent");
	const gated = gatedFirstCall();
	const { session, calls } = await createSession(dir, { agentId: "TakenSteerChild", streamFn: gated.wrap });
	// What the steering queue holds as each hand-off line is written.
	const queuedAtLine: string[][] = [];
	const debug = logger.debug.bind(logger) as (...args: unknown[]) => void;
	const spy = spyOn(logger, "debug").mockImplementation(((message: string, ...rest: unknown[]) => {
		if (message === HANDED_OFF)
			queuedAtLine.push(session.agent.peekSteeringQueue().map(item => JSON.stringify(item)));
		return debug(message, ...rest);
	}) as typeof logger.debug);
	cleanups.push(() => spy.mockRestore());
	const parent = (id: string, body: string) => ({
		id,
		from: "TakenSteerParent",
		to: "TakenSteerChild",
		body,
		ts: Date.now(),
	});
	const run = session.prompt("RUN");
	try {
		await gated.started;
		expect(await session.deliverIrcMessage(parent("steer-kept", "STEER_KEPT_BODY"))).toBe("injected");
		// A subscriber that takes the second steer out of the queue inside `steer()`, before the bridge goes on.
		let taken = false;
		const unsubscribe = session.agent.onQueueChange(() => {
			if (taken || session.agent.peekSteeringQueue().length !== 2) return;
			taken = true;
			session.agent.replaceQueues(session.agent.peekSteeringQueue().slice(0, 1), []);
		});
		try {
			expect(await session.deliverIrcMessage(parent("steer-taken", "STEER_TAKEN_BODY"))).toBe("injected");
		} finally {
			unsubscribe();
		}
		expect(taken).toBe(true);
		expect(await heldReasons(logsDir, transcriptOf(session))).toEqual([
			{ reason: "parent-steer", location: "agent-steering", ids: ["steer-kept"] },
		]);
		expect(queuedAtLine).toHaveLength(1);
		expect(queuedAtLine[0]!.join(" ")).toContain("STEER_KEPT_BODY");
	} finally {
		gated.release();
		await run;
	}
	await settle(session);
	expect(calls().some(call => call.includes("STEER_KEPT_BODY"))).toBe(true);
	expect(calls().some(call => call.includes("STEER_TAKEN_BODY"))).toBe(false);
});

it("logs a record a dispose leaves in the queues as held by the disconnected agent, not by a session transition", async () => {
	const { dir, logsDir } = useLogsDir();
	registerSubagent("DisposeChild", "DisposeParent");
	const { session, calls } = await createSession(dir, { agentId: "DisposeChild" });
	const releaseWake = session.holdIrcWakes();
	await session.deliverIrcMessage(peerMessage("dispose-1", "DISPOSE_BODY", "DisposeChild"));
	await settle(session);
	const transcript = transcriptOf(session);
	expect(await heldReasons(logsDir, transcript)).toEqual([
		{ reason: "wake-hold", location: "parked-wake", ids: ["dispose-1"] },
	]);
	// A mode exit keeps the abort's own drain from deciding; the dispose's close then waits, with the agent disconnected.
	const mode = Promise.withResolvers<void>();
	const teardown = session.runModeExitTeardown(() => mode.promise);
	const closing = Promise.withResolvers<void>();
	const letClose = Promise.withResolvers<void>();
	const close = session.sessionManager.close.bind(session.sessionManager);
	const closeSpy = spyOn(session.sessionManager, "close").mockImplementationOnce(async () => {
		closing.resolve();
		await letClose.promise;
		return close();
	});
	const disposed = session.dispose();
	try {
		await closing.promise;
		expect(session.isDisposed).toBe(true);
		expect(session.isSessionTransitioning).toBe(false);
		expect(session.hasQueuedIrcFrom("Peer")).toBe(true);
		mode.resolve();
		await session.abort();
		await teardown;
		expect(await heldReasons(logsDir, transcript)).toEqual([
			{ reason: "wake-hold", location: "parked-wake", ids: ["dispose-1"] },
			{ reason: "abort-in-progress", location: "parked-wake", ids: ["dispose-1"] },
			{ reason: "agent-disconnected", location: "parked-wake", ids: ["dispose-1"] },
		]);
	} finally {
		mode.resolve();
		letClose.resolve();
		await disposed;
		closeSpy.mockRestore();
		releaseWake();
	}
	expect(session.hasQueuedIrcFrom("Peer")).toBe(false);
	expect(calls()).toEqual([]);
	expect(await heldSinceLastRead(logsDir, transcript)).toEqual([
		{ discarded: "session-disposed", ids: ["dispose-1"] },
	]);
});

it("logs no session-transition for a wake out of compaction whose transcript a /new has already replaced for good", async () => {
	const { dir, logsDir } = useLogsDir();
	const { session, calls } = await createSession(dir);
	const outgoing = transcriptOf(session);
	const context = holdIdleCompaction();
	context.arm();
	// The /new stops in its prompt refresh, after its generation bump, which no rollback undoes.
	const refreshing = Promise.withResolvers<void>();
	const finishNew = Promise.withResolvers<void>();
	const refresh = spyOn(session, "refreshBaseSystemPrompt").mockImplementationOnce(async () => {
		refreshing.resolve();
		await finishNew.promise;
	});
	const waits = spyOn(session, "waitForSessionTransition");
	let changing: Promise<boolean> | undefined;
	try {
		expect(await session.deliverIrcMessage(peerMessage("replaced-1", "REPLACED_BODY"))).toBe("woken");
		await context.reached;
		expect(await heldReasons(logsDir, outgoing)).toEqual([
			{ reason: "context-replacement", location: "wake-batch", ids: ["replaced-1"] },
		]);
		changing = session.newSession();
		await refreshing.promise;
		expect(session.isSessionTransitioning).toBe(true);
		expect(transcriptOf(session)).not.toBe(outgoing);
		const waitsBefore = waits.mock.calls.length;
		context.release();
		// The wake reaches its wait for the transition, where a line would come first.
		for (let turn = 0; turn < 2000 && waits.mock.calls.length === waitsBefore; turn++) await setImmediate();
		expect(waits.mock.calls.length).toBeGreaterThan(waitsBefore);
		expect(await heldReasons(logsDir, outgoing)).toEqual([
			{ reason: "context-replacement", location: "wake-batch", ids: ["replaced-1"] },
		]);
	} finally {
		context.release();
		finishNew.resolve();
		await changing;
		refresh.mockRestore();
		waits.mockRestore();
		context.restore();
	}
	expect(await changing).toBe(true);
	await settle(session);
	expect(calls()).toEqual([]);
	expect(messagesWith(session, "REPLACED_BODY")).toBe(0);
	expect(await heldReasons(logsDir, outgoing)).toEqual([
		{ reason: "context-replacement", location: "wake-batch", ids: ["replaced-1"] },
		{ discarded: "transcript-replaced", ids: ["replaced-1"] },
	]);
});

it("logs a wake out of compaction held by a switch that can still roll back, and its turn takes the record once it does", async () => {
	const { dir, logsDir } = useLogsDir();
	const { session, calls } = await createSession(dir);
	const transcript = transcriptOf(session);
	const context = holdIdleCompaction();
	context.arm();
	const entered = Promise.withResolvers<void>();
	const gate = Promise.withResolvers<void>();
	const failure = new Error("the switch rolls back");
	const setFile = spyOn(session.sessionManager, "setSessionFile").mockImplementationOnce(async () => {
		entered.resolve();
		await gate.promise;
		throw failure;
	});
	const waits = spyOn(session, "waitForSessionTransition");
	let switching: Promise<unknown> | undefined;
	try {
		expect(await session.deliverIrcMessage(peerMessage("pending-1", "PENDING_BODY"))).toBe("woken");
		await context.reached;
		// The switch has bumped the generation and stops before its file loads: a rollback can still undo the bump.
		switching = session.switchSession(path.join(dir, "other.jsonl")).catch(error => error);
		await entered.promise;
		const waitsBefore = waits.mock.calls.length;
		context.release();
		for (let turn = 0; turn < 2000 && waits.mock.calls.length === waitsBefore; turn++) await setImmediate();
		expect(waits.mock.calls.length).toBeGreaterThan(waitsBefore);
		expect(await heldReasons(logsDir, transcript)).toEqual([
			{ reason: "context-replacement", location: "wake-batch", ids: ["pending-1"] },
			{ reason: "session-transition", location: "wake-batch", ids: ["pending-1"] },
		]);
	} finally {
		context.release();
		gate.resolve();
		await switching;
		setFile.mockRestore();
		waits.mockRestore();
		context.restore();
	}
	expect(await switching).toBe(failure);
	await settle(session);
	expect(transcriptOf(session)).toBe(transcript);
	expect(calls()).toHaveLength(1);
	expect(calls()[0]).toContain("PENDING_BODY");
	expect(await heldReasons(logsDir, transcript)).toEqual([
		{ reason: "context-replacement", location: "wake-batch", ids: ["pending-1"] },
		{ reason: "session-transition", location: "wake-batch", ids: ["pending-1"] },
		{ reason: "turn-setup", location: "wake-batch", ids: ["pending-1"] },
	]);
});

it("logs a wake a second compaction holds at the same gate and place again, since a wake took it from the first", async () => {
	const { dir, logsDir } = useLogsDir();
	const { session, calls } = await createSession(dir);
	const first = Promise.withResolvers<void>();
	const second = Promise.withResolvers<void>();
	const replacements = [first, second];
	const reached: Array<PromiseWithResolvers<void>> = [Promise.withResolvers<void>(), Promise.withResolvers<void>()];
	let waitsSeen = 0;
	const spy = spyOn(SessionMaintenance.prototype, "waitForContextReplacement").mockImplementation(() => {
		const index = waitsSeen++;
		if (index >= replacements.length) return undefined;
		reached[index]!.resolve();
		return replacements[index]!.promise;
	});
	cleanups.push(() => spy.mockRestore());
	try {
		expect(await session.deliverIrcMessage(peerMessage("twice-compacted-1", "TWICE_BODY"))).toBe("woken");
		await reached[0]!.promise;
		first.resolve();
		// The first wait ends with no other gate: a new wake takes the records, and the second compaction holds them.
		await reached[1]!.promise;
		expect(await heldReasons(logsDir, transcriptOf(session))).toEqual([
			{ reason: "context-replacement", location: "wake-batch", ids: ["twice-compacted-1"] },
			{ reason: "context-replacement", location: "wake-batch", ids: ["twice-compacted-1"] },
		]);
		expect(calls()).toEqual([]);
	} finally {
		first.resolve();
		second.resolve();
	}
	await settle(session);
	expect(calls()).toHaveLength(1);
	expect(calls()[0]).toContain("TWICE_BODY");
	expect(await heldReasons(logsDir, transcriptOf(session))).toEqual([
		{ reason: "context-replacement", location: "wake-batch", ids: ["twice-compacted-1"] },
		{ reason: "context-replacement", location: "wake-batch", ids: ["twice-compacted-1"] },
		{ reason: "turn-setup", location: "wake-batch", ids: ["twice-compacted-1"] },
	]);
});

it("logs records a switch takes into its rollback snapshot at that place, back in their queue while its rollback still runs, and each later hold", async () => {
	const { dir, logsDir } = useLogsDir();
	registerSubagent("SnapshotChild", "SnapshotParent");
	const { session, calls, callRuns } = await createSession(dir, { agentId: "SnapshotChild" });
	await session.setWorkPoolYieldItems([{ id: "pool#1", index: 1 }]);
	await session.deliverIrcMessage(peerMessage("snapshot-1", "SNAPSHOT_BODY", "SnapshotChild"));
	await settle(session);
	const transcript = transcriptOf(session);
	expect(await heldReasons(logsDir, transcript)).toEqual([
		{ reason: "turn-setup", location: "wake-batch", ids: ["snapshot-1"] },
		{ reason: "pooled", location: "parked-wake", ids: ["snapshot-1"] },
	]);
	const entered = Promise.withResolvers<void>();
	const gate = Promise.withResolvers<void>();
	const failure = new Error("the switch rolls back");
	const setFile = spyOn(session.sessionManager, "setSessionFile").mockImplementationOnce(async () => {
		entered.resolve();
		await gate.promise;
		throw failure;
	});
	// The rollback puts the records back, then waits for the session reconciler, still transitioning.
	const inRollback = Promise.withResolvers<void>();
	const releaseRollback = Promise.withResolvers<void>();
	session.setSessionSwitchReconciler(async () => {
		inRollback.resolve();
		await releaseRollback.promise;
	});
	const switching = session.switchSession(path.join(dir, "other.jsonl")).catch(error => error);
	const before = [
		{ reason: "turn-setup", location: "wake-batch", ids: ["snapshot-1"] },
		{ reason: "pooled", location: "parked-wake", ids: ["snapshot-1"] },
		{ reason: "abort-in-progress", location: "parked-wake", ids: ["snapshot-1"] },
		{ reason: "agent-disconnected", location: "parked-wake", ids: ["snapshot-1"] },
		{ reason: "session-transition", location: "rollback-snapshot", ids: ["snapshot-1"] },
	];
	try {
		await entered.promise;
		// The switch's abort found the agent disconnected; then the record left the bridge's queues for its snapshot.
		expect(session.isSessionTransitioning).toBe(true);
		expect(session.hasQueuedIrcFrom("Peer")).toBe(false);
		expect(await heldReasons(logsDir, transcript)).toEqual(before);
		gate.resolve();
		await inRollback.promise;
		expect(session.isSessionTransitioning).toBe(true);
		expect(session.hasQueuedIrcFrom("Peer")).toBe(true);
		expect(await heldReasons(logsDir, transcript)).toEqual([
			...before,
			{ reason: "session-transition", location: "parked-wake", ids: ["snapshot-1"] },
		]);
	} finally {
		gate.resolve();
		releaseRollback.resolve();
		await switching;
		setFile.mockRestore();
	}
	expect(await switching).toBe(failure);
	await settle(session);
	// Once the transition settles, the pool contract holds it in the parked queue; once the contract clears, its wake's
	// setup.
	expect(session.hasQueuedIrcFrom("Peer")).toBe(true);
	await session.setWorkPoolYieldItems([]);
	await settle(session);
	expect(await heldReasons(logsDir, transcript)).toEqual([
		...before,
		{ reason: "session-transition", location: "parked-wake", ids: ["snapshot-1"] },
		{ reason: "pooled", location: "parked-wake", ids: ["snapshot-1"] },
		{ reason: "turn-setup", location: "wake-batch", ids: ["snapshot-1"] },
	]);
	expectOwnTurn(calls(), callRuns(), "SNAPSHOT_BODY");
});

it("logs the records one wake takes together as one line, with their count", async () => {
	const { dir, logsDir } = useLogsDir();
	registerSubagent("PairChild", "PairParent");
	const { session, calls, callRuns } = await createSession(dir, { agentId: "PairChild" });
	const release = session.holdIrcWakes();
	await session.deliverIrcMessage(peerMessage("pair-1", "PAIR_ONE", "PairChild"));
	await session.deliverIrcMessage(peerMessage("pair-2", "PAIR_TWO", "PairChild"));
	await settle(session);
	expect(await heldReasons(logsDir, transcriptOf(session))).toEqual([
		{ reason: "wake-hold", location: "parked-wake", ids: ["pair-1"] },
		{ reason: "wake-hold", location: "parked-wake", ids: ["pair-2"] },
	]);
	release();
	await settle(session);
	// One wake takes both, and its setup holds both in one line.
	expect(await heldSinceLastRead(logsDir, transcriptOf(session))).toEqual([
		{ reason: "turn-setup", location: "wake-batch", ids: ["pair-1", "pair-2"] },
	]);
	expectOwnTurn(calls(), callRuns(), "PAIR_ONE");
	expect(calls().at(-1)).toContain("PAIR_TWO");
});

it("logs records a dispose drains while a transition has disconnected the agent as discarded with the session", async () => {
	const { dir, logsDir } = useLogsDir();
	const { session, calls } = await createSession(dir);
	const outgoing = transcriptOf(session);
	const yieldWait = holdWorkPoolYieldWait(session);
	const transition = holdSessionTransition(session);
	let started: Promise<boolean> | undefined;
	let disposing: Promise<void> | undefined;
	try {
		await session.deliverIrcMessage(peerMessage("drained-1", "DRAINED_BODY"));
		await yieldWait.reached;
		started = session.newSession();
		await transition.reached;
		// The wake hands the record back to the transition, which has disconnected the agent.
		yieldWait.release();
		await waitForHolds(logsDir, 2);
		expect(await heldReasons(logsDir, outgoing)).toEqual([
			{ reason: "turn-setup", location: "wake-batch", ids: ["drained-1"] },
			{ reason: "agent-disconnected", location: "bridge-aside", ids: ["drained-1"] },
		]);
		// The dispose drains the bridge's queues to write them with no turn, and finds the agent disconnected.
		disposing = session.dispose();
	} finally {
		yieldWait.release();
		yieldWait.restore();
		transition.release();
		transition.restore();
		await Promise.allSettled([started, disposing]);
	}
	expect(calls()).toEqual([]);
	expect(JSON.stringify(session.agent.state.messages)).not.toContain("DRAINED_BODY");
	expect(await heldSinceLastRead(logsDir, outgoing)).toEqual([
		{ discarded: "agent-disconnected", ids: ["drained-1"] },
	]);
});

it("logs a wake out of compaction as discarded with a session disposed while the compaction ran", async () => {
	const { dir, logsDir } = useLogsDir();
	const { session, calls } = await createSession(dir);
	const transcript = transcriptOf(session);
	const context = holdIdleCompaction();
	context.arm();
	let disposing: Promise<void> | undefined;
	try {
		expect(await session.deliverIrcMessage(peerMessage("compacting-1", "COMPACTING_BODY"))).toBe("woken");
		await context.reached;
		expect(await heldReasons(logsDir, transcript)).toEqual([
			{ reason: "context-replacement", location: "wake-batch", ids: ["compacting-1"] },
		]);
		disposing = session.dispose();
	} finally {
		context.release();
		await disposing;
		context.restore();
	}
	// The wake leaves the compaction wait once it ends and finds the session disposed.
	await waitForHolds(logsDir, 2);
	expect(calls()).toEqual([]);
	expect(messagesWith(session, "COMPACTING_BODY")).toBe(0);
	expect(await heldSinceLastRead(logsDir, transcript)).toEqual([
		{ discarded: "session-disposed", ids: ["compacting-1"] },
	]);
});

it("logs a wake's records as discarded with the session its turn observer disposes", async () => {
	const { dir, logsDir } = useLogsDir();
	const { session, calls } = await createSession(dir);
	const transcript = transcriptOf(session);
	let disposing: Promise<void> | undefined;
	// The observer runs between the wake's last check and its dispatch, and ends the session.
	session.setIrcWakeTurnObserver(() => {
		disposing = session.dispose();
		return undefined;
	});
	await session.deliverIrcMessage(peerMessage("observed-1", "OBSERVED_BODY"));
	await until(() => disposing !== undefined);
	await disposing;
	expect(calls()).toEqual([]);
	expect(messagesWith(session, "OBSERVED_BODY")).toBe(0);
	expect(await heldReasons(logsDir, transcript)).toEqual([
		{ reason: "turn-setup", location: "wake-batch", ids: ["observed-1"] },
		{ discarded: "session-disposed", ids: ["observed-1"] },
	]);
});

it("hands a failed setup's records back to the aside queue while a manual compaction has the agent disconnected, a lost prompt race's too, and a turn after its reconnect takes them once", async () => {
	// A setup can throw a busy error too (a hook that starts a run): the setup's catch decides those records as well,
	// and the lost-race requeue below it neither queues them a second time nor leaves them dropped.
	for (const [compacting, failure] of [
		[false, new Error("wake setup failed")],
		[true, new Error("wake setup failed")],
		[true, new AgentBusyError()],
	] as const) {
		const { dir, logsDir } = useLogsDir();
		const { session, calls, callRuns } = await createSession(dir);
		const transcript = transcriptOf(session);
		const yieldWait = holdWorkPoolYieldWait(session);
		expectLine(logsDir, "IRC wake turn failed", { error: String(failure) });
		// The loader runs once: the wake after the compaction's reconnect sets up its turn.
		session.setDeferredExtensionLoader(() => {
			throw failure;
		});
		// The compaction disconnects the agent, then waits in its abort while the wake's setup fails.
		const compactEntered = Promise.withResolvers<void>();
		const compactAbort = Promise.withResolvers<void>();
		const abort = session.abort.bind(session);
		const abortSpy = spyOn(session, "abort").mockImplementationOnce(async (...args) => {
			compactEntered.resolve();
			await compactAbort.promise;
			return abort(...args);
		});
		const receipt = receiptOnWakeRecords();
		let compact: Promise<unknown> | undefined;
		try {
			await session.deliverIrcMessage(peerMessage("compact-drop", "COMPACT_DROP_BODY"));
			await yieldWait.reached;
			if (compacting) {
				compact = session.compact(undefined, { suppressContinuation: true }).catch(error => error);
				await compactEntered.promise;
				expect(session.isCompacting).toBe(true);
			}
			yieldWait.release();
			if (compacting) await waitForHolds(logsDir, 2);
			else await settle(session);
		} finally {
			yieldWait.release();
			compactAbort.resolve();
			await compact;
			abortSpy.mockRestore();
			yieldWait.restore();
			receipt.restore();
		}
		await settle(session);
		// Committed once a turn writes the records, or once they are written without one; never discarded.
		expect(receipt.outcome()).toBe("committed");
		if (compacting) {
			// Back in the aside queue while the agent is disconnected, through the compaction's abort and its drain;
			// the compaction's reconnect resumes them into a wake of their own, which waits out the compaction's end
			// and whose turn takes them. Nothing discards them.
			expect(await heldReasons(logsDir, transcript)).toEqual([
				{ reason: "turn-setup", location: "wake-batch", ids: ["compact-drop"] },
				{ reason: "agent-disconnected", location: "bridge-aside", ids: ["compact-drop"] },
				{ reason: "abort-in-progress", location: "bridge-aside", ids: ["compact-drop"] },
				{ reason: "agent-disconnected", location: "bridge-aside", ids: ["compact-drop"] },
				{ reason: "context-replacement", location: "wake-batch", ids: ["compact-drop"] },
				{ reason: "turn-setup", location: "wake-batch", ids: ["compact-drop"] },
			]);
			expectOwnTurn(calls(), callRuns(), "COMPACT_DROP_BODY");
		} else {
			// Connected: the records keep their place in the transcript, without a turn.
			expect(await heldReasons(logsDir, transcript)).toEqual([
				{ reason: "turn-setup", location: "wake-batch", ids: ["compact-drop"] },
			]);
			expect(calls()).toEqual([]);
		}
		expect(messagesWith(session, "COMPACT_DROP_BODY")).toBe(1);
		expect(transcriptOf(session)).toBe(transcript);
		expect(session.isDisposed).toBe(false);
	}
});

it("hands a failed setup's records back to a session transition that has disconnected the agent, whose bump discards them", async () => {
	const { dir, logsDir } = useLogsDir();
	const { session, calls } = await createSession(dir);
	const outgoing = transcriptOf(session);
	const yieldWait = holdWorkPoolYieldWait(session);
	const transition = holdSessionTransition(session);
	const failure = new Error("wake setup failed");
	expectLine(logsDir, "IRC wake turn failed", { error: String(failure) });
	session.setDeferredExtensionLoader(() => {
		throw failure;
	});
	try {
		await session.deliverIrcMessage(peerMessage("setup-trans", "SETUP_TRANS_BODY"));
		await yieldWait.reached;
		const started = session.newSession();
		await transition.reached;
		// The setup fails while the transition has disconnected the agent and not yet bumped the generation: the records
		// go back to the queue the transition owns, and its bump discards them. None reaches the new transcript.
		yieldWait.release();
		await waitForHolds(logsDir, 2);
		transition.release();
		expect(await started).toBe(true);
	} finally {
		yieldWait.release();
		yieldWait.restore();
		transition.release();
		transition.restore();
	}
	await settle(session);
	expect(await heldReasons(logsDir, outgoing)).toEqual([
		{ reason: "turn-setup", location: "wake-batch", ids: ["setup-trans"] },
		{ reason: "agent-disconnected", location: "bridge-aside", ids: ["setup-trans"] },
		{ discarded: "transcript-replaced", ids: ["setup-trans"] },
	]);
	expect(transcriptOf(session)).not.toBe(outgoing);
	expect(calls()).toEqual([]);
	expect(JSON.stringify(session.agent.state.messages)).not.toContain("SETUP_TRANS_BODY");
});

/**
 * Puts a receipt, as a background delivery carries, on the records of each wake that logs its turn setup. It settles
 * once: committed when a turn or a write without one takes the records, discarded when they are dropped.
 */
function receiptOnWakeRecords(): { outcome: () => string | undefined; restore: () => void } {
	let outcome: string | undefined;
	const logHold = IrcBridge.prototype.logHold;
	const spy = spyOn(IrcBridge.prototype, "logHold").mockImplementation(function (
		this: IrcBridge,
		reason: Parameters<IrcBridge["logHold"]>[0],
		records: Parameters<IrcBridge["logHold"]>[1],
	) {
		if (reason === "turn-setup") {
			for (const record of records) {
				if (ASIDE_MESSAGE_COMMIT in record) continue;
				Object.defineProperties(record, {
					[ASIDE_MESSAGE_COMMIT]: { configurable: true, value: () => (outcome ??= "committed") },
					[ASIDE_MESSAGE_DISCARD]: {
						configurable: true,
						value: (error: Error) => (outcome ??= `discarded: ${error.message}`),
					},
				});
			}
		}
		return logHold.call(this, reason, records);
	});
	return { outcome: () => outcome, restore: () => spy.mockRestore() };
}

it("holds a failed setup's records for a switch that bumped the generation: discarded if it commits, kept if it rolls back", async () => {
	for (const rollsBack of [false, true]) {
		const { dir, logsDir } = useLogsDir();
		const { session, calls } = await createSession(dir);
		const outgoing = transcriptOf(session);
		const yieldWait = holdWorkPoolYieldWait(session);
		const failure = new Error("wake setup failed");
		expectLine(logsDir, "IRC wake turn failed", { error: String(failure) });
		session.setDeferredExtensionLoader(() => {
			throw failure;
		});
		// The switch has bumped the generation and stops before its file loads: a rollback can still undo the bump.
		const entered = Promise.withResolvers<void>();
		const gate = Promise.withResolvers<void>();
		const rollback = new Error("the switch rolls back");
		const setSessionFile = session.sessionManager.setSessionFile.bind(session.sessionManager);
		const setFile = spyOn(session.sessionManager, "setSessionFile").mockImplementationOnce(async (...args) => {
			entered.resolve();
			await gate.promise;
			if (rollsBack) throw rollback;
			return setSessionFile(...args);
		});
		let switching: Promise<unknown> | undefined;
		try {
			await session.deliverIrcMessage(peerMessage("switch-fail", "SWITCH_FAIL_BODY"));
			await yieldWait.reached;
			switching = session.switchSession(path.join(dir, "other.jsonl")).catch(error => error);
			await entered.promise;
			// The setup fails while the switch can still roll back: the wake holds the records until it settles.
			yieldWait.release();
			await waitForHolds(logsDir, 2);
			expect(await heldReasons(logsDir, outgoing)).toEqual([
				{ reason: "turn-setup", location: "wake-batch", ids: ["switch-fail"] },
				{ reason: "session-transition", location: "wake-batch", ids: ["switch-fail"] },
			]);
			gate.resolve();
			expect(await switching).toBe(rollsBack ? rollback : true);
		} finally {
			yieldWait.release();
			yieldWait.restore();
			gate.resolve();
			await switching;
			setFile.mockRestore();
		}
		await settle(session);
		if (rollsBack) {
			expect(transcriptOf(session)).toBe(outgoing);
			// Connected again when the rollback settles: the records keep their place in the transcript, without a turn.
			expect(await heldSinceLastRead(logsDir, outgoing)).toEqual([]);
			expect(messagesWith(session, "SWITCH_FAIL_BODY")).toBe(1);
			expect(calls()).toEqual([]);
		} else {
			// The records went with the transcript the switch left: none reaches the new one or its next turn.
			expect(transcriptOf(session)).not.toBe(outgoing);
			expect(await heldSinceLastRead(logsDir, outgoing)).toEqual([
				{ discarded: "transcript-replaced", ids: ["switch-fail"] },
			]);
			await session.prompt("AFTER_SWITCH");
			await settle(session);
			expect(calls().at(-1)).toContain("AFTER_SWITCH");
			expect(calls().join("\n")).not.toContain("SWITCH_FAIL_BODY");
			expect(messagesWith(session, "SWITCH_FAIL_BODY")).toBe(0);
		}
	}
});

it("hands a failed setup's records back to a switch before its bump, whose rollback restores them for a turn of their own", async () => {
	const { dir, logsDir } = useLogsDir();
	const { session, calls, callRuns } = await createSession(dir);
	const transcript = transcriptOf(session);
	const yieldWait = holdWorkPoolYieldWait(session);
	const transition = holdSessionTransition(session);
	const failure = new Error("wake setup failed");
	expectLine(logsDir, "IRC wake turn failed", { error: String(failure) });
	session.setDeferredExtensionLoader(() => {
		throw failure;
	});
	const rollback = new Error("the switch rolls back");
	const setFile = spyOn(session.sessionManager, "setSessionFile").mockImplementationOnce(async () => {
		throw rollback;
	});
	let switching: Promise<unknown> | undefined;
	try {
		await session.deliverIrcMessage(peerMessage("rollback-fail", "ROLLBACK_FAIL_BODY"));
		await yieldWait.reached;
		switching = session.switchSession(path.join(dir, "other.jsonl")).catch(error => error);
		await transition.reached;
		// The setup fails while the switch has disconnected the agent and not yet bumped the generation.
		yieldWait.release();
		await waitForHolds(logsDir, 2);
		transition.release();
		expect(await switching).toBe(rollback);
	} finally {
		yieldWait.release();
		yieldWait.restore();
		transition.release();
		transition.restore();
		await switching;
		setFile.mockRestore();
	}
	await settle(session);
	expect(transcriptOf(session)).toBe(transcript);
	// Back in the aside queue, then in the switch's rollback snapshot, then restored to the queue by its rollback, and
	// resumed into a wake of their own once the switch settles.
	expect(await heldReasons(logsDir, transcript)).toEqual([
		{ reason: "turn-setup", location: "wake-batch", ids: ["rollback-fail"] },
		{ reason: "agent-disconnected", location: "bridge-aside", ids: ["rollback-fail"] },
		{ reason: "session-transition", location: "rollback-snapshot", ids: ["rollback-fail"] },
		{ reason: "session-transition", location: "bridge-aside", ids: ["rollback-fail"] },
		{ reason: "turn-setup", location: "wake-batch", ids: ["rollback-fail"] },
	]);
	expectOwnTurn(calls(), callRuns(), "ROLLBACK_FAIL_BODY");
	expect(messagesWith(session, "ROLLBACK_FAIL_BODY")).toBe(1);
});

it("discards a failed setup's records when the session is disposed while a manual compaction has the agent disconnected", async () => {
	const { dir, logsDir } = useLogsDir();
	const { session, calls } = await createSession(dir);
	const transcript = transcriptOf(session);
	const yieldWait = holdWorkPoolYieldWait(session);
	const failure = new Error("wake setup failed");
	expectLine(logsDir, "IRC wake turn failed", { error: String(failure) });
	session.setDeferredExtensionLoader(() => {
		throw failure;
	});
	const compactEntered = Promise.withResolvers<void>();
	const compactAbort = Promise.withResolvers<void>();
	const abort = session.abort.bind(session);
	const abortSpy = spyOn(session, "abort").mockImplementationOnce(async (...args) => {
		compactEntered.resolve();
		await compactAbort.promise;
		return abort(...args);
	});
	let compact: Promise<unknown> | undefined;
	let disposing: Promise<void> | undefined;
	try {
		await session.deliverIrcMessage(peerMessage("compact-dispose", "COMPACT_DISPOSE_BODY"));
		await yieldWait.reached;
		compact = session.compact(undefined, { suppressContinuation: true }).catch(error => error);
		await compactEntered.promise;
		// Disposed while the compaction has the agent disconnected: no reconnect will drain a queue.
		disposing = session.dispose();
		expect(session.isDisposed).toBe(true);
		yieldWait.release();
		await waitForHolds(logsDir, 1);
	} finally {
		yieldWait.release();
		compactAbort.resolve();
		await Promise.allSettled([compact, disposing]);
		abortSpy.mockRestore();
		yieldWait.restore();
	}
	// The wake logs no setup for a disposed session; its failure drops the records it holds, which nothing would
	// drain: not handed back.
	expect(await heldReasons(logsDir, transcript)).toEqual([
		{ discarded: "agent-disconnected", ids: ["compact-dispose"] },
	]);
	expect(calls()).toEqual([]);
});

it("parks a failed setup's records it hands back while a pooled contract owns the worker, and wakes them once it clears", async () => {
	const { dir, logsDir } = useLogsDir();
	const { session, calls, callRuns } = await createSession(dir, { agentId: "CompactPool" });
	const transcript = transcriptOf(session);
	const yieldWait = holdWorkPoolYieldWait(session);
	const failure = new Error("wake setup failed");
	expectLine(logsDir, "IRC wake turn failed", { error: String(failure) });
	session.setDeferredExtensionLoader(() => {
		throw failure;
	});
	const compactEntered = Promise.withResolvers<void>();
	const compactAbort = Promise.withResolvers<void>();
	const abort = session.abort.bind(session);
	const abortSpy = spyOn(session, "abort").mockImplementationOnce(async (...args) => {
		compactEntered.resolve();
		await compactAbort.promise;
		return abort(...args);
	});
	let compact: Promise<unknown> | undefined;
	try {
		await session.deliverIrcMessage(peerMessage("compact-pool", "COMPACT_POOL_BODY", "CompactPool"));
		await yieldWait.reached;
		// A pooled contract takes the worker while the wake waits.
		await session.setWorkPoolYieldItems([{ id: "pool#1", index: 1 }]);
		compact = session.compact(undefined, { suppressContinuation: true }).catch(error => error);
		await compactEntered.promise;
		yieldWait.release();
		await waitForHolds(logsDir, 2);
	} finally {
		yieldWait.release();
		compactAbort.resolve();
		await compact;
		abortSpy.mockRestore();
		yieldWait.restore();
	}
	await settle(session);
	expect(calls()).toEqual([]);
	// Parked, where the pooled turns cannot flush them, through the compaction's abort, its drain and its reconnect.
	expect(await heldReasons(logsDir, transcript)).toEqual([
		{ reason: "turn-setup", location: "wake-batch", ids: ["compact-pool"] },
		{ reason: "agent-disconnected", location: "parked-wake", ids: ["compact-pool"] },
		{ reason: "pooled", location: "parked-wake", ids: ["compact-pool"] },
		{ reason: "abort-in-progress", location: "parked-wake", ids: ["compact-pool"] },
		{ reason: "agent-disconnected", location: "parked-wake", ids: ["compact-pool"] },
		{ reason: "pooled", location: "parked-wake", ids: ["compact-pool"] },
	]);
	await session.setWorkPoolYieldItems([]);
	await settle(session);
	expectOwnTurn(calls(), callRuns(), "COMPACT_POOL_BODY");
	expect(await heldSinceLastRead(logsDir, transcript)).toEqual([
		{ reason: "turn-setup", location: "wake-batch", ids: ["compact-pool"] },
	]);
});

it("logs no discard for records a switch restores when its fallback notice or its activation entry throws, and a turn of their own takes them", async () => {
	// Both run after the switch has loaded the target and can still roll it back; a commit logs the discard once.
	for (const late of ["commit", "fallback-notice", "activation-entry"] as const) {
		const { dir, logsDir } = useLogsDir();
		registerSubagent("LateChild", "LateParent");
		// A switch loads a transcript file, so the session is kept in files. The exit marker of each transcript names its
		// file: createSession registers the session's, and the case registers the switch's target.
		const sessions = TempDir.createSync("@pi-hold-log-switch-");
		cleanups.push(() => sessions.remove());
		const { session, calls, callRuns } = await createSession(dir, {
			agentId: "LateChild",
			allowSessionModelFallback: true,
			settings: { "retry.modelFallback": true },
			sessionsDir: sessions.path(),
		});
		await session.setWorkPoolYieldItems([{ id: "pool#1", index: 1 }]);
		await session.deliverIrcMessage(peerMessage("late-1", "LATE_BODY", "LateChild"));
		await settle(session);
		const outgoing = transcriptOf(session);
		expect(await heldReasons(logsDir, outgoing)).toEqual([
			{ reason: "turn-setup", location: "wake-batch", ids: ["late-1"] },
			{ reason: "pooled", location: "parked-wake", ids: ["late-1"] },
		]);
		// The target's model is one this session has no key for: a session a UI hosts falls back to its own, and says so.
		const target = path.join(sessions.path(), "late-target.jsonl");
		registerTranscript(target);
		const savedAt = new Date().toISOString();
		await Bun.write(
			target,
			`${[
				{ type: "session", version: 3, id: crypto.randomUUID(), timestamp: savedAt, cwd: dir },
				{
					type: "model_change",
					id: "model",
					parentId: null,
					timestamp: savedAt,
					model: "anthropic/claude-sonnet-4-5",
					role: "default",
				},
				{
					type: "message",
					id: "user",
					parentId: "model",
					timestamp: savedAt,
					message: { role: "user", content: "target history", timestamp: Date.parse(savedAt) },
				},
			]
				.map(entry => JSON.stringify(entry))
				.join("\n")}\n`,
		);
		const failure = new Error("a step after the switch loaded its target failed");
		const appendCustomEntry = session.sessionManager.appendCustomEntry.bind(session.sessionManager);
		const activations: string[] = [];
		const activation = spyOn(session.sessionManager, "appendCustomEntry").mockImplementation(
			(...args: Parameters<SessionManager["appendCustomEntry"]>) => {
				if (args[0] === SESSION_ACTIVATION_CUSTOM_TYPE) {
					activations.push(args[0]);
					if (late === "activation-entry") throw failure;
				}
				return appendCustomEntry(...args);
			},
		);
		const notices: string[] = [];
		let switched: unknown;
		try {
			switched = await session
				.switchSession(target, {
					onModelFallback: warning => {
						notices.push(warning);
						if (late === "fallback-notice") throw failure;
					},
				})
				.catch(error => error);
		} finally {
			activation.mockRestore();
		}
		await settle(session);
		expect(notices).toHaveLength(1);
		expect(activations).toHaveLength(late === "fallback-notice" ? 0 : 1);
		expect(switched).toBe(late === "commit" ? true : failure);
		// The parked record went into the switch's rollback snapshot while the switch ran.
		const before = [
			{ reason: "turn-setup", location: "wake-batch", ids: ["late-1"] },
			{ reason: "pooled", location: "parked-wake", ids: ["late-1"] },
			{ reason: "abort-in-progress", location: "parked-wake", ids: ["late-1"] },
			{ reason: "agent-disconnected", location: "parked-wake", ids: ["late-1"] },
			{ reason: "session-transition", location: "rollback-snapshot", ids: ["late-1"] },
		];
		if (late === "commit") {
			// Discarded once, with the transcript the switch left, and in no request of the one it loaded.
			expect(transcriptOf(session)).not.toBe(outgoing);
			expect(await heldReasons(logsDir, outgoing)).toEqual([
				...before,
				{ discarded: "transcript-replaced", ids: ["late-1"] },
			]);
			expect(session.hasQueuedIrcFrom("Peer")).toBe(false);
			await session.setWorkPoolYieldItems([]);
			await settle(session);
			expect(calls().some(call => call.includes("LATE_BODY"))).toBe(false);
			expect(messagesWith(session, "LATE_BODY")).toBe(0);
			// A turn in the transcript it loaded, so the session's exit marker names the switch's target.
			await session.prompt("TARGET_TURN");
			continue;
		}
		// Rolled back after its commit's steps: the record is back in the parked queue, never logged as discarded, and a
		// turn of its own takes it once the pool contract clears.
		expect(transcriptOf(session)).toBe(outgoing);
		expect(session.hasQueuedIrcFrom("Peer")).toBe(true);
		expect(await heldReasons(logsDir, outgoing)).toEqual([
			...before,
			{ reason: "session-transition", location: "parked-wake", ids: ["late-1"] },
			{ reason: "pooled", location: "parked-wake", ids: ["late-1"] },
		]);
		await session.setWorkPoolYieldItems([]);
		await settle(session);
		expect(await heldSinceLastRead(logsDir, outgoing)).toEqual([
			{ reason: "turn-setup", location: "wake-batch", ids: ["late-1"] },
		]);
		expectOwnTurn(calls(), callRuns(), "LATE_BODY");
		expect(messagesWith(session, "LATE_BODY")).toBe(1);
	}
});

it("discards a failed setup's records with the transcript a completed transition replaced, and logs no transition hold for them", async () => {
	const { dir, logsDir } = useLogsDir();
	const { session, calls } = await createSession(dir);
	const outgoing = transcriptOf(session);
	const failure = new Error("wake setup failed after the transition");
	expectLine(logsDir, "IRC wake turn failed", { error: String(failure) });
	const setupEntered = Promise.withResolvers<void>();
	const releaseSetup = Promise.withResolvers<void>();
	const setup = spyOn(session, "applyPendingPrompt").mockImplementationOnce(async () => {
		setupEntered.resolve();
		await releaseSetup.promise;
		throw failure;
	});
	try {
		expect(await session.deliverIrcMessage(peerMessage("replaced-fail", "REPLACED_FAIL_BODY"))).toBe("woken");
		await setupEntered.promise;
		// The transition completes while the setup runs: no generation change is pending when the setup throws.
		expect(await session.newSession()).toBe(true);
		expect(session.isSessionTransitioning).toBe(false);
		expect(transcriptOf(session)).not.toBe(outgoing);
	} finally {
		releaseSetup.resolve();
		setup.mockRestore();
	}
	await settle(session);
	expect(calls()).toEqual([]);
	expect(messagesWith(session, "REPLACED_FAIL_BODY")).toBe(0);
	// The setup's line, written before the transition completed, then the discard: nothing held the records between.
	expect(await heldReasons(logsDir, outgoing)).toEqual([
		{ reason: "turn-setup", location: "wake-batch", ids: ["replaced-fail"] },
		{ discarded: "transcript-replaced", ids: ["replaced-fail"] },
	]);
});

it("checks every line that names IRC, carries a hold's fields or names a held record, whatever its message", async () => {
	const uuid = "01234567-89ab-cdef-0123-456789abcdef";
	const valid = { sessionId: uuid, reason: "streaming", location: "bridge-interrupt", records: 1, ids: ["schema-1"] };
	const release = "The next prompt will release the held peer messages";
	// Control: a valid hold line and a valid discard line beside an unrelated line and a known one pass.
	{
		const { logsDir } = useLogsDir();
		logger.debug(HELD, valid);
		logger.debug(DISCARDED, { sessionId: uuid, reason: "transcript-replaced", records: 1, ids: ["schema-1"] });
		logger.debug("Session ready", { turns: 0 });
		// The exit marker of a session kept in files, with the file it closed.
		registerTranscript(`/var/tmp/sessions/2026-12-30T04-47-17-022Z_${uuid}.jsonl`);
		logger.debug("Session exit recorded", {
			kind: "normal",
			pendingToolCalls: 0,
			reason: "dispose",
			sessionFile: `/var/tmp/sessions/2026-12-30T04-47-17-022Z_${uuid}.jsonl`,
			sessionId: uuid,
		});
		// The same marker under a temp dir with a space and a part named `irc`: the case registered its file, so the
		// file passes whatever the dir is called.
		registerTranscript(`/var/tmp/with space/irc/sessions/2026-12-30T04-47-17-022Z_${uuid}.jsonl`);
		logger.debug("Session exit recorded", {
			kind: "normal",
			pendingToolCalls: 0,
			reason: "dispose",
			sessionFile: `/var/tmp/with space/irc/sessions/2026-12-30T04-47-17-022Z_${uuid}.jsonl`,
			sessionId: uuid,
		});
		logger.debug("agent_end maintenance routing", {
			goalModeEnabled: false,
			reason: "no-assistant-message",
			sessionId: uuid,
		});
		expect(await heldRecords(logsDir)).toHaveLength(2);
	}
	const beside: Array<[string, Record<string, unknown>]> = [
		// Another message that names IRC.
		["Held IRC records until the next turn", {}],
		// The hold's fields under a message that does not name IRC.
		["Records wait for the next turn", { records: 1, ids: ["schema-1"] }],
		// A held record named in another line's text.
		["schema-1 waits for the next turn", {}],
		// A known IRC line with a field it does not carry.
		["IRC wake turn dropped with its session", { sessionId: uuid, note: "taken by the next prompt" }],
		// A free-text IRC line that no case expects.
		["IRC wake turn failed", { error: "The held messages will be taken by the next prompt" }],
		// A hold's reason under a message that does not name IRC.
		["Queued messages wait for the next turn", { sessionId: uuid, reason: "streaming" }],
		// A line with a hold's field whose free text names IRC.
		["Agent loop stopped before the model call", { sessionId: uuid, reason: "the IRC message waits for a turn" }],
		// The same line with free text that does not name IRC: no case declared it.
		["Agent loop stopped before the model call", { sessionId: uuid, reason: "The next prompt takes the messages" }],
		// A known line with a value outside its closed set, naming neither IRC nor a record.
		[
			"agent_end maintenance routing",
			{ goalModeEnabled: false, reason: "The next prompt will release the held peer messages", sessionId: uuid },
		],
		// A discard line that names a hold's gate, and one with free text for its reason.
		[DISCARDED, { sessionId: uuid, reason: "streaming", records: 1, ids: ["schema-1"] }],
		[DISCARDED, { sessionId: uuid, reason: release, records: 1, ids: ["schema-1"] }],
		// A hold line with no session.
		[HELD, { reason: "streaming", location: "bridge-interrupt", records: 1, ids: ["schema-4"] }],
		// A hold line, and a known line, whose session is text.
		[HELD, { ...valid, sessionId: release, ids: ["schema-2"] }],
		["IRC wake turn dropped with its session", { sessionId: release }],
		// A hold line, a discard line and a known line whose process id is text: a call's fields override the logger's.
		[HELD, { ...valid, pid: release, ids: ["schema-3"] }],
		// An exit marker whose file is free text.
		[
			"Session exit recorded",
			{
				kind: "normal",
				pendingToolCalls: 0,
				reason: "dispose",
				sessionFile: `/tmp/${release}.jsonl`,
				sessionId: uuid,
			},
		],
		// An exit marker whose file has a transcript's name in a dir that names IRC, but no case made it.
		[
			"Session exit recorded",
			{
				kind: "normal",
				pendingToolCalls: 0,
				reason: "dispose",
				sessionFile: `/var/tmp/irc-waits-for-the-next-prompt/sessions/2026-12-30T04-47-17-022Z_${uuid}.jsonl`,
				sessionId: uuid,
			},
		],
		[DISCARDED, { sessionId: uuid, reason: "transcript-replaced", records: 1, ids: ["schema-1"], pid: release }],
		["IRC wake turn dropped with its session", { sessionId: uuid, pid: release }],
	];
	for (const [message, fields] of beside) {
		const { logsDir } = useLogsDir();
		logger.debug(HELD, valid);
		logger.debug(message, fields);
		let failed = false;
		try {
			await heldRecords(logsDir);
		} catch {
			failed = true;
		}
		expect({ message, failed }).toEqual({ message, failed: true });
		// The line is gone before the check that runs once the case ends, which would fail it too.
		await fs.rm(logsDir, { recursive: true, force: true });
	}
	// A line a case expects, with the free text it chose, passes; the same message with other text fails.
	for (const [error, failed] of [
		["Error: the setup failed", false],
		["Error: the held messages wait", true],
	] as const) {
		const { logsDir } = useLogsDir();
		expectLine(logsDir, "IRC wake turn failed", { error: "Error: the setup failed" });
		logger.debug(HELD, valid);
		logger.warn("IRC wake turn failed", { error });
		expect(
			await heldRecords(logsDir).then(
				() => false,
				() => true,
			),
		).toBe(failed);
		await fs.rm(logsDir, { recursive: true, force: true });
	}
	// A pattern a case declares passes the text it matches whole, and fails other text under the same message, in its
	// own field, in the session the log context adds or in the process id a call's fields can override.
	const declared = "Every model this turn can use is cooling; the soonest cools later.";
	for (const [reason, sessionId, pid, failed] of [
		[declared, uuid, undefined, false],
		["Every model this turn can use is cooling; the held messages wait for the next prompt", uuid, undefined, true],
		[declared, release, undefined, true],
		[declared, uuid, release, true],
	] as const) {
		const { logsDir } = useLogsDir();
		expectLine(logsDir, "Agent loop stopped before the model call", {
			reason: /^Every model this turn can use is cooling; the soonest cools later\.$/,
		});
		logger.debug(HELD, valid);
		logger.debug("Agent loop stopped before the model call", {
			reason,
			sessionId,
			...(pid === undefined ? {} : { pid }),
		});
		expect(
			await heldRecords(logsDir).then(
				() => false,
				() => true,
			),
		).toBe(failed);
		await fs.rm(logsDir, { recursive: true, force: true });
	}
});
