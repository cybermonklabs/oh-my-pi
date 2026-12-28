/**
 * A subagent's run must not end because a PostgreSQL write of its transcript failed: the write is retried or
 * reported as a persistence error, and the run goes on (INFRA-9126).
 *
 * The production failure: the first write of a new subagent transcript runs inside `SessionManager.open`. Its
 * transaction was killed by the server's idle-in-transaction timeout (SQLSTATE 25P03) while the omp main loop
 * stalled between two of its statements, and the open rejected, ending the run with only
 * "PostgresError: terminating connection due to idle-in-transaction timeout" and no stored transcript.
 *
 * Two cases, each through `runSubprocess` with SQL session storage on PostgreSQL:
 * - a real 25P03: the store's connections start with `idle_in_transaction_session_timeout = 300` ms (the server
 *   default the store's write cap honours), and the event loop blocks for longer than that after the answer to each
 *   of the first write transactions' openings;
 * - an injected store failure: the first write transactions fail with a PostgreSQL error the store did not cause,
 *   more times than any retry of the store absorbs.
 * PostgreSQL only, when `OMP_TEST_SQL_POSTGRES_URL` names a database.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "bun:test";
import * as path from "node:path";
import { unregisterCustomApis } from "@oh-my-pi/pi-ai/api-registry";
import { createMockModel, registerMockApi } from "@oh-my-pi/pi-ai/providers/mock";
import { ModelRegistry } from "@oh-my-pi/pi-coding-agent/config/model-registry";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { AgentLifecycleManager } from "@oh-my-pi/pi-coding-agent/registry/agent-lifecycle";
import { AgentRegistry } from "@oh-my-pi/pi-coding-agent/registry/agent-registry";
import type {
	SqlSessionStorageClient,
	SqlSessionStorageResult,
	SqlSessionStorageTransaction,
} from "@oh-my-pi/pi-coding-agent/session/sql-session-storage";
import { runSubprocess } from "@oh-my-pi/pi-coding-agent/task/executor";
import { getAgentDir, logger, setAgentDir, TempDir } from "@oh-my-pi/pi-utils";
import { createInMemoryAuthStorage } from "../helpers/agent-session-setup";
import { openLeaseDb, reserveWrapped } from "../session/sql-session-lease-fixture";

const URL_ENV = process.env.OMP_TEST_SQL_POSTGRES_URL;
/** A transaction-mode pooler may not pass the `options` startup parameter the real idle case sets (see the lease fixture). */
const POOLED = Boolean(process.env.OMP_TEST_SQL_POSTGRES_POOLER);

/** The server default the store's connections start with, which the store's write cap honours (300 ms). */
const SERVER_IDLE_MS = 300;
/** How long the event loop blocks after an answer: longer than {@link SERVER_IDLE_MS}. */
const STALL_MS = 800;
/** How long a held write waits for the run's first model request: a start that waits for the write stands this long. */
const HOLD_MS = 3000;
/** The start of every write transaction's first message: the write opening. */
const WRITE_OPENING = /^BEGIN ISOLATION LEVEL READ COMMITTED READ WRITE\b/;

function lowIdleDsn(url: string): string {
	const dsn = new URL(url);
	dsn.searchParams.set("options", `-c idle_in_transaction_session_timeout=${SERVER_IDLE_MS}`);
	return dsn.toString();
}

/** Block the event loop, as a long synchronous task or a garbage collection does. */
function block(ms: number): void {
	const end = performance.now() + ms;
	while (performance.now() < end) {}
}

/** What the wrapped client does to write transactions while armed. */
interface Fault {
	/** How many more write transactions to stall or fail. */
	left: number;
	kind: "stall" | "fail";
	/** The error a failed write transaction meets (`fail`). */
	error: () => Error;
	/** Write transactions the wrapper stalled or failed. */
	hits: number;
	/** What the last write transaction to fail waits for before it is sent (`fail`). */
	holdLast?: () => Promise<unknown>;
}

