/**
 * Shared helpers for internal-url protocol handlers that resolve IDs against
 * registered agent sessions.
 */

import * as path from "node:path";
import { AgentRegistry } from "../registry/agent-registry";
import {
	defaultSessionStorage,
	type SessionStorage,
	type TranscriptDirectorySnapshot,
} from "../session/session-storage";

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

/** A session's report of its own end, as `ToolSession.registerDisposeCallback` and `ToolSession.isDisposed` give it. */
export interface DisposalSource {
	registerDisposeCallback?(callback: () => void): (() => void) | void;
	isDisposed?(): boolean;
}

/**
 * An artifacts dir in the set while something holds it: {@link registerArtifactsDir} with owners. It leaves the set
 * when its last hold lets go, or at {@link HeldArtifactsDir.end}, whichever comes first, and does not come back.
 */
export interface HeldArtifactsDir {
	/** Take a hold. The returned function lets go of it; calls after the first do nothing. */
	hold(): () => void;
	/**
	 * Hold until `session` is disposed. A session whose disposal has begun lets go at once: it may already have run the
	 * callbacks it was given, and nothing reads the dir through it any more. A session that cannot report its disposal
	 * holds for the life of the process, as every registration did before it had owners.
	 */
	holdUntilDisposed(session: DisposalSource): void;
	/** Leave the set now, whatever still holds, and take back the disposal callbacks left with sessions. */
	end(): void;
}

/**
 * Register `dir` for as long as its owners hold it ({@link HeldArtifactsDir}). A registration nothing ends stays for the
 * life of the process, so a process that hosts many sessions (an ACP server started with `--no-session`, an SDK host)
 * would keep every temporary dir its sessions made.
 */
export function registerHeldArtifactsDir(dir: string): HeldArtifactsDir {
	const unregister = registerArtifactsDir(dir);
	/** The callbacks to take back from sessions not yet disposed; a disposed one's is dropped, so nothing keeps it. */
	const detachers = new Set<() => void>();
	let holds = 0;
	let ended = false;
	const end = (): void => {
		if (ended) return;
		ended = true;
		unregister();
		const pending = [...detachers];
		detachers.clear();
		for (const detach of pending) detach();
	};
	const hold = (): (() => void) => {
		if (ended) return () => {};
		holds++;
		let released = false;
		return () => {
			if (released) return;
			released = true;
			holds--;
			if (holds === 0) end();
		};
	};
	return {
		hold,
		holdUntilDisposed(session) {
			if (ended) return;
			const release = hold();
			if (session.isDisposed?.()) {
				release();
				return;
			}
			let disposed = false;
			let detach: (() => void) | undefined;
			const returned = session.registerDisposeCallback?.(() => {
				disposed = true;
				if (detach) detachers.delete(detach);
				detach = undefined;
				release();
			});
			if (typeof returned === "function" && !disposed && !ended) {
				detach = returned;
				detachers.add(returned);
			}
		},
		end,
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
