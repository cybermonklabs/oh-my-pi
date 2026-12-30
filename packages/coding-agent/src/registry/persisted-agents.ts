import * as fs from "node:fs";
import * as path from "node:path";
import { logger } from "@oh-my-pi/pi-utils";
import { awaitSessionArtifactsCopied, pendingArtifactCopyInto } from "../session/artifact-copies";
import { isAdvisorTranscriptName } from "../advisor/transcript-names";
import { CHANGE_JOURNAL_FILE } from "../session/artifacts-dir-entries";
import { readSessionHeaderIdSync } from "../session/session-header-id";
import {
	artifactsTreeStems,
	defaultSessionStorage,
	FileSessionStorage,
	isSameJournalFile,
	localSessionWriterChanges,
	type SessionJournalLiveness,
	sessionJournalLiveness,
	sessionWriterClaimGeneration,
	SessionWriterChanges,
	type SessionStorage,
	type TranscriptDirectorySnapshot,
	type TranscriptIndexSnapshot,
	transcriptStorageKey,
} from "../session/session-storage";
import { RpcClosedError } from "../thread/rpc";
import { findRemoteSession } from "../thread/session-directory";
import { type AgentRef, type AgentRegistryApi, MAIN_AGENT_ID, refSessionStorage } from "./agent-registry";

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

