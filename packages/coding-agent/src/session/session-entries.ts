import type { AgentMessage } from "@oh-my-pi/pi-agent-core";
import type {
	ImageContent,
	MessageAttribution,
	ServiceTierByFamily,
	StopReason,
	TextContent,
	Usage,
} from "@oh-my-pi/pi-ai";
import type { StructuredSubagentSchemaMode } from "@oh-my-pi/pi-tui/tools/task";
import type { ConfiguredThinkingLevel } from "@oh-my-pi/pi-tui/thinking";
import type { CompactionMethod } from "./compaction-methods";
import type { WorkPoolYieldItem } from "../task/workpool-yield";
import type { SubagentSpawnSpec } from "../task/spawn-spec";
import type { RetryFallbackRole } from "./retry-fallback-chains";
import type { RuntimeIdentity } from "./runtime-identity";
import type { SessionReducerSnapshot } from "./session-reducers";

export const CURRENT_SESSION_VERSION = 3;

export const SESSION_TITLE_SLOT_BYTES = 256;

export const SESSION_TITLE_SLOT_ENTRY_TYPE = "title";

export const TITLE_CHANGE_ENTRY_TYPE = "title_change";

export type SessionTitleSource = "auto" | "user";

/** Fixed-width first-line slot carrying the mutable current session title. */
export interface SessionTitleSlotEntry {
	type: typeof SESSION_TITLE_SLOT_ENTRY_TYPE;
	v: 1;
	title: string;
	source?: SessionTitleSource;
	updatedAt: string;
	pad: string;
}

export const EPHEMERAL_MODEL_CHANGE_ROLE = "fallback";

/** A prewalk or plan-yolo handoff: restored on resume, passed over when looking up the assigned role. */
export const PREWALK_MODEL_CHANGE_ROLE = "prewalk";

/** `custom` type of the entry with the candidates a list gave the session's requested model (`ModelCandidates`). */
export const MODEL_CANDIDATES_ENTRY_TYPE = "model-candidates";

export interface SessionHeader {
	type: "session";
	version?: number; // v1 sessions don't have this
	id: string;
	title?: string; // Auto-generated title from first message
	titleSource?: SessionTitleSource;
	timestamp: string;
	cwd: string;
	/** A credential match or uncertain upload persists across resume. */
	requestCaptureStop?: "credential-match" | "capture-write-uncertain";
	requestCaptureDestination?: string;
	/**
	 * Additional workspace directories beyond `cwd` (multi-root workspace).
	 * Absolute, normalized, deduplicated. Absent on legacy single-cwd sessions.
	 * See {@link SessionWorkspace} in `./session-workspace`.
	 */
	additionalDirectories?: string[];
	parentSession?: string;
	/**
	 * Set, to the `parentSession` id, when this session is that same conversation
	 * continued in a new file because it could not keep writing its own (another
	 * live process held it, or the file changed under it). Resuming the parent
	 * resumes the most recently active continuation instead. Forks never set it.
	 */
	continuationOf?: string;
	/** Prior absolute JSONL locations recorded by successful session moves. */
	previousSessionFiles?: string[];
	/** Local-only provider prompt-cache identity inherited by exact-route full forks; omitted from shares and HTML. */
	providerPromptCacheKey?: string;
	/** Local-only Task candidate, gated by the actual request model's cache policy; omitted from shares and HTML. */
	taskPromptCacheKey?: string;
	/**
	 * Source session file of a read-only seance fork. Its artifacts stay in the
	 * source: `history://`, `artifact://`, and `agent://` read them from there.
	 */
	seanceSource?: string;
}

