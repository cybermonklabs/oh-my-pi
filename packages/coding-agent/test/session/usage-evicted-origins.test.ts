/**
 * `core.usage` counts each origin (`copyOf ?? id`) once, as the entry index does. A record keeps the origins of the
 * newest two buckets, so a state folded on from it cannot tell whether a copy of an origin it does not hold names one
 * counted before those buckets or one never counted: such a copy makes the state uncertain, `read` throws past the
 * bound and `exact` refuses it. A fold from every entry holds every origin it counted and answers exactly.
 */
import { describe, expect, it } from "bun:test";
import * as fs from "node:fs";
import type { CompactionEntry, SessionEntry, UsageStatistics } from "@oh-my-pi/pi-coding-agent/session/session-entries";
import { SessionHistoryNotLoadedError } from "@oh-my-pi/pi-coding-agent/session/session-history-error";
import { SessionEntryIndex, SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import { decodeEncodedJson, encodeReducerState } from "@oh-my-pi/pi-coding-agent/session/session-reducers";
import { FileSessionStorage } from "@oh-my-pi/pi-coding-agent/session/session-storage";
import {
	addEntryUsage,
	emptyUsageStatistics,
	entryUsage,
	USAGE_ORIGIN_BUCKET,
	type UsageReducerState,
	usageReducer,
} from "@oh-my-pi/pi-coding-agent/session/session-usage";
import { TempDir } from "@oh-my-pi/pi-utils";
import { builtAnew, foldThroughRecords, seeded, watchRefusals } from "./reducer-chain";
import { readFromRecord } from "./reducer-readers";
import { assistant, deterministic, openFullReference, usage, user } from "./resume-tail-fixture";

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

/**
 * Bloom filter bits of `origin` at 65,536 bits and 5 hashes, each one 16-bit word of its SHA-256. The fixtures draw a
 * never-counted origin that such a filter of the origins before the newest two buckets holds by a false hit: its first
 * copy must still be counted, so no rule that skips a copy by a filter of older origins can pass.
 */
function filterBits(origin: string): number[] {
	const digest = new Uint8Array(new Bun.CryptoHasher("sha256").update(origin).digest());
	return Array.from({ length: 5 }, (_, index) => (digest[index * 2]! << 8) | digest[index * 2 + 1]!);
}

function olderOriginsFilter(origins: readonly string[]): Uint8Array {
	const filter = new Uint8Array(65_536 / 8);
	for (const origin of origins) for (const bit of filterBits(origin)) filter[bit >> 3]! |= 1 << (bit & 7);
	return filter;
}

const filterHolds = (filter: Uint8Array, origin: string) =>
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

/** The state a record stores after `entries`, as a resume decodes it. */
function resumed(entries: readonly SessionEntry[]): UsageReducerState {
	const state = usageReducer.init();
	for (const entry of entries) usageReducer.step(state, entry, { onPath: false });
	const decoded = decodeEncodedJson(encodeReducerState(usageReducer.bound!(state, 0)));
	if (!usageReducer.validate(decoded)) throw new Error("the stored usage state does not validate");
	return decoded;
}

/** The typed error a read past the bound throws, or undefined where `read` answers. */
function pastBound(read: () => unknown): SessionHistoryNotLoadedError | undefined {
	try {
		read();
		return undefined;
	} catch (error) {
		if (error instanceof SessionHistoryNotLoadedError && error.pastBound) return error;
		throw error;
	}
}

describe("core.usage folded from every entry", () => {
	it("counts the first copy of a never-counted origin that a filter of the older origins holds by a false hit", () => {
		const taken = new Set<string>();
		const origins = ids(4, 9000, taken);
		const entries = origins.map(origin => row(origin, 0.25));
		// At 9,000 origins the buckets before the newest two hold the first 7,168.
		const filter = olderOriginsFilter(origins.slice(0, 7 * USAGE_ORIGIN_BUCKET));
		const falseHit = ids(5, 20_000, taken).find(origin => filterHolds(filter, origin));
		if (!falseHit) throw new Error("no origin of 20,000 is a false hit of the filter");
		entries.push(copyOf("c0ffee01", falseHit, 0.5));
		for (const origin of ids(6, 300, taken)) entries.push(row(origin, 0.25));
		const state = usageReducer.init();
		for (const entry of entries) usageReducer.step(state, entry, { onPath: false });
		const totals = usageReducer.read(state, 0, undefined).totals;
		expect(totals.cost).toBe(9300 * 0.25 + 0.5);
		expect(totals).toEqual(indexTotals(entries));
	}, 60_000);
});

describe("core.usage folded on from a record", () => {
	it("stores on each record what a build from every entry stores, while each copy names an origin the state holds", () => {
		const taken = new Set<string>();
		const origins = ids(1, 9000, taken);
		const fresh = ids(2, 400, taken);
		const neverCounted = ids(3, 40, taken);
		const cost = (n: number) => ((n % 8) + 1) / 8;
		const entries: SessionEntry[] = [];
		let next = 0;
		origins.forEach((origin, n) => {
			entries.push(row(origin, cost(n)));
			if (n === 0 || n % 150 !== 0) return;
			// A copy of an origin the newest two buckets hold, and a copy of that copy.
			entries.push(copyOf(fresh[next++]!, origins[n - 10]!, cost(n)));
			entries.push(copyOf(fresh[next++]!, origins[n - 10]!, cost(n)));
			// A first copy of a never-counted origin while every record holds every origin it counted: none past 2,047.
			if (n < 1800) entries.push(copyOf(fresh[next++]!, neverCounted[n / 150]!, 0.5));
		});
		const counted: Record<string, true> = {};
		const base = emptyUsageStatistics();
		const cuts = entries.map((_, index) => index).filter(index => index > 0 && index % 613 === 0);
		foldThroughRecords(usageReducer, entries, cuts, (state, folded) => {
			addEntryUsage(base, entries[folded - 1]!, counted);
			expect(usageReducer.read(state, 0, undefined).totals).toEqual(base);
		});
		expect(base).toEqual(indexTotals(entries));
	}, 60_000);

	it("is uncertain at a copy of an origin it does not hold, once its record dropped the buckets before the newest two", () => {
		const taken = new Set<string>();
		const origins = ids(7, 3000, taken);
		const [neverCounted] = ids(8, 1, taken);
		const entries = origins.map(origin => row(origin, 0.25));
		// The record of 3,000 origins holds buckets 1 and 2: the origins from 1,024 on.
		const copies = [
			{ copy: copyOf("c0ffee01", origins[2990]!, 0.25), uncertain: false },
			{ copy: copyOf("c0ffee02", origins[USAGE_ORIGIN_BUCKET]!, 0.25), uncertain: false },
			{ copy: copyOf("c0ffee03", origins[10]!, 0.25), uncertain: true },
			{ copy: copyOf("c0ffee04", neverCounted!, 0.5), uncertain: true },
		];
		for (const { copy, uncertain } of copies) {
			const label = `a copy of ${copy.copyOf}`;
			const all = [...entries, copy];
			const state = resumed(entries);
			usageReducer.step(state, copy, { onPath: false });
			expect(usageReducer.exact?.(state) ?? true, label).toBe(!uncertain);
			const error = pastBound(() => usageReducer.read(state, 0, undefined));
			expect(error !== undefined, label).toBe(uncertain);
			if (!uncertain) expect(usageReducer.read(state, 0, undefined).totals, label).toEqual(indexTotals(all));
			const whole = usageReducer.init();
			for (const entry of all) usageReducer.step(whole, entry, { onPath: false });
			expect(usageReducer.read(whole, 0, undefined).totals, label).toEqual(indexTotals(all));
		}
		// A record of 2,047 origins dropped no bucket: an origin it does not hold was never counted.
		const kept = entries.slice(0, 2 * USAGE_ORIGIN_BUCKET - 1);
		const copy = copyOf("c0ffee05", neverCounted!, 0.5);
		const state = resumed(kept);
		usageReducer.step(state, copy, { onPath: false });
		expect(usageReducer.exact?.(state) ?? true).toBe(true);
		expect(usageReducer.read(state, 0, undefined).totals).toEqual(indexTotals([...kept, copy]));
	});
});

describe("usage records a session builds, each on the previous one", () => {
	it("refuse one record after copies of origins the previous record does not hold, and none after it", () => {
		const undo = deterministic();
		const watch = watchRefusals();
		try {
			const other = SessionManager.inMemory();
			other.appendModelChange("anthropic/claude-sonnet-4-5");
			other.appendMessage(user("foreign request"));
			const foreign = other.getEntry(other.appendMessage(assistant("foreign reply", "anthropic")))!;
			const s = SessionManager.inMemory();
			s.appendModelChange("anthropic/claude-sonnet-4-5");
			const replies: string[] = [];
			const refusedAt: string[] = [];
			for (let stage = 0; stage < 8; stage++) {
				for (let n = 0; n < 700; n++) {
					s.appendMessage(user(`request ${stage}/${n}`));
					replies.push(s.appendMessage(assistant(`reply ${stage}/${n}`, "anthropic")));
				}
				// Each stage copies a reply the newest two buckets hold. Stage 4 also copies a reply more than two buckets
				// back, which the entry index counted, and another session's reply, which it never counted.
				const copies = [s.getEntry(replies[replies.length - 20]!)!];
				if (stage === 4) copies.push(s.getEntry(replies[100]!)!, foreign);
				s.appendEntryCopies(copies);
				const refusedBefore = watch.refused.length;
				const compaction = s.getEntry(
					s.appendCompaction(`summary ${stage}`, undefined, s.appendMessage(user(`kept ${stage}`)), 10),
				) as CompactionEntry;
				if (watch.refused.length > refusedBefore) {
					refusedAt.push(`stage ${stage}: ${watch.refused.slice(refusedBefore).join(", ")}`);
				}
				expect(compaction.resume, `stage ${stage}`).toBeDefined();
				expect(compaction.resume!.reducers.states[usageReducer.id], `stage ${stage}`).toBe(
					builtAnew(s, compaction).reducers.states[usageReducer.id],
				);
				expect(readFromRecord(s, compaction.id, usageReducer, undefined).totals, `stage ${stage}`).toEqual(
					indexTotals(s.getEntries()),
				);
			}
			expect(refusedAt).toEqual([`stage 4: ${usageReducer.id}`]);
			expect(s.getUsageStatistics().cost).toBe((8 * 700 + 1) * 0.25);
		} finally {
			watch.restore();
			undo();
		}
	}, 120_000);
});

describe("usage totals of a fork that copies old origins", () => {
	it("equal the entry index's from a partial resume, which reads past the bound, and from a full open", async () => {
		const undo = deterministic();
		using dir = TempDir.createSync("@omp-usage-fork-origins-");
		const s = SessionManager.create(dir.path(), dir.path(), new FileSessionStorage(), { suppressBreadcrumb: true });
		try {
			s.appendModelChange("anthropic/claude-sonnet-4-5");
			// A reply a recovery dropped, left off the branch: the fork never holds it.
			const firstRequest = s.appendMessage(user("request 0"));
			const dropped = s.getEntry(s.appendMessage(assistant("reply 0", "anthropic")))!;
			s.branch(firstRequest);
			// A reply a recovery copied onto the branch: the fork holds the copy, not the original.
			const secondRequest = s.appendMessage(user("request 1"));
			const recovered = s.appendMessage(assistant("reply 1", "anthropic"));
			s.branch(secondRequest);
			s.appendEntryCopies([s.getEntry(recovered)!]);
			for (let n = 0; n < 9 * USAGE_ORIGIN_BUCKET; n++) {
				s.appendModelUsage(
					{
						purpose: "side",
						api: "anthropic-messages",
						provider: "anthropic",
						model: "m",
						usage: usage(1, 0.125),
						stopReason: "stop",
					},
					{ sessionId: s.getSessionId(), parentId: s.getLeafId() },
				);
			}
			await s.flush();
			s.createBranchedSession(s.getLeafId()!);
			s.appendCompaction("fork", undefined, s.appendMessage(user("kept")), 100);
			const fork = s.getEntries();
			expect(fork.some(entry => entry.id === recovered || entry.id === dropped.id)).toBe(false);
			// The origins the fork counted, and a never-counted origin that a filter of the 8,192 before its newest two
			// buckets holds by a false hit.
			const counted = [...new Set(fork.flatMap(entry => (entryUsage(entry) ? [entry.copyOf ?? entry.id] : [])))];
			expect(counted).toHaveLength(9 * USAGE_ORIGIN_BUCKET + 1);
			const filter = olderOriginsFilter(counted.slice(0, 8 * USAGE_ORIGIN_BUCKET));
			const taken = new Set(fork.map(entry => entry.id));
			const falseHit = ids(9, 20_000, taken).find(origin => filterHolds(filter, origin));
			if (!falseHit) throw new Error("no origin of 20,000 is a false hit of the filter");
			const recoveredCopy = fork.find(entry => entry.copyOf === recovered)!;
			// After the record: a copy of an origin counted more than two buckets back, and first copies of two origins
			// the fork never counted.
			s.appendEntryCopies([recoveredCopy, dropped, row(falseHit, 0.5)]);
			await s.flush();
			const all = s.getEntries();
			const totals = indexTotals(all);
			expect(totals.cost).toBe(0.25 + 9 * USAGE_ORIGIN_BUCKET * 0.125 + 0.25 + 0.5);
			expect(s.getUsageStatistics()).toEqual(totals);

			const file = s.getSessionFile()!;
			const stored = await Bun.file(file).bytes();
			const full = await openFullReference(dir.join("full.jsonl"), dir.path(), stored);
			try {
				expect(full.getUsageStatistics()).toEqual(totals);
			} finally {
				await full.close();
			}

			const copy = dir.join("partial.jsonl");
			fs.copyFileSync(file, copy);
			const opened = await SessionManager.open(copy, dir.path(), new FileSessionStorage(), {
				suppressBreadcrumb: true,
			});
			try {
				expect(opened.isHistoryLoaded()).toBe(false);
				expect(pastBound(() => opened.getUsageStatistics())?.message).toContain(
					`read ${usageReducer.id} (a copy names an origin that may lie before the kept origins)`,
				);
				expect(await opened.withHistory(() => opened.getUsageStatistics())).toEqual(totals);
				expect(opened.isHistoryLoaded()).toBe(true);
			} finally {
				await opened.close();
			}
		} finally {
			await s.close();
			undo();
		}
	}, 120_000);
});

describe("usage of a partially loaded session after an SDK caller's copy", () => {
	it("throws past the bound for a copy of an origin it does not hold, and answers exactly once the history is loaded", async () => {
		const undo = deterministic();
		using dir = TempDir.createSync("@omp-usage-sdk-copy-");
		const s = SessionManager.create(dir.path(), dir.path(), new FileSessionStorage(), { suppressBreadcrumb: true });
		let file: string;
		try {
			s.appendModelChange("anthropic/claude-sonnet-4-5");
			await s.ensureOnDisk();
			for (let n = 0; n < 5 * USAGE_ORIGIN_BUCKET; n++) {
				s.appendModelUsage(
					{
						purpose: "side",
						api: "anthropic-messages",
						provider: "anthropic",
						model: "m",
						usage: usage(1, 0.125),
						stopReason: "stop",
					},
					{ sessionId: s.getSessionId(), parentId: s.getLeafId() },
				);
			}
			s.appendCompaction("one", undefined, s.appendMessage(user("kept")), 100);
			await s.flush();
			file = s.getSessionFile()!;
		} finally {
			await s.close();
			undo();
		}
		const opened = await SessionManager.open(file, dir.path(), new FileSessionStorage(), {
			suppressBreadcrumb: true,
		});
		try {
			expect(opened.isHistoryLoaded()).toBe(false);
			expect(opened.getUsageStatistics().cost).toBe(5 * USAGE_ORIGIN_BUCKET * 0.125);
			// Another session's side call: an origin this session never counted.
			opened.appendEntryCopies([row("f00dcafe", 0.5)]);
			// The typed error every read that needs the older entries of a partial open throws, with its remedy.
			expect(pastBound(() => opened.getUsageStatistics())?.message).toBe(
				`Cannot read ${usageReducer.id} (a copy names an origin that may lie before the kept origins): the stored ` +
					"state or loaded entries do not retain the required history. Read the complete session history and retry.",
			);
			const totals = await opened.withHistory(() => opened.getUsageStatistics());
			expect(totals.cost).toBe(5 * USAGE_ORIGIN_BUCKET * 0.125 + 0.5);
			expect(totals).toEqual(indexTotals(opened.getEntries()));
		} finally {
			await opened.close();
		}
	}, 120_000);
});
