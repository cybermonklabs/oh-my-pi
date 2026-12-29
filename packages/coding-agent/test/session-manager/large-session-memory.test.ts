import { afterEach, describe, expect, it } from "bun:test";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { getBundledModel } from "@oh-my-pi/pi-catalog/models";
import { listSessions } from "@oh-my-pi/pi-coding-agent/session/session-listing";
import { loadEntriesFromFile } from "@oh-my-pi/pi-coding-agent/session/session-loader";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import {
	FileSessionStorage,
	MemorySessionStorage,
	type WriteTextAtomicOptions,
} from "@oh-my-pi/pi-coding-agent/session/session-storage";
import * as snapcompact from "@oh-my-pi/snapcompact";

class CountingMemorySessionStorage extends MemorySessionStorage {
	writeTextSyncCalls = 0;
	override writeTextSync(filePath: string, content: string): void {
		this.writeTextSyncCalls++;
		super.writeTextSync(filePath, content);
	}
}

/** Bytes per chunk the streaming storage below serves; not a multiple of any UTF-8 sequence length. */
const STORED_CHUNK_BYTES = 65_537;

/**
 * In-memory storage that serves stored bytes in chunks and can lose a publish's
 * acknowledgement after the body landed, optionally landing a different body of
 * the same length.
 */
class StreamingAcknowledgementLossStorage extends MemorySessionStorage {
	failNextPublish = false;
	corruptNextPublishedBody = false;
	readTextCalls = 0;
	chunksServed = 0;

	override async writeTextAtomic(path: string, content: string, options?: WriteTextAtomicOptions): Promise<void> {
		await super.writeTextAtomic(path, content, options);
		if (!this.failNextPublish) return;
		if (this.corruptNextPublishedBody) {
			const index = content.lastIndexOf("a");
			await super.writeText(path, `${content.slice(0, index)}b${content.slice(index + 1)}`);
		}
		throw new Error("simulated acknowledgement loss");
	}

	override readText(path: string): Promise<string> {
		this.readTextCalls++;
		if (this.failNextPublish) return Promise.reject(new Error("full read would materialize the session"));
		return super.readText(path);
	}

	/** Both views read the stored text, which holds its own title; the stored view takes a limit. */
	async *readChunks(path: string, fromByte = 0, view?: "stored", maxBytes?: number): AsyncGenerator<Uint8Array> {
		const end = view === "stored" && maxBytes !== undefined ? fromByte + maxBytes : undefined;
		const bytes = new TextEncoder().encode(super.readTextSync(path)).subarray(fromByte, end);
		for (let offset = 0; offset < bytes.length; offset += STORED_CHUNK_BYTES) {
			this.chunksServed++;
			yield bytes.subarray(offset, offset + STORED_CHUNK_BYTES);
		}
	}
}

const model = getBundledModel("anthropic", "claude-sonnet-4-5")!;
const assistant = (text: string) => ({
	role: "assistant" as const,
	content: [{ type: "text" as const, text }],
	api: model.api,
	provider: model.provider,
	model: model.id,
	usage: {
		input: 1,
		output: 1,
		cacheRead: 0,
		cacheWrite: 0,
		totalTokens: 2,
		cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
	},
	stopReason: "stop" as const,
	timestamp: 2,
});
const jsonl = (entries: object[]) => entries.map(e => `${JSON.stringify(e)}\n`).join("");
const ts = (s: number) => `2026-01-01T00:00:0${s}.000Z`;
const compaction = (id: string, parentId: string, summary: string, extra: object = {}) => ({
	type: "compaction",
	id,
	parentId,
	timestamp: ts(2),
	summary,
	firstKeptEntryId: parentId,
	tokensBefore: 1000,
	...extra,
});

function memorySession() {
	const storage = new CountingMemorySessionStorage();
	const session = SessionManager.create("/work", "/sessions", storage);
	const rootId = session.appendMessage({ role: "user", content: "hello", timestamp: 1 });
	session.appendMessage(assistant("hi"));
	return { storage, session, rootId };
}

