import * as fs from "node:fs";
import { RedisClient } from "bun";
import { RedisSessionStorage } from "@oh-my-pi/pi-coding-agent/session/redis-session-storage";
import { SESSION_TITLE_SLOT_BYTES } from "@oh-my-pi/pi-coding-agent/session/session-entries";
import { FileSessionStorage, type SessionStorage } from "@oh-my-pi/pi-coding-agent/session/session-storage";
import { serializeTitleSlot } from "@oh-my-pi/pi-coding-agent/session/session-title-slot";
import { TempDir } from "@oh-my-pi/pi-utils";
import { useAgentDir } from "../helpers/settings-test-state";
import { openLeaseDb, STILL } from "./sql-session-lease-fixture";
export const X = "06a6fb00-6666-7000-8000-000000000006",
	Y = "07b7fc00-7777-7000-8000-000000000007";
export const configs = [
	["file", "file"],
	["sqlite", "sqlite"],
	["postgres", process.env.OMP_TEST_SQL_POSTGRES_URL],
	["postgres C", process.env.OMP_TEST_SQL_POSTGRES_C_URL],
	["mysql", process.env.OMP_TEST_SQL_MYSQL_URL],
	["redis", process.env.OMP_TEST_REDIS_URL],
] as const;
export function header(id: string, cwd: string, pad = "") {
	return JSON.stringify({ type: "session", version: 3, id, cwd, timestamp: "2026-12-06T00:00:00.000Z", pad }) + "\n";
}
export function turn(text: string) {
	return (
		JSON.stringify({
			type: "message",
			id: "u1",
			parentId: null,
			timestamp: "2026-12-06T00:00:01.000Z",
			message: { role: "user", content: text, timestamp: 1 },
		}) + "\n"
	);
}
export function transcript(id: string, cwd: string) {
	return serializeTitleSlot({ title: "ordinary", updatedAt: "t0" }) + header(id, cwd) + turn("original " + id);
}
export function hidden(cwd: string) {
	const title = JSON.stringify({ type: "title", v: 1, title: "t", updatedAt: "t0", pad: "" }) + "\n";
	// The title update overwrites the decoy header. The adopted header keeps the workspace path.
	const decoyCwd = Buffer.byteLength(title + header(Y, cwd)) <= SESSION_TITLE_SLOT_BYTES ? cwd : "/";
	const padding = SESSION_TITLE_SLOT_BYTES - Buffer.byteLength(title + header(Y, decoyCwd));
	return title + header(Y, decoyCwd, "p".repeat(padding)) + header(X, cwd) + turn("physical turn");
}
export async function fixture(scope: AsyncDisposableStack, kind: string, url: string) {
	const tmp = scope.adopt(TempDir.createSync("@sol8-"), t => t.remove());
	useAgentDir(scope, tmp.join("agent"));
	const a = tmp.join("a"),
		b = tmp.join("b");
	fs.mkdirSync(a);
	fs.mkdirSync(b);
	let storage: SessionStorage, raw: (p: string) => Promise<string | undefined>;
	if (kind === "file") {
		storage = new FileSessionStorage();
		raw = async p => {
			try {
				return await fs.promises.readFile(p, "utf8");
			} catch (e) {
				if ((e as NodeJS.ErrnoException).code === "ENOENT") return undefined;
				throw e;
			}
		};
	} else if (kind === "redis") {
		const client = new RedisClient(url),
			prefix = "sol8:" + crypto.randomUUID() + ":";
		scope.defer(async () => {
			try {
				const keys = (await client.send("KEYS", [prefix + "*"])) as string[];
				if (keys.length) await client.send("DEL", keys);
			} finally {
				client.close();
			}
		});
		storage = await RedisSessionStorage.create({ client, prefix });
		raw = async p => (await client.get(prefix + "file:" + p)) ?? undefined;
	} else {
		const db = scope.use(
			await openLeaseDb(kind === "postgres C" ? "postgres" : (kind as "sqlite" | "postgres" | "mysql"), url),
		);
		storage = await db.open({ claims: true, lease: STILL });
		raw = async p => (await db.row(p))?.content;
	}
	return { tmp, storage, a, b, raw };
}
