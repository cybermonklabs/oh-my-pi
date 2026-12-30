/**
 * Who says a wait on the session store that crosses to the session storage thread, and when
 * (`session/remote-session-storage.ts`, `session/storage-thread-entry.ts`, `thread/rpc.ts`).
 *
 * The thread that waits owns the wait's one timer, and starts it before it sends the request; the storage thread
 * names the phases it runs for that request, by the request's key, and times none of them. So each interval of a
 * wait has one line, said by the client under one wait id: while the request is still on its way (a), while the
 * thread runs it (b), while the reply is on its way back after the thread's phase ended (c), and while the client's
 * own thread is blocked in a synchronous call, which no timer of that thread can say, so the call's wait loop says
 * it (d). A client that goes away hands the thread the rest of each request it sent in a wait: the thread times
 * that rest itself, and only until the request settles (e). Main's exit wait names each step the thread runs (f).
 *
 * Before the fix the thread said its drains itself (`drainSaying`), from when it took the request until it settled,
 * and the client said nothing: (a), (c) and (d) were said by nobody, and (b) by the thread under no client's wait.
 *
 * PostgreSQL only: the thread opens its SQL store on the row's own database. The thread is
 * `./fixtures/storage-thread-fault-entry.ts`; arms (a) and (c) put a relay of their own between the client and the
 * thread, which holds the frames of one direction from a chosen frame on.
 */
import { afterEach, describe, expect, it, vi } from "bun:test";
import { RemoteSessionStorage } from "@oh-my-pi/pi-coding-agent/session/remote-session-storage";
import type { StorageClientEnds } from "@oh-my-pi/pi-coding-agent/session/storage-thread-protocol";
import type { RpcFrame } from "@oh-my-pi/pi-coding-agent/thread/rpc";
import { logger } from "@oh-my-pi/pi-utils";
import { type FaultThread, startFaultThread } from "./fixtures/storage-thread-fault-host";
import { cliDatabase } from "./sql-session-lease-fixture";

const POSTGRES_URL = process.env.OMP_TEST_SQL_POSTGRES_URL;

/** The line every timed wait on the session store logs (`session/session-store-wait.ts`). */
const WAIT_SAID = "Still waiting for the session store";

/** The interval every wait of these rows is said at, on both threads. */
const SAYS_MS = 200;

/** The registry of waits, where this tree has one; on a tree without it no wait of this thread is said. */
const registry = import("@oh-my-pi/pi-coding-agent/session/session-store-wait").catch(() => undefined);

/** The `wait` a wait line names, read off its details. */
function waitOf(details: unknown): unknown {
	return details && typeof details === "object" && "wait" in details ? details.wait : undefined;
}

/** How a client names a drain of the whole store, and how the thread names its phase. */
const DRAIN_ROOT = "the drain of the whole store on the storage thread";
const DRAIN_PHASE = "the drain of the whole store";

const cleanups: (() => Promise<void> | void)[] = [];
afterEach(async () => {
	for (const cleanup of cleanups.splice(0).reverse()) {
		try {
			await cleanup();
		} catch {}
	}
});

type Line = Record<string, unknown>;

/** Start the thread, with the waits it times said every {@link SAYS_MS}, and record this thread's wait lines. */
async function setUp(dsn: string): Promise<{ thread: FaultThread; said: (root: string) => Line[] }> {
	const thread = await startFaultThread(dsn);
	cleanups.push(() => thread.terminate());
	await thread.fault("say-drains");
	const waits = await registry;
	waits?.setSessionWaitSaysAfterMs(SAYS_MS);
	cleanups.push(() => waits?.setSessionWaitSaysAfterMs());
	const warn = vi.spyOn(logger, "warn");
	cleanups.push(() => warn.mockRestore());
	const said = (root: string): Line[] =>
		warn.mock.calls
			.filter(([message, details]) => message === WAIT_SAID && waitOf(details) === root)
			.map(([, details]) => details as Line);
	return { thread, said };
}

/** A client of `thread` driven from this thread, as main's own client is (no spool). */
function client(thread: FaultThread, name: string): RemoteSessionStorage {
	const { ends } = thread.clientEnds(name);
	return new RemoteSessionStorage(ends, thread.capabilities, { onSyncFailure: err => err });
}

/**
 * A client whose frames cross a relay this row controls. From the first frame `hold…` matches, that frame and every
 * later one in its direction wait in the relay until `release`, in order, as a slow channel would keep them. The
 * client takes no synchronous call (no blob tier), since a relay on the thread it blocks could not pass the call on.
 */