/** A PostgreSQL error as Bun.SQL reports one the server sent: 25P03, which ends the connection. */
function injected25P03(): Error {
	return Object.assign(new Error("terminating connection due to idle-in-transaction timeout"), {
		name: "PostgresError",
		code: "ERR_POSTGRES_SERVER_ERROR",
		errno: "25P03",
		severity: "FATAL",
	});
}

/** A server error that is no refusal of writes: XX000, an internal error the server answered a statement with. */
function injectedInternal(): Error {
	return Object.assign(new Error('could not read block 0 in file "base/1/2": read only 0 of 8192 bytes'), {
		name: "PostgresError",
		code: "ERR_POSTGRES_SERVER_ERROR",
		errno: "XX000",
		severity: "ERROR",
	});
}

/**
 * `client`, whose reserved connections apply `fault` to write transactions: with `stall`, the event loop blocks
 * for {@link STALL_MS} once the answer to the write opening arrives (whatever else the same message held); with
 * `fail`, a write transaction fails as if the server ended it: the message holding its opening fails unsent when
 * it also holds the transaction's `COMMIT`, else the opening runs and the next statement fails unsent.
 */
function faultyClient(client: SqlSessionStorageClient, fault: Fault): SqlSessionStorageClient {
	const wrap = (connection: SqlSessionStorageTransaction): SqlSessionStorageTransaction => {
		let failNext = false;
		return {
			async unsafe(query: string, values?: unknown[]): Promise<SqlSessionStorageResult> {
				if (failNext) {
					failNext = false;
					throw fault.error();
				}
				const write = fault.left > 0 && WRITE_OPENING.test(query);
				if (write && fault.kind === "fail") {
					fault.left--;
					fault.hits++;
					if (fault.left === 0) await fault.holdLast?.();
					if (/;\s*COMMIT\s*$/.test(query)) throw fault.error();
					const answer = await connection.unsafe(query, values);
					failNext = true;
					return answer;
				}
				const answer = await connection.unsafe(query, values);
				if (write) {
					fault.left--;
					fault.hits++;
					block(STALL_MS);
				}
				return answer;
			},
		};
	};
	return {
		options: client.options,
		unsafe: (query, values) => client.unsafe(query, values),
		transaction: callback => client.transaction(callback),
		end: () => client.end?.() ?? Promise.resolve(),
		...reserveWrapped(client, wrap),
	};
}

