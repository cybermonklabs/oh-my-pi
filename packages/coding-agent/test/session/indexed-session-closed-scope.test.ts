/**
 * A parent session that stays open while many subagent sessions under its artifacts directory open, write and close
 * keeps nothing of theirs in the store's view, with no whole `refresh()` anywhere: each closed subagent's path is no
 * longer loaded (`isLoaded` answers false, so a later synchronous call needs a load again), and once transient holders
 * let go no string on the heap names it, so a parent that runs thousands of subagents does not grow with them. The
 * parent's own file stays loaded. A path two sessions of the process opened stays loaded until both closed: after the
 * first closes, the store still holds it as loaded and a synchronous read answers before the second writes, and the
 * second writes it with no `SessionIndexScopeError`; after the second closes, it is gone.
 * SQLite always; PostgreSQL, MariaDB and Redis where `OMP_TEST_SQL_POSTGRES_URL`, `OMP_TEST_SQL_MYSQL_URL` and
 * `OMP_TEST_REDIS_URL` name throwaway ones.
 */
import { expect, it } from "bun:test";
import * as path from "node:path";
import { RedisSessionStorage } from "@oh-my-pi/pi-coding-agent/session/redis-session-storage";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import type { SessionStorage } from "@oh-my-pi/pi-coding-agent/session/session-storage";
import { TempDir } from "@oh-my-pi/pi-utils";
import { RedisClient } from "bun";
import { collectGarbage, countHeapStringsMatching, takeV8HeapSnapshot } from "../helpers/heap-snapshot";
import { openLeaseDb, STILL, transcript, userTurn } from "./sql-session-lease-fixture";

const ID = "01a1f100-0000-7000-8000-0000000000c1";
/** How many subagent sessions open, write and close under the parent. */
const SUBAGENTS = 20;
/**
 * How long a heap count waits for a transient holder of a path's string to let it go: a database client holds its
 * last query's parameters until its next query, while a path the store still holds stays counted for the whole wait.
 */
const SETTLE_MS = 5_000;

const STORES = [
	{ name: "sqlite", kind: "sqlite", url: "sqlite" },
	{ name: "postgres", kind: "postgres", url: process.env.OMP_TEST_SQL_POSTGRES_URL },
	{ name: "mariadb", kind: "mysql", url: process.env.OMP_TEST_SQL_MYSQL_URL },
	{ name: "redis", kind: "redis", url: process.env.OMP_TEST_REDIS_URL },
] as const;

/** A path's name for a heap count: its two halves, joined only where a path is made, so no frame of the test holds the whole. */
type PathMarker = readonly [head: string, tag: string];

/** Whether `text` holds the path part `marker` names, found without joining its halves: a joined copy would be counted. */
function namesPath(text: string, [head, tag]: PathMarker): boolean {
	for (let at = text.indexOf(tag, head.length); at >= 0; at = text.indexOf(tag, at + 1)) {
		if (text.startsWith(head, at - head.length)) return true;
	}
	return false;
}

/** The path of subagent `index` under the artifacts directory `stem`. */
function subagentPath(stem: string, [head, tag]: PathMarker, index: number): string {
	return path.join(stem, `${head}${tag}-${index}.jsonl`);
}

/** A store of `store`'s kind with its sessions under a root of its own, which loads no session when it opens. */
async function openStore(
	store: (typeof STORES)[number],
): Promise<{ storage: SessionStorage; root: string; dispose(): Promise<void> }> {
	if (store.kind === "redis") {
		const client = new RedisClient(store.url ?? "");
		const prefix = `omp-test:closed-scope:${crypto.randomUUID()}:`;
		const temp = TempDir.createSync("@omp-closed-scope-");
		return {
			storage: await RedisSessionStorage.create({ client, prefix }),
			root: temp.path(),
			async dispose() {
				const keys = (await client.send("KEYS", [`${prefix}*`])) as string[];
				if (keys.length > 0) await client.send("DEL", keys);
				client.close();
				temp.removeSync();
			},
		};
	}
	const db = await openLeaseDb(store.kind, store.url ?? "");
	return {
		storage: await db.open({ lease: STILL, load: false }),
		root: db.dir.path(),
		async dispose() {
			await db[Symbol.asyncDispose]();
		},
	};
}

/** Opens, writes and closes {@link SUBAGENTS} subagent sessions under `stem`; their paths live only in this frame. */
async function runSubagents(storage: SessionStorage, stem: string, marker: PathMarker): Promise<void> {
	for (let index = 0; index < SUBAGENTS; index++) {
		const target = subagentPath(stem, marker, index);
		await storage.writeText(target, transcript(`closed-subagent-${index}`, "its task"));
		await storage.drain();
		const child = await SessionManager.open(target, undefined, storage, { suppressBreadcrumb: true });
		child.appendMessage(userTurn(`its turn ${index}`));
		await child.flush();
		await child.close();
	}
}

