/**
 * Shared helpers for internal-url protocol handlers that resolve IDs against
 * registered agent sessions.
 */

import * as path from "node:path";
import { LRUCache } from "@oh-my-pi/pi-utils/lru";
import { AgentRegistry, type AgentRegistryApi } from "../registry/agent-registry";
import { type CallerIndexLookup, indexedRosterRevision, refreshCallerIndex } from "../registry/persisted-agents";
import {
	defaultSessionStorage,
	type SessionStorage,
	type TranscriptDirectorySnapshot,
	transcriptStorageKey,
} from "../session/session-storage";
import type { SessionStorageReads } from "../session/writer-lease";

const extraArtifactsDirs = new Set<string>();
/** Deepest nesting `sessionFilesFromDisk` descends below an artifacts dir. */
const MAX_SCAN_DEPTH = 8;

interface SessionFilesScanOptions {
	onlyPreferred?: boolean;
	storage?: SessionStorageReads;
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
export function artifactsDirsFromRegistry(options?: { preferredDir?: string }): string[] {
	// A set keeps first-insertion order and dedupes each dir in constant time.
	const dirs = new Set<string>();
	const addDir = (dir: string | null | undefined) => {
		if (dir) dirs.add(dir);
	};
	if (options?.preferredDir) addDir(options.preferredDir);
	for (const ref of AgentRegistry.global().list()) {
		addDir(ref.session?.sessionManager?.getArtifactsDir());
		if (ref.sessionFile) addDir(ref.sessionFile.slice(0, -6));
	}
	for (const dir of extraArtifactsDirs) addDir(dir);
	return [...dirs];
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
 * candidate path per id for ambiguity checks.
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
	const storage = options?.storage ?? defaultSessionStorage();
	const dirs = options?.onlyPreferred ? [] : artifactsDirsFromRegistry();
	if (preferredDir) dirs.unshift(preferredDir);
	const snapshot = options?.directorySnapshot;

	const found = options?.preserveDuplicates ? new Map<string, string[]>() : new Map<string, string>();
	const seenDirs = new Set<string>();
	const recordFile = (file: string): void => {
		const name = path.basename(file);
		if (!name.endsWith(".jsonl") || name.startsWith("__advisor")) return;
		const id = name.slice(0, -".jsonl".length);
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
		const children = storage.listDirsSync(dir, snapshot);
		for (const name of children) scan(path.join(dir, name), depth + 1);
	};
	// A key-indexed store lists only directories it loaded; each artifacts dir is loaded once, with its subtree.
	await storage.load?.({ dirs });
	for (const dir of dirs) {
		// Most registered agents are leaves whose artifacts dir never got a
		// child: a store that knows a listing of one names nothing is spared
		// listing it, and the dir counts as walked, as a listing would leave it.
		// A snapshot walk observes every dir it is given.
		if (!snapshot && !seenDirs.has(dir) && storage.listsNothingSync?.(dir)) {
			seenDirs.add(dir);
			continue;
		}
		scan(dir, 0);
	}
	return found;
}

interface CallerDiskFiles {
	storageKey: object;
	files: Map<string, string>;
	/** Plain file stores: the directory stamps the listing took. */
	directories?: TranscriptDirectorySnapshot;
	/** Other stores: the roster revision whose caller-tree index rows the listing read. */
	revision?: number;
}

// A settled roster tracks journal writers we know about, not additions by
// other processes. A file listing is reused only while its directory stamps
// hold, and an indexed listing only while a refreshed index still matches the
// roster it was read under. Other stores list again.
const callerDiskByRegistry = new WeakMap<AgentRegistryApi, LRUCache<string, CallerDiskFiles>>();

/**
 * Transcripts in the tree of the caller root `root`, keyed by agent id: a
 * lookup reads them before it serves another root's agent. A store without
 * directory stamps first refreshes the caller tree within the lookup's
 * deadline, once per lookup ({@link refreshCallerIndex}).
 */
export async function callerDiskFiles(
	registry: AgentRegistryApi,
	root: string,
	storage: SessionStorageReads,
	lookup: CallerIndexLookup,
): Promise<Map<string, string>> {
	const artifactDir = root.slice(0, -".jsonl".length);
	const storageKey = transcriptStorageKey(storage);
	let cache = callerDiskByRegistry.get(registry);
	const entry = cache?.get(artifactDir);
	const directories = storage.trackTranscriptDirectories?.();
	let revision: number | undefined;
	if (directories) {
		if (entry?.storageKey === storageKey && entry.directories?.isCurrent()) return entry.files;
	} else {
		revision = await refreshCallerIndex(registry, root, storage, lookup);
		if (revision !== undefined && entry?.storageKey === storageKey && entry.revision === revision) return entry.files;
	}
	cache?.delete(artifactDir);
	const files = await sessionFilesFromDisk(artifactDir, {
		onlyPreferred: true,
		storage,
		directorySnapshot: directories,
	});
	const reusable = directories
		? directories.isCurrent()
		: revision !== undefined && indexedRosterRevision(registry, root, storage) === revision;
	if (reusable) {
		if (!cache) {
			cache = new LRUCache({ max: 8 });
			callerDiskByRegistry.set(registry, cache);
		}
		cache.set(artifactDir, { storageKey, files, directories, revision });
	}
	return files;
}

/** An on-disk transcript of agent `id`. */
export interface DiskTranscript {
	id: string;
	file: string;
}

/** The transcript in `files` for `agentId`: the exact id, else the last case-insensitive match. */
export function matchDiskTranscript(files: Map<string, string>, agentId: string): DiskTranscript | undefined {
	const exact = files.get(agentId);
	if (exact) return { id: agentId, file: exact };
	const lower = agentId.toLowerCase();
	let match: DiskTranscript | undefined;
	for (const [id, file] of files) {
		if (id.toLowerCase() === lower) match = { id, file };
	}
	return match;
}

/**
 * Availability half of the `history://` resolution semantics: true when a
 * transcript for `agentId` can be served from a registered ref's live session
 * or retained session file, or from a stored `.jsonl` under a known artifacts
 * dir. Hint surfaces use this so they only advertise `history://<agentId>`
 * links that `HistoryProtocolHandler` can actually resolve. `storage` is the
 * caller's session tree storage, the one `history://` reads for the same
 * caller ({@link ResolveContext.storage}); omitted, the default session
 * storage. A retained sessionFile path is verified against that storage
 * before it counts, and probing never throws: a stale path or unreadable
 * artifacts subtree reads as unavailable instead of disturbing the caller's
 * delivery path.
 */
export async function hasResolvableTranscript(
	agentId: string,
	storage: SessionStorageReads = defaultSessionStorage(),
): Promise<boolean> {
	try {
		const registry = AgentRegistry.global();
		const lower = agentId.toLowerCase();
		let ref = registry.get(agentId);
		if (ref?.kind === "advisor") ref = undefined;
		ref ??= registry.list().find(candidate => candidate.kind !== "advisor" && candidate.id.toLowerCase() === lower);
		if (ref?.session) return true;
		// A running worker resolves to a "no transcript yet" note, not an error.
		if (ref?.status === "running") return true;
		// Asked asynchronously: a key-indexed store reads a path it has not loaded by its key.
		if (ref?.sessionFile && (await storage.exists(ref.sessionFile))) return true;
		const files = await sessionFilesFromDisk(undefined, { storage });
		for (const id of files.keys()) {
			if (id.toLowerCase() === lower) return true;
		}
	} catch {
		// Availability probing is advisory; any storage failure means the
		// transcript cannot be promised, never that delivery should fail.
	}
	return false;
}
