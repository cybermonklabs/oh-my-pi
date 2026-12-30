/**
 * The waits on the session store that cross to the session storage thread, each said by a timer, and only while
 * the work it says runs (`session/remote-session-storage.ts`, `session/storage-thread-entry.ts`).
 *
 * - Client-timed waits that `storage-thread-wait-owner.test.ts` does not hold: the index refresh, the release of the
 *   store's held claims, two writer flushes outside any wait (one wait per writer), a writer's synchronous append
 *   (named by its path), and a session scan (with the phase the thread names for it). Each is held on the thread,
 *   and the client must say it while it is held, as one wait, and nothing once it ended. The control in each row:
 *   the hold held (the call took 1 s or more, or the scan had not settled while held), and the call settled with
 *   its result (a flush or an append wrote its line).
 * - A store wait a client's call started and that outlives the call: the client's wait ended with the call, so the
 *   thread must time the rest, until the store's wait ends. One starts inside a client's drain; the other is the
 *   production shape, a store-timed drain past the bound of main's exit (`drainAndRelease`). The control rows: the
 *   same wait started after the call settled (a wait of the thread's own), and the same exit drain released inside
 *   its bound (said while held).
 * - A writer flush outside any wait leaves its rejection to its caller: a caller that drops the promise gets an
 *   unhandled rejection. Measured in a process of its own (`./fixtures/storage-thread-flush-rejection-process.ts`).
 *   The controls: a rejection nobody handles reaches that process's listener, and a caller that handles its flush
 *   gets the error.
 *
 * PostgreSQL only: the thread opens its SQL store on the row's own database. The thread is
 * `./fixtures/storage-thread-fault-entry.ts`: `block-thread` blocks its event loop for 1.5 s, `say-drains` sends
 * each line a wait it times says to the host after 200 ms, and the `*-tail` and `*-scan` faults are named there.
 */
import { afterEach, describe, expect, it, vi } from "bun:test";
import * as path from "node:path";
import { RemoteSessionStorage } from "@oh-my-pi/pi-coding-agent/session/remote-session-storage";
import { logger } from "@oh-my-pi/pi-utils";
import { type FaultThread, startFaultThread } from "./fixtures/storage-thread-fault-host";
import { cliDatabase } from "./sql-session-lease-fixture";

const POSTGRES_URL = process.env.OMP_TEST_SQL_POSTGRES_URL;
const WAIT_SAID = "Still waiting for the session store";
const SAYS_MS = 200;
const registry = import("@oh-my-pi/pi-coding-agent/session/session-store-wait").catch(() => undefined);
/** The waits the `store-tail-*` faults start (`./fixtures/storage-thread-fault-entry.ts`, which a row cannot import). */
const TAIL_DURING = "the fixture store's tail started during the drain";
const TAIL_AFTER = "the fixture store's tail started after the drain";
/** The wait `store-times-drains` makes of a drain of the whole store. */
const STORE_DRAIN = "the store's own drain of the whole store";
const FLUSH_REJECTION_FIXTURE = path.join(import.meta.dir, "fixtures", "storage-thread-flush-rejection-process.ts");

const cleanups: (() => Promise<void> | void)[] = [];
afterEach(async () => {
	for (const cleanup of cleanups.splice(0).reverse()) {
		try {
			await cleanup();
		} catch {}
	}
});

type Line = Record<string, unknown>;

/** The thread, with `say-drains` armed; this thread's wait lines at the same 200 ms interval, as they are said. */
async function setUp(dsn: string): Promise<{ thread: FaultThread; lines: () => Line[] }> {
	const thread = await startFaultThread(dsn);
	cleanups.push(() => thread.terminate());
	await thread.fault("say-drains");
	const waits = await registry;
	waits?.setSessionWaitSaysAfterMs(SAYS_MS);
	cleanups.push(() => waits?.setSessionWaitSaysAfterMs());
	const warn = vi.spyOn(logger, "warn");
	cleanups.push(() => warn.mockRestore());
	const lines = (): Line[] =>
		warn.mock.calls.filter(([message]) => message === WAIT_SAID).map(([, details]) => (details ?? {}) as Line);
	return { thread, lines };
}

