/**
 * `entry_patch` records of a session transcript, as every reader of the file applies them.
 * Whole-file readers use `applyEntryPatches`; readers of windows use `EntryPatchReplay`.
 * Records apply in file order to the last entry with their target id, even when read
 * before that target. This module uses no Node API and can run in a browser.
 */
import { cloneJsonTree } from "./json-clone";
import { isRecord } from "./type-guards";

export const ENTRY_PATCH_CUSTOM_TYPE = "entry_patch";

export interface EntryPatchContentBlock {
	readonly type: string;
}

export type EntryPatchContent = string | readonly EntryPatchContentBlock[];

export interface EntryFieldsPatch {
	readonly warning?: string;
	readonly tokensAfter?: number;
	readonly preserveData?: object;
	readonly content?: EntryPatchContent;
}

export interface MessageFieldsPatch {
	readonly retryRecovery?: object;
	readonly errorMessage?: string;
	/** How omp shows the reworded failure, when that differs from `errorMessage`. */
	readonly errorDisplayMessage?: string;
	readonly continued?: true;
	readonly contextSnapshot?: object;
	readonly elidedOutputTokens?: number;
	readonly prunedAt?: number;
	readonly content?: EntryPatchContent;
}

export interface EntryPatch {
	readonly entryId: string;
	readonly entry?: EntryFieldsPatch;
	readonly message?: MessageFieldsPatch;
}

export interface EntryPatchData {
	readonly patches: readonly EntryPatch[];
}

export interface EntryPatchRecord {
	readonly type: "custom";
	readonly customType: typeof ENTRY_PATCH_CUSTOM_TYPE;
	readonly id?: string;
	readonly data?: unknown;
}

export type EntryPatchSkipReason = "malformed" | "missing-target" | "misfit";

export interface EntryPatchSkip {
	readonly reason: EntryPatchSkipReason;
	readonly recordId: string | undefined;
	readonly entryId?: string;
}

export interface EntryPatchHooks<E extends object> {
	readonly onSkip?: (skip: EntryPatchSkip) => void;
	/** A patch replaced a message's content, invalidating values cached on that message. */
	readonly onMessageContentSet?: (entry: E) => void;
}

export interface EntryPatchTargets<E extends object> {
	get(entryId: string): E | undefined;
}

export interface ApplyEntryPatchesOptions<E extends object> extends EntryPatchHooks<E> {
	readonly targets?: EntryPatchTargets<E>;
}

type PatchField = `entry.${keyof EntryFieldsPatch}` | `message.${keyof MessageFieldsPatch}`;

const CONTENT_TAKES_STRING: Readonly<Record<string, boolean>> = {
	user: true,
	developer: true,
	assistant: false,
	toolResult: false,
};

function isContentBlock(block: unknown): block is EntryPatchContentBlock {
	if (!isRecord(block) || typeof block.type !== "string") return false;
	switch (block.type) {
		case "text":
			return typeof block.text === "string";
		case "image":
			return typeof block.data === "string";
		default:
			return true;
	}
}

function isContent(value: unknown): value is EntryPatchContent {
	return typeof value === "string" || (Array.isArray(value) && value.every(isContentBlock));
}

function isCount(value: unknown): value is number | undefined {
	return value === undefined || (typeof value === "number" && Number.isFinite(value));
}

function isEntryFields(value: unknown): value is EntryFieldsPatch {
	return (
		isRecord(value) &&
		(value.warning === undefined || typeof value.warning === "string") &&
		isCount(value.tokensAfter) &&
		(value.preserveData === undefined || isRecord(value.preserveData)) &&
		(value.content === undefined || isContent(value.content))
	);
}

function isMessageFields(value: unknown): value is MessageFieldsPatch {
	return (
		isRecord(value) &&
		(value.retryRecovery === undefined || isRecord(value.retryRecovery)) &&
		(value.errorMessage === undefined || typeof value.errorMessage === "string") &&
		(value.errorDisplayMessage === undefined || typeof value.errorDisplayMessage === "string") &&
		(value.continued === undefined || value.continued === true) &&
		(value.contextSnapshot === undefined || isRecord(value.contextSnapshot)) &&
		isCount(value.elidedOutputTokens) &&
		isCount(value.prunedAt) &&
		(value.content === undefined || isContent(value.content))
	);
}

