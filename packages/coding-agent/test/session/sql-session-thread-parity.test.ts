/**
 * Member-by-member parity of a storage thread client (`session/remote-session-storage.ts`) with the direct SQL
 * store it fronts (`session/sql-session-storage.ts`): the same calls, on the same database, must give the same
 * bytes, the same lines, the same optional members, and errors of the same identity after the round trip through
 * the thread. The round trip rebuilds an error from its wire form, so this is where a lost `name`, `code` or
 * message would show.
 *
 * Read at round 4 as UNKNOWN ("never read: that reader died twice without output"); this row measures it.
 *
 * The two stores run one after the other, the thread's first and its host shut down before the direct store
 * opens: one holder of the database at a time, so a difference here is the client's and not a race between two
 * writers.
 */
import { afterEach, describe, expect, it } from "bun:test";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import { sessionOpenFailure } from "@oh-my-pi/pi-coding-agent/session/session-open-failure";
import type { SessionStorage } from "@oh-my-pi/pi-coding-agent/session/session-storage";
import { SessionStorageConfigError } from "@oh-my-pi/pi-coding-agent/session/session-storage-errors";
import { SqlSessionStorage } from "@oh-my-pi/pi-coding-agent/session/sql-session-storage";
import { StorageThreadHost } from "@oh-my-pi/pi-coding-agent/session/storage-thread-host";
import {
	STORAGE_ABSENT_METHODS,
	STORAGE_ASYNC_METHODS,
	STORAGE_SPECIAL_METHODS,
	STORAGE_SYNC_METHODS,
} from "@oh-my-pi/pi-coding-agent/session/storage-thread-protocol";
import { TempDir } from "@oh-my-pi/pi-utils";
import { SQL } from "bun";
import { createAssistantMessage } from "../helpers/agent-session-setup";
import { cliDatabase, ROW_LEASE_BACKENDS } from "./sql-session-lease-fixture";

const cleanups: (() => Promise<void> | void)[] = [];
afterEach(async () => {
	for (const stop of cleanups.splice(0).reverse()) await stop();
});

const TEXT = ["first line", "sécond ligne ✓", "third\tline"].map(line => `${line}\n`).join("");

/**
 * How an error crossed: what a caller can branch on. `serverError` is whether a driver's own class survived
 * (`error instanceof SQL.PostgresError | SQL.MySQLError`), and `configError` what the CLI
 * reads to print a refusal and stop (`error instanceof SessionStorageConfigError`); only a class the storage link
 * rebuilds by name keeps either (`session/storage-thread-errors.ts`). A refusal's cause, the driver's error, is read
 * the same way.
 */
function identity(err: unknown): Record<string, unknown> {
	if (!(err instanceof Error)) return { thrown: typeof err };
	return {
		isError: true,
		name: err.name,
		code: Reflect.get(err, "code"),
		serverError: err instanceof SQL.PostgresError || err instanceof SQL.MySQLError,
		configError: err instanceof SessionStorageConfigError,
		namesThePath: err.message.includes("missing-session.jsonl"),
		cause: err.cause instanceof Error ? identity(err.cause) : undefined,
	};
}

/**
 * Every member a caller can reach, and whether this store offers it. The two a client cannot mirror are left out
 * and checked on their own below ({@link STORAGE_ABSENT_METHODS}), so an undocumented omission still shows here.
 */
function members(store: SessionStorage): Record<string, boolean> {
	const names = [...STORAGE_SYNC_METHODS, ...STORAGE_ASYNC_METHODS, ...STORAGE_SPECIAL_METHODS].sort();
	const offered: Record<string, boolean> = {};
	for (const name of names) offered[name] = typeof Reflect.get(store, name) === "function";
	return offered;
}

/** Whether the store offers each member the protocol says no client mirrors. */
function absentMembers(store: SessionStorage): Record<string, boolean> {
	const offered: Record<string, boolean> = {};
	for (const name of [...STORAGE_ABSENT_METHODS].sort()) {
		offered[name] = typeof Reflect.get(store, name) === "function";
	}
	return offered;
}

