/**
 * The heap hook of test/task/running-subagent-heap.test.ts (test/fixtures/running-subagent-heap-hook.ts) calls a
 * reading settled only once the work it waits on has ended. A child process runs under the hook as that row's CLI
 * does and holds {@link OPERATIONS} operations of one kind open until the test releases them
 * (test/fixtures/running-subagent-heap-settle-child.ts); the test reads the child's heap while they are open and again
 * after they ended.
 *
 * The operations are fetches, response bodies and SQL queries, the I/O the CLI's turns run through, because a wait can
 * only end on work it has a handle on. A promise that waits on nothing the hook watches, such as one an IPC message
 * resolves, ends with no step the hook can see: all it leaves in the heap is its live objects, and a finished process
 * can hold as many, so no count of them tells the two apart.
 */
import { describe, expect, it } from "bun:test";
import * as path from "node:path";
import { TempDir } from "@oh-my-pi/pi-utils";

const OPERATIONS = 256;
/** How long the hook waits to settle before it reads: long enough for released work to end, short for held work. */
const SETTLE_MAX_MS = 5_000;
const POSTGRES_URL = Bun.env.OMP_TEST_SQL_POSTGRES_URL?.trim();

const hookPath = path.join(import.meta.dir, "../fixtures/running-subagent-heap-hook.ts");
const childPath = path.join(import.meta.dir, "../fixtures/running-subagent-heap-settle-child.ts");

interface WorkReport {
	started: number;
	inFlight: number;
	open: string[];
}

interface Reading {
	settled?: boolean;
	settleMs?: number;
	waitedOn?: string[];
	work?: Record<"fetch" | "sql", WorkReport>;
	objectTypeCounts: Record<string, number>;
}

/**
 * The child's operations: `fetch` gets no response, `body` gets a body that does not end, `sql` gets no connection,
 * `close` is a reserved connection's `close()` that does not end while nothing holds the connection.
 */
type Kind = "fetch" | "body" | "sql" | "close";

const encoder = new TextEncoder();

/** Runs the child with `kind` held open; reads its heap while held, then after the release and its end. */
async function readHeldThenReleased(kind: Kind): Promise<{ held: Reading; released: Reading; count: number }> {
	using tempDir = TempDir.createSync("@omp-running-subagent-heap-settle-");
	const release = Promise.withResolvers<void>();
	const server = Bun.serve({
		hostname: "127.0.0.1",
		port: 0,
		idleTimeout: 0,
		fetch(request) {
			const { pathname } = new URL(request.url);
			if (pathname.startsWith("/gate/")) return release.promise.then(() => new Response("released"));
			if (!pathname.startsWith("/body/")) return new Response("not found", { status: 404 });
			let started = false;
			const body = new ReadableStream<Uint8Array>({
				async pull(controller) {
					if (!started) {
						started = true;
						controller.enqueue(encoder.encode("held "));
						return;
					}
					await release.promise;
					controller.enqueue(encoder.encode("released"));
					controller.close();
				},
			});
			return new Response(body);
		},
	});
	const gated = Promise.withResolvers<number>();
	const completed = Promise.withResolvers<number>();
	const child = Bun.spawn(
		[
			process.execPath,
			"--preload",
			hookPath,
			childPath,
			kind,
			kind === "sql" ? (POSTGRES_URL ?? "") : `http://127.0.0.1:${server.port}`,
		],
		{
			env: {
				...Bun.env,
				OMP_TEST_HEAP_HOOK_DIR: tempDir.path(),
				OMP_TEST_HEAP_HOOK_SETTLE: "1",
				OMP_TEST_HEAP_HOOK_SETTLE_MAX_MS: String(SETTLE_MAX_MS),
			},
			stdout: "ignore",
			stderr: "pipe",
			ipc(message) {
				if (typeof message !== "object" || message === null) return;
				if ("port" in message && typeof message.port === "number") gated.resolve(message.port);
				if ("count" in message && typeof message.count === "number") completed.resolve(message.count);
			},
		},
	);
	const exited = child.exited.then(async code => {
		throw new Error(`the child exited with code ${code}: ${await new Response(child.stderr).text()}`);
	});
	// Killed at the end on purpose: the races below read this rejection, nothing else waits for it.
	exited.catch(() => {});
	try {
		const port = await Promise.race([gated.promise, exited]);
		const heap = async (): Promise<Reading> =>
			(await (
				await fetch(`http://127.0.0.1:${port}/heap`, { signal: AbortSignal.timeout(SETTLE_MAX_MS + 30_000) })
			).json()) as Reading;
		const held = await heap();
		release.resolve();
		child.send("release");
		const count = await Promise.race([completed.promise, exited]);
		const released = await heap();
		return { held, released, count };
	} finally {
		release.resolve();
		child.kill();
		await child.exited;
		await server.stop(true);
	}
}

/** The reading's own words: whether it settled, after how long, its live Promises and the watched work. */
function summary(reading: Reading): Record<string, unknown> {
	return {
		settled: reading.settled,
		settleMs: reading.settleMs,
		promises: reading.objectTypeCounts.Promise,
		work: reading.work,
	};
}

async function expectSettledOnlyAfterRelease(kind: Kind, work: "fetch" | "sql"): Promise<void> {
	const { held, released, count } = await readHeldThenReleased(kind);
	const report = JSON.stringify({ held: summary(held), released: summary(released), count });
	console.log(`${kind}: ${report}`);
	expect(held.settled, report).toBe(false);
	expect(
		held.waitedOn?.some(line => line.startsWith(`${work}:`)),
		report,
	).toBe(true);
	expect(held.work?.[work].inFlight, report).toBeGreaterThanOrEqual(OPERATIONS);
	expect(count, report).toBe(OPERATIONS);
	expect(released.settled, report).toBe(true);
	expect(released.work?.[work].inFlight, report).toBe(0);
	expect(held.objectTypeCounts.Promise - released.objectTypeCounts.Promise, report).toBeGreaterThanOrEqual(OPERATIONS);
}

describe("running subagent heap hook settle", () => {
	it("does not call a reading settled while fetches it waits on have no response", async () => {
		await expectSettledOnlyAfterRelease("fetch", "fetch");
	}, 90_000);

	it("does not call a reading settled while response bodies it waits on are still arriving", async () => {
		await expectSettledOnlyAfterRelease("body", "fetch");
	}, 90_000);

	it("does not call a reading settled while reserved connections it waits on are closing, though nothing holds them", async () => {
		await expectSettledOnlyAfterRelease("close", "sql");
	}, 90_000);

	it.skipIf(!POSTGRES_URL)(
		"does not call a reading settled while SQL queries it waits on have no connection",
		async () => {
			await expectSettledOnlyAfterRelease("sql", "sql");
		},
		90_000,
	);
});