function isEntryPatch(value: unknown): value is EntryPatch {
	return (
		isRecord(value) &&
		typeof value.entryId === "string" &&
		(value.entry === undefined || isEntryFields(value.entry)) &&
		(value.message === undefined || isMessageFields(value.message))
	);
}

export function isEntryPatchData(value: unknown): value is EntryPatchData {
	return isRecord(value) && Array.isArray(value.patches) && value.patches.every(isEntryPatch);
}

export function isEntryPatchRecord<E extends object>(entry: E): entry is E & EntryPatchRecord {
	return isRecord(entry) && entry.type === "custom" && entry.customType === ENTRY_PATCH_CUSTOM_TYPE;
}

export function entryPatchesOf(record: EntryPatchRecord): readonly EntryPatch[] | undefined {
	const data = record.data;
	return isEntryPatchData(data) ? data.patches : undefined;
}

export const ENTRY_PATCH_MARKER: Uint8Array = new TextEncoder().encode(JSON.stringify(ENTRY_PATCH_CUSTOM_TYPE));
const MARKER_ANCHOR = ENTRY_PATCH_MARKER.indexOf(0x5f);

/** Index of the first marker at or after `from`, or -1; parse only lines that may hold a record. */
export function entryPatchMarkerAt(bytes: Uint8Array, from = 0): number {
	const anchor = ENTRY_PATCH_MARKER[MARKER_ANCHOR]!;
	const lastStart = bytes.length - ENTRY_PATCH_MARKER.length;
	for (let at = bytes.indexOf(anchor, from + MARKER_ANCHOR); at !== -1; at = bytes.indexOf(anchor, at + 1)) {
		const start = at - MARKER_ANCHOR;
		if (start > lastStart) return -1;
		let matched = 0;
		while (matched < ENTRY_PATCH_MARKER.length && bytes[start + matched] === ENTRY_PATCH_MARKER[matched]) matched++;
		if (matched === ENTRY_PATCH_MARKER.length) return start;
	}
	return -1;
}

/** Records among the JSON lines of a transcript window, in file order. */
export function entryPatchRecordsIn(text: string): EntryPatchRecord[] {
	const records: EntryPatchRecord[] = [];
	if (!text.includes(ENTRY_PATCH_CUSTOM_TYPE)) return records;
	for (const line of text.split("\n")) {
		if (!line.includes(ENTRY_PATCH_CUSTOM_TYPE)) continue;
		let value: unknown;
		try {
			value = JSON.parse(line);
		} catch {
			continue;
		}
		if (isRecord(value) && isEntryPatchRecord(value)) records.push(value);
	}
	return records;
}

function recordIdOf(record: EntryPatchRecord): string | undefined {
	return typeof record.id === "string" ? record.id : undefined;
}

/** Whether every named field and content shape fits this entry's kind and role. */
export function entryAcceptsPatch(entry: object, patch: EntryPatch): boolean {
	if (!isRecord(entry)) return false;
	const fields = patch.entry;
	if (fields) {
		const compactionFields =
			fields.warning !== undefined || fields.tokensAfter !== undefined || fields.preserveData !== undefined;
		if (compactionFields && entry.type !== "compaction") return false;
		if (fields.content !== undefined && entry.type !== "custom_message") return false;
	}
	const message = patch.message;
	if (!message) return true;
	if (entry.type !== "message" || !isRecord(entry.message)) return false;
	const role = entry.message.role;
	const assistantFields =
		message.retryRecovery !== undefined ||
		message.errorMessage !== undefined ||
		message.errorDisplayMessage !== undefined ||
		message.continued !== undefined ||
		message.contextSnapshot !== undefined ||
		message.elidedOutputTokens !== undefined;
	if (assistantFields && role !== "assistant") return false;
	if (message.prunedAt !== undefined && role !== "toolResult") return false;
	if (message.content === undefined) return true;
	return (
		typeof role === "string" &&
		Object.hasOwn(CONTENT_TAKES_STRING, role) &&
		(CONTENT_TAKES_STRING[role] === true || typeof message.content !== "string")
	);
}

