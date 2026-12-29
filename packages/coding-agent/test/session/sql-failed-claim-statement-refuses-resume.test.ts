/**
 * A resume on PostgreSQL or MySQL session storage whose claim statement fails, rather than answers, holds no lease,
 * so it is refused, as a resume whose file or SQLite lock cannot be probed is: `SessionLeaseUnavailableError`, with
 * the database's error as the reason, the stored transcript unchanged, and no lease row. Before, the store caught the
 * failure and handed back the pending claim, and every entry point adopted the session with no lease.
 *
 * Each engine gets a fault the statement meets: PostgreSQL a database whose default is `default_transaction_read_only
 * = on` with table creation off (every write is refused, also the lease row), MySQL a CHECK constraint that refuses
 * the lease row of the resumed session's id only. Each fault is shown to be real first (an insert meets it), and each
 * entry point has a control on the same server without the fault, which resumes the session under one lease row.
 *
 * Entry points: the CLI's resume (`createSessionManager` with `--resume <file>`, as `omp --resume` runs it), RPC
 * `switch_session` (`setSessionFile` with a claim, as `AgentSession.switchSession` calls it), the `/resume`
 * picker (`InteractiveMode.handleResumeSession`), and the SDK's `createAgentSession` on a session its caller opened
 * (`SessionManager.open`, which claims nothing), whose start waits for the store's answer to its claim: the claim
 * statement of a plain claim runs in the background. A cold subagent revive has its rows beside the revive cases
 * (`test/task/subagent-revive-failed-claim-statement.test.ts`).
 */
