import * as fs from "node:fs";
import * as path from "node:path";
import type { AgentMessage } from "@oh-my-pi/pi-agent-core";
import { invalidateMessageCache } from "@oh-my-pi/pi-agent-core/compaction";
import type {
	ImageContent,
	Message,
	MessageAttribution,
	Model,
	ServiceTierByFamily,
	TextContent,
	Usage,
} from "@oh-my-pi/pi-ai";
import {
	directoryIsEnterable,
	directoryIsMissing,
	getBlobsDir,
	getProjectDir,
	getSessionsDir,
	isEexist,
	isEnoent,
	isEnotdir,
	isEnotempty,
	isFsError,
	isRecord,
	jsonDeepEquals,
	logger,
	pathIsWithin,
	stringifyDeepJson,
	stringifyJson,
	structuredCloneDeep,
	toError,
} from "@oh-my-pi/pi-utils";
import {
	applyEntryPatches as applyStoredEntryPatches,
	ENTRY_PATCH_CUSTOM_TYPE,
	entryAcceptsPatch,
	type EntryPatch as StoredEntryPatch,
	isEntryPatchData,
	isEntryPatchRecord,
	setPatchedFields as setStoredPatchedFields,
} from "@oh-my-pi/pi-utils/entry-patches";
import { isTaskToolDetails, type StructuredSubagentSchemaMode } from "@oh-my-pi/pi-tui/tools/task";
import type { ConfiguredThinkingLevel } from "@oh-my-pi/pi-tui/thinking";
import type { TodoPhase } from "@oh-my-pi/pi-tui/tools/todo";
import * as snapcompact from "@oh-my-pi/snapcompact";
import { TRANSCRIPT_READ_CAP } from "../collab/protocol";
import { moveFileAcrossDevices } from "../utils/atomic-file";
import { hasAnnotationDraftsSync } from "../extensibility/custom-commands/bundled/annotate/draft-store";
import { isSettingsInitialized, Settings } from "../config/settings";
import { HINDSIGHT_APPEND_PENDING_ENTRY_TYPE } from "../hindsight/append-entry";
import { carryRetainPosition, HINDSIGHT_RETAIN_PENDING_ENTRY_TYPE } from "../hindsight/retain-entry";
import { messageVersions } from "../hindsight/transcript";
import {
	hasStoredMemoryTranscriptRanges,
	keptResumeMaskPolicy,
	MaskedScopeKeyUnavailableError,
	sealMemoryTranscriptRanges,
} from "../hindsight/memory-transcript";
import { hasStoredPromptRanges, sealStoredPromptRanges } from "./session-tools";
import { type TodoHudReading, todoReducer } from "../tools/todo";
import {
	coalesceStoredSessionLines,
	lineBytesDigest,
	storedSessionLine,
	rememberStoredSessionLine,
	type StoredSessionLine,
	storedLineDigest,
	withLineDigest,
} from "./session-entry-ranges";
import {
	recordMaskedHistory,
	type SessionStoreMask,
	type StoreMaskingBinding,
	sessionStoreMaskFor,
	settingsStoreMask,
} from "../secrets/session-store-mask";
import { artifactIdFromName } from "./artifact-filenames";
import { ArtifactManager, type ArtifactManagerApi } from "./artifacts";
import { RESERVED_AGENT_IDS } from "./artifacts-dir-entries";
import { type BlobPutOptions, type BlobPutResult, BlobStore, lazyImageDataSync } from "./blob-store";
import { describeThrown } from "./failures-after-commit";
import {
	coldEntryForPersistence,
	convertColdEntries,
	convertToColdEntry,
	copyColdEntry,
	hydrateColdEntry,
	hydrateKeptEntries,
	isColdEntry,
	wholeTargetsOf,
} from "./cold-entries";
import {
	carryRulesDigest,
	type ColdBoundary,
	coldBoundary,
	coldCutPathIndex,
	coldKindOf,
	type ReadCompactions,
	readCompactions,
	streamedKeptStart,
} from "./cold-entry-policy";
import { ColdEntryStore } from "./cold-entry-store";
import type { CompactionMethod } from "./compaction-methods";
import {
	type Journal,
	noteArchiveWrite,
	noteInPlaceWrite,
	reconcileCompactionDerivedFields,
} from "./compaction-summary-entry";
import {
	COMPACTION_INVALIDATED_CUSTOM_TYPE,
	coveredEntryIds,
	getLastCompactionRecordIndices,
	compactionRecordTargets,
	invalidSummaryIds,
	recordProvenance,
	summaryJournalLineage,
	summaryRecordTargets,
} from "./compaction-provenance";
import { ForkBaseStore } from "./fork-base-store";
import { canReleaseMergedEntry, effectiveValues, fingerprint, mergeValues, mergeWithoutBase } from "./fork-merge";
import {
	JournalHolder,
	type KnownJournalLines,
	leaveTicket,
	type OpenedForkDebt,
	openForkDebt,
} from "./journal-holder";
import {
	applyRecordsInJournalOrder,
	applyWithheldResolutions,
	type ForkConflictData,
	FORK_CONFLICT_CUSTOM_TYPE,
	FORK_CONFLICT_RESOLVED_CUSTOM_TYPE,
	isForkConflictData,
	isForkConflictResolvedData,
	isWithheldDecision,
	projectWithheld,
	replayWithheld,
	type WithheldState,
	withheldState,
} from "./withheld";
import {
	type BashExecutionMessage,
	type CustomMessage,
	type FileMentionMessage,
	type HookMessage,
	markProjectedEntry,
	normalizeCustomMessagePayload,
	type PythonExecutionMessage,
	sanitizeRehydratedOpenAIResponsesAssistantMessage,
	stripInternalDetailsFields,
} from "./messages";
import type { WorkPoolYieldItem } from "../task/workpool-yield";
import type { SubagentSpawnSpec } from "../task/spawn-spec";
import {
	createInterruptedToolResults,
	SESSION_ACTIVATION_CUSTOM_TYPE,
	sessionExitFollowsLastMessage,
} from "./exit-diagnostics";
import type { RetryFallbackRole } from "./retry-fallback-chains";
import {
	type BuildSessionContextOptions,
	buildSessionContext,
	modelContextReducer,
	type SessionContext,
	snapcompactHistoryBlockOptions,
} from "./session-context";
import {
	activeBranch,
	type BranchSummaryEntry,
	branchPath,
	type CompactionEntry,
	type CredentialPinEntry,
	CURRENT_SESSION_VERSION,
	type CustomEntry,
	type CustomMessageEntry,
	EPHEMERAL_MODEL_CHANGE_ROLE,
	MODEL_CANDIDATES_ENTRY_TYPE,
	PREWALK_MODEL_CHANGE_ROLE,
	type FileEntry,
	type HeldChangeBase,
	type LabelEntry,
	type LivePromptBuild,
	type ModeChangeEntry,
	type ModelChangeEntry,
	type ModelUsageEntry,
	lastSelfSelectedLeafId,
	type NewSessionOptions,
	type PathFence,
	type ResetBoundaryEntry,
	type ResumeIdSet,
	type ResumeMaskPolicy,
	type ResumeRecord,
	type ServiceTierChangeEntry,
	sessionEntryLeafId,
	type SessionEntry,
	type SessionHeader,
	type SessionInitEntry,
	type SessionMessageEntry,
	type SessionTitleSource,
	type SessionTreeNode,
	type ThinkingLevelChangeEntry,
	TITLE_CHANGE_ENTRY_TYPE,
	type TitleChangeEntry,
	type TtsrInjectionEntry,
	type UsageStatistics,
} from "./session-entries";
import { currentRuntimeIdentity, type RuntimeIdentity } from "./runtime-identity";
import type { SessionStorageChunk } from "./indexed-session-storage";
import {
	SESSION_WAIT_SAYS_AFTER_MS,
	sessionScanFailure,
	sessionScanFailures,
	sessionScanReported,
	sessionWaitSaysOverrideMs,
	setSessionWaitSaysAfterMs,
} from "./indexed-session-storage";
import { ARCHIVED_SESSION_SUFFIX, isArchivedSessionPath, restoreArchivedSession } from "./session-archive";
import {
	findMostRecentSessionWithContinuation,
	findRecentSessionContinuation,
	findSessionContinuation,
	isEmptySession,
	listAllSessions,
	listAllSessionsForPicker,
	listSessions,
	listSessionsForPicker,
	movesConversation,
	type PickerListing,
	type RecentSessionSelection,
	type SessionContinuation,
	type SessionInfo,
} from "./session-listing";
import {
	canReadSessionTail,
	collectBlobRefNames,
	fullLoadMarkedRecords,
	isValidSessionHeader,
	type MarkedRecords,
	normalizeAssistantUsage,
	parseSessionContent,
	probeSessionFile,
	readSessionCut,
	readSessionHeaderId,
	readsRefreshing,
	resolveBlobRefsInEntries,
	resolveBlobRefsInEntriesSync,
	SESSION_TAIL_FIRST_WINDOW_BYTES,
	SESSION_TAIL_WINDOW_GROWTH,
	type SessionFileVisit,
	type SessionLoadResult,
	SessionSnapshotHasher,
	type SessionSnapshotProof,
	sessionSnapshotHolds,
	SNAPSHOT_DIGEST_ALGORITHM,
	snapshotFingerprint,
	storedTranscriptChunks,
	visitEntriesFromChunksSync,
	visitEntriesFromFile,
	type VisitEntriesFromFileStreamOptions,
	visitEntriesFromFileStream,
	visitLoadedSession,
	visitSessionFile,
} from "./session-loader";
import { generateId, lacksEntryId, SessionEntryMigration, UnindexedCount } from "./session-migrations";
import {
	buildResumeRecord,
	holdResumeRecord,
	RESUME_RECORD_MAX_BYTES,
	readResumeIdSet,
	readResumeRecord,
	recordWithinCap,
	refreshedResumeRecord,
} from "./resume-record";
import {
	maskResumeState,
	type ResumeStateMaskChange,
	resumeBuiltStateMaskChange,
	resumeStateMaskChange,
} from "./resume-state-mask";
import {
	captureSessionReducer,
	changesBeforeCut,
	decodeReducerState,
	fullReadSessionReducer,
	type SessionEntryReader,
	type SessionReducer,
	type SessionReducerWindowPlan,
	SessionReducerWindowCache,
	SessionReducerReads,
	sessionReducersDigest,
} from "./session-reducers";
import { SessionHistoryNotLoadedError } from "./session-history-error";
import "./core-reducers";
import {
	addEntryUsage,
	emptyUsageStatistics,
	entryUsage,
	storedUsageDirectSpend,
	storedUsageOrigins,
	taskUsageFrom,
	usageReducer,
} from "./session-usage";
import { directSpendOf, type SessionSpend } from "./session-spend";
import {
	carrySpendSidecar,
	copyTreeJournals,
	heldJournalSpend,
	isUncopiedJournalOf,
	markUncarriedJournal,
	markUncopiedJournals,
	isSpendSidecarName,
	moveSpendSidecar,
	notJournalOrSidecar,
	removeSpendSidecar,
} from "./session-storage";
import { branchFactsReducer, sessionFactsReducer } from "./open-facts";
import {
	computeDefaultSessionDir,
	hasPositiveMovedProjectEvidence,
	materializeTerminalBreadcrumb,
	readTerminalBreadcrumbEntry,
	resolveManagedSessionRoot,
	worktreeSessionDirs,
	writeTerminalBreadcrumb,
	writeTerminalBreadcrumbAsync,
} from "./session-paths";
import { maskSessionEntry, maskTitleUpdate } from "./session-entry-mask";
import { SessionBodyLinesChangedError } from "./session-body";
import { forgetExternalizedImages, persistedEntryText } from "./session-persistence";
import { loadPinnedSessionIds, sortPinnedFirst } from "./session-pins";
import {
	artifactKey,
	artifactsKeyPrefix,
	artifactsTreeKeys,
	artifactsTreeScope,
	defaultSessionStorage,
	DRAFT_ONLY_SESSION_MARKER,
	FileSessionStorage,
	isIdleTransactionTimeout,
	isPostgresLeaseFenceTimeout,
	isSameJournalFile,
	isSessionStoreOutage,
	isSessionStoreWriteRefusal,
	isSqlStoreError,
	isWriterFault,
	MemorySessionStorage,
	RACED_READ_RETRIES,
	retryRacedRead,
	SESSION_DRAFT_NAME,
	SESSION_HEADER_PREFIX_BYTES,
	type SessionAncestorCondition,
	type SessionClaimHolder,
	SessionLeaseLostError,
	SessionReadConflictError,
	type SessionStorage,
	type SessionStorageWriter,
	type SessionStoreWait,
	SessionWriteConflictError,
	sessionHeaderIdInPrefix,
	sessionIdRowKey,
	sessionLeaseId,
	sessionLeaseRoot,
} from "./session-storage";
import { type SessionTitleUpdate, serializeTitleSlot, slottedTitle } from "./session-title-slot";
import {
	artifactsDirectoryFor,
	CarriedDestination,
	carriedJournalStamp,
	type CarriedVersion,
	copyTranscriptTree,
	listTranscriptTree,
	moveTranscriptTree,
	readCarriedBody,
	restoreTranscripts,
	sameTranscriptFile,
	type TranscriptPlacement,
} from "./session-transcript-tree";
import {
	additionalWorkspaceDirectories,
	normalizeSessionWorkspace,
	normalizeWorkspaceDirectory,
} from "./session-workspace";
import { recordSessionRecap, recordSessionTitle } from "./session-index";
import {
	type EntryPatch,
	type EntryPatchTargets,
	maskEntryPatchRecord,
	setPatchedFields,
	toEntryPatchData,
	WINDOW_ENTRY_PATCH_HOOKS,
	withoutEntryPatches,
} from "./entry-patches";
import {
	applySessionRecords,
	applyToolResultPrunes,
	isToolResultPruneData,
	TOOL_RESULT_PRUNE_CUSTOM_TYPE,
	toolResultPruneTargets,
} from "./tool-result-prunes";
import { sessionMessagePersistenceKey } from "./turn-persistence";

const JSONL_SUFFIX_LENGTH = ".jsonl".length;
const utf8Encoder = new TextEncoder();
/** UTF-8 bytes of the intended body encoded per step when verifying a failed acknowledgement. */
const ACK_COMPARE_WINDOW_BYTES = 1 << 16;
/**
 * UTF-8 bytes of whole entries one append carries when it writes a backlog
 * of entries the session file is missing; an entry larger than this goes
 * alone. Bounds what a heal holds in memory however long the backlog grew.
 */
export const SESSION_TAIL_APPEND_CHUNK_BYTES = 4 * 1024 * 1024;
/** `details.kind` of the empty `branch_summary` {@link SessionManager.discardEntryDurably} writes. */
export const DISCARDED_ENTRY_BRANCH_MARKER = "discarded-entry-branch";
/**
 * Read-back-and-retry passes one full rewrite makes after meeting another
 * writer's entries. Each pass re-reads the file, so only a writer that appends
 * inside every read-to-publish window exhausts them.
 */
const MAX_WRITE_CONFLICT_RECOVERIES = 3;
/**
 * How many times one carry pass reads its destination again and retries when an ancestor changed under a publish
 * (a title write on the root, say) before it marks what it still could not place.
 */
const CARRY_ANCESTOR_RETRIES = 2;
/**
 * How an `entry_patch` record's line writes its data: a bigint as its decimal
 * string, and a value nested past `JSON.stringify`'s reach (an elided turn's
 * tool call) by the deep writer.
 */
const RECORD_LINE_JSON = { bigintAsString: true, probeDepth: true } as const;

/** Drains a switch runs for writes made while it loads its target, before it sets the new file (#setSessionFile). */
const GAP_DRAIN_PASSES = 4;

/**
 * How long {@link SessionManager.close} waits, in all, for what it closes: the close's own work, the drain of the
 * file it closes, the drain of the sessions it had with their subagents' transcripts, and the sends of the
 * sessions the same store refused. Past it the close gives up waiting, names every path that still has a write
 * queued, logs them at error level and rejects with {@link SessionCloseNotDrainedError}. The writes go on in the
 * background: a caller that stays open may write again and see them land, and a caller that exits on the
 * rejection (the process exit path) loses them — a loud loss, which is the point: the close says which paths.
 *
 * Its own number, not the lease period, so a lease change moves no close deadline on its own. Thirty seconds
 * because: one write is bounded by the store (PostgreSQL runs each write with `statement_timeout = 5s`, MySQL
 * and MariaDB with `innodb_lock_wait_timeout = 2`); the longest legitimate hold measured against this code is a
 * probe's 12 s; and a session's claim is refreshed every `SESSION_LEASE_HEARTBEAT_MS` and may be taken over once
 * it is `SESSION_LEASE_EXPIRY_MS` old, so a write still unsettled after a whole lease period sits behind a claim
 * that peers already treat as gone. A close gives up sooner when the store says this session's claim is lost:
 * no write of it can land validly then.
 *
 * Under `bun test` this name reaches nothing from the shell: the preload strips every `OMP_*` variable except
 * `OMP_TEST_*` (`scripts/test-env.ts`'s `MACHINE_ENV_PREFIXES` and `KEEP_PREFIXES`), so a test lowers the bound
 * with the setter below, or passes the name in the environment of a child it spawns itself.
 */
export const SESSION_CLOSE_DRAIN_BOUND_MS = 30_000;

/** The bound {@link setSessionCloseDrainBoundMs} set, for a test; the environment still wins over it. */
let closeDrainBoundMs: number | undefined;

/**
 * Set the bound every later close reads, or give it back with `undefined`. For a test or a bench that measures a
 * close in a window of its own; each sets it and gives it back. Nothing in production code calls it, and
 * `OMP_SESSION_CLOSE_DRAIN_MS` overrides it, so no module that sets it at load can keep a deployment from
 * raising the bound.
 */
export function setSessionCloseDrainBoundMs(ms: number | undefined): void {
	closeDrainBoundMs = ms !== undefined && Number.isFinite(ms) && ms >= 0 ? ms : undefined;
}

/**
 * The close bound now, and what named it: the milliseconds `OMP_SESSION_CLOSE_DRAIN_MS` names, else what
 * {@link setSessionCloseDrainBoundMs} set, else {@link SESSION_CLOSE_DRAIN_BOUND_MS}. The environment comes
 * first: it is the deployment's knob, and a bound nobody can raise is worse than one nobody can lower. Read at
 * each close, and a value that is not a number at or above zero is left out.
 */
export function sessionCloseDrainBound(): { ms: number; from: "environment" | "setting" | "default" } {
	const set = process.env.OMP_SESSION_CLOSE_DRAIN_MS;
	if (set !== undefined && set !== "") {
		const ms = Number(set);
		if (Number.isFinite(ms) && ms >= 0) return { ms, from: "environment" };
	}
	if (closeDrainBoundMs !== undefined) return { ms: closeDrainBoundMs, from: "setting" };
	return { ms: SESSION_CLOSE_DRAIN_BOUND_MS, from: "default" };
}

/** {@link sessionCloseDrainBound}'s milliseconds. */
export function sessionCloseDrainBoundMs(): number {
	return sessionCloseDrainBound().ms;
}

/**
 * How long {@link SessionManager.flush} waits, in all, for the writes it makes durable. The hold this bounds was
 * measured on flushes, not on closes: thirteen sessions waited about 96 minutes behind one barrier, reached
 * through `flush()` and through the route-hold path (a turn dropped on a route change, which waits for its branch
 * marker to be durable). Past it the flush gives up waiting, names the wait that ran out and every path that still
 * has a write queued, and rejects with {@link SessionFlushNotDrainedError}; the writes go on in the background.
 *
 * Its own number, as the close's is. Thirty seconds because a flush waits for the same store as a close, under the
 * same per-write bounds (PostgreSQL `statement_timeout = 5s`; MySQL and MariaDB `innodb_lock_wait_timeout = 2`),
 * and because the slowest legitimate flush measured against this code, under the load of a busy pod, leaves this
 * much room. `OMP_SESSION_FLUSH_DRAIN_MS` sets another and wins over {@link setSessionFlushDrainBoundMs}. *
 * Under `bun test` this name reaches nothing from the shell: the preload strips every `OMP_*` variable except
 * `OMP_TEST_*` (`scripts/test-env.ts`'s `MACHINE_ENV_PREFIXES` and `KEEP_PREFIXES`), so a test lowers the bound
 * with the setter below, or passes the name in the environment of a child it spawns itself.
 */
export const SESSION_FLUSH_DRAIN_BOUND_MS = 30_000;

/** The bound {@link setSessionFlushDrainBoundMs} set, for a test; the environment still wins over it. */
let flushDrainBoundMs: number | undefined;

/** Set the bound every later flush reads, or give it back with `undefined`. For a test or a bench; see the close's. */
export function setSessionFlushDrainBoundMs(ms: number | undefined): void {
	flushDrainBoundMs = ms !== undefined && Number.isFinite(ms) && ms >= 0 ? ms : undefined;
}

/** The flush bound now, and what named it; `OMP_SESSION_FLUSH_DRAIN_MS` first, as the close's bound reads its own. */
export function sessionFlushDrainBound(): { ms: number; from: "environment" | "setting" | "default" } {
	const set = process.env.OMP_SESSION_FLUSH_DRAIN_MS;
	if (set !== undefined && set !== "") {
		const ms = Number(set);
		if (Number.isFinite(ms) && ms >= 0) return { ms, from: "environment" };
	}
	if (flushDrainBoundMs !== undefined) return { ms: flushDrainBoundMs, from: "setting" };
	return { ms: SESSION_FLUSH_DRAIN_BOUND_MS, from: "default" };
}

/** {@link sessionFlushDrainBound}'s milliseconds. */
export function sessionFlushDrainBoundMs(): number {
	return sessionFlushDrainBound().ms;
}

/**
 * How long a switch away from a session waits for THIS manager's own writes to the session it leaves. Short on
 * purpose: a switch is interactive, and no exit follows it, so a write still on the wire may keep being written
 * while the switch returns. It waits for no other writer's hold on that file: a new writer of the session this
 * one left writes for itself. `OMP_SESSION_SWITCH_DRAIN_MS` sets another and wins over the setting. *
 * Under `bun test` this name reaches nothing from the shell: the preload strips every `OMP_*` variable except
 * `OMP_TEST_*` (`scripts/test-env.ts`'s `MACHINE_ENV_PREFIXES` and `KEEP_PREFIXES`), so a test lowers the bound
 * with the setter below, or passes the name in the environment of a child it spawns itself.
 */
export const SESSION_SWITCH_DRAIN_BOUND_MS = 5_000;

/** The bound {@link setSessionSwitchDrainBoundMs} set, for a test; the environment still wins over it. */
let switchDrainBoundMs: number | undefined;

/** Set the bound every later switch reads, or give it back with `undefined`. For a test or a bench. */
export function setSessionSwitchDrainBoundMs(ms: number | undefined): void {
	switchDrainBoundMs = ms !== undefined && Number.isFinite(ms) && ms >= 0 ? ms : undefined;
}

/** The switch bound now, and what named it. */
export function sessionSwitchDrainBound(): { ms: number; from: "environment" | "setting" | "default" } {
	const set = process.env.OMP_SESSION_SWITCH_DRAIN_MS;
	if (set !== undefined && set !== "") {
		const ms = Number(set);
		if (Number.isFinite(ms) && ms >= 0) return { ms, from: "environment" };
	}
	if (switchDrainBoundMs !== undefined) return { ms: switchDrainBoundMs, from: "setting" };
	return { ms: SESSION_SWITCH_DRAIN_BOUND_MS, from: "default" };
}

/** {@link sessionSwitchDrainBound}'s milliseconds. */
export function sessionSwitchDrainBoundMs(): number {
	return sessionSwitchDrainBound().ms;
}

/**
 * Every wait a close, a flush or a switch of a session makes, in the words its rejection and its progress line
 * both use. One set, so an operator who reads "waiting for 2 writes at the session scan" in the status line and
 * then reads the same words in a rejection knows they are the same wait, and so a reader of this file can see at
 * a glance which waits are bounded.
 */
export const SESSION_WAIT = {
	/** A {@link SessionManager.dropSession} deleting the file this call would write. */
	drop: "the drop of this session",
	/** The store loading the session's directory before entries can be written. */
	scopeLoad: "the scope load",
	/** The check a write's claim owes a read adopted with no claim held ({@link SessionManager.close}, flush). */
	claimRecheck: "the check the claim owes a read adopted with no claim held",
	/** A close's own work: its last publish, its writer and the drains of the file it closes. */
	closeOwnWork: "the close's own work: its last publish, its writer and the drain of the file it closes",
	/** The hold a failed close takes on the transcript it keeps for a later send. */
	closeHold: "the hold of the transcript a failed close keeps",
	/** Every write this manager began, whatever file it lands on. */
	ownWrites: "this manager's own writes",
	/** The drain of one path; the path follows. */
	pathDrain: "the drain of",
	/** The scan of the sessions this manager had; the paths follow. */
	sessionScan: "the scan of",
	/** The whole-store drain a store without a session scan is drained with. */
	wholeStoreNoScan: "the whole-store drain of a store with no session scan",
	/** The whole-store drain that follows a session scan which stopped before its paths went quiet. */
	wholeStoreAfterScan: "the whole-store drain after a session scan that stopped",
	/** The sends of the sessions this store refused. */
	refusedSends: "the sends of the sessions this store refused",
	/** The one retry send a sealed session makes after the store stalled in its own open transaction. */
	closeRetrySend: "the retry send of a sealed session's transcript",
	/** A flush waiting for the session's writer to write what it holds. */
	flushWriter: "the writer of this session",
	/** A flush waiting for the queued writes of the file it writes. */
	flushDrain: "the drain of the file this flush writes",
	/** A flush waiting for the confirmations of this session's appends. */
	flushConfirmations: "the confirmations of this session's appends",
	/** A flush waiting for a sibling's artifact copy. */
	flushArtifacts: "the copy of a sibling's artifacts",
	/** A flush carrying the transcripts a path this session left unpublished still holds. */
	flushCarry: "the carry of the transcripts under a path this session left unpublished",
	/** A flush writing the entries the store is missing, and settling them. */
	flushHeal: "the repair of entries the store is missing",
	/** A flush waiting for a parent follow, a conflict recovery or a queued whole rewrite. */
	flushFollow: "a parent follow, a conflict recovery or a queued whole rewrite",
	/** A switch waiting for this manager's own writes to the session it leaves. */
	switchLeftWrites: "this manager's own writes to the session it leaves",
} as const;

/**
 * How long a close, a flush or a switch waits before it says it is waiting ({@link SESSION_WAIT}). The store's
 * own knob, not a copy: a wait that runs partly in the manager and partly in the store is one wait to an
 * operator, and while the two were separate a row set this one to 50 ms and then waited ten seconds for a line
 * the store was still holding for five.
 */
export const SESSION_WAIT_NOTICE_AFTER_MS = SESSION_WAIT_SAYS_AFTER_MS;

/** How often it says so again while it still waits. */
export const SESSION_WAIT_NOTICE_EVERY_MS = 5_000;

export { setSessionWaitSaysAfterMs };

/** How long a wait runs before it says so, and how often after that. */
function sessionWaitSays(): { afterMs: number; everyMs: number } {
	// What the environment or a test set holds for both sayers, and sets the repeat too: a row that asks for a
	// line in 50 ms asks the store for the same.
	const set = sessionWaitSaysOverrideMs();
	if (set !== undefined) return { afterMs: set, everyMs: set };
	return { afterMs: SESSION_WAIT_NOTICE_AFTER_MS, everyMs: SESSION_WAIT_NOTICE_EVERY_MS };
}

/** How often a bounded close wait looks at the claim it waits under ({@link withinMs}). */
const CLOSE_CLAIM_POLL_MS = 100;

/**
 * `work`'s end, `"timeout"` once `ms` passed without one, or `"claimLost"` once `giveUp` says the claim this
 * work waits under is gone. `work` runs on, and no timer holds the process open.
 */
function withinMs(
	work: Promise<unknown>,
	ms: number,
	giveUp?: () => boolean,
): Promise<"done" | "timeout" | "claimLost"> {
	const { promise, resolve, reject } = Promise.withResolvers<"done" | "timeout" | "claimLost">();
	const timer = setTimeout(() => resolve("timeout"), ms);
	timer.unref();
	const poll = giveUp
		? setInterval(() => (giveUp() ? resolve("claimLost") : undefined), CLOSE_CLAIM_POLL_MS)
		: undefined;
	poll?.unref();
	const end = () => {
		clearTimeout(timer);
		clearInterval(poll);
	};
	work.then(
		() => {
			end();
			resolve("done");
		},
		(err: unknown) => {
			end();
			reject(err);
		},
	);
	return promise.finally(end);
}

/**
 * What a store holds at a session's path: nothing, a body (by stored byte length and {@link snapshotFingerprint},
 * which covers its stored bytes and the title the store keeps beside them), or unknown.
 */
type StoredTranscriptState =
	| { kind: "absent" }
	| { kind: "unread" }
	| { kind: "present"; size: number; fingerprint: string };

/** A fresh session id. */
export function mintSessionId(): string {
	return Bun.randomUUIDv7();
}

/**
 * Whether this process runs under `OMP_SESSION_EXCLUSIVE=1`: its launcher
 * named the session it resumes (a pod's recorded id), so no path may move it
 * to another id. Every path that would (a session another process holds, a
 * lease taken over, a file another writer changed or replaced) ends the
 * process non-zero instead, and writes no sibling. Read each time: child
 * processes inherit the variable from the launcher's exec.
 */
export function isSessionExclusive(): boolean {
	return process.env.OMP_SESSION_EXCLUSIVE === "1";
}

/**
 * The move-offs this process made, by the resolved file each moved off: the
 * sibling it went on in, and the copy of its artifacts there. A subagent
 * transcript under a moved-off session's artifacts directory follows it (see
 * `SessionManager.#followParentMove`). In-process only: no marker records a
 * move for another process. A manager forgets its own once it leaves the
 * session (closes, or opens or starts another); a subagent transcript of the
 * old session that writes after that forks to a session of its own.
 */
const sessionMoveOffs = new Map<string, { to: string; copied: Promise<void> }>();

/**
 * The managers of this process that write a journal, so a move of a session carries the subagent transcripts open
 * under its tree (see `SessionManager.#holdLiveTranscripts`). Weak: the registry keeps no manager alive.
 */
const liveSessionManagers = new Set<WeakRef<SessionManager>>();

/**
 * The moves of a session's journal and tree under way in this process (a move, or a move back), by the resolved file
 * each moves from: each settles once its move has landed or failed. A subagent transcript that follows that session
 * reads its destination in the tree only once the move settled (see `SessionManager.#runParentMoveFollow`).
 */
const sessionTreeMoves = new Map<string, Promise<void>>();

/**
 * Where the session `parent` goes on in this process: the last sibling of its chain of move-offs
 * ({@link sessionMoveOffs}), with the artifact copies to each, or no sibling while none is recorded.
 */
function parentMoveTarget(parent: string): { sibling: string | undefined; copies: Array<Promise<void>> } {
	const copies: Array<Promise<void>> = [];
	let sibling: string | undefined;
	for (
		let moveOff = sessionMoveOffs.get(parent), seen = new Set<string>();
		moveOff && !seen.has(moveOff.to);
		moveOff = sessionMoveOffs.get(moveOff.to)
	) {
		seen.add(moveOff.to);
		copies.push(moveOff.copied);
		sibling = moveOff.to;
	}
	return { sibling, copies };
}

/** How long a subagent transcript whose parent's lease is lost waits for the parent to go on in a sibling. */
const PARENT_MOVE_WAIT_MS = 1000;

/** How long an `OMP_SESSION_EXCLUSIVE=1` stop waits to learn who holds the session before it ends the process without naming them. */
const EXCLUSIVE_STOP_HOLDER_LOOKUP_MS = 2000;

/** How often an open that waits on a session's file lease (see `#waitForOpenFileClaim`) tries to take it again. */
const OPEN_FILE_CLAIM_RETRY_MS = 100;

/**
 * `moveTo` refused and left the session where it was: another live omp
 * process writes the session, or the session file at the destination, or
 * another client of a shared store wrote a destination key during the move.
 */
export class SessionMoveRefusedError extends Error {
	constructor(message: string) {
		super(message);
		this.name = "SessionMoveRefusedError";
	}
}

/**
 * A synchronous flush could not write every entry: a move across devices is publishing the session's file, and
 * entries made meanwhile wait in memory until it settles (see `SessionManager.moveTo`). Nothing is lost while the
 * process lives; an exit before the move settles loses them, and this error names them so the exit path can say so.
 */
export class SessionEntriesHeldByMoveError extends Error {
	constructor(
		readonly sessionFile: string,
		readonly destination: string,
		readonly entries: number,
	) {
		super(
			`${entries} session ${entries === 1 ? "entry is" : "entries are"} not on disk yet: the move of "${sessionFile}" ` +
				`to "${destination}" holds them until it settles.`,
		);
		this.name = "SessionEntriesHeldByMoveError";
	}
}

/**
 * A refusing rename's `EEXIST` as the refusal it is: a destination key the
 * move would replace is taken, by a row another client of the shared store
 * wrote or one that was there before. Called once the move rolled back, so
 * nothing moved.
 */
function refusedByTakenKey(err: unknown): unknown {
	if (!isEexist(err)) return err;
	return new SessionMoveRefusedError(
		`Cannot move session: "${err.path}" is already taken, so moving there would replace it. Nothing was moved.`,
	);
}

function nowIso(): string {
	return new Date().toISOString();
}

function fileSafeTimestamp(iso: string): string {
	return iso.replace(/[:.]/g, "-");
}

/**
 * Whether `a` and `b` name one stored path in `storage` (a session file, or the artifacts directory its stored tree
 * goes by): on file storage, where every path resolves against cwd to one file, when they resolve alike; on a store
 * that keeps keys as given (SQL, Redis, memory), only when they are one key, so a relative key and the absolute key it
 * resolves to hold two sessions there (see `#sessionKey`).
 */
function sameSessionKey(storage: SessionStorage, a: string, b: string): boolean {
	return storage instanceof FileSessionStorage ? path.resolve(a) === path.resolve(b) : a === b;
}

/**
 * Whether `a` and `b` name the journal one writer appends to: on file storage one file, through a symlink or a hard
 * link too ({@link isSameJournalFile}); on a store that keeps keys as given, one key, as its writer slots compare them.
 */
function sameJournal(storage: SessionStorage, a: string, b: string): boolean {
	return storage instanceof FileSessionStorage ? isSameJournalFile(a, b) : a === b;
}

const TRANSCRIPT_ARTIFACT = /\.jsonl(?:\.gz)?$/;

/**
 * Copy a session's artifact directory to another session, matching interactive
 * `/fork`. Never overwrites: a destination file written while the copy runs
 * (a session that already moved and kept working) wins over the source's copy.
 * The directory on disk holds tool artifacts; the subagent transcripts nested
 * in it are copied through `storage`, which holds them as rows under
 * `session.storage: sql` (under file storage the directory copy already
 * placed them). A collision continuation copies tool artifacts and drafts here and leaves transcripts to its
 * fenced carry. Failures are logged.
 */
export async function copySessionArtifacts(
	sourceSessionFile: string,
	destinationSessionFile: string,
	storage: SessionStorage = defaultSessionStorage(),
	transcripts: "include" | "carry separately" = "include",
): Promise<void> {
	const done = noteTreeFillInFlight(destinationSessionFile);
	try {
		await copySessionArtifactsNow(sourceSessionFile, destinationSessionFile, storage, transcripts);
	} finally {
		artifactsCopyOwed.delete(path.resolve(destinationSessionFile));
		done();
	}
}

/**
 * Count one filling of `destinationSessionFile`'s artifacts tree as under way, and tell the tree's readers when it
 * ends. Both ways a tree is filled take it: the whole-tree copy a fork or a move makes
 * ({@link copySessionArtifacts}) and one pass of a collision continuation's fenced carry
 * (`SessionManager#carryChildrenOfUnpublishedMoves`). While either runs, what the tree holds is not all it
 * will hold, so {@link artifactsCopyPending} says so and no reader takes the tree for complete.
 */
function noteTreeFillInFlight(destinationSessionFile: string): () => void {
	const destination = path.resolve(destinationSessionFile);
	artifactsCopiesInFlight.set(destination, (artifactsCopiesInFlight.get(destination) ?? 0) + 1);
	let released = false;
	return () => {
		if (released) return;
		released = true;
		const left = (artifactsCopiesInFlight.get(destination) ?? 1) - 1;
		if (left > 0) artifactsCopiesInFlight.set(destination, left);
		else artifactsCopiesInFlight.delete(destination);
		for (const listener of artifactsCopiedListeners) {
			try {
				listener(destinationSessionFile);
			} catch (err) {
				logger.warn("Session artifacts copy listener failed", {
					destinationSessionFile,
					error: toError(err).message,
				});
			}
		}
	};
}

/** Sessions a fork made whose artifacts copy is owed: the fork's caller copies the tree next. */
const artifactsCopyOwed = new Set<string>();
/** Copies of a session's artifacts tree under way, by resolved destination session file. */
const artifactsCopiesInFlight = new Map<string, number>();
const artifactsCopiedListeners = new Set<(sessionFile: string) => void>();

/**
 * Whether a copy of a session's artifacts tree (its subagent journals) into `sessionFile`'s tree is owed or under
 * way in this process: what the tree holds now is not all it will hold.
 *
 * A copy that ended without filling the tree is recorded here only when it could not leave its mark. It leaves an empty journal for each one it
 * could not write (`markUncopiedJournals`), written **through the storage the copy used**, so what carries the
 * mark is whatever that storage lists: a file on file storage, a row on a key-indexed one. That is what makes it
 * incomplete to every reader of the tree — in this process and in any later one, and under any rename the session
 * takes — rather than to readers of one backend. A mark made on disk would be invisible to the listing a keyed
 * store's reader uses, and a process-local mark could not survive at all: it is keyed to the path the session
 * had, and a `/move` or a second fork copies the short tree to a new path, where the copy succeeds, nothing is
 * marked, and the label clears over a total that already lost spend.
 */
export function artifactsCopyPending(sessionFile: string): boolean {
	const key = path.resolve(sessionFile);
	return artifactsCopyOwed.has(key) || artifactsCopiesInFlight.has(key) || artifactsCopyUnmarked.has(key);
}

/**
 * Sessions whose tree lost journals that could **not** be marked. The tree-resident mark is the mechanism and this
 * is its fallback, each covering what the other cannot: the mark survives this process, a rename, a `/move` and a
 * second fork, and this survives the storage being unable to take it — which is the same disk or the same
 * unreachable store that made the copy fail in the first place, so the two fail together by construction.
 */
const artifactsCopyUnmarked = new Set<string>();

/** Call `listener` with the destination session file each time a copy of an artifacts tree ends. Returns the unsubscribe. */
export function onArtifactsCopied(listener: (sessionFile: string) => void): () => void {
	artifactsCopiedListeners.add(listener);
	return () => artifactsCopiedListeners.delete(listener);
}

async function copySessionArtifactsNow(
	sourceSessionFile: string,
	destinationSessionFile: string,
	storage: SessionStorage,
	transcripts: "include" | "carry separately",
): Promise<void> {
	// Artifacts sit beside the journal's real name: a session reached through a
	// symlink keeps them next to the link's target, not next to the link.
	let realSource = sourceSessionFile;
	let sourceResolutionFailed = false;
	try {
		realSource = await fs.promises.realpath(sourceSessionFile);
	} catch (error) {
		if (!isEnoent(error)) {
			sourceResolutionFailed = true;
			logger.warn("Failed to resolve session artifacts source", {
				sourceSessionFile,
				destinationSessionFile,
				error: toError(error).message,
			});
		}
	}
	const sourceArtifactsDir = artifactsDirectoryFor(realSource);
	// Disk artifacts still follow the real journal, but stored transcripts follow the exact key on keyed stores.
	const sourceStoredDir = artifactsDirectoryFor(
		storage instanceof FileSessionStorage ? realSource : sourceSessionFile,
	);
	const destinationArtifactsDir = artifactsDirectoryFor(destinationSessionFile);
	if (!sourceArtifactsDir || !sourceStoredDir || !destinationArtifactsDir) return;
	// One stored tree for both keys: nothing to copy. On a store that keeps keys as given, a relative key's tree
	// copies to the absolute key it resolves to, while the one directory on disk both name is left as it is.
	if (sameSessionKey(storage, sourceStoredDir, destinationArtifactsDir)) return;
	if (sourceResolutionFailed) {
		artifactsCopyUnmarked.add(path.resolve(destinationSessionFile));
		if (storage instanceof FileSessionStorage) return;
	}
	/** Whether any copier below could not do all of its work: the tree is then marked once, at the end. */
	let incomplete = false;
	try {
		if (
			!sourceResolutionFailed &&
			path.resolve(sourceArtifactsDir) !== path.resolve(destinationArtifactsDir) &&
			(await fs.promises.stat(sourceArtifactsDir)).isDirectory()
		) {
			// Create the destination first and merge into it: Bun's `cp` fails with
			// EEXIST when another writer (the moved session's artifact manager,
			// `local://`) creates the directory while the copy is starting.
			await fs.promises.mkdir(destinationArtifactsDir, { recursive: true });
			// The journals are copied by `copyTreeJournals`, not by `cp`, so whether this copy wrote a given journal
			// is known rather than inferred from its state: only a journal this copy created takes its source's
			// summary, and one already there keeps its own (session-storage.ts).
			await fs.promises.cp(sourceArtifactsDir, destinationArtifactsDir, {
				recursive: true,
				force: false,
				errorOnExist: false,
				// A collision continuation's transcripts go by its fenced carry, never by this copy. A JSONL file in a
				// reserved folder (`local://` notes) is no transcript, and nothing else would copy it in that mode.
				filter:
					transcripts === "include"
						? notJournalOrSidecar
						: source =>
								path
									.relative(sourceArtifactsDir, source)
									.split(path.sep)
									.some(name => RESERVED_AGENT_IDS.includes(name.toLowerCase()))
									? notJournalOrSidecar(source) || TRANSCRIPT_ARTIFACT.test(source)
									: notJournalOrSidecar(source) && !TRANSCRIPT_ARTIFACT.test(source),
			});
			// A fork keeps its source, so a journal it could not copy costs that journal rather than the copy. It
			// is not nothing, though: the tree then holds less than the fork asked for, and a listing of it would
			// otherwise read as a complete inventory of a tree whose every journal has a valid summary, clearing
			// the `partial` label over a total that quietly lost spend. The failure is warned, as it was when
			// `fs.cp` carried the journals and threw, and the destination is marked incomplete so no reader takes
			// its tree for the whole of it. A collision continuation copies no journal here: its carry does.
			const { failed } =
				transcripts === "include"
					? await copyTreeJournals(sourceArtifactsDir, destinationArtifactsDir, { replace: false })
					: { failed: [] };
			if (failed.length > 0) {
				incomplete = true;
				logger.warn("Some session journals were not copied", {
					sourceArtifactsDir,
					destinationArtifactsDir,
					failed,
				});
			}
		}
	} catch (error) {
		if (!isEnoent(error)) {
			incomplete = true;
			logger.warn("Failed to copy session artifacts", {
				sourceArtifactsDir,
				destinationArtifactsDir,
				error: toError(error).message,
			});
		}
	}
	try {
		// A key-indexed storage keeps the session's draft as a row beside the
		// transcripts; under file storage the directory copy above carried it.
		if (transcripts === "include") {
			await copyTranscriptTree(
				storage,
				sourceStoredDir,
				destinationArtifactsDir,
				storage instanceof FileSessionStorage ? "*.jsonl" : "*",
			);
		} else if (!(storage instanceof FileSessionStorage)) {
			for (const draft of [SESSION_DRAFT_NAME, DRAFT_ONLY_SESSION_MARKER]) {
				await copyTranscriptTree(storage, sourceStoredDir, destinationArtifactsDir, draft);
			}
		}
	} catch (error) {
		incomplete = true;
		logger.warn("Failed to copy subagent transcripts", {
			sourceArtifactsDir: sourceStoredDir,
			destinationArtifactsDir,
			error: toError(error).message,
		});
	}
	// Last, after every copier has had its turn: two of them cover the journals on file storage, and a journal one
	// could not write the other often can. What is still missing is what this copy lost, and an empty journal with
	// no sidecar left for each keeps the tree incomplete to every reader. Marking any earlier would put a
	// placeholder where `copyTranscriptTree` was about to put the journal itself, which never replaces a file
	// already at its destination — a mark that caused the loss it reports.
	// Through the storage, from the tree the storage copy read: on a key-indexed store the journals are keys, and
	// only a mark written as one is something its listing — the status line's — can see.
	// A collision continuation marks nothing: its journals are its fenced carry's to place, and that carry
	// publishes only where the destination holds nothing, so an empty mark there would stop the journal it stands for.
	if (incomplete && transcripts === "include") {
		const unmarked = await markUncopiedJournals(storage, sourceStoredDir, destinationArtifactsDir)
			.then(result => result.unmarked)
			.catch(err => {
				logger.debug("Uncopied session journals not marked", { error: toError(err).message });
				return [destinationArtifactsDir];
			});
		if (unmarked.length > 0) {
			// The mark could not be written, and the condition that makes a mark necessary is the one that stops
			// it being written: a disk with no room fails the journal copy, the transcript copy and the mark's own
			// staged write alike. Without this the tree would read complete and exact while it is short, which is
			// the loss the mark exists to report going unreported. Said at `warn`, as every copy failure beside it
			// is, and held in this process as well, so the label stands here until the tree is marked for good.
			artifactsCopyUnmarked.add(path.resolve(destinationSessionFile));
			logger.warn("Some lost session journals could not be marked", {
				destinationArtifactsDir,
				unmarked,
			});
		}
	}
}

/**
 * Copy into `destinationSessionFile`'s tree the transcripts of the session at `sourceSessionFile`'s own subtree:
 * the keys stored under it whose chain of `parentSession` headers reaches that path — its children, their
 * children, and so on. For a session that moves off a path it published nothing at, where the tree holds whatever
 * the session that owns the path stored as well: a transcript belongs to the session that wrote it, so only this
 * session's own subtree is carried, and every other key — the other session's transcript, its tool artifacts, a
 * transcript naming another parent — stays where it is.
 *
 * Each copy creates its destination or leaves it alone: a transcript another writer published there, before this
 * copy looked or while it ran, is never replaced ({@link copyTranscript}'s `createOnly`).
 *
 * A transcript another session wrote as a child of that same path cannot be told from this session's by anything
 * stored, so it is carried too; the copy replaces nothing and leaves the original, so the other session keeps its
 * own bytes either way. Failures are logged, never thrown.
 *
 * Every way a pass ends without placing one of this session's own journals marks it ({@link markUncarried}): a
 * read or publish that throws, a pass that cannot list the tree, a publish an occupied destination or a place no
 * key of the destination reaches refuses. An ancestor that changed under a publish (a title write on the root, say)
 * is only marked when `markAncestorRefusals` is set: the caller reads the chain again and retries first, and says so
 * on its last try. Not marked: a transcript whose header cannot be read (whose it is is unknown, and the next pass
 * reads it again), one this carry placed already, and a destination that holds this same journal from another
 * writer of it.
 */
async function copyOwnChildTranscripts(
	sourceSessionFile: string,
	destinationSessionFile: string,
	root: CarriedDestination,
	storage: SessionStorage,
	carried: Map<string, CarriedVersion>,
	markAncestorRefusals: boolean,
): Promise<{ status: "carried" | "gone"; ancestorRefused: boolean }> {
	const sourceDir = artifactsDirectoryFor(sourceSessionFile);
	const destinationDir = artifactsDirectoryFor(destinationSessionFile);
	if (!sourceDir || !destinationDir) return { status: "gone", ancestorRefused: false };
	if (sameSessionKey(storage, sourceDir, destinationDir)) return { status: "carried", ancestorRefused: false };
	let ancestorRefused = false;
	try {
		await storage.refresh?.({ dirs: [sourceDir] });
		const places = carriedJournalPlaces(storage, sourceDir, destinationDir);
		// Every transcript stored under the path, with the session its header names as its parent.
		const parents = new Map<string, string | undefined>();
		for (const key of places.keys()) {
			// A copy published at a previous sibling retained its original parent header.
			if (carried.has(key)) {
				parents.set(key, `${path.dirname(key)}.jsonl`);
				continue;
			}
			try {
				parents.set(key, (await probeSessionFile(key, storage, {})).header?.parentSession);
			} catch (error) {
				// One transcript this pass cannot read is one branch, not the pass: it names no parent here, so it
				// is no part of the subtree this time, and the pass after this one looks again.
				logger.warn("Failed to read the header of a transcript under a path a session left", {
					key,
					error: toError(error).message,
				});
			}
		}
		// A journal's place in the chain is its live name: an archive's children name the live journal their parent
		// was, not the archive it became.
		const liveName = (key: string) => (isArchivedSessionPath(key) ? key.slice(0, -".gz".length) : key);
		// This session's own subtree, breadth first: the children of the path, then the children of each of those.
		const own = new Set<string>();
		for (let frontier = [sourceSessionFile]; frontier.length > 0;) {
			const next: string[] = [];
			for (const [key, parent] of parents) {
				if (own.has(key) || !parent) continue;
				if (!frontier.some(file => sameSessionKey(storage, parent, file))) continue;
				own.add(key);
				next.push(liveName(key));
			}
			frontier = next;
		}
		// The root and each successful publish authorize only their direct destination children.
		const keyOf = (key: string) => (storage instanceof FileSessionStorage ? path.resolve(key) : key);
		const branches = new Map([[keyOf(sourceSessionFile), root]]);
		for (const key of own) {
			const to = places.get(key);
			const parent = parents.get(key);
			if (to === undefined || parent === undefined) continue;
			// A parent this pass could not place has marked itself, and its subtree with it.
			const destinationParent = branches.get(keyOf(parent));
			if (!destinationParent) continue;
			const hasChildren = [...parents.values()].some(
				other => other !== undefined && sameSessionKey(storage, other, liveName(key)),
			);
			try {
				const outcome = await placeCarriedTranscript(
					storage,
					key,
					to,
					carried,
					hasChildren,
					parent,
					destinationParent,
				);
				if ("placed" in outcome) {
					if (hasChildren) branches.set(keyOf(liveName(key)), outcome.placed);
					continue;
				}
				if (outcome.lost === undefined) continue;
				if (outcome.lost === "ancestor") {
					ancestorRefused = true;
					if (!markAncestorRefusals) continue;
				}
				logger.warn("A carry could not place one of a session's own nested transcripts", {
					key,
					to,
					refused: outcome.lost,
				});
				await markUncarried(storage, destinationSessionFile, path.dirname(to), key);
			} catch (error) {
				// One unreadable transcript is one branch, not the pass: the rest of the subtree is still carried,
				// and this key is retried by the pass after this one. Until then the tree is short of it and of
				// everything under it, which it says under a name of its own.
				logger.warn("Failed to carry one of a session's own nested transcripts", {
					key,
					error: toError(error).message,
				});
				await markUncarried(storage, destinationSessionFile, path.dirname(to), key);
			}
		}
		// Nothing is stored at that path any more, neither the session that holds it nor a transcript under it: its
		// owner removed the tree, so there is nothing to look at here, now or ever, and this pair retires (see
		// #carryChildrenOfUnpublishedMoves). A tree that is merely empty keeps the pair: a child of it may still
		// publish, which is why the carry runs again at all.
		const gone = places.size === 0 && !storage.existsSync(sourceSessionFile);
		return { status: gone ? "gone" : "carried", ancestorRefused };
	} catch (error) {
		logger.warn("Failed to copy a session's own nested transcripts", {
			sourceSessionFile,
			destinationSessionFile,
			error: toError(error).message,
		});
		// The pass lost what it could not list or read, which nothing names: the tree says it is short.
		await markUncarried(storage, destinationSessionFile, destinationDir, sourceDir);
		return { status: "carried", ancestorRefused };
	}
}

/**
 * Where a carry from `sourceDir` to `destinationDir` puts each journal stored under the source, live (`*.jsonl`)
 * or archived (`*.jsonl.gz`), by one spelling of the mapping: each range {@link artifactsTreeKeys} reads is listed
 * and cut at the same prefix, so a key another spelling of the directory names is never cut at this one. On file
 * storage, where every spelling names one file, each journal is taken once; on a store that keeps keys as given, two
 * keys are two journals, and two of them with one destination both go to it (the second is refused and marked, or
 * is the same journal). An archive goes to its live name: the carry publishes what it reads of it as a live journal,
 * under the same fence. Where the live journal is beside it, the live one is the session's (the collector prefers
 * it) and the archive stays.
 */
function carriedJournalPlaces(storage: SessionStorage, sourceDir: string, destinationDir: string): Map<string, string> {
	const destinationPrefix = artifactsKeyPrefix(destinationDir);
	const fileStorage = storage instanceof FileSessionStorage;
	const places = new Map<string, string>();
	const seen = new Set<string>();
	for (const pattern of ["*.jsonl", `*${ARCHIVED_SESSION_SUFFIX}`]) {
		const keys = artifactsTreeKeys(storage, sourceDir, prefix =>
			listTranscriptTree(storage, prefix, pattern).filter(key => key.startsWith(prefix)),
		);
		for (const { key, rest } of keys) {
			if (rest === "") continue;
			const identity = fileStorage ? path.resolve(key) : key;
			if (seen.has(identity)) continue;
			seen.add(identity);
			const archived = isArchivedSessionPath(rest);
			// Live journals are listed first, so the live journal beside an archive is already seen.
			if (archived && seen.has(identity.slice(0, -".gz".length))) continue;
			places.set(key, `${destinationPrefix}${archived ? rest.slice(0, -".gz".length) : rest}`);
		}
	}
	return places;
}

/**
 * Record in `destinationSessionFile`'s tree a transcript a fenced carry could not place, in `directory` under a name
 * derived from `source` ({@link markUncarriedJournal}). The carry's own destination stays free, so its next pass
 * can still publish there, and every reader of the tree reads it incomplete meanwhile. A mark that stays is stale
 * once a later pass places the transcript, as an unreadable directory's mark is: no store offers a guarded delete
 * of it, and a tree read as partial is the safe error. A mark that cannot be written is held in this process
 * instead ({@link artifactsCopyUnmarked}), as a copy's is.
 */
async function markUncarried(
	storage: SessionStorage,
	destinationSessionFile: string,
	directory: string,
	source: string,
): Promise<void> {
	const unmarked = await markUncarriedJournal(storage, directory, source).catch(err => {
		logger.debug("Uncarried session journal not marked", { source, error: toError(err).message });
		return directory;
	});
	if (unmarked === undefined) return;
	artifactsCopyUnmarked.add(path.resolve(destinationSessionFile));
	logger.warn("A transcript a carry could not place could not be marked", { source, directory, unmarked });
}

/**
 * Put the transcript at `from` at `to` for {@link copyOwnChildTranscripts}, and say what came of it: the destination
 * it placed (from which the caller descends into its children), what it lost (`lost`: `ancestor`, an ancestor
 * changed under the publish; `refused`, the destination is occupied by another journal or is no place a key of the
 * destination reaches), or nothing (nothing to place, or nothing of this session's to place).
 *
 * {@link CarriedDestination.tryPublishChild} requires a missing target or the last body this carry installed there,
 * and verifies the ancestor chain inside the same publish. When any of those conditions fails, the branch's
 * descendants stay where they are.
 *
 * No hint stands between a key something hangs from and its publish. The placed destination is not only "was there
 * something to write": it is what lets the caller descend into this key's children, so it has to come from the
 * publish that proves whose the destination is, which is why a pass over an unchanged source still republishes the
 * same bytes under the same condition. The one exception decides nothing a store would: a key with nothing under
 * it, whose source is byte for byte what this carry last read from it, is skipped whole — writing nowhere and
 * reaching nothing — which is what makes a pending pair cost a stat per leaf rather than a read of every
 * descendant.
 *
 * What the carry promises about the body it publishes: every published body is a whole-record prefix of the source
 * as the pass read it, and a source that changes after that read is caught by a later pass — the carry converges
 * through repeated passes (every flush and the close) rather than taking one consistent snapshot. Against a
 * destination another writer owns it writes nothing, by design: that transcript is not this session's to write, and
 * the tree says it is short of this session's own.
 */
async function placeCarriedTranscript(
	storage: SessionStorage,
	from: string,
	to: string,
	carried: Map<string, CarriedVersion>,
	hasChildren: boolean,
	expectedParent: string,
	destinationParent: CarriedDestination,
): Promise<{ placed: CarriedDestination } | { lost?: "ancestor" | "refused" }> {
	const owned = carried.get(to);
	let stat: { size: number; mtimeMs: number } | undefined;
	try {
		stat = storage.statSync(from);
	} catch {
		// Unreadable here: the read below applies its own rules.
	}
	// A transcript with nothing under it, whose source is byte for byte what this carry last read from it, has
	// nothing to place and nothing to reach: skipping it writes nowhere and authorises nothing, which is the only
	// reason a hint is allowed to decide anything here. A key that has children is never skipped, because reaching
	// them is what the publish below authorises, and only the store can authorise it.
	if (
		!hasChildren &&
		owned?.source !== undefined &&
		stat !== undefined &&
		owned.source.size === stat.size &&
		owned.source.mtimeMs === stat.mtimeMs
	) {
		return {};
	}
	const source = await readCarriedBody(storage, from);
	// The header discovered in the scan can be stale. Validate the bytes that will actually be published.
	if (!source) return {};
	const priorCopy = carried.get(from);
	if (priorCopy) {
		// A later carry can use the physical parent only while this is the exact copy we installed there.
		if (source.size !== priorCopy.size || source.fingerprint.digest !== priorCopy.fingerprint.digest) return {};
	} else if (!source.parentSession || !sameSessionKey(storage, source.parentSession, expectedParent)) {
		return {};
	}
	const outcome = await destinationParent.tryPublishChild(to, source, owned ?? null);
	if ("placed" in outcome) {
		carried.set(to, { size: source.size, fingerprint: source.fingerprint, journal: source.journal, source: stat });
		return outcome;
	}
	switch (outcome.refused) {
		case "ancestor":
			return { lost: "ancestor" };
		case "destination":
		case "place":
			return { lost: "refused" };
		default:
			// `journal`: the source is now another journal than the one this carry placed; `own`: the destination
			// holds this same journal from another writer of it. Neither is this session's loss.
			return {};
	}
}

/** Identity of each journal placed individually by the filesystem merge. */
type ArtifactRelocation = Map<string, fs.Stats>;

async function lstatMergeEntry(file: string): Promise<fs.Stats | undefined> {
	try {
		return await fs.promises.lstat(file);
	} catch (err) {
		if (isEnoent(err)) return undefined;
		throw err;
	}
}

/** Find the first journal the file collector would see, without following symlinks. */
async function findExistingJournal(
	dir: string,
	names: readonly string[],
): Promise<{ name: string; stat: fs.Stats } | undefined> {
	for (const name of names) {
		const stat = await lstatMergeEntry(path.join(dir, name));
		if (stat?.isFile()) return { name, stat };
	}
	return undefined;
}

/** Read only the first record, including from a compressed journal. */
async function readMoveJournalId(file: string): Promise<string | undefined> {
	let id: string | undefined;
	try {
		const stream = Bun.file(file).stream();
		const chunks = isArchivedSessionPath(file) ? stream.pipeThrough(new DecompressionStream("gzip")) : stream;
		await visitEntriesFromFileStream(
			file,
			entry => {
				if (isValidSessionHeader(entry)) id = entry.id;
				return false;
			},
			{ chunks, throwIfMissing: true, maxRecords: 1, maxBytes: 1024 * 1024 },
		);
	} catch {
		// An unreadable journal cannot establish that the destination holds the source session.
		return undefined;
	}
	return id;
}

async function ownsMoveJournal(
	source: string | undefined,
	destination: string,
	observed: fs.Stats,
	placed: fs.Stats | undefined,
): Promise<boolean> {
	if (sameTranscriptFile(placed, observed)) return true;
	if (source === undefined) return false;
	const [sourceId, destinationId] = await Promise.all([readMoveJournalId(source), readMoveJournalId(destination)]);
	return (
		sourceId !== undefined &&
		sourceId === destinationId &&
		sameTranscriptFile(observed, await lstatMergeEntry(destination))
	);
}

/** Follow directory edges owned by the source journal, including one already in the destination bucket. */
async function allowsTranscriptRecovery(
	sourceRoot: string,
	destinationRoot: string,
	from: string,
	to: string,
	relocation: ArtifactRelocation,
	recovered: readonly TranscriptPlacement[],
): Promise<boolean> {
	const placedAt = (file: string) =>
		recovered.findLast(placement => placement.to === file)?.fileIdentity ?? relocation.get(file);

	let source = path.normalize(sourceRoot);
	let destination = path.normalize(destinationRoot);
	const root = await lstatMergeEntry(destination);
	if (root && !root.isDirectory()) return false;
	const relative = path.relative(destination, path.dirname(to));
	let journalScope = true;
	for (const name of relative ? relative.split(path.sep) : []) {
		journalScope &&= !RESERVED_AGENT_IDS.includes(name.toLowerCase());
		if (journalScope) {
			const journals = [`${name}.jsonl`, `${name}${ARCHIVED_SESSION_SUFFIX}`];
			const destinationJournal = await findExistingJournal(destination, journals);
			const sourceJournal = await findExistingJournal(source, journals);
			if (destinationJournal === undefined) {
				// Parent transcripts are considered before their descendants.
				if (sourceJournal !== undefined) return false;
			} else {
				const journalFile = path.join(destination, destinationJournal.name);
				const sourceFile = sourceJournal ? path.join(source, sourceJournal.name) : undefined;
				if (!(await ownsMoveJournal(sourceFile, journalFile, destinationJournal.stat, placedAt(journalFile)))) {
					return false;
				}
			}
		}
		source = path.join(source, name);
		destination = path.join(destination, name);
		const occupant = await lstatMergeEntry(destination);
		if (occupant && !occupant.isDirectory()) return false;
	}
	if (journalScope) {
		// A live file would shadow a foreign archive even with a free .jsonl path.
		const archive = `${to}.gz`;
		const archiveStat = await lstatMergeEntry(archive);
		if (archiveStat?.isFile() && !(await ownsMoveJournal(from, archive, archiveStat, placedAt(archive))))
			return false;
	}
	return true;
}

/** Tie a copy's receipt to the bytes of the original journal without loading it whole. */
async function copiedJournalIdentity(
	from: string,
	to: string,
	original: fs.Stats | undefined,
): Promise<fs.Stats | undefined> {
	const flags = fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW ?? 0);
	await using source = await fs.promises.open(from, flags);
	await using destination = await fs.promises.open(to, flags);
	const [sourceStat, destinationStat] = await Promise.all([source.stat(), destination.stat()]);
	if (
		!sameTranscriptFile(original, sourceStat) ||
		!destinationStat.isFile() ||
		sourceStat.size !== destinationStat.size
	)
		return undefined;
	const chunkSize = 64 * 1024;
	const sourceBytes = Buffer.allocUnsafe(chunkSize);
	const destinationBytes = Buffer.allocUnsafe(chunkSize);
	for (let offset = 0; offset < sourceStat.size; offset += chunkSize) {
		const bytes = Math.min(chunkSize, sourceStat.size - offset);
		const [left, right] = await Promise.all([
			source.read(sourceBytes, 0, bytes, offset),
			destination.read(destinationBytes, 0, bytes, offset),
		]);
		if (
			left.bytesRead !== bytes ||
			right.bytesRead !== bytes ||
			!sourceBytes.subarray(0, bytes).equals(destinationBytes.subarray(0, bytes))
		)
			return undefined;
	}
	return destinationStat;
}

/**
 * Move one directory entry without replacing anything that has appeared at
 * `to` since the caller listed the destination. `link(2)` refuses an existing
 * target where `rename(2)` would silently overwrite it; where hard links are
 * unavailable an exclusive copy keeps the same guarantee. A directory rename
 * only ever replaces an empty directory, which is harmless.
 */
async function moveEntryWithoutReplacing(
	from: string,
	to: string,
	isDirectory: boolean,
	journal = false,
): Promise<fs.Stats | undefined> {
	if (isDirectory) {
		await fs.promises.rename(from, to);
		return;
	}
	if (isSpendSidecarName(from)) {
		// Its journal's move binds it again (below); one with no journal beside it names nothing.
		if (!fs.existsSync(from.slice(0, -".spend".length))) await fs.promises.unlink(from).catch(() => undefined);
		return;
	}
	// A link moves the file's change time: the journal's summary, read before, is bound again after.
	const held = heldJournalSpend(from);
	// A hard link publishes the source inode. Do not infer it later from the destination pathname.
	let placed = journal ? await lstatMergeEntry(from) : undefined;
	let copied = false;
	try {
		await fs.promises.link(from, to);
	} catch (err) {
		if (isEexist(err)) throw err;
		await fs.promises.copyFile(from, to, fs.constants.COPYFILE_EXCL);
		copied = true;
		if (journal) placed = await copiedJournalIdentity(from, to, placed);
	}
	// The destination holds another file: the source stays where it is, and so does each side's summary —
	// the source's sidecar still names the source, and nothing of this move's is bound to a foreign file.
	if (journal && !sameTranscriptFile(placed, await lstatMergeEntry(to))) return undefined;
	if (copied) {
		// A copy is a new file: it takes the summary read of the source before the copy, while the source still is
		// what that reading named.
		carrySpendSidecar(from, to, held);
		await unlinkMovedSource(from, to);
		removeSpendSidecar(from);
		return placed;
	}
	await unlinkMovedSource(from, to);
	moveSpendSidecar(from, to, held);
	return placed;
}

async function unlinkMovedSource(from: string, to: string): Promise<void> {
	try {
		await fs.promises.unlink(from);
	} catch (err) {
		// The entry has landed; a second copy left behind is not a failed move.
		if (!isEnoent(err)) logger.debug("Artifact placed but its source copy could not be removed", { from, to });
	}
}

/** What `destination` currently holds: entries by name, and the artifact ids (`<id>.<tool>.log`) already in use. */
async function destinationOccupancy(
	destination: string,
): Promise<{ occupants: Map<string, fs.Dirent>; takenIds: Set<string> }> {
	const present = await fs.promises.readdir(destination, { withFileTypes: true });
	const occupants = new Map(present.map(entry => [entry.name, entry]));
	const takenIds = new Set<string>();
	for (const entry of present) {
		const id = entry.isDirectory() ? undefined : artifactIdFromName(entry.name);
		if (id !== undefined) takenIds.add(id);
	}
	return { occupants, takenIds };
}

/**
 * A child session's journal as a store that keeps journals as keys holds it (SQL, Redis, memory), for the merge of
 * the tool directory beside it: those journals are no files on disk, and the merge moves none of them.
 */
interface StoredJournals {
	/** The key of the first journal of `names` the store holds in the directory `dir`, whatever its spelling. */
	find(dir: string, names: readonly string[]): Promise<string | undefined>;
	/** The session id the header at `key` names, if any. */
	id(key: string): Promise<string | undefined>;
}

/** {@link StoredJournals} of `storage`, for a merge whose session's journals are keys of it. */
function storedJournalsOf(storage: SessionStorage): StoredJournals {
	return {
		async find(dir, names) {
			await storage.refresh?.({ dirs: [dir] });
			for (const name of names) {
				const [key] = storage.listFilesSync(dir, name);
				if (key !== undefined) return key;
			}
			return undefined;
		},
		id: key => readSessionHeaderId(key, storage),
	};
}

/**
 * How {@link mergeDirectoryInto} treats journals: `includeTranscripts` false for a collision continuation, whose
 * fenced carry places every transcript itself; `storedJournals` set when the session's journals are keys of a store
 * rather than files, so a child's journal is looked up there.
 */
interface MergeScope {
	includeTranscripts: boolean;
	storedJournals: StoredJournals | undefined;
}

/**
 * Move `source`'s entries into `destination`, recursing into directories that
 * exist on both sides, then remove `source` once it is empty. Nothing at the
 * destination is ever replaced: an entry whose name — or, for `<id>.<tool>.log`
 * artifact files, whose id — is already taken stays at the source, as does one
 * whose move fails. A child session's directory also stays at the source if
 * this merge did not place its journal at the destination, or the destination
 * holds another session's journal of that name, on disk or as a key of the
 * store. Once moving has begun this never throws, so the caller is never left
 * with a session file rolled back away from artifacts that already moved.
 * Returns the entries left at the source, each with its reason.
 */
async function mergeDirectoryInto(
	source: string,
	destination: string,
	relocation: ArtifactRelocation,
	scope: MergeScope,
	stranded: string[] = [],
	prefix = "",
): Promise<string[]> {
	const { includeTranscripts, storedJournals } = scope;
	let { occupants, takenIds } = await destinationOccupancy(destination);
	const strandedBefore = stranded.length;
	const entries = await fs.promises.readdir(source, { withFileTypes: true });
	const journalScope = !prefix.split("/").some(name => RESERVED_AGENT_IDS.includes(name.toLowerCase()));
	const sourceFiles = new Set(entries.filter(entry => entry.isFile()).map(entry => entry.name));
	// Place each journal before deciding whether its directory can follow it.
	entries.sort((a, b) => Number(a.isDirectory()) - Number(b.isDirectory()));
	for (const entry of entries) {
		// A collision continuation's transcripts stay for its fenced carry, which places them itself. A JSONL file
		// in a reserved folder (`local://` notes) is no transcript: it moves as any artifact does.
		if (!includeTranscripts && journalScope && !entry.isDirectory() && TRANSCRIPT_ARTIFACT.test(entry.name)) {
			continue;
		}
		const from = path.join(source, entry.name);
		const to = path.join(destination, entry.name);
		const label = prefix + entry.name;
		const id = entry.isDirectory() ? undefined : artifactIdFromName(entry.name);
		try {
			// A writer can publish another `<id>.*` file while earlier entries move,
			// and a different file name slips past link(2)'s EEXIST; list again right
			// before an id-bearing move so the check is one syscall old, not the
			// whole merge. Inside the boundary: a failed listing strands this entry
			// like a failed move would, instead of aborting a merge already under way.
			const isDirectory = entry.isDirectory();
			const otherJournal = !journalScope
				? undefined
				: isArchivedSessionPath(entry.name)
					? entry.name.slice(0, -".gz".length)
					: entry.name.endsWith(".jsonl")
						? `${entry.name}.gz`
						: undefined;
			if (id !== undefined) ({ occupants, takenIds } = await destinationOccupancy(destination));
			if (isDirectory && journalScope && !RESERVED_AGENT_IDS.includes(entry.name.toLowerCase())) {
				// The export collector associates a directory with its sibling journal,
				// preferring a live file over its archive.
				const journals = [`${entry.name}.jsonl`, `${entry.name}${ARCHIVED_SESSION_SUFFIX}`];
				let owned: boolean;
				if (storedJournals) {
					// A keyed store's journals are keys, and this merge places none of them: the store moves them
					// after it, refusing a taken key, or a collision continuation's carry places them. So only a journal
					// already at the destination decides, and it must name the source journal's session.
					const destinationKey = await storedJournals.find(destination, journals);
					if (destinationKey === undefined) owned = true;
					else {
						const sourceKey = await storedJournals.find(source, journals);
						const [sourceId, destinationId] = await Promise.all([
							sourceKey === undefined ? undefined : storedJournals.id(sourceKey),
							storedJournals.id(destinationKey),
						]);
						owned = sourceId !== undefined && sourceId === destinationId;
					}
				} else {
					const sourceJournal = journals.find(name => sourceFiles.has(name));
					const destinationJournal = await findExistingJournal(destination, journals);
					// A collision continuation moves no journal here: its fenced carry places each one after the move,
					// so a source journal with nothing at its destination name still lets its directory follow. A
					// journal already at that name must be this source's own in both modes.
					owned = (sourceJournal === undefined || !includeTranscripts) && destinationJournal === undefined;
					if (destinationJournal) {
						const journalFile = path.join(destination, destinationJournal.name);
						const sourceFile = sourceJournal ? path.join(source, sourceJournal) : undefined;
						owned = await ownsMoveJournal(
							sourceFile,
							journalFile,
							destinationJournal.stat,
							relocation.get(journalFile),
						);
					}
				}
				if (!owned) {
					stranded.push(`${label} (journal did not move)`);
					continue;
				}
			} else if (entry.isFile() && otherJournal !== undefined) {
				// A live journal and its archive use the same child directory.
				const otherPath = path.join(destination, otherJournal);
				const other = await lstatMergeEntry(otherPath);
				if (other?.isFile() && !(await ownsMoveJournal(from, otherPath, other, relocation.get(otherPath)))) {
					stranded.push(`${label} (journal name taken)`);
					continue;
				}
			}
			// A writer can create a child directory after the initial listing.
			const occupant = isDirectory ? await lstatMergeEntry(to) : occupants.get(entry.name);
			if (occupant === undefined && (id === undefined || !takenIds.has(id))) {
				if (isDirectory && !includeTranscripts) {
					// A collision continuation never moves a directory whole: transcripts inside it stay for the carry.
					await fs.promises.mkdir(to);
					await mergeDirectoryInto(from, to, relocation, scope, stranded, `${label}/`);
				} else if (isDirectory) {
					try {
						await moveEntryWithoutReplacing(from, to, true);
					} catch (err) {
						if (!isFsError(err) || err.code !== "EXDEV") throw err;
						await fs.promises.mkdir(to);
						await mergeDirectoryInto(from, to, relocation, scope, stranded, `${label}/`);
					}
				} else {
					const journal = entry.isFile() && otherJournal !== undefined;
					const placed = await moveEntryWithoutReplacing(from, to, false, journal);
					if (placed) relocation.set(to, placed);
					else if (journal) stranded.push(`${label} (journal changed during move)`);
				}
			} else if (occupant?.isDirectory() && isDirectory) {
				await mergeDirectoryInto(from, to, relocation, scope, stranded, `${label}/`);
			} else {
				stranded.push(`${label} (${occupant === undefined ? "id" : "name"} taken)`);
			}
		} catch (err) {
			// ENOENT: the entry vanished under us (a writer's temp file); nothing to move.
			if (!isEnoent(err)) stranded.push(`${label} (${isFsError(err) ? err.code : String(err)})`);
		}
	}
	try {
		await fs.promises.rmdir(source);
	} catch (err) {
		// Still occupied by a collision recorded above, by an entry a writer landed
		// mid-merge, or held open (EBUSY): the directory stays behind.
		if (!isEnoent(err) && (!isEnotempty(err) || (includeTranscripts && stranded.length === strandedBefore))) {
			stranded.push(`${prefix || "."} (${isFsError(err) ? err.code : String(err)})`);
		}
	}
	return stranded;
}

/**
 * Relocate a session's artifacts directory for {@link SessionManager.moveTo}.
 *
 * The destination may already exist: a session moving back into a bucket it
 * lived in before finds its own `<id>/` there whenever a writer that captured
 * the old path — subagents adopt the parent's `ArtifactManager`, eval
 * subprocesses inherit `PI_ARTIFACTS_DIR` — kept writing after the move away.
 * Renaming onto an existing directory fails with a platform-specific code
 * (ENOTEMPTY, EEXIST, EPERM on Windows), so the fallback is decided by what is
 * there, not by the code: an existing directory is merged into.
 *
 * A name or artifact id taken on both sides is left at the source rather than
 * resolved: numeric artifact ids name tool logs within one directory, so
 * overwriting the destination copy or parking a renamed duplicate beside it
 * would each destroy or misdirect a referenced artifact. The copy already at
 * the destination keeps the id; the session's own copy stays at the source,
 * retained on disk under the path the header's `previousSessionFiles` records
 * but not reachable through `artifact://` — two writers that shared one id
 * space cannot both be.
 */
async function relocateArtifactsDirectory(
	source: string,
	destination: string,
	relocation: ArtifactRelocation,
	scope: MergeScope,
): Promise<"renamed" | "merged"> {
	if (!scope.includeTranscripts) {
		await fs.promises.mkdir(destination, { recursive: true });
		const [origin, occupant] = await Promise.all([fs.promises.lstat(source), fs.promises.lstat(destination)]);
		if (!origin.isDirectory() || !occupant.isDirectory()) throw new Error("Cannot merge symlinked session artifacts");
		const stranded = await mergeDirectoryInto(source, destination, relocation, scope);
		if (stranded.length) logger.warn("Session artifacts stayed at the source", { source, destination, stranded });
		return "merged";
	}
	try {
		await fs.promises.rename(source, destination);
		return "renamed";
	} catch (err) {
		// lstat on both sides: a symlink is never merged through, whichever end it
		// is on — the destination's target is not this session's directory, and a
		// symlinked source would have its target's contents moved out from under
		// it. Only a real directory on each side is a merge.
		const [occupant, origin] = await Promise.all([
			fs.promises.lstat(destination).catch((statErr: unknown) => {
				if (isEnoent(statErr)) return null;
				throw err;
			}),
			fs.promises.lstat(source),
		]);
		if (occupant === null && origin.isDirectory() && isFsError(err) && err.code === "EXDEV") {
			await fs.promises.mkdir(destination);
		} else if (occupant === null || !occupant.isDirectory() || !origin.isDirectory()) {
			throw err;
		}
	}
	const stranded = await mergeDirectoryInto(source, destination, relocation, scope);
	if (stranded.length > 0) {
		logger.warn("Merged session artifacts into an existing directory; some entries left at source", {
			source,
			destination,
			stranded,
		});
	} else {
		logger.info("Merged session artifacts into an existing directory", { source, destination });
	}
	return "merged";
}

/**
 * Resolve a breadcrumb's recorded session file to its interactive root. Subagent
 * (and other artifact) sessions live inside a parent session's artifacts dir —
 * `<parent>.jsonl` strips its suffix to `<parent>/`, and a child writes
 * `<parent>/<agentId>.jsonl`. A breadcrumb that points at such a child — a
 * pre-fix poisoned crumb left by a subagent that opened in the parent's TTY, or
 * any nested artifact — must resolve back up to the top-level session so
 * `--continue` resumes the real conversation instead of a subagent transcript.
 */
async function resolveBreadcrumbToInteractiveRoot(sessionFile: string, storage: SessionStorage): Promise<string> {
	let current = path.resolve(sessionFile);
	// Walk up while the containing dir is itself a session's artifacts dir
	// (`<dir>.jsonl` is held by the storage). Capped to defend against
	// pathological layouts. Asked asynchronously: a key-indexed store reads a
	// path it has not loaded (the parent of a top-level session lies outside
	// its directory) by its key.
	for (let depth = 0; depth < 8; depth++) {
		const parentSessionFile = `${path.dirname(current)}.jsonl`;
		if (!(await storage.exists(parentSessionFile))) return current;
		current = parentSessionFile;
	}
	return current;
}

/** Complete incomplete assistant usage in loaded history; returns how many messages were repaired. */
function normalizeLoadedUsage(entries: SessionEntry[]): number {
	let repaired = 0;
	for (const entry of entries) {
		if (entry.type === "message" && entry.message.role === "assistant" && normalizeAssistantUsage(entry.message)) {
			repaired++;
		}
	}
	return repaired;
}

/** Report the assistant messages a load completed the usage of. */
function warnRepairedUsage(count: number): void {
	if (count > 0) logger.warn("Loaded assistant messages with incomplete usage", { count });
}

/**
 * Zero the monetary attribution on one usage record in place, leaving token
 * counts untouched. Cost, credit meters, and premium-request counts describe
 * billing; forks that must not inherit spend (see {@link SessionManager.forkFrom}
 * `resetInheritedCost`) drop them while keeping the tokens compaction relies on.
 */
function resetUsageCost(usage: Usage | undefined): void {
	if (!usage) return;
	usage.cost = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 };
	usage.credits = undefined;
	usage.premiumRequests = undefined;
}

/** Clear child billing kept in task results without discarding their token counts. */
function resetTaskResultBilling(details: unknown): void {
	if (!isTaskToolDetails(details)) return;
	resetUsageCost(taskUsageFrom(details));
	for (const result of details.results) {
		if (result === null || typeof result !== "object") continue;
		resetUsageCost(taskUsageFrom(result));
		resetNestedTaskBilling(result.extractedToolData);
	}
	const progress = details.progress;
	if (Array.isArray(progress)) {
		for (const item of progress) {
			if (item === null || typeof item !== "object") continue;
			if (typeof item.cost === "number") item.cost = 0;
			resetTaskResultBilling(item.inflightTaskDetails);
			resetNestedTaskBilling(item.extractedToolData);
		}
	}
}

/** Recurse only through task snapshots extracted from the task subprocess tool. */
function resetNestedTaskBilling(extractedToolData: Record<string, unknown[]> | undefined): void {
	const tasks = extractedToolData?.task;
	if (!Array.isArray(tasks)) return;
	for (const task of tasks) resetTaskResultBilling(task);
}

function isAssistantEntry(entry: SessionEntry): boolean {
	return entry.type === "message" && entry.message.role === "assistant";
}

/** Whether a record read back from a session file is shaped like a session entry (not a header). */
function isAppendedEntry(record: unknown): record is SessionEntry {
	return (
		typeof record === "object" &&
		record !== null &&
		"type" in record &&
		typeof record.type === "string" &&
		record.type !== "session" &&
		"id" in record &&
		typeof record.id === "string"
	);
}

function isDraftOnlyMetadataEntry(entry: SessionEntry): boolean {
	// Startup-recorded selector state that does not survive as user intent
	// once the draft is cleared. `mode_change` covers the `plan.defaultOnStartup`
	// path (interactive-mode.ts enters plan mode before draft restoration) and
	// `/plan` toggles that leave the session otherwise empty, and the session
	// activation every process start records; entries carrying real
	// conversation state — messages, compactions, branch summaries, other
	// custom/custom_message, session_init, labels, title/tool selection — never
	// reach this branch and always keep the file resumable.
	switch (entry.type) {
		case "model_change":
		case "thinking_level_change":
		case "service_tier_change":
		case "mode_change":
		case "credential_pin":
			return true;
		case "custom":
			// A process start or session switch (`--restore` boundary), not conversation state.
			return entry.customType === SESSION_ACTIVATION_CUSTOM_TYPE;
		default:
			return false;
	}
}

/**
 * Whether {@link SessionManager.createBranchedSession} leaves `entry` out of its copy: a label, which the copy
 * re-creates under a new id, or a pending Hindsight record of either retain mode, which stays with the source.
 */
function isLeftOutOfBranchCopy(entry: SessionEntry): boolean {
	return (
		entry.type === "label" ||
		(entry.type === "custom" &&
			(entry.customType === HINDSIGHT_RETAIN_PENDING_ENTRY_TYPE ||
				entry.customType === HINDSIGHT_APPEND_PENDING_ENTRY_TYPE))
	);
}

function orderedByTimestamp(a: SessionTreeNode, b: SessionTreeNode): number {
	return new Date(a.entry.timestamp).getTime() - new Date(b.entry.timestamp).getTime();
}

/**
 * The most recent model role on `branch`, or undefined when no model change
 * was recorded. `skipEphemeral` passes over temporary switches (retry fallback
 * hops, prewalk, context promotion), returning the role last assigned.
 */
export function lastModelChangeRole(
	branch: readonly SessionEntry[],
	options?: { skipEphemeral?: boolean },
): string | undefined {
	for (let index = branch.length - 1; index >= 0; index--) {
		const entry = branch[index];
		if (entry.type !== "model_change") continue;
		const role = entry.role ?? "default";
		if (options?.skipEphemeral && (role === EPHEMERAL_MODEL_CHANGE_ROLE || role === PREWALK_MODEL_CHANGE_ROLE)) {
			continue;
		}
		return role;
	}
	return undefined;
}

/**
 * The newest of `entries` that {@link movesConversation}, when `branch` ends at it: where the
 * conversation stands. `undefined` when there is none, or the branch sits on an older entry or another branch.
 */
export function conversationTip(
	entries: readonly SessionEntry[],
	branch: readonly SessionEntry[],
): SessionEntry | undefined {
	const branchTip = branch.findLast(movesConversation);
	return branchTip && branchTip === entries.findLast(movesConversation) ? branchTip : undefined;
}

/**
 * The id of the newest entry of `path` that a copy of the path ({@link SessionManager.createBranchedSession}) keeps
 * under its own id, `undefined` when there is none: the copy re-creates every label under a new id and leaves the
 * pending Hindsight records out, so a record or event that names where a branch stands for a copy to find names
 * this entry.
 */
export function newestCopiedEntryId(path: readonly SessionEntry[]): string | undefined {
	return path.findLast(entry => !isLeftOutOfBranchCopy(entry))?.id;
}

/**
 * Maintains the derived views over a session's entry list: id lookup, the
 * parent→children adjacency, the resolved label map, the active leaf, and the
 * running usage totals. Kept in lockstep with the manager's `#entries` so reads
 * stay O(1)/O(children) instead of rescanning the whole journal. Also backs
 * the main thread's read-only view of a worker-homed session's entries. The
 * index of a session read from a compaction's cut on is fenced
 * ({@link PathFence}): a path walk that reaches the entries before the cut
 * throws instead of ending there.
 */
export class SessionEntryIndex {
	#entriesById = new Map<string, SessionEntry>();
	#children = new Map<string | null, SessionEntry[]>();
	#labels = new Map<string, string>();
	#leaf: string | null = null;
	#fence: PathFence | undefined;
	#usage = emptyUsageStatistics();
	/** The origins whose usage {@link #usage} counted ({@link addEntryUsage}). */
	#usageOrigins: Record<string, true> = {};
	// Branch memo: getBranch() walks leaf-to-root per call (array + Set +
	// reverse) on per-frame/per-turn paths. The branch only changes on
	// insert/rebuild/setLeaf, so cache the array keyed on (leaf, generation).
	// An insert that extends the current leaf appends to the memo in place
	// (O(1)) instead of discarding it. `branchView()` hands the memo out
	// read-only and live: it grows when such an insert lands, while a leaf
	// change or rebuild starts a fresh array (the old one is never mutated).
	#generation = 0;
	#branchCache: { leaf: string | null | undefined; generation: number; branch: SessionEntry[] } | undefined;
	/**
	 * The branch view from a cut on ({@link branchViewFrom}), and what it was taken at: the branch view, the cut's start
	 * on it, the compactions the cut comes from and the entries' body revision. An insert that extends the branch memo
	 * extends this view in the same step; it is dropped with the branch memo.
	 */
	#fromCut:
		| {
				branch: readonly SessionEntry[];
				start: number;
				compactions: ReadCompactions["distinct"];
				revision: number;
				view: SessionEntry[];
		  }
		| undefined;

	/** Empty the index, its fence too. */
	clear(): void {
		this.#entriesById.clear();
		this.#children.clear();
		this.#labels.clear();
		this.#leaf = null;
		this.#usage = emptyUsageStatistics();
		this.#usageOrigins = {};
		this.#fence = undefined;
		this.#generation++;
		this.#branchCache = undefined;
		this.#fromCut = undefined;
	}

	/**
	 * Index `entries` afresh, fenced by `fence`. Throws {@link SessionHistoryNotLoadedError} for a fenced index rebuilt
	 * without a fence: its walks would end at the cut. {@link clear} first drops the fence, once the entries before the
	 * cut are among `entries`.
	 */
	rebuild(entries: readonly SessionEntry[], fence?: PathFence): void {
		if (this.#fence && !fence) {
			throw new SessionHistoryNotLoadedError("rebuild the entry index without its fence at the cut");
		}
		this.clear();
		this.#fence = fence;
		for (const entry of entries) this.insert(entry);
		this.settleLeaf(entries);
	}

	/** Fence the index's path walks at the cut of a session read from a compaction's cut on ({@link PathFence}). */
	setFence(fence: PathFence): void {
		this.#fence = fence;
		this.#generation++;
		this.#branchCache = undefined;
		this.#fromCut = undefined;
	}

	/** The fence path walks meet, while the session is read from a compaction's cut on. */
	fence(): PathFence | undefined {
		return this.#fence;
	}

	/**
	 * Finish inserting `entries`, all of them, one by one: a captured late-usage
	 * leaf can dangle after its target was rolled back or rewritten away.
	 */
	settleLeaf(entries: readonly SessionEntry[]): void {
		if (this.#leaf !== null && !this.#entriesById.has(this.#leaf)) this.setLeaf(lastSelfSelectedLeafId(entries));
	}

	insert(entry: SessionEntry): void {
		const previousLeaf = this.#leaf;
		const isNew = !this.#entriesById.has(entry.id);
		this.#entriesById.set(entry.id, entry);
		// Late usage is physically last but replays to the active leaf captured at append time.
		const nextLeaf = sessionEntryLeafId(entry);
		this.#leaf = nextLeaf;
		this.#generation++;
		const cache = this.#branchCache;
		if (
			isNew &&
			nextLeaf === entry.id &&
			cache !== undefined &&
			cache.generation === this.#generation - 1 &&
			cache.leaf === previousLeaf &&
			entry.parentId === previousLeaf &&
			entry.parentId !== null
		) {
			cache.branch.push(entry);
			// The part from the cut a reader holds grows in the same step, as the branch view it is part of does.
			if (this.#fromCut?.branch === cache.branch) this.#fromCut.view.push(entry);
			cache.leaf = entry.id;
			cache.generation = this.#generation;
		} else {
			this.#branchCache = undefined;
			this.#fromCut = undefined;
		}

		const bucket = this.#children.get(entry.parentId);
		if (bucket) bucket.push(entry);
		else this.#children.set(entry.parentId, [entry]);

		if (entry.type === "label") {
			if (entry.label) this.#labels.set(entry.targetId, entry.label);
			else this.#labels.delete(entry.targetId);
		}

		addEntryUsage(this.#usage, entry, this.#usageOrigins);
	}

	has(id: string): boolean {
		return this.#entriesById.has(id);
	}

	get(id: string): SessionEntry | undefined {
		return this.#entriesById.get(id);
	}

	/**
	 * The live id→entry map. Read-only for callers (lookups + `generateId`
	 * collision checks); never mutate it directly — go through `insert`/`rebuild`.
	 */
	entriesById(): Map<string, SessionEntry> {
		return this.#entriesById;
	}

	leafId(): string | null {
		return this.#leaf;
	}

	leafEntry(): SessionEntry | undefined {
		return this.#leaf ? this.#entriesById.get(this.#leaf) : undefined;
	}

	setLeaf(id: string | null): void {
		if (this.#leaf === id) return;
		this.#leaf = id;
		this.#generation++;
		this.#branchCache = undefined;
		this.#fromCut = undefined;
	}

	/**
	 * Stop extending the issued branch view in place: the next insert starts a
	 * fresh memo. For inserts whose leaf move is undone right after, which must
	 * not grow a view held by callers.
	 */
	detachBranchView(): void {
		this.#branchCache = undefined;
		this.#fromCut = undefined;
	}

	childrenOf(parentId: string): SessionEntry[] {
		return [...(this.#children.get(parentId) ?? [])];
	}

	labelFor(id: string): string | undefined {
		return this.#labels.get(id);
	}

	labelsInEffect(): IterableIterator<[string, string]> {
		return this.#labels.entries();
	}

	/**
	 * Set the labels as `entries`, in their order, give them: a target's later label wins, as a load of the file
	 * gives them. For entries another writer's records placed among this manager's own, which `insert` met in
	 * another order.
	 */
	relabel(entries: readonly SessionEntry[]): void {
		this.#labels.clear();
		for (const entry of entries) {
			if (entry.type !== "label") continue;
			if (entry.label) this.#labels.set(entry.targetId, entry.label);
			else this.#labels.delete(entry.targetId);
		}
	}

	usageSnapshot(): UsageStatistics {
		return { ...this.#usage };
	}

	pathTo(id: string | null | undefined = this.#leaf, fenced = true): SessionEntry[] {
		if (fenced && this.#fence && id && !this.#entriesById.has(id)) {
			this.#fence.crossed({ id, parentId: null } as SessionEntry);
		}
		// The memoized default-leaf branch stays private — callers may
		// sort/reverse/splice the result (the return type is SessionEntry[]),
		// so hand out a copy. Explicit fromId walks (rare) bypass the cache.
		if (id === undefined || id === this.#leaf) return this.branchView(fenced).slice();
		return this.#walk(id, fenced);
	}

	/** Internal folds can read the loaded suffix without claiming it is a whole branch. */
	branchView(fenced = true): readonly SessionEntry[] {
		if (fenced && this.#fence) this.#walk(this.#leaf);
		const cache = this.#branchCache;
		if (cache !== undefined && cache.generation === this.#generation) return cache.branch;
		const leaf = this.#leaf ? this.#entriesById.get(this.#leaf) : undefined;
		const branch = leaf ? branchPath(leaf, this.#entriesById) : [];
		this.#branchCache = { leaf: this.#leaf, generation: this.#generation, branch };
		return branch;
	}

	/**
	 * `branchView(false)` from `start`, the cut `compactions` give on it, to the leaf. The same array while the branch
	 * view, `start`, `compactions` and `revision` (the entries' body revision) hold; an insert that extends the branch
	 * view grows it at its end in the same step, so a holder sees what a holder of `branchView()` sees. A change of any
	 * of them gives a new array, and an array handed out changes only by that growth. Read-only for callers, as
	 * `branchView()`'s.
	 */
	branchViewFrom(start: number, compactions: ReadCompactions, revision: number): readonly SessionEntry[] {
		const branch = this.branchView(false);
		const memo = this.#fromCut;
		if (
			memo?.branch === branch &&
			memo.start === start &&
			memo.revision === revision &&
			memo.compactions.length === compactions.distinct.length &&
			memo.compactions.every((compaction, index) => compaction === compactions.distinct[index])
		) {
			return memo.view;
		}
		const view = branch.slice(start);
		this.#fromCut = { branch, start, compactions: compactions.distinct, revision, view };
		return view;
	}

	#walk(leaf: string | null, fenced = true): SessionEntry[] {
		// Per-path visited set (in branchPath): a corrupt cyclic parentId chain must stop at
		// the FIRST repeated id (a bare depth cap of `size` still duplicates
		// entries when unrelated entries inflate the index — e.g. a self-cycle
		// plus one unrelated entry yields [entry, entry]).
		const cursor = leaf ? this.#entriesById.get(leaf) : undefined;
		return cursor ? branchPath(cursor, this.#entriesById, fenced ? this.#fence : undefined) : [];
	}

	tree(entries: readonly SessionEntry[]): SessionTreeNode[] {
		const nodes = new Map<string, SessionTreeNode>();
		const roots: SessionTreeNode[] = [];

		for (const entry of entries) {
			nodes.set(entry.id, { entry, children: [], label: this.#labels.get(entry.id) });
		}

		for (const entry of entries) {
			const node = nodes.get(entry.id)!;
			const parentId = entry.parentId;
			if (parentId === null || parentId === entry.id) {
				roots.push(node);
				continue;
			}

			const parent = nodes.get(parentId);
			if (parent) parent.children.push(node);
			else roots.push(node);
		}

		const stack = [...roots];
		while (stack.length > 0) {
			const node = stack.pop()!;
			node.children.sort(orderedByTimestamp);
			stack.push(...node.children);
		}

		return roots;
	}
}

/**
 * The outcome of {@link SessionManager.appendCustomEntriesToFile}: "appended", "no-records" (the
 * session holds none of the entries the caller named), or "refused" (another live process owns the
 * session, or the path now holds another session).
 */
export type CustomEntriesAppend = "appended" | "no-records" | "refused";

/**
 * What {@link SessionManager.persistenceView} says of the session file, from the store's own loaded view and with no
 * store read:
 * - `"confirmed"`: the store acknowledged a copy of the file (a later write still in flight does not undo that);
 * - `"pending"`: the loaded view holds the file, but the store has not acknowledged it: its first write is still in
 *   flight, or the store cannot vouch for its writes;
 * - `"absent"`: the loaded view holds no copy of the file, or the manager has no file (an in-memory session);
 * - `"unknown"`: the store holds no loaded view of the file, as after a close let go of a file outside the
 *   directories the store loaded. It never means absent.
 */
export type SessionPersistenceView = "confirmed" | "pending" | "absent" | "unknown";

export type ReadonlySessionManager = Pick<
	SessionManager,
	| "getCwd"
	| "getRecordedCwd"
	| "getSessionDir"
	| "getSessionId"
	| "getSessionFile"
	| "getSessionName"
	| "getArtifactsDir"
	| "ensureOnDisk"
	| "getArtifactManager"
	| "allocateArtifactPath"
	| "saveArtifact"
	| "getArtifactPath"
	| "getLeafId"
	| "getLeafEntry"
	| "getEntry"
	| "getLabel"
	| "getBranch"
	| "getHeader"
	| "getEntries"
	| "getTree"
	| "getUsageStatistics"
	| "readReducer"
	| "isHistoryLoaded"
	| "loadHistory"
	| "putBlob"
	| "putBlobSync"
>;

/**
 * A store-mask epoch: one number per `SessionStoreMask` snapshot object, from one monotonic process-wide sequence that
 * never reuses a number, and {@link STORE_MASK_OFF_EPOCH} while masking is off. Line, patch-record and record build
 * epochs therefore compare across every manager of a process, and `restoreState` carries them into another manager
 * soundly. They are never serialized, so a loaded line or record has none.
 */
type StoreMaskEpoch = number;

/** Masking off: a fixed epoch outside the snapshot sequence. */
const STORE_MASK_OFF_EPOCH: StoreMaskEpoch = 0;
const storeMaskEpochs = new WeakMap<SessionStoreMask, StoreMaskEpoch>();
let lastStoreMaskEpoch: StoreMaskEpoch = STORE_MASK_OFF_EPOCH;

/** The epoch of `mask`, numbered the first time a write or a build uses it; a collected snapshot frees no number. */
function storeMaskEpoch(mask: SessionStoreMask | null): StoreMaskEpoch {
	if (mask === null) return STORE_MASK_OFF_EPOCH;
	let epoch = storeMaskEpochs.get(mask);
	if (epoch === undefined) {
		epoch = ++lastStoreMaskEpoch;
		storeMaskEpochs.set(mask, epoch);
	}
	return epoch;
}

/**
 * Mutable provenance cell shared by a manager, its snapshots, and its handover clones for one journal.
 * Whole-journal writes/relocations and in-place patches advance its revisions and active counters before
 * storage or shared entry objects can change.
 */
interface JournalProvenance {
	nextRevision: number;
	wholeRevision: number;
	patchRevision: number;
	activeWholeWrites: number;
	activePatches: number;
	readonly entryPatches: WeakMap<object, { revision: number; active: number }>;
}

function createJournalProvenance(): JournalProvenance {
	return {
		nextRevision: 0,
		wholeRevision: 0,
		patchRevision: 0,
		activeWholeWrites: 0,
		activePatches: 0,
		entryPatches: new WeakMap(),
	};
}

/** Per-entry write/classification epoch and the journal provenance revision at which it was established. */
interface EntryMaskProvenance {
	readonly epoch: StoreMaskEpoch;
	readonly wholeRevision: number;
	/**
	 * This manager's own whole-journal write that was still unsettled when a compaction's record was built. Its
	 * refreshing publish moves the record to the refreshed revision (keeping `epoch`); any other outcome leaves it stale.
	 */
	readonly pendingWholeToken?: WholeWriteToken;
}

/** Active whole-journal write or relocation token on a shared {@link JournalProvenance} cell. */
interface WholeWriteToken {
	readonly cell: JournalProvenance;
	readonly wholeRevisionAtStart: number;
	publishedRevision: number | undefined;
	readonly preWriteValid: boolean;
	readonly patchRevisionAtStart: number;
	/** The mask epoch of the body this token writes, once serialized; a relocation writes no body. */
	bodyEpoch: StoreMaskEpoch | undefined;
	/**
	 * The entries changed in place, and which change of each, that the body this token writes carries (see
	 * `SessionManager`'s local-change map). A body that lands clears exactly these, so a change made while it was
	 * written, which it does not carry, stays this manager's own.
	 */
	localChanges: Map<string, { seq: number; line: string }> | undefined;
	reconciledDebt: OpenedForkDebt | undefined;
	settled: boolean;
}

interface LocalEntryChange {
	seq: number;
	before: SessionEntry;
}

interface LocalPatchChanges {
	readonly record: SessionEntry;
	readonly revisions: ReadonlyMap<string, number>;
	readonly patches: readonly StoredEntryPatch[];
}

/** Active in-place patch token on a shared {@link JournalProvenance} cell. */
interface PatchWriteToken {
	readonly cell: JournalProvenance;
	readonly revision: number;
	readonly prePatchJournalValid: boolean;
	readonly wholeRevisionAtStart: number;
	readonly validTargets: ReadonlySet<object>;
	readonly targets: readonly object[];
	/** An own complete publish that began after this patch refreshed provenance while it was active. */
	refreshed: boolean;
	settled: boolean;
}

interface PatchedEntryMask {
	readonly changed: boolean;
	readonly restoredProvenance?: boolean;
	readonly records: SessionEntry[];
}

/** Options of a switch or reread of the session file (see `SessionManager#setSessionFile`). */
type SetSessionFileOptions = Pick<TranscriptLoadOptions, "throwIfMissing" | "preloaded"> & {
	expectedSessionId?: string;
	newSession?: NewSessionOptions;
	keepClaim?: boolean;
	/**
	 * A reread of the session the manager holds under its live claim (same journal and id): the started mark stays
	 * when the load adopts that id with the claim kept.
	 */
	rereadsOwn?: boolean;
	/**
	 * Set by `#open`, which waited for the file's pending {@link appendCustomEntriesToFile} writes before its
	 * load, or, for that writer's own load, must not: the load then does not wait for them.
	 */
	appendsAwaited?: boolean;
	/**
	 * The lease {@link setSessionFile} took before it loaded the file: adopted with the id, in one step, and
	 * marked `adopted`; {@link setSessionFile} releases it otherwise.
	 */
	claimed?: {
		sessionId: string;
		release: (() => void) | null;
		holder: SessionClaimHolder | undefined;
		adopted: boolean;
	};
	/**
	 * Set to the session the switch leaves, read once the drain and the claim release are over (see
	 * {@link setSessionFile}): a write the drain runs, or a lease loss while the claim waited, can move the
	 * session to a sibling, and that sibling is the session left.
	 */
	switched?: { left?: { id: string; file: string } };
	/**
	 * {@link open}'s choice of workspace: the cwd of the header it probed, and the session dir
	 * and launch cwd it chose from. A transcript replaced since records its own, which then chooses.
	 */
	opened?: { probedCwd: string | undefined; sessionDir: string | undefined; initialCwd: string | undefined };
	/** Refuse a resume record this build refuses before adoption ({@link setSessionFile}'s `admit`). */
	admit?: boolean;
};

export interface SessionManagerStateSnapshot {
	cwd: string;
	sessionDir: string;
	sessionId: string;
	sessionName: string | undefined;
	titleSource: SessionTitleSource | undefined;
	sessionFile: string | undefined;
	expectedDiskSize: number | null;
	/** The journal a recovery could not read, which `expectedDiskSize` therefore does not describe. */
	unreadJournal: JournalKey | undefined;
	/**
	 * The read this manager adopted at `sessionFile` and the leaf it gave, while a claim still owed that read its check
	 * (`#claimRecheck`): a state restored before the check ran owes it again.
	 */
	claimRecheck?: {
		leaf: string | null;
		read: Pick<LoadedTranscript, "sourceSize" | "revision" | "proof"> & { file: string };
	};
	forkDebts: readonly OpenedForkDebt[];
	forkBases: ForkBaseStore;
	/** Whether the first debt's read completed and its result awaits publication. */
	forkTakenIn: boolean;
	localEntryChanges: Array<[string, LocalEntryChange]>;
	titleUpdatedAt: string;
	hasTitleSlot: boolean;
	onDisk: boolean;
	needsRewrite: boolean;
	/** Entries and bytes the session file durably held, when that was known exactly, with where a read measured them. */
	durable: { count: number; size: number; readEnd: DurableFrontier["readEnd"] } | undefined;
	draftOnlySessionCleanupArmed: boolean;
	fallbackRuntimeOnly: boolean;
	/** Stashed sibling family candidate; moveTo drops it, so a rollback must restore it. */
	taskSiblingCandidate: string | undefined;
	header: SessionHeader;
	entries: SessionEntry[];
	/**
	 * The active leaf, which a replay of `entries` does not always give: a leaf moved back with `branch()`, or one
	 * that entries another writer appended now follow (see `#adoptForeignEntries`).
	 */
	leafId: string | null;
	storedLines: ReadonlyMap<string, StoredSessionLine>;
	provenance: JournalProvenance;
	/** The journal a compaction summary's link names ({@link SessionManager.getJournal}). */
	journal: Journal;
	provenanceWholeRevision: number;
	provenancePatchRevision: number;
	provenanceInvalid: boolean;
	lineMaskEpochs: ReadonlyMap<SessionEntry, EntryMaskProvenance | undefined>;
	recordMaskEpochs: ReadonlyMap<SessionEntry, EntryMaskProvenance | undefined>;
	patchMasks: ReadonlyMap<SessionEntry, PatchedEntryMask | undefined>;
	untrustedEntries: ReadonlySet<SessionEntry>;
	acceptedEntryPatchRevisions: ReadonlyMap<SessionEntry, number>;
	oversizedLines: ReadonlySet<string>;
	/** The store the cold ones among `entries` were written to; shared with the manager that captured them. */
	coldStore: ColdEntryStore | undefined;
	/** The model the cut was last computed for, which the agent's context was built for. */
	coldCutModel: Model | undefined;
	/** What the entries before the cut give a session read from its newest compaction on (see `#history`). */
	history: SessionHistory | undefined;
	/**
	 * The sessions the manager had left ({@link SessionManager.getLeftSessions}). {@link SessionManager.restoreState}
	 * puts them back, so a transition that rolls back leaves no session in that history. Absent, the manager keeps its
	 * own: a clone left none of the sessions its source left.
	 */
	leftSessions?: ReadonlyMap<string, { id: string; mark: number }>;
}

/** {@link SessionManager.coldStoreStats}: how much of the session lives in its cold entry store. */
export interface ColdStoreStats {
	/** Entries whose large values are read from the store on access. */
	coldEntries: number;
	/** Bytes of records in the store. */
	storeBytes: number;
	/** Records read back to serve a field read. */
	materializations: number;
	/** Cold entries made whole again. */
	hydrations: number;
	/**
	 * Whether the store keeps new records compressed in memory: no store file
	 * could be made under `os.tmpdir()`, or a write to it failed.
	 */
	storeInMemory: boolean;
	/** Bytes of the compressed blocks of records the store keeps in memory. */
	compressedBytes: number;
}

/** Options of {@link SessionManager.buildSessionContext}. */
export interface SessionContextBuildOptions extends BuildSessionContextOptions {
	/**
	 * The build only measures the context (`model`'s, for a fit check) and does
	 * not become the agent's context: it adopts no model and moves no cut, so
	 * every entry stays cold or whole as it is, and a cold one is read through
	 * its accessors.
	 */
	measureOnly?: boolean;
}

/** A session file streamed into memory, its older entries cold; see `SessionManager.#loadTranscript`. */
interface LoadedTranscript extends SessionFileVisit {
	/** `undefined` when the file holds no entries (or is missing). */
	header: SessionHeader | undefined;
	entries: SessionEntry[];
	index: SessionEntryIndex;
	coldStore: ColdEntryStore | undefined;
	/** Whether a migration changed the entries, so the file needs a rewrite. */
	migrated: boolean;
	/** Whether stale replay metadata was stripped from an assistant entry. */
	sanitized: boolean;
	/** Assistant messages whose incomplete usage was completed. */
	repairedUsage: number;
	/** Ids of the entries whose line, as read, holds {@link TRANSCRIPT_READ_CAP} bytes or more. */
	oversizedLines: Set<string>;
	/** Set by a read from a compaction's cut on ({@link SessionManager.#loadTranscriptTail}): what lies before the cut. */
	history?: SessionHistory;
	/**
	 * Set by a read on a storage that names its revisions (file storage): the revision of the session that read was
	 * of ({@link SessionStorageStat.revision}), which the path must still hold when the session is adopted. A read from
	 * a compaction's cut names it with its bytes; a whole read is bound to the revision its path's stat names right
	 * before and right after it, and to none where those two differ.
	 */
	revision?: string;
	/**
	 * What tells whether a storage that names no revision (SQL, Redis and memory storage) still holds the snapshot
	 * read, where the read took it ({@link sessionSnapshotHolds}): which the session is read again against when it is
	 * adopted. On a storage that names revisions a read takes it only where its path's stat named none, or where it
	 * is a whole read made again after a read whose revision moved (`prove: "again"`, {@link TranscriptLoadOptions}).
	 */
	proof?: SessionSnapshotProof;
}

/**
 * A read a manager adopts, as {@link SessionManager}'s check that the store still holds it takes it: the size read
 * (`null` for a path that held no session), and the revision or the proof that names what was read.
 */
type AdoptedRead = Pick<LoadedTranscript, "sourceSize" | "revision" | "proof">;

/** Plain strings describe integrity failures found while validating stored ranges. */
type MemoryReducerFallbackCause =
	| string
	| SessionHistoryNotLoadedError
	| { kind: "admission" | "capability" | "byte-limit"; reason: string };

/**
 * A deferred reader's open-time leaf and tail; cold entries stay cold until the operation needs them, and each warm
 * one is a copy of what the capture's projection gives ({@link SessionManager.captureReducerBranch}).
 */
export interface SessionReducerBranchSnapshot {
	readonly history: SessionHistory | undefined;
	readonly provenance: JournalProvenance;
	readonly wholeRevision: number | undefined;
	readonly leafId: string | null;
	readonly tail: readonly SessionEntry[];
}

/**
 * Where a manager that read its session from a compaction's cut on (`SessionManager.#loadTranscriptTail`) reads the
 * entries before the cut ({@link SessionManager.loadHistory}), and what it checks them against. The entries before
 * the cut are fenced off until then: no reader gets them from the compaction's resume record.
 */
interface SessionHistory {
	/** The session file the entries were read from, and the id its header holds. */
	readonly file: string;
	readonly sessionId: string;
	/** Byte offset of the line of the cut's first entry: the entries before the cut are the bytes before it. */
	readonly cutOffset: number;
	/** The cut's first entry: the first entry the compaction's context keeps, or the compaction itself. */
	readonly cutEntry: { readonly id: string; readonly parentId: string | null };
	/** The compaction the read stopped at. */
	readonly compactionId: string;
	/** Structurally checked at the byte-window read; declarations are checked before reducer use. */
	readonly record: ResumeRecord;
	/** Entries before the cut, by the resume record: the normal bounded prefix must have this count. */
	readonly entryCount: number;
	/** Whether `id` may be the id of an entry before the cut: the record's id set. */
	readonly mayHoldId: (id: string) => boolean;
	/** Immutable evidence of the successful open window; appends never extend it. */
	readonly basis: {
		readonly from: number;
		readonly end: number;
		readonly sha256: string;
		readonly header: SessionHeader;
	};
	/**
	 * How the full load of the whole session, of its size at the open and from this storage, takes a record whose line
	 * starts with a byte-order mark ({@link fullLoadMarkedRecords}): the entries before the cut are read as that load
	 * reads them, whatever the size of their prefix.
	 */
	readonly markedRecords: MarkedRecords;
	/** A foreign append changed entries before this cut. Loading the prefix discards this history fence. */
	foreignPatchBeforeCut?: true;
}

/** The entries of a session from a compaction's cut on, as `SessionManager.#loadTranscriptTail` read them. */
interface TranscriptTail {
	header: SessionHeader;
	titleSlot: SessionTitleUpdate | undefined;
	/** The records from the cut's first entry on, in file order, as read. */
	entries: readonly FileEntry[];
	/** The session's size as the read observed it. */
	size: number;
	/** Whether the last byte the read gave is a line end, as {@link readSessionCut} tells it. */
	endsWithLineEnd: boolean | undefined;
	/** The revision the read was of, where the storage names revisions. */
	revision: string | undefined;
	/**
	 * What tells whether the storage still holds what the read read ({@link LoadedTranscript.proof}), where the read
	 * names no revision; the revision binds the read otherwise.
	 */
	proof: SessionSnapshotProof | undefined;
	history: SessionHistory;
}

/** How {@link SessionManager.forkFrom} turns each source entry into one of the fork's. */
interface ForkEntryOptions {
	resetInheritedCost?: boolean;
	seance?: boolean;
}

/** Where `SessionManager.#loadTranscript` reads a transcript from and what it does to each entry. */
interface TranscriptLoadOptions {
	throwIfMissing?: boolean;
	fork?: ForkEntryOptions;
	/**
	 * The fork's file, when the caller of {@link SessionManager.forkFrom} named it: the images the load writes back
	 * to the store's tier land in that session's turn, since the fork's first write names them. A fork named only
	 * after its load writes them back in the turn of no session's.
	 */
	forkFile?: string;
	/**
	 * The transcript already read whole (a small file `probeSessionFile` loaded, right after it read the path by its
	 * key): visited instead of reading it again.
	 */
	preloaded?: SessionLoadResult;
	/** Read the transcript afresh by its key, bringing the store's view of the path up to date from that read. */
	refresh?: boolean;
	/**
	 * Bind the load to what tells whether the store still holds the snapshot read: the revision a storage that names
	 * them names right before and right after the read, and else the read's fingerprint
	 * ({@link LoadedTranscript.proof}). A read whose path's stat names a revision takes no fingerprint, unless it is
	 * `"again"`: a whole read made again after a read whose revision moved, whose own revision can move again with no
	 * change to the bytes (a change of the file's mode, owner, extended attributes or times, or a rewrite of the same
	 * bytes, moves its change time). The check of the adoption then compares that fingerprint with one more read of
	 * the session (#loadSessionFile).
	 */
	prove?: boolean | "again";
}

interface DiskQueueOptions {
	ignoreEpoch?: boolean;
	epoch?: number;
}

/**
 * What a fenced atomic rewrite did. `published`: it published the transcript.
 * `skipped`: it stopped before publishing (a released manager, a pending drop,
 * a move) or the disk epoch moved under it, so the file is not marked current
 * and a later write publishes the transcript; a body that landed before the
 * epoch moved is still recorded as durable. `handedOver`: it handed the
 * store's refusal of it to the queued-conflict recovery, which publishes it.
 */
type FencedRewriteOutcome = "published" | "skipped" | "handedOver";

/** A {@link SessionManager.dropSession} of the current session file whose delete has not settled. */
interface PendingDrop {
	sessionFile: string;
	/** A full rewrite was skipped while the delete ran; a failed delete runs it. */
	deferredRewrite: boolean;
	/** A title-slot write was skipped while the delete ran; a failed delete writes the current title. */
	titleHeld: boolean;
	settled: PromiseWithResolvers<void>;
}

/**
 * A {@link SessionManager.moveTo} relocation in flight: the journal's path before and after the move, and where the
 * move has it now.
 */
interface SessionFileRelocation {
	source: string;
	dest: string;
	/**
	 * `"source"` until a rename of the journal starts, `"renaming"` until that rename settles, and `"dest"` once it
	 * has landed; a rollback's rename runs back from `"dest"` to `"source"`.
	 */
	phase: "source" | "renaming" | "dest";
	/** File storage fell back to a cross-device copy: the source stays the live path until the copy removes it. */
	copying?: boolean;
	/**
	 * The cross-device copy is being published: the copy's last check against the source, its link at the
	 * destination and the source's removal are running, each awaited. A write waits for them to settle.
	 */
	publishing?: boolean;
}

/**
 * A subagent transcript open in this process that a move of its parent's tree carries
 * (`SessionManager.#holdLiveTranscripts`): the relocation that holds its writes while the tree moves, and `release`,
 * which lets the work its disk queue holds go on.
 */
interface HeldTranscript {
	manager: SessionManager;
	relocation: SessionFileRelocation;
	release: () => void;
}

interface WithheldWriteCondition {
	readonly destination: SessionAncestorCondition;
	readonly source?: SessionAncestorCondition;
}

interface AtomicEntryBatch {
	collecting: boolean;
	entryIds: Set<string>;
	deferredNotifications: SessionEntry[];
	preBatchLeafId: string | null;
	externalLeafChanged: boolean;
	externalLeafId: string | null;
	withheldWrite?: WithheldWriteCondition;
}

/**
 * The state a full-file body was serialized from, cheap to compare against
 * the live state. Entries change only by append, array replacement (which
 * bumps the entries generation), or an in-place update announced through
 * `rewriteEntries()` or `patchEntries()` (which bump the revision); the title
 * slot and header are small and compared by value.
 */
interface SessionBodyStamp {
	generation: number;
	entryCount: number;
	revision: number;
	/** The header revision the serialized header carried (see `SessionManager.#headerRevision`). */
	headerRevision: number;
	/** Serialized title slot and header lines. */
	prefix: string;
	/**
	 * The owed title generation (`#titleOwedGeneration`) when the title slot line was serialized: a body that lands
	 * at the session file holds the title standing then, which settles every title store owed up to it.
	 */
	titleGeneration: number;
	layout: SessionLineLayout;
}

interface SessionLineLayout {
	readonly lines: Map<string, StoredSessionLine>;
	readonly maskEpochs: Map<string, StoreMaskEpoch>;
	readonly resumes: Map<string, ResumeRecord | undefined>;
	/** What a compaction whose record the walk left out keeps in its place ({@link keptResumeMaskPolicy}), by id. */
	readonly maskPolicies: Map<string, ResumeMaskPolicy>;
	readonly complete: boolean;
	/**
	 * A whole-body walk only, reset at the start of each walk: how many entries its masking pass has masked, how many
	 * leading ones came back as the same object (`same`, the entry-identity check for loaded records), and how many
	 * leading ones either came back unchanged or were written by this manager at the current mask epoch (`storedSame`).
	 * A compaction's line comes after every entry before its cut, so a full rewrite reads these without masking again.
	 */
	readonly maskPass?: { walked: number; same: number; storedSame: number };
}

/**
 * Leave `entry`'s resume record out, in place, keeping what it stored masked in its place
 * ({@link keptResumeMaskPolicy}): a copy goes without the record's body, never without its masking.
 */
function dropResumeRecord(entry: CompactionEntry): void {
	if (entry.resume === undefined) return;
	const policy = keptResumeMaskPolicy(entry.resume, entry.resumeMaskPolicy);
	delete entry.resume;
	if (policy) entry.resumeMaskPolicy = policy;
}

/**
 * What the session file is proven to hold, recorded only after a load or a
 * write succeeded: records whose ids and parent links are the first
 * `confirmed` entries in order, `confirmedSize` bytes long. Their content
 * may be older than memory's. `issued` and `issuedSize` also count appends a
 * deferring backend accepted but has not confirmed yet; `confirmedAhead`
 * holds those that confirmed before an earlier one, keyed by their start. It
 * describes the live journal only while `generation` is the manager's
 * entries generation, which every replacement of the entry array bumps; it
 * never holds the array, so a replaced transcript is collectable.
 */
interface DurableFrontier {
	generation: number;
	confirmed: number;
	confirmedSize: number;
	issued: number;
	issuedSize: number;
	readonly confirmedAhead: Map<number, { end: number; bytes: number; localPatches: readonly LocalPatchChanges[] }>;
	/**
	 * Set on a frontier a read measured ({@link SessionManager.#loadSessionFile}): the size read, and whether the byte
	 * before it is a line end, as the read told it; `undefined` where the read did not tell, until an append past it
	 * reads that byte ({@link SessionManager.#waitsForLineEnd}).
	 */
	readonly readEnd: { readonly size: number; lineEnd: boolean | undefined } | undefined;
}

/**
 * Whether `entry` is a `title_change` record whose fields hold a title: a string title, a source that is one of
 * the two, as the title slot's reader takes them, and a time a date reads (the slot stores it as an ISO time, a
 * fixed width). Another writer's record can hold anything; one that does not counts as no record.
 */
function isTitleRecord(entry: SessionEntry): entry is TitleChangeEntry {
	if (entry.type !== TITLE_CHANGE_ENTRY_TYPE) return false;
	const record = entry as Partial<Record<keyof TitleChangeEntry, unknown>>;
	return (
		typeof record.title === "string" &&
		(record.source === "user" || record.source === "auto") &&
		typeof record.timestamp === "string" &&
		record.timestamp.length <= 64 &&
		Number.isFinite(Date.parse(record.timestamp))
	);
}

/** A frontier proving the first `count` entries of `generation` occupy exactly `size` bytes, with nothing pending. */
function durableFrontier(
	generation: number,
	count: number,
	size: number,
	readEnd?: DurableFrontier["readEnd"],
): DurableFrontier {
	return {
		generation,
		confirmed: count,
		confirmedSize: size,
		issued: count,
		issuedSize: size,
		confirmedAhead: new Map(),
		readEnd,
	};
}

/** Where a resume's suffix window cuts its session ({@link findTailCut}): indexes in the window's records. */
interface TailCut {
	/** The cut's first entry: the first entry the compaction's context keeps, or the compaction itself. */
	cutIndex: number;
	compactionIndex: number;
	record: ResumeRecord;
	/** The record's id set, which a reader requires. */
	ids: ResumeIdSet;
}

/** Why an admission refuses a stored resume record that this build's declarations or states do not match. */
const REFUSED_DECLARATIONS = "resume declarations or states changed";

/** Why a host whose declarations are bound refuses a resume record before it adopts a session read from its cut. */
type AdmissionRefusal = "clock before record" | typeof REFUSED_DECLARATIONS;

/**
 * Whether a host whose extension declarations are bound refuses the resume record of `loaded`, a read from its newest
 * compaction's cut on, as {@link SessionManager.admitHistory} refuses one: built after now, or not one this build reads
 * with its declarations and states (strict {@link readResumeRecord}). Undefined for a whole read and an admitted record.
 */
function admissionRefusal(loaded: LoadedTranscript): AdmissionRefusal | undefined {
	const history = loaded.history;
	if (!history) return undefined;
	if (Date.now() < history.record.builtAt) return "clock before record";
	const compaction = loaded.index.get(history.compactionId);
	if (compaction?.type === "compaction" && readResumeRecord(compaction, history.sessionId)) return undefined;
	return REFUSED_DECLARATIONS;
}

/**
 * Where `records`, the records of a resume's suffix window of the session `sessionId` in file order, cut the
 * session: the newest compaction on the leaf's path and the first entry its context keeps
 * ({@link compactionKeptStart}: `firstKeptEntryId`, or the entry after `providerReplayThroughEntryId` when that is
 * empty, or the compaction itself), found by walking `parentId` back from the leaf (the last record, or the entry
 * its `activeLeafId` names). `"wider"` when the walk leaves the window before it finds both; `"full"` when the
 * session must be read whole: a record that is a header or has no id, a cleared leaf, no compaction on the leaf's
 * path, or a newest compaction without a resume record this build reads for `sessionId`
 * ({@link readResumeRecord}) within {@link RESUME_RECORD_MAX_BYTES} and with its id set: without one, a new id
 * could equal an older entry's, so the older entries are read before any id is minted.
 */
function findTailCut(records: readonly FileEntry[], sessionId: string): TailCut | "wider" | "full" {
	const at = new Map<string, number>();
	for (let index = 0; index < records.length; index++) {
		const record = records[index]!;
		if (record.type === "session" || lacksEntryId(record)) return "full";
		at.set(record.id, index);
	}
	const last = records.at(-1) as SessionEntry | undefined;
	if (!last) return "wider";
	const leafId = sessionEntryLeafId(last);
	if (leafId === null) return "full";
	let cursor = at.get(leafId);
	if (cursor === undefined) return "wider";
	let compaction: (Omit<TailCut, "cutIndex" | "compactionIndex"> & { index: number; keptId: string }) | undefined;
	let next = cursor;
	const seen = new Set<number>();
	for (;;) {
		if (seen.has(cursor)) return "full";
		seen.add(cursor);
		const entry = records[cursor] as SessionEntry;
		if (!compaction) {
			if (entry.type === "compaction") {
				const record = readResumeRecord(entry, sessionId, { deferDeclarations: true });
				const ids = record?.ids;
				if (!record || !ids || Buffer.byteLength(JSON.stringify(entry.resume), "utf8") > RESUME_RECORD_MAX_BYTES) {
					return "full";
				}
				if (!hasStoredMemoryTranscriptRanges(record) || !hasStoredPromptRanges(record)) return "full";
				const keptId = entry.firstKeptEntryId === "" ? entry.providerReplayThroughEntryId : entry.firstKeptEntryId;
				if (!keptId) return { cutIndex: cursor, compactionIndex: cursor, record, ids };
				compaction = { index: cursor, record, ids, keptId };
			}
		} else if (entry.id === compaction.keptId) {
			const kept = records[compaction.index] as CompactionEntry;
			const cutIndex = compaction.keptId === kept.firstKeptEntryId ? cursor : next;
			return { cutIndex, compactionIndex: compaction.index, record: compaction.record, ids: compaction.ids };
		}
		if (entry.parentId === null) {
			// The root: no compaction on the path, or none of the entries before it is the one it keeps from.
			if (!compaction) return "full";
			return {
				cutIndex: compaction.index,
				compactionIndex: compaction.index,
				record: compaction.record,
				ids: compaction.ids,
			};
		}
		const parent = at.get(entry.parentId);
		if (parent === undefined) return "wider";
		next = cursor;
		cursor = parent;
	}
}

/** The operation a session read from its newest compaction on refuses once its resume record no longer holds. */
const RESUME_RECORD_CHANGED = "read a resume record after its rules or clock changed";

/**
 * The ids of the entries `entry` patches in place, as a load applies it: the targets of an `entry_patch` record and
 * of a `tool_result_prune` record; none for another entry, and none for a malformed record, which a load skips.
 */
function patchedEntryIds(entry: FileEntry): string[] {
	if (isEntryPatchRecord(entry))
		return isEntryPatchData(entry.data) ? entry.data.patches.map(patch => patch.entryId) : [];
	return toolResultPruneTargets(entry);
}

/**
 * The ids of the entries whose effective value `entry` changes on a load: those {@link patchedEntryIds} names, and
 * the entry a `fork_conflict_resolved` record settles; none for another entry.
 */
function namedEntryIds(entry: FileEntry): string[] {
	if (entry.type === "custom" && entry.customType === FORK_CONFLICT_RESOLVED_CUSTOM_TYPE)
		return isForkConflictResolvedData(entry.data) ? [entry.data.entryId] : [];
	return patchedEntryIds(entry);
}

/**
 * What `entry` holds, as {@link entryContentDigest} reads it: a shallow copy without its parent link or a compaction's
 * resume record, which this manager sets itself (a rolled-back batch re-parents an entry; a whole write refreshes the
 * record).
 */
function entryContent(entry: SessionEntry): SessionEntry {
	const content: SessionEntry = { ...entry, parentId: null };
	if (content.type === "compaction") delete content.resume;
	return content;
}

/** The tokens {@link contentDigest} mixes between the values it hashes. */
const DIGEST_TOKEN = {
	openArray: 1,
	closeArray: 2,
	openObject: 3,
	closeObject: 4,
	key: 5,
	text: 6,
	number: 7,
	true: 8,
	false: 9,
	null: 10,
	/** Before a string that holds a lone surrogate, which is then hashed as JSON writes it (escaped). */
	looseText: 11,
} as const;

/**
 * The value JSON writes for `value` under `key`: its `toJSON` result, a boxed primitive unboxed, and a bigint as its
 * decimal string, as a session line holds one (`loadedEntryRecordText`).
 */
function jsonValue(value: unknown, key: string | number): unknown {
	if ((typeof value === "object" && value !== null) || typeof value === "bigint") {
		const toJSON: unknown = Reflect.get(Object(value), "toJSON");
		if (typeof toJSON === "function") value = Reflect.apply(toJSON, value, [String(key)]);
	}
	if (value instanceof Number || value instanceof Boolean || value instanceof BigInt) value = value.valueOf();
	else if (value instanceof String) value = value.toString();
	return typeof value === "bigint" ? value.toString() : value;
}

/**
 * A 64-bit digest of the JSON text `root` writes, taken without building that text: two 32-bit hash chains run over
 * its strings, keys and numbers, with a token between them for the structure. An entry of a large session can hold
 * megabytes of text; serializing each one to hash it, at every open and before every whole rewrite, took a 2.5 GB
 * session's rewrite past its memory cap. Values JSON writes alike digest alike; a cycle throws, as JSON's does.
 *
 * The hash functions read a string as UTF-8, where every lone surrogate becomes U+FFFD, so `"x\ud800y"`,
 * `"x\udc00y"` and `"x\ufffdy"` would digest alike although JSON writes the first two as `\ud800` and `\udc00`. A
 * string that is not well formed is hashed as JSON writes it instead, after its own token: only such a string is copied.
 * The digest lives in memory only (a manager's bases and {@link registeredEntryContent}); no journal, row or record
 * holds one, so a digest from an older build is never read.
 */
function contentDigest(root: unknown): bigint {
	let a = 0;
	let b = 0;
	const token = (tag: number): void => {
		a = Math.imul(a ^ tag, 0x9e3779b1) >>> 0;
		b = Math.imul(b ^ tag, 0x85ebca6b) >>> 0;
	};
	const text = (tag: number, value: string): void => {
		token(tag);
		if (!value.isWellFormed()) {
			token(DIGEST_TOKEN.looseText);
			value = JSON.stringify(value);
		}
		a = Bun.hash.xxHash32(value, a);
		b = Bun.hash.murmur32v3(value, b);
	};
	const open = new Set<object>();
	const stack: Array<{ container: object; keys: string[] | undefined; index: number; length: number }> = [];
	const visit = (value: unknown): void => {
		if (typeof value === "string") {
			text(DIGEST_TOKEN.text, value);
		} else if (typeof value === "number") {
			if (Number.isFinite(value)) text(DIGEST_TOKEN.number, String(value));
			else token(DIGEST_TOKEN.null);
		} else if (typeof value === "boolean") {
			token(value ? DIGEST_TOKEN.true : DIGEST_TOKEN.false);
		} else if (value === null || typeof value !== "object") {
			// undefined, a function or a symbol: JSON writes null for it in an array, and at the root.
			token(DIGEST_TOKEN.null);
		} else {
			if (open.has(value)) throw new TypeError("a session entry holds a cycle");
			open.add(value);
			if (Array.isArray(value)) {
				token(DIGEST_TOKEN.openArray);
				stack.push({ container: value, keys: undefined, index: 0, length: value.length });
			} else {
				const keys = Object.keys(value);
				token(DIGEST_TOKEN.openObject);
				stack.push({ container: value, keys, index: 0, length: keys.length });
			}
		}
	};
	visit(jsonValue(root, ""));
	for (let frame = stack.at(-1); frame; frame = stack.at(-1)) {
		if (frame.index === frame.length) {
			stack.pop();
			open.delete(frame.container);
			token(frame.keys ? DIGEST_TOKEN.closeObject : DIGEST_TOKEN.closeArray);
			continue;
		}
		const index = frame.index++;
		if (!frame.keys) {
			visit(jsonValue(Reflect.get(frame.container, index), index));
			continue;
		}
		const key = frame.keys[index]!;
		const value = jsonValue(Reflect.get(frame.container, key), key);
		// JSON leaves out a member whose value it cannot write.
		if (value === undefined || typeof value === "function" || typeof value === "symbol") continue;
		text(DIGEST_TOKEN.key, key);
		visit(value);
	}
	return (BigInt(a) << 32n) | BigInt(b);
}

/**
 * The digest of what `entry` holds ({@link entryContent}), which tells a direct in-place edit
 * ({@link SessionManager.rewriteEntries}) from the base it changed.
 */
function entryContentDigest(entry: SessionEntry): bigint | undefined {
	try {
		return contentDigest(entryContent(entry));
	} catch {
		// A value JSON cannot write (an accessor a tool's result kept throws, a cycle): no base, so the entry counts
		// as unedited.
		return undefined;
	}
}

/**
 * The {@link entryContentDigest} each entry held after the newest in-place change a manager registered for it
 * ({@link SessionManager.patchEntries}, {@link SessionManager.updateEntryBody}). It is kept with the entry, not with a
 * manager: a clone shares its source's entries ({@link SessionManager.cloneCurrentSession}), so a change the source
 * registers is in the clone's entry too, and is no direct edit of the clone's.
 */
const registeredEntryContent = new WeakMap<SessionEntry, bigint>();

/** Note what a registered in-place change left in `entry` ({@link registeredEntryContent}); a cold entry keeps none. */
function noteRegisteredContent(entry: SessionEntry): void {
	const digest = isColdEntry(entry) ? undefined : entryContentDigest(entry);
	if (digest === undefined) registeredEntryContent.delete(entry);
	else registeredEntryContent.set(entry, digest);
}

/** The fields `patch` sets, by name: `entry.<field>` on the entry, `message.<field>` on its message. */
function patchedFields(patch: StoredEntryPatch): string[] {
	const fields: string[] = [];
	for (const [field, value] of Object.entries(patch.entry ?? {}))
		if (value !== undefined) fields.push(`entry.${field}`);
	for (const [field, value] of Object.entries(patch.message ?? {})) {
		if (value !== undefined) fields.push(`message.${field}`);
	}
	return fields;
}

/** `patch` without the fields `gone` names ({@link patchedFields}), or `undefined` when it then sets none. */
function patchWithout(patch: StoredEntryPatch, gone: ReadonlySet<string>): StoredEntryPatch | undefined {
	const keep = (fields: object | undefined, place: string): object | undefined => {
		const kept = Object.entries(fields ?? {}).filter(([field]) => !gone.has(`${place}.${field}`));
		return kept.length > 0 ? Object.fromEntries(kept) : undefined;
	};
	const entry = keep(patch.entry, "entry");
	const message = keep(patch.message, "message");
	if (!entry && !message) return undefined;
	return { entryId: patch.entryId, ...(entry ? { entry } : {}), ...(message ? { message } : {}) };
}

/** Whether `entry` is an `entry_patch` or a `tool_result_prune` record. */
function isPatchOrPruneRecord(
	entry: FileEntry,
): entry is CustomEntry & { customType: typeof ENTRY_PATCH_CUSTOM_TYPE | typeof TOOL_RESULT_PRUNE_CUSTOM_TYPE } {
	return (
		entry.type === "custom" &&
		(entry.customType === ENTRY_PATCH_CUSTOM_TYPE || entry.customType === TOOL_RESULT_PRUNE_CUSTOM_TYPE)
	);
}

/**
 * `entries` with each `entry_patch` and `tool_result_prune` record narrowed to what it sets on the entries `keep`
 * accepts (a copy of the record; one left with none is left out); every other entry as it is.
 */
function recordsNamingOnly(entries: readonly SessionEntry[], keep: (id: string) => boolean): SessionEntry[] {
	const out: SessionEntry[] = [];
	for (const entry of entries) {
		if (isEntryPatchRecord(entry) && isEntryPatchData(entry.data)) {
			const patches = entry.data.patches.filter(patch => keep(patch.entryId));
			if (patches.length > 0) out.push({ ...entry, data: { ...entry.data, patches } } as SessionEntry);
		} else if (
			entry.type === "custom" &&
			entry.customType === TOOL_RESULT_PRUNE_CUSTOM_TYPE &&
			isToolResultPruneData(entry.data)
		) {
			const results = entry.data.results.filter(result => keep(result.entryId));
			if (results.length > 0) out.push({ ...entry, data: { ...entry.data, results } });
		} else {
			out.push(entry);
		}
	}
	return out;
}

/** Set `target[key]` as an own data property, even for a key such as `__proto__` that assignment treats apart. */
function defineOwnField(target: Record<string, unknown>, key: string, value: unknown): void {
	Object.defineProperty(target, key, { value, writable: true, enumerable: true, configurable: true });
}

/**
 * Give `held` the own fields of `stored`, in place: fields `stored` lacks go, the others take its values, and a
 * message entry's `message` object keeps its identity (the live messages share a finished entry's) and takes the
 * stored message's fields the same way.
 */
function takeOwnFields(held: SessionEntry, stored: SessionEntry): void {
	const target = held as unknown as Record<string, unknown>;
	const source = stored as unknown as Record<string, unknown>;
	for (const key of Object.keys(target)) if (!Object.hasOwn(source, key)) delete target[key];
	for (const key of Object.keys(source)) {
		const value = source[key];
		const current = target[key];
		if (key === "message" && isRecord(current) && isRecord(value) && Object.isExtensible(current)) {
			for (const field of Object.keys(current)) if (!Object.hasOwn(value, field)) delete current[field];
			for (const field of Object.keys(value)) defineOwnField(current, field, value[field]);
			continue;
		}
		defineOwnField(target, key, value);
	}
}

/**
 * Whether a patch or prune record among `records` from `cutIndex` on names an entry before that index: an entry the
 * compaction's resume record was built from as it was, which the record no longer describes.
 */
function patchesBeforeCut(records: readonly FileEntry[], cutIndex: number): boolean {
	const fromCut = new Set<string>();
	for (let index = cutIndex; index < records.length; index++) {
		const record = records[index]!;
		if (record.type !== "session") fromCut.add(record.id);
	}
	for (let index = cutIndex; index < records.length; index++) {
		if (compactionRecordTargets(records[index]!).some(id => !fromCut.has(id))) return true;
	}
	return false;
}

/**
 * The {@link SessionHistory} of a session `sessionId` at `filePath` that a resume's suffix window `records` cut at
 * `cut`, whose first entry's line starts at byte `cutOffset`, read under the full load's `markedRecords`.
 */
function sessionHistoryOf(
	filePath: string,
	sessionId: string,
	records: readonly FileEntry[],
	cutOffset: number,
	cut: TailCut,
	markedRecords: MarkedRecords,
	basis: SessionHistory["basis"],
): SessionHistory {
	const cutEntry = records[cut.cutIndex] as SessionEntry;
	return {
		file: filePath,
		sessionId,
		cutOffset,
		cutEntry: { id: cutEntry.id, parentId: cutEntry.parentId },
		compactionId: (records[cut.compactionIndex] as SessionEntry).id,
		record: cut.record,
		entryCount: cut.record.entryCount,
		mayHoldId: readResumeIdSet(cut.ids),
		basis,
		markedRecords,
	};
}

/** The adopted header, independent of the two presentation fields owned by the title slot. */
function historyProofHeader(header: SessionHeader): SessionHeader {
	const copy = structuredCloneDeep(header);
	delete copy.title;
	delete copy.titleSource;
	return copy;
}

/**
 * One stored snapshot through the open window's end, yielding only the prefix the history parser consumes.
 * Hold its last prefix chunk until the entire proof range has been read: the parser's byte cap closes this
 * iterator as soon as it receives that chunk, which must not skip the rest of the window or its storage checks.
 * With `fullLoadChunks`, the snapshot is the chunks the full load of the session reads, which run on past the
 * window: the read stops once it holds the window.
 */
async function* historyRecoveryChunks(
	history: SessionHistory,
	storage: SessionStorage,
	proof: { matches: boolean },
	fullLoadChunks: boolean,
): AsyncGenerator<SessionStorageChunk> {
	const { basis, cutOffset } = history;
	const hasher = new Bun.CryptoHasher(SNAPSHOT_DIGEST_ALGORITHM);
	let position = 0;
	let last: Uint8Array | undefined;
	const chunks = storedTranscriptChunks(history.file, storage, fullLoadChunks ? undefined : basis.end);
	for await (const item of chunks) {
		if (!(item instanceof Uint8Array)) {
			yield item;
			continue;
		}
		const end = position + item.byteLength;
		const from = Math.max(position, basis.from);
		const to = Math.min(end, basis.end);
		if (from < to) hasher.update(item.subarray(from - position, to - position));
		if (position < cutOffset) {
			const prefix = end > cutOffset ? item.subarray(0, cutOffset - position) : item;
			if (end >= cutOffset) last = prefix;
			else yield prefix;
		}
		position = end;
		if (fullLoadChunks && position >= basis.end) break;
	}
	const held = fullLoadChunks ? position >= basis.end : position === basis.end;
	proof.matches = held && hasher.digest("hex") === basis.sha256;
	if (last) yield last;
}

/** The entries before a session's cut as `SessionManager.loadHistory` read them. */
interface OlderEntries {
	entries: SessionEntry[];
	/** Ids of the entries whose line holds {@link TRANSCRIPT_READ_CAP} bytes or more. */
	oversizedLines: Set<string>;
	/** Entries carrying replay metadata a load strips. */
	unsanitized: SessionEntry[];
	/** Assistant messages whose incomplete usage was completed. */
	repairedUsage: number;
	/** Whether a migration changed the entries. */
	migrated: boolean;
	/** Malformed prefix records skipped, as on a full open; the next write must repair them. */
	malformedRecords: number;
}

/**
 * A journal this manager writes: its path and the session whose entries it holds. A load calls a journal the same
 * one it had under exactly these two (`sameAsPriorJournal`), so what this manager knows about a journal — that it
 * could not read it, that another writer races its publishes of it — is keyed the same way, and a new session at a
 * path this one held knows nothing of it.
 */
interface JournalKey {
	readonly file: string;
	readonly sessionId: string;
}

/** No journal: the key of a count no journal holds (see {@link SessionManager}'s queued-conflict count). */
const NO_JOURNAL: JournalKey = { file: "", sessionId: "" };

/** Entries another writer added to a journal, and where they sit in it: what every read that takes them in finds. */
interface ForeignEntriesFound {
	foreign: SessionEntry[];
	at: number;
	/** How many of this manager's entries, in order from the first, the file holds before them. */
	shared: number;
	extendsFrontier: boolean;
	/**
	 * The ids of the entries the file holds, in the file's order (an id the file repeats at its first place). Set by a
	 * whole read (`#foreignEntryScan`, `#forkReconcileScan`), where the file can hold the foreign entries between
	 * entries both writers hold, or those in another order than `#entries`; unset, the foreign entries all go at `at`.
	 */
	order?: readonly string[];
}

/**
 * Entries another writer added, by the read that found them. The read decides how an entry both hold that another
 * writer rewrote in place is taken in, and each read has exactly one way, so no adoption takes a rewrite in twice:
 * - `journal`: a whole read of the journal this session writes (`#foreignEntryScan`: the write-conflict recoveries
 *   and the request-time take-in). The entries are rebuilt from their stored lines ({@link WholeJournalRead},
 *   `#rebuildForeignRewrites`), which also carries the title, the resume records and the stored line ranges.
 * - `fork`: the reconcile read of a journal this session left (`#forkReconcileScan`). That journal is not the one this
 *   session writes, so none of its line ranges or sizes are this session's, and the entries are not rebuilt: the
 *   file's copy of an entry both hold, when its line is not the line this session would write (`edited`), gives
 *   its fields to the entry this session holds (`#takeRewrittenEntries`).
 * - `appended`: the bytes past the durable frontier (`#adoptAppendedEntries`), which holds no entry both hold.
 */
/** A read of a journal entry by entry, and what it found (see `#foreignEntryScan`, `#forkReconcileScan`). */
interface ForeignEntryScan {
	visit: (entry: FileEntry) => boolean;
	options: Pick<VisitEntriesFromFileStreamOptions, "onMalformedRecord" | "onStoredChunk">;
	bytes: () => number;
	found: () => ForeignEntries | undefined;
}

type ForeignEntries =
	| (ForeignEntriesFound & { kind: "journal"; whole: WholeJournalRead; edited?: never })
	| (ForeignEntriesFound & {
			kind: "fork";
			header: SessionHeader;
			records: SessionEntry[];
			linePositions: number[];
			edited: SessionEntry[];
			conflicts?: ForkConflictData[];
			crossed?: ReadonlySet<string>;
			whole?: never;
	  })
	| (ForeignEntriesFound & { kind: "appended"; whole?: never; edited?: never });

/** A queued patch or prune can have a layout before the store accepts its bytes. */
const unconfirmedPatchLines = new WeakSet<StoredSessionLine>();

/**
 * The stored line `line` as two reads of a journal compare it: its digest and its length, or its length alone where a
 * read gave no digest. Another writer's change of the line between the two reads changes it.
 */
function storedLineKey(line: StoredSessionLine | undefined): string {
	return line ? `${storedLineDigest(line) ?? "?"}:${line.bytes}` : "";
}

/**
 * A read of the whole journal (`#foreignEntryScan`): its header and every record in file order, each as stored, with
 * the ids of the entries this manager holds whose stored line another writer changed (its digest is not the one this
 * manager knows), and whether one moved.
 */
interface WholeJournalRead {
	header: SessionHeader;
	records: SessionEntry[];
	changed: Set<string>;
	removed: CustomEntry[];
	moved: boolean;
}

/**
 * Set on `target` the fields of `stored`, the session journal's own copy of the same entry, which another writer
 * rewrote in place. `target` keeps its object, which the entry index, the branch views and the live messages hold,
 * and its message keeps its own, so a request built after this carries the journal's values; a field `stored` lacks
 * is dropped. `id` and `parentId` stay as this manager holds them: the tree is this manager's.
 */
function takeStoredEntryFields(target: SessionEntry, stored: SessionEntry): void {
	const live = target as unknown as Record<string, unknown>;
	const read = stored as unknown as Record<string, unknown>;
	const liveMessage = live.message;
	for (const key of Object.keys(live)) {
		if (key !== "id" && key !== "parentId" && !(key in read)) delete live[key];
	}
	for (const [key, value] of Object.entries(read)) {
		if (key !== "id" && key !== "parentId") live[key] = value;
	}
	const readMessage = live.message;
	if (!isPlainRecord(liveMessage) || !isPlainRecord(readMessage) || liveMessage === readMessage) return;
	for (const key of Object.keys(liveMessage)) if (!(key in readMessage)) delete liveMessage[key];
	Object.assign(liveMessage, readMessage);
	live.message = liveMessage;
	invalidateMessageCache(liveMessage as unknown as AgentMessage);
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
	return typeof value === "object" && value !== null && !Array.isArray(value);
}

/**
 * What the disk task of a title store found (see `#storeOwedTitle`): the title stored (or nothing owed); an entry
 * missing from storage, so no slot write ahead of its record; the slot write refused because the journal's size is
 * not the one this manager wrote and took in; the slot write refused otherwise, or no frontier to check it against.
 */
type TitleStoreOutcome = "stored" | "unsaved" | "conflict" | "refused";

/**
 * One full-file serialization: title slot, header, and entry lines in file
 * order. `lines` regenerates on every iteration so file storage can write
 * bodies without allocating a transcript-sized array; `bytes` and
 * `oversizedLines` (the ids of the entries whose line holds
 * {@link TRANSCRIPT_READ_CAP} bytes or more, newline aside) describe the
 * last iteration.
 */
interface SessionFileBody {
	lines: Iterable<string>;
	readonly bytes: number;
	readonly oversizedLines: ReadonlySet<string>;
	stamp: SessionBodyStamp;
	/**
	 * This session's direct spend over the body's entries, taken when the body was made: the `spendCost` its whole
	 * write publishes (`SessionStorageWriteOptions`); undefined when it cannot be read.
	 */
	readonly spendCost: number | undefined;
}

/**
 * Whether the JSON of `value` may hold `bytes` bytes or more. Over-estimates:
 * a string's UTF-16 unit counts 6 bytes (`\uXXXX`), any other scalar 24; stops
 * once the estimate reaches `bytes`.
 */
function jsonMayReach(value: unknown, bytes: number): boolean {
	let estimate = 0;
	const pending: unknown[] = [value];
	while (pending.length > 0) {
		const next = pending.pop();
		if (typeof next === "string") {
			estimate += 2 + 6 * next.length;
		} else if (Array.isArray(next)) {
			estimate += 2 + next.length;
			for (const item of next) pending.push(item);
		} else if (isRecord(next)) {
			estimate += 2;
			for (const key in next) {
				estimate += 4 + 6 * key.length;
				pending.push(next[key]);
			}
		} else {
			estimate += 24;
		}
		if (estimate >= bytes) return true;
	}
	return false;
}

/**
 * Whether `entry`, as read from its file before a migration, record or blob
 * changes it (so its JSON is its line), holds {@link TRANSCRIPT_READ_CAP}
 * bytes or more; only an entry whose JSON may reach that size is serialized
 * to measure it.
 */
function isOversizedEntry(entry: FileEntry): boolean {
	if (!jsonMayReach(entry, TRANSCRIPT_READ_CAP)) return false;
	const json = stringifyJson(entry);
	return json !== undefined && Buffer.byteLength(json, "utf8") >= TRANSCRIPT_READ_CAP;
}

/**
 * Compare the UTF-8 encoding of a generated JSONL body to the durable file's raw
 * bytes without materializing either transcript. Nothing is decoded, so no decoder
 * normalization (such as dropping a leading byte-order mark) can make different
 * bytes match.
 */
async function fileMatchesLines(filePath: string, lines: Iterable<string>): Promise<boolean> {
	const iterator = lines[Symbol.iterator]();
	const expected = Buffer.allocUnsafe(ACK_COMPARE_WINDOW_BYTES);
	let expectedLength = 0;
	let expectedOffset = 0;
	let line = "";
	let lineRead = 0;

	/** Encode the next window of the body into `expected`; false once the body is exhausted. */
	const encodeNextWindow = (): boolean => {
		while (lineRead === line.length) {
			const next = iterator.next();
			if (next.done) return false;
			line = next.value;
			lineRead = 0;
		}
		// `encodeInto` never splits a code point, and the window always fits one.
		const { read, written } = utf8Encoder.encodeInto(line.slice(lineRead), expected);
		lineRead += read;
		expectedLength = written;
		expectedOffset = 0;
		return true;
	};

	try {
		for await (const chunk of Bun.file(filePath).stream()) {
			let chunkOffset = 0;
			while (chunkOffset < chunk.byteLength) {
				if (expectedOffset === expectedLength && !encodeNextWindow()) return false;
				const sharedLength = Math.min(expectedLength - expectedOffset, chunk.byteLength - chunkOffset);
				const differs = expected.compare(
					chunk,
					chunkOffset,
					chunkOffset + sharedLength,
					expectedOffset,
					expectedOffset + sharedLength,
				);
				if (differs !== 0) return false;
				expectedOffset += sharedLength;
				chunkOffset += sharedLength;
			}
		}
	} catch {
		return false;
	}
	return expectedOffset === expectedLength && !encodeNextWindow();
}

/**
 * A body's UTF-8 byte length and {@link snapshotFingerprint}, which {@link chunksMatchBody} and a
 * {@link StoredTranscriptState} compare a stored read with.
 */
interface SessionBodyDigest {
	readonly bytes: number;
	readonly fingerprint: string;
}

/**
 * {@link SessionBodyDigest} of `body`, hashed while holding one line of it at a time. Its display bytes are its
 * own: it begins with the title slot a store that keeps the title beside the bytes takes that title from, so the
 * slot the store lays over the head of the stored body is the one the body holds there.
 */
function sessionBodyDigest(body: SessionFileBody): SessionBodyDigest {
	const hasher = new Bun.CryptoHasher(SNAPSHOT_DIGEST_ALGORITHM);
	for (const line of body.lines) hasher.update(line);
	const sha256 = hasher.digest("hex");
	// Iterating `lines` counted the body's bytes again.
	return { bytes: body.bytes, fingerprint: snapshotFingerprint(sha256, sha256) };
}

/**
 * What a person can do about a held transcript, by the state its line reports, with each route named by what it
 * reads. The held entries are the part the store does NOT have, so every route that reads the store misses them:
 * a parent's `/dump all` builds a child's document from its stored transcript (`collectSubSessions`), and a
 * parked or revived copy reads the store too. The one route that reaches them reads this manager's journal: a
 * retained `AgentSession` handle's `exportToHtml()`. The terminal's own `/export` and `/dump` are that session's
 * and go when it closes. Whether the journal outlives the hold is the owner's choice (`seal`'s `keepEntries`,
 * which the interactive mode sets), so the line after a drop differs by it.
 */
const HELD_ACTIONS: Record<string, string> = {
	open:
		"Unsaved entries are in memory. Another check runs when a write to this store lands. The closed session's " +
		"own /export and /dump are gone with it, and a parent's /dump all reads this session's stored transcript, " +
		"which is missing these entries; a retained AgentSession handle still writes them out with exportToHtml() " +
		"while this process runs.",
	published: "The entries reached the store. Nothing is held for this session now.",
	dropped:
		"The stored transcript is not this session's to replace, so its entries were not saved. The hold is over " +
		"and this manager's journal is cleared with it, so there is nothing left to export: what the store holds " +
		"is all there is.",
	"dropped-kept":
		"The stored transcript is not this session's to replace, so its entries were not saved. They are still " +
		"this session's to read, so a retained AgentSession handle writes them out with exportToHtml() while " +
		"this process runs; what the store holds is missing them.",
	released: "The session released its entries. Nothing is held for it now.",
};

/**
 * How many passes of its held body a manager keeps while it cannot tell which of them the store took (see
 * `SessionManager.#heldWrittenPasses`): the two a store that reads the lines twice can take, from each of the two
 * sends that can leave them unconfirmed.
 */
const HELD_WRITTEN_PASSES = 4;

/**
 * What one whole pass of a {@link SessionFileBody}'s lines held, taken as that pass yields its last line: its
 * {@link SessionBodyDigest}, the ids of its oversized lines, and its stamp with that pass's layout. A publish is
 * recorded from the pass whose bytes the store holds, never from a later pass: each pass reads the live entries
 * again, and one patched since holds bytes no store was given.
 */
interface SessionBodyPass {
	readonly digest: SessionBodyDigest;
	readonly oversizedLines: ReadonlySet<string>;
	readonly stamp: SessionBodyStamp;
}

/** The {@link SessionBodyPass} of the pass of `body` that just yielded its last line, whose lines hash to `sha256`. */
function endedPass(body: SessionFileBody, sha256: string): SessionBodyPass {
	const { layout } = body.stamp;
	return {
		digest: { bytes: body.bytes, fingerprint: snapshotFingerprint(sha256, sha256) },
		// Each pass makes a new set; a later pass changes none of this one.
		oversizedLines: body.oversizedLines,
		// Each pass clears and refills the layout's maps: this pass keeps copies.
		stamp: {
			...body.stamp,
			layout: {
				lines: new Map(layout.lines),
				maskEpochs: new Map(layout.maskEpochs),
				resumes: new Map(layout.resumes),
				maskPolicies: new Map(layout.maskPolicies),
				complete: layout.complete,
				maskPass: layout.maskPass && { ...layout.maskPass },
			},
		},
	};
}

/** One whole pass of `body`'s lines, hashed while holding one line at a time, and what it held. */
function sessionBodyPass(body: SessionFileBody): SessionBodyPass {
	const hasher = new Bun.CryptoHasher(SNAPSHOT_DIGEST_ALGORITHM);
	for (const line of body.lines) hasher.update(line);
	return endedPass(body, hasher.digest("hex"));
}

/** The pass among `passes` whose bytes the stored read `stored` holds, compared by byte length and fingerprint. */
function passStoredAs(passes: readonly SessionBodyPass[], stored: StoredTranscriptState): SessionBodyPass | undefined {
	if (stored.kind !== "present") return undefined;
	return passes.find(({ digest }) => digest.bytes === stored.size && digest.fingerprint === stored.fingerprint);
}

/**
 * `body`'s lines for one write, and `passes`: the {@link SessionBodyPass} of each pass of them the write read to its
 * end, in order. A pass the write stops early records nothing. A store takes the bytes of one of them: of its only
 * pass on every path that reads the lines once (joined text, the spool, a compressed snapshot, a file's staging).
 * When the spool fails, the store measures a first pass and streams a second, and it takes the second only when its
 * bytes are the first's; when they differ, the write lands only if the store already holds the first's.
 */
function bodyPasses(body: SessionFileBody): { lines: Iterable<string>; passes: SessionBodyPass[] } {
	const passes: SessionBodyPass[] = [];
	const lines: Iterable<string> = {
		*[Symbol.iterator]() {
			const hasher = new Bun.CryptoHasher(SNAPSHOT_DIGEST_ALGORITHM);
			for (const line of body.lines) {
				hasher.update(line);
				yield line;
			}
			passes.push(endedPass(body, hasher.digest("hex")));
		},
	};
	return { lines, passes };
}

/**
 * The {@link snapshotFingerprint} of the first `size` bytes of `body` when they end one of its lines, else
 * `undefined`: what a stored read of exactly those bytes, with the title the body's slot holds, fingerprints as. It
 * reads no further than those bytes; nothing is recorded from it.
 */
function sessionBodyPrefixFingerprint(body: SessionFileBody, size: number): string | undefined {
	const hasher = new Bun.CryptoHasher(SNAPSHOT_DIGEST_ALGORITHM);
	let hashed = 0;
	for (const line of body.lines) {
		hashed += Buffer.byteLength(line, "utf8");
		if (hashed <= size) hasher.update(line);
		if (hashed >= size) break;
	}
	if (hashed !== size) return undefined;
	const sha256 = hasher.digest("hex");
	return snapshotFingerprint(sha256, sha256);
}

/**
 * Whether a stored read ({@link storedTranscriptChunks}) holds exactly the body `expected` describes, compared by
 * stored byte length and {@link snapshotFingerprint} while holding one stored chunk at a time.
 */
async function chunksMatchBody(
	chunks: AsyncIterable<SessionStorageChunk>,
	expected: SessionBodyDigest,
): Promise<boolean> {
	const stored = new SessionSnapshotHasher();
	for await (const item of chunks) {
		// Stored bytes past the body's length already differ from it: stop before hashing them.
		if (item instanceof Uint8Array && stored.bytes + item.byteLength > expected.bytes) return false;
		stored.update(item);
	}
	return stored.bytes === expected.bytes && stored.digest() === expected.fingerprint;
}

/**
 * One read of the transcript stored at `filePath`, in the parts {@link storedTranscriptChunks} yields, holding
 * one part at a time: its stored byte length and {@link snapshotFingerprint}, which a change to its stored bytes,
 * or to the title the store keeps beside them, changes; with `parseHeader`, the stored header a load adopts, from
 * that same read. A missing transcript throws ENOENT.
 */
async function readStoredTranscriptPass(
	filePath: string,
	storage: SessionStorage,
	parseHeader: boolean,
): Promise<{ size: number; fingerprint: string; first: FileEntry | undefined }> {
	const hasher = new SessionSnapshotHasher();
	const items = storedTranscriptChunks(filePath, storage);
	let first: FileEntry | undefined;
	if (parseHeader) {
		// The parse goes on to the end, so every part is hashed; it keeps no entry but the first.
		await visitEntriesFromFileStream(
			filePath,
			entry => {
				first ??= entry;
			},
			{ chunks: hashedStoredBytes(items, hasher), throwIfMissing: true },
		);
	} else {
		for await (const item of items) hasher.update(item);
	}
	return { size: hasher.bytes, fingerprint: hasher.digest(), first };
}

/** The stored bytes of a stored read's `items`, each item hashed into `hasher` as it passes. */
async function* hashedStoredBytes(
	items: AsyncIterable<SessionStorageChunk>,
	hasher: SessionSnapshotHasher,
): AsyncGenerator<Uint8Array> {
	for await (const item of items) {
		hasher.update(item);
		if (item instanceof Uint8Array) yield item;
	}
}

/** Bytes of one synchronous read of a stored transcript; see {@link transcriptByteChunksSync}. */
const SYNC_READ_WINDOW_BYTES = 1024 * 1024;

/**
 * The stored transcript at `filePath` as synchronous chunks of at most
 * {@link SYNC_READ_WINDOW_BYTES}: windows of the file itself for file storage,
 * whatever its other range readers do; windows through `readTextRangeSync` for
 * another storage that has it, read twice (see {@link checkedTextRangeWindows});
 * otherwise its whole `readTextSync` text as one chunk; `undefined` when the
 * storage reads nothing synchronously. A missing transcript throws ENOENT once
 * iterated.
 */
function transcriptByteChunksSync(filePath: string, storage: SessionStorage): Iterable<Uint8Array> | undefined {
	if (storage instanceof FileSessionStorage) return fileWindows(filePath);
	const readRange = storage.readTextRangeSync;
	if (readRange)
		return checkedTextRangeWindows(filePath, (start, end) => readRange.call(storage, filePath, start, end));
	const readText = storage.readTextSync;
	if (readText) return wholeText(() => readText.call(storage, filePath));
	return undefined;
}

/**
 * {@link textRangeWindows}, then the same windows read again and compared by
 * SHA-256 with what was yielded: a storage that reads by range holds nothing
 * open across windows, so another writer's full write between two of them
 * would hand back a mix of two bodies. A second read that differs throws
 * {@link SessionReadConflictError} for `filePath` once the windows ran out.
 */
function* checkedTextRangeWindows(
	filePath: string,
	readRange: (start: number, end: number) => string,
): Generator<Uint8Array> {
	const yielded = new Bun.CryptoHasher("sha256");
	for (const window of textRangeWindows(readRange)) {
		yielded.update(window);
		yield window;
	}
	const again = new Bun.CryptoHasher("sha256");
	for (const window of textRangeWindows(readRange)) again.update(window);
	if (again.digest("hex") !== yielded.digest("hex")) throw new SessionReadConflictError(filePath);
}

/**
 * Successive windows of a transcript `readRange` decodes. A window that ends
 * inside a multibyte character decodes its first bytes as U+FFFD, so trailing
 * U+FFFD characters are read again at the head of the next window.
 */
function* textRangeWindows(readRange: (start: number, end: number) => string): Generator<Uint8Array> {
	let position = 0;
	for (;;) {
		const text = readRange(position, position + SYNC_READ_WINDOW_BYTES);
		if (text.length === 0) return;
		let end = text.length;
		while (end > 0 && text.charCodeAt(end - 1) === 0xfffd) end--;
		const window = Buffer.from(end > 0 ? text.slice(0, end) : text, "utf8");
		position += window.byteLength;
		yield window;
	}
}

/** Successive windows of the file at `filePath`, each valid until the next is read. */
function* fileWindows(filePath: string): Generator<Uint8Array> {
	const fd = fs.openSync(filePath, "r");
	try {
		const window = Buffer.allocUnsafe(SYNC_READ_WINDOW_BYTES);
		let position = 0;
		for (;;) {
			const read = fs.readSync(fd, window, 0, window.length, position);
			if (read === 0) return;
			position += read;
			yield window.subarray(0, read);
		}
	} finally {
		fs.closeSync(fd);
	}
}

function* wholeText(readText: () => string): Generator<Uint8Array> {
	yield Buffer.from(readText(), "utf8");
}

/**
 * The revision the path's stat names now ({@link SessionStorageStat.revision}), where the storage names revisions;
 * undefined where it names none, or the path cannot be stated.
 */
function statRevision(storage: SessionStorage, filePath: string): string | undefined {
	try {
		return storage.statSync(filePath).revision;
	} catch {
		return undefined;
	}
}

/**
 * The storage may have published a write that rejected, and an authoritative
 * repair could not be proven durable. Callers must fail closed until recovery.
 */
export class SessionPersistenceIndeterminateError extends AggregateError {
	readonly operationError: Error;
	readonly recoveryErrors: readonly Error[];

	constructor(operationError: Error, recoveryErrors: readonly Error[]) {
		super(
			[operationError, ...recoveryErrors],
			`Session persistence is indeterminate after "${operationError.message}" and authoritative repair failed.`,
		);
		this.name = "SessionPersistenceIndeterminateError";
		this.operationError = operationError;
		this.recoveryErrors = [...recoveryErrors];
	}
}

/**
 * A committed transition left a transcript that refused a pending write. The current transcript can still accept
 * writes, so observers of {@link SessionManager.onPersistenceError} handle this separately.
 */
export class LeftTranscriptWriteError extends Error {
	constructor(
		/** The transcript the session left. */
		readonly sessionFile: string,
		/** How many events it lacks: the ones the failed write had still to write. */
		readonly unwritten: number,
		cause: Error,
		timing: "transition" | "deferred" = "transition",
	) {
		super(
			`${unwritten} event(s) ${timing === "transition" ? "emitted while a session transition ran" : "pending when the session left"} were not written to ${sessionFile}, the transcript the session left: ${cause.message}`,
			{ cause },
		);
		this.name = "LeftTranscriptWriteError";
	}
}

/**
 * This session moved to a new file and keeps saving there. Not a failure:
 * nothing is latched. Delivered through {@link SessionManager.onPersistenceNotice}.
 */
export interface SessionPersistenceNotice {
	/**
	 * `"open-elsewhere"`: another live omp process wrote `from` first and still
	 * has it open, so this process saves its entries elsewhere instead of mixing
	 * them into that file. `"replaced"`: `from` changed on disk and no longer
	 * reads as this session's journal, or another writer replaced the entries
	 * this session held there before it held its claim, so it is left untouched.
	 * `"contested"`: a writer without the ownership lease kept changing `from`
	 * through every read-back-and-retry pass, so this session stops racing it.
	 */
	reason: "open-elsewhere" | "replaced" | "contested";
	/** The session file this session was saving to. */
	from: string;
	/** The fresh sibling it saves to from now on: same directory, a new session id whose `parentSession` is the old one. */
	to: string;
	/**
	 * Set on a `"replaced"` notice whose sibling lacks entries this session had: `entries`, the entries before the
	 * newest compaction's cut of a session resumed from that cut, which it had not read when another writer replaced
	 * the journal that held them. The sibling holds this session's own entries from the cut on, the compaction's
	 * summary standing for the ones before.
	 */
	notKept?: { entries: number };
}

/**
 * What {@link SessionManager.close} rejects with when the check a claim owes a read adopted with no claim held ran
 * once the session was sealed ({@link SessionManager.seal}) and found that another writer had replaced the journal:
 * a sealed session moves to no sibling, so it writes nothing more anywhere, and never on a journal that no longer
 * holds what it wrote there. Its entries stay in the manager's memory (kept after the close with `keepEntries`) and
 * are not saved.
 */
export class SessionJournalReplacedError extends Error {
	constructor(
		readonly sessionId: string,
		/** The journal another writer replaced. */
		readonly sessionFile: string,
		/** How many entries the session holds in memory. */
		readonly entries: number,
		/** How many of them it had never handed to storage: the turns the refusal kept from that journal. */
		readonly unsaved: number,
	) {
		super(
			`Session ${sessionId} wrote nothing more to ${sessionFile}: another writer replaced that journal while the session closed. Its ${entries} entries, ${unsaved} of them never written, stay in memory and are not saved.`,
		);
		this.name = "SessionJournalReplacedError";
	}
}

/**
 * What {@link SessionManager.flush}, {@link SessionManager.flushSync} and {@link SessionManager.close} reject with
 * once an `OMP_SESSION_EXCLUSIVE=1` stop sealed a session whose storage does not hold every entry: the stop writes
 * nothing more, so those entries are never saved, and the process ends. {@link SessionManager.setSessionFile}
 * rejects with one after any stop: a stopped session opens no other.
 */
export class SessionExclusiveStopError extends Error {
	constructor(
		readonly sessionId: string,
		readonly reason: SessionPersistenceNotice["reason"],
		readonly why: string,
		consequence = "the entries its storage does not hold are not saved",
	) {
		super(
			`Session ${sessionId} stops (${reason}): ${why}. OMP_SESSION_EXCLUSIVE=1 keeps it from moving to another id, so ${consequence}.`,
		);
		this.name = "SessionExclusiveStopError";
	}
}

/**
 * What {@link SessionManager.close} rejects with when {@link SESSION_CLOSE_DRAIN_BOUND_MS} passed while a write
 * of this session, of a session the manager left, or of one of their subagents' transcripts was still queued.
 * The close's cleanup ran and the process may exit, so this does not stop an exit: it says which sessions the
 * store may not hold the last writes of, since no caller may take such a close for a clean one.
 */
export class SessionCloseNotDrainedError extends Error {
	constructor(
		readonly paths: readonly string[],
		readonly boundMs: number,
		/** The wait that ran out: an operator must know which wait held, not only which path. */
		readonly wait?: string,
	) {
		super(
			`Session close gave up after ${boundMs} ms${wait ? ` at ${wait}` : ""}: the store still had a write queued on ${paths.join(", ")}, which may not have landed. Those writes go on in the background, so a caller that exits on this loses them.`,
		);
		this.name = "SessionCloseNotDrainedError";
	}
}

/**
 * What {@link SessionManager.flush} rejects with once it has waited {@link SESSION_FLUSH_DRAIN_BOUND_MS} for the
 * writes it makes durable: `paths` are the ones that still had a write queued, and `wait` names the wait that ran
 * out. NO CALLER MAY TAKE THIS FOR DURABLE. The writes go on in the background, so a caller that stays open may
 * see them land; a caller that exits on it, or that drops what it was keeping for the write, loses them.
 */
export class SessionFlushNotDrainedError extends Error {
	constructor(
		readonly paths: readonly string[],
		readonly boundMs: number,
		/** The wait that ran out, one of {@link SESSION_WAIT}'s words. */
		readonly wait?: string,
	) {
		super(
			`Session flush gave up after ${boundMs} ms${wait ? ` at ${wait}` : ""}: the store still had a write queued on ${paths.join(", ")}, which may not have landed. Those writes go on in the background, so nothing here is durable yet.`,
		);
		this.name = "SessionFlushNotDrainedError";
	}
}

/**
 * The paths a close or a flush gave up on, for a caller that must say what may not have landed: a process about to
 * exit, above all. Empty for every other failure, which has a report of its own. An `AggregateError`'s members are
 * read too, since a dispose raises the close's failure and the kept writes' together.
 */
export function sessionWritesNotLanded(error: unknown): readonly string[] {
	if (error instanceof SessionCloseNotDrainedError || error instanceof SessionFlushNotDrainedError) {
		return error.paths;
	}
	if (error instanceof AggregateError) {
		return [...new Set((error.errors as unknown[]).flatMap(one => sessionWritesNotLanded(one)))];
	}
	return [];
}

/**
 * One call's deadline and the waits made under it, for a close, a flush or a switch. Each wait is named from
 * {@link SESSION_WAIT}; the first to run out is kept for the rejection. Work that did not end is kept too: it runs
 * on, neither cancelled nor dropped, and a later call waits for it rather than doing the work again. From
 * {@link SESSION_WAIT_NOTICE_AFTER_MS} the call says it is waiting, and says so again every
 * {@link SESSION_WAIT_NOTICE_EVERY_MS}: a bound is the last resort, and an operator should hear about a wait long
 * before it ends.
 */
class BoundedWaits {
	readonly #deadline: number;
	readonly #giveUp: (() => boolean) | undefined;
	readonly #timers: Array<ReturnType<typeof setTimeout>> = [];
	#waiting: string | undefined;
	/** The store operation the current wait is, when it is one ({@link within}). */
	#operation: SessionStoreWait | undefined;
	#expired: string | undefined;
	readonly abandoned: Array<Promise<unknown>> = [];

	constructor(
		readonly boundMs: number,
		options: {
			giveUp?: () => boolean;
			/**
			 * What to say while this call waits, with the store operation the wait is when it is one: a store that
			 * says that operation's waits itself ({@link SessionStorage.saysOwnWaits}) is not logged twice.
			 */
			tell?: (said: {
				line: string;
				wait: string;
				paths: readonly string[];
				waitedMs: number;
				operation: SessionStoreWait | undefined;
			}) => void;
			/** The paths with a write still queued, and how many writes, for the line this call says. */
			pending?: () => { paths: readonly string[]; writes: number };
		} = {},
	) {
		this.#deadline = Date.now() + Math.max(0, boundMs);
		this.#giveUp = options.giveUp;
		const tell = options.tell;
		const pending = options.pending;
		if (!tell) return;
		const started = Date.now();
		const say = () => {
			const now = pending?.() ?? { paths: [], writes: 0 };
			const where = now.paths.length > 0 ? now.paths.join(", ") : "the session's store";
			tell({
				line: `waiting for ${now.writes} write${now.writes === 1 ? "" : "s"} to land on ${where}`,
				wait: this.#waiting ?? SESSION_WAIT.ownWrites,
				paths: now.paths,
				waitedMs: Date.now() - started,
				operation: this.#operation,
			});
		};
		const says = sessionWaitSays();
		const first = setTimeout(() => {
			say();
			const again = setInterval(say, says.everyMs);
			again.unref();
			this.#timers.push(again);
		}, says.afterMs);
		first.unref();
		this.#timers.push(first);
	}

	/** What is left of this call's bound. */
	leftMs(): number {
		return Math.max(0, this.#deadline - Date.now());
	}

	/** The wait that ran out first, or `undefined` while every wait ended. */
	get expiredWait(): string | undefined {
		return this.#expired;
	}

	/** Name a wait that ran out with no promise of its own to hand over (a scan with a bound inside it). */
	noteExpired(what: string): void {
		this.#expired ??= `${what} (the call's bound)`;
	}

	/**
	 * `work`'s end under what is left of the bound; `what` names the wait, from {@link SESSION_WAIT}. `operation`
	 * says `work` is that store call and nothing else, so a store that logs that operation's waits
	 * ({@link SessionStorage.saysOwnWaits}) is not logged a second time from here.
	 */
	async within(
		what: string,
		work: Promise<unknown>,
		operation?: SessionStoreWait,
	): Promise<"done" | "timeout" | "claimLost"> {
		this.#waiting = what;
		this.#operation = operation;
		const outcome = await withinMs(work, this.leftMs(), this.#giveUp);
		if (this.#waiting === what) this.#operation = undefined;
		if (outcome !== "done") {
			this.#expired ??= `${what} (${outcome === "claimLost" ? "the session's claim is gone" : "the call's bound"})`;
			this.abandoned.push(work);
		}
		return outcome;
	}

	/** The wait this call is in now, for a caller that reports without one having run out. */
	get waitingAt(): string | undefined {
		return this.#waiting;
	}

	/** Stop saying that this call is waiting. Call it on every path out, success or failure. */
	stop(): void {
		for (const timer of this.#timers) {
			clearTimeout(timer);
			clearInterval(timer);
		}
		this.#timers.length = 0;
	}
}

/**
 * What {@link SessionManager.takeInForeignWrites} rejects with when the session's journal changed size since this
 * manager last read or wrote it and reading it failed: what another writer committed there (a patch that removed a
 * value, among others) is unknown.
 */
export class SessionForeignWritesUnreadError extends Error {
	constructor(
		readonly sessionFile: string,
		cause: unknown,
	) {
		super(`Session file ${sessionFile} changed since this process last read it, and reading it failed.`, { cause });
		this.name = "SessionForeignWritesUnreadError";
	}
}

/** An adopted foreign patch targets an entry before the resume cut and loading that prefix failed. */
export class SessionForeignPatchHistoryUnreadError extends Error {
	constructor(sessionFile: string, cause: unknown) {
		super(`Cannot read the older entries of ${sessionFile} to apply another writer's patch.`, { cause });
		this.name = "SessionForeignPatchHistoryUnreadError";
	}
}

export interface WithheldEntryInfo {
	conflictId: string;
	entryId: string;
	journal: { path: string; sessionId: string };
	takeLeftAvailable: boolean;
}

export interface LeftPreview {
	handle: object;
	fields: Record<string, unknown>;
}

export type ResolveWithheldChoice =
	| { kind: "keep" }
	| { kind: "retire" }
	| { kind: "replace"; text: string }
	| { kind: "take-left"; preview: LeftPreview };

type WithheldResolutionFailure = { ok: false; reason: "stale-conflict" | "source-unavailable" };
export type WithheldPreviewOutcome = { ok: true; preview: LeftPreview } | WithheldResolutionFailure;
export type ResolveOutcome =
	| { ok: true }
	| WithheldResolutionFailure
	| { ok: false; reason: "preview-changed"; preview: LeftPreview };

export class WithheldEntryWriteError extends Error {
	constructor(readonly entryId: string) {
		super(`Entry ${entryId} is withheld. Use /withheld to resolve it.`);
		this.name = "WithheldEntryWriteError";
	}
}

/**
 * Thrown when the store refuses an entry before it records any of it: nothing of the entry was written, so the
 * caller may append it again.
 */
export class SessionEntryRefusedError extends Error {
	constructor(message: string) {
		super(message);
		this.name = "SessionEntryRefusedError";
	}
}

/**
 * {@link SessionManager.rewriteEntries} refused in-place edits: another writer changed each entry too since this
 * session last loaded or wrote it. The journal and the session keep the other writer's value of each; `entries` holds
 * each edit as this session made it, by entry id.
 */
export class SessionEntryEditConflictError extends Error {
	readonly entryIds: string[];
	constructor(
		readonly entries: ReadonlyMap<string, SessionEntry>,
		options?: ErrorOptions,
	) {
		const entryIds = [...entries.keys()];
		super(
			`Another writer changed ${entryIds.length === 1 ? "entry" : "entries"} ${entryIds.join(", ")} too: the in-place edit was not saved, and the other writer's value stands.`,
			options,
		);
		this.name = "SessionEntryEditConflictError";
		this.entryIds = entryIds;
	}
}

class WithheldDestinationChangedError extends Error {}

/**
 * An entry another writer's records patched, as it stood before they applied: an assistant reply, its content cloned,
 * or a compaction's `preserveData`, cloned ({@link SessionManager.onForeignEntryPatches}).
 */
export type ForeignPatchedEntryBefore =
	| { readonly type: "message"; readonly message: SessionMessageEntry["message"] }
	| { readonly type: "compaction"; readonly preserveData: CompactionEntry["preserveData"] };

/**
 * A subscriber of {@link SessionManager.onForeignEntryPatches}: the ids of the entries another writer's records patched,
 * and, for those that are assistant replies or compactions, each as it stood before the patch.
 */
export type ForeignEntryPatchListener = (
	entryIds: ReadonlySet<string>,
	before: ReadonlyMap<string, ForeignPatchedEntryBefore>,
) => void;

export class CompactionInputsChangedError extends Error {
	constructor() {
		super("Session entries changed while preparing the compaction");
		this.name = "CompactionInputsChangedError";
	}
}

/**
 * Thrown by {@link SessionManager.forkFrom} when the fork source is missing.
 * The CLI maps this to a clean session-resolution failure at its own boundary
 * (this module must not import `main.ts`, where `SessionResolutionError` lives).
 */
export class ForkSourceNotFoundError extends Error {
	constructor(sourcePath: string) {
		super(`Session "${sourcePath}" not found.`);
		this.name = "ForkSourceNotFoundError";
	}
}

/**
 * What {@link SessionManager.createWithSessionId} did with a launcher-chosen id. Only `created`
 * wrote anything.
 * - `held`: a stored session already holds the id.
 * - `owned-elsewhere`: another live omp process owns the id.
 */
export type SessionIdCreation =
	| { status: "created"; manager: SessionManager }
	| { status: "held" }
	| { status: "owned-elsewhere" };

/**
 * Stores and navigates an append-only conversation journal.
 *
 * A session is a JSONL file: one header line followed by entries. Entries form a
 * tree by `(id, parentId)`, and the mutable leaf pointer selects which path is
 * active for future appends and for LLM context construction.
 *
 * Durability is software-crash safe but not power-loss safe: completed entries
 * (user/assistant/toolResult messages, tool_execution_start markers, custom
 * entries) are handed to the OS synchronously in-body on append and never
 * `fsync`'d. In-flight streaming text is intentionally not durable until
 * `message_end` persists the finished message.
 *
 * While an in-place atomic rewrite is publishing, a concurrent completed append
 * supersedes that publish with a synchronous full-body rewrite so the entry is
 * software-crash durable before the append returns; the abandoned atomic's
 * `commitGuard` then refuses to clobber the fresher body.
 *
 * During {@link moveTo}, appends write a full body to the live relocation path
 * (source until rename, destination once the rename has landed) so a crash mid-
 * move still preserves completed entries without recreating a vacated source.
 * A trailing atomic rewrite still rewrites the header cwd after the path is
 * repointed.
 */
export class SessionManager {
	/**
	 * Which way the loads of session transcripts in this process went: `partial` from the newest compaction on,
	 * `full` the whole transcript, `history` a completed on-demand splice, and `recovery` a snapshot-proof read
	 * attempted after the ordinary prefix disagreed with its record. For tests and measurements of resume reads.
	 */
	static readonly transcriptLoads = { partial: 0, full: 0, history: 0, recovery: 0 };
	/**
	 * Full-history retries by the reason the bounded reader could not answer, and reducer-window operations' local
	 * whole reads by the reason their window was refused ({@link readReducerWindow}). Keys are refusal reasons, not
	 * operation labels; a byte-limit reason includes its operation label when constructed.
	 */
	static readonly historyFallbacks: Record<string, number> = {};

	/**
	 * Resume records a write omitted, by fixed reason: a mask change, or a record of another session
	 * (`foreign-session`). No content or mask values are retained.
	 */
	static readonly storeMaskRecordOmissions = {
		"stored-entry-changed": 0,
		"written-entry-epoch": 0,
		"write-epoch": 0,
		"rewrite-epoch": 0,
		"base-state-literal": 0,
		/** A state a build made, from a base or from every entry, holds a literal outside a Hindsight scope. */
		"built-state-literal": 0,
		"base-rule-changed": 0,
		"encoded-state-literal": 0,
		"state-decode-failed": 0,
		"patch-source-changed": 0,
		"restored-provenance": 0,
		"foreign-session": 0,
		/** A scope a record stored masked must stay masked, and no key to mask it can be read or made. */
		"masked-scope-key": 0,
	};
	/** Complete-history rebuilds after the base-state literal or rule-identity check rejects a base; not record omissions. */
	static readonly storeMaskRecordFallbacks = {
		"base-state-literal": 0,
		"base-rule-changed": 0,
		"encoded-state-literal": 0,
		"state-decode-failed": 0,
	};
	/**
	 * Record builds that stored a Hindsight scope the mask holds in its masked form, so the record holds no part of it and
	 * resume still finds the scope's state. Counted per build, before the record's later checks.
	 */
	static storeMaskRecordMaskedScopes = 0;
	/**
	 * How often a held transcript that nothing wakes says it is still held (see `#armHeldEscalation`). A send runs
	 * only when another write lands on the store, so without this a quiet hold would report nothing at all.
	 */
	static heldTranscriptEscalateMs = 300_000;
	/** Lines conservatively left at an older epoch when a publish no longer describes the live entry generation. */
	static storeMaskEpochRetainedLines = 0;
	/** Loaded records a full rewrite kept because its own masking pass proved them unchanged, counted per walk. */
	static storeMaskRewriteKeptRecords = 0;
	/** First loaded-target identity checks before appended patches, including their synchronous masking cost. */
	static readonly storeMaskPatchChecks = { tests: 0, milliseconds: 0 };

	/**
	 * Each time a session read from its newest compaction on met its fence in this process
	 * ({@link SessionHistoryNotLoadedError}): in all, and by what was asked. For tests and measurements: a reader that
	 * meets it needs the entries before the cut.
	 */
	static readonly historyFenceHits: { total: number; byOperation: Record<string, number> } = {
		total: 0,
		byOperation: {},
	};

	#cwd: string;
	/** Additional workspace directories beyond cwd (multi-root). Normalized absolute, deduped, excludes cwd. */
	#additionalDirectories: string[] = [];
	#fallbackRuntimeOnly = false;
	#sessionDir: string;
	readonly #persist: boolean;
	readonly #storage: SessionStorage;
	readonly #blobs: BlobStore;

	#sessionId = "";
	/**
	 * Every file this manager went on from, by that file: the id the session there carried, and the order mark of
	 * that leave. By file, not by id: one id can be carried by two files. See {@link getLeftSessions}.
	 */
	readonly #leftSessions = new Map<string, { id: string; mark: number }>();
	/** The order mark of the latest leave recorded in {@link #leftSessions}; 0 before any. */
	#leftSessionsMark = 0;
	/**
	 * Parent-derived sibling family candidate stashed by the Task executor once
	 * the child session exists. Session-scoped and non-persisted: the header
	 * never sees it, and forks, moves, and new-session resets start without it.
	 */
	#taskSiblingCandidate: string | undefined;
	#sessionName: string | undefined;
	#titleSource: SessionTitleSource | undefined;
	#titleRevision = 0;
	/** Bumped by in-place entry updates, which a {@link SessionBodyStamp} cannot otherwise see. */
	#bodyRevision = 0;
	#contentRevision = 0;
	readonly #withheldChangeCallbacks = new Set<(state: { withheld: WithheldEntryInfo[] }) => void>();
	readonly #leftPreviews = new WeakMap<object, { conflictId: string; entry: SessionEntry }>();
	readonly #disputedValues = new Map<
		string,
		{ debt: OpenedForkDebt; base: SessionEntry; left: SessionEntry; right: SessionEntry }
	>();
	readonly #uncommittedResolutions = new Set<SessionEntry>();
	// The caches name the entries array they were derived from weakly: entries this manager stopped holding
	// (releaseRetainedEntries, a switch to another session) must stay collectable.
	#withheldView:
		| { entries: WeakRef<SessionEntry[]>; count: number; revision: number; state: WithheldState }
		| undefined;
	#compactionValidity:
		| {
				sessionId: string;
				entries: WeakRef<SessionEntry[]>;
				count: number;
				revision: number;
				history: SessionHistory | undefined;
				ids: ReadonlySet<string>;
		  }
		| undefined;
	/** Bumped each time the entries are read in whole ({@link loadRevision}). */
	#loadRevision = 0;
	/** Bumped each time the entries are replaced by entries read in whole ({@link readRevision}). */
	#readRevision = 0;
	/** The session reducers' states over this session's entries ({@link readReducer}). */
	readonly #reducerReads = new SessionReducerReads();
	/** The entries of `ids` from this manager's index, for a reducer state that names them ({@link readReducer}). */
	readonly #readEntries: SessionEntryReader = ids => ids.map(id => this.getEntry(id));
	readonly #journalHolder = new JournalHolder();
	get #sessionFile(): string | undefined {
		return this.#journalHolder.path;
	}
	/**
	 * The file {@link dropSession} deleted while it was current ({@link #endDroppedSessionFile}): a close after the
	 * drop drains that path, its delete and its claim's release, not every path of the store.
	 */
	#droppedSessionFile: string | undefined;
	#header!: SessionHeader;
	#titleUpdatedAt = "";
	#hasTitleSlot = true;
	/**
	 * The title that stands, set by a rename or taken from another writer's records, is owed to the store
	 * ({@link #storeOwedTitle}) while the newest owed store (`#titleOwedGeneration`) is past the newest done one
	 * (`#titleStoredGeneration`). A store writes the title as it stands when it runs, so it settles every store owed
	 * up to then. What a session owes is that session's: a manager that leaves it stores it there first and then
	 * drops what is left ({@link #settleOwedTitle}).
	 */
	#titleOwedGeneration = 0;
	#titleStoredGeneration = 0;
	#entriesArray: SessionEntry[] = [];
	#storedLines = new Map<string, StoredSessionLine>();
	/**
	 * Bumped by every replacement of the entry array. The durable frontier and
	 * a refused switch record the generation they describe instead of holding
	 * the array, so a replacement voids them and the old transcript stays
	 * collectable.
	 */
	#entriesGeneration = 0;
	get #entries(): SessionEntry[] {
		return this.#entriesArray;
	}
	set #entries(entries: SessionEntry[]) {
		const lines = new Map<string, StoredSessionLine>();
		for (const entry of entries) {
			const line =
				this.#index.get(entry.id) === entry
					? (this.#storedLines.get(entry.id) ?? storedSessionLine(entry))
					: storedSessionLine(entry);
			if (line) lines.set(entry.id, line);
		}
		this.#storedLines = lines;
		this.#entriesArray = entries;
		this.#entriesGeneration++;
	}
	#index = new SessionEntryIndex();
	#branchSelectionVersion = 0;
	/**
	 * Whether entries before the context cut move to a {@link ColdEntryStore}.
	 * Every persisted manager does; an in-memory one, or one opened with
	 * `coldStore: false`, holds every entry.
	 */
	readonly #coldStoreEnabled: boolean;
	/** The store new cold entries go to; created when the first entry turns cold. */
	#coldStore: ColdEntryStore | undefined;
	/** The model the cut was last computed for (see `coldCutPathIndex`); unset until a context build names one. */
	#coldCutModel: Model | undefined;
	/**
	 * The leaf, the entries, the newest compaction or the model changed since
	 * the cut was last applied: set by {@link #setLeaf} when the leaf moves,
	 * {@link #reindexEntries}, {@link #recordEntry} for a compaction,
	 * {@link #staleColdBoundary} when it adopts a model, and
	 * {@link #resetColdCut} when asked; cleared by {@link buildSessionContext}
	 * once the build that applies the cut made its entries whole and returned.
	 */
	#coldCutStale = false;

	/** A full body reached the session file and nothing has replaced it since; crosses the lazy file-creation gate. */
	#fileIsCurrent = false;
	/**
	 * Content or header changes no full rewrite has published yet (load
	 * migration or sanitize, `rewriteEntries()`, header edits, a new file).
	 * Appends leave it to the next full rewrite unless a PostgreSQL lease fence timed out.
	 */
	#rewriteRequired = false;
	/** What the session file durably holds; appends extend it and anything else republishes. */
	#durable: DurableFrontier | undefined;
	/** Outstanding confirmations of appends a deferring backend accepted. */
	readonly #pendingAppendConfirmations = new Set<Promise<void>>();
	/**
	 * Every other write this manager started that has not settled, each with the path it was begun on: a
	 * whole-body publish, of the file it holds now or of one it left (a branch: see
	 * {@link createBranchedSession}). A write is this manager's own by the write, not by its path: a close waits
	 * for these ({@link #settleOwnWrites}) and for nothing a later writer of any of those paths began. The path
	 * is for the report of a close that gives up on a write, never for deciding which to wait for.
	 */
	readonly #pendingOwnWrites = new Set<{ settled: Promise<void>; landed: Promise<boolean>; path: string }>();
	/** The refusal of the last close that ran out of its bound, which a later close answers with ({@link close}). */
	#closeRefusal: SessionCloseNotDrainedError | undefined;
	/**
	 * The work that close gave up waiting for, still running; a later close waits for it under its own bound. It
	 * resolves `true` only when every piece of that work settled SUCCESSFULLY: a write that settled by failing is
	 * a write the store does not hold, and a close that answered success on it would lose it silently.
	 */
	#closeOutstanding: Promise<boolean> | undefined;
	/**
	 * Set while a close that gave up keeps this session's claim for work of its own that still runs: the check the
	 * claim owes a read adopted with no claim held, or the close's own publish behind it. That work can still
	 * write, and a write may land only under a claim this process holds. It settles once the work has settled and
	 * its outcome has decided the claim ({@link #keepClaimUntilSettled}).
	 */
	#closeKeptClaim: Promise<void> | undefined;
	/**
	 * The write failures the close's own earlier phases took out of the store ({@link #closeLocked} drains the
	 * closing path before the close's report runs). A drain TAKES the failure it reports: once taken, no later
	 * drain, no scan and no {@link SessionStorage.refusedWritePaths} can show it, so a phase that swallowed one
	 * left the close with nothing to name. The close names these with its own, each under the path it drained
	 * (or the path the store recorded it under, {@link SessionStorage.refusalPath}).
	 */
	readonly #closeDrainTook: { path: string | undefined; error: unknown }[] = [];
	/**
	 * The unsaved entries a {@link newSession} refused to abandon, as the
	 * entries generation and length then; a second call for the same entries
	 * switches anyway.
	 */
	#refusedSessionSwitch: { generation: number; count: number } | undefined;
	/**
	 * Set while {@link dropSession} deletes the current session file. Until it
	 * settles nothing writes that path: appends stay in memory past the
	 * durable frontier, a rewrite only records that it is owed, and a title
	 * change only records that its title slot is owed.
	 */
	#pendingDrop: PendingDrop | undefined;
	/**
	 * The load of this manager's scope ({@link loadSessionScope}) that its synchronous writes wait for: started
	 * when a key-indexed store had not loaded a file the manager is to write (a session created where the launch
	 * loaded nothing, a branch, a sibling), which it loads by its key; `undefined` once it lands. The load then
	 * brings the session file up to date; {@link flush}, {@link close} and every call that resets or replaces the
	 * entries ({@link newSession}, a switch, {@link fork}, {@link createBranchedSession}) wait for it.
	 */
	#scopeLoad: Promise<void> | undefined;
	/**
	 * The last {@link #scopeLoad} that failed, with the file it loaded; `undefined` once a later one lands. While it
	 * names the session file and entries wait unwritten, a call that resets or replaces them loads again first, and
	 * fails with the load's failure when that load fails too ({@link #writeEntriesWaitingForLoad}).
	 */
	#failedScopeLoad: { file: string; error: Error } | undefined;
	/**
	 * The files whose key scope this manager holds in its store, one hold each ({@link SessionStorage.holdPath}):
	 * each file it opened or switched to by a load of its key. A close that lands gives every one back.
	 */
	readonly #heldPaths = new Set<string>();
	/**
	 * Settles when the authoritative repair in flight ends. The repair runs
	 * off the disk queue, so {@link dropSession} waits for it here.
	 */
	#authoritativeRepair: Promise<void> | undefined;
	/** Malformed records the loader skipped for the current session file; reported by `/dump anon`. */
	#loadedMalformedRecords = 0;
	/** Byte length this manager last loaded or durably wrote; `null` means the path was absent. */
	#expectedDiskSize: number | null = null;
	/**
	 * The read the manager adopted for {@link #sessionFile}, which the claim, once held, checks the store still holds
	 * ({@link #reloadIfWrittenElsewhere}); undefined when the manager wrote the session itself or adopted no read.
	 */
	#adoptedRead: (AdoptedRead & { file: string }) | undefined;
	/**
	 * The check ({@link #reloadIfWrittenElsewhere}) that a claim owes the read this manager adopted at `file` for
	 * session `sessionId` with no claim on it held: every claim runs it once held, before a write states a size. `leaf`
	 * is the leaf that read gave, and `run` the check in flight. Undefined for a read adopted under its claim, once the
	 * check ran, and on a store that claims nothing.
	 */
	#claimRecheck: { file: string; sessionId: string; leaf: string | null; run: Promise<void> | undefined } | undefined;
	/**
	 * The wait for that check that a write's claim started ({@link #waitsForClaimRecheck}): the entries recorded
	 * meanwhile wait in memory, and its end writes them, by a whole rewrite where a rewrite gave way to it (`rewrite`).
	 * {@link flush}, {@link close} and every call that resets or replaces the entries wait for it
	 * ({@link #claimRecheckSettled}). `settled` never rejects.
	 */
	#claimRecheckWait: { settled: Promise<void>; rewrite: boolean } | undefined;
	/**
	 * Every run of that check until it settles ({@link #recheckUnderClaim}), whichever claim started it: a write's,
	 * which {@link #claimRecheckWait} also tracks with the write it holds, or an explicit claim's
	 * ({@link claimOpenedSession}), which nothing else tracks. Each can still move the session and write, so
	 * {@link close} waits for them, and keeps the claim while one runs on ({@link #claimChecksSettled}).
	 */
	readonly #claimChecks = new Set<Promise<void>>();
	/**
	 * Ids of the entries whose line, as this manager last loaded or wrote it,
	 * holds {@link TRANSCRIPT_READ_CAP} bytes or more, newline aside: a collab
	 * guest cannot fetch such a line, so {@link patchEntries} rewrites the file
	 * rather than leave it whole under a record.
	 */
	#oversizedLines = new Set<string>();
	/**
	 * Generation of the latest deferred publish queued on a `defersSyncPublish`
	 * backend. A deferred-rewrite confirmation older than the latest queued
	 * publish is stale (the backend no longer holds its body) and must record
	 * nothing (rvEW).
	 */
	#deferredPublishGen = 0;
	/**
	 * Path of the latest deferred publish while the backend has neither
	 * confirmed nor rejected it. A synchronous rewrite of that path queues
	 * nothing meanwhile: it could only carry the last confirmed size, which
	 * the store's queue-time check rejects against this manager's own
	 * queued body. The publish's confirmation re-issues the transcript
	 * instead, carrying the size the backend confirmed; an atomic rewrite
	 * waits for that confirmation before taking its size.
	 */
	#unconfirmedPublishPath: string | undefined;
	/**
	 * A write owed after {@link seal}, which refuses it: a deferred publish's
	 * confirmation found the transcript had outgrown the body it confirmed, or
	 * the scope load that unsaved entries waited for ({@link #startScopeLoad})
	 * landed. {@link close} publishes the transcript once its drain settles.
	 */
	#closeOwesPublish = false;
	/**
	 * The journal whose claim's check, run once the session was sealed, found another writer replaced it
	 * ({@link #onJournalReplaced}): a sealed session moves to no sibling, so it writes nothing more there, the
	 * terminal write of {@link close} included, and that close rejects ({@link SessionJournalReplacedError}).
	 */
	#sealedJournalReplaced: string | undefined;
	/** Lazy gate crossed (ensureOnDisk / loaded file): every entry must persist from now on. */
	#forceFileCreation = false;
	/**
	 * Armed only when this manager observed a draft sidecar lifecycle that
	 * materialized an otherwise metadata-only session file. Explicit
	 * ensureOnDisk() callers (ACP session/new, handoff) must survive close().
	 */
	#draftOnlySessionCleanupArmed = false;
	/**
	 * The session file this manager created empty ({@link startedSessionFile}): set only by `#resetToNewSession` at a
	 * path it made; cleared by a caller that then fills the session from another (`forkFrom`, `persistCopy`), by
	 * every change of file, and ({@link #dropStartedSessionFile}) at the start of every switch, fork, branch to a new
	 * file, move, rollback, drop or close, at a lost ownership, and at a reload that is not a reread of its own session
	 * under its kept claim.
	 */
	#startedSessionFile: string | undefined;
	/** The origins {@link #preCutUsageOrigins} decoded, with the resume record they came from. */
	#preCutOrigins: { record: unknown; origins: Record<string, true> | undefined } | undefined;
	/**
	 * The session id `#resetToNewSession` created with {@link #startedSessionFile}: a load that adopts another id at
	 * the same path (a missing or empty journal gets a new one) ends the mark at once, before the load returns.
	 */
	#startedSessionId: string | undefined;
	/** How many times {@link restoreState} rolled this manager back ({@link rollbackCount}). */
	#rollbacks = 0;

	/**
	 * Collab replication tap: invoked for every appended entry with the
	 * in-memory (pre-blob-externalization) entry, so inline images survive.
	 */
	onEntryAppended?: (entry: SessionEntry) => void;

	#turnBudgetTotal: number | null = null;
	#turnBudgetHard = false;
	#turnOutputBaseline = 0;
	#turnEvalOutput = 0;

	/** The single open append writer; the manager only ever writes one file at a time. */
	#writer: SessionStorageWriter | undefined;
	/**
	 * What the store held when this session's close was refused; set only while the transcript is held
	 * (see {@link #hold}).
	 */
	#heldBasis: StoredTranscriptState | undefined;
	/** Names the current hold in its lines: one process can hold one path twice, so the path does not name it. */
	#heldId: string | undefined;
	/**
	 * What a send decided, when it found the stored bytes neither this manager's own nor provably another
	 * writer's: the stored state it read and the body it compared it with. While all of it holds, a later send
	 * has nothing new to decide (see {@link #unclaimedStill}).
	 */
	#heldUnclaimed:
		| {
				size: number | null;
				fingerprint: string | null;
				left: StoredTranscriptState["kind"];
				file: string | undefined;
				fence: number | null;
				generation: number;
				entryCount: number;
				revision: number;
				prefix: string;
		  }
		| undefined;
	/** The send the store queue started for this session, while it runs (see {@link #sendOnce}). */
	#storeSend: Promise<boolean> | undefined;
	/**
	 * Passes of the body a held send handed to the store and could not confirm: its read-back failed, or found
	 * none of them. The store may hold any of them, and these are this manager's only evidence that it does; a
	 * later send that cannot recognise the body it stored itself reads it as another writer's and drops the hold
	 * over bytes it wrote. They outlive the send that wrote them and end with the hold ({@link #unhold}), at most
	 * {@link HELD_WRITTEN_PASSES} of them, the most recent first.
	 */
	#heldWrittenPasses: SessionBodyPass[] = [];
	/** When the current hold began, for the age its lines carry; unset while nothing is held. */
	#heldSince: number | undefined;
	/** How many sends have read the store for the current hold, as its lines report it. */
	#heldChecks = 0;
	/** The timer that says a hold is still open while no write lands to drive a send; ends with the hold. */
	#heldEscalation: NodeJS.Timeout | undefined;
	/**
	 * How many times this manager has said that a journal of its settled (see {@link #settleJournal}). A close that
	 * holds its transcript reads it to learn whether the hold's end already said so (see {@link close}).
	 */
	#journalSettles = 0;
	/** This manager in {@link liveSessionManagers} while it writes a journal, until {@link seal}. */
	#liveRef: WeakRef<SessionManager> | undefined;
	/**
	 * While a move of the parent session's tree carries this subagent transcript (see {@link #holdLiveTranscripts}):
	 * settles once the transcript is named where the tree is.
	 */
	#treeMoveHold: Promise<void> | undefined;
	/** Sealed by {@link releaseRetainedEntries}: every later append/title/rewrite is a dropped no-op. */
	#released = false;
	/** Set by {@link releaseRetainedEntries}: `#entries` was cleared, so `#serializeBody()` is no longer authoritative. */
	#entriesReleased = false;
	/** Set by {@link seal} with `keepEntries`: the end of a hold does not release the entries. */
	#keepsEntries = false;
	/**
	 * Set by a {@link close} that failed and left the store of older entry bodies open, for the transcript
	 * it holds (see {@link #hold}) or for an owner that keeps the entries (see {@link seal}): releasing the
	 * entries closes that store, as the close would have (see {@link releaseRetainedEntries}).
	 */
	#closeLeftColdStore = false;
	/** Serializes async disk work (flush/close/atomic rewrite). Appends are synchronous and bypass it. */
	#diskTail: Promise<void> = Promise.resolve();
	#diskFailure: Error | undefined;
	#diskFailureLogged = false;
	/**
	 * Failures noted for this session file so far. A latched error does not tell one write from the next: an
	 * indeterminate failure stays latched ({@link #noteDiskFailure}), so every refusal after it reports the error
	 * that was already there. A caller that reads this before and after its own write learns whether a write
	 * failed while it ran ({@link getPersistenceFailureCount}).
	 */
	#diskFailureCount = 0;
	/** Set by {@link leaveFailureReportsToOwner}: the owner reports this writer's failures, which it does not log. */
	#ownerReportsFailures = false;
	/** FIFO reservation for atomic batches and authoritative recovery. */
	#atomicPersistenceTail: Promise<void> = Promise.resolve();
	/** Observer notifications withheld until their entries are proven durable. */
	#pendingDurabilityNotifications: SessionEntry[] = [];
	/** Bumped on every sync rewrite / chain reset so stale queued tasks become no-ops. */
	#diskEpoch = 0;
	/**
	 * Epoch of the in-flight atomic rewrite, or `null` when no rewrite is running.
	 * The fence in {@link #appendToSessionFile} only applies while this matches
	 * `#diskEpoch`: once a synchronous rewrite (`flushSync` → `#rewriteSynchronously`)
	 * bumps the epoch, the pending atomic publish is guaranteed to abandon via
	 * its `commitGuard`, and appends can safely take the hot path against the
	 * freshly-published file.
	 */
	#atomicRewriteFenceEpoch: number | null = null;
	/** Set by synchronous appends that land while an atomic replacement is active. */
	#atomicRewriteDirty = false;
	/**
	 * Active {@link moveTo} relocation. Concurrent completed appends write a
	 * full body to the live path, which its `phase` decides
	 * ({@link #liveRelocationWritePath}). Never recreates a vacated source.
	 * `null` outside an active relocation.
	 */
	#sessionFileRelocating: SessionFileRelocation | null = null;
	/** Settles (never rejects) when the {@link moveTo} in flight has, whatever its outcome. */
	#moveInFlight: Promise<void> | undefined;
	/** Atomic entry batch currently staged for a full-file commit. */
	#atomicEntryBatch: AtomicEntryBatch | undefined;

	#artifactManager: ArtifactManager | null = null;
	#artifactManagerSessionFile: string | null = null;
	#adoptedArtifactManager: ArtifactManagerApi | null = null;
	#inMemoryArtifacts: Map<string, string> | null = null;
	#inMemoryArtifactCounter = 0;

	#suppressBreadcrumb = false;
	/** `secrets.maskSessionStore` and agent dir of the session this manager writes for ({@link setStoreMasking}). */
	#storeMasking: StoreMaskingBinding | undefined;
	/**
	 * Shared provenance cell for the current journal; shared with snapshots and handover clones, preserved
	 * across moves, rollbacks, same-journal reloads, and reclaims, and replaced for a new or unrelated journal.
	 */
	#journalProvenance: JournalProvenance = createJournalProvenance();
	/** The journal this manager holds, for a compaction summary's link to its compaction ({@link getJournal}). */
	#journal: Journal = {};
	/** The shared cell's `wholeRevision` at which this manager's journal view was established or refreshed. */
	#provenanceWholeRevision = 0;
	/** The shared cell's `patchRevision` at which this manager's journal view was established or refreshed. */
	#provenancePatchRevision = 0;
	/** True when this manager's view was captured/restored while already invalid or during an active write. */
	#provenanceInvalid = false;
	/**
	 * The epoch and provenance revision each line was written or classified under, by this manager or by the
	 * one a restored snapshot came from (epochs are process-wide); parsing, patching and cold conversion
	 * preserve entry identity.
	 */
	#lineMaskEpochs = new WeakMap<object, EntryMaskProvenance>();
	/** Recorded here but not necessarily handed to storage yet: checked at their eventual write. */
	#recordedHere = new WeakSet<object>();
	/** Entries whose stored provenance is untrusted on this manager (e.g. pending at capture or already stale). */
	#untrustedEntries = new WeakSet<object>();
	/** Per-target patch revisions accepted by this manager for patches it issued itself. */
	#acceptedEntryPatchRevisions = new WeakMap<object, number>();
	#patchMasks = new WeakMap<object, PatchedEntryMask>();
	/** Patches prepared from current state yield to a competing writer that lands first. */
	#preparedPatches = new WeakSet<readonly EntryPatch[]>();
	#preparedPatchRecords = new WeakSet<SessionEntry>();
	/** Body edits with no replay record, until a whole write that includes their revision succeeds. */
	#pendingInlineEdits = new WeakMap<SessionEntry, number>();
	/**
	 * Each whole entry's {@link entryContentDigest} as this manager last loaded, appended, took in or wrote it: the base
	 * that tells a direct in-place edit, which {@link rewriteEntries} announces with no registration. An entry without
	 * one (a cold entry, a copy) counts as unedited.
	 */
	#entryBases = new WeakMap<SessionEntry, bigint>();
	/** One map per {@link rewriteEntries} in flight: the direct edits it was refused, by entry id, as this session made them. */
	#editConflictSinks = new Set<Map<string, SessionEntry>>();
	/**
	 * A record's build epoch and provenance revision belong to its compaction, not its transient record object.
	 * Sealing ranges, dropping the id set for the cap and refreshing carried entries therefore preserve it;
	 * a loaded or copied compaction has none.
	 */
	#recordMaskEpochs = new WeakMap<object, EntryMaskProvenance>();
	/** Outer whole-write token held by `#moveTo` across relocation and its trailing atomic rewrite. */
	#relocationWriteToken: WholeWriteToken | undefined;
	/** Active whole-journal write tokens opened by this manager (settled tokens are removed). */
	#ownActiveWholeTokens = new Set<WholeWriteToken>();
	/** Active in-place patch tokens opened by this manager (settled tokens are removed). */
	#ownActivePatchTokens = new Set<PatchWriteToken>();
	/**
	 * The last breadcrumb this manager wrote marked a lazy fresh session whose
	 * JSONL is not yet on disk. Publication clears this state so a later external
	 * deletion does not preserve the boundary. Delayed held confirmation only
	 * re-stamps a still-matching fresh crumb, leaving later pointers alone.
	 */
	#breadcrumbFresh = false;
	#sessionNameChangedCallbacks = new Set<() => void>();
	#foreignEntryPatchCallbacks = new Set<ForeignEntryPatchListener>();
	#persistenceErrorCallbacks = new Set<(error: Error) => void>();
	#persistenceNoticeCallbacks = new Set<(notice: SessionPersistenceNotice) => void>();
	/** Told while a close, a flush or a switch of this session waits for writes ({@link onWaitNotice}). */
	readonly #waitNoticeCallbacks = new Set<(line: string) => void>();
	/**
	 * Observers of the journal this manager writes moving to another path or
	 * another session. Whoever published this manager's file keeps its copy
	 * current from here: the agent registry carries it as the running agent's
	 * `sessionFile`, and a roster scan reads that to tell which session runs a
	 * transcript, so a stale copy hides the agent under one name and answers
	 * for it under another.
	 */
	#sessionFileChangedCallbacks = new Set<() => void>();
	/** {@link onSessionRelocated} listeners: the same transcript, written at another path. */
	#sessionRelocatedCallbacks = new Set<(from: string, to: string) => void>();
	/** Observers of {@link startedSessionFile} turning false at the same file ({@link onStartedSessionFileLost}). */
	#startedSessionFileLostCallbacks = new Set<() => void>();
	/** Every notice raised so far, replayed to each later subscriber. */
	#persistenceNotices: SessionPersistenceNotice[] = [];
	/**
	 * This process's ownership claim on the session it last wrote or opened
	 * for writing, keyed by session id so every path to the journal meets it.
	 * `release` is unset while another live process holds the session, after
	 * {@link close} gave the claim up, and once the claim was lost.
	 */
	#sessionClaim: { sessionId: string; release: (() => void) | undefined } | undefined;

	/** The writer claim this manager holds on its current session, or none. */
	#heldClaim(): { sessionId: string; release: (() => void) | undefined } | undefined {
		const claim = this.#sessionClaim;
		return claim?.release && claim.sessionId === this.#sessionId ? claim : undefined;
	}
	/**
	 * Set once an `OMP_SESSION_EXCLUSIVE=1` session began to stop (see {@link #stopExclusive}): what a flush or close
	 * that finds an entry unsaved rejects with, once `announced` (the stop line is on stderr), and whether the seal
	 * dropped an entry appended after the stop.
	 */
	#exclusiveStop: { error: SessionExclusiveStopError; announced: Promise<void>; dropped: boolean } | undefined;
	/**
	 * The entries the last load or whole take-in read from storage, by file, entries generation and count: storage
	 * holds each of them, also when the load leaves no durable frontier (a migrated file, a torn last record, an
	 * unknown size), until the array is replaced, the session moves to another file, or an entry is appended.
	 * `migrated` where the load migrated them, so that no line of the store reads as the entry built from it. A
	 * take-in's size lets a title store check its journal even after a rewritten line makes the append frontier
	 * unusable.
	 */
	#loadedEntries: { file: string; generation: number; count: number; migrated: boolean; size?: number } | undefined;
	/**
	 * Set while this manager holds its session from a compaction's cut on: what the entries before the cut give it,
	 * and where {@link loadHistory} reads them. `#entries` then holds the entries from the cut on, and every count of
	 * them (the durable frontier, {@link #loadedEntries}) counts from the cut.
	 */
	#history: SessionHistory | undefined;
	/** The {@link loadHistory} of {@link #history} in flight. */
	#historyLoad: Promise<void> | undefined;
	/**
	 * An atomic rewrite queued by a synchronous write that needs older history
	 * or to retry a PostgreSQL lease fence timeout. Failures are latched for flush and close.
	 */
	#pendingWholeRewrite: Promise<void> | undefined;
	/**
	 * A move off `file` (session `sessionId`) that a session read from its newest compaction's cut on owes: a write, a
	 * refused claim or a lease loss found another writer owning the file while the entries before the cut were not
	 * read. The move changes the id and the file and publishes the sibling whole, so it waits for that read; until then
	 * nothing writes `file` ({@link #sessionOwnedElsewhere}), sealed or not. Cleared by the move and by a switch.
	 */
	#moveOffOwed: { file: string; sessionId: string } | undefined;
	/** How many times {@link close} has begun: a file-lease wait that began before a close ends without the claim. */
	#closes = 0;
	/** A subagent transcript's follow of its parent session to the sibling it moved to (see {@link #followParentMove}). */
	#parentMoveFollow: Promise<void> | undefined;
	/** The transcript {@link #parentMoveFollow} was started for (see {@link #parentMoveFollowOfThisFile}). */
	#parentMoveFollowFile: string | undefined;
	/** The {@link #switchGeneration} {@link #parentMoveFollow} was started in. */
	#parentMoveFollowGeneration: number | undefined;
	/**
	 * Bumped where a switch ({@link setSessionFile}) sets the new file. A parent follow started before carries the old
	 * value and moves nothing (see {@link #switchedSince}): after a switch away and back to the same path, its check of
	 * the path alone would still pass.
	 */
	#switchGeneration = 0;
	/**
	 * The session the switch in progress leaves, from its read of that session until the load sets the new file.
	 * Meanwhile `#sessionFile` and `#sessionId` still name the session left, and a write lands there. A move off it in
	 * that time (a write's, a lease loss's, a follow's or a queued-conflict recovery's) sets `left` to the sibling it
	 * makes, so the switch records that sibling as the session it leaves.
	 */
	#activeSwitch: { left?: { id: string; file: string } } | undefined;
	/**
	 * The subagent transcript a switch adopted under a refused claim, while its parent follow has not yet forked or
	 * moved it: it was never this manager's, so a switch away from it before then records it as left no more than the
	 * fork does.
	 */
	#heldAdoptionFile: string | undefined;
	/** A recovery of a write conflict a deferred-publish store reported for a queued write (see {@link #recoverQueuedConflict}). */
	#queuedConflictRecovery: Promise<void> | undefined;
	/**
	 * The journal whose queued-write conflicts were recovered (its content read and taken in) since a publish of it
	 * last landed, and how many: evidence that another writer races this session's publishes of *that* journal, so
	 * past the bound the next recovery of it reads it, takes it in, and moves off as contested. A session the
	 * manager switched to starts at none of it.
	 */
	#queuedConflictRecoveries: { journal: JournalKey; count: number } = { journal: NO_JOURNAL, count: 0 };
	/**
	 * The journal a conflict recovery could not read: this manager no longer knows what it holds, so nothing may be
	 * written to it before it is read again. The size this manager remembers cannot stand in for that read: another
	 * writer's body of the same size would pass the store's check and be overwritten (see {@link #takeInJournalSync}).
	 */
	#unreadJournal: JournalKey | undefined;
	#forkBases = new ForkBaseStore();
	#forkDebts: OpenedForkDebt[] = [];
	#forkReadInFlight: OpenedForkDebt | undefined;
	/** The first debt's read completed. Only a landed body carrying its results settles it. */
	#forkTakenIn = false;
	/** A debt gets one immediate retry of a failed read, then waits for the next write. */
	#forkReconcileRetried = false;
	#localEntryChanges = new Map<string, LocalEntryChange>();
	readonly #localPatchOrigins = new WeakMap<SessionEntry, ReadonlyMap<string, number>>();
	/** Numbers each in-place change this manager makes, so a publish clears only the changes its body carried. */
	#localChangeSeq = 0;
	/** The files this manager moved off, so a conflict a write to one reports retries at the sibling it went on in. */
	readonly #movedOffFrom = new Set<string>();
	/** The id the session had in each notice's `from`, for a move to a sibling under a new id ({@link movedOffSessionId}). */
	readonly #movedOffSessionIds = new WeakMap<SessionPersistenceNotice, string>();
	/** Write conflicts a recovery took over: the store's drain reports them again, and they are no failure. */
	readonly #takenOverConflicts = new WeakSet<Error>();
	/**
	 * Set once a running agent loop took this manager over
	 * ({@link claimForWriting}). Every session it switches to afterwards is
	 * claimed as that loop writes it, rather than waiting for the first append.
	 */
	#writerOwned = false;
	/**
	 * Journals this manager handed to a clone of itself
	 * ({@link cloneCurrentSession}), by session id, while that clone still
	 * writes them. Read by {@link #reclaimsJournalHandedToClone} so coming back
	 * to such a session is not refused as a second writer. Weak, so a clone
	 * nobody holds any more cannot keep its entry alive.
	 */
	#journalsHandedToClones = new Map<string, { sessionFile: string; clone: WeakRef<SessionManager> }>();
	/**
	 * The background artifact copy a move or branch to `sessionFile` started (see
	 * {@link #leaveJournal}, {@link createBranchedSession}). Never rejects.
	 */
	#pendingArtifactCopy: { sessionFile: string; done: Promise<void> } | undefined;
	/**
	 * The closes of the writers {@link #closeWriterEventually} let go of, until each settles: a delete of the file one
	 * wrote ({@link deleteRolledBackSessionFile}) waits for them, or a queued line could create the file again.
	 */
	readonly #writersClosing = new Set<Promise<void>>();
	/**
	 * The path of a session {@link open} started fresh there ({@link SessionManager.openFresh}), while no publish of
	 * it has landed: the store was asked for no transcript there and its first write states that it must hold none
	 * ({@link #expectedDiskSize} `null`). Until a publish lands ({@link #recordPublish}), a refused write of it says
	 * another session's transcript is there, and this session goes on in a sibling
	 * ({@link #moveOffUnpublishedFresh}); no size the store's view reports is adopted for it; and a close publishes
	 * it, since a seal can have skipped its queued write.
	 */
	#unpublishedFreshPath: string | undefined;
	/** Moves {@link #moveOffUnpublishedFresh} made, bounded as a write conflict's recoveries are. */
	#freshCollisions = 0;
	/**
	 * Counts the changes to what a body's prefix carries — the header and the title slot — that no body published
	 * since: a change a session with an unpublished first write kept for that write ({@link #queuedHeaderRewrite}),
	 * and a title change whose own write leaves the stored prefix behind ({@link #persistTitleChangeEntry}). A
	 * publish records the revision its body held, so a change the publish predates is still owed
	 * ({@link #owesHeaderPublish}) and {@link close} writes it.
	 */
	#headerRevision = 0;
	/** The header revision the last body published at the session file carried. */
	#publishedHeaderRevision = 0;
	/** The newest {@link #bodyRevision} a body published at the session file was serialized at. */
	#publishedBodyRevision = 0;
	/**
	 * Former paths to revisit after a first-write collision, even if this journal moved again after publishing.
	 * A child may publish later than its parent's move, so flush and close repeat the carry.
	 */
	readonly #unpublishedMoves: Array<{ from: string; to: string }> = [];
	/**
	 * The journal the pending carries belong to: the session id this manager held when it left those paths, and the
	 * file it held them under. Both are required again before a carry runs, which is the identity
	 * `sameAsPriorJournal` compares for a reload ({@link #setSessionFile}): an id alone accepts an independent copy
	 * of this journal, which is another session's transcript and owes nothing to the paths this one left. A reload
	 * of the same journal keeps the carries, a later move carries them under the sibling, and a `/new` or a switch
	 * to another stored journal drops them (see {@link #carryChildrenOfUnpublishedMoves}).
	 *
	 * `stamp` is the rest of the header this journal was stamped with ({@link carriedJournalStamp}), because the file
	 * comparator answers path equality first and so cannot tell this journal from a transcript another writer
	 * published at the same pathname (`isSameJournalFile`, session-storage.ts: "path equality answers the usual
	 * case"). An inode is no help either, because this session's own publish renames a new file over its path.
	 */
	#carryJournal: { id: string; file: string; stamp: string } | undefined;
	/**
	 * The body this carry last published at each destination, recorded by size, digest and title metadata.
	 * A refresh supplies that comparison under the store's write fence (see {@link placeCarriedTranscript}).
	 */
	readonly #carriedVersions = new Map<string, CarriedVersion>();
	/**
	 * The carry running now, if any. {@link flush} and {@link close} both carry, and a close that overlapped a
	 * flush had its own publish refused by its sibling's — each holding the length the other had just replaced —
	 * and resolved as done, which drops the records between them with nothing left to retry. The carries of one
	 * manager therefore run one after another, and the later one reads the source the earlier one left.
	 */
	#carryInFlight: Promise<void> | undefined;

	private constructor(
		cwd: string,
		sessionDir: string,
		persist: boolean,
		storage: SessionStorage,
		coldStore: boolean = persist,
	) {
		this.#cwd = cwd;
		// Absolute, so session files (and `PI_SESSION_FILE` in bash and eval) stay
		// valid after a command changes directory: `--session-dir` may be relative.
		this.#sessionDir = sessionDir ? path.resolve(sessionDir) : sessionDir;
		this.#persist = persist;
		this.#storage = storage;
		// A storage that keeps blobs beside the local store (SQL) gets each one a session
		// persists and cannot draw again, landed before the transcript write that names it,
		// in this session's turn: the file it writes now.
		this.#blobs = new BlobStore(getBlobsDir(), storage.blobTier, () => this.#sessionFile);
		this.#coldStoreEnabled = coldStore;
		if (persist) {
			this.#liveRef = new WeakRef(this);
			liveSessionManagers.add(this.#liveRef);
		}

		if (persist && sessionDir) {
			try {
				this.#storage.ensureDirSync(this.#sessionDir);
			} catch (error) {
				// A store that refuses the directory (full, read-only, denied)
				// refuses the session's writes too. Every store write makes its
				// directory, so the first one does, and its refusal is latched,
				// reported and retried as any refused write is: the session
				// starts. Any other error stops the start, as before.
				if (!isSessionStoreWriteRefusal(error)) throw error;
			}
		}
	}

	#rememberBreadcrumb(cwd: string, sessionFile: string, fresh = false): void {
		this.#breadcrumbFresh = fresh;
		if (this.#suppressBreadcrumb) return;
		writeTerminalBreadcrumb(cwd, sessionFile, fresh, {
			remoteStorage: !(this.#storage instanceof FileSessionStorage),
		});
	}

	/** {@link #rememberBreadcrumb} with its file operations on the thread pool, for a caller that can await (a move). */
	async #rememberBreadcrumbAsync(cwd: string, sessionFile: string): Promise<void> {
		this.#breadcrumbFresh = false;
		if (this.#suppressBreadcrumb) return;
		await writeTerminalBreadcrumbAsync(cwd, sessionFile, false, {
			remoteStorage: !(this.#storage instanceof FileSessionStorage),
		});
	}

	/**
	 * Re-stamp this manager's fresh-session breadcrumb as non-fresh once the
	 * session has materialized on disk, preserving ordinary publication behavior.
	 */
	#materializeBreadcrumb(): void {
		if (!this.#breadcrumbFresh || !this.#sessionFile) return;
		this.#rememberBreadcrumb(this.#cwd, this.#sessionFile, false);
	}

	/**
	 * Complete a sealed or held first publication without replacing a newer
	 * terminal pointer. Local freshness ends even when that pointer moved on.
	 */
	#materializeOwnFreshBreadcrumb(): void {
		if (!this.#breadcrumbFresh || !this.#sessionFile) return;
		this.#breadcrumbFresh = false;
		if (this.#suppressBreadcrumb) return;
		materializeTerminalBreadcrumb(this.#cwd, this.#sessionFile, {
			remoteStorage: !(this.#storage instanceof FileSessionStorage),
		});
	}

	#clearDiskError(): void {
		this.#diskFailure = undefined;
		this.#diskFailureLogged = false;
		if (!this.#heldBasis) this.#leaveStoreQueue();
	}

	/**
	 * Deliver one failure or notice to a single observer. Observer failures are
	 * swallowed: a host surface that throws must not corrupt session teardown.
	 */
	#invokePersistenceObserver<T>(observer: (value: T) => void, value: T): void {
		try {
			observer(value);
		} catch (callbackError) {
			logger.warn("Session persistence observer failed", {
				error: toError(callbackError).message,
			});
		}
	}

	#notifyPersistenceErrorObservers(error: Error): void {
		for (const observer of this.#persistenceErrorCallbacks) this.#invokePersistenceObserver(observer, error);
	}

	/**
	 * Latch `errorLike` as the failure flush()/close() report: the latest one,
	 * so a failure that has since cleared never stands in for the one storage
	 * is giving now. An indeterminate failure stays latched until
	 * {@link recoverPersistenceFromCurrentState} settles it. Observers hear
	 * once per failure episode, so the agent is warned once.
	 */
	#noteDiskFailure(errorLike: unknown): Error {
		// A lease loss the manager acted on can still reject an earlier write. Ignore that refusal once the session
		// moved, while it is recovering under a different lease, when its exclusive stop reports it, or for a
		// subagent transcript, which its parent's lease governs: the parent's move or stop decides it.
		if (errorLike instanceof SessionLeaseLostError) {
			const file = this.#sessionFile;
			// A refused write can report after the manager has followed the parent. The old key's lease cannot move
			// the copy already writing under the new parent's lease.
			if (!file || !sameSessionKey(this.#storage, errorLike.path, file)) return errorLike;
			const root = sessionLeaseRoot(file);
			const subagent = !!root && path.resolve(file).startsWith(`${root.stem}${path.sep}`);
			if (this.#followParentMove() || subagent || this.#exclusiveStop || (!this.#released && this.#owesMoveOff())) {
				return errorLike;
			}
		}
		// A queued write's conflict a recovery took over is no failure either (see #recoverQueuedConflict).
		if (errorLike instanceof Error && this.#takenOverConflicts.has(errorLike)) return errorLike;
		const error = toError(errorLike);
		this.#diskFailureCount++;
		if (!(this.#diskFailure instanceof SessionPersistenceIndeterminateError)) this.#diskFailure = error;
		// Only an outage waits for the store to accept writes again. A
		// permission refusal, a conflict or any other failure of a live session
		// does not end when another session's write lands: it leaves the queue,
		// and its own next append retries, as before. A held transcript leaves
		// it in #sendHeld.
		if (isSessionStoreOutage(error)) this.#joinStoreQueue();
		else if (!this.#heldBasis) this.#leaveStoreQueue();
		// A line that failed to land leaves its blob refs unreferenced on disk,
		// so the next persist must re-check those blobs instead of trusting the memo.
		forgetExternalizedImages(this.#blobs);

		if (!this.#diskFailureLogged) {
			this.#diskFailureLogged = true;
			if (!this.#ownerReportsFailures) {
				logger.error("Session persistence error.", {
					sessionFile: this.#sessionFile,
					error: error.message,
					stack: error.stack,
				});
			}
			this.#notifyPersistenceErrorObservers(error);
		}

		return this.#diskFailure;
	}

	#notifyPersistenceNotice(notice: SessionPersistenceNotice): void {
		logger.warn("Session moved to a new file", { ...notice });
		this.#persistenceNotices.push(notice);
		for (const observer of this.#persistenceNoticeCallbacks) this.#invokePersistenceObserver(observer, notice);
	}

	/**
	 * Observe the journal this manager writes moving: a resume or a branch
	 * (`setSessionFile`), a new session, a `/move`, a restored state, and a
	 * write that found the file owned elsewhere and went to a sibling. The
	 * callback runs after the manager points at the new file, and only when
	 * the file really changed. Returns the unsubscribe.
	 */
	onSessionFileChanged(callback: () => void): () => void {
		this.#sessionFileChangedCallbacks.add(callback);
		return () => this.#sessionFileChangedCallbacks.delete(callback);
	}

	/**
	 * Observe {@link startedSessionFile} turning false while the file stays the same (a rollback, a lost ownership,
	 * a departure that has not changed the file yet). A change of file is told by {@link onSessionFileChanged}.
	 * Returns the unsubscribe.
	 */
	onStartedSessionFileLost(callback: () => void): () => void {
		this.#startedSessionFileLostCallbacks.add(callback);
		return () => this.#startedSessionFileLostCallbacks.delete(callback);
	}

	/** {@link startedSessionFile} is false from here on for this file: told to its observers when it was true. */
	#dropStartedSessionFile(): void {
		if (this.#startedSessionFile === undefined) return;
		this.#startedSessionFile = undefined;
		for (const observer of this.#startedSessionFileLostCallbacks) {
			this.#invokePersistenceObserver(observer, undefined);
		}
	}

	#notifySessionFileChanged(previousSessionFile: string | undefined): void {
		if (this.#sessionFile === previousSessionFile) return;
		// Any change of file leaves the file this manager created: only `#resetToNewSession` marks one, after this.
		this.#startedSessionFile = undefined;
		for (const observer of this.#sessionFileChangedCallbacks) this.#invokePersistenceObserver(observer, undefined);
	}

	/**
	 * Observe this session's journal being *relocated*: the same transcript, written at a new path, by `moveTo` or
	 * by the {@link rollbackMove} that puts it back. A relocation names both ends, so a reader that holds a
	 * reference to the old path can follow it; the other file changes this manager reports — a resume, a branch, a
	 * fork, a new session, a restored state — leave the old journal where it is and are not relocations. A move
	 * onto a sibling after a conflict or a lost lease is reported by {@link onPersistenceNotice} instead, which
	 * names the same two ends. Returns the unsubscribe.
	 */
	onSessionRelocated(callback: (from: string, to: string) => void): () => void {
		this.#sessionRelocatedCallbacks.add(callback);
		return () => this.#sessionRelocatedCallbacks.delete(callback);
	}

	#notifySessionRelocated(from: string | undefined, to: string | undefined): void {
		if (from === undefined || to === undefined || from === to) return;
		for (const observer of Array.from(this.#sessionRelocatedCallbacks)) {
			this.#invokePersistenceObserver(() => observer(from, to), undefined);
		}
	}

	/**
	 * Hold this process's ownership claim on `#sessionId`, moving it off a
	 * previous session. Write paths claim, so the first process to write a
	 * session owns it and inspection (`omp share`, `--export`, `render`) never
	 * does; on a storage that can answer at once, opening a session for
	 * writing claims it first ({@link claimOpenedSession}). A failed claim is
	 * retried on the next write, so a writer takes over once the owner closed
	 * the session or exited. A write that holds the claim on a read this
	 * manager adopted with no claim held lands only once the check the claim
	 * owes that read ran ({@link #waitsForClaimRecheck}); the claim itself is
	 * taken here at once, so a refused one moves the write off as before.
	 *
	 * The claim is a writer's: a second manager on one journal — this process
	 * reopening a session it already runs — is refused here and moved to a
	 * sibling, the same way a second process is. The one exception is the
	 * journal this manager itself handed to a clone; see
	 * {@link #reclaimsJournalHandedToClone}.
	 */
	#claimSession(options?: { handover?: boolean }): void {
		const sessionId = this.#sessionId;
		const sessionFile = this.#sessionFile;
		if (!this.#persist || !sessionFile || !this.#storage.claimSession) return;
		const current = this.#sessionClaim;
		if (current?.sessionId === sessionId && current.release) return;
		if (current && current.sessionId !== sessionId) current.release?.();
		const handover = options?.handover === true || this.#reclaimsJournalHandedToClone(sessionId, sessionFile);
		// The storage also checks that the path still holds this session: if
		// another session was moved onto it, the claim fails and the next write
		// moves this session to a sibling instead of appending into that journal.
		// A storage that learns only later that the claim is not held says so through `onLost`.
		this.#sessionClaim = {
			sessionId,
			release:
				this.#storage.claimSession(sessionId, sessionFile, {
					writer: true,
					handover,
					onLost: () => this.#onSessionClaimLost(sessionId),
				}) ?? undefined,
		};
	}

	/**
	 * Whether `sessionFile` is the journal this manager handed to a clone of
	 * itself and that clone is still writing it. Coming back to that session is
	 * the ordinary end of a session transition — a bash command still running
	 * when the user starts a new session and then resumes the one they were in
	 * — and refusing it would move the conversation the person is looking at to
	 * a sibling file with a new id while its own detached work keeps the
	 * original.
	 *
	 * Narrow on purpose, because the refusal it steps around is what keeps one
	 * journal to one agent loop:
	 * - only the journal this manager handed over, and only while the clone it
	 *   handed it to still holds a writer slot on that same file, which also
	 *   clears the record once the clone lets go;
	 * - the record is dropped as soon as it stops holding, so a transcript a
	 *   different manager took over afterwards is refused like any other;
	 * - a weak reference, so a dropped clone cannot keep the record alive;
	 * - a second omp process is untouched: `handover` only waives this
	 *   process's own one-writer refusal, never the cross-process lease.
	 */
	#liveHandedClone(sessionId: string, sessionFile: string): SessionManager | undefined {
		const handed = this.#journalsHandedToClones.get(sessionId);
		if (!handed) return undefined;
		const clone = handed.clone.deref();
		const stillWriting =
			clone !== undefined &&
			clone.#sessionId === sessionId &&
			clone.#sessionClaim?.release !== undefined &&
			clone.#sessionFile !== undefined &&
			sameJournal(this.#storage, clone.#sessionFile, sessionFile);
		if (!stillWriting) {
			this.#journalsHandedToClones.delete(sessionId);
			return undefined;
		}
		return sameJournal(this.#storage, handed.sessionFile, sessionFile) ? clone : undefined;
	}

	#reclaimsJournalHandedToClone(sessionId: string, sessionFile: string): boolean {
		return this.#liveHandedClone(sessionId, sessionFile) !== undefined;
	}

	/**
	 * Whether a switch to `sessionFile` (session `sessionId`) is this manager reading again the session it holds now:
	 * same id, same journal file, and a live writer claim on it (a reload, `AgentSession.reload()`). The switch's
	 * claim then meets this manager's own writer slot, which the manager keeps through the load (a write in between
	 * takes it); the adoption lets the switch's duplicate slot go. Narrow as
	 * {@link #reclaimsJournalHandedToClone}: another manager of this process on the same journal is refused, and a
	 * second omp process is untouched (`handover` only waives this process's own one-writer refusal). On a store that
	 * keeps keys as given, a copy of the session at another key (the absolute key a relative one resolves to) is
	 * another journal: the manager gives its claim of the key it leaves back, as the store's own writer slot,
	 * which hands over only at the same key, expects.
	 */
	#rereadsItsOwnSession(sessionId: string, sessionFile: string): boolean {
		const claim = this.#sessionClaim;
		return (
			this.#sessionId === sessionId &&
			claim?.sessionId === sessionId &&
			claim.release !== undefined &&
			this.#sessionFile !== undefined &&
			sameJournal(this.#storage, this.#sessionFile, sessionFile)
		);
	}

	/**
	 * Take this process's writer claim on the session now, instead of at the
	 * first append, and keep taking it for every session this manager switches
	 * to afterwards. A session handed to a running agent loop writes its
	 * journal, and the claim is what tells the rest of the process that this
	 * journal is open here — a roster scan must not offer it as a revivable
	 * transcript, and a revive must not reopen it, before the agent's first
	 * entry lands. Inspection paths (`omp share`, `--export`, `render`) never
	 * call it, so reading a session still claims nothing.
	 *
	 * Returns the undo for a loop that never started: a session construction
	 * that fails before its agent exists gives the claim back, so the next
	 * attempt on that journal rebuilds it in place instead of being moved to a
	 * sibling by a claim nothing holds any more. The undo drops nothing it did
	 * not take: it is a no-op when a caller already owned this manager as a
	 * writer, and once the manager moved on to another session. One manager
	 * belongs to one agent loop, so a second caller taking it over while the
	 * first is still starting is not a state this reverses.
	 */
	claimForWriting(): () => void {
		const alreadyOwned = this.#writerOwned;
		const claimBefore = this.#sessionClaim;
		this.#writerOwned = true;
		this.#claimSession();
		const claimed = this.#sessionClaim;
		if (alreadyOwned) return () => {};
		let undone = false;
		return () => {
			if (undone) return;
			undone = true;
			if (!this.#writerOwned || this.#sessionClaim !== claimed) return;
			this.#writerOwned = false;
			if (claimed === claimBefore) return;
			claimed?.release?.();
			// Cleared rather than restored: the next write re-claims, and a
			// claim this manager no longer holds must not read as held.
			this.#sessionClaim = undefined;
		};
	}

	/**
	 * Whether another writer owns this session, claiming it first when it is
	 * free. Another writer is a live omp process, or a second manager in this
	 * process that opened the same journal. A non-owner never writes the
	 * session's file: its next write moves this session to a sibling with a new
	 * id instead, so two writers never mix their entries in one journal and the
	 * owner's full rewrites never race the other writer's appends.
	 * A claim this process held and lost to another holder counts as owned
	 * elsewhere; a subagent transcript's lost claim (its parent session's
	 * lease, see {@link #followParentMove}) instead starts following the
	 * parent, and its write, refused, writes nothing. A file a move off is owed
	 * for ({@link #moveOffOwed}) counts as owned elsewhere, also after a seal:
	 * nothing writes it until the move. A lost claim of a session read from its
	 * newest compaction's cut on owes that move.
	 */
	#sessionOwnedElsewhere(): boolean {
		if (this.#sessionFileRelocating) return false;
		if (this.#owesMoveOff()) return true;
		if (this.#released) return false;
		const held = this.#sessionClaim;
		if (held?.sessionId === this.#sessionId && held.release && this.#storage.sessionClaimLost?.(this.#leaseId())) {
			held.release();
			held.release = undefined;
			if (this.#followParentMove()) return false;
			if (this.#history && this.#sessionFile && !isSessionExclusive()) {
				this.#moveOffOwed = { file: this.#sessionFile, sessionId: this.#sessionId };
			}
			return true;
		}
		this.#claimSession();
		const claim = this.#sessionClaim;
		return claim !== undefined && claim.sessionId === this.#sessionId && claim.release === undefined;
	}

	/** The lease this session is written under: its parent session's for a subagent transcript (see `sessionLeaseId`). */
	#leaseId(): string {
		return (this.#sessionFile && sessionLeaseId(this.#sessionFile)) || this.#sessionId;
	}

	/** The path a close drains: the current file, else the one {@link dropSession} deleted while it was current. */
	#closingPath(): string | undefined {
		return this.#sessionFile ?? this.#droppedSessionFile;
	}

	/** Whether this manager owes a move off the file it has now ({@link #moveOffOwed}). */
	#owesMoveOff(): boolean {
		const owed = this.#moveOffOwed;
		return owed !== undefined && owed.file === this.#sessionFile && owed.sessionId === this.#sessionId;
	}

	/**
	 * Hold the claim on `#sessionId` at `#sessionFile` once the storage has
	 * confirmed it (`acquireSessionClaim`, SQL storage): `held`, `refused` while
	 * another live omp process holds it (the claim is then left unset, as for a
	 * refused write-path claim), or `superseded` when another open or switch
	 * replaced the session, or a close or a seal let it go, while the storage
	 * answered: a claim that lands then goes at once. A claim the database
	 * could not take rejects with `SessionClaimRefusedError` once its tries
	 * are spent (see `SessionAcquireOptions.waitMs`), the claim left unset.
	 * It moves nothing. A storage without `acquireSessionClaim` answers
	 * `held`.
	 */
	async #holdClaim(
		options: { waitMs?: number; onWait?: (holder: SessionClaimHolder) => void } = {},
	): Promise<"held" | "refused" | "superseded"> {
		const sessionFile = this.#sessionFile;
		if (!this.#storage.acquireSessionClaim || !this.#persist || !sessionFile) return "held";
		const sessionId = this.#sessionId;
		const current = this.#sessionClaim;
		if (current?.sessionId === sessionId && current.release) return "held";
		if (current && current.sessionId !== sessionId) current.release?.();
		this.#sessionClaim = undefined;
		const closes = this.#closes;
		// Opening for writing claims as the journal's one writer, as #claimSession does.
		const release = await this.#storage.acquireSessionClaim(sessionId, sessionFile, {
			...options,
			writer: true,
			handover: this.#reclaimsJournalHandedToClone(sessionId, sessionFile),
			onLost: () => this.#onSessionClaimLost(sessionId),
		});
		// A close or a seal meanwhile let the session go: a claim that lands after it goes at once, so a closed manager
		// does not take the session back from the next process (as #waitForOpenFileClaim).
		if (
			this.#released ||
			this.#closes !== closes ||
			this.#sessionId !== sessionId ||
			this.#sessionFile !== sessionFile
		) {
			release?.();
			return "superseded";
		}
		this.#sessionClaim = { sessionId, release: release ?? undefined };
		return release ? "held" : "refused";
	}

	/**
	 * Claim the session this manager opened before anything else runs, on a
	 * storage that can tell at once whether another process holds it (SQL
	 * storage): a resume of a session another live process holds then moves
	 * to a sibling with a new id (or, under `OMP_SESSION_EXCLUSIVE=1`, stops)
	 * before any hook sees the held id. With `waitMs` it first waits that long
	 * for the holder's lease to go or expire, `onWait` hearing the holder; a
	 * claim that meets an outage is tried again within the same wait (without
	 * one, once more a second later), and one the database could not take
	 * rejects with `SessionClaimRefusedError`, nothing written. Once
	 * it holds the claim it reads the session again when the stored size is
	 * not what it loaded, since another holder may have written until it let
	 * go. Other storages claim at the first write, as before, except a
	 * launcher-named session's wait on its file lease
	 * ({@link #waitForOpenFileClaim}). A session read from its newest
	 * compaction's cut on reads the entries before the cut before it moves,
	 * since its sibling is published whole: a read that fails rejects with the
	 * id and the file unchanged, and nothing writes the held file meanwhile.
	 */
	async claimOpenedSession(
		options: { waitMs?: number; onWait?: (holder: SessionClaimHolder | undefined) => void } = {},
	): Promise<void> {
		if (this.#released) return;
		if (!this.#storage.acquireSessionClaim) return this.#waitForOpenFileClaim(options);
		let holder: SessionClaimHolder | undefined;
		const outcome = await this.#holdClaim({
			waitMs: options.waitMs,
			onWait: found => {
				holder = found;
				options.onWait?.(found);
			},
		});
		if (outcome === "refused") {
			// A subagent transcript whose parent another process holds follows the parent instead.
			if (this.#followParentMove()) return;
			if (this.#history && this.#sessionFile && !isSessionExclusive()) {
				const sessionId = this.#sessionId;
				const sessionFile = this.#sessionFile;
				this.#moveOffOwed = { file: sessionFile, sessionId };
				await this.loadHistory();
				// A close, a switch or a write's move off the file during the read leaves nothing to move here.
				if (this.#released || this.#sessionId !== sessionId || this.#sessionFile !== sessionFile) return;
			}
			this.#leaveJournal("open-elsewhere", { holder, why: "another omp process holds its lease" });
		} else if (outcome === "held") {
			await this.#recheckUnderClaim(true);
		}
	}

	/**
	 * {@link claimOpenedSession} on a storage that claims only at a write (file
	 * storage), under `OMP_SESSION_EXCLUSIVE=1` and with `waitMs`: take the
	 * claim now, and while another live process holds the session's lease,
	 * take it again every {@link OPEN_FILE_CLAIM_RETRY_MS} until that process
	 * lets go or `waitMs` runs out, `onWait` hearing once that it waits (a file
	 * lease does not name its holder). A launcher starts the next process on a
	 * session while the one before it is still ending, and without the wait
	 * the next process's first write stops it. A session still held after the
	 * wait stops there, before anything writes it. A refusal for a file that no
	 * longer holds this session is left to the first write, which stops it as
	 * `replaced`. A {@link close}, {@link seal} or session switch during the
	 * wait ends it without the claim: a closed manager must not take the
	 * session back from the next process. Without `OMP_SESSION_EXCLUSIVE=1`
	 * nothing changes: the kernel drops a dead holder's lease at once, so the
	 * wait would serve only a holder that is still ending, and a resume of a
	 * session another process holds moves to a sibling at its first write, as
	 * before.
	 */
	async #waitForOpenFileClaim(options: {
		waitMs?: number;
		onWait?: (holder: SessionClaimHolder | undefined) => void;
	}): Promise<void> {
		const sessionId = this.#sessionId;
		const sessionFile = this.#sessionFile;
		const waitMs = options.waitMs ?? 0;
		if (!isSessionExclusive() || waitMs <= 0 || !this.#persist || !sessionFile || !this.#storage.claimSession) return;
		const deadline = Date.now() + waitMs;
		const closes = this.#closes;
		let waiting = false;
		for (;;) {
			// Every pass starts here, after each await and after `onWait`: a close, seal or switch since the wait began
			// (during the header read or the sleep, or one `onWait` itself started) ends it before it claims or stops.
			if (
				this.#released ||
				this.#closes !== closes ||
				this.#sessionId !== sessionId ||
				this.#sessionFile !== sessionFile
			) {
				return;
			}
			this.#claimSession();
			const claim = this.#sessionClaim;
			if (claim?.sessionId === sessionId && claim.release) break;
			if (!waiting) {
				if ((await readSessionHeaderId(sessionFile, this.#storage)) !== sessionId) return;
				waiting = true;
				options.onWait?.(undefined);
				continue;
			}
			const left = deadline - Date.now();
			if (left <= 0) {
				this.#leaveJournal("open-elsewhere");
				return;
			}
			await Bun.sleep(Math.min(OPEN_FILE_CLAIM_RETRY_MS, left));
		}
		await this.#recheckUnderClaim(true);
	}

	/**
	 * After an acquire, when no writer that respects the lease can write the session any more: where this manager
	 * adopted a read of the session and has written it to no other size since, the check that decided the adoption
	 * runs again ({@link #readStillHeld}): the store must still hold the read's bytes and title, by what the read
	 * covered, which the store checks in one statement or script, or the read made again where it checks none, or the
	 * revision read. Any other session is judged by its stored size, which must be the size this manager last loaded
	 * or wrote. A session the store holds otherwise is read again under the claim ({@link #readAgainUnderClaim}): one
	 * that still holds every entry this manager wrote is adopted, so its next write lands on what another holder wrote
	 * before it let go, never at a stale offset; one another writer replaced is left as `replaced`, its entries in a
	 * sibling. Every claim runs it through {@link #recheckUnderClaim}.
	 */
	async #reloadIfWrittenElsewhere(): Promise<void> {
		const sessionFile = this.#sessionFile;
		const storage = this.#storage;
		if (!sessionFile) return;
		const adopted = this.#adoptedRead;
		if (
			adopted?.file === sessionFile &&
			adopted.sourceSize !== null &&
			adopted.sourceSize === this.#expectedDiskSize &&
			(adopted.revision !== undefined || adopted.proof !== undefined)
		) {
			const held =
				this.#readStillHeldNow(sessionFile, adopted) ??
				((await this.#readStillHeld(sessionFile, adopted)) &&
					(adopted.revision === undefined || statRevision(storage, sessionFile) === adopted.revision));
			if (held || this.#sessionFile !== sessionFile) return;
			await this.#readAgainUnderClaim(sessionFile);
			return;
		}
		let stored: number | null;
		try {
			if (storage.readStoredSize) stored = await storage.readStoredSize(sessionFile);
			else if (storage.readTextFrom)
				stored = (await storage.readTextFrom(sessionFile, Number.MAX_SAFE_INTEGER, 0)).size;
			else return;
		} catch (err) {
			if (!isEnoent(err)) throw err;
			stored = null;
		}
		if (this.#sessionFile !== sessionFile) return;
		if (stored !== this.#expectedDiskSize) {
			await this.#readAgainUnderClaim(sessionFile);
			return;
		}
		// The size alone proves nothing of what the store holds: another writer can replace a session with one of its
		// size while this manager holds no claim. Every claim compares the entries this manager holds there with what
		// the store holds, as a read again does.
		const sessionId = this.#sessionId;
		const held = this.#storeHeldEntries(sessionFile);
		if (held.length === 0) return;
		const holds = await this.#storeHoldsWritten(sessionFile, sessionId, held);
		if (holds !== "held") this.#onStoreNotHeld(sessionFile, sessionId, holds);
	}

	/**
	 * The entries this manager holds that the store holds at `sessionFile` as this manager wrote or read them: those
	 * the durable frontier counts as confirmed, or, where the last load read more, those that load read
	 * ({@link #loadedEntries}): a torn last record, a migrated read or an unknown size leaves no frontier, and the
	 * entries such a load returned are this session's all the same.
	 */
	#storeHeldEntries(sessionFile: string): SessionEntry[] {
		const { confirmed, read } = this.#storeHeldCounts(sessionFile);
		return this.#entries.slice(0, Math.max(confirmed, read));
	}

	/**
	 * Whether only a migrated read proves the store holds some of the entries this manager holds at `sessionFile`:
	 * migration builds entries no stored line reads as (it can assign ids and parents), so nothing compares them
	 * with the store, and a store that changed at all since that read was replaced ({@link #readAgainUnderClaim}).
	 */
	#heldByMigratedRead(sessionFile: string): boolean {
		const { confirmed, read } = this.#storeHeldCounts(sessionFile);
		return read > confirmed && this.#loadedEntries?.migrated === true;
	}

	/** How many entries the durable frontier confirms at `sessionFile`, and how many the last load read there. */
	#storeHeldCounts(sessionFile: string): { confirmed: number; read: number } {
		const generation = this.#entriesGeneration;
		const durable = this.#durable;
		const loaded = this.#loadedEntries;
		return {
			confirmed: durable?.generation === generation ? durable.confirmed : 0,
			read: loaded?.generation === generation && loaded.file === sessionFile ? loaded.count : 0,
		};
	}

	/**
	 * Read `sessionFile` again under the claim held ({@link #reloadIfWrittenElsewhere}). A session the store no longer
	 * holds as this manager wrote or read it, another session's journal there, or none at all
	 * ({@link #storeHoldsWritten}), was replaced, and so was one whose entries only a migrated read proves stored
	 * ({@link #heldByMigratedRead}), since the store no longer holds that read: it is left untouched, and the session
	 * goes on in a sibling ({@link #leaveReplacedJournal}). Else the store holds every entry this manager holds there,
	 * and maybe more another holder wrote before it let go: those are taken in as any other writer's entries are
	 * ({@link takeInForeignWrites}, {@link #adoptForeignEntries}), so their title records give the title, their patch
	 * records reach the live messages and the labels follow the journal's order. The read is taken in only where it
	 * holds the same session and each of those entries at the line the check found, since a writer that takes no claim
	 * can replace the journal between the two reads; one that does not is left as replaced too. The entries this
	 * manager recorded and has not handed to storage (the writes that waited for the check, also those recorded during
	 * the read) keep the parents they were recorded at, so another writer's entries stay a side branch and nothing this
	 * session records goes after a history it never showed; with none of them, the session goes on from the journal's
	 * leaf where that leaf grew from the session's own, as a read of it would, and keeps the branch it chose where the
	 * journal's leaf is on another branch. They publish with the journal read, whole. A read that fails changes
	 * nothing: the entries stay unsaved where they were.
	 */
	async #readAgainUnderClaim(sessionFile: string): Promise<void> {
		const sessionId = this.#sessionId;
		const durable = this.#durable;
		const handed = durable?.generation === this.#entriesGeneration ? durable.issued : 0;
		// The array the take-in replaces: a write during the read records its entry in it.
		const entries = this.#entries;
		const recorded = this.#recordedHere;
		const held = this.#storeHeldEntries(sessionFile);
		// A read again runs where the store no longer holds what this manager last loaded or wrote there: one whose
		// entries only a migrated read proves stored changed under them.
		const checked = new Map<string, string>();
		const holds = this.#heldByMigratedRead(sessionFile)
			? "replaced"
			: await this.#storeHoldsWritten(sessionFile, sessionId, held, checked);
		if (holds !== "held") {
			this.#onStoreNotHeld(sessionFile, sessionId, holds);
			return;
		}
		const current = () => !this.#released && this.#sessionId === sessionId && this.#sessionFile === sessionFile;
		if (!current()) return;
		const missedOlder = await this.#readHistoryForForeignPatch();
		if (missedOlder) throw missedOlder.error;
		const historyLoaded = this.#history !== undefined;
		try {
			if (this.#storage.defersSyncPublish) await this.#storage.refresh?.({ paths: [sessionFile] });
			if (this.#history) await this.loadHistory();
		} catch (error) {
			throw new SessionForeignWritesUnreadError(sessionFile, error);
		}
		const epoch = this.#diskEpoch;
		const scan = this.#foreignEntryScan();
		try {
			await visitEntriesFromFileStream(sessionFile, scan.visit, {
				...scan.options,
				storage: this.#storage,
				throwIfMissing: true,
			});
		} catch (error) {
			if (!isEnoent(error) && !isEnotdir(error)) throw new SessionForeignWritesUnreadError(sessionFile, error);
			this.#onJournalReplaced(sessionFile, sessionId);
			return;
		}
		if (this.#diskEpoch !== epoch || !current()) return;
		const found = scan.found();
		// Each of `held` at the line the check found: a writer that takes no claim can change the journal between the
		// two reads, and a change of any of them leaves the journal as replaced, as the check would have, so this
		// session's own entries are never taken over by another writer's.
		const stored = new Map((found?.whole?.records ?? []).map(record => [record.id, record]));
		if (
			!found?.whole ||
			held.some(entry => {
				const record = stored.get(entry.id);
				return (
					record?.type !== entry.type ||
					record.parentId !== entry.parentId ||
					storedLineKey(storedSessionLine(record)) !== checked.get(entry.id)
				);
			})
		) {
			this.#onJournalReplaced(sessionFile, sessionId);
			return;
		}
		// The images it writes back land in the turn of this session, whose next write names them.
		await resolveBlobRefsInEntries(found.foreign, this.#blobs, undefined, { writeBackPath: sessionFile });
		if (this.#diskEpoch !== epoch || !current()) return;
		const diskSize = scan.bytes();
		const waiting = entries.slice(handed).some(entry => recorded.has(entry));
		// Not an append: the journal read is published whole, as the recovery of a refused write publishes it (the
		// record another writer appended last can lack its line's end, and an append would join the first entry
		// that waited to that line).
		const blocked = this.#adoptForeignEntries({ ...found, extendsFrontier: false }, diskSize, historyLoaded);
		if (blocked) throw blocked;
		if (found.order?.length === this.#entries.length) {
			this.#loadedEntries = {
				file: sessionFile,
				generation: this.#entriesGeneration,
				count: this.#entries.length,
				// Taken in from the stored lines as they read: each line reads as the entry built from it.
				migrated: false,
				size: diskSize,
			};
		}
		// With no entry waiting for the check, the session goes on from the journal's leaf where that leaf grew from the
		// session's own (another holder's turns after it), as a read of it gives. A leaf on another branch stays a side
		// branch, as any other writer's entries do: the session keeps the branch it chose.
		const storedLeaf = found.order?.at(-1);
		const leaf = this.#index.leafId();
		if (
			!waiting &&
			storedLeaf &&
			this.#index.has(storedLeaf) &&
			(leaf === null || this.#index.pathTo(storedLeaf, false).some(entry => entry.id === leaf))
		) {
			this.#index.setLeaf(storedLeaf);
		}
	}

	/**
	 * What the store holds at `sessionFile`, in one streamed read, against `held`, the entries this manager holds as
	 * the store holds them there ({@link #storeHeldEntries}): `"held"` where it is session `sessionId`'s journal and
	 * holds each of them as this manager holds it ({@link #holdsAsStored}), whatever else it holds; `"another
	 * session"` where it holds another session's journal, no record, or nothing at all; `"replaced"` where it lacks any
	 * of them, holds one at another place in the tree, or holds one another writer changed (the stored line is not the
	 * one this manager read or wrote): the session keeps its own entries in a sibling and leaves the journal as the
	 * other writer left it. `"contested"` where another writer changed one that this session changed in place and has
	 * not published, which the take-in of such a rewrite refuses too ({@link #adoptForeignEntries}). An entry whose
	 * stored line is the one this manager knows differs only by this session's own change, which the next write
	 * publishes. Each stored record is built as a load builds it (migrated, its usage completed, its replay metadata
	 * sanitized) before it is compared. `found`, when given, receives the stored line the read found for each of them
	 * ({@link storedLineKey}). A read that fails rejects.
	 */
	async #storeHoldsWritten(
		sessionFile: string,
		sessionId: string,
		held: readonly SessionEntry[],
		found?: Map<string, string>,
	): Promise<"held" | "contested" | "another session" | "replaced"> {
		const expected = new Map(held.map(entry => [entry.id, entry]));
		return retryRacedRead(async () => {
			found?.clear();
			let own: boolean | undefined;
			let migration: SessionEntryMigration | undefined;
			let placeChanged = false;
			const stored = new Map<string, boolean>();
			// The entries whose stored line another writer changed: not the line this manager read or wrote.
			const peerChanged = new Set<string>();
			const patched = new Set(this.#entries.flatMap(patchedEntryIds));
			try {
				await visitEntriesFromFileStream(
					sessionFile,
					raw => {
						if (own === undefined) {
							own = raw.type === "session" && raw.id === sessionId;
							if (own) {
								migration = new SessionEntryMigration(raw as SessionHeader, false);
								migration.migrate(raw);
							}
							return own;
						}
						migration?.migrate(raw);
						const entry = raw as SessionEntry;
						for (const id of patchedEntryIds(entry)) patched.add(id);
						const mine = expected.get(entry.id);
						if (!mine) return true;
						const line = storedSessionLine(entry);
						found?.set(entry.id, storedLineKey(line));
						const known = this.#storedLines.get(entry.id) ?? storedSessionLine(mine);
						const digest = line ? storedLineDigest(line) : undefined;
						if (
							digest === undefined ||
							!known ||
							digest !== storedLineDigest(known) ||
							line?.bytes !== known.bytes
						) {
							peerChanged.add(entry.id);
						}
						if (mine.type !== entry.type || mine.parentId !== entry.parentId) {
							placeChanged = true;
							return false;
						}
						if (entry.type === "message" && entry.message.role === "assistant") {
							normalizeAssistantUsage(entry.message);
							SessionManager.#sanitizeLoadedEntry(entry);
						}
						stored.set(entry.id, this.#lineFor(mine) === `${persistedEntryText(entry, this.#blobs)}\n`);
						return true;
					},
					{ storage: this.#storage, throwIfMissing: true },
				);
			} catch (error) {
				if (isEnoent(error)) return "another session";
				throw error;
			}
			if (own !== true) return "another session";
			if (placeChanged || stored.size !== expected.size) return "replaced";
			let replaced = false;
			for (const [id, same] of stored) {
				const mine = expected.get(id)!;
				if (same || this.#patchedInPlace(mine, patched) || !peerChanged.has(id)) continue;
				if (this.#pendingInlineEdits.has(mine)) return "contested";
				replaced = true;
			}
			return replaced ? "replaced" : "held";
		});
	}

	/**
	 * Whether a load can change `entry` in place, so that memory and the store hold it differently while both are the
	 * same entry: a record that patches others, which a whole rewrite empties, or an entry such a record or a prune
	 * record names (`patched`, the targets named in memory and in the store). Only its place in the tree is compared.
	 * Another writer's change to such an entry's fields is not seen.
	 */
	#patchedInPlace(entry: SessionEntry, patched: ReadonlySet<string>): boolean {
		return isEntryPatchRecord(entry) || patched.has(entry.id);
	}

	/**
	 * The journal at `sessionFile` no longer holds session `sessionId`'s entries as written ({@link #storeHoldsWritten}).
	 * Another writer's rewrite of an entry this session changed in place and has not published (`"contested"`) leaves
	 * it as the take-in of that rewrite does at any write ({@link #takeInJournal}): for a contested sibling, with the
	 * entry withheld there. A sealed session moves nowhere and its close says the journal was replaced. Any other
	 * journal was replaced ({@link #onJournalReplaced}).
	 */
	#onStoreNotHeld(sessionFile: string, sessionId: string, holds: "contested" | "another session" | "replaced"): void {
		if (holds !== "contested" || this.#released) {
			this.#onJournalReplaced(sessionFile, sessionId);
			return;
		}
		if (this.#sessionId !== sessionId || this.#sessionFile !== sessionFile) return;
		this.#leaveJournal(
			"contested",
			{ why: "another writer rewrote an entry this session changed in place and has not published" },
			undefined,
			{ mechanism: "blocked-read" },
		);
	}

	/**
	 * The journal at `sessionFile`, session `sessionId`'s when the claim's check began, was replaced: leave it for a
	 * sibling ({@link #leaveReplacedJournal}). A sealed session moves to no sibling: it writes nothing more there
	 * ({@link #sealedJournalReplaced}), and its close says so. Nothing when the session moved meanwhile.
	 */
	#onJournalReplaced(sessionFile: string, sessionId: string): void {
		if (this.#sessionId !== sessionId || this.#sessionFile !== sessionFile) return;
		if (this.#released) this.#sealedJournalReplaced = sessionFile;
		else this.#leaveReplacedJournal();
	}

	/**
	 * Leave the journal this manager holds, which another writer replaced before this manager's claim or under it
	 * with no claim of its own ({@link #readAgainUnderClaim}, {@link #reloadIfWrittenElsewhere}), for a sibling
	 * (`replaced`) that holds this session's own entries, the ones waiting for the claim at the parents they were
	 * recorded at: nothing is merged into the journal, and the notice tells the user. Nothing more is read from the
	 * journal left. A session resumed from its newest compaction's cut never read the entries before the cut, and the
	 * journal no longer proves the ones it holds now are this session's: the sibling starts at the cut
	 * ({@link #dropUnreadHistory}), the compaction's summary standing for what came before, and the notice counts the
	 * entries it does not keep (`notKept`).
	 */
	#leaveReplacedJournal(): void {
		const history = this.#history;
		if (history) this.#dropUnreadHistory();
		// The journal left holds nothing of this session's to reconcile: another writer replaced it.
		this.#leaveJournal(
			"replaced",
			{
				why: "another writer replaced it before this session held its claim",
				notKept: history ? { entries: history.entryCount } : undefined,
			},
			undefined,
			{ nothingToOwe: "replaced" },
		);
	}

	/**
	 * Stop holding the entries before the newest compaction's cut, which this manager never read: its session is the
	 * entries from the cut on from here, each whose parent lies before the cut made a root, so a whole publish of them
	 * names no entry it lacks. Every count of the entries already counts from the cut, and a {@link loadHistory} in
	 * flight splices nothing once {@link #history} moved.
	 */
	#dropUnreadHistory(): void {
		const leaf = this.#index.leafId();
		const ids = new Set(this.#entries.map(entry => entry.id));
		for (const entry of this.#entries) {
			if (entry.parentId !== null && !ids.has(entry.parentId)) entry.parentId = null;
		}
		this.#history = undefined;
		this.#historyLoad = undefined;
		this.#index.clear();
		this.#reindexEntries();
		if (leaf !== null && this.#index.has(leaf)) this.#index.setLeaf(leaf);
		this.#loadRevision++;
	}

	/**
	 * The check every claim runs once it holds the session, before a write states a size
	 * ({@link #reloadIfWrittenElsewhere}): the explicit claims ({@link claimOpenedSession},
	 * {@link #waitForOpenFileClaim}) run it at once, and a write's claim on a read adopted with no claim held runs it
	 * before that write lands ({@link #waitsForClaimRecheck}). `answered`: the store has answered the claim. A claim a
	 * write took on SQL storage is answered only once the database has ({@link #claimAnswered}), so a holder that
	 * wrote and let go before the claim statement ran is seen. A check running for the read is joined; once one ran,
	 * the read owes none.
	 */
	#recheckUnderClaim(answered: boolean): Promise<void> {
		const sessionFile = this.#sessionFile;
		const owed = this.#claimRecheck;
		const tracked = sessionFile !== undefined && owed && this.#isJournal(owed, sessionFile) ? owed : undefined;
		if (tracked?.run) return tracked.run;
		const run: Promise<void> = (async () => {
			if (!answered && !(await this.#claimAnswered())) return;
			await this.#reloadIfWrittenElsewhere();
		})().then(
			() => {
				if (tracked && this.#claimRecheck === tracked) this.#claimRecheck = undefined;
			},
			(error: unknown) => {
				// The next write runs the check again.
				if (tracked?.run === run) tracked.run = undefined;
				throw error;
			},
		);
		if (tracked) tracked.run = run;
		this.#claimChecks.add(run);
		const forget = () => {
			this.#claimChecks.delete(run);
		};
		void run.then(forget, forget);
		return run;
	}

	/**
	 * Whether the store answered the claim this manager holds as held. SQL storage runs the statement of a claim a
	 * write took (`claimSession`) in the background: `acquireSessionClaim` with no writer slot shares that claim and
	 * answers once the database has, and the share goes at once. A refused claim is lost, which the store reports
	 * through `onLost`, which moves the session off ({@link #onSessionClaimLost}). Other storages answer at once.
	 */
	async #claimAnswered(): Promise<boolean> {
		const sessionId = this.#sessionId;
		const sessionFile = this.#sessionFile;
		if (!this.#storage.acquireSessionClaim || !sessionFile) return true;
		const share = await this.#storage.acquireSessionClaim(sessionId, sessionFile, {
			onLost: () => this.#onSessionClaimLost(sessionId),
		});
		share?.();
		return share !== null && this.#sessionId === sessionId && this.#sessionFile === sessionFile;
	}

	/**
	 * Whether a write to `file` waits for the check the claim owes the read adopted there ({@link #claimRecheck}): one
	 * runs, or the write's claim, taken here as the write takes it, holds the session and starts one. The entries
	 * recorded meanwhile wait in memory, as for {@link #scopeLoad}, and the check's end writes them on what the store
	 * holds; a whole rewrite that waits (`waiter` "rewrite") is run again then. A read the store answers for at once
	 * (a revision file storage names) and still holds waits for nothing, so a write there stays synchronous; so does a
	 * write whose claim another holder has, which moves off as before, and one during a move, which claimed the
	 * session itself. On file storage only a file another process replaced at the size read is checked
	 * ({@link #sizeTellsChange}): a write in place, a file of another size, the frontier and the recovery of a refused
	 * write take in as before.
	 */
	#waitsForClaimRecheck(file: string, waiter: "write" | "rewrite" = "write"): boolean {
		const owed = this.#claimRecheck;
		if (!owed || !this.#isJournal(owed, file) || this.#sessionFileRelocating) return false;
		let wait = this.#claimRecheckWait;
		if (!wait) {
			if (this.#sessionOwnedElsewhere()) return false;
			const claim = this.#sessionClaim;
			if (claim?.sessionId !== this.#sessionId || !claim.release) return false;
			const adopted = this.#adoptedRead;
			if (
				adopted?.file === file &&
				adopted.sourceSize === this.#expectedDiskSize &&
				(this.#readStillHeldNow(file, adopted) === true || this.#sizeTellsChange(file, adopted))
			) {
				this.#claimRecheck = undefined;
				return false;
			}
			const started = { settled: Promise.resolve(), rewrite: false };
			started.settled = this.#recheckUnderClaim(false).then(
				() => {
					if (this.#claimRecheckWait === started) this.#claimRecheckWait = undefined;
					// What waited for the check lands now, on what the store holds. Entries a take-in read as the store
					// holds them leave no frontier ({@link #takenInSize}), and none of them waited: the journal stays as
					// the other writer left it, as a flush's heal leaves it (#healMissingEntries).
					const file = this.#sessionFile;
					const unsaved =
						this.#hasUnsavedEntries() && (file === undefined || this.#takenInSize(file) === undefined);
					if (!started.rewrite && !unsaved && !this.#owesLeaseFenceRewrite()) return;
					if (this.#released) this.#closeOwesPublish = true;
					else if (started.rewrite) this.#queueWholeRewrite();
					else this.#appendToCurrentSessionFile();
				},
				(error: unknown) => {
					if (this.#claimRecheckWait === started) this.#claimRecheckWait = undefined;
					this.#noteDiskFailure(error);
				},
			);
			this.#claimRecheckWait = started;
			wait = started;
		}
		if (waiter === "rewrite") wait.rewrite = true;
		return true;
	}

	/** Wait until no check a write's claim started runs ({@link #claimRecheckWait}), one started meanwhile too. */
	async #claimRecheckSettled(): Promise<void> {
		while (this.#claimRecheckWait) await this.#claimRecheckWait.settled;
	}

	/** Wait until no run of the claim's check runs ({@link #claimChecks}), one started meanwhile too. Never rejects. */
	async #claimChecksSettled(): Promise<void> {
		while (this.#claimChecks.size > 0) await Promise.allSettled([...this.#claimChecks]);
	}

	/**
	 * Whether the check the claim owes the read adopted at `file` ({@link #claimRecheck}) is still owed while this
	 * manager holds the claim: a write's claim ran it ({@link #waitsForClaimRecheck}) and it failed, so what the store
	 * holds there is not known. A publish of the whole body there would write past it: a move and a repair refuse,
	 * close() publishes nothing there, and a held transcript holds as one whose close could not read the store.
	 */
	#claimRecheckFailed(file: string): boolean {
		const owed = this.#claimRecheck;
		const claim = this.#sessionClaim;
		return (
			owed !== undefined &&
			this.#isJournal(owed, file) &&
			claim?.sessionId === this.#sessionId &&
			claim.release !== undefined
		);
	}

	/**
	 * The storage found this process's claim on `sessionId` lost: another
	 * holder took the session over, or its row is gone. The session moves to
	 * a sibling with a new id at once and publishes its whole transcript
	 * there, the entries a write fence refused included, as for a session
	 * another process owns; under `OMP_SESSION_EXCLUSIVE=1` it stops instead.
	 * A session read from its newest compaction's cut on moves once the entries
	 * before the cut are read: the move is owed ({@link #moveOffOwed}), and its
	 * whole rewrite reads them first and moves only then. A loss of a session
	 * this manager already left changes nothing.
	 */
	#onSessionClaimLost(sessionId: string): void {
		const claim = this.#sessionClaim;
		const sessionFile = this.#sessionFile;
		if (sessionId !== this.#sessionId || claim?.sessionId !== sessionId || !claim.release || !sessionFile) return;
		if (this.#released || !this.#persist) return;
		// A move in flight checks its claim itself before it writes either path.
		if (this.#sessionFileRelocating) return;
		claim.release();
		claim.release = undefined;
		this.#dropStartedSessionFile();
		// A subagent transcript follows its parent to the sibling the parent moves to.
		if (this.#followParentMove()) return;
		if (this.#history && !isSessionExclusive()) {
			this.#moveOffOwed = { file: sessionFile, sessionId };
			// Nothing more goes through the writer of the lease lost, as a move closes it: its refusal is no failure.
			this.#closeWriterEventually();
			this.#rewriteSynchronously();
			return;
		}
		if (this.#leaveJournal("open-elsewhere", { why: "another omp process took its lease over" })) {
			this.#rewriteSynchronously();
		}
	}

	/**
	 * Whether a write must wait for the parent session instead of landing: a
	 * parent follow is in flight, or this subagent transcript's claim (its
	 * parent's lease) is refused or lost, which starts one (see
	 * {@link #followParentMove}). A main session never holds here: it moves
	 * off itself.
	 */
	#holdForParentMove(): boolean {
		if (this.#parentMoveFollowOfThisFile()) return true;
		if (!this.#storage.acquireSessionClaim) return false;
		const file = this.#sessionFile;
		const root = file ? sessionLeaseRoot(file) : undefined;
		if (!file || !root || !path.resolve(file).startsWith(`${root.stem}${path.sep}`)) return false;
		if (this.#released || this.#sessionFileRelocating || !this.#persist) return false;
		if (!this.#storage.sessionClaimLost?.(this.#leaseId())) {
			this.#claimSession();
			const claim = this.#sessionClaim;
			if (!claim || claim.sessionId !== this.#sessionId || claim.release) return false;
		}
		return this.#followParentMove();
	}

	/**
	 * Whether {@link #parentMoveFollow} follows the parent of the transcript this manager has now: a follow started
	 * for a transcript it has since left (a switch to another file while it waited), or before a switch back to the
	 * same path, is not this transcript's, and ends at its own checks without writing.
	 */
	#parentMoveFollowOfThisFile(): boolean {
		return (
			this.#parentMoveFollow !== undefined &&
			this.#parentMoveFollowFile === this.#sessionFile &&
			this.#parentMoveFollowGeneration === this.#switchGeneration
		);
	}

	/** Whether a switch has set a new file since `generation` was read (see {@link #switchGeneration}). */
	#switchedSince(generation: number): boolean {
		return this.#switchGeneration !== generation;
	}

	/**
	 * For a subagent transcript (`<parent stem>/…/<agent>.jsonl`) whose
	 * parent session's lease is lost: start following the parent, once, and
	 * return `true`. The caller writes nothing; the entries stay in memory
	 * until {@link #runParentMoveFollow} moves this transcript under the
	 * sibling the parent goes on in and publishes it there, keeping its id.
	 * `false` for a main session, which moves off itself. With `recordLeft` false (a switch whose claim another
	 * process refused, which never had the transcript), a fork beside the parent does not record it as left. A
	 * follow still running for a transcript this manager has left does not count as this one's: this transcript
	 * starts its own, with its own `recordLeft`.
	 */
	#followParentMove({ recordLeft = true }: { recordLeft?: boolean } = {}): boolean {
		this.#dropStartedSessionFile();
		if (this.#parentMoveFollowOfThisFile()) return true;
		// Only a store that claims a subagent transcript under its parent's lease (SQL storage) follows the parent.
		if (!this.#storage.acquireSessionClaim) return false;
		const childFile = this.#sessionFile;
		const root = childFile ? sessionLeaseRoot(childFile) : undefined;
		if (!childFile || !root || this.#released || !path.resolve(childFile).startsWith(`${root.stem}${path.sep}`)) {
			return false;
		}
		this.#fileIsCurrent = false;
		this.#rewriteRequired = true;
		const generation = this.#switchGeneration;
		const follow: Promise<void> = this.#runParentMoveFollow(childFile, root.stem, recordLeft, generation).finally(
			() => {
				if (this.#parentMoveFollow === follow) this.#parentMoveFollow = undefined;
			},
		);
		this.#parentMoveFollow = follow;
		this.#parentMoveFollowFile = childFile;
		this.#parentMoveFollowGeneration = generation;
		return true;
	}

	/**
	 * Wait, briefly, for the parent session `<parentStem>.jsonl` to go on in a
	 * sibling in this process (it learns of the loss from the same lease, so
	 * its move-off is recorded by then), follow any further move-offs of that
	 * sibling, and move this transcript, `childFile`, to the same relative path
	 * under the last sibling's artifacts directory once the parent's artifact
	 * copy there has landed. An existing destination must hold this same child
	 * journal before the follow adopts the path, or be the empty journal the
	 * parent's copy left marked uncopied for this transcript (the parent's own
	 * copy, pending, which the follow fills). A refused destination leaves
	 * the entries pending and the failure visible to flush and close. The
	 * destination is the one the parent is at after the follow's last await:
	 * a move of the parent in this process (a move back included) that ran
	 * while the follow read is waited for, and the follow resolves again.
	 * When the parent does not go on here (another process holds or moved it,
	 * and nothing records where), this transcript forks to a session of its own
	 * beside the parent file, under a lease it takes there, its header naming
	 * the parent as `parentSession` (a lease row names no successor, and a
	 * move keeps the parent's id), and publishes its whole transcript there:
	 * no entry is lost, and no id is stranded. A follow from before a switch set its new file (`generation`, see
	 * {@link #switchedSince}) moves and publishes nothing; one that moves while a switch loads is recorded by it
	 * ({@link #activeSwitch}). A transcript read from its newest compaction's cut on reads the entries before the cut
	 * before it moves either way; a read that fails moves nothing and is latched for flush and close to report.
	 */
	async #runParentMoveFollow(
		childFile: string,
		parentStem: string,
		recordLeft: boolean,
		generation: number,
	): Promise<void> {
		const parent = `${parentStem}.jsonl`;
		const deadline = Date.now() + PARENT_MOVE_WAIT_MS;
		while (!sessionMoveOffs.has(parent) && Date.now() < deadline) await Bun.sleep(20);
		const stillFollowing = () =>
			this.#sessionFile === childFile && !this.#switchedSince(generation) && !this.#entriesReleased;
		if (!stillFollowing()) return;
		// The transcript is published whole where it goes: the entries before the newest compaction's cut of one read
		// from it on are read before it moves, so a read that fails moves and writes nothing. The failure is latched for
		// flush and close to report, the entries stay, and the next write follows again.
		if (this.#history) {
			try {
				await this.loadHistory();
			} catch (error) {
				this.#noteDiskFailure(error);
				return;
			}
			if (!stillFollowing()) return;
		}
		let next: string;
		let nextSize: number | null;
		// Read with the destination: a publish that landed while the follow waited makes the transcript a published one.
		let neverPublished = false;
		// The destination is where the parent is after the follow's last await. A move of the parent's journal and tree
		// in this process (see #moveTo, a move back included) while the follow waited for the copies or read the
		// destination names another one: the follow waits for that move to settle and resolves the destination again.
		for (;;) {
			const { sibling, copies } = parentMoveTarget(parent);
			if (sibling === undefined) {
				this.#parentMoveFollow = undefined;
				this.#heldAdoptionFile = undefined;
				const parentSession = sessionLeaseRoot(childFile)?.id ?? this.#sessionId;
				this.#closeWriterEventually();
				this.#leaveJournal(
					"open-elsewhere",
					{ why: "its parent session is another omp process's" },
					{ dir: path.dirname(parentStem), parentSession },
					{ recordLeft, mechanism: "parent-without-copy" },
				);
				if (this.#released) this.#closeOwesPublish = true;
				else this.#rewriteSynchronously();
				return;
			}
			for (const copied of copies) await copied;
			if (!stillFollowing()) return;
			next = path.join(sibling.slice(0, -JSONL_SUFFIX_LENGTH), path.relative(parentStem, path.resolve(childFile)));
			// What refuses `next`. It counts only where the parent still is: a move of the parent since the read can have
			// taken the journal from there.
			let refusal: unknown;
			nextSize = null;
			try {
				// Read the stored header, even when the index already holds the copy's size.
				const { header } = await probeSessionFile(next, this.#storage, { refresh: readsRefreshing(this.#storage) });
				nextSize = this.#storage.existsSync(next) ? this.#storage.statSync(next).size : null;
				const own = this.#header;
				// A transcript that published nothing has no copy at `next`, whatever the parent's copy holds at that key: its
				// publish states that the key must hold nothing, and a refusal moves it on (see #moveOffUnpublishedFresh). So
				// only a transcript that published needs the journal there to be its own before it adopts that key's size.
				neverPublished = this.#unpublishedFreshPath === childFile;
				if (
					!neverPublished &&
					nextSize !== null &&
					(!header ||
						header.id !== own.id ||
						header.timestamp !== own.timestamp ||
						(header.parentSession ?? null) !== (own.parentSession ?? null))
				) {
					// The parent's copy of this transcript that failed left an empty journal there, marked uncopied with
					// this transcript as its source (`markUncopiedJournals`): that is the parent's own copy, pending, which
					// this transcript fills. Anything else there is another journal, and the follow refuses it.
					const pending = !header && nextSize === 0 && (await isUncopiedJournalOf(this.#storage, next, childFile));
					// The size read again after the mark's read: a write there since makes it another journal's.
					nextSize = this.#storage.existsSync(next) ? this.#storage.statSync(next).size : null;
					if (!pending || nextSize !== 0) {
						refusal = new Error(`Cannot follow the parent: ${next} does not hold this child journal.`);
					}
				}
			} catch (error) {
				refusal = error;
			}
			if (!stillFollowing()) return;
			const moving = sessionTreeMoves.get(sibling);
			if (moving) {
				await moving;
				if (!stillFollowing()) return;
				continue;
			}
			if (parentMoveTarget(parent).sibling !== sibling) continue;
			if (refusal !== undefined) {
				this.#noteDiskFailure(refusal);
				return;
			}
			break;
		}
		this.#closeWriterEventually();
		this.#sessionClaim?.release?.();
		this.#sessionClaim = undefined;
		this.#leaveJournal("open-elsewhere", {}, undefined, { adopt: next, mechanism: "parent-copy" });
		// The parent's copy holds a copy of this transcript (or will, once this manager fills its pending copy), which
		// this manager goes on in.
		this.#journal = { journalId: this.#sessionId, copiedFrom: this.#journal };
		this.#heldAdoptionFile = undefined;
		if (this.#activeSwitch) this.#activeSwitch.left = { id: this.#sessionId, file: next };
		if (neverPublished) this.#unpublishedFreshPath = next;
		// The parent's copy holds this transcript's durable bytes; the publish replaces them.
		this.#expectedDiskSize = neverPublished ? null : nextSize;
		this.#fileIsCurrent = false;
		this.#rewriteRequired = true;
		this.#artifactManager = null;
		this.#artifactManagerSessionFile = null;
		this.#rememberBreadcrumb(this.#cwd, next);
		this.#claimSession();
		this.#notifyPersistenceNotice({ reason: "open-elsewhere", from: childFile, to: next });
		// The follow is over: the transcript is at its new path, and its publish is an ordinary one.
		this.#parentMoveFollow = undefined;
		if (this.#released) this.#closeOwesPublish = true;
		else this.#rewriteSynchronously();
	}

	/**
	 * Stop this `OMP_SESSION_EXCLUSIVE=1` session instead of moving it to
	 * another id: seal it, so nothing more is written anywhere, and end the
	 * process non-zero, naming the reason and, for a lease, its holder's host
	 * and pid. The launcher that named the session restarts it under the
	 * same id. The holder is looked up for at most
	 * {@link EXCLUSIVE_STOP_HOLDER_LOOKUP_MS}: a database that stopped
	 * answering must not keep a sealed session's process alive. Until the
	 * process ends, a flush or close that finds an entry storage does not hold
	 * rejects with the stop instead of reporting it saved.
	 */
	#stopExclusive(
		reason: SessionPersistenceNotice["reason"],
		detail: { holder?: SessionClaimHolder; why?: string },
	): void {
		if (this.#exclusiveStop) return;
		const sessionId = this.#sessionId;
		const sessionFile = this.#sessionFile;
		const why =
			detail.why ??
			{
				contested: "another writer changed its file",
				replaced: "its file now holds another session",
				"open-elsewhere": "another omp process holds it",
			}[reason];
		const announced = Promise.withResolvers<void>();
		this.#exclusiveStop = {
			error: new SessionExclusiveStopError(sessionId, reason, why),
			announced: announced.promise,
			dropped: false,
		};
		this.seal();
		// Another writer took the session: this process no longer accounts for what is written to it.
		this.#dropStartedSessionFile();
		void (async () => {
			try {
				const lookup =
					detail.holder === undefined && reason === "open-elsewhere"
						? this.#storage.sessionClaimHolder?.(this.#leaseId())
						: undefined;
				const holder =
					detail.holder ??
					(lookup &&
						(await Promise.race([
							lookup.catch(() => undefined),
							Bun.sleep(EXCLUSIVE_STOP_HOLDER_LOOKUP_MS).then(() => undefined),
						])));
				const by = holder ? ` (host ${holder.host}, pid ${holder.pid})` : "";
				logger.error("Session stops: OMP_SESSION_EXCLUSIVE=1 keeps it from moving to another id", {
					sessionId,
					sessionFile,
					reason,
					holder,
				});
				process.stderr.write(
					`Session ${sessionId} stops (${reason}): ${why}${by}. OMP_SESSION_EXCLUSIVE=1 keeps it from moving to another id.\n`,
				);
			} finally {
				announced.resolve();
			}
			// The stop ends the process at once, without postmortem's cleanup, so nothing more of the session runs; a
			// claim the store still holds (a subagent's, the session's own when a write found the file changed) goes
			// back first, within the release's bound. The session's lost or refused claim deletes nothing.
			await this.#storage.releaseHeldClaims?.().catch(() => undefined);
			process.exit(1);
		})();
	}

	/**
	 * Whether the `OMP_SESSION_EXCLUSIVE=1` stop `stop` left an entry storage does not hold: one the durable frontier
	 * does not cover as confirmed (its write was refused, or never confirmed) and the last load did not read from
	 * storage either, or one appended after the stop, which the seal dropped. Nothing writes either once the session
	 * stopped.
	 */
	#stopLeftEntriesUnsaved(stop: { dropped: boolean }): boolean {
		const durable = this.#durable;
		const loaded = this.#loadedEntries;
		const stored =
			(durable?.generation === this.#entriesGeneration && durable.confirmed === this.#entries.length) ||
			(loaded !== undefined &&
				loaded.file === this.#sessionFile &&
				loaded.generation === this.#entriesGeneration &&
				loaded.count === this.#entries.length);
		return stop.dropped || (!stored && this.#shouldHaveSessionFile());
	}

	/**
	 * A switch (or reread) of a session that stopped under `OMP_SESSION_EXCLUSIVE=1` rejects once the stop line is on
	 * stderr, before it sets a new file: the stop is judged against the session that stopped, which stays this
	 * manager's until the process ends.
	 */
	async #refuseSwitchAfterStop(stop: { error: SessionExclusiveStopError; announced: Promise<void> }): Promise<never> {
		await stop.announced;
		const { sessionId, reason, why } = stop.error;
		throw new SessionExclusiveStopError(sessionId, reason, why, "it opens no other session");
	}

	/**
	 * After an `OMP_SESSION_EXCLUSIVE=1` stop, reject with it when storage does not hold every entry, once the
	 * writes still queued and the append confirmations settled and the stop line is on stderr: no caller may take an
	 * entry for saved while the process ends without it, and none acts on the rejection before the stop is named.
	 */
	async #rejectIfStopLeftEntriesUnsaved(): Promise<void> {
		const stop = this.#exclusiveStop;
		if (!stop) return;
		await this.#storage.drain(this.#closingPath()).catch(() => undefined);
		await Promise.all(this.#pendingAppendConfirmations);
		if (!this.#stopLeftEntriesUnsaved(stop)) return;
		await stop.announced;
		throw stop.error;
	}

	/**
	 * Whether another writer owns this session (a live omp process, or a second
	 * manager in this process on the same journal), so this process's next write
	 * would move it to a sibling (`"open-elsewhere"`) instead of appending.
	 * Claims the session when it is free, as a write would.
	 */
	isOwnedElsewhere(): boolean {
		return this.#sessionOwnedElsewhere();
	}

	/**
	 * `#sessionFile` when `error` reports that it changed since this manager
	 * last wrote it, which the caller can recover from; `undefined` reports the
	 * conflict as before. A fresh file that already exists is never recovered,
	 * so a colliding sibling cannot move again. Backends that defer sync
	 * publishes also report as before: there a conflict can be this manager
	 * racing its own unconfirmed publish, not another writer. The one
	 * exception is a write this manager queued (`queued`) on a store that
	 * recovers queued conflicts (see {@link #recoversQueuedConflicts}), which
	 * lets this manager's own writes settle before it reads the file again; a
	 * refused full rewrite on such a store goes to that recovery too (see
	 * {@link #recoverQueuedConflict}).
	 */
	#conflictedSessionFile(error: unknown, queued = false): string | undefined {
		const sessionFile = this.#sessionFile;
		if (
			!(error instanceof SessionWriteConflictError) ||
			error.expectedSize === null ||
			!sessionFile ||
			path.resolve(error.path) !== path.resolve(sessionFile) ||
			!this.#persist ||
			this.#released ||
			this.#sessionFileRelocating ||
			this.#exclusiveStop ||
			(this.#storage.defersSyncPublish && !(queued && this.#recoversQueuedConflicts()))
		) {
			return undefined;
		}
		return sessionFile;
	}

	/**
	 * Whether a write conflict the store reports for a write this manager
	 * queued is recovered (see {@link #recoverQueuedConflict}) rather than
	 * reported: only on SQL storage that claims sessions, the one deferring
	 * store whose appends are checked against the size this manager expects.
	 */
	#recoversQueuedConflicts(): boolean {
		return this.#storage.defersSyncPublish === true && this.#storage.acquireSessionClaim !== undefined;
	}

	/**
	 * A visitor of the stored transcript, entry by entry, that finds the entries
	 * it holds that this manager does not, with the visit's `options`, which
	 * count its malformed records and the bytes it read (`bytes()`: the stored
	 * size once it read the whole transcript). `found()` is `undefined` when the
	 * transcript is not this session's journal (its first entry is not this
	 * session's header), and the visit stops there. `at` is where they go in
	 * `#entries` to keep the file's order: after the last entry both hold, so
	 * this manager's entries the file lacks still follow them; `order` lists
	 * every entry the file holds in its order, for a file that holds them
	 * elsewhere or this manager's entries in another order.
	 * `extendsFrontier` reports that the file is this manager's first
	 * `shared` entries, at least the durable frontier's, followed only by
	 * them: another writer (a clone's original healing a missed entry) may
	 * have appended this manager's own next entries before them. The read
	 * keeps every record as stored (`whole`), and finds each entry both hold
	 * whose line another writer rewrote in place: its digest is not the one
	 * this manager knows, or either is unknown. A changed or moved line keeps
	 * the frontier from extending. One scan serves one read: a read again
	 * starts a new scan. A read of the journal this session writes: its finds
	 * are `journal` entries (see {@link ForeignEntries}).
	 */
	#foreignEntryScan(): ForeignEntryScan {
		return this.#journalScan(this.#sessionId, "journal");
	}

	/**
	 * The reconcile read of the journal this session left (`journalOf`, the session it held there): its finds are
	 * `fork` entries (see {@link ForeignEntries}), the file's copies of entries both hold that another writer rewrote
	 * among them (`edited`). None of that journal's line ranges or sizes are this session's, so it extends no frontier.
	 */
	#forkReconcileScan(journalOf: string): ForeignEntryScan {
		return this.#journalScan(journalOf, "fork");
	}

	/** The visitor {@link #foreignEntryScan} and {@link #forkReconcileScan} share, finding `kind` entries. */
	#journalScan(journalOf: string, kind: "journal" | "fork"): ForeignEntryScan {
		let ownJournal: boolean | undefined;
		let header: SessionHeader | undefined;
		let malformedRecords = 0;
		let bytes = 0;

		let sharedInOrder = true;
		let moved = false;
		const foreign: SessionEntry[] = [];
		const shared = new Set<string>();
		const order: string[] = [];
		const listed = new Set<string>();
		const records: SessionEntry[] = [];
		const lineStarts = [0];
		const linePositions: number[] = [];
		let linePosition = 0;
		const changed = new Set<string>();
		return {
			visit: raw => {
				if (ownJournal === undefined) {
					ownJournal = raw.type === "session" && raw.id === journalOf;
					if (ownJournal) header = raw as SessionHeader;
					return ownJournal;
				}
				const entry = raw as SessionEntry;
				records.push(entry);
				if (kind === "fork") {
					const start = storedSessionLine(entry)?.start;
					while (
						start !== undefined &&
						lineStarts[linePosition + 1] !== undefined &&
						lineStarts[linePosition + 1]! <= start
					)
						linePosition++;
					linePositions.push(start === undefined ? Number.MAX_SAFE_INTEGER : linePosition);
				}
				const sharedEntry = this.#index.get(entry.id);
				if (!sharedEntry) {
					foreign.push(entry);
					if (!listed.has(entry.id)) {
						listed.add(entry.id);
						order.push(entry.id);
					}
					return true;
				}
				shared.add(entry.id);
				if (!listed.has(entry.id)) {
					listed.add(entry.id);
					order.push(entry.id);
				}
				if (
					foreign.length > 0 ||
					this.#entries[shared.size - 1]?.id !== entry.id ||
					sharedEntry.parentId !== entry.parentId
				) {
					sharedInOrder = false;
				}
				if (kind === "fork") return true;
				const line = storedSessionLine(entry);
				const known = this.#storedLines.get(entry.id) ?? storedSessionLine(sharedEntry);
				const digest = line ? storedLineDigest(line) : undefined;
				const knownDigest = known ? storedLineDigest(known) : undefined;
				if (
					!line ||
					!known ||
					digest === undefined ||
					knownDigest === undefined ||
					digest !== knownDigest ||
					line.bytes !== known.bytes
				) {
					changed.add(entry.id);
				} else if (line.start !== known.start) {
					moved = true;
				}
				return true;
			},
			options: {
				onMalformedRecord: () => {
					malformedRecords++;
				},
				onStoredChunk: chunk => {
					if (kind === "fork") {
						for (let newline = chunk.indexOf(10); newline !== -1; newline = chunk.indexOf(10, newline + 1)) {
							lineStarts.push(bytes + newline + 1);
						}
					}
					bytes += chunk.byteLength;
				},
			},
			bytes: () => bytes,
			found: () => {
				if (!ownJournal || !header) return undefined;
				let at = this.#entries.length;
				while (at > 0 && !shared.has(this.#entries[at - 1]!.id)) at--;
				if (kind === "fork") {
					return {
						kind,
						header,
						records,
						linePositions,
						foreign,
						edited: [],
						at,
						shared: shared.size,
						extendsFrontier: false,
						order,
					};
				}
				const removed = this.#entries.filter((entry): entry is CustomEntry => {
					if (!isPatchOrPruneRecord(entry) || listed.has(entry.id) || patchedEntryIds(entry).length === 0)
						return false;
					const line = this.#storedLines.get(entry.id);
					return line !== undefined && !unconfirmedPatchLines.has(line);
				});
				const durable = this.#durable;
				const extendsFrontier =
					sharedInOrder &&
					!moved &&
					changed.size === 0 &&
					removed.length === 0 &&
					malformedRecords === 0 &&
					durable?.generation === this.#entriesGeneration &&
					durable.issued === durable.confirmed &&
					shared.size >= durable.confirmed;
				return {
					kind,
					foreign,
					at,
					shared: shared.size,
					extendsFrontier,
					order,
					whole: { header, records, changed, removed, moved: moved || !sharedInOrder },
				};
			},
		};
	}

	/**
	 * Keep the entries another writer added to `#sessionFile`, whose bytes now
	 * measure `diskSize`. They join this session's tree as a side branch (their
	 * parents are entries both writers loaded) at their place in the file, and
	 * the active leaf stays this session's. When the file is exactly this
	 * manager's first entries, at least the durable frontier's, followed by
	 * them, the frontier extends over all of them, so this manager's next
	 * entries follow as an append; otherwise the retried rewrite republishes
	 * them with the rest. A `tool_result_prune` record among them blanks the
	 * tool results it names, and an `entry_patch` record sets its fields on
	 * the entries it names, as a load does: the rewrite writes those effects
	 * inline and the patch record empty. The labels and title follow the
	 * journal's order.
	 *
	 * An entry both hold that another writer rewrote in place is taken in one
	 * way, the one the read that found it decides (`found.kind`, see
	 * {@link ForeignEntries}), never two:
	 * - a whole read of this session's journal (`journal`) rebuilds such entries
	 *   from their stored lines ({@link #rebuildForeignRewrites}) and supplies the
	 *   stored line ranges. When the read first loaded the entries before the
	 *   newest compaction's cut (`historyLoaded`), no compaction keeps a resume
	 *   record: the prefix read does not prove the entries used to fold those
	 *   states stayed unchanged. An entry with an unsaved in-place edit blocks the
	 *   adoption, which then returns why, before anything of it applies.
	 * - a reconcile uses the merged effective values prepared by {@link #takeInForkedSource}. Its record effects
	 *   were folded into those values, so none apply over the result and its size never moves this frontier.
	 *
	 * Either way an entry taken in again reaches what a rebuilt one reaches: the
	 * labels, the title fold, the revisions a cache of the entries keys on, and
	 * {@link onForeignEntryPatches}, so the live messages, and the next request,
	 * carry the journal's version.
	 */
	#adoptForeignEntries(found: ForeignEntries, diskSize: number, historyLoaded = false): Error | undefined {
		const tracksJournal = found.kind !== "fork";
		const leaf = this.#index.leafId();
		const durable = this.#durable;
		const entriesBefore = this.#entries;
		const titlesBefore = entriesBefore.filter(isTitleRecord).map(entry => ({ ...entry }));
		const priorConflicts = this.#conflicts().open;
		const formerlyWithheld = new Map<string, SessionEntry>();
		for (const [id, conflict] of priorConflicts) {
			const disputed = this.#disputedValues.get(conflict.conflictId);
			if (!disputed) continue;
			const entry = this.#index.get(id);
			if (entry) formerlyWithheld.set(id, this.#forkValue(entry, disputed.debt.mask));
		}
		const kept: SessionEntry[] = [];
		const keptIds = new Set<string>();
		const removedTargets = (found.whole?.removed ?? []).flatMap(patchedEntryIds);
		for (const entry of found.foreign) {
			// A recovery that raced this one may already have kept it.
			if (this.#index.has(entry.id) || keptIds.has(entry.id)) continue;
			keptIds.add(entry.id);
			kept.push(entry);
		}
		const rewrites = found.kind === "journal" ? this.#foreignRewriteTargets(found.whole, kept, keptIds) : undefined;
		if (rewrites) {
			for (const id of rewrites.affected) {
				const entry = this.#index.get(id);
				if (entry && this.#pendingInlineEdits.has(entry)) {
					return new Error(`Cannot take in entry ${id} from another writer: it has an unsaved in-place edit.`);
				}
			}
		}
		// Both writers changed these: entries this session edited in place with no registration that the other writer
		// rewrote, or that a record of the other writer's names. Each is taken again from the journal, whose value
		// stands, and the edit is refused unless it gave the same value as the journal stores it (see rewriteEntries).
		const contested = new Map<string, SessionEntry>();
		if (rewrites) {
			for (const id of new Set([...rewrites.affected, ...kept.flatMap(namedEntryIds), ...removedTargets])) {
				const entry = this.#index.get(id);
				if (!entry || !rewrites.stored.has(id) || this.#directEdit(entry) === undefined) continue;
				contested.set(id, structuredCloneDeep(entry));
				rewrites.affected.add(id);
			}
		}
		const hydrated: SessionEntry[] = [];
		const targets = wholeTargetsOf(this.#index, hydrated);
		const before = new Map<string, ForeignPatchedEntryBefore>();
		this.#rememberForeignPatchTargets(kept.flatMap(patchedEntryIds), targets, before);
		if (found.kind === "fork")
			this.#rememberForeignPatchTargets(
				(found.conflicts ?? []).map(conflict => conflict.entryId),
				targets,
				before,
			);
		const invalidBefore = this.getInvalidCompactionIds();
		// Each insert moves the leaf: readers holding the old branch must not see it grow onto another branch.
		if (kept.length > 0) this.#index.detachBranchView();
		for (const entry of kept) {
			if (entry.type === "message" && entry.message.role === "assistant") normalizeAssistantUsage(entry.message);
			if (entry.type === "compaction")
				reconcileCompactionDerivedFields(entry, undefined, data => this.resolveFrameData(data));
			SessionManager.#sanitizeLoadedEntry(entry);
			this.#index.insert(entry);
		}
		this.#index.setLeaf(leaf);
		this.#entries = found.order
			? this.#entriesInFileOrder(kept, found.order)
			: [...entriesBefore.slice(0, found.at), ...kept, ...entriesBefore.slice(found.at)];
		if (tracksJournal) this.#expectedDiskSize = diskSize;
		for (const record of found.whole?.removed ?? []) {
			// Keep the branch's parent link, but never replay a record the writer removed.
			record.data = record.customType === ENTRY_PATCH_CUSTOM_TYPE ? { patches: [] } : { results: [] };
			this.#storedLines.delete(record.id);
		}
		// The reconcile's copies of entries both hold that another writer rewrote: their fields go on this manager's,
		// before any record applies over them.
		const rewritten =
			found.kind === "fork" ? this.#takeRewrittenEntries(found.edited, targets, before) : new Set<string>();
		const priorCompactions = new Map<string, CompactionEntry>();
		if (tracksJournal) {
			for (const id of new Set(kept.flatMap(patchedEntryIds))) {
				const entry = targets.get(id);
				if (entry?.type === "compaction") priorCompactions.set(id, structuredCloneDeep(entry));
			}
		}
		// A cold target is made whole without reading its images and goes back to the store with the new values. A
		// record the journal already holds applies after the body it describes, this manager's own records included:
		// the prune that blanked a tool result another writer then rewrote still blanks it.
		const { pruned, patched } = tracksJournal
			? applySessionRecords(kept, targets)
			: { pruned: false, patched: false };
		for (const [id, prior] of priorCompactions) {
			// Rebuilt targets need to compare their final replayed inputs against this same snapshot.
			if (rewrites?.affected.has(id)) continue;
			const entry = targets.get(id);
			if (entry?.type === "compaction") {
				reconcileCompactionDerivedFields(
					entry,
					prior,
					data => this.resolveFrameData(data),
					() => this.#projectEntries(this.#index.pathTo(id, false)),
				);
			}
		}
		if (found.kind === "appended" && found.extendsFrontier && patched) {
			this.#trimUnwrittenPatches(kept, this.#entries.slice(found.at + kept.length));
		}
		for (const target of hydrated) {
			if (!convertToColdEntry(target, () => this.#openColdStore()))
				resolveBlobRefsInEntriesSync([target], this.#blobs);
		}
		// Load the prefix when a decision or edit names an entry before the cut.
		if (this.#history && kept.some(record => compactionRecordTargets(record).some(id => !this.#index.has(id)))) {
			this.#history.foreignPatchBeforeCut = true;
		}
		const rebuilt =
			found.kind === "journal" && rewrites
				? this.#rebuildForeignRewrites(found.whole, rewrites, before, priorCompactions)
				: undefined;
		const rebuiltIds = rebuilt?.ids;
		const taken = rebuiltIds?.size ?? 0;
		// An entry taken field by field keeps its object, id and parent, so the index still holds it where it was: the
		// labels are set again below (a reconcile read always carries the file's `order`), and the reducers follow the
		// revisions.
		if (taken > 0 || rewritten.size > 0) {
			this.#index.detachBranchView();
			this.#reindexEntries();
			this.#index.setLeaf(leaf);
		} else if (kept.length > 0 || found.order) {
			this.#index.relabel(this.#entries);
		}
		if (found.whole) {
			for (const record of found.whole.records) {
				const line = storedSessionLine(record);
				const entry = this.#index.get(record.id);
				if (!line || !entry) continue;
				this.#storedLines.set(record.id, line);
				if (entry !== record) rememberStoredSessionLine(entry, line);
			}
		}
		this.#durable =
			tracksJournal && found.extendsFrontier && durable && kept.length === found.foreign.length
				? durableFrontier(this.#entriesGeneration, found.shared + kept.length, diskSize)
				: undefined;
		// A title record another writer rewrote in place is one the fold reads anew, rebuilt or taken field by field.
		const rewrittenTitles = this.#entries.filter(
			entry => (rebuiltIds?.has(entry.id) || rewritten.has(entry.id)) && isTitleRecord(entry),
		);
		this.#takeStandingTitle([...kept, ...rewrittenTitles], titlesBefore);
		const dropped = historyLoaded ? this.#dropResumeRecords(() => true) : (rebuilt?.droppedResume ?? false);
		if (taken > 0 || rewritten.size > 0 || dropped) {
			this.#loadRevision++;
			this.#readRevision++;
		}
		const changed = new Set([
			...kept.flatMap(patchedEntryIds),
			...(rebuiltIds ?? []),
			...rewritten,
			...removedTargets,
		]);
		if (found.kind === "fork") {
			for (const conflict of found.conflicts ?? []) {
				this.#stageDecisionRecord(FORK_CONFLICT_CUSTOM_TYPE, conflict);
				changed.add(conflict.entryId);
			}
			this.#tryReleaseWithheld(changed, formerlyWithheld);
			this.#invalidateCompactions(changed, new Set([...invalidBefore, ...(found.crossed ?? [])]));
		}
		if (tracksJournal) {
			const decisions = kept.filter(
				(entry): entry is CustomEntry =>
					entry.type === "custom" &&
					(entry.customType === FORK_CONFLICT_CUSTOM_TYPE ||
						entry.customType === FORK_CONFLICT_RESOLVED_CUSTOM_TYPE),
			);
			if (decisions.length > 0) {
				const committed = this.#entries.filter(entry => !this.#uncommittedResolutions.has(entry));
				applyWithheldResolutions(committed, targets);
				for (const record of decisions) {
					if (isForkConflictData(record.data) || isForkConflictResolvedData(record.data))
						changed.add(record.data.entryId);
				}
			}
			this.#tryReleaseWithheld(changed, formerlyWithheld);
			this.#invalidateCompactions(new Set([...(rebuiltIds ?? []), ...removedTargets]), invalidBefore);
		}
		// The entry now holds the journal's value, masked by the store; the edit holds this session's, unmasked. Both
		// are compared as the store writes them, so an edit that gave the other writer's value is no conflict.
		const mask = contested.size > 0 ? this.storeMask() : null;
		for (const [id, local] of contested) {
			const entry = this.#index.get(id);
			// Both writers gave the entry the same value: nothing was lost.
			if (
				entry &&
				!isColdEntry(entry) &&
				jsonDeepEquals(entryContent(this.#forkValue(local, mask)), entryContent(this.#forkValue(entry, mask)))
			)
				continue;
			this.#refuseDirectEdit(id, local);
		}
		// What this manager now holds of every entry it took in is the base a later direct edit is told by.
		this.#rebase([...kept, ...(found.whole?.removed ?? []), ...Array.from(changed, id => this.#index.get(id))]);
		if (kept.length > 0 || changed.size > 0 || pruned || patched || dropped || found.whole?.removed.length) {
			this.#contentRevision++;
			this.#bodyRevision++;
			for (const id of this.#conflicts().open.keys()) if (!priorConflicts.has(id)) changed.add(id);
			this.#notifyForeignEntryPatches(kept, before, changed);
			if (this.#conflicts().open !== priorConflicts && (this.#conflicts().open.size > 0 || priorConflicts.size > 0))
				this.#notifyWithheldChange();
		}
		if (kept.length > 0)
			logger.warn("Kept session entries another writer added", {
				sessionFile: this.#sessionFile,
				adopted: kept.length,
			});
		return undefined;
	}

	/**
	 * `#entries` and `kept` as the file orders them (`order`), then this manager's entries the file lacks, in their
	 * order: a rewrite then keeps the file's order, the one the journal's records are read in.
	 */
	#entriesInFileOrder(kept: readonly SessionEntry[], order: readonly string[]): SessionEntry[] {
		const byId = new Map<string, SessionEntry>();
		for (const entry of this.#entries) byId.set(entry.id, entry);
		for (const entry of kept) byId.set(entry.id, entry);
		const placed: SessionEntry[] = [];
		for (const id of order) {
			const entry = byId.get(id);
			if (!entry) continue;
			placed.push(entry);
			byId.delete(id);
		}
		for (const entry of this.#entries) if (byId.has(entry.id)) placed.push(entry);
		return placed;
	}

	/**
	 * Take, and store, the title the journal gives once `kept`, another writer's entries, joined `#entries` at
	 * their place in the journal. Nothing changes unless a title record is new (one of `kept`) or moved out of the
	 * order `titlesBefore`, the records before, held them in. Records fold in journal order as
	 * {@link setSessionName} takes titles: a user rename replaces the title, an auto title only one that is no
	 * user's. When the records before explain the title this manager held (their fold gives it), the fold of all
	 * the records, in their new order, gives the title. When they do not (a branch copy that inherited a later
	 * rename than the records it holds, a session read from its newest compaction on, a title from before records
	 * were kept), that title stands for everything up to the last record this manager held, and only the records
	 * after it fold over it. A record whose title, source or time cannot be a title's counts as none
	 * ({@link isTitleRecord}). The title changes when the record the fold gives has another source or another whole
	 * title than the one this manager holds (the record's own when the slot gave this manager only a cut of it).
	 * When the title changed, or `kept` holds a title record (its writer may have written the slot and the
	 * recent-sessions title index), the title that stands is recorded in that index and stored as a rename stores
	 * it ({@link #storeTitleInPlace}). A record holds the title as the store keeps it, a held value masked; the
	 * slot write masks it again without nesting a marker.
	 */
	#takeStandingTitle(kept: readonly SessionEntry[], titlesBefore: readonly TitleChangeEntry[]): void {
		const titles = this.#entries.filter(isTitleRecord);
		const keptIds = new Set<string>();
		for (const entry of kept) if (isTitleRecord(entry)) keptIds.add(entry.id);
		let from = titles.findIndex(entry => keptIds.has(entry.id));
		let known = 0;
		for (let index = 0; index < titles.length && (from < 0 || index < from); index++) {
			const entry = titles[index]!;
			if (keptIds.has(entry.id)) continue;
			if (titlesBefore[known]?.id !== entry.id) {
				from = index;
				break;
			}
			known++;
		}
		if (from < 0 && known === titlesBefore.length) return;
		const fold = (records: readonly TitleChangeEntry[], source?: SessionTitleSource) => {
			let taken: TitleChangeEntry | undefined;
			for (const entry of records) {
				if (entry.source !== "user" && source === "user") continue;
				taken = entry;
				source = entry.source;
			}
			return taken;
		};
		// Whether `entry` gives the title this manager holds: its title, or the cut of it a title slot holds, which
		// is what a session read from its journal holds.
		const holds = (entry: TitleChangeEntry) =>
			entry.source === this.#titleSource &&
			(entry.title === this.#sessionName ||
				slottedTitle({
					title: entry.title,
					source: entry.source,
					updatedAt: this.#titleUpdatedAt || this.#header.timestamp,
				}).title === this.#sessionName);
		const before = fold(titlesBefore);
		const explained = before ? holds(before) : this.#sessionName === undefined;
		let lastKnown = -1;
		titles.forEach((entry, index) => {
			if (!keptIds.has(entry.id)) lastKnown = index;
		});
		const taken = explained ? fold(titles) : fold(titles.slice(lastKnown + 1), this.#titleSource);
		// The title this manager holds, whole: the title of the record that gives it when the records before explain
		// it (the slot holds a cut of a long one, which another long title can share), else the one it holds.
		const held = explained && before ? before.title : this.#sessionName;
		const changed = taken !== undefined && (taken.source !== this.#titleSource || taken.title !== held);
		if (taken && changed) {
			this.#sessionName = taken.title;
			this.#titleSource = taken.source;
			this.#titleUpdatedAt = new Date(Date.parse(taken.timestamp)).toISOString();
			this.#header.title = taken.title;
			this.#header.titleSource = taken.source;
			if (taken.source === "user") this.#titleRevision++;
			this.#notifySessionNameListeners();
		}
		if (!changed && keptIds.size === 0) return;
		// The recent-sessions title index follows, as a rename's does (setSessionName): also when the title stays,
		// since the other writer may have recorded its own title there, as it may have written the slot.
		const stands = this.#sessionName;
		if (stands !== undefined && this.#persist && this.#storage instanceof FileSessionStorage) {
			recordMaskedHistory(this, stands, "title", stored => recordSessionTitle(this.#sessionId, stored));
		}
		this.#storeTitleInPlace();
	}

	/**
	 * Owe the store of the title that stands, as a rename does ({@link #persistTitleChangeEntry}), with no record of
	 * its own, and start it ({@link #storeOwedTitle}). It is owed until stored: `flush()` and `close()` store it too,
	 * the one past a {@link seal} as well, as the entries appended before the seal are kept.
	 */
	#storeTitleInPlace(): void {
		if (!this.#persist || !this.#sessionFile) return;
		this.#titleOwedGeneration++;
		// A file with no slot gets the title from a whole rewrite, which `flush()` or `close()` makes: one started
		// here would race the write that took the records in.
		if (!this.#hasTitleSlot) {
			this.#rewriteRequired = true;
			return;
		}
		// A write waits for the claim's check that took the title in, and lands once the check ends: the title goes
		// with it, as with a write whose own recovery took the title in (a whole body's slot, or the store an append
		// starts once it lands), or with `flush()` or `close()` (#waitsForClaimRecheck).
		if (this.#claimRecheckWait) return;
		void this.#storeOwedTitle(false).catch(() => undefined);
	}

	/** Whether a store of the title that stands is owed ({@link #titleOwedGeneration}). */
	#owesTitle(): boolean {
		return this.#titleOwedGeneration > this.#titleStoredGeneration;
	}

	/** Record the owed stores up to `generation` done. */
	#titleStored(generation: number): void {
		if (generation > this.#titleStoredGeneration) this.#titleStoredGeneration = generation;
	}

	/**
	 * Store a title this session owes ({@link #titleOwedGeneration}) before this manager leaves the session for
	 * another, so the next one gets none of it. A store that fails is logged: the title's record is in the journal.
	 */
	async #storeTitleOfSessionLeft(): Promise<void> {
		if (!this.#owesTitle()) return;
		await this.#storeOwedTitle(this.#released).catch((error: unknown) => {
			logger.warn("A title the session owed was unstored when this manager left it", {
				sessionFile: this.#sessionFile,
				error: String(error),
			});
		});
	}

	/** Drop what this manager owes the session it leaves: a store owed there is never the next session's. */
	#settleOwedTitle(): void {
		if (this.#owesTitle()) {
			logger.warn("A title the session owed was dropped when this manager left it", {
				sessionFile: this.#sessionFile,
			});
		}
		this.#titleStoredGeneration = this.#titleOwedGeneration;
	}

	/**
	 * Store the title a rename, a take-in ({@link #storeTitleInPlace}) or a failed delete's held title owes, as it
	 * stands when the store runs, so this manager's stores land in the order it decided the titles and each holds
	 * the newest: in the title slot in place where the file has one, on the disk queue behind the writes in
	 * progress, checked against the journal this manager wrote or took in (its stored size, and the
	 * session its header names), so it writes nothing over a journal another writer changed since or over another
	 * session put at the path; else by a whole rewrite, which gives the file a slot, and whose body, once it lands,
	 * settles the title it holds ({@link #recordPublish}). A pending drop of the file holds it for the file that follows; a batch's or a move's own rewrite
	 * publishes it. No slot gets a title ahead of its record: while an entry is missing from storage, the write that
	 * retries the entries carries the title (`flush()`, `close()`), except a failed delete's held title
	 * (`slotAheadOfRecord`), which goes through the slot at once. The disk task only decides; a whole write it
	 * leads to runs once it settled.
	 *
	 * A refused slot write (the size check included) falls back to a whole rewrite, whose conflict recovery takes
	 * another writer's new records in and decides the title again. `terminal` is the store `close()` makes past a
	 * seal, which takes nothing in: the slot in place, or the body published whole as close's terminal write
	 * publishes it (no slot, an entry missing, a refused slot write); a journal another writer changed since makes
	 * it reject and write nothing, as the title this manager decided may no longer stand.
	 */
	async #storeOwedTitle(terminal: boolean, { slotAheadOfRecord = false } = {}): Promise<void> {
		if (!this.#owesTitle() || !this.#persist || !this.#sessionFile) return;
		const owed = this.#titleOwedGeneration;
		const drop = this.#pendingDropOfSessionFile();
		if (drop) {
			drop.titleHeld = true;
			this.#titleStored(owed);
			return;
		}
		if (this.#atomicEntryBatch || this.#sessionFileRelocating) {
			this.#rewriteRequired = true;
			return;
		}
		if (!this.#hasTitleSlot) {
			if (terminal) {
				await this.#publishBodyForTitle(owed);
				return;
			}
			if (this.#released) return;
			this.#rewriteRequired = true;
			// While an entry is missing from storage a whole rewrite would only fail again: the write that retries it does.
			// A whole take-in's complete read of the journal proves none is missing, though it leaves no append frontier.
			// A whole rewrite gives the file a slot; the body that lands settles the title it holds (#recordPublish).
			if (!this.#hasUnsavedEntries() || this.#takenInSize(this.#sessionFile) !== undefined) {
				await this.#rewriteAtomically();
			}
			return;
		}
		const epoch = this.#diskEpoch;
		let conflict: SessionWriteConflictError | undefined;
		const outcome = await this.#scheduleDiskWork(
			async (): Promise<TitleStoreOutcome> => {
				const sessionFile = this.#sessionFile;
				const generation = this.#titleOwedGeneration;
				if (generation <= this.#titleStoredGeneration || !sessionFile) return "stored";
				const held = this.#pendingDropOfSessionFile();
				if (held) {
					held.titleHeld = true;
					this.#titleStored(generation);
					return "stored";
				}
				const durable = this.#durable;
				const readSize = this.#takenInSize(sessionFile);
				if (!slotAheadOfRecord && readSize === undefined && this.#hasUnsavedEntries()) return "unsaved";
				const expectedSize = durable?.generation === this.#entriesGeneration ? durable.issuedSize : readSize;
				if (expectedSize === undefined) return "refused";
				const update: SessionTitleUpdate = {
					title: this.#sessionName,
					source: this.#titleSource,
					updatedAt: this.#titleUpdatedAt || this.#header.timestamp,
				};
				try {
					// Checked against the journal this manager wrote and took in: its size, and the session its header names.
					await this.#storage.updateSessionTitle(sessionFile, maskTitleUpdate(update, this.storeMask()), {
						expectedSize,
						sessionId: this.#sessionId,
					});
					this.#titleStored(generation);
					return "stored";
				} catch (error) {
					if (!(error instanceof SessionWriteConflictError)) return "refused";
					conflict = error;
					return "conflict";
				}
			},
			terminal ? { ignoreEpoch: true } : { epoch },
		);
		if (outcome === undefined || outcome === "stored") return;
		// An entry missing from storage: the title stays owed, and the flush or close that stores the entries stores it.
		// It asks for no whole rewrite, which would keep a failure latched after the entries are stored.
		if (outcome === "unsaved" && !terminal) return;
		if (terminal) {
			if (outcome === "conflict") {
				throw new Error(
					"The session's title was not stored: another writer changed its journal after this session was sealed.",
					{ cause: conflict },
				);
			}
			await this.#publishBodyForTitle(this.#titleOwedGeneration);
			return;
		}
		if (!this.#released && this.#diskEpoch === epoch) {
			// The rewrite's conflict recovery takes another writer's new records in and decides the title again; the body
			// that lands settles the title it holds (#recordPublish), and a rewrite a seal skipped or the store refused
			// leaves it owed, for the next `flush()` or `close()`.
			this.#rewriteRequired = true;
			await this.#rewriteAtomically();
		}
	}

	/**
	 * The size of `sessionFile` as the last load or whole take-in read it ({@link #loadedEntries}), while that read
	 * still counts every entry this manager holds and the size this manager expects: storage then holds each entry,
	 * whatever append frontier the take-in left. `undefined` otherwise.
	 */
	#takenInSize(sessionFile: string): number | undefined {
		const read = this.#loadedEntries;
		return read?.file === sessionFile &&
			read.generation === this.#entriesGeneration &&
			read.count === this.#entries.length &&
			read.size === this.#expectedDiskSize
			? read.size
			: undefined;
	}

	/**
	 * The store `close()` makes past a seal when the slot cannot take the title (the file has none, an entry is
	 * missing from storage, or the store refused the slot write): publish the body whole, the missing records with
	 * the title, as close's terminal write publishes it, with the store's conflict check and the lease's move off
	 * another holder's file. Rejects when that publish fails, so close reports the title unsaved and the slot keeps
	 * what it held. Entries a release dropped, or a stop under OMP_SESSION_EXCLUSIVE=1, write nothing.
	 */
	async #publishBodyForTitle(owed: number): Promise<void> {
		if (this.#entriesReleased || this.#exclusiveStop) return;
		const sessionFile = this.#sessionFile;
		if (!sessionFile) return;
		const operationError = new Error("A title the session owed was unstored when the session closed.");
		await this.#scheduleDiskWork(
			async () => {
				await this.#publishAuthoritativeBody(sessionFile, operationError);
				this.#titleStored(owed);
			},
			{ ignoreEpoch: true },
		);
	}

	/**
	 * A patch prepared from the old value yields to fields that a foreign patch just set. On a whole read any
	 * prepared patch of a rebuilt target is discarded: it was computed from the target as it stood before that read.
	 * Ordinary pending patches still apply in journal order. An emptied record keeps its branch link.
	 */
	#trimUnwrittenPatches(
		foreign: readonly SessionEntry[],
		pending: readonly SessionEntry[],
		rebuilt?: ReadonlySet<string>,
	): void {
		const applied = new Set<string>();
		for (const record of foreign) {
			if (!isEntryPatchRecord(record) || !isEntryPatchData(record.data)) continue;
			for (const patch of record.data.patches) {
				const target = this.#index.get(patch.entryId);
				if (!target || !entryAcceptsPatch(target, patch)) continue;
				for (const field of patchedFields(patch)) applied.add(`${patch.entryId}\u0000${field}`);
			}
		}
		for (const record of pending) {
			if (!this.#preparedPatchRecords.has(record) || !isEntryPatchRecord(record) || !isEntryPatchData(record.data))
				continue;
			let trimmed = false;
			const patches = record.data.patches.flatMap(patch => {
				if (rebuilt?.has(patch.entryId)) {
					trimmed = true;
					return [];
				}
				const gone = patchedFields(patch).filter(field => applied.has(`${patch.entryId}\u0000${field}`));
				if (gone.length === 0) return [patch];
				trimmed = true;
				const kept = patchWithout(patch, new Set(gone));
				return kept ? [kept] : [];
			});
			if (trimmed) record.data = { patches };
		}
	}

	/**
	 * Set on each entry this manager holds the fields of the journal's own copy of it, which another writer rewrote
	 * in place (an elide pass over a note, a prune folded inline, a note retired into another type under its id):
	 * that copy is the durable one, and this manager's is stale, so a republish or a move would otherwise write the
	 * stale values back. Each entry keeps its object, which the index and the live messages hold, and keeps its place
	 * in the tree (`id`, `parentId`): a writer that re-parented an entry is not followed. A cold entry is made whole
	 * first, as a patch record's target is. Each entry's copy from before the take goes to `before` where a
	 * subscriber of {@link onForeignEntryPatches} needs one ({@link #rememberForeignPatchTargets}). Returns the ids
	 * of the reconciled entries, including a revocation that kept the manager's value.
	 */
	#takeRewrittenEntries(
		edited: readonly SessionEntry[] | undefined,
		targets: EntryPatchTargets,
		before: Map<string, ForeignPatchedEntryBefore>,
	): Set<string> {
		const ids = new Set<string>();
		let copies = 0;
		for (const stored of edited ?? []) {
			// Register the value overwritten here until the current journal holds the result.
			const target = targets.get(stored.id) ?? this.#index.get(stored.id);
			if (!target) continue;
			this.#rememberForeignPatchTargets([stored.id], targets, before);
			const prior = this.#forkValue(target, null);
			ids.add(stored.id);
			if (jsonDeepEquals(prior, stored)) continue;
			this.#registerLocalChange(target.id, prior);
			this.#narrowMergedRecords(target.id);
			if (stored.type === "compaction") {
				reconcileCompactionDerivedFields(
					stored,
					prior.type === "compaction" ? prior : undefined,
					data => this.resolveFrameData(data),
					() => this.#projectEntries(this.#index.pathTo(stored.id, false)),
				);
			}
			takeStoredEntryFields(target, stored);
			this.#storedLines.delete(stored.id);
			this.#lineMaskEpochs.delete(target);
			this.#untrustedEntries.add(target);
			copies++;
		}
		if (copies > 0) {
			logger.warn("Took in the session journal's own copy of entries another writer rewrote", {
				sessionFile: this.#sessionFile,
				entries: copies,
			});
		}
		return ids;
	}

	#narrowMergedRecords(id: string): void {
		for (const record of this.#entries) {
			if (isEntryPatchRecord(record) && isEntryPatchData(record.data)) {
				if (!record.data.patches.some(patch => patch.entryId === id)) continue;
				record.data = {
					patches: record.data.patches.flatMap(patch => {
						if (patch.entryId !== id) return [patch];
						const kept = patchWithout(patch, new Set(patchedFields(patch)));
						return kept ? [kept] : [];
					}),
				};
			} else if (
				record.type === "custom" &&
				record.customType === TOOL_RESULT_PRUNE_CUSTOM_TYPE &&
				isToolResultPruneData(record.data)
			) {
				if (record.data.results.some(result => result.entryId === id))
					record.data = { results: record.data.results.filter(result => result.entryId !== id) };
			} else if (
				record.type === "custom" &&
				record.customType === FORK_CONFLICT_RESOLVED_CUSTOM_TYPE &&
				isForkConflictResolvedData(record.data) &&
				record.data.entryId === id &&
				record.data.fields
			) {
				const { fields: _fields, ...decision } = record.data;
				record.data = decision;
			}
		}
	}

	#registerLocalChange(id: string, before: SessionEntry): void {
		this.#localEntryChanges.set(id, {
			seq: ++this.#localChangeSeq,
			before: this.#localEntryChanges.get(id)?.before ?? before,
		});
	}

	/** Take what each of `entries` holds now as its base ({@link #entryBases}); a cold entry keeps none. */
	#rebase(entries: Iterable<SessionEntry | undefined>): void {
		for (const entry of entries) {
			if (!entry) continue;
			const digest = isColdEntry(entry) ? undefined : entryContentDigest(entry);
			if (digest === undefined) this.#entryBases.delete(entry);
			else this.#entryBases.set(entry, digest);
		}
	}

	/**
	 * The {@link entryContentDigest} of `entry` when it holds a direct in-place edit: a whole entry that changed since
	 * its base with no registration ({@link updateEntryBody} and {@link patchEntries} register theirs, in this manager
	 * or in one that shares the entry: {@link registeredEntryContent}). Undefined otherwise, and for an entry with no
	 * base.
	 */
	#directEdit(entry: SessionEntry): bigint | undefined {
		if (isColdEntry(entry) || this.#localEntryChanges.has(entry.id) || this.#pendingInlineEdits.has(entry)) return;
		const base = this.#entryBases.get(entry);
		if (base === undefined) return;
		const digest = entryContentDigest(entry);
		return digest === base || digest === registeredEntryContent.get(entry) ? undefined : digest;
	}

	/**
	 * Report the direct edit `local` of entry `id`, which gave way to another writer's change of the entry: to each
	 * {@link rewriteEntries} in flight, which rejects with it, or else to the persistence error observers.
	 */
	#refuseDirectEdit(id: string, local: SessionEntry): void {
		logger.warn("Kept another writer's change of a session entry this session edited in place", {
			sessionFile: this.#sessionFile,
			entryId: id,
		});
		if (this.#editConflictSinks.size > 0) {
			for (const sink of this.#editConflictSinks) sink.set(id, local);
			return;
		}
		this.#notifyPersistenceErrorObservers(new SessionEntryEditConflictError(new Map([[id, local]])));
	}

	#acceptLocalPatches(records: readonly LocalPatchChanges[]): void {
		for (const { record, patches, revisions } of records) {
			this.#localPatchOrigins.delete(record);
			const advanced = new Map<string, SessionEntry>();
			for (const patch of patches) {
				const current = this.#localEntryChanges.get(patch.entryId);
				const revision = revisions.get(patch.entryId);
				if (!current || revision === undefined || current.seq < revision) continue;
				const before = advanced.get(patch.entryId) ?? structuredCloneDeep(current.before);
				if (!entryAcceptsPatch(before, patch)) continue;
				setStoredPatchedFields(before, patch);
				advanced.set(patch.entryId, before);
			}
			for (const [id, before] of advanced) {
				const current = this.#localEntryChanges.get(id)!;
				const target = this.#index.get(id);
				if (
					current.seq === revisions.get(id) &&
					target &&
					jsonDeepEquals(before, this.#forkValue(target, this.storeMask()))
				) {
					this.#localEntryChanges.delete(id);
					this.#rebase([target]);
				} else {
					this.#localEntryChanges.set(id, { seq: current.seq, before });
				}
			}
		}
	}

	/**
	 * Read the older entries when an adopted foreign patch named a target before the cut. This applies the patch
	 * and removes the history fence. No read is needed after switching to a different journal.
	 */
	loadHistoryForForeignPatch(): Promise<void> | undefined {
		const history = this.#history;
		if (!history?.foreignPatchBeforeCut) return undefined;
		return this.loadHistory().catch((cause: unknown) => {
			throw new SessionForeignPatchHistoryUnreadError(history.file, cause);
		});
	}

	/**
	 * Report a failed prefix read to {@link takeInForeignWrites} without recording a disk write failure.
	 */
	async #readHistoryForForeignPatch(): Promise<{ error: unknown } | undefined> {
		const load = this.loadHistoryForForeignPatch();
		if (!load) return undefined;
		try {
			await load;
		} catch (error) {
			return { error };
		}
		return undefined;
	}

	/** The shared records to rebuild, selected before the kept entries change the order or apply their patches. */
	#foreignRewriteTargets(
		whole: WholeJournalRead,
		kept: readonly SessionEntry[],
		keptIds: ReadonlySet<string>,
	): { affected: Set<string>; stored: Map<string, SessionEntry>; fileRecords: CustomEntry[] } {
		const stored = new Map(whole.records.map(record => [record.id, record]));
		const fileRecords = whole.records.filter(isPatchOrPruneRecord);
		const named = new Map<string, number>();
		for (const record of [...this.#entries, ...kept]) {
			if (!isPatchOrPruneRecord(record)) continue;
			for (const id of new Set(patchedEntryIds(record))) named.set(id, (named.get(id) ?? 0) + 1);
		}
		const heldOrder = this.#entries.filter(entry => isPatchOrPruneRecord(entry) && stored.has(entry.id));
		const fileOrder = fileRecords.filter(record => !keptIds.has(record.id));
		const reordered =
			heldOrder.length !== fileOrder.length || heldOrder.some((record, at) => record.id !== fileOrder[at]!.id);
		const affected = new Set(whole.changed);
		for (const record of whole.removed) for (const target of patchedEntryIds(record)) affected.add(target);
		for (const id of whole.changed) {
			const held = this.#index.get(id);
			if (held) for (const target of patchedEntryIds(held)) affected.add(target);
		}
		for (const record of fileRecords) {
			if (reordered || whole.changed.has(record.id)) {
				for (const id of patchedEntryIds(record)) affected.add(id);
			} else if (keptIds.has(record.id)) {
				for (const id of patchedEntryIds(record)) if ((named.get(id) ?? 0) > 1) affected.add(id);
			}
		}
		for (const id of affected) {
			if (keptIds.has(id) || !stored.has(id) || !this.#index.has(id)) affected.delete(id);
		}
		return { affected, stored, fileRecords };
	}

	/**
	 * Rebuild a shared entry from its stored line. As on a load, every prune applies before every patch, in journal
	 * order followed by pending records. Keep its message object and its parent in the held graph. A resume record
	 * folded from an older value drops when the affected entry lies before its cut.
	 */
	#rebuildForeignRewrites(
		whole: WholeJournalRead,
		{
			affected,
			stored,
			fileRecords,
		}: {
			affected: ReadonlySet<string>;
			stored: ReadonlyMap<string, SessionEntry>;
			fileRecords: readonly CustomEntry[];
		},
		before: Map<string, ForeignPatchedEntryBefore>,
		priorCompactions: ReadonlyMap<string, CompactionEntry>,
	): { ids: Set<string>; droppedResume: boolean } {
		const removed = new Set(whole.removed.map(record => record.id));
		const pending = this.#entries.filter(entry => !stored.has(entry.id) && !removed.has(entry.id));
		this.#trimUnwrittenPatches([], pending, affected);
		const fresh = new Map<string, SessionEntry>();
		const migration = new SessionEntryMigration(whole.header, false);
		migration.migrate(whole.header);
		for (const id of affected) {
			const record = stored.get(id)!;
			migration.migrate(record);
			if (record.type === "message" && record.message.role === "assistant") normalizeAssistantUsage(record.message);
			fresh.set(id, record);
		}
		if (fresh.size === 0) return { ids: new Set(), droppedResume: false };
		// A load's passes over the stored lines: every prune, then every patch, in file order and then this manager's
		// records the file lacks, each narrowed to the entries taken in again.
		const passRecords = recordsNamingOnly([...fileRecords, ...pending.filter(isPatchOrPruneRecord)], id =>
			fresh.has(id),
		).filter(isPatchOrPruneRecord);
		const targets: EntryPatchTargets = { get: id => fresh.get(id) };
		applySessionRecords(passRecords, targets);
		for (const record of fresh.values()) SessionManager.#sanitizeLoadedEntry(record);
		const warm: SessionEntry[] = [];
		this.#rememberForeignPatchTargets(fresh.keys(), wholeTargetsOf(this.#index, warm), before);
		const hydrated = new Set(warm);
		for (const [id, record] of fresh) {
			const held = this.#index.get(id)!;
			// An in-place edit may change the body. Keep the parent this manager already followed.
			record.parentId = held.parentId;
			if (hydrateColdEntry(held, { resolveBlobs: false })) hydrated.add(held);
			if (record.type === "compaction") {
				const previous =
					priorCompactions.get(id) ?? (held.type === "compaction" ? this.#forkValue(held, null) : undefined);
				reconcileCompactionDerivedFields(
					record,
					previous?.type === "compaction" ? previous : undefined,
					data => this.resolveFrameData(data),
					() => this.#projectEntries(this.#index.pathTo(held.id, false)),
				);
			}
			takeOwnFields(held, record);
			if (held.type === "message") invalidateMessageCache(held.message);
			this.#lineMaskEpochs.delete(held);
			this.#recordedHere.delete(held);
			this.#acceptedEntryPatchRevisions.delete(held);
			this.#patchMasks.delete(held);
			this.#recordMaskEpochs.delete(held);
			const line = storedSessionLine(record);
			if (line && line.bytes > TRANSCRIPT_READ_CAP) this.#oversizedLines.add(id);
			else this.#oversizedLines.delete(id);
			if (!hydrated.has(held)) resolveBlobRefsInEntriesSync([held], this.#blobs);
		}
		for (const held of hydrated) {
			if (!convertToColdEntry(held, () => this.#openColdStore())) resolveBlobRefsInEntriesSync([held], this.#blobs);
		}
		const placed = new Map(this.#entries.map((entry, at) => [entry.id, at]));
		let first = Number.POSITIVE_INFINITY;
		for (const id of fresh.keys()) first = Math.min(first, placed.get(id) ?? Number.POSITIVE_INFINITY);
		const droppedResume = this.#dropResumeRecords(compaction => {
			const cut = compaction.resume ? placed.get(compaction.resume.cutEntryId) : undefined;
			return cut === undefined || first < cut;
		});
		return { ids: new Set(fresh.keys()), droppedResume };
	}

	/** Drop the resume record of each compaction `stale` accepts; whether one was dropped. */
	#dropResumeRecords(stale: (compaction: CompactionEntry) => boolean): boolean {
		let dropped = false;
		for (const entry of this.#entries) {
			if (entry.type !== "compaction" || !entry.resume || !stale(entry)) continue;
			delete entry.resume;
			this.#recordMaskEpochs.delete(entry);
			dropped = true;
		}
		return dropped;
	}

	/**
	 * Whether a patch or prune record among `appended` (another writer's) names an entry this manager holds that
	 * another record, held or appended, names too: applied over the entry as it stands, it would not give what a
	 * load gives, which applies every prune and then every patch in file order.
	 */
	#appendedRecordsNeedLoadOrder(appended: readonly SessionEntry[], shared: number): boolean {
		const records = appended.filter(isPatchOrPruneRecord);
		if (records.length === 0) return false;
		const appendedPrunes = records.some(record => record.customType === TOOL_RESULT_PRUNE_CUSTOM_TYPE);
		const named = new Map<string, number>();
		for (const [index, record] of [...this.#entries, ...records].entries()) {
			if (!isPatchOrPruneRecord(record)) continue;
			// An unwritten prepared patch yields conflicting fields. Prunes still need the load's passes.
			if (index >= shared && !appendedPrunes && this.#preparedPatchRecords.has(record)) continue;
			for (const id of new Set(patchedEntryIds(record))) named.set(id, (named.get(id) ?? 0) + 1);
		}
		return records.some(record =>
			patchedEntryIds(record).some(id => this.#index.has(id) && (named.get(id) ?? 0) > 1),
		);
	}

	/**
	 * Whether the last line of the entries `durable` covers still ends at its issued size and holds the bytes this
	 * manager knows it by ({@link storedLineDigest}): another writer's rewrite that changed a length before it moved
	 * it. With no entry yet, the header read proves the file. A line whose digest this manager does not know cannot be
	 * proven: the caller reads the journal whole. Length changes that cancel before the line leave it in place; the
	 * next whole read takes them in.
	 */
	#frontierLineIntact(sessionFile: string, durable: DurableFrontier): boolean {
		const last = durable.confirmed > 0 ? this.#entries[durable.confirmed - 1] : undefined;
		if (!last) return true;
		const line = this.#storedLines.get(last.id) ?? storedSessionLine(last);
		const digest = line ? storedLineDigest(line) : undefined;
		if (!line || digest === undefined || line.start + line.bytes !== durable.issuedSize) return false;
		let text: string;
		try {
			text = this.#storage.readTextRangeSync!(sessionFile, line.start, durable.issuedSize);
		} catch {
			return false;
		}
		return lineBytesDigest(text) === digest;
	}

	/**
	 * Another writer appended to the session file past `durable`, the file now
	 * measuring `storedSize`: a session's previous process does with its exit
	 * marker after this one resumed it, and a clone's original does when it
	 * heals an entry both hold. A bounded header read first proves the file
	 * still names this session, and a read of the frontier's last line that it
	 * still sits where this manager knows it, with the bytes it knows
	 * ({@link #frontierLineIntact}): a rewrite that changed a length before it
	 * moved it, and is read whole instead. It then reads only the bytes past
	 * the frontier. When they are whole records, this manager's next entries
	 * in order followed only by entries that parent into known ones or are
	 * roots (`parentId: null`, as after {@link resetLeaf}), keep those and
	 * extend the frontier over all of them. Otherwise the caller republishes,
	 * and its conflict recovery keeps them or moves the session off a file that
	 * holds another one.
	 */
	#adoptEntriesAppendedPastFrontier(sessionFile: string, durable: DurableFrontier, storedSize: number): boolean {
		if (this.#storage.defersSyncPublish || !this.#storage.readTextRangeSync || durable.issued !== durable.confirmed)
			return false;
		let headerId: string | undefined;
		try {
			headerId = sessionHeaderIdInPrefix(
				this.#storage.readTextRangeSync(sessionFile, 0, Math.min(SESSION_HEADER_PREFIX_BYTES, durable.issuedSize)),
			);
		} catch {
			return false;
		}
		if (headerId !== this.#sessionId) return false;
		if (!this.#frontierLineIntact(sessionFile, durable)) return false;

		const foreign: SessionEntry[] = [];
		const foreignIds = new Set<string>();
		let shared = durable.confirmed;
		let position = durable.issuedSize;
		let lineStart = position;
		let partial = "";
		while (position < storedSize) {
			let end = Math.min(position + SESSION_TAIL_APPEND_CHUNK_BYTES, storedSize);
			let chunk: string | undefined;
			while (end > position) {
				try {
					chunk = this.#storage.readTextRangeSync(sessionFile, position, end);
				} catch {
					return false;
				}
				if (Buffer.byteLength(chunk, "utf8") === end - position) break;
				end--;
			}
			if (chunk === undefined || Buffer.byteLength(chunk, "utf8") !== end - position) return false;

			const records = partial + chunk;
			let start = 0;
			for (;;) {
				const newline = records.indexOf("\n", start);
				if (newline === -1) break;
				const line = records.slice(start, newline + 1);
				const bytes = Buffer.byteLength(line, "utf8");
				const offset = lineStart;
				lineStart += bytes;
				start = newline + 1;
				if (line.trim().length === 0) continue;
				let record: unknown;
				try {
					record = JSON.parse(line);
				} catch {
					return false;
				}
				if (!isAppendedEntry(record)) return false;
				if (this.#index.has(record.id)) {
					if (foreign.length > 0 || this.#entries[shared]?.id !== record.id) return false;
					shared++;
					continue;
				}
				const parentId: unknown = record.parentId;
				const parentKnown =
					parentId === null ||
					(typeof parentId === "string" && (this.#index.has(parentId) || foreignIds.has(parentId)));
				if (!parentKnown || foreignIds.has(record.id)) return false;
				foreign.push(record);
				foreignIds.add(record.id);
				rememberStoredSessionLine(record, withLineDigest({ start: offset, bytes }, line));
			}
			partial = records.slice(start);
			position = end;
		}
		// A record the other writer has not finished would otherwise join the next append's first line.
		if (partial.length > 0) return false;
		// A record of the other writer's naming an entry another record names too takes a load's order (every prune,
		// then every patch, in file order): the caller republishes, and the conflict recovery reads the journal whole.
		if (this.#appendedRecordsNeedLoadOrder(foreign, shared)) return false;
		// A record of the other writer's naming an entry this session edited in place: the whole read decides between
		// them (see #adoptForeignEntries).
		for (const record of foreign) {
			for (const id of namedEntryIds(record)) {
				const entry = this.#index.get(id);
				if (entry && this.#directEdit(entry) !== undefined) return false;
			}
		}
		resolveBlobRefsInEntriesSync(foreign, this.#blobs);
		this.#adoptForeignEntries({ kind: "appended", foreign, at: shared, shared, extendsFrontier: true }, storedSize);
		return this.#durable !== undefined;
	}

	/**
	 * The sibling this session goes on in when the first write of a path it started fresh at
	 * ({@link #unpublishedFreshPath}) is refused because a transcript is there: another session's, since this one
	 * has published nothing. Its entries are kept and published whole in the sibling, beside the path it was given,
	 * under the same parent session; the path it was given is not read and not written. `undefined` for every other
	 * error, and once {@link MAX_WRITE_CONFLICT_RECOVERIES} moves did not hold, when the conflict is reported as any
	 * other is.
	 *
	 * The move names its destination, so it is a fork of this session's own journal rather than a session another
	 * process owns: under `OMP_SESSION_EXCLUSIVE=1` it moves as everywhere else instead of stopping the process
	 * (see {@link #leaveJournal}). The sibling has published nothing either, so the mark follows it.
	 */
	#moveOffUnpublishedFresh(error: unknown): string | undefined {
		const file = this.#unpublishedFreshPath;
		if (
			file === undefined ||
			file !== this.#sessionFile ||
			!(error instanceof SessionWriteConflictError) ||
			error.expectedSize !== null ||
			path.resolve(error.path) !== path.resolve(file) ||
			// A sealed manager still moves: nothing of this session is at the path it was given, and its close
			// publishes the transcript in the sibling (see #closeLocked's terminal publish).
			!!this.#sessionFileRelocating ||
			this.#freshCollisions >= MAX_WRITE_CONFLICT_RECOVERIES
		) {
			return undefined;
		}
		this.#freshCollisions++;
		this.#takenOverConflicts.add(error);
		// Nothing of this session was ever stored at that path, so it is not a session this manager left
		// (`recordLeft`). The move is still recorded in `sessionMoveOffs` under that path: this session's own
		// children name it as their parent, and that record is how they follow their parent to the sibling.
		const sibling = this.#leaveJournal(
			"replaced",
			{ why: "another session's transcript is at the path this session was given" },
			{ dir: path.dirname(file), parentSession: this.#header.parentSession ?? this.#sessionId },
			{ recordLeft: false, nothingToOwe: "unpublished-fresh" },
		);
		this.#unpublishedFreshPath = sibling;
		return sibling;
	}

	/**
	 * A synchronous full rewrite of `#sessionFile` met bytes this manager did
	 * not write: usually a writer without the ownership lease (an older omp,
	 * an external tool) appending to the file this process owns. Overwriting
	 * would erase those entries and retrying blindly can never succeed, so read
	 * the file back, keep its new entries, and retry against the size just read.
	 * File storage, and a storage with `readTextRangeSync`, read the file in
	 * bounded windows parsed as they arrive, so the transcript is not held
	 * whole; a storage with only `readTextSync` gives its whole text at once
	 * (see `transcriptByteChunksSync`). A deleted file is recreated; a file that
	 * no longer reads as this session is left untouched and the session moves
	 * to a sibling.
	 *
	 * A read that fails says nothing about whose journal the file is: one that
	 * another writer's full write changed between two windows
	 * (`SessionReadConflictError`, see {@link checkedTextRangeWindows}) or one
	 * that fails with any other error (an I/O error, a dropped store
	 * connection) is read again from the start, at most
	 * {@link MAX_WRITE_CONFLICT_RECOVERIES} reads in all as
	 * {@link #recoverFromWriteConflict} does. When they all fail the session
	 * stays on its journal: nothing is published or moved, the conflict is
	 * reported (`undefined`), the entries stay in memory, and the journal is
	 * marked unread ({@link #unreadJournal}), so the next write reads it
	 * before it states a size again. The rewrite is never retried without a
	 * whole read of one body, since its size check could pass against the
	 * other writer's body and overwrite it; and a sibling built from this
	 * session's entries without that read would lack the other writer's
	 * records, so a tool result it pruned or a field it patched would come back.
	 *
	 * After {@link MAX_WRITE_CONFLICT_RECOVERIES} passes (`recoveries`) the
	 * other writer is still racing every read-to-publish window: the file is
	 * read whole once more, its new records are taken in, and the session
	 * leaves the file to the other writer as `contested`, in a sibling that
	 * keeps every record the file held, rather than re-serializing on every
	 * write.
	 *
	 * Returns the path to retry, or `undefined` to report the conflict as before.
	 */
	#recoverFromWriteConflictSync(error: unknown, recoveries: number): string | undefined {
		const sibling = this.#moveOffUnpublishedFresh(error);
		if (sibling) return sibling;
		const contested = this.#conflictedSessionFile(error);
		// The file's entries before the newest compaction's cut are not loaded, so all of them would read as another
		// writer's: the conflict is reported, and an asynchronous recovery reads them first.
		if (!contested || this.#history) return undefined;
		// Past the bound the session moves off, after it reads the file and takes in what it holds.
		const racing = recoveries >= MAX_WRITE_CONFLICT_RECOVERIES;
		return this.#takeInJournalSync(contested, racing);
	}

	/**
	 * Read `sessionFile` back and take in what it holds: the entries another writer added, and its own copies of
	 * entries both hold that another writer rewrote. `moveOff` leaves the journal for a sibling (`contested`: see
	 * {@link #recoverFromWriteConflictSync}) on the first completed read, and the session then owes that journal
	 * one reconcile read once the sibling's first body has landed ({@link #leaveJournal}), which takes in what the
	 * other writer committed between this read and the fork. Reads are bounded as the recoveries are. Returns the
	 * path to write, or `undefined` when the journal could not be read whole (it is then marked unread) or the
	 * session stopped instead of moving. A journal that is gone is left marked: the publish that recreates it states
	 * that it expects no file, which the store checks, and the publish clears the mark once its bytes land.
	 */
	#takeInJournalSync(sessionFile: string, moveOff: boolean): string | undefined {
		for (let reads = 1; ; reads++) {
			const chunks = transcriptByteChunksSync(sessionFile, this.#storage);
			if (!chunks) return undefined;
			const scan = this.#foreignEntryScan();
			try {
				visitEntriesFromChunksSync(chunks, scan.visit, scan.options);
			} catch (readError) {
				this.#unreadJournal = this.#journalKey(sessionFile);
				if (isEnoent(readError)) {
					this.#expectedDiskSize = null;
					this.#oversizedLines = new Set();
					this.#durable = undefined;
					return sessionFile;
				}
				if (reads < MAX_WRITE_CONFLICT_RECOVERIES) continue;
				return undefined;
			}
			const found = scan.found();
			this.#unreadJournal = undefined;
			// A read that completed and holds no record of this session, its header included: another session's
			// journal. A journal read as no record at all (an empty or truncated file) reads the same way, as before.
			if (!found) return this.#leaveJournal("replaced", {}, undefined, { nothingToOwe: "replaced" });
			resolveBlobRefsInEntriesSync(found.foreign, this.#blobs);
			const blocked = this.#adoptForeignEntries(found, scan.bytes());
			// An entry with an unsaved in-place edit keeps the other writer's version out: the journal stays the other
			// writer's, and the edit goes on in a sibling (see #adoptForeignEntries).
			if (blocked)
				return this.#leaveJournal("contested", { why: blocked.message }, undefined, { mechanism: "blocked-read" });
			if (!moveOff) return sessionFile;
			return this.#leaveJournal("contested");
		}
	}

	/**
	 * Asynchronous {@link #recoverFromWriteConflictSync}, reading the storage's
	 * chunk stream. For a write this manager queued (`queued`, see
	 * {@link #recoverQueuedConflict}) on a backend that defers publishes it
	 * first lets this manager's own queued writes to the file settle and
	 * reloads the store's index, so the content it reads back, and the size
	 * the retry is checked against, are the store's, never a write of this
	 * manager still in flight; a conflict on a file this manager already moved
	 * off retries at the sibling it went on in. A switch waits for a recovery
	 * the drain started before it reads the session it leaves
	 * ({@link #setSessionFile}), and records a move off one makes while it
	 * loads ({@link #activeSwitch}).
	 *
	 * A read that another writer's full write or delete cut off
	 * (`SessionReadConflictError`: SQL storage's chunked read), or that fails
	 * with any other error, is read again from the start, at most
	 * {@link MAX_WRITE_CONFLICT_RECOVERIES} reads in all; when they all fail
	 * the session stays on its journal with the conflict reported and the
	 * journal marked unread, as {@link #recoverFromWriteConflictSync} says. A
	 * cut-off read still holds
	 * this session, so it is never taken for a `replaced` one, and the publish
	 * is never retried without a whole read: its size check could pass against
	 * the other writer's body of the same size and overwrite it. Past
	 * {@link MAX_WRITE_CONFLICT_RECOVERIES} recoveries the file is read, and
	 * read again while it grows, before the session moves off as `contested`,
	 * so the sibling holds every record the file held. Every move off
	 * here comes after the entries before the newest compaction's cut of a
	 * session read from it on are read: the sibling is published whole.
	 */
	async #recoverFromWriteConflict(error: unknown, recoveries: number, queued = false): Promise<string | undefined> {
		const fresh = this.#moveOffUnpublishedFresh(error);
		if (fresh) return fresh;
		if (
			queued &&
			error instanceof SessionWriteConflictError &&
			this.#sessionFile &&
			this.#movedOffFrom.has(path.resolve(error.path))
		) {
			return this.#sessionFile;
		}
		const contested = this.#conflictedSessionFile(error, queued);
		if (!contested) return undefined;
		// Every path from here retries, moves off, or keeps the session on a journal it could not read (which gives the
		// conflict back to the caller to report): until then the conflict is this recovery's, not a failure.
		if (error instanceof Error) this.#takenOverConflicts.add(error);
		// Past the bound the session moves off, after it reads the file and takes in what it holds.
		const racing = recoveries >= MAX_WRITE_CONFLICT_RECOVERIES;
		if (this.#storage.defersSyncPublish) {
			await this.#storage.confirmWrites?.(contested).catch(() => undefined);
			try {
				await this.#storage.refresh?.({ paths: [contested] });
			} catch (refreshError) {
				// The store could not say what it holds, so this recovery reads nothing: the journal stays unread,
				// and the next write of it reads before it states a size.
				this.#unreadJournal = this.#journalKey(contested);
				throw refreshError;
			}
			if (this.#sessionFile !== contested) return this.#sessionFile;
		}
		// The scan tells this manager's entries from another writer's: the ones before the newest compaction's cut
		// are read first, or all of them would read as the other writer's.
		const historyLoaded = this.#history !== undefined;
		if (this.#history) await this.loadHistory();
		const epoch = this.#diskEpoch;
		return this.#takeInJournal(contested, racing, epoch, error, historyLoaded);
	}

	/**
	 * Asynchronous {@link #takeInJournalSync}: read `sessionFile` back, take in the entries another writer added and
	 * its copies of entries both hold that another writer rewrote, and with `moveOff` leave the journal for a
	 * sibling once a read holds the whole of it. A rewrite or a switch that overtook this read (`epoch`) gives the
	 * file this manager writes now. `conflict`, the refused write this read serves, is given back as the caller's
	 * failure when the journal cannot be read.
	 */
	async #takeInJournal(
		sessionFile: string,
		moveOff: boolean,
		epoch: number,
		conflict?: unknown,
		historyLoaded = false,
	): Promise<string | undefined> {
		let scan = this.#foreignEntryScan();
		for (let reads = 1; ; reads++) {
			try {
				await visitEntriesFromFileStream(sessionFile, scan.visit, {
					...scan.options,
					storage: this.#storage,
					throwIfMissing: true,
				});
			} catch (readError) {
				// A synchronous rewrite during the read already recovered; retry against its result.
				if (this.#diskEpoch !== epoch || this.#sessionFile !== sessionFile) return this.#sessionFile;
				this.#unreadJournal = this.#journalKey(sessionFile);
				if (isEnoent(readError)) {
					this.#expectedDiskSize = null;
					this.#oversizedLines = new Set();
					this.#durable = undefined;
					return sessionFile;
				}
				if (reads >= MAX_WRITE_CONFLICT_RECOVERIES) {
					if (conflict instanceof Error) this.#takenOverConflicts.delete(conflict);
					return undefined;
				}
				// One scan serves one read: what the failed read found says nothing about the next.
				scan = this.#foreignEntryScan();
				continue;
			}
			if (this.#diskEpoch !== epoch || this.#sessionFile !== sessionFile) return this.#sessionFile;
			const found = scan.found();
			this.#unreadJournal = undefined;
			if (!found) return this.#leaveJournal("replaced", {}, undefined, { nothingToOwe: "replaced" });
			// The images it writes back land in the turn of this session, whose next write names them.
			await resolveBlobRefsInEntries(found.foreign, this.#blobs, undefined, { writeBackPath: sessionFile });
			if (this.#diskEpoch !== epoch || this.#sessionFile !== sessionFile) return this.#sessionFile;
			// An append during the await may have moved the frontier past what was read; the retry republishes.
			const blocked = this.#adoptForeignEntries({ ...found, extendsFrontier: false }, scan.bytes(), historyLoaded);
			// As the synchronous recovery: an unsaved in-place edit goes on in a sibling (see #adoptForeignEntries).
			if (blocked)
				return this.#leaveJournal("contested", { why: blocked.message }, undefined, { mechanism: "blocked-read" });
			if (!moveOff) return sessionFile;
			return this.#leaveJournal("contested");
		}
	}

	/**
	 * Take in what another writer committed to this session's journal since this manager last read or wrote it,
	 * writing nothing. The stored size is read behind this manager's own queued writes: on file storage always (a
	 * stat); on a store whose size read is a statement (SQL, Redis) while this manager holds a writer claim on the
	 * session, since a writer that takes none (an older omp, an external tool) can still write it. A store built
	 * without claims (the SQL storage's SDK default, which keeps a store as it was before claims) is outside this
	 * detection: it is not read before a request, and its appends do not check the stored size either, so another
	 * writer's write there is not taken in. A size that cannot be read is no change known: nothing is taken in, and
	 * the request goes ahead. Only when the size is not the one this manager expects is the journal read: the bytes
	 * past the durable frontier alone when they are plain appends ({@link #adoptEntriesAppendedPastFrontier}),
	 * else the whole journal, the entries before the newest compaction's cut first, and the other writer's entries
	 * adopted as a recovery of a refused write does ({@link #adoptForeignEntries}, with its `entry_patch` and
	 * `tool_result_prune` records applied and {@link onForeignEntryPatches} told). This holds while a rewrite is
	 * required (a resume that tolerated a malformed record) and before the file is proven current: the scan finds the
	 * other writer's entries by id. After a whole read the next write republishes against the size just read. A
	 * journal that no longer holds this session, or that is gone, is left to that next write, which recovers or moves
	 * off as it does now. A journal whose size changed and that cannot be read rejects
	 * ({@link SessionForeignWritesUnreadError}): its caller cannot tell what the other writer changed. An adopted
	 * patch that needs an unreadable prefix reports that failure instead. Whether anything was taken in.
	 */
	async takeInForeignWrites(): Promise<boolean> {
		// A detached or stopped manager does not read its old journal. A live manager can still owe a prefix read
		// when the current stored size is unknown, because adoption happens before that read.
		if (!this.#persist || this.#released || this.#exclusiveStop) return false;
		const outcome = await this.#scheduleDiskWork(async (): Promise<boolean | { error: unknown }> => {
			const sessionFile = this.#sessionFile;
			// A record adopted by its bytes since (an append's recovery adopts so too) may name an entry before the cut.
			const missedOlder = await this.#readHistoryForForeignPatch();
			if (missedOlder) return missedOlder;
			if (!sessionFile || this.#sessionFile !== sessionFile || this.#expectedDiskSize === null) return false;
			if (this.#storage.defersSyncPublish) {
				await this.#storage.confirmWrites?.(sessionFile).catch(() => undefined);
			}
			if (this.#storage.readStoredSize && !this.#heldClaim()) return false;
			let storedSize: number;
			try {
				storedSize = this.#storage.readStoredSize
					? await this.#storage.readStoredSize(sessionFile)
					: this.#storage.statSync(sessionFile).size;
			} catch {
				return false;
			}
			if (this.#sessionFile !== sessionFile) return false;
			if (storedSize === this.#expectedDiskSize) return false;
			const durable = this.#durable;
			if (
				durable?.generation === this.#entriesGeneration &&
				durable.issuedSize === this.#expectedDiskSize &&
				storedSize > durable.issuedSize &&
				this.#adoptEntriesAppendedPastFrontier(sessionFile, durable, storedSize)
			) {
				return (await this.#readHistoryForForeignPatch()) ?? true;
			}
			const historyLoaded = this.#history !== undefined;
			try {
				if (this.#storage.defersSyncPublish) await this.#storage.refresh?.({ paths: [sessionFile] });
				if (this.#history) await this.loadHistory();
			} catch (error) {
				return { error: new SessionForeignWritesUnreadError(sessionFile, error) };
			}
			const epoch = this.#diskEpoch;
			const scan = this.#foreignEntryScan();
			try {
				await visitEntriesFromFileStream(sessionFile, scan.visit, {
					...scan.options,
					storage: this.#storage,
					throwIfMissing: true,
				});
			} catch (error) {
				return isEnoent(error) || isEnotdir(error)
					? false
					: { error: new SessionForeignWritesUnreadError(sessionFile, error) };
			}
			if (this.#diskEpoch !== epoch || this.#sessionFile !== sessionFile) return false;
			const found = scan.found();
			// Nothing to take in: no new entry, no line another writer rewrote or moved, no prefix read for it.
			const rewritten =
				found?.whole && (found.whole.changed.size > 0 || found.whole.removed.length > 0 || found.whole.moved);
			if (!found || (found.foreign.length === 0 && !rewritten && !historyLoaded)) return false;
			// The images it writes back land in the turn of this session, whose next write names them.
			await resolveBlobRefsInEntries(found.foreign, this.#blobs, undefined, { writeBackPath: sessionFile });
			if (this.#diskEpoch !== epoch || this.#sessionFile !== sessionFile) return false;
			const diskSize = scan.bytes();
			const blocked = this.#adoptForeignEntries({ ...found, extendsFrontier: false }, diskSize, historyLoaded);
			if (blocked) return { error: blocked };
			if (found.order?.length === this.#entries.length) {
				// Here no recovery rewrite will carry the title. Allow its checked slot write without an append frontier.
				this.#loadedEntries = {
					file: sessionFile,
					generation: this.#entriesGeneration,
					count: this.#entries.length,
					// Taken in from the stored lines as they read: each line reads as the entry built from it.
					migrated: false,
					size: diskSize,
				};
			}
			return true;
		});
		if (typeof outcome === "object" && outcome !== null) {
			throw outcome.error;
		}
		return outcome === true;
	}

	/**
	 * A write a deferred-publish store (SQL storage) queued for `sessionFile`
	 * was refused with a write conflict: at confirmation, or at once by the
	 * size this store's index holds (a full rewrite, synchronous or atomic,
	 * that stated a size the store no longer has). Another writer that claims
	 * nothing (an older omp) changed the file, it now holds another session,
	 * or the size this manager expects lags what the store took. Take the
	 * error over (`true`) and recover as a write-time conflict does, once this
	 * manager's own queued writes have settled: read the file again, keep the
	 * other writer's new entries, and publish the whole transcript checked
	 * against the size just read, or move to a sibling (`replaced`;
	 * `contested`, after that read, once {@link MAX_WRITE_CONFLICT_RECOVERIES}
	 * recoveries in a row did not hold), which under `OMP_SESSION_EXCLUSIVE=1`
	 * ends the process instead; a file it cannot read keeps the session there,
	 * the conflict reported, until the next write recovers. Without this the
	 * store's journal and this session diverge: the next publish, checked
	 * against a realigned size, would erase the other writer's entries or
	 * write this session over another one, and a publish checked against the
	 * refused size is refused again, every time.
	 * While the recovery runs no other write states a size (see
	 * {@link #rewriteAtomically} and {@link #appendToCurrentSessionFile}).
	 */
	#recoverQueuedConflict(error: unknown, sessionFile: string): boolean {
		if (!this.#recoversQueuedConflicts() || !(error instanceof SessionWriteConflictError)) return false;
		if (sessionFile !== this.#sessionFile || !this.#conflictedSessionFile(error, true)) return false;
		this.#takenOverConflicts.add(error);
		this.#fileIsCurrent = false;
		this.#rewriteRequired = true;
		if (this.#queuedConflictRecovery) return true;
		// The count is this journal's: a session the manager switched to brings none of the journal it left.
		const counted = this.#queuedConflictRecoveries;
		const recoveries = this.#isJournal(counted.journal, sessionFile) ? counted.count : 0;
		this.#queuedConflictRecoveries = { journal: this.#journalKey(sessionFile), count: recoveries + 1 };
		const generation = this.#switchGeneration;
		// A recovery that ends without a path to publish (its reads, or its reload of the store's index, failed) took in
		// nothing: it is no pass of a writer racing this session's publish, which is all `contested` counts, so it gives
		// its count back. The floor covers a publish that landed meanwhile and reset the count.
		const recovery: Promise<void> = this.#recoverFromWriteConflict(error, recoveries, true)
			.catch((err: unknown) => {
				this.#uncountQueuedRecovery(sessionFile);
				throw err;
			})
			.then(async retryPath => {
				if (this.#exclusiveStop || this.#entriesReleased) return;
				// A switch set a new file before this recovery finished (it waits for one, within its bound): the
				// entries of the session it left are no longer this manager's to publish. Say so; never lose them silently.
				if (this.#switchedSince(generation)) {
					logger.warn("A write conflict of a session a switch left was recovered after the switch", {
						sessionFile,
						movedTo: retryPath !== this.#sessionFile ? retryPath : undefined,
					});
					return;
				}
				if (!retryPath) {
					this.#uncountQueuedRecovery(sessionFile);
					this.#takenOverConflicts.delete(error);
					this.#noteDiskFailure(error);
					return;
				}
				this.#fileIsCurrent = false;
				this.#rewriteRequired = true;
				if (this.#released) {
					this.#closeOwesPublish = true;
					return;
				}
				// Awaited, so a flush that waits for this recovery sees the transcript durable.
				await this.#rewriteAtomically(true);
			})
			.catch((err: unknown) => {
				this.#noteDiskFailure(err);
			})
			.finally(() => {
				if (this.#queuedConflictRecovery === recovery) this.#queuedConflictRecovery = undefined;
			});
		this.#queuedConflictRecovery = recovery;
		return true;
	}

	/** This manager's journal at `sessionFile`: the path and the session it writes there (see {@link JournalKey}). */
	#journalKey(sessionFile: string): JournalKey {
		return { file: sessionFile, sessionId: this.#sessionId };
	}

	/** Whether `key` names the journal this manager writes at `sessionFile`. */
	#isJournal(key: JournalKey | undefined, sessionFile: string): boolean {
		return key !== undefined && key.file === sessionFile && key.sessionId === this.#sessionId;
	}

	/** Whether a recovery could not read the journal at `sessionFile`: nothing may be written to it before a read. */
	#journalUnread(sessionFile: string): boolean {
		return this.#isJournal(this.#unreadJournal, sessionFile);
	}

	#owesForkReconcile(): boolean {
		return this.#forkDebts.length > 0;
	}

	#settleForkDebt(): void {
		const paid = this.#forkDebts.shift();
		if (paid) this.#forkBases.release(paid.base);
		for (const [id, disputed] of this.#disputedValues) if (disputed.debt === paid) this.#disputedValues.delete(id);
		this.#forkTakenIn = false;
		this.#forkReconcileRetried = false;
	}

	#discardForkDebts(): void {
		this.#disputedValues.clear();
		this.#forkDebts = [];
		this.#forkBases = new ForkBaseStore();
		this.#forkTakenIn = false;
		this.#forkReconcileRetried = false;
	}

	#excludeFromForkDebts(ids: Iterable<string>): void {
		const excluded = new Set(ids);
		const carried = new Map<OpenedForkDebt, OpenedForkDebt>();
		this.#forkDebts = this.#forkDebts.map(debt => {
			const copy = openForkDebt({ ...debt, excludedIds: new Set([...debt.excludedIds, ...excluded]) });
			carried.set(debt, copy);
			return copy;
		});
		for (const disputed of this.#disputedValues.values()) disputed.debt = carried.get(disputed.debt) ?? disputed.debt;
	}

	#openForkDebt(from: string): OpenedForkDebt {
		const mask = this.storeMask() ?? undefined;
		const base = this.#forkBases.capture(this.#forkBaseValues(mask));
		const known = this.#knownJournalLines();
		const debt = openForkDebt({ source: this.#journalKey(from), base, known, mask, excludedIds: new Set() });
		this.#forkDebts.push(debt);
		if (this.#forkDebts.length > 4)
			logger.warn("Session journals awaiting reconcile", { count: this.#forkDebts.length });
		return debt;
	}

	/**
	 * What this session knows of the journal it holds, for a debt it opens on leaving it: the line it last loaded or
	 * wrote for each entry with no registered change (whose base is its value now), and the records it knew naming
	 * each entry ({@link namedEntryIds}), in its own order. An in-place edit announced only by a whole rewrite
	 * ({@link rewriteEntries}) has no registration, so its base is the edited value: these lines tell the reconcile
	 * that the journal still holds what this session knew of the entry ({@link #unchangedSinceLeave}).
	 */
	#knownJournalLines(): KnownJournalLines {
		const lines = new Map<string, StoredSessionLine>();
		const records = new Map<string, string[]>();
		for (const entry of this.#entries) {
			if (this.#localEntryChanges.has(entry.id)) continue;
			const line = this.#storedLines.get(entry.id) ?? storedSessionLine(entry);
			if (!line || storedLineDigest(line) === undefined) continue;
			lines.set(entry.id, line);
			for (const target of namedEntryIds(entry)) {
				const naming = records.get(target);
				if (naming) naming.push(entry.id);
				else records.set(target, [entry.id]);
			}
		}
		return { lines, records };
	}

	/**
	 * The entries of the journal `debt` names that the other writer did not change since this session left it: each
	 * line of the entry is the line this session last loaded or wrote, and the records naming it are the ones this
	 * session knew, byte for byte and in its order. Such an entry holds the base (its value as this session last knew
	 * it), so the reconcile leaves it as this session holds it, an in-place edit no registration named included.
	 */
	#unchangedSinceLeave(debt: OpenedForkDebt, records: readonly SessionEntry[]): Set<string> {
		const { lines, records: knownNaming } = debt.known;
		const isKnown = (record: SessionEntry): boolean => {
			const known = lines.get(record.id);
			const line = storedSessionLine(record);
			if (!known || !line || known.bytes !== line.bytes) return false;
			const digest = storedLineDigest(line);
			return digest !== undefined && digest === storedLineDigest(known);
		};
		const changed = new Set<string>();
		const naming = new Map<string, string[]>();
		for (const record of records) {
			const known = isKnown(record);
			if (!known) changed.add(record.id);
			for (const target of namedEntryIds(record)) {
				if (!known) changed.add(target);
				const ids = naming.get(target);
				if (ids) ids.push(record.id);
				else naming.set(target, [record.id]);
			}
		}
		const unchanged = new Set<string>();
		for (const { id } of records) {
			if (changed.has(id) || !lines.has(id)) continue;
			const held = naming.get(id) ?? [];
			const knew = knownNaming.get(id) ?? [];
			if (held.length === knew.length && held.every((recordId, index) => recordId === knew[index]))
				unchanged.add(id);
		}
		return unchanged;
	}

	*#forkBaseValues(mask: SessionStoreMask | undefined): Iterable<readonly [string, SessionEntry]> {
		for (const entry of this.#entries) {
			const before = this.#localEntryChanges.get(entry.id)?.before ?? entry;
			yield [entry.id, this.#forkValue(before, mask)];
		}
	}

	#forkValue(entry: SessionEntry, mask: SessionStoreMask | null | undefined): SessionEntry {
		// Work with a detached JSON value before normalization or blob resolution changes it.
		const value = JSON.parse(this.#lineFor(entry, null)) as SessionEntry;
		resolveBlobRefsInEntriesSync([value], this.#blobs);
		if (value.type === "message" && value.message.role === "assistant") normalizeAssistantUsage(value.message);
		SessionManager.#sanitizeLoadedEntry(value);
		if (!mask) return value;
		const masked = JSON.parse(this.#lineFor(value, mask)) as SessionEntry;
		resolveBlobRefsInEntriesSync([masked], this.#blobs);
		return masked;
	}

	/**
	 * Read the journal this session left (see {@link #leaveJournal}) once the sibling's first body has landed, and
	 * take in what it holds that this session lacks: the records the other writer committed between this session's
	 * last read of it and the fork, and its rewrites of records both hold. The read may also see records committed
	 * after the fork; they are taken in too, which keeps a prune or a patch (an effect that is safe in both
	 * journals) and may carry a turn that belongs to the source. A turn in both journals is the shape every
	 * adoption of another writer's entries already has: it joins this session as a side branch, the active leaf
	 * stays this session's, and the source keeps its own copy.
	 *
	 * Returns whether the caller publishes the sibling again: because something was taken in, or because the read
	 * failed and the debt takes its one retry ({@link #oweForkReconcile}). The republish writes the sibling, which
	 * is this session's own file and which no other writer has: it is checked against the body just published, and
	 * the reconcile hook it reaches reads the source again. A read or a republish that fails past that retry leaves
	 * the reconcile owed and reports the failure; the next write of this session tries it again.
	 */
	#reconcileForkSync(): boolean {
		const debt = this.#forkDebts[0];
		if (!debt || this.#forkTakenIn || this.#forkReadInFlight === debt || !this.#sessionFile) return false;
		const { source } = debt;
		const scan = this.#forkReconcileScan(source.sessionId);
		try {
			const chunks = transcriptByteChunksSync(source.file, this.#storage);
			if (!chunks) return false;
			visitEntriesFromChunksSync(chunks, scan.visit, scan.options);
		} catch (readError) {
			return this.#oweForkReconcile(readError);
		}
		return this.#takeInForkedSource(debt, scan.found());
	}

	/** {@link #reconcileForkSync} for a storage that reads asynchronously. */
	async #reconcileFork(): Promise<boolean> {
		const debt = this.#forkDebts[0];
		const sessionFile = this.#sessionFile;
		if (!debt || this.#forkTakenIn || this.#forkReadInFlight === debt || !sessionFile) return false;
		const { source } = debt;
		const scan = this.#forkReconcileScan(source.sessionId);
		this.#forkReadInFlight = debt;
		let found: ForeignEntries | undefined;
		try {
			await visitEntriesFromFileStream(source.file, scan.visit, {
				...scan.options,
				storage: this.#storage,
				throwIfMissing: true,
			});
			found = scan.found();
			// The images it writes back land in the turn of the sibling, whose next write names them.
			if (found?.kind === "fork") {
				await resolveBlobRefsInEntries(found.records, this.#blobs, undefined, { writeBackPath: sessionFile });
			}
		} catch (readError) {
			if (this.#forkDebts[0] !== debt || this.#sessionFile !== sessionFile) return false;
			return this.#oweForkReconcile(readError);
		} finally {
			if (this.#forkReadInFlight === debt) this.#forkReadInFlight = undefined;
		}
		if (this.#forkDebts[0] !== debt || this.#sessionFile !== sessionFile) return false;
		return this.#takeInForkedSource(debt, found);
	}

	/** Take in what a reconcile read of the journal this session left found, and settle the reconcile it owed. */
	#takeInForkedSource(debt: OpenedForkDebt, found: ForeignEntries | undefined): boolean {
		if (found?.kind !== "fork") {
			logger.warn("The journal this session left no longer holds it", { sessionFile: debt.source.file });
			this.#settleForkDebt();
			return this.#owesForkReconcile();
		}
		const foreign: SessionEntry[] = [];
		const edited: SessionEntry[] = [];
		const conflicts: ForkConflictData[] = [];
		const crossed = new Set(
			this.#entries
				.filter(
					entry => (entry.type === "compaction" || entry.type === "branch_summary") && debt.base.has(entry.id),
				)
				.map(entry => entry.id),
		);
		const seen = new Set<string>();
		const migration = new SessionEntryMigration(found.header, false);
		migration.migrate(found.header);
		for (const entry of found.records) migration.migrate(entry);
		resolveBlobRefsInEntriesSync(found.records, this.#blobs);
		const replay = replayWithheld(effectiveValues(found.records));
		const leftEntries = replay.entries;
		const unchanged = this.#unchangedSinceLeave(debt, found.records);
		const held = this.#conflicts().open;
		// Direct edits of entries the journal left changed too: its value stands, as when both writers share a journal.
		const refused = new Map<string, SessionEntry>();
		for (const [index, entry] of leftEntries.entries()) {
			if (seen.has(entry.id)) continue;
			seen.add(entry.id);
			const target = this.#index.get(entry.id);
			if (!target && debt.excludedIds.has(entry.id)) continue;
			if (isWithheldDecision(entry)) {
				// Decisions govern L's effective values. Carry only its still-open references to S.
				if (!target) foreign.push({ ...entry, data: undefined });
				continue;
			}
			const reference = replay.open.get(entry.id);
			if (reference && !held.has(entry.id)) conflicts.push(reference);
			if (!target && (entry.type === "compaction" || entry.type === "branch_summary")) crossed.add(entry.id);
			if (!target) {
				const added = this.#forkValue(entry, debt.mask);
				if (isPatchOrPruneRecord(added)) {
					added.data = added.customType === ENTRY_PATCH_CUSTOM_TYPE ? { patches: [] } : { results: [] };
				}
				foreign.push(added);
				continue;
			}
			if (isPatchOrPruneRecord(entry) || isPatchOrPruneRecord(target)) continue;
			if (reference) continue;
			// The journal still holds what this session knew of the entry: whatever differs from the base is this
			// session's own change, such as an in-place edit announced only by a whole rewrite.
			if (unchanged.has(entry.id)) continue;
			const left = this.#forkValue(entry, debt.mask);
			const baseId = debt.base.get(entry.id);
			const leftId = fingerprint(left);
			if (leftId === baseId) continue;
			const right = this.#forkValue(target, debt.mask);
			const rightId = fingerprint(right);
			if (leftId === rightId) continue;
			const base = baseId === undefined ? undefined : this.#forkBases.read(baseId);
			const result =
				base && rightId === baseId
					? { kind: "merged" as const, value: left, noticed: false }
					: base
						? mergeValues(base, left, right)
						: mergeWithoutBase(left, right);
			// This session edited the entry in place with no registration before it left, so the base is the edit and
			// the journal's value is taken: the edit is refused (see rewriteEntries).
			if (base && rightId === baseId && this.#directEdit(target) !== undefined) {
				refused.set(entry.id, structuredCloneDeep(target));
			}
			if (result.kind === "merged") {
				if (fingerprint(result.value) !== rightId || result.noticed) edited.push(result.value);
				if (result.noticed)
					logger.warn("Accepted a revocation while reconciling a session entry", { entryId: entry.id });
			} else if (!held.has(entry.id)) {
				const conflictId = mintSessionId();
				conflicts.push({
					conflictId,
					entryId: entry.id,
					journal: { path: debt.source.file, sessionId: debt.source.sessionId },
					linePosition: found.linePositions[index]!,
				});
				if (base) this.#disputedValues.set(conflictId, { debt, base, left, right });
			}
		}
		if (foreign.length === 0 && edited.length === 0 && conflicts.length === 0 && crossed.size === 0) {
			this.#settleForkDebt();
			return this.#owesForkReconcile();
		}
		this.#forkTakenIn = true;
		this.#adoptForeignEntries({ ...found, foreign, edited, conflicts, crossed }, this.#expectedDiskSize ?? 0);
		for (const [id, local] of refused) this.#refuseDirectEdit(id, local);
		// A publish binds the result and any invalidation to this particular debt.
		return true;
	}

	/**
	 * A reconcile read of the journal this session left (see {@link #leaveJournal}) could not complete. The debt
	 * stays owed: a read that failed for any reason other than the path no longer existing is noted, and the debt
	 * forces every write of this session to be a whole rewrite, which reaches a reconcile hook and reads the source
	 * again; a path that is gone holds nothing of the journal this session left, so the debt is settled rather than
	 * retried against a path that will never return.
	 *
	 * Returns whether the write that holds this reconcile publishes once more, which is this debt's one retry: the
	 * republish reaches the same hook and reads the source again, exactly as a read that took records in makes it
	 * publish. A session that writes nothing more would otherwise never read the source again, since nothing else
	 * queues that read. One retry per debt: a source that cannot be read then waits for the next write of this
	 * session, rather than being rewritten and read in a loop.
	 */
	#oweForkReconcile(readError: unknown): boolean {
		if (isEnoent(readError)) {
			this.#settleForkDebt();
			// As for a journal that no longer holds the session: the debt queued behind this one is read by the publish
			// this asks for.
			return this.#owesForkReconcile();
		}
		this.#noteDiskFailure(readError);
		this.#rewriteRequired = true;
		if (this.#forkReconcileRetried) return false;
		this.#forkReconcileRetried = true;
		return true;
	}

	/**
	 * Give back the count a recovery of `sessionFile` took, when it published nothing (see
	 * {@link #recoverQueuedConflict}). A count of another journal is left alone, and so is a count a landed publish
	 * already cleared, which names no journal. The floor is defensive only: a recovery that counted is single-flight,
	 * so a count under this journal's name is at least its own, and no test can drive it to zero here.
	 */
	#uncountQueuedRecovery(sessionFile: string): void {
		const counted = this.#queuedConflictRecoveries;
		if (!this.#isJournal(counted.journal, sessionFile)) return;
		this.#queuedConflictRecoveries = { journal: counted.journal, count: Math.max(0, counted.count - 1) };
	}

	/**
	 * The failure a write reports when it cannot read the journal a recovery left unread: nothing was written, and
	 * the size this manager remembers says nothing about what the journal holds now.
	 */
	#unreadJournalFailure(sessionFile: string): SessionWriteConflictError {
		return new SessionWriteConflictError(sessionFile, this.#expectedDiskSize, null);
	}

	/**
	 * Leave `#sessionFile` untouched and continue as a fresh session in a
	 * sibling file: a fork. It gets a new session id whose header names the
	 * old one as `parentSession` and keeps the provider prompt-cache key, as
	 * {@link fork} does, so resume-by-id, the title index, and the picker never
	 * see two files for one id. It writes no `continuationOf`: nothing points a
	 * later resume of the old id here. Nothing durable exists there yet: the
	 * caller publishes the whole transcript once and appends incrementally
	 * after that.
	 *
	 * Under `OMP_SESSION_EXCLUSIVE=1` it moves nothing: the session stops
	 * ({@link #stopExclusive}) and this returns `undefined`: the session writes
	 * nothing more, its old path least of all. A subagent transcript's fork (`place`: the
	 * directory to fork into and the session its header names as parent)
	 * moves under the variable too: its id is never the launcher's recorded one.
	 *
	 * The artifact copy runs in the background so a move never blocks the turn
	 * loop on a large artifacts directory; the sibling's artifact manager waits
	 * for it before scanning ids or resolving `artifact://`, and flush/close
	 * await it. Returns the sibling.
	 *
	 * The session moved off is recorded as left (see {@link getLeftSessions}), unless `recordLeft` is false: a
	 * switch that loaded a session another process holds never had it, so nothing of its own is there.
	 *
	 * A session read from its newest compaction's cut on is moved only once the entries before the cut are read:
	 * the caller publishes the sibling whole, so a move before that read would change the id and the file and then
	 * fail. Each caller reads them first, or owes the move until its rewrite has read them ({@link #moveOffOwed}).
	 */
	#leaveJournal(
		reason: SessionPersistenceNotice["reason"],
		detail: { holder?: SessionClaimHolder; why?: string; notKept?: { entries: number } } = {},
		place?: { dir: string; parentSession: string },
		options: {
			recordLeft?: boolean;
			adopt?: string;
			nothingToOwe?: "replaced" | "unpublished-fresh";
			mechanism?: string;
		} = {},
	): string | undefined {
		const from = this.#sessionFile;
		if (!from) return undefined;
		const { recordLeft = true, adopt, nothingToOwe, mechanism = reason } = options;
		if (adopt !== undefined) {
			if (nothingToOwe === "replaced") {
				this.#journalHolder.nothingToOwe(adopt, nothingToOwe);
				this.#discardForkDebts();
				return adopt;
			}
			this.#journalHolder.leave(leaveTicket(this.#openForkDebt(from), adopt, this.#sessionId, mechanism));
			return adopt;
		}
		this.#dropStartedSessionFile();
		// A session that has published nothing at the path it started fresh at (#unpublishedFreshPath) holds no id
		// anywhere: nothing of it is stored there, so there is no second live session under one id to stop for, and
		// it goes on in a sibling under `OMP_SESSION_EXCLUSIVE=1` as it does everywhere else.
		const neverPublished = this.#unpublishedFreshPath !== undefined && this.#unpublishedFreshPath === from;
		if (isSessionExclusive() && !place && !neverPublished) {
			this.#stopExclusive(reason, detail);
			return undefined;
		}
		const debt = nothingToOwe ? undefined : this.#openForkDebt(from);
		const previousSessionId = this.#sessionId;
		const continuingCarry =
			this.#carryJournal?.id === previousSessionId &&
			this.#carryJournal.stamp === carriedJournalStamp(this.#header) &&
			sameJournal(this.#storage, this.#carryJournal.file, from);
		if (recordLeft) this.#recordLeftSession(previousSessionId, from);
		const timestamp = nowIso();
		const lineage = this.#summaryLineage();
		this.#sessionId = mintSessionId();
		// The sibling is a fork of the journal left behind.
		this.#journal = { journalId: this.#sessionId, copiedFrom: this.#journal };
		this.#taskSiblingCandidate = undefined;
		const to = path.join(
			place?.dir ?? path.dirname(from),
			`${fileSafeTimestamp(timestamp)}_${this.#sessionId}.jsonl`,
		);
		// An older build's `continuationOf` is not carried over either.
		const {
			type: _type,
			id: _id,
			timestamp: _timestamp,
			parentSession: _parent,
			continuationOf: _of,
			...carried
		} = this.#header;
		this.#header = {
			type: "session",
			id: this.#sessionId,
			timestamp,
			parentSession: place?.parentSession ?? previousSessionId,
			...carried,
			summaryJournalLineage: lineage,
			providerPromptCacheKey: SessionManager.getInheritedProviderPromptCacheKey(this.#header),
		};
		this.#closeWriterEventually();
		if (debt) this.#journalHolder.leave(leaveTicket(debt, to, this.#sessionId, mechanism));
		else this.#journalHolder.nothingToOwe(to, nothingToOwe!, this.#sessionId);
		this.#moveOffOwed = undefined;
		// A switch loading its new file leaves this sibling, not the session moved off (see #activeSwitch).
		if (this.#activeSwitch) this.#activeSwitch.left = { id: this.#sessionId, file: to };
		this.#expectedDiskSize = null;
		this.#oversizedLines = new Set();
		this.#durable = undefined;
		this.#fileIsCurrent = false;
		this.#rewriteRequired = true;
		this.#artifactManager = null;
		this.#artifactManagerSessionFile = null;
		const owesCarries = neverPublished || continuingCarry;
		if (owesCarries) {
			// The next root is still uncommitted, even when this journal published at an earlier sibling.
			this.#unpublishedFreshPath = to;
			this.#unpublishedMoves.push({ from, to });
			this.#carryJournal = { id: this.#sessionId, file: to, stamp: carriedJournalStamp(this.#header) };
		} else if (this.#carryJournal) {
			this.#unpublishedMoves.length = 0;
			this.#carriedVersions.clear();
			this.#carryJournal = undefined;
		}
		const copied = neverPublished
			? this.#carryChildrenOfUnpublishedMoves()
			: copySessionArtifacts(from, to, this.#storage, continuingCarry ? "carry separately" : "include");
		this.#pendingArtifactCopy = { sessionFile: to, done: copied };
		sessionMoveOffs.set(path.resolve(from), { to: path.resolve(to), copied });
		this.#movedOffFrom.add(path.resolve(from));
		this.#rememberBreadcrumb(this.#cwd, to, this.#breadcrumbFresh);
		this.#claimSession();
		const notice: SessionPersistenceNotice = detail.notKept
			? { reason, from, to, notKept: detail.notKept }
			: { reason, from, to };
		this.#movedOffSessionIds.set(notice, previousSessionId);
		this.#notifyPersistenceNotice(notice);
		this.#notifySessionFileChanged(from);
		return to;
	}

	/**
	 * Run `work` on the disk queue once the work queued before it settled.
	 * Resolves with what `work` returned, or with `undefined` where it did not
	 * run (the disk epoch moved since it was queued, unless `ignoreEpoch`) or
	 * ended with an error the queue swallows; rejects with any other error.
	 */
	#scheduleDiskWork<T>(work: () => Promise<T>, options: DiskQueueOptions = {}): Promise<T | undefined> {
		const epoch = options.epoch ?? this.#diskEpoch;
		const scheduled = this.#diskTail
			.catch(() => undefined)
			.then(async () => {
				if (!options.ignoreEpoch && epoch !== this.#diskEpoch) return undefined;
				return await work();
			});

		const reported = scheduled.catch(err => {
			if (err instanceof SessionLeaseLostError) {
				const failure = this.#noteDiskFailure(err);
				// A handled loss leaves the refusal unlatched. An unclaimed path can be fenced without any callback
				// to move the manager off it. Its caller must hear that the write did not land.
				if (this.#diskFailure !== failure) return undefined;
				throw failure;
			}
			// The same error the store's drain reports again, for a conflict a recovery took over.
			if (err instanceof Error && this.#takenOverConflicts.has(err)) return undefined;
			throw this.#noteDiskFailure(err);
		});
		// The tail only orders the queue: it neither fails nor holds the work's result.
		this.#diskTail = reported.then(
			() => undefined,
			() => undefined,
		);
		return reported;
	}

	async #withAtomicPersistenceLock<T>(operation: () => Promise<T>): Promise<T> {
		const predecessor = this.#atomicPersistenceTail;
		const turn = Promise.withResolvers<void>();
		this.#atomicPersistenceTail = predecessor.catch(() => undefined).then(() => turn.promise);
		await predecessor.catch(() => undefined);
		try {
			return await operation();
		} finally {
			turn.resolve();
		}
	}

	async #drainAndCloseWriter(): Promise<void> {
		try {
			await this.#scheduleDiskWork(
				async () => {
					await this.#closeWriterHandle();
				},
				{ ignoreEpoch: true },
			);
		} finally {
			// A write while the drain closed the writer opened another: close that one too, never leave it open.
			this.#closeWriterEventually();
			this.#diskTail = Promise.resolve();
		}
	}

	/**
	 * Drains the writer and waits for the confirmations of the appends it took, so a claim released next covers every
	 * write made under it, as {@link close} waits before its claim goes. A write made during the wait adds its own
	 * confirmation, which the next pass waits for: at most GAP_DRAIN_PASSES passes.
	 */
	async #drainWrites(): Promise<void> {
		for (let pass = 0; pass < GAP_DRAIN_PASSES; pass++) {
			await this.#drainAndCloseWriter();
			if (this.#pendingAppendConfirmations.size === 0) return;
			await Promise.all(this.#pendingAppendConfirmations);
		}
	}

	/**
	 * Record `write`, begun on `path`, as a write this manager started ({@link #pendingOwnWrites}) until it
	 * settles, and hand it back unchanged. The record is the write itself, so it covers the file this manager
	 * holds now and any it leaves before the write lands, and never covers a write another manager of the same
	 * path began. `path` names it in a close that gives up on it (see {@link #settleOwnWrites}).
	 */
	#trackOwnWrite<T>(write: Promise<T>, path: string): Promise<T> {
		// Whether the write LANDED, not merely that it ended: a write that settled by failing is a write the store
		// does not hold, and a close that reads its ending as a landing answers success on the line it carried.
		const landed = write.then(
			() => true,
			() => false,
		);
		const settled = landed.then(() => undefined);
		const own = { settled, landed, path };
		this.#pendingOwnWrites.add(own);
		void settled.finally(() => this.#pendingOwnWrites.delete(own));
		return write;
	}

	/**
	 * Wait for every write this manager started that has not settled: its appends' confirmations and its whole-body
	 * publishes ({@link #pendingOwnWrites}), whatever path each lands on. A write that one of them starts (the
	 * append a published rewrite leaves) is waited for by the next pass: at most GAP_DRAIN_PASSES passes. Reports
	 * no failure; each write reports its own (see {@link #noteDiskFailure}). `boundMs` ends the wait, and so does
	 * `giveUp` (this session's claim gone); the result then names the paths of the writes still unsettled, and is
	 * empty when every one of them settled.
	 */
	async #settleOwnWrites(boundMs: number, giveUp?: () => boolean): Promise<readonly string[]> {
		const deadline = Date.now() + Math.max(0, boundMs);
		for (let pass = 0; pass < GAP_DRAIN_PASSES; pass++) {
			const own = [...this.#pendingOwnWrites];
			const pending = [...own.map(write => write.settled), ...this.#pendingAppendConfirmations];
			if (pending.length === 0) return [];
			const left = Math.max(0, deadline - Date.now());
			if ((await withinMs(Promise.allSettled(pending), left, giveUp)) !== "done") return this.#unsettledOwnPaths();
		}
		return [];
	}

	/** The paths of the writes this manager started that have not settled, for a close that gives up on them. */
	#unsettledOwnPaths(): readonly string[] {
		const paths = new Set<string>();
		for (const write of this.#pendingOwnWrites) paths.add(write.path);
		// An append's confirmation is tracked by its promise alone: it was begun on the file this manager writes.
		if (this.#pendingAppendConfirmations.size > 0) {
			const closing = this.#closingPath();
			if (closing) paths.add(closing);
		}
		return [...paths];
	}

	#closeWriterEventually(): void {
		const writer = this.#writer;
		this.#writer = undefined;
		if (!writer) return;
		const closing = writer.close().then(
			() => undefined,
			() => undefined,
		);
		this.#writersClosing.add(closing);
		void closing.then(() => this.#writersClosing.delete(closing));
	}

	async #closeWriterHandle(): Promise<void> {
		const writer = this.#writer;
		if (!writer) return;
		this.#writer = undefined;
		try {
			await writer.close();
		} catch (err) {
			// A queued append's conflict a recovery took over: the writer reports it again on close.
			if (err instanceof Error && this.#takenOverConflicts.has(err)) return;
			throw err;
		}
	}

	#latchIndeterminate(operationError: Error, recoveryErrors: readonly Error[]): SessionPersistenceIndeterminateError {
		const error = new SessionPersistenceIndeterminateError(operationError, recoveryErrors);
		this.#diskFailure = error;
		this.#diskFailureCount++;
		// The frontier stays: a repair body that landed unverified starts with
		// the same entries, and any other change to the file's size makes the
		// next append republish instead.
		forgetExternalizedImages(this.#blobs);
		if (!this.#diskFailureLogged) {
			this.#diskFailureLogged = true;
			if (!this.#ownerReportsFailures) {
				logger.error("Session persistence became indeterminate.", {
					sessionFile: this.#sessionFile,
					error: error.message,
				});
			}
			this.#notifyPersistenceErrorObservers(error);
		}
		return error;
	}

	#notifyDurableEntries(entries: readonly SessionEntry[] = []): void {
		const notifications = [...this.#pendingDurabilityNotifications, ...entries];
		this.#pendingDurabilityNotifications = [];
		const seen = new Set<string>();
		for (const entry of notifications) {
			if (seen.has(entry.id)) continue;
			seen.add(entry.id);
			this.#notifyEntryAppended(entry);
		}
	}

	async #authoritativelyRewriteCurrentStateLocked(operationError: Error): Promise<void> {
		if (this.#released) {
			// Terminal seal: repair would reset the disk tail (escaping the
			// close() serialization) and atomically publish #serializeBody() — after
			// release that truncates, and a revival may already own the file.
			// The original operation error still propagates to the caller.
			logger.warn("Skipped authoritative session repair after terminal release", {
				error: String(operationError),
			});
			return;
		}
		if (!this.#persist || !this.#sessionFile) return;
		if (this.#deferRewriteForPendingDrop()) return;
		// The repair states the size the check the claim owes a read adopted with no claim held reads past: that check
		// runs first, as for a write (#waitsForClaimRecheck), and the repair publishes what it adopted. A check that
		// failed leaves what the store holds unknown: the repair writes nothing, and the operation's error stands.
		if (this.#waitsForClaimRecheck(this.#sessionFile)) await this.#claimRecheckSettled();
		if (this.#claimRecheckFailed(this.#sessionFile)) throw operationError;
		// The repair publishes the whole file: the entries before the newest compaction's cut are read first.
		if (this.#history) await this.loadHistory();
		// The repair names the file and drops the disk queue's order: a move of the parent's tree that carries this
		// transcript settles first, so the repair publishes where the tree put it.
		if (this.#treeMoveHold) {
			while (this.#treeMoveHold) await this.#treeMoveHold;
			if (this.#released || !this.#sessionFile) return;
		}
		const previousDiskTail = this.#diskTail;
		const writer = this.#writer;
		this.#diskEpoch++;
		const epoch = this.#diskEpoch;
		this.#writer = undefined;
		this.#diskTail = Promise.resolve();
		this.#forceFileCreation = true;
		this.#fileIsCurrent = false;
		this.#rewriteRequired = true;
		this.#atomicRewriteFenceEpoch = epoch;
		if (!this.#diskFailure) this.#diskFailure = operationError;
		const repair = Promise.withResolvers<void>();
		this.#authoritativeRepair = repair.promise;
		try {
			await previousDiskTail.catch(() => undefined);
			let closeError: Error | undefined;
			if (writer) {
				try {
					await writer.close();
				} catch (error) {
					closeError = toError(error);
				}
			}
			let drainError: Error | undefined;
			try {
				await this.#storage.drain(this.#sessionFile);
			} catch (error) {
				drainError = toError(error);
			}
			if (writer?.isOpen()) {
				throw this.#latchIndeterminate(operationError, [
					closeError ?? new Error("Failed to close session writer before authoritative repair."),
					...(drainError ? [drainError] : []),
				]);
			}

			do {
				this.#atomicRewriteDirty = false;
				const sessionFile = this.#sessionFile;
				if (!sessionFile) {
					throw this.#latchIndeterminate(operationError, [
						new Error("Session file disappeared during authoritative repair."),
					]);
				}
				await this.#publishAuthoritativeBody(
					sessionFile,
					operationError,
					() => !this.#released && this.#diskEpoch === epoch,
				);
				if (this.#diskEpoch !== epoch) {
					// A dropSession() of this file fenced the repair off; a failed delete publishes it.
					if (this.#deferRewriteForPendingDrop()) return;
					throw this.#latchIndeterminate(operationError, [
						new Error("Authoritative session repair was superseded before verification."),
					]);
				}
			} while (this.#atomicRewriteDirty);

			this.#fileIsCurrent = true;
			this.#rewriteRequired = false;
			this.#hasTitleSlot = true;
			this.#clearDiskError();
		} catch (error) {
			if (error instanceof SessionPersistenceIndeterminateError) throw error;
			throw this.#latchIndeterminate(operationError, [toError(error)]);
		} finally {
			if (this.#atomicRewriteFenceEpoch === epoch) this.#atomicRewriteFenceEpoch = null;
			if (this.#authoritativeRepair === repair.promise) this.#authoritativeRepair = undefined;
			repair.resolve();
		}
	}

	/**
	 * Publish the current in-memory journal as `sessionFile`'s authoritative
	 * body, tolerating a write whose own acknowledgment failed but that
	 * landed anyway: a readback matching the intended body still counts as
	 * durable. Callers own serialization (the disk queue) and any
	 * `#released`/epoch guard; this records the published body through
	 * {@link #recordPublish} and materializes its current-target breadcrumb,
	 * preserving a newer terminal pointer when this manager is sealed.
	 * The body is the whole file: the entries before the newest compaction's
	 * cut of a session read from it on are read first, and nothing moves off
	 * another writer's file before then.
	 */
	async #publishAuthoritativeBody(
		sessionFile: string,
		operationError: Error,
		commitGuard?: () => boolean,
		recoveries = 0,
	): Promise<void> {
		if (this.#history) await this.loadHistory();
		// A subagent transcript whose parent's lease it cannot hold publishes under the parent's sibling.
		if (sessionFile === this.#sessionFile && this.#holdForParentMove()) {
			throw new SessionLeaseLostError(sessionFile, this.#leaseId());
		}
		// The fence refuses before a move changes the id and the file.
		this.#assertHistoryLoaded("write the session file whole");
		let target = sessionFile;
		if (sessionFile === this.#sessionFile && this.#sessionOwnedElsewhere()) {
			const sibling = this.#leaveJournal("open-elsewhere", {}, undefined, { mechanism: "authoritative-write" });
			// A session that stops instead publishes nothing more, at its old path least of all.
			if (!sibling) throw new SessionLeaseLostError(sessionFile, this.#leaseId());
			target = sibling;
		}
		// A recovery could not read this journal: read it before stating a size again (see #takeInJournalSync).
		if (this.#journalUnread(target)) {
			const read = await this.#takeInJournal(target, false, this.#diskEpoch);
			if (!read) throw this.#latchIndeterminate(operationError, [this.#unreadJournalFailure(target)]);
			target = read;
		}
		const writeToken = this.#beginWholeWrite();
		let published = false;
		try {
			const body = this.#serializeBody(writeToken);
			// Storage asks the guard last right before it publishes, so its last answer says whether the body landed.
			let refused = false;
			const guard =
				commitGuard &&
				(() => {
					refused = !commitGuard();
					return !refused;
				});
			const options = {
				expectedSize: this.#expectedDiskSize,
				sessionId: this.#sessionId,
				commitGuard: guard,
				spendCost: body.spendCost,
			};
			try {
				await (this.#storage.writeLinesAtomic
					? this.#storage.writeLinesAtomic(target, body.lines, options)
					: this.#storage.writeTextAtomic(target, Array.from(body.lines).join(""), options));
			} catch (error) {
				// Another holder took the session over: publish in the sibling the loss
				// moved this session to, or move it there now (see #onSessionClaimLost).
				// A session that stops instead publishes nothing more.
				if (error instanceof SessionLeaseLostError && this.#followParentMove()) throw error;
				if (error instanceof SessionLeaseLostError && isSessionExclusive()) {
					this.#leaveJournal("open-elsewhere", { why: "another omp process took its lease over" });
					throw error;
				}
				if (error instanceof SessionLeaseLostError && recoveries < MAX_WRITE_CONFLICT_RECOVERIES) {
					const sibling =
						this.#sessionFile && this.#sessionFile !== target
							? this.#sessionFile
							: this.#leaveJournal("open-elsewhere", {}, undefined, { mechanism: "authoritative-write-lost" });
					if (!sibling) throw error;
					this.#settleWholeWrite(writeToken, false);
					return this.#publishAuthoritativeBody(sibling, operationError, commitGuard, recoveries + 1);
				}
				const retryPath = await this.#recoverFromWriteConflict(error, recoveries);
				if (retryPath) {
					this.#settleWholeWrite(writeToken, false);
					return this.#publishAuthoritativeBody(retryPath, operationError, commitGuard, recoveries + 1);
				}
				const recoveryErrors = [toError(error)];
				try {
					await this.#storage.drain(target);
				} catch (drainFailure) {
					recoveryErrors.push(toError(drainFailure));
				}
				try {
					if (!(await this.#bodyMatchesStorage(target, body))) {
						recoveryErrors.push(new Error("Authoritative session repair did not match durable storage."));
						throw this.#latchIndeterminate(operationError, recoveryErrors);
					}
				} catch (readFailure) {
					if (readFailure instanceof SessionPersistenceIndeterminateError) throw readFailure;
					recoveryErrors.push(toError(readFailure));
					throw this.#latchIndeterminate(operationError, recoveryErrors);
				}
			}
			if (refused) return;
			this.#recordPublish(body.stamp, body.bytes, body.oversizedLines, target === this.#sessionFile, writeToken);
			// This body is the fork; the journal this session left is read now (see #leaveJournal). A repair is one
			// publish, so when the reconcile takes records in, still owes a body it has taken in, or takes the one
			// retry a failed read asks for, the repair publishes again here, which lands the reconciled body and
			// settles the debt (see #recordPublish), or reads the source once more.
			if (this.#owesForkReconcile() && target === this.#sessionFile) {
				if ((await this.#reconcileFork()) || this.#forkTakenIn) {
					this.#rewriteRequired = true;
					this.#settleWholeWrite(writeToken, true);
					return this.#publishAuthoritativeBody(target, operationError, commitGuard, recoveries);
				}
			}
			if (target === this.#sessionFile) {
				if (this.#released) this.#materializeOwnFreshBreadcrumb();
				else this.#materializeBreadcrumb();
			}
			published = true;
		} finally {
			this.#settleWholeWrite(writeToken, published);
		}
	}

	#appendWriter(): SessionStorageWriter {
		if (!this.#sessionFile) throw new Error("Cannot open a session writer before a session file exists");

		const current = this.#writer;
		if (current?.isOpen() && !current.getError()) return current;
		// A writer latches its first failure and rejects every later append, so
		// the append that retries the missing entries needs a fresh one.
		this.#closeWriterEventually();

		const writerFile = this.#sessionFile;
		this.#writer = this.#storage.openWriter(writerFile, {
			flags: "a",
			// Another writer changed the file under a queued append: recover as a write-time conflict does.
			onError: err => {
				if (!this.#recoverQueuedConflict(err, writerFile)) this.#noteDiskFailure(err);
			},
		});
		return this.#writer;
	}

	/**
	 * Bind this manager's writes to its session's `secrets.maskSessionStore` and agent dir: the
	 * binding's `enabled` is read at each write, so a change reaches the next one, and the mask holds
	 * the secrets.yml of its `agentDir`, the one the session's provider obfuscator reads
	 * (`storeMaskingOf`). The code that gives the manager to a session binds it.
	 */
	setStoreMasking(binding: StoreMaskingBinding): void {
		this.#storeMasking = binding;
	}

	/** This manager's store masking binding, or `undefined` while no session bound it ({@link setStoreMasking}). */
	get storeMasking(): StoreMaskingBinding | undefined {
		return this.#storeMasking;
	}

	/**
	 * The mask this manager's writes apply now, or `null` while the setting is off. Off, no source
	 * is read and no masker is built. A manager no session bound reads the setting and the agent dir
	 * of this thread's global settings (the instance `Settings.init` made, or a worker's mirror) and
	 * masks nothing without them. `null`, not `undefined`, so a writer that took one mask for a whole
	 * body can pass "no mask" on without a default parameter asking again.
	 */
	storeMask(): SessionStoreMask | null {
		const bound = this.#storeMasking;
		if (bound) return sessionStoreMaskFor(bound.enabled(), { cwd: this.#cwd, agentDir: bound.agentDir });
		if (!isSettingsInitialized()) return null;
		return settingsStoreMask(Settings.instance, this.#cwd);
	}

	#resetJournalProvenance(cell: JournalProvenance = createJournalProvenance(), invalid = false): void {
		this.#journalProvenance = cell;
		this.#provenanceWholeRevision = cell.wholeRevision;
		this.#provenancePatchRevision = cell.patchRevision;
		this.#provenanceInvalid = invalid;
		this.#ownActiveWholeTokens.clear();
		this.#ownActivePatchTokens.clear();
		this.#lineMaskEpochs = new WeakMap();
		this.#recordMaskEpochs = new WeakMap();
		this.#patchMasks = new WeakMap();
		this.#recordedHere = new WeakSet();
		this.#untrustedEntries = new WeakSet();
		this.#acceptedEntryPatchRevisions = new WeakMap();
	}

	#ownActiveWholeWritesOn(cell: JournalProvenance): number {
		let count = 0;
		for (const token of this.#ownActiveWholeTokens) {
			if (!token.settled && token.cell === cell) count++;
		}
		return count;
	}

	#allOwnWholeWritesValid(cell: JournalProvenance): boolean {
		for (const token of this.#ownActiveWholeTokens) {
			if (!token.settled && token.cell === cell && !token.preWriteValid) return false;
		}
		return true;
	}

	#latestPendingWholeWriteOn(cell: JournalProvenance): WholeWriteToken | undefined {
		let latest: WholeWriteToken | undefined;
		for (const token of this.#ownActiveWholeTokens) {
			if (!token.settled && token.cell === cell && token.wholeRevisionAtStart === cell.wholeRevision) {
				latest = token;
			}
		}
		return latest;
	}

	#ownActivePatchTokensOn(cell: JournalProvenance): number {
		let count = 0;
		for (const token of this.#ownActivePatchTokens) {
			if (!token.settled && token.cell === cell) count++;
		}
		return count;
	}

	#allOwnPatchesValid(cell: JournalProvenance): boolean {
		for (const token of this.#ownActivePatchTokens) {
			if (!token.settled && token.cell === cell && !token.prePatchJournalValid) return false;
		}
		return true;
	}

	#ownPatchTokensCover(cell: JournalProvenance): boolean {
		let newestRev: number | undefined;
		for (const token of this.#ownActivePatchTokens) {
			if (!token.settled && token.cell === cell) newestRev = token.revision;
		}
		return (
			newestRev !== undefined &&
			(cell.patchRevision === newestRev || cell.patchRevision === this.#provenancePatchRevision)
		);
	}

	#journalProvenanceInvalid(): boolean {
		if (this.#provenanceInvalid) return true;
		const cell = this.#journalProvenance;
		if (this.#ownActiveWholeTokens.size === 0 && this.#ownActivePatchTokens.size === 0) {
			return (
				cell.activeWholeWrites > 0 ||
				cell.activePatches > 0 ||
				cell.wholeRevision !== this.#provenanceWholeRevision ||
				cell.patchRevision !== this.#provenancePatchRevision
			);
		}
		const ownWhole = this.#ownActiveWholeWritesOn(cell);
		const ownPatches = this.#ownActivePatchTokensOn(cell);
		const externalWholeWrites = cell.activeWholeWrites - ownWhole;
		const externalPatches = cell.activePatches - ownPatches;
		const patchRevMismatch =
			ownPatches === 0 ? cell.patchRevision !== this.#provenancePatchRevision : !this.#ownPatchTokensCover(cell);
		return (
			externalWholeWrites > 0 ||
			externalPatches > 0 ||
			!this.#allOwnWholeWritesValid(cell) ||
			!this.#allOwnPatchesValid(cell) ||
			cell.wholeRevision !== this.#provenanceWholeRevision ||
			patchRevMismatch
		);
	}

	#entryPatchStale(entry: object, writeToken?: WholeWriteToken): boolean {
		const cell = this.#journalProvenance;
		const patchState = cell.entryPatches.get(entry);
		if (!patchState) return false;
		const accepted = this.#acceptedEntryPatchRevisions.get(entry) ?? 0;
		if (writeToken) {
			for (const ownPatch of this.#ownActivePatchTokens) {
				if (
					!ownPatch.settled &&
					ownPatch.cell === cell &&
					patchState.revision === ownPatch.revision &&
					patchState.active === 1 &&
					ownPatch.validTargets.has(entry)
				) {
					return false;
				}
			}
		}
		return patchState.active > 0 || patchState.revision > accepted;
	}

	#entryProvenanceInvalid(entry: object): boolean {
		if (this.#untrustedEntries.has(entry)) return true;
		const cell = this.#journalProvenance;
		const written = this.#lineMaskEpochs.get(entry);
		if (written !== undefined && written.wholeRevision !== cell.wholeRevision) return true;
		return this.#entryPatchStale(entry);
	}

	#beginWholeWrite(): WholeWriteToken {
		const cell = this.#journalProvenance;
		const preWriteValid = !this.#journalProvenanceInvalid();
		const wholeRevisionAtStart = cell.wholeRevision;
		const patchRevisionAtStart = cell.patchRevision;
		cell.activeWholeWrites++;
		const token: WholeWriteToken = {
			cell,
			wholeRevisionAtStart,
			publishedRevision: undefined,
			preWriteValid,
			patchRevisionAtStart,
			bodyEpoch: undefined,
			localChanges: undefined,
			reconciledDebt: undefined,
			settled: false,
		};
		this.#ownActiveWholeTokens.add(token);
		return token;
	}

	#settleWholeWrite(token: WholeWriteToken, succeeded: boolean): void {
		if (token.settled) return;
		token.settled = true;
		this.#ownActiveWholeTokens.delete(token);
		const { cell } = token;
		// Bump wholeRevision BEFORE releasing activeWholeWrites so peers observe no gap between active and stale.
		// An unpublished unsuccessful write leaves an already advanced wholeRevision untouched.
		if (token.publishedRevision === undefined && (succeeded || cell.wholeRevision === token.wholeRevisionAtStart)) {
			cell.wholeRevision = ++cell.nextRevision;
		}
		cell.activeWholeWrites = Math.max(0, cell.activeWholeWrites - 1);
	}

	#writeTokenValidForBody(token: WholeWriteToken): boolean {
		return token.preWriteValid && !this.#provenanceInvalid && this.#canRefreshFromWriteToken(token);
	}

	#canRefreshFromWriteToken(token: WholeWriteToken | undefined): boolean {
		if (!token || token.settled || !this.#ownActiveWholeTokens.has(token)) return false;
		const cell = this.#journalProvenance;
		return (
			token.cell === cell &&
			cell.wholeRevision === token.wholeRevisionAtStart &&
			cell.activeWholeWrites === this.#ownActiveWholeWritesOn(cell) &&
			cell.activePatches === this.#ownActivePatchTokensOn(cell) &&
			cell.patchRevision === token.patchRevisionAtStart
		);
	}

	#beginPatchWrite(targets: readonly object[]): PatchWriteToken {
		const cell = this.#journalProvenance;
		const prePatchJournalValid = !this.#journalProvenanceInvalid();
		const wholeRevisionAtStart = cell.wholeRevision;
		const uniqueTargets = [...new Set(targets)];
		const validTargets = new Set<object>();
		for (const target of uniqueTargets) {
			if (!this.#entryProvenanceInvalid(target)) validTargets.add(target);
		}
		cell.activePatches++;
		const revision = ++cell.nextRevision;
		cell.patchRevision = revision;
		for (const target of uniqueTargets) {
			const existing = cell.entryPatches.get(target);
			if (existing) {
				existing.revision = revision;
				existing.active++;
			} else {
				cell.entryPatches.set(target, { revision, active: 1 });
			}
		}
		const token: PatchWriteToken = {
			cell,
			revision,
			prePatchJournalValid,
			wholeRevisionAtStart,
			validTargets,
			targets: uniqueTargets,
			refreshed: false,
			settled: false,
		};
		this.#ownActivePatchTokens.add(token);
		return token;
	}

	#settlePatchWrite(token: PatchWriteToken, succeeded: boolean): void {
		if (token.settled) return;
		token.settled = true;
		const wasOwn = this.#ownActivePatchTokens.delete(token);
		const { cell } = token;
		cell.activePatches = Math.max(0, cell.activePatches - 1);
		for (const target of token.targets) {
			const state = cell.entryPatches.get(target);
			if (state) state.active = Math.max(0, state.active - 1);
		}
		const remainingOwnPatches = this.#ownActivePatchTokensOn(cell);
		const externalWholeWrites = cell.activeWholeWrites - this.#ownActiveWholeWritesOn(cell);
		const externalPatches = cell.activePatches - remainingOwnPatches;
		const ownRewriteRefreshed =
			token.refreshed && !this.#provenanceInvalid && this.#provenanceWholeRevision === cell.wholeRevision;
		const patchRevOwned =
			cell.patchRevision === token.revision ||
			(remainingOwnPatches > 0
				? this.#ownPatchTokensCover(cell)
				: cell.patchRevision === this.#provenancePatchRevision);
		const uncontested =
			succeeded &&
			wasOwn &&
			cell === this.#journalProvenance &&
			externalPatches === 0 &&
			externalWholeWrites === 0 &&
			patchRevOwned &&
			(cell.wholeRevision === token.wholeRevisionAtStart || ownRewriteRefreshed);
		if (uncontested) {
			const acceptedTargets = ownRewriteRefreshed ? token.targets : token.validTargets;
			for (const target of acceptedTargets) {
				const state = cell.entryPatches.get(target);
				if (state && state.revision === token.revision && state.active === 0) {
					this.#acceptedEntryPatchRevisions.set(target, token.revision);
				}
			}
			if (token.prePatchJournalValid || ownRewriteRefreshed) {
				this.#provenancePatchRevision = Math.max(this.#provenancePatchRevision, token.revision);
			}
			return;
		}
		if (!succeeded) {
			const failedRev = ++cell.nextRevision;
			cell.patchRevision = failedRev;
			for (const target of token.targets) {
				const state = cell.entryPatches.get(target);
				if (state) state.revision = failedRev;
			}
		}
	}

	#omitMaskedRecord(reason: keyof typeof SessionManager.storeMaskRecordOmissions, compactionId: string): true {
		SessionManager.storeMaskRecordOmissions[reason]++;
		logger.warn("Compaction written without its resume record: store mask changed", { reason, compactionId });
		return true;
	}

	#omitRestoredProvenance(compactionId: string): true {
		SessionManager.storeMaskRecordOmissions["restored-provenance"]++;
		logger.warn("Compaction written without its resume record: restored journal provenance is unverified", {
			reason: "restored-provenance",
			compactionId,
		});
		return true;
	}

	#omitPatchedRestoredProvenance(compactionId: string): true {
		SessionManager.storeMaskRecordOmissions["patch-source-changed"]++;
		logger.warn("Compaction written without its resume record: patched entry has unverified restored provenance", {
			reason: "patch-source-changed",
			provenance: "restored",
			compactionId,
		});
		return true;
	}

	#rejectMaskedBase(reason: ResumeStateMaskChange | "base-rule-changed", compactionId: string): true {
		if (this.#history) return this.#omitMaskedRecord(reason, compactionId);
		SessionManager.storeMaskRecordFallbacks[reason]++;
		logger.info("Compaction resume record rebuilt from complete history: store mask changed", {
			reason,
			compactionId,
		});
		return true;
	}

	/** Check the source, before stripping a compaction record or making the build's stored-line copy. */
	#recordSourceMaskChanged(
		entry: SessionEntry,
		storedCopy: boolean,
		mask: SessionStoreMask | null,
		epoch: StoreMaskEpoch,
		compactionId: string,
	): boolean {
		if (!storedCopy) {
			const patched = this.#patchMasks.get(entry);
			if (patched?.changed) {
				return patched.restoredProvenance
					? this.#omitPatchedRestoredProvenance(compactionId)
					: this.#omitMaskedRecord("patch-source-changed", compactionId);
			}
			if (this.#journalProvenanceInvalid() || this.#entryProvenanceInvalid(entry)) {
				return this.#omitRestoredProvenance(compactionId);
			}
			if (patched) {
				for (const patch of patched.records) {
					if (this.#entryProvenanceInvalid(patch)) return this.#omitRestoredProvenance(compactionId);
					const written = this.#lineMaskEpochs.get(patch);
					if (
						written !== undefined
							? written.epoch !== epoch
							: !this.#recordedHere.has(patch) || this.#index.get(patch.id) !== patch
					) {
						return this.#omitMaskedRecord("written-entry-epoch", compactionId);
					}
				}
			}
			const written = this.#lineMaskEpochs.get(entry);
			if (written !== undefined) {
				return written.epoch !== epoch && this.#omitMaskedRecord("written-entry-epoch", compactionId);
			}
			// The write checks this entry and the compaction at the same monotonically increasing epoch.
			if (this.#recordedHere.has(entry)) return false;
		} else if (this.#journalProvenanceInvalid()) {
			return this.#omitRestoredProvenance(compactionId);
		}
		return this.#maskChangesEntry(entry, mask) && this.#omitMaskedRecord("stored-entry-changed", compactionId);
	}

	/**
	 * Whether a full rewrite proves a loaded record unchanged under `mask`: its
	 * rule identity is the snapshot's; the base-state check finds no held literal in its decoded states; and this walk's own masking
	 * pass gave back every entry before its cut (at `cut` in the file) as the same object. That covers every carried
	 * copy whose entry the session holds, since a record copies only entries before its cut and the rewrite copies each
	 * such copy again from its entry ({@link refreshedResumeRecord}); a copy of an entry the session does not hold is
	 * written as stored, so it gets the entry-identity check's persistence projection of its own.
	 */
	#rewriteProvesRecord(record: ResumeRecord, cut: number, mask: SessionStoreMask, layout: SessionLineLayout): boolean {
		const pass = layout.maskPass;
		if (!pass || cut === -1 || pass.same < cut || record.storeMaskRules !== mask.ruleIdentity) return false;
		try {
			for (const id of Object.keys(record.reducers.states)) {
				if (resumeStateMaskChange(id, decodeReducerState(record.reducers, id), mask) !== undefined) return false;
			}
			return record.carried.every(
				item => this.#index.get(item.entry.id) !== undefined || !this.#maskChangesEntry(item.entry, mask),
			);
		} catch {
			return false;
		}
	}

	/** The entry-identity persistence projection, shared with the first check of a loaded patch target. */
	#maskChangesEntry(entry: SessionEntry, mask: SessionStoreMask | null): boolean {
		if (mask === null || mask.empty) return false;
		const cold = coldEntryForPersistence(entry);
		let source = cold ?? entry;
		if (source.type === "compaction" && Object.hasOwn(source, "resume")) {
			const { resume: _resume, ...withoutRecord } = source;
			source = withoutRecord;
		}
		const form = cold === undefined ? "live" : "record";
		const masked = isEntryPatchRecord(source)
			? maskEntryPatchRecord(source, this.#index, mask, form)
			: maskSessionEntry(source, mask, form);
		return masked !== source;
	}

	/**
	 * The stored line of `entry`, without its patches when `withoutPatches`: a
	 * cold entry's whole form read back from its record, masked with `mask` in
	 * that form, so the store gets the same bytes whether the entry is cold or
	 * whole ({@link maskSessionEntry}). An `entry_patch` record stays one line,
	 * each of its patches masked by the rules of the entry this manager holds
	 * under its id ({@link maskEntryPatchRecord}). Without its patches (a full
	 * rewrite, which writes each patch into its target's line), a compaction's
	 * resume record copies again each entry this manager holds, as that entry's
	 * line now holds it ({@link refreshedResumeRecord}), unless a later patch or prune changed its pre-cut state. A
	 * masking rewrite keeps a loaded record only where its own masking pass proves it unchanged
	 * ({@link #rewriteProvesRecord}); the record is then written at the rewrite's epoch, like every line of it.
	 */
	#lineFor(
		entry: FileEntry,
		mask = this.storeMask(),
		withoutPatches = false,
		layout?: SessionLineLayout,
		lineStart?: number,
		writeToken?: WholeWriteToken,
	): string {
		const record = coldEntryForPersistence(entry);
		const read = record ?? entry;
		let source = withoutPatches ? withoutEntryPatches(read) : read;
		if (withoutPatches && source.type === "custom") {
			if (source.customType === TOOL_RESULT_PRUNE_CUSTOM_TYPE && isToolResultPruneData(source.data)) {
				source = { ...source, data: { results: [] } };
			} else if (
				source.customType === FORK_CONFLICT_RESOLVED_CUSTOM_TYPE &&
				isForkConflictResolvedData(source.data) &&
				source.data.fields &&
				entry.type === "custom" &&
				!this.#uncommittedResolutions.has(entry)
			) {
				const { fields: _fields, ...decision } = source.data;
				source = { ...source, data: decision };
			}
		}
		const stored = withoutPatches && source.type === "compaction" ? source.resume : undefined;
		const cut = stored ? this.#entries.findIndex(candidate => candidate.id === stored.cutEntryId) : -1;
		// A loaded record kept on proof, counted once its line still holds it.
		let proven = false;
		if (layout) {
			const epoch = storeMaskEpoch(mask);
			layout.maskEpochs.set(entry.id, epoch);
			if (source.type === "compaction" && source.resume && source.resume.sessionId !== this.#header.id) {
				// No reader takes a record that names no session or another one (`validatedResumeRecord`), so a copy or a
				// fork stores none, with masking on or off.
				SessionManager.storeMaskRecordOmissions["foreign-session"]++;
				logger.warn("Compaction written without its resume record: the record names another session", {
					reason: "foreign-session",
					compactionId: source.id,
				});
				const { resume: _foreign, ...withoutRecord } = source;
				source = withoutRecord;
			}
			if (source.type === "compaction" && source.resume) {
				const built = this.#recordMaskEpochs.get(entry);
				const journalValid = writeToken
					? this.#writeTokenValidForBody(writeToken)
					: !this.#journalProvenanceInvalid();
				const expectedBuiltRev = writeToken ? this.#provenanceWholeRevision : this.#journalProvenance.wholeRevision;
				const recordProvenanceInvalid =
					!journalValid ||
					this.#untrustedEntries.has(entry) ||
					this.#entryPatchStale(entry, writeToken) ||
					(built !== undefined && built.wholeRevision !== expectedBuiltRev);
				if (recordProvenanceInvalid) {
					this.#omitRestoredProvenance(source.id);
					const { resume: _resume, ...withoutRecord } = source;
					source = withoutRecord;
				} else if (
					(built !== undefined && built.epoch !== epoch) ||
					(built === undefined && mask !== null) ||
					(withoutPatches &&
						layout.complete &&
						mask !== null &&
						layout.maskPass !== undefined &&
						(cut === -1 || layout.maskPass.storedSame < cut))
				) {
					// Mask-off rewrites of loaded records remain unchanged while provenance holds; a record built here must match even while off.
					const rewriting = withoutPatches && (built === undefined || this.#lineMaskEpochs.has(entry));
					proven =
						rewriting &&
						built === undefined &&
						mask !== null &&
						this.#rewriteProvesRecord(source.resume, cut, mask, layout);
					if (!proven) {
						this.#omitMaskedRecord(rewriting ? "rewrite-epoch" : "write-epoch", source.id);
						const { resume: _resume, ...withoutRecord } = source;
						source = withoutRecord;
					}
				}
			}
		}
		if (withoutPatches && source.type === "compaction" && source.resume) {
			const resume = refreshedResumeRecord(
				source.resume,
				id => this.#projectedEntry(id),
				target => JSON.parse(this.#lineFor(target, mask)) as SessionEntry,
				cut === -1 || changesBeforeCut(this.#entries, cut),
			);
			const { resume: _stale, ...compaction } = source;
			source = resume ? { ...compaction, resume } : compaction;
		}
		if (layout && source.type === "compaction") {
			let resume = source.resume;
			if (resume) {
				const lineOf = (id: string) =>
					id === source.id && lineStart !== undefined
						? { start: lineStart, bytes: 0 }
						: (layout.lines.get(id) ?? (layout.complete ? undefined : this.#storedLines.get(id)));
				resume = sealMemoryTranscriptRanges(resume, lineOf, layout.complete);
				if (resume) resume = sealStoredPromptRanges(resume, lineOf, layout.complete);
				if (resume) resume = recordWithinCap(resume);
			}
			if (proven && resume) SessionManager.storeMaskRewriteKeptRecords++;
			layout.resumes.set(source.id, resume);
			const { resume: _previous, ...compaction } = source;
			source = resume ? { ...compaction, resume } : compaction;
		}
		// The record goes, its masking stays: a compaction whose record this line leaves out, for whatever reason, keeps
		// what the record stored masked in its place, so a later record stores each such scope masked again.
		if (read.type === "compaction" && read.resume !== undefined && source.type === "compaction" && !source.resume) {
			const policy = keptResumeMaskPolicy(read.resume, read.resumeMaskPolicy);
			if (policy) {
				source = { ...source, resumeMaskPolicy: policy };
				layout?.maskPolicies.set(source.id, policy);
			}
		}
		const form = record === undefined ? "live" : "record";
		const masked = isEntryPatchRecord(source)
			? maskEntryPatchRecord(source, this.#index, mask, form)
			: maskSessionEntry(source, mask, form);
		const pass = layout?.maskPass;
		if (pass) {
			if (masked === source && pass.same === pass.walked) pass.same++;
			if (pass.storedSame === pass.walked) {
				if (masked === source) {
					pass.storedSame++;
				} else {
					const writtenEpoch = this.#lineMaskEpochs.get(entry)?.epoch;
					const writtenAtEpoch =
						writtenEpoch !== undefined ? writtenEpoch === storeMaskEpoch(mask) : this.#recordedHere.has(entry);
					if (writtenAtEpoch) pass.storedSame++;
				}
			}
			pass.walked++;
		}
		return `${persistedEntryText(masked, this.#blobs)}\n`;
	}

	/**
	 * Record that the session file (when `atSessionFile`) now holds the body
	 * serialized as `stamp`, `bytes` long. Only a body serialized from the live
	 * entry array moves the durable frontier; one that also carries every later
	 * change settles pending content and a latched failure. A body that landed
	 * at the session file ends a run of queued-conflict recoveries.
	 */
	#recordPublish(
		stamp: SessionBodyStamp,
		bytes: number,
		oversizedLines: ReadonlySet<string>,
		atSessionFile: boolean,
		writeToken: WholeWriteToken,
	): void {
		this.#expectedDiskSize = bytes;
		// A body the store holds: the path is this session's, and later writes are ordinary ones.
		if (atSessionFile) {
			this.#unpublishedFreshPath = undefined;
			this.#publishedHeaderRevision = stamp.headerRevision;
			this.#publishedBodyRevision = Math.max(this.#publishedBodyRevision, stamp.revision);
		}
		SessionManager.#storeAccepted(this.#storage, this);
		this.#oversizedLines = new Set(oversizedLines);
		// A queued recovery's own atomic publish lands here with no deferred confirmation after it: the run ends, so
		// recoveries spread over a session's life never add up to a contested move.
		if (atSessionFile) {
			this.#queuedConflictRecoveries = { journal: NO_JOURNAL, count: 0 };
			// The journal now holds this body, and this manager read it to write it. Only the in-place changes this
			// body carried are the journal's: one made while it was written is still this manager's own.
			for (const [id, { seq, line }] of writeToken.localChanges ?? []) {
				const current = this.#localEntryChanges.get(id);
				if (!current) continue;
				if (current.seq === seq) {
					this.#localEntryChanges.delete(id);
					this.#rebase([this.#index.get(id)]);
				} else if (current.seq > seq)
					this.#localEntryChanges.set(id, { ...current, before: JSON.parse(line) as SessionEntry });
			}
			this.#unreadJournal = undefined;
			if (writeToken.reconciledDebt && this.#forkDebts[0] === writeToken.reconciledDebt) this.#settleForkDebt();
			// The slot that landed holds the title standing when the body was serialized, whatever the entries did
			// since: it settles the title stores owed up to then (generations only grow, so no later decision).
			this.#titleStored(stamp.titleGeneration);
		}
		if (!atSessionFile || stamp.generation !== this.#entriesGeneration) {
			if (atSessionFile) {
				for (const entry of this.#entries) {
					const previous = this.#lineMaskEpochs.get(entry);
					const published = stamp.layout.maskEpochs.get(entry.id);
					if (previous !== undefined && published !== undefined && previous.epoch !== published) {
						SessionManager.storeMaskEpochRetainedLines++;
					}
				}
			}
			this.#durable = undefined;
			return;
		}
		const refreshProvenance = stamp.layout.complete && this.#canRefreshFromWriteToken(writeToken);
		let refreshedRev = this.#provenanceWholeRevision;
		if (refreshProvenance) {
			refreshedRev = ++writeToken.cell.nextRevision;
			writeToken.cell.wholeRevision = refreshedRev;
			writeToken.publishedRevision = refreshedRev;
			this.#provenanceWholeRevision = refreshedRev;
			this.#provenancePatchRevision = writeToken.patchRevisionAtStart;
			this.#provenanceInvalid = false;
			for (const patchToken of this.#ownActivePatchTokens) {
				if (
					!patchToken.settled &&
					patchToken.cell === writeToken.cell &&
					patchToken.revision <= writeToken.patchRevisionAtStart
				) {
					patchToken.refreshed = true;
				}
			}
			if (
				this.#relocationWriteToken &&
				!this.#relocationWriteToken.settled &&
				this.#relocationWriteToken.cell === writeToken.cell
			) {
				this.#relocationWriteToken.publishedRevision = refreshedRev;
			}
		}
		this.#storedLines = new Map(stamp.layout.lines);
		for (let index = 0; index < stamp.entryCount; index++) {
			const entry = this.#entries[index]!;
			const line = this.#storedLines.get(entry.id);
			if (line) rememberStoredSessionLine(entry, line);
			const inlineEdit = this.#pendingInlineEdits.get(entry);
			if (line && refreshProvenance && inlineEdit !== undefined && inlineEdit <= stamp.revision) {
				this.#pendingInlineEdits.delete(entry);
			}
			const maskEpoch = stamp.layout.maskEpochs.get(entry.id);
			if (maskEpoch !== undefined && refreshProvenance) {
				this.#lineMaskEpochs.set(entry, { epoch: maskEpoch, wholeRevision: refreshedRev });
				this.#untrustedEntries.delete(entry);
				const patchState = this.#journalProvenance.entryPatches.get(entry);
				if (patchState && patchState.revision <= writeToken.patchRevisionAtStart) {
					this.#acceptedEntryPatchRevisions.set(entry, patchState.revision);
				}
			}
			if (refreshProvenance && stamp.revision === this.#bodyRevision) this.#patchMasks.delete(entry);
			if (
				stamp.revision === this.#bodyRevision &&
				entry.type === "compaction" &&
				stamp.layout.resumes.has(entry.id)
			) {
				const resume = stamp.layout.resumes.get(entry.id);
				if (resume) {
					entry.resume = resume;
					if (refreshProvenance) {
						const built = this.#recordMaskEpochs.get(entry);
						if (built !== undefined) {
							this.#recordMaskEpochs.set(entry, { epoch: built.epoch, wholeRevision: refreshedRev });
						}
					}
				} else {
					delete entry.resume;
					this.#recordMaskEpochs.delete(entry);
					const policy = stamp.layout.maskPolicies.get(entry.id);
					if (policy) entry.resumeMaskPolicy = policy;
				}
			}
		}
		if (refreshProvenance && stamp.revision === this.#bodyRevision) {
			for (let index = stamp.entryCount; index < this.#entries.length; index++) {
				const entry = this.#entries[index]!;
				if (!this.#recordedHere.has(entry)) continue;
				const built = this.#recordMaskEpochs.get(entry);
				if (built !== undefined && built.pendingWholeToken === writeToken) {
					this.#recordMaskEpochs.set(entry, { epoch: built.epoch, wholeRevision: refreshedRev });
				}
			}
		}
		if (stamp.layout.resumes.size > 0) this.#loadRevision++;
		this.#durable = durableFrontier(stamp.generation, stamp.entryCount, bytes);
		const allEntries = stamp.entryCount === this.#entries.length;
		if (
			(allEntries || this.#owesLeaseFenceRewrite()) &&
			stamp.revision === this.#bodyRevision &&
			stamp.prefix === this.#titleSlotLine() + this.#lineFor(this.#header)
		) {
			this.#rewriteRequired = false;
			// The body edit has landed even if appends that raced it still need confirmation.
			if (allEntries) this.#clearDiskError();
		}
	}

	/** Whether storage has accepted every entry: the durable frontier covers the live entry array. */
	#allEntriesHandedToStorage(): boolean {
		const durable = this.#durable;
		return durable?.generation === this.#entriesGeneration && durable.issued === this.#entries.length;
	}

	/** Whether entries that belong in the session file have not all been handed to storage. */
	#hasUnsavedEntries(): boolean {
		return !this.#allEntriesHandedToStorage() && this.#shouldHaveSessionFile();
	}

	/**
	 * Verify a failed acknowledgement chunk by chunk: file bytes exactly, other
	 * storage by stored size and {@link snapshotFingerprint}, from its stored
	 * view, so stored bytes a title slot covers are compared too. A full rewrite
	 * or delete that races the read (`SessionReadConflictError`) is read again
	 * from its start through {@link retryRacedRead}, never as one whole-text
	 * read; the body is hashed once, before the first read.
	 */
	async #bodyMatchesStorage(sessionFile: string, body: SessionFileBody): Promise<boolean> {
		if (this.#storage instanceof FileSessionStorage) return fileMatchesLines(sessionFile, body.lines);
		const expected = sessionBodyDigest(body);
		return retryRacedRead(() => chunksMatchBody(storedTranscriptChunks(sessionFile, this.#storage), expected));
	}

	/**
	 * Confirm a publish the backend only queued. The manager's durability state
	 * (durable size, current-marking) advances only here, never at queue time:
	 * until the store confirms, the record still describes the last confirmed
	 * publish. A rejected publish is realigned with the size the store actually
	 * holds and latched; the durable frontier still describes the last
	 * confirmed body, so the next append extends that body.
	 *
	 * `onConfirm` runs only once the backend confirms the queued publish, and
	 * only while it is the latest (`generation`): a newer deferred publish owns
	 * the durability record then, and this body is no longer on the backend
	 * (rvEW). A deferred rewrite must neither record the replacement nor mark
	 * the manager current before then (hV-oB): an append racing the
	 * unconfirmed publish would otherwise take the hot path and land a bare
	 * append on a body the backend may still reject, inflating the CAS token
	 * past anything durable. A rewrite racing it queues nothing (see
	 * {@link #unconfirmedPublishPath}); `onConfirm` re-issues the transcript.
	 */
	#confirmDeferredPublish(
		sessionFile: string,
		generation: number,
		onConfirm: () => boolean | undefined,
		onSettle?: (succeeded: boolean) => void,
	): void {
		const confirmed = this.#storage.confirmWrites?.(sessionFile);
		this.#unconfirmedPublishPath = confirmed ? sessionFile : undefined;
		if (!confirmed) {
			onSettle?.(false);
			return;
		}
		this.#trackOwnWrite(confirmed, sessionFile);
		void confirmed
			.then(() => {
				if (generation !== this.#deferredPublishGen) {
					onSettle?.(false);
					return;
				}
				this.#unconfirmedPublishPath = undefined;
				this.#queuedConflictRecoveries = { journal: NO_JOURNAL, count: 0 };
				let refreshed = false;
				try {
					refreshed = onConfirm() === true;
				} finally {
					onSettle?.(refreshed);
				}
			})
			.catch(err => {
				onSettle?.(false);
				// The loss already moved this session and republished it, or stopped it (see #onSessionClaimLost),
				// unless the session was sealed (see #noteDiskFailure).
				if (err instanceof SessionLeaseLostError) {
					if (generation === this.#deferredPublishGen) this.#unconfirmedPublishPath = undefined;
					this.#noteDiskFailure(err);
					return;
				}
				// A publish for a session this manager has since left describes
				// none of the current session's state; it is only reported.
				if (sessionFile === this.#sessionFile) {
					if (generation === this.#deferredPublishGen) this.#unconfirmedPublishPath = undefined;
					// Another session's transcript is at the path this session started fresh at: it goes on in a
					// sibling, which it publishes whole, and never writes the path it was given.
					if (this.#moveOffUnpublishedFresh(err)) {
						this.#fileIsCurrent = false;
						this.#rewriteRequired = true;
						if (this.#released) this.#closeOwesPublish = true;
						else this.#queueWholeRewrite();
						return;
					}
					// Another writer changed the file: recover as a write-time conflict does.
					if (generation === this.#deferredPublishGen && this.#recoverQueuedConflict(err, sessionFile)) return;
					this.#fileIsCurrent = false;
					// Nothing of this session is stored at a path it started fresh at, whatever the view says: its
					// next write states that the path must hold nothing, as its first did.
					if (this.#unpublishedFreshPath === sessionFile) this.#expectedDiskSize = null;
					else {
						try {
							this.#expectedDiskSize = this.#storage.existsSync(sessionFile)
								? this.#storage.statSync(sessionFile).size
								: null;
						} catch {
							// Backend unreadable: leave the record for the next write to re-establish.
						}
					}
				}
				this.#noteDiskFailure(err);
			});
	}

	#titleSlotLine(mask = this.storeMask()): string {
		return serializeTitleSlot(
			maskTitleUpdate(
				{
					title: this.#sessionName,
					source: this.#titleSource,
					updatedAt: this.#titleUpdatedAt || this.#header.timestamp,
				},
				mask,
			),
		);
	}

	/**
	 * Serialize the whole file lazily, retaining only one JSONL record at a time. Throws
	 * {@link SessionHistoryNotLoadedError} while the entries before the newest compaction's cut of a
	 * session read from it on are not loaded: the body would leave them out.
	 */
	#serializeBody(writeToken?: WholeWriteToken): SessionFileBody {
		this.#assertHistoryLoaded("write the session file whole");
		// Lines below empty patch and prune records. Retain their invalidations in the same body.
		this.#invalidateCompactions(new Set());
		const mask = this.storeMask();
		if (writeToken) {
			writeToken.bodyEpoch = storeMaskEpoch(mask);
			writeToken.localChanges = new Map();
			writeToken.reconciledDebt = this.#forkTakenIn ? this.#forkDebts[0] : undefined;
		}
		const titleLine = this.#titleSlotLine(mask);
		const headerLine = this.#lineFor(this.#header, mask);
		const entries = this.#entries;
		const entryCount = entries.length;
		const spendCost = this.#spendThrough(entryCount);
		const manager = this;
		const maskPass = { walked: 0, same: 0, storedSame: 0 };
		const layout: SessionLineLayout = {
			lines: new Map(),
			maskEpochs: new Map(),
			resumes: new Map(),
			maskPolicies: new Map(),
			complete: true,
			maskPass,
		};
		let bytes = 0;
		let oversizedLines = new Set<string>();
		const lines: Iterable<string> = {
			*[Symbol.iterator]() {
				bytes = 0;
				oversizedLines = new Set();
				layout.lines.clear();
				writeToken?.localChanges?.clear();
				layout.maskEpochs.clear();
				layout.resumes.clear();
				maskPass.walked = 0;
				maskPass.same = 0;
				maskPass.storedSame = 0;
				let bytesSinceGc = 0;
				for (const line of [titleLine, headerLine]) {
					const lineBytes = Buffer.byteLength(line, "utf8");
					bytes += lineBytes;
					bytesSinceGc += lineBytes;
					yield line;
				}
				for (let index = 0; index < entryCount; index++) {
					const entry = entries[index]!;
					const line = manager.#lineFor(entry, mask, true, layout, bytes, writeToken);
					const change = manager.#localEntryChanges.get(entry.id);
					if (change) writeToken?.localChanges?.set(entry.id, { seq: change.seq, line });
					const lineBytes = Buffer.byteLength(line, "utf8");
					layout.lines.set(entry.id, withLineDigest({ start: bytes, bytes: lineBytes }, line));
					bytes += lineBytes;
					if (lineBytes > TRANSCRIPT_READ_CAP) oversizedLines.add(entry.id);
					bytesSinceGc += lineBytes;
					yield line;
					if (bytesSinceGc >= 64 * 1024 * 1024) {
						Bun.gc(false);
						bytesSinceGc = 0;
					}
				}
			},
		};
		const stamp: SessionBodyStamp = {
			generation: this.#entriesGeneration,
			entryCount,
			revision: this.#bodyRevision,
			headerRevision: this.#headerRevision,
			prefix: titleLine + headerLine,
			titleGeneration: this.#titleOwedGeneration,
			layout,
		};
		return {
			lines,
			get bytes() {
				return bytes;
			},
			get oversizedLines() {
				return oversizedLines;
			},
			stamp,
			spendCost,
		};
	}

	#historyContainsAssistantMessage(): boolean {
		return this.#entries.some(isAssistantEntry);
	}

	#shouldHaveSessionFile(): boolean {
		return this.#forceFileCreation || this.#fileIsCurrent || this.#historyContainsAssistantMessage();
	}

	/**
	 * Live path for concurrent completed appends during {@link moveTo}: `null`
	 * outside one, and `undefined` while no path is confirmed, when the entries
	 * wait in memory for the move to settle. Once the journal's rename has
	 * landed (phase `"dest"`) it is the destination, whoever writes the source
	 * path since. On a store whose rename never replaces (`renameNoReplace`,
	 * the indexed stores) the phase alone decides: the source until the rename
	 * starts, and no path while it runs. That store's index already shows the
	 * rename as landed (source gone, destination present) while its backend can
	 * still refuse it, because a peer wrote the destination; a write to either
	 * path queued then lands after the rename, onto a destination the move does
	 * not have or a source it vacated. Before moveTo settles, it stores the
	 * waiting entries at the destination after success or at the source after
	 * refusal or successful rollback. File storage answers existence from the
	 * filesystem: there the source stays the live path while it exists and a
	 * cross-device copy runs, an existing path
	 * is written otherwise, and its rename replaces what it moves onto, so
	 * writes go to an existing destination there. While that copy is published
	 * (`publishing`: its last check against the source, the link at the
	 * destination and the source's removal, each awaited) there is no live
	 * path either: a write to the source then would go with the name the
	 * removal takes away, and the destination is not this manager's until the
	 * removal lands. Those entries wait for the move to settle, as they do on
	 * an indexed store; a synchronous flush meanwhile reports them as
	 * {@link SessionEntriesHeldByMoveError} instead of claiming them durable.
	 */
	#liveRelocationWritePath(): string | null | undefined {
		const relocating = this.#sessionFileRelocating;
		if (!relocating) return null;
		if (relocating.phase === "dest") return relocating.dest;
		if (this.#storage.renameNoReplace) return relocating.phase === "source" ? relocating.source : undefined;
		if (relocating.publishing) return undefined;
		if (relocating.copying && this.#storage.existsSync(relocating.source)) return relocating.source;
		if (this.#storage.existsSync(relocating.dest)) return relocating.dest;
		if (this.#storage.existsSync(relocating.source)) return relocating.source;
		// Rename in flight with neither path visible (rare cross-device edge):
		// fall back to destination so we do not recreate a vacated source.
		return relocating.dest;
	}

	/**
	 * Synchronously rewrite the whole file (header + entries) and keep no open
	 * writer; the next append re-opens one. `writeTextSync` returns with the
	 * bytes in the kernel page cache, so the file is software-crash durable.
	 *
	 * During {@link moveTo}, writes to the live relocation path (source pre-
	 * rename, destination post-rename) rather than always `#sessionFile`, so
	 * concurrent completed entries are durable without recreating a vacated
	 * source, and writes nothing while a refusing rename is unconfirmed.
	 *
	 * A session read from its newest compaction's cut on has no whole body until
	 * the entries before the cut are read, which awaits: its rewrite goes to
	 * {@link #rewriteWithHistory} instead, which reads them first and moves off a
	 * file another writer owns only then. Under `OMP_SESSION_EXCLUSIVE=1` such a
	 * session that another writer owns stops here at once, which needs no read.
	 */
	#rewriteSynchronously(): void {
		if (this.#released) return;
		if (!this.#persist || !this.#shouldHaveSessionFile()) return;
		if (this.#deferRewriteForPendingDrop()) return;
		const livePath = this.#liveRelocationWritePath();
		if (livePath === undefined) return;
		let targetPath = livePath ?? this.#sessionFile;
		if (!targetPath) return;
		// This manager's own publish of the path is still unconfirmed: its
		// confirmation re-issues the transcript (see #unconfirmedPublishPath).
		if (targetPath === this.#unconfirmedPublishPath) return;

		// A subagent transcript whose parent's lease it cannot hold publishes under the parent's sibling, once it exists.
		if (this.#holdForParentMove()) return;
		// The claim's check of a read adopted with no claim held comes first: the rewrite waits for it
		// (#waitsForClaimRecheck).
		if (targetPath === this.#sessionFile && this.#waitsForClaimRecheck(targetPath, "rewrite")) {
			this.#fileIsCurrent = false;
			this.#rewriteRequired = true;
			return;
		}
		if (this.#history && !(isSessionExclusive() && this.#sessionOwnedElsewhere())) {
			this.#rewriteWithHistory();
			return;
		}
		try {
			if (this.#sessionOwnedElsewhere()) {
				const sibling = this.#leaveJournal("open-elsewhere", {}, undefined, { mechanism: "sync-rewrite" });
				// A session that stops instead writes nothing more, at its old path least of all.
				if (!sibling) return;
				targetPath = sibling;
			}
			// A recovery could not read this journal: read it before stating a size again, or another writer's body of
			// the same size would pass the store's check and be overwritten (see #takeInJournalSync).
			if (this.#journalUnread(targetPath)) {
				// A store that publishes later reads nothing synchronously: the whole rewrite reads the journal there.
				const read = this.#storage.defersSyncPublish ? undefined : this.#takeInJournalSync(targetPath, false);
				if (!read) {
					this.#fileIsCurrent = false;
					this.#rewriteRequired = true;
					if (this.#storage.defersSyncPublish) this.#queueWholeRewrite();
					else this.#noteDiskFailure(this.#unreadJournalFailure(targetPath));
					return;
				}
				targetPath = read;
			}
			// A key-indexed store that has not loaded the target's directory: the entries wait for its load.
			if (this.#waitsForScope(targetPath)) {
				this.#fileIsCurrent = false;
				this.#rewriteRequired = true;
				return;
			}
			// A queued synchronous publish has no source-read step after confirmation.
			if (this.#storage.defersSyncPublish && targetPath === this.#sessionFile && this.#owesForkReconcile()) {
				// An atomic rewrite in flight serialized its body for the journal it started on, which this session may
				// have left since (a lease lost mid-write). As the synchronous publish this stands in for does, move the
				// disk epoch, so that pass's commit guard ends it, and queue a new whole rewrite, which runs after that
				// pass settles: the pending one ends with that pass and publishes nothing here.
				if (this.#atomicRewriteFenceEpoch !== null) {
					this.#diskEpoch++;
					this.#pendingWholeRewrite = undefined;
				}
				this.#queueWholeRewrite();
				return;
			}
			let writeToken = this.#beginWholeWrite();
			let published = false;
			let deferred = false;
			try {
				let body = this.#serializeBody(writeToken);
				// This manager's own atomic publish in flight: the store's index already holds its body.
				const atomicInFlight = this.#atomicRewriteFenceEpoch !== null;
				this.#diskEpoch++;
				this.#diskTail = Promise.resolve();
				this.#closeWriterEventually();
				for (let recoveries = 0; ; recoveries++) {
					try {
						const options = {
							expectedSize: this.#expectedDiskSize,
							sessionId: this.#sessionId,
							spendCost: body.spendCost,
						};
						if (this.#storage.writeLinesSync) this.#storage.writeLinesSync(targetPath, body.lines, options);
						else this.#storage.writeTextSync(targetPath, Array.from(body.lines).join(""), options);
						break;
					} catch (err) {
						const retryPath = this.#recoverFromWriteConflictSync(err, recoveries);
						if (retryPath) {
							targetPath = retryPath;
							this.#settleWholeWrite(writeToken, false);
							writeToken = this.#beginWholeWrite();
							body = this.#serializeBody(writeToken);
							continue;
						}
						// A store that publishes later reads nothing synchronously: its recovery reads the
						// stored size again before any write states one, so the refused size is never stated again.
						if (!atomicInFlight && this.#recoverQueuedConflict(err, targetPath)) return;
						throw err;
					}
				}
				if (this.#storage.defersSyncPublish) {
					this.#fileIsCurrent = false;
					this.#rewriteRequired = true;
					// The publish is only queued: record nothing until the backend
					// confirms (hV-oB). A racing rewrite still carries the last
					// confirmed token, so the store's queue-time size check fail-fasts
					// it instead of queueing a second provisional publish behind the
					// unconfirmed one; a racing append finds the store's size past the
					// durable frontier and takes the same path. The success handler
					// below is the single place the replacement becomes durable state.
					// A manager current on the previous body (a branch from a flushed
					// session) must stop being current too, or racing appends take
					// the hot path onto the queued body.
					this.#fileIsCurrent = false;
					const generation = ++this.#deferredPublishGen;
					const { bytes, oversizedLines, stamp } = body;
					const deferredToken = writeToken;
					this.#confirmDeferredPublish(
						targetPath,
						generation,
						() => {
							// The manager switched to another session since: this body
							// says nothing about the current session's file.
							if (targetPath !== this.#sessionFile && !this.#sessionFileRelocating) return false;
							this.#recordPublish(stamp, bytes, oversizedLines, targetPath === this.#sessionFile, deferredToken);
							if (targetPath !== this.#sessionFile) return false;
							this.#fileIsCurrent = true;
							this.#materializeBreadcrumb();
							this.#hasTitleSlot = true;
							// Settle the active write BEFORE any trailing append runs so the trailing append sees activeWholeWrites === 0.
							this.#settleWholeWrite(deferredToken, true);
							// Entries that raced the unconfirmed publish follow it as one append (rvEW).
							// A sealed manager leaves that write to close().
							if (this.#hasUnsavedEntries()) {
								if (this.#released) this.#closeOwesPublish = true;
								else this.#appendToCurrentSessionFile();
							}
							return true;
						},
						succeeded => this.#settleWholeWrite(deferredToken, succeeded),
					);
					deferred = true;
					return;
				}
				this.#recordPublish(
					body.stamp,
					body.bytes,
					body.oversizedLines,
					targetPath === this.#sessionFile,
					writeToken,
				);
				published = true;
				// This body is the fork; the journal this session left is read now (see #leaveJournal). A read that
				// took records in, a debt still owed because an earlier reconcile's republish has not landed, and the
				// one retry a failed read asks for each need one more whole rewrite.
				if (this.#owesForkReconcile() && targetPath === this.#sessionFile) {
					if (this.#reconcileForkSync() || this.#forkTakenIn) {
						this.#fileIsCurrent = false;
						this.#rewriteRequired = true;
						this.#queueWholeRewrite();
					}
				}
				// Only mark the manager current when writing the active session path.
				// Mid-move writes update the live relocation path; `#sessionFile` is
				// still the pre-repoint source until moveTo repoints it.
				if (!this.#sessionFileRelocating || targetPath === this.#sessionFile) {
					this.#fileIsCurrent = true;
					this.#materializeBreadcrumb();
					this.#hasTitleSlot = true;
				} else {
					// Destination body is current on disk; in-memory still needs a
					// header-cwd rewrite after repoint, but entries are durable.
					this.#fileIsCurrent = false;
					this.#rewriteRequired = true;
					this.#hasTitleSlot = true;
				}
			} finally {
				if (!deferred) this.#settleWholeWrite(writeToken, published);
			}
		} catch (err) {
			// The durable frontier still describes the file, so a later append
			// restores whatever this rewrite carried without republishing.
			this.#noteDiskFailure(err);
		}
	}

	/**
	 * The whole rewrite a synchronous write owes a session read from its newest compaction's cut on
	 * ({@link #rewriteSynchronously}): {@link #rewriteAtomically}, which reads the entries before the cut first, then
	 * publishes, and moves off a file another writer owns only after that read. Such a file is recorded as owed the move
	 * first ({@link #moveOffOwed}), so nothing writes it meanwhile. A write made meanwhile joins the rewrite in flight;
	 * its entry waits in memory until the rewrite lands, which publishes it or appends it after. A read or publish that
	 * fails is latched for flush and close to report, with the id, the file and the entries unchanged, and the next
	 * write tries again. A seal during the read keeps the rewrite from publishing; close publishes an owed move then.
	 */
	#rewriteWithHistory(): void {
		this.#fileIsCurrent = false;
		this.#rewriteRequired = true;
		const sessionFile = this.#sessionFile;
		if (sessionFile && !this.#owesMoveOff() && this.#sessionOwnedElsewhere()) {
			this.#moveOffOwed = { file: sessionFile, sessionId: this.#sessionId };
		}
		// Nothing more goes through a writer of a file the session moves off, as the move would close it.
		if (this.#owesMoveOff()) this.#closeWriterEventually();
		this.#queueWholeRewrite();
	}

	#queueWholeRewrite(): void {
		if (this.#pendingWholeRewrite) return;
		// Nor before the claim's check of a read adopted with no claim held, whose end writes what waits for it: the
		// check can read the session again, which waits for the rewrite queued here (#waitsForClaimRecheck).
		if (this.#sessionFile && this.#waitsForClaimRecheck(this.#sessionFile, "rewrite")) {
			this.#fileIsCurrent = false;
			this.#rewriteRequired = true;
			return;
		}
		const rewrite: Promise<void> = this.#rewriteAtomically()
			.catch((error: unknown) => {
				this.#noteDiskFailure(error);
			})
			.finally(() => {
				if (this.#pendingWholeRewrite === rewrite) this.#pendingWholeRewrite = undefined;
			});
		this.#pendingWholeRewrite = rewrite;
	}

	/**
	 * Rewrite the whole file atomically (temp-write + rename, EPERM-safe) on the
	 * disk chain. The body is serialized after the writer is closed. The fence
	 * is enabled BEFORE `#closeWriterHandle()` and stays active until the last
	 * atomic publish returns, so a sync append landing in the close-yield window
	 * cannot open a fresh writer that the pending replacement would then detach
	 * from the current JSONL path. A `commitGuard` also prevents a superseding
	 * synchronous rewrite from being overwritten by the stale body serialized
	 * before it ran. `queuedRecovery` marks the publish of a queued write's
	 * conflict recovery (see {@link #recoverQueuedConflict}), whose own
	 * conflicts recover the same way. Any other rewrite starts only once a
	 * recovery in flight has read the stored size again, and on a store that
	 * recovers queued conflicts hands its own refusal to that recovery and
	 * settles with it, rejecting when it did not publish; elsewhere a rewrite
	 * that meets a file changed on a deferring store rejects.
	 */
	async #rewriteAtomically(queuedRecovery = false): Promise<void> {
		if (!this.#persist || !this.#sessionFile) return;
		if (this.#released) return;
		// The body is the whole file: the entries before the newest compaction's cut of a session read from it on are
		// read first, or the body's serialization refuses (SessionHistoryNotLoadedError).
		if (this.#history) await this.loadHistory();
		// A publish now would state the size the recovery is reading again.
		if (!queuedRecovery && this.#queuedConflictRecovery) await this.#queuedConflictRecovery;
		// Nor before the claim's check of a read adopted with no claim held, which can read the session again.
		const waiter = this.#pendingWholeRewrite ? "rewrite" : "write";
		if (!queuedRecovery && this.#sessionFile && this.#waitsForClaimRecheck(this.#sessionFile, waiter)) {
			// A queued rewrite is what the check's read waits for: it gives way, and the check's end rewrites.
			if (this.#pendingWholeRewrite) {
				this.#fileIsCurrent = false;
				this.#rewriteRequired = true;
				return;
			}
			await this.#claimRecheckSettled();
		}

		const startEpoch = this.#diskEpoch;
		const outcome: FencedRewriteOutcome =
			(await this.#trackOwnWrite(
				this.#scheduleDiskWork(
					async () => {
						const rewrite = await this.#runFencedAtomicRewrite(startEpoch, queuedRecovery);
						if (rewrite === "published") {
							this.#fileIsCurrent = true;
							this.#materializeBreadcrumb();
							this.#hasTitleSlot = true;
						}
						return rewrite;
					},
					{ epoch: startEpoch },
				),
				this.#sessionFile,
			)) ?? "skipped";
		switch (outcome) {
			case "published":
				// Entries recorded while it published follow it as one append (see #appendToCurrentSessionFile).
				if (!this.#released && this.#hasUnsavedEntries()) this.#appendToCurrentSessionFile();
				return;
			case "handedOver":
				await this.#queuedConflictRecovery;
				if (this.#rewriteRequired && this.#diskFailure) throw this.#diskFailure;
				return;
			case "skipped":
				return;
		}
	}

	/**
	 * The first write of a new session file (a subagent's transcript, a seance
	 * fork). A store that refuses it, or a SQL store whose database or client
	 * fails it ({@link isSqlStoreError}: an ended connection, SQLSTATE 25P03,
	 * any server error), leaves the session as a failed append does: the
	 * failure is latched and reported (see {@link #noteDiskFailure}), the
	 * entries stay in memory, and a later write sends them (this session's next
	 * append, or, after a refusal, a write another session lands on the same
	 * store, see {@link #storeAccepted}). So such a failure never ends the
	 * session's start: a subagent whose first transcript write failed runs,
	 * and is told its writes failed. One attempt, no wait. A fault in who
	 * writes (a write conflict, a held publish lock, a lost lease; see
	 * {@link isWriterFault}) and any other error (a file system's `ENOTDIR`,
	 * say) reject, as before. Resolves to whether the write landed.
	 */
	async #writeNewSessionFile(): Promise<boolean> {
		this.#forceFileCreation = true;
		try {
			await this.#rewriteAtomically();
			return true;
		} catch (error) {
			if (isWriterFault(error) || !(isSessionStoreWriteRefusal(error) || isSqlStoreError(error))) throw error;
			this.#rewriteRequired = true;
			return false;
		}
	}

	/**
	 * Fenced atomic-rewrite loop behind `#rewriteAtomically`. Holds
	 * `#atomicRewriteActive` across
	 * the writer close and the full-file replace, and loops on
	 * `#atomicRewriteDirty` so any fenced append that lands during the rewrite
	 * is captured before the task resolves. Skips (`skipped`) when the disk
	 * epoch moved so callers skip current-marking updates; a body that landed
	 * before that change still advances the durable byte record after
	 * readback. If seal overtook the reply, a confirmed current body also
	 * clears its own fresh breadcrumb without replacing a newer pointer.
	 * A refusal handed to queued-conflict recovery is `handedOver`, not
	 * thrown: the caller settles with that recovery.
	 */
	async #runFencedAtomicRewrite(epoch: number, queuedRecovery: boolean): Promise<FencedRewriteOutcome> {
		if (this.#released) return "skipped";
		if (this.#deferRewriteForPendingDrop()) return "skipped";
		this.#atomicRewriteFenceEpoch = epoch;
		let recoveries = 0;
		try {
			do {
				this.#atomicRewriteDirty = false;
				await this.#closeWriterHandle();
				// This manager's own publish of the file is still unconfirmed:
				// its confirmation settles #expectedDiskSize (or re-issues, which
				// moves the epoch and supersedes this rewrite below).
				const unconfirmed = this.#unconfirmedPublishPath;
				if (unconfirmed !== undefined && unconfirmed === this.#sessionFile) {
					await this.#storage.confirmWrites?.(unconfirmed).catch(() => undefined);
				}
				if (this.#holdForParentMove()) return "skipped";
				// The fence refuses before a move off another writer's file changes the id and the file.
				this.#assertHistoryLoaded("write the session file whole");
				if (
					this.#sessionOwnedElsewhere() &&
					!this.#leaveJournal("open-elsewhere", {}, undefined, { mechanism: "atomic-rewrite" })
				)
					return "skipped";
				const sessionFile = this.#sessionFile;
				if (!sessionFile) return "skipped";
				if (this.#diskEpoch !== epoch) return "skipped";
				const batch = this.#atomicEntryBatch;
				const withheldWrite = batch?.withheldWrite;
				const withheldDestination = withheldWrite?.destination;
				if (withheldDestination && withheldDestination.path !== sessionFile)
					throw new WithheldDestinationChangedError();
				// A recovery could not read this journal: read it before stating a size again (see #takeInJournalSync).
				if (this.#journalUnread(sessionFile)) {
					const read = await this.#takeInJournal(sessionFile, false, epoch);
					if (!read) {
						this.#rewriteRequired = true;
						throw this.#unreadJournalFailure(sessionFile);
					}
					if (this.#diskEpoch !== epoch) return "skipped";
					// The read moved the session off: the next pass writes the sibling it went on in. A read that
					// found the journal gone leaves it marked and states that it expects no file, which the store
					// checks, so this pass writes it rather than reading it again.
					if (read !== sessionFile) {
						this.#atomicRewriteDirty = true;
						continue;
					}
				}
				const writeToken = this.#beginWholeWrite();
				let published = false;
				try {
					const body = this.#serializeBody(writeToken);
					const options = {
						expectedSize: withheldDestination?.size ?? this.#expectedDiskSize,
						expectedBody: withheldDestination?.fingerprint,
						expectedAncestors: withheldWrite?.source ? [withheldWrite.source] : undefined,
						sessionId: this.#sessionId,
						commitGuard: () => !this.#released && this.#diskEpoch === epoch,
						spendCost: body.spendCost,
					};
					try {
						await (this.#storage.writeLinesAtomic
							? this.#storage.writeLinesAtomic(sessionFile, body.lines, options)
							: this.#storage.writeTextAtomic(sessionFile, Array.from(body.lines).join(""), options));
					} catch (error) {
						if (withheldDestination && error instanceof SessionWriteConflictError) {
							throw new WithheldDestinationChangedError(undefined, { cause: error });
						}
						// Another holder took the session over: the next pass publishes
						// the whole transcript in the sibling it moves to; a session
						// that stops instead publishes nothing more.
						if (error instanceof SessionLeaseLostError && this.#followParentMove()) throw error;
						if (error instanceof SessionLeaseLostError && isSessionExclusive()) {
							this.#leaveJournal("open-elsewhere", { why: "another omp process took its lease over" });
							throw error;
						}
						const claimLost = error instanceof SessionLeaseLostError;
						if (
							(claimLost && recoveries < MAX_WRITE_CONFLICT_RECOVERIES) ||
							(await this.#recoverFromWriteConflict(error, recoveries, queuedRecovery))
						) {
							recoveries++;
							// Publish the whole transcript against what the recovery found on the next pass.
							this.#atomicRewriteDirty = true;
							continue;
						}
						// A store that recovers queued conflicts reads the stored size again in its recovery,
						// which publishes this transcript: a size the store refused published nothing to read back.
						if (!queuedRecovery && this.#recoverQueuedConflict(error, sessionFile)) return "handedOver";
						let landed = false;
						try {
							landed = await this.#bodyMatchesStorage(sessionFile, body);
						} catch {
							// Preserve the publish error when durable state cannot be read back.
						}
						if (!landed) throw error;
						// A body proven durable despite its failed acknowledgement has published, except while an
						// atomic entry batch is open: the body carries the batch's uncommitted entries, so the
						// batch must still see the failure and roll them back. Recording the landed size lets the
						// rollback's repair replace that body instead of adopting the staged entries back as
						// another writer's.
						if (this.#atomicEntryBatch) {
							this.#expectedDiskSize = body.bytes;
							this.#oversizedLines = new Set(body.oversizedLines);
							this.#durable = undefined;
							throw error;
						}
					}
					if (this.#diskEpoch !== epoch) {
						try {
							if (await this.#bodyMatchesStorage(sessionFile, body)) {
								this.#recordPublish(body.stamp, body.bytes, body.oversizedLines, true, writeToken);
								if (
									this.#released &&
									sessionFile === this.#sessionFile &&
									this.#allEntriesHandedToStorage() &&
									!this.#rewriteRequired
								) {
									this.#materializeOwnFreshBreadcrumb();
								}
								published = true;
							}
						} catch {
							// A superseding rewrite owns the durability record when its body cannot be read back.
						}
						return "skipped";
					}
					this.#recordPublish(body.stamp, body.bytes, body.oversizedLines, true, writeToken);
					if (batch) batch.withheldWrite = undefined;
					published = true;
				} finally {
					this.#settleWholeWrite(writeToken, published);
				}
				// This body is the fork: a read of the journal this session left, started now, sees every record
				// committed to it before this body landed. What it finds goes in the next pass of this loop; a
				// reconcile already taken in but not yet durable needs one more pass to land its body, and a read
				// that failed takes its one retry in a pass of its own.
				if (published && this.#owesForkReconcile()) {
					if ((await this.#reconcileFork()) || this.#forkTakenIn) {
						this.#rewriteRequired = true;
						this.#atomicRewriteDirty = true;
					}
				}
			} while (this.#atomicRewriteDirty);
			return "published";
		} finally {
			// Only relinquish the fence if we still own it. A superseding
			// synchronous rewrite (`flushSync` → `#rewriteSynchronously`) may
			// have reset `#diskTail`, scheduled a fresh atomic task at the new
			// epoch, and that task may have taken ownership of the fence while
			// this stale rewrite was still awaiting storage. Clearing it here
			// unconditionally would strand appends during the newer publish.
			if (this.#atomicRewriteFenceEpoch === epoch) this.#atomicRewriteFenceEpoch = null;
		}
	}

	#appendToSessionFile(entry: SessionEntry): void {
		if (this.#released || !this.#persist || !this.#sessionFile) return;
		// The delete of this file is running: the entry stays past the frontier.
		if (this.#pendingDropOfSessionFile()) return;
		if (this.#atomicEntryBatch) {
			this.#fileIsCurrent = false;
			this.#rewriteRequired = true;
			this.#atomicRewriteDirty = true;
			return;
		}

		// Lazy gate: a brand-new session is not written until it has an assistant
		// message (or someone forced creation), so sessions that never produce
		// output never create a file.
		if (!this.#shouldHaveSessionFile()) {
			this.#fileIsCurrent = false;
			return;
		}

		// The first durable entry after draft consumption races the old manager's
		// close-time GC. Serialize that one transition with the GC; once any
		// durable entry exists, later appends cannot satisfy its delete predicate.
		if (
			this.#storage.withSessionFileLockSync &&
			this.#draftOnlySessionCleanupArmed &&
			!isDraftOnlyMetadataEntry(entry) &&
			this.#entries.every(candidate => candidate === entry || isDraftOnlyMetadataEntry(candidate))
		) {
			try {
				this.#storage.withSessionFileLockSync(this.#sessionFile, () => this.#appendToCurrentSessionFile());
			} catch (err) {
				this.#noteDiskFailure(err);
			}
			return;
		}
		this.#appendToCurrentSessionFile();
	}

	/**
	 * Bring the session file up to date with `#entries`. When it still holds
	 * exactly what the durable frontier records, append every entry past the
	 * frontier as one write: usually the entry just recorded, after a failure
	 * also the ones that missed the file, so no successor lands before its
	 * parent. Anything else republishes the whole journal. Never throws: the
	 * core turn loop calls it without try/catch, and a failure is reported and
	 * retried by the next append.
	 */
	#appendToCurrentSessionFile(): void {
		if (this.#pendingDropOfSessionFile()) return;
		// Atomic replacement / move window: do not open a fresh append writer that
		// a Windows EPERM replace could detach from the current JSONL path.
		// - moveTo: write a full body to the live relocation path (source pre-
		//   rename, destination post-rename) so completed entries are durable
		//   without recreating a vacated source. While a refusing rename is
		//   unconfirmed there is none: the entry waits for the move to settle.
		// - in-place atomic fence: supersede the pending publish with a
		//   synchronous full-body rewrite; bumping `#diskEpoch` abandons the
		//   in-flight atomic via its `commitGuard`. Not on a store that
		//   publishes later: its index already holds the in-flight body, so a
		//   synchronous rewrite checked against the size before it is refused.
		//   There the entry waits: it follows the rewrite as one append once
		//   the rewrite lands, and a repair publishes again with it.
		if (this.#sessionFileRelocating) {
			this.#rewriteSynchronously();
			return;
		}
		if (this.#atomicRewriteFenceEpoch !== null && this.#atomicRewriteFenceEpoch === this.#diskEpoch) {
			// The sibling body already landed. Let the source read finish before publishing
			// entries recorded during it, so a synchronous rewrite cannot settle its debt first.
			if (this.#forkReadInFlight) {
				this.#atomicRewriteDirty = true;
				return;
			}
			if (this.#storage.defersSyncPublish) {
				if (this.#authoritativeRepair) this.#atomicRewriteDirty = true;
				return;
			}
			this.#atomicRewriteDirty = true;
			this.#rewriteSynchronously();
			return;
		}
		// The size check and the writer read the store's view of the file: wait for its directory to load.
		if (this.#sessionFile && this.#waitsForScope(this.#sessionFile)) {
			this.#fileIsCurrent = false;
			return;
		}
		// Nor before the check the claim owes a read adopted with no claim held: the entries wait for it, and its end
		// writes them on what the store holds (#waitsForClaimRecheck).
		if (this.#sessionFile && this.#waitsForClaimRecheck(this.#sessionFile)) {
			this.#fileIsCurrent = false;
			return;
		}
		// The pending rewrite's post-publish call must be able to send entries that raced it.
		if (!this.#pendingWholeRewrite && !this.#queuedConflictRecovery && this.#owesLeaseFenceRewrite()) {
			this.#queueWholeRewrite();
			return;
		}
		// Nor past a frontier whose read did not tell its line end, before that byte is read (#waitsForLineEnd).
		if (this.#sessionFile && this.#waitsForLineEnd(this.#sessionFile)) {
			this.#fileIsCurrent = false;
			return;
		}
		// Not written yet, a structural change, another live owner, or bytes
		// this manager cannot account for (a publish not yet confirmed, another
		// writer) → rewrite the whole file synchronously, unless a recovery of a
		// refused write is reading the stored size again: a rewrite now would
		// state the refused size, and the recovery's publish carries this entry.
		const durable = this.#frontierMatchingSessionFile();
		if (!durable) {
			if (this.#queuedConflictRecovery) return;
			this.#rewriteSynchronously();
			return;
		}
		this.#appendTailPastFrontier(durable);
	}

	/**
	 * Whether an append to `file` waits for the read of the byte before the frontier a read measured
	 * ({@link DurableFrontier.readEnd}). Another writer (an older build, another tool) can leave the last record whole
	 * but without its line end: the next append then writes that line end first ({@link #appendTailPastFrontier}),
	 * where it would otherwise join its first record to that line. Each load's read tells whether its last byte is a
	 * line end ({@link SessionFileVisit.endsWithLineEnd}), so nothing is read here after it. Only a frontier a read
	 * left that did not tell is read here: a storage that reads a range synchronously (file, memory) reads the byte at
	 * once, and nothing waits; on any other (SQL, Redis) the entries wait in memory for the read, as for a load of the
	 * session's key ({@link #scopeLoad}), and its end writes them. A byte that cannot be read counts as no line end: a
	 * blank line costs nothing, a joined record costs both records. Nothing is read where the store holds another
	 * size: what another writer appended ends the session then, and its take-in checks its line ends
	 * ({@link #adoptEntriesAppendedPastFrontier}).
	 */
	#waitsForLineEnd(file: string): boolean {
		const durable = this.#durable;
		const read = durable?.readEnd;
		if (!durable || !read || read.lineEnd !== undefined || read.size !== durable.issuedSize) return false;
		if (durable.generation !== this.#entriesGeneration) return false;
		if (this.#scopeLoad) return true;
		const storage = this.#storage;
		try {
			if (storage.statSync(file).size !== read.size) return false;
		} catch {
			read.lineEnd = false;
			return false;
		}
		if (storage.readTextRangeSync) {
			try {
				read.lineEnd = storage.readTextRangeSync(file, read.size - 1, read.size) === "\n";
			} catch {
				read.lineEnd = false;
			}
			return false;
		}
		const load: Promise<void> = (async () => {
			try {
				if (storage.readBytesRange) return (await storage.readBytesRange(file, read.size - 1, 1))[0] === 0x0a;
				return (await storage.readTextSlices(file, 0, 1))[1] === "\n";
			} catch {
				return false;
			}
		})().then(lineEnd => {
			read.lineEnd = lineEnd;
			if (this.#scopeLoad === load) this.#scopeLoad = undefined;
			// What waited for the read lands now.
			if (!this.#hasUnsavedEntries() && !this.#owesLeaseFenceRewrite()) return;
			if (this.#released) this.#closeOwesPublish = true;
			else this.#appendToCurrentSessionFile();
		});
		this.#scopeLoad = load;
		return true;
	}

	/**
	 * The durable frontier when it describes the live entries and the session
	 * file, which no other live process owns, measures exactly what it issued.
	 * Entries another writer appended past it are adopted first when the
	 * bytes past it are this manager's next entries followed only by them, so
	 * this manager's entries follow them instead of a republish writing them
	 * first. A journal a recovery could not read has no frontier: what it
	 * holds is unknown until it is read again ({@link #unreadJournal}).
	 */
	#frontierMatchingSessionFile(): DurableFrontier | undefined {
		const sessionFile = this.#sessionFile;
		const durable = this.#durable;
		if (!sessionFile || durable?.generation !== this.#entriesGeneration || this.#sessionOwnedElsewhere())
			return undefined;
		if (this.#journalUnread(sessionFile)) return undefined;
		// A fork still owes a reconcile: the next write is a whole rewrite so it reaches the reconcile hook (reads
		// the journal this session left, or republishes the reconciled body), rather than an incremental append
		// that would leave the debt owed and the reconciled body off disk.
		if (this.#owesForkReconcile()) return undefined;
		let storedSize: number;
		try {
			storedSize = this.#storage.statSync(sessionFile).size;
		} catch {
			// Absent or unreadable: nothing on disk is known.
			return undefined;
		}
		if (storedSize === durable.issuedSize) return durable;
		if (storedSize < durable.issuedSize || !this.#adoptEntriesAppendedPastFrontier(sessionFile, durable, storedSize))
			return undefined;
		const adopted = this.#durable;
		return adopted?.issuedSize === storedSize ? adopted : undefined;
	}

	/**
	 * This session's direct spend ({@link directSpendOf}) through its entries before `end`: the usage fold's lifetime
	 * total, less what the fold counted for the entries from `end` on. The fold counts each origin (`copyOf ?? id`) at
	 * its first entry: every entry without `copyOf` counted, and a copy counted only where no entry before it, loaded
	 * or before the cut of a session read from it on (the origins its resume record's usage state counted), holds its
	 * origin. Undefined when the fold cannot be read, or a later copy's origin cannot be placed.
	 */
	#spendThrough(end: number): number | undefined {
		let kept = 0;
		let removed = 0;
		let total: number | undefined;
		try {
			total = directSpendOf(this.getUsageStatistics());
		} catch {
			return undefined;
		}
		if (total === undefined) return undefined;
		const entries = this.#entries;
		for (let index = 0; index < entries.length; index++) {
			const entry = entries[index]!;
			// A completed `task` result's usage is the child's: the direct total never counted it.
			if (entry.type !== "model_usage" && !(entry.type === "message" && entry.message.role === "assistant"))
				continue;
			const origin = entry.copyOf;
			if (origin !== undefined) {
				let counted = this.#index.has(origin);
				for (let before = 0; before < index && !counted; before++) counted = entries[before]!.copyOf === origin;
				if (!counted && this.#history) {
					const preCut = this.#preCutUsageOrigins();
					if (!preCut) return undefined;
					counted = Object.hasOwn(preCut, origin);
				}
				if (counted) continue;
			}
			if (index < end) kept += entryUsage(entry)?.cost.total ?? 0;
			else removed += entryUsage(entry)?.cost.total ?? 0;
		}
		// The spend before the cut, plus what the entries before `end` hold, each taken from where it is recorded:
		// never the lifetime total less the rest. That subtraction is of two sums that do not cancel in binary
		// floating point — $7.315 less $7.31 published half a cent as 0.004999999999999893, which a two-decimal
		// display reads as $0.00, and a copy of the journal carries the residue on — and a later cost can be large
		// enough to leave nothing of the prefix at all. Which source to use is decided by the session's history,
		// not by comparing two floats: a session reading from a compaction's record takes the record's own stored
		// totals as its baseline, and one that holds its whole history has none. Only a record this build cannot
		// read leaves the subtraction, and then the figure is no worse than the fold it came from.
		const baseline = this.#preCutDirectSpend();
		if (baseline === undefined) return Math.max(0, total - removed);
		return Math.max(0, baseline + kept);
	}

	/**
	 * The direct spend of everything before the cut this session reads from: 0 for a session that holds its whole
	 * history, the resume record's own stored totals for one that does not, and undefined for a record this build
	 * cannot read. Taken from what was recorded, so no later cost enters it.
	 */
	#preCutDirectSpend(): number | undefined {
		const record = this.#history?.record;
		if (!record) return this.#history ? undefined : 0;
		try {
			return storedUsageDirectSpend(decodeReducerState(record.reducers, usageReducer.id));
		} catch {
			return undefined;
		}
	}

	/** The origins the resume record of a session read from its newest compaction's cut on counted, once decoded. */
	#preCutUsageOrigins(): Record<string, true> | undefined {
		const record = this.#history?.record;
		if (!record) return undefined;
		if (this.#preCutOrigins?.record !== record) {
			let origins: Record<string, true> | undefined;
			try {
				origins = storedUsageOrigins(decodeReducerState(record.reducers, usageReducer.id));
			} catch {
				origins = undefined;
			}
			this.#preCutOrigins = { record, origins };
		}
		return this.#preCutOrigins.origins;
	}

	/**
	 * Append every entry past `durable`'s issued position to the session file,
	 * which holds exactly what the frontier issued. Never throws; a failure is
	 * latched and the entries stay unsaved.
	 */
	#appendTailPastFrontier(durable: DurableFrontier): void {
		const start = durable.issued;
		const end = this.#entries.length;
		if (start === end) return;
		try {
			const writer = this.#appendWriter();
			const layout: SessionLineLayout = {
				lines: new Map(),
				maskEpochs: new Map(),
				resumes: new Map(),
				maskPolicies: new Map(),
				complete: false,
			};
			// Whole entries, at most SESSION_TAIL_APPEND_CHUNK_BYTES per append (an
			// entry larger than that goes alone), so a long backlog never becomes
			// one transcript-sized string; every chunk that lands moves the frontier.
			// A last record a read found without its line end (#waitsForLineEnd)
			// gets it as the first byte of the first chunk.
			const read = durable.readEnd;
			let lead = read?.size === durable.issuedSize && read.lineEnd === false ? "\n" : "";
			let line: string | undefined;
			let lineBytes = 0;
			for (let from = start; from < end;) {
				const localPatches: LocalPatchChanges[] = [];
				let chunk = lead;
				let bytes = lead.length;
				lead = "";
				let to = from;
				for (; to < end; to++) {
					if (line === undefined) {
						const entry = this.#entries[to]!;
						line = this.#lineFor(entry, undefined, false, layout, durable.issuedSize + bytes);
						lineBytes = Buffer.byteLength(line, "utf8");
						layout.lines.set(
							entry.id,
							withLineDigest({ start: durable.issuedSize + bytes, bytes: lineBytes }, line),
						);
						if (lineBytes > TRANSCRIPT_READ_CAP) this.#oversizedLines.add(entry.id);
					}
					if (to > from && bytes + lineBytes > SESSION_TAIL_APPEND_CHUNK_BYTES) break;
					const record = this.#entries[to]!;
					const revisions = this.#localPatchOrigins.get(record);
					if (revisions) {
						const stored = JSON.parse(line) as CustomEntry;
						if (isEntryPatchData(stored.data))
							localPatches.push({ record, revisions, patches: stored.data.patches });
					}
					chunk += line;
					bytes += lineBytes;
					line = undefined;
				}
				const cost = this.#spendThrough(to);
				const spend = cost === undefined ? undefined : { cost, size: durable.issuedSize + bytes };
				this.#appendTailChunk(writer, durable, from, to, chunk, bytes, spend, layout.lines, localPatches);
				for (let index = from; index < to; index++) {
					const entry = this.#entries[index]!;
					const observed = layout.lines.get(entry.id)!;
					this.#storedLines.set(entry.id, observed);
					rememberStoredSessionLine(entry, observed);
					this.#lineMaskEpochs.set(entry, {
						epoch: layout.maskEpochs.get(entry.id)!,
						wholeRevision: this.#provenanceWholeRevision,
					});
					if (entry.type === "compaction" && layout.resumes.has(entry.id)) {
						const resume = layout.resumes.get(entry.id);
						if (resume) {
							entry.resume = resume;
						} else {
							delete entry.resume;
							const policy = layout.maskPolicies.get(entry.id);
							if (policy) entry.resumeMaskPolicy = policy;
						}
						this.#loadRevision++;
					}
				}
				from = to;
			}
		} catch (err) {
			this.#noteDiskFailure(err);
		}
	}

	/**
	 * Append `chunk`, the `bytes` of serialized entries `[start, end)` that
	 * follow the frontier's issued position, with `spend`, this session's spend
	 * through them ({@link SessionSpend}), and advance the frontier over
	 * them: at once on storage that applies the bytes before returning, on
	 * confirmation on a deferring backend. Throws when the writer refuses it.
	 */
	#appendTailChunk(
		writer: SessionStorageWriter,
		durable: DurableFrontier,
		start: number,
		end: number,
		chunk: string,
		bytes: number,
		spend: SessionSpend | undefined,
		lines: ReadonlyMap<string, StoredSessionLine>,
		localPatches: readonly LocalPatchChanges[],
	): void {
		// File writers apply the bytes to the OS page cache before returning,
		// so a software crash right after still keeps them.
		if (writer.appendSync && !this.#storage.defersSyncPublish) {
			writer.appendSync(chunk, spend);
			durable.confirmed = durable.issued = end;
			durable.confirmedSize = durable.issuedSize = durable.issuedSize + bytes;
			this.#expectedDiskSize = durable.confirmedSize;
			this.#acceptLocalPatches(localPatches);
			if (end === this.#entries.length && !this.#rewriteRequired) this.#clearDiskError();
			SessionManager.#storeAccepted(this.#storage, this);
			return;
		}
		// A backend that only queues the publish (indexed) confirms later: the
		// issued position lets the next append extend past these entries, and
		// the durable size advances only on confirmation, so a lost publish
		// never leaves the CAS token describing bytes the store never accepted.
		const pendingPatchLines: StoredSessionLine[] = [];
		for (let index = start; index < end; index++) {
			const entry = this.#entries[index]!;
			if (!isPatchOrPruneRecord(entry)) continue;
			const line = lines.get(entry.id)!;
			unconfirmedPatchLines.add(line);
			pendingPatchLines.push(line);
		}
		if (writer.appendSync) writer.appendSync(chunk, spend);
		const appendedTo = this.#sessionFile ?? "";
		const confirmation = writer.appendSync ? writer.flush() : writer.append(chunk, spend);
		const startSize = durable.issuedSize;
		durable.issued = end;
		durable.issuedSize += bytes;
		const settled = confirmation.then(
			() => {
				for (const line of pendingPatchLines) unconfirmedPatchLines.delete(line);
				if (this.#durable !== durable) return;
				// Confirmations can settle out of order; one that lands past
				// the confirmed position waits until the gap before it fills.
				durable.confirmedAhead.set(start, { end, bytes, localPatches });
				for (let next = durable.confirmedAhead.get(durable.confirmed); next;) {
					durable.confirmedAhead.delete(durable.confirmed);
					durable.confirmed = next.end;
					durable.confirmedSize += next.bytes;
					this.#acceptLocalPatches(next.localPatches);
					next = durable.confirmedAhead.get(durable.confirmed);
				}
				// A later chunk's rejection may have rewound the issued position
				// before this one confirmed; what the store confirmed is issued.
				if (durable.issued < durable.confirmed) {
					durable.issued = durable.confirmed;
					durable.issuedSize = durable.confirmedSize;
				}
				this.#expectedDiskSize = durable.confirmedSize;
				if (durable.confirmed === this.#entries.length) {
					if (!this.#rewriteRequired) this.#clearDiskError();
					if (!this.#released && this.#owesTitle()) void this.#storeOwedTitle(false).catch(() => undefined);
				}
				SessionManager.#storeAccepted(this.#storage, this);
			},
			err => {
				// The store keeps every append queued before this one and
				// fails every append queued after it, so this chunk and later
				// ones are re-sent; an earlier chunk that confirmed ahead of a
				// still-pending one stays confirmed.
				if (this.#durable === durable && durable.issued > start) {
					durable.issued = start;
					durable.issuedSize = startSize;
					for (const key of durable.confirmedAhead.keys()) if (key >= start) durable.confirmedAhead.delete(key);
				}
				// Another writer changed the file under the append: recover as a write-time conflict does.
				if (this.#recoverQueuedConflict(err, appendedTo)) return;
				this.#noteDiskFailure(err);
			},
		);
		this.#pendingAppendConfirmations.add(settled);
		void settled.finally(() => this.#pendingAppendConfirmations.delete(settled));
	}

	/**
	 * Persist a title change. Its `title_change` entry is the new leaf, so it
	 * goes through the ordinary append path; the fixed title slot is content,
	 * stored as any title this manager owes is ({@link #storeOwedTitle}): in
	 * place when it can be, otherwise by a full rewrite, and never ahead of the
	 * record. The store writes the title as it stands when it runs, which can
	 * take in another writer's user rename over this manager's auto title
	 * ({@link #takeStandingTitle}), and is the newest of this manager's titles:
	 * a store queued earlier writes no older title after it.
	 */
	async #persistTitleChangeEntry(entry: TitleChangeEntry): Promise<void> {
		if (!this.#persist || !this.#sessionFile) return;
		// Owed before the append: a whole publish the append makes at once carries this title and settles it.
		const owedBefore = this.#titleOwedGeneration;
		this.#titleOwedGeneration++;
		this.#appendToSessionFile(entry);
		// The entry can wait in memory, for the check the claim owes a read adopted with no claim held or for a load of
		// the session's key, whose end writes it: the slot follows it then, not a full rewrite that may never come.
		if (this.#claimRecheckWait || this.#scopeLoad) {
			await this.#claimRecheckSettled();
			await this.#scopeSettled();
		}
		if (!this.#shouldHaveSessionFile()) {
			// No file yet: its first write gives it the slot. This rename owes nothing of its own.
			if (this.#titleStoredGeneration === owedBefore) this.#titleStored(this.#titleOwedGeneration);
			return;
		}
		// A batch's or a move's own full rewrite publishes the slot, and while an entry is missing from storage a
		// full rewrite would only fail again. The title the stored body carries is then behind this session's, so
		// the body is owed (see #owesHeaderPublish): a flush, the next write, or the close publishes it, and a close
		// that could not says so. A slot write that is attempted and fails leads to a rewrite of its own, so it
		// leaves nothing owed here.
		if (this.#atomicEntryBatch || this.#sessionFileRelocating || this.#hasUnsavedEntries() || !this.#hasTitleSlot) {
			this.#noteHeaderChangeOwed();
		}
		// While an entry is missing from storage (a fresh open's first write can still be in flight) nothing of the
		// title waits for storage: the title stays owed (#owesTitle), and the next flush or the close stores it once the
		// entries are in (#storeOwedTitle). It asks for no whole rewrite: that would keep a failure latched after the
		// write that stores the entries. A drop the session file waits on holds the title itself.
		if (this.#hasUnsavedEntries() && !this.#pendingDropOfSessionFile()) return;
		await this.#storeOwedTitle(false);
	}

	#notifyEntryAppended(entry: SessionEntry): void {
		const callback = this.onEntryAppended;
		if (callback) {
			try {
				callback(entry);
			} catch (err) {
				logger.warn("collab entry hook failed", { error: String(err) });
			}
		}
	}

	#resetToNewSession(options?: NewSessionOptions, forcedSessionFile?: string): string | undefined {
		// The directory first: one that cannot be made (`ENOTDIR`) leaves the session as it was.
		const sessionDir = options?.sessionDir && this.#persist ? path.resolve(options.sessionDir) : undefined;
		if (sessionDir) this.#storage.ensureDirSync(sessionDir);
		const previousSessionFile = this.#sessionFile;
		const previousSessionId = this.#sessionId;
		this.#settleOwedTitle();
		this.#diskTail = Promise.resolve();
		this.#forgetMoveOffs();
		this.#clearDiskError();
		this.#expectedDiskSize = null;
		this.#adoptedRead = undefined;
		this.#claimRecheck = undefined;
		this.#oversizedLines = new Set();
		this.#reconcileSessionDirForFallback();
		if (sessionDir) this.#sessionDir = sessionDir;
		this.#sessionId = options?.sessionId ?? mintSessionId();
		this.#taskSiblingCandidate = undefined;
		this.#sessionName = undefined;
		this.#titleSource = undefined;
		this.#titleUpdatedAt = "";
		this.#hasTitleSlot = true;

		const timestamp = nowIso();
		this.#header = {
			type: "session",
			version: CURRENT_SESSION_VERSION,
			id: this.#sessionId,
			timestamp,
			cwd: this.#cwd,
			parentSession: options?.parentSession,
			providerPromptCacheKey: options?.providerPromptCacheKey,
			taskPromptCacheKey: options?.taskPromptCacheKey,
		};
		const workspace = normalizeSessionWorkspace({
			cwd: this.#cwd,
			directories: options?.additionalDirectories ?? [],
		});
		this.#additionalDirectories = additionalWorkspaceDirectories(workspace);
		if (this.#additionalDirectories.length > 0) {
			this.#header.additionalDirectories = [...this.#additionalDirectories];
		}
		this.#titleUpdatedAt = timestamp;

		this.#entries = [];
		// The reconcile a fork owed belongs to the entries that forked, and those entries end here. Nothing of a
		// journal a previous transcript left may reach this one, whatever session id it is given: an id this
		// manager used before (`options.sessionId`) would otherwise make a debt its own again.
		this.#discardForkDebts();
		this.#localEntryChanges = new Map();
		this.#history = undefined;
		this.#historyLoad = undefined;
		this.#resetJournalProvenance();
		this.#journal = { journalId: this.#sessionId };
		this.#index.clear();
		this.#resetColdCut(undefined, false);
		this.#fileIsCurrent = false;
		this.#rewriteRequired = false;
		this.#loadedMalformedRecords = 0;
		this.#forceFileCreation = false;
		this.#unpublishedFreshPath = undefined;
		this.#freshCollisions = 0;
		this.#headerRevision = 0;
		this.#publishedHeaderRevision = 0;
		// A new session is a new journal: the descendants of a path the session before it left are that journal's
		// (see #carryChildrenOfUnpublishedMoves, which drops them by id as well).
		this.#unpublishedMoves.length = 0;
		this.#carriedVersions.clear();
		this.#carryJournal = undefined;
		this.#draftOnlySessionCleanupArmed = false;
		this.#turnBudgetTotal = null;
		this.#turnBudgetHard = false;
		this.#turnOutputBaseline = 0;
		this.#turnEvalOutput = 0;
		this.#artifactManager = null;
		this.#artifactManagerSessionFile = null;
		this.#adoptedArtifactManager = null;
		this.#inMemoryArtifacts = null;
		this.#inMemoryArtifactCounter = 0;

		const next = this.#persist
			? (forcedSessionFile ??
				path.join(this.#sessionDir, `${fileSafeTimestamp(timestamp)}_${this.#sessionId}.jsonl`))
			: undefined;
		if (this.#sessionId !== previousSessionId) {
			this.#journalHolder.startSession(next, this.#sessionId);
		} else if (next && previousSessionFile) {
			// An explicitly reused id starts a replacement transcript with no old entries or debt.
			this.#leaveJournal("replaced", {}, undefined, { adopt: next, nothingToOwe: "replaced" });
		} else if (next) {
			this.#journalHolder.firstOpen(next, this.#sessionId);
		}
		this.#contentRevision++;
		if (next) {
			this.#holdPath(next);
			this.#rememberBreadcrumb(this.#cwd, next, true);
		}

		this.#notifySessionFileChanged(previousSessionFile);
		// Created empty here, at a path it made: a caller-named path (a fork's, a missing journal's) may hold a tree.
		// Such a path keeps its file, so the change above tells nobody: the mark's own observers hear it here, while
		// this new session's first write is still going.
		if (forcedSessionFile === undefined) {
			this.#startedSessionFile = this.#sessionFile;
			this.#startedSessionId = this.#sessionId;
		} else {
			this.#dropStartedSessionFile();
		}
		return this.#sessionFile;
	}

	#applyEntries(header: SessionHeader, entries: SessionEntry[]): void {
		this.#adoptHeader(header);
		this.#entries = entries;
		this.#loadRevision++;
		this.#readRevision++;
		warnRepairedUsage(normalizeLoadedUsage(entries));
		// Entries that replace the session's whole: the index starts afresh, fenced at the cut when they are a
		// session's from a compaction's cut on.
		this.#index.clear();
		this.#reindexEntries();
		this.#rebase(entries);
	}

	/**
	 * Index `#entries` again after they changed as a whole; the cut is computed again at the next context build. The
	 * index of a session read from its newest compaction on is fenced at the cut ({@link #pathFence}).
	 */
	#reindexEntries(): void {
		this.#index.rebuild(this.#entries, this.#history ? this.#pathFence : undefined);
		this.#coldCutStale = true;
	}

	/**
	 * The fence of a session read from its newest compaction on: counts a read or a write of `operation` that needs the
	 * entries before the cut ({@link SessionManager.historyFenceHits}) and throws {@link SessionHistoryNotLoadedError}.
	 */
	#fence(operation: string, error?: SessionHistoryNotLoadedError): never {
		const hits = SessionManager.historyFenceHits;
		hits.total++;
		hits.byOperation[operation] = (hits.byOperation[operation] ?? 0) + 1;
		throw error ?? new SessionHistoryNotLoadedError(operation);
	}

	/** {@link #fence} for `operation` while {@link #history} is not loaded. */
	#assertHistoryLoaded(operation: string): void {
		if (this.#history) this.#fence(operation);
	}

	/** The fence every path walk of a session read from its newest compaction on meets at the cut. */
	readonly #pathFence: PathFence = { crossed: () => this.#fence("walk a branch past the newest compaction's cut") };

	/**
	 * The ids a new entry must not take: the loaded entries', and, of a session read from its newest compaction on,
	 * every id the record's id set may hold, so a new id never equals an older entry's.
	 */
	#takenIds(): { has(id: string): boolean } {
		const history = this.#history;
		if (!history) return this.#index;
		return { has: id => this.#index.has(id) || history.mayHoldId(id) };
	}

	/** Take the session's identity and title from a loaded `header`. */
	#adoptHeader(header: SessionHeader): void {
		this.#header = header;
		this.#sessionId = header.id;
		this.#sessionName = header.title;
		this.#titleSource = header.titleSource;
		this.#titleUpdatedAt = header.timestamp;
	}

	/**
	 * Start over with `store` as the cold store: the cut is computed again, for
	 * no model yet, at the next context build when `stale`, else once a trigger
	 * marks it stale.
	 */
	#resetColdCut(store: ColdEntryStore | undefined, stale: boolean): void {
		this.#adoptColdStore(store);
		this.#coldCutModel = undefined;
		this.#coldCutStale = stale;
	}

	/** Make `store` the one new cold entries go to, holding it in place of the previous one. */
	#adoptColdStore(store: ColdEntryStore | undefined): void {
		if (store === this.#coldStore) return;
		this.#coldStore?.release(false);
		this.#closeLeftColdStore = false;
		store?.retain();
		this.#coldStore = store;
	}

	/**
	 * The store new cold entries go to, created on first use: over a file, or
	 * kept compressed in memory where none can be made.
	 */
	#openColdStore(): ColdEntryStore {
		if (this.#coldStore) return this.#coldStore;
		const store = ColdEntryStore.open(this.#blobs);
		this.#adoptColdStore(store);
		return store;
	}

	/**
	 * Whether a convert pass can make an entry cold: false once the store
	 * closed, when {@link convertToColdEntry} keeps every entry whole.
	 */
	#coldStoreTakesRecords(): boolean {
		return this.#coldStore?.writable ?? true;
	}

	/**
	 * Bring every entry in line with `boundary`: in the `hydrate` phase the
	 * entries it keeps whole become whole again, in the `convert` phase the
	 * others become cold.
	 */
	#applyColdBoundary(boundary: ColdBoundary, phase: "hydrate" | "convert"): void {
		const entries = this.#entries;
		if (phase === "convert") {
			convertColdEntries(entries, boundary, () => this.#openColdStore());
			return;
		}
		hydrateKeptEntries(entries, boundary);
	}

	/**
	 * The boundary to apply before the next context build, or undefined when
	 * the last one still holds. A trigger (load, compaction, branch move) marks
	 * it stale. A build that names a model whose provider or API differs from
	 * the model the cut was computed for adopts that model, whose readable
	 * compaction can start the context earlier, and computes the cut again: the
	 * first build for a model switched to reads no cold entry. A build that only
	 * measures (`measureOnly`) changes neither. The cut stays stale until the
	 * build applies it ({@link buildSessionContext}).
	 */
	#staleColdBoundary(options: SessionContextBuildOptions | undefined): ColdBoundary | undefined {
		if (!this.#coldStoreEnabled || options?.measureOnly) return undefined;
		const model = options?.transcript ? undefined : options?.model;
		const current = this.#coldCutModel;
		if (model && (current === undefined || model.provider !== current.provider || model.api !== current.api)) {
			this.#coldCutModel = model;
			this.#coldCutStale = true;
		}
		if (!this.#coldCutStale) return undefined;
		return coldBoundary(this.#entries, this.#projectEntries(this.#index.branchView(false)), this.#coldCutModel);
	}

	#freshEntryFields(): { id: string; parentId: string | null; timestamp: string; runtime: RuntimeIdentity } {
		return {
			id: generateId(this.#takenIds()),
			parentId: this.#index.leafId(),
			timestamp: nowIso(),
			runtime: currentRuntimeIdentity(),
		};
	}

	/** Move the leaf; when it moves, the cut is computed again at the next context build. */
	#setLeaf(id: string | null): void {
		if (this.#index.leafId() !== id) this.#coldCutStale = true;
		this.#index.setLeaf(id);
		const batch = this.#atomicEntryBatch;
		if (batch && !batch.collecting) {
			batch.externalLeafChanged = true;
			batch.externalLeafId = id;
		}
	}

	#recordEntry(entry: SessionEntry): void {
		if (this.#released) {
			logger.warn("Dropped session entry appended after terminal release", { type: entry.type });
			// A flush or close of a stopped session reports it unsaved (see #stopLeftEntriesUnsaved).
			if (this.#exclusiveStop) this.#exclusiveStop.dropped = true;
			return;
		}
		if (entry.type === "message" && entry.message.role === "assistant" && normalizeAssistantUsage(entry.message)) {
			logger.warn("Assistant message recorded with incomplete usage", { id: entry.id });
		}
		this.#recordedHere.add(entry);
		this.#rebase([entry]);
		this.#entries.push(entry);
		const leafBefore = this.#index.leafId();
		this.#index.insert(entry);
		// An insert that selects an off-branch entry moves the leaf as `#setLeaf` does.
		if (this.#index.leafId() !== leafBefore && entry.parentId !== leafBefore) this.#coldCutStale = true;
		// A compaction moves the cut once the agent's context is rebuilt from it
		// (the next context build). A model change moves it at the first build
		// for the new model, which adopts that model.
		if (entry.type === "compaction") this.#coldCutStale = true;
		const batch = this.#atomicEntryBatch;
		if (batch?.collecting) batch.entryIds.add(entry.id);
		if (batch && !batch.collecting) {
			batch.externalLeafChanged = true;
			// An off-branch entry replays to the leaf it captured, not to itself.
			batch.externalLeafId = sessionEntryLeafId(entry);
		}
		this.#appendToSessionFile(entry);
		if (batch) batch.deferredNotifications.push(entry);
		else this.#notifyEntryAppended(entry);
	}

	#rollbackAtomicEntryBatch(batch: AtomicEntryBatch): void {
		const retainedAncestor = (id: string | null): string | null => {
			const seen = new Set<string>();
			while (id && batch.entryIds.has(id) && !seen.has(id)) {
				seen.add(id);
				id = this.#index.get(id)?.parentId ?? null;
			}
			return id;
		};
		const retained = this.#entries.filter(entry => !batch.entryIds.has(entry.id));
		for (const entry of retained) {
			entry.parentId = retainedAncestor(entry.parentId);
			// An off-branch entry captured a staged leaf; keep it pointing at a surviving entry.
			if (typeof entry.activeLeafId === "string") {
				entry.activeLeafId = retainedAncestor(entry.activeLeafId);
			}
		}
		const restoredLeaf = retainedAncestor(batch.externalLeafChanged ? batch.externalLeafId : batch.preBatchLeafId);
		// The rolled-back entries never reached the file (a batch defers its
		// appends), so a frontier over pre-batch entries still holds for the
		// retained array, and later turns keep appending past it.
		const durable = this.#durable;
		const keepsFrontier =
			durable?.generation === this.#entriesGeneration &&
			this.#entries.slice(0, durable.issued).every(entry => !batch.entryIds.has(entry.id));
		this.#entries = retained;
		if (durable && keepsFrontier) durable.generation = this.#entriesGeneration;
		this.#reindexEntries();
		this.#index.setLeaf(restoredLeaf && this.#index.has(restoredLeaf) ? restoredLeaf : null);
	}

	/**
	 * The key a new draft or draft-only marker named `name` is written at: this session's own key in its artifacts
	 * directory ({@link artifactKey}), so two spellings of one directory (`target.jsonl`, `./target.jsonl`) never
	 * share a new one.
	 */
	#draftKey(name: string): string | null {
		const artifactsDir = this.getArtifactsDir();
		return artifactsDir ? artifactKey(this.#storage, artifactsDir, name) : null;
	}

	/**
	 * The key a draft or draft-only marker named `name` is read, consumed and deleted at: this session's own key
	 * while the storage holds one there; else `path.join` of the artifacts directory, where every one was stored
	 * before keys kept their spelling, and where the spellings of one directory share one, as they always have.
	 * On file storage, and for a key `path.join` leaves as it is, the two are one key.
	 */
	async #storedDraftKey(name: string): Promise<string | null> {
		const artifactsDir = this.getArtifactsDir();
		if (!artifactsDir) return null;
		const own = artifactKey(this.#storage, artifactsDir, name);
		const shared = path.join(artifactsDir, name);
		return own === shared || (await this.#storage.exists(own)) ? own : shared;
	}

	/** Whether the draft-only marker is stored; asked asynchronously, so a key-indexed store reads it by its key. */
	async #hasDraftOnlySessionMarker(): Promise<boolean> {
		const markerPath = await this.#storedDraftKey(DRAFT_ONLY_SESSION_MARKER);
		return markerPath !== null && (await this.#storage.exists(markerPath));
	}

	async #writeDraftOnlySessionMarker(): Promise<void> {
		const markerPath = this.#draftKey(DRAFT_ONLY_SESSION_MARKER);
		if (!markerPath) return;
		await this.#storage.writeText(markerPath, "");
	}

	async #clearDraftOnlySessionMarker(): Promise<void> {
		const markerPath = await this.#storedDraftKey(DRAFT_ONLY_SESSION_MARKER);
		if (!markerPath) return;
		try {
			await this.#storage.unlink(markerPath);
		} catch (err) {
			if (!isEnoent(err)) throw err;
		}
	}

	#artifactManagerForSession(): ArtifactManagerApi | null {
		if (this.#adoptedArtifactManager) return this.#adoptedArtifactManager;

		const sessionFile = this.#sessionFile;
		if (!sessionFile) {
			this.#artifactManager = null;
			this.#artifactManagerSessionFile = null;
			return null;
		}

		if (this.#artifactManager && this.#artifactManagerSessionFile === sessionFile) return this.#artifactManager;

		const pendingCopy = this.#pendingArtifactCopy;
		this.#artifactManager = new ArtifactManager(
			sessionFile.slice(0, -JSONL_SUFFIX_LENGTH),
			pendingCopy?.sessionFile === sessionFile ? pendingCopy.done : undefined,
			this.getSeanceSourceArtifactsDir() ?? undefined,
		);
		this.#artifactManagerSessionFile = sessionFile;
		return this.#artifactManager;
	}

	#notifySessionNameListeners(): void {
		for (const callback of Array.from(this.#sessionNameChangedCallbacks)) {
			try {
				callback();
			} catch (err) {
				logger.warn("SessionManager: session name change hook failed", { error: String(err) });
			}
		}
	}

	/**
	 * Remember the old assistant replies and compaction data a subscriber of {@link onForeignEntryPatches} needs.
	 * A running loop may hold its own object of a reply. Leave out any value that cannot be copied.
	 */
	#rememberForeignPatchTargets(
		ids: Iterable<string>,
		targets: EntryPatchTargets,
		before: Map<string, ForeignPatchedEntryBefore>,
	): void {
		if (this.#foreignEntryPatchCallbacks.size === 0) return;
		for (const id of ids) {
			if (before.has(id) || !this.#index.has(id)) continue;
			const target = targets.get(id);
			try {
				if (target?.type === "message") {
					before.set(id, { type: "message", message: structuredCloneDeep(target.message) });
				} else if (target?.type === "compaction") {
					before.set(id, { type: "compaction", preserveData: structuredClone(target.preserveData) });
				}
			} catch (err) {
				logger.debug("SessionManager: no copy of a patched entry as it stood before the patch", {
					entryId: id,
					error: String(err),
				});
			}
		}
	}

	/** Tell subscribers which entries were patched or rebuilt, with their copies from before the update. */
	#notifyForeignEntryPatches(
		records: readonly SessionEntry[],
		before: ReadonlyMap<string, ForeignPatchedEntryBefore>,
		rebuilt: Iterable<string> = [],
	): void {
		if (this.#foreignEntryPatchCallbacks.size === 0) return;
		const entryIds = new Set<string>();
		for (const record of records) {
			for (const id of patchedEntryIds(record)) if (this.#index.has(id)) entryIds.add(id);
		}
		for (const id of rebuilt) if (this.#index.has(id)) entryIds.add(id);
		if (entryIds.size === 0) return;
		const withheld = this.#conflicts().open;
		const invalid = this.getInvalidCompactionIds();
		const observable = new Map([...before].filter(([id]) => !withheld.has(id) && !invalid.has(id)));
		for (const callback of Array.from(this.#foreignEntryPatchCallbacks)) {
			try {
				callback(entryIds, observable);
			} catch (err) {
				logger.warn("SessionManager: foreign entry patch hook failed", { error: String(err) });
			}
		}
	}

	static #cleanTitle(raw: string): string {
		return raw
			.replace(/[\u0000-\u001f\u007f-\u009f]/g, " ")
			.replace(/ +/g, " ")
			.trim();
	}

	/** Puts a binary blob into the blob store and returns the blob reference. */
	async putBlob(data: Buffer, options?: BlobPutOptions): Promise<BlobPutResult> {
		return this.#blobs.put(data, options);
	}

	/** Synchronous variant of {@link putBlob} for rebuild-only render paths. */
	putBlobSync(data: Buffer, options?: BlobPutOptions): BlobPutResult {
		// A frame that names this blob reads as its image from now on, where it read as a notice before.
		noteArchiveWrite();
		return this.#blobs.putSync(data, options);
	}

	/** Capture complete entry history for external rollback readers; clones use the internal partial-state snapshot. */
	captureState(): SessionManagerStateSnapshot {
		this.#assertHistoryLoaded("capture the session's entry history");
		return this.#captureState();
	}

	/**
	 * A snapshot for {@link restoreState} only: the state and the entries this manager holds now, also those of a
	 * session read from its newest compaction on (which {@link captureState} refuses, since a reader of its entries
	 * would miss the older ones). A session transition takes it right before it moves this manager to another
	 * journal, to put the manager back as it was if the transition ends without committing.
	 */
	captureRestorableState(): SessionManagerStateSnapshot {
		return this.#captureState();
	}

	#captureState(): SessionManagerStateSnapshot {
		const cell = this.#journalProvenance;
		const provenanceWholeRevision = this.#provenanceWholeRevision;
		const provenancePatchRevision = this.#provenancePatchRevision;
		const provenanceInvalid =
			this.#provenanceInvalid ||
			cell.activeWholeWrites > 0 ||
			cell.activePatches > 0 ||
			cell.wholeRevision !== provenanceWholeRevision ||
			cell.patchRevision !== provenancePatchRevision;
		const lineMaskEpochs = new Map<SessionEntry, EntryMaskProvenance>();
		const recordMaskEpochs = new Map<SessionEntry, EntryMaskProvenance>();
		const patchMasks = new Map<SessionEntry, PatchedEntryMask>();
		const untrustedEntries = new Set<SessionEntry>();
		const acceptedEntryPatchRevisions = new Map<SessionEntry, number>();
		for (const entry of this.#entries) {
			const line = this.#lineMaskEpochs.get(entry);
			const patchState = cell.entryPatches.get(entry);
			const acceptedPatchRev = this.#acceptedEntryPatchRevisions.get(entry);
			const entryPatchStale =
				patchState !== undefined && (patchState.active > 0 || patchState.revision > (acceptedPatchRev ?? 0));
			const lineWholeStale = line !== undefined && line.wholeRevision !== cell.wholeRevision;
			const pendingAtCapture = line === undefined && this.#recordedHere.has(entry);
			if (this.#untrustedEntries.has(entry) || pendingAtCapture || entryPatchStale || lineWholeStale) {
				untrustedEntries.add(entry);
			} else if (line !== undefined) {
				lineMaskEpochs.set(entry, line);
			}
			const record = this.#recordMaskEpochs.get(entry);
			if (
				record !== undefined &&
				record.pendingWholeToken === undefined &&
				!untrustedEntries.has(entry) &&
				record.wholeRevision === cell.wholeRevision
			) {
				recordMaskEpochs.set(entry, record);
			}
			const patched = this.#patchMasks.get(entry);
			if (patched) {
				patchMasks.set(entry, {
					changed: patched.changed,
					...(patched.restoredProvenance ? { restoredProvenance: true } : {}),
					records: patched.records.slice(),
				});
			}
			if (acceptedPatchRev !== undefined) acceptedEntryPatchRevisions.set(entry, acceptedPatchRev);
		}
		const owed = this.#claimRecheck;
		const read = this.#adoptedRead;
		const claimRecheck =
			owed && read?.file === owed.file && this.#isJournal(owed, read.file) ? { leaf: owed.leaf, read } : undefined;
		return {
			cwd: this.#cwd,
			sessionDir: this.#sessionDir,
			sessionId: this.#sessionId,
			sessionName: this.#sessionName,
			titleSource: this.#titleSource,
			titleUpdatedAt: this.#titleUpdatedAt,
			hasTitleSlot: this.#hasTitleSlot,
			sessionFile: this.#sessionFile,
			expectedDiskSize: this.#expectedDiskSize,
			unreadJournal: this.#unreadJournal,
			claimRecheck,
			forkDebts: [...this.#forkDebts],
			forkBases: this.#forkBases.copy(),
			forkTakenIn: this.#forkTakenIn,
			localEntryChanges: [...this.#localEntryChanges],
			onDisk: this.#fileIsCurrent,
			needsRewrite: this.#rewriteRequired,
			durable:
				this.#durable?.generation === this.#entriesGeneration && this.#durable.issued === this.#durable.confirmed
					? { count: this.#durable.confirmed, size: this.#durable.confirmedSize, readEnd: this.#durable.readEnd }
					: undefined,
			draftOnlySessionCleanupArmed: this.#draftOnlySessionCleanupArmed,
			fallbackRuntimeOnly: this.#fallbackRuntimeOnly,
			taskSiblingCandidate: this.#taskSiblingCandidate,
			// Entries are snapshotted by reference (switch/reload replaces the
			// array wholesale). The header is cloned: moveTo mutates it in place
			// (cwd, additionalDirectories), so a by-reference capture would let
			// a rollback observe the move it is undoing.
			header: structuredClone(this.#header),
			entries: [...this.#entries],
			leafId: this.#index.leafId(),
			storedLines: new Map(this.#storedLines),
			provenance: cell,
			journal: this.#journal,
			provenanceWholeRevision,
			provenancePatchRevision,
			provenanceInvalid,
			lineMaskEpochs,
			recordMaskEpochs,
			patchMasks,
			untrustedEntries,
			acceptedEntryPatchRevisions,
			oversizedLines: new Set(this.#oversizedLines),
			coldStore: this.#coldStore,
			coldCutModel: this.#coldCutModel,
			history: this.#history && { ...this.#history },
			leftSessions: new Map(this.#leftSessions),
		};
	}

	/**
	 * Create an independent manager for the current logical session and branch.
	 * The clone shares the storage backend but owns its entry index and writer, so
	 * callers can finish session-owned work after this manager switches elsewhere.
	 * Set `persist` false when the original session is intentionally being dropped.
	 */
	cloneCurrentSession(options?: { persist?: boolean }): SessionManager {
		const persist = options?.persist ?? this.#persist;
		const clone = new SessionManager(this.#cwd, this.#sessionDir, persist, this.#storage, this.#coldStoreEnabled);
		clone.#storeMasking = this.#storeMasking;
		clone.#suppressBreadcrumb = true;
		// The clone left no session: the sessions this manager left stay its own.
		const snapshot = { ...this.#captureState(), leftSessions: undefined };
		clone.restoreState(
			persist
				? snapshot
				: {
						...snapshot,
						sessionFile: undefined,
						unreadJournal: undefined,
						forkDebts: [],
						forkBases: new ForkBaseStore(),
						forkTakenIn: false,
					},
		);
		if (!persist) {
			clone.#expectedDiskSize = null;
			clone.#oversizedLines = new Set();
			clone.#fileIsCurrent = false;
			clone.#rewriteRequired = false;
			clone.#durable = undefined;
			clone.#forceFileCreation = false;
		} else if (this.#sessionClaim?.release) {
			// A clone of the manager that holds this journal's claim is that
			// writer handing the journal over, not a second writer on it:
			// `BashRunner.beginSessionTransition` clones just before the host
			// moves to another session, and `newSession` does the same. Without
			// this the clone's first append is refused by the one-writer rule and
			// the detached work goes to a sibling file nobody reads — and on a
			// backend whose full rewrites fail, nowhere at all.
			//
			// Its OWN slot, never a copy of this manager's claim record: two
			// managers sharing one release closure would each disarm the other,
			// so the first of them to switch away or close would leave the
			// journal reading `free` while the other still appends to it, and
			// that is exactly the live-journal-offered-as-parked state this
			// change exists to end.
			clone.#writerOwned = this.#writerOwned;
			clone.#claimSession({ handover: true });
			// Remember which journal went where, so coming back to this session
			// while the clone still writes it is not refused as a second writer
			// ({@link #reclaimsJournalHandedToClone}).
			if (clone.#sessionClaim?.release && clone.#sessionFile) {
				// Entries are read lazily, so drop the ones whose clone is gone here
				// rather than let a long-lived manager accumulate one per session it
				// ever cloned.
				for (const [id, handed] of this.#journalsHandedToClones) {
					if (handed.clone.deref() === undefined) this.#journalsHandedToClones.delete(id);
				}
				this.#journalsHandedToClones.set(clone.#sessionId, {
					sessionFile: clone.#sessionFile,
					clone: new WeakRef(clone),
				});
			}
		}
		return clone;
	}

	restoreState(snapshot: SessionManagerStateSnapshot): void {
		const previousSessionFile = this.#sessionFile;
		// A rollback is uncertain: what ran while the snapshot was out is not known to be undone.
		this.#dropStartedSessionFile();
		this.#rollbacks++;
		this.#closeWriterEventually();
		this.#diskTail = Promise.resolve();
		this.#clearDiskError();

		this.#cwd = snapshot.cwd;
		this.#sessionDir = snapshot.sessionDir;
		this.#journalHolder.restore({
			path: snapshot.sessionFile,
			sessionId: snapshot.sessionId,
			debts: snapshot.forkDebts,
		});
		this.#expectedDiskSize = snapshot.expectedDiskSize;
		// A restored state is no read this manager adopted: the claim judges it by its size. One captured while a claim
		// still owed the read it adopted its check owes it again, on that read: no write stated a size since the read.
		this.#adoptedRead = undefined;
		this.#claimRecheck = undefined;
		const owed = snapshot.claimRecheck;
		if (owed && owed.read.file === snapshot.sessionFile) {
			this.#adoptedRead = owed.read;
			this.#claimRecheck = { file: owed.read.file, sessionId: snapshot.sessionId, leaf: owed.leaf, run: undefined };
		}
		// A journal the snapshot could not read is unread for whoever restores it: a clone writing that journal, and
		// a rollback to this state, read it before they state a size for it.
		this.#unreadJournal = snapshot.unreadJournal;
		this.#forkDebts = [...snapshot.forkDebts];
		this.#forkBases = snapshot.forkBases.copy();
		this.#forkTakenIn = snapshot.forkTakenIn;
		this.#forkReconcileRetried = false;
		this.#contentRevision++;
		this.#localEntryChanges = new Map(snapshot.localEntryChanges);
		// The clone's own change numbers continue the ones it inherits: a change it makes must not take the number
		// of one it was handed, or a body that carried the older change would clear the newer one's mark.
		for (const change of this.#localEntryChanges.values())
			this.#localChangeSeq = Math.max(this.#localChangeSeq, change.seq);
		this.#oversizedLines = new Set(snapshot.oversizedLines);
		this.#fileIsCurrent = snapshot.onDisk;
		this.#rewriteRequired = snapshot.needsRewrite;
		this.#forceFileCreation = snapshot.onDisk;
		this.#draftOnlySessionCleanupArmed = snapshot.draftOnlySessionCleanupArmed;
		this.#fallbackRuntimeOnly = snapshot.fallbackRuntimeOnly;
		// A completed moveTo drops the stash, so a rollback restores it here.
		this.#taskSiblingCandidate = snapshot.taskSiblingCandidate;
		// A snapshot holds the entries from the cut on and its own pending foreign patch state.
		this.#history = snapshot.history && { ...snapshot.history };
		this.#historyLoad = undefined;
		this.#applyEntries(snapshot.header, [...snapshot.entries]);
		// The leaf the snapshot had, not the newest entry the replay above leaves it on.
		if (snapshot.leafId === null || this.#index.has(snapshot.leafId)) this.#index.setLeaf(snapshot.leafId);
		this.#storedLines = new Map(snapshot.storedLines);
		// Replace (never merge) provenance cell and per-entry provenance classes from the snapshot.
		this.#journalProvenance = snapshot.provenance;
		this.#journal = snapshot.journal;
		this.#provenanceWholeRevision = snapshot.provenanceWholeRevision;
		this.#provenancePatchRevision = snapshot.provenancePatchRevision;
		this.#provenanceInvalid = snapshot.provenanceInvalid;
		this.#ownActiveWholeTokens.clear();
		this.#ownActivePatchTokens.clear();
		this.#lineMaskEpochs = new WeakMap();
		this.#recordMaskEpochs = new WeakMap();
		this.#patchMasks = new WeakMap();
		this.#recordedHere = new WeakSet();
		this.#untrustedEntries = new WeakSet();
		this.#acceptedEntryPatchRevisions = new WeakMap();
		for (const entry of snapshot.entries) {
			const lineEpoch = snapshot.lineMaskEpochs.get(entry);
			if (lineEpoch !== undefined) this.#lineMaskEpochs.set(entry, lineEpoch);
			const recordEpoch = snapshot.recordMaskEpochs.get(entry);
			if (recordEpoch !== undefined) this.#recordMaskEpochs.set(entry, recordEpoch);
			const patched = snapshot.patchMasks.get(entry);
			if (patched !== undefined) {
				this.#patchMasks.set(entry, {
					changed: patched.changed,
					...(patched.restoredProvenance ? { restoredProvenance: true } : {}),
					records: patched.records.slice(),
				});
			}
			if (snapshot.untrustedEntries.has(entry)) this.#untrustedEntries.add(entry);
			const acceptedPatchRev = snapshot.acceptedEntryPatchRevisions.get(entry);
			if (acceptedPatchRev !== undefined) this.#acceptedEntryPatchRevisions.set(entry, acceptedPatchRev);
		}
		// The copy holds the same entries in the same order, so the file still
		// holds the snapshot's durable prefix of it.
		const durable = snapshot.durable;
		this.#durable = durable
			? durableFrontier(this.#entriesGeneration, durable.count, durable.size, durable.readEnd)
			: undefined;
		this.#adoptColdStore(snapshot.coldStore);
		// A rollback leaves the agent's context the one built for this model (a
		// switch restores it, a move keeps it), so the cut `#applyEntries` marked
		// stale, recomputed at the next build or recool, keeps whole what that
		// context holds.
		this.#coldCutModel = snapshot.coldCutModel;
		this.#additionalDirectories = snapshot.header.additionalDirectories ?? [];
		this.#sessionName = snapshot.sessionName;
		// A rolled-back switch gives up the claim it took on the session it opened.
		const claim = this.#sessionClaim;
		if (claim && claim.sessionId !== this.#sessionId) {
			claim.release?.();
			this.#sessionClaim = undefined;
		}
		// The sessions left go back to what they were at the snapshot: a transition that rolls back left none. The mark
		// goes on counting, so a reader that took one meanwhile still sees each later leave.
		if (snapshot.leftSessions) {
			this.#leftSessions.clear();
			for (const [file, left] of snapshot.leftSessions) this.#leftSessions.set(file, left);
		}

		this.#titleSource = snapshot.titleSource;
		this.#titleUpdatedAt = snapshot.titleUpdatedAt;
		this.#hasTitleSlot = snapshot.hasTitleSlot;
		this.#artifactManager = null;
		this.#artifactManagerSessionFile = null;
		this.#adoptedArtifactManager = null;

		if (this.#sessionFile) this.#rememberBreadcrumb(this.#cwd, this.#sessionFile);
		// The restored session is the one this manager's agent loop now writes.
		if (this.#writerOwned) this.#claimSession();
		this.#notifySessionFileChanged(previousSessionFile);
	}

	/**
	 * Undo a {@link moveTo} using a {@link captureState} snapshot: rename the
	 * session and artifacts back into the captured bucket, then restore the
	 * captured metadata (cwd, header, additionalDirectories) and the stashed
	 * sibling candidate the forward move dropped. The entries, the leaf and
	 * the title stay as they are, a record another writer appended that the
	 * move took in among them, and the rename such a record gives (a move
	 * changes no title). The session file goes back
	 * to the snapshot's own key: on a store that keeps keys as given, a
	 * relative key's session would otherwise land at the absolute key the
	 * resolved directory and its name make, apart from the key the restored
	 * state, its claim and its stored tree name (file storage resolves both to
	 * one file, and moves there as before). The captured header is
	 * persisted after relocation so a fresh open of the source session sees the
	 * pre-move metadata, including workspace roots the move filtered out.
	 * Rollbacks must not re-enter forward-move hooks, so this bypasses
	 * AgentSession entirely. When the move back fails, the manager names the
	 * file where the journal is ({@link moveTo} names it, also when its own undo
	 * could not move the journal back), and the error says where: restoring the
	 * snapshot with the journal elsewhere would split the transcript across a
	 * recreated source and the stranded target. A move back that failed with
	 * the journal at the snapshot's file (a tree it could not put back) restores
	 * the captured metadata as a landed one does, and then rejects. A move off
	 * during either move (another writer changed the journal or took its lease,
	 * see {@link #moveOffSessionFile}) is not undone: the session left that
	 * journal for a sibling with a new id. The manager names the sibling where
	 * the move back put it, with its id, keeps that leave in
	 * {@link getLeftSessions}, and restores the rest of the captured metadata
	 * under the sibling's identity.
	 */
	async rollbackMove(snapshot: SessionManagerStateSnapshot): Promise<void> {
		let moveBackError: unknown;
		try {
			const targetSessionDir = snapshot.sessionFile ? path.dirname(snapshot.sessionFile) : snapshot.sessionDir;
			// Only the original session goes back to its exact key. SQL also derives the lease from that key's
			// basename, so a sibling must bring its own basename back. A write during the move back's awaits can move
			// the session off to a sibling, so #moveTo decides which with the id the session has after its last await.
			if (this.#storage instanceof FileSessionStorage) await this.moveTo(snapshot.cwd, targetSessionDir);
			else {
				const exactKey = snapshot.sessionFile
					? { sessionId: snapshot.header.id, sessionFile: snapshot.sessionFile }
					: undefined;
				await this.#moveTo(snapshot.cwd, targetSessionDir, exactKey);
			}
		} catch (error) {
			moveBackError = error;
		}
		// With the journal elsewhere than the snapshot's file, restoring the snapshot would name a file the journal is
		// not in: the manager keeps naming where it is. At the snapshot's file (the move back landed, or it failed after
		// its rename and its own undo could not move the journal off again), what the move changed goes back: the cwd,
		// the directory, the file, the header (its title aside), and the runtime-only fallback and stashed sibling
		// candidate it dropped. The entries, the leaf and the journal state stay as the move back left them: it
		// published those entries, and #expectedDiskSize describes that body. The entries can hold more than the
		// snapshot's: a record another writer appended that either move took in, which a rewrite of the snapshot's
		// entries against that size would erase. A move changes no title, so the title stays too: a rename such a
		// record gave (#takeStandingTitle) is the session's, which the snapshot's older title would overwrite in the
		// title slot.
		if (moveBackError === undefined || this.#sessionFile === snapshot.sessionFile) {
			const current = this.#captureState();
			// A move off during either move left the snapshot's session for a sibling with a new id, which the move back
			// carried into the snapshot's directory. That leave stands, as a move off at any other write does: the journal
			// left is another writer's now, or holds another session. The manager keeps the sibling's id, its file and
			// the record of the leave, and takes the snapshot's metadata under that id. The snapshot's id and file would
			// put a second journal of the session left beside it, and leave any journal the move back wrote for the
			// sibling to nobody.
			const leftForSibling = current.header.id !== snapshot.header.id;
			let header: SessionHeader = {
				...snapshot.header,
				title: current.header.title,
				titleSource: current.header.titleSource,
			};
			if (leftForSibling) {
				// The identity a move off gives the sibling (#moveOffSessionFile), which has no continuationOf.
				const { id, timestamp, parentSession, providerPromptCacheKey } = current.header;
				const { continuationOf: _continuationOf, ...metadata } = header;
				header = { ...metadata, id, timestamp, parentSession, providerPromptCacheKey };
			}
			this.restoreState({
				...current,
				cwd: snapshot.cwd,
				sessionDir: snapshot.sessionDir,
				sessionFile: leftForSibling ? current.sessionFile : snapshot.sessionFile,
				header,
				fallbackRuntimeOnly: snapshot.fallbackRuntimeOnly,
				// The stash is the pre-move conversation's, which the move off dropped.
				taskSiblingCandidate: leftForSibling ? current.taskSiblingCandidate : snapshot.taskSiblingCandidate,
			});
			// Persist the captured header so disk and memory agree after a fresh open.
			if (this.#persist && this.#sessionFile) {
				this.#durable = undefined;
				this.#forceFileCreation = true;
				this.#rewriteRequired = true;
				await this.#rewriteAtomically();
			}
		}
		if (moveBackError !== undefined) {
			throw new Error(
				`could not relocate the session back to ${snapshot.sessionDir} (${describeThrown(moveBackError)}); the session file remains at ${this.getSessionFile()}`,
			);
		}
	}
	/**
	 * Switch to a different session file (resume / branch). With `claim`, on
	 * a storage that confirms claims (SQL storage), it first takes the
	 * session's lease, waiting up to `claim.waitMs` for another holder's to go
	 * or expire, and only then loads it and takes its id: while it waits this
	 * manager still reports the session it had. A session another process
	 * still holds then moves to a sibling with a new id in the same step (or,
	 * under `OMP_SESSION_EXCLUSIVE=1`, stops), so the held id is never this
	 * manager's. A session that stopped under `OMP_SESSION_EXCLUSIVE=1`, also
	 * during this switch, opens no other: the switch rejects with
	 * {@link SessionExclusiveStopError} and records no session as left.
	 * Entries of the session left that wait for a key-indexed store to load
	 * its file are written to it first; when that load fails, the switch
	 * rejects with the failure and changes nothing. With `admit` (a host whose
	 * extension declarations are bound, as a switch's are), a resume record
	 * this build refuses is refused before the session is adopted, again
	 * after the awaits of the load and still before the adoption, and a last
	 * time at the end (its workspace probe and its drains run while another
	 * caller can bind a declaration or change a reducer's setting). That last
	 * check and the first notification are one step, with no await between
	 * them, so no reader meets a record refused after it; a reader scheduled
	 * inside the whole read that check starts does meet the session on its
	 * cut, which is why the check before the adoption exists, and why a
	 * render shows what it last showed (status-line/host.ts). The record
	 * stays as it is stored until the session's next compaction writes one
	 * this build reads.
	 */
	async setSessionFile(
		sessionFile: string,
		options?: { claim?: { waitMs?: number; onWait?: (holder: SessionClaimHolder) => void }; admit?: boolean },
	): Promise<void> {
		if (this.#exclusiveStop) await this.#refuseSwitchAfterStop(this.#exclusiveStop);
		const previousSessionFile = this.#sessionFile;
		const leftMark = this.#leftSessionsMark;
		const switched: { left?: { id: string; file: string } } = {};
		await this.#setSessionFileClaiming(sessionFile, options?.claim, switched, options?.admit === true);
		const left = switched.left;
		// Keyed by the file, and recorded whatever the id: a switch to another file of the same session id leaves
		// the first file behind all the same, and a subagent of it can still write there.
		// A reload of the key this manager already holds leaves nothing, so it records nothing: a current path is
		// in the close's scope as the current path, and a departure entry for it would outlive the switch that
		// never happened.
		if (left && left.file !== this.#sessionFile) this.#recordLeftSession(left.id, left.file);
		// The paths this switch left settle before it returns: the session left and each sibling or fork a move off it
		// made, their writes and the releases of the claims that fence them. A drain of one path waits for that path
		// alone, so the drains of this manager's current file during the switch no longer cover them; no other
		// session's writes are waited for.
		const leftPaths = new Set(this.getLeftSessions(leftMark).map(entry => entry.file));
		if (previousSessionFile !== undefined && previousSessionFile !== this.#sessionFile)
			leftPaths.add(previousSessionFile);
		for (const file of leftPaths) {
			try {
				await this.#storeWait("drain", `${SESSION_WAIT.pathDrain} ${file}`, file, () => this.#storage.drain(file));
			} catch (error) {
				// The drain TAKES the path's failure out of the store, so this line is its only record: this manager
				// has gone on in another session and latches nothing of the one it left, and the store keeps nothing.
				logger.warn("A switch took a write failure out of the session store for a session it left", {
					left: file,
					path: this.#storage.refusalPath?.(error) ?? file,
					sessionFile: this.#sessionFile,
					error: toError(error).message,
				});
			}
		}
		// The check and the notification below are one step: an await between them would let a declaration change
		// after the check (a microtask a reader queues), which is what the check is for. A refused record is read
		// whole first, and a session that holds every entry cannot be refused after that; a reader scheduled inside
		// that read still meets the cut, which the check before the adoption above keeps rare and a render survives.
		const refusal = options?.admit === true ? this.#resumeRecordRefusal() : undefined;
		if (refusal) await this.loadHistory(refusal);
		this.#notifySessionFileChanged(previousSessionFile);
	}

	/**
	 * The key `file` names in `storage`, which the bytes and the claims of a session opened there both use. File
	 * storage resolves every path against cwd, and a path already in its resolved form names itself. Another storage
	 * keeps a path it holds as a key exactly as given (a relative key, or an absolute one spelled another way), and a
	 * path it does not hold yet as given too when the explicit `parentSession` key's own artifacts prefix
	 * ({@link artifactsKeyPrefix}) starts it: a new subagent transcript stays in its parent's tree, where the parent's
	 * copy, move and delete find it and a revive by that key reopens it. Any other path resolves as file storage
	 * resolves it: a relative path reaches the session the store keeps under its absolute key, and a new session starts
	 * under the absolute key. Before `exists` tests a noncanonical spelling, refresh only that key's metadata so another
	 * process's creation or deletion is visible. The store's record of its keys answers (`exists`); the transcript is
	 * not read.
	 */
	static async #sessionKey(file: string, storage: SessionStorage, parentSession?: string): Promise<string> {
		const resolved = path.resolve(file);
		if (storage instanceof FileSessionStorage || resolved === file) return resolved;
		await storage.refresh?.({ paths: [file] });
		if (await storage.exists(file)) return file;
		const parentDir = artifactsDirectoryFor(parentSession);
		return parentDir !== null && file.startsWith(artifactsKeyPrefix(parentDir)) ? file : resolved;
	}

	async #setSessionFileClaiming(
		sessionFile: string,
		claim: { waitMs?: number; onWait?: (holder: SessionClaimHolder) => void } | undefined,
		switched: { left?: { id: string; file: string } },
		admit: boolean,
	): Promise<void> {
		// A check the claim owes the session this manager leaves lands what waited for it there first.
		await this.#claimRecheckSettled();
		const storage = this.#storage;
		if (!claim || !this.#persist) return this.#setSessionFile(sessionFile, { switched, admit });
		if (!storage.acquireSessionClaim) {
			// A store that claims at once (file storage) takes the claim again after the load. A reread of the session
			// this manager holds under a live claim keeps it through the load instead, as the path below does.
			const rereadsOwn =
				this.#sessionFile !== undefined &&
				this.#sessionClaim?.sessionId === this.#sessionId &&
				this.#sessionClaim.release !== undefined &&
				sameJournal(storage, this.#sessionFile, sessionFile);
			return this.#setSessionFile(sessionFile, { switched, keepClaim: rereadsOwn, rereadsOwn, admit });
		}
		// The claim is taken on the key the switch loads, so it never lands on another session's absolute key.
		const key = await SessionManager.#sessionKey(sessionFile, storage);
		// An append to this file still running (a stopped work pool's discards, `appendCustomEntriesToFile`) writes
		// as the journal's writer: let it land before this switch takes the writer claim, or the two meet, and the
		// append's session or this one moves to a sibling.
		await SessionManager.#pendingAppends.get(path.resolve(key));
		const sessionId = await readSessionHeaderId(key, storage);
		if (!sessionId) return this.#setSessionFile(key, { switched, admit });
		// A reload of the session this manager holds keeps its own claim through the load: a write in between (a work
		// pool's record; a reload cancels no jobs) takes that claim, not the switch's handover slot, which is the only
		// one left once the manager gives its own back and which a write's claim cannot share. The adoption then lets
		// the switch's duplicate slot go.
		const rereads = this.#rereadsItsOwnSession(sessionId, key);
		let holder: SessionClaimHolder | undefined;
		let release: (() => void) | null;
		for (;;) {
			holder = undefined;
			release = await storage.acquireSessionClaim(sessionId, key, {
				waitMs: claim.waitMs,
				onWait: found => {
					holder = found;
					claim.onWait?.(found);
				},
				writer: true,
				handover: rereads || this.#reclaimsJournalHandedToClone(sessionId, key),
				onLost: () => this.#onSessionClaimLost(sessionId),
			});
			// An append that started while the claim was taken would meet it: give the claim back, let the append
			// land, and take it again. A refused claim holds no writer slot and waits no more: the adoption moves off.
			const pending = SessionManager.#pendingAppends.get(path.resolve(key));
			if (!pending || !release) break;
			release();
			await pending;
		}
		// The claim is this call's until the load adopts it with the id: every other way out lets it go, a throw, a
		// file that holds another session by then, or one emptied since its header was read (a new session starts
		// there, under an id of its own).
		const claimed = { sessionId, release, holder, adopted: false };
		try {
			await this.#setSessionFile(key, { claimed, switched, keepClaim: rereads, rereadsOwn: rereads, admit });
		} finally {
			if (!claimed.adopted) release?.();
		}
	}

	/**
	 * Switch to, or read again, `sessionFile` ({@link #loadSessionFile}). The started mark ({@link startedSessionFile})
	 * goes, but for a reread of the session this manager holds under its live claim (`rereadsOwn`, a reload) that ends
	 * holding that claim: another writer could have taken the session while it was unclaimed. A reread that adopts
	 * another session id ends the mark too ({@link startedSessionFile} checks the id), and a load that fails drops it.
	 */
	async #setSessionFile(sessionFile: string, options?: SetSessionFileOptions): Promise<void> {
		const reread = options?.rereadsOwn === true && this.startedSessionFile();
		if (!reread) this.#dropStartedSessionFile();
		try {
			await this.#loadSessionFile(sessionFile, options);
		} catch (error) {
			this.#dropStartedSessionFile();
			throw error;
		}
		if (!reread) return;
		const claim = this.#sessionClaim;
		if (claim?.sessionId !== this.#sessionId || claim.release === undefined) this.#dropStartedSessionFile();
	}

	async #loadSessionFile(sessionFile: string, options?: SetSessionFileOptions): Promise<void> {
		// An append to this file that is still running (a stopped work pool's discards) lands first,
		// so the session loads it and its next entry follows it. `#open` waits before its own load.
		if (!options?.appendsAwaited) await SessionManager.#pendingAppends.get(path.resolve(sessionFile));
		// Let the old session finish a queued rewrite before its entries and claim are replaced.
		await this.#pendingWholeRewrite;
		// Entries that wait for the store to load the session file are written to it before the switch leaves it; when
		// that load fails, the switch rejects with the failure, as flush() does, and changes nothing.
		const loadFailure = await this.#writeEntriesWaitingForLoad();
		if (loadFailure) throw loadFailure;
		await this.#drainWrites();
		// A queued write's conflict the drain met starts a recovery (#recoverQueuedConflict): it keeps the other
		// writer's entries and publishes the transcript again, or moves this session to a sibling. Let it finish, as
		// flush() does, before the switch gives up the claim and reads the session it leaves: its entries are then
		// published and its sibling is the session left. Bound: one wait per recovery of a chain, which ends by its
		// (MAX_WRITE_CONFLICT_RECOVERIES + 1)th, as that one moves the session off as contested. A recovery still
		// running past the bound reports what it could not publish (#recoverQueuedConflict).
		for (let pass = 0; this.#queuedConflictRecovery && pass <= MAX_WRITE_CONFLICT_RECOVERIES; pass++) {
			await this.#queuedConflictRecovery;
		}
		// A title the session left owes (a take-in on a journal with no slot waits for a whole write) is stored there
		// before the switch gives up its claim: none of it is the next session's.
		await this.#storeTitleOfSessionLeft();
		// A write the drain or a recovery was the first to see refused can stop the session: it stays the session the
		// stop judges, and the switch leaves nothing.
		if (this.#exclusiveStop) await this.#refuseSwitchAfterStop(this.#exclusiveStop);
		// What the drain left: a write while the switch loads shows as new disk work (see the load below).
		let drainedTail = this.#diskTail;
		this.#clearDiskError();
		this.#draftOnlySessionCleanupArmed = false;
		// A switch gives up the previous file. Opening claims nothing: the first
		// write does, or claimOpenedSession(), so inspecting a session never counts
		// as owning it. A reread of the same session under its claim keeps it. A
		// manager a running agent loop owns re-claims the new file below.
		if (!options?.keepClaim) {
			this.#sessionClaim?.release?.();
			this.#sessionClaim = undefined;
			this.#forgetMoveOffs();
		}
		const switching = options?.switched !== undefined;
		if (options?.switched) {
			// Until the load below sets the new file, a write lands in the session left, and a move off it (a write's,
			// a lease loss's, a follow's or a recovery's) records the sibling it makes there (see #activeSwitch).
			this.#activeSwitch = options.switched;
			// A transcript adopted under a refused claim that no follow has forked or moved yet was never this
			// manager's (see #heldAdoptionFile).
			if (this.#sessionFile && this.#heldAdoptionFile !== this.#sessionFile) {
				options.switched.left = { id: this.#sessionId, file: this.#sessionFile };
			}
		}

		const priorSessionId = this.#sessionId;
		const priorSessionFile = this.#sessionFile;
		const priorStamp = priorSessionFile === undefined ? undefined : carriedJournalStamp(this.#header);
		const priorCellBeforeRead = {
			cell: this.#journalProvenance,
			wholeRevision: this.#journalProvenance.wholeRevision,
			patchRevision: this.#journalProvenance.patchRevision,
			quiescent: this.#journalProvenance.activeWholeWrites === 0 && this.#journalProvenance.activePatches === 0,
			// Read with the cell: a write during the load can move this manager to a sibling, another journal.
			journal: this.#journal,
		};
		const peerCellsBeforeRead = new Map<
			string,
			{ cell: JournalProvenance; wholeRevision: number; patchRevision: number; quiescent: boolean; journal: Journal }
		>();
		let resolvedSessionFile: string;
		let loaded: LoadedTranscript | undefined;
		let headerCwd: string | undefined;
		let headerCwdEnterable = false;
		let reprobed: SetSessionFileOptions["opened"];
		let recordedCwd: string | undefined;
		try {
			const refreshWithRead = readsRefreshing(this.#storage);
			// An earlier probe is only a strategy hint; the refreshing visit below must read the current bytes.
			const preloaded = refreshWithRead ? undefined : options?.preloaded;
			// A refreshing store opens with one refreshing read, so it takes no tail read (#loadTranscriptTail): it
			// reads the whole session, and its stored row with it.
			const tailRead = !refreshWithRead;
			// `gc --archive` leaves cold transcripts gzipped outside the sessions
			// tree. Bring one back to its own path before anything reads or appends
			// to it: the writer appends raw JSONL, so a `.jsonl.gz` must never
			// become this manager's session file.
			// The key the store keeps the session under (#sessionKey): on a store that keeps keys as given, a relative
			// key it holds, or a new subagent transcript under its parent's own prefix, as given. A same-path whole
			// probe (`preloaded`, from #open) already selected that key: adoption keeps it without resolving it again.
			const requestedFile = preloaded
				? sessionFile
				: await SessionManager.#sessionKey(sessionFile, this.#storage, options?.newSession?.parentSession);
			resolvedSessionFile = isArchivedSessionPath(requestedFile)
				? (await restoreArchivedSession(requestedFile)).sessionPath
				: requestedFile;
			// Keep this point read after pending writes, claim release and archive restoration. On Redis it reads
			// the transcript and its stored row together; neither the resolver nor #open's earlier workspace probe
			// can supply this row because another writer may have changed the file while those calls yielded.
			// Otherwise a key-indexed store answers the synchronous calls on the session file only for a path it
			// loaded: read it by its key, anew even when an earlier load of its directory holds it, so a file another
			// process wrote since that load opens as stored, never as missing. `open`'s probe made that read of the
			// path it names, and read the transcript it hands over whole (`preloaded`) right after it, so the entries
			// and the index come from one read: load keeps that snapshot unless its scope was released, and only a
			// release since then can have let go of the key, and the load reads it again then. Its directory is not
			// loaded; a call on another path loads that path, or the directory it lists.
			if (preloaded && resolvedSessionFile === sessionFile) {
				await this.#storage.load?.({ paths: [resolvedSessionFile] });
			} else if (!refreshWithRead) {
				await this.#storage.refresh?.({ paths: [resolvedSessionFile] });
			}
			this.#holdPath(resolvedSessionFile);
			for (const handedId of this.#journalsHandedToClones.keys()) {
				const liveClone = this.#liveHandedClone(handedId, resolvedSessionFile);
				if (liveClone) {
					const peerCell = liveClone.#journalProvenance;
					peerCellsBeforeRead.set(handedId, {
						cell: peerCell,
						wholeRevision: peerCell.wholeRevision,
						patchRevision: peerCell.patchRevision,
						quiescent: peerCell.activeWholeWrites === 0 && peerCell.activePatches === 0,
						journal: liveClone.#journal,
					});
				}
			}
			// A session that holds a compaction is read from its newest compaction's cut on, its older entries left
			// for loadHistory(); an archived copy, and a transcript the caller already read whole, are read whole. So
			// is one whose claim another process refused: the adoption below moves it to a sibling (or its parent
			// follow does), published whole, before any await could read the entries before a cut.
			const refusedClaim = options?.claimed?.release === null;
			let tail =
				!tailRead || preloaded || resolvedSessionFile !== requestedFile || refusedClaim
					? undefined
					: await this.#loadTranscriptTail(resolvedSessionFile);
			// A host whose declarations are bound (`admit`) checks the record as admitHistory() does, before the
			// session is adopted: a refused one is read whole, so nothing that sees the session meets it.
			const admission = tail && options?.admit ? admissionRefusal(tail) : undefined;
			if (admission) {
				SessionManager.historyFallbacks[admission] = (SessionManager.historyFallbacks[admission] ?? 0) + 1;
				tail?.coldStore?.close();
				tail = undefined;
			}
			loaded =
				tail ??
				(await this.#loadTranscript(resolvedSessionFile, {
					throwIfMissing: options?.throwIfMissing,
					preloaded,
					refresh: refreshWithRead,
					prove: true,
				}));
			// The checks below judge the transcript the switch adopts, and they judge every read of it: a read the path
			// no longer holds is read again, a cut whose record the last of them refuses is read whole again, and the
			// switch goes back to the first check with that read. Its workspace is chosen from it, the writes made while
			// it was read land, and an exclusive stop met meanwhile refuses the switch, as for the first read: another
			// writer can replace the transcript, and the session left can stop, during a later read as during the first.
			// A cut the path no longer holds is read from the cut once more, then whole; a whole read the path no longer
			// holds is read whole again, at most RACED_READ_RETRIES times, and then the switch fails as raced
			// (SessionReadConflictError), having adopted nothing. A whole read holds every entry, which no record can
			// refuse. A first read that its path's revision binds takes no fingerprint (#streamTranscript): one whose
			// revision moved has nothing to check it by, and is read again. A whole read made again after a read whose
			// revision moved takes the fingerprint (`prove: "again"`): where its revision moves too, the check below
			// reads the session once more (#readStillHeld) and adopts it where that read gives the same fingerprint, so
			// a change of metadata alone during every read (a mode, an owner, the times) is adopted, while one of the
			// bytes is read again within the bound above.
			let rereadCut = false;
			let wholeReads = loaded.history ? 0 : 1;
			for (;;) {
				// Every await of the load runs before the new file is set, so the file, the id and the entries change in
				// one step: a write in between would claim the session left's id at the new file's path. The load itself
				// migrates the entries, applies their prune and patch records, and gives the blobs they name their
				// reference rows (see #loadTranscript).
				// Another writer can replace the transcript between `open`'s header probe and this load, which reads it
				// again: the workspace then comes from the header loaded here (#openWorkspace, set with the new file
				// below), so whether its cwd can be entered is read even when that cwd is this manager's.
				const opened = options?.opened;
				reprobed = opened && loaded.header?.cwd !== opened.probedCwd ? opened : undefined;
				recordedCwd = loaded.header?.cwd;
				headerCwd = recordedCwd ? path.resolve(recordedCwd) : undefined;
				headerCwdEnterable =
					headerCwd !== undefined &&
					(reprobed !== undefined || headerCwd !== path.resolve(this.#cwd)) &&
					(await directoryIsEnterable(headerCwd));
				// A write while the switch loaded went to the session left, or to the sibling a move off it made: let it
				// land there, and a recovery it started finish, before the new file is set, as the drain above did for
				// the writes before. A follow is not waited for: one that moves now is recorded (#activeSwitch), and once
				// the new file is set it moves nothing (#switchedSince). Bound: GAP_DRAIN_PASSES drains. A write's bytes go
				// to the writer of the file it was made at when it is made (#appendToCurrentSessionFile), so a write after
				// the last drain still lands in the session left; only its confirmation is not waited for.
				for (
					let pass = 0;
					pass < GAP_DRAIN_PASSES &&
					(this.#diskTail !== drainedTail ||
						this.#queuedConflictRecovery ||
						this.#pendingWholeRewrite ||
						this.#pendingAppendConfirmations.size > 0);
					pass++
				) {
					await this.#pendingWholeRewrite;
					await this.#drainWrites();
					for (let wait = 0; this.#queuedConflictRecovery && wait <= MAX_WRITE_CONFLICT_RECOVERIES; wait++) {
						await this.#queuedConflictRecovery;
					}
					drainedTail = this.#diskTail;
				}
				// A title such a write took in for the session left (a journal with no slot owes it a whole write) is
				// stored there, before the new file is set: here, ahead of the check, as nothing may await between that
				// check and the adoption.
				await this.#storeTitleOfSessionLeft();
				// The check that decides the adoption (#readStillHeld), after the drains, the last await before it: the
				// store's size is the size read, with the view of a store that is not refreshing brought up to date from
				// the same answer, and a store that names no revision still holds what the read read: by what the read
				// covered, which one statement or script of the store checks against the digests its server computes
				// over the stored units (PostgreSQL, MySQL, Redis; SQLite on its own machine), or by the head and the
				// bytes of a cut, or the whole session, read again (memory storage). One that names revisions is checked
				// below, with no await before the adoption. The claim, once held, runs the check again
				// (#reloadIfWrittenElsewhere).
				const held = await this.#readStillHeld(resolvedSessionFile, loaded);
				// A write in the session left that the gap drains were the first to see refused can stop the session too.
				if (this.#exclusiveStop) await this.#refuseSwitchAfterStop(this.#exclusiveStop);
				// A read is bound to the revision of the session it read (#loadTranscriptTail, #streamTranscript): a path
				// that holds another one now (another writer published a file over it, appended to it or wrote into it
				// since) holds bytes the read did not, and an append after the entries read would name a parent the file
				// does not hold. Such a read is made again, never adopted. A file storage revision names the change time
				// the file system keeps: one that keeps it in whole seconds (ext3, ext4 with 128-byte inodes) on any
				// kernel, and any before Linux 6.13 within one clock tick, can give two writes the same change time, so a
				// write in place of the same size (a title, or another tool's copy over the file) in the second or tick of
				// the write before it can keep the revision, and the switch adopts what it read; the next load reads the
				// bytes the file holds. No await separates this check from the adoption below.
				const current: boolean =
					held &&
					(loaded.revision === undefined || statRevision(this.#storage, resolvedSessionFile) === loaded.revision);
				// Only a read of what the path holds now is judged as the session: a header or an id the path held during
				// the read and holds no more refuses nothing, and the read made again is judged instead.
				if (current && loaded.invalidHeader) {
					throw new Error(
						`Cannot resume session "${resolvedSessionFile}": the session header is missing or malformed. The file was not modified.`,
					);
				}
				if (
					current &&
					options?.expectedSessionId !== undefined &&
					loaded.header?.id !== options.expectedSessionId
				) {
					throw new Error(
						`Session ${options.expectedSessionId} no longer holds journal "${resolvedSessionFile}".`,
					);
				}
				// The workspace probe and the drains above await, and a declaration bound or a reducer's setting changed
				// while they ran leaves a record this build refuses. Read the session whole here, where this manager
				// still holds the session it had and every reader of it reads that one: a refused cut adopted first is
				// what each scheduled reader (a status line's render) meets until a load after the adoption finishes,
				// and a read of it throws where no caller can catch it. No await separates this check from the adoption
				// below once it passes.
				const refusal = current && options?.admit === true && loaded.history ? admissionRefusal(loaded) : undefined;
				if (current && !refusal) break;
				if (refusal) {
					SessionManager.historyFallbacks[refusal] = (SessionManager.historyFallbacks[refusal] ?? 0) + 1;
				}
				const replaced: LoadedTranscript = loaded;
				loaded = undefined;
				replaced.coldStore?.close();
				const again: LoadedTranscript | undefined =
					!current && replaced.history && !rereadCut
						? await this.#loadTranscriptTail(resolvedSessionFile)
						: undefined;
				rereadCut ||= !current && replaced.history !== undefined;
				if (!again && ++wholeReads > RACED_READ_RETRIES + 1)
					throw new SessionReadConflictError(resolvedSessionFile);
				loaded =
					again ??
					(await this.#loadTranscript(resolvedSessionFile, {
						throwIfMissing: options?.throwIfMissing,
						refresh: refreshWithRead,
						prove: current ? true : "again",
					}));
			}
			// A writer a write opened since then is the session left's too: its appends go there.
			if (this.#writer) this.#closeWriterEventually();
			if (reprobed) {
				const workspace = SessionManager.#openWorkspace(
					recordedCwd,
					headerCwdEnterable,
					requestedFile,
					reprobed.sessionDir,
					reprobed.initialCwd,
					this.#storage,
				);
				this.#cwd = workspace.cwd;
				this.#sessionDir = path.resolve(workspace.sessionDir);
			}
			// `SessionManager.open` derived the session dir from the archive path.
			// Follow the transcript home, or /new and /branch would write there.
			if (resolvedSessionFile !== requestedFile && this.#sessionDir === path.dirname(requestedFile)) {
				this.#sessionDir = path.dirname(resolvedSessionFile);
			}
			const leavingFile = this.#sessionFile;
			this.#settleOwedTitle();
			const nextId = loaded.header?.id;
			const held = this.#sessionFile;
			if (nextId !== undefined) {
				if (held === undefined) {
					this.#journalHolder.firstOpen(resolvedSessionFile, nextId);
				} else if (this.#sessionId !== nextId) {
					this.#journalHolder.startSession(resolvedSessionFile, nextId);
					this.#discardForkDebts();
				} else if (loaded.header && carriedJournalStamp(loaded.header) !== carriedJournalStamp(this.#header)) {
					// An unrelated transcript can reuse an id. The old journal's debts must not follow it.
					this.#leaveJournal("replaced", {}, undefined, { adopt: resolvedSessionFile, nothingToOwe: "replaced" });
				} else if (held !== resolvedSessionFile) {
					this.#leaveJournal("contested", {}, undefined, {
						adopt: resolvedSessionFile,
						mechanism: "same-id-load",
					});
					this.#forkTakenIn = false;
				}
			}
			this.#unpublishedFreshPath = undefined;
			this.#freshCollisions = 0;
			// Recorded at the assignment, not only where this switch returns: a failure after this line (a store
			// that refuses the new file's first write) returns without reaching that recorder, and the file left
			// behind would be in no close's wait, though a subagent of it can still write there. The record is
			// keyed by the file, so the later call, which knows the session id this one can only guess, replaces
			// this entry rather than adding a second.
			if (leavingFile !== undefined && leavingFile !== resolvedSessionFile) {
				this.#recordLeftSession(this.#sessionId, leavingFile);
			}
			// A move owed off the file it had is the session left's: the load below is judged afresh.
			this.#moveOffOwed = undefined;
			if (switching) {
				this.#switchGeneration++;
				this.#heldAdoptionFile = undefined;
			}
		} catch (error) {
			// A load this switch does not adopt closes the store of older entry bodies it opened, now, not at a collection.
			loaded?.coldStore?.close();
			throw error;
		} finally {
			if (switching) {
				this.#activeSwitch = undefined;
			}
		}
		const sourceSize = loaded.sourceSize;
		this.#rememberBreadcrumb(this.#cwd, resolvedSessionFile);

		const { header, titleSlot } = loaded;
		if (!header) {
			if (options?.throwIfMissing) {
				throw new Error(
					`Cannot resume session "${resolvedSessionFile}": the session file holds no entries. The file was not modified.`,
				);
			}
			// Explicit but empty/missing path (e.g. a subagent's transcript):
			// start fresh but keep the requested path and materialize the header
			// immediately.
			this.#resetToNewSession(options?.newSession, resolvedSessionFile);
			this.#expectedDiskSize = sourceSize;
			if (await this.#writeNewSessionFile()) this.#fileIsCurrent = true;
			return;
		}

		// Adopt the loaded session's working directory only when it is verifiably
		// accessible. Sessions live in a dir keyed by their cwd, so resuming a
		// session from another project must re-point cwd/sessionDir at that
		// project — but a deleted OR permission-blocked directory (macOS TCC
		// denial) must not be adopted: callers without a cwd-change callback
		// (extension UI, RPC) would otherwise track a directory the process
		// cannot enter. Keep the current cwd so the session stays where the
		// user already is.
		if (headerCwd && headerCwd !== path.resolve(this.#cwd) && headerCwdEnterable) {
			this.#cwd = headerCwd;
			this.#sessionDir = path.dirname(resolvedSessionFile);
			this.#fallbackRuntimeOnly = false;
			this.#rememberBreadcrumb(this.#cwd, resolvedSessionFile);
		} else if (headerCwd && headerCwd !== path.resolve(this.#cwd)) {
			// Header cwd not enterable: keep runtime cwd but mark fallback
			// so workspace changes stay runtime-only until the transcript
			// is relocated.
			this.#fallbackRuntimeOnly = true;
		} else {
			this.#fallbackRuntimeOnly = false;
		}

		const sameAsPriorJournal =
			header.id === priorSessionId &&
			carriedJournalStamp(header) === priorStamp &&
			priorSessionFile !== undefined &&
			sameJournal(this.#storage, priorSessionFile, resolvedSessionFile);
		const reclaimedBeforeRead = peerCellsBeforeRead.get(header.id);
		const lateReclaimedClone =
			!sameAsPriorJournal && !reclaimedBeforeRead
				? this.#liveHandedClone(header.id, resolvedSessionFile)
				: undefined;
		const retainedRead = sameAsPriorJournal ? priorCellBeforeRead : reclaimedBeforeRead;
		if (retainedRead) {
			const cell = retainedRead.cell;
			const quiescentAcrossRead =
				retainedRead.quiescent &&
				cell.activeWholeWrites === 0 &&
				cell.activePatches === 0 &&
				cell.wholeRevision === retainedRead.wholeRevision &&
				cell.patchRevision === retainedRead.patchRevision;
			this.#resetJournalProvenance(cell, !quiescentAcrossRead);
			// A reload of this journal keeps the identity it had before the load; one reclaimed from the clone it was
			// handed to takes the clone's.
			this.#journal = retainedRead.journal;
		} else if (lateReclaimedClone) {
			this.#resetJournalProvenance(lateReclaimedClone.#journalProvenance, true);
			this.#journal = lateReclaimedClone.#journal;
		} else {
			this.#resetJournalProvenance();
			this.#journal = { journalId: header.id };
		}
		this.#adoptLoadedTranscript(header, loaded);
		SessionManager.transcriptLoads[loaded.history ? "partial" : "full"]++;
		this.#expectedDiskSize = sourceSize;
		// What the claim, once held, checks the store still holds (#reloadIfWrittenElsewhere).
		this.#adoptedRead = {
			file: resolvedSessionFile,
			sourceSize,
			revision: loaded.revision,
			proof: loaded.proof,
		};
		this.#oversizedLines = loaded.oversizedLines;
		this.#additionalDirectories = header.additionalDirectories ?? [];
		this.#titleUpdatedAt = titleSlot?.updatedAt ?? header.timestamp;
		this.#hasTitleSlot = titleSlot !== undefined;
		this.#fileIsCurrent = true;
		this.#rewriteRequired = loaded.migrated || loaded.malformedRecords > 0 || loaded.sanitized;
		// Migration assigns ids and parents the file lacks, and a torn record
		// would swallow the next append, so either republishes first. A last
		// record whole but without its line end gets it from the next append:
		// the read tells whether its last byte is one (an empty read needs none),
		// and a read that does not tell leaves that byte for the append to read
		// (#waitsForLineEnd).
		this.#durable =
			loaded.migrated || loaded.malformedRecords > 0 || sourceSize === null
				? undefined
				: durableFrontier(this.#entriesGeneration, this.#entries.length, sourceSize, {
						size: sourceSize,
						lineEnd: sourceSize === 0 || loaded.endsWithLineEnd,
					});
		// Storage holds every entry just read, whether or not the frontier can prove it (see #stopLeftEntriesUnsaved).
		this.#loadedEntries = {
			file: resolvedSessionFile,
			generation: this.#entriesGeneration,
			count: this.#entries.length,
			migrated: loaded.migrated,
		};
		this.#loadedMalformedRecords = loaded.malformedRecords;
		this.#forceFileCreation = true;
		this.#artifactManager = null;
		this.#artifactManagerSessionFile = null;
		if (loaded.sanitized) this.#bodyRevision++;
		// Adopt a lease taken before the load with the id, before any await:
		// nothing observes the id without its claim, or a held id at all.
		const claimed = options?.claimed;
		if (claimed && claimed.sessionId === this.#sessionId) {
			claimed.adopted = true;
			// A write while the switch loaded landed in the session left and claimed it again, or a move off it then
			// claimed the sibling it made: that claim is another id's, not the adopted one. Let it go, or nothing does.
			const prior = this.#sessionClaim;
			if (options?.keepClaim && prior?.sessionId === claimed.sessionId && prior.release && claimed.release) {
				// A reload kept the manager's own claim through the load: the switch's slot duplicates it.
				claimed.release();
			} else {
				if (prior && prior.sessionId !== claimed.sessionId) prior.release?.();
				this.#sessionClaim = { sessionId: claimed.sessionId, release: claimed.release ?? undefined };
			}
			// The held session (or a subagent transcript under a held parent) was never this manager's: the switch leaves
			// the one it had (setSessionFile), so neither the follow's fork nor the move-off records it as left, and a
			// switch away before the follow forks or moves the transcript does not either.
			if (!claimed.release) {
				if (this.#followParentMove({ recordLeft: false })) this.#heldAdoptionFile = this.#sessionFile;
				else {
					this.#leaveJournal(
						"open-elsewhere",
						{ holder: claimed.holder, why: "another omp process holds its lease" },
						undefined,
						{ recordLeft: false, mechanism: "load-claim-refused" },
					);
				}
			}
		}
		// A read adopted while no claim on its session was held owes the claim, once held, its check (#claimRecheck). One
		// adopted under a claim another process holds was never this manager's to write, and owes none: it follows the
		// parent or moves off as above.
		this.#claimRecheck = undefined;
		const adoptedUnder = this.#sessionClaim;
		const heldHere = adoptedUnder?.sessionId === this.#sessionId && adoptedUnder.release !== undefined;
		const heldElsewhere = claimed?.adopted === true && !claimed.release;
		if (this.#storage.claimSession && !heldHere && !heldElsewhere) {
			this.#claimRecheck = {
				file: resolvedSessionFile,
				sessionId: this.#sessionId,
				leaf: this.#index.leafId(),
				run: undefined,
			};
		}
		// The agent loop that owns this manager now writes this journal: claim it
		// here rather than at its first append, so a roster scan cannot offer the
		// adopted transcript as revivable in between.
		if (this.#writerOwned) this.#claimSession();
	}

	/** Adopt the loaded entries and clear writes that belonged to the replaced in-memory bodies. */
	#adoptLoadedTranscript(header: SessionHeader, loaded: LoadedTranscript): void {
		this.#localEntryChanges.clear();
		this.#contentRevision++;
		this.#adoptHeader(header);
		this.#history = loaded.history;
		this.#historyLoad = undefined;
		this.#entries = loaded.entries;
		this.#loadRevision++;
		this.#readRevision++;
		this.#index = loaded.index;
		// The load built the index unfenced, to place the cold boundary on the entries it read; walks now meet the cut.
		if (loaded.history) this.#index.setFence(this.#pathFence);
		this.#resetColdCut(loaded.coldStore, false);
		warnRepairedUsage(loaded.repairedUsage);
		this.#entryBases = new WeakMap();
		this.#rebase(this.#entries);
	}

	/**
	 * Whether the store still holds the read `read` describes, at `filePath`: the check that decides whether a read is
	 * adopted, before the adoption ({@link #loadSessionFile}) and again once the claim is held
	 * ({@link #reloadIfWrittenElsewhere}). A read the store checks by what it covered (a `"cover"` proof) is compared
	 * in one statement or script ({@link sessionSnapshotHolds}), whose answer gives the stored size, the title and the
	 * digest of each stored unit, and from which the view of the path takes the stored size and time, so the size
	 * the next write expects is the stored one. Otherwise a store that is not refreshing first brings its view of the
	 * path up to date, and a read counts only where the stored size is the size read: a read of another size than
	 * the view held, adopted with the view left as it was, fails every write. Then a read bound to a revision is true
	 * here (the caller compares the revision itself), and any other is compared with its proof
	 * ({@link sessionSnapshotHolds}): the read made again on the machine that holds the store. True for a read that
	 * found no session, of which nothing is adopted (the session starts afresh at the path); false for a read with
	 * nothing to check it against.
	 */
	async #readStillHeld(filePath: string, read: AdoptedRead): Promise<boolean> {
		if (read.sourceSize === null) return true;
		if (read.proof?.kind === "cover") return sessionSnapshotHolds(filePath, this.#storage, read.proof);
		if (!readsRefreshing(this.#storage)) {
			await this.#storage.refresh?.({ paths: [filePath] });
			let stored: number | undefined;
			try {
				stored = this.#storage.statSync(filePath).size;
			} catch {
				stored = undefined;
			}
			if (stored !== read.sourceSize) return false;
		}
		if (read.revision !== undefined) return true;
		return read.proof !== undefined && (await sessionSnapshotHolds(filePath, this.#storage, read.proof));
	}

	/**
	 * {@link #readStillHeld} with the revision compare of {@link #reloadIfWrittenElsewhere}, where the store answers at
	 * once: a read bound to a revision on a store that reads its paths live and refreshes no view (file storage) is held
	 * where the path names that revision at the size read. Undefined where only an awaited answer of the store tells.
	 */
	#readStillHeldNow(filePath: string, read: AdoptedRead): boolean | undefined {
		if (read.sourceSize === null) return true;
		if (read.proof?.kind === "cover" || read.revision === undefined) return undefined;
		if (readsRefreshing(this.#storage) || this.#storage.refresh) return undefined;
		try {
			const stat = this.#storage.statSync(filePath);
			return stat.size === read.sourceSize && stat.revision === read.revision;
		} catch {
			return false;
		}
	}

	/**
	 * On file storage, whether the size a write states tells what changed at `filePath` since the read: the path is
	 * still the file the read read (the device and the inode its revision `dev:ino:size:ctime` names), which another
	 * writer's write in place keeps, or the path has another size than the read, which the write's size check meets
	 * as before. A file another process published by rename at the size read is what that size cannot tell.
	 */
	#sizeTellsChange(filePath: string, read: AdoptedRead): boolean {
		if (!(this.#storage instanceof FileSessionStorage) || read.revision === undefined) return false;
		let size: number;
		let revision: string | undefined;
		try {
			({ size, revision } = this.#storage.statSync(filePath));
		} catch {
			return false;
		}
		const [device, inode] = read.revision.split(":");
		const [deviceNow, inodeNow] = revision?.split(":") ?? [];
		return size !== read.sourceSize || (device === deviceNow && inode === inodeNow);
	}

	/**
	 * Read the session at `filePath` from the cut of its newest compaction on, as a resume reads it, in place of
	 * {@link #loadTranscript}: windows read back from its end ({@link #readTranscriptTail}), each one read of one
	 * revision of the session with its head ({@link readSessionCut}), and the header that head gives with the entries
	 * from the cut's first entry on loaded as {@link #streamTranscript} loads a transcript. The header and the entries
	 * are that revision's bytes whatever replaces the session during the read, and the load is bound to the revision
	 * read (`revision`) on a storage that names its revisions (file storage), and else to the head and the bytes it
	 * read (`proof`), which the caller checks the path still holds when it adopts the session (see
	 * {@link #loadSessionFile}). The entries before the cut are fenced off until {@link loadHistory} reads them
	 * ({@link SessionHistory}). Undefined, having kept nothing, where the session is read whole as before: a storage
	 * that cannot read one revision's head with its bytes (memory storage), an
	 * archived copy, a session under twice the first window, a header of another version, no usable compaction (see
	 * {@link #readTranscriptTail}), or an entry a load would migrate or sanitize, which a full rewrite then writes.
	 */
	async #loadTranscriptTail(filePath: string): Promise<LoadedTranscript | undefined> {
		try {
			if (!canReadSessionTail(this.#storage, filePath, this.#storage.statSync(filePath).size)) return undefined;
		} catch {
			// A missing or unreadable path: the full load applies the missing-file rules.
			return undefined;
		}
		const tail = await retryRacedRead(() => this.#readTranscriptTail(filePath));
		if (!tail) return undefined;
		const loaded = await this.#streamTranscript(filePath, {}, undefined, tail);
		if (!loaded?.header || loaded.migrated || loaded.sanitized) {
			loaded?.coldStore?.close();
			return undefined;
		}
		return loaded;
	}

	/**
	 * The suffix windows of {@link #loadTranscriptTail}, each one read of one revision of the session, its head with
	 * its bytes from `size - W` to its end ({@link readSessionCut}, checked against a full rewrite as every chunked
	 * read is), W being {@link SESSION_TAIL_FIRST_WINDOW_BYTES} and then {@link SESSION_TAIL_WINDOW_GROWTH} times the
	 * previous W, until one holds the cut of the newest compaction on the leaf's path ({@link findTailCut}) of the
	 * session its own head names: the header, the title slot, the entries and the revision come from that window's
	 * read alone. Undefined where the session is read whole: a read that gives no head, or no valid header of this
	 * version, the next window would start before half the session, a window holds a malformed record,
	 * {@link findTailCut} says so (no compaction on the path; a record missing, too large, of another version or
	 * unreadable), or a patch or prune record from the cut on names an entry before it, which the record no longer
	 * describes ({@link patchesBeforeCut}). A line that starts with a byte-order mark is a malformed record of a window:
	 * whether the full load of the whole session reads it depends on where it falls in that load's parse
	 * ({@link MarkedRecords}), so the session is read whole. The history's reads of the entries before the cut take such
	 * a record as the full load of the session, of the size read, takes it ({@link fullLoadMarkedRecords}).
	 */
	async #readTranscriptTail(filePath: string): Promise<TranscriptTail | undefined> {
		let size = this.#storage.statSync(filePath).size;
		for (
			let window = SESSION_TAIL_FIRST_WINDOW_BYTES;
			size - window >= size / 2;
			window *= SESSION_TAIL_WINDOW_GROWTH
		) {
			const records: FileEntry[] = [];
			const offsets: number[] = [];
			const read = await readSessionCut(filePath, this.#storage, size - window, (entry, offset) => {
				records.push(entry);
				offsets.push(offset);
			});
			if (!read?.head || read.head.header.version !== CURRENT_SESSION_VERSION || read.malformedRecords > 0) {
				return undefined;
			}
			const { header, titleSlot } = read.head;
			// The history reads the entries before the cut as the full load of the session, of the size read, would.
			const marks = fullLoadMarkedRecords(this.#storage, filePath, read.size);
			const cut = findTailCut(records, header.id);
			if (cut === "full") return undefined;
			if (cut !== "wider") {
				const summary = records[cut.compactionIndex];
				const journalLineage = summaryJournalLineage(header.id, {}, header.summaryJournalLineage);
				if (!summary || invalidSummaryIds(records, { journalLineage }).has(summary.id)) return undefined;
				if (cut.record.cutEntryId !== (records[cut.cutIndex] as SessionEntry).id) return undefined;
				if (patchesBeforeCut(records, cut.cutIndex)) return undefined;
				return {
					header,
					titleSlot,
					entries: records.slice(cut.cutIndex),
					size: read.size,
					endsWithLineEnd: read.endsWithLineEnd,
					revision: read.revision,
					proof: read.proof,
					history: sessionHistoryOf(filePath, header.id, records, offsets[cut.cutIndex]!, cut, marks, {
						from: read.from,
						end: read.size,
						sha256: read.sha256,
						header: historyProofHeader(header),
					}),
				};
			}
			size = read.size;
		}
		return undefined;
	}

	/**
	 * Whether this manager holds every entry of its session: false after a resume read it from its newest
	 * compaction on, until {@link loadHistory} has read the entries before that compaction's cut.
	 */
	isHistoryLoaded(): boolean {
		return this.#history === undefined;
	}

	/**
	 * Why this build refuses the resume record a session read from its newest compaction on was read with, if it does:
	 * the record was built after this clock reads now, or the compaction no longer holds a record this build's
	 * declarations and states can be read under. Synchronous, so a caller can check it and act on it in one step,
	 * with nothing of another caller's between (see {@link setSessionFile}). Undefined for a session read whole.
	 */
	#resumeRecordRefusal(): string | undefined {
		const history = this.#history;
		if (!history) return undefined;
		const compaction = this.#index.get(history.compactionId);
		return Date.now() < history.record.builtAt
			? "clock before record"
			: compaction?.type !== "compaction" || !readResumeRecord(compaction, history.sessionId)
				? "resume declarations or states changed"
				: undefined;
	}

	/** Admit the stored states only after the host has bound its final extension declarations. */
	async admitHistory(): Promise<void> {
		const reason = this.#resumeRecordRefusal();
		if (reason) await this.loadHistory(reason);
	}

	/** Retry only a side-effect-free reader after it asks for history outside the loaded tail. */
	async withHistory<T>(read: () => T): Promise<T> {
		try {
			return read();
		} catch (error) {
			if (!(error instanceof SessionHistoryNotLoadedError) || this.isHistoryLoaded()) throw error;
			await this.loadHistory(error.message);
			return read();
		}
	}

	/**
	 * Read the entries before the newest compaction's cut of a session a resume read from that cut on, once per
	 * manager: the bytes before the line of the cut's first entry in one chunked read, built as a load builds them
	 * (migrated, their usage completed, cold), checked against the compaction's resume record (the entry count, and
	 * the parent of the cut's first entry among them), then put before the entries the manager holds, with the prune
	 * and patch records of the whole session applied to them, and the entry index built again without its fence.
	 * On a record disagreement only, read through the original open window and validate its raw-byte proof and
	 * adopted header before accepting the full parser's older entries, including malformed lines it skipped.
	 * Every feature that reads older entries waits for this load first. Resolves at once for a session read whole.
	 * Rejects without splicing when a read fails or the snapshot proof fails; a later call reads again.
	 */
	loadHistory(reason?: string): Promise<void> {
		const history = this.#history;
		if (!history) return Promise.resolve();
		let load = this.#historyLoad;
		if (!load) {
			if (reason) SessionManager.historyFallbacks[reason] = (SessionManager.historyFallbacks[reason] ?? 0) + 1;
			load = this.#readHistory(history).catch((error: unknown) => {
				if (this.#historyLoad === load) this.#historyLoad = undefined;
				throw error;
			});
			this.#historyLoad = load;
		}
		return load;
	}

	/** {@link loadHistory}'s read of `history`, then the splice into this manager's entries. */
	async #readHistory(history: SessionHistory): Promise<void> {
		const older = await retryRacedRead(async () => {
			const bounded = await this.#readEntriesBeforeCut(history);
			if (bounded) return bounded;
			SessionManager.transcriptLoads.recovery++;
			const recovered = await this.#readEntriesBeforeCut(history, true);
			if (recovered) return recovered;
			throw new Error(
				`The entries before the newest compaction's cut of ${history.file} do not match its resume record: the session was rewritten since it was read.`,
			);
		});
		// A confirmation of an append in flight counts entries from the cut: let those settle before the counts move.
		while (this.#pendingAppendConfirmations.size > 0) {
			await Promise.allSettled(this.#pendingAppendConfirmations);
		}
		// A switch to another session meanwhile leaves this one's entries unread.
		if (this.#history !== history) return;
		this.#spliceHistory(older);
		SessionManager.transcriptLoads.history++;
	}

	/**
	 * The entries of `history`'s session file before its cut, read from its start in one chunked read of its stored
	 * bytes that stops at the cut's line (the stored view the load parses, whose start record gives the title; the
	 * storage fetches nothing past the cut, see {@link SessionStorage.readChunks}) and built as
	 * {@link #streamTranscript} builds them: migrated, their usage completed, the entries before each compaction's
	 * kept start cold, their blob references resolved. The cut's offset, which the suffix read placed, names the same
	 * byte in the stored bytes, since the title the storage lays over a session's head covers only its first bytes.
	 * Undefined when the normal read disagrees with the record: another size, a malformed record, another session's
	 * header, another entry count, or the cut's parent missing. With `recover`, one snapshot through the open window's
	 * end proves the window's raw bytes and the adopted header instead; its full parse may skip damaged older lines
	 * without retaining their count or parent. Both paths keep the parser cap, and use the same entry construction.
	 * Both take a record whose line starts with a byte-order mark as the full load of the whole session takes it
	 * ({@link SessionHistory.markedRecords}). Under the stream parse that depends on where the line falls among the
	 * parse's inputs, which follow the chunks of the read: a prefix that holds one is read again from the chunks the
	 * full load reads (`fullLoadChunks`), which run on past the cut; one that holds none keeps the bounded read.
	 * On a store that publishes later, settle queued writes before each read, including recovery passes, as
	 * #recoverFromWriteConflict does. Otherwise the read inherits a refused append's lease error and aborts the
	 * history rewrite that owes a move. The write path handles that failure; storage-read failures still propagate.
	 */
	async #readEntriesBeforeCut(
		history: SessionHistory,
		recover = false,
		fullLoadChunks = false,
	): Promise<OlderEntries | undefined> {
		const storage = this.#storage;
		const file = history.file;
		let header: SessionHeader | undefined;
		let migration: SessionEntryMigration | undefined;
		const entries: SessionEntry[] = [];
		const ids = new Set<string>();
		const named = this.#blobs.tier ? new Map<string, string | undefined>() : undefined;
		const oversizedLines = new Set<string>();
		const measureLines = history.cutOffset >= TRANSCRIPT_READ_CAP;
		const unsanitized: SessionEntry[] = [];
		let repairedUsage = 0;
		let malformedRecords = 0;
		let marked = 0;
		let bytes = 0;
		let cooled = 0;
		const proof = { matches: false };
		let headerMatches = false;
		const openStore = () => this.#openColdStore();
		if (storage.defersSyncPublish) await storage.confirmWrites?.(file).catch(() => undefined);
		await visitEntriesFromFileStream(
			file,
			raw => {
				if (!header) {
					header = raw as SessionHeader;
					if (recover) headerMatches = Bun.deepEquals(historyProofHeader(header), history.basis.header, true);
					migration = new SessionEntryMigration(header, false);
					migration.migrate(header);
					return;
				}
				if (measureLines && typeof raw.id === "string" && isOversizedEntry(raw)) oversizedLines.add(raw.id);
				migration!.migrate(raw);
				const entry = raw as SessionEntry;
				if (entry.type === "message" && entry.message.role === "assistant") {
					if (normalizeAssistantUsage(entry.message)) repairedUsage++;
					if (sanitizeRehydratedOpenAIResponsesAssistantMessage(entry.message) !== entry.message) {
						unsanitized.push(entry);
					}
				}
				entries.push(entry);
				ids.add(entry.id);
				if (named) collectBlobRefNames(entry, named);
				if (this.#coldStoreEnabled && entry.type === "compaction") {
					const keptStart = streamedKeptStart(entries, entry, cooled, id => ids.has(id));
					for (; cooled < keptStart; cooled++) {
						const older = entries[cooled]!;
						if (coldKindOf(older).wholeByKind) continue;
						convertToColdEntry(older, openStore, { imagesExternalized: true, paced: true });
					}
				}
			},
			{
				chunks: recover
					? historyRecoveryChunks(history, storage, proof, fullLoadChunks)
					: storedTranscriptChunks(file, storage, fullLoadChunks ? undefined : history.cutOffset),
				maxBytes: history.cutOffset,
				// A marked record is read as the full load of the whole session reads it, not a load of the prefix.
				markedRecords: history.markedRecords,
				throwIfMissing: true,
				onMalformedRecord: () => {
					malformedRecords++;
				},
				onMarkedRecord: () => {
					marked++;
				},
				onStoredChunk: chunk => {
					bytes += chunk.byteLength;
				},
			},
		);
		if (marked > 0 && history.markedRecords === "streamed" && !fullLoadChunks) {
			return this.#readEntriesBeforeCut(history, recover, true);
		}
		const parentId = history.cutEntry.parentId;
		if (
			bytes !== history.cutOffset ||
			(recover
				? !proof.matches || !headerMatches
				: malformedRecords > 0 ||
					header?.id !== history.sessionId ||
					entries.length !== history.entryCount ||
					(parentId !== null && !ids.has(parentId)))
		) {
			return undefined;
		}
		// Every entry here lies before the cut: those still whole go to the store too, as a load leaves them.
		if (this.#coldStoreEnabled) {
			for (; cooled < entries.length; cooled++) {
				const older = entries[cooled]!;
				if (!coldKindOf(older).wholeByKind) convertToColdEntry(older, openStore, { paced: true });
			}
		}
		await resolveBlobRefsInEntries(
			entries.filter(entry => !isColdEntry(entry)),
			this.#blobs,
			file,
			{ collected: named, transcript: [...entries, ...this.#entries] },
		);
		return {
			entries,
			oversizedLines,
			unsanitized,
			repairedUsage,
			migrated: migration?.needed ?? false,
			malformedRecords,
		};
	}

	/**
	 * Put `older`, the entries before the cut, before the entries from the cut on that this manager holds: every count
	 * of the entries ({@link #durable}, {@link #loadedEntries}, a refused switch) now counts from the file's first
	 * entry, the index is built again without its fence and keeps its leaf, and the prune and patch records of the
	 * whole session apply to the older entries as a load applies them.
	 */
	#spliceHistory(older: OlderEntries): void {
		const generation = this.#entriesGeneration;
		const shift = older.entries.length;
		const leaf = this.#index.leafId();
		const foreignPatchBeforeCut = this.#history?.foreignPatchBeforeCut;
		this.#entries = [...older.entries, ...this.#entries];
		const durable = this.#durable;
		if (durable?.generation === generation) {
			durable.generation = this.#entriesGeneration;
			durable.confirmed += shift;
			durable.issued += shift;
			const ahead = [...durable.confirmedAhead];
			durable.confirmedAhead.clear();
			for (const [start, confirmed] of ahead) {
				durable.confirmedAhead.set(start + shift, { ...confirmed, end: confirmed.end + shift });
			}
		}
		const loaded = this.#loadedEntries;
		if (loaded?.generation === generation) {
			this.#loadedEntries = { ...loaded, generation: this.#entriesGeneration, count: loaded.count + shift };
		}
		const refused = this.#refusedSessionSwitch;
		if (refused?.generation === generation) {
			this.#refusedSessionSwitch = { generation: this.#entriesGeneration, count: refused.count + shift };
		}
		for (const id of older.oversizedLines) this.#oversizedLines.add(id);
		this.#history = undefined;
		this.#historyLoad = undefined;
		this.#index.clear();
		this.#reindexEntries();
		if (leaf !== null && this.#index.has(leaf)) this.#index.setLeaf(leaf);
		this.#loadRevision++;
		const hydrated: SessionEntry[] = [];
		const targets = wholeTargetsOf(new Map(older.entries.map(entry => [entry.id, entry])), hydrated);
		const { pruned, patched } = applySessionRecords(this.#entries, targets);
		applyWithheldResolutions(this.#entries, targets);
		let sanitized = false;
		for (const entry of older.unsanitized) {
			if (hydrateColdEntry(entry, { resolveBlobs: false })) hydrated.push(entry);
			if (SessionManager.#sanitizeLoadedEntry(entry)) sanitized = true;
			if (entry.type === "compaction")
				reconcileCompactionDerivedFields(entry, undefined, data => this.resolveFrameData(data));
		}
		if (this.#coldStoreEnabled) {
			for (const entry of hydrated) convertToColdEntry(entry, () => this.#openColdStore());
		}
		this.#rebase(older.entries);
		// Reading the prefix for a foreign patch does not prove that the old resume records describe it.
		const dropped = foreignPatchBeforeCut && this.#dropResumeRecords(() => true);
		if (dropped) this.#readRevision++;
		if (pruned || patched || dropped) {
			this.#bodyRevision++;
			this.#contentRevision++;
		}
		if (foreignPatchBeforeCut) this.#invalidateCompactions(new Set());
		this.#loadedMalformedRecords += older.malformedRecords;
		// As on a full open, migrations and malformed records invalidate the append frontier; sanitization also
		// requires the next write to republish, but does not change which stored entries the frontier accounts for.
		const republish = older.migrated || older.malformedRecords > 0;
		if (republish) this.#durable = undefined;
		if (republish || sanitized) {
			this.#bodyRevision++;
			this.#rewriteRequired = true;
		}
		warnRepairedUsage(older.repairedUsage);
	}

	/**
	 * Stream the session at `filePath` into memory one entry at a time, so the
	 * transcript is never held whole: each entry is migrated, its usage
	 * completed, adapted for a fork and indexed. When the stream reaches a
	 * compaction, the entries before its kept start that are not kept whole by
	 * kind are written to a new cold store; the entries since stay whole until
	 * a later compaction or the end of the stream decides, so a session with no
	 * compaction and no other branch writes nothing. After the stream the cut
	 * is computed for the leaf, the entries it keeps whole are made whole
	 * again, stale replay metadata is stripped (after any load-time pass, so
	 * from what the passes left), every other entry still whole goes to the
	 * store (an entry off the leaf's path, or one a pass or the stripping made
	 * whole), and the whole entries' blob references are resolved.
	 *
	 * A full rewrite or delete that replaced the transcript mid-read
	 * (`SessionReadConflictError`) makes the whole load run again from its
	 * start, as often as {@link retryRacedRead} allows before the error
	 * surfaces: each pass builds its entries and its cold store afresh, and a
	 * pass that throws closes the store it opened, so nothing of it reaches
	 * the next one.
	 */
	#loadTranscript(filePath: string, options: TranscriptLoadOptions): Promise<LoadedTranscript> {
		return retryRacedRead(async () => {
			// A current-version file whose first entry has no id may predate ids
			// altogether; only a pass over every entry tells (see migrateToCurrentVersion).
			// Each pass learns it afresh: what a raced read found of the transcript
			// says nothing about the one read next.
			let unindexed: boolean | undefined;
			for (;;) {
				const loaded = await this.#streamTranscript(filePath, options, unindexed);
				if (loaded) return loaded;
				unindexed = await this.#transcriptIsUnindexed(filePath, options);
			}
		});
	}

	/** Visit the transcript at `filePath`, or the copy of it `options.preloaded` already holds. */
	async #visitTranscript(
		filePath: string,
		options: TranscriptLoadOptions,
		visit: (entry: FileEntry) => void | boolean,
	): Promise<SessionFileVisit> {
		if (options.preloaded) return visitLoadedSession(options.preloaded, visit);
		return visitSessionFile(filePath, this.#storage, visit, {
			throwIfMissing: options.throwIfMissing,
			refresh: options.refresh,
			digest: options.prove === true || options.prove === "again",
		});
	}

	/** Whether `filePath` has non-header entries and none of them has an id. */
	async #transcriptIsUnindexed(filePath: string, options: TranscriptLoadOptions): Promise<boolean> {
		const count = new UnindexedCount();
		await this.#visitTranscript(filePath, options, entry => !count.add(entry));
		return count.unindexed;
	}

	/**
	 * One streamed pass of {@link #loadTranscript}. Returns undefined, having
	 * kept nothing, when `unindexed` is still unknown and the file needs it.
	 * A known `unindexed` that this pass's own body contradicts came from a
	 * body another writer replaced between the passes: the pass then fails as
	 * a raced read (`SessionReadConflictError`), so the load runs again. Against
	 * `unindexed: true` it fails at the first entry with an id.
	 *
	 * With `tail`, the pass takes the entries {@link #loadTranscriptTail} read
	 * from a compaction's cut on instead of reading the file. Its index is
	 * built unfenced, so the cold boundary is placed on the path of the
	 * entries read; the manager fences it when it adopts the load.
	 */
	async #streamTranscript(
		filePath: string,
		options: TranscriptLoadOptions,
		unindexed: boolean | undefined,
		tail?: TranscriptTail,
	): Promise<LoadedTranscript | undefined> {
		const fork = options.fork;
		let header: SessionHeader | undefined;
		let migration: SessionEntryMigration | undefined;
		let needsIndexCheck = false;
		// What this pass's body says of a known `unindexed`; an unknown one is not counted.
		const count = unindexed === undefined ? undefined : new UnindexedCount();
		let sanitized = false;
		let repairedUsage = 0;
		// Ids of the entries whose line holds TRANSCRIPT_READ_CAP bytes or more, measured on each entry as read,
		// before a migration changes it: no line of a file under the cap reaches it, so a smaller one is not measured.
		const oversizedLines = new Set<string>();
		let transcriptBytes = options.preloaded?.sourceSize ?? 0;
		if (!options.preloaded && !options.refresh) {
			try {
				transcriptBytes = this.#storage.statSync(filePath).size;
			} catch {
				// A missing path: the visit below applies the missing-file rules.
			}
		}
		let measureLines = transcriptBytes >= TRANSCRIPT_READ_CAP;
		// The blobs every entry names, cold ones too, by hash with their MIME types (see the end of the pass); only
		// the blob tier's pass reads them, so without a tier none are collected.
		const named = this.#blobs.tier ? new Map<string, string | undefined>() : undefined;
		const entries: SessionEntry[] = [];
		const index = new SessionEntryIndex();
		const intake: {
			store: ColdEntryStore | undefined;
			/** Entries before this index were offered to the store by a compaction's kept start. */
			cooled: number;
			/** Entries carrying replay metadata a resume strips, sanitized once the load-time passes ran. */
			unsanitized: SessionEntry[];
		} = {
			store: undefined,
			cooled: 0,
			unsanitized: [],
		};
		const openStore = () => {
			intake.store ??= ColdEntryStore.open(this.#blobs);
			return intake.store;
		};
		const startMigration = (current: SessionHeader): SessionEntryMigration => {
			const started = new SessionEntryMigration(current, unindexed ?? false);
			started.migrate(current);
			return started;
		};
		try {
			const visit = (raw: FileEntry): void | boolean => {
				if (!header) {
					header = raw as SessionHeader;
					// A refreshing visit has now merged its stored row, so an initially unloaded path can be stated here.
					if (options.refresh) {
						try {
							measureLines = this.#storage.statSync(filePath).size >= TRANSCRIPT_READ_CAP;
						} catch {
							// A local mutation may have removed the indexed path while its stored bytes were being read.
						}
					}
					return;
				}
				if (!migration) {
					if (
						unindexed === undefined &&
						(header.version ?? 1) >= 2 &&
						(raw.type === "session" || lacksEntryId(raw))
					) {
						needsIndexCheck = true;
						return false;
					}
					migration = startMigration(header);
				}
				// An entry with an id already contradicts a body without ids.
				if (count?.add(raw) && unindexed) throw new SessionReadConflictError(filePath);
				if (measureLines && raw.type !== "session" && typeof raw.id === "string" && isOversizedEntry(raw)) {
					oversizedLines.add(raw.id);
				}
				migration.migrate(raw);
				if (raw.type === "session" && fork) return;
				let entry = raw as SessionEntry;
				if (
					entry.type === "message" &&
					entry.message.role === "assistant" &&
					normalizeAssistantUsage(entry.message)
				) {
					repairedUsage++;
				}
				if (fork?.resetInheritedCost) SessionManager.#resetInheritedUsageCost(entry);
				// A resume record holds the source's spend and copies of its entries as the source holds them, which
				// these forks change: the copy goes without it, and a resume of it reads its entries in whole.
				if ((fork?.resetInheritedCost || fork?.seance) && entry.type === "compaction") dropResumeRecord(entry);
				if (fork?.seance && entry.type === "session_init") entry = SessionManager.#neutralizedSessionInit(entry);
				// The source's list candidates belong to its requested model, not to the consult, whose own model list
				// alone gives it candidates: an inert copy keeps the tree position, and no restore reads it.
				if (fork?.seance && entry.type === "custom" && entry.customType === MODEL_CANDIDATES_ENTRY_TYPE) {
					entry = { ...entry, customType: `source_${MODEL_CANDIDATES_ENTRY_TYPE}` };
				}
				if (
					entry.type === "message" &&
					entry.message.role === "assistant" &&
					sanitizeRehydratedOpenAIResponsesAssistantMessage(entry.message) !== entry.message
				) {
					intake.unsanitized.push(entry);
				}
				entries.push(entry);
				index.insert(entry);
				// Before the entry can go cold: the blobs it names, which the open writes back and references.
				if (named) collectBlobRefNames(entry, named);
				if (this.#coldStoreEnabled && entry.type === "compaction") {
					const keptStart = streamedKeptStart(entries, entry, intake.cooled, id => index.has(id));
					for (; intake.cooled < keptStart; intake.cooled++) {
						const older = entries[intake.cooled]!;
						if (coldKindOf(older).wholeByKind) continue;
						convertToColdEntry(older, openStore, { imagesExternalized: true, paced: true });
					}
				}
			};
			let visited: SessionFileVisit;
			let revision: string | undefined;
			let proof: SessionSnapshotProof | undefined;
			if (tail) {
				visit(tail.header);
				for (const entry of tail.entries) visit(entry);
				visited = {
					titleSlot: tail.titleSlot,
					malformedRecords: 0,
					sourceSize: tail.size,
					endsWithLineEnd: tail.endsWithLineEnd,
					invalidHeader: false,
				};
				revision = tail.revision;
				proof = tail.proof;
			} else {
				// A whole read is of the revision the path's stat names right before and right after it, where the two
				// are the same: nothing was published over the path, appended to it or written into it meanwhile. That
				// revision binds the read, which takes no fingerprint then, unless it is read again after a read whose
				// revision moved (`prove: "again"`); a read whose first stat names no revision, or fails, takes it.
				const before = options.prove && !options.preloaded ? statRevision(this.#storage, filePath) : undefined;
				const fingerprinted = before === undefined || options.prove === "again";
				visited = await this.#visitTranscript(
					filePath,
					fingerprinted ? options : { ...options, prove: false },
					visit,
				);
				revision = options.preloaded
					? options.preloaded.revision
					: before !== undefined && statRevision(this.#storage, filePath) === before
						? before
						: undefined;
				// What the read covered, where the store checks that: compared by one statement or script of its own.
				if (options.prove && visited.sourceCover !== undefined) {
					proof = { kind: "cover", cover: visited.sourceCover };
				} else if (options.prove && visited.sourceFingerprint !== undefined) {
					proof = { kind: visited.sourceFingerprintRead ?? "chunks", fingerprint: visited.sourceFingerprint };
				}
			}
			if (needsIndexCheck) {
				intake.store?.close();
				return undefined;
			}
			if (count && count.unindexed !== unindexed) {
				throw new SessionReadConflictError(filePath);
			}
			if (header && !migration) migration = startMigration(header);
			index.settleLeaf(entries);
			const boundary = this.#coldStoreEnabled ? coldBoundary(entries, index.branchView(), undefined) : undefined;
			if (boundary) hydrateKeptEntries(entries, boundary, { resolveBlobs: false });
			// Prune records, then patch records, apply after migration, to targets
			// made whole without their images (wholeTargetsOf); convertColdEntries
			// below returns those to the store.
			const targets = wholeTargetsOf(index);
			applySessionRecords(entries, targets);
			applyWithheldResolutions(entries, targets);
			// Sanitize after the load-time passes, as a load of the whole transcript
			// does, since a pass can change what an entry replays: every whole entry,
			// and each entry the stream found replay metadata on, made whole for it.
			for (const entry of intake.unsanitized) hydrateColdEntry(entry, { resolveBlobs: false });
			for (const entry of entries) {
				if (!isColdEntry(entry) && SessionManager.#sanitizeLoadedEntry(entry)) sanitized = true;
				if (entry.type === "compaction") {
					hydrateColdEntry(entry, { resolveBlobs: false });
					reconcileCompactionDerivedFields(entry, undefined, data => this.resolveFrameData(data));
				}
			}
			// Put in the store every entry the boundary leaves cold that the load
			// holds whole: one the stream kept whole after the newest compaction's
			// kept start that the leaf's path leaves, and one a load-time pass
			// (writing through an accessor) or the replay-metadata stripping made
			// whole, which goes back with the values it now holds.
			if (boundary) convertColdEntries(entries, boundary, openStore, { paced: true });
			// The blobs this session names get its reference rows, so another session's delete keeps them: those
			// of every entry the stream read (`named`), the ones now cold included. A fork's come with its own write,
			// and the images it writes back land in the fork's turn when its caller named its file.
			// The active snapcompact compaction is looked up among every entry, since a cold entry (a patch record)
			// can lie on its branch, by tree fields a cold entry keeps; only the whole entries are walked for blobs.
			await resolveBlobRefsInEntries(
				entries.filter(entry => !isColdEntry(entry)),
				this.#blobs,
				fork ? undefined : filePath,
				{ collected: named, transcript: entries, writeBackPath: options.forkFile },
			);
			if (intake.store && !entries.some(isColdEntry)) {
				intake.store.close();
				intake.store = undefined;
			}
			return {
				...visited,
				header: visited.invalidHeader ? undefined : header,
				entries,
				index,
				coldStore: intake.store,
				migrated: migration?.needed ?? false,
				sanitized,
				repairedUsage,
				oversizedLines,
				history: tail?.history,
				revision,
				proof,
			};
		} catch (error) {
			intake.store?.close();
			throw error;
		}
	}

	/**
	 * Start a new session and persist its header before returning, except for a
	 * `drop` (/delete) successor.
	 *
	 * The durable empty boundary prevents a later process on another terminal
	 * from selecting the previous conversation as the most recent session. The
	 * drop path does not need it: the fresh terminal breadcrumb already pins
	 * this terminal to the successor, and if deleting the predecessor failed,
	 * that surviving non-empty transcript is the correct resume target.
	 * Materializing the successor there would only leave a zero-turn stub
	 * behind when the user quits, so it keeps the ordinary lazy gate and writes
	 * once it has content.
	 *
	 * Entries the previous session's file is missing are appended first, and
	 * entries that wait for the store to load that file are written once the
	 * load lands (see {@link #writeEntriesWaitingForLoad}). When that fails,
	 * this rejects with the failure and switches nothing; calling again for the
	 * same unsaved entries switches anyway, abandoning them. A `drop` switches
	 * without writing them: its caller deletes the previous file once the new
	 * session is the one it runs, so nothing more is written into that file and
	 * an entry it could not save does not hold the delete back.
	 *
	 * A `sessionDir` that cannot hold the new file (a path under an ordinary
	 * file: `ENOTDIR`) rejects before anything changes: the manager keeps the
	 * session, the directory, the id and the sessions left it had.
	 */
	async newSession(options?: NewSessionOptions): Promise<string | undefined> {
		// A check the claim owes a read adopted with no claim held writes what waited for it when it ends: let it land.
		await this.#claimRecheckSettled();
		const refused = this.#refusedSessionSwitch;
		const abandoning =
			options?.drop === true ||
			(refused?.generation === this.#entriesGeneration && refused.count === this.#entries.length);
		// A load still running writes what waited for it when it lands: let it land in the session it belongs to. An
		// abandoning call loads nothing again.
		let loadFailure: Error | undefined;
		if (abandoning) await this.#scopeSettled();
		else loadFailure = await this.#writeEntriesWaitingForLoad();
		// Only a tail past a valid frontier is healed here: a journal awaiting
		// a republish (or a deferred publish's confirmation) switches as before.
		const unsaved =
			!abandoning &&
			this.#persist &&
			this.#sessionFile !== undefined &&
			this.#durable?.generation === this.#entriesGeneration &&
			this.#hasUnsavedEntries();
		if (unsaved) await this.#healMissingEntriesAndSettle();
		let failure: unknown;
		try {
			await this.#drainAndCloseWriter();
		} catch (error) {
			failure = error;
		}
		const unsavedAfterDrain =
			!abandoning &&
			this.#persist &&
			this.#sessionFile !== undefined &&
			this.#durable?.generation === this.#entriesGeneration &&
			this.#hasUnsavedEntries();
		if ((loadFailure || unsaved || unsavedAfterDrain) && this.#hasUnsavedEntries()) {
			this.#refusedSessionSwitch = { generation: this.#entriesGeneration, count: this.#entries.length };
			throw (
				loadFailure ??
				failure ??
				this.#diskFailure ??
				new Error("Session entries could not be saved before switching.")
			);
		}
		if (failure !== undefined && !abandoning) throw failure;
		// A title the session left owes is stored there first, unless the caller abandons what it holds.
		if (!abandoning) await this.#storeTitleOfSessionLeft();
		const left = { id: this.#sessionId, file: this.#sessionFile };
		// The new session's directory is made before anything changes (#resetToNewSession): one it cannot make leaves
		// the manager as it was, and the session it is on unrecorded as left.
		const sessionFile = this.#resetToNewSession(options);
		this.#refusedSessionSwitch = undefined;
		// A dropped session is deleted next, by the caller: nothing is written into it as a session left.
		if (options?.drop !== true) this.#recordLeftSession(left.id, left.file);
		if (options?.drop !== true) await this.ensureOnDisk();
		return sessionFile;
	}

	/**
	 * Delete a session file and its artifact directory. ENOENT is treated as
	 * success. Another session file goes through {@link deleteSessionFile},
	 * refused while another live omp process holds it. It is another file when
	 * it is another path in file storage, and another key in any other storage
	 * (`sameSessionKey`), so the absolute key a relative current key resolves
	 * to, which can hold another session, is deleted as that session and the
	 * current one keeps saving. For the current session file:
	 * - From the moment this is called, nothing this manager starts writes
	 *   that path: no append, heal, rewrite or title write. A publish already
	 *   on the disk queue lands before the delete; an authoritative repair
	 *   already in flight is abandoned and waited for.
	 *   Entries recorded meanwhile stay in memory; rewrites and titles wait.
	 * - The file counts as gone when the delete succeeds, or when it fails and
	 *   a stat of the journal then fails with ENOENT (its artifact cleanup, or
	 *   an indexed backend's remove of the other paths, can fail after the
	 *   journal was deleted). Any other stat result counts as
	 *   present. Once gone, the file's persistence ends: the entries stay in
	 *   memory, this manager never writes that path again, and the next
	 *   {@link newSession} or {@link setSessionFile} starts from scratch. A
	 *   failed delete still rethrows.
	 * - When the delete fails with the journal present, the session keeps
	 *   saving as before, by append alone where full rewrites cannot land
	 *   (a read-only directory). A title set meanwhile is written to the
	 *   title slot in place; a full rewrite runs only for an edit or abandoned
	 *   publish that waited, or when the slot write fails. The next append,
	 *   `flush()` or `close()` appends the entries recorded meanwhile and any
	 *   that missed the journal before the drop, or reports the failure. On
	 *   indexed storage the whole journal is instead published once, checked
	 *   against the stored size, so a row the failed remove deleted is
	 *   reported, never recreated without its header. It runs before this
	 *   returns when any entry is unsaved (a turn or title recorded meanwhile,
	 *   or one that missed the journal before the drop), since `flush()`,
	 *   `close()` and a switch only append; otherwise it is the next write.
	 *   The next
	 *   {@link newSession} for the same entries switches without appending
	 *   the ones the file is missing, so it writes nothing to it.
	 */
	async dropSession(sessionPath: string): Promise<void> {
		const sessionFile = this.#sessionFile;
		// Another key, though it resolves to this session's path on a store that keeps keys as given, is another session.
		if (sessionFile === undefined || !sameSessionKey(this.#storage, sessionFile, sessionPath)) {
			await this.#drainAndCloseWriter();
			// A session this manager just left (the `/delete` of the session it ran) can still be closing its writer.
			await Promise.all(this.#writersClosing);
			try {
				await SessionManager.deleteSessionFile(sessionPath, this.#storage);
			} catch (err) {
				if (!isEnoent(err)) throw err;
			}
			return;
		}
		const drop: PendingDrop = {
			sessionFile,
			deferredRewrite: false,
			titleHeld: false,
			settled: Promise.withResolvers<void>(),
		};
		this.#pendingDrop = drop;
		try {
			// An authoritative repair runs off the disk queue and could publish
			// after the unlink: abandon it through its commit guard, owe its body
			// instead, and wait for it below. A publish on the disk queue already
			// past its pending-drop check finishes before the writer drain, so
			// before the delete.
			if (this.#authoritativeRepair) {
				this.#diskEpoch++;
				this.#deferRewriteForPendingDrop();
			}
			await this.#authoritativeRepair;
			try {
				await this.#drainAndCloseWriter();
			} catch {
				// A failed append's error, raised again on close, concerns only the
				// file being deleted.
			}
			let failure: unknown;
			try {
				await this.#storage.deleteSessionWithArtifacts(sessionPath);
			} catch (err) {
				if (!isEnoent(err)) failure = err;
			}
			if (failure === undefined) {
				this.#endDroppedSessionFile(sessionFile);
				return;
			}
			// The journal can be gone even though the delete failed (its artifact
			// cleanup failed after the unlink): that ends persistence too.
			if (this.#sessionFileGone(sessionFile)) {
				this.#endDroppedSessionFile(sessionFile);
				throw failure;
			}
			this.#pendingDrop = undefined;
			if (this.#sessionFile === sessionFile) {
				// An indexed remove can fail after deleting the row while its
				// readback fails too, so the row may be gone: publish the whole
				// journal once, size-checked, which reports a missing row where an
				// append would recreate it without a header. flush(), close() and a
				// switch only append past the frontier, so when any entry is
				// unsaved that publish runs now; otherwise the next write is it.
				if (this.#storage.defersSyncPublish) {
					if (!this.#allEntriesHandedToStorage()) drop.deferredRewrite = true;
					this.#durable = undefined;
				}
				// The caller asked to discard these entries: /delete's newSession()
				// must not append the ones the file is missing.
				this.#refusedSessionSwitch = { generation: this.#entriesGeneration, count: this.#entries.length };
				// The file stays: publish what the delete held back. A title alone
				// goes through the title slot at once, ahead of its record, which
				// the next append writes; anything else needs a full rewrite.
				if (drop.deferredRewrite || (drop.titleHeld && !this.#hasTitleSlot)) {
					this.#rewriteRequired = true;
					await this.#rewriteAtomically().catch(() => undefined);
				} else if (drop.titleHeld) {
					this.#titleOwedGeneration++;
					await this.#storeOwedTitle(false, { slotAheadOfRecord: true }).catch(() => undefined);
				}
			}
			throw failure;
		} finally {
			if (this.#pendingDrop === drop) this.#pendingDrop = undefined;
			drop.settled.resolve();
		}
	}

	/** Whether `sessionFile` is known to be absent: its stat fails with ENOENT. Any other stat error counts as present. */
	#sessionFileGone(sessionFile: string): boolean {
		try {
			this.#storage.statSync(sessionFile);
			return false;
		} catch (error) {
			return isEnoent(error);
		}
	}

	/** End the persistence of `sessionFile`, which {@link dropSession} deleted, when it is still the current file. */
	#endDroppedSessionFile(sessionFile: string): void {
		if (this.#sessionFile !== sessionFile) return;
		this.#dropStartedSessionFile();
		this.#droppedSessionFile = sessionFile;
		this.#journalHolder.nothingToOwe(undefined, "dropped");
		this.#discardForkDebts();
		this.#durable = undefined;
		this.#refusedSessionSwitch = undefined;
		this.#clearDiskError();
		this.#expectedDiskSize = null;
		this.#oversizedLines = new Set();
		this.#fileIsCurrent = false;
		this.#rewriteRequired = false;
		this.#draftOnlySessionCleanupArmed = false;
		this.#artifactManager = null;
		this.#artifactManagerSessionFile = null;
		this.#sessionClaim?.release?.();
		this.#sessionClaim = undefined;
	}

	/** The pending {@link dropSession} deleting the current session file, if one is running. */
	#pendingDropOfSessionFile(): PendingDrop | undefined {
		const drop = this.#pendingDrop;
		return drop !== undefined && drop.sessionFile === this.#sessionFile ? drop : undefined;
	}

	/**
	 * While a {@link dropSession} deletes the current session file, record that
	 * a full rewrite is owed instead of writing, and return `true`.
	 */
	#deferRewriteForPendingDrop(): boolean {
		const drop = this.#pendingDropOfSessionFile();
		if (!drop) return false;
		drop.deferredRewrite = true;
		this.#rewriteRequired = true;
		return true;
	}

	/**
	 * Load, on a key-indexed store (`session.storage: sql`, Redis), the session file by its key, so that the
	 * synchronous calls on it answer, and wait for a load a write started ({@link #scopeLoad}). The SDK does this for
	 * a manager passed in. No directory is loaded: every other call loads the path it needs by its key, or the
	 * directory it lists. File and memory storage read the live state and load nothing.
	 */
	async loadSessionScope(): Promise<void> {
		if (this.#sessionFile) await this.#storage.load?.({ paths: [this.#sessionFile] });
		await this.#scopeSettled();
	}

	/** Wait until no {@link #scopeLoad} is running; one a write starts meanwhile is waited for too. */
	async #scopeSettled(): Promise<void> {
		while (this.#scopeLoad) await this.#scopeLoad;
	}

	/**
	 * Whether a synchronous write to `file` waits for this manager's scope to load: one is loading
	 * ({@link #scopeLoad}), or the store has not loaded `file` (`isLoaded`), and one starts.
	 */
	#waitsForScope(file: string): boolean {
		this.#holdPath(file);
		if (this.#scopeLoad) return true;
		if (this.#storage.isLoaded?.(file) !== false) {
			// Another call loaded it meanwhile: a load of it that failed before is over.
			if (this.#failedScopeLoad?.file === file) this.#failedScopeLoad = undefined;
			return false;
		}
		this.#startScopeLoad(file);
		return true;
	}

	/**
	 * Load `file` by key before resuming writes that depend on the index.
	 * After a seal those writes belong to close. A failure is latched with the failed scope.
	 */
	#startScopeLoad(file: string): void {
		const load: Promise<void> = (async () => {
			await this.#storage.load?.({ paths: [file] });
		})().then(
			() => {
				if (this.#scopeLoad === load) this.#scopeLoad = undefined;
				if (this.#failedScopeLoad?.file === file) this.#failedScopeLoad = undefined;
				if (this.#hasUnsavedEntries() || this.#owesLeaseFenceRewrite()) {
					if (this.#released) this.#closeOwesPublish = true;
					else this.#appendToCurrentSessionFile();
				}
			},
			(err: unknown) => {
				if (this.#scopeLoad === load) this.#scopeLoad = undefined;
				this.#failedScopeLoad = { file, error: this.#noteDiskFailure(err) };
			},
		);
		this.#scopeLoad = load;
	}

	/**
	 * Before a call that resets or replaces the entries ({@link newSession}, a switch, {@link fork}): wait for the
	 * load the session file's entries wait for ({@link #scopeLoad}), which writes them to the file they belong to,
	 * not to the one the call moves to. When an earlier load failed and they are still unwritten, load again first,
	 * as their next append would. Returns the load's failure while they are still not handed to storage after it:
	 * the call then rejects with it, as {@link flush} does, and changes nothing.
	 */
	async #writeEntriesWaitingForLoad(): Promise<Error | undefined> {
		if (!this.#scopeLoad && this.#entriesWaitOnFailedLoad()) this.#appendToCurrentSessionFile();
		await this.#scopeSettled();
		return this.#entriesWaitOnFailedLoad() ? this.#failedScopeLoad?.error : undefined;
	}

	/** Whether entries of the session file wait unwritten after the load of that file failed ({@link #failedScopeLoad}). */
	#entriesWaitOnFailedLoad(): boolean {
		const failed = this.#failedScopeLoad;
		return failed !== undefined && failed.file === this.#sessionFile && this.#hasUnsavedEntries();
	}

	/**
	 * Delete the session file at `sessionPath` and its artifacts from `storage`,
	 * refusing while another live omp process holds the session. On a storage
	 * that confirms claims (`acquireSessionClaim`, SQL storage) the claim is
	 * taken before anything is deleted and held until the delete has run, so
	 * the delete meets the write fence like any other write; a claim this
	 * process holds already is shared; a claim the database could not take
	 * rejects with `SessionClaimRefusedError`, nothing deleted. Other storages
	 * delete as before. ENOENT propagates.
	 */
	static async deleteSessionFile(
		sessionPath: string,
		storage: SessionStorage = defaultSessionStorage(),
	): Promise<void> {
		let release = (): void => {};
		if (storage.acquireSessionClaim) {
			const sessionId = await readSessionHeaderId(sessionPath, storage);
			if (sessionId) {
				const claim = await storage.acquireSessionClaim(sessionId, sessionPath);
				if (!claim) {
					throw new Error(
						`Cannot delete session "${sessionPath}": another live omp process writes it. Nothing was deleted.`,
					);
				}
				release = claim;
			}
		}
		try {
			await storage.deleteSessionWithArtifacts(sessionPath);
		} finally {
			release();
		}
	}

	/**
	 * Delete `sessionFile`, a journal this manager wrote for a session transition that rolled back before it committed
	 * (a branch's copy, a new session's first write): the manager went back to the session it had, so the copy is a
	 * second resumable journal of nothing the user went on with. Waits first for the writer the rollback let go of and
	 * for an artifacts copy into it, so neither recreates the file or its tree after the delete. A file that is already
	 * gone (`ENOENT`) counts as deleted, and nothing is thrown for it. Refuses the file the manager holds.
	 */
	async deleteRolledBackSessionFile(sessionFile: string): Promise<void> {
		if (this.#sessionFile !== undefined && sameSessionKey(this.#storage, this.#sessionFile, sessionFile)) {
			throw new Error(`Cannot delete "${sessionFile}": it is the session file this manager holds.`);
		}
		await Promise.all(this.#writersClosing);
		if (this.#pendingArtifactCopy?.sessionFile === sessionFile) await this.#pendingArtifactCopy.done;
		artifactsCopyOwed.delete(path.resolve(sessionFile));
		try {
			await SessionManager.deleteSessionFile(sessionFile, this.#storage);
		} catch (error) {
			if (!isEnoent(error)) throw error;
		}
	}

	/**
	 * Fork the current session into a new file with the same entries.
	 * Entries that wait for a key-indexed store to load the current file are
	 * written to it first; when that load fails, the fork rejects with the
	 * failure and changes nothing. When the new file's write fails, the fork
	 * rejects and the manager is back on the session it forked, with its id and
	 * file: the entries recorded while the write ran stay, and its next write
	 * appends them there.
	 * @returns the old and new session file paths, or undefined when not persisting.
	 */
	async fork(): Promise<{ oldSessionFile: string; newSessionFile: string } | undefined> {
		if (!this.#persist || !this.#sessionFile) return undefined;
		this.#dropStartedSessionFile();
		// The fork's file holds every entry: those before the newest compaction's cut are read first.
		if (this.#history) await this.loadHistory();

		// Entries that wait for the store to load the session file are written to it, not to the fork; when that load
		// fails, the fork rejects with the failure, as flush() does, and changes nothing.
		await this.#claimRecheckSettled();
		const loadFailure = await this.#writeEntriesWaitingForLoad();
		if (loadFailure) throw loadFailure;
		await this.#drainAndCloseWriter();
		// A title the session left owes is stored there, not in the fork.
		await this.#storeTitleOfSessionLeft();
		this.#clearDiskError();
		this.#reconcileSessionDirForFallback();
		// Read once the drain is over: a write it ran can move the session to a sibling, which is the session
		// this fork leaves and copies.
		const oldSessionFile = this.#sessionFile;
		if (!oldSessionFile) return undefined;
		const parentSessionId = this.#sessionId;
		const lineage = this.#summaryLineage();
		// The session as it is before the fork: a write of the fork that fails puts it back.
		const source = this.#captureState();
		this.#settleOwedTitle();

		const timestamp = nowIso();
		this.#sessionId = mintSessionId();
		this.#taskSiblingCandidate = undefined;
		this.#journalHolder.startSession(
			path.join(this.#sessionDir, `${fileSafeTimestamp(timestamp)}_${this.#sessionId}.jsonl`),
			this.#sessionId,
		);
		this.#expectedDiskSize = null;
		this.#oversizedLines = new Set();
		this.#durable = undefined;
		this.#header = {
			type: "session",
			version: CURRENT_SESSION_VERSION,
			id: this.#sessionId,
			title: this.#header.title ?? this.#sessionName,
			titleSource: this.#header.titleSource ?? this.#titleSource,
			timestamp,
			cwd: this.#cwd,
			additionalDirectories: this.#additionalDirectories.length > 0 ? [...this.#additionalDirectories] : undefined,
			parentSession: parentSessionId,
			summaryJournalLineage: lineage,
			providerPromptCacheKey: SessionManager.getInheritedProviderPromptCacheKey(this.#header),
			taskPromptCacheKey: this.#header.taskPromptCacheKey,
		};
		this.#sessionName = this.#header.title;
		this.#titleSource = this.#header.titleSource;
		this.#titleUpdatedAt = timestamp;
		this.#hasTitleSlot = true;
		this.#fileIsCurrent = false;
		this.#rewriteRequired = false;
		this.#forceFileCreation = true;
		this.#draftOnlySessionCleanupArmed = false;
		this.#artifactManager = null;
		this.#artifactManagerSessionFile = null;
		const forkFile = this.#sessionFile;
		this.#resetJournalProvenance();
		// The fork is another journal that holds the same entries under the same ids.
		this.#journal = { journalId: this.#sessionId, copiedFrom: this.#journal };
		this.#contentRevision++;

		// The caller copies the session's artifacts tree (its subagent journals) into the fork next: until that copy
		// ends, the fork's tree is not all there ({@link artifactsCopyPending}).
		artifactsCopyOwed.add(path.resolve(forkFile));
		try {
			await this.#rewriteAtomically();
		} catch (error) {
			// The fork's file did not land: the manager goes back to the source's id, file, header and journal state.
			// The entries stay as they are now, with any recorded while the write ran: past the source's durable
			// frontier, so its next write appends them to the source. Its own file is set first, so the restore
			// tells the file's observers of no change, as none was told of the fork.
			artifactsCopyOwed.delete(path.resolve(forkFile));
			const failedFile = this.#sessionFile;
			this.#journalHolder.restore({ path: oldSessionFile, sessionId: source.sessionId, debts: source.forkDebts });
			this.restoreState({ ...source, entries: [...this.#entries], leafId: this.#index.leafId() });
			// What the failed write left (a file its verification refused, a sibling it moved to) is no session to
			// resume: the fork never was one.
			for (const file of new Set([forkFile, failedFile])) {
				if (file === undefined || file === oldSessionFile) continue;
				await this.deleteRolledBackSessionFile(file).catch((cleanupError: unknown) => {
					logger.warn("Failed to delete the file of a fork whose write failed", {
						sessionFile: file,
						error: describeThrown(cleanupError),
					});
				});
			}
			throw error;
		}
		// The fork is the session now: the source is a session this manager left, and the terminal resumes the fork (or
		// the sibling the write moved it to, which named itself already).
		this.#recordLeftSession(parentSessionId, oldSessionFile);
		const newSessionFile = this.#sessionFile ?? forkFile;
		if (newSessionFile === forkFile) this.#rememberBreadcrumb(this.#cwd, forkFile);
		this.#notifySessionFileChanged(oldSessionFile);
		return { oldSessionFile, newSessionFile };
	}

	/**
	 * Move a session transcript through the storage that holds it. A file
	 * backend cannot rename across devices, so it falls back to a copy; a
	 * `"move"` records that in the relocation, so appends that land while the
	 * copy runs reach the destination too. While the copy is published (its
	 * last check against the source, its link and the source's removal) a
	 * write waits; when the copy goes back to copying, or fails with the source
	 * in place, the entries that waited go to the source. On a storage with a
	 * refusing rename neither a `"move"` nor a `"rollback"` replaces: a
	 * destination (or, for a rollback, an old path) another client wrote since
	 * fails with `EEXIST` and changes neither path. The relocation's phase is
	 * `"renaming"` while the rename runs, then where it left the journal: the
	 * destination of a `"move"` that landed or a `"rollback"` that failed, else
	 * the source.
	 */
	async #moveSessionFile(from: string, to: string, mode: "move" | "rollback"): Promise<void> {
		const relocating = this.#sessionFileRelocating;
		if (relocating) relocating.phase = "renaming";
		let landed = false;
		try {
			try {
				if (this.#storage.renameNoReplace) await this.#storage.renameNoReplace(from, to);
				else await this.#storage.rename(from, to);
			} catch (error) {
				if (!(this.#storage instanceof FileSessionStorage) || !isFsError(error) || error.code !== "EXDEV")
					throw error;
				if (mode === "move" && relocating) relocating.copying = true;
				const moved = await moveFileAcrossDevices(from, to, {
					publishing: active => {
						if (!relocating) return;
						relocating.publishing = active;
						if (!active && this.#hasUnsavedEntries()) this.#appendToCurrentSessionFile();
					},
				});
				// The move landed: the destination is the journal. An error after that is the session's to report.
				if (moved.laterError) {
					logger.warn("Session file moved; a step after the move landed failed", {
						sessionId: this.#sessionId,
						from,
						to,
						error: moved.laterError.message,
					});
				}
			}
			landed = true;
		} finally {
			// A move that landed, or a rollback that did not, leaves the journal at the destination.
			if (relocating) {
				relocating.publishing = false;
				relocating.phase = landed === (mode === "move") ? "dest" : "source";
			}
		}
	}

	/**
	 * Refuse a move of `source`, the journal it was asked for, which the claim's check left for a sibling while the
	 * move waited: the path is not this session's any more, and a move of it would carry away what another writer
	 * wrote. The caller can ask again for the file the session holds now, which the refusal names.
	 */
	#refuseMoveOfLeftJournal(source: string): never {
		this.#dropStartedSessionFile();
		throw new SessionMoveRefusedError(
			`Cannot move session "${source}": another writer took it over, and this session went on in ${this.#sessionFile === undefined ? "memory" : `"${this.#sessionFile}"`}. Nothing was moved.`,
		);
	}

	/**
	 * Move the session to a new working directory. Entries held during its
	 * rename are stored before this settles: at the destination on success,
	 * at the source on refusal or successful rollback.
	 */
	async moveTo(newCwd: string, targetSessionDir?: string): Promise<void> {
		await this.#moveTo(newCwd, targetSessionDir, undefined);
	}

	/**
	 * {@link moveTo}. With `exactKey` (the key a {@link rollbackMove} snapshot holds, and the id of the session it held)
	 * the session file moves to that key exactly as given, not to `path.join` of the resolved target directory and its
	 * name: a store that keeps keys as given holds a relative key's session apart from the absolute key the two resolve
	 * to. It does so only while the session still has that id: a sibling a move off gave a new id keeps its own name.
	 * The session moved and the key it moves to are read after the checks' last await, never named before it.
	 */
	async #moveTo(
		newCwd: string,
		targetSessionDir: string | undefined,
		exactKey: { sessionId: string; sessionFile: string } | undefined,
	): Promise<void> {
		const running = this.#moveToNow(newCwd, targetSessionDir, exactKey);
		const settled = running.then(
			() => undefined,
			() => undefined,
		);
		this.#moveInFlight = settled;
		try {
			await running;
		} finally {
			if (this.#moveInFlight === settled) this.#moveInFlight = undefined;
		}
	}

	async #moveToNow(
		newCwd: string,
		targetSessionDir: string | undefined,
		exactKey: { sessionId: string; sessionFile: string } | undefined,
	): Promise<void> {
		// A check the claim owes a read adopted with no claim held lands what waited for it in the file it moves first. The
		// move is of the journal it was asked for: one that check left for a sibling meanwhile is refused, naming the
		// sibling, as when the move starts the check itself (below).
		const requested = this.#sessionFile;
		await this.#claimRecheckSettled();
		if (requested !== undefined && this.#sessionFile !== requested) this.#refuseMoveOfLeftJournal(requested);
		// A move rewrites the header, so the file whole: the entries before the newest compaction's cut are read first.
		if (this.#history) await this.loadHistory();
		const previousSessionFile = this.#sessionFile;
		const resolvedCwd = path.resolve(newCwd);
		const resolvedTargetDir = targetSessionDir ? path.resolve(targetSessionDir) : undefined;
		const managedRoot = resolveManagedSessionRoot(this.#sessionDir, this.#cwd);
		const nextSessionDir =
			resolvedTargetDir ??
			(managedRoot
				? computeDefaultSessionDir(resolvedCwd, this.#storage, managedRoot)
				: computeDefaultSessionDir(resolvedCwd, this.#storage));
		// The destination of the session as it is when asked: a move off during an await gives it a new id and file.
		const destinationOf = (file: string): string =>
			exactKey && this.#sessionId === exactKey.sessionId
				? exactKey.sessionFile
				: path.join(nextSessionDir, path.basename(file));
		const expectedSessionFile = this.#sessionFile ? destinationOf(this.#sessionFile) : undefined;
		// The source and the destination are one file only when they are one key (`sameSessionKey`): on a store that
		// keeps keys as given, a relative key and the absolute key it resolves to are two files, and the destination
		// key, which can hold another session, is claimed, checked and moved onto with a rename that never replaces.
		if (
			resolvedCwd === path.resolve(this.#cwd) &&
			!this.#fallbackRuntimeOnly &&
			(!resolvedTargetDir || resolvedTargetDir === path.resolve(this.#sessionDir)) &&
			(!expectedSessionFile || sameSessionKey(this.#storage, this.#sessionFile!, expectedSessionFile))
		) {
			return;
		}

		// The destination directory: a key-indexed store answers the synchronous checks of the move (where an
		// append lands while it runs) and the writes after it only for a directory it loaded, and for a key spelled
		// otherwise than under it only by that key.
		await this.#storage.load?.({ dirs: [nextSessionDir], paths: exactKey ? [exactKey.sessionFile] : undefined });
		// A move writes both paths: it must neither move a session another live
		// omp process writes nor replace a destination one writes. Checked before
		// relocation starts (appends still go to the source) and before any
		// directory is created, so a refusal touches nothing.
		let destination: { id: string; release: () => void } | undefined;
		// Hold the lease of the session in the destination file until the move
		// settles, so its owner cannot start writing mid-move. Our own id is
		// refcounted, never contended. `false` when `superseded` reads true after one of the checks' awaits: the
		// session moved off during it, so `file` is no longer where it goes, and the caller checks where it goes now.
		const claimDestination = async (file: string, superseded = (): boolean => false): Promise<boolean> => {
			// A shared store (`session.storage: sql`) may hold a session another
			// client committed at the destination, or under its artifacts
			// directory, since this one loaded its view.
			const destinationArtifacts = artifactsDirectoryFor(file);
			await this.#storage.refresh?.({
				paths: [file],
				...(destinationArtifacts ? artifactsTreeScope(destinationArtifacts) : {}),
			});
			const id = await readSessionHeaderId(file, this.#storage);
			if (superseded()) return false;
			if (id === undefined || id === destination?.id) return true;
			// A storage without claims (file storage always has them; SQL storage
			// only when built with `claims`) cannot tell whether another process
			// writes the session there, not even a copy of this session, so it
			// never moves onto a session at all.
			if (!this.#storage.claimSession) {
				throw new SessionMoveRefusedError(
					id === this.#sessionId
						? `Cannot move session to "${file}": it already holds a copy of this session. Nothing was moved.`
						: `Cannot move session to "${file}": it holds another session. Nothing was moved.`,
				);
			}
			// SQL storage answers its claim only once the database did, so wait for it here.
			const release = this.#storage.acquireSessionClaim
				? await this.#storage.acquireSessionClaim(id, file)
				: this.#storage.claimSession(id, file);
			if (superseded()) {
				release?.();
				return false;
			}
			if (release === null) {
				throw new SessionMoveRefusedError(
					`Cannot move session to "${file}": another live omp process writes the session there. Nothing was moved.`,
				);
			}
			destination?.release();
			destination = { id, release };
			return true;
		};
		// The file at the source path must still be the session `sessionId`: if another session replaced it, moving it
		// would carry that session away from its writer, whose lease our id never covered. The id is the one the
		// session had when the check started: a move off during the read leaves this file to another writer, which is
		// no replacement, and the relocation below checks the sibling the session moved to.
		const assertSourceIsOurs = async (file: string, sessionId: string): Promise<void> => {
			const id = await readSessionHeaderId(file, this.#storage);
			if (id !== undefined && id !== sessionId) {
				// The path holds another session now: this manager no longer owns the file it created.
				this.#dropStartedSessionFile();
				throw new SessionMoveRefusedError(
					`Cannot move session "${file}": the file now holds a different session. Nothing was moved.`,
				);
			}
		};
		if (this.#persist && this.#sessionFile && this.#storage.claimSession) {
			// Every persisted move rewrites the journal (at least its header cwd),
			// even when the path stays the same.
			await assertSourceIsOurs(this.#sessionFile, this.#sessionId);
			// SQL storage answers a claim only once the database has; wait for it.
			if (this.#storage.acquireSessionClaim) await this.#holdClaim();
			else this.#claimSession();
			if (this.#sessionClaim?.release === undefined) {
				// Another live process writes this session: this manager no longer accounts for it.
				this.#dropStartedSessionFile();
				throw new SessionMoveRefusedError(
					`Cannot move session "${this.#sessionFile}": another live omp process writes it. Nothing was moved.`,
				);
			}
			// Holding the session, the move first runs the check the claim owes a read adopted with no claim held, as
			// a write does (#waitsForClaimRecheck): the move's rewrite states the size that check reads past. On file
			// storage a write in place or a file of another size needs none, as for a write: the move takes it as
			// before. A check that fails, or a claim it finds lost, refuses the move, which changes nothing.
			const source = this.#sessionFile;
			if (this.#waitsForClaimRecheck(source)) await this.#claimRecheckSettled();
			if (this.#sessionFile !== source) this.#refuseMoveOfLeftJournal(source);
			if (this.#sessionClaim?.release === undefined || this.#claimRecheckFailed(source)) {
				this.#dropStartedSessionFile();
				throw new SessionMoveRefusedError(
					`Cannot move session "${source}": what the store holds could not be checked. Nothing was moved.`,
				);
			}
			// A session the check read again from its newest compaction's cut on: the entries before it are read too.
			if (this.#history) await this.loadHistory();
			// A write during the awaits above, or during the destination's own checks, can move the session off to a
			// sibling with a new id and file: the key checked is the one the session has after the last of them, never
			// one named before an await. A sibling goes under its own name, which no other session holds.
			for (let sessionFile = this.#sessionFile; ; sessionFile = this.#sessionFile) {
				const destinationKey = destinationOf(sessionFile);
				if (sameSessionKey(this.#storage, sessionFile, destinationKey)) break;
				const superseded = () => destinationOf(this.#sessionFile ?? sessionFile) !== destinationKey;
				if (await claimDestination(destinationKey, superseded)) break;
			}
		}

		// The move starts here: a no-op or a refusal above left the session as it was. From here on it leaves the
		// file this manager created, also when it fails or is rolled back.
		this.#dropStartedSessionFile();
		let sessionFileExisted = false;
		// Track source+dest for concurrent completed appends during relocation
		// (see `#sessionFileRelocating`). The rename phase and, on file storage,
		// the existence of either path decide the live write target — not a
		// `#diskEpoch` bump, which would cancel any disk task already queued at
		// the current epoch (e.g. a header-only `ensureOnDisk()` materializing
		// rewrite) before the drain below runs it.
		let relocating: SessionFileRelocation | undefined;
		if (this.#persist && this.#sessionFile) {
			const source = this.#sessionFile;
			relocating = { source, dest: destinationOf(source), phase: "source" };
			this.#sessionFileRelocating = relocating;
		}
		// A subagent transcript following this session waits for the move to settle before it reads its destination.
		const treeMove = Promise.withResolvers<void>();
		const treeMoveKey = relocating ? path.resolve(relocating.source) : undefined;
		if (treeMoveKey) sessionTreeMoves.set(treeMoveKey, treeMove.promise);
		// The subagent transcripts open under the tree, which go with it, and whether the tree moved.
		let heldTranscripts: HeldTranscript[] = [];
		let treeMoved = false;

		let relocationToken: WholeWriteToken | undefined;
		let moveSucceeded = false;
		let movedCarryJournal = false;
		try {
			if (this.#persist && this.#sessionFile) {
				if (this.#storage.ensureDir) await this.#storage.ensureDir(nextSessionDir);
				else this.#storage.ensureDirSync(nextSessionDir);
				await this.#carryInFlight;
				await this.#drainAndCloseWriter();
				this.#clearDiskError();
				relocationToken = this.#beginWholeWrite();
				this.#relocationWriteToken = relocationToken;

				const oldSessionFile = this.#sessionFile;
				movedCarryJournal =
					this.#carryJournal?.id === this.#sessionId &&
					this.#carryJournal.stamp === carriedJournalStamp(this.#header) &&
					sameJournal(this.#storage, this.#carryJournal.file, oldSessionFile);
				const newSessionFile = destinationOf(oldSessionFile);
				const oldArtifactsDir = artifactsDirectoryFor(oldSessionFile);
				const newArtifactsDir = artifactsDirectoryFor(newSessionFile);
				const sessionPathChanged = !sameSessionKey(this.#storage, oldSessionFile, newSessionFile);
				// Two things go by the artifacts directory's name: the tool artifacts, a directory on local disk
				// whatever holds the transcript, which moves when it resolves to another directory; and what the
				// storage keeps under that name (the subagent transcripts and, on a key-indexed store, the unsent
				// draft), which moves when its key does (`sameSessionKey`). A relative key moving onto the absolute key
				// it resolves to moves the stored tree and leaves the one directory on disk both name where it is.
				const artifactDirChanged =
					oldArtifactsDir !== null &&
					newArtifactsDir !== null &&
					path.resolve(oldArtifactsDir) !== path.resolve(newArtifactsDir);
				const storedTreeChanged =
					oldArtifactsDir !== null &&
					newArtifactsDir !== null &&
					!sameSessionKey(this.#storage, oldArtifactsDir, newArtifactsDir);
				sessionFileExisted = await this.#storage.exists(oldSessionFile);
				let sessionMoved = false;
				let artifactsRenamed = false;
				let movedTranscripts: TranscriptPlacement[] = [];
				const artifactRelocation: ArtifactRelocation = new Map();

				try {
					if (sessionFileExisted && sessionPathChanged) {
						// The drain awaited: re-check that both paths still hold the
						// sessions we checked.
						await assertSourceIsOurs(oldSessionFile, this.#sessionId);
						await claimDestination(newSessionFile);
						// Until the store confirms the rename, a write waits for it (see #liveRelocationWritePath).
						if (relocating) relocating.phase = "renaming";
						try {
							await this.#moveSessionFile(oldSessionFile, newSessionFile, "move");
						} catch (err) {
							if (relocating) relocating.phase = "source";
							throw err;
						}
						if (relocating) relocating.phase = "dest";
						sessionMoved = true;
						// The claim names the file its writer appends to, and the
						// journal is at the new path from here on. Point it there
						// before the artifact directory is relocated below — an
						// awaited rename a scan can land in the middle of — and
						// without giving the lease up for an instant, which a move
						// must not do. A scan then still reads this journal as the
						// one a session here is running, not as a copy of it.
						if (this.#sessionClaim?.release) {
							this.#storage.retargetWriterClaim?.(this.#sessionClaim.sessionId, newSessionFile);
						}
					}

					// The subagent transcripts open in this process under the tree go with it: each one's writes wait
					// until the tree has moved, and then go where it put the transcript (see #holdLiveTranscripts).
					if ((artifactDirChanged || storedTreeChanged) && oldArtifactsDir && newArtifactsDir) {
						heldTranscripts = await this.#holdLiveTranscripts(oldArtifactsDir, newArtifactsDir);
					}
					if (artifactDirChanged) {
						let artifactStat: fs.Stats | null = null;
						try {
							artifactStat = await fs.promises.stat(oldArtifactsDir);
						} catch (err) {
							if (!isEnoent(err)) throw err;
						}
						if (artifactStat?.isDirectory()) {
							// Artifacts are local files whatever holds the transcript, and a
							// key-indexed storage creates no directory for the session.
							await fs.promises.mkdir(path.dirname(newArtifactsDir), { recursive: true });
							// Only a whole-directory rename can be undone by renaming back;
							// a merge leaves the rollback below to the session file alone.
							const disposition = await relocateArtifactsDirectory(
								oldArtifactsDir,
								newArtifactsDir,
								artifactRelocation,
								{
									includeTranscripts: !movedCarryJournal,
									storedJournals:
										this.#storage instanceof FileSessionStorage ? undefined : storedJournalsOf(this.#storage),
								},
							);
							artifactsRenamed = disposition === "renamed";
						}
					}
					if (storedTreeChanged) {
						if (!movedCarryJournal) {
							const fileStorage = this.#storage instanceof FileSessionStorage;
							movedTranscripts = await moveTranscriptTree(
								this.#storage,
								oldArtifactsDir,
								newArtifactsDir,
								fileStorage ? "*.jsonl" : "*",
								fileStorage
									? ({ from, to }, recovered) =>
											allowsTranscriptRecovery(
												oldArtifactsDir,
												newArtifactsDir,
												from,
												to,
												artifactRelocation,
												recovered,
											)
									: undefined,
							);
						} else if (!(this.#storage instanceof FileSessionStorage)) {
							// A collision continuation's transcripts go by its fenced carry; only the drafts move here.
							for (const draft of [SESSION_DRAFT_NAME, DRAFT_ONLY_SESSION_MARKER]) {
								movedTranscripts.push(
									...(await moveTranscriptTree(this.#storage, oldArtifactsDir, newArtifactsDir, draft)),
								);
							}
						}
					}
					treeMoved = artifactDirChanged || storedTreeChanged;
				} catch (err) {
					// Each undo step runs whatever the one before it did: a tree that cannot go back does not keep the
					// journal from going back.
					const undoFailures: string[] = [];
					if (movedTranscripts.length > 0) {
						try {
							await restoreTranscripts(this.#storage, movedTranscripts);
						} catch (rollbackErr) {
							undoFailures.push(
								`Failed to move subagent transcripts and rollback: ${describeThrown(rollbackErr)}`,
							);
						}
					}
					if (artifactsRenamed && oldArtifactsDir && newArtifactsDir) {
						try {
							await fs.promises.rename(newArtifactsDir, oldArtifactsDir);
						} catch (rollbackErr) {
							undoFailures.push(`Failed to move artifacts and rollback: ${describeThrown(rollbackErr)}`);
						}
					}

					if (sessionMoved) {
						if (relocating) relocating.phase = "renaming";
						try {
							await this.#moveSessionFile(newSessionFile, oldSessionFile, "rollback");
							if (relocating) relocating.phase = "source";
						} catch (rollbackErr) {
							if (relocating) relocating.phase = "dest";
							// The journal stays at the destination. The manager names it there, with the directory and
							// the working directory that go with it, and writes there: its caller reads these to learn
							// where the session is, and a manager that named the source would write a journal nobody
							// reads while the conversation sits in the one at the destination.
							this.#nameMovedJournal(oldSessionFile, newSessionFile, {
								recordPrevious: true,
								keptBytes: true,
								recordLeft: false,
							});
							this.#nameMovedWorkspace(resolvedCwd, nextSessionDir);
							this.#rememberBreadcrumb(resolvedCwd, newSessionFile);
							undoFailures.push(`Failed to move session file and rollback: ${describeThrown(rollbackErr)}`);
						}
						// The claim followed the journal to the destination as it landed; it names the file
						// its writer appends to, which is the source again.
						if (this.#sessionClaim?.release) {
							this.#storage.retargetWriterClaim?.(this.#sessionClaim.sessionId, oldSessionFile);
						}
					}

					// The move's own failure first, then each undo step that failed.
					if (undoFailures.length > 0) throw new Error(`${describeThrown(err)}; ${undoFailures.join("; ")}`);
					throw this.#storage.renameNoReplace ? refusedByTakenKey(err) : err;
				}

				this.#nameMovedJournal(oldSessionFile, newSessionFile, {
					recordPrevious: sessionFileExisted && sessionPathChanged,
					keptBytes: !sessionPathChanged || sessionMoved,
					recordLeft: sessionPathChanged,
				});
				if (movedCarryJournal && storedTreeChanged) {
					// Revisit the old tree only after the new root is confirmed. In particular, a file already under
					// the workspace destination cannot acquire children through a directory move.
					this.#unpublishedMoves.push({ from: oldSessionFile, to: newSessionFile });
				}
				// Path is repointed; hot-path appends may use `#sessionFile` again.
				this.#sessionFileRelocating = null;
			}

			this.#nameMovedWorkspace(resolvedCwd, nextSessionDir);
			if (movedCarryJournal && this.#sessionFile) {
				this.#carryJournal = {
					id: this.#sessionId,
					file: this.#sessionFile,
					stamp: carriedJournalStamp(this.#header),
				};
			}

			// Rewrite at the new location when the file already existed (update cwd) or
			// there is in-memory output worth materializing; otherwise stay lazy.
			const hasAssistant = this.#historyContainsAssistantMessage();
			const rewroteAtDestination = Boolean(
				this.#persist && this.#sessionFile && (sessionFileExisted || hasAssistant),
			);
			if (rewroteAtDestination) {
				this.#forceFileCreation = true;
				await this.#rewriteAtomically();
				// The rewrite can queue appends for entries recorded while it
				// published. Confirm those too before reporting the move complete.
				await this.flush();
			} else if (
				relocationToken &&
				relocationToken.preWriteValid &&
				this.#canRefreshFromWriteToken(relocationToken) &&
				relocationToken.cell.activePatches === 0
			) {
				const rev = ++relocationToken.cell.nextRevision;
				relocationToken.cell.wholeRevision = rev;
				relocationToken.publishedRevision = rev;
				this.#provenanceWholeRevision = rev;
			}
			moveSucceeded = true;

			if (this.#sessionFile) await this.#rememberBreadcrumbAsync(resolvedCwd, this.#sessionFile);
		} catch (error) {
			if (relocationToken) {
				if (this.#relocationWriteToken === relocationToken) this.#relocationWriteToken = undefined;
				this.#settleWholeWrite(relocationToken, false);
			}
			const relocating = this.#sessionFileRelocating;
			// The journal is where the manager names it: at the source after a refused rename or a completed undo, at
			// the destination after an undo that could not move it back. Release the routing fence there so its normal
			// append / rewrite path sends entries held while the rename ran.
			const journalNamed =
				(relocating?.phase === "source" && this.#sessionFile === relocating.source) ||
				(relocating?.phase === "dest" && this.#sessionFile === relocating.dest);
			if (journalNamed && this.#hasUnsavedEntries()) {
				this.#sessionFileRelocating = null;
				this.#appendToCurrentSessionFile();
				// Persistence failures are already latched and reported by the
				// write path. Keep the move error rather than replacing it.
				await this.flush().catch(() => undefined);
			}
			throw error;
		} finally {
			if (relocationToken) {
				if (this.#relocationWriteToken === relocationToken) this.#relocationWriteToken = undefined;
				this.#settleWholeWrite(relocationToken, moveSucceeded);
			}
			this.#sessionFileRelocating = null;
			// The destination is ours or untouched now.
			destination?.release();
			// The subagent transcripts the tree carried are named where it is now, and a follow that waited for this move
			// reads where the session is.
			this.#releaseLiveTranscripts(heldTranscripts, treeMoved);
			if (treeMoveKey && sessionTreeMoves.get(treeMoveKey) === treeMove.promise)
				sessionTreeMoves.delete(treeMoveKey);
			treeMove.resolve();
			// Whether the move landed or rolled back, the path this manager
			// writes is settled here; a rollback restores the old one and
			// notifies nothing.
			this.#notifySessionFileChanged(previousSessionFile);
			// The same transcript, written at another path: a reader holding the path it left can follow it there.
			// A rollback is a relocation of its own, back to where it started.
			this.#notifySessionRelocated(previousSessionFile, this.#sessionFile);
		}
	}

	/**
	 * Name `newSessionFile` this session's journal after a move from `oldSessionFile`, as a completed move does and as
	 * one does whose undo could not move the journal back. `recordPrevious`: the journal was at the old path, which
	 * its header records. `keptBytes`: the file holds this manager's tracked bytes (a rename carried them, or the path
	 * is the same), so what the manager expects of it still applies. Otherwise the destination holds none of them, and
	 * a recreate-from-memory must publish against an absent file rather than a stale size.
	 */
	#nameMovedJournal(
		oldSessionFile: string,
		newSessionFile: string,
		moved: { recordPrevious: boolean; keptBytes: boolean; recordLeft?: boolean },
	): void {
		if (moved.recordPrevious) {
			this.#header.previousSessionFiles = [
				...new Set([...(this.#header.previousSessionFiles ?? []), path.resolve(oldSessionFile)]),
			];
		}
		// What this manager knows, and does not know, about the journal follows it to the new path: a journal
		// it could not read is still unread there, so the destination is read before it is written.
		if (this.#unreadJournal !== undefined && this.#unreadJournal.file === oldSessionFile)
			this.#unreadJournal = { file: newSessionFile, sessionId: this.#unreadJournal.sessionId };
		// The key this session is moving OFF is recorded here, at the cutover, while this manager still knows
		// it: a close after the move waits for the writes of the sessions it had, and a session whose file is
		// named otherwise than by its id (`current.jsonl`) is found by no other means. It goes before the
		// assignment below, since every record of a left session reads #sessionFile.
		if (moved.recordLeft) this.#recordLeftSession(this.#sessionId, oldSessionFile);
		this.#journalHolder.nothingToOwe(newSessionFile, "moved-with");
		if (this.#unpublishedFreshPath === oldSessionFile) this.#unpublishedFreshPath = newSessionFile;
		// A subagent following a move-off needs the sibling's current artifacts directory after a relocation.
		if (this.#movedOffFrom.size > 0 && oldSessionFile !== newSessionFile) {
			const oldPath = path.resolve(oldSessionFile);
			const newPath = path.resolve(newSessionFile);
			for (const from of this.#movedOffFrom) {
				const moveOff = sessionMoveOffs.get(from);
				if (moveOff?.to === oldPath) moveOff.to = newPath;
			}
		}
		if (!moved.keptBytes) {
			this.#expectedDiskSize = null;
			this.#oversizedLines = new Set();
			this.#durable = undefined;
		}
		this.#artifactManager = null;
		this.#artifactManagerSessionFile = null;
		// Idempotent with the retarget made as the journal is renamed; this one also covers a path change with no
		// rename to do (a session with nothing on disk yet).
		if (this.#sessionClaim?.release) {
			this.#storage.retargetWriterClaim?.(this.#sessionClaim.sessionId, newSessionFile);
		}
	}

	/**
	 * Hold the writes of each subagent transcript open in this process on this storage under `oldArtifactsDir`, which a
	 * move of this session is about to carry to `newArtifactsDir`. While the tree moves, the transcript's path is in
	 * flux (a relocation in its `"renaming"` phase, so no synchronous write names a path where the store refuses an
	 * unconfirmed one), and its disk queue waits behind the hold, once the work queued before it has run. Resolves
	 * with the holds, which {@link #releaseLiveTranscripts} ends.
	 */
	async #holdLiveTranscripts(oldArtifactsDir: string, newArtifactsDir: string): Promise<HeldTranscript[]> {
		const tree = path.resolve(oldArtifactsDir);
		const held: HeldTranscript[] = [];
		const drained: Array<Promise<void>> = [];
		for (const ref of liveSessionManagers) {
			const manager = ref.deref();
			if (!manager) {
				liveSessionManagers.delete(ref);
				continue;
			}
			const file = manager.#sessionFile;
			if (
				manager === this ||
				manager.#storage !== this.#storage ||
				manager.#released ||
				manager.#sessionFileRelocating ||
				!file ||
				!path.resolve(file).startsWith(`${tree}${path.sep}`)
			) {
				continue;
			}
			const relocation: SessionFileRelocation = {
				source: file,
				dest: path.join(newArtifactsDir, path.relative(tree, path.resolve(file))),
				phase: "renaming",
			};
			const reached = Promise.withResolvers<void>();
			const hold = Promise.withResolvers<void>();
			manager.#sessionFileRelocating = relocation;
			manager.#treeMoveHold = hold.promise;
			manager.#closeWriterEventually();
			void manager.#scheduleDiskWork(
				async () => {
					reached.resolve();
					await hold.promise;
				},
				{ ignoreEpoch: true },
			);
			drained.push(reached.promise);
			held.push({ manager, relocation, release: hold.resolve });
		}
		await Promise.all(drained);
		return held;
	}

	/**
	 * End the holds {@link #holdLiveTranscripts} took. Where the tree moved, each transcript is named at its path under
	 * the tree's new place, the bytes the manager tracks with it, as a move of its own names it; otherwise it stays
	 * where it was. Then the writes it held go there.
	 */
	#releaseLiveTranscripts(held: HeldTranscript[], treeMoved: boolean): void {
		for (const { manager, relocation, release } of held) {
			if (manager.#sessionFileRelocating === relocation) {
				manager.#sessionFileRelocating = null;
				if (treeMoved && manager.#sessionFile === relocation.source) {
					manager.#nameMovedJournal(relocation.source, relocation.dest, {
						recordPrevious: false,
						keptBytes: true,
					});
					manager.#notifySessionFileChanged(relocation.source);
					manager.#notifySessionRelocated(relocation.source, relocation.dest);
				}
			}
			manager.#treeMoveHold = undefined;
			release();
			if (!manager.#released && manager.#hasUnsavedEntries()) manager.#appendToCurrentSessionFile();
		}
	}

	/**
	 * The working directory and session directory of a session whose journal is at a move's destination: the move
	 * completed, or its undo could not move the journal back.
	 */
	#nameMovedWorkspace(resolvedCwd: string, nextSessionDir: string): void {
		this.#cwd = resolvedCwd;
		this.#sessionDir = nextSessionDir;
		this.#header.cwd = resolvedCwd;
		// The stash is scoped to the conversation's pre-move state: a moved
		// session must not let a later opted-in request promote it. Refusals,
		// a completed internal undo and the no-op early return never get here,
		// so all three keep it; a caller undoing this move through
		// rollbackMove() re-derives it from the captureState() snapshot.
		this.clearTaskSiblingCandidate();
		// Clear only once the journal is at the destination. If the move
		// threw before, keep the flag so the next relocation retries.
		this.#fallbackRuntimeOnly = false;
		if (this.#additionalDirectories.length === 0) {
			this.#header.additionalDirectories = undefined;
		} else {
			// Re-filter additional roots: the new cwd may have been an
			// additional root, or it may now contain one.
			this.#additionalDirectories = this.#additionalDirectories.filter(d => d !== resolvedCwd);
			this.#header.additionalDirectories =
				this.#additionalDirectories.length > 0 ? this.#additionalDirectories : undefined;
		}
	}

	/**
	 * Force the session onto disk even with no assistant message yet (ACP
	 * session/new must create a discoverable file immediately). A subagent
	 * transcript on a store that claims it under its parent's lease resolves
	 * only once its entries are durable where it or its follow of the parent
	 * (see {@link #followParentMove}) wrote them, and rejects with the failure
	 * when they did not land.
	 */
	async ensureOnDisk(): Promise<void> {
		const sessionFile = this.#sessionFile;
		if (!this.#persist || !sessionFile) return;
		this.#forceFileCreation = true;
		if (this.#hasUnsavedEntries()) await this.#rewriteAtomically();
		// The parent's lease governs a subagent transcript's writes. Once it is lost the rewrite writes nothing while
		// the transcript follows its parent, a loss the rewrite's own write meets starts a follow and settles
		// unlatched, and the store refuses an entry already handed to the writer only when it commits. Wait for those
		// writes and any follow they start as flush does, which rejects when an entry did not land.
		const root = this.#storage.acquireSessionClaim ? sessionLeaseRoot(sessionFile) : undefined;
		if (this.#parentMoveFollow || (root && path.resolve(sessionFile).startsWith(`${root.stem}${path.sep}`))) {
			await this.flush();
		}
	}

	/** Persist this session's transcript as a newly identified OMP session. */
	async persistCopy(
		options?: { sessionDir?: string; suppressBreadcrumb?: boolean },
		storage: SessionStorage = defaultSessionStorage(),
	): Promise<SessionManager> {
		// The copy holds every entry: those before the newest compaction's cut are read first.
		if (this.#history) await this.loadHistory();
		const sessionDir = options?.sessionDir ?? SessionManager.getDefaultSessionDir(this.#cwd, undefined, storage);
		// An in-memory source holds every entry, and the copy persists: it moves older ones to a store.
		const coldStore = this.#persist ? this.#coldStoreEnabled : true;
		const manager = new SessionManager(this.#cwd, sessionDir, true, storage, coldStore);
		manager.#storeMasking = this.#storeMasking;
		manager.#suppressBreadcrumb = options?.suppressBreadcrumb === true;
		manager.#resetToNewSession({ taskPromptCacheKey: this.#header.taskPromptCacheKey });
		// The copy holds this session's entries.
		manager.#startedSessionFile = undefined;
		manager.#sessionName = this.#sessionName;
		manager.#titleSource = this.#titleSource;
		manager.#titleUpdatedAt = this.#titleUpdatedAt;
		manager.#header.title = this.#sessionName;
		manager.#header.titleSource = this.#titleSource;
		// The copy is another journal that holds this one's entries under the same ids: its summaries stay valid.
		manager.#header.summaryJournalLineage = this.#summaryLineage();
		manager.#additionalDirectories = [...this.#additionalDirectories];
		manager.#header.additionalDirectories =
			manager.#additionalDirectories.length > 0 ? [...manager.#additionalDirectories] : undefined;
		// A whole entry is copied as `structuredClone` copies it (a `Date` or `Map` in a custom entry stays one), as
		// deep as a transcript line holds; a cold one is copied as a new cold entry over the same record.
		manager.#entries = this.#entries.map(entry =>
			isColdEntry(entry) ? copyColdEntry(entry) : structuredCloneDeep(entry),
		);
		manager.#loadRevision++;
		manager.#readRevision++;
		manager.#adoptColdStore(this.#coldStore);
		manager.#reindexEntries();
		manager.#rebase(manager.#entries);
		manager.#forceFileCreation = true;
		try {
			await manager.#rewriteAtomically();
		} catch (error) {
			// No caller gets the copy to close, so its hold on the store goes now, not at a collection.
			manager.#releaseColdStore();
			throw error;
		}
		return manager;
	}

	/**
	 * Stage a synchronous group of entry appends and publish the resulting full
	 * journal with one atomic replace. A failed publish removes only the staged
	 * entries, preserves/reparents entries appended concurrently, restores the
	 * prior durable file view, and clears the failed writer latch for retry.
	 *
	 * The callback MUST be synchronous.
	 */
	appendEntriesAtomically<T>(append: () => T): Promise<T> {
		return this.#withAtomicPersistenceLock(() => this.#appendEntriesAtomicallyLocked(append));
	}

	#appendEntriesAtomicallyLocked<T>(append: () => T): Promise<T>;
	#appendEntriesAtomicallyLocked<T>(
		append: () => T,
		prepare: () => Promise<boolean | WithheldWriteCondition>,
	): Promise<T | undefined>;
	async #appendEntriesAtomicallyLocked<T>(
		append: () => T,
		prepare?: () => Promise<boolean | WithheldWriteCondition>,
	): Promise<T | undefined> {
		if (!this.#persist || !this.#sessionFile) return !prepare || (await prepare()) ? append() : undefined;
		if (this.#atomicEntryBatch) throw new Error("Atomic persistence lock ownership was violated.");
		try {
			await this.ensureOnDisk();
			await this.flush();
		} catch (error) {
			const operationError = toError(error);
			await this.#authoritativelyRewriteCurrentStateLocked(operationError);
			this.#notifyDurableEntries();
			throw error;
		}
		const prepared = prepare ? await prepare() : true;
		if (!prepared) return undefined;

		const batch: AtomicEntryBatch = {
			collecting: true,
			entryIds: new Set(),
			deferredNotifications: [],
			preBatchLeafId: this.#index.leafId(),
			externalLeafChanged: false,
			externalLeafId: null,
			withheldWrite: prepared === true ? undefined : prepared,
		};
		this.#atomicEntryBatch = batch;
		let result!: T;
		try {
			try {
				result = append();
			} finally {
				batch.collecting = false;
			}
			await this.#rewriteAtomically();
			if (this.#hasUnsavedEntries()) {
				throw new Error("Atomic session batch was superseded before commit.");
			}
			this.#atomicEntryBatch = undefined;
			this.#notifyDurableEntries(batch.deferredNotifications);
			return result;
		} catch (error) {
			batch.collecting = false;
			const operationError = toError(error);
			this.#rollbackAtomicEntryBatch(batch);
			if (error instanceof WithheldDestinationChangedError) {
				this.#atomicEntryBatch = undefined;
				throw error;
			}
			try {
				await this.#authoritativelyRewriteCurrentStateLocked(operationError);
			} catch (repairError) {
				const retainedNotifications = batch.deferredNotifications.filter(entry => !batch.entryIds.has(entry.id));
				this.#pendingDurabilityNotifications.push(...retainedNotifications);
				this.#atomicEntryBatch = undefined;
				this.#fileIsCurrent = false;
				this.#rewriteRequired = true;
				if (repairError instanceof SessionPersistenceIndeterminateError) throw repairError;
				throw this.#latchIndeterminate(operationError, [toError(repairError)]);
			}
			const retainedNotifications = batch.deferredNotifications.filter(entry => !batch.entryIds.has(entry.id));
			this.#atomicEntryBatch = undefined;
			this.#notifyDurableEntries(retainedNotifications);
			throw error;
		}
	}

	/**
	 * Replace an uncertain append tail with the authoritative in-memory journal.
	 * Callers must only use this for monotonic recovery where every retained
	 * entry remains intended (for example, an explicit terminal tombstone).
	 */
	recoverPersistenceFromCurrentState(): Promise<void> {
		return this.#withAtomicPersistenceLock(async () => {
			if (!this.#persist || !this.#sessionFile) return;
			if (this.#atomicEntryBatch) throw new Error("Atomic persistence lock ownership was violated.");
			const operationError =
				this.#diskFailure ?? new Error("Authoritative session persistence recovery was requested.");
			await this.#authoritativelyRewriteCurrentStateLocked(operationError);
			this.#notifyDurableEntries();
		});
	}

	/**
	 * Append the entries storage is missing past the durable frontier, and
	 * only append: when {@link #frontierMatchingSessionFile} holds. Anything
	 * else (a journal that needs a republish, a file that vanished or does not
	 * measure what the frontier issued, a move or atomic rewrite in flight,
	 * another live owner) is left to the next append, so flushing never starts
	 * a full rewrite and never recreates a deleted file. Writes nothing while
	 * an atomic batch is open, once the entries are released, or after
	 * {@link seal} unless `afterSeal` (close's terminal write). An
	 * indeterminate failure does not stop it, because the size check already
	 * refuses a file this manager cannot account for.
	 */
	#healMissingEntries(afterSeal = false): void {
		// A session that stopped under OMP_SESSION_EXCLUSIVE=1 writes nothing more, close()'s heal after the seal
		// included: another process holds its file.
		if (this.#exclusiveStop) return;
		if ((this.#released && !afterSeal) || this.#entriesReleased || this.#atomicEntryBatch) return;
		if (this.#pendingDropOfSessionFile()) return;
		// Nor on a journal another writer replaced, found once sealed: that close rejects instead.
		if (this.#sessionFile !== undefined && this.#sealedJournalReplaced === this.#sessionFile) return;
		if (this.#sessionFileRelocating || this.#atomicRewriteFenceEpoch === this.#diskEpoch) return;
		// A queued write's conflict recovery publishes the whole transcript (see #recoverQueuedConflict).
		if (this.#queuedConflictRecovery) return;
		if (!this.#hasUnsavedEntries()) return;
		// Nor before the claim's check of a read adopted with no claim held, or the read of the byte a read frontier ends
		// with (#waitsForLineEnd), whose ends write them.
		const file = this.#sessionFile;
		if (file && (this.#waitsForClaimRecheck(file) || this.#waitsForLineEnd(file))) return;
		const durable = this.#frontierMatchingSessionFile();
		if (durable) this.#appendTailPastFrontier(durable);
	}

	/**
	 * {@link #healMissingEntries} on the disk queue, then wait until a deferring backend confirms what it wrote.
	 * Under `waits` every one of those waits runs on the caller's one deadline, and the first to run out ends this
	 * call: a repair of a store that never settles is the same hold as any other.
	 */
	async #healMissingEntriesAndSettle(afterSeal = false, waits?: BoundedWaits): Promise<void> {
		const under = async (work: Promise<unknown>): Promise<boolean> =>
			waits ? (await waits.within(SESSION_WAIT.flushHeal, work)) === "done" : (await work, true);
		const scheduled = this.#scheduleDiskWork(async () => this.#healMissingEntries(afterSeal), {
			ignoreEpoch: true,
		}).catch(() => undefined);
		if (!(await under(scheduled))) return;
		const drained = this.#scheduleDiskWork(async () => {
			await this.#storage.drain(this.#sessionFile);
		}).catch(() => undefined);
		if (!(await under(drained))) return;
		await under(Promise.all(this.#pendingAppendConfirmations));
	}

	/**
	 * Flush pending writes. Call before switching sessions or on shutdown.
	 * Entries storage is missing (an append that failed, a snapshot restored
	 * past them) are written first. Rejects with the latched failure only
	 * while storage is still not proven to hold every entry; content a failed
	 * rewrite could not publish (a maintenance edit, a header change) waits
	 * for the next full rewrite instead. While a {@link dropSession} deletes
	 * the current file, this waits for the delete to settle first. After an
	 * `OMP_SESSION_EXCLUSIVE=1` stop it rejects with the stop
	 * ({@link SessionExclusiveStopError}) while storage does not hold every entry.
	 * A queued whole rewrite settles first along with any sibling's artifact copy.
	 *
	 * A resolved flush confirms that storage holds the first header of a fresh spawn and its recorded entries.
	 * A later header or title edit the store refused stays owed ({@link #owesHeaderPublish}) for the next write
	 * or the close, which reports a failure to store it.
	 */
	async flush(): Promise<void> {
		const boundMs = sessionFlushDrainBoundMs();
		const waits = new BoundedWaits(boundMs, {
			giveUp: () => this.#storage.sessionClaimLost?.(this.#sessionId) === true,
			tell: said => this.#tellWaiting(said),
			pending: () => this.#pendingNow(),
		});
		try {
			await this.#flushUnder(waits);
		} finally {
			waits.stop();
		}
	}

	/**
	 * {@link flush}'s waits, every one of them on this call's one deadline ({@link SESSION_FLUSH_DRAIN_BOUND_MS}).
	 * The first wait to run out ends the call with {@link SessionFlushNotDrainedError}, which names that wait and
	 * every path that still has a write queued. The work goes on in the background: it is neither cancelled nor
	 * dropped, so a later flush or close waits for it under a deadline of its own rather than writing it again.
	 */
	async #flushUnder(waits: BoundedWaits): Promise<void> {
		/** The rejection this flush ends with once one of its waits ran out. */
		const gaveUp = (): SessionFlushNotDrainedError => {
			const own = this.#unsettledOwnPaths();
			const paths = own.length > 0 ? own : this.#sessionFile ? [this.#sessionFile] : [];
			const refusal = new SessionFlushNotDrainedError(paths, waits.boundMs, waits.expiredWait);
			logger.error(
				`session flush gave up after ${waits.boundMs} ms at ${waits.expiredWait ?? "a wait of its own"} with writes still queued on ${paths.join(", ") || "this session's store"}`,
			);
			return refusal;
		};
		const dropping = this.#pendingDrop?.settled.promise;
		if (dropping && (await waits.within(SESSION_WAIT.drop, dropping)) !== "done") throw gaveUp();
		// Entries waiting for the store to load the session's directory are written once it has.
		if (this.#scopeLoad && (await waits.within(SESSION_WAIT.scopeLoad, this.#scopeSettled())) !== "done") {
			throw gaveUp();
		}
		// So are entries waiting for the check the claim owes a read adopted with no claim held.
		if ((await waits.within(SESSION_WAIT.claimRecheck, this.#claimRecheckSettled())) !== "done") throw gaveUp();
		if (!this.#persist || !this.#sessionFile) return;
		// A refused write found while draining may start a parent follow (see
		// #followParentMove); its publish in the parent's sibling is flushed too.
		for (let pass = 0; pass < 4; pass++) {
			// Failures below are reported through the latch; whether they cost an
			// entry is decided once everything has settled.
			if (
				this.#pendingWholeRewrite &&
				(await waits.within(SESSION_WAIT.flushFollow, this.#pendingWholeRewrite)) !== "done"
			) {
				throw gaveUp();
			}
			const written = this.#scheduleDiskWork(async () => {
				const writer = this.#writer;
				if (writer?.isOpen() && !writer.getError()) await writer.flush();
			}).catch(() => undefined);
			if ((await waits.within(SESSION_WAIT.flushWriter, written)) !== "done") throw gaveUp();
			// Drain any fire-and-forget backing writes (e.g. `writeTextSync` queued
			// on IndexedSessionStorage during `flushSync`) so callers relying on
			// flush() see the write durably visible to readers.
			const drained = this.#scheduleDiskWork(async () => {
				await this.#storage.drain(this.#sessionFile);
			}).catch(() => undefined);
			if ((await waits.within(SESSION_WAIT.flushDrain, drained)) !== "done") throw gaveUp();
			if (
				(await waits.within(SESSION_WAIT.flushConfirmations, Promise.all(this.#pendingAppendConfirmations))) !==
				"done"
			) {
				throw gaveUp();
			}
			const copying = this.#pendingArtifactCopy?.done;
			if (copying && (await waits.within(SESSION_WAIT.flushArtifacts, copying)) !== "done") throw gaveUp();
			if ((await waits.within(SESSION_WAIT.flushCarry, this.#carryChildrenOfUnpublishedMoves())) !== "done") {
				throw gaveUp();
			}
			if (this.#hasUnsavedEntries()) {
				await this.#healMissingEntriesAndSettle(false, waits);
				if (waits.expiredWait !== undefined) throw gaveUp();
			}
			// A heal can start the claim's check, or the read of the byte a read frontier ends with, whose end writes what
			// waited for it: the next pass drains that write.
			if (this.#claimRecheckWait || this.#scopeLoad) {
				if ((await waits.within(SESSION_WAIT.claimRecheck, this.#claimRecheckSettled())) !== "done") throw gaveUp();
				if ((await waits.within(SESSION_WAIT.scopeLoad, this.#scopeSettled())) !== "done") throw gaveUp();
				continue;
			}
			if (!this.#parentMoveFollow && !this.#queuedConflictRecovery && !this.#pendingWholeRewrite) break;
			const following = this.#parentMoveFollow;
			if (following && (await waits.within(SESSION_WAIT.flushFollow, following)) !== "done") throw gaveUp();
			const recovering = this.#queuedConflictRecovery;
			if (recovering && (await waits.within(SESSION_WAIT.flushFollow, recovering)) !== "done") throw gaveUp();
		}
		// A title this session owes whose store has not run, waited for its record, or found no slot to write.
		if (this.#owesTitle()) await this.#storeOwedTitle(this.#released);
		await this.#rejectIfStopLeftEntriesUnsaved();
		if (this.#owesFirstFreshPublish()) {
			throw this.#diskFailure ?? new Error("The fresh session header has not been stored");
		}
		if (this.#diskFailure && !this.#allEntriesHandedToStorage()) throw this.#diskFailure;
	}

	/**
	 * Synchronously makes the current append-only session durable. Avoid rewriting
	 * an already-current file: large restored sessions can contain GiB of compacted
	 * history, and Ctrl+C must not rebuild the whole JSONL string just to flush.
	 * Throws the latched failure only while storage is not proven to hold every entry.
	 * After an `OMP_SESSION_EXCLUSIVE=1` stop that left an entry unsaved it throws the stop.
	 *
	 * While a {@link dropSession} deletes the current file this returns without
	 * touching it and without throwing: the entries it would write are either
	 * discarded with the file the caller asked to delete, or, when the delete
	 * fails, appended by the next append, `flush()` or `close()`.
	 *
	 * While a move across devices publishes the session's file, entries made
	 * meanwhile wait for it in memory: this throws
	 * {@link SessionEntriesHeldByMoveError}, which names them, rather than
	 * return as if they were on disk.
	 */
	flushSync(): void {
		if (!this.#persist || !this.#sessionFile) return;
		if (this.#pendingDropOfSessionFile()) return;
		if (this.#atomicEntryBatch) throw new Error("Cannot synchronously flush during an atomic session batch.");
		const stop = this.#exclusiveStop;
		if (stop && this.#stopLeftEntriesUnsaved(stop)) throw stop.error;
		if (this.#hasUnsavedEntries()) this.#appendToCurrentSessionFile();
		else {
			const writer = this.#writer;
			if (writer?.isOpen() && !writer.getError()) writer.flushSync?.();
		}
		if (this.#diskFailure && !this.#allEntriesHandedToStorage()) throw this.#diskFailure;
		const held = this.#entriesHeldByPublish();
		if (held) throw held;
	}

	/**
	 * Entries a move across devices holds in memory while it publishes the session's file (see
	 * {@link #liveRelocationWritePath}), as the error that says so; `undefined` when there are none.
	 */
	#entriesHeldByPublish(): SessionEntriesHeldByMoveError | undefined {
		const relocating = this.#sessionFileRelocating;
		if (!relocating?.publishing || !this.#hasUnsavedEntries()) return undefined;
		const durable = this.#durable;
		const issued = durable?.generation === this.#entriesGeneration ? durable.issued : 0;
		return new SessionEntriesHeldByMoveError(relocating.source, relocating.dest, this.#entries.length - issued);
	}

	/**
	 * {@link flushSync}, then, on a storage that only queues the publish
	 * (indexed backends such as SQL), the wait for that publish: the promise
	 * settles once {@link flush} has seen the store take every queued write, and
	 * rejects when one failed. `undefined` when the synchronous flush alone made
	 * the session durable (file and memory storage).
	 *
	 * On such a storage a rewrite queued while this manager's own earlier
	 * publish is unconfirmed fails the store's size check. That publish's
	 * confirmation rewrites the transcript, the refused entries included, so
	 * the wait covers it before {@link flush} reports what is left. When the
	 * drain of this session's file fails and the flush still fails after it,
	 * the wait rejects with the drain's error (a failed write to this file, or
	 * to another while the store has landed none since; see
	 * {@link SessionStorage.drain}) instead of the size-check conflict the
	 * flush still holds.
	 *
	 * A write the lease fence refused latches no failure: the loss moves the
	 * session to a sibling, whose publish carries the refused entries. Under
	 * `OMP_SESSION_EXCLUSIVE=1` the loss stops the session instead, and writes
	 * them nowhere. So the promise also rejects when the session stopped, or
	 * when storage still lacks an entry once the flush has settled.
	 *
	 * A session read from its newest compaction's cut on whose write needs a
	 * whole rewrite is not made durable synchronously: that rewrite reads the
	 * entries before the cut first (see {@link #rewriteWithHistory}), and on any
	 * storage the promise is then {@link flush}'s, which waits for it.
	 *
	 * Entries a move across devices holds while it publishes the session's file
	 * are not durable synchronously either: the promise waits for the move to
	 * settle and flushes them, and rejects with
	 * {@link SessionEntriesHeldByMoveError} if they are still not on disk.
	 */
	flushSyncThenConfirm(): Promise<void> | undefined {
		if (!this.#storage.defersSyncPublish) {
			const move = this.#moveInFlight;
			try {
				this.flushSync();
			} catch (error) {
				if (!(error instanceof SessionEntriesHeldByMoveError) || !move) throw error;
				// The move writes them once it settles: confirm then, or name what is still not on disk.
				return move
					.then(() => this.flush())
					.then(() => {
						const left = this.#entriesHeldByPublish();
						if (left) throw left;
					});
			}
			return this.#pendingWholeRewrite ? this.flush() : undefined;
		}
		let flushed: Promise<void>;
		try {
			this.flushSync();
			flushed = this.flush();
		} catch (error) {
			if (!(error instanceof SessionWriteConflictError)) throw error;
			// The drain hands back (and clears) this file's first failure, and the
			// conflict latched first keeps that failure out of the persistence log:
			// report it in place of the conflict when the flush fails too.
			flushed = this.#storage.drain(this.#sessionFile).then(
				() => this.flush(),
				drainError =>
					this.flush().catch(() => {
						throw drainError;
					}),
			);
		}
		return flushed.then(() => {
			if (this.#exclusiveStop) {
				throw new Error("The session stopped under OMP_SESSION_EXCLUSIVE=1 before storage held its last entries.");
			}
			if (this.#hasUnsavedEntries()) throw new Error("Storage does not hold every entry of the session.");
		});
	}

	/**
	 * The storage's {@link SessionStorage.waitForAppendAdmission}: settles once the storage may queue more
	 * transcript appends, or at once when `signal` fires. `undefined` when there is nothing to wait for: the
	 * storage admits more now, or never makes turns wait on queued appends.
	 */
	waitForAppendAdmission(signal?: AbortSignal): Promise<void> | undefined {
		return this.#storage.waitForAppendAdmission?.(signal);
	}

	/**
	 * Drop only session files that this manager saw materialized for a draft and
	 * that still contain no durable conversation or extension state. Explicit
	 * ensureOnDisk() records (ACP session/new, handoff) stay resumable.
	 */
	async #dropIfEmptyAndNoDraft(): Promise<void> {
		if (!this.#draftOnlySessionCleanupArmed) return;
		const sessionFile = this.#sessionFile;
		if (!sessionFile || !(await this.#storage.exists(sessionFile))) {
			this.#draftOnlySessionCleanupArmed = false;
			return;
		}
		const draftPath = await this.#storedDraftKey(SESSION_DRAFT_NAME);
		if (draftPath && (await this.#storage.exists(draftPath))) return;
		if (!this.#entries.every(isDraftOnlyMetadataEntry)) {
			await this.#clearDraftOnlySessionMarker();
			this.#draftOnlySessionCleanupArmed = false;
			return;
		}
		// Another process can consume the draft and append a real conversation
		// while this manager still has a draft-only in-memory view. Backends that
		// cannot make the final content check and deletion one atomic operation
		// must skip this opportunistic cleanup rather than risk data loss.
		if (!this.#storage.deleteSessionWithArtifactsIf) return;
		try {
			const artifactsDir = this.getArtifactsDir();
			const deleted = await this.#storage.deleteSessionWithArtifactsIf(sessionFile, content => {
				// An `/annotate` draft is work in progress the session must keep.
				if (artifactsDir && hasAnnotationDraftsSync(artifactsDir, this.#header.id)) return false;
				const onDisk = parseSessionContent(content);
				return (
					!onDisk.invalidHeader &&
					onDisk.malformedRecords === 0 &&
					(onDisk.entries.slice(1) as SessionEntry[]).every(isDraftOnlyMetadataEntry)
				);
			});
			if (!deleted) {
				await this.#clearDraftOnlySessionMarker();
				this.#draftOnlySessionCleanupArmed = false;
				return;
			}
			this.#fileIsCurrent = false;
			this.#durable = undefined;
			this.#forceFileCreation = false;
			this.#hasTitleSlot = false;
			this.#draftOnlySessionCleanupArmed = false;
		} catch (err) {
			if (!isEnoent(err)) {
				logger.warn("Failed to drop empty session on close", { sessionFile, error: String(err) });
			}
		}
	}

	/**
	 * Write the entries storage is missing, then close the append writer and,
	 * unless a clone still holds it, the store of older entry bodies, so its
	 * descriptor and disk are freed now rather than at a collection. A manager
	 * that does not persist only lets go of the store. Close a
	 * manager last: an older entry of it cannot be read once its store is
	 * closed. Rejects only while storage is still not proven to hold every
	 * entry, and after an `OMP_SESSION_EXCLUSIVE=1` stop with the stop
	 * ({@link SessionExclusiveStopError}) while it does not. A sealed
	 * session whose claim's check found another writer replaced its journal
	 * writes nothing more there and rejects with
	 * {@link SessionJournalReplacedError}, its entries kept in memory. While a
	 * {@link dropSession} deletes the current file, this waits for the delete
	 * to settle first. A close that rejects while the store refuses this
	 * session's writes keeps the transcript (see {@link #hold}); a sealed
	 * session's close refused with PostgreSQL's SQLSTATE 25P03 sends it once
	 * more at once, and resolves when that send lands. A close that lands
	 * sends the sessions the same store refused and waits for those sends
	 * (see {@link #sendRefusedSessions}).
	 */
	async close(): Promise<void> {
		this.#dropStartedSessionFile();
		this.#closes++;
		// A close after one that gave up does not close a second time: the cleanup ran then, and the writes it
		// gave up on are still on their way. It waits for THOSE under a bound of its own, and reports the same
		// refusal when they have still not settled.
		const outstanding = this.#closeOutstanding;
		const refusal = this.#closeRefusal;
		if (outstanding && refusal) {
			const again = sessionCloseDrainBoundMs();
			const gone = () => this.#storage.sessionClaimLost?.(this.#sessionId) === true;
			const waits = new BoundedWaits(again, {
				giveUp: gone,
				tell: said => this.#tellWaiting(said),
				pending: () => this.#pendingNow(),
			});
			try {
				// Settled is not enough: a write that settled by FAILING is a write the store does not hold, and a
				// close that answered success on it is the silent loss this bound exists to make loud.
				const ended = await waits.within(SESSION_WAIT.ownWrites, outstanding);
				let landed = ended === "done" && (await outstanding) === true;
				// Nor is the first close's own work enough. The write that held it can be one this manager never
				// began — a subagent's transcript under the session it holds — which no promise of this manager
				// covers, so the paths the first close NAMED are asked again, one by one.
				if (landed) {
					for (const path of refusal.paths) {
						// A drain that THROWS is a write the store refused, not a write it took: a close that reads
						// the throw as an ending answers success on a line the store does not hold.
						let clean = false;
						const drained = await waits.within(
							`${SESSION_WAIT.pathDrain} ${path}`,
							this.#storage.drain(path).then(
								() => {
									clean = true;
								},
								(error: unknown) => this.#closeDrainTook.push({ path, error }),
							),
							"drain",
						);
						if (drained !== "done" || !clean) {
							landed = false;
							break;
						}
					}
				}
				// Every refusal any drain or scan of THIS close takes, with what the first close's abandoned work took
				// since (the drains above keep theirs in #closeDrainTook too), each with its path. Every close passes
				// `onRefusal`: a drain takes the failure it reports, so a second close that left it unset dropped the
				// store's last word on a write it had just covered, and then answered success on a line the store
				// does not hold.
				const took: { path: string | undefined; error: unknown }[] = this.#closeDrainTook
					.splice(0)
					.map(({ path: drained, error }) => ({ path: this.#storage.refusalPath?.(error) ?? drained, error }));
				if (landed) {
					const own = await this.#settleOwnWrites(waits.leftMs(), gone);
					const scanned = await this.#drainOwnSessions(waits.leftMs(), gone, {
						onRefusal: (error, path) => took.push({ path, error }),
						within: (what, work, operation) => waits.within(what, work, operation),
					});
					landed = own.length === 0 && scanned.unsettled.length === 0;
				}
				for (const { path, error } of took) {
					landed = false;
					logger.error("A second close took a write failure out of the session store", {
						closed: this.#closingPath() ? [this.#closingPath()] : [],
						path,
						error: toError(error).message,
					});
				}
				const refused = took[0]?.error;
				if (landed) {
					this.#closeOutstanding = undefined;
					this.#closeRefusal = undefined;
					return;
				}
				// The refusal this close answers with names the paths the first close named; a failure this close
				// took is its cause, so the caller reads what the store said rather than only that something held.
				if (refused !== undefined && refusal.cause === undefined) refusal.cause = refused;
				throw refusal;
			} finally {
				waits.stop();
			}
		}
		const closeBoundMs = sessionCloseDrainBoundMs();
		// Every wait of this close runs under one deadline, and from SESSION_WAIT_NOTICE_AFTER_MS the close says
		// what it is waiting for, to the log and to the user, until it returns on any path at all.
		const says = new BoundedWaits(closeBoundMs, {
			giveUp: () => this.#storage.sessionClaimLost?.(this.#sessionId) === true,
			tell: said => this.#tellWaiting(said),
			pending: () => this.#pendingNow(),
		});
		try {
			const closeDeadline = Date.now() + closeBoundMs;
			/** What is left of the close's bound, which every wait of this close runs under. */
			const leftMs = () => Math.max(0, closeDeadline - Date.now());
			/** The wait that ran out first, named in the report: which wait held is what an operator must know. */
			let expiredWait: string | undefined;
			/** Work this close gave up waiting for; it runs on, and a later close waits for it rather than redoing it. */
			const abandoned: Array<Promise<unknown>> = [];
			/**
			 * Whether this session's claim is gone, as the store reports it: the lease expired or another process
			 * took it. No write of this session can land validly then, so a wait on one ends at once.
			 */
			const claimGone = () => this.#storage.sessionClaimLost?.(this.#sessionId) === true;
			/**
			 * `work`'s end under what is left of this close's one deadline. `what` names the wait in the report. Work
			 * that did not end is kept ({@link #closeOutstanding}) and runs on: it is neither cancelled nor dropped.
			 */
			const within = async (
				what: string,
				work: Promise<unknown>,
				operation?: SessionStoreWait,
			): Promise<"done" | "timeout" | "claimLost"> => {
				// Through `says`, so the line this close prints while it waits names the wait it is in now.
				const outcome = await says.within(what, work, operation);
				if (outcome !== "done") {
					expiredWait ??= says.expiredWait ?? what;
					abandoned.push(work);
				}
				return outcome;
			};
			/** What no wait of this close settled, by the bound it gave up at: the close reports it rather than landing. */
			let notDrained: readonly string[] = [];
			const dropping = this.#pendingDrop?.settled.promise;
			const closingNow = () => {
				const closing = this.#closingPath();
				return closing ? [closing] : [];
			};
			if (dropping && (await within(SESSION_WAIT.drop, dropping)) !== "done") notDrained = closingNow();
			if (this.#scopeLoad && (await within(SESSION_WAIT.scopeLoad, this.#scopeSettled())) !== "done") {
				notDrained = [...new Set([...notDrained, ...closingNow()])];
			}
			// So is the check the claim owes a read adopted with no claim held (init-from-cut's recheck), whichever claim
			// started it: a write's, with the write that waits for it, or an explicit claim's (claimOpenedSession).
			const checks = Promise.all([this.#claimRecheckSettled(), this.#claimChecksSettled()]);
			if ((await within(SESSION_WAIT.claimRecheck, checks)) !== "done") {
				notDrained = [...new Set([...notDrained, ...closingNow()])];
			}
			if (!this.#persist) {
				// A clone made without persistence shares its source's store.
				this.#releaseColdStore();
				this.#releaseHeldPaths();
				if (notDrained.length > 0) throw new SessionCloseNotDrainedError(notDrained, closeBoundMs);
				return;
			}
			let failed = false;
			// What this manager had said settled when this close began to hold its transcript. From then on the hold's
			// end says it (see #heldSent, #dropHeld), and that end can come before this close returns: the 25P03 send
			// below, or a send that another session's landed write starts while the drain below waits.
			let settlesAtHold: number | undefined;
			try {
				// The close's own work waits for this session's writes: the last publish, the writer's close, and the
				// drain of the file it closes. A write the store never settles would hold it for ever, so it runs under
				// the bound too; what it still waits for is reported below, and goes on in the background.
				const locked = this.#closeLocked();
				if ((await within(SESSION_WAIT.closeOwnWork, locked)) !== "done") {
					void locked.catch(() => undefined);
					notDrained = this.#unsettledOwnPaths();
					const closing = this.#closingPath();
					if (notDrained.length === 0 && closing) notDrained = [closing];
				}
			} catch (error) {
				failed = true;
				// The rejection can be a repair failure that wraps the refusal
				// (SessionPersistenceIndeterminateError); the queue is where the
				// refusal itself was admitted (see #noteDiskFailure).
				if (
					this.#waitsForStore() &&
					this.#sessionFile &&
					!this.#entriesReleased &&
					!this.#exclusiveStop &&
					this.#shouldHaveSessionFile()
				) {
					settlesAtHold = this.#journalSettles;
					const held = await within(SESSION_WAIT.closeHold, this.#hold());
					if (held !== "done") {
						// The hold ran out of the close's bound. Reporting the original failure alone would hide which
						// wait held, so the refusal names it and carries that failure as its cause.
						const paths = this.#unsettledOwnPaths();
						const refusal = this.#gaveUpClosing(
							paths.length > 0 ? paths : closingNow(),
							closeBoundMs,
							expiredWait,
							abandoned,
						);
						refusal.cause = error;
						throw refusal;
					}
					// SQLSTATE 25P03 is this process's own stall in an open transaction, not a store that refuses
					// writes: a sealed session (a dispose's close, which an exit can follow at once) sends its held
					// transcript once more now rather than only after another write lands on the store. The close
					// counts as landed only when that send landed with every entry the session holds.
					if (this.#released && isIdleTransactionTimeout(error)) {
						// Under the close's deadline like every other wait: this retry writes to the store that just
						// stalled, so it is the likeliest of them all to wait without end.
						const retry = this.#sendOnce();
						const ended = await within(SESSION_WAIT.closeRetrySend, retry);
						if (ended !== "done") {
							const paths = this.#unsettledOwnPaths();
							const refusal = this.#gaveUpClosing(
								paths.length > 0 ? paths : closingNow(),
								closeBoundMs,
								expiredWait,
								abandoned,
							);
							refusal.cause = error;
							throw refusal;
						}
						const sent = await retry;
						failed = !sent || this.#heldBasis !== undefined || this.#diskFailure !== undefined;
					}
				}
				if (failed) throw error;
			} finally {
				// The close's writes read older entries from the store; nothing reads them after close, also when the
				// close fails early (a marker unlink that throws). A failed close whose transcript stays (held for a
				// later send, see #hold, or kept for an owner that stays open, see seal's `keepEntries`) still reads
				// them: the store then goes when the hold ends (see #unhold), or when the entries are released (see
				// releaseRetainedEntries).
				// Work this close gave up on that still runs (the claim's check, the close's own publish) can still
				// write, so the claim, and the store those writes read, stay until it settles (#keepClaimUntilSettled).
				const keepsClaim = abandoned.length > 0 && !this.#heldBasis;
				if (!keepsClaim && (!failed || (!this.#heldBasis && !this.#keepsEntries))) this.#releaseColdStore();
				else this.#closeLeftColdStore = true;
				// Closing gives up this process's ownership claim; a later write
				// reclaims it. It goes last: until the final publish has run, the
				// claim keeps the session's write fence in place, so no write of this
				// close can land after another process claimed the session. A held
				// transcript keeps the claim until it is sent (see #unhold), so its
				// send is fenced the same way. So does work this close gave up on
				// that still runs: another process may not claim the session
				// before that work's writes have landed or failed.
				if (keepsClaim) this.#keepClaimUntilSettled([...abandoned, ...this.#closeOutstandingWork()]);
				else if (!this.#heldBasis) this.#releaseSessionClaim();
				// Every wait below runs under what is left of the close's bound (SESSION_CLOSE_DRAIN_BOUND_MS): the
				// process may exit once this close returns, so a store that never settles a write may not hold the
				// close for ever. What is still unsettled at the bound is named below, and the close reports a
				// failure rather than landing.
				const unsettled = new Set<string>(notDrained);
				// Every write this manager started settles here, whatever file it lands on: the file this manager holds
				// now, and one it left with a write still on the wire (a branch: see createBranchedSession). A write
				// another writer of those files began is covered below as that file's session, not as this one's write.
				for (const path of await this.#settleOwnWrites(leftMs(), claimGone)) unsettled.add(path);
				// SQL storage deletes its lease row after the release, giving up after
				// 2 s; waiting for it lets a clean exit free the session at once. The
				// release reports its own failure, and every write settled above.
				const closingPath = this.#closingPath();
				// Every refusal any drain of this close takes, with EVERY path it is known to have failed on, logged
				// below one line per failure and path. A refusal the drain of the closing path takes is the store's
				// last report of it, and one of another session's path can reach no other reader either; a store
				// whose drain rejects may not fail the close from here, which would drop what the close is already
				// reporting and hand its caller the scan's error instead. Keyed by the error and holding a SET of
				// paths: one slot kept the first failure and dropped the rest, and one backend call can refuse two
				// sessions' writes under one error object.
				const refusals = new Map<unknown, Set<string | undefined>>();
				const takeRefusal = (error: unknown, failed: string | undefined): void => {
					const paths = refusals.get(error) ?? new Set<string | undefined>();
					refusals.set(error, paths);
					// A path makes the pathless entry of the same failure useless: it said only that something,
					// somewhere, was refused.
					if (failed !== undefined) paths.delete(undefined);
					if (failed !== undefined || paths.size === 0) paths.add(failed);
				};
				// A drain reports a failure of ANOTHER path too (the store's store-wide hint), and the key it drained
				// is all its catch knows: reported under that key, the close named a session that had refused
				// nothing. The store knows where it recorded the failure ({@link SessionStorage.refusalPath}).
				const takeDrainRefusal = (error: unknown, drained: string | undefined): void =>
					takeRefusal(error, this.#storage.refusalPath?.(error) ?? drained);
				const drained = await within(
					`${SESSION_WAIT.pathDrain} ${closingPath ?? "the session this close holds"}`,
					this.#storage.drain(closingPath).catch((error: unknown) => takeDrainRefusal(error, closingPath)),
					"drain",
				);
				if (drained !== "done" && closingPath) unsettled.add(closingPath);
				// The sessions this manager had, with their subagents' transcripts: a subagent writes into the session
				// its parent held when the subagent started, and the parent can leave that session (`/new`, a fork, a
				// branch, a switch) while such a write is still on the wire. The process may exit once this close
				// returns, so the close waits for those writes although none is on the file it holds now.
				const scanned = await this.#drainOwnSessions(leftMs(), claimGone, {
					onRefusal: takeRefusal,
					within,
					noteWait: what => (expiredWait ??= `${what} (the close's bound)`),
				});
				for (const path of scanned.unsettled) unsettled.add(path);
				// A write another writer began on a session this manager left: reported, never refused. The user who
				// switched away hears which paths are still being written, and those writes go on.
				if (scanned.stillWriting.length > 0) {
					this.#tellWaiting({
						line: `left ${scanned.stillWriting.length} session${scanned.stillWriting.length === 1 ? "" : "s"} with another writer still writing on ${scanned.stillWriting.join(", ")}`,
						wait: SESSION_WAIT.switchLeftWrites,
						paths: scanned.stillWriting,
					});
				}
				// A refusal recorded before the scan began sits on a path with nothing queued, so no scan can see it,
				// and it belongs to the manager that holds that session: its own drain must still report it. This
				// close says it is there and takes nothing, so the refusal is not silent either way.
				const stillHeld = this.#storage.refusedWritePaths?.() ?? [];
				if (stillHeld.length > 0) {
					logger.warn("The session store still holds a write failure no drain has reported", {
						closed: closingPath ? [closingPath] : [],
						paths: stillHeld.slice(0, 5),
						pathCount: stillHeld.length,
					});
				}
				// What an earlier phase of THIS close took out of the store ({@link #closeDrainTook}). It is the
				// close's to name: the drain that took it is the store's last report of that failure, and a phase
				// that only swallowed it left nobody to tell. Taken, not copied: a second close names what IT took.
				for (const { path: failed, error } of this.#closeDrainTook.splice(0)) takeDrainRefusal(error, failed);
				// One line per failure and path, each named once: a failure two drains took is one entry above.
				for (const [error, paths] of refusals) {
					for (const failed of paths) {
						logger.warn("The session store refused a write, maybe another session's, before a session closed", {
							closed: closingPath ? [closingPath] : [],
							path: failed,
							error: toError(error).message,
						});
					}
				}
				if (unsettled.size > 0) {
					notDrained = [...unsettled];
					// At error level: a deadline nobody sees is the same hold with another ending.
					logger.error(
						`session close gave up after ${closeBoundMs} ms at ${expiredWait ?? "a wait of its own"} with writes still queued on ${notDrained.join(", ")}`,
					);
				}
				this.#forgetMoveOffs();
				// The journal's last write (and its spend summary) has landed or failed: a reader may read its summary
				// now. A held transcript settles when it is sent or dropped (see #heldSent, #dropHeld).
				// now. A transcript this close held settles when it is sent or dropped (see #heldSent, #dropHeld), and
				// says so once: an end that came before this close returns already said it.
				const holdSettled = settlesAtHold !== undefined && this.#journalSettles !== settlesAtHold;
				if (!this.#heldBasis && !holdSettled && !this.#closeKeptClaim) this.#settleJournal(this.#sessionFile);
			}
			// A close that landed: the store keeps nothing of the files this manager held that nothing else holds.
			// Work a close gave up on still writes to them: they go when it settles (see #keepClaimUntilSettled).
			if (!this.#closeKeptClaim) this.#releaseHeldPaths();
			// Those sends write to the same store, so they run under what is left of this close's bound as well.
			const sendingAt: { path?: string } = {};
			const sending = SessionManager.#sendRefusedSessions(this.#storage, this, sendingAt);
			if ((await within(SESSION_WAIT.refusedSends, sending)) !== "done") {
				void sending.catch(() => undefined);
				// The path that held is the TRANSCRIPT being sent, which is another manager's held file; reporting this
				// manager's own file instead sends an operator to a path that has nothing queued on it.
				const held = sendingAt.path;
				notDrained = [...new Set([...notDrained, ...(held ? [held] : closingNow())])];
			}
			// The cleanup above ran, so the process may exit; what it may not do is take this close for a clean one
			// while a write of these sessions is still on the wire with no sign it will ever settle.
			if (notDrained.length > 0) throw this.#gaveUpClosing(notDrained, closeBoundMs, expiredWait, abandoned);
		} finally {
			says.stop();
		}
	}

	/**
	 * The refusal a close that ran out of its bound reports, and the record a later close answers from: the work
	 * this close gave up waiting for runs on, so a second close waits for THAT under its own bound rather than
	 * closing a second time, and reports this same refusal when it has still not settled.
	 */
	#gaveUpClosing(
		paths: readonly string[],
		boundMs: number,
		wait: string | undefined,
		abandoned: ReadonlyArray<Promise<unknown>>,
	): SessionCloseNotDrainedError {
		const refusal = new SessionCloseNotDrainedError(paths, boundMs, wait);
		this.#closeRefusal = refusal;
		const outstanding = [...abandoned, ...this.#closeOutstandingWork()];
		// `false` is a write of this manager's that settled by FAILING ({@link #trackOwnWrite}); a rejection is work
		// that ended in an error nobody read. Neither is a landing, and a later close may not answer success on it.
		this.#closeOutstanding = Promise.allSettled(outstanding).then(settled =>
			settled.every(one => one.status === "fulfilled" && one.value !== false),
		);
		return refusal;
	}

	/**
	 * Keep this session's claim while `work`, which a close gave up waiting for, still runs. The claim's check of a
	 * read adopted with no claim held, and the close's own publish behind it, can still write; had the claim gone,
	 * another process could claim the session meanwhile and those writes would land under its claim. Meanwhile the
	 * session holds its transcript ({@link holdsTranscript}). When the work settles, its outcome decides: settled
	 * clean, the claim goes, with the store and the key holds the close left; refused, the session holds its
	 * transcript as a refused close does ({@link #hold}), which keeps the claim until that hold ends, and says so.
	 * A later close waits for the same work ({@link #closeOutstanding}); a process that exits ends the claim's lease.
	 */
	#keepClaimUntilSettled(work: ReadonlyArray<Promise<unknown>>): void {
		const kept: Promise<void> = Promise.allSettled(work).then(async settled => {
			// `false` is a write of this manager's that settled by FAILING ({@link #trackOwnWrite}).
			const clean = settled.every(one => one.status === "fulfilled" && one.value !== false);
			if (
				!clean &&
				this.#heldBasis === undefined &&
				this.#waitsForStore() &&
				this.#sessionFile &&
				this.#sealedJournalReplaced !== this.#sessionFile &&
				!this.#entriesReleased &&
				!this.#exclusiveStop &&
				this.#shouldHaveSessionFile()
			) {
				await this.#hold().catch((error: unknown) => {
					logger.warn("A close that gave up could not hold the transcript its refused work left", {
						sessionFile: this.#sessionFile,
						error: toError(error).message,
					});
				});
			}
			if (this.#closeKeptClaim !== kept) return;
			this.#closeKeptClaim = undefined;
			if (!clean) {
				logger.warn("Work a close gave up waiting for was refused", {
					sessionFile: this.#sessionFile,
					held: this.#heldBasis !== undefined,
				});
			}
			// A hold that began keeps the claim until it ends (see #unhold).
			if (this.#heldBasis !== undefined) return;
			this.#releaseSessionClaim();
			if (this.#closeLeftColdStore && !this.#keepsEntries) this.#releaseColdStore();
			this.#releaseHeldPaths();
			this.#settleJournal(this.#sessionFile);
		});
		this.#closeKeptClaim = kept;
	}

	/** The writes a close that gave up left behind, for the wait a later close takes on them. */
	#closeOutstandingWork(): ReadonlyArray<Promise<unknown>> {
		return [...this.#pendingOwnWrites].map(own => own.landed);
	}

	/**
	 * Wait until one look at the store finds no write queued on the session this manager closes, on the sessions
	 * it left, or on their subagents' transcripts, for at most `boundMs`, and no longer than `giveUp` allows; the
	 * result names what was still queued then, and is empty when a look found none. A store that queues writes
	 * and has no `drainSessions` ({@link SessionStorage.drainSessions}) is drained as a whole instead, which
	 * waits for every session on it. A refusal either drain takes goes to `onRefusal` rather than failing this
	 * close: no other drain sees it after this one took it, and it may be another session's.
	 *
	 * The limit, which `drainSessions`'s own rows state: a write of a left session that another manager of this
	 * process began after this one left it is waited for too, since the store knows writes by path, not by the
	 * manager that began them. The bound holds that wait, as it holds every other.
	 */
	async #drainOwnSessions(
		boundMs: number,
		giveUp?: () => boolean,
		hooks?: {
			/** A failure a drain or a scan took out of the store, with the path it was refused on when known. */
			onRefusal?: (error: unknown, path: string | undefined) => void;
			/**
			 * The close's own named wait; without it the whole-store drain is waited for under `boundMs` alone.
			 * `operation` says the work is that store call alone ({@link BoundedWaits.within}).
			 */
			within?: (
				what: string,
				work: Promise<unknown>,
				operation?: SessionStoreWait,
			) => Promise<"done" | "timeout" | "claimLost">;
			/** Name a wait that ran out without a promise of its own to hand over (the scan's own bound). */
			noteWait?: (what: string) => void;
		},
	): Promise<{ unsettled: readonly string[]; stillWriting: readonly string[] }> {
		const onRefusal = hooks?.onRefusal;
		const holding = (): string[] => {
			const closing = this.#closingPath();
			return closing ? [closing] : [];
		};
		const left = (): string[] => {
			const closing = this.#closingPath();
			const files = new Set<string>();
			for (const { file } of this.getLeftSessions()) if (file !== closing) files.add(file);
			return [...files];
		};
		const every = (): string[] => [...new Set([...holding(), ...left()])];
		const deadline = Date.now() + Math.max(0, boundMs);
		const leftMs = () => Math.max(0, deadline - Date.now());
		// A store rejection that carries several failures hands each back with its own key, and those keys are the
		// answer: one error object recorded first under one of two paths would collapse both onto that one. Read
		// through `sessionScanFailures`, which answers only for the store's own typed rejection, never by shape. A
		// single failure is named under the path the store recorded it under, else under `drained`.
		const refusedEach = (error: unknown, drained: string | undefined): void => {
			const each = sessionScanFailures(error);
			if (each) {
				for (const { path, error: failed } of each) onRefusal?.(failed, path);
				return;
			}
			const failure = sessionScanFailure(error);
			onRefusal?.(failure, this.#storage.refusalPath?.(failure) ?? drained);
		};
		const wholeStore = async (why: string): Promise<readonly string[]> => {
			// The whole-store drain clears the store's record, so EVERY failure it carries is taken here or nowhere.
			const whole = this.#storage.drain().catch((error: unknown) => refusedEach(error, undefined));
			const outcome = hooks?.within
				? await hooks.within(why, whole, "drain")
				: await withinMs(whole, leftMs(), giveUp);
			return outcome !== "done" ? every() : [];
		};
		const drainSessions = this.#storage.drainSessions;
		if (!drainSessions) return { unsettled: await wholeStore(SESSION_WAIT.wholeStoreNoScan), stillWriting: [] };
		// One scan over the session this manager holds and the ones it left, re-reading both at every look, so a
		// write queued on one while another is waited for counts too. What it may NOT wait for is the file of a
		// session this manager LEFT: a switch away is not an exit, and another writer that took that file over
		// holds it for as long as its own work takes. A subagent's transcript UNDER a left session is a write of
		// this process, and is waited for: the process may exit once this close returns.
		const leftFiles = new Set(left());
		let unsettled: readonly string[] = [];
		if (every().length > 0) {
			// The CALL is inside the try: a store whose scan throws before it hands back a promise would otherwise
			// leave this close with no wait at all, and `finished: false` sends it to the whole-store drain below.
			let scanning: Promise<{ paths: readonly string[]; finished: boolean; refused: boolean }>;
			// The paths this scan covers for this close: its own sessions, never a file it left to another writer.
			// A failure the scan took belongs to one of them, and the scan is the store's LAST report of it, so the
			// close names them and refuses. Reading a taken refusal as a finished scan with no paths is how a close
			// answered success on a line the store had refused while it was covering that line.
			const mine = (): readonly string[] => every().filter(path => !leftFiles.has(path));
			try {
				scanning = drainSessions
					.call(this.#storage, every, { boundMs: leftMs(), giveUp, skip: path => leftFiles.has(path) })
					.then(
						paths => ({ paths: paths as readonly string[], finished: true, refused: false }),
						(error: unknown) => {
							refusedEach(error, this.#closingPath());
							// A MARKED failure ({@link markSessionScanReported}) says the scan's paths went quiet
							// before it took the failure, so no wider drain is owed and the paths it covered are
							// this close's to refuse. An unmarked one says only that the scan stopped, and the
							// whole store is drained after it, as for a store with no scan at all.
							const reported = sessionScanReported(error);
							return { paths: reported ? mine() : [], finished: reported, refused: true };
						},
					);
			} catch (error) {
				refusedEach(error, this.#closingPath());
				scanning = Promise.resolve({ paths: [] as readonly string[], finished: false, refused: true });
			}
			// The caller's deadline is the caller's to keep: a store of someone else's making may read `boundMs`
			// and wait as long as it likes. The race below is what makes the bound true for every scan, not ours alone.
			let raced: "done" | "timeout" | "claimLost" = "done";
			if (hooks?.within) {
				raced = await hooks.within(`${SESSION_WAIT.sessionScan} ${every().join(", ")}`, scanning, "drainSessions");
			}
			if (raced !== "done") {
				// The close's bound ran out before the scan answered (a scan may outlive the bound it is given, and
				// the two deadlines are one instant, so either can come first). Name what the scan would have: the
				// paths it covers that still hold a queued write, a subagent's transcript under a session among
				// them, with this close's own sessions. The sessions alone sent an operator to a file whose own
				// writes had all landed, while the write that held the close went unnamed.
				const queued = (this.#storage.pendingWritePaths?.() ?? []).filter(
					path =>
						!leftFiles.has(path) &&
						every().some(file => path === file || path.startsWith(`${file.slice(0, -".jsonl".length)}/`)),
				);
				unsettled = [...new Set([...mine(), ...queued])];
			} else {
				const scanned = await scanning;
				// A scan that stopped before its paths went quiet has established nothing, so the store is drained
				// whole after it; a close that only logged such a failure would return with a write of its own
				// still queued. The wait is named only for a scan that RAN OUT with paths still queued: a scan
				// that refused ended of its own accord, and naming it would send an operator to the wrong wait.
				if (!scanned.refused && scanned.paths.length > 0) {
					hooks?.noteWait?.(`${SESSION_WAIT.sessionScan} ${scanned.paths.join(", ")}`);
				}
				unsettled = scanned.finished ? scanned.paths : await wholeStore(SESSION_WAIT.wholeStoreAfterScan);
			}
		}
		// The files this manager LEFT, under a bound of their own (SESSION_SWITCH_DRAIN_BOUND_MS), which is short:
		// this manager's own last work on such a file — the release of the claim that fenced it — settles in well
		// under it, and a new writer that took the file over is not this close's to wait for. What is still being
		// written when that bound ends is REPORTED, never refused.
		let stillWriting: readonly string[] = [];
		if (leftFiles.size > 0) {
			const shortMs = Math.min(sessionSwitchDrainBoundMs(), leftMs());
			let scanning: Promise<readonly string[]>;
			try {
				scanning = drainSessions
					.call(this.#storage, left, { boundMs: shortMs, giveUp, skip: path => !leftFiles.has(path) })
					.catch((error: unknown) => {
						refusedEach(error, undefined);
						return [] as readonly string[];
					});
			} catch (error) {
				refusedEach(error, undefined);
				scanning = Promise.resolve([...leftFiles]);
			}
			const raced = await withinMs(scanning, shortMs, giveUp);
			stillWriting = raced === "done" ? await scanning : [...leftFiles];
		}
		return { unsettled, stillWriting };
	}

	#releaseSessionClaim(): void {
		const claim = this.#sessionClaim;
		claim?.release?.();
		if (claim) claim.release = undefined;
	}

	/** Hold a file at most once for this manager, including a newly created session. */
	#holdPath(file: string): void {
		if (!this.#storage.holdPath || this.#heldPaths.has(file)) return;
		this.#storage.holdPath(file);
		this.#heldPaths.add(file);
	}

	/** Give back every hold on a file's key scope this manager took (see {@link #heldPaths}). */
	#releaseHeldPaths(): void {
		for (const file of this.#heldPaths) this.#storage.releasePath?.(file);
		this.#heldPaths.clear();
	}

	/** Sessions whose writes a store refused, oldest first, by store (see {@link #storeAccepted}). */
	static readonly #refusedSessions = new WeakMap<object, Set<SessionManager>>();

	/** Every file store writes the one local file system, so all of them share one key. */
	static #storeKey(storage: SessionStorage): object {
		return storage instanceof FileSessionStorage ? FileSessionStorage : storage;
	}

	/** Wait, behind the sessions the store refused before, for a write that lands on it. */
	#joinStoreQueue(): void {
		if (!this.#persist || !this.#sessionFile) return;
		const key = SessionManager.#storeKey(this.#storage);
		let queue = SessionManager.#refusedSessions.get(key);
		if (!queue) {
			queue = new Set();
			SessionManager.#refusedSessions.set(key, queue);
		}
		queue.add(this);
	}

	#leaveStoreQueue(): void {
		SessionManager.#refusedSessions.get(SessionManager.#storeKey(this.#storage))?.delete(this);
	}

	/**
	 * Whether this session waits for a write to land on its store: the store
	 * refused one of its writes and none has landed for it since.
	 */
	#waitsForStore(): boolean {
		return SessionManager.#refusedSessions.get(SessionManager.#storeKey(this.#storage))?.has(this) ?? false;
	}

	/** A whole body edit may still be pending even when every entry has a stored line. */
	#owesLeaseFenceRewrite(): boolean {
		return this.#rewriteRequired && this.#waitsForStore() && isPostgresLeaseFenceTimeout(this.#diskFailure);
	}

	/**
	 * A write just landed on `storage`: send the oldest session the store
	 * refused, other than `sender`, once more, after the landing write returns.
	 * One send per landed write: the sent session goes to the back of the
	 * queue, so the next landed write sends the next one. A send that lands is
	 * itself a landed write, so once the store accepts writes again the queue
	 * drains one session after another. A session leaves the queue when its
	 * write lands, or when its held transcript is dropped.
	 */
	static #storeAccepted(storage: SessionStorage, sender: SessionManager): void {
		const queue = SessionManager.#refusedSessions.get(SessionManager.#storeKey(storage));
		if (!queue) return;
		for (const manager of queue) {
			if (manager === sender || manager.#storeSend) continue;
			queue.delete(manager);
			queue.add(manager);
			void manager.#sendOnce();
			return;
		}
	}

	/**
	 * A close that landed: send every session the store refused once, oldest
	 * first, one at a time, and wait for them, so a process that exits after
	 * this close keeps them. A session the store refuses again stays queued
	 * for later landed writes; the ones behind it are still sent.
	 */
	static async #sendRefusedSessions(
		storage: SessionStorage,
		sender: SessionManager,
		/** Filled with the transcript being sent now, for a caller whose bound runs out inside one of these sends. */
		at?: { path?: string },
	): Promise<void> {
		const queue = SessionManager.#refusedSessions.get(SessionManager.#storeKey(storage));
		if (!queue) return;
		// A snapshot: sends change the queue as they go.
		for (const manager of Array.from(queue)) {
			if (manager !== sender && queue.has(manager)) {
				if (at) at.path = manager.#closingPath() ?? manager.#sessionFile;
				await manager.#sendOnce();
			}
		}
		if (at) at.path = undefined;
	}

	/**
	 * One send of this session, started after the caller returns; a send already running is joined. Resolves true
	 * when a held transcript's send landed with every entry this manager holds now.
	 */
	#sendOnce(): Promise<boolean> {
		if (this.#storeSend) return this.#storeSend;
		const send = Promise.resolve()
			.then(() => (this.#heldBasis ? this.#sendHeld() : this.#resendRefusedEntries().then(() => false)))
			.finally(() => {
				this.#storeSend = undefined;
			});
		this.#storeSend = send;
		return send;
	}

	/**
	 * Retry a live session's refused write under its atomic persistence lock.
	 * A PostgreSQL lease fence timeout can leave a whole body edit pending even when no entry is missing.
	 * Otherwise send the missing entries as the next append would.
	 */
	async #resendRefusedEntries(): Promise<void> {
		try {
			await this.#withAtomicPersistenceLock(async () => {
				if (this.#released || this.#atomicEntryBatch || !this.#sessionFile) return;
				const rewrite = this.#owesLeaseFenceRewrite();
				if (!rewrite && !this.#hasUnsavedEntries()) return;
				if (!rewrite || !this.#pendingWholeRewrite) this.#appendToCurrentSessionFile();
				if (rewrite) {
					await this.#scopeSettled();
					await this.#pendingWholeRewrite;
				}
				await Promise.all(this.#pendingAppendConfirmations);
			});
		} catch {
			// Latched by the write path; a refusal keeps this session queued.
		}
	}

	/**
	 * Keep this closed transcript in memory, with its session claim, as a
	 * live session keeps the entries a store refused, and wait with the other
	 * sessions the store refused (see {@link #storeAccepted}). The stored
	 * transcript the close left is read first, before the close rejects, so a
	 * send never replaces another one (see {@link #sendHeld}). Nothing limits
	 * how long or how many: held transcripts stay in memory until the store
	 * accepts them, and a process that exits while the store still refuses
	 * loses them, as it loses a live session's unsaved entries. Once the send
	 * lands, or the hold ends because another writer owns the file, a sealed
	 * session drops its transcript as {@link releaseRetainedEntries} does,
	 * unless it was sealed with `keepEntries` (see {@link seal}).
	 */
	async #hold(): Promise<void> {
		// A close whose claim's check of the read it adopted failed does not know which stored bytes are its own: it
		// holds as a close that could not read the store, whose send replaces only this body's own first lines.
		const unchecked = this.#sessionFile !== undefined && this.#claimRecheckFailed(this.#sessionFile);
		const basis: StoredTranscriptState = unchecked ? { kind: "unread" } : (await this.#readStoredTranscript()).state;
		this.#beginHold(basis);
	}

	/**
	 * Hold `basis`, and say so when this is a hold beginning rather than one continuing: a monitor closes what it
	 * saw open, and a hold assigned without a line of its own would end without ever having started. The id it
	 * takes names this hold, since a session id and a path name the file, not the hold over it, and one process
	 * can hold the same file twice.
	 */
	#beginHold(basis: StoredTranscriptState): void {
		// A journal that has been released is empty and its manager has left the resend queue: a hold over it
		// would be held for nothing, checked by nothing, and would keep saying so on its timer. The answer of a
		// write that arrives after that release is simply late.
		if (this.#entriesReleased) return;
		// Read after the store read that precedes this call, never before it: two closes that both found no hold
		// would otherwise both open one, and an unpaired open is what this record and its id exist to prevent.
		const opening = this.#heldSince === undefined;
		this.#heldBasis = basis;
		// A hold that begins, or begins again over other bytes, decides everything for itself: what an earlier
		// send read as neither claimable nor another writer's was read against the basis it had then.
		this.#heldUnclaimed = undefined;
		// Every path that ends a hold leaves the resend queue, so every path that begins one joins it here rather
		// than at the single caller that remembered to. A hold no landed write can drive is a hold nothing ever
		// resolves: it would keep its timer, and its opening record would never be answered. Joining again for a
		// hold that was already held changes nothing.
		this.#joinStoreQueue();
		if (!opening) return;
		this.#heldSince = Date.now();
		this.#heldId = crypto.randomUUID();
		this.#heldChecks = 0;
		this.#armHeldEscalation();
		logger.warn("Holding a session transcript a refused close could not save", this.#heldStatus("held-open"));
	}

	/**
	 * What a held transcript's state is, for an operator reading the log and for a monitor counting: the stable
	 * `reason`, how long the hold has lasted, how many sends have looked at the store for it, and what a person
	 * can do about it now, which differs by how the hold stands.
	 */
	#heldStatus(reason: string): Record<string, unknown> {
		return {
			sessionFile: this.#sessionFile,
			sessionId: this.#sessionId,
			holdId: this.#heldId,
			reason,
			heldMs: this.#heldSince === undefined ? 0 : Date.now() - this.#heldSince,
			checks: this.#heldChecks,
			// A drop ends the hold; whether the entries go with it is read, not assumed. They go only where the
			// hold's end releases them, which is a sealed session whose owner did not ask to keep them. A session
			// that was never sealed, or one sealed with `keepEntries`, still holds them after the drop, and one
			// whose entries are already released has nothing either way.
			action:
				reason === "dropped" && !this.#entriesReleased && (!this.#released || this.#keepsEntries)
					? HELD_ACTIONS["dropped-kept"]!
					: (HELD_ACTIONS[reason] ?? HELD_ACTIONS.open!),
		};
	}

	/**
	 * Say again, while nothing lands on the store, that a transcript is still held: the sends that would report it
	 * run only on another write's success, so a hold nothing wakes is the one no log line would otherwise name.
	 * The timer never keeps the process alive, and ends with the hold.
	 */
	#armHeldEscalation(): void {
		if (this.#heldEscalation !== undefined) return;
		const timer = setInterval(() => {
			if (this.#heldBasis === undefined) return;
			logger.warn("A held session transcript has not reached the store", this.#heldStatus("held-unsent"));
		}, SessionManager.heldTranscriptEscalateMs);
		timer.unref?.();
		this.#heldEscalation = timer;
	}

	/**
	 * Whether a close the store refused keeps this session's transcript in
	 * memory until a later write that lands on the same store sends it (see
	 * {@link #hold}), or a close that gave up keeps it, with the claim, while
	 * work of its own still runs (see {@link #keepClaimUntilSettled}). The
	 * session releases the transcript itself once the hold ends; its owner
	 * need not keep anything else for it.
	 */
	holdsTranscript(): boolean {
		return this.#heldBasis !== undefined || this.#closeKeptClaim !== undefined;
	}

	/**
	 * End the hold; a sealed session has nothing left to write, so it drops its
	 * transcript too, unless its owner sealed it with `keepEntries`. A hold
	 * that existed ends with one line saying how it ended, at the level the
	 * line that opened it used: a deployment that keeps warnings and drops
	 * anything below them would otherwise see every hold open and none close.
	 */
	#unhold(outcome: "published" | "dropped" | "released" = "released"): void {
		const held = this.#heldBasis !== undefined;
		if (held) logger.warn("Held session transcript resolved", { ...this.#heldStatus(outcome), outcome });
		this.#heldBasis = undefined;
		this.#heldWrittenPasses = [];
		this.#heldUnclaimed = undefined;
		if (this.#heldEscalation !== undefined) {
			clearInterval(this.#heldEscalation);
			this.#heldEscalation = undefined;
		}
		this.#heldSince = undefined;
		this.#heldId = undefined;
		this.#heldChecks = 0;
		this.#leaveStoreQueue();
		if (held) this.#releaseSessionClaim();
		if (held) this.#releaseHeldPaths();
		// The held transcript was the store's last reader on this closed manager, unless its owner keeps the entries.
		if (held && !this.#keepsEntries) this.#releaseColdStore();
		if (this.#released && !this.#keepsEntries && !this.#entriesReleased) this.releaseRetainedEntries();
	}

	/**
	 * What the store holds at this session's path now, read in parts (see
	 * {@link readStoredTranscriptPass}); with `parseHeader`, also the first
	 * entry the read parsed. Never rejects.
	 */
	async #readStoredTranscript(parseHeader = false): Promise<{ state: StoredTranscriptState; first?: FileEntry }> {
		const sessionFile = this.#sessionFile;
		if (!sessionFile) return { state: { kind: "absent" } };
		try {
			const { size, fingerprint, first } = await retryRacedRead(() =>
				readStoredTranscriptPass(sessionFile, this.#storage, parseHeader),
			);
			return { state: { kind: "present", size, fingerprint }, first };
		} catch (error) {
			return { state: { kind: isEnoent(error) ? "absent" : "unread" } };
		}
	}

	/**
	 * One read step of a held send ({@link #sendHeld}): what the store holds at this session's path now. With
	 * `reindex`, this manager's own writes of the path settle first and the store's index entry for it is read
	 * again (a deferring store checks a publish's fence against that entry, which a failed write of ours left at
	 * the size before it). Every read of the store a held send makes is one of these, and a failure of any read in
	 * it is `unread`: it shows no change of another writer's, so the hold stays for the next send. Never rejects.
	 */
	async #readStoredForSend(
		reindex: boolean,
		parseHeader = false,
	): Promise<{ state: StoredTranscriptState; first?: FileEntry }> {
		const sessionFile = this.#sessionFile;
		if (!sessionFile) return { state: { kind: "absent" } };
		if (reindex) {
			// A failed write of ours rejects this wait; the read below says what it left.
			await this.#storage.confirmWrites?.(sessionFile).catch(() => undefined);
			try {
				await this.#storage.refresh?.({ paths: [sessionFile] });
			} catch {
				return { state: { kind: "unread" } };
			}
		}
		return this.#readStoredTranscript(parseHeader);
	}

	/**
	 * What this file means by "the same body", in one place: the entry array's generation and length, the
	 * revision of the entries' own bodies, and the line prefix (title slot and header) every write carries. A
	 * send's record compares a pass against it ({@link #heldSent}), and a send that decided nothing could change
	 * its answer remembers it ({@link #heldUnclaimed}); two definitions of it in one file is how a decision came
	 * to be remembered against less than it read.
	 */
	#bodyIdentity(): { generation: number; entryCount: number; revision: number; prefix: string } {
		return {
			generation: this.#entriesGeneration,
			entryCount: this.#entries.length,
			revision: this.#bodyRevision,
			prefix: this.#titleSlotLine() + this.#lineFor(this.#header),
		};
	}

	/**
	 * Whether the store still holds the transcript this session's close left:
	 * absent then and now, or the same content as then. When the close could
	 * not read it, the byte length this session last stored and its header,
	 * the stored transcript's `first` entry; the caller of a publish checks
	 * those bytes against the body itself as well ({@link #sendHeld}), since
	 * another writer's body of that length under this session's id answers
	 * both of these.
	 */
	#storedAsLeft(left: StoredTranscriptState, now: StoredTranscriptState, first: FileEntry | undefined): boolean {
		if (left.kind === "absent") return now.kind === "absent";
		if (left.kind === "present")
			return now.kind === "present" && now.size === left.size && now.fingerprint === left.fingerprint;
		if (now.kind === "absent") return this.#expectedDiskSize === null;
		if (now.kind !== "present" || now.size !== this.#expectedDiskSize) return false;
		return isValidSessionHeader(first) && first.id === this.#sessionId;
	}

	/**
	 * Whether `now` and this manager are, in every input that decision read, what the last send already read as
	 * neither this manager's own nor another writer's (see {@link #heldUnclaimed}): the stored bytes, the body
	 * ({@link #bodyIdentity}), the path, the fence this manager would publish at, and what its close left. A key
	 * narrower than the decision is a decision remembered for a state it was never taken in — a parent move
	 * leaves the stored bytes and the body alone while moving both the path and the fence, and the answer there
	 * is to publish, not to keep.
	 */
	#unclaimedStill(now: StoredTranscriptState, left: StoredTranscriptState): boolean {
		const seen = this.#heldUnclaimed;
		if (!seen) return false;
		const identity = this.#bodyIdentity();
		return (
			seen.size === (now.kind === "present" ? now.size : null) &&
			seen.fingerprint === (now.kind === "present" ? now.fingerprint : null) &&
			seen.left === left.kind &&
			seen.file === this.#sessionFile &&
			seen.fence === this.#expectedDiskSize &&
			seen.generation === identity.generation &&
			seen.entryCount === identity.entryCount &&
			seen.revision === identity.revision &&
			seen.prefix === identity.prefix
		);
	}

	/**
	 * One send of the held transcript, only over the stored transcript the
	 * close left (see {@link #storedAsLeft}), or over stored bytes that are
	 * this body's first lines: this manager's own writes, past its last
	 * confirmed size when an append landed but its COMMIT answer was lost.
	 * Where the close could not read the store, those first lines are what
	 * tells its own bytes from another writer's of the same length. The
	 * store holding exactly this transcript, or a pass of it this manager
	 * wrote and could not confirm ({@link #heldWrittenPasses}), already
	 * counts as sent. Any other stored state is another writer's and is
	 * never replaced: the hold ends with a warning. Every read of the store
	 * is one step ({@link #readStoredForSend}): one that fails keeps the
	 * hold without a write. What is recorded as landed is the pass of the
	 * body whose bytes the store holds (see {@link SessionBodyPass}); a
	 * write whose passes the store could not be read for is kept instead,
	 * for a later send to recognise. A failure to produce the body (its
	 * older entries' file) or of the write itself is no read of the store:
	 * an outage is latched and keeps the hold, a write the store refused
	 * because the body changed between its two reads of it replaced nothing
	 * and keeps the hold, and any other failure (a permission refusal, a
	 * statement timeout inside the write) ends it, so a body that cannot be
	 * produced or written is not tried again on every landed write. Never
	 * rejects. Resolves true when the send landed with every entry this
	 * manager holds.
	 */
	async #sendHeld(): Promise<boolean> {
		const sessionFile = this.#sessionFile;
		const left = this.#heldBasis;
		if (!sessionFile || !left || this.#entriesReleased) {
			this.#unhold();
			return false;
		}
		this.#heldChecks++;
		try {
			// When the close could not read the store, the stored header says whose transcript it holds now.
			const now = await this.#readStoredForSend(false, left.kind === "unread");
			if (now.state.kind === "unread") return false;
			// A send that found the stored bytes neither its own nor another writer's answers the same way until
			// the stored bytes, this body or its header change. Reading them is the whole of this send until one
			// does: no body to serialize, no hash of it, no second read, and no line repeating what the first
			// said. Every landed write of every session on this store starts one of these.
			if (this.#unclaimedStill(now.state, left)) return false;
			const writeToken = this.#beginWholeWrite();
			let published = false;
			try {
				const body = this.#serializeBody(writeToken);
				// One whole pass of the body, taken once: a stored state with its bytes holds that pass.
				let whole: SessionBodyPass | undefined;
				const storedPass = (stored: StoredTranscriptState): SessionBodyPass | undefined => {
					if (stored.kind !== "present") return undefined;
					whole ??= sessionBodyPass(body);
					return passStoredAs([whole], stored);
				};
				const landed = (pass: SessionBodyPass): boolean => {
					published = true;
					return this.#heldSent(pass, writeToken);
				};
				// A pass a send wrote and could not confirm is this manager's own, however long ago it wrote it.
				const knownPass = (stored: StoredTranscriptState): SessionBodyPass | undefined =>
					storedPass(stored) ?? passStoredAs(this.#heldWrittenPasses, stored);
				// A pass this manager wrote is its own bytes: either it is this transcript now, and the hold ends, or
				// it is older bytes of it that landed, and the rest of the transcript publishes over them here.
				const asStored = knownPass(now.state);
				if (asStored && landed(asStored)) return true;
				// Stored bytes past this manager's last confirmed size that are the body's first lines, ending a line,
				// are its own landed writes (an append whose COMMIT answer was lost): a publish over them at their size
				// loses nothing of another writer's. A shorter stored prefix is another writer's cut, and is kept.
				const storedIsOwnPrefix = (stored: StoredTranscriptState): boolean =>
					stored.kind === "present" && stored.fingerprint === sessionBodyPrefixFingerprint(body, stored.size);
				const ownPrefixSize = (stored: StoredTranscriptState): number | undefined =>
					stored.kind === "present" && stored.size > (this.#expectedDiskSize ?? 0) && storedIsOwnPrefix(stored)
						? stored.size
						: undefined;
				// The hold's snapshot detects changes after close, but can already include
				// a same-lease writer's append. Fence the publish at our last confirmed size. Any other stored state is
				// read again, reindexed: a publish over our own prefix follows that read with no wait between, as a
				// publish over the snapshot follows the read of `now`. A close that could not read the store leaves
				// {@link #storedAsLeft} only the byte length and the header to compare, and another writer's body of
				// exactly that length under this session's id passes both: publish over it only when its bytes are
				// this body's own first lines.
				const asLeft =
					asStored !== undefined ||
					(this.#storedAsLeft(left, now.state, now.first) &&
						(left.kind !== "unread" || now.state.kind !== "present" || storedIsOwnPrefix(now.state)));
				let stored = asLeft ? now.state : (await this.#readStoredForSend(true)).state;
				// A path the read found absent is fenced as absent (`null`: the publish must find no file), never at this
				// manager's last confirmed size: that number is of a file now gone, and a same-session journal another
				// writer installed meanwhile at exactly that length would pass it and be published over.
				let expectedSize = asLeft ? (stored.kind === "absent" ? null : this.#expectedDiskSize) : undefined;
				for (let publishes = 0; ; publishes++) {
					if (expectedSize === undefined) {
						// Unreadable now: the hold stays, as when the send began.
						if (stored.kind === "unread") return false;
						const pass = knownPass(stored);
						if (pass) {
							if (landed(pass)) return true;
							// Its own older bytes: what this manager now records as stored is the publish's fence. A known
							// pass is a present read (passStoredAs), so no absent path reaches here.
							expectedSize = this.#expectedDiskSize;
						} else {
							expectedSize = ownPrefixSize(stored);
							if (expectedSize === undefined) {
								// Stored bytes this send cannot reproduce from its body. Where the close read the
								// store, they are another writer's: the hold ends. Where it could not, this manager
								// never saw what it left, so they may be its own under a header, title slot or entry
								// revision changed since, with no other writer anywhere; the two cannot be told apart
								// here. Of the outcomes this send can take, only a drop is irreversible, and only a
								// drop needs no second writer to lose a transcript, so the ambiguous state keeps the
								// hold and says so.
								if (left.kind === "unread") {
									// Nothing this manager holds can change this answer by itself: the stored bytes
									// stay as they are, the body only moves further from them, and the fence is
									// fixed. Remember what could change it, so the sends that every later landed
									// write starts cost one read and say nothing more until something does.
									this.#heldUnclaimed = {
										...this.#bodyIdentity(),
										size: stored.kind === "present" ? stored.size : null,
										fingerprint: stored.kind === "present" ? stored.fingerprint : null,
										left: left.kind,
										file: this.#sessionFile,
										fence: this.#expectedDiskSize,
									};
									logger.warn("Kept a held session transcript over stored bytes it cannot claim", {
										...this.#heldStatus("stored-bytes-unclaimed"),
										storedSize: stored.kind === "present" ? stored.size : null,
										expectedSize: this.#expectedDiskSize,
									});
									return false;
								}
								this.#dropHeld(sessionFile, "another writer changed the file");
								return false;
							}
						}
					}
					// Two publishes in one send, whichever read found their fence: a send that keeps meeting a
					// conflict leaves the rest for a later landed write rather than holding the store queue behind
					// it. Counted at the publish itself, so no path into it passes the count.
					if (publishes >= 2) return false;
					const options = { expectedSize, sessionId: this.#sessionId, spendCost: body.spendCost };
					const written = bodyPasses(body);
					try {
						await (this.#storage.writeLinesAtomic
							? this.#storage.writeLinesAtomic(sessionFile, written.lines, options)
							: this.#storage.writeTextAtomic(sessionFile, Array.from(written.lines).join(""), options));
						await this.#storage.drain(sessionFile);
					} catch (error) {
						// The store read the body twice and the entries changed between its reads, so it replaced
						// nothing: the hold stays, and the next send publishes the body as it stands then.
						if (error instanceof SessionBodyLinesChangedError) return false;
						if (!(error instanceof SessionWriteConflictError)) {
							// The write threw after the store may have taken its bytes (a lost COMMIT answer, a
							// connection closed): keep its passes for the send that follows, as a write whose
							// read-back found none of them does. A conflict and a lines-changed refusal both prove
							// nothing landed, so they keep nothing.
							this.#rememberWrittenPasses(written.passes);
							throw error;
						}
						stored = (await this.#readStoredForSend(true)).state;
						expectedSize = undefined;
						continue;
					}
					// What the store took: the bytes of the write's only pass, or of its passes that agree. Passes that
					// differ (entries changed between a store's two reads) are told apart by one read after the write.
					// A store that read no whole pass took none; a read that fails or finds none of them records
					// nothing, and the hold stays for the next send to read.
					const [first, ...more] = written.passes;
					if (!first) return false;
					const { bytes, fingerprint } = first.digest;
					const agree = more.every(({ digest }) => digest.bytes === bytes && digest.fingerprint === fingerprint);
					const pass = agree ? first : passStoredAs(written.passes, (await this.#readStoredForSend(false)).state);
					if (pass) return landed(pass);
					// The store took one of these and this send could not learn which. Keep them: without them the next
					// send reads the body this one stored as another writer's, and drops the hold over its own bytes.
					this.#rememberWrittenPasses(written.passes);
					return false;
				}
			} finally {
				this.#settleWholeWrite(writeToken, published);
			}
		} catch (error) {
			this.#noteDiskFailure(error);
			if (!isSessionStoreOutage(error)) this.#dropHeld(sessionFile, toError(error).message);
			return false;
		}
	}

	/**
	 * Keep `passes` as bytes this manager handed the store and could not confirm (see {@link #heldWrittenPasses}),
	 * most recent first, without a duplicate of one already kept.
	 */
	#rememberWrittenPasses(passes: readonly SessionBodyPass[]): void {
		const known = new Set(this.#heldWrittenPasses.map(({ digest }) => `${digest.bytes}:${digest.fingerprint}`));
		this.#heldWrittenPasses = [
			...passes.filter(({ digest }) => !known.has(`${digest.bytes}:${digest.fingerprint}`)),
			...this.#heldWrittenPasses,
		].slice(0, HELD_WRITTEN_PASSES);
	}

	/**
	 * Record a held send whose `pass` the store holds. When that pass is this transcript now (every entry, at the
	 * current revision of their bodies, under the current title and header), end the hold and return true. Otherwise
	 * (a patch or a header change since the body was serialized) the hold stays, over the pass that landed, so the
	 * next send publishes the rest over it; false.
	 */
	#heldSent(pass: SessionBodyPass, writeToken: WholeWriteToken): boolean {
		const { stamp, digest, oversizedLines } = pass;
		const identity = this.#bodyIdentity();
		const current =
			stamp.generation === identity.generation &&
			stamp.entryCount === identity.entryCount &&
			stamp.revision === identity.revision &&
			stamp.prefix === identity.prefix;
		if (!current) {
			this.#recordPublish(stamp, digest.bytes, oversizedLines, true, writeToken);
			// The hold may have ended while this write was in flight: a hold that begins here is a hold, and says so.
			this.#beginHold({ kind: "present", size: digest.bytes, fingerprint: digest.fingerprint });
			return false;
		}
		this.#clearDiskError();
		this.#recordPublish(stamp, digest.bytes, oversizedLines, true, writeToken);
		this.#materializeOwnFreshBreadcrumb();
		this.#unhold("published");
		this.#settleJournal(this.#sessionFile);
		return true;
	}

	/**
	 * End the hold because the stored transcript is not this session's to replace, or because its body or its
	 * write failed in a way no later send repairs. `detail` says which, in its own field: the `reason` a monitor
	 * reads stays the outcome.
	 */
	#dropHeld(sessionFile: string, detail: string): void {
		logger.warn("Dropped a held session transcript", { ...this.#heldStatus("dropped"), sessionFile, detail });
		this.#unhold("dropped");
		this.#settleJournal(sessionFile);
	}

	static readonly #journalSettledListeners = new Set<(sessionFile: string) => void>();

	/**
	 * Call `listener` with a journal's path each time a manager of this process stops writing it: its close settled
	 * (landed, or failed with nothing held), or the transcript a refused close held was sent or dropped. The journal's
	 * spend summary then names its last write, so a reader that kept a writer's live spend reads the summary now.
	 * Returns the unsubscribe.
	 */
	static onJournalSettled(listener: (sessionFile: string) => void): () => void {
		SessionManager.#journalSettledListeners.add(listener);
		return () => SessionManager.#journalSettledListeners.delete(listener);
	}

	/** Say that this manager stopped writing `sessionFile`'s journal (see {@link onJournalSettled}), and count it. */
	#settleJournal(sessionFile: string | undefined): void {
		if (!sessionFile) return;
		this.#journalSettles++;
		for (const listener of SessionManager.#journalSettledListeners) {
			try {
				listener(sessionFile);
			} catch (err) {
				logger.warn("Session journal settle listener failed", { sessionFile, error: toError(err).message });
			}
		}
	}

	/**
	 * Drain `path` and keep what the drain took for the close to name ({@link #closeDrainTook}), INSIDE the work
	 * {@link #scheduleDiskWork} queues and before the queue sees the rejection: the queue resolves a lease fence's
	 * refusal as `undefined` (a lease loss moves or stops the session), so a `.catch` on the queued promise never
	 * saw that refusal while the drain had already taken it out of the store. `path` is read once, by the caller,
	 * as the queued work starts: read after the wait, it is the file this manager holds THEN, and a switch during
	 * the wait named a file that had refused nothing. Rethrows, so the queue's latch still sees the failure.
	 */
	async #drainKeepingFailure(path: string | undefined): Promise<void> {
		try {
			await this.#storage.drain(path);
		} catch (error) {
			this.#closeDrainTook.push({ path, error });
			throw error;
		}
	}

	/** Drop this manager's move-offs from `sessionMoveOffs`, and from its own record of files it moved off. */
	#forgetMoveOffs(): void {
		for (const from of this.#movedOffFrom) sessionMoveOffs.delete(from);
		this.#movedOffFrom.clear();
	}

	async #closeLocked(): Promise<void> {
		// Failures below are reported through the latch; whether they cost an
		// entry is decided once everything has settled, as in flush(). A prior
		// `flushSync` can self-conflict with this manager's own unconfirmed
		// deferred publish, so the drain still runs and that publish can confirm.
		// Settle any queued rewrite before healing the tail or closing the writer.
		await this.#pendingWholeRewrite;
		if (this.#sessionFile && this.#hasUnsavedEntries()) await this.#healMissingEntriesAndSettle(true);
		// A heal can start the check the claim owes a read adopted with no claim held, or the read of the byte a read
		// frontier ends with: what waits for them lands first.
		await this.#claimRecheckSettled();
		await this.#scopeSettled();
		// A title this session owed before a seal is stored as the entries before it are, never ahead of a record
		// still missing; a store that fails is reported once the rest of the close has run.
		let titleFailure: unknown;
		if (this.#owesTitle()) {
			await this.#storeOwedTitle(this.#released).catch(error => {
				titleFailure = error;
			});
		}
		await this.#scheduleDiskWork(async () => {
			const hadWriter = this.#writer !== undefined;
			await this.#closeWriterHandle();
			// By its key: after a failed load of the file, a synchronous check would throw `SessionIndexScopeError`
			// in place of the store's own failure.
			if (hadWriter || (this.#sessionFile && (await this.#storage.exists(this.#sessionFile))))
				this.#fileIsCurrent = true;
		}).catch(() => undefined);
		await this.#pendingArtifactCopy?.done;
		await this.#dropIfEmptyAndNoDraft();
		// Wait for any queued backing writes (IndexedSessionStorage per-path
		// tail) to become durable so a graceful shutdown does not exit while
		// a fire-and-forget publish is still on the wire. A drain TAKES the failure it reports, so one swallowed
		// here is gone for good: the close's own drain, which runs later, then finds nothing, refusedWritePaths()
		// has nothing left, and the only record would be the latch's "Session persistence error.", written for a
		// session's FIRST failure alone. What this phase takes is kept for the close to name (#closeDrainTook),
		// inside the queued work (#drainKeepingFailure): the queue resolves a lease fence's refusal as nothing, so
		// a catch out here never saw that one. The rejection out here is the same failure, already kept.
		await this.#scheduleDiskWork(() => this.#drainKeepingFailure(this.#closingPath())).catch(() => undefined);
		await Promise.all(this.#pendingAppendConfirmations);
		// A parent follow publishes this transcript in the parent's sibling before the claim goes.
		for (
			let pass = 0;
			(this.#parentMoveFollow || this.#queuedConflictRecovery || this.#pendingWholeRewrite) && pass < 4;
			pass++
		) {
			await this.#parentMoveFollow;
			await this.#queuedConflictRecovery;
			await this.#pendingWholeRewrite;
			// Kept inside the queued work, as above.
			await this.#scheduleDiskWork(() => this.#drainKeepingFailure(this.#closingPath())).catch(() => undefined);
		}
		// A deferring backend rejected an append while closing: append the
		// missing tail again, which needs no full rewrite.
		if (this.#sessionFile && this.#hasUnsavedEntries()) {
			await this.#healMissingEntriesAndSettle(true);
			await this.#claimRecheckSettled();
			await this.#scopeSettled();
			await this.#scheduleDiskWork(async () => this.#closeWriterHandle(), { ignoreEpoch: true }).catch(
				() => undefined,
			);
		}
		// A session that published nothing at the path it started fresh at owes that publish here too: its queued
		// first write is skipped by the seal's epoch (see #scheduleDiskWork), on every store.
		const owesTerminalWrite =
			((this.#diskFailure || this.#closeOwesPublish) && this.#storage.defersSyncPublish) ||
			this.#owesMoveOff() ||
			this.#owesFirstFreshPublish() ||
			this.#owesHeaderPublish();
		if (
			owesTerminalWrite &&
			this.#sessionFile &&
			!this.#entriesReleased &&
			// A session that stopped under OMP_SESSION_EXCLUSIVE=1 writes nothing more: another process holds its
			// file, and a signal's teardown may close it during the stop's wait.
			!this.#exclusiveStop &&
			// Nor one whose claim's check of the read it adopted failed: what the store holds is not known.
			!this.#claimRecheckFailed(this.#sessionFile) &&
			// Nor one whose check found the journal replaced once sealed: it no longer holds what this session wrote.
			this.#sealedJournalReplaced !== this.#sessionFile &&
			// A first write a seal cancelled, and a header change its body was to carry, are owed with no entry
			// unsaved: the body carries the header, and the entries it holds are already stored.
			(this.#hasUnsavedEntries() || this.#owesFirstFreshPublish() || this.#owesHeaderPublish())
		) {
			// Deferred-publish only: a synchronous backend's drain() is a
			// no-op, so any failure there is a genuine external conflict or a
			// permanent write failure, not a self-race this retry can catch
			// up on. seal() disabled the ordinary mid-life repair path and the
			// re-issue a late confirmation owes, so close() issues the
			// terminal write directly instead. The one write a synchronous
			// backend gets here is a move owed off another writer's file
			// (#moveOffOwed) that a seal kept its rewrite from making: the
			// publish reads the entries before the cut, then moves to the
			// sibling and writes it whole, never the owned file.
			const operationError =
				this.#diskFailure ?? new Error("Session entries were still unpublished when the session closed.");
			const sessionFile = this.#sessionFile;
			await this.#scheduleDiskWork(async () => {
				await this.#publishAuthoritativeBody(sessionFile, operationError);
				this.#closeOwesPublish = false;
			}).catch(() => undefined);
		}
		// A move the terminal publish made copies the artifacts to the sibling in the background: let it land.
		await this.#pendingArtifactCopy?.done;
		// A child of a path this session left unpublished may have published after that move's carry ran: this is
		// the last moment this session can see it, so the carry runs once more.
		await this.#carryChildrenOfUnpublishedMoves();
		await this.#rejectIfStopLeftEntriesUnsaved();
		// A sealed session whose claim's check found its journal replaced wrote nothing more there: its close never
		// resolves as if the store held its entries.
		const replaced = this.#sealedJournalReplaced;
		if (replaced !== undefined && replaced === this.#sessionFile) {
			const durable = this.#durable;
			const handed = durable?.generation === this.#entriesGeneration ? durable.issued : 0;
			const entries = this.#entries.length;
			throw new SessionJournalReplacedError(this.#sessionId, replaced, entries, entries - handed);
		}
		// After a terminal release the entries are gone, so a latched failure
		// cannot be shown harmless.
		// A failure the close could not settle: entries storage does not hold, or a body it holds none of — a first
		// write of a path this session started fresh at, or a header change that write was to carry. Reporting the
		// entries alone would call a close that lost the header a success.
		if (
			this.#diskFailure &&
			(this.#entriesReleased ||
				!this.#allEntriesHandedToStorage() ||
				this.#owesFirstFreshPublish() ||
				this.#owesHeaderPublish())
		) {
			throw this.#diskFailure;
		}
		// The title that stands is still not in the store.
		if (titleFailure !== undefined && this.#owesTitle()) throw titleFailure;
	}

	/** Drop this manager's hold on its cold store, closing the store when no other manager holds it. */
	#releaseColdStore(): void {
		this.#coldStore?.release(true);
		this.#coldStore = undefined;
		this.#closeLeftColdStore = false;
	}

	/**
	 * Raise the terminal write barrier ahead of the final {@link close}. Once
	 * sealed:
	 * - every later append, title change, and rewrite is a dropped no-op —
	 *   including work an event handler tries to enqueue while dispose is
	 *   awaiting `close()` on the disk tail;
	 * - the disk epoch is bumped, so queued-but-unexecuted tail work is
	 *   superseded and an ALREADY-RUNNING fenced/repair rewrite (awaiting the
	 *   tail, drain, writer close, or the atomic stage) fails its commit guard
	 *   at the rename fence instead of publishing over a revived file.
	 * The final `close()` itself is scheduled after the bump and still runs;
	 * pre-seal hot-path appends are already in the page cache. Idempotent;
	 * terminal.
	 *
	 * With `keepEntries`, the end of a hold (see {@link #hold}) leaves the
	 * entries in memory instead of releasing them: the owner stays open after
	 * a failed close and still reads them (the interactive mode's `/export`).
	 * A sealed session writes nothing else, so keeping them is safe; an
	 * explicit {@link releaseRetainedEntries} still drops them.
	 */
	seal(options: { keepEntries?: boolean } = {}): void {
		if (options.keepEntries) this.#keepsEntries = true;
		if (this.#released) return;
		this.#released = true;
		this.#diskEpoch++;
		if (this.#liveRef) liveSessionManagers.delete(this.#liveRef);
	}

	/**
	 * Terminal release: drop the in-memory transcript and complete the
	 * {@link seal}. The entry journal and its index mirror the agent's message
	 * array (tool results, file contents, base64 frame images); on a disposed
	 * session — e.g. a parked subagent still referenced by the lifecycle
	 * adoption record — they would otherwise stay pinned for the process
	 * lifetime.
	 *
	 * Closes the append writer; with the seal up, nothing can reopen it. A
	 * revival may reopen the same JSONL through a NEW manager the moment
	 * dispose returns; a late event handler resuming on THIS manager must
	 * never race that writer — and a post-release rewrite would persist the
	 * now-empty entry list, truncating the transcript. Reads after this point
	 * reopen from disk (revival, `history://`). Only call from session
	 * dispose, after the final `close()`; idempotent.
	 */
	releaseRetainedEntries(): void {
		this.seal();
		this.#entries = [];
		// The withheld and summary-validity caches hold the array just dropped, every entry with it.
		this.#withheldView = undefined;
		this.#compactionValidity = undefined;
		this.#durable = undefined;
		this.#refusedSessionSwitch = undefined;
		this.#history = undefined;
		this.#historyLoad = undefined;
		this.#index.clear();
		// A clone or a snapshot taken for a rollback can still read the store; it closes once collected. The
		// store a failed close left open for these entries closes now, as that close would have.
		if (this.#closeLeftColdStore) this.#releaseColdStore();
		this.#resetColdCut(undefined, false);
		this.#inMemoryArtifacts = null;
		this.#closeWriterEventually();
		this.#entriesReleased = true;
		// With its entries gone there is nothing left to send.
		this.#unhold();
		this.#releaseHeldPaths();
	}

	getCwd(): string {
		return this.#cwd;
	}

	/** Recorded cwd from the session header (original project), may differ from runtime {@link getCwd} when fallback retained launch cwd. */
	getRecordedCwd(): string | undefined {
		return this.#header?.cwd;
	}

	setCwdWithoutRelocation(newCwd: string): void {
		const resolvedCwd = path.resolve(newCwd);
		if (resolvedCwd === path.resolve(this.#cwd)) {
			this.#fallbackRuntimeOnly = true;
			return;
		}
		this.#cwd = resolvedCwd;
		this.#fallbackRuntimeOnly = true;
		if (this.#sessionFile) {
			this.#rememberBreadcrumb(resolvedCwd, this.#sessionFile);
		}
	}
	adoptRecordedCwd(): void {
		const recordedCwd = this.#header.cwd;
		if (!recordedCwd) return;
		this.#cwd = path.resolve(recordedCwd);
		if (this.#sessionFile) this.#sessionDir = path.dirname(this.#sessionFile);
		this.#fallbackRuntimeOnly = false;
		if (this.#sessionFile) this.#rememberBreadcrumb(this.#cwd, this.#sessionFile);
	}

	/**
	 * Re-anchor the session bucket to the runtime cwd after a fallback.
	 * The fallback flag keeps the transcript at its recorded path (stale
	 * bucket) while runtime cwd is the launch dir; only a true relocation
	 * should recompute sessionDir. Workspace-dir mutations must not clear
	 * it early.
	 */
	#reconcileSessionDirForFallback(): void {
		if (this.#fallbackRuntimeOnly) {
			this.#sessionDir = computeDefaultSessionDir(this.#cwd, this.#storage);
			this.#fallbackRuntimeOnly = false;
		}
	}

	/** Additional workspace directories beyond cwd (multi-root), absolute and normalized. */
	getAdditionalDirectories(): string[] {
		return [...this.#additionalDirectories];
	}

	/**
	 * Whether a header change of a session whose first write at a path it started fresh at
	 * ({@link #unpublishedFreshPath}) is carried by that write rather than by one of its own: the write is queued
	 * or in flight, and nothing durable holds the header yet, so a caller that would wait for storage returns at
	 * once and the change still lands in the transcript's first body.
	 *
	 * A write in flight has serialized its body already, so it is marked to run again
	 * ({@link #runFencedAtomicRewrite} loops on `#atomicRewriteDirty`), which serializes the header as it is then;
	 * one only queued serializes once it runs. A write that has landed clears the mark, and the caller writes as
	 * before.
	 */
	#queuedHeaderRewrite(): boolean {
		if (!this.#owesFirstFreshPublish()) return false;
		this.#noteHeaderChangeOwed();
		this.#rewriteRequired = true;
		if (this.#atomicRewriteFenceEpoch !== null) this.#atomicRewriteDirty = true;
		else this.#queueWholeRewrite();
		return true;
	}

	/**
	 * Carry again, from every path this session left while it had published nothing there
	 * ({@link #unpublishedMoves}), the transcripts of its own subtree. A child's or a grandchild's first write can
	 * land after the move that left the path, which the carry of that move could not see; each copy states that its
	 * destination holds nothing, so a transcript carried already, and one the session at the old path wrote since,
	 * are both left where they are. Never rejects: failures are logged by the carry itself.
	 *
	 * The parent re-scans rather than the child following its parent: a child that has closed can learn nothing,
	 * and a child in another thread or process may publish and close before any write of this session, while the
	 * old path's tree stays readable to the parent for as long as the parent lives. The follow a live child does
	 * make ({@link #runParentMoveFollow}) is no help here whether the child still writes or not: it looks up the
	 * stem of the top-level session, never the path a collided subagent was given.
	 */
	async #carryChildrenOfUnpublishedMoves(): Promise<void> {
		// Another waiter may start its own carry as soon as the active one settles. Recheck before taking its slot.
		while (this.#carryInFlight) await this.#carryInFlight.catch(() => undefined);
		const carry = this.#carryUnpublishedMovesOnce();
		this.#carryInFlight = carry;
		try {
			await carry;
		} finally {
			if (this.#carryInFlight === carry) this.#carryInFlight = undefined;
		}
	}

	/** One pass of {@link #carryChildrenOfUnpublishedMoves}, which serialises these. */
	async #carryUnpublishedMovesOnce(): Promise<void> {
		const current = this.#sessionFile;
		if (this.#unpublishedMoves.length === 0 || this.#sessionFileRelocating) return;
		// A carry belongs to the journal that incurred it, whatever file that journal is read from: a reload of the
		// same journal keeps it, and a `/new` or a switch to another stored journal, which gives this manager
		// another id, drops it — those descendants are this journal's, not that one's.
		const journal = this.#carryJournal;
		if (
			journal === undefined ||
			journal.id !== this.#sessionId ||
			current === undefined ||
			!sameJournal(this.#storage, journal.file, current) ||
			journal.stamp !== carriedJournalStamp(this.#header)
		) {
			this.#unpublishedMoves.length = 0;
			this.#carriedVersions.clear();
			this.#carryJournal = undefined;
			return;
		}
		// Relocation can start this pass before the first write. Flush and close retry once that write has settled.
		if (this.#owesFirstFreshPublish()) return;
		// From here the pass fills the tree: no reader takes it for complete until the pass ends.
		const filled = noteTreeFillInFlight(current);
		try {
			// Replay former destinations before their originals so a newer source body wins over an older copy.
			const moves = this.#unpublishedMoves.toReversed();
			// An ancestor that changed under a publish (a title write on the root) is read again and the pass retried;
			// only the last try marks what it still could not place.
			for (let attempt = 0; attempt <= CARRY_ANCESTOR_RETRIES; attempt++) {
				const lastTry = attempt === CARRY_ANCESTOR_RETRIES;
				let root: CarriedDestination | undefined;
				try {
					// A store that cannot compare bodies cannot fence a carry: nothing will ever be placed.
					if (!this.#storage.comparesSessionBody) throw new Error("The session store cannot compare bodies");
					root = await CarriedDestination.readRoot(this.#storage, current, journal);
				} catch (error) {
					logger.warn("Failed to verify the destination of a transcript carry", {
						current,
						error: toError(error).message,
					});
					await this.#markUncarriedMoves(moves, current);
					return;
				}
				// No root, or another journal at the file: the tree is not this journal's to fill.
				if (!root) return;
				// Each carry goes straight to the file this session holds now, never to a sibling it left in between:
				// a path left after a second conflict is another session's too, and nothing of this session belongs
				// there. The relative place of a child under a stem is its id, which a move does not change, so one hop
				// is enough.
				let ancestorRefused = false;
				for (const move of moves) {
					// A move or switch during a read can give the manager a different carry.
					if (this.#carryJournal !== journal || this.#sessionFile !== current) return;
					if (sameSessionKey(this.#storage, move.from, current)) continue;
					const pass = await copyOwnChildTranscripts(
						move.from,
						current,
						root,
						this.#storage,
						this.#carriedVersions,
						lastTry,
					);
					ancestorRefused ||= pass.ancestorRefused;
					if (pass.status === "gone") {
						const index = this.#unpublishedMoves.indexOf(move);
						if (index !== -1) this.#unpublishedMoves.splice(index, 1);
					}
				}
				if (!ancestorRefused) break;
			}
			// Gone pairs have been removed. A merely empty tree remains eligible for a late child.
		} finally {
			filled();
		}
	}

	/**
	 * Mark, in `current`'s tree, each path this journal left whose tree holds journals, when a pass could not verify
	 * the destination it would carry them to: none of them is placed, and which are this session's is unknown until a
	 * pass reads their headers, so the tree says it is short of each source as a whole ({@link markUncarried}).
	 */
	async #markUncarriedMoves(moves: ReadonlyArray<{ from: string }>, current: string): Promise<void> {
		const destinationDir = artifactsDirectoryFor(current);
		if (!destinationDir) return;
		for (const move of moves) {
			const sourceDir = artifactsDirectoryFor(move.from);
			if (!sourceDir || sameSessionKey(this.#storage, sourceDir, destinationDir)) continue;
			let holdsJournals = true;
			try {
				await this.#storage.refresh?.({ dirs: [sourceDir] });
				holdsJournals = carriedJournalPlaces(this.#storage, sourceDir, destinationDir).size > 0;
			} catch {
				// A tree that cannot be listed may hold any journal: it is marked.
			}
			if (holdsJournals) await markUncarried(this.#storage, current, destinationDir, sourceDir);
		}
	}

	/** Whether the first write of a path this session started fresh at ({@link #unpublishedFreshPath}) is still owed. */
	#owesFirstFreshPublish(): boolean {
		return this.#unpublishedFreshPath !== undefined && this.#unpublishedFreshPath === this.#sessionFile;
	}

	/**
	 * Record that the header or the title slot a body carries has changed and no body published since — but only
	 * while the first publish of a path this session started fresh at is itself owed, which is the window where a
	 * change is acknowledged and nothing else will write it ({@link #queuedHeaderRewrite}). Outside that window an
	 * ordinary title change stays owed until a flush or the close stores it ({@link #storeOwedTitle}).
	 */
	#noteHeaderChangeOwed(): void {
		if (this.#owesFirstFreshPublish()) this.#headerRevision++;
	}

	/** Whether a header change this session kept for its first write to carry is not in the stored body yet. */
	#owesHeaderPublish(): boolean {
		return (
			this.#persist &&
			this.#sessionFile !== undefined &&
			this.#headerRevision !== this.#publishedHeaderRevision &&
			!this.#entriesReleased
		);
	}

	/**
	 * Persist a workspace-directory change to the session header. Respects the
	 * lazy-persistence gate: a session with no durable output yet keeps the
	 * change in memory (the header lands with the first real write), so seeding
	 * roots at launch never materializes an empty resumable session file.
	 */
	async #persistWorkspaceDirectoriesChange(): Promise<void> {
		if (!this.#persist || !this.#sessionFile || !this.#shouldHaveSessionFile()) return;
		if (this.#queuedHeaderRewrite()) return;
		this.#rewriteRequired = true;
		await this.#rewriteAtomically();
	}

	/**
	 * Add a workspace directory. Normalizes (relative to cwd), dedupes, rejects
	 * the cwd itself, persists to the session header, and triggers an atomic
	 * rewrite so the change survives a crash. Returns the resolved absolute
	 * path or `null` when the directory was already present (no-op).
	 */
	async addWorkspaceDirectory(directory: string): Promise<string | null> {
		const resolved = normalizeWorkspaceDirectory(directory, this.#cwd);
		if (resolved === path.resolve(this.#cwd)) {
			throw new Error("The current working directory is already the primary workspace root.");
		}
		if (this.#additionalDirectories.includes(resolved)) return null;
		this.#additionalDirectories = [...this.#additionalDirectories, resolved];
		// In fallback the transcript is still in the stale bucket; keep
		// workspace edits runtime-only until relocation.
		if (this.#fallbackRuntimeOnly) {
			return resolved;
		}
		this.#header.additionalDirectories = this.#additionalDirectories;
		await this.#persistWorkspaceDirectoriesChange();
		return resolved;
	}

	/**
	 * Remove a workspace directory by absolute or cwd-relative path. Persists
	 * the trimmed header. Returns the resolved path that was removed, or
	 * `null` when the directory was not an additional root (no-op).
	 */
	async removeWorkspaceDirectory(directory: string): Promise<string | null> {
		const resolved = normalizeWorkspaceDirectory(directory, this.#cwd);
		const idx = this.#additionalDirectories.findIndex(p => path.resolve(p) === resolved);
		if (idx === -1) return null;
		this.#additionalDirectories = this.#additionalDirectories.filter((_, i) => i !== idx);
		// In fallback keep edits runtime-only until relocation.
		if (this.#fallbackRuntimeOnly) {
			return resolved;
		}
		if (this.#additionalDirectories.length === 0) {
			this.#header.additionalDirectories = undefined;
		} else {
			this.#header.additionalDirectories = this.#additionalDirectories;
		}
		await this.#persistWorkspaceDirectoriesChange();
		return resolved;
	}

	/** Seed additional directories from settings or a passed list. Also called on resumed sessions with --add-dir; persists the updated header when the session file is already durable. No-op when the normalized list is unchanged (avoids rewriting large session files on every startup). */
	async setAdditionalDirectories(directories: string[]): Promise<void> {
		const workspace = normalizeSessionWorkspace({ cwd: this.#cwd, directories });
		const next = additionalWorkspaceDirectories(workspace);
		// In fallback keep edits runtime-only until relocation.
		if (this.#fallbackRuntimeOnly) {
			this.#additionalDirectories = next;
			return;
		}
		if (
			next.length === this.#additionalDirectories.length &&
			next.every((d, i) => d === this.#additionalDirectories[i])
		) {
			return;
		}
		this.#additionalDirectories = next;
		if (this.#additionalDirectories.length > 0) {
			this.#header.additionalDirectories = this.#additionalDirectories;
		} else {
			this.#header.additionalDirectories = undefined;
		}
		await this.#persistWorkspaceDirectoriesChange();
	}

	/** Usage of every entry, including the totals stored before a partial open's cut. */
	getUsageStatistics(): UsageStatistics {
		return this.readReducer(usageReducer).totals;
	}

	/**
	 * Read a reducer from its stored state and loaded tail, or from every entry after a full load.
	 * A stored state reads the bodies of older entries it names by id through the history reader.
	 * No read splices older entries into the loaded tail.
	 */
	readReducer<State, Answer>(
		reducer: SessionReducer<State, Answer, void>,
		query?: void,
		now?: number,
		cache?: SessionReducerWindowCache,
	): Answer;
	readReducer<State, Answer, Query>(
		reducer: SessionReducer<State, Answer, Query>,
		query: Query,
		now?: number,
		cache?: SessionReducerWindowCache,
	): Answer;
	readReducer<State, Answer, Query>(
		reducer: SessionReducer<State, Answer, Query>,
		query: Query,
		now = Date.now(),
		cache?: SessionReducerWindowCache,
	): Answer {
		if (cache?.fullPrefix && this.#history) cache.prepare(this.#history, this.#bodyRevision, sessionReducersDigest());
		if (cache?.fullPrefix && this.#history) {
			const raw = [...cache.fullPrefix, ...structuredCloneDeep(this.#entries)];
			applySessionRecords(raw);
			applyWithheldResolutions(raw);
			const state = withheldState(raw);
			const invalid = invalidSummaryIds(raw, {
				journalLineage: this.#summaryLineage(),
				pendingInvalid: this.getInvalidCompactionIds(),
			});
			const entries = projectWithheld(raw, state, invalid);
			const byId = new Map(entries.map(entry => [entry.id, entry]));
			const leafId = this.#index.leafId();
			const leaf = leafId === null ? undefined : byId.get(leafId);
			return fullReadSessionReducer(reducer, entries, leaf ? branchPath(leaf, byId) : [], now, query);
		}
		// Stored states match the stored prefix, not the live values a masked write leaves in memory. Never jump to a
		// compaction appended here: a partial manager keeps its loaded cut, and a whole manager folds from init().
		const records = this.storeMask() === null ? true : (this.#history?.compactionId ?? false);
		const revision = `${this.#bodyRevision}:${this.#loadRevision}:${sessionReducersDigest()}:${records}`;
		const branch = this.#projectEntries(this.#index.branchView(false));
		try {
			if (!this.#resumeRecordHolds(now)) throw new SessionHistoryNotLoadedError(RESUME_RECORD_CHANGED);
			return this.#reducerReads.read(
				reducer,
				this.#projectEntries(this.#entries),
				branch,
				revision,
				now,
				query,
				this.#history === undefined,
				() => records,
				this.#header.id,
				this.#readEntries,
			);
		} catch (error) {
			if (this.#history && error instanceof SessionHistoryNotLoadedError) this.#fence(error.message, error);
			throw error;
		}
	}

	/**
	 * A reducer operation's captured answer with older bodies and named mutations read only by exact stored byte
	 * ranges into an operation-local map. Never mutates `#entries`, branch, index or history load state. Storage
	 * failures throw `SessionHistoryNotLoadedError`. A refused plan or read runs one operation-local full read instead
	 * ({@link #memoryReducerFallback}), so no valid reducer-window operation is permanently refused. Memory and stored
	 * prompts share this reader; `operation` labels its logs and errors, defaulting to "memory" for existing callers.
	 * Besides the first Hindsight full-session retain ({@link readFullRetentionMessages}), memory's whole reads include
	 * a record/transcript disagreement, reported as a defect, and a Hindsight first append whose window reaches past
	 * the tool results the record kept (`FIRST_APPEND_PAST_KEPT_RESULTS` in hindsight/memory-transcript.ts), a planned
	 * read past the record's bound.
	 */
	async readReducerWindow<State, Answer, Query>(
		reducer: SessionReducer<State, Answer, Query>,
		query: Query,
		planOf: (state: State, query: Query) => SessionReducerWindowPlan,
		now = Date.now(),
		cache?: SessionReducerWindowCache,
		operation = "memory",
	): Promise<Answer> {
		const history = this.#history;
		if (!history) return this.readReducer(reducer, query, now);
		cache ??= new SessionReducerWindowCache();
		cache.prepare(history, this.#bodyRevision, sessionReducersDigest());
		if (cache.fullPrefix) return this.readReducer(reducer, query, now, cache);
		if (history.record.rules !== carryRulesDigest() || now < history.record.builtAt) {
			return this.#memoryReducerFallback(
				reducer,
				query,
				history,
				structuredCloneDeep(this.#entries),
				this.#index.leafId(),
				now,
				{ kind: "admission", reason: "record admission changed" },
				cache,
				operation,
			);
		}
		// The fold and the bodies it reads are the projected entries a whole read folds: a withheld entry is its
		// placeholder, never its disputed body.
		const entries = this.#projectEntries(this.#entries);
		const view = this.#index.branchView(false);
		const branch = this.#projectEntries(view);
		const projected = entries === this.#entries ? undefined : new Map(entries.map(entry => [entry.id, entry]));
		let state: State;
		let plan: SessionReducerWindowPlan;
		try {
			state = captureSessionReducer(
				reducer,
				entries,
				branch,
				now,
				history.sessionId,
				this.storeMask() === null ? undefined : history.compactionId,
			);
			plan = planOf(state, query);
		} catch (error) {
			if (!(error instanceof SessionHistoryNotLoadedError)) throw error;
			return this.#memoryReducerFallback(
				reducer,
				query,
				history,
				structuredCloneDeep(this.#entries),
				this.#index.leafId(),
				now,
				error,
				cache,
				operation,
			);
		}
		const bodies = new Map<string, SessionEntry>();
		const missing: Array<{ id: string; line?: StoredSessionLine; customType?: string; targets?: readonly string[] }> =
			[];
		for (const item of plan.entries) {
			const held = projected?.get(item.id) ?? this.#index.get(item.id) ?? cache.entries.get(item.id);
			if (held) bodies.set(item.id, held);
			else missing.push(item);
		}
		const read: SessionEntryReader = asked => asked.map(id => bodies.get(id));
		if (missing.length === 0) {
			try {
				return reducer.read(state, now, query, read);
			} catch (error) {
				if (!(error instanceof SessionHistoryNotLoadedError)) throw error;
				return this.#memoryReducerFallback(
					reducer,
					query,
					history,
					structuredCloneDeep(this.#entries),
					this.#index.leafId(),
					now,
					error,
					cache,
					operation,
				);
			}
		}

		const captured = structuredCloneDeep(state);
		const resident = structuredCloneDeep(bodies);
		const tailSnapshot = structuredCloneDeep(this.#entries);
		const leafId = this.#index.leafId();
		const operationQuery = structuredCloneDeep(query);
		const fallback = (cause: MemoryReducerFallbackCause) =>
			this.#memoryReducerFallback(
				reducer,
				operationQuery,
				history,
				tailSnapshot,
				leafId,
				now,
				cause,
				cache,
				operation,
			);
		const revision = this.#bodyRevision;
		const digest = sessionReducersDigest();
		const current = () =>
			this.#history === history &&
			this.#bodyRevision === revision &&
			this.#index.branchView(false) === view &&
			sessionReducersDigest() === digest;
		const readRange = this.#storage.readBytesRange;
		if (!readRange) return fallback({ kind: "capability", reason: "storage lacks an exact range reader" });

		const rangesInput: StoredSessionLine[] = [];
		for (const item of missing) {
			if (!item.line || item.line.start + item.line.bytes > history.cutOffset) {
				return fallback("missing or out-of-prefix line range");
			}
			rangesInput.push(item.line);
		}
		const coalesced = coalesceStoredSessionLines(rangesInput, plan.coalesceGap);
		if (coalesced.bytes > plan.byteLimit) {
			return fallback({ kind: "byte-limit", reason: `${operation} ranges exceed byte limit` });
		}

		const fetched = new Map<string, SessionEntry>();
		const mutations: Array<{ offset: number; entry: SessionEntry }> = [];
		const expected = new Map(plan.entries.map(item => [item.id, item]));
		for (const item of plan.entries) {
			const entry = resident.get(item.id);
			if (item.customType !== undefined && item.line && entry) mutations.push({ offset: item.line.start, entry });
		}
		const expectedMutations = new Map(
			plan.entries.filter(item => item.customType !== undefined).map(item => [item.id, item]),
		);
		for (const range of coalesced.ranges) {
			let bytes: Uint8Array;
			try {
				bytes = await readRange.call(this.#storage, history.file, range.start, range.bytes);
			} catch (error) {
				throw new SessionHistoryNotLoadedError(`read a ${operation} range (${toError(error).message})`);
			}
			if (!current())
				throw new SessionHistoryNotLoadedError(`finish a ${operation} range after its snapshot changed`);
			if (bytes.byteLength !== range.bytes) {
				return fallback("short stored range read");
			}
			// Every pre-cut stored line has a delimiter: accepting a shortened final line would hide a bad recorded size.
			if (bytes[bytes.byteLength - 1] !== 0x0a) return fallback("unterminated stored range");
			let malformed = 0;
			visitEntriesFromChunksSync(
				[bytes],
				entry => {
					if (!isRecord(entry) || typeof entry.id !== "string" || entry.type === "session") {
						malformed++;
						return false;
					}
					const item = expected.get(entry.id);
					const line = storedSessionLine(entry);
					if (
						!item?.line ||
						!line ||
						range.start + line.start !== item.line.start ||
						line.bytes !== item.line.bytes
					) {
						malformed++;
						return false;
					}
					if (
						item.customType !== undefined &&
						(entry.type !== "custom" ||
							entry.customType !== item.customType ||
							patchedEntryIds(entry).some(id => !item.targets?.includes(id)) ||
							(entry.customType === ENTRY_PATCH_CUSTOM_TYPE && !isEntryPatchData(entry.data)) ||
							(entry.customType === TOOL_RESULT_PRUNE_CUSTOM_TYPE && !isToolResultPruneData(entry.data)))
					) {
						malformed++;
						return false;
					}
					fetched.set(entry.id, entry);
					if (expectedMutations.has(entry.id)) mutations.push({ offset: item.line.start, entry });
				},
				{
					markedRecords: history.markedRecords,
					onMalformedRecord: () => {
						malformed++;
					},
				},
			);
			if (malformed > 0) {
				return fallback("malformed or shifted stored range");
			}
		}

		const found = new Map(resident);
		for (const item of missing) {
			const entry = fetched.get(item.id);
			if (!entry) {
				return fallback(`range did not parse expected entry ${item.id}`);
			}
			if (item.customType !== undefined) {
				if (entry.type !== "custom" || entry.customType !== item.customType) {
					return fallback(`range mutation kind mismatch for ${item.id}`);
				}
			} else {
				found.set(item.id, entry);
			}
		}
		mutations.sort((a, b) => a.offset - b.offset);
		// The windowed records replay in file order, as a whole read replays them: a later prune wins over an earlier
		// patch of the same result.
		const records = mutations.flatMap(({ entry }): SessionEntry[] => {
			if (isEntryPatchRecord(entry)) return [entry];
			if (
				entry.type !== "custom" ||
				entry.customType !== TOOL_RESULT_PRUNE_CUSTOM_TYPE ||
				!isToolResultPruneData(entry.data)
			)
				return [];
			const results = entry.data.results.filter(result => found.has(result.entryId));
			return [{ ...entry, data: { results } }];
		});
		applyRecordsInJournalOrder<SessionEntry>(
			records,
			{
				prunes: prunes => applyToolResultPrunes(prunes, found),
				patches: patches => applyStoredEntryPatches(patches, { ...WINDOW_ENTRY_PATCH_HOOKS, targets: found }),
			},
			found,
		);
		for (const entry of found.values()) {
			if (entry.type === "message" && entry.message.role === "assistant") normalizeAssistantUsage(entry.message);
			SessionManager.#sanitizeLoadedEntry(entry);
		}
		try {
			const answer = reducer.read(captured, now, operationQuery, asked => asked.map(id => found.get(id)));
			for (const [id, entry] of found) cache.entries.set(id, entry);
			for (const { entry } of mutations) cache.entries.set(entry.id, entry);
			return answer;
		} catch (error) {
			if (!(error instanceof SessionHistoryNotLoadedError)) throw error;
			return fallback(error);
		}
	}

	/**
	 * Capture a deferred reader's branch without accessing cold bodies or reading storage. `project` gives what each
	 * warm entry's copy is cloned from, before the clone: it must not change its input, and may leave out only fields
	 * that neither the reducer the snapshot is read with nor {@link readReducerBranchFallback}'s passes (tool-result
	 * prunes, entry patches, assistant usage normalization and sanitation) read. It keeps every entry's id, parent,
	 * timestamp and active leaf, so the open-time leaf, tail order and entry count stay the open's. A cold entry is
	 * copied over its record, unprojected.
	 */
	captureReducerBranch(project: (entry: SessionEntry) => SessionEntry): SessionReducerBranchSnapshot {
		return {
			history: this.#history,
			provenance: this.#journalProvenance,
			wholeRevision:
				this.#journalProvenance.activeWholeWrites === 0 ? this.#journalProvenance.wholeRevision : undefined,
			leafId: this.#index.leafId(),
			tail: this.#entries.map(entry =>
				isColdEntry(entry) ? copyColdEntry(entry) : structuredCloneDeep(project(entry)),
			),
		};
	}

	/**
	 * Answer a frozen recall refusal along its open-time leaf. The captured prefix and tail still answer after a
	 * legacy history load, even if the now-loaded entries were edited in memory. A whole-journal write invalidates
	 * the prefix before or during I/O. The shared fallback retains no cache and ignores benign branch growth.
	 */
	async readReducerBranchFallback<State, Answer, Query>(
		reducer: SessionReducer<State, Answer, Query>,
		query: Query,
		snapshot: SessionReducerBranchSnapshot,
		now: number,
		refusal: SessionHistoryNotLoadedError,
		operation: string,
	): Promise<Answer> {
		if (!refusal.pastBound) throw refusal;
		const history = snapshot.history;
		const current = () =>
			snapshot.provenance === this.#journalProvenance &&
			snapshot.wholeRevision !== undefined &&
			snapshot.wholeRevision === snapshot.provenance.wholeRevision &&
			snapshot.provenance.activeWholeWrites === 0;
		if (!current()) {
			throw new SessionHistoryNotLoadedError(`read a ${operation} transcript after its snapshot changed`);
		}
		if (!history) {
			return fullReadSessionReducer(
				reducer,
				snapshot.tail,
				activeBranch(snapshot.tail, snapshot.leafId),
				now,
				query,
			);
		}
		return this.#memoryReducerFallback(
			reducer,
			query,
			history,
			structuredCloneDeep(snapshot.tail),
			snapshot.leafId,
			now,
			refusal,
			undefined,
			operation,
			current,
		);
	}

	/**
	 * The first Hindsight full-session retain is a deliberate exception to the memory-window byte bound: its upsert needs
	 * every message. Other whole reads use {@link readReducerWindow} or {@link readReducerBranchFallback}. Read the prefix
	 * once into this operation's own map, never into the manager, then use its cache.
	 * With the messages come the entries the manager holds (`residentTail`, from a partial open's cut on), the file
	 * order of the first of them (`residentFrom`: the count of entries before the cut, which the history load checks)
	 * and their messages' estimate versions (`messageVersions`), all taken before the read awaits, for the cache to
	 * cover. Every value it returns is a public read: a withheld entry is its placeholder, never its disputed body, in
	 * `residentTail` as in `messages` (design 5.4).
	 */
	async readFullRetentionMessages(): Promise<{
		messages: SessionEntry[];
		residentTail: SessionEntry[];
		residentFrom: number;
		residentVersions: Map<string, number>;
	}> {
		const resident = this.#entries.slice();
		const residentTail: SessionEntry[] = this.#projectEntries(resident);
		const residentVersions = messageVersions(residentTail, 0, residentTail.length - 1);
		const history = this.#history;
		if (!history) {
			const messages = residentTail.filter(entry => entry.type === "message");
			return { messages, residentTail, residentFrom: 0, residentVersions };
		}
		const tail = structuredCloneDeep(resident);
		return {
			messages: (await this.#memoryOperationEntries(history, tail)).filter(entry => entry.type === "message"),
			residentTail,
			residentFrom: history.entryCount,
			residentVersions,
		};
	}

	/**
	 * A full logical transcript for one reducer-window operation, never published into the session's arrays or index.
	 * `operation` labels read errors and defaults to "memory", including the first full-session retain.
	 */
	async #memoryOperationEntries(
		history: SessionHistory,
		tail: readonly SessionEntry[],
		operation = "memory",
		currentSnapshot?: () => boolean,
	): Promise<SessionEntry[]> {
		const branch = this.#index.branchView(false);
		const revision = this.#bodyRevision;
		const entries: SessionEntry[] = [];
		let headerId: string | undefined;
		if (currentSnapshot && !currentSnapshot()) {
			throw new SessionHistoryNotLoadedError(`read a ${operation} transcript after its snapshot changed`);
		}
		try {
			await visitEntriesFromFileStream(
				history.file,
				entry => {
					if (entry.type === "session") headerId = entry.id;
					else entries.push(entry);
				},
				{
					// Full-read exceptions retain the full loader's chunk boundaries, including its BOM rule.
					chunks: storedTranscriptChunks(history.file, this.#storage),
					maxBytes: history.cutOffset,
					markedRecords: history.markedRecords,
					throwIfMissing: true,
				},
			);
		} catch (error) {
			throw new SessionHistoryNotLoadedError(`read a ${operation} transcript (${toError(error).message})`);
		}
		if (
			(currentSnapshot
				? !currentSnapshot()
				: this.#history !== history ||
					this.#bodyRevision !== revision ||
					this.#index.branchView(false) !== branch) ||
			headerId !== history.sessionId
		) {
			throw new SessionHistoryNotLoadedError(`read a ${operation} transcript after its snapshot changed`);
		}
		entries.push(...tail);
		applySessionRecords(entries);
		applyWithheldResolutions(entries);
		for (const entry of entries) {
			if (entry.type === "message" && entry.message.role === "assistant") normalizeAssistantUsage(entry.message);
			SessionManager.#sanitizeLoadedEntry(entry);
			if (entry.type === "compaction")
				reconcileCompactionDerivedFields(entry, undefined, data => this.resolveFrameData(data));
		}
		const state = withheldState(entries);
		const invalid = invalidSummaryIds(entries, {
			journalLineage: this.#summaryLineage(),
			pendingInvalid: this.getInvalidCompactionIds(),
		});
		return projectWithheld(entries, state, invalid);
	}

	/**
	 * One operation-local full read for a refused reducer window. A read past the record's bound, changed admission,
	 * unavailable range capability or a byte-limit refusal logs at info with its reason. An id, digest, parse or
	 * stored-range disagreement warns with the operation label; the default "memory" preserves "Session memory window
	 * disagrees with transcript". Every read counts in {@link SessionManager.historyFallbacks} under its refusal
	 * reason, not the operation label; the byte-limit reason includes that label when constructed.
	 */
	async #memoryReducerFallback<State, Answer, Query>(
		reducer: SessionReducer<State, Answer, Query>,
		query: Query,
		history: SessionHistory,
		tail: readonly SessionEntry[],
		leafId: string | null,
		now: number,
		cause: MemoryReducerFallbackCause,
		cache?: SessionReducerWindowCache,
		operation = "memory",
		currentSnapshot?: () => boolean,
	): Promise<Answer> {
		const reason = typeof cause === "string" ? cause : cause instanceof Error ? cause.message : cause.reason;
		const kind =
			typeof cause === "string"
				? "disagreement"
				: cause instanceof SessionHistoryNotLoadedError
					? cause.pastBound
						? "bound"
						: "disagreement"
					: cause.kind;
		SessionManager.historyFallbacks[reason] = (SessionManager.historyFallbacks[reason] ?? 0) + 1;
		const detail = { reducer: reducer.id, compactionId: history.compactionId, reason };
		switch (kind) {
			case "bound":
				logger.info(`Session ${operation} window past the record's bound: planned whole read`, detail);
				break;
			case "admission":
				logger.info(`Session ${operation} record admission changed: whole read`, detail);
				break;
			case "capability":
				logger.info(`Session ${operation} range reader unavailable: whole read`, detail);
				break;
			case "byte-limit":
				logger.info(`Session ${operation} ranges exceed read-byte limit: whole read`, detail);
				break;
			case "disagreement":
				logger.warn(`Session ${operation} window disagrees with transcript`, detail);
		}
		const entries = await this.#memoryOperationEntries(history, tail, operation, currentSnapshot);
		if (cache) cache.fullPrefix = entries.slice(0, entries.length - tail.length);
		const byId = new Map(entries.map(entry => [entry.id, entry]));
		const leaf = leafId === null ? undefined : byId.get(leafId);
		return fullReadSessionReducer(reducer, entries, leaf ? branchPath(leaf, byId) : [], now, query);
	}

	/**
	 * Open a new per-turn budget window: snapshot the cumulative output baseline,
	 * reset the eval-subagent counter, and set the (optional) ceiling.
	 */
	beginTurnBudget(total: number | null, hard: boolean): void {
		this.#turnBudgetTotal = total;
		this.#turnBudgetHard = hard;
		this.#turnOutputBaseline = this.#index.usageSnapshot().output;
		this.#turnEvalOutput = 0;
	}

	recordEvalSubagentOutput(output: number): void {
		if (Number.isFinite(output) && output > 0) this.#turnEvalOutput += output;
	}

	getTurnBudget(): { total: number | null; spent: number; hard: boolean } {
		const mainOutput = Math.max(0, this.#index.usageSnapshot().output - this.#turnOutputBaseline);
		return { total: this.#turnBudgetTotal, spent: mainOutput + this.#turnEvalOutput, hard: this.#turnBudgetHard };
	}

	/** The storage this session's transcripts, and its subagents', are read from and written to. */
	getStorage(): SessionStorage {
		return this.#storage;
	}

	getSessionDir(): string {
		return this.#sessionDir;
	}

	getSessionId(): string {
		return this.#sessionId;
	}

	/**
	 * The journal this manager holds, which a compaction summary's link to its compaction names: kept through a move,
	 * a rename and a reload of this journal, and shared with a clone it is handed to, and new for another one, even a
	 * copy under the same header id. A copy this manager goes on in (a fork, a branch, a move off a file another
	 * process writes, a subagent's transcript following its parent's copy) names the journal it was copied from
	 * ({@link Journal.copiedFrom}).
	 */
	getJournal(): Journal {
		return this.#journal;
	}

	/**
	 * The order mark of the latest session this manager left, 0 before any: what
	 * {@link getLeftSessions} counts from.
	 */
	getLeftSessionsMark(): number {
		return this.#leftSessionsMark;
	}

	/**
	 * Every session this manager left after the order mark `since` ({@link getLeftSessionsMark}),
	 * oldest first: its id and the file it last left the session at. A session is left when this
	 * manager goes on in another one: a resume, `/new`, a whole-session fork, a fork or branch from
	 * an entry, or the move to a new file when another process holds the old one. A work pool
	 * stopped after such a change writes its discards into the sessions among these that hold its
	 * spawn records. A transition that rolls back ({@link restoreState}) leaves no session here, except a
	 * move off another writer forced while a move ran, which its {@link rollbackMove} keeps.
	 */
	getLeftSessions(since = 0): Array<{ id: string; file: string }> {
		const left: Array<{ id: string; file: string; mark: number }> = [];
		for (const [file, { id, mark }] of this.#leftSessions) if (mark > since) left.push({ id, file, mark });
		return left.sort((a, b) => a.mark - b.mark).map(({ id, file }) => ({ id, file }));
	}

	/**
	 * Record that this manager left the session `id`, last written at `file`. Recorded by file: one id can be
	 * carried by two files (a copy, a file whose name supplies no id), and a subagent writes under the file, so
	 * keying by id would let a second departure of that id drop the first file from the record. A transcript
	 * adopted under a refused claim that no follow has forked or moved yet ({@link #heldAdoptionFile}) was never
	 * this manager's: leaving it (`/new`, `/fork`, a branch) records nothing.
	 */
	#recordLeftSession(id: string, file: string | undefined): void {
		if (!id || !file) return;
		if (file === this.#heldAdoptionFile) {
			this.#heldAdoptionFile = undefined;
			return;
		}
		this.#leftSessions.set(file, { id, mark: ++this.#leftSessionsMark });
	}

	getSessionFile(): string | undefined {
		return this.#sessionFile;
	}

	/**
	 * Whether this session began an `OMP_SESSION_EXCLUSIVE=1` stop: it is sealed, writes nothing more, and the process
	 * ends. An entry appended now is dropped and counts as unsaved (see {@link flush}), so bookkeeping a teardown
	 * would record (the session exit marker) is skipped instead.
	 */
	isExclusiveStopped(): boolean {
		return this.#exclusiveStop !== undefined;
	}

	/**
	 * Whether the current session has actually been materialized to durable
	 * storage (the JSONL exists on disk / in the active storage backend).
	 *
	 * Session persistence is lazy: the file is only written once the history
	 * contains an assistant message (or an explicit {@link ensureOnDisk}
	 * caller forces it). Until then {@link getSessionFile} returns an allocated
	 * path that leads nowhere, so a `--resume <id>` hint built from it would
	 * always fail. Consumers that advertise a resume command must gate on this
	 * (issue #8860).
	 *
	 * While this manager holds the session file, the answer counts each write
	 * handed to the store, before the store confirms it
	 * ({@link isSessionConfirmedOnDisk} waits for that). After {@link close}
	 * let go of the file, a key-indexed store that let go of its key too reads
	 * it by its key for the answer: the stored session answers, not this
	 * manager's past view. A read that fails rejects, and nothing retries it
	 * (see {@link #storeAnswer}). An exit that cannot wait for a read uses
	 * {@link persistenceView} instead.
	 */
	async isSessionOnDisk(): Promise<boolean> {
		const sessionFile = this.#sessionFile;
		if (!sessionFile) return false;
		return await this.#storeAnswer(sessionFile, () => this.#storage.existsSync(sessionFile));
	}

	/**
	 * {@link isSessionOnDisk}, counting only what the backing store has
	 * confirmed. Remote storage publishes asynchronously, so a hint printed
	 * just before the process exits must not count a write still in flight:
	 * the exit aborts it and `--resume <id>` would find nothing. A deferring
	 * store without `existsConfirmedSync` cannot vouch for its writes, so it
	 * reports false. After a close it answers from the store, read by its key
	 * as {@link isSessionOnDisk} reads it.
	 */
	async isSessionConfirmedOnDisk(): Promise<boolean> {
		const sessionFile = this.#sessionFile;
		if (!sessionFile) return false;
		return await this.#storeAnswer(sessionFile, () => this.#confirmedSync(sessionFile));
	}

	/**
	 * The session file's persistence as the store's own loaded view holds it ({@link SessionPersistenceView}), for
	 * the two exits that cannot wait for a store read: the TUI's exit flush (`ui.stop()` and postmortem's
	 * `tui-restore`) and the fatal recovery hint (postmortem's forced-exit timer). It makes no store read: a
	 * key-indexed store answers from what it has loaded, and answers `"unknown"` for a file it holds no view of (after
	 * a close let go of a file outside the directories it loaded), never `"absent"`; local file storage answers from
	 * its own synchronous check, as it always has. Every other caller awaits {@link isSessionOnDisk} or
	 * {@link isSessionConfirmedOnDisk}, which read the store by its key then.
	 *
	 * `"absent"` is the store's own answer that the key is empty, never a look that could not be made:
	 * {@link SessionStorage.presenceSync} keeps those apart (`fs.existsSync` does not — it answers `false` for a
	 * directory this process has no permission on exactly as for a file that was never written), so a transcript
	 * nobody could look at reads `"unknown"`. A caller reporting this to a reader — a subagent's death line — would
	 * otherwise send that reader away from a transcript that is there.
	 */
	persistenceView(): SessionPersistenceView {
		const sessionFile = this.#sessionFile;
		if (!sessionFile) return "absent";
		if (this.#storage.isLoaded?.(sessionFile) === false) return "unknown";
		if (this.#confirmedSync(sessionFile)) return "confirmed";
		switch (this.#storage.presenceSync(sessionFile)) {
			case "present":
				return "pending";
			case "absent":
				return "absent";
			default:
				return "unknown";
		}
	}

	/**
	 * Whether the store, whose synchronous calls answer for `sessionFile`, vouches for a confirmed copy of it. A
	 * deferring store without `existsConfirmedSync` cannot vouch for its writes, so it does not.
	 */
	#confirmedSync(sessionFile: string): boolean {
		const storage = this.#storage;
		if (storage.existsConfirmedSync) return storage.existsConfirmedSync(sessionFile);
		return !storage.defersSyncPublish && storage.existsSync(sessionFile);
	}

	/**
	 * `answer` from the store's synchronous calls on `sessionFile`, once they answer for it. While this manager holds
	 * the file and a key-indexed store has not loaded it, this manager's writes there wait for that load
	 * ({@link #scopeLoad}): none of them is on disk, so the answer is `false`, and nothing reads the store, also after
	 * that load failed (a write or a flush loads it again). Once this manager let go of the file (a close) and the
	 * store let go of its key, the key is read again for the answer, held only while it is read, so the store keeps
	 * nothing of it after; a read that fails rejects with its error.
	 */
	async #storeAnswer(sessionFile: string, answer: () => boolean): Promise<boolean> {
		const storage = this.#storage;
		if (storage.isLoaded?.(sessionFile) !== false) return answer();
		if (this.#heldPaths.has(sessionFile)) return false;
		storage.holdPath?.(sessionFile);
		try {
			await storage.load?.({ paths: [sessionFile] });
			return answer();
		} finally {
			storage.releasePath?.(sessionFile);
		}
	}

	/**
	 * Whether a disk failure is latched: the session file stopped being written,
	 * and the failed entry and any later ones live only in memory.
	 */
	hasPersistenceFailure(): boolean {
		return this.#diskFailure !== undefined;
	}

	/**
	 * Whether storage has confirmed the entry `entryId`: the durable frontier covers it. It answers from the frontier
	 * alone, so an entry the frontier does not cover answers false: one a latched failure left in memory
	 * ({@link hasPersistenceFailure}) until a flush or a rewrite stores it, and one never written.
	 */
	isEntryStored(entryId: string): boolean {
		const durable = this.#durable;
		if (durable?.generation !== this.#entriesGeneration || !this.#index.get(entryId)) return false;
		for (let index = this.#entries.length - 1; index >= durable.confirmed; index--) {
			if (this.#entries[index]!.id === entryId) return false;
		}
		return true;
	}

	getArtifactsDir(): string | null {
		if (this.#adoptedArtifactManager) return this.#adoptedArtifactManager.dir;
		return artifactsDirectoryFor(this.#sessionFile);
	}

	/** Source artifacts a seance fork reads in place; null for ordinary sessions. */
	getSeanceSourceArtifactsDir(): string | null {
		return artifactsDirectoryFor(this.#header?.seanceSource);
	}

	adoptArtifactManager(manager: ArtifactManagerApi): void {
		this.#adoptedArtifactManager = manager;
	}

	getArtifactManager(): ArtifactManagerApi | null {
		return this.#artifactManagerForSession();
	}

	async allocateArtifactPath(toolType: string): Promise<{ id?: string; path?: string }> {
		if (this.#released) return {};
		return (await this.#artifactManagerForSession()?.allocatePath(toolType)) ?? {};
	}

	async saveArtifact(content: string, toolType: string): Promise<string | undefined> {
		if (this.#released) return undefined;
		const manager = this.#artifactManagerForSession();
		if (manager) return manager.save(content, toolType);

		// Non-persistent session: keep an in-memory copy so spill truncation works.
		this.#inMemoryArtifacts ??= new Map();
		const id = String(this.#inMemoryArtifactCounter++);
		this.#inMemoryArtifacts.set(id, content);
		return id;
	}

	async getArtifactPath(id: string): Promise<string | null> {
		return (await this.#artifactManagerForSession()?.getPath(id)) ?? null;
	}

	/**
	 * Content of a spill artifact kept in memory by a non-persistent session.
	 * Null for unknown ids and for file-backed sessions, whose artifacts resolve
	 * through {@link getArtifactPath}.
	 */
	getArtifactContent(id: string): string | null {
		return this.#inMemoryArtifacts?.get(id) ?? null;
	}

	/**
	 * Save the unsent prompt draft at this session's own key ({@link #draftKey}); an empty `text` deletes the draft
	 * a later {@link consumeDraft} would read ({@link #storedDraftKey}).
	 */
	async saveDraft(text: string): Promise<void> {
		const draftPath = this.#draftKey(SESSION_DRAFT_NAME);
		if (!draftPath || !this.#persist) return;

		if (text.length === 0) {
			try {
				await this.#storage.unlink((await this.#storedDraftKey(SESSION_DRAFT_NAME)) ?? draftPath);
			} catch (err) {
				if (!isEnoent(err)) throw err;
			}
			return;
		}

		const sessionFile = this.#sessionFile;
		const draftWillMaterializeMetadataOnlyFile =
			sessionFile !== undefined &&
			!(await this.#storage.exists(sessionFile)) &&
			this.#entries.every(isDraftOnlyMetadataEntry);
		// Force the header onto disk so resume can find the file this draft attaches to.
		await this.ensureOnDisk();
		if (draftWillMaterializeMetadataOnlyFile) {
			await this.#writeDraftOnlySessionMarker();
			this.#draftOnlySessionCleanupArmed = true;
		}
		await this.#storage.writeText(draftPath, this.storeMask()?.maskText(text) ?? text);
	}

	/**
	 * Read and delete the unsent prompt draft: the one at this session's own key, else one stored before keys kept
	 * their spelling, at the key the spellings of its directory share ({@link #storedDraftKey}).
	 */
	async consumeDraft(): Promise<string | null> {
		const draftPath = await this.#storedDraftKey(SESSION_DRAFT_NAME);
		if (!draftPath) return null;

		let draft: string;
		try {
			draft = await this.#storage.readText(draftPath);
		} catch (err) {
			if (isEnoent(err)) return null;
			throw err;
		}

		// Read before the draft is deleted: a read that fails must not cost the draft.
		const markedDraftOnly = await this.#hasDraftOnlySessionMarker();
		try {
			await this.#storage.unlink(draftPath);
		} catch (err) {
			if (!isEnoent(err)) throw err;
		}
		if (this.#entries.every(isDraftOnlyMetadataEntry) && markedDraftOnly) this.#draftOnlySessionCleanupArmed = true;

		return draft;
	}

	/** The source that set the session name: "user" (manual/RPC) or "auto" (generated title). */
	get titleSource(): SessionTitleSource | undefined {
		return this.#titleSource;
	}

	/** Bumped when entries change in place (`rewriteEntries`, `patchEntries`, replay sanitizing); appends do not bump it. */
	get bodyRevision(): number {
		return this.#bodyRevision;
	}

	/**
	 * Bumped each time the entries are read in whole: a session file opened, resumed or read again (a `/resume` of the
	 * session already held, a reload), copied into a new session (`forkFrom`: `omp --fork`, a resume of a session that
	 * moved away, a `/tan` or task fork; {@link persistCopy}), a captured state restored. Records read from the entries
	 * and kept by session (image drops, the provider's fallbacks) are read again at a new revision:
	 * another process may have continued the session file since this one last read it, and the records a read brings
	 * stand over what this process held before it.
	 */
	get loadRevision(): number {
		return this.#loadRevision;
	}

	/**
	 * Bumped each time the entries are replaced by entries read in whole, where {@link loadRevision} is: a session file
	 * opened, resumed or read again, copied into a new session, a captured state restored. Not when this manager writes
	 * a compaction's resume record or loads the entries before a partial open's cut, which {@link loadRevision} also
	 * counts: neither changes an entry the manager held. A cache of what the entries hold (Hindsight's full-session
	 * transcript) is kept by it: a read may bring what another process wrote over them.
	 */
	get readRevision(): number {
		return this.#readRevision;
	}

	/** Tracks user rename requests; background title updates do not invalidate them. */
	get titleRevision(): number {
		return this.#titleRevision;
	}

	/** Malformed JSONL records skipped when this session file was loaded (0 for new sessions). */
	get loadedMalformedRecords(): number {
		return this.#loadedMalformedRecords;
	}

	/** Invalidate older generated renames before starting a new request. */
	reserveTitleRevision(): number {
		return ++this.#titleRevision;
	}

	getSessionName(): string | undefined {
		return this.#sessionName;
	}

	onSessionNameChanged(cb: () => void): () => void {
		this.#sessionNameChangedCallbacks.add(cb);
		return () => {
			this.#sessionNameChangedCallbacks.delete(cb);
		};
	}

	/**
	 * Subscribe to the entries of this session another writer's records
	 * changed in place: an `entry_patch` or `tool_result_prune` record that a
	 * write of this manager took in from the journal set fields on them, as a
	 * load does (see `#adoptForeignEntries`). An entry the live messages copy
	 * (a custom message, a failed or cut reply) is stale there until they are
	 * rebuilt. `cb` gets the ids of those entries and, for each patched
	 * assistant reply or compaction, a copy of it as it stood before the records
	 * applied ({@link ForeignPatchedEntryBefore}). It runs inside the write that took
	 * the records in: it must not write to the session itself.
	 */
	onForeignEntryPatches(cb: ForeignEntryPatchListener): () => void {
		this.#foreignEntryPatchCallbacks.add(cb);
		return () => {
			this.#foreignEntryPatchCallbacks.delete(cb);
		};
	}

	getContentRevision(): number {
		return this.#contentRevision;
	}

	#conflicts(): WithheldState {
		const view = this.#withheldView;
		if (
			view?.entries.deref() === this.#entries &&
			view.count === this.#entries.length &&
			view.revision === this.#bodyRevision
		)
			return view.state;
		const state = withheldState(
			this.#uncommittedResolutions.size > 0
				? this.#entries.filter(entry => !this.#uncommittedResolutions.has(entry))
				: this.#entries,
		);
		this.#withheldView = {
			entries: new WeakRef(this.#entries),
			count: this.#entries.length,
			revision: this.#bodyRevision,
			state,
		};
		return state;
	}

	isEntryWithheld(id: string): boolean {
		return this.#conflicts().open.has(id);
	}

	/** Find the entry to project for an untagged live copy, using only its persisted message identity. */
	getWithheldEntryIdByMessageKey(key: string): string | undefined {
		const open = this.#conflicts().open;
		if (open.size === 0) return undefined;
		const match = this.#index
			.branchView(false)
			.find(
				entry =>
					entry.type === "message" && open.has(entry.id) && sessionMessagePersistenceKey(entry.message) === key,
			);
		return match?.id;
	}

	/**
	 * The summaries this session takes as invalid. Of a session read from its newest compaction on, those before the
	 * cut are the ones its resume record names, since the records that made them invalid lie before the cut too.
	 */
	getInvalidCompactionIds(): ReadonlySet<string> {
		const cached = this.#compactionValidity;
		if (
			cached?.sessionId === this.#sessionId &&
			cached.entries.deref() === this.#entries &&
			cached.count === this.#entries.length &&
			cached.revision === this.#bodyRevision &&
			cached.history === this.#history
		)
			return cached.ids;
		// A cold record's targets come from its mark: deriving validity on each append reads no cold body back.
		const ids = invalidSummaryIds(this.#entries, {
			journalLineage: this.#summaryLineage(),
			recordTargets: summaryRecordTargets,
			pendingInvalid: new Set(this.#history?.record.invalidSummaries),
		});
		this.#compactionValidity = {
			sessionId: this.#sessionId,
			entries: new WeakRef(this.#entries),
			count: this.#entries.length,
			revision: this.#bodyRevision,
			history: this.#history,
			ids,
		};
		return ids;
	}

	#summaryLineage(): string[] {
		return summaryJournalLineage(this.#sessionId, this.#journal, this.#header?.summaryJournalLineage);
	}

	#recordSummaryProvenance(summary: CompactionEntry | BranchSummaryEntry, inputIds?: readonly string[]): void {
		const positions = getLastCompactionRecordIndices(this.#entries);
		const prefixLength = this.#history?.entryCount ?? 0;
		summary.provenance = recordProvenance({
			journalId: this.#sessionId,
			coveredEntryIds: inputIds ?? coveredEntryIds(this.#entries, summary),
			lastRecordIndex: id => {
				const index = positions.get(id);
				return index === undefined ? -1 : prefixLength + index;
			},
		});
	}

	#projectEntries<T extends readonly SessionEntry[]>(entries: T): T | SessionEntry[] {
		const state = this.#conflicts();
		const invalid = this.getInvalidCompactionIds();
		// A resolved replacement leaves no open conflict, but the records it superseded still hold the old body: they are
		// narrowed too, as a journal reader narrows them (design 5.4).
		return state.open.size > 0 || invalid.size > 0 || (state.superseded?.size ?? 0) > 0
			? projectWithheld(entries, state, invalid)
			: entries;
	}

	listWithheldEntries(): WithheldEntryInfo[] {
		return [...this.#conflicts().open.values()].map(conflict => ({
			conflictId: conflict.conflictId,
			entryId: conflict.entryId,
			journal: { ...conflict.journal },
			takeLeftAvailable: this.#canReadWithheldLeft(conflict),
		}));
	}

	onWithheldChange(listener: (state: { withheld: WithheldEntryInfo[] }) => void): () => void {
		this.#withheldChangeCallbacks.add(listener);
		return () => this.#withheldChangeCallbacks.delete(listener);
	}

	#notifyWithheldChange(): void {
		if (this.#withheldChangeCallbacks.size === 0) return;
		const state = { withheld: this.listWithheldEntries() };
		for (const listener of this.#withheldChangeCallbacks) {
			try {
				listener(state);
			} catch (error) {
				logger.warn("Withheld entry observer failed", { error: String(error) });
			}
		}
	}

	#canReadWithheldLeft(conflict: ForkConflictData): boolean {
		try {
			const chunks = transcriptByteChunksSync(conflict.journal.path, this.#storage);
			if (!chunks) return false;
			const scan = this.#forkReconcileScan(conflict.journal.sessionId);
			visitEntriesFromChunksSync(chunks, scan.visit, scan.options);
			const found = scan.found();
			return (
				found?.kind === "fork" &&
				found.records[found.linePositions.indexOf(conflict.linePosition)]?.id === conflict.entryId &&
				!withheldState(found.records).open.has(conflict.entryId)
			);
		} catch {
			return false;
		}
	}

	#createLeftPreview(conflictId: string, entry: SessionEntry): LeftPreview {
		const handle = {};
		this.#leftPreviews.set(handle, { conflictId, entry });
		const { id: _id, parentId: _parent, ...fields } = structuredCloneDeep(entry);
		return { handle, fields };
	}

	#openConflict(conflictId: string): ForkConflictData | undefined {
		const state = this.#conflicts();
		const entryId = state.conflictToEntry.get(conflictId);
		const conflict = entryId === undefined ? undefined : state.open.get(entryId);
		return conflict?.conflictId === conflictId ? conflict : undefined;
	}

	async previewWithheldLeft(conflictId: string): Promise<WithheldPreviewOutcome> {
		const conflict = this.#openConflict(conflictId);
		if (!conflict) return { ok: false, reason: "stale-conflict" };
		const left = await this.#readWithheldLeft(conflict);
		if (this.#conflicts().open.get(conflict.entryId)?.conflictId !== conflictId)
			return { ok: false, reason: "stale-conflict" };
		if (!left) return { ok: false, reason: "source-unavailable" };
		return { ok: true, preview: this.#createLeftPreview(conflictId, left.entry) };
	}

	async resolveWithheldEntry(conflictId: string, choice: ResolveWithheldChoice): Promise<ResolveOutcome> {
		return await this.#withAtomicPersistenceLock<ResolveOutcome>(async () => {
			let outcome: ResolveOutcome = { ok: false, reason: "stale-conflict" };
			let next: SessionEntry | undefined;
			let target: SessionEntry | undefined;
			let decision: SessionEntry | undefined;
			const prepare = async () => {
				const destination = await this.#readWithheldDestination(conflictId);
				if (!destination) return false;
				const conflict = this.#openConflict(conflictId);
				if (!conflict) return false;
				let source: SessionAncestorCondition | undefined;
				if (choice.kind === "take-left") {
					const shown = this.#leftPreviews.get(choice.preview.handle);
					this.#leftPreviews.delete(choice.preview.handle);
					const left = shown?.conflictId === conflictId ? await this.#readWithheldLeft(conflict) : undefined;
					next = left?.entry;
					source = left?.condition;
					if (this.#conflicts().open.get(conflict.entryId)?.conflictId !== conflictId) return false;
					if (!next || !shown) {
						outcome = { ok: false, reason: "source-unavailable" };
						return false;
					}
					if (!jsonDeepEquals(next, shown.entry)) {
						outcome = {
							ok: false,
							reason: "preview-changed",
							preview: this.#createLeftPreview(conflictId, next),
						};
						return false;
					}
				}
				target = this.#index.get(conflict.entryId);
				if (!target || this.#conflicts().open.get(conflict.entryId)?.conflictId !== conflictId) return false;
				return destination === true ? true : { destination, source };
			};
			try {
				await this.#appendEntriesAtomicallyLocked(() => {
					if (!target || this.#conflicts().open.get(target.id)?.conflictId !== conflictId) return;
					if (choice.kind === "replace") {
						next = {
							id: target.id,
							parentId: target.parentId,
							timestamp: target.timestamp,
							activeLeafId: target.activeLeafId,
							type: "custom_message",
							customType: "withheld_replacement",
							content: choice.text,
							display: true,
						};
					} else if (choice.kind === "retire") {
						next = {
							id: target.id,
							parentId: target.parentId,
							timestamp: target.timestamp,
							activeLeafId: target.activeLeafId,
							type: "custom",
							customType: "withheld_retired",
						};
					}
					const data = { conflictId, entryId: target.id, choice: choice.kind };
					if (next) {
						const { id: _id, parentId: _parent, ...fields } = next;
						decision = this.#decisionRecord(FORK_CONFLICT_RESOLVED_CUSTOM_TYPE, { ...data, fields });
					} else {
						decision = this.#decisionRecord(FORK_CONFLICT_RESOLVED_CUSTOM_TYPE, data);
					}
					this.#uncommittedResolutions.add(decision);
					this.#recordEntry(decision);
				}, prepare);
			} catch (error) {
				if (!(error instanceof WithheldDestinationChangedError)) throw error;
				await this.#readWithheldDestination();
				const conflict = this.#openConflict(conflictId);
				if (choice.kind === "take-left" && conflict) {
					const left = await this.#readWithheldLeft(conflict);
					if (!left) return { ok: false, reason: "source-unavailable" };
					if (next && !jsonDeepEquals(next, left.entry)) {
						return {
							ok: false,
							reason: "preview-changed",
							preview: this.#createLeftPreview(conflictId, left.entry),
						};
					}
				}
				return { ok: false, reason: "stale-conflict" };
			} finally {
				if (decision) this.#uncommittedResolutions.delete(decision);
				this.#withheldView = undefined;
			}
			if (!decision || !target) return outcome;
			let accepted = false;
			withheldState(this.#entries, (_resolution, index) => {
				if (this.#entries[index] === decision) accepted = true;
			});
			if (!accepted) return { ok: false, reason: "stale-conflict" };
			target = this.#index.get(target.id);
			if (!target) return { ok: false, reason: "stale-conflict" };
			const before = new Map<string, ForeignPatchedEntryBefore>();
			this.#rememberForeignPatchTargets([target.id], this.#index, before);
			if (next) {
				hydrateColdEntry(target);
				this.#narrowMergedRecords(target.id);
				takeStoredEntryFields(target, next);
			}
			// The resolution's record holds what the entry now holds.
			this.#rebase([target]);
			this.#disputedValues.delete(conflictId);
			this.#contentRevision++;
			this.#bodyRevision++;
			this.#coldCutStale = true;
			this.#notifyWithheldChange();
			this.#notifyForeignEntryPatches([], before, [target.id]);
			return { ok: true };
		});
	}

	async #readWithheldDestination(conflictId?: string): Promise<boolean | SessionAncestorCondition> {
		const file = this.#sessionFile;
		if (!this.#persist || !file) return true;
		if (!this.#storage.comparesSessionBody) return false;
		if (this.#history) await this.loadHistory();
		const epoch = this.#diskEpoch;
		const snapshot = await readCarriedBody(this.#storage, file);
		if (!snapshot || this.#sessionFile !== file || this.#diskEpoch !== epoch) return false;
		const scan = this.#foreignEntryScan();
		visitEntriesFromChunksSync([Buffer.from(snapshot.body)], scan.visit, scan.options);
		const found = scan.found();
		if (!found || found.kind === "fork") return false;
		await resolveBlobRefsInEntries(found.foreign, this.#blobs);
		if (this.#sessionFile !== file || this.#diskEpoch !== epoch) return false;
		if (this.#adoptForeignEntries(found, snapshot.size)) return false;
		if (
			conflictId &&
			![...withheldState(found.whole?.records ?? []).open.values()].some(record => record.conflictId === conflictId)
		) {
			return false;
		}
		return { path: file, size: snapshot.size, fingerprint: snapshot.fingerprint };
	}

	async #readWithheldLeft(
		conflict: ForkConflictData,
	): Promise<{ entry: SessionEntry; condition: SessionAncestorCondition } | undefined> {
		const file = conflict.journal.path;
		const scan = this.#forkReconcileScan(conflict.journal.sessionId);
		const snapshot = await readCarriedBody(this.#storage, file).catch(() => undefined);
		if (!snapshot) return undefined;
		visitEntriesFromChunksSync([Buffer.from(snapshot.body)], scan.visit, scan.options);
		const found = scan.found();
		if (found?.kind !== "fork") return undefined;
		const index = found.linePositions.indexOf(conflict.linePosition);
		if (found.records[index]?.id !== conflict.entryId) return undefined;
		await resolveBlobRefsInEntries(found.records, this.#blobs);
		const replay = replayWithheld(effectiveValues(found.records));
		if (replay.open.has(conflict.entryId)) return undefined;
		return {
			entry: this.#forkValue(replay.entries[index]!, null),
			condition: { path: file, size: snapshot.size, fingerprint: snapshot.fingerprint },
		};
	}

	#decisionRecord(customType: string, data: unknown): CustomEntry {
		return { type: "custom", customType, data, ...this.#freshEntryFields(), activeLeafId: this.#index.leafId() };
	}

	#stageDecisionRecord(customType: string, data: unknown): void {
		const record = this.#decisionRecord(customType, data);
		this.#index.detachBranchView();
		this.#entries.push(record);
		this.#index.insert(record);
		this.#rewriteRequired = this.#persist;
		this.#coldCutStale = true;
	}

	#tryReleaseWithheld(changed: ReadonlySet<string>, formerlyWithheld: ReadonlyMap<string, SessionEntry>): void {
		for (const id of changed) {
			const previous = formerlyWithheld.get(id);
			if (!previous) continue;
			const conflict = this.#conflicts().open.get(id);
			const disputed = conflict && this.#disputedValues.get(conflict.conflictId);
			const target = this.#index.get(id);
			if (!conflict || !disputed || !this.#forkDebts.includes(disputed.debt) || !target) continue;
			const next = this.#forkValue(target, disputed.debt.mask);
			if (!canReleaseMergedEntry(disputed.base, disputed.left, disputed.right, next, previous)) continue;
			this.#stageDecisionRecord(FORK_CONFLICT_RESOLVED_CUSTOM_TYPE, {
				conflictId: conflict.conflictId,
				entryId: id,
				choice: "release",
			});
			this.#disputedValues.delete(conflict.conflictId);
			this.#contentRevision++;
		}
	}

	#invalidateCompactions(changed: ReadonlySet<string>, crossed: ReadonlySet<string> = new Set()): void {
		const invalid = invalidSummaryIds(this.#entries, { journalLineage: [], pendingInvalid: crossed });
		const recorded = new Set<string>();
		for (const entry of this.#entries) {
			if (
				entry.type === "custom" &&
				entry.customType === COMPACTION_INVALIDATED_CUSTOM_TYPE &&
				isRecord(entry.data) &&
				Array.isArray(entry.data.compactionIds)
			) {
				for (const id of entry.data.compactionIds) if (typeof id === "string") recorded.add(id);
			} else if (entry.type === "compaction" || entry.type === "branch_summary") {
				if (
					crossed.has(entry.id) ||
					(changed.size > 0 && [...coveredEntryIds(this.#entries, entry)].some(id => changed.has(id)))
				) {
					invalid.add(entry.id);
				}
			}
		}
		const compactionIds = [...invalid].filter(id => !recorded.has(id) && this.#index.has(id));
		if (compactionIds.length > 0) {
			this.#stageDecisionRecord(COMPACTION_INVALIDATED_CUSTOM_TYPE, { compactionIds });
			this.#contentRevision++;
		}
	}

	/**
	 * The persistence failure latched for the current session file, or
	 * `undefined`: the one a rejecting flush()/close() throws.
	 */
	getPersistenceFailure(): Error | undefined {
		return this.#diskFailure;
	}

	/**
	 * How many persistence failures this session file has had. The latched error cannot tell a write that did not
	 * land from one that did, as an indeterminate failure stays latched over every refusal after it: a caller reads
	 * this before and after its own write instead, and a count that moved is a write that did not land.
	 */
	getPersistenceFailureCount(): number {
		return this.#diskFailureCount;
	}

	/**
	 * Subscribe to persistence failures so hosts can surface lost-durability state.
	 *
	 * A failure latched before this call — a store that failed on its first write,
	 * before the host wired its observer — is replayed to the new subscriber.
	 * Without the replay the host sees only a dispose rejection it cannot
	 * attribute to persistence (issue #11493).
	 */
	onPersistenceError(cb: (error: Error) => void): () => void {
		this.#persistenceErrorCallbacks.add(cb);
		const latched = this.#diskFailure;
		if (latched) this.#invokePersistenceObserver(cb, latched);
		return () => {
			this.#persistenceErrorCallbacks.delete(cb);
		};
	}

	/**
	 * Report a failed write this manager did not make: a session transition's write to the transcript it left, which a
	 * writer of its own makes ({@link leaveFailureReportsToOwner}). It is logged once and its observers hear it as a
	 * persistence error of that kind; nothing is latched, so this manager's own flush() and close() still report only
	 * its own writes, and nothing retries it.
	 */
	reportPersistenceError(error: LeftTranscriptWriteError): void {
		logger.error("Session persistence error.", {
			sessionFile: error.sessionFile,
			unwritten: error.unwritten,
			error: error.message,
			stack: error.stack,
		});
		this.#notifyPersistenceErrorObservers(error);
	}

	/**
	 * The owner of this writer reports its write failures (see {@link reportPersistenceError}): the writer still
	 * latches and throws them, but logs none itself, so one failure makes one diagnostic.
	 */
	leaveFailureReportsToOwner(): void {
		this.#ownerReportsFailures = true;
	}

	/**
	 * Subscribe to {@link SessionPersistenceNotice}s: this session moved to a new
	 * file and keeps saving there, which the user should hear about but which is
	 * not a failure. Every notice raised before this call is replayed to the new
	 * subscriber, as {@link onPersistenceError} replays a latched failure, so each
	 * subscriber sees each notice once however late it subscribed.
	 */
	/**
	 * Subscribe to the lines a close, a flush or a switch says while it waits for writes to land
	 * ({@link SESSION_WAIT_NOTICE_AFTER_MS}). A mode shows them to the user: the status line in the TUI, stderr in
	 * print and RPC mode. Every line is logged at warning level as well.
	 */
	onWaitNotice(cb: (line: string) => void): () => void {
		this.#waitNoticeCallbacks.add(cb);
		return () => {
			this.#waitNoticeCallbacks.delete(cb);
		};
	}

	/**
	 * Run one store operation outside any bounded call, saying what it waits for from
	 * {@link SESSION_WAIT_NOTICE_AFTER_MS} on, to the user and, unless the store logs that operation's waits
	 * itself ({@link SessionStorage.saysOwnWaits}), to the log. A store that says nothing, a module a deployment
	 * installs or a subclass that adds a wait of its own, is covered from here; one that says its own waits is
	 * not logged twice.
	 */
	async #storeWait<T>(
		operation: SessionStoreWait,
		wait: string,
		path: string | undefined,
		step: () => Promise<T>,
	): Promise<T> {
		const says = sessionWaitSays();
		const started = Date.now();
		const say = () =>
			this.#tellWaiting({
				line: `waiting for ${wait}`,
				wait,
				paths: path === undefined ? [] : [path],
				waitedMs: Date.now() - started,
				operation,
			});
		let again: ReturnType<typeof setInterval> | undefined;
		const first = setTimeout(() => {
			say();
			again = setInterval(say, says.everyMs);
			again.unref();
		}, says.afterMs);
		first.unref();
		try {
			return await step();
		} finally {
			clearTimeout(first);
			if (again) clearInterval(again);
		}
	}

	/**
	 * Say that this session is waiting: to the log, with the wait's name, the path, how long it has waited and how
	 * many paths of the store still hold a write, and to whoever shows the user ({@link onWaitNotice}).
	 *
	 * A wait that says nothing is why the pod hold of 2026-12-29 read as a slow disk: thirteen sessions waited
	 * about 96 minutes and no line of that log names a path, a duration or a session behind it.
	 */
	#tellWaiting(said: {
		line: string;
		wait?: string;
		paths?: readonly string[];
		waitedMs?: number;
		/** The store operation the wait is, when it is one; a store that says its waits logs them itself. */
		operation?: SessionStoreWait;
	}): void {
		const line = said.line;
		// A wait in a store operation the store says itself is in the log already, from the store, which speaks for
		// every caller ({@link SessionStorage.saysOwnWaits}): one wait, one line. The user still hears it from here,
		// since no store line reaches the user.
		if (said.operation === undefined || this.#storage.saysOwnWaits?.[said.operation] !== true) {
			const pending = this.#storage.pendingWritePaths?.() ?? [];
			logger.warn("A session is still waiting for the session store", {
				wait: said.wait ?? SESSION_WAIT.ownWrites,
				path: said.paths?.[0] ?? this.#sessionFile,
				waitedMs: said.waitedMs ?? 0,
				pendingPaths: pending.length,
				pending: pending.slice(0, 5),
				sessionFile: this.#sessionFile,
				session: this.#sessionId,
				said: line,
			});
		}
		for (const cb of this.#waitNoticeCallbacks) {
			try {
				cb(line);
			} catch (error) {
				logger.debug("a session wait notice observer threw", { error: toError(error).message });
			}
		}
	}

	/**
	 * The writes of this session still queued, and where, for the line a waiting call says. The paths are the ones
	 * this manager's own unsettled writes are on, and the file it holds when it has queued writes of its own that
	 * name no other path; a write another writer of a left file began is not counted here, since the store knows
	 * it by its path alone.
	 */
	#pendingNow(): { paths: readonly string[]; writes: number } {
		const paths = new Set<string>(this.#unsettledOwnPaths());
		// The store can name a path this manager never wrote (a subagent's transcript under the session it holds).
		const mine = [this.#closingPath(), ...this.getLeftSessions().map(left => left.file)].filter(
			(file): file is string => file !== undefined,
		);
		for (const path of this.#storage.pendingWritePaths?.() ?? []) {
			if (mine.some(file => path === file || path.startsWith(`${file.slice(0, -".jsonl".length)}/`))) {
				paths.add(path);
			}
		}
		const writes = this.#pendingOwnWrites.size + this.#pendingAppendConfirmations.size;
		if (paths.size === 0) {
			const closing = this.#closingPath();
			if (closing) paths.add(closing);
			for (const { file } of this.getLeftSessions()) paths.add(file);
		}
		return { paths: [...paths], writes };
	}

	onPersistenceNotice(cb: (notice: SessionPersistenceNotice) => void): () => void {
		for (const notice of this.#persistenceNotices) this.#invokePersistenceObserver(cb, notice);
		this.#persistenceNoticeCallbacks.add(cb);
		return () => {
			this.#persistenceNoticeCallbacks.delete(cb);
		};
	}

	/**
	 * The id this session had in `notice.from`, for a notice of a move to a sibling under a new id; `undefined` for
	 * a move that kept the id (a subagent transcript that followed its parent session's move). The sibling's header
	 * does not name the old id as a continuation, so a later resume of the old file does not follow it; this tells an
	 * observer which session the copy carries on.
	 */
	movedOffSessionId(notice: SessionPersistenceNotice): string | undefined {
		return this.#movedOffSessionIds.get(notice);
	}

	/**
	 * Set the session display name.
	 * @param source "user" for explicit renames; "auto" for generated titles.
	 *   Auto titles are ignored once the user has set a name.
	 */
	async setSessionName(name: string, source: SessionTitleSource = "auto", trigger?: string): Promise<boolean> {
		if (this.#released) return false;
		if (this.#titleSource === "user" && source === "auto") return false;

		const title = SessionManager.#cleanTitle(name);
		if (!title) return false;

		const previousTitle = this.#sessionName;
		const timestamp = nowIso();
		this.#sessionName = title;
		this.#titleSource = source;
		if (source === "user") this.#titleRevision++;
		this.#titleUpdatedAt = timestamp;
		this.#header.title = title;
		this.#header.titleSource = source;

		const entry: TitleChangeEntry = {
			type: TITLE_CHANGE_ENTRY_TYPE,
			...this.#freshEntryFields(),
			timestamp,
			title,
			source,
		};
		if (previousTitle) entry.previousTitle = previousTitle;
		if (trigger) entry.trigger = trigger;
		this.#entries.push(entry);
		this.#index.insert(entry);
		this.#notifyEntryAppended(entry);
		await this.#persistTitleChangeEntry(entry);
		// Keep the recent-sessions title index current so welcome-screen lookups
		// never have to content-scan this session's file, with the title that
		// stands after the append (it can take in another writer's rename).
		if (this.#persist && this.#storage instanceof FileSessionStorage) {
			const stands = this.#sessionName ?? title;
			recordMaskedHistory(this, stands, "title", stored => recordSessionTitle(this.#sessionId, stored));
		}

		this.#notifySessionNameListeners();
		return true;
	}

	/**
	 * Rename a session file that is not loaded in this process, e.g. from the
	 * resume picker. Returns the title as stored (the session canonicalizes
	 * it), or null when the rename did not happen; rejects with
	 * `SessionClaimRefusedError`, nothing written, when the database could not
	 * take the claim.
	 *
	 * The cross-process ownership lease is claimed before the transcript is
	 * loaded and held until the write is done. Claiming first is what makes
	 * the rename safe: another process appending between our load and our
	 * write would leave us parenting the title entry to a stale leaf, so the
	 * reopened session followed the older branch and hid the other process's
	 * turn. Holding the lease from before the load keeps the loaded leaf
	 * stable until the title is written.
	 */
	static async renameSessionTitle(
		sessionPath: string,
		title: string,
		options?: { cwd?: string },
	): Promise<string | null> {
		const storage = defaultSessionStorage();
		// The header id is what the lease is keyed on; a null claim means
		// another live process owns the session, so leave it alone. SQL storage
		// answers a claim only once the database has, so wait for that answer
		// before anything is loaded. A backend that claims nothing has no lease to take.
		const sessionId = await readSessionHeaderId(sessionPath, storage);
		if (!sessionId) return null;
		const probe = storage.acquireSessionClaim
			? await storage.acquireSessionClaim(sessionId, sessionPath)
			: storage.claimSession
				? storage.claimSession(sessionId, sessionPath)
				: () => {};
		if (!probe) return null;
		let manager: SessionManager | undefined;
		try {
			manager = await SessionManager.open(sessionPath, undefined, storage, {
				initialCwd: options?.cwd,
				suppressBreadcrumb: true,
				throwIfMissing: true,
			});
			if (manager.getSessionFile() !== sessionPath) return null;
			if (!(await manager.setSessionName(title, "user"))) return null;
			return manager.getSessionName() ?? null;
		} finally {
			try {
				await manager?.close();
			} finally {
				probe();
			}
		}
	}

	/**
	 * Append custom entries to the session `sessionId` journaled at `sessionPath`, through this
	 * manager's storage, when this manager does not write it now: a session a work pool's spawn
	 * records are in, after its owner went on in another one. See {@link appendCustomEntriesToFile}.
	 * Resolves "refused", and writes nothing, once this session stopped under
	 * `OMP_SESSION_EXCLUSIVE=1`: the process ends, and nothing of this session writes after the stop.
	 */
	appendCustomEntriesToSession(
		sessionId: string,
		sessionPath: string,
		entries: ReadonlyArray<{ customType: string; data: unknown }>,
		options?: { holding?: readonly string[] },
	): Promise<CustomEntriesAppend> {
		if (this.#exclusiveStop) return Promise.resolve("refused");
		return SessionManager.appendCustomEntriesToFile(sessionId, sessionPath, entries, this.#storage, options);
	}

	/**
	 * Append custom entries to the session `sessionId` journaled at `sessionPath` in `storage`, a
	 * session no manager of this process writes now. Modelled on {@link renameSessionTitle}: the
	 * ownership lease (when `storage` has one, as the session's own writes take it) is claimed
	 * before the transcript is loaded and held until the entries are written, so they parent to the
	 * session's current leaf.
	 *
	 * Resolves "refused", and writes nothing, when another live process owns the session or the
	 * path now holds another session: the lease refuses a header naming another id, and the loaded
	 * session's id is checked again, for a storage without a lease. Resolves "no-records", and
	 * writes nothing, when `holding` is given and the session holds none of those entries.
	 * Rejects when the file is gone: the open runs with `throwIfMissing`, so no session is made at
	 * the path.
	 *
	 * Until the append settles, a load of the same path in this process waits for it
	 * ({@link #setSessionFile}, {@link open}), so a session that goes back to the file at once (a
	 * quick `/resume` back) loads the entries and parents its next entry to them, instead of
	 * putting them on a side branch.
	 */
	static appendCustomEntriesToFile(
		sessionId: string,
		sessionPath: string,
		entries: ReadonlyArray<{ customType: string; data: unknown }>,
		storage: SessionStorage = defaultSessionStorage(),
		options?: { holding?: readonly string[] },
	): Promise<CustomEntriesAppend> {
		return SessionManager.#appendToFile(sessionId, sessionPath, storage, manager => {
			const holding = options?.holding;
			if (holding && !holding.some(entryId => manager.getEntry(entryId) !== undefined)) return "no-records";
			for (const entry of entries) manager.appendCustomEntry(entry.customType, entry.data);
			return "appended";
		});
	}

	/**
	 * Journal a side request's reported `usage` (a request the session's own stream did not send) in the session
	 * `owner.sessionId` it was admitted in, under the entry it ran from (the session's leaf when that entry is gone):
	 * here, at once, when this manager holds that session; else in the file this manager last left it at, as
	 * {@link appendCustomEntriesToFile} writes. A reply that comes after `/new` or a switch is spend of the session
	 * that asked, which a gate seeded from that session's usage must count; a reopen of the file waits for the write.
	 *
	 * Resolves "refused", and writes nothing, for a session this manager neither holds nor left at a file (an
	 * in-memory one), once this session stopped under `OMP_SESSION_EXCLUSIVE=1`, when another live process owns the
	 * session now, or when the file holds another session.
	 */
	async appendSideCallUsage(
		usage: Pick<ModelUsageEntry, "purpose" | "api" | "provider" | "model" | "usage" | "stopReason" | "errorMessage">,
		owner: { sessionId: string; parentId: string | null },
	): Promise<"appended" | "refused"> {
		const underEntry = (manager: SessionManager) => ({
			sessionId: owner.sessionId,
			parentId: owner.parentId !== null && manager.getEntry(owner.parentId) ? owner.parentId : manager.getLeafId(),
		});
		if (this.#sessionId === owner.sessionId) {
			return this.appendModelUsage(usage, underEntry(this)) === undefined ? "refused" : "appended";
		}
		// By file, as the record is kept (`#recordLeftSession`): the last file this id left at, since a later
		// leave of one id under another file is a record of its own and the write goes to the newest of them.
		let left: { file: string; mark: number } | undefined;
		for (const [file, entry] of this.#leftSessions) {
			if (entry.id !== owner.sessionId) continue;
			if (!left || entry.mark > left.mark) left = { file, mark: entry.mark };
		}
		if (!left || this.#exclusiveStop) return "refused";
		return SessionManager.#appendToFile(owner.sessionId, left.file, this.#storage, manager =>
			manager.appendModelUsage(usage, underEntry(manager)) === undefined ? "refused" : "appended",
		);
	}

	/**
	 * The write {@link appendCustomEntriesToFile} describes, with `write` choosing what to append to the loaded
	 * session: resolves what `write` returns, or "refused" under the lease and id checks that method names. A load of
	 * the same path in this process waits until it settles.
	 */
	static #appendToFile<T extends string>(
		sessionId: string,
		sessionPath: string,
		storage: SessionStorage,
		write: (manager: SessionManager) => T,
	): Promise<T | "refused"> {
		const resolvedPath = path.resolve(sessionPath);
		const append = async (): Promise<T | "refused"> => {
			// The claim and the load both take the key the store keeps the session under (#sessionKey), never another
			// session's absolute key.
			const key = await SessionManager.#sessionKey(sessionPath, storage);
			// As {@link renameSessionTitle}: SQL storage answers a claim only once the database has.
			const release = storage.acquireSessionClaim
				? await storage.acquireSessionClaim(sessionId, key)
				: storage.claimSession
					? storage.claimSession(sessionId, key)
					: () => {};
			if (!release) return "refused";
			let manager: SessionManager | undefined;
			try {
				manager = await SessionManager.#open(
					key,
					undefined,
					storage,
					{ suppressBreadcrumb: true, throwIfMissing: true },
					{ awaitPendingAppends: false },
				);
				if (manager.getSessionId() !== sessionId || manager.getSessionFile() !== key) return "refused";
				const outcome = write(manager);
				await manager.flush();
				return outcome;
			} finally {
				try {
					await manager?.close();
				} finally {
					release();
				}
			}
		};
		// Appends to one path run one after another, and a load of the path waits for them all.
		const appended = (SessionManager.#pendingAppends.get(resolvedPath) ?? Promise.resolve()).then(append);
		const settled = appended.then(
			() => {},
			() => {},
		);
		SessionManager.#pendingAppends.set(resolvedPath, settled);
		void settled.then(() => {
			if (SessionManager.#pendingAppends.get(resolvedPath) === settled)
				SessionManager.#pendingAppends.delete(resolvedPath);
		});
		return appended;
	}

	/** The appends of {@link appendCustomEntriesToFile} not yet settled, by resolved session path. */
	static readonly #pendingAppends = new Map<string, Promise<void>>();

	/**
	 * Journal an idle recap for this session in history.db. Recaps never enter
	 * the session file or LLM context; in-memory sessions are not journaled.
	 * Every other store journals them, `session.storage: sql` as files do: the
	 * archive's recap views and a resumed session's recap line read only this
	 * journal, so a store left out would show no recap at all.
	 */
	recordRecap(recap: string): void {
		if (this.#persist && !(this.#storage instanceof MemorySessionStorage)) {
			recordMaskedHistory(this, recap, "recap", stored => recordSessionRecap(this.#sessionId, this.#cwd, stored));
		}
	}

	/**
	 * Append a foreign (host-authored) entry verbatim, preserving its
	 * `id`/`parentId`. Used by collab guests to mirror the host session.
	 */
	ingestReplicatedEntry(entry: SessionEntry): void {
		this.#recordEntry(entry);
	}

	/**
	 * The live header and entries, for collab replication. Nothing is copied:
	 * the host mutates entries in place on rewrite paths, so callers must not
	 * mutate what this returns and must serialize it synchronously, before any
	 * such rewrite can run. Throws {@link SessionHistoryNotLoadedError} until
	 * {@link loadHistory} has read a session read from its newest compaction on.
	 */
	snapshotForReplication(): { header: SessionHeader; entries: readonly SessionEntry[] } {
		this.#assertHistoryLoaded("snapshot the session for replication");
		return { header: this.#header, entries: this.#projectEntries(this.#entries) };
	}

	/**
	 * Append a message as a child of the current leaf, then advance the leaf.
	 * CompactionSummaryMessage / BranchSummaryMessage are rejected here — they are
	 * top-level entries via appendCompaction()/branchWithSummary().
	 */
	appendMessage(
		message:
			| Message
			| CustomMessage
			| HookMessage
			| BashExecutionMessage
			| PythonExecutionMessage
			| FileMentionMessage,
	): string {
		const entry: SessionMessageEntry = { type: "message", ...this.#freshEntryFields(), message };
		this.#recordEntry(entry);
		markProjectedEntry(message, entry.id);
		return entry.id;
	}

	/**
	 * Append to a non-active branch without changing the current leaf.
	 * Used by work that retains ownership of a branch across tree navigation.
	 *
	 * The entry records the active leaf it interrupted (`activeLeafId`) so a
	 * reload replays the same leaf instead of adopting this off-branch tail.
	 * Pass `preserveActiveLeaf: false` when the caller selects the new entry as
	 * the leaf instead (a re-answered `ask`).
	 */
	appendMessageToBranch(
		message:
			| Message
			| CustomMessage
			| HookMessage
			| BashExecutionMessage
			| PythonExecutionMessage
			| FileMentionMessage,
		parentId: string | null,
		options?: { preserveActiveLeaf?: boolean },
	): string {
		return this.#appendToBranch(message, parentId, options);
	}

	/**
	 * Append a message as a child of `parentId` and keep the current leaf: {@link appendMessageToBranch} without the
	 * option that selects the new entry. A {@link SessionJournalView} has this method and not that one.
	 */
	appendMessageKeepingLeaf(
		message:
			| Message
			| CustomMessage
			| HookMessage
			| BashExecutionMessage
			| PythonExecutionMessage
			| FileMentionMessage,
		parentId: string | null,
	): string {
		return this.#appendToBranch(message, parentId);
	}

	/** The append of {@link appendMessageToBranch} and {@link appendMessageKeepingLeaf}. */
	#appendToBranch(
		message:
			| Message
			| CustomMessage
			| HookMessage
			| BashExecutionMessage
			| PythonExecutionMessage
			| FileMentionMessage,
		parentId: string | null,
		options?: { preserveActiveLeaf?: boolean },
	): string {
		// Before anything of the entry is recorded: the caller may append it again.
		if (parentId !== null && !this.#index.has(parentId)) {
			throw new SessionEntryRefusedError(`Entry ${parentId} not found`);
		}
		const activeLeafId = this.#index.leafId();
		const entry: SessionMessageEntry = {
			type: "message",
			id: generateId(this.#takenIds()),
			parentId,
			timestamp: nowIso(),
			runtime: currentRuntimeIdentity(),
			message,
			...(options?.preserveActiveLeaf === false ? {} : { activeLeafId }),
		};
		// The entry never joins the active branch; keep it out of any branch view
		// already handed out. Recording `activeLeafId` leaves the index's leaf on
		// the active branch, as the in-memory contract requires.
		this.#index.detachBranchView();
		this.#recordEntry(entry);
		if (options?.preserveActiveLeaf === false) this.#branchSelectionVersion++;
		return entry.id;
	}

	/** Record usage on its initiating branch without moving a successor branch or session. */
	appendModelUsage(
		usage: Pick<
			ModelUsageEntry,
			"purpose" | "role" | "api" | "provider" | "model" | "usage" | "stopReason" | "errorMessage" | "cacheRefresh"
		>,
		owner: { sessionId: string; parentId: string | null },
	): string | undefined {
		if (this.#sessionId !== owner.sessionId || (owner.parentId !== null && !this.#index.has(owner.parentId))) {
			return undefined;
		}
		const activeLeafId = this.#index.leafId();
		const entry: ModelUsageEntry = {
			type: "model_usage",
			id: generateId(this.#takenIds()),
			parentId: owner.parentId,
			timestamp: nowIso(),
			runtime: currentRuntimeIdentity(),
			...usage,
			...(activeLeafId !== owner.parentId ? { activeLeafId } : {}),
		};
		this.#recordEntry(entry);
		// Through #setLeaf so an in-flight atomic batch restores this leaf, not the usage entry, on rollback.
		if (activeLeafId !== owner.parentId) this.#setLeaf(activeLeafId);
		return entry.id;
	}

	/** Append a thinking level change as child of current leaf, then advance leaf. Returns entry id. */
	appendThinkingLevelChange(thinkingLevel?: string, configured?: string): string {
		const entry: ThinkingLevelChangeEntry = {
			type: "thinking_level_change",
			...this.#freshEntryFields(),
			thinkingLevel: thinkingLevel ?? null,
			configured: configured ?? null,
		};
		this.#recordEntry(entry);
		return entry.id;
	}

	appendServiceTierChange(serviceTier: ServiceTierByFamily | null): string {
		const entry: ServiceTierChangeEntry = { type: "service_tier_change", ...this.#freshEntryFields(), serviceTier };
		this.#recordEntry(entry);
		return entry.id;
	}

	appendModeChange(mode: string, data?: Record<string, unknown>): string {
		const entry: ModeChangeEntry = { type: "mode_change", ...this.#freshEntryFields(), mode, data };
		this.#recordEntry(entry);
		return entry.id;
	}

	/**
	 * Append a model change as a child of the current leaf, then advance the leaf.
	 * @param model Model in "provider/modelId" format
	 * @param role Optional role (default: "default")
	 * @param resolvedModelIsFallback Whether this transition selected a retry-fallback model
	 */
	appendModelChange(model: string, role?: string, resolvedModelIsFallback = false): string {
		const entry: ModelChangeEntry = {
			type: "model_change",
			...this.#freshEntryFields(),
			model,
			role,
			resolvedModelIsFallback,
		};
		this.#recordEntry(entry);
		return entry.id;
	}

	appendSessionInit(init: {
		systemPrompt: string[];
		task: string;
		tools: string[];
		mountedTools?: string[];
		agent?: string;
		modelRole?: string;
		resolvedModel?: string;
		perCallModel?: boolean;
		perCallModelIdentity?: string;
		perCallThinkingLevel?: ConfiguredThinkingLevel | null;
		retryFallback?: RetryFallbackRole;
		readOnly?: boolean;
		outputSchema?: unknown;
		outputSchemaMode?: StructuredSubagentSchemaMode;
		restrictToolNames?: boolean;
		spawns?: string;
		readSummarize?: boolean;
		advisor?: string;
		compactionThreshold?: { thresholdPercent: number; thresholdTokens: number };
		isolated?: boolean;
		workPoolYieldItems?: WorkPoolYieldItem[];
		spawnSpec?: SubagentSpawnSpec;
		spawnCallId?: string;
		heldChangeBase?: HeldChangeBase;
		livePromptBuild?: LivePromptBuild;
	}): string {
		const entry: SessionInitEntry = { type: "session_init", ...this.#freshEntryFields(), ...init };
		this.#recordEntry(entry);
		return entry.id;
	}

	/**
	 * Append a compaction as a child of the current leaf, then advance the leaf. The entry carries
	 * its resume record, built before any reader sees the entry ({@link #resumeRecordFor}).
	 */
	appendCompaction<T = unknown>(
		summary: string,
		shortSummary: string | undefined,
		firstKeptEntryId: string,
		tokensBefore: number,
		options: {
			details?: T;
			fromExtension?: boolean;
			preserveData?: Record<string, unknown>;
			method?: CompactionMethod;
			providerReplayThroughEntryId?: string;
			tokensAfter?: number;
			expectedContentRevision?: number;
		} = {},
	): string {
		if (options.expectedContentRevision !== undefined) {
			this.#takeInForeignAppends();
			if (options.expectedContentRevision !== this.#contentRevision) throw new CompactionInputsChangedError();
		}
		if (this.#history) {
			const kept = firstKeptEntryId || options.providerReplayThroughEntryId;
			if (kept && !this.#index.has(kept)) this.#fence("compact from an entry before the loaded cut");
			const previous = this.#index.get(this.#history.compactionId);
			if (
				Date.now() < this.#history.record.builtAt ||
				previous?.type !== "compaction" ||
				!readResumeRecord(previous, this.#header.id)
			)
				this.#fence("compact without a usable previous reducer state");
		}
		const entry: CompactionEntry<T> = {
			type: "compaction",
			...this.#freshEntryFields(),
			summary,
			shortSummary,
			firstKeptEntryId,
			tokensBefore,
			tokensAfter: options.tokensAfter,
			method: options.method,
			providerReplayThroughEntryId: options.providerReplayThroughEntryId,
			details: options.details,
			fromExtension: options.fromExtension,
			preserveData: options.preserveData,
		};
		this.#recordSummaryProvenance(entry);
		const resume = this.#resumeRecordFor(entry);
		if (resume) holdResumeRecord(entry, resume);
		this.#recordEntry(entry);
		return entry.id;
	}

	/**
	 * The resume record of `compaction`, about to be appended at the leaf ({@link buildResumeRecord}), for the session
	 * the header names: each entry it copies as this manager writes the entry's line, with its patches, and as its
	 * public reads give the entry ({@link #projectEntries}: an invalid summary as its placeholder), so a resume reads
	 * what a full read gives. Undefined where this manager no longer holds its entries, and where building it fails
	 * (the record passes its size cap, an entry's line cannot be written, an extension's carry rule throws): the
	 * compaction is then written without a record, with a warning naming the cause, and a resume reads the whole
	 * session. A partial manager composes the previous reducer states with the intervening entries; no synthetic pre-cut
	 * core entries are reconstructed.
	 */
	#resumeRecordFor(compaction: CompactionEntry): ResumeRecord | undefined {
		if (this.#released || this.#entriesReleased || this.#conflicts().open.size > 0) return undefined;
		const mask = this.storeMask();
		const epoch = storeMaskEpoch(mask);
		const ruleIdentity = mask?.ruleIdentity ?? "off";
		const entries = this.#projectEntries(this.#entries);
		const projected = entries === this.#entries ? undefined : new Map(entries.map(entry => [entry.id, entry]));
		const branch = this.#index.branchView(false);
		const record = buildResumeRecord({
			sessionId: this.#header.id,
			entries,
			path: projected ? branch.map(entry => projected.get(entry.id) ?? entry) : branch,
			compaction,
			copy: entry => JSON.parse(this.#lineFor(entry, mask)) as SessionEntry,
			held: id => this.#projectedEntry(id),
			// A placeholder's line is not the stored line of the entry it stands for.
			line: id => (projected && projected.get(id) !== this.#index.get(id) ? undefined : this.#storedLines.get(id)),
			holdsEveryEntry: this.#history === undefined,
			invalidSummaries: this.getInvalidCompactionIds(),
			// The stored form is the raw entry's.
			maskChanged: (entry, source) =>
				this.#recordSourceMaskChanged(
					source === "copy" || !projected ? entry : (this.#index.get(entry.id) ?? entry),
					source === "copy",
					mask,
					epoch,
					compaction.id,
				),
			baseProvenanceInvalid: base => {
				if (!this.#journalProvenanceInvalid() && !this.#entryProvenanceInvalid(base)) return false;
				if (this.#history) return this.#omitRestoredProvenance(compaction.id);
				return true;
			},
			storeMaskRules: ruleIdentity,
			maskRulesChanged:
				mask === null
					? undefined
					: stored => stored !== ruleIdentity && this.#rejectMaskedBase("base-rule-changed", compaction.id),
			stateMaskChanged:
				mask === null
					? undefined
					: (id, state) => {
							const reason = resumeStateMaskChange(id, state, mask);
							return reason !== undefined && this.#rejectMaskedBase(reason, compaction.id);
						},
			// The states this build made, from a previous record and the entries after its cut, or from every entry: an
			// entry's encoded text reaches them unmasked. A Hindsight scope the mask holds is stored masked, so resume
			// still finds its state, and so is one a record stored masked before, the base or one this build refused,
			// with any mask or none; any other literal there leaves the compaction without a record.
			recordStateMask: (id, state, refused) => {
				let masked: unknown;
				try {
					masked = maskResumeState(id, state, mask, refused);
				} catch (error) {
					// No key to mask a scope that must stay masked: the record is left out, never written unmasked.
					if (error instanceof MaskedScopeKeyUnavailableError) {
						this.#omitMaskedRecord("masked-scope-key", compaction.id);
					}
					throw error;
				}
				if (masked !== undefined) SessionManager.storeMaskRecordMaskedScopes++;
				return masked;
			},
			recordStateMaskChanged:
				mask === null || mask.empty
					? undefined
					: (id, state) => {
							const reason = resumeBuiltStateMaskChange(id, state, mask);
							return reason !== undefined && this.#omitMaskedRecord(reason, compaction.id);
						},
		});
		if (record) {
			if (this.#journalProvenanceInvalid()) {
				this.#omitRestoredProvenance(compaction.id);
				return undefined;
			}
			const pendingWholeToken = this.#latestPendingWholeWriteOn(this.#journalProvenance);
			if (pendingWholeToken?.bodyEpoch !== undefined && pendingWholeToken.bodyEpoch !== epoch) {
				this.#omitMaskedRecord("written-entry-epoch", compaction.id);
				return undefined;
			}
			this.#recordMaskEpochs.set(compaction, {
				epoch,
				wholeRevision: this.#provenanceWholeRevision,
				...(pendingWholeToken ? { pendingWholeToken } : {}),
			});
		}
		return record;
	}

	/** The entry this manager holds under `id`, as its public reads give it ({@link #projectEntries}). */
	#projectedEntry(id: string): SessionEntry | undefined {
		const entry = this.#index.get(id);
		return entry && this.#projectEntries([entry])[0];
	}

	/**
	 * Append the durable conversation boundary recorded by `/clear`. The
	 * collapsed live transcript and the model-context rebuild start after the
	 * latest one, while the full history stays on disk (the plain
	 * `transcript:true` export walks it unchanged).
	 */
	appendResetBoundary(): string {
		const entry: ResetBoundaryEntry = { type: "reset_boundary", ...this.#freshEntryFields() };
		this.#recordEntry(entry);
		return entry.id;
	}

	appendCustomEntry(customType: string, data?: unknown): string {
		const entry: CustomEntry = { type: "custom", customType, data, ...this.#freshEntryFields() };
		this.#recordEntry(entry);
		return entry.id;
	}

	/**
	 * Rewrite the session file after in-place entry updates such as pruning tool output.
	 * Entry parents must stay the same. Use {@link patchEntries} for changes it can describe, and
	 * {@link updateEntryBody} to register an edit: when another writer changed that entry too, the session goes on in
	 * a sibling of the journal with both.
	 *
	 * An entry edited directly, with no registration, is told by its content against its base: what this session
	 * last loaded, appended, took in or wrote of it. When another writer changed the journal, its change of an entry
	 * this session left as it was is taken in, an edit of an entry the other writer left as it was is written, and an
	 * edit of an entry the other writer changed too is refused: the journal and the session keep the other writer's
	 * value, the rest of the write lands, and this rejects with a {@link SessionEntryEditConflictError} that holds the
	 * refused edits. An edit that gave the entry the other writer's value, as the store writes it (masked when the
	 * store masks), is no conflict: both writers agree, and the journal and the session hold that value.
	 *
	 * After a PostgreSQL lease fence timeout, the next append or a successful write
	 * by another session on the same store retries the rewrite. After other failures,
	 * appends stay incremental until the next full rewrite carries the edits.
	 */
	async rewriteEntries(): Promise<void> {
		const refused = new Map<string, SessionEntry>();
		this.#editConflictSinks.add(refused);
		try {
			await this.#rewriteEditedEntries();
		} catch (error) {
			if (refused.size > 0) throw new SessionEntryEditConflictError(refused, { cause: error });
			throw error;
		} finally {
			this.#editConflictSinks.delete(refused);
		}
		if (refused.size > 0) throw new SessionEntryEditConflictError(refused);
	}

	/**
	 * {@link rewriteEntries} without its rejection for refused edits: with no {@link rewriteEntries} in flight, the
	 * persistence error observers hear of them ({@link #refuseDirectEdit}).
	 */
	async #rewriteEditedEntries(): Promise<void> {
		const revision = ++this.#bodyRevision;
		// An in-place update can change a snapcompact archive inside the objects an entry holds.
		noteArchiveWrite();
		if (!this.#persist || !this.#sessionFile) return;
		// The direct edits this write announces, each with the content it writes: read before anything waits.
		const edits = new Map<SessionEntry, bigint>();
		for (const entry of this.#entries) {
			const digest = this.#directEdit(entry);
			if (digest !== undefined) edits.set(entry, digest);
		}
		// The file is written whole: the entries before the newest compaction's cut are read first.
		if (this.#history) await this.loadHistory();
		// A summary that covers a directly edited entry quoted its old value. The write that lands the edit carries the
		// summary's `compaction_invalidated`, as an edit through updateEntryBody does (design 5.4a, a writer's own inline
		// edit of a covered entry). A refused edit invalidates it too: the summary is regenerated, never trusted.
		if (edits.size > 0) this.#invalidateCompactions(new Set(Array.from(edits.keys(), entry => entry.id)));
		this.#rewriteRequired = true;
		await this.#rewriteAtomically();
		// A body serialized since the edits were announced holds them, and they are the base from now on: each one the
		// session still holds (a refused edit holds the other writer's value, its base already).
		if (this.#publishedBodyRevision < revision) return;
		for (const [entry, digest] of edits) {
			if (!isColdEntry(entry) && entryContentDigest(entry) === digest) this.#entryBases.set(entry, digest);
		}
	}

	/**
	 * Set fields on entries this session holds and persist them as one appended
	 * `entry_patch` record, whose size follows the patched fields rather than
	 * the transcript; whole-file readers replay it on load (`entry-patches.ts`).
	 * Bumps the body revision, as {@link rewriteEntries} does, so observers of
	 * in-place updates (the thread publisher) republish the entries. The record
	 * holds its own copy of each value, and an entry keeps a value it already
	 * holds (an elide pass passes a message's own `content`), so no entry
	 * shares an object with the record.
	 *
	 * When a target's line, as this manager last loaded or wrote it, holds
	 * {@link TRANSCRIPT_READ_CAP} bytes or more (a collab guest cannot fetch
	 * it), the fields are set and the file is rewritten, as
	 * {@link rewriteEntries} does, instead: a record would leave that line whole.
	 *
	 * Rejects before changing anything when a patch names an entry this
	 * session lacks or a field that entry's kind does not have, or when the
	 * record as its line holds it fails the check every reader applies (a
	 * count that is not a finite number writes as `null`): a reader skips such
	 * a record whole, its valid patches with it. A failed write does not
	 * reject: like every append, it reaches the persistence-error observers,
	 * the fields stay set, and the next successful write lands them. Resolves
	 * once pending writes, the record's or the rewrite's included, have settled.
	 */
	async patchEntries(patches: readonly EntryPatch[]): Promise<void> {
		if (patches.length === 0) return;
		const data = toEntryPatchData(patches);
		const changes = patches.map(patch => {
			if (this.isEntryWithheld(patch.entryId)) throw new WithheldEntryWriteError(patch.entryId);
			const target = this.#index.get(patch.entryId);
			if (!target || !entryAcceptsPatch(target, patch)) {
				throw new Error(`Entry patch does not fit session entry ${patch.entryId}`);
			}
			return { target, patch };
		});
		// The record as its line holds it, as deep as a transcript line nests (an elided turn's tool call).
		const written = stringifyDeepJson(data, RECORD_LINE_JSON);
		if (!isEntryPatchData(JSON.parse(written ?? "null"))) {
			throw new Error("Entry patch holds a value its session line cannot hold");
		}
		const before = new Map<string, SessionEntry>();
		const rewrite = patches.some(patch => this.#oversizedLines.has(patch.entryId));
		if (!rewrite) {
			const mask = this.storeMask();
			const epoch = storeMaskEpoch(mask);
			const journalInvalid = this.#journalProvenanceInvalid();
			for (const { target } of changes) {
				const entryInvalid = journalInvalid || this.#entryProvenanceInvalid(target);
				if (this.#patchMasks.has(target)) {
					if (entryInvalid) this.#untrustedEntries.add(target);
					continue;
				}
				let changed = false;
				let restoredProvenance = false;
				if (entryInvalid) {
					// A restored or stale target counts as changed before mutating fields, with masking on or off.
					changed = true;
					restoredProvenance = true;
				} else if (!this.#lineMaskEpochs.has(target) && !this.#recordedHere.has(target)) {
					const start = performance.now();
					try {
						changed = this.#maskChangesEntry(target, mask);
					} finally {
						SessionManager.storeMaskPatchChecks.tests++;
						SessionManager.storeMaskPatchChecks.milliseconds += performance.now() - start;
					}
					if (!changed) {
						this.#lineMaskEpochs.set(target, { epoch, wholeRevision: this.#provenanceWholeRevision });
					}
				}
				this.#patchMasks.set(target, {
					changed,
					...(restoredProvenance ? { restoredProvenance: true } : {}),
					records: [],
				});
			}
		}
		const patchToken = this.#beginPatchWrite(changes.map(change => change.target));
		let writeSucceeded = false;
		try {
			for (const { target, patch } of changes) {
				const prior = this.#forkValue(target, null);
				if (!before.has(target.id)) before.set(target.id, prior);
				this.#registerLocalChange(target.id, prior);
				setPatchedFields(target, patch);
			}
			for (const { target } of changes) noteRegisteredContent(target);
			for (const [id, prior] of before) noteInPlaceWrite(prior, this.#index.get(id)!);
			this.#contentRevision++;
			this.#bodyRevision++;
			this.#invalidateCompactions(new Set(before.keys()));
			// A patch that passes an entry's own `preserveData` back keeps that object, changed in place.
			if (changes.some(({ patch }) => patch.entry?.preserveData !== undefined)) noteArchiveWrite();
			if (!rewrite) {
				const record: CustomEntry = {
					type: "custom",
					customType: ENTRY_PATCH_CUSTOM_TYPE,
					data,
					...this.#freshEntryFields(),
				};
				if (this.#preparedPatches.has(patches)) this.#preparedPatchRecords.add(record);
				for (const { target } of changes) {
					const provenance = this.#patchMasks.get(target)!;
					if (provenance.records.at(-1) !== record) provenance.records.push(record);
				}
				this.#localPatchOrigins.set(
					record,
					new Map([...before.keys()].map(id => [id, this.#localEntryChanges.get(id)!.seq])),
				);
				this.#recordEntry(record);
			}
			try {
				await (rewrite ? this.#rewriteEditedEntries() : this.flush());
				writeSucceeded = this.#diskFailure === undefined;
			} catch (error) {
				this.#noteDiskFailure(error);
			}
		} finally {
			if (patchToken) this.#settlePatchWrite(patchToken, writeSucceeded);
		}
	}

	/**
	 * {@link patchEntries} for patches made from what the entries hold now, which another writer may replace at any
	 * moment: first takes in the entries another writer appended to the session file (as the next append would), then
	 * asks `prepare` for the patches, built from the entries as they now are (`undefined`: none). A record of another
	 * writer taken in before this one is written still wins over it ({@link #trimUnwrittenPatches}). Resolves whether
	 * patches were set.
	 */
	async patchEntriesWith(prepare: () => readonly EntryPatch[] | undefined): Promise<boolean> {
		this.#takeInForeignAppends();
		const prepared = prepare();
		if (!prepared || prepared.length === 0) return false;
		const patches = [...prepared];
		this.#preparedPatches.add(patches);
		try {
			await this.patchEntries(patches);
		} finally {
			this.#preparedPatches.delete(patches);
		}
		return true;
	}

	/**
	 * Takes in, writing nothing, the entries another writer appended to the session file past this manager's frontier,
	 * as the next append does first ({@link #frontierMatchingSessionFile}). Does nothing where that append would wait
	 * or rewrite the file instead: a conflict recovery then takes them in.
	 */
	#takeInForeignAppends(): void {
		const file = this.#sessionFile;
		if (
			!file ||
			this.#sessionFileRelocating ||
			this.#atomicRewriteFenceEpoch === this.#diskEpoch ||
			this.#scopeLoad ||
			(this.#claimRecheck !== undefined && this.#isJournal(this.#claimRecheck, file)) ||
			this.#storage.isLoaded?.(file) === false
		) {
			return;
		}
		this.#frontierMatchingSessionFile();
	}

	/**
	 * Append a custom message entry (for extensions) that participates in LLM context.
	 * @param customType Hook identifier for filtering on reload
	 * @param content Message content (string or TextContent/ImageContent array)
	 * @param display Whether to show in TUI (true = styled display, false = hidden)
	 * @param details Optional extension-specific metadata (not sent to LLM)
	 * @param attribution Who initiated this message for billing/attribution semantics
	 * @param tag Caller correlation id of the input the message came from
	 */
	appendCustomMessageEntry<T = unknown>(
		customType: string | undefined,
		content: string | (TextContent | ImageContent)[] | undefined,
		display: boolean | undefined,
		details?: T,
		attribution: MessageAttribution | undefined = "agent",
		timestamp?: number,
		tag?: string,
		startedTurn?: boolean,
	): string {
		const normalized = normalizeCustomMessagePayload<T>({ customType, content, display, details, attribution });
		const fresh = this.#freshEntryFields();
		const entry: CustomMessageEntry<T> = {
			type: "custom_message",
			customType: normalized.customType,
			content: normalized.content,
			display: normalized.display,
			// Drop AgentSession-internal transient fields before disk persistence.
			details: stripInternalDetailsFields(normalized.details),
			attribution: normalized.attribution,
			...(tag !== undefined && { tag }),
			...(startedTurn ? { startedTurn: true } : {}),
			...fresh,
			// Prefer the initiating message's own timestamp: without it the entry
			// records the emission time, which on rebuild excludes provider
			// preparation / hook time from the prompt→yield anchor.
			timestamp: timestamp !== undefined ? new Date(timestamp).toISOString() : fresh.timestamp,
		};
		this.#recordEntry(entry);
		return entry.id;
	}

	/**
	 * Append `message`, a custom message the agent was sent, as its entry ({@link appendCustomMessageEntry}). The entry
	 * keeps the message's own timestamp: what names a turn by it (the image clamp, the date/cwd reminder) finds, after
	 * a re-read, the same turn the model was sent. `message` is marked as standing for the entry (`projectedEntryId`).
	 */
	appendCustomMessage<T>(message: CustomMessage<T>): string {
		const entryId = this.appendCustomMessageEntry(
			message.customType,
			message.content,
			message.display,
			message.details,
			message.attribution,
			message.timestamp,
		);
		markProjectedEntry(message, entryId);
		return entryId;
	}

	/** Append a TTSR injection entry recording which rules were injected. */
	appendTtsrInjection(ruleNames: string[]): string {
		const entry: TtsrInjectionEntry = {
			type: "ttsr_injection",
			...this.#freshEntryFields(),
			injectedRules: [...ruleNames],
		};
		this.#recordEntry(entry);
		return entry.id;
	}

	/** All unique TTSR rule names injected on the current branch (root → leaf). */
	getInjectedTtsrRules(): string[] {
		return this.readReducer(modelContextReducer, undefined).injectedTtsrRules;
	}

	/** Append a credential pin recording which OAuth account served `provider`. */
	appendCredentialPin(provider: string, hash: string): string {
		const entry: CredentialPinEntry = {
			type: "credential_pin",
			...this.#freshEntryFields(),
			provider,
			hash,
		};
		this.#recordEntry(entry);
		return entry.id;
	}

	/**
	 * Latest credential pin per provider on the current branch (root → leaf),
	 * with the effective last-use time of the pinned account.
	 *
	 * Pins are appended only when the serving account *changes*, so a long
	 * session on one account carries a single old pin entry. Any assistant turn
	 * for the same provider after that pin was necessarily served by the pinned
	 * account, so its timestamp advances `lastUsedAt` — a resume seconds after
	 * the last turn seeds a warm sticky instead of a stale one.
	 */
	getCredentialPins(): Map<string, { hash: string; lastUsedAt: number }> {
		return this.readReducer(branchFactsReducer).credentialPins;
	}

	getLeafId(): string | null {
		return this.#index.leafId();
	}

	/** Changes when the caller selects another branch, not when it appends a row. */
	getBranchSelectionVersion(): number {
		return this.#branchSelectionVersion;
	}

	getLeafEntry(): SessionEntry | undefined {
		const entry = this.#index.leafEntry();
		return entry && this.#projectEntries([entry])[0];
	}

	/**
	 * Whether this manager created its current session file empty in this process (`create`, `createWithSessionId`,
	 * `/new`), has not left it since, and still owns it. A fork (in this process, `--fork`, or the fork a resume of
	 * a moved-away session makes), a copy, a branch, a move, an open (of a file that exists or one that does not), a
	 * switch, a return to a file left earlier, a rollback (`restoreState`) and a lost ownership are not: their tree
	 * can hold subagent transcripts from elsewhere, or spend this process did not see.
	 */
	startedSessionFile(): boolean {
		return (
			this.#sessionFile !== undefined &&
			this.#sessionFile === this.#startedSessionFile &&
			this.#sessionId === this.#startedSessionId
		);
	}

	/**
	 * How many times this manager was rolled back to a captured state ({@link restoreState}). A rollback can drop
	 * entries that billed: a session whose manager rolled back since it was built no longer knows its spend.
	 */
	rollbackCount(): number {
		return this.#rollbacks;
	}

	/**
	 * The most recent model role on the current branch, or undefined when no
	 * model change has been recorded. `skipEphemeral` passes over temporary
	 * switches (retry fallback hops, prewalk, context promotion), returning the
	 * role the session was last assigned.
	 */
	getLastModelChangeRole(options?: { skipEphemeral?: boolean }): string | undefined {
		const facts = this.readReducer(branchFactsReducer);
		return options?.skipEphemeral ? facts.assignedRole : facts.lastModelChangeRole;
	}

	/**
	 * The newest model change on the current branch when it selected a model for
	 * this session only (`temporary`, or a prewalk handoff); undefined when the
	 * newest change assigned a role, was a retry fallback hop, or none was recorded.
	 */
	getSessionLocalModelChange(): ModelChangeEntry | undefined {
		return this.readReducer(branchFactsReducer).sessionLocalModelChange;
	}

	/**
	 * The entry with `id`. Of a session read from its newest compaction on, the fence
	 * ({@link SessionHistoryNotLoadedError}) for an id the session does not hold that the compaction's resume record's
	 * id set may hold, until {@link loadHistory} has read the entries before the cut; undefined for any other.
	 */
	getEntry(id: string): SessionEntry | undefined {
		const entry = this.#index.get(id);
		if (!entry && this.#history?.mayHoldId(id)) this.#fence("read an entry before the newest compaction's cut");
		return entry && this.#projectEntries([entry])[0];
	}

	/** All direct children of an entry. */
	getChildren(parentId: string): SessionEntry[] {
		this.#assertHistoryLoaded("read entry children");
		return this.#projectEntries(this.#index.childrenOf(parentId));
	}

	getLabel(id: string): string | undefined {
		this.#assertHistoryLoaded("read an entry label");
		return this.#index.labelFor(id);
	}

	/**
	 * Set or clear a label on an entry. Pass undefined/empty to clear.
	 */
	appendLabelChange(targetId: string, label: string | undefined): string {
		if (!this.#index.has(targetId)) throw new Error(`Entry ${targetId} not found`);

		const entry: LabelEntry = { type: "label", ...this.#freshEntryFields(), targetId, label };
		this.#recordEntry(entry);
		return entry.id;
	}

	/**
	 * Walk from an entry to root, returning entries in path order. Includes all
	 * entry types; use buildSessionContext() for the resolved LLM messages.
	 */
	getBranch(fromId?: string): SessionEntry[] {
		return this.#projectEntries(this.#index.pathTo(fromId ?? this.#index.leafId()));
	}

	/**
	 * The active-leaf branch (same entries as `getBranch()`) without the
	 * defensive copy. The array is the manager's memo: never mutate it. It is
	 * live — an entry appended to the current leaf is pushed onto it — so use
	 * `getBranch()` when you need a snapshot that survives appends.
	 */
	getBranchView(): readonly SessionEntry[] {
		return this.#projectEntries(this.#index.branchView());
	}

	/**
	 * The active-leaf branch from the cut on: the first entry the model context
	 * keeps of the latest compaction (see `coldCutPathIndex`) to the leaf. Their
	 * bodies stay in memory, except the records no turn reads there (patch
	 * records, `session_exit` records, a user's to-do edit, a to-do HUD choice
	 * or a mode change older than the newest of its kind, a compaction older
	 * than the one the context starts from), so a reader of the recent turns
	 * reads no older body.
	 * The whole branch when the context uses no compaction.
	 * The array is the manager's memo, as `getBranchView()`'s is: never mutate it, and copy it to keep what it holds
	 * across an await. It stays the same array while the branch view, the cut, the compactions the cut comes from and
	 * the body revision hold, and an entry that extends the leaf is pushed onto it in the same step as onto the branch
	 * view. Once any of them changes, a call returns a new array; the one handed out grows only with the branch view it
	 * was taken from, until a call replaces it or that view is dropped.
	 */
	getBranchFromCut(): readonly SessionEntry[] {
		if (this.#history) this.readReducer(modelContextReducer, { model: this.#coldCutModel });
		const raw = this.#index.branchView(false);
		const branch = this.#projectEntries(raw);
		const compactions = readCompactions(branch, this.#coldCutModel);
		const cut = coldCutPathIndex(branch, compactions);
		return branch === raw ? this.#index.branchViewFrom(cut, compactions, this.#bodyRevision) : branch.slice(cut);
	}

	/**
	 * The model the cut of a session read from its newest compaction on was last computed for, which
	 * {@link getBranchFromCut} checks the model context's bound under; a context build for a model of another provider
	 * or API sets it again. Compared by identity.
	 */
	get historyBoundModel(): Model | undefined {
		return this.#coldCutModel;
	}

	/**
	 * What a reader that keeps an answer it derived from the loaded entries compares to see that a read of the branch
	 * from the cut ({@link getBranchFromCut}) would still read what that answer was derived from: the bodies' revision
	 * and the digest of the reducer settings, which that read checks its stored states against.
	 */
	get historyBoundRevision(): string {
		return `${this.#bodyRevision}:${sessionReducersDigest()}`;
	}

	/**
	 * Refuses, as a reducer read does ({@link readReducer}), to read on in a session read from its newest compaction on
	 * once its resume record no longer holds: the carry rules or the clock changed since it was built. A reader that
	 * keeps an answer it derived from the loaded entries, reading no branch for it, checks this each time it uses it.
	 */
	checkResumeRecord(now = Date.now()): void {
		if (!this.#resumeRecordHolds(now)) this.#fence(RESUME_RECORD_CHANGED);
	}

	/** Whether this session's resume record, if it has one, was built under the carry rules in force now and not after `now`. */
	#resumeRecordHolds(now: number): boolean {
		const history = this.#history;
		return (
			!history ||
			(!history.foreignPatchBeforeCut &&
				!this.getInvalidCompactionIds().has(history.compactionId) &&
				history.record.rules === carryRulesDigest() &&
				now >= history.record.builtAt)
		);
	}

	/**
	 * The active-leaf branch as far back as this manager holds its entries, read without the fence: the whole branch
	 * (the entries of `getBranchView()`) once the history is loaded; of a session read from its newest compaction on,
	 * the leaf back to the first entry the open read. That part takes in every entry this process appended, also those
	 * a compaction in this process left before its cut, where `getBranchFromCut()` starts after them. An entry's parent
	 * lies before it in the file, so a branch that holds an entry this manager holds holds it in this part: for a
	 * reader that looks for such an entry, such as the leaf at an earlier moment of this process, with no history read.
	 * Never read it as a whole branch: the entries before the open's cut are not in it. The array is the manager's
	 * memo, live as `getBranchView()`'s is: never mutate it.
	 */
	getLoadedBranch(): readonly SessionEntry[] {
		return this.#projectEntries(this.#index.branchView(false));
	}

	/**
	 * Whether this manager holds the entry `id`, read without the fence: every entry of the session once the history is
	 * loaded; of a session read from its newest compaction on, the entries the open read and those this process appended.
	 * An entry it holds is on the active branch exactly when `getLoadedBranch()` holds it.
	 */
	holdsEntry(id: string): boolean {
		return this.#index.has(id);
	}

	/**
	 * Build the session context (LLM messages), or — with `{ transcript: true }` —
	 * the full-history display transcript, from the current leaf path. Of a
	 * session read from its newest compaction on, a build that needs history
	 * before the open cut throws {@link SessionHistoryNotLoadedError}. Use
	 * {@link withHistory} to load that history and retry. For a request-only
	 * replay policy, pass `measureOnly: true` to leave the agent's cold cut alone.
	 */
	buildSessionContext(options?: SessionContextBuildOptions): SessionContext {
		// Entries the new cut keeps become whole before the build reads them;
		// the ones it leaves behind go cold once the context no longer holds them.
		const boundary = this.#staleColdBoundary(options);
		if (boundary) this.#applyColdBoundary(boundary, "hydrate");
		const buildOptions = {
			resolveFrameData: (data: string) => this.resolveFrameData(data),
			journal: this.getJournal(),
			...options,
			invalidCompactionIds: this.getInvalidCompactionIds(),
		};
		const entries = options?.transcript ? this.#projectEntries(this.#entries) : undefined;
		const context = entries
			? buildSessionContext(entries, this.#index.leafId(), undefined, {
					...buildOptions,
					fence: this.#index.fence(),
				})
			: this.readReducer(modelContextReducer, buildOptions);
		if (boundary) {
			// Applied: a hydration or a build that throws leaves the cut stale, so
			// the next build applies it again instead of reading the entries it
			// keeps through their accessors.
			this.#coldCutStale = false;
			if (this.#coldStoreTakesRecords()) this.#applyColdBoundary(boundary, "convert");
		}
		return context;
	}

	/**
	 * The display transcript (`buildSessionContext({ transcript: true })`) of
	 * the active branch from its newest compaction on. The full transcript ends
	 * with these same messages, since that compaction renders as its summary
	 * there too, so a reader of the last turns (the retry check of an idle
	 * session) gets them without reading an entry before the compaction.
	 */
	buildTranscriptSinceCompaction(): SessionContext["messages"] {
		const branch = this.#projectEntries(this.#index.branchView(false));
		const start = branch.findLastIndex(entry => entry.type === "compaction");
		if (start < 0) return this.buildSessionContext({ transcript: true }).messages;
		return buildSessionContext(branch.slice(start), this.#index.leafId(), undefined, {
			transcript: true,
			resolveFrameData: data => this.resolveFrameData(data),
		}).messages;
	}

	/** Prompt blocks for a snapcompact archive, budgeted and resolved as {@link buildSessionContext} attaches them. */
	snapcompactHistoryBlocks(archive: snapcompact.Archive): (TextContent | ImageContent)[] {
		const resolveFrameData = (data: string) => this.resolveFrameData(data);
		return snapcompact.historyBlocks(archive, snapcompactHistoryBlockOptions(archive, { resolveFrameData }));
	}

	/** A snapcompact frame's payload, read from the blob store when persistence externalized it. */
	resolveFrameData(data: string): snapcompact.LazyFrameData | undefined {
		return lazyImageDataSync(this.#blobs, data);
	}

	/** Strip stale OpenAI Responses replay metadata from loaded assistant entries. */
	sanitizeLoadedOpenAIResponsesReplayMetadata(): boolean {
		let changed = false;
		// A cold entry was sanitized when it was loaded, before it went cold.
		for (const entry of this.#entries) {
			if (!isColdEntry(entry) && SessionManager.#sanitizeLoadedEntry(entry)) changed = true;
		}
		if (changed) this.#bodyRevision++;
		return changed;
	}

	/** {@link sanitizeLoadedOpenAIResponsesReplayMetadata} for one entry; whether it changed. */
	static #sanitizeLoadedEntry(entry: SessionEntry): boolean {
		if (entry.type !== "message" || entry.message.role !== "assistant") return false;
		const sanitized = sanitizeRehydratedOpenAIResponsesAssistantMessage(entry.message);
		if (sanitized === entry.message) return false;
		entry.message = sanitized;
		return true;
	}

	getHeader(): SessionHeader | null {
		return this.#header;
	}

	async stopRequestCapture(
		sessionId: string,
		reason: NonNullable<SessionHeader["requestCaptureStop"]>,
	): Promise<void> {
		if (this.#header.id !== sessionId || this.#header.requestCaptureStop) return;
		this.#header.requestCaptureStop = reason;
		if (!this.#persist || !this.#sessionFile || !this.#shouldHaveSessionFile()) return;
		this.#rewriteRequired = true;
		await this.#rewriteAtomically();
	}

	holdsRequestCaptureLease(sessionId: string): boolean {
		const claim = this.#sessionClaim;
		if (this.#sessionId !== sessionId || claim?.sessionId !== sessionId || !claim.release) return false;
		if (this.#storage instanceof FileSessionStorage) {
			return (
				this.#sessionFile !== undefined &&
				this.#storage.hasVerifiedCaptureWriter(sessionId, this.#sessionFile, claim.release)
			);
		}
		return !this.#storage.sessionClaimLost?.(this.#leaseId());
	}

	async pinRequestCaptureDestination(sessionId: string, destination: string): Promise<boolean> {
		if (this.#sessionId !== sessionId || !this.holdsRequestCaptureLease(sessionId)) return false;
		if (this.#header.requestCaptureDestination) return this.#header.requestCaptureDestination === destination;
		this.#header.requestCaptureDestination = destination;
		if (this.#shouldHaveSessionFile()) {
			this.#rewriteRequired = true;
			await this.#rewriteAtomically();
		}
		return this.holdsRequestCaptureLease(sessionId);
	}

	static getInheritedProviderPromptCacheKey(header: SessionHeader | undefined): string | undefined {
		return header?.taskPromptCacheKey !== undefined ? undefined : (header?.providerPromptCacheKey ?? header?.id);
	}

	/** Seed automatic affinity without turning a legacy fork identity into an explicit override. */
	async setTaskPromptCacheKey(key: string): Promise<void> {
		if (this.#header.taskPromptCacheKey === key && this.#header.providerPromptCacheKey === undefined) return;
		this.#header.taskPromptCacheKey = key;
		this.#header.providerPromptCacheKey = undefined;
		if (!this.#persist || !this.#sessionFile || !this.#shouldHaveSessionFile()) return;
		if (this.#queuedHeaderRewrite()) return;
		this.#rewriteRequired = true;
		await this.#rewriteAtomically();
	}

	/**
	 * Stash the parent-derived sibling family candidate without touching the
	 * header. Unlike {@link setTaskPromptCacheKey} this is neither persisted nor
	 * carried into forks, moves, or new-session resets, so a fresh identity
	 * starts without it while the per-request policy gate still decides whether
	 * this session's requests consume it.
	 */
	setTaskSiblingCandidate(key: string): void {
		this.#taskSiblingCandidate = key;
	}

	/** Stashed sibling family candidate; consumed only when the request model opts in. */
	getTaskSiblingCandidate(): string | undefined {
		return this.#taskSiblingCandidate;
	}

	/** Drop the stash: a committed switch to a different session adopts that session's identity. */
	clearTaskSiblingCandidate(): void {
		this.#taskSiblingCandidate = undefined;
	}

	/** Whether the session holds any entry, the ones a resume from its newest compaction on left unread included. */
	hasEntries(): boolean {
		return this.#entries.length > 0 || this.#history !== undefined;
	}

	/**
	 * All session entries (excludes header). Returns a shallow copy. Of a session read from its newest compaction on,
	 * the fence ({@link SessionHistoryNotLoadedError}) until {@link loadHistory} has read the entries before the cut.
	 */
	getEntries(): SessionEntry[] {
		this.#assertHistoryLoaded("list every entry");
		return [...this.#projectEntries(this.#entries)];
	}

	/** How much of the session lives in its cold entry store; for diagnostics and tests. */
	coldStoreStats(): ColdStoreStats {
		let coldEntries = 0;
		for (const entry of this.#entries) if (isColdEntry(entry)) coldEntries++;
		const store = this.#coldStore;
		return {
			coldEntries,
			storeBytes: store?.bytes ?? 0,
			materializations: store?.materializations ?? 0,
			hydrations: store?.hydrations ?? 0,
			storeInMemory: store?.inMemory ?? false,
			compressedBytes: store?.compressedBytes ?? 0,
		};
	}

	/**
	 * Change nested values of the entry `id` in place: a cold entry's values
	 * read back frozen, so it is made whole first, `update` runs on it, and it
	 * goes back to the store with its new body. Persist with
	 * {@link rewriteEntries} afterwards, as for any in-place update.
	 */
	updateEntryBody<T>(id: string, update: (entry: SessionEntry) => T): T {
		const entry = this.#index.get(id);
		if (!entry) throw new Error(`Entry ${id} not found`);
		if (this.isEntryWithheld(id)) {
			update(this.#projectEntries([entry])[0]!);
			throw new WithheldEntryWriteError(id);
		}
		const wasCold = hydrateColdEntry(entry);
		const before = this.#forkValue(entry, null);
		this.#registerLocalChange(id, before);
		this.#bodyRevision++;
		this.#contentRevision++;
		if (this.#persist) this.#pendingInlineEdits.set(entry, this.#bodyRevision);
		try {
			return update(entry);
		} finally {
			noteInPlaceWrite(before, entry);
			if (entry.type === "compaction") noteArchiveWrite();
			this.#invalidateCompactions(new Set([id]));
			if (wasCold) convertToColdEntry(entry, () => this.#openColdStore());
			noteRegisteredContent(entry);
		}
	}

	/**
	 * Put back in the store, with the values they hold now, the entries before
	 * the cut (or off the current path) that a write made whole. A write to a
	 * field of a cold entry makes it whole: a prune pass blanking a result
	 * before the cut, or a failed persist restoring the previous values; this
	 * returns the entry to the store, to its former record when the values are
	 * unchanged.
	 */
	recoolEntries(): void {
		if (!this.#coldStoreEnabled || !this.#coldStoreTakesRecords()) return;
		// A session read from its newest compaction on holds no entry before the cut for a write to have made whole.
		if (this.#history) return;
		this.#applyColdBoundary(coldBoundary(this.#entries, this.#index.branchView(), this.#coldCutModel), "convert");
	}

	/** {@link conversationTip} of the session at its active leaf. */
	getConversationTip(): SessionEntry | undefined {
		return this.readReducer(sessionFactsReducer).conversationTip;
	}

	/** {@link TodoHudReading} of `phases` at the active leaf, from the to-do reducer's stored state and the tail. */
	getTodoHud(phases: readonly TodoPhase[]): TodoHudReading {
		const { snapshot, hud } = this.readReducer(todoReducer, phases);
		return { snapshot, hud };
	}

	/**
	 * The session as a tree. A well-formed session has exactly one root; orphaned
	 * entries (broken parent chain) are returned as roots too. Of a session read
	 * from its newest compaction on, the fence ({@link SessionHistoryNotLoadedError})
	 * until {@link loadHistory} has read the entries before the cut.
	 */
	getTree(): SessionTreeNode[] {
		this.#assertHistoryLoaded("build the session tree");
		return this.#index.tree(this.#projectEntries(this.#entries));
	}

	/**
	 * Move the leaf to an earlier entry so the next append forms a new branch.
	 * Existing entries are never modified or deleted.
	 */
	branch(branchFromId: string): void {
		if (!this.#index.has(branchFromId)) throw new Error(`Entry ${branchFromId} not found`);
		if (this.#index.leafId() !== branchFromId) this.#branchSelectionVersion++;
		this.#setLeaf(branchFromId);
	}

	/** Reset the leaf to null so the next append creates a new root entry. */
	resetLeaf(): void {
		if (this.#index.leafId() !== null) this.#branchSelectionVersion++;
		this.#setLeaf(null);
	}

	/**
	 * Durably move the active branch past a discarded entry.
	 *
	 * The loader reconstructs the active branch from the last physical journal
	 * entry, so changing the in-memory leaf alone is lost on reload. A
	 * metadata-only branch marker under the discarded entry's parent moves the
	 * leaf, followed by fresh copies ({@link appendEntryCopies}) of `rowsAfter`,
	 * the rows the active branch held after the entry that the branch keeps, or,
	 * without them, of the entry's children when they are all
	 * `service_tier_change` entries; any other subtree stays off-branch as it is.
	 * The discard only appends, so it survives a restart while full rewrites fail.
	 *
	 * The discarded entry stays in the journal off-branch, so a discarded
	 * assistant turn keeps its billed usage: session totals and `omp stats`
	 * count every entry. Its line on disk is the one written when it was
	 * appended, so the marker also records the turn's `errorMessage`: a retry
	 * cap sets it on the in-memory message after that append. A caller that
	 * keeps every part of the turn off the branch (a refused reply's text)
	 * passes `recordErrorMessage: false`.
	 */
	async discardEntryDurably(
		entryId: string,
		rowsAfter: readonly SessionEntry[] = [],
		options: { recordErrorMessage?: boolean } = {},
	): Promise<void> {
		const entry = this.#index.get(entryId);
		if (!entry) return;
		const children = this.#index.childrenOf(entryId);
		const errorMessage =
			options.recordErrorMessage !== false && entry.type === "message" && entry.message.role === "assistant"
				? entry.message.errorMessage
				: undefined;
		this.branchWithSummary(entry.parentId, "", {
			kind: DISCARDED_ENTRY_BRANCH_MARKER,
			discardedEntryId: entryId,
			...(errorMessage === undefined ? {} : { errorMessage }),
		});
		if (rowsAfter.length > 0) {
			this.appendEntryCopies(rowsAfter);
		} else if (children.every((child): child is ServiceTierChangeEntry => child.type === "service_tier_change")) {
			for (const child of children) this.appendServiceTierChange(child.serviceTier);
		}
		await this.flush();
	}

	/**
	 * Appends a copy of each of `entries` to the current leaf, in order, and advances the leaf: a fresh id,
	 * parent and runtime, every other field (the timestamp included) as the original has it. Keeps entries
	 * on the branch when the leaf moves back past an entry before them (a dropped turn), which a reload
	 * would otherwise leave off the branch it builds. A copy that names another entry names what the branch
	 * holds after the copy: a copied label whose target is copied too marks that target's copy, and a copied
	 * compaction keeps the region it kept (`compactionKeptStart`). Its `firstKeptEntryId` names the copy of a
	 * copied entry, and the first copy in place of an entry left off the branch (the dropped turn); its
	 * `providerReplayThroughEntryId` names the copy of a copied entry, and the entry the copies follow in
	 * place of one left off the branch, and it goes without its resume record. `copyOf` names the original
	 * entry, even for a copy of a copy. Usage stays intact for branch readers; journal-wide totals count the
	 * first row for each origin.
	 */
	appendEntryCopies(entries: readonly SessionEntry[]): void {
		const leafBefore = this.#index.leafId();
		let branchIds: Set<string> | undefined;
		const leftOff = (id: string): boolean =>
			!(branchIds ??= new Set(this.#index.pathTo(leafBefore).map(entry => entry.id))).has(id);
		const copyIds = new Map<string, string>();
		let firstCopyId: string | undefined;
		for (const entry of entries) {
			const { id, parentId, runtime } = this.#freshEntryFields();
			copyIds.set(entry.id, id);
			firstCopyId ??= id;
			const copy = { ...entry, id, parentId, runtime, copyOf: entry.copyOf ?? entry.id };
			if (copy.type === "label") copy.targetId = copyIds.get(copy.targetId) ?? copy.targetId;
			if (copy.type === "compaction") {
				const keptId = copy.firstKeptEntryId;
				if (keptId !== "" && leftOff(keptId)) copy.firstKeptEntryId = copyIds.get(keptId) ?? firstCopyId;
				const throughId = copy.providerReplayThroughEntryId;
				if (throughId && leftOff(throughId)) {
					copy.providerReplayThroughEntryId = copyIds.get(throughId) ?? leafBefore ?? undefined;
				}
				// The original's resume record names its own cut and was folded on its own branch, which a copy whose
				// kept entry is left off does not hold: the copy goes without it, as a fork's copy does.
				dropResumeRecord(copy);
			}
			this.#recordEntry(copy);
		}
	}

	/** Like branch(), but also records a branch_summary of the abandoned path. */
	branchWithSummary(
		branchFromId: string | null,
		summary: string,
		details?: unknown,
		fromExtension?: boolean,
		coveredEntryIds?: readonly string[],
	): string {
		if (branchFromId !== null && !this.#index.has(branchFromId)) throw new Error(`Entry ${branchFromId} not found`);

		if (this.#index.leafId() !== branchFromId) this.#branchSelectionVersion++;
		this.#setLeaf(branchFromId);
		const entry: BranchSummaryEntry = {
			type: "branch_summary",
			id: generateId(this.#takenIds()),
			parentId: branchFromId,
			timestamp: nowIso(),
			runtime: currentRuntimeIdentity(),
			fromId: branchFromId ?? "root",
			summary,
			details,
			fromExtension,
		};
		this.#recordSummaryProvenance(entry, coveredEntryIds);
		this.#recordEntry(entry);
		return entry.id;
	}

	/**
	 * Create a new session file containing only the path from root to `leafId`.
	 * Label entries and pending Hindsight records are left out, and the labels of kept
	 * entries re-created after the last one under new ids; an entry that followed a
	 * left-out entry hangs from that entry's parent, so every kept entry points at one
	 * the copy holds ({@link newestCopiedEntryId} names the newest entry kept under its
	 * own id). The retain position of each Hindsight scope is carried after the path, as
	 * the labels are, and so is a window the bank refused that the path holds part of:
	 * the pending records stay with the parent, and their positions are carried.
	 * With `copyArtifacts`, the source artifact directory is copied in the background;
	 * the new artifact manager waits for it before allocating ids or resolving
	 * `artifact://`, so kept references stay valid and new ids cannot collide.
	 * Returns the new file path, or undefined when not persisting.
	 *
	 * Callers `flush()` first. On a store that defers sync publishes, the
	 * branch's publish supersedes a still-unconfirmed publish of the source,
	 * so entries the source had not yet published reach only the branch.
	 * While entries of the source wait for a key-indexed store to load its
	 * file ({@link #scopeLoad}), it throws and changes nothing: the load's
	 * failure when that load failed, else an error that asks for the flush.
	 */
	createBranchedSession(leafId: string, options?: { copyArtifacts?: boolean }): string | undefined {
		this.#assertHistoryLoaded("copy a branch to a new session");
		this.#dropStartedSessionFile();
		const sourceSessionFile = this.#sessionFile;
		const sourceEntries = this.#entries.filter(entry => !this.#uncommittedResolutions.has(entry));
		const invalid = this.getInvalidCompactionIds();
		// Entries the source file waits for the store to load it to write would land in the branch once that load
		// does: refuse while they wait, as flush() rejects. Callers flush() first, which waits for the load. So do
		// entries that wait for the check the claim owes a read adopted with no claim held, whose read again would
		// put the source back in place of the branch.
		if (this.#persist && this.#hasUnsavedEntries()) {
			const failed = this.#failedScopeLoad;
			if (failed && this.#entriesWaitOnFailedLoad()) throw failed.error;
			if (this.#scopeLoad) {
				throw new Error(
					`Cannot branch session "${sourceSessionFile}" yet: its entries wait for the store to load it. Flush it first.`,
				);
			}
			if (this.#claimRecheckWait) {
				throw new Error(
					`Cannot branch session "${sourceSessionFile}" yet: its entries wait for the check of what the store holds. Flush it first.`,
				);
			}
		}
		const branchPath = this.#index.pathTo(leafId);
		if (branchPath.length === 0) throw new Error(`Entry ${leafId} not found`);

		// Drop label entries and pending Hindsight records from the path; recreate the labels
		// fresh from the resolved map, and carryRetainPosition writes the records' positions
		// below. An entry after a dropped entry takes that entry's own (kept) parent.
		// Every kept entry lies on the forked path, so a late-usage or off-branch leaf
		// marker no longer applies.
		const entriesToKeep: SessionEntry[] = [];
		const droppedEntryParents = new Map<string, string | null>();
		for (const entry of branchPath) {
			const parentId =
				entry.parentId !== null && droppedEntryParents.has(entry.parentId)
					? (droppedEntryParents.get(entry.parentId) ?? null)
					: entry.parentId;
			if (
				isLeftOutOfBranchCopy(entry) ||
				isWithheldDecision(entry) ||
				(entry.type === "custom" && entry.customType === COMPACTION_INVALIDATED_CUSTOM_TYPE)
			) {
				droppedEntryParents.set(entry.id, parentId);
				continue;
			}
			const reparented = parentId !== entry.parentId;
			// A compaction's resume record covers every branch of the source, which the copy leaves: it goes without it.
			const dropsRecord = entry.type === "compaction" && Object.hasOwn(entry, "resume");
			if (!reparented && entry.activeLeafId === undefined && !dropsRecord) {
				entriesToKeep.push(entry);
				continue;
			}
			const overrides: {
				parentId?: string | null;
				activeLeafId?: undefined;
				resume?: undefined;
				resumeMaskPolicy?: ResumeMaskPolicy;
			} = {};
			if (reparented) overrides.parentId = parentId;
			if (entry.activeLeafId !== undefined) overrides.activeLeafId = undefined;
			if (dropsRecord && entry.type === "compaction") {
				overrides.resume = undefined;
				// Its masking stays: the copy keeps what the record stored masked ({@link keptResumeMaskPolicy}).
				const policy = keptResumeMaskPolicy(entry.resume, entry.resumeMaskPolicy);
				if (policy) overrides.resumeMaskPolicy = policy;
			}
			// A cold entry is copied as a new cold entry over the same record; a whole one as a shallow copy.
			entriesToKeep.push(isColdEntry(entry) ? copyColdEntry(entry, overrides) : { ...entry, ...overrides });
		}
		const keptIds = new Set(entriesToKeep.map(entry => entry.id));
		const labelsToCarry: Array<{ targetId: string; label: string }> = [];
		for (const [targetId, label] of this.#index.labelsInEffect()) {
			if (keptIds.has(targetId)) labelsToCarry.push({ targetId, label });
		}

		const timestamp = nowIso();
		const newSessionId = mintSessionId();
		this.#reconcileSessionDirForFallback();
		const newSessionFile = path.join(this.#sessionDir, `${fileSafeTimestamp(timestamp)}_${newSessionId}.jsonl`);
		const header: SessionHeader = {
			type: "session",
			version: CURRENT_SESSION_VERSION,
			id: newSessionId,
			timestamp,
			cwd: this.#cwd,
			title: this.#sessionName,
			titleSource: this.#titleSource,
			parentSession: this.#persist ? sourceSessionFile : undefined,
			summaryJournalLineage: this.#summaryLineage(),
			additionalDirectories: this.#additionalDirectories.length > 0 ? [...this.#additionalDirectories] : undefined,
		};
		const branchEntries = this.#copyBranchDecisions(sourceEntries, entriesToKeep, keptIds);
		this.#excludeFromForkDebts(sourceEntries.filter(entry => !keptIds.has(entry.id)).map(entry => entry.id));

		const labels: LabelEntry[] = [];
		let parentId = entriesToKeep[entriesToKeep.length - 1]?.id ?? null;
		for (const carried of labelsToCarry) {
			const labelEntry: LabelEntry = {
				type: "label",
				id: generateId(new Set([...keptIds, ...labels.map(entry => entry.id)])),
				parentId,
				timestamp: nowIso(),
				runtime: currentRuntimeIdentity(),
				targetId: carried.targetId,
				label: carried.label,
			};
			labels.push(labelEntry);
			parentId = labelEntry.id;
		}

		this.#header = header;
		this.#entries = [...branchEntries, ...labels];
		this.#rebase(this.#entries);
		this.#contentRevision++;
		this.#recordLeftSession(this.#sessionId, sourceSessionFile);
		// Its callers flush first, which stores a title the source owes; the copy gets none of it.
		this.#settleOwedTitle();
		this.#sessionId = newSessionId;
		this.#taskSiblingCandidate = undefined;
		this.#sessionName = header.title;
		this.#titleSource = header.titleSource;
		this.#titleUpdatedAt = timestamp;
		this.#hasTitleSlot = true;
		this.#reindexEntries();
		this.#resetJournalProvenance();
		// The branch is another journal that holds entries of this one under the same ids.
		this.#journal = { journalId: this.#sessionId, copiedFrom: this.#journal };
		this.#artifactManager = null;
		this.#artifactManagerSessionFile = null;
		this.#forceFileCreation = this.#persist;
		this.#journalHolder.startSession(this.#persist ? newSessionFile : undefined, newSessionId);
		this.#invalidateCompactions(new Set(), invalid);

		if (!this.#persist) {
			this.#fileIsCurrent = false;
			this.#rewriteRequired = false;
			carryRetainPosition(this, sourceEntries);
			this.#notifySessionFileChanged(sourceSessionFile);
			return undefined;
		}

		if (options?.copyArtifacts && sourceSessionFile) {
			this.#pendingArtifactCopy = {
				sessionFile: newSessionFile,
				done: copySessionArtifacts(sourceSessionFile, newSessionFile, this.#storage),
			};
		}
		this.#expectedDiskSize = null;
		this.#oversizedLines = new Set();
		this.#rewriteSynchronously();
		carryRetainPosition(this, sourceEntries);
		this.#rememberBreadcrumb(this.#cwd, newSessionFile);
		this.#notifySessionFileChanged(sourceSessionFile);
		return newSessionFile;
	}

	#copyBranchDecisions(
		source: readonly SessionEntry[],
		path: readonly SessionEntry[],
		keptIds: Set<string>,
	): SessionEntry[] {
		const byId = new Map(path.map(entry => [entry.id, entry]));
		const entries: SessionEntry[] = [];
		let activeLeafId: string | null = null;
		for (const entry of source) {
			const kept = byId.get(entry.id);
			if (kept) {
				entries.push(kept);
				activeLeafId = kept.id;
				continue;
			}
			if (entry.type !== "custom") continue;
			let data: unknown;
			if (
				entry.customType === FORK_CONFLICT_CUSTOM_TYPE ||
				entry.customType === FORK_CONFLICT_RESOLVED_CUSTOM_TYPE
			) {
				if (
					!(isForkConflictData(entry.data) || isForkConflictResolvedData(entry.data)) ||
					!keptIds.has(entry.data.entryId)
				)
					continue;
				data = entry.data;
			} else if (
				entry.customType === COMPACTION_INVALIDATED_CUSTOM_TYPE &&
				isRecord(entry.data) &&
				Array.isArray(entry.data.compactionIds)
			) {
				const compactionIds = entry.data.compactionIds.filter(id => typeof id === "string" && keptIds.has(id));
				if (compactionIds.length === 0) continue;
				data = { compactionIds };
			} else continue;
			entries.push({ ...entry, data, parentId: activeLeafId, activeLeafId });
			keptIds.add(entry.id);
		}
		return entries;
	}

	/** Resolve the canonical default session directory for a cwd. */
	static getDefaultSessionDir(
		cwd: string,
		agentDir?: string,
		storage: SessionStorage = defaultSessionStorage(),
	): string {
		return computeDefaultSessionDir(cwd, storage, getSessionsDir(agentDir));
	}

	/**
	 * Create a new session.
	 * On a key-indexed store that has not loaded the new session file, its key starts loading now, and its
	 * synchronous writes wait for that load ({@link loadSessionScope}).
	 * @param cwd Working directory (stored in the session header)
	 * @param sessionDir Optional session directory; defaults to the cwd-derived dir.
	 * @param options New-session options; `sessionId` names the session instead of a minted id, and
	 *   `suppressBreadcrumb` keeps the terminal's last-session record untouched.
	 */
	static create(
		cwd: string,
		sessionDir?: string,
		storage: SessionStorage = defaultSessionStorage(),
		options?: NewSessionOptions & { suppressBreadcrumb?: boolean },
	): SessionManager {
		const dir = sessionDir ?? SessionManager.getDefaultSessionDir(cwd, undefined, storage);
		const manager = new SessionManager(cwd, dir, true, storage);
		manager.#suppressBreadcrumb = options?.suppressBreadcrumb === true;
		manager.#resetToNewSession(options);
		const sessionFile = manager.#sessionFile;
		if (sessionFile && storage.isLoaded?.(sessionFile) === false) manager.#startScopeLoad(sessionFile);
		return manager;
	}

	/**
	 * Create a new session under a launcher-chosen id, reserved for this process. The session claims
	 * the id's ownership lease first, then asks `isHeld` whether a stored session already holds it,
	 * and only then writes its header and records itself as the terminal's last session. So a second
	 * launch under the id, in another live process, finds it taken, and a later one finds it stored.
	 * Writes nothing when another live process owns the id or `isHeld` answers `true`.
	 *
	 * On a storage that confirms claims (`acquireSessionClaim`, SQL storage) the claim is the one the
	 * database confirmed, so two launches on PostgreSQL or MySQL cannot both pass it.
	 *
	 * The header is first published on the condition that its file does not exist yet, so a launch
	 * that drew the same file name (the same id at the same millisecond) loses there instead of
	 * taking the other launch's identical bytes for its own. A store with no ownership lease (a SQL
	 * store built without `claims`) still cannot make the `isHeld` check atomic for two different file
	 * names: there each launch looks again once its own header is durable in the shared store, and
	 * withdraws (deleting what it wrote) when another session is named for the id, so at most one
	 * goes on; two that each see the other both withdraw. A launch that loses either way reports
	 * `owned-elsewhere`: the other launch is creating the session now, so this one must not resume it.
	 */
	static async createWithSessionId(
		cwd: string,
		sessionDir: string | undefined,
		sessionId: string,
		isHeld: () => Promise<boolean>,
	): Promise<SessionIdCreation> {
		const manager = SessionManager.create(cwd, sessionDir, undefined, { sessionId, suppressBreadcrumb: true });
		// SQL storage answers a claim only once the database has; wait for it, as an opened session does.
		const ownedElsewhere = manager.#storage.acquireSessionClaim
			? (await manager.#holdClaim()) !== "held"
			: manager.#sessionOwnedElsewhere();
		if (ownedElsewhere) {
			await manager.close();
			return { status: "owned-elsewhere" };
		}
		if (await isHeld()) {
			await manager.close();
			return { status: "held" };
		}
		const sessionFile = manager.#sessionFile;
		if (sessionFile) {
			const body = manager.#serializeBody();
			try {
				await manager.#storage.writeTextAtomic(sessionFile, Array.from(body.lines).join(""), {
					expectedSize: null,
					spendCost: body.spendCost,
				});
			} catch (error) {
				if (!(error instanceof SessionWriteConflictError)) throw error;
				await manager.close();
				return { status: "owned-elsewhere" };
			}
			manager.#expectedDiskSize = body.bytes;
			manager.#oversizedLines = new Set(body.oversizedLines);
		}
		await manager.ensureOnDisk();
		if (!manager.#storage.claimSession && (await manager.#anotherSessionNamesThisId())) {
			const written = manager.#sessionFile;
			await manager.close();
			if (written) {
				await manager.#storage.deleteSessionWithArtifacts(written);
				// Durable before the refusal, so the launch that goes on never sees this one again.
				await manager.#storage.drain();
			}
			return { status: "owned-elsewhere" };
		}
		manager.#suppressBreadcrumb = false;
		if (manager.#sessionFile) manager.#rememberBreadcrumb(manager.#cwd, manager.#sessionFile);
		return { status: "created", manager };
	}

	/**
	 * Claim this process's ownership of the stored session `sessionId` at `sessionPath` before
	 * opening it, as {@link renameSessionTitle} does, so a caller can refuse a session another
	 * live omp process owns before opening it changes anything. Resolves to the release callback, or
	 * `null` while another live process owns the session. The claim is not a writer's, so the
	 * manager that opens the session takes its own writer claim beside it
	 * ({@link claimOpenedSession}, {@link isOwnedElsewhere}); release this one after that. A storage
	 * that claims nothing answers with a no-op release.
	 *
	 * It waits for a holder as {@link claimOpenedSession} does: SQL storage answers only once the
	 * database has, after waiting up to `waitMs` for the holder's lease to go or expire; file storage
	 * waits only under `OMP_SESSION_EXCLUSIVE=1`, trying the lease again every
	 * {@link OPEN_FILE_CLAIM_RETRY_MS} until `waitMs` runs out. `onWait` hears once that it waits.
	 */
	static async claimStoredSession(
		sessionPath: string,
		sessionId: string,
		options: { waitMs?: number; onWait?: (holder: SessionClaimHolder | undefined) => void } = {},
	): Promise<(() => void) | null> {
		const storage = defaultSessionStorage();
		if (storage.acquireSessionClaim) return await storage.acquireSessionClaim(sessionId, sessionPath, options);
		if (!storage.claimSession) return () => {};
		const deadline = Date.now() + (isSessionExclusive() ? (options.waitMs ?? 0) : 0);
		let waiting = false;
		for (;;) {
			const release = storage.claimSession(sessionId, sessionPath);
			const left = deadline - Date.now();
			if (release || left <= 0) return release;
			if (!waiting) {
				waiting = true;
				options.onWait?.(undefined);
			}
			await Bun.sleep(Math.min(OPEN_FILE_CLAIM_RETRY_MS, left));
		}
	}

	/**
	 * Whether a stored session other than this one holds this session's id, read from the shared
	 * store once this manager's own writes are durable there. A store with an id table reads the
	 * files it names for the id and matches the id each file's header names (a row is a hint, so
	 * each header is read before it counts), with no load of every path; any other store matches
	 * the files named for the id among every path it holds, from a whole load.
	 */
	async #anotherSessionNamesThisId(): Promise<boolean> {
		await this.#storage.drain(this.#sessionFile);
		const own = this.#sessionFile ? path.resolve(this.#sessionFile) : undefined;
		const id = sessionIdRowKey(this.#sessionId);
		const rows = id === undefined ? undefined : await this.#storage.findPathsById?.(id);
		if (rows) {
			for (const row of rows) {
				if (path.resolve(row.path) === own) continue;
				const held = await readSessionHeaderId(row.path, this.#storage);
				if (held !== undefined && sessionIdRowKey(held) === id) return true;
			}
			return false;
		}
		await this.#storage.refresh?.();
		const suffix = `_${this.#sessionId}.jsonl`;
		// Key-indexed stores match only `*`, `*.ext` and exact names, so the id is matched here.
		const files = this.#storage.listAllSync?.() ?? this.#storage.listFilesSync(this.#sessionDir, "*.jsonl");
		return files.some(file => file.endsWith(suffix) && path.resolve(file) !== own);
	}

	/**
	 * Create a fresh empty session file in the default session directory for
	 * `cwd`, writing only the session header. The returned path can be passed to
	 * `setSessionFile` / `AgentSession.switchSession` when a caller explicitly
	 * needs a brand-new persisted session at a cwd-derived path.
	 */
	static createEmptySessionFile(cwd: string, storage: SessionStorage = defaultSessionStorage()): string {
		const sessionDir = SessionManager.getDefaultSessionDir(cwd, undefined, storage);
		const id = mintSessionId();
		const timestamp = nowIso();
		const header: SessionHeader = {
			type: "session",
			version: CURRENT_SESSION_VERSION,
			id,
			timestamp,
			cwd: path.resolve(cwd),
		};
		const file = path.join(sessionDir, `${fileSafeTimestamp(timestamp)}_${id}.jsonl`);
		// No entry yet: the spend it publishes is 0.
		storage.writeTextSync(file, `${serializeTitleSlot({ updatedAt: timestamp })}${JSON.stringify(header)}\n`, {
			spendCost: 0,
		});
		return file;
	}

	/**
	 * Fork a session into the current project directory: copy history from another
	 * session file while creating a fresh session file in this sessionDir.
	 *
	 * `options.sessionFile` pins the new session's file path (default: an
	 * auto-named `<timestamp>_<id>.jsonl` in `sessionDir`). Artifacts are copied
	 * recursively by default; nested agents that deliberately share their parent's
	 * artifact root may disable this with `copyArtifacts: false`.
	 *
	 * `seance` creates a read-only consult fork instead: artifacts stay in the
	 * source (the header's `seanceSource` points lookups at them), inherited
	 * workspace roots are dropped, the source's `session_init` contracts
	 * become inert `source_session_init` custom entries so revival never
	 * mistakes them for the fork's own, and its list candidates
	 * (`model-candidates`) inert `source_model-candidates` entries.
	 *
	 * `storeMasking` is the binding of the session that owns the fork ({@link setStoreMasking}).
	 * The fork is written here, before any session binds the new manager, so it masks by its
	 * owner's `secrets.maskSessionStore` and agent dir; without it, as an unbound manager does.
	 */
	static async forkFrom(
		sourcePath: string,
		cwd: string,
		sessionDir?: string,
		storage: SessionStorage = defaultSessionStorage(),
		options?: {
			copyArtifacts?: boolean;
			suppressBreadcrumb?: boolean;
			sessionFile?: string;
			resetInheritedCost?: boolean;
			repairInterruptedTail?: boolean;
			seance?: boolean;
			/** @internal `false` holds every entry in memory instead of moving older ones to a cold store. */
			coldStore?: boolean;
			storeMasking?: StoreMaskingBinding;
		},
	): Promise<SessionManager> {
		const dir = sessionDir ?? SessionManager.getDefaultSessionDir(cwd, undefined, storage);
		const manager = new SessionManager(cwd, dir, true, storage, options?.coldStore);
		manager.#suppressBreadcrumb = options?.suppressBreadcrumb === true;
		if (options?.storeMasking) manager.setStoreMasking(options.storeMasking);

		// A missing source must fail instead of forking an empty parentless session:
		// the loader swallows ENOENT by default for fresh-session opens, so fork opts out.
		let loaded: LoadedTranscript;
		try {
			loaded = await manager.#loadTranscript(sourcePath, {
				throwIfMissing: true,
				fork: { resetInheritedCost: options?.resetInheritedCost, seance: options?.seance },
				forkFile: options?.sessionFile,
			});
		} catch (err) {
			if (isEnoent(err) || isEnotdir(err)) throw new ForkSourceNotFoundError(sourcePath);
			throw err;
		}

		const sourceHeader = loaded.header;
		manager.#resetToNewSession(
			{
				parentSession: sourceHeader?.id,
				providerPromptCacheKey: SessionManager.getInheritedProviderPromptCacheKey(sourceHeader),
				taskPromptCacheKey: sourceHeader?.taskPromptCacheKey,
			},
			options?.sessionFile,
		);
		// The fork holds the source's entries and, once its artifacts are copied, its subagent transcripts.
		manager.#startedSessionFile = undefined;
		manager.#header.title = sourceHeader?.title;
		manager.#header.titleSource = sourceHeader?.titleSource;
		// The fork is another journal that holds the source's entries under the same ids: its summaries stay valid.
		if (sourceHeader) {
			manager.#header.summaryJournalLineage = summaryJournalLineage(
				sourceHeader.id,
				{},
				sourceHeader.summaryJournalLineage,
			);
		}
		manager.#additionalDirectories = options?.seance
			? []
			: (sourceHeader?.additionalDirectories ?? []).filter(d => d !== path.resolve(cwd));
		manager.#header.additionalDirectories =
			manager.#additionalDirectories.length > 0 ? manager.#additionalDirectories : undefined;
		if (options?.seance) manager.#header.seanceSource = path.resolve(sourcePath);
		manager.#sessionName = manager.#header.title;
		manager.#titleSource = manager.#header.titleSource;
		manager.#titleUpdatedAt = nowIso();
		manager.#hasTitleSlot = true;
		const history = loaded.entries;
		manager.#entries = history;
		manager.#loadRevision++;
		manager.#readRevision++;
		manager.#index = loaded.index;
		manager.#resetColdCut(loaded.coldStore, false);
		// Stripped replay metadata changed loaded entries in place, as a resume counts it.
		if (loaded.sanitized) manager.#bodyRevision++;
		if (options?.repairInterruptedTail) {
			const repairedFrom = history.length;
			SessionManager.#repairForkedInterruptedTail(history, manager.#index.pathTo());
			for (const entry of history.slice(repairedFrom)) manager.#index.insert(entry);
		}
		try {
			await manager.#writeNewSessionFile();
			if (!options?.seance && options?.copyArtifacts !== false) {
				await copySessionArtifacts(sourcePath, manager.#sessionFile!, storage);
			}
		} catch (error) {
			// No caller gets the fork to close, so the store its load opened closes now, not at a collection.
			manager.#releaseColdStore();
			throw error;
		}
		return manager;
	}

	/** An inherited `session_init` entry as an inert custom entry keeping the same tree position. */
	static #neutralizedSessionInit(entry: SessionInitEntry): CustomEntry {
		return {
			type: "custom",
			customType: "source_session_init",
			id: entry.id,
			parentId: entry.parentId,
			timestamp: entry.timestamp,
			data: entry,
		};
	}

	/**
	 * Zero the monetary attribution (cost, credits, premium requests) of one
	 * forked entry: an assistant turn or a completed `task` result, in place.
	 *
	 * A tan fork is a fresh agent that inherits the parent's transcript purely
	 * for context; its spend must reflect only its own work. Session cost is
	 * derived by summing `usage.cost` over the transcript, so without this the
	 * clone's Agent Hub row would open at the parent's entire accumulated cost.
	 * Token counts are left intact — compaction anchors and context math depend
	 * on them — since only billing attribution is inherited, not context size.
	 */
	static #resetInheritedUsageCost(entry: SessionEntry): void {
		resetUsageCost(entryUsage(entry));
		if (entry.type === "message" && entry.message.role === "toolResult" && entry.message.toolName === "task") {
			resetTaskResultBilling(entry.message.details);
		}
	}

	/**
	 * Pair unresolved calls on the fork's active branch with diagnostic results.
	 *
	 * Forks can be taken while the source parent is still running. A result that
	 * arrives later is only present in that parent's history, so the child must
	 * preserve an unknown outcome instead of asserting the tool never ran.
	 *
	 * A source whose process exit follows its last message is no longer running;
	 * it keeps the resume recovery instead: startup warns about the pending
	 * calls, then pairs them with process-exit results and the interrupted-turn
	 * abort record.
	 *
	 * Sibling branches are excluded: only the root-to-active-leaf path is copied.
	 */
	static #repairForkedInterruptedTail(history: SessionEntry[], branch: readonly SessionEntry[]): void {
		const leaf = branch.at(-1);
		if (!leaf || sessionExitFollowsLastMessage(branch)) return;
		const results = createInterruptedToolResults(branch, "fork");
		if (results.length === 0) return;
		const usedIds = new Set(history.map(entry => entry.id));
		let parentId = leaf.id;
		for (const result of results) {
			const id = generateId(usedIds);
			usedIds.add(id);
			const entry: SessionMessageEntry = {
				type: "message",
				id,
				parentId,
				timestamp: nowIso(),
				runtime: currentRuntimeIdentity(),
				message: result,
			};
			history.push(entry);
			parentId = id;
		}
	}

	/**
	 * Open a specific session file.
	 * @param sessionDir Optional dir for /new or /branch; defaults to the file's parent.
	 * @param options.fresh `@internal` Open a newly allocated subagent transcript without reading it or awaiting
	 *   its first write when the store already knows the key is absent. A successful flush confirms the first
	 *   header is stored. Close can publish it if a seal skipped the queued write. A hard kill before the first
	 *   commit can leave no transcript. A resume with `throwIfMissing` uses the normal read.
	 * @param options.initialCwd Cwd to use when the file is empty or missing.
	 * @param options.throwIfMissing Propagate ENOENT instead of creating a new session at a missing path.
	 * @param options.parentSession Parent session file recorded when the file is empty or missing.
	 * @param options.coldStore `@internal` `false` holds every entry in memory instead of moving older ones to a cold store.
	 */
	static async open(
		filePath: string,
		sessionDir?: string,
		storage: SessionStorage = defaultSessionStorage(),
		options?: {
			initialCwd?: string;
			fresh?: boolean;
			parentSession?: string;
			suppressBreadcrumb?: boolean;
			throwIfMissing?: boolean;
			coldStore?: boolean;
			/** Refuse before adopting a journal that now belongs to a different session. */
			expectedSessionId?: string;
		},
	): Promise<SessionManager> {
		return SessionManager.#open(filePath, sessionDir, storage, options, { awaitPendingAppends: true });
	}

	/**
	 * How many opens of a path a caller made for a new session ({@link open}'s `fresh`) started the session there
	 * without reading the path (`fresh`), and how many read it instead (`read`: the store holds a session there, or
	 * answers only by reading). Counted for the measurements and the tests of the fast path; never reset in
	 * production.
	 */
	static readonly freshOpens = { fresh: 0, read: 0 };

	/**
	 * {@link open} of a path its caller made for a session that starts now, where the store answers, without
	 * reading the path, that it holds no session there: the session starts there and its header is queued as its
	 * later entries are ({@link #queueWholeRewrite}), so nothing of the open waits for storage. `undefined` where
	 * that cannot be decided or the store holds a session there, and the caller opens the path as it always has.
	 *
	 * The key is the one the store keeps the session under, as {@link #sessionKey} chooses it without its read: the
	 * resolved path for file storage or a path already resolved, and a new subagent transcript in its parent's own
	 * tree as given. Any other spelling needs that read, so it falls back. The store's own view then answers: a
	 * key it has not loaded falls back, and a key it holds a session at is read and resumed by the caller.
	 *
	 * The first write states that the path must hold nothing ({@link #expectedDiskSize} `null`), so a transcript
	 * another session wrote there meanwhile is never written over: that write is refused and this session goes on
	 * in a sibling ({@link #moveOffUnpublishedFresh}).
	 */
	static #openFresh(
		filePath: string,
		sessionDir: string | undefined,
		storage: SessionStorage,
		options: { initialCwd?: string; parentSession?: string; suppressBreadcrumb?: boolean; coldStore?: boolean },
	): SessionManager | undefined {
		// Only a path that already names its own key: file storage resolves every path, and another store keeps a
		// key as given, so a spelling that resolves to another string is the key only after the read #sessionKey
		// makes. Such a path opens as it always has.
		const resolved = path.resolve(filePath);
		if (!(storage instanceof FileSessionStorage) && resolved !== filePath) return undefined;
		const key = resolved;
		if (storage.isLoaded?.(key) === false) return undefined;
		try {
			if (storage.existsSync(key)) return undefined;
		} catch {
			// A store that cannot answer for the path (an unloaded key scope, an unreadable directory): read it.
			return undefined;
		}
		const workspace = SessionManager.#openWorkspace(undefined, false, key, sessionDir, options.initialCwd, storage);
		const manager = new SessionManager(workspace.cwd, workspace.sessionDir, true, storage, options.coldStore);
		manager.#suppressBreadcrumb = options.suppressBreadcrumb === true;
		manager.#resetToNewSession({ parentSession: options.parentSession }, key);
		manager.#unpublishedFreshPath = key;
		manager.#forceFileCreation = true;
		manager.#rewriteRequired = true;
		manager.#queueWholeRewrite();
		return manager;
	}

	/**
	 * {@link open}; `awaitPendingAppends` waits for the file's pending
	 * {@link appendCustomEntriesToFile} writes first, which that writer's own load must not do.
	 */
	static async #open(
		filePath: string,
		sessionDir: string | undefined,
		storage: SessionStorage,
		options:
			| {
					initialCwd?: string;
					fresh?: boolean;
					parentSession?: string;
					suppressBreadcrumb?: boolean;
					throwIfMissing?: boolean;
					coldStore?: boolean;
					expectedSessionId?: string;
			  }
			| undefined,
		internal: { awaitPendingAppends: boolean },
	): Promise<SessionManager> {
		if (internal.awaitPendingAppends) await SessionManager.#pendingAppends.get(path.resolve(filePath));
		if (options?.fresh === true && options.throwIfMissing !== true) {
			const started = SessionManager.#openFresh(filePath, sessionDir, storage, options);
			if (started) {
				SessionManager.freshOpens.fresh++;
				return started;
			}
			SessionManager.freshOpens.read++;
		}
		// The probe, the freshness check and the load all read the key the load adopts (#sessionKey).
		const key = await SessionManager.#sessionKey(filePath, storage, options?.parentSession);
		// Redis reads the header, transcript and point metadata together at #setSessionFile's fresh-read stage.
		// The constructor below only records the provisional workspace and makes its flat directory; loading uses
		// the global blob store, not cwd. `opened` then selects the final workspace from the header actually loaded.
		// Other stores retain the earlier probe: a streamed transcript, and one the load may read from its newest
		// compaction on, yields only its header here (its first 4 KiB); its entries are read below. Such a transcript
		// under 8 MiB whose header those bytes do not give is read whole here instead, once (probeSessionFile), and
		// the load keeps that read with the revision the path's stat names right before and right after it where the
		// storage names revisions, and else with its fingerprint: the load adopts it only while the path still holds
		// it, as it adopts each read (#loadSessionFile), and reads the session again otherwise. Where the stat names a
		// revision the read takes no fingerprint, as a first whole read takes none there (#streamTranscript).
		const revisionBefore = statRevision(storage, key);
		const probed =
			readsRefreshing(storage) && !isArchivedSessionPath(key)
				? { header: undefined, loaded: undefined }
				: await probeSessionFile(key, storage, {
						throwIfMissing: options?.throwIfMissing,
						digest: revisionBefore === undefined,
						tail: true,
					});
		if (probed.loaded && revisionBefore !== undefined && statRevision(storage, key) === revisionBefore) {
			probed.loaded.revision = revisionBefore;
		}
		const probedCwd = probed.header?.cwd;
		const workspace = SessionManager.#openWorkspace(
			probedCwd,
			!!probedCwd && (await directoryIsEnterable(probedCwd)),
			key,
			sessionDir,
			options?.initialCwd,
			storage,
		);
		const manager = new SessionManager(workspace.cwd, workspace.sessionDir, true, storage, options?.coldStore);
		manager.#suppressBreadcrumb = options?.suppressBreadcrumb === true;
		const preloaded = probed.loaded;
		try {
			await manager.#setSessionFile(key, {
				throwIfMissing: options?.throwIfMissing,
				expectedSessionId: options?.expectedSessionId,
				newSession: { parentSession: options?.parentSession },
				preloaded,
				appendsAwaited: true,
				opened: { probedCwd, sessionDir, initialCwd: options?.initialCwd },
			});
		} catch (error) {
			manager.#releaseHeldPaths();
			throw error;
		}
		return manager;
	}

	/**
	 * The cwd and session dir {@link open} resumes a session in whose header
	 * records `recordedCwd`: that cwd only when `recordedCwdUsable`, the
	 * caller's check that it is verifiably accessible. A deleted or
	 * permission-blocked (macOS TCC denial) project dir would make the
	 * constructor's #cwd — and the `setProjectDir` chdir interactive mode runs
	 * next — fail, so fall back to `initialCwd` (the launch cwd by default) and
	 * anchor /new and /branch there too, keeping the resumed session where the
	 * user already is. `sessionDir` when given, else the file's parent.
	 */
	static #openWorkspace(
		recordedCwd: string | undefined,
		recordedCwdUsable: boolean,
		filePath: string,
		sessionDir: string | undefined,
		initialCwd: string | undefined,
		storage: SessionStorage,
	): { cwd: string; sessionDir: string } {
		const cwd = recordedCwd && recordedCwdUsable ? recordedCwd : (initialCwd ?? getProjectDir());
		return {
			cwd,
			sessionDir:
				sessionDir ??
				(recordedCwd && !recordedCwdUsable
					? SessionManager.getDefaultSessionDir(cwd, undefined, storage)
					: path.dirname(path.resolve(filePath))),
		};
	}

	/**
	 * Whether `session` was recorded in a worktree of `cwd`'s repository that no
	 * longer exists, e.g. a `/wt` worktree removed since. Resume such a session
	 * through {@link openRelocated} into `cwd`: its own directory cannot be entered.
	 * @param sessionDir `cwd`'s session directory; defaults to the cwd-derived one.
	 */
	static async isFromRemovedWorktree(
		session: Pick<SessionInfo, "path" | "cwd">,
		cwd: string,
		sessionDir?: string,
	): Promise<boolean> {
		if (!session.cwd || !(await directoryIsMissing(session.cwd))) return false;
		const dir = sessionDir ?? SessionManager.getDefaultSessionDir(cwd);
		const home = path.resolve(path.dirname(session.path));
		return (await worktreeSessionDirs(cwd, dir)).some(sibling => path.resolve(sibling) === home);
	}

	/**
	 * Open a session whose recorded directory `recordedCwd` is gone and move it,
	 * artifacts included, into `cwd` so it resumes from there.
	 * @param sessionDir Target session directory; defaults to `cwd`'s.
	 * @throws {SessionMoveRefusedError} when another live omp process writes the session.
	 */
	static async openRelocated(
		sessionPath: string,
		recordedCwd: string,
		cwd: string,
		sessionDir?: string,
	): Promise<SessionManager> {
		// Anchor at the missing recorded cwd: `open` otherwise falls back to the
		// launch cwd, which would make the `moveTo` below a no-op whenever the move
		// target equals it. moveTo never chdirs, so the stale cwd is only the
		// relocation source, not a directory we enter.
		const manager = await SessionManager.open(sessionPath, sessionDir, undefined, { initialCwd: recordedCwd });
		try {
			await manager.moveTo(cwd, sessionDir);
		} catch (error) {
			await manager.close();
			throw error;
		}
		return manager;
	}

	/**
	 * Lock-free peek for cold subagent revival: returns the recorded working
	 * directory (session header) and the latest `session_init` contract (system
	 * prompt / tools / output schema) WITHOUT taking the single-writer lock that
	 * {@link open} acquires — the caller re-opens for the actual revive. Returns
	 * null only for a file it read and found no session in: one that is not
	 * there, one that is empty, and one whose first record is no session header.
	 * `init` is null for files written before `session_init` was recorded (no
	 * faithful contract to rebuild from).
	 * @throws {SessionReadConflictError} when no read of the file went through:
	 * the store refused every one ({@link retryRacedRead}), or a read failed for
	 * a reason this does not read as an absent session (the store is down, the
	 * file is unreadable, a driver failed), which that failure is the cause of.
	 * Such a read says nothing of what the file holds, so it is never reported
	 * as a file with no session or no contract: a caller reads it again, or
	 * reports it, and never takes it for an agent that was never initialised.
	 */
	static async peekSessionInit(
		filePath: string,
		storage: SessionStorage = defaultSessionStorage(),
	): Promise<{
		cwd: string;
		init: PersistedSessionInit | null;
		seanceSource?: string;
	} | null> {
		let header: SessionHeader | undefined;
		const initEntries: FileEntry[] = [];
		const visit = (entry: FileEntry): void => {
			if (entry.type === "session") {
				header ??= entry;
				return;
			}
			if (entry.type === "session_init") initEntries.push(entry);
		};

		try {
			// A full rewrite between two chunks of a long transcript fails the read: read it again from its start.
			await retryRacedRead(() => {
				header = undefined;
				initEntries.length = 0;
				return visitEntriesFromFile(filePath, visit, storage);
			});
		} catch (error) {
			if (error instanceof SessionReadConflictError) throw error;
			// The session is not there (nor the directory it would be in): nothing to revive from, and nothing
			// another read would find. Every other failure left the file unread, so it is a refusal, not an answer.
			if (isEnoent(error) || isEnotdir(error)) return null;
			throw new SessionReadConflictError(filePath, { cause: error });
		}
		// An empty file, or one whose first record is no session header, holds no session.
		if (!header) return null;
		return {
			cwd: header.cwd ?? getProjectDir(),
			init: extractSessionInit(initEntries),
			seanceSource: header.seanceSource,
		};
	}
	/**
	 * Continue the most recent session, or create a new one if none exists.
	 *
	 * When the chosen session's conversation went on in another file (it moved
	 * off its file; see `findSessionContinuation`), this opens the copy to
	 * resume instead and reports it to `onSessionContinuation`. The session the
	 * terminal's record of its last session names was chosen, as a file named
	 * to `--resume` is, so it is kept when it has turns its continuation lacks
	 * ({@link findSessionContinuation}). Without that record the pick goes by
	 * file time, and a process writes its exit record or an idle cache refresh
	 * long after its last turn, so the pick can be any copy
	 * ({@link findRecentSessionContinuation}).
	 */
	static async continueRecent(
		cwd: string,
		sessionDir?: string,
		storage: SessionStorage = defaultSessionStorage(),
		options: {
			onSessionContinuation?: (continuation: SessionContinuation) => void;
		} = {},
	): Promise<SessionManager> {
		const dir = sessionDir ?? SessionManager.getDefaultSessionDir(cwd, undefined, storage);
		const resolvedCwd = path.resolve(cwd);
		const breadcrumb = await readTerminalBreadcrumbEntry();
		let chosenSession: string | null | undefined;
		let recentSelection: RecentSessionSelection | undefined;

		if (breadcrumb) {
			// A lazy fresh-session boundary whose JSONL was never materialized
			// (for example, initial creation followed by exit before any assistant
			// output). Honor the boundary rather than falling back to
			// findMostRecentSession(), which would resurrect an older transcript.
			// Explicit newSession() boundaries are materialized before it returns so
			// this remains correct even when the relaunch has a different terminal id.
			if (
				breadcrumb.fresh &&
				!breadcrumb.exists &&
				(!sessionDir || pathIsWithin(dir, path.dirname(breadcrumb.sessionFile)))
			) {
				const manager = new SessionManager(cwd, dir, true, storage);
				manager.#resetToNewSession();
				return manager;
			}

			// Recover stale crumbs: a subagent open (pre-fix) may have pointed this
			// terminal's breadcrumb at an artifact child; resume the parent instead.
			breadcrumb.sessionFile = await resolveBreadcrumbToInteractiveRoot(breadcrumb.sessionFile, storage);
			const breadcrumbCwd = path.resolve(breadcrumb.cwd);
			if (breadcrumbCwd === resolvedCwd) {
				if (!sessionDir || pathIsWithin(dir, breadcrumb.sessionFile)) {
					chosenSession = breadcrumb.sessionFile;
				}
			} else {
				// The terminal's last session started in a different cwd. Re-root only
				// when that cwd is gone *and* this location is the same directory
				// inode (a worktree move/rename). A missing path alone is not a move.
				// When an explicit sessionDir is reused across the move, the stale
				// breadcrumb file may be the newest entry there; prefer a genuine
				// current-cwd session.
				recentSelection = await findMostRecentSessionWithContinuation(dir, storage);
				let newestInTargetDir = recentSelection?.path ?? null;
				const breadcrumbFile = path.resolve(breadcrumb.sessionFile);
				const breadcrumbCwdMissing = !fs.existsSync(breadcrumbCwd);
				const newestIsBreadcrumb = newestInTargetDir ? path.resolve(newestInTargetDir) === breadcrumbFile : false;
				let currentProjectAlreadyHasSession = false;

				if (breadcrumbCwdMissing && newestIsBreadcrumb) {
					const localSession = (await SessionManager.list(cwd, dir, storage)).find(
						session =>
							path.resolve(session.path) !== breadcrumbFile &&
							session.cwd &&
							path.resolve(session.cwd) === resolvedCwd &&
							!isEmptySession(session),
					);
					if (localSession) {
						newestInTargetDir = localSession.path;
						currentProjectAlreadyHasSession = true;
					}
				}

				const candidateForMove =
					breadcrumbCwdMissing &&
					(newestInTargetDir === null || (newestIsBreadcrumb && !currentProjectAlreadyHasSession));
				// Absence of the recorded cwd is not a move: deleted, unmounted, and
				// offline paths also fail existsSync. Only re-root when the continue
				// cwd is the same directory inode the breadcrumb recorded — a rename.
				// Cross-filesystem `mv` (new inode) is intentionally not a re-root.
				const looksLikeMovedProject =
					candidateForMove && hasPositiveMovedProjectEvidence(breadcrumb.cwdIdentity, resolvedCwd);
				if (looksLikeMovedProject) {
					logger.warn("Re-rooting moved session", { from: breadcrumbCwd, to: resolvedCwd });
					// Anchor at the gone breadcrumb cwd so the moveTo below relocates the
					// session: open() now falls back to the launch cwd for a missing
					// recorded cwd, which would no-op moveTo when it equals `cwd`.
					// The breadcrumb names this session, as a file named to `--resume` is named.
					const continuation = await findSessionContinuation(breadcrumb.sessionFile, storage);
					const manager = await SessionManager.open(
						continuation?.session.path ?? breadcrumb.sessionFile,
						undefined,
						storage,
						{ initialCwd: breadcrumbCwd },
					);
					try {
						await manager.moveTo(cwd, sessionDir);
						if (continuation) options.onSessionContinuation?.(continuation);
						return manager;
					} catch (err) {
						if (!(err instanceof SessionMoveRefusedError)) throw err;
						// Another live omp process still writes the session (the
						// project was renamed under it): leave it there and continue
						// as if no move were possible.
						logger.warn("Not re-rooting moved session: it is open in another omp process", {
							from: breadcrumbCwd,
							to: resolvedCwd,
						});
						await manager.close();
					}
				} else if (candidateForMove) {
					logger.warn(
						"Not relocating session: project directory is unavailable and there is no evidence it moved here",
						{ from: breadcrumbCwd, to: resolvedCwd },
					);
				}

				chosenSession = newestInTargetDir;
			}
		}

		if (chosenSession === undefined) {
			recentSelection = await findMostRecentSessionWithContinuation(dir, storage);
			chosenSession = recentSelection?.path ?? null;
		}
		if (chosenSession) {
			const fromBreadcrumb = !!breadcrumb && path.resolve(chosenSession) === path.resolve(breadcrumb.sessionFile);
			const continuation = fromBreadcrumb
				? await findSessionContinuation(chosenSession, storage)
				: chosenSession === recentSelection?.path
					? recentSelection.continuation
					: await findRecentSessionContinuation(chosenSession, storage);
			if (continuation) {
				options.onSessionContinuation?.(continuation);
				chosenSession = continuation.session.path;
			}
		}

		const manager = new SessionManager(cwd, dir, true, storage);
		if (chosenSession) await manager.setSessionFile(chosenSession);
		else manager.#resetToNewSession();
		return manager;
	}

	/** Create an in-memory session (no file persistence). */
	static inMemory(
		cwd: string = getProjectDir(),
		storage: SessionStorage = new MemorySessionStorage(),
	): SessionManager {
		const manager = new SessionManager(cwd, "", false, storage);
		manager.#resetToNewSession();
		return manager;
	}

	/**
	 * List sessions for a project directory.
	 * @param sessionDir Optional dir; defaults to the cwd-derived dir.
	 */
	static async list(
		cwd: string,
		sessionDir?: string,
		storage: SessionStorage = defaultSessionStorage(),
	): Promise<SessionInfo[]> {
		const dir = sessionDir ?? SessionManager.getDefaultSessionDir(cwd, undefined, storage);
		const sessions = await listSessions(dir, storage);
		return sortPinnedFirst(sessions, await loadPinnedSessionIds());
	}

	/** List all sessions across all project directories, pinned sessions first. */
	static async listAll(storage: SessionStorage = defaultSessionStorage()): Promise<SessionInfo[]> {
		const sessions = await listAllSessions(storage);
		return sortPinnedFirst(sessions, await loadPinnedSessionIds());
	}

	/**
	 * Picker-facing project listing in recency order (the picker floats pins),
	 * untitled empties dropped. Titled empties stay — a title is user intent worth resuming.
	 * Arrives in two passes: current-header-validated indexed candidates first,
	 * then the full scan in `complete` (see {@link listSessionsForPicker}).
	 * By default includes the same folder in the repository's other git worktrees,
	 * so a session `/wt` moved stays reachable from the checkout it left.
	 * The directory scope limits the picker to its own session bucket.
	 */
	static async listForPicker(
		cwd: string,
		sessionDir?: string,
		storage: SessionStorage = defaultSessionStorage(),
		worktreeScope: "directory" | "repo" = "repo",
	): Promise<PickerListing> {
		const dir = sessionDir ?? SessionManager.getDefaultSessionDir(cwd, undefined, storage);
		const [pinned, siblingDirs] = await Promise.all([
			loadPinnedSessionIds(),
			worktreeScope === "repo" ? worktreeSessionDirs(cwd, dir, storage) : [],
		]);
		return listSessionsForPicker(dir, storage, pinned, siblingDirs);
	}

	/** Picker-facing cross-project listing, same rules and passes as {@link listForPicker}. */
	static async listAllForPicker(storage: SessionStorage = defaultSessionStorage()): Promise<PickerListing> {
		return listAllSessionsForPicker(storage, await loadPinnedSessionIds());
	}
}

/** True when already-loaded entries carry at least one real user/assistant message. */
export function hasConversationalHistory(entries: readonly FileEntry[]): boolean {
	return entries.some(e => e.type === "message" && (e.message.role === "user" || e.message.role === "assistant"));
}

/**
 * The persisted `session_init` contract a cold revive rebuilds a subagent from:
 * the {@link SessionInitEntry} payload without its tree bookkeeping fields.
 */
export interface PersistedSessionInit {
	systemPrompt: string[];
	task: string;
	tools: string[];
	mountedTools?: string[];
	agent?: string;
	modelRole?: string;
	resolvedModel?: string;
	perCallModel?: boolean;
	perCallModelIdentity?: string;
	perCallThinkingLevel?: ConfiguredThinkingLevel | null;
	retryFallback?: RetryFallbackRole;
	readOnly?: boolean;
	outputSchema?: unknown;
	outputSchemaMode?: StructuredSubagentSchemaMode;
	restrictToolNames?: boolean;
	spawns?: string;
	readSummarize?: boolean;
	advisor?: string;
	compactionThreshold?: { thresholdPercent: number; thresholdTokens: number };
	isolated?: boolean;
	workPoolYieldItems?: WorkPoolYieldItem[];
	/** The inputs the subagent was spawned with; absent on older files, a seance consult and a `/tan` clone. */
	spawnSpec?: SubagentSpawnSpec;
	/** The parent's top-level call the spawn was requested under ({@link SessionInitEntry.spawnCallId}). */
	spawnCallId?: string;
	/** {@link SessionInitEntry.heldChangeBase}. */
	heldChangeBase?: HeldChangeBase;
	/** {@link SessionInitEntry.livePromptBuild}. */
	livePromptBuild?: LivePromptBuild;
}

/**
 * Latest persisted `session_init` contract among already-loaded entries, or
 * null when the transcript carries none.
 */
export function extractSessionInit(entries: readonly FileEntry[]): PersistedSessionInit | null {
	let init: PersistedSessionInit | null = null;
	for (const entry of entries) {
		if (entry.type !== "session_init") continue;
		init = {
			systemPrompt: typeof entry.systemPrompt === "string" ? [entry.systemPrompt] : entry.systemPrompt,
			task: entry.task,
			tools: entry.tools,
			mountedTools: entry.mountedTools,
			agent: entry.agent,
			modelRole: entry.modelRole,
			resolvedModel: entry.resolvedModel,
			...(entry.perCallModel ? { perCallModel: true } : undefined),
			perCallModelIdentity: entry.perCallModelIdentity,
			perCallThinkingLevel: entry.perCallThinkingLevel,
			retryFallback: entry.retryFallback,
			readOnly: entry.readOnly,
			outputSchema: entry.outputSchema,
			outputSchemaMode: entry.outputSchemaMode,
			restrictToolNames: entry.restrictToolNames,
			readSummarize: entry.readSummarize,
			spawns: entry.spawns,
			advisor: entry.advisor,
			isolated: entry.isolated,
			...(entry.compactionThreshold !== undefined ? { compactionThreshold: entry.compactionThreshold } : undefined),
			...(entry.workPoolYieldItems !== undefined ? { workPoolYieldItems: entry.workPoolYieldItems } : undefined),
			...(entry.spawnSpec !== undefined ? { spawnSpec: entry.spawnSpec } : undefined),
			...(entry.spawnCallId !== undefined ? { spawnCallId: entry.spawnCallId } : undefined),
			...(entry.heldChangeBase !== undefined ? { heldChangeBase: entry.heldChangeBase } : undefined),
			...(entry.livePromptBuild !== undefined ? { livePromptBuild: entry.livePromptBuild } : undefined),
		};
	}
	return init;
}

/**
 * The {@link SessionManager} members that move the session's leaf, change the file it writes, or end its writes: the
 * leaf moves, the file changes, {@link SessionManager.appendMessageToBranch} (its options can select the new entry as
 * the leaf), {@link SessionManager.rollbackMove}, {@link SessionManager.releaseRetainedEntries} (it clears the
 * transcript held in memory and seals the writer) and {@link SessionManager.seal} (every later write is a dropped
 * no-op).
 */
export type SessionWrite =
	| "branch"
	| "resetLeaf"
	| "branchWithSummary"
	| "discardEntryDurably"
	| "restoreState"
	| "appendEntryCopies"
	| "createBranchedSession"
	| "fork"
	| "appendMessageToBranch"
	| "claimOpenedSession"
	| "dropSession"
	| "newSession"
	| "persistCopy"
	| "setSessionFile"
	| "rollbackMove"
	| "releaseRetainedEntries"
	| "seal";

/**
 * A {@link SessionManager} without its {@link SessionWrite} members. It is a type of the same object, not a copy:
 * code that holds it reads the session and appends to it, and cannot move the leaf, change the file, release the
 * transcript or end the writes. A clone made through it is a view too.
 */
export type SessionJournalView = Omit<SessionManager, SessionWrite | "cloneCurrentSession"> & {
	cloneCurrentSession(options?: { persist?: boolean }): SessionJournalView;
};

/**
 * If the current session was created by `/move` and contains no real
 * user/assistant messages, delete it so empty move sessions don't accumulate.
 */
export async function cleanupEmptyMoveSession(
	sessionManager: SessionManager,
	movedFromEmptySessionFile: string | undefined,
): Promise<void> {
	const sessionFile = sessionManager.getSessionFile();
	if (!sessionFile || !movedFromEmptySessionFile) return;
	if (path.resolve(sessionFile) !== path.resolve(movedFromEmptySessionFile)) return;
	if (sessionManager.readReducer(sessionFactsReducer).conversationalHistory) return;
	try {
		await sessionManager.dropSession(sessionFile);
	} catch (err) {
		logger.warn("Failed to clean up empty move session", { sessionFile, error: String(err) });
	}
}
