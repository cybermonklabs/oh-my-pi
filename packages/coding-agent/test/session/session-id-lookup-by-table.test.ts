/**
 * A lookup by a whole session id reads, beside the files named for the id, each file the store's id
 * table names for it, whatever its own name says: a generated `_<Y>.jsonl` whose header holds X is
 * found by X, in the launch directory and in another project's, on every store that keeps an id
 * table. SQLite always; PostgreSQL (with and without the index on `path COLLATE "C"`), MySQL and
 * Redis when `OMP_TEST_SQL_POSTGRES_URL`, `OMP_TEST_SQL_MYSQL_URL` and `OMP_TEST_REDIS_URL` name
 * throwaway ones.
 */
import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import * as fs from "node:fs";
import * as path from "node:path";
import { RedisSessionStorage } from "@oh-my-pi/pi-coding-agent/session/redis-session-storage";
import { resolveResumableSession } from "@oh-my-pi/pi-coding-agent/session/session-listing";
import { computeDefaultSessionDir } from "@oh-my-pi/pi-coding-agent/session/session-paths";
import type { SessionStorage } from "@oh-my-pi/pi-coding-agent/session/session-storage";
import { getAgentDir, getSessionsDir, setAgentDir, TempDir } from "@oh-my-pi/pi-utils";
import { RedisClient } from "bun";
import { type LeaseDb, openLeaseDb } from "./sql-session-lease-fixture";

const POSTGRES_URL = process.env.OMP_TEST_SQL_POSTGRES_URL;
const MYSQL_URL = process.env.OMP_TEST_SQL_MYSQL_URL;
const REDIS_URL = process.env.OMP_TEST_REDIS_URL;

/** The id the lookup asks for, which the file's header holds. */
const X = "01a1f800-1111-7000-8000-0000000000a1";
/** The id the file's generated name records. */
const Y = "02b2e900-2222-7000-8000-0000000000b2";

const STORES: ReadonlyArray<{
	name: string;
	kind: "sqlite" | "postgres" | "mysql" | "redis";
	url: string | undefined;
	cIndex?: boolean;
}> = [
	{ name: "sqlite", kind: "sqlite", url: "sqlite" },
	{ name: "postgres with the C index", kind: "postgres", url: POSTGRES_URL, cIndex: true },
	{ name: "postgres without the C index", kind: "postgres", url: POSTGRES_URL, cIndex: false },
	{ name: "mysql", kind: "mysql", url: MYSQL_URL },
	{ name: "redis", kind: "redis", url: REDIS_URL },
];

/** A transcript of session `id`, started in `cwd`, with one prompt. */
function transcript(id: string, cwd: string): string {
	const timestamp = "2026-12-05T00:00:00.000Z";
	return `${[
		{ type: "session", version: 3, id, cwd, timestamp },
		{
			type: "message",
			id: "u1",
			parentId: null,
			timestamp,
			message: { role: "user", content: "hello", timestamp: 1 },
		},
	]
		.map(entry => JSON.stringify(entry))
		.join("\n")}\n`;
}

let tempDir: TempDir | undefined;
let previousAgentDir = "";

beforeEach(() => {
	previousAgentDir = getAgentDir();
	tempDir = TempDir.createSync("@omp-session-id-by-table-");
	setAgentDir(tempDir.join("agent"));
});

afterEach(() => {
	setAgentDir(previousAgentDir);
	tempDir?.removeSync();
	tempDir = undefined;
});

/** A store of `kind` that keeps an id table, and its disposal. */
async function openStore(
	store: (typeof STORES)[number],
): Promise<{ storage: SessionStorage; dispose(): Promise<void> }> {
	if (store.kind === "redis") {
		const client = new RedisClient(store.url ?? "");
		const prefix = `omp-test:id-by-table:${crypto.randomUUID()}:`;
		return {
			storage: await RedisSessionStorage.create({ client, prefix }),
			async dispose() {
				const keys = (await client.send("KEYS", [`${prefix}*`])) as string[];
				if (keys.length > 0) await client.send("DEL", keys);
				client.close();
			},
		};
	}
	const db: LeaseDb = await openLeaseDb(store.kind, store.url ?? "");
	// The store that makes the tables makes the C index with them; dropped, the next store opens without it.
	await (await db.open({ claims: false })).drain();
	if (store.cIndex === false) await db.sql(`DROP INDEX ${`${db.table}_ids_cpath`.slice(0, 63)}`);
	return {
		storage: await db.open({ claims: false }),
		async dispose() {
			await db[Symbol.asyncDispose]();
		},
	};
}

describe("a whole session id found by the id table", () => {
	for (const store of STORES) {
		for (const scope of ["the launch directory", "another project's directory"] as const) {
			it.skipIf(!store.url)(
				`finds a file in ${scope} whose header holds the id, though its generated name records another, on ${store.name}`,
				async () => {
					if (!tempDir) throw new Error("no temporary directory");
					const { storage, dispose } = await openStore(store);
					try {
						const cwd = tempDir.join("role");
						const otherCwd = tempDir.join("other");
						fs.mkdirSync(cwd, { recursive: true });
						fs.mkdirSync(otherCwd, { recursive: true });
						const local = scope === "the launch directory";
						const dir = local ? computeDefaultSessionDir(cwd, storage) : path.join(getSessionsDir(), "--other--");
						storage.ensureDirSync(dir);
						const file = path.join(dir, `2026-12-05T00-00-00-001Z_${Y}.jsonl`);
						await storage.writeText(file, transcript(X, local ? cwd : otherCwd));
						await storage.drain();
						// The id table names the file for the header's id.
						expect((await storage.findPathsById?.(X))?.map(entry => entry.path)).toEqual([file]);
						const found = await resolveResumableSession(X, cwd, undefined, storage, { exactId: true });
						expect({ path: found?.session.path, id: found?.session.id }).toEqual({ path: file, id: X });
						// The name's id finds no session: that file's header holds another.
						expect(await resolveResumableSession(Y, cwd, undefined, storage, { exactId: true })).toBeUndefined();
					} finally {
						await dispose();
					}
				},
				60_000,
			);
		}
	}
});
