/**
 * The resume record a compaction entry carries ({@link ResumeRecord}, `CompactionEntry.resume`): what the entries
 * before the compaction's cut give a resume, so that a resume can read the session header and the entries from the
 * cut on alone. {@link buildResumeRecord} builds it as `SessionManager.appendCompaction` writes the entry. Each reader
 * that runs at open is a session reducer (`session-reducers.ts`), and the record stores each registered reducer's
 * state at the cut, bounded as the reducer declares; a resume starts each reducer from that state and folds the
 * entries from the cut on. For the kinds of entries extensions write, the record also copies the entries their carry
 * rules keep (`carryOf` in cold-entry-policy.ts): the newest of a kind or of a key, or every one, on the path or on
 * any branch, while in force.
 */
import { compactionKeptStart } from "@oh-my-pi/pi-agent-core/compaction";
import { isRecord, logger, stringifyDeepJson } from "@oh-my-pi/pi-utils";
import { CarryRuleError, carryKindOf, carryOf, carryRulesDigest, type EntryCarry } from "./cold-entry-policy";
import "./core-reducers";
import {
	type CompactionEntry,
	RESUME_RECORD_VERSION,
	type ResumeCarriedEntry,
	type ResumeIdFilter,
	type ResumeIdSet,
	type ResumeRecord,
	type SessionEntry,
} from "./session-entries";
import { changesBeforeCut, foldSessionReducers, validReducerSnapshot } from "./session-reducers";

/** Bytes of JSON text past which a record is left out of its compaction entry: 256 KiB. */
export const RESUME_RECORD_MAX_BYTES = 256 * 1024;

/** What {@link buildResumeRecord} reads. */
export interface ResumeRecordSource {
	/** The id of the session the record is for, as its header names it. */
	readonly sessionId: string;
	/** The session's entries in file order; the compaction is not among them yet. */
	readonly entries: readonly SessionEntry[];
	/** The branch the compaction is appended to: from the root to its parent. */
	readonly path: readonly SessionEntry[];
	/** The compaction entry being written. */
	readonly compaction: CompactionEntry;
	/** `entry` as its session line holds it: the copy a record keeps, and what its reducers fold. */
	readonly copy: (entry: SessionEntry) => SessionEntry;
	/**
	 * The entry the session holds under `id`, if any: a previous record's copy of an entry the session holds is
	 * copied again from that entry, with the patches made to it since.
	 */
	readonly held?: (id: string) => SessionEntry | undefined;
	/** The compaction's time (Unix ms): the record's build time; an entry is carried only while it is in force then. */
	readonly now?: number;
}

/** Where a compaction's cut lies: the index on the path and in the file of the first entry its context keeps. */
interface Cut {
	readonly pathIndex: number;
	readonly fileIndex: number;
}

/** An entry a record may carry, at its place in file order among the candidates, and on the path or not. */
interface Candidate {
	readonly entry: SessionEntry;
	readonly onPath: boolean;
	/** A previous record's copy of an entry the session does not hold, in its stored form already. */
	readonly stored: boolean;
}

/**
 * The record of `source.compaction`: every registered reducer's state after every entry before its cut, on every
 * branch, in file order, bounded as each reducer declares; the copies the extensions' carry rules keep of those
 * entries; the session's id, the carry rules' digest, the build time, the entry count, the cut's first entry and the
 * set of every id. Where the newest compaction on the path with a record this build reads, of the same session and
 * built under the same rules and reducers, cuts no later in the file, and no patch or prune after its cut changes an
 * entry before it, this record is built on that one: its states fold the entries between the two cuts, and its copies
 * and id set are carried on. A record whose JSON text passes {@link RESUME_RECORD_MAX_BYTES} is written without its id
 * set when that brings it within the cap (and one built on such a record has none either), else not at all; either
 * way a warning names what overflowed. Any error while it is built leaves the record out, with a warning naming its
 * cause: the entry and kind of an entry `copy` could not copy, or the extension rule whose function threw
 * ({@link CarryRuleError}).
 */
