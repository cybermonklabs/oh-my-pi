import { expect, it } from "bun:test";
import { RedisClient } from "bun";
import { RedisSessionStorage } from "@oh-my-pi/pi-coding-agent/session/redis-session-storage";
import { resolveResumableSession } from "@oh-my-pi/pi-coding-agent/session/session-listing";
import { computeDefaultSessionDir } from "@oh-my-pi/pi-coding-agent/session/session-paths";
import { getSessionsDir, TempDir } from "@oh-my-pi/pi-utils";
import { useAgentDir } from "../helpers/settings-test-state";
import { openLeaseDb } from "./sql-session-lease-fixture";
const X = "01a1f800-1111-7000-8000-0000000000a1";
const Y = "02b2e900-2222-7000-8000-0000000000b2";
const body =
	JSON.stringify({ type: "session", version: 3, id: X, cwd: "/rv", timestamp: "2026-12-05T00:00:00.000Z" }) +
	"\n" +
	JSON.stringify({
		type: "message",
		id: "m1",
		parentId: null,
		timestamp: "2026-12-05T00:00:01.000Z",
		message: { role: "user", content: "hello", timestamp: 1 },
	}) +
	"\n";
const configs = [
	{ kind: "sqlite" as const, url: "sqlite" },
	{ kind: "postgres" as const, url: process.env.OMP_TEST_SQL_POSTGRES_URL },
	{ kind: "mysql" as const, url: process.env.OMP_TEST_SQL_MYSQL_URL },
	{ kind: "redis" as const, url: process.env.OMP_TEST_REDIS_URL },
];
for (const c of configs)
	for (const scope of ["local", "global"] as const)
		for (const mode of ["ordinary", "late", "nested"] as const) {
			it.skipIf(!c.url)(
				`a whole-id lookup reads its ${mode} table candidate: ${c.kind} ${scope}`,
				async () => {
					await using cleanup = new AsyncDisposableStack();
					const temp = cleanup.adopt(TempDir.createSync("session-id-lookup-index-candidates-"), dir => dir.removeSync());
					useAgentDir(cleanup, temp.join("agent"));
					const db = c.kind === "redis" ? undefined : cleanup.use(await openLeaseDb(c.kind, c.url!));
					const client = c.kind === "redis" ? new RedisClient(c.url!) : undefined;
					const prefix = `session-id-lookup-index-candidates:${crypto.randomUUID()}:`;
					if (client) cleanup.defer(() => client.close());
					if (client) await RedisSessionStorage.enablePathIndex({ client, prefix });
					const reader = db
						? await db.open({ claims: false })
						: await RedisSessionStorage.create({ client: client!, prefix });
					const writer = db
						? await db.open({ claims: false })
						: await RedisSessionStorage.create({ client: client!, prefix });
					try {
						const cwd = temp.join("role");
						const dir =
							scope === "local" ? computeDefaultSessionDir(cwd, reader) : getSessionsDir() + "/--other--";
						const file = dir + (mode === "nested" ? "/parent/Sub.jsonl" : `/2026-12-05T00-00-00-001Z_${Y}.jsonl`);
						if (mode !== "late") {
							await writer.writeText(file, body);
							await writer.drain();
						}
						const refresh = reader.refresh.bind(reader);
						let wrote = false;
						reader.refresh = async () => {
							await refresh();
							if (mode === "late" && !wrote) {
								wrote = true;
								if (c.kind === "redis") expect(reader.existsSync(file)).toBe(false);
								await writer.writeText(file, body);
								await writer.drain();
							}
						};
						// On Redis the lookup reads the directory and the id table in one operation, which calls no
						// `reader.refresh`. So setup reads the earlier view and commits the late file before the lookup.
						if (c.kind === "redis" && mode === "late") await reader.refresh();
						const find = reader.findPathsById?.bind(reader);
						let selected: string[] | undefined;
						if (find)
							reader.findPathsById = async id => {
								const result = await find(id);
								selected = result?.map(r => r.path);
								return result;
							};
						const found = await resolveResumableSession(X, cwd, undefined, reader, { exactId: true });
						const candidates = (await find?.(X))?.map(r => r.path);
						console.log(
							"TABLE_CANDIDATE",
							JSON.stringify({
								kind: c.kind,
								scope,
								mode,
								selected,
								candidates,
								found: found?.session.path,
								stored: await writer.readText(file),
							}),
						);
						if (reader.findPathsById !== undefined) expect(candidates).toEqual([file]);
						expect(found?.session.path).toBe(file);
						expect(found?.session.id).toBe(X);
					} finally {
						if (client) {
							const keys = (await client.send("KEYS", [prefix + "*"])) as string[];
							if (keys.length) await client.send("DEL", keys);
						}
					}
				},
				30_000,
			);
		}