export interface NewSessionOptions {
	parentSession?: string;
	/** Provider prompt-cache identity to seed on the new session header. */
	providerPromptCacheKey?: string;
	taskPromptCacheKey?: string;
	/**
	 * Skip flushing the current session and delete it instead of saving. The
	 * successor starts lazy: no empty header is written until it has content.
	 */
	drop?: boolean;
	/** Additional workspace directories to seed on the new session. */
	additionalDirectories?: string[];
	/** Directory for the new session file (and later `/new` sessions); defaults to the current session directory. */
	sessionDir?: string;
	/**
	 * Id for the new session, in place of a minted one: for a launcher that records the id
	 * before the session starts. The caller makes sure no stored session holds it.
	 */
	sessionId?: string;
}

export interface SessionEntryBase {
	type: string;
	id: string;
	parentId: string | null;
	timestamp: string;
	/**
	 * omp build that wrote this entry, set on every entry this session's process authors. Copies
	 * (forks, branches, collab replicas) keep the original writer. Absent on older entries.
	 */
	runtime?: RuntimeIdentity;
	/**
	 * Active leaf at append time, for an entry written off the active branch (late usage,
	 * a background bash result routed back to the branch it started on). The loader replays
	 * it instead of treating this entry as the leaf, so resume keeps the branch the live
	 * session was on. Absence keeps the ordinary last-entry semantics; null records a
	 * cleared leaf.
	 */
	activeLeafId?: string | null;
	/**
	 * Original entry id for a row copied by `SessionManager.appendEntryCopies`; a copy of a copy keeps
	 * the same origin. Usage stays intact for branch readers. Journal-wide totals count the first entry
	 * with each `copyOf ?? id`, including a fork's first copy when that fork excludes the original.
	 * Older readers ignore this optional field and count both the original and its copy.
	 */
	copyOf?: string;
}

export interface SessionMessageEntry extends SessionEntryBase {
	type: "message";
	message: AgentMessage;
}

/** Usage from a model call that does not belong in the conversation transcript. */
export interface ModelUsageEntry extends SessionEntryBase {
	type: "model_usage";
	purpose: string;
	/** Resolved model role used for the call, such as `tiny` or `smol`. */
	role?: string;
	api: string;
	provider: string;
	model: string;
	usage: Usage;
	stopReason: StopReason;
	errorMessage?: string;
	/**
	 * A cache-warm refresh that answered for the conversation as it stood: when it was sent (a hit restarts
	 * the cache lifetime then) and whether it read the cache. Absent on a failed, replaced or outdated refresh.
	 */
	cacheRefresh?: { sentAt: number; hit: boolean };
}

export interface ThinkingLevelChangeEntry extends SessionEntryBase {
	type: "thinking_level_change";
	thinkingLevel?: string | null;
	/**
	 * The user-configured selector at the time of this change: `"auto"` when auto
	 * mode was active, otherwise the concrete level. Absent on entries written
	 * before auto-mode persistence existed; readers fall back to `thinkingLevel`.
	 */
	configured?: string | null;
}

export interface ModelChangeEntry extends SessionEntryBase {
	type: "model_change";
	/** Model in "provider/modelId" format */
	model: string;
	/** Role: "default", "smol", "slow", etc. Undefined treated as "default" */
	role?: string;
	/** True when this transition selected a model other than the requested one: a retry-fallback model, or a model that replaced the requested one when the session started. */
	resolvedModelIsFallback?: boolean;
}

export interface ServiceTierChangeEntry extends SessionEntryBase {
	type: "service_tier_change";
	serviceTier: ServiceTierByFamily | null;
}

