import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { AuthStorage } from "@oh-my-pi/pi-ai/auth-storage";
import { removeWithRetries } from "../../utils/src/temp";

// Providers no environment variable or bundled rule names, so only what a test stores picks their key.
const PROVIDER = "s11-version-provider";
const OTHER = "s11-version-other";

describe("AuthStorage keys.version", () => {
	let tempDir = "";
	const opened: AuthStorage[] = [];
	const open = async () => {
		const storage = await AuthStorage.create(path.join(tempDir, "agent.db"));
		opened.push(storage);
		return storage;
	};
	const login = (storage: AuthStorage, provider: string, key: string) =>
		storage.credentials.set(provider, { type: "api_key", key, source: "login" });

	beforeEach(async () => {
		tempDir = await fs.mkdtemp(path.join(os.tmpdir(), "pi-ai-auth-key-version-"));
	});

	afterEach(async () => {
		for (const storage of opened.splice(0)) storage.close();
		if (tempDir) await removeWithRetries(tempDir);
	});

	test("a login moves it, and a change of account and back still differs from the start", async () => {
		const storage = await open();
		const signedOut = storage.keys.version(PROVIDER);
		await login(storage, PROVIDER, "s11-key-a");
		const accountA = storage.keys.version(PROVIDER);
		await login(storage, PROVIDER, "s11-key-b");
		await login(storage, PROVIDER, "s11-key-a");
		const backToA = storage.keys.version(PROVIDER);
		expect(new Set([signedOut, accountA, backToA]).size).toBe(3);
		// Storing the same credential again changes nothing.
		await login(storage, PROVIDER, "s11-key-a");
		expect(storage.keys.version(PROVIDER)).toBe(backToA);
	});

	test("another provider's login leaves it", async () => {
		const storage = await open();
		await login(storage, PROVIDER, "s11-key-a");
		const before = storage.keys.version(PROVIDER);
		await login(storage, OTHER, "s11-other-key");
		expect(storage.keys.version(PROVIDER)).toBe(before);
	});

	test("a models.yml reload that keeps the key leaves it; a new config or runtime key moves it", async () => {
		const storage = await open();
		storage.keys.setConfig(PROVIDER, "s11-config-key");
		const configured = storage.keys.version(PROVIDER);
		// The registry reloads models.yml by clearing every config key, then setting each again.
		storage.keys.clearConfig();
		storage.keys.setConfig(PROVIDER, "s11-config-key");
		expect(storage.keys.version(PROVIDER)).toBe(configured);
		storage.keys.setConfig(PROVIDER, "s11-config-key-2");
		const reconfigured = storage.keys.version(PROVIDER);
		expect(reconfigured).not.toBe(configured);
		storage.keys.setRuntime(PROVIDER, "s11-runtime-key");
		expect(storage.keys.version(PROVIDER)).not.toBe(reconfigured);
	});

	test("a login another process commits moves it once this process adopts it", async () => {
		const storage = await open();
		const otherProcess = await open();
		await login(storage, PROVIDER, "s11-key-a");
		const before = storage.keys.version(PROVIDER);
		await login(otherProcess, PROVIDER, "s11-key-b");
		await storage.credentials.poll();
		expect(storage.keys.version(PROVIDER)).not.toBe(before);
	});
});
