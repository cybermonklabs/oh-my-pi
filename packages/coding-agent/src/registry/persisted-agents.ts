import * as fs from "node:fs";
import * as path from "node:path";
import { logger } from "@oh-my-pi/pi-utils";
import { isAdvisorTranscriptName } from "../advisor/transcript-names";
import { readSessionHeaderIdSync } from "../session/session-header-id";
import {
	defaultSessionStorage,
	isSameJournalFile,
	type SessionJournalLiveness,
	sessionJournalLiveness,
	type SessionStorage,
} from "../session/session-storage";
import { RpcClosedError } from "../thread/rpc";
import { findRemoteSession } from "../thread/session-directory";
import { type AgentRef, type AgentRegistryApi, MAIN_AGENT_ID, refInstanceId } from "./agent-registry";

/** Where the live agent loop that holds a transcript's journal runs. */
export type LiveJournalHolder = Exclude<SessionJournalLiveness, "free">;

/**
 * The attached agent that actually runs this journal. A worker's lease is not
 * in main's module-local lease map: its open canonical mirror, stable session
 * id and current journal path prove reachability even when the OS probe says
 * `elsewhere`. Canonical tombstones and same-id copies prove no reachability.
 */
export function findAttachedJournalRef(
	registry: AgentRegistryApi,
	sessionFile: string,
	holder: LiveJournalHolder,
): AgentRef | undefined {
	if (holder === "copy") return undefined;
	for (const ref of registry.list()) {
		const session = ref.session;
		if (!session || !ref.sessionFile || !isSameJournalFile(ref.sessionFile, sessionFile)) continue;
		// The local writer probe already identifies this very journal.
		if (holder === "here") {
			if ("closed" in session && session.closed !== false) continue;
			return ref;
		}
		if (findRemoteSession(session.instanceKey) !== session || !("closed" in session)) continue;
		try {
			if (session.closed !== false) continue;
			const manager = session.sessionManager;
			const writerFile = manager.getSessionFile();
			if (!writerFile || !isSameJournalFile(writerFile, sessionFile)) continue;
			const sessionId = readSessionHeaderIdSync(sessionFile);
			// Peer metadata reads cross main: its mirror may close between them.
			if (sessionId !== undefined && manager.getSessionId() === sessionId && session.closed === false) return ref;
		} catch (error) {
			if (error instanceof RpcClosedError) continue;
			throw error;
		}
	}
	return undefined;
}

/**
 * When a session in this process runs the journal `sessionFile` of the record `id` (a pane resumed on a
 * subagent's transcript), the name means that session's agent: drop the dead record, bind the name to the
 * live agent, and return its ref. A journal held in another process, or a copy of a live one, has no agent
 * to name here (undefined).
 */
export function bindRunningJournalName(
	registry: AgentRegistryApi,
	id: string,
	sessionFile: string,
	holder: LiveJournalHolder,
): AgentRef | undefined {
	const live = findAttachedJournalRef(registry, sessionFile, holder);
	if (!live?.session || !live.sessionFile || live.id === id) return undefined;
	const stale = registry.get(id);
	if (stale && !stale.session && stale.sessionFile && isSameJournalFile(stale.sessionFile, sessionFile)) {
		registry.unregister(id, stale);
	}
	registry.bindLiveName(id, live.id, live.sessionFile);
	return live;
}

/**
 * The record a send to `name` is addressed to: `ref`, the caller's one lookup of the name (made here when
 * omitted). A parked record whose journal a session in this process runs is first repaired to name that
 * session (the repair the lifecycle would make on delivery), so the send is addressed to the session instance
 * that is really there.
 */
export function addressedRecord(
	registry: AgentRegistryApi,
	name: string,
	ref: AgentRef | undefined = registry.get(name),
): AgentRef | undefined {
	if (!ref || ref.session || !ref.sessionFile || ref.kind === "advisor" || ref.status === "aborted") return ref;
	const holder = sessionJournalLiveness(ref.sessionFile);
	if (holder === "free") return ref;
	return bindRunningJournalName(registry, ref.id, ref.sessionFile, holder) ?? ref;
}

