import * as fs from "node:fs";
import * as path from "node:path";
import { type ReplicatedEntry, withoutResumeRecord } from "../../../src/collab/replication-shrink";
import type {
	ReaderEvent,
	ReplayEvent,
	ReplayFailure,
	ReplayManifest,
	ReplayProcessResult,
	ReplayReaderCall,
	ReplayReaderPair,
	ReplayStop,
	RequestEvent,
} from "./contracts";
import { PrefixStorage } from "./prefix-storage";

/**
 * The view the full way of a comparison stop reads: `file`'s bytes through `end`, each of `compactions` (the lines of
 * its compaction entries) served without its resume record, so every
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
				throw new Error("reference-line-incomplete");
			}
			const text = stored.toString("utf8");
			const ending = /\r?\n$/.exec(text)?.[0] ?? "";
			const plain = Buffer.from(
				JSON.stringify(
					withoutResumeRecord(JSON.parse(text.slice(0, text.length - ending.length)) as ReplicatedEntry),
				),
				"utf8",
			);
			const room = line.bytes - Buffer.byteLength(ending) - plain.length;
			if (room < 0) throw new Error("reference-line-overflow");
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
				throw new Error("reference-line-incomplete");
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

/** A replay ledger answer: its entries, and whatever else it holds beside them. */
function isLedgerAnswer(value: unknown): value is { ledger: unknown[]; omitted?: unknown; [field: string]: unknown } {
	return (
		value !== null &&
		typeof value === "object" &&
		!Array.isArray(value) &&
		Array.isArray(Reflect.get(value, "ledger"))
	);
}

const MISSED_MESSAGES = new Map<string, Promise<object | undefined>>();

/**
 * pi-envoy's `missed-messages` module from the tree whose `extensions/envoy.ts` `pluginEntries` names, the tree the
 * children ran; undefined when no entry names one or it does not load. pi-envoy is no dependency of this package and the
 * manifest names its tree only at run time, so the module is imported by that path, once per tree.
 */
export function missedMessagesOf(pluginEntries: readonly string[]): Promise<object | undefined> {
	const envoy = pluginEntries.find(file => file.endsWith(path.join("pi-envoy", "extensions", "envoy.ts")));
	if (envoy === undefined) return Promise.resolve(undefined);
	const file = path.join(path.dirname(envoy), "..", "src", "missed-messages.ts");
	let loaded = MISSED_MESSAGES.get(file);
	if (!loaded) {
		loaded = import(file).then(
			(module: unknown) => (module !== null && typeof module === "object" ? module : undefined),
			() => undefined,
		);
		MISSED_MESSAGES.set(file, loaded);
	}
	return loaded;
}

/**
 * Whether pi-envoy's own omissions of a `restore` read, `replayOmissions(omitted, load).mayHold(entry, now)`, may hold
 * an entry; undefined when the module or its export is missing. `mayHold` never loads, so `load` throws.
 */
async function omissionCover(
	pluginEntries: readonly string[],
	omitted: unknown,
	now: number,
): Promise<((entry: unknown) => boolean) | undefined> {
	const module = await missedMessagesOf(pluginEntries);
	const replayOmissions: unknown = module === undefined ? undefined : Reflect.get(module, "replayOmissions");
	if (typeof replayOmissions !== "function") return undefined;
	const load = (): never => {
		throw new Error("replay-omissions-load-unexpected");
	};
	let omissions: unknown;
	try {
		omissions = Reflect.apply(replayOmissions, undefined, [omitted, load]);
	} catch {
		return () => false;
	}
	const mayHold: unknown =
		omissions !== null && typeof omissions === "object" ? Reflect.get(omissions, "mayHold") : undefined;
	if (typeof mayHold !== "function") return undefined;
	return entry => {
		try {
			return Reflect.apply(mayHold, omissions, [entry, now]) === true;
		} catch {
			return false;
		}
	};
}

export function sha256(value: string | Uint8Array): string {
	return new Bun.CryptoHasher("sha256").update(value).digest("hex");
}

export async function confinedSnapshot(file: string, runDir: string): Promise<Uint8Array> {
	const root = await fs.promises.realpath(runDir);
	const actual = await fs.promises.realpath(file);
	const relative = path.relative(root, actual);
	if (relative === "" || relative === ".." || relative.startsWith(`..${path.sep}`) || path.isAbsolute(relative)) {
		throw new Error("snapshot-outside-run");
	}
	return Bun.file(actual).bytes();
}

