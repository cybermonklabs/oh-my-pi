import {
	applyShakeRegions,
	type ProgressiveShakeItem,
	type ShakeActionLevel,
	type ShakeApplicationItem,
	type ShakeApplicationRegion,
	stampShakeRewrite,
} from "@oh-my-pi/pi-agent-core/compaction";
import { isRecord } from "@oh-my-pi/pi-utils";
import type { AssistantMessage, ToolResultMessage } from "@oh-my-pi/pi-ai";
import type { SessionStoreMask } from "../secrets/session-store-mask";
import { MARKER_PREFIX } from "../secrets/session-store-matcher";
import { isColdEntry, setOwnField } from "./cold-entries";
import { INTERRUPTED_THINKING_MESSAGE_TYPE, stripImagesFromMessage } from "./messages";
import type { CustomEntry, FileEntry, SessionEntry } from "./session-entries";
import { getLatestCompactionEntry, getOpenAiRemoteCompactionPayload } from "./session-context";
import { type IdleCompactionMarkerInfo, isIdleCompactionMarkerInfo } from "./compaction/labels";

import { maskEntryFields, maskMessageFields, maskSessionEntry, maskStoredData } from "./session-entry-mask";
import {
	isPersistenceTruncatedString,
	MAX_PERSIST_CHARS,
	persistedPrefixLength,
	persistedText,
	TRUNCATION_NOTICE,
} from "./session-persistence";
import { SHAKE_DELTA_TYPE } from "./compaction/types";

export { SHAKE_DELTA_TYPE };

type PersistedSpan = { end: number; digest: string };
type Replacement = { replacement: string; replacementTokens: number; level: ShakeActionLevel };
/** Sparse edits address an ancestor entry, never the transient message index. */
export type ShakeEdit = { entryId: string } & (
	| { kind: "images" | "thinking" | "suppressNote" }
	| { kind: "prune"; toolCallId: string; notice: string }
	| (Replacement &
			(
				| {
						kind: "block" | "prose";
						blockIndex: number;
						start: number;
						end: number;
						tokens: number;
						digest: string;
						persisted?: PersistedSpan;
				  }
				| { kind: "toolResult"; toolCallId: string; digest: string; persistedDigest?: string }
				| { kind: "toolExchange"; assistantId: string; toolCallId: string; toolName: string; callTokens: number }
			))
);
type PassageEdit = Extract<ShakeEdit, { kind: "block" | "prose" }>;
/** A single ordered pass, including its replay timestamp and provider usage adjustment. */
export interface ShakeDelta {
	at: number;
	ops: ShakeEdit[];
	/** Display-only summary of this pass, recorded atomically with its reductions. */
	marker?: IdleCompactionMarkerInfo;
	anchor?: {
		entryId: string;
		tokensRemoved: number;
		contextSnapshot: NonNullable<AssistantMessage["contextSnapshot"]>;
	};
}

type SpliceRegion = Extract<ShakeApplicationRegion, { kind: "block" | "prose" }>;
// A previous model-only splice can move the persisted cutoff even when the new text fits the cap.
// Key by content identity, not transient block index (thinking/collapse can shift later blocks).
const projectedCutoff = Symbol("shake.persistedPrefixLength");
type TextSource = { key: object & { [projectedCutoff]?: number }; text: string };

/** How much of the text of `source` the store keeps where it cuts the text the source began as. */
function cutoffOf(source: TextSource): number {
	return source.key[projectedCutoff] ?? persistedPrefixLength(source.text);
}

function textSource(entry: SpliceRegion["entry"], blockIndex: number): TextSource | undefined {
	const owner = entry.type === "message" ? entry.message : entry;
	if (!("content" in owner)) return;
	if (typeof owner.content === "string") return { key: owner, text: owner.content };
	const block = Array.isArray(owner.content) ? owner.content[blockIndex] : undefined;
	if (block?.type === "text") return { key: block, text: block.text };
}

function observeSplice(region: SpliceRegion, replacement: string) {
	const source = textSource(region.entry, region.blockIndex);
	if (!source) return;
	const cutoff = cutoffOf(source);
	if (cutoff >= source.text.length) return;
	const nextCutoff =
		region.start >= cutoff
			? cutoff
			: region.end === source.text.length
				? Number.POSITIVE_INFINITY
				: cutoff - (Math.min(cutoff, region.end) - region.start) + replacement.length;
	return () => {
		const next = textSource(region.entry, region.blockIndex);
		if (next) next.key[projectedCutoff] = nextCutoff;
	};
}

const digest = (text: string) => Bun.hash.wyhash(text, 0n).toString(16);
// Ignore image blocks: a later image-only prune does not invalidate a result's text replacement.
function resultDigest(content: readonly { type: string; text?: string }[], persisted = false): string {
	let hash = 0n;
	for (const block of content) {
		if (block.type === "text") {
			const signed =
				"textSignature" in block && typeof block.textSignature === "string" && block.textSignature.length > 0;
			hash = Bun.hash.wyhash(persisted && !signed ? persistedText(block.text!) : block.text!, hash);
		}
	}
	return hash.toString(16);
}

