/**
 * An omp process killed hard on one pod (no clean close: its lease row stays held) and its session resumed with
 * `omp --resume <id>` from a new pod, another host and another process, before that lease runs out. PostgreSQL and
 * MySQL-family session storage, real CLI processes, each row twice: as a user runs `omp --resume <id>`, and as a pod
 * launcher runs it, under `OMP_SESSION_EXCLUSIVE=1`. Each pod has a home and temporary directory of its own, and a
 * preload makes `os.hostname()` answer the pod's name, in the process and in every worker thread it starts, which its
 * lease row records.
 *
 * - SIGKILL: the new pod prints that the session is held by the old pod (its host and pid) and waits for the lease to
 *   expire, then resumes the session under its own id. It writes itself into the lease row only after the old lease
 *   expired on the database clock (MySQL: the row's `acquired_at`; PostgreSQL: a trigger the test adds once both
 *   pods opened their stores records the clock of that write), and the stored session does not change while the old
 *   lease is live.
 * - SIGSTOP (a pod cut off, not dead) and the old pod wakes after the takeover, with a write of the session already
 *   sent to it: that write never reaches the session, which the new pod keeps and goes on writing. The old pod
 *   stores the write under another id, or, under `OMP_SESSION_EXCLUSIVE=1`, stops non-zero and stores it nowhere.
 *   Linux only: the test reads the old pod's stop from `/proc`.
 * - SIGKILL, and the new pod's claim statement fails (PostgreSQL: the new pod's connections start read-only; MySQL: a
 *   CHECK refuses the new pod's lease row of the session): the resume is refused with the lease error, which names
 *   the database's error. The old pod's lease row stays as it was and nothing is written. PostgreSQL refuses at
 *   once; MySQL's claim reads the live row before it writes, so it waits for the lease to expire first. The
 *   PostgreSQL row needs a direct connection: a transaction pooler passes on no connection start parameter.
 *
 * The new pod starts while the old one runs, and reaches the database through a gate (a TCP proxy) that holds what
 * the new pod sends from its first statement about the session on. The test then stops the old pod, reads its lease
 * row (still live) and opens the gate: the new pod's statements about the session reach the database only after the
 * stop, and the new pod's start takes none of the lease's time. Each row shows that the new pod's first claim met
 * the old lease live: its wait notice, which it prints only when its read of the lease row found the lease live on
 * the database clock, or, on PostgreSQL's refusal, its end before the lease expired. SQLite has no row here: its
 * claim is a kernel lock of one machine, which a SIGKILL frees at once, and its database file is not shared between
 * hosts. The gate runs only in front of a database on this machine (a loopback address or a Unix socket): the rows
 * skip any other.
 */
import { describe, expect, it, onTestFinished } from "bun:test";
import * as fs from "node:fs";
import * as net from "node:net";
import * as path from "node:path";
import {
	SESSION_LEASE_EXPIRY_MS,
	SESSION_OPEN_CLAIM_WAIT_MS,
	SqlSessionStorage,
} from "@oh-my-pi/pi-coding-agent/session/sql-session-storage";
import { readJsonl, TempDir } from "@oh-my-pi/pi-utils";
import { SQL } from "bun";
import { cliDatabase, cliSession, DB_NOW, POSTGRES_TRANSACTION_POOLER, until } from "./sql-session-lease-fixture";

type Kind = "postgres" | "mysql";
type Pod = "pod-a" | "pod-b";
type Cleanups = Array<() => PromiseLike<void> | void>;
type SqlClient = InstanceType<typeof SQL>;

const cliEntry = path.resolve(import.meta.dir, "../../src/cli.ts");
/** A CLI start in a fresh home on a loaded machine can take minutes, and the new pod also waits out a lease. */
const TEST_MS = 300_000;
/** The bound on one CLI start. */
const START_MS = 180_000;
/** The bound on one RPC answer, one process exit, one query or one write reaching the store. */
const STEP_MS = 60_000;
/** The bound on seeing the next heartbeat of a lease: the CLI beats every 10 s. */
const BEAT_MS = 45_000;
/**
 * SIGSTOP lands at most this long after one of pod-a's heartbeats, which come every 10 s: pod-a is then between two
 * of them, outside a transaction, and holds no lock on the server.
 */
const QUIET_BEAT_MS = 7000;
/** The bound on one cleanup of a row: a process's exit (with its kill), the sampler, a client, the database's drop. */
const CLEANUP_STEP_MS = STEP_MS + 15_000;
/** The bound on all cleanups of a row. */
const CLEANUP_MS = 600_000;
const LEASES = "omp_session_leases";
const FILES = "omp_session_files";
/**
 * The PostgreSQL table where a trigger of the test writes the database clock at each write of a new holder into the
 * lease table (see `observeTakes`).
 */
const TAKES = "omp_test_lease_takes";
/** PostgreSQL run-time parameters in a connection URL start each of its connections with them. */
const READ_ONLY = { default_transaction_read_only: "on" };
/** What an exit says when the session it ends on could not store what it wrote. */
const LOST = /unsaved entries|not durable|persistence is (still failing|indeterminate)/i;
const NAMED_A = "named on pod-a before it stopped";
const NAMED_B = "named on pod-b after the takeover";
const NAMED_A_AWAKE = "named on pod-a after it woke";
const NAMED_B_LATER = "named on pod-b after pod-a woke";

const SERVERS: Array<{ kind: Kind; url: string | undefined }> = [
	{ kind: "postgres", url: process.env.OMP_TEST_SQL_POSTGRES_URL },
	{ kind: "mysql", url: process.env.OMP_TEST_SQL_MYSQL_URL },
];

const MODES: Array<{ name: string; exclusive: boolean }> = [
	{ name: "omp --resume", exclusive: false },
	{ name: "a pod launcher's omp --resume, OMP_SESSION_EXCLUSIVE=1", exclusive: true },
];

// These rows wait in real time on purpose: a lease expires on the database clock and each pod's heartbeat runs in its
// own process, which no fake timer reaches.

/** `promise`, or a failure naming `what` once `ms` passed, when `onTimeout` runs first (to cancel what it waits for). */
async function within<T>(promise: PromiseLike<T>, ms: number, what: string, onTimeout?: () => void): Promise<T> {
	const bound = Promise.withResolvers<never>();
	const timer = setTimeout(() => {
		onTimeout?.();
		bound.reject(new Error(`timed out after ${ms} ms waiting for ${what}`));
	}, ms);
	try {
		return await Promise.race([promise, bound.promise]);
	} finally {
		clearTimeout(timer);
	}
}

