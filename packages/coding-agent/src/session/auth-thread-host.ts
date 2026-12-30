/**
 * Main's side of the auth thread (`./auth-thread-entry`).
 *
 * - {@link startAuthThread} starts the thread, waits for its credential store to open, and returns main's client: an
 *   ordinary `AuthStorage` over `RemoteAuthStorageBackend`, the class a subagent worker already uses, now over a link
 *   to the auth thread instead of to main.
 * - {@link AuthThreadHost.clientEnds} makes a direct `MessageChannel` and sync reply channel for one more client (a
 *   subagent worker) and hands the auth thread its ends, so a worker's key lookup never passes through main's event
 *   loop; {@link AuthThreadHost.clientClosed} tells the thread the worker is gone, and the thread releases that
 *   client's restriction leases and subscriptions.
 * - Death watch: the thread's `error` or `close` outside an orderly stop, or a client's sync call that met the death
 *   word or its deadline, writes one fatal record naming the auth thread, wakes every client's sync wait, and ends
 *   the process non-zero through postmortem.
 * - Exit coordinator: one awaited postmortem callback after the others, so the subagent workers have ended: the
 *   thread stops admitting lookups, drains the refresher's credential saves and the broker's cache writes, and only
 *   then the thread ends.
 *
 * A startup failure keeps the auth error's own class (`registerAuthErrors`), because the broker's startup diagnostic
 * (`describeAuthBrokerStartupError`) reads `instanceof AuthBrokerError` and `instanceof MissingApiKeyError`.
 */
import * as path from "node:path";
import type { AuthStorage } from "@oh-my-pi/pi-ai";
import { listCustomOAuthProviders } from "@oh-my-pi/pi-ai/oauth";
import { logger, onProjectDirChange, postmortem } from "@oh-my-pi/pi-utils";
import { workerHostEntry } from "@oh-my-pi/pi-utils/worker-host";
import { AUTH_THREAD_WORKER_ARG } from "../cli/worker-selectors";
import { setCommandConfigMirror } from "../config/resolve-config-value";
import type { ThreadId } from "../thread/identity";
import { rebuildRpcError } from "../thread/rpc";
import { registerAuthErrors } from "../thread/services/auth-serve";
import { isSubagentWorkerLog, receiveWorkerLog } from "../thread/worker-log";
import { authThreadLink, connectAuthClient, queueAuthInput } from "./auth-thread-client";
import {
	AUTH_EXIT_BOUND_MS,
	AUTH_THREAD_MAIN_CLIENT,
	type AuthClientClosed,
	type AuthClientEnds,
	type AuthInputBatch,
	type AuthInputOp,
	type AuthServerEnds,
	type AuthThreadInit,
	type AuthThreadOpenOptions,
	type AuthThreadReady,
	type WireCustomOAuthProvider,
} from "./auth-thread-protocol";

/** An auth thread that died, or a sync call to it that met the death word or its deadline. */
export class AuthThreadDeadError extends Error {
	constructor(reason: string) {
		super(`The auth thread is dead (${reason}); the process ends, as it would had its main thread crashed.`);
		this.name = "AuthThreadDeadError";
	}
}

let activeHost: AuthThreadHost | undefined;
let disposeWorkers: (() => void) | undefined;

/** The running auth thread's host, if this process started one. */
export function authThreadHost(): AuthThreadHost | undefined {
	return activeHost;
}

/** The subagent worker pool registers how to end its workers; the exit coordinator ends them before the thread. */
export function setAuthThreadWorkerDisposer(dispose: () => void): void {
	disposeWorkers = dispose;
}

/**
 * Operations main made while the thread was starting, after its init captured the environment and the project
 * directory: a `/move` or an `EXA_API_KEY` assignment while the thread still opens its store. They leave, in the
 * order main made them, as main's first revision once its client is up — never dropped. `undefined` while no thread
 * is starting: with none running, the next thread's init reads the current values.
 */
let startingInputs: AuthInputOp[] | undefined;
/** Unsubscribe of the {@link onProjectDirChange} watch, from a thread's start until it ends. */
let projectDirWatch: (() => void) | undefined;

/** Send one operation main owns on its link, or hold it while the thread starts (see {@link startingInputs}). */
function queueInput(op: AuthInputOp): void {
	const main = activeHost?.main;
	if (main) queueAuthInput(main, op);
	else startingInputs?.push(op);
}

/** The watch ends with the thread: no later move has a thread to reach. */
function stopProjectDirWatch(): void {
	projectDirWatch?.();
	projectDirWatch = undefined;
}

/**
 * Set an auth-relevant environment variable on main and on the auth thread: a Bun worker does not see a variable
 * main assigns after it spawned (reader fix 1), and the key cascade reads it there (`getEnvApiKey`, `$envExact`).
 * The change leaves in main's next input revision, before any lookup main sends after this call.
 */