export interface CompactionEntry<T = unknown> extends SessionEntryBase {
	type: "compaction";
	summary: string;
	shortSummary?: string;
	firstKeptEntryId: string;
	tokensBefore: number;
	/** Estimated context tokens after the rewrite (display metadata). */
	tokensAfter?: number;
	/** Method that produced this entry; absent on legacy sessions and extension-provided compactions. */
	method?: CompactionMethod;
	/** Last branch entry represented by provider-native replay history; later entries replay normally. */
	providerReplayThroughEntryId?: string;
	/** Extension-specific data (e.g., ArtifactIndex, version markers for structured compaction) */
	details?: T;
	/** Hook-provided data to persist across compaction */
	preserveData?: Record<string, unknown>;
	/** True if generated by an extension, undefined/false if pi-generated (backward compatible) */
	fromExtension?: boolean;
	/**
	 * Dead-end warning from the post-pass progress guard: the pass completed
	 * but freed too little for maintenance to continue. Rendered on the
	 * compaction divider.
	 */
	warning?: string;
	/**
	 * What the entries before this compaction's cut give a resume, written with the entry
	 * (`resume-record.ts`). Absent on entries older builds wrote, and where the record would
	 * pass its size cap.
	 */
	resume?: ResumeRecord;
	/**
	 * Why the entry holds no {@link resume} although its build writes records: the record passed its size cap. A later
	 * compaction on the path of the same session builds none either, and records the same, while the mark holds
	 * (`resume-record.ts`, `buildResumeRecord`).
	 */
	resumeLeftOut?: ResumeLeftOut;
}

/** {@link CompactionEntry.resumeLeftOut}: a record left out for its size, and what it was built under. */
export interface ResumeLeftOut {
	reason: "size";
	/** The session whose record passed the cap: a fork or a copy of its entries builds its own. */
	sessionId: string;
	/** The digest of the carry rules extensions declared ({@link ResumeRecord.rules}). */
	rules: string;
	/** The digest of the registered reducers (`SessionReducerSnapshot.digest`). */
	reducers: string;
	/**
	 * A digest of the host's own carry list, the size cap, the record's format version and the store's mask rules: a
	 * build that changes one of them builds again.
	 */
	host: string;
	/**
	 * What passed the cap: the copies an `all` rule keeps in force, carried whatever else the record holds (`copies`);
	 * the copies the selection carries (`selection`); or those with the reducer states and the record's frame (`states`).
	 */
	cause: "copies" | "selection" | "states";
	/** The compaction whose record passed the cap, whose warning named the kinds that overflowed. */
	compactionId: string;
	/**
	 * The soonest time (Unix ms) after the build that the record can fit its cap as the copies it counted go out of
	 * force by their carry rules' `maxAgeMs` or `untilField`: the soonest such time at which the copies still carried
	 * then fit. A boundary carried after its own expiry sets no time and leaves with the copies that keep it. From then
	 * a compaction builds again. Absent where no copy going out of force brings the record within the cap.
	 */
	retryAt?: number;
	/**
	 * For `selection` and `states`: the bytes of the entries the build read, from its previous record's cut, or the
	 * first entry, to its own. An entry that can make the record smaller lifts such a mark only once
	 * {@link grownBytes} reaches this, so each build past the cap reads at least twice what the one before read.
	 */
	readBytes?: number;
	/** For `selection` and `states`: the bytes of the entries written since the build, as compactions copy the mark. */
	grownBytes?: number;
	/** For `selection` and `states`: whether an entry written since the build can make the record smaller. */
	shrinkSeen?: boolean;
}

/**
 * Format version of the {@link ResumeRecord} this build writes; a reader takes a record of its own version only.
 * Version 1 is retired: its records could have lost rollback state and multi-key expiry boundaries, so a reader
 * refuses them and reads complete history instead. Version 2 is retired: its `core.usage` state held the origins its
 * totals counted as JSON text, about 6.8 stored bytes each; version 3 holds them packed (`PackedOrigins` in
 * session-usage.ts), so a reader refuses a version 2 record and reads complete history instead.
 */
export const RESUME_RECORD_VERSION = 3;

/** Bytes of a record's id set filter ({@link ResumeIdSet}): 32 KiB, 262,144 bits. */
export const RESUME_ID_SET_BYTES = 32 * 1024;

/**
 * The state a resume derives from the entries before a compaction's cut (the first entry its
 * context keeps), so that a resume can read the session header and the entries from the cut on
 * alone. Its scope is every entry before the cut in file order, on every branch. "The path" is the
 * branch the compaction was appended to, from the root to the compaction. It holds no byte offset.
 */
