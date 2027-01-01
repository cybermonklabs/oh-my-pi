/**
 * Contract: `SessionEntryIndex` answers every read as the index that kept its entries in Maps did (`MapEntryIndex`, a
 * copy of it), over seeded journals of forks, children before their parents, repeated ids, ids that are not strings,
 * parent cycles, missing parents, recovery copies, labels, leaf moves, `clear()` and `rebuild()`.
 */
import { describe, expect, it, spyOn } from "bun:test";
import type { AssistantMessage, ToolResultMessage, UserMessage } from "@oh-my-pi/pi-ai";
import { CONTEXT_NOTES_ENTRY_TYPE } from "@oh-my-pi/pi-coding-agent/session/context-notes";
import type { SessionEntry } from "@oh-my-pi/pi-coding-agent/session/session-entries";
import { SessionEntryIndex } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import { MapEntryIndex } from "../helpers/map-entry-index";

const STEP = "test.entry-index.step";
const STARTED = Date.parse("2026-12-01T08:00:00.000Z");
/** Ids no entry has, among them ids that are not strings, which a journal's unchecked fields can hold. */
const ODD_LOOKUPS = ["", "absent", "10000", undefined, null, Number.NaN, 0, -0, false, { odd: -1 }] as unknown[];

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

type Kind = "user" | "assistant" | "task" | "step" | "compaction" | "reset" | "notes" | "usage";
const KINDS: readonly Kind[] = [
	"user",
	"user",
	"assistant",
	"assistant",
	"task",
	"step",
	"compaction",
	"reset",
	"notes",
	"usage",
];

function usageOf(n: number) {
	return {
		input: n,
		output: 2 * n,
		cacheRead: n % 7,
		cacheWrite: n % 5,
		totalTokens: 3 * n,
		cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: n / 1_000 },
	};
}

/** What the two indexes are asked, typed by the members both have. */
interface Index {
	insert(entry: SessionEntry): void;
	clear(): void;
	rebuild(entries: readonly SessionEntry[]): void;
	settleLeaf(entries: readonly SessionEntry[]): void;
	setLeaf(id: string | null): void;
	detachBranchView(): void;
	refreshBranchFacts(): void;
	recheckBranchFacts(changed: Iterable<SessionEntry>): void;
	recountUsage(entries: readonly SessionEntry[]): void;
	has(id: string): boolean;
	get(id: string): SessionEntry | undefined;
	entriesById(): { get(id: string): SessionEntry | undefined; has(id: string): boolean; readonly size: number };
	leafId(): string | null;
	leafEntry(): SessionEntry | undefined;
	childrenOf(parentId: string): SessionEntry[];
	branchView(): readonly SessionEntry[];
	pathTo(id?: string | null): SessionEntry[];
	predictionTurnId(leafId: string): string | undefined;
	treePosition(): unknown;
	compactionCount(): number;
	latestCompaction(): SessionEntry | null;
	assistantCacheUsage(): unknown;
	usageSnapshot(): unknown;
	labelsInEffect(): IterableIterator<[string, string]>;
	firstReached(changed: readonly SessionEntry[]): number;
	modelBranchView(revision: number, appliedCut: object | undefined): readonly SessionEntry[];
	branchFacts(): {
		compactions: readonly number[];
		newestKept: object;
		newestReset: number;
		notes: readonly number[];
		requests: readonly number[];
		positions: { get(id: string): number | undefined };
	};
}

