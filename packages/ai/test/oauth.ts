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
 * reads the file once before it takes the lock, and then lists the files saves left beside it: a stored key with none
 * of those beside it is given back with no lock, and anything else, a file that is not there included, is read again
 * under the lock. A writer that cannot take the lock within `LOCK_WAIT_MS` refreshes and saves nothing, names the
 * files beside the auth file it could not check, and gives back no key for an OAuth login.
 *
 * Which writers take the lock: every write this helper makes (a refresh, its save, a recovery). Any other writer (a
 * person, an editor, a login command, another program) takes none, and may put a new file at the name by a rename or
 * write the file in place; each check below compares text, so both are seen.
 *
 * A refresh is marked before its exchange: a new file, `<file>.<pid>.<uuid>.refresh`, that holds the auth file as the
 * refresh read it. The file is replaced whole: a new file, `<file>.<pid>.<uuid>.tmp`, flushed to the disk, is swapped
 * in by one call that puts the file it replaced at `<file>.<pid>.<uuid>.old` (./helpers/swap-file.ts); where the
 * filesystem cannot swap, the file is hard-linked to that name and the new file renamed over it. The marker goes once
 * the new file is in, and the replaced file with it when it holds what the writer read. Else a writer that takes no
 * lock changed the file after it was read, by a rename or in place: the file it wrote is kept at
 * `<file>.replaced-<uuid>` and the loss told. A refresh saves its login as a compare and swap: only while the file
 * still holds the login this process read, byte for byte; a login such a writer saved during the exchange is kept and
 * used, and the refresh says on stderr that its own is not saved.
 *
 * A writer killed at any step leaves its files, and the next process recovers them under the lock before it reads the
 * file (recoverKilledSaves). A save killed with its whole new file written and not yet in is finished, so the auth file
 * holds the login its refresh got and the refresh token the endpoint exchanged is never sent again, once this is
 * checked: the auth file holds what the refresh read, byte for byte, or, where the Windows swap's recovery from
 * `ReplaceFileW` error 1177 left no auth file, the save's `.old` name holds it. The finish swaps in one call where the
 * filesystem can; where it cannot, the auth file is moved aside, checked, and the new file linked in, and a reader
 * that finds no file in that moment reads it again under the lock. A login put at the auth file's name, or written
 * there in place, after the kill is never replaced: it stays, and the new file is kept beside it and told; while it
 * still holds the login the refresh read, as the marker holds it, the marker stays, as below. A refresh killed before
 * it wrote its whole new file leaves its marker: the endpoint may have exchanged the refresh token of a login the auth
 * file still holds as the marker holds it, so the marker is told, and that login, expired, is not refreshed while the
 * marker is there. A file without that evidence (the auth file removed or changed since) is kept and told, and nothing
 * is put back.
 *
 * The limits: a writer that takes no lock and writes the file after a save swapped its new file in (having read it
 * before) replaces what the save wrote, as any later write does, and nothing here sees it then: the next refresh of the
 * login it put back sends a refresh token the endpoint exchanged, which an endpoint that rotates refresh tokens refuses,
 * and that refusal is reported; where the filesystem cannot swap, a file such a writer puts at the auth file's name
 * between a save's link and its rename is replaced unseen; a reader that takes no lock (another program) can find no
 * auth file for the moment a finish where the filesystem cannot swap moves it aside; an exchange that fails is
 * reported and its marker removed, so an endpoint that exchanged the token and whose answer was lost is not caught.
 *
 * Every loss is told on stderr and, while `bun test` still loads the file that asked for the login, as a failing test
 * of that file named for it, so a run's summary names it: a save that replaced a login another writer saved, a save
 * that failed, a login another writer removed while it refreshed, a lock not taken, a login a killed save left beside
 * the auth file, a killed refresh's marker. A refresh that finds a newer login and uses it, and a killed save that is
 * finished, lose nothing, and say so on stderr alone.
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