function client(thread: FaultThread, name: string, extraMethods: readonly string[] = []): RemoteSessionStorage {
	const { ends } = thread.clientEnds(name);
	const methods = [...new Set([...thread.capabilities.methods, ...extraMethods])];
	return new RemoteSessionStorage(ends, { ...thread.capabilities, methods }, { onSyncFailure: err => err });
}

async function waitFor(check: () => boolean, ms: number): Promise<boolean> {
	const end = Date.now() + ms;
	while (Date.now() < end) {
		if (check()) return true;
		await Bun.sleep(25);
	}
	return check();
}

function messageOf(reason: unknown): string {
	return reason instanceof Error ? reason.message : String(reason);
}

function outcomeOf(work: Promise<unknown> | undefined): Promise<string> {
	if (!work) return Promise.resolve("absent");
	return work.then(
		() => "done",
		(err: unknown) => `failed: ${messageOf(err)}`,
	);
}

/** Whether `line` names `wait` as its wait or as its phase. */
function names(line: Line, wait: string): boolean {
	return line.wait === wait || line.phase === wait;
}

/** A loaded directory and an open writer on a path in it, with one line appended. */
async function openWriter(storage: RemoteSessionStorage, name: string) {
	const dir = `/wait-reach/${name}`;
	const path = `${dir}/session.jsonl`;
	storage.ensureDirSync(dir);
	await storage.refresh?.({ dirs: [dir] });
	const writer = storage.openWriter(path, { flags: "a" });
	await writer.append('{"row":"one"}\n');
	return { path, writer };
}

/** Block the thread's event loop for 1.5 s, from its next turn (as W2 (d) waits for it). */
async function blockThread(thread: FaultThread): Promise<void> {
	await thread.fault("block-thread");
	await Bun.sleep(100);
}

/** Run `call` while the thread is blocked; the lines rooted at `root` said while it waited, and after. */
async function heldOnBlockedThread(
	thread: FaultThread,
	lines: () => Line[],
	root: string,
	call: () => Promise<unknown>[] | undefined,
) {
	const said = (): Line[] => lines().filter(line => line.wait === root);
	await blockThread(thread);
	const before = lines().length;
	const started = performance.now();
	const works = call();
	const saidWhileBlocked = await waitFor(() => said().length >= 3, 1_400);
	const outcomes = await Promise.all((works ?? [undefined]).map(work => outcomeOf(work)));
	const tookMs = performance.now() - started;
	const afterEnd = said().length;
	await Bun.sleep(SAYS_MS * 3);
	return {
		// The control of the hold: the call waited for the blocked thread.
		blocked: tookMs >= 1_000,
		saidWhileBlocked,
		waitIds: new Set(said().map(line => line.waitId)).size,
		waits: [
			...new Set(
				lines()
					.slice(before)
					.map(line => line.wait),
			),
		],
		outcomes,
		saidAfterEnd: said().length - afterEnd,
	};
}

/**
 * After a client call settled with a store wait still running on the thread: the lines that name `wait` in the
 * next 1.2 s, on either thread, and the waits the thread said them under; then `release` ends the wait, and the
 * lines after that which name it, or which the thread says under one of those waits (a timer that outlived its work).
 */
async function saidAfterSettle(thread: FaultThread, lines: () => Line[], wait: string, release: () => Promise<void>) {
	const at = { client: lines().length, thread: thread.drainsSaid.length };
	await Bun.sleep(SAYS_MS * 6);
	const byClient = lines()
		.slice(at.client)
		.filter(line => names(line, wait)).length;
	const byThread = thread.drainsSaid.slice(at.thread).filter(line => names(line, wait)).length;
	const threadWaits = [
		...new Set(
			thread.drainsSaid
				.slice(at.thread)
				.filter(line => names(line, wait))
				.map(line => line.wait),
		),
	];
	await release();
	// The wait ends with its work: give the store a turn to finish, then nothing more may name it, and no wait the
	// thread said it under may go on.
	await Bun.sleep(SAYS_MS * 2);
	const ended = { client: lines().length, thread: thread.drainsSaid.length };
	await Bun.sleep(SAYS_MS * 3);
	const afterEnd =
		lines()
			.slice(ended.client)
			.filter(line => names(line, wait)).length +
		thread.drainsSaid.slice(ended.thread).filter(line => names(line, wait) || threadWaits.includes(line.wait)).length;
	return { said: byClient + byThread >= 2, byClient, byThread, threadWaits, afterEnd };
}

