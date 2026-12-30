/**
 * Auth bridge between the main thread and subagent workers.
 *
 * - `AuthStorage` crosses by reference: a worker receives one canonical
 *   `AuthStorage` per main instance, built over {@link RemoteAuthStorageBackend},
 *   so every namespace call runs against the main thread's state. Restriction
 *   leases and listener subscriptions a worker holds are released when it exits.
 * - `ModelRegistry` crosses by reference too, but the worker builds ONE local
 *   mirror per main registry (`ModelRegistry` `owner` option) from the same
 *   construction inputs (models.yml, model cache db, `ignoreLocalModelConfig`,
 *   settings) over the worker `AuthStorage`, then subscribes to main's runtime
 *   state: a snapshot at build, then every change batch in order (see
 *   `./model-registry-mirror`). Runtime providers main registers or drops
 *   (extensions, SDK callers) replay in the mirror — custom stream APIs stream
 *   through main, OAuth and `modifyModels` hooks run on main, runtime API keys
 *   resolve through main's `AuthStorage` — and main's in-memory discovery layer
 *   replaces the mirror's own. Discovery and refresh calls on the mirror run on
 *   main; runtime registration calls on it are dropped (worker-side extension
 *   instances repeat what the parent registered on main), so main stays the one
 *   source of truth. The mirror never installs key config into the shared
 *   `AuthStorage` and forwards `!command` cache invalidations to main.
 *   {@link prewarmModelRegistryMirror} builds and composes a mirror eagerly.
 * - The Anthropic slow-mode lane registry: the worker's process singleton takes
 *   its lanes from main's, so every thread shares one state per account.
 */
import { AuthStorage } from "@oh-my-pi/pi-ai";
import { ModelRegistry, type ModelRegistryMirrorBatch, permitsIdentityOrWarn } from "../../config/model-registry";
import {
	AnthropicSlowModeController,
	type AnthropicSlowModeHookOptions,
	AnthropicSlowModeLanes,
	anthropicSlowModeLanes,
} from "../../session/anthropic-slow-mode";
import {
	AUTH_THREAD_CLIENT_KIND,
	authInputRevision,
	authThreadLink,
	workerAuthClient,
	workerAuthClientSync,
} from "../../session/auth-thread-client";
import { authThreadHost } from "../../session/auth-thread-host";
import type { MainThreadLink, WorkerThreadLink } from "../protocol";
import type { RemoteObject, RpcServe } from "../rpc";
import type { ThreadService, WorkerPeer } from "../services";
import {
	AUTH_STORAGE_KIND,
	type AuthStorageProtocol,
	MODEL_REGISTRY_KIND,
	type ModelRegistryProtocol,
	SLOW_MODE_LANE_KIND,
	SLOW_MODE_LANES_KIND,
	type SlowModeLaneProtocol,
	type SlowModeLanesProtocol,
	type WireSlowModeHookOptions,
	type WireMirrorBatch,
} from "./auth-protocol";
import {
	invalidateRemoteAuthAvailability,
	RemoteAuthStorageBackend,
	RemoteSlowModeLane,
	RemoteSlowModeLanes,
} from "./auth-remote";
import { AuthClientState, registerAuthErrors, serveAuthStorage, settleQuietly } from "./auth-serve";
import { fromWireMirrorBatch, RemoteModelRegistryOwner, toWireMirrorBatch } from "./model-registry-mirror";
import { trackWorkerSubscription, type WireCallback } from "./support";

/** Worker function that builds, composes, and keeps its mirror of a main registry. */
type MirrorHost = WireCallback<[registry: ModelRegistry]>;

/** Boot globals of {@link authService}. */
export interface AuthServiceGlobals {
	/** Main thread's slow-mode lane registry (a {@link RemoteSlowModeLanes} on the worker). */
	readonly slowModeLanes: AnthropicSlowModeLanes;
	/** The worker hands main its mirror host at boot; {@link prewarmModelRegistryMirror} calls it. */
	readonly attachMirrorHost: (host: MirrorHost) => void;
}