/** Every read of `index`, entries given by the order they were made in (`serial`), -1 for none. */
function readsOf(
	index: Index,
	asked: readonly unknown[],
	sample: readonly SessionEntry[],
	serial: Map<SessionEntry, number>,
) {
	const no = (entry: SessionEntry | null | undefined): number => (entry ? serial.get(entry)! : -1);
	const nos = (entries: readonly SessionEntry[]): number[] => entries.map(no);
	const byId = index.entriesById();
	const facts = index.branchFacts();
	const ask = asked as string[];
	return {
		leaf: index.leafId(),
		leafEntry: no(index.leafEntry()),
		size: byId.size,
		lookups: ask.map(id => [no(index.get(id)), index.has(id), no(byId.get(id)), byId.has(id)]),
		children: [null, ...ask].map(id => nos(index.childrenOf(id as string))),
		branch: nos(index.branchView()),
		paths: ask.slice(0, 6).map(id => nos(index.pathTo(id))),
		predictions: ask.slice(0, 6).map(id => index.predictionTurnId(id)),
		tree: index.treePosition(),
		facts: {
			compactions: [...facts.compactions],
			newestKept: { ...facts.newestKept },
			newestReset: facts.newestReset,
			notes: [...facts.notes],
			requests: [...facts.requests],
			positions: ask.map(id => facts.positions.get(id)),
		},
		firstReached: [index.firstReached(sample), ...sample.map(entry => index.firstReached([entry]))],
		compactionCount: index.compactionCount(),
		latestCompaction: no(index.latestCompaction()),
		cache: index.assistantCacheUsage(),
		usage: index.usageSnapshot(),
		labels: [...index.labelsInEffect()],
		model: nos(index.modelBranchView(0, undefined)),
	};
}

/**
 * Drive `seed`'s journal through both indexes, holding every read to the Map index's after each step that reads.
 * Returns how many steps read, and counts of the shapes the journal reached.
 */