describe.skipIf(!POSTGRES_URL)("store waits across the storage thread, said while they run (PostgreSQL)", () => {
	it("says an index refresh the blocked thread has not served yet, from the client", async () => {
		await using db = await cliDatabase("postgres", POSTGRES_URL ?? "");
		const { thread, lines } = await setUp(db.dsn);
		const storage = client(thread, "refresh");
		const root = "the index refresh on the storage thread";
		const result = await heldOnBlockedThread(thread, lines, root, () =>
			storage.refresh ? [storage.refresh()] : undefined,
		);
		expect(result).toEqual({
			blocked: true,
			saidWhileBlocked: true,
			waitIds: 1,
			waits: [root],
			outcomes: ["done"],
			saidAfterEnd: 0,
		});
	}, 60_000);

	it("control: an index refresh on the blocked thread settles", async () => {
		await using db = await cliDatabase("postgres", POSTGRES_URL ?? "");
		const { thread } = await setUp(db.dsn);
		const storage = client(thread, "refresh-c");
		await blockThread(thread);
		const started = performance.now();
		const outcome = await outcomeOf(storage.refresh?.());
		const blocked = performance.now() - started >= 1_000;
		expect({ outcome, blocked, dead: thread.dead() }).toEqual({ outcome: "done", blocked: true, dead: false });
	}, 60_000);

	it("says a release of the store's held claims the blocked thread has not served yet, from the client", async () => {
		await using db = await cliDatabase("postgres", POSTGRES_URL ?? "");
		const { thread, lines } = await setUp(db.dsn);
		const storage = client(thread, "release");
		const root = "the release of the store's held claims on the storage thread";
		const result = await heldOnBlockedThread(thread, lines, root, () =>
			storage.releaseHeldClaims ? [storage.releaseHeldClaims()] : undefined,
		);
		expect(result).toEqual({
			blocked: true,
			saidWhileBlocked: true,
			waitIds: 1,
			waits: [root],
			outcomes: ["done"],
			saidAfterEnd: 0,
		});
	}, 60_000);

	it("control: a release of the store's held claims on the blocked thread settles", async () => {
		await using db = await cliDatabase("postgres", POSTGRES_URL ?? "");
		const { thread } = await setUp(db.dsn);
		const storage = client(thread, "release-c");
		await blockThread(thread);
		const started = performance.now();
		const outcome = await outcomeOf(storage.releaseHeldClaims?.());
		const blocked = performance.now() - started >= 1_000;
		expect({ outcome, blocked, dead: thread.dead() }).toEqual({ outcome: "done", blocked: true, dead: false });
	}, 60_000);

	it("says two writer flushes outside any wait as one wait of the writer, from the client", async () => {
		await using db = await cliDatabase("postgres", POSTGRES_URL ?? "");
		const { thread, lines } = await setUp(db.dsn);
		const storage = client(thread, "flushes");
		const { path, writer } = await openWriter(storage, "flushes");
		const root = `the writer flush of ${path} on the storage thread`;
		const result = await heldOnBlockedThread(thread, lines, root, () => [writer.flush(), writer.flush()]);
		expect(result).toEqual({
			blocked: true,
			saidWhileBlocked: true,
			waitIds: 1,
			waits: [root],
			outcomes: ["done", "done"],
			saidAfterEnd: 0,
		});
	}, 60_000);

	it("control: two writer flushes on the blocked thread settle and the line is stored", async () => {
		await using db = await cliDatabase("postgres", POSTGRES_URL ?? "");
		const { thread } = await setUp(db.dsn);
		const storage = client(thread, "flushes-c");
		const { path, writer } = await openWriter(storage, "flushes-c");
		await blockThread(thread);
		const started = performance.now();
		const outcomes = await Promise.all([outcomeOf(writer.flush()), outcomeOf(writer.flush())]);
		const blocked = performance.now() - started >= 1_000;
		await storage.drain();
		expect({ outcomes, blocked, text: await storage.readText(path) }).toEqual({
			outcomes: ["done", "done"],
			blocked: true,
			text: '{"row":"one"}\n',
		});
	}, 60_000);

	it("says a writer's synchronous append held on the blocked thread, naming its path", async () => {
		await using db = await cliDatabase("postgres", POSTGRES_URL ?? "");
		const { thread, lines } = await setUp(db.dsn);
		const storage = client(thread, "append");
		const { path, writer } = await openWriter(storage, "append");
		const root = `the synchronous appendSync of ${path} on the storage thread`;
		await blockThread(thread);
		const before = lines().length;
		const started = performance.now();
		let threw: string | undefined;
		try {
			writer.appendSync?.('{"row":"two"}\n');
		} catch (err) {
			threw = messageOf(err);
		}
		const blocked = performance.now() - started >= 1_000;
		const seen = lines().slice(before);
		expect({
			hasAppendSync: typeof writer.appendSync,
			threw,
			blocked,
			saidAtLeast2: seen.filter(line => line.wait === root).length >= 2,
			waits: [...new Set(seen.map(line => line.wait))],
		}).toEqual({
			hasAppendSync: "function",
			threw: undefined,
			blocked: true,
			saidAtLeast2: true,
			waits: [root],
		});
	}, 60_000);

	it("control: a writer's synchronous append on the blocked thread returns and is stored", async () => {
		await using db = await cliDatabase("postgres", POSTGRES_URL ?? "");
		const { thread } = await setUp(db.dsn);
		const storage = client(thread, "append-c");
		const { path, writer } = await openWriter(storage, "append-c");
		await blockThread(thread);
		const started = performance.now();
		writer.appendSync?.('{"row":"two"}\n');
		const blocked = performance.now() - started >= 1_000;
		await writer.flush();
		await storage.drain();
		expect({ blocked, text: await storage.readText(path) }).toEqual({
			blocked: true,
			text: '{"row":"one"}\n{"row":"two"}\n',
		});
	}, 60_000);

	it("says a held session scan from the client, with the phase the thread names for it", async () => {
		await using db = await cliDatabase("postgres", POSTGRES_URL ?? "");
		const { thread, lines } = await setUp(db.dsn);
		// The thread's store gets a scan if it has none (`hold-scan`); this client lists it, as one of a store with
		// a scan does.
		const storage = client(thread, "scan", ["drainSessions"]);
		const { path, writer } = await openWriter(storage, "scan");
		await writer.flush();
		await thread.fault("hold-scan");
		const root = `the session scan of ${path} on the storage thread`;
		const phase = `the session scan of ${path}`;
		const before = lines().length;
		const scan = storage.drainSessions?.(() => [path]);
		if (!scan) throw new Error("UNKNOWN: this client has no session scan");
		let settled = false;
		const outcome = scan.then(
			paths => {
				settled = true;
				return [...paths];
			},
			(err: unknown) => {
				settled = true;
				return `failed: ${messageOf(err)}`;
			},
		);
		await thread.scanHeld;
		const rooted = (): Line[] =>
			lines()
				.slice(before)
				.filter(line => line.wait === root);
		const saidWhileHeld = await waitFor(() => rooted().filter(line => line.phase === phase).length >= 2, 3_000);
		// The control of the hold: the scan had not settled while it was held.
		const heldUnsettled = !settled;
		await thread.fault("release-scan");
		const result = await outcome;
		const afterEnd = rooted().length;
		await Bun.sleep(SAYS_MS * 3);
		const seen = lines().slice(before);
		expect({
			heldUnsettled,
			saidWhileHeld,
			waitIds: new Set(rooted().map(line => line.waitId)).size,
			waits: [...new Set(seen.map(line => line.wait))],
			result,
			saidAfterEnd: rooted().length - afterEnd,
		}).toEqual({
			heldUnsettled: true,
			saidWhileHeld: true,
			waitIds: 1,
			waits: [root],
			result: [path],
			saidAfterEnd: 0,
		});
	}, 60_000);

	it("says a store wait that a client's drain started and that outlives the drain, until it ends", async () => {
		await using db = await cliDatabase("postgres", POSTGRES_URL ?? "");
		const { thread, lines } = await setUp(db.dsn);
		await thread.fault("store-tail-during");
		const storage = client(thread, "tail");
		const outcome = await outcomeOf(storage.drain());
		const result = await saidAfterSettle(thread, lines, TAIL_DURING, () => thread.fault("release-tail"));
		expect({ outcome, ...result }).toMatchObject({
			outcome: "done",
			said: true,
			byClient: 0,
			threadWaits: ["the drain of the whole store: work still running after its call settled"],
			afterEnd: 0,
		});
	}, 60_000);

	it("control: says a store wait started from a client's drain's timer after the drain settled", async () => {
		await using db = await cliDatabase("postgres", POSTGRES_URL ?? "");
		const { thread, lines } = await setUp(db.dsn);
		await thread.fault("store-tail-after");
		const storage = client(thread, "tail-c");
		const outcome = await outcomeOf(storage.drain());
		const result = await saidAfterSettle(thread, lines, TAIL_AFTER, () => thread.fault("release-tail"));
		expect({ outcome, ...result }).toMatchObject({ outcome: "done", said: true, afterEnd: 0 });
	}, 60_000);

	it("says a store-timed exit drain that outlives the bound of main's exit, until it ends", async () => {
		await using db = await cliDatabase("postgres", POSTGRES_URL ?? "");
		const { thread, lines } = await setUp(db.dsn);
		await thread.fault("hold-drain");
		await thread.fault("store-times-drains");
		const exit = await client(thread, "main").drainAndRelease(500);
		const result = await saidAfterSettle(thread, lines, STORE_DRAIN, () => thread.fault("release-drain"));
		expect({ drained: exit.drained, ...result }).toMatchObject({
			drained: false,
			said: true,
			byClient: 0,
			threadWaits: ["the exit's adoption, drain and claim release: work still running after its call settled"],
			afterEnd: 0,
		});
	}, 60_000);

	it("control: says a store-timed exit drain while it is held inside the bound of main's exit", async () => {
		await using db = await cliDatabase("postgres", POSTGRES_URL ?? "");
		const { thread, lines } = await setUp(db.dsn);
		await thread.fault("hold-drain");
		await thread.fault("store-times-drains");
		const exit = client(thread, "main").drainAndRelease(20_000);
		await thread.drainHeld;
		const at = { client: lines().length, thread: thread.drainsSaid.length };
		await Bun.sleep(SAYS_MS * 6);
		const byClient = lines()
			.slice(at.client)
			.filter(line => names(line, STORE_DRAIN)).length;
		const byThread = thread.drainsSaid.slice(at.thread).filter(line => names(line, STORE_DRAIN)).length;
		await thread.fault("release-drain");
		const outcome = await exit;
		expect({ drained: outcome.drained, saidWhileHeld: byClient + byThread >= 2 }).toEqual({
			drained: true,
			saidWhileHeld: true,
		});
	}, 60_000);

	it("leaves the rejection of a writer flush outside any wait to its caller", async () => {
		await using db = await cliDatabase("postgres", POSTGRES_URL ?? "");
		// In a process of its own (see the fixture): under `bun test` a rejection nobody handles fails the runner,
		// whatever this row listens for.
		const child = Bun.spawn([process.execPath, FLUSH_REJECTION_FIXTURE], {
			cwd: path.join(import.meta.dir, "..", ".."),
			env: { ...process.env, STORAGE_THREAD_DSN: db.dsn },
			stdout: "pipe",
			stderr: "pipe",
		});
		// This bound only keeps a hung process from holding the row until the test's timeout.
		const hung = setTimeout(() => child.kill("SIGKILL"), 45_000);
		const [stdout, stderr, code] = await Promise.all([
			new Response(child.stdout).text(),
			new Response(child.stderr).text(),
			child.exited,
		]);
		clearTimeout(hung);
		const line = stdout
			.split("\n")
			.filter(row => row.startsWith("{"))
			.at(-1);
		if (!line) throw new Error(`UNKNOWN: the process printed no result (exit ${code}): ${stderr.slice(-2_000)}`);
		// The instrument's control: the process's own rejection nobody handles reached its listener once. The
		// control: a caller that handles its flush gets the failure. The row: a caller that drops its flush gets
		// its rejection, unhandled, as with any promise it drops.
		expect(JSON.parse(line)).toEqual({
			control: 1,
			handled: expect.stringMatching(/^failed: .*closed/),
			dropped: [expect.stringContaining("closed")],
		});
	}, 60_000);
});