/** Main-side auth state of one worker, released when it exits: what it took, and its mirror host. */
class PeerAuthState extends AuthClientState {
	readonly mirrorHost = Promise.withResolvers<MirrorHost>();

	constructor() {
		super();
		// Rejected when the worker exits before attaching; only prewarm callers observe it.
		this.mirrorHost.promise.catch(() => {});
	}

	override release(): void {
		super.release();
		this.mirrorHost.reject(new Error("Worker exited before its model registry mirror host attached"));
	}
}

const kPeerAuth = Symbol("thread.auth.peer");

/** This worker link's auth state, created on first use. */
function peerState(link: MainThreadLink): PeerAuthState {
	const existing: unknown = Reflect.get(link, kPeerAuth);
	if (existing instanceof PeerAuthState) return existing;
	const state = new PeerAuthState();
	Reflect.set(link, kPeerAuth, state);
	return state;
}

/** Rebuild a worker's slow-mode hook options; its `notify` may reject once the link closes. */
function hookOptions(wire: WireSlowModeHookOptions): AnthropicSlowModeHookOptions {
	const notify = wire.notify;
	return {
		lowPriority: () => wire.lowPriority,
		canAutoAccept: wire.canAutoAccept,
		notify: notify ? (level, message) => settleQuietly(notify(level, message)) : undefined,
	};
}

const serveSlowModeLane: RpcServe<AnthropicSlowModeController, SlowModeLaneProtocol> = {
	isActive: (lane, now) => lane.isActive(now),
	activeResetsAtSec: (lane, now) => lane.activeResetsAtSec(now),
	allowanceLeftPercent: lane => lane.allowanceLeftPercent(),
	wrapUpHintKey: (lane, lowPriority, now) => lane.wrapUpHintKey(lowPriority, now),
	status: (lane, now, lowPriority) => lane.status(now, lowPriority),
	availability: (lane, now) => lane.availability(now),
	accept: (lane, now) => lane.accept(now),
	stop: (lane, reason, now) => lane.stop(reason, now),
	reset: lane => lane.reset(),
	observe: (lane, signal, options) => lane.observe(signal, hookOptions(options)),
	onFailure: (lane, failure, options) => lane.onFailure(failure, hookOptions(options)),
};

/**
 * One mirror batch as the worker receives it, carrying the revision of main's key overrides the auth thread has
 * applied: the worker tells its own auth link to read at that revision before it applies the batch, so a lookup it
 * sends next can never resolve from an older override map (`../../session/auth-thread-protocol`).
 */
function wireBatch(registry: ModelRegistry, batch: ModelRegistryMirrorBatch): WireMirrorBatch {
	const authRevision = authInputRevision(registry.authStorage);
	return authRevision === undefined ? toWireMirrorBatch(batch) : { ...toWireMirrorBatch(batch), authRevision };
}

