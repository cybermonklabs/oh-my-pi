import { canonicalJson } from "@oh-my-pi/pi-agent-core";
import {
	cloneJsonTree,
	ContainerPath,
	isJsonRecord,
	isRecord,
	isStackOverflow,
	jsonDeepEquals,
	type NestedWalk,
	runNested,
} from "@oh-my-pi/pi-utils";
import { BLOB_HASH_RE, BLOB_PREFIX } from "./blob-store";
import type { SessionEntry } from "./session-entries";
import { walkSessionEntryContent } from "./session-entry-mask";
import { applySessionRecords } from "./tool-result-prunes";

type MergeResult = { kind: "merged"; value: SessionEntry; noticed: boolean } | { kind: "withheld" };

/** Address a normalized entry by the first 16 bytes of its canonical JSON's SHA-256. */
export function fingerprint(value: unknown): string {
	return new Bun.CryptoHasher("sha256").update(canonicalValue(value)).digest("hex").slice(0, 32);
}

function canonicalValue(value: unknown): string {
	try {
		return canonicalJson(value);
	} catch (error) {
		if (!isStackOverflow(error)) throw error;
		const output: string[] = [];
		runNested(writeCanonicalValue(value, new ContainerPath(), output));
		return output.join("");
	}
}

/** Session JSON can nest deeper than the usual canonical writer's call stack. */
function* writeCanonicalValue(value: unknown, path: ContainerPath, output: string[]): NestedWalk<void> {
	if (Array.isArray(value)) {
		path.enter(value);
		output.push("[");
		for (let index = 0; index < value.length; index++) {
			if (index > 0) output.push(",");
			yield writeCanonicalValue(value[index], path, output);
		}
		output.push("]");
		path.leave(value);
	} else if (typeof value === "object" && value !== null && isJsonRecord(value)) {
		path.enter(value);
		output.push("{");
		for (const [index, key] of Object.keys(value).sort().entries()) {
			if (index > 0) output.push(",");
			output.push(JSON.stringify(key), ":");
			yield writeCanonicalValue(value[key], path, output);
		}
		output.push("}");
		path.leave(value);
	} else {
		output.push(canonicalJson(value));
	}
}

/** Read a journal's effective values with the same record order as a load: its records in journal order (design 2). */
export function effectiveValues(entries: readonly SessionEntry[]): SessionEntry[] {
	const values = entries.map(entry => cloneJsonTree(entry));
	applySessionRecords(values);
	return values;
}

interface MergeNode {
	readonly value: unknown;
	readonly content: boolean;
	readonly literal?: boolean;
	readonly contentKeys?: boolean;
	readonly fields?: ReadonlyMap<string, MergeNode>;
	readonly items?: readonly MergeNode[];
}

interface ContentLiterals {
	readonly strings: Set<string>;
	readonly scalars: Set<boolean | number | null>;
}

interface Change {
	readonly before: ContentLiterals;
	readonly after: ContentLiterals;
	readonly addedKey?: string;
	readonly removedKey?: string;
}

interface ChangedUnit {
	readonly left?: Change;
	readonly right?: Change;
	readonly disputed?: boolean;
}

interface MergeState {
	readonly changes: ChangedUnit[];
	withheld: boolean;
	noticed: boolean;
}

function contentTree(entry: SessionEntry): MergeNode {
	return walkSessionEntryContent<MergeNode>(entry, (value, position) => ({
		...position,
		value,
		content:
			position.content ||
			position.items?.some(item => item.content) === true ||
			(position.fields !== undefined && Array.from(position.fields.values()).some(field => field.content)),
	}));
}

