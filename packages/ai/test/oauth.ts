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
 * credentials the endpoint sent and never a mask; an exchange the endpoint refuses is reported with every secret in
 * it masked. The file is replaced whole (a new file renamed over it, which the next write removes when a killed writer
 * left it), under a lock, and a refresh saves its login as a compare and swap: only while the file still holds the
 * login this process read before it refreshed, byte for byte. A login another process saved in the meantime is kept
 * and used.
 */
import * as fs from "node:fs/promises";
import * as path from "node:path";
import { getOAuthApiKey, normalizeOAuthCredentialExpiry, refreshOAuthToken } from "@oh-my-pi/pi-ai/oauth";
import type { OAuthCredentials, OAuthProvider } from "@oh-my-pi/pi-ai/oauth/types";
import { $flag, isEnoent } from "@oh-my-pi/pi-utils";
import { maskedError, maskKey, withoutMasking } from "./helpers/key-mask";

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
} & OAuthCredentials;

type AuthCredential = ApiKeyCredential | OAuthCredentialEntry;

type AuthStorage = Record<string, AuthCredential>;

async function loadAuthStorage(path: string | undefined): Promise<AuthStorage> {
	if (!path) return {};
	const content = await readAuthText(path);
	return content === undefined ? {} : JSON.parse(content);
}

/** The text of the auth file at `file`; undefined when there is none. */
async function readAuthText(file: string): Promise<string | undefined> {
	try {
		return await Bun.file(file).text();
	} catch (err) {
		if (isEnoent(err)) return undefined;
		throw err;
	}
}

/** Whether the process `pid` still runs (one this process may not signal runs too). */
function isRunning(pid: number): boolean {
	try {
		process.kill(pid, 0);
		return true;
	} catch (error) {
		return error instanceof Error && "code" in error && error.code === "EPERM";
	}
}

/**
 * The new files a writer of `file` killed on the way left beside it: `<file>.<pid>.<uuid>.tmp`, the names
 * `saveAuthStorage` writes, whose writer no longer runs. A writer that still runs (one whose lock another took over)
 * keeps its own.
 */
async function removeLeftoverWrites(file: string): Promise<void> {
	const directory = path.dirname(file);
	const prefix = `${path.basename(file)}.`;
	for (const entry of await fs.readdir(directory)) {
		const writer = entry.startsWith(prefix) && /^(\d+)\.[0-9a-f-]{36}\.tmp$/.exec(entry.slice(prefix.length));
		if (!writer || isRunning(Number(writer[1]))) continue;
		await fs.rm(path.join(directory, entry), { force: true });
	}
}

/**
 * Write `storage` to `file` whole or not at all, and only over the text `expected` (undefined: no file): into a new
 * file beside it (mode 0600 from the start), flushed to the disk, then, when `file` still holds `expected`, renamed
 * over it. A reader never sees part of a file, and a writer killed on the way leaves `file` as it was; the next write
 * removes the new file it left. Gives back false, and writes nothing, when `file` changed: another writer took the
 * lock over while this one ran. The check is the last step before the rename, so only that one step is left open.
 */
async function saveAuthStorage(file: string, storage: AuthStorage, expected: string | undefined): Promise<boolean> {
	await removeLeftoverWrites(file);
	const temporary = `${file}.${process.pid}.${crypto.randomUUID()}.tmp`;
	await fs.writeFile(temporary, "", { flag: "wx", mode: 0o600 });
	try {
		await Bun.write(temporary, JSON.stringify(storage, null, 2));
		const written = await fs.open(temporary, "r+");
		try {
			await written.sync();
		} finally {
			await written.close();
		}
		if ((await readAuthText(file)) !== expected) {
			await fs.rm(temporary, { force: true });
			return false;
		}
		await fs.rename(temporary, file);
		return true;
	} catch (error) {
		await fs.rm(temporary, { force: true });
		throw error;
	}
}

