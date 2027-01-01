import * as path from "node:path";
import { logger } from "@oh-my-pi/pi-utils";
import { artifactsTreeStems, customSessionStorage, type SessionStorage } from "../session/session-storage";
import { type AgentRef, type AgentRegistryApi, agentTranscriptStorage, MAIN_AGENT_ID } from "./agent-registry";

export interface PersistedScanOptions {
	shouldContinue?: () => boolean;
	hydrateHistory?: boolean;
	/** Attribute direct children to this session id and qualify collisions instead of replacing another family's refs. */
	rootParentId?: string;
	storage?: SessionStorage;
	/**
	 * When supplied, every (id → sessionFile) pair this scan restores or
	 * confirms as this root's parked ref is recorded here: the narrowest
	 * root-ownership token `ensurePersistedRoster` validates settled latches
	 * against, bounded by this root's own transcript tree.
	 */
	owned?: Map<string, string>;
	/** Observe refs already registered from a different root whose transcript is also present in this root. */
	onCopiedRef?: (ref: AgentRef) => void;
	/**
	 * The session id the scanned file will hold, for a session whose file is not stored yet (one that a SQL store
	 * moved as it opened writes nothing before its first write). Otherwise the scan reads it from the file.
	 */
	rootSessionId?: string;
	/**
	 * The Vibe children that the same session's entries claim. The scan calls it when it first needs them, not when
	 * it starts, so a child spawned meanwhile is claimed too. Without it, the scan takes them from the entries of the
	 * session this process runs on the scanned file, and reads the stored file only when it runs none.
	 */
	vibeChildIds?: () => ReadonlySet<string>;
	/**
	 * Read only the transcripts whose name is one of these agent names (ignoring case) and the transcripts of the agents
	 * they nest under, and decide each as a whole scan would; list the rest of the tree without reading it.
	 */
	only?: readonly string[];
	/** Given the transcripts of the tree an {@link only} scan reads, as resolved paths, before it reads them. */
	onOnly?: (transcripts: ReadonlySet<string>) => void;
}

/** What {@link ensurePersistedAgentsNamed} looked in: the caller's root transcript, and the ones of its tree it read. */
export interface NamedAgentsLookup {
	root: string;
	transcripts: ReadonlySet<string>;
}

/**
 * Custom entry type `ctx.startAgent` writes first into the transcript it keeps, so a scan after a restart knows the
 * agent ran elsewhere (no local session to focus or revive) rather than guessing from a missing `session_init`.
 * Lives here, not in the lazily loaded `persisted-scan`, so the writer does not pull the scanner into startup.
 */
export const EXTENSION_AGENT_ENTRY = "extension-agent";

/**
 * Upper bound on remembered roster latches. Once the bound is reached, only
 * settled entries are forgotten (oldest first), so an in-flight scan is never
 * evicted and a root whose latch was pruned is simply re-scanned on its next
 * ensure call.
 */
const MAX_PERSISTED_ROSTER_LATCHES = 32;

const kPersistedRosterLatches = Symbol("persistedRosterLatches");
const kCustomPersistedRosterLatches = Symbol("customPersistedRosterLatches");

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
	/** The spellings of the root's artifacts directory that the scan read ({@link artifactsTreeStems}). */
	stems: readonly string[];
}

interface RegistryWithPersistedRosterLatches extends AgentRegistryApi {
	[kPersistedRosterLatches]?: Map<string, PersistedRosterLatch>;
	[kCustomPersistedRosterLatches]?: WeakMap<SessionStorage, Map<string, PersistedRosterLatch>>;
	[kPersistedRosterScanTail]?: Promise<void>;
}

/**
 * A settled latch is reusable only while every parked ref its scan restored
 * still matches registry identity/session. A missing ref (released) or one
 * re-targeted at a different session file (superseded by another root's scan)
 * invalidates the latch, forcing a re-scan that restores this root's own
 * transcripts. Refs the scan did not restore are not this root's to police.
 */
function latchOwnershipValid(
	registry: AgentRegistryApi,
	owned: Map<string, string>,
	storage: SessionStorage | undefined,
): boolean {
	for (const [id, sessionFile] of owned) {
		const ref = registry.get(id);
		if (!ref || ref.sessionFile !== sessionFile || agentTranscriptStorage(ref) !== storage) return false;
	}
	return true;
}