/** The system error code of `error`, a Node error; undefined for any other value. */
function codeOf(error: unknown): unknown {
	return typeof error === "object" && error !== null ? Reflect.get(error, "code") : undefined;
}

/** A file's identity: its device and inode. */
type FileState = { dev: bigint; ino: bigint };

/** The identity of the file at `name`; undefined when there is none. */
async function stateOf(name: string): Promise<FileState | undefined> {
	try {
		const stats = await fs.stat(name, { bigint: true });
		return { dev: stats.dev, ino: stats.ino };
	} catch (error) {
		if (isEnoent(error)) return undefined;
		throw error;
	}
}

/** Whether `left` and `right` are one file under two names. */
function sameFile(left: FileState | undefined, right: FileState | undefined): boolean {
	return left !== undefined && right !== undefined && left.dev === right.dev && left.ino === right.ino;
}

/** Whether `text` is a whole auth file: the JSON text of an object. */
function isWholeStorage(text: string | undefined): boolean {
	if (text === undefined) return false;
	try {
		const parsed: unknown = JSON.parse(text);
		return typeof parsed === "object" && parsed !== null && !Array.isArray(parsed);
	} catch {
		return false;
	}
}

/** The files beside an auth file this process told of: each is told once. */
const keptFilesTold = new Set<string>();

/** Move the file at `name` to a name of its own beside `file`, `<file>.replaced-<uuid>`, where it is kept to be told. */
async function keepBeside(file: string, name: string): Promise<string> {
	const kept = `${file}.replaced-${crypto.randomUUID()}`;
	await fs.rename(name, kept);
	return kept;
}

/** A refresh's marker (markRefresh): the uuid its save names its files with, and the marker's name. */
interface RefreshMarker {
	id: string;
	marker: string;
}

/**
 * Mark a refresh of a login in `file` before its exchange: a new file, `<file>.<pid>.<uuid>.refresh` (mode 0600), that
 * holds `text`, the file as the refresh read it, flushed to the disk. A process killed between the exchange and the
 * end of its save leaves it: the next process finishes that save only while `file` holds `text` still, written in
 * place or not, and never sends the refresh token the endpoint may have exchanged (recoverKilledSaves). A marker the
 * write did not finish is removed.
 */
async function markRefresh(file: string, text: string): Promise<RefreshMarker> {
	const id = crypto.randomUUID();
	const marker = `${file}.${process.pid}.${id}.refresh`;
	const handle = await fs.open(marker, "wx", 0o600);
	let written = false;
	try {
		await handle.writeFile(text);
		await handle.sync();
		written = true;
	} finally {
		await handle.close();
		if (!written) await fs.rm(marker, { force: true });
	}
	return { id, marker };
}

/**
 * Where the filesystem cannot swap: a hard link of `file` to `replaced`, then the rename of `temporary` over `file`. A
 * file a writer that takes no lock puts at `file` between the link and the rename is replaced unseen: that window stays
 * open here, and in the Windows swap's recovery from `ReplaceFileW` error 1177 where the filesystem has no hard links
 * (./helpers/swap-file.ts).
 */
async function linkThenRename(temporary: string, file: string, replaced: string): Promise<"swapped" | "missing"> {
	try {
		await fs.link(file, replaced);
	} catch (error) {
		if (isEnoent(error)) return "missing";
		throw error;
	}
	await fs.rename(temporary, file);
	return "swapped";
}

/**
 * Write `storage` to `file`, under the auth file's lock, whole or not at all, over the text `expected`: into a new file
 * beside it, `<file>.<pid>.<id>.tmp` (mode 0600 from the start), flushed to the disk, then swapped in by one call that
 * puts the file it replaced at `<file>.<pid>.<id>.old` (fileSwap; linkThenRename where the filesystem cannot swap).
 * Then the refresh's marker, `marker`, is removed, and that replaced file with it when it holds `expected`. Else a
 * writer that takes no lock changed the file after it was read: the file it wrote is kept at `<file>.replaced-<id>`,
 * and the loss is told with its name and `provider`'s. Where the Windows swap could not put the new file in and
 * another writer put a file there first (`taken`), that file stays, and the new file is kept beside it and told. A
 * writer killed at any step leaves its files for the next process (recoverKilledSaves). Gives back false, and changes
 * nothing, when the file is gone, or when another writer took its place: the caller reads it again. A reader never
 * sees part of a file.
 */
