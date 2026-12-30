/**
 * Shared helpers for internal-url protocol handlers that resolve IDs against
 * registered agent sessions.
 */

import * as path from "node:path";
<<<<<<< HEAD
import { isEnoent } from "@oh-my-pi/pi-utils";
import { type AgentRef, AgentRegistry, agentTranscriptStorage } from "../registry/agent-registry";
import { ensurePersistedRoster, isSessionTreeRef } from "../registry/persisted-agents";
import { CHANGE_JOURNAL_FILE } from "../session/artifacts-dir-entries";
import { customSessionStorage, type SessionStorage } from "../session/session-storage";
import { listSubSessionFiles } from "../session/sub-sessions";
import type { ResolveContext } from "./types";
||||||| 571236a1085b
import { isEnoent } from "@oh-my-pi/pi-utils";
import { AgentRegistry } from "../registry/agent-registry";
=======
import { AgentRegistry } from "../registry/agent-registry";
import {
	artifactsTreeScope,
	artifactsTreeStems,
	defaultSessionStorage,
	type SessionStorage,
	type TranscriptDirectorySnapshot,
} from "../session/session-storage";
>>>>>>> 0937feb22ad2

const extraArtifactsDirs = new Set<string>();
/** Deepest nesting `sessionFilesFromDisk` descends below an artifacts dir. */
const MAX_SCAN_DEPTH = 8;

interface SessionFilesScanOptions {
	onlyPreferred?: boolean;
	storage?: SessionStorage;
	directorySnapshot?: TranscriptDirectorySnapshot;
}

export function registerArtifactsDir(dir: string): () => void {
	extraArtifactsDirs.add(dir);
	return () => {
		extraArtifactsDirs.delete(dir);
	};
}

export function resetRegisteredArtifactDirsForTests(): void {
	extraArtifactsDirs.clear();
}

/**
 * Snapshot of artifacts dirs for every registered session, deduped.
 *
 * Collects TWO candidate dirs per ref, because a subagent reads from its
 * adopted (root-wide) `ArtifactManager.dir` but its own children are written
 * one level deeper, under `sessionFile.slice(0, -6)` (`task/index.ts`). A
 * depth-2+ subagent's output therefore lives in the write-time dir, not the
 * adopted one, so `agent://` must scan both or it 404s a live nested peer.
 * `addDir` dedup collapses the depth-0 case (both formulas agree) back to a
 * single entry.
 *
 * When `options.preferredDir` is supplied — the caller root's canonical
 * artifact directory, derived from the caller's session file — it is inserted
 * FIRST, ahead of every registry-derived dir. Under A/B same-id conflicts the
 * caller's own root must win even when the process-global registry's single
 * `Main` ref belongs to another root (or the caller's session is not
 * registered at all). Absent a preferred dir, the pre-existing process-global
 * ordering is preserved unchanged.
 */
