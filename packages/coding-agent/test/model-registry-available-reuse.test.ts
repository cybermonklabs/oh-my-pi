import { afterEach, expect, it } from "bun:test";
import * as path from "node:path";
import { ModelRegistry } from "@oh-my-pi/pi-coding-agent/config/model-registry";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { AuthStorage } from "@oh-my-pi/pi-coding-agent/session/auth-storage";
import { TempDir } from "@oh-my-pi/pi-utils";

const definition = {
	name: "Fixture",
	reasoning: false,
	input: ["text"] as ["text"],
	cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
	contextWindow: 8192,
	maxTokens: 1024,
};

const tempDirs: TempDir[] = [];
const authStorages: AuthStorage[] = [];

afterEach(async () => {
	for (const authStorage of authStorages.splice(0)) authStorage.close();
	await Promise.all(tempDirs.splice(0).map(tempDir => tempDir.remove().catch(() => {})));
});

async function registryWithHome(prefix: string) {
	const tempDir = TempDir.createSync(prefix);
	tempDirs.push(tempDir);
	const authStorage = await AuthStorage.create(path.join(tempDir.path(), "auth.db"));
	authStorages.push(authStorage);
	const registry = new ModelRegistry(authStorage, path.join(tempDir.path(), "models.yml"), {
		settings: Settings.isolated(),
	});
	return { authStorage, registry };
}

it("a composed catalog's available list is the same array while nothing it reads changes", async () => {
	const { authStorage, registry } = await registryWithHome("@available-reuse-composed-");
	registry.registerProvider("reuse-a", {
		api: "openai-completions",
		baseUrl: "https://a.example.invalid/v1",
		apiKey: "key-a",
		models: [{ ...definition, id: "alpha" }],
	});
	registry.getAll();
	const first = registry.getAvailable();
	expect(first.some(model => model.provider === "reuse-a" && model.id === "alpha")).toBe(true);
	for (let i = 0; i < 5; i++) expect(registry.getAvailable()).toBe(first);

	authStorage.keys.setRuntime("anthropic", "key-anthropic");
	const afterLogin = registry.getAvailable();
	expect(afterLogin).not.toBe(first);
	expect(afterLogin.some(model => model.provider === "anthropic")).toBe(true);
	expect(registry.getAvailable()).toBe(afterLogin);
});

it("a registry that never listed every model returns the same available array on each read", async () => {
	const { authStorage, registry } = await registryWithHome("@available-reuse-lazy-");
	authStorage.keys.setRuntime("anthropic", "key-anthropic");
	const first = registry.getAvailable();
	expect(first.some(model => model.provider === "anthropic")).toBe(true);
	for (let i = 0; i < 5; i++) expect(registry.getAvailable()).toBe(first);
});