async function saveAuthStorage(
	file: string,
	storage: AuthStorage,
	expected: string,
	provider: string,
	id: string,
	marker: string | undefined,
): Promise<boolean> {
	const temporary = `${file}.${process.pid}.${id}.tmp`;
	const replaced = `${file}.${process.pid}.${id}.old`;
	await fs.writeFile(temporary, "", { flag: "wx", mode: 0o600 });
	try {
		await Bun.write(temporary, JSON.stringify(storage, null, 2));
		const written = await fs.open(temporary, "r+");
		try {
			await written.sync();
		} finally {
			await written.close();
		}
		let swapped = await fileSwap.swapInto(temporary, file, replaced);
		if (swapped === "unsupported") swapped = await linkThenRename(temporary, file, replaced);
		if (swapped === "missing") return false;
		if (marker) await fs.rm(marker, { force: true });
		if (swapped === "taken") {
			const aside = await keepBeside(file, temporary);
			keptFilesTold.add(aside);
			await tellLoss(
				`a writer that takes no lock put a file at ${file} while this save of the ${provider} login had moved the old one aside: that file is kept there, and the login this refresh got is kept at ${aside}: compare the two, copy the login you want to keep into ${file}, then delete ${aside}`,
			);
		}
		const text = await readAuthText(replaced);
		if (text === expected) {
			await fs.rm(replaced, { force: true });
		} else if (text !== undefined) {
			const kept = `${file}.replaced-${id}`;
			await fs.rename(replaced, kept);
			keptFilesTold.add(kept);
			await tellLoss(
				`a writer that takes no lock changed ${file} after this process read it: this save of the ${provider} login replaced what that writer saved, which is kept at ${kept}`,
			);
		}
		return swapped === "swapped";
	} finally {
		// The new file, where nothing swapped it in: the name only ever holds this writer's own.
		await fs.rm(temporary, { force: true });
	}
}

/**
 * Save `login` as `provider`'s login in the auth file at `file`, under its lock, as a compare and swap: only while the
 * file holds, for `provider`, the same record, byte for byte as JSON, as `before`, the one this process read before it
 * refreshed. Otherwise a writer that takes no lock saved a login meanwhile: that one is kept. Other logins in the file
 * are kept as the file holds them. `refresh` is the refresh's marker (markRefresh), removed once the login is in.
 * Gives back undefined when `login` was saved, else the record the file holds (null when it holds none).
 */
