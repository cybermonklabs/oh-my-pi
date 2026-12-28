import type { AgentMessage } from "@oh-my-pi/pi-agent-core";
import type {
	BranchSummaryEntry as CoreBranchSummaryEntry,
	CompactionEntry as CoreCompactionEntry,
} from "@oh-my-pi/pi-agent-core/compaction/entries";
import type {
	ImageContent,
	MessageAttribution,
	ServiceTierByFamily,
	StopReason,
	TextContent,
	Usage,
} from "@oh-my-pi/pi-ai";
import type { AiuTotals } from "./aiu-billing";
import type { StructuredSubagentSchemaMode } from "../task/task-details";
import type { ConfiguredThinkingLevel } from "../utils/render-utils";
import type { CompactionMethod } from "./compaction-methods";
import type { WorkPoolYieldItem } from "../task/workpool-yield";
import type { SubagentSpawnSpec } from "../task/spawn-spec";
import type { RetryFallbackRole } from "./retry-fallback-chains";
import type { RuntimeIdentity } from "./runtime-identity";
import type { SystemPromptSource } from "./context-usage";
import type { SessionReducerSnapshot } from "./session-reducers";
import type { CommittedPromptRequestSwitches } from "./session-tools";

export const CURRENT_SESSION_VERSION = 3;

export const SESSION_TITLE_SLOT_BYTES = 256;

export const SESSION_TITLE_SLOT_ENTRY_TYPE = "title";

export const TITLE_CHANGE_ENTRY_TYPE = "title_change";

/** Marks the end of a `/tan` session's inherited history; data is the fork's session ID. */
export const TAN_FORK_BOUNDARY_CUSTOM_TYPE = "tan-fork-boundary";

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

/** A model picked for this session only (the model selector, `/model`), not through a configured role. */
export const TEMPORARY_MODEL_CHANGE_ROLE = "temporary";

/**
 * The configured model role a `model_change` entry's `role` assigned; undefined for the markers of
 * switches no role made (retry fallback, prewalk handoff, temporary pick). The Agent Hub labels rows with it.
 */
export function modelRoleOf(role: string | undefined): string | undefined {
	return role === EPHEMERAL_MODEL_CHANGE_ROLE ||
		role === PREWALK_MODEL_CHANGE_ROLE ||
		role === TEMPORARY_MODEL_CHANGE_ROLE
		? undefined
		: role;
}

/** Client other than the terminal that started a session: `chrome` is the omp extension's side panel. */
export type SessionOrigin = "chrome";

/** `value` as a {@link SessionOrigin}; anything else (absent, unknown client) is the terminal's. */
export function parseSessionOrigin(value: unknown): SessionOrigin | undefined {
	return value === "chrome" ? value : undefined;
}
/** `custom` type of the entry with the candidates a list gave the session's requested model (`ModelCandidates`). */
export const MODEL_CANDIDATES_ENTRY_TYPE = "model-candidates";

/**
 * `custom` type of the entry recording the first answer a selector's fallback gave (`retry_fallback_succeeded`), with
 * `{ entryId }`, the model change that recorded the fallback: a resumed session reads it back, so it neither announces
 * that fallback again nor takes a reply another route gave after the change for its answer.
 */
export const SELECTOR_FALLBACK_SERVED_ENTRY_TYPE = "selector-fallback-served";