export interface ResumeRecord {
	/** {@link RESUME_RECORD_VERSION} of the build that wrote it. */
	version: number;
	/** The id of the session it was written for, as the header names it: a reader refuses another session's. */
	sessionId: string;
	/** Digest of the carry rules extensions declared when it was built; a reader takes a record built under its own. */
	rules: string;
	/**
	 * Masking on/off (`"off"` or `"on:<SHA-256 of sorted regex keys>"`) at build time; never a held value. A reader
	 * refuses a record without it, at every masking setting.
	 */
	storeMaskRules: string;
	/**
	 * Each registered session reducer's state after the entries in the scope, bounded as the reducer declares, with the
	 * digest of the reducers it was built under (`session-reducers.ts`): a reader under another digest takes none.
	 */
	reducers: SessionReducerSnapshot;
	/** Build time in Unix milliseconds: a reader whose clock is behind it takes no state from it. */
	builtAt: number;
	/** Entries in the scope. */
	entryCount: number;
	/**
	 * The id of the first entry from the cut on in file order (the compaction's first kept entry, or the compaction
	 * itself where it keeps none): a resume folds the entries from it on onto the record's states.
	 */
	cutEntryId: string;
	/**
	 * The id of every entry in the scope, as a set a new entry id is checked against. Absent where it would take the
	 * record past its size cap: the older entries are then loaded before an id is minted.
	 */
	ids?: ResumeIdSet;
	/** The entries of the scope the extensions' carry rules keep (`carryOf` in cold-entry-policy.ts), in file order. */
	carried: ResumeCarriedEntry[];
}

/** An entry a {@link ResumeRecord} carries. */
export interface ResumeCarriedEntry {
	/** The entry as its session line holds it, with the patches applied to it before the compaction. */
	entry: SessionEntry;
	/** Whether the entry lies on the path. */
	onPath: boolean;
}

/**
 * A Bloom filter of the id of every entry in a record's scope: {@link RESUME_ID_SET_BYTES} of bits, of which each id
 * sets 2 (`resume-record.ts` gives the hash). Its size never changes, so
 * a record built on another adds the ids between the two cuts to the other's bits, and holds the same bits as one built
 * from every entry. An id it holds always reads as held; another reads as held at about `(1 - e^(-2n/262144))^2` for
 * `n` ids, near 1 past half a million, so minting draws a bounded number of times against it (`generateId`).
 */
export interface ResumeIdSet {
	/** The ids added: one for each entry in the scope. */
	count: number;
	/** The filter's bytes, compressed with zstd, in base64. */
	bits: string;
}

export interface BranchSummaryEntry<T = unknown> extends SessionEntryBase {
	type: "branch_summary";
	fromId: string;
	summary: string;
	/** Extension-specific data (not sent to LLM) */
	details?: T;
	/** True if generated by an extension, false if pi-generated */
	fromExtension?: boolean;
}

/**
 * Pure marker entry recorded by `/clear` (resetSessionContext). It carries no
 * payload — its presence on the branch is a durable boundary the collapsed
 * live transcript and the model-context rebuild start emission after, so a
 * rebuild (theme change, focus attach, /shake, resume) does not resurrect the
 * pre-reset conversation. The on-disk record and the plain `transcript:true`
 * export path keep the full pre-reset history.
 */
export interface ResetBoundaryEntry extends SessionEntryBase {
	type: "reset_boundary";
}

/**
 * Custom entry for extensions to store extension-specific data in the session.
 * Use customType to identify your extension's entries.
 *
 * Purpose: Persist extension state across session reloads. On reload, extensions can
 * scan entries for their customType and reconstruct internal state.
 *
 * Does NOT participate in LLM context (ignored by buildSessionContext).
 * For injecting content into context, see CustomMessageEntry.
 */