async function resolveRootSessionFile(
	registry: AgentRegistryApi,
	hint?: string | null,
	storage?: SessionStorage,
): Promise<string | undefined> {
	// The main session is asked for only without a usable hint: on a subagent worker the lookup crosses to
	// the main thread.
	let candidate = typeof hint === "string" && hint.endsWith(".jsonl") ? hint : undefined;
	if (candidate === undefined) {
		const main = registry.get(MAIN_AGENT_ID);
		const mainFile = main && agentTranscriptStorage(main) === storage ? main.sessionFile : undefined;
		if (typeof mainFile === "string" && mainFile.endsWith(".jsonl")) candidate = mainFile;
	}
	if (candidate === undefined) return undefined;
	let current: string = storage ? candidate : path.resolve(candidate);
	// The climb is unbounded: a subagent can nest arbitrarily deep (there is no
	// fixed depth ceiling in this tree), and stopping early would make parked
	// top-level siblings invisible to deep children.
	for (;;) {
		const parentFile: string = `${path.dirname(current)}.jsonl`;
		if (parentFile === current || !(await (storage?.exists(parentFile) ?? Bun.file(parentFile).exists())))
			return current;
		current = parentFile;
	}
}

/**
 * The root transcript of the session tree `hint` (else the main session) lives in, found by climbing parent
 * transcripts. It restores nothing, so its cost does not grow with the transcripts in the tree. A fault
 * degrades to `undefined`, which leaves the caller with in-memory peers.
 */
