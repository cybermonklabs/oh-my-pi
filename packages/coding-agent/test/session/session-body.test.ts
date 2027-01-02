/**
 * The bodies of indexed storage's full writes (`session-body.ts`): a rewrite of
 * lines a generator yields, on a backend that takes a streamed write, goes
 * through a private spool file, or, where the account id cannot be read, a
 * compressed copy in memory, and publishes the bytes the lines held when it
 * was queued; an atomic rewrite handed an array reads it from a copy taken
 * when it is called; a backend without a streamed write takes the joined
 * lines; the asynchronous writes of a path reach the backend in call order.
 */
import { afterEach, describe, expect, it, vi } from "bun:test";
import * as fs from "node:fs";
import * as fsp from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import {
	IndexedSessionStorage,
	type SessionStorageChunk,
} from "@oh-my-pi/pi-coding-agent/session/indexed-session-storage";
import {
	LINE_STREAM_CHUNK,
	type SessionStorageWriteOptions,
	type WriteTextAtomicOptions,
} from "@oh-my-pi/pi-coding-agent/session/session-storage";
import { parseTitleSlotFromContent, serializeTitleSlot } from "@oh-my-pi/pi-coding-agent/session/session-title-slot";
import { logger, TempDir } from "@oh-my-pi/pi-utils";
import { FullBodies } from "@oh-my-pi/pi-coding-agent/session/session-body";
import { withoutAccountId } from "../helpers/account-id";
import { MemoryBackend, StreamingMemoryBackend } from "../helpers/memory-session-backend";
import { rejectionOf } from "../helpers/rejection";
import { endSpoolReadsAt, fillDiskUnder, holdFirstSpoolWrite, spoolWarnings } from "../helpers/spool-unusable";

/** What a read of a rewrite's body after its release throws, whether the body is spooled or kept in memory. */
const RELEASED_BODY = "A session rewrite's body was read after it was released";

/** A {@link StreamingMemoryBackend} whose streamed full write waits, before it reads a chunk, until the test lets it go on. */
class HeldStreamBackend extends StreamingMemoryBackend {
	#entered = Promise.withResolvers<void>();
	#release = Promise.withResolvers<void>();

	/** Resolve once a streamed full write has started and waits. */
	entered(): Promise<void> {
		return this.#entered.promise;
	}

	/** Let the waiting streamed full write go on, and hold the next one. */
	release(): void {
		const release = this.#release;
		this.#entered = Promise.withResolvers();
		this.#release = Promise.withResolvers();
		release.resolve();
	}

	override async writeFullStream(path: string, chunks: AsyncIterable<Uint8Array>, byteLength: number): Promise<void> {
		const release = this.#release.promise;
		this.#entered.resolve();
		await release;
		await super.writeFullStream(path, chunks, byteLength);
	}
}

/** An indexed storage that records the whole text each full rewrite hands its own text writers. */
class InterceptingIndexedStorage extends IndexedSessionStorage {
	readonly intercepted: string[] = [];

	override writeTextSync(path: string, content: string, options?: SessionStorageWriteOptions): void {
		this.intercepted.push(content);
		super.writeTextSync(path, content, options);
	}

	override async writeTextAtomic(path: string, content: string, options?: WriteTextAtomicOptions): Promise<void> {
		this.intercepted.push(content);
		await super.writeTextAtomic(path, content, options);
	}
}

/**
 * Whether a rewrite waits on `reached`, an asynchronous call it makes, before
 * it settles: `step` (by default its body's preparation) when it does.
 */
function firstOf(reached: Promise<void>, rewrite: Promise<void>, step = "preparing"): Promise<string> {
	return Promise.race([
		reached.then(() => step),
		rewrite.then(
			() => "settled",
			() => "settled",
		),
	]);
}

/** Past what an ordering case waits: held gates it releases itself, and a few writes to memory. */
const ORDER_TIMEOUT_MS = 10_000;

/** A held step of a rewrite (its body's preparation, its publish): `reached` resolves once it waits, and it waits until `release`. */
interface Held {
	reached: Promise<void>;
	release: () => void;
}

/**
 * A {@link StreamingMemoryBackend} that records what it holds after each
 * full write and each move, in the order it takes them, and can hold its
 * next streamed write until the test releases it.
 */
class OrderedBackend extends StreamingMemoryBackend {
	/** `path: text` after each full write, `src -> dst: text` after each move. */
	readonly stores: string[] = [];
	#streamHold: { reached: () => void; gate: Promise<void> } | undefined;

	/** Hold the next streamed write before it reads its stream; `reached` resolves once it waits. */
	holdNextStream(): Held {
		const reached = Promise.withResolvers<void>();
		const gate = Promise.withResolvers<void>();
		this.#streamHold = { reached: () => reached.resolve(), gate: gate.promise };
		return { reached: reached.promise, release: () => gate.resolve() };
	}

	override async writeFull(path: string, content: string): Promise<void> {
		await super.writeFull(path, content);
		this.stores.push(`${path}: ${content}`);
	}

	override async writeFullStream(path: string, chunks: AsyncIterable<Uint8Array>, byteLength: number): Promise<void> {
		const hold = this.#streamHold;
		this.#streamHold = undefined;
		if (hold) {
			hold.reached();
			await hold.gate;
		}
		await super.writeFullStream(path, chunks, byteLength);
		this.stores.push(`${path}: ${this.sessions.get(path)}`);
	}

	override async move(src: string, dst: string): Promise<void> {
		await super.move(src, dst);
		this.stores.push(`${src} -> ${dst}: ${this.sessions.get(dst)}`);
	}
}

/**
 * Hold each asynchronous compression (`Bun.zstdCompress`) until `release`
 * runs; `reached` resolves once the first waits. `vi.restoreAllMocks()` undoes
 * the hold for later calls; a held call waits for `release`.
 */
function holdCompression(): Held {
	const compress = Bun.zstdCompress;
	const reached = Promise.withResolvers<void>();
	const gate = Promise.withResolvers<void>();
	vi.spyOn(Bun, "zstdCompress").mockImplementation((async (data: Uint8Array, options?: { level?: number }) => {
		reached.resolve();
		await gate.promise;
		return Reflect.apply(compress, Bun, [data, options]);
	}) as typeof Bun.zstdCompress);
	return { reached: reached.promise, release: () => gate.resolve() };
}