export function buildResumeRecord(source: ResumeRecordSource): ResumeRecord | undefined {
	let uncopied: { entryId: string; kind: string } | undefined;
	const copy = (entry: SessionEntry): SessionEntry => {
		try {
			return source.copy(entry);
		} catch (error) {
			uncopied ??= { entryId: entry.id, kind: carryKindOf(entry) };
			throw error;
		}
	};
	try {
		const record = buildResumeRecordCandidate({ ...source, copy });
		return record === undefined ? undefined : recordWithinCap(record);
	} catch (error) {
		const message = "Compaction written without its resume record";
		if (uncopied) {
			logger.warn(`${message}: entry ${uncopied.entryId} (${uncopied.kind}) before its cut could not be copied`, {
				...uncopied,
				error: String(error),
			});
		} else if (error instanceof CarryRuleError) {
			logger.warn(`${message}: the carry rule of "${error.rule}" threw in its \`${error.part}\``, {
				rule: error.rule,
				part: error.part,
				error: String(error.reason),
			});
		} else {
			logger.warn(`${message}: building it failed`, { error: String(error) });
		}
		return undefined;
	}
}

/** The record {@link buildResumeRecord} builds, before its size cap and error policy: for measurement. */
export function buildResumeRecordCandidate(source: ResumeRecordSource): ResumeRecord | undefined {
	const { entries, path, copy, sessionId } = source;
	const now = source.now ?? Date.now();
	const cut = cutOf(entries, path, source.compaction, path.length);
	if (cut === undefined) return undefined;
	const rules = carryRulesDigest();
	const base = previousRecord(entries, path, cut.fileIndex, { sessionId, rules });
	// A previous record without an id set leaves the ids before its cut unknown: this one holds none either.
	const ids = base === undefined || base.record.ids !== undefined ? new IdSetWriter(base?.record.ids) : undefined;
	const from = base?.cut.fileIndex ?? 0;
	const onPath = new Set(path.slice(0, cut.pathIndex).map(entry => entry.id));

	// The candidates in file order: the previous record's copies, then every entry from its cut to this one.
	const candidates: Candidate[] = [];
	for (const carried of base?.record.carried ?? []) {
		const held = source.held?.(carried.entry.id);
		candidates.push({ entry: held ?? carried.entry, onPath: carried.onPath, stored: held === undefined });
	}
	const folded: SessionEntry[] = [];
	for (let index = from; index < cut.fileIndex; index++) {
		const entry = entries[index]!;
		ids?.add(entry.id);
		candidates.push({ entry, onPath: onPath.has(entry.id), stored: false });
		folded.push(copy(withoutRecord(entry)));
	}
	const carried = selectCarried(candidates, { sessionId, now }).map(candidate => {
		const kept: ResumeCarriedEntry = {
			entry: withoutRecord(candidate.stored ? candidate.entry : copy(candidate.entry)),
			onPath: candidate.onPath,
		};
		return kept;
	});
	const idSet = ids?.finish();
	return {
		version: RESUME_RECORD_VERSION,
		sessionId,
		rules,
		builtAt: now,
		reducers: foldSessionReducers(folded, onPath, now, base?.record.reducers),
		entryCount: (base?.record.entryCount ?? 0) + (cut.fileIndex - from),
		cutEntryId: cut.fileIndex < entries.length ? entries[cut.fileIndex]!.id : source.compaction.id,
		...(idSet && { ids: idSet }),
		carried,
	};
}

function recordWithinCap(record: ResumeRecord): ResumeRecord | undefined {
	const idSet = record.ids;
	const bytes = jsonBytes(record);
	if (bytes <= RESUME_RECORD_MAX_BYTES) return record;
	const { ids: _ids, ...withoutIds } = record;
	const withoutIdsBytes = idSet ? jsonBytes(withoutIds) : bytes;
	if (idSet && withoutIdsBytes <= RESUME_RECORD_MAX_BYTES) {
		logger.warn("Compaction resume record written without its id set: the id set takes it past its size cap", {
			bytes,
			idSetBytes: jsonBytes(idSet),
			capBytes: RESUME_RECORD_MAX_BYTES,
		});
		return withoutIds;
	}
	logger.warn("Compaction written without its resume record: the record passes its size cap", {
		bytes,
		capBytes: RESUME_RECORD_MAX_BYTES,
		kinds: overflowedKinds(record, bytes),
	});
	return undefined;
}

function jsonBytes(value: unknown): number {
	return Buffer.byteLength(stringifyDeepJson(value) ?? "", "utf8");
}

/** A copy of an older compaction holds no record of its own. */
function withoutRecord(entry: SessionEntry): SessionEntry {
	if (entry.type !== "compaction" || !("resume" in entry)) return entry;
	const { resume: _resume, ...rest } = entry;
	return rest as SessionEntry;
}

function inForce(carry: EntryCarry, now: number): boolean {
	return carry.until === undefined || carry.until > now;
}