export interface CustomEntry<T = unknown> extends SessionEntryBase {
	type: "custom";
	customType: string;
	data?: T;
}

/** Label entry for user-defined bookmarks/markers on entries. */
export interface LabelEntry extends SessionEntryBase {
	type: "label";
	targetId: string;
	label: string | undefined;
}

/** Append-only audit entry recording a session title change. */
export interface TitleChangeEntry extends SessionEntryBase {
	type: typeof TITLE_CHANGE_ENTRY_TYPE;
	title: string;
	previousTitle?: string;
	source: SessionTitleSource;
	trigger?: string;
}

declare module "@oh-my-pi/pi-agent-core/compaction/entries" {
	interface CustomCompactionSessionEntries {
		titleChange: TitleChangeEntry;
		credentialPin: CredentialPinEntry;
		modelUsage: ModelUsageEntry;
	}
}

/** TTSR injection entry - tracks which time-traveling rules have been injected this session. */
export interface TtsrInjectionEntry extends SessionEntryBase {
	type: "ttsr_injection";
	/** Names of rules that were injected */
	injectedRules: string[];
}

/**
 * Records which OAuth account served this session's requests for a provider.
 *
 * Provider prompt caches (Anthropic in particular) are account-scoped, and the
 * auth store's session-sticky routing is process-local under a remote auth
 * broker, so resume must re-pin the same account to reuse the warm cache
 * prefix. Stores a sha-256 of the account + billing-scope tuple instead of
 * the raw email/uuid/org; note an unsalted digest of a guessable email is
 * still linkable, so exported sessions are pseudonymous, not anonymous.
 */
export interface CredentialPinEntry extends SessionEntryBase {
	type: "credential_pin";
	/** Provider id the pin applies to (e.g. "anthropic"). */
	provider: string;
	/** `credentialPinHash()` of the serving account's identity + scope tuple. */
	hash: string;
}

/**
 * The base prompt a session that parks holding a settings change withholds the change from, with each setting the
 * change holds at the value that base was built with ({@link SessionInitEntry.heldChangeBase}).
 */
export interface HeldChangeBase {
	/** The base prompt's blocks: what the session's requests sent while it held the change. */
	systemPrompt: string[];
	/** Each setting the change holds, by id, with the value the base was built with; `value` is absent when unset. */
	settings: { id: string; value?: unknown }[];
}

/**
 * A session's live build of its base prompt where the base keeps other bytes in place of it, with the digest of that
 * base: where the live texts of the base's instruction sections are ({@link SessionInitEntry.livePromptBuild}).
 */
export interface LivePromptBuild {
	/** Digest of the base prompt the build stands beside, as a `system-prompt-digest` record gives it. */
	promptDigest: string;
	/** The build's blocks. */
	build: string[];
}

