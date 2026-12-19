// Writes the working copy of an exported session (OMP_TEST_REPLAY_FILE → OMP_TEST_REPLAY_WORK): every line as stored,
// except that each compaction's line carries the resume record this checkout builds, with the plugins loaded, each
// record built on the one before it as a whole manager builds it, and the build's `resumeLeftOut` mark where it leaves
// the record out. A record names stored line ranges, and a rebuilt compaction line moves every line after it, so each
// build reads the lines where the working copy puts them, and its ranges are sealed against those positions as the
// manager seals a record it writes. The source is read once, through a view that writes nothing back; the copy is
// streamed. Beside the copy it writes `<work>.build.json` (offsets and record sizes, for resume.test.ts) and
// `<work>.ids` (each entry's id and the start of its line in the copy, tab-separated, in file order). Prints one build
// row per compaction and a summary: sizes, counts, times and ids only, never the session's text. With no export
// named, the test skips; run.sh names every input.
import { it, spyOn } from "bun:test";
import * as fs from "node:fs";
import * as path from "node:path";
import { logger } from "@oh-my-pi/pi-utils";
import { ENTRY_PATCH_CUSTOM_TYPE } from "@oh-my-pi/pi-utils/entry-patches";
import {
	appendClaimCount,
	appendDocumentEntities,
	HINDSIGHT_APPEND_ENTRY_TYPE,
	HINDSIGHT_APPEND_PENDING_ENTRY_TYPE,
	type HindsightAppendEntryData,
	isHindsightAppendEntryData,
	isHindsightAppendPendingEntryData,
	uniqueEntities,
} from "../../../src/hindsight/append-entry";
import { memoryTranscriptTextReads, sealMemoryTranscriptRanges } from "../../../src/hindsight/memory-transcript";
import { coreSessionReducers } from "../../../src/session/core-reducers";
import {
	buildResumeRecord,
	RESUME_RECORD_MAX_BYTES,
	readResumeRecord,
	recordWithinCap,
} from "../../../src/session/resume-record";
import type { CompactionEntry, ResumeLeftOut, ResumeRecord, SessionEntry } from "../../../src/session/session-entries";
import {
	addStoredLineTerm,
	hashedStoredLine,
	STORED_LINE_PROOF_MODULUS,
	type StoredSessionLine,
	storedLineHash,
	storedLineTerm,
	storedSessionLine,
} from "../../../src/session/session-entry-ranges";
import { SessionManager } from "../../../src/session/session-manager";
import { decodeReducerState } from "../../../src/session/session-reducers";
import { sealStoredPromptRanges } from "../../../src/session/session-tools";
import { TOOL_RESULT_PRUNE_CUSTOM_TYPE } from "../../../src/session/tool-result-prunes";
import {
	assertUnderRunDir,
	type BuiltCompaction,
	guardNetwork,
	guardRss,
	initSettings,
	loadPlugins,
	maxRssMiB,
	netViolations,
	rssMiB,
	sidecarOf,
} from "./common";
import { PrefixStorage } from "./prefix-storage";

/** The exported session the build rewrites: with none named, the test skips. */
const EXPORT = process.env.OMP_TEST_REPLAY_FILE;
const source = path.resolve(EXPORT ?? ".");
const work = path.resolve(process.env.OMP_TEST_REPLAY_WORK ?? ".");
const agentDir = path.resolve(process.env.OMP_TEST_REPLAY_AGENT_DIR ?? ".");
const cwd = path.resolve(process.env.OMP_TEST_REPLAY_CWD ?? ".");
const jsonBytes = (value: unknown) => (value === undefined ? 0 : Buffer.byteLength(JSON.stringify(value), "utf8"));
const MARKERS = [HINDSIGHT_APPEND_ENTRY_TYPE, HINDSIGHT_APPEND_PENDING_ENTRY_TYPE] as const;
/**
 * OMP_TEST_REPLAY_KEEP_MARKERS=1 keeps the recorded append markers as stored; otherwise each is rewritten as this
 * checkout's writer writes it, since an older writer's marker lacks the entity union a resumed append reads.
 */
const KEEP_MARKERS = process.env.OMP_TEST_REPLAY_KEEP_MARKERS === "1";
/**
 * OMP_TEST_REPLAY_TRACE_REDUCER with OMP_TEST_REPLAY_BUILD_TO=k: at compaction k the build records, for that reducer,
 * the base state it composes on (the record before), each step that changed the state's OMP_TEST_REPLAY_TRACE_FIELD
 * (default `uncertain`) with the entry's index, type and time, and the state its `exact` answered for, into
 * `<working copy>.trace.jsonl`; then it stops, writing no copy.
 */