function relayed(thread: FaultThread, name: string) {
	const { ends } = thread.clientEnds(name);
	const relay = new MessageChannel();
	const near = relay.port2;
	const far = ends.framePort as unknown as MessagePort;
	const toThread: RpcFrame[] = [];
	const toClient: RpcFrame[] = [];
	const state = {
		holdToThread: undefined as ((frame: RpcFrame) => boolean) | undefined,
		holdToClient: undefined as ((frame: RpcFrame) => boolean) | undefined,
		holdingToThread: false,
		holdingToClient: false,
	};
	const passed = { toThread: [] as RpcFrame[], toClient: [] as RpcFrame[] };
	// Setting `onmessage` starts each port.
	near.onmessage = event => {
		const frame: RpcFrame = event.data;
		if (!state.holdingToThread && state.holdToThread?.(frame)) state.holdingToThread = true;
		if (state.holdingToThread) toThread.push(frame);
		else {
			passed.toThread.push(frame);
			far.postMessage(frame);
		}
	};
	far.onmessage = event => {
		const frame: RpcFrame = event.data;
		if (!state.holdingToClient && state.holdToClient?.(frame)) state.holdingToClient = true;
		if (state.holdingToClient) toClient.push(frame);
		else {
			passed.toClient.push(frame);
			near.postMessage(frame);
		}
	};
	const clientEnds = { ...ends, framePort: relay.port1 } as unknown as StorageClientEnds;
	const storage = new RemoteSessionStorage(
		clientEnds,
		{ ...thread.capabilities, blobTier: false },
		{ onSyncFailure: err => err },
	);
	return {
		storage,
		state,
		passed,
		held: { toThread, toClient },
		release(): void {
			state.holdToThread = undefined;
			state.holdToClient = undefined;
			state.holdingToThread = false;
			state.holdingToClient = false;
			for (const frame of toThread.splice(0)) far.postMessage(frame);
			for (const frame of toClient.splice(0)) near.postMessage(frame);
		},
	};
}

/** Whether `frame` is the request of a drain of the whole store. */
function isDrainRequest(frame: RpcFrame): boolean {
	return frame.t === "call" && frame.m === "op" && Array.isArray(frame.a) && frame.a[0] === "drain";
}

async function waitFor(check: () => boolean, ms: number): Promise<boolean> {
	const end = Date.now() + ms;
	while (Date.now() < end) {
		if (check()) return true;
		await Bun.sleep(25);
	}
	return check();
}

/** Whether `work` settled by now (it is never awaited here). */
function settledFlag(work: Promise<unknown>): () => boolean {
	let settled = false;
	void work.then(
		() => (settled = true),
		() => (settled = true),
	);
	return () => settled;
}

