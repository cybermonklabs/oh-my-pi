/**
 * The session entry index as it stood before its id and child lookups left Maps: `SessionEntryIndex` of
 * `src/session/session-manager.ts` at the release base, copied with the module-private helpers it reads. Tests hold
 * the index to it on generated journals. Its code is not changed here beyond the class name, the imports and
 * `entryLinkEpoch`, a constant here.
 */
import type { SessionTreePosition } from "@oh-my-pi/pi-coding-agent/modes/view-model/status-line/host";
import {
	type BranchFacts,
	type BranchPositions,
	branchFactsHoldFor,
	type KeptWholeKind,
	keptWholeKindOf,
	newestKeptOnPath,
	type ReadCompactions,
} from "@oh-my-pi/pi-coding-agent/session/cold-entry-policy";
import { contextNotesEntriesRead, contextNotesReadAfter } from "@oh-my-pi/pi-coding-agent/session/context-notes";
import { isRolloverRequestEntry } from "@oh-my-pi/pi-coding-agent/session/session-context";
import {
	type AssistantCacheStatistics,
	branchPath,
	type CompactionEntry,
	lastSelfSelectedLeafId,
	type SessionEntry,
	type SessionTreeNode,
	sessionEntryLeafId,
	type UsageStatistics,
} from "@oh-my-pi/pi-coding-agent/session/session-entries";
import { addEntryUsage, emptyUsageStatistics } from "@oh-my-pi/pi-coding-agent/session/session-usage";
import { isShakeRecord, projectShakeBranch } from "@oh-my-pi/pi-coding-agent/session/shake-delta";
import { isUserRequestEntry } from "@oh-my-pi/pi-coding-agent/session/transcript/transcript-entry";

function orderedByTimestamp(a: SessionTreeNode, b: SessionTreeNode): number {
	return new Date(a.entry.timestamp).getTime() - new Date(b.entry.timestamp).getTime();
}

function entriesByTimestamp(a: SessionEntry, b: SessionEntry): number {
	return new Date(a.timestamp).getTime() - new Date(b.timestamp).getTime();
}

function sameTreePosition(a: SessionTreePosition | undefined, b: SessionTreePosition | undefined): boolean {
	if (a === undefined || b === undefined) return a === b;
	return a.ahead === b.ahead && a.branch?.index === b.branch?.index && a.branch?.count === b.branch?.count;
}

const MIN_POSITION_SLOTS = 16;

/**
 * {@link BranchFacts.positions} of a memo's branch: an open-addressed table of 32-bit id hashes and positions that
 * doubles past three quarters full. A collection does not scan typed storage for pointers. A slot whose hash matches
 * answers only when the entry at its position in `branch` has the asked id, which holds because the ids of a branch's
 * entries never change and an append at the leaf pushes its entry onto `branch` before it sets that entry's position.
 * A journal's load checks no id field and the hash refuses `undefined` and `null`, so ids that are not strings go to a
 * Map, which answers them exactly.
 */
class BranchPositionTable implements BranchPositions {
	readonly #branch: readonly SessionEntry[];
	/** Slot `i` holds a hash at `2 * i` and a position plus one at `2 * i + 1`, 0 for an empty slot. */
	#slots: Uint32Array;
	#count = 0;
	/** Made for the first id that is not a string, so a session of string ids allocates none. */
	#others: Map<unknown, number> | undefined;

	constructor(branch: readonly SessionEntry[]) {
		this.#branch = branch;
		let capacity = MIN_POSITION_SLOTS;
		while (branch.length * 4 > capacity * 3) capacity *= 2;
		this.#slots = new Uint32Array(capacity * 2);
	}

