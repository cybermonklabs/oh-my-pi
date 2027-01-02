import { expect, it } from "bun:test";
import * as coldPolicy from "@oh-my-pi/pi-coding-agent/session/cold-entry-policy";
import { visitEntriesFromFileStream } from "@oh-my-pi/pi-coding-agent/session/session-loader";

const timestamp = "2026-01-01T00:00:00.000Z";
const header = { type: "session", version: 3, id: "journal", timestamp, cwd: "." };
const user = (id: string, content = id) => ({
	type: "message" as const,
	id,
	parentId: null,
	timestamp,
	message: { role: "user" as const, content, timestamp: 0 },
});
const line = (entry: object) => Buffer.from(`${JSON.stringify(entry)}\n`);

type Batch = [start: number, end: number, values: number];

it("reports absolute batch offsets for an oversized record split inside UTF-8", async () => {
	const large = user("large", "界".repeat(70_000));
	const prefix = Buffer.concat([line(header), ...["a", "b", "c"].map(id => line(user(id)))]);
	const body = line(large);
	const bytes = Buffer.concat([prefix, body, ...["d", "e", "f"].map(id => line(user(id)))]);
	const split = prefix.length + body.indexOf(Buffer.from("界")) + 1;
	const chunks = [
		bytes.subarray(0, split),
		bytes.subarray(split, split + 31_000),
		bytes.subarray(split + 31_000, split + 90_000),
		bytes.subarray(split + 90_000),
	];
	const batches: Batch[] = [];
	const seen: string[] = [];
	let largeBatch: Batch | undefined;
	const options = { chunks, onParseBatch: (...batch: Batch) => batches.push(batch) };
	await visitEntriesFromFileStream(
		"unused",
		entry => {
			seen.push(entry.id);
			if (entry.id === "large") {
				expect(entry).toEqual(large);
				largeBatch = batches.at(-1);
			}
		},
		options,
	);
	expect(seen).toEqual(["journal", "a", "b", "c", "large", "d", "e", "f"]);
	expect(largeBatch).toBeDefined();
	const [start, end, values] = largeBatch!;
	expect(start).toBe(prefix.length);
	expect(values).toBe(1);
	expect(end).toBeGreaterThanOrEqual(prefix.length + body.length - 1);
	expect(end).toBeLessThanOrEqual(prefix.length + body.length);
	let previousEnd = 0;
	for (const [batchStart, batchEnd] of batches) {
		expect(batchStart).toBeGreaterThanOrEqual(previousEnd);
		expect(bytes.subarray(previousEnd, batchStart).toString().trim()).toBe("");
		previousEnd = batchEnd;
	}
});

it("does not credit uncooled entries that share a batch with a compaction", async () => {
	const before = Array.from({ length: 10 }, (_, i) => user(`e${i}`));
	const retained = user("kept");
	const compact = {
		type: "compaction",
		id: "compact",
		parentId: "kept",
		timestamp,
		firstKeptEntryId: "kept",
		summary: "summary",
		tokensBefore: 1,
	};
	const after = Array.from({ length: 10 }, (_, i) => user(`x${i + 1}`));
	const extras = Array.from({ length: 30 }, (_, i) => user(`p${i}`, "X".repeat(64 * 1024)));
	const chunk = Buffer.concat([header, ...before, retained, compact, ...after, ...extras].map(line));
	// Look up the class at runtime so the test file loads before the byte counter exists.
	const count = coldPolicy.UncooledByteCount ? new coldPolicy.UncooledByteCount() : undefined;
	let batch: Batch | undefined;
	const selected = new Map<string, Batch | undefined>();
	let cooled = 0;
	let uncooled = -1;
	const options = {
		chunks: [chunk],
		onParseBatch: (...next: Batch) => {
			batch = next;
			count?.noteBatch(...next);
		},
	};
	await visitEntriesFromFileStream(
		"unused",
		entry => {
			if (entry.type === "session") return;
			count?.notePushed();
			if (entry.id === "e9" || entry.id === "kept" || entry.id === "compact" || entry.id === "x10") {
				selected.set(entry.id, batch);
			}
			if (entry.id === "compact") cooled = before.length;
			if (entry.id === "x10") uncooled = count?.uncooled(cooled) ?? -1;
		},
		options,
	);
	const shared = selected.get("e9");
	expect(shared?.[2]).toBeGreaterThan(1);
	for (const id of ["kept", "compact", "x10"]) expect(selected.get(id)).toBe(shared);
	const required = [retained, compact, ...after].reduce((bytes, entry) => bytes + line(entry).length, 0);
	expect(uncooled).toBeGreaterThanOrEqual(required);
});
