/**
 * Messages and RPC tables between the auth thread (`./auth-thread-entry`) and its clients (main's and one per
 * subagent worker).
 *
 * One auth thread owns the process's one credential store: the store handle, `SessionAffinity`, `CredentialBlocks`,
 * the round-robin `CredentialSelector`, the `UsageCache` and the one `OAuthRefresher` with its per-credential
 * single-flight. Every thread that looks a key up is a client over a `MessageChannel` of its own
 * ({@link AuthClientEnds}), so a subagent's `keys.getWithCredential` never waits for main's event loop. The auth
 * thread never calls a client synchronously (its links take `syncReplies` only), so no wait can deadlock.
 *
 * What main still owns reaches the thread as ordered data on main's link, one acknowledged revision at a time
 * ({@link AuthInputBatch}): key overrides, main's auth-relevant environment and project directory, and the custom
 * OAuth providers an extension registered. A client that must not read past a revision says so first
 * ({@link AuthServerApi.expectRevision}); the thread holds that client's later lookups until it applied it.
 */
import type { AuthStorageProtocol } from "../thread/services/auth-protocol";
import type { RpcMethod } from "../thread/rpc";

/** The argument list of one {@link AuthStorageProtocol} member, reused by the input operations below. */
type ProtocolArgs<K extends keyof AuthStorageProtocol> = AuthStorageProtocol[K]["args"];

/**
 * What the auth thread needs to open the one store: `discoverAuthStorage`'s inputs (`../sdk`, and
 * `discoverAuthStorage` in pi-ai). The thread resolves the broker configuration itself from `agentDir` with
 * coding-agent's `resolveConfigValue`, which it installs, so a `!command` or `$env` broker token resolves there.
 *
 * A caller who supplies a live `accountPool` object keeps the store on its own thread (the pool cannot cross), as
 * every SDK caller that passes its own `AuthStorage` does.
 */
export interface AuthThreadOpenOptions {
	readonly agentDir: string;
	/** Effective `auth.accountPolicies` (`loadEffectiveAuthAccountPolicyConfig` on main, which reads the settings). */
	readonly accountPolicies?: unknown;
	/** Effective `retry.usageReservePct`. */
	readonly defaultReservePct?: number;
	readonly sourceLabel?: string;
	readonly cachePath?: string;
	/**
	 * Main's environment at the moment the thread starts. A Bun worker does not see a variable main assigns after
	 * it spawned, and main does assign one (`Bun.env.EXA_API_KEY`, `../sdk`), so later assignments arrive as
	 * {@link AuthInputOp} entries before the lookup that depends on them.
	 */
	readonly env: Readonly<Record<string, string | undefined>>;
	/**
	 * `getProjectDir()` on main: where a `!command` key runs. Every later `setProjectDir` sends an `env.projectDir`
	 * operation, held while the thread starts and sent as main's first revision (`./auth-thread-host`).
	 */
	readonly projectDir: string;
	/**
	 * No provider list here: a custom provider carries its hooks as functions, which `postMessage` cannot clone.
	 * Main registers the providers it already has as `oauth.register` operations once its link is up
	 * ({@link AuthInputOp}), where the codec exports each hook as a call back to main.
	 */
}

/**
 * A custom OAuth provider an extension registered on main (`registerOAuthProvider`), as the thread holds it: its
 * identity as data, and its optional hooks as remote functions back to main. Only this provider's lookups wait for
 * main, and only while one of its hooks runs; every built-in provider, stored key, env key, models.yml key and
 * `!command` key is answered on the thread.
 */
