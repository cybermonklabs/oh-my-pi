import { AsyncLocalStorage } from "node:async_hooks";
import type {
	IndexedSessionStorage,
	SessionStorageBackend,
	SessionStorageIndexEntry,
} from "@oh-my-pi/pi-coding-agent/session/indexed-session-storage";
import type {
	FileSessionStorage,
	SessionStorageStat,
	SessionStorageWriter,
	SessionStorageWriteOptions,
	WriteTextAtomicOptions,
} from "@oh-my-pi/pi-coding-agent/session/session-storage";
import type { SessionTitleUpdate } from "@oh-my-pi/pi-coding-agent/session/session-title-slot";
import { isMissing } from "./evidence";
import { type ProbeRecord, ProbePublicationCancelled, WriteControl } from "./write-control";

interface NativeWriter {
	options?: { flags?: "a" | "w"; managed?: boolean; onError?: (error: Error) => void };
	writer?: SessionStorageWriter;
	users: number;
}

/** Optional read APIs exported by the prior fork's indexed and native stores. */
export interface IndexedFileReads {
	readTextFrom?(file: string, offset: number, maxBytes?: number): Promise<{ text: string; size: number }>;
	readChunks?(file: string, fromByte?: number): AsyncIterable<Uint8Array>;
}

// The prior fork reads bytes and title metadata together. Upstream reads plain
// strings. Native file reads already contain the physical title slot in both.
interface FileFullRead {
	text: string;
	title: undefined;
}
interface SnapshotFileBackend extends Omit<SessionStorageBackend, "readFull" | "readSlices"> {
	readFull(file: string): Promise<FileFullRead | null>;
	readSlices(file: string, prefix: number, suffix: number): Promise<[string, string, undefined]>;
}
interface SnapshotIndexedConstructor {
	new (backend: SnapshotFileBackend): IndexedSessionStorage;
}

interface AtomicPublication {
	options: WriteTextAtomicOptions | undefined;
	cancelled: boolean;
	cancellation: Error;
}

/** Native descriptors only; the selected IndexedSessionStorage owns all queued state. */
class NativeFileBackend implements SessionStorageBackend {
	readonly files = new Set<string>();
	readonly writers = new Map<string, NativeWriter>();
	readonly atomicPublication = new AsyncLocalStorage<AtomicPublication>();
	readonly #native: Pick<
		FileSessionStorage,
		| "readText"
		| "readTextSlices"
		| "statSync"
		| "writeTextSync"
		| "writeTextAtomic"
		| "updateSessionTitle"
		| "openWriter"
		| "unlink"
		| "rename"
	>;

	constructor(
		native: FileSessionStorage,
		readonly control: WriteControl,
		files: readonly string[],
	) {
		// ACP installs methods on its existing store. Bind the original methods
		// before that happens, so a backend call never re-enters the adapter.
		this.#native = {
			readText: native.readText.bind(native),
			readTextSlices: native.readTextSlices.bind(native),
			statSync: native.statSync.bind(native),
			writeTextSync: native.writeTextSync.bind(native),
			writeTextAtomic: native.writeTextAtomic.bind(native),
			updateSessionTitle: native.updateSessionTitle.bind(native),
			openWriter: native.openWriter.bind(native),
			unlink: native.unlink.bind(native),
			rename: native.rename.bind(native),
		};
		for (const file of files) this.files.add(file);
	}

	async init(): Promise<void> {}

	async loadIndex(): Promise<SessionStorageIndexEntry[]> {
		const entries: SessionStorageIndexEntry[] = [];
		for (const file of this.files) {
			try {
				const { size, mtimeMs } = this.#native.statSync(file);
				entries.push({ path: file, size, mtimeMs });
			} catch (error) {
				if (!isMissing(error)) throw error;
			}
		}
		return entries;
	}

	async readFull(file: string): Promise<string | null> {
		try {
			return await this.#native.readText(file);
		} catch (error) {
			if (!isMissing(error)) throw error;
			return null;
		}
	}

	readSlices(file: string, prefix: number, suffix: number): Promise<[string, string]> {
		return this.#native.readTextSlices(file, prefix, suffix);
	}

	writeFull(
		file: string,
		body: string,
		_mtimeMs: number,
		_title?: SessionTitleUpdate,
		expectedSize?: number | null,
	): Promise<void> {
		this.files.add(file);
		// The backend interface omits commitGuard. Preserve this atomic call's
		// original options through the selected index's asynchronous path queue.
		const atomic = this.atomicPublication.getStore();
		return this.control.publish(file, body, "full", async () => {
			if (!atomic) {
				this.#native.writeTextSync(file, body, { expectedSize });
				return;
			}
			await this.#native.writeTextAtomic(file, body, {
				...atomic.options,
				commitGuard: () => {
					const allowed = atomic.options?.commitGuard?.() ?? true;
					if (!allowed) atomic.cancelled = true;
					return allowed;
				},
			});
			// Native cancellation resolves without publishing. Make the real index
			// roll its optimistic frame back, rather than confirm unwritten bytes.
			if (atomic.cancelled) throw atomic.cancellation;
		});
	}

	append(file: string, line: string, _mtimeMs: number): Promise<void> {
		this.files.add(file);
		return this.control.publish(file, line, "append", async () => {
			const slot = this.writers.get(file);
			if (!slot) throw new Error(`No native file writer for ${file}`);
			// Opening can create a file, so it too waits until native forwarding.
			slot.writer ??= this.#native.openWriter(file, { ...slot.options, flags: "a", onError: undefined });
			await slot.writer.append(line);
		});
	}

	updateSessionTitle(file: string, title: SessionTitleUpdate, _mtimeMs: number): Promise<void> {
		return this.#native.updateSessionTitle(file, title);
	}

	truncate(file: string, mtimeMs: number): Promise<void> {
		return this.writeFull(file, "", mtimeMs);
	}

	async remove(files: string[]): Promise<void> {
		for (const file of files) await this.#native.unlink(file);
	}

	move(source: string, destination: string, _mtimeMs: number): Promise<void> {
		this.files.add(destination);
		return this.#native.rename(source, destination);
	}
}