/** Session init entry - captures initial context for subagent sessions (debugging/replay). */
export interface SessionInitEntry extends SessionEntryBase {
	type: "session_init";
	/** System prompt blocks exactly as sent to the model; files written before blocks were kept store one joined string. */
	systemPrompt: string[] | string;
	/** Initial task/user message */
	task: string;
	/** Tools available to the agent */
	tools: string[];
	/** Names in `tools` presented as `xd://` devices instead of top-level tools (absent from older files). */
	mountedTools?: string[];
	/** Agent definition name (for example `scout` or `reviewer`). */
	agent?: string;
	/** Semantic model role declared by the agent, retained even after concrete model resolution. */
	modelRole?: string;
	/** Initially resolved provider/model selector for historical display. */
	resolvedModel?: string;
	/** The model came from a per-call `model`; cold revival re-checks it against the current operator grants. */
	perCallModel?: boolean;
	/** Exact canonical provider/id[@upstream] identity, without a thinking suffix; required for per-call revival. */
	perCallModelIdentity?: string;
	/** Configured thinking selector, or null when unset; required for per-call revival. */
	perCallThinkingLevel?: ConfiguredThinkingLevel | null;
	/** Subagent's `subagent:<id>` retry fallback role as installed at spawn; cold revival reinstalls it. Absent when none was installed or on older files. */
	retryFallback?: RetryFallbackRole;
	/** Whether the agent definition is read-only, allowing an exact zero-LoC attribution. */
	readOnly?: boolean;
	/** Output schema if structured output was requested. */
	outputSchema?: unknown;
	/** Enforcement policy recorded with the output schema for faithful revival. */
	outputSchemaMode?: StructuredSubagentSchemaMode;
	/** Whether revival must retain only the explicitly persisted tool names. */
	restrictToolNames?: boolean;
	/** Spawn allowlist the subagent ran with ("" = none, "*" = any, else CSV); absent on pre-spawns files. */
	spawns?: string;
	/** The agent's `readSummarize` setting (`false` = read summarization disabled); absent uses the session default. */
	readSummarize?: boolean;
	/** Effective advisor for this subagent: `"on"` = advisor-role model, else an explicit model pattern; absent = unadvised. */
	advisor?: string;
	/** Effective thresholds for a child with an explicit compaction override. */
	compactionThreshold?: { thresholdPercent: number; thresholdTokens: number };
	/** True when the subagent ran inside an isolation worktree: never revivable, transcript-only after park. Absent on older files. */
	isolated?: boolean;
	/** Work-pool yield items of the last model call; revival restores them so the yield tool matches. Absent when none. */
	workPoolYieldItems?: WorkPoolYieldItem[];
	/** Plain-data inputs the subagent was spawned with; a revive builds the session from them. Absent on older files, a seance consult and a `/tan` clone. */
	spawnSpec?: SubagentSpawnSpec;
	/**
	 * The parent's top-level tool call the spawn was requested under (a `task` call, or the `eval`
	 * call whose cell spawned it). `omp --restore` reads it to tell which cut-off call started a
	 * subagent it relaunches. Absent on older files and on spawns no call made.
	 */
	spawnCallId?: string;
	/**
	 * Written as the session parks holding a settings change, whose `systemPrompt` is then the build that goes out
	 * with the change: the base the change was withheld from. A cold revive sends that base instead when each setting
	 * the change holds has the value the base was built with again (a sync set the change back while the session was
	 * parked), so its prompt lists the tools and agents its settings give. Absent otherwise.
	 */
	heldChangeBase?: HeldChangeBase;
	/**
	 * Written as the session parks or ends while its base prompt keeps other bytes in place of its live build (a kept
	 * restored transcript prompt, one a release kept as the base, or a `/tan` clone's copy of its parent's): that build
	 * and the base's digest. A cold revive gets it beside the prompt it sends, so while its base has that digest the
	 * instruction-section notices tell the live texts that build gives, not the stored prompt's. Absent otherwise; a
	 * build that predates the field ignores it.
	 */
	livePromptBuild?: LivePromptBuild;
}

/** Mode change entry - tracks agent mode transitions (e.g. plan mode). */
export interface ModeChangeEntry extends SessionEntryBase {
	type: "mode_change";
	/** Current mode name, or "none" when exiting a mode */
	mode: string;
	/** Optional mode-specific data (e.g. plan file path) */
	data?: Record<string, unknown>;
}

/**
 * Custom message entry for extensions to inject messages into LLM context.
 * Use customType to identify your extension's entries.
 *
 * Unlike CustomEntry, this DOES participate in LLM context.
 * The content participates in LLM context through convertToLlm().
 * Use details for extension-specific metadata (not sent to LLM).
 *
 * display controls TUI rendering:
 * - false: hidden entirely
 * - true: rendered with distinct styling (different from user messages)
 */