/** What finds a tool result by its text: whole, and as the store cuts it where it is too long for one. */
function resultDigests(content: ToolResultMessage["content"]): { digest: string; persistedDigest?: string } {
	return {
		digest: resultDigest(content),
		...(content.some(block => block.type === "text" && block.text.length > MAX_PERSIST_CHARS) && {
			persistedDigest: resultDigest(content, true),
		}),
	};
}

/** What finds the passage from `start` to `end` in the text the store cuts; undefined where the cut leaves it whole or takes all of it. */
function persistedSpan(source: TextSource, start: number, end: number): PersistedSpan | undefined {
	const cutoff = cutoffOf(source);
	if (start >= cutoff || end <= cutoff) return;
	// Only consume the truncation notice when this splice consumes the entire missing suffix.
	const tail = end === source.text.length ? TRUNCATION_NOTICE : "";
	return { end: cutoff + tail.length, digest: digest(source.text.slice(start, cutoff) + tail) };
}

/** Persist the planner's replacements, not its source entries or artifact originals. */
export function shakePlanDelta(items: readonly ProgressiveShakeItem[]): ShakeDelta {
	const ops = items.map(({ region, level, replacement, replacementTokens }): ShakeEdit => {
		const entryId = region.entry.id;
		if (region.kind === "thinking") return { kind: "thinking", entryId };
		const base = { entryId, level, replacement, replacementTokens };
		switch (region.kind) {
			case "block":
			case "prose": {
				const { kind, blockIndex, start, end, tokens } = region;
				const source = textSource(region.entry, blockIndex);
				const persisted = source && persistedSpan(source, start, end);
				return {
					...base,
					kind,
					blockIndex,
					start,
					end,
					tokens,
					digest: digest(region.originalText),
					...(persisted && { persisted }),
				};
			}
			case "toolResult": {
				const message = region.entry.message;
				if (message.role !== "toolResult") throw new Error("Shake result targets a non-result message");
				return { ...base, kind: region.kind, toolCallId: region.toolCallId, ...resultDigests(message.content) };
			}
			case "toolExchange": {
				const { kind, toolCallId, toolName, callTokens } = region;
				return { ...base, kind, toolCallId, toolName, callTokens, assistantId: region.assistantEntry.id };
			}
		}
	});
	return { at: Date.now(), ops };
}

/** Copy-on-write image removal used for both planning token savings and replay. */
export function applyShakeImages(entry: SessionEntry): { entry: SessionEntry; removed: number } {
	if (entry.type === "message") {
		const message = { ...entry.message };
		if (message.role === "fileMention") message.files = message.files.map(file => (file.image ? { ...file } : file));
		if (
			message.role === "toolResult" &&
			message.details &&
			typeof message.details === "object" &&
			"images" in message.details
		) {
			message.details = { ...message.details };
		}
		const removed = stripImagesFromMessage(message);
		if (removed) return { entry: { ...entry, message }, removed };
	} else if (entry.type === "custom_message" && Array.isArray(entry.content)) {
		const content = entry.content.filter(block => block.type !== "image");
		const removed = entry.content.length - content.length;
		if (removed) {
			if (!content.length) content.push({ type: "text", text: "[image removed]" });
			return { entry: { ...entry, content }, removed };
		}
	}
	return { entry, removed: 0 };
}

type Editable = Extract<SessionEntry, { type: "message" | "custom_message" }>;
function writable<T extends Editable>(entry: T): T {
	if (entry.type === "custom_message")
		return { ...entry, content: Array.isArray(entry.content) ? entry.content.slice() : entry.content };
	const message = { ...entry.message };
	if ("content" in message && Array.isArray(message.content)) message.content = message.content.slice();
	return { ...entry, message };
}

function nonnegative(value: unknown): value is number {
	return typeof value === "number" && Number.isSafeInteger(value) && value >= 0;
}

function isEdit(value: unknown): value is ShakeEdit {
	if (!isRecord(value) || typeof value.entryId !== "string") return false;
	switch (value.kind) {
		case "images":
		case "thinking":
		case "suppressNote":
			return true;
		case "prune":
			return typeof value.toolCallId === "string" && typeof value.notice === "string";
	}
	if (
		typeof value.replacement !== "string" ||
		!nonnegative(value.replacementTokens) ||
		(value.level !== "compact" && value.level !== "elide" && value.level !== "collapse")
	)
		return false;
	switch (value.kind) {
		case "toolResult":
			return typeof value.toolCallId === "string" && typeof value.digest === "string";
		case "toolExchange":
			return (
				typeof value.assistantId === "string" &&
				typeof value.toolName === "string" &&
				typeof value.toolCallId === "string" &&
				nonnegative(value.callTokens)
			);
		case "block":
		case "prose":
			return (
				(value.blockIndex === -1 || nonnegative(value.blockIndex)) &&
				nonnegative(value.start) &&
				nonnegative(value.end) &&
				value.start < value.end &&
				nonnegative(value.tokens) &&
				typeof value.digest === "string"
			);
		default:
			return false;
	}
}

