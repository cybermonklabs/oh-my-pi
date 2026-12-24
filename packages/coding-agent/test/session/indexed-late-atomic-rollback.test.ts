// F1 late-rollback repro: `writeTextAtomic`'s failure path awaits `backend.readFull` outside the
// path queue. A sync write B committing while that readback is parked must stay durable: the old
// frame must not restore the pre-A snapshot, and `statSync` must describe B.
import { describe, expect, it } from "bun:test";
import {
	IndexedSessionStorage,
	type SessionStorageBackend,
	type SessionStorageChunk,
	type SessionStorageFullRead,
	type SessionStorageIndexEntry,
	type SessionStorageReadTitle,
} from "@oh-my-pi/pi-coding-agent/session/indexed-session-storage";
import { type SessionTitleUpdate, serializeTitleSlot } from "@oh-my-pi/pi-coding-agent/session/session-title-slot";

const byteLength = (text: string) => Buffer.byteLength(text, "utf8");

/** Backend with gated read-back, refused writes, and committed writes whose acknowledgement is lost. */
class GatedBackend implements SessionStorageBackend {
	readonly files = new Map<string, string>();
	readonly titles = new Map<string, SessionTitleUpdate>();
	failWrites = 0;
	storeThenFail = 0;
	titleAfterStore: SessionTitleUpdate | undefined;
	gateReadFull = false;
	readonly writeFullAttempted = Promise.withResolvers<void>();
	readonly readFullGated = Promise.withResolvers<void>();
	readonly #readGate = Promise.withResolvers<void>();

	async init(): Promise<void> {}
	async loadIndex(): Promise<SessionStorageIndexEntry[]> {
		return [...this.files].map(([path, content]) => ({ path, size: byteLength(content), mtimeMs: 0 }));
	}
	async readFull(path: string): Promise<SessionStorageFullRead | null> {
		if (this.gateReadFull) {
			this.readFullGated.resolve();
			await this.#readGate.promise;
		}
		const text = this.files.get(path);
		return text === undefined ? null : { text, title: this.titles.get(path) };
	}
	releaseReadFull(): void {
		this.#readGate.resolve();
	}
	async readSlices(path: string, prefix: number, suffix: number): Promise<[string, string, SessionStorageReadTitle]> {
		const bytes = Buffer.from(this.files.get(path) ?? "");
		return [
			bytes.subarray(0, prefix).toString(),
			suffix > 0 ? bytes.subarray(-suffix).toString() : "",
			this.titles.get(path),
		];
	}
	async writeFull(
		path: string,
		content: string,
		_mtime: number,
		title?: SessionTitleUpdate,
		expectedSize?: number | null,
	): Promise<void> {
		this.writeFullAttempted.resolve();
		if (this.failWrites > 0) {
			this.failWrites--;
			throw new Error("transient backend write failure");
		}
		if (expectedSize !== undefined) {
			const current = this.files.get(path);
			const actual = current === undefined ? null : byteLength(current);
			if (actual !== expectedSize) {
				throw new Error(`backend conflict for ${path}: expected ${expectedSize}, found ${actual}`);
			}
		}
		this.files.set(path, content);
		if (title) this.titles.set(path, title);
		else this.titles.delete(path);
		if (this.storeThenFail > 0) {
			this.storeThenFail--;
			if (this.titleAfterStore) this.titles.set(path, this.titleAfterStore);
			throw new Error("the stored write's answer was lost");
		}
	}
	async append(path: string, line: string): Promise<void> {
		this.files.set(path, (this.files.get(path) ?? "") + line);
	}
	async updateSessionTitle(path: string, title: SessionTitleUpdate): Promise<void> {
		this.titles.set(path, title);
	}
	async truncate(path: string): Promise<void> {
		this.files.set(path, "");
		this.titles.delete(path);
	}
	async remove(paths: string[]): Promise<void> {
		for (const path of paths) {
			this.files.delete(path);
			this.titles.delete(path);
		}
	}
	async move(src: string, dst: string): Promise<void> {
		const content = this.files.get(src);
		if (content === undefined) throw new Error(`ENOENT: ${src}`);
		const title = this.titles.get(src);
		this.files.delete(src);
		this.titles.delete(src);
		this.files.set(dst, content);
		if (title) this.titles.set(dst, title);
		else this.titles.delete(dst);
	}
}

// A backend without writeFullStream takes a rewrite's lines as one string and confirms it with readFull, so only
// a streamed write reaches the read-back that digests the stored chunks.
class ChunkedGatedBackend extends GatedBackend {
	async writeFullStream(
		path: string,
		chunks: AsyncIterable<Uint8Array>,
		_byteLength: number,
		mtimeMs: number,
		title?: SessionTitleUpdate,
		expectedSize?: number | null,
	): Promise<void> {
		const parts: Uint8Array[] = [];
		for await (const chunk of chunks) parts.push(chunk);
		await this.writeFull(path, Buffer.concat(parts).toString("utf8"), mtimeMs, title, expectedSize);
	}

