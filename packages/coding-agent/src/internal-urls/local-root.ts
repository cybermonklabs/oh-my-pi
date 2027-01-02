/**
 * Where a session's `local://` root lives. Dependency-free (it reads its folder name from the import-free
 * `session/artifacts-dir-entries`) so the session manager can place spills (`local://<N>.log`) there without
 * importing the protocol handler.
 */
import * as os from "node:os";
import * as path from "node:path";
import { LOCAL_ROOT_DIR } from "../session/artifacts-dir-entries";

export interface LocalProtocolOptions {
	getArtifactsDir?: () => string | null;
	getSessionId?: () => string | null;
	/**
	 * {@link getArtifactsDir}'s answer, awaited. Options a worker received from main carry it, so a read that must
	 * not hold the worker (a bash call's file-change privacy) awaits main instead of parking on it.
	 */
	readArtifactsDir?: () => Promise<string | null>;
}

const WINDOWS_LOCAL_ROOT_MAX_CHARS = 180;

function safeSessionId(options: LocalProtocolOptions): string {
	const raw = options.getSessionId?.() ?? "session";
	const safe = raw.replace(/[^a-zA-Z0-9_.-]/g, "_");
	return safe && safe !== "." && safe !== ".." ? safe : "session";
}

/** Resolve the session-scoped local:// root, shortening long Windows artifact paths before writes hit MAX_PATH. */
export function resolveLocalRoot(options: LocalProtocolOptions, platform: NodeJS.Platform = process.platform): string {
	const artifactsDir = options.getArtifactsDir?.();
	if (artifactsDir) {
		const candidate = path.resolve(artifactsDir, LOCAL_ROOT_DIR);
		if (platform !== "win32" || candidate.length < WINDOWS_LOCAL_ROOT_MAX_CHARS) return candidate;
	}

	// Key long Windows paths by session ID so spills remain accessible after a session moves.
	return path.join(os.tmpdir(), "omp-local", safeSessionId(options));
}

/**
 * {@link resolveLocalRoot}, with the artifacts dir awaited where the options read it that way: a subagent worker's
 * bash call awaits main for it instead of holding the whole worker while main is busy.
 */
export async function resolveLocalRootAsync(
	options: LocalProtocolOptions,
	platform: NodeJS.Platform = process.platform,
): Promise<string> {
	if (!options.readArtifactsDir) return resolveLocalRoot(options, platform);
	const artifactsDir = await options.readArtifactsDir();
	return resolveLocalRoot({ ...options, getArtifactsDir: () => artifactsDir }, platform);
}
