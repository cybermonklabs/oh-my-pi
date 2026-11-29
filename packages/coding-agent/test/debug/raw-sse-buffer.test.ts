import { describe, expect, it } from "bun:test";
import { RawSseDebugBuffer, rawSseRecordLines } from "../../src/debug/raw-sse-buffer";

/**
 * Records event 1 with a `raw` line array of its own and returns a WeakRef on that array. The buffer keeps
 * an event's `raw` by reference, so the array is reached only through the buffer's record. It is made in this
 * frame, which the caller's later appends overwrite, so no stack slot of the caller holds it.
 */
function recordFirstEvent(buffer: RawSseDebugBuffer): WeakRef<string[]> {
	const raw = ["data: 1"];
	buffer.recordEvent({ event: null, data: "{}", raw });
	return new WeakRef(raw);
}

describe("RawSseDebugBuffer", () => {
	// If this regresses, a session's buffer keeps each evicted record (up to 64,000 characters) past its
	// bounds of 1,000 events and 512,000 characters, until up to 1,000 evictions compact its arrays.
	it("frees an evicted record at once", async () => {
		const buffer = new RawSseDebugBuffer();
		const firstRaw = recordFirstEvent(buffer);
		// Events 2..1001: one past the 1,000-event bound evicts event 1. One eviction is far fewer than the
		// 1,000 that compact the arrays, so only a slot cleared at eviction lets event 1 go.
		const APPENDS = 1_001;
		for (let i = 2; i <= APPENDS; i++) {
			buffer.recordEvent({ event: null, data: "{}", raw: [`data: ${i}`] });
		}

		// End the task that made the WeakRef, so the collection may clear it: a zero-length sleep, no
		// wall-clock wait (fake timers cannot end a task).
		await Bun.sleep(0);
		Bun.gc(true);
		expect(firstRaw.deref()).toBeUndefined();

		// Read only after the collection, so the buffer stays live through it. The live window is events
		// 2..1001, oldest first, and event 1 counts as dropped.
		const snapshot = buffer.snapshot();
		expect(snapshot.droppedRecords).toBe(1);
		expect(snapshot.totalEvents).toBe(APPENDS);
		expect(snapshot.records).toHaveLength(1_000);
		expect(snapshot.records.every((record, idx) => record.sequence === 2 + idx)).toBe(true);
		expect(rawSseRecordLines(snapshot.records[0])).toEqual(["data: 2"]);
		expect(rawSseRecordLines(snapshot.records[999])).toEqual([`data: ${APPENDS}`]);

		// Dropped event 1: "data: 1" is 7 chars → 9 chars with its line and record newlines.
		const text = buffer.toRawText();
		expect(text.startsWith(": omp-debug-dropped records=1 chars=9\n\n")).toBe(true);
		const dataLines = text
			.split("\n")
			.filter(line => line.startsWith("data: "))
			.map(line => Number(line.slice("data: ".length)));
		expect(dataLines).toHaveLength(1_000);
		expect(dataLines.every((n, idx) => n === 2 + idx)).toBe(true);
	}, 30_000);
});
