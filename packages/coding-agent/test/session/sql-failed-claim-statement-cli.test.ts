/**
 * The CLI's own processes on PostgreSQL or MySQL session storage whose claim statement for a stored session fails
 * rather than answers (`test/session/sql-failed-claim-statement-fixture.ts`): `omp --resume <id>` stops at startup
 * with the refusal of a resume whose ownership lease cannot be taken, which names the database's error, and RPC
 * `switch_session` answers with that refusal and stays on the session it had. Neither leaves a lease row or changes
 * the stored transcript, and neither reports at its exit that it lost unsaved entries: the refusal comes before the
 * session is adopted, so no write of it is tried. Before, both adopted the session with no lease row, every write
 * under the failed claim was refused, and the exit reported the transcript not durable and ended 1. A refused
 * `--resume` still ends 1, as every refused resume does, with the refusal and nothing else.
 *
 * Controls: the same server without the fault resumes and switches under one lease row, and the process exits 0.
 * Real processes, each on a database of its own under the CLI's default table names.
 */
import { afterAll, describe, expect, it } from "bun:test";
import * as path from "node:path";
import { readJsonl, TempDir } from "@oh-my-pi/pi-utils";
import { type FaultKind, faultyDatabase } from "./sql-failed-claim-statement-fixture";
import { cliSession, transcript } from "./sql-session-lease-fixture";

const cliEntry = path.resolve(import.meta.dir, "../../src/cli.ts");
const ID = ["01a1f777", "0000", "7000", "8000", "00000000c001"].join("-");
/** A CLI start in a fresh home on a loaded machine can take minutes. */
const TEST_MS = 300_000;
const REFUSAL = `Session ${ID} cannot be resumed: its ownership lease cannot be taken: `;
/** What an exit says when the session it ends on could not store what it wrote. */
const LOST = /unsaved entries|not durable|persistence is (still failing|indeterminate)/i;