interface StringToken {
	start: number;
	end: number;
	value: string;
	offsets: number[];
}

function stringToken(text: string, start: number): StringToken {
	const offsets: number[] = [];
	let cursor = start + 1;
	while (cursor < text.length && text[cursor] !== '"') {
		offsets.push(cursor);
		if (text[cursor] === "\\") cursor += text[cursor + 1] === "u" ? 6 : 2;
		else cursor++;
	}
	if (cursor === text.length) throw new Error("snapshot-json-invalid");
	offsets.push(cursor);
	return { start, end: cursor + 1, value: JSON.parse(text.slice(start, cursor + 1)) as string, offsets };
}

interface MintOccurrence {
	start: number;
	end: number;
	id: string;
	token?: StringToken;
}

function mintOccurrences(text: string, minted: ReadonlySet<string>): MintOccurrence[] {
	const found: MintOccurrence[] = [];
	for (let cursor = 0; cursor < text.length; cursor++) {
		if (text[cursor] === '"') {
			const token = stringToken(text, cursor);
			for (const id of minted) {
				for (let from = token.value.indexOf(id); from !== -1; from = token.value.indexOf(id, from + id.length)) {
					const to = from + id.length;
					if (/[A-Za-z0-9]/.test(token.value[from - 1] ?? "") || /[A-Za-z0-9]/.test(token.value[to] ?? ""))
						continue;
					found.push({ start: token.offsets[from]!, end: token.offsets[to]!, id, token });
				}
			}
			cursor = token.end - 1;
		} else if (text[cursor] === "[") {
			let close = cursor + 1;
			while (close < text.length && /[\d,\s]/.test(text[close]!)) close++;
			if (text[close] !== "]") continue;
			const raw = text.slice(cursor, close + 1);
			if (!/^\[\s*(?:\d+\s*(?:,\s*\d+\s*)*)?\]$/.test(raw)) continue;
			const list = JSON.parse(raw) as number[];
			if (list.some(code => code > 65535)) continue;
			const id = list.map(code => String.fromCharCode(code)).join("");
			if (minted.has(id)) found.push({ start: cursor, end: close + 1, id });
			cursor = close;
		}
	}
	const ordered = found.sort((a, b) => a.start - b.start || b.end - a.end);
	const distinct: MintOccurrence[] = [];
	for (const item of ordered) if (item.start >= (distinct.at(-1)?.end ?? 0)) distinct.push(item);
	return distinct;
}

/**
 * Names each minted id that a written entry carries. An id that is a written entry's own `id` is named by that entry's
 * kind (type and custom type) and its ordinal among the written entries of that kind, in write order; any other id by
 * the name of the earliest written entry that carries it and its order of first appearance inside that entry. A writer
 * the product does not order against the turn, such as a plugin's boot entry, then renames none of the turn's ids. An
 * 8-hex id that is the tail of a minted UUID is that UUID: both forms share its name, the UUID form marked, so a field
 * that changes form still differs. An id that reaches no written entry keeps its bytes, so it must be equal in both runs.
 */
