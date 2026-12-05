/**
 * A session created where the store has not loaded its file writes its entries once the load of that file by its
 * key lands. A call that resets or replaces the entries (`newSession`, a switch, `fork`, `createBranchedSession`)
 * while that load is held must write the turn to the session it belongs to first, or fail and change nothing; when
 * the load fails, the call fails with the load's failure, as `flush()` does, and once the store is back the turn is
 * written. SQLite always; PostgreSQL (with and without its index on `path COLLATE "C"`), MySQL and Redis where
 * `OMP_TEST_SQL_POSTGRES_URL`, `OMP_TEST_SQL_MYSQL_URL` and `OMP_TEST_REDIS_URL` name a server.
 */
import { describe, expect, it, spyOn } from "bun:test";
import * as fs from "node:fs";
import * as path from "node:path";
import { RedisSessionStorage } from "@oh-my-pi/pi-coding-agent/session/redis-session-storage";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import type { SessionStorage, SessionStorageScope } from "@oh-my-pi/pi-coding-agent/session/session-storage";
import { getAgentDir, setAgentDir, TempDir } from "@oh-my-pi/pi-utils";
import { RedisClient } from "bun";
import { openLeaseDb } from "./sql-session-lease-fixture";

const Y = "02b2e900-3333-7000-8000-0000000000b2";
const LOAD_FAILURE = "simulated: the load of the session file failed";

const backends = [
	{ kind: "sqlite", url: "sqlite" },
	{ kind: "postgres", url: process.env.OMP_TEST_SQL_POSTGRES_URL },
	{ kind: "postgres-no-c", url: process.env.OMP_TEST_SQL_POSTGRES_URL },
	{ kind: "mysql", url: process.env.OMP_TEST_SQL_MYSQL_URL },
	{ kind: "redis", url: process.env.OMP_TEST_REDIS_URL },
] as const;

type Kind = (typeof backends)[number]["kind"];
type Operation = "newSession" | "switch" | "fork" | "branch";
const OPERATIONS: Operation[] = ["newSession", "switch", "fork", "branch"];

function turn(manager: SessionManager, marker: string): void {
	manager.appendMessage({ role: "user", content: marker, timestamp: 1 });
	manager.appendMessage({
		role: "assistant",
		content: [{ type: "text", text: `${marker} reply` }],
		provider: "anthropic",
		model: "claude-sonnet-4-5",
		api: "anthropic-messages",
		stopReason: "stop",
		usage: {
			input: 1,
			output: 1,
			cacheRead: 0,
			cacheWrite: 0,
			totalTokens: 2,
			cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
		},
		timestamp: 2,
	});
}

async function settle(run: () => unknown): Promise<Error | undefined> {
	try {
		await run();
		return undefined;
	} catch (error) {
		return error instanceof Error ? error : new Error(String(error));
	}
}

/** A store on a fresh table or key prefix, with the session directories a test writes in. */
interface World extends AsyncDisposable {
	readonly storage: SessionStorage;
	readonly cwd: string;
	/** The role's session directory, which holds the session a switch opens. */
	readonly roleDir: string;
	/** The directory new sessions are created in, whose loads `state` holds or fails. */
	readonly heldDir: string;
	readonly state: { holding: boolean; failing: boolean; gate: PromiseWithResolvers<void> };
	readonly managers: SessionManager[];
	/** A session of another id stored in the role's directory, for a switch to open. */
	target(): Promise<string>;
	/** `file` as a store opened now reads it, or `""` when it holds no such path. */
	stored(file: string): Promise<string>;
}

/**
 * A store on a fresh table or key prefix, whose `load` of a scope under `heldDir` waits for `gate` while `holding`
 * is set and rejects while `failing` is set; every other load runs as it is.
 */
async function world(kind: Kind, url: string): Promise<World> {
	const temp = TempDir.createSync("@omp-load-before-reset-");
	const previousAgentDir = getAgentDir();
	setAgentDir(temp.join("agent"));
	const adapter = kind === "postgres-no-c" ? "postgres" : kind;
	const db = adapter === "redis" ? undefined : await openLeaseDb(adapter, url);
	const client = adapter === "redis" ? new RedisClient(url) : undefined;
	const prefix = `omp-load-before-reset:${crypto.randomUUID()}:`;
	const open = async (): Promise<SessionStorage> =>
		db
			? await db.open({ claims: false, load: false })
			: await RedisSessionStorage.create({ client: client!, prefix });
	const writer = await open();
	if (kind === "postgres-no-c") await db!.sql(`DROP INDEX IF EXISTS ${db!.table}_cpath`);
	const storage = await open();
	const cwd = temp.join("role");
	fs.mkdirSync(cwd, { recursive: true });
	const roleDir = SessionManager.getDefaultSessionDir(cwd, undefined, storage);
	const heldDir = SessionManager.getDefaultSessionDir(temp.join("elsewhere"), undefined, storage);
	// No directory is loaded first: on PostgreSQL without its index on `path COLLATE "C"` the first directory load
	// loads every row, and a session created then has no load to wait for.
	const state = { holding: false, failing: false, gate: Promise.withResolvers<void>() };
	const under = (scope: SessionStorageScope): boolean =>
		[...(scope.paths ?? []), ...(scope.dirs ?? [])].some(file => file.startsWith(`${heldDir}${path.sep}`));
	const original = storage.load!.bind(storage);
	const load = spyOn(storage, "load").mockImplementation(async scope => {
		if (state.failing && under(scope)) throw new Error(LOAD_FAILURE);
		if (state.holding && under(scope)) await state.gate.promise;
		await original(scope);
	});
	const managers: SessionManager[] = [];
	return {
		storage,
		cwd,
		roleDir,
		heldDir,
		state,
		managers,
		async target(): Promise<string> {
			const file = path.join(roleDir, `2026-12-05T00-00-00-001Z_${Y}.jsonl`);
			const timestamp = "2026-12-05T00:00:00.000Z";
			const lines = [
				{ type: "session", version: 3, id: Y, cwd, timestamp },
				{
					type: "message",
					id: "y1",
					parentId: null,
					timestamp,
					message: { role: "user", content: "y", timestamp: 1 },
				},
			];
			await writer.writeText(file, `${lines.map(line => JSON.stringify(line)).join("\n")}\n`);
			await writer.drain();
			return file;
		},
		async stored(file: string): Promise<string> {
			const reader = await open();
			return (await reader.exists(file)) ? await reader.readText(file) : "";
		},
		async [Symbol.asyncDispose]() {
			state.gate.resolve();
			load.mockRestore();
			for (const manager of managers) await manager.close().catch(() => undefined);
			if (db) await db[Symbol.asyncDispose]();
			if (client) {
				const keys = (await client.send("KEYS", [`${prefix}*`])) as string[];
				if (keys.length > 0) await client.send("DEL", keys);
				client.close();
			}
			setAgentDir(previousAgentDir);
			temp.removeSync();
		},
	};
}

