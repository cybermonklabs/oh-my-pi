/**
 * Round trips of PostgreSQL batches of appends of more than one part (more
 * than 1 MiB) on a connection that has appended before, through `test/helpers/postgres-counting-proxy.ts`. Runs when
 * OMP_TEST_SQL_POSTGRES_URL names a throwaway PostgreSQL database.
 */
import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import * as path from "node:path";
import { SqlSessionStorage } from "@oh-my-pi/pi-coding-agent/session/sql-session-storage";
import { getAgentDir, setAgentDir, TempDir } from "@oh-my-pi/pi-utils";
import { startCountingProxy } from "../helpers/postgres-counting-proxy";
import { openTestStoreClient } from "../helpers/sql-session-storage";
import { openLeaseDb, STILL, transcript } from "./sql-session-lease-fixture";

const URL_ENV = process.env.OMP_TEST_SQL_POSTGRES_URL;
const ID = "01a1f600-0000-7000-8000-0000000000bb";

describe.skipIf(!URL_ENV)("PostgreSQL appends: byte length after batches of several parts", () => {
	const url = URL_ENV ?? "";
	const originalAgentDir = getAgentDir();
	let agentDir: TempDir | undefined;
	beforeEach(() => {
		agentDir = TempDir.createSync("@omp-rv-m4-rt-");
		setAgentDir(agentDir.path());
	});
	afterEach(() => {
		setAgentDir(originalAgentDir);
		agentDir?.removeSync();
	});

	it("counts the round trips of the first and second batch of 2 parts after single appends", async () => {
		await using db = await openLeaseDb("postgres", url);
		const target = new URL(url);
		const proxy = await startCountingProxy({ upstreamHost: target.hostname, upstreamPort: Number(target.port) });
		const proxied = new URL(url);
		proxied.hostname = target.hostname === "localhost" ? target.hostname : proxy.host;
		proxied.port = String(proxy.port);
		const client = openTestStoreClient(proxied.href, { max: 1, idleTimeout: 0 });
		const storage = await SqlSessionStorage.create({
			client,
			table: db.table,
			leaseTable: db.leaseTable,
			claims: true,
			lease: STILL,
		});
		const file = path.join(db.dir.path(), "sessions", "-rt-", `2026-12-05T00-00-00-000Z_${ID}.jsonl`);
		const release = await storage.acquireSessionClaim?.(ID, file);
		try {
			// A store loads no row when it opens: load the path's (none yet), before any measurement resets the proxy.
			await storage.load({ paths: [file] });
			const writer = storage.openWriter(file);
			const header = transcript(ID, "rt");
			await writer.append(header);
			const small = (n: number): string => `${JSON.stringify({ type: "custom", customType: "s", id: `s${n}` })}\n`;
			for (let n = 0; n < 3; n++) await writer.append(small(n));
			const big = (n: number): string =>
				`{"type":"custom","customType":"big","id":"b${n}","data":"${"x".repeat(600_000)}"}\n`;
			const measure = async (lines: string[]) => {
				if (!writer.appendSync) throw new Error("no appendSync");
				proxy.reset();
				for (const text of lines) writer.appendSync(text);
				await writer.flush();
				const counts = proxy.counts();
				return {
					roundTrips: counts.total.readyForQuery,
					parses: counts.total.clientMessages.P ?? 0,
					newConnections: counts.total.newConnections,
				};
			};
			const single = await (async () => {
				proxy.reset();
				await writer.append(small(9));
				const counts = proxy.counts();
				return { roundTrips: counts.total.readyForQuery, parses: counts.total.clientMessages.P ?? 0 };
			})();
			const first = await measure([big(1), big(2)]);
			const second = await measure([big(3), big(4)]);
			console.log(`warm single append: ${JSON.stringify(single)}`);
			console.log(`first 2-part batch: ${JSON.stringify(first)}`);
			console.log(`second 2-part batch: ${JSON.stringify(second)}`);
			await writer.close();
			const [row] = await db.sql(`SELECT byte_len FROM ${db.table} WHERE path = @1`, [file]);
			expect(Number(row?.byte_len)).toBe(
				Buffer.byteLength(header) +
					[0, 1, 2, 9].reduce((sum, n) => sum + Buffer.byteLength(small(n)), 0) +
					[1, 2, 3, 4].reduce((sum, n) => sum + Buffer.byteLength(big(n)), 0),
			);
		} finally {
			release?.();
			await storage.drain().catch(() => undefined);
			await client.end();
			await proxy.close();
		}
	}, 60_000);
});