	get(id: string): number | undefined {
		if (typeof id !== "string") return this.#others?.get(id);
		const slots = this.#slots;
		const mask = slots.length / 2 - 1;
		const hash = Bun.hash.xxHash32(id);
		for (let at = hash & mask; slots[2 * at + 1] !== 0; at = (at + 1) & mask) {
			if (slots[2 * at] !== hash) continue;
			const position = slots[2 * at + 1]! - 1;
			if (this.#branch[position]!.id === id) return position;
		}
		return undefined;
	}

	set(id: string, position: number): void {
		if (typeof id !== "string") {
			(this.#others ??= new Map<unknown, number>()).set(id, position);
			return;
		}
		const slots = this.#slots;
		const mask = slots.length / 2 - 1;
		const hash = Bun.hash.xxHash32(id);
		let at = hash & mask;
		for (; slots[2 * at + 1] !== 0; at = (at + 1) & mask) {
			if (slots[2 * at] === hash && this.#branch[slots[2 * at + 1]! - 1]!.id === id) {
				slots[2 * at + 1] = position + 1;
				return;
			}
		}
		slots[2 * at] = hash;
		slots[2 * at + 1] = position + 1;
		this.#count++;
		if (this.#count * 8 > slots.length * 3) this.#grow();
	}

	#grow(): void {
		const old = this.#slots;
		const slots = new Uint32Array(old.length * 2);
		const mask = slots.length / 2 - 1;
		for (let from = 0; from < old.length; from += 2) {
			if (old[from + 1] === 0) continue;
			let at = old[from]! & mask;
			while (slots[2 * at + 1] !== 0) at = (at + 1) & mask;
			slots[2 * at] = old[from]!;
			slots[2 * at + 1] = old[from + 1]!;
		}
		this.#slots = slots;
	}
}

/**
 * What `SessionEntryIndex` reads of the module's link epoch. Only the session manager bumps it (when a failed batch
 * relinks entries), so it never changes here.
 */
const entryLinkEpoch = 0;

/**
 * The active branch as {@link SessionEntryIndex} keeps it, with the positions its readers would otherwise scan for
 * ({@link BranchFacts}), built with the branch and extended with it on an append at the leaf.
 */
interface BranchMemo extends BranchFacts {
	leaf: string | null | undefined;
	generation: number;
	/** The {@link entryLinkEpoch} at which the links along `branch` were last known to hold. */
	linkEpoch: number;
	readonly branch: SessionEntry[];
	readonly compactions: number[];
	readonly positions: BranchPositionTable;
	readonly newestKept: Record<KeptWholeKind, number>;
	newestReset: number;
	notes: readonly number[];
	readonly requests: number[];
	/**
	 * Position in `branch` of its deepest fork, -1 for none, undefined until a scan finds it again. A fork stays one:
	 * the index only ever adds siblings and user turns.
	 */
	fork: number | undefined;
	/** `branch` with its model-only edits applied ({@link SessionEntryIndex.modelBranchView}). */
	model?: {
		readonly revision: number;
		readonly appliedCut: object | undefined;
		scanned: number;
		projected?: SessionEntry[];
	};
	/** The part of `branch` from a cut on ({@link SessionEntryIndex.branchViewFrom}), and what it was taken at. */
	fromCut?: {
		readonly start: number;
		readonly compactions: ReadCompactions["distinct"];
		readonly revision: number;
		readonly view: SessionEntry[];
	};
}

/** The facts of {@link BranchMemo} found by a walk over `branch`. */
function branchFactsOf(
	branch: readonly SessionEntry[],
): Pick<BranchMemo, "compactions" | "positions" | "newestKept" | "newestReset" | "notes" | "requests"> {
	const positions = new BranchPositionTable(branch);
	const compactions: number[] = [];
	const requests: number[] = [];
	let newestReset = -1;
	for (let index = 0; index < branch.length; index++) {
		const entry = branch[index]!;
		positions.set(entry.id, index);
		if (entry.type === "compaction") compactions.push(index);
		else if (entry.type === "reset_boundary") newestReset = index;
		if (isRolloverRequestEntry(entry)) requests.push(index);
	}
	return {
		compactions,
		positions,
		newestKept: newestKeptOnPath(branch),
		newestReset,
		notes: contextNotesEntriesRead(branch).map(entry => positions.get(entry.id)!),
		requests,
	};
}

/** Whether `entry` itself, not another entry of its id, lies on `memo`'s branch. */
function onBranch(memo: BranchMemo, entry: SessionEntry): boolean {
	const at = memo.positions.get(entry.id);
	return at !== undefined && memo.branch[at] === entry;
}

/**
 * Maintains the derived views over a session's entry list: id lookup, the
 * parent→children adjacency, the resolved label map, the active leaf, and the
 * running usage totals. Kept in lockstep with the manager's `#entries` so reads
 * stay O(1)/O(children) instead of rescanning the whole journal. Also backs
 * the main thread's read-only view of a worker-homed session's entries.
 */
export class MapEntryIndex {
	#entriesById = new Map<string, SessionEntry>();
	/** Each origin's copies ({@link SessionManager.appendEntryCopies}), by its id. */
	#copies = new Map<string, SessionEntry[]>();
	#children = new Map<string | null, SessionEntry[]>();
	#labels = new Map<string, string>();
	#leaf: string | null = null;
	#usage = emptyUsageStatistics();
	/** The origins whose usage {@link #usage} counted ({@link addEntryUsage}). */
	#usageOrigins: Record<string, true> = {};
	// Branch memo: getBranch() walks leaf-to-root per call (array + Set +
	// reverse) on per-frame/per-turn paths. The branch only changes on
	// insert/rebuild/setLeaf, so cache the array keyed on (leaf, generation).
	// An insert that extends the current leaf appends to the memo in place
	// (O(1)) instead of discarding it, and one that leaves the leaf where it
	// was keeps it. `branchView()` hands the memo out read-only and live: it
	// grows when such an insert lands, while a leaf change or rebuild starts a
	// fresh array (the old one is never mutated).
	#generation = 0;
	#branchCache: BranchMemo | undefined;
	/**
	 * Ids of entries that have a sibling and whose own subtree contains a user turn ({@link isUserRequestEntry}). Fork
	 * readers need only these marks. When an only child gains a sibling, {@link #holdsUserTurn} finds its state from
	 * the subtree. Recovery paths that drop a failed reply branch the session too, but leave no user turn behind, so
	 * they never read as forks.
	 */
	#withUserTurn = new Set<string>();
	#treePositionMemo: { generation: number; position: SessionTreePosition | undefined } | undefined;
	/** Own assistant prompt-cache counters on `branch` since the latest compaction or reset boundary. */
	#assistantCacheMemo:
		| { branch: readonly SessionEntry[]; scanned: number; input: number; cacheRead: number; cacheWrite: number }
		| undefined;

	clear(): void {
		this.#entriesById.clear();
		this.#copies.clear();
		this.#children.clear();
		this.#withUserTurn.clear();
		this.#labels.clear();
		this.#leaf = null;
		this.#usage = emptyUsageStatistics();
		this.#usageOrigins = {};
		this.#generation++;
		this.#branchCache = undefined;
		this.#assistantCacheMemo = undefined;
	}

	/** Index `entries` afresh; `each` is called with each entry and its position as the pass inserts it. */
	rebuild(entries: readonly SessionEntry[], each?: (entry: SessionEntry, position: number) => void): void {
		this.clear();
		for (let position = 0; position < entries.length; position++) {
			const entry = entries[position]!;
			this.insert(entry);
			each?.(entry, position);
		}
		this.settleLeaf(entries);
	}

	/**
	 * Finish inserting `entries`, all of them, one by one: a captured late-usage
	 * leaf can dangle after its target was rolled back or rewritten away.
	 */
	settleLeaf(entries: readonly SessionEntry[]): void {
		if (this.#leaf !== null && !this.#entriesById.has(this.#leaf)) this.setLeaf(lastSelfSelectedLeafId(entries));
	}

	insert(entry: SessionEntry): void {
		const previousLeaf = this.#leaf;
		// Late usage is physically last but replays to the active leaf captured at append time.
		const nextLeaf = sessionEntryLeafId(entry);
		const cache = this.#branchCache;
		const current =
			cache !== undefined &&
			cache.generation === this.#generation &&
			cache.leaf === previousLeaf &&
			!this.#entriesById.has(entry.id);
		// The links are read before the entry is indexed: it can be the parent the branch's first entry lacks.
		const extended =
			current &&
			nextLeaf === entry.id &&
			!!entry.parentId &&
			entry.parentId === previousLeaf &&
			this.#branchLinksHold(cache);
		this.#entriesById.set(entry.id, entry);
		const { copyOf } = entry;
		if (copyOf !== undefined) {
			const copies = this.#copies.get(copyOf);
			if (copies) copies.push(entry);
			else this.#copies.set(copyOf, [entry]);
		}
		this.#leaf = nextLeaf;
		this.#generation++;
		if (extended) {
			const position = cache.branch.push(entry) - 1;
			// The part from the cut a reader holds grows in the same step, as the branch view it is part of does.
			cache.fromCut?.view.push(entry);
			cache.positions.set(entry.id, position);
			if (entry.type === "compaction") cache.compactions.push(position);
			const kind = keptWholeKindOf(entry);
			if (kind) cache.newestKept[kind] = position;
			if (entry.type === "reset_boundary") cache.newestReset = position;
			cache.notes = contextNotesReadAfter(cache.notes, entry, position);
			if (isRolloverRequestEntry(entry)) cache.requests.push(position);
			cache.leaf = entry.id;
			cache.generation = this.#generation;
		} else if (
			current &&
			nextLeaf === previousLeaf &&
			nextLeaf !== entry.id &&
			// A walk from the leaf would now reach the entry only as the parent the branch's first entry lacks.
			cache.branch[0]?.parentId !== entry.id
		) {
			cache.generation = this.#generation;
		} else {
			this.#branchCache = undefined;
		}

		const bucket = this.#children.get(entry.parentId);
		if (bucket) {
			bucket.push(entry);
			// The only child until now gains a sibling: from here on a fork may count it.
			if (bucket.length === 2 && this.#holdsUserTurn(bucket[0]!)) this.#withUserTurn.add(bucket[0]!.id);
		} else this.#children.set(entry.parentId, [entry]);
		// A child indexed before its parent (an out-of-order journal) can already hold a user turn.
		const marksUserTurn = this.#holdsUserTurn(entry);
		const memo = this.#branchCache;
		const joins = marksUserTurn ? this.#markUserTurn(entry, extended ? undefined : memo) : undefined;
		// An extended branch can gain a fork only at the appended entry. A user turn that lands off the branch can make
		// one entry already on it a fork: the branch's child of the parent the newly marked entries join it at.
		if (extended && memo?.fork !== undefined && this.#forkBranches(entry)) memo.fork = memo.branch.length - 1;
		else if (joins !== undefined && memo?.fork !== undefined && joins > memo.fork) {
			if (this.#forkBranches(memo.branch[joins]!)) memo.fork = joins;
		}

		if (entry.type === "label") {
			if (entry.label) this.#labels.set(entry.targetId, entry.label);
			else this.#labels.delete(entry.targetId);
		}

		addEntryUsage(this.#usage, entry, this.#usageOrigins);
	}

	has(id: string): boolean {
		return this.#entriesById.has(id);
	}

	get(id: string): SessionEntry | undefined {
		return this.#entriesById.get(id);
	}

	/**
	 * The live id→entry map. Read-only for callers (lookups + `generateId`
	 * collision checks); never mutate it directly — go through `insert`/`rebuild`.
	 */
	entriesById(): Map<string, SessionEntry> {
		return this.#entriesById;
	}

	leafId(): string | null {
		return this.#leaf;
	}

	leafEntry(): SessionEntry | undefined {
		return this.#leaf ? this.#entriesById.get(this.#leaf) : undefined;
	}

	setLeaf(id: string | null): void {
		if (this.#leaf === id) return;
		this.#leaf = id;
		this.#generation++;
		this.#branchCache = undefined;
	}

	/**
	 * Drop the branch memo: the next read walks the branch again, and a view
	 * already handed out no longer grows. For an insert whose leaf move may be
	 * undone right after, and for in-place entry edits, which can change what
	 * the memo and the counters scanned from it were built from.
	 */
	detachBranchView(): void {
		this.#branchCache = undefined;
	}

	/**
	 * Mark `entry` and its ancestors that have a sibling as holding a user turn, up to the first one marked already or
	 * the first ancestor that is a user turn itself: every ancestor of a user turn indexed before was marked then, or
	 * when it gained a sibling. With `memo`, the position in its branch of the entry whose siblings gained a newly
	 * marked one: the branch's child of the parent a newly marked entry off the branch hangs from, or the branch's root
	 * for a new root; undefined for none. An entry off the branch whose parent lies on it before the branch's end has a
	 * sibling there, so it is newly marked exactly when the walk passes it.
	 */
	#markUserTurn(entry: SessionEntry, memo?: BranchMemo): number | undefined {
		let joins: number | undefined;
		let cursor: SessionEntry | undefined = entry;
		// The bound ends a walk round a parent cycle of a corrupt journal.
		for (let steps = this.#entriesById.size; cursor && steps > 0; steps--) {
			if (this.#hasSibling(cursor)) {
				if (this.#withUserTurn.has(cursor.id)) break;
				this.#withUserTurn.add(cursor.id);
			} else if (cursor !== entry && isUserRequestEntry(cursor)) break;
			const parent: SessionEntry | undefined =
				cursor.parentId === null ? undefined : this.#entriesById.get(cursor.parentId);
			if (memo && joins === undefined && !onBranch(memo, cursor)) {
				if (parent) {
					const at = memo.positions.get(parent.id);
					if (at !== undefined && memo.branch[at] === parent && at + 1 < memo.branch.length) joins = at + 1;
				} else if (cursor.parentId === null && memo.branch[0]?.parentId === null) {
					joins = 0;
				}
			}
			cursor = parent;
		}
		return joins;
	}

	/** Whether `entry` shares its parent with another entry. */
	#hasSibling(entry: SessionEntry): boolean {
		const siblings = this.#children.get(entry.parentId);
		return siblings !== undefined && siblings.length > 1;
	}

	/**
	 * Whether `entry`'s subtree, itself included, holds a user turn: found down its line of only children, at a user
	 * turn, at a fork (whose branches {@link #withUserTurn} answers for) or at the line's end.
	 */
	#holdsUserTurn(entry: SessionEntry): boolean {
		let cursor = entry;
		for (let steps = this.#entriesById.size; steps > 0; steps--) {
			if (isUserRequestEntry(cursor)) return true;
			const children = this.#children.get(cursor.id);
			if (children === undefined || children.length === 0) return false;
			if (children.length > 1) return children.some(child => this.#withUserTurn.has(child.id));
			cursor = children[0]!;
		}
		return false;
	}

	/**
	 * Where the active leaf sits in the tree: the branch it is on at the deepest
	 * fork its path passes through, and the user turns on the newest
	 * continuation below it. Undefined at the tip of a session without forks;
	 * the same object while the position is unchanged.
	 */
	treePosition(): SessionTreePosition | undefined {
		const memo = this.#treePositionMemo;
		if (memo?.generation === this.#generation) return memo.position;
		const next = this.#computeTreePosition();
		const position = memo && sameTreePosition(memo.position, next) ? memo.position : next;
		this.#treePositionMemo = { generation: this.#generation, position };
		return position;
	}

	/** Compaction entries on the active branch: how many times its context was compacted. */
	compactionCount(): number {
		return this.#memo().compactions.length;
	}

	/** The newest compaction entry on the active branch, or null. */
	latestCompaction(): CompactionEntry | null {
		const { branch, compactions } = this.#memo();
		const at = compactions.at(-1);
		return at === undefined ? null : (branch[at] as CompactionEntry);
	}

	/**
	 * Prompt-cache token counters for this session's own assistant turns on the
	 * active branch since the latest compaction or reset boundary. Excludes
	 * auxiliary `model_usage` calls, subagent `task` rollups, and pre-compaction
	 * or off-branch history so `cache_hit` reflects current agent cache health.
	 */
	assistantCacheUsage(): AssistantCacheStatistics {
		const branch = this.branchView();
		let memo = this.#assistantCacheMemo;
		if (memo?.branch !== branch) {
			memo = this.#assistantCacheMemo = { branch, scanned: 0, input: 0, cacheRead: 0, cacheWrite: 0 };
		}
		for (; memo.scanned < branch.length; memo.scanned++) {
			const entry = branch[memo.scanned]!;
			if (entry.type === "compaction" || entry.type === "reset_boundary") {
				memo.input = 0;
				memo.cacheRead = 0;
				memo.cacheWrite = 0;
				continue;
			}
			if (entry.type === "message" && entry.message.role === "assistant" && entry.message.usage) {
				memo.input += entry.message.usage.input;
				memo.cacheRead += entry.message.usage.cacheRead;
				memo.cacheWrite += entry.message.usage.cacheWrite;
			}
		}
		return { input: memo.input, cacheRead: memo.cacheRead, cacheWrite: memo.cacheWrite };
	}

	/** What the cold policy and the cut search read of the active branch ({@link BranchFacts}). */
	branchFacts(): BranchFacts {
		return this.#memo();
	}

	/**
	 * Position on the active branch of the first entry a change of `changed` reached, the branch's length for none. An
	 * entry and its copies can hold one message object, so a change inside it reaches each, on the branch or off it.
	 */
	firstReached(changed: readonly SessionEntry[]): number {
		const { branch, positions } = this.#memo();
		let first = branch.length;
		const take = (entry: SessionEntry | undefined): void => {
			if (!entry) return;
			const position = positions.get(entry.id);
			if (position !== undefined && position < first && branch[position] === entry) first = position;
		};
		for (const entry of changed) {
			const origin = entry.copyOf ?? entry.id;
			take(this.#entriesById.get(origin));
			const copies = this.#copies.get(origin);
			if (copies) for (const copy of copies) take(copy);
		}
		return first;
	}

	/**
	 * The branches at the parent of `entry` that make it a fork: its own and each sibling whose subtree holds a user
	 * turn; undefined for fewer than two.
	 */
	#forkBranches(entry: SessionEntry): SessionEntry[] | undefined {
		const siblings = this.#children.get(entry.parentId);
		if (!Array.isArray(siblings) || siblings.length < 2) return undefined;
		const branches = siblings.filter(sibling => sibling === entry || this.#withUserTurn.has(sibling.id));
		return branches.length < 2 ? undefined : branches;
	}

	/** Position in `path` of its deepest fork ({@link #forkBranches}), -1 for none. */
	#deepestFork(path: readonly SessionEntry[]): number {
		for (let index = path.length - 1; index >= 0; index--) if (this.#forkBranches(path[index]!)) return index;
		return -1;
	}

	#computeTreePosition(): SessionTreePosition | undefined {
		const memo = this.#memo();
		memo.fork ??= this.#deepestFork(memo.branch);
		let branch: SessionTreePosition["branch"];
		if (memo.fork !== -1) {
			const entry = memo.branch[memo.fork]!;
			const branches = this.#forkBranches(entry)!.sort(entriesByTimestamp);
			branch = { index: branches.indexOf(entry) + 1, count: branches.length };
		}

		let ahead = 0;
		const seen = new Set<string>();
		let cursor = this.#leaf;
		while (true) {
			// An only child is taken unasked: it holds a user turn when any entry below it does, and a line that holds
			// none adds no turn to the count.
			const children = this.#children.get(cursor);
			const next =
				children?.length === 1
					? children[0]
					: children
							?.filter(child => this.#withUserTurn.has(child.id))
							.sort(entriesByTimestamp)
							.at(-1);
			if (!next || seen.has(next.id)) break;
			seen.add(next.id);
			if (isUserRequestEntry(next)) ahead++;
			cursor = next.id;
		}

		if (branch === undefined) return ahead === 0 ? undefined : { ahead };
		return { branch, ahead };
	}

	childrenOf(parentId: string): SessionEntry[] {
		return [...(this.#children.get(parentId) ?? [])];
	}

	labelFor(id: string): string | undefined {
		return this.#labels.get(id);
	}

	labelsInEffect(): IterableIterator<[string, string]> {
		return this.#labels.entries();
	}

	usageSnapshot(): UsageStatistics {
		return { ...this.#usage };
	}

	/**
	 * Count the usage of `entries`, every one of this index in file order, again after a change in place: of two that
	 * share an id or an origin the first counts, as {@link insert} counted them. The prompt-cache counters count again
	 * at their next read.
	 */
	recountUsage(entries: readonly SessionEntry[]): void {
		this.#usage = emptyUsageStatistics();
		this.#usageOrigins = {};
		for (const entry of entries) addEntryUsage(this.#usage, entry, this.#usageOrigins);
		this.#assistantCacheMemo = undefined;
	}

	pathTo(id: string | null | undefined = this.#leaf): SessionEntry[] {
		// The memoized default-leaf branch stays private — callers may
		// sort/reverse/splice the result (the return type is SessionEntry[]),
		// so hand out a copy. Explicit fromId walks (rare) bypass the cache.
		if (id === undefined || id === this.#leaf) return this.branchView().slice();
		return this.#walk(id);
	}

	/** Assistant reply ending the turn at `leafId`, skipping any later side-channel entries. */
	predictionTurnId(leafId: string): string | undefined {
		const leaf = this.#entriesById.get(leafId);
		if (leaf?.type === "message" && leaf.message.role === "assistant") return leaf.id;
		const branch = leafId === this.#leaf ? this.branchView() : this.#walk(leafId);
		return branch.findLast(entry => entry.type === "message" && entry.message.role === "assistant")?.id;
	}

	/** The memoized active-leaf branch, without copying. Callers MUST NOT mutate it. */
	branchView(): readonly SessionEntry[] {
		return this.#memo().branch;
	}

	/**
	 * {@link branchView} from `start`, the cut `compactions` give on it, to the leaf. The same array while the branch
	 * view, `start`, `compactions` and `revision` (the entries' body revision) hold; an insert that extends the branch
	 * view grows it at its end in the same step, so a holder sees what a holder of `branchView()` sees. A change of any
	 * of them gives a new array, and an array handed out changes only by that growth. Read-only for callers, as
	 * `branchView()`'s.
	 */
	branchViewFrom(start: number, compactions: ReadCompactions, revision: number): readonly SessionEntry[] {
		const memo = this.#memo();
		const { distinct } = compactions;
		const kept = memo.fromCut;
		if (
			kept?.start === start &&
			kept.revision === revision &&
			kept.compactions.length === distinct.length &&
			kept.compactions.every((compaction, index) => compaction?.entry === distinct[index]?.entry)
		) {
			return kept.view;
		}
		const view = memo.branch.slice(start);
		memo.fromCut = { start, compactions: distinct, revision, view };
		return view;
	}

	#branchLinksHold(memo: BranchMemo): boolean {
		if (memo.linkEpoch === entryLinkEpoch) return true;
		const { branch } = memo;
		for (let index = branch.length - 1; index > 0; index--) {
			const parentId = branch[index]!.parentId;
			if (!parentId || this.#entriesById.get(parentId) !== branch[index - 1]) return false;
		}
		const parentId = branch[0]?.parentId;
		// The walk stops at a missing parent or a cycle, but must follow a newly reachable parent.
		if (parentId && this.#entriesById.has(parentId) && memo.positions.get(parentId) === undefined) return false;
		memo.linkEpoch = entryLinkEpoch;
		return true;
	}

	/** The branch memo, built by one walk from the leaf when the last one no longer holds. */
	#memo(): BranchMemo {
		let memo = this.#branchCache;
		if (memo === undefined || memo.generation !== this.#generation || !this.#branchLinksHold(memo)) {
			const leaf = this.#leaf ? this.#entriesById.get(this.#leaf) : undefined;
			const branch = leaf ? branchPath(leaf, this.#entriesById) : [];
			let fork = -1;
			for (let index = branch.length - 1; index >= 0 && fork === -1; index--) {
				if (this.#forkBranches(branch[index]!)) fork = index;
			}
			memo = this.#branchCache = {
				leaf: this.#leaf,
				generation: this.#generation,
				linkEpoch: entryLinkEpoch,
				branch,
				...branchFactsOf(branch),
				fork,
			};
		}
		return memo;
	}

	/**
	 * Find the branch facts again over the same branch, after held entries changed in place in a way that can change
	 * an input of theirs ({@link recheckBranchFacts}, or a change no announcement names).
	 */
	refreshBranchFacts(): void {
		const memo = this.#branchCache;
		if (memo !== undefined && memo.generation === this.#generation) {
			this.#branchCache = { ...memo, ...branchFactsOf(memo.branch) };
		}
	}

	/**
	 * Find the branch facts again when an in-place change of one of `changed` left them wrong for it
	 * ({@link branchFactsHoldFor}); an entry off the branch is in no fact.
	 */
	recheckBranchFacts(changed: Iterable<SessionEntry>): void {
		const memo = this.#branchCache;
		if (memo === undefined || memo.generation !== this.#generation) return;
		for (const entry of changed) {
			const position = memo.positions.get(entry.id);
			if (position === undefined || memo.branch[position] !== entry) continue;
			if (!branchFactsHoldFor(memo, entry, position)) {
				this.refreshBranchFacts();
				return;
			}
		}
	}

	/**
	 * Active branch with its model-only edits applied; ordinary appends extend the cached projection. `appliedCut` is
	 * the cut that last moved entries to and from the cold store: the projection holds the edited copies of the entries
	 * that were in memory when it was made, so after another cut it is made again.
	 */
	modelBranchView(revision: number, appliedCut: object | undefined): readonly SessionEntry[] {
		const cache = this.#memo();
		const branch = cache.branch;
		let memo = cache.model;
		if (!memo || memo.revision !== revision || memo.appliedCut !== appliedCut) {
			cache.model = memo = { revision, appliedCut, scanned: 0 };
		}
		let needsProjection = false;
		for (let i = memo.scanned; i < branch.length; i++) {
			const entry = branch[i];
			memo.projected?.push(entry);
			if (isShakeRecord(entry)) needsProjection = true;
		}
		if (needsProjection) memo.projected = projectShakeBranch(memo.projected ?? branch);
		memo.scanned = branch.length;
		return memo.projected ?? branch;
	}

	#walk(leaf: string | null): SessionEntry[] {
		// Per-path visited set (in branchPath): a corrupt cyclic parentId chain must stop at
		// the FIRST repeated id (a bare depth cap of `size` still duplicates
		// entries when unrelated entries inflate the index — e.g. a self-cycle
		// plus one unrelated entry yields [entry, entry]).
		const cursor = leaf ? this.#entriesById.get(leaf) : undefined;
		return cursor ? branchPath(cursor, this.#entriesById) : [];
	}

	tree(entries: readonly SessionEntry[]): SessionTreeNode[] {
		const nodes = new Map<string, SessionTreeNode>();
		const roots: SessionTreeNode[] = [];

		for (const entry of entries) {
			nodes.set(entry.id, { entry, children: [], label: this.#labels.get(entry.id) });
		}

		for (const entry of entries) {
			const node = nodes.get(entry.id)!;
			const parentId = entry.parentId;
			if (parentId === null || parentId === entry.id) {
				roots.push(node);
				continue;
			}

			const parent = nodes.get(parentId);
			if (parent) parent.children.push(node);
			else roots.push(node);
		}

		const stack = [...roots];
		while (stack.length > 0) {
			const node = stack.pop()!;
			node.children.sort(orderedByTimestamp);
			stack.push(...node.children);
		}

		return roots;
	}
}