/** The same calls on `store`, under `dir`, as a caller makes them. */
async function probe(store: SessionStorage, dir: string): Promise<Record<string, unknown>> {
	const file = `${dir}/one.jsonl`;
	const missing = `${dir}/missing-session.jsonl`;
	store.ensureDirSync(dir);
	await store.writeText(file, TEXT);
	await store.drain();
	// A store loads no row when it opens; a launch in the project loads its session directory first, and the
	// synchronous view (`listFilesSync`, `statSync`) refuses a directory it has not loaded.
	await store.refresh?.({ dirs: [dir] });

	const lines: string[] = [];
	// The visitor's `true` stops the scan, so a reader that wants every line answers `false`.
	await store.scanLines?.(file, line => {
		lines.push(line);
		return false;
	});
	const listed = store.listFilesSync(dir, "*.jsonl").map(entry => entry.slice(entry.lastIndexOf("/") + 1));
	const readMissing = await store.readText(missing).then(
		value => ({ resolved: value }),
		(err: unknown) => identity(err),
	);
	const statMissing = ((): Record<string, unknown> => {
		try {
			return { resolved: store.statSync(missing).size };
		} catch (err) {
			return identity(err);
		}
	})();
	const bytes = await store.readBytesRange?.(file, 0, 16);
	return {
		text: await store.readText(file),
		bytes: [...new Uint8Array(bytes ?? new Uint8Array())],
		exists: { file: store.existsSync(file), missing: store.existsSync(missing) },
		size: store.statSync(file).size,
		listed: listed.sort(),
		lines,
		readMissing,
		statMissing,
		members: members(store),
		absentMembers: absentMembers(store),
		writer: await writerSurface(store, dir),
		atomic: await atomicSurface(store, dir),
		claims: await claimSurface(store, dir),
		iterators: await iteratorSurface(store, file),
	};
}

/** `openWriter` and the writer it hands back, which crosses the link as a remote object. */
async function writerSurface(store: SessionStorage, dir: string): Promise<Record<string, unknown>> {
	const path = `${dir}/writer.jsonl`;
	const reported: string[] = [];
	const writer = store.openWriter(path, { flags: "a", onError: err => reported.push(err.name) });
	const openAtStart = writer.isOpen();
	await writer.append("writer one\n");
	const hasAppendSync = typeof writer.appendSync === "function";
	writer.appendSync?.("writer two\n");
	await writer.flush();
	const hasFlushSync = typeof writer.flushSync === "function";
	writer.flushSync?.();
	const errorWhileOpen = writer.getError()?.name;
	await writer.close();
	const openAfterClose = writer.isOpen();
	await store.drain();
	return {
		openAtStart,
		openAfterClose,
		hasAppendSync,
		hasFlushSync,
		errorWhileOpen,
		reported,
		text: await store.readText(path),
		size: store.statSync(path).size,
	};
}

/** The atomic writes, including one a guard refuses. */
async function atomicSurface(store: SessionStorage, dir: string): Promise<Record<string, unknown>> {
	const path = `${dir}/atomic.jsonl`;
	const guarded = `${dir}/guarded.jsonl`;
	await store.writeTextAtomic(path, TEXT);
	const hasWriteLinesAtomic = typeof store.writeLinesAtomic === "function";
	await store.writeLinesAtomic?.(path, ["atomic one\n", "atomic two\n"]);
	// A guard that answers false: the store must write nothing, with no error to the caller.
	const refused = await store.writeTextAtomic(guarded, TEXT, { commitGuard: () => false }).then(
		() => ({ threw: false }),
		(err: unknown) => identity(err),
	);
	await store.drain();
	return {
		hasWriteLinesAtomic,
		text: await store.readText(path),
		refused,
		guardedExists: store.existsSync(guarded),
	};
}

/**
 * Whether a holder of `sessionId` is there (`want`) within the bound. On PostgreSQL and MySQL the claim statement
 * and its release both run behind the call, so one read right after `claimSession` measures that statement's
 * timing and not the surface. Real time, with the same bound on both stores: the wait is for a database, and a
 * fake clock does not make its row appear.
 */
async function holderWithin(store: SessionStorage, sessionId: string, want: boolean): Promise<boolean> {
	const deadline = Date.now() + 10_000;
	for (;;) {
		const holder = await store.sessionClaimHolder?.(sessionId);
		if ((holder !== undefined) === want) return true;
		if (Date.now() >= deadline) return false;
		await Bun.sleep(25);
	}
}

/** The claim surface: one claim taken, read back, and given up. */
async function claimSurface(store: SessionStorage, dir: string): Promise<Record<string, unknown>> {
	// One session id per store: the two run against the same database, and a lease the first gave up a moment ago
	// must not read as the second's.
	const sessionId = `parity-claim-${dir.slice(dir.lastIndexOf("/") + 1)}`;
	const path = `${dir}/claimed.jsonl`;
	const lostBefore = store.sessionClaimLost?.(sessionId);
	const release = store.claimSession?.(sessionId, path, { writer: true }) ?? null;
	const held = release !== null;
	// A second claim of the same journal in this process is refused, not admitted beside the first.
	const second = store.claimSession?.(sessionId, path, { writer: true }) ?? null;
	store.holdPath?.(dir);
	store.releasePath?.(dir);
	const holderAppeared = await holderWithin(store, sessionId, true);
	const holder = await store.sessionClaimHolder?.(sessionId);
	const lostWhileHeld = store.sessionClaimLost?.(sessionId);
	release?.();
	second?.();
	return {
		lostBefore,
		held,
		secondRefused: second === null,
		holderAppeared,
		holderIsThisProcess: holder?.pid === process.pid,
		holderHostIsString: typeof holder?.host === "string",
		lostWhileHeld,
		holderGoneAfterRelease: await holderWithin(store, sessionId, false),
	};
}