/**
 * The candidates the record carries, in file order, by the carry rules ({@link carryOf}): every one in force for an
 * `all` rule; for a newest rule, the newest of each of its keys that its readers take, while that newest is in force
 * (one that a newer entry of its key ended is not carried); a `*-on-path` rule only on the path. A record built on the
 * previous one carries what one built from every entry carries: the previous record's copies are the entries its
 * rules kept, and an entry it dropped is older than, or ended by, one it kept.
 */
function selectCarried(candidates: readonly Candidate[], context: { sessionId: string; now: number }): Candidate[] {
	const kept = new Set<Candidate>();
	const newest = new Map<string, { candidate: Candidate; carry: EntryCarry }>();
	for (const candidate of candidates) {
		const carry = carryOf(candidate.entry, { ...context, onPath: candidate.onPath });
		if (carry.rule === "none") continue;
		if (!candidate.onPath && (carry.rule === "newest-on-path" || carry.rule === "all-on-path")) continue;
		if (carry.rule === "all" || carry.rule === "all-on-path") {
			if (inForce(carry, context.now)) kept.add(candidate);
			continue;
		}
		for (const key of carry.keys ?? [carry.key]) newest.set(`${carry.kind}\0${key}`, { candidate, carry });
	}
	for (const { candidate, carry } of newest.values()) if (inForce(carry, context.now)) kept.add(candidate);
	return candidates.filter(candidate => kept.has(candidate));
}

/**
 * The record `compaction` holds when this build can read it, of session `sessionId` where given, built under the
 * carry rules extensions declare now (by default; `expected` gives others) and under the reducers registered now: one
 * of {@link RESUME_RECORD_VERSION}, of the shape it writes. Undefined for an entry an older build wrote, a record of
 * another version, session, rules or reducer digest (the reducers' ids, versions, retention, module hashes and the
 * settings they read), and one that does not hold that shape: a build time that is no finite number, a state its
 * reducer does not take, a count that is not a whole number of zero or more, an id set whose filters do not hold the
 * bits their capacities give or do not count every entry (an empty set for entries among them), a copy that is no
 * entry. A record may hold no id set (one past its cap): the older entries are then loaded before an id is minted.
 */
export function readResumeRecord(
	compaction: CompactionEntry,
	sessionId?: string,
	expected?: { readonly rules?: string },
): ResumeRecord | undefined {
	const record: unknown = compaction.resume;
	if (!isRecord(record) || record.version !== RESUME_RECORD_VERSION) return undefined;
	if (typeof record.sessionId !== "string" || (sessionId !== undefined && record.sessionId !== sessionId)) {
		return undefined;
	}
	if (record.rules !== (expected?.rules ?? carryRulesDigest())) return undefined;
	if (!Number.isFinite(record.builtAt) || !validReducerSnapshot(record.reducers, true)) return undefined;
	const { entryCount, cutEntryId, ids, carried } = record;
	if (!isCount(entryCount)) return undefined;
	if (typeof cutEntryId !== "string" || cutEntryId === "") return undefined;
	if (ids !== undefined && !isIdSetOf(ids, entryCount)) return undefined;
	if (!Array.isArray(carried)) return undefined;
	for (const item of carried) {
		if (!isRecord(item) || !isRecord(item.entry) || typeof item.onPath !== "boolean") return undefined;
		if (typeof item.entry.id !== "string" || typeof item.entry.type !== "string") return undefined;
	}
	return record as unknown as ResumeRecord;
}

function isCount(value: unknown): value is number {
	return Number.isSafeInteger(value) && (value as number) >= 0;
}

/** Bits a record's id filters give each id they hold: a full filter reads about 0.8% of other ids as held. */
const ID_FILTER_BITS_PER_ID = 10;
/** Bit positions each id sets in a filter. */
const ID_FILTER_HASHES = 7;
/** Ids the first filter holds; each later filter holds twice as many as the one before. */
const ID_FILTER_FIRST_CAPACITY = 1024;

/** Whether `value` is an id set ({@link ResumeIdSet}) whose filters hold their bits and count `entryCount` ids. */
function isIdSetOf(value: unknown, entryCount: number): value is ResumeIdSet {
	if (!isRecord(value) || !Array.isArray(value.filters)) return false;
	const { hashes, bitsPerId, filters } = value;
	if (!Number.isSafeInteger(hashes) || (hashes as number) < 1 || (hashes as number) > 32) return false;
	if (!Number.isSafeInteger(bitsPerId) || (bitsPerId as number) < 1) return false;
	let counted = 0;
	for (const filter of filters) {
		if (!isRecord(filter) || !Number.isSafeInteger(filter.capacity) || typeof filter.bits !== "string") return false;
		const capacity = filter.capacity as number;
		const bits = capacity * (bitsPerId as number);
		if (capacity < 1 || bits % 8 !== 0 || !isCount(filter.count) || filter.count > capacity) return false;
		if (Buffer.from(filter.bits, "base64").length !== bits / 8) return false;
		counted += filter.count;
	}
	return counted === entryCount;
}

