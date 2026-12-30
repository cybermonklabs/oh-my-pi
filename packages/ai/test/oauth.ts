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
 * it masked.
 *
 * An OAuth login is read, refreshed and saved under one kernel lock on `<file>.lock` (`tryAcquireFileLock` of
 * pi-utils: an open-file-description lock on Linux, `flock(2)` on macOS, a named kernel object on Windows), so a second
 * writer, in this process or another, waits until the first has saved and then reads what it saved. The system frees
 * the lock when its holder ends, killed or not: there is nothing to take back and no process id to trust. The helper
 * reads the file once before it takes the lock, to tell a stored key from an OAuth login; a writer that cannot take the
 * lock within `LOCK_WAIT_MS` refreshes and saves nothing, and gives back no key.
 *
 * The file is replaced whole: a new file, flushed to the disk, is swapped in by one call that puts the file it replaced
 * at a name of its own beside it, `<file>.replaced-<uuid>`, in the swap itself (./helpers/swap-file.ts). A writer
 * removes that file only when it holds what the writer read, and no writer removes one another left: a writer killed at
 * any step of its save leaves the file it replaced at one of the two names. The next process that opens the auth file
 * tells each such file it finds, under the lock, so a file a live writer has not yet removed is not told: it names the
 * file and what to do with it. Where a writer killed in the Windows swap's recovery from `ReplaceFileW` error 1177 left
 * no file at the auth file's name, the file it replaced is put back there, and the new file it had not yet renamed is
 * kept at a `.replaced-` name of its own; both are told. The next writer removes the other new files a killed writer
 * left (`<file>.<pid>.<uuid>.tmp`), a name that never holds a replaced file. A writer that takes no lock (a person,
 * another tool) can still change the file. A refresh saves its login as a compare and swap: only while the file still
 * holds the login this process read, byte for byte; a login that writer saved during the exchange is kept and used,
 * and the refresh says on stderr that its own is not saved. When that writer changes the file after the last read and
 * before the swap, the replaced file is kept beside it and the loss told. Where the filesystem cannot swap, the helper
 * hard-links the file to that name and then renames the new file over it: a change that lands between the link and the
 * rename is replaced unseen, and so is one in the same window of the Windows swap's recovery.
 *
 * Every loss is told on stderr and, while `bun test` still loads the file that asked for the login, as a failing test
 * of that file named for it, so a run's summary names it: a save that replaced a login another writer saved, a save
 * that failed, a login another writer removed while it refreshed, a lock not taken, a login a killed save left beside
 * the auth file. A refresh that finds a newer login and uses it loses nothing, and says so on stderr alone.
 */
import * as fs from "node:fs/promises";
import * as path from "node:path";
import { getOAuthApiKey, normalizeOAuthCredentialExpiry, refreshOAuthToken } from "@oh-my-pi/pi-ai/oauth";
import type { OAuthCredentials, OAuthProvider } from "@oh-my-pi/pi-ai/oauth/types";
import { $flag, type FileLockHandle, isEnoent, tryAcquireFileLock } from "@oh-my-pi/pi-utils";
import { maskedError, maskKey, withoutMasking } from "./helpers/key-mask";
import { fileSwap } from "./helpers/swap-file";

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

/** The text of the auth file at `file`; undefined when there is none. */
async function readAuthText(file: string): Promise<string | undefined> {
	try {
		return await Bun.file(file).text();
	} catch (err) {
		if (isEnoent(err)) return undefined;
		throw err;
	}
}

/** What the auth file text `text` holds (nothing when there is no file). */
function parseAuthStorage(text: string | undefined): AuthStorage {
	return text === undefined ? {} : JSON.parse(text);
}

/** Each loss this process told (tellLoss), in order. */
const lossesTold: string[] = [];

/** The losses this process told so far: a row reads them. */
export function authFileLosses(): readonly string[] {
	return lossesTold;
}

/**
 * Tell a loss: a login another writer saved was replaced, a save failed, the lock was not taken, or a killed save left
 * a login beside the auth file. It goes to stderr and, while `bun test` still loads the file that asked for the login
 * (the live legs resolve theirs as they load), it becomes a failing test of that file named for it: a run's summary
 * shows failing tests, never what a passing file printed. In a plain process, or once the file's tests run, stderr and
 * `authFileLosses` carry it.
 */
async function tellLoss(message: string): Promise<void> {
	const line = `oauth.ts: ${message}`;
	console.warn(line);
	lossesTold.push(line);
	try {
		const { test } = await import("bun:test");
		test(line, () => {
			throw new Error(line);
		});
	} catch {
		// Not a file `bun test` is loading: stderr and authFileLosses carry it.
	}
}

