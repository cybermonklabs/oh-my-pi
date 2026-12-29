/**
 * A worker thread's `AuthStorage` revision moves when main's credentials change, as main pushes that, and at once
 * when the worker writes a key itself. Reading it costs no synchronous call to main: a turn makes the calls it made
 * before the revision existed.
 */
import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { MessageChannel } from "node:worker_threads";
import { AuthStorage } from "@oh-my-pi/pi-ai";
import { TempDir } from "@oh-my-pi/pi-utils";
import type { MainThreadLink } from "../../src/thread/protocol";
import { type RpcFrame, RpcLink } from "../../src/thread/rpc";
import type { WorkerPeer } from "../../src/thread/services";
import { authService } from "../../src/thread/services/auth";
import type { RevisionProbe, RevisionTestGlobals, RevisionTurn } from "../fixtures/auth-revision-worker";

const STORED = "unit-revision-stored";
const RUNTIME = "unit-revision-runtime";
/** A provider main stores credentials for, one it sets a runtime key for, and a bundled one. */
const PROVIDERS = [STORED, RUNTIME, "anthropic"];

describe("a worker AuthStorage revision", () => {
	let temp: TempDir;
	let storage: AuthStorage;
	let worker: Worker | undefined;
	let link: MainThreadLink | undefined;
	let probe: RevisionProbe;
	/** Index 0 counts the replies main posted to the worker's synchronous calls. */
	let syncReplies: Int32Array;

	beforeEach(async () => {
		temp = await TempDir.create("@omp-auth-revision-thread-");
		storage = await AuthStorage.create(temp.join("agent.db"), { usageProviderResolver: () => undefined });
		const spawned = new Worker(new URL("../fixtures/auth-revision-worker.ts", import.meta.url).href, {
			type: "module",
		});
		worker = spawned;
		const channel = new MessageChannel();
		const counter = new SharedArrayBuffer(4);
		syncReplies = new Int32Array(counter);
		const { promise: ready, resolve: onReady } = Promise.withResolvers<void>();
		const readyListener = (event: MessageEvent): void => {
			if (event.data?.ready) {
				spawned.removeEventListener("message", readyListener);
				onReady();
			}
		};
		spawned.addEventListener("message", readyListener);
		spawned.postMessage({ sync: channel.port2, counter }, [channel.port2]);
		await ready;
		const mainLink: MainThreadLink = new RpcLink(
			{
				send: frame => spawned.postMessage(frame),
				listen: handler => {
					const listener = (event: MessageEvent<RpcFrame>): void => handler(event.data);
					spawned.addEventListener("message", listener);
					return () => spawned.removeEventListener("message", listener);
				},
			},
			{ name: "main↔auth-revision-fixture", syncReplies: { port: channel.port1, counter: syncReplies } },
		);
		link = mainLink;
		mainLink.handle("ping", nonce => nonce);
		const peer: WorkerPeer = { threadId: "w1", link: mainLink };
		authService.installMain?.(peer);
		const { promise: probed, resolve: onProbe } = Promise.withResolvers<RevisionProbe>();
		const test: RevisionTestGlobals = { storage, ready: received => onProbe(received) };
		await mainLink.call("boot", { [authService.name]: authService.globals?.(peer), test });
		probe = await probed;
	});

	afterEach(async () => {
		link?.close("test done");
		link = undefined;
		await worker?.terminate();
		worker = undefined;
		storage.close();
		await temp.remove();
	});

	/** One worker turn over {@link PROVIDERS}, with the synchronous calls to main it made. */
	async function turn(): Promise<RevisionTurn & { syncCalls: number }> {
		// Main is idle in between: every reply counted here answered a call of this turn.
		const repliesBefore = Atomics.load(syncReplies, 0);
		const reads = await probe.turn(PROVIDERS);
		return { ...reads, syncCalls: Atomics.load(syncReplies, 0) - repliesBefore };
	}

	it("moves after main stores a credential, and a turn makes the synchronous calls it made before", async () => {
		// If this regresses, a worker keeps an answer from before main's login, or every turn blocks on main again.
		const cold = await turn();
		const warm = await turn();
		// Frames to the worker are ordered: main's push lands before the next turn.
		await storage.credentials.set(STORED, { type: "api_key", key: "stored-key" });
		const next = await turn();
		const settled = await turn();

		expect({
			cold: { syncCalls: cold.syncCalls },
			warm: { moved: warm.after !== warm.before || warm.before !== cold.after, syncCalls: warm.syncCalls },
			next: { moved: next.before > warm.after, source: next.sources[0], syncCalls: next.syncCalls },
			settled: { moved: settled.before !== next.after, syncCalls: settled.syncCalls },
		}).toEqual({
			// The push subscription, the availability batch, and the entry of the provider the batch lacks.
			cold: { syncCalls: 3 },
			warm: { moved: false, syncCalls: 0 },
			// One refetch of the batch.
			next: { moved: true, source: "api_key", syncCalls: 1 },
			settled: { moved: false, syncCalls: 0 },
		});
	});

	it("moves after main sets or removes a runtime key, and the worker reads the key's new state", async () => {
		// If this regresses, a worker answers from a runtime key main has set or removed since it last read.
		await turn();
		const warm = await turn();
		storage.keys.setRuntime(RUNTIME, "main-runtime-key");
		const afterSet = await turn();
		storage.keys.removeRuntime(RUNTIME);
		const afterRemove = await turn();

		expect({
			afterSet: { moved: afterSet.before > warm.after, source: afterSet.sources[1], syncCalls: afterSet.syncCalls },
			afterRemove: {
				moved: afterRemove.before > afterSet.after,
				source: afterRemove.sources[1],
				syncCalls: afterRemove.syncCalls,
			},
		}).toEqual({
			afterSet: { moved: true, source: "runtime", syncCalls: 1 },
			afterRemove: { moved: true, source: undefined, syncCalls: 1 },
		});
	});

	it("moves at once when the worker sets or removes a runtime key, before main answers", async () => {
		// If this regresses, a reader on the worker keeps an answer past the worker's own key write.
		await turn();
		const mainBefore = storage.revision;
		const set = await probe.runtimeKey(RUNTIME, "worker-runtime-key");
		const afterSet = await turn();
		const removed = await probe.runtimeKey(RUNTIME, undefined);
		const afterRemove = await turn();

		expect({
			set: { movedAtOnce: set.after > set.before, source: afterSet.sources[1] },
			removed: { movedAtOnce: removed.after > removed.before, source: afterRemove.sources[1] },
			// The worker's write reached main before the probe's reply did.
			mainMoved: storage.revision > mainBefore,
		}).toEqual({
			set: { movedAtOnce: true, source: "runtime" },
			removed: { movedAtOnce: true, source: undefined },
			mainMoved: true,
		});
	});
});