function replay(seed: number, steps: number, make: () => Index = () => new SessionEntryIndex()) {
	const rand = random(seed);
	const pick = <T>(list: readonly T[]): T | undefined => list[Math.floor(rand() * list.length)];
	const subject = make();
	const reference = new MapEntryIndex();
	const both = (act: (index: Index) => void): void => {
		act(subject);
		act(reference);
	};
	const serial = new Map<SessionEntry, number>();
	let inserted: SessionEntry[] = [];
	let minted = 0;
	/** Ids a child named as its parent before any entry had them: the parent comes later. */
	const promised: string[] = [];
	const seen = { forks: 0, waiting: 0, repeats: 0, odd: 0, cycles: 0, missing: 0, copies: 0, clears: 0, rebuilds: 0 };
	const nextId = (): string => `e-${seed}-${minted++}`;
	const oddId = (): string => {
		seen.odd++;
		const roll = rand();
		if (roll < 0.3) return (10_000 + minted++) as unknown as string;
		// A string id that prints as a number id before it: one origin to the usage count, two ids to the index.
		if (roll < 0.45) return String(10_000 + Math.floor(rand() * minted));
		if (roll < 0.7) return { odd: minted++ } as unknown as string;
		return pick([Number.NaN, 0, -0, null, undefined, false]) as unknown as string;
	};
	const at = (): string => new Date(STARTED + Math.floor(rand() * 40) * 1_000).toISOString();

	const entryOf = (kind: Kind, id: string, parentId: string | null): SessionEntry => {
		const fields = { id, parentId, timestamp: at() };
		const n = minted++;
		switch (kind) {
			case "user": {
				const message: UserMessage = {
					role: "user",
					content: [{ type: "text", text: `prompt ${n}` }],
					timestamp: n,
				};
				return { ...fields, type: "message", message };
			}
			case "assistant": {
				const message: AssistantMessage = {
					role: "assistant",
					content: [{ type: "text", text: `reply ${n}` }],
					api: "anthropic-messages",
					provider: "anthropic",
					model: "claude-sonnet",
					usage: usageOf(n),
					stopReason: "stop",
					timestamp: n,
				};
				return { ...fields, type: "message", message };
			}
			case "task": {
				const message: ToolResultMessage = {
					role: "toolResult",
					toolCallId: `call-${n}`,
					toolName: "task",
					content: [{ type: "text", text: "done" }],
					details: { usage: usageOf(n) },
					isError: false,
					timestamp: n,
				};
				return { ...fields, type: "message", message };
			}
			case "usage":
				return { ...fields, type: "model_usage", usage: usageOf(n) } as unknown as SessionEntry;
			case "compaction":
				return {
					...fields,
					type: "compaction",
					summary: "summary",
					tokensBefore: 1_000,
					firstKeptEntryId: pick(inserted)?.id ?? "absent",
				} as SessionEntry;
			case "reset":
				return { ...fields, type: "reset_boundary" };
			case "notes":
				return {
					...fields,
					type: "custom",
					customType: CONTEXT_NOTES_ENTRY_TYPE,
					data: { version: 1, text: `n ${n}` },
				};
			case "step":
				return { ...fields, type: "custom", customType: STEP };
		}
	};
	const insert = (entry: SessionEntry): void => {
		if (!serial.has(entry)) serial.set(entry, serial.size);
		both(index => index.insert(entry));
		inserted.push(entry);
	};
	const kind = (): Kind => pick(KINDS)!;

	let reads = 0;
	for (let step = 0; step < steps; step++) {
		const leaf = subject.leafId();
		const anywhere = pick(inserted);
		const roll = rand();
		if (roll < 0.24 || !anywhere) insert(entryOf(kind(), nextId(), leaf));
		else if (roll < 0.32) {
			seen.forks++;
			insert(entryOf(kind(), nextId(), anywhere.id));
		} else if (roll < 0.38) {
			// Off the branch, with the leaf left where it was.
			insert({ ...entryOf(kind(), nextId(), anywhere.id), activeLeafId: leaf });
		} else if (roll < 0.43) {
			// A child before its parent: the parent's id comes later, as a promised entry.
			const parent = promised.length > 0 && rand() < 0.5 ? pick(promised)! : `p-${seed}-${minted++}`;
			if (!promised.includes(parent)) promised.push(parent);
			seen.waiting++;
			insert(entryOf(kind(), nextId(), parent));
		} else if (roll < 0.48 && promised.length > 0) {
			const id = promised.splice(Math.floor(rand() * promised.length), 1)[0]!;
			insert(entryOf(kind(), id, rand() < 0.7 ? leaf : (pick(inserted)?.id ?? null)));
		} else if (roll < 0.53) {
			// An id an earlier entry has: a corrupt journal's, or a replayed line.
			seen.repeats++;
			insert(entryOf(kind(), anywhere.id, rand() < 0.5 ? leaf : (pick(inserted)?.id ?? null)));
		} else if (roll < 0.58) {
			const id = oddId();
			insert(entryOf(rand() < 0.5 ? "step" : kind(), id, rand() < 0.5 ? leaf : (pick(inserted)?.id ?? null)));
		} else if (roll < 0.61) {
			// A parent cycle: an entry that is its own parent, or two that are each other's.
			seen.cycles++;
			if (rand() < 0.5) {
				const id = nextId();
				insert(entryOf(kind(), id, id));
			} else {
				const first = nextId();
				const second = nextId();
				insert(entryOf(kind(), first, second));
				insert(entryOf(kind(), second, first));
			}
		} else if (roll < 0.64) {
			seen.missing++;
			insert(entryOf(kind(), nextId(), "never-inserted"));
		} else if (roll < 0.66) {
			insert(entryOf(kind(), nextId(), null));
		} else if (roll < 0.72) {
			const target = pick([...inserted.map(entry => entry.id), "absent", null] as (string | null)[])!;
			both(index => index.setLeaf(target));
		} else if (roll < 0.75) {
			// A recovery copy of an entry, under its own id.
			seen.copies++;
			insert({
				...entryOf(rand() < 0.7 ? "assistant" : kind(), nextId(), leaf),
				copyOf: anywhere.copyOf ?? anywhere.id,
			});
		} else if (roll < 0.78) {
			const label = rand() < 0.3 ? undefined : `label ${minted}`;
			insert({ ...entryOf("step", nextId(), leaf), type: "label", targetId: anywhere.id, label } as SessionEntry);
		} else if (roll < 0.8) both(index => index.detachBranchView());
		else if (roll < 0.83) {
			// An in-place change the session announces.
			if (anywhere.type === "reset_boundary") Object.assign(anywhere, { type: "custom", customType: STEP });
			else if (anywhere.type === "custom" && anywhere.customType === STEP)
				Object.assign(anywhere, { type: "reset_boundary" });
			if (rand() < 0.5) both(index => index.recheckBranchFacts([anywhere]));
			else both(index => index.refreshBranchFacts());
		} else if (roll < 0.845) {
			seen.clears++;
			both(index => index.clear());
			inserted = [];
		} else if (roll < 0.87) {
			seen.rebuilds++;
			// The same entries again, or a shuffled or shortened list of them.
			const order = rand();
			const entries =
				order < 0.4
					? inserted
					: order < 0.7
						? inserted.toSorted(() => rand() - 0.5)
						: inserted.slice(0, Math.floor(rand() * inserted.length));
			both(index => index.rebuild(entries));
			inserted = [...entries];
		} else if (roll < 0.88) both(index => index.settleLeaf(inserted));
		else if (roll < 0.9) both(index => index.recountUsage(inserted));
		else insert(entryOf(kind(), nextId(), leaf));

		if (rand() < 0.3) continue;
		reads++;
		const asked = [...new Set([...inserted.map(entry => entry.id), ...promised, ...ODD_LOOKUPS])];
		const sample = [...new Set(Array.from({ length: 4 }, () => pick(inserted)).filter(entry => entry !== undefined))];
		const where = { seed, step };
		expect({ where, reads: readsOf(subject, asked, sample, serial) }).toEqual({
			where,
			reads: readsOf(reference, asked, sample, serial),
		});
	}
	return { reads, seen };
}

