/**
 * A second omp process must not write a session journal another live omp process holds. Each test starts two real
 * processes on one stored session: A, `omp --mode rpc --resume <id>`, which takes the session and writes to it
 * (`set_session_name`), and stays live; then B, which reaches the same session through one entry point and writes
 * once. After B exits (A still live), A's journal must be byte for byte what it was before B started. Where B went
 * on in a sibling instead, the sibling holds B's write: the control that the reader sees B's writes.
 *
 * Stores: file, SQLite (the CLI's `sql` store on a SQLite file), PostgreSQL and MySQL (`OMP_TEST_SQL_POSTGRES_URL` /
 * `OMP_TEST_SQL_MYSQL_URL`), Redis (`OMP_TEST_REDIS_URL`, through `OMP_SESSION_STORAGE=module`, the only way the CLI
 * runs on Redis). Entry points: `--resume <id>`, `--continue`, `OMP_SESSION_EXCLUSIVE=1 --resume <id>`, RPC
 * `open_session` and `switch_session` (the path ACP `session/load` and the TUI picker take:
 * `AgentSession.switchSession`), and the SDK (`SessionManager.open` + `createAgentSession`). Then: a holder stopped
 * (SIGSTOP) past its lease's expiry that comes back; on file storage and SQLite, whose lease is an OS lock in the
 * owners directory, a directory that is not private (set back to 0700) and one this user cannot use (every entry
 * point refuses the resume). Redis takes no ownership lease: every entry point refuses a resume there unless the
 * call opts in (`--allow-unleased-resume`, `allowUnleasedResume`), and with the opt-in the resume goes on as before.
 */
import { afterAll, describe, expect, it } from "bun:test";
import * as fs from "node:fs";
import * as path from "node:path";
import { readJsonl, TempDir } from "@oh-my-pi/pi-utils";
import { RedisClient, SQL } from "bun";
import { RedisSessionStorage } from "../../src/session/redis-session-storage";
import type { SessionStorage } from "../../src/session/session-storage";
import { SqlSessionStorage } from "../../src/session/sql-session-storage";
import { cleanupRedisPrefix } from "../helpers/redis-session-fixture";
import { cliDatabase, transcript } from "./sql-session-lease-fixture";

const cliEntry = path.resolve(import.meta.dir, "../../src/cli.ts");
const sdkEntry = path.resolve(import.meta.dir, "second-writer-sdk.ts");
const redisModule = path.resolve(import.meta.dir, "second-writer-redis-module.ts");
const ID = "01a1f777-0000-7000-8000-00000000a001";
/**
 * Long enough for a resume that waits the 35 s lease wait (`SESSION_OPEN_CLAIM_WAIT_MS`) and for the CLI's start on
 * a loaded machine, where a cold start in a fresh home took over 3 minutes.
 */
const TEST_MS = 600_000;

type StoreKind = "file" | "sqlite" | "postgres" | "mysql" | "redis";

const STORES: Array<{ kind: StoreKind; url?: string }> = [
	{ kind: "file", url: "file" },
	{ kind: "sqlite", url: "sqlite" },
	{ kind: "postgres", url: process.env.OMP_TEST_SQL_POSTGRES_URL },
	{ kind: "mysql", url: process.env.OMP_TEST_SQL_MYSQL_URL },
	{ kind: "redis", url: process.env.OMP_TEST_REDIS_URL },
];

/** The refusal of a resume on a store that takes no ownership lease (Redis), as every entry point words it. */
const LEASELESS_REFUSAL =
	`Session ${ID} cannot be resumed: its session store takes no ownership lease, so another omp process could ` +
	`write the same session. To open it anyway, pass --allow-unleased-resume to the command that opens ` +
	`it, or set allowUnleasedResume to true in the RPC command, the ACP request's _meta or the SDK call. ` +
	`Each command that opens a session names the flag in its own help.`;

const toEnd: Array<() => Promise<void>> = [];
// A failing row leaves its holder running until here; each close waits for that process to exit.
afterAll(async () => {
	for (const end of toEnd.reverse()) await end().catch(() => undefined);
}, 300_000);

