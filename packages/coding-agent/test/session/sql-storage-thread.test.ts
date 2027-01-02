/**
 * The session storage thread (`session/storage-thread-host.ts`): on PostgreSQL and MySQL/MariaDB the one store lives
 * on its own thread, and main and each subagent worker are its clients.
 *
 * - Ordering: main reads every entry a worker client wrote once the worker answers.
 * - Lease: the storage thread holds the lease of a session a worker client writes, under the one store main's
 *   sessions are held by; another holder cannot open it.
 * - Worker death: a worker client's accepted entries survive its end, and the storage thread gives back its claim,
 *   so main goes on in the session.
 * - R-death: the storage thread's death ends the process non-zero, loudly; a client's synchronous call held open at
 *   the death wakes on the death word within a bound, though main's loop never answers it.
 * - R-exit: at exit the store drains the entries it accepted and releases the session's claim before the process ends.
 * - R-held: entries a worker client's session made while the store refused it, or while its scope loaded, survive the
 *   worker's death: the storage thread owns them (its spool) and writes them once the store answers again, then
 *   gives back the claim, and main goes on in the session.
 * - Shared coordination (review fix 5): a journal a worker client's manager settles reaches main's listeners.
 * - A client's spool (no server): putting back a whole body the store refused keeps the entries accepted after it,
 *   on its own path and on a path whose entries the body carried.
 *
 * PostgreSQL and MySQL/MariaDB when `OMP_TEST_SQL_POSTGRES_URL` / `OMP_TEST_SQL_MYSQL_URL` name a server; the spool's
 * rows run on every host.
 */
import { afterEach, describe, expect, it } from "bun:test";
import * as path from "node:path";
import { RemoteSessionStorage } from "@oh-my-pi/pi-coding-agent/session/remote-session-storage";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import { FileSessionStorage } from "@oh-my-pi/pi-coding-agent/session/session-storage";
import { SESSION_LEASE_HEARTBEAT_MS, SqlSessionStorage } from "@oh-my-pi/pi-coding-agent/session/sql-session-storage";
import { StorageThreadHost } from "@oh-my-pi/pi-coding-agent/session/storage-thread-host";
import {
	type BindingTable,
	ClientSpool,
	Transcript,
	type TranscriptSpool,
} from "@oh-my-pi/pi-coding-agent/session/storage-thread-spool";
import { TempDir } from "@oh-my-pi/pi-utils";
import { SQL } from "bun";
import { createAssistantMessage } from "../helpers/agent-session-setup";
import { type FaultThread, startFaultThread } from "./fixtures/storage-thread-fault-host";
import { cliDatabase, ROW_LEASE_BACKENDS } from "./sql-session-lease-fixture";

const CLIENT_FIXTURE = new URL("./fixtures/storage-thread-client.ts", import.meta.url).href;
const PROCESS_FIXTURE = path.join(import.meta.dir, "fixtures", "storage-thread-process.ts");
const REJECTION_FIXTURE = path.join(import.meta.dir, "fixtures", "storage-thread-rejection-process.ts");

type Answer =
	| { type: "flushed"; file: string; sessionId: string }
	| { type: "made"; file: string; sessionId: string }
	| { type: "closed" }
	| { type: "error"; message: string };

/** A worker client's woken synchronous call must stop within this long of the storage thread's death. */
const DEATH_WAKE_BOUND_MS = 2_000;

/** A one-shot CLI command must have exited this long after it printed its answer (the storage thread holds nothing open). */
const CLI_EXIT_BOUND_MS = 20_000;

/**
 * How long the same command may take to exit with the store on main, the control: that store's pool closes an idle
 * connection only after its idle timeout, twice the lease heartbeat (`session-storage-config.ts`), and on
 * PostgreSQL the open connection (postgres.js) keeps the process alive until then.
 */
const MAIN_EXIT_BOUND_MS = CLI_EXIT_BOUND_MS + 2 * SESSION_LEASE_HEARTBEAT_MS;

const cleanups: (() => Promise<void> | void)[] = [];
afterEach(async () => {
	for (const cleanup of cleanups.splice(0).reverse()) {
		try {
			await cleanup();
		} catch {}
	}
});

/** What a worker client needs of its storage thread's host: a `StorageThreadHost`, or a row's own {@link faultThread}. */
type ClientHost = Pick<StorageThreadHost, "capabilities" | "clientEnds" | "clientClosed">;

/** A worker client of `host`, and a way to wait for its next answer. */
function workerClient(host: ClientHost, name: string) {
	const worker = new Worker(CLIENT_FIXTURE, { type: "module" });
	const answers: Answer[] = [];
	const waiters: ((answer: Answer) => void)[] = [];
	worker.addEventListener("message", (event: MessageEvent) => {
		const answer = event.data as Answer;
		const waiter = waiters.shift();
		if (waiter) waiter(answer);
		else answers.push(answer);
	});
	const next = (): Promise<Answer> => {
		const ready = answers.shift();
		if (ready) return Promise.resolve(ready);
		return new Promise<Answer>((resolve, reject) => {
			const timer = setTimeout(() => reject(new Error(`${name}: no answer in 30 s`)), 30_000);
			waiters.push(answer => {
				clearTimeout(timer);
				resolve(answer);
			});
		});
	};
	let ended = false;
	const end = () => {
		if (ended) return;
		ended = true;
		worker.terminate();
		host.clientClosed(name);
	};
	cleanups.push(end);
	return {
		worker,
		next,
		end,
		start(options: {
			cwd: string;
			sessionDir: string;
			count: number;
			label: string;
			file?: string;
			announce?: boolean;
		}) {
			const { ends, transfer } = host.clientEnds(name);
			worker.postMessage({ type: "start", ends, capabilities: host.capabilities, ...options }, transfer);
		},
		post(message: unknown) {
			worker.postMessage(message);
		},
	};
}

async function flushed(answer: Promise<Answer>): Promise<{ file: string; sessionId: string }> {
	const got = await answer;
	if (got.type !== "flushed") throw new Error(`expected flushed, got ${JSON.stringify(got)}`);
	return got;
}

/** What an independent store on its own client reads at `file`: the database's content, not the thread's. */
async function storedText(dsn: string, file: string): Promise<string> {
	const client = new SQL(dsn, { max: 1 });
	try {
		const store = await SqlSessionStorage.create({ client, claims: false, createTable: false });
		return await store.readText(file);
	} finally {
		await client.end();
	}
}

/** The lease rows of `sessionId` in the CLI's default lease table. */
async function leaseRows(sql: InstanceType<typeof SQL>, sessionId: string): Promise<{ pid: number }[]> {
	const rows: { pid: number | string }[] =
		await sql`SELECT pid FROM omp_session_leases WHERE session_id = ${sessionId}`;
	return rows.map(row => ({ pid: Number(row.pid) }));
}