const SERVERS: Array<{ kind: FaultKind; url: string | undefined }> = [
	{ kind: "postgres", url: process.env.OMP_TEST_SQL_POSTGRES_URL },
	{ kind: "mysql", url: process.env.OMP_TEST_SQL_MYSQL_URL },
];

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

	async sessionId(): Promise<string | undefined> {
		const data = (await this.call({ type: "get_state" })).data ?? {};
		return typeof data.sessionId === "string" ? data.sessionId : undefined;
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

for (const { kind, url } of SERVERS) {
	describe.skipIf(!url)(`the CLI on a stored session whose ${kind} claim statement fails`, () => {
		/** A CLI home with session {@link ID} stored on a database of its own, the fault on when `fault`. */
		async function setUp(fault: boolean) {
			const dir = TempDir.createSync("@omp-sql-failed-claim-cli-");
			toEnd.push(() => dir.removeSync());
			const db = await faultyDatabase(kind, url ?? "");
			toEnd.push(() => db[Symbol.asyncDispose]());
			const session = await cliSession(dir, db.dsn, ID);
			if (fault) await db.deny(ID);
			const env: Record<string, string> = {
				PATH: process.env.PATH ?? "",
				HOME: session.home,
				USERPROFILE: session.home,
				TMPDIR: process.env.TMPDIR ?? "/tmp",
				NO_COLOR: "1",
				PI_NO_TITLE: "1",
				OMP_SESSION_STORAGE: "sql",
				OMP_SESSION_SQL_DSN_FILE: session.dsnFile,
				// A read-only database refuses the store's CREATE TABLE IF NOT EXISTS too; the tables are there.
				...(kind === "postgres" ? { OMP_SESSION_SQL_CREATE_TABLE: "0" } : {}),
				...(process.env.BUN_RUNTIME_TRANSPILER_CACHE_PATH
					? { BUN_RUNTIME_TRANSPILER_CACHE_PATH: process.env.BUN_RUNTIME_TRANSPILER_CACHE_PATH }
					: {}),
			};
			return { ...session, db, env, body: transcript(ID, "before", session.cwd), dir };
		}

		it(
			"omp --resume <id>: stops with the refusal naming the database's error, no lease row, nothing written, no loss reported",
			async () => {
				const fx = await setUp(true);
				const rpc = new Rpc(["--session-dir", fx.sessionDir, "--resume", ID], fx.cwd, fx.env);
				const ready = await rpc.ready;
				const leaseRows = await fx.db.leaseRows(ID);
				const exit = await rpc.close();
				const stderr = await rpc.stderr;
				console.log(`[${kind} resume] exit ${exit}: ${stderr.trim().split("\n").slice(-3).join(" | ")}`);
				expect({
					ready,
					exit,
					refusal: stderr.includes(REFUSAL),
					reason: fx.db.fault.test(stderr),
					lost: LOST.test(stderr),
					leaseRows,
					unchanged: (await fx.db.read(fx.file)) === fx.body,
				}).toEqual({
					ready: false,
					exit: 1,
					refusal: true,
					reason: true,
					lost: false,
					leaseRows: 0,
					unchanged: true,
				});
			},
			TEST_MS,
		);

		it(
			"control: omp --resume <id> on the same server without the fault resumes under one lease row and exits 0",
			async () => {
				const fx = await setUp(false);
				const rpc = new Rpc(["--session-dir", fx.sessionDir, "--resume", ID], fx.cwd, fx.env);
				const ready = await rpc.ready;
				const sessionId = ready ? await rpc.sessionId() : undefined;
				const leaseRows = await fx.db.leaseRows(ID);
				const exit = await rpc.close();
				const stderr = await rpc.stderr;
				expect({ ready, sessionId, leaseRows, exit, lost: LOST.test(stderr) }).toEqual({
					ready: true,
					sessionId: ID,
					leaseRows: 1,
					exit: 0,
					lost: false,
				});
			},
			TEST_MS,
		);

		it(
			"RPC switch_session: answers with the refusal, stays on its session, no lease row, exits 0 with no loss reported",
			async () => {
				const fx = await setUp(true);
				const rpc = new Rpc(["--session-dir", fx.dir.join("scratch-sessions")], fx.cwd, fx.env);
				const ready = await rpc.ready;
				if (!ready) throw new Error(`the RPC process did not start: ${await rpc.stderr}`);
				const answer = await rpc.call({ type: "switch_session", sessionPath: fx.file });
				const sessionId = await rpc.sessionId();
				const leaseRows = await fx.db.leaseRows(ID);
				const exit = await rpc.close();
				const stderr = await rpc.stderr;
				console.log(`[${kind} switch] ${JSON.stringify(answer)}; exit ${exit}`);
				expect({
					success: answer.success,
					refusal: answer.error?.includes(REFUSAL) ?? false,
					reason: fx.db.fault.test(answer.error ?? ""),
					stayed: sessionId !== undefined && sessionId !== ID,
					leaseRows,
					exit,
					lost: LOST.test(stderr),
					unchanged: (await fx.db.read(fx.file)) === fx.body,
				}).toEqual({
					success: false,
					refusal: true,
					reason: true,
					stayed: true,
					leaseRows: 0,
					exit: 0,
					lost: false,
					unchanged: true,
				});
			},
			TEST_MS,
		);

		it(
			"control: RPC switch_session on the same server without the fault adopts the session under one lease row",
			async () => {
				const fx = await setUp(false);
				const rpc = new Rpc(["--session-dir", fx.dir.join("scratch-sessions")], fx.cwd, fx.env);
				const ready = await rpc.ready;
				if (!ready) throw new Error(`the RPC process did not start: ${await rpc.stderr}`);
				const answer = await rpc.call({ type: "switch_session", sessionPath: fx.file });
				const sessionId = await rpc.sessionId();
				const leaseRows = await fx.db.leaseRows(ID);
				const exit = await rpc.close();
				const stderr = await rpc.stderr;
				expect({ success: answer.success, sessionId, leaseRows, exit, lost: LOST.test(stderr) }).toEqual({
					success: true,
					sessionId: ID,
					leaseRows: 1,
					exit: 0,
					lost: false,
				});
			},
			TEST_MS,
		);
	});
}