describe.skipIf(!URL_ENV)("a subagent whose transcript write fails on PostgreSQL", () => {
	let agentDir: string;
	let temp: TempDir;
	const source = "test/subagent-store-write-failure";

	beforeEach(() => {
		agentDir = getAgentDir();
		temp = TempDir.createSync("@omp-subagent-store-write-");
		setAgentDir(temp.join("agent"));
		AgentRegistry.resetGlobalForTests();
		AgentLifecycleManager.resetGlobalForTests();
		registerMockApi(source);
	});

	afterEach(async () => {
		vi.restoreAllMocks();
		await AgentLifecycleManager.global().dispose();
		AgentLifecycleManager.resetGlobalForTests();
		AgentRegistry.resetGlobalForTests();
		unregisterCustomApis(source);
		setAgentDir(agentDir);
		temp.removeSync();
	});

	async function run(
		kind: Fault["kind"],
		count: number,
		{ error = injected25P03, holdLast = false }: { error?: () => Error; holdLast?: boolean } = {},
	) {
		await using db = await openLeaseDb("postgres", URL_ENV ?? "");
		const fault: Fault = { left: 0, kind, error, hits: 0 };
		const asked = Promise.withResolvers<true>();
		const ended = Promise.withResolvers<void>();
		if (holdLast) {
			// A run that goes on during the write ends inside it, however slow the machine.
			fault.holdLast = async () => {
				if (await Promise.race([asked.promise, Bun.sleep(HOLD_MS)])) await ended.promise;
			};
		}
		const storage = await db.open({
			dsn: lowIdleDsn(URL_ENV ?? ""),
			wrap: client => faultyClient(client, fault),
		});
		const authStorage = createInMemoryAuthStorage();
		try {
			authStorage.keys.setRuntime("mock", "test-key");
			const model = createMockModel({
				handler: () => {
					asked.resolve(true);
					return { content: ["done"] };
				},
			});
			const modelRegistry = new ModelRegistry(authStorage);
			vi.spyOn(modelRegistry, "getAvailable").mockReturnValue([model]);
			const errors: unknown[] = [];
			const logged = vi.spyOn(logger, "error").mockImplementation((message: string, fields?: unknown) => {
				errors.push({ message, fields });
			});
			const artifactsDir = path.join(
				temp.path(),
				"sessions",
				"2026-12-25T00-00-00-000Z_01a2a555-9126-7000-8000-000000000001",
			);
			const cwd = temp.path();
			// Armed only now: the store's own start-up ran without the fault.
			fault.left = count;
			const result = await runSubprocess({
				cwd,
				artifactsDir,
				agent: {
					name: "task",
					description: "test",
					systemPrompt: "test",
					source: "bundled",
					tools: ["read"],
				},
				task: "say done",
				index: 0,
				id: "StoreWriteFault",
				modelOverride: `${model.provider}/${model.id}`,
				authStorage,
				modelRegistry,
				settings: Settings.isolated({ "async.enabled": false, "advisor.enabled": false }),
				sessionStorage: storage,
				enableIrc: false,
				enableLsp: false,
				enableMCP: false,
			}).finally(ended.resolve);
			fault.left = 0;
			logged.mockRestore();
			await storage.drain().catch(() => undefined);
			const transcript = await db.row(path.join(artifactsDir, "StoreWriteFault.jsonl"));
			return { result, fault, transcript, errors };
		} finally {
			await authStorage.close();
		}
	}

	it.skipIf(POOLED)(
		"goes on when the server ends its first transcript write for idleness (a real 25P03)",
		async () => {
			const { result, fault, transcript } = await run("stall", 3);
			// The fault reached the run: at least the transcript's first write was stalled.
			expect(fault.hits).toBeGreaterThan(0);
			expect({ exitCode: result.exitCode, error: result.error ?? result.stderr }).toEqual({
				exitCode: 0,
				error: expect.not.stringContaining("idle-in-transaction") as unknown as string,
			});
			expect(transcript?.content ?? "").toContain('"type":"session"');
		},
		60_000,
	);

	it("goes on when its first transcript writes fail with a store error, more often than the store retries", async () => {
		const { result, fault, transcript, errors } = await run("fail", 4);
		expect({ exitCode: result.exitCode, error: result.error ?? result.stderr }).toEqual({
			exitCode: 0,
			error: expect.not.stringContaining("idle-in-transaction") as unknown as string,
		});
		// Every injected failure reached a write of the run.
		expect(fault.hits).toBe(4);
		// The failure was reported as a persistence error, and a later write stored the transcript.
		expect(errors.some(entry => (entry as { message: string }).message === "Session persistence error.")).toBe(true);
		expect(transcript?.content ?? "").toContain('"type":"session"');
	}, 60_000);

	it("goes on when its first transcript writes fail with a server error that is no refusal of writes", async () => {
		// No later write sends the entries of a run that ends inside its failing write, so the start has to wait for it.
		const { result, fault, transcript, errors } = await run("fail", 2, { error: injectedInternal, holdLast: true });
		expect({ exitCode: result.exitCode, error: result.error ?? result.stderr }).toEqual({
			exitCode: 0,
			error: expect.not.stringContaining("could not read block") as unknown as string,
		});
		expect(fault.hits).toBe(2);
		expect(errors.some(entry => (entry as { message: string }).message === "Session persistence error.")).toBe(true);
		expect(transcript?.content ?? "").toContain('"type":"session"');
	}, 60_000);
});