/** Registry spelling of a live peer's journal entry. */
export function persistedPeerJournalId(name: string): string | undefined {
	if (
		path.basename(name) !== name ||
		!name.endsWith(".jsonl") ||
		name.includes(".bak") ||
		isAdvisorTranscriptName(name)
	) {
		return undefined;
	}
	return name.slice(0, -".jsonl".length);
}

export function samePersistedPeer(
	firstId: string,
	secondId: string,
	firstJournal: string | null,
	secondJournal: string | null,
): boolean {
	return (
		firstId === secondId ||
		(firstJournal !== null && secondJournal !== null && isSameJournalFile(firstJournal, secondJournal))
	);
}

export async function localDirEntries(dir: string): Promise<fs.Dirent[]> {
	try {
		return await fs.promises.readdir(dir, { withFileTypes: true });
	} catch (error) {
		const code = (error as NodeJS.ErrnoException).code;
		if (code === "ENOENT" || code === "ENOTDIR") return [];
		throw error;
	}
}

async function namedJournalEntries(root: string, name: string): Promise<string[]> {
	const candidates: string[] = [];
	const directories = [root];
	while (directories.length > 0) {
		const dir = directories.pop()!;
		const entries = await localDirEntries(dir);
		const stems = new Set<string>();
		for (const entry of entries) {
			if (!entry.isFile() && !entry.isSymbolicLink()) continue;
			const stem = persistedPeerJournalId(entry.name);
			if (stem === undefined) continue;
			stems.add(stem);
			if (stem === name) candidates.push(path.join(dir, entry.name));
		}
		// The roster only enters real directories with a corresponding journal in their parent.
		for (const entry of entries) {
			if (entry.isDirectory() && stems.has(entry.name)) directories.push(path.join(dir, entry.name));
		}
	}
	return candidates;
}

export type PersistedJournalAliasMatch = (journal: string) => boolean | Promise<boolean>;

/**
 * Check whether a pending roster lookup can reach an attached journal by this name.
 * Probes only filesystem entries and physical file identity, leaving the roster to bind the alias.
 */
export function persistedJournalAliasMatcher(rootFile: string, name: string): PersistedJournalAliasMatch | undefined {
	const filename = `${name}.jsonl`;
	if (persistedPeerJournalId(filename) !== name) return undefined;
	const root = sessionTreeRoot(rootFile);
	const rootEntry = path.join(root.artifactsPrefix, filename);
	let candidates: Promise<string[]> | undefined;
	return journal => {
		const file = path.resolve(journal);
		if (path.basename(file) === filename && file.startsWith(root.artifactsPrefix)) return true;
		// A file-less or virtual transcript cannot have a physical hard link.
		if (!fs.existsSync(file)) return false;
		if (isSameJournalFile(rootEntry, file)) return true;
		candidates ??= namedJournalEntries(root.artifactsPrefix, name);
		return candidates.then(entries => entries.some(entry => isSameJournalFile(entry, file)));
	};
}

/**
 * Why a transcript whose journal a live session holds is not revivable here,
 * and what to do with it instead. A journal running in another process cannot
 * be reached locally at all; one running here under a different file is a copy
 * carrying the live session's id, which a second loop must not take; and the
 * journal of a session this process is still opening is nobody's to revive
 * until that session attaches.
 */
export function liveJournalRefusal(id: string, sessionFile: string, holder: LiveJournalHolder): string {
	switch (holder) {
		case "elsewhere":
			return `Agent "${id}" is the transcript of a session another omp process is running, so it cannot be revived here. Reach it in that process, or read history://${id}.`;
		case "copy":
			return `Agent "${id}" is a copy of the transcript this session is running and carries its session id, so reviving it here would run a second agent loop on that session. Open it in its own process (\`omp --resume ${sessionFile}\`), or read history://${id}.`;
		case "here":
			return `Agent "${id}" is the transcript of a session this process is opening right now; it is not revivable while that session takes it. Retry in a moment, or read history://${id}.`;
	}
}

/**
 * Transcripts the scan refused to offer as revivable, by the id a sender would
 * address them with. Without them a name the roster deliberately left out
 * reads as a name that never existed, and the sender is told to consult a
 * roster that will never list it. Bounded, and re-checked on read, so an entry
 * whose session has since exited disappears instead of lying.
 */
const suppressedTranscripts = new Map<string, { sessionFile: string }>();

