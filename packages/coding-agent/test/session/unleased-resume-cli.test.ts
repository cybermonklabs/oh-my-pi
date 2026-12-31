/**
 * Two `omp --resume <id>` processes on file storage whose session ownership lease cannot be taken: the owners
 * directory (`PI_TEST_SESSION_OWNERS_DIR`) is a symlink, not a private directory this user owns. Before, each process
 * counted the session held without the lease, started, and appended to the one journal: two writers in one file. Now
 * each stops at startup with the refusal of a resume whose ownership lease cannot be taken, which names the reason; it
 * writes nothing and reports no lost entries. A refused `--resume` ends 1, as every refused resume does.
 *
 * Control: with a private owners directory the first process takes the lease and its write lands in the journal; the
 * second process's write goes to a sibling, so the journal keeps one writer.
 */
import { afterAll, describe, expect, it } from "bun:test";
import * as fs from "node:fs";
import * as path from "node:path";
import { readJsonl, TempDir } from "@oh-my-pi/pi-utils";
import { transcript } from "./sql-session-lease-fixture";

const cliEntry = path.resolve(import.meta.dir, "../../src/cli.ts");
/** A CLI start in a fresh home on a loaded machine can take minutes. */
const TEST_MS = 300_000;
/** What an exit says when the session it ends on could not store what it wrote. */
const LOST = /unsaved entries|not durable|persistence is (still failing|indeterminate)/i;

const toEnd: Array<() => Promise<void> | void> = [];
// A failing row can leave its process running until here; each close waits for that process to exit.
afterAll(async () => {
	for (const end of toEnd.reverse()) await Promise.resolve(end()).catch(() => undefined);
}, 120_000);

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
		toEnd.push(async () => {
			await this.close();
		});
	}

	async call(command: Record<string, unknown>): Promise<RpcFrame> {
		const id = `c${++this.#seq}`;
		const waiter = Promise.withResolvers<RpcFrame>();
		this.#responses.set(id, waiter);
		this.proc.stdin.write(`${JSON.stringify({ ...command, id })}\n`);
		this.proc.stdin.flush();
		return await waiter.promise;
	}

	/** End stdin and wait for the exit, which stores and releases what the session holds. */
	async close(): Promise<number> {
		if (this.proc.exitCode !== null || this.proc.signalCode !== null) return this.proc.exitCode ?? -1;
		this.proc.stdin.end();
		// The process's own exit is awaited, bounded so a hung one cannot hold the run.
		const exited = await Promise.race([this.proc.exited.then(() => true), Bun.sleep(60_000).then(() => false)]);
		if (!exited) this.proc.kill("SIGKILL");
		return await this.proc.exited;
	}
}

/** A CLI home with a session stored as a file, the owners directory its processes use, and their environment. */
interface Fixture {
	id: string;
	cwd: string;
	sessionDir: string;
	file: string;
	body: string;
	owners: string;
	env: Record<string, string>;
}

/** A CLI home with session `id` stored as a file, and an owners directory that is usable unless `fault`. */
async function setUp(fault: boolean): Promise<Fixture> {
	const dir = TempDir.createSync("@omp-unleased-resume-cli-");
	toEnd.push(() => dir.removeSync());
	const id = Bun.randomUUIDv7();
	const cwd = dir.path();
	const home = dir.join("home");
	const sessionDir = dir.join("sessions");
	const file = path.join(sessionDir, `2026-11-17T00-00-00-000Z_${id}.jsonl`);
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
	const body = transcript(id, "before", cwd);
	fs.mkdirSync(sessionDir, { recursive: true });
	fs.writeFileSync(file, body);
	const owners = dir.join("owners");
	if (fault) {
		const target = dir.join("owners-target");
		fs.mkdirSync(target, { mode: 0o700 });
		fs.symlinkSync(target, owners);
	}
	const env: Record<string, string> = {
		PATH: process.env.PATH ?? "",
		HOME: home,
		USERPROFILE: home,
		TMPDIR: process.env.TMPDIR ?? "/tmp",
		NO_COLOR: "1",
		PI_NO_TITLE: "1",
		PI_TEST_SESSION_OWNERS_DIR: owners,
		...(process.env.BUN_RUNTIME_TRANSPILER_CACHE_PATH
			? { BUN_RUNTIME_TRANSPILER_CACHE_PATH: process.env.BUN_RUNTIME_TRANSPILER_CACHE_PATH }
			: {}),
	};
	return { id, cwd, sessionDir, file, body, owners, env };
}

/** Resume the session in a new process and, once it is ready, name the session `name`: a write to its journal. */
async function resumeAndName(fx: Fixture, name: string) {
	const rpc = new Rpc(["--session-dir", fx.sessionDir, "--resume", fx.id], fx.cwd, fx.env);
	const ready = await rpc.ready;
	const named = ready ? (await rpc.call({ type: "set_session_name", name })).success === true : false;
	return { rpc, ready, named };
}

describe("two resumes of one stored session on file storage", () => {
	it(
		"whose lease cannot be taken: each stops with the refusal naming the reason, nothing written, no loss reported",
		async () => {
			const fx = await setUp(true);
			const first = await resumeAndName(fx, "named by the first process");
			const second = await resumeAndName(fx, "named by the second process");
			const exits = [await first.rpc.close(), await second.rpc.close()];
			const stderr = [await first.rpc.stderr, await second.rpc.stderr];
			console.log(
				`[file resume] exits ${exits}: ${stderr.map(text => text.trim().split("\n").slice(-2).join(" | "))}`,
			);
			const refusal = `Session ${fx.id} cannot be resumed: its ownership lease cannot be taken: `;
			const reason = `Session ownership lease directory ${fx.owners} is not a private directory owned by this user`;
			const journal = fs.readFileSync(fx.file, "utf8");
			expect({
				ready: [first.ready, second.ready],
				exits,
				refusal: stderr.map(text => text.includes(refusal) && text.includes(reason)),
				lost: stderr.map(text => LOST.test(text)),
				inJournal: [
					journal.includes("named by the first process"),
					journal.includes("named by the second process"),
				],
				unchanged: journal === fx.body,
			}).toEqual({
				ready: [false, false],
				exits: [1, 1],
				refusal: [true, true],
				lost: [false, false],
				inJournal: [false, false],
				unchanged: true,
			});
		},
		TEST_MS,
	);

	it(
		"control: with a private owners directory, only the first process writes the journal",
		async () => {
			const fx = await setUp(false);
			const first = await resumeAndName(fx, "named by the first process");
			const second = await resumeAndName(fx, "named by the second process");
			const journal = fs.readFileSync(fx.file, "utf8");
			const exits = [await second.rpc.close(), await first.rpc.close()];
			expect({
				ready: [first.ready, second.ready],
				named: [first.named, second.named],
				inJournal: [
					journal.includes("named by the first process"),
					journal.includes("named by the second process"),
				],
				exits,
			}).toEqual({
				ready: [true, true],
				named: [true, true],
				inJournal: [true, false],
				exits: [0, 0],
			});
		},
		TEST_MS,
	);
});