export async function mintedIdsForReplay(
	events: readonly ReplayEvent[],
	runDir: string,
): Promise<ReadonlyMap<string, string>> {
	const minted = new Set<string>();
	for (const event of events) {
		if (event.kind !== "write" || event.point !== "mint") continue;
		if (
			!event.mintedId ||
			!/^(?:[0-9a-f]{8}|[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})$/i.test(event.mintedId)
		) {
			throw new Error("mint-evidence-invalid");
		}
		minted.add(event.mintedId);
	}
	const identity = new Map<string, string>();
	for (const id of minted) {
		const tail = id.slice(-8);
		if (id.length !== 36 || !minted.has(tail)) continue;
		if (identity.has(tail)) throw new Error("mint-evidence-invalid");
		identity.set(tail, id);
	}
	const identityOf = (id: string) => identity.get(id) ?? id;
	const entries: { name: string; own: string | undefined; carried: string[] }[] = [];
	const ordinals = new Map<string, number>();
	const reached = new Set<string>();
	for (const event of [...events].sort((a, b) => a.order - b.order)) {
		if (event.kind !== "write" || event.point !== "entry") continue;
		if (!event.entryFile) throw new Error("mint-evidence-invalid");
		const text = new TextDecoder("utf-8", { fatal: true }).decode(await confinedSnapshot(event.entryFile, runDir));
		const entry: unknown = JSON.parse(text);
		if (typeof entry !== "object" || entry === null) throw new Error("mint-evidence-invalid");
		const id: unknown = Reflect.get(entry, "id");
		const kind = JSON.stringify([Reflect.get(entry, "type") ?? null, Reflect.get(entry, "customType") ?? null]);
		const ordinal = ordinals.get(kind) ?? 0;
		ordinals.set(kind, ordinal + 1);
		const occurrences = mintOccurrences(text, minted).map(occurrence => occurrence.id);
		for (const item of occurrences) reached.add(item);
		entries.push({
			name: `${kind}#${ordinal}`,
			own: typeof id === "string" && minted.has(id) ? identityOf(id) : undefined,
			carried: [...new Set(occurrences.map(identityOf))],
		});
	}
	const names = new Map<string, string>();
	for (const entry of entries) if (entry.own !== undefined && !names.has(entry.own)) names.set(entry.own, entry.name);
	for (const entry of entries) {
		for (const [order, item] of entry.carried.entries())
			if (!names.has(item)) names.set(item, `${entry.name}.${order}`);
	}
	const ids = new Map<string, string>();
	for (const item of reached) {
		const name = names.get(identityOf(item))!;
		ids.set(item, item.length === 36 ? `${name}:uuid` : name);
	}
	return ids;
}

/** Preserve all bytes other than observed minted IDs, including JSON whitespace and key order. */
export function normalizeMintedBytes(bytes: Uint8Array, ids: ReadonlyMap<string, string>): Uint8Array {
	if (ids.size === 0) return bytes;
	const text = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(bytes);
	const occurrences = mintOccurrences(text, new Set(ids.keys()));
	if (mintOccurrences(text, new Set(ids.values())).length > 0) throw new Error("mint-token-collision");
	let cursor = 0;
	const parts: string[] = [];
	for (const occurrence of occurrences) {
		if (occurrence.start < cursor) throw new Error("mint-evidence-invalid");
		parts.push(text.slice(cursor, occurrence.start));
		const name = ids.get(occurrence.id)!;
		parts.push(
			occurrence.token
				? JSON.stringify(name).slice(1, -1)
				: `[${Array.from({ length: name.length }, (_, index) => name.charCodeAt(index)).join(",")}]`,
		);
		cursor = occurrence.end;
	}
	parts.push(text.slice(cursor));
	return new TextEncoder().encode(parts.join(""));
}

function normalizeTargetBytes(bytes: Uint8Array, ids: ReadonlyMap<string, string>): Uint8Array {
	const text = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(bytes);
	const normalized = normalizeMintedBytes(new TextEncoder().encode(JSON.stringify(text)), ids);
	return new TextEncoder().encode(JSON.parse(new TextDecoder().decode(normalized)) as string);
}

// Dictionary positions remain private even when their keys happen to resemble a schema field.
const SCHEMA_FIELDS: Record<string, readonly string[]> = {
	"": [
		"messages",
		"model",
		"stream",
		"temperature",
		"max_tokens",
		"system",
		"tools",
		"tool_choice",
		"metadata",
		"text",
		"items",
		"entities",
		"data",
		"branch",
		"type",
		"id",
		"parentId",
		"timestamp",
		"customType",
		"resume",
		"content",
		"entryCount",
		"cut",
		"ids",
		"carried",
		"reducers",
	],
	messages: ["role", "content", "name", "tool_calls", "tool_call_id"],
	content: ["type", "text", "id", "name", "input", "tool_use_id", "content", "source", "image_url"],
	data: [
		"version",
		"scopeCodes",
		"lastEntryCodes",
		"documentCodes",
		"lastOperationCodes",
		"openOperationCodes",
		"replaceNext",
		"refused",
		"firstEntryCodes",
		"entities",
		"entityClaims",
		"operationCodes",
		"parts",
		"metadata",
		"sourceTime",
		"sessionIdCodes",
	],
	entities: ["text", "type"],
	branch: ["live", "dispatchFirst"],
	live: ["type", "id", "parentId", "timestamp", "resume", "customType", "data", "message"],
	dispatchFirst: ["type", "id", "parentId", "timestamp", "resume", "customType", "data", "message"],
};

