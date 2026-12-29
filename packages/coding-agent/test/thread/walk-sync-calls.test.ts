/**
 * A route walk (`TurnRecovery.routeCandidates`) on a worker thread makes no synchronous call to main that the base
 * (987883ed) does not make, counted per turn (design note findings 3, 4, 6 and 15). The worker holds what a subagent
 * session holds: a mirror of main's registry over a remote AuthStorage, and a settings mirror whose agent storage is
 * main's. Each walk runs at its own turn boundary (a macrotask), as a session walks once per turn.
 */
import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { MessageChannel } from "node:worker_threads";
import { AuthStorage } from "@oh-my-pi/pi-ai";
import { TempDir } from "@oh-my-pi/pi-utils";
import { ModelRegistry } from "../../src/config/model-registry";
import { Settings } from "../../src/config/settings";
import { AgentStorage } from "../../src/session/agent-storage";
import type { MainThreadLink } from "../../src/thread/protocol";
import { type RpcFrame, RpcLink } from "../../src/thread/rpc";
import type { WorkerPeer } from "../../src/thread/services";
import { authService } from "../../src/thread/services/auth";
import { runtimeThreadService } from "../../src/thread/services/runtime";
import { settingsThreadService } from "../../src/thread/services/settings";
import type { WalkCase, WalkProbe } from "../fixtures/walk-sync-calls-worker";

const definition = {
	name: "Fixture",
	reasoning: false,
	input: ["text"] as ["text"],
	cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
	contextWindow: 8192,
	maxTokens: 1024,
};

const unusedOAuth = {
	name: "Unused OAuth",
	login: async () => ({ access: "a", refresh: "r", expires: Date.now() + 60_000 }),
	refreshToken: async <C>(credentials: C) => credentials,
	getApiKey: (credentials: { access: string }) => credentials.access,
};

const SERVICES = [settingsThreadService, runtimeThreadService, authService];
const TURNS = 5;

