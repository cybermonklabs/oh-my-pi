import { Database } from "bun:sqlite";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import type { Model } from "@oh-my-pi/pi-ai";
import { MODELS_DEV_CATALOG_PROVIDER_IDS } from "@oh-my-pi/pi-catalog/provider-models";
import { ModelRegistry } from "../../../src/config/model-registry";
import { Settings } from "../../../src/config/settings";
import { AuthStorage, SqliteAuthCredentialStore } from "../../../src/session/auth-storage";
import type { ReplayOverlay } from "./contracts";
import { replayModelKey, replayModelsDevCatalog } from "./network-guard";

// The replay's discovery overlay. It is kept apart from network-guard.ts because it loads the product's
// ModelRegistry: the child's preload imports network-guard.ts before the CLI's own modules load, and imports
// nothing from here.

/**
 * The product's implicit keyless local discovery providers (ollama, llama.cpp, lm-studio, …): the providers an
 * isolated registry, with no models.yml and no disabled provider, discovers by itself. The product builds this list
 * inside `ModelRegistry`, so it is read through the registry's own `getDiscoverableProviders()`.
 */
function localDiscoveryProviders(): string[] {
	const dir = fs.mkdtempSync(path.join(os.tmpdir(), "replay-discovery-"));
	const auth = new AuthStorage(new SqliteAuthCredentialStore(new Database(":memory:")));
	try {
		const registry = new ModelRegistry(auth, path.join(dir, "models.yml"), { settings: Settings.isolated() });
		return registry.getDiscoverableProviders().sort();
	} finally {
		auth.close();
		fs.rmSync(dir, { recursive: true, force: true });
	}
}

/**
 * Startup discovery a pod's role layer leaves on, which the replay turns off so that no request leaves
 * the run: providers whose model lists need no key, the product's local discovery providers
 * (`localDiscoveryProviders`), every provider that reads the product's shared models.dev catalog except
 * the recorded models' own (`MODELS_DEV_CATALOG_PROVIDER_IDS`; one of them can otherwise start the shared
 * catalog request before the recorded provider does), and the Codex client version's npm refresh
 * (`PI_AI_CODEX_CLIENT_VERSION`, set to the product's own pin, the version a cold agent dir uses). The
 * recorded provider's own models.dev requests are answered in process with each recorded model's catalog
 * instead. No recorded model's provider is disabled.
 */
export function replayDiscoveryOverlay(models: readonly Model[]): ReplayOverlay {
	const modelsDevCatalogs: Record<string, string> = {};
	for (const model of models)
		modelsDevCatalogs[replayModelKey(model)] = new Bun.CryptoHasher("sha256")
			.update(replayModelsDevCatalog(model))
			.digest("hex");
	const recorded = new Set(models.map(model => model.provider));
	const keyless = ["alibaba-coding-plan", "charm-hyper", "commandcode", "kilo", "venice", "zenmux"];
	const local = localDiscoveryProviders();
	return {
		disabledProviders: [...new Set([...keyless, ...local, ...MODELS_DEV_CATALOG_PROVIDER_IDS])]
			.filter(provider => !recorded.has(provider))
			.sort(),
		localDiscoveryProviders: local,
		env: { PI_AI_CODEX_CLIENT_VERSION: "0.169.0" },
		modelsDevCatalogs,
		reason:
			"dispatch://INFRA-7923/comment/5544e3b4-562a-48fc-b536-c236366da3d2; reply to dispatch://INFRA-7923/comment/2bcc8460-c0b4-4f46-ad8e-8dd8ef9aadd6; reply to dispatch://INFRA-7923/comment/cf280a62-dad1-47ce-992f-a250e7594ed5; reply to dispatch://INFRA-7923/comment/8e8cc5fd-aa80-4fc1-93ba-8ac801f12c87",
	};
}