export function patchFitsMessageRole(patch: EntryPatch, role: string): boolean {
	return entryAcceptsPatch({ type: "message", message: { role } }, patch);
}

function ownCopy<T>(holder: object, key: string, value: T): T {
	return Object.getOwnPropertyDescriptor(holder, key)?.value === value ? value : cloneJsonTree(value);
}

const TAKE_EVERY_FIELD = (): boolean => true;

function writeFields<E extends object>(
	entry: E,
	patch: EntryPatch,
	hooks: EntryPatchHooks<E> | undefined,
	take: (field: PatchField) => boolean,
): boolean {
	if (!isRecord(entry)) return false;
	const target: Record<string, unknown> = entry;
	let claimed = false;
	const fields = patch.entry;
	if (fields && target.type === "compaction") {
		if (fields.warning !== undefined && take("entry.warning")) {
			target.warning = fields.warning;
			claimed = true;
		}
		if (fields.tokensAfter !== undefined && take("entry.tokensAfter")) {
			target.tokensAfter = fields.tokensAfter;
			claimed = true;
		}
		if (fields.preserveData !== undefined && take("entry.preserveData")) {
			target.preserveData = ownCopy(target, "preserveData", fields.preserveData);
			claimed = true;
		}
	}
	if (fields?.content !== undefined && target.type === "custom_message" && take("entry.content")) {
		target.content = ownCopy(target, "content", fields.content);
		claimed = true;
	}
	const patched = patch.message;
	if (!patched || target.type !== "message") return claimed;
	const message = target.message;
	if (!isRecord(message)) return claimed;
	if (message.role === "assistant") {
		if (patched.retryRecovery !== undefined && take("message.retryRecovery")) {
			message.retryRecovery = ownCopy(message, "retryRecovery", patched.retryRecovery);
			claimed = true;
		}
		if (patched.errorMessage !== undefined && take("message.errorMessage")) {
			message.errorMessage = patched.errorMessage;
			claimed = true;
		}
		if (patched.errorDisplayMessage !== undefined && take("message.errorDisplayMessage")) {
			message.errorDisplayMessage = patched.errorDisplayMessage;
			claimed = true;
		}
		if (patched.continued !== undefined && take("message.continued")) {
			message.continued = patched.continued;
			claimed = true;
		}
		if (patched.contextSnapshot !== undefined && take("message.contextSnapshot")) {
			message.contextSnapshot = ownCopy(message, "contextSnapshot", patched.contextSnapshot);
			claimed = true;
		}
		if (patched.elidedOutputTokens !== undefined && take("message.elidedOutputTokens")) {
			message.elidedOutputTokens = patched.elidedOutputTokens;
			claimed = true;
		}
	}
	if (patched.prunedAt !== undefined && message.role === "toolResult" && take("message.prunedAt")) {
		message.prunedAt = patched.prunedAt;
		claimed = true;
	}
	if (patched.content !== undefined && "content" in message && take("message.content")) {
		claimed = true;
		if (Object.getOwnPropertyDescriptor(message, "content")?.value !== patched.content) {
			message.content = cloneJsonTree(patched.content);
			hooks?.onMessageContentSet?.(entry);
		}
	}
	return claimed;
}

/** Set accepted fields, copying object values so later mutations cannot alter the record. */
export function setPatchedFields<E extends object>(entry: E, patch: EntryPatch, hooks?: EntryPatchHooks<E>): void {
	writeFields(entry, patch, hooks, TAKE_EVERY_FIELD);
}

function entriesById<E extends object>(entries: readonly E[]): Map<string, E> {
	const byId = new Map<string, E>();
	for (const entry of entries) {
		const id = entryPatchTargetId(entry);
		if (id !== undefined) byId.set(id, entry);
	}
	return byId;
}