function contentLiterals(node: MergeNode | undefined): ContentLiterals {
	const strings = new Set<string>();
	const scalars = new Set<boolean | number | null>();
	const pending = node ? [node] : [];
	while (pending.length > 0) {
		const child = pending.pop()!;
		if (child.fields) {
			for (const [name, field] of child.fields) {
				if (child.contentKeys && name) strings.add(name);
				pending.push(field);
			}
		} else if (child.items) {
			for (const item of child.items) pending.push(item);
		} else if (child.content) {
			const value = child.value;
			if (typeof value === "string" && value.length > 0) strings.add(value);
			else if (value === null || typeof value === "boolean" || typeof value === "number") scalars.add(value);
		}
	}
	return { strings, scalars };
}

function contains(items: Iterable<string>, needle: string): boolean {
	for (const item of items) if (item.includes(needle)) return true;
	return false;
}

/**
 * A needle of this many characters or more is also found inside the text of a number (design 5, "Contains"), and a
 * number is a needle only when its text, as the canonical JSON writer gives it (a sign and a decimal point count), has
 * this many characters (design 5.6). A text of 1 to 3 characters carries too little to identify a revoked value and
 * matches almost every document (counts, indexes, flags), so withholding on it would hide unrelated data. Booleans and
 * null are never needles.
 */
export const NUMBER_NEEDLE_MIN_CHARS = 4;

/** The text of each number among `literals`; with `needles`, only the numbers long enough to be needles. */
function numberTexts(literals: ContentLiterals, needles = false): string[] {
	const texts: string[] = [];
	for (const scalar of literals.scalars) {
		if (typeof scalar !== "number") continue;
		const text = canonicalJson(scalar);
		if (!needles || text.length >= NUMBER_NEEDLE_MIN_CHARS) texts.push(text);
	}
	return texts;
}

/** Where a needle is looked for in one value: its content strings and keys (and one more key), and its numbers' text. */
interface Haystack {
	readonly strings: readonly string[];
	readonly numbers: readonly string[];
}

function haystack(literals: ContentLiterals, key?: string): Haystack {
	const strings = [...literals.strings];
	if (key) strings.push(key);
	return { strings, numbers: numberTexts(literals) };
}

/** Every needle of `literals`: each non-empty content string and key, and the text of each number long enough. */
function needlesOf(literals: ContentLiterals): string[] {
	return [...literals.strings, ...numberTexts(literals, true)];
}

/**
 * The one containment rule (design 5, "Contains"), for a string needle and a number needle alike: the needle occurs,
 * whole and contiguous, inside a content string or key of the value, or, when it has at least
 * {@link NUMBER_NEEDLE_MIN_CHARS} characters, inside the canonical JSON text of one of its content numbers. So a
 * revoked `"48213377"` is found in `48213377`, and a revoked `4821` in `948215` and in `"use 4821"`.
 */
function containsNeedle(value: Haystack, needle: string): boolean {
	return (
		contains(value.strings, needle) || (needle.length >= NUMBER_NEEDLE_MIN_CHARS && contains(value.numbers, needle))
	);
}

/** Rule 3: whether `value` holds the whole base value: every needle by the containment rule, every other literal itself. */
function containsWhole(value: ContentLiterals, base: ContentLiterals): boolean {
	if (base.strings.size === 0 && base.scalars.size === 0) return false;
	const found = haystack(value);
	for (const needle of base.strings) if (!containsNeedle(found, needle)) return false;
	for (const scalar of base.scalars) {
		const text = typeof scalar === "number" ? canonicalJson(scalar) : undefined;
		const held =
			text !== undefined && text.length >= NUMBER_NEEDLE_MIN_CHARS
				? containsNeedle(found, text)
				: value.scalars.has(scalar);
		if (!held) return false;
	}
	return true;
}

function crosses(from: Change | undefined, other: Change | undefined, crossedKeys?: Set<string>): boolean {
	if (!from || !other) return false;
	const found = haystack(from.after, from.addedKey);
	const removedKey = other.removedKey;
	if (removedKey && containsNeedle(found, removedKey)) {
		crossedKeys?.add(removedKey);
		return true;
	}
	// A value the other side changed or removed is a needle whether it is a string or a number (design 5, rule 2).
	for (const needle of needlesOf(other.before)) if (containsNeedle(found, needle)) return true;
	return false;
}