export interface WireCustomOAuthProvider {
	readonly id: string;
	readonly sourceId: string;
	readonly name: string;
	/** Where a login writes the credential; it decides the store row, so it crosses as data. */
	readonly storeCredentialsAs?: string;
	readonly authorizeUrl?: string;
	readonly tokenUrl?: string;
	readonly clientId?: string;
	readonly scopes?: readonly string[];
	/** `getApiKey(credentials)`: the bearer. Awaited by the cascade (`packages/ai/src/auth/select.ts`). */
	readonly getApiKey?: (credentials: unknown) => Promise<string | undefined> | string | undefined;
	/** `refreshToken(credential)`: the extension's own refresh, used instead of the built-in refresher. */
	readonly refreshToken?: (credential: unknown) => Promise<unknown>;
	readonly pauseReason?: (provider: string) => Promise<string | undefined> | string | undefined;
}

/** One step of an {@link AuthInputBatch}, in the order main made it. */
export type AuthInputOp =
	| { readonly kind: "keys.setRuntime"; readonly args: ProtocolArgs<"keys.setRuntime"> }
	| { readonly kind: "keys.removeRuntime"; readonly args: ProtocolArgs<"keys.removeRuntime"> }
	| { readonly kind: "keys.setConfig"; readonly args: ProtocolArgs<"keys.setConfig"> }
	| { readonly kind: "keys.removeConfig"; readonly args: ProtocolArgs<"keys.removeConfig"> }
	| { readonly kind: "keys.clearConfig" }
	/** One environment variable main assigned after the thread started (`undefined` deletes it). */
	| { readonly kind: "env.set"; readonly name: string; readonly value: string | undefined }
	/** `setProjectDir` on main: where a `!command` key runs from now on. */
	| { readonly kind: "env.projectDir"; readonly dir: string }
	| { readonly kind: "oauth.register"; readonly provider: WireCustomOAuthProvider }
	/** Every custom provider of one extension source went away (`unregisterOAuthProviders`). */
	| { readonly kind: "oauth.unregister"; readonly sourceId: string }
	/** One custom provider went away (`unregisterOAuthProvider`), e.g. a models.yml provider that was removed. */
	| { readonly kind: "oauth.unregisterId"; readonly id: string }
	/** A `!command` key configuration whose cached result main (or a worker) dropped. */
	| { readonly kind: "command.invalidate"; readonly config: string }
	| { readonly kind: "command.invalidateAll" };

/**
 * One acknowledged change of everything main owns. Main batches the operations of one microtask into one batch and
 * flushes it before any lookup it sends; the batch's `revision` is what a worker's mirror batch carries, and what
 * the worker gives {@link AuthServerApi.expectRevision} before its next lookup.
 *
 * A models.yml reload calls `keys.clearConfig()` before it restores the keys. Both are in one batch, so no lookup
 * ever resolves from the empty window between them (reader fix 8).
 */
export interface AuthInputBatch {
	readonly revision: number;
	readonly ops: readonly AuthInputOp[];
}

/**
 * One client's ends of its auth link: frames go both ways on `framePort`; the auth thread posts sync replies to
 * `replyPort` and bumps `counter` (index 0) after each; `death` (shared by every client) reads non-zero once the
 * auth thread is dead.
 */
export interface AuthClientEnds {
	readonly framePort: MessagePort;
	readonly replyPort: MessagePort;
	readonly counter: SharedArrayBuffer;
	readonly death: SharedArrayBuffer;
	/** A label for logs, e.g. `main` or `w3`. */
	readonly client: string;
}

/** The auth thread's ends of one client's link (see {@link AuthClientEnds}). */
export interface AuthServerEnds {
	readonly type: "auth-thread-client";
	readonly client: string;
	readonly framePort: MessagePort;
	readonly replyPort: MessagePort;
	readonly counter: SharedArrayBuffer;
	/** Main's client alone sends {@link AuthInputBatch} and the broker swap. */
	readonly owner: boolean;
}

/** Raw first message main posts to the auth thread. */
export interface AuthThreadInit {
	readonly type: "auth-thread-init";
	readonly options: AuthThreadOpenOptions;
	/** Set non-zero by the auth thread on its own fatal error path, and by the host on `error` or `close`. */
	readonly death: SharedArrayBuffer;
}