export function entryPatchTargetId(entry: object): string | undefined {
	if (!isRecord(entry) || entry.type === "session") return undefined;
	return typeof entry.id === "string" ? entry.id : undefined;
}

/** Apply records in file order; malformed records, missing targets and misfits are reported and skipped. */
export function applyEntryPatches<E extends object>(
	entries: readonly E[],
	options: ApplyEntryPatchesOptions<E> = {},
): boolean {
	let lookup = options.targets;
	let changed = false;
	for (const entry of entries) {
		if (!isEntryPatchRecord(entry)) continue;
		const patches = entryPatchesOf(entry);
		if (!patches) {
			options.onSkip?.({ reason: "malformed", recordId: recordIdOf(entry) });
			continue;
		}
		lookup ??= entriesById(entries);
		for (const patch of patches) {
			const target = lookup.get(patch.entryId);
			if (!target) {
				options.onSkip?.({ reason: "missing-target", recordId: recordIdOf(entry), entryId: patch.entryId });
				continue;
			}
			if (!entryAcceptsPatch(target, patch)) {
				options.onSkip?.({ reason: "misfit", recordId: recordIdOf(entry), entryId: patch.entryId });
				continue;
			}
			setPatchedFields(target, patch, options);
			changed = true;
		}
	}
	return changed;
}

interface LineOrder {
	readonly window: number;
	readonly index: number;
}

interface PatchOrder extends LineOrder {
	readonly patch: number;
}

function isLineAtOrAfter(a: LineOrder, b: LineOrder): boolean {
	return a.window !== b.window ? a.window > b.window : a.index >= b.index;
}

function isAtOrAfter(a: PatchOrder, b: PatchOrder): boolean {
	if (a.window !== b.window || a.index !== b.index) return isLineAtOrAfter(a, b);
	return a.patch >= b.patch;
}

interface HeldPatch {
	readonly patch: EntryPatch;
	readonly order: PatchOrder;
	readonly recordId: string | undefined;
}

const ABSENT: unique symbol = Symbol("absent");

interface HeldTarget<E extends object> {
	readonly entry: E;
	readonly at: LineOrder;
	readonly setBy: Map<PatchField, PatchOrder>;
	readonly original: Map<PatchField, unknown>;
	/** JSON of other lines read with this id, before the held target. */
	readonly seen: Set<string>;
}

function fieldPlace(entry: object, field: PatchField): { holder: Record<string, unknown>; key: string } | undefined {
	if (!isRecord(entry)) return undefined;
	const key = field.slice(field.indexOf(".") + 1);
	if (field.startsWith("entry.")) return { holder: entry, key };
	return isRecord(entry.message) ? { holder: entry.message, key } : undefined;
}

/** The held line as originally read, before any records set its fields. */
function lineOf<E extends object>(held: HeldTarget<E>): string {
	const originals = new Map<object, Map<string, unknown>>();
	for (const [field, value] of held.original) {
		const place = fieldPlace(held.entry, field);
		if (!place) continue;
		const keys = originals.get(place.holder) ?? new Map<string, unknown>();
		keys.set(place.key, value);
		originals.set(place.holder, keys);
	}
	return JSON.stringify(held.entry, function (this: object, key: string, value: unknown) {
		const keys = originals.get(this);
		if (!keys?.has(key)) return value;
		const original = keys.get(key);
		return original === ABSENT ? undefined : original;
	});
}

/**
 * Replay one transcript's records across windows, in either read order. A later
 * line with a duplicate id takes the records; the earlier target is restored.
 * `add` returns prior entries changed by a record or restored by a later target.
 * Readers that restart after a rewrite must call `clear` first.
 */
export class EntryPatchReplay<E extends object> {
	readonly #hooks: EntryPatchHooks<E>;
	readonly #held = new Map<string, HeldTarget<E>>();
	readonly #patches = new Map<string, HeldPatch[]>();
	#lastWindow = -1;

	constructor(hooks: EntryPatchHooks<E> = {}) {
		this.#hooks = hooks;
	}

	get(entryId: string): E | undefined {
		return this.#held.get(entryId)?.entry;
	}