function matchingCrc32Suffix(prefix: Uint8Array, targetCrc: number): Uint8Array {
	const prefixCrc = Bun.hash.crc32(prefix);
	const zeroSuffix = new Uint8Array(4);
	const zeroCrc = Bun.hash.crc32(zeroSuffix, prefixCrc) >>> 0;
	const targetDelta = (targetCrc ^ zeroCrc) >>> 0;
	const rows = Array.from({ length: 32 }, (_, outputBit) => {
		let coefficients = 0;
		for (let inputBit = 0; inputBit < 32; inputBit++) {
			const probe = new Uint8Array(4);
			probe[inputBit >>> 3] = 1 << (inputBit & 7);
			const effect = (Bun.hash.crc32(probe, prefixCrc) ^ zeroCrc) >>> 0;
			coefficients |= ((effect >>> outputBit) & 1) << inputBit;
		}
		return { coefficients: coefficients >>> 0, result: (targetDelta >>> outputBit) & 1 };
	});

	for (let column = 0; column < 32; column++) {
		const pivot = rows.findIndex((row, rowIndex) => rowIndex >= column && ((row.coefficients >>> column) & 1) === 1);
		if (pivot === -1) throw new Error("Expected CRC32 suffix matrix to be invertible");
		[rows[column], rows[pivot]] = [rows[pivot]!, rows[column]!];
		for (let rowIndex = 0; rowIndex < rows.length; rowIndex++) {
			if (rowIndex === column || ((rows[rowIndex]!.coefficients >>> column) & 1) === 0) continue;
			rows[rowIndex]!.coefficients = (rows[rowIndex]!.coefficients ^ rows[column]!.coefficients) >>> 0;
			rows[rowIndex]!.result ^= rows[column]!.result;
		}
	}

	const suffix = new Uint8Array(4);
	for (let bit = 0; bit < 32; bit++) {
		if (rows[bit]!.result === 1) suffix[bit >>> 3] |= 1 << (bit & 7);
	}
	return suffix;
}

function sameLengthCrc32Collision(body: Uint8Array): Uint8Array {
	if (body.byteLength < 5) throw new Error("Expected enough bytes for a distinct CRC32 collision");
	const collision = Uint8Array.from(body);
	collision[0] ^= 1;
	collision.set(matchingCrc32Suffix(collision.subarray(0, -4), Bun.hash.crc32(body)), collision.byteLength - 4);
	if (
		collision.byteLength !== body.byteLength ||
		Bun.hash.crc32(collision) !== Bun.hash.crc32(body) ||
		collision.every((byte, index) => byte === body[index])
	) {
		throw new Error("Expected a different body with the same length and CRC32");
	}
	return collision;
}

const UTF8_BOM = Buffer.from([0xef, 0xbb, 0xbf]);

class AcknowledgementLossStorage extends FileSessionStorage {
	failNextPublish = false;
	corruptNextPublishedBody = false;
	prefixNextPublishedBodyWithBom = false;
	publishedCrcCollision = false;
	publishedBomPrefixedBody = false;
	readTextCalls = 0;

	override async writeLinesAtomic(
		path: string,
		lines: Iterable<string>,
		options?: WriteTextAtomicOptions,
	): Promise<void> {
		await super.writeLinesAtomic(path, lines, options);
		if (!this.failNextPublish) return;
		if (this.corruptNextPublishedBody) {
			const published = await fs.promises.readFile(path);
			const collision = sameLengthCrc32Collision(published);
			this.publishedCrcCollision =
				collision.byteLength === published.byteLength &&
				Bun.hash.crc32(collision) === Bun.hash.crc32(published) &&
				!collision.every((byte, index) => byte === published[index]);
			await fs.promises.writeFile(path, collision);
		}
		if (this.prefixNextPublishedBodyWithBom) {
			const published = await fs.promises.readFile(path);
			await fs.promises.writeFile(path, Buffer.concat([UTF8_BOM, published]));
			const persisted = await fs.promises.readFile(path);
			this.publishedBomPrefixedBody =
				persisted.subarray(0, UTF8_BOM.byteLength).equals(UTF8_BOM) &&
				persisted.subarray(UTF8_BOM.byteLength).equals(published);
		}
		throw new Error("simulated acknowledgement loss");
	}

	override async readText(path: string): Promise<string> {
		this.readTextCalls++;
		if (this.failNextPublish) throw new Error("full read would materialize the session");
		return super.readText(path);
	}
}

class UnreadableAfterFailedPublishStorage extends MemorySessionStorage {
	failNextPublish = false;

	override async writeTextAtomic(path: string, content: string, options?: WriteTextAtomicOptions): Promise<void> {
		if (!this.failNextPublish) return super.writeTextAtomic(path, content, options);
		throw new Error("simulated publish failure");
	}

	override readText(path: string): Promise<string> {
		if (this.failNextPublish) return Promise.reject(new Error("simulated readback failure"));
		return super.readText(path);
	}
}

