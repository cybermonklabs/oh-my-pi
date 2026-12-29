/**
 * The resume record a compaction entry carries ({@link ResumeRecord}, `CompactionEntry.resume`): what the entries
 * before the compaction's cut give a resume, so that a resume can read the session header and the entries from the
 * cut on alone. {@link buildResumeRecord} builds it for `SessionManager.appendCompaction`; on a manager that holds every
 * entry, `SessionManager.appendCompactionBuilt` runs the same build as steps ({@link buildResumeRecordSteps}) a slice of
 * the event loop at a time. Each reader that runs at open is a session reducer (`session-reducers.ts`), and
 * the record stores each registered reducer's state at the cut, bounded as the reducer declares; a resume starts each
 * reducer from that state and folds the entries from the cut on. For the kinds of entries extensions write, the record
 * also copies the entries their carry rules keep (`carryOf` in cold-entry-policy.ts): the newest of a kind or of a key,
 * or every one, on the path or on any branch, while in force.
 */
import { compactionKeptStart } from "@oh-my-pi/pi-agent-core/compaction";
import { cloneJsonTree, isRecord, logger, stringifyDeepJson } from "@oh-my-pi/pi-utils";
import { runToCompletion } from "@oh-my-pi/pi-utils/event-loop-slice";
import { entryPatchesOf, isEntryPatchRecord } from "@oh-my-pi/pi-utils/entry-patches";
import { toolResultPruneTargets } from "./tool-result-prunes";
import { storedSessionLine, rememberStoredSessionLine, type StoredSessionLine } from "./session-entry-ranges";
import {
	CarryRuleError,
	carryKindOf,
	carryKindRuleOf,
	carryOf,
	carryRulesDigest,
	coreCarryDigest,
	type EntryCarry,
} from "./cold-entry-policy";
import "./core-reducers";
import { BLOCK_ZSTD_LEVEL } from "./block-zstd-level";
import {
	type CompactionEntry,
	RESUME_ID_SET_BYTES,
	RESUME_RECORD_VERSION,
	type ResumeCarriedEntry,
	type ResumeIdSet,
	type ResumeLeftOut,
	type ResumeRecord,
	type SessionEntry,
} from "./session-entries";
import { SessionHistoryNotLoadedError } from "./session-history-error";
import {
	changesBeforeCut,
	decodeReducerState,
	foldSessionReducerSteps,
	type SessionReducerSnapshot,
	SessionReducerStateInexact,
	SessionReducerStatesPastBudget,
	reducerSnapshotRefusal,
	sessionReducersDigest,
} from "./session-reducers";
import { decodeResumeIdSetBits, type ResumeRecordValidation, validatedResumeRecord } from "./resume-record-validation";

/** Bytes of JSON text past which a record is left out of its compaction entry: 256 KiB. */
export const RESUME_RECORD_MAX_BYTES = 256 * 1024;

/**
 * Most bytes two records' `core.memory-transcript` states differ by when they keep the same scopes, documents, settings
 * and number of stored positions, whatever their windows and their entries before the cut hold: the state keeps no
 * frame of a window's entries, only the records each scope needs, the stored positions of the entries its windows
 * start at, and counts, so only compression and the counts' digits move its size.
 */
export const RESUME_RECORD_MEMORY_TRANSCRIPT_SPREAD_BYTES = 128;

/**
 * Most bytes one stored position adds to a record's `core.memory-transcript` state: an entry a window starts at (a
 * kept user turn, the first message) by its id, file order and stored line. The state keeps at most as many user turns
 * as the configured windows count back to, so a session holding fewer keeps fewer positions, and its state is smaller
 * by up to this for each.
 */
export const RESUME_RECORD_MEMORY_TRANSCRIPT_POSITION_BYTES = 48;

/**
 * Most bytes a record grows by, on average, for each entry before its cut, measured from 1,000 to 10,000 such entries:
 * `core.usage` stores each usage origin it keeps in at most `USAGE_ORIGIN_STORED_BYTES` (session-usage.ts), about half
 * the entries being replies or side calls, and keeps at most the newest two buckets of `USAGE_ORIGIN_BUCKET` origins.
 * The id set is one filter of fixed size whose compressed text grows as it fills, up to
 * {@link RESUME_ID_SET_STORED_MAX_BYTES}, and `core.turn-persistence`'s two fixed-size filters grow so too, up to
 * `TURN_PERSISTENCE_STORED_MAX_BYTES` (turn-persistence.ts): fixed allowances for the record, not costs per entry.
 * The memory transcript's state does not grow with them ({@link RESUME_RECORD_MEMORY_TRANSCRIPT_SPREAD_BYTES}).
 */