/**
 * Let a turn of the event loop pass before each asynchronous decompression
 * (`Bun.zstdDecompress`), until `vi.restoreAllMocks()`. A fast one can end
 * before the loop reaches its next turn, so its own speed shows nothing.
 */
function decompressAfterATurn(): void {
	const decompress = Bun.zstdDecompress;
	vi.spyOn(Bun, "zstdDecompress").mockImplementation((async (data: Uint8Array) => {
		await new Promise<void>(resolve => setImmediate(resolve));
		return Reflect.apply(decompress, Bun, [data]);
	}) as typeof Bun.zstdDecompress);
}

/** A rewrite's body of five chunks: four full ones, then the newline. */
const FIVE_CHUNKS = [`${"x".repeat(4 * LINE_STREAM_CHUNK)}\n`];

/** A rewrite's body of two chunks: a full one, then the newline. */
const TWO_CHUNKS = [`${"x".repeat(LINE_STREAM_CHUNK)}\n`];

/**
 * Make `backend`'s streamed write take each chunk as it comes, with no I/O
 * between them, until `vi.restoreAllMocks()`: the chunks it has taken, and
 * whether a turn of the event loop ran while it held some of a body's
 * chunks but not all.
 */
function watchPublish(backend: StreamingMemoryBackend): { taken: () => number; turnMidPublish: () => boolean } {
	const writeFullStream = backend.writeFullStream.bind(backend);
	let taken = 0;
	const takenAtTurns: number[] = [];
	vi.spyOn(backend, "writeFullStream").mockImplementation(async (file, chunks, byteLength) => {
		let publishing = true;
		const turn = () => {
			if (!publishing) return;
			takenAtTurns.push(taken);
			setImmediate(turn);
		};
		setImmediate(turn);
		async function* counted(): AsyncGenerator<Uint8Array> {
			for await (const chunk of chunks) {
				taken++;
				yield chunk;
			}
		}
		try {
			await writeFullStream(file, counted(), byteLength);
		} finally {
			publishing = false;
		}
	});
	return { taken: () => taken, turnMidPublish: () => takenAtTurns.some(count => count > 0 && count < taken) };
}

/** The title slot the session manager writes first in a body, for `title`. */
function titleSlot(title: string): string {
	return serializeTitleSlot({ title, source: "user", updatedAt: "2026-01-01T00:00:00.000Z" });
}

