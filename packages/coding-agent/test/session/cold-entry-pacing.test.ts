import { afterEach, expect, it, vi } from "bun:test";
import * as jsc from "bun:jsc";
import { BlobStore } from "@oh-my-pi/pi-coding-agent/session/blob-store";
import { ColdEntryStore, paceCollection } from "@oh-my-pi/pi-coding-agent/session/cold-entry-store";
import { TempDir } from "@oh-my-pi/pi-utils";

const MIB = 1024 * 1024;

afterEach(() => {
	vi.restoreAllMocks();
});

/** Each collection the pacing asks for, by the call it makes: `full` for `Bun.gc(true)`, `eden` for `edenGC()`, else `engine-chosen`. */
function recordCollections(heapUsed: number): string[] {
	const collections: string[] = [];
	vi.spyOn(Bun, "gc").mockImplementation((force?: boolean) => {
		collections.push(force === true ? "full" : "engine-chosen");
		return 0;
	});
	vi.spyOn(jsc, "edenGC").mockImplementation(() => {
		collections.push("eden");
		return 0;
	});
	const usage = process.memoryUsage();
	vi.spyOn(process, "memoryUsage").mockReturnValue({ ...usage, heapUsed });
	return collections;
}

it("paces record reads with eden collections and runs a full one only once a quarter of the heap was read", () => {
	const collections = recordCollections(4096 * MIB);
	// Enough reads for the pacing to run its first full collection whatever it counted before this test, then 2 GiB more.
	for (let read = 0; read < 64 + 128; read++) paceCollection(16 * MIB);
	expect(collections.length).toBe(64 + 128);
	expect(collections.filter(kind => kind !== "full" && kind !== "eden")).toEqual([]);
	const full = collections.flatMap((kind, index) => (kind === "full" ? [index] : []));
	expect(full.length).toBeGreaterThanOrEqual(2);
	// With 4 GiB in use, a full collection follows 1 GiB of reads: 64 paced collections of 16 MiB, eden in between.
	for (let next = 1; next < full.length; next++) expect(full[next]! - full[next - 1]!).toBe(64);
});

it("keeps a full collection every 16 MiB of reads while the heap in use is small", () => {
	const collections = recordCollections(32 * MIB);
	for (let read = 0; read < 80; read++) paceCollection(16 * MIB);
	// After the first full collection under this heap, every paced collection is full again.
	const first = collections.indexOf("full");
	expect(first).toBeGreaterThanOrEqual(0);
	expect(first).toBeLessThanOrEqual(64);
	expect(collections.slice(first)).toEqual(collections.slice(first).map(() => "full"));
});

/** A store holding `count` records whose `data` value is about `bytes` long. */
function storeWithRecords(tmp: TempDir, count: number, bytes: number) {
	const store = ColdEntryStore.open(new BlobStore(tmp.join("blobs")));
	const body = "x".repeat(bytes);
	const records = Array.from({ length: count }, (_, index) =>
		store.append(Buffer.from(JSON.stringify({ type: "custom", id: `c${index}`, data: `${index} ${body}` }))),
	);
	return { store, records };
}

// If this regresses, most records a burst of reads parses (1,554 of 2,000) survive the eden collections the pacing
// runs, and only a full collection takes them: reading every message's content of an 836 MB transcript peaked at 1,757-1,775 MiB
// resident with a `Map` cache and eden collections alone, against 1,016-1,021 MiB with these arrays.
it("leaves each record its cache let go of to the next eden collection", async () => {
	using tmp = TempDir.createSync("@omp-cold-tenure-");
	const { store, records } = storeWithRecords(tmp, 2000, 4096);
	try {
		store.materialize(records[0]!);
		// A session's store lives long: its cache is old by the time a burst of reads goes through it.
		Bun.gc(true);
		// The pacing collects nothing during the reads, so the one eden collection below decides.
		vi.spyOn(jsc, "edenGC").mockImplementation(() => 0);
		vi.spyOn(Bun, "gc").mockImplementation(() => 0);
		const read = records.map(record => new WeakRef(store.materialize(record)));
		vi.restoreAllMocks();
		// A WeakRef keeps its target alive until the task that made it ends; Bun.sleep(0) ends it without a clock.
		await Bun.sleep(0);
		jsc.edenGC();
		// The control: the 8 records the cache holds survive, so the collection ran on records the cache did keep.
		expect(read.slice(-8).filter(ref => ref.deref() !== undefined).length).toBe(8);
		// And a few more at most, through a stale pointer on the stack.
		expect(read.filter(ref => ref.deref() !== undefined).length).toBeLessThanOrEqual(8 + 8);
	} finally {
		store.close();
	}
});
