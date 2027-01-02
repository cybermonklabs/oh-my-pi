import { afterEach, expect, it, vi } from "bun:test";
import { setImmediate as nextImmediate } from "node:timers/promises";
import { BLOB_PREFIX } from "@oh-my-pi/pi-ai/utils/blob-ref";
import { BlobStore } from "@oh-my-pi/pi-coding-agent/session/blob-store";
import {
	type ColdRecord,
	ColdEntryStore,
	HOT_RECORD_CACHE_BYTES,
	hotRecordCacheStats,
} from "@oh-my-pi/pi-coding-agent/session/cold-entry-store";
import { TempDir } from "@oh-my-pi/pi-utils";
import { registerLogSink } from "@oh-my-pi/pi-utils/logger";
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

function nextTimer(): Promise<void> {
	return Bun.sleep(1);
}

async function readAgainInLaterTask(
	store: ColdEntryStore,
	record: ColdRecord,
): Promise<Readonly<Record<string, unknown>>> {
	store.materialize(record);
	for (let filler = 0; filler < 8; filler++) store.materialize(appendCustom(store, "filler"));
	await nextTimer();
	return store.materialize(record);
}

async function expectRedrawsParseEachRecordAtMostTwice(betweenRedraws: () => Promise<unknown>): Promise<void> {
	using dir = TempDir.createSync("@omp-cold-cache-");
	const store = openStore(dir);
	try {
		const records = Array.from({ length: 64 }, (_, index) => appendCustom(store, `body ${index}`));
		const redraw = () => {
			for (const record of records) expect(store.materialize(record).type).toBe("custom");
		};
		redraw();
		await betweenRedraws();
		redraw();
		const afterTwo = store.materializations;
		expect(afterTwo).toBeLessThanOrEqual(128);
		for (let pass = 0; pass < 4; pass++) {
			await betweenRedraws();
			redraw();
		}
		expect(store.materializations).toBe(afterTwo);
	} finally {
		store.close();
	}
}

it("parses each record of redraws in zero-delay timers at most twice, not on every redraw past eight records", () =>
	expectRedrawsParseEachRecordAtMostTwice(nextTimer));

it("parses each record of redraws in consecutive setImmediate callbacks at most twice, not on every redraw", () =>
	expectRedrawsParseEachRecordAtMostTwice(() => nextImmediate()));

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

it("keeps nothing of one synchronous pass that reads every record twice", () => {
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

it("keeps nothing of two passes over every record with only microtasks between them", async () => {
	using dir = TempDir.createSync("@omp-cold-cache-");
	const store = openStore(dir);
	try {
		const before = hotRecordCacheStats();
		const records = Array.from({ length: 64 }, (_, index) => appendCustom(store, `body ${index}`));
		for (const record of records) store.materialize(record);
		await Promise.resolve();
		for (const record of records) store.materialize(record);
		expect(store.materializations).toBe(128);
		expect(hotRecordCacheStats()).toEqual(before);
	} finally {
		store.close();
	}
});

it("does not count as a read a parse the store was told to forget, so the next read keeps nothing", async () => {
	using dir = TempDir.createSync("@omp-cold-cache-");
	const store = openStore(dir);
	try {
		const before = hotRecordCacheStats();
		const record = appendCustom(store, "marks only");
		store.materialize(record);
		store.forgetMaterialized(record);
		await nextTimer();
		store.materialize(record);
		expect(store.materializations).toBe(2);
		expect(hotRecordCacheStats()).toEqual(before);
	} finally {
		store.close();
	}
});

it("keeps one byte budget for the records parsed again of every store, not one per store", async () => {
	using dir = TempDir.createSync("@omp-cold-cache-");
	const first = openStore(dir);
	const second = openStore(dir);
	try {
		const third = Math.floor(HOT_RECORD_CACHE_BYTES / 3);
		const a1 = appendCustom(first, "a".repeat(third));
		const a2 = appendCustom(first, "b".repeat(third));
		await readAgainInLaterTask(first, a1);
		await readAgainInLaterTask(first, a2);
		expect(hotRecordCacheStats().bytes).toBeLessThanOrEqual(HOT_RECORD_CACHE_BYTES);
		await readAgainInLaterTask(second, appendCustom(second, "c".repeat(third)));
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

it("drops a closed store's records parsed again from the shared cache, and keeps the other stores'", async () => {
	using dir = TempDir.createSync("@omp-cold-cache-");
	const kept = openStore(dir);
	const closing = openStore(dir);
	try {
		const keptRecord = appendCustom(kept, "k".repeat(1000));
		await readAgainInLaterTask(kept, keptRecord);
		const before = hotRecordCacheStats();
		for (let index = 0; index < 10; index++) {
			await readAgainInLaterTask(closing, appendCustom(closing, "x".repeat(1000)));
		}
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

it("throws and caches nothing when a log sink closes the store while a read resolves its images", async () => {
	using dir = TempDir.createSync("@omp-cold-cache-");
	const store = openStore(dir);
	const record = store.append(
		Buffer.from(
			JSON.stringify({
				type: "message",
				id: "closing-read",
				parentId: null,
				timestamp: "2026-01-01T00:00:00.000Z",
				message: {
					role: "user",
					content: [
						{ type: "text", text: "t".repeat(4096) },
						{ type: "image", data: `${BLOB_PREFIX}${"0".repeat(64)}`, mimeType: "image/png" },
					],
					timestamp: 1,
				},
			}),
		),
	);
	const stopClosing = registerLogSink(event => {
		if (event.message === "Blob not found for image reference") store.close();
	});
	try {
		expect(() => store.materialize(record)).toThrow("An older session entry was read after its session closed.");
		expect(store.writable).toBe(false);
		expect(store.keepsMaterialized(record)).toBe(false);
		expect(() => store.materialize(record)).toThrow("An older session entry was read after its session closed.");
	} finally {
		stopClosing();
		store.close();
	}
});

it("gives records deep-frozen, from a parse and from either cache", async () => {
	using dir = TempDir.createSync("@omp-cold-cache-");
	const store = openStore(dir);
	try {
		const record = appendCustom(store, { list: [1, { deep: "yes" }], nested: { inner: { value: 1 } } });
		const reads = [store.materialize(record), store.materialize(record), await readAgainInLaterTask(store, record)];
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
		expect(reads[0]).toBe(reads[1]);
		expect(reads[3]).toBe(reads[2]);
	} finally {
		store.close();
	}
});