const TRACE = process.env.OMP_TEST_REPLAY_TRACE_REDUCER;
const TRACE_FIELD = process.env.OMP_TEST_REPLAY_TRACE_FIELD ?? "uncertain";
const BUILD_TO = Number(process.env.OMP_TEST_REPLAY_BUILD_TO ?? 0);
/** `value` as JSON, maps and sets as arrays. */
const traceJson = (value: unknown) =>
	JSON.stringify(value, (_key, item: unknown) =>
		item instanceof Map ? [...item.entries()] : item instanceof Set ? [...item.values()] : item,
	);

/**
 * The marker at `index` as this checkout writes it after the claim it completes (`#sendAppendClaim` in
 * hindsight/state.ts): with the document's entity union through that claim and the claim's number. Undefined for
 * another entry, a marker that carries them already, and one that completes no claim (a restated document state).
 */
function headMarker(entries: readonly SessionEntry[], index: number): HindsightAppendEntryData | undefined {
	const entry = entries[index]!;
	if (entry.type !== "custom" || entry.customType !== HINDSIGHT_APPEND_ENTRY_TYPE) return undefined;
	if (!isHindsightAppendEntryData(entry.data) || entry.data.entities !== undefined) return undefined;
	const data = entry.data;
	const scope = String.fromCharCode(...data.scopeCodes);
	const documentId = String.fromCharCode(...data.documentCodes);
	const operation = String.fromCharCode(...data.lastOperationCodes);
	for (let at = index - 1; at >= 0; at--) {
		const candidate = entries[at]!;
		if (candidate.type !== "custom" || candidate.customType !== HINDSIGHT_APPEND_PENDING_ENTRY_TYPE) continue;
		const claim = candidate.data;
		if (!isHindsightAppendPendingEntryData(claim) || String.fromCharCode(...claim.operationCodes) !== operation)
			continue;
		if (String.fromCharCode(...claim.scopeCodes) !== scope) continue;
		const prior = appendDocumentEntities(entries, scope, documentId, [], at);
		return {
			...data,
			entities: data.refused ? prior : uniqueEntities([...prior, ...claim.entities]),
			entityClaims: appendClaimCount(entries, scope, documentId, at) + 1,
		};
	}
	return undefined;
}

/**
 * What a build composed on and why it folded every entry, for a row: `refused` are the reducers whose `exact` refused
 * the composed state, `previous` the k of the compaction before.
 */
function buildBase(
	base: { k: number | undefined; passedOver: { k: number; by: string }[] },
	refused: readonly string[],
	previous: number,
): Pick<BuiltCompaction, "base" | "rebuiltBy" | "passedOver"> {
	const { passedOver } = base;
	if (refused.length > 0)
		return { base: "every entry", rebuiltBy: `exact refused: ${refused.join(", ")}`, passedOver };
	if (base.k === undefined) {
		const newest = passedOver[0];
		return {
			base: "every entry",
			rebuiltBy: newest ? `patch/prune after the cut of k=${newest.k}: ${newest.by}` : "no earlier record",
			passedOver,
		};
	}
	return { base: base.k === previous ? "previous" : `k=${base.k}`, rebuiltBy: null, passedOver };
}

/** {@link BuiltCompaction.memoryUnsure} of `record`'s `core.memory-transcript` state. */
function memoryUnsureOf(record: ResumeRecord | undefined): BuiltCompaction["memoryUnsure"] {
	if (!record || !Object.hasOwn(record.reducers.states, "core.memory-transcript")) return null;
	const documents: unknown = Reflect.get(
		Object(decodeReducerState(record.reducers, "core.memory-transcript")),
		"documents",
	);
	const list: unknown[] = Array.isArray(documents) ? documents : [];
	return {
		refusedUnsure: list.filter(document => Reflect.get(Object(document), "refusedUnsure") !== undefined).length,
		pendingUnsure: list.filter(document => {
			const pending: unknown = Reflect.get(Object(document), "pending");
			return Array.isArray(pending) && pending.some(claim => Reflect.get(Object(claim), "unsure") === true);
		}).length,
	};
}