function validAnchor(value: unknown): value is NonNullable<ShakeDelta["anchor"]> {
	if (!isRecord(value) || typeof value.entryId !== "string" || !nonnegative(value.tokensRemoved)) return false;
	const snapshot = value.contextSnapshot;
	return (
		isRecord(snapshot) &&
		nonnegative(snapshot.promptTokens) &&
		nonnegative(snapshot.nonMessageTokens) &&
		[
			"toolSchemaTokens",
			"historyRewriteTokensRemoved",
			"compactionEpoch",
			"lastMessageTimestamp",
			"archiveFrames",
		].every(key => snapshot[key] === undefined || nonnegative(snapshot[key]))
	);
}

function spliceSlot(
	entry: Editable,
	op: Extract<ShakeEdit, { kind: "block" | "prose" }>,
): { blockIndex: number; end: number } | undefined {
	const owner = entry.type === "message" ? entry.message : entry;
	if (!("content" in owner)) return;
	const match = (text: string, blockIndex: number) => {
		if (op.end <= text.length && digest(text.slice(op.start, op.end)) === op.digest)
			return { blockIndex, end: op.end };
		const disk = op.persisted;
		if (
			disk &&
			isPersistenceTruncatedString(text) &&
			nonnegative(disk.end) &&
			disk.end > op.start &&
			disk.end <= text.length &&
			digest(text.slice(op.start, disk.end)) === disk.digest
		)
			return { blockIndex, end: disk.end };
	};
	if (typeof owner.content === "string") return op.blockIndex === -1 ? match(owner.content, -1) : undefined;
	if (!Array.isArray(owner.content)) return;
	const block = owner.content[op.blockIndex];
	const slot = block?.type === "text" ? match(block.text, op.blockIndex) : undefined;
	if (slot) return slot;
	// Removing an earlier image may shift the slot. Only rebind an unambiguous match.
	let found: { blockIndex: number; end: number } | undefined;
	for (const [i, candidate] of owner.content.entries()) {
		const other = candidate.type === "text" ? match(candidate.text, i) : undefined;
		if (!other) continue;
		if (found) return;
		found = other;
	}
	return found;
}

function suppressNote(entry: Editable): Editable {
	if (entry.type === "custom_message" && entry.customType === INTERRUPTED_THINKING_MESSAGE_TYPE)
		return { ...entry, content: "", excludeFromContext: true };
	if (
		entry.type === "message" &&
		entry.message.role === "custom" &&
		entry.message.customType === INTERRUPTED_THINKING_MESSAGE_TYPE
	)
		return { ...entry, message: { ...entry.message, content: "", excludeFromContext: true } };
	return entry;
}

/** The edits of one pass on `entries[0]`, and what they need: the entries as that pass found them. */
interface HeldEdits {
	/** The target, then the call or the results its edits pair it with. */
	readonly entries: readonly Editable[];
	readonly delta: ShakeDelta;
}
const HELD_EDITS = Symbol("shake.heldEdits");
type Held = { readonly [HELD_EDITS]?: HeldEdits };

/** The fields an edit can change where its target has them. */
const REPLACED_FIELDS: ReadonlySet<string> = new Set(["content", "files", "details", "useless"]);
/** The fields an edit can also add to its target. */
const ADDED_FIELDS: ReadonlySet<string> = new Set([
	"contextSnapshot",
	"elidedOutputTokens",
	"excludeFromContext",
	"prunedAt",
	"compactedAt",
	"collapsedStub",
	"shakeRewriteAt",
]);

/** Whether a field of `entry` can lie in the cold store, or wait for an edit of a pass before. */
function readsStore(entry: Editable): boolean {
	return isColdEntry(entry) || (entry as Held)[HELD_EDITS] !== undefined;
}

// A reader takes the fields of one entry together, so the last one answers them; keeping more would hold in memory
// the bodies the cold store took out of it. Weak: the edits lead to the entries, and those to the store of a session
// that may be closed by now.
let lastSettled: { held: WeakRef<HeldEdits>; entry: Editable } | undefined;

/** The target of `held` with its edits applied, its body read back from the cold store. */
function settled(held: HeldEdits): Editable {
	if (lastSettled?.held.deref() === held) return lastSettled.entry;
	const path: SessionEntry[] = held.entries.map(entry => {
		const earlier = (entry as Held)[HELD_EDITS];
		if (earlier) return settled(earlier);
		return isColdEntry(entry) ? writable(entry) : entry;
	});
	applyPass(path, new Map(path.map((entry, index) => [entry.id, index])), held.delta);
	const entry = path[0] as Editable;
	lastSettled = { held: new WeakRef(held), entry };
	return entry;
}