/** How many refusals are remembered; a tree with more live transcripts forgets the least recently met. */
const MAX_SUPPRESSED_TRANSCRIPTS = 256;

export function noteSuppressedTranscript(id: string, sessionFile: string, holder: SessionJournalLiveness): void {
	if (holder === "free") {
		suppressedTranscripts.delete(id);
		return;
	}
	// Re-inserted so the bound below drops the least recently met entry.
	suppressedTranscripts.delete(id);
	suppressedTranscripts.set(id, { sessionFile });
	for (const oldest of suppressedTranscripts.keys()) {
		if (suppressedTranscripts.size <= MAX_SUPPRESSED_TRANSCRIPTS) break;
		suppressedTranscripts.delete(oldest);
	}
}

/**
 * What to tell someone who addressed `id` and found no agent, when the last
 * roster scan met its transcript and refused to offer it as revivable.
 * Undefined when no scan refused that name, and when the session holding its
 * journal has since exited — the transcript is revivable again then, and the
 * next scan registers it.
 */
export function suppressedTranscriptNote(id: string): string | undefined {
	const refusal = suppressedTranscripts.get(id);
	if (!refusal) return undefined;
	const holder = sessionJournalLiveness(refusal.sessionFile);
	if (holder === "free") {
		suppressedTranscripts.delete(id);
		return undefined;
	}
	return liveJournalRefusal(id, refusal.sessionFile, holder);
}

export interface PersistedScanOptions {
	shouldContinue?: () => boolean;
	hydrateHistory?: boolean;
	/** Attribute direct children to this session id and qualify collisions instead of replacing another family's refs. */
	rootParentId?: string;
	/** Storage holding this session's child transcripts. */
	storage?: SessionStorage;
	/**
	 * When supplied, every (id → sessionFile) pair this scan restores or
	 * confirms as this root's parked ref is recorded here: the narrowest
	 * root-ownership token `ensurePersistedRoster` validates settled latches
	 * against, bounded by this root's own transcript tree.
	 */
	owned?: Map<string, string>;
	/** Live journals excluded from this scan, re-probed before reusing its latch. */
	suppressed?: Map<string, string>;
	/** Observe refs already registered from a different root whose transcript is also present in this root. */
	onCopiedRef?: (ref: AgentRef) => void;
	/**
	 * Observe each record the scan put under a name: the parked or killed record it registered (as returned by the
	 * registration, not a later lookup), or the live agent it bound a running journal's name to.
	 */
	onRestored?: (id: string, ref: AgentRef) => void;
}

/**
 * Upper bound on remembered roster latches. Once the bound is reached, only
 * settled entries are forgotten (oldest first), so an in-flight scan is never
 * evicted and a root whose latch was pruned is simply re-scanned on its next
 * ensure call.
 */
const MAX_PERSISTED_ROSTER_LATCHES = 32;

const kPersistedRosterLatches = Symbol("persistedRosterLatches");

/**
 * Failure-tolerant serialization tail for scan bodies. Distinct roots share one
 * process-global registry, so their scans must not interleave: a child
 * basename present in two roots' trees would otherwise be captured as
 * unregistered by both, and whichever registers last would CAS-skip the other,
 * leaving that root with a settled latch that never saw its own transcript.
 * The tail always stores a settled wrapper, so a failed scan can never poison
 * the queue for the next root.
 */
const kPersistedRosterScanTail = Symbol("persistedRosterScanTail");

interface PersistedRosterLatch {
	/** Settles when the root's roster scan finishes (success or logged failure). */
	pending: Promise<void>;
	/** True once `pending` has settled; only settled latches are evictable. */
	settled: boolean;
	/**
	 * Narrowest root-ownership token: every (id → sessionFile) pair this root's
	 * scan restored as a parked ref — registered fresh, replaced from another
	 * root, or confirmed already pointing at this root's own transcript. A
	 * settled latch is reusable only while every recorded ref still matches
	 * registry identity/session; a missing or re-targeted ref means another
	 * root's scan (or a release) moved the id, so this root must be re-scanned.
	 * Rebuilt per scan, the token stays bounded by the root's own transcript
	 * tree — no reverse global map.
	 */
	owned: Map<string, string>;
	/**
	 * The other half of the token: every (id → sessionFile) pair this scan
	 * refused to offer because a live session holds that journal. They are in
	 * no registry, so `owned` cannot speak for them, and a settled latch that
	 * ignored them would keep a sibling pane's transcript out of the roster
	 * for the rest of this process's life — long after that pane exited.
	 */
	suppressed: Map<string, string>;
	/**
	 * The record this root's scan put under each name (see {@link PersistedScanOptions.onRestored}), with the
	 * session instance it named when the scan put it there: what a send that waited for discovery may address,
	 * instead of whatever holds the name when it looks again.
	 */
	restored: Map<string, RestoredRecord>;
}