/** `readChunks` and `readChunksRefreshing`, which cross the link as remote iterators. */
async function iteratorSurface(store: SessionStorage, file: string): Promise<Record<string, unknown>> {
	const read = async (iterable: AsyncIterable<Uint8Array> | undefined): Promise<string> => {
		if (!iterable) return "";
		let text = "";
		for await (const chunk of iterable) text += new TextDecoder().decode(chunk);
		return text;
	};
	// An early return: the thread must end the iterator it opened for this client.
	let firstChunkBytes = 0;
	if (store.readChunks) {
		for await (const chunk of store.readChunks(file)) {
			firstChunkBytes = chunk.byteLength;
			break;
		}
	}
	return {
		hasReadChunks: typeof store.readChunks === "function",
		hasReadChunksRefreshing: typeof store.readChunksRefreshing === "function",
		chunks: await read(store.readChunks?.(file)),
		fromByte: await read(store.readChunks?.(file, 6)),
		refreshing: await read(store.readChunksRefreshing?.(file)),
		readSomethingFirst: firstChunkBytes > 0,
	};
}

/** The storage thread on `dsn`, and its client; the host is shut down before the direct store opens. */
async function throughThread(dsn: string, dir: string): Promise<Record<string, unknown>> {
	const host = await StorageThreadHost.start({
		dsn,
		poolMax: 2,
		idleTimeoutSeconds: 20,
		createTable: true,
		source: "OMP_SESSION_SQL_DSN_FILE",
		dsnFile: "(test)",
		openOnFirstUse: false,
	});
	try {
		return await probe(host.main, dir);
	} finally {
		await host.shutdown();
	}
}

/** A direct store on `dsn`, opened as the storage thread opens its own. */
async function directly(dsn: string, dir: string): Promise<Record<string, unknown>> {
	const client = new SQL(dsn, { max: 2 });
	try {
		const store = await SqlSessionStorage.create({ client, claims: true, createTable: true });
		const read = await probe(store, dir);
		await store.releaseHeldClaims?.();
		return read;
	} finally {
		await client.end();
	}
}