/** Main-side implementation of {@link ModelRegistryProtocol} for one worker. */
function serveModelRegistry(state: PeerAuthState): RpcServe<ModelRegistry, ModelRegistryProtocol> {
	return {
		mirror: (registry, listener) => {
			const { snapshot, unsubscribe } = registry.subscribeMirror(batch =>
				settleQuietly(listener(wireBatch(registry, batch))),
			);
			trackWorkerSubscription(state.subscriptions, unsubscribe);
			return {
				...registry.mirrorInputs(),
				authStorage: registry.authStorage,
				snapshot: wireBatch(registry, snapshot),
			};
		},
		invalidateCommandConfigs: (registry, provider) => registry.invalidateCommandConfigs(provider),
		suppressSelector: (registry, selector, untilMs, cause, walkOnly, routeKey) =>
			registry.suppressSelector(selector, untilMs, cause, walkOnly, routeKey),
		clearSuppressedSelectors: registry => registry.clearSuppressedSelectors(),
		commandKeyRetryAfterMs: (registry, provider) => registry.commandKeyRetryAfterMs(provider),
		refresh: (registry, strategy, options) => registry.refresh(strategy, options),
		refreshProvider: (registry, providerId, strategy, options) =>
			registry.refreshProvider(providerId, strategy, options),
		refreshDiscoverableProviders: (registry, providerIds, strategy) =>
			registry.refreshDiscoverableProviders(providerIds, strategy),
		refreshRuntimeProviders: (registry, strategy) => registry.refreshRuntimeProviders(strategy),
		hydrateCredentialScopedModelCaches: registry => registry.hydrateCredentialScopedModelCaches(),
		reapplyModelPolicies: registry => registry.reapplyModelPolicies(),
		refreshInBackground: (registry, strategy) => registry.refreshInBackground(strategy),
		isBackgroundRefreshPending: registry => registry.isBackgroundRefreshPending(),
		awaitBackgroundRefresh: registry => registry.awaitBackgroundRefresh(),
		refreshIfStale: registry => registry.refreshIfStale(),
		awaitInitialBackgroundRefresh: (registry, signal) => registry.awaitInitialBackgroundRefresh(signal),
	};
}

/** Worker side: read at the revision this batch carries before applying it (see {@link wireBatch}). */
function applyAuthRevision(batch: WireMirrorBatch): void {
	const revision = batch.authRevision;
	if (revision === undefined) return;
	const client = workerAuthClientSync();
	if (client) authThreadLink(client)?.notify("expectRevision", revision);
}

/** Build the worker's mirror of a main-thread registry; see the module doc. */
function mirrorModelRegistry(remote: RemoteObject<ModelRegistryProtocol>): ModelRegistry {
	// Batches arrive as later link messages, never during this synchronous build, so `registry` exists by then.
	const wire = remote.callSync("mirror", batch => {
		applyAuthRevision(batch);
		registry.applyMirrorBatch(fromWireMirrorBatch(batch));
		// Key config (models.yml `apiKey`, runtime providers) changes with the batches.
		invalidateRemoteAuthAvailability(registry.authStorage);
	});
	const registry = new ModelRegistry(wire.authStorage, wire.modelsPath, {
		ignoreLocalModelConfig: wire.ignoreLocalModelConfig,
		cacheDbPath: wire.cacheDbPath,
		settings: wire.settings,
		owner: new RemoteModelRegistryOwner(remote),
	});
	applyAuthRevision(wire.snapshot);
	registry.applyMirrorBatch(fromWireMirrorBatch(wire.snapshot));
	return registry;
}

/** Worker side: mirrors built by {@link prewarmModelRegistryMirror}, kept for the worker's life. */
const prewarmedMirrors = new Set<ModelRegistry>();

/**
 * Build worker `peer`'s mirror of `registry` now and compose its catalog
 * (`getAll`, `getAvailable`), so the first subagent session there finds it
 * warm. The mirror stays alive for the worker's life. Resolves once done;
 * rejects when the worker exits first.
 */
export async function prewarmModelRegistryMirror(peer: WorkerPeer, registry: ModelRegistry): Promise<void> {
	const host = await peerState(peer.link).mirrorHost.promise;
	await host(registry);
}

function isAuthServiceGlobals(
	value: unknown,
): value is { slowModeLanes: unknown; attachMirrorHost: (host: MirrorHost) => unknown } {
	return (
		typeof value === "object" &&
		value !== null &&
		"slowModeLanes" in value &&
		typeof Reflect.get(value, "attachMirrorHost") === "function"
	);
}