interface RegistryWithPersistedRosterLatches extends AgentRegistryApi {
	[kPersistedRosterLatches]?: Map<string, PersistedRosterLatch>;
	[kPersistedRosterScanTail]?: Promise<void>;
}

/**
 * A settled latch is reusable only while every parked ref its scan restored
 * still matches registry identity/session, and every transcript it refused is
 * still held by a live session. A missing ref (released) or one re-targeted at
 * a different session file (superseded by another root's scan) invalidates the
 * latch, as does a journal whose session has since exited, forcing a re-scan
 * that restores this root's own transcripts. Refs the scan did not restore are
 * not this root's to police.
 */
function latchStillValid(registry: AgentRegistryApi, latch: PersistedRosterLatch): boolean {
	for (const [id, sessionFile] of latch.owned) {
		const ref = registry.get(id);
		if (!ref || ref.sessionFile !== sessionFile) return false;
	}
	for (const sessionFile of latch.suppressed.values()) {
		if (sessionJournalLiveness(sessionFile) === "free") return false;
	}
	return true;
}

export function resolveRootSessionFile(
	registry: AgentRegistryApi,
	storage: SessionStorage = defaultSessionStorage(),
	hint?: string | null,
): string | undefined {
	const mainFile = registry.get(MAIN_AGENT_ID)?.sessionFile;
	const candidate =
		typeof hint === "string" && hint.endsWith(".jsonl")
			? hint
			: typeof mainFile === "string" && mainFile.endsWith(".jsonl")
				? mainFile
				: undefined;
	if (candidate === undefined) return undefined;
	let current: string = path.resolve(candidate);
	// The climb is unbounded: a subagent can nest arbitrarily deep (there is no
	// fixed depth ceiling in this tree), and stopping early would make parked
	// top-level siblings invisible to deep children.
	for (;;) {
		const parentFile: string = `${path.dirname(current)}.jsonl`;
		if (parentFile === current || !storage.existsSync(parentFile)) return current;
		current = parentFile;
	}
}

function rosterScanError(error: unknown): string {
	const text = error instanceof Error ? error.message : String(error);
	return text.length <= 200 ? text : `${text.slice(0, 197)}...`;
}

/** Whether `sessionFile` is the root transcript or lives in its artifacts tree. */
export function sessionFileBelongsToRoot(sessionFile: string, rootSessionFile: string): boolean {
	return resolvedFileInSessionTree(path.resolve(sessionFile), sessionTreeRoot(rootSessionFile));
}

/** A root transcript resolved once, to test many transcripts against it; see {@link resolvedFileInSessionTree}. */
export interface SessionTreeRoot {
	/** The resolved root transcript. */
	readonly file: string;
	/** Its artifacts directory, with a trailing separator. */
	readonly artifactsPrefix: string;
}

/** The last absolute root {@link sessionTreeRoot} resolved: rosters test every ref against one root. */
let lastSessionTreeRoot: { source: string; root: SessionTreeRoot } | undefined;

/** Resolve `rootSessionFile` for {@link resolvedFileInSessionTree}. */
export function sessionTreeRoot(rootSessionFile: string): SessionTreeRoot {
	if (lastSessionTreeRoot?.source === rootSessionFile) return lastSessionTreeRoot.root;
	const file = path.resolve(rootSessionFile);
	const root = { file, artifactsPrefix: `${file.slice(0, -".jsonl".length)}${path.sep}` };
	// A relative path resolves against the cwd of the moment.
	if (path.isAbsolute(rootSessionFile)) lastSessionTreeRoot = { source: rootSessionFile, root };
	return root;
}