export async function resolveRosterRoot(
	registry: AgentRegistryApi,
	hint?: string | null,
	storage?: SessionStorage,
): Promise<string | undefined> {
	try {
		return await resolveRootSessionFile(registry, hint, customSessionStorage(storage));
	} catch (error) {
		logger.warn("Persisted agent roster root resolution failed; using in-memory peers", {
			error: rosterScanError(error),
		});
		return undefined;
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
 * to an old root re-scans only once its latch was pruned. A failed scan degrades
 * roster counts and remains retryable. Throws when the store cannot tell the
 * caller's root: without it a lookup cannot tell the caller's agents from
 * another session's.
 */
export async function requirePersistedRoster(
	registry: AgentRegistryApi,
	sessionFileHint?: string | null,
	storage?: SessionStorage,
): Promise<string | undefined> {
	storage = customSessionStorage(storage);
	let root: string | undefined;
	try {
		root = await resolveRootSessionFile(registry, sessionFileHint, storage);
	} catch (error) {
		throw new Error(`Cannot read which session the caller belongs to: ${rosterScanError(error)}`, { cause: error });
	}
	if (!root) return undefined;

	const taggedRegistry = registry as RegistryWithPersistedRosterLatches;
	let latches: Map<string, PersistedRosterLatch>;
	if (storage) {
		const byStorage = (taggedRegistry[kCustomPersistedRosterLatches] ??= new WeakMap());
		latches = byStorage.get(storage) ?? new Map();
		byStorage.set(storage, latches);
	} else {
		latches = taggedRegistry[kPersistedRosterLatches] ??= new Map();
	}
	const stem = root.slice(0, -".jsonl".length);
	// A store that keeps keys as given can hold a session's children under several spellings of one directory, so the
	// callers of one resolved root share a scan only when it read the spelling of their own key.
	const latchKey = storage ? path.resolve(root) : root;
	const existing = latches.get(latchKey);
	if (existing) {
		await existing.pending;
		if (existing.settled) {
			// A settled latch is reusable only while every parked ref its scan
			// restored still matches registry identity/session. Another root's
			// scan can replace a shared id globally while this root's latch sits
			// settled; reusing the latch then would leave this root's roster
			// pointing at the other root's transcripts. On any missing or
			// re-targeted ref, drop the latch and refresh this root through the
			// same serialized scan tail so its own transcripts win again.
			if (existing.stems.includes(stem) && latchOwnershipValid(registry, existing.owned, storage)) return root;
			if (latches.get(latchKey) === existing) latches.delete(latchKey);
			// A concurrent superseded waiter may already have inserted the fresh
			// latch; join it instead of scanning twice.
			const replacement = latches.get(latchKey);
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
		stems: storage ? artifactsTreeStems(stem) : [stem],
	};
	const tail = taggedRegistry[kPersistedRosterScanTail] ?? Promise.resolve();
	const scan = tail.then(() =>
		registerPersistedSubagents(registry, root, { hydrateHistory: false, owned: latch.owned, storage }),
	);
	taggedRegistry[kPersistedRosterScanTail] = scan.then(
		() => {},
		() => {},
	);
	latch.pending = scan.then(
		() => {
			const current = latches.get(latchKey);
			if (current) current.settled = true;
		},
		error => {
			// A failed scan drops its latch so the next call retries; the failure
			// itself degrades to in-memory peers, never task startup.
			const current = latches.get(latchKey);
			if (current && current.pending === latch.pending) {
				latches.delete(latchKey);
			} else if (current) {
				current.settled = true;
			}
			logger.warn("Persisted agent roster scan failed; using in-memory peers", {
				rootSessionFile: root,
				error: rosterScanError(error),
			});
		},
	);
	latches.set(latchKey, latch);
	await latch.pending;
	return root;
}

/** {@link requirePersistedRoster} for a task start or a peer message, which goes on with in-memory peers when it fails. */
export async function ensurePersistedRoster(
	registry: AgentRegistryApi,
	sessionFileHint?: string | null,
	storage?: SessionStorage,
): Promise<string | undefined> {
	try {
		return await requirePersistedRoster(registry, sessionFileHint, storage);
	} catch (error) {
		logger.warn("Persisted agent roster root resolution failed; using in-memory peers", {
			error: rosterScanError(error),
		});
		return undefined;
	}
}

/**
 * {@link ensurePersistedRoster} for a message or model control that names `names`: restores the parked agents of the
 * caller's tree whose transcripts have one of these names (ignoring case), as the scan of the whole tree restores
 * them, and reads only their transcripts and those of the agents they nest under. It waits for no other lookup and no
 * roster scan, so a first message to a parked agent does not grow with the rest of the tree. A name with a path
 * separator can be a qualified id (`owner/name`) that no transcript name gives: it scans the whole tree instead, and
 * gives undefined, as it does when it cannot tell the caller's tree.
 */
export async function ensurePersistedAgentsNamed(
	registry: AgentRegistryApi,
	sessionFileHint: string | null | undefined,
	storage: SessionStorage | undefined,
	names: readonly string[],
): Promise<NamedAgentsLookup | undefined> {
	if (names.some(name => name === "" || name.includes("/") || name.includes("\\"))) {
		await ensurePersistedRoster(registry, sessionFileHint, storage);
		return undefined;
	}
	storage = customSessionStorage(storage);
	try {
		const root = await resolveRootSessionFile(registry, sessionFileHint, storage);
		if (!root) return undefined;
		let transcripts: ReadonlySet<string> = new Set();
		await registerPersistedSubagents(registry, root, {
			hydrateHistory: false,
			storage,
			only: names,
			onOnly: read => {
				transcripts = read;
			},
		});
		return { root, transcripts };
	} catch (error) {
		logger.warn("Persisted agent lookup failed; using in-memory peers", { names, error: rosterScanError(error) });
		return undefined;
	}
}

/**
 * Whether `id`, as a message resolved it after `lookup`, is the agent of another session's tree while the caller's
 * tree holds a transcript of that name: the registry keeps one agent per id, so a live agent of another tree that took
 * the id while the lookup read keeps the caller's own agent of that name from being restored under it.
 */
export function shadowedByAnotherTree(
	registry: AgentRegistryApi,
	id: string,
	lookup: NamedAgentsLookup | undefined,
): boolean {
	const ref = registry.get(id);
	if (!lookup || !ref?.sessionFile || isSessionTreeRef(ref, lookup.root)) return false;
	const name = `${id.slice(id.lastIndexOf("/") + 1)}.jsonl`.toLowerCase();
	for (const file of lookup.transcripts) if (path.basename(file).toLowerCase() === name) return true;
	return false;
}

/** Why a message to `id` is refused when {@link shadowedByAnotherTree}. */
export function shadowedMessage(id: string): string {
	return `${id} is now an agent of another session in this process; this session's own ${id} cannot take messages while that agent holds the id.`;
}

/**
 * Register persisted subagent and advisor transcripts as parked registry refs.
 *
 * `rootParentId` attributes the direct children of `sessionFile`'s own directory to that id instead of the
 * {@link MAIN_AGENT_ID} default; deeper ones already inherit their direct parent's id. Each agent a scan restores
 * records the main session whose tree it joins (`history.rootSessionId`): the one `sessionFile`'s header names, or,
 * when `rootParentId` names a subagent, the one that agent's record names (none if the registry does not hold it).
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
