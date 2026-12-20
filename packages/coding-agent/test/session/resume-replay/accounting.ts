import * as fs from "node:fs/promises";
import * as path from "node:path";
import { ConcatSink } from "@oh-my-pi/pi-utils";
import { coreSessionReducers } from "../../../src/session/core-reducers";
import type { ResumeRecord, SessionEntry } from "../../../src/session/session-entries";
import { type AnySessionReducer, foldSessionReducer } from "../../../src/session/session-reducers";
import type {
	ByteRange,
	DatabaseEvent,
	LoadEvent,
	OperationEvent,
	ReplayAccounting,
	ReplayAccountingInput,
	ReplayEvent,
	ReplayExemptCall,
	ReplayFailure,
	ReplayLine,
	ReplayOperationSnapshot,
	ReplayPartLayout,
	ReplayPositionReader,
	ReplayReadClassification,
	StorageEvent,
	WriteEvent,
} from "./contracts";
import {
	ReplayDoubtOracle,
	replayCodes,
	replayFilterContains,
	replayObject,
	type ReplayMemoryQuery,
} from "./doubt-oracle";
import { ReplayPositionOracle } from "./position-oracle";

export const REPLAY_ACCOUNTING_FAILURE_CODES = [
	"transcript-unavailable",
	"transcript-index-invalid",
	"part-layout-invalid",
	"part-layout-missing",
	"memory-query-scope-mismatch",
	"unfinished-completion-mismatch",
	"event-order-not-monotonic",
	"event-identity-mismatch",
	"committed-write-invalid",
	"operation-identity-reused",
	"query-snapshot-digest-mismatch",
	"operation-snapshot-invalid",
	"memory-query-missing",
	"operation-end-unmatched",
	"writer-lease-not-continuous",
	"writer-lease-identity-changed",
	"stream-mismatch-unlinked",
	"forbidden-full-open",
	"hindsight-unexpected-history-load",
	"storage-read-identity-reused",
	"storage-operation-missing",
	"writer-lease-unconfirmed",
	"open-walk-outside-terminal-window",
	"storage-read-unmatched",
	"storage-return-range-missing",
	"yielded-digest-mismatch",
	"yielded-snapshot-missing",
	"database-yielded-reconciliation",
	"mutation-line-repeated",
	"append-epoch-missing",
	"yielded-line-repeated",
	"yielded-range-outside-permission",
	"database-execution-identity-reused",
	"database-execution-join-missing",
	"database-execution-join-ambiguous",
	"database-execution-unmatched",
	"database-row-order-ambiguous",
	"database-metadata-has-payload",
	"database-row-opaque",
	"database-read-join-missing",
	"database-projection-bounds-missing",
	"database-part-layout-mismatch",
	"database-part-repeated-in-call",
	"database-stretch-part-repeated",
	"database-payload-range-invalid",
	"database-payload-digest-mismatch",
	"database-payload-snapshot-missing",
	"database-payload-length-mismatch",
	"database-query-shape-unknown",
	"database-projection-mismatch",
	"database-part-outside-permission",
	"storage-read-unfinished",
	"database-execution-unfinished",
	"storage-request-range-invalid",
	"database-path-mismatch",
	"dropped-state-invalid",
	"dropped-state-unfolded",
	"guard-prefix-read",
	"storage-batch-not-authorized",
	"storage-path-mismatch",
	"header-snapshot-invalid",
	"session-path-missing",
	"walk-stop-entry-missing",
	"walk-chain-mismatch",
	"walk-terminal-missing",
	"walk-window-end-mismatch",
	"yielded-title-slot-unplaced",
] as const;

interface Mutation {
	line: ReplayLine;
	targets: string[];
}

interface Permission {
	ordinary: ByteRange[];
	named: ByteRange[];
	/** Whether adjacent named lines may be read joined: `core.memory-transcript`'s may, another reducer's one at a time. */
	namedJoined: boolean;
	mutations: Map<string, { range: ByteRange; limit: number }>;
	wholeCause: string | null;
	claimStream: boolean;
	hindsight: boolean;
	held: boolean;
	epoch: string;
}

interface Operation {
	event: OperationEvent;
	query: unknown;
	snapshot: ReplayOperationSnapshot | null;
	permission: Permission;
	/** How many entries of the tail the session held when the operation began. */
	tailAt: number;
	/** What its reducer's state at its read shows of a dropped key, once asked: see `droppedEvidence`. */
	evidence?: {
		found: DroppedKeyEvidence | null;
		failure?: "dropped-state-unfolded" | "dropped-state-invalid";
		reported?: boolean;
	};
	ended: boolean;
}

/** A history load while it runs: the cause it is counted by and whether it is allowed. */
interface Load {
	event: LoadEvent;
	cause: string;
	allowed: boolean;
}

interface Read {
	event: StorageEvent;
	operation: Operation | null;
	permission: Permission;
	classification: ReplayReadClassification;
	spans: ByteRange[];
	database: { path: string; range: ByteRange; order: number }[];
	ended: boolean;
	claim: number | null;
	batchPaths: Set<string> | null;
	exempt: ReplayExemptCall | undefined;
	/** The history load the read runs inside, whose read it is. */
	load: Load | null;
}

interface Execution {
	event: DatabaseEvent;
	read: Read | null;
	rows: number;
	firstRow: number | null;
	ended: boolean;
	layout: ReplayPartLayout["parts"];
	call: { connection: number; execution: number; repeatedParts: number } | null;
}

const emptyPermission = (): Permission => ({
	ordinary: [],
	named: [],
	namedJoined: false,
	mutations: new Map(),
	wholeCause: null,
	claimStream: false,
	hindsight: false,
	held: false,
	epoch: "",
});
const end = (range: ByteRange): number => range.start + range.bytes;
const overlap = (left: ByteRange, right: ByteRange): boolean => left.start < end(right) && right.start < end(left);
/** The byte window from 0 that the open's header reads (1 MiB) and the lease claim (64 KiB) may take. */
function byteWindowCap(purpose: ReplayOperationSnapshot["purpose"]): number {
	if (purpose === "lookup-header" || purpose === "open-header") return 1_048_576;
	return purpose === "lease-header" ? 65_536 : 0;
}
function headerBatchPaths(event: StorageEvent, operation: Operation | null): Set<string> | null {
	if (event.paths === undefined) return null;
	const purpose = operation?.snapshot?.purpose;
	const header = purpose === "lookup-header" || purpose === "open-header";
	if (
		!header ||
		operation?.permission.hindsight ||
		(event.method !== "readStoredHeads" && event.method !== "readTextHeads") ||
		!event.requested ||
		event.requested.start !== 0 ||
		event.requested.bytes > byteWindowCap(purpose) ||
		event.paths.length === 0 ||
		new Set(event.paths).size !== event.paths.length
	)
		return null;
	return new Set(event.paths);
}

/**
 * The head's resume walk over a session of `size` bytes (`readTranscriptTail`): windows of the last W bytes, W being
 * 512 KiB and then four times the one before, while a window starts at or after half the session. It ends at the
 * first window whose lines starting at or after `size - W` include the line starting at `stopAt`; `terminal` is false
 * where none does, and the head then reads the session whole.
 */
function walkChain(size: number, stopAt: number): { windows: ByteRange[]; terminal: boolean } {
	const windows: ByteRange[] = [];
	for (let bytes = 512 * 1024; size - bytes >= size / 2; bytes *= 4) {
		windows.push({ start: size - bytes, bytes });
		if (stopAt >= size - bytes) return { windows, terminal: true };
	}
	return { windows, terminal: false };
}

/**
 * Whether `window` is one of the head's own windows of a stream over `stretch` (`SessionManager.#readStreamLines`,
 * with the 16 MiB `MEMORY_TRANSCRIPT_RANGE_LIMIT` its plan gives): 16 MiB each from the stream's first line, the last
 * ending at the cut.
 */
function headStreamWindow(window: ByteRange, stretch: ByteRange): boolean {
	const offset = window.start - stretch.start;
	return (
		offset >= 0 &&
		offset % 16_777_216 === 0 &&
		window.start < end(stretch) &&
		window.bytes === Math.min(16_777_216, end(stretch) - window.start)
	);
}
const exact = (left: ByteRange, right: ByteRange): boolean => left.start === right.start && left.bytes === right.bytes;

function validRange(value: unknown): value is ByteRange {
	const range = replayObject(value);
	return (
		range !== undefined &&
		Number.isSafeInteger(range.start) &&
		Number.isSafeInteger(range.bytes) &&
		(range.start as number) >= 0 &&
		(range.bytes as number) >= 0 &&
		Number.isSafeInteger((range.start as number) + (range.bytes as number))
	);
}

function covered(range: ByteRange, allowed: readonly ByteRange[]): number {
	const pieces = allowed
		.filter(piece => overlap(piece, range))
		.map(piece => ({
			start: Math.max(piece.start, range.start),
			bytes: Math.min(end(piece), end(range)) - Math.max(piece.start, range.start),
		}))
		.sort((left, right) => left.start - right.start);
	let through = range.start;
	let bytes = 0;
	for (const piece of pieces) {
		if (end(piece) <= through) continue;
		bytes += end(piece) - Math.max(through, piece.start);
		through = end(piece);
	}
	return bytes;
}

function contained(range: ByteRange, allowed: readonly ByteRange[]): boolean {
	return covered(range, allowed) === range.bytes;
}

/**
 * Whether a range read of `requested` reads only lines the permission's reducer state names: `core.memory-transcript`'s
 * one by one or adjacent ones joined, any other reducer's exactly one.
 */
function namedRead(requested: ByteRange, permission: Permission): boolean {
	return permission.namedJoined
		? contained(requested, permission.named)
		: permission.named.some(line => exact(line, requested));
}