for (const { adapter, url } of ROW_LEASE_BACKENDS) {
	describe.skipIf(!url)(`a storage thread client matches the direct store on ${adapter}`, () => {
		it("answers every call as the direct store does, errors included", async () => {
			await using db = await cliDatabase(adapter, url ?? "");
			const dir = TempDir.createSync("@omp-thread-parity-");
			cleanups.push(() => dir.remove());

			const fromThread = await throughThread(db.dsn, dir.join("thread"));
			const fromDirect = await directly(db.dsn, dir.join("direct"));

			// The instrument read something: the direct store's own probe read the bytes back, saw lines, and both
			// stores' claim probes saw a holder, so the claim surface below compares two readings and not two blanks.
			const directClaims = fromDirect.claims as Record<string, unknown>;
			const threadClaims = fromThread.claims as Record<string, unknown>;
			expect({
				text: fromDirect.text,
				sawLines: (fromDirect.lines as string[]).length > 0,
				directHolder: directClaims.holderAppeared,
				threadHolder: threadClaims.holderAppeared,
			}).toEqual({ text: TEXT, sawLines: true, directHolder: true, threadHolder: true });

			// One measured difference this row does not fix: the thread serves every member of the writer protocol,
			// so a client's writer offers the synchronous flush the SQL store's writer does not have, and a caller
			// that feature-tests `writer.flushSync` reads the link's answer. The fix belongs to the writer
			// `exportClass` in `src/session/storage-thread-entry.ts` (which already calls `w.flushSync?.()`, so the
			// call is a silent no-op) together with the mirroring `RemoteSessionStorage` does for the store's own
			// members; that file is another member's. Pinned here so a change in either direction shows up.
			const directWriter = fromDirect.writer as Record<string, unknown>;
			const threadWriter = fromThread.writer as Record<string, unknown>;
			expect([directWriter.hasFlushSync, threadWriter.hasFlushSync]).toEqual([false, true]);
			expect(fromThread).toEqual({
				...fromDirect,
				writer: { ...directWriter, hasFlushSync: threadWriter.hasFlushSync },
			});
		}, 180_000);

		it("writes the same session transcript through the thread as the direct store writes", async () => {
			await using db = await cliDatabase(adapter, url ?? "");
			const dir = TempDir.createSync("@omp-thread-parity-");
			cleanups.push(() => dir.remove());

			const write = async (storage: SessionStorage, project: string): Promise<string[]> => {
				const manager = SessionManager.create(dir.join(project), dir.join(`${project}-sessions`), storage);
				manager.appendMessage({ role: "user", content: [{ type: "text", text: "one" }], timestamp: 1 });
				manager.appendMessage(createAssistantMessage("two"));
				await manager.flush();
				const text = await storage.readText(String(manager.getSessionFile()));
				await manager.close();
				// The entry kinds in order: the transcript's shape, without its ids and times.
				return text
					.split("\n")
					.filter(line => line.length > 0)
					.map(line => String((JSON.parse(line) as { type?: unknown }).type));
			};

			const host = await StorageThreadHost.start({
				dsn: db.dsn,
				poolMax: 2,
				idleTimeoutSeconds: 20,
				createTable: true,
				source: "OMP_SESSION_SQL_DSN_FILE",
				dsnFile: "(test)",
				openOnFirstUse: false,
			});
			let viaThread: string[];
			try {
				viaThread = await write(host.main, "thread-project");
			} finally {
				await host.shutdown();
			}

			const client = new SQL(db.dsn, { max: 2 });
			try {
				const store = await SqlSessionStorage.create({ client, claims: true, createTable: true });
				const viaDirect = await write(store, "direct-project");
				await store.releaseHeldClaims?.();
				expect(viaDirect.length).toBeGreaterThan(1);
				expect(viaThread).toEqual(viaDirect);
			} finally {
				await client.end();
			}
		}, 180_000);

		it("fails a call after a failed open as the direct store does", async () => {
			await using db = await cliDatabase(adapter, url ?? "");
			const dir = TempDir.createSync("@omp-thread-parity-");
			cleanups.push(() => dir.remove());
			const file = `${dir.path()}/one.jsonl`;
			// A database that does not exist on the same server: the open fails when the first call needs it. This is
			// the open failure a client sees — `openOnFirstUse` (the CLI's `--no-session`), where the store opens
			// behind the first call rather than at startup.
			const bad = new URL(db.dsn);
			bad.pathname = "/omp_parity_no_such_database";
			const badDsn = bad.toString();

			const host = await StorageThreadHost.start({
				dsn: badDsn,
				poolMax: 1,
				idleTimeoutSeconds: 20,
				createTable: true,
				source: "OMP_SESSION_SQL_DSN_FILE",
				dsnFile: "(test)",
				openOnFirstUse: true,
			});
			let viaThread: Record<string, unknown>;
			let thrownViaThread: unknown;
			try {
				viaThread = await host.main.readText(file).then(
					() => ({ resolved: true }),
					(err: unknown) => {
						thrownViaThread = err;
						return identity(err);
					},
				);
			} finally {
				await host.shutdown();
			}

			const client = new SQL(badDsn, { max: 1 });
			let viaDirect: Record<string, unknown>;
			let thrownDirectly: unknown;
			try {
				// The refusal the configuration gives a direct store's deferred open (`session-storage-config.ts`), the
				// one the storage thread gives its own (`storage-thread-entry.ts`).
				const store = SqlSessionStorage.createOnFirstUse({ client, claims: true, createTable: true }, err =>
					sessionOpenFailure("OMP_SESSION_SQL_DSN_FILE", "(test)", err),
				);
				viaDirect = await store.readText(file).then(
					() => ({ resolved: true }),
					(err: unknown) => {
						thrownDirectly = err;
						return identity(err);
					},
				);
			} finally {
				await client.end().catch(() => undefined);
			}

			// The instrument saw an open failure at all, from a server that answered: the refusal, and under it the
			// client's error. This repository holds a client's error (`SqlDriverError`), so the server's own error is
			// what a held error keeps as `driverError` — under the store's own refusal, where the store refused —
			// and the storage thread's refusal must hold the same one, of the same class.
			const heldUnder = (thrown: unknown): Record<string, unknown> => {
				let at: unknown = thrown instanceof Error ? thrown.cause : undefined;
				for (let depth = 0; depth < 6 && at instanceof Error; depth++) {
					if (at instanceof SQL.PostgresError || at instanceof SQL.MySQLError) break;
					const held: unknown = Reflect.get(at, "driverError");
					at = held === undefined ? at.cause : held;
				}
				return identity(at);
			};
			expect({
				configError: viaDirect.configError,
				causeServerError: heldUnder(thrownDirectly).serverError,
			}).toEqual({
				configError: true,
				causeServerError: true,
			});
			expect(viaThread).toEqual(viaDirect);
			expect(heldUnder(thrownViaThread)).toEqual(heldUnder(thrownDirectly));
		}, 180_000);
	});
}