// Shared by every view, by field name, as a cold entry's accessors are.
const heldEntryFields = new Map<PropertyKey, PropertyDescriptor>();
const heldMessageFields = new Map<PropertyKey, PropertyDescriptor>();

function heldField(fields: Map<PropertyKey, PropertyDescriptor>, key: PropertyKey): PropertyDescriptor {
	let field = fields.get(key);
	if (!field) {
		field = {
			get(this: Required<Held>): unknown {
				const entry = settled(this[HELD_EDITS]);
				return Reflect.get(fields === heldMessageFields && entry.type === "message" ? entry.message : entry, key);
			},
			enumerable: true,
			configurable: true,
		};
		fields.set(key, field);
	}
	return field;
}

/** `source`, an entry or its message, with each field `held` can change or the cold store holds read at its first use. */
function heldCopy(
	source: object,
	held: HeldEdits,
	fields: Map<PropertyKey, PropertyDescriptor>,
	edited: boolean,
): object {
	const copy = {};
	Object.defineProperty(copy, HELD_EDITS, { value: held });
	for (const key of Object.keys(source)) {
		const own = Object.getOwnPropertyDescriptor(source, key);
		const waits = !own || !("value" in own) || (edited && (REPLACED_FIELDS.has(key) || ADDED_FIELDS.has(key)));
		if (waits) Object.defineProperty(copy, key, heldField(fields, key));
		else setOwnField(copy, key, own.value);
	}
	if (edited) {
		for (const key of ADDED_FIELDS) {
			if (!Object.hasOwn(copy, key)) Object.defineProperty(copy, key, heldField(fields, key));
		}
		// The holder of a content that is one string carries the cut of its text, which the next plan reads.
		Object.defineProperty(copy, projectedCutoff, heldField(fields, projectedCutoff));
	}
	return copy;
}

/**
 * The target of `held` as the branch shows it: its own fields that no edit changes and that lie in memory, and every
 * other one applied when a reader reads it. A reader of the whole branch reads no body it does not ask for.
 */
function heldView(held: HeldEdits): Editable {
	const [target] = held.entries;
	const view = heldCopy(target, held, heldEntryFields, target.type === "custom_message");
	if (target.type === "message") {
		setOwnField(view, "message", heldCopy(target.message, held, heldMessageFields, true));
	}
	return view as Editable;
}

/** One event's mutable overlay. Shared primitives only receive entries owned by this pass. */
class ShakePass {
	readonly items: ShakeApplicationItem[] = [];
	readonly owned = new Set<Editable>();
	/** The edits that wait for a reader, by the index of their target, with the indices they pair it with. */
	readonly held = new Map<number, { ops: ShakeEdit[]; pairs: Set<number>; anchor?: ShakeDelta["anchor"] }>();
	constructor(
		readonly path: SessionEntry[],
		readonly indices: ReadonlyMap<string, number>,
		readonly at: number,
	) {}

	copy<T extends Editable>(entry: T): T {
		if (this.owned.has(entry)) return entry;
		const clone = writable(entry);
		this.owned.add(clone);
		this.path[this.indices.get(entry.id)!] = clone;
		return clone;
	}

	heldAt(pos: number) {
		let held = this.held.get(pos);
		if (!held) {
			held = { ops: [], pairs: new Set() };
			this.held.set(pos, held);
		}
		return held;
	}

