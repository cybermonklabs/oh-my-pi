/**
 * Contract: the positions by id a session keeps for its active branch (`BranchFacts.positions`), which the cold policy,
 * the cut search, the user-turn marks, the recheck of the branch facts, the re-cool, the prune commit and the transcript
 * redraw read, answer every lookup as a Map from each id on the branch to its index there answers: over appends at the
 * leaf, forks, compactions, `/clear` boundaries, moves of the leaf, an id that entries on two branches share, ids whose
 * 32-bit hash is the same, and ids that are not strings, which a journal's unchecked fields can hold (a rollover
 * compaction without `firstKeptEntryId` among them). A lookup of one of two ids of one hash never answers with the
 * other's position, as a table that trusted the hash would. For a branch of 150,000 entries they hold fewer bytes than
 * a Map of them, in storage a collection does not scan.
 */
import { afterAll, beforeAll, describe, expect, it } from "bun:test";
import { heapStats } from "bun:jsc";
import * as path from "node:path";
import type { AssistantMessage, ToolResultMessage, UserMessage } from "@oh-my-pi/pi-ai";
import { resetSettingsForTest, Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { UiHelpers } from "@oh-my-pi/pi-coding-agent/modes/utils/ui-helpers";
import {
	type BranchFacts,
	belongsColdUnder,
	coldRules,
	compactionRolloverRequest,
	readCompactions,
} from "@oh-my-pi/pi-coding-agent/session/cold-entry-policy";
import { CONTEXT_NOTES_ENTRY_TYPE } from "@oh-my-pi/pi-coding-agent/session/context-notes";
import { TOOL_EXECUTION_START_CUSTOM_TYPE } from "@oh-my-pi/pi-coding-agent/session/exit-diagnostics";
import type { SessionContext } from "@oh-my-pi/pi-coding-agent/session/session-context";
import {
	type CompactionEntry,
	CURRENT_SESSION_VERSION,
	type SessionEntry,
	type SessionHeader,
} from "@oh-my-pi/pi-coding-agent/session/session-entries";
import { SessionEntryIndex, SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import { FileSessionStorage } from "@oh-my-pi/pi-coding-agent/session/session-storage";
import { TempDir } from "@oh-my-pi/pi-utils";
import { ZERO_USAGE } from "../helpers/agent-session-9";
import { collectGarbage } from "../helpers/heap-snapshot";
import { createInteractiveModeContext } from "../helpers/interactive-mode-context";

const AT = "2026-12-01T08:00:00.000Z";
/** The custom type of an entry that no branch fact records. */
const STEP = "test.branch-positions.step";
/** Ids the colliding pairs are found among: about 32 pairs of one 32-bit hash are expected among 2^19 ids. */
const CANDIDATES = 1 << 19;
/** Entries of the branch whose positions are counted. */
const LONG = 150_000;
const STARTED = Date.parse("2026-12-01T07:57:31.070Z");
/** Lookups of ids no entry has, among them ids that are not strings, which a journal's unchecked fields can hold. */
const ODD_LOOKUPS = ["", "absent", "10000", undefined, null, Number.NaN, 0, false, { odd: -1 }] as unknown as string[];

/** What the positions, and the Map they answer as, are asked. */
interface Lookup {
	get(id: string): number | undefined;
}

/**
 * Candidate `n` as 16 hex digits: two products of `n` with odd constants, each taken mod 2^32. xxHash32 mixes 8-byte
 * ids that count up in hex in lanes that leave them almost no shared hash; these ids share one about as often as a
 * uniform hash would. The first product is one-to-one mod 2^32, so distinct candidates give distinct ids, and each
 * product stays below 2^53, so `>>> 0` keeps its low 32 bits exactly.
 */
function hexId(n: number): string {
	const high = ((n * 0x9e3779b1) >>> 0).toString(16).padStart(8, "0");
	const low = ((n * 0x85ebca77 + 0x165667b1) >>> 0).toString(16).padStart(8, "0");
	return high + low;
}

let pairsFound: readonly (readonly [string, string])[] | undefined;

/**
 * Pairs of ids whose 32-bit xxHash32, the hash the positions keep in each slot, is the same: each id in one pair only,
 * the one of the smaller candidate number first. Found by sorting the hashes of {@link CANDIDATES} ids.
 */
function collidingPairs(): readonly (readonly [string, string])[] {
	if (pairsFound) return pairsFound;
	// Each candidate as its hash and its number in one exact double, so the sort puts ids of one hash side by side.
	const keyed = new Float64Array(CANDIDATES);
	for (let n = 0; n < CANDIDATES; n++) keyed[n] = Bun.hash.xxHash32(hexId(n)) * CANDIDATES + n;
	keyed.sort();
	const pairs: (readonly [string, string])[] = [];
	for (let at = 1; at < CANDIDATES; at++) {
		if (Math.floor(keyed[at]! / CANDIDATES) !== Math.floor(keyed[at - 1]! / CANDIDATES)) continue;
		pairs.push([hexId(keyed[at - 1]! % CANDIDATES), hexId(keyed[at]! % CANDIDATES)]);
		// A third id of the same hash would make a second pair that shares this pair's second id.
		at++;
	}
	if (pairs.length < 12) throw new Error(`Found ${pairs.length} pairs of ids of one hash, not 12`);
	expect(pairs.filter(([first, second]) => Bun.hash.xxHash32(first) !== Bun.hash.xxHash32(second))).toEqual([]);
	pairsFound = pairs;
	return pairs;
}

/**
 * The positions table without its check of the entry at a slot's position: the first slot that holds the asked id's
 * hash answers. The control: the ids of one hash the tests below ask make such a table answer otherwise than a Map. It
 * holds string ids only.
 */
class HashOnlyPositions implements Lookup {
	readonly #slots: Uint32Array;

	constructor(branch: readonly SessionEntry[]) {
		let capacity = 16;
		while (branch.length * 4 > capacity * 3) capacity *= 2;
		const slots = new Uint32Array(capacity * 2);
		const mask = capacity - 1;
		for (let position = 0; position < branch.length; position++) {
			const id = branch[position]!.id;
			if (typeof id !== "string") continue;
			const hash = Bun.hash.xxHash32(id);
			let at = hash & mask;
			while (slots[2 * at + 1] !== 0) at = (at + 1) & mask;
			slots[2 * at] = hash;
			slots[2 * at + 1] = position + 1;
		}
		this.#slots = slots;
	}

	get(id: string): number | undefined {
		const slots = this.#slots;
		const mask = slots.length / 2 - 1;
		const hash = Bun.hash.xxHash32(id);
		for (let at = hash & mask; slots[2 * at + 1] !== 0; at = (at + 1) & mask) {
			if (slots[2 * at] === hash) return slots[2 * at + 1]! - 1;
		}
		return undefined;
	}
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

type Kind = "step" | "user" | "reset" | "notes";

function entryOf(kind: Kind, id: string, parentId: string | null): SessionEntry {
	const fields = { id, parentId, timestamp: AT };
	switch (kind) {
		case "user": {
			const message: UserMessage = { role: "user", content: [{ type: "text", text: `prompt ${id}` }], timestamp: 0 };
			return { ...fields, type: "message", message };
		}
		case "reset":
			return { ...fields, type: "reset_boundary" };
		case "notes":
			return {
				...fields,
				type: "custom",
				customType: CONTEXT_NOTES_ENTRY_TYPE,
				data: { version: 1, text: `notes ${id}` },
			};
		case "step":
			return { ...fields, type: "custom", customType: STEP };
	}
}

const ids = (entries: Iterable<SessionEntry>): string[] => [...entries].map(entry => entry.id);

/** The positions the memo kept before as a Map: each id on `branch` to its index, the later index of an id winning. */
function mapOf(branch: readonly SessionEntry[]): Map<string, number> {
	const map = new Map<string, number>();
	for (let index = 0; index < branch.length; index++) map.set(branch[index]!.id, index);
	return map;
}

/**
 * The index of `entry` itself on `branch`, found through `positions`; undefined when the entry there is another of its
 * id or there is none. What `onBranch` in session-manager.ts, the re-cool and the recheck of the facts ask.
 */
function positionOn(positions: Lookup, branch: readonly SessionEntry[], entry: SessionEntry): number | undefined {
	const at = positions.get(entry.id);
	return at !== undefined && branch[at] === entry ? at : undefined;
}

function factsOf(facts: BranchFacts) {
	const { compactions, newestKept, newestReset, notes, requests } = facts;
	return {
		compactions: [...compactions],
		newestKept: { ...newestKept },
		newestReset,
		notes: [...notes],
		requests: [...requests],
	};
}

/**
 * Holds what `index` answers from its branch positions to what a Map of its branch answers: each lookup of `asked`,
 * whether each of `inserted` is the entry on the branch, the cut, the entries kept whole and the rollover requests the
 * cold policy finds, and whether each of `inserted` belongs in the store. Holds its branch and facts, and with
 * `withTreePosition` its tree position, to a fresh index's over `inserted`. Returns how many of `asked` a table that
 * trusts the hash answers otherwise than the Map.
 */
function expectMapAnswers(
	index: SessionEntryIndex,
	inserted: readonly SessionEntry[],
	asked: readonly string[],
	where: string,
	withTreePosition: boolean,
): number {
	const branch = index.branchView(false);
	const facts = index.branchFacts();
	const map = mapOf(branch);
	const fresh = new SessionEntryIndex();
	fresh.rebuild(inserted);
	fresh.setLeaf(index.leafId());
	// What the cold policy's readers answer with the facts, and by a scan of the branch with the Map's positions.
	const sides: { facts: BranchFacts | undefined; positions: Lookup }[] = [
		{ facts, positions: facts.positions },
		{ facts: undefined, positions: map },
	];
	const [byFacts, byScan] = sides.map(({ facts: withFacts, positions }) => {
		const rules = coldRules(branch, undefined, withFacts);
		return {
			cut: rules.cut,
			firstReadCompaction: rules.firstReadCompaction,
			kept: [...rules.kept].map(entry => branch.indexOf(entry)).sort((a, b) => a - b),
			rollovers: readCompactions(branch, undefined, withFacts).distinct.map(at =>
				at ? compactionRolloverRequest(branch, at.entry as CompactionEntry, at.index, withFacts) : -1,
			),
			stored: inserted.map(entry => belongsColdUnder(rules, entry, positionOn(positions, branch, entry))),
		};
	});
	expect({
		where,
		lookups: asked.flatMap(id => (facts.positions.get(id) === map.get(id) ? [] : [[id, facts.positions.get(id)]])),
		onBranch: inserted.flatMap((entry, n) =>
			positionOn(facts.positions, branch, entry) === positionOn(map, branch, entry) ? [] : [n],
		),
		branch: ids(branch),
		facts: factsOf(facts),
		tree: withTreePosition ? index.treePosition() : null,
		readers: byFacts,
	}).toEqual({
		where,
		lookups: [],
		onBranch: [],
		branch: ids(fresh.branchView(false)),
		facts: factsOf(fresh.branchFacts()),
		tree: withTreePosition ? fresh.treePosition() : null,
		readers: byScan,
	});
	const trusting = new HashOnlyPositions(branch);
	return asked.filter(id => typeof id === "string" && trusting.get(id) !== map.get(id)).length;
}

/** The cells the heap holds and its bytes, typed-array storage among them, once full collections have settled it. */
async function settledHeap(): Promise<{ cells: number; bytes: number }> {
	await collectGarbage();
	const { objectCount, heapSize } = heapStats();
	return { cells: objectCount, bytes: heapSize };
}

const CALL: AssistantMessage = {
	role: "assistant",
	content: [{ type: "toolCall", id: "call-1", name: "bash", arguments: { command: "make" } }],
	api: "anthropic-messages",
	provider: "anthropic",
	model: "claude-sonnet",
	usage: ZERO_USAGE,
	stopReason: "toolUse",
	timestamp: STARTED - 4_000,
};

const RESULT: ToolResultMessage = {
	role: "toolResult",
	toolCallId: "call-1",
	toolName: "bash",
	content: [{ type: "text", text: "ok" }],
	isError: false,
	timestamp: STARTED + 1_500,
};

const REPLY: AssistantMessage = { ...CALL, content: [{ type: "text", text: "done" }], stopReason: "stop" };

describe("the active branch's positions by id", () => {
	// A position for another entry of the id's hash, or for an entry the branch no longer holds, would move the cut,
	// keep the wrong entries whole, store an entry the context reads, or blank the wrong live tool result.
	it("answer every lookup, onBranch question and reader of theirs as a Map of the branch does, over generated changes", () => {
		const pairIds = collidingPairs().slice(0, 12).flat();
		let trustingMisses = 0;
		for (let seed = 1; seed <= 24; seed++) {
			const rand = random(seed);
			const pick = <T>(list: readonly T[]): T => list[Math.floor(rand() * list.length)]!;
			// The ids of one hash come in an order the seed shuffles: both of a pair on one branch, on two, or one alone.
			const pool = [...pairIds];
			for (let at = pool.length - 1; at > 0; at--) {
				const other = Math.floor(rand() * (at + 1));
				[pool[at], pool[other]] = [pool[other]!, pool[at]!];
			}
			let minted = 0;
			const nextId = (): string => (pool.length > 0 && rand() < 0.4 ? pool.pop()! : `f-${minted++}`);
			// An id that is not a string, as a journal's unchecked field can hold.
			const oddId = (): string => (rand() < 0.5 ? 10_000 + minted++ : { odd: minted++ }) as unknown as string;
			// An id that two entries share is a corrupt journal's; its user-turn marks are not held to a fresh index's.
			const repeats = seed % 3 === 0;
			const index = new SessionEntryIndex();
			const inserted: SessionEntry[] = [];
			const insert = (entry: SessionEntry): void => {
				index.insert(entry);
				inserted.push(entry);
			};
			insert(entryOf("user", nextId(), null));
			for (let step = 0; step < 120; step++) {
				const branch = index.branchView(false);
				const leaf = index.leafId();
				const onPath = pick(branch);
				const anywhere = pick(inserted);
				const roll = rand();
				if (roll < 0.3) {
					const kind = rand() < 0.4 ? "user" : "step";
					insert(entryOf(kind, kind === "step" && rand() < 0.15 ? oddId() : nextId(), leaf));
				} else if (roll < 0.38) {
					// A compaction keeping from an entry on the branch, from an id of one hash with another, from an entry
					// off the branch or from none, or naming none: no `firstKeptEntryId`, or a null one, which a journal's
					// load leaves unchecked. Replayed, it keeps from the entry after its id; a rollover's context takes a
					// request from before the kept entries.
					const keptId = pick([onPath.id, onPath.id, pick(pairIds), anywhere.id, "absent", undefined, null]);
					const kept =
						keptId === undefined
							? {}
							: rand() < 0.3
								? { firstKeptEntryId: "", providerReplayThroughEntryId: keptId }
								: { firstKeptEntryId: keptId };
					const compaction = {
						id: nextId(),
						parentId: leaf,
						timestamp: AT,
						type: "compaction",
						summary: "summary",
						tokensBefore: 1_000,
						...kept,
						...(rand() < 0.5 ? { details: { kind: "experimental-context-rollover" } } : {}),
					};
					insert(compaction as unknown as SessionEntry);
				} else if (roll < 0.42) insert(entryOf("reset", nextId(), leaf));
				else if (roll < 0.46) insert(entryOf("notes", nextId(), leaf));
				else if (roll < 0.56) insert(entryOf(rand() < 0.5 ? "user" : "step", nextId(), anywhere.id));
				else if (roll < 0.64) index.setLeaf(anywhere.id);
				// A user turn off the branch that leaves the leaf where it was: the user-turn marks ask onBranch.
				else if (roll < 0.74) insert({ ...entryOf("user", nextId(), anywhere.id), activeLeafId: leaf });
				else if (roll < 0.8 && repeats) insert(entryOf("step", anywhere.id, leaf));
				else if (roll < 0.88) {
					// An in-place change the session announces: the recheck finds the entry on the branch by its position.
					const target = pick(inserted);
					if (target.type === "reset_boundary") Object.assign(target, { type: "custom", customType: STEP });
					else if (target.type === "custom" && target.customType === STEP) {
						Object.assign(target, { type: "reset_boundary" });
					}
					index.recheckBranchFacts([target]);
				} else insert(entryOf("user", nextId(), leaf));
				const asked = [...new Set([...pairIds, ...ids(inserted), ...ODD_LOOKUPS])];
				trustingMisses += expectMapAnswers(index, inserted, asked, `seed ${seed}, step ${step}`, !repeats);
			}
		}
		// Control: a table that trusts the hash answers some of those lookups with another entry's position.
		expect(trustingMisses).toBeGreaterThan(0);
	}, 120_000);

	it("answer each of two ids of one hash with its own entry's position, where a table that trusts the hash does not", () => {
		const pairs = collidingPairs().slice(0, 9);
		const asked = pairs.flat();
		const index = new SessionEntryIndex();
		const inserted: SessionEntry[] = [];
		const append = (id: string): void => {
			const entry = entryOf("step", id, index.leafId());
			index.insert(entry);
			inserted.push(entry);
		};
		const expectAnswers = (facts: BranchFacts, branch: readonly SessionEntry[]): string[] => {
			const map = mapOf(branch);
			expect(asked.map(id => facts.positions.get(id))).toEqual(asked.map(id => map.get(id)));
			expect(inserted.map(entry => positionOn(facts.positions, branch, entry))).toEqual(
				inserted.map(entry => positionOn(map, branch, entry)),
			);
			const trusting = new HashOnlyPositions(branch);
			return asked.filter(id => trusting.get(id) !== map.get(id));
		};

		append("f-root");
		const atRoot = index.branchFacts();
		// The first id of each pair, then the second of three pairs, on the branch; each append at the leaf extends the
		// facts in place.
		for (const [first] of pairs) append(first);
		for (const [, second] of pairs.slice(0, 3)) append(second);
		const main = index.leafId();
		expect(index.branchFacts()).toBe(atRoot);
		// Control: the first of every pair lies earlier on the branch, so a table that trusts the hash answers each second
		// id with its first id's position.
		const seconds = pairs.map(([, second]) => second);
		expect(expectAnswers(atRoot, index.branchView(false))).toEqual(seconds);

		// The second of three more pairs on a branch from the root, where the first ids are not.
		index.setLeaf("f-root");
		for (const [, second] of pairs.slice(3, 6)) append(second);
		expect(expectAnswers(index.branchFacts(), index.branchView(false))).toEqual(
			pairs.slice(3, 6).map(([first]) => first),
		);

		// Back on the first branch, its facts built afresh; the second of the last three pairs is nowhere.
		index.setLeaf(main);
		expect(ids(index.branchView(false))).toEqual(ids(inserted.slice(0, 13)));
		expect(expectAnswers(index.branchFacts(), index.branchView(false))).toEqual(seconds);
	});

	// A journal's load checks no id field: an entry can come under a number or another value that is not a string.
	it("answer ids that are not strings, and missing or null ones, as the Map of the branch does", () => {
		const shared = { odd: "an object id" };
		// A string id and a number id that print alike, an object id and a number, each appended at the leaf.
		const onBranch = ["f-root", "7", 7, shared, 8] as unknown as string[];
		const index = new SessionEntryIndex();
		index.insert(entryOf("step", onBranch[0]!, null));
		const extended = index.branchFacts();
		for (const id of onBranch.slice(1)) index.insert(entryOf("step", id, index.leafId()));
		expect(index.branchFacts()).toBe(extended);
		index.refreshBranchFacts();
		const rebuilt = index.branchFacts();
		const others = ["8", { odd: "an object id" }, "[object Object]", undefined, null, Number.NaN, 0, false];
		const asked = [...onBranch, ...(others as unknown as string[])];
		const map = mapOf(index.branchView(false));
		expect(asked.map(id => map.get(id))).toEqual([0, 1, 2, 3, 4, ...others.map(() => undefined)]);
		expect(asked.map(id => extended.positions.get(id))).toEqual(asked.map(id => map.get(id)));
		expect(asked.map(id => rebuilt.positions.get(id))).toEqual(asked.map(id => map.get(id)));
	});
});

describe("a transcript redraw from an entry", () => {
	beforeAll(async () => {
		resetSettingsForTest();
		await Settings.init({ inMemory: true });
	});
	afterAll(() => {
		resetSettingsForTest();
	});

	// The redraw dates a call from its newest start marker on the branch from the entry it draws from on. The position
	// of another entry of that entry's hash would date the call from a marker before it.
	it("dates a call only from a start marker after the entry it draws from, when an earlier entry's id shares its hash", async () => {
		const [early, late] = collidingPairs()[0]!;
		using dir = TempDir.createSync("@omp-branch-positions-");
		const file = path.join(dir.path(), "sessions", "2026-12-01T08-00-00-000Z_branch-positions.jsonl");
		const iso = (seconds: number) => new Date(STARTED + seconds * 1_000).toISOString();
		const header: SessionHeader = {
			type: "session",
			version: CURRENT_SESSION_VERSION,
			id: "branch-positions",
			timestamp: iso(-10),
			cwd: dir.path(),
		};
		// The call's start marker, a prompt, the prompt the transcript is drawn from, the call and its result.
		const lines = [
			header,
			{
				type: "custom",
				id: early,
				parentId: null,
				timestamp: iso(0),
				customType: TOOL_EXECUTION_START_CUSTOM_TYPE,
				data: { toolCallId: "call-1", toolName: "bash", startedAt: new Date(STARTED).toISOString() },
			},
			{
				type: "message",
				id: "a0000002",
				parentId: early,
				timestamp: iso(1),
				message: { role: "user", content: [{ type: "text", text: "run it" }], timestamp: STARTED - 5_000 },
			},
			{
				type: "message",
				id: late,
				parentId: "a0000002",
				timestamp: iso(2),
				message: { role: "user", content: [{ type: "text", text: "run it again" }], timestamp: STARTED - 4_500 },
			},
			{ type: "message", id: "a0000004", parentId: late, timestamp: iso(3), message: CALL },
			{ type: "message", id: "a0000005", parentId: "a0000004", timestamp: iso(4), message: RESULT },
		];
		await Bun.write(file, lines.map(line => `${JSON.stringify(line)}\n`).join(""));
		const manager = await SessionManager.open(file, undefined, new FileSessionStorage(), {
			suppressBreadcrumb: true,
		});
		try {
			expect(ids(manager.getBranch())).toEqual([early, "a0000002", late, "a0000004", "a0000005"]);
			const elapsedFrom = (from: string): unknown[] => {
				const ctx = createInteractiveModeContext({ sessionManager: manager });
				new UiHelpers(ctx).renderSessionContext({ messages: [CALL, RESULT] } as SessionContext, {
					transcriptFromEntryId: from,
				});
				const elapsed: unknown[] = [];
				for (const block of ctx.shell.transcript.blocks()) {
					const entry = ctx.transcriptEntry(block);
					if (entry?.kind === "tool") elapsed.push(entry.tool.call?.state().elapsedMs);
				}
				return elapsed;
			};
			expect(elapsedFrom(early)).toEqual([1_500]);
			expect(elapsedFrom(late)).toEqual([undefined]);
			// Control: with positions that trust the hash, the redraw from `late` starts at `early` and dates the call
			// from the marker there.
			const facts = manager.getLoadedBranchFacts();
			const trusting = new HashOnlyPositions(manager.getLoadedBranch());
			manager.getLoadedBranchFacts = () => ({ ...facts, positions: trusting });
			expect(elapsedFrom(late)).toEqual([1_500]);
		} finally {
			await manager.close();
		}
	});
});

describe("a journal whose rollover compaction names no kept entry", () => {
	// A journal's load checks no compaction field, and the cold policy the load runs looks the kept id of the newest
	// rollover compaction up in the positions: a lookup that threw would refuse to open the session.
	it.each([
		{ title: "no firstKeptEntryId", kept: {} },
		{ title: "a null firstKeptEntryId", kept: { firstKeptEntryId: null } },
	])("opens, and its cold policy answers as a scan of the branch does, with $title", async ({ kept }) => {
		using dir = TempDir.createSync("@omp-branch-positions-kept-");
		const file = path.join(dir.path(), "sessions", "2026-12-01T08-00-00-000Z_rollover-kept.jsonl");
		const iso = (seconds: number) => new Date(STARTED + seconds * 1_000).toISOString();
		const header: SessionHeader = {
			type: "session",
			version: CURRENT_SESSION_VERSION,
			id: "rollover-kept",
			timestamp: iso(-10),
			cwd: dir.path(),
		};
		const request = { role: "user", content: [{ type: "text", text: "run it" }], timestamp: STARTED };
		// A request, a reply, the compaction, a request and a reply: the cut lies at the compaction, before the newest
		// request.
		const lines = [
			header,
			{ type: "message", id: "a0000001", parentId: null, timestamp: iso(0), message: request },
			{ type: "message", id: "a0000002", parentId: "a0000001", timestamp: iso(1), message: REPLY },
			{
				type: "compaction",
				id: "a0000003",
				parentId: "a0000002",
				timestamp: iso(2),
				summary: "summary",
				tokensBefore: 1_000,
				details: { kind: "experimental-context-rollover" },
				...kept,
			},
			{ type: "message", id: "a0000004", parentId: "a0000003", timestamp: iso(3), message: request },
			{ type: "message", id: "a0000005", parentId: "a0000004", timestamp: iso(4), message: REPLY },
		];
		await Bun.write(file, lines.map(line => `${JSON.stringify(line)}\n`).join(""));
		const manager = await SessionManager.open(file, undefined, new FileSessionStorage(), {
			suppressBreadcrumb: true,
		});
		try {
			const branch = manager.getLoadedBranch();
			const facts = manager.getLoadedBranchFacts();
			const compaction = branch[2] as CompactionEntry;
			expect(ids(branch)).toEqual(["a0000001", "a0000002", "a0000003", "a0000004", "a0000005"]);
			expect(facts.positions.get(compaction.firstKeptEntryId)).toBeUndefined();
			const [looked, scanned] = [facts, undefined].map(withFacts => {
				const rules = coldRules(branch, undefined, withFacts);
				return {
					cut: rules.cut,
					kept: [...rules.kept].map(entry => branch.indexOf(entry)).sort((a, b) => a - b),
					rollover: compactionRolloverRequest(branch, compaction, 2, withFacts),
				};
			});
			expect(looked).toEqual(scanned);
			expect(ids(manager.getBranchFromCut())).toEqual(["a0000003", "a0000004", "a0000005"]);
		} finally {
			await manager.close();
		}
	});
});

describe("the positions of a long branch", () => {
	// The bytes the counted build adds tell the table from a Map of the positions. At 150,000 entries the table is 2^18
	// slots of 8 bytes, 14.0 bytes an entry; the Map's storage takes about 45.4 bytes an entry by the layout of the
	// JavaScriptCore Bun pins. 25 bytes lies about 1.8 times from each, so the few objects of the facts and the code the
	// build compiles cannot carry either side across it, and it stays above the table's 21.3 bytes an entry just past a
	// doubling, at any length.
	it("hold fewer than 25 bytes for each of 150,000 entries, where a Map of them holds about 45", async () => {
		// Flat strings, as a journal's parse makes them: a rope resolved during the counted build would count against it.
		const longIds: string[] = JSON.parse(JSON.stringify(Array.from({ length: LONG }, (_, n) => `s${n}`)));
		const index = new SessionEntryIndex();
		index.insert(entryOf("step", longIds[0]!, null));
		const extended = index.branchFacts();
		for (let n = 1; n < LONG; n++) index.insert(entryOf("step", longIds[n]!, longIds[n - 1]!));
		// Each append at the leaf extended the facts built at the first entry, the positions growing with them.
		expect(index.branchFacts()).toBe(extended);
		expect(longIds.every((id, n) => extended.positions.get(id) === n)).toBe(true);

		// The facts are built once before the counted build, so the code it runs is compiled before it is counted; the
		// test holds them, as it holds the extended ones, so the count is what the counted build adds.
		index.refreshBranchFacts();
		const warm = index.branchFacts();
		const before = await settledHeap();
		index.refreshBranchFacts();
		const after = await settledHeap();
		const rebuilt = index.branchFacts();
		expect(rebuilt).not.toBe(warm);
		expect(longIds.every((id, n) => rebuilt.positions.get(id) === n)).toBe(true);
		expect([warm.positions.get(longIds[0]!), extended.positions.get(longIds[LONG - 1]!)]).toEqual([0, LONG - 1]);
		// A guard, not the test that tells the table from the Map: the Map keeps its keys, values and links in one cell,
		// so it passes this too. A structure that made an object for each entry, which every full collection marks,
		// fails it.
		expect((after.cells - before.cells) / LONG).toBeLessThan(0.05);
		expect((after.bytes - before.bytes) / LONG).toBeLessThan(25);
	}, 120_000);
});