describe("SessionEntryIndex against the Map index it replaced", () => {
	it("builds branch facts with one ID lookup per entry and stops at the first cycle", () => {
		const entries: SessionEntry[] = Array.from({ length: 128 }, (_, position) => ({
			type: "message",
			id: `entry-${position}`,
			parentId: position === 0 ? "entry-127" : `entry-${position - 1}`,
			timestamp: new Date(STARTED).toISOString(),
			message: { role: "user", content: "prompt", timestamp: STARTED },
		}));
		const index = new SessionEntryIndex();
		index.rebuild(entries);
		const hash = spyOn(Bun.hash, "xxHash32");
		try {
			expect(index.branchView()).toEqual(entries);
			// One hash per distinct ID, plus the repeated ID that ends the walk.
			expect(hash.mock.calls.length).toBeLessThanOrEqual(entries.length + 1);
		} finally {
			hash.mockRestore();
		}
		const { positions } = index.branchFacts();
		expect(positions.get("entry-0")).toBe(0);
		expect(positions.get("entry-127")).toBe(127);
		expect(positions.get("absent")).toBeUndefined();
	});

	it("answers every read as the Map index does over generated journals", () => {
		const totals = {
			reads: 0,
			forks: 0,
			waiting: 0,
			repeats: 0,
			odd: 0,
			cycles: 0,
			missing: 0,
			copies: 0,
			clears: 0,
			rebuilds: 0,
		};
		for (let seed = 1; seed <= 40; seed++) {
			const { reads, seen } = replay(seed, 150);
			totals.reads += reads;
			for (const key of Object.keys(seen) as (keyof typeof seen)[]) totals[key] += seen[key];
		}
		// The journals reach every shape the contract names, many times over.
		for (const [shape, count] of Object.entries(totals))
			expect({ shape, count: count > 20 }).toEqual({ shape, count: true });
	}, 120_000);

	it("tells a planted change of child order from the Map index's answers (control)", () => {
		// An index whose children come newest first: the comparison must see it.
		class NewestFirst extends SessionEntryIndex {
			override childrenOf(parentId: string): SessionEntry[] {
				return super.childrenOf(parentId).reverse();
			}
		}
		let caught = 0;
		for (let seed = 1; seed <= 10; seed++) {
			try {
				replay(seed, 150, () => new NewestFirst());
			} catch (error) {
				// Only a difference the comparison found counts, not an error of the run.
				if (String(error).includes("toEqual")) caught++;
				else throw error;
			}
		}
		expect(caught).toBeGreaterThan(5);
	}, 60_000);
});