/** A home whose default model is a loopback that fails any request; nothing here sends one. */
async function makeHome(home: string): Promise<void> {
	const agentDir = path.join(home, ".omp", "agent");
	await Bun.write(
		path.join(agentDir, "models.yml"),
		JSON.stringify({
			providers: {
				loopback: {
					baseUrl: "http://127.0.0.1:9/v1",
					api: "openai-completions",
					auth: "none",
					models: [
						{
							id: "default-model",
							name: "Default Model",
							reasoning: false,
							input: ["text"],
							cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
							contextWindow: 131072,
							maxTokens: 1024,
						},
					],
				},
			},
		}),
	);
	await Bun.write(
		path.join(agentDir, "config.yml"),
		JSON.stringify({ modelRoles: { default: "loopback/default-model" }, retry: { enabled: false } }),
	);
}

interface Fixture {
	dir: TempDir;
	cwd: string;
	home: string;
	sessionDir: string;
	file: string;
	/** The store takes no ownership lease (Redis): a resume there needs the opt-in. */
	leaseless: boolean;
	/** The CLI environment for this store, under `home`. */
	env(home?: string): Record<string, string>;
	/** The stored bytes of `file` as a fresh reader of the store sees them, `null` when it holds none. */
	read(file: string): Promise<string | null>;
}

async function setUp(kind: StoreKind, url: string): Promise<Fixture> {
	const dir = TempDir.createSync("@omp-second-writer-");
	toEnd.push(async () => dir.removeSync());
	const cwd = dir.path();
	const home = dir.join("home");
	const sessionDir = dir.join("sessions");
	const file = path.join(sessionDir, `2026-11-17T00-00-00-000Z_${ID}.jsonl`);
	await makeHome(home);
	fs.mkdirSync(sessionDir, { recursive: true });
	const baseEnv = (h: string): Record<string, string> => ({
		PATH: process.env.PATH ?? "",
		HOME: h,
		USERPROFILE: h,
		TMPDIR: process.env.TMPDIR ?? "/tmp",
		NO_COLOR: "1",
		PI_NO_TITLE: "1",
		// One transpiler cache for every CLI start, so each fresh home does not transpile the CLI again.
		...(process.env.BUN_RUNTIME_TRANSPILER_CACHE_PATH
			? { BUN_RUNTIME_TRANSPILER_CACHE_PATH: process.env.BUN_RUNTIME_TRANSPILER_CACHE_PATH }
			: {}),
	});
	const body = transcript(ID, "before", cwd);
	if (kind === "file") {
		fs.writeFileSync(file, body);
		return {
			dir,
			cwd,
			home,
			sessionDir,
			file,
			leaseless: false,
			env: (h = home) => ({ ...baseEnv(h), OMP_SESSION_STORAGE: "file" }),
			read: async f => (fs.existsSync(f) ? fs.readFileSync(f, "utf8") : null),
		};
	}
	if (kind === "redis") {
		const prefix = `omp-second-writer:${crypto.randomUUID()}:`;
		// Runs after the processes this case starts have exited: `toEnd` runs in reverse.
		toEnd.push(() => cleanupRedisPrefix(new RedisClient(url), prefix));
		const open = async (): Promise<{ store: SessionStorage; client: RedisClient }> => {
			const client = new RedisClient(url);
			return { store: await RedisSessionStorage.create({ client, prefix }), client };
		};
		const { store, client } = await open();
		await store.writeText(file, body);
		await store.drain();
		client.close();
		return {
			dir,
			cwd,
			home,
			sessionDir,
			file,
			leaseless: true,
			env: (h = home) => ({
				...baseEnv(h),
				OMP_SESSION_STORAGE: "module",
				OMP_SESSION_STORAGE_MODULE: redisModule,
				SECOND_WRITER_REDIS_URL: url,
				SECOND_WRITER_REDIS_PREFIX: prefix,
			}),
			read: async f => {
				const reader = await open();
				try {
					await reader.store.refresh?.();
					return (await reader.store.exists(f)) ? await reader.store.readText(f) : null;
				} finally {
					reader.client.close();
				}
			},
		};
	}
	let dsn: string;
	if (kind === "sqlite") dsn = `sqlite://${dir.join("sessions.db")}`;
	else {
		const db = await cliDatabase(kind, url);
		toEnd.push(async () => {
			await db[Symbol.asyncDispose]();
		});
		dsn = db.dsn;
	}
	const dsnFile = dir.join("dsn");
	await Bun.write(dsnFile, `${dsn}\n`);
	const open = async (): Promise<{ store: SqlSessionStorage; client: SQL }> => {
		const client = new SQL(dsn);
		return { store: await SqlSessionStorage.create({ client, claims: false }), client };
	};
	{
		const { store, client } = await open();
		await store.writeText(file, body);
		await store.drain();
		await client.end();
	}
	return {
		dir,
		cwd,
		home,
		sessionDir,
		file,
		leaseless: false,
		env: (h = home) => ({ ...baseEnv(h), OMP_SESSION_STORAGE: "sql", OMP_SESSION_SQL_DSN_FILE: dsnFile }),
		read: async f => {
			const reader = await open();
			try {
				await reader.store.refresh();
				return (await reader.store.exists(f)) ? await reader.store.readText(f) : null;
			} finally {
				await reader.client.end();
			}
		},
	};
}