export interface CustomMessageEntry<T = unknown> extends SessionEntryBase {
	type: "custom_message";
	customType: string;
	content: string | (TextContent | ImageContent)[];
	details?: T;
	display: boolean;
	/** Who initiated this message for billing/attribution semantics. */
	attribution?: MessageAttribution;
	/** Caller correlation id of the input this message came from (an extension's `sendUserInput` `tag`). */
	tag?: string;
	/** True when this custom message actually initiated a model turn (distinguishes it from a `triggerTurn: false` note). */
	startedTurn?: boolean;
}

/** Session entry - has id/parentId for tree structure (returned by "read" methods in SessionManager) */
export type SessionEntry =
	| SessionMessageEntry
	| ModelUsageEntry
	| ThinkingLevelChangeEntry
	| ModelChangeEntry
	| ServiceTierChangeEntry
	| CompactionEntry
	| BranchSummaryEntry
	| CustomEntry
	| CustomMessageEntry
	| LabelEntry
	| TitleChangeEntry
	| TtsrInjectionEntry
	| SessionInitEntry
	| ModeChangeEntry
	| CredentialPinEntry
	| ResetBoundaryEntry;

/** Leaf selected when replaying one entry; an off-branch entry restores the active leaf captured at append time. */
export function sessionEntryLeafId(entry: SessionEntry): string | null {
	return entry.activeLeafId !== undefined ? entry.activeLeafId : entry.id;
}

/** Newest entry that selects itself on replay; skips late-usage markers. */
export function lastSelfSelectedLeafId(entries: readonly SessionEntry[]): string | null {
	for (let index = entries.length - 1; index >= 0; index--) {
		const entry = entries[index];
		if (sessionEntryLeafId(entry) === entry.id) return entry.id;
	}
	return null;
}

/**
 * Active leaf after replaying entries in file order; an empty or cleared session has no leaf.
 * A captured leaf that no longer exists (rollback, rewrite) falls back to the newest self-selecting entry.
 */
export function resolveSessionLeafId(entries: readonly SessionEntry[]): string | null {
	const last = entries.at(-1);
	if (!last) return null;
	const leafId = sessionEntryLeafId(last);
	if (leafId === null || leafId === last.id || entries.some(entry => entry.id === leafId)) return leafId;
	return lastSelfSelectedLeafId(entries);
}

/**
 * The fence a path walk over a session read from a compaction's cut on meets (`SessionManager` after a resume that
 * read only the entries from the newest compaction's first kept entry on): a walk that reaches an entry whose parent
 * the session holds no entry for has reached the entries before the cut, and `crossed` throws rather than let the walk
 * end there with a shorter path.
 */
export interface PathFence {
	readonly crossed: (entry: SessionEntry) => never;
}

/**
 * Entries from the root to `leaf`, following `parentId`. Corrupt or pre-fix files can contain
 * parent cycles; the walk stops at the first repeat, so it is bounded. With `fence`, a walk that
 * reaches an entry whose parent `byId` lacks throws through the fence ({@link PathFence}).
 */
export function branchPath(
	leaf: SessionEntry,
	byId: ReadonlyMap<string, SessionEntry>,
	fence?: PathFence,
): SessionEntry[] {
	const path: SessionEntry[] = [];
	const seen = new Set<string>();
	let current: SessionEntry | undefined = leaf;
	while (current && !seen.has(current.id)) {
		seen.add(current.id);
		path.push(current);
		const parent: SessionEntry | undefined = current.parentId ? byId.get(current.parentId) : undefined;
		if (fence && current.parentId && !parent) fence.crossed(current);
		current = parent;
	}
	return path.reverse();
}

/**
 * The branch a file's replay selects: the entries from the root to its active leaf (see {@link resolveSessionLeafId}).
 * A caller that already resolved the leaf of these same entries passes it as `leafId`.
 */
export function activeBranch(
	entries: readonly SessionEntry[],
	leafId: string | null = resolveSessionLeafId(entries),
): SessionEntry[] {
	if (leafId === null) return [];
	const byId = new Map(entries.map(entry => [entry.id, entry]));
	const leaf = byId.get(leafId);
	return leaf ? branchPath(leaf, byId) : [];
}