/** The store half of the holder of `sessionId`'s lease row (`SqlSessionStorage`: 16 hex digits, then the claim's own). */
async function leaseStore(sql: InstanceType<typeof SQL>, sessionId: string): Promise<string | undefined> {
	const rows: { holder: string }[] = await sql`SELECT holder FROM omp_session_leases WHERE session_id = ${sessionId}`;
	return rows.length === 1 ? rows[0]?.holder.slice(0, 16) : undefined;
}

/**
 * Hold every read of the session table from other connections, as a long statement on the server would: a session's
 * scope load then stays in flight until `release`.
 */
async function lockSessionTable(
	adapter: string,
	dsn: string,
	table = "omp_session_files",
): Promise<{ release(): Promise<void> }> {
	const locker = new SQL(dsn, { max: 1 });
	cleanups.push(() => locker.end());
	let released = false;
	const once = async (statement: string): Promise<void> => {
		if (released) return;
		released = true;
		await locker.unsafe(statement);
	};
	if (adapter === "postgres") {
		await locker.unsafe("BEGIN");
		await locker.unsafe(`LOCK TABLE ${table} IN ACCESS EXCLUSIVE MODE`);
		return { release: () => once("COMMIT") };
	}
	await locker.unsafe(`LOCK TABLES ${table} WRITE`);
	return { release: () => once("UNLOCK TABLES") };
}

async function waitFor(check: () => Promise<boolean>, ms: number): Promise<boolean> {
	const end = Date.now() + ms;
	while (Date.now() < end) {
		if (await check()) return true;
		await Bun.sleep(100);
	}
	return check();
}

/** Turn texts in `content`, in order. */
function turns(content: string, label: string): string[] {
	// Word-bounded: "flushed turn 0" must not match inside "unflushed turn 0".
	return [...content.matchAll(new RegExp(`\\b${label} \\d+`, "g"))].map(match => match[0]);
}

async function startHost(dsn: string): Promise<StorageThreadHost> {
	const host = await StorageThreadHost.start({
		dsn,
		poolMax: 2,
		idleTimeoutSeconds: 20,
		createTable: true,
		openOnFirstUse: false,
		source: "OMP_SESSION_SQL_DSN_FILE",
		dsnFile: "the row's own database",
	});
	cleanups.push(() => host.shutdown());
	return host;
}

/**
 * A database that refuses writes and accepts them again, as a server in recovery or one set read-only does (a lost
 * connection is not a refusal: the store's queue waits it out). PostgreSQL: the database's transactions become
 * read-only (new connections; the open ones are ended). MySQL/MariaDB: the server becomes read-only, which only a
 * user without the admin privilege meets, so the storage thread connects as such a user (`dsn`).
 */
async function refusingDatabase(
	adapter: string,
	db: { dsn: string; sql: InstanceType<typeof SQL> },
): Promise<{ dsn: string; refuse(): Promise<void>; accept(): Promise<void> }> {
	const url = new URL(db.dsn);
	const name = decodeURIComponent(url.pathname.slice(1));
	if (adapter === "postgres") {
		const readOnly = async (on: boolean) => {
			await db.sql.unsafe(`ALTER DATABASE "${name}" SET default_transaction_read_only = ${on ? "on" : "off"}`);
			await db.sql`SELECT pg_terminate_backend(pid) FROM pg_stat_activity WHERE datname = ${name} AND pid <> pg_backend_pid()`;
		};
		return { dsn: db.dsn, refuse: () => readOnly(true), accept: () => readOnly(false) };
	}
	const user = `held_${process.pid}_${Date.now() % 1_000_000}`;
	await db.sql.unsafe(`CREATE USER '${user}'@'%' IDENTIFIED BY 'held'`);
	await db.sql.unsafe(`GRANT ALL PRIVILEGES ON \`${name}\`.* TO '${user}'@'%'`);
	const readOnly = async (on: boolean) => {
		await db.sql.unsafe(`SET GLOBAL read_only = ${on ? "ON" : "OFF"}`);
	};
	cleanups.push(async () => {
		await readOnly(false);
		await db.sql.unsafe(`DROP USER '${user}'@'%'`);
	});
	url.username = user;
	url.password = "held";
	return { dsn: url.toString(), refuse: () => readOnly(true), accept: () => readOnly(false) };
}

function runProcess(dsn: string, mode: "death" | "exit" | "death-sync", dir: string) {
	const child = Bun.spawn([process.execPath, PROCESS_FIXTURE], {
		cwd: path.join(import.meta.dir, "..", ".."),
		env: { ...process.env, STORAGE_THREAD_DSN: dsn, STORAGE_THREAD_MODE: mode, STORAGE_THREAD_DIR: dir },
		stdout: "pipe",
		stderr: "pipe",
	});
	return (async () => {
		const [stdout, stderr, code] = await Promise.all([
			new Response(child.stdout).text(),
			new Response(child.stderr).text(),
			child.exited,
		]);
		const file = /^FILE (.+)$/m.exec(stdout)?.[1];
		const sessionId = /^SESSION (.+)$/m.exec(stdout)?.[1];
		return { stdout, stderr, code, file, sessionId };
	})();
}

/** A session the storage thread wrote and closed: its journal holds one turn and the store holds no lease of it. */
async function seeded(
	dsn: string,
	sql: InstanceType<typeof SQL>,
): Promise<{ host: StorageThreadHost; file: string; sessionId: string }> {
	const dir = TempDir.createSync("@omp-storage-thread-");
	cleanups.push(() => dir.remove());
	const host = await startHost(dsn);
	const manager = SessionManager.create(dir.join("project"), dir.join("sessions"), host.main);
	manager.appendMessage({
		role: "user",
		content: [{ type: "text", text: "original turn 0" }],
		timestamp: Date.now(),
	});
	manager.appendMessage(createAssistantMessage("original reply"));
	await manager.flush();
	const file = manager.getSessionFile();
	if (!file) throw new Error("UNKNOWN: the seeding manager allocated no journal file");
	const sessionId = manager.getSessionId();
	// The store holds this session's lease while the manager has it: what the rows below watch go away.
	expect(await leaseRows(sql, sessionId)).toEqual([{ pid: process.pid }]);
	await manager.close();
	expect(turns(await storedText(dsn, file), "original turn")).toEqual(["original turn 0"]);
	return { host, file, sessionId };
}

/** {@link startFaultThread}, ended with the row that spawned it. */
async function faultThread(dsn: string): Promise<FaultThread> {
	const thread = await startFaultThread(dsn);
	cleanups.push(() => thread.terminate());
	return thread;
}