	queue(op: ShakeEdit): void {
		const pos = this.indices.get(op.entryId);
		if (pos === undefined) return;
		const entry = this.path[pos];
		if (entry.type !== "message" && entry.type !== "custom_message") return;
		const callPos = op.kind === "toolExchange" ? this.indices.get(op.assistantId) : undefined;
		const call = callPos === undefined ? undefined : this.path[callPos];
		if (readsStore(entry) || (call?.type === "message" && readsStore(call))) {
			const held = this.heldAt(pos);
			held.ops.push(op);
			if (callPos !== undefined && call?.type === "message") {
				held.pairs.add(callPos);
				const heldCall = this.heldAt(callPos);
				heldCall.ops.push(op);
				heldCall.pairs.add(pos);
			}
			return;
		}
		switch (op.kind) {
			case "images":
			case "suppressNote": {
				const rewritten = op.kind === "images" ? applyShakeImages(entry).entry : suppressNote(entry);
				if (rewritten !== entry && (rewritten.type === "message" || rewritten.type === "custom_message")) {
					stampShakeRewrite(rewritten.type === "message" ? rewritten.message : rewritten, this.at);
					this.path[pos] = rewritten;
				}
				return;
			}
			case "block":
			case "prose": {
				const slot = spliceSlot(entry, op);
				if (slot) this.items.push({ ...op, region: { ...op, ...slot, entry: this.copy(entry) } });
				return;
			}
		}
		if (entry.type !== "message") return;
		const message = entry.message;
		switch (op.kind) {
			case "thinking":
				if (message.role === "assistant")
					this.items.push({
						region: { kind: "thinking", entry: this.copy(entry) },
						replacement: "",
						replacementTokens: 0,
					});
				return;
			case "prune": {
				if (
					message.role !== "toolResult" ||
					message.toolCallId !== op.toolCallId ||
					message.collapsedAt ||
					message.collapsedStub
				)
					return;
				const target = this.copy(entry).message as ToolResultMessage;
				target.content = [{ type: "text", text: op.notice }];
				target.prunedAt = this.at;
				return;
			}
			case "toolResult": {
				if (message.role !== "toolResult" || message.toolCallId !== op.toolCallId) return;
				const actual = resultDigest(message.content);
				if (actual === op.digest || actual === op.persistedDigest)
					this.items.push({ ...op, region: { ...op, entry: this.copy(entry) } });
				return;
			}
			case "toolExchange": {
				if (
					message.role !== "toolResult" ||
					message.toolCallId !== op.toolCallId ||
					message.collapsedAt ||
					message.collapsedStub
				)
					return;
				if (
					call?.type !== "message" ||
					call.message.role !== "assistant" ||
					!call.message.content.some(
						b => b.type === "toolCall" && b.id === op.toolCallId && b.name === op.toolName,
					)
				)
					return;
				this.items.push({
					...op,
					region: { ...op, entry: this.copy(entry), assistantEntry: this.copy(call) },
				});
			}
		}
	}

	applyAnchor(anchor: NonNullable<ShakeDelta["anchor"]>): void {
		const pos = this.indices.get(anchor.entryId);
		if (pos === undefined) return;
		const entry = this.path[pos];
		if (entry.type !== "message" || entry.message.role !== "assistant") return;
		if (readsStore(entry) || this.held.has(pos)) {
			this.heldAt(pos).anchor = anchor;
			return;
		}
		const existing = entry.message.contextSnapshot;
		const contextSnapshot = existing
			? {
					...existing,
					historyRewriteTokensRemoved: (existing.historyRewriteTokensRemoved ?? 0) + anchor.tokensRemoved,
				}
			: { ...anchor.contextSnapshot };
		this.path[pos] = { ...entry, message: { ...entry.message, contextSnapshot } };
	}

	/** Put the views of the held targets in the path, each over the entries as they are before the first of them goes in. */
	placeHeld(): void {
		const views = Array.from(this.held, ([pos, { ops, pairs, anchor }]): [number, Editable] => [
			pos,
			heldView({
				entries: [pos, ...pairs].map(index => this.path[index] as Editable),
				delta: { at: this.at, ops, ...(anchor && { anchor }) },
			}),
		]);
		for (const [pos, view] of views) this.path[pos] = view;
	}
}

/** Apply one shake to the entries of `path`, found by id in `indices`, in place of them. */
function applyPass(path: SessionEntry[], indices: ReadonlyMap<string, number>, delta: StoredDelta): void {
	const pass = new ShakePass(path, indices, delta.at);
	for (const op of delta.ops) if (isEdit(op)) pass.queue(op);
	applyShakeRegions(pass.items, delta.at, observeSplice);
	if (validAnchor(delta.anchor)) pass.applyAnchor(delta.anchor);
	pass.placeHeld();
}

/** A shake record's data as a file gives it: what each edit holds is checked when it is applied. */
type StoredDelta = { at: number; ops: readonly unknown[]; marker?: unknown; anchor?: unknown };

function isStoredDelta(data: unknown): data is StoredDelta {
	return isRecord(data) && nonnegative(data.at) && Array.isArray(data.ops);
}

export function isShakeRecord(entry: FileEntry): entry is CustomEntry {
	return entry.type === "custom" && entry.customType === SHAKE_DELTA_TYPE;
}

/**
 * The ids the passes of `path`'s shake records look up (an edit's target and the call it pairs with, an anchor's
 * entry) and the records' own ids; undefined when `path` holds no shake record.
 */
function idsShakesRead(path: readonly SessionEntry[]): Set<string> | undefined {
	let ids: Set<string> | undefined;
	for (const entry of path) {
		if (!isShakeRecord(entry)) continue;
		ids ??= new Set();
		ids.add(entry.id);
		if (!isStoredDelta(entry.data)) continue;
		for (const op of entry.data.ops) {
			if (!isEdit(op)) continue;
			ids.add(op.entryId);
			if (op.kind === "toolExchange") ids.add(op.assistantId);
		}
		if (validAnchor(entry.data.anchor)) ids.add(entry.data.anchor.entryId);
	}
	return ids;
}

/**
 * Apply only events encountered on this root-to-leaf path, to their ancestors. An edit of an entry whose body lies in
 * the cold store waits until a reader reads the entry ({@link heldView}): projecting a branch reads no body back.
 */
