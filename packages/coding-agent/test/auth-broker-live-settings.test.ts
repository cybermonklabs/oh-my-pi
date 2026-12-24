import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import * as fs from "node:fs/promises";
import * as path from "node:path";
import { AuthStorage, SqliteAuthCredentialStore } from "@oh-my-pi/pi-ai";
import {
	type AuthBrokerServerHandle,
	RemoteAuthCredentialStore,
	allowAuthBrokerForTests,
	flushAuthBrokerSnapshotCacheWrites,
	openAuthCredentialStore,
	startAuthBroker,
} from "@oh-my-pi/pi-ai/auth-broker";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { discoverAuthStorage } from "@oh-my-pi/pi-coding-agent/sdk";
import { AgentStorage } from "@oh-my-pi/pi-coding-agent/session/agent-storage";
import {
	createAuthStorageSettingsSync,
	resolveAuthBrokerConfig,
} from "@oh-my-pi/pi-coding-agent/session/auth-broker-config";
import { TempDir } from "@oh-my-pi/pi-utils";

import { cfgAuthBrokerUrl } from "@oh-my-pi/pi-coding-agent/config/model-settings";

const PROVIDER = "live-broker-test";
const TOKEN = "live-broker-bearer";
const BROKER_ENV = [
	"OMP_AUTH_BROKER_URL",
	"OMP_AUTH_BROKER_TOKEN",
	"OMP_AUTH_BROKER_TOKEN_FILE",
	"OMP_AUTH_BROKER_SNAPSHOT_TTL_MS",
] as const;

interface Broker {
	handle: AuthBrokerServerHandle;
	storage: AuthStorage;
	declaration: Disposable;
}

async function startBroker(dir: string, apiKey: string): Promise<Broker> {
	const storage = new AuthStorage(await SqliteAuthCredentialStore.open(path.join(dir, `${apiKey}.db`)));
	await storage.credentials.set(PROVIDER, { type: "api_key", key: apiKey });
	const handle = startAuthBroker({ storage, bind: "127.0.0.1:0", bearerTokens: [TOKEN], disableRefresher: true });
	return { handle, storage, declaration: allowAuthBrokerForTests(handle.url) };
}