/**
 * One more client of `host`, driven from this thread (a worker client's calls with no worker process), and an `end`
 * that closes it exactly as the host does when a worker dies: the shared coordination slot it set clears once the
 * storage thread has taken the close in.
 */
async function reviewPeer(host: StorageThreadHost, name: string) {
	const { ends } = host.clientEnds(name);
	const storage = new RemoteSessionStorage(ends, host.capabilities, { spool: true, onSyncFailure: err => err });
	const end = async (): Promise<void> => {
		const cleared = host.main.coordination.whenClear("storage-thread-row", name);
		host.clientClosed(name);
		await cleared;
		storage.close("the row sent the worker's exit notice");
		ends.framePort.close();
		ends.replyPort.close();
	};
	storage.coordination.put("storage-thread-row", name, true);
	expect(await storage.coordination.get("storage-thread-row", name)).toBe(true);
	return { storage, end };
}

/** One entry a client's manager made, as its spool holds it. */
function spooled(id: string, parentId: string | null): { id: string; parentId: string | null; line: string } {
	return { id, parentId, line: `${JSON.stringify({ type: "custom", id, parentId, customType: "spool" })}\n` };
}

const SPOOL_HEADER = `${JSON.stringify({ type: "session", version: 3, id: "spool", cwd: "/spool" })}\n`;

/** A client's spool over keys kept in a map, as the thread's path records keep them (`storage-thread-entry`). */
function testSpool(): ClientSpool {
	const installed = new Map<string, Transcript>();
	const bindings: BindingTable = {
		installedAt: key => installed.get(key),
		install(transcript) {
			transcript.state = "bound";
			transcript.grant = false;
			transcript.keys.add(transcript.key);
			transcript.revision++;
			installed.set(transcript.key, transcript);
		},
		released() {},
		attemptStarted() {},
		attemptEnded() {},
	};
	return new ClientSpool(bindings);
}

/** The one spool of `spool` that holds entries. */
function only(spool: ClientSpool): TranscriptSpool {
	const [held] = spool.pendingSpools();
	if (!held) throw new Error("UNKNOWN: the spool holds no entry");
	return held;
}

describe("a client's spool", () => {
	// The client sent a whole body of its transcript, then an append made after it. The body's entry stays spooled
	// until a read of the store shows it: a refusal retires the attempt and keeps both entries, and an answer the read
	// does not bear out (the store said it wrote, but holds other content) keeps them too; the adoption writes both.
	// The control: the store took the body, the read shows its entry, and only the later append stays for the adoption
	// to write.
	for (const answer of ["refused", "answered, the read shows other content", "answered (control)"] as const) {
		it(`keeps an append accepted after a whole body the store ${answer}`, async () => {
			using tmp = TempDir.createSync("@omp-spool-");
			const file = tmp.join("session.jsonl");
			const storage = new FileSessionStorage();
			const spool = testSpool();
			const transcript = new Transcript("spool", file, "bound");
			const writer = spool.attach("w", transcript);
			const before = spooled("b1000001", null);
			const later = spooled("b1000002", before.id);
			const body = SPOOL_HEADER + before.line;
			await storage.writeText(file, SPOOL_HEADER);
			spool.accept(writer, file, [before], SPOOL_HEADER, true);
			const attempt = spool.stage(file, "w", transcript, false, Buffer.byteLength(SPOOL_HEADER), false);
			if (!attempt) throw new Error("UNKNOWN: a spooling client staged no attempt");
			spool.accept(writer, file, [later], undefined, true);
			expect(spool.pendingCount(only(spool))).toBe(2);
			if (answer === "answered (control)") await storage.writeText(file, body);
			await spool.answer(attempt, Promise.resolve(answer === "refused" ? "refused" : "answered"), storage);
			const held = only(spool);
			const pending = spool.pendingCount(held);
			const adopted = await spool.settle(storage, held);
			const persisted = (await storage.readText(file))
				.trim()
				.split("\n")
				.slice(1)
				.map(line => JSON.parse(line).id);
			expect({ pending, adopted, persisted, unresolved: spool.unresolved().length }).toEqual({
				pending: answer === "answered (control)" ? 1 : 2,
				adopted: "confirmed",
				persisted: [before.id, later.id],
				unresolved: 0,
			});
		});
	}

	// A manager moved its session (the thread moved its transcript from a to b), and handed entries naming either
	// key: all of them are the transcript's, whichever key they name. A body of the transcript at b is in flight, and
	// an entry accepted after it joins them. A refusal keeps all three. The control: the store took the body, its read
	// at b shows the two it holds, and only the later one stays.
	for (const refused of [false, true]) {
		it(`keeps a moved transcript's entries while a whole body of it is ${refused ? "refused" : "taken (control)"}`, async () => {
			using tmp = TempDir.createSync("@omp-spool-");
			const a = tmp.join("a.jsonl");
			const b = tmp.join("b.jsonl");
			const storage = new FileSessionStorage();
			const spool = testSpool();
			const transcript = new Transcript("spool", a, "bound");
			const writer = spool.attach("w", transcript);
			const moved = spooled("a1000001", null);
			const carried = spooled("b1000001", moved.id);
			const after = spooled("b1000002", carried.id);
			spool.accept(writer, a, [moved], SPOOL_HEADER, true);
			// The move, as the thread settles it: the transcript is installed at b now.
			transcript.key = b;
			transcript.keys.add(b);
			transcript.revision++;
			const acceptedAtOldKey = spool.accept(writer, a, [carried], undefined, true);
			const body = SPOOL_HEADER + moved.line + carried.line;
			const attempt = spool.stage(b, "w", transcript, false, null, false);
			if (!attempt) throw new Error("UNKNOWN: a spooling client staged no attempt");
			const staged = spool.pendingCount(only(spool));
			spool.accept(writer, b, [after], undefined, true);
			if (!refused) await storage.writeText(b, body);
			await spool.answer(attempt, Promise.resolve(refused ? "refused" : "answered"), storage);
			expect({ acceptedAtOldKey, staged, left: spool.pendingCount(only(spool)) }).toEqual({
				acceptedAtOldKey: true,
				staged: 2,
				left: refused ? 3 : 1,
			});
		});
	}

	// A read of the key (a flush's) shows another session's transcript, which holds an entry with the id of the
	// spooled one: ids are unique within one session only, so the entry stays spooled, and the adoption writes nothing
	// after that transcript. Control: the key holds the entry in the transcript's own session.
	for (const otherSession of [false, true]) {
		it(`keeps a spooled entry when a read of its key shows ${otherSession ? "another session with the same id" : "it in its own session (control)"}`, async () => {
			using tmp = TempDir.createSync("@omp-spool-");
			const file = tmp.join("session.jsonl");
			const storage = new FileSessionStorage();
			const spool = testSpool();
			const writer = spool.attach("w", new Transcript("spool", file, "bound"));
			const kept = spooled("b1000001", null);
			const other = `${JSON.stringify({ type: "session", version: 3, id: "other", cwd: "/spool" })}\n`;
			spool.accept(writer, file, [kept], SPOOL_HEADER, true);
			const held = only(spool);
			await storage.writeText(file, (otherSession ? other : SPOOL_HEADER) + kept.line);
			await spool.prune(storage, file, 0);
			const pending = spool.pendingCount(held);
			expect({ pending, adopted: await spool.settle(storage, held) }).toEqual(
				otherSession ? { pending: 1, adopted: "diverged" } : { pending: 0, adopted: "confirmed" },
			);
		});
	}

	// Where the store holds no file, the adoption makes one only for a first create: a transcript reserved by a lazy
	// create whose create the store never answered. A transcript installed at the key (a verified open found it), or
	// a reserved one whose create the store answered (even when the read after it failed), is gone: a drop removed it,
	// and the adoption makes no file again. Control: the first create, which the adoption completes.
	for (const how of ["installed", "create answered", "first create (control)"] as const) {
		it(`${how === "first create (control)" ? "makes the file of a first create (control)" : `makes no file again for a transcript ${how === "installed" ? "installed at the key" : "whose create the store answered"}`}`, async () => {
			using tmp = TempDir.createSync("@omp-spool-");
			const file = tmp.join("session.jsonl");
			const storage = new FileSessionStorage();
			const spool = testSpool();
			const transcript = new Transcript("spool", file, how === "installed" ? "bound" : "pending");
			const writer = spool.attach("w", transcript);
			const kept = spooled("b1000001", null);
			spool.accept(writer, file, [kept], SPOOL_HEADER, true);
			if (how === "create answered") {
				const attempt = spool.stage(file, "w", transcript, true, null, false);
				if (!attempt) throw new Error("UNKNOWN: a spooling client staged no attempt");
				// The store says it wrote; the read after it finds no file (a drop removed it since).
				await spool.answer(attempt, Promise.resolve("answered"), storage);
			}
			const adopted = await spool.settle(storage, only(spool));
			expect({ adopted, stored: await storage.readText(file).catch(() => "absent") }).toEqual(
				how === "first create (control)"
					? { adopted: "confirmed", stored: SPOOL_HEADER + kept.line }
					: { adopted: "dropped", stored: "absent" },
			);
		});
	}
});

