import {
	IndexedSessionStorage,
	type SessionStorageBackend,
	type SessionStorageIndexEntry,
} from "@oh-my-pi/pi-coding-agent/session/indexed-session-storage";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import { SessionWriteConflictError } from "@oh-my-pi/pi-coding-agent/session/session-storage";

const unused = async (): Promise<never> => {
	throw new Error("Storage operation is not used by startup write tests.");
};

/** Injectable backing service behind the real indexed-storage queue and writer. */
export class FakeStartupBackend implements SessionStorageBackend {
	readonly files = new Map<string, string>();
	failAppends = 0;
	failWrites = 0;
	holdNextAppend: PromiseWithResolvers<void> | undefined;
	holdNextWrite: PromiseWithResolvers<void> | undefined;
	appendStarted = Promise.withResolvers<void>();
	writeStarted = Promise.withResolvers<void>();

	async init(): Promise<void> {}

	async loadIndex(): Promise<SessionStorageIndexEntry[]> {
		return [];
	}

	async readFull(file: string): Promise<string | null> {
		return this.files.get(file) ?? null;
	}

	async append(file: string, text: string): Promise<void> {
		const gate = this.holdNextAppend;
		this.holdNextAppend = undefined;
		this.appendStarted.resolve();
		if (gate) await gate.promise;
		if (this.failAppends > 0) {
			this.failAppends--;
			throw new Error("Transient startup backing append failure");
		}
		this.files.set(file, (this.files.get(file) ?? "") + text);
	}

	async writeFull(file: string, text: string, _mtimeMs: number, _title?: unknown, expectedSize?: number | null) {
		const gate = this.holdNextWrite;
		this.holdNextWrite = undefined;
		this.writeStarted.resolve();
		if (gate) await gate.promise;
		if (this.failWrites > 0) {
			this.failWrites--;
			throw new Error("Transient startup backing rewrite failure");
		}
		const previous = this.files.get(file);
		const actualSize = previous === undefined ? null : Buffer.byteLength(previous, "utf8");
		if (expectedSize !== undefined && actualSize !== expectedSize) {
			throw new SessionWriteConflictError(file, expectedSize, actualSize);
		}
		this.files.set(file, text);
	}

	readSlices = unused;
	updateSessionTitle = unused;
	truncate = unused;
	remove = unused;
	move = unused;
}

export async function indexedStartupManager(cwd: string, materialize = true) {
	const backend = new FakeStartupBackend();
	const storage = new IndexedSessionStorage(backend);
	await storage.initialize();
	const manager = SessionManager.create(cwd, `${cwd}/sessions`, storage);
	if (materialize) await manager.ensureOnDisk();
	return { backend, storage, manager };
}