/**
 * The stored window an exact-range, from or chunk-start statement selects: from its bound offset to its bound end, or
 * its offset plus its bound take. Null where it bound neither, as the bytes it returns then have no known start.
 */
function boundWindow(bounds: DatabaseEvent["bounds"]): ByteRange | null {
	const offset = bounds?.offset;
	const until = bounds?.end ?? (offset === undefined || bounds?.take === undefined ? undefined : offset + bounds.take);
	return offset === undefined || until === undefined ? null : { start: offset, bytes: until - offset };
}

function filterHit(filter: unknown, key: string): boolean {
	if (filter === "") return false;
	if (typeof filter !== "string") return false;
	const bytes = Buffer.from(filter, "base64");
	if (bytes.length === 0 || bytes.toString("base64") !== filter) return false;
	const digest = new Uint8Array(new Bun.CryptoHasher("sha256").update(key).digest());
	for (let index = 0; index < 7; index++) {
		const at = index * 4;
		const word = digest[at]! * 0x1000000 + digest[at + 1]! * 0x10000 + digest[at + 2]! * 0x100 + digest[at + 3]!;
		const bit = word % (bytes.length * 8);
		if ((bytes[bit >>> 3]! & (1 << (bit & 7))) === 0) return false;
	}
	return true;
}

function messageKey(value: unknown): string {
	const message = replayObject(value);
	if (!message) return "";
	return `${"role" in message ? String(message.role) : ""}@${"timestamp" in message ? String(message.timestamp) : ""}${"toolCallId" in message ? `#${String(message.toolCallId)}` : ""}`;
}

function droppedMessageKey(value: unknown, key: string): boolean {
	const dropped = replayObject(value);
	if (!dropped) return false;
	const at = key.indexOf("@");
	const hash = key.indexOf("#", at);
	const text = at < 0 ? "" : key.slice(at + 1, hash < 0 ? key.length : hash);
	const stamp = Number(text);
	const timed = at >= 0 && Number.isFinite(stamp) && String(stamp) === text;
	const inSpan = timed
		? typeof dropped.least === "number" &&
			typeof dropped.most === "number" &&
			dropped.least <= stamp &&
			stamp <= dropped.most
		: dropped.untimed === true;
	return inSpan && filterHit(dropped.filter, key);
}

export type DroppedKeyEvidence = "dropped" | "filter" | "slice" | "span";

/** The reducers whose state `droppedKeyEvidence` reads: another reducer's state shows no dropped key. */
const DROPPED_KEY_REDUCERS: Record<string, true> = {
	"core.memory-recall": true,
	"pi-envoy.card-times": true,
	"pi-envoy.handled-attempts": true,
	"pi-envoy.answers-takes": true,
	"pi-envoy.answers": true,
};

export function droppedKeyEvidence(reducer: string, captured: unknown, requested: unknown): DroppedKeyEvidence | null {
	const state = replayObject(captured);
	const query = replayObject(requested);
	if (!state) return null;
	if (reducer === "core.memory-recall") {
		if (state.displaced !== undefined) return null;
		const texts = replayObject(state.texts);
		if (!texts) return null;
		const scopes = replayObject(state.scopes);
		const scope = typeof query?.scope === "string" ? replayObject(scopes?.[query.scope]) : undefined;
		const hidden = Math.max(
			Number(replayObject(scope?.hidden)?.at ?? -1),
			Number(replayObject(state.unresolved)?.at ?? -1),
		);
		if (typeof state.unknown === "number" && state.unknown > hidden) return "dropped";
		if (Array.isArray(query?.texts) && typeof state.seen === "string") {
			for (const text of query.texts)
				if (typeof text === "string" && !Object.hasOwn(texts, text) && replayFilterContains(state.seen, text, 4096))
					return "filter";
		}
		return null;
	}
	if (reducer === "pi-envoy.card-times") {
		if (
			state.whole !== undefined ||
			!Array.isArray(requested) ||
			!Array.isArray(state.rows) ||
			!Array.isArray(state.slices)
		)
			return null;
		for (const key of requested) {
			if (typeof key !== "string") continue;
			const row = state.rows.find(item => Array.isArray(item) && item[0] === key);
			if (row !== undefined) {
				if (Array.isArray(row) && row[5] === true) return "dropped";
				continue;
			}
			for (const slice of state.slices)
				if (
					Array.isArray(slice) &&
					(slice[0] === null ||
						(typeof slice[0] === "number" &&
							typeof state.clock === "number" &&
							slice[0] > state.clock - 259_200_000)) &&
					filterHit(slice[2], key)
				)
					return "slice";
		}
		return null;
	}
	if (reducer === "pi-envoy.handled-attempts" && Array.isArray(state.attempts)) {
		for (const [field, column, prefix] of [
			["attempts", 1, "attempt:"],
			["messages", 0, "message:"],
		] as const) {
			const keys = query?.[field];
			if (!Array.isArray(keys)) continue;
			for (const key of keys)
				if (
					typeof key === "string" &&
					!state.attempts.some(row => Array.isArray(row) && row[column] === key) &&
					filterHit(state.dropped, `${prefix}${key}`)
				)
					return "filter";
		}
		return null;
	}
	if (reducer === "pi-envoy.answers-takes" && Array.isArray(state.rows)) {
		const rows = state.rows
			.map(replayObject)
			.filter(
				(row): row is Record<string, unknown> =>
					row !== undefined && (row.session === "" || row.session === query?.session),
			);
		if (Array.isArray(query?.ids))
			for (const id of query.ids)
				if (typeof id === "string" && !rows.some(row => row.id === id) && filterHit(state.dropped, `id:${id}`))
					return "filter";
		if (Array.isArray(query?.messages))
			for (const message of query.messages)
				if (filterHit(state.dropped, `key:${messageKey(message)}`)) return "filter";
		return null;
	}
	if (reducer === "pi-envoy.answers") {
		if (!query || !Array.isArray(query.messages)) return null;
		if (state.withdrawalsDropped === true) return "dropped";
		if (query.messages.some(message => droppedMessageKey(state.droppedAnchors, messageKey(message)))) return "filter";
		const last = replayObject(query.messages.at(-1));
		if (query.position === true && last && "role" in last && "timestamp" in last) {
			if (state.uncertainPositions === true) return "dropped";
			const messages = Array.isArray(state.messages) ? state.messages.map(replayObject) : [];
			const found = messages.findLastIndex(
				message => message?.role === last.role && message?.timestamp === last.timestamp,
			);
			if (found < 0 && Array.isArray(state.droppedPositions)) {
				const span = state.droppedPositions.map(replayObject).find(item => item?.role === String(last.role));
				if (
					span &&
					(typeof last.timestamp === "number"
						? typeof span.least === "number" &&
							typeof span.most === "number" &&
							span.least <= last.timestamp &&
							last.timestamp <= span.most
						: span.untimed === true)
				)
					return "span";
			} else if (found >= 0) {
				let uncertain = false;
				let later = false;
				for (const message of messages.slice(found + 1)) {
					if (!message || message.failed === true) continue;
					if (message.role !== "toolResult") {
						later = true;
						break;
					}
					if (Array.isArray(state.failedCalls) && state.failedCalls.includes(message.call)) continue;
					if (typeof message.call === "string" && filterHit(state.droppedCalls, message.call)) uncertain = true;
					else {
						later = true;
						break;
					}
				}
				if (uncertain && !later) return "filter";
			}
		}
		if (state.displacedTargets === undefined && Array.isArray(query.listed)) {
			const ids = new Set(query.listed.filter((id): id is string => typeof id === "string"));
			const keys = new Set(query.messages.map(messageKey));
			if (Array.isArray(state.records))
				for (const value of state.records) {
					const record = replayObject(value);
					if (!record || typeof record.after !== "string" || !keys.has(record.after)) continue;
					const snapshot = replayObject(record.snapshot);
					if (Array.isArray(snapshot?.items)) {
						for (const item of snapshot.items) {
							const target = replayObject(item);
							if (target?.kind === "message" && typeof target.id === "string") ids.add(target.id);
						}
					} else if (Array.isArray(record.words)) {
						for (const word of record.words)
							if (typeof word === "string") {
								try {
									const fields: unknown = JSON.parse(word);
									if (Array.isArray(fields) && fields[0] === "message" && typeof fields[1] === "string")
										ids.add(fields[1]);
								} catch {}
							}
					} else if (
						Array.isArray(record.blocks) &&
						typeof record.blocks[0] === "string" &&
						record.blocks[0].startsWith(
							"[Dispatch: what people wrote to this session in the last 72 hours, newest first, word for word. Reference, not a new request.]",
						) &&
						typeof state.droppedTargets === "string" &&
						state.droppedTargets !== ""
					)
						return "dropped";
				}
			const targeted = Array.isArray(state.targeted) ? state.targeted.map(replayObject) : [];
			for (const id of ids)
				if (!targeted.some(row => row?.id === id && row.ended === true) && filterHit(state.droppedTargets, id))
					return "filter";
		}
	}
	return null;
}

