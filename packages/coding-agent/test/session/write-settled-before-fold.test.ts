/**
 * A write this manager queued before a synchronous fold of every entry commits before the fold starts, on a
 * PostgreSQL store that claims sessions, whose write transactions may idle for 600 ms under `LEASE`
 * (`postgresWriteIdleCapMs`). Each case holds the write's statement answer back from the store `ANSWER_HOLD_MS`, on a
 * real timer, as a slow network would: a timer cannot fire during a synchronous fold, so a fold that starts meanwhile
 * leaves the transaction idle on the server until it ends. The fold, made slow here, takes about 1.5 s.
 *
 * - The open after an interrupted turn appends the records that end the turn early in `createAgentSession`. Their write
 *   is held until the advisors' tool builds, the open's last wait before the session constructor, and that wait lasts
 *   until the write's statement is answered. The constructor's first `core.todo` read then folds every entry.
 * - A request of a resumed session that keeps its stored prompt bytes: entries appended just before the request's
 *   prompt-cache hook, whose read folds them.
 *
 * These wait in real time: the cap is the database's own timeout. They run when `OMP_TEST_SQL_POSTGRES_URL` names a
 * database. A last case, on file storage, supersedes a request's prompt while the hook waits in `settleOwnWrites()`:
 * that request releases nothing of the prompt it no longer serves.
 */
import { describe, expect, it, vi } from "bun:test";
import * as path from "node:path";
import { getBundledModel } from "@oh-my-pi/pi-catalog/models";
import { ModelRegistry } from "@oh-my-pi/pi-coding-agent/config/model-registry";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { createAgentSession } from "@oh-my-pi/pi-coding-agent/sdk";
import { AuthStorage } from "@oh-my-pi/pi-coding-agent/session/auth-storage";
import { INTERRUPTED_TURN_ERROR, SESSION_EXIT_CUSTOM_TYPE } from "@oh-my-pi/pi-coding-agent/session/exit-diagnostics";
import { promptCacheReducer } from "@oh-my-pi/pi-coding-agent/session/prompt-cache-observation";
import type { SessionReducer } from "@oh-my-pi/pi-coding-agent/session/session-reducers";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import { SessionTools } from "@oh-my-pi/pi-coding-agent/session/session-tools";
import type {
	SqlSessionStorageClient,
	SqlSessionStorageResult,
	SqlSessionStorageTransaction,
} from "@oh-my-pi/pi-coding-agent/session/sql-session-storage";
import { BUILTIN_TOOLS } from "@oh-my-pi/pi-coding-agent/tools";
import { todoReducer } from "@oh-my-pi/pi-coding-agent/tools/todo";
import { TempDir } from "@oh-my-pi/pi-utils";
import {
	answer,
	gatewayModelsYml,
	gatewaySessionOptions,
	mockGatewayFetch,
	withoutCacheControl,
} from "../helpers/anthropic-gateway";
import {
	type LeaseDb,
	openLeaseDb,
	ROW_LEASE_BACKENDS,
	reserveWrapped,
	STILL,
	until,
} from "./sql-session-lease-fixture";

const LEASE = { expiryMs: 1000, heartbeatMs: 200 };
const PADDING_ENTRIES = 1500;
const PADDING = "test.write-settled-before-fold.padding";
const STEP_MS = 1;
const ANSWER_HOLD_MS = 50;
const USAGE = {
	input: 10,
	output: 2,
	cacheRead: 0,
	cacheWrite: 0,
	totalTokens: 12,
	cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
};

function work(ms: number): void {
	const end = Bun.nanoseconds() + ms * 1e6;
	while (Bun.nanoseconds() < end) {}
}