describe.skipIf(!POSTGRES_URL)("the one timer of a wait that crosses to the storage thread (PostgreSQL)", () => {
	// (a) The request is still on its way: the thread has not taken it, so only a timer started before the send can
	// say it. The relay holds the drain's request and every later frame to the thread for over five intervals.
	it("(a) says a drain whose request has not reached the thread yet", async () => {
		await using db = await cliDatabase("postgres", POSTGRES_URL ?? "");
		const { thread, said } = await setUp(db.dsn);
		const link = relayed(thread, "a");
		link.state.holdToThread = isDrainRequest;
		const drained = link.storage.drain();
		const settled = settledFlag(drained);
		const saidInTransit = await waitFor(() => said(DRAIN_ROOT).length >= 3, 1_200 + SAYS_MS * 4);
		const lines = said(DRAIN_ROOT);
		// The control of the hold: the request is still in the relay, and the drain has not settled.
		const inTransit = { held: link.held.toThread.filter(isDrainRequest).length, settled: settled() };
		link.release();
		const outcome = await drained.then(
			() => "done",
			() => "failed",
		);
		const afterEnd = said(DRAIN_ROOT).length;
		await Bun.sleep(SAYS_MS * 3);
		expect({
			saidInTransit,
			waitIds: new Set(lines.map(line => line.waitId)).size,
			phases: [...new Set(lines.map(line => line.phase))],
			inTransit,
			byThread: thread.drainsSaid.length,
			outcome,
			saidAfterEnd: said(DRAIN_ROOT).length - afterEnd,
		}).toEqual({
			saidInTransit: true,
			waitIds: 1,
			// The thread has run no phase of it yet: the line names the client's own wait.
			phases: [DRAIN_ROOT],
			inTransit: { held: 1, settled: false },
			byThread: 0,
			outcome: "done",
			saidAfterEnd: 0,
		});
	}, 60_000);

	// (b) The thread runs the request: the store's drain is held there. The client says it, naming the thread's
	// phase, and the thread says nothing.
	it("(b) says a drain the thread is running, naming the thread's phase, from the client alone", async () => {
		await using db = await cliDatabase("postgres", POSTGRES_URL ?? "");
		const { thread, said } = await setUp(db.dsn);
		await thread.fault("hold-drain");
		const drained = client(thread, "b").drain();
		await thread.drainHeld;
		// The phase's note and the hold's message cross on two ports: let the note land before lines are read.
		await Bun.sleep(100);
		const heldAt = said(DRAIN_ROOT).length;
		const saidWhileRun = await waitFor(() => said(DRAIN_ROOT).length - heldAt >= 3, SAYS_MS * 10);
		const lines = said(DRAIN_ROOT).slice(heldAt);
		const byThread = thread.drainsSaid.length;
		await thread.fault("release-drain");
		const outcome = await drained.then(
			() => "done",
			() => "failed",
		);
		const afterEnd = said(DRAIN_ROOT).length;
		await Bun.sleep(SAYS_MS * 3);
		expect({
			saidWhileRun,
			waitIds: new Set(said(DRAIN_ROOT).map(line => line.waitId)).size,
			phases: [...new Set(lines.map(line => line.phase))],
			byThread,
			outcome,
			saidAfterEnd: said(DRAIN_ROOT).length - afterEnd,
		}).toEqual({
			saidWhileRun: true,
			waitIds: 1,
			phases: [DRAIN_PHASE],
			byThread: 0,
			outcome: "done",
			saidAfterEnd: 0,
		});
	}, 60_000);

	// (c) The thread's phase ended and its reply is on its way back: the relay holds the reply and every later
	// frame to the client. The client still waits, so it still says the wait, as its own (no phase is open).
	it("(c) says a drain whose reply has not reached the client yet, after the thread's phase ended", async () => {
		await using db = await cliDatabase("postgres", POSTGRES_URL ?? "");
		const { thread, said } = await setUp(db.dsn);
		const link = relayed(thread, "c");
		// The drain's request passes; its reply, and every frame to the client after it, waits in the relay.
		const request: { id?: number } = {};
		link.state.holdToThread = frame => {
			if (isDrainRequest(frame) && frame.t === "call") request.id = frame.id;
			return false;
		};
		link.state.holdToClient = frame => (frame.t === "ok" || frame.t === "err") && frame.id === request.id;
		const drained = link.storage.drain();
		const settled = settledFlag(drained);
		const replyHeld = await waitFor(() => link.held.toClient.length > 0, 5_000);
		const heldAt = said(DRAIN_ROOT).length;
		const saidInTail = await waitFor(() => said(DRAIN_ROOT).length - heldAt >= 3, SAYS_MS * 10);
		const lines = said(DRAIN_ROOT).slice(heldAt);
		const inTail = { settled: settled() };
		link.release();
		const outcome = await drained.then(
			() => "done",
			() => "failed",
		);
		const afterEnd = said(DRAIN_ROOT).length;
		await Bun.sleep(SAYS_MS * 3);
		expect({
			replyHeld,
			saidInTail,
			waitIds: new Set(lines.map(line => line.waitId)).size,
			phases: [...new Set(lines.map(line => line.phase))],
			inTail,
			byThread: thread.drainsSaid.length,
			outcome,
			saidAfterEnd: said(DRAIN_ROOT).length - afterEnd,
		}).toEqual({
			replyHeld: true,
			saidInTail: true,
			waitIds: 1,
			phases: [DRAIN_ROOT],
			inTail: { settled: false },
			byThread: 0,
			outcome: "done",
			saidAfterEnd: 0,
		});
	}, 60_000);

	// (d) A synchronous call blocks the client's thread until the reply, so no timer of that thread can run: the
	// call's own wait loop says it. The thread's event loop is blocked for 1.5 s, so the call waits that long.
	it("(d) says a synchronous call held on the thread from the call's own wait loop", async () => {
		await using db = await cliDatabase("postgres", POSTGRES_URL ?? "");
		const { thread, said } = await setUp(db.dsn);
		const storage = client(thread, "d");
		const path = "/w2/sync-held.jsonl";
		// `isLoaded` answers for any path, loaded or not, so the call's only wait is the blocked thread.
		if (!storage.isLoaded) throw new Error("UNKNOWN: this store serves no isLoaded");
		const isLoaded = storage.isLoaded.bind(storage);
		const root = `the synchronous isLoaded of ${path} on the storage thread`;
		await thread.fault("block-thread");
		// The block starts on the thread's next turn after its acknowledgement.
		await Bun.sleep(100);
		let ticks = 0;
		const tick = setInterval(() => ticks++, 50);
		const started = performance.now();
		const loaded = isLoaded(path);
		const tookMs = Math.round(performance.now() - started);
		// The control: this thread's own timers did not run while the call waited.
		const ticksDuring = ticks;
		clearInterval(tick);
		const lines = said(root);
		const afterEnd = lines.length;
		await Bun.sleep(SAYS_MS * 3);
		expect({
			loaded,
			blocked: tookMs >= 1_000,
			ticksDuring,
			saidWhileBlocked: lines.length >= 3,
			waitIds: new Set(lines.map(line => line.waitId)).size,
			phases: [...new Set(lines.map(line => line.phase))],
			path: lines[0]?.path,
			byThread: thread.drainsSaid.length,
			saidAfterEnd: said(root).length - afterEnd,
		}).toEqual({
			loaded: false,
			blocked: true,
			ticksDuring: 0,
			saidWhileBlocked: true,
			waitIds: 1,
			phases: [root],
			path,
			byThread: 0,
			saidAfterEnd: 0,
		});
	}, 60_000);

	// (e) The client goes while the thread still runs a request it sent in a wait: the client's timer went with it,
	// so the thread times the rest itself, naming the open phase, and stops when the request settles.
	it("(e) has the thread time the rest of a closed client's request, and only until it settles", async () => {
		await using db = await cliDatabase("postgres", POSTGRES_URL ?? "");
		const { thread, said } = await setUp(db.dsn);
		await thread.fault("hold-drain");
		const gone = client(thread, "e-gone");
		const drained = gone.drain().then(
			() => "done",
			() => "closed",
		);
		await thread.drainHeld;
		const saidByClient = await waitFor(() => said(DRAIN_ROOT).length >= 2, SAYS_MS * 10);
		// The worker ends: its client closes, and the host tells the thread.
		gone.close("the worker ended");
		thread.clientClosed("e-gone");
		const clientClosed = await drained;
		const clientAtClose = said(DRAIN_ROOT).length;
		const threadWait = `${DRAIN_PHASE}, for client e-gone, which closed`;
		const ofThread = () => thread.drainsSaid.filter(line => line.wait === threadWait);
		const saidByThread = await waitFor(() => ofThread().length >= 2, SAYS_MS * 10);
		const threadLines = ofThread();
		await thread.fault("release-drain");
		// The drain settles once released; the thread's own wait of it ends then.
		await Bun.sleep(SAYS_MS * 2);
		const threadAtEnd = thread.drainsSaid.length;
		await Bun.sleep(SAYS_MS * 3);
		expect({
			saidByClient,
			clientClosed,
			saidByThread,
			threadPhases: [...new Set(threadLines.map(line => line.phase))],
			threadWaitIds: new Set(threadLines.map(line => line.waitId)).size,
			clientAfterClose: said(DRAIN_ROOT).length - clientAtClose,
			threadAfterEnd: thread.drainsSaid.length - threadAtEnd,
		}).toEqual({
			saidByClient: true,
			clientClosed: "closed",
			saidByThread: true,
			threadPhases: [DRAIN_PHASE],
			threadWaitIds: 1,
			clientAfterClose: 0,
			threadAfterEnd: 0,
		});
	}, 60_000);

	// (f) Main's exit wait: main times it from before it sends it, and each step the thread runs is a phase of it.
	it("(f) says main's exit wait from main, naming the step the thread runs", async () => {
		await using db = await cliDatabase("postgres", POSTGRES_URL ?? "");
		const { thread, said } = await setUp(db.dsn);
		const root = "the exit's adoption, drain and claim release on the storage thread";
		await thread.fault("hold-drain");
		const exit = client(thread, "main").drainAndRelease(10_000);
		await thread.drainHeld;
		await Bun.sleep(100);
		const heldAt = said(root).length;
		const saidWhileRun = await waitFor(() => said(root).length - heldAt >= 3, SAYS_MS * 10);
		const lines = said(root).slice(heldAt);
		const byThread = thread.drainsSaid.length;
		await thread.fault("release-drain");
		const outcome = await exit;
		const afterEnd = said(root).length;
		await Bun.sleep(SAYS_MS * 3);
		expect({
			saidWhileRun,
			waitIds: new Set(said(root).map(line => line.waitId)).size,
			phases: [...new Set(lines.map(line => line.phase))],
			byThread,
			drained: outcome.drained,
			saidAfterEnd: said(root).length - afterEnd,
		}).toEqual({
			saidWhileRun: true,
			waitIds: 1,
			phases: ["the drain of the whole store at exit"],
			byThread: 0,
			drained: true,
			saidAfterEnd: 0,
		});
	}, 60_000);
});
