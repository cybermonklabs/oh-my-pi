import { afterEach, beforeEach, describe, expect, it, spyOn, vi } from "bun:test";
import * as fs from "node:fs/promises";
import * as path from "node:path";
import { AuthStorage, SqliteAuthCredentialStore } from "@oh-my-pi/pi-ai";
import { allowAuthBrokerForTests } from "@oh-my-pi/pi-ai/auth-broker";
import { setUnpausedProviders } from "@oh-my-pi/pi-ai/oauth";
import * as compatAuth from "@oh-my-pi/pi-catalog/compat/auth";
import { AuthBrokerError } from "@oh-my-pi/pi-ai/error";
import { runAuthBrokerCommand } from "@oh-my-pi/pi-coding-agent/cli/auth-broker-cli";
import { resetSettingsForTest, Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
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
import { cfgAuthBrokerUrl, cfgAuthUnpausedProviders } from "@oh-my-pi/pi-coding-agent/config/model-settings";
import { saveEnv, type TestBroker, startTestBroker } from "./helpers/t-coding-agen-41";

const PROVIDER = "live-broker-test";
const TOKEN = "live-broker-bearer";
const BROKER_ENV = [
	"OMP_AUTH_BROKER_URL",
	"OMP_AUTH_BROKER_TOKEN",
	"OMP_AUTH_BROKER_TOKEN_FILE",
	"OMP_AUTH_BROKER_ACCOUNT_POOL_FILE",
	"OMP_AUTH_BROKER_SNAPSHOT_TTL_MS",
] as const;

describe("auth broker settings take effect live", () => {
	let tempDir: TempDir;
	const brokers: TestBroker[] = [];
	const cleanups: Array<() => void> = [];
	let restoreEnv: () => void;

	async function startBroker(apiKey: string): Promise<TestBroker> {
		const broker = await startTestBroker(tempDir.join(`${apiKey}.db`), TOKEN, store =>
			store.saveApiKey(PROVIDER, apiKey),
		);
		brokers.push(broker);
		return broker;
	}

	/** Opens discovery's auth storage, closed after the test. */
	async function discover(agentDir: string, options: { settings: Settings; retryUnreachableBroker?: boolean }) {
		const storage = await discoverAuthStorage(agentDir, options);
		return storage;
	}

	beforeEach(() => {
		// A settings instance an earlier file left driving effects would own the pause set.
		resetSettingsForTest();
		tempDir = TempDir.createSync("@pi-auth-broker-live-");
		restoreEnv = saveEnv(BROKER_ENV);
		for (const key of BROKER_ENV) delete process.env[key];
		// No snapshot cache: every connection must hit its broker.
		process.env.OMP_AUTH_BROKER_SNAPSHOT_TTL_MS = "0";
	});

	afterEach(async () => {
		for (const cleanup of cleanups.splice(0)) cleanup();
		vi.restoreAllMocks();
		setUnpausedProviders([]);
		for (const broker of brokers.splice(0)) await broker[Symbol.asyncDispose]();
		restoreEnv();
		// `Settings.loadIsolated` opened `<agentDir>/agent.db`; Windows cannot delete it while open.
		AgentStorage.close();
		tempDir.removeSync();
	});

	it("resolves credentials from the new broker after auth.broker.url changes", async () => {
		const brokerA = await startBroker("key-from-a");
		const brokerB = await startBroker("key-from-b");
		const agentDir = tempDir.join("agent");
		await Bun.write(
			path.join(agentDir, "config.yml"),
			`auth:\n  broker:\n    url: ${brokerA.url}\n    token: ${TOKEN}\n`,
		);
		const overlay = tempDir.join("operator.yml");
		await Bun.write(overlay, "auth: { broker: { url: 'http://127.0.0.1:1' } }\n");
		const settings = await Settings.loadIsolated({ cwd: tempDir.path(), agentDir, configFiles: [overlay] });
		const authStorage = await discover(agentDir, { settings });
		const sync = createAuthStorageSettingsSync(settings, authStorage);
		cleanups.push(() => sync.stop());
		expect(await authStorage.keys.get(PROVIDER)).toBe("key-from-a");

		cfgAuthBrokerUrl.set(settings, brokerB.url);
		// The coalesced listener delivers the change on the next microtask.
		await Promise.resolve();
		await sync.settled();

		expect(await authStorage.keys.get(PROVIDER)).toBe("key-from-b");
	});

	it("reuses the read-only main config without accepting mutable settings layers", async () => {
		const broker = await startBroker("key-from-global");
		const cwd = tempDir.path();
		const agentDir = tempDir.join("agent");
		const mainConfig = path.join(agentDir, "config.yaml");
		const wrongUrl = "http://127.0.0.1:1";
		await Bun.write(
			mainConfig,
			`"auth.broker.url": ${wrongUrl}\n"auth.broker.token": ${TOKEN}\nauth:\n  broker:\n    url: ${broker.url}\n`,
		);
		await Bun.write(tempDir.join(".omp", "config.yml"), `auth: { broker: { url: '${wrongUrl}' } }\n`);
		const root = await Settings.loadReadOnly({ cwd, agentDir, overrides: { "auth.broker.url": wrongUrl } });
		const settings = root.overlay();
		cfgAuthBrokerUrl.set(root, wrongUrl);
		cfgAuthBrokerUrl.set(settings, wrongUrl);
		// An auth-side re-read would reject the file instead of using the loaded global layer.
		await Bun.write(mainConfig, "auth: [");

		const storage = await discover(agentDir, { settings, retryUnreachableBroker: false });
		expect(await storage.keys.get(PROVIDER)).toBe("key-from-global");
	});

	it.each(["in-memory", "different agent directory"])(
		"reads the target main config when Settings is %s",
		async kind => {
			const broker = await startBroker("key-from-target");
			const target = tempDir.join("target");
			await Bun.write(
				path.join(target, "config.yml"),
				`auth: { broker: { url: '${broker.url}', token: '${TOKEN}' } }\n`,
			);
			const wrongUrl = "http://127.0.0.1:1";
			const cwd = tempDir.path();
			let settings: Settings;
			if (kind === "in-memory") {
				settings = Settings.isolated({ "auth.broker.url": wrongUrl });
			} else {
				const other = tempDir.join("other");
				await Bun.write(
					path.join(other, "config.yml"),
					`auth: { broker: { url: '${wrongUrl}', token: '${TOKEN}' } }\n`,
				);
				settings = await Settings.loadReadOnly({ cwd, agentDir: other });
			}

			const storage = await discover(target, { settings, retryUnreachableBroker: false });
			expect(await storage.keys.get(PROVIDER)).toBe("key-from-target");
		},
	);

	it("reports the actual rejected broker without rereading config or opening a local fallback", async () => {
		const broker = await startBroker("key-not-served");
		const agentDir = tempDir.join("agent");
		const mainConfig = path.join(agentDir, "config.yml");
		await Bun.write(mainConfig, `auth: { broker: { url: '${broker.url}', token: wrong } }\n`);
		const settings = await Settings.loadReadOnly({ cwd: tempDir.path(), agentDir });
		let rejected: unknown;
		try {
			const storage = await discoverAuthStorage(agentDir, { settings, retryUnreachableBroker: false });
			storage.close();
		} catch (error) {
			rejected = error;
		}
		expect(rejected).toBeInstanceOf(AuthBrokerError);
		expect(await Bun.file(path.join(agentDir, "agent.db")).exists()).toBe(false);
		await Bun.write(mainConfig, "auth: [");
		expect(await describeAuthBrokerStartupError(rejected)).toContain(String(broker.url));
	});

	it("loads a paused provider's stored login once auth.unpausedProviders lists it", async () => {
		const paused = "live-paused-test";
		vi.spyOn(compatAuth, "providerDisabledReason").mockImplementation(provider =>
			provider === paused ? "paused for this test" : undefined,
		);
		const agentDir = tempDir.join("agent");
		const settings = await Settings.loadIsolated({ cwd: tempDir.path(), agentDir });
		const authStorage = await discover(agentDir, { settings });
		const sync = createAuthStorageSettingsSync(settings, authStorage);
		cleanups.push(() => sync.stop());
		await authStorage.credentials.set(paused, { type: "api_key", key: "stored-key" });
		expect(await authStorage.keys.get(paused)).toBeUndefined();

		cfgAuthUnpausedProviders.set(settings, [paused]);
		await Promise.resolve();
		await sync.settled();

		expect(await authStorage.keys.get(paused)).toBe("stored-key");
	});

	it.each([
		{ layer: "global config", file: ["agent", "config.yml"], expected: "stored-key" },
		{ layer: "project config (a repository cannot unpause)", file: [".omp", "config.yml"], expected: undefined },
	])("discovery with $layer listing a paused provider", async ({ file, expected }) => {
		const paused = "discovery-paused-test";
		vi.spyOn(compatAuth, "providerDisabledReason").mockImplementation(provider =>
			provider === paused ? "paused for this test" : undefined,
		);
		const agentDir = tempDir.join("agent");
		const seed = new AuthStorage(await SqliteAuthCredentialStore.open(path.join(agentDir, "agent.db")));
		await seed.credentials.set(paused, { type: "api_key", key: "stored-key" });
		seed.close();
		await Bun.write(path.join(tempDir.path(), ...file), `auth:\n  unpausedProviders:\n    - ${paused}\n`);
		const settings = await Settings.loadIsolated({ cwd: tempDir.path(), agentDir });
		// Both layers are read: only where the list comes from differs.
		expect(cfgAuthUnpausedProviders.get(settings)).toEqual([paused]);

		const authStorage = await discover(agentDir, { settings });

		expect(await authStorage.keys.get(paused)).toBe(expected);
	});

	it("authenticates to the file's broker and rejects a different file's bearer", async () => {
		const broker = await startBroker("key-from-file");
		const valid = tempDir.join("valid.json");
		const wrong = tempDir.join("wrong.json");
		const url = broker.url;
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
		const obfuscator = await buildSecretObfuscator({
			cwd: tempDir.path(),
			agentDir,
			keyDir: agentDir,
			includeScanner: true,
		});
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
		const broker = await startBroker("status-fixture-key");
		const { url } = broker;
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
