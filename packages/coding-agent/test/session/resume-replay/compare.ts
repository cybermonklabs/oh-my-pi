// How resume.test.ts compares the two ways of a comparison stop, and which rows fail its run.
import { createHash } from "node:crypto";
import * as fs from "node:fs";
import { type ReplicatedEntry, withoutResumeRecord } from "../../../src/collab/replication-shrink";
import { withoutResumeRecords } from "../resume-tail-fixture";
import { PrefixStorage } from "./prefix-storage";

/**
 * The view the full way of a comparison stop reads: `file`'s bytes through `end`, each of `compactions` (the lines of
 * its compaction entries) served without its resume record, as {@link withoutResumeRecords} writes it, so every
 * reducer folds every entry and no bound applies. A whole open of the stored bytes is no reference: it starts each
 * reducer from the newest record's bounded state, so a defect that record carries shows in both ways' answers. Each
 * such line is padded with spaces to its stored length, so every line keeps its offset and the stored positions
 * readers answer with compare with the partial way's. The view cannot read from an offset, so the open reads every
 * entry, as it does on memory storage.
 */
export function referenceView(
	file: string,
	end: number,
	compactions: readonly { start: number; bytes: number }[],
): PrefixStorage {
	const overlays: { start: number; bytes: Buffer }[] = [];
	const fd = fs.openSync(file, "r");
	try {
		for (const line of compactions) {
			if (line.start + line.bytes > end) continue;
			const stored = Buffer.allocUnsafe(line.bytes);
			if (fs.readSync(fd, stored, 0, line.bytes, line.start) !== line.bytes) {
				throw new Error(`${file} ends inside the compaction line at ${line.start}`);
			}
			const text = stored.toString("utf8");
			const ending = /\r?\n$/.exec(text)?.[0] ?? "";
			const plain = Buffer.from(withoutResumeRecords(text.slice(0, text.length - ending.length)), "utf8");
			const room = line.bytes - Buffer.byteLength(ending) - plain.length;
			if (room < 0) throw new Error(`the compaction line at ${line.start} grew without its resume record`);
			overlays.push({
				start: line.start,
				bytes: Buffer.concat([plain, Buffer.alloc(room, " "), Buffer.from(ending)]),
			});
		}
	} finally {
		fs.closeSync(fd);
	}
	const view = new PrefixStorage(file, end, overlays);
	Object.defineProperty(view, "readChunks", { value: undefined });
	return view;
}

/** The session's compaction entries by id, with the parent and the time each one's stored line names. */
export type StoredCompactions = ReadonlyMap<string, { parentId: unknown; timestamp: unknown }>;

/** The compaction entries `file` stores at `lines`, the lines of its compaction entries. */
export function storedCompactions(file: string, lines: readonly { start: number; bytes: number }[]): StoredCompactions {
	const stored = new Map<string, { parentId: unknown; timestamp: unknown }>();
	const fd = fs.openSync(file, "r");
	try {
		for (const line of lines) {
			const bytes = Buffer.allocUnsafe(line.bytes);
			if (fs.readSync(fd, bytes, 0, line.bytes, line.start) !== line.bytes) {
				throw new Error(`${file} ends inside the compaction line at ${line.start}`);
			}
			const entry = JSON.parse(bytes.toString("utf8")) as { id: string; parentId: unknown; timestamp: unknown };
			stored.set(entry.id, { parentId: entry.parentId, timestamp: entry.timestamp });
		}
	} finally {
		fs.closeSync(fd);
	}
	return stored;
}

/** Whether `item` is one of the session's compaction entries: its id, type, parent and time are a stored one's. */
function isStoredCompaction(item: object, compactions: StoredCompactions): boolean {
	const id: unknown = Reflect.get(item, "id");
	const stored = typeof id === "string" ? compactions.get(id) : undefined;
	return (
		stored !== undefined &&
		Reflect.get(item, "type") === "compaction" &&
		Reflect.get(item, "parentId") === stored.parentId &&
		Reflect.get(item, "timestamp") === stored.timestamp
	);
}

/**
 * Each reader whose answer holds session entries, with where they are in it: the full way reads each compaction
 * without its resume record, so one of the session's compactions at these places compares without its record. The
 * pi-envoy live context answers its branch view, whose `live` entries run from the context's cut or reset on and whose
 * `dispatchFirst` is the Dispatch instructions entry before them. Every other answer (the first request, the recall,
 * the retains and the markers included) and whatever an entry here holds nested keeps every field.
 */
const ENTRY_ANSWERS: Record<string, (answer: unknown, entry: (value: unknown) => unknown) => unknown> = {
	"pi-envoy.live-context": (answer, entry) => {
		const branch: unknown = Reflect.get(Object(answer), "branch");
		if (branch === null || typeof branch !== "object") return answer;
		const live: unknown = Reflect.get(branch, "live");
		return {
			...(answer as object),
			branch: {
				...branch,
				live: Array.isArray(live) ? live.map(entry) : live,
				dispatchFirst: entry(Reflect.get(branch, "dispatchFirst")),
			},
		};
	},
};

/** `answer` of the reader `id`, with each of the session's compactions at its entry positions without its record. */
export function withoutRecordsAtEntries(id: string, answer: unknown, compactions: StoredCompactions): unknown {
	if (!Object.hasOwn(ENTRY_ANSWERS, id)) return answer;
	return ENTRY_ANSWERS[id]!(answer, value =>
		value !== null && typeof value === "object" && isStoredCompaction(value, compactions)
			? withoutResumeRecord(value as ReplicatedEntry)
			: value,
	);
}

