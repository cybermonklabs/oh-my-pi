import * as path from "node:path";
import { findMostRecentSession, newestCopyOfFile, resolveResumableSession } from "../session/session-listing";
import { SessionManager } from "../session/session-manager";
import { defaultSessionStorage, existsReconciled } from "../session/session-storage";
import { installConfiguredSessionStorage, SessionStorageConfigError } from "../session/session-storage-config";

/**
 * Install the configured session storage for a command that never reaches the root command's start-up install,
 * before it resolves or lists a session: without it a session stored in a database reads as missing. Prints a
 * misconfiguration to stderr, sets exit code 1, and returns false.
 */
export async function installSessionStorageForCommand(): Promise<boolean> {
	try {
		await installConfiguredSessionStorage(process.cwd());
		return true;
	} catch (err) {
		if (!(err instanceof SessionStorageConfigError)) throw err;
		process.stderr.write(`Error: ${err.message}\n`);
		process.exitCode = 1;
		return false;
	}
}

/**
 * Resolve a CLI session argument (file path, id prefix, or cwd default) to a session file path in the installed
 * session storage. A path names one copy and resolves to it; an id, and the cwd's most recent session, resolve to
 * the newest stored copy of that session.
 */
export async function resolveSessionFileArg(sessionArg: string | undefined, cwd: string): Promise<string> {
	const storage = defaultSessionStorage();
	if (sessionArg) {
		if (sessionArg.includes("/") || sessionArg.includes("\\") || sessionArg.endsWith(".jsonl")) {
			const resolved = path.resolve(sessionArg);
			if (await existsReconciled(storage, resolved)) return resolved;
			throw new Error(`Session file not found: ${resolved}`);
		}
		const match = await resolveResumableSession(sessionArg, cwd);
		if (!match) throw new Error(`Session "${sessionArg}" not found.`);
		return match.session.path;
	}
	const recent = await findMostRecentSession(await SessionManager.getDefaultSessionDirAsync(cwd));
	if (!recent) throw new Error(`No sessions found for ${cwd}. Pass a session file or id.`);
	return (await newestCopyOfFile(recent, storage))?.session.path ?? recent;
}