function namedRanges(state: unknown, lines: ReadonlyMap<string, ReplayLine>, memory: boolean): ByteRange[] {
	const ranges: ByteRange[] = [];
	const root = replayObject(state);
	if (memory && root?.journal !== undefined) {
		const allowed = new Set<string>();
		if (Array.isArray(root.scopes))
			for (const value of root.scopes) {
				const scope = replayObject(value);
				for (const key of ["marker", "pending"])
					if (typeof scope?.[key] === "string") allowed.add(scope[key] as string);
			}
		if (Array.isArray(root.documents))
			for (const value of root.documents) {
				const document = replayObject(value);
				const union = replayObject(document?.union);
				if (typeof union?.id === "string") allowed.add(union.id);
			}
		if (Array.isArray(root.mutations))
			for (const value of root.mutations) {
				const mutation = replayObject(value);
				if (typeof mutation?.id === "string") allowed.add(mutation.id);
			}
		const items = replayObject(root.items);
		for (const id of allowed) {
			const line = lines.get(id);
			const stored = replayObject(items?.[id])?.line;
			if (line && validRange(stored) && exact(line, stored)) ranges.push(line);
		}
		return ranges;
	}
	const pending: { value: unknown; key?: string }[] = [{ value: state }];
	const visited = new Set<object>();
	while (pending.length > 0) {
		const { value, key } = pending.pop()!;
		if (typeof value !== "object" || value === null || visited.has(value)) continue;
		visited.add(value);
		if (Array.isArray(value)) {
			for (const child of value) pending.push({ value: child });
			continue;
		}
		const object = replayObject(value)!;
		const id = typeof object.id === "string" ? object.id : typeof object.entryId === "string" ? object.entryId : key;
		const line = id === undefined ? undefined : lines.get(id);
		if (line && validRange(object.line) && exact(line, object.line) && !ranges.some(range => exact(range, line)))
			ranges.push(line);
		for (const [childKey, child] of Object.entries(object))
			if (childKey !== "line") pending.push({ value: child, key: childKey });
	}
	return ranges;
}

function mutationOf(entry: Record<string, unknown>, line: ReplayLine): Mutation | null {
	const type = entry.type === "custom" ? entry.customType : entry.type;
	if (type !== "entry_patch" && type !== "tool_result_prune") return null;
	const data = entry.type === "custom" ? replayObject(entry.data) : entry;
	const rows = type === "entry_patch" ? data?.patches : data?.results;
	if (!Array.isArray(rows)) throw new Error("invalid-replay-mutation");
	const targets: string[] = [];
	for (const value of rows) {
		const target = replayObject(value)?.entryId;
		if (typeof target !== "string") throw new Error("invalid-replay-mutation-target");
		if (!targets.includes(target)) targets.push(target);
	}
	return { line, targets };
}