/** Session `id`: padding entries, then a turn whose tool call got no result before the process stopped on a signal. */
function interruptedSessionText(id: string, cwd: string): string {
	const timestamp = "2026-12-01T00:00:00.000Z";
	const lines: object[] = [{ type: "session", version: 3, id, timestamp, cwd }];
	let parentId: string | null = null;
	const push = (entry: object) => {
		const entryId = lines.length.toString(16).padStart(8, "0");
		lines.push({ ...entry, id: entryId, parentId, timestamp });
		parentId = entryId;
	};
	for (let n = 0; n < PADDING_ENTRIES; n++) push({ type: "custom", customType: PADDING, data: { n } });
	push({ type: "message", message: { role: "user", content: "read the file", timestamp: 1 } });
	push({
		type: "message",
		message: {
			role: "assistant",
			content: [{ type: "toolCall", id: "call-1", name: "read", arguments: { path: `${cwd}/a.ts` } }],
			api: "anthropic-messages",
			provider: "anthropic",
			model: "claude-sonnet-4-5",
			usage: USAGE,
			stopReason: "toolUse",
			timestamp: 2,
		},
	});
	push({
		type: "custom",
		customType: SESSION_EXIT_CUSTOM_TYPE,
		data: { reason: "signal", kind: "signal", recordedAt: "2026-12-01T00:00:01.000Z" },
	});
	return `${lines.map(line => JSON.stringify(line)).join("\n")}\n`;
}

/**
 * The first write to `db`'s session rows after `watch()`: `answered` resolves once its statement is answered, which
 * reaches the store `ANSWER_HOLD_MS` later; `commitAnsweredAt` or `commitError` says how its COMMIT ended.
 */
interface WatchedWrite {
	wrap(client: SqlSessionStorageClient): SqlSessionStorageClient;
	watch(): void;
	readonly answered: Promise<void>;
	readonly open: boolean;
	readonly commitAnsweredAt: number | undefined;
	readonly commitError: unknown;
	ended(): Promise<void>;
}

function watchedWrite(db: LeaseDb): WatchedWrite {
	const sessionRows = new RegExp(`(?:"[^"]+"\\.)?${db.table}(?:_parts)?(?![A-Za-z0-9_])`);
	const answered = Promise.withResolvers<void>();
	let watching = false;
	const state = {
		open: false,
		commitAnsweredAt: undefined as number | undefined,
		commitError: undefined as unknown,
	};
	const seen = (executor: SqlSessionStorageTransaction): SqlSessionStorageTransaction => ({
		async unsafe(query, values) {
			let result: SqlSessionStorageResult;
			try {
				result = await executor.unsafe(query, values);
			} catch (error) {
				if (state.open && query === "COMMIT") {
					state.commitError = error;
					state.open = false;
				}
				throw error;
			}
			if (state.open && query === "COMMIT") {
				state.commitAnsweredAt = performance.now();
				state.open = false;
			}
			if (watching && sessionRows.test(query) && !/^\s*SELECT/i.test(query)) {
				watching = false;
				state.open = true;
				answered.resolve();
				await Bun.sleep(ANSWER_HOLD_MS);
			}
			return result;
		},
	});
	return {
		wrap: client => ({
			options: client.options,
			unsafe: seen(client).unsafe,
			transaction: callback => client.transaction(transaction => callback(seen(transaction))),
			end: () => client.end?.() ?? Promise.resolve(),
			...reserveWrapped(client, seen),
		}),
		watch: () => {
			watching = true;
		},
		answered: answered.promise,
		get open() {
			return state.open;
		},
		get commitAnsweredAt() {
			return state.commitAnsweredAt;
		},
		get commitError() {
			return state.commitError;
		},
		ended: () =>
			until(() => state.commitAnsweredAt !== undefined || state.commitError !== undefined, 10_000, {
				what: "the watched write to end",
			}),
	};
}

/** `reducer`'s steps once `write`'s statement is answered, each `STEP_MS` long, and when the first and last ran. */
function slowStepsAfter(reducer: SessionReducer<unknown, unknown, unknown>, write: WatchedWrite) {
	const fold = { startedAt: undefined as number | undefined, endedAt: undefined as number | undefined };
	const step = reducer.step;
	vi.spyOn(reducer, "step").mockImplementation((state, entry, context) => {
		if (write.open || write.commitAnsweredAt !== undefined || write.commitError !== undefined) {
			fold.startedAt ??= performance.now();
			work(STEP_MS);
			fold.endedAt = performance.now();
		}
		return step(state, entry, context);
	});
	return fold;
}

type SessionOptions = (agentsMd: string) => Parameters<typeof createAgentSession>[0];