/**
 * The phases a successful `todo` tool result records, or undefined: the
 * snapshot the to-do list restores from. A `view` changes nothing and
 * records none.
 */
function todoResultPhases(entry: SessionEntry): unknown[] | undefined {
	if (entry.type !== "message") return undefined;
	const message = entry.message;
	if (message.role !== "toolResult" || message.toolName !== "todo" || message.isError) return undefined;
	const details: unknown = message.details;
	if (typeof details !== "object" || details === null) return undefined;
	if ("op" in details && details.op === "view") return undefined;
	return "phases" in details && Array.isArray(details.phases) ? details.phases : undefined;
}

/** `custom` type of the entry a user's edit of the to-do list appends: its `data.phases` is the whole list. */
export const USER_TODO_EDIT_CUSTOM_TYPE = "user_todo_edit";

/**
 * `custom` type of the entry that records whether the to-do HUD is dismissed
 * or revealed for one canonical snapshot ({@link todoSnapshotPhases}), named
 * by its entry id and the JSON text of its list.
 */
export const TODO_HUD_STATE_CUSTOM_TYPE = "todo_hud_state";

/**
 * `custom` type of the entry a completed goal appends after its `mode_change`
 * to `none`: its `data` holds the goal's objective, its token budget and the
 * tokens and time it used (`objective`, `tokenBudget`, `tokensUsed`, `timeUsedSeconds`).
 */
export const GOAL_COMPLETED_CUSTOM_TYPE = "goal-completed";

/**
 * The phases a canonical to-do snapshot records, or undefined: a user's edit
 * of the list ({@link USER_TODO_EDIT_CUSTOM_TYPE}) or a successful `todo`
 * result ({@link todoResultPhases}). The to-do list restores from the newest
 * one on the branch.
 */
export function todoSnapshotPhases(entry: SessionEntry): unknown[] | undefined {
	if (entry.type === "custom" && entry.customType === USER_TODO_EDIT_CUSTOM_TYPE) {
		const data: unknown = entry.data;
		const phases = typeof data === "object" && data !== null && "phases" in data ? data.phases : undefined;
		return Array.isArray(phases) ? phases : undefined;
	}
	return todoResultPhases(entry);
}

/**
 * The entries of `branch` after its latest `/clear` boundary ({@link ResetBoundaryEntry}), or `branch`
 * itself when it has none: the history after `/clear`. The prompt starts here unless a later compaction
 * kept context from before this boundary. The prune and shake passes handle that case on the whole branch.
 * A compaction or other entry before it shapes nothing in this tail.
 */
export function entriesAfterLatestReset(branch: SessionEntry[]): SessionEntry[];
export function entriesAfterLatestReset(branch: readonly SessionEntry[]): readonly SessionEntry[];
export function entriesAfterLatestReset(branch: readonly SessionEntry[]): readonly SessionEntry[] {
	const start = branch.findLastIndex(entry => entry.type === "reset_boundary") + 1;
	return start === 0 ? branch : branch.slice(start);
}

/** Raw logical file entry after loaders strip any fixed-width title slot. */
export type FileEntry = SessionHeader | SessionEntry;

/** Physical JSONL entry before slot-aware loaders fold the title slot. */
export type RawFileEntry = SessionTitleSlotEntry | FileEntry;

/** Tree node for getTree() - defensive copy of session structure */
export interface SessionTreeNode {
	entry: SessionEntry;
	children: SessionTreeNode[];
	/** Resolved label for this entry, if any */
	label?: string;
}

export interface UsageStatistics {
	input: number;
	output: number;
	cacheRead: number;
	cacheWrite: number;
	totalTokens: number;
	orchestrationInput: number;
	orchestrationOutput: number;
	orchestrationCacheRead: number;
	premiumRequests: number;
	cost: number;
	/** Portion of {@link cost} carried by completed `task` results (direct children's spend). */
	subagentCost: number;
}