describe("IndexedSessionStorage full writes of lines a generator yields", () => {
	// `SessionManager` hands a full rewrite its serialized lines as a lazy iterable, which can be read only once.
	const lines = [
		`${JSON.stringify({ type: "session", version: 3, id: "lazy", timestamp: "t0", cwd: "/cwd" })}\n`,
		`${JSON.stringify({ type: "custom", customType: "n", id: "a", parentId: null, timestamp: "t1" })}\n`,
		`${JSON.stringify({ type: "custom", customType: "n", id: "b", parentId: "a", timestamp: "t2" })}\n`,
	];
	const body = lines.join("");
	function* serialized(): Generator<string> {
		yield* lines;
	}

	/** What the running test acquired, each released after it, newest first, even when one before it throws. */
	let cleanup = new AsyncDisposableStack();
	afterEach(async () => {
		const acquired = cleanup;
		cleanup = new AsyncDisposableStack();
		// First: a held call released after it runs the real one, and the temporary directory is
		// the real one again before the directories standing for it go.
		acquired.defer(() => {
			vi.restoreAllMocks();
		});
		await acquired.disposeAsync();
	});

	/** A new directory standing for `os.tmpdir()` in this test, removed after it. */
	async function useTmpDir(prefix: string): Promise<string> {
		const tmp = await TempDir.create(`@${prefix}`);
		cleanup.defer(() => tmp.remove());
		vi.spyOn(os, "tmpdir").mockReturnValue(tmp.path());
		return tmp.path();
	}

	/** `held`, released after the test too, also when it fails before it releases it. */
	function releasedAfter(held: Held): Held {
		cleanup.defer(held.release);
		return held;
	}

	it("spools the lines and stores their bytes through writeLinesAtomic and writeLinesSync", async () => {
		const backend = new StreamingMemoryBackend();
		const storage = new IndexedSessionStorage(backend);
		await storage.initialize();

		await storage.writeLinesAtomic("/sessions/atomic.jsonl", serialized(), { expectedSize: null });
		storage.writeLinesSync("/sessions/sync.jsonl", serialized(), { expectedSize: null });
		await storage.drain();

		expect(Object.fromEntries(backend.sessions)).toEqual({
			"/sessions/atomic.jsonl": body,
			"/sessions/sync.jsonl": body,
		});
	});

	it.skipIf(process.getuid === undefined)(
		"spools into a directory of this account's own under the OS temp directory, private to it",
		async () => {
			// Another account on the machine that ran omp first owns any shared name there.
			const tmp = await fsp.mkdtemp(path.join(os.tmpdir(), "omp-spool-dir-"));
			vi.spyOn(os, "tmpdir").mockReturnValue(tmp);
			try {
				const storage = new IndexedSessionStorage(new StreamingMemoryBackend());
				await storage.initialize();
				await storage.writeLinesAtomic("/sessions/atomic.jsonl", serialized(), { expectedSize: null });

				const spools = fs.readdirSync(tmp);
				expect(spools).toEqual([`omp-spool-${process.getuid?.()}`]);
				expect(fs.statSync(path.join(tmp, spools[0] ?? "")).mode & 0o777).toBe(0o700);
			} finally {
				vi.restoreAllMocks();
				await fsp.rm(tmp, { recursive: true, force: true });
			}
		},
	);

	// If this regresses, a full rewrite where the platform gives no account id (Windows) writes the
	// session's unmasked body to a file under the temporary directory, which takes that directory's
	// access list, and no directory owner can be checked against an account id there.
	it("makes no spool file without an account id: streams the body to a backend that takes a stream, and hands it whole to one that does not", async () => {
		const tmp = await fsp.mkdtemp(path.join(os.tmpdir(), "omp-spool-windows-"));
		vi.spyOn(os, "tmpdir").mockReturnValue(tmp);
		withoutAccountId();
		const warn = vi.spyOn(logger, "warn").mockImplementation(() => {});
		try {
			const streaming = new StreamingMemoryBackend();
			const joined = new MemoryBackend();
			for (const backend of [streaming, joined]) {
				const storage = new IndexedSessionStorage(backend);
				await storage.initialize();
				await storage.writeLinesAtomic("/sessions/atomic.jsonl", serialized(), { expectedSize: null });
				storage.writeLinesSync("/sessions/sync.jsonl", serialized(), { expectedSize: null });
				await storage.drain();
			}

			expect({
				underTmp: fs.readdirSync(tmp),
				streamed: streaming.streamedBytes,
				streamingWriteFull: streaming.writeFullBytes,
				stored: [streaming, joined].map(backend => Object.fromEntries(backend.sessions)),
				spoolWarnings: spoolWarnings(warn.mock.calls),
			}).toEqual({
				underTmp: [],
				streamed: [Buffer.byteLength(body), Buffer.byteLength(body)],
				streamingWriteFull: [],
				stored: [
					{ "/sessions/atomic.jsonl": body, "/sessions/sync.jsonl": body },
					{ "/sessions/atomic.jsonl": body, "/sessions/sync.jsonl": body },
				],
				spoolWarnings: [],
			});
		} finally {
			vi.restoreAllMocks();
			await fsp.rm(tmp, { recursive: true, force: true });
		}
	});

	// If this regresses, a full rewrite where the platform gives no account id (Windows) reads the
	// session's entries again as it publishes, so an entry patched after the rewrite was queued fails
	// the publish ("Session rewrite not stored"): the synchronous rewrite reports a disk failure and the
	// atomic one throws to its caller.
	it("publishes the bytes the lines held when the rewrite was queued without an account id, whatever they hold after", async () => {
		withoutAccountId();
		vi.spyOn(logger, "warn").mockImplementation(() => {});
		vi.spyOn(logger, "error").mockImplementation(() => {});
		try {
			const backend = new HeldStreamBackend();
			const storage = new IndexedSessionStorage(backend);
			await storage.initialize();
			// A session's rewrite reads its lines from its live entries on each pass over them.
			const live = { data: "as queued" };
			const liveLines: Iterable<string> = {
				*[Symbol.iterator]() {
					yield lines[0]!;
					const entry = {
						type: "custom",
						customType: "n",
						id: "a",
						parentId: null,
						timestamp: "t1",
						data: live.data,
					};
					yield `${JSON.stringify(entry)}\n`;
				},
			};
			const queued = Array.from(liveLines).join("");
			const outcome = (write: Promise<void>): Promise<string> =>
				write.then(
					() => "stored",
					(error: unknown) => String(error),
				);

			storage.writeLinesSync("/sessions/sync.jsonl", liveLines, { expectedSize: null });
			await backend.entered();
			// Same length, other bytes: only the content changed.
			live.data = "patched!!";
			backend.release();
			const sync = await outcome(storage.drain());
			live.data = "as queued";
			const atomicWrite = storage.writeLinesAtomic("/sessions/atomic.jsonl", liveLines, { expectedSize: null });
			await backend.entered();
			live.data = "patched!!";
			backend.release();
			const atomic = await outcome(atomicWrite.then(() => {}));

			expect({ sync, atomic, stored: Object.fromEntries(backend.sessions) }).toEqual({
				sync: "stored",
				atomic: "stored",
				stored: { "/sessions/sync.jsonl": queued, "/sessions/atomic.jsonl": queued },
			});
		} finally {
			vi.restoreAllMocks();
		}
	});

	it("hands a subclass that intercepts writeTextAtomic and writeTextSync the joined lines, and stores them", async () => {
		const backend = new MemoryBackend();
		const storage = new InterceptingIndexedStorage(backend);
		await storage.initialize();

		await storage.writeLinesAtomic("/sessions/atomic.jsonl", serialized(), { expectedSize: null });
		storage.writeLinesSync("/sessions/sync.jsonl", serialized(), { expectedSize: null });
		await storage.drain();

		expect(storage.intercepted).toEqual([body, body]);
		expect(Object.fromEntries(backend.sessions)).toEqual({
			"/sessions/atomic.jsonl": body,
			"/sessions/sync.jsonl": body,
		});
	});

	// If this regresses, a spooled body read after its release reads a closed descriptor, or one the
	// process has since given to another file, and publishes that file's bytes as the session.
	it.skipIf(process.getuid === undefined)(
		"refuses a read of a spooled body after its release, through a streamed write and a whole one",
		async () => {
			const tmp = await useTmpDir("omp-spool-released-");
			const other = path.join(tmp, "other");
			await Bun.write(other, "o".repeat(Buffer.byteLength(body)));
			const outcomes: Array<{ failure: string; stored: string | undefined }> = [];
			for (const backend of [new StreamingMemoryBackend(), new MemoryBackend()]) {
				// What the backend holds, read back after a failed publish.
				async function* stored(target: string): AsyncGenerator<Uint8Array> {
					const text = backend.sessions.get(target);
					if (text !== undefined) yield Buffer.from(text);
				}
				const bodies = new FullBodies(backend, stored);
				const released = await bodies.lines("/sessions/released.jsonl", serialized());
				released.release?.();
				// The next file opened takes the descriptor number the spool held.
				const fd = fs.openSync(other, "r");
				try {
					// Called inside a task, as the store's path queue calls a publish.
					const failure = String(await rejectionOf(Promise.resolve().then(() => released.publish(1, null))));
					outcomes.push({ failure, stored: backend.sessions.get("/sessions/released.jsonl") });
				} finally {
					fs.closeSync(fd);
				}
			}
			const refused = { failure: expect.stringContaining(RELEASED_BODY), stored: undefined };
			expect(outcomes).toEqual([refused, refused]);
		},
	);

	// If this regresses, an empty spooled body read after its release publishes an empty session
	// through a streamed write, where a longer one refuses the read as the body's contract says.
	it.skipIf(process.getuid === undefined)(
		"refuses a streamed read of an empty spooled body after its release",
		async () => {
			await useTmpDir("omp-spool-released-empty-");
			const backend = new StreamingMemoryBackend();
			const bodies = new FullBodies(backend, async function* () {});
			const released = await bodies.lines("/sessions/empty.jsonl", []);
			released.release?.();
			const failure = String(await rejectionOf(released.publish(1, null)));

			expect({
				byteLength: released.byteLength,
				failure,
				stored: backend.sessions.get("/sessions/empty.jsonl"),
			}).toEqual({
				byteLength: 0,
				failure: expect.stringContaining(RELEASED_BODY),
				stored: undefined,
			});
		},
	);

	// If this regresses, a body kept in memory (no account id, Windows) read after its release publishes
	// an empty session, or refuses with another message than a released spool's, so one body contract
	// reports one fault two ways.
	it("refuses a read of a body kept in memory after its release, through a streamed write and a whole one, as a spool does", async () => {
		withoutAccountId();
		const outcomes: Array<{ failure: string; stored: string | undefined }> = [];
		for (const backend of [new StreamingMemoryBackend(), new MemoryBackend()]) {
			const bodies = new FullBodies(backend, async function* () {});
			const released = await bodies.lines("/sessions/released.jsonl", serialized());
			released.release?.();
			// Called inside a task, as the store's path queue calls a publish.
			const failure = String(await rejectionOf(Promise.resolve().then(() => released.publish(1, null))));
			outcomes.push({ failure, stored: backend.sessions.get("/sessions/released.jsonl") });
		}
		const refused = { failure: expect.stringContaining(RELEASED_BODY), stored: undefined };
		expect(outcomes).toEqual([refused, refused]);
	});

	// If this regresses, every rewrite on a backend without a streamed write (an SDK backend) writes the
	// whole transcript to a temporary file and reads it back into one string anyway, a full-transcript
	// disk write and read for nothing.
	it("hands a backend without a streamed write the joined lines, and makes no spool file", async () => {
		const tmp = await useTmpDir("omp-spool-joined-");
		const backend = new MemoryBackend();
		const storage = new IndexedSessionStorage(backend);
		await storage.initialize();

		await storage.writeLinesAtomic("/sessions/atomic.jsonl", serialized(), { expectedSize: null });
		storage.writeLinesSync("/sessions/sync.jsonl", serialized(), { expectedSize: null });
		await storage.drain();

		expect({
			underTmp: await fs.promises.readdir(tmp),
			writeFull: backend.writeFullBytes,
			stored: Object.fromEntries(backend.sessions),
		}).toEqual({
			underTmp: [],
			writeFull: [Buffer.byteLength(body), Buffer.byteLength(body)],
			stored: { "/sessions/atomic.jsonl": body, "/sessions/sync.jsonl": body },
		});
	});

	it.skipIf(process.getuid === undefined)(
		"streams the lines straight to the backend when the spool fails, warning once",
		async () => {
			const tmp = await useTmpDir("omp-spool-full-");
			const warn = vi.spyOn(logger, "warn").mockImplementation(() => {});
			const backend = new StreamingMemoryBackend();
			const storage = new IndexedSessionStorage(backend);
			await storage.initialize();
			const disk = fillDiskUnder(tmp);
			await storage.writeLinesAtomic("/sessions/atomic.jsonl", serialized(), { expectedSize: null });
			storage.writeLinesSync("/sessions/sync.jsonl", serialized(), { expectedSize: null });
			await storage.drain();
			expect({
				refused: disk.refused(),
				warnings: spoolWarnings(warn.mock.calls).length,
				streamed: backend.streamedBytes,
				stored: Object.fromEntries(backend.sessions),
			}).toEqual({
				refused: 2,
				warnings: 1,
				streamed: [Buffer.byteLength(body), Buffer.byteLength(body)],
				stored: { "/sessions/atomic.jsonl": body, "/sessions/sync.jsonl": body },
			});
		},
	);

	// If this regresses, a large atomic rewrite whose spool cannot be used (a full temporary disk) reads the
	// whole transcript in one turn of the event loop to measure it, and the TUI and every other session of
	// the process freeze while it does.
	it.skipIf(process.getuid === undefined)(
		"measures an atomic rewrite whose spool fails in chunks, letting the event loop run between them",
		async () => {
			const tmp = await useTmpDir("omp-spool-full-measure-");
			const target = "/sessions/measured.jsonl";
			// Four chunks of the lines.
			const rewrite = Array.from(
				{ length: 6 },
				(_, n) => `${JSON.stringify({ type: "custom", n, data: "x".repeat(LINE_STREAM_CHUNK / 2) })}\n`,
			);
			const backend = new StreamingMemoryBackend();
			const storage = new IndexedSessionStorage(backend);
			await storage.initialize();
			const disk = fillDiskUnder(tmp);
			const publish = watchPublish(backend);
			// Turns of the event loop from the spool's failure, when the lines are measured, until the backend
			// takes the body's first chunk. Teardown stops the count when the rewrite fails before it publishes.
			let turnsBeforePublish = 0;
			let stopped = false;
			cleanup.defer(() => {
				stopped = true;
			});
			const turn = () => {
				if (stopped || publish.taken() > 0) return;
				turnsBeforePublish++;
				setImmediate(turn);
			};
			vi.spyOn(logger, "warn").mockImplementation(message => {
				if (String(message).includes("spool")) setImmediate(turn);
			});
			await storage.writeLinesAtomic(target, rewrite, { expectedSize: null });

			expect({
				refused: disk.refused(),
				turnsWhileMeasured: turnsBeforePublish > 0,
				storedIsRewrite: backend.sessions.get(target) === rewrite.join(""),
			}).toEqual({ refused: 1, turnsWhileMeasured: true, storedIsRewrite: true });
		},
	);

	// If this regresses, a large atomic rewrite whose spool cannot be used publishes its whole body in one
	// turn of the event loop to a backend that takes the stream without waiting on I/O.
	it.skipIf(process.getuid === undefined)(
		"publishes an atomic rewrite whose spool fails in chunks, letting the event loop run between them",
		async () => {
			const tmp = await useTmpDir("omp-spool-full-publish-");
			const target = "/sessions/published.jsonl";
			const backend = new StreamingMemoryBackend();
			const publish = watchPublish(backend);
			const storage = new IndexedSessionStorage(backend);
			await storage.initialize();
			const disk = fillDiskUnder(tmp);
			vi.spyOn(logger, "warn").mockImplementation(() => {});
			await storage.writeLinesAtomic(target, FIVE_CHUNKS, { expectedSize: null });

			expect({
				refused: disk.refused(),
				taken: publish.taken(),
				turnMidPublish: publish.turnMidPublish(),
				// Compared whole here, so a failure does not print four megabytes.
				storedIsRewrite: backend.sessions.get(target) === FIVE_CHUNKS[0],
			}).toEqual({ refused: 1, taken: 5, turnMidPublish: true, storedIsRewrite: true });
		},
	);

	// If this regresses, a large atomic rewrite (a compaction) freezes the TUI and every other session of
	// the process while its body is spooled, or stores a body its commit guard refused meanwhile.
	it.skipIf(process.getuid === undefined)(
		"spools an atomic rewrite through asynchronous writes, and stores nothing when its commit guard fails meanwhile",
		async () => {
			const tmp = await useTmpDir("omp-spool-async-write-");
			const target = "/sessions/guarded.jsonl";
			const backend = new StreamingMemoryBackend();
			const storage = new IndexedSessionStorage(backend);
			await storage.initialize();
			await storage.writeText(target, "previous body\n");
			const held = releasedAfter(holdFirstSpoolWrite(tmp));
			let allowed = true;
			const rewrite = storage.writeLinesAtomic(target, serialized(), { commitGuard: () => allowed });
			const first = await firstOf(
				held.reached,
				rewrite.then(() => {}),
			);
			// Another writer takes the session over while the body is spooled.
			allowed = false;
			held.release();
			await rewrite;

			expect({ first, stored: backend.sessions.get(target), size: storage.statSync(target).size }).toEqual({
				first: "preparing",
				stored: "previous body\n",
				size: Buffer.byteLength("previous body\n"),
			});
		},
	);

	/**
	 * An atomic rewrite of {@link TWO_CHUNKS} over a body the store holds, whose
	 * commit guard fails once the backend has taken the first chunk of its
	 * stream, as a seal or a superseding rewrite fails it: how the rewrite
	 * settles, and what the store then holds.
	 */
	async function rewriteGuardFailsMidStream() {
		const target = "/sessions/superseded.jsonl";
		const previous = "previous body\n";
		const backend = new StreamingMemoryBackend();
		let allowed = true;
		const writeFullStream = backend.writeFullStream.bind(backend);
		vi.spyOn(backend, "writeFullStream").mockImplementation(async (file, chunks, byteLength) => {
			async function* guardFailsAfterFirstChunk(): AsyncGenerator<Uint8Array> {
				for await (const chunk of chunks) {
					yield chunk;
					// Another writer takes the session over while the backend reads the stream.
					allowed = false;
				}
			}
			await writeFullStream(file, guardFailsAfterFirstChunk(), byteLength);
		});
		const storage = new IndexedSessionStorage(backend);
		await storage.initialize();
		await storage.writeText(target, previous);
		const outcome = await storage.writeLinesAtomic(target, TWO_CHUNKS, { commitGuard: () => allowed }).then(
			() => "resolved",
			(err: unknown) => `rejected: ${String(err)}`,
		);
		return {
			outcome,
			guardFailed: !allowed,
			// Compared whole here, so a failure does not print a megabyte.
			storedIsPrevious: backend.sessions.get(target) === previous,
			streamed: backend.streamedBytes,
			size: storage.statSync(target).size,
		};
	}

	const previousKept = {
		outcome: "resolved",
		guardFailed: true,
		storedIsPrevious: true,
		streamed: [],
		size: Buffer.byteLength("previous body\n"),
	};

	// If this regresses, a session sealed or taken over while a large rewrite streams to an SDK store gets the
	// rewrite's stale body anyway, and keeps it when no later write replaces it.
	it.skipIf(process.getuid === undefined)(
		"stores nothing when an atomic rewrite's commit guard fails while the backend reads its spooled body",
		async () => {
			await useTmpDir("omp-spool-guard-mid-stream-");
			expect(await rewriteGuardFailsMidStream()).toEqual(previousKept);
		},
	);

	it("stores nothing when an atomic rewrite's commit guard fails while the backend reads its body kept in memory without an account id", async () => {
		withoutAccountId();
		expect(await rewriteGuardFailsMidStream()).toEqual(previousKept);
	});

	it.skipIf(process.getuid === undefined)(
		"stores nothing when an atomic rewrite's commit guard fails while the backend reads lines streamed past a failed spool, and logs no error",
		async () => {
			const tmp = await useTmpDir("omp-spool-full-guard-mid-stream-");
			vi.spyOn(logger, "warn").mockImplementation(() => {});
			const error = vi.spyOn(logger, "error").mockImplementation(() => {});
			const disk = fillDiskUnder(tmp);
			expect({
				...(await rewriteGuardFailsMidStream()),
				refused: disk.refused(),
				errors: error.mock.calls,
			}).toEqual({ ...previousKept, refused: 1, errors: [] });
		},
	);

	// If this regresses, a write called while a large rewrite's body is spooled lands first, and the rewrite,
	// called before it, then replaces it: the session keeps the older of the two bodies.
	it.skipIf(process.getuid === undefined)(
		"publishes a write called while an atomic rewrite's body is spooled after the rewrite, in call order",
		async () => {
			const tmp = await useTmpDir("omp-spool-order-");
			const target = "/sessions/order.jsonl";
			const later = "written after the rewrite was called\n";
			const backend = new OrderedBackend();
			const storage = new IndexedSessionStorage(backend);
			await storage.initialize();
			await storage.writeText(target, "previous body\n");
			const held = releasedAfter(holdFirstSpoolWrite(tmp));
			const rewrite = storage.writeLinesAtomic(target, serialized());
			const first = await firstOf(
				held.reached,
				rewrite.then(() => {}),
			);
			// Called while the rewrite's body is spooled, with no commit guard and no expected size.
			const write = storage.writeTextAtomic(target, later);
			held.release();
			await Promise.all([rewrite, write]);

			expect({
				first,
				stores: backend.stores,
				stored: backend.sessions.get(target),
				size: storage.statSync(target).size,
			}).toEqual({
				first: "preparing",
				stores: [`${target}: previous body\n`, `${target}: ${body}`, `${target}: ${later}`],
				stored: later,
				size: Buffer.byteLength(later),
			});
		},
	);

	// If this regresses, a write called while a rewrite prepares its body queues behind one called later,
	// once the rewrite publishes, and replaces it: both report success, and the session keeps the older body.
	it(
		"publishes three writes to a path in call order: a rewrite held while it prepares and while it publishes, a write called while it prepares, and one called while it publishes",
		async () => {
			withoutAccountId();
			const target = "/sessions/three.jsonl";
			const backend = new OrderedBackend();
			const storage = new IndexedSessionStorage(backend);
			await storage.initialize();
			await storage.writeText(target, "previous\n");
			const preparing = releasedAfter(holdCompression());
			const publishing = releasedAfter(backend.holdNextStream());

			const rewrite = storage.writeLinesAtomic(target, lines);
			const prepared = await firstOf(
				preparing.reached,
				rewrite.then(() => {}),
			);
			const whilePreparing = storage.writeText(target, "B\n");
			preparing.release();
			const published = await firstOf(
				publishing.reached,
				rewrite.then(() => {}),
				"publishing",
			);
			const whilePublishing = storage.writeText(target, "C\n");
			publishing.release();
			const outcomes = await Promise.allSettled([rewrite, whilePreparing, whilePublishing]);

			expect({
				prepared,
				published,
				outcomes: outcomes.map(settled => settled.status),
				stores: backend.stores,
				stored: backend.sessions.get(target),
				size: storage.statSync(target).size,
			}).toEqual({
				prepared: "preparing",
				published: "publishing",
				outcomes: ["fulfilled", "fulfilled", "fulfilled"],
				stores: [`${target}: previous\n`, `${target}: ${body}`, `${target}: B\n`, `${target}: C\n`],
				stored: "C\n",
				size: Buffer.byteLength("C\n"),
			});
		},
		ORDER_TIMEOUT_MS,
	);

	// If this regresses, a session moved onto a path and then rewritten there (a fork or a move that rewrites
	// the header) loses the rewrite: the move, called first, waits for it and then replaces it.
	it(
		"leaves a rewrite of a rename's destination, called after the rename, at the destination",
		async () => {
			withoutAccountId();
			const src = "/sessions/source.jsonl";
			const dst = "/sessions/destination.jsonl";
			const backend = new OrderedBackend();
			const storage = new IndexedSessionStorage(backend);
			await storage.initialize();
			await storage.writeText(src, "source\n");
			await storage.writeText(dst, "destination\n");

			const renamed = storage.rename(src, dst);
			const rewrite = storage.writeLinesAtomic(dst, lines);
			const outcomes = await Promise.allSettled([renamed, rewrite]);

			expect({
				outcomes: outcomes.map(settled => settled.status),
				stores: backend.stores,
				stored: Object.fromEntries(backend.sessions),
				indexed: { src: storage.existsSync(src), dstSize: storage.statSync(dst).size },
			}).toEqual({
				outcomes: ["fulfilled", "fulfilled"],
				stores: [`${src}: source\n`, `${dst}: destination\n`, `${src} -> ${dst}: source\n`, `${dst}: ${body}`],
				stored: { [dst]: body },
				indexed: { src: false, dstSize: Buffer.byteLength(body) },
			});
		},
		ORDER_TIMEOUT_MS,
	);

	// If this regresses, a rewrite whose body cannot be prepared (its compression fails) lets a write called
	// after it past the rewrite called before it, which then replaces that later write.
	it(
		"keeps a rewrite ahead of later writes when a rewrite called between them fails to prepare its body",
		async () => {
			withoutAccountId();
			const target = "/sessions/failed-middle.jsonl";
			const compress = Bun.zstdCompress;
			const first = Promise.withResolvers<void>();
			const gate = Promise.withResolvers<void>();
			cleanup.defer(() => gate.resolve());
			const compressionFailed = new Error("compression failed");
			let compressions = 0;
			// The first rewrite's body is one block, held; the second rewrite's block fails.
			vi.spyOn(Bun, "zstdCompress").mockImplementation((async (data: Uint8Array, options?: { level?: number }) => {
				compressions++;
				if (compressions === 2) throw compressionFailed;
				if (compressions === 1) {
					first.resolve();
					await gate.promise;
				}
				return Reflect.apply(compress, Bun, [data, options]);
			}) as typeof Bun.zstdCompress);
			const backend = new OrderedBackend();
			const storage = new IndexedSessionStorage(backend);
			await storage.initialize();
			await storage.writeText(target, "previous\n");

			const rewrite = storage.writeLinesAtomic(target, lines);
			const prepared = await firstOf(
				first.promise,
				rewrite.then(() => {}),
			);
			// Fails while the first rewrite is still held, and reports it to its own caller only.
			const failed = await rejectionOf(storage.writeLinesAtomic(target, ["middle\n"]));
			const later = storage.writeTextAtomic(target, "C\n");
			gate.resolve();
			const outcomes = await Promise.allSettled([rewrite, later]);

			expect({
				prepared,
				failed,
				outcomes: outcomes.map(settled => settled.status),
				stores: backend.stores,
				stored: backend.sessions.get(target),
				size: storage.statSync(target).size,
			}).toEqual({
				prepared: "preparing",
				failed: compressionFailed,
				outcomes: ["fulfilled", "fulfilled"],
				stores: [`${target}: previous\n`, `${target}: ${body}`, `${target}: C\n`],
				stored: "C\n",
				size: Buffer.byteLength("C\n"),
			});
		},
		ORDER_TIMEOUT_MS,
	);

	/**
	 * An atomic rewrite of an array of lines past one chunk, a title slot
	 * first, whose caller puts another title slot first and another last line
	 * in its array once the body's preparation waits on `held`; what the store
	 * then holds and reads back.
	 */
	async function rewriteWhileTheCallerChangesItsLines(held: Held) {
		const target = "/sessions/handed.jsonl";
		const handed = [
			titleSlot("Handed over"),
			`${JSON.stringify({ type: "custom", data: "x".repeat(LINE_STREAM_CHUNK) })}\n`,
			"last line handed over\n",
		];
		const expected = handed.join("");
		const backend = new StreamingMemoryBackend();
		const storage = new IndexedSessionStorage(backend);
		await storage.initialize();
		const rewrite = storage.writeLinesAtomic(target, handed, { expectedSize: null });
		const first = await firstOf(
			held.reached,
			rewrite.then(() => {}),
		);
		handed[0] = titleSlot("Changed by the caller");
		handed[2] = "last line changed by the caller\n";
		held.release();
		await rewrite;
		const stored = backend.sessions.get(target) ?? "";
		const read = await storage.readText(target);
		return {
			first,
			storedLastLine: stored.slice(stored.lastIndexOf("\n", stored.length - 2) + 1),
			readTitle: parseTitleSlotFromContent(read)?.title,
			// Whole bodies compared here, so a failure does not print a megabyte.
			storedIsHanded: stored === expected,
			readIsHanded: read === expected,
		};
	}

	const handedOver = {
		first: "preparing",
		storedLastLine: "last line handed over\n",
		readTitle: "Handed over",
		storedIsHanded: true,
		readIsHanded: true,
	};

	// If this regresses, a caller that changes its array of lines while an atomic rewrite's body is prepared
	// gets a stored line, or a title, that it never handed over.
	it.skipIf(process.getuid === undefined)(
		"stores the lines and title an atomic rewrite was handed when the caller changes its array while they are spooled",
		async () => {
			const tmp = await useTmpDir("omp-spool-handed-");
			const held = releasedAfter(holdFirstSpoolWrite(tmp));
			expect(await rewriteWhileTheCallerChangesItsLines(held)).toEqual(handedOver);
		},
	);

	it("stores the lines and title an atomic rewrite was handed when the caller changes its array while they are compressed without an account id", async () => {
		withoutAccountId();
		const held = releasedAfter(holdCompression());
		expect(await rewriteWhileTheCallerChangesItsLines(held)).toEqual(handedOver);
	});

	// If this regresses, a large rewrite kept in memory without an account id decompresses its whole body in
	// one turn of the event loop when it publishes to a backend that takes the stream without waiting on I/O.
	it("decompresses a body kept in memory without an account id between turns of the event loop as it publishes", async () => {
		withoutAccountId();
		decompressAfterATurn();
		const target = "/sessions/decompressed.jsonl";
		const backend = new StreamingMemoryBackend();
		const publish = watchPublish(backend);
		const storage = new IndexedSessionStorage(backend);
		await storage.initialize();
		await storage.writeLinesAtomic(target, FIVE_CHUNKS, { expectedSize: null });

		expect({
			taken: publish.taken(),
			turnMidPublish: publish.turnMidPublish(),
			storedIsRewrite: backend.sessions.get(target) === FIVE_CHUNKS[0],
		}).toEqual({ taken: 5, turnMidPublish: true, storedIsRewrite: true });
	});

	// If this regresses, a large atomic rewrite without an account id freezes the TUI and every other session
	// of the process while its body is compressed.
	it("compresses an atomic rewrite's body off the event loop without an account id", async () => {
		withoutAccountId();
		const held = releasedAfter(holdCompression());
		const backend = new StreamingMemoryBackend();
		const storage = new IndexedSessionStorage(backend);
		await storage.initialize();
		const rewrite = storage.writeLinesAtomic("/sessions/atomic.jsonl", serialized(), { expectedSize: null });
		const first = await firstOf(
			held.reached,
			rewrite.then(() => {}),
		);
		held.release();
		await rewrite;

		expect({ first, stored: backend.sessions.get("/sessions/atomic.jsonl") }).toEqual({
			first: "preparing",
			stored: body,
		});
	});

	// If this regresses, a rewrite whose spool file reads back short (a disk fault, the file cut under the
	// process) publishes a truncated session through a backend that does not count the bytes it takes, or
	// the store's index keeps the size of a body the backend never took.
	it.skipIf(process.getuid === undefined)(
		"rejects an atomic rewrite whose spool ends early, keeping the previous body and its size",
		async () => {
			const tmp = await useTmpDir("omp-spool-short-");
			const target = "/sessions/short.jsonl";
			// Past one spool read: the spool ends after the first.
			const rewrite = [...lines, `${JSON.stringify({ type: "custom", data: "x".repeat(LINE_STREAM_CHUNK) })}\n`];
			const backend = new StreamingMemoryBackend();
			const storage = new IndexedSessionStorage(backend);
			await storage.initialize();
			await storage.writeText(target, body);
			const reads = endSpoolReadsAt(tmp, LINE_STREAM_CHUNK);

			const failure = String(
				await rejectionOf(storage.writeLinesAtomic(target, rewrite, { expectedSize: Buffer.byteLength(body) })),
			);
			expect({
				failure,
				cut: reads.cut(),
				stored: backend.sessions.get(target),
				size: storage.statSync(target).size,
				streamed: backend.streamedBytes,
			}).toEqual({
				// The spool's own refusal, not the backend's count of what it took.
				failure: expect.stringContaining(
					`Session body spool ended at byte ${LINE_STREAM_CHUNK} of ${Buffer.byteLength(rewrite.join(""))}`,
				),
				cut: 1,
				stored: body,
				size: Buffer.byteLength(body),
				streamed: [],
			});
		},
	);

	it("hands a subclass that intercepts the line writers each rewrite's lines, still streamed past its text writers", async () => {
		class LineInterceptingStorage extends InterceptingIndexedStorage {
			override writeLinesSync(path: string, lines: Iterable<string>, options?: SessionStorageWriteOptions): void {
				const read = Array.from(lines);
				this.intercepted.push(`lines:${read.join("")}`);
				super.writeLinesSync(path, read, options);
			}

			override async writeLinesAtomic(
				path: string,
				lines: Iterable<string>,
				options?: WriteTextAtomicOptions,
			): Promise<void> {
				const read = Array.from(lines);
				this.intercepted.push(`lines:${read.join("")}`);
				await super.writeLinesAtomic(path, read, options);
			}
		}
		const backend = new StreamingMemoryBackend();
		const storage = new LineInterceptingStorage(backend);
		await storage.initialize();
		await storage.writeLinesAtomic("/sessions/atomic.jsonl", serialized(), { expectedSize: null });
		storage.writeLinesSync("/sessions/sync.jsonl", serialized(), { expectedSize: null });
		await storage.drain();
		expect({
			intercepted: storage.intercepted,
			streamed: backend.streamedBytes,
			stored: Object.fromEntries(backend.sessions),
		}).toEqual({
			intercepted: [`lines:${body}`, `lines:${body}`],
			streamed: [Buffer.byteLength(body), Buffer.byteLength(body)],
			stored: { "/sessions/atomic.jsonl": body, "/sessions/sync.jsonl": body },
		});
	});
});

