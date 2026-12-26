import { expect, it } from "bun:test";
import { RedisClient } from "bun";
import { RedisSessionStorage } from "@oh-my-pi/pi-coding-agent/session/redis-session-storage";
import { resolveResumableSession } from "@oh-my-pi/pi-coding-agent/session/session-listing";
import { computeDefaultSessionDir } from "@oh-my-pi/pi-coding-agent/session/session-paths";
import { storedSessionId, type SessionStorage } from "@oh-my-pi/pi-coding-agent/session/session-storage";
import { TempDir } from "@oh-my-pi/pi-utils";
import { useAgentDir } from "../helpers/settings-test-state";
import { openLeaseDb } from "./sql-session-lease-fixture";
const X = "06a6fb00-6666-7000-8000-000000000006",
	Y = "07b7fc00-7777-7000-8000-000000000007";
for (const [kind, url] of [
	["sqlite", "sqlite"],
	["postgres", process.env.OMP_TEST_SQL_POSTGRES_URL],
	["postgres C", process.env.OMP_TEST_SQL_POSTGRES_C_URL],
	["mysql", process.env.OMP_TEST_SQL_MYSQL_URL],
	["redis", process.env.OMP_TEST_REDIS_URL],
] as const)
	it.skipIf(!url)(
		`HIDDEN ${kind}: display title cannot hide physical header Y and expose later X`,
		async () => {
			await using scope = new AsyncDisposableStack();
			const tmp = scope.adopt(TempDir.createSync("session-id-lookup-hidden-header-"), t => t.remove());
			useAgentDir(scope, tmp.join("agent"));
			let s: SessionStorage, raw: (p: string) => Promise<string | undefined>;
			if (kind === "redis") {
				const c = new RedisClient(url!);
				const prefix = "lookup-hidden-header:" + crypto.randomUUID() + ":";
				scope.defer(async () => {
					const keys = (await c.send("KEYS", [prefix + "*"])) as string[];
					if (keys.length) await c.send("DEL", keys);
					c.close();
				});
				s = await RedisSessionStorage.create({ client: c, prefix });
				raw = async p => (await c.get(prefix + "file:" + p)) ?? undefined;
			} else {
				const db = await openLeaseDb(kind === "postgres C" ? "postgres" : kind, url!);
				scope.use(db);
				s = await db.open({ claims: false });
				raw = async p => (await db.row(p))?.content;
			}
			const title = JSON.stringify({ type: "title", v: 1, title: "t", updatedAt: "now", pad: "" }) + "\n";
			const first = JSON.stringify({ type: "session", version: 3, id: Y, pad: "" }) + "\n";
			const padded =
				JSON.stringify({
					type: "session",
					version: 3,
					id: Y,
					pad: "p".repeat(256 - Buffer.byteLength(title + first)),
				}) + "\n";
			expect(Buffer.byteLength(title + padded)).toBe(256);
			const later =
				JSON.stringify({ type: "session", version: 3, id: X, cwd: "/rv", timestamp: "2026-12-06T00:00:00.000Z" }) +
				"\n";
			const text =
				title +
				padded +
				later +
				JSON.stringify({
					type: "message",
					id: "m1",
					parentId: null,
					timestamp: "2026-12-06T00:00:01.000Z",
					message: { role: "user", content: "hi", timestamp: 1 },
				}) +
				"\n";
			const cwd = tmp.join("role"),
				file = computeDefaultSessionDir(cwd, s) + `/2026-12-06T00-00-00-000Z_${X}.jsonl`;
			await s.writeText(file, text);
			await s.drain();
			const physical = await raw(file),
				found = await resolveResumableSession(X, cwd, undefined, s, { exactId: true });
			console.log(
				"HIDDEN",
				JSON.stringify({
					kind,
					physicalId: storedSessionId(physical!),
					found: found?.session.id,
					rowsX: (await s.findPathsById?.(X))?.length,
					rowsY: (await s.findPathsById?.(Y))?.length,
					unchanged: physical === text,
				}),
			);
			expect(physical).toBe(text);
			expect(storedSessionId(physical!)).toBe(Y);
			expect(found).toBeUndefined();
		},
		60000,
	);
