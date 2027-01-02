/**
 * The host scope of SQL project moves: the per-host files of a sessions directory.
 *
 * Several hosts can share one SQL session store and one sessions path. A project move on one host may re-key only the
 * rows that host wrote, so each host keeps a scope, a random 32-hex id, in `.move-scope.json` in its own host-state
 * directory, and a store that takes part in moves writes that scope into the `move_scope` column of the rows it
 * creates. The file also names the host that made it: a file made by another host (a host-state directory on a shared
 * disk) gives this host no scope. It lists every spelling of the sessions directory an enabled store used, so a move
 * can find the rows written under each spelling.
 *
 * The host-state directory is the sessions directory by its real path, or `OMP_TEST_HOST_STATE_DIR` when set: a test
 * stands in for a second machine's disk with it.
 */
import { randomBytes } from "node:crypto";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { isEnoent } from "@oh-my-pi/pi-utils";

/** The scope file's name in the host-state directory. */
export const MOVE_SCOPE_FILE = ".move-scope.json";

/** The lock beside the scope file that its writers take to add a spelling. */
const MOVE_SCOPE_LOCK = ".move-scope.lock";

/** How long a writer waits for the scope file's lock before it gives up. */
const LOCK_WAIT_MS = 5000;

/** A lock older than this is a crashed writer's and is taken over. */
const STALE_LOCK_MS = 30_000;

/** A scope file: the scope, the host that made it, and every sessions-directory spelling an enabled store used. */
export interface MoveScopeFile {
	scope: string;
	host: string;
	spellings: string[];
}

/**
 * The sessions directory `dir` as the SQL move authority names it: its real path, or `dir` itself when it does not
 * exist. Only SQL claims, SQL moves and the per-host files use it; file-storage claims keep the spelling they have.
 */
export function canonicalProfile(dir: string): string {
	try {
		return fs.realpathSync(dir);
	} catch (err) {
		if (isEnoent(err)) return dir;
		throw err;
	}
}

/** The directory of the per-host files of the sessions directory `canonical` ({@link canonicalProfile}). */
export function hostStateDir(canonical: string): string {
	const override = process.env.OMP_TEST_HOST_STATE_DIR;
	return override ? override : canonical;
}

function parseScopeFile(text: string, file: string): MoveScopeFile {
	const value: unknown = JSON.parse(text);
	if (typeof value === "object" && value !== null) {
		const { scope, host, spellings } = value as Record<string, unknown>;
		if (
			typeof scope === "string" &&
			/^[0-9a-f]{32}$/.test(scope) &&
			typeof host === "string" &&
			Array.isArray(spellings) &&
			spellings.every(spelling => typeof spelling === "string")
		) {
			return { scope, host, spellings: spellings as string[] };
		}
	}
	throw new Error(`${file} is not a move scope file`);
}

/**
 * The scope file of the sessions directory `canonical`, read without making it: `undefined` when there is none. A file
 * that cannot be read or parsed throws.
 */
export async function readMoveScope(canonical: string): Promise<MoveScopeFile | undefined> {
	const file = path.join(hostStateDir(canonical), MOVE_SCOPE_FILE);
	let text: string;
	try {
		text = await fs.promises.readFile(file, "utf8");
	} catch (err) {
		if (isEnoent(err)) return undefined;
		throw err;
	}
	return parseScopeFile(text, file);
}

/** This host's scope in `file`: its scope when this host made it, else `undefined`. */
export function ownScope(file: MoveScopeFile | undefined): string | undefined {
	return file && file.host === os.hostname() ? file.scope : undefined;
}

/**
 * Whether a project move may move or edit a session row whose host scope is `scope`: a row of this host's scope
 * `own`, or a row older builds stored with no scope (`null`) when the caller attests that such rows are this host's
 * (`attested`). The planner and the move's transaction decide by the same test.
 */
export function eligibleScope(scope: string | null, own: string, attested: boolean): boolean {
	return scope === null ? attested : scope === own;
}

/** Write `file` whole, in place of the one at `target`: a temporary file, synced, then renamed over it. */
async function replaceScopeFile(target: string, file: MoveScopeFile): Promise<void> {
	const temporary = `${target}.${process.pid}.${randomBytes(4).toString("hex")}.tmp`;
	const handle = await fs.promises.open(temporary, "wx", 0o600);
	try {
		await handle.writeFile(`${JSON.stringify(file)}\n`);
		await handle.sync();
	} finally {
		await handle.close();
	}
	try {
		await fs.promises.rename(temporary, target);
	} catch (err) {
		await fs.promises.rm(temporary, { force: true });
		throw err;
	}
}

/** Run `work` holding the scope file's lock in `dir`. */
async function withScopeLock<T>(dir: string, work: () => Promise<T>): Promise<T> {
	const lock = path.join(dir, MOVE_SCOPE_LOCK);
	const deadline = Date.now() + LOCK_WAIT_MS;
	for (;;) {
		try {
			const handle = await fs.promises.open(lock, "wx", 0o600);
			await handle.close();
			break;
		} catch (err) {
			if ((err as NodeJS.ErrnoException).code !== "EEXIST") throw err;
			const stat = await fs.promises.stat(lock).catch(() => undefined);
			if (stat && Date.now() - stat.mtimeMs > STALE_LOCK_MS) {
				await fs.promises.rm(lock, { force: true });
				continue;
			}
			if (Date.now() > deadline) throw new Error(`the move scope lock ${lock} is held by another process`);
			await Bun.sleep(20);
		}
	}
	try {
		return await work();
	} finally {
		await fs.promises.rm(lock, { force: true });
	}
}

/**
 * This host's scope for the sessions directory `canonical`, made when there is none (`wx`, mode 0600), with `spelling`
 * (the sessions directory as the store was given it) added to the file's spellings. `undefined` when another host made
 * the file. Throws when the file cannot be made, read or updated.
 */
export async function ensureMoveScope(canonical: string, spelling: string): Promise<string | undefined> {
	const dir = hostStateDir(canonical);
	const target = path.join(dir, MOVE_SCOPE_FILE);
	let file = await readMoveScope(canonical);
	if (!file) {
		await fs.promises.mkdir(dir, { recursive: true });
		const made: MoveScopeFile = {
			scope: randomBytes(16).toString("hex"),
			host: os.hostname(),
			spellings: [spelling],
		};
		try {
			const handle = await fs.promises.open(target, "wx", 0o600);
			try {
				await handle.writeFile(`${JSON.stringify(made)}\n`);
				await handle.sync();
			} finally {
				await handle.close();
			}
			return made.scope;
		} catch (err) {
			// Another process made it first: read the one it made.
			if ((err as NodeJS.ErrnoException).code !== "EEXIST") throw err;
			file = await readMoveScope(canonical);
			if (!file) throw new Error(`${target} was made and then removed`);
		}
	}
	const scope = ownScope(file);
	if (scope === undefined || file.spellings.includes(spelling)) return scope;
	await withScopeLock(dir, async () => {
		const current = await readMoveScope(canonical);
		if (!current || current.spellings.includes(spelling)) return;
		await replaceScopeFile(target, { ...current, spellings: [...current.spellings, spelling] });
	});
	return scope;
}