/**
 * An entry id the resume itself wrote under the comparison's counted ids (`crypto.randomUUID().slice(-8)` in
 * `generateId`, the counter starting at 0x100000): the two ways write the same entries in the same order, but can draw
 * a different number of ids before them, so such ids compare by their order of first appearance.
 */
const RESUME_ID = /^001[0-9a-f]{5}$/;

/** `value` as JSON with sorted keys, maps and sets as arrays: two answers alike give one text. */
export function canonical(value: unknown): string {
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

const pastBound = (answer: string | undefined) => answer?.startsWith('{"pastBound":') === true;
/** A read that threw something other than a fence, kept as its message: no answer to compare, so it never passes. */
const threw = (answer: string | undefined) => answer?.startsWith('{"threw":') === true;

/** Reader by reader: equal, where they differ, or which way threw, read past a bound or did not answer. */
export function compareAnswers(partial: Record<string, string>, full: Record<string, string>) {
	const readers: Record<string, string> = {};
	const paths: Record<string, string[]> = {};
	const digests: Record<string, { partial: string; full: string }> = {};
	const digest = (text: string) => createHash("sha256").update(text).digest("hex").slice(0, 16);
	for (const key of [...new Set([...Object.keys(partial), ...Object.keys(full)])].sort()) {
		if (!Object.hasOwn(partial, key) || !Object.hasOwn(full, key)) {
			readers[key] = Object.hasOwn(partial, key) ? "partial only" : "full only";
			continue;
		}
		if (threw(partial[key]) || threw(full[key])) {
			const both = threw(partial[key]) && threw(full[key]);
			readers[key] = `threw (${both ? "both" : threw(partial[key]) ? "partial" : "full"})`;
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

/** The fields of a row that {@link gateFailures} reads: a resume row (`mode: "resume"`) or a compare row. */
export interface GatedRow {
	mode?: string;
	k?: number;
	way?: string;
	errors?: string[];
	readerAssertions?: Record<string, unknown>;
	readers?: Record<string, string>;
	/** The replayed turn's own retain requests at the stand-in bank and how they settled (resends of older claims and
	 *  other documents' writes are kept apart from it), and each "retain failed" line Hindsight logged. */
	hindsight?: { turnRetain?: { requests: number; settled: string; error?: string } };
	retainFailures?: { message: string; error: string }[];
	/** Each getEntry fence, with what it led to. */
	getEntryFences?: { phase: string; caller: string; id: string; led: string }[];
}

/**
 * Why the rows fail the run, one line per stop and kind: an error either way of a resume met (a step that threw or
 * passed its bound, a thrown append included), a reader the two ways of a comparison stop did not answer alike (one
 * that differs, that threw either way, that only one way answered, or that one way could not answer past its bound),
 * a conditional reader that did not run where its condition held, a turn whose own retain never reached the stand-in
 * bank, or was rejected there, or whose retain Hindsight logged as failed (it logs and swallows an untyped failure), a
 * getEntry fence whose outcome its caller left undecided, and a stop this process was asked for that has no partial
 * row, or no compare row where it was to be compared.
 */
export function gateFailures(
	rows: readonly GatedRow[],
	expected: { stops: readonly number[]; compared: readonly number[] },
): string[] {
	const failures: string[] = [];
	const resumed = new Set<number>();
	const compared = new Set<number>();
	for (const row of rows) {
		if (row.mode === "resume") {
			if (row.way === "partial") resumed.add(row.k ?? -1);
			const errors = row.errors ?? [];
			if (errors.length > 0) {
				failures.push(`k=${row.k} ${row.way}: ${errors.length} error(s), the first: ${errors[0]!.slice(0, 300)}`);
			}
			if (row.readerAssertions) {
				for (const [reader, verdict] of Object.entries(row.readerAssertions)) {
					if (verdict === "did not run") failures.push(`k=${row.k} ${row.way}: ${reader} did not run`);
				}
			}
			const turnRetain = row.hindsight?.turnRetain;
			if (!turnRetain || turnRetain.requests === 0) {
				failures.push(`k=${row.k} ${row.way}: the turn's retain never reached the stand-in bank`);
			} else if (turnRetain.settled !== "resolved") {
				failures.push(
					`k=${row.k} ${row.way}: the turn's retain ${turnRetain.settled === "rejected" ? `was rejected: ${(turnRetain.error ?? "").slice(0, 200)}` : "did not settle"}`,
				);
			}
			for (const fence of row.getEntryFences ?? []) {
				if (fence.led === "undecided") {
					failures.push(
						`k=${row.k} ${row.way}: the getEntry fence of ${fence.id} (${fence.caller}, ${fence.phase}) led to an undecided outcome`,
					);
				}
			}
			for (const failure of row.retainFailures ?? []) {
				failures.push(
					`k=${row.k} ${row.way}: Hindsight logged "${failure.message}": ${failure.error.slice(0, 200)}`,
				);
			}
		} else if (row.mode === "compare") {
			compared.add(row.k ?? -1);
			for (const [reader, verdict] of Object.entries(row.readers ?? {})) {
				if (verdict !== "equal") failures.push(`k=${row.k} ${reader}: ${verdict}`);
			}
		}
	}
	for (const k of expected.stops) if (!resumed.has(k)) failures.push(`k=${k}: no resume row`);
	for (const k of expected.compared) if (!compared.has(k)) failures.push(`k=${k}: no compare row`);
	return failures;
}