/** Whether `check` holds within `ms`, polling every `pollMs`; each check is bounded on its own. */
async function eventually(check: () => Promise<boolean>, ms: number, pollMs = 250): Promise<boolean> {
	const deadline = Date.now() + ms;
	for (;;) {
		if (await check()) return true;
		if (Date.now() > deadline) return false;
		await Bun.sleep(pollMs);
	}
}

/** The state letter Linux gives process `pid` (`T`: stopped), or `undefined` once it is gone. */
function processState(pid: number): string | undefined {
	try {
		const stat = fs.readFileSync(`/proc/${pid}/stat`, "utf8");
		const end = stat.lastIndexOf(")");
		return stat.slice(end + 2, end + 3);
	} catch {
		return undefined;
	}
}

/** The printable ASCII of `bytes`, each run of other bytes one space. */
function printable(bytes: Buffer): string {
	return bytes
		.toString("latin1")
		.replace(/[^ -~]+/g, " ")
		.trim();
}

/**
 * The cleanups of the running row, run when it ends, also when it fails or its limit ends it while it still waits,
 * in the reverse of their order, each bounded: no process or client of one row runs on into the next. A cleanup that
 * fails or does not end in its bound fails the row, after the others ran. The bound reports a cleanup that hangs and
 * cannot cancel it (a database's drop has no cancel); a test client's end closes its connections after 5 s. Once the
 * row ended, a setup step that was still running ends what it made at once and throws ({@link adopt}), and nothing
 * more of the row starts ({@link push}).
 */
class Row {
	readonly #ends: Cleanups = [];
	#closed = false;

	/** The running test's row: its cleanups run when the test ends. */
	static current(): Row {
		const row = new Row();
		onTestFinished(() => row.close(), CLEANUP_MS);
		return row;
	}

	/** Throws once the row ended: a step calls this before it starts anything. */
	check(): void {
		if (this.#closed) throw new Error("the row ended: nothing more of it starts");
	}

	/** Register the end of what the row is about to start; throws, so that nothing starts, once the row ended. */
	push(end: Cleanups[number]): void {
		this.check();
		this.#ends.push(end);
	}

	/** Register the end of what a setup step made; once the row ended, run it now and throw. */
	async adopt(end: Cleanups[number]): Promise<void> {
		if (!this.#closed) {
			this.#ends.push(end);
			return;
		}
		await within(Promise.resolve(end()), CLEANUP_STEP_MS, "a cleanup after the row ended");
		throw new Error("the row ended before its setup did");
	}

	/** Run the cleanups, in the reverse of their order; throws, after all ran, when one failed or did not end. */
	async close(): Promise<void> {
		this.#closed = true;
		const failures: unknown[] = [];
		for (const end of this.#ends.splice(0).reverse()) {
			try {
				await within(Promise.resolve(end()), CLEANUP_STEP_MS, "a cleanup of the row");
			} catch (error) {
				failures.push(error);
			}
		}
		if (failures.length > 0) {
			throw new AggregateError(failures, `the row's cleanup failed: ${failures.map(String).join("; ")}`);
		}
	}
}

/**
 * A TCP proxy between pod-b and the database. It passes everything until pod-b first sends the session's id (pod-b's
 * first statement about the session carries it as a parameter), then holds what pod-b sends, on each connection, new
 * ones too, until {@link open}. What the database sends passes all along. It reads pod-b's statements, so pod-b
 * connects without TLS (`sslmode=disable` in its URL, see {@link urlFor}).
 */
class Gate {
	/** Settles when pod-b first sends the session's id. */
	readonly reached: Promise<void>;
	/** The printable characters of what pod-b sent when it first sent the session's id. */
	trigger = "";
	readonly #reached = Promise.withResolvers<void>();
	readonly #server: net.Server;
	readonly #upstream: net.NetConnectOpts;
	readonly #needle: Buffer;
	readonly #held: Array<{ upstream: net.Socket; chunk: Buffer }> = [];
	readonly #sockets = new Set<net.Socket>();
	#state: "watching" | "holding" | "open" = "watching";
	/** What each connection sent: its bytes, and whether it began TLS. A row's failure names these, none of the bytes. */
	readonly #sent: Array<{ bytes: number; tls: boolean }> = [];

	private constructor(upstream: net.NetConnectOpts, needle: string) {
		this.#upstream = upstream;
		this.#needle = Buffer.from(needle);
		this.reached = this.#reached.promise;
		this.#server = net.createServer(client => this.#pass(client));
	}

	/**
	 * Where the database `url` names is, when it is on this machine: a Unix socket (a PostgreSQL URL's `?host=/dir`) or
	 * a loopback address (`localhost`, `::1`, a numeric IPv4 address in 127.0.0.0/8). `undefined` for any other host,
	 * a DNS name such as `127.example` too.
	 */
	static endpoint(url: string): net.NetConnectOpts | undefined {
		const parsed = new URL(url);
		const socketDir = parsed.searchParams.get("host");
		if (socketDir?.startsWith("/")) return { path: path.join(socketDir, `.s.PGSQL.${parsed.port || "5432"}`) };
		// URL keeps an IPv6 address in brackets; a socket takes it without them.
		const host = parsed.hostname.replace(/^\[(.*)\]$/, "$1");
		if (host !== "localhost" && host !== "::1" && !(net.isIPv4(host) && host.startsWith("127."))) return undefined;
		return { host, port: Number(parsed.port || (parsed.protocol.startsWith("postgres") ? 5432 : 3306)) };
	}

	/** A gate in front of the database `url` names, which must be on this machine (see {@link endpoint}). */
	static async start(url: string, needle: string): Promise<Gate> {
		const upstream = Gate.endpoint(url);
		if (!upstream) throw new Error("the gate runs only in front of a database on this machine");
		const gate = new Gate(upstream, needle);
		await new Promise<void>((resolve, reject) => {
			gate.#server.once("error", reject);
			gate.#server.listen(0, "127.0.0.1", () => resolve());
		});
		return gate;
	}