/** A ref's resolved transcript, reused while its `sessionFile` is the same absolute path. */
const kResolvedSessionFile = Symbol("persisted-agents.resolved-session-file");

interface ResolvedSessionFileRef {
	[kResolvedSessionFile]?: { sessionFile: string; resolved: string };
}

/** `path.resolve(sessionFile)` of `ref`, without re-resolving an absolute path already seen for it. */
function resolvedRefFile(ref: object, sessionFile: string): string {
	const tagged = ref as ResolvedSessionFileRef;
	const cached = tagged[kResolvedSessionFile];
	if (cached?.sessionFile === sessionFile) return cached.resolved;
	const resolved = path.resolve(sessionFile);
	// A relative path resolves against the cwd of the moment.
	if (path.isAbsolute(sessionFile)) tagged[kResolvedSessionFile] = { sessionFile, resolved };
	return resolved;
}

/** {@link sessionFileBelongsToRoot} for an already-resolved `file` and root. */
export function resolvedFileInSessionTree(file: string, root: SessionTreeRoot): boolean {
	return file === root.file || file.startsWith(root.artifactsPrefix);
}

/**
 * Whether `ref` is an agent of the session whose transcript is `rootSessionFile`: the
 * process-global registry keeps earlier sessions' agents (a `/resume` leaves the last one's
 * behind), whose transcripts sit outside its artifacts tree. File-less refs belong, and so does
 * every ref while there is no root to compare against.
 */
export function isSessionTreeRef(ref: { sessionFile: string | null }, rootSessionFile: string | undefined): boolean {
	if (!rootSessionFile || !ref.sessionFile) return true;
	return resolvedFileInSessionTree(resolvedRefFile(ref, ref.sessionFile), sessionTreeRoot(rootSessionFile));
}

/** Keep old parked trees out of a new/current session's model-facing roster. */
export function isCurrentSessionRosterRef(
	ref: { status: string; sessionFile: string | null },
	rootSessionFile: string | undefined,
): boolean {
	if (ref.status !== "parked" || !rootSessionFile || !ref.sessionFile) return true;
	return sessionFileBelongsToRoot(ref.sessionFile, rootSessionFile);
}

/**
 * Restore parked sibling transcripts once per current root session. Scans are
 * latched per root: concurrent calls for the same root share one in-flight
 * scan, while distinct roots stay latched independently but serialize their
 * scan bodies behind a failure-tolerant tail (a child basename shared across
 * roots must be observed as already-registered, never raced unseen). A settled
 * latch is reusable only while every parked ref its scan restored still matches
 * registry identity/session: a shared id another root's scan replaced (or a
 * released ref) invalidates the latch, so returning to this root re-scans
 * through the tail and restores its own transcripts instead of leaving the
 * other root's refs in this roster. The latch
 * cache is bounded by forgetting settled roots oldest-first, so a switch back
 * to an old root re-scans only once its latch was pruned. IO failure degrades
 * roster counts, never task startup, and remains retryable.
 */