export function setAuthEnv(name: string, value: string | undefined): void {
	if (value === undefined) delete process.env[name];
	else process.env[name] = value;
	queueInput({ kind: "env.set", name, value });
}

/**
 * Tell the auth thread where a `!command` key runs from now on. Every `setProjectDir` sends it through the watch
 * {@link AuthThreadHost.start} installs; this is the same operation by hand, for a caller that moved the directory
 * another way, and the control a row uses.
 */
export function syncAuthProjectDir(dir: string): void {
	queueInput({ kind: "env.projectDir", dir: path.resolve(dir) });
}

function spawnAuthWorker(): Worker {
	const hostEntry = workerHostEntry();
	return hostEntry
		? new Worker(hostEntry, { type: "module", argv: [AUTH_THREAD_WORKER_ARG] })
		: new Worker(new URL("./auth-thread-entry.ts", import.meta.url).href, { type: "module" });
}

/** Main's side of the auth thread; see the module doc. */
export class AuthThreadHost {
	readonly #worker: Worker;
	readonly #death = new SharedArrayBuffer(4);
	#main: AuthStorage | undefined;
	#orderly = false;
	#deadReason: string | undefined;
	#cancelExit: (() => void) | undefined;

	private constructor(worker: Worker) {
		this.#worker = worker;
	}

	/** Start the thread and open the credential store; resolves once main's client is ready. */
	static async start(options: AuthThreadOpenOptions): Promise<AuthThreadHost> {
		registerAuthErrors();
		// From here on, every move of main's project directory and every auth-relevant environment change is an input
		// this thread hears in order: the init below carries the values of this moment, and each later change is held
		// until main's client is up (`startingInputs`), then sent ahead of everything else.
		startingInputs = [];
		stopProjectDirWatch();
		projectDirWatch = onProjectDirChange(syncAuthProjectDir);
		const worker = spawnAuthWorker();
		const host = new AuthThreadHost(worker);
		const ready = Promise.withResolvers<void>();
		worker.addEventListener("message", (event: MessageEvent) => {
			const data: unknown = event.data;
			if (isSubagentWorkerLog(data)) {
				receiveWorkerLog("auth" as ThreadId, data);
				return;
			}
			if (typeof data !== "object" || data === null) return;
			const message = data as AuthThreadReady;
			if (message.type === "auth-thread-ready") ready.resolve();
			else if (message.type === "auth-thread-failed") {
				// The auth error keeps its class: the broker's startup diagnostic reads `instanceof`.
				ready.reject(rebuildRpcError(message.error.name, message.error.message));
			}
		});
		worker.addEventListener("error", event => {
			const reason = `crashed: ${event.error instanceof Error ? event.error.message : event.message}`;
			ready.reject(new Error(`auth thread ${reason}`));
			host.die(reason);
		});
		worker.addEventListener("close", event => {
			ready.reject(new Error(`auth thread exited with code ${event.code} before its credential store opened`));
			if (!host.#orderly) host.die(`exited with code ${event.code}`);
		});
		// The paths are resolved here, against main's working directory now: the thread opens its store later, and
		// opens it again on a broker change, by when main may have moved (`setProjectDir` on resume).
		const resolved = {
			...options,
			agentDir: path.resolve(options.agentDir),
			projectDir: path.resolve(options.projectDir),
		};
		const init: AuthThreadInit = { type: "auth-thread-init", options: resolved, death: host.#death };
		worker.postMessage(init);
		let main: AuthStorage;
		try {
			await ready.promise;
			const { ends } = host.clientEnds(AUTH_THREAD_MAIN_CLIENT, true);
			main = await connectAuthClient(ends, error => host.die(error.message), true);
		} catch (err) {
			startingInputs = undefined;
			stopProjectDirWatch();
			host.#orderly = true;
			worker.terminate();
			throw err;
		}
		host.#main = main;
		activeHost = host;
		// What main changed while the thread started leaves first, in the order main made it: main's first revision.
		const early = startingInputs ?? [];
		startingInputs = undefined;
		for (const op of early) queueAuthInput(main, op);
		// A custom provider's hooks are functions, which `postMessage` cannot clone: one registered before the
		// thread started crosses here, on the link, where the codec exports each hook (`./auth-thread-protocol`).
		for (const provider of listCustomOAuthProviders()) {
			queueAuthInput(host.main, { kind: "oauth.register", provider: provider as WireCustomOAuthProvider });
		}
		// Every `!command` credential key now runs on that thread: main's own cache mirrors the invalidations.
		setCommandConfigMirror({
			invalidate: config => authThreadLink(host.main)?.notify("invalidateCommand", config),
			invalidateAll: () => authThreadLink(host.main)?.notify("invalidateAllCommands"),
			retryAfterMs: async config =>
				(await authThreadLink(host.main)?.call("commandRetryAfterMs", config)) as number | undefined,
		});
		host.#cancelExit = postmortem.register("auth-thread", () => host.shutdown(), {
			exitOnly: true,
			afterOthers: true,
			deadlineMs: 2 * AUTH_EXIT_BOUND_MS + 2_000,
		});
		return host;
	}