describe("large session memory guards", () => {
	const tempDirs: string[] = [];
	afterEach(async () => {
		await Promise.all(tempDirs.splice(0).map(dir => fs.promises.rm(dir, { recursive: true, force: true })));
	});

	it("does not rewrite an already-current session during sync flush", () => {
		const { storage, session } = memorySession();
		storage.writeTextSyncCalls = 0;
		session.flushSync();
		expect(storage.writeTextSyncCalls).toBe(0);
	});

	it("keeps a published rewrite durable when its acknowledgment is lost without materializing the session", async () => {
		const dir = await fs.promises.mkdtemp(path.join(os.tmpdir(), "pi-rewrite-ack-loss-"));
		tempDirs.push(dir);
		const storage = new AcknowledgementLossStorage();
		const session = SessionManager.create(dir, path.join(dir, "sessions"), storage);
		await session.ensureOnDisk();
		// 1- to 4-byte UTF-8 code points spanning many 64 KiB comparison windows and stream chunks.
		session.appendMessage(assistant(`a${"aé中😀".repeat(20_000)}`));

		storage.failNextPublish = true;
		await expect(session.rewriteEntries()).resolves.toBeUndefined();

		expect(storage.readTextCalls).toBe(0);
		expect(session.captureState().onDisk).toBe(true);
		await session.close();
	});

	it("rejects a same-length CRC32 collision after an acknowledgement loss", async () => {
		const dir = await fs.promises.mkdtemp(path.join(os.tmpdir(), "pi-rewrite-ack-collision-"));
		tempDirs.push(dir);
		const storage = new AcknowledgementLossStorage();
		const session = SessionManager.create(dir, path.join(dir, "sessions"), storage);
		await session.ensureOnDisk();
		session.appendMessage(assistant("persisted before acknowledgement loss"));

		storage.failNextPublish = true;
		storage.corruptNextPublishedBody = true;
		await expect(session.rewriteEntries()).rejects.toThrow("simulated acknowledgement loss");

		expect(storage.publishedCrcCollision).toBe(true);
		expect(storage.readTextCalls).toBe(0);
	});

	it("rejects a byte-order-mark-prefixed body after an acknowledgement loss", async () => {
		const dir = await fs.promises.mkdtemp(path.join(os.tmpdir(), "pi-rewrite-ack-bom-"));
		tempDirs.push(dir);
		const storage = new AcknowledgementLossStorage();
		const session = SessionManager.create(dir, path.join(dir, "sessions"), storage);
		await session.ensureOnDisk();
		session.appendMessage(assistant("persisted before acknowledgement loss"));

		storage.failNextPublish = true;
		storage.prefixNextPublishedBodyWithBom = true;
		await expect(session.rewriteEntries()).rejects.toThrow("simulated acknowledgement loss");

		expect(storage.publishedBomPrefixedBody).toBe(true);
		expect(storage.readTextCalls).toBe(0);
	});

	it("reports the publish error when a failed acknowledgement cannot be read back", async () => {
		const storage = new UnreadableAfterFailedPublishStorage();
		const session = SessionManager.create("/work", "/sessions", storage);
		await session.ensureOnDisk();
		session.appendMessage(assistant("persisted before the failed publish"));

		storage.failNextPublish = true;
		await expect(session.rewriteEntries()).rejects.toThrow("simulated publish failure");
	});

	it("keeps a published rewrite durable when its acknowledgment is lost on a storage that streams, without reading its whole text", async () => {
		const storage = new StreamingAcknowledgementLossStorage();
		const session = SessionManager.create("/work", "/sessions", storage);
		await session.ensureOnDisk();
		session.appendMessage(assistant(`a${"aé中😀".repeat(20_000)}`));

		storage.failNextPublish = true;
		await expect(session.rewriteEntries()).resolves.toBeUndefined();

		expect(storage.chunksServed).toBeGreaterThan(1);
		expect(storage.readTextCalls).toBe(0);
		expect(session.captureState().onDisk).toBe(true);
		await session.close();
	});

	it("rejects a different body of the same length after an acknowledgement loss on a storage that streams", async () => {
		const storage = new StreamingAcknowledgementLossStorage();
		const session = SessionManager.create("/work", "/sessions", storage);
		await session.ensureOnDisk();
		session.appendMessage(assistant("persisted before acknowledgement loss"));

		storage.failNextPublish = true;
		storage.corruptNextPublishedBody = true;
		await expect(session.rewriteEntries()).rejects.toThrow("simulated acknowledgement loss");

		expect(storage.readTextCalls).toBe(0);
	});

	it("elides superseded compactions only in the forward transcript", async () => {
		const { storage, session, rootId } = memorySession();
		const firstSummary = `first-${"x".repeat(4096)}`;
		const secondSummary = `second-${"y".repeat(4096)}`;
		const archivedFrame = btoa("archived frame");
		const replacementHistory = [
			{ type: "message", role: "user", content: [{ type: "input_text", text: "Preserved user" }] },
		];
		const firstPreserve = {
			openaiRemoteCompaction: { provider: "openai", replacementHistory },
			[snapcompact.PRESERVE_KEY]: {
				frames: [{ data: archivedFrame, mimeType: "image/png", cols: 10, rows: 10, chars: 14 }],
				totalChars: 14,
				truncatedChars: 0,
				textHead: "archived",
				textTail: "frame",
			},
		};
		const firstId = session.appendCompaction(firstSummary, undefined, rootId, 1000, { preserveData: firstPreserve });
		const rewindId = session.appendMessage({ role: "user", content: "between compactions", timestamp: 3 });
		session.appendCompaction(secondSummary, undefined, rewindId, 2000);
		await session.flush();

		expect(session.getEntry(firstId)).toMatchObject({ summary: firstSummary, preserveData: firstPreserve });
		const superseded = session
			.buildSessionContext({ transcript: true })
			.messages.find(m => m.role === "compactionSummary");
		if (superseded?.role !== "compactionSummary") throw new Error("Expected superseded transcript compaction");
		expect(superseded.summary).toContain("Superseded compaction");
		expect((superseded.blocks ?? []).some(block => block.type === "image")).toBeFalse();

		session.branch(rewindId);
		const rewound = session.buildSessionContext().messages[0];
		if (rewound?.role !== "compactionSummary") throw new Error("Expected rewound compaction summary");
		expect(rewound.summary).toBe(firstSummary);
		expect(rewound.providerPayload).toEqual({
			type: "openaiResponsesHistory",
			provider: "openai",
			items: replacementHistory,
		});
		expect(rewound.blocks?.find(block => block.type === "image")).toMatchObject({ data: archivedFrame });

		const persisted = await storage.readText(session.getSessionFile()!);
		for (const s of [firstSummary, archivedFrame, secondSummary]) expect(persisted).toContain(s);
	});

	it("preserves sibling-branch compactions when a newer compaction lands on another branch", () => {
		const { session, rootId } = memorySession();
		const summaryA = `branch-a-${"x".repeat(1024)}`;
		const preserveA = { openaiRemoteCompaction: { provider: "anthropic", replacementHistory: [] } };
		const idA = session.appendCompaction(summaryA, undefined, rootId, 1000, { preserveData: preserveA });
		session.branch(rootId);
		session.appendMessage(assistant("branch B reply"));
		const summaryB = `branch-b-${"y".repeat(1024)}`;
		session.appendCompaction(summaryB, undefined, rootId, 1000);

		expect(session.getEntry(idA)).toMatchObject({ summary: summaryA, preserveData: preserveA });
		expect(session.getEntries().filter(e => e.type === "compaction" && e.summary === summaryB)).toHaveLength(1);
	});

	it("streams large session files without discarding historical or sibling-branch compactions", async () => {
		const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "omp-large-session-"));
		tempDirs.push(tempDir);
		const file = path.join(tempDir, "large.jsonl");
		const summaries = {
			ca: "branch-a",
			cb1: `old-${"x".repeat(5 * 1024 * 1024)}`,
			cb2: `latest-${"y".repeat(5 * 1024 * 1024)}`,
		};
		const preserveA = { openaiRemoteCompaction: { provider: "anthropic", replacementHistory: [] } };
		fs.writeFileSync(
			file,
			jsonl([
				{ type: "session", version: 3, id: "sess", timestamp: ts(0), cwd: tempDir },
				{
					type: "message",
					id: "u1",
					parentId: null,
					timestamp: ts(1),
					message: { role: "user", content: "hi", timestamp: 1 },
				},
				compaction("ca", "u1", summaries.ca, { preserveData: preserveA }),
				compaction("cb1", "u1", summaries.cb1, { preserveData: { stale: true } }),
				{ type: "message", id: "a1", parentId: "cb1", timestamp: ts(3), message: assistant("hello") },
				compaction("cb2", "a1", summaries.cb2),
			]),
		);

		const compactions = (await loadEntriesFromFile(file)).filter(e => e.type === "compaction");
		expect(
			compactions.map(c => [c.id, c.summary === summaries[c.id as keyof typeof summaries], c.preserveData]),
		).toEqual([
			["ca", true, preserveA],
			["cb1", true, { stale: true }],
			["cb2", true, undefined],
		]);
	});

	it("uses developer prefix text when a fork has no early user message", async () => {
		const storage = new MemorySessionStorage();
		storage.writeTextSync(
			"/sessions/project/fork.jsonl",
			jsonl([
				{ type: "session", version: 3, id: "fork", timestamp: ts(0), cwd: "/work" },
				{
					type: "message",
					id: "d1",
					parentId: null,
					timestamp: ts(1),
					message: { role: "developer", content: "Plan fork context", timestamp: 1 },
				},
			]),
		);
		const sessions = await listSessions("/sessions/project", storage);
		expect(sessions.map(s => s.firstMessage)).toEqual(["Plan fork context"]);
	});
});