<<<<<<< HEAD
export function artifactsDirsFromRegistry(options?: {
	preferredDir?: string;
	diskTranscriptsOnly?: boolean;
}): string[] {
	const dirs: string[] = [];
||||||| 571236a1085b
export function artifactsDirsFromRegistry(options?: { preferredDir?: string }): string[] {
	const dirs: string[] = [];
=======
export function artifactsDirsFromRegistry(options?: { preferredDir?: string }): string[] {
	// A set keeps first-insertion order and dedupes each dir in constant time.
	const dirs = new Set<string>();
>>>>>>> 0937feb22ad2
	const addDir = (dir: string | null | undefined) => {
		if (dir) dirs.add(dir);
	};
	if (options?.preferredDir) addDir(options.preferredDir);
	for (const ref of AgentRegistry.global().list()) {
		if (options?.diskTranscriptsOnly && agentTranscriptStorage(ref)) continue;
		addDir(ref.session?.sessionManager?.getArtifactsDir());
		if (ref.sessionFile) addDir(ref.sessionFile.slice(0, -6));
	}
	for (const dir of extraArtifactsDirs) addDir(dir);
	return [...dirs];
}

/**
 * The {@link artifactsTreeStems} of `dirs`, without each one that another of them holds: a subagent's artifacts
 * directory lies inside its parent's, and a SQL store runs one statement for each range it is given.
 */
function outermostStems(dirs: readonly string[]): string[] {
	const stems = new Set(dirs.flatMap(dir => artifactsTreeStems(dir)));
	return [...stems].filter(stem => {
		for (let end = stem.lastIndexOf(path.sep); end > 0; end = stem.lastIndexOf(path.sep, end - 1)) {
			if (stems.has(stem.slice(0, end))) return false;
		}
		return true;
	});
}

/**
 * Recursively scan artifacts dirs for agent session transcripts, keyed by
 * agent id (the `.jsonl` basename). Used by `history://` so transcripts of
 * agents no longer in the registry (unregistered one-shot helpers, released
 * agents, or any agent after session resume) remain reachable — mirroring how
 * `agent://` reads `.md` outputs straight off disk.
 *
 * Layout follows `task/index.ts`: a subagent's transcript is
 * `<artifactsDir>/<AgentId>.jsonl`, and its own children nest one level deeper
 * under `<artifactsDir>/<AgentId>/<AgentId>.<ChildId>.jsonl`. Advisor
 * transcripts (`__advisor*.jsonl`) are observability-only and excluded;
 * EPERM-rewrite backups (`.bak`) are skipped. The walk goes through the
 * session storage (`options.storage`, else the configured one), which is where
 * the transcripts are: under a key-indexed backend (`session.storage: sql`) a
 * resumed session's subagent transcripts are rows, and a directory walk of
 * the artifacts tree finds nothing. When the same id appears in multiple dirs,
 * the first hit wins (registry dirs are scanned first; a `preferredDir` from
 * the caller root is scanned before them), and within one directory a
 * transcript beats a nested same-id copy. `preserveDuplicates` retains every
 * candidate path per id for ambiguity checks. `onlyPreferred` limits discovery
 * to the supplied directory and its descendants, excluding registered roots.
 */
export function sessionFilesFromDisk(
	preferredDir: string | undefined,
	options: SessionFilesScanOptions & { preserveDuplicates: true },
): Promise<Map<string, string[]>>;
export function sessionFilesFromDisk(
	preferredDir?: string,
	options?: SessionFilesScanOptions & { preserveDuplicates?: false },
): Promise<Map<string, string>>;
export async function sessionFilesFromDisk(
	preferredDir?: string,
	options?: SessionFilesScanOptions & { preserveDuplicates?: boolean },
): Promise<Map<string, string> | Map<string, string[]>> {
<<<<<<< HEAD
	const dirs = artifactsDirsFromRegistry({ diskTranscriptsOnly: true });
||||||| 571236a1085b
	const dirs = artifactsDirsFromRegistry();
=======
	const storage = options?.storage ?? defaultSessionStorage();
	const dirs = options?.onlyPreferred ? [] : artifactsDirsFromRegistry();
>>>>>>> 0937feb22ad2
	if (preferredDir) dirs.unshift(preferredDir);
	if (storage.refresh || storage.load) {
		const scope = artifactsTreeScope(...outermostStems(dirs));
		await storage.refresh?.(scope);
		// A custom store can implement `load` without `refresh`, and its listings refuse a directory it has not loaded.
		await storage.load?.(scope);
	}
	const snapshot = options?.directorySnapshot;

	const found = options?.preserveDuplicates ? new Map<string, string[]>() : new Map<string, string>();
	const seenDirs = new Set<string>();
<<<<<<< HEAD
	const recordFile = (dir: string, entry: Dirent): void => {
		if (!entry.isFile() || !entry.name.endsWith(".jsonl")) return;
		if (entry.name === CHANGE_JOURNAL_FILE || entry.name.startsWith("__advisor")) return;
		const id = entry.name.slice(0, -".jsonl".length);
		const file = path.join(dir, entry.name);
||||||| 571236a1085b
	const recordFile = (dir: string, entry: Dirent): void => {
		if (!entry.isFile() || !entry.name.endsWith(".jsonl")) return;
		if (entry.name.startsWith("__advisor")) return;
		const id = entry.name.slice(0, -".jsonl".length);
		const file = path.join(dir, entry.name);
=======
	const recordFile = (file: string): void => {
		const name = path.basename(file);
		if (!name.endsWith(".jsonl") || name.startsWith("__advisor")) return;
		const id = name.slice(0, -".jsonl".length);
>>>>>>> 0937feb22ad2
		if (options?.preserveDuplicates) {
			const files = found as Map<string, string[]>;
			const candidates = files.get(id);
			if (candidates) candidates.push(file);
			else files.set(id, [file]);
		} else {
			const files = found as Map<string, string>;
			if (!files.has(id)) files.set(id, file);
		}
	};
	const scan = (dir: string, depth: number): void => {
		if (depth > MAX_SCAN_DEPTH || seenDirs.has(dir)) return;
		seenDirs.add(dir);
		snapshot?.observe(dir);
		for (const file of storage.listFilesSync(dir, "*.jsonl")) recordFile(file);
		for (const name of storage.listDirsSync(dir, snapshot)) scan(path.join(dir, name), depth + 1);
	};
<<<<<<< HEAD
	for (const dir of dirs) await scan(dir, 0);
	return found;
}

/** What a caller can read without a registry ref. Custom stores never fall back to disk. */
export async function transcriptFiles(
	root: string | undefined,
	storage: SessionStorage | undefined,
): Promise<Map<string, string>> {
	if (!storage) return sessionFilesFromDisk(root?.slice(0, -6));
	const files = new Map<string, string>();
	if (root) {
		for (const { agentId, file } of await listSubSessionFiles(root, { storage })) {
			if (!files.has(agentId)) files.set(agentId, file);
		}
	}
	return files;
}

/**
 * Custom backend of the caller's saved transcript tree. An unsaved caller has no tree, so it reads like a
 * disk-backed one; its in-memory store holds no child transcripts.
 */
export function callerTranscriptStorage(
	context: Pick<ResolveContext, "sessionFile" | "sessionStorage" | "session"> | undefined,
): SessionStorage | undefined {
	if (!context?.sessionFile) return undefined;
	return customSessionStorage(context.sessionStorage ?? context.session?.sessionManager?.getStorage?.());
}

/** A registry ref must use the caller's backend, and custom lookups are limited to the caller's tree. */
export function isTranscriptRefInScope(
	ref: AgentRef,
	root: string | undefined,
	storage: SessionStorage | undefined,
): boolean {
	return agentTranscriptStorage(ref) === storage && (!storage || (root !== undefined && isSessionTreeRef(ref, root)));
}

/** Directory entries of `dir`, or null when it is missing or not a directory. */
async function readDirEntries(dir: string): Promise<Dirent[] | null> {
	try {
		return await fs.readdir(dir, { withFileTypes: true });
	} catch (err) {
		if (isEnoent(err) || (err as NodeJS.ErrnoException).code === "ENOTDIR") return null;
		throw err;
||||||| 571236a1085b
	for (const dir of dirs) await scan(dir, 0);
	return found;
}

/** Directory entries of `dir`, or null when it is missing or not a directory. */
async function readDirEntries(dir: string): Promise<Dirent[] | null> {
	try {
		return await fs.readdir(dir, { withFileTypes: true });
	} catch (err) {
		if (isEnoent(err) || (err as NodeJS.ErrnoException).code === "ENOTDIR") return null;
		throw err;
=======
	for (const dir of dirs) {
		// Most registered agents are leaves whose artifacts dir never got a
		// child: a store that knows a listing of one names nothing is spared
		// listing it, and the dir counts as walked, as a listing would leave it.
		if (!seenDirs.has(dir) && storage.listsNothingSync?.(dir)) {
			seenDirs.add(dir);
			continue;
		}
		scan(dir, 0);
>>>>>>> 0937feb22ad2
	}
	return found;
}

/**
 * Availability half of the `history://` resolution semantics: true when a
 * transcript for `agentId` can be served from a registered ref's live session
<<<<<<< HEAD
 * or a retained transcript in the caller's backend. Hint surfaces use this
 * so they only advertise `history://<agentId>` links that can actually resolve.
 * A retained key is checked in its own backend, and probing never throws.
||||||| 571236a1085b
 * or retained session file, or from an on-disk `.jsonl` under a known
 * artifacts dir. Hint surfaces use this so they only advertise
 * `history://<agentId>` links that `HistoryProtocolHandler` can actually
 * resolve. A retained sessionFile path is verified on disk before it counts,
 * and probing never throws: a stale path or unreadable artifacts subtree
 * reads as unavailable instead of disturbing the caller's delivery path.
=======
 * or retained session file, or from a stored `.jsonl` under a known artifacts
 * dir. Hint surfaces use this so they only advertise `history://<agentId>`
 * links that `HistoryProtocolHandler` can actually resolve. `storage` is the
 * caller's session tree storage, the one `history://` reads for the same
 * caller ({@link ResolveContext.storage}); omitted, the default session
 * storage. A retained sessionFile path is verified against that storage
 * before it counts, and probing never throws: a stale path or unreadable
 * artifacts subtree reads as unavailable instead of disturbing the caller's
 * delivery path.
>>>>>>> 0937feb22ad2
 */
export async function hasResolvableTranscript(
	agentId: string,
<<<<<<< HEAD
	context?: Pick<ResolveContext, "sessionFile" | "sessionStorage" | "agentRegistry">,
||||||| 571236a1085b
export async function hasResolvableTranscript(agentId: string): Promise<boolean> {
=======
	storage: SessionStorage = defaultSessionStorage(),
>>>>>>> 0937feb22ad2
): Promise<boolean> {
	try {
		const storage = callerTranscriptStorage(context);
		const registry = context?.agentRegistry ?? AgentRegistry.global();
		const root =
			storage && context?.sessionFile
				? await ensurePersistedRoster(registry, context.sessionFile, storage)
				: undefined;
		const lower = agentId.toLowerCase();
		const visible = (ref: AgentRef) => ref.kind !== "advisor" && isTranscriptRefInScope(ref, root, storage);
		let ref = registry.get(agentId);
		if (ref && !visible(ref)) ref = undefined;
		ref ??= registry.list().find(candidate => visible(candidate) && candidate.id.toLowerCase() === lower);
		if (ref?.session) return true;
		// A running worker resolves to a "no transcript yet" note, not an error.
		if (ref?.status === "running") return true;
<<<<<<< HEAD
		if (ref?.sessionFile && (await (storage?.exists(ref.sessionFile) ?? isReadableFile(ref.sessionFile))))
			return true;
		const files = await transcriptFiles(root, storage);
||||||| 571236a1085b
		if (ref?.sessionFile && (await isReadableFile(ref.sessionFile))) return true;
		const files = await sessionFilesFromDisk();
=======
		// Asked asynchronously: a key-indexed store reads a path it has not loaded by its key.
		if (ref?.sessionFile && (await storage.exists(ref.sessionFile))) return true;
		const files = await sessionFilesFromDisk(undefined, { storage });
>>>>>>> 0937feb22ad2
		for (const id of files.keys()) {
			if (id.toLowerCase() === lower) return true;
		}
	} catch {
		// Availability probing is advisory; any storage failure means the
		// transcript cannot be promised, never that delivery should fail.
	}
	return false;
}