export interface SessionHeader {
	type: "session";
	version?: number; // v1 sessions don't have this
	id: string;
	/**
	 * This journal's own id: a move keeps it, and no copy (a fork, a branch, the sibling a conflict recovery goes on in)
	 * carries it over. Names the journal a confirmed row was written to; omitted from shares and HTML. Absent until
	 * `SessionManager.getJournalBinding` mints one and a write stores it.
	 */
	journalId?: string;
	title?: string; // Auto-generated title from first message
	titleSource?: SessionTitleSource;
	timestamp: string;
	cwd: string;
	/** A credential match or uncertain upload persists across resume. */
	requestCaptureStop?: "credential-match" | "capture-write-uncertain";
	requestCaptureDestination?: string;
	/**
	 * Set when another client started the session ({@link SessionOrigin}); only that client lists it, so the
	 * terminal's resume picker, `--continue`, recent sessions and ACP listings skip it. An explicit
	 * `--resume <id|path>` still opens it.
	 */
	origin?: SessionOrigin;
	/**
	 * Additional workspace directories beyond `cwd` (multi-root workspace).
	 * Absolute, normalized, deduplicated. Absent on legacy single-cwd sessions.
	 * See {@link SessionWorkspace} in `./session-workspace`.
	 */
	additionalDirectories?: string[];
	parentSession?: string;
	/** What created this session from `parentSession`. Absent on sessions written before it was recorded. */
	forkTrigger?: SessionForkTrigger;
	/** A rewind, edit or retry: the last entry it kept from `parentSession` (null: none, it went back to the start). */
	forkedAt?: string | null;
	/**
	 * A rewind, edit or retry: the session whose own turns it went back into, the one it branches off in the
	 * conversation. `parentSession` is the session it was made from, which itself may have gone back past there.
	 */
	branchOf?: string;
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
	/** Read-only legacy marker, retained only to refuse revival of the retired historical-session consult. */
	readonly seanceSource?: string;
	/**
	 * Last entry a fork copied from its parent with the inherited spend reset (`forkFrom` with
	 * `resetInheritedCost`). Model calls at or before it, in file order, are the parent's: billing
	 * readers that see both transcripts leave them to the parent. Kept by sessions derived from the fork.
	 */
	inheritedThroughEntryId?: string;
	/** Spend this session already held when it was forked: its counters start from zero above it. */
	forkBaseline?: SessionSpend;
}

/** A session's spend as the status line bills it: its own calls, its subagent tree's, and their AI credits. */
export interface SessionSpend {
	own: number;
	subagents: number;
	aiu?: AiuTotals;
}

/**
 * What created a session from its {@link SessionHeader.parentSession}.
 *
 * Automatic, made by going back in a conversation:
 * - `rewind`: Esc Esc, `/branch`, the rewind selector, or the `branch` API (extensions, RPC, ACP)
 * - `edit`, `retry`: a turn's Edit or Retry action
 *
 * Deliberate:
 * - `fork`: `/fork`, a turn's Fork, `--fork` (also Tern's fork pane), or the `fork` API (RPC, ACP)
 * - `btw`: a `/btw` answer taken into the conversation
 * - `tan`: a `/tan` background agent's copy of the conversation
 * - `transfer`: an arriving session transfer that diverged from the local copy
 * - `collab`: a collab guest's replica of the host's session
 * - `task`: a Task subagent's session
 * - `linked`: a fresh session naming a parent without copying it (an extension, RPC, or ACP `newSession`)
 */
export type SessionForkTrigger = (typeof SESSION_FORK_TRIGGERS)[number];

const SESSION_FORK_TRIGGERS = [
	"rewind",
	"edit",
	"retry",
	"fork",
	"btw",
	"tan",
	"transfer",
	"collab",
	"task",
	"linked",
] as const;

/** Forks made by going back in a conversation (rewind, edit, retry), as opposed to deliberate ones. */
export function isAutomaticForkTrigger(trigger: SessionForkTrigger | undefined): boolean {
	return trigger === "rewind" || trigger === "edit" || trigger === "retry";
}

/** A header's `forkTrigger`; undefined when it is absent or names no known trigger. */
export function parseSessionForkTrigger(value: unknown): SessionForkTrigger | undefined {
	return SESSION_FORK_TRIGGERS.find(trigger => trigger === value);
}