export const RESUME_RECORD_PRE_CUT_ENTRY_BYTES = 6;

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
	/**
	 * Told what the compaction records ({@link CompactionEntry.resumeLeftOut}) where {@link buildResumeRecord} leaves
	 * its record out for its size, or builds none because the newest compaction before it on the path did so.
	 */
	readonly leftOut?: (leftOut: ResumeLeftOut) => void;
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
	readonly copied?: SessionEntry;
	readonly fromBase?: boolean;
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
 * cap, else not at all; either way a warning names what overflowed. A record built on one without its id set adds the
 * ids before that one's cut where the caller holds every entry, and holds none where the caller holds only the entries
 * from a cut on.
 * Once the record cannot be written (its copies pass the cap without the id set, or `maskChanged` finds a changed
 * entry or copy, which the build asks until the first one), the build copies and folds nothing more: it reads the rest
 * of the span only to measure each copy an `all` rule keeps in force, as `copy` makes it, and drops it. It also stops
 * once the copies with the states it folds pass the cap. A record left out for its size is recorded in its compaction with
 * what passed the cap ({@link ResumeLeftOut}, through `source.leftOut`), and a later compaction on the path of the same
 * session copies that mark instead of building while the mark holds ({@link heldMark}): only where the record it would
 * build from every entry, with no mark, cannot fit, but for the growth a mark of the selection or the states waits for.
 * Until then the session's records stay left out, and a resume reads the whole session.
 * Where `maskChanged` finds a changed entry or carried copy, the record is left out. With masking on, a base whose rule
 * identity or decoded states fail the mask checks is refused: a partial caller omits the record, while a whole caller
 * rebuilds from `init()` under the entry checks. A clean base and all mask-off builds keep the usual composition.
 * A partial-history caller without a usable base gets {@link SessionHistoryNotLoadedError} and must load complete
 * history before retrying. Other errors leave the record out, with a warning naming the entry and kind `copy` could
 * not copy, or the rule whose function threw ({@link CarryRuleError}).
 */
export function buildResumeRecord(source: ResumeRecordSource): ResumeRecord | undefined {
	return runToCompletion(buildResumeRecordSteps(source));
}

/**
 * {@link buildResumeRecord} as steps for `event-loop-slice`: each `yield` ends one unit of work, at most one entry's
 * copy, one reducer's step on one entry, or one candidate's carry rule. The steps read `source` as it is when each
 * runs, so a caller that runs them across turns of the event loop hands in entries and a path that do not change.
 */
