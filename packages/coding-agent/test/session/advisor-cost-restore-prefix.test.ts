/**
 * The advisor cost restore on a key-indexed store reads only the advisor transcripts of the session's own
 * subdirectory: `__advisor.jsonl` and `__advisor.<slug>.jsonl`, by one read of the key prefix
 * `<subdirectory>/__advisor`, never the subagent transcripts beside them. It restores the same costs a listing of the
 * whole subdirectory restores, those of an advisor no longer configured included. The store is first loaded at a
 * launch directory elsewhere, as the CLI loads it, and the reads count from there. SQLite always; PostgreSQL (with and
 * without its index on `path COLLATE "C"`), MySQL and Redis where `OMP_TEST_SQL_POSTGRES_URL`, `OMP_TEST_SQL_MYSQL_URL`
 * and `OMP_TEST_REDIS_URL` name a server.
 */
import { expect, it } from "bun:test";
import { loadAdvisorTranscriptCosts } from "@oh-my-pi/pi-coding-agent/advisor/transcript-recorder";
import { RedisSessionStorage } from "@oh-my-pi/pi-coding-agent/session/redis-session-storage";
import type { SessionStorage } from "@oh-my-pi/pi-coding-agent/session/session-storage";
import type {
	SqlSessionStorageClient,
	SqlSessionStorageTransaction,
} from "@oh-my-pi/pi-coding-agent/session/sql-session-storage";
import { RedisClient } from "bun";
import { openLeaseDb, reserveWrapped } from "./sql-session-lease-fixture";

const X = "01a1f800-bbbb-7000-8000-0000000000a1";
const ROOT = "/sessions/--advisor-project--";
const SESSION = `${ROOT}/2026-12-05T00-00-00-001Z_${X}.jsonl`;
const STEM = SESSION.slice(0, -".jsonl".length);
const ADVISOR = `${STEM}/__advisor.jsonl`;
const GONE = `${STEM}/__advisor.gone.jsonl`;
const SUBAGENTS = [`${STEM}/Planner.jsonl`, `${STEM}/Reviewer.jsonl`];

function transcript(id: string, costs: number[]): string {
	const timestamp = "2026-12-05T00:00:00.000Z";
	const lines: unknown[] = [{ type: "session", version: 3, id, cwd: "/advisor-project", timestamp }];
	costs.forEach((total, index) => {
		lines.push({
			type: "message",
			id: `m${index}`,
			parentId: index === 0 ? null : `m${index - 1}`,
			timestamp,
			message: {
				role: "assistant",
				provider: "anthropic",
				content: [{ type: "text", text: "ok" }],
				usage: { input: 1, output: 1, cacheRead: 0, cacheWrite: 0, totalTokens: 2, cost: { total } },
			},
		});
	});
	return `${lines.map(line => JSON.stringify(line)).join("\n")}\n`;
}

/** `client`, with each statement whose values or returned rows name a subagent transcript pushed to `hits`. */
function recording(client: SqlSessionStorageClient, hits: string[]): SqlSessionStorageClient {
	const names = (query: string, values: unknown, rows: unknown): void => {
		const text = `${JSON.stringify(values ?? null)} ${JSON.stringify(rows ?? null)}`;
		for (const file of SUBAGENTS) if (text.includes(file)) hits.push(`${file}: ${query.slice(0, 80)}`);
	};
	const record = (executor: SqlSessionStorageTransaction): SqlSessionStorageTransaction => ({
		async unsafe(query, values) {
			const rows = await executor.unsafe(query, values);
			names(query, values, rows);
			return rows;
		},
	});
	return {
		options: client.options,
		async unsafe(query, values) {
			const rows = await client.unsafe(query, values);
			names(query, values, rows);
			return rows;
		},
		transaction: callback => client.transaction(transaction => callback(record(transaction))),
		end: () => client.end?.() ?? Promise.resolve(),
		...reserveWrapped(client, record),
	};
}