export async function ensurePersistedRoster(
	registry: AgentRegistryApi,
	sessionFileHint?: string | null,
	storage: SessionStorage = defaultSessionStorage(),
): Promise<string | undefined> {
	let root: string | undefined;
	try {
		root = resolveRootSessionFile(registry, storage, sessionFileHint);
	} catch (error) {
		logger.warn("Persisted agent roster root resolution failed; using in-memory peers", {
			error: rosterScanError(error),
		});
		return undefined;
	}
	if (!root) return undefined;

	const taggedRegistry = registry as RegistryWithPersistedRosterLatches;
	let latches = taggedRegistry[kPersistedRosterLatches];
	if (!latches) {
		latches = new Map();
		taggedRegistry[kPersistedRosterLatches] = latches;
	}
	const existing = latches.get(root);
	if (existing) {
		await existing.pending;
		if (existing.settled) {
			// A settled latch is reusable only while every parked ref its scan
			// restored still matches registry identity/session, and every
			// transcript it refused is still held by a live session. Another
			// root's scan can replace a shared id globally while this root's
			// latch sits settled; reusing the latch then would leave this root's
			// roster pointing at the other root's transcripts, or keep offering
			// nothing for a pane that has since exited. On any such change, drop
			// the latch and refresh this root through the same serialized scan
			// tail so its own transcripts win again.
			if (latchStillValid(registry, existing)) return root;
			if (latches.get(root) === existing) latches.delete(root);
			// A concurrent superseded waiter may already have inserted the fresh
			// latch; join it instead of scanning twice.
			const replacement = latches.get(root);
			if (replacement) {
				await replacement.pending;
				return root;
			}
		} else {
			// A failed scan already dropped its own latch; degrade to in-memory
			// peers and let the next call retry.
			return root;
		}
	}
	// Forget settled latches oldest-first once the bound is reached, so a
	// process that visits many roots doesn't accumulate one entry per root.
	// In-flight scans are never evicted: their latch is the single-flight guard.
	if (latches.size >= MAX_PERSISTED_ROSTER_LATCHES) {
		for (const [latchedRoot, latch] of latches) {
			if (latches.size < MAX_PERSISTED_ROSTER_LATCHES) break;
			if (latch.settled) latches.delete(latchedRoot);
		}
	}
	// Chain the scan body behind any other root's in-flight scan (same-root
	// calls never reach here: they joined the latch above). The tail always
	// stores a settled wrapper, so a failed scan settles it and the next root
	// still proceeds.
	const latch: PersistedRosterLatch = {
		pending: undefined!,
		settled: false,
		owned: new Map(),
		suppressed: new Map(),
		restored: new Map(),
	};
	const tail = taggedRegistry[kPersistedRosterScanTail] ?? Promise.resolve();
	const scan = tail.then(() =>
		registerPersistedSubagents(registry, root, {
			hydrateHistory: false,
			owned: latch.owned,
			suppressed: latch.suppressed,
			onRestored: (id, ref) => latch.restored.set(id, { ref, instanceId: refInstanceId(ref) }),
			storage,
		}),
	);
	taggedRegistry[kPersistedRosterScanTail] = scan.then(
		() => {},
		() => {},
	);
	latch.pending = scan.then(
		() => {
			const current = latches.get(root);
			if (current) current.settled = true;
		},
		error => {
			// A failed scan drops its latch so the next call retries; the failure
			// itself degrades to in-memory peers, never task startup.
			const current = latches.get(root);
			if (current && current.pending === latch.pending) {
				latches.delete(root);
			} else if (current) {
				current.settled = true;
			}
			logger.warn("Persisted agent roster scan failed; using in-memory peers", {
				rootSessionFile: root,
				error: rosterScanError(error),
			});
		},
	);
	latches.set(root, latch);
	await latch.pending;
	return root;
}

/** A record a roster scan put under a name, and the session instance it named then. */
export interface RestoredRecord {
	ref: AgentRef;
	instanceId: string | undefined;
}

/**
 * The record the latest roster scan of `root` put under `name`: the discovery's own result, which a send that waited
 * for discovery addresses. Undefined when that scan put nothing under the name.
 */
export function restoredRosterRecord(
	registry: AgentRegistryApi,
	root: string,
	name: string,
): RestoredRecord | undefined {
	// The latches live on the registry object itself, as `ensurePersistedRoster` keeps them.
	const taggedRegistry: RegistryWithPersistedRosterLatches = registry;
	return taggedRegistry[kPersistedRosterLatches]?.get(root)?.restored.get(name);
}

/**
 * Register persisted subagent and advisor transcripts as parked registry refs.
 *
 * `rootParentId` attributes freshly-discovered DIRECT children of `sessionFile`'s
 * own directory to that id instead of the {@link MAIN_AGENT_ID} default. A
 * caller scanning under its own session file (e.g. an ACP extension rescanning
 * `parentSessionFile`) should pass its own agent id so the scan cannot
 * misattribute another session's children to `MAIN_AGENT_ID` in a process with
 * several concurrent top-level sessions. Nested grandchildren are unaffected —
 * they already inherit their direct parent's id from the recursive scan.
 */
export async function registerPersistedSubagents(
	registry: AgentRegistryApi,
	sessionFile: string | null | undefined,
	options: PersistedScanOptions = {},
): Promise<void> {
	if (!sessionFile?.endsWith(".jsonl")) return;
	const { scanPersistedSubagents } = await import("./persisted-scan");
	await scanPersistedSubagents(registry, sessionFile, options);
}