export function diffJsonPointers(a: unknown, b: unknown): string[] {
	const out: string[] = [];
	const walk = (left: unknown, right: unknown, at: string, context: string): void => {
		if (out.length === 6 || JSON.stringify(left) === JSON.stringify(right)) return;
		if (
			left !== null &&
			right !== null &&
			typeof left === "object" &&
			typeof right === "object" &&
			Array.isArray(left) === Array.isArray(right)
		) {
			if (Array.isArray(left) && Array.isArray(right) && left.length !== right.length) out.push(`${at}/length`);
			const leftKeys = Object.keys(left);
			const rightKeys = Object.keys(right);
			if (
				!Array.isArray(left) &&
				leftKeys.length === rightKeys.length &&
				leftKeys.some((key, index) => key !== rightKeys[index])
			)
				out.push(at || "/");
			for (const key of new Set([...leftKeys, ...rightKeys])) {
				const arrayIndex = Array.isArray(left) && /^(?:0|[1-9]\d*)$/.test(key);
				const known = !arrayIndex && (SCHEMA_FIELDS[context] ?? []).includes(key);
				const shown =
					arrayIndex || known ? key.replaceAll("~", "~0").replaceAll("/", "~1") : `sha256:${sha256(key)}`;
				walk(
					Reflect.get(left, key),
					Reflect.get(right, key),
					`${at}/${shown}`,
					arrayIndex ? context : known ? key : "unknown",
				);
			}
			return;
		}
		out.push(at || "/");
	};
	walk(a, b, "", "");
	return [...new Set(out)].slice(0, 6);
}

export function canonical(value: unknown): string {
	return (
		JSON.stringify(value, (_key, item: unknown) =>
			item instanceof Map ? [...item] : item instanceof Set ? [...item] : item,
		) ?? "null"
	);
}

