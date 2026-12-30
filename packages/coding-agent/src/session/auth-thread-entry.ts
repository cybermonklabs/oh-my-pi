/**
 * The auth thread (a Bun worker started by `./auth-thread-host`).
 *
 * It opens the process's one credential store with the inputs `discoverAuthStorage` uses (`./auth-broker-config`),
 * and serves one `RpcLink` per client: main's, and one per subagent worker, each over a `MessageChannel` of its own
 * (`./auth-thread-protocol`). The store handle, `SessionAffinity`, `CredentialBlocks`, the round-robin selector, the
 * usage cache and the one `OAuthRefresher` with its per-credential single-flight all live here, so a key lookup from
 * a subagent never waits for main's event loop.
 *
 * It owns coding-agent's `!command` cache too: it installs `resolveConfigValue` itself (`ownsResolver`), so a
 * client's `keys.setResolver` is dropped and no key lookup calls back into a client.
 *
 * Its links take `syncReplies` only: the thread never calls a client synchronously, so no wait can deadlock. Its own
 * fatal path sets the shared death word and wakes every client's synchronous wait before the thread ends; main then
 * ends the process (see the host).
 */
import "../thread/worker-log-install";
import { parentPort } from "node:worker_threads";
import type { AuthStorage } from "@oh-my-pi/pi-ai";
import { openAuthCredentialStore } from "@oh-my-pi/pi-ai/auth-broker";
import { registerOAuthProvider, unregisterOAuthProvider, unregisterOAuthProviders } from "@oh-my-pi/pi-ai/oauth";
import { installGlobalProxyFetch } from "@oh-my-pi/pi-ai/utils/proxy";
import { logger, postmortem } from "@oh-my-pi/pi-utils";
import { adoptProjectDir } from "@oh-my-pi/pi-utils/dirs";
import { consumeWorkerInbox } from "@oh-my-pi/pi-utils/worker-host";
import { invalidateAllCommandConfigs, invalidateCommandConfig } from "../config/resolve-config-value";
import { type RpcFrame, RpcLink } from "../thread/rpc";
import { AUTH_STORAGE_KIND, type AuthStorageProtocol } from "../thread/services/auth-protocol";
import { AuthClientState, registerAuthErrors, serveAuthStorage } from "../thread/services/auth-serve";
import { discoverAuthStorage } from "./auth-broker-config";
import {
	type AuthClientApi,
	type AuthClientClosed,
	type AuthExitOutcome,
	type AuthInputBatch,
	type AuthInputOp,
	type AuthServerApi,
	type AuthServerEnds,
	type AuthThreadInit,
	type AuthThreadReady,
	type WireAuthBrokerConfig,
	type WireCustomOAuthProvider,
} from "./auth-thread-protocol";

// Before the broker opens or usage composes: a worker selector returns before the CLI's network bootstrap, and the
// broker client captures its `fetch` in its constructor (reader item 2, third bullet).
installGlobalProxyFetch();
registerAuthErrors();

if (!parentPort) throw new Error("auth-thread-entry: missing parentPort");
const port = parentPort;

type ServerLink = RpcLink<AuthServerApi, AuthClientApi>;

/**
 * The lookups a client sends with an asynchronous `call`, which the thread holds until it applied the revision that
 * client expects. Every other member answers at once: a synchronous handler may not return a promise.
 */
const REVISION_GATED: ReadonlySet<string> = new Set([
	"keys.get",
	"keys.getWithCredential",
	"keys.prefetchUsage",
	"oauth.access",
	"oauth.accessAll",
	"oauth.accessById",
	"oauth.refresh",
]);

interface Peer {
	readonly client: string;
	readonly link: ServerLink;
	readonly state: AuthClientState;
	/** The revision this client said it reads at ({@link AuthServerApi.expectRevision}). */
	expected: number;
}