export function projectShakeBranch(path: SessionEntry[]): SessionEntry[] {
	const read = idsShakesRead(path);
	if (!read) return path;
	const projected = path.slice();
	// Where the entries the passes read lie, of those before the record being applied. Only these: the model view
	// projects again at each new record, and an index of every id was most of that projection on a long branch.
	const indices = new Map<string, number>();
	for (let index = 0; index < path.length; index++) {
		const event = path[index]!;
		if (isShakeRecord(event)) {
			// Preserve tree topology but consume this event, so projecting this view again is inert.
			projected[index] = { ...event, customType: `${SHAKE_DELTA_TYPE}:applied`, data: undefined };
			if (!indices.has(event.id) && isStoredDelta(event.data)) applyPass(projected, indices, event.data);
		}
		if (read.has(event.id)) indices.set(event.id, index);
	}
	return projected;
}

/** `data`, a shake record's, for a copy of the record on a branch where `copies` names the copy of each entry by its id. */
export function copiedShakeData(data: unknown, copies: ReadonlyMap<string, string>): unknown {
	if (!isStoredDelta(data)) return data;
	const { ops, anchor } = data;
	return {
		...data,
		ops: ops.map(op => {
			if (!isEdit(op)) return op;
			const entryId = copies.get(op.entryId) ?? op.entryId;
			if (op.kind !== "toolExchange") return { ...op, entryId };
			return { ...op, entryId, assistantId: copies.get(op.assistantId) ?? op.assistantId };
		}),
		...(validAnchor(anchor) && { anchor: { ...anchor, entryId: copies.get(anchor.entryId) ?? anchor.entryId } }),
	};
}

/** `entry`, the target of an edit, with its text as the store holds it under `mask`, before the store cuts it. */
function maskedTarget(entry: SessionEntry, mask: SessionStoreMask): SessionEntry {
	if (entry.type === "custom_message") {
		return { ...entry, ...maskEntryFields({ content: entry.content }, entry.type, mask, "live") };
	}
	if (entry.type !== "message" || !("content" in entry.message)) return entry;
	const { content, role } = entry.message;
	const message = { ...entry.message, ...maskMessageFields({ content }, role, mask, "live") };
	return { ...entry, message } as SessionEntry;
}

/**
 * Where the value that `mask` holds in `text` around the offset `at` starts and ends. It starts where the masked text
 * before `at` leaves the whole masked text, and ends likewise. A value that touches another one shares its marker, so
 * there the other one's own marker bounds it. undefined unless the text between the two bounds is one marker alone.
 */
function heldValueAt(text: string, at: number, mask: SessionStoreMask): { start: number; end: number } | undefined {
	const masked = mask.maskText(text);
	const before = mask.maskText(text.slice(0, at));
	const after = mask.maskText(text.slice(at));
	let same = 0;
	while (same < before.length && before[same] === masked[same]) same++;
	const marker = masked.lastIndexOf(MARKER_PREFIX, same);
	const markerEnd = masked.indexOf("]", marker) + 1;
	const touchingEnd = before.indexOf("]", before.lastIndexOf(MARKER_PREFIX)) + 1;
	for (const back of [before.length - marker, before.length - touchingEnd]) {
		for (const ahead of [after.length - (masked.length - markerEnd), after.indexOf(MARKER_PREFIX)]) {
			const start = at - back;
			const end = at + ahead;
			if (start < 0 || start >= at || end <= at || end > text.length) continue;
			const value = mask.maskText(text.slice(start, end));
			if (value.startsWith(MARKER_PREFIX) && value.indexOf("]") === value.length - 1) return { start, end };
		}
	}
}

/**
 * Finds where an offset of `text` lies in `stored`, the text the store holds for it, for offsets in ascending order:
 * right after the masked text before it, or right before the masked text after it. One of the two is enough, since an
 * earlier passage that ends inside a held value leaves the rest of the value in `text` alone. An offset inside a held
 * value moves out to that `edge` of the value, so the store gets no part of it. undefined where neither side shows the
 * place: a guess could take text that no shake took.
 */
function storedOffsets(text: string, stored: string, mask: SessionStoreMask) {
	// The last offset placed, in each of the two texts.
	let from = 0;
	let storedFrom = 0;
	const place = (at: number): number | undefined => {
		// Two passages that meet inside one held value: the first took its marker.
		if (at <= from) return storedFrom;
		const before = mask.maskText(text.slice(from, at));
		let found = storedFrom + before.length;
		if (!stored.startsWith(before, storedFrom)) {
			const after = mask.maskText(text.slice(at));
			found = stored.length - after.length;
			if (found < storedFrom || !stored.endsWith(after)) return;
		}
		from = at;
		storedFrom = found;
		return found;
	};
	return (at: number, edge: "start" | "end"): number | undefined => {
		const found = place(at);
		if (found !== undefined) return found;
		const value = heldValueAt(text, at, mask);
		return value && place(value[edge]);
	};
}

