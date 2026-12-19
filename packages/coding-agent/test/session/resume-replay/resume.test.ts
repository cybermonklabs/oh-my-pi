// Resumes the working copy build.test.ts wrote at each compaction k as a pod restarted just after compaction k's entry
// would: a view of the copy that ends with that entry's line (prefix-storage.ts), `SessionManager.open`,
// `createAgentSession` with the plugins and the pods' memory settings, `session_start` as the RPC and print modes emit
// it, then a first prompt to a stub model (the context build, the request's hooks, the recall), and the Hindsight
// append the next `agent_end` makes, against a stub bank. The clock is set to a minute after the compaction entry; a
// cooldown the session recorded that still runs then moves it to a second after the cooldown's end, past the wait the
// pod would make, and the row reports the move. A stand-in extension makes, at the first request, the plugin read whose
// hook the replay's emptied environment switches off (controller records), as that hook makes it. The Dispatch
// stand-in lists the session's newest recorded answers list, and at each comparison stop one invented message targeted
// at the session (harness input), so that pi-envoy's own take read runs; there the take and card-time reads are
// asserted (card times only where the first request holds a card). Every request is answered in-process (the model
// gateway, Dispatch, the recorded Hindsight server); any other request, and every socket and name lookup, is refused
// before anything is sent and fails the run.
//
// Per compaction it prints one row: the record (bytes, or why the build left it out), the open (partial or full),
// every load of entries before the cut, whatever started it, by kind (the open's: a full-path open, or a fence or hook
// load while the session opens; a history load after the open; a reducer's own whole read after its bounded read
// refused; a clock or digest guard's load; a load this tool's reads started) with its reducer, operation, cause, time
// and memory, the loads and whole reads the manager counted that none of those covers, the streams of stored
// stretches apart from them, every read past a bound by reducer, reason and phase, the getEntry fences by caller, the
// Hindsight append's one-time cost (its claim stream or whole read, bytes, time and memory), and every static counter
// of the session manager that moved; then a summary. Sizes, counts, times, ids and digests only, never the session's
// text. Only the partial run counts; a guard's or this tool's load, or one nothing covers, fails the run.
// OMP_TEST_REPLAY_ONLY (compaction numbers joined by ",") limits the resumes. With OMP_TEST_REPLAY_BOTH=1, or at the
// stops OMP_TEST_REPLAY_COMPARE lists, each stop is resumed twice, partial and full (the reference, which folds every
// entry), under one fixed clock and one id sequence, and a compare row says, reader by reader, whether the two
// answered alike (digests and JSON paths only, never values). With no export named, the test skips.
import { it, setSystemTime, spyOn, vi } from "bun:test";
import { createHash } from "node:crypto";
import * as fs from "node:fs";
import * as path from "node:path";
import { Agent } from "@oh-my-pi/pi-agent-core";
import { requestBodyText } from "@oh-my-pi/pi-ai/utils/request-body";
import { logger } from "@oh-my-pi/pi-utils";
import { ModelRegistry } from "../../../src/config/model-registry";
import { Settings } from "../../../src/config/settings";
import { ExtensionRunner } from "../../../src/extensibility/extensions/runner";
import type { ExtensionAPI } from "../../../src/extensibility/extensions/types";
import { hindsightRecordedServer } from "../../../src/hindsight/client";
import { loadHindsightConfig } from "../../../src/hindsight/config";
import { memoryTranscriptTextReads } from "../../../src/hindsight/memory-transcript";
import { RpcGoalController } from "../../../src/modes/rpc/rpc-goal";
import { readRpcPromptState } from "../../../src/modes/rpc/rpc-mode";
import { initializeExtensions } from "../../../src/modes/runtime-init";
import { createAgentSession } from "../../../src/sdk";
import { AgentSession } from "../../../src/session/agent-session";
import { carryRulesDigest } from "../../../src/session/cold-entry-policy";
import { coreSessionReducers } from "../../../src/session/core-reducers";
import { ModelRouter } from "../../../src/session/model-router";
import { sessionFactsReducer } from "../../../src/session/open-facts";
import { SessionHistoryNotLoadedError } from "../../../src/session/session-history-error";
import { SessionMaintenance } from "../../../src/session/session-maintenance";
import { SessionManager } from "../../../src/session/session-manager";
import {
	type AnySessionReducer,
	sessionReducerIdentities,
	sessionReducersDigest,
} from "../../../src/session/session-reducers";
import { SessionTools } from "../../../src/session/session-tools";
import { buildAvailableSlashCommands } from "../../../src/slash-commands/available-commands";
import operationDoneFixture from "../../fixtures/hindsight-1.2.0/operation_done.json";
import { createInMemoryAuthStorage } from "../../helpers/agent-session-setup";
import { answer, GATEWAY, gatewayModelsYml } from "../../helpers/anthropic-gateway";
import { asGlobalFetch } from "../../helpers/fetch-mock";
import { FakeBank } from "../../hindsight-retain-harness";
import {
	assertUnderRunDir,
	type BuiltCompaction,
	capabilityProbes,
	counters,
	DISPATCH_STAND_IN,
	droppedKeyClass,
	guardNetwork,
	guardRss,
	initSettings,
	loadPlugins,
	maxRssMiB,
	moved,
	netViolations,
	PLUGIN_ROOT,
	PLUGINS,
	refusalOf,
	refuseNetwork,
	rssMiB,
	sidecarOf,
	subprocesses,
} from "./common";
import { admissionRefusal, tailRefusal } from "./open-refusal";
import { type PreCutRead, PrefixStorage, type ViewReads } from "./prefix-storage";

/** The exported session the run replays: with none named, the test skips. */
const EXPORT = process.env.OMP_TEST_REPLAY_FILE;
const work = path.resolve(process.env.OMP_TEST_REPLAY_WORK ?? ".");
const agentDir = path.resolve(process.env.OMP_TEST_REPLAY_AGENT_DIR ?? ".");
const cwdRoot = path.resolve(process.env.OMP_TEST_REPLAY_CWD ?? ".");
const rowsFile = process.env.OMP_TEST_REPLAY_OUT;
const only = new Set((process.env.OMP_TEST_REPLAY_ONLY ?? "").split(",").filter(Boolean).map(Number));
const PROMPT = "Continue.";
const STEP_BOUND_MS = Number(process.env.OMP_TEST_REPLAY_STEP_BOUND_MS ?? 300_000);
/** This package's root: frames under it are named from it. */
const PACKAGE_ROOT = `${path.resolve(import.meta.dir, "..", "..", "..")}${path.sep}`;

interface BuildSidecar {
	sessionId: string;
	cwd: string | null;
	workSize: number;
	entries: number;
	digest: string;
	rules: string;
	compactions: BuiltCompaction[];
	markers: Record<string, { count: number; totalBytes: number; maxLineBytes: number }>;
	models: Record<string, number>;
	scopes: string[];
	operations: string[];
	/** Builds a reducer's `exact` refused, so that they folded every entry: by reducer, with their time and peak. */
	exactRefusals: Record<string, unknown>;
	/** The compactions whose stored answers state has dropped withdrawals or targets. */
	answersFlags: Record<string, number[]>;
}

/** A whole read of the entries before the cut (`loadHistory`) and what it cost. */
interface HistoryLoad {
	phase: string;
	reason: string | null;
	/** The product frames that started it. */
	caller: string;
	/** The fences met since the previous load: what the read past the bound was. */
	after: Record<string, number>;
	ms?: number;
	rssMiB?: number;
	newPeakMiB?: number;
	error?: string;
}

/** The reasons `SessionManager.admitHistory` loads for: after a partial open, either fails the run. */
const GUARD_LOADS: Record<string, true> = {
	"clock before record": true,
	"resume declarations or states changed": true,
};
/** The phases in which the session opens: a load in them is the open's whole read. */
const OPEN_PHASES: Record<string, true> = {
	open: true,
	sdk: true,
	session_start: true,
	"rpc-startup": true,
	"memory-start": true,
};
/** The phases of this tool's own reads (the open-refusal diagnostic, the probe, the captures); a load in them fails
 *  the run, as it would hide the product's. */
const HARNESS_PHASES: Record<string, true> = { refusal: true, probe: true, capture: true };

/** One whole-session read: its kind, the reducer and operation it served, and its cause, time and memory. */
interface WholeRead {
	kind: "open" | "history-load" | "reducer" | "pre-cut-read" | "guard-load" | "harness-load";
	phase: string;
	reducer: string | null;
	operation: string;
	cause: string;
	/** The pre-cut stored bytes it read. */
	bytes: number;
	ms: number;
	rssMiB: number;
	newPeakMiB: number;
}
/** One reducer-window operation (`readReducerWindow`, `readReducerBranchFallback`): a memory read and what it read. */
interface WindowRead {
	phase: string;
	call: string;
	reducer: string;
	query: string;
	ms: number;
	reads: ViewReads;
	/** Operation-local whole reads it fell back to, by refusal reason. */
	fallbacks: Record<string, number>;
	/** Its pre-cut stream bytes: the manager's bounded stream, and the rest, which a whole read took. */
	boundedBytes: number;
	wholeBytes: number;
	/** What `SessionManager.reducerStreams` counted during the operation: reads, windows, bytes, reuses of a stretch
	 *  the same operation already streamed. */
	streams: Record<string, number>;
	rssMiB: number;
	newPeakMiB: number;
	error?: string;
	/** At the append: the state it chose by and the unfinished record it found (`appendReadOf`). */
	appendRead?: Record<string, unknown>;
}

const tracker = {
	active: false,
	phase: "idle",
	storage: undefined as PrefixStorage | undefined,
	loads: [] as HistoryLoad[],
	windows: [] as WindowRead[],
	entryFences: {} as Record<string, number>,
	logs: {} as Record<string, number>,
	older: (_id: string) => false,
	fenceMark: {} as Record<string, number>,
	/** Closes the current phase's time and counters and opens `next` (set per resume). */
	enter: (_next: string) => {},
	/** The resume's start (performance.now), and its slow or unfinished extension events: what a slow phase waited on. */
	started: 0,
	timeline: [] as { phase: string; hook: string; at: number; ms: number | null }[],
	/** What each reader answered, by stage and reader, for the partial-vs-full comparison. */
	answers: {} as Record<string, string>,
	/** The bodies of the model requests the stub gateway received. */
	requests: [] as unknown[],
	/** Each reducer's answers by phase: which readers the resume actually ran. */
	readerRuns: {} as Record<string, Record<string, number>>,
	/** The items the Dispatch stand-in lists at this stop: the session's newest recorded list, and with `inventTarget`
	 *  (a comparison stop) one invented targeted message. */
	answersItems: [] as unknown[],
	inventTarget: false,
	/** History loads and reducer windows under way: a read of pre-cut bytes meanwhile is theirs. */
	loadDepth: 0,
	windowDepth: 0,
	preCut: emptyPreCut(),
};

/**
 * Every read of stored bytes before the record's cut at one stop, by what started it. Three kinds are not whole reads:
 * a partial open's walk back from the end (its header and every window up to the one holding its first kept entry), a
 * one-line range read of a line a reducer's state names (`namedLines`), and Hindsight's bounded stream (the part of
 * `inWindows` the manager counts in `reducerStreams`). The rest are whole reads of the operation that started them:
 * the history loads' bytes, the rest of the windows' streams, every byte of a full open, and `other`.
 */
