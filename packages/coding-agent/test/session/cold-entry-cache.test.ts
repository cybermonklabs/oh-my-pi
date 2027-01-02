import { afterEach, expect, it, vi } from "bun:test";
import { BlobStore } from "@oh-my-pi/pi-coding-agent/session/blob-store";
import {
	type ColdRecord,
	ColdEntryStore,
	HOT_RECORD_CACHE_BYTES,
	hotRecordCacheStats,
} from "@oh-my-pi/pi-coding-agent/session/cold-entry-store";
import { TempDir } from "@oh-my-pi/pi-utils";
import { withoutAccountId } from "../helpers/account-id";

afterEach(() => {
	vi.restoreAllMocks();
});

function openStore(dir: TempDir): ColdEntryStore {
	withoutAccountId();
	return ColdEntryStore.open(new BlobStore(dir.join("blobs")));
}

let appended = 0;
function appendCustom(store: ColdEntryStore, data: unknown): ColdRecord {
	return store.append(Buffer.from(JSON.stringify({ type: "custom", id: `c${appended++}`, data })));
}

/** A later task: the store's task count moves on once the task that read is over. */
function nextTask(): Promise<void> {
	return Bun.sleep(1);
}

/**
 * Parse `record`, push it out of its store's own cache with 8 other records read once, and parse it again in a later
 * task, as a redraw reads an entry it shows again.
 */
async function readAgain(store: ColdEntryStore, record: ColdRecord): Promise<Readonly<Record<string, unknown>>> {
	store.materialize(record);
	for (let filler = 0; filler < 8; filler++) store.materialize(appendCustom(store, "filler"));
	await nextTask();
	return store.materialize(record);
}

// If this regresses, a screen that shows more than a handful of older entries parses and deep-freezes
// each of them again on every redraw: the store kept only the last eight records it parsed.
it("serves a redraw's repeated reads of many small records from the cache after their second parse", async () => {
	using dir = TempDir.createSync("@omp-cold-cache-");
	const store = openStore(dir);
	try {
		const records = Array.from({ length: 64 }, (_, index) => appendCustom(store, `body ${index}`));
		const redraw = () => {
			for (const record of records) expect(store.materialize(record).type).toBe("custom");
		};
		redraw();
		await nextTask();
		redraw();
		// At most two parses a record: the records still in the store's own cache are hits there.
		const afterTwo = store.materializations;
		expect(afterTwo).toBeLessThanOrEqual(128);
		for (let pass = 0; pass < 4; pass++) {
			await nextTask();
			redraw();
		}
		expect(store.materializations).toBe(afterTwo);
	} finally {
		store.close();
	}
});

// If this regresses, one pass over every older entry (an extension reading every message at a session start)
// keeps the bodies it read in memory instead of the few the store keeps for the next field read.
it("keeps nothing of a pass that reads each record once, however many fields of each it reads", () => {
	using dir = TempDir.createSync("@omp-cold-cache-");
	const store = openStore(dir);
	try {
		const before = hotRecordCacheStats();
		const records = Array.from({ length: 64 }, (_, index) => appendCustom(store, `body ${index}`));
		for (const record of records) {
			store.materialize(record);
			store.materialize(record);
		}
		expect(store.materializations).toBe(64);
		expect(hotRecordCacheStats()).toEqual(before);
	} finally {
		store.close();
	}
});

// If this regresses, a task that reads every older entry more than once (a context build and then the tree) keeps
// their bodies in memory after it.
it("keeps nothing of a task that reads every record twice", () => {
	using dir = TempDir.createSync("@omp-cold-cache-");
	const store = openStore(dir);
	try {
		const before = hotRecordCacheStats();
		const records = Array.from({ length: 64 }, (_, index) => appendCustom(store, `body ${index}`));
		for (let pass = 0; pass < 2; pass++) for (const record of records) store.materialize(record);
		expect(store.materializations).toBe(128);
		expect(hotRecordCacheStats()).toEqual(before);
	} finally {
		store.close();
	}
});