import { afterEach, beforeAll, describe, expect, it, setDefaultTimeout, vi } from "bun:test";
import * as fs from "node:fs";
import * as path from "node:path";
import * as core from "@oh-my-pi/pi-agent-core";
import { parseArgs } from "@oh-my-pi/pi-coding-agent/cli/args";
import { ModelRegistry } from "@oh-my-pi/pi-coding-agent/config/model-registry";
import { resetSettingsForTest, Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { createSessionManager } from "@oh-my-pi/pi-coding-agent/main";
import { InteractiveMode } from "@oh-my-pi/pi-coding-agent/modes/interactive-mode";
import { createAgentSession } from "@oh-my-pi/pi-coding-agent/sdk";
import { AgentSession } from "@oh-my-pi/pi-coding-agent/session/agent-session";
import { AuthStorage } from "@oh-my-pi/pi-coding-agent/session/auth-storage";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import {
	defaultSessionStorage,
	SessionLeaseUnavailableError,
	setDefaultSessionStorage,
} from "@oh-my-pi/pi-coding-agent/session/session-storage";
import { SqlSessionStorage } from "@oh-my-pi/pi-coding-agent/session/sql-session-storage";
import { initTheme } from "@oh-my-pi/pi-tui/theme";
import { logger, TempDir } from "@oh-my-pi/pi-utils";
import { SQL } from "bun";
import { type FaultKind, faultyDatabase } from "./sql-failed-claim-statement-fixture";
import { transcript, until } from "./sql-session-lease-fixture";

setDefaultTimeout(120_000);

const SERVERS: Array<{ kind: FaultKind; url: string | undefined }> = [
	{ kind: "postgres", url: process.env.OMP_TEST_SQL_POSTGRES_URL },
	{ kind: "mysql", url: process.env.OMP_TEST_SQL_MYSQL_URL },
];

const storageBefore = defaultSessionStorage();
const cleanups: Array<() => Promise<void> | void> = [];

beforeAll(async () => {
	await initTheme();
});

afterEach(async () => {
	vi.restoreAllMocks();
	for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
	setDefaultSessionStorage(storageBefore);
	resetSettingsForTest();
});

/** A scratch directory with a stored session `id` at `file` under `sessions/`, recorded as started there. */
function scratch() {
	const dir = TempDir.createSync("@omp-sql-failed-claim-");
	cleanups.push(() => dir.remove());
	const sessionsDir = dir.join("sessions");
	fs.mkdirSync(sessionsDir, { recursive: true });
	const id = Bun.randomUUIDv7();
	const file = path.join(sessionsDir, `2026-11-17T00-00-00-000Z_${id}.jsonl`);
	return { dir, sessionsDir, id, file, body: transcript(id, "stored", dir.path()) };
}

/** The store under test, on the database `db`, as the default storage the entry points open sessions in. */
async function openStore(kind: FaultKind, dsn: string): Promise<SqlSessionStorage> {
	const client = new SQL(dsn);
	const storage = await SqlSessionStorage.create({
		client,
		claims: true,
		createTable: kind === "postgres" ? false : undefined,
	});
	cleanups.push(async () => {
		await storage.releaseHeldClaims?.();
		await storage.drain().catch(() => undefined);
		await client.end();
	});
	await storage.refresh();
	setDefaultSessionStorage(storage);
	return storage;
}

for (const { kind, url } of SERVERS) {
	describe.skipIf(!url)(`a resume whose ${kind} claim statement fails`, () => {
		/** The database with the session stored, the fault on or off, and the store under test. */
		async function setUp(fault: boolean) {
			const s = scratch();
			const db = await faultyDatabase(kind, url ?? "");
			cleanups.push(() => db[Symbol.asyncDispose]());
			await db.seed(s.file, s.body);
			if (fault) await db.deny(s.id);
			const storage = await openStore(kind, db.dsn);
			return { ...s, db, storage };
		}

		/** What a refusal leaves: the error, the lease rows of the session and whether its transcript is unchanged. */
		async function aftermath(fx: Awaited<ReturnType<typeof setUp>>, error: unknown) {
			return {
				refused: error instanceof SessionLeaseUnavailableError,
				reason: error instanceof Error && fx.db.fault.test(error.message),
				leaseRows: await fx.db.leaseRows(fx.id),
				unchanged: (await fx.db.read(fx.file)) === fx.body,
			};
		}

		it("CLI resume (--resume <file>): refused with the database's error, no lease row, nothing written", async () => {
			const fx = await setUp(true);
			let error: unknown;
			try {
				const manager = await createSessionManager(
					parseArgs(["--resume", fx.file, "--session-dir", fx.sessionsDir]),
					fx.dir.path(),
					Settings.isolated(),
				);
				if (manager) cleanups.push(() => manager.close());
			} catch (caught) {
				error = caught;
			}
			expect(await aftermath(fx, error)).toEqual({ refused: true, reason: true, leaseRows: 0, unchanged: true });
		});

		it("control: CLI resume on the same server without the fault resumes the session under one lease row", async () => {
			const fx = await setUp(false);
			const manager = await createSessionManager(
				parseArgs(["--resume", fx.file, "--session-dir", fx.sessionsDir]),
				fx.dir.path(),
				Settings.isolated(),
			);
			if (manager) cleanups.push(() => manager.close());
			expect({ id: manager?.getSessionId(), leaseRows: await fx.db.leaseRows(fx.id) }).toEqual({
				id: fx.id,
				leaseRows: 1,
			});
		});

		it("RPC switch_session (setSessionFile with a claim): refused, the session it had kept, no lease row", async () => {
			const fx = await setUp(true);
			const manager = SessionManager.create(fx.dir.path(), fx.dir.join("scratch"), fx.storage);
			cleanups.push(() => manager.close());
			const before = manager.getSessionId();
			let error: unknown;
			try {
				await manager.setSessionFile(fx.file, { claim: {} });
			} catch (caught) {
				error = caught;
			}
			expect({ ...(await aftermath(fx, error)), kept: manager.getSessionId() === before }).toEqual({
				refused: true,
				reason: true,
				leaseRows: 0,
				unchanged: true,
				kept: true,
			});
		});

		it("logs the failed claim statement by its codes, and no field of the database's own text", async () => {
			const fx = await setUp(true);
			const debug = vi.spyOn(logger, "debug").mockImplementation(() => {});
			const manager = SessionManager.create(fx.dir.path(), fx.dir.join("scratch"), fx.storage);
			cleanups.push(() => manager.close());
			await expect(manager.setSessionFile(fx.file, { claim: {} })).rejects.toThrow(SessionLeaseUnavailableError);
			const logged = debug.mock.calls.filter(
				([message]) => message === "SqlSessionStorage could not claim a session",
			);
			// A control: the failed statement reached this log, so an empty check below cannot pass.
			expect(logged.length).toBeGreaterThan(0);
			for (const [, context] of logged) {
				expect(context).toMatchObject({ sessionId: fx.id });
				expect(context).toHaveProperty("sqlstate");
				expect(context).not.toHaveProperty("error");
			}
		});

		it("control: RPC switch_session on the same server without the fault adopts the session under one lease row", async () => {
			const fx = await setUp(false);
			const manager = SessionManager.create(fx.dir.path(), fx.dir.join("scratch"), fx.storage);
			cleanups.push(() => manager.close());
			await manager.setSessionFile(fx.file, { claim: {} });
			expect({ id: manager.getSessionId(), leaseRows: await fx.db.leaseRows(fx.id) }).toEqual({
				id: fx.id,
				leaseRows: 1,
			});
		});

		/** An interactive mode on a new session in `fx.dir/scratch`, and what its `/resume` pick of `fx.file` did. */
		async function pick(fx: Awaited<ReturnType<typeof setUp>>) {
			await Settings.init({ inMemory: true, cwd: fx.dir.path() });
			const settings = Settings.isolated({ "compaction.enabled": false });
			const authStorage = await AuthStorage.create(fx.dir.join("testauth.db"));
			cleanups.push(() => authStorage.close());
			const modelRegistry = new ModelRegistry(authStorage);
			const model = modelRegistry.find("anthropic", "claude-sonnet-4-5");
			if (!model) throw new Error("Expected claude-sonnet-4-5 to exist in registry");
			const session = new AgentSession({
				agent: new core.Agent({ initialState: { model, systemPrompt: ["Test"], tools: [], messages: [] } }),
				sessionManager: SessionManager.create(fx.dir.path(), fx.dir.join("scratch"), fx.storage),
				settings,
				modelRegistry,
				toolRegistry: new Map(),
				rebuildSystemPrompt: async () => ({ systemPrompt: ["Test"] }),
			});
			cleanups.push(() => session.dispose().catch(() => undefined));
			const mode = new InteractiveMode(session, "test");
			vi.spyOn(mode, "addMessageToChat").mockReturnValue([]);
			vi.spyOn(mode, "ensureLoadingAnimation").mockImplementation(() => {});
			vi.spyOn(mode.settings, "flush").mockResolvedValue(undefined);
			mode.ui.requestRender = vi.fn();
			const shown = vi.spyOn(mode, "showError");
			let error: unknown;
			try {
				await mode.handleResumeSession(fx.file, { followContinuation: true });
			} catch (caught) {
				error = caught;
			}
			return { session, error, shown: shown.mock.calls.map(([message]) => String(message)) };
		}

		it("/resume picker: refused with the database's error shown, the session it had kept, no lease row", async () => {
			const fx = await setUp(true);
			const { session, error, shown } = await pick(fx);
			const refusal = shown.find(message =>
				message.includes("cannot be resumed: its ownership lease cannot be taken"),
			);
			expect({
				refused: error instanceof SessionLeaseUnavailableError || refusal !== undefined,
				reason: fx.db.fault.test(refusal ?? (error instanceof Error ? error.message : "")),
				adopted: session.sessionManager.getSessionId() === fx.id,
				leaseRows: await fx.db.leaseRows(fx.id),
				unchanged: (await fx.db.read(fx.file)) === fx.body,
			}).toEqual({ refused: true, reason: true, adopted: false, leaseRows: 0, unchanged: true });
		});

		it("control: /resume picker on the same server without the fault adopts the session under one lease row", async () => {
			const fx = await setUp(false);
			const { session, error, shown } = await pick(fx);
			expect({
				error: error === undefined ? undefined : String(error),
				shown,
				adopted: session.sessionManager.getSessionId() === fx.id,
				leaseRows: await fx.db.leaseRows(fx.id),
			}).toEqual({ error: undefined, shown: [], adopted: true, leaseRows: 1 });
		});

		/**
		 * The stored session as an SDK caller opens it before it starts an agent loop: `SessionManager.open`. With
		 * `closeChecked`, the case closes it itself and checks what the close said; the cleanup only makes sure it is
		 * closed.
		 */
		async function opened(
			fx: Awaited<ReturnType<typeof setUp>>,
			{ closeChecked = false }: { closeChecked?: boolean } = {},
		): Promise<SessionManager> {
			const manager = await SessionManager.open(fx.file, fx.sessionsDir, fx.storage, {
				suppressBreadcrumb: true,
				throwIfMissing: true,
			});
			cleanups.push(() => (closeChecked ? manager.close().catch(() => undefined) : manager.close()));
			return manager;
		}

		/** An agent loop on `manager`, started as an SDK caller starts one: `createAgentSession`. */
		async function startAgent(fx: Awaited<ReturnType<typeof setUp>>, manager: SessionManager) {
			await Settings.init({ inMemory: true, cwd: fx.dir.path() });
			const authStorage = await AuthStorage.create(fx.dir.join("testauth.db"));
			cleanups.push(() => authStorage.close());
			const modelRegistry = new ModelRegistry(authStorage);
			const model = modelRegistry.find("anthropic", "claude-sonnet-4-5");
			if (!model) throw new Error("Expected claude-sonnet-4-5 to exist in registry");
			const { session } = await createAgentSession({
				cwd: fx.dir.path(),
				sessionManager: manager,
				model,
				authStorage,
				modelRegistry,
				toolNames: [],
				enableMCP: false,
				enableLsp: false,
				disableExtensionDiscovery: true,
				settings: Settings.isolated({ "compaction.enabled": false }),
			});
			cleanups.push(() => session.dispose().catch(() => undefined));
			return session;
		}

		it("SDK createAgentSession on an opened session: refused with the database's error, no session, no lease row, nothing written", async () => {
			// If this regresses, the SDK claims the session without waiting for the claim statement, which fails in
			// the background: the agent loop starts on the resumed session with no lease row guarding it.
			const fx = await setUp(true);
			const manager = await opened(fx);
			let started = false;
			let error: unknown;
			try {
				await startAgent(fx, manager);
				started = true;
			} catch (caught) {
				error = caught;
			}
			expect({ ...(await aftermath(fx, error)), started }).toEqual({
				refused: true,
				reason: true,
				leaseRows: 0,
				unchanged: true,
				started: false,
			});
		});

		it("SDK createAgentSession after an earlier optimistic claim the server rejected: refused, no lease row, nothing written", async () => {
			// If this regresses, the start takes a claim taken before it (claimForWriting, whose statement ran in the
			// background and failed) as confirmed: the agent loop starts on the resumed session with no lease row.
			const fx = await setUp(true);
			const manager = await opened(fx);
			const debug = vi.spyOn(logger, "debug").mockImplementation(() => {});
			const undo = manager.claimForWriting();
			try {
				await until(
					() => debug.mock.calls.some(([message]) => message === "SqlSessionStorage could not claim a session"),
					10_000,
				);
				expect(await fx.db.leaseRows(fx.id)).toBe(0);
				const outcome = await startAgent(fx, manager).then(
					() => "started",
					(error: unknown) => (error instanceof Error ? error.name : String(error)),
				);
				expect({
					outcome,
					leaseRows: await fx.db.leaseRows(fx.id),
					journalUnchanged: (await fx.db.read(fx.file)) === fx.body,
				}).toEqual({
					outcome: "SessionLeaseUnavailableError",
					leaseRows: 0,
					journalUnchanged: true,
				});
			} finally {
				undo();
			}
		});

		it("logs a failed confirmation of a claim by its codes, and no field of the database's own text", async () => {
			// The confirmation of an optimistic claim logs at a site of its own, under the rule the claim statement's
			// log follows: the store's codes, and never a text the driver or a pooler wrote, which can quote the
			// connection string it tried (`storeErrorFields`).
			const fx = await setUp(true);
			const manager = await opened(fx);
			const debug = vi.spyOn(logger, "debug").mockImplementation(() => {});
			const undo = manager.claimForWriting();
			try {
				// The claim statement's own log lands first, in the background; what follows reads the confirmation's
				// log alone.
				await until(
					() => debug.mock.calls.some(([message]) => message === "SqlSessionStorage could not claim a session"),
					10_000,
				);
				debug.mockClear();
				await expect(startAgent(fx, manager)).rejects.toThrow(SessionLeaseUnavailableError);
				const logged = debug.mock.calls.filter(
					([message]) => message === "SqlSessionStorage could not claim a session",
				);
				// A control: the confirmation reached this log, so the checks below cannot pass on an empty set.
				expect(logged.length).toBeGreaterThan(0);
				for (const [, context] of logged) {
					expect(context).toMatchObject({ sessionId: fx.id });
					expect(context).toHaveProperty("sqlstate");
					expect(context).not.toHaveProperty("error");
				}
			} finally {
				undo();
			}
		});

		it("control: SDK createAgentSession on the same server without the fault starts the session under one lease row, and its write lands", async () => {
			const fx = await setUp(false);
			const manager = await opened(fx);
			const session = await startAgent(fx, manager);
			await session.setSessionName("an SDK resume's write", "user");
			await manager.flush();
			expect({
				id: session.sessionId,
				leaseRows: await fx.db.leaseRows(fx.id),
				saved: (await fx.db.read(fx.file))?.includes("an SDK resume's write"),
			}).toEqual({ id: fx.id, leaseRows: 1, saved: true });
		});

		/** A program's own write to the opened session before it starts the agent loop: what the append returned. */
		function preWrite(manager: SessionManager): string {
			try {
				manager.appendMessage({ role: "user", content: "program wrote before the agent", timestamp: Date.now() });
				return "ok";
			} catch (caught) {
				return caught instanceof Error ? caught.name : String(caught);
			}
		}

		it("SDK createAgentSession after a program's write to the opened session: no session adopted without a lease row", async () => {
			// If this regresses, the program's append takes the claim with the store's synchronous claim, whose
			// statement fails in the background, and the start takes that claim as held: the agent loop runs on the
			// resumed session with no lease row. The safe outcomes are a refused start, or a start on a sibling under
			// a lease of its own; the journal itself is never written, by the close that follows either. The program's
			// entry then belongs to the sibling: on MySQL, whose fault refuses only the resumed session's lease row,
			// the close saves it there; on PostgreSQL, whose fault refuses every write, it lands nowhere, and the close
			// says so instead of settling as if it were saved.
			const fx = await setUp(true);
			const manager = await opened(fx, { closeChecked: true });
			const pre = preWrite(manager);
			await Bun.sleep(300);
			let adopted: string | undefined;
			let error: unknown;
			try {
				adopted = (await startAgent(fx, manager)).sessionId;
			} catch (caught) {
				error = caught;
			}
			await Bun.sleep(500);
			await fx.storage.drain().catch(() => undefined);
			const leaseRows = await fx.db.leaseRows(fx.id);
			const closed = await manager.close().then(
				() => "saved",
				(caught: unknown) => (caught instanceof Error ? "refused" : String(caught)),
			);
			expect({
				pre,
				adoptedWithoutLease: adopted === fx.id && leaseRows === 0,
				refusedOrElsewhere:
					error instanceof SessionLeaseUnavailableError || (adopted !== undefined && adopted !== fx.id),
				unchanged: (await fx.db.read(fx.file)) === fx.body,
				closed,
			}).toEqual({
				pre: "ok",
				adoptedWithoutLease: false,
				refusedOrElsewhere: true,
				unchanged: true,
				closed: kind === "postgres" ? "refused" : "saved",
			});
		});

		it("control: SDK createAgentSession after a program's write on the same server without the fault adopts the session under one lease row", async () => {
			const fx = await setUp(false);
			const manager = await opened(fx);
			const pre = preWrite(manager);
			const session = await startAgent(fx, manager);
			await until(async () => (await fx.db.leaseRows(fx.id)) === 1, 5_000).catch(() => undefined);
			await manager.flush();
			expect({
				pre,
				adopted: session.sessionId === fx.id,
				leaseRows: await fx.db.leaseRows(fx.id),
				saved: (await fx.db.read(fx.file))?.includes("program wrote before the agent"),
			}).toEqual({ pre: "ok", adopted: true, leaseRows: 1, saved: true });
		});

		it("SDK createAgentSession that fails after it took the claim gives that claim back: no lease row stays", async () => {
			// If this regresses, the claim the start waited for is not the one its startup undo gives back: the
			// failed start leaves the session leased to this process, and the next resume of it moves to a sibling.
			const fx = await setUp(false);
			const manager = await opened(fx);
			let leaseRowsAtFailure: number | undefined;
			vi.spyOn(manager, "admitHistory").mockImplementation(async () => {
				leaseRowsAtFailure = await fx.db.leaseRows(fx.id);
				throw new Error("a startup failure after the claim");
			});
			let error: unknown;
			try {
				await startAgent(fx, manager);
			} catch (caught) {
				error = caught;
			}
			await until(async () => (await fx.db.leaseRows(fx.id)) === 0, 10_000).catch(() => undefined);
			expect({
				error: error instanceof Error ? error.message : String(error),
				leaseRowsAtFailure,
				leaseRows: await fx.db.leaseRows(fx.id),
				unchanged: (await fx.db.read(fx.file)) === fx.body,
			}).toEqual({
				error: "a startup failure after the claim",
				leaseRowsAtFailure: 1,
				leaseRows: 0,
				unchanged: true,
			});
		});
	});
}
