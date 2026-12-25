import { Database } from "bun:sqlite";
import * as fs from "node:fs";
import * as path from "node:path";
import type { Model } from "@oh-my-pi/pi-ai";
import { ModelRegistry } from "../../../src/config/model-registry";
import { Settings } from "../../../src/config/settings";
import { AuthStorage, SqliteAuthCredentialStore } from "../../../src/session/auth-storage";
import { REPLAY_MODEL_BASE_URL, REPLAY_MODEL_STANDIN_AUTH } from "./network-guard";

export const FIXTURE_PROVIDER = "replay-fixture-gateway";
export const GEMINI_LIKE = { provider: FIXTURE_PROVIDER, id: "gemini-fixture-pro" } as const;
export const KIMI_LIKE = { provider: FIXTURE_PROVIDER, id: "kimi-fixture-thinking" } as const;

/**
 * A models.yml declaration, as a recorded one is shaped, of a gemini-like and a kimi-like model of invented names on
 * one openai-completions gateway, routed to the model stand-in. `change` sets or unsets (`undefined`) fields of the
 * provider and of the gemini-like model.
 */
export function fixtureDeclaration(
	change: { provider?: Record<string, unknown>; gemini?: Record<string, unknown> } = {},
): { providers: Record<string, Record<string, unknown>> } {
	return {
		providers: {
			[FIXTURE_PROVIDER]: {
				baseUrl: REPLAY_MODEL_BASE_URL,
				apiKey: REPLAY_MODEL_STANDIN_AUTH,
				api: "openai-completions",
				models: [
					{
						id: GEMINI_LIKE.id,
						name: "Gemini Fixture Pro",
						reasoning: true,
						input: ["text", "image"],
						contextWindow: 1_000_000,
						maxTokens: 65_536,
						...change.gemini,
					},
					{
						id: KIMI_LIKE.id,
						name: "Kimi Fixture Thinking",
						reasoning: true,
						input: ["text"],
						contextWindow: 262_144,
						maxTokens: 32_768,
					},
				],
				...change.provider,
			},
		},
	};
}

/** The model `model` names as the head's own registry resolves models.yml `config`, written into the new directory `dir`. */
export function headResolution(
	dir: string,
	config: unknown,
	model: { provider: string; id: string },
): Model | undefined {
	fs.mkdirSync(dir, { recursive: true });
	const file = path.join(dir, "models.yml");
	fs.writeFileSync(file, Bun.YAML.stringify(config));
	const auth = new AuthStorage(new SqliteAuthCredentialStore(new Database(":memory:")));
	try {
		return new ModelRegistry(auth, file, { settings: Settings.isolated() }).find(model.provider, model.id);
	} finally {
		auth.close();
	}
}
