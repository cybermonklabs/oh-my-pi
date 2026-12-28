/**
 * The opt-in a live `omp --mode rpc` process resumed a Redis session with — the command line's
 * `--allow-unleased-resume=<id>` or an RPC `switch_session` with `allowUnleasedResume: true` — is for that session,
 * not its key. Once another process stored a different session at the key, the live process's title rename
 * (`set_session_name`) and its next entry (an RPC `bash` run, which records its output) are refused and write
 * nothing there; the rename answers with the refusal, and the entry's refusal reaches the client as the
 * session-persistence notice.
 *
 * Needs `OMP_TEST_REDIS_URL`; each case runs under a key prefix of its own.
 */
import { afterAll, describe, expect, it } from "bun:test";
import * as fs from "node:fs";
import * as path from "node:path";
import { readJsonl, TempDir } from "@oh-my-pi/pi-utils";
import { RedisClient } from "bun";
import { RedisSessionStorage } from "../../src/session/redis-session-storage";
import { cleanupRedisPrefix } from "../helpers/redis-session-fixture";
import { transcript } from "./sql-session-lease-fixture";

const REDIS_URL = process.env.OMP_TEST_REDIS_URL;
const cliEntry = path.resolve(import.meta.dir, "../../src/cli.ts");
const redisModule = path.resolve(import.meta.dir, "second-writer-redis-module.ts");
const ID = "01a1f777-0000-7000-8000-00000000c0c0";
/** Long enough for the CLI's start on a loaded machine, where a cold start in a fresh home took minutes. */
const TEST_MS = 600_000;
/** The words every refusal of a write through the opt-in starts with ({@link SessionKeyReplacedError}). */
const KEY_REFUSAL = `Session ${ID} cannot be written: its key`;

const toEnd: Array<() => Promise<void>> = [];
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
	sessionDir: string;
	file: string;
	prefix: string;
	env: Record<string, string>;
	/** The stored bytes of `key` as a fresh reader of the store sees them, `null` when it holds none. */
	read(key: string): Promise<string | null>;
	/** Store `body` at `key` as another omp process would. */
	write(key: string, body: string): Promise<void>;
}

