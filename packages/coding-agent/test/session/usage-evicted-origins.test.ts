/**
 * `core.usage` evicts the origins of each bucket two before the newest into a Bloom filter at the step that fills a
 * bucket, and counts a copy whose origin the filter may hold as a copy of an origin already counted, in every fold: a
 * record built on the previous record stores what a record built from every entry stores, none is refused, and the
 * totals equal the entry index's but for a copy of a never-counted origin the filter holds by a false hit.
 */
import { describe, expect, it } from "bun:test";
import type { CompactionEntry, SessionEntry, UsageStatistics } from "@oh-my-pi/pi-coding-agent/session/session-entries";
import { SessionEntryIndex, SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import { decodeReducerState, encodeReducerState } from "@oh-my-pi/pi-coding-agent/session/session-reducers";
import { FileSessionStorage } from "@oh-my-pi/pi-coding-agent/session/session-storage";
import {
	addEntryUsage,
	emptyUsageStatistics,
	entryUsage,
	USAGE_EVICTED_BITS,
	USAGE_EVICTED_HASHES,
	USAGE_EVICTED_STORED_MAX_BYTES,
	USAGE_ORIGIN_BUCKET,
	usageReducer,
} from "@oh-my-pi/pi-coding-agent/session/session-usage";
import { TempDir } from "@oh-my-pi/pi-utils";
import { builtAnew, foldThroughRecords, seeded, watchRefusals } from "./reducer-chain";
import { readFromRecord } from "./reducer-readers";
import { assistant, deterministic, usage, user } from "./resume-tail-fixture";

/** A side call's usage row of `cost` by id: what the reducer counts of it, on no branch. */
function row(id: string, cost: number): SessionEntry {
	return {
		type: "model_usage",
		id,
		parentId: null,
		timestamp: "2026-11-01T00:00:00.000Z",
		purpose: "side",
		api: "anthropic-messages",
		provider: "anthropic",
		model: "m",
		usage: usage(1, cost),
		stopReason: "stop",
	};
}

/** A copy of `origin`'s row, as `appendEntryCopies` writes one: a fresh id naming the original. */
const copyOf = (id: string, origin: string, cost: number): SessionEntry => ({ ...row(id, cost), copyOf: origin });

/** The bits the filter sets for `origin`: its SHA-256's first {@link USAGE_EVICTED_HASHES} 16-bit words. */
function filterBits(origin: string): number[] {
	const digest = new Uint8Array(new Bun.CryptoHasher("sha256").update(origin).digest());
	return Array.from(
		{ length: USAGE_EVICTED_HASHES },
		(_, index) => (digest[index * 2]! << 8) | digest[index * 2 + 1]!,
	);
}

const holds = (filter: Uint8Array, origin: string) =>
	filterBits(origin).every(bit => (filter[bit >> 3]! & (1 << (bit & 7))) !== 0);

/** Distinct origins of 8 hex digits from seed `seed`, none in `taken`. */
function ids(seed: number, count: number, taken = new Set<string>()): string[] {
	const random = seeded(seed);
	const minted: string[] = [];
	while (minted.length < count) {
		const id = Math.floor(random() * 2 ** 32)
			.toString(16)
			.padStart(8, "0");
		if (taken.has(id)) continue;
		taken.add(id);
		minted.push(id);
	}
	return minted;
}

/** The totals `entries` give as the entry index sums them: the first entry of each origin. */
function indexTotals(entries: readonly SessionEntry[]): UsageStatistics {
	const index = new SessionEntryIndex();
	for (const entry of entries) index.insert(entry);
	return index.usageSnapshot();
}

describe("usage folded on from records across bucket drops", () => {
	it("stores what a build from every entry stores, and counts copies of evicted origins once", () => {
		const taken = new Set<string>();
		const origins = ids(1, 9000, taken);
		const fresh = ids(2, 400, taken);
		const cost = (n: number) => ((n % 8) + 1) / 8;
		const entries: SessionEntry[] = [];
		let next = 0;
		const freshId = () => fresh[next++]!;
		const neverCounted = ids(3, 40, taken);
		origins.forEach((origin, n) => {
			entries.push(row(origin, cost(n)));
			if (n < 3000 || n % 150 !== 0) return;
			// A copy of an origin the newest two buckets dropped, of one they hold, of a copy, and of a fork's original.
			entries.push(copyOf(freshId(), origins[n - 2500]!, cost(n)));
			entries.push(copyOf(freshId(), origins[n - 10]!, cost(n)));
			entries.push(copyOf(freshId(), origins[n - 2500]!, cost(n)));
			entries.push(copyOf(freshId(), neverCounted[(n / 150) % neverCounted.length]!, 0.5));
		});
		// Every never-counted origin is counted once, at its first copy: none of them is a false hit of the filter at
		// that copy, so the totals are the entry index's.
		const counted: Record<string, true> = {};
		const base = emptyUsageStatistics();
		const cuts = entries.map((_, index) => index).filter(index => index > 0 && index % 613 === 0);
		foldThroughRecords(usageReducer, entries, cuts, (state, folded) => {
			addEntryUsage(base, entries[folded - 1]!, counted);
			expect(usageReducer.read(state, 0, undefined).totals).toEqual(base);
		});
		expect(base).toEqual(indexTotals(entries));
	}, 60_000);

	it("leaves out a copy whose never-counted origin the filter holds by a false hit, in every fold alike", () => {
		const taken = new Set<string>();
		const origins = ids(4, 9000, taken);
		const entries = origins.map(origin => row(origin, 0.25));
		// The filter after 9,000 origins holds the first 7 buckets: find an origin it holds that no row counted.
		const evicted = new Uint8Array(USAGE_EVICTED_BITS / 8);
		for (const origin of origins.slice(0, 7 * USAGE_ORIGIN_BUCKET)) {
			for (const bit of filterBits(origin)) evicted[bit >> 3]! |= 1 << (bit & 7);
		}
		const candidates = ids(5, 20_000, taken);
		const falseHit = candidates.find(origin => holds(evicted, origin))!;
		const miss = candidates.find(origin => !holds(evicted, origin))!;
		expect(falseHit).toBeDefined();
		entries.push(copyOf("c0ffee01", falseHit, 0.5), copyOf("c0ffee02", miss, 0.125));
		for (const origin of ids(6, 300, taken)) entries.push(row(origin, 0.25));
		const cuts = [3000, 6000, 9000, 9001, 9150];
		const { stored } = foldThroughRecords(usageReducer, entries, cuts);
		// The stored filter is the one its documentation gives, of the first 7 buckets.
		expect(Buffer.from(stored[2]!.evicted!, "base64")).toEqual(Buffer.from(evicted));
		const state = usageReducer.init();
		for (const entry of entries) usageReducer.step(state, entry, { onPath: false });
		const whole = indexTotals(entries);
		expect(usageReducer.read(state, 0, undefined).totals).toEqual({
			...whole,
			input: whole.input - 1,
			output: whole.output - 2,
			cacheRead: whole.cacheRead - 1,
			totalTokens: whole.totalTokens - 4,
			cost: whole.cost - 0.5,
		});
	}, 60_000);

	it("reads fresh origins as evicted at the rate of its filter, holding every evicted origin, in its stated bytes", () => {
		const rates: Record<string, { measured: number; expected: number; stored: number }> = {};
		for (const buckets of [1, 2, 8, 9, 20, 48]) {
			// The step that fills bucket `n + 1` evicts bucket `n - 1`: `buckets + 1` full buckets evict `buckets`.
			const taken = new Set<string>();
			const origins = ids(10 + buckets, (buckets + 1) * USAGE_ORIGIN_BUCKET, taken);
			const state = usageReducer.init();
			for (const origin of origins) usageReducer.step(state, row(origin, 0.25), { onPath: false });
			const bounded = usageReducer.bound!(state, 0);
			const filter = Buffer.from(bounded.evicted!, "base64");
			expect(filter.byteLength).toBe(USAGE_EVICTED_BITS / 8);
			const stored =
				encodeReducerState(bounded).length - encodeReducerState({ ...bounded, evicted: undefined }).length;
			expect(stored).toBeLessThanOrEqual(USAGE_EVICTED_STORED_MAX_BYTES);
			const evicted = buckets * USAGE_ORIGIN_BUCKET;
			expect(origins.slice(0, evicted).every(origin => holds(filter, origin))).toBe(true);
			const probes = 100_000;
			let hits = 0;
			for (const origin of ids(100 + buckets, probes, taken)) if (holds(filter, origin)) hits++;
			const expected =
				(1 - Math.exp((-USAGE_EVICTED_HASHES * evicted) / USAGE_EVICTED_BITS)) ** USAGE_EVICTED_HASHES;
			rates[evicted] = { measured: hits / probes, expected, stored };
			if (expected * probes >= 30) {
				expect(hits).toBeLessThanOrEqual(3 * expected * probes);
				expect(hits).toBeGreaterThanOrEqual((expected * probes) / 3);
			} else expect(hits).toBeLessThanOrEqual(30);
		}
		console.log(`USAGE_EVICTED_FALSE_HITS ${JSON.stringify(rates)}`);
	}, 60_000);
});

describe("usage records a session builds, each on the previous one", () => {
	it("store what a record built from every entry stores, through 4 bucket drops, with no record refused", () => {
		const undo = deterministic();
		const watch = watchRefusals();
		try {
			// Replies of another session: a copy of one names an origin this session never counted.
			const other = SessionManager.inMemory();
			other.appendModelChange("anthropic/claude-sonnet-4-5");
			const foreign = Array.from({ length: 16 }, (_, n) => {
				other.appendMessage(user(`foreign request ${n}`));
				return other.getEntry(other.appendMessage(assistant(`foreign reply ${n}`, "anthropic")))!;
			});
			const s = SessionManager.inMemory();
			s.appendModelChange("anthropic/claude-sonnet-4-5");
			const replies: string[] = [];
			const copied: string[] = [];
			for (let stage = 0; stage < 16; stage++) {
				for (let n = 0; n < 350; n++) {
					s.appendMessage(user(`request ${stage}/${n}`));
					replies.push(s.appendMessage(assistant(`reply ${stage}/${n}`, "anthropic")));
				}
				// Copies of an origin two buckets or more back, of one the newest two hold, of another session's reply,
				// and of an earlier copy.
				const evicted = replies[Math.max(0, replies.length - 2600)]!;
				const kept = replies[replies.length - 20]!;
				const copies = [s.getEntry(evicted)!, s.getEntry(kept)!, foreign[stage]!];
				if (copied.length > 0) copies.push(s.getEntry(copied[(stage * 7) % copied.length]!)!);
				s.appendEntryCopies(copies);
				copied.push(
					...s
						.getBranch()
						.slice(-copies.length)
						.map(entry => entry.id),
				);
				const compaction = s.getEntry(
					s.appendCompaction(`summary ${stage}`, undefined, s.appendMessage(user(`kept ${stage}`)), 10),
				) as CompactionEntry;
				expect(compaction.resume, `stage ${stage}`).toBeDefined();
				expect(compaction.resume!.reducers.states[usageReducer.id], `stage ${stage}`).toBe(
					builtAnew(s, compaction).reducers.states[usageReducer.id],
				);
				const totals = indexTotals(s.getEntries());
				expect(readFromRecord(s, compaction.id, usageReducer, undefined).totals, `stage ${stage}`).toEqual(totals);
			}
			// 5,600 replies and the first copy of each of 16 foreign replies: buckets 0 to 3 evicted.
			const last = s.getEntries().findLast(entry => entry.type === "compaction") as CompactionEntry;
			const stored = decodeReducerState(last.resume!.reducers, usageReducer.id) as {
				counted: number;
				evicted?: string;
			};
			expect(stored.counted).toBe(16 * 350 + 16);
			expect(stored.evicted).toBeDefined();
			expect(watch.refused).toEqual([]);
		} finally {
			watch.restore();
			undo();
		}
	}, 120_000);
});

describe("usage totals of generated forks", () => {
	it("equal the entry index's at every record, with copies of origins before and after the bucket drop", async () => {
		const undo = deterministic();
		const watch = watchRefusals();
		using dir = TempDir.createSync("@omp-usage-evicted-forks-");
		const s = SessionManager.create(dir.path(), dir.path(), new FileSessionStorage(), { suppressBreadcrumb: true });
		try {
			s.appendModelChange("anthropic/claude-sonnet-4-5");
			const replies: string[] = [];
			const turn = (n: number) => {
				const request = s.appendMessage(user(`request ${n}`));
				replies.push(s.appendMessage(assistant(`reply ${n}`, "anthropic")));
				return request;
			};
			/** A recovery that drops the reply after `request` and copies it onto a new branch from the request. */
			const dropAndCopy = (request: string) => {
				const dropped = replies.at(-1)!;
				s.branch(request);
				s.appendEntryCopies([s.getEntry(dropped)!]);
			};
			const compactAndCheck = (label: string) => {
				const kept = s.appendMessage(user(`kept ${label}`));
				const compaction = s.getEntry(s.appendCompaction(label, undefined, kept, 10)) as CompactionEntry;
				expect(compaction.resume, label).toBeDefined();
				expect(compaction.resume!.reducers.states[usageReducer.id], label).toBe(
					builtAnew(s, compaction).reducers.states[usageReducer.id],
				);
				const totals = indexTotals(s.getEntries());
				expect(readFromRecord(s, compaction.id, usageReducer, undefined).totals, label).toEqual(totals);
				expect(s.getUsageStatistics(), label).toEqual(totals);
			};
			for (let n = 0; n < 1100; n++) turn(n);
			dropAndCopy(turn(1100));
			compactAndCheck("before the drop");
			for (let n = 1101; n < 2300; n++) turn(n);
			compactAndCheck("after the drop");
			// An embedder's copies of replies from the dropped bucket and from the newest two.
			s.appendEntryCopies([s.getEntry(replies[5]!)!, s.getEntry(replies[700]!)!, s.getEntry(replies[2200]!)!]);
			dropAndCopy(turn(2300));
			compactAndCheck("after copies of dropped origins");
			for (let n = 2301; n < 2600; n++) turn(n);
			compactAndCheck("later");
			// The branch goes to a session of its own: the two dropped replies' copies are there, their originals are not.
			await s.flush();
			s.createBranchedSession(s.getLeafId()!);
			const copies = s.getBranch().filter(entry => entry.copyOf !== undefined && entryUsage(entry));
			expect(copies.filter(copy => s.getEntry(copy.copyOf!) === undefined)).toHaveLength(2);
			compactAndCheck("fork");
			s.appendEntryCopies(copies);
			s.appendEntryCopies([s.getEntry(replies[10]!)!, s.getEntry(replies[2550]!)!]);
			for (let n = 2600; n < 2700; n++) turn(n);
			compactAndCheck("fork after its copies");
			expect(watch.refused).toEqual([]);
		} finally {
			await s.close();
			watch.restore();
			undo();
		}
	}, 120_000);
});