const backends = [
	{ kind: "sqlite", url: "sqlite" },
	{ kind: "postgres", url: process.env.OMP_TEST_SQL_POSTGRES_URL },
	{ kind: "postgres-no-c", url: process.env.OMP_TEST_SQL_POSTGRES_URL },
	{ kind: "mysql", url: process.env.OMP_TEST_SQL_MYSQL_URL },
	{ kind: "redis", url: process.env.OMP_TEST_REDIS_URL },
] as const;

for (const backend of backends) {
	it.skipIf(!backend.url)(
		`restores advisor costs from the advisor transcripts alone (${backend.kind})`,
		async () => {
			const adapter = backend.kind === "postgres-no-c" ? "postgres" : backend.kind;
			const db = adapter === "redis" ? undefined : await openLeaseDb(adapter, backend.url ?? "");
			const client = adapter === "redis" ? new RedisClient(backend.url ?? "") : undefined;
			const prefix = `omp-advisor-prefix:${crypto.randomUUID()}:`;
			const hits: string[] = [];
			let recordHits = false;
			const open = async (wrap: boolean): Promise<SessionStorage> =>
				db
					? await db.open({
							claims: false,
							load: false,
							wrap: wrap ? sql => recording(sql, recordHits ? hits : []) : undefined,
						})
					: await RedisSessionStorage.create({ client: client!, prefix });
			try {
				const writer = await open(false);
				if (backend.kind === "postgres-no-c") await db!.sql(`DROP INDEX IF EXISTS ${db!.table}_cpath`);
				await writer.writeText(SESSION, transcript(X, []));
				await writer.writeText(ADVISOR, transcript("advisor", [0.25, 0.5]));
				await writer.writeText(GONE, transcript("gone", [1.5]));
				for (const file of SUBAGENTS) await writer.writeText(file, transcript(file, [9]));
				await writer.drain();

				// Through a listing of the whole subdirectory, as before.
				const base = await open(false);
				await base.load?.({ dirs: ["/sessions/--launch-project--"] });
				// Hide the prefix listing on this one store: the restore then lists the whole subdirectory.
				Object.defineProperty(base, "listPrefixSync", { value: undefined });
				const listed = await loadAdvisorTranscriptCosts(SESSION, { storage: base });

				const storage = await open(true);
				await storage.load?.({ dirs: ["/sessions/--launch-project--"] });
				recordHits = true;
				const reads: string[] = [];
				const store = storage as unknown as Record<string, unknown>;
				for (const method of ["readTextSlices", "readText", "readTextFrom", "readChunks"]) {
					const original = store[method];
					if (typeof original !== "function") continue;
					store[method] = function (this: unknown, ...args: unknown[]) {
						reads.push(String(args[0]));
						return (original as (...callArgs: unknown[]) => unknown).apply(this, args);
					};
				}
				const restored = await loadAdvisorTranscriptCosts(SESSION, { storage });
				const subagentLoaded = SUBAGENTS.filter(file => storage.isLoaded?.(file));
				console.log(
					"ADVISOR_PREFIX",
					backend.kind,
					JSON.stringify({
						restored: Object.fromEntries(restored),
						listed: Object.fromEntries(listed),
						hits,
						subagentLoaded,
						reads: [...new Set(reads)],
					}),
				);
				expect(Object.fromEntries(restored)).toEqual({ "": 0.75, gone: 1.5 });
				expect(Object.fromEntries(restored)).toEqual(Object.fromEntries(listed));
				expect(hits).toEqual([]);
				expect(reads.filter(file => SUBAGENTS.includes(file))).toEqual([]);
				// Without its index PostgreSQL loads every row at the launch's first directory load, as documented.
				if (backend.kind !== "postgres-no-c") expect(subagentLoaded).toEqual([]);
			} finally {
				if (db) await db[Symbol.asyncDispose]();
				if (client) {
					const keys = (await client.send("KEYS", [`${prefix}*`])) as string[];
					if (keys.length > 0) await client.send("DEL", keys);
					client.close();
				}
			}
		},
		30_000,
	);
}