/*
 * The bit positions an id sets in a filter of `m` bits are `(h1 + j * h2) mod m`
 * for `j` from 0 to `hashes - 1`, `h1` and `h2` being the 32-bit MurmurHash3 of
 * the id's UTF-8 bytes with seeds 0 and 1; bit `b` is bit `b & 7` (the lowest
 * first) of byte `b >> 3`.
 */

/**
 * Adds ids to a copy of a record's id set ({@link ResumeIdSet}): the set's
 * full filters stay as they are, and its last filter takes ids until it holds
 * its capacity, when a filter twice its size starts.
 */
class IdSetWriter {
	readonly #filters: ResumeIdFilter[];
	#bits: Uint8Array | undefined;
	#capacity = 0;
	#count = 0;

	constructor(from?: ResumeIdSet) {
		this.#filters = from ? [...from.filters] : [];
		const last = this.#filters.at(-1);
		if (last && last.count < last.capacity) {
			this.#filters.pop();
			this.#bits = new Uint8Array(Buffer.from(last.bits, "base64"));
			this.#capacity = last.capacity;
			this.#count = last.count;
		}
	}

	add(id: string): void {
		if (!this.#bits || this.#count === this.#capacity) {
			this.#close();
			const last = this.#filters.at(-1);
			this.#capacity = last ? last.capacity * 2 : ID_FILTER_FIRST_CAPACITY;
			this.#bits = new Uint8Array((this.#capacity * ID_FILTER_BITS_PER_ID) / 8);
			this.#count = 0;
		}
		const bits = this.#bits;
		const bitCount = bits.length * 8;
		const h1 = Bun.hash.murmur32v3(id, 0);
		const h2 = Bun.hash.murmur32v3(id, 1);
		for (let j = 0; j < ID_FILTER_HASHES; j++) {
			const bit = (h1 + j * h2) % bitCount;
			bits[bit >> 3] = bits[bit >> 3]! | (1 << (bit & 7));
		}
		this.#count++;
	}