for (const { adapter, url } of ROW_LEASE_BACKENDS) {
	describe.skipIf(!url)(`the session storage thread on ${adapter}`, () => {
		it("main reads every entry a worker client wrote once the worker answers", async () => {
			await using db = await cliDatabase(adapter, url ?? "");
			const dir = TempDir.createSync("@omp-storage-thread-");
			cleanups.push(() => dir.remove());
			const host = await startHost(db.dsn);
			const client = workerClient(host, "w-order");
			client.start({ cwd: dir.join("project"), sessionDir: dir.join("sessions"), count: 20, label: "worker turn" });
			const { file } = await flushed(client.next());
			const expected = Array.from({ length: 20 }, (_, i) => `worker turn ${i}`);
			expect(turns(await host.main.readText(file), "worker turn")).toEqual(expected);
			expect(turns(await storedText(db.dsn, file), "worker turn")).toEqual(expected);
		}, 90_000);

		it("holds the lease of a session a worker client writes, so another holder never writes it", async () => {
			await using db = await cliDatabase(adapter, url ?? "");
			const dir = TempDir.createSync("@omp-storage-thread-");
			cleanups.push(() => dir.remove());
			const host = await startHost(db.dsn);
			const client = workerClient(host, "w-lease");
			client.start({ cwd: dir.join("project"), sessionDir: dir.join("sessions"), count: 3, label: "worker turn" });
			const { file, sessionId } = await flushed(client.next());
			expect(await leaseRows(db.sql, sessionId)).toEqual([{ pid: process.pid }]);
			const other = new SQL(db.dsn, { max: 2 });
			cleanups.push(() => other.end());
			const otherStore = await SqlSessionStorage.create({ client: other, claims: true, createTable: false });
			const opened = await SessionManager.open(file, dir.join("sessions"), otherStore).then(
				manager => ({ manager, error: undefined }),
				(error: unknown) => ({ manager: undefined, error }),
			);
			// Another live holder's open may refuse, or succeed and move its first write to a sibling session; either
			// way nothing of it lands in the session the storage thread holds.
			if (opened.manager) {
				const manager = opened.manager;
				cleanups.push(() => manager.close());
				manager.appendMessage({
					role: "user",
					content: [{ type: "text", text: "other turn 0" }],
					timestamp: Date.now(),
				});
				manager.appendMessage(createAssistantMessage("other reply"));
				await manager.flush().catch(() => undefined);
				expect(manager.getSessionFile()).not.toBe(file);
			}
			expect(turns(await storedText(db.dsn, file), "other turn")).toEqual([]);
			// The worker goes on writing under the lease the thread holds.
			client.post({ type: "append", count: 2, label: "late turn" });
			await flushed(client.next());
			expect(turns(await storedText(db.dsn, file), "late turn")).toEqual(["late turn 0", "late turn 1"]);
			// Main's own session is held by the same store: one lease holder per process.
			const own = SessionManager.create(dir.join("project"), dir.join("sessions"), host.main);
			cleanups.push(() => own.close());
			own.appendMessage({ role: "user", content: [{ type: "text", text: "main turn 0" }], timestamp: Date.now() });
			own.appendMessage(createAssistantMessage("main reply"));
			await own.flush();
			const stores = {
				worker: await leaseStore(db.sql, sessionId),
				main: await leaseStore(db.sql, own.getSessionId()),
			};
			expect(stores.worker).toBeDefined();
			expect(stores.worker).toBe(stores.main);
		}, 90_000);

		it("keeps a dead worker client's accepted entries and gives back its claim, so main goes on in the session", async () => {
			await using db = await cliDatabase(adapter, url ?? "");
			const dir = TempDir.createSync("@omp-storage-thread-");
			cleanups.push(() => dir.remove());
			const host = await startHost(db.dsn);
			const client = workerClient(host, "w-death");
			client.start({ cwd: dir.join("project"), sessionDir: dir.join("sessions"), count: 5, label: "worker turn" });
			const { file, sessionId } = await flushed(client.next());
			// The lease is there to be given back: a check that it is gone proves nothing without this.
			expect(await leaseRows(db.sql, sessionId)).toEqual([{ pid: process.pid }]);
			client.end();
			expect(await waitFor(async () => (await leaseRows(db.sql, sessionId)).length === 0, 15_000)).toBe(true);
			const manager = await SessionManager.open(file, dir.join("sessions"), host.main);
			cleanups.push(() => manager.close());
			manager.appendMessage({
				role: "user",
				content: [{ type: "text", text: "main turn 0" }],
				timestamp: Date.now(),
			});
			await manager.flush();
			const stored = await storedText(db.dsn, file);
			expect(turns(stored, "worker turn")).toEqual(Array.from({ length: 5 }, (_, i) => `worker turn ${i}`));
			expect(turns(stored, "main turn")).toEqual(["main turn 0"]);
		}, 90_000);

		it("ends the process non-zero, loudly, when the storage thread dies (R-death)", async () => {
			await using db = await cliDatabase(adapter, url ?? "");
			const dir = TempDir.createSync("@omp-storage-thread-");
			cleanups.push(() => dir.remove());
			const run = await runProcess(db.dsn, "death", dir.path());
			expect(run.file).toBeDefined();
			expect(run.stdout).not.toContain("STILL-ALIVE");
			expect(run.code).not.toBe(0);
			expect(run.stderr).toContain("session storage thread is dead");
			expect(turns(await storedText(db.dsn, run.file ?? ""), "flushed turn")).toEqual([
				"flushed turn 0",
				"flushed turn 1",
				"flushed turn 2",
			]);
		}, 90_000);

		it("wakes a synchronous call held open at the storage thread's death, within a bound (R-death)", async () => {
			await using db = await cliDatabase(adapter, url ?? "");
			const dir = TempDir.createSync("@omp-storage-thread-");
			cleanups.push(() => dir.remove());
			const run = await runProcess(db.dsn, "death-sync", dir.path());
			const wake = /^WAKE (\S+)$/m.exec(run.stdout)?.[1];
			const early = /^EARLY (\S+)$/m.exec(run.stdout)?.[1];
			expect({ died: /^DIED-AT \d+$/m.test(run.stdout), stillAlive: run.stdout.includes("STILL-ALIVE") }).toEqual({
				died: true,
				stillAlive: false,
			});
			expect(run.code).not.toBe(0);
			// Main's loop never answers the held call: a wake this soon is the death word's, not the 60 s deadline's.
			// `early` and the lower bound are the control: a call that failed before the death is no wake at all.
			expect({
				wake,
				early,
				withinBound: wake !== undefined && Number(wake) >= 0 && Number(wake) < DEATH_WAKE_BOUND_MS,
			}).toEqual({ wake, early: "none", withinBound: true });
		}, 90_000);

		it("drains accepted entries and releases the claim at exit (R-exit)", async () => {
			await using db = await cliDatabase(adapter, url ?? "");
			const dir = TempDir.createSync("@omp-storage-thread-");
			cleanups.push(() => dir.remove());
			const run = await runProcess(db.dsn, "exit", dir.path());
			expect([run.code, run.file !== undefined]).toEqual([0, true]);
			const stored = await storedText(db.dsn, run.file ?? "");
			expect(turns(stored, "flushed turn")).toEqual(["flushed turn 0", "flushed turn 1", "flushed turn 2"]);
			expect(turns(stored, "unflushed turn")).toEqual(["unflushed turn 0", "unflushed turn 1"]);
			expect(await leaseRows(db.sql, run.sessionId ?? "")).toEqual([]);
			// Control: the check can see a lease of this very session, so the empty answer above is the exit's
			// release and not a query that never sees one.
			const host = await startHost(db.dsn);
			const release = await host.main.acquireSessionClaim?.(run.sessionId ?? "", run.file ?? "", { writer: true });
			expect(await leaseRows(db.sql, run.sessionId ?? "")).toEqual([{ pid: process.pid }]);
			release?.();
			expect(await waitFor(async () => (await leaseRows(db.sql, run.sessionId ?? "")).length === 0, 10_000)).toBe(
				true,
			);
		}, 90_000);

		it("writes a dead worker's entries made while the store refused, once it accepts again (R-held)", async () => {
			await using db = await cliDatabase(adapter, url ?? "");
			const dir = TempDir.createSync("@omp-storage-thread-");
			cleanups.push(() => dir.remove());
			const refusing = await refusingDatabase(adapter, db);
			const host = await startHost(refusing.dsn);
			const client = workerClient(host, "w-held");
			client.start({ cwd: dir.join("project"), sessionDir: dir.join("sessions"), count: 2, label: "early turn" });
			const { file, sessionId } = await flushed(client.next());
			await refusing.refuse();
			// The session makes three turns the store refuses; the worker dies before the store accepts again.
			client.post({ type: "append", count: 3, label: "held turn" });
			// The worker's flush meets a refusing store: it may answer an error or not at all, so the wait is capped.
			await Promise.race([client.next().catch(() => undefined), Bun.sleep(3_000)]);
			expect(turns(await storedText(db.dsn, file), "held turn")).toEqual([]);
			// The lease is there to be given back once the entries land.
			expect(await leaseRows(db.sql, sessionId)).toEqual([{ pid: process.pid }]);
			client.end();
			// Real time on purpose: the storage thread's takeover must meet the refusal first and retry on its timer.
			await Bun.sleep(1_000);
			await refusing.accept();
			const held = ["held turn 0", "held turn 1", "held turn 2"];
			const landed = await waitFor(async () => {
				const stored = await storedText(db.dsn, file);
				return turns(stored, "held turn").length === held.length;
			}, 30_000);
			const stored = await storedText(db.dsn, file);
			expect({ landed, held: turns(stored, "held turn"), early: turns(stored, "early turn") }).toEqual({
				landed: true,
				held,
				early: ["early turn 0", "early turn 1"],
			});
			// The takeover gives back the dead worker's claim once the entries are written.
			expect(await waitFor(async () => (await leaseRows(db.sql, sessionId)).length === 0, 15_000)).toBe(true);
		}, 90_000);

		it("writes a dead worker's entries made while its scope loaded, once the store answers (R-held)", async () => {
			await using db = await cliDatabase(adapter, url ?? "");
			const dir = TempDir.createSync("@omp-storage-thread-");
			cleanups.push(() => dir.remove());
			const host = await startHost(db.dsn);
			// Every read of the session table waits, so the new session's scope load stays in flight.
			const lock = await lockSessionTable(adapter, db.dsn);
			const client = workerClient(host, "w-scope");
			client.start({
				cwd: dir.join("project"),
				sessionDir: dir.join("sessions"),
				count: 3,
				label: "scope turn",
				announce: true,
			});
			const made = await client.next();
			if (made.type !== "made") throw new Error(`expected made, got ${JSON.stringify(made)}`);
			// Its flush waits for the scope load: the worker has not answered it when it dies. Real time on purpose: an
			// answer that never comes has no event to await, and the store's own threads run on the real clock.
			const beforeDeath = await Promise.race([
				client.next().then(
					answer => answer.type,
					() => "none",
				),
				Bun.sleep(1_000).then(() => "none"),
			]);
			client.end();
			// Real time on purpose: the storage thread's takeover must meet the held read before the lock goes.
			await Bun.sleep(500);
			await lock.release();
			const held = ["scope turn 0", "scope turn 1", "scope turn 2"];
			const stored = () => storedText(db.dsn, made.file).catch(() => "");
			const landed = await waitFor(async () => turns(await stored(), "scope turn").length === held.length, 30_000);
			expect({ beforeDeath, landed, held: turns(await stored(), "scope turn") }).toEqual({
				beforeDeath: "none",
				landed: true,
				held,
			});
			const leaseGone = await waitFor(async () => (await leaseRows(db.sql, made.sessionId)).length === 0, 15_000);
			// Control: the session's scope load never finished, so it never had a lease row of its own to lose. The
			// check can see one of this session, so its empty answer is the takeover's release and not a blind query.
			const control = await host.main.acquireSessionClaim?.(made.sessionId, made.file, { writer: true });
			const leaseSeen = await leaseRows(db.sql, made.sessionId);
			control?.();
			expect({ gone: leaseGone, seen: leaseSeen }).toEqual({ gone: true, seen: [{ pid: process.pid }] });
			expect(await waitFor(async () => (await leaseRows(db.sql, made.sessionId)).length === 0, 10_000)).toBe(true);
			// Main goes on in the session.
			const manager = await SessionManager.open(made.file, dir.join("sessions"), host.main);
			cleanups.push(() => manager.close());
			manager.appendMessage({
				role: "user",
				content: [{ type: "text", text: "main turn 0" }],
				timestamp: Date.now(),
			});
			await manager.flush();
			expect(turns(await stored(), "main turn")).toEqual(["main turn 0"]);
		}, 90_000);

		it("shares a worker client's running append with main's managers (review fix 5)", async () => {
			await using db = await cliDatabase(adapter, url ?? "");
			const host = await startHost(db.dsn);
			const peer = await reviewPeer(host, "w-coord");
			cleanups.push(() => peer.end());
			const file = "/coord/worker-session.jsonl";
			// The table a manager marks its running append in (`SessionManager`'s APPEND_TABLE): main's open of the
			// session, and a switch to it, wait until it clears.
			peer.storage.coordination.put("append", file, true);
			expect(await waitFor(async () => (await host.main.coordination.get("append", file)) === true, 5_000)).toBe(
				true,
			);
			let cleared = false;
			const clear = host.main.coordination.whenClear("append", file).then(() => {
				cleared = true;
			});
			await Bun.sleep(100);
			expect(cleared).toBe(false);
			peer.storage.coordination.put("append", file, undefined);
			await clear;
			expect(cleared).toBe(true);
		}, 90_000);

		it("releases a lease whose acquisition finished after its worker client closed", async () => {
			await using db = await cliDatabase(adapter, url ?? "");
			const { host, file, sessionId } = await seeded(db.dsn, db.sql);
			expect(await waitFor(async () => (await leaseRows(db.sql, sessionId)).length === 0, 5_000)).toBe(true);
			const { storage, end } = await reviewPeer(host, "w-late-lease");
			if (!storage.acquireSessionClaim) throw new Error("UNKNOWN: this client serves no acquireSessionClaim");
			// The lease table is locked, so the thread's INSERT waits: the acquisition is still in flight when the
			// client closes, and it finishes after.
			const lock = await lockSessionTable(adapter, db.dsn, "omp_session_leases");
			let settled = false;
			const claim = storage
				.acquireSessionClaim(sessionId, file, { writer: true, waitMs: 15_000 })
				.catch(() => null)
				.finally(() => {
					settled = true;
				});
			let waiting: boolean;
			if (adapter === "postgres") {
				waiting = await waitFor(async () => {
					const rows = await db.sql`SELECT 1 FROM pg_stat_activity
						WHERE datname = current_database() AND pid <> pg_backend_pid() AND state = 'active'
						AND wait_event_type = 'Lock' AND query LIKE '%INSERT INTO %omp_session_leases%'`;
					return rows.length === 1;
				}, 4_000);
			} else {
				// MySQL and MariaDB name no such row to this user: a call that has not answered while the table
				// lock stands is the evidence that it waits.
				await Bun.sleep(1_000);
				waiting = !settled;
			}
			expect({ waiting, settled }).toEqual({ waiting: true, settled: false });
			await end();
			await lock.release();
			expect(await waitFor(async () => settled, 10_000)).toBe(true);
			await claim;
			// The claim that finished after the close is given back like the ones the close found.
			const opened = await (async () => {
				const deadline = performance.now() + 2_500;
				do {
					const release = await host.main.acquireSessionClaim?.(sessionId, file, { writer: true });
					if (release) {
						release();
						return true;
					}
					await Bun.sleep(50);
				} while (performance.now() < deadline);
				return false;
			})();
			const leases = await leaseRows(db.sql, sessionId);
			expect({ opened, stuckLease: opened ? false : leases.length === 1 }).toEqual({
				opened: true,
				stuckLease: false,
			});
		}, 90_000);

		it("never replays a rewrite the store refused with SessionWriteConflictError", async () => {
			await using db = await cliDatabase(adapter, url ?? "");
			const { host, file, sessionId } = await seeded(db.dsn, db.sql);
			expect(await waitFor(async () => (await leaseRows(db.sql, sessionId)).length === 0, 5_000)).toBe(true);
			const { storage, end } = await reviewPeer(host, "w-rewrite");
			if (!storage.attachWriter) throw new Error("UNKNOWN: this client serves no attachWriter");
			const writer = storage.attachWriter(file, { session: sessionId, create: false });
			expect(await storage.acquireSessionClaim?.(sessionId, file, { writer: true })).toBeFunction();
			const original = await storedText(db.dsn, file);
			const tail: { id: string; message: { content: unknown } } = JSON.parse(
				original.trimEnd().split("\n").at(-1) ?? "{}",
			);
			const entry = {
				...tail,
				id: "cafefade",
				parentId: tail.id,
				message: { ...tail.message, content: [{ type: "text", text: "spooled turn 0" }] },
			};
			const line = `${JSON.stringify(entry)}\n`;
			writer.accept(file, [{ id: entry.id, parentId: entry.parentId, line }], undefined, true);
			// A rewrite that drops a committed turn and states a size the store does not hold: the store refuses it,
			// and the refusal is the writer's answer.
			const kept = original.split("\n").filter(row => !row.includes("original turn 0"));
			const stale = kept.join("\n") + line;
			let refusal: string | undefined;
			try {
				await storage.writeTextAtomic(file, stale, { expectedSize: 0 });
			} catch (err) {
				refusal = (err as Error).name;
			}
			expect(refusal).toBe("SessionWriteConflictError");
			expect(await storedText(db.dsn, file)).toBe(original);
			await end();
			const drain = await host.main.drainAndRelease(3_000);
			expect(drain.drained).toBe(true);
			// The takeover writes the entries the client made, never the body the store refused.
			const after = await storedText(db.dsn, file);
			expect({ original: turns(after, "original turn"), adopted: turns(after, "spooled turn") }).toEqual({
				original: ["original turn 0"],
				adopted: ["spooled turn 0"],
			});
		}, 90_000);

		it("reports an adoption it could not finish once, not held and confirmed both", async () => {
			await using db = await cliDatabase(adapter, url ?? "");
			const dir = TempDir.createSync("@omp-storage-thread-");
			cleanups.push(() => dir.remove());
			const thread = await faultThread(db.dsn);
			const main = thread.client("main");
			const client = workerClient(thread, "w-exit-report");
			client.start({ cwd: dir.join("project"), sessionDir: dir.join("sessions"), count: 2, label: "early turn" });
			const { file } = await flushed(client.next());
			// Every statement on the session table waits from here: the held turns' writes, the thread's read-back of
			// them, and the takeover's adoption of the path stay in flight through the takeovers' share, so the exit
			// coordinator's wait for the takeover ends with the path still adopting.
			const lock = await lockSessionTable(adapter, db.dsn);
			client.post({ type: "append", count: 2, label: "held turn", announce: true });
			// Made, so spooled on the thread (each entry is handed over synchronously before it counts as made).
			expect((await client.next()).type).toBe("made");
			await thread.fault("hold-drain");
			client.end();
			// One bound of 5 s for the exit's steps: the takeovers get half of it, so the held drain's step starts with
			// 2.5 s left and outlasts the row's steps below. A 600-ms bound ended the drain's wait while the adoption ran.
			const draining = main.drainAndRelease(5_000);
			// Past the takeovers' share, and the drain started: the adoption finishes now, during the drain.
			await thread.drainHeld;
			await lock.release();
			// A same-path call waits for the path's adoption to settle, so this read returns after it did.
			expect(turns(await main.readText(file), "held turn")).toEqual(["held turn 0", "held turn 1"]);
			await thread.fault("release-drain");
			const drain = await draining;
			// The path was written during the drain: it is confirmed, and held by no one.
			expect({
				held: drain.spool.held,
				heldPaths: drain.spool.heldPaths.length,
				confirmed: drain.spool.confirmed,
			}).toEqual({ held: 0, heldPaths: 0, confirmed: 1 });
		}, 90_000);

		it("forwards only the path holds a client took", async () => {
			await using db = await cliDatabase(adapter, url ?? "");
			const { host, file } = await seeded(db.dsn, db.sql);
			const holder = await reviewPeer(host, "w-holder");
			const stranger = await reviewPeer(host, "w-stranger");
			if (!holder.storage.holdPath || !stranger.storage.releasePath || !host.main.isLoaded) {
				throw new Error("UNKNOWN: this store serves no path holds");
			}
			await holder.storage.load?.({ paths: [file] });
			holder.storage.holdPath(file);
			expect(host.main.isLoaded(file)).toBe(true);
			// The stranger took no hold of this path: its release is not the holder's to give.
			stranger.storage.releasePath(file);
			expect(host.main.isLoaded(file)).toBe(true);
			holder.storage.releasePath?.(file);
			await stranger.end();
			await holder.end();
		}, 90_000);

		it("keeps a dropped session absent though its client's writes were still queued", async () => {
			await using db = await cliDatabase(adapter, url ?? "");
			const dir = TempDir.createSync("@omp-storage-thread-");
			cleanups.push(() => dir.remove());
			const host = await startHost(db.dsn);
			const { storage, end } = await reviewPeer(host, "w-dropped");
			const manager = SessionManager.create(dir.join("project"), dir.join("sessions"), storage);
			const file = manager.getSessionFile();
			if (!file) throw new Error("UNKNOWN: the manager allocated no journal file");
			const stored = async (): Promise<number> => {
				const rows: unknown[] = await db.sql`SELECT 1 FROM omp_session_files WHERE path = ${file}`;
				return rows.length;
			};
			manager.appendMessage({
				role: "user",
				content: [{ type: "text", text: "to be dropped" }],
				timestamp: Date.now(),
			});
			// The user discards the session while an entry of it is still on its way to the store.
			const dropping = manager.dropSession(file);
			manager.appendMessage(createAssistantMessage("made while dropping"));
			await dropping;
			expect({ attached: manager.getSessionFile(), rows: await stored() }).toEqual({
				attached: undefined,
				rows: 0,
			});
			await end();
			const drain = await host.main.drainAndRelease(4_000);
			expect({ drained: drain.drained, rows: await stored() }).toEqual({ drained: true, rows: 0 });
		}, 90_000);

		it("lets a one-shot command exit as it does with the store on main", async () => {
			await using db = await cliDatabase(adapter, url ?? "");
			using root = TempDir.createSync("@omp-storage-thread-cli-");
			const dsnFile = root.join("dsn");
			await Bun.write(dsnFile, db.dsn);
			const cli = path.resolve(import.meta.dir, "..", "..", "src", "cli.ts");
			const runCli = async (args: readonly string[], thread: boolean) => {
				const started = performance.now();
				const proc = Bun.spawn([process.execPath, cli, ...args], {
					cwd: root.path(),
					env: {
						...process.env,
						HOME: root.path(),
						USERPROFILE: root.path(),
						OMP_SKIP_SETUP: "1",
						OMP_SESSION_STORAGE: "sql",
						OMP_SESSION_SQL_DSN_FILE: dsnFile,
						OMP_SESSION_STORAGE_THREAD: thread ? "1" : "0",
					},
					stdout: "pipe",
					stderr: "pipe",
					stdin: "ignore",
				});
				const stderr = new Response(proc.stderr).text();
				const stdout = new Response(proc.stdout).text();
				const exited = await Promise.race([
					proc.exited,
					Bun.sleep(thread ? CLI_EXIT_BOUND_MS : MAIN_EXIT_BOUND_MS).then(() => "did not exit" as const),
				]);
				const ms = Math.round(performance.now() - started);
				if (exited === "did not exit") proc.kill("SIGKILL");
				await proc.exited;
				return { exited, ms, stderr: await stderr, stdout: await stdout };
			};
			const commands = [
				["session", "lease", "--json", "--", "storage-thread-row"],
				["session", "moved", "storage-thread-row.jsonl", "--to", "cloud"],
			];
			const observed: Record<string, unknown>[] = [];
			for (const args of commands) {
				// The store on main is the control: the same command, the same refusal, an exit of its own, once its
				// pool closed its idle connection (MAIN_EXIT_BOUND_MS).
				const off = await runCli(args, false);
				const on = await runCli(args, true);
				console.log(
					`${adapter} ${args[1]}: exit ${off.exited} after ${off.ms} ms with the store on main, ${on.exited} after ${on.ms} ms on the storage thread`,
				);
				observed.push({
					command: args[1],
					onMain: off.exited,
					onThread: on.exited,
					refused: on.stderr.includes("unavailable with session.storage: sql"),
					quiet: on.stdout === "",
				});
			}
			expect(observed).toEqual([
				{ command: "lease", onMain: 1, onThread: 1, refused: true, quiet: true },
				{ command: "moved", onMain: 1, onThread: 1, refused: true, quiet: true },
			]);
		}, 240_000);

		it("ends a dead worker's adoption on a lost lease, so reads of its path go on", async () => {
			await using db = await cliDatabase(adapter, url ?? "");
			const { host, file, sessionId } = await seeded(db.dsn, db.sql);
			expect(await waitFor(async () => (await leaseRows(db.sql, sessionId)).length === 0, 5_000)).toBe(true);
			const { storage, end } = await reviewPeer(host, "w-lost");
			if (!storage.attachWriter) throw new Error("UNKNOWN: this client serves no attachWriter");
			const writer = storage.attachWriter(file, { session: sessionId, create: false });
			expect(await storage.acquireSessionClaim?.(sessionId, file, { writer: true })).toBeFunction();
			const original = await storedText(db.dsn, file);
			const tail: { id: string } = JSON.parse(original.trimEnd().split("\n").at(-1) ?? "{}");
			const entry = { ...tail, id: "a11cebad", parentId: tail.id };
			writer.accept(
				file,
				[{ id: entry.id, parentId: entry.parentId, line: `${JSON.stringify(entry)}\n` }],
				undefined,
				true,
			);
			// Another holder took the session's lease over: this store's claim is lost for ever, so no retry of the
			// takeover can ever write the spooled entry.
			const foreignHolder = "a".repeat(32);
			await db.sql`UPDATE omp_session_leases SET holder = ${foreignHolder} WHERE session_id = ${sessionId}`;
			const holders: { holder: string }[] =
				await db.sql`SELECT holder FROM omp_session_leases WHERE session_id = ${sessionId}`;
			expect(holders).toEqual([{ holder: foreignHolder }]);
			await end();
			expect(await host.main.ping(73)).toBe(73);
			const observed = await Promise.race([
				host.main.readText(file).then(text => turns(text, "original turn")),
				Bun.sleep(1_800).then(() => "read blocked"),
			]);
			expect(turns(await storedText(db.dsn, file), "original turn")).toEqual(["original turn 0"]);
			try {
				expect(observed).toEqual(["original turn 0"]);
			} finally {
				await host.main.drainAndRelease(500);
			}
		}, 90_000);

		it("settles an adoption that failed, so reads of its path go on", async () => {
			await using db = await cliDatabase(adapter, url ?? "");
			const thread = await faultThread(db.dsn);
			const main = thread.client("main");
			const peer = thread.client("w-fault");
			if (!peer.attachWriter) throw new Error("UNKNOWN: this client serves no attachWriter");
			const file = `/the-row/${adapter}-failed-adoption.jsonl`;
			// The peer's manager made an entry on the path: when the peer is gone, its takeover has the path to adopt.
			const writer = peer.attachWriter(file, { session: "failed-adoption", create: true });
			writer.accept(file, [{ id: "fa11ed00", parentId: null, line: '{"id":"fa11ed00"}\n' }], undefined, true);
			peer.coordination.put("storage-thread-row", "w-fault", true);
			expect(await peer.coordination.get("storage-thread-row", "w-fault")).toBe(true);
			const cleared = main.coordination.whenClear("storage-thread-row", "w-fault");
			await thread.fault("adoption");
			thread.clientClosed("w-fault");
			// The thread took the close in (what the peer set clears with it), so its takeover is running.
			await cleared;
			// The adoption threw where `adopt` does not catch it. Its outcome is settled anyway, so the takeover releases
			// its hold of the path and every later call naming it goes on; `held: 1` is this row's control, that one
			// adoption did run (the exit report counts it, as a path still adopting or as an outcome).
			const drain = await main.drainAndRelease(2_000);
			expect({ heldPaths: drain.spool.heldPaths, held: drain.spool.held }).toEqual({ heldPaths: [], held: 1 });
			const answered = await Promise.race([
				main.readText(file).then(
					() => "answered",
					() => "refused",
				),
				Bun.sleep(5_000).then(() => "waited"),
			]);
			expect(answered).not.toBe("waited");
		}, 90_000);

		it("keeps serving after an expected cleanup rejection, and dies on any other", async () => {
			await using db = await cliDatabase(adapter, url ?? "");
			// In a process of its own (see the fixture): under `bun test` no worker outlives an unhandled rejection,
			// so a thread spawned here could not show what the thread does with one in production.
			const child = Bun.spawn([process.execPath, REJECTION_FIXTURE], {
				cwd: path.join(import.meta.dir, "..", ".."),
				env: { ...process.env, STORAGE_THREAD_DSN: db.dsn },
				stdout: "pipe",
				stderr: "pipe",
			});
			// The process reads every answer within bounds of its own; this bound only keeps a hung one from holding
			// the row until the test's timeout, so the row reports what the process printed instead of a timeout.
			const hung = setTimeout(() => child.kill("SIGKILL"), 60_000);
			const [stdout, stderr, code] = await Promise.all([
				new Response(child.stdout).text(),
				new Response(child.stderr).text(),
				child.exited,
			]);
			clearTimeout(hung);
			const line = stdout
				.split("\n")
				.filter(row => row.startsWith("{"))
				.at(-1);
			if (!line) throw new Error(`UNKNOWN: the process printed no result (exit ${code}): ${stderr.slice(-2_000)}`);
			// Before: the client is served (the row's control that it reads answers at all). A cleanup that was
			// expected to lose its race is a warning on main, so it is one here: the thread lives (it sets no death
			// word) and serves. The control, which proves the row can see a death: any other unhandled rejection is a
			// store fault, and the thread ends.
			expect(JSON.parse(line)).toEqual({
				before: false,
				afterExpected: { dead: false, served: false },
				afterPlain: { dead: true },
			});
		}, 90_000);
	});
}