/** A real file backend under the source/binary's own deferred-storage implementation. */
export class HeldFileAdapter {
	readonly indexed: IndexedSessionStorage;
	readonly #backend: NativeFileBackend;

	constructor(
		native: FileSessionStorage,
		Indexed: typeof IndexedSessionStorage,
		control: WriteControl,
		files: readonly string[] = [],
	) {
		const backend = new NativeFileBackend(native, control, files);
		this.#backend = backend;
		if ("readTextFrom" in Indexed.prototype) {
			// This is the actual prior fork API, not a workspace implementation
			// loaded into the compiled host. Its optional stream/batch APIs stay absent.
			const SnapshotIndexed = Indexed as unknown as SnapshotIndexedConstructor;
			this.indexed = new SnapshotIndexed({
				init: () => backend.init(),
				loadIndex: () => backend.loadIndex(),
				readFull: async file => {
					const text = await backend.readFull(file);
					return text === null ? null : { text, title: undefined };
				},
				readSlices: async (file, prefix, suffix) => [
					...(await backend.readSlices(file, prefix, suffix)),
					undefined,
				],
				writeFull: (...args) => backend.writeFull(...args),
				append: (...args) => backend.append(...args),
				updateSessionTitle: (...args) => backend.updateSessionTitle(...args),
				truncate: (...args) => backend.truncate(...args),
				remove: files => backend.remove(files),
				move: (...args) => backend.move(...args),
			});
		} else this.indexed = new Indexed(backend);
	}

	/** Reload at a drained native move/cancellation boundary, never to confirm a queued write. */
	async refresh(files: readonly string[] = []): Promise<void> {
		for (const file of files) this.#backend.files.add(file);
		await this.indexed.drain();
		await this.indexed.refresh();
	}

	async writeTextAtomic(file: string, body: string, options?: WriteTextAtomicOptions): Promise<void> {
		// Upstream moveTo moves the real file itself, outside SessionStorage.rename.
		// Import that destination's actual metadata before the indexed CAS check.
		if (options?.expectedSize != null && !this.indexed.existsSync(file)) await this.refresh([file]);
		const atomic: AtomicPublication = {
			options,
			cancelled: false,
			cancellation: new ProbePublicationCancelled("Native atomic publication was cancelled by its commit guard"),
		};
		try {
			await this.#backend.atomicPublication.run(atomic, () => this.indexed.writeTextAtomic(file, body, options));
		} catch (error) {
			// Only the native guard's no-publication result is silent; real I/O,
			// CAS, capture and injected acknowledgement failures retain their error.
			if (error !== atomic.cancellation) throw error;
		}
		// Equal bytes can make the index's error readback resolve successfully.
		// Reload actual metadata after a cancellation instead of retaining that
		// operation's optimistic timestamp or confirmation state.
		if (atomic.cancelled) await this.refresh([file]);
	}

	openWriter(
		file: string,
		options?: { flags?: "a" | "w"; managed?: boolean; onError?: (error: Error) => void },
	): SessionStorageWriter {
		const indexed = this.indexed.openWriter(file, options);
		const slot: NativeWriter = this.#backend.writers.get(file) ?? { options, users: 0 };
		slot.users++;
		this.#backend.writers.set(file, slot);
		let closing: Promise<void> | undefined;
		return {
			// Indexed append updates optimistic metadata before returning its promise.
			// Hide optional sync entry points, as all held fixture paths are deferred.
			append: line => indexed.append(line),
			flush: async () => {
				await indexed.flush();
				await slot.writer?.flush();
			},
			isOpen: () => indexed.isOpen(),
			getError: () => indexed.getError() ?? slot.writer?.getError(),
			close: () =>
				(closing ??= (async () => {
					let failure: unknown;
					try {
						await indexed.close();
					} catch (error) {
						failure = error;
					}
					if (--slot.users === 0) {
						try {
							await slot.writer?.close();
						} catch (error) {
							failure ??= error;
						} finally {
							this.#backend.writers.delete(file);
						}
					}
					if (failure !== undefined) throw failure;
				})()),
		};
	}
}