	/** The set: the full filters, then the one ids were last added to. */
	finish(): ResumeIdSet {
		this.#close();
		return { hashes: ID_FILTER_HASHES, bitsPerId: ID_FILTER_BITS_PER_ID, filters: [...this.#filters] };
	}

	/** Stores the filter ids were added to, and starts none. */
	#close(): void {
		if (!this.#bits) return;
		const bits = Buffer.from(this.#bits.buffer, this.#bits.byteOffset, this.#bits.byteLength).toString("base64");
		this.#filters.push({ capacity: this.#capacity, count: this.#count, bits });
		this.#bits = undefined;
	}
}

/**
 * Whether `id` may be among the ids `ids` holds: true for every id it holds,
 * and for a few others (about 0.8% for each full filter). The filters are
 * decoded once, here.
 */
export function readResumeIdSet(ids: ResumeIdSet): (id: string) => boolean {
	const filters = ids.filters.map(filter => Buffer.from(filter.bits, "base64"));
	return id => {
		const h1 = Bun.hash.murmur32v3(id, 0);
		const h2 = Bun.hash.murmur32v3(id, 1);
		return filters.some(bits => {
			const bitCount = bits.length * 8;
			for (let j = 0; j < ids.hashes; j++) {
				const bit = (h1 + j * h2) % bitCount;
				if ((bits[bit >> 3]! & (1 << (bit & 7))) === 0) return false;
			}
			return true;
		});
	};
}

/**
 * The cut of `compaction`, at `compactionIndex` on `path` (`path.length` for
 * one not appended yet): the first entry its context keeps
 * ({@link compactionKeptStart}), or the compaction itself where it keeps none
 * before it. Undefined where the file does not hold that entry.
 */
function cutOf(
	entries: readonly SessionEntry[],
	path: readonly SessionEntry[],
	compaction: CompactionEntry,
	compactionIndex: number,
): Cut | undefined {
	const pathIndex = compactionKeptStart(path, compaction, compactionIndex);
	const fileIndex = pathIndex < path.length ? entries.indexOf(path[pathIndex]!) : entries.length;
	return fileIndex === -1 ? undefined : { pathIndex, fileIndex };
}

/**
 * The newest compaction on `path` with a record this build reads, of the session and rules `expected` names, whose
 * cut lies at or before `fileCut` in the file and after whose cut no patch or prune changes an entry before it (its
 * states were folded from that entry as it was): its record and its cut. Its scope is every entry before its cut, and
 * the path's entries in that scope are those before its cut on the path, the same on this path as on its own.
 */
function previousRecord(
	entries: readonly SessionEntry[],
	path: readonly SessionEntry[],
	fileCut: number,
	expected: { readonly sessionId: string; readonly rules: string },
): { record: ResumeRecord; cut: Cut } | undefined {
	for (let index = path.length - 1; index >= 0; index--) {
		const entry = path[index]!;
		if (entry.type !== "compaction") continue;
		const record = readResumeRecord(entry, expected.sessionId, expected);
		if (!record) continue;
		const cut = cutOf(entries, path, entry, index);
		if (cut === undefined || cut.fileIndex > fileCut) continue;
		if (!changesBeforeCut(entries, cut.fileIndex)) return { record, cut };
	}
	return undefined;
}

/**
 * The parts of `record` that took it past its cap, `bytes` of JSON text: the largest kinds of copies, reducer states
 * and the id set whose leaving out would bring it within the cap, each with its bytes.
 */
function overflowedKinds(record: ResumeRecord, bytes: number): string[] {
	const byKind = new Map<string, number>();
	for (const carried of record.carried) {
		const kind = carryKindOf(carried.entry);
		byKind.set(kind, (byKind.get(kind) ?? 0) + jsonBytes(carried));
	}
	for (const [id, state] of Object.entries(record.reducers.states)) byKind.set(`reducer ${id}`, jsonBytes(state));
	if (record.ids) byKind.set("ids (the id set)", jsonBytes(record.ids));
	const kinds: string[] = [];
	let left = bytes;
	for (const [kind, kindBytes] of [...byKind].sort((a, b) => b[1] - a[1])) {
		if (left <= RESUME_RECORD_MAX_BYTES) break;
		kinds.push(`${kind} (${kindBytes} bytes)`);
		left -= kindBytes;
	}
	return kinds;
}

/**
 * `record` as a full rewrite writes it, which writes each patch into its target's line: each copy of an entry the
 * session holds (`held`) copied again from that entry (`copy`), with the patches made to it since. Undefined where a
 * patch or prune after the record's cut changes an entry before it (`changedBeforeCut`): its states were folded from
 * that entry as it was, and once the rewrite writes the change into the entry's line no reader can tell, so the
 * compaction is written without its record.
 */
export function refreshedResumeRecord(
	record: ResumeRecord,
	held: (id: string) => SessionEntry | undefined,
	copy: (entry: SessionEntry) => SessionEntry,
	changedBeforeCut: boolean,
): ResumeRecord | undefined {
	if (changedBeforeCut) return undefined;
	return {
		...record,
		carried: record.carried.map(item => {
			const entry = held(item.entry.id);
			return entry ? { ...item, entry: withoutRecord(copy(entry)) } : item;
		}),
	};
}

/**
 * Set `record` as `compaction.resume`, its copies (`carried`) held as
 * compressed JSON: a read of `carried` gives the list an earlier read parsed
 * while any reader still holds it, else parses a new one, and an assignment
 * holds the list it is given (a change made in place to a list read is not
 * held). The copies hold the bodies of entries before the cut, which a live
 * session keeps no string of (the cold entry store holds the rest of them);
 * the record's other fields are plain data.
 */
export function holdResumeRecord(compaction: CompactionEntry, record: ResumeRecord): void {
	const { carried, ...fields } = record;
	const held = fields as ResumeRecord;
	let bytes = Bun.deflateSync(Buffer.from(stringifyDeepJson(carried) ?? "[]", "utf8"));
	let parsed: WeakRef<ResumeCarriedEntry[]> | undefined;
	Object.defineProperty(held, "carried", {
		enumerable: true,
		configurable: true,
		get: () => {
			const read = parsed?.deref();
			if (read) return read;
			const list = JSON.parse(Buffer.from(Bun.inflateSync(bytes)).toString("utf8")) as ResumeCarriedEntry[];
			parsed = new WeakRef(list);
			return list;
		},
		set: (list: ResumeCarriedEntry[]) => {
			bytes = Bun.deflateSync(Buffer.from(stringifyDeepJson(list) ?? "[]", "utf8"));
			parsed = undefined;
		},
	});
	compaction.resume = held;
}