/** Run `operation` on `manager`; `target` is the session a switch opens. */
async function run(operation: Operation, manager: SessionManager, target: string): Promise<void> {
	if (operation === "newSession") await manager.newSession();
	else if (operation === "switch") await manager.setSessionFile(target);
	else if (operation === "fork") await manager.fork();
	else {
		const leaf = manager.getLeafId();
		if (!leaf) throw new Error("no leaf to branch from");
		manager.createBranchedSession(leaf);
	}
}

/** A manager whose new session lies in the held directory, with one turn appended while the store loads it. */
function created(w: World, marker: string): { manager: SessionManager; file: string } {
	const manager = SessionManager.create(w.cwd, w.heldDir, w.storage, { suppressBreadcrumb: true });
	w.managers.push(manager);
	const file = manager.getSessionFile();
	if (!file) throw new Error("the new session has no file");
	turn(manager, marker);
	return { manager, file };
}

for (const backend of backends) {
	describe(`a call that resets the entries while the session file loads (${backend.kind})`, () => {
		for (const operation of OPERATIONS) {
			it.skipIf(!backend.url)(`${operation} writes the turn to the session it belongs to first`, async () => {
				await using w = await world(backend.kind, backend.url ?? "");
				const target = await w.target();
				w.state.holding = true;
				const { manager, file } = created(w, "held");
				// `run` stops at the first await; a call that did not wait has moved off the session by then, or soon
				// after (its drain reads the store). A real wait of up to 250 ms: a call that waits shows no signal.
				const pending = settle(() => run(operation, manager, target));
				for (let waited = 0; waited < 250 && manager.getSessionFile() === file; waited += 10) await Bun.sleep(10);
				const movedWhileHeld = manager.getSessionFile() !== file;
				w.state.gate.resolve();
				const error = await pending;
				await manager.flush();
				let retried: Error | undefined;
				// A branch cannot wait: it refuses until a flush wrote what waited, as its callers flush first.
				if (operation === "branch" && error) retried = await settle(() => run(operation, manager, target));
				await manager.flush();
				const kept = (await w.stored(file)).includes("held reply");
				console.log(
					"HELD_RESET",
					backend.kind,
					operation,
					JSON.stringify({ movedWhileHeld, error: error?.message, retried: retried?.message, kept }),
				);
				expect(movedWhileHeld).toBe(false);
				expect(kept).toBe(true);
				if (operation === "branch") {
					expect(error?.message).toContain("wait for the store to load it");
					expect(retried).toBeUndefined();
				} else {
					expect(error).toBeUndefined();
				}
				expect(manager.getSessionFile()).not.toBe(file);
			});

			it.skipIf(!backend.url)(
				`${operation} fails with a failed load, changing nothing, and writes the turn once the store is back`,
				async () => {
					await using w = await world(backend.kind, backend.url ?? "");
					const target = await w.target();
					w.state.failing = true;
					const { manager, file } = created(w, "lost");
					const flushed = await settle(() => manager.flush());
					const error = await settle(() => run(operation, manager, target));
					const unchanged =
						manager.getSessionFile() === file &&
						manager.getEntries().some(entry => JSON.stringify(entry).includes("lost reply"));
					w.state.failing = false;
					// The next append loads the file again, as any write after a failed load does.
					turn(manager, "back");
					if (operation === "branch") await manager.flush();
					const after = await settle(() => run(operation, manager, target));
					await manager.flush();
					const stored = await w.stored(file);
					const kept = ["lost reply", "back reply"].map(text => stored.includes(text));
					console.log(
						"FAILED_RESET",
						backend.kind,
						operation,
						JSON.stringify({
							flushed: flushed?.message,
							error: error?.message,
							unchanged,
							after: after?.message,
							kept,
						}),
					);
					expect(flushed?.message).toContain(LOAD_FAILURE);
					expect(error?.message).toContain(LOAD_FAILURE);
					expect(unchanged).toBe(true);
					expect(after).toBeUndefined();
					expect(kept).toEqual([true, true]);
					expect(manager.getSessionFile()).not.toBe(file);
				},
			);
		}
	});
}