export function compareAnswers(partial: Record<string, string>, full: Record<string, string>) {
	const readers: Record<string, string> = {};
	const paths: Record<string, string[]> = {};
	const digests: Record<string, { partial: string; full: string }> = {};
	for (const key of new Set([...Object.keys(partial), ...Object.keys(full)])) {
		if (!Object.hasOwn(partial, key) || !Object.hasOwn(full, key)) {
			readers[key] = Object.hasOwn(partial, key) ? "partial only" : "full only";
			continue;
		}
		const a = partial[key]!;
		const b = full[key]!;
		if (/^\{"(?:threw|pastBound)":/.test(a) || /^\{"(?:threw|pastBound)":/.test(b)) {
			readers[key] = "unanswered";
		} else if (a === b) {
			readers[key] = "equal";
		} else {
			readers[key] = "differ";
			paths[key] = diffJsonPointers(JSON.parse(a), JSON.parse(b));
			digests[key] = { partial: sha256(a), full: sha256(b) };
		}
	}
	const counts: Record<string, number> = {};
	for (const verdict of Object.values(readers)) counts[verdict] = (counts[verdict] ?? 0) + 1;
	return { counts, differ: Object.keys(readers).filter(key => readers[key] !== "equal"), readers, paths, digests };
}

export interface ReplayComparisonRun {
	result: ReplayProcessResult;
	events: readonly ReplayEvent[];
}

export interface ReplayComparisonInput {
	manifest: ReplayManifest;
	stop: ReplayStop;
	partial: ReplayComparisonRun;
	full: ReplayComparisonRun;
	/**
	 * The reader a control run's fault leaves without an answer on the partial way. The comparison also takes the full
	 * way's calls of it that the partial way never answered out of the full way's readers and pairs the rest again.
	 */
	omitted?: string;
}

export async function compareReplayRuns(input: ReplayComparisonInput): Promise<ReplayFailure[]> {
	const { manifest, stop, partial, full } = input;
	const failures: ReplayFailure[] = [];
	const ids: ReadonlyMap<string, string>[] = [];
	try {
		ids.push(
			await mintedIdsForReplay(partial.events, manifest.runDir),
			await mintedIdsForReplay(full.events, manifest.runDir),
		);
	} catch {
		return [{ code: "mint-evidence-invalid", stop: stop.k }];
	}
	/**
	 * The bytes of `a` and `b` as the two ways compare: minted ids renamed, and a live context's compactions at its entry
	 * places without their records.
	 */
	const snapshots = async (
		a: string,
		b: string,
		target: boolean,
		reader: string | undefined,
	): Promise<[Uint8Array, Uint8Array]> => {
		const rawLeft = await confinedSnapshot(a, manifest.runDir);
		const rawRight = await confinedSnapshot(b, manifest.runDir);
		let left = target ? normalizeTargetBytes(rawLeft, ids[0]!) : normalizeMintedBytes(rawLeft, ids[0]!);
		let right = target ? normalizeTargetBytes(rawRight, ids[1]!) : normalizeMintedBytes(rawRight, ids[1]!);
		if (reader === "pi-envoy.live-context") {
			const compactions = storedCompactions(
				manifest.work.path,
				manifest.stops.filter(item => item.end <= stop.end).map(item => item.compaction),
			);
			left = new TextEncoder().encode(
				JSON.stringify(withoutRecordsAtEntries(reader, JSON.parse(new TextDecoder().decode(left)), compactions)),
			);
			right = new TextEncoder().encode(
				JSON.stringify(withoutRecordsAtEntries(reader, JSON.parse(new TextDecoder().decode(right)), compactions)),
			);
		}
		return [left, right];
	};
	const compareFiles = async (
		a: string | undefined | null,
		b: string | undefined | null,
		code: string,
		operation?: number,
		reader?: string,
		target = false,
	): Promise<void> => {
		if (!a || !b) {
			failures.push({ code: `${code}-missing`, stop: stop.k, operation });
			return;
		}
		try {
			const [left, right] = await snapshots(a, b, target, reader);
			if (Buffer.compare(left, right) === 0) return;
			let pointers = ["/"];
			try {
				pointers = diffJsonPointers(
					JSON.parse(new TextDecoder().decode(left)),
					JSON.parse(new TextDecoder().decode(right)),
				);
			} catch {
				pointers = ["/"];
			}
			if (pointers.length === 0) pointers = ["/"];
			for (const pointer of pointers)
				failures.push({
					code,
					stop: stop.k,
					operation,
					path: pointer,
					digest: sha256(new TextEncoder().encode(`${sha256(left)}:${sha256(right)}`)),
				});
		} catch {
			failures.push({ code: `${code}-snapshot-invalid`, stop: stop.k, operation });
		}
	};
	const restoreQuery = async (event: ReaderEvent): Promise<boolean> => {
		if (!event.queryFile) return false;
		try {
			const query: unknown = JSON.parse(
				new TextDecoder().decode(await confinedSnapshot(event.queryFile, manifest.runDir)),
			);
			return query === "restore";
		} catch {
			return false;
		}
	};
	/**
	 * A bounded `restore` read of the replay ledger answers its newest entries and hands the rest to its omissions, which
	 * the delivery ledger answers from every entry. So each entry it answers must be one the full way answers, and each
	 * the full way answers that it left out must be one its omissions may hold at the read's clock, the children's
	 * fixed `resumeAt`.
	 */
	const compareLedgerRestore = async (a: ReaderEvent, b: ReaderEvent): Promise<void> => {
		const code = "reader-answer-mismatch";
		if (!a.answerFile || !b.answerFile) {
			failures.push({ code: `${code}-missing`, stop: stop.k, operation: a.operation });
			return;
		}
		let partialAnswer: unknown;
		let fullAnswer: unknown;
		try {
			const [left, right] = await snapshots(a.answerFile, b.answerFile, false, a.reader);
			if (Buffer.compare(left, right) === 0) return;
			partialAnswer = JSON.parse(new TextDecoder().decode(left));
			fullAnswer = JSON.parse(new TextDecoder().decode(right));
		} catch {
			failures.push({ code: `${code}-snapshot-invalid`, stop: stop.k, operation: a.operation });
			return;
		}
		const fail = (failure: string, pointer: string, value: unknown): void => {
			failures.push({
				code: failure,
				stop: stop.k,
				operation: a.operation,
				path: pointer,
				digest: sha256(JSON.stringify(value) ?? "null"),
			});
		};
		if (!isLedgerAnswer(partialAnswer) || !isLedgerAnswer(fullAnswer)) {
			fail(code, "/", [partialAnswer, fullAnswer]);
			return;
		}
		const { ledger: partialLedger, omitted, ...partialRest } = partialAnswer;
		const { ledger: fullLedger, ...fullRest } = fullAnswer;
		for (const pointer of diffJsonPointers(partialRest, fullRest)) fail(code, pointer, [partialRest, fullRest]);
		const fullEntries = new Set(fullLedger.map(entry => JSON.stringify(entry)));
		const partialEntries = new Set(partialLedger.map(entry => JSON.stringify(entry)));
		const extra = partialLedger.flatMap((entry, index) => (fullEntries.has(JSON.stringify(entry)) ? [] : [index]));
		for (const index of extra.slice(0, 6))
			fail("reader-ledger-entry-extra", `/ledger/${index}`, partialLedger[index]);
		const missing = fullLedger.flatMap((entry, index) => (partialEntries.has(JSON.stringify(entry)) ? [] : [index]));
		if (missing.length === 0) return;
		const covered =
			omitted === undefined ? () => false : await omissionCover(manifest.pluginEntries, omitted, stop.resumeAt);
		if (!covered) {
			failures.push({ code: "reader-omission-module-missing", stop: stop.k, operation: a.operation });
			return;
		}
		const uncovered = missing.filter(index => !covered(fullLedger[index]));
		for (const index of uncovered.slice(0, 6))
			fail("reader-omission-uncovered", `/ledger/${index}`, fullLedger[index]);
	};
	const requests = (run: ReplayComparisonRun): RequestEvent[] =>
		run.events
			.filter(
				(event): event is RequestEvent =>
					event.kind === "request" && event.service === "hindsight" && event.point === "received" && !event.probe,
			)
			.sort((a, b) => a.order - b.order);
	const leftRequests = requests(partial);
	const rightRequests = requests(full);
	if (leftRequests.length !== rightRequests.length) failures.push({ code: "request-count-mismatch", stop: stop.k });
	for (let index = 0; index < Math.min(leftRequests.length, rightRequests.length); index++) {
		const a = leftRequests[index]!;
		const b = rightRequests[index]!;
		if (
			a.requestKind !== b.requestKind ||
			a.method !== b.method ||
			a.turnOwned !== b.turnOwned ||
			a.phase !== b.phase
		) {
			failures.push({ code: "request-order-mismatch", stop: stop.k, operation: a.operation });
		}
		if (a.bodyFile !== null || b.bodyFile !== null || a.bodyDigest !== sha256("") || b.bodyDigest !== sha256("")) {
			await compareFiles(a.bodyFile, b.bodyFile, "request-body-mismatch", a.operation);
		}
		await compareFiles(a.targetFile, b.targetFile, "request-target-mismatch", a.operation, undefined, true);
	}
	for (const run of [partial, full]) {
		if (!requests(run).some(event => event.requestKind === "retain" && event.turnOwned))
			failures.push({ code: "retain-missing", stop: stop.k, way: run.result.way });
	}
	// Only the turn's completions are compared: the provider's model listing and models.dev catalog answers are discovery traffic.
	const firstModel = (run: ReplayComparisonRun) =>
		run.events.find(
			(event): event is RequestEvent =>
				event.kind === "request" &&
				event.service === "model" &&
				event.requestKind === "completion" &&
				event.point === "received" &&
				event.turnOwned,
		);
	const aModel = firstModel(partial);
	const bModel = firstModel(full);
	if (aModel?.method !== bModel?.method) failures.push({ code: "provider-route-mismatch", stop: stop.k });
	await compareFiles(aModel?.bodyFile, bModel?.bodyFile, "provider-request-mismatch", aModel?.operation);
	await compareFiles(
		aModel?.targetFile,
		bModel?.targetFile,
		"provider-target-mismatch",
		aModel?.operation,
		undefined,
		true,
	);
	const markers = (run: ReplayComparisonRun) =>
		run.events
			.filter(
				event =>
					event.kind === "write" &&
					event.point === "entry" &&
					event.entryType === "hindsight_append" &&
					event.turnOwned,
			)
			.sort((a, b) => a.order - b.order);
	const leftMarkers = markers(partial);
	const rightMarkers = markers(full);
	if (leftMarkers.length === 0 || leftMarkers.length !== rightMarkers.length)
		failures.push({ code: "marker-count-mismatch", stop: stop.k });
	for (let index = 0; index < Math.min(leftMarkers.length, rightMarkers.length); index++) {
		const a = leftMarkers[index]!;
		const b = rightMarkers[index]!;
		if (a.kind === "write" && b.kind === "write")
			await compareFiles(a.entryFile, b.entryFile, "marker-mismatch", a.operation);
	}
	const aReaders = comparedReaders(partial);
	const bReaders = comparedReaders(full);
	/** Compares the partial way's reader call at `left` with the full way's at `right`, naming both on each failure. */
	const compareReaders = async (left: number, right: number): Promise<void> => {
		const a = aReaders[left]!;
		const b = bReaders[right]!;
		const from = failures.length;
		if (a.reader !== b.reader || a.phase !== b.phase)
			failures.push({
				code: "reader-parity-mismatch",
				stop: stop.k,
				operation: a.operation,
				digest: sha256(a.reader),
			});
		if (
			a.reader === "pi-envoy.replay-ledger" &&
			b.reader === a.reader &&
			(await restoreQuery(a)) &&
			(await restoreQuery(b))
		)
			await compareLedgerRestore(a, b);
		else await compareFiles(a.answerFile, b.answerFile, "reader-answer-mismatch", a.operation, a.reader);
		if (a.queryFile || b.queryFile)
			await compareFiles(a.queryFile, b.queryFile, "reader-query-mismatch", a.operation);
		const pair: ReplayReaderPair = { partial: readerCall(a, left), full: readerCall(b, right) };
		for (let index = from; index < failures.length; index++) failures[index] = { ...failures[index]!, pair };
	};
	const omitted = input.omitted === undefined ? [] : omittedCalls(partial, aReaders, bReaders, input.omitted);
	if (aReaders.length !== bReaders.length && omitted.length === 0)
		failures.push({ code: "reader-parity-mismatch", stop: stop.k });
	for (let index = 0; index < Math.min(aReaders.length, bReaders.length); index++) await compareReaders(index, index);
	if (omitted.length > 0) {
		for (const index of omitted)
			failures.push({
				code: "reader-parity-mismatch",
				stop: stop.k,
				pair: { partial: null, full: readerCall(bReaders[index]!, index) },
			});
		const kept = bReaders.flatMap((_, index) => (omitted.includes(index) ? [] : [index]));
		if (aReaders.length !== kept.length) failures.push({ code: "reader-parity-mismatch", stop: stop.k });
		// A pair before the first call taken out is the same in both pairings, and was compared above.
		for (let index = 0; index < Math.min(aReaders.length, kept.length); index++)
			if (kept[index] !== index) await compareReaders(index, kept[index]!);
	}
	return failures;
}

function readerCall(event: ReaderEvent, index: number): ReplayReaderCall {
	return { index, reader: event.reader, phase: event.phase };
}

/**
 * The reader calls a comparison pairs, in order, at `point`: pi-envoy's and pi-legion's at the open and before the
 * turn's first request. It compares the answers their `end` points hold.
 */
function comparedReaders(run: ReplayComparisonRun, point: "begin" | "end" = "end"): ReaderEvent[] {
	const end =
		run.events.find(
			event =>
				event.kind === "request" &&
				event.service === "model" &&
				event.requestKind === "completion" &&
				event.point === "sent" &&
				event.turnOwned,
		)?.order ?? Infinity;
	return run.events
		.filter(
			(event): event is ReaderEvent =>
				event.kind === "reader" &&
				(event.reader.startsWith("pi-envoy.") || event.reader.startsWith("pi-legion.")) &&
				event.point === point &&
				(event.phase === "open" || event.phase === "state" || (event.phase === "turn" && event.order < end)),
		)
		.sort((a, b) => a.order - b.order);
}

/**
 * The places among `full`, the full way's compared answers, of the calls of `reader` that the partial way began and
 * never answered. The k-th call of the reader in a phase on one way is its k-th call in that phase on the other, so
 * each of the partial way's compared calls of it that no answer of the same operation followed takes out the full
 * way's call of it at the same rank in the same phase.
 */
function omittedCalls(
	run: ReplayComparisonRun,
	partial: readonly ReaderEvent[],
	full: readonly ReaderEvent[],
	reader: string,
): number[] {
	const begins = comparedReaders(run, "begin").filter(begin => begin.reader === reader);
	const omitted: number[] = [];
	for (const begin of begins) {
		if (partial.some(end => end.reader === reader && end.operation === begin.operation && end.order > begin.order))
			continue;
		const rank = begins.filter(item => item.phase === begin.phase && item.order < begin.order).length;
		const calls = full.flatMap((call, index) =>
			call.reader === reader && call.phase === begin.phase ? [index] : [],
		);
		if (rank < calls.length) omitted.push(calls[rank]!);
	}
	return omitted.sort((a, b) => a - b);
}