/** The indices of the text blocks of `entry`, -1 for a content that is one string. */
function textBlockIndices(entry: Editable): number[] {
	const owner = entry.type === "message" ? entry.message : entry;
	if (!("content" in owner)) return [];
	if (typeof owner.content === "string") return [-1];
	return owner.content.flatMap((block, index) => (block.type === "text" ? [index] : []));
}

/**
 * `edits` of one shake as the store holds them, each with the fields of an edit alone and its text masked. One that
 * finds its target by text names the place and the digest of the text in `stored`; one that finds none in `live`
 * shortens nothing and is masked as free data. The edit of a passage is left out where another passage takes the marker
 * it lies in, and where the store shows no place for it: a later session reads that passage whole, and `whole` names it.
 */
function storedEdits(
	edits: readonly ShakeEdit[],
	live: readonly SessionEntry[],
	stored: readonly SessionEntry[],
	indices: ReadonlyMap<string, number>,
	mask: SessionStoreMask,
): { kept: ShakeEdit[]; whole: PassageEdit[] } {
	const whole: PassageEdit[] = [];
	type Passages = Array<{ edit: PassageEdit; end: number }>;
	const texts = new Map<string, { source: TextSource; target: TextSource; blockIndex: number; passages: Passages }>();
	/** What the store holds in place of an edit that finds its target by text; undefined for one it leaves out. */
	const placed = new Map<ShakeEdit, ShakeEdit | undefined>();
	const masked = ({ level, replacement, replacementTokens }: Replacement): Replacement => ({
		level,
		replacement: mask.maskText(replacement),
		replacementTokens,
	});
	for (const edit of edits) {
		if (edit.kind !== "toolResult" && edit.kind !== "block" && edit.kind !== "prose") continue;
		const index = indices.get(edit.entryId);
		if (index === undefined) continue;
		const from = live[index];
		const to = stored[index];
		if (edit.kind === "toolResult") {
			if (from.type !== "message" || from.message.role !== "toolResult") continue;
			if (to.type !== "message" || to.message.role !== "toolResult") continue;
			const actual = resultDigest(from.message.content);
			if (actual !== edit.digest && actual !== edit.persistedDigest) continue;
			const { kind, entryId, toolCallId } = edit;
			placed.set(edit, { kind, entryId, toolCallId, ...masked(edit), ...resultDigests(to.message.content) });
			continue;
		}
		if (from.type !== "message" && from.type !== "custom_message") continue;
		if (to.type !== "message" && to.type !== "custom_message") continue;
		const slot = spliceSlot(from, edit);
		if (!slot) continue;
		const key = `${index}:${slot.blockIndex}`;
		const known = texts.get(key);
		if (known) {
			known.passages.push({ edit, end: slot.end });
			continue;
		}
		// Masking can take a block of another kind out of the content, so a text block is found by its rank.
		const blockIndex = textBlockIndices(to)[textBlockIndices(from).indexOf(slot.blockIndex)];
		const source = textSource(from, slot.blockIndex);
		const target = blockIndex === undefined ? undefined : textSource(to, blockIndex);
		if (!source || !target || blockIndex === undefined) continue;
		texts.set(key, { source, target, blockIndex, passages: [{ edit, end: slot.end }] });
	}
	for (const { source, target, blockIndex, passages } of texts.values()) {
		const offset = source.text === target.text ? (at: number) => at : storedOffsets(source.text, target.text, mask);
		for (const passage of passages.sort((a, b) => a.edit.start - b.edit.start)) {
			const { kind, entryId, tokens } = passage.edit;
			const start = offset(passage.edit.start, "start");
			const end = start === undefined ? undefined : offset(passage.end, "end");
			if (start === undefined || end === undefined) whole.push(passage.edit);
			if (start === undefined || end === undefined || end <= start) {
				placed.set(passage.edit, undefined);
				continue;
			}
			const persisted = persistedSpan(target, start, end);
			placed.set(passage.edit, {
				kind,
				entryId,
				...masked(passage.edit),
				tokens,
				blockIndex,
				start,
				end,
				digest: digest(target.text.slice(start, end)),
				...(persisted && { persisted }),
			});
		}
	}
	const kept = edits.flatMap((edit): ShakeEdit[] => {
		const { entryId } = edit;
		switch (edit.kind) {
			case "images":
			case "thinking":
			case "suppressNote":
				return [{ kind: edit.kind, entryId }];
			case "prune":
				return [{ kind: edit.kind, entryId, toolCallId: edit.toolCallId, notice: mask.maskText(edit.notice) }];
			case "toolExchange": {
				const { kind, assistantId, toolCallId, toolName, callTokens } = edit;
				return [{ kind, entryId, assistantId, toolCallId, toolName, callTokens, ...masked(edit) }];
			}
			default: {
				if (!placed.has(edit)) return [maskStoredData(edit, mask)];
				const place = placed.get(edit);
				return place ? [place] : [];
			}
		}
	});
	return { kept, whole };
}

