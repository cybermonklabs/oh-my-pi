import { Database } from "bun:sqlite";
import { expect, test } from "bun:test";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { AuthStorage, SqliteAuthCredentialStore } from "@oh-my-pi/pi-ai";
import { AuthBrokerClient, type AuthBrokerServerHandle, startAuthBroker } from "@oh-my-pi/pi-ai/auth-broker";
import { removeWithRetries } from "../../utils/src/temp";

async function status(url: string, token?: string): Promise<number> {
	const res = await fetch(`${url}/v1/snapshot`, {
		headers: token ? { Authorization: `Bearer ${token}` } : {},
		signal: AbortSignal.timeout(1_000),
	});
	await res.body?.cancel();
	return res.status;
}

async function waitForStatus(url: string, token: string, expected: number): Promise<void> {
	// Exercise real filesystem change detection; fake time cannot deliver its stat events.
	const deadline = Date.now() + 5_000;
	let observed = await status(url, token);
	while (observed !== expected && Date.now() < deadline) {
		await Bun.sleep(25);
		observed = await status(url, token);
	}
	expect(observed).toBe(expected);
}

async function publish(file: string, ...tokens: string[]): Promise<void> {
	const pending = `${file}.new`;
	await Bun.write(pending, tokens.map(token => Bun.SHA256.hash(token, "hex")).join("\n"));
	await fs.rename(pending, file);
}

test("replaces the accepted bearers without restarting and closes retired streams", async () => {
	const dir = await fs.mkdtemp(path.join(os.tmpdir(), "omp-live-bearers-"));
	const file = path.join(dir, "bearers");
	const storage = new AuthStorage(new SqliteAuthCredentialStore(new Database(":memory:")));
	const old = "canary-current";
	const next = "canary-next";
	try {
		await publish(file, old);
		const handle = startAuthBroker({
			storage,
			bind: "127.0.0.1:0",
			bearerTokens: [old],
			bearerDigestsFile: file,
			disableRefresher: true,
		});
		const signal = new AbortController();
		const client = new AuthBrokerClient({ url: handle.url, token: old });
		const stream = client.openSnapshotStream({ signal: signal.signal });
		try {
			expect(await status(handle.url, old)).toBe(200);
			expect(await status(handle.url, next)).toBe(401);
			expect(await status(handle.url)).toBe(401);
			expect((await stream.next()).value?.kind).toBe("snapshot");

			await publish(file, old, next);
			await waitForStatus(handle.url, next, 200);
			expect(await status(handle.url, old)).toBe(200);

			await publish(file, next);
			await waitForStatus(handle.url, old, 401);
			expect(await status(handle.url, old)).toBe(401);
			expect(await status(handle.url, next)).toBe(200);
			await expect(stream.next()).rejects.toThrow("stream ended unexpectedly");
		} finally {
			signal.abort();
			await handle.close();
		}
	} finally {
		storage.close();
		await removeWithRetries(dir);
	}
}, 12_000);

test.each(["empty", "malformed", "missing", "directory"])(
	"revokes authorization and existing streams when the live digest file becomes %s",
	async kind => {
		const dir = await fs.mkdtemp(path.join(os.tmpdir(), "omp-live-bearers-invalid-"));
		const file = path.join(dir, "bearers");
		const storage = new AuthStorage(new SqliteAuthCredentialStore(new Database(":memory:")));
		const token = "fixture-bearer";
		try {
			await publish(file, token);
			const broker = startAuthBroker({ storage, bind: "127.0.0.1:0", bearerTokens: [], bearerDigestsFile: file });
			const signal = new AbortController();
			const stream = new AuthBrokerClient({ url: broker.url, token }).openSnapshotStream({ signal: signal.signal });
			try {
				expect((await stream.next()).value?.kind).toBe("snapshot");
				switch (kind) {
					case "empty":
						await publish(file);
						break;
					case "malformed":
						await Bun.write(file, "not a digest");
						break;
					case "missing":
						await fs.unlink(file);
						break;
					case "directory":
						await fs.unlink(file);
						await fs.mkdir(file);
						break;
				}
				await waitForStatus(broker.url, token, 401);
				expect(await status(broker.url)).toBe(401);
				await expect(stream.next()).rejects.toThrow("stream ended unexpectedly");
				if (kind === "directory") await fs.rmdir(file);
				await publish(file, token);
				await waitForStatus(broker.url, token, 200);
			} finally {
				signal.abort();
				await broker.close();
			}
		} finally {
			storage.close();
			await removeWithRetries(dir);
		}
	},
	12_000,
);

