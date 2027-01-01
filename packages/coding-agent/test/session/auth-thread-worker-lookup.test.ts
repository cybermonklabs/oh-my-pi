/**
 * A subagent worker's key lookup and main's event loop.
 *
 * A worker-hosted subagent resolves its credential with `keys.getWithCredential` before each model request. At the
 * join that is a call to main (`src/thread/services/auth-remote.ts`, `RemoteKeys`: `getWithCredential: "call"`),
 * which main answers on its own loop (`src/thread/services/auth.ts`), so while main's loop is busy the worker's turn
 * waits for it with any session store.
 *
 * The row links a worker to main as a subagent worker is linked (`authService`), hands it main's `AuthStorage` in its
 * boot globals, and blocks main's loop for BLOCK_MS. SEND_DELAY_MS into the block the worker sends one lookup. The
 * loss row: that lookup settles inside the block. The controls, in the same worker and the same block: the lookup
 * left the worker inside the block (so main cannot have answered it before it blocked), the worker's own loop ran
 * inside the block (its ticker), and the same provider resolved on a store of the worker's own inside the block to
 * the same key, so a lookup that does not wait for main can settle there and the row can pass.
 *
 * A lookup sent before the block proves nothing: main can answer it in the moment before it blocks, and the worker
 * then reads the answer a millisecond into the block. The worker sends one such lookup as well (`early`); the row
 * prints when it settled and asserts nothing on it.
 */
import { afterAll, beforeAll, expect, test } from "bun:test";
import { AuthStorage } from "@oh-my-pi/pi-ai";
import { SqliteAuthCredentialStore } from "@oh-my-pi/pi-ai/auth-storage";
import { getAgentDbPath, TempDir } from "@oh-my-pi/pi-utils";
import { resolveConfigValue } from "../../src/config/resolve-config-value";
import type { MainThreadLink } from "../../src/thread/protocol";
import type { WorkerPeer } from "../../src/thread/services";
import { authService } from "../../src/thread/services/auth";
import { spawnLinkedWorker } from "../helpers/t-coding-agen-34";
import type { LookupProbe, LookupReadings, LookupTestGlobals, TimedLookup } from "./fixtures/auth-thread-lookup-worker";

const PROVIDER = "worker-lookup-stored";
const STORED_KEY = "worker-lookup-key";
/** How long main's loop is blocked. */
const BLOCK_MS = 3_000;
/** When, after `start`, the worker sends the lookup on main's storage (inside the block). */
const SEND_DELAY_MS = 300;
/** When, after `start`, the worker starts the lookup on its own store (inside the block). */
const LOCAL_DELAY_MS = 500;

let temp: TempDir | undefined;
let store: SqliteAuthCredentialStore | undefined;
let storage: AuthStorage | undefined;
let worker: Worker | undefined;
let link: MainThreadLink | undefined;
let blockedAt = 0;
let releasedAt = 0;
let readings: LookupReadings | undefined;

beforeAll(async () => {
	// `@` puts the agent dir under the system temp dir: a fake credential in a store no one else reads.
	temp = await TempDir.create("@auth-thread-worker-lookup-");
	store = await SqliteAuthCredentialStore.open(getAgentDbPath(temp.path()));
	storage = new AuthStorage(store, { configValueResolver: resolveConfigValue });
	await storage.credentials.set(PROVIDER, [{ type: "api_key", key: STORED_KEY }]);

	const spawned = await spawnLinkedWorker(
		new URL("./fixtures/auth-thread-lookup-worker.ts", import.meta.url),
		"main↔auth-lookup-fixture",
	);
	worker = spawned.worker;
	const mainLink: MainThreadLink = spawned.link;
	link = mainLink;
	mainLink.handle("ping", nonce => nonce);
	const peer: WorkerPeer = { threadId: "w1", link: mainLink };
	authService.installMain?.(peer);
	const { promise: probed, resolve: onProbe } = Promise.withResolvers<LookupProbe>();
	const globals: LookupTestGlobals = { storage, ready: received => onProbe(received) };
	await mainLink.call("boot", { [authService.name]: authService.globals?.(peer), test: globals });
	const probe = await probed;

	await probe.start(PROVIDER, getAgentDbPath(temp.path()), {
		sendDelayMs: SEND_DELAY_MS,
		localDelayMs: LOCAL_DELAY_MS,
	});
	// Main's loop is blocked from here: nothing main owns runs until the wait ends.
	blockedAt = Date.now();
	Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, BLOCK_MS);
	releasedAt = Date.now();
	readings = await probe.readings();
	const show = (lookup: TimedLookup): string => {
		const answer = lookup.apiKey === STORED_KEY ? "the stored key" : (lookup.error ?? String(lookup.apiKey));
		return `${answer}, sent ${place(lookup.sentAt)}, settled ${place(lookup.settledAt)}`;
	};
	console.log(
		[
			`worker lookup row: main blocked ${releasedAt - blockedAt} ms`,
			`  via main (sent in the block): ${show(readings.viaMain)}`,
			`  via main (sent before the block, reported only): ${show(readings.early)}`,
			`  own store: ${show(readings.local)}`,
		].join("\n"),
	);
}, 60_000);

afterAll(async () => {
	link?.close("test done");
	await worker?.terminate();
	storage?.close();
	store?.close();
	await temp?.remove();
});

/** Where `at` falls against main's block, for the failure text. */
function place(at: number): string {
	if (at < blockedAt) return `${blockedAt - at} ms before the block`;
	if (at < releasedAt) return `inside the block, ${at - blockedAt} ms in`;
	return `${at - releasedAt} ms after the release`;
}

test("control: main's loop was blocked when the lookup left, and the worker's own loop and its own store's lookup ran inside the block", () => {
	const got = readings as LookupReadings;
	const ticksInBlock = got.ticks.filter(at => at >= blockedAt && at < releasedAt).length;
	expect({
		blockMs: releasedAt - blockedAt >= BLOCK_MS - 50,
		lookupSent: place(got.viaMain.sentAt),
		workerTicksInBlock: ticksInBlock >= 10,
		localKey: got.local.apiKey ?? got.local.error,
		localSettled: place(got.local.settledAt),
	}).toEqual({
		blockMs: true,
		lookupSent: expect.stringMatching(/^inside the block/),
		workerTicksInBlock: true,
		localKey: STORED_KEY,
		localSettled: expect.stringMatching(/^inside the block/),
	});
});

test("a worker's key lookup settles while main's event loop is blocked", () => {
	const got = readings as LookupReadings;
	expect({ key: got.viaMain.apiKey ?? got.viaMain.error, settled: place(got.viaMain.settledAt) }).toEqual({
		key: STORED_KEY,
		settled: expect.stringMatching(/^inside the block/),
	});
});