async function saveLogin(
	file: string,
	provider: string,
	before: AuthCredential,
	login: AuthCredential,
	refresh: RefreshMarker | undefined,
): Promise<AuthCredential | null | undefined> {
	for (let id = refresh?.id ?? crypto.randomUUID(); ; id = crypto.randomUUID()) {
		const text = await readAuthText(file);
		if (text === undefined) return null;
		const current = parseAuthStorage(text);
		const saved = current[provider];
		if (JSON.stringify(saved) !== JSON.stringify(before)) return saved ?? null;
		current[provider] = login;
		if (await saveAuthStorage(file, current, text, provider, id, refresh?.marker)) return undefined;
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

/** The uuid in the names a save gives files, as crypto.randomUUID writes it. */
const UUID = "[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}";

/**
 * A name a save gives a file beside the auth file, after the auth file's name and a dot: a refresh's marker, a new
 * file and the file a swap replaced (`<pid>.<uuid>.refresh`, `.tmp`, `.old`: markRefresh, saveAuthStorage), and a
 * file kept to be told (`replaced-<uuid>`).
 */
const SAVE_NAME = new RegExp(`^(?:\\d+\\.(${UUID})\\.(refresh|tmp|old)|replaced-(${UUID}))$`);

/** The full names of the files saves left beside the auth file `file`. */
async function savesBeside(file: string): Promise<string[]> {
	const directory = path.dirname(file);
	const prefix = `${path.basename(file)}.`;
	let names: string[];
	try {
		names = await fs.readdir(directory);
	} catch (error) {
		if (isEnoent(error)) return [];
		throw error;
	}
	return names
		.filter(name => name.startsWith(prefix) && SAVE_NAME.test(name.slice(prefix.length)))
		.sort()
		.map(name => path.join(directory, name));
}

/** Tell, once in this process, that the login at `kept`, beside `file`, is kept there, and what to do with it. */
async function tellKept(file: string, kept: string): Promise<void> {
	if (keptFilesTold.has(kept)) return;
	keptFilesTold.add(kept);
	await tellLoss(
		(await stateOf(file))
			? `${kept} holds a login a save of ${file} left beside it: compare it with ${file}, copy any login you want to keep into ${file}, then delete ${kept}`
			: `${kept} holds a login a save of ${file} left beside it, and there is no ${file}: nothing is put back: copy ${kept} to ${file} if you want that login back, else delete it`,
	);
}

/** The files one save left beside the auth file, by kind (`SAVE_NAME`), each by its full name. */
type SaveFiles = { refresh?: string; tmp?: string; old?: string };

/** Remove each file of `files`: a save that is over. */
async function removeSave(files: SaveFiles): Promise<void> {
	for (const name of [files.tmp, files.old, files.refresh]) if (name) await fs.rm(name, { force: true });
}

/**
 * A file was put at `file` after a save of it was killed, and before that save could be finished: that file stays, and
 * the new file of the killed save, at `files.tmp`, is kept beside it and told. The save is over, and its `.old` file is
 * removed. Gives back the logins in `file` that save's marker, which holds `marked`, still guards (guardedBy): a file
 * put there that holds the login that save's refresh read, as it read it, keeps the marker, told (tellGuard), so that
 * login's refresh token, which the endpoint may have exchanged, is not sent again; with none, the marker is removed.
 */
async function keepNewer(
	file: string,
	files: SaveFiles & { tmp: string; refresh: string },
	marked: string,
): Promise<string[]> {
	const aside = await keepBeside(file, files.tmp);
	keptFilesTold.add(aside);
	await tellLoss(
		`a login was put at ${file} after a save of it was killed: that login is kept in ${file}, and the login the killed save got is kept at ${aside}: compare the two, copy the login you want to keep into ${file}, then delete ${aside}`,
	);
	if (files.old) await fs.rm(files.old, { force: true });
	const authText = await readAuthText(file);
	const guarded = authText !== undefined ? guardedBy(authText, marked) : [];
	if (guarded.length === 0) await fs.rm(files.refresh, { force: true });
	else await tellGuard(file, files.refresh);
	return guarded;
}

/** Tell, once in this process, that the refresh marker `refresh` guards a login in `file` (recoverKilledSaves). */
async function tellGuard(file: string, refresh: string): Promise<void> {
	if (keptFilesTold.has(refresh)) return;
	keptFilesTold.add(refresh);
	await tellLoss(
		`a refresh of a login in ${file} was killed before it saved the login it got (${refresh} marks it, and holds ${file} as that refresh read it): the endpoint may already have exchanged a refresh token ${file} still holds, and an endpoint that rotates refresh tokens refuses one sent again, or revokes the login. An expired login in ${file} that is still as ${refresh} holds it is not refreshed while ${refresh} is there: log in again, or delete ${refresh} if the endpoint does not rotate refresh tokens`,
	);
}

/** Say that a killed save of `file` is finished, which is not a loss: no login is guarded. */
function toldFinished(file: string): string[] {
	console.warn(
		`oauth.ts: a save of ${file} was killed before it put in the login its refresh got: that save is finished now, and ${file} holds that login`,
	);
	return [];
}

/**
 * Finish a save killed in the Windows swap's recovery from `ReplaceFileW` error 1177, which moved the auth file to the
 * save's `.old` name and left `file` empty: its whole new file is linked in only where no file is yet. A file put at
 * `file` since then stays (keepNewer).
 */
async function finishAtEmptyName(
	file: string,
	files: SaveFiles & { tmp: string; refresh: string },
	marked: string,
): Promise<string[]> {
	try {
		await fs.link(files.tmp, file);
	} catch (error) {
		if (codeOf(error) !== "EEXIST") throw error;
		return await keepNewer(file, files, marked);
	}
	await removeSave(files);
	return toldFinished(file);
}

/** The file at `aside`, which a finish moved from `file`: removed when it holds `marked`, else kept and told. */
async function keepUnlessMarked(file: string, aside: string, marked: string): Promise<void> {
	if ((await readAuthText(aside)) === marked) await fs.rm(aside, { force: true });
	else await tellKept(file, await keepBeside(file, aside));
}

/**
 * Finish a save killed after it wrote its whole new file and before that file was in, while `file` holds what its
 * refresh read (`marked`, the marker's text): the new file is swapped in, and the file it replaced is checked to hold
 * that still; a file another writer put there in between, or wrote in place, goes back, and the new file is kept beside
 * it (keepNewer). Where the filesystem cannot swap, the file is moved aside, checked, and the new file is linked in
 * where no file is: `file` has no file for that moment, and a reader that finds none reads it again under the lock
 * (resolveApiKey).
 */
async function finishOverMarked(
	file: string,
	id: string,
	files: SaveFiles & { tmp: string; refresh: string },
	marked: string,
): Promise<string[]> {
	if (files.old) await fs.rm(files.old, { force: true });
	const aside = `${file}.${process.pid}.${id}.old`;
	const outcome = await fileSwap.swapInto(files.tmp, file, aside);
	if (outcome === "swapped") {
		if ((await readAuthText(aside)) === marked) {
			await removeSave({ old: aside, refresh: files.refresh });
			return toldFinished(file);
		}
		const back = await fileSwap.swapInto(aside, file, files.tmp);
		if (back !== "swapped") {
			throw new Error(`putting back the file another writer put at ${file} failed (${back}): it is at ${aside}`);
		}
		return await keepNewer(file, { ...files, old: undefined }, marked);
	}
	if (outcome === "taken") {
		// The Windows recovery from error 1177 moved `file` aside and found another file put at `file` first.
		await keepUnlessMarked(file, aside, marked);
		return await keepNewer(file, { ...files, old: undefined }, marked);
	}
	if (outcome === "missing") return await recoverSave(file, id, { ...files, old: undefined });
	try {
		await fs.rename(file, aside);
	} catch (error) {
		if (isEnoent(error)) return await recoverSave(file, id, { ...files, old: undefined });
		throw error;
	}
	if ((await readAuthText(aside)) !== marked) {
		try {
			await fs.link(aside, file);
			await fs.rm(aside, { force: true });
		} catch (error) {
			if (codeOf(error) !== "EEXIST") throw error;
			await tellKept(file, await keepBeside(file, aside));
		}
		return await keepNewer(file, { ...files, old: undefined }, marked);
	}
	try {
		await fs.link(files.tmp, file);
	} catch (error) {
		if (codeOf(error) !== "EEXIST") throw error;
		await fs.rm(aside, { force: true });
		return await keepNewer(file, { ...files, old: undefined }, marked);
	}
	await removeSave({ ...files, old: aside });
	return toldFinished(file);
}

/** How a login a refresh marker guards is named: its provider and its record, canonical. */
function guardName(provider: string, login: AuthCredential): string {
	return JSON.stringify([provider, canonical(login)]);
}

/**
 * The OAuth logins a refresh marker's text, `marked`, holds that the auth file's text, `current`, still holds as they
 * are (`guardName`): a refresh killed before it saved may have had the endpoint exchange the refresh token of one of
 * them.
 */
function guardedBy(current: string, marked: string): string[] {
	const storageOf = (text: string): AuthStorage => {
		try {
			return parseAuthStorage(text);
		} catch {
			return {};
		}
	};
	const before = storageOf(marked);
	const now = storageOf(current);
	const guarded: string[] = [];
	for (const [provider, login] of Object.entries(before)) {
		const held = now[provider];
		if (login?.type === "oauth" && held && canonical(held) === canonical(login)) {
			guarded.push(guardName(provider, login));
		}
	}
	return guarded;
}

/**
 * Recover what one save, `id`, left beside the auth file `file` when it was killed (recoverKilledSaves). Gives back
 * the logins in `file` its marker guards: none may be refreshed while it is there.
 */
async function recoverSave(file: string, id: string, files: SaveFiles): Promise<string[]> {
	let marked = files.refresh ? await readAuthText(files.refresh) : undefined;
	if (files.refresh && !isWholeStorage(marked)) {
		// A marker its write did not finish: that refresh was killed before its exchange.
		await fs.rm(files.refresh, { force: true });
		files = { ...files, refresh: undefined };
		marked = undefined;
	}
	const authText = await readAuthText(file);
	const auth = await stateOf(file);
	const replaced = files.old ? await stateOf(files.old) : undefined;
	const replacedText = files.old ? await readAuthText(files.old) : undefined;
	let madeText = files.tmp ? await readAuthText(files.tmp) : undefined;
	// The swap ran: the new file's name holds the file it replaced, as the refresh read it (the exchange ran and the
	// rename to `.old` did not), or is a second name of the auth file (the Windows recovery linked it in and did not
	// remove it); or the file it replaced is at `.old`, no new file is left, and `file` holds something else.
	let swapDone = false;
	if (
		files.tmp &&
		madeText !== undefined &&
		((marked !== undefined && madeText === marked) || sameFile(await stateOf(files.tmp), auth))
	) {
		await fs.rm(files.tmp, { force: true });
		madeText = undefined;
		swapDone = true;
	}
	if (
		marked !== undefined &&
		replacedText === marked &&
		madeText === undefined &&
		authText !== undefined &&
		authText !== marked
	) {
		swapDone = true;
	}
	// A `.old` file that is a second name of `file` (the link of the link-then-rename), or that holds what the refresh
	// read, holds nothing else; any other is a file a writer that takes no lock changed before the swap: kept and told.
	if (files.old && replaced && !sameFile(replaced, auth) && replacedText !== marked) {
		await tellKept(file, await keepBeside(file, files.old));
		files = { ...files, old: undefined };
	}
	if (files.tmp && files.refresh && marked !== undefined && isWholeStorage(madeText)) {
		const finishing = { ...files, tmp: files.tmp, refresh: files.refresh };
		if (authText === undefined && replacedText === marked) return await finishAtEmptyName(file, finishing, marked);
		if (authText === marked) return await finishOverMarked(file, id, finishing, marked);
	}
	if (files.tmp && madeText !== undefined) {
		// A whole file without the evidence to finish its save: the save's new file, or, once its swap's exchange ran
		// after a writer that takes no lock changed `file`, the file that exchange replaced. Part of a new file holds no
		// login.
		if (isWholeStorage(madeText)) await tellKept(file, await keepBeside(file, files.tmp));
		else await fs.rm(files.tmp, { force: true });
	}
	if (files.old && replaced) await fs.rm(files.old, { force: true });
	if (!files.refresh || marked === undefined) return [];
	if (swapDone) {
		// That save's swap put its file in: the marker holds the file it replaced, which the save removes.
		await fs.rm(files.refresh, { force: true });
		return [];
	}
	const guarded = authText !== undefined ? guardedBy(authText, marked) : [];
	if (guarded.length === 0) {
		// No login that refresh may have refreshed is in `file` now, or there is no `file`.
		await tellKept(file, await keepBeside(file, files.refresh));
		return [];
	}
	await tellGuard(file, files.refresh);
	return guarded;
}

/**
 * Recover, under the auth file's lock, what each save of the auth file `file` left beside it when it was killed, and
 * give back the logins in it that may not be refreshed (`guardName`). Every writer that takes the lock removes its own
 * files before it lets the lock go, so each file found here is a killed writer's, or was kept to be told. By the files
 * of each save (`SAVE_NAME`), compared by text with the refresh's marker, which holds the auth file as the refresh read
 * it, so a change written in place counts as one written by a rename:
 * - its whole new file and the evidence that its swap had not yet put it in: `file` holds what the refresh read
 *   (finishOverMarked), or there is no `file` and the save's `.old` name holds it, where the Windows recovery from
 *   error 1177 moves the file (finishAtEmptyName): the save is finished, so `file` holds the login its refresh got,
 *   and the refresh token the endpoint exchanged is never sent again. A file put at `file`, or written there in place,
 *   since then is never replaced: it stays, and the new file is kept beside it and told (keepNewer); while that file
 *   holds a login as the marker holds it, the marker stays, as in the next case, else it is removed;
 * - the marker while `file` still holds a login as the marker holds it (guardedBy), and its save did not swap: the
 *   endpoint may have exchanged that login's refresh token, and the login that refresh got is lost. The marker stays
 *   and is told, and that login, expired, is not refreshed until a person logs in again or deletes the marker;
 * - a whole file without that evidence (no marker, `file` changed since, or no `file`): `file` stays as it is, nothing
 *   is put back, and the file is kept beside it and told;
 * - the marker once its save swapped: removed, as the save removes it; once `file` holds no login as it holds it (or
 *   there is no `file`), and its save was not finished: kept and told; a marker its write did not finish (its refresh
 *   sent nothing), part of a new file, a `.old` file that is a second name of `file` or holds what the refresh read:
 *   removed; any other `.old` file: kept and told.
 * Each file kept, `<file>.replaced-<uuid>`, is told once in this process, with what to do with it.
 */
async function recoverKilledSaves(file: string): Promise<Set<string>> {
	const prefix = `${file}.`;
	const saves = new Map<string, SaveFiles>();
	const kept: string[] = [];
	for (const name of await savesBeside(file)) {
		const match = SAVE_NAME.exec(name.slice(prefix.length));
		if (!match) continue;
		if (match[3]) {
			kept.push(name);
			continue;
		}
		const files = saves.get(match[1]) ?? {};
		files[match[2] as keyof SaveFiles] = name;
		saves.set(match[1], files);
	}
	const guarded = new Set<string>();
	for (const [id, files] of saves) for (const login of await recoverSave(file, id, files)) guarded.add(login);
	for (const name of kept) await tellKept(file, name);
	return guarded;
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

/**
 * resolveApiKey's part under the auth file's lock: read, refresh when expired, save. An expired login is not refreshed
 * while a killed refresh's marker guards it (`guarded`, recoverKilledSaves), and its refresh is marked first
 * (markRefresh): the marker is removed once the save swapped the new login in, or once the refresh ended without one;
 * a save that fails leaves it, so no later process sends the refresh token the endpoint may have exchanged.
 */
async function resolveLockedLogin(file: string, provider: string, guarded: Set<string>): Promise<string | undefined> {
	const text = await readAuthText(file);
	if (text === undefined) return undefined;
	const storage = parseAuthStorage(text);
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
	// The refresh token of this login may be one a killed refresh had the endpoint exchange: that was told.
	if (expired && guarded.has(guardName(provider, entry))) return undefined;
	let refresh: RefreshMarker | undefined;
	if (expired) {
		try {
			refresh = await markRefresh(file, text);
		} catch (error) {
			// With no marker, a refresh killed after its exchange would leave nothing to stop a later process sending
			// that refresh token again: no token is sent.
			const shown = maskedError(error);
			await tellLoss(
				`marking a refresh of the ${provider} login in ${file} failed, so that login is not refreshed: ${shown instanceof Error ? shown.message : String(shown)}`,
			);
			return undefined;
		}
	}
	let keepMarker = false;
	try {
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
			kept = await saveLogin(file, provider, entry, login, refresh);
		} catch (error) {
			keepMarker = refresh !== undefined;
			const shown = maskedError(error);
			await tellLoss(
				`saving the ${provider} login this refresh got in ${file} failed, so the file may still hold the login it replaced${refresh ? `, whose refresh token the endpoint may have exchanged: ${refresh.marker} marks it, and no expired login in ${file} is refreshed while it is there: log in again, or delete it if the endpoint does not rotate refresh tokens` : ""}: ${shown instanceof Error ? shown.message : String(shown)}`,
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
	} finally {
		if (refresh && !keepMarker) await fs.rm(refresh.marker, { force: true });
	}
}

/**
 * Resolve API key for a provider from the auth file `OMP_TEST_AUTH_DB` names
 *
 * For API key credentials, returns the key directly. For OAuth credentials, returns the access token: an expired login
 * is refreshed first and saved back. The file is read first, then the files saves left beside it are listed: a stored
 * key with none of those beside it, or none this process has not told, is given back with no lock, and a file that
 * holds no login for `provider` gives none. Anything else, and no file at all (a recovery where the filesystem cannot
 * swap, or the Windows recovery from error 1177, has no file at the name for a moment, under the lock), is read again
 * under the auth file's lock, after the files killed saves left are recovered (recoverKilledSaves). When the lock is
 * not taken within `LOCK_WAIT_MS`, each file beside it is named as not checked, an OAuth login is not refreshed, and a
 * file that was not there is not read again (each a loss, told): a stored key read before is still given back.
 *
 * For google-gemini-cli and google-antigravity, returns JSON-encoded { token, projectId }
 */
export async function resolveApiKey(provider: string): Promise<string | undefined> {
	if (!$flag("E2E")) return undefined;

	// The auth file of the OAuth logins and stored keys, from `OMP_TEST_AUTH_DB`; none when unset.
	const authPath = Bun.env.OMP_TEST_AUTH_DB || undefined;
	if (!authPath) return undefined;
	const text = await readAuthText(authPath);
	const entry = parseAuthStorage(text)[provider];
	if (entry && entry.type !== "api_key" && entry.type !== "oauth") return undefined;
	const beside = (await savesBeside(authPath)).filter(name => !keptFilesTold.has(name));
	if (entry?.type === "api_key" && beside.length === 0) {
		maskKey(entry.key, `${provider} key`);
		return entry.key;
	}
	if (!entry && beside.length === 0 && text !== undefined) return undefined;
	// With no directory, no recovery can have the file away: there is nothing to read again.
	if (text === undefined && beside.length === 0 && !(await stateOf(path.dirname(authPath)))) return undefined;

	const lock = await takeAuthFileLock(authPath);
	if (typeof lock === "string") {
		if (beside.length > 0) {
			await tellLoss(
				`${lock}: the files a save left beside ${authPath} (${beside.map(name => path.basename(name)).join(", ")}) are not checked; each may hold a login: compare it with ${authPath}, copy any login you want to keep into it, then delete the file`,
			);
		}
		if (entry?.type === "api_key") {
			maskKey(entry.key, `${provider} key`);
			return entry.key;
		}
		if (entry?.type === "oauth") await tellLoss(`${lock}: the ${provider} login is not refreshed or saved`);
		if (text === undefined) await tellLoss(`${lock}: there was no ${authPath}, and it is not read again`);
		return undefined;
	}
	try {
		const guarded = await recoverKilledSaves(authPath);
		return await resolveLockedLogin(authPath, provider, guarded);
	} finally {
		lock.release();
	}
}