/** The same JSON value written with its object keys in order, so two records compare by what they hold. */
function canonical(value: unknown): string {
	return JSON.stringify(value, (_key, inner: unknown) =>
		inner && typeof inner === "object" && !Array.isArray(inner)
			? Object.fromEntries(
					Object.entries(inner).sort(([left], [right]) => (left < right ? -1 : left > right ? 1 : 0)),
				)
			: inner,
	);
}

/**
 * The new files a writer of `file` left beside it when it was killed: `<file>.<pid>.<uuid>.tmp`, the name
 * `saveAuthStorage` writes first. Runs under the auth file's lock, so no writer that takes it is writing one now. That
 * name only ever holds a writer's new file: a file a swap replaced takes its `<file>.replaced-<uuid>` name in the swap
 * itself, and nothing here removes one.
 */
async function removeLeftoverWrites(file: string): Promise<void> {
	const directory = path.dirname(file);
	const prefix = `${path.basename(file)}.`;
	for (const entry of await fs.readdir(directory)) {
		if (!entry.startsWith(prefix) || !/^\d+\.[0-9a-f-]{36}\.tmp$/.test(entry.slice(prefix.length))) continue;
		await fs.rm(path.join(directory, entry), { force: true });
	}
}

/**
 * Where the filesystem cannot swap: a hard link of `file` to `kept`, then the rename of `temporary` over `file`. A file
 * a writer that takes no lock puts at `file` between the link and the rename is replaced unseen: that window stays
 * open here, and in the Windows swap's recovery from `ReplaceFileW` error 1177 (./helpers/swap-file.ts).
 */
async function linkThenRename(temporary: string, file: string, kept: string): Promise<"swapped" | "missing"> {
	try {
		await fs.link(file, kept);
	} catch (error) {
		if (isEnoent(error)) return "missing";
		throw error;
	}
	await fs.rename(temporary, file);
	return "swapped";
}

/** The files beside an auth file this process told of (keptFilesBeside, saveAuthStorage): each is told once. */
const keptFilesTold = new Set<string>();

/**
 * Write `storage` to `file`, under the auth file's lock, whole or not at all, over the text `expected`: into a new file
 * beside it, `<file>.<pid>.<uuid>.tmp` (mode 0600 from the start), flushed to the disk, then swapped in by one call
 * that puts the file it replaced at `<file>.replaced-<uuid>`, the same uuid (fileSwap; linkThenRename where the
 * filesystem cannot swap). That file is removed when it holds `expected`. Else a writer that takes no lock changed the
 * file after it was read: the file stays, and the loss is told with its name and `provider`'s. A writer killed before
 * the swap leaves `file` as it was, and the next write removes the new file it left; one killed inside the swap,
 * between the rename and the exchange, leaves its new file at the kept name; one killed after the swap leaves the
 * replaced file there; one killed in the Windows swap's recovery leaves both and no `file`. The next process tells
 * each kept file (keptFilesBeside). Gives back false, and changes nothing, when the file is gone: the caller reads it
 * again. A reader never sees part of a file.
 */
async function saveAuthStorage(
	file: string,
	storage: AuthStorage,
	expected: string,
	provider: string,
): Promise<boolean> {
	await removeLeftoverWrites(file);
	const id = crypto.randomUUID();
	const temporary = `${file}.${process.pid}.${id}.tmp`;
	const kept = `${file}.replaced-${id}`;
	await fs.writeFile(temporary, "", { flag: "wx", mode: 0o600 });
	try {
		await Bun.write(temporary, JSON.stringify(storage, null, 2));
		const written = await fs.open(temporary, "r+");
		try {
			await written.sync();
		} finally {
			await written.close();
		}
		let swapped = await fileSwap.swapInto(temporary, file, kept);
		if (swapped === "unsupported") swapped = await linkThenRename(temporary, file, kept);
		if (swapped === "missing") return false;
		if ((await readAuthText(kept)) === expected) {
			await fs.rm(kept, { force: true });
			return true;
		}
		keptFilesTold.add(kept);
		await tellLoss(
			`a writer that takes no lock changed ${file} after this process read it: this save of the ${provider} login replaced what that writer saved, which is kept at ${kept}`,
		);
		return true;
	} finally {
		// The new file, where nothing swapped it in: the name only ever holds this writer's own.
		await fs.rm(temporary, { force: true });
	}
}

/**
 * Save `login` as `provider`'s login in the auth file at `file`, under its lock, as a compare and swap: only while the
 * file holds, for `provider`, the same record, byte for byte as JSON, as `before`, the one this process read before it
 * refreshed. Otherwise a writer that takes no lock saved a login meanwhile: that one is kept. Other logins in the file
 * are kept as the file holds them. Gives back undefined when `login` was saved, else the record the file holds (null
 * when it holds none).
 */