// If this regresses, a parse that only wrote a converted entry's marks counts as a read, and the entry's
// first real read keeps its body for good.
it("does not count a parse the store was told to forget as a read", async () => {
	using dir = TempDir.createSync("@omp-cold-cache-");
	const store = openStore(dir);
	try {
		const before = hotRecordCacheStats();
		const record = appendCustom(store, "marks only");
		store.materialize(record);
		store.forgetMaterialized(record);
		await nextTask();
		store.materialize(record);
		expect(store.materializations).toBe(2);
		expect(hotRecordCacheStats()).toEqual(before);
	} finally {
		store.close();
	}
});

// If this regresses, each store keeps its own budget: a process running thirty sessions' stores can keep
// thirty budgets of records in memory.
it("keeps one budget for the records parsed again of every store", async () => {
	using dir = TempDir.createSync("@omp-cold-cache-");
	const first = openStore(dir);
	const second = openStore(dir);
	try {
		const third = Math.floor(HOT_RECORD_CACHE_BYTES / 3);
		const a1 = appendCustom(first, "a".repeat(third));
		const a2 = appendCustom(first, "b".repeat(third));
		await readAgain(first, a1);
		await readAgain(first, a2);
		expect(hotRecordCacheStats().bytes).toBeLessThanOrEqual(HOT_RECORD_CACHE_BYTES);
		// A third record this size takes the budget past its bound: the least recently read record goes.
		await readAgain(second, appendCustom(second, "c".repeat(third)));
		expect(hotRecordCacheStats().bytes).toBeLessThanOrEqual(HOT_RECORD_CACHE_BYTES);
		const parsed = first.materializations;
		first.materialize(a2);
		expect(first.materializations).toBe(parsed);
		first.materialize(a1);
		expect(first.materializations).toBe(parsed + 1);
	} finally {
		first.close();
		second.close();
	}
});

// If this regresses, the records a closed session read stay in memory until other reads push them out.
it("drops a closed store's records parsed again", async () => {
	using dir = TempDir.createSync("@omp-cold-cache-");
	const kept = openStore(dir);
	const closing = openStore(dir);
	try {
		const keptRecord = appendCustom(kept, "k".repeat(1000));
		await readAgain(kept, keptRecord);
		const before = hotRecordCacheStats();
		for (let index = 0; index < 10; index++) await readAgain(closing, appendCustom(closing, "x".repeat(1000)));
		expect(hotRecordCacheStats().records).toBe(before.records + 10);
		closing.close();
		expect(hotRecordCacheStats()).toEqual(before);
		const parsed = kept.materializations;
		kept.materialize(keptRecord);
		expect(kept.materializations).toBe(parsed);
	} finally {
		kept.close();
		closing.close();
	}
});

// If this regresses, a caller that changes a record it read changes every later reader's copy.
it("gives records deep-frozen, from a parse and from either cache", async () => {
	using dir = TempDir.createSync("@omp-cold-cache-");
	const store = openStore(dir);
	try {
		const record = appendCustom(store, { list: [1, { deep: "yes" }], nested: { inner: { value: 1 } } });
		const reads = [store.materialize(record), store.materialize(record), await readAgain(store, record)];
		reads.push(store.materialize(record));
		for (const read of reads) {
			const entry = read as { data: { list: unknown[]; nested: { inner: { value: number } } } };
			expect(() => {
				entry.data.nested.inner.value = 2;
			}).toThrow(TypeError);
			expect(() => entry.data.list.push(3)).toThrow(TypeError);
			expect(() => {
				(entry.data.list[1] as { deep: string }).deep = "no";
			}).toThrow(TypeError);
			expect(() => {
				(entry as Record<string, unknown>).id = "changed";
			}).toThrow(TypeError);
			expect(entry.data.nested.inner.value).toBe(1);
		}
		// The first parse, a hit in the store's cache, the parse again, a hit in the shared one.
		expect(reads[0]).toBe(reads[1]);
		expect(reads[3]).toBe(reads[2]);
	} finally {
		store.close();
	}
});