/**
 * Save `login` as `provider`'s login in the auth file at `file`, as a compare and swap: only while the file holds, for
 * `provider`, the same record, byte for byte as JSON, as `before`, the one this process read before it refreshed.
 * Otherwise another process saved a login meanwhile (a rotation, or a new access token under the same refresh
 * token): that one is kept. Other logins in the file are kept as the file holds them. Gives back undefined when
 * `login` was saved, else the record the file holds (null when it holds none).
 */
async function saveLogin(
	file: string,
	provider: string,
	before: AuthCredential,
	login: AuthCredential,
): Promise<AuthCredential | null | undefined> {
	for (;;) {
		const text = await readAuthText(file);
		const current: AuthStorage = text === undefined ? {} : JSON.parse(text);
		const saved = current[provider];
		if (JSON.stringify(saved) !== JSON.stringify(before)) return saved ?? null;
		current[provider] = login;
		if (await saveAuthStorage(file, current, text)) return undefined;
	}
}

/** How long a writer waits for the auth file's lock before it gives up, and how long a lock it finds may be held. */
const LOCK_WAIT_MS = 10_000;

/**
 * Hold `<file>.lock` while `write` runs, so two writers of the auth file do not overwrite each other. A lock older
 * than the wait is taken over: it is most often left by a process that died with it, but its holder may still run, so
 * the lock alone does not keep a stale write out; the compare and swap in `saveAuthStorage` does. The lock is released
 * whether `write` returns or throws.
 */
async function withAuthFileLock<T>(file: string, write: () => Promise<T>): Promise<T> {
	const lock = `${file}.lock`;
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
 * Run `operation`, an OAuth exchange or the key it gives, with the endpoint's bytes as they came, and report its
 * failure with every secret in it masked: an endpoint that refuses a refresh can repeat the refresh token it was sent.
 */
async function unmaskedExchange<T>(operation: () => Promise<T>): Promise<T> {
	try {
		return await withoutMasking(operation);
	} catch (error) {
		throw maskedError(error);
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
				const { type: _, ...creds } = value;
				oauthCredentials[key] = creds;
			}
		}
		// getOAuthApiKey refuses an expired login: the product's AuthStorage refreshes one before it asks, and so does
		// this helper.
		const stored = oauthCredentials[provider];
		const expired = stored !== undefined && Date.now() >= normalizeOAuthCredentialExpiry(provider, stored).expires;
		// The exchange and the key it returns read the endpoint's own bytes: a credential the mask changed would be
		// stored in place of the one the endpoint sent, and the login would be lost.
		const result = await unmaskedExchange(async () => {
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
		if (!authPath) return result.apiKey;

		// Save the credentials, refreshed ones included, back to the auth file. The exchange took time, in which
		// another process could have saved a login: the save is a compare and swap under the file's lock (saveLogin),
		// so a login another process saved is kept, whether it rotated the refresh token or reused it, and whatever
		// the clocks of the two processes read; this result is then dropped and the stored login's key is returned.
		const kept = await withAuthFileLock(authPath, () =>
			saveLogin(authPath, provider, entry, { type: "oauth", ...result.newCredentials }),
		);
		if (kept === undefined) return result.apiKey;
		if (kept === null) return undefined;
		if (kept.type === "api_key") {
			maskKey(kept.key, `${provider} key`);
			return kept.key;
		}
		const { type: _, ...credentials } = kept;
		const fromStored = await unmaskedExchange(() =>
			getOAuthApiKey(provider as OAuthProvider, { ...oauthCredentials, [provider]: credentials }),
		);
		if (!fromStored) return undefined;
		maskKey(fromStored.apiKey, `${provider} key`);
		maskKey(fromStored.newCredentials.access, `${provider} token`);
		maskKey(fromStored.newCredentials.refresh, `${provider} refresh token`);
		return fromStored.apiKey;
	}

	return undefined;
}