async function saveLogin(
	file: string,
	provider: string,
	before: AuthCredential,
	login: AuthCredential,
): Promise<AuthCredential | null | undefined> {
	for (;;) {
		const text = await readAuthText(file);
		if (text === undefined) return null;
		const current = parseAuthStorage(text);
		const saved = current[provider];
		if (JSON.stringify(saved) !== JSON.stringify(before)) return saved ?? null;
		current[provider] = login;
		if (await saveAuthStorage(file, current, text, provider)) return undefined;
	}
}

/** How long a writer waits for the auth file's lock before it gives up: it then refreshes and saves nothing. */
const LOCK_WAIT_MS = 30_000;

/**
 * Take the auth file's kernel lock (`<file>.lock`, tryAcquireFileLock), waiting up to `LOCK_WAIT_MS` while another
 * writer, in this process or another, holds it. Gives back the lock, or why it was not taken.
 */
async function takeAuthFileLock(file: string): Promise<FileLockHandle | string> {
	const until = performance.now() + LOCK_WAIT_MS;
	for (;;) {
		try {
			const lock = tryAcquireFileLock(file);
			if (lock) return lock;
		} catch (error) {
			return `could not lock ${path.resolve(file)}.lock (${error instanceof Error ? error.message : String(error)})`;
		}
		if (performance.now() >= until) {
			return `${path.resolve(file)}.lock is still held by another writer after ${LOCK_WAIT_MS} ms`;
		}
		await Bun.sleep(10);
	}
}

/**
 * Tell each login a save left beside the auth file `file` and nobody removed, `<file>.replaced-<uuid>`, naming the file
 * and what to do with it: a writer killed after its swap, or before it compared the file it replaced, leaves it there
 * untold (saveAuthStorage). Runs under the auth file's lock, so a file a live writer has not yet removed is not told,
 * and tells each file once in this process. A kept file with a new file of the same uuid beside it,
 * `<file>.<pid>.<uuid>.tmp`, is a save killed before it renamed its new file in: in the Windows swap's recovery from
 * `ReplaceFileW` error 1177, or between the link and the rename where the filesystem cannot swap. The new file, which
 * the next save would remove, is kept at a `.replaced-` name of its own; and when no file is at `file` (the 1177
 * recovery took it away), the file that save replaced is put back there. A file at `file` is never replaced.
 */