export function* buildResumeRecordSteps(
	source: ResumeRecordSource,
): Generator<void, ResumeRecord | undefined, undefined> {
	const rules = carryRulesDigest();
	const reducers = sessionReducersDigest();
	const host = hostDigest(source.storeMaskRules ?? "off");
	const now = source.now ?? Date.now();
	const earlier = leftOutBefore(source.path, source.sessionId, rules);
	const held = earlier && (yield* heldMarkSteps(earlier, source, { rules, reducers, host, now }));
	if (held) {
		logger.warn("Compaction written without its resume record: an earlier compaction's record passed its size cap", {
			compactionId: source.compaction.id,
			leftOutAt: held.compactionId,
			capBytes: RESUME_RECORD_MAX_BYTES,
		});
		source.leftOut?.(held);
		return undefined;
	}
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
		const record = yield* resumeRecordCandidateSteps({ ...source, copy, now }, RESUME_RECORD_MAX_BYTES);
		if (record === undefined) return undefined;
		const capped = cappedResumeRecord(record, {
			sessionId: source.sessionId,
			compactionId: source.compaction.id,
			storeMaskRules: source.storeMaskRules ?? "off",
			now,
		});
		if (capped.leftOut) source.leftOut?.(capped.leftOut);
		return capped.record;
	} catch (error) {
		if (error instanceof SessionHistoryNotLoadedError) throw error;
		const message = "Compaction written without its resume record";
		if (error instanceof RecordPastCap) {
			logger.warn(`${message}: the record passes its size cap`, {
				bytes: error.bytes,
				capBytes: RESUME_RECORD_MAX_BYTES,
				kinds: largestKinds(error.byKind),
			});
			const marked = { sessionId: source.sessionId, compactionId: source.compaction.id, rules, reducers, host };
			source.leftOut?.(sizeMark(marked, error.passed, error.retryAt, error.readBytes));
		} else if (uncopied) {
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

/** What a {@link ResumeLeftOut} names besides what passed the cap: whose record it was, and what it was built under. */
type MarkFields = Pick<ResumeLeftOut, "sessionId" | "compactionId" | "rules" | "reducers" | "host">;

/** The mark of a record left out for its size, where `cause` passed the cap ({@link ResumeLeftOut}). */
function sizeMark(
	fields: MarkFields,
	cause: ResumeLeftOut["cause"],
	retryAt: number | undefined,
	readBytes: number | undefined,
): ResumeLeftOut {
	return {
		reason: "size",
		sessionId: fields.sessionId,
		rules: fields.rules,
		reducers: fields.reducers,
		host: fields.host,
		cause,
		compactionId: fields.compactionId,
		...(retryAt !== undefined && { retryAt }),
		...(cause !== "copies" && { readBytes: readBytes ?? 0, grownBytes: 0, shrinkSeen: false }),
	};
}

/** Where {@link cappedResumeRecord} caps a record: the compaction that holds it. */
export interface CappedRecordContext {
	/** The id of the session the record is for, as its header names it. */
	readonly sessionId: string;
	/** The compaction whose record it is. */
	readonly compactionId: string;
	/** Masking on/off and regex-rule identity of the store the compaction is written to ({@link hostDigest}). */
	readonly storeMaskRules: string;
	/** The time (Unix ms) the soonest fit is counted from ({@link ResumeLeftOut.retryAt}). */
	readonly now: number;
}

/**
 * What a compaction holds of `record`: the record within {@link RESUME_RECORD_MAX_BYTES} ({@link recordWithinCap});
 * or, where it cannot fit even without its id set, the mark of a record left out for its states
 * ({@link CompactionEntry.resumeLeftOut}), under the carry rules, the reducers and the host digest of
 * `context.storeMaskRules`, with the soonest time its copies can fit by and the bytes of the span its build read where
 * the build reported them. A carry rule whose function throws while that time is found throws a {@link CarryRuleError}.
 */
export function cappedResumeRecord(
	record: ResumeRecord,
	context: CappedRecordContext,
): { record: ResumeRecord; leftOut?: undefined } | { record?: undefined; leftOut: ResumeLeftOut } {
	const within = recordWithinCap(record);
	if (within) return { record: within };
	const fields: MarkFields = {
		sessionId: context.sessionId,
		compactionId: context.compactionId,
		rules: carryRulesDigest(),
		reducers: sessionReducersDigest(),
		host: hostDigest(context.storeMaskRules),
	};
	const retryAt = recordFitAt(record, context.sessionId, context.now);
	return { leftOut: sizeMark(fields, "states", retryAt, spanReadBytes.get(record)?.()) };
}

/**
 * Where a build stopped because the record passes {@link RESUME_RECORD_MAX_BYTES} without its id set: `bytes` counted
 * so far, which the whole record's JSON text passes too, those bytes by kind (a kind of copies, or `reducer <id>`), the
 * soonest time after the build that the record can fit as its copies go out of force ({@link ResumeLeftOut.retryAt}),
 * what passed the cap, and, for the selection or the states, the bytes of the span the build read.
 */
class RecordPastCap extends Error {
	constructor(
		readonly bytes: number,
		readonly byKind: ReadonlyMap<string, number>,
		readonly retryAt: number | undefined,
		readonly passed: ResumeLeftOut["cause"],
		readonly readBytes?: number,
	) {
		super("the resume record passes its size cap");
	}
}

/** For each record the candidate build returns, the bytes of the span it read ({@link ResumeLeftOut.readBytes}). */
const spanReadBytes = new WeakMap<ResumeRecord, () => number>();

/**
 * The soonest of `times` at which `bytesAt` falls to `cap`; undefined where none does. `bytesAt` never grows with
 * time: the copies a record carries only go out of force.
 */
function soonestFit(times: readonly number[], bytesAt: (at: number) => number, cap: number): number | undefined {
	const sorted = [...new Set(times)].sort((a, b) => a - b);
	let low = 0;
	let high = sorted.length;
	while (low < high) {
		const middle = (low + high) >>> 1;
		if (bytesAt(sorted[middle]!) <= cap) high = middle;
		else low = middle + 1;
	}
	return sorted[low];
}

/** A copy an `all` rule carries while it is in force: its bytes and the time it goes out of force, if it does. */
interface AllCopy {
	readonly until: number | undefined;
	readonly bytes: number;
}

/** The soonest `until` after `now` at which the `all` copies still in force then fall to `cap`. */
function allCopiesFitAt(copies: readonly AllCopy[], now: number, cap: number): number | undefined {
	const times = copies.flatMap(({ until }) => (until !== undefined && until > now ? [until] : []));
	const bytesAt = (at: number) =>
		copies.reduce((sum, copy) => (copy.until === undefined || copy.until > at ? sum + copy.bytes : sum), 0);
	return soonestFit(times, bytesAt, cap);
}

/**
 * The soonest `until` after `now` of `carried` at which the copies the selection still carries then
 * ({@link selectCarried}), each of its `bytes`, fall to `cap` with `fixedBytes`, which time does not change. A boundary
 * carried after its own expiry sets no time: it leaves with the copies that keep it. Undefined where no copy going out
 * of force brings them within the cap.
 */
function carriedFitAt(
	carried: readonly ResumeCarriedEntry[],
	bytes: readonly number[],
	fixedBytes: number,
	context: { sessionId: string; now: number },
	cap: number,
): number | undefined {
	const candidates: Candidate[] = carried.map(item => ({ entry: item.entry, onPath: item.onPath, stored: true }));
	const bytesOf = new Map(candidates.map((candidate, index) => [candidate, bytes[index]!]));
	const times: number[] = [];
	for (const candidate of candidates) {
		const { until } = carryOf(candidate.entry, { ...context, onPath: candidate.onPath });
		if (until !== undefined && until > context.now) times.push(until);
	}
	const bytesAt = (at: number) => {
		let total = fixedBytes;
		for (const candidate of selectCarried(candidates, { sessionId: context.sessionId, now: at })) {
			total += bytesOf.get(candidate)!;
		}
		return total;
	};
	return soonestFit(times, bytesAt, cap);
}

/** {@link carriedFitAt} for a whole record that passes its cap without its id set: all of it but its copies stays. */
function recordFitAt(record: ResumeRecord, sessionId: string, now: number): number | undefined {
	const { ids: _ids, ...withoutIds } = record;
	const frame = jsonBytes({ ...withoutIds, carried: [] });
	const bytes = record.carried.map(item => jsonBytes(item));
	return carriedFitAt(record.carried, bytes, frame, { sessionId, now }, RESUME_RECORD_MAX_BYTES);
}

/** The kinds of `byKind`, largest first, each with its bytes, as a warning names them. */
function largestKinds(byKind: ReadonlyMap<string, number>): string[] {
	return [...byKind].sort((a, b) => b[1] - a[1]).map(([kind, bytes]) => `${kind} (${bytes} bytes)`);
}

/** A mark {@link leftOutBefore} found, and the place on the path of the compaction that holds it. */
interface MarkOnPath {
	readonly mark: ResumeLeftOut;
	readonly pathIndex: number;
}

/**
 * The mark of the newest compaction on `path` that holds a record this build reads (of session `sessionId`, under
 * carry rules `rules`) or a well-formed {@link ResumeLeftOut} of session `sessionId`, where it holds the mark, with
 * that compaction's place on the path; undefined where it holds a record, or where no compaction holds either. A mark
 * of another session (a fork or a copy of its entries) and a malformed one, as a line edited by hand can hold, are
 * passed over.
 */
function leftOutBefore(path: readonly SessionEntry[], sessionId: string, rules: string): MarkOnPath | undefined {
	for (let index = path.length - 1; index >= 0; index--) {
		const entry = path[index]!;
		if (entry.type !== "compaction") continue;
		if (readResumeRecord(entry, sessionId, { rules })) return undefined;
		const mark = wellFormedMark(entry.resumeLeftOut, sessionId);
		if (mark) return { mark, pathIndex: index };
	}
	return undefined;
}

/** `value` as a {@link ResumeLeftOut} of session `sessionId`, where it holds that shape; undefined where not. */
function wellFormedMark(value: unknown, sessionId: string): ResumeLeftOut | undefined {
	if (
		!isRecord(value) ||
		value.reason !== "size" ||
		value.sessionId !== sessionId ||
		typeof value.rules !== "string" ||
		typeof value.reducers !== "string" ||
		typeof value.host !== "string" ||
		typeof value.compactionId !== "string" ||
		(value.retryAt !== undefined && !Number.isFinite(value.retryAt))
	) {
		return undefined;
	}
	const mark = {
		reason: "size",
		sessionId,
		rules: value.rules,
		reducers: value.reducers,
		host: value.host,
		compactionId: value.compactionId,
		...(typeof value.retryAt === "number" && { retryAt: value.retryAt }),
	} as const;
	if (value.cause === "copies") return { ...mark, cause: "copies" };
	const { cause, readBytes, grownBytes, shrinkSeen } = value;
	const byteCount = (bytes: unknown): bytes is number => Number.isSafeInteger(bytes) && (bytes as number) >= 0;
	if (
		(cause !== "selection" && cause !== "states") ||
		!byteCount(readBytes) ||
		!byteCount(grownBytes) ||
		typeof shrinkSeen !== "boolean"
	) {
		return undefined;
	}
	return { ...mark, cause, readBytes, grownBytes, shrinkSeen };
}

/**
 * The mark a compaction copies instead of building its record, from `earlier`, the newest mark on its path; undefined
 * where the mark no longer holds and the compaction builds. A mark holds only while the digests it was built under
 * match (`expected`), its {@link ResumeLeftOut.retryAt} has not come, the compaction's cut is not before the cut of the
 * compaction that holds it, and no entry since that compaction can make the record smaller ({@link canShrink}). For a
 * mark of the selection or the states such an entry lifts it only once the session has grown since the mark by the
 * bytes its build read, so that each build past the cap reads at least twice what the one before read: the copy this
 * returns adds the entries since that compaction to the mark's growth.
 */
function* heldMarkSteps(
	earlier: MarkOnPath,
	source: ResumeRecordSource,
	expected: { rules: string; reducers: string; host: string; now: number },
): Generator<void, ResumeLeftOut | undefined, undefined> {
	const { mark, pathIndex } = earlier;
	if (mark.rules !== expected.rules || mark.reducers !== expected.reducers || mark.host !== expected.host) {
		return undefined;
	}
	if (mark.retryAt !== undefined && expected.now >= mark.retryAt) return undefined;
	const { entries, path, sessionId } = source;
	const holder = path[pathIndex] as CompactionEntry;
	const holderCut = cutOf(entries, path, holder, pathIndex);
	const cut = cutOf(entries, path, source.compaction, path.length);
	if (!holderCut || !cut || cut.fileIndex < holderCut.fileIndex) return undefined;
	let holderIndex = entries.length - 1;
	while (holderIndex >= 0 && entries[holderIndex]!.id !== holder.id) holderIndex--;
	if (holderIndex < 0) return undefined;
	let byId: Map<string, SessionEntry> | undefined;
	const held = (id: string) =>
		source.held?.(id) ?? (byId ??= new Map(entries.map(entry => [entry.id, entry]))).get(id);
	let grown = 0;
	let shrinks = false;
	try {
		for (let index = holderIndex + 1; index < entries.length; index++) {
			const entry = entries[index]!;
			if (canShrink(entry, mark.cause, { sessionId, now: expected.now }, held)) {
				if (mark.cause === "copies") return undefined;
				shrinks = true;
			}
			if (mark.cause !== "copies") grown += storedBytes(entry, source);
			yield;
		}
	} catch (error) {
		// The build reports the extension rule that threw.
		if (error instanceof CarryRuleError) return undefined;
		throw error;
	}
	if (mark.cause === "copies") return mark;
	const grownBytes = mark.grownBytes! + grown;
	const shrinkSeen = mark.shrinkSeen === true || shrinks;
	if (shrinkSeen && grownBytes >= mark.readBytes!) return undefined;
	return { ...mark, grownBytes, shrinkSeen };
}

/**
 * Whether `entry`, written after a mark of `cause`, can make the record smaller than the build that marked it found
 * it: for the states, any entry, which a reducer folds; else a patch or prune record that changes an entry of a kind
 * the cause counts (an entry the session does not hold counts), and for the selection also an entry of a newest rule,
 * which can replace a carried copy. The cause counts the kinds an `all` rule carries, and the selection also the
 * kinds of newest rules. A changed entry is judged by its kind, not by what its rule's `accepts`, keys or expiry say
 * of it now: the change can have taken out of the record a copy that the marking build counted.
 */
function canShrink(
	entry: SessionEntry,
	cause: ResumeLeftOut["cause"],
	context: { sessionId: string; now: number },
	held: (id: string) => SessionEntry | undefined,
): boolean {
	if (cause === "states") return true;
	const counted = (target: SessionEntry) => {
		const rule = carryKindRuleOf(target);
		return rule === "all" || rule === "all-on-path" || (cause === "selection" && rule !== "none");
	};
	const targets = mutatedIds(entry);
	if (targets.length > 0) {
		return targets.some(id => {
			const target = held(id);
			return target === undefined || counted(target);
		});
	}
	if (cause === "copies") return false;
	const { rule } = carryOf(entry, { ...context, onPath: true });
	return rule === "newest" || rule === "newest-on-path";
}

/** The ids of the entries a patch or prune record changes in place; none for any other entry. */
function mutatedIds(entry: SessionEntry): readonly string[] {
	if (entry.type !== "custom") return [];
	return (
		(isEntryPatchRecord(entry) ? entryPatchesOf(entry)?.map(patch => patch.entryId) : undefined) ??
		toolResultPruneTargets(entry)
	);
}

/**
 * The bytes of `entry`'s stored line, or of its JSON text where it has none: what reading it costs, which a mark's
 * growth counts. A stored line keeps its length across a patch, so it is no measure of what a record copies.
 */
function storedBytes(entry: SessionEntry, source: ResumeRecordSource): number {
	const line = source.line ? source.line(entry.id) : storedSessionLine(entry);
	return line?.bytes ?? jsonBytes(withoutRecord(entry));
}

/**
 * The digest of what decides a record's size besides the extensions' rules and the reducers: the host's own carry
 * list, the cap, the record's format version and the store's mask rules ({@link ResumeLeftOut.host}).
 */
function hostDigest(maskRules: string): string {
	return Bun.hash(
		JSON.stringify([coreCarryDigest(), RESUME_RECORD_MAX_BYTES, RESUME_RECORD_VERSION, maskRules]),
	).toString(16);
}

/**
 * The record {@link buildResumeRecord} builds, before its size cap and error policy: for measurement. With `maxBytes`,
 * it throws {@link RecordPastCap} once the copies the record carries, and then those with its states, pass it. Where a
 * reducer refuses its state folded on from the previous record as not exact ({@link SessionReducerStateInexact}), it
 * builds the record from every entry (`fromEveryEntry`).
 */
export function buildResumeRecordCandidate(
	source: ResumeRecordSource,
	maxBytes?: number,
	fromEveryEntry = false,
): ResumeRecord | undefined {
	return runToCompletion(resumeRecordCandidateSteps(source, maxBytes, fromEveryEntry));
}

/** {@link buildResumeRecordCandidate} as steps for `event-loop-slice` ({@link buildResumeRecordSteps}). */
function* resumeRecordCandidateSteps(
	source: ResumeRecordSource,
	maxBytes?: number,
	fromEveryEntry = false,
): Generator<void, ResumeRecord | undefined, undefined> {
	const { entries, path, copy, sessionId } = source;
	const now = source.now ?? Date.now();
	const cut = cutOf(entries, path, source.compaction, path.length);
	if (cut === undefined) return undefined;
	const rules = carryRulesDigest();
	let base = fromEveryEntry ? undefined : previousRecord(entries, path, cut.fileIndex, now, { sessionId, rules });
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
	const from = base?.cut.fileIndex ?? 0;
	// The ids before the previous record's cut: its id set, or, for one written without it, every entry before that cut
	// where this caller holds them all; else the ids before the cut are unknown and this record holds none either.
	let ids: IdSetWriter | undefined;
	if (base?.record.ids) ids = new IdSetWriter(base.record.ids);
	else if (!base || (source.holdsEveryEntry !== false && base.record.entryCount === from)) {
		ids = new IdSetWriter();
		for (let index = 0; index < from; index++) {
			const entry = entries[index]!;
			ids.add(entry.id);
			if (entry.copyOf !== undefined) ids.reserve(entry.copyOf);
			yield;
		}
	}
	let afterCut: Set<string> | undefined;
	for (let index = from; index < cut.fileIndex; index++) {
		const targets = mutatedIds(entries[index]!);
		yield;
		if (targets.length === 0) continue;
		const afterCutIds = (afterCut ??= new Set([
			source.compaction.id,
			...entries.slice(cut.fileIndex).map(candidate => candidate.id),
		]));
		if (targets.some(id => afterCutIds.has(id))) {
			logger.warn(
				"Compaction written without its resume record: a pre-cut mutation targets an entry at or after the cut",
				{
					entryId: entries[index]!.id,
					compactionId: source.compaction.id,
				},
			);
			return undefined;
		}
	}
	const onPath = new Set<string>();
	for (let index = 0; index < cut.pathIndex; index++) {
		onPath.add(path[index]!.id);
		yield;
	}

	// The candidates in file order: the previous record's copies, then every entry from its cut to this one.
	const candidates: Candidate[] = [];
	for (const carried of base?.record.carried ?? []) {
		const held = source.held?.(carried.entry.id);
		const entry = held ?? carried.entry;
		candidates.push({
			entry,
			onPath: carried.onPath,
			stored: held === undefined,
			copied: held === undefined ? cloneJsonTree(carried.entry) : copy(held),
			fromBase: true,
		});
		yield;
	}
	const byKind = new Map<string, number>();
	let counted = 0;
	const count = (kind: string, bytes: number) => {
		byKind.set(kind, (byKind.get(kind) ?? 0) + bytes);
		counted += bytes;
	};
	const pastCap = () => maxBytes !== undefined && counted > maxBytes;
	// An `all` rule's copy in force is carried whatever the rest of the selection keeps ({@link selectCarried}): its
	// bytes count before the span is read to its end, and set when a record past the cap can fit again. Each is measured
	// as `copy` makes it, what the record would carry, masked as the mask writes it. Once a changed mask refuses the
	// record, no copy is asked again: the build asks once, as the session counts and warns of each refusal it answers.
	let refused = false;
	const allCopies: AllCopy[] = [];
	const guaranteed = (entry: SessionEntry, entryOnPath: boolean): EntryCarry | undefined => {
		const carry = carryOf(entry, { sessionId, now, onPath: entryOnPath });
		const all = carry.rule === "all" || (carry.rule === "all-on-path" && entryOnPath);
		return all && inForce(carry, now) ? carry : undefined;
	};
	const countAll = (carry: EntryCarry, bytes: number) => {
		count(carry.kind, bytes);
		allCopies.push({ until: carry.until, bytes });
	};
	if (maxBytes !== undefined) {
		for (const candidate of candidates) {
			const carry = guaranteed(candidate.entry, candidate.onPath);
			yield;
			if (!carry) continue;
			if (!refused && maskChanged?.(candidate.entry, candidate.stored ? "copy" : "entry")) refused = true;
			const copied = candidate.copied!;
			countAll(carry, jsonBytes(withoutRecord(copied)));
		}
	}
	const folded: SessionEntry[] = [];
	for (let index = from; index < cut.fileIndex; index++) {
		const entry = entries[index]!;
		const entryOnPath = onPath.has(entry.id);
		yield;
		if (refused || pastCap()) {
			// The record is not written: the rest of the span is neither copied nor folded, and each copy measured is
			// dropped.
			const carry = guaranteed(entry, entryOnPath);
			if (carry) countAll(carry, jsonBytes(copy(withoutRecord(entry))));
			continue;
		}
		if (maskChanged?.(entry, "entry")) {
			if (maxBytes === undefined) return undefined;
			refused = true;
			const carry = guaranteed(entry, entryOnPath);
			if (carry) countAll(carry, jsonBytes(copy(withoutRecord(entry))));
			continue;
		}
		ids?.add(entry.id);
		if (entry.copyOf !== undefined) ids?.reserve(entry.copyOf);
		const copied = copy(withoutRecord(entry));
		const line = source.line ? source.line(entry.id) : storedSessionLine(entry);
		if (line) rememberStoredSessionLine(copied, line);
		candidates.push({ entry, onPath: entryOnPath, stored: false, copied });
		folded.push(copied);
		if (maxBytes === undefined) continue;
		const carry = guaranteed(entry, entryOnPath);
		if (carry) countAll(carry, jsonBytes(copied));
	}
	if (maxBytes !== undefined && pastCap()) {
		throw new RecordPastCap(counted, byKind, allCopiesFitAt(allCopies, now, maxBytes), "copies");
	}
	if (refused) return undefined;
	// The bytes of the span this build read, for a mark of the selection or the states.
	const spanBytes = () => {
		let bytes = 0;
		for (let index = from; index < cut.fileIndex; index++) bytes += storedBytes(entries[index]!, source);
		return bytes;
	};
	const selected = yield* selectCarriedSteps(candidates, { sessionId, now });
	// A previous record's copy the record carries on is read as its source is: again from the entry the session holds,
	// else in its stored form. The entries of this build's span were asked above.
	for (const candidate of selected) {
		if (
			(candidate.fromBase || candidate.copied === undefined) &&
			maskChanged?.(candidate.entry, candidate.stored ? "copy" : "entry")
		) {
			return undefined;
		}
	}
	const carried: ResumeCarriedEntry[] = [];
	for (const candidate of selected) {
		carried.push({
			entry: cloneJsonTree(withoutRecord(candidate.copied ?? copy(candidate.entry))),
			onPath: candidate.onPath,
		});
		yield;
	}
	let reducers: SessionReducerSnapshot;
	try {
		if (maxBytes === undefined) {
			reducers = yield* foldSessionReducerSteps(folded, onPath, now, base?.record.reducers);
		} else {
			byKind.clear();
			counted = 0;
			const copyBytes = carried.map(item => jsonBytes(item));
			for (const [index, item] of carried.entries()) {
				count(carryKindOf(item.entry), copyBytes[index]!);
				yield;
			}
			const fitAt = (fixedBytes: number) =>
				carriedFitAt(carried, copyBytes, fixedBytes, { sessionId, now }, maxBytes);
			if (pastCap()) throw new RecordPastCap(counted, byKind, fitAt(0), "selection", spanBytes());
			try {
				reducers = yield* foldSessionReducerSteps(folded, onPath, now, base?.record.reducers, maxBytes - counted);
			} catch (error) {
				if (!(error instanceof SessionReducerStatesPastBudget)) throw error;
				for (const [id, bytes] of Object.entries(error.bytes)) byKind.set(`reducer ${id}`, bytes);
				const reducerBytes = Object.values(error.bytes).reduce((sum, bytes) => sum + bytes, 0);
				throw new RecordPastCap(counted + reducerBytes, byKind, fitAt(reducerBytes), "states", spanBytes());
			}
		}
	} catch (error) {
		if (!(error instanceof SessionReducerStateInexact)) throw error;
		logger.debug(
			"Compaction resume record built from every entry: a reducer's state on the previous record is not exact",
			{
				reducer: error.reducerId,
				compactionId: source.compaction.id,
			},
		);
		return yield* resumeRecordCandidateSteps(source, maxBytes, true);
	}
	yield;
	const idSet = ids?.finish();
	const record: ResumeRecord = {
		version: RESUME_RECORD_VERSION,
		sessionId,
		rules,
		storeMaskRules: source.storeMaskRules ?? "off",
		builtAt: now,
		reducers,
		entryCount: (base?.record.entryCount ?? 0) + (cut.fileIndex - from),
		cutEntryId: cut.fileIndex < entries.length ? entries[cut.fileIndex]!.id : source.compaction.id,
		...(idSet && { ids: idSet }),
		carried,
	};
	spanReadBytes.set(record, spanBytes);
	return record;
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
 * (one that a newer entry of its key ended is not carried); a `*-on-path` rule only on the path. If a selected entry
 * names several keys, keep the newest entry of each of those keys too, even when it ended: without that boundary a
 * later fold could revive the selected
 * entry for an ended key. Follow the same rule for those boundaries' keys. Copies stay in file order, and a build on
 * them selects the same entries as a build from complete history.
 */
function selectCarried(candidates: readonly Candidate[], context: { sessionId: string; now: number }): Candidate[] {
	return runToCompletion(selectCarriedSteps(candidates, context));
}

/** {@link selectCarried} as steps for `event-loop-slice`: each `yield` ends one candidate's carry rule. */
function* selectCarriedSteps(
	candidates: readonly Candidate[],
	context: { sessionId: string; now: number },
): Generator<void, Candidate[], undefined> {
	const kept = new Set<Candidate>();
	const newest = new Map<string, { candidate: Candidate; carry: EntryCarry }>();
	for (const candidate of candidates) {
		const carry = carryOf(candidate.entry, { ...context, onPath: candidate.onPath });
		yield;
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

/** What keeps `record`, whose structure the open checked, from being read under this process's declarations, for a log. */
export function resumeRecordRefusal(record: ResumeRecord): string {
	const reducers = reducerSnapshotRefusal(record.reducers);
	const causes = [
		...(record.rules === carryRulesDigest() ? [] : ["the carry rules differ"]),
		...(reducers ? [reducers] : []),
	];
	return causes.join("; ") || "its compaction or its structure changed";
}

/**
 * The record `compaction` holds when this build can read it, of session `sessionId` where given, built under the
 * carry rules extensions declare now (by default; `expected` gives others) and under the reducers registered now: one
 * of {@link RESUME_RECORD_VERSION}, of the shape it writes. Undefined for an entry an older build wrote, a record of
 * another version, session, rules or reducer digest (the reducers' ids, versions, scopes, retention, module hashes, or
 * owners where they have none, and the settings they read: a change to any of these refuses the whole record), and one that
 * does not hold that shape: a build time that is no finite number, a state its reducer does not take, a count that is not
 * a whole number of zero or more, an id set that is not one filter of `RESUME_ID_SET_BYTES` counting every entry (an
 * id set of the earlier layout, a list of doubling filters, among them), a copy that is no entry. A record may hold no
 * id set (one past its cap): the older entries are then loaded before an id is minted.
 * `expected.deferDeclarations` admits only the wire shape before extension binding; it never authorizes state reads.
 */
export function readResumeRecord(
	compaction: CompactionEntry,
	sessionId?: string,
	expected?: ResumeRecordValidation,
): ResumeRecord | undefined {
	return validatedResumeRecord(compaction.resume, sessionId, expected);
}

/** Bit positions each id sets in a record's id set. */
const ID_SET_HASHES = 2;
/** Bits of a record's id set. */
const ID_SET_BIT_COUNT = RESUME_ID_SET_BYTES * 8;

/**
 * Most bytes of JSON text a record's id set ({@link ResumeIdSet}) takes, however many ids it holds: zstd stores its
 * {@link RESUME_ID_SET_BYTES} bytes in no more than their bound (the input, 1/256 of it, and a 2,048th of what the
 * input falls short of 128 KiB), base64 adds a third, and its field names and count take at most 64 bytes more.
 */
export const RESUME_ID_SET_STORED_MAX_BYTES = (() => {
	const compressed = RESUME_ID_SET_BYTES + (RESUME_ID_SET_BYTES >> 8) + ((128 * 1024 - RESUME_ID_SET_BYTES) >> 11);
	return 4 * Math.ceil(compressed / 3) + 64;
})();

/*
 * The bit positions an id sets in a record's id set are `(h1 + j * h2) mod 262,144` for `j` of 0 and 1, `h1` and `h2`
 * being the 32-bit MurmurHash3 of the id's UTF-8 bytes with seeds 0 and 1; bit `b` is bit `b & 7` (the lowest first)
 * of byte `b >> 3`.
 */

/**
 * Adds ids to a copy of a record's id set ({@link ResumeIdSet}), or to an empty one. Adding sets bits and clears none,
 * so the set holds the same bits whatever order the ids came in and whichever earlier set they were added on.
 */
export class IdSetWriter {
	readonly #bits: Uint8Array;
	#count: number;

	constructor(from?: ResumeIdSet) {
		this.#bits = from ? decodeResumeIdSetBits(from.bits) : new Uint8Array(RESUME_ID_SET_BYTES);
		this.#count = from?.count ?? 0;
	}

	add(id: string): void {
		this.reserve(id);
		this.#count++;
	}

	/**
	 * Sets the bits of `id` without counting it: the origin a copy names (`copyOf`), which may be no entry of the scope,
	 * so a new entry never takes an id the usage totals already counted a copy under.
	 */
	reserve(id: string): void {
		const bits = this.#bits;
		const h1 = Bun.hash.murmur32v3(id, 0);
		const h2 = Bun.hash.murmur32v3(id, 1);
		for (let j = 0; j < ID_SET_HASHES; j++) {
			const bit = (h1 + j * h2) % ID_SET_BIT_COUNT;
			bits[bit >> 3] = bits[bit >> 3]! | (1 << (bit & 7));
		}
	}

	finish(): ResumeIdSet {
		return {
			count: this.#count,
			bits: Bun.zstdCompressSync(this.#bits, { level: BLOCK_ZSTD_LEVEL }).toString("base64"),
		};
	}
}

/**
 * Whether `id` may be among the ids `ids` holds: true for every id it holds, and for others at about
 * `(1 - e^(-2n/262144))^2` for `n` ids held. The filter is decoded once, here.
 */
export function readResumeIdSet(ids: ResumeIdSet): (id: string) => boolean {
	const bits = decodeResumeIdSetBits(ids.bits);
	return id => {
		const h1 = Bun.hash.murmur32v3(id, 0);
		const h2 = Bun.hash.murmur32v3(id, 1);
		for (let j = 0; j < ID_SET_HASHES; j++) {
			const bit = (h1 + j * h2) % ID_SET_BIT_COUNT;
			if ((bits[bit >> 3]! & (1 << (bit & 7))) === 0) return false;
		}
		return true;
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
 * The index in `entries` of the first entry the record of `compaction`, about to be appended after `path`, does not
 * fold: every entry before it lies before the cut. Undefined where the file does not hold the cut's entry.
 */
export function resumeRecordCutIndex(
	entries: readonly SessionEntry[],
	path: readonly SessionEntry[],
	compaction: CompactionEntry,
): number | undefined {
	return cutOf(entries, path, compaction, path.length)?.fileIndex;
}

/**
 * Whether a patch or prune record among `later` (entries appended after `entries`) changes one of the first `cutIndex`
 * of `entries`: a record folded from those entries folded the target as it was before the change.
 */
export function laterChangesBeforeCut(
	entries: readonly SessionEntry[],
	cutIndex: number,
	later: readonly SessionEntry[],
): boolean {
	const targets = new Set(later.flatMap(entry => mutatedIds(entry)));
	if (targets.size === 0) return false;
	for (let index = 0; index < cutIndex; index++) if (targets.has(entries[index]!.id)) return true;
	return false;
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
export function holdResumeRecord(compaction: Pick<CompactionEntry, "resume">, record: ResumeRecord): void {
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