/** The gateway's model under `dir`, and the options of a session on it whose context file says `agentsMd`. */
async function gatewaySetup(dir: TempDir): Promise<{ authStorage: AuthStorage; options: SessionOptions }> {
	await Bun.write(dir.join("models.yml"), gatewayModelsYml());
	const authStorage = await AuthStorage.create(dir.join("auth.db"));
	const modelRegistry = new ModelRegistry(authStorage, dir.join("models.yml"));
	const model = modelRegistry.find("anthropic", "claude-opus-5-5");
	if (!model) throw new Error("Expected the gateway's claude-opus-5-5");
	return {
		authStorage,
		options: agentsMd => ({
			...gatewaySessionOptions(dir),
			authStorage,
			modelRegistry,
			settings: Settings.isolated({ "providers.cacheRetention": "long" }),
			model,
			appendSystemPrompt: "You review the parser changes of this repository.",
			contextFiles: [{ path: dir.join("AGENTS.md"), content: agentsMd }],
			skills: [],
		}),
	};
}

/** One process's answered prompt on `manager`'s new session, with "Build with make." in its context file. */
async function answerFirst(manager: SessionManager, options: SessionOptions): Promise<void> {
	const fetch = mockGatewayFetch(turn => answer(turn, { cacheWriteTokens: 100 }));
	const { session } = await createAgentSession({ ...options("Build with make."), sessionManager: manager });
	try {
		await session.prompt("first");
	} finally {
		await session.dispose();
		fetch.restore();
	}
}

const POSTGRES = ROW_LEASE_BACKENDS.find(backend => backend.adapter === "postgres");

describe.skipIf(!POSTGRES?.url)("a write queued before a fold of every entry (postgres)", () => {
	it("commits the interrupted turn's records before the session constructor folds every entry", async () => {
		await using db = await openLeaseDb("postgres", POSTGRES?.url ?? "");
		const id = Bun.randomUUIDv7();
		const write = watchedWrite(db);
		const storage = await db.open({ lease: LEASE, wrap: write.wrap });
		const file = path.join(db.dir.path(), "sessions", "-project-", `2026-12-01T00-00-00-000Z_${id}.jsonl`);
		await storage.writeText(file, interruptedSessionText(id, db.dir.path()));
		await storage.drain();
		const manager = await SessionManager.open(file, path.dirname(file), storage, { suppressBreadcrumb: true });
		await manager.claimOpenedSession();
		await until(() => storage.sessionClaimConfirmed?.(id, file) === true, 10_000, {
			what: "the claim to be confirmed",
		});
		const writeStarts = Promise.withResolvers<void>();
		const queueAppend = storage._queueAppend.bind(storage);
		vi.spyOn(storage, "_queueAppend").mockImplementation((...args) =>
			writeStarts.promise.then(() => queueAppend(...args)),
		);
		const buildRead = BUILTIN_TOOLS.read;
		vi.spyOn(BUILTIN_TOOLS, "read").mockImplementationOnce(toolSession => {
			write.watch();
			writeStarts.resolve();
			return write.answered.then(() => buildRead(toolSession));
		});
		const fold = slowStepsAfter(todoReducer as SessionReducer<unknown, unknown, unknown>, write);

		const { session } = await createAgentSession({
			cwd: db.dir.path(),
			agentDir: db.dir.path(),
			sessionManager: manager,
			toolNames: [],
			enableMCP: false,
			enableLsp: false,
			disableExtensionDiscovery: true,
			skipPythonPreflight: true,
			settings: Settings.isolated({ "compaction.enabled": false }),
			model: getBundledModel("anthropic", "claude-sonnet-4-5"),
		});
		try {
			await write.ended();
			const ended = manager
				.getEntries()
				.some(
					entry =>
						entry.type === "message" &&
						entry.message.role === "assistant" &&
						entry.message.errorMessage === INTERRUPTED_TURN_ERROR,
				);
			expect(ended).toBe(true);
			expect(write.commitError).toBeUndefined();
			expect(write.commitAnsweredAt!).toBeLessThan(fold.startedAt!);
			expect(fold.endedAt! - fold.startedAt!).toBeGreaterThan(LEASE.expiryMs);
		} finally {
			vi.restoreAllMocks();
			await session.dispose().catch(() => undefined);
			await manager.close().catch(() => undefined);
		}
	}, 120_000);

	it("commits entries appended before a request's prompt-cache read while the stored prompt bytes are kept", async () => {
		await using db = await openLeaseDb("postgres", POSTGRES?.url ?? "");
		const gateway = await gatewaySetup(db.dir);
		const creator = SessionManager.create(db.dir.path(), db.dir.join("sessions"), await db.open({ lease: STILL }), {
			suppressBreadcrumb: true,
		});
		await answerFirst(creator, gateway.options);
		const file = creator.getSessionFile()!;
		const id = creator.getSessionId();
		await creator.close();

		const write = watchedWrite(db);
		const storage = await db.open({ lease: LEASE, wrap: write.wrap });
		const manager = await SessionManager.open(file, path.dirname(file), storage, { suppressBreadcrumb: true });
		await manager.claimOpenedSession();
		await until(() => storage.sessionClaimConfirmed?.(id, file) === true, 10_000, {
			what: "the claim to be confirmed",
		});
		const resumed = mockGatewayFetch(turn => answer(turn, { cacheWriteTokens: 100 }));
		const { session } = await createAgentSession({
			...gateway.options("Build with ninja."),
			sessionManager: manager,
		});
		const settle = SessionTools.prototype.settleModelSwitch;
		vi.spyOn(SessionTools.prototype, "settleModelSwitch").mockImplementationOnce(function (this: SessionTools) {
			for (let n = 0; n < PADDING_ENTRIES; n++) manager.appendCustomEntry(PADDING, { n });
			write.watch();
			return settle.call(this).then(() => write.answered);
		});
		const fold = slowStepsAfter(promptCacheReducer as SessionReducer<unknown, unknown, unknown>, write);
		try {
			await session.prompt("second");
			await write.ended();

			expect(withoutCacheControl(resumed.requests[0]?.system)).toContain("Build with make.");
			expect(write.commitError).toBeUndefined();
			expect(write.commitAnsweredAt!).toBeLessThan(fold.startedAt!);
			expect(fold.endedAt! - fold.startedAt!).toBeGreaterThan(LEASE.expiryMs);
		} finally {
			vi.restoreAllMocks();
			resumed.restore();
			await session.dispose().catch(() => undefined);
			await manager.close().catch(() => undefined);
			gateway.authStorage.close();
		}
	}, 120_000);
});

