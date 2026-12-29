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
import { logger, stringifyDeepJson } from "@oh-my-pi/pi-utils";
import { entryPatchesOf, isEntryPatchRecord } from "@oh-my-pi/pi-utils/entry-patches";
import { toolResultPruneTargets } from "./tool-result-prunes";
import { storedSessionLine, rememberStoredSessionLine, type StoredSessionLine } from "./session-entry-ranges";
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
import { SessionHistoryNotLoadedError } from "./session-history-error";
import { changesBeforeCut, decodeReducerState, foldSessionReducers } from "./session-reducers";
import { type ResumeRecordValidation, validatedResumeRecord } from "./resume-record-validation";

/** Bytes of JSON text past which a record is left out of its compaction entry: 256 KiB. */
export const RESUME_RECORD_MAX_BYTES = 256 * 1024;

/** The warning a record past its cap is left out with; log readers search for this text. */
const PAST_CAP_WARNING = "Compaction written without its resume record: the record passes its size cap";

/**
 * Most bytes a record grows by for each entry of the window its states keep (`core.memory-transcript`'s journal): a
 * window entry is a frame of its id, stored line range, body digest, role and flag, and never its body. Measured: about
 * 91 bytes each.
 */
export const RESUME_RECORD_WINDOW_ENTRY_BYTES = 128;

/**
 * Most bytes a record grows by, on average, for each entry before its cut, measured from 1,000 to 10,000 such entries:
 * the id set gives each id {@link ID_FILTER_BITS_PER_ID} bits in filters that each double the one before (2.67 bytes
 * an entry measured over that range), and `core.usage` stores each usage origin in at most `USAGE_ORIGIN_STORED_BYTES`
 * (session-usage.ts), about half the entries being replies or side calls. `core.turn-persistence`'s two fixed-size
 * filters grow as they fill, up to `TURN_PERSISTENCE_STORED_MAX_BYTES` (turn-persistence.ts): one fixed allowance for
 * the record, not a cost per entry. Hindsight `append` claims are not counted here: they have their own figure,
 * {@link RESUME_RECORD_APPEND_CLAIM_BYTES}.
 */
export const RESUME_RECORD_PRE_CUT_ENTRY_BYTES = 6;

/**
 * Most bytes a record grows by for each Hindsight `append` claim before its cut. A replace of an append document
 * sends the text of every claim of that document, so `core.memory-transcript` keeps every claim: its id, scope and
 * document in the state's claim list, and an item of its file order, stored line range and 64-hex effective-body
 * digest (`boundTranscriptItems`, hindsight/memory-transcript.ts). The digest is 32 bytes no compression removes, and
 * the state is stored as base64. A session in `append` mode therefore grows by this much for each append it makes, on
 * top of {@link RESUME_RECORD_PRE_CUT_ENTRY_BYTES} for each entry. Measured: about 82 bytes each, over the 643 appends
 * from 1,000 to 10,000 entries before the cut.
 */
export const RESUME_RECORD_APPEND_CLAIM_BYTES = 96;

/**
 * What a record reads whose stored form a change of the store mask can set apart from what the build's mask writes:
 * `entry`, an entry the record folds or a previous record's copy of an entry the session holds, read again from that
 * entry; `copy`, a previous record's copy of an entry the session does not hold, in its stored form already, which
 * `copy` never reads.
 */
export type MaskedRecordSource = "entry" | "copy";

/** What {@link buildResumeRecord} reads. */
export interface ResumeRecordSource {
	/** The id of the session the record is for, as its header names it. */
	readonly sessionId: string;
	/** The session's entries in file order; the compaction is not among them yet. */
	readonly entries: readonly SessionEntry[];
	/** False for a caller holding only a record's tail: a refused base requires loading complete history first. */
	readonly holdsEveryEntry?: boolean;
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
	/** Physical provenance from the writer/loader, never a size reconstructed from the logical entry. */
	readonly line?: (id: string) => StoredSessionLine | undefined;
	/** The compaction's time (Unix ms): the record's build time; an entry is carried only while it is in force then. */
	readonly now?: number;
	/**
	 * Whether the store mask changed since what the record reads of `entry` was stored, as `source` names it: a record
	 * folded from the lines as the build's mask writes them would then differ from what a full open of the stored lines
	 * reads, so the compaction is written without one. Asked before `copy` reads the entry; the caller logs and counts
	 * the change it finds. Without it, the store masks nothing that changes.
	 */
	readonly maskChanged?: (entry: SessionEntry, source: MaskedRecordSource) => boolean;
	/** Masking on/off and regex-rule identity of this build; never includes held literal values. */
	readonly storeMaskRules?: string;
	/** With masking on, report whether a base's stored rule identity differs; the caller logs omission or fallback. */
	readonly maskRulesChanged?: (stored: string) => boolean;
	/** Search a private decode of a base state for literals, including encoded copied text; never change the state. */
	readonly stateMaskChanged?: (id: string, state: unknown) => boolean;
	/** Whether the base compaction's journal provenance is unverified; runs with masking on or off. */
	readonly baseProvenanceInvalid?: (base: CompactionEntry) => boolean;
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
	/** The stored-line copy already made for this build's reducer fold. */
	copied?: SessionEntry;
	/** Its carry, where the build's {@link CarriedCount} asked for it already: the selection does not ask again. */
	carry?: EntryCarry;
}