let death: Int32Array | undefined;
let storage: AuthStorage | undefined;
let agentDir = "";
const peers = new Map<string, Peer>();
const pendingClients: AuthServerEnds[] = [];
/** The last {@link AuthInputBatch} this thread applied; a gated lookup waits for the revision its client expects. */
let appliedRevision = 0;
/** Woken every time {@link appliedRevision} grows. */
let revisionWaiters = new Set<() => void>();
/** Set while {@link AuthServerApi.shutdown} runs: no new lookup is admitted. */
let closing = false;

/** Set the death word, which every client's sync wait reads on each slice of its wait; this thread's fatal path. */
function declareDead(reason: unknown): void {
	if (death) Atomics.store(death, 0, 1);
	logger.error("Auth thread failed", { err: reason });
}

globalThis.addEventListener("error", event => {
	declareDead(event instanceof ErrorEvent ? (event.error ?? event.message) : event);
});
// `process`'s event, not the global scope's `unhandledrejection`, which Bun never sends in a worker. As main treats
// one (`postmortem`'s own handler), a rejection of a cleanup that was expected to lose its race is a warning; any
// other is a credential-store fault: rethrown, it reaches the `error` listener above, which sets the death word, and
// the thread ends loudly (main ends the process).
process.on("unhandledRejection", reason => {
	if (postmortem.isExpectedCleanupError(reason)) {
		logger.warn("Auth thread: ignoring an expected cleanup rejection", { err: reason });
		return;
	}
	throw reason;
});

/** Resolves once this thread applied `revision` (at once when it already has). */
function atRevision(revision: number): Promise<void> | undefined {
	if (revision <= appliedRevision) return undefined;
	const { promise, resolve } = Promise.withResolvers<void>();
	const wake = (): void => {
		if (revision <= appliedRevision) resolve();
		else revisionWaiters.add(wake);
	};
	revisionWaiters.add(wake);
	return promise;
}

function wakeRevisionWaiters(): void {
	const waiters = revisionWaiters;
	revisionWaiters = new Set();
	for (const wake of waiters) wake();
}

/** The store, or the error a call gets before it opened (the host rejects startup, so this is a late client). */
function store(): AuthStorage {
	if (!storage) throw new Error("auth thread: the credential store is not open");
	return storage;
}

/** A custom OAuth provider as the thread registers it: its data, and main's hooks as remote calls (decision 2). */
function toOAuthProvider(wire: WireCustomOAuthProvider): Parameters<typeof registerOAuthProvider>[0] {
	return wire as unknown as Parameters<typeof registerOAuthProvider>[0];
}

/** Apply one operation of main's batch, in the order main made it. */
async function applyOp(op: AuthInputOp): Promise<void> {
	const s = store();
	switch (op.kind) {
		case "keys.setRuntime":
			s.keys.setRuntime(...op.args);
			return;
		case "keys.removeRuntime":
			s.keys.removeRuntime(...op.args);
			return;
		case "keys.setConfig":
			s.keys.setConfig(...op.args);
			return;
		case "keys.removeConfig":
			s.keys.removeConfig(...op.args);
			return;
		case "keys.clearConfig":
			s.keys.clearConfig();
			return;
		case "env.set":
			if (op.value === undefined) delete process.env[op.name];
			else process.env[op.name] = op.value;
			return;
		case "env.projectDir":
			// Main already moved the process there: this realm only records it (`adoptProjectDir`).
			adoptProjectDir(op.dir);
			return;
		case "oauth.register":
			registerOAuthProvider(toOAuthProvider(op.provider));
			return;
		case "oauth.unregister":
			unregisterOAuthProviders(op.sourceId);
			return;
		case "oauth.unregisterId":
			unregisterOAuthProvider(op.id);
			return;
		case "command.invalidate":
			invalidateCommandConfig(op.config);
			return;
		case "command.invalidateAll":
			invalidateAllCommandConfigs();
			return;
	}
}

/**
 * Main's next ordered change of what it owns, applied as one revision: a models.yml reload's `clearConfig()` and the
 * keys it restores are in one batch, so no held lookup sees the empty window between them (reader fix 8).
 */
