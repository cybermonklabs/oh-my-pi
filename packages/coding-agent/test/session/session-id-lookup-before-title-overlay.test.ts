import { expect, it } from "bun:test";
import { RedisClient } from "bun";
import { RedisSessionStorage } from "@oh-my-pi/pi-coding-agent/session/redis-session-storage";
import {
	resolveResumableSession,
	findSessionContinuation,
	findRecentSessionContinuation,
} from "@oh-my-pi/pi-coding-agent/session/session-listing";
import { computeDefaultSessionDir } from "@oh-my-pi/pi-coding-agent/session/session-paths";
import {
	FileSessionStorage,
	storedSessionId,
	type SessionStorage,
} from "@oh-my-pi/pi-coding-agent/session/session-storage";
import { TempDir } from "@oh-my-pi/pi-utils";
import { useAgentDir } from "../helpers/settings-test-state";
import { openLeaseDb } from "./sql-session-lease-fixture";
const X = "06a6fb00-6666-7000-8000-000000000006",
	Y = "07b7fc00-7777-7000-8000-000000000007";
const header = (id: string, extra = {}) =>
	JSON.stringify({ type: "session", version: 3, id, cwd: "/rv", timestamp: "2026-12-06T00:00:00.000Z", ...extra }) +
	"\n";
const msg = (n: number) =>
	JSON.stringify({
		type: "message",
		id: "u" + n,
		parentId: n === 1 ? null : "u" + (n - 1),
		timestamp: `2026-12-06T00:00:0${n}.000Z`,
		message: { role: "user", content: "turn" + n, timestamp: n },
	}) + "\n";
const configs = [
	["file", "file"],
	["sqlite", "sqlite"],
	["postgres", process.env.OMP_TEST_SQL_POSTGRES_URL],
	["postgres C", process.env.OMP_TEST_SQL_POSTGRES_C_URL],
	["mysql", process.env.OMP_TEST_SQL_MYSQL_URL],
	["redis", process.env.OMP_TEST_REDIS_URL],
] as const;
for (const [kind, url] of configs)
	for (const shape of ["long", "short", "oversize", "deep"] as const)
		it.skipIf(!url)(
			`PHYSICAL ${kind} ${shape}: lookup uses the physical header before display title overlay`,
			async () => {
				await using scope = new AsyncDisposableStack();
				const tmp = scope.adopt(TempDir.createSync("session-id-lookup-physical-header-"), t => t.remove());
				useAgentDir(scope, tmp.join("agent"));
				let s: SessionStorage, truth: (p: string) => Promise<string | undefined>;
				if (kind === "file") {
					s = new FileSessionStorage();
					truth = p => Bun.file(p).text();
				} else if (kind === "redis") {
					const c = new RedisClient(url!);
					const prefix = "lookup-physical-header:" + crypto.randomUUID() + ":";
					scope.defer(async () => {
						const keys = (await c.send("KEYS", [prefix + "*"])) as string[];
						if (keys.length) await c.send("DEL", keys);
						c.close();
					});
					s = await RedisSessionStorage.create({ client: c, prefix });
					truth = async p => (await c.get(prefix + "file:" + p)) ?? undefined;
				} else {
					const db = await openLeaseDb(kind === "postgres C" ? "postgres" : kind, url!);
					scope.use(db);
					s = await db.open({ claims: false });
					truth = async p => (await db.row(p))?.content;
				}
				const cwd = tmp.join("role"),
					dir = computeDefaultSessionDir(cwd, s);
				s.ensureDirSync?.(dir);
				const slotBase = {
					type: "title",
					v: 1,
					title: "shown",
					updatedAt: "2026-12-06T00:00:01.000Z",
					pad: "x".repeat(shape === "long" ? 700 : shape === "oversize" ? 65500 : 0),
				};
				const title =
					shape === "deep"
						? JSON.stringify(slotBase).slice(0, -1) + ',"extra":' + "[".repeat(1001) + "]".repeat(1001) + "}\n"
						: JSON.stringify(slotBase) + "\n";
				const file = `${dir}/2026-12-06T00-00-00-000Z_${X}.jsonl`;
				const text = title + header(X) + msg(1) + msg(2);
				await s.writeText(file, text);
				await s.drain();
				const physical = await truth(file);
				const expected = storedSessionId(physical!);
				const rows = (await s.findPathsById?.(X))?.map(r => r.path);
				const [display] = await s.readTextSlices(file, 65536, 0, true);
				const found = await resolveResumableSession(X, cwd, undefined, s, { exactId: true });
				console.log(
					"PHYSICAL",
					JSON.stringify({
						kind,
						shape,
						physicalId: expected,
						displayId: storedSessionId(display),
						row: rows?.includes(file),
						found: found?.session.id,
						physicalBytes: Buffer.byteLength(physical!),
						inputBytes: Buffer.byteLength(text),
						unchanged: physical === text,
					}),
				);
				expect(physical).toBe(text);
				expect(found?.session.id).toBe(expected === X ? X : undefined);
			},
			60000,
		);
