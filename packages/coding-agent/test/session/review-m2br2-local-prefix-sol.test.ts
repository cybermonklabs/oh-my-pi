// Two cases of a local id-prefix resume: a canonical prefix reads the id table, not unrelated sessions
// (LOCAL_PREFIX, not on Redis, which keeps no id rows), and the CLI never opens a file whose stored header names
// another id (LOCAL_REPLACED_CLI); the `world` helper keeps only what the two use.
import { afterEach, beforeEach, describe, expect, spyOn, test } from "bun:test";
import * as fs from "node:fs";
import * as path from "node:path";
import { parseArgs } from "@oh-my-pi/pi-coding-agent/cli/args";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { createSessionManager } from "@oh-my-pi/pi-coding-agent/main";
import { RedisSessionStorage } from "@oh-my-pi/pi-coding-agent/session/redis-session-storage";
import { resolveResumableSession } from "@oh-my-pi/pi-coding-agent/session/session-listing";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import { defaultSessionStorage, setDefaultSessionStorage } from "@oh-my-pi/pi-coding-agent/session/session-storage";
import { TempDir } from "@oh-my-pi/pi-utils";
import { RedisClient } from "bun";
import { useAgentDir } from "../helpers/settings-test-state";
import { openLeaseDb } from "./sql-session-lease-fixture";

const X = "01a1f800-1111-7000-8000-0000000000a1";
const Y = "02b2e900-2222-7000-8000-0000000000b2";
const name = (id: string) => `2026-12-05T00-00-00-001Z_${id}.jsonl`;
const text = (id: string, cwd: string) =>
	JSON.stringify({ type: "session", version: 3, id, cwd, timestamp: "2026-12-05T00:00:00.000Z" }) +
	"\n" +
	JSON.stringify({
		type: "message",
		id: "u1",
		parentId: null,
		timestamp: "2026-12-05T00:00:01.000Z",
		message: { role: "user", content: "hello", timestamp: 1 },
	}) +
	"\n";
const kinds = [
	"sqlite",
	...(process.env.OMP_TEST_SQL_POSTGRES_URL ? ["postgres", "postgres-no-c"] : []),
	...(process.env.OMP_TEST_SQL_MYSQL_URL ? ["mysql"] : []),
	...(process.env.OMP_TEST_REDIS_URL ? ["redis"] : []),
];
let fixtures: AsyncDisposableStack;
beforeEach(() => {
	fixtures = new AsyncDisposableStack();
});
afterEach(async () => {
	await fixtures.disposeAsync();
});