async function applyInputs(batch: AuthInputBatch): Promise<void> {
	for (const op of batch.ops) await applyOp(op);
	appliedRevision = Math.max(appliedRevision, batch.revision);
	wakeRevisionWaiters();
}

/** The serve table with each asynchronous lookup held until this client's expected revision is applied. */
function gatedServe(peer: Peer): Record<string, (...args: never[]) => unknown> {
	const table = serveAuthStorage(peer.state, {
		// The thread's own `SessionAffinity` always has `permitsIdentity`; a store without it fails closed.
		permitsIdentity: (sessions, provider, sessionId, identityKey) =>
			sessions.permitsIdentity?.(provider, sessionId, identityKey) ?? false,
		// The thread installed coding-agent's `!command` resolver with its cache and backoff (reader fix 3).
		ownsResolver: true,
	}) as unknown as Record<string, (...args: never[]) => unknown>;
	const gated: Record<string, (...args: never[]) => unknown> = {};
	for (const [name, handler] of Object.entries(table)) {
		gated[name] = REVISION_GATED.has(name)
			? async (...args: never[]) => {
					if (closing) throw new Error("auth thread: the process is ending; no new lookup is admitted");
					await atRevision(peer.expected);
					return await (handler as (...a: never[]) => unknown)(...args);
				}
			: handler;
	}
	return gated;
}

function addPeer(ends: AuthServerEnds): void {
	let frames: ((frame: RpcFrame) => void) | undefined;
	ends.framePort.on("message", (data: unknown) => frames?.(data as RpcFrame));
	const link: ServerLink = new RpcLink(
		{
			send: frame => ends.framePort.postMessage(frame),
			listen: handler => {
				frames = handler;
				return () => {
					if (frames === handler) frames = undefined;
				};
			},
		},
		{
			name: `auth↔${ends.client}`,
			// `syncReplies` only: the thread answers a client's synchronous call and never makes one (reader item 3).
			syncReplies: { port: ends.replyPort, counter: new Int32Array(ends.counter) },
		},
	);
	const peer: Peer = { client: ends.client, link, state: new AuthClientState(), expected: 0 };
	link.exportClass<AuthStorage, AuthStorageProtocol>(
		AUTH_STORAGE_KIND,
		(value): value is AuthStorage => value === storage,
		gatedServe(peer) as never,
	);
	link.handle("storage", () => store());
	link.handle("ping", (nonce: number) => nonce);
	link.onNotify("expectRevision", (revision: number) => {
		peer.expected = Math.max(peer.expected, revision);
	});
	link.handle("invalidateCommand", (config: string) => invalidateCommandConfig(config));
	link.handle("invalidateAllCommands", () => invalidateAllCommandConfigs());
	if (ends.owner) {
		link.handle("applyInputs", (batch: AuthInputBatch) => applyInputs(batch));
		link.handle("replaceBroker", (config: WireAuthBrokerConfig | undefined) => replaceBroker(config));
		link.handle("setAccountPolicies", (config: unknown) => store().setAccountPolicies(config as never));
		link.handle("shutdown", (boundMs: number) => shutdown(boundMs));
	}
	peers.set(ends.client, peer);
}

/**
 * The broker settings changed: open the new store, let its pool load, and swap it in. It resolves only once the new
 * pool is loaded, so main applies the account policies against that pool and not the one before (reader fix 4).
 */
async function replaceBroker(config: WireAuthBrokerConfig | undefined): Promise<void> {
	const s = store();
	const { store: next, sourceLabel } = await openAuthCredentialStore({
		brokerConfig: config ? { url: config.url, token: config.token } : null,
		agentDir,
	});
	await s.replaceStore(next, { sourceLabel });
	logger.info("Auth credential store switched after broker settings change", { source: sourceLabel });
}

