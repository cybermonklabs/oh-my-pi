// Why a resume read a session whole although its newest compaction holds a record: the steps of
// `SessionManager#loadTranscriptTail` and `#readTranscriptTail`, replayed with the exported helpers, and the checks of
// the module-private `findTailCut` and `patchesBeforeCut` repeated here, which log no reason of their own.
import { isEntryPatchData, isEntryPatchRecord } from "@oh-my-pi/pi-utils/entry-patches";
import { hasStoredMemoryTranscriptRanges } from "../../../src/hindsight/memory-transcript";
import { carryRulesDigest } from "../../../src/session/cold-entry-policy";
import { RESUME_RECORD_MAX_BYTES, readResumeRecord } from "../../../src/session/resume-record";
import {
	type CompactionEntry,
	CURRENT_SESSION_VERSION,
	type FileEntry,
	type ResumeRecord,
	type SessionEntry,
	sessionEntryLeafId,
} from "../../../src/session/session-entries";
import {
	canReadSessionTail,
	readSessionHead,
	SESSION_TAIL_FIRST_WINDOW_BYTES,
	SESSION_TAIL_WINDOW_GROWTH,
	visitSessionSuffix,
} from "../../../src/session/session-loader";
import { lacksEntryId } from "../../../src/session/session-migrations";
import {
	type AnySessionReducer,
	decodeReducerState,
	sessionReducersDigest,
	validReducerSnapshot,
} from "../../../src/session/session-reducers";
import type { SessionStorage } from "../../../src/session/session-storage";
import { hasStoredPromptRanges } from "../../../src/session/session-tools";
import { toolResultPruneTargets } from "../../../src/session/tool-result-prunes";

type Cut = { cutIndex: number; compaction: CompactionEntry } | { wider: true } | { full: string };

/** `findTailCut`'s walk, with the check that sent the session whole named. */
function cutOf(records: readonly FileEntry[], sessionId: string): Cut {
	const at = new Map<string, number>();
	for (const [index, record] of records.entries()) {
		if (record.type === "session") return { full: "a session header among the window's records" };
		if (lacksEntryId(record)) return { full: `a ${record.type} record without an id` };
		at.set(record.id, index);
	}
	const last = records.at(-1) as SessionEntry | undefined;
	if (!last) return { wider: true };
	const leafId = sessionEntryLeafId(last);
	if (leafId === null) return { full: "a cleared leaf" };
	let cursor = at.get(leafId);
	if (cursor === undefined) return { wider: true };
	let compaction: { index: number; keptId: string } | undefined;
	let next = cursor;
	const seen = new Set<number>();
	for (;;) {
		if (seen.has(cursor)) return { full: "a parent cycle" };
		seen.add(cursor);
		const entry = records[cursor] as SessionEntry;
		if (!compaction && entry.type === "compaction") {
			const record = readResumeRecord(entry, sessionId, { deferDeclarations: true });
			if (!record) return { full: `compaction ${entry.id}: no record this build reads` };
			if (!record.ids) return { full: `compaction ${entry.id}: its record has no id set` };
			const bytes = Buffer.byteLength(JSON.stringify(entry.resume), "utf8");
			if (bytes > RESUME_RECORD_MAX_BYTES)
				return { full: `compaction ${entry.id}: its record's ${bytes} bytes pass the cap` };
			if (!hasStoredMemoryTranscriptRanges(record))
				return { full: `compaction ${entry.id}: memory items without stored ranges` };
			if (!hasStoredPromptRanges(record))
				return { full: `compaction ${entry.id}: stored prompts without stored ranges` };
			const keptId = entry.firstKeptEntryId === "" ? entry.providerReplayThroughEntryId : entry.firstKeptEntryId;
			if (!keptId) return { cutIndex: cursor, compaction: entry };
			compaction = { index: cursor, keptId };
		} else if (compaction && entry.id === compaction.keptId) {
			const kept = records[compaction.index] as CompactionEntry;
			return { cutIndex: compaction.keptId === kept.firstKeptEntryId ? cursor : next, compaction: kept };
		}
		if (entry.parentId === null) {
			if (!compaction) return { full: "no compaction on the leaf's path" };
			return { cutIndex: compaction.index, compaction: records[compaction.index] as CompactionEntry };
		}
		const parent = at.get(entry.parentId);
		if (parent === undefined) return { wider: true };
		next = cursor;
		cursor = parent;
	}
}