/** Rule 2 checks the entire entry after alignment, including additions and removals in separate arrays or objects. */
function crossDisputedUnits(changes: readonly ChangedUnit[], crossedKeys?: Set<string>): Set<ChangedUnit> {
	const disputed = new Set<ChangedUnit>();
	const left = changes.filter(unit => unit.left);
	const right = changes.filter(unit => unit.right);
	for (const l of left) {
		for (const r of right) {
			if (l === r) continue;
			const leftCrosses = crosses(l.left, r.right, crossedKeys);
			const rightCrosses = crosses(r.right, l.left, crossedKeys);
			if (!leftCrosses && !rightCrosses) continue;
			disputed.add(l);
			disputed.add(r);
		}
	}
	return disputed;
}

function mergeUnit(
	base: MergeNode | undefined,
	left: MergeNode | undefined,
	right: MergeNode | undefined,
	leftChanged: boolean,
	rightChanged: boolean,
	state: MergeState,
	key?: string,
): unknown {
	if (!key && !base?.content && !left?.content && !right?.content) return leftChanged ? left?.value : right?.value;

	// A field's name and its value can carry content independently.
	const leftEdit = leftChanged ? unitChange(base, left, key) : undefined;
	const rightEdit = rightChanged ? unitChange(base, right, key) : undefined;
	const disputed = leftEdit !== undefined && rightEdit !== undefined && !jsonDeepEquals(left?.value, right?.value);
	state.changes.push({ left: leftEdit, right: rightEdit, disputed });

	if (!disputed) return leftChanged ? left?.value : right?.value;
	if (base?.literal || left?.literal || right?.literal) {
		state.withheld = true;
		return right?.value;
	}

	// Compare a replacement against the whole base value at this unit. Use a key as a
	// cross-field needle, but retaining the same key cannot turn a replacement into retention.
	const original = contentLiterals(base);
	const leftRetains = containsWhole(leftEdit.after, original);
	const rightRetains = containsWhole(rightEdit.after, original);
	if (leftRetains !== rightRetains || left === undefined || right === undefined) {
		state.noticed = true;
		return left === undefined || rightRetains ? left?.value : right?.value;
	}
	state.withheld = true;
	return right?.value;
}

function unitChange(before: MergeNode | undefined, after: MergeNode | undefined, key?: string): Change {
	return {
		before: contentLiterals(before),
		after: contentLiterals(after),
		addedKey: !before && after ? key : undefined,
		removedKey: before && !after ? key : undefined,
	};
}

function* mergeNode(
	base: MergeNode | undefined,
	left: MergeNode | undefined,
	right: MergeNode | undefined,
	state: MergeState,
	key?: string,
): NestedWalk {
	const leftChanged = !jsonDeepEquals(base?.value, left?.value);
	const rightChanged = !jsonDeepEquals(base?.value, right?.value);
	if (!leftChanged && !rightChanged) return right?.value;
	if (!base?.literal && !left?.literal && !right?.literal) {
		if (base?.fields && left?.fields && right?.fields) {
			const keys = new Set([...base.fields.keys(), ...left.fields.keys(), ...right.fields.keys()]);
			const contentKeys = base.contentKeys || left.contentKeys || right.contentKeys;
			const fields: [string, unknown][] = [];
			for (const name of keys) {
				const value = yield mergeNode(
					base.fields.get(name),
					left.fields.get(name),
					right.fields.get(name),
					state,
					contentKeys ? name : undefined,
				);
				if (value !== undefined) fields.push([name, value]);
			}
			return Object.fromEntries(fields);
		}
		if (base?.items && left?.items && right?.items && (base.content || left.content || right.content)) {
			const shared = leftChanged && rightChanged && jsonDeepEquals(left.value, right.value);
			return yield mergeSequence(base.items, left.items, right.items, state, shared);
		}
	}
	return mergeUnit(base, left, right, leftChanged, rightChanged, state, key);
}