/** How many of the subagent paths under `stem` the store's view still holds as loaded. */
function loadedSubagents(storage: SessionStorage, stem: string, marker: PathMarker): number {
	let loaded = 0;
	for (let index = 0; index < SUBAGENTS; index++) {
		if (storage.isLoaded?.(subagentPath(stem, marker, index))) loaded++;
	}
	return loaded;
}

/** How many strings of the heap name `marker`'s paths, after full collections: once none does, or {@link SETTLE_MS} passed. */
async function settledPathCount(marker: PathMarker): Promise<number> {
	for (const deadline = Date.now() + SETTLE_MS; ;) {
		await collectGarbage();
		const count = countHeapStringsMatching(takeV8HeapSnapshot(), text => namesPath(text, marker));
		if (count === 0 || Date.now() >= deadline) return count;
		// A real wait: a transient holder lets go on its own schedule, which no fake timer drives.
		await Bun.sleep(100);
	}
}

/**
 * Opens one subagent path under `stem` in two sessions, closes the first, reads the path synchronously, writes
 * through the second and closes it; the path lives only in this frame. What the second session met after the first
 * closed (or its error), and whether the store's view holds the path once both closed. The read comes before the
 * second session's write, which would load the path again by its key if the first close had let it go.
 */
async function shareOnePath(
	storage: SessionStorage,
	stem: string,
	marker: PathMarker,
): Promise<{ afterFirstClose: unknown; loadedAfterBoth: boolean | undefined }> {
	const file = subagentPath(stem, marker, 0);
	await storage.writeText(file, transcript("shared-subagent", "its task"));
	await storage.drain();
	const first = await SessionManager.open(file, undefined, storage, { suppressBreadcrumb: true });
	const second = await SessionManager.open(file, undefined, storage, { suppressBreadcrumb: true });
	await first.close();
	let afterFirstClose: unknown;
	try {
		const stillLoaded = storage.isLoaded?.(file);
		const exists = storage.existsSync(file);
		second.appendMessage(userTurn("after the first closed"));
		await second.flush();
		afterFirstClose = {
			stillLoaded,
			exists,
			sameFile: second.getSessionFile() === file,
			written: (await storage.readText(file)).includes("after the first closed"),
		};
	} catch (err) {
		afterFirstClose = String(err);
	}
	await second.close();
	return { afterFirstClose, loadedAfterBoth: storage.isLoaded?.(file) };
}

for (const store of STORES) {
	it.skipIf(!store.url)(
		`keeps nothing of a closed subagent session while its parent stays open, with no whole load, on ${store.name}`,
		async () => {
			const { storage, root, dispose } = await openStore(store);
			try {
				const parentFile = path.join(root, "sessions", "-project-", `2026-11-17T00-00-00-000Z_${ID}.jsonl`);
				await storage.writeText(parentFile, transcript(ID, "before"));
				await storage.drain();
				const parent = await SessionManager.open(parentFile, path.dirname(parentFile), storage, {
					suppressBreadcrumb: true,
				});
				try {
					await parent.claimOpenedSession();
					const stem = parentFile.slice(0, -".jsonl".length);
					const marker: PathMarker = ["closed-subagent-", Math.random().toString(36).slice(2, 12)];
					await runSubagents(storage, stem, marker);
					const loaded = loadedSubagents(storage, stem, marker);
					expect({
						loaded,
						heap: await settledPathCount(marker),
						parentLoaded: storage.isLoaded?.(parentFile),
					}).toEqual({ loaded: 0, heap: 0, parentLoaded: true });
				} finally {
					await parent.close();
				}
			} finally {
				await dispose();
			}
		},
		60_000,
	);

	it.skipIf(!store.url)(
		`keeps a path two sessions opened loaded until both closed, on ${store.name}`,
		async () => {
			const { storage, root, dispose } = await openStore(store);
			try {
				const stem = path.join(root, "sessions", "-project-", `2026-11-17T00-00-00-000Z_${ID}`);
				const marker: PathMarker = ["shared-subagent-", Math.random().toString(36).slice(2, 12)];
				const outcome = await shareOnePath(storage, stem, marker);
				expect({ ...outcome, heap: await settledPathCount(marker) }).toEqual({
					afterFirstClose: { stillLoaded: true, exists: true, sameFile: true, written: true },
					loadedAfterBoth: false,
					heap: 0,
				});
			} finally {
				await dispose();
			}
		},
		60_000,
	);
}