describe("streamed full-write review regressions", () => {
	for (const mode of ["spool", "memory", "failed spool"] as const) {
		it.skipIf(mode !== "memory" && process.getuid === undefined)(
			`rechecks a commit guard at the end of a body from ${mode}`,
			async () => {
				const tmp = await fsp.mkdtemp(path.join(os.tmpdir(), "omp-body-guard-"));
				vi.spyOn(os, "tmpdir").mockReturnValue(tmp);
				vi.spyOn(logger, "warn").mockImplementation(() => {});
				const errors = vi.spyOn(logger, "error").mockImplementation(() => {});
				if (mode === "memory") withoutAccountId();
				const disk = mode === "failed spool" ? fillDiskUnder(tmp) : undefined;
				try {
					const backend = new StreamingMemoryBackend();
					const storage = new IndexedSessionStorage(backend);
					await storage.initialize();
					const target = "/guarded.jsonl";
					await storage.writeText(target, "previous body\n");
					let allowed = true;
					const write = backend.writeFullStream.bind(backend);
					vi.spyOn(backend, "writeFullStream").mockImplementation(async (file, chunks, length) => {
						async function* invalidated(): AsyncGenerator<Uint8Array> {
							for await (const chunk of chunks) {
								yield chunk;
								allowed = false;
							}
						}
						await write(file, invalidated(), length);
					});
					await storage.writeLinesAtomic(target, [`${"x".repeat(1024 * 1024)}\n`], {
						commitGuard: () => allowed,
					});
					expect(allowed).toBe(false);
					expect(backend.sessions.get(target)).toBe("previous body\n");
					expect(backend.streamedBytes).toEqual([]);
					expect(errors.mock.calls).toEqual([]);
					if (disk) expect(disk.refused()).toBe(1);
					expect(storage.statSync(target).size).toBe(Buffer.byteLength("previous body\n"));
				} finally {
					vi.restoreAllMocks();
					await fsp.rm(tmp, { recursive: true, force: true });
				}
			},
		);
	}

	it("requires exact bytes to confirm a failed publish", async () => {
		const backend = new StreamingMemoryBackend();
		const storage = new IndexedSessionStorage(backend);
		await storage.initialize();
		const target = "/read-back.jsonl";
		await storage.writeText(target, "old body");
		const failure = new Error("write response lost");
		vi.spyOn(backend, "writeFullStream").mockRejectedValue(failure);
		try {
			const intended = "new body 🌲\n";
			backend.sessions.set(target, "x".repeat(3 * 1024 * 1024));
			await expect(storage.writeLinesAtomic(target, [intended])).rejects.toBe(failure);
			backend.sessions.set(target, "bad body 🌲\n");
			await expect(storage.writeLinesAtomic(target, [intended])).rejects.toBe(failure);
			backend.sessions.set(target, intended);
			await expect(storage.writeLinesAtomic(target, [intended])).resolves.toBeUndefined();
			expect(storage.statSync(target).size).toBe(Buffer.byteLength(intended));
		} finally {
			vi.restoreAllMocks();
		}
	});

	// If this regresses, a failed small rewrite on a backend that reads in chunks reads back and hashes all
	// of the body the backend holds, however large, after its size already shows the rewrite is not stored.
	it("stops a chunked read-back at the first chunk past the intended size, and still confirms exact bytes", async () => {
		/** A backend that reads its bodies back in chunks of four bytes, counting the chunks it reads. */
		class ChunkedBackend extends StreamingMemoryBackend {
			chunksRead = 0;
			async *readChunks(file: string, fromByte: number, maxBytes?: number): AsyncGenerator<SessionStorageChunk> {
				yield { title: undefined };
				const bytes = Buffer.from(this.sessions.get(file) ?? "");
				const end = maxBytes === undefined ? bytes.length : Math.min(bytes.length, fromByte + maxBytes);
				for (let i = fromByte; i < end; i += 4) {
					this.chunksRead++;
					yield bytes.subarray(i, Math.min(end, i + 4));
				}
			}
		}
		const backend = new ChunkedBackend();
		const storage = new IndexedSessionStorage(backend);
		await storage.initialize();
		const target = "/chunked-read-back.jsonl";
		await storage.writeText(target, "old body");
		const failure = new Error("write response lost");
		vi.spyOn(backend, "writeFullStream").mockRejectedValue(failure);
		try {
			// Nine bytes, which the third chunk read back passes.
			const intended = "new body\n";
			// 250 chunks.
			backend.sessions.set(target, "x".repeat(1000));
			await expect(storage.writeLinesAtomic(target, [intended])).rejects.toBe(failure);
			const chunksReadPastSize = backend.chunksRead;
			backend.chunksRead = 0;
			backend.sessions.set(target, intended);
			await expect(storage.writeLinesAtomic(target, [intended])).resolves.toBeUndefined();
			expect({
				chunksReadPastSize,
				chunksReadExact: backend.chunksRead,
				size: storage.statSync(target).size,
			}).toEqual({ chunksReadPastSize: 3, chunksReadExact: 3, size: Buffer.byteLength(intended) });
		} finally {
			vi.restoreAllMocks();
		}
	});
});
