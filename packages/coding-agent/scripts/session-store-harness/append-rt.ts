/**
 * Count the round trips of the store's append, from the call to its return,
 * with the counting proxy in this process (`counts()` / `reset()` around the
 * call). Run by the harness CLI's `append-rt` command in a clean environment;
 * it imports the measured tree's own `SqlSessionStorage`.
 *
 * The store is opened as the CLI opens it (a pool of 2 connections, a 5 s
 * idle timeout, claims on), claims one session, writes its header, and warms
 * the pool with two appends. Then each batch size N is measured `repeats`
 * times in a row: N = 1 is one `writer.append(line)` (the backend's
 * `append`); N > 1 is N `appendSync` calls and one `flush()` (N
 * appends, one after another). The first time a statement text is sent on a connection,
 * the driver prepares it (a Parse and Describe, and a round trip of its
 * own); a repeat on that connection sends no Parse. The steady count of a
 * size is the fewest round trips among its repeats that sent no Parse. Last,
 * after the pool's idle timeout has closed its connections, one more append
 * on a new connection. The lease heartbeat is set to 5 minutes so that it
 * never runs inside a measured call.
 *
 * Usage: bun append-rt.ts <spec.json>; prints one JSON line.
 */
import * as fs from "node:fs";
import * as path from "node:path";
import { SQL } from "bun";
import type * as StoreModule from "../../src/session/sql-session-storage";
import { classifyStatement } from "./classify";
import { startCountingProxy } from "./proxy";

export interface AppendRoundTripSpec {
	tree: string;
	/** The run database, reached through the proxy this script starts. */
	dsn: string;
	sessionsRoot: string;
	lines: number[];
	/** How many times each batch size is measured, at least 2. */
	repeats: number;
	/** How long to wait for the pool to close its idle connections before the cold append. */
	coldWaitMs: number;
}

export interface AppendMeasurement {
	lines: number;
	repeat: number;
	pool: "warm" | "new connection";
	roundTrips: number;
	/** Parse messages the call sent: each one a statement prepared on its connection. */
	parses: number;
	newConnections: number;
	clientMessages: Record<string, number>;
	ms: number;
	statements: Array<{ class: string; sql: string; rows: number }>;
}

export interface AppendSizeSummary {
	lines: number;
	/** Round trips of each repeat, in order. */
	roundTrips: number[];
	/** The fewest round trips of a repeat that sent no Parse: the warm count without prepare round trips. */
	steadyRoundTrips: number | "not measured";
}

function entry(n: number): string {
	return `${JSON.stringify({ type: "custom", customType: "harness-append", data: { n, text: "an appended line" }, id: n.toString(16).padStart(8, "0") })}\n`;
}

export async function measureAppends(
	spec: AppendRoundTripSpec,
): Promise<{ tree: string; sizes: AppendSizeSummary[]; measurements: AppendMeasurement[] }> {
	// The measured tree is a parameter, so its store module is chosen at run time.
	const module = (await import(
		path.join(spec.tree, "packages/coding-agent/src/session/sql-session-storage.ts")
	)) as typeof StoreModule;
	const target = new URL(spec.dsn);
	const proxy = await startCountingProxy({ upstreamHost: target.hostname, upstreamPort: Number(target.port || 5432) });
	const proxied = new URL(spec.dsn);
	proxied.hostname = proxy.host;
	proxied.port = String(proxy.port);
	const client = new SQL(proxied.href, { max: 2, idleTimeout: 5 });
	const measurements: AppendMeasurement[] = [];
	try {
		const storage = await module.SqlSessionStorage.create({
			client,
			claims: true,
			lease: { expiryMs: 600_000, heartbeatMs: 300_000 },
		});
		const sessionId = Bun.randomUUIDv7();
		const at = new Date();
		const file = path.join(
			spec.sessionsRoot,
			"--srv-append-round-trips--",
			`${at.toISOString().replace(/[:.]/g, "-")}_${sessionId}.jsonl`,
		);
		const release = storage.claimSession?.(sessionId, file);
		const header = JSON.stringify({
			type: "session",
			version: 3,
			id: sessionId,
			timestamp: at.toISOString(),
			cwd: "/srv/append",
		});
		await storage.writeTextAtomic(file, `${header}\n`);
		const writer = storage.openWriter(file);
		let n = 0;
		await writer.append(entry(n++));
		await writer.append(entry(n++));
		const measure = async (lines: number, repeat: number, pool: AppendMeasurement["pool"]) => {
			proxy.reset();
			const started = performance.now();
			if (lines === 1) await writer.append(entry(n++));
			else {
				if (!writer.appendSync) throw new Error("the store's writer has no appendSync");
				for (let i = 0; i < lines; i++) writer.appendSync(entry(n++));
				await writer.flush();
			}
			const ms = Math.round((performance.now() - started) * 10) / 10;
			const counts = proxy.counts();
			measurements.push({
				lines,
				repeat,
				pool,
				roundTrips: counts.total.readyForQuery,
				parses: counts.total.clientMessages.P ?? 0,
				newConnections: counts.total.newConnections,
				clientMessages: counts.total.clientMessages,
				ms,
				statements: counts.connections.flatMap(connection =>
					connection.statements.map(statement => ({
						class: classifyStatement(statement.sql),
						sql: statement.sql.replace(/\s+/g, " ").slice(0, 160),
						rows: statement.rows,
					})),
				),
			});
		};
		for (const lines of spec.lines) {
			for (let repeat = 1; repeat <= spec.repeats; repeat++) await measure(lines, repeat, "warm");
		}
		await Bun.sleep(spec.coldWaitMs);
		await measure(1, 1, "new connection");
		await writer.close();
		release?.();
		await storage.drain();
	} finally {
		await client.close();
		await proxy.close();
	}
	const sizes = spec.lines.map((lines): AppendSizeSummary => {
		const warm = measurements.filter(m => m.lines === lines && m.pool === "warm");
		const unprepared = warm.filter(m => m.parses === 0).map(m => m.roundTrips);
		return {
			lines,
			roundTrips: warm.map(m => m.roundTrips),
			steadyRoundTrips: unprepared.length > 0 ? Math.min(...unprepared) : "not measured",
		};
	});
	return { tree: spec.tree, sizes, measurements };
}

if (import.meta.main) {
	const spec = JSON.parse(fs.readFileSync(process.argv[2], "utf8")) as AppendRoundTripSpec;
	process.stdout.write(`${JSON.stringify(await measureAppends(spec))}\n`);
	process.exit(0);
}