	/**
	 * `url` with its host and port replaced by the gate's, TLS off (`sslmode=disable`: the gate reads what pod-b sends;
	 * the harness's MySQL and MariaDB servers offer TLS, which the client takes by default), and `params` added.
	 */
	urlFor(url: string, params: Record<string, string> = {}): string {
		const parsed = new URL(url);
		parsed.searchParams.delete("host");
		parsed.hostname = "127.0.0.1";
		parsed.port = String((this.#server.address() as net.AddressInfo).port);
		parsed.searchParams.set("sslmode", "disable");
		for (const [name, value] of Object.entries(params)) parsed.searchParams.set(name, value);
		return parsed.toString();
	}

	/** The connections pod-b opened through the gate, for a row's failure message: their sizes, none of their bytes. */
	describe(): string {
		const sizes = this.#sent.map(sent => sent.bytes).join(", ") || "none";
		const tls = this.#sent.filter(sent => sent.tls).length;
		return `${this.#sent.length} connections through the gate; bytes sent on each: ${sizes}; ${tls} of them began TLS`;
	}

	#pass(client: net.Socket): void {
		const upstream = net.connect(this.#upstream);
		const sent = { bytes: 0, tls: false };
		this.#sent.push(sent);
		for (const socket of [client, upstream]) {
			this.#sockets.add(socket);
			socket.once("close", () => this.#sockets.delete(socket));
		}
		upstream.pipe(client);
		client.on("end", () => upstream.end());
		client.on("close", () => upstream.destroy());
		upstream.on("close", () => client.destroy());
		client.on("error", () => upstream.destroy());
		upstream.on("error", () => client.destroy());
		// The id can arrive split over two reads: each search takes in the end of the read before.
		let tail = Buffer.alloc(0);
		client.on("data", (chunk: Buffer) => {
			sent.bytes += chunk.length;
			// A TLS handshake record, after which the gate can read nothing.
			sent.tls ||= chunk.length > 2 && chunk[0] === 0x16 && chunk[1] === 0x03;
			if (this.#state === "watching") {
				const seen = Buffer.concat([tail, chunk]);
				const found = seen.indexOf(this.#needle);
				if (found >= 0) {
					this.#state = "holding";
					// The statement up to the id, from this read alone unless the id began in the read before.
					const from = found >= tail.length ? Math.max(tail.length, found - 200) : found;
					this.trigger = printable(seen.subarray(from, found + this.#needle.length));
					this.#reached.resolve();
				} else {
					tail = seen.subarray(Math.max(0, seen.length - this.#needle.length + 1));
				}
			}
			if (this.#state === "holding") this.#held.push({ upstream, chunk });
			else upstream.write(chunk);
		});
	}

	/** Let through what the gate held, in the order pod-b sent it, and all that follows. */
	open(): void {
		this.#state = "open";
		for (const { upstream, chunk } of this.#held.splice(0)) {
			if (!upstream.destroyed) upstream.write(chunk);
		}
	}

	/** End every connection through the gate, and the gate. */
	async close(): Promise<void> {
		for (const socket of this.#sockets) socket.destroy();
		await new Promise<void>((resolve, reject) => this.#server.close(error => (error ? reject(error) : resolve())));
	}
}

type RpcFrame = { type?: string; id?: string; success?: boolean; error?: string; data?: Record<string, unknown> };

/** One `omp --mode rpc` process; `ready` settles true at its ready frame, false when it exits first. */
class Rpc {
	readonly proc: Bun.Subprocess<"pipe", "pipe", "pipe">;
	/** Everything the process wrote to stderr, once the stream ends. */
	readonly stderr: Promise<string>;
	readonly ready: Promise<boolean>;
	readonly #responses = new Map<string, PromiseWithResolvers<RpcFrame>>();
	readonly #printWaiters = new Map<string, Array<(printed: boolean) => void>>();
	#err = "";
	#errDone = false;
	#seq = 0;
	#stopped = false;

	constructor(args: string[], cwd: string, env: Record<string, string>, preload: string, row: Row) {
		row.check();
		const proc = Bun.spawn(
			[
				process.execPath,
				"--preload",
				preload,
				cliEntry,
				"--no-title",
				"--no-lsp",
				"--no-extensions",
				"--no-tools",
				"--model",
				"@default",
				...args,
				"--mode",
				"rpc",
			],
			{ cwd, env, stdin: "pipe", stdout: "pipe", stderr: "pipe" },
		);
		this.proc = proc;
		this.stderr = this.#readStderr();
		const ready = Promise.withResolvers<boolean>();
		this.ready = ready.promise;
		const responses = this.#responses;
		void (async () => {
			for await (const frame of readJsonl<RpcFrame>(proc.stdout)) {
				if (frame.type === "ready") ready.resolve(true);
				if (frame.type === "response" && frame.id) responses.get(frame.id)?.resolve(frame);
			}
			ready.resolve(false);
			const stderr = await this.errText();
			for (const waiter of responses.values()) waiter.reject(new Error(`RPC ended: ${stderr}`));
		})();
		row.push(async () => {
			await this.close();
			if (this.#running) throw new Error(`process ${proc.pid} did not exit after SIGKILL`);
		});
	}

	/** Read stderr as it comes, settling each {@link printed} wait once its text is there or the stream ends. */
	async #readStderr(): Promise<string> {
		const decoder = new TextDecoder();
		for await (const chunk of this.proc.stderr) {
			this.#err += decoder.decode(chunk, { stream: true });
			this.#settlePrinted(false);
		}
		this.#err += decoder.decode();
		this.#errDone = true;
		this.#settlePrinted(true);
		return this.#err;
	}

	#settlePrinted(ended: boolean): void {
		for (const [text, waiters] of this.#printWaiters) {
			const printed = this.#err.includes(text);
			if (!printed && !ended) continue;
			this.#printWaiters.delete(text);
			for (const resolve of waiters) resolve(printed);
		}
	}

	/** Whether the process writes `text` to stderr before its stderr ends: settles as soon as it does. */
	printed(text: string): Promise<boolean> {
		if (this.#err.includes(text) || this.#errDone) return Promise.resolve(this.#err.includes(text));
		const { promise, resolve } = Promise.withResolvers<boolean>();
		this.#printWaiters.set(text, [...(this.#printWaiters.get(text) ?? []), resolve]);
		return promise;
	}

	/** What the process wrote to stderr: all of it once the stream ends, or what came when it does not within `ms`. */
	async errText(ms = 10_000): Promise<string> {
		return await within(this.stderr, ms, "the end of stderr").catch(() => this.#err);
	}

	get pid(): number {
		return this.proc.pid;
	}

	get #running(): boolean {
		return this.proc.exitCode === null && this.proc.signalCode === null;
	}

	async call(command: Record<string, unknown>): Promise<RpcFrame> {
		const id = `c${++this.#seq}`;
		const waiter = Promise.withResolvers<RpcFrame>();
		this.#responses.set(id, waiter);
		this.proc.stdin.write(`${JSON.stringify({ ...command, id })}\n`);
		this.proc.stdin.flush();
		return await within(waiter.promise, STEP_MS, `the answer to ${String(command.type)}`);
	}

	async sessionId(): Promise<string | undefined> {
		const data = (await this.call({ type: "get_state" })).data ?? {};
		return typeof data.sessionId === "string" ? data.sessionId : undefined;
	}

	signal(signal: "SIGKILL" | "SIGSTOP" | "SIGCONT"): void {
		this.proc.kill(signal);
		this.#stopped = signal === "SIGSTOP";
	}

	/**
	 * End stdin and wait for the exit, which stores and releases what the session holds. A stopped process, and one
	 * that does not exit within its bound, is killed; the wait for that exit is bounded too (-1 when it did not come).
	 */
	async close(): Promise<number> {
		if (!this.#running) return this.proc.exitCode ?? -1;
		if (this.#stopped) this.signal("SIGKILL");
		else this.proc.stdin.end();
		const exited = await Promise.race([this.proc.exited.then(() => true), Bun.sleep(STEP_MS).then(() => false)]);
		if (!exited) this.proc.kill("SIGKILL");
		return await within(this.proc.exited, 10_000, "an exit after SIGKILL").catch(() => -1);
	}
}

/** The session's lease row as one statement read it, with the database clock then. */
interface LeaseSample {
	now: number;
	holder?: string;
	host?: string;
	pid?: number;
	acquired?: number;
	heartbeat?: number;
	/** The stored session, read just before the lease row. */
	content?: string | null;
}

for (const { kind, url } of SERVERS) {
	for (const mode of MODES) {
		describe.skipIf(!url || !Gate.endpoint(url))(
			`a session killed hard on one pod, resumed from another (${kind}, ${mode.name})`,
			() => {
				const at = (index: number): string => (kind === "postgres" ? `$${index}` : "?");
				/** What the database's refusal of pod-b's claim says (see `refusePodB`). */
				const fault = kind === "postgres" ? /read-only|read_only/ : /deny_pod_b/;

				/** A CLI home with a stored session on a database of its own, and what each pod runs with. */
				async function setUp() {
					const row = Row.current();
					const dir = TempDir.createSync("@omp-sql-hard-kill-resume-");
					row.push(() => dir.removeSync());
					const db = await cliDatabase(kind, url ?? "");
					await row.adopt(() => db[Symbol.asyncDispose]());
					const id = Bun.randomUUIDv7();
					const session = await cliSession(dir, db.dsn, id, { agentMesh: false });
					row.check();
					const gate = await Gate.start(db.dsn, id);
					await row.adopt(() => gate.close());
					// One transpiler cache for both pods, as one image gives them.
					const transpilerCache = process.env.BUN_RUNTIME_TRANSPILER_CACHE_PATH ?? dir.join("transpiler-cache");
					const pods = new Map<Pod, { env: Record<string, string>; preload: string }>();
					for (const pod of ["pod-a", "pod-b"] as const) {
						const home = dir.join(`home-${pod}`);
						fs.cpSync(session.home, home, { recursive: true });
						const tmp = dir.join(`tmp-${pod}`);
						fs.mkdirSync(tmp, { recursive: true });
						const preload = dir.join(`${pod}-host.js`);
						// A worker thread runs no preload of its process's own: each worker the pod starts is given this one too.
						await Bun.write(
							preload,
							[
								`require("node:os").hostname = () => ${JSON.stringify(pod)};`,
								"const BaseWorker = globalThis.Worker;",
								"globalThis.Worker = class extends BaseWorker {",
								"\tconstructor(url, options = {}) {",
								`\t\tsuper(url, { ...options, preload: [[options.preload ?? []].flat(), ${JSON.stringify(preload)}].flat() });`,
								"\t}",
								"};",
								"",
							].join("\n"),
						);
						pods.set(pod, {
							preload,
							env: {
								PATH: process.env.PATH ?? "",
								HOME: home,
								USERPROFILE: home,
								TMPDIR: tmp,
								NO_COLOR: "1",
								PI_NO_TITLE: "1",
								OMP_SESSION_STORAGE: "sql",
								OMP_SESSION_SQL_DSN_FILE: session.dsnFile,
								BUN_RUNTIME_TRANSPILER_CACHE_PATH: transpilerCache,
								...(mode.exclusive ? { OMP_SESSION_EXCLUSIVE: "1" } : {}),
							},
						});
					}

					/** `client`, closed when the row ends. */
					function own(client: SqlClient): SqlClient {
						row.push(() => client.close({ timeout: 5 }));
						return client;
					}

					/** Run `text` on `client`, bounded; a query still running at the bound is cancelled. */
					async function run(client: SqlClient, text: string, values: unknown[] = []) {
						const running = client.unsafe(text, values);
						return (await within(running, STEP_MS, "a query of the test database", () =>
							running.cancel(),
						)) as Array<Record<string, unknown>>;
					}

					/** Run `text` on the test's client, bounded. */
					async function query(text: string, values: unknown[] = []): Promise<Array<Record<string, unknown>>> {
						return await run(db.sql, text, values);
					}

					/** The stored content of `file`, `null` when the table holds no row for it. */
					async function readFile(file: string): Promise<string | null> {
						const [stored] = await query(`SELECT content FROM ${FILES} WHERE path = ${at(1)}`, [file]);
						if (!stored) return null;
						const parts = await query(
							`SELECT content FROM ${FILES}_parts WHERE path = ${at(1)} ORDER BY start_offset`,
							[file],
						);
						return String(stored.content) + parts.map(part => String(part.content)).join("");
					}

					/** The stored content of the session's file, `null` when the table holds no row for it. */
					async function read(): Promise<string | null> {
						return await readFile(session.file);
					}

					/** The stored files whose content holds `text`, of every session in the row's database. */
					async function filesWith(text: string): Promise<string[]> {
						const files: string[] = [];
						for (const stored of await query(`SELECT path FROM ${FILES} ORDER BY path`)) {
							const file = String(stored.path);
							if ((await readFile(file))?.includes(text)) files.push(file);
						}
						return files;
					}

					async function lease(): Promise<LeaseSample> {
						const [found] = await query(
							`SELECT holder, host, pid, acquired_at, heartbeat_at, ${DB_NOW[kind]} AS db_now FROM ${LEASES} ` +
								`WHERE session_id = ${at(1)}`,
							[id],
						);
						if (!found) {
							const [clock] = await query(`SELECT ${DB_NOW[kind]} AS db_now`);
							return { now: Number(clock?.db_now) };
						}
						return {
							now: Number(found.db_now),
							holder: String(found.holder),
							host: String(found.host),
							pid: Number(found.pid),
							acquired: Number(found.acquired_at),
							heartbeat: Number(found.heartbeat_at),
						};
					}

					/** Sample the stored session and then its lease row every 200 ms until `stop`, or the row's end. */
					function watch() {
						row.check();
						const samples: LeaseSample[] = [];
						let on = true;
						let failure: unknown;
						const loop = (async () => {
							try {
								while (on) {
									const content = await read();
									samples.push({ ...(await lease()), content });
									await Bun.sleep(200);
								}
							} catch (error) {
								failure = error;
							}
						})();
						const join = async () => {
							on = false;
							await within(loop, CLEANUP_STEP_MS, "the sampler's last round");
						};
						// Registered after the database, so a row that fails part way stops sampling before the database goes.
						row.push(join);
						return {
							async stop(): Promise<LeaseSample[]> {
								await join();
								if (failure !== undefined) throw failure;
								return samples;
							},
						};
					}

					/**
					 * `omp --resume <id>` on `pod`. Pod-b reaches the database through the gate; `readOnly` starts each of its
					 * PostgreSQL connections read-only, and then it makes no table.
					 */
					function resume(pod: Pod, options: { readOnly?: boolean } = {}): Rpc {
						const config = pods.get(pod);
						if (!config) throw new Error(`no pod ${pod}`);
						const env = { ...config.env };
						if (pod === "pod-b") {
							const dsnFile = dir.join(`dsn-${pod}`);
							fs.writeFileSync(dsnFile, `${gate.urlFor(db.dsn, options.readOnly ? READ_ONLY : {})}\n`);
							env.OMP_SESSION_SQL_DSN_FILE = dsnFile;
							if (options.readOnly) env.OMP_SESSION_SQL_CREATE_TABLE = "0";
						}
						return new Rpc(
							["--session-dir", session.sessionDir, "--resume", id],
							session.cwd,
							env,
							config.preload,
							row,
						);
					}

					/** Resume the session on pod-a and name it, a write that reaches the store. */
					async function startPodA(): Promise<Rpc> {
						const a = resume("pod-a");
						if (!(await within(a.ready, START_MS, "pod-a's start"))) {
							throw new Error(`pod-a did not start: ${await a.errText()}`);
						}
						const answer = await a.call({ type: "set_session_name", name: NAMED_A });
						if (answer.success !== true) {
							throw new Error(`pod-a could not name the session: ${JSON.stringify(answer)}`);
						}
						await until(async () => (await read())?.includes(NAMED_A) === true, STEP_MS, {
							what: "pod-a's write in the store",
							pollMs: 100,
						});
						return a;
					}

					/**
					 * Start pod-b while pod-a runs. Once pod-b sends its first statement about the session, which the gate
					 * holds, stop pod-a with `signal`, read pod-a's lease row as the stop left it, start sampling, and open the
					 * gate. SIGKILL lands wherever pod-a is; SIGSTOP lands early between two heartbeats (see QUIET_BEAT_MS).
					 * `observe` installs the observer of takes (`observeTakes`) on PostgreSQL before the gate opens.
					 */
					async function resumeWhileStopping(
						a: Rpc,
						signal: "SIGKILL" | "SIGSTOP",
						options: { readOnly?: boolean; observe?: boolean } = {},
					) {
						const b = resume("pod-b", options);
						const reached = await within(
							Promise.race([gate.reached.then(() => true), b.ready.then(() => false)]),
							START_MS,
							"pod-b's first statement about the session",
						);
						if (!reached) {
							throw new Error(
								`pod-b sent no statement about the session: ${await b.errText()}\n${gate.describe()}`,
							);
						}
						const heldAt = performance.now();
						if (signal === "SIGSTOP") {
							const last = await lease();
							if (last.heartbeat === undefined) throw new Error("pod-a holds no lease row");
							const beat = last.heartbeat;
							if (last.now - beat > QUIET_BEAT_MS) {
								await until(async () => ((await lease()).heartbeat ?? beat) > beat, BEAT_MS, {
									what: "the next heartbeat of pod-a's lease",
									pollMs: 20,
								});
							}
						}
						a.signal(signal);
						if (signal === "SIGKILL") await within(a.proc.exited, STEP_MS, "pod-a's exit");
						else await until(() => processState(a.pid) === "T", 5000, { what: "pod-a to stop" });
						const stopped = await lease();
						if (stopped.heartbeat === undefined) throw new Error("pod-a's lease row is gone after its stop");
						const expiredAt = stopped.heartbeat + SESSION_LEASE_EXPIRY_MS;
						const content = await read();
						if (options.observe && kind === "postgres") await observeTakes();
						const watching = watch();
						gate.open();
						const openedAt = performance.now();
						return {
							b,
							stopped,
							heartbeat: stopped.heartbeat,
							expiredAt,
							leftAtStop: expiredAt - stopped.now,
							content,
							watching,
							openedAt,
							heldMs: Math.round(openedAt - heldAt),
							trigger: gate.trigger,
						};
					}

					/**
					 * PostgreSQL: from now on, write the database clock at each write of a new holder into the lease table, to
					 * {@link TAKES}. An AFTER row trigger runs once its statement wrote the row, so after that statement's
					 * test of the old row's expiry. Each pod's store refuses a trigger on its tables when it opens, so this
					 * runs once both opened theirs: pod-b's first statement about the session, which the gate holds, comes
					 * after its store opened, and neither store opens again.
					 */
					async function observeTakes(): Promise<void> {
						await query(
							`CREATE TABLE ${TAKES} (session_id text NOT NULL, holder text NOT NULL, at_ms bigint NOT NULL)`,
						);
						// SECURITY DEFINER and the test's search_path: the stores' logins and search paths do not matter.
						await query(
							`CREATE FUNCTION ${TAKES}_note() RETURNS trigger LANGUAGE plpgsql SECURITY DEFINER ` +
								"SET search_path FROM CURRENT AS $$ BEGIN " +
								"IF TG_OP = 'INSERT' OR NEW.holder IS DISTINCT FROM OLD.holder THEN " +
								`INSERT INTO ${TAKES} VALUES (NEW.session_id::text, NEW.holder::text, ` +
								"(extract(epoch from clock_timestamp()) * 1000)::bigint); " +
								"END IF; RETURN NULL; END $$",
						);
						await query(
							`CREATE TRIGGER ${TAKES}_note AFTER INSERT OR UPDATE ON ${LEASES} FOR EACH ROW ` +
								`EXECUTE FUNCTION ${TAKES}_note()`,
						);
					}

					/**
					 * The database clock when `taken`'s holder wrote itself into the session's lease row, `undefined` when
					 * nothing shows it did. MySQL: the row's `acquired_at`, the clock of the statement that wrote the holder,
					 * which runs after the statement before it in the same transaction found the old row expired. PostgreSQL
					 * stores as `acquired_at` a clock its claim read before it tested the old row's expiry, so there the
					 * observer (`observeTakes`) gives the clock of the row's write.
					 */
					async function takenAt(taken: LeaseSample): Promise<number | undefined> {
						if (kind !== "postgres") return taken.acquired;
						const [first] = await query(
							`SELECT min(at_ms) AS at_ms FROM ${TAKES} WHERE session_id = $1 AND holder = $2`,
							[id, taken.holder ?? ""],
						);
						return first?.at_ms === null || first?.at_ms === undefined ? undefined : Number(first.at_ms);
					}

					/** What pod-b prints when its claim finds pod-a's lease live and it waits for the lease to expire. */
					function heldNotice(pidA: number): string {
						return (
							`Session ${id} is held by another omp process (host pod-a, pid ${pidA}); ` +
							`waiting up to ${SESSION_OPEN_CLAIM_WAIT_MS / 1000} s for its lease to expire`
						);
					}

					/**
					 * Make pod-b's claim statement fail, and show the fault is on; before pod-a starts, so it takes none of the
					 * lease's time. PostgreSQL: pod-b's connections start read-only (`resume` with `readOnly`). MySQL: a CHECK
					 * refuses a lease row of this session that names host pod-b and passes pod-a's, on tables a claiming store
					 * made.
					 */
					async function refusePodB(): Promise<void> {
						let probeDsn = db.dsn;
						let probe: string;
						let values: unknown[] = [];
						if (kind === "postgres") {
							const parsed = new URL(db.dsn);
							for (const [name, value] of Object.entries(READ_ONLY)) parsed.searchParams.set(name, value);
							probeDsn = parsed.toString();
							probe = "CREATE TABLE omp_read_only_probe (a integer)";
						} else {
							const client = own(new SQL(db.dsn));
							const store = await within(
								SqlSessionStorage.create({ client, claims: true }),
								STEP_MS,
								"a claiming store's start",
							);
							await within(store.drain(), STEP_MS, "a claiming store's drain");
							await within(client.end(), STEP_MS, "a claiming store's client's end");
							// A UUID: nothing in it can end the literal.
							if (!/^[0-9a-f-]+$/i.test(id)) throw new Error(`not a session id: ${id}`);
							await query(
								`ALTER TABLE ${LEASES} ADD CONSTRAINT deny_pod_b CHECK (NOT (session_id = '${id}' AND host = 'pod-b'))`,
							);
							probe = `INSERT INTO ${LEASES} (session_id, holder, host, pid, acquired_at, heartbeat_at) VALUES (${at(1)}, 'probe', 'pod-b', 1, 1, 1)`;
							values = [id];
						}
						const client = own(new SQL(probeDsn));
						let refused: unknown;
						try {
							await run(client, probe, values);
						} catch (error) {
							refused = error;
						}
						await within(client.end(), STEP_MS, "the probe's client's end");
						if (!(refused instanceof Error) || !fault.test(refused.message)) {
							throw new Error(`the fault is not on: pod-b's write gave ${String(refused)}`);
						}
					}

					return {
						id,
						file: session.file,
						read,
						filesWith,
						lease,
						takenAt,
						startPodA,
						resumeWhileStopping,
						heldNotice,
						refusePodB,
					};
				}

				/** The lease holders the samples saw in turn, by pod: no row is `none`, a holder of neither pod `other`. */
				function handovers(samples: LeaseSample[], podA: string | undefined, podB: string | undefined): string[] {
					const seen: string[] = [];
					for (const sample of samples) {
						const name =
							sample.holder === undefined
								? "none"
								: sample.holder === podA
									? "pod-a"
									: sample.holder === podB
										? "pod-b"
										: "other";
						if (seen.at(-1) !== name) seen.push(name);
					}
					return seen;
				}

				/** The time `b` prints `text`, once it did (read it after `b`'s stderr ended). */
				function printedAt(b: Rpc, text: string): { at?: number } {
					const seen: { at?: number } = {};
					void b.printed(text).then(printed => {
						if (printed) seen.at = performance.now();
					});
					return seen;
				}

				it(
					"SIGKILL, then a resume from another host: waits for the old lease to expire, then takes the session over; the two never overlap",
					async () => {
						const fx = await setUp();
						const a = await fx.startPodA();
						const stop = await fx.resumeWhileStopping(a, "SIGKILL", { observe: true });
						const { b, stopped, expiredAt, watching } = stop;
						const notice = fx.heldNotice(a.pid);
						const noticed = printedAt(b, notice);
						const ready = await within(b.ready, START_MS, "pod-b's start");
						const sessionId = ready ? await b.sessionId() : undefined;
						const named = ready
							? (await b.call({ type: "set_session_name", name: NAMED_B })).success === true
							: false;
						if (named) {
							await until(async () => (await fx.read())?.includes(NAMED_B) === true, STEP_MS, {
								what: "pod-b's write in the store",
								pollMs: 100,
							});
						}
						const samples = await watching.stop();
						const taken = await fx.lease();
						const takenAtMs = await fx.takenAt(taken);
						const exit = await b.close();
						const stderr = await b.errText();
						const journal = (await fx.read()) ?? "";
						const live = samples.filter(sample => sample.now <= expiredAt);
						console.log(
							`[${kind} ${mode.exclusive ? "exclusive " : ""}kill] pod-b held ${stop.heldMs} ms at: ${stop.trigger} | ` +
								`lease left at the stop ${stop.leftAtStop} ms; notice ` +
								`${noticed.at === undefined ? "none" : `${Math.round(noticed.at - stop.openedAt)} ms after the gate opened`}; ` +
								`took it ${takenAtMs === undefined ? "at no recorded time" : `${takenAtMs - expiredAt} ms after it expired`}; ` +
								`${live.length} samples while live; exit ${exit}`,
						);
						expect({
							podA: { host: stopped.host, pid: stopped.pid },
							liveAtStop: stop.leftAtStop > 0,
							metLive: stderr.includes(notice),
							ready,
							sessionId,
							named,
							podB: { host: taken.host, pid: taken.pid, newHolder: taken.holder !== stopped.holder },
							takenAfterExpiry: takenAtMs !== undefined && takenAtMs >= expiredAt,
							sampledWhileLive: live.length > 0,
							quietWhileLive: live.every(
								sample => sample.holder === stopped.holder && sample.content === stop.content,
							),
							holders: handovers(samples, stopped.holder, taken.holder),
							order: journal.includes(NAMED_A) && journal.indexOf(NAMED_A) < journal.indexOf(NAMED_B),
							exit,
							lost: LOST.test(stderr),
						}).toEqual({
							podA: { host: "pod-a", pid: a.pid },
							liveAtStop: true,
							metLive: true,
							ready: true,
							sessionId: fx.id,
							named: true,
							podB: { host: "pod-b", pid: b.pid, newHolder: true },
							takenAfterExpiry: true,
							sampledWhileLive: true,
							quietWhileLive: true,
							holders: ["pod-a", "pod-b"],
							order: true,
							exit: 0,
							lost: false,
						});
					},
					TEST_MS,
				);

				// Linux only: the test reads pod-a's stop from /proc, as session-lease-os-lock.test.ts does for its Linux case.
				it.skipIf(process.platform !== "linux")(
					"SIGSTOP, a resume from another host, then the old pod wakes with a write sent to it: the write never reaches the session, which the new pod keeps",
					async () => {
						const fx = await setUp();
						const a = await fx.startPodA();
						const stop = await fx.resumeWhileStopping(a, "SIGSTOP", { observe: true });
						const { b, stopped, expiredAt, watching } = stop;
						const notice = fx.heldNotice(a.pid);
						const noticed = printedAt(b, notice);
						if (!(await within(b.ready, START_MS, "pod-b's start"))) {
							throw new Error(`pod-b did not start: ${await b.errText()}`);
						}
						const named = (await b.call({ type: "set_session_name", name: NAMED_B })).success === true;
						await until(async () => (await fx.read())?.includes(NAMED_B) === true, STEP_MS, {
							what: "pod-b's write in the store",
							pollMs: 100,
						});
						const taken = await fx.lease();
						// The write reaches pod-a while it is stopped, so it is there when pod-a wakes, before pod-a can learn that
						// its lease was taken over: pod-a takes it for the session it has open, the original. On waking, that write
						// and the overdue heartbeat race, and either order is sound: a write under a claim whose last answered
						// heartbeat is too old to prove it waits for the next one's answer (`#awaitClaims`), which finds pod-b's
						// lease row and marks the claim lost; a write past that wait meets its own lease check in its transaction.
						// The row shows where the write ends up, whichever of them refuses it.
						const woken = a
							.call({ type: "set_session_name", name: NAMED_A_AWAKE })
							.catch((error: unknown): RpcFrame => ({ error: String(error).slice(0, 200) }));
						a.signal("SIGCONT");
						const woke = await woken;
						let oldPod: Record<string, unknown>;
						let movedTo: string | undefined;
						if (mode.exclusive) {
							// Under OMP_SESSION_EXCLUSIVE=1 pod-a stops when it finds its lease taken over. One that does not stop
							// within the bound is ended as a row's cleanup ends it, so the row still reads where its write went.
							const stoppedItself = await within(a.proc.exited, STEP_MS, "pod-a's stop").then(
								() => true,
								() => false,
							);
							const exitA = await a.close();
							const stderrA = await a.errText();
							oldPod = {
								stoppedItself,
								stopLine: stderrA.includes(`Session ${fx.id} stops (`),
								exitedNonZero: exitA !== 0,
							};
							console.log(
								`[${kind} exclusive stop] woken pod-a exit ${exitA}: ${stderrA.trim().split("\n").at(-1)}`,
							);
						} else {
							const left = await eventually(async () => (await a.sessionId()) !== fx.id, STEP_MS);
							movedTo = await a.sessionId();
							// pod-a's exit stores what it holds, wherever it now writes.
							const exitA = await a.close();
							oldPod = { answered: woke.success === true, left, exitA };
							console.log(`[${kind} stop] woken pod-a moved to ${movedTo}, exit ${exitA}`);
						}
						const namedLater = (await b.call({ type: "set_session_name", name: NAMED_B_LATER })).success === true;
						await until(async () => (await fx.read())?.includes(NAMED_B_LATER) === true, STEP_MS, {
							what: "pod-b's later write in the store",
							pollMs: 100,
						});
						// Sampled from before pod-b's claim until pod-a ended and pod-b wrote again.
						const samples = await watching.stop();
						const after = await fx.lease();
						const takenAtMs = await fx.takenAt(taken);
						// Where pod-a's write is stored, once pod-a ended: under the id it moved to, or nowhere.
						const awakeIn = (await fx.filesWith(NAMED_A_AWAKE)).map(file =>
							file === fx.file
								? "the session"
								: movedTo !== undefined && file.includes(movedTo)
									? "the id pod-a moved to"
									: file,
						);
						const exitB = await b.close();
						const stderr = await b.errText();
						const journal = (await fx.read()) ?? "";
						const live = samples.filter(sample => sample.now <= expiredAt);
						console.log(
							`[${kind} ${mode.exclusive ? "exclusive " : ""}stop] pod-b held ${stop.heldMs} ms at: ${stop.trigger} | ` +
								`lease left at the stop ${stop.leftAtStop} ms; notice ` +
								`${noticed.at === undefined ? "none" : `${Math.round(noticed.at - stop.openedAt)} ms after the gate opened`}; ` +
								`took it ${takenAtMs === undefined ? "at no recorded time" : `${takenAtMs - expiredAt} ms after it expired`}; ` +
								`${live.length} samples while live, ` +
								`${samples.length} in all; woken pod-a answered ${JSON.stringify(woke)}; pod-b exit ${exitB}`,
						);
						expect({
							liveAtStop: stop.leftAtStop > 0,
							metLive: stderr.includes(notice),
							podB: { host: taken.host, pid: taken.pid, newHolder: taken.holder !== stopped.holder },
							takenAfterExpiry: takenAtMs !== undefined && takenAtMs >= expiredAt,
							sampledWhileLive: live.length > 0,
							quietWhileLive: live.every(
								sample => sample.holder === stopped.holder && sample.content === stop.content,
							),
							holders: handovers(samples, stopped.holder, taken.holder),
							awakeNeverInSession: samples.every(sample => !sample.content?.includes(NAMED_A_AWAKE)),
							named: [named, namedLater],
							oldPod,
							awakeIn,
							keptByPodB: after.holder === taken.holder,
							inSession: [NAMED_A, NAMED_B, NAMED_A_AWAKE, NAMED_B_LATER].map(name => journal.includes(name)),
							exitB,
							lost: LOST.test(stderr),
						}).toEqual({
							liveAtStop: true,
							metLive: true,
							podB: { host: "pod-b", pid: b.pid, newHolder: true },
							takenAfterExpiry: true,
							sampledWhileLive: true,
							quietWhileLive: true,
							holders: ["pod-a", "pod-b"],
							awakeNeverInSession: true,
							named: [true, true],
							oldPod: mode.exclusive
								? { stoppedItself: true, stopLine: true, exitedNonZero: true }
								: { answered: true, left: true, exitA: 0 },
							awakeIn: mode.exclusive ? [] : ["the id pod-a moved to"],
							keptByPodB: true,
							inSession: [true, true, false, true],
							exitB: 0,
							lost: false,
						});
					},
					TEST_MS,
				);

				// A transaction pooler passes on no connection start parameter, so pod-b's connections would not start
				// read-only there (see POSTGRES_TRANSACTION_POOLER): the PostgreSQL row runs on a direct connection only.
				it.skipIf(kind === "postgres" && POSTGRES_TRANSACTION_POOLER)(
					"SIGKILL, then a resume from another host whose claim statement fails: refused with the lease error, the old lease row untouched, nothing written",
					async () => {
						const fx = await setUp();
						await fx.refusePodB();
						const a = await fx.startPodA();
						const stop = await fx.resumeWhileStopping(a, "SIGKILL", { readOnly: kind === "postgres" });
						const { b, stopped, heartbeat, expiredAt, watching } = stop;
						const notice = fx.heldNotice(a.pid);
						const ready = await within(b.ready, START_MS, "pod-b's start or exit");
						// Read once pod-b ended: a later read can only make a refusal while the lease was live look later.
						const endedAt = (await fx.lease()).now;
						const samples = await watching.stop();
						const exit = await b.close();
						const stderr = await b.errText();
						const after = await fx.lease();
						console.log(
							`[${kind} ${mode.exclusive ? "exclusive " : ""}refused] pod-b held ${stop.heldMs} ms at: ${stop.trigger} | ` +
								`lease left at the stop ${stop.leftAtStop} ms; pod-b ended ${endedAt - expiredAt} ms after it expired ` +
								`(negative: before); exit ${exit}; pod-b said: ` +
								stderr
									.split("\n")
									.filter(
										line =>
											line.includes(" is held by another omp process") ||
											line.includes(" cannot be resumed: "),
									)
									.join(" | "),
						);
						expect({
							liveAtStop: stop.leftAtStop > 0,
							// PostgreSQL's claim fails before it reads the row, so its evidence is a refusal while the lease is live.
							metLive: kind === "postgres" ? endedAt < expiredAt : stderr.includes(notice),
							ready,
							exit,
							refusal: stderr.includes(
								`Session ${fx.id} cannot be resumed: its ownership lease cannot be taken: `,
							),
							reason: fault.test(stderr),
							lost: LOST.test(stderr),
							podALease: {
								holder: after.holder === stopped.holder,
								host: after.host,
								pid: after.pid,
								heartbeat: after.heartbeat,
							},
							podBLease: samples.some(sample => sample.host === "pod-b"),
							unchanged: (await fx.read()) === stop.content,
						}).toEqual({
							liveAtStop: true,
							metLive: true,
							ready: false,
							exit: 1,
							refusal: true,
							reason: true,
							lost: false,
							podALease: { holder: true, host: "pod-a", pid: a.pid, heartbeat },
							podBLease: false,
							unchanged: true,
						});
					},
					TEST_MS,
				);
			},
		);
	}
}

describe("the rows' cleanups", () => {
	it("end what a setup step made after its row ended, at once, and start nothing more; a failed cleanup fails the row", async () => {
		const ended: string[] = [];
		const row = new Row();
		row.push(() => {
			ended.push("directory");
		});
		// A setup step that outlives its row, as a database's creation can: the row's limit ends the row first.
		const stalled = Promise.withResolvers<void>();
		const setup = (async () => {
			await stalled.promise;
			await row.adopt(() => {
				ended.push("database");
			});
			row.push(() => {
				ended.push("process");
			});
		})();
		await row.close();
		const atClose = [...ended];
		stalled.resolve();
		const setupError = await setup.then(
			() => "none",
			(error: unknown) => String(error),
		);
		const failing = new Row();
		failing.push(() => {
			ended.push("second");
		});
		failing.push(() => {
			throw new Error("a client did not end");
		});
		const closeError = await failing.close().then(
			() => "none",
			(error: unknown) => String(error),
		);
		expect({ atClose, ended, setupError, closeError }).toEqual({
			atClose: ["directory"],
			ended: ["directory", "database", "second"],
			setupError: "Error: the row ended before its setup did",
			closeError: "AggregateError: the row's cleanup failed: Error: a client did not end",
		});
		expect(() => row.check()).toThrow("the row ended");
	});
});