async function setUp(url: string): Promise<Fixture> {
	const dir = TempDir.createSync("@omp-consent-key-cli-");
	toEnd.push(async () => dir.removeSync());
	const cwd = dir.path();
	const home = dir.join("home");
	const sessionDir = dir.join("sessions");
	const file = path.join(sessionDir, `2026-11-17T00-00-00-000Z_${ID}.jsonl`);
	await makeHome(home);
	fs.mkdirSync(sessionDir, { recursive: true });
	const prefix = `omp-consent-key-cli:${crypto.randomUUID()}:`;
	// Runs after the RPC process this case starts has exited: `toEnd` runs in reverse.
	toEnd.push(() => cleanupRedisPrefix(new RedisClient(url), prefix));
	const open = async (): Promise<{ store: RedisSessionStorage; client: RedisClient }> => {
		const client = new RedisClient(url);
		return { store: await RedisSessionStorage.create({ client, prefix }), client };
	};
	const write = async (key: string, body: string): Promise<void> => {
		const { store, client } = await open();
		try {
			await store.writeText(key, body);
			await store.drain();
		} finally {
			client.close();
		}
	};
	await write(file, transcript(ID, "before", cwd));
	return {
		dir,
		cwd,
		sessionDir,
		file,
		prefix,
		env: {
			PATH: process.env.PATH ?? "",
			HOME: home,
			USERPROFILE: home,
			TMPDIR: process.env.TMPDIR ?? "/tmp",
			NO_COLOR: "1",
			PI_NO_TITLE: "1",
			...(process.env.BUN_RUNTIME_TRANSPILER_CACHE_PATH
				? { BUN_RUNTIME_TRANSPILER_CACHE_PATH: process.env.BUN_RUNTIME_TRANSPILER_CACHE_PATH }
				: {}),
			OMP_SESSION_STORAGE: "module",
			OMP_SESSION_STORAGE_MODULE: redisModule,
			SECOND_WRITER_REDIS_URL: url,
			SECOND_WRITER_REDIS_PREFIX: prefix,
		},
		read: async key => {
			const reader = await open();
			try {
				await reader.store.refresh?.();
				return (await reader.store.exists(key)) ? await reader.store.readText(key) : null;
			} finally {
				reader.client.close();
			}
		},
		write,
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

	async call(command: Record<string, unknown>): Promise<RpcFrame> {
		const id = `c${++this.#seq}`;
		const waiter = Promise.withResolvers<RpcFrame>();
		this.#responses.set(id, waiter);
		this.proc.stdin.write(`${JSON.stringify({ ...command, id })}\n`);
		this.proc.stdin.flush();
		return await waiter.promise;
	}

	async state(): Promise<{ sessionFile?: string; sessionId?: string }> {
		const data = (await this.call({ type: "get_state" })).data ?? {};
		return {
			sessionFile: typeof data.sessionFile === "string" ? data.sessionFile : undefined,
			sessionId: typeof data.sessionId === "string" ? data.sessionId : undefined,
		};
	}

	/** End stdin and wait for the exit. */
	async close(): Promise<number> {
		if (this.proc.exitCode !== null || this.proc.signalCode !== null) return this.proc.exitCode ?? -1;
		this.proc.stdin.end();
		const exited = await Promise.race([this.proc.exited.then(() => true), Bun.sleep(30_000).then(() => false)]);
		if (!exited) this.proc.kill("SIGKILL");
		return await this.proc.exited;
	}
}

/**
 * Resume session `ID` in an RPC process through `entry`'s opt-in, let another process store a different session at
 * its key, then make the write `op` names through the opt-in: it must write nothing there, while the process runs
 * and after it exits.
 */
async function writeThroughOptIn(entry: "cli" | "switch", op: "rename" | "append"): Promise<void> {
	const fx = await setUp(REDIS_URL!);
	const args =
		entry === "cli"
			? ["--session-dir", fx.sessionDir, "--resume", ID, `--allow-unleased-resume=${ID}`]
			: ["--session-dir", fx.dir.join("scratch")];
	const rpc = new Rpc(args, fx.cwd, fx.env);
	toEnd.push(async () => {
		await rpc.close();
	});
	if (!(await rpc.ready)) throw new Error(await rpc.stderr);
	if (entry === "switch") {
		const switched = await rpc.call({ type: "switch_session", sessionPath: fx.file, allowUnleasedResume: true });
		expect(switched.success).toBe(true);
	}
	expect(await rpc.state()).toEqual({ sessionFile: fx.file, sessionId: ID });

	// The control: a write through the opt-in lands while the key still holds the session (the rename answers
	// once the session's writes are flushed).
	expect((await rpc.call({ type: "set_session_name", name: "control-name" })).success).toBe(true);
	expect(await fx.read(fx.file)).toContain("control-name");

	const foreign = transcript(Bun.randomUUIDv7(), "new owner", fx.cwd);
	await fx.write(fx.file, foreign);
	expect(await fx.read(fx.file)).toBe(foreign);

	if (op === "rename") {
		const renamed = await rpc.call({ type: "set_session_name", name: "for-A-only" });
		expect(renamed.success).toBe(false);
		expect(renamed.error).toContain(KEY_REFUSAL);
	} else {
		await rpc.call({ type: "bash", command: "echo for-A-only" });
	}
	// The process still owes the refused write when it closes: read the key after the exit too.
	const live = await fx.read(fx.file);
	await rpc.close();
	const stderr = await rpc.stderr;
	expect(live).toBe(foreign);
	expect(await fx.read(fx.file)).toBe(foreign);
	expect(stderr).toContain(KEY_REFUSAL);
}

describe.skipIf(!REDIS_URL)("a live process's writes through its opt-in, once the key holds another session", () => {
	for (const entry of ["cli", "switch"] as const) {
		const through = entry === "cli" ? "the command line's" : "an RPC switch's";
		for (const op of ["rename", "append"] as const) {
			it(`refuses a ${op} through ${through} opt-in`, () => writeThroughOptIn(entry, op), TEST_MS);
		}
	}
});
