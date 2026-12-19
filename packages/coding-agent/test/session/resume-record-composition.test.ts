/**
 * A record built on the previous record equals the record built from every entry where a later entry needs what the
 * previous record's bound dropped. A record left out for its size marks its compaction, and a later compaction skips
 * its build only while the record it would build from every entry cannot fit, but for the growth a mark of the
 * selection or the reducer states waits for.
 */
import { afterEach, describe, expect, it, setSystemTime, spyOn } from "bun:test";
import * as fs from "node:fs";
import * as path from "node:path";
import { compactionKeptStart } from "@oh-my-pi/pi-agent-core/compaction";
import type { ToolCall } from "@oh-my-pi/pi-ai";
import { resetSettingsForTest, Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { loadExtensions } from "@oh-my-pi/pi-coding-agent/extensibility/extensions/loader";
import {
	type AppendDocumentState,
	appendClaimCount,
	appendDocumentEntities,
	appendDocumentId,
	appendOperationId,
	appendRequestText,
	findAppendState,
	HINDSIGHT_APPEND_ENTRY_TYPE,
	HINDSIGHT_APPEND_PENDING_ENTRY_TYPE,
	type HindsightAppendPendingEntryData,
	nextAppendWindow,
	persistAppendClaim,
	persistAppendMarker,
	type UnfinishedAppend,
	unfinishedAppendOf,
	uniqueEntities,
} from "@oh-my-pi/pi-coding-agent/hindsight/append-entry";
import { prepareRetentionTranscript } from "@oh-my-pi/pi-coding-agent/hindsight/content";
import {
	MNEMOPI_RETAIN_CURSOR_ENTRY_TYPE,
	memoryTranscriptReducer,
	readMemoryTranscript,
	sealMemoryTranscriptRanges,
} from "@oh-my-pi/pi-coding-agent/hindsight/memory-transcript";
import {
	cutParts,
	findUnfinishedRecord,
	fromCodes,
	nextDocumentTime,
	nextRetainWindow,
	persistRetainedThrough,
	persistRetainPending,
	retainedPosition,
	toCodes,
	unfinishedRetainOf,
} from "@oh-my-pi/pi-coding-agent/hindsight/retain-entry";
import type { AppendExtractOptions } from "@oh-my-pi/pi-coding-agent/hindsight/transcript";
import {
	MEMORY_RECALL_MESSAGE_TYPE,
	persistRecall,
	recallReducer,
} from "@oh-my-pi/pi-coding-agent/memory-backend/recall-entry";
import { registerCarryRule } from "@oh-my-pi/pi-coding-agent/session/cold-entry-policy";
import { coreSessionReducers } from "@oh-my-pi/pi-coding-agent/session/core-reducers";
import { restorableTurnReducer, turnTailReducer } from "@oh-my-pi/pi-coding-agent/session/exit-diagnostics";
import { branchFactsReducer, sessionFactsReducer } from "@oh-my-pi/pi-coding-agent/session/open-facts";
import { promptCacheReducer } from "@oh-my-pi/pi-coding-agent/session/prompt-cache-observation";
import * as resumeRecordModule from "@oh-my-pi/pi-coding-agent/session/resume-record";
import {
	buildResumeRecordCandidate,
	type ResumeRecordSource,
	readResumeRecord,
	recordWithinCap,
} from "@oh-my-pi/pi-coding-agent/session/resume-record";
import type { CompactionEntry, ResumeRecord, SessionEntry } from "@oh-my-pi/pi-coding-agent/session/session-entries";
import {
	addStoredLineTerm,
	hashedStoredLine,
	STORED_LINE_PROOF_MODULUS,
	type StoredSessionLine,
	storedLineHash,
	storedLineTerm,
} from "@oh-my-pi/pi-coding-agent/session/session-entry-ranges";
import { SessionHistoryNotLoadedError } from "@oh-my-pi/pi-coding-agent/session/session-history-error";
import { SESSION_TAIL_FIRST_WINDOW_BYTES } from "@oh-my-pi/pi-coding-agent/session/session-loader";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import * as sessionReducersModule from "@oh-my-pi/pi-coding-agent/session/session-reducers";
import {
	type AnySessionReducer,
	decodeReducerState,
	registerSessionReducer,
	type SessionReducer,
	type SessionReducerSnapshot,
	SessionReducerStateInexact,
	sessionReducerIdentities,
} from "@oh-my-pi/pi-coding-agent/session/session-reducers";
import { FileSessionStorage } from "@oh-my-pi/pi-coding-agent/session/session-storage";
import { TOOL_RESULT_PRUNE_CUSTOM_TYPE } from "@oh-my-pi/pi-coding-agent/session/tool-result-prunes";
import { usageReducer } from "@oh-my-pi/pi-coding-agent/session/session-usage";
import { todoReducer } from "@oh-my-pi/pi-coding-agent/tools/todo";
import { isRecord, stringifyDeepJson, TempDir } from "@oh-my-pi/pi-utils";
import { plainYml } from "../helpers/masker-sources";
import { entriesReader } from "./reducer-readers";
import { FENCED, onlyRecordOf, type ResumedView, resumedRead } from "./resumed-readers";

const NOW = Date.parse("2026-12-18T00:00:00Z");

afterEach(() => {
	setSystemTime();
	resetSettingsForTest();
});

function user(session: SessionManager, text: string): string {
	return session.appendMessage({ role: "user", content: text, timestamp: Date.now() });
}

function compact(session: SessionManager, summary: string): CompactionEntry {
	return session.getEntry(
		session.appendCompaction(summary, undefined, user(session, `kept ${summary}`), 10),
	) as CompactionEntry;
}

/** A newest rule over the keys an entry's `data.keys` lists, each entry in force until its `data.until`. */
function registerMultiKeyRule(): void {
	registerCarryRule("composition.multi-key", {
		rule: "newest",
		key: entry => {
			const data = entry.type === "custom" ? entry.data : undefined;
			if (typeof data !== "object" || data === null || !("keys" in data) || !Array.isArray(data.keys)) return [];
			return data.keys.filter((key): key is string => typeof key === "string");
		},
		untilField: "until",
	});
}

/** An `all` rule that takes a `composition.accepted` message only while its text starts "active:". */
function registerAcceptedRule(): void {
	registerCarryRule("composition.accepted", {
		rule: "all",
		accepts: entry =>
			entry.type === "custom_message" && typeof entry.content === "string" && entry.content.startsWith("active:"),
	});
}

/**
 * A reducer whose state keeps the body of the newest `composition.state` entry, so a large one passes the cap; the
 * entries themselves are not copied, so only the states can pass it.
 */
function registerBigStateReducer(): void {
	registerCarryRule("composition.state", "none");
	registerSessionReducer<{ body: string }, string, void>({
		id: "composition.big-state",
		version: 1,
		scope: "file",
		retains: "the body of the newest composition.state entry",
		init: () => ({ body: "" }),
		step: (state, entry) => {
			if (entry.type !== "custom" || entry.customType !== "composition.state") return;
			const body = isRecord(entry.data) ? entry.data.body : undefined;
			state.body = typeof body === "string" ? body : "";
		},
		read: state => state.body,
		validate: (state): state is { body: string } => isRecord(state) && typeof state.body === "string",
	});
}

/** A session written to a file, as the writer stores one: images as blob references, patches as records of their own. */
async function fileSession(dir: TempDir): Promise<SessionManager> {
	const session = SessionManager.create(dir.path(), dir.join("sessions"), new FileSessionStorage(), {
		suppressBreadcrumb: true,
	});
	await session.ensureOnDisk();
	return session;
}

/**
 * Writes `rules` as the secrets.yml of `agentDir` and moves the clock past the masker's refresh, which reads its
 * sources no more than once a minute.
 */
async function maskRules(agentDir: TempDir, rules: string): Promise<void> {
	await Bun.write(agentDir.join("secrets.yml"), rules);
	await Promise.resolve();
	setSystemTime(new Date(Date.now() + 60_001));
}

/** A secrets.yml rule that masks every run of 16 hex digits or more. */
const HEX_RULE = "- type: regex\n  content: '[0-9a-f]{16,}'";

/** Whether a compaction built its record or a mark of its own, rather than copying an earlier mark. */
function built(compaction: CompactionEntry): boolean {
	return compaction.resume !== undefined || compaction.resumeLeftOut?.compactionId === compaction.id;
}

/** What two builds of a record must agree on: its entry count, the ids of its copies and its decoded states. */
function shape(record: ResumeRecord | undefined) {
	return (
		record && {
			entryCount: record.entryCount,
			carried: record.carried.map(item => item.entry.id),
			states: Object.fromEntries(
				Object.keys(record.reducers.states).map(id => [id, decodeReducerState(record.reducers, id)]),
			),
		}
	);
}

/** mulberry32: a fixed sequence in [0, 1) for each seed. */
function seeded(seed: number): () => number {
	let state = seed;
	return () => {
		state = (state + 0x6d2b79f5) | 0;
		let t = Math.imul(state ^ (state >>> 15), 1 | state);
		t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
		return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
	};
}

/** The base64 text of 300,000 fixed random bytes: a reducer state of it stays past the cap once encoded. */
const STATE_BODY = (() => {
	const next = seeded(7);
	return Buffer.from(Array.from({ length: 300_000 }, () => Math.floor(next() * 256))).toString("base64");
})();

/** What a build of `compaction`'s record at `now` reads from every entry before it, without their records or marks. */
function fromEveryEntry(session: SessionManager, compaction: CompactionEntry, now: number): ResumeRecordSource {
	const all = session.getEntries();
	const entries = all.slice(0, all.indexOf(compaction)).map(entry => {
		if (entry.type !== "compaction") return entry;
		const { resume: _resume, resumeLeftOut: _leftOut, ...rest } = entry;
		return rest as SessionEntry;
	});
	const byId = new Map(entries.map(entry => [entry.id, entry]));
	return {
		sessionId: session.getSessionId(),
		entries,
		path: session.getBranch(compaction.parentId!).map(entry => byId.get(entry.id)!),
		compaction,
		now,
		copy: structuredClone,
	};
}

/** The record of `compaction` built from every entry before it, at the build time of its own record. */
function builtAnew(session: SessionManager, compaction: CompactionEntry) {
	return buildResumeRecordCandidate(fromEveryEntry(session, compaction, compaction.resume!.builtAt))!;
}

/**
 * `record` sealed as its writer seals it at write (`sealMemoryTranscriptRanges`), from the bytes of `file` rather than
 * from what the writer holds: each entry's stored line, and the proofs of the stored lines from each start to the cut's
 * line, made anew.
 */
function sealedFromFile(record: ResumeRecord, file: string): ResumeRecord | undefined {
	const bytes = fs.readFileSync(file);
	const lines: StoredSessionLine[] = [];
	const lineOf = new Map<string, StoredSessionLine>();
	for (let start = 0, end = bytes.indexOf(0x0a); end !== -1; start = end + 1, end = bytes.indexOf(0x0a, start)) {
		const content = bytes.subarray(start, end);
		const line = hashedStoredLine(start, end + 1 - start, content);
		lines.push(line);
		const { id } = JSON.parse(content.toString("utf8")) as { id?: unknown };
		if (typeof id === "string" && !lineOf.has(id)) lineOf.set(id, line);
	}
	const proofs = (end: number, starts: readonly number[]): Map<number, number> => {
		const before = new Map<number, number>();
		let proof = 0;
		for (const line of lines) {
			if (line.start >= end) break;
			before.set(line.start, proof);
			proof = addStoredLineTerm(proof, storedLineTerm(line.start, line.bytes, storedLineHash(line)!));
		}
		if (!lines.some(line => line.start === end)) return new Map();
		if (starts.some(start => !before.has(start))) return new Map();
		return new Map(
			starts.map(start => [
				start,
				(proof - before.get(start)! + STORED_LINE_PROOF_MODULUS) % STORED_LINE_PROOF_MODULUS,
			]),
		);
	};
	return sealMemoryTranscriptRanges(record, id => lineOf.get(id), true, proofs);
}

/**
 * Where `a`, a value of the record built on the previous record, and `b`, the same value of the one built from every
 * entry, first differ: the path and both values; undefined where they are equal.
 */
function firstDifference(a: unknown, b: unknown, path: string): string | undefined {
	if (Bun.deepEquals(a, b)) return undefined;
	if (
		typeof a === "object" &&
		a !== null &&
		typeof b === "object" &&
		b !== null &&
		Array.isArray(a) === Array.isArray(b)
	) {
		const keys = Array.isArray(a)
			? Array.from({ length: Math.max(a.length, (b as unknown[]).length) }, (_, index) => String(index))
			: [...new Set([...Object.keys(a), ...Object.keys(b)])].sort();
		for (const key of keys) {
			const found = firstDifference(
				(a as Record<string, unknown>)[key],
				(b as Record<string, unknown>)[key],
				Array.isArray(a) ? `${path}[${key}]` : `${path}.${key}`,
			);
			if (found) return found;
		}
	}
	const [composed, whole] = [a, b].map(value => (JSON.stringify(value) ?? "undefined").slice(0, 240));
	return `at ${path || "the root"}: ${composed} on the previous record, ${whole} from every entry`;
}

/** The memory settings Legion's pods run with: Hindsight, appended to after every user turn, with no overlap turns. */
const POD_MEMORY_SETTINGS = {
	"memory.backend": "hindsight",
	"hindsight.retainMode": "append",
	"hindsight.retainEveryNTurns": 1,
	"hindsight.retainOverlapTurns": 0,
};
/** A position-only entry the agent writes between its messages, which no record copies. */
const AGENT_EVENT_TYPE = "composition.agent-event";
/**
 * The log an agent event carries: 2 KB, so most sessions pass twice the first tail window and an open of them reads
 * from their newest compaction on.
 */
const AGENT_EVENT_LOG = "agent event log ".repeat(128);
const POD_BANK = "pod-bank";
/** The bank a session's retains go to once its bank setting changes: a scope with no position yet. */
const MOVED_BANK = "pod-bank-moved";
const HINDSIGHT_BANK_ID = "pod-bank-id";
const TOOLS = ["read", "grep", "bash", "write", "edit"] as const;
const APPEND_OPTIONS: AppendExtractOptions = { cwd: "/work", excludePatterns: [], editMode: "hashline" };
/** The pi-envoy and pi-legion modules `OMP_TEST_RESUME_EXTENSIONS` names, path-delimited: loaded before the sessions. */
const RESUME_EXTENSIONS = (process.env.OMP_TEST_RESUME_EXTENSIONS ?? "").split(path.delimiter).filter(Boolean);
/** The plugins' reducers of the entry kinds the generator writes: each must be among the states compared. */
const PLUGIN_REDUCERS = [
	"pi-envoy.card-times",
	"pi-envoy.card-reads",
	"pi-envoy.replay-ledger",
	"pi-envoy.held-notices",
	"pi-envoy.consumer-state",
	"pi-envoy.answers",
	"pi-legion.workspace-notices",
	"pi-legion.controller-records",
];
const HOUR = 3_600_000;
/** How every list of people's answers a request sends begins (`SESSION_ANSWERS_MARKER` of envoy-client). */
const ANSWERS_MARKER =
	"[Dispatch: what people wrote to this session in the last 72 hours, newest first, word for word. Reference, not a new request.]";
/** How the controller's re-read of its records begins (`REREAD_MARKER` of pi-legion). */
const REREAD_MARKER = "Legion runtime: your job and your open records";

/** What the build of the compaction being written folded on: the previous record's states, and whether it composed. */
interface CompositionProbe {
	base?: SessionReducerSnapshot;
	composed: boolean;
}

/** What the Hindsight generator wrote and met, by its own account of each session: every case must occur. */
interface HindsightCases {
	/** Records built on a previous record, every reducer's `exact` taking its state. */
	composed: number;
	/** Composed records whose scope's append position lies before the base record's cut: the stretch spans it. */
	stretchAcrossCompaction: number;
	/** Of those, the ones whose position lies before the cut of the record before the base too. */
	stretchAcrossTwoCompactions: number;
	/** Composed records whose span holds an append claim or marker. */
	appendRecordsOnPreviousRecord: number;
	/** Composed records whose span holds a result of a call that the base record folded. */
	resultsAcrossCut: number;
	/** Composed records whose span holds a call of an id that a reply the base record folded called. */
	repeatedCallsAcrossCut: number;
	/** Results written with at least three entries between them and their call. */
	delayedResults: number;
	/** Calls of an id an earlier reply called. */
	repeatedCallIds: number;
	/** User turns after at least 200 entries without one. */
	longUserGaps: number;
	appendClaims: number;
	appendMarkers: number;
	/** Markers that record a document's state at the position (`#writeAppendState`), not a write's answer. */
	stateMarkers: number;
	/** Replaces of a written document. */
	replaces: number;
	refusedWrites: number;
	conflicts: number;
	/** Retains that waited for an open operation and sent nothing. */
	heldOperations: number;
	/** Claims and pending records whose send failed, left unfinished. */
	unfinished: number;
	/** Unfinished records a later retain sent again and finished. */
	finished: number;
	/** Retains of the `last-turn` mode, which a process before the pods' append setting wrote. */
	lastTurnRetains: number;
	/** First appends of a scope with no position, after the bank moved. */
	movedScopeFirstAppends: number;
	/** Markers in the current format: the document's entity union through their claim (`entities`, `entityClaims`). */
	unionMarkers: number;
	/** Markers in the format an older build wrote, with no union. */
	olderMarkers: number;
	/** Claims whose entities name a file that a `write` or `edit` result changed. */
	changedFileEntities: number;
	/** Claims left open that a later claim's union covers, as a process that lost track of its claim leaves one. */
	openClaimsCovered: number;
	/** Of those, the ones a late marker refused: a refusal of an operation already in a marker's union. */
	coveredClaimsRefused: number;
	/** Of those, the ones a late marker accepted. */
	coveredClaimsAccepted: number;
	prunes: number;
	elisions: number;
	/** Compactions written between a call and its result. */
	midRunCompactions: number;
}

/**
 * What the generator wrote of the plugins' entry kinds and where their bounds drop rows, by its own account: with the
 * plugins loaded, every case must occur. A bound is passed at a compaction whose cut follows more rows than the
 * plugin's reducer keeps.
 */
interface PluginCases {
	cards: number;
	/**
	 * Cards a restart's replay showed again, their ledger record lost to the process that ended: only cards first shown
	 * less than 72 hours before, since the stream keeps no older frame (its MaxAge is the 72-hour duplicate window).
	 */
	cardsShownAgain: number;
	/**
	 * Of those, the cards whose event or card id the newest record's bound dropped, by the generator's account: the
	 * refusal and fence paths of `pi-envoy.card-times` and `pi-envoy.card-reads`.
	 */
	reshownAfterDrop: number;
	restarts: number;
	/** Hours or days with no entry, as a pod waits for its next message. */
	idleGaps: number;
	answersRecords: number;
	controllerRereads: number;
	heldNotices: number;
	handedNotices: number;
	workspaceNotices: number;
	/** More than 64 cards before the cut: `pi-envoy.card-reads` keeps the newest 64. */
	cardReadsPastBound: number;
	/** More than 128 card events before the cut: `pi-envoy.card-times` keeps the newest 128. */
	cardEventsPastBound: number;
	/** More than 128 ledger records and cards of the last 72 hours: `pi-envoy.replay-ledger` keeps the newest 128. */
	ledgerPastBound: number;
	/** A card before the cut older than 72 hours, which the delivery bounds drop. */
	cardsPast72Hours: number;
	/** More than 16 handed notices before the cut: `pi-envoy.held-notices` keeps the newest 16. */
	handedPastBound: number;
	/** More than 16 workspace notices before the cut: `pi-legion.workspace-notices` keeps the newest 16. */
	workspaceNoticesPastBound: number;
	/** Delivery ledgers restored from a resume over a record and compared with one restored from every entry. */
	ledgerRestores: number;
	/** Frames those ledgers answered only once their omissions loaded every entry. */
	ledgerFramesWaited: number;
}

/** A record or a written card's frame in a delivery ledger snapshot (`LedgerSnapshot` of envoy-client). */
interface LedgerRecord {
	readonly at: number;
	readonly event_id?: string;
	readonly dedupe_key?: string;
}

interface LedgerSnapshot {
	readonly state: unknown;
	readonly ledger: readonly LedgerRecord[];
}

/** A `restore` read of `pi-envoy.replay-ledger`: a snapshot and what a bounded state left out of it. */
interface ReplayRead extends LedgerSnapshot {
	readonly omitted?: unknown;
}

interface DedupeIdentity {
	readonly source: "dispatch";
	readonly event_id?: string;
	readonly dedupe_key?: string;
}

/** What a comparison of the replay ledger's restore takes from pi-envoy and envoy-client. */
interface LedgerReaders {
	/** `pi-envoy.replay-ledger` as pi-envoy registered it. */
	readonly reducer: SessionReducer<unknown, ReplayRead, "restore">;
	/** pi-envoy's full-scan reader over every entry (`replaySnapshot`). */
	readonly replaySnapshot: (entries: readonly unknown[], now: number) => LedgerSnapshot;
	readonly replayOmissions: (omitted: unknown, load: () => Promise<LedgerSnapshot>) => unknown;
	readonly createDeliveryLedger: (options: { host: unknown; now: () => number }) => {
		restore(snapshot: LedgerSnapshot, omitted?: unknown): void;
		delivered(frame: DedupeIdentity): boolean | Promise<boolean>;
	};
}

/**
 * The plugins' reducers loaded, each by its id as the plugins registered it, the readers of the replay ledger's restore,
 * and the plugin cases the sessions met.
 */
interface PluginRun {
	reducers: readonly string[];
	registered: ReadonlyMap<string, AnySessionReducer>;
	ledger: LedgerReaders;
	cases: PluginCases;
}

function noPluginCases(): PluginCases {
	return {
		cards: 0,
		cardsShownAgain: 0,
		reshownAfterDrop: 0,
		restarts: 0,
		idleGaps: 0,
		answersRecords: 0,
		controllerRereads: 0,
		heldNotices: 0,
		handedNotices: 0,
		workspaceNotices: 0,
		cardReadsPastBound: 0,
		cardEventsPastBound: 0,
		ledgerPastBound: 0,
		cardsPast72Hours: 0,
		handedPastBound: 0,
		workspaceNoticesPastBound: 0,
		ledgerRestores: 0,
		ledgerFramesWaited: 0,
	};
}

/** A delivery ledger host that keeps nothing: only the ledger's answers are read. */
const QUIET_LEDGER_HOST = {
	sessionID: () => "ses_ledger",
	followedSubjects: () => [],
	showFailureNotice: async () => undefined,
	failureNoticeFailed: () => undefined,
	log: () => undefined,
	write: () => undefined,
};

/** Every frame `whole` holds, by its event and apart by its dedupe key, as a Dispatch frame names them, and two frames no entry names. */
function ledgerFramesOf(whole: LedgerSnapshot): DedupeIdentity[] {
	const frames = new Map<string, DedupeIdentity>();
	for (const record of whole.ledger) {
		if (record.event_id !== undefined) {
			frames.set(`event ${record.event_id}`, { source: "dispatch", event_id: record.event_id });
		}
		if (record.dedupe_key !== undefined) {
			frames.set(`key ${record.dedupe_key}`, { source: "dispatch", dedupe_key: record.dedupe_key });
		}
	}
	frames.set("absent event", { source: "dispatch", event_id: "absent" });
	frames.set("absent key", { source: "dispatch", dedupe_key: "dispatch:delivery:absent" });
	return [...frames.values()];
}

/**
 * What a delivery ledger restored at `now` from `read` answers for each of `frames`, a frame its omissions may hold once
 * it loaded `whole` (`replayOmissions`), as pi-envoy's reducer tests ask it: the answers, and how many frames waited for
 * the load. Every frame is asked before any load ends.
 */
async function ledgerAnswers(
	readers: LedgerReaders,
	read: ReplayRead,
	whole: LedgerSnapshot,
	frames: readonly DedupeIdentity[],
	now: number,
) {
	const ledger = readers.createDeliveryLedger({ host: QUIET_LEDGER_HOST, now: () => now });
	ledger.restore(
		read,
		read.omitted === undefined ? undefined : readers.replayOmissions(read.omitted, async () => whole),
	);
	const known = frames.map(frame => ledger.delivered(frame));
	const waited = known.filter(answer => answer instanceof Promise).length;
	return { answers: await Promise.all(known), waited };
}

/**
 * Bounds that drop nothing, so no cut passes them: `core.prompt-cache` and `core.branch-facts` only put a state's fields
 * in one order, and `core.prompt-records` keeps every distinct prompt's record, adding its stored digest.
 */
const BOUNDS_THAT_DROP_NOTHING = ["core.prompt-cache", "core.branch-facts", "core.prompt-records"];

/**
 * The bounded reducers' account over the sessions: how often each one's bound dropped something before a cut, and what
 * the fence of a session opened from its newest compaction on met, by reducer and operation.
 */
interface BoundChecks {
	/** The registered reducers with a bound, core and plugin. */
	readonly reducers: readonly AnySessionReducer[];
	readonly passed: Record<string, number>;
	readonly loads: Record<string, Record<string, number>>;
	/** Opens that read from the newest compaction on. */
	opens: number;
	/**
	 * Opens the product read whole by design: the newest cut before half the file, or a patch or prune after it that names
	 * an entry before it.
	 */
	wholeOpens: number;
	openMilliseconds: number;
}

function boundChecks(reducers: readonly AnySessionReducer[]): BoundChecks {
	const bounded = reducers.filter(reducer => reducer.bound !== undefined);
	return {
		reducers: bounded,
		passed: Object.fromEntries(bounded.map(reducer => [reducer.id, 0])),
		loads: {},
		opens: 0,
		wholeOpens: 0,
		openMilliseconds: 0,
	};
}

/** `value` as its stored JSON reads back. */
function asStored(value: unknown): unknown {
	return JSON.parse(stringifyDeepJson(value) ?? "null");
}

/** Whether `value` holds something: a value other than null, an empty array or an empty object. */
const holds = (value: unknown) =>
	Array.isArray(value) ? value.length > 0 : isRecord(value) ? Object.keys(value).length > 0 : value !== null;

/**
 * Whether `bounded` lacks something `full` holds: an array of fewer elements, or a field `bounded` leaves out, at any
 * depth through objects and arrays of the same length. A value the bound changes or adds does not count.
 */
function lacks(full: unknown, bounded: unknown): boolean {
	if (Array.isArray(full)) {
		if (!Array.isArray(bounded)) return full.length > 0;
		return bounded.length < full.length || full.some((value, index) => lacks(value, bounded[index]));
	}
	if (!isRecord(full)) return false;
	if (!isRecord(bounded)) return holds(full);
	return Object.entries(full).some(([key, value]) =>
		Object.hasOwn(bounded, key) ? lacks(value, bounded[key]) : holds(value),
	);
}

/** The ids of `reducers` whose bound, at `builtAt`, drops something of the state folded from `init()` over `entries`. */
function boundsPassed(
	reducers: readonly AnySessionReducer[],
	entries: readonly SessionEntry[],
	onPath: ReadonlySet<string>,
	builtAt: number,
): string[] {
	return reducers.flatMap(reducer => {
		const state = reducer.init();
		for (const entry of entries) {
			const entryOnPath = onPath.has(entry.id);
			if (reducer.scope === "file" || entryOnPath) reducer.step(state, entry, { onPath: entryOnPath });
		}
		const full = asStored(state);
		return lacks(full, asStored(reducer.bound!(state, builtAt))) ? [reducer.id] : [];
	});
}

/**
 * Writes the generated session of `seed` as an agent with Hindsight's append mode on writes it, and checks each
 * compaction's record against the one built from every entry, adding what differs to `failures`. Runs that a notice
 * starts are frequent and user turns rare, hundreds of entries apart, so an append's stretch spans compactions;
 * parallel calls return out of order with the agent's own entries between their results, call ids repeat in some
 * sessions, and a compaction keeps from any of the newest entries, also between a call and its result. Hindsight's
 * records are written as `HindsightState`'s append retain writes them at an agent's end after a user turn: a claim
 * whose entities are the files its window read, wrote and edited, the agent's own entries while the request is in
 * flight, then a marker with the bank's answer and the document's entity union through the claim; a marker of the
 * document's state where an open operation turned final or was lost; a claim whose send failed stays unfinished until
 * the next retain sends it again, or, as a process that lost track of it leaves it, open under a later claim's union
 * until a late answer refuses or accepts it, or none comes. Some sessions begin with markers of an older build, which
 * hold no union, or with retains of the `last-turn` mode, and in some the bank moves. Between runs the agent also
 * writes the core readers' own kinds (to-do edits, side calls, cooldowns, prompts, date and cwd reminders).
 * With `plugins`, the sessions also hold the pi-envoy and pi-legion entry kinds as a Legion pod writes them: most runs
 * start with an Envoy card and its delivery, ledger and consumer records, and of a Dispatch message its handled
 * attempt, command receipt and take; a restart, after an idle gap or between runs, writes a workspace notice, a held
 * stream notice that a later request hands, and a replay of the missed cards that at times shows again a card of the
 * last 72 hours, often one the newest record's bound dropped; requests write answers lists and controller re-reads
 * anchored to the newest message; each user turn records its origin; one session in eight is a long chat. At each
 * compaction and at the head, a delivery ledger restored from a resume over the newest record must answer every frame
 * as one restored from every entry. Without `plugins` none of these entries is written and no choice is drawn for
 * them, so the sessions are those of a run without the plugins.
 * At each compaction every bounded reducer's bound is applied to its state folded from every entry before the cut, and
 * counted where it drops something; at each compaction and at the head, an open of a copy of the file from its newest
 * compaction on makes the open's reads, and its fence may meet only a bounded reducer's typed error.
 */
async function hindsightSession(
	seed: number,
	probe: CompositionProbe,
	cases: HindsightCases,
	failures: string[],
	bounds: BoundChecks,
	plugins: PluginRun | undefined,
): Promise<void> {
	const next = seeded(seed);
	const int = (n: number) => Math.floor(next() * n);
	setSystemTime(new Date(NOW + seed * 86_400_000));
	using dir = TempDir.createSync("@omp-composition-hindsight-");
	const session = await fileSession(dir);
	try {
		const repeatedIds = next() < 0.4;
		const keepsText = next() >= 0.15;
		// Some sessions began under a build whose markers held no entity union.
		const olderMarkers = next() < 0.3 ? 1 + int(4) : 0;
		let markersWritten = 0;
		let openClaim: UnfinishedAppend | undefined;
		const changedFiles = new Set<string>();
		let lastTurnRetains = next() < 0.3 ? 1 + int(3) : 0;
		const moveAt = next() < 0.25 ? 2 + int(3) : -1;
		const length = 900 + int(900);
		let scope = POD_BANK;
		let moved = false;
		let written = 0;
		let sinceUser = 0;
		let sinceCompaction = 0;
		let compactEvery = 120 + int(300);
		let userGap = 60 + int(600);
		let userTurns = 0;
		let retainDue = false;
		let callSerial = 0;
		const recalls: string[] = [];
		const calledAt = new Map<string, number>();
		// Each call id's replies, in order, and each result's reply.
		const callers = new Map<string, string[]>();
		const callOf = new Map<string, string>();
		// The results at or after the newest cut, in the context an elide or prune pass acts on.
		let context: string[] = [];
		const records: { states: Readonly<Record<string, string>>; cut: number }[] = [];
		const pluginCases = plugins?.cases ?? noPluginCases();
		// One session in four restarts often, in crash loops of up to four restarts, each with a short replay.
		const restartRate = plugins ? (next() < 0.25 ? 0.25 : 0.03) : 0;
		// One session in eight is a chat: most of its turns are a person's request and one reply, hundreds of them.
		const chatty = plugins ? next() < 0.125 : false;
		const envoySession = `ses_pod_${seed}`;
		// The newest message's key (`messageKey` of pi-shared): a request's answers list and re-read go after it.
		let lastMessageKey = "";
		let stream = 1;
		let streamSeq = 0;
		let noticeSerial = 0;
		let rereadDue = true;
		// Each showing of a card, with the time its card was first shown.
		const cards: { id: string; event: string; card: string; at: number; first: number }[] = [];
		// The events and card ids the newest record's bound dropped, by the generator's account.
		let droppedEvents = new Set<string>();
		let droppedCards = new Set<string>();
		const ledger: { id: string; at: number }[] = [];
		const held: string[] = [];
		const handed: { id: string; notice: string }[] = [];
		const workspace: { id: string; notice: string }[] = [];

		const step = () => {
			setSystemTime(new Date(Date.now() + 1000 + int(15_000)));
			written++;
			sinceUser++;
			sinceCompaction++;
		};
		const event = () => {
			step();
			session.appendCustomEntry(AGENT_EVENT_TYPE, { at: written, log: AGENT_EVENT_LOG });
		};
		// The core readers' own kinds, written by the agent between runs: to-do edits, side calls, model cooldowns (half
		// of them already expired), system prompts, and date and cwd reminders in twelve conversations.
		const sideEntry = () => {
			step();
			const kind = int(5);
			if (kind === 0) {
				session.appendCustomEntry("user_todo_edit", { phases: [{ name: `phase ${written}`, tasks: [] }] });
			} else if (kind === 1) {
				session.appendModelUsage(
					{
						purpose: "side",
						api: "anthropic-messages",
						provider: "anthropic",
						model: "claude-side",
						usage: {
							input: 50,
							output: 5,
							cacheRead: 0,
							cacheWrite: 0,
							totalTokens: 55,
							cost: { input: 0.001, output: 0.0002, cacheRead: 0, cacheWrite: 0, total: 0.0012 },
						},
						stopReason: "stop",
					},
					{ sessionId: session.getSessionId(), parentId: session.getLeafId()! },
				);
			} else if (kind === 2) {
				session.appendCustomEntry("model-cooldown", {
					route: `anthropic/r${int(3)}`,
					untilMs: Date.now() + (next() < 0.5 ? -HOUR : HOUR),
					cause: "rate",
				});
			} else if (kind === 3) {
				const digest = `prompt-${int(3)}`;
				session.appendCustomEntry("system-prompt", { digest, blocks: [`prompt ${written}`] });
				session.appendCustomEntry("system-prompt-digest", digest);
			} else {
				for (let placed = 4 + int(9); placed > 0; placed--) {
					session.appendCustomEntry("date-cwd-reminder", {
						conversation: `conversation-${int(12)}`,
						turn: `user#${written}-${placed}`,
						reminder: `Current date: 2026-12-${10 + int(3)}. Working directory: /work.`,
						placement: next() < 0.5 ? "prefix" : "control",
					});
				}
			}
		};
		const user = () => {
			if (userTurns > 0 && sinceUser >= 200) cases.longUserGaps++;
			if (++userTurns === moveAt) {
				scope = MOVED_BANK;
				moved = true;
			}
			if (next() < 0.6) {
				// Hindsight's recall before the turn, delivered as a hidden message: at times a text recalled before.
				const text = recalls.length > 0 && next() < 0.3 ? recalls[int(recalls.length)]! : `recall ${userTurns}`;
				recalls.push(text);
				step();
				persistRecall(session, scope, { text, memories: [] });
				step();
				session.appendCustomMessageEntry(MEMORY_RECALL_MESSAGE_TYPE, text, false);
			}
			step();
			const timestamp = Date.now();
			const id = session.appendMessage({ role: "user", content: `request ${userTurns}`, timestamp });
			if (plugins) {
				// The turn's origin, and for a Dispatch message delivered as the turn, its take.
				const origin = next() < 0.5 ? "dispatch" : "interactive";
				step();
				session.appendCustomEntry("envoy-user-turn-origin", { message_entry_id: id, origin });
				if (origin === "dispatch") {
					step();
					session.appendCustomEntry("envoy-dispatch-message-taken", {
						session_id: envoySession,
						message_id: `turn-msg-${seed}-${userTurns}`,
						message_key: `user@${timestamp}`,
					});
				}
			}
			lastMessageKey = `user@${timestamp}`;
			sinceUser = 0;
			retainDue = true;
		};
		const reply = (calls: number): ToolCall[] => {
			const blocks: ToolCall[] = [];
			for (let n = 0; n < calls; n++) {
				const name = TOOLS[int(TOOLS.length)]!;
				// Some providers number a reply's calls from zero, so the same ids come back reply after reply.
				const id = repeatedIds ? `${name}:${n}` : `toolu_${seed}_${++callSerial}`;
				if (callers.has(id)) cases.repeatedCallIds++;
				const args =
					name === "bash"
						? { command: `ls dir-${int(9)}` }
						: name === "write"
							? { path: `out/file-${int(40)}.ts`, content: "generated" }
							: name === "edit"
								? { path: `lib/edit-${int(20)}.ts` }
								: { path: `src/file-${int(40)}.ts` };
				blocks.push({ type: "toolCall", id, name, arguments: args });
			}
			const text = calls === 0 || next() < 0.4 ? `reply ${written}` : "";
			step();
			const timestamp = Date.now();
			const id = session.appendMessage({
				role: "assistant",
				content: text ? [{ type: "text", text }, ...blocks] : [...blocks],
				api: "anthropic-messages",
				provider: "anthropic",
				model: "claude-pod",
				usage: {
					input: 900,
					output: 40,
					cacheRead: 800,
					cacheWrite: 0,
					totalTokens: 1740,
					cost: { input: 0.01, output: 0.002, cacheRead: 0.001, cacheWrite: 0, total: 0.013 },
				},
				stopReason: calls > 0 ? "toolUse" : "stop",
				timestamp,
			});
			lastMessageKey = `assistant@${timestamp}`;
			for (const call of blocks) {
				calledAt.set(call.id, written);
				const replies = callers.get(call.id);
				if (replies) replies.push(id);
				else callers.set(call.id, [id]);
			}
			return blocks;
		};
		const result = (call: ToolCall) => {
			if (written - calledAt.get(call.id)! > 3) cases.delayedResults++;
			step();
			const timestamp = Date.now();
			// A `write` result names the file it wrote and an `edit` result each file it changed, as the tools do.
			const target = typeof call.arguments.path === "string" ? call.arguments.path : "";
			const changed = `${APPEND_OPTIONS.cwd}/${target}`;
			const details =
				call.name === "write"
					? { resolvedPath: changed }
					: call.name === "edit"
						? { diff: `-old ${written}\n+new ${written}`, path: changed }
						: undefined;
			if (details) changedFiles.add(target);
			const id = session.appendMessage({
				role: "toolResult",
				toolCallId: call.id,
				toolName: call.name,
				content: [{ type: "text", text: `${call.name} output ${written}` }],
				...(details && { details }),
				isError: false,
				timestamp,
			});
			callOf.set(id, callers.get(call.id)!.at(-1)!);
			context.push(id);
			lastMessageKey = `toolResult@${timestamp}#${call.id}`;
		};
		/** An Envoy card, with the delivery and ledger records and the consumer's resume point written after it. */
		const card = (again?: { event: string; card: string; first: number }) => {
			const event = again?.event ?? `evt-${seed}-${cards.length + 1}`;
			const cardId = again?.card ?? `card-${seed}-${cards.length + 1}`;
			step();
			const id = session.appendCustomMessageEntry(
				"envoy-message",
				`envoy:\n  id: ${event}\n---\ncard ${cards.length + 1}`,
				true,
				{ event_id: event, envoyCard: cardId },
			);
			const at = Date.now();
			cards.push({ id, event, card: cardId, at, first: again?.first ?? at });
			pluginCases.cards++;
			if (again) pluginCases.cardsShownAgain++;
			// A process that ended before writing them loses a card's delivery or ledger record.
			if (next() < 0.92) {
				step();
				session.appendCustomEntry("envoy-card-delivered", { event_id: event, at });
			}
			if (next() < 0.88) {
				step();
				ledger.push({ id: session.appendCustomEntry("envoy-replay-delivered", { event_id: event, at }), at });
			}
			if (next() < 0.1) {
				step();
				session.appendCustomEntry("envoy-card-delivered", {
					event_id: event,
					at,
					clock_offset: int(4_000) - 2_000,
				});
			}
			step();
			session.appendCustomEntry("envoy-consumer-state", {
				session_id: envoySession,
				resume: { stream_id: `stream-${stream}`, seq: ++streamSeq },
			});
			// Of a card that carries a Dispatch message: the attempt the session handled, the receipt of a command, and
			// the take of the message by the turn the card starts.
			if (next() < 0.7) {
				const message = `msg-${seed}-${cards.length}`;
				step();
				session.appendCustomEntry("envoy-dispatch-handled-attempt", { message_id: message, attempt: 1 });
				if (next() < 0.4) {
					step();
					session.appendCustomEntry("envoy-dispatch-command-receipt", {
						session_id: envoySession,
						message_id: message,
						attempt: 1,
						state: "answered",
					});
				}
				step();
				session.appendCustomEntry("envoy-dispatch-message-taken", {
					session_id: envoySession,
					message_id: message,
					message_key: lastMessageKey,
				});
			}
		};
		/**
		 * A restart of the pod's process: its workspace notice, a recreated stream's held notice and new resume point,
		 * and the replay of the cards it missed, one at times shown again.
		 */
		const restart = () => {
			pluginCases.restarts++;
			if (next() < 0.8) {
				const notice =
					workspace.length > 0 && next() < 0.1
						? workspace[int(workspace.length)]!.notice
						: `workspace-${seed}-${workspace.length + 1}`;
				step();
				const id = session.appendCustomMessageEntry(
					"legion-workspace-recreated",
					"The workspace was recreated from its branch.",
					true,
					{ id: notice },
				);
				workspace.push({ id, notice });
				pluginCases.workspaceNotices++;
			}
			if (next() < 0.7) {
				const notice = `notice-${seed}-${++noticeSerial}`;
				step();
				session.appendCustomEntry("envoy-replay-notice", {
					id: notice,
					content: "The Envoy stream was recreated: messages sent meanwhile may be missing.",
				});
				held.push(notice);
				pluginCases.heldNotices++;
				stream++;
				streamSeq = 0;
				step();
				session.appendCustomEntry("envoy-consumer-state", {
					session_id: envoySession,
					resume: { stream_id: `stream-${stream}`, seq: 0 },
					follows: { [`topic-${seed}`]: Date.now() },
				});
			}
			if (next() < 0.3) {
				step();
				session.appendCustomEntry("envoy-replay-state", {
					topics: [`topic-${seed}`, `topic-${seed}-${stream}`],
					unfollowed: [],
				});
			}
			const burst = restartRate > 0.1 ? 1 + int(5) : 5 + int(25);
			for (let n = 0; n < burst; n++) {
				if (next() >= 0.05) {
					card();
					continue;
				}
				const recent = cards.filter(row => row.at === row.first && row.first > Date.now() - 72 * HOUR);
				const dropped = recent.filter(row => droppedEvents.has(row.event) || droppedCards.has(row.card));
				const pool = dropped.length > 0 && next() < 0.5 ? dropped : recent;
				if (pool.length === 0) {
					card();
					continue;
				}
				const shownAgain = pool[int(pool.length)]!;
				if (droppedEvents.has(shownAgain.event) || droppedCards.has(shownAgain.card))
					pluginCases.reshownAfterDrop++;
				card(shownAgain);
			}
			rereadDue = true;
		};
		/** What a request writes before its model call: the held notices it hands, a controller re-read, an answers list. */
		const request = (byUser: boolean) => {
			for (const notice of held.splice(0)) {
				if (next() < 0.15) {
					held.push(notice);
					continue;
				}
				step();
				handed.push({ id: session.appendCustomEntry("envoy-replay-notice", { id: notice, handed: true }), notice });
				pluginCases.handedNotices++;
			}
			if (lastMessageKey === "") return;
			// A process's first request reads the controller's records, and so does the first after a compaction.
			if (rereadDue || next() < 0.02) {
				step();
				session.appendCustomEntry("legion-controller-records-reread", {
					after: lastMessageKey,
					text: `${REREAD_MARKER}\n\nopen records at entry ${written}`,
					readAt: new Date().toISOString(),
				});
				rereadDue = false;
				pluginCases.controllerRereads++;
			}
			if (next() < (byUser ? 0.5 : 0.05)) {
				// Each word as `sessionAnswersWords` of envoy-client writes it; items come back from list to list.
				const words = Array.from({ length: 1 + int(4) }, () => {
					const item = int(40);
					const at = new Date(Date.now() - int(48) * HOUR).toISOString();
					return JSON.stringify([
						"message",
						`item-${seed}-${item}`,
						"a person",
						at,
						null,
						null,
						null,
						`words ${item}`,
						"own",
					]);
				});
				step();
				session.appendCustomEntry("envoy-answers-sent", {
					after: lastMessageKey,
					blocks: [`${ANSWERS_MARKER}\n\n${words.length} items`],
					words,
					taken_rule: true,
				});
				pluginCases.answersRecords++;
			}
		};
		/** Before a run: hours or days with no entry, after which the pod's process often restarted, or a restart. */
		const idleOrRestart = () => {
			if (next() < 0.03) {
				setSystemTime(new Date(Date.now() + (1 + int(47)) * HOUR));
				pluginCases.idleGaps++;
				if (next() < 0.7) restart();
			} else if (next() < restartRate) {
				for (let loop = restartRate > 0.1 ? 1 + int(4) : 1; loop > 0; loop--) restart();
			}
		};
		const prune = () => {
			const target = context[int(context.length)]!;
			step();
			session.appendCustomEntry(TOOL_RESULT_PRUNE_CUSTOM_TYPE, {
				results: [{ entryId: target, notice: "pruned", prunedAt: Date.now() }],
			});
			cases.prunes++;
		};
		const elide = async () => {
			const target = context[int(context.length)]!;
			await session.flush();
			step();
			await session.patchEntries([
				{ entryId: target, message: { content: [{ type: "text", text: `elided ${written}` }] } },
			]);
			cases.elisions++;
		};

		/** `#writeAppendState`: the document's state in a marker at the position, or at `at` past an empty window. */
		const writeState = (documentId: string, state: AppendDocumentState, at?: string) => {
			const entries = session.getEntries();
			if (findUnfinishedRecord(entries, scope)) return;
			const position = retainedPosition(entries, scope);
			const last = at ?? (position.index === -1 ? undefined : entries[position.index]!.id);
			if (last === undefined) return;
			step();
			persistAppendMarker(session, {
				version: 1,
				scopeCodes: toCodes(scope),
				lastEntryCodes: toCodes(last),
				documentCodes: toCodes(documentId),
				lastOperationCodes: toCodes(state.lastOperationId),
				openOperationCodes: state.openOperationIds.map(toCodes),
				replaceNext: state.replaceNext,
				refused: false,
			});
			cases.stateMarkers++;
		};
		/**
		 * `#sendAppendClaim`'s marker once the bank answered the claim `claimId` of `data`, at the scope's position
		 * `lastEntryId`, with the document's entity union through the claim, of a refused one without its own entities;
		 * `resend` for a claim sent again.
		 */
		const answerClaim = (
			data: HindsightAppendPendingEntryData,
			claimId: string,
			lastEntryId: string,
			outcome: "sent" | "refused" | "conflict",
			resend: boolean,
		) => {
			const entries = session.getEntries();
			const documentId = fromCodes(data.documentCodes);
			const prior = findAppendState(entries, scope, documentId);
			let open =
				outcome === "sent"
					? [...new Set([...prior.openOperationIds, fromCodes(data.operationCodes)])]
					: prior.openOperationIds;
			// A claim sent again reads its document's open operations: most have turned final by then.
			if (resend && next() < 0.7) open = [];
			const before = entries.findIndex(entry => entry.id === claimId);
			const union =
				markersWritten++ < olderMarkers
					? undefined
					: appendDocumentEntities(entries, scope, documentId, [], before);
			step();
			persistAppendMarker(session, {
				version: 1,
				scopeCodes: data.scopeCodes,
				lastEntryCodes: toCodes(lastEntryId),
				documentCodes: data.documentCodes,
				lastOperationCodes: data.operationCodes,
				openOperationCodes: open.map(toCodes),
				replaceNext: outcome === "conflict" || (prior.replaceNext && !data.replace),
				refused: outcome === "refused",
				...(outcome === "refused" && data.firstEntryCodes && { firstEntryCodes: data.firstEntryCodes }),
				...(union && {
					entities: outcome === "refused" ? union : uniqueEntities([...union, ...data.entities]),
					entityClaims: appendClaimCount(entries, scope, documentId, before) + 1,
				}),
			});
			cases.appendMarkers++;
			if (union) cases.unionMarkers++;
			else cases.olderMarkers++;
			if (outcome === "refused") cases.refusedWrites++;
			if (outcome === "conflict") cases.conflicts++;
		};
		/**
		 * A late answer to the open claim a later claim's union covers, its marker at the scope's position `position`:
		 * refused, accepted, or none, and the claim stays open.
		 */
		const settleOpenClaim = (claim: UnfinishedAppend, position: string) => {
			cases.openClaimsCovered++;
			const late = next();
			if (late < 0.4) {
				answerClaim(claim.data, claim.entryId, position, "refused", false);
				cases.coveredClaimsRefused++;
			} else if (late < 0.7) {
				answerClaim(claim.data, claim.entryId, position, "sent", false);
				cases.coveredClaimsAccepted++;
			}
		};
		/** `#finishUnfinished`: sends the scope's unfinished record again; false where that send fails too. */
		const finishUnfinished = (): boolean => {
			const entries = session.getEntries();
			const unfinished = findUnfinishedRecord(entries, scope);
			if (!unfinished) return true;
			if (next() < 0.2) return false;
			if (unfinished.kind === "retain") {
				const record = unfinishedRetainOf(entries, unfinished);
				step();
				persistRetainedThrough(session, scope, record.lastEntryId, record.documentTime);
			} else {
				const claim = unfinishedAppendOf(entries, unfinished);
				if (claim.entryId === openClaim?.entryId) openClaim = undefined;
				answerClaim(claim.data, claim.entryId, claim.lastEntryId, "sent", true);
			}
			cases.finished++;
			return true;
		};
		/** `#retainSinceMarker`: a `last-turn` retain, as a process before the append setting wrote one. */
		const lastTurnRetain = () => {
			if (!finishUnfinished()) return;
			const entries = session.getEntries();
			const window = nextRetainWindow(entries, scope, { everyNTurns: 1, overlapTurns: 0 });
			const transcript =
				window && prepareRetentionTranscript(window.messages, true, { includeTimestamps: true }).transcript;
			if (window && transcript) {
				const documentTime = nextDocumentTime(entries, Date.now());
				step();
				persistRetainPending(session, {
					version: 1,
					scopeCodes: toCodes(scope),
					firstEntryCodes: toCodes(window.firstEntryId),
					lastEntryCodes: toCodes(window.lastEntryId),
					transcriptParts: cutParts(transcript),
					documentTime,
					sourceTime: Date.now(),
					sessionIdCodes: toCodes(session.getSessionId()),
				});
				if (next() < 0.15) {
					cases.unfinished++;
					return;
				}
				step();
				persistRetainedThrough(session, scope, window.lastEntryId, documentTime, {
					refused: next() < 0.1,
					firstEntryId: window.firstEntryId,
				});
				cases.lastTurnRetains++;
			}
			retainDue = false;
			lastTurnRetains--;
		};
		/** `#appendRetain`: the scope's messages since its position, appended to the session's document of the scope. */
		const appendRetain = () => {
			const unsettled = findUnfinishedRecord(session.getEntries(), scope);
			if (unsettled?.kind === "append" && !openClaim && markersWritten >= olderMarkers && next() < 0.3) {
				// A process that lost track of its claim claims anew, and the new claim's union covers the open one.
				openClaim = unfinishedAppendOf(session.getEntries(), unsettled);
			} else if (!finishUnfinished()) return;
			const documentId = appendDocumentId(session.getSessionId(), scope);
			let entries = session.getEntries();
			let state = findAppendState(entries, scope, documentId);
			if (state.openOperationIds.length > 0) {
				// Most open operations have turned final by the next retain and a few were lost; one still open holds
				// the retain, which tries again by itself.
				const open = next() < 0.1 ? state.openOperationIds : [];
				const lost = open.length === 0 && next() < 0.08;
				if (lost || open.length !== state.openOperationIds.length) {
					state = { ...state, openOperationIds: open, replaceNext: state.replaceNext || lost };
					writeState(documentId, state);
					entries = session.getEntries();
				}
				if (open.length > 0) {
					cases.heldOperations++;
					return;
				}
			}
			const position = retainedPosition(entries, scope);
			const window = nextAppendWindow(entries, scope, 1, APPEND_OPTIONS);
			if (window.length === 0 && !(state.written && state.replaceNext)) {
				retainDue = false;
				return;
			}
			const replace = state.replaceNext || !state.written || !keepsText;
			const transcript =
				window.length > 0
					? prepareRetentionTranscript(
							window.flatMap(record => record.messages),
							true,
							{ includeTimestamps: true },
						).transcript
					: null;
			const parts = transcript ? cutParts(transcript) : [];
			const text = appendRequestText(entries, scope, documentId, replace, parts);
			const lastEntryId =
				window.at(-1)?.entryId ?? (position.index === -1 ? undefined : entries[position.index]!.id);
			if (!text || lastEntryId === undefined) {
				const last = window.at(-1);
				if (last) writeState(documentId, state, last.entryId);
				retainDue = false;
				return;
			}
			const operationId = appendOperationId(
				HINDSIGHT_BANK_ID,
				documentId,
				replace ? "replace" : "append",
				state.lastOperationId,
				text,
			);
			const data: HindsightAppendPendingEntryData = {
				version: 1,
				scopeCodes: toCodes(scope),
				lastEntryCodes: toCodes(lastEntryId),
				documentCodes: toCodes(documentId),
				operationCodes: toCodes(operationId),
				replace,
				parts,
				sourceTime: Date.now(),
				sessionIdCodes: toCodes(session.getSessionId()),
				metadata: {},
				entities: [...new Set(window.flatMap(record => record.files))].map(file => ({ text: file, type: "file" })),
				...(window[0] && { firstEntryCodes: toCodes(window[0].entryId) }),
			};
			step();
			const claimId = persistAppendClaim(session, data);
			cases.appendClaims++;
			if (replace && state.written) cases.replaces++;
			if (data.entities.some(entity => changedFiles.has(entity.text))) cases.changedFileEntities++;
			if (moved && position.index === -1 && !position.start) {
				cases.movedScopeFirstAppends++;
				moved = false;
			}
			// The agent writes on while the request is in flight.
			while (next() < 0.3) event();
			const roll = next();
			if (roll < 0.06) {
				cases.unfinished++;
				return;
			}
			answerClaim(data, claimId, lastEntryId, roll < 0.1 ? "refused" : roll < 0.13 ? "conflict" : "sent", false);
			if (openClaim) {
				settleOpenClaim(openClaim, lastEntryId);
				openClaim = undefined;
			}
			retainDue = false;
		};

		let newest: CompactionEntry | undefined;
		/**
		 * Compares a delivery ledger restored from a resume over `compaction`'s record, now, with one restored from
		 * pi-envoy's full-scan reader over every entry, as pi-envoy's reducer tests do: under one clock, asked the same
		 * frames, their `delivered` answers must be equal.
		 */
		const compareLedgerRestore = async (compaction: CompactionEntry, at: string) => {
			const readers = plugins!.ledger;
			const all = session.getEntries();
			const branch = session.getBranch();
			const record = readResumeRecord(compaction, session.getSessionId());
			if (!record) {
				failures.push(`${at}: the record of ${compaction.id} does not read back`);
				return;
			}
			const pathCut = compactionKeptStart(
				branch,
				compaction,
				branch.findIndex(entry => entry.id === compaction.id),
			);
			const fileCut = pathCut < branch.length ? all.indexOf(branch[pathCut]!) : all.length;
			const tail = onlyRecordOf(all.slice(fileCut), compaction.id);
			const byId = new Map(tail.map(entry => [entry.id, entry]));
			const now = Date.now();
			const view: ResumedView = {
				tail,
				tailPath: branch.slice(pathCut).map(entry => byId.get(entry.id)!),
				record,
				now,
				history: entriesReader(all),
			};
			const read = resumedRead(view, readers.reducer, "restore");
			// No reducer starts from the record (an entry before its cut changed after it): the resume reads every entry.
			if (read === FENCED) return;
			const whole = readers.replaySnapshot(all, now);
			const frames = ledgerFramesOf(whole);
			const expected = await ledgerAnswers(readers, whole, whole, frames, now);
			const actual = await ledgerAnswers(readers, read, whole, frames, now);
			pluginCases.ledgerRestores++;
			pluginCases.ledgerFramesWaited += actual.waited;
			const differing = frames.flatMap((frame, index) =>
				actual.answers[index] === expected.answers[index]
					? []
					: [`${frame.event_id ?? frame.dedupe_key}: ${actual.answers[index]}`],
			);
			if (differing.length > 0) {
				failures.push(
					`${at}: a delivery ledger restored from the record of ${compaction.id} answers ` +
						`${differing.slice(0, 4).join(", ")} where one restored from every entry answers otherwise ` +
						`(${differing.length} frames)`,
				);
			}
		};
		/**
		 * The reads a resume makes at open and before its first retain, core and plugin, over `opened`, each by the
		 * reducer it reads. Hindsight's windows are read as its retains read them (`readMemoryTranscript`), streaming
		 * stored lines.
		 */
		const openReads = (opened: SessionManager): { reducer: string; read: () => unknown }[] => {
			const reads = [
				{ reducer: "core.model-context", read: () => opened.buildSessionContext() },
				{ reducer: "core.usage", read: () => opened.readReducer(usageReducer) },
				{ reducer: "core.todo", read: () => opened.readReducer(todoReducer, undefined) },
				{ reducer: "core.session-facts", read: () => opened.readReducer(sessionFactsReducer) },
				{ reducer: "core.branch-facts", read: () => opened.readReducer(branchFactsReducer) },
				{ reducer: "core.prompt-cache", read: () => opened.readReducer(promptCacheReducer) },
				{ reducer: "core.restorable-turn", read: () => opened.readReducer(restorableTurnReducer) },
				{ reducer: "core.turn-tail", read: () => opened.readReducer(turnTailReducer, "process-exit") },
				{ reducer: "core.memory-transcript", read: () => opened.readReducer(memoryTranscriptReducer, {}) },
				...[POD_BANK, MOVED_BANK].flatMap(bank => {
					const documentId = appendDocumentId(opened.getSessionId(), bank);
					return [
						{
							reducer: "core.memory-transcript",
							read: () =>
								readMemoryTranscript(opened, {
									scope: bank,
									documentId,
									append: { everyNTurns: 1, options: APPEND_OPTIONS },
								}),
						},
						{
							reducer: "core.memory-transcript",
							read: () => readMemoryTranscript(opened, { scope: bank, documentId, metadataOnly: true }),
						},
						{
							reducer: "core.memory-recall",
							read: () => opened.readReducer(recallReducer, { scope: bank, texts: recalls }),
						},
					];
				}),
			];
			if (!plugins) return reads;
			const read = (reducer: string, query: unknown) => ({
				reducer,
				read: () =>
					opened.readReducer(plugins.registered.get(reducer) as SessionReducer<unknown, unknown, unknown>, query),
			});
			return [
				...reads,
				read("pi-envoy.live-context", undefined),
				read("pi-envoy.legion-managed", undefined),
				read("pi-envoy.replay-ledger", "restore"),
				read("pi-envoy.held-notices", undefined),
				read("pi-envoy.card-times", [...new Set(cards.map(row => row.event))]),
				read("pi-envoy.card-reads", { cards: new Set(cards.map(row => row.card)), owed: new Set() }),
				read("pi-envoy.consumer-state", envoySession),
				read("pi-envoy.answers", { messages: [], position: false }),
				read("pi-envoy.handled-attempts", { attempts: [], messages: [] }),
				read("pi-envoy.command-receipts", { session: envoySession, keys: [] }),
				read("pi-envoy.user-turn-origins", []),
				read("pi-legion.controller-records", []),
				...[...new Set(workspace.map(row => row.notice))].map(notice =>
					read("pi-legion.workspace-notices", notice),
				),
			];
		};
		/**
		 * Opens a copy of the session file as the pods' next process does and, where the product reads it from its newest
		 * compaction on, makes the open's reads on it, one at a time. The fence may meet only a bounded reducer's typed
		 * error (`pastReducerBound`), counted by that reducer and its operation; any other fence, a load at admission, or
		 * another error fails. An open the product reads whole by design is counted apart.
		 */
		const resumedOpen = async (at: string) => {
			const started = performance.now();
			await session.flush();
			// A file under twice the first tail window is read whole by design: no open of it reads from a record.
			if (fs.statSync(session.getSessionFile()!).size < 2 * SESSION_TAIL_FIRST_WINDOW_BYTES) return;
			const copy = dir.join("resumed-open.jsonl");
			fs.mkdirSync(dir.join("resumed-open"), { recursive: true });
			fs.copyFileSync(session.getSessionFile()!, copy);
			const opened = await SessionManager.open(copy, dir.join("resumed-open"), new FileSessionStorage(), {
				suppressBreadcrumb: true,
			});
			const bounded = new Set(bounds.reducers.map(reducer => reducer.id));
			const hits = SessionManager.historyFenceHits.byOperation;
			try {
				if (opened.isHistoryLoaded()) {
					bounds.wholeOpens++;
				} else {
					bounds.opens++;
					await opened.admitHistory();
					if (opened.isHistoryLoaded()) failures.push(`${at}: the resumed open's admission read every entry`);
				}
				for (const { reducer, read } of opened.isHistoryLoaded() ? [] : openReads(opened)) {
					const before = { ...hits };
					try {
						await read();
					} catch (error) {
						if (!(error instanceof SessionHistoryNotLoadedError)) {
							failures.push(
								`${at}: the ${reducer} read of the resumed open threw ${String(error).slice(0, 300)}`,
							);
						}
					}
					for (const [message, count] of Object.entries(hits)) {
						const met = count - (before[message] ?? 0);
						if (met === 0) continue;
						const operation = message.replace(/^Cannot (.*?): the stored state[\s\S]*$/, "$1");
						const named = /^read (\S+) \(/.exec(operation)?.[1];
						if (named === undefined || !bounded.has(named)) {
							failures.push(
								`${at}: the ${reducer} read of the resumed open met the fence for "${operation}", which no ` +
									"bounded reducer's typed error starts",
							);
							continue;
						}
						const byOperation = (bounds.loads[named] ??= {});
						byOperation[operation] = (byOperation[operation] ?? 0) + met;
					}
				}
			} finally {
				await opened.close();
				fs.rmSync(copy, { force: true });
			}
			bounds.openMilliseconds += performance.now() - started;
		};
		const compact = async (midRun: boolean) => {
			// A summary takes seconds: every line is on disk when the compaction is written.
			await session.flush();
			const path = session.getBranch();
			const after = path.findLastIndex(entry => entry.type === "compaction") + 1;
			const kept = path[Math.max(after, path.length - 1 - int(48))]!;
			const entries = session.getEntries();
			const indexOf = new Map(entries.map((entry, index) => [entry.id, index]));
			const cut = indexOf.get(kept.id)!;
			const position = retainedPosition(entries, scope);
			if (plugins) {
				const beforeCut = <Row extends { id: string }>(rows: readonly Row[]) =>
					rows.filter(row => indexOf.get(row.id)! < cut);
				const shown = beforeCut(cards);
				const recent = Date.now() - 72 * HOUR;
				if (new Set(shown.map(row => row.card)).size > 64) pluginCases.cardReadsPastBound++;
				if (new Set(shown.map(row => row.event)).size > 128) pluginCases.cardEventsPastBound++;
				const recentRows = [...shown, ...beforeCut(ledger)].filter(row => row.at > recent);
				if (recentRows.length > 128) pluginCases.ledgerPastBound++;
				if (shown.some(row => row.at <= recent)) pluginCases.cardsPast72Hours++;
				// What the bounds at this cut drop: the events past the newest 128 or with no row of the last 72
				// hours, and the card ids past the newest 64.
				const newestOf = new Map<string, number>();
				for (const row of shown) newestOf.set(row.event, Math.max(newestOf.get(row.event) ?? row.at, row.at));
				const keptEvents = new Set(
					[...newestOf]
						.filter(([, at]) => at > recent)
						.sort(
							([left, leftAt], [right, rightAt]) =>
								rightAt - leftAt || (left < right ? -1 : left > right ? 1 : 0),
						)
						.slice(0, 128)
						.map(([event]) => event),
				);
				droppedEvents = new Set([...newestOf.keys()].filter(event => !keptEvents.has(event)));
				const lastShown = new Map<string, number>();
				shown.forEach((row, index) => lastShown.set(row.card, index));
				const keptCards = new Set(
					[...lastShown]
						.sort(([, left], [, right]) => right - left)
						.slice(0, 64)
						.map(([cardId]) => cardId),
				);
				droppedCards = new Set([...lastShown.keys()].filter(cardId => !keptCards.has(cardId)));
				if (new Set(beforeCut(handed).map(row => row.notice)).size > 16) pluginCases.handedPastBound++;
				if (new Set(beforeCut(workspace).map(row => row.notice)).size > 16) {
					pluginCases.workspaceNoticesPastBound++;
				}
			}
			Object.assign(probe, { base: undefined, composed: false });
			step();
			const id = session.appendCompaction(`summary ${written}`, undefined, kept.id, 1000);
			const compaction = session.getEntry(id) as CompactionEntry;
			const folded = structuredClone(
				entries.slice(0, cut).map(entry => {
					if (entry.type !== "compaction") return entry;
					const { resume: _resume, resumeLeftOut: _leftOut, ...rest } = entry;
					return rest as SessionEntry;
				}),
			);
			const onPath = new Set(path.map(entry => entry.id));
			for (const reducer of boundsPassed(
				bounds.reducers,
				folded,
				onPath,
				compaction.resume?.builtAt ?? Date.now(),
			)) {
				bounds.passed[reducer]++;
			}
			sinceCompaction = 0;
			compactEvery = 120 + int(300);
			if (midRun) cases.midRunCompactions++;
			const at = `seed ${seed} at entry ${entries.length}`;
			const base = probe.base;
			const baseAt =
				probe.composed && base ? records.findIndex(record => Bun.deepEquals(record.states, base.states)) : -1;
			if (probe.composed) {
				cases.composed++;
				if (baseAt === -1) failures.push(`${at}: built on a record no earlier compaction holds`);
			}
			if (baseAt !== -1) {
				const from = records[baseAt]!.cut;
				const before = records[baseAt - 1]?.cut;
				if (position.index !== -1 && position.index < from) {
					cases.stretchAcrossCompaction++;
					if (before !== undefined && position.index < before) cases.stretchAcrossTwoCompactions++;
				}
				const span = entries.slice(from, cut);
				if (
					span.some(
						entry =>
							entry.type === "custom" &&
							(entry.customType === HINDSIGHT_APPEND_ENTRY_TYPE ||
								entry.customType === HINDSIGHT_APPEND_PENDING_ENTRY_TYPE),
					)
				) {
					cases.appendRecordsOnPreviousRecord++;
				}
				if (
					span.some(entry => {
						const call = callOf.get(entry.id);
						return call !== undefined && indexOf.get(call)! < from;
					})
				) {
					cases.resultsAcrossCut++;
				}
				if (
					span.some(
						entry =>
							entry.type === "message" &&
							entry.message.role === "assistant" &&
							entry.message.content.some(
								block =>
									block.type === "toolCall" &&
									callers.get(block.id)!.some(caller => indexOf.get(caller)! < from),
							),
					)
				) {
					cases.repeatedCallsAcrossCut++;
				}
			}
			const anew = buildResumeRecordCandidate(
				fromEveryEntry(session, compaction, compaction.resume?.builtAt ?? Date.now()),
			);
			const whole = anew && sealedFromFile(anew, session.getSessionFile()!);
			if (!compaction.resume) {
				const fits = whole !== undefined && recordWithinCap(whole) !== undefined;
				failures.push(
					`${at}: no record (${compaction.resumeLeftOut?.cause ?? "unmarked"}), where the one built from every ` +
						`entry ${fits ? "fits" : "passes"} the cap`,
				);
			} else {
				const difference = firstDifference(
					{ ...shape(compaction.resume), ids: compaction.resume.ids },
					{ ...shape(whole), ids: whole?.ids },
					"",
				);
				const basis = probe.composed ? "on the previous record" : "from every entry";
				if (difference) {
					failures.push(`${at}: built ${basis}, ${difference}`);
				} else {
					// Equal decoded states can still be stored as other bytes: the order of an object's keys is kept.
					const stored = Object.entries(compaction.resume.reducers.states).filter(
						([reducer, encoded]) => encoded !== whole!.reducers.states[reducer],
					);
					for (const [reducer] of stored) {
						const [composed, anew] = [compaction.resume, whole!].map(record =>
							JSON.stringify(decodeReducerState(record.reducers, reducer)),
						);
						let index = 0;
						while (composed![index] === anew![index]) index++;
						const near = (text: string) => text.slice(Math.max(0, index - 80), index + 80);
						failures.push(
							`${at}: built ${basis}, the stored state of ${reducer} differs, its decoded state equal; its ` +
								`text first differs at ${index}: …${near(composed!)}… on the previous record, ` +
								`…${near(anew!)}… from every entry`,
						);
					}
				}
				for (const reducer of plugins?.reducers ?? []) {
					if (!Object.hasOwn(compaction.resume.reducers.states, reducer)) {
						failures.push(`${at}: the record holds no state of ${reducer}`);
					}
				}
				records.push({ states: compaction.resume.reducers.states, cut });
				newest = compaction;
				if (plugins) await compareLedgerRestore(compaction, at);
				await resumedOpen(at);
			}
			context = context.filter(result => indexOf.get(result)! >= cut);
			rereadDue = true;
		};
		const agentEnd = () => {
			if (!retainDue) return;
			if (lastTurnRetains > 0) lastTurnRetain();
			else appendRetain();
		};
		const run = async (byUser: boolean, brief = false) => {
			if (plugins) idleOrRestart();
			if (byUser) user();
			else if (plugins && next() < 0.85) {
				// Cards that came while the agent worked reach it together, at its next run.
				for (let queued = next() < 0.3 ? 1 + int(6) : 1; queued > 0; queued--) card();
			} else {
				step();
				session.appendCustomMessageEntry("irc:incoming", `notice ${written}`, true);
			}
			if (plugins) request(byUser);
			const replies = brief ? 1 : 1 + int(next() < 0.2 ? 16 : 5);
			for (let n = 1; n <= replies; n++) {
				const calls = reply(n === replies ? 0 : 1 + int(next() < 0.3 ? 4 : 2));
				// Parallel calls return in any order, with the agent's own entries between their results.
				for (let left = calls.length; left > 0; left--) {
					const [call] = calls.splice(int(left), 1);
					while (next() < 0.3) event();
					if (sinceCompaction >= compactEvery && next() < 0.2) await compact(true);
					result(call!);
				}
			}
			agentEnd();
		};

		await run(true);
		// A chat runs three times as long, so its user turns pass the newest 256 that turn origins keep.
		while (written < (chatty ? 3 * length : length)) {
			if (chatty && next() < 0.7) {
				await run(true, true);
			} else if (sinceUser >= userGap) {
				userGap = 60 + int(600);
				await run(true);
			} else {
				const roll = next();
				if (roll < 0.75) await run(false);
				else if (roll < 0.88 || context.length === 0) event();
				else if (roll < 0.96) prune();
				else await elide();
			}
			if (next() < 0.2) sideEntry();
			if (sinceCompaction >= compactEvery) await compact(false);
		}
		if (plugins && newest) await compareLedgerRestore(newest, `seed ${seed} at the head`);
		if (newest) await resumedOpen(`seed ${seed} at the head`);
	} finally {
		await session.close();
	}
}

describe("a record built on the previous record", () => {
	it("equals one built from every entry where a hidden recall message repeats a recall text the bound trimmed", () => {
		setSystemTime(new Date(NOW));
		const session = SessionManager.inMemory();
		persistRecall(session, "bank", { text: "old recall", memories: [] });
		user(session, "after old");
		persistRecall(session, "bank", { text: "new recall", memories: [] });
		user(session, "after new");
		expect(compact(session, "first").resume).toBeDefined();
		session.appendCustomMessageEntry(MEMORY_RECALL_MESSAGE_TYPE, "old recall", false);
		const second = compact(session, "second");
		const composed = decodeReducerState(second.resume!.reducers, recallReducer.id);
		const whole = decodeReducerState(builtAnew(session, second).reducers, recallReducer.id);
		expect(composed).toEqual(whole);
		expect(composed).toMatchObject({ scopes: { bank: { hidden: { text: "old recall" } } } });
	});

	it("equals one built from every entry where a Mnemopi cursor arrives late and widens the retain window", async () => {
		setSystemTime(new Date(NOW));
		using dir = TempDir.createSync("@omp-record-composition-");
		await Settings.init({
			agentDir: dir.path(),
			inMemory: true,
			overrides: { "memory.backend": "mnemopi", "mnemopi.retainEveryNTurns": 10 },
		});
		const session = SessionManager.inMemory();
		for (let turn = 1; turn <= 21; turn++) user(session, `turn ${turn}`);
		expect(compact(session, "first").resume).toBeDefined();
		// A retain that captured the transcript at turn 8 appends its cursor only now.
		session.appendCustomEntry(MNEMOPI_RETAIN_CURSOR_ENTRY_TYPE, { scope: "bank", userTurns: 8 });
		const second = compact(session, "second");
		const composed = decodeReducerState(second.resume!.reducers, memoryTranscriptReducer.id);
		const whole = decodeReducerState(builtAnew(session, second).reducers, memoryTranscriptReducer.id);
		expect(composed).toEqual(whole);
	});

	it("over 400 generated sessions with Hindsight appended to as the pods run it, equals one built from every entry", async () => {
		registerCarryRule(AGENT_EVENT_TYPE, "none");
		using settingsDir = TempDir.createSync("@omp-composition-hindsight-settings-");
		setSystemTime(new Date(NOW));
		await Settings.init({ agentDir: settingsDir.path(), inMemory: true, overrides: POD_MEMORY_SETTINGS });
		// With OMP_TEST_RESUME_EXTENSIONS, the plugins register their reducers and carry rules before any session.
		let plugins: PluginRun | undefined;
		if (RESUME_EXTENSIONS.length > 0) {
			const before = new Set(sessionReducerIdentities().map(item => item.id));
			const registering = spyOn(sessionReducersModule, "registerSessionReducer");
			const loaded = await loadExtensions(RESUME_EXTENSIONS, settingsDir.path());
			const registered = registering.mock.calls.map(([reducer]) => reducer);
			registering.mockRestore();
			expect(loaded.errors).toEqual([]);
			const reducers = sessionReducerIdentities()
				.map(item => item.id)
				.filter(id => !before.has(id));
			expect(reducers).toEqual(expect.arrayContaining(PLUGIN_REDUCERS));
			const replayLedger = registered.find(reducer => reducer.id === "pi-envoy.replay-ledger");
			expect(replayLedger).toBeDefined();
			// pi-envoy is no dependency of this package: its full-scan reader and envoy-client's delivery ledger come from
			// the pi-envoy tree OMP_TEST_RESUME_EXTENSIONS names.
			const envoy = RESUME_EXTENSIONS.find(file => file.endsWith(path.join("pi-envoy", "extensions", "envoy.ts")));
			expect(envoy).toBeDefined();
			const missedMessages = path.join(path.dirname(envoy!), "..", "src", "missed-messages.ts");
			const { replaySnapshot, replayOmissions } = await import(missedMessages);
			const { createDeliveryLedger } = await import(
				Bun.resolveSync("@legion/envoy-client/delivery-ledger", path.dirname(missedMessages))
			);
			plugins = {
				reducers,
				registered: new Map(registered.map(reducer => [reducer.id, reducer as AnySessionReducer])),
				ledger: {
					reducer: replayLedger as LedgerReaders["reducer"],
					replaySnapshot,
					replayOmissions,
					createDeliveryLedger,
				},
				cases: noPluginCases(),
			};
		}
		const bounds = boundChecks([
			...coreSessionReducers().map(([reducer]) => reducer),
			...(plugins?.registered.values() ?? []),
		]);
		// Whether a compaction's record was built on the previous record, and on which, or from every entry where a
		// reducer's `exact` refused its state on the previous record.
		const probe: CompositionProbe = { composed: false };
		const refused: Record<string, number> = {};
		const fold = sessionReducersModule.foldSessionReducers;
		const spy = spyOn(sessionReducersModule, "foldSessionReducers").mockImplementation(
			(entries, onPath, builtAt, base, maxBytes) => {
				if (!base) return fold(entries, onPath, builtAt, base, maxBytes);
				probe.base = base;
				try {
					const states = fold(entries, onPath, builtAt, base, maxBytes);
					probe.composed = true;
					return states;
				} catch (error) {
					if (error instanceof SessionReducerStateInexact) {
						refused[error.reducerId] = (refused[error.reducerId] ?? 0) + 1;
					}
					throw error;
				}
			},
		);
		const cases: HindsightCases = {
			composed: 0,
			stretchAcrossCompaction: 0,
			stretchAcrossTwoCompactions: 0,
			appendRecordsOnPreviousRecord: 0,
			resultsAcrossCut: 0,
			repeatedCallsAcrossCut: 0,
			delayedResults: 0,
			repeatedCallIds: 0,
			longUserGaps: 0,
			appendClaims: 0,
			appendMarkers: 0,
			stateMarkers: 0,
			replaces: 0,
			refusedWrites: 0,
			conflicts: 0,
			heldOperations: 0,
			unfinished: 0,
			finished: 0,
			lastTurnRetains: 0,
			movedScopeFirstAppends: 0,
			unionMarkers: 0,
			olderMarkers: 0,
			changedFileEntities: 0,
			openClaimsCovered: 0,
			coveredClaimsRefused: 0,
			coveredClaimsAccepted: 0,
			prunes: 0,
			elisions: 0,
			midRunCompactions: 0,
		};
		const failures: string[] = [];
		try {
			for (let seed = 1; seed <= 400 && failures.length < 12; seed++) {
				await hindsightSession(seed, probe, cases, failures, bounds, plugins);
				// The spy keeps each call's arguments, every entry a build folded: drop them with the session.
				spy.mockClear();
			}
		} finally {
			spy.mockRestore();
		}
		const maxRssMiB = Math.round(process.resourceUsage().maxRSS / 1024);
		console.log("HINDSIGHT_COMPOSITION_CASES", JSON.stringify({ ...cases, refusedByExact: refused, maxRssMiB }));
		if (plugins) console.log("PLUGIN_CASES", JSON.stringify({ reducers: plugins.reducers, ...plugins.cases }));
		console.log(
			"BOUNDS",
			JSON.stringify({
				passed: bounds.passed,
				loads: bounds.loads,
				opens: bounds.opens,
				wholeOpens: bounds.wholeOpens,
				openSeconds: Math.round(bounds.openMilliseconds / 1000),
			}),
		);
		expect(failures).toEqual([]);
		// Each bounded reducer drops something before some cut, but those whose bound drops nothing; and opens read from
		// a record.
		expect({
			neverPassed: Object.keys(bounds.passed).filter(
				id => !BOUNDS_THAT_DROP_NOTHING.includes(id) && bounds.passed[id] === 0,
			),
			droppedByNone: BOUNDS_THAT_DROP_NOTHING.filter(id => bounds.passed[id] !== 0),
			opensFromRecord: bounds.opens > 0,
		}).toEqual({ neverPassed: [], droppedByNone: [], opensFromRecord: true });
		// The generator makes each case it checks.
		expect(Object.entries(cases).filter(([, count]) => count === 0)).toEqual([]);
		if (plugins) expect(Object.entries(plugins.cases).filter(([, count]) => count === 0)).toEqual([]);
	}, 900_000);
});

describe("a record left out for its size", () => {
	it("is built again once a copy it counted stops being in force", () => {
		setSystemTime(new Date(NOW));
		registerCarryRule("composition.expiring", "all", { maxAgeMs: 1000 });
		const session = SessionManager.inMemory();
		session.appendCustomEntry("composition.expiring", { body: "x".repeat(270_000) });
		const first = compact(session, "first");
		expect(first.resume).toBeUndefined();
		expect(first.resumeLeftOut?.retryAt).toBe(NOW + 1000);
		setSystemTime(new Date(NOW + 500));
		const early = compact(session, "early");
		expect(early.resume).toBeUndefined();
		expect(early.resumeLeftOut).toEqual(first.resumeLeftOut);
		setSystemTime(new Date(NOW + 2000));
		const later = compact(session, "later");
		expect(later.resume).toBeDefined();
		expect(later.resume!.carried).toEqual([]);
	});

	it("takes no retry time from a boundary carried after its expiry", () => {
		setSystemTime(new Date(NOW));
		registerMultiKeyRule();
		const session = SessionManager.inMemory();
		// The first entry is the newest of key "b" and in force for an hour; the second, already expired, is the newest of
		// key "a" the first also names, so the record carries it as that key's boundary.
		session.appendCustomEntry("composition.multi-key", { keys: ["a", "b"], until: NOW + 3_600_000 });
		session.appendCustomEntry("composition.multi-key", { keys: ["a"], until: NOW - 1000, body: "x".repeat(270_000) });
		const first = compact(session, "first");
		expect(first.resume).toBeUndefined();
		expect(first.resumeLeftOut?.retryAt).toBe(NOW + 3_600_000);
		const second = compact(session, "second");
		const third = compact(session, "third");
		expect([second.resumeLeftOut?.compactionId, third.resumeLeftOut?.compactionId]).toEqual([first.id, first.id]);
	});

	it("counts a boundary's bytes until the copy that keeps it goes out of force", () => {
		setSystemTime(new Date(NOW));
		registerMultiKeyRule();
		const session = SessionManager.inMemory();
		// The first entry keeps the expired second one as the boundary of key "a" for ten days; the third, small, goes
		// out of force in an hour, which leaves the boundary carried and the record past the cap.
		session.appendCustomEntry("composition.multi-key", { keys: ["a", "b"], until: NOW + 10 * 86_400_000 });
		session.appendCustomEntry("composition.multi-key", { keys: ["a"], until: NOW - 1000, body: "x".repeat(270_000) });
		session.appendCustomEntry("composition.multi-key", { keys: ["c"], until: NOW + 3_600_000 });
		const first = compact(session, "first");
		expect(first.resume).toBeUndefined();
		expect(first.resumeLeftOut?.retryAt).toBe(NOW + 10 * 86_400_000);
	});

	it("builds again only once the copies it counted would fit, while copies written faster than they expire keep it past the cap", () => {
		const minute = 60_000;
		registerCarryRule("composition.timed", "all", { maxAgeMs: 60 * minute });
		const session = SessionManager.inMemory();
		let compactions = 0;
		let builds = 0;
		for (let at = 1; at <= 240; at++) {
			setSystemTime(new Date(NOW + at * minute));
			session.appendCustomEntry("composition.timed", { at, body: "x".repeat(30_000) });
			user(session, `turn ${at}`);
			if (at % 5 !== 0) continue;
			const compaction = compact(session, `${at}`);
			compactions++;
			if (built(compaction)) builds++;
		}
		// Eight copies fit the cap and nine do not, so a build that counts an hour of copies waits until all but the
		// newest eight of them are out of force: about once an hour, where the soonest single expiry builds again at
		// nearly every compaction.
		expect(compactions).toBe(48);
		expect(builds).toBeLessThanOrEqual(7);
	});

	it("measures a copy a patch made smaller as the writer copies it, so its mark can lift", async () => {
		setSystemTime(new Date(NOW));
		registerCarryRule("composition.expiring-prefix", "all", { maxAgeMs: 1000 });
		registerCarryRule("composition.permanent", "all");
		using dir = TempDir.createSync("@omp-composition-patched-");
		const session = await fileSession(dir);
		try {
			user(session, "seed");
			for (let n = 0; n < 2; n++) {
				session.appendCustomEntry("composition.expiring-prefix", { body: "x".repeat(140_000) });
			}
			const permanent = session.appendCustomMessageEntry("composition.permanent", "p".repeat(300_000), false);
			await session.flush();
			// The patch leaves the entry's stored line 300,000 characters long, where its copy holds five.
			await session.patchEntries([{ entryId: permanent, entry: { content: "short" } }]);
			const first = compact(session, "first");
			expect(first.resume).toBeUndefined();
			expect(first.resumeLeftOut).toMatchObject({ cause: "copies", retryAt: NOW + 1000 });
			setSystemTime(new Date(NOW + 2000));
			expect(compact(session, "second").resume).toBeDefined();
		} finally {
			await session.close();
		}
	});

	it("measures a copy whose mask changed as the mask writes it, so its mark can lift", async () => {
		using dir = TempDir.createSync("@omp-composition-masked-");
		setSystemTime(new Date(NOW));
		await Settings.init({ agentDir: dir.path(), inMemory: true, overrides: { "secrets.maskSessionStore": true } });
		const secret = plainYml("synthetic-composition-secret-517204");
		await maskRules(dir, secret);
		registerCarryRule("composition.expiring-masked", "all", { maxAgeMs: 10 * 60_000 });
		registerCarryRule("composition.permanent", "all");
		const writer = await fileSession(dir);
		writer.setStoreMasking({ enabled: () => true, agentDir: dir.path() });
		const written = Date.now();
		for (let n = 0; n < 2; n++) {
			writer.appendCustomEntry("composition.expiring-masked", { body: "x".repeat(140_000) });
		}
		writer.appendCustomMessageEntry("composition.permanent", "0123456789abcdef".repeat(20_000), false);
		await writer.flush();
		const file = writer.getSessionFile()!;
		await writer.close();
		// The rule comes after the line was written: the line holds 320,000 digits that the mask now hides. A session
		// that reads the file back finds that line changed, and the others as they were.
		await maskRules(dir, `${secret}\n${HEX_RULE}`);
		const session = await SessionManager.open(file, undefined, new FileSessionStorage(), {
			suppressBreadcrumb: true,
		});
		session.setStoreMasking({ enabled: () => true, agentDir: dir.path() });
		try {
			if (!session.isHistoryLoaded()) await session.loadHistory();
			const first = compact(session, "first");
			expect(first.resume).toBeUndefined();
			expect(first.resumeLeftOut).toMatchObject({ cause: "copies", retryAt: written + 10 * 60_000 });
			expect(compact(session, "second").resumeLeftOut?.compactionId).toBe(first.id);
			// Once the large copies are out of force the mark lifts; the changed mask still keeps the record out.
			setSystemTime(new Date(written + 10 * 60_000));
			const third = compact(session, "third");
			expect(third.resumeLeftOut).toBeUndefined();
			expect(third.resume).toBeUndefined();
		} finally {
			await session.close();
		}
	});

	it("asks whether the mask changed a copy only until the first that it did", async () => {
		using dir = TempDir.createSync("@omp-composition-mask-once-");
		setSystemTime(new Date(NOW));
		await Settings.init({ agentDir: dir.path(), inMemory: true, overrides: { "secrets.maskSessionStore": true } });
		const secret = plainYml("synthetic-composition-secret-517204");
		await maskRules(dir, secret);
		const writer = await fileSession(dir);
		writer.setStoreMasking({ enabled: () => true, agentDir: dir.path() });
		// A type no rule names is carried wherever it lies: five copies whose digits a later rule hides.
		for (let n = 0; n < 5; n++)
			writer.appendCustomEntry("composition.digits", { body: "0123456789abcdef".repeat(10) });
		await writer.flush();
		const file = writer.getSessionFile()!;
		await writer.close();
		await maskRules(dir, `${secret}\n${HEX_RULE}`);
		const session = await SessionManager.open(file, undefined, new FileSessionStorage(), {
			suppressBreadcrumb: true,
		});
		session.setStoreMasking({ enabled: () => true, agentDir: dir.path() });
		try {
			if (!session.isHistoryLoaded()) await session.loadHistory();
			const omissions = () => Object.values(SessionManager.storeMaskRecordOmissions).reduce((sum, n) => sum + n, 0);
			const before = omissions();
			// The session warns of and counts each refusal it answers; one build refuses once.
			expect(compact(session, "first").resume).toBeUndefined();
			expect(omissions() - before).toBe(1);
		} finally {
			await session.close();
		}
	});

	it("measures a previous record's copy as the writer copies it, with an image as its blob reference", async () => {
		setSystemTime(new Date(NOW));
		using dir = TempDir.createSync("@omp-composition-held-image-");
		const session = await fileSession(dir);
		try {
			// A type no rule names is carried wherever it lies; the entry holds 400,000 characters of image data.
			session.appendCustomMessageEntry(
				"composition.image-notice",
				[
					{ type: "text", text: "a screenshot" },
					{ type: "image", data: Buffer.alloc(300_000, 7).toString("base64"), mimeType: "image/png" },
				],
				true,
			);
			user(session, "after the image");
			expect(compact(session, "first").resume).toBeDefined();
			user(session, "after the first compaction");
			expect(compact(session, "second").resume).toBeDefined();
		} finally {
			await session.close();
		}
	});

	it("builds again past the cap of the reducer states only as the session doubles", () => {
		setSystemTime(new Date(NOW));
		registerBigStateReducer();
		const session = SessionManager.inMemory();
		session.appendCustomEntry("composition.state", { body: STATE_BODY });
		let builds = 0;
		for (let turn = 1; turn <= 400; turn++) {
			user(session, `turn ${turn} ${"t".repeat(2_000)}`);
			if (turn % 4 !== 0) continue;
			const compaction = compact(session, `${turn}`);
			expect(compaction.resumeLeftOut?.cause).toBe("states");
			if (built(compaction)) builds++;
		}
		// Every entry can change the states; each build waits for the session to add what the one before read.
		expect(builds).toBeLessThanOrEqual(Math.log2(session.getEntries().length) + 2);
	});

	it("builds again past the cap of keyed copies only as the session doubles", () => {
		setSystemTime(new Date(NOW));
		registerCarryRule("composition.keyed", "newest", { key: "key" });
		const session = SessionManager.inMemory();
		let marked = 0;
		let builds = 0;
		for (let turn = 1; turn <= 400; turn++) {
			// A new key each turn: the newest copies only grow, and each new entry is one that could replace a copy.
			session.appendCustomEntry("composition.keyed", { key: `k${turn}`, body: "k".repeat(3_000) });
			if (turn % 4 !== 0) continue;
			const compaction = compact(session, `${turn}`);
			const mark = compaction.resumeLeftOut;
			if (!mark) continue;
			marked++;
			// The first build past the cap can be the states' with the copies just under it; later ones are the copies'.
			expect(["selection", "states"]).toContain(mark.cause);
			if (built(compaction)) builds++;
		}
		expect(marked).toBeGreaterThan(50);
		expect(builds).toBeLessThanOrEqual(Math.log2(session.getEntries().length) + 2);
	});

	it("keeps a mark of the copies across patch and prune records that change no copy it counts", async () => {
		setSystemTime(new Date(NOW));
		registerCarryRule("composition.expiring-held", "all", { maxAgeMs: 10 * 60_000 });
		registerCarryRule("composition.permanent", "all");
		using dir = TempDir.createSync("@omp-composition-uncarried-");
		const session = await fileSession(dir);
		try {
			for (let n = 0; n < 2; n++) {
				session.appendCustomEntry("composition.expiring-held", { body: "x".repeat(140_000) });
			}
			const permanent = session.appendCustomMessageEntry("composition.permanent", "a small copy", false);
			const asked = user(session, "a question");
			const result = session.appendMessage({
				role: "toolResult",
				toolCallId: "call-1",
				toolName: "read",
				content: [{ type: "text", text: "a result" }],
				isError: false,
				timestamp: Date.now(),
			});
			const first = compact(session, "first");
			expect(first.resumeLeftOut?.cause).toBe("copies");
			await session.patchEntries([{ entryId: asked, message: { content: "a patched question" } }]);
			session.appendCustomEntry(TOOL_RESULT_PRUNE_CUSTOM_TYPE, {
				results: [{ entryId: result, notice: "pruned", prunedAt: Date.now() }],
			});
			expect(compact(session, "second").resumeLeftOut?.compactionId).toBe(first.id);
			// A patch of a copy the mark counted can make the record smaller: the next compaction builds again.
			await session.patchEntries([{ entryId: permanent, entry: { content: "patched" } }]);
			expect(built(compact(session, "third"))).toBe(true);
		} finally {
			await session.close();
		}
	});

	it("lifts a mark of the copies when a patch makes a counted copy one its rule no longer accepts", async () => {
		setSystemTime(new Date(NOW));
		registerAcceptedRule();
		const session = SessionManager.inMemory();
		const target = session.appendCustomMessageEntry("composition.accepted", `active:${"x".repeat(300_000)}`, false);
		const first = compact(session, "first");
		expect(first.resumeLeftOut?.cause).toBe("copies");
		// After the patch the rule takes the entry no more, so the record carries no copy of it.
		await session.patchEntries([{ entryId: target, entry: { content: "closed" } }]);
		expect(compact(session, "second").resume).toBeDefined();
	});

	it("over 400 generated sessions, skips a build only where the record from every entry cannot fit", async () => {
		const minute = 60_000;
		registerCarryRule("composition.expiring-large", "all", { maxAgeMs: 30 * minute });
		registerCarryRule("composition.permanent", "all");
		registerAcceptedRule();
		registerMultiKeyRule();
		registerBigStateReducer();
		using settingsDir = TempDir.createSync("@omp-composition-generated-");
		setSystemTime(new Date(NOW));
		await Settings.init({
			agentDir: settingsDir.path(),
			inMemory: true,
			overrides: { "secrets.maskSessionStore": true },
		});
		const secret = plainYml("synthetic-composition-secret-517204");
		// The truth at each compaction: the record a build from every entry gives, with no mark and no cap, through
		// the writer's own copy, which stores images as blob references and masks what the mask hides.
		const build = resumeRecordModule.buildResumeRecord;
		const captured: { whole?: ResumeRecord; truth?: ResumeRecord } = {};
		const spy = spyOn(resumeRecordModule, "buildResumeRecord").mockImplementation(source => {
			captured.whole = buildResumeRecordCandidate(source, undefined, true);
			captured.truth = captured.whole && recordWithinCap(captured.whole);
			return build(source);
		});
		const failures: string[] = [];
		const cases = {
			skipped: 0,
			skippedInGrowthWindow: 0,
			rebuiltAfterMark: 0,
			markedWithExpiredBoundary: 0,
			patchedBeforeOverflow: 0,
			patchedAfterOverflow: 0,
			patchedOutOfItsRule: 0,
			keptAcrossUncarriedChange: 0,
			markedPastChangedMask: 0,
			carriedImage: 0,
			refused: 0,
			copies: 0,
			selection: 0,
			states: 0,
		};
		try {
			for (let seed = 1; seed <= 400 && failures.length < 12; seed++) {
				const next = seeded(seed);
				setSystemTime(new Date(NOW + seed * 86_400_000));
				// Each session reads mask sources of its own, so a rule an earlier session added never hides its text.
				using agentDir = TempDir.createSync("@omp-composition-masks-");
				await maskRules(agentDir, secret);
				using dir = TempDir.createSync("@omp-composition-seed-");
				const session = await fileSession(dir);
				session.setStoreMasking({ enabled: () => true, agentDir: agentDir.path() });
				const permanents: string[] = [];
				const accepted = new Set<string>();
				const large: string[] = [];
				const asked: string[] = [];
				const results: string[] = [];
				let hexWritten = false;
				let masked = false;
				let overflowed = false;
				let readPastCap = 0;
				// What the entries since the compaction that holds the newest record or mark can do to the record, by
				// the test's own account.
				const unchanged = () => ({ patchedCopy: false, newest: false, uncarriedChange: false, maskChange: false });
				let since = unchanged();
				for (let step = 1; step <= 60; step++) {
					setSystemTime(new Date(Date.now() + Math.floor(next() * 5 * minute)));
					const roll = next();
					if (roll < 0.1) {
						// Two large copies in force pass the cap; one alone does not.
						session.appendCustomEntry("composition.expiring-large", { step, body: "x".repeat(140_000) });
					} else if (roll < 0.17) {
						// A newest copy of one or two keys, some already expired, so that a copy naming both keys
						// carries an expired newest one of the other key as its boundary.
						const keys = next() < 0.5 ? ["k1", "k2"] : [next() < 0.5 ? "k1" : "k2"];
						const until = Date.now() + Math.floor((next() - 0.3) * 20 * minute);
						const body = next() < 0.5 ? "x".repeat(140_000) : "";
						session.appendCustomEntry("composition.multi-key", { step, keys, until, body });
						since.newest = true;
					} else if (roll < 0.21) {
						// A permanent copy, at times of 320,000 hex digits, which passes the cap alone: a patch that
						// shrinks it, or a later mask rule that hides it, decides whether the record can fit again.
						// Half are of a rule that takes only an entry that starts "active:", which a patch can end.
						const hex = next() < 0.5;
						hexWritten ||= hex && !masked;
						const body = hex ? "0123456789abcdef".repeat(20_000) : `permanent ${step}`;
						const taken = next() < 0.5;
						const id = taken
							? session.appendCustomMessageEntry("composition.accepted", `active:${body}`, false)
							: session.appendCustomMessageEntry("composition.permanent", body, false);
						permanents.push(id);
						if (taken) accepted.add(id);
						if (hex) large.push(id);
					} else if (roll < 0.25 && permanents.length > 0) {
						// Most patches shrink a large copy, the newest first, so that the copies can fit again.
						const target =
							large.length > 0 && next() < 0.8
								? large.pop()!
								: permanents[Math.floor(next() * permanents.length)]!;
						// The entry's line is on disk first, as a patch of an older entry finds it: the line keeps its
						// length, and only the copy shrinks.
						await session.flush();
						const content = accepted.has(target) ? `closed ${step}` : `patched ${step}`;
						await session.patchEntries([{ entryId: target, entry: { content } }]);
						since.patchedCopy = true;
						if (accepted.has(target)) cases.patchedOutOfItsRule++;
						if (overflowed) cases.patchedAfterOverflow++;
						else cases.patchedBeforeOverflow++;
					} else if (roll < 0.28 && asked.length > 0) {
						const target = asked[Math.floor(next() * asked.length)]!;
						await session.patchEntries([{ entryId: target, message: { content: `patched ${step}` } }]);
						since.uncarriedChange = true;
					} else if (roll < 0.31 && results.length > 0) {
						const target = results[Math.floor(next() * results.length)]!;
						session.appendCustomEntry(TOOL_RESULT_PRUNE_CUSTOM_TYPE, {
							results: [{ entryId: target, notice: "pruned", prunedAt: Date.now() }],
						});
						since.uncarriedChange = true;
					} else if (roll < 0.33) {
						// A type no rule names, carried wherever it lies: its image goes to a blob.
						session.appendCustomMessageEntry(
							"composition.image-notice",
							[
								{ type: "text", text: `image ${step}` },
								{ type: "image", data: Buffer.alloc(150_000, step).toString("base64"), mimeType: "image/png" },
							],
							true,
						);
					} else if (roll < 0.35) {
						// One state in three passes the cap; the others bring the states back under it.
						const body = next() < 1 / 3 ? STATE_BODY : "";
						session.appendCustomEntry("composition.state", { step, body });
					} else if (roll < 0.36 && !masked) {
						await maskRules(agentDir, `${secret}\n${HEX_RULE}`);
						masked = true;
						since.maskChange = true;
					} else if (roll < 0.55) {
						asked.push(user(session, `turn ${step}`));
					} else if (roll < 0.62) {
						results.push(
							session.appendMessage({
								role: "toolResult",
								toolCallId: `call-${step}`,
								toolName: "read",
								content: [{ type: "text", text: `result ${step}` }],
								isError: false,
								timestamp: Date.now(),
							}),
						);
					} else if (roll < 0.8) {
						session.appendCustomEntry("composition.small", { step });
					} else {
						const holder = session
							.getBranch()
							.findLast(
								entry =>
									entry.type === "compaction" &&
									(entry.resume !== undefined || entry.resumeLeftOut !== undefined),
							) as CompactionEntry | undefined;
						const before = holder?.resume ? undefined : holder?.resumeLeftOut;
						Object.assign(captured, { whole: undefined, truth: undefined });
						const compaction = compact(session, `${step}`);
						const mark = compaction.resumeLeftOut;
						const at = `seed ${seed} step ${step}`;
						const { whole, truth } = captured;
						const fits = truth !== undefined;
						if (compaction.resume) {
							if (!Bun.deepEquals(shape(compaction.resume), shape(truth))) {
								failures.push(`${at}: a record other than the one built from every entry`);
							}
							if (before) cases.rebuiltAfterMark++;
							const image = compaction.resume.carried.some(
								({ entry }) =>
									entry.type === "custom_message" && entry.customType === "composition.image-notice",
							);
							if (image) cases.carriedImage++;
						} else if (mark && mark.compactionId !== compaction.id) {
							cases.skipped++;
							if (since.uncarriedChange) cases.keptAcrossUncarriedChange++;
							if (fits) {
								// A mark of the selection or the states may skip a record that fits only until the
								// session has grown by what the mark's build read.
								if (mark.cause === "copies" || mark.grownBytes! >= mark.readBytes!) {
									failures.push(`${at}: skipped a record that fits, under a mark of the ${mark.cause}`);
								} else cases.skippedInGrowthWindow++;
							}
						} else if (mark) {
							overflowed = true;
							cases[mark.cause]++;
							if (fits) failures.push(`${at}: marked a record that fits`);
							if (mark.retryAt !== undefined && mark.retryAt <= Date.now()) {
								failures.push(`${at}: a mark whose retry time is not after its build`);
							}
							if (mark.cause !== "copies") readPastCap += mark.readBytes!;
							if (masked && hexWritten) cases.markedPastChangedMask++;
							// A build past the cap before the earlier mark's retry time follows an entry that can make
							// the record smaller under that mark's cause, or a change of the mask rules.
							if (before && (before.retryAt === undefined || Date.now() < before.retryAt)) {
								const shrinkable =
									since.maskChange ||
									since.patchedCopy ||
									(before.cause === "selection" && since.newest) ||
									before.cause === "states";
								if (!shrinkable) failures.push(`${at}: built past the cap with nothing to shrink it`);
							}
							const expiredBoundary = whole?.carried.some(({ entry }) => {
								const data = entry.type === "custom" ? (entry.data as { until?: unknown }) : undefined;
								return (
									entry.type === "custom" &&
									entry.customType === "composition.multi-key" &&
									typeof data?.until === "number" &&
									data.until <= Date.now()
								);
							});
							if (expiredBoundary) cases.markedWithExpiredBoundary++;
						} else {
							// Neither a record nor a mark: a changed mask refuses it, as it refuses the truth.
							if (whole !== undefined) failures.push(`${at}: left out a record the truth builds`);
							cases.refused++;
						}
						if (compaction.resume || mark) since = unchanged();
					}
				}
				await session.flush();
				const sessionBytes = fs.statSync(session.getSessionFile()!).size;
				// Each build past the cap of the selection or the states reads at least twice what the one before
				// read, so together they read no more than a few times the session.
				if (readPastCap > 4 * sessionBytes) {
					failures.push(`seed ${seed}: builds past the cap read ${readPastCap} bytes of ${sessionBytes}`);
				}
				await session.close();
				// The spy keeps each call's source, every entry of the session: drop them with the session.
				spy.mockClear();
			}
		} finally {
			spy.mockRestore();
		}
		console.log("SIZE_MARK_CASES", JSON.stringify(cases));
		expect(failures).toEqual([]);
		// The generator makes each case it checks.
		expect(Object.entries(cases).filter(([, count]) => count === 0)).toEqual([]);
	}, 600_000);
});