	add(entries: readonly E[], start?: number): E[] {
		const window = start ?? this.#lastWindow + 1;
		if (window > this.#lastWindow) this.#lastWindow = window;
		const arrived = new Set<E>();
		const changed = new Set<E>();
		for (let index = 0; index < entries.length; index++) {
			const entry = entries[index]!;
			const id = entryPatchTargetId(entry);
			if (id === undefined) continue;
			const target = this.#arrive(entry, { window, index }, this.#held.get(id), changed);
			if (!target) continue;
			this.#held.set(id, target);
			arrived.add(entry);
		}
		for (const entry of arrived) {
			const id = entryPatchTargetId(entry)!;
			const held = this.#held.get(id);
			if (held?.entry !== entry) continue;
			for (const patch of this.#patches.get(id) ?? []) this.#apply(held, id, patch, changed);
		}
		for (let index = 0; index < entries.length; index++) {
			const entry = entries[index]!;
			if (!isEntryPatchRecord(entry)) continue;
			const recordId = recordIdOf(entry);
			const patches = entryPatchesOf(entry);
			if (!patches) {
				this.#hooks.onSkip?.({ reason: "malformed", recordId });
				continue;
			}
			for (let at = 0; at < patches.length; at++) {
				const patch = patches[at]!;
				const held: HeldPatch = { patch, order: { window, index, patch: at }, recordId };
				const read = this.#patches.get(patch.entryId);
				if (read) read.push(held);
				else this.#patches.set(patch.entryId, [held]);
				const target = this.#held.get(patch.entryId);
				if (target) this.#apply(target, patch.entryId, held, changed);
			}
		}
		const earlier: E[] = [];
		for (const entry of changed) if (!arrived.has(entry)) earlier.push(entry);
		return earlier;
	}

	forget(entryId: string): void {
		this.#held.delete(entryId);
		this.#patches.delete(entryId);
	}

	clear(): void {
		this.#held.clear();
		this.#patches.clear();
		this.#lastWindow = -1;
	}

	#arrive(entry: E, at: LineOrder, held: HeldTarget<E> | undefined, changed: Set<E>): HeldTarget<E> | undefined {
		if (!held) return { entry, at, setBy: new Map(), original: new Map(), seen: new Set() };
		if (held.entry === entry) return isLineAtOrAfter(at, held.at) ? { ...held, at, setBy: new Map() } : undefined;
		const line = JSON.stringify(entry);
		const heldLine = lineOf(held);
		const reread = line === heldLine;
		if (!reread) {
			if (held.seen.has(line)) return undefined;
			if (!isLineAtOrAfter(at, held.at)) {
				held.seen.add(line);
				return undefined;
			}
			held.seen.add(heldLine);
		}
		if (this.#restore(held)) changed.add(held.entry);
		return { entry, at: reread ? held.at : at, setBy: new Map(), original: new Map(), seen: held.seen };
	}

	#apply(held: HeldTarget<E>, id: string, { patch, order, recordId }: HeldPatch, changed: Set<E>): void {
		const { entry: target, setBy, original } = held;
		if (!entryAcceptsPatch(target, patch)) {
			this.#hooks.onSkip?.({ reason: "misfit", recordId, entryId: id });
			return;
		}
		const take = (field: PatchField): boolean => {
			const prior = setBy.get(field);
			if (prior && isAtOrAfter(prior, order)) return false;
			if (!original.has(field)) {
				const place = fieldPlace(target, field);
				const own = place && Object.getOwnPropertyDescriptor(place.holder, place.key);
				original.set(field, own ? own.value : ABSENT);
			}
			setBy.set(field, order);
			return true;
		};
		if (writeFields(target, patch, this.#hooks, take)) changed.add(target);
	}

	#restore(held: HeldTarget<E>): boolean {
		for (const [field, value] of held.original) {
			const place = fieldPlace(held.entry, field);
			if (!place) continue;
			if (value === ABSENT) delete place.holder[place.key];
			else place.holder[place.key] = value;
			if (field === "message.content") this.#hooks.onMessageContentSet?.(held.entry);
		}
		return held.original.size > 0;
	}
}
