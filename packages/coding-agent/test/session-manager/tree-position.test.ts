import { describe, expect, it } from "bun:test";
import { heapStats } from "bun:jsc";
import { branchPath, type SessionEntry } from "@oh-my-pi/pi-coding-agent/session/session-entries";
import { SessionEntryIndex, SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import { isUserRequestEntry } from "@oh-my-pi/pi-coding-agent/session/transcript/transcript-entry";
import { assistantMsg, userMsg } from "../utilities";

/** Three answered turns: [prompt, reply] ids per turn. */
function threeTurns(session: SessionManager): [string, string][] {
	return [1, 2, 3].map(turn => [
		session.appendMessage(userMsg(`prompt ${turn}`)),
		session.appendMessage(assistantMsg(`reply ${turn}`)),
	]);
}

/** Pseudo-random numbers in [0, 1) from `seed` (mulberry32): a failing sequence replays from its seed. */
function random(seed: number): () => number {
	let state = seed >>> 0;
	return () => {
		state = (state + 0x6d2b79f5) >>> 0;
		let t = state;
		t = Math.imul(t ^ (t >>> 15), t | 1);
		t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
		return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
	};
}

/** One generated change to `session`: an append, a fork, a branch switch, a rewind, a compaction or a side call's usage. */
function change(session: SessionManager, rand: () => number, turn: number): void {
	const entries = session.getEntries();
	const path = session.getBranch();
	const pick = (items: readonly SessionEntry[]): SessionEntry | undefined => items[Math.floor(rand() * items.length)];
	const roll = rand();
	const anywhere = pick(entries);
	const onPath = pick(path);
	if (roll < 0.25) session.appendMessage(userMsg(`prompt ${turn}`));
	else if (roll < 0.5) session.appendMessage(assistantMsg(`reply ${turn}`));
	else if (roll < 0.57) session.appendThinkingLevelChange(rand() < 0.5 ? "low" : "high");
	else if (roll < 0.63 && onPath) session.appendCompaction(`summary ${turn}`, undefined, onPath.id, 1000);
	else if (roll < 0.71 && onPath) session.branch(onPath.id);
	else if (roll < 0.79 && anywhere) session.branch(anywhere.id);
	else if (roll < 0.83) session.branchWithSummary(anywhere?.id ?? null, `left ${turn}`);
	// Off the active branch: the leaf stays while a sibling of a path entry may gain a user turn.
	else if (roll < 0.91) {
		const message = rand() < 0.5 ? userMsg(`side prompt ${turn}`) : assistantMsg(`side reply ${turn}`);
		session.appendMessageToBranch(message, anywhere?.id ?? null);
	} else if (roll < 0.93 && anywhere) session.appendLabelChange(anywhere.id, `label ${turn}`);
	// A side call's usage under the entry that was the leaf when it began: a sibling of the line grown since.
	else if (roll < 0.95 && anywhere) {
		const { api, provider, model, usage, stopReason } = assistantMsg("side call");
		session.appendModelUsage(
			{ purpose: "side", api, provider, model, usage, stopReason },
			{ sessionId: session.getSessionId(), parentId: anywhere.id },
			{ preserveActiveLeaf: true },
		);
	} else if (roll < 0.97) session.resetLeaf();
	else session.appendMessage(userMsg(`prompt ${turn}`));
}

/**
 * The tree position by its definition, over `entries` in the order an index takes them, at `leafId`: an entry holds a
 * user turn when one lies in its subtree; a fork is an entry on the branch with a sibling that holds one, the deepest
 * of them named with its place among those siblings by time; the turns ahead are the user turns on the newest
 * continuation below the leaf, taken at each step among the children that hold one.
 */
function fullTreePosition(entries: readonly SessionEntry[], leafId: string | null) {
	const byId = new Map(entries.map(entry => [entry.id, entry]));
	const children = new Map<string | null, SessionEntry[]>();
	for (const entry of entries) {
		const siblings = children.get(entry.parentId);
		if (siblings) siblings.push(entry);
		else children.set(entry.parentId, [entry]);
	}
	const holds = new Set<string>();
	for (const entry of entries) {
		if (!isUserRequestEntry(entry)) continue;
		let cursor: SessionEntry | undefined = entry;
		while (cursor && !holds.has(cursor.id)) {
			holds.add(cursor.id);
			cursor = cursor.parentId === null ? undefined : byId.get(cursor.parentId);
		}
	}
	const byTime = (a: SessionEntry, b: SessionEntry) => Date.parse(a.timestamp) - Date.parse(b.timestamp);
	const leaf = leafId === null ? undefined : byId.get(leafId);
	const branch = leaf ? branchPath(leaf, byId) : [];
	let fork: { index: number; count: number } | undefined;
	for (let index = branch.length - 1; index >= 0 && fork === undefined; index--) {
		const entry = branch[index]!;
		const branches = (children.get(entry.parentId) ?? []).filter(
			sibling => sibling === entry || holds.has(sibling.id),
		);
		if (branches.length < 2) continue;
		branches.sort(byTime);
		fork = { index: branches.indexOf(entry) + 1, count: branches.length };
	}
	let ahead = 0;
	const seen = new Set<string>();
	for (let cursor = leafId; ;) {
		const next = (children.get(cursor) ?? [])
			.filter(child => holds.has(child.id))
			.sort(byTime)
			.at(-1);
		if (!next || seen.has(next.id)) break;
		seen.add(next.id);
		if (isUserRequestEntry(next)) ahead++;
		cursor = next.id;
	}
	if (fork === undefined) return ahead === 0 ? undefined : { ahead };
	return { branch: fork, ahead };
}

/** Rounds of a prompt, or with `prompts` off a thinking-level change in its place, a reply calling a tool, its result
 * and a closing reply. */
function toolRounds(rounds: number, prompts: boolean): SessionEntry[] {
	const session = SessionManager.inMemory();
	for (let round = 0; round < rounds; round++) {
		const id = `call-${round}`;
		if (prompts) session.appendMessage(userMsg(`prompt ${round}`));
		else session.appendThinkingLevelChange(round % 2 === 0 ? "low" : "high");
		session.appendMessage({
			...assistantMsg(""),
			content: [{ type: "toolCall", id, name: "bash", arguments: { command: `make ${round}` } }],
			stopReason: "toolUse",
		});
		session.appendMessage({
			role: "toolResult",
			toolCallId: id,
			toolName: "bash",
			content: [{ type: "text", text: "ok" }],
			isError: false,
			timestamp: Date.now(),
		});
		session.appendMessage(assistantMsg(`reply ${round}`));
	}
	return session.getEntries();
}

/** The heap bytes per entry an index of `entries` keeps once a full collection ran. */
function indexBytesPerEntry(entries: readonly SessionEntry[]): number {
	Bun.gc(true);
	const before = heapStats().heapSize;
	const index = new SessionEntryIndex();
	for (const entry of entries) index.insert(entry);
	Bun.gc(true);
	const bytes = heapStats().heapSize - before;
	expect(index.leafId()).toBe(entries.at(-1)!.id);
	return bytes / entries.length;
}

describe("SessionManager.getTreePosition", () => {
	it("counts the turns a rewind left past the leaf", () => {
		const session = SessionManager.inMemory();
		const turns = threeTurns(session);
		// Esc Esc on the second prompt moves the leaf to the reply before it.
		session.branch(turns[0]![1]);
		expect(session.getTreePosition()).toEqual({ ahead: 2 });
	});

	it("shows the branch at a fork, from either side, and keeps one object while it holds", () => {
		const session = SessionManager.inMemory();
		const turns = threeTurns(session);
		session.branch(turns[0]![1]);
		session.appendMessage(userMsg("prompt 2, asked again"));
		const fork = session.getTreePosition();
		expect(fork).toEqual({ branch: { index: 2, count: 2 }, ahead: 0 });

		// Entries that do not move between branches leave the same position object
		// (the status line compares it by identity).
		session.appendThinkingLevelChange("low");
		expect(session.getTreePosition()).toBe(fork);

		// Back on the older branch's tip: first of two, nothing ahead.
		session.branch(turns[2]![1]);
		expect(session.getTreePosition()).toEqual({ branch: { index: 1, count: 2 }, ahead: 0 });
		// Rewound on it: the deepest fork above stays named alongside the turns ahead.
		session.branch(turns[1]![1]);
		expect(session.getTreePosition()).toEqual({ branch: { index: 1, count: 2 }, ahead: 1 });
	});

	it("has none on a single line, nor for branches without a user turn such as a dropped failed reply", () => {
		const line = SessionManager.inMemory();
		threeTurns(line);
		line.appendThinkingLevelChange("high");
		expect(line.getTreePosition()).toBeUndefined();

		const session = SessionManager.inMemory();
		const prompt = session.appendMessage(userMsg("prompt"));
		session.appendMessage(assistantMsg("failed reply"));
		// Recovery moves the leaf back to the prompt and answers again.
		session.branch(prompt);
		expect(session.getTreePosition()).toBeUndefined();
		session.appendMessage(assistantMsg("retried reply"));
		expect(session.getTreePosition()).toBeUndefined();
	});
});

describe("SessionEntryIndex.treePosition", () => {
	it("equals its definition after every step of generated sessions, also indexed out of file order", () => {
		let forked = 0;
		let rewound = 0;
		let compacted = 0;
		for (let seed = 1; seed <= 60; seed++) {
			const rand = random(seed);
			const session = SessionManager.inMemory();
			for (let step = 0; step < 80; step++) {
				// Several entries can land between two reads of the status line.
				const changes = 1 + Math.floor(rand() * 3);
				for (let made = 0; made < changes; made++) change(session, rand, step);
				const entries = session.getEntries();
				const leaf = session.getLeafId();
				const position = session.getTreePosition();
				expect({ seed, step, position }).toEqual({ seed, step, position: fullTreePosition(entries, leaf) });
				// The same entries in reverse, as a journal that holds each child before its parent reads, and shuffled.
				const shuffle = random(seed * 1_000 + step);
				const shuffled = [...entries];
				for (let at = shuffled.length - 1; at > 0; at--) {
					const other = Math.floor(shuffle() * (at + 1));
					[shuffled[at], shuffled[other]] = [shuffled[other]!, shuffled[at]!];
				}
				for (const [order, indexed] of [
					["reversed", [...entries].reverse()],
					["shuffled", shuffled],
				] as const) {
					const index = new SessionEntryIndex();
					for (const entry of indexed) index.insert(entry);
					index.setLeaf(leaf);
					expect({ seed, step, order, position: index.treePosition() }).toEqual({
						seed,
						step,
						order,
						position: fullTreePosition(indexed, leaf),
					});
				}
				if (position?.branch) forked++;
				if (position && position.ahead > 0) rewound++;
				if (session.getBranch().some(entry => entry.type === "compaction")) compacted++;
			}
		}
		// The sequences reach forks, rewinds and compactions on the active branch, not only a single line.
		expect(forked).toBeGreaterThan(100);
		expect(rewound).toBeGreaterThan(100);
		expect(compacted).toBeGreaterThan(100);
	});

	it.each([
		{ shape: "a single line", forked: false, planted: false, lookups: 1, expected: undefined },
		{
			shape: "a fork near the root",
			forked: true,
			planted: false,
			lookups: 2,
			expected: { branch: { index: 2, count: 2 }, ahead: 0 },
		},
		{
			shape: "a fork near the root, with two ids of one hash",
			forked: true,
			planted: true,
			lookups: 2,
			expected: { branch: { index: 2, count: 2 }, ahead: 0 },
		},
	])(
		"reads at most two entries per append on $shape, and by id alone those its id lookups land on, however long the branch",
		({ forked, planted, lookups, expected }) => {
			const session = SessionManager.inMemory();
			session.appendMessage(userMsg("prompt 1"));
			const reply = session.appendMessage(assistantMsg("reply 1"));
			if (forked) {
				session.appendMessage(userMsg("prompt 2"));
				session.branch(reply);
				session.appendMessage(userMsg("prompt 2, asked again"));
			}
			const head = session.getEntries().length;
			for (let turn = 3; turn <= 500; turn++) {
				session.appendMessage(userMsg(`prompt ${turn}`));
				session.appendMessage(assistantMsg(`reply ${turn}`));
			}

			// Replay the entries into an index as appends, reading the position after each as the status line does.
			const entries = renamed(session.getEntries(), planted ? PLANTED_IDS : new Map());
			// Each id has a hash of its own but the planted two, which share one.
			expect(new Set(entries.map(entry => Bun.hash.xxHash32(entry.id))).size).toBe(
				entries.length - (planted ? 1 : 0),
			);
			const visited = new Set<string>();
			const idsRead = new Set<string>();
			let counting = false;
			const index = new SessionEntryIndex();
			const visitsPerAppend: number[] = [];
			const idOnlyPerAppend: number[] = [];
			for (const [position, entry] of entries.entries()) {
				index.insert(
					new Proxy(entry, {
						get(target, key, receiver) {
							// A read of any field but the id is a visit, as a walk back to the fork reads each entry's parent. An
							// entry whose id alone is read is counted apart: an id lookup reads the id of each entry its hash lands
							// on, one more where two ids share a hash, and a scan of the ids reads every entry's.
							if (counting) (key === "id" ? idsRead : visited).add(target.id);
							return Reflect.get(target, key, receiver);
						},
					}),
				);
				visited.clear();
				idsRead.clear();
				counting = true;
				index.treePosition();
				counting = false;
				if (position >= head) {
					visitsPerAppend.push(visited.size);
					idOnlyPerAppend.push([...idsRead].filter(id => !visited.has(id)).length);
				}
			}

			expect(visitsPerAppend).toHaveLength(996);
			// The fork's entry and its sibling.
			expect(Math.max(...visitsPerAppend)).toBeLessThanOrEqual(2);
			// The entries of the lookups, the leaf's and on a fork its parent's, and the other planted id where a lookup
			// lands on the hash the two share.
			expect(Math.max(...idOnlyPerAppend)).toBeLessThanOrEqual(lookups + (planted ? 1 : 0));
			expect(index.treePosition()).toEqual(expected);
		},
	);

	it("reads the tree position after an off-branch user message without scanning back to the fork", () => {
		const session = SessionManager.inMemory();
		session.appendMessage(userMsg("prompt 1"));
		const reply = session.appendMessage(assistantMsg("reply 1"));
		const side = session.appendMessage(userMsg("prompt 2"));
		session.branch(reply);
		session.appendMessage(userMsg("prompt 2, asked again"));
		for (let turn = 3; turn <= 500; turn++) {
			session.appendMessage(userMsg(`prompt ${turn}`));
			session.appendMessage(assistantMsg(`reply ${turn}`));
		}
		const entries = renamed(session.getEntries(), OFF_BRANCH_PLANTED_IDS);
		// Each id has a hash of its own but the planted two, which share one.
		expect(new Set(entries.map(entry => Bun.hash.xxHash32(entry.id))).size).toBe(entries.length - 1);
		const visited = new Set<string>();
		const idsRead = new Set<string>();
		let counting = false;
		const counted = (entry: SessionEntry): SessionEntry =>
			new Proxy(entry, {
				get(target, key, receiver) {
					// As in the read per append above: a read of any field but the id is a visit, and an entry whose id alone
					// is read is counted apart.
					if (counting) (key === "id" ? idsRead : visited).add(target.id);
					return Reflect.get(target, key, receiver);
				},
			});
		const index = new SessionEntryIndex();
		for (const entry of entries) index.insert(counted(entry));
		const before = index.treePosition();

		// A user message under the side branch, appended without moving the leaf.
		const question = {
			type: "message",
			id: "side-question",
			parentId: entries[session.getEntries().findIndex(entry => entry.id === side)]!.id,
			timestamp: new Date().toISOString(),
			message: userMsg("a question on the side"),
			activeLeafId: index.leafId(),
		} as SessionEntry;
		index.insert(counted(question));
		counting = true;
		const after = index.treePosition();
		counting = false;
		expect(visited.size).toBeLessThanOrEqual(4);
		// By id alone: the entries of its two id lookups, the fork's parent's and the leaf's, and the root, whose id shares
		// the fork parent's hash.
		expect([...idsRead].filter(id => !visited.has(id)).length).toBeLessThanOrEqual(3);
		expect(after).toEqual(before);

		const fresh = new SessionEntryIndex();
		for (const entry of [...entries, question]) fresh.insert(entry);
		fresh.setLeaf(index.leafId());
		expect(after).toEqual(fresh.treePosition());
	});

	it("reads the tree position a walk gives after a user message appended as a new root", () => {
		const session = SessionManager.inMemory();
		for (let turn = 1; turn <= 20; turn++) {
			session.appendMessage(userMsg(`prompt ${turn}`));
			session.appendMessage(assistantMsg(`reply ${turn}`));
		}
		const index = new SessionEntryIndex();
		for (const entry of session.getEntries()) index.insert(entry);
		index.treePosition();

		// A user message with no parent, appended without moving the leaf: a sibling of the branch's first entry.
		const root = {
			type: "message",
			id: "new-root",
			parentId: null,
			timestamp: new Date().toISOString(),
			message: userMsg("a fresh start"),
			activeLeafId: index.leafId(),
		} as SessionEntry;
		index.insert(root);

		const fresh = new SessionEntryIndex();
		for (const entry of [...session.getEntries(), root]) fresh.insert(entry);
		fresh.setLeaf(index.leafId());
		expect(index.treePosition()).toEqual(fresh.treePosition());
	});

	it("keeps nothing per entry for the user turns of a session without forks, at 8,000 entries", () => {
		// Two sessions of one shape; in the second no entry holds a user turn, so what an index of the first keeps beyond
		// one of the second is what it keeps for user turns. An index that marks each entry holding one keeps a Set
		// entry, some 30 to 60 bytes, for nearly every entry.
		const withTurns = toolRounds(2_000, true);
		const withoutTurns = toolRounds(2_000, false);
		// The first indexes a process builds make objects of their own, and a collection can free an earlier test's
		// objects while one is counted: each session is indexed once uncounted, then the middle of three counts is taken.
		const counted = (entries: readonly SessionEntry[]): number => {
			indexBytesPerEntry(entries);
			const counts = [indexBytesPerEntry(entries), indexBytesPerEntry(entries), indexBytesPerEntry(entries)];
			return counts.sort((a, b) => a - b)[1]!;
		};
		expect(counted(withTurns) - counted(withoutTurns)).toBeLessThan(8);
	}, 60_000);
});

/**
 * A chain of `count` entries with ids of eight hex digits, as `generateId` makes them, each the only child of the one
 * before.
 */
function chainOf(count: number): SessionEntry[] {
	const chain: SessionEntry[] = [];
	for (let n = 0; n < count; n++) {
		chain.push({
			type: "custom",
			customType: "test.tree-position.chain",
			id: (0x10000000 + n * 7919).toString(16),
			parentId: chain.at(-1)?.id ?? null,
			timestamp: "2026-12-01T08:00:00.000Z",
		});
	}
	return chain;
}

describe("SessionEntryIndex heap", () => {
	it("keeps at most 60 bytes per entry for its ids and children over a 50,000-entry chain", () => {
		const chain = chainOf(50_000);
		// A Map from id to entry and a Map from parent id to an array of children kept about 210 bytes per entry.
		indexBytesPerEntry(chain);
		const counts = [indexBytesPerEntry(chain), indexBytesPerEntry(chain), indexBytesPerEntry(chain)];
		expect(counts.sort((a, b) => a - b)[1]!).toBeLessThanOrEqual(60);
	}, 60_000);

	it("keeps at most 8 bytes per entry for the branch positions of a 150,000-entry branch", () => {
		const count = 150_000;
		const index = new SessionEntryIndex();
		for (const entry of chainOf(count)) index.insert(entry);
		// Built twice before the counted build, so the code it runs is compiled before it is counted; each kept, so the
		// count is what the counted build adds. A table of id hashes and positions kept 2^18 slots of 8 bytes, 14 bytes
		// an entry.
		const held = [index.branchFacts()];
		index.refreshBranchFacts();
		held.push(index.branchFacts());
		const counts: number[] = [];
		for (let run = 0; run < 3; run++) {
			Bun.gc(true);
			const before = heapStats().heapSize;
			index.refreshBranchFacts();
			held.push(index.branchFacts());
			Bun.gc(true);
			counts.push((heapStats().heapSize - before) / count);
		}
		expect(new Set(held).size).toBe(held.length);
		expect(held.at(-1)!.positions.get(index.leafId()!)).toBe(count - 1);
		expect(counts.sort((a, b) => a - b)[1]!).toBeLessThanOrEqual(8);
	}, 60_000);
});

/** Two ids of eight hex digits that `Bun.hash.xxHash32` gives one hash, planted after the fixture's first four entries. */
const PLANTED_IDS: ReadonlyMap<number, string> = new Map([
	[5, "09c8b8ce"],
	[400, "0f9c366f"],
]);

/**
 * `entries` with ids of eight hex digits made from their positions, but each position `planted` names, and each
 * parent renamed with them.
 */
function renamed(entries: readonly SessionEntry[], planted: ReadonlyMap<number, string>): SessionEntry[] {
	const ids = new Map<string, string>();
	for (const [position, entry] of entries.entries()) {
		ids.set(entry.id, planted.get(position) ?? (0x10000000 + position * 7919).toString(16));
	}
	return entries.map(entry => ({
		...entry,
		id: ids.get(entry.id)!,
		parentId: entry.parentId === null ? null : ids.get(entry.parentId)!,
	}));
}

/** The two ids of one hash, planted where the off-branch read looks an id up: the root and the fork's parent. */
const OFF_BRANCH_PLANTED_IDS: ReadonlyMap<number, string> = new Map([
	[0, "09c8b8ce"],
	[1, "0f9c366f"],
]);