function emptyPreCut() {
	return {
		openWindow: 0,
		namedLines: { reads: 0, bytes: 0 },
		inLoads: 0,
		inWindows: 0,
		/** Reads in the open's phase past its header and first window: the walk's wider windows, or a full open's. */
		openOther: 0,
		other: {} as Record<string, { phase: string; how: string; caller: string; reads: number; bytes: number }>,
		/** Reads by this tool's probe and captures, which count for nothing. */
		harness: 0,
	};
}

/** Whether `data` holds at most one line: no line ending before its last byte. */
function oneLine(data: Uint8Array): boolean {
	const newline = data.indexOf(0x0a);
	return newline === -1 || newline === data.length - 1;
}

/** Files the pre-cut read `read` under what started it (see {@link emptyPreCut}). */
function filePreCut(read: PreCutRead): void {
	const pre = tracker.preCut;
	if (Object.hasOwn(HARNESS_PHASES, tracker.phase)) pre.harness += read.bytes;
	else if (tracker.loadDepth > 0) pre.inLoads += read.bytes;
	else if (tracker.windowDepth > 0 && read.how === "stream") pre.inWindows += read.bytes;
	else if (
		tracker.phase === "open" &&
		((read.how === "slices" && read.call === 1) || (read.how === "text" && read.start === 0))
	) {
		pre.openWindow += read.bytes;
	} else if (tracker.phase === "open") pre.openOther += read.bytes;
	else if (read.how === "range" && oneLine(read.data)) {
		pre.namedLines.reads++;
		pre.namedLines.bytes += read.bytes;
	} else {
		const caller = callerOf(new Error().stack);
		const key = `${tracker.phase} | ${read.how} | ${caller}`;
		const total = (pre.other[key] ??= { phase: tracker.phase, how: read.how, caller, reads: 0, bytes: 0 });
		total.reads++;
		total.bytes += read.bytes;
	}
}

/**
 * The message the Dispatch stand-in lists at a comparison stop, the same for both ways: one targeted at the session,
 * sent five minutes before the stop's clock, so that pi-envoy's own take read runs. It is harness input, not session
 * content.
 */
function inventedTarget(session: string, now: number): Record<string, unknown> {
	return {
		kind: "message",
		relation: "sent_you_a_message",
		id: "5e0c7a1b-0000-4000-8000-00000000a11e",
		at: new Date(now - 5 * 60_000).toISOString(),
		author: { kind: "user", id: "replay-harness" },
		text: "A message the replay harness lists so that the session's take read runs.",
		owner: null,
		ref: null,
		href: `/agents/${session}/live`,
		targeted: true,
	};
}

/** The JSON line at `line` in `file`, read directly: outside the session's storage, so no product read counts it. */
function lineAt(file: string, line: { start: number; bytes: number }): Record<string, unknown> {
	const fd = fs.openSync(file, "r");
	try {
		const raw = Buffer.allocUnsafe(line.bytes);
		fs.readSync(fd, raw, 0, line.bytes, line.start);
		return JSON.parse(raw.toString("utf8")) as Record<string, unknown>;
	} finally {
		fs.closeSync(fd);
	}
}

const plain = (reads: ViewReads | undefined): ViewReads =>
	reads ? { ...reads } : { ranges: 0, rangeBytes: 0, streams: 0, streamBytes: 0, texts: 0, textBytes: 0 };

function readsSince(before: ViewReads, after: ViewReads): ViewReads {
	return {
		ranges: after.ranges - before.ranges,
		rangeBytes: after.rangeBytes - before.rangeBytes,
		streams: after.streams - before.streams,
		streamBytes: after.streamBytes - before.streamBytes,
		texts: after.texts - before.texts,
		textBytes: after.textBytes - before.textBytes,
	};
}

/** The fences met since `mark`, by "reducer: what". */
function fencesSince(mark: Record<string, number>): Record<string, number> {
	const out: Record<string, number> = {};
	for (const [operation, count] of Object.entries(SessionManager.historyFenceHits.byOperation)) {
		const change = count - (mark[operation] ?? 0);
		if (change <= 0) continue;
		const { reducer, what } = refusalOf(operation);
		out[`${reducer}: ${what}`] = (out[`${reducer}: ${what}`] ?? 0) + change;
	}
	return out;
}

/** The query's fields, without their values: which memory operation a window read served. */
function shapeOf(query: unknown): string {
	if (query === null || typeof query !== "object") return typeof query;
	return Object.entries(query)
		.filter(([key, value]) => value !== undefined && !key.startsWith("resolve"))
		.map(([key, value]) => (key === "recallTurns" ? `recallTurns=${value}` : key))
		.sort()
		.join(",");
}

/** The two frames that called the wrapped getEntry, with this package's and the plugins' roots cut from their paths. */
function callerOf(stack: string | undefined): string {
	const frames = (stack ?? "")
		.split("\n")
		.slice(1)
		.filter(line => !line.includes("resume-replay/"))
		.slice(0, 2)
		.map(line =>
			line
				.trim()
				.replace(/^at /, "")
				.replaceAll(PACKAGE_ROOT, "")
				.replaceAll(PLUGIN_ROOT, "")
				.replace(/:\d+\)?$/, ")")
				.replace(/\(\)$/, ""),
		);
	return frames.join(" < ");
}

/** Counts each log line the product writes, by level and message, with the reducer and reason it names. */
function countLogs(level: string) {
	return ((message: unknown, details?: { reducer?: unknown; reason?: unknown }) => {
		if (!tracker.active) return;
		const named =
			typeof details?.reducer === "string" ? ` [${details.reducer}: ${String(details.reason ?? "")}]` : "";
		const key = `${level} ${tracker.phase}: ${String(message).slice(0, 140)}${named.slice(0, 220)}`;
		tracker.logs[key] = (tracker.logs[key] ?? 0) + 1;
	}) as typeof logger.warn;
}

/** What an append's memory read answered of its document: the state it chose by, the unfinished record it found and
 *  the window it would send, as ids and flags only. Undefined for a read that answered neither. */
function appendReadOf(query: unknown, answer: unknown): Record<string, unknown> | undefined {
	const state = Reflect.get(Object(answer), "appendState") as
		| { written: boolean; replaceNext: boolean; openOperationIds: string[]; lastOperationId: string }
		| undefined;
	const unfinished = Reflect.get(Object(answer), "unfinished") as
		| {
				kind: string;
				entryId: string;
				lastEntryId: string;
				data: { scopeCodes?: number[]; lastEntryCodes?: number[] };
		  }
		| undefined;
	if (!state && !unfinished) return undefined;
	const text = (codes: unknown) => (Array.isArray(codes) ? String.fromCharCode(...(codes as number[])) : undefined);
	return {
		forced: Reflect.get(Object(Reflect.get(Object(query), "gate")), "forced") === true,
		appendState: state && {
			written: state.written,
			replaceNext: state.replaceNext,
			openOperationIds: state.openOperationIds,
			lastOperationId: state.lastOperationId,
		},
		unfinished: unfinished && {
			kind: unfinished.kind,
			entryId: unfinished.entryId,
			lastEntryId: unfinished.lastEntryId,
			scope: text(unfinished.data.scopeCodes),
			lastEntryCodesId: text(unfinished.data.lastEntryCodes),
		},
		appendWindow: (Reflect.get(Object(answer), "appendWindow") as unknown[] | undefined)?.length,
		documentClaim: Reflect.get(Object(answer), "documentClaim"),
	};
}

function instrument(): void {
	const manager = SessionManager.prototype as unknown as Record<string, (...args: unknown[]) => unknown>;
	const load = manager.loadHistory!;
	const loading = new WeakSet<object>();
	manager.loadHistory = function (this: SessionManager, ...args: unknown[]) {
		if (!tracker.active || this.isHistoryLoaded() || loading.has(this)) return load.apply(this, args);
		loading.add(this);
		const record: HistoryLoad = {
			phase: tracker.phase,
			reason: typeof args[0] === "string" ? args[0].slice(0, 300) : null,
			caller: callerOf(new Error().stack),
			after: fencesSince(tracker.fenceMark),
		};
		tracker.fenceMark = { ...SessionManager.historyFenceHits.byOperation };
		tracker.loads.push(record);
		const peak = maxRssMiB();
		const started = performance.now();
		tracker.loadDepth++;
		const pending = load.apply(this, args) as Promise<void>;
		pending
			.then(
				() => {
					record.ms = Math.round(performance.now() - started);
					record.rssMiB = rssMiB();
					record.newPeakMiB = maxRssMiB() - peak;
				},
				(error: unknown) => {
					record.error = String(error).slice(0, 300);
				},
			)
			.finally(() => {
				loading.delete(this);
				tracker.loadDepth--;
			});
		return pending;
	};
	for (const call of ["readReducerWindow", "readReducerBranchFallback"]) {
		const read = manager[call]!;
		manager[call] = async function (this: SessionManager, ...args: unknown[]) {
			if (!tracker.active) return read.apply(this, args);
			const reads = plain(tracker.storage?.reads);
			const fallbacks = { ...SessionManager.historyFallbacks };
			const preCut = tracker.preCut.inWindows;
			const bounded = SessionManager.reducerStreams.bytes;
			const streamsBefore = { ...SessionManager.reducerStreams } as Record<string, number>;
			tracker.windowDepth++;
			const peak = maxRssMiB();
			const started = performance.now();
			const record: Partial<WindowRead> = {
				phase: tracker.phase,
				call,
				reducer: String(Reflect.get(Object(args[0]), "id") ?? "?"),
				query: shapeOf(args[1]),
			};
			try {
				const answer = await read.apply(this, args);
				if (tracker.phase === "append") record.appendRead = appendReadOf(args[1], answer);
				return answer;
			} catch (error) {
				record.error = String(error).slice(0, 300);
				throw error;
			} finally {
				tracker.windowDepth--;
				record.ms = Math.round(performance.now() - started);
				record.reads = readsSince(reads, plain(tracker.storage?.reads));
				record.fallbacks = moved(fallbacks, SessionManager.historyFallbacks);
				record.streams = moved(streamsBefore, SessionManager.reducerStreams as unknown as Record<string, number>);
				// The pre-cut bytes it streamed: the manager's bounded stream, and the rest, which a whole read took.
				const streamed = tracker.preCut.inWindows - preCut;
				record.boundedBytes = Math.min(streamed, SessionManager.reducerStreams.bytes - bounded);
				record.wholeBytes = streamed - record.boundedBytes;
				record.rssMiB = rssMiB();
				record.newPeakMiB = maxRssMiB() - peak;
				tracker.windows.push(record as WindowRead);
			}
		};
	}
	const getEntry = manager.getEntry!;
	manager.getEntry = function (this: SessionManager, ...args: unknown[]) {
		try {
			return getEntry.apply(this, args);
		} catch (error) {
			if (tracker.active && error instanceof SessionHistoryNotLoadedError) {
				const key = `${tracker.older(String(args[0])) ? "older" : "absent"} ${callerOf(new Error().stack)}`;
				tracker.entryFences[key] = (tracker.entryFences[key] ?? 0) + 1;
			}
			throw error;
		}
	};
	// Each extension event, and each method of the session and its manager that returns a promise, on the timeline:
	// a slow phase names the call it waited on, and one still pending when the phase's bound passed shows as `ms: null`.
	const timed: [object, string, (name: string) => boolean][] = [
		[ExtensionRunner.prototype, "runner", name => name.startsWith("emit")],
		[AgentSession.prototype, "session", () => true],
		[SessionMaintenance.prototype, "maintenance", () => true],
		// A prompt that waits before its first hook waits in the agent's run, on the route its router chose.
		[Agent.prototype, "agent", () => true],
		[ModelRouter.prototype, "router", () => true],
		[
			SessionManager.prototype,
			"manager",
			name => !["getEntry", "readReducerWindow", "readReducerBranchFallback", "loadHistory"].includes(name),
		],
	];
	for (const [prototype, owner, wanted] of timed) {
		const methods = prototype as Record<string, unknown>;
		for (const name of Object.getOwnPropertyNames(prototype)) {
			// Accessors (the runner's `cwd`) read an instance: only methods are taken from the descriptor.
			const method: unknown = Object.getOwnPropertyDescriptor(prototype, name)?.value;
			if (name === "constructor" || !wanted(name) || typeof method !== "function") continue;
			methods[name] = function (this: unknown, ...args: unknown[]) {
				const result: unknown = method.apply(this, args);
				if (!tracker.active || !(result instanceof Promise)) return result;
				const type: unknown = owner === "runner" ? Reflect.get(Object(args[0]), "type") : undefined;
				const entry = {
					phase: tracker.phase,
					hook: `${owner}.${name}${typeof type === "string" ? `:${type}` : ""}`,
					at: Math.round(performance.now() - tracker.started),
					ms: null as number | null,
				};
				tracker.timeline.push(entry);
				const started = performance.now();
				const settle = () => {
					entry.ms = Math.round(performance.now() - started);
				};
				result.then(settle, settle);
				return result;
			};
		}
	}
	spyOn(logger, "warn").mockImplementation(countLogs("warn"));
	spyOn(logger, "error").mockImplementation(countLogs("error"));
	spyOn(logger, "info").mockImplementation(countLogs("info"));
}