	async *readChunks(path: string, fromByte: number, maxBytes?: number): AsyncGenerator<SessionStorageChunk> {
		const text = this.files.get(path);
		if (text === undefined) throw Object.assign(new Error(`ENOENT: ${path}`), { code: "ENOENT" });
		yield { title: this.titles.get(path) };
		const end = maxBytes === undefined ? undefined : fromByte + maxBytes;
		const bytes = Buffer.from(text, "utf8").subarray(fromByte, end);
		for (let at = 0; at < bytes.byteLength; at += 7) yield bytes.subarray(at, at + 7);
	}
}

describe("late atomic rollback preserves a newer durable write", () => {
	it("keeps B durable when A's gated readback settles after B commits", async () => {
		const backend = new GatedBackend();
		const storage = new IndexedSessionStorage(backend);
		await storage.initialize();
		const path = "session.jsonl";
		const base = "base-line\n";
		storage.writeTextSync(path, base);
		await storage.drain();
		const baseSize = Buffer.byteLength(base, "utf8");

		backend.failWrites = 1;
		backend.gateReadFull = true;
		// Never rejects, so the case waits for the write however it ends, after its read-back is let through.
		const outcome = storage.writeTextAtomic(path, "atomic-A-body\n", { expectedSize: baseSize }).then(
			() => "landed",
			(err: unknown) => (err instanceof Error ? err.message : String(err)),
		);
		const bBody = "B-replacement-with-a-different-size\n";
		try {
			await backend.writeFullAttempted.promise;
			await backend.readFullGated.promise;
			storage.writeTextSync(path, bBody);
			await storage.confirmWrites(path);
		} finally {
			backend.releaseReadFull();
		}
		expect(await outcome).toBe("transient backend write failure");

		const bSize = Buffer.byteLength(bBody, "utf8");
		expect(backend.files.get(path)).toBe(bBody);
		expect(storage.statSync(path).size).toBe(bSize);
		storage.writeTextSync(path, "C\n", { expectedSize: bSize });
	}, 10_000);
});

describe("a failed atomic publish's read-back compares the stored bytes, not the title over them", () => {
	// If this regresses, an atomic rewrite whose answer is lost after it stored its body (a dropped connection)
	// counts as failed whenever the session's title metadata differs from the title slot the body carries (another
	// store renamed the session meanwhile): the index rolls back to the old size, and the next guarded write of the
	// session is refused as a conflict with what is stored.
	const BODY_LINES = [
		serializeTitleSlot({ title: "Title in the body", source: "auto", updatedAt: "2026-11-01T00:00:00.000Z" }),
		`${JSON.stringify({ type: "session", version: 3, id: "rollback", timestamp: "t0", cwd: "/cwd" })}\n`,
		`${JSON.stringify({ type: "custom", customType: "pad", id: "p", parentId: null, data: "x".repeat(300) })}\n`,
	];
	const RENAMED: SessionTitleUpdate = {
		title: "Renamed by a peer",
		source: "user",
		updatedAt: "2026-11-02T00:00:00.000Z",
	};

	for (const { how, Backend, lines } of [
		{ how: "writeTextAtomic, compared whole", Backend: GatedBackend, lines: false },
		{ how: "writeLinesAtomic, compared by its streamed digest", Backend: ChunkedGatedBackend, lines: true },
	]) {
		it(`keeps the stored body of ${how}, when the session was renamed right after it stored`, async () => {
			const backend = new Backend();
			const storage = new IndexedSessionStorage(backend);
			await storage.initialize();
			const path = "titled.jsonl";
			const base = "base-line\n";
			await storage.writeText(path, base);
			const body = BODY_LINES.join("");

			backend.storeThenFail = 1;
			backend.titleAfterStore = RENAMED;
			const expectedSize = Buffer.byteLength(base);
			const published = lines
				? storage.writeLinesAtomic(path, BODY_LINES, { expectedSize })
				: storage.writeTextAtomic(path, body, { expectedSize });
			const outcome = await published.then(
				() => "landed",
				(err: unknown) => `failed: ${err instanceof Error ? err.message : String(err)}`,
			);

			const size = Buffer.byteLength(body);
			expect({
				outcome,
				stored: backend.files.get(path) === body,
				size: storage.statSync(path).size,
				// Every reader lays the peer's title over the stored body.
				title: (await storage.readText(path)).slice(0, serializeTitleSlot(RENAMED).length),
			}).toEqual({ outcome: "landed", stored: true, size, title: serializeTitleSlot(RENAMED) });
			storage.writeTextSync(path, "next\n", { expectedSize: size });
			await storage.drain();
			expect(backend.files.get(path)).toBe("next\n");
		}, 10_000);
	}
});