test("rereads the bearer before retrying a failed connection", async () => {
	let active = "fixture-old";
	const seen: (string | null)[] = [];
	const client = new AuthBrokerClient({
		url: "http://127.0.0.1:8765",
		token: async () => active,
		maxRetries: 1,
		fetchImpl: (async (_url, init) => {
			const authorization = new Headers(init?.headers).get("Authorization");
			seen.push(authorization);
			if (seen.length === 1) {
				active = "fixture-next";
				throw new TypeError("fixture connection dropped before sending");
			}
			return new Response(null, { status: authorization === "Bearer fixture-next" ? 304 : 401 });
		}) as typeof fetch,
	});

	await expect(client.fetchSnapshot()).resolves.toMatchObject({ status: 304 });
	expect(seen).toEqual(["Bearer fixture-old", "Bearer fixture-next"]);
});

test("replays a request spanning retirement only after the live broker rejects it before routing", async () => {
	const dir = await fs.mkdtemp(path.join(os.tmpdir(), "omp-live-bearers-request-"));
	const file = path.join(dir, "bearers");
	const storage = new AuthStorage(new SqliteAuthCredentialStore(new Database(":memory:")));
	const entered = Promise.withResolvers<void>();
	const release = Promise.withResolvers<void>();
	const old = "fixture-current";
	const next = "fixture-candidate";
	let active = old;
	const observed: number[] = [];
	const signal = new AbortController();
	try {
		await publish(file, old, next);
		const broker = startAuthBroker({ storage, bind: "127.0.0.1:0", bearerTokens: [], bearerDigestsFile: file });
		try {
			const client = new AuthBrokerClient({
				url: broker.url,
				token: async () => active,
				fetchImpl: (async (input, init) => {
					if (observed.length === 0) {
						entered.resolve();
						await release.promise;
					}
					const res = await fetch(input, init);
					if (res.status === 401) {
						expect(res.headers.get("OMP-Auth-Broker-Bearer-Rejected")).toBe("1");
						expect(res.headers.get("Cache-Control")).toBe("no-store");
					}
					observed.push(res.status);
					return res;
				}) as typeof fetch,
			});
			const request = client.uploadCredential(
				"anthropic",
				{ type: "api_key", key: "fixture-provider-key" },
				signal.signal,
			);
			void request.catch(() => {});
			await entered.promise;
			active = next;
			await publish(file, next);
			await waitForStatus(broker.url, old, 401);
			expect(await status(broker.url, next)).toBe(200);
			release.resolve();
			await request;
			expect(observed).toEqual([401, 200]);
		} finally {
			release.resolve();
			signal.abort();
			await broker.close();
		}
	} finally {
		storage.close();
		await removeWithRetries(dir);
	}
}, 10_000);

test("does not replay a rotating bearer mutation after an ambiguous transport failure", async () => {
	let calls = 0;
	const client = new AuthBrokerClient({
		url: "http://127.0.0.1:8765",
		token: async () => "fixture-token",
		fetchImpl: Object.assign(
			async () => {
				calls += 1;
				throw new TypeError("connection closed before the write outcome arrived");
			},
			{ preconnect: fetch.preconnect },
		),
	});
	await expect(
		client.uploadCredential("anthropic", { type: "api_key", key: "fixture-provider-key" }),
	).rejects.toThrow();
	expect(calls).toBe(1);
});

test.each([
	{ preRoute: false, changes: true, attempts: 1 },
	{ preRoute: true, changes: false, attempts: 1 },
	{ preRoute: true, changes: true, attempts: 2 },
])("limits replay to a marked rejection and a changed bearer: %o", async ({ preRoute, changes, attempts }) => {
	let calls = 0;
	const client = new AuthBrokerClient({
		url: "http://127.0.0.1:8765",
		token: async () => `fixture-${changes ? calls : 0}`,
		fetchImpl: Object.assign(
			async () => {
				calls++;
				return new Response(null, {
					status: 401,
					headers: preRoute ? { "OMP-Auth-Broker-Bearer-Rejected": "1" } : {},
				});
			},
			{ preconnect: fetch.preconnect },
		),
	});
	await expect(
		client.uploadCredential("anthropic", { type: "api_key", key: "fixture-provider-key" }),
	).rejects.toHaveProperty("status", 401);
	expect(calls).toBe(attempts);
});

test("does not start unauthenticated when an explicit digest file is empty", async () => {
	const dir = await fs.mkdtemp(path.join(os.tmpdir(), "omp-live-bearers-empty-"));
	const file = path.join(dir, "bearers");
	const storage = new AuthStorage(new SqliteAuthCredentialStore(new Database(":memory:")));
	let handle: AuthBrokerServerHandle | undefined;
	try {
		await publish(file);
		expect(() => {
			handle = startAuthBroker({ storage, bind: "127.0.0.1:0", bearerTokens: [], bearerDigestsFile: file });
		}).toThrow("bearer digest file");
	} finally {
		await handle?.close();
		storage.close();
		await removeWithRetries(dir);
	}
});