/** Auth, model registry, and slow-mode lane bridging for subagent workers. */
export const authService: ThreadService = {
	name: "auth",

	installMain(peer: WorkerPeer): void {
		registerAuthErrors();
		const link = peer.link;
		// Main's own `AuthStorage` is a client of the auth thread: a worker that receives it (the mirror wire's
		// `authStorage`, or any other argument) must use its own direct client of that thread, not a proxy back to
		// main. Any other instance keeps the exported-class path below, which serves main's own store.
		const threadClient = authThreadHost()?.main;
		if (threadClient) {
			link.codec<AuthStorage>({
				kind: AUTH_THREAD_CLIENT_KIND,
				is: (value): value is AuthStorage => value === threadClient,
				encode: () => 0,
				// Main never receives this tag: the worker holds no auth thread client main does not know.
				decode: () => undefined,
			});
		}
		link.exportClass<AuthStorage, AuthStorageProtocol>(
			AUTH_STORAGE_KIND,
			(value): value is AuthStorage => value instanceof AuthStorage,
			serveAuthStorage(peerState(link), { permitsIdentity: permitsIdentityOrWarn }),
		);
		link.exportClass<ModelRegistry, ModelRegistryProtocol>(
			MODEL_REGISTRY_KIND,
			(value): value is ModelRegistry => value instanceof ModelRegistry,
			serveModelRegistry(peerState(link)),
		);
		link.exportClass<AnthropicSlowModeLanes, SlowModeLanesProtocol>(
			SLOW_MODE_LANES_KIND,
			(value): value is AnthropicSlowModeLanes => value instanceof AnthropicSlowModeLanes,
			{ lane: (lanes, key) => lanes.lane(key) },
		);
		link.exportClass<AnthropicSlowModeController, SlowModeLaneProtocol>(
			SLOW_MODE_LANE_KIND,
			(value): value is AnthropicSlowModeController => value instanceof AnthropicSlowModeController,
			serveSlowModeLane,
		);
	},

	globals(peer: WorkerPeer): AuthServiceGlobals {
		const state = peerState(peer.link);
		return { slowModeLanes: anthropicSlowModeLanes, attachMirrorHost: host => state.mirrorHost.resolve(host) };
	},

	onWorkerExit(peer: WorkerPeer): void {
		peerState(peer.link).release();
	},

	installWorker(link: WorkerThreadLink): void {
		registerAuthErrors();
		link.importClass<AuthStorage, AuthStorageProtocol>(
			AUTH_STORAGE_KIND,
			remote => new AuthStorage(new RemoteAuthStorageBackend(remote)),
		);
		link.importClass<ModelRegistry, ModelRegistryProtocol>(MODEL_REGISTRY_KIND, mirrorModelRegistry);
		link.importClass<RemoteSlowModeLanes, SlowModeLanesProtocol>(
			SLOW_MODE_LANES_KIND,
			remote => new RemoteSlowModeLanes(remote),
		);
		link.importClass<RemoteSlowModeLane, SlowModeLaneProtocol>(
			SLOW_MODE_LANE_KIND,
			remote => new RemoteSlowModeLane(remote),
		);
		link.codec<AuthStorage>({
			kind: AUTH_THREAD_CLIENT_KIND,
			// A worker never sends its own auth thread client to main; it only decodes main's.
			is: (_value): _value is AuthStorage => false,
			encode: () => 0,
			decode: () => workerAuthClientSync(),
		});
	},

	async boot(globals: unknown): Promise<void> {
		// The codec above decodes main's auth thread client synchronously: this worker's own client of that thread
		// must exist before any frame carrying it arrives, and boot is the first call that may carry one.
		await workerAuthClient();
		if (!isAuthServiceGlobals(globals) || !(globals.slowModeLanes instanceof RemoteSlowModeLanes)) {
			throw new Error("auth service: boot globals lack the main thread's slow-mode lanes");
		}
		const lanes = globals.slowModeLanes;
		anthropicSlowModeLanes.useLaneSource(key => lanes.lane(key));
		const host: MirrorHost = registry => {
			// Decoding `registry` built the mirror; composing the catalog now keeps first use cheap.
			prewarmedMirrors.add(registry);
			registry.getAll("all");
			registry.getAvailable("all");
		};
		settleQuietly(globals.attachMirrorHost(host));
	},
};