/** Registry spelling of a live peer's journal entry. */
export function persistedPeerJournalId(name: string): string | undefined {
	if (
		path.basename(name) !== name ||
		!name.endsWith(".jsonl") ||
		name === CHANGE_JOURNAL_FILE ||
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

export type PersistedJournalAliasMatch = (journal: string) => Promise<boolean>;

/** The root transcript of `hint`'s tree by the local files alone; a session store can be slow or out. */
function localTreeRoot(hint: string): string {
	let journal = path.resolve(hint);
	for (;;) {
		const parent = `${path.dirname(journal)}.jsonl`;
		if (parent === journal || !fs.existsSync(parent)) return journal;
		journal = parent;
	}
}

/**
 * Check whether a pending roster lookup from `hint`'s tree can reach an attached journal by this name.
 * Probes only filesystem entries and physical file identity, leaving the roster to bind the alias.
 * `lookupRoot` finds the tree's root in an indexed store, whose transcripts need not be local files.
 */
export function persistedJournalAliasMatcher(
	hint: string,
	name: string,
	lookupRoot?: () => Promise<string | undefined>,
): PersistedJournalAliasMatch | undefined {
	const filename = `${name}.jsonl`;
	if (!hint.endsWith(".jsonl") || persistedPeerJournalId(filename) !== name) return undefined;
	let root: string | Promise<string> | undefined;
	let candidates: Promise<string[]> | undefined;
	return async journal => {
		const file = path.resolve(journal);
		const sameName = path.basename(file) === filename;
		// A file-less or virtual transcript cannot have a physical hard link.
		const onDisk = fs.existsSync(file);
		if (!sameName && !onDisk) return false;
		// Roster discovery cannot bind a different-name copy of a locally held journal to its live writer.
		if (lookupRoot && !sameName && sessionJournalLiveness(file) === "copy") return false;
		// Indexed roots can still contain materialized journals with physical aliases.
		root ??= lookupRoot ? lookupRoot().then(stored => stored ?? localTreeRoot(hint)) : localTreeRoot(hint);
		const { artifactsPrefix } = sessionTreeRoot(await root);
		if (sameName && file.startsWith(artifactsPrefix)) return true;
		if (!onDisk) return false;
		if (isSameJournalFile(path.join(artifactsPrefix, filename), file)) return true;
		candidates ??= namedJournalEntries(artifactsPrefix, name);
		return (await candidates).some(entry => isSameJournalFile(entry, file));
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
	/** The spellings of the root's artifacts directory to read; its {@link artifactsTreeStems} when omitted. */
	readStems?: readonly string[];
	directorySnapshot?: TranscriptDirectorySnapshot;
	/** Receives the pre-scan index snapshot after ownership has been recorded. */
	onTranscriptIndex?: (snapshot: TranscriptIndexSnapshot | undefined) => void;
	/**
	 * When supplied, every (id → sessionFile) pair this scan restores or
	 * confirms as this root's parked ref is recorded here: the narrowest
	 * root-ownership token `ensurePersistedRoster` validates settled latches
	 * against, bounded by this root's own transcript tree.
	 */
	owned?: Map<string, string>;
	/** Live journals excluded from this scan, re-probed before reusing its latch. */
	suppressed?: Map<string, string>;
	/**
	 * The entries this scan records in `owned` for a journal it met running
	 * in this process, with the ref that ran it and the parked ref a
	 * settled latch answers with once that run ends.
	 */
	live?: Map<string, LiveOwnedEntry>;
	/** Observe refs already registered from a different root whose transcript is also present in this root. */
	onCopiedRef?: (ref: AgentRef) => void;
	/**
	 * The header's session id the scanned file will hold, for a session the store does not hold a file for yet (a move
	 * at open on SQL storage writes nothing until the session's first write): the scan reads it from the file otherwise.
	 */
	rootSessionId?: string;
	/**
	 * The Vibe children the scanned file's entries claim, for the same session (see {@link rootSessionId}). Called
	 * at the scan's first classification of a transcript, not before the scan's own awaits, so an entry appended while
	 * it waits is claimed too.
	 */
	vibeChildIds?: () => ReadonlySet<string>;
}

/**
 * Custom entry type `ctx.startAgent` writes first into the transcript it keeps, so a scan after a restart knows the
 * agent ran elsewhere (no local session to focus or revive) rather than guessing from a missing `session_init`.
 * Lives here, not in the lazily loaded `persisted-scan`, so the writer does not pull the scanner into startup.
 */
export const EXTENSION_AGENT_ENTRY = "extension-agent";

/**
 * Upper bound on remembered roster latches. Once the bound is reached, only
 * settled entries are forgotten (those of the oldest calls first), so an
 * in-flight scan is never evicted and a root whose latch was pruned is simply
 * re-scanned on its next ensure call.
 */
const MAX_PERSISTED_ROSTER_LATCHES = 32;
/**
 * A background re-scan starts once no roster call has come for this long
 * ({@link refreshHold}): a burst of subagent starts and ends then shares one
 * re-scan, and its calls do not share the event loop with one.
 */
const REFRESH_QUIET_MS = 100;
/** A background re-scan never waits longer than this after the call that started it. */
const REFRESH_HOLD_MAX_MS = 1_000;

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
/** Background roster re-scans still running, whether or not their latch is still cached. */
const kPersistedRosterRefreshes = Symbol("persistedRosterRefreshes");
/** When the last roster call came (`performance.now()`), for {@link refreshHold}. */
const kPersistedRosterLastCall = Symbol("persistedRosterLastCall");
/** Releases for the background re-scans still held before they start. */
const kPersistedRosterHolds = Symbol("persistedRosterHolds");
/** Roster scan bodies started in this thread, every root's: orders a scan against the calls it answers. */
let rosterScanStarts = 0;
/** Roster scan bodies this registry ended, every root's, failed ones too: a lookup that missed while one ended looks again. */
const kPersistedRosterScanEnds = Symbol("persistedRosterScanEnds");
/**
 * Where a registry's persisted roster lives when another thread keeps it: a
 * subagent worker's proxy of the main thread's registry names the main
 * thread here. Roster calls on such a registry go to that thread, which
 * scans for every thread and holds the only latch, so a worker never walks
 * the tree itself, and its first subagent start answers from the roster the
 * main thread already holds. The owner reads the tree through its own
 * default storage: a worker run is always file-backed.
 */
export const kPersistedRosterOwner = Symbol("persistedRosterOwner");

/** What a lookup on a roster reads before its first look ({@link lookOnceMore}). */
export interface RosterLookupMark {
	/** The roster thread's {@link sessionWriterClaimGeneration}. */
	since: number;
	/** The roster registry's scan ends. */
	scansEnded: number;
}

/** The roster calls a registry's owner thread answers ({@link kPersistedRosterOwner}). */
export interface PersistedRosterOwner {
	ensure(sessionFileHint: string | null, reuse?: RosterReuse): Promise<string | undefined>;
	lookupMark(): RosterLookupMark;
	lookupWait(scope: RosterWaitScope, mark: RosterLookupMark, waitMs: number): Promise<boolean>;
	/** {@link settledRosterRevision}; with `verify`, against the store the owner reads the tree through. */
	settledRevision(rootSessionFile: string, verify?: boolean): number | undefined;
	restorePending(rootSessionFile: string, id: string): boolean;
}

/**
 * Order of `ensurePersistedRoster` calls: each call takes the next number when
 * it starts, before its root lookup. Lookups answer in any order, and no call
 * waits on another's, so latches are inserted in the order the lookups answer;
 * eviction goes by this number instead, so the bound forgets the settled
 * latches of the oldest calls first.
 */
let persistedRosterCallSeq = 0;

interface PersistedRosterLatch {
	/** Settles when the root's roster scan finishes (success or logged failure). */
	pending: Promise<void>;
	/** True once `pending` has settled; only settled latches are evictable. */
	settled: boolean;
	/** The `persistedRosterCallSeq` of the call that inserted this latch: its age for eviction. */
	seq: number;
	/** The store the scan read ({@link transcriptStorageKey}): plain file stores share one key. */
	storageKey: object;
	/**
	 * The spellings of the root's artifacts directory the scan read. A caller whose key spells it otherwise can have
	 * children stored under that spelling, which this scan did not see.
	 */
	readStems: readonly string[];
	/** Plain file stores: the directory stamps the scan took before it listed each directory. */
	directories?: TranscriptDirectorySnapshot;
	/** Indexed stores: whether the caller-tree rows the scan read still match the loaded index. */
	indexedTranscriptsCurrent?: () => boolean;
	/** The writer histories, this thread's and the workers' reports, already checked for changes in this root. */
	localScopeGeneration: number;
	remoteScopeGeneration: number;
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
	 * for the rest of this process's life — long after that pane exited. One
	 * of them freed makes the latch old, not stale: its holder ended, in
	 * another process or in another thread of this one (a subagent worker
	 * keeps its leases in its own table, so this thread meets them as
	 * `elsewhere`), and nothing here moved the writer generation.
	 */
	suppressed: Map<string, string>;
	/**
	 * The entries of `owned` whose journal the scan met running in this
	 * process ({@link LiveOwnedEntry}). Once the ref that ran one is gone and
	 * no other ref holds the name, the agent here has ended: its writer
	 * release also moves the writer generation, the entry changing makes the
	 * latch old, not stale, and the re-scan that follows offers its
	 * transcript as parked. A lookup that misses the name meanwhile waits for
	 * that re-scan ({@link lookOnceMore}). While that ref
	 * still exists (a session that switched to another journal), or another
	 * ref holds the name, the change is stale as for any other entry.
	 */
	live: Map<string, LiveOwnedEntry>;
	/**
	 * {@link sessionWriterClaimGeneration} when the scan behind this latch
	 * started. A holder in this process that starts or stops writing a journal,
	 * or moves its writer, changes what the scan would decide for it while the
	 * parked ref's id and path stay the same, so `owned` alone cannot see it.
	 * Any such change since makes the latch's roster old: calls still get it
	 * at once, and a re-scan runs in the background ({@link refresh}).
	 */
	claimGeneration: number;
	/**
	 * The {@link rosterScanStarts} count this latch's scan took when its body
	 * started: a roster call that came before then is answered by this scan,
	 * whatever has changed since.
	 */
	scanStart: number;
	/**
	 * The background re-scan a writer change started while this latch keeps
	 * answering, from its hold to its end; the latch it fills replaces this
	 * one when it ends. It resolves to that scan's {@link scanStart} when the
	 * scan succeeded, `undefined` when it failed, so a call that waited for it
	 * knows whether it answers the call even when other roots' calls evicted
	 * this latch meanwhile. One at a time per latch: a writer change while it
	 * is held or runs starts no other.
	 */
	refresh?: Promise<number | undefined>;
	/** Starts {@link refresh} now if it is still held ({@link refreshHold}). */
	releaseRefresh?: () => void;
}

/** An `owned` entry whose journal a roster scan met running in this process. */
export interface LiveOwnedEntry {
	/** The id of the ref that ran the journal: the entry's own id, or the one it was bound to. */
	runner: string;
	/** The transcript in this root's tree. */
	sessionFile: string;
	/**
	 * Whether a subagent worker (another thread of this process) held the
	 * journal: the scan met it through the worker's attached ref, where a scan
	 * that saw only the lease would have refused it, so its end leaves the
	 * name pending as a refused journal's does ({@link rosterRestorePending}).
	 */
	elsewhere: boolean;
}

/**
 * Whether `storage` holds the transcript of `ref`: two stores can hold different transcripts at one path. A ref that
 * names no storage has its transcript in the process's default one; plain file stores are one store.
 */
export function isRefInStorage(ref: AgentRef, storage: SessionStorage): boolean {
	return hasStorageKey(ref, transcriptStorageKey(storage));
}

function hasStorageKey(ref: AgentRef, storageKey: object): boolean {
	return transcriptStorageKey(refSessionStorage(ref) ?? defaultSessionStorage()) === storageKey;
}

/** Whether `ref` is this root's own parked ref for `entry`: no session, on the same transcript. */
function isOwnParkedRef(ref: AgentRef, entry: LiveOwnedEntry, storageKey: object): boolean {
	return ref.session === null && ref.sessionFile === entry.sessionFile && hasStorageKey(ref, storageKey);
}

interface RegistryWithPersistedRosterLatches extends AgentRegistryApi {
	[kPersistedRosterLatches]?: Map<string, PersistedRosterLatch>;
	[kPersistedRosterScanTail]?: Promise<void>;
	[kPersistedRosterRefreshes]?: Set<Promise<unknown>>;
	[kPersistedRosterLastCall]?: number;
	[kPersistedRosterHolds]?: Set<() => void>;
	[kPersistedRosterScanEnds]?: number;
	[kPersistedRosterOwner]?: PersistedRosterOwner;
	[kRemoteWriterChanges]?: SessionWriterChanges;
}

/** Journal writer changes subagent workers reported to this registry ({@link noteRemoteWriterChange}). */
const kRemoteWriterChanges = Symbol("remoteWriterChanges");

/**
 * The writer generation a roster on `registry` is built against: this
 * thread's ({@link sessionWriterClaimGeneration}) plus every change a
 * subagent worker reported. A worker's leases live in its own table, so
 * without its reports this thread would read a worker's new or ended
 * journal as a change to nothing.
 */
function rosterGeneration(registry: AgentRegistryApi): number {
	return (
		sessionWriterClaimGeneration() +
		((registry as RegistryWithPersistedRosterLatches)[kRemoteWriterChanges]?.generation ?? 0)
	);
}

/**
 * Records that a subagent worker stopped or moved a journal writer, from the resolved path `before` (to `after`
 * for a move): the roster on `registry` is old, and a settled roster of a tree holding either path is unsettled.
 */
export function noteRemoteWriterChange(registry: AgentRegistryApi, before?: string, after?: string): void {
	const taggedRegistry = registry as RegistryWithPersistedRosterLatches;
	(taggedRegistry[kRemoteWriterChanges] ??= new SessionWriterChanges()).record(before, after);
}

/**
 * The settled roster revision (its scan's {@link PersistedRosterLatch.scanStart}) a lookup may answer from without
 * discovery: no journal writer change in the tree since it settled, here or reported by a worker, and every ref it
 * restored still holds. With `verifyStorage`, the latch must also come from that store and its directories must be
 * unchanged. A writer change in another tree does not unsettle it: on success the latch's checked-writer marks move
 * past such changes. This does not change the wait for a genuine miss ({@link lookOnceMore}).
 */
export function settledRosterRevision(
	registry: AgentRegistryApi,
	rootSessionFile: string,
	verifyStorage?: SessionStorage,
): number | undefined {
	const taggedRegistry = registry as RegistryWithPersistedRosterLatches;
	const owner = taggedRegistry[kPersistedRosterOwner];
	if (owner) return owner.settledRevision(rootSessionFile, verifyStorage !== undefined);
	const latch = taggedRegistry[kPersistedRosterLatches]?.get(rootSessionFile);
	if (
		!latch?.settled ||
		(verifyStorage && (latch.storageKey !== transcriptStorageKey(verifyStorage) || !latch.directories?.isCurrent()))
	) {
		return undefined;
	}
	const remote = taggedRegistry[kRemoteWriterChanges];
	const localGeneration = localSessionWriterChanges.generation;
	const remoteGeneration = remote?.generation ?? 0;
	if (localGeneration !== latch.localScopeGeneration || remoteGeneration !== latch.remoteScopeGeneration) {
		const belongs = (file: string) => sessionFileBelongsToRoot(file, rootSessionFile);
		if (
			localSessionWriterChanges.affectsSince(latch.localScopeGeneration, belongs) ||
			remote?.affectsSince(latch.remoteScopeGeneration, belongs)
		) {
			return undefined;
		}
	}
	if (latchState(registry, latch, false) !== "current") return undefined;
	latch.localScopeGeneration = localGeneration;
	latch.remoteScopeGeneration = remoteGeneration;
	return latch.scanStart;
}

/** The settled latch of `root` that captured `storage`'s caller-tree index rows. */
function indexedLatch(
	registry: AgentRegistryApi,
	root: string,
	storage: SessionStorage,
): PersistedRosterLatch | undefined {
	const latch = (registry as RegistryWithPersistedRosterLatches)[kPersistedRosterLatches]?.get(root);
	if (!latch?.indexedTranscriptsCurrent || latch.storageKey !== transcriptStorageKey(storage)) return undefined;
	return settledRosterRevision(registry, root) === latch.scanStart ? latch : undefined;
}

/**
 * The settled roster revision whose caller-tree rows still match the index
 * `storage` has loaded. It does not refresh that index.
 */
export function indexedRosterRevision(
	registry: AgentRegistryApi,
	root: string,
	storage: SessionStorage,
): number | undefined {
	const latch = indexedLatch(registry, root, storage);
	return latch?.indexedTranscriptsCurrent?.() ? latch.scanStart : undefined;
}

/**
 * Verify a foreign fallback against a refreshed index without reading
 * transcript bodies. The refresh reads only the caller tree's key range: the
 * per-directory index answers for that range alone, and the rows compared are
 * the ones under it. Returns the revision it verified, or undefined when the
 * roster must be scanned again, as when its scan did not read the directory
 * the caller's `sessionFile` spells. Throws when the refresh is still pending
 * at the lookup bound ({@link setRosterLookupWaitForTests}).
 */
export async function indexedRosterCurrent(
	registry: AgentRegistryApi,
	root: string,
	storage: SessionStorage,
	sessionFile: string | null | undefined,
): Promise<number | undefined> {
	const latch = indexedLatch(registry, root, storage);
	if (!latch || !storage.refresh || !latch.readStems.includes(callerArtifactDir(root, sessionFile, storage))) {
		return undefined;
	}
	const deadline = performance.now() + lookupWaitMs;
	let refreshed: Promise<boolean>;
	try {
		refreshed = storage.refresh({ dirs: [root.slice(0, -".jsonl".length)] }).then(
			() => true,
			() => false,
		);
	} catch {
		// Fall back to discovery, which reports storage failures.
		return undefined;
	}
	// A pending check is not evidence that no caller transcript exists. Do not
	// start a second refresh after this wait expires or serve the foreign ref.
	if (!(await settlesBefore(refreshed, deadline))) {
		throw new Error("The caller's session index refresh is pending; try again in a moment.");
	}
	return (await refreshed) && indexedRosterRevision(registry, root, storage) === latch.scanStart
		? latch.scanStart
		: undefined;
}

/**
 * What a settled latch still answers for.
 * - `"stale"`: a parked ref its scan restored no longer matches registry
 *   identity/session. The caller waits for a re-scan that restores this
 *   root's own transcripts. Refs the scan did not restore are not this
 *   root's to police.
 * - `"old"`: only a journal writer here started, stopped or moved since its
 *   scan started, an agent the scan met running here ended and nothing else
 *   took its name, or a journal the scan refused as held is free now. The
 *   latch's roster is the one a latch that ignored those would still answer,
 *   so the caller gets it at once while a re-scan runs; a lookup that misses
 *   a name waits for that re-scan.
 * - `"current"`: nothing changed.
 *
 * `writerChanged` false judges the refs and refused journals alone, for a
 * caller that has checked the writer histories itself.
 */
function latchState(
	registry: AgentRegistryApi,
	latch: PersistedRosterLatch,
	writerChanged = rosterGeneration(registry) !== latch.claimGeneration,
): "stale" | "old" | "current" {
	let old = writerChanged;
	for (const [id, sessionFile] of latch.owned) {
		const ref = registry.get(id);
		if (ref && ref.sessionFile === sessionFile && hasStorageKey(ref, latch.storageKey)) continue;
		const live = latch.live.get(id);
		if (live === undefined) return "stale";
		// The run is over only once its runner is gone; for a run under the
		// entry's own id, the runner may be this root's own parked ref.
		const runner = registry.get(live.runner);
		if (runner !== undefined && !(live.runner === id && isOwnParkedRef(runner, live, latch.storageKey))) return "stale";
		// Any ref under the name but this root's own parked one (another
		// root's transcript) is stale.
		if (ref !== undefined && !isOwnParkedRef(ref, live, latch.storageKey)) return "stale";
		old = true;
	}
	return old || refusedJournalFreed(latch) ? "old" : "current";
}

/** Whether a journal `latch`'s scan refused as held by a live session is free now. */
function refusedJournalFreed(latch: PersistedRosterLatch): boolean {
	for (const sessionFile of latch.suppressed.values()) {
		if (sessionJournalLiveness(sessionFile) === "free") return true;
	}
	return false;
}

/**
 * The root transcript of the session tree `hint` (else the main session) lives in, found by climbing parent
 * transcripts. It restores nothing, so its cost does not grow with the transcripts in the tree. A fault
 * degrades to `undefined`, which leaves the caller with in-memory peers.
 */
export async function resolveRosterRoot(
	registry: AgentRegistryApi,
	hint?: string | null,
	storage: SessionStorage = defaultSessionStorage(),
): Promise<string | undefined> {
	try {
		// The main session is asked for only without a usable hint: on a subagent worker the lookup crosses to
		// the main thread. Its transcript roots a tree in its own store alone.
		let candidate = hint;
		if (typeof candidate !== "string" || !candidate.endsWith(".jsonl")) {
			const main = registry.get(MAIN_AGENT_ID);
			candidate = main && isRefInStorage(main, storage) ? main.sessionFile : undefined;
		}
		if (typeof candidate !== "string" || !candidate.endsWith(".jsonl")) return undefined;
		let current: string = path.resolve(candidate);
		// The climb is unbounded: a subagent can nest arbitrarily deep (there is no
		// fixed depth ceiling in this tree), and stopping early would make parked
		// top-level siblings invisible to deep children. A key-indexed store that
		// has not loaded a parent (that of a top-level session lies outside its
		// directory) is asked by its key; every other store answers at once, so no
		// I/O wait separates concurrent callers from their latches.
		for (;;) {
			const parentFile: string = `${path.dirname(current)}.jsonl`;
			if (parentFile === current) return current;
			const present =
				storage.isLoaded?.(parentFile) === false
					? await storage.exists(parentFile)
					: storage.existsSync(parentFile);
			if (!present) return current;
			current = parentFile;
		}
	} catch (error) {
		logger.warn("Persisted agent roster root resolution failed; using in-memory peers", {
			error: rosterScanError(error),
		});
		return undefined;
	}
}

/**
 * The artifacts directory of the caller's `root`. On a key-indexed store it is spelled as the caller's own key spells
 * it: a relative session's children are stored under that spelling or its normalized form, and the resolved root shows
 * neither.
 */
export function callerArtifactDir(
	root: string,
	sessionFile: string | null | undefined,
	storage: SessionStorage,
): string {
	const spelledByCaller =
		sessionFile && !(storage instanceof FileSessionStorage) && path.resolve(sessionFile) === root;
	return (spelledByCaller ? sessionFile : root).slice(0, -".jsonl".length);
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
 * When {@link ensurePersistedRoster} reuses a settled roster of the caller's store instead of scanning again:
 * - `valid`: while every ref its scan restored still holds; a writer change alone makes it old, and a re-scan
 *   runs in the background. For callers that need a roster, not a lookup answer.
 * - `verified`: also with unchanged directories. For a foreign fallback that failed its check.
 *
 * A lookup that could not skip discovery needs a roster with no writer change in the tree since it settled; it
 * waits through {@link lookOnceMore} for one that covers every writer change from before the lookup began.
 */
export type RosterReuse = "valid" | "verified";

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
 * other root's refs in this roster. A holder here that starts, stops or moves
 * a journal writer, or the end of a holder elsewhere of a journal the scan
 * refused, makes the latch's roster old without invalidating it: the call
 * gets that roster at once, and a full re-scan runs in the background, one at
 * a time per root, so a later call sees what it found rather than reason
 * about which ref that writer touched. A call that must wait for a re-scan
 * waits for none past the first that started after the call came: that scan
 * answers it even when its roster is stale again by the time it settles, so
 * a stream of changes cannot hold one call through scan after scan. `reuse`
 * adds the checks a foreign fallback needs. No call waits on another call's
 * root lookup, so latches are inserted and scans queued in the order the
 * lookups answer. The latch cache is bounded by forgetting the settled roots
 * of the oldest calls first (each call's `persistedRosterCallSeq`, taken
 * before its lookup), so a switch back to an old root re-scans only once its
 * latch was pruned. IO failure degrades roster counts, never task startup,
 * and remains retryable.
 */
export async function ensurePersistedRoster(
	registry: AgentRegistryApi,
	sessionFileHint?: string | null,
	storage: SessionStorage = defaultSessionStorage(),
	reuse: RosterReuse = "valid",
): Promise<string | undefined> {
	const owner = (registry as RegistryWithPersistedRosterLatches)[kPersistedRosterOwner];
	// Another thread keeps this roster: its latch answers, and nothing scans here.
	if (owner) return owner.ensure(sessionFileHint ?? null, reuse);
	(registry as RegistryWithPersistedRosterLatches)[kPersistedRosterLastCall] = performance.now();
	const seq = ++persistedRosterCallSeq;
	// A scan whose body starts after this count moved read everything this
	// call could ask about.
	const calledAt = rosterScanStarts;
	const root = await resolveRosterRoot(registry, sessionFileHint, storage);
	if (!root) return undefined;
	const storageKey = transcriptStorageKey(storage);
	const callerDir = callerArtifactDir(root, sessionFileHint, storage);

	const taggedRegistry = registry as RegistryWithPersistedRosterLatches;
	const latches = (taggedRegistry[kPersistedRosterLatches] ??= new Map());
	for (;;) {
		const existing = latches.get(root);
		if (!existing) break;
		await existing.pending;
		// A failed scan already dropped its own latch; degrade to in-memory
		// peers and let the next call retry.
		if (!existing.settled) return root;
		const readsCaller = existing.storageKey === storageKey && existing.readStems.includes(callerDir);
		// A scan that started after the call came answers it, also when a
		// later call's scan replaced its latch or other roots' calls evicted
		// it; a latch still cached answers it below. Every scan refreshes the
		// store it reads, so a call takes only a scan of its store.
		const answeredByScan = readsCaller && existing.scanStart > calledAt;
		if (answeredByScan && latches.get(root) !== existing) return root;
		// A re-scan replaced this latch while the call waited: judge that one.
		if (latches.get(root) !== existing) continue;
		// A settled latch is reusable only while every parked ref its scan
		// restored still matches registry identity/session. Another root's
		// scan can replace a shared id globally while this root's latch sits
		// settled; reusing the latch then would leave this root's roster
		// pointing at the other root's transcripts. On such a change, drop the
		// latch and refresh this root through the same serialized scan tail so
		// its own transcripts win again. A journal writer change alone, or a
		// refused journal now free, leaves the roster as a latch that ignored
		// writers would answer it, so this call returns it and the re-scan
		// runs in the background. A latch of another store that holds the same
		// paths answers no call. A verified call also needs unchanged
		// directories: another process's writes there move no writer
		// generation here. The decision is made on what the registry
		// and the journals say now, with nothing awaited between reading them
		// and returning.
		const state =
			!readsCaller || (reuse === "verified" && !existing.directories?.isCurrent())
				? "stale"
				: latchState(registry, existing);
		if (state === "current") return root;
		if (state === "old") {
			refreshInBackground(registry, latches, root, existing, storage);
			return root;
		}
		// This scan started after the call came, so it answers the call: what
		// changed since is a later call's to wait for.
		if (answeredByScan) return root;
		// A re-scan of this root already runs or is held, and a scan queued now
		// would only start after it: start it now, wait for it, and judge the
		// latch it leaves, which already answers for what changed before that
		// re-scan read it.
		if (readsCaller && existing.refresh) {
			existing.releaseRefresh?.();
			// A re-scan that succeeded and started after the call came answers
			// it, also when other roots' calls evicted this latch meanwhile, so
			// the latch it filled was dropped; a failed one answers nothing. A
			// verified call judges the latch that re-scan left.
			const refreshed = await existing.refresh;
			if (reuse === "valid" && (refreshed ?? 0) > calledAt) return root;
			continue;
		}
		latches.delete(root);
		break;
	}
	// Forget settled latches once the bound is reached, those of the oldest
	// calls first, so a process that visits many roots doesn't accumulate one
	// entry per root. In-flight scans are never evicted: their latch is the
	// single-flight guard. A settled latch whose background re-scan still runs
	// can be; that re-scan's result is then dropped, and the next call for its
	// root scans anew.
	if (latches.size >= MAX_PERSISTED_ROSTER_LATCHES) {
		const settled = [...latches].filter(([, latch]) => latch.settled).sort(([, a], [, b]) => a.seq - b.seq);
		for (const [latchedRoot] of settled) {
			if (latches.size < MAX_PERSISTED_ROSTER_LATCHES) break;
			latches.delete(latchedRoot);
		}
	}
	const { latch, scan } = scanRoot(registry, root, artifactsTreeStems(callerDir), storage, seq);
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

/**
 * Waits for every background roster re-scan running now to end, so the next
 * {@link ensurePersistedRoster} call answers from what it found; resolves
 * `false` at once when none runs. For tests: a lookup waits through
 * {@link lookOnceMore}, for its own root only.
 */
export async function waitForPersistedRosterRefresh(registry: AgentRegistryApi): Promise<boolean> {
	const taggedRegistry = registry as RegistryWithPersistedRosterLatches;
	const running = taggedRegistry[kPersistedRosterRefreshes];
	if (!running || running.size === 0) return false;
	// A caller waits: a held re-scan starts now, so the wait is one re-scan.
	// Each release deletes itself from the set, which iteration allows.
	for (const release of taggedRegistry[kPersistedRosterHolds] ?? []) release();
	await Promise.all(running);
	return true;
}

/** Longest a missed roster lookup waits for the re-scans that would answer it. */
const LOOKUP_WAIT_DEFAULT_MS = 30_000;
let lookupWaitMs = LOOKUP_WAIT_DEFAULT_MS;

/** Sets how long a missed roster lookup waits ({@link lookOnceMore}); `undefined` restores the default. */
export function setRosterLookupWaitForTests(ms: number | undefined): void {
	lookupWaitMs = ms ?? LOOKUP_WAIT_DEFAULT_MS;
}

/** The roster a lookup answers from: the caller's session file and the storage its tree is in. */
export interface RosterLookupScope {
	sessionFile?: string | null;
	storage?: SessionStorage;
	/** How the wait for a covering roster may reuse a settled one ({@link RosterReuse}); `valid` without it. */
	reuse?: RosterReuse;
}

/** {@link RosterLookupScope} as a roster owner thread hears it: it reads the tree through its own storage. */
export type RosterWaitScope = Omit<RosterLookupScope, "storage"> & { sessionFile: string };

/**
 * Look for what a roster lookup needs. When it is missing, wait until the
 * caller root's settled roster covers every journal writer change from before
 * this lookup began, and every end of a holder elsewhere (another process, or
 * another thread of this one) of a journal it refused, then look once more.
 * With the roster already covering them, the miss stands at once.
 *
 * `look` answers `undefined` only when the thing is missing from a search that
 * covered where it lives. A ref proves a search only for its own paths: the
 * ref, its transcript, and the output beside that transcript. An agent here
 * that just ended is absent until a re-scan that read the writer state after
 * its end offers it as parked, and a nested agent's output dir is listed only
 * through a ref, so a miss before such a re-scan settles is not an honest
 * one. A re-scan already running may have read that state before the end: the
 * wait is that re-scan and, when it does not cover the lookup, at most one
 * more, which a roster call starts; a held re-scan ({@link refreshHold})
 * starts at once. Nothing tells a name that never existed from an agent that
 * just ended, so a miss for one also pays that wait after a writer change. A
 * re-scan that never settles is waited for at most {@link LOOKUP_WAIT_DEFAULT_MS};
 * {@link rosterRestorePending} then says whether the name is still on its way.
 * A miss also looks once more when a scan of this registry ended while the
 * lookup ran: a re-scan that settled mid-look leaves nothing to wait for, but
 * may have registered what that look had already missed.
 */
export async function lookOnceMore<T>(
	registry: AgentRegistryApi,
	look: () => T | undefined | Promise<T | undefined>,
	scope: RosterLookupScope,
): Promise<T | undefined> {
	const owner = (registry as RegistryWithPersistedRosterLatches)[kPersistedRosterOwner];
	const mark = owner ? owner.lookupMark() : rosterLookupMark(registry);
	const deadline = performance.now() + lookupWaitMs;
	const found = await look();
	if (found !== undefined || !scope.sessionFile) return found;
	// Read after the first look, which may have set `reuse`.
	const lookup: RosterWaitScope = { sessionFile: scope.sessionFile, reuse: scope.reuse };
	const waitMs = Math.max(0, deadline - performance.now());
	const again = owner
		? await owner.lookupWait(lookup, mark, waitMs)
		: await rosterLookupWait(registry, { ...lookup, storage: scope.storage }, mark, waitMs);
	return again ? look() : found;
}

/** `registry`'s {@link RosterLookupMark} now: what a lookup reads before its first look. */
export function rosterLookupMark(registry: AgentRegistryApi): RosterLookupMark {
	return {
		since: rosterGeneration(registry),
		scansEnded: (registry as RegistryWithPersistedRosterLatches)[kPersistedRosterScanEnds] ?? 0,
	};
}

/**
 * After a first look marked at `mark` missed: wait for the re-scans that could
 * answer it, at most `waitMs`, and say whether to look once more: when it
 * waited, or when a scan of `registry` ended since the mark.
 */
export async function rosterLookupWait(
	registry: AgentRegistryApi,
	scope: RosterWaitScope & { storage?: SessionStorage },
	mark: RosterLookupMark,
	waitMs: number,
): Promise<boolean> {
	const waited = await waitForRosterCovering(
		registry,
		scope,
		scope.sessionFile,
		mark.since,
		performance.now() + waitMs,
	);
	return (
		waited || ((registry as RegistryWithPersistedRosterLatches)[kPersistedRosterScanEnds] ?? 0) !== mark.scansEnded
	);
}

/**
 * Wait until the roster of `sessionFile`'s root has settled on a scan that
 * read the writer generation at `since` or later and freed no journal it
 * refused since: the re-scan running now, and at most one more, which this
 * wait starts when the settled latch is still old and no re-scan runs.
 * Resolves whether it waited; stops at `deadline`.
 */
async function waitForRosterCovering(
	registry: AgentRegistryApi,
	scope: RosterLookupScope,
	sessionFile: string,
	since: number,
	deadline: number,
): Promise<boolean> {
	let waited = false;
	for (let round = 0; round < 2; round++) {
		const root = await ensurePersistedRoster(registry, sessionFile, scope.storage, scope.reuse);
		const latches = (registry as RegistryWithPersistedRosterLatches)[kPersistedRosterLatches];
		const latch = root ? latches?.get(root) : undefined;
		if (!root || !latches || !latch?.settled) return waited;
		// A holder elsewhere of a journal the scan refused moves no writer
		// generation here when it ends; the freed journal says it instead.
		if (latch.claimGeneration >= since && !refusedJournalFreed(latch)) return waited;
		// The roster call may have answered from a scan that started after it
		// came and left this latch's re-scan to a later call: start it here.
		refreshInBackground(registry, latches, root, latch, scope.storage ?? defaultSessionStorage());
		const refresh = latch.refresh;
		if (!refresh) return waited;
		waited = true;
		// A caller waits: a held re-scan starts now ({@link refreshHold}).
		latch.releaseRefresh?.();
		if (!(await settlesBefore(refresh, deadline))) return waited;
	}
	return waited;
}

/**
 * Whether the re-scan of `rootSessionFile`'s roster that is pending now may
 * offer `id`: `id` has no ref, that roster refused its transcript while a
 * holder elsewhere (another process, or another thread of this one) ran it,
 * or met it run by a subagent worker's attached ref, the transcript is still
 * there and free now, and the re-scan has not settled. The re-scan still
 * decides whether it offers it (a transcript with only a header is not
 * offered). A lookup that missed `id` past its bound can then say to try
 * again, rather than that no such agent exists.
 */
export function rosterRestorePending(registry: AgentRegistryApi, rootSessionFile: string, id: string): boolean {
	const taggedRegistry = registry as RegistryWithPersistedRosterLatches;
	const owner = taggedRegistry[kPersistedRosterOwner];
	if (owner) return owner.restorePending(rootSessionFile, id);
	if (registry.get(id) !== undefined) return false;
	const latch = taggedRegistry[kPersistedRosterLatches]?.get(rootSessionFile);
	if (!latch?.refresh) return false;
	const workerRun = latch.live.get(id);
	const sessionFile = latch.suppressed.get(id) ?? (workerRun?.elsewhere ? workerRun.sessionFile : undefined);
	return sessionFile !== undefined && fs.existsSync(sessionFile) && sessionJournalLiveness(sessionFile) === "free";
}

/** Whether `promise` settles before `deadline` (`performance.now()` time). */
async function settlesBefore(promise: Promise<unknown>, deadline: number): Promise<boolean> {
	const remaining = deadline - performance.now();
	if (remaining <= 0) return false;
	const { promise: timedOut, resolve } = Promise.withResolvers<boolean>();
	const timer = setTimeout(() => resolve(false), remaining);
	try {
		return await Promise.race([promise.then(() => true), timedOut]);
	} finally {
		clearTimeout(timer);
	}
}

/**
 * Scan `root` into a new latch, behind any other root's in-flight scan. The
 * tail always stores a settled wrapper, so a failed scan settles it and the
 * next root still proceeds. An artifact copy still running into this root is
 * awaited before the scan takes its place in the tail, so other roots' scans
 * never queue behind that copy. Past that wait the scan fails, as
 * `scanPersistedSubagents` does past its own, so the root stays retryable.
 * The caller sets the latch's `pending`; `seq` is the latch's age for
 * eviction ({@link PersistedRosterLatch.seq}).
 */
function scanRoot(
	registry: AgentRegistryApi,
	root: string,
	readStems: readonly string[],
	storage: SessionStorage,
	seq: number,
): { latch: PersistedRosterLatch; scan: Promise<void> } {
	const taggedRegistry = registry as RegistryWithPersistedRosterLatches;
	const latch: PersistedRosterLatch = {
		pending: undefined!,
		settled: false,
		seq,
		storageKey: transcriptStorageKey(storage),
		readStems,
		owned: new Map(),
		suppressed: new Map(),
		live: new Map(),
		// Read when the scan body starts, after any other root's scan ahead of it.
		claimGeneration: 0,
		localScopeGeneration: 0,
		remoteScopeGeneration: 0,
		scanStart: 0,
	};
	const scanOptions: PersistedScanOptions = {
		hydrateHistory: false,
		owned: latch.owned,
		suppressed: latch.suppressed,
		live: latch.live,
		storage,
		readStems,
		// The rows read before the scan, compared later for the paths it did not register.
		onTranscriptIndex: storage.trackTranscriptIndex
			? snapshot => {
					if (!snapshot) return;
					const registeredPaths = new Set(latch.owned.values());
					latch.indexedTranscriptsCurrent = () => snapshot(registeredPaths);
				}
			: undefined,
	};
	// Each pass reads the writer state, the directories and the index rows afresh.
	const scanPass = (): Promise<void> => {
		latch.localScopeGeneration = sessionWriterClaimGeneration();
		latch.remoteScopeGeneration = taggedRegistry[kRemoteWriterChanges]?.generation ?? 0;
		latch.claimGeneration = latch.localScopeGeneration + latch.remoteScopeGeneration;
		latch.directories = storage.trackTranscriptDirectories?.();
		scanOptions.directorySnapshot = latch.directories;
		latch.indexedTranscriptsCurrent = undefined;
		return registerPersistedSubagents(registry, root, scanOptions);
	};
	const chainScan = (): Promise<void> => {
		const tail = taggedRegistry[kPersistedRosterScanTail] ?? Promise.resolve();
		const scan = tail.then(async () => {
			latch.scanStart = ++rosterScanStarts;
			try {
				await scanPass();
				// The scan decides on a free journal before anything else can run, so a
				// writer here can start, stop or move after it decided on that journal.
				// When one did, scan once more now, so a caller that waits already gets
				// the name given to that session; a change during the second scan is
				// for a later call.
				if (rosterGeneration(registry) === latch.claimGeneration) return;
				latch.owned.clear();
				latch.suppressed.clear();
				latch.live.clear();
				await scanPass();
			} finally {
				taggedRegistry[kPersistedRosterScanEnds] = (taggedRegistry[kPersistedRosterScanEnds] ?? 0) + 1;
			}
		});
		taggedRegistry[kPersistedRosterScanTail] = scan.then(
			() => {},
			() => {},
		);
		return scan;
	};
	const scan = pendingArtifactCopyInto(root) ? awaitSessionArtifactsCopied(root).then(chainScan) : chainScan();
	return { latch, scan };
}

/**
 * Hold a background re-scan until no roster call has come for
 * {@link REFRESH_QUIET_MS}, or {@link REFRESH_HOLD_MAX_MS} after now,
 * whichever comes first. A caller that needs the re-scan ends the hold at
 * once with `release` (a stale call joining it, or a lookup waiting on a
 * miss). The timer does not keep the process alive.
 */
function refreshHold(registry: RegistryWithPersistedRosterLatches): { ready: Promise<void>; release(): void } {
	const { promise, resolve } = Promise.withResolvers<void>();
	const started = performance.now();
	const holds = (registry[kPersistedRosterHolds] ??= new Set());
	let timer: NodeJS.Timeout | undefined;
	const release = () => {
		clearTimeout(timer);
		holds.delete(release);
		resolve();
	};
	const check = () => {
		const quietAt = (registry[kPersistedRosterLastCall] ?? started) + REFRESH_QUIET_MS;
		const due = Math.min(quietAt, started + REFRESH_HOLD_MAX_MS);
		const now = performance.now();
		if (now >= due) {
			release();
			return;
		}
		timer = setTimeout(check, due - now);
		timer.unref?.();
	};
	holds.add(release);
	check();
	return { ready: promise, release };
}

/**
 * Re-scan `root` in the background for a settled latch whose roster only a
 * journal writer change made old: the latch keeps answering meanwhile, and
 * the latch the scan fills replaces it when the scan ends, unless a call has
 * dropped it since. The scan is held first ({@link refreshHold}), outside the
 * scan tail, so no other root's scan waits on the hold. One re-scan at a time
 * per latch; a writer change while it is held is in its scan, and one while
 * it runs makes it scan once more ({@link scanRoot}). A failure keeps the old
 * latch, and a later call starts another.
 */
function refreshInBackground(
	registry: AgentRegistryApi,
	latches: Map<string, PersistedRosterLatch>,
	root: string,
	old: PersistedRosterLatch,
	storage: SessionStorage,
): void {
	if (old.refresh) return;
	const taggedRegistry = registry as RegistryWithPersistedRosterLatches;
	const hold = refreshHold(taggedRegistry);
	old.releaseRefresh = hold.release;
	const refresh = hold.ready.then(() => {
		old.releaseRefresh = undefined;
		// The latch it fills takes the place of `old`, and its age with it.
		const { latch, scan } = scanRoot(registry, root, old.readStems, storage, old.seq);
		latch.pending = scan.then(
			() => {
				latch.settled = true;
				if (latches.get(root) === old) latches.set(root, latch);
			},
			error => {
				old.refresh = undefined;
				logger.warn("Persisted agent roster background re-scan failed; keeping the last roster", {
					rootSessionFile: root,
					error: rosterScanError(error),
				});
			},
		);
		// Only the scan's start number leaves: the old latch keeps no part of
		// a failed scan's roster.
		return latch.pending.then(() => (latch.settled ? latch.scanStart : undefined));
	});
	old.refresh = refresh;
	const running = (taggedRegistry[kPersistedRosterRefreshes] ??= new Set());
	running.add(refresh);
	void refresh.then(() => running.delete(refresh));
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
 *
 * Each agent a scan restores records the main session whose tree it joins
 * (`history.rootSessionId`): the one `sessionFile`'s header names, when that
 * is a main session's transcript. A scan scoped to a subagent's own transcript
 * (`rootParentId` names a subagent or advisor) takes the main session that
 * agent's record names instead, or records none: that header names the
 * subagent's own session, which is no main session's. A scan scoped to an
 * agent the registry does not hold records none too, since it cannot tell
 * which kind of transcript it reads.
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
