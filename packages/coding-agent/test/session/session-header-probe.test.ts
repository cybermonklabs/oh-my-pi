import { describe, expect, it } from "bun:test";
import * as path from "node:path";
import { CURRENT_SESSION_VERSION, type SessionHeader } from "@oh-my-pi/pi-coding-agent/session/session-entries";
import { loadSessionFile, probeSessionFile } from "@oh-my-pi/pi-coding-agent/session/session-loader";
import { FileSessionStorage } from "@oh-my-pi/pi-coding-agent/session/session-storage";
import { serializeTitleSlot } from "@oh-my-pi/pi-coding-agent/session/session-title-slot";
import { TempDir } from "@oh-my-pi/pi-utils";

const TIMESTAMP = "2026-01-01T00:00:00.000Z";
const STREAMED_BYTES = 8 * 1024 * 1024;

/** File storage that records each read it serves. */
class CountingStorage extends FileSessionStorage {
	readonly reads: string[] = [];

	override readTextSlices(file: string, prefixBytes: number, suffixBytes: number): Promise<[string, string]> {
		this.reads.push(`readTextSlices(${prefixBytes}, ${suffixBytes})`);
		return super.readTextSlices(file, prefixBytes, suffixBytes);
	}

	override readChunks(file: string, fromByte?: number): AsyncIterable<Uint8Array> {
		this.reads.push("readChunks");
		return super.readChunks(file, fromByte);
	}

	override readText(file: string): Promise<string> {
		this.reads.push("readText");
		return super.readText(file);
	}
}

/** A session file of at least `bytes` bytes: a title slot, `header`, then 64 KiB messages. */
async function writeSession(dir: string, bytes: number, header: Partial<SessionHeader> = {}): Promise<string> {
	const file = path.join(dir, "session.jsonl");
	const lines = [
		serializeTitleSlot({ title: "Probe title", source: "user", updatedAt: TIMESTAMP }),
		`${JSON.stringify({ type: "session", version: CURRENT_SESSION_VERSION, id: "probe", timestamp: TIMESTAMP, cwd: dir, ...header })}\n`,
	];
	const body = "x".repeat(64 * 1024);
	let size = lines.reduce((total, line) => total + Buffer.byteLength(line, "utf8"), 0);
	for (let index = 0; size < bytes; index++) {
		const message = { role: "user", content: body, timestamp: index };
		const parentId = index === 0 ? null : `m${index - 1}`;
		const line = `${JSON.stringify({ type: "message", id: `m${index}`, parentId, timestamp: TIMESTAMP, message })}\n`;
		lines.push(line);
		size += Buffer.byteLength(line, "utf8");
	}
	await Bun.write(file, lines.join(""));
	return file;
}

describe("probeSessionFile", () => {
	it("reads the header of a session of 8 MiB or more from one 4 KiB slice", async () => {
		using dir = TempDir.createSync("@omp-header-probe-");
		const file = await writeSession(dir.path(), STREAMED_BYTES);
		const storage = new CountingStorage();

		const probed = await probeSessionFile(file, storage);

		expect(storage.reads).toEqual(["readTextSlices(4096, 0)"]);
		expect(probed.loaded).toBeUndefined();
		const full = await loadSessionFile(file, new FileSessionStorage());
		expect(probed.header).toEqual(full.entries[0] as SessionHeader);
		expect(probed.header).toMatchObject({ id: "probe", title: "Probe title", titleSource: "user" });
	});

	it("keeps the one full read of a smaller session", async () => {
		using dir = TempDir.createSync("@omp-header-probe-");
		const file = await writeSession(dir.path(), 1024 * 1024);
		const storage = new CountingStorage();

		const probed = await probeSessionFile(file, storage);

		expect(storage.reads).toEqual(["readText"]);
		expect(probed.loaded?.entries.length).toBeGreaterThan(1);
		expect(probed.header).toEqual(probed.loaded?.entries[0] as SessionHeader);
	});

	it("streams a header that runs past the slice", async () => {
		using dir = TempDir.createSync("@omp-header-probe-");
		const previousSessionFiles = Array.from({ length: 200 }, (_, index) => `/sessions/older/${index}.jsonl`);
		const file = await writeSession(dir.path(), STREAMED_BYTES, { previousSessionFiles });
		const storage = new CountingStorage();

		const probed = await probeSessionFile(file, storage);

		expect(storage.reads).toEqual(["readTextSlices(4096, 0)", "readChunks"]);
		const full = await loadSessionFile(file, new FileSessionStorage());
		expect(probed.header).toEqual(full.entries[0] as SessionHeader);
		expect(probed.header?.previousSessionFiles).toEqual(previousSessionFiles);
	});
});