/**
 * The record of `source.compaction`: every registered reducer's state after every entry before its cut, on every
 * branch, in file order, bounded as each reducer declares; the copies the extensions' carry rules keep of those
 * entries; the session's id, the carry rules' digest, the build time, the entry count, the cut's first entry and the
 * set of every id. Where the newest compaction on the path with a record this build reads, of the same session and
 * built under the same rules and reducers no later than this build's `now`, cuts no later in the file at the entry
 * its record names as its cut, and no patch or prune after its cut changes an entry before it, this record is built
 * on that one: its states fold the entries between the two cuts, and its copies and id set are carried on. A record
 * whose JSON text passes {@link RESUME_RECORD_MAX_BYTES} is written without its id set when that brings it within the
 * cap (and one built on such a record has none either), else not at all; either way a warning names what overflowed.
 * The build stops as soon as the copies the record carries whatever follows pass the cap ({@link CarriedCount}): such a
 * record cannot fit even without its id set, so the build copies no entry after them and folds none, and the warning
 * names the bytes and kinds counted before the stop (`countedBeforeStop`), a lower bound of the record's.
 * Where `maskChanged` finds a changed entry or carried copy, the record is left out. With masking on, a base whose rule
 * identity or decoded states fail the mask checks is refused: a partial caller omits the record, while a whole caller
 * rebuilds from `init()` under the entry checks. A clean base and all mask-off builds keep the usual composition.
 * A partial-history caller without a usable base gets {@link SessionHistoryNotLoadedError} and must load complete
 * history before retrying. Other errors leave the record out, with a warning naming the entry and kind `copy` could
 * not copy, or the rule whose function threw ({@link CarryRuleError}).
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
	const count = new CarriedCount();
	try {
		const record = buildRecord({ ...source, copy }, count);
		if (count.passed) {
			logger.warn(PAST_CAP_WARNING, {
				bytes: count.bytes,
				capBytes: RESUME_RECORD_MAX_BYTES,
				kinds: kindsPastCap(count.byKind, count.bytes),
				countedBeforeStop: true,
			});
			return undefined;
		}
		return record === undefined ? undefined : recordWithinCap(record);
	} catch (error) {
		if (error instanceof SessionHistoryNotLoadedError) throw error;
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

/**
 * Adjacent span entries the store-mask walk of {@link buildRecord} asks in a row before it turns to the other end of
 * the span. A run reads its cold records in order, so a store that keeps its one latest decompressed block
 * decompresses each block of a run once.
 */
export const MASK_WALK_RUN = 1024;

/** The record {@link buildResumeRecord} builds, whole, before its size cap and error policy: for measurement. */
export function buildResumeRecordCandidate(source: ResumeRecordSource): ResumeRecord | undefined {
	return buildRecord(source, undefined);
}

/**
 * The record of `source.compaction` ({@link buildResumeRecord}) before its size cap and error policy; undefined
 * where it is left out, and where `count` passes the cap, as soon as it does.
 */