export async function accountReplay(input: ReplayAccountingInput): Promise<ReplayAccounting> {
	const { manifest, stop } = input;
	const result: ReplayAccounting = {
		stop: stop.k,
		failures: [],
		reads: [],
		wholeSessionRead: false,
		yieldedBytes: 0,
		databasePayloadBytes: 0,
		databasePartFetches: 0,
		databaseSessionFetches: 0,
		databaseMetadataRows: 0,
		boundaryBytes: 0,
		blobFetches: [],
	};
	const identity = input.events[0];
	if (identity?.way === "full") return result;
	const fail = (
		code: (typeof REPLAY_ACCOUNTING_FAILURE_CODES)[number],
		event?: ReplayEvent,
		digest?: string,
	): void => {
		const failure: ReplayFailure = { code, stop: stop.k, way: "partial" };
		if (event) {
			failure.operation = event.operation;
			failure.eventOrder = event.order;
		}
		if (digest) failure.digest = digest;
		result.failures.push(failure);
	};
	let root: string;
	try {
		root = await fs.realpath(manifest.runDir);
	} catch {
		fail("transcript-unavailable");
		return result;
	}
	const confined = async (file: string): Promise<string> => {
		const real = await fs.realpath(file);
		const relative = path.relative(root, real);
		if (relative === ".." || relative.startsWith(`..${path.sep}`) || path.isAbsolute(relative))
			throw new Error("replay-file-outside-run");
		return real;
	};
	const json = async (file: string): Promise<unknown> => Bun.file(await confined(file)).json();
	let transcript: string;
	try {
		transcript = await confined(input.transcriptFile ?? manifest.work.path);
	} catch {
		fail("transcript-unavailable");
		return result;
	}
	const sessionPath = input.sessionPath ?? manifest.work.path;
	if (input.backend === "postgres" && !input.sessionPath) fail("session-path-missing");
	const headerSnapshots = new Map<string, { file: string; bytes: number }>();
	for (const snapshot of input.headerSnapshots ?? []) {
		try {
			if (
				snapshot.path === sessionPath ||
				headerSnapshots.has(snapshot.path) ||
				!Number.isSafeInteger(snapshot.bytes) ||
				snapshot.bytes < 0 ||
				!/^[a-f0-9]{64}$/.test(snapshot.sha256)
			)
				throw new Error("invalid-replay-header-snapshot");
			const file = await confined(snapshot.file);
			if (Bun.file(file).size !== snapshot.bytes) throw new Error("invalid-replay-header-length");
			const hasher = new Bun.CryptoHasher("sha256");
			for await (const chunk of Bun.file(file).stream()) hasher.update(chunk);
			if (hasher.digest("hex") !== snapshot.sha256) throw new Error("invalid-replay-header-digest");
			headerSnapshots.set(snapshot.path, { file, bytes: snapshot.bytes });
		} catch {
			fail("header-snapshot-invalid");
		}
	}
	const lines = new Map<string, ReplayLine>();
	const mutations: Mutation[] = [];
	const unfinishedEndpoints = new Map<string, string>();
	const ownPending = new Map<string, string>();
	const writes: { range: ByteRange; file: string }[] = [];
	/** The end of the session's title slot line at byte 0 (0 without one), and its in-place rewrites in order: each one's bytes, null when unverified. */
	let slotEnd = 0;
	const slotRewrites: { order: number; file: string | null }[] = [];
	const positions: ReplayPositionReader = input.positions ?? new ReplayPositionOracle();
	const doubts = new ReplayDoubtOracle({ retainBodies: false });
	const reducers = new Map<string, AnySessionReducer>(coreSessionReducers().map(([reducer]) => [reducer.id, reducer]));
	for (const [id, reducer] of input.reducers ?? []) reducers.set(id, reducer);
	/** The session's entries from the cut on, in file order: the stored tail, then each write once the session holds it. */
	const tail: SessionEntry[] = [];
	/** The stop's resume record, as its compaction line stores it. */
	let record: ResumeRecord | null = null;
	let storedEnd = stop.end;
	let walkStopId: string | null = null;
	let index = -1;
	try {
		const sink = new ConcatSink();
		let offset = 0;
		const stream = Bun.file(transcript).slice(0, stop.end).stream();
		for await (const chunk of stream) {
			let begin = 0;
			for (let at = 0; at < chunk.length; at++)
				if (chunk[at] === 10) {
					sink.append(chunk.subarray(begin, at + 1));
					const bytes = sink.flush();
					sink.clear();
					if (!bytes) throw new Error("empty-replay-line");
					const entry = replayObject(JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(bytes)));
					if (!entry) throw new Error("invalid-replay-entry");
					if (entry.type === "title") {
						if (offset !== 0 || bytes.length !== 256) throw new Error("invalid-replay-title-slot");
						slotEnd = bytes.length;
						offset += bytes.length;
						begin = at + 1;
						continue;
					}
					if (typeof entry.id !== "string") throw new Error("invalid-replay-entry");
					if (entry.type !== "session") index++;
					const line: ReplayLine = {
						id: entry.id,
						index,
						start: offset,
						bytes: bytes.length,
						digest: new Bun.CryptoHasher("sha256").update(bytes).digest("hex"),
					};
					if (lines.has(line.id)) throw new Error("duplicate-replay-entry-id");
					lines.set(line.id, line);
					offset += bytes.length;
					if (entry.type !== "session") {
						positions.step(entry as unknown as SessionEntry, line);
						doubts.step(entry);
						if (tail.length > 0 || line.id === stop.cut.id) tail.push(entry as unknown as SessionEntry);
						const mutation = mutationOf(entry, line);
						if (mutation) mutations.push(mutation);
						if (
							entry.type === "custom" &&
							(entry.customType === "hindsight_retain_pending" ||
								entry.customType === "hindsight_append_pending")
						) {
							const data = replayObject(entry.data);
							if (data && Array.isArray(data.lastEntryCodes))
								unfinishedEndpoints.set(line.id, replayCodes(data.lastEntryCodes));
						}
					}
					if (line.id === stop.compactionId && entry.type === "compaction") {
						// As the head's findTailCut: an empty first kept id falls back to the replay-through entry, and a
						// compaction naming neither (a native summary of everything) stops the walk at itself.
						const kept =
							entry.firstKeptEntryId === "" ? entry.providerReplayThroughEntryId : entry.firstKeptEntryId;
						walkStopId = typeof kept === "string" && kept !== "" ? kept : line.id;
						const resume = replayObject(entry.resume);
						if (resume) record = resume as unknown as ResumeRecord;
					}
					begin = at + 1;
				}
			if (begin < chunk.length) sink.append(chunk.subarray(begin));
		}
		if (!sink.isEmpty || offset !== stop.end) throw new Error("incomplete-replay-transcript");
		if (!exact(lines.get(stop.cut.id) ?? { start: -1, bytes: 0 }, stop.cut)) throw new Error("invalid-replay-cut");
		const observed = positions.snapshot(manifest.scope);
		if (
			JSON.stringify(observed.position) !== JSON.stringify(stop.position.position) ||
			JSON.stringify(observed.rawPosition) !== JSON.stringify(stop.position.rawPosition) ||
			observed.markerId !== stop.position.markerId ||
			observed.pendingId !== stop.position.pendingId ||
			observed.unfinishedId !== stop.position.unfinishedId
		)
			throw new Error("replay-position-snapshot-mismatch");
	} catch {
		fail("transcript-index-invalid");
		return result;
	}
	const walkStop = walkStopId === null ? undefined : lines.get(walkStopId);
	if (!walkStop) fail("walk-stop-entry-missing");
	const chain = walkStop ? walkChain(stop.end, walkStop.start) : { windows: [], terminal: false };
	if (
		walkStop &&
		(chain.windows.length !== stop.walk.length || chain.windows.some((window, at) => !exact(window, stop.walk[at]!)))
	)
		fail("walk-chain-mismatch");
	// The head reads each window from the byte before it, so that a line starting at the window's start is whole.
	const walkWindows = chain.windows.map(window => ({ start: window.start - 1, bytes: window.bytes + 1 }));
	const initialPosition = positions.snapshot(manifest.scope);
	const initialUnfinished = initialPosition.unfinishedId;
	let unfinished = initialUnfinished;
	let appendGeneration = 0;
	let layout: ReplayPartLayout["parts"] = [];
	const readLayout = async (file: string, event?: ReplayEvent): Promise<void> => {
		try {
			const data = replayObject(await json(file));
			if (data?.version !== 1 || !Array.isArray(data.parts)) throw new Error("invalid-replay-part-layout");
			const parts: ReplayPartLayout["parts"] = data.parts.map(value => {
				const part = replayObject(value);
				if (
					!part ||
					!validRange(part) ||
					typeof part.path !== "string" ||
					typeof part.digest !== "string" ||
					(part.source !== "part" && part.source !== "session-content")
				)
					throw new Error("invalid-replay-part");
				return { path: part.path, start: part.start, bytes: part.bytes, digest: part.digest, source: part.source };
			});
			for (const old of layout) {
				const next = parts.find(
					part => part.path === old.path && part.start === old.start && part.source === old.source,
				);
				if (!next || next.bytes < old.bytes || (next.bytes === old.bytes && next.digest !== old.digest))
					throw new Error("mutable-replay-part");
				if (
					next.bytes > old.bytes &&
					(!event || end(old) !== (event.kind === "write" ? event.stored?.start : undefined))
				)
					throw new Error("rewritten-replay-part");
			}
			const byPath = new Map<string, ReplayPartLayout["parts"]>();
			for (const part of parts) {
				const siblings = byPath.get(part.path) ?? [];
				siblings.push(part);
				byPath.set(part.path, siblings);
			}
			if (!byPath.has(sessionPath)) throw new Error("replay-session-layout-missing");
			for (const [storedPath, siblings] of byPath) {
				const size = storedPath === sessionPath ? storedEnd : headerSnapshots.get(storedPath)?.bytes;
				if (size === undefined) throw new Error("replay-candidate-snapshot-missing");
				siblings.sort((left, right) => left.start - right.start);
				let through = 0;
				for (const part of siblings) {
					if (part.start !== through) throw new Error("gapped-replay-layout");
					through = end(part);
				}
				if (through !== size) throw new Error("replay-layout-length");
				for (const part of siblings)
					if (part.digest !== (await rangeDigest(part, storedPath)))
						throw new Error("replay-part-digest-mismatch");
			}
			layout = parts;
		} catch {
			fail("part-layout-invalid", event);
		}
	};
	/** `slot`, the file of a rewritten title slot, stands for the bytes below `slotEnd`. */
	const rangeDigest = async (range: ByteRange, storedPath = sessionPath, slot?: string): Promise<string> => {
		if (storedPath !== sessionPath) {
			const snapshot = headerSnapshots.get(storedPath);
			if (!snapshot || !validRange(range) || end(range) > snapshot.bytes)
				throw new Error("replay-header-range-unknown");
			const hasher = new Bun.CryptoHasher("sha256");
			for await (const chunk of Bun.file(snapshot.file).slice(range.start, end(range)).stream())
				hasher.update(chunk);
			return hasher.digest("hex");
		}
		if (!validRange(range) || end(range) > storedEnd) throw new Error("replay-span-outside-snapshot");
		const hasher = new Bun.CryptoHasher("sha256");
		let at = range.start;
		if (slot !== undefined && at < slotEnd) {
			const until = Math.min(end(range), slotEnd);
			for await (const chunk of Bun.file(slot).slice(at, until).stream()) hasher.update(chunk);
			at = until;
		}
		if (at < stop.end) {
			const until = Math.min(end(range), stop.end);
			for await (const chunk of Bun.file(transcript).slice(at, until).stream()) hasher.update(chunk);
			at = until;
		}
		for (const write of writes) {
			if (at >= end(range)) break;
			if (at < write.range.start || at >= end(write.range)) continue;
			const until = Math.min(end(range), end(write.range));
			for await (const chunk of Bun.file(write.file)
				.slice(at - write.range.start, until - write.range.start)
				.stream())
				hasher.update(chunk);
			at = until;
		}
		if (at !== end(range)) throw new Error("replay-span-uncommitted");
		return hasher.digest("hex");
	};
	if (input.partLayoutFile) await readLayout(input.partLayoutFile);
	if (input.backend === "postgres" && layout.length === 0) fail("part-layout-missing");
	const operations = new Map<number, Operation>();
	const reads = new Map<number, Read>();
	const executions = new Map<string, Execution>();
	const blobFetches = new Map<string, { digest: string; bytes: number; fetches: number }>();
	const ordinarySeen = new Map<string, ByteRange[]>();
	const streamReturns = new Map<string, { readId: number; window: ByteRange; head: boolean; range: ByteRange }[]>();
	const mutationSeen = new Map<string, number>();
	const throws = new Map<number, { event: ReplayEvent; operation: Operation | null }>();
	const loads = new Map<number, Load>();
	const epochLeases = new Map<string, number>();
	const interruptedEpochs = new Set<string>();
	let walkAt = 0;
	let openedPartial = false;
	const mismatches = new Map<number, ReplayEvent>();
	const linkedMismatch = new Set<number>();
	const joinOwners = new Map<string, string>();
	let lease: number | null = null;
	let lastOrder = Number.NEGATIVE_INFINITY;
	let reachedRetain = false;
	let endedWindow = false;
	const operationOf = (event: ReplayEvent): Operation | null =>
		operations.get(event.operation) ??
		(event.parentOperation === undefined ? null : (operations.get(event.parentOperation) ?? null));
	const ancestry = (operation: Operation | null): Operation[] => {
		const chain: Operation[] = [];
		const visited = new Set<number>();
		while (operation && !visited.has(operation.event.operation)) {
			visited.add(operation.event.operation);
			chain.push(operation);
			operation =
				operation.event.parentOperation === undefined
					? null
					: (operations.get(operation.event.parentOperation) ?? null);
		}
		return chain;
	};
	/**
	 * `reducerId`'s state after the first `held` entries of the tail: the stop's record state, folded by the head's
	 * reducer over them along the branch to the newest of them.
	 */
	const foldAt = (reducerId: string, held: number): unknown => {
		const reducer = reducers.get(reducerId);
		const base = record;
		if (!reducer || !base || base.cutEntryId !== stop.cut.id) throw new Error("replay-reducer-unfoldable");
		const entries = tail.slice(0, held);
		const byId = new Map(entries.map(entry => [entry.id, entry]));
		const branch: SessionEntry[] = [];
		for (let entry = entries.at(-1); entry && branch.length < entries.length;) {
			branch.push(entry);
			if (entry.id === stop.cut.id) break;
			entry = entry.parentId === null ? undefined : byId.get(entry.parentId);
		}
		if (branch.at(-1)?.id !== stop.cut.id) throw new Error("replay-tail-branch-unknown");
		return foldSessionReducer(reducer, entries, branch.reverse(), { record: base, start: 0 });
	};
	/**
	 * What the state of `owner`'s reducer at its read shows of a dropped key the read asked about: the stop's record
	 * state folded over the tail the session held when the reader began, never the state the product captured. A state
	 * the head's reducer cannot fold there fails a read whose permission the answer decides (`decides`).
	 */
	const droppedEvidence = (owner: Operation, event: ReplayEvent, decides: boolean): DroppedKeyEvidence | null => {
		const reducer = owner.event.reducer;
		if (reducer === undefined || !DROPPED_KEY_REDUCERS[reducer]) return null;
		const reader =
			ancestry(owner).find(
				candidate => candidate.event.reducer === reducer && candidate.event.queryFile !== undefined,
			) ?? owner;
		if (!reader.evidence) {
			let state: unknown;
			try {
				state = foldAt(reducer, reader.tailAt);
			} catch {
				reader.evidence = { found: null, failure: "dropped-state-unfolded" };
			}
			if (!reader.evidence)
				try {
					reader.evidence = { found: droppedKeyEvidence(reducer, state, reader.query) };
				} catch {
					reader.evidence = { found: null, failure: "dropped-state-invalid" };
				}
		}
		const evidence = reader.evidence;
		if (evidence.failure && !evidence.reported && (decides || evidence.failure === "dropped-state-invalid")) {
			evidence.reported = true;
			fail(evidence.failure, event);
		}
		return evidence.found;
	};
	const permissionFor = (
		event: OperationEvent,
		query: unknown,
		snapshot: ReplayOperationSnapshot | null,
	): Permission => {
		const parent = event.parentOperation === undefined ? undefined : operations.get(event.parentOperation);
		const memory = event.reducer === "core.memory-transcript" && query !== undefined;
		const hindsight =
			memory ||
			snapshot?.purpose === "hindsight" ||
			parent?.permission.hindsight === true ||
			event.name === "hindsight.append" ||
			event.name === "hindsight.retain" ||
			event.name.startsWith("Hindsight");
		const position = positions.snapshot(manifest.scope);
		const permission = emptyPermission();
		permission.hindsight = hindsight;
		permission.held = position.position.kind === "entry";
		permission.epoch = unfinished
			? `finish:${new Bun.CryptoHasher("sha256").update(unfinished).digest("hex")}`
			: `own:${appendGeneration}`;
		if (parent && !memory && query === undefined) {
			permission.ordinary = [...parent.permission.ordinary];
			permission.named = [...parent.permission.named];
			permission.mutations = new Map(parent.permission.mutations);
			permission.wholeCause = parent.permission.wholeCause;
			permission.claimStream = parent.permission.claimStream;
			permission.epoch = parent.permission.epoch;
		}
		permission.namedJoined = event.reducer === "core.memory-transcript";
		if (snapshot) permission.named.push(...namedRanges(snapshot.state, lines, permission.namedJoined));
		if (!hindsight) return permission;
		if (position.position.kind === "entry") {
			if (position.position.line.start < stop.cut.start)
				permission.ordinary = [
					{ start: position.position.line.start, bytes: stop.cut.start - position.position.line.start },
				];
		} else
			permission.wholeCause =
				position.position.kind === "unknown"
					? "position-unknown"
					: position.position.kind === "start"
						? "position-start"
						: "position-absent";
		const requested = replayObject(query);
		if (memory && requested) {
			const memoryQuery = query as ReplayMemoryQuery;
			if (
				!memoryQuery.append &&
				memoryQuery.retain === undefined &&
				!memoryQuery.completing &&
				!("recallTurns" in requested)
			)
				permission.ordinary = [];
			if (memoryQuery.scope !== undefined && memoryQuery.scope !== manifest.scope) {
				fail("memory-query-scope-mismatch", event);
				permission.ordinary = [];
				permission.wholeCause = null;
				return permission;
			}
			const assessment = doubts.assess(memoryQuery);
			const first = assessment.firstClaimId === null ? undefined : lines.get(assessment.firstClaimId);
			const causes = assessment.causes.filter(
				cause => cause === "written-doubt" || (first !== undefined && first.start < stop.cut.start),
			);
			if (causes.length > 0) permission.wholeCause = causes[0]!;
			if (assessment.claimStream && first && first.start < stop.cut.start) {
				permission.claimStream = true;
				permission.ordinary = [{ start: first.start, bytes: stop.cut.start - first.start }];
				permission.wholeCause ??=
					memoryQuery.documentRequest?.replace !== false && memoryQuery.documentText
						? "document-replace"
						: "document-claims";
			}
			if (memoryQuery.completing) {
				const { pendingEntryId, lastEntryId } = memoryQuery.completing;
				const recorded = pendingEntryId === initialUnfinished && unfinished !== null;
				const own = ownPending.get(pendingEntryId) === permission.epoch;
				if (
					position.unfinishedId !== pendingEntryId ||
					lastEntryId !== unfinishedEndpoints.get(pendingEntryId) ||
					!(recorded || own)
				) {
					fail("unfinished-completion-mismatch", event);
				}
			}
		}
		// The byte bound sets aside a range read of each patch or prune record in the stretch and of each line it names.
		for (const mutation of mutations) {
			if (!permission.ordinary.some(range => overlap(mutation.line, range))) continue;
			const targets = mutation.targets.map(id => lines.get(id)).filter(line => line !== undefined);
			if (targets.length === 0) continue;
			permission.mutations.set(mutation.line.id, { range: mutation.line, limit: targets.length });
			for (const target of targets) {
				const previous = permission.mutations.get(target.id);
				permission.mutations.set(target.id, { range: target, limit: (previous?.limit ?? 0) + 1 });
			}
		}
		return permission;
	};
	const fullCause = (event: StorageEvent, operation: Operation | null, permission: Permission): string | null => {
		if (event.causeErrorId !== undefined) {
			if (mismatches.has(event.causeErrorId)) return "stream-mismatch";
			const cause = throws.get(event.causeErrorId);
			if (cause) {
				const causal = ancestry(operation).some(
					candidate =>
						candidate.event.operation === cause.event.operation ||
						candidate.event.causeErrorId === event.causeErrorId,
				);
				if (!causal) return null;
				const owner = cause.operation;
				if (owner?.event.reducer && owner.event.reducer !== "core.memory-transcript") {
					const evidence = droppedEvidence(owner, event, permission.hindsight);
					return evidence ? `dropped-key:${evidence}` : null;
				}
				if (permission.wholeCause) return permission.wholeCause;
			}
		}
		for (const owner of ancestry(operation))
			if (owner.event.name.endsWith("loadHistory") || owner.event.name.endsWith("readHistory")) {
				const linked = owner.event.causeErrorId;
				if (linked !== undefined && throws.has(linked)) {
					const cause = throws.get(linked)!.operation;
					if (cause?.event.reducer && droppedEvidence(cause, event, permission.hindsight)) return "dropped-key";
				}
			}
		return permission.held ? null : permission.wholeCause;
	};
	const exemptCall = (
		event: StorageEvent,
		operation: Operation | null,
		permission: Permission,
		walk: boolean,
	): ReplayExemptCall | undefined => {
		const purpose = operation?.snapshot?.purpose;
		const requested = event.requested;
		if (purpose === "lookup-header" || purpose === "open-header" || purpose === "lease-header") {
			if (requested?.start !== 0 || end(requested) > byteWindowCap(purpose)) return undefined;
			return purpose === "lease-header" ? "lease-claim" : "header";
		}
		if (purpose === "open-walk") return walk ? "walk" : undefined;
		if (requested && /range/i.test(event.method) && namedRead(requested, permission)) return "named-line";
		if (requested && [...permission.mutations.values()].some(exception => exact(exception.range, requested)))
			return "set-aside";
		if (permission.claimStream || fullCause(event, operation, permission) !== null) return "counted";
		return undefined;
	};
	const addVirtual = (event: ReplayEvent, cause: string, allowed: boolean): void => {
		result.reads.push({
			operation: event.operation,
			readId: -event.order,
			cause,
			whole: true,
			allowed,
			bytes: 0,
			fetches: 0,
			ranges: [],
		});
		result.wholeSessionRead = true;
	};
	const ownEvent = (event: ReplayEvent): boolean =>
		event.stop === stop.k && event.way === "partial" && (!identity || event.process === identity.process);
	// The product holds an entry, and its readers fold it, from the end of the operation that appended it; the store
	// commits it later. So the session that permissions come from steps by the entry at that end, the stored bytes at
	// the commit.
	const operationEnds = new Map<number, number>();
	for (const event of input.events)
		if (
			ownEvent(event) &&
			event.kind === "operation" &&
			event.point !== "begin" &&
			!operationEnds.has(event.operation)
		)
			operationEnds.set(event.operation, event.order);
	const heldAtEnd = new Map<number, WriteEvent[]>();
	for (const event of input.events)
		if (
			ownEvent(event) &&
			event.kind === "write" &&
			event.point === "entry" &&
			(operationEnds.get(event.operation) ?? Number.POSITIVE_INFINITY) < event.order
		) {
			const appended = heldAtEnd.get(event.operation) ?? [];
			appended.push(event);
			heldAtEnd.set(event.operation, appended);
		}
	/** Each write once the session holds its entry: its confined entry file and stored line, null when invalid. */
	const held = new Map<WriteEvent, { file: string; stored: ReplayLine } | null>();
	const hold = async (event: WriteEvent): Promise<void> => {
		held.set(event, null);
		try {
			if (!event.entryFile || !event.stored) throw new Error("missing-replay-write");
			const file = await confined(event.entryFile);
			const bytes = new Uint8Array(await Bun.file(file).arrayBuffer());
			const entry = replayObject(JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(bytes)));
			if (
				!entry ||
				typeof entry.id !== "string" ||
				entry.id !== event.stored.id ||
				event.stored.bytes !== bytes.length ||
				bytes.at(-1) !== 10 ||
				event.stored.digest !== new Bun.CryptoHasher("sha256").update(bytes).digest("hex") ||
				lines.has(entry.id)
			)
				throw new Error("invalid-replay-write");
			held.set(event, { file, stored: event.stored });
			lines.set(entry.id, event.stored);
			positions.step(entry as unknown as SessionEntry, event.stored);
			doubts.step(entry);
			tail.push(entry as unknown as SessionEntry);
			const mutation = mutationOf(entry, event.stored);
			if (mutation) mutations.push(mutation);
			const nowUnfinished = positions.snapshot(manifest.scope).unfinishedId;
			if (unfinished && nowUnfinished !== unfinished) unfinished = null;
			if (
				entry.type === "custom" &&
				(entry.customType === "hindsight_retain_pending" || entry.customType === "hindsight_append_pending")
			) {
				const data = replayObject(entry.data);
				if (data && Array.isArray(data.lastEntryCodes))
					unfinishedEndpoints.set(entry.id, replayCodes(data.lastEntryCodes));
				if (!unfinished) ownPending.set(entry.id, `own:${appendGeneration}`);
			}
			if (
				entry.type === "custom" &&
				(entry.customType === "hindsight_append" || entry.customType === "hindsight_retain") &&
				!unfinished
			)
				appendGeneration++;
		} catch {
			fail("committed-write-invalid", event);
		}
	};
	for (const event of input.events) {
		if (event.order <= lastOrder) fail("event-order-not-monotonic", event);
		lastOrder = event.order;
		if (!ownEvent(event)) {
			fail("event-identity-mismatch", event);
			continue;
		}
		if (endedWindow) continue;
		if (
			event.kind === "request" &&
			event.service === "hindsight" &&
			event.point === "sent" &&
			event.turnOwned &&
			/retain/.test(event.requestKind)
		)
			reachedRetain = true;
		if (event.kind === "status" && event.name === "retain-idle" && event.ok && reachedRetain) {
			endedWindow = true;
			continue;
		}
		if (event.kind === "write" && event.point === "entry") {
			if (!held.has(event)) await hold(event);
			const write = held.get(event);
			if (!write) continue;
			if (write.stored.start !== storedEnd) {
				fail("committed-write-invalid", event);
				continue;
			}
			writes.push({ range: write.stored, file: write.file });
			storedEnd += write.stored.bytes;
			if (event.partLayoutFile) await readLayout(event.partLayoutFile, event);
			continue;
		}
		if (event.kind === "write" && event.point === "title-slot") {
			// A rewrite of another session's slot leaves this session's bytes as they were.
			if (event.titleSlot && event.titleSlot.path !== sessionPath) continue;
			let file: string | null = null;
			try {
				const slot = event.titleSlot;
				if (!slot || slot.start !== 0 || slotEnd === 0 || slot.bytes !== slotEnd)
					throw new Error("invalid-replay-title-slot");
				const real = await confined(slot.file);
				const bytes = new Uint8Array(await Bun.file(real).arrayBuffer());
				if (
					bytes.length !== slot.bytes ||
					bytes.at(-1) !== 10 ||
					new Bun.CryptoHasher("sha256").update(bytes).digest("hex") !== slot.digest ||
					replayObject(JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(bytes)))?.type !== "title"
				)
					throw new Error("invalid-replay-title-slot");
				file = real;
			} catch {
				fail("committed-write-invalid", event);
			}
			slotRewrites.push({ order: event.order, file });
			continue;
		}
		if (event.kind === "operation") {
			if (event.point === "begin") {
				if (operations.has(event.operation)) {
					fail("operation-identity-reused", event);
					continue;
				}
				let query: unknown;
				let snapshot: ReplayOperationSnapshot | null = null;
				try {
					if (event.queryFile) {
						query = await json(event.queryFile);
						if (
							event.queryDigest &&
							new Bun.CryptoHasher("sha256")
								.update(new Uint8Array(await Bun.file(await confined(event.queryFile)).arrayBuffer()))
								.digest("hex") !== event.queryDigest
						)
							fail("query-snapshot-digest-mismatch", event);
					}
					if (event.snapshotFile) {
						const captured = replayObject(await json(event.snapshotFile));
						if (!captured || !("state" in captured)) throw new Error("invalid-replay-state-snapshot");
						snapshot = captured as unknown as ReplayOperationSnapshot;
					}
				} catch {
					fail("operation-snapshot-invalid", event);
				}
				if (!snapshot && event.parentOperation !== undefined)
					snapshot = operations.get(event.parentOperation)?.snapshot ?? null;
				const memoryReader =
					event.reducer === "core.memory-transcript" &&
					/(?:readReducer|readReducerWindow|readReducerBranchFallback)$/.test(event.name);
				if (memoryReader && query === undefined) fail("memory-query-missing", event);
				if (memoryReader && !snapshot) fail("operation-snapshot-invalid", event);
				if (event.parentOperation !== undefined && !operations.has(event.parentOperation))
					fail("storage-operation-missing", event);
				operations.set(event.operation, {
					event,
					query,
					snapshot,
					permission: permissionFor(event, query, snapshot),
					tailAt: tail.length,
					ended: false,
				});
			} else {
				const operation = operations.get(event.operation);
				if (!operation || operation.ended) fail("operation-end-unmatched", event);
				else operation.ended = true;
				for (const write of heldAtEnd.get(event.operation) ?? []) if (!held.has(write)) await hold(write);
			}
			continue;
		}
		if (event.kind === "claim") {
			if (!event.confirmed || event.lost || event.point === "release") {
				for (const epoch of epochLeases.keys()) interruptedEpochs.add(epoch);
				for (const read of reads.values())
					if (!read.ended && read.permission.hindsight) fail("writer-lease-not-continuous", event);
				lease = null;
			} else {
				if (lease !== null && lease !== event.claimId)
					for (const read of reads.values())
						if (!read.ended && read.permission.hindsight) fail("writer-lease-identity-changed", event);
				lease = event.claimId;
			}
			continue;
		}
		if (event.kind === "throw") {
			if (!throws.has(event.errorId)) throws.set(event.errorId, { event, operation: operationOf(event) });
			continue;
		}
		if (event.kind === "status" && event.name === "stream-mismatch") {
			if (event.errorId === undefined) fail("stream-mismatch-unlinked", event);
			else mismatches.set(event.errorId, event);
			continue;
		}
		if (event.kind === "open") {
			if (event.path === "partial") openedPartial = true;
			else {
				// A fence or a hook without a reducer that turns the open into a full read is the open's counted whole read;
				// R6's rule at an eligible stop, the clock or digest guard, and a refusal with no named cause fail.
				const allowed =
					event.cause === "fence" || event.cause === "hook" || (event.cause === "tail-rule" && !stop.eligible);
				addVirtual(event, `full-open:${event.cause}`, allowed);
				if (!allowed) fail("forbidden-full-open", event);
			}
			continue;
		}
		if (event.kind === "load" && event.point === "begin") {
			const operation = operationOf(event);
			if (event.guard) fail("guard-prefix-read", event);
			const counted =
				operation?.permission.hindsight && operation.permission.held
					? fullCause(
							{
								...event,
								kind: "storage",
								point: "begin",
								readId: -event.loadId,
								method: "loadHistory",
								path: "",
								requested: null,
								reason: event.reason ?? undefined,
								causeErrorId: event.causeErrorId,
							},
							operation,
							operation.permission,
						)
					: null;
			const allowed = !operation?.permission.hindsight || !operation.permission.held || counted !== null;
			const cause = counted ?? "history-load";
			addVirtual(event, cause, allowed);
			if (!allowed) fail("hindsight-unexpected-history-load", event);
			loads.set(event.loadId, { event, cause, allowed });
			continue;
		}
		if (event.kind === "load") {
			if (event.point === "end" || event.point === "error") loads.delete(event.loadId);
			continue;
		}
		if (event.kind === "storage") {
			if (event.point === "begin") {
				if (reads.has(event.readId)) {
					fail("storage-read-identity-reused", event);
					continue;
				}
				const operation = operationOf(event);
				if (event.guard && (event.requested === null || event.requested.start < stop.cut.start))
					fail("guard-prefix-read", event);
				if (!operation) fail("storage-operation-missing", event);
				const permission = operation?.permission ?? emptyPermission();
				const classification: ReplayReadClassification = {
					operation: event.operation,
					readId: event.readId,
					cause: "suffix",
					whole: false,
					allowed: true,
					bytes: 0,
					fetches: 0,
					ranges: [],
					appendEpoch: permission.epoch,
					calls: [],
				};
				const batchPaths = headerBatchPaths(event, operation);
				if (event.paths !== undefined && batchPaths === null) fail("storage-batch-not-authorized", event);
				if (
					batchPaths
						? [...batchPaths].some(storedPath => storedPath !== sessionPath && !headerSnapshots.has(storedPath))
						: event.path !== sessionPath
				) {
					fail("storage-path-mismatch", event);
					classification.allowed = false;
				}
				let walk = false;
				if (operation?.snapshot?.purpose === "open-walk") {
					if (event.requested && end(event.requested) !== stop.end) fail("walk-window-end-mismatch", event);
					else if (!event.requested || !walkWindows[walkAt] || !exact(walkWindows[walkAt]!, event.requested))
						fail("open-walk-outside-terminal-window", event);
					else {
						walkAt++;
						walk = true;
					}
				}
				const load =
					[...loads.values()].find(
						open =>
							open.event.operation === event.operation ||
							ancestry(operation).some(owner => owner.event.operation === open.event.operation),
					) ?? null;
				const exempt = load ? "counted" : exemptCall(event, operation, permission, walk);
				if (exempt) classification.exempt = exempt;
				const read: Read = {
					event,
					operation,
					permission,
					classification,
					spans: [],
					database: [],
					ended: false,
					claim: lease,
					batchPaths,
					exempt,
					load,
				};
				reads.set(event.readId, read);
				result.reads.push(classification);
				if (permission.hindsight && (lease === null || (event.claimId !== undefined && event.claimId !== lease)))
					fail("writer-lease-unconfirmed", event);
				if (event.requested !== null && !validRange(event.requested)) fail("storage-request-range-invalid", event);
				if (interruptedEpochs.has(permission.epoch)) fail("writer-lease-not-continuous", event);
				if (permission.hindsight && lease !== null) {
					const previous = epochLeases.get(permission.epoch);
					if (previous !== undefined && previous !== lease) fail("writer-lease-identity-changed", event);
					epochLeases.set(permission.epoch, lease);
				}
			} else {
				const read = reads.get(event.readId);
				if (!read || read.ended || read.event.operation !== event.operation) {
					fail("storage-read-unmatched", event);
					continue;
				}
				if (event.point === "yield") {
					if (!validRange(event.returned)) {
						fail("storage-return-range-missing", event);
						continue;
					}
					const range = event.returned;
					if (read.batchPaths ? !read.batchPaths.has(event.path) : event.path !== read.event.path)
						fail("storage-path-mismatch", event);
					read.classification.bytes += range.bytes;
					result.yieldedBytes += range.bytes;
					read.spans.push(range);
					read.classification.ranges.push(range);
					// A yield of the head shows the slot the newest rewrite durable before its read began left there, as the
					// display view lays it over the head and file storage writes it in place; SQL storage keeps the slot as
					// first stored, which its stored view yields. A rewrite landing during a read that shows it, or one whose
					// bytes are unverified, leaves the slot the read saw unknown.
					const slotRead =
						event.path === sessionPath &&
						range.start < slotEnd &&
						range.bytes > 0 &&
						!(input.backend === "postgres" && read.event.view === "stored");
					const slot = slotRead
						? slotRewrites.filter(rewrite => rewrite.order < read.event.order).at(-1)
						: undefined;
					if (slotRead && (slot?.file === null || slotRewrites.some(rewrite => rewrite.order > read.event.order)))
						fail("yielded-title-slot-unplaced", event);
					else
						try {
							if (
								!event.digest ||
								(await rangeDigest(range, event.path, slot?.file ?? undefined)) !== event.digest
							)
								fail("yielded-digest-mismatch", event);
						} catch {
							fail("yielded-snapshot-missing", event);
						}
					if (
						input.backend === "postgres" &&
						!contained(
							range,
							read.database
								.filter(payload => payload.path === event.path && payload.order < event.order)
								.map(payload => payload.range),
						)
					)
						fail("database-yielded-reconciliation", event);
					if (event.path !== sessionPath) {
						const snapshot = headerSnapshots.get(event.path);
						const purpose = read.operation?.snapshot?.purpose;
						const requested = read.event.requested;
						if (
							!read.batchPaths?.has(event.path) ||
							!snapshot ||
							read.exempt !== "header" ||
							!requested ||
							end(range) > snapshot.bytes ||
							!contained(range, [requested])
						) {
							fail("storage-path-mismatch", event);
							read.classification.allowed = false;
						} else read.classification.cause = purpose!;
						continue;
					}
					if (range.start < stop.cut.start && range.bytes > 0) {
						const before = { start: range.start, bytes: Math.min(end(range), stop.cut.start) - range.start };
						const permission = read.permission;
						const purpose = read.operation?.snapshot?.purpose;
						let cause: string | null = null;
						if (
							purpose === "lookup-header" ||
							purpose === "lease-header" ||
							purpose === "open-header" ||
							purpose === "open-walk"
						) {
							const requested = read.event.requested;
							if (
								read.exempt !== undefined &&
								requested &&
								end(range) <= storedEnd &&
								contained(range, [requested])
							)
								cause = purpose;
						}
						if (!cause && read.load) {
							cause = read.load.cause;
							read.classification.whole = true;
							if (!read.load.allowed) read.classification.allowed = false;
						}
						const rangeRead = /range/i.test(read.event.method);
						if (
							!cause &&
							rangeRead &&
							read.event.requested &&
							namedRead(read.event.requested, permission) &&
							contained(range, [read.event.requested])
						)
							cause = "named-lines";
						if (!cause && read.event.requested)
							for (const [id, exception] of permission.mutations)
								if (exact(read.event.requested, exception.range) && contained(range, [exception.range])) {
									const key = `${permission.epoch}:${id}:${read.event.readId}`;
									if (!mutationSeen.has(key)) {
										const totalKey = `${permission.epoch}:${id}`;
										const count = (mutationSeen.get(totalKey) ?? 0) + 1;
										mutationSeen.set(totalKey, count);
										mutationSeen.set(key, 1);
										if (count > exception.limit) fail("mutation-line-repeated", event);
									}
									cause = "mutation-line";
									break;
								}
						if (!cause) {
							const counted = fullCause(read.event, read.operation, permission);
							if (counted !== null) {
								cause = counted;
								read.classification.whole = true;
							}
						}
						if (!cause && permission.hindsight && contained(before, permission.ordinary)) {
							cause = permission.claimStream
								? "document-claims"
								: permission.epoch.startsWith("finish:")
									? "unfinished-stream"
									: "position-stream";
							if (
								event.appendEpoch === undefined &&
								read.operation?.snapshot?.appendEpoch === undefined &&
								read.operation?.event.appendEpoch === undefined
							)
								fail("append-epoch-missing", event);
							if (permission.claimStream) read.classification.whole = true;
							else {
								const seen = ordinarySeen.get(permission.epoch) ?? [];
								if (seen.some(previous => overlap(previous, before))) fail("yielded-line-repeated", event);
								seen.push(before);
								ordinarySeen.set(permission.epoch, seen);
							}
						}
						if (!cause && !permission.hindsight && (purpose === undefined || purpose === "other")) {
							cause = "other-pre-cut";
							read.classification.whole = true;
						}
						if (!cause) {
							cause = "unpermitted-pre-cut";
							read.classification.allowed = false;
							// Bytes a Hindsight stream yields outside its stretch break the byte bound: refused, not a whole read.
							if (!(permission.hindsight && read.exempt === undefined)) read.classification.whole = true;
							fail("yielded-range-outside-permission", event);
						}
						read.classification.cause = cause;
						if (read.classification.whole) result.wholeSessionRead = true;
					}
					// Hindsight's recall and retain stream stored bytes only from the position's entry to the cut, the session
					// holding the tail after it since the open. A call set apart from the stream (header, lease claim, walk,
					// named line, set-aside) yields past the cut only inside its own request, which its kind's range bounds; a
					// counted call is a whole read.
					if (
						read.permission.hindsight &&
						read.exempt !== "counted" &&
						range.bytes > 0 &&
						end(range) > stop.cut.start &&
						!(read.classification.whole && read.classification.allowed)
					) {
						const from = Math.max(range.start, stop.cut.start);
						const after = { start: from, bytes: end(range) - from };
						if (read.exempt === undefined || !read.event.requested || !contained(after, [read.event.requested])) {
							read.classification.allowed = false;
							read.classification.cause = "unpermitted-after-cut";
							fail("yielded-range-outside-permission", event);
						}
					}
				} else {
					read.ended = true;
					if (read.permission.hindsight && (lease === null || lease !== read.claim))
						fail("writer-lease-not-continuous", event);
				}
			}
			continue;
		}
		if (event.kind !== "database") continue;
		if (event.queryKind === "readBlobs" || event.source === "blob") {
			// Blob-table content lies in no transcript range: each row is posted by content digest, outside the range,
			// join and layout rules.
			if (event.point !== "row") continue;
			const blob = event.blob;
			const fetched = blob && blobFetches.get(blob.digest);
			if (
				event.queryKind !== "readBlobs" ||
				event.source !== "blob" ||
				!blob ||
				blob.digest === "" ||
				!Number.isSafeInteger(blob.bytes) ||
				blob.bytes < 0 ||
				(event.payloads?.length ?? 0) > 0 ||
				(fetched && fetched.bytes !== blob.bytes)
			)
				fail("database-row-opaque", event);
			else if (fetched) fetched.fetches++;
			else blobFetches.set(blob.digest, { digest: blob.digest, bytes: blob.bytes, fetches: 1 });
			continue;
		}
		if (event.point === "row") {
			if (event.source === "part") result.databasePartFetches++;
			if (event.source === "session-content") result.databaseSessionFetches++;
			if (event.source === "metadata") result.databaseMetadataRows++;
			if (Array.isArray(event.payloads))
				for (const payload of event.payloads) {
					if (validRange(payload.range)) result.databasePayloadBytes += payload.range.bytes;
					else fail("database-payload-range-invalid", event);
				}
		}
		const key = `${event.connection}:${event.backendPid}:${event.reservation}:${event.ordinal}:${event.execution}`;
		if (event.point === "statement") {
			const read = event.readId === undefined ? null : (reads.get(event.readId) ?? null);
			if (executions.has(key)) fail("database-execution-identity-reused", event);
			if (
				!event.joinTag ||
				event.backendPid <= 0 ||
				event.connection <= 0 ||
				event.reservation <= 0 ||
				event.ordinal <= 0
			)
				fail("database-execution-join-missing", event);
			const join = `${event.joinTag}:${event.connection}:${event.backendPid}:${event.reservation}:${event.ordinal}`;
			if (joinOwners.has(join) && joinOwners.get(join) !== key) fail("database-execution-join-ambiguous", event);
			joinOwners.set(join, key);
			const call = read ? { connection: event.connection, execution: event.execution, repeatedParts: 0 } : null;
			if (call) read!.classification.calls!.push(call);
			executions.set(key, { event, read, rows: 0, firstRow: null, ended: false, layout: [...layout], call });
			continue;
		}
		const execution = executions.get(key);
		if (
			!execution ||
			execution.ended ||
			execution.event.sqlDigest !== event.sqlDigest ||
			execution.event.operation !== event.operation ||
			execution.event.joinTag !== event.joinTag
		) {
			fail("database-execution-unmatched", event);
			continue;
		}
		if (event.point !== "row") {
			execution.ended = true;
			continue;
		}
		if (
			event.row === undefined ||
			!Number.isSafeInteger(event.row) ||
			(execution.firstRow !== null && event.row !== execution.firstRow + execution.rows)
		)
			fail("database-row-order-ambiguous", event);
		if (execution.firstRow === null) execution.firstRow = event.row ?? 0;
		execution.rows++;
		if (event.source === "metadata") {
			if (event.payloads?.some(payload => payload.range.bytes > 0)) fail("database-metadata-has-payload", event);
			continue;
		}
		if ((event.source !== "part" && event.source !== "session-content") || !Array.isArray(event.payloads)) {
			fail("database-row-opaque", event);
			continue;
		}
		if (event.payloads.length === 0) fail("database-row-opaque", event);
		const read = execution.read;
		// The SQL runs inside the storage backend's own method, an operation beneath the storage call's.
		const withinRead =
			read !== null &&
			(read.event.operation === event.operation ||
				ancestry(operations.get(event.operation) ?? null).some(
					owner => owner.event.operation === read.event.operation,
				));
		if (
			event.readId === undefined ||
			!read ||
			read.event.readId !== event.readId ||
			!withinRead ||
			!read.event.joinTag ||
			event.joinTag !== read.event.joinTag ||
			execution.event.readId !== event.readId
		)
			fail("database-read-join-missing", event);
		if (read?.ended) fail("database-execution-unmatched", event);
		if (
			read &&
			(read.batchPaths ? event.path === null || !read.batchPaths.has(event.path) : event.path !== read.event.path)
		)
			fail("database-path-mismatch", event);
		const foreignHeader = event.path !== sessionPath;
		const permittedForeign =
			read?.batchPaths !== null &&
			read?.batchPaths !== undefined &&
			event.path !== null &&
			read.batchPaths.has(event.path) &&
			headerSnapshots.has(event.path) &&
			(read.operation?.snapshot?.purpose === "lookup-header" ||
				read.operation?.snapshot?.purpose === "open-header") &&
			(execution.event.queryKind === "readHeads" || execution.event.queryKind === "heads");
		if (foreignHeader && !permittedForeign) fail("database-path-mismatch", event);
		if (read) read.classification.fetches++;
		const parts = execution.layout
			.filter(part => part.path === event.path)
			.sort((left, right) => left.start - right.start);
		const bounds = execution.event.bounds;
		const kind = execution.event.queryKind;
		const projectedRange = kind === "readRange" || kind === "range";
		let part = parts.find(candidate => candidate.source === event.source && candidate.start === event.partStart);
		let projection: ByteRange | null = null;
		if (projectedRange) {
			const wanted = boundWindow(bounds);
			if (!wanted) fail("database-projection-bounds-missing", event);
			else {
				const projected = parts.filter(
					candidate => candidate.source === "session-content" || overlap(candidate, wanted),
				);
				part = projected[execution.rows - 1];
				if (part) {
					if (event.source !== part.source) fail("database-part-layout-mismatch", event);
					const start = Math.max(part.start, wanted.start);
					projection = { start, bytes: Math.max(0, Math.min(end(part), end(wanted)) - start) };
				}
			}
		} else if (!part && event.source === "session-content")
			part = parts.find(candidate => candidate.source === "session-content");
		if (!part || (event.partStoredBytes !== undefined && part.bytes !== event.partStoredBytes))
			fail("database-part-layout-mismatch", event);
		const permission = read?.permission ?? emptyPermission();
		const purpose = read?.operation?.snapshot?.purpose;
		const storedSize =
			event.path === sessionPath
				? storedEnd
				: event.path === null
					? 0
					: (headerSnapshots.get(event.path)?.bytes ?? 0);
		const full = { start: 0, bytes: storedSize };
		const named =
			read && /range/i.test(read.event.method)
				? permission.namedJoined
					? permission.named
					: permission.named.filter(line => read.event.requested !== null && exact(line, read.event.requested))
				: [];
		let allowed = [...permission.ordinary, ...named];
		for (const exception of permission.mutations.values())
			if (read?.event.requested && exact(read.event.requested, exception.range)) allowed.push(exception.range);
		if (purpose === "lookup-header" || purpose === "lease-header" || purpose === "open-header")
			allowed = [{ start: 0, bytes: Math.min(storedSize, byteWindowCap(purpose)) }];
		else if (purpose === "open-walk")
			allowed = read?.exempt === "walk" && read.event.requested ? [read.event.requested] : [];
		const whole = read ? (read.load?.cause ?? fullCause(read.event, read.operation, permission)) : null;
		if (whole || (read && !permission.hindsight && (!purpose || purpose === "other"))) allowed = [full];
		if (foreignHeader && !permittedForeign) allowed = [];
		// A counted whole read's range is the whole session, also the parts stored after its request was taken.
		if (read?.event.requested && whole === null) {
			const requested = read.event.requested;
			allowed = allowed
				.filter(range => overlap(range, requested))
				.map(range => ({
					start: Math.max(range.start, requested.start),
					bytes: Math.min(end(range), end(requested)) - Math.max(range.start, requested.start),
				}));
		}
		const window = read?.event.requested;
		const stream =
			read &&
			window &&
			event.path === sessionPath &&
			permission.hindsight &&
			read.exempt === undefined &&
			contained(window, permission.ordinary)
				? {
						readId: read.event.readId,
						window,
						head: permission.ordinary.some(stretch => headStreamWindow(window, stretch)),
					}
				: null;
		for (const payload of event.payloads) {
			if (!validRange(payload.range)) {
				fail("database-payload-range-invalid", event);
				continue;
			}
			if (read && event.path !== null) {
				const storedPath = event.path;
				if (
					payload.range.bytes > 0 &&
					read.database.some(
						earlier =>
							earlier.path === storedPath && earlier.range.bytes > 0 && overlap(earlier.range, payload.range),
					)
				) {
					fail("database-part-repeated-in-call", event);
					if (execution.call) execution.call.repeatedParts++;
				}
				read.database.push({ path: storedPath, range: payload.range, order: event.order });
			}
			if (stream && payload.range.bytes > 0) {
				const returns = streamReturns.get(permission.epoch) ?? [];
				for (const earlier of returns)
					if (earlier.readId !== stream.readId && overlap(earlier.range, payload.range)) {
						// A physical part holding a boundary between two of the head's stream windows may come once by each.
						const boundary =
							stream.head &&
							earlier.head &&
							part !== undefined &&
							contained(payload.range, [part]) &&
							contained(earlier.range, [part]) &&
							overlap(part, stream.window) &&
							overlap(part, earlier.window) &&
							!overlap(stream.window, earlier.window);
						if (!boundary) fail("database-stretch-part-repeated", event);
					}
				returns.push({ readId: stream.readId, window: stream.window, head: stream.head, range: payload.range });
				streamReturns.set(permission.epoch, returns);
			}
			try {
				if (event.path === null || (await rangeDigest(payload.range, event.path)) !== payload.digest)
					fail("database-payload-digest-mismatch", event);
			} catch {
				fail("database-payload-snapshot-missing", event);
			}
			if (payload.wireBytes < payload.range.bytes) fail("database-payload-length-mismatch", event);
			let expected: ByteRange | null = projection;
			if (part && !projectedRange) {
				if (kind === "readFull" || kind === "full") expected = part;
				else if (kind === "readParts" || kind === "parts") expected = part;
				else if (kind === "readPartsTo" || kind === "parts-to") {
					if (bounds?.cut === undefined) fail("database-projection-bounds-missing", event);
					else if ((bounds.next !== undefined && part.start < bounds.next) || part.source !== "part")
						fail("database-projection-mismatch", event);
					else expected = { start: part.start, bytes: Math.max(0, Math.min(end(part), bounds.cut) - part.start) };
				} else if (
					kind === "readChunksStart" ||
					kind === "chunks-start" ||
					kind === "readFrom" ||
					kind === "from"
				) {
					const wanted = boundWindow(bounds);
					if (!wanted) fail("database-projection-bounds-missing", event);
					else {
						// A read from past the stored end (the product's size probe asks from Number.MAX_SAFE_INTEGER) returns nothing, at the end.
						const start = Math.max(Math.min(wanted.start, storedSize), part.start);
						expected = { start, bytes: Math.max(0, Math.min(end(part), end(wanted)) - start) };
						if (payload.column !== (kind === "readChunksStart" || kind === "chunks-start" ? "head" : "bytes"))
							fail("database-projection-mismatch", event);
					}
				} else if (kind === "readSlices" || kind === "slices" || kind === "readHeads" || kind === "heads") {
					if (payload.column === "head" && bounds?.prefix !== undefined)
						expected = { start: part.start, bytes: Math.max(0, Math.min(end(part), bounds.prefix) - part.start) };
					else if (payload.column === "tail" && bounds?.suffix !== undefined) {
						const start = Math.max(storedEnd - bounds.suffix, part.start);
						expected = { start, bytes: Math.max(0, end(part) - start) };
					} else fail("database-projection-bounds-missing", event);
				} else fail("database-query-shape-unknown", event);
			}
			if (!expected || !exact(expected, payload.range)) fail("database-projection-mismatch", event);
			if (projectedRange && payload.column !== "bytes") fail("database-projection-mismatch", event);
			const permitted = contained(payload.range, allowed);
			if (
				read &&
				event.path === sessionPath &&
				payload.range.bytes > 0 &&
				payload.range.start < stop.cut.start &&
				(whole !== null || (!permission.hindsight && (!purpose || purpose === "other")) || permission.claimStream)
			) {
				read.classification.whole = true;
				read.classification.cause = whole ?? (permission.claimStream ? "document-claims" : "other-pre-cut");
				result.wholeSessionRead = true;
			}
			const partFetch = kind === "readParts" || kind === "parts" || kind === "readPartsTo" || kind === "parts-to";
			const boundary =
				read !== null &&
				partFetch &&
				part !== undefined &&
				allowed.some(range => overlap(part!, range)) &&
				contained(payload.range, [part]) &&
				(!read.event.requested || payload.range.start < end(read.event.requested));
			// A payload no storage call made has no allowed ranges: it fails as unassigned, above, not by range.
			if (read && !permitted && !boundary) {
				fail("database-part-outside-permission", event);
				read.classification.allowed = false;
				read.classification.cause = "database-unpermitted-part";
				// A Hindsight stream's part outside its stretch breaks the byte bound: refused, not a whole read.
				if (!(permission.hindsight && read.exempt === undefined)) {
					read.classification.whole = true;
					result.wholeSessionRead = true;
				}
			}
			if (boundary) result.boundaryBytes += payload.range.bytes - covered(payload.range, allowed);
		}
	}
	// A partial open began from its cut, so its walk read the whole chain; a walk that began must have reached its end.
	if (chain.terminal && (openedPartial || walkAt > 0) && walkAt < walkWindows.length) fail("walk-terminal-missing");
	for (const read of reads.values()) {
		if (!read.ended) fail("storage-read-unfinished", read.event);
		if (
			read.classification.whole &&
			read.event.causeErrorId !== undefined &&
			mismatches.has(read.event.causeErrorId) &&
			contained({ start: 0, bytes: stop.cut.start }, read.spans)
		)
			linkedMismatch.add(read.event.causeErrorId);
	}
	for (const [errorId, mismatch] of mismatches)
		if (!linkedMismatch.has(errorId)) fail("stream-mismatch-unlinked", mismatch);
	for (const execution of executions.values())
		if (!execution.ended) fail("database-execution-unfinished", execution.event);
	result.blobFetches = [...blobFetches.values()];
	return result;
}
