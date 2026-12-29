/**
 * A path the store holds as a key opens as that key, a relative one included (`session-stored-header-open.test.ts`).
 * Any other path resolves against cwd, so a relative path opens the session the store keeps under the absolute key it
 * names: `SessionManager.open`, with and without `throwIfMissing`, `setSessionFile` and a claiming `setSessionFile`
 * (what `AgentSession.switchSession` and RPC `switch_session` call) adopt that session and its absolute key, append
 * there, and make no row under the relative key. SQLite always; PostgreSQL (with an en_US.UTF-8 and a C database),
 * MySQL and Redis when `OMP_TEST_SQL_POSTGRES_URL`, `OMP_TEST_SQL_POSTGRES_C_URL`, `OMP_TEST_SQL_MYSQL_URL` and
 * `OMP_TEST_REDIS_URL` name throwaway ones.
 */
import { expect, it } from "bun:test";
import * as path from "node:path";
import { RedisSessionStorage } from "@oh-my-pi/pi-coding-agent/session/redis-session-storage";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import type { SessionStorage } from "@oh-my-pi/pi-coding-agent/session/session-storage";
import { TempDir } from "@oh-my-pi/pi-utils";
import { RedisClient } from "bun";
import { useAgentDir } from "../helpers/settings-test-state";
import { openLeaseDb, STILL } from "./sql-session-lease-fixture";

const X = "06a6fb00-6666-7000-8000-000000000006";
const Y = "07b7fc00-7777-7000-8000-000000000007";

const STORES = [
	["sqlite", "sqlite"],
	["postgres", process.env.OMP_TEST_SQL_POSTGRES_URL],
	["postgres C", process.env.OMP_TEST_SQL_POSTGRES_C_URL],
	["mysql", process.env.OMP_TEST_SQL_MYSQL_URL],
	["redis", process.env.OMP_TEST_REDIS_URL],
] as const;

/** Each way a caller hands the manager a path; the claiming switch needs a store that claims sessions. */
const WAYS = ["open", "open with throwIfMissing", "setSessionFile", "setSessionFile with a claim"] as const;

/** What the manager reports once it opened the path and appended a turn: its session, its key and the user turns. */
interface Opened {
	id: string;
	file: string | undefined;
	prompts: unknown[];
}

function transcript(id: string, text: string): string {
	const header = { type: "session", version: 3, id, cwd: process.cwd(), timestamp: "2026-12-06T00:00:00.000Z" };
	const turn = {
		type: "message",
		id: "u1",
		parentId: null,
		timestamp: "2026-12-06T00:00:01.000Z",
		message: { role: "user", content: text, timestamp: 1 },
	};
	return `${JSON.stringify(header)}\n${JSON.stringify(turn)}\n`;
}

/** A store of `kind`, the stored bytes of a key as its backend holds them, and a session directory of its own. */
async function openStore(
	scope: AsyncDisposableStack,
	kind: (typeof STORES)[number][0],
	url: string,
	claims: boolean,
): Promise<{ storage: SessionStorage; stored(file: string): Promise<string | undefined>; dir: string }> {
	const tmp = scope.adopt(TempDir.createSync("@omp-relative-path-open-"), dir => dir.remove());
	useAgentDir(scope, tmp.join("agent"));
	if (kind === "redis") {
		const client = new RedisClient(url);
		const prefix = `omp-test:relative-path-open:${crypto.randomUUID()}:`;
		scope.defer(async () => {
			try {
				const keys = (await client.send("KEYS", [`${prefix}*`])) as string[];
				if (keys.length > 0) await client.send("DEL", keys);
			} finally {
				client.close();
			}
		});
		const storage = await RedisSessionStorage.create({ client, prefix });
		return {
			storage,
			stored: async file => (await client.get(`${prefix}file:${file}`)) ?? undefined,
			dir: tmp.join("sessions"),
		};
	}
	const db = scope.use(await openLeaseDb(kind === "postgres C" ? "postgres" : kind, url));
	const storage = await db.open(claims ? { claims: true, lease: STILL } : { claims: false });
	return { storage, stored: async file => (await db.row(file))?.content, dir: tmp.join("sessions") };
}

for (const [kind, url] of STORES) {
	// Redis claims nothing: a switch with a claim takes the path one without takes.
	for (const claims of kind === "redis" ? [false] : [false, true]) {
		for (const way of claims ? WAYS : WAYS.filter(way => way !== "setSessionFile with a claim")) {
			// If this regresses, `switch_session`, `/resume` or `--resume` with a relative path to a session the store
			// keeps under its absolute key starts a new empty session instead, and its next turn makes a row under the
			// relative key while the session it named never gets it.
			it.skipIf(!url)(
				`opens the session kept under the absolute key a relative path names: ${way}, claims ${claims}, on ${kind}`,
				async () => {
					await using scope = new AsyncDisposableStack();
					const { storage, stored, dir } = await openStore(scope, kind, url ?? "", claims);
					const xFile = path.join(dir, `2026-12-06T00-00-00-000Z_${X}.jsonl`);
					const yFile = path.join(dir, `2026-12-06T00-00-01-000Z_${Y}.jsonl`);
					const relative = path.relative(process.cwd(), xFile);
					expect(path.isAbsolute(relative)).toBe(false);
					await storage.writeText(xFile, transcript(X, "x turn"));
					await storage.writeText(yFile, transcript(Y, "y turn"));
					await storage.drain();

					let manager: SessionManager | undefined;
					let opened: Opened;
					try {
						if (way === "open" || way === "open with throwIfMissing") {
							manager = await SessionManager.open(relative, dir, storage, {
								suppressBreadcrumb: true,
								throwIfMissing: way === "open with throwIfMissing",
							});
						} else {
							manager = await SessionManager.open(yFile, dir, storage, { suppressBreadcrumb: true });
							await manager.setSessionFile(
								relative,
								way === "setSessionFile" ? undefined : { claim: { waitMs: 0 } },
							);
						}
						manager.appendMessage({ role: "user", content: "appended", timestamp: 2 });
						await manager.flush();
						opened = {
							id: manager.getSessionId(),
							file: manager.getSessionFile(),
							prompts: manager
								.getEntries()
								.flatMap(entry =>
									entry.type === "message" && entry.message.role === "user" ? [entry.message.content] : [],
								),
						};
					} finally {
						await manager?.close();
					}
					await storage.drain();
					expect({
						...opened,
						appended: (await stored(xFile))?.includes('"content":"appended"'),
						relativeRow: await stored(relative),
					}).toEqual({
						id: X,
						file: xFile,
						prompts: ["x turn", "appended"],
						appended: true,
						relativeRow: undefined,
					});
				},
				60_000,
			);
		}
	}
}