interface SequenceAlignment {
	readonly baseToSide: ReadonlyMap<number, number>;
	readonly sideToBase: ReadonlyMap<number, number>;
	readonly moves: ReadonlySet<number>;
}

function blockIdentity(node: MergeNode): string | undefined {
	const block = node.value;
	if (!isRecord(block)) return undefined;
	if (block.type === "toolCall" && typeof block.id === "string") return `call:${block.id}`;
	if ((block.type === "toolResult" || block.role === "toolResult") && typeof block.toolCallId === "string") {
		return `result:${block.toolCallId}`;
	}
	if (block.type === "image" && typeof block.data === "string") {
		if (block.data.startsWith(BLOB_PREFIX) && BLOB_HASH_RE.test(block.data.slice(BLOB_PREFIX.length)))
			return block.data;
		return `image:${Bun.CryptoHasher.hash("sha256", block.data, "hex")}`;
	}
	return undefined;
}

/** Base positions in a longest increasing subsequence of the matched side positions. */
function stationaryMatches(baseToSide: ReadonlyMap<number, number>, length: number): number[] {
	const tails: number[] = [];
	const previous = new Map<number, number>();
	for (let index = 0; index < length; index++) {
		const position = baseToSide.get(index);
		if (position === undefined) continue;
		let start = 0;
		let end = tails.length;
		while (start < end) {
			const mid = (start + end) >>> 1;
			if (baseToSide.get(tails[mid]!)! < position) start = mid + 1;
			else end = mid;
		}
		if (start > 0) previous.set(index, tails[start - 1]!);
		tails[start] = index;
	}
	const anchors: number[] = [];
	for (let index = tails.at(-1); index !== undefined; index = previous.get(index)) anchors.push(index);
	return anchors.reverse();
}

function align(base: readonly MergeNode[], side: readonly MergeNode[]): SequenceAlignment {
	const baseToSide = new Map<number, number>();
	const sideToBase = new Map<number, number>();
	const pair = (from: number, to: number): void => {
		baseToSide.set(from, to);
		sideToBase.set(to, from);
	};
	const matchBy = (keyOf: (node: MergeNode) => string | undefined): void => {
		const available = new Map<string, number[]>();
		// Add in reverse order so each base match consumes the first available side occurrence.
		for (let index = side.length - 1; index >= 0; index--) {
			if (sideToBase.has(index)) continue;
			const key = keyOf(side[index]!);
			if (key === undefined) continue;
			let positions = available.get(key);
			if (!positions) available.set(key, (positions = []));
			positions.push(index);
		}
		for (const [index, node] of base.entries()) {
			if (baseToSide.has(index)) continue;
			const key = keyOf(node);
			if (key === undefined) continue;
			const position = available.get(key)?.pop();
			if (position !== undefined) pair(index, position);
		}
	};
	matchBy(blockIdentity);
	matchBy(node => canonicalValue(node.value));

	const anchors = stationaryMatches(baseToSide, base.length);
	const moves = new Set(baseToSide.keys());
	for (const anchor of anchors) moves.delete(anchor);
	let previousBase = -1;
	let previousSide = -1;
	for (const anchor of [...anchors, base.length]) {
		const end = baseToSide.get(anchor) ?? side.length;
		const oldGap: number[] = [];
		const newGap: number[] = [];
		for (let index = previousBase + 1; index < anchor; index++) {
			if (!baseToSide.has(index)) oldGap.push(index);
		}
		for (let index = previousSide + 1; index < end; index++) {
			if (!sideToBase.has(index)) newGap.push(index);
		}
		if (oldGap.length === newGap.length) {
			for (const [offset, index] of oldGap.entries()) pair(index, newGap[offset]!);
		}
		previousBase = anchor;
		previousSide = end;
	}
	return { baseToSide, sideToBase, moves };
}

