/**
 * One thread's client of the auth thread (`./auth-thread-entry`): main's, and one per subagent worker.
 *
 * The client is an ordinary `AuthStorage` over `RemoteAuthStorageBackend` — the class a subagent worker already used
 * for main's instance — now over a link to the auth thread. A key lookup therefore goes client -> auth thread ->
 * client, and main's event loop is on no part of that path.
 *
 * The link takes `sync` (this side may call synchronously) and the shared death word, so a synchronous read stops at
 * once when the auth thread dies instead of waiting for its deadline.
 */
import { AuthStorage } from "@oh-my-pi/pi-ai";
import { type RpcFrame, RpcLink } from "../thread/rpc";
import { AUTH_STORAGE_KIND, type AuthStorageProtocol } from "../thread/services/auth-protocol";
import { type AuthInputBatcher, RemoteAuthStorageBackend } from "../thread/services/auth-remote";
import { registerAuthErrors } from "../thread/services/auth-serve";
import type { AuthClientApi, AuthClientEnds, AuthInputOp, AuthServerApi } from "./auth-thread-protocol";

/** How long a client's synchronous call waits for the auth thread before it counts the thread dead. */
export const AUTH_SYNC_DEADLINE_MS = 30_000;

/** The link behind each thread-client `AuthStorage`, so its owner can send what only it may send. */
const authLinks = new WeakMap<AuthStorage, AuthThreadLink>();

export type AuthThreadLink = RpcLink<AuthClientApi, AuthServerApi>;

/**
 * Main's key overrides as one acknowledged revision: every operation of one microtask leaves in a single
 * `applyInputs`, so a worker's lookup on another port never lands between a models.yml reload's `clearConfig()`
 * and the keys it restores. Only main's client has one.
 */
class OwnerInputBatcher implements AuthInputBatcher {
	readonly #link: AuthThreadLink;
	#ops: AuthInputOp[] = [];
	#revision = 0;
	#flush: Promise<void> | undefined;

	constructor(link: AuthThreadLink) {
		this.#link = link;
	}

	/** The revision the thread has applied once the current flush resolves; a mirror batch carries it to a worker. */
	get revision(): number {
		return this.#revision;
	}

	queue(op: AuthInputOp): void {
		this.#ops.push(op);
		this.#flush ??= Promise.resolve().then(() => this.#send());
	}

	settled(): Promise<void> | undefined {
		return this.#flush;
	}

	async #send(): Promise<void> {
		const ops = this.#ops;
		this.#ops = [];
		this.#revision++;
		try {
			await this.#link.call("applyInputs", { revision: this.#revision, ops });
		} finally {
			// Operations queued while this batch was in flight leave as the next revision.
			this.#flush = this.#ops.length > 0 ? Promise.resolve().then(() => this.#send()) : undefined;
		}
	}
}

/** Main's batcher, by the `AuthStorage` it serves, for the revision a mirror batch carries. */
const inputBatchers = new WeakMap<AuthStorage, OwnerInputBatcher>();

/** The revision of main's overrides the auth thread has, or `undefined` for a storage that is not main's client. */
export function authInputRevision(storage: AuthStorage): number | undefined {
	return inputBatchers.get(storage)?.revision;
}

/**
 * Queue one input operation main owns in the same revision stream as its key overrides, so it reaches the auth
 * thread before the lookup that depends on it. Returns false when `storage` is not main's auth thread client (the
 * store is on main's own thread, and nothing has to cross).
 */
export function queueAuthInput(storage: AuthStorage, op: AuthInputOp): boolean {
	const batcher = inputBatchers.get(storage);
	if (!batcher) return false;
	batcher.queue(op);
	return true;
}

/**
 * Build this thread's client of the auth thread. `onSyncFailure` is called when a synchronous call meets the death
 * word or its deadline; it returns the error the call then throws. `owner` is main's client alone: it is the one
 * that sends the key overrides, as one acknowledged revision.
 */
export async function connectAuthClient(
	ends: AuthClientEnds,
	onSyncFailure?: (error: Error) => Error,
	owner = false,
): Promise<AuthStorage> {
	registerAuthErrors();
	let frames: ((frame: RpcFrame) => void) | undefined;
	ends.framePort.addEventListener("message", event => frames?.((event as MessageEvent).data as RpcFrame));
	ends.framePort.start();
	const link: AuthThreadLink = new RpcLink(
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
			name: `${ends.client}↔auth`,
			sync: { port: ends.replyPort, counter: new Int32Array(ends.counter) },
			syncTimeoutMs: AUTH_SYNC_DEADLINE_MS,
			death: new Int32Array(ends.death),
			onSyncFailure,
		},
	);
	const batcher = owner ? new OwnerInputBatcher(link) : undefined;
	link.importClass<AuthStorage, AuthStorageProtocol>(
		AUTH_STORAGE_KIND,
		remote => new AuthStorage(new RemoteAuthStorageBackend(remote, batcher)),
	);
	const storage = (await link.call("storage")) as AuthStorage;
	authLinks.set(storage, link);
	if (batcher) inputBatchers.set(storage, batcher);
	return storage;
}

/** The link behind a thread-client `AuthStorage`, or `undefined` for a storage that owns its credential store. */
export function authThreadLink(storage: AuthStorage): AuthThreadLink | undefined {
	return authLinks.get(storage);
}

/** Wire tag of main's auth thread client: the worker decodes it to its own client of the same thread. */
export const AUTH_THREAD_CLIENT_KIND = "auth-thread.client";

/** This worker's client, while it is being built and once it is ready (set by `../thread/subagent-worker-entry`). */
let workerClient: Promise<AuthStorage> | undefined;
/** The same client once it resolved: a codec's `decode` is synchronous and cannot await it. */
let readyClient: AuthStorage | undefined;

/** The subagent worker's own client of the auth thread; `undefined` when main kept the store on its own thread. */
export function workerAuthClient(): Promise<AuthStorage> | undefined {
	return workerClient;
}

/** The worker's client once it is built, for a synchronous decode; `undefined` before that and when there is none. */
export function workerAuthClientSync(): AuthStorage | undefined {
	return readyClient;
}

/** Called once, at worker boot, with the client the worker's init ends build. */
export function setWorkerAuthClient(client: Promise<AuthStorage>): void {
	workerClient = client;
	void client.then(
		storage => {
			readyClient = storage;
		},
		() => {},
	);
}
