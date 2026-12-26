import { describe, expect, test } from "bun:test";
import { stringifyJsonIteratively } from "@oh-my-pi/pi-utils";
import { writeBase64Json } from "../src/export/html/payload";
import { nestedChain } from "../../ai/test/helpers/deep-nesting";

/**
 * Contract: the streamed `#session-data` payload decodes exactly like the
 * monolithic `base64(JSON.stringify(...))` the viewer used to receive, whatever
 * the chunk boundaries split (multi-byte UTF-8, 3-byte base64 groups).
 */
async function streamed(value: unknown, chunkBytes?: number): Promise<string> {
	const chunks: string[] = [];
	await writeBase64Json(value, { write: chunk => chunks.push(chunk) }, chunkBytes);
	return chunks.join("");
}

const nullProto = Object.assign(Object.create(null), { z: 1, a: "é" });

const session = {
	header: { type: "session", id: "s", title: "naïve — 日本語 🧪" },
	entries: [
		{ id: "1", message: { role: "user", content: [{ type: "text", text: "€uro 😀😀 ok" }], extra: undefined } },
		{ id: "2", sparse: [1, undefined, () => 0, Symbol("x"), null], when: new Date(0), proto: nullProto },
		{ id: "3", deep: { a: { b: { c: { d: ["😀", "ü"] } } } }, empty: {}, none: [] },
	],
	leafId: null,
	skipped: undefined,
	subSessions: { "A/B": { entries: [{ id: "x", text: "𝄞".repeat(5) }], parent: "A" } },
};

describe("writeBase64Json", () => {
	test("matches base64 of JSON.stringify across every chunk alignment", async () => {
		const expected = Buffer.from(JSON.stringify(session)).toBase64();
		for (let chunkBytes = 6; chunkBytes <= 14; chunkBytes++) {
			expect(await streamed(session, chunkBytes)).toBe(expected);
		}
		expect(await streamed(session)).toBe(expected);
	});

	test("writes bounded chunks before reading later transcript bodies", async () => {
		const chunkBytes = 96;
		const chunks: string[] = [];
		const writesAtRead: number[] = [];
		const text = "😀é".repeat(256);
		const entries = ["first", "second", "third"].map(id => ({
			id,
			get message() {
				writesAtRead.push(chunks.length);
				return { role: "user", content: [{ type: "text", text }] };
			},
		}));

		await writeBase64Json(
			{ header: null, entries, leafId: "third" },
			{
				write(chunk) {
					expect(Buffer.from(chunk, "base64").byteLength).toBeLessThanOrEqual(chunkBytes);
					expect(chunk.length).toBeLessThanOrEqual(128);
					chunks.push(chunk);
				},
			},
			chunkBytes,
		);

		expect(writesAtRead).toHaveLength(3);
		expect(writesAtRead[1]!).toBeGreaterThan(writesAtRead[0]!);
		expect(writesAtRead[2]!).toBeGreaterThan(writesAtRead[1]!);
		expect(JSON.parse(Buffer.from(chunks.join(""), "base64").toString("utf8"))).toEqual({
			header: null,
			entries: ["first", "second", "third"].map(id => ({
				id,
				message: { role: "user", content: [{ type: "text", text }] },
			})),
			leafId: "third",
		});
	});

	test("prepares each registered transcript entry only after earlier entries write chunks", async () => {
		const chunkBytes = 96;
		const chunks: string[] = [];
		const writesAtPrepare: number[] = [];
		const preparedIds: string[] = [];
		const payload = "x".repeat(400);
		const entries = [{ id: "e1" }, { id: "e2" }, { id: "e3" }];
		const childEntries = [{ id: "c1" }, { id: "c2" }];
		const unrelated = [{ id: "untouched" }];

		await writeBase64Json(
			{
				header: null,
				entries,
				leafId: "e3",
				details: { entries: unrelated },
				subSessions: { Child: { entries: childEntries } },
			},
			{ write: chunk => chunks.push(chunk) },
			chunkBytes,
			{
				arrays: new Set<readonly unknown[]>([entries, childEntries]),
				async prepare(entry) {
					const item = entry as { id: string };
					writesAtPrepare.push(chunks.length);
					preparedIds.push(item.id);
					return { ...item, body: `${item.id}:${payload}` };
				},
			},
		);

		expect(preparedIds).toEqual(["e1", "e2", "e3", "c1", "c2"]);
		for (let i = 1; i < writesAtPrepare.length; i++) {
			expect(writesAtPrepare[i]!).toBeGreaterThan(writesAtPrepare[i - 1]!);
		}
		const decoded = JSON.parse(Buffer.from(chunks.join(""), "base64").toString("utf8")) as {
			entries: Array<{ id: string; body: string }>;
			details: { entries: Array<{ id: string; body?: string }> };
			subSessions: { Child: { entries: Array<{ id: string; body: string }> } };
		};
		expect(decoded.entries.map(item => item.body)).toEqual([`e1:${payload}`, `e2:${payload}`, `e3:${payload}`]);
		expect(decoded.subSessions.Child.entries.map(item => item.body)).toEqual([`c1:${payload}`, `c2:${payload}`]);
		expect(decoded.details.entries).toEqual([{ id: "untouched" }]);
		expect(entries).toEqual([{ id: "e1" }, { id: "e2" }, { id: "e3" }]);
	});

	test("rejects an unsupported JSON value instead of publishing a successful payload", async () => {
		await expect(streamed({ entries: [{ value: 1n }] }, 96)).rejects.toThrow(TypeError);
	});

	// A tool returns any JSON, and a transcript line holds it as deep as `JSON.parse` reads (400,000 levels).
	test("writes an entry nested 50,000 levels, past where JSON.stringify stops", async () => {
		const details = nestedChain({ leaf: "bottom" });
		const deep = { header: null, entries: [{ id: "1", message: { role: "toolResult", details } }], leafId: "1" };
		expect(await streamed(deep)).toBe(Buffer.from(stringifyJsonIteratively(deep)!).toBase64());
	}, 20_000);
});
