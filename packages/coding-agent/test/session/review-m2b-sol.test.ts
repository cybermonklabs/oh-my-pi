import { afterEach, beforeEach, describe, expect, test, spyOn } from "bun:test";
import * as fs from "node:fs";
import * as path from "node:path";
import { RedisClient } from "bun";
import { getSessionsDir, TempDir } from "@oh-my-pi/pi-utils";
import { useAgentDir } from "../helpers/settings-test-state";
import { parseArgs } from "@oh-my-pi/pi-coding-agent/cli/args";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { createSessionManager } from "@oh-my-pi/pi-coding-agent/main";
import { resolveResumableSession } from "@oh-my-pi/pi-coding-agent/session/session-listing";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import { RedisSessionStorage } from "@oh-my-pi/pi-coding-agent/session/redis-session-storage";
import {
	defaultSessionStorage,
	setDefaultSessionStorage,
	type SessionStorage,
} from "@oh-my-pi/pi-coding-agent/session/session-storage";
import { openLeaseDb } from "./sql-session-lease-fixture";

const X = "01a1f800-1111-7000-8000-0000000000a1";
const Y = "02b2e900-2222-7000-8000-0000000000b2";
const named = (id: string) => `2026-12-05T00-00-00-001Z_${id}.jsonl`;
function body(id: string, cwd: string, turns = true): string {
	const timestamp = "2026-12-05T00:00:00.000Z";
	return (
		[
			{ type: "session", version: 3, id, cwd, timestamp },
			...(turns
				? [
						{
							type: "message",
							id: "u1",
							parentId: null,
							timestamp,
							message: { role: "user", content: "hello", timestamp: 1 },
						},
					]
				: []),
		]
			.map(x => JSON.stringify(x))
			.join("\n") + "\n"
	);
}
const backends = [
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
	const tmp = cleanup.adopt(TempDir.createSync("@review-m2b-sol-"), dir => dir.removeSync());
	const oldStore = defaultSessionStorage();
	cleanup.defer(() => setDefaultSessionStorage(oldStore));
	useAgentDir(cleanup, tmp.join("agent"));
	const cwd = tmp.join("role");
	const otherCwd = tmp.join("other");
	fs.mkdirSync(cwd, { recursive: true });
	fs.mkdirSync(otherCwd, { recursive: true });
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
	const prefix = `review-m2b-sol:${crypto.randomUUID()}:`;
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
	const other = SessionManager.getDefaultSessionDir(otherCwd, undefined, storage);
	const managers: SessionManager[] = [];
	cleanup.defer(async () => {
		for (const manager of managers) await manager.close().catch(() => {});
	});
	return {
		tmp,
		cwd,
		otherCwd,
		dir,
		other,
		storage,
		writer,
		db,
		managers,
		async put(file: string, text: string) {
			await writer.writeText(file, text);
			await writer.drain();
			return file;
		},
		async dropId(file: string) {
			if (!("findPathsById" in storage)) return;
			if (db) await db.sql(`DELETE FROM ${db.table}_ids WHERE path = @1`, [file]);
			else {
				await redis!.send("HDEL", [`${prefix}ids`, file]);
				await redis!.send("ZREM", [`${prefix}id:${X}`, file]);
			}
		},
		close: () => cleanup.disposeAsync(),
	};
}
for (const kind of backends)
	describe(kind, () => {
		test("local generated file without an id row still outranks current.jsonl", async () => {
			const w = await world(kind);
			try {
				await w.put(path.join(w.dir, "current.jsonl"), body(X, w.cwd));
				const expected = await w.put(path.join(w.dir, named(X)), body(X, w.cwd));
				await w.dropId(expected);
				const result = await resolveResumableSession(X, w.cwd, undefined, w.storage, { exactId: true });
				console.log("LOCAL_ORDER", kind, result?.session.path === expected ? "generated" : "current");
				expect(result?.session.path).toBe(expected);
			} finally {
				await w.close();
			}
		});
		test("id-prefix resume does not load unrelated projects or read unrelated sessions", async () => {
			const w = await world(kind);
			try {
				await w.put(path.join(w.other, named(X)), body(X, w.otherCwd));
				const unrelated = await w.put(path.join(w.other, named(Y)), body(Y, w.otherCwd));
				const refresh = spyOn(w.storage, "refresh");
				// Changed from `otherRead === false`: R4 says "A continuation search
				// reads the heads of the later files of the directory", and the unrelated file is a later file of X's
				// directory by its name's time, which the base reads too. So it may be read only by that search's head
				// read (a slice from offset 0 within the listing's head window, no tail), never in full and never by
				// another path.
				const HEAD_WINDOW_BYTES = 4096; // SESSION_LIST_PREFIX_BYTES in session-listing.ts
				const unrelatedReads: Array<{ method: string; via: string; args: unknown[]; continuation: boolean }> = [];
				const store = w.storage as unknown as Record<string, unknown>;
				const restores: Array<() => void> = [];
				for (const method of ["readTextSlices", "readText", "readChunks", "readTextHeads"]) {
					const original = store[method];
					if (typeof original !== "function") continue;
					store[method] = function (this: unknown, ...args: unknown[]) {
						const batched = method === "readTextHeads" && Array.isArray(args[0]) && args[0].includes(unrelated);
						if (args[0] === unrelated || batched) {
							const continuation = (new Error().stack ?? "").includes("continuationsAfter");
							// A requested batched head is the same per-path prefix read, with no tail.
							unrelatedReads.push({
								method: batched ? "readTextSlices" : method,
								via: method,
								args: batched ? [args[1], 0] : args.slice(1),
								continuation,
							});
						}
						return (original as (...callArgs: unknown[]) => unknown).apply(this, args);
					};
					restores.push(() => {
						store[method] = original;
					});
				}
				const result = await createSessionManager(
					parseArgs(["--resume", X.slice(0, 8)]),
					w.cwd,
					Settings.isolated({ "marketplace.autoUpdate": "off" }),
				);
				if (result) w.managers.push(result);
				const whole = refresh.mock.calls.filter(args => args[0] === undefined).length;
				console.log("PREFIX", kind, JSON.stringify({ id: result?.getSessionId(), whole, unrelatedReads }));
				refresh.mockRestore();
				for (const restore of restores) restore();
				expect(result?.getSessionId()).toBe(X);
				expect(whole).toBe(0);
				const headRead = (read: (typeof unrelatedReads)[number]) =>
					read.method === "readTextSlices" &&
					read.continuation &&
					typeof read.args[0] === "number" &&
					read.args[0] <= HEAD_WINDOW_BYTES &&
					read.args[1] === 0;
				expect(unrelatedReads.filter(read => !headRead(read))).toEqual([]);
				expect(unrelatedReads.length).toBeGreaterThan(0);
			} finally {
				await w.close();
			}
		});
		test("a branch after cross-project resume can write its new sibling", async () => {
			const w = await world(kind);
			try {
				const file = await w.put(path.join(w.other, named(X)), body(X, w.otherCwd));
				await w.storage.refresh?.({ dirs: [w.dir] });
				const manager = await SessionManager.open(file, undefined, w.storage, { suppressBreadcrumb: true });
				w.managers.push(manager);
				const branch = manager.createBranchedSession("u1", { copyArtifacts: false });
				await manager.flush();
				console.log("BRANCH", kind, branch);
				expect(branch).toBeDefined();
				await w.writer.refresh?.({ paths: [branch!] });
				expect(await w.writer.exists(branch!)).toBe(true);
			} finally {
				await w.close();
			}
		});
		test("a cross-project metadata-only resume can consume its draft", async () => {
			const w = await world(kind);
			try {
				const file = await w.put(path.join(w.other, named(X)), body(X, w.otherCwd, false));
				await w.put(path.join(file.slice(0, -6), "draft.txt"), "unfinished prompt");
				await w.storage.refresh?.({ dirs: [w.dir] });
				const manager = await SessionManager.open(file, undefined, w.storage, { suppressBreadcrumb: true });
				w.managers.push(manager);
				expect(await manager.consumeDraft()).toBe("unfinished prompt");
				console.log("DRAFT", kind, "consumed");
			} finally {
				await w.close();
			}
		});
		for (const scope of ["local", "other"])
			test(`whole id finds a ${scope} file whose indexed header id differs from its generated name`, async () => {
				const w = await world(kind);
				try {
					const expected = await w.put(
						path.join(scope === "local" ? w.dir : w.other, named(Y)),
						body(X, scope === "local" ? w.cwd : w.otherCwd),
					);
					const result = await resolveResumableSession(X, w.cwd, undefined, w.storage, { exactId: true });
					console.log("HEADER_ID", kind, scope, result?.session.path === expected ? "found" : "missing");
					expect(result?.session.path).toBe(expected);
				} finally {
					await w.close();
				}
			});
	});
