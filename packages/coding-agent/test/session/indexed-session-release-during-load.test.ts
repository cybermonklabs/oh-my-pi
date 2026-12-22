/**
 * A key-only scope released while a read of the store is in flight, after a write of that path landed here during the
 * read. The read cannot describe that write, so the storage keeps the path's entry until the read has recorded what it
 * loaded, and lets the key go then, unless the read loaded the path's directory. Evicting at the release, before the
 * first load of the directory recorded it, left the directory loaded without the stored file: the store answered the
 * file absent, a listing left it out, and the orphaned-backup restore that a listing or a lookup runs on the directory
 * renamed an older backup over it. With no write during the read, the release lets the key go at once, and the
 * directory the read loads answers for the file.
 */
import { expect, it } from "bun:test";
import * as path from "node:path";
import {
	IndexedSessionStorage,
	type SessionStorageBackendScope,
	type SessionStorageIndexEntry,
} from "@oh-my-pi/pi-coding-agent/session/indexed-session-storage";
import { recoverOrphanedBackups } from "@oh-my-pi/pi-coding-agent/session/session-listing";
import { SessionIndexScopeError } from "@oh-my-pi/pi-coding-agent/session/session-storage-errors";
import { MemoryBackend } from "../helpers/memory-session-backend";

const HEADER = '{"type":"session","id":"c"}\n';
const LAST = `${HEADER}{"last":true}\n`;

/**
 * A {@link MemoryBackend} that reads scopes, as SQL storage does, and can hold its next index read once it has read
 * its rows.
 */
class HeldRangeBackend extends MemoryBackend {
	readonly scopeReads = "range" as const;
	#held: Promise<void> | undefined;

	/** Hold the next index read, after it has read its rows, until the returned function runs. */
	holdNextIndexRead(): () => void {
		const release = Promise.withResolvers<void>();
		this.#held = release.promise;
		return () => release.resolve();
	}

	override async loadIndex(scope?: SessionStorageBackendScope): Promise<Iterable<SessionStorageIndexEntry>> {
		const rows = [...this.sessions]
			.filter(([file]) => !scope || scope.paths.includes(file) || scope.dirs.some(prefix => file.startsWith(prefix)))
			.map(([file, text]) => ({ path: file, size: Buffer.byteLength(text), mtimeMs: 0 }));
		const held = this.#held;
		this.#held = undefined;
		await held;
		return rows;
	}
}

async function opened(): Promise<{ backend: HeldRangeBackend; storage: IndexedSessionStorage }> {
	const backend = new HeldRangeBackend();
	const storage = new IndexedSessionStorage(backend);
	await storage.initialize();
	return { backend, storage };
}

it("a release during the first load of the path's directory, after a write landed, keeps the stored file present, listed and safe from the backup restore", async () => {
	const { backend, storage } = await opened();
	const dir = path.resolve("/sessions/parent/sub");
	const file = path.join(dir, "Child.jsonl");
	// An orphaned backup of an older copy: the restore renames it over the primary only when the primary is absent.
	const backup = `${file}.1.bak`;
	await storage.writeText(backup, HEADER);
	await storage.writeText(file, HEADER);
	storage.holdPath(file);
	const release = backend.holdNextIndexRead();
	const loading = storage.refresh({ dirs: [dir] });
	await storage.writeText(file, LAST);
	await storage.drain();
	storage.releasePath(file);
	release();
	await loading;
	const answers = { existsSync: storage.existsSync(file), listed: storage.listFilesSync(dir, "*.jsonl") };
	await recoverOrphanedBackups(dir, storage);
	await storage.drain();
	expect(answers).toEqual({ existsSync: true, listed: [file] });
	expect({ stored: backend.sessions.get(file), backupKept: backend.sessions.has(backup) }).toEqual({
		stored: LAST,
		backupKept: true,
	});
});

it("a release during the first load of the path's directory, with no write meanwhile, keeps the stored file present and listed", async () => {
	const { backend, storage } = await opened();
	const dir = path.resolve("/sessions/parent/sub");
	const file = path.join(dir, "Child.jsonl");
	await storage.writeText(file, HEADER);
	storage.holdPath(file);
	const release = backend.holdNextIndexRead();
	const loading = storage.refresh({ dirs: [dir] });
	await storage.drain();
	storage.releasePath(file);
	release();
	await loading;
	const answers = {
		stored: backend.sessions.has(file),
		isLoaded: storage.isLoaded(file),
		existsSync: storage.existsSync(file),
		listed: storage.listFilesSync(dir, "*.jsonl"),
	};
	console.log("RELEASE_DURING_LOAD", false, JSON.stringify(answers));
	expect(answers.stored).toBe(true);
	expect(answers.existsSync).toBe(true);
	expect(answers.listed).toEqual([file]);
});

it("a release a read in flight held back lets the key-only path go once that read lands", async () => {
	const { backend, storage } = await opened();
	const file = path.resolve("/sessions/other/Child.jsonl");
	await storage.writeText(file, HEADER);
	storage.holdPath(file);
	const release = backend.holdNextIndexRead();
	// A load of another directory covers nothing of `file`, but `file` changes here while it reads.
	const loading = storage.refresh({ dirs: [path.resolve("/sessions/role")] });
	await storage.writeText(file, LAST);
	await storage.drain();
	storage.releasePath(file);
	release();
	await loading;
	expect(storage.isLoaded(file)).toBe(false);
	expect(() => storage.existsSync(file)).toThrow(SessionIndexScopeError);
	expect(await storage.exists(file)).toBe(true);
	expect(backend.sessions.get(file)).toBe(LAST);
});