/** `step`, or its failure once STEP_BOUND_MS passes: a stuck resume must not hold the run. */
async function bounded<T>(what: string, step: Promise<T>): Promise<T> {
	const { promise: bound, reject } = Promise.withResolvers<never>();
	const timer = setTimeout(
		() => reject(new Error(`${what} did not settle within ${STEP_BOUND_MS} ms`)),
		STEP_BOUND_MS,
	);
	// A step that fails after its bound has passed is already reported as the bound's failure.
	step.catch(() => undefined);
	try {
		return await Promise.race([step, bound]);
	} finally {
		clearTimeout(timer);
	}
}

/**
 * The plugin reads no stand-in server can reach here, made at the first request as their hooks make them: each through
 * `readReducer`, and on the fence a load of the older entries and the read again (`readHistory` in
 * @legion/pi-shared/session-history). With Dispatch on, pi-envoy's request hook makes its own answers, take and
 * card-time reads. Controller records are read only in a session pi-legion claimed as the controller's, which needs a
 * NATS server: those are read here.
 */
function pluginRequestReads(reducers: Map<string, AnySessionReducer>, current: () => SessionManager | undefined) {
	return (pi: ExtensionAPI) => {
		let done = false;
		pi.on("context", async event => {
			const manager = current();
			if (done || !tracker.active || !manager) return undefined;
			done = true;
			const messages = event.messages as unknown[];
			const reads: [string, string, unknown][] = [["controller-records", "pi-legion.controller-records", messages]];
			const resumed = tracker.phase;
			for (const [name, id, query] of reads) {
				const reducer = reducers.get(id);
				if (!reducer) continue;
				tracker.enter(`plugin:${name}`);
				try {
					keep(`turn:plugin:${name}`, manager.readReducer(reducer as never, query as never));
				} catch (error) {
					if (!(error instanceof SessionHistoryNotLoadedError) || manager.isHistoryLoaded()) {
						tracker.logs[`error plugin:${name}: ${String(error).slice(0, 160)}`] = 1;
						continue;
					}
					await manager.loadHistory(`replay stand-in: ${id}`);
					keep(`turn:plugin:${name}`, manager.readReducer(reducer as never, query as never));
				}
			}
			tracker.enter(resumed);
			return undefined;
		});
	};
}

/**
 * The plugin readers a resumed Legion role runs, by where: at the open (`session_start`'s restores) and at the first
 * request (the request hooks, or the stand-in where the emptied environment keeps a hook off).
 */
const EXPECTED_READERS: Record<string, { phases: (phase: string) => boolean; readers: string[] }> = {
	open: {
		phases: phase => Object.hasOwn(OPEN_PHASES, phase),
		readers: [
			"pi-envoy.live-context",
			"pi-envoy.legion-managed",
			"pi-envoy.replay-ledger",
			"pi-envoy.held-notices",
			"pi-legion.phase-stall",
		],
	},
	request: {
		phases: phase => phase === "prompt" || phase.startsWith("plugin:"),
		readers: ["pi-envoy.answers", "pi-legion.controller-records"],
	},
};

/**
 * The readers pi-envoy's request hook runs only on a condition: a take for a targeted message Dispatch lists (the
 * stand-in invents one at each comparison stop), and card times for each card the request carries. Each is asserted
 * where its condition holds.
 */
const CONDITIONAL_READERS = { takes: "pi-envoy.answers-takes", cardTimes: "pi-envoy.card-times" } as const;

/** Whether the product read `id` in a phase of its own, not this tool's probe, captures or stand-in. */
function productRan(runs: Record<string, Record<string, number>>, id: string): boolean {
	return Object.keys(runs[id] ?? {}).some(
		phase => !Object.hasOwn(HARNESS_PHASES, phase) && !phase.startsWith("plugin:"),
	);
}

/** Each expected reader that did not answer where it should have, as `<where> <reducer>`. */
function missingReaders(runs: Record<string, Record<string, number>>): string[] {
	return Object.entries(EXPECTED_READERS).flatMap(([where, { phases, readers }]) =>
		readers.filter(id => !Object.keys(runs[id] ?? {}).some(phases)).map(id => `${where} ${id}`),
	);
}

/** The answers of the readers a resumed role makes, at `stage`; a read past a bound is kept as its reason. */
function captureReads(
	manager: SessionManager,
	session: AgentSession,
	reducers: readonly AnySessionReducer[],
	stage: string,
): void {
	const take = (name: string, read: () => unknown) => {
		try {
			keep(`${stage}:${name}`, read());
		} catch (error) {
			keep(
				`${stage}:${name}`,
				error instanceof SessionHistoryNotLoadedError
					? { pastBound: refusalOf(error.message).what }
					: { threw: String(error).slice(0, 120) },
			);
		}
	};
	take("context", () => manager.buildSessionContext());
	take("usage", () => manager.getUsageStatistics());
	take("todo", () => session.getTodoPhases());
	for (const reducer of reducers) take(reducer.id, () => manager.readReducer(reducer as never, undefined as never));
}

/**
 * An entry id the resume itself wrote under the comparison's counted ids (`crypto.randomUUID().slice(-8)` in
 * `generateId`, the counter starting at 0x100000): the two ways write the same entries in the same order, but can draw
 * a different number of ids before them, so such ids compare by their order of first appearance.
 */
const RESUME_ID = /^001[0-9a-f]{5}$/;

/** `value` as JSON with sorted keys, maps and sets as arrays: two answers alike give one text. */
function canonical(value: unknown): string {
	const written = new Map<string, string>();
	const named = (id: string) => {
		if (!RESUME_ID.test(id)) return id;
		if (!written.has(id)) written.set(id, `written#${written.size}`);
		return written.get(id)!;
	};
	return (
		JSON.stringify(value, (key, item: unknown) => {
			// A reply's timing fields are measured, not read: no two runs give them alike.
			if (key === "duration" || key === "ttft") return undefined;
			if (item instanceof Map) return [...item.entries()];
			if (item instanceof Set) return [...item.values()];
			if (typeof item === "string") return named(item);
			// An id as its UTF-16 code units, as Hindsight's records keep it.
			if (Array.isArray(item) && item.length === 8 && item.every(code => typeof code === "number")) {
				const id = String.fromCharCode(...item);
				if (RESUME_ID.test(id)) return named(id);
			}
			if (item !== null && typeof item === "object" && !Array.isArray(item)) {
				return Object.fromEntries(
					Object.entries(item)
						.map(([name, field]) => [named(name), field] as const)
						.sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0)),
				);
			}
			return item;
		}) ?? "null"
	);
}

/** Where two canonical answers part, as JSON paths whose long keys are hashed: no value of the session is named. */
function diffPaths(a: unknown, b: unknown, at: string, out: string[]): void {
	if (out.length >= 6 || JSON.stringify(a) === JSON.stringify(b)) return;
	if (a !== null && b !== null && typeof a === "object" && typeof b === "object") {
		if (Array.isArray(a) && Array.isArray(b) && a.length !== b.length)
			out.push(`${at}: length ${a.length} vs ${b.length}`);
		for (const key of new Set([...Object.keys(a), ...Object.keys(b)])) {
			const shown = key.length > 24 ? `#${createHash("sha256").update(key).digest("hex").slice(0, 8)}` : key;
			diffPaths(Reflect.get(a, key), Reflect.get(b, key), `${at}.${shown}`, out);
		}
		return;
	}
	out.push(`${at}: ${a === null ? "null" : typeof a} vs ${b === null ? "null" : typeof b}`);
}

/**
 * Keeps `answer` as canonical JSON when it is given: an answer can hold entries of the session's cold store, which no
 * read may touch once the session is closed, and the two ways are compared after both closed.
 */
function keep(key: string, answer: unknown): void {
	tracker.answers[key] = canonical(answer);
}

const pastBound = (answer: string | undefined) => answer?.startsWith('{"pastBound":') === true;

/** Reader by reader: equal, where they differ, or which way read past a bound or did not answer. */
function compareAnswers(partial: Record<string, string>, full: Record<string, string>) {
	const readers: Record<string, string> = {};
	const paths: Record<string, string[]> = {};
	const digests: Record<string, { partial: string; full: string }> = {};
	const digest = (text: string) => createHash("sha256").update(text).digest("hex").slice(0, 16);
	for (const key of [...new Set([...Object.keys(partial), ...Object.keys(full)])].sort()) {
		if (!Object.hasOwn(partial, key) || !Object.hasOwn(full, key)) {
			readers[key] = Object.hasOwn(partial, key) ? "partial only" : "full only";
			continue;
		}
		if (pastBound(partial[key]) || pastBound(full[key])) {
			readers[key] = `past bound (${pastBound(partial[key]) ? "partial" : "full"})`;
			continue;
		}
		const a = partial[key]!;
		const b = full[key]!;
		if (a === b) {
			readers[key] = "equal";
			continue;
		}
		readers[key] = "differ";
		const out: string[] = [];
		diffPaths(JSON.parse(a), JSON.parse(b), key, out);
		paths[key] = out;
		digests[key] = { partial: digest(a), full: digest(b) };
	}
	const counts: Record<string, number> = {};
	for (const verdict of Object.values(readers)) counts[verdict] = (counts[verdict] ?? 0) + 1;
	return { counts, differ: Object.keys(paths), readers, paths, digests };
}

