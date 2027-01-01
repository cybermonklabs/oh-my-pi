/**
 * Fixture of `../auth-thread-worker-lookup.test.ts`: a subagent worker's key lookup, timed on the worker.
 *
 * The worker links to main as a subagent worker does (`thread/services/auth`), so the `AuthStorage` main hands it in
 * its boot globals arrives as the worker's view of main's storage. `start` returns at once; the worker then keeps its
 * own loop busy with a ticker, sends one `keys.getWithCredential` on main's storage after `sendDelayMs` (main is
 * blocked by then, so main cannot have answered it before its block), and after `localDelayMs` resolves the same
 * provider on a store of its own over the same agent dir (a lookup that does not cross to main). `start` also sends
 * one lookup on main's storage at once, before it returns: that one can be answered before main blocks, and is only
 * reported. `readings` waits for every lookup and reports when each left and settled, in the worker's clock
 * (`Date.now()`, which main shares).
 */
import { type MessagePort, parentPort } from "node:worker_threads";
import { AuthStorage } from "@oh-my-pi/pi-ai";
import { SqliteAuthCredentialStore } from "@oh-my-pi/pi-ai/auth-storage";
import { resolveConfigValue } from "../../../src/config/resolve-config-value";
import type { WorkerThreadLink } from "../../../src/thread/protocol";
import { type RpcFrame, RpcLink } from "../../../src/thread/rpc";
import { authService } from "../../../src/thread/services/auth";

/** One lookup as the worker saw it leave and settle. */
export interface TimedLookup {
	sentAt: number;
	settledAt: number;
	apiKey?: string;
	error?: string;
}

/** What the worker saw while main was blocked. */
export interface LookupReadings {
	/** The lookup on the storage main handed over (at the join: a call to main), sent after `sendDelayMs`. */
	viaMain: TimedLookup;
	/** The same lookup sent as `start` ran, before main blocked: reported only, main may answer it first. */
	early: TimedLookup;
	/** The lookup on the worker's own store, started after `localDelayMs`. */
	local: TimedLookup;
	/** Each time the worker's ticker ran. */
	ticks: number[];
}

/** Worker-side operations the test drives; each crosses to main as an async function. */
export interface LookupProbe {
	/** Start the ticker and schedule the lookups; resolves at once, as the early lookup leaves. */
	start(provider: string, agentDbPath: string, delays: { sendDelayMs: number; localDelayMs: number }): Promise<void>;
	/** Both lookups settled, with the worker's ticks. */
	readings(): Promise<LookupReadings>;
}

/** Test-only boot globals next to the services' own. */
export interface LookupTestGlobals {
	storage: AuthStorage;
	ready(probe: LookupProbe): void;
}

function isTestGlobals(value: unknown): value is LookupTestGlobals {
	return (
		typeof value === "object" &&
		value !== null &&
		Reflect.get(value, "storage") instanceof AuthStorage &&
		typeof Reflect.get(value, "ready") === "function"
	);
}

function timed(lookup: () => Promise<{ apiKey: string } | undefined>): Promise<TimedLookup> {
	const sentAt = Date.now();
	return lookup().then(
		resolved => ({ sentAt, settledAt: Date.now(), apiKey: resolved?.apiKey }),
		(error: unknown) => ({
			sentAt,
			settledAt: Date.now(),
			error: error instanceof Error ? `${error.constructor.name}: ${error.message}` : String(error),
		}),
	);
}

function buildProbe(storage: AuthStorage): LookupProbe {
	let viaMain: Promise<TimedLookup> | undefined;
	let early: Promise<TimedLookup> | undefined;
	let local: Promise<TimedLookup> | undefined;
	const ticks: number[] = [];
	let ticker: ReturnType<typeof setInterval> | undefined;
	return {
		start: async (provider, agentDbPath, { sendDelayMs, localDelayMs }) => {
			early = timed(() => storage.keys.getWithCredential(provider));
			ticker = setInterval(() => ticks.push(Date.now()), 20);
			const sent = Promise.withResolvers<TimedLookup>();
			viaMain = sent.promise;
			setTimeout(() => {
				sent.resolve(timed(() => storage.keys.getWithCredential(provider)));
			}, sendDelayMs);
			const { promise, resolve } = Promise.withResolvers<TimedLookup>();
			local = promise;
			setTimeout(() => {
				void (async () => {
					const store = await SqliteAuthCredentialStore.open(agentDbPath);
					const own = new AuthStorage(store, { configValueResolver: resolveConfigValue });
					try {
						await own.credentials.reload();
						resolve(await timed(() => own.keys.getWithCredential(provider)));
					} finally {
						own.close();
						store.close();
					}
				})().catch((error: unknown) => {
					resolve({ sentAt: Number.NaN, settledAt: Date.now(), error: String(error) });
				});
			}, localDelayMs);
		},
		readings: async () => {
			if (!viaMain || !early || !local) throw new Error("lookup fixture: readings before start");
			const [main, first, own] = await Promise.all([viaMain, early, local]);
			clearInterval(ticker);
			return { viaMain: main, early: first, local: own, ticks: [...ticks] };
		},
	};
}

const port = parentPort;
if (!port) throw new Error("fixture must run in a worker");

port.once("message", (init: { sync: MessagePort; counter: SharedArrayBuffer }) => {
	const link: WorkerThreadLink = new RpcLink(
		{
			send: frame => port.postMessage(frame),
			listen: handler => {
				const listener = (frame: RpcFrame): void => handler(frame);
				port.on("message", listener);
				return () => port.off("message", listener);
			},
		},
		{ name: "auth-lookup-fixture", sync: { port: init.sync, counter: new Int32Array(init.counter) } },
	);
	authService.installWorker?.(link);
	link.handle("ping", nonce => nonce);
	link.handle("boot", async globals => {
		await authService.boot?.(globals[authService.name], link);
		const test = globals.test;
		if (!isTestGlobals(test)) throw new Error("lookup fixture: missing test globals");
		await test.ready(buildProbe(test.storage));
	});
	port.postMessage({ ready: true });
});
