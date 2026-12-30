/**
 * Shared helpers for internal-url protocol handlers that resolve IDs against
 * registered agent sessions.
 */

import * as path from "node:path";
import { AgentRegistry, refTranscriptStorage } from "../registry/agent-registry";
import {
	defaultSessionStorage,
	isInTemporaryLease,
	type SessionStorage,
	type TranscriptDirectorySnapshot,
	temporaryLeaseStorage,
} from "../session/session-storage";

/** Registered dirs, in registration order, each with the session that leased it (a caller without a session file). */
const extraArtifactsDirs = new Map<string, string | undefined>();
/** Deepest nesting `sessionFilesFromDisk` descends below an artifacts dir. */
const MAX_SCAN_DEPTH = 8;

interface SessionFilesScanOptions {
	onlyPreferred?: boolean;
	storage?: SessionStorage;
	directorySnapshot?: TranscriptDirectorySnapshot;
	/** See {@link artifactsDirsFromRegistry}. */
	leaseDirs?: readonly string[];
}

/**
 * Register `dir` for `agent://`/`history://` lookups. `ownerSessionId` is the session-manager id of the
 * caller without a session file that leased it ({@link artifactsDirsOwnedBy}).
 */
export function registerArtifactsDir(dir: string, options?: { ownerSessionId?: string }): () => void {
	extraArtifactsDirs.set(dir, options?.ownerSessionId);
	return () => {
		extraArtifactsDirs.delete(dir);
	};
}

/** The dirs registered on this thread for the session-manager id `ownerSessionId`, in registration order. */
export function artifactsDirsOwnedBy(ownerSessionId: string): string[] {
	const dirs: string[] = [];
	for (const [dir, owner] of extraArtifactsDirs) if (owner === ownerSessionId) dirs.push(dir);
	return dirs;
}

export function resetRegisteredArtifactDirsForTests(): void {
	extraArtifactsDirs.clear();
}

function isWithin(dir: string, parents: readonly string[]): boolean {
	const resolved = path.resolve(dir);
	return parents.some(parent => {
		const root = path.resolve(parent);
		return resolved === root || resolved.startsWith(`${root}${path.sep}`);
	});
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
 * registered at all). `options.leaseDirs` are the caller's temporary leases
 * (`callerTemporaryLeases` in `task/temporary-leases`): they come next, then
 * every registry-derived dir below one of them, so another caller's same-named
 * results, which live as long as their process, do not shadow the caller's own
 * or its nested children's. Absent both, the pre-existing process-global
 * ordering is preserved unchanged.
 */
export function artifactsDirsFromRegistry(options?: {
	preferredDir?: string;
	leaseDirs?: readonly string[];
}): string[] {
	// A set keeps first-insertion order and dedupes each dir in constant time.
	const dirs = new Set<string>();
	const addDir = (dir: string | null | undefined) => {
		if (dir) dirs.add(dir);
	};
	const registryDirs: string[] = [];
	for (const ref of AgentRegistry.global().list()) {
		const adopted = ref.session?.sessionManager?.getArtifactsDir();
		if (adopted) registryDirs.push(adopted);
		if (ref.sessionFile) registryDirs.push(ref.sessionFile.slice(0, -6));
	}
	if (options?.preferredDir) addDir(options.preferredDir);
	const leaseDirs = options?.leaseDirs ?? [];
	if (leaseDirs.length > 0) {
		for (const dir of leaseDirs) addDir(dir);
		for (const dir of registryDirs) if (isWithin(dir, leaseDirs)) addDir(dir);
	}
	for (const dir of registryDirs) addDir(dir);
	for (const dir of extraArtifactsDirs.keys()) addDir(dir);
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
 * the artifacts tree finds nothing. A dir in a temporary lease is walked in
 * the lease's file store (`temporaryLeaseStorage`), whatever store is
 * configured. When the same id appears in multiple dirs,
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
	const dirs = options?.onlyPreferred ? [] : artifactsDirsFromRegistry({ leaseDirs: options?.leaseDirs });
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
	const scan = (store: SessionStorage, dir: string, depth: number): void => {
		if (depth > MAX_SCAN_DEPTH || seenDirs.has(dir)) return;
		seenDirs.add(dir);
		// The snapshot is `storage`'s: it observes only the dirs walked there.
		const observed = store === storage ? snapshot : undefined;
		observed?.observe(dir);
		for (const file of store.listFilesSync(dir, "*.jsonl")) recordFile(file);
		const children = store.listDirsSync(dir, observed);
		for (const name of children) scan(store, path.join(dir, name), depth + 1);
	};
	const leaseStore = temporaryLeaseStorage();
	const storeOf = (dir: string): SessionStorage => (isInTemporaryLease(dir) ? leaseStore : storage);
	// A key-indexed store lists only directories it loaded; each artifacts dir is loaded once, with its subtree.
	const stored = dirs.filter(dir => storeOf(dir) === storage);
	if (stored.length > 0) await storage.load?.({ dirs: stored });
	for (const dir of dirs) {
		const store = storeOf(dir);
		// Most registered agents are leaves whose artifacts dir never got a
		// child: a store that knows a listing of one names nothing is spared
		// listing it, and the dir counts as walked, as a listing would leave it.
		// A snapshot walk observes every dir it is given.
		if (!(store === storage && snapshot) && !seenDirs.has(dir) && store.listsNothingSync?.(dir)) {
			seenDirs.add(dir);
			continue;
		}
		scan(store, dir, 0);
	}
	return found;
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
	storage: SessionStorage = defaultSessionStorage(),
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
		if (ref?.sessionFile && (await refTranscriptStorage(ref, storage).exists(ref.sessionFile))) return true;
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