describe("a route walk on a worker thread", () => {
	let temp: TempDir;
	let authStorage: AuthStorage;
	let settings: Settings;
	let registry: ModelRegistry;
	let worker: Worker | undefined;
	let link: MainThreadLink | undefined;
	let peer: WorkerPeer | undefined;
	let probe: WalkProbe;
	/** Index 0 counts the replies main posted to the worker's synchronous calls. */
	let syncReplies: Int32Array;

	beforeEach(async () => {
		temp = await TempDir.create("@omp-walk-sync-calls-");
		authStorage = await AuthStorage.create(temp.join("auth.db"), { usageProviderResolver: () => undefined });
		settings = Settings.isolated(
			{
				"retry.fallbackChains": {
					"req-provider/req-model": ["first-provider/first-fixture", "second-provider/second-fixture"],
					"req-provider/empty-model": [],
					"req-provider/role-model": [],
				},
			},
			{ storage: await AgentStorage.open(temp.join("agent.db")) },
		);
		registry = new ModelRegistry(authStorage, temp.join("models.yml"), { settings });
		for (const [provider, ids, apiKey] of [
			["req-provider", ["req-model", "empty-model", "role-model"], "key-req"],
			["first-provider", ["first-fixture"], "key-first"],
			["second-provider", ["second-fixture"], "key-second"],
			// No key: an OAuth login (none stored) is the only credential it could have, until main stores one.
			["target-provider", ["target-fixture"], undefined],
		] as const) {
			registry.registerProvider(provider, {
				api: "openai-completions",
				baseUrl: `https://${provider}.example.invalid/v1`,
				...(apiKey ? { apiKey } : { oauth: unusedOAuth }),
				models: ids.map(id => ({ ...definition, id })),
			});
		}

		const spawned = new Worker(new URL("../fixtures/walk-sync-calls-worker.ts", import.meta.url).href, {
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
			{ name: "main↔walk-sync-calls-fixture", syncReplies: { port: channel.port1, counter: syncReplies } },
		);
		link = mainLink;
		mainLink.handle("ping", nonce => nonce);
		const workerPeer: WorkerPeer = { threadId: "w1", link: mainLink };
		peer = workerPeer;
		for (const service of SERVICES) service.installMain?.(workerPeer);
		const { promise: probed, resolve: onProbe } = Promise.withResolvers<WalkProbe>();
		const globals: Record<string, unknown> = { test: { ready: (received: WalkProbe) => onProbe(received) } };
		for (const service of SERVICES) globals[service.name] = service.globals?.(workerPeer);
		await mainLink.call("boot", globals);
		probe = await probed;
	});

	afterEach(async () => {
		link?.close("test done");
		link = undefined;
		if (peer) for (const service of SERVICES) service.onWorkerExit?.(peer, "test done");
		peer = undefined;
		await worker?.terminate();
		worker = undefined;
		authStorage.close();
		await temp.remove();
	});

	/** One walk on the worker, with the synchronous calls to main it made. */
	async function walk(): Promise<{ ids: string[]; syncCalls: number }> {
		// Main is idle in between: every reply counted here answered a call of this walk.
		const repliesBefore = Atomics.load(syncReplies, 0);
		const ids = await probe.walk();
		return { ids, syncCalls: Atomics.load(syncReplies, 0) - repliesBefore };
	}

	/** A cold walk, a walk per turn for {@link TURNS} turns, one after main stores a credential, then {@link TURNS} more. */
	async function turns(walkCase: WalkCase) {
		const remotes = await probe.open(registry, settings, walkCase);
		const cold = await walk();
		const warm: number[] = [];
		for (let turn = 0; turn < TURNS; turn++) warm.push((await walk()).syncCalls);
		// Frames to the worker are ordered: main's credential push lands before the next walk.
		await authStorage.credentials.set("target-provider", { type: "api_key", key: "target-key" });
		const afterCredential = await walk();
		const settled: number[] = [];
		for (let turn = 0; turn < TURNS; turn++) settled.push((await walk()).syncCalls);
		return {
			worker: remotes,
			ids: { cold: cold.ids, afterCredential: afterCredential.ids },
			syncCalls: { cold: cold.syncCalls, warm, afterCredential: afterCredential.syncCalls, settled },
		};
	}

	const REMOTES = { keys: "RemoteKeys", agentStorage: "RemoteAgentStorage" };

	it("a chain of two entries plus a spawn tail makes the base's synchronous calls per turn", async () => {
		// If this regresses, every turn of a subagent blocks on main for calls the base never made (findings 3, 4).
		const observed = await turns({ requested: "req-provider/req-model", tail: ["target-provider/target-fixture"] });
		expect(observed).toEqual({
			worker: REMOTES,
			ids: {
				cold: ["req-model", "first-fixture", "second-fixture"],
				afterCredential: ["req-model", "first-fixture", "second-fixture", "target-fixture"],
			},
			// The base's counts (987883ed), measured with this file.
			syncCalls: { cold: 10, warm: [1, 1, 1, 1, 1], afterCredential: 3, settled: [1, 1, 1, 1, 1] },
		});
	});

	it("an empty chain makes the base's synchronous calls per turn (finding 6)", async () => {
		// If this regresses, a model with no fallback chain costs a blocking call to main every turn.
		const observed = await turns({ requested: "req-provider/empty-model" });
		expect(observed).toEqual({
			worker: REMOTES,
			ids: { cold: ["empty-model"], afterCredential: ["empty-model"] },
			// The base's counts (987883ed), measured with this file: no call at all.
			syncCalls: { cold: 0, warm: [0, 0, 0, 0, 0], afterCredential: 0, settled: [0, 0, 0, 0, 0] },
		});
	});

	it("a session role with no configured patterns makes the base's synchronous calls per turn (finding 15)", async () => {
		// If this regresses, a session whose role has no chain costs a blocking call to main every turn.
		const observed = await turns({ requested: "req-provider/role-model", role: "subagent:no-patterns" });
		expect(observed).toEqual({
			worker: REMOTES,
			ids: { cold: ["role-model"], afterCredential: ["role-model"] },
			// The base's counts (987883ed), measured with this file: no call at all.
			syncCalls: { cold: 0, warm: [0, 0, 0, 0, 0], afterCredential: 0, settled: [0, 0, 0, 0, 0] },
		});
	});
});
