import * as path from "node:path";
import { logger } from "@oh-my-pi/pi-utils";
import { readSessionHeaderIdSync } from "../session/session-header-id";
import {
	defaultSessionStorage,
	isSameJournalFile,
	type SessionJournalLiveness,
	sessionJournalLiveness,
	sessionWriterClaimGeneration,
	type SessionStorage,
} from "../session/session-storage";
import { RpcClosedError } from "../thread/rpc";
import { findRemoteSession } from "../thread/session-directory";
import { type AgentRef, type AgentRegistryApi, MAIN_AGENT_ID } from "./agent-registry";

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
	/**
	 * The entries this scan records in `owned` for a journal it met running
	 * in this process, with the ref that ran it and the parked ref a
	 * settled latch answers with once that run ends.
	 */
	live?: Map<string, LiveOwnedEntry>;
	/** Observe refs already registered from a different root whose transcript is also present in this root. */
	onCopiedRef?: (ref: AgentRef) => void;
}

/**
 * Upper bound on remembered roster latches. Once the bound is reached, only
 * settled entries are forgotten (oldest first), so an in-flight scan is never
 * evicted and a root whose latch was pruned is simply re-scanned on its next
 * ensure call.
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
	 * The background re-scan a writer change started while this latch keeps
	 * answering, from its hold to its end; the latch it fills replaces this
	 * one when it ends. One at a time per latch: a writer change while it is
	 * held or runs starts no other.
	 */
	refresh?: Promise<void>;
	/** Starts {@link refresh} now if it is still held ({@link refreshHold}). */
	releaseRefresh?: () => void;
}

/** An `owned` entry whose journal a roster scan met running in this process. */
export interface LiveOwnedEntry {
	/** The id of the ref that ran the journal: the entry's own id, or the one it was bound to. */
	runner: string;
	/** The transcript in this root's tree. */
	sessionFile: string;
}

/** Whether `ref` is this root's own parked ref for `entry`: no session, on the same transcript. */
function isOwnParkedRef(ref: AgentRef, entry: LiveOwnedEntry): boolean {
	return ref.session === null && ref.sessionFile === entry.sessionFile;
}

interface RegistryWithPersistedRosterLatches extends AgentRegistryApi {
	[kPersistedRosterLatches]?: Map<string, PersistedRosterLatch>;
	[kPersistedRosterScanTail]?: Promise<void>;
	[kPersistedRosterRefreshes]?: Set<Promise<void>>;
	[kPersistedRosterLastCall]?: number;
	[kPersistedRosterHolds]?: Set<() => void>;
}

/**
 * What a settled latch still answers for.
 * - `"stale"`: a parked ref its scan restored no longer matches registry
 *   identity/session, or a transcript it refused is no longer held by a live
 *   session. The caller waits for a re-scan that restores this root's own
 *   transcripts. Refs the scan did not restore are not this root's to police.
 * - `"old"`: only a journal writer here started, stopped or moved since its
 *   scan started, or an agent the scan met running here ended and nothing
 *   else took its name. The latch's roster is the one a latch that ignored
 *   those would still answer, so the caller gets it at once while a re-scan
 *   runs; a lookup that misses a name waits for that re-scan.
 * - `"current"`: nothing changed.
 */
function latchState(registry: AgentRegistryApi, latch: PersistedRosterLatch): "stale" | "old" | "current" {
	let old = sessionWriterClaimGeneration() !== latch.claimGeneration;
	for (const [id, sessionFile] of latch.owned) {
		const ref = registry.get(id);
		if (ref && ref.sessionFile === sessionFile) continue;
		const live = latch.live.get(id);
		if (live === undefined) return "stale";
		// The run is over only once its runner is gone; for a run under the
		// entry's own id, the runner may be this root's own parked ref.
		const runner = registry.get(live.runner);
		if (runner !== undefined && !(live.runner === id && isOwnParkedRef(runner, live))) return "stale";
		// Any ref under the name but this root's own parked one (another
		// root's transcript) is stale.
		if (ref !== undefined && !isOwnParkedRef(ref, live)) return "stale";
		old = true;
	}
	for (const sessionFile of latch.suppressed.values()) {
		if (sessionJournalLiveness(sessionFile) === "free") return "stale";
	}
	return old ? "old" : "current";
}

