/**
 * Test helper for the credentials of the live-provider legs: API keys and OAuth logins.
 *
 * The live legs are off unless E2E is 1 (or true, yes, on); E2E=0 keeps them off.
 *
 * The test preload starts every `bun test` process without the names the product reads, some
 * provider keys among them (`OPENAI_API_KEY`, `OPENROUTER_API_KEY`, the Google and AWS names), and
 * with an agent directory of its own, and keeps every `OMP_TEST_*` name (scripts/test-env.ts). So a
 * live leg takes its credential from:
 * - an API key from `OMP_TEST_<NAME>`, for example `OMP_TEST_OPENAI_API_KEY` for `OPENAI_API_KEY`,
 *   else from `<NAME>` itself when the preload keeps it (`ANTHROPIC_API_KEY`, `GEMINI_API_KEY`,
 *   `MISTRAL_API_KEY` and the other names the product source does not read);
 * - OAuth logins and stored keys from the auth file `OMP_TEST_AUTH_DB` names, for example
 *   `OMP_TEST_AUTH_DB=$HOME/.omp/agent/testauth.db`. OAuth tokens are refreshed if expired and saved
 *   back to that file.
 *
 * A key given out here never shows in a provider error the process reads (./helpers/key-mask.ts).
 */
import * as fs from "node:fs/promises";
import { getOAuthApiKey } from "@oh-my-pi/pi-ai/oauth";
import type { OAuthCredentials, OAuthProvider } from "@oh-my-pi/pi-ai/oauth/types";
import { $flag, isEnoent } from "@oh-my-pi/pi-utils";
import { maskKey } from "./helpers/key-mask";

/**
 * The API key for `envVar` (for example `OPENAI_API_KEY`) when E2E is 1: from `OMP_TEST_<envVar>`,
 * else from `envVar` itself (a runner can hand a model token over as `ANTHROPIC_API_KEY`). It also
 * sets `envVar` to that key in this process, where the provider reads it. Use this in skipIf
 * conditions: `describe.skipIf(!e2eApiKey("OPENAI_API_KEY"))(...)`
 */
export function e2eApiKey(envVar: string): string | undefined {
	if (!$flag("E2E")) return undefined;
	const key = Bun.env[`OMP_TEST_${envVar}`] || Bun.env[envVar];
	if (!key) return undefined;
	Bun.env[envVar] = key;
	maskKey(key, envVar);
	return key;
}

/** The auth file of the OAuth logins and stored keys, from `OMP_TEST_AUTH_DB`; none when unset. */
const AUTH_PATH = Bun.env.OMP_TEST_AUTH_DB || undefined;

type ApiKeyCredential = {
	type: "api_key";
	key: string;
};

type OAuthCredentialEntry = {
	type: "oauth";
} & OAuthCredentials;

type AuthCredential = ApiKeyCredential | OAuthCredentialEntry;

type AuthStorage = Record<string, AuthCredential>;

async function loadAuthStorage(): Promise<AuthStorage> {
	if (!AUTH_PATH) return {};
	try {
		const content = await Bun.file(AUTH_PATH).text();
		return JSON.parse(content);
	} catch (err) {
		if (isEnoent(err)) return {};
		throw err;
	}
}

async function saveAuthStorage(path: string, storage: AuthStorage): Promise<void> {
	await Bun.write(path, JSON.stringify(storage, null, 2));
	await fs.chmod(path, 0o600);
}

/**
 * Resolve API key for a provider from the auth file `OMP_TEST_AUTH_DB` names
 *
 * For API key credentials, returns the key directly.
 * For OAuth credentials, returns the access token (refreshing if expired and saving back).
 *
 * For google-gemini-cli and google-antigravity, returns JSON-encoded { token, projectId }
 */
export async function resolveApiKey(provider: string): Promise<string | undefined> {
	if (!$flag("E2E")) return undefined;

	const storage = await loadAuthStorage();
	const entry = storage[provider];

	if (!entry) return undefined;

	if (entry.type === "api_key") {
		maskKey(entry.key, `${provider} key`);
		return entry.key;
	}

	if (entry.type === "oauth") {
		// Build OAuthCredentials record for getOAuthApiKey
		const oauthCredentials: Record<string, OAuthCredentials> = {};
		for (const [key, value] of Object.entries(storage)) {
			if (value.type === "oauth") {
				const { type: _, ...creds } = value;
				oauthCredentials[key] = creds;
			}
		}

		const result = await getOAuthApiKey(provider as OAuthProvider, oauthCredentials);
		if (!result) return undefined;

		// Save refreshed credentials back to the auth file
		storage[provider] = { type: "oauth", ...result.newCredentials };
		if (AUTH_PATH) await saveAuthStorage(AUTH_PATH, storage);

		maskKey(result.apiKey, `${provider} key`);
		maskKey(result.newCredentials.access, `${provider} token`);
		maskKey(result.newCredentials.refresh, `${provider} refresh token`);
		return result.apiKey;
	}

	return undefined;
}
