import { afterEach, expect, it, vi } from "bun:test";
import * as jsc from "bun:jsc";
import { paceCollection } from "@oh-my-pi/pi-coding-agent/session/cold-entry-store";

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
