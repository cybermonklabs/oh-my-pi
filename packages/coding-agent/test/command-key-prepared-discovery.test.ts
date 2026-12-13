import { afterEach, beforeEach, describe, expect, test, vi } from "bun:test";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { getProviderDefinition } from "@oh-my-pi/pi-ai/registry";
import { createApiKeyReread } from "@oh-my-pi/pi-ai/utils/call-key";
import { PROVIDER_DESCRIPTORS } from "@oh-my-pi/pi-catalog/provider-models";
import { ModelRegistry } from "../src/config/model-registry";
import { clearConfigValueCache } from "../src/config/resolve-config-value";
import { AuthStorage } from "../src/session/auth-storage";
import { type FakeClocks, type KeySource, keySource, sentCredential, useFakeClocks } from "./helpers/command-key";

describe("command-key prepared discovery", () => {
	let dir: string;
	let auth: AuthStorage;
	let source: KeySource;
	let clocks: FakeClocks;

	beforeEach(async () => {
		dir = fs.mkdtempSync(path.join(os.tmpdir(), "command-key-prepared-"));
		auth = await AuthStorage.create(":memory:");
		source = keySource(dir, "prepared");
		clocks = useFakeClocks();
	});

	afterEach(() => {
		vi.restoreAllMocks();
		clearConfigValueCache();
		auth.close();
		fs.rmSync(dir, { recursive: true, force: true });
	});

	for (const provider of ["muse-code", "bedrock-mantle"] as const) {
		for (const age of [2, undefined]) {
			test(`${provider} prepared discovery ${age === undefined ? "preserves unlimited commands" : "rebuilds wire credentials from the current source"}`, async () => {
				const encoded = (n: number) =>
					provider === "muse-code"
						? JSON.stringify({ apiKey: source.token(n), oauthAccessToken: `account-${n}` })
						: source.token(n);
				source.emit(encoded(1));
				const modelsPath = path.join(dir, "models.json");
				await Bun.write(
					modelsPath,
					JSON.stringify({
						providers: {
							"prepared-source": {
								api: "openai-completions",
								baseUrl: "https://prepared.example/v1",
								apiKey: `!${source.command}`,
								apiKeyMaxAgeSeconds: age,
								models: [{ id: "fixture-model" }],
							},
						},
					}),
				);
				const registry = new ModelRegistry(auth, modelsPath);
				const selected = await registry.getApiKeyWithCredentialForProvider("prepared-source");
				if (!selected) throw new Error("Missing prepared discovery credential");
				const reread = createApiKeyReread(registry.resolver("prepared-source"), selected);
				const sent: string[] = [];
				const config = {
					apiKey: selected.apiKey,
					rereadApiKey: reread ? async () => (await reread()).apiKey : undefined,
					fetch: async (input: string | URL | Request, init?: RequestInit) => {
						sent.push(sentCredential(input, init));
						if (sent.length === 1) {
							source.emit(encoded(2));
							clocks.monotonicMs += 3_000;
							clocks.wallMs += 3_000;
						}
						return Response.json({ data: [] });
					},
				};
				const prepared = getProviderDefinition(provider)!.prepareModelDiscovery!(config);
				const manager = PROVIDER_DESCRIPTORS.find(row => row.providerId === provider)!.createModelManagerOptions(
					prepared,
				);
				await manager.fetchDynamicModels!();
				await manager.fetchDynamicModels!();
				expect(sent).toEqual([source.token(1), source.token(age === undefined ? 1 : 2)]);
				if (age === undefined) expect(source.runs()).toBe(1);
			});
		}
	}

	test("malformed Muse discovery credentials fail before an upstream send", () => {
		expect(() =>
			getProviderDefinition("muse-code")!.prepareModelDiscovery!({ apiKey: ["malformed", "fixture"].join("-") }),
		).toThrow("Muse Code credential is invalid");
	});
});