describe("auth broker settings take effect live", () => {
	let tempDir: TempDir;
	const brokers: Broker[] = [];
	const cleanups: Array<() => void> = [];
	const savedEnv: Partial<Record<(typeof BROKER_ENV)[number], string>> = {};

	beforeEach(() => {
		tempDir = TempDir.createSync("@pi-auth-broker-live-");
		for (const key of BROKER_ENV) {
			const value = process.env[key];
			if (value !== undefined) savedEnv[key] = value;
			delete process.env[key];
		}
		// No snapshot cache: every connection must hit its broker.
		process.env.OMP_AUTH_BROKER_SNAPSHOT_TTL_MS = "0";
	});

	afterEach(async () => {
		for (const cleanup of cleanups.splice(0)) cleanup();
		for (const broker of brokers.splice(0)) {
			await broker.handle.close();
			broker.declaration[Symbol.dispose]();
			broker.storage.close();
		}
		for (const key of BROKER_ENV) {
			delete process.env[key];
			const value = savedEnv[key];
			if (value !== undefined) process.env[key] = value;
		}
		// `Settings.loadIsolated` opened `<agentDir>/agent.db`; Windows cannot delete it while open.
		AgentStorage.close();
		tempDir.removeSync();
	});

	it("resolves credentials from the new broker after auth.broker.url changes", async () => {
		const brokerA = await startBroker(tempDir.path(), "key-from-a");
		const brokerB = await startBroker(tempDir.path(), "key-from-b");
		brokers.push(brokerA, brokerB);
		const agentDir = tempDir.join("agent");
		await Bun.write(
			path.join(agentDir, "config.yml"),
			`auth:\n  broker:\n    url: ${brokerA.handle.url}\n    token: ${TOKEN}\n`,
		);
		const settings = await Settings.loadIsolated({ cwd: tempDir.path(), agentDir });
		const authStorage = await discoverAuthStorage(agentDir, { settings });
		cleanups.push(() => authStorage.close());
		const sync = createAuthStorageSettingsSync(settings, authStorage);
		cleanups.push(() => sync.stop());
		expect(await authStorage.keys.get(PROVIDER)).toBe("key-from-a");

		cfgAuthBrokerUrl.set(settings, brokerB.handle.url);
		// The coalesced listener delivers the change on the next microtask.
		await Promise.resolve();
		await sync.settled();

		expect(await authStorage.keys.get(PROVIDER)).toBe("key-from-b");
	});

	it("authenticates to the file's broker and rejects a different file's bearer", async () => {
		const broker = await startBroker(tempDir.path(), "key-from-file");
		brokers.push(broker);
		const valid = tempDir.join("valid.json");
		const wrong = tempDir.join("wrong.json");
		const url = broker.handle.url;
		await fs.writeFile(valid, JSON.stringify({ url, token: TOKEN }), { mode: 0o600 });
		await fs.writeFile(wrong, JSON.stringify({ url, token: "wrong-bearer" }), { mode: 0o600 });
		const agentDir = tempDir.join("agent");

		process.env.OMP_AUTH_BROKER_TOKEN_FILE = wrong;
		expect(await resolveAuthBrokerConfig()).toEqual({ url, token: "wrong-bearer", credentialFile: wrong });
		await expect(discoverAuthStorage(agentDir)).rejects.toThrow("401");

		process.env.OMP_AUTH_BROKER_TOKEN_FILE = valid;
		expect(await resolveAuthBrokerConfig()).toEqual({ url, token: TOKEN, credentialFile: valid });
		const storage = await discoverAuthStorage(agentDir);
		cleanups.push(() => storage.close());
		expect(await storage.keys.get(PROVIDER)).toBe("key-from-file");
	});

	it("rereads an atomically replaced credential file at the same path", async () => {
		const file = tempDir.join("broker.json");
		const replacement = tempDir.join("replacement.json");
		const before = { url: "https://first.example", token: "old-bearer" };
		const after = { url: "https://second.example", token: "new-bearer" };
		using _first = allowAuthBrokerForTests(before.url);
		using _second = allowAuthBrokerForTests(after.url);
		await fs.writeFile(file, JSON.stringify(before), { mode: 0o600 });
		await fs.writeFile(replacement, JSON.stringify(after), { mode: 0o600 });
		process.env.OMP_AUTH_BROKER_TOKEN_FILE = file;

		expect(await resolveAuthBrokerConfig()).toEqual({ ...before, credentialFile: file });
		await fs.rename(replacement, file);
		expect(await resolveAuthBrokerConfig()).toEqual({ ...after, credentialFile: file });
		await fs.unlink(file);
		await expect(resolveAuthBrokerConfig()).rejects.toThrow("OMP_AUTH_BROKER_TOKEN_FILE");
	});

	it("keeps the same session store authenticated across file replacement without switching brokers", async () => {
		const digests = tempDir.join("bearers");
		const file = tempDir.join("client.json");
		const next = "fixture-next-session-bearer";
		await Bun.write(digests, Bun.SHA256.hash(TOKEN, "hex"));
		const storage = new AuthStorage(await SqliteAuthCredentialStore.open(tempDir.join("broker.db")));
		const handle = startAuthBroker({ storage, bind: "127.0.0.1:0", bearerTokens: [], bearerDigestsFile: digests });
		brokers.push({ handle, storage, declaration: allowAuthBrokerForTests(handle.url) });

		const publish = async (url: string, token: string) => {
			await fs.writeFile(`${file}.new`, JSON.stringify({ url, token }), { mode: 0o600 });
			await fs.rename(`${file}.new`, file);
		};
		await publish(handle.url, TOKEN);
		process.env.OMP_AUTH_BROKER_TOKEN_FILE = file;
		process.env.OMP_AUTH_BROKER_SNAPSHOT_TTL_MS = "60000";
		const cachePath = tempDir.join("snapshot.enc");
		const { store } = await openAuthCredentialStore({ brokerConfig: await resolveAuthBrokerConfig(), cachePath });
		cleanups.push(() => store.close());
		if (!(store instanceof RemoteAuthCredentialStore)) throw new Error("expected the live session broker store");
		expect((await store.client.fetchSnapshot()).status).toBe(200);

		await Bun.write(`${digests}.new`, Bun.SHA256.hash(next, "hex"));
		await fs.rename(`${digests}.new`, digests);
		const deadline = Date.now() + 5_000;
		for (;;) {
			const res = await fetch(`${handle.url}/v1/snapshot`, { headers: { Authorization: `Bearer ${next}` } });
			await res.body?.cancel();
			if (res.status === 200) break;
			if (Date.now() >= deadline) throw new Error("broker did not apply the new bearer");
			// Wait for the real filesystem watcher to observe the atomic replacement.
			await Bun.sleep(25);
		}
		await publish(handle.url, next);
		expect((await store.client.fetchSnapshot()).status).toBe(200);
		await flushAuthBrokerSnapshotCacheWrites();
		expect(await Bun.file(cachePath).exists()).toBe(false);

		await publish("http://127.0.0.1:1", next);
		await expect(store.client.fetchSnapshot()).rejects.toThrow("broker URL changed");
	}, 10_000);
});