function resolveRootSessionFile(
	registry: AgentRegistryApi,
	storage: SessionStorage,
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
 * other root's refs in this roster. A holder here that starts, stops or moves
 * a journal writer makes the latch's roster old without invalidating it: the
 * call gets that roster at once, and a full re-scan runs in the background,
 * one at a time per root, so a later call sees what it found rather than
 * reason about which ref that writer touched. The latch
 * cache is bounded by forgetting settled roots oldest-first, so a switch back
 * to an old root re-scans only once its latch was pruned. IO failure degrades
 * roster counts, never task startup, and remains retryable.
 */
export async function ensurePersistedRoster(
	registry: AgentRegistryApi,
	sessionFileHint?: string | null,
	storage: SessionStorage = defaultSessionStorage(),
): Promise<string | undefined> {
	(registry as RegistryWithPersistedRosterLatches)[kPersistedRosterLastCall] = performance.now();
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
	for (;;) {
		const existing = latches.get(root);
		if (!existing) break;
		await existing.pending;
		// A failed scan already dropped its own latch; degrade to in-memory
		// peers and let the next call retry.
		if (!existing.settled) return root;
		// A re-scan replaced this latch while the call waited: judge that one.
		if (latches.get(root) !== existing) continue;
		// A settled latch is reusable only while every parked ref its scan
		// restored still matches registry identity/session, and every
		// transcript it refused is still held by a live session. Another
		// root's scan can replace a shared id globally while this root's latch
		// sits settled; reusing the latch then would leave this root's roster
		// pointing at the other root's transcripts, or keep offering nothing
		// for a pane that has since exited. On any such change, drop the latch
		// and refresh this root through the same serialized scan tail so its
		// own transcripts win again. A journal writer change alone leaves the
		// roster as a latch that ignored writers would answer it, so this call
		// returns it and the re-scan runs in the background. The decision is
		// made on what the registry and the journals say now, with nothing
		// awaited between reading them and returning.
		const state = latchState(registry, existing);
		if (state === "current") return root;
		if (state === "old") {
			refreshInBackground(registry, latches, root, existing, storage);
			return root;
		}
		// A re-scan of this root already runs or is held, and a scan queued now
		// would only start after it: start it now, wait for it, and judge the
		// latch it leaves, which already answers for what changed before that
		// re-scan read it.
		if (existing.refresh) {
			existing.releaseRefresh?.();
			await existing.refresh;
			continue;
		}
		latches.delete(root);
		break;
	}
	// Forget settled latches oldest-first once the bound is reached, so a
	// process that visits many roots doesn't accumulate one entry per root.
	// In-flight scans are never evicted: their latch is the single-flight guard.
	// A settled latch whose background re-scan still runs can be; that re-scan's
	// result is then dropped, and the next call for its root scans anew.
	if (latches.size >= MAX_PERSISTED_ROSTER_LATCHES) {
		for (const [latchedRoot, latch] of latches) {
			if (latches.size < MAX_PERSISTED_ROSTER_LATCHES) break;
			if (latch.settled) latches.delete(latchedRoot);
		}
	}
	const { latch, scan } = scanRoot(registry, root, storage);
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
}

/**
 * Look for what a roster lookup needs. When it is missing, wait until the
 * caller root's settled roster covers every journal writer change from before
 * this lookup began, then look once more. With the roster already covering
 * them, the miss stands at once.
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
 * re-scan that never settles is waited for at most {@link LOOKUP_WAIT_DEFAULT_MS}.
 */
export async function lookOnceMore<T>(
	registry: AgentRegistryApi,
	look: () => T | undefined | Promise<T | undefined>,
	scope: RosterLookupScope,
): Promise<T | undefined> {
	const since = sessionWriterClaimGeneration();
	const deadline = performance.now() + lookupWaitMs;
	const found = await look();
	if (found !== undefined || !scope.sessionFile) return found;
	if (!(await waitForRosterCovering(registry, scope.sessionFile, scope.storage, since, deadline))) return found;
	return look();
}

/**
 * Wait until the roster of `sessionFile`'s root has settled on a scan that
 * read the writer generation at `since` or later: the re-scan running now, and
 * at most one more, which the roster call here starts when the settled latch
 * is still old. Resolves whether it waited; stops at `deadline`.
 */
async function waitForRosterCovering(
	registry: AgentRegistryApi,
	sessionFile: string,
	storage: SessionStorage | undefined,
	since: number,
	deadline: number,
): Promise<boolean> {
	let waited = false;
	for (let round = 0; round < 2; round++) {
		const root = await ensurePersistedRoster(registry, sessionFile, storage);
		const latch = root
			? (registry as RegistryWithPersistedRosterLatches)[kPersistedRosterLatches]?.get(root)
			: undefined;
		if (!latch?.settled || latch.claimGeneration >= since || !latch.refresh) return waited;
		waited = true;
		// A caller waits: a held re-scan starts now ({@link refreshHold}).
		latch.releaseRefresh?.();
		if (!(await settlesBefore(latch.refresh, deadline))) return waited;
	}
	return waited;
}

/** Whether `promise` settles before `deadline` (`performance.now()` time). */
async function settlesBefore(promise: Promise<void>, deadline: number): Promise<boolean> {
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
 * next root still proceeds. The caller sets the latch's `pending`.
 */
function scanRoot(
	registry: AgentRegistryApi,
	root: string,
	storage: SessionStorage,
): { latch: PersistedRosterLatch; scan: Promise<void> } {
	const taggedRegistry = registry as RegistryWithPersistedRosterLatches;
	const latch: PersistedRosterLatch = {
		pending: undefined!,
		settled: false,
		owned: new Map(),
		suppressed: new Map(),
		live: new Map(),
		// Read when the scan body starts, after any other root's scan ahead of it.
		claimGeneration: 0,
	};
	const tail = taggedRegistry[kPersistedRosterScanTail] ?? Promise.resolve();
	const scanOptions = {
		hydrateHistory: false,
		owned: latch.owned,
		suppressed: latch.suppressed,
		live: latch.live,
		storage,
	};
	const scan = tail.then(async () => {
		latch.claimGeneration = sessionWriterClaimGeneration();
		await registerPersistedSubagents(registry, root, scanOptions);
		// The scan decides on a free journal before anything else can run, so a
		// writer here can start, stop or move after it decided on that journal.
		// When one did, scan once more now, so a caller that waits already gets
		// the name given to that session; a change during the second scan is
		// for a later call.
		if (sessionWriterClaimGeneration() === latch.claimGeneration) return;
		latch.owned.clear();
		latch.suppressed.clear();
		latch.live.clear();
		latch.claimGeneration = sessionWriterClaimGeneration();
		await registerPersistedSubagents(registry, root, scanOptions);
	});
	taggedRegistry[kPersistedRosterScanTail] = scan.then(
		() => {},
		() => {},
	);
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
		const { latch, scan } = scanRoot(registry, root, storage);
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
		return latch.pending;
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
