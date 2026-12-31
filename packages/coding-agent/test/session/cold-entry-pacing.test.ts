import { afterEach, expect, it, vi } from "bun:test";
import * as jsc from "bun:jsc";
import { paceCollection } from "@oh-my-pi/pi-coding-agent/session/cold-entry-store";
import { logger } from "@oh-my-pi/pi-utils";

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

// First in the file: the pacing's counters are the module's, and a case that runs before would leave them set.
it("runs fewer full collections than one per 16 MiB of reads with a live heap well over 64 MiB", () => {
	// A real live heap and real collections: only the calls are counted.
	const live = Array.from({ length: 4_000_000 }, (_, index) => ({ index, text: `record ${index}` }));
	const collections: string[] = [];
	const gc = Bun.gc;
	const edenGC = jsc.edenGC;
	vi.spyOn(Bun, "gc").mockImplementation((force?: boolean) => {
		collections.push(force === true ? "full" : "engine-chosen");
		return gc(force);
	});
	vi.spyOn(jsc, "edenGC").mockImplementation(() => {
		collections.push("eden");
		return edenGC();
	});
	gc(true);
	expect(process.memoryUsage().heapUsed).toBeGreaterThan(256 * MIB);
	for (let read = 0; read < 16; read++) paceCollection(16 * MIB);
	expect(collections.length).toBe(16);
	const full = collections.filter(kind => kind === "full").length;
	// The first paced collection is full; with more than 256 MiB in use the next follows 64 MiB or more of reads.
	expect(full).toBeGreaterThanOrEqual(1);
	expect(full).toBeLessThanOrEqual(4);
	expect(collections.filter(kind => kind === "eden").length).toBe(16 - full);
	expect(live.length).toBe(4_000_000);
});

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

/** Reads one paced record of `bytes`, as a caller of the store does; its name is the one the log line must show. */
function readRecordsForTheLogLine(bytes: number): void {
	paceCollection(bytes);
}

// After the case above: every paced collection under a 32 MiB heap is full.
it("logs a full collection of a second or longer once, with its callers' names, and a shorter one not", () => {
	recordCollections(32 * MIB);
	const info = vi.spyOn(logger, "info").mockImplementation(() => undefined);
	// The clock the pacing reads around each collection: 2 ms, then 1,500 ms.
	vi.spyOn(performance, "now")
		.mockReturnValueOnce(0)
		.mockReturnValueOnce(2)
		.mockReturnValueOnce(10)
		.mockReturnValueOnce(1_510);
	readRecordsForTheLogLine(16 * MIB);
	expect(info).not.toHaveBeenCalled();
	readRecordsForTheLogLine(16 * MIB);
	expect(info).toHaveBeenCalledTimes(1);
	const [message, fields] = info.mock.calls[0] as [string, Record<string, unknown>];
	expect(message).toBe("Cold record pacing ran a slow full collection");
	expect(fields).toMatchObject({ tookMs: 1_500, heapUsedBefore: 32 * MIB, heapUsedAfter: 32 * MIB });
	expect(fields.recordBytesSinceFullCollection).toBe(16 * MIB);
	expect((fields.callers as string[])[0]).toBe("readRecordsForTheLogLine");
	expect(JSON.stringify(fields.callers)).not.toContain("/");
});

it("does not fail a record read when the stack of a slow collection's log line cannot be formatted", () => {
	recordCollections(32 * MIB);
	const info = vi.spyOn(logger, "info").mockImplementation(() => undefined);
	vi.spyOn(performance, "now").mockReturnValueOnce(0).mockReturnValueOnce(1_500);
	const formatter = Error.prepareStackTrace;
	let formatted = 0;
	Error.prepareStackTrace = () => {
		formatted++;
		throw new Error("formatter failed");
	};
	let read: unknown;
	try {
		readRecordsForTheLogLine(16 * MIB);
	} catch (error) {
		read = error;
	} finally {
		Error.prepareStackTrace = formatter;
	}
	expect({ formatted, read, logged: info.mock.calls.length }).toEqual({ formatted: 1, read: undefined, logged: 0 });
});
