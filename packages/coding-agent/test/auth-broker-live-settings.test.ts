import { afterEach, beforeEach, describe, expect, it, spyOn } from "bun:test";
import * as fs from "node:fs/promises";
import * as path from "node:path";
import { AuthStorage, SqliteAuthCredentialStore } from "@oh-my-pi/pi-ai";
import { type AuthBrokerServerHandle, allowAuthBrokerForTests, startAuthBroker } from "@oh-my-pi/pi-ai/auth-broker";
import { runAuthBrokerCommand } from "@oh-my-pi/pi-coding-agent/cli/auth-broker-cli";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { discoverAuthStorage } from "@oh-my-pi/pi-coding-agent/sdk";
import { buildSecretObfuscator, deobfuscateToolArguments } from "@oh-my-pi/pi-coding-agent/secrets";
import { SessionStoreMasker } from "@oh-my-pi/pi-coding-agent/secrets/session-store-mask";
import { AgentStorage } from "@oh-my-pi/pi-coding-agent/session/agent-storage";
import {
	createAuthStorageSettingsSync,
	describeAuthBrokerStartupError,
	resolveAuthBrokerConfig,
} from "@oh-my-pi/pi-coding-agent/session/auth-broker-config";
import { StreamRedactor } from "@oh-my-pi/pi-coding-agent/stream/redactor";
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
		await expect(resolveAuthBrokerConfig()).resolves.toEqual({ url, token: "wrong-bearer" });
		await expect(discoverAuthStorage(agentDir)).rejects.toThrow("401");

		process.env.OMP_AUTH_BROKER_TOKEN_FILE = valid;
		await expect(resolveAuthBrokerConfig()).resolves.toEqual({ url, token: TOKEN });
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

		await expect(resolveAuthBrokerConfig()).resolves.toEqual(before);
		await fs.rename(replacement, file);
		await expect(resolveAuthBrokerConfig()).resolves.toEqual(after);
		await fs.unlink(file);
		await expect(resolveAuthBrokerConfig()).rejects.toThrow("OMP_AUTH_BROKER_TOKEN_FILE");
	});

	it("masks a bearer discovered before startup even after the file rotates", async () => {
		const agentDir = tempDir.join("agent");
		const file = tempDir.join("broker.json");
		const url = "https://origin.example";
		const first = "first-discovered-broker-fixture";
		const next = "next-discovered-broker-fixture";
		using _broker = allowAuthBrokerForTests(url);
		process.env.OMP_AUTH_BROKER_TOKEN_FILE = file;
		await fs.writeFile(file, JSON.stringify({ url, token: first }), { mode: 0o600 });
		expect(await resolveAuthBrokerConfig()).toEqual({ url, token: first });
		await fs.writeFile(file, JSON.stringify({ url, token: next }));

		const text = `bearers ${first} and ${next}`;
		const obfuscator = await buildSecretObfuscator(tempDir.path(), agentDir, agentDir);
		if (!obfuscator) throw new Error("Missing secret obfuscator");
		const masked = obfuscator.obfuscate(text);
		expect(masked.includes(first) || masked.includes(next)).toBe(false);
		expect(deobfuscateToolArguments(obfuscator, { text: masked })).toEqual({ text });

		const redactor = await StreamRedactor.load(tempDir.path(), []);
		expect(redactor.redactRow(text)).toBe("bearers •••••• and ••••••");
		const masker = new SessionStoreMasker({ agentDir });
		expect(masker.snapshot(tempDir.path()).maskText(text)).toBe(
			"bearers [REDACTED:file:OMP_AUTH_BROKER_TOKEN_FILE] and [REDACTED:file:OMP_AUTH_BROKER_TOKEN_FILE]",
		);

		const latest = "latest-discovered-broker-fixture";
		await fs.writeFile(file, JSON.stringify({ url, token: latest }));
		const afterRotation = obfuscator.obfuscate(`${text} and ${latest}`);
		expect([first, next, latest].some(value => afterRotation.includes(value))).toBe(false);
		expect(deobfuscateToolArguments(obfuscator, { text: masked })).toEqual({ text });
		expect(deobfuscateToolArguments(obfuscator, { text: afterRotation })).toEqual({ text: `${text} and ${latest}` });
	});

	it.each([false, true])("reports an oversized credential safely (JSON=%s)", async json => {
		const file = tempDir.join("private-broker-config.json");
		const broker = await startBroker(tempDir.path(), "status-fixture-key");
		brokers.push(broker);
		const { url } = broker.handle;
		const token = TOKEN;
		process.env.OMP_AUTH_BROKER_TOKEN_FILE = file;
		const prefix = JSON.stringify({ url, token });
		await fs.writeFile(file, prefix.padEnd(1024 * 1024, " "), { mode: 0o600 });
		expect(await resolveAuthBrokerConfig()).toEqual({ url, token });
		await fs.appendFile(file, " ");

		const exitCode = process.exitCode;
		const stdout = spyOn(process.stdout, "write").mockReturnValue(true);
		const stderr = spyOn(process.stderr, "write").mockReturnValue(true);
		try {
			await runAuthBrokerCommand({ action: "status", flags: { json } });
			const output = (json ? stdout : stderr).mock.calls.map(([text]) => String(text)).join("");
			const message = "OMP_AUTH_BROKER_TOKEN_FILE must be at most 1 MiB.";
			if (json) expect(JSON.parse(output)).toEqual({ ok: false, error: message });
			else expect(output).toBe(`${message}\n`);
			expect((json ? stderr : stdout).mock.calls).toHaveLength(0);
			expect(process.exitCode).toBe(1);
		} finally {
			process.exitCode = exitCode ?? 0;
			stdout.mockRestore();
			stderr.mockRestore();
		}
	});

	it("refuses a credential that grows between its descriptor stat and read", async () => {
		const file = tempDir.join("broker.json");
		const url = "https://origin.example";
		using _broker = allowAuthBrokerForTests(url);
		process.env.OMP_AUTH_BROKER_TOKEN_FILE = file;
		await fs.writeFile(file, JSON.stringify({ url, token: "growing-broker-fixture" }), { mode: 0o600 });
		const open = fs.open;
		const openings = spyOn(fs, "open").mockImplementation(async (...args) => {
			const handle = await open(...args);
			if (args[0] === file) {
				const stat = handle.stat.bind(handle);
				const statThenGrow = async (...options: Parameters<fs.FileHandle["stat"]>) => {
					const beforeGrowth = await stat(...options);
					await fs.appendFile(file, " ");
					return beforeGrowth;
				};
				spyOn(handle, "stat").mockImplementation(statThenGrow as fs.FileHandle["stat"]);
			}
			return handle;
		});
		try {
			await expect(resolveAuthBrokerConfig()).rejects.toThrow("must not grow while it is read");
		} finally {
			openings.mockRestore();
		}
	});

	it("maps credential-file errors to a safe startup message", async () => {
		const file = tempDir.join("private-broker-config.json");
		const sentinel = "unquotedFixtureToken";
		await fs.writeFile(file, `{\"url\":\"https://origin.example\",\"token\":${sentinel}}`, { mode: 0o600 });
		using _broker = allowAuthBrokerForTests("https://origin.example");
		process.env.OMP_AUTH_BROKER_TOKEN_FILE = file;
		try {
			await discoverAuthStorage(tempDir.join("agent"));
			throw new Error("started with a bad credential file");
		} catch (error) {
			const message = await describeAuthBrokerStartupError(error);
			expect(message).toContain("OMP_AUTH_BROKER_TOKEN_FILE");
			expect(message).toContain("valid JSON");
			expect(message).not.toContain(sentinel);
			expect(message).not.toContain(file);
			expect(Bun.inspect(error)).not.toContain(sentinel);
		}
		expect(await describeAuthBrokerStartupError(new Error("unrelated"))).toBeNull();
	});
});