function* mergeSequence(
	base: readonly MergeNode[],
	left: readonly MergeNode[],
	right: readonly MergeNode[],
	state: MergeState,
	shared: boolean,
): NestedWalk<unknown[]> {
	const leftAlignment = align(base, left);
	const rightAlignment = shared ? leftAlignment : align(base, right);
	const kept = new Map<number, unknown>();
	const deleted = new Set<string>();
	for (const [index, original] of base.entries()) {
		const leftAt = leftAlignment.baseToSide.get(index);
		const rightAt = rightAlignment.baseToSide.get(index);
		const leftBlock = leftAt === undefined ? undefined : left[leftAt];
		const rightBlock = rightAt === undefined ? undefined : right[rightAt];
		const value = yield mergeNode(original, leftBlock, rightBlock, state);
		if (leftBlock === undefined || rightBlock === undefined) deleted.add(canonicalValue(original.value));
		if (value !== undefined) kept.set(index, value);
	}

	// Place moves around the stationary base blocks first. Insertions follow their own
	// preceding retained block, which can itself be moved.
	const stationary = new Set(
		[...kept.keys()].filter(index => !leftAlignment.moves.has(index) && !rightAlignment.moves.has(index)),
	);
	const moves = new Map<number, number[]>();
	const insertions = new Map<number, unknown[]>();
	const sides = [
		[left, leftAlignment],
		[right, rightAlignment],
	] as const;
	for (const [side, alignment] of shared ? sides.slice(0, 1) : sides) {
		let moveAnchor = -1;
		let insertionAnchor = -1;
		for (const [position, node] of side.entries()) {
			const index = alignment.sideToBase.get(position);
			if (index !== undefined) {
				if (!kept.has(index)) continue;
				insertionAnchor = index;
				if (stationary.has(index)) {
					moveAnchor = index;
				} else if (alignment.moves.has(index) && (alignment === leftAlignment || !leftAlignment.moves.has(index))) {
					let group = moves.get(moveAnchor);
					if (!group) moves.set(moveAnchor, (group = []));
					group.push(index);
				}
				continue;
			}
			if (deleted.size > 0 && deleted.has(canonicalValue(node.value))) continue;
			if (node.content) {
				const change = unitChange(undefined, node);
				state.changes.push({
					left: alignment === leftAlignment ? change : undefined,
					right: alignment === rightAlignment ? change : undefined,
				});
			}
			let group = insertions.get(insertionAnchor);
			if (!group) insertions.set(insertionAnchor, (group = []));
			group.push(node.value);
		}
	}

	const result: unknown[] = [];
	const append = (index: number): void => {
		if (index !== -1) result.push(kept.get(index));
		for (const item of insertions.get(index) ?? []) result.push(item);
	};
	for (const anchor of [-1, ...stationary]) {
		append(anchor);
		for (const index of moves.get(anchor) ?? []) append(index);
	}
	return result;
}

function requestType(entry: SessionEntry): string {
	return entry.type === "message" ? `message:${entry.message.role}` : entry.type;
}

function mergedEntry(value: SessionEntry, accepted: SessionEntry, noticed = false): MergeResult {
	return { kind: "merged", value: { ...value, id: accepted.id, parentId: accepted.parentId }, noticed };
}

/**
 * Rule 5: a retirement is contested when the retired value still holds a needle of the base, string or number, under
 * any key, that the other side's value no longer holds (it revoked it); both by the containment rule of rule 2.
 */
function contestedRetirement(base: MergeNode, retired: MergeNode, other: MergeNode): boolean {
	const retiredContent = haystack(contentLiterals(retired));
	const otherContent = haystack(contentLiterals(other));
	for (const needle of needlesOf(contentLiterals(base))) {
		if (containsNeedle(retiredContent, needle) && !containsNeedle(otherContent, needle)) return true;
	}
	return false;
}