/**
 * Preserve native file identity, claims and locks; delegate deferred publication
 * semantics to the selected host's real IndexedSessionStorage. No workspace
 * product value is imported into the binary extension.
 */
export function defineHeldFileSessionStorage(Base: typeof FileSessionStorage, Indexed: typeof IndexedSessionStorage) {
	return class HeldFileSessionStorage extends Base {
		readonly defersSyncPublish = true;
		readonly control: WriteControl;
		readonly #adapter: HeldFileAdapter;

		constructor(
			marker: string,
			holdMs: number,
			record: ProbeRecord,
			releaseAfter?: Promise<void>,
			control?: WriteControl,
		) {
			super();
			this.control = control ?? new WriteControl(marker, holdMs, record, "none", false, releaseAfter);
			this.#adapter = new HeldFileAdapter(new Base(), Indexed, this.control);
			const reads = this.#adapter.indexed as IndexedSessionStorage & IndexedFileReads;
			if (reads.readTextFrom)
				Object.defineProperty(this, "readTextFrom", { value: reads.readTextFrom.bind(reads), configurable: true });
			if (reads.readChunks)
				Object.defineProperty(this, "readChunks", { value: reads.readChunks.bind(reads), configurable: true });
		}

		initialize(): Promise<void> {
			return this.#adapter.indexed.initialize();
		}

		get started(): PromiseWithResolvers<void> {
			return this.control.started;
		}

		arm(): void {
			this.control.arm();
		}

		release(): void {
			this.control.release();
		}

		refresh(files: readonly string[] = []): Promise<void> {
			return this.#adapter.refresh(files);
		}

		override existsSync(file: string): boolean {
			return this.#adapter.indexed.existsSync(file);
		}

		existsConfirmedSync(file: string): boolean {
			return this.#adapter.indexed.existsConfirmedSync(file);
		}

		confirmWrites(file: string): Promise<void> {
			return this.#adapter.indexed.confirmWrites(file);
		}

		override statSync(file: string): SessionStorageStat {
			return this.#adapter.indexed.statSync(file);
		}

		override listFilesSync(dir: string, pattern: string): string[] {
			return [
				...new Set([...super.listFilesSync(dir, pattern), ...this.#adapter.indexed.listFilesSync(dir, pattern)]),
			];
		}

		override exists(file: string): Promise<boolean> {
			return this.#adapter.indexed.exists(file);
		}

		override readText(file: string): Promise<string> {
			return this.#adapter.indexed.readText(file);
		}

		override readTextSlices(file: string, prefix: number, suffix: number): Promise<[string, string]> {
			return this.#adapter.indexed.readTextSlices(file, prefix, suffix);
		}

		override scanLines(file: string, visit: (line: string) => boolean): Promise<void> {
			return this.#adapter.indexed.scanLines(file, visit);
		}

		override updateSessionTitle(file: string, title: SessionTitleUpdate): Promise<void> {
			return this.#adapter.indexed.updateSessionTitle(file, title);
		}

		override openWriter(
			file: string,
			options?: { flags?: "a" | "w"; managed?: boolean; onError?: (error: Error) => void },
		): SessionStorageWriter {
			return this.#adapter.openWriter(file, options);
		}

		override drain(): Promise<void> {
			return this.#adapter.indexed.drain();
		}

		override writeTextSync(file: string, body: string, options?: SessionStorageWriteOptions): void {
			this.#adapter.indexed.writeTextSync(file, body, options);
		}

		override writeLinesSync(file: string, lines: Iterable<string>, options?: SessionStorageWriteOptions): void {
			this.writeTextSync(file, Array.from(lines).join(""), options);
		}

		override writeText(file: string, body: string): Promise<void> {
			return this.#adapter.indexed.writeText(file, body);
		}

		override writeTextAtomic(file: string, body: string, options?: WriteTextAtomicOptions): Promise<void> {
			return this.#adapter.writeTextAtomic(file, body, options);
		}

		override writeLinesAtomic(
			file: string,
			lines: Iterable<string>,
			options?: WriteTextAtomicOptions,
		): Promise<void> {
			return this.writeTextAtomic(file, Array.from(lines).join(""), options);
		}

		override rename(source: string, destination: string): Promise<void> {
			return this.#adapter.indexed.rename(source, destination);
		}

		override unlink(file: string): Promise<void> {
			return this.#adapter.indexed.unlink(file);
		}

		override async deleteSessionWithArtifactsIf(
			file: string,
			shouldDelete: (content: string) => boolean,
		): Promise<boolean> {
			const deleted = await super.deleteSessionWithArtifactsIf(file, shouldDelete);
			if (deleted) await this.#adapter.refresh([file]);
			return deleted;
		}
	};
}