/**
 * The counts of `delta` without what the passages in `whole` saved. The anchor counts a passage only where the prompt
 * its reply measured held it: before the reply, and after a remote compaction, whose own history stands for the
 * entries before it. `path` gives the entries before the shake.
 */
function countsWithout(
	whole: readonly PassageEdit[],
	{ marker, anchor }: StoredDelta,
	path: readonly SessionEntry[],
): Pick<StoredDelta, "marker" | "anchor"> {
	const compaction = getLatestCompactionEntry(path);
	const replacedTo = compaction && getOpenAiRemoteCompactionPayload(compaction) ? path.lastIndexOf(compaction) : -1;
	const anchorAt = validAnchor(anchor) ? path.findIndex(entry => entry.id === anchor.entryId) : -1;
	let freed = 0;
	let credited = 0;
	for (const { entryId, tokens, replacementTokens } of whole) {
		const saved = Math.max(0, tokens - replacementTokens);
		const at = path.findIndex(entry => entry.id === entryId);
		freed += saved;
		if (at > replacedTo && at < anchorAt) credited += saved;
	}
	const counts = { marker, anchor };
	if (isIdleCompactionMarkerInfo(marker) && marker.tokensFreed !== undefined) {
		const tokensFreed = Math.max(0, marker.tokensFreed - freed);
		const tokensAfter = marker.tokensAfter === undefined ? undefined : Math.max(0, marker.tokensBefore - tokensFreed);
		counts.marker = { ...marker, tokensFreed, tokensAfter };
	}
	if (validAnchor(anchor)) {
		const { tokensRemoved, contextSnapshot } = anchor;
		const { historyRewriteTokensRemoved = 0 } = contextSnapshot;
		counts.anchor = {
			...anchor,
			tokensRemoved: Math.max(0, tokensRemoved - credited),
			contextSnapshot: {
				...contextSnapshot,
				historyRewriteTokensRemoved: Math.max(0, historyRewriteTokensRemoved - credited),
			},
		};
	}
	return counts;
}

/**
 * `record`, a shake record, as the store holds it under `mask`; the live record keeps its values. The store holds each
 * target with its text masked, so what finds a passage or a result by its text differs there: the record names the
 * places and digests of the stored text, for the session a later open reads, and none of the text in memory; its counts
 * fit the edits it holds. `path` gives the entries before the record on its branch: each shake there is replayed on both
 * texts, since an edit starts from the text the ones before it left. Ids stay as written, as they do in the entries they
 * name; every field that is no part of a shake, as an extension's own record can hold, is masked or left out.
 */
export function maskShakeRecord(
	record: CustomEntry,
	path: () => readonly SessionEntry[],
	mask: SessionStoreMask | null,
): CustomEntry {
	if (mask === null || mask.empty) return record;
	const delta = record.data;
	if (!isStoredDelta(delta)) return maskSessionEntry(record, mask);
	const { ops, marker: _marker, anchor: _anchor, ...rest } = delta;
	const edits = ops.filter(isEdit);
	const targets = new Set(edits.flatMap(edit => ("digest" in edit ? [edit.entryId] : [])));
	const live: SessionEntry[] = [];
	const stored: SessionEntry[] = [];
	const indices = new Map<string, number>();
	for (const entry of targets.size > 0 ? path() : []) {
		if (targets.has(entry.id)) {
			indices.set(entry.id, live.length);
			live.push(entry);
			stored.push(maskedTarget(entry, mask));
		} else if (isShakeRecord(entry) && isStoredDelta(entry.data)) {
			const { at } = entry.data;
			const earlier = entry.data.ops.filter(isEdit).filter(edit => indices.has(edit.entryId));
			if (earlier.length === 0) continue;
			const { kept } = storedEdits(earlier, live, stored, indices, mask);
			applyPass(live, indices, { at, ops: earlier });
			applyPass(stored, indices, { at, ops: kept });
		}
	}
	const { kept, whole } = storedEdits(edits, live, stored, indices, mask);
	const { marker, anchor } = whole.length > 0 ? countsWithout(whole, delta, path()) : delta;
	return {
		...maskSessionEntry({ ...record, data: undefined }, mask),
		data: {
			...maskStoredData(rest, mask),
			...(marker !== undefined && { marker: maskStoredData(marker, mask) }),
			ops: [...kept, ...ops.filter(op => !isEdit(op)).map(op => maskStoredData(op, mask))],
			...(anchor !== undefined && {
				anchor: validAnchor(anchor)
					? {
							entryId: anchor.entryId,
							tokensRemoved: anchor.tokensRemoved,
							contextSnapshot: maskStoredData(anchor.contextSnapshot, mask),
						}
					: maskStoredData(anchor, mask),
			}),
		},
	};
}
