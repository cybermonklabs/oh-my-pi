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
 *   `OMP_TEST_AUTH_DB=$HOME/.omp/agent/testauth.db`. An expired OAuth login is refreshed here, as the
 *   product's AuthStorage refreshes one (`getOAuthApiKey` refuses an expired login), and saved back to
 *   that file.
 * A setting that is not a secret (a region, a profile, a project) comes from `e2eSetting`, by the same
 * names.
 *
 * A secret given out here never shows in a response the process reads (./helpers/key-mask.ts). The token exchange of
 * a refresh and the write that follows it are the exception: they run unmasked, so the auth file holds the
 * credentials the endpoint sent and never a mask. The file is replaced whole (a new file renamed over it), under a
 * lock, and a refresh never replaces a login another process refreshed later.
 */
import * as fs from "node:fs/promises";
import { getOAuthApiKey, normalizeOAuthCredentialExpiry, refreshOAuthToken } from "@oh-my-pi/pi-ai/oauth";
import type { OAuthCredentials, OAuthProvider } from "@oh-my-pi/pi-ai/oauth/types";
import { $flag, isEnoent } from "@oh-my-pi/pi-utils";
import { maskKey, withoutMasking } from "./helpers/key-mask";

/**
 * The API key for `envVar` (for example `OPENAI_API_KEY`) when E2E is 1: from `OMP_TEST_<envVar>`,
 * else from `envVar` itself (a runner can hand a model token over as `ANTHROPIC_API_KEY`). It also
 * sets `envVar` to that key in this process, where the provider reads it. Use this in skipIf
 * conditions: `describe.skipIf(!e2eApiKey("OPENAI_API_KEY"))(...)`
 */
export function e2eApiKey(envVar: string): string | undefined {
	const key = e2eSetting(envVar);
	if (key) maskKey(key, envVar);
	return key;
}

/**
 * The value of a setting that is not a secret, `envVar` (for example `AWS_REGION`), when E2E is 1: read and set as
 * `e2eApiKey` reads and sets a key, and not masked, so a response that repeats it (a model naming its region) arrives
 * as it came.
 */
export function e2eSetting(envVar: string): string | undefined {
	if (!$flag("E2E")) return undefined;
	const value = Bun.env[`OMP_TEST_${envVar}`] || Bun.env[envVar];
	if (!value) return undefined;
	Bun.env[envVar] = value;
	return value;
}

type ApiKeyCredential = {
	type: "api_key";
	key: string;
};

type OAuthCredentialEntry = {
	type: "oauth";
	/**
	 * When this helper sent the token exchange that issued this login, in epoch ms: the endpoint issues the login after
	 * it. Absent from a login a person wrote. A save replaces a stored login only when the stored one is not newer.
	 */
	issuedAt?: number;
} & OAuthCredentials;

type AuthCredential = ApiKeyCredential | OAuthCredentialEntry;

type AuthStorage = Record<string, AuthCredential>;

async function loadAuthStorage(path: string | undefined): Promise<AuthStorage> {
	if (!path) return {};
	try {
		const content = await Bun.file(path).text();
		return JSON.parse(content);
	} catch (err) {
		if (isEnoent(err)) return {};
		throw err;
	}
}

/**
 * Write `storage` to `path` whole or not at all: into a new file beside it (mode 0600 from the start), flushed to the
 * disk, then renamed over `path`. A reader never sees part of a file, and a writer killed on the way leaves `path` as
 * it was.
 */
async function saveAuthStorage(path: string, storage: AuthStorage): Promise<void> {
	const temporary = `${path}.${process.pid}.${crypto.randomUUID()}.tmp`;
	await fs.writeFile(temporary, "", { flag: "wx", mode: 0o600 });
	try {
		await Bun.write(temporary, JSON.stringify(storage, null, 2));
		const written = await fs.open(temporary, "r+");
		try {
			await written.sync();
		} finally {
			await written.close();
		}
		await fs.rename(temporary, path);
	} catch (error) {
		await fs.rm(temporary, { force: true });
		throw error;
	}
}

/** How long a writer waits for the auth file's lock before it gives up, and how long a lock it finds may be held. */
const LOCK_WAIT_MS = 10_000;

/**
 * Hold `<path>.lock` while `write` runs, so two writers of the auth file do not overwrite each other. A lock older
 * than the wait is left by a process that died with it: it is removed and taken. The lock is released whether `write`
 * returns or throws.
 */
