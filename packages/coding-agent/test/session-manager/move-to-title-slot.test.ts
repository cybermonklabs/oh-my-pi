/**
 * A title set while `moveTo` renames the session file. The move has not repointed the manager yet, so the
 * session file it knows is still the source. Writing the title slot in place there is right only while the
 * journal sits at the source. A rename that lands before that write leaves the write a vacated path, and its
 * whole-file fallback fails on the same path. While a move runs the title therefore waits for the full
 * rewrite the move ends with, which writes the header and its title slot at the destination.
 *
 * Each store runs the title at two barriers on the rename: before it runs, with the title's queued work
 * released behind the rename, and after it landed. File storage runs always, SQLite always, and Redis when
 * `OMP_TEST_REDIS_URL` names a throwaway server.
 */
import { RedisClient, SQL } from "bun";
import { afterEach, beforeEach, describe, expect, it, vi } from "bun:test";
import * as fs from "node:fs";
import * as path from "node:path";
import { RedisSessionStorage } from "@oh-my-pi/pi-coding-agent/session/redis-session-storage";
import { closeSessionIndex } from "@oh-my-pi/pi-coding-agent/session/session-index";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import { defaultSessionStorage, type SessionStorage } from "@oh-my-pi/pi-coding-agent/session/session-storage";
import { SqlSessionStorage } from "@oh-my-pi/pi-coding-agent/session/sql-session-storage";
import { getConfigRootDir, getSessionsDir, setAgentDir, TempDir } from "@oh-my-pi/pi-utils";
import { cleanupRedisPrefix } from "../helpers/redis-session-fixture";
import { dropSessionStoreTables, readStoredSession } from "../helpers/sql-session-storage";
import { makeAssistantMessage } from "./helpers";

/** A store under test, and what its backend holds at a key (`null` for no session there). */
interface Store {
	storage: SessionStorage;
	stored(key: string): Promise<string | null>;
}

const REDIS_URL = process.env.OMP_TEST_REDIS_URL;

let tempDir: TempDir | undefined;
const cleanups: Array<() => Promise<void>> = [];
const originalAgentDir = process.env.PI_CODING_AGENT_DIR;
const fallbackAgentDir = path.join(getConfigRootDir(), "agent");

const STORES: ReadonlyArray<{ name: string; skip: boolean; open: () => Promise<Store> }> = [
	{
		name: "file",
		skip: false,
		open: async () => ({
			storage: defaultSessionStorage(),
			stored: async key => (fs.existsSync(key) ? fs.readFileSync(key, "utf8") : null),
		}),
	},
	{
		name: "SQLite",
		skip: false,
		open: async () => {
			const client = new SQL(`sqlite:${tempDir!.join("sessions.db")}`);
			const table = `omp_title_slot_${process.pid}`;
			const storage = await SqlSessionStorage.create({ client, table, adapter: "sqlite" });
			cleanups.push(async () => {
				await dropSessionStoreTables(client, table);
				await client.end();
			});
			return { storage, stored: key => readStoredSession(client, table, key, "sqlite") };
		},
	},
	{
		name: "Redis",
		skip: !REDIS_URL,
		open: async () => {
			const client = new RedisClient(REDIS_URL ?? "");
			const prefix = `omp-test:title-slot:${crypto.randomUUID()}:`;
			cleanups.push(() => cleanupRedisPrefix(client, prefix));
			const storage = await RedisSessionStorage.create({ client, prefix });
			return { storage, stored: async key => ((await storage.exists(key)) ? storage.readText(key) : null) };
		},
	},
];

beforeEach(() => {
	tempDir = TempDir.createSync("@omp-move-title-slot-");
	setAgentDir(tempDir.join("agent"));
	fs.mkdirSync(tempDir.join("from"), { recursive: true });
	fs.mkdirSync(tempDir.join("to"), { recursive: true });
});

afterEach(async () => {
	vi.restoreAllMocks();
	// Title changes open history.db under the agent directory; Windows cannot delete an open file.
	closeSessionIndex();
	for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
	if (originalAgentDir) {
		setAgentDir(originalAgentDir);
	} else {
		setAgentDir(fallbackAgentDir);
		delete process.env.PI_CODING_AGENT_DIR;
	}
	tempDir?.removeSync();
	tempDir = undefined;
});

/**
 * Wait for `barrier`, a step inside `move`. When `move` settles first the barrier sits on a step the move never
 * took: fail at once, so the caller's `finally` restores its spies, rather than hang until the timeout with them live.
 */
function reachBarrier<T>(barrier: Promise<T>, move: Promise<void>): Promise<T> {
	return Promise.race([
		barrier,
		move.then(() => {
			throw new Error("moveTo settled without reaching the barrier on the session file's rename");
		}),
	]);
}

/**
 * Hold the rename of `source` before it runs or after it landed, on whichever rename the move uses: a store whose
 * rename never replaces (SQL, Redis) moves the session with `renameNoReplace`.
 */
function holdRename(storage: SessionStorage, source: string, when: "before" | "after") {
	const reached = Promise.withResolvers<void>();
	const allow = Promise.withResolvers<void>();
	for (const method of ["rename", "renameNoReplace"] as const) {
		const original = storage[method]?.bind(storage);
		if (!original) continue;
		vi.spyOn(storage, method).mockImplementation(async (from: string, to: string) => {
			const held = from === source;
			if (held && when === "before") {
				reached.resolve();
				await allow.promise;
			}
			await original(from, to);
			if (held && when === "after") {
				reached.resolve();
				await allow.promise;
			}
		});
	}
	return { reached: reached.promise, allow: () => allow.resolve() };
}

for (const { name, skip, open } of STORES) {
	describe.skipIf(skip)(`a title set at moveTo's rename on ${name} storage`, () => {
		for (const when of ["before", "after"] as const) {
			it(`reaches the destination when it is set ${when} the rename runs`, async () => {
				const { storage, stored } = await open();
				const manager = SessionManager.create(
					tempDir!.join("from"),
					path.join(getSessionsDir(), "--from--"),
					storage,
				);
				manager.appendMessage({ role: "user", content: "before move", timestamp: 1 });
				manager.appendMessage(makeAssistantMessage());
				await manager.flush();
				const source = manager.getSessionFile();
				if (!source) throw new Error("Expected session file");

				const hold = holdRename(storage, source, when);
				try {
					const move = manager.moveTo(tempDir!.join("to"));
					await reachBarrier(hold.reached, move);
					// The title entry is written at once: at the source before the rename runs, at the destination
					// after. Any work the title queues on the disk queue runs after the rename released in the same
					// tick, as for a title set the moment the rename starts.
					const titled = manager.setSessionName("during move", "user");
					hold.allow();
					const [title, moved] = await Promise.allSettled([titled, move]);
					expect(title).toEqual({ status: "fulfilled", value: true });
					expect(moved).toEqual({ status: "fulfilled", value: undefined });
					await manager.flush();
				} finally {
					hold.allow();
					vi.restoreAllMocks();
				}

				const destination = manager.getSessionFile();
				if (!destination || destination === source) throw new Error("Expected the session at a new key");
				await manager.close();
				expect(await stored(source)).toBeNull();
				expect(await stored(destination)).toContain('"title":"during move"');
				const reopened = await SessionManager.open(destination, undefined, storage);
				expect(reopened.getSessionName()).toBe("during move");
				expect(reopened.titleSource).toBe("user");
				await reopened.close();
			});
		}
	});
}