it("makes no prompt-cache read for a request whose prompt a newer one superseded while its writes settled", async () => {
	using dir = TempDir.createSync("@omp-write-settled-superseded-");
	const gateway = await gatewaySetup(dir);
	const creator = SessionManager.create(dir.path(), dir.join("sessions"));
	await answerFirst(creator, gateway.options);
	const file = creator.getSessionFile()!;
	await creator.close();
	const manager = await SessionManager.open(file);
	const resumed = mockGatewayFetch(turn => answer(turn, { cacheWriteTokens: 100 }));
	const { session } = await createAgentSession({ ...gateway.options("Build with ninja."), sessionManager: manager });
	let superseded = false;
	let readsAfter = 0;
	const read = manager.readReducer.bind(manager);
	vi.spyOn(manager, "readReducer").mockImplementation(((reducer: unknown, ...rest: unknown[]) => {
		if (superseded && reducer === promptCacheReducer) readsAfter++;
		return (read as (...args: unknown[]) => unknown)(reducer, ...rest);
	}) as typeof read);
	const settle = SessionTools.prototype.settleModelSwitch;
	vi.spyOn(SessionTools.prototype, "settleModelSwitch").mockImplementationOnce(function (this: SessionTools) {
		const settleWrites = manager.settleOwnWrites.bind(manager);
		vi.spyOn(manager, "settleOwnWrites").mockImplementationOnce(() => {
			superseded = true;
			void session.abort();
			return settleWrites();
		});
		return settle.call(this);
	});
	try {
		await session.prompt("second");

		expect(superseded).toBe(true);
		expect(readsAfter).toBe(0);
	} finally {
		vi.restoreAllMocks();
		resumed.restore();
		await session.dispose().catch(() => undefined);
		gateway.authStorage.close();
	}
}, 60_000);