function buildRecord(source: ResumeRecordSource, count: CarriedCount | undefined): ResumeRecord | undefined {
	const { entries, path, copy, sessionId } = source;
	const now = source.now ?? Date.now();
	const context = { sessionId, now };
	const cut = cutOf(entries, path, source.compaction, path.length);
	if (cut === undefined) return undefined;
	const rules = carryRulesDigest();
	let base = previousRecord(entries, path, cut.fileIndex, now, { sessionId, rules });
	if (!base && source.holdsEveryEntry === false) {
		throw new SessionHistoryNotLoadedError("build a resume record without a usable previous record");
	}
	const { maskChanged } = source;
	if (base && source.baseProvenanceInvalid?.(base.compaction)) {
		if (source.holdsEveryEntry === false) return undefined;
		base = undefined;
	}
	if (base) {
		let changed = source.maskRulesChanged?.(base.record.storeMaskRules) ?? false;
		if (!changed && source.stateMaskChanged) {
			for (const id of Object.keys(base.record.reducers.states)) {
				if (source.stateMaskChanged(id, decodeReducerState(base.record.reducers, id))) {
					changed = true;
					break;
				}
			}
		}
		if (changed) {
			if (source.holdsEveryEntry === false) return undefined;
			// A whole manager can rebuild under the entry-identity and write-epoch checks. Never reuse or mask a rejected base.
			base = undefined;
		}
	}
	// A previous record without an id set leaves the ids before its cut unknown: this one holds none either.
	const ids = base === undefined || base.record.ids !== undefined ? new IdSetWriter(base?.record.ids) : undefined;
	const from = base?.cut.fileIndex ?? 0;
	let afterCut: Set<string> | undefined;
	for (let index = from; index < cut.fileIndex; index++) {
		const entry = entries[index]!;
		if (entry.type !== "custom") continue;
		const targets =
			(isEntryPatchRecord(entry) ? entryPatchesOf(entry)?.map(patch => patch.entryId) : undefined) ??
			toolResultPruneTargets(entry);
		if (targets.length === 0) continue;
		const afterCutIds = (afterCut ??= new Set([
			source.compaction.id,
			...entries.slice(cut.fileIndex).map(candidate => candidate.id),
		]));
		if (targets.some(id => afterCutIds.has(id))) {
			logger.warn(
				"Compaction written without its resume record: a pre-cut mutation targets an entry at or after the cut",
				{
					entryId: entry.id,
					compactionId: source.compaction.id,
				},
			);
			return undefined;
		}
	}
	const onPath = new Set(path.slice(0, cut.pathIndex).map(entry => entry.id));

	// The candidates in file order: the previous record's copies, then every entry from its cut to this one. The count
	// asks their carry rules in this order, as the selection would.
	const candidates: Candidate[] = [];
	for (const carried of base?.record.carried ?? []) {
		const held = source.held?.(carried.entry.id);
		const candidate: Candidate = { entry: held ?? carried.entry, onPath: carried.onPath, stored: held === undefined };
		candidates.push(candidate);
		count?.ask(candidate, context);
	}
	const copyEntry = (entry: SessionEntry): SessionEntry => {
		const copied = copy(withoutRecord(entry));
		const line = source.line ? source.line(entry.id) : storedSessionLine(entry);
		if (line) rememberStoredSessionLine(copied, line);
		return copied;
	};
	const candidateAt = (index: number): Candidate => {
		const entry = entries[index]!;
		return { entry, onPath: onPath.has(entry.id), stored: false };
	};
	// Ask every entry of the span before copying those the record may leave out: a change leaves the record out, and
	// copies made before it would be thrown away. Ask from both ends, newest first, a run of adjacent entries at a
	// time: on a 450,000-entry session a change near either end then ends the walk in under 0.2 s, where one direction
	// took 8 s to reach a change at the other end, and each run reads its records in order, as a cold store's block
	// cache needs. The runs from the oldest end go up in file order, so the count takes their entries as they are
	// asked: a record past its cap ends the walk too, before it has read the whole span.
	const counted: Candidate[] = [];
	if (maskChanged) {
		for (let newer = cut.fileIndex, older = from; older < newer;) {
			const newerRunStart = Math.max(older, newer - MASK_WALK_RUN);
			for (let index = newer - 1; index >= newerRunStart; index--) {
				if (maskChanged(entries[index]!, "entry")) return undefined;
			}
			newer = newerRunStart;
			const olderRunEnd = Math.min(newer, older + MASK_WALK_RUN);
			for (let index = older; index < olderRunEnd; index++) {
				if (maskChanged(entries[index]!, "entry")) return undefined;
				if (!count) continue;
				const candidate = candidateAt(index);
				counted.push(candidate);
				if (!count.carries(candidate, context)) continue;
				candidate.copied = copyEntry(candidate.entry);
				if (count.add(candidate, candidate.copied)) return undefined;
			}
			older = olderRunEnd;
		}
	}
	const folded: SessionEntry[] = [];
	for (let index = from; index < cut.fileIndex; index++) {
		const asked = counted[index - from];
		const candidate = asked ?? candidateAt(index);
		ids?.add(candidate.entry.id);
		const copied = (candidate.copied ??= copyEntry(candidate.entry));
		candidates.push(candidate);
		folded.push(copied);
		if (!asked && count?.carries(candidate, context) && count.add(candidate, copied)) return undefined;
	}
	count?.rethrow();
	const selected = selectCarried(candidates, context);
	// A previous record's copy the record carries on is read as its source is: again from the entry the session holds,
	// else in its stored form. The entries of this build's span were asked above.
	for (const candidate of selected) {
		if (candidate.copied === undefined && maskChanged?.(candidate.entry, candidate.stored ? "copy" : "entry")) {
			return undefined;
		}
	}
	const carried = selected.map(candidate => {
		const kept: ResumeCarriedEntry = {
			entry: withoutRecord(candidate.stored ? candidate.entry : (candidate.copied ?? copy(candidate.entry))),
			onPath: candidate.onPath,
		};
		return kept;
	});
	const idSet = ids?.finish();
	return {
		version: RESUME_RECORD_VERSION,
		sessionId,
		rules,
		storeMaskRules: source.storeMaskRules ?? "off",
		builtAt: now,
		reducers: foldSessionReducers(folded, onPath, now, base?.record.reducers),
		entryCount: (base?.record.entryCount ?? 0) + (cut.fileIndex - from),
		cutEntryId: cut.fileIndex < entries.length ? entries[cut.fileIndex]!.id : source.compaction.id,
		...(idSet && { ids: idSet }),
		carried,
	};
}