async function world(kind: string) {
	const cleanup = fixtures.use(new AsyncDisposableStack());
	const tmp = cleanup.adopt(TempDir.createSync("@round2-sol-"), dir => dir.removeSync());
	const previousStore = defaultSessionStorage();
	cleanup.defer(() => setDefaultSessionStorage(previousStore));
	useAgentDir(cleanup, tmp.join("agent"));
	const cwd = tmp.join("role");
	const elsewhere = tmp.join("other");
	fs.mkdirSync(cwd, { recursive: true });
	fs.mkdirSync(elsewhere, { recursive: true });
	const db =
		kind === "redis"
			? undefined
			: await openLeaseDb(
					kind.startsWith("postgres") ? "postgres" : (kind as "sqlite" | "mysql"),
					kind.startsWith("postgres")
						? process.env.OMP_TEST_SQL_POSTGRES_URL!
						: kind === "mysql"
							? process.env.OMP_TEST_SQL_MYSQL_URL!
							: "sqlite",
				);
	const redis = kind === "redis" ? new RedisClient(process.env.OMP_TEST_REDIS_URL!) : undefined;
	if (db) cleanup.use(db);
	if (redis) {
		const client = redis;
		cleanup.defer(() => client.close());
	}
	const prefix = `round2-sol:${crypto.randomUUID()}:`;
	if (redis) {
		const client = redis;
		cleanup.defer(async () => {
			const keys = (await client.send("KEYS", [`${prefix}*`])) as string[];
			if (keys.length > 0) await client.send("DEL", keys);
		});
	}
	const open = async () =>
		db ? await db.open({ claims: false, load: false }) : await RedisSessionStorage.create({ client: redis!, prefix });
	if (redis) await RedisSessionStorage.enablePathIndex({ client: redis, prefix });
	const writer = await open();
	await writer.refresh?.();
	if (kind === "postgres-no-c" && "findPathsById" in writer) await db!.sql(`DROP INDEX IF EXISTS ${db!.table}_cpath`);
	const storage = await open();
	setDefaultSessionStorage(storage);
	const dir = SessionManager.getDefaultSessionDir(cwd, undefined, storage);
	const other = SessionManager.getDefaultSessionDir(elsewhere, undefined, storage);
	const managers: SessionManager[] = [];
	cleanup.defer(async () => {
		for (const manager of managers) await manager.close().catch(() => {});
	});
	return {
		tmp,
		cwd,
		elsewhere,
		dir,
		other,
		storage,
		writer,
		db,
		managers,
		async put(file: string, id = X) {
			await writer.writeText(file, text(id, cwd));
			await writer.drain();
			return file;
		},
		close: () => cleanup.disposeAsync(),
	};
}
for (const kind of kinds)
	describe(kind, () => {
		test.skipIf(kind === "redis")(
			"a local canonical prefix reads the id table instead of unrelated sessions",
			async () => {
				const w = await world(kind);
				try {
					const file = await w.put(path.join(w.dir, name(X)));
					const unrelated = await w.put(path.join(w.dir, name(Y)), Y);
					let idReads = 0;
					const reads: string[] = [];
					const originalId = w.storage.findPathsByIdPrefix?.bind(w.storage);
					if (originalId)
						w.storage.findPathsByIdPrefix = async p => {
							idReads++;
							return originalId(p);
						};
					const originalSlices = w.storage.readTextSlices.bind(w.storage);
					const slices = spyOn(w.storage, "readTextSlices").mockImplementation((...args) => {
						reads.push(args[0]);
						return originalSlices(...args);
					});
					const originalStoredSlices = w.storage.readStoredSlices?.bind(w.storage);
					const storedSlices = originalStoredSlices
						? spyOn(w.storage, "readStoredSlices").mockImplementation((...args) => {
								reads.push(args[0]);
								return originalStoredSlices(...args);
							})
						: undefined;
					const originalHeads = w.storage.readTextHeads?.bind(w.storage);
					const heads = originalHeads
						? spyOn(w.storage, "readTextHeads").mockImplementation((...args) => {
								for (const file of args[0]) reads.push(file);
								return originalHeads(...args);
							})
						: undefined;
					const originalStoredHeads = w.storage.readStoredHeads?.bind(w.storage);
					const storedHeads = originalStoredHeads
						? spyOn(w.storage, "readStoredHeads").mockImplementation((...args) => {
								for (const file of args[0]) reads.push(file);
								return originalStoredHeads(...args);
							})
						: undefined;
					const result = await resolveResumableSession(X.slice(0, 8), w.cwd, undefined, w.storage);
					slices.mockRestore();
					storedSlices?.mockRestore();
					heads?.mockRestore();
					storedHeads?.mockRestore();
					console.log(
						"LOCAL_PREFIX",
						kind,
						JSON.stringify({
							opened: result?.session.path === file,
							idReads,
							unrelatedRead: reads.includes(unrelated),
						}),
					);
					expect(result?.session.path).toBe(file);
					expect(idReads).toBeGreaterThan(0);
					expect(reads).not.toContain(unrelated);
				} finally {
					await w.close();
				}
			},
		);
		test("a local prefix resume never opens a stable file whose stored header names another id", async () => {
			const w = await world(kind);
			try {
				await w.put(path.join(w.dir, name(X)), Y);
				let opened: string | undefined;
				let error: unknown;
				try {
					const m = await createSessionManager(
						parseArgs(["--resume", X.slice(0, 8)]),
						w.cwd,
						Settings.isolated({ "marketplace.autoUpdate": "off" }),
					);
					if (m) {
						w.managers.push(m);
						opened = m.getSessionId();
					}
				} catch (e) {
					error = e;
				}
				console.log("LOCAL_REPLACED_CLI", kind, JSON.stringify({ opened, error: String(error) }));
				expect(opened).toBeUndefined();
				expect(String(error)).toContain("not found");
			} finally {
				await w.close();
			}
		});
	});