/**
 * Raw message the auth thread posts once the store is open (or failed to open). A failure keeps the auth error's
 * own class name so the host rebuilds it with {@link registerAuthErrors}' factory: the broker's startup diagnostic
 * reads `instanceof AuthBrokerError` and `instanceof MissingApiKeyError` (reader item 5).
 */
export type AuthThreadReady =
	| { readonly type: "auth-thread-ready"; readonly sourceLabel: string }
	| {
			readonly type: "auth-thread-failed";
			readonly error: { readonly name: string; readonly message: string; readonly code?: string };
	  };

/** Raw message main posts to tell the auth thread a client is gone (its worker ended). */
export interface AuthClientClosed {
	readonly type: "auth-thread-client-closed";
	readonly client: string;
}

/**
 * The broker configuration main resolved after a settings change (`./auth-broker-config`), in the shape
 * `openAuthCredentialStore` takes (`AuthBrokerClientConfig`); `undefined` means no broker, which opens the local
 * SQLite store.
 */
export interface WireAuthBrokerConfig {
	readonly url: string;
	readonly token: string;
}

/** What the auth thread serves to each client, beside the exported `AuthStorage` itself. */
export type AuthServerApi = {
	/** This thread's one `AuthStorage`, exported under `AUTH_STORAGE_KIND`; the client wraps it in its own. */
	storage: RpcMethod<[], unknown>;
	/**
	 * Main's next ordered change of the inputs it owns. Resolves once the thread applied every operation, so main
	 * can publish the matching model configuration (and a mirror batch) only after the thread agrees.
	 */
	applyInputs: RpcMethod<[batch: AuthInputBatch], void>;
	/**
	 * This client reads nothing older than `revision`: the thread holds its later asynchronous lookups until it
	 * applied that batch. A notification, so it keeps its place among this client's own frames.
	 */
	expectRevision: RpcMethod<[revision: number], void>;
	/** The `!command` cache lives here: how long until a failed command may run again (`ApiKeyCommandError`). */
	commandRetryAfterMs: RpcMethod<[config: string], number | undefined>;
	/** Drop one cached `!command` result, or every one, before the lookup that follows (reader fix 3). */
	invalidateCommand: RpcMethod<[config: string], void>;
	invalidateAllCommands: RpcMethod<[], void>;
	/**
	 * The broker settings changed: open the new store, reload it, and swap it in. Resolves once the new pool is
	 * loaded, so main applies the account policies against that pool and not the old one (reader item 1, fix 4).
	 */
	replaceBroker: RpcMethod<[config: WireAuthBrokerConfig | undefined], void>;
	/** Effective account policies after a settings change; sent after {@link replaceBroker} resolved. */
	setAccountPolicies: RpcMethod<[config: unknown], void>;
	/**
	 * Main's exit coordinator: stop admitting work, drain the refresher's saves and the broker's cache writes, then
	 * acknowledge, within `boundMs`.
	 */
	shutdown: RpcMethod<[boundMs: number], AuthExitOutcome>;
	/** Liveness probe. */
	ping: RpcMethod<[nonce: number], number>;
};

/** What the exit coordinator's remote step did. */
export interface AuthExitOutcome {
	/** Every in-flight OAuth refresh saved its credential within the bound. */
	readonly drained: boolean;
	/** The broker's snapshot cache finished its writes within the bound. */
	readonly brokerWritten: boolean;
}

/** What clients serve the auth thread. Nothing: the thread calls no client synchronously, and asks none for data. */
export type AuthClientApi = Record<never, never>;

/** The client name main uses for its own link. */
export const AUTH_THREAD_MAIN_CLIENT = "main";

/** How long the exit coordinator waits for the thread's drain, and then for its acknowledgement. */
export const AUTH_EXIT_BOUND_MS = 10_000;

/** Knob: `OMP_AUTH_THREAD=0` keeps the credential store on main, as before the thread existed. */
export const AUTH_THREAD_ENV = "OMP_AUTH_THREAD";
