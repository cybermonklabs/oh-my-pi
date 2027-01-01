/**
 * One OAuth refresh for one expired credential, whoever asks: main and two subagent workers ask for the same expired
 * OAuth credential at once, exactly one token request leaves, and all three get the new token.
 *
 * Two stores, because a store's refresh lease alone can hold the count at one: a store without refresh leases, where
 * only the refresher's in-memory single flight (`packages/ai/src/auth/refresh.ts`, `OAuthRefresher`) keeps the
 * second and third callers from a token exchange of their own, and the SQLite store with its lease.
 *
 * The token endpoint is a local HTTP server that counts requests, so the count holds whichever thread runs the
 * exchange. The workers are linked to main as subagent workers are (`authService`, `test/fixtures/auth-service-worker.ts`),
 * and each asks through the storage main hands it. The control: two refreshers that share neither an in-memory
 * single flight nor a lease, over a store without leases, make two token requests, so the counter sees each
 * exchange and the rows can fail.
 */
import { afterAll, afterEach, beforeAll, expect, test } from "bun:test";
import { AuthStorage } from "@oh-my-pi/pi-ai";
import { SqliteAuthCredentialStore } from "@oh-my-pi/pi-ai/auth-storage";
import { registerOAuthProvider, unregisterOAuthProviders } from "@oh-my-pi/pi-ai/oauth";
import { getAgentDbPath, TempDir } from "@oh-my-pi/pi-utils";
import { resolveConfigValue } from "../../src/config/resolve-config-value";
import type { MainThreadLink } from "../../src/thread/protocol";
import type { WorkerPeer } from "../../src/thread/services";
import { authService } from "../../src/thread/services/auth";
import type { AuthProbe, AuthTestGlobals } from "../fixtures/auth-service-worker";
import { spawnLinkedWorker } from "../helpers/t-coding-agen-34";

const SOURCE = "auth-thread-refresh-test";
const PROVIDER = "refresh-single-flight-fixture";
/** How long the token endpoint holds each request, so concurrent callers overlap the exchange. */
const EXCHANGE_MS = 300;

let tokenRequests = 0;
let server: ReturnType<typeof Bun.serve> | undefined;
const cleanups: Array<() => unknown> = [];

beforeAll(() => {
	server = Bun.serve({
		port: 0,
		hostname: "127.0.0.1",
		async fetch() {
			const n = ++tokenRequests;
			await Bun.sleep(EXCHANGE_MS);
			return Response.json({ access: `fresh-access-${n}`, refresh: `fresh-refresh-${n}` });
		},
	});
	const tokenUrl = `http://127.0.0.1:${server.port}/token`;
	registerOAuthProvider({
		id: PROVIDER,
		name: "Refresh Single Flight Fixture",
		sourceId: SOURCE,
		login: async () => {
			throw new Error("the refresh fixture never logs in");
		},
		getApiKey: credentials => credentials.access,
		refreshToken: async credentials => {
			const answer = (await (await fetch(tokenUrl, { method: "POST" })).json()) as {
				access: string;
				refresh: string;
			};
			return { ...credentials, access: answer.access, refresh: answer.refresh, expires: Date.now() + 3_600_000 };
		},
	});
});

afterAll(() => {
	unregisterOAuthProviders(SOURCE);
	server?.stop(true);
});

afterEach(async () => {
	for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});

/** A fresh agent dir whose store holds one expired OAuth credential for the fixture provider. */
async function seededAgentDir(): Promise<string> {
	// `@` puts it under the system temp dir: a fake credential in a store no one else reads.
	const temp = await TempDir.create("@auth-thread-refresh-");
	cleanups.push(() => temp.remove());
	const seedStore = await SqliteAuthCredentialStore.open(getAgentDbPath(temp.path()));
	const seed = new AuthStorage(seedStore, { configValueResolver: resolveConfigValue });
	await seed.credentials.set(PROVIDER, [
		{ type: "oauth", access: "stale-access", refresh: "stale-refresh", expires: Date.now() - 60_000 },
	]);
	seed.close();
	seedStore.close();
	return temp.path();
}