it.skipIf(!EXPORT)(
	"resumes at every compaction",
	async () => {
		const sidecar = sidecarOf(work);
		const build = JSON.parse(fs.readFileSync(sidecar.build, "utf8")) as BuildSidecar;
		const ids = fs.readFileSync(sidecar.ids, "utf8").split("\n");
		const order = new Map(ids.map((id, at) => [id, at]));
		guardNetwork();
		assertUnderRunDir({ work, agentDir, cwd: cwdRoot });
		await initSettings(agentDir);
		// The stand-ins answer from before the plugins load, so that no request of theirs, at load or later, leaves the
		// process.
		const network: Record<string, number> = {};
		let modelRequests = 0;
		const gateway = new URL(GATEWAY).origin;
		// The recorded Hindsight server: the stub below answers it in-process, so the scope stays the session's own while
		// no request leaves the process.
		const hindsightUrl = loadHindsightConfig(Settings.instance).hindsightApiUrl;
		const hindsightOrigin = hindsightUrl === null ? null : new URL(hindsightUrl).origin;
		vi.spyOn(globalThis, "fetch").mockImplementation(
			asGlobalFetch(async (input, init) => {
				const url = new URL(input instanceof Request ? input.url : String(input));
				if (url.origin === gateway && url.pathname === "/v1/messages") {
					tracker.requests.push(JSON.parse(requestBodyText(init) ?? "null") as unknown);
					return answer(++modelRequests);
				}
				if (url.origin === DISPATCH_STAND_IN) {
					const route = `dispatch ${url.pathname.replace(/\/agents\/[^/]+\//, "/agents/:id/")}`;
					network[route] = (network[route] ?? 0) + 1;
					// A session token that carries no cut, as envoy-client's whoami stand-in answers (`WHOAMI_NO_CUT`).
					if (url.pathname === "/api/v1/whoami") {
						return Response.json({
							kind: "agent",
							owner: "person@example.com",
							service: null,
							session: build.sessionId,
							project: null,
							scopes: ["person"],
							cut: null,
							sign_in_required: false,
						});
					}
					const answers = /^\/api\/v1\/agents\/([^/]+)\/answers$/.exec(url.pathname);
					if (answers) {
						// The invented message is sent five minutes before the clock the request reads.
						const items = [
							...tracker.answersItems,
							...(tracker.inventTarget ? [inventedTarget(build.sessionId, Date.now())] : []),
						];
						const since = new Date(Date.now() - 72 * 3_600_000).toISOString();
						return Response.json({ items, session_id: answers[1], since, total: items.length });
					}
					return Response.json({ error: `no stand-in route ${url.pathname}` }, { status: 404 });
				}
				if (url.origin !== hindsightOrigin) return refuseNetwork(`fetch ${url.origin}${url.pathname}`);
				const key = `${url.host}${url.pathname.split("/").slice(0, 3).join("/")}`;
				network[key] = (network[key] ?? 0) + 1;
				if (url.pathname.endsWith("/memories/recall")) return Response.json({ results: [] });
				const bank = /^\/v1\/default\/banks\/([^/]+)$/.exec(url.pathname);
				if (bank) return Response.json({ bank_id: decodeURIComponent(bank[1]!) });
				return Response.json({});
			}),
		);
		const plugins = await loadPlugins(cwdRoot);
		const reducers: AnySessionReducer[] = [
			...coreSessionReducers().map(([reducer]) => reducer),
			...plugins.reducers.values(),
		];
		const reducersChanged = plugins.digest !== build.digest || plugins.rules !== build.rules;
		const identitiesAtStart = new Map(
			sessionReducerIdentities().map(identity => [identity.id, JSON.stringify(identity)]),
		);
		console.log(
			JSON.stringify({
				mode: "setup",
				sessionId: build.sessionId,
				compactions: build.compactions.length,
				reducersChanged,
			}),
		);
		// Records built under other reducers are not admitted, so every resume would load the whole session.
		if (reducersChanged) {
			throw new Error(
				`the reducers changed since the build (digest ${build.digest} → ${plugins.digest}, rules ${build.rules} → ${plugins.rules}): run the build step again`,
			);
		}
		// A build that folded every entry did not build the record a whole manager builds.
		if (Object.keys(build.exactRefusals).length > 0) {
			throw new Error(`the build refused composed states as not exact: ${JSON.stringify(build.exactRefusals)}`);
		}

		// The project label the session's newest Hindsight scope names (`project:<label>`, the basename of the pod's
		// repository root), else the recorded cwd's name: under a cwd of that name the per-project scopes come out as the
		// pod's, so a resumed append continues the session's own scope.
		const newestScope = build.scopes.at(-1);
		const tags: unknown = newestScope === undefined ? undefined : (JSON.parse(newestScope) as unknown[])[3];
		const projectTag = Array.isArray(tags)
			? tags.find(tag => typeof tag === "string" && tag.startsWith("project:"))
			: undefined;
		const label =
			typeof projectTag === "string" ? projectTag.slice("project:".length) : path.basename(build.cwd ?? "session");
		const cwd = path.join(cwdRoot, label);
		fs.mkdirSync(cwd, { recursive: true });
		const sessionsDir = path.join(agentDir, "sessions");
		const modelsFile = path.join(agentDir, "models.yml");
		const extraModels = Object.keys(build.models)
			.filter(key => key.startsWith("anthropic/") && key !== "anthropic/claude-opus-5-5")
			.map(key => key.slice("anthropic/".length))
			.map(
				id =>
					`      - {id: ${JSON.stringify(id)}, name: ${JSON.stringify(id)}, reasoning: true, input: [text, image], contextWindow: 1000000, maxTokens: 128000, cost: {input: 4, output: 20, cacheRead: 0.2, cacheWrite: 5}}\n`,
			)
			.join("");
		fs.writeFileSync(modelsFile, `${gatewayModelsYml()}${extraModels}`);
		const artifacts = work.replace(/\.jsonl$/, "");
		const artifactsExisted = fs.existsSync(artifacts);

		instrument();
		for (const reducer of reducers) {
			// Every argument goes on: a reader's later ones (the memory transcript's stream of a stored stretch) are how a
			// window read answers without a whole read.
			const read = reducer.read.bind(reducer) as (...args: unknown[]) => unknown;
			reducer.read = ((...args: unknown[]) => {
				if (tracker.active) {
					const byPhase = (tracker.readerRuns[reducer.id] ??= {});
					byPhase[tracker.phase] = (byPhase[tracker.phase] ?? 0) + 1;
				}
				return read(...args);
			}) as typeof reducer.read;
		}
		// The time of the memory-transcript steps that read a cold message body back (`memoryTranscriptTextReads`): what
		// a step pays besides reading the body counts too, so it is an upper bound on the body reads' time.
		const textReadTime = { ms: 0 };
		for (const reducer of reducers) {
			if (reducer.id !== "core.memory-transcript") continue;
			const step = reducer.step.bind(reducer);
			reducer.step = (state, entry, context) => {
				const bodies = memoryTranscriptTextReads.bodies;
				const started = performance.now();
				const answer = step(state, entry, context);
				if (memoryTranscriptTextReads.bodies !== bodies) textReadTime.ms += performance.now() - started;
				return answer;
			};
		}

		let current: SessionManager | undefined;
		const standIn = pluginRequestReads(plugins.reducers, () => current);
		const holders = { SessionManager, SessionTools, MemoryTranscript: { memoryTranscriptTextReads, textReadTime } };
		const rows: Record<string, unknown>[] = [];

		const compareAt = new Set((process.env.OMP_TEST_REPLAY_COMPARE ?? "").split(",").filter(Boolean).map(Number));
		for (const compaction of build.compactions) {
			if (only.size > 0 && !only.has(compaction.k)) continue;
			const ways =
				process.env.OMP_TEST_REPLAY_BOTH === "1" || compareAt.has(compaction.k) ? ["partial", "full"] : ["partial"];
			// The session's bytes through the compaction entry: a pod restarted just after compaction k.
			const end = compaction.start + compaction.bytes;
			const prefixEntries = compaction.index + 1;
			const answersByWay: Record<string, Record<string, string>> = {};
			for (const way of ways) {
				const storage = new PrefixStorage(work, end);
				// A view that cannot read from an offset: the open reads every entry, as it does on memory storage.
				if (way === "full") Object.defineProperty(storage, "readChunks", { value: undefined });
				tracker.storage = storage;
				storage.cut = compaction.cutStart ?? 0;
				storage.onPreCut = filePreCut;
				tracker.preCut = emptyPreCut();
				tracker.loadDepth = 0;
				tracker.windowDepth = 0;
				tracker.loads = [];
				tracker.windows = [];
				tracker.entryFences = {};
				tracker.logs = {};
				tracker.timeline = [];
				tracker.answers = {};
				tracker.requests = [];
				tracker.readerRuns = {};
				// The session's newest recorded answers list (its `envoy-answers-sent` entry's items), read from the copy
				// outside the session's storage, and at a comparison stop the invented targeted message.
				const recorded: unknown = compaction.answersLine
					? Reflect.get(
							Object(Reflect.get(Object(lineAt(work, compaction.answersLine).data), "snapshot")),
							"items",
						)
					: undefined;
				tracker.answersItems = Array.isArray(recorded) ? recorded : [];
				tracker.inventTarget = ways.length > 1;
				// Each way's first model reply is the stub's first: its id and text then match between the ways.
				modelRequests = 0;
				tracker.older = id => (order.get(id) ?? Number.POSITIVE_INFINITY) < prefixEntries;
				tracker.fenceMark = { ...SessionManager.historyFenceHits.byOperation };
				tracker.started = performance.now();
				// The two ways of a stop run under one fixed clock and one id sequence, so that their answers compare. A single
				// way's clock moves on with the monotonic one (Bun's system time stands still once set), so that waits end.
				let ticker: Timer | undefined;
				let restoreIds = () => {};
				/** How far the clock moved past the resume time to end a recorded cooldown (see the prompt below). */
				let clockShift = 0;
				const setClock = () =>
					setSystemTime(
						new Date(
							compaction.resumeAt +
								clockShift +
								(ways.length > 1 ? 0 : Math.round(performance.now() - tracker.started)),
						),
					);
				if (ways.length > 1) {
					setClock();
					let next = 0x100000;
					const ids = vi.spyOn(crypto, "randomUUID").mockImplementation(() => {
						next++;
						return `00000000-0000-4000-8000-${next.toString(16).padStart(12, "0")}` as `${string}-${string}-${string}-${string}-${string}`;
					});
					restoreIds = () => ids.mockRestore();
				} else {
					setClock();
					ticker = setInterval(setClock, 50);
				}
				let cooldownWaitMs = 0;
				const errors: string[] = [];
				const phases: Record<string, { ms: number; counters: Record<string, number>; reads?: ViewReads }> = {};
				let readsMark = plain(storage.reads);
				const first = counters(holders);
				let mark = first;
				let entered = performance.now();
				const enter = (next: string) => {
					const now = performance.now();
					const after = counters(holders);
					const phase = (phases[tracker.phase] ??= { ms: 0, counters: {} });
					phase.ms += Math.round(now - entered);
					for (const [key, change] of Object.entries(moved(mark, after))) {
						phase.counters[key] = (phase.counters[key] ?? 0) + change;
					}
					const readsAfter = plain(storage.reads);
					const read = readsSince(readsMark, readsAfter);
					const reads = (phase.reads ??= plain(undefined));
					for (const key of Object.keys(read) as (keyof ViewReads)[]) reads[key] += read[key];
					readsMark = readsAfter;
					mark = after;
					entered = now;
					tracker.phase = next;
				};
				tracker.enter = enter;
				const peakBefore = maxRssMiB();
				const violationsBefore = netViolations.length;
				const subprocessesBefore = subprocesses().length;
				const probesBefore = capabilityProbes.length;
				tracker.active = true;
				tracker.phase = "open";
				const loadsBefore = { ...SessionManager.transcriptLoads };
				let manager: SessionManager | undefined;
				let session: AgentSession | undefined;
				const bank = new FakeBank();
				// The bank keeps the document text, and every operation a write sent before this process (the writes the
				// session's records name) reads as completed, as the real bank answers them once they ran: a resumed writer that
				// asks about the one it left open learns that it landed.
				const ask = Reflect.get(bank, "getOperation") as (
					bankId: string,
					id: string,
				) => Promise<Record<string, unknown>>;
				Reflect.set(bank, "getOperation", (bankId: string, id: string) =>
					bank.hasOperation(id)
						? ask(bankId, id)
						: Promise.resolve({ ...operationDoneFixture.response, operation_id: id, id, status: "completed" }),
				);
				const probe = {
					ok: 0,
					needsQuery: 0,
					pastBound: {} as Record<string, string>,
					refused: {} as Record<string, string>,
				};
				let hindsight: Record<string, unknown> = { installed: false };
				const hooksWithoutReducer: string[] = [];
				const reboundIds: string[] = [];
				let declarations: Record<string, unknown> | null = null;
				let openRefusal: string | null = null;
				let admission: string | null = null;
				let openRss = { rssMiB: 0, newPeakMiB: 0 };
				try {
					manager = await SessionManager.open(work, sessionsDir, storage, {
						suppressBreadcrumb: true,
						initialCwd: cwd,
					});
					// A pod resumes under OMP_SESSION_EXCLUSIVE=1, so the launcher's open reads the session's transfer marker
					// before anything else (main.ts, `forkIfMovedAwayUnlessExclusive`), loading the history if it must.
					const opened = manager;
					await opened.withHistory(() => opened.readReducer(sessionFactsReducer).transfer);
					openRss = { rssMiB: rssMiB(), newPeakMiB: maxRssMiB() - peakBefore };
					current = manager;
					enter("refusal");
					if (way === "partial" && manager.isHistoryLoaded())
						openRefusal = await tailRefusal(storage, work, build.sessionId);
					const held = manager.getEntry(compaction.id);
					if (way === "partial" && !manager.isHistoryLoaded() && held?.type === "compaction" && held.resume) {
						admission = admissionRefusal(held.resume, reducers);
					}
					enter("probe");
					// Each reducer's own read with no query, before any reader ran: which states answer from the record.
					if (!manager.isHistoryLoaded()) {
						for (const reducer of reducers) {
							try {
								manager.readReducer(reducer as never, undefined as never);
								probe.ok++;
							} catch (error) {
								if (!(error instanceof SessionHistoryNotLoadedError)) {
									probe.needsQuery++;
									continue;
								}
								(error.pastBound ? probe.pastBound : probe.refused)[reducer.id] = refusalOf(
									error.message,
								).what.slice(0, 200);
							}
						}
					}
					tracker.fenceMark = { ...SessionManager.historyFenceHits.byOperation };
					enter("sdk");
					const authStorage = createInMemoryAuthStorage();
					({ session } = await bounded(
						"createAgentSession",
						createAgentSession({
							cwd,
							agentDir,
							disableExtensionDiscovery: true,
							promptTemplates: [],
							slashCommands: [],
							enableMCP: false,
							enableLsp: false,
							skipPythonPreflight: true,
							authStorage,
							modelRegistry: new ModelRegistry(authStorage, modelsFile),
							settings: Settings.instance,
							contextFiles: [],
							skills: [],
							preloadedExtensionPaths: PLUGINS.map(file => ({ path: file, scope: "explicit" as const })),
							extensions: [standIn],
							sessionManager: manager,
						}),
					));
					// The runner loads the older entries before `session_start` for an extension that has an identity hook and
					// declares no reducer. pi-shared registers a plugin's reducers once per process, so this process's later loads
					// of a plugin declare none, where a pod's one load of it declares them: such a load gets the ids its first
					// load declared. Any other extension of that kind is named.
					const loaded: unknown = Reflect.get(Object(session.extensionRunner), "extensions");
					for (const extension of Array.isArray(loaded) ? loaded : []) {
						const handlers: unknown = Reflect.get(Object(extension), "handlers");
						const ids: unknown = Reflect.get(Object(extension), "sessionReducerIds");
						const where = String(Reflect.get(Object(extension), "path") ?? "?");
						const identity =
							handlers instanceof Map &&
							["session_start", "session_switch", "session_branch"].some(type => handlers.has(type));
						if (!identity || (ids instanceof Set && ids.size > 0)) continue;
						const declared = plugins.owned.get(where);
						if (declared && declared.size > 0) {
							Reflect.set(Object(extension), "sessionReducerIds", new Set(declared));
							reboundIds.push(path.basename(where));
						} else {
							hooksWithoutReducer.push(where.replaceAll(PACKAGE_ROOT, ""));
						}
					}
					// A record is admitted only under the declarations it was built under: whether the SDK's load moved them.
					declarations = {
						reducersAsBuilt: sessionReducersDigest() === build.digest,
						rulesAsBuilt: carryRulesDigest() === build.rules,
						identitiesMoved: sessionReducerIdentities()
							.filter(identity => identitiesAtStart.get(identity.id) !== JSON.stringify(identity))
							.map(identity => identity.id),
					};
					enter("session_start");
					await bounded(
						"session_start",
						initializeExtensions(session, {
							mode: "rpc",
							reportSendError: (action, error) =>
								errors.push(`send ${String(action)}: ${error.message.slice(0, 200)}`),
							reportRuntimeError: error => errors.push(`extension: ${String(error.error).slice(0, 200)}`),
						}),
					);
					// What `runRpcMode` does once the extensions are up: the goal controller's reconcile (a context build) and
					// settle, then the available-commands report. Then the `get_state` the Legion stream sends at startup
					// (`readRpcPromptState`): the stored prompt applied, and each session reader its answer holds.
					enter("rpc-startup");
					const rpcSession = session;
					const goals = new RpcGoalController(rpcSession, () => {});
					await bounded(
						"rpc-startup",
						goals.reconcile().then(() => goals.settled()),
					);
					await bounded("rpc-startup", buildAvailableSlashCommands(rpcSession));
					await bounded(
						"rpc-startup",
						goals.settled().then(() => readRpcPromptState(rpcSession)),
					);
					void [
						session.getQueuedMessages(),
						session.hasPendingAsyncWork(),
						session.getTodoPhases(),
						session.isFastModeEnabled(),
						session.isFastModeActive(),
						session.isSlowModeSupported(),
						session.isSlowModeEnabled(),
						session.getSlowModeScope(),
						session.getUsageLimitState(),
						session.messages.length,
						session.getContextUsage(),
						session.getGoalModeState(),
						session.sessionName,
						session.sessionFile,
					];
					enter("memory-start");
					// The SDK starts the memory backend in the background and hands back no promise for it: wait for its state.
					const memoryDeadline = performance.now() + 30_000;
					while (!session.getHindsightSessionState() && performance.now() < memoryDeadline) await Bun.sleep(20);
					const state = session.getHindsightSessionState();
					if (state) {
						// The stub bank answers every write and recall; the turn-end retain runs once, below, where it is timed.
						state.client = bank;
						state.unsubscribe?.();
					}
					enter("capture");
					captureReads(manager, session, reducers, "open");
					// A cooldown the session recorded that still runs at the resume makes the first request wait for its end (the
					// route hook answers `wait`); the pod waits it out. The replay moves its clock past the end instead and
					// reports the wait it skipped.
					try {
						const now = Date.now();
						for (const { data } of manager.readReducer(sessionFactsReducer).cooldowns) {
							cooldownWaitMs = Math.max(cooldownWaitMs, data.untilMs - now);
						}
					} catch (error) {
						if (!(error instanceof SessionHistoryNotLoadedError)) throw error;
					}
					if (cooldownWaitMs > 0) {
						clockShift += cooldownWaitMs + 1_000;
						setClock();
					}
					enter("prompt");
					await bounded("prompt", session.prompt(PROMPT));
					enter("append");
					// RSS before the append and its peak during it, sampled every 50 ms from this process, outside the product.
					const rssBefore = rssMiB();
					let rssPeak = rssBefore;
					const sampler = setInterval(() => {
						rssPeak = Math.max(rssPeak, rssMiB());
					}, 50);
					try {
						if (state) await bounded("append", state.maybeRetainOnAgentEnd());
					} finally {
						clearInterval(sampler);
						rssPeak = Math.max(rssPeak, rssMiB());
					}
					hindsight = {
						installed: state !== undefined,
						// The scope the resumed append writes to, as the state builds it, against the session's newest recorded one.
						scopeMatches: state
							? JSON.stringify([
									"hindsight",
									hindsightRecordedServer(state.config),
									state.bankId,
									state.retainTags ?? [],
								]) === newestScope
							: null,
						retains: bank.requests.length,
						updateModes: bank.requests.map(request => request.updateMode ?? "none"),
						recalls: bank.recallRequests.length,
						operationReads: bank.operationReads.map(read => read.status),
						// Each retain the bank received: its update mode, document and operation, and the bank-config reads.
						retainsReceived: bank.requests.map(request => ({
							updateMode: request.updateMode ?? "none",
							documentId: request.documentId,
							operationId: request.operationId,
						})),
						bankConfigReads: bank.bankConfigReads.length,
						appendRssBeforeMiB: rssBefore,
						appendRssPeakMiB: rssPeak,
					};
					enter("capture");
					captureReads(manager, session, reducers, "turn");
					keep("turn:request", tracker.requests[0]);
					keep(
						"turn:recall",
						bank.recallRequests.map(({ seq: _seq, ...request }) => request),
					);
					keep(
						"turn:retains",
						bank.requests.map(({ seq: _seq, ...request }) => request),
					);
					keep(
						"turn:written",
						storage.appended.map(line => JSON.parse(line) as unknown),
					);
					// The Hindsight append markers each way wrote, entity union included: at a comparison stop they must match.
					keep(
						"turn:markers",
						storage.appended
							.map(line => JSON.parse(line) as { type?: string; customType?: string })
							.filter(
								entry =>
									entry.type === "custom" &&
									(entry.customType === "hindsight_append" || entry.customType === "hindsight_append_pending"),
							),
					);
				} catch (error) {
					errors.push(`${tracker.phase}: ${String(error).slice(0, 400)}`);
				}
				enter("dispose");
				try {
					if (session) await bounded("dispose", session.dispose());
					await manager?.close();
				} catch (error) {
					errors.push(`dispose: ${String(error).slice(0, 300)}`);
				}
				enter("done");
				tracker.active = false;
				current = undefined;
				storage.release();
				clearInterval(ticker);
				restoreIds();
				setSystemTime();
				if (!artifactsExisted) fs.rmSync(artifacts, { recursive: true, force: true });

				const total = moved(first, counters(holders));
				const prefixed = (prefix: string) =>
					Object.fromEntries(
						Object.entries(total)
							.filter(([key]) => key.startsWith(prefix))
							.map(([key, value]) => [key.slice(prefix.length), value]),
					);
				// The fences of the product's own reads: the probe's and the captures' reads are this tool's.
				const fences: Record<string, Record<string, number>> = {};
				for (const [phase, { counters: changes }] of Object.entries(phases)) {
					if (phase === "probe" || phase === "capture") continue;
					for (const [key, change] of Object.entries(changes)) {
						if (!key.startsWith("SessionManager.historyFenceHits.byOperation.")) continue;
						const { reducer, what } = refusalOf(key.slice("SessionManager.historyFenceHits.byOperation.".length));
						const by = (fences[`${reducer}: ${what}`] ??= {});
						by[phase] = (by[phase] ?? 0) + change;
					}
				}
				const append = tracker.windows.filter(read => read.phase === "append");
				// The resumed session's first append pays once for what the record does not hold of its document: a bounded
				// stream of the claimed stretch before the cut, or a whole read (a reducer's fallback, or a history load).
				const appendLoads = tracker.loads.filter(load => load.phase === "append");
				const appendWhole = {
					reads:
						appendLoads.length +
						append.reduce((sum, read) => sum + Object.values(read.fallbacks).reduce((a, b) => a + b, 0), 0),
					bytes:
						append.reduce((sum, read) => sum + read.wholeBytes, 0) +
						(tracker.loads[0]?.phase === "append" ? tracker.preCut.inLoads : 0),
				};
				const claimStreamBytes = append.reduce((sum, read) => sum + read.boundedBytes, 0);
				const firstAppend = {
					cost:
						appendWhole.reads > 0 || appendWhole.bytes > 0
							? "whole read"
							: claimStreamBytes > 0
								? "claim stream"
								: append.some(read => read.reads.streamBytes > 0)
									? "after the cut only"
									: "none",
					claimStreamBytes,
					wholeReads: appendWhole.reads,
					wholeBytes: appendWhole.bytes,
					streamedBytes: append.reduce((sum, read) => sum + read.reads.streamBytes, 0),
					ms: phases.append?.ms ?? 0,
					rssBeforeMiB: Number(hindsight.appendRssBeforeMiB ?? 0),
					rssPeakMiB: Number(hindsight.appendRssPeakMiB ?? 0),
					newPeakMiB: Math.max(
						0,
						...append.map(read => read.newPeakMiB),
						...appendLoads.map(load => load.newPeakMiB ?? 0),
					),
				};
				const open =
					SessionManager.transcriptLoads.partial > loadsBefore.partial
						? "partial"
						: SessionManager.transcriptLoads.full > loadsBefore.full
							? "full"
							: "none";
				// Every whole-session read the partial run makes, by kind: the open's (an open by the full path, or a fence or
				// hook load while the session opens), a history load into the partly opened session after the open, a
				// reducer's own whole read after its bounded read refused, a load a clock or digest guard started after a
				// partial open, and a load the replay's own probe or captures started. A stream of a stored stretch is bounded
				// by its byte limit and is counted apart, in `streams`. The full run is the reference and counts none.
				const loadKind = (load: HistoryLoad): WholeRead["kind"] =>
					load.reason !== null && Object.hasOwn(GUARD_LOADS, load.reason)
						? "guard-load"
						: Object.hasOwn(HARNESS_PHASES, load.phase)
							? "harness-load"
							: Object.hasOwn(OPEN_PHASES, load.phase)
								? "open"
								: "history-load";
				const pre = tracker.preCut;
				const wholeReads: WholeRead[] | null =
					way === "full"
						? null
						: [
								...(open === "full"
									? [
											{
												kind: "open" as const,
												phase: "open",
												reducer: null,
												operation: "open by the full path",
												cause: openRefusal ?? "not found",
												bytes: pre.openOther + pre.openWindow,
												ms: phases.open?.ms ?? 0,
												...openRss,
											},
										]
									: []),
								...tracker.loads.map((load, at) => {
									const fenced = Object.keys(load.after);
									return {
										kind: loadKind(load),
										phase: load.phase,
										reducer: fenced.length > 0 ? fenced.map(key => key.split(": ")[0]).join("; ") : null,
										operation:
											fenced.length > 0
												? fenced.join("; ")
												: load.reason?.endsWith("hook without a reducer")
													? hooksWithoutReducer.join("; ")
													: load.caller,
										cause: load.reason ?? `no reason, from ${load.caller}`,
										// A manager loads its history once: every pre-cut byte read under a load is the first one's.
										bytes: at === 0 ? pre.inLoads : 0,
										ms: load.ms ?? 0,
										rssMiB: load.rssMiB ?? 0,
										newPeakMiB: load.newPeakMiB ?? 0,
									};
								}),
								...tracker.windows
									.filter(read => !Object.hasOwn(HARNESS_PHASES, read.phase))
									.flatMap(read => {
										const causes = Object.keys(read.fallbacks);
										if (causes.length === 0 && read.wholeBytes > 0)
											causes.push("streamed past its bound with no counted fallback");
										return causes.map((cause, at) => ({
											kind: "reducer" as const,
											phase: read.phase,
											reducer: read.reducer,
											operation: read.query,
											cause,
											bytes: at === 0 ? read.wholeBytes : 0,
											ms: read.ms,
											rssMiB: read.rssMiB,
											newPeakMiB: read.newPeakMiB,
										}));
									}),
								// Any other read of pre-cut bytes is a whole read of the operation that started it.
								...Object.values(pre.other).map(read => ({
									kind: "pre-cut-read" as const,
									phase: read.phase,
									reducer: null,
									operation: read.caller,
									cause: `${read.reads} ${read.how} read(s) of pre-cut bytes`,
									bytes: read.bytes,
									ms: 0,
									rssMiB: 0,
									newPeakMiB: 0,
								})),
							];
				// The pre-cut reads that are not whole reads: the open's header and first window, one-line range reads of
				// lines a reducer's state names, and Hindsight's bounded stream.
				const exceptedReads = {
					openWindowBytes: open === "full" ? 0 : pre.openWindow,
					namedLines: pre.namedLines,
					boundedStreamBytes: tracker.windows.reduce((sum, read) => sum + read.boundedBytes, 0),
					harnessBytes: pre.harness,
				};
				// Every load of entries before the cut the manager counted, against those seen above: a load or whole read
				// that started where this tool does not look shows here.
				const sum = (values: Iterable<number>) => [...values].reduce((a, b) => a + b, 0);
				const untracked = {
					loads:
						(total["SessionManager.transcriptLoads.history"] ?? 0) -
						tracker.loads.filter(load => !load.error).length,
					fallbacks:
						sum(Object.values(prefixed("SessionManager.historyFallbacks."))) -
						tracker.loads.filter(load => load.reason !== null).length -
						sum(tracker.windows.map(read => sum(Object.values(read.fallbacks)))),
				};
				// Each whole read past a bound, with the kind of dropped key it asked about where it asked about one: a reducer's
				// own read by its refusal reason, a history load by the fences met before it (`reducer: what`).
				const pastBound = (wholeReads ?? [])
					.filter(read => read.kind === "reducer" || read.kind === "history-load" || read.kind === "open")
					.map(read => {
						const asked =
							read.kind === "reducer"
								? [refusalOf(read.cause)]
								: read.operation.split("; ").flatMap(key => {
										const at = key.indexOf(": ");
										return at === -1 ? [] : [{ reducer: key.slice(0, at), what: key.slice(at + 2) }];
									});
						const classes = asked.map(({ reducer, what }) => droppedKeyClass(reducer, what));
						return {
							class: classes.find(kind => kind !== null) ?? null,
							kind: read.kind,
							phase: read.phase,
							reducer: read.reducer,
							what: asked.length > 0 ? asked.map(({ what }) => what).join("; ") : read.operation,
							cause: read.cause,
							bytes: read.bytes,
							ms: read.ms,
							rssMiB: read.rssMiB,
							newPeakMiB: read.newPeakMiB,
						};
					});
				const productCounter = (key: string) =>
					Object.entries(phases)
						.filter(([name]) => !Object.hasOwn(HARNESS_PHASES, name))
						.reduce((sum, [, phase]) => sum + (phase.counters[key] ?? 0), 0);
				const textReads = {
					bodies: productCounter("MemoryTranscript.memoryTranscriptTextReads.bodies"),
					bytes: productCounter("MemoryTranscript.memoryTranscriptTextReads.bytes"),
					ms: Math.round(productCounter("MemoryTranscript.textReadTime.ms")),
				};
				const newMarkers = storage.appended
					.filter(line => line.includes('"customType":"hindsight_append"'))
					.map(line => Buffer.byteLength(line, "utf8"));
				const row = {
					mode: "resume",
					way,
					// The full run is the reference the partial run's answers compare to; it counts no read.
					reference: way === "full",
					k: compaction.k,
					compactionId: compaction.id,
					prefixBytes: end,
					prefixEntries,
					record: {
						outcome: compaction.outcome,
						cause: compaction.cause,
						bytes: compaction.recordBytes,
						idsBytes: compaction.idsBytes,
						statesBytes: compaction.statesBytes,
						carriedBytes: compaction.carriedBytes,
						tailBytes: compaction.cutStart === null ? null : end - compaction.cutStart,
						cardTimes: compaction.cardTimes,
						base: compaction.base,
						rebuiltBy: compaction.rebuiltBy,
						memoryUnsure: compaction.memoryUnsure,
					},
					open,
					pastBound,
					droppedKeyLoads: pastBound.filter(read => read.class !== null).length,
					textReads,
					openRefusal,
					admission,
					probe,
					hooksWithoutReducer,
					reboundIds,
					declarations,
					phasesMs: Object.fromEntries(Object.entries(phases).map(([name, phase]) => [name, phase.ms])),
					cooldownWaitMs: Math.max(0, cooldownWaitMs),
					clockMoveMs: clockShift,
					fences,
					fallbacks: prefixed("SessionManager.historyFallbacks."),
					wholeReads,
					untracked,
					exceptedReads,
					// The partial open's walk back from the end: its header and every window it read up to the one holding its
					// first kept entry. Excepted, not a whole read; a walk that turns the open full is the open's whole read.
					openWalk:
						open === "partial" ? { bytes: pre.openWindow + pre.openOther, ms: phases.open?.ms ?? 0 } : null,
					streams: prefixed("SessionManager.reducerStreams."),
					// Exact range reads of the lines a record names (the stored-prompt restore, older memory bodies) are not
					// whole reads: their count and bytes, by phase of the product's own reads.
					rangeReads: Object.fromEntries(
						Object.entries(phases)
							.filter(([name, phase]) => !Object.hasOwn(HARNESS_PHASES, name) && (phase.reads?.ranges ?? 0) > 0)
							.map(([name, phase]) => [name, { ranges: phase.reads!.ranges, bytes: phase.reads!.rangeBytes }]),
					),
					netViolations: netViolations.slice(violationsBefore),
					// Subprocesses the stop started (each ran under run.sh's refusing proxy settings), and capability probes.
					subprocesses: subprocesses().slice(subprocessesBefore),
					capabilityProbes: capabilityProbes.slice(probesBefore),
					loads: tracker.loads,
					windows: tracker.windows,
					getEntryFences: tracker.entryFences,
					readerRuns: tracker.readerRuns,
					readersMissing: missingReaders(tracker.readerRuns),
					// What the Dispatch stand-in listed: the recorded items, and the invented targeted message (harness input).
					dispatchAnswers: { recorded: tracker.answersItems.length, invented: tracker.inventTarget },
					cards: compaction.cards,
					// The readers pi-envoy runs only on a condition: takes where Dispatch lists a targeted message (the
					// comparison stops, where the stand-in invents one), card times wherever the first request carries a card.
					readerAssertions: {
						[CONDITIONAL_READERS.takes]:
							ways.length === 1
								? "not applicable: no targeted message listed"
								: productRan(tracker.readerRuns, CONDITIONAL_READERS.takes)
									? "ran"
									: "did not run",
						[CONDITIONAL_READERS.cardTimes]:
							compaction.cards === 0
								? "not applicable: the first request holds no card"
								: productRan(tracker.readerRuns, CONDITIONAL_READERS.cardTimes)
									? "ran"
									: "did not run",
					},
					hindsight: {
						...hindsight,
						appendMs: append.reduce((sum, read) => sum + read.ms, 0),
						appendWindows: append.length,
						appendRanges: append.reduce((sum, read) => sum + read.reads.ranges, 0),
						appendRangeBytes: append.reduce((sum, read) => sum + read.reads.rangeBytes, 0),
						appendStreamedBytes: append.reduce((sum, read) => sum + read.reads.streamBytes, 0),
						// The manager's own count of the stored stretches it streamed to readers during the append.
						appendReducerStreams: Object.fromEntries(
							Object.entries(phases.append?.counters ?? {})
								.filter(([key]) => key.startsWith("SessionManager.reducerStreams."))
								.map(([key, value]) => [key.slice("SessionManager.reducerStreams.".length), value]),
						),
						appendWholeReads: append.reduce(
							(sum, read) => sum + Object.values(read.fallbacks).reduce((a, b) => a + b, 0),
							0,
						),
						mismatches: Object.entries(tracker.logs)
							.filter(([key]) => key.includes("window disagrees"))
							.reduce((sum, [, count]) => sum + count, 0),
						newMarkers: newMarkers.length,
						newMarkerMaxBytes: Math.max(0, ...newMarkers),
						appendNewPeakMiB: Math.max(0, ...append.map(read => read.newPeakMiB)),
						newMarkerTotalBytes: newMarkers.reduce((sum, bytes) => sum + bytes, 0),
						firstAppend,
					},
					timeline: tracker.timeline.filter(event => event.ms === null || event.ms >= 200),
					viewReads: storage.reads,
					viewWrites: { appendedLines: storage.appended.length, ...storage.rewrites },
					counters: total,
					logs: tracker.logs,
					errors,
					rssMiB: rssMiB(),
					newPeakMiB: maxRssMiB() - peakBefore,
					maxRssMiB: maxRssMiB(),
				};
				answersByWay[way] = tracker.answers;
				tracker.answers = {};
				rows.push(row);
				console.log(JSON.stringify(row));
				if (rowsFile) fs.appendFileSync(rowsFile, `${JSON.stringify(row)}\n`);
				Bun.gc(true);
				guardRss(`resume ${compaction.k} ${way}`);
			}
			if (ways.length > 1) {
				const row = {
					mode: "compare",
					k: compaction.k,
					...compareAnswers(answersByWay.partial!, answersByWay.full!),
				};
				console.log(JSON.stringify(row));
				if (rowsFile) fs.appendFileSync(rowsFile, `${JSON.stringify(row)}\n`);
			}
		}

		type WholeTotal = { count: number; bytes: number; totalMs: number; maxMs: number; maxNewPeakMiB: number };
		const exceptedTotals = { openWindowBytes: 0, namedLineReads: 0, namedLineBytes: 0, boundedStreamBytes: 0 };
		const openWalkTotals = { stops: 0, bytes: 0, maxBytes: 0, maxMs: 0 };
		const wholeTotals: Partial<Record<WholeRead["kind"], Record<string, WholeTotal>>> = {};
		/** Why the run fails, by stop: each is a measurement this run cannot stand behind. */
		const failures: string[] = [];
		const streamTotals: Record<string, number> = {};
		let maxStreamBytes = 0;
		const rangeTotals = { ranges: 0, bytes: 0, maxBytesPerStop: 0 };
		const violations: string[] = [];
		const subprocessTotals: Record<string, number> = {};
		let probeTotal = 0;
		/** The recorded cooldowns each stop's first request would have waited out, by compaction, in ms. */
		const cooldownWaits: Record<string, number> = {};
		const fenceTotals: Record<string, number> = {};
		const pastBoundProbe: Record<string, number> = {};
		const entryFences: Record<string, number> = {};
		const outcomes: Record<string, number> = {};
		const opens: Record<string, number> = {};
		type PastBoundTotal = { count: number; bytes: number; totalMs: number; maxMs: number; maxNewPeakMiB: number };
		/** Reads past a bound by dropped-key class, then by reducer and what it asked. */
		const pastBoundTotals: Record<string, Record<string, PastBoundTotal>> = {};
		const droppedKeys = { loads: 0, stops: [] as number[] };
		const textTotals = { bodies: 0, bytes: 0, ms: 0, maxBodiesPerStop: 0, maxMsPerStop: 0 };
		let errors = 0;
		const append = {
			retains: 0,
			totalMs: 0,
			maxMs: 0,
			windows: 0,
			ranges: 0,
			rangeBytes: 0,
			streamedBytes: 0,
			maxStreamedBytes: 0,
			wholeReads: 0,
			mismatches: 0,
			newMarkerMaxBytes: 0,
		};
		let maxResumeMs = 0;
		const firstAppends = {
			byCost: {} as Record<string, number>,
			stops: {} as Record<string, number[]>,
			maxClaimStreamBytes: 0,
			maxWholeBytes: 0,
			maxMs: 0,
			maxRssPeakMiB: 0,
			maxNewPeakMiB: 0,
		};
		// run.sh resumes the compactions in chunks, one process each: the summary covers every row written so far.
		const summarized: unknown[] = rowsFile
			? fs
					.readFileSync(rowsFile, "utf8")
					.split("\n")
					.filter(Boolean)
					.map(line => JSON.parse(line) as { mode?: string; way?: string; differ?: string[] })
					.filter(row => row.mode === "resume" && row.way !== "full")
			: rows;
		const appendTotals = { replaces: 0, newMarkerTotalBytes: 0, maxRssRiseMiB: 0, maxRssPeakMiB: 0 };
		const compared = rowsFile
			? fs
					.readFileSync(rowsFile, "utf8")
					.split("\n")
					.filter(Boolean)
					.map(line => JSON.parse(line) as { mode?: string; k?: number; differ?: string[] })
					.filter(row => row.mode === "compare")
			: [];
		const differing: Record<string, number[]> = {};
		for (const row of compared) for (const reader of row.differ ?? []) (differing[reader] ??= []).push(row.k ?? 0);
		// The conditional readers, both ways, wherever their condition held: one that did not run fails the run.
		const readerAssertions: Record<string, unknown> = {};
		const assertionFailures: string[] = [];
		if (rowsFile) {
			for (const line of fs.readFileSync(rowsFile, "utf8").split("\n").filter(Boolean)) {
				const row = JSON.parse(line) as { mode?: string; k?: number; way?: string; readerAssertions?: unknown };
				if (row.mode !== "resume" || typeof row.readerAssertions !== "object" || row.readerAssertions === null)
					continue;
				readerAssertions[`${row.k} ${row.way}`] = row.readerAssertions;
				for (const [reader, verdict] of Object.entries(row.readerAssertions)) {
					if (verdict === "did not run") assertionFailures.push(`k=${row.k} ${row.way}: ${reader} did not run`);
				}
			}
		}
		const missing: Record<string, number> = {};
		// The append writes to the session's newest recorded scope, or it measures another scope's first write.
		const scopeMismatches: number[] = [];
		for (const row of summarized as {
			k?: number;
			readersMissing?: string[];
			hindsight?: { scopeMatches?: boolean | null };
		}[]) {
			for (const reader of row.readersMissing ?? []) missing[reader] = (missing[reader] ?? 0) + 1;
			if (row.hindsight?.scopeMatches === false) scopeMismatches.push(row.k ?? 0);
		}
		// The answers the comparison stops must give byte for byte: the recall requests, the retains, the first request,
		// and the append markers written. A marker that differs fails the run.
		const exactAtStops = Object.fromEntries(
			["turn:recall", "turn:retains", "turn:request", "turn:markers"].map(reader => [
				reader,
				differing[reader] ?? [],
			]),
		);
		for (const k of differing["turn:markers"] ?? [])
			assertionFailures.push(`k=${k}: the append markers the two ways wrote differ`);
		for (const row of summarized as Array<{
			record: { outcome: string; bytes: number | null };
			open: string;
			k: number;
			wholeReads: WholeRead[] | null;
			untracked: { loads: number; fallbacks: number };
			streams: Record<string, number>;
			rangeReads: Record<string, { ranges: number; bytes: number }>;
			exceptedReads: {
				openWindowBytes: number;
				namedLines: { reads: number; bytes: number };
				boundedStreamBytes: number;
			};
			netViolations: string[];
			subprocesses: string[];
			capabilityProbes: string[];
			fences: Record<string, Record<string, number>>;
			probe: { pastBound: Record<string, string> };
			getEntryFences: Record<string, number>;
			phasesMs: Record<string, number>;
			hindsight: Record<string, number>;
			errors: string[];
		}>) {
			outcomes[row.record.outcome] = (outcomes[row.record.outcome] ?? 0) + 1;
			opens[row.open] = (opens[row.open] ?? 0) + 1;
			errors += row.errors.length;
			maxResumeMs = Math.max(
				maxResumeMs,
				Object.values(row.phasesMs).reduce((a, b) => a + b, 0),
			);
			const { hindsight } = row;
			append.retains += hindsight.retains ?? 0;
			append.totalMs += hindsight.appendMs ?? 0;
			append.maxMs = Math.max(append.maxMs, hindsight.appendMs ?? 0);
			append.windows += hindsight.appendWindows ?? 0;
			append.ranges += hindsight.appendRanges ?? 0;
			append.rangeBytes += hindsight.appendRangeBytes ?? 0;
			append.streamedBytes += hindsight.appendStreamedBytes ?? 0;
			append.maxStreamedBytes = Math.max(append.maxStreamedBytes, hindsight.appendStreamedBytes ?? 0);
			append.wholeReads += hindsight.appendWholeReads ?? 0;
			append.mismatches += hindsight.mismatches ?? 0;
			append.newMarkerMaxBytes = Math.max(append.newMarkerMaxBytes, hindsight.newMarkerMaxBytes ?? 0);
			appendTotals.newMarkerTotalBytes += hindsight.newMarkerTotalBytes ?? 0;
			appendTotals.maxRssRiseMiB = Math.max(
				appendTotals.maxRssRiseMiB,
				(hindsight.appendRssPeakMiB ?? 0) - (hindsight.appendRssBeforeMiB ?? 0),
			);
			appendTotals.maxRssPeakMiB = Math.max(appendTotals.maxRssPeakMiB, hindsight.appendRssPeakMiB ?? 0);
			const modes: unknown = Reflect.get(hindsight, "updateModes");
			if (Array.isArray(modes)) appendTotals.replaces += modes.filter(mode => mode === "replace").length;
			const first: unknown = Reflect.get(hindsight, "firstAppend");
			if (first && typeof first === "object") {
				const cost = first as {
					cost: string;
					claimStreamBytes: number;
					wholeBytes: number;
					ms: number;
					rssPeakMiB: number;
					newPeakMiB: number;
				};
				firstAppends.byCost[cost.cost] = (firstAppends.byCost[cost.cost] ?? 0) + 1;
				if (cost.cost !== "none") firstAppends.stops[cost.cost] = [...(firstAppends.stops[cost.cost] ?? []), row.k];
				firstAppends.maxClaimStreamBytes = Math.max(firstAppends.maxClaimStreamBytes, cost.claimStreamBytes);
				firstAppends.maxWholeBytes = Math.max(firstAppends.maxWholeBytes, cost.wholeBytes);
				firstAppends.maxMs = Math.max(firstAppends.maxMs, cost.ms);
				firstAppends.maxRssPeakMiB = Math.max(firstAppends.maxRssPeakMiB, cost.rssPeakMiB);
				firstAppends.maxNewPeakMiB = Math.max(firstAppends.maxNewPeakMiB, cost.newPeakMiB);
			}
			for (const read of row.wholeReads ?? []) {
				const key = `${read.reducer ?? "-"} | ${read.operation} | ${read.cause}`;
				const total = ((wholeTotals[read.kind] ??= {})[key] ??= {
					count: 0,
					bytes: 0,
					totalMs: 0,
					maxMs: 0,
					maxNewPeakMiB: 0,
				});
				total.bytes += read.bytes;
				// A clock or digest guard's load after a partial open, and a load the replay's own reads started.
				if (read.kind === "guard-load" || read.kind === "harness-load")
					failures.push(`k=${row.k} ${read.kind}: ${key}`);
				total.count++;
				total.totalMs += read.ms;
				total.maxMs = Math.max(total.maxMs, read.ms);
				total.maxNewPeakMiB = Math.max(total.maxNewPeakMiB, read.newPeakMiB);
			}
			for (const [key, value] of Object.entries(row.streams)) streamTotals[key] = (streamTotals[key] ?? 0) + value;
			exceptedTotals.openWindowBytes += row.exceptedReads.openWindowBytes;
			exceptedTotals.namedLineReads += row.exceptedReads.namedLines.reads;
			exceptedTotals.namedLineBytes += row.exceptedReads.namedLines.bytes;
			exceptedTotals.boundedStreamBytes += row.exceptedReads.boundedStreamBytes;
			const walk: unknown = Reflect.get(row, "openWalk");
			if (walk && typeof walk === "object") {
				const { bytes, ms } = walk as { bytes: number; ms: number };
				openWalkTotals.stops++;
				openWalkTotals.bytes += bytes;
				openWalkTotals.maxBytes = Math.max(openWalkTotals.maxBytes, bytes);
				openWalkTotals.maxMs = Math.max(openWalkTotals.maxMs, ms);
			}
			maxStreamBytes = Math.max(maxStreamBytes, row.streams.bytes ?? 0);
			let stopRangeBytes = 0;
			for (const read of Object.values(row.rangeReads)) {
				rangeTotals.ranges += read.ranges;
				stopRangeBytes += read.bytes;
			}
			rangeTotals.bytes += stopRangeBytes;
			rangeTotals.maxBytesPerStop = Math.max(rangeTotals.maxBytesPerStop, stopRangeBytes);
			violations.push(...row.netViolations);
			for (const program of row.subprocesses) subprocessTotals[program] = (subprocessTotals[program] ?? 0) + 1;
			probeTotal += row.capabilityProbes.length;
			if (row.untracked.loads !== 0 || row.untracked.fallbacks !== 0) {
				failures.push(`k=${row.k} loads or whole reads this tool did not see: ${JSON.stringify(row.untracked)}`);
			}
			const waited: unknown = Reflect.get(row, "cooldownWaitMs");
			if (typeof waited === "number" && waited > 0) cooldownWaits[String(Reflect.get(row, "k"))] = waited;
			for (const [fence, byPhase] of Object.entries(row.fences)) {
				for (const [phase, count] of Object.entries(byPhase)) {
					fenceTotals[`${phase} | ${fence}`] = (fenceTotals[`${phase} | ${fence}`] ?? 0) + count;
				}
			}
			for (const reducer of Object.keys(row.probe.pastBound))
				pastBoundProbe[reducer] = (pastBoundProbe[reducer] ?? 0) + 1;
			for (const [key, count] of Object.entries(row.getEntryFences))
				entryFences[key] = (entryFences[key] ?? 0) + count;
			const past: unknown = Reflect.get(row, "pastBound");
			const reads = Array.isArray(past)
				? (past as Array<{
						class: string | null;
						reducer: string | null;
						what: string;
						bytes: number;
						ms: number;
						newPeakMiB: number;
					}>)
				: [];
			let dropped = 0;
			for (const read of reads) {
				const kind = read.class ?? "not a dropped key";
				const total = ((pastBoundTotals[kind] ??= {})[`${read.reducer ?? "-"} | ${read.what}`] ??= {
					count: 0,
					bytes: 0,
					totalMs: 0,
					maxMs: 0,
					maxNewPeakMiB: 0,
				});
				total.count++;
				total.bytes += read.bytes;
				total.totalMs += read.ms;
				total.maxMs = Math.max(total.maxMs, read.ms);
				total.maxNewPeakMiB = Math.max(total.maxNewPeakMiB, read.newPeakMiB);
				if (read.class !== null) dropped++;
			}
			droppedKeys.loads += dropped;
			if (dropped > 0) droppedKeys.stops.push(row.k);
			const text: unknown = Reflect.get(row, "textReads");
			if (text && typeof text === "object") {
				const { bodies, bytes, ms } = text as { bodies: number; bytes: number; ms: number };
				textTotals.bodies += bodies;
				textTotals.bytes += bytes;
				textTotals.ms += ms;
				textTotals.maxBodiesPerStop = Math.max(textTotals.maxBodiesPerStop, bodies);
				textTotals.maxMsPerStop = Math.max(textTotals.maxMsPerStop, ms);
			}
		}
		const recordBytes = build.compactions.flatMap(row => (row.recordBytes === null ? [] : [row.recordBytes]));
		const buildCauses: Record<string, number> = {};
		for (const row of build.compactions) {
			const kind =
				row.base === "previous"
					? "on the previous record"
					: row.base === "every entry"
						? "from every entry"
						: "on an older record";
			buildCauses[kind] = (buildCauses[kind] ?? 0) + 1;
		}
		const loadsPerResume = summarized.length === 0 ? 0 : droppedKeys.loads / summarized.length;
		console.log(
			JSON.stringify({
				mode: "summary",
				sessionId: build.sessionId,
				reducersChanged,
				compactions: build.compactions.length,
				resumed: summarized.length,
				records: outcomes,
				maxRecordBytes: Math.max(0, ...recordBytes),
				maxIdsBytes: Math.max(0, ...build.compactions.map(row => row.idsBytes ?? 0)),
				opens,
				wholeReads: wholeTotals,
				streams: { ...streamTotals, maxBytesPerStop: maxStreamBytes },
				rangeReads: rangeTotals,
				exceptedReads: exceptedTotals,
				openWalk: openWalkTotals,
				fences: fenceTotals,
				pastBound: pastBoundTotals,
				// Loads from keys that stay dropped, against the bound of one in twenty resumes.
				droppedKeyLoads: {
					loads: droppedKeys.loads,
					stops: droppedKeys.stops,
					resumes: summarized.length,
					loadsPerResume: Math.round(loadsPerResume * 10_000) / 10_000,
					withinOneInTwenty: loadsPerResume <= 1 / 20,
				},
				textReads: textTotals,
				buildCauses,
				rebuilds: build.compactions
					.filter(row => row.rebuiltBy !== null)
					.map(row => `k=${row.k}: ${row.rebuiltBy}`),
				recordAndCardTimes: build.compactions.map(row => [
					row.k,
					row.recordBytes,
					row.cardTimes?.storedBytes ?? null,
					row.cardTimes?.decodedBytes ?? null,
				]),
				memoryUnsureAt: build.compactions
					.filter(row => (row.memoryUnsure?.refusedUnsure ?? 0) + (row.memoryUnsure?.pendingUnsure ?? 0) > 0)
					.map(row => ({ k: row.k, ...row.memoryUnsure })),
				probePastBound: pastBoundProbe,
				getEntryFences: entryFences,
				readersMissing: missing,
				scopeMismatches,
				exactAtStops,
				compared: compared.map(row => row.k),
				differingReaders: differing,
				hindsightAppend: { ...append, ...appendTotals },
				// Each stop's first append after its resume, by what it paid once: a claim stream or a whole read.
				firstAppends,
				storedMarkers: build.markers,
				buildExactRefusals: build.exactRefusals,
				answersFlags: build.answersFlags,
				maxResumeMs,
				modelRequests,
				stubbedNetwork: network,
				netViolations: violations,
				subprocesses: subprocessTotals,
				capabilityProbes: probeTotal,
				cooldownWaits,
				failures,
				readerAssertions,
				assertionFailures,
				errors,
				maxRssMiB: maxRssMiB(),
			}),
		);
		// A request past the stand-ins could have reached a real service (the recorded scope names the production bank).
		if (violations.length > 0)
			throw new Error(`requests or connections outside the stand-ins: ${violations.join(", ")}`);
		if (failures.length > 0) throw new Error(`the resumes read what this run cannot count: ${failures.join("; ")}`);
		if (assertionFailures.length > 0) throw new Error(`readers that did not run: ${assertionFailures.join("; ")}`);
	},
	2_900_000,
);