async function withAuthFileLock<T>(path: string, write: () => Promise<T>): Promise<T> {
	const lock = `${path}.lock`;
	const until = Date.now() + LOCK_WAIT_MS;
	for (;;) {
		try {
			const held = await fs.open(lock, "wx");
			await held.close();
			break;
		} catch (err) {
			if (!(err instanceof Error && "code" in err && err.code === "EEXIST")) throw err;
			const held = await fs.stat(lock).catch(error => (isEnoent(error) ? undefined : Promise.reject(error)));
			if (held && Date.now() - held.mtimeMs > LOCK_WAIT_MS) {
				await fs.rm(lock, { force: true });
				continue;
			}
			if (Date.now() >= until) throw new Error(`${lock} is still held after ${LOCK_WAIT_MS} ms`);
			await Bun.sleep(5);
		}
	}
	try {
		return await write();
	} finally {
		await fs.rm(lock, { force: true });
	}
}

/**
 * Resolve API key for a provider from the auth file `OMP_TEST_AUTH_DB` names
 *
 * For API key credentials, returns the key directly.
 * For OAuth credentials, returns the access token: an expired login is refreshed first and saved back.
 *
 * For google-gemini-cli and google-antigravity, returns JSON-encoded { token, projectId }
 */
export async function resolveApiKey(provider: string): Promise<string | undefined> {
	if (!$flag("E2E")) return undefined;

	// The auth file of the OAuth logins and stored keys, from `OMP_TEST_AUTH_DB`; none when unset.
	const authPath = Bun.env.OMP_TEST_AUTH_DB || undefined;
	const storage = await loadAuthStorage(authPath);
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
				const { type: _, issuedAt: __, ...creds } = value;
				oauthCredentials[key] = creds;
			}
		}
		// getOAuthApiKey refuses an expired login: the product's AuthStorage refreshes one before it asks, and so does
		// this helper.
		const stored = oauthCredentials[provider];
		const expired = stored !== undefined && Date.now() >= normalizeOAuthCredentialExpiry(provider, stored).expires;
		// An exchange sent now returns a login issued after this moment.
		const issuedAt = expired ? Date.now() : entry.issuedAt;
		// The exchange and the key it returns read the endpoint's own bytes: a credential the mask changed would be
		// stored in place of the one the endpoint sent, and the login would be lost.
		const result = await withoutMasking(async () => {
			if (expired) {
				maskKey(stored.refresh, `${provider} refresh token`);
				oauthCredentials[provider] = await refreshOAuthToken(provider as OAuthProvider, stored);
			}
			return await getOAuthApiKey(provider as OAuthProvider, oauthCredentials);
		});
		if (!result) return undefined;
		maskKey(result.apiKey, `${provider} key`);
		maskKey(result.newCredentials.access, `${provider} token`);
		maskKey(result.newCredentials.refresh, `${provider} refresh token`);

		// Save the credentials, refreshed ones included, back to the auth file. The exchange took time, in which
		// another writer could have changed the file: it is read again under its lock, and only this provider's entry
		// is replaced, and only when the stored login is not newer than this one (another process sent its exchange
		// later). A newer stored login is kept, and its key is the one returned.
		let apiKey = result.apiKey;
		if (authPath) {
			const newer = await withAuthFileLock(authPath, async () => {
				const current = await loadAuthStorage(authPath);
				const saved = current[provider];
				if (saved?.type === "oauth" && (saved.issuedAt ?? 0) > (issuedAt ?? 0)) return saved;
				current[provider] = { type: "oauth", ...result.newCredentials, ...(issuedAt ? { issuedAt } : {}) };
				await saveAuthStorage(authPath, current);
				return undefined;
			});
			if (newer) {
				const { type: _, issuedAt: __, ...credentials } = newer;
				const kept = await withoutMasking(() =>
					getOAuthApiKey(provider as OAuthProvider, { ...oauthCredentials, [provider]: credentials }),
				);
				if (kept) {
					maskKey(kept.apiKey, `${provider} key`);
					maskKey(kept.newCredentials.access, `${provider} token`);
					maskKey(kept.newCredentials.refresh, `${provider} refresh token`);
					apiKey = kept.apiKey;
				}
			}
		}
		return apiKey;
	}

	return undefined;
}