/** An entry's kind, without its content: its type, with its custom type or its message's role. */
function kindOf(record: FileEntry): string {
	const custom: unknown = Reflect.get(record, "customType");
	const role: unknown = Reflect.get(Object(Reflect.get(record, "message")), "role");
	return [record.type, typeof custom === "string" ? custom : typeof role === "string" ? role : undefined]
		.filter(Boolean)
		.join(" ");
}

/** The first patch or prune record from the cut on that names an entry before it (`patchesBeforeCut`): its kind and id,
 *  and the kinds of those entries ("outside the window" for one the window does not hold). */
function patchBeforeCut(records: readonly FileEntry[], cutIndex: number): string | undefined {
	const fromCut = new Set(records.slice(cutIndex).flatMap(record => (record.type === "session" ? [] : [record.id])));
	const held = new Map(records.flatMap(record => (record.type === "session" ? [] : [[record.id, record] as const])));
	for (const record of records.slice(cutIndex)) {
		const targets = isEntryPatchRecord(record)
			? isEntryPatchData(record.data)
				? record.data.patches.map(patch => patch.entryId)
				: []
			: toolResultPruneTargets(record);
		const before = targets.filter(id => !fromCut.has(id));
		if (before.length === 0) continue;
		const named = [...new Set(before.map(id => (held.has(id) ? kindOf(held.get(id)!) : "outside the window")))];
		return `${kindOf(record)} ${record.id} (naming ${before.length} entr${before.length === 1 ? "y" : "ies"}: ${named.join(", ")})`;
	}
	return undefined;
}

/** Why the open of `file` through `storage` reads the whole session, as far as these steps tell. */
export async function tailRefusal(storage: SessionStorage, file: string, sessionId: string): Promise<string> {
	const size = storage.statSync(file).size;
	if (!canReadSessionTail(storage, file, size)) return "the storage or the size allows no tail read";
	const head = await readSessionHead(file, storage, size);
	if (!head) return "no whole header in the head";
	if (head.header.version !== CURRENT_SESSION_VERSION) return `header version ${head.header.version}`;
	let last = "";
	for (let window = SESSION_TAIL_FIRST_WINDOW_BYTES; size - window >= size / 2; window *= SESSION_TAIL_WINDOW_GROWTH) {
		const records: FileEntry[] = [];
		const read = await visitSessionSuffix(file, storage, size - window, entry => {
			records.push(entry);
		});
		if (read.malformedRecords > 0) return `${read.malformedRecords} malformed records in the ${window}-byte window`;
		const cut = cutOf(records, sessionId);
		if ("full" in cut) return `${window}-byte window: ${cut.full}`;
		if ("wider" in cut) {
			last = `the walk leaves the ${window}-byte window`;
			continue;
		}
		const resume = cut.compaction.resume;
		if (resume && resume.cutEntryId !== (records[cut.cutIndex] as SessionEntry).id) {
			return `compaction ${cut.compaction.id}: its record's cut entry is not the walk's`;
		}
		const patch = patchBeforeCut(records, cut.cutIndex);
		if (patch) return `compaction ${cut.compaction.id}: ${patch} from the cut on names an entry before it`;
		return `compaction ${cut.compaction.id}: a tail is found; the load refused it (an entry it would migrate or sanitize)`;
	}
	return `the cut lies before half the session (${last || "no window fits"})`;
}

/**
 * Why a strict admission (`validatedResumeRecord` without deferred declarations, which `SessionManager.admitHistory`
 * makes once the extensions are bound) refuses `record`, check by check: its carry rules, its reducers' digest, and
 * each state's decode and its reducer's own `validate`.
 */
export function admissionRefusal(record: ResumeRecord, reducers: readonly AnySessionReducer[]): string {
	if (record.rules !== carryRulesDigest()) return "the carry rules' digest moved";
	if (record.reducers.digest !== sessionReducersDigest()) return "the reducers' digest moved";
	for (const reducer of reducers) {
		if (!Object.hasOwn(record.reducers.states, reducer.id)) continue;
		let state: unknown;
		try {
			state = decodeReducerState(record.reducers, reducer.id);
		} catch (error) {
			return `${reducer.id}: its state does not decode (${String(error).slice(0, 120)})`;
		}
		if (!reducer.validate(state)) return `${reducer.id}: its state fails its own validate`;
	}
	if (!validReducerSnapshot(record.reducers, true)) return "the snapshot fails its strict check";
	return "admitted";
}