export interface NewSessionOptions {
	parentSession?: string;
	/** What created the session from `parentSession`; defaults to `linked`. Ignored without `parentSession`. */
	forkTrigger?: SessionForkTrigger;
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
	 * Id of the new session in place of a minted one. A lowercase UUID no other session carries: callers taking it
	 * from outside check it with `SessionManager.assertSessionIdAvailable` first.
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

/**
 * The fields of a message a cold entry's marks read. Through every session entry type these, and the entry fields
 * the marks read, are readonly: an assignment, an added optional field or a `delete` of one fails the type check
 * outside the announcing paths, which write through {@link WritableEntry}. Not caught: a write through another,
 * mutable type the value is passed as (an `AgentMessage` parameter), an `as` or `any` cast, and a `defineProperty`
 * with a computed key.
 */
type MarkInputMessageField = "role" | "customType" | "attribution" | "content" | "details" | "toolName" | "isError";
type MarkInputsReadonly<M> = M extends unknown
	? Omit<M, MarkInputMessageField> & Readonly<Pick<M, Extract<keyof M, MarkInputMessageField>>>
	: never;

export interface SessionMessageEntry extends SessionEntryBase {
	readonly type: "message";
	readonly message: MarkInputsReadonly<AgentMessage>;
}

/**
 * One judgment answer as journaled: a noul's probability of yes; `[label, confidence]` for a choice;
 * `[score, confidence]` for a score; `[top, bottom, left, right, confidence]` for a box. Full
 * distributions stay in the judgment answer cache.
 */
export type JudgmentRecordAnswer =
	| number
	| [choice: string, confidence: number]
	| [score: number, confidence: number]
	| [top: number, bottom: number, left: number, right: number, confidence: number];

/**
 * A native judgment as journaled on its {@link ModelUsageEntry}. No prompt text is written: the
 * judgment answer cache (`judgment-cache.db`) keeps the state once under `states.id` and each
 * question's rendered instructions under `oracle(state, name)`, so `state` plus a question id
 * recovers the whole query.
 */
export interface JudgmentRecord {
	/** `sha256` of the canonical state (and image digests): the cache's `states.id`. */
	state: string;
	/** Answers the request produced, by question id; empty when it failed. */
	answers: Record<string, JudgmentRecordAnswer>;
	/** Questions of the same judgment the cache answered: not billed and not in `answers`. */
	cached?: number;
}

/**
 * An off-transcript text completion as journaled on its {@link ModelUsageEntry}. The entry's
 * `purpose` names the static prompt, which is never written; text too long to journal is left out.
 */
export interface CompletionRecord {
	/** User-turn text the model was sent; absent when the request read the conversation at the entry's `parentId`. */
	prompt?: string;
	/** Reply text as the model produced it, before parsing. */
	reply?: string;
	/**
	 * Composer predictions: whether the reply was offered as the composer's suggestion. Absent on other side
	 * channels and on records written before it existed.
	 */
	offered?: boolean;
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
	/** Wall time of the request in milliseconds. */
	duration?: number;
	/** Milliseconds until the first streamed token. */
	ttft?: number;
	/** What a native judge was asked and answered. */
	judgment?: JudgmentRecord;
	/** What a text side channel (title generation) was sent and replied. */
	completion?: CompletionRecord;
}

/** A {@link ModelUsageEntry} as its writer supplies it; the session adds identity, position, and time. */
export type ModelUsageRecord = Omit<ModelUsageEntry, keyof SessionEntryBase>;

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

/** Why startup or retry recovery selected a replacement model. */
export interface ModelFallbackCause {
	/** The replaced model selector, including any configured routing or thinking suffix. */
	from: string;
	/**
	 * - `request-error`: a request to `from` failed.
	 * - `agent-loop`: the agent loop stopped the turn itself (e.g. an unmet soft tool requirement); no request failed.
	 * - `usage-preflight`: usage health moved the request before it was sent.
	 * - `missing-credential`: `from`'s provider had no usable credential.
	 * - `effort-cap`: `from` has no effort at or under the session's effort cap.
	 * - `model-unavailable`: startup could not use the requested model.
	 */
	trigger:
		| "request-error"
		| "agent-loop"
		| "usage-preflight"
		| "missing-credential"
		| "effort-cap"
		| "model-unavailable";
	/** The failed turn's error, or the usage, credential or effort-cap condition. */
	reason?: string;
}

/**
 * The selector a model change serves in place of: it named no model the session may start on (another provider's
 * copy without credentials, or a role whose models cannot serve), so the model is an entry of its fallback chain.
 */
export interface ModelFallbackOf {
	/** The selector the session was asked for, as written. */
	selector: string;
	/** The `retry.fallbackChains` key, or role, whose entry serves it. */
	chainKey: string;
	/** What the session showed when it served the entry (`chainServedNotice`). */
	notice: string;
}

export interface ModelChangeEntry extends SessionEntryBase {
	type: "model_change";
	/** Model in "provider/modelId" format */
	model: string;
	/** Role: "default", "smol", "slow", etc. Undefined treated as "default" */
	role?: string;
	/**
	 * True when this transition selected a model other than the requested one: a run's route moving onto a fallback
	 * (an older build's transcript may also flag a model that replaced the requested one at startup). The return to
	 * the requested model is recorded unflagged under the same fallback role, with {@link fallbackReturn}.
	 */
	resolvedModelIsFallback?: boolean;
	/** Why the retry fallback that wrote this entry switched models. */
	fallback?: ModelFallbackCause;
	/**
	 * Set on the entry a run's route writes when it goes back to the requested model after a recorded move to a
	 * fallback: unflagged, under the fallback role, naming the requested model. A context promotion writes the same
	 * role unflagged without it, so restores tell the two apart by this field alone ({@link isRouterModelChange}).
	 */
	fallbackReturn?: true;
	/**
	 * The selector `model` serves in place of, while this is the session's last model change. The session's turns on
	 * `model` are that selector's fallback, and the session asks for the selector again once it names a model.
	 */
	fallbackOf?: ModelFallbackOf;
}

/**
 * Whether the router wrote `entry` for its route: under the fallback role ({@link EPHEMERAL_MODEL_CHANGE_ROLE}), a
 * move to a fallback (flagged `resolvedModelIsFallback`) or the return to the requested model
 * ({@link ModelChangeEntry.fallbackReturn}). Restores pass over these, so the requested model's own entry, under its
 * own role, decides what a resumed or revived session uses. A flagged entry of another role (an older build's
 * startup replacement under the role it was started for) is no router record: restores read it as before. Neither
 * is an entry that names the selector its model serves for ({@link ModelChangeEntry.fallbackOf}): the router never
 * writes one, and it is the session's own selection, flagged because it serves as that selector's fallback.
 */
export function isRouterModelChange(entry: ModelChangeEntry): boolean {
	return (
		entry.role === EPHEMERAL_MODEL_CHANGE_ROLE &&
		entry.fallbackOf === undefined &&
		(entry.resolvedModelIsFallback === true || entry.fallbackReturn === true)
	);
}

/** Agent sampling knobs that users can override for one session. */
export type SamplingParameter = "temperature" | "topP" | "topK";

/** A snapshot of session sampling overrides; omitted parameters inherit settings. */
export type SamplingOverrides = Readonly<Partial<Record<SamplingParameter, number>>>;

/** Session-wide sampling state, recorded without moving the conversation leaf. */
export interface SamplingChangeEntry extends SessionEntryBase {
	type: "sampling_change";
	sampling: SamplingOverrides;
}

export interface ServiceTierChangeEntry extends SessionEntryBase {
	type: "service_tier_change";
	serviceTier: ServiceTierByFamily | null;
}

export interface CompactionEntry<T = unknown> extends CoreCompactionEntry<T>, SessionEntryBase {
	type: "compaction";
	/** Estimated context tokens after the rewrite (display metadata). */
	tokensAfter?: number;
	/** Method that produced this entry; absent on legacy sessions and extension-provided compactions. */
	method?: CompactionMethod;
	/**
	 * What the entries before this compaction's cut give a resume, written with the entry
	 * (`resume-record.ts`). Absent on entries older builds wrote, and where the record would
	 * pass its size cap.
	 */
	resume?: ResumeRecord;
}

/**
 * Format version of the {@link ResumeRecord} this build writes; a reader takes a record of its own version only.
 * Version 1 is retired: its records could have lost rollback state and multi-key expiry boundaries, so a reader
 * refuses them and reads complete history instead. Version 2 is retired: its `core.usage` state held the origins its
 * totals counted as JSON text, about 6.8 stored bytes each; version 3 holds them packed (`PackedOrigins` in
 * session-usage.ts), so a reader refuses a version 2 record and reads complete history instead.
 */
export const RESUME_RECORD_VERSION = 3;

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
 * A scalable Bloom filter of entry ids: a list of filters, the first for 1024 ids and each later one for twice as
 * many as the one before, each `bitsPerId` bits per id it can hold. An id it holds always reads as held; another
 * reads as held in a full filter at about 0.8%, so a new id that reads as held is minted again. An id sets
 * `hashes` bit positions in each filter it is added to (`resume-record.ts` gives the hash).
 */
export interface ResumeIdSet {
	hashes: number;
	bitsPerId: number;
	filters: ResumeIdFilter[];
}

/** One filter of a {@link ResumeIdSet}: the ids it can hold, the ids added to it, and its bits in base64. */
export interface ResumeIdFilter {
	capacity: number;
	count: number;
	bits: string;
}

export interface BranchSummaryEntry<T = unknown> extends CoreBranchSummaryEntry<T>, SessionEntryBase {
	type: "branch_summary";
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
	readonly type: "custom";
	readonly customType: string;
	readonly data?: T;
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
		samplingChange: SamplingChangeEntry;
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
 * The base prompt a parked session withheld a settings change from, with each held setting's base value.
 * A cold revive can replay it when every held setting has reverted.
 */
export interface HeldChangeBase {
	systemPrompt: string[];
	/** Exact request decisions and sources of the base; absent on older records. */
	systemPromptRequestSwitches?: CommittedPromptRequestSwitches;
	systemPromptSources?: readonly SystemPromptSource[];
	/** `value` is absent when the setting was unset. Credentials are never recorded. */
	settings: { id: string; value?: unknown }[];
}

/**
 * A session's live build of its base prompt where the base keeps other bytes in place of it, with the digest of that
 * base: where the live texts of the base's instruction sections are ({@link PersistedSessionInit.livePromptBuild}).
 */
export interface LivePromptBuild {
	/** Digest of the base prompt the build stands beside, as a `system-prompt-digest` record gives it. */
	promptDigest: string;
	/** The build's blocks. */
	build: string[];
}

/**
 * What a subagent session was spawned with: the `session_init` payload `SessionManager.appendSessionInit`
 * records and a cold revive rebuilds the subagent from.
 */
export interface PersistedSessionInit {
	/** System prompt blocks exactly as sent to the model. */
	systemPrompt: string[];
	/** Exact request decisions and source locations for these blocks, absent on older records. */
	systemPromptRequestSwitches?: CommittedPromptRequestSwitches;
	systemPromptSources?: readonly SystemPromptSource[];
	/** Initial task/user message */
	task: string;
	/** Tools available to the agent */
	tools: string[];
	/** Names in `tools` presented as tool commands instead of top-level tools (absent from older files). */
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
	/**
	 * True when an `effort` hint held the spawn to `task.maxEffort` / `task.maxEffortByModel`; cold revival holds
	 * the session to the live ceiling again. Absent on per-call workers (their revival applies it) and on older files.
	 */
	taskEffortCeiling?: boolean;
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
	/** The agent's `memory` setting (`false` = memory backend and autolearn off); absent uses the session default. */
	memory?: boolean;
	/**
	 * Names of the skills the subagent was given, recorded when its agent declares a `skills` allowlist; cold revival
	 * restores exactly these instead of rediscovering every skill. Absent when the agent declares none.
	 */
	skills?: string[];
	/** Names in {@link skills} the subagent kept out of its `<skills>` listing; revival keeps them unlisted. */
	hiddenSkills?: string[];
	/** Effective advisor for this subagent: `"on"` = advisor-role model, else an explicit model pattern; absent = unadvised. */
	advisor?: string;
	/** Effective thresholds for a child with an explicit compaction override. */
	compactionThreshold?: { thresholdPercent: number; thresholdTokens: number };
	/** True when the subagent ran inside an isolation worktree: never revivable, transcript-only after park. Absent on older files. */
	isolated?: boolean;
	/** Work-pool yield items of the last model call; revival restores them so the yield tool matches. Absent when none. */
	workPoolYieldItems?: WorkPoolYieldItem[];
	/** Plain-data inputs the subagent was spawned with; a revive builds the session from them. Absent on older files and `/tan` clones. */
	spawnSpec?: SubagentSpawnSpec;
	/**
	 * The parent's top-level tool call the spawn was requested under (a `task` call, or the `eval`
	 * call whose cell spawned it). `omp --restore` reads it to tell which cut-off call started a
	 * subagent it relaunches. Absent on older files and on spawns no call made.
	 */
	spawnCallId?: string;
	/**
	 * Id of the parent's `task` call that spawned this subagent. `omp --restore` reads it to tell
	 * which of the parent's cut-off calls continue as restored background jobs. Absent on older files.
	 */
	parentToolCallId?: string;
	/**
	 * Written while parking with a held settings change: the base before that change, replayed only
	 * when every held setting has reverted. A newer model-call record carries no held base.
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

/** Session init entry - captures initial context for subagent sessions (debugging/replay). */
export interface SessionInitEntry extends SessionEntryBase, Omit<PersistedSessionInit, "systemPrompt"> {
	type: "session_init";
	/** System prompt blocks exactly as sent to the model; files written before blocks were kept store one joined string. */
	systemPrompt: string[] | string;
}

/** Mode change entry - tracks agent mode transitions (e.g. plan mode). */
export interface ModeChangeEntry extends SessionEntryBase {
	readonly type: "mode_change";
	/** Current mode name, or "none" when exiting a mode */
	readonly mode: string;
	/** Optional mode-specific data (e.g. plan file path) */
	readonly data?: Record<string, unknown>;
}

/**
 * Custom message entry for extensions to inject messages into LLM context.
 * Use customType to identify your extension's entries.
 *
 * Unlike CustomEntry, this DOES participate in LLM context unless `excludeFromContext` is set.
 * The content participates in LLM context through convertToLlm().
 * Use details for extension-specific metadata (not sent to LLM).
 *
 * display controls TUI rendering:
 * - false: hidden entirely
 * - true: rendered with distinct styling (different from user messages)
 */
export interface CustomMessageEntry<T = unknown> extends SessionEntryBase {
	readonly type: "custom_message";
	readonly customType: string;
	readonly content: string | (TextContent | ImageContent)[];
	readonly details?: T;
	readonly display: boolean;
	/** Who initiated this message for billing/attribution semantics. */
	readonly attribution?: MessageAttribution;
	/** Rendered and saved, never sent to the model (like `!!` bash rows). */
	readonly excludeFromContext?: boolean;
	/** Caller correlation id of the input this message came from (an extension's `sendUserInput` `tag`). */
	tag?: string;
	/** True only when this custom message was an actual input to a model turn, not a stored note. */
	startedTurn?: boolean;
}

/** Session entry - has id/parentId for tree structure (returned by "read" methods in SessionManager) */
export type SessionEntry =
	| SessionMessageEntry
	| ModelUsageEntry
	| ThinkingLevelChangeEntry
	| ModelChangeEntry
	| ServiceTierChangeEntry
	| SamplingChangeEntry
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

type Writable<T> = { -readonly [K in keyof T]: T[K] };

/**
 * `E` with its mark-input fields writable (see {@link MarkInputMessageField}). Only the paths that announce the
 * change to the entry indexes name it (`updateEntryBody`'s callback and the session manager's own publication and
 * sanitize writes), and the entry copies a mirror owns, which carry no cold mark (`SessionEntriesDelta`).
 */
export type WritableEntry<E extends SessionEntry = SessionEntry> = E extends SessionMessageEntry
	? Writable<Omit<E, "message">> & { message: AgentMessage }
	: Writable<E>;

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
 * History after the latest /clear. A later compaction can retain an earlier tail;
 * prune and shake resolve that case against the whole branch.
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
	/** Server-reported AI credits (nano-AIU) of this session's own calls: assistant messages and `model_usage`. */
	aiuNano: number;
	/** Own calls whose model declares a billing frame that never arrived; positive makes `aiuNano` a lower bound. */
	aiuUnknownCalls: number;
}