/** Bounded wait: `true` when `work` settled first and resolved, `false` on rejection or at the bound. */
async function within(work: Promise<unknown>, boundMs: number): Promise<boolean> {
	const { promise: bound, resolve } = Promise.withResolvers<boolean>();
	const timer = setTimeout(() => resolve(false), boundMs);
	try {
		return await Promise.race([
			work.then(
				() => true,
				() => false,
			),
			bound,
		]);
	} finally {
		clearTimeout(timer);
	}
}

/**
 * Main's exit coordinator: stop admitting lookups, drain the refresher's saves and the broker's cache writes, and
 * acknowledge. `AuthStorage.close()` starts the refresh drain and keeps the store open until it saved.
 */
async function shutdown(boundMs: number): Promise<AuthExitOutcome> {
	closing = true;
	wakeRevisionWaiters();
	const s = storage;
	if (!s) return { drained: true, brokerWritten: true };
	for (const [client] of peers) if (client !== "main") closePeer(client);
	const closed = Promise.resolve(s.close() as unknown);
	const drained = await within(closed, boundMs);
	return { drained, brokerWritten: drained };
}

/** The client's thread ended: admit nothing more from it, then give back its leases and subscriptions. */
function closePeer(client: string): void {
	const peer = peers.get(client);
	if (!peer) return;
	peers.delete(client);
	peer.link.close(`client ${client} closed`);
	peer.state.release();
}

async function open(init: AuthThreadInit): Promise<void> {
	death = new Int32Array(init.death);
	const options = init.options;
	agentDir = options.agentDir;
	let ready: AuthThreadReady;
	try {
		// Main's environment at this moment; later auth-relevant assignments arrive as `env.set` operations, because
		// a Bun worker does not see a variable main sets after it spawned (reader fix 1).
		for (const [name, value] of Object.entries(options.env)) if (value !== undefined) process.env[name] = value;
		// Main's project directory, recorded in this realm only: a `process.chdir` here would move main too, and could
		// land after a `setProjectDir` main made while this thread was starting.
		adoptProjectDir(options.projectDir);
		// Custom OAuth providers arrive as `oauth.register` operations on main's link: see `AuthThreadOpenOptions`.
		// `discoverAuthStorage` resolves the broker here, with coding-agent's `resolveConfigValue`: a `!command` or
		// `$env` broker token resolves in the realm that owns the command cache.
		storage = await discoverAuthStorage(agentDir, {
			accountPolicies: options.accountPolicies as never,
			cachePath: options.cachePath,
			sourceLabel: options.sourceLabel,
			authStorageOptions: { defaultReservePct: options.defaultReservePct },
		});
		ready = { type: "auth-thread-ready", sourceLabel: options.sourceLabel ?? "" };
	} catch (err) {
		const error = err instanceof Error ? err : new Error(String(err));
		const code = "code" in error ? error.code : undefined;
		// The name is the class: the host rebuilds the auth error with `registerAuthErrors`' factory, so the broker
		// diagnostic's `instanceof AuthBrokerError` and `instanceof MissingApiKeyError` still answer (reader item 5).
		ready = {
			type: "auth-thread-failed",
			error: { name: error.name, message: error.message, code: typeof code === "string" ? code : undefined },
		};
	}
	if (storage) for (const ends of pendingClients.splice(0)) addPeer(ends);
	port.postMessage(ready);
}

let started = false;
function onMessage(message: unknown): void {
	if (typeof message !== "object" || message === null) return;
	const type = Reflect.get(message, "type");
	if (!started) {
		if (type !== "auth-thread-init") return;
		started = true;
		void open(message as AuthThreadInit);
		return;
	}
	if (type === "auth-thread-client") {
		const ends = message as AuthServerEnds;
		if (storage) addPeer(ends);
		else pendingClients.push(ends);
	} else if (type === "auth-thread-client-closed") {
		closePeer((message as AuthClientClosed).client);
	}
}

const inbox = consumeWorkerInbox();
if (inbox) inbox.bind(onMessage);
else port.on("message", onMessage);