/** Reconcile two normalized versions against their common base. */
export function mergeValues(base: SessionEntry, left: SessionEntry, right: SessionEntry): MergeResult {
	if (jsonDeepEquals(base, left) || jsonDeepEquals(left, right)) return mergedEntry(right, right);
	if (jsonDeepEquals(base, right)) return mergedEntry(left, right);
	const before = contentTree(base);
	const foreign = contentTree(left);
	const accepted = contentTree(right);
	const baseType = requestType(base);
	if (requestType(left) !== baseType || requestType(right) !== baseType) {
		if (base.type !== "custom" && (left.type === "custom") !== (right.type === "custom")) {
			const leftRetired = left.type === "custom";
			const retired = leftRetired ? foreign : accepted;
			const other = leftRetired ? accepted : foreign;
			const otherEntry = leftRetired ? right : left;
			if (requestType(otherEntry) === baseType && !contestedRetirement(before, retired, other)) {
				return mergedEntry(leftRetired ? left : right, right);
			}
		}
		return { kind: "withheld" };
	}
	const state: MergeState = { changes: [], withheld: false, noticed: false };
	const value = runNested(mergeNode(before, foreign, accepted, state)) as SessionEntry;
	if (state.withheld || crossDisputedUnits(state.changes).size > 0) return { kind: "withheld" };
	return mergedEntry(value, right, state.noticed);
}

/** Without a common base, accept equality and withhold divergent values. */
export function mergeWithoutBase(left: SessionEntry, right: SessionEntry): MergeResult {
	return jsonDeepEquals(left, right) ? mergedEntry(right, right) : { kind: "withheld" };
}

/** Release only when the proposed value carries none of the disputed base or side literals. */
export function canReleaseMergedEntry(
	base: SessionEntry,
	left: SessionEntry,
	right: SessionEntry,
	next: SessionEntry,
	previous?: SessionEntry,
): boolean {
	if (!base || !left || !right) return false;
	const before = contentTree(base);
	const foreign = contentTree(left);
	const accepted = contentTree(right);
	const state: MergeState = { changes: [], withheld: false, noticed: false };
	if (requestType(base) !== requestType(left) || requestType(base) !== requestType(right)) {
		state.changes.push({
			left: unitChange(before, foreign),
			right: unitChange(before, accepted),
			disputed: true,
		});
	} else {
		runNested(mergeNode(before, foreign, accepted, state));
	}
	const crossedKeys = new Set<string>();
	const crossed = crossDisputedUnits(state.changes, crossedKeys);
	const disputes = state.changes.filter(unit => unit.disputed || crossed.has(unit));
	if (disputes.length === 0) return false;
	const proposed = contentLiterals(contentTree(next));
	if (previous) {
		const held = contentLiterals(contentTree(previous));
		if (
			held.strings.size === proposed.strings.size &&
			held.scalars.size === proposed.scalars.size &&
			[...held.strings].every(value => proposed.strings.has(value)) &&
			[...held.scalars].every(value => proposed.scalars.has(value))
		)
			return false;
	}
	// A changed path can be reused with a fresh value. A field name that carried disputed text, and every disputed
	// literal, still match by the containment rule of rule 2: a changed value that holds the disputed text, as a string,
	// a key or a number's text, never releases.
	const found = haystack(proposed);
	for (const key of crossedKeys) if (containsNeedle(found, key)) return false;
	for (const unit of disputes) {
		// A cross already proved a whole literal was carried, even for a key with an empty value.
		let hasLiteral = crossed.has(unit);
		for (const change of [unit.left, unit.right]) {
			if (!change) continue;
			for (const content of [change.before, change.after]) {
				for (const needle of needlesOf(content)) {
					hasLiteral = true;
					if (containsNeedle(found, needle)) return false;
				}
				// Every literal also holds as itself: the only check for one too short to be a needle (a small number, a
				// boolean, null).
				for (const scalar of content.scalars) {
					hasLiteral = true;
					if (proposed.scalars.has(scalar)) return false;
				}
			}
		}
		if (!hasLiteral) return false;
	}
	return true;
}