async function keptFilesBeside(file: string): Promise<void> {
	const directory = path.dirname(file);
	const base = path.basename(file);
	const keptNames = async (): Promise<string[]> => {
		let names: string[];
		try {
			names = await fs.readdir(directory);
		} catch (error) {
			if (isEnoent(error)) return [];
			throw error;
		}
		return names.filter(
			name =>
				/^replaced-[0-9a-f-]{36}$/.test(name.slice(base.length + 1)) &&
				name.startsWith(`${base}.`) &&
				!keptFilesTold.has(path.join(directory, name)),
		);
	};
	if ((await keptNames()).length === 0) return;
	const lock = await takeAuthFileLock(file);
	if (typeof lock === "string") {
		await tellLoss(
			`${lock}: the files a save left beside ${file} (${(await keptNames()).join(", ")}) are not checked; each may hold a login: compare it with ${file}, copy any login you want to keep into it, then delete the file`,
		);
		return;
	}
	try {
		const entries = await fs.readdir(directory);
		let authFileThere = (await readAuthText(file)) !== undefined;
		for (const name of await keptNames()) {
			const kept = path.join(directory, name);
			const id = name.slice(`${base}.replaced-`.length);
			const unsaved = entries.find(entry => entry.startsWith(`${base}.`) && entry.endsWith(`.${id}.tmp`));
			keptFilesTold.add(kept);
			if (unsaved === undefined) {
				await tellLoss(
					authFileThere
						? `${kept} holds a login a save of ${file} left beside it: compare it with ${file}, copy any login you want to keep into ${file}, then delete ${kept}`
						: `${kept} holds a login a save of ${file} left beside it, and there is no ${file}: copy ${kept} to ${file} if you want that login back, else delete it`,
				);
				continue;
			}
			const got = `${file}.replaced-${crypto.randomUUID()}`;
			await fs.rename(path.join(directory, unsaved), got);
			keptFilesTold.add(got);
			if (authFileThere) {
				await tellLoss(
					`a save of ${file} was killed before it put its new file in: the login it replaced is kept at ${kept} and the login it got at ${got}: compare each with ${file}, copy any login you want to keep into ${file}, then delete both`,
				);
				continue;
			}
			await fs.rename(kept, file);
			authFileThere = true;
			await tellLoss(
				`a save of ${file} was killed before it put its new file in, and left no ${file}: the login it replaced is put back there from ${kept}, and the login that save got is kept at ${got}: compare it with ${file}, copy any login you want to keep into ${file}, then delete ${got}`,
			);
		}
	} finally {
		lock.release();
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

/** The key `credentials`, a stored OAuth login, gives for `provider`, with the other logins of `storage` beside it. */
async function keyOfStored(
	provider: string,
	storage: AuthStorage,
	credentials: OAuthCredentials,
): Promise<string | undefined> {
	const fromStored = await unmaskedExchange(() =>
		getOAuthApiKey(provider as OAuthProvider, { ...oauthLogins(storage), [provider]: credentials }),
	);
	if (!fromStored) return undefined;
	maskKey(fromStored.apiKey, `${provider} key`);
	maskKey(fromStored.newCredentials.access, `${provider} token`);
	maskKey(fromStored.newCredentials.refresh, `${provider} refresh token`);
	return fromStored.apiKey;
}

/** The OAuth logins of `storage`, as getOAuthApiKey takes them. */
function oauthLogins(storage: AuthStorage): Record<string, OAuthCredentials> {
	const logins: Record<string, OAuthCredentials> = {};
	for (const [key, value] of Object.entries(storage)) {
		if (value.type === "oauth") {
			const { type: _, ...credentials } = value;
			logins[key] = credentials;
		}
	}
	return logins;
}

/** resolveApiKey's OAuth part, under the auth file's lock: read, refresh when expired, save. */
async function resolveLockedLogin(file: string, provider: string): Promise<string | undefined> {
	const storage = parseAuthStorage(await readAuthText(file));
	const entry = storage[provider];
	if (!entry) return undefined;
	if (entry.type === "api_key") {
		maskKey(entry.key, `${provider} key`);
		return entry.key;
	}
	const oauthCredentials = oauthLogins(storage);
	// getOAuthApiKey refuses an expired login: the product's AuthStorage refreshes one before it asks, and so does
	// this helper.
	const stored = oauthCredentials[provider];
	const expired = Date.now() >= normalizeOAuthCredentialExpiry(provider, stored).expires;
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
	const login: AuthCredential = { type: "oauth", ...result.newCredentials };
	// A login that did not change is not written again.
	if (canonical(login) === canonical(entry)) return result.apiKey;

	let kept: AuthCredential | null | undefined;
	try {
		kept = await saveLogin(file, provider, entry, login);
	} catch (error) {
		const shown = maskedError(error);
		await tellLoss(
			`saving the ${provider} login this refresh got in ${file} failed, so the file may still hold the login it replaced: ${shown instanceof Error ? shown.message : String(shown)}`,
		);
		return result.apiKey;
	}
	if (kept === undefined) return result.apiKey;
	if (kept === null) {
		await tellLoss(
			`another writer removed the ${provider} login from ${file} while this refresh ran: the login this refresh got is not saved`,
		);
		return undefined;
	}
	// A writer that takes no lock saved a login during the exchange: it is kept and used, and nothing is lost.
	console.warn(
		`oauth.ts: another process changed the ${provider} login in the auth file while this refresh ran: this refresh is not saved, and what the file holds is used`,
	);
	if (kept.type === "api_key") {
		maskKey(kept.key, `${provider} key`);
		return kept.key;
	}
	const { type: _, ...credentials } = kept;
	return await keyOfStored(provider, parseAuthStorage(await readAuthText(file)), credentials);
}

/**
 * Resolve API key for a provider from the auth file `OMP_TEST_AUTH_DB` names
 *
 * First tells each login a killed save left beside the auth file (keptFilesBeside), and puts back the auth file such a
 * save took away. For API key credentials, returns the key directly. For OAuth credentials, returns the access token:
 * an expired login is refreshed first and saved back, under the auth file's lock. The file is read once before the
 * lock, to tell the two apart; undefined when the lock is not taken within `LOCK_WAIT_MS` (a loss, told).
 *
 * For google-gemini-cli and google-antigravity, returns JSON-encoded { token, projectId }
 */
export async function resolveApiKey(provider: string): Promise<string | undefined> {
	if (!$flag("E2E")) return undefined;

	// The auth file of the OAuth logins and stored keys, from `OMP_TEST_AUTH_DB`; none when unset.
	const authPath = Bun.env.OMP_TEST_AUTH_DB || undefined;
	if (!authPath) return undefined;
	await keptFilesBeside(authPath);
	const entry = parseAuthStorage(await readAuthText(authPath))[provider];
	if (!entry) return undefined;
	if (entry.type === "api_key") {
		maskKey(entry.key, `${provider} key`);
		return entry.key;
	}
	if (entry.type !== "oauth") return undefined;

	const lock = await takeAuthFileLock(authPath);
	if (typeof lock === "string") {
		await tellLoss(`${lock}: the ${provider} login is not refreshed or saved`);
		return undefined;
	}
	try {
		return await resolveLockedLogin(authPath, provider);
	} finally {
		lock.release();
	}
}