/** The agent dir's store; `leases: false` makes it a store without refresh leases (`hasRefreshLeases` reads false). */
async function openStore(agentDir: string, leases: boolean): Promise<SqliteAuthCredentialStore> {
	const store = await SqliteAuthCredentialStore.open(getAgentDbPath(agentDir));
	if (!leases) Object.assign(store, { supportsCredentialRefreshLease: () => false });
	cleanups.push(() => store.close());
	return store;
}

async function localStorage(store: SqliteAuthCredentialStore): Promise<AuthStorage> {
	const storage = new AuthStorage(store, { configValueResolver: resolveConfigValue });
	cleanups.push(() => storage.close());
	await storage.credentials.reload();
	return storage;
}

/** A worker linked to main as a subagent worker is, holding `storage` as main hands it over. */
async function workerOf(storage: AuthStorage, name: string): Promise<AuthProbe> {
	const spawned = await spawnLinkedWorker(new URL("../fixtures/auth-service-worker.ts", import.meta.url), name);
	const link: MainThreadLink = spawned.link;
	cleanups.push(async () => {
		link.close("test done");
		await spawned.worker.terminate();
	});
	link.handle("ping", nonce => nonce);
	const peer: WorkerPeer = { threadId: name, link };
	authService.installMain?.(peer);
	const { promise, resolve } = Promise.withResolvers<AuthProbe>();
	const globals: AuthTestGlobals = { storage, ready: probe => resolve(probe) };
	await link.call("boot", { [authService.name]: authService.globals?.(peer), test: globals });
	return promise;
}

/** Main and two workers ask at once; the token requests the endpoint saw, and each caller's key. */
async function askAtOnce(leases: boolean): Promise<{ tokenRequests: number; keys: (string | undefined)[] }> {
	const agentDir = await seededAgentDir();
	const main = await localStorage(await openStore(agentDir, leases));
	const [first, second] = [await workerOf(main, "w1"), await workerOf(main, "w2")];
	const before = tokenRequests;
	const keys = await Promise.all([
		main.keys.get(PROVIDER, "main-session"),
		first.key(PROVIDER, "worker-one-session"),
		second.key(PROVIDER, "worker-two-session"),
	]);
	return { tokenRequests: tokenRequests - before, keys };
}

test("control: two refreshers that share no single flight and no lease each make a token request", async () => {
	const agentDir = await seededAgentDir();
	const one = await localStorage(await openStore(agentDir, false));
	const two = await localStorage(await openStore(agentDir, false));
	const before = tokenRequests;
	const keys = await Promise.all([one.keys.get(PROVIDER, "one"), two.keys.get(PROVIDER, "two")]);
	expect({ tokenRequests: tokenRequests - before, fresh: keys.map(key => key?.startsWith("fresh-access-")) }).toEqual({
		tokenRequests: 2,
		fresh: [true, true],
	});
}, 60_000);

test("main and two workers asking at once for one expired credential make one token request, on a store without refresh leases", async () => {
	const got = await askAtOnce(false);
	expect({ tokenRequests: got.tokenRequests, sameFreshKey: new Set(got.keys).size === 1, key: got.keys[0] }).toEqual({
		tokenRequests: 1,
		sameFreshKey: true,
		key: expect.stringMatching(/^fresh-access-/),
	});
}, 60_000);

test("main and two workers asking at once for one expired credential make one token request, on the SQLite store with its lease", async () => {
	const got = await askAtOnce(true);
	expect({ tokenRequests: got.tokenRequests, sameFreshKey: new Set(got.keys).size === 1, key: got.keys[0] }).toEqual({
		tokenRequests: 1,
		sameFreshKey: true,
		key: expect.stringMatching(/^fresh-access-/),
	});
}, 60_000);