it.skipIf(!EXPORT)(
	"builds the working copy",
	async () => {
		// The build makes no request: any request or connection fails it.
		guardNetwork();
		assertUnderRunDir({ work, agentDir, cwd });
		await initSettings(agentDir);
		fs.mkdirSync(cwd, { recursive: true });
		const plugins = await loadPlugins(cwd);
		// A reducer's `exact` refusing a composed state makes the build fold every entry instead of building on the previous
		// record: each refusal is counted by reducer, per build.
		let refusals: Record<string, number> = {};
		/** The compaction the build is building, for the trace. */
		let buildingK = 0;
		const trace: unknown[] = [];
		const indexOf = new Map<string, number>();
		// The time of the memory-transcript steps that read a cold message body back (`memoryTranscriptTextReads`).
		const textReads = { ms: 0 };
		for (const reducer of [...coreSessionReducers().map(([core]) => core), ...plugins.reducers.values()]) {
			if (reducer.id === "core.memory-transcript") {
				const step = reducer.step.bind(reducer);
				reducer.step = (state, entry, context) => {
					const bodies = memoryTranscriptTextReads.bodies;
					const started = performance.now();
					const answer = step(state, entry, context);
					if (memoryTranscriptTextReads.bodies !== bodies) textReads.ms += performance.now() - started;
					return answer;
				};
			}
			const exact = reducer.exact?.bind(reducer);
			if (reducer.id === TRACE) {
				const step = reducer.step.bind(reducer);
				reducer.step = (state, entry, context) => {
					if (buildingK !== BUILD_TO) return step(state, entry, context);
					const before = traceJson(Reflect.get(Object(state), TRACE_FIELD));
					step(state, entry, context);
					const after = traceJson(Reflect.get(Object(state), TRACE_FIELD));
					if (before === after) return;
					trace.push({
						kind: "step",
						k: buildingK,
						entryIndex: indexOf.get(entry.id),
						entryId: entry.id,
						type: entry.type,
						customType: Reflect.get(entry, "customType"),
						at: Date.parse(entry.timestamp),
						onPath: context.onPath,
						before: JSON.parse(before ?? "null"),
						after: JSON.parse(after ?? "null"),
						// After `exact` refused, the build folds every entry from the start: those steps are that fold's.
						fold: trace.some(item => Reflect.get(Object(item), "kind") === "exact") ? "whole" : "composed",
					});
				};
			}
			if (!exact) continue;
			reducer.exact = state => {
				const answer = exact(state);
				if (!answer) refusals[reducer.id] = (refusals[reducer.id] ?? 0) + 1;
				if (reducer.id === TRACE && buildingK === BUILD_TO) {
					trace.push({ kind: "exact", k: buildingK, answer, state: JSON.parse(traceJson(state) ?? "null") });
				}
				return answer;
			};
		}
		// The answers reducer's stored state at each compaction: a dropped withdrawal or target makes every resume's first
		// request read the whole session.
		const answersFlags: Record<string, number[]> = {
			withdrawalsDropped: [],
			targetsDropped: [],
			withdrawalsOverflowed: [],
		};
		const answersShape = (record: ResumeRecord | undefined, k: number): Record<string, unknown> | null => {
			if (!record || !Object.hasOwn(record.reducers.states, "pi-envoy.answers")) return null;
			const state = decodeReducerState(record.reducers, "pi-envoy.answers");
			const shape: Record<string, unknown> = {};
			for (const [field, value] of Object.entries(Object(state) as Record<string, unknown>)) {
				shape[field] = Array.isArray(value)
					? value.length
					: typeof value === "string"
						? `${value.length} chars`
						: value;
				if (value === true && Object.hasOwn(answersFlags, field)) answersFlags[field]!.push(k);
			}
			const targeted: unknown = Reflect.get(Object(state), "targeted");
			if (Array.isArray(targeted))
				shape.distinctTargetedIds = new Set(
					targeted.map(row => JSON.stringify(Array.isArray(row) ? row[0] : row)),
				).size;
			return shape;
		};
		/** Each compaction whose build refused a composed state as not exact, with the reducers that refused it. */
		const refusedAt: string[] = [];
		const refusalTotals: Record<
			string,
			{ refusals: number; builds: number; ms: number; maxMs: number; maxNewPeakMiB: number }
		> = {};
		console.log(
			JSON.stringify({
				mode: "plugins",
				reducers: [...plugins.reducers.keys()],
				digest: plugins.digest,
				rules: plugins.rules,
			}),
		);

		const sourceSize = fs.statSync(source).size;
		const view = new PrefixStorage(source, sourceSize);
		const readStarted = performance.now();
		const manager = await SessionManager.open(source, path.join(agentDir, "sessions"), view, {
			coldStore: false,
			suppressBreadcrumb: true,
		});
		if (!manager.isHistoryLoaded()) await manager.loadHistory();
		const entries: SessionEntry[] = manager.getEntries();
		const sessionId = manager.getSessionId();
		const header = manager.getHeader();
		const original = entries.map(entry => storedSessionLine(entry));
		const unplaced = original.filter(line => line === undefined).length;
		console.log(
			JSON.stringify({
				mode: "read",
				sessionId,
				entries: entries.length,
				unplaced,
				viewWrites: { appended: view.appended.length, ...view.rewrites },
				readMs: Math.round(performance.now() - readStarted),
				maxRssMiB: maxRssMiB(),
			}),
		);
		if (unplaced > 0) throw new Error(`${unplaced} entries have no stored line range`);
		for (let at = 1; at < original.length; at++) {
			if (original[at]!.start < original[at - 1]!.start)
				throw new Error(`entry ${at} is stored before the one before it`);
		}
		// The loader keeps each line with the hash of its bytes, as the manager's writer keeps the lines it writes; a line
		// that moves in the copy keeps its bytes, so it keeps its hash at its new place. The class is the loader's own.
		if (original.some(line => storedLineHash(line!) === undefined))
			throw new Error("a stored line has no hash of its bytes");
		const HashedLine = original[0]!.constructor as new (
			start: number,
			bytes: number,
			hash: number,
		) => StoredSessionLine;
		const movedLine = (line: StoredSessionLine, start: number) =>
			new HashedLine(start, line.bytes, storedLineHash(line)!);

		const warnings: string[] = [];
		spyOn(logger, "warn").mockImplementation(((message: string) => {
			warnings.push(String(message).slice(0, 200));
		}) as typeof logger.warn);

		const byId = new Map(entries.map(entry => [entry.id, entry]));
		if (TRACE) for (const [at, entry] of entries.entries()) indexOf.set(entry.id, at);
		let lastRecord: ResumeRecord | undefined;
		const replayed = new Map<string, CompactionEntry>();
		const asReplayed = (entry: SessionEntry): SessionEntry =>
			entry.type === "compaction" ? (replayed.get(entry.id) ?? entry) : entry;
		const kOf = new Map<string, number>();
		/** The ids a patch or prune record names, as `changedEntryIds` (session-reducers.ts, not exported) reads them. */
		const changedIds = (entry: SessionEntry): string[] => {
			if (entry.type !== "custom") return [];
			const data: unknown = entry.data;
			const list: unknown =
				entry.customType === ENTRY_PATCH_CUSTOM_TYPE
					? Reflect.get(Object(data), "patches")
					: entry.customType === TOOL_RESULT_PRUNE_CUSTOM_TYPE
						? Reflect.get(Object(data), "results")
						: undefined;
			if (!Array.isArray(list)) return [];
			return list.flatMap(item => {
				const id: unknown = Reflect.get(Object(item), "entryId");
				return typeof id === "string" ? [id] : [];
			});
		};
		/**
		 * The record a build composes on, chosen as `previousRecord` (resume-record.ts, not exported) chooses it: the newest
		 * on the path that reads back under these rules, built no later than `now`, whose cut entry `held` holds, and after
		 * whose cut no patch or prune names an entry before it. With each newer record passed over for such a record.
		 */
		const baseOf = (held: readonly SessionEntry[], path: readonly SessionEntry[], now: number) => {
			const passedOver: { k: number; by: string }[] = [];
			for (let index = path.length - 1; index >= 0; index--) {
				const candidate = path[index]!;
				if (candidate.type !== "compaction") continue;
				const record = readResumeRecord(candidate, sessionId, { rules: plugins.rules });
				if (!record || !(now >= record.builtAt)) continue;
				const start = held.findIndex(entry => entry.id === record.cutEntryId);
				if (start === -1) continue;
				const tail = new Set<string>();
				for (let at = start; at < held.length; at++) tail.add(held[at]!.id);
				const patch = held.slice(start).find(entry => changedIds(entry).some(id => !tail.has(id)));
				const k = kOf.get(candidate.id) ?? -1;
				if (!patch) return { k, passedOver };
				passedOver.push({ k, by: `${Reflect.get(patch, "customType")} ${patch.id}` });
			}
			return { k: undefined, passedOver };
		};
		// Each entry's line in the working copy: its stored line moved by what the rebuilt compaction lines before it added.
		const placed = new Map<string, StoredSessionLine>();
		const lines = new Map<number, { line: string; storedBytes: number }>();
		const built: BuiltCompaction[] = [];
		const sourceFd = fs.openSync(source, "r");
		let moved = 0;
		let next = 0;
		let markersRewritten = 0;
		// The entries before the compaction being built, as the manager holds them: one array, grown as the build goes.
		const before: SessionEntry[] = [];
		/** The stored line at `index`, changed by `change`, at its place in the copy; every later line moves by the change. */
		const rewrite = (index: number, change: (line: Record<string, unknown>) => void) => {
			const stored = original[index]!;
			const start = stored.start + moved;
			const raw = Buffer.allocUnsafe(stored.bytes);
			fs.readSync(sourceFd, raw, 0, stored.bytes, stored.start);
			let text = raw.toString("utf8");
			const ending = /\r?\n$/.exec(text)?.[0] ?? "";
			text = text.slice(0, text.length - ending.length);
			const line = JSON.parse(text) as Record<string, unknown>;
			if (line.id !== entries[index]!.id)
				throw new Error(`the stored line at ${stored.start} is not entry ${index}`);
			change(line);
			const written = `${JSON.stringify(line)}${ending}`;
			const bytes = Buffer.byteLength(written, "utf8");
			lines.set(stored.start, { line: written, storedBytes: stored.bytes });
			placed.set(entries[index]!.id, hashedStoredLine(start, bytes, JSON.stringify(line)));
			moved += bytes - stored.bytes;
			return bytes;
		};
		const buildStarted = performance.now();
		for (const [index, entry] of entries.entries()) {
			const marker = KEEP_MARKERS ? undefined : headMarker(entries, index);
			if (entry.type !== "compaction" && !marker) continue;
			for (; next < index; next++) {
				const line = original[next]!;
				placed.set(entries[next]!.id, movedLine(line, line.start + moved));
				before.push(entries[next]!);
			}
			if (marker && entry.type === "custom") {
				// The marker as this checkout writes it after the same claim: the line keeps its id, parent and time.
				rewrite(index, line => {
					line.data = marker;
				});
				entry.data = marker;
				before.push(entry);
				next = index + 1;
				markersRewritten++;
				continue;
			}
			const stored = original[index]!;
			const start = stored.start + moved;
			const { resume: _resume, resumeLeftOut: _leftOut, ...fields } = entry as CompactionEntry;
			const compaction = fields as CompactionEntry;
			const branch: SessionEntry[] = [];
			for (let id = entry.parentId; id; id = byId.get(id)?.parentId ?? null) branch.push(asReplayed(byId.get(id)!));
			branch.reverse();
			const lineOf = (id: string) => (id === compaction.id ? { start, bytes: 0 } : placed.get(id));
			/** The cards (Envoy messages with an event id) the context keeps from `firstKept` on, which the first request
			 *  after a resume carries and whose card times pi-envoy reads. */
			const cardsKept = (path: readonly SessionEntry[], firstKept: string): number => {
				const from = path.findIndex(held => held.id === firstKept);
				return from === -1
					? 0
					: path
							.slice(from)
							.filter(
								held =>
									held.type === "custom_message" &&
									held.customType === "envoy-message" &&
									typeof Reflect.get(Object(held.details), "event_id") === "string",
							).length;
			};
			/** Where the copy holds the newest answers list the session recorded before this compaction (pi-envoy's
			 *  `envoy-answers-sent` entry with its structured items), which the Dispatch stand-in answers at this stop. */
			const newestAnswersLine = (): StoredSessionLine | null => {
				for (let at = before.length - 1; at >= 0; at--) {
					const held = before[at]!;
					if (held.type !== "custom" || held.customType !== "envoy-answers-sent") continue;
					if (Reflect.get(Object(held.data), "snapshot") === undefined) continue;
					const line = placed.get(held.id);
					return line ? { start: line.start, bytes: line.bytes } : null;
				}
				return null;
			};
			// The proofs of the stored lines from each of `starts` to `end`, as the manager's writer gives them when it
			// writes a compaction (`SessionManager#lineFor`, a closure no module exports): every line between is one the
			// writer holds.
			const proofs = (end: number, starts: readonly number[]): Map<number, number> => {
				const wanted = new Set(starts);
				const from = Math.min(...starts);
				const sums = new Map<number, number>();
				let proof = 0;
				let at = from;
				for (const held of before) {
					if (at >= end) break;
					const line = lineOf(held.id);
					if (line === undefined) {
						if (at !== from) return new Map();
						continue;
					}
					if (line.start + line.bytes <= from) continue;
					const hash = storedLineHash(line);
					if (line.start !== at || hash === undefined) return new Map();
					if (wanted.has(at)) sums.set(at, proof);
					proof = addStoredLineTerm(proof, storedLineTerm(line.start, line.bytes, hash));
					at += line.bytes;
				}
				if (at !== end) return new Map();
				return new Map(
					[...sums].map(([at, sum]) => [
						at,
						(proof - sum + STORED_LINE_PROOF_MODULUS) % STORED_LINE_PROOF_MODULUS,
					]),
				);
			};
			let leftOut: ResumeLeftOut | undefined;
			warnings.length = 0;
			refusals = {};
			buildingK = built.length + 1;
			if (TRACE && buildingK === BUILD_TO) {
				trace.push({
					kind: "base",
					k: buildingK,
					state:
						lastRecord && Object.hasOwn(lastRecord.reducers.states, TRACE)
							? decodeReducerState(lastRecord.reducers, TRACE)
							: null,
				});
			}
			const base = baseOf(before, branch, Date.parse(entry.timestamp));
			const textMark = { ...memoryTranscriptTextReads, ms: textReads.ms };
			const peakBefore = maxRssMiB();
			const started = performance.now();
			const candidate = buildResumeRecord({
				sessionId,
				entries: before,
				path: branch,
				compaction,
				copy: item => JSON.parse(JSON.stringify(item)) as SessionEntry,
				held: id => {
					const held = byId.get(id);
					return held && asReplayed(held);
				},
				line: id => placed.get(id),
				now: Date.parse(entry.timestamp),
				holdsEveryEntry: true,
				leftOut: mark => {
					leftOut = mark;
				},
			});
			// As the manager writes a compaction it builds: ranges sealed against the lines as written, then the cap.
			let record: ResumeRecord | undefined = candidate;
			if (record) record = sealMemoryTranscriptRanges(record, lineOf, false, proofs);
			if (record) record = sealStoredPromptRanges(record, lineOf, false);
			if (record) record = recordWithinCap(record);
			const ms = Math.round(performance.now() - started);
			if (record) compaction.resume = record;
			if (record) lastRecord = record;
			if (leftOut) compaction.resumeLeftOut = leftOut;
			replayed.set(compaction.id, compaction);
			before.push(compaction);

			const bytes = rewrite(index, line => {
				delete line.resume;
				delete line.resumeLeftOut;
				if (record) line.resume = record;
				if (leftOut) line.resumeLeftOut = leftOut;
			});
			next = index + 1;

			const outcome: BuiltCompaction["outcome"] = record
				? "record"
				: candidate
					? "sealed-out"
					: leftOut
						? leftOut.compactionId === compaction.id
							? "left-out"
							: "held-out"
						: "none";
			const row: BuiltCompaction = {
				k: built.length + 1,
				id: entry.id,
				index,
				start,
				bytes,
				outcome,
				cause: leftOut?.cause ?? (outcome === "record" ? null : (warnings[0] ?? null)),
				recordBytes: record ? jsonBytes(record) : null,
				idsBytes: record ? jsonBytes(record.ids) : null,
				statesBytes: record ? jsonBytes(record.reducers) : null,
				carriedBytes: record ? jsonBytes(record.carried) : null,
				stateBytes: record
					? Object.fromEntries(
							Object.entries(record.reducers.states)
								.map(([id, state]) => [id, jsonBytes(state)] as const)
								.sort((a, b) => b[1] - a[1]),
						)
					: null,
				cardTimes:
					record && Object.hasOwn(record.reducers.states, "pi-envoy.card-times")
						? {
								storedBytes: jsonBytes(record.reducers.states["pi-envoy.card-times"]),
								decodedBytes: jsonBytes(decodeReducerState(record.reducers, "pi-envoy.card-times")),
							}
						: null,
				...buildBase(base, Object.keys(refusals), built.length),
				memoryUnsure: memoryUnsureOf(record),
				cutStart: record ? (placed.get(record.cutEntryId)?.start ?? null) : null,
				resumeAt: 0,
				cards: cardsKept(branch, compaction.firstKeptEntryId),
				answersLine: newestAnswersLine(),
			};
			built.push(row);
			kOf.set(row.id, row.k);
			const peakAfter = maxRssMiB();
			const rssAfter = rssMiB();
			// The builds' copies are garbage once each record is written; collect them before the next build.
			const gcStarted = performance.now();
			Bun.gc(true);
			const gcMs = Math.round(performance.now() - gcStarted);
			console.log(
				JSON.stringify({
					mode: "build",
					...row,
					warnings: [...warnings],
					exactRefusals: refusals,
					answersState: answersShape(record, row.k),
					textReads: {
						bodies: memoryTranscriptTextReads.bodies - textMark.bodies,
						bytes: memoryTranscriptTextReads.bytes - textMark.bytes,
						ms: Math.round(textReads.ms - textMark.ms),
					},
					ms,
					rssMiB: rssAfter,
					rssAfterGcMiB: rssMiB(),
					gcMs,
					newPeakMiB: peakAfter - peakBefore,
				}),
			);
			if (Object.keys(refusals).length > 0)
				refusedAt.push(`k=${row.k} ${row.id}: ${Object.keys(refusals).join(", ")}`);
			for (const [id, count] of Object.entries(refusals)) {
				const total = (refusalTotals[id] ??= { refusals: 0, builds: 0, ms: 0, maxMs: 0, maxNewPeakMiB: 0 });
				total.refusals += count;
				total.builds++;
				total.ms += ms;
				total.maxMs = Math.max(total.maxMs, ms);
				total.maxNewPeakMiB = Math.max(total.maxNewPeakMiB, peakAfter - peakBefore);
			}
			guardRss(`build ${row.k}`);
			if (BUILD_TO > 0 && row.k >= BUILD_TO) break;
		}
		if (BUILD_TO > 0) {
			fs.writeFileSync(`${work}.trace.jsonl`, trace.map(item => traceJson(item)).join("\n") + "\n");
			console.log(
				JSON.stringify({
					mode: "trace",
					reducer: TRACE,
					k: BUILD_TO,
					rows: trace.length,
					file: `${work}.trace.jsonl`,
				}),
			);
			fs.closeSync(sourceFd);
			await manager.close();
			view.release();
			return;
		}
		const buildMs = Math.round(performance.now() - buildStarted);
		for (const row of built) row.resumeAt = Date.parse(entries[row.index]!.timestamp) + 60_000;
		for (; next < entries.length; next++) {
			const line = original[next]!;
			placed.set(entries[next]!.id, movedLine(line, line.start + moved));
		}

		// The copy: every stored byte, with each compaction's line replaced, read and written in windows.
		const staging = `${work}.writing`;
		const out = fs.openSync(staging, "w");
		const window = Buffer.allocUnsafe(8 << 20);
		const copy = (from: number, to: number) => {
			for (let at = from; at < to;) {
				const n = fs.readSync(sourceFd, window, 0, Math.min(window.length, to - at), at);
				if (n === 0) throw new Error(`${source} ended at ${at}, before ${to}`);
				fs.writeSync(out, window, 0, n);
				at += n;
			}
		};
		let position = 0;
		for (const [start, { line, storedBytes }] of [...lines].sort((a, b) => a[0] - b[0])) {
			copy(position, start);
			fs.writeSync(out, line);
			position = start + storedBytes;
		}
		copy(position, sourceSize);
		fs.closeSync(out);
		fs.closeSync(sourceFd);
		fs.renameSync(staging, work);
		const workSize = fs.statSync(work).size;
		if (workSize !== sourceSize + moved)
			throw new Error(`the copy holds ${workSize} bytes, not ${sourceSize + moved}`);

		// Every compaction line, and every 50th entry, where the build placed it in the copy.
		const workFd = fs.openSync(work, "r");
		const lineAt = (line: StoredSessionLine) => {
			const bytes = Buffer.allocUnsafe(line.bytes);
			fs.readSync(workFd, bytes, 0, line.bytes, line.start);
			return JSON.parse(bytes.toString("utf8")) as { id?: string; resume?: { cutEntryId?: string } };
		};
		let checked = 0;
		for (const row of built) {
			const read = lineAt({ start: row.start, bytes: row.bytes });
			if (read.id !== row.id || (row.outcome === "record") !== (read.resume !== undefined)) {
				throw new Error(`compaction ${row.k} is not where the build placed it`);
			}
			checked++;
		}
		for (let at = 0; at < entries.length; at += 50) {
			if (lineAt(placed.get(entries[at]!.id)!).id !== entries[at]!.id) throw new Error(`entry ${at} is misplaced`);
			checked++;
		}
		fs.closeSync(workFd);

		const markers = Object.fromEntries(
			MARKERS.map(type => {
				const typed = entries.filter(entry => entry.type === "custom" && entry.customType === type);
				const sizes = typed.map(entry => placed.get(entry.id)!.bytes);
				// A claim that sends the document whole (`replace`), as against one that appends to it.
				const replaces = typed.filter(
					entry => entry.type === "custom" && Reflect.get(Object(entry.data), "replace") === true,
				).length;
				return [
					type,
					{
						count: sizes.length,
						totalBytes: sizes.reduce((a, b) => a + b, 0),
						maxLineBytes: Math.max(0, ...sizes),
						replaces,
					},
				];
			}),
		);
		const models = new Map<string, number>();
		for (const entry of entries) {
			if (entry.type !== "message" || entry.message.role !== "assistant") continue;
			const key = `${entry.message.provider}/${entry.message.model}`;
			models.set(key, (models.get(key) ?? 0) + 1);
		}
		// The Hindsight scopes the session's append markers name (code units where a marker has them), oldest first: the
		// replay resumes under the newest, as the pod that wrote them did.
		const scopes: string[] = [];
		for (const entry of entries) {
			if (entry.type !== "custom" || entry.customType !== "hindsight_append") continue;
			const data: unknown = entry.data;
			const codes: unknown = Reflect.get(Object(data), "scopeCodes");
			const named: unknown = Reflect.get(Object(data), "scope");
			const scope = Array.isArray(codes)
				? String.fromCharCode(...codes)
				: typeof named === "string"
					? named
					: undefined;
			if (scope === undefined) continue;
			const seen = scopes.indexOf(scope);
			if (seen !== -1) scopes.splice(seen, 1);
			scopes.push(scope);
		}
		// The bank operations the session's Hindsight records name: a resumed writer asks the bank about the ones it left
		// open, and the real bank answers them completed.
		const operations = new Set<string>();
		const decode = (value: unknown): string[] =>
			typeof value === "string"
				? [value]
				: Array.isArray(value)
					? value.every(code => typeof code === "number")
						? [String.fromCharCode(...value)]
						: value.flatMap(decode)
					: [];
		for (const entry of entries) {
			if (entry.type !== "custom" || !entry.customType.startsWith("hindsight_append")) continue;
			for (const [key, value] of Object.entries(Object(entry.data) as Record<string, unknown>)) {
				if (/operation/i.test(key)) for (const id of decode(value)) if (id) operations.add(id);
			}
		}
		const sidecar = sidecarOf(work);
		fs.writeFileSync(sidecar.ids, entries.map(entry => `${entry.id}\t${placed.get(entry.id)!.start}`).join("\n"));
		fs.writeFileSync(
			sidecar.build,
			JSON.stringify({
				source,
				work,
				sessionId,
				cwd: header?.cwd ?? null,
				sourceSize,
				workSize,
				entries: entries.length,
				digest: plugins.digest,
				rules: plugins.rules,
				compactions: built,
				markers,
				models: Object.fromEntries(models),
				scopes,
				operations: [...operations],
				exactRefusals: refusalTotals,
				answersFlags,
			}),
		);
		const outcomes: Record<string, number> = {};
		for (const row of built) outcomes[row.outcome] = (outcomes[row.outcome] ?? 0) + 1;
		const recordBytes = built.flatMap(row => (row.recordBytes === null ? [] : [row.recordBytes]));
		const buildCauses: Record<string, number> = {};
		for (const row of built) {
			const kind =
				row.base === "previous"
					? "on the previous record"
					: row.base === "every entry"
						? "from every entry"
						: "on an older record";
			buildCauses[kind] = (buildCauses[kind] ?? 0) + 1;
		}
		// A rebuild from every entry whose cause recurs: the same refusing reducers, or the same patch or prune record.
		const rebuildKs = new Map<string, number[]>();
		for (const row of built) {
			if (row.rebuiltBy === null) continue;
			const cause = row.rebuiltBy.replace(/^patch\/prune after the cut of k=\d+: /, "patch/prune ");
			rebuildKs.set(cause, [...(rebuildKs.get(cause) ?? []), row.k]);
		}
		const maxStateBytes: Record<string, { bytes: number; k: number }> = {};
		for (const row of built) {
			for (const [id, bytes] of Object.entries(row.stateBytes ?? {})) {
				if (bytes > (maxStateBytes[id]?.bytes ?? -1)) maxStateBytes[id] = { bytes, k: row.k };
			}
		}
		console.log(
			JSON.stringify({
				mode: "build-summary",
				sessionId,
				compactions: built.length,
				outcomes,
				maxRecordBytes: Math.max(0, ...recordBytes),
				overCap: recordBytes.filter(bytes => bytes > RESUME_RECORD_MAX_BYTES).length,
				maxIdsBytes: Math.max(0, ...built.map(row => row.idsBytes ?? 0)),
				// Each reducer's largest stored state over the compactions, with the compaction that stored it.
				maxStateBytes: Object.fromEntries(Object.entries(maxStateBytes).sort((a, b) => b[1].bytes - a[1].bytes)),
				exactRefusals: refusalTotals,
				refusedAt,
				answersFlags,
				buildCauses,
				rebuilds: built.filter(row => row.rebuiltBy !== null).map(row => `k=${row.k}: ${row.rebuiltBy}`),
				repeatedRebuilds: Object.fromEntries([...rebuildKs].filter(([, ks]) => ks.length > 1)),
				passedOver: built
					.filter(row => row.passedOver.length > 0)
					.map(row => ({ k: row.k, passedOver: row.passedOver })),
				// At every compaction: [k, record bytes, card-times stored bytes, card-times decoded bytes].
				recordAndCardTimes: built.map(row => [
					row.k,
					row.recordBytes,
					row.cardTimes?.storedBytes ?? null,
					row.cardTimes?.decodedBytes ?? null,
				]),
				maxCardTimesBytes: Math.max(0, ...built.map(row => row.cardTimes?.storedBytes ?? 0)),
				memoryUnsureAt: built
					.filter(row => (row.memoryUnsure?.refusedUnsure ?? 0) + (row.memoryUnsure?.pendingUnsure ?? 0) > 0)
					.map(row => ({ k: row.k, ...row.memoryUnsure })),
				textReads: { ...memoryTranscriptTextReads, ms: Math.round(textReads.ms) },
				markers,
				linesChecked: checked,
				markersRewritten,
				sourceSize,
				workSize,
				buildMs,
				maxRssMiB: maxRssMiB(),
			}),
		);
		await manager.close();
		view.release();
		// A refused composed state makes the build fold every entry: the record is not the one a whole manager builds.
		if (refusedAt.length > 0) throw new Error(`record builds refused as not exact: ${refusedAt.join("; ")}`);
		if (netViolations.length > 0)
			throw new Error(`requests or connections in the build: ${netViolations.join(", ")}`);
	},
	2_900_000,
);