	/** Main's client: the process's one `AuthStorage` view of the auth thread. */
	get main(): AuthStorage {
		if (!this.#main) throw new Error("auth thread: not started");
		return this.#main;
	}

	/** Why the thread is dead, or `undefined` while it lives. */
	get deadReason(): string | undefined {
		return this.#deadReason;
	}

	/** The auth thread's `Worker`, for the death watch's rows (they end it as a crash would). */
	get thread(): Worker {
		return this.#worker;
	}

	/** Send main's next ordered change of the inputs it owns; resolves once the thread applied every operation. */
	applyInputs(batch: AuthInputBatch): Promise<void> {
		const link = this.#main ? authThreadLink(this.#main) : undefined;
		if (!link) return Promise.reject(new Error("auth thread: not started"));
		return link.call("applyInputs", batch) as Promise<void>;
	}

	/**
	 * One more client's ends (a subagent worker's): the auth thread gets its own ends now, so frames the client sends
	 * before the thread reads them wait in the port. `transfer` lists the ports to transfer with the client's ends in
	 * the message that carries them.
	 */
	clientEnds(client: string, owner = false): { ends: AuthClientEnds; transfer: MessagePort[] } {
		const frames = new MessageChannel();
		const replies = new MessageChannel();
		const counter = new SharedArrayBuffer(4);
		const server: AuthServerEnds = {
			type: "auth-thread-client",
			client,
			framePort: frames.port2,
			replyPort: replies.port2,
			counter,
			owner,
		};
		this.#worker.postMessage(server, [frames.port2, replies.port2]);
		const ends: AuthClientEnds = {
			framePort: frames.port1,
			replyPort: replies.port1,
			counter,
			death: this.#death,
			client,
		};
		return { ends, transfer: [frames.port1, replies.port1] };
	}

	/** The client's thread ended: the auth thread closes its link and releases its leases and subscriptions. */
	clientClosed(client: string): void {
		if (this.#deadReason !== undefined) return;
		const message: AuthClientClosed = { type: "auth-thread-client-closed", client };
		this.#worker.postMessage(message);
	}

	/**
	 * The auth thread is dead: write the fatal record, wake every client's sync wait, and end the process non-zero
	 * through postmortem. Idempotent; returns the error a failed sync call throws.
	 */
	die(reason: string): Error {
		const error = new AuthThreadDeadError(reason);
		if (this.#deadReason !== undefined || this.#orderly) return error;
		this.#deadReason = reason;
		stopProjectDirWatch();
		setCommandConfigMirror(undefined);
		// The wake is the death word alone, outside every reply channel: each client's sync wait reads it on every
		// slice of its wait, and each client's async calls in flight reject on the same slices (`../thread/rpc`), so
		// no client needs its reply counter bumped, nor main's loop to run.
		Atomics.store(new Int32Array(this.#death), 0, 1);
		logger.error("session.auth-thread.dead", { reason });
		process.stderr.write(`omp: fatal: ${error.message}\n`);
		this.#worker.terminate();
		void postmortem.fatal(error);
		return error;
	}

	/** The exit coordinator; see the module doc. */
	async shutdown(): Promise<void> {
		this.#cancelExit?.();
		stopProjectDirWatch();
		if (this.#deadReason !== undefined || this.#orderly) return;
		setCommandConfigMirror(undefined);
		try {
			disposeWorkers?.();
		} catch (err) {
			logger.warn("auth thread: ending the subagent workers at exit failed", { err });
		}
		const link = this.#main ? authThreadLink(this.#main) : undefined;
		try {
			const outcome = link
				? ((await link.call("shutdown", AUTH_EXIT_BOUND_MS)) as { drained: boolean; brokerWritten: boolean })
				: { drained: true, brokerWritten: true };
			if (!outcome.drained)
				logger.warn("auth thread: an OAuth refresh did not save its credential at exit within the bound");
			if (!outcome.brokerWritten)
				logger.warn("auth thread: the broker's snapshot cache did not finish its writes at exit");
		} catch (err) {
			logger.warn("auth thread: the drain at exit failed", { err });
		}
		this.#orderly = true;
		if (activeHost === this) activeHost = undefined;
		this.#worker.terminate();
	}
}

/** Start the auth thread for `options` and return main's `AuthStorage` client of it (see {@link AuthThreadHost}). */
export async function startAuthThread(options: AuthThreadOpenOptions): Promise<AuthStorage> {
	const host = await AuthThreadHost.start(options);
	return host.main;
}