export function recordWithinCap(record: ResumeRecord): ResumeRecord | undefined {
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
	logger.warn(PAST_CAP_WARNING, {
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
 * (one that a newer entry of its key ended is not carried); a `*-on-path` rule only on the path. If a selected entry
 * names several keys, keep the newest entry of each of those keys too, even when it ended: without that boundary a
 * later fold could revive the selected
 * entry for an ended key. Follow the same rule for those boundaries' keys. Copies stay in file order, and a build on
 * them selects the same entries as a build from complete history.
 */
function selectCarried(candidates: readonly Candidate[], context: { sessionId: string; now: number }): Candidate[] {
	const kept = new Set<Candidate>();
	const newest = new Map<string, { candidate: Candidate; carry: EntryCarry }>();
	for (const candidate of candidates) {
		const carry = candidate.carry ?? carryOf(candidate.entry, { ...context, onPath: candidate.onPath });
		if (carry.rule === "none") continue;
		if (!candidate.onPath && (carry.rule === "newest-on-path" || carry.rule === "all-on-path")) continue;
		if (carry.rule === "all" || carry.rule === "all-on-path") {
			if (inForce(carry, context.now)) kept.add(candidate);
			continue;
		}
		const current = { candidate, carry };
		for (const key of carry.keys ?? [carry.key]) newest.set(`${carry.kind}\0${key}`, current);
	}
	const pending: { candidate: Candidate; carry: EntryCarry }[] = [];
	for (const current of newest.values()) if (inForce(current.carry, context.now)) pending.push(current);
	for (let index = 0; index < pending.length; index++) {
		const { candidate, carry } = pending[index]!;
		if (kept.has(candidate)) continue;
		kept.add(candidate);
		for (const key of carry.keys ?? [carry.key]) {
			const boundary = newest.get(`${carry.kind}\0${key}`)!;
			if (!kept.has(boundary.candidate)) pending.push(boundary);
		}
	}
	return candidates.filter(candidate => kept.has(candidate));
}

/**
 * The copies of a build's span that its record carries whatever entries follow them, counted as the build copies
 * them: each entry whose kind's rule carries every one of it (`all`, or `all-on-path` on the path) while in force,
 * which {@link selectCarried} keeps whichever other candidates it meets. The record's JSON text holds each such copy's
 * text whole, so their bytes are a lower bound of the record's without its id set, and once they pass
 * {@link RESUME_RECORD_MAX_BYTES} the record cannot fit. A previous record's copies, and the newest of a key that a
 * later entry may yet replace, are left out of the count, which keeps it a lower bound.
 *
 * The count asks each candidate's carry rule once, in the selection's order, and the selection reuses the carry. Once
 * a rule throws, the count asks no later candidate's rule and counts no more copies, and the build throws that error
 * after its last copy ({@link rethrow}), where the selection would have thrown it: a copy that fails or an entry whose
 * mask changed after it still comes first, and the record is left out with the warning naming the rule.
 */
class CarriedCount {
	/** Bytes of JSON text of the copies counted. */
	bytes = 0;
	/** Those bytes by the copies' kinds ({@link EntryCarry.kind}). */
	readonly byKind = new Map<string, number>();
	/** What the first carry rule that threw threw. */
	#thrown: { readonly error: unknown } | undefined;

	/** Whether the copies counted pass the cap: the record cannot fit. */
	get passed(): boolean {
		return this.bytes > RESUME_RECORD_MAX_BYTES;
	}

	/** `candidate`'s carry, asked once and kept on it for the selection; undefined once a carry rule has thrown. */
	ask(candidate: Candidate, context: { sessionId: string; now: number }): EntryCarry | undefined {
		if (this.#thrown) return undefined;
		try {
			candidate.carry = carryOf(candidate.entry, { ...context, onPath: candidate.onPath });
		} catch (error) {
			this.#thrown = { error };
			return undefined;
		}
		return candidate.carry;
	}

	/** Whether the record carries `candidate`, an entry of the span, whatever follows it: its carry rule is asked here. */
	carries(candidate: Candidate, context: { sessionId: string; now: number }): boolean {
		const carry = this.ask(candidate, context);
		if (!carry) return false;
		const everyOne = carry.rule === "all" || (carry.rule === "all-on-path" && candidate.onPath);
		return everyOne && inForce(carry, context.now);
	}

	/** Counts `copied`, the copy of a `candidate` the record {@link carries}; true once the count passes the cap. */
	add(candidate: Candidate, copied: SessionEntry): boolean {
		const kind = candidate.carry!.kind;
		const bytes = jsonBytes({ entry: withoutRecord(copied), onPath: candidate.onPath });
		this.bytes += bytes;
		this.byKind.set(kind, (this.byKind.get(kind) ?? 0) + bytes);
		return this.passed;
	}

	/** Throws what a carry rule threw when the count asked it, if one did. */
	rethrow(): void {
		if (this.#thrown) throw this.#thrown.error;
	}
}

/**
 * The record `compaction` holds when this build can read it, of session `sessionId` where given, built under the
 * carry rules extensions declare now (by default; `expected` gives others) and under the reducers registered now: one
 * of {@link RESUME_RECORD_VERSION}, of the shape it writes. Undefined for an entry an older build wrote, a record of
 * another version, session, rules or reducer digest (the reducers' ids, owners, versions, scopes, retention, module
 * hashes and the settings they read: a change to any reducer's identity refuses the whole record), and one that does
 * not hold that shape: a build time that is no finite number, a state its reducer does not take, a count that is not
 * a whole number of zero or more, an id set whose filters do not hold the bits their capacities give or do not count
 * every entry (an empty set for entries among them), a copy that is no entry. A record may hold no id set (one past
 * its cap): the older entries are then loaded before an id is minted.
 * `expected.deferDeclarations` admits only the wire shape before extension binding; it never authorizes state reads.
 */
export function readResumeRecord(
	compaction: CompactionEntry,
	sessionId?: string,
	expected?: ResumeRecordValidation,
): ResumeRecord | undefined {
	return validatedResumeRecord(compaction.resume, sessionId, expected);
}

/** Bits a record's id filters give each id they hold: a full filter reads about 0.8% of other ids as held. */
const ID_FILTER_BITS_PER_ID = 10;
/** Bit positions each id sets in a filter. */
const ID_FILTER_HASHES = 7;
/** Ids the first filter holds; each later filter holds twice as many as the one before. */
const ID_FILTER_FIRST_CAPACITY = 1024;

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
 * The newest compaction on `path` with a record this build reads, of the session and rules `expected` names, built
 * no later than `now`, whose cut lies at or before `fileCut` in the file, whose record names as its cut entry the
 * entry `entries` holds at that cut, and after whose cut no patch or prune changes an entry before it (its states
 * were folded from that entry as it was): its record and its cut. Its scope is every entry before its cut, and the
 * path's entries in that scope are those before its cut on the path, the same on this path as on its own.
 */
function previousRecord(
	entries: readonly SessionEntry[],
	path: readonly SessionEntry[],
	fileCut: number,
	now: number,
	expected: { readonly sessionId: string; readonly rules: string },
): { compaction: CompactionEntry; record: ResumeRecord; cut: Cut } | undefined {
	for (let index = path.length - 1; index >= 0; index--) {
		const entry = path[index]!;
		if (entry.type !== "compaction") continue;
		const record = readResumeRecord(entry, expected.sessionId, expected);
		if (!record || !(now >= record.builtAt)) continue;
		const cut = cutOf(entries, path, entry, index);
		if (cut === undefined || cut.fileIndex > fileCut) continue;
		if (entries[cut.fileIndex]?.id !== record.cutEntryId) continue;
		if (!changesBeforeCut(entries, cut.fileIndex)) return { compaction: entry, record, cut };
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
	return kindsPastCap(byKind, bytes);
}

/** The largest of the kinds `byKind` holds whose leaving out would bring `bytes` within the cap, each with its bytes. */
function kindsPastCap(byKind: ReadonlyMap<string, number>, bytes: number): string[] {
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