type RpcFrame = { type?: string; id?: string; success?: boolean; error?: string; data?: Record<string, unknown> };

/** One `omp --mode rpc` process; `ready` settles true at its ready frame, false when it exits first. */
class Rpc {
	readonly proc: Bun.Subprocess<"pipe", "pipe", "pipe">;
	readonly stderr: Promise<string>;
	readonly ready: Promise<boolean>;
	readonly #responses = new Map<string, PromiseWithResolvers<RpcFrame>>();
	#seq = 0;

	constructor(args: string[], cwd: string, env: Record<string, string>) {
		const proc = Bun.spawn(
			[
				process.execPath,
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
		const stderr = new Response(proc.stderr).text();
		this.proc = proc;
		this.stderr = stderr;
		const ready = Promise.withResolvers<boolean>();
		this.ready = ready.promise;
		const responses = this.#responses;
		void (async () => {
			for await (const frame of readJsonl<RpcFrame>(proc.stdout)) {
				if (frame.type === "ready") ready.resolve(true);
				if (frame.type === "response" && frame.id) responses.get(frame.id)?.resolve(frame);
			}
			ready.resolve(false);
			for (const waiter of responses.values()) waiter.reject(new Error(`RPC ended: ${await stderr}`));
		})();
	}

	get pid(): number {
		return this.proc.pid;
	}

	async call(command: Record<string, unknown>): Promise<RpcFrame> {
		const id = `c${++this.#seq}`;
		const waiter = Promise.withResolvers<RpcFrame>();
		this.#responses.set(id, waiter);
		this.proc.stdin.write(`${JSON.stringify({ ...command, id })}\n`);
		this.proc.stdin.flush();
		return await waiter.promise;
	}

	async state(): Promise<{ sessionFile?: string; sessionId?: string }> {
		const frame = await this.call({ type: "get_state" });
		const data = frame.data ?? {};
		return {
			sessionFile: typeof data.sessionFile === "string" ? data.sessionFile : undefined,
			sessionId: typeof data.sessionId === "string" ? data.sessionId : undefined,
		};
	}

	/** End stdin and wait for the exit, which publishes and releases. */
	async close(): Promise<number> {
		if (this.proc.exitCode !== null || this.proc.signalCode !== null) return this.proc.exitCode ?? -1;
		this.proc.stdin.end();
		// A real wait: the process's own exit is what is awaited, bounded so a hung one cannot hold the run.
		const exited = await Promise.race([this.proc.exited.then(() => true), Bun.sleep(30_000).then(() => false)]);
		if (!exited) this.proc.kill("SIGKILL");
		return await this.proc.exited;
	}
}

function startRpc(fx: Fixture, args: string[], env: Record<string, string> = fx.env()): Rpc {
	const rpc = new Rpc(args, fx.cwd, env);
	toEnd.push(async () => {
		rpc.proc.kill("SIGCONT");
		await rpc.close();
	});
	return rpc;
}

async function until(check: () => Promise<boolean>, ms: number, what: string): Promise<void> {
	const deadline = Date.now() + ms;
	while (!(await check())) {
		if (Date.now() > deadline) throw new Error(`timed out waiting for ${what}`);
		// Polls another process's store: there is no event to await across processes.
		await Bun.sleep(100);
	}
}

/**
 * A, the holder: resume the session, write `held-by-A`, and check it landed in `fx.file`. On a store that takes no
 * lease A resumes it by an RPC switch with the per-call opt-in (a field an older omp ignores, so the same holder
 * runs on the release before the refusal too).
 */
async function startHolder(fx: Fixture): Promise<Rpc> {
	const a = fx.leaseless
		? startRpc(fx, ["--session-dir", fx.dir.join("holder-sessions")])
		: startRpc(fx, ["--session-dir", fx.sessionDir, "--resume", ID]);
	if (!(await a.ready)) throw new Error(`holder did not start (exit ${await a.proc.exited}): ${await a.stderr}`);
	if (fx.leaseless) {
		const switched = await a.call({ type: "switch_session", sessionPath: fx.file, allowUnleasedResume: true });
		expect(switched.success).toBe(true);
	}
	expect((await a.call({ type: "set_session_name", name: "held-by-A" })).success).toBe(true);
	expect((await a.state()).sessionFile).toBe(fx.file);
	await until(async () => (await fx.read(fx.file))?.includes("held-by-A") === true, 15_000, "A's write");
	return a;
}

type Entry = "resume" | "continue" | "exclusive" | "session-id" | "rpc-open" | "switch" | "sdk";
const ENTRIES: Entry[] = ["resume", "continue", "exclusive", "session-id", "rpc-open", "switch", "sdk"];

/**
 * What B did: the session it went on in (`undefined` if it stopped), its exit, its stderr, and `refusal`, the
 * error B's open, switch or SDK start answered with when it refused the session.
 */
interface Second {
	sessionFile?: string;
	exit: number;
	stderr: string;
	refusal?: string;
}

/**
 * B: reach the session through `entry` and write `written-by-B` once, unless the entry refuses the session. With
 * `optIn`, B passes the explicit opt-in to resume on a store that takes no lease, as that entry takes it.
 */
async function runSecond(
	fx: Fixture,
	entry: Entry,
	env: Record<string, string> = fx.env(),
	optIn = false,
): Promise<Second> {
	if (entry === "sdk") {
		const proc = Bun.spawn(
			[
				process.execPath,
				sdkEntry,
				JSON.stringify({
					file: fx.file,
					sessionDir: fx.sessionDir,
					cwd: fx.cwd,
					name: "written-by-B",
					allowUnleasedResume: optIn,
				}),
			],
			{ cwd: fx.cwd, env, stdout: "pipe", stderr: "pipe" },
		);
		const [out, stderr, exit] = await Promise.all([
			new Response(proc.stdout).text(),
			new Response(proc.stderr).text(),
			proc.exited,
		]);
		const line = out.trim().split("\n").at(-1) ?? "";
		const report: { sessionFile?: unknown; refusal?: unknown } = line.startsWith("{") ? JSON.parse(line) : {};
		return {
			sessionFile: typeof report.sessionFile === "string" ? report.sessionFile : undefined,
			exit,
			stderr,
			refusal: typeof report.refusal === "string" ? report.refusal : undefined,
		};
	}
	const optInFlag = optIn ? ["--allow-unleased-resume"] : [];
	const args =
		entry === "resume" || entry === "exclusive"
			? ["--session-dir", fx.sessionDir, "--resume", ID, ...optInFlag]
			: entry === "continue"
				? ["--session-dir", fx.sessionDir, "--continue", ...optInFlag]
				: entry === "session-id"
					? ["--session-dir", fx.sessionDir, "--session-id", ID, ...optInFlag]
					: ["--session-dir", fx.dir.join("scratch-sessions")];
	const b = startRpc(fx, args, entry === "exclusive" ? { ...env, OMP_SESSION_EXCLUSIVE: "1" } : env);
	if (!(await b.ready)) return { exit: await b.proc.exited, stderr: await b.stderr };
	let refusal: string | undefined;
	if (entry === "rpc-open" || entry === "switch") {
		const opt = optIn ? { allowUnleasedResume: true } : {};
		const answer =
			entry === "rpc-open"
				? await b.call({ type: "open_session", sessionDir: fx.sessionDir, ...opt })
				: await b.call({ type: "switch_session", sessionPath: fx.file, ...opt });
		if (!answer.success) refusal = answer.error ?? "(no error text)";
	}
	const named = await b.call({ type: "set_session_name", name: "written-by-B" });
	const { sessionFile } = await b.state();
	const exit = await b.close();
	if (!named.success) throw new Error(`B's write failed: ${named.error}`);
	return { sessionFile, exit, stderr: await b.stderr, refusal };
}

/**
 * The check every row makes: A's journal is byte for byte what it was before B ran, and where B went on in a
 * sibling of it instead, the sibling holds B's write (the reader sees B's writes). A B whose open or switch was
 * refused stays on the session it started with, which is no sibling.
 */
async function expectHeldJournalUntouched(fx: Fixture, before: string | null, second: Second): Promise<void> {
	const after = await fx.read(fx.file);
	const report = {
		bWentTo: second.sessionFile,
		bExit: second.exit,
		heldJournalHasB: after?.includes("written-by-B") ?? false,
		...(second.refusal ? { bRefused: second.refusal } : {}),
		...(second.exit !== 0 ? { bStopped: second.stderr.trim().split("\n").slice(-2).join(" | ") } : {}),
	};
	console.log(`[second-writer] ${JSON.stringify(report)}`);
	if (second.sessionFile && second.sessionFile !== fx.file && second.refusal === undefined) {
		expect(await fx.read(second.sessionFile)).toContain("written-by-B");
	}
	expect(report.heldJournalHasB).toBe(false);
	expect(after).toBe(before);
}

/** How each entry refuses a resume: the CLI stops with one `Error:` line, an open or switch answers the error. */
function expectRefused(fx: Fixture, entry: Entry, second: Second, refusal: string): void {
	if (entry === "rpc-open" || entry === "switch") {
		// The open or switch is refused, and B stays on the session it had.
		expect(second.refusal).toBe(refusal);
		expect(second.sessionFile).not.toBe(fx.file);
	} else if (entry === "sdk") {
		expect(second.refusal).toBe(refusal);
	} else {
		// The CLI stops before it writes anything, with the reason on stderr: one `Error:` line, no stack dump.
		expect({ stopped: second.sessionFile === undefined, failed: second.exit !== 0 }).toEqual({
			stopped: true,
			failed: true,
		});
		expect(second.stderr.split("\n").map(line => line.trim())).toContain(`Error: ${refusal}`);
	}
}

for (const { kind, url } of STORES) {
	describe.skipIf(!url)(`a second process on a session another live process holds (${kind})`, () => {
		for (const entry of ENTRIES) {
			it(
				`${entry}: writes nothing to the held journal (${kind})`,
				async () => {
					const fx = await setUp(kind, url ?? "");
					const a = await startHolder(fx);
					const before = await fx.read(fx.file);
					const second = await runSecond(fx, entry);
					await expectHeldJournalUntouched(fx, before, second);
					if (fx.leaseless) {
						// The store takes no lease: every entry refuses the resume without the opt-in.
						expectRefused(fx, entry, second, LEASELESS_REFUSAL);
					} else {
						expect(second.refusal).toBeUndefined();
						if (entry === "exclusive" || entry === "session-id") {
							// It stops non-zero before it writes anything (`--session-id` refuses a session another process
							// holds).
							expect({ stopped: second.sessionFile === undefined, failed: second.exit !== 0 }).toEqual({
								stopped: true,
								failed: true,
							});
						}
					}
					// A is still live and still writes its journal.
					expect((await a.call({ type: "set_session_name", name: "A-still-writes" })).success).toBe(true);
					expect((await a.state()).sessionFile).toBe(fx.file);
					await a.close();
				},
				TEST_MS,
			);
		}

		it(
			`a holder stopped past its lease's expiry and resumed never shares a journal with its successor (${kind})`,
			async () => {
				const fx = await setUp(kind, url ?? "");
				const a = await startHolder(fx);
				a.proc.kill("SIGSTOP");
				let second: Second;
				try {
					// B's resume waits up to 35 s for A's lease to go or expire (30 s after A's last heartbeat).
					second = await runSecond(fx, "resume");
				} finally {
					a.proc.kill("SIGCONT");
				}
				const named = await a.call({ type: "set_session_name", name: "A-after-stop" });
				const aState = await a.state();
				await a.close();
				const journal = (await fx.read(fx.file)) ?? "";
				const report = {
					bWentTo: second.sessionFile,
					aWentTo: aState.sessionFile,
					aWrote: named.success,
					journalHasB: journal.includes("written-by-B"),
					journalHasAAfterStop: journal.includes("A-after-stop"),
				};
				console.log(`[second-writer] ${JSON.stringify(report)}`);
				expect(report.journalHasB && report.journalHasAAfterStop).toBe(false);
			},
			TEST_MS,
		);
	});
}

/** The owners directory under A's home that holds the session leases: ~/.omp/run/session-owners, or the XDG one. */
function ownersDirOf(fx: Fixture): string {
	const owners = [...new Bun.Glob("**/session-owners").scanSync({ cwd: fx.home, dot: true, onlyFiles: false })];
	expect(owners).toHaveLength(1);
	return path.join(fx.home, owners[0]!);
}

for (const kind of ["file", "sqlite"] as const) {
	describe(`the OS lease (${kind})`, () => {
		it(
			`a lease directory that is not private is set back to 0700 and does not let a second process write the held journal (${kind})`,
			async () => {
				const fx = await setUp(kind, kind);
				const a = await startHolder(fx);
				const ownersDir = ownersDirOf(fx);
				fs.chmodSync(ownersDir, 0o755);
				const before = await fx.read(fx.file);
				const second = await runSecond(fx, "resume");
				const mode = fs.statSync(ownersDir).mode & 0o777;
				fs.chmodSync(ownersDir, 0o700);
				await expectHeldJournalUntouched(fx, before, second);
				expect(second.refusal).toBeUndefined();
				expect(mode.toString(8)).toBe("700");
				await a.close();
			},
			TEST_MS,
		);

		for (const entry of ENTRIES) {
			it(
				`${entry}: a lease directory this user cannot use refuses the resume and writes nothing (${kind})`,
				async () => {
					const fx = await setUp(kind, kind);
					const a = await startHolder(fx);
					// The directory moves aside and a symlink to it takes its place: A keeps its lease, and B finds no
					// private directory it owns there (a symlink is never set back to 0700).
					const ownersDir = ownersDirOf(fx);
					const movedDir = `${ownersDir}.moved`;
					fs.renameSync(ownersDir, movedDir);
					fs.symlinkSync(movedDir, ownersDir);
					let second: Second;
					try {
						const before = await fx.read(fx.file);
						second = await runSecond(fx, entry);
						await expectHeldJournalUntouched(fx, before, second);
					} finally {
						fs.unlinkSync(ownersDir);
						fs.renameSync(movedDir, ownersDir);
					}
					const refusal =
						`Session ${ID} cannot be resumed: its ownership lease cannot be taken: ` +
						`Session ownership lease directory ${ownersDir} is not a private directory owned by this user. ` +
						`Make ${ownersDir} a directory this user owns with mode 0700, then open this session again.`;
					expectRefused(fx, entry, second, refusal);
					// A is still live and still writes its journal.
					expect((await a.call({ type: "set_session_name", name: "A-still-writes" })).success).toBe(true);
					expect((await a.state()).sessionFile).toBe(fx.file);
					await a.close();
				},
				TEST_MS,
			);
		}
	});
}

describe.skipIf(!process.env.OMP_TEST_REDIS_URL)("the explicit opt-in on a store that takes no lease (redis)", () => {
	for (const entry of ["resume", "continue", "session-id", "rpc-open", "switch", "sdk"] as const) {
		it(
			`${entry} with the opt-in resumes the stored session as before (redis)`,
			async () => {
				const fx = await setUp("redis", process.env.OMP_TEST_REDIS_URL ?? "");
				const second = await runSecond(fx, entry, fx.env(), true);
				const journal = (await fx.read(fx.file)) ?? "";
				console.log(
					`[second-writer] ${JSON.stringify({ bWentTo: second.sessionFile, bExit: second.exit, refusal: second.refusal })}`,
				);
				expect({
					refusal: second.refusal,
					wentTo: second.sessionFile,
					exit: second.exit,
					wrote: journal.includes("written-by-B"),
				}).toEqual({ refusal: undefined, wentTo: fx.file, exit: 0, wrote: true });
			},
			TEST_MS,
		);
	}
});
