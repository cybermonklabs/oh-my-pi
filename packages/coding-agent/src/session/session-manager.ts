import * as fs from "node:fs";
import * as path from "node:path";
import { scheduler } from "node:timers/promises";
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
	$env,
	structuredCloneDeep,
	directoryIsEnterable,
	directoryIsMissing,
	getAgentDir,
	getBlobsDir,
	getProjectDir,
	getSessionsDir,
	isEexist,
	isEisdir,
	isEnoent,
	isEnotdir,
	isFsError,
	isRecord,
	logger,
	pathIsWithin,
	stringifyDeepJson,
	stringifyJson,
	toError,
	withLoopPhase,
} from "@oh-my-pi/pi-utils";
import { applyEntryPatches as applyStoredEntryPatches, isEntryPatchData } from "@oh-my-pi/pi-utils/entry-patches";
import { isTaskToolDetails } from "../task/task-details";
import { isUserRequestEntry } from "./transcript/transcript-entry";
import { TRANSCRIPT_READ_CAP } from "../collab/protocol";
import { sessionAiu } from "./aiu-billing";
import type { SessionTreePosition } from "../modes/view-model/status-line/host";
import * as snapcompact from "@oh-my-pi/snapcompact";
import { moveFileAcrossDevices } from "../utils/atomic-file";
import { noteMintedSessionId } from "../exec/session-processes";
import { hasAnnotationDraftsSync } from "../extensibility/custom-commands/bundled/annotate/draft-store";
import { resolveLocalRoot } from "../internal-urls/local-root";
import { isSettingsInitialized, Settings } from "../config/settings";
import { messageVersions } from "../hindsight/transcript";
import {
	hasStoredMemoryTranscriptRanges,
	memoryTranscriptReducer,
	sealMemoryTranscriptRanges,
} from "../hindsight/memory-transcript";
import { hasStoredPromptRanges, sealStoredPromptRanges } from "./session-tools";
import { SYSTEM_PROMPT_CUSTOM_TYPE } from "./append-only-system-prompt";
import { journalOnlyCopiesForPath } from "./stored-system-prompt";
import {
	coalesceStoredSessionLines,
	storedSessionLine,
	rememberStoredSessionLine,
	type StoredSessionLine,
} from "./session-entry-ranges";
import {
	processSessionStoreMasker,
	recordMaskedHistory,
	type SessionStoreMask,
	type StoreMaskingBinding,
	storeMaskingOf,
} from "../secrets/session-store-mask";
import { HINDSIGHT_APPEND_PENDING_ENTRY_TYPE } from "../hindsight/append-entry";
import { carryRetainPosition, HINDSIGHT_RETAIN_PENDING_ENTRY_TYPE } from "../hindsight/retain-entry";
import { PARENT_MOVE_WAIT_MS, reserveArtifactCopy, trackArtifactCopy } from "./artifact-copies";
import { ArtifactManager, type ArtifactManagerApi } from "./artifacts";
import { type BlobPutOptions, type BlobPutResult, BlobStore, lazyImageDataSync } from "./blob-store";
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
	type BranchFacts,
	type BranchPositions,
	belongsCold,
	belongsColdUnder,
	branchFactsHoldFor,
	carryRulesDigest,
	type ColdBoundary,
	type ColdRules,
	coldBoundary,
	coldBoundaryUnder,
	coldCutPathIndex,
	coldRules,
	coldKindOf,
	type KeptWholeKind,
	keptWholeKindOf,
	newestKeptOnPath,
	type ReadCompactions,
	readCompactions,
	streamedKeptStart,
} from "./cold-entry-policy";
import { contextNotesEntriesRead, contextNotesReadAfter } from "./context-notes";
import { ColdEntryStore } from "./cold-entry-store";
import type { CompactionMethod } from "./compaction-methods";
import type { Journal } from "./compaction-summary-entry";
import {
	type BashExecutionMessage,
	type CustomMessage,
	type FileMentionMessage,
	type HookMessage,
	normalizeCustomMessagePayload,
	type PythonExecutionMessage,
	sanitizeRehydratedOpenAIResponsesAssistantMessage,
	stripInternalDetailsFields,
} from "./messages";
import {
	createInterruptedToolResults,
	SESSION_ACTIVATION_CUSTOM_TYPE,
	sessionExitFollowsLastMessage,
} from "./exit-diagnostics";
import {
	type BuildSessionContextOptions,
	buildSessionContext,
	isRolloverRequestEntry,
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
	PREWALK_MODEL_CHANGE_ROLE,
	isRouterModelChange,
	type FileEntry,
	type LabelEntry,
	type ModeChangeEntry,
	type ModelChangeEntry,
	type ModelFallbackCause,
	type ModelFallbackOf,
	type ModelUsageEntry,
	type ModelUsageRecord,
	lastSelfSelectedLeafId,
	type NewSessionOptions,
	isAutomaticForkTrigger,
	type SessionForkTrigger,
	parseSessionOrigin,
	type PathFence,
	type ResetBoundaryEntry,
	type ResumeIdSet,
	type ResumeRecord,
	type SamplingChangeEntry,
	type SamplingOverrides,
	type ServiceTierChangeEntry,
	sessionEntryLeafId,
	type SessionEntry,
	type SessionHeader,
	type PersistedSessionInit,
	type SessionInitEntry,
	type SessionMessageEntry,
	type SessionOrigin,
	type SessionTitleSource,
	type SessionSpend,
	type SessionTreeNode,
	TAN_FORK_BOUNDARY_CUSTOM_TYPE,
	type ThinkingLevelChangeEntry,
	TITLE_CHANGE_ENTRY_TYPE,
	type TitleChangeEntry,
	type TtsrInjectionEntry,
	type UsageStatistics,
	type WritableEntry,
} from "./session-entries";
import { readSessionHeaderIdSync, readSessionHeaderPrefix, sessionHeaderFromPrefix } from "./session-header-id";
import { type SubagentTreeSpend, sessionSpend } from "./session-spend";
import { currentRuntimeIdentity, type RuntimeIdentity } from "./runtime-identity";
import type { SessionStorageChunk } from "./indexed-session-storage";
import {
	type ArchiveRestoreLineage,
	ArchiveRestoreIdentityError,
	archiveForSessionRestore,
	archivedSessionPathForLive,
	archiveRestoreCommand,
	inspectSessionRestoreState,
	isArchivedSessionPath,
	type RestoredSession,
	restoreArchivedSession,
	recordSessionRestoreMove,
	recordSessionRestoreRewrite,
} from "./session-archive";
import {
	findMostRecentSessionWithContinuation,
	findNewestSessionContinuation,
	findRecentSessionContinuation,
	findSessionContinuation,
	isEmptySession,
	listAllSessions,
	listAllSessionsForPicker,
	listSessions,
	listSessionsForPicker,
	movesConversation,
	parseSessionFileName,
	type PickerListing,
	type RecentSessionSelection,
	resolveExplicitSessionId,
	SessionIdError,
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
	readSessionHead,
	readSessionHeaderId,
	readsRefreshing,
	resolveBlobRefsInEntries,
	resolveBlobRefsInEntriesSync,
	SESSION_TAIL_FIRST_WINDOW_BYTES,
	SESSION_TAIL_WINDOW_GROWTH,
	resolveSessionReadOnlyImages,
	resolveSessionRequestImages,
	type SessionFileVisit,
	type SessionHead,
	type SessionLoadResult,
	SessionSnapshotHasher,
	sessionSnapshotFingerprint,
	SNAPSHOT_DIGEST_ALGORITHM,
	snapshotFingerprint,
	storedTranscriptChunks,
	visitEntriesFromChunksSync,
	visitEntriesFromFile,
	type VisitEntriesFromFileStreamOptions,
	visitEntriesFromFileStream,
	visitLoadedSession,
	visitSessionFile,
	visitSessionSuffix,
} from "./session-loader";
import { generateId, lacksEntryId, SessionEntryMigration } from "./session-migrations";
import {
	buildResumeRecord,
	holdResumeRecord,
	RESUME_RECORD_MAX_BYTES,
	readResumeIdSet,
	readResumeRecord,
	recordWithinCap,
	refreshedResumeRecord,
} from "./resume-record";
import { type ResumeStateMaskChange, resumeStateMaskChange } from "./resume-state-mask";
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
// Registers the compaction-change and cold-mark indexes before any manager creates its indexes.
import "./cold-mark-changes";
import "./compaction-changes";
import {
	type SessionEntryIndexHooks,
	type SessionEntryIndexKind,
	sessionEntryIndexKinds,
} from "./session-entry-indexes";
import { SessionHistoryNotLoadedError } from "./session-history-error";
import { coreReducers, isCoreReducer } from "./core-reducers";
import { addEntryUsage, emptyUsageStatistics, entryUsage, taskUsageFrom, usageReducer } from "./session-usage";
import {
	branchFactsReducer,
	compactionCountReducer,
	requestedModelRoleReducer,
	samplingOverridesReducer,
	sessionFactsReducer,
} from "./open-facts";
import {
	computeDefaultSessionDir,
	computeDefaultSessionDirAsync,
	hasPositiveMovedProjectEvidence,
	materializeTerminalBreadcrumb,
	readTerminalBreadcrumbEntry,
	resolveManagedSessionRoot,
	sessionDirForCwd,
	worktreeSessionDirs,
	writeTerminalBreadcrumb,
} from "./session-paths";
import { maskSessionEntry, maskTitleUpdate } from "./session-entry-mask";
import { forgetExternalizedBlobs, persistedEntryText } from "./session-persistence";
import { loadPinnedSessionIds, sortPinnedFirst } from "./session-pins";
import {
	artifactKey,
	artifactsKeyPrefix,
	artifactsTreeScope,
	defaultSessionStorage,
	DRAFT_ONLY_SESSION_MARKER,
	FileSessionStorage,
	isSameJournalFile,
	isSessionStoreOutage,
	isSessionStoreWriteRefusal,
	isSqlStoreError,
	isWriterFault,
	MemorySessionStorage,
	readStoredSlices,
	relocateArtifactsDirectory,
	retryRacedRead,
	SESSION_DRAFT_NAME,
	SESSION_HEADER_PREFIX_BYTES,
	sessionHeaderIdInPrefix,
	type SessionClaimHolder,
	sessionJournalLiveness,
	SessionLeaseFenceTimeoutError,
	SessionLeaseLostError,
	SessionReadConflictError,
	type SessionStorage,
	type SessionStorageWriter,
	SessionWriteConflictError,
	sessionIdRowKey,
	sessionLeaseId,
	sessionLeaseRoot,
} from "./session-storage";
import { type SessionTitleUpdate, serializeTitleSlot } from "./session-title-slot";
import {
	copyTranscriptTree,
	moveTranscriptTree,
	restoreTranscripts,
	type TranscriptPlacement,
} from "./session-transcript-tree";
import {
	additionalWorkspaceDirectories,
	normalizeSessionWorkspace,
	normalizeWorkspaceDirectory,
} from "./session-workspace";
import {
	recordPredictionAcceptance,
	recordPredictionOffers,
	recordSessionRecap,
	recordSessionTitle,
} from "./session-index";
import {
	applyEntryPatches,
	ENTRY_PATCH_CUSTOM_TYPE,
	type EntryPatch,
	type EntryPatchTargets,
	entryAcceptsPatch,
	holdsNoPatches,
	isEntryPatchRecord,
	maskEntryPatchRecord,
	setPatchedFields,
	toEntryPatchData,
	WINDOW_ENTRY_PATCH_HOOKS,
	withoutEntryPatches,
} from "./entry-patches";
import {
	applyToolResultPrunes,
	isToolResultPruneData,
	TOOL_RESULT_PRUNE_CUSTOM_TYPE,
	toolResultPruneTargets,
} from "./tool-result-prunes";
import { withGcLock } from "./gc-lock";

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
/** The pause between two sends of a write that a lock of the session's lease row refused (see {@link LeaseLockWait}). */
const LOCK_RESEND_MS = 250;

/**
 * Entries that a lock of the session's lease row keeps out of the store. The lease check that waited for the lock refused
 * their write and changed nothing, so they are sent again until they are stored or `until` passes, and the failure is
 * reported only then. Every send makes its own lease check, so a session another holder took over is still refused.
 */
interface LeaseLockWait {
	readonly file: string;
	/** The first refusal's {@link SessionLeaseFenceTimeoutError.retryUntil}: no send starts later, and no later refusal moves it. */
	readonly until: number;
	refusals: number;
	/** Settles once the background sends end; unset while an atomic batch or a close makes them, and past `until`. */
	sends: Promise<void> | undefined;
	/** Aborted when the wait ends: the pause before a next send ends with it, and keeps no process alive. */
	readonly ended: AbortController;
}

/**
 * How an `entry_patch` record's line writes its data: a bigint as its decimal
 * string, and a value nested past `JSON.stringify`'s reach (an elided turn's
 * tool call) by the deep writer.
 */
const RECORD_LINE_JSON = { bigintAsString: true, probeDepth: true } as const;

/** Where an automatic fork branches off: the last entry it kept, and the session whose own turn that is. */
export interface SessionBranchOrigin {
	forkedAt: string | null;
	branchOf: string;
}

/** Bytes read from a session file to identify its header or walk a rewind's `branchOf` chain. */
const SESSION_HEADER_PEEK_BYTES = 64 * 1024;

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
	return noteMintedSessionId(Bun.randomUUIDv7());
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

/** How long an `OMP_SESSION_EXCLUSIVE=1` stop waits to learn who holds the session before it ends the process without naming them. */
const EXCLUSIVE_STOP_HOLDER_LOOKUP_MS = 2000;

/** How often an open that waits on a session's file lease (see `#waitForOpenFileClaim`) tries to take it again. */
const OPEN_FILE_CLAIM_RETRY_MS = 100;
/** How often `/new` saves again what was recorded while it saved, before it gives up with {@link SessionStillWrittenError}. */
export const LEAVE_PASSES = 4;

/** `/new` did not leave the session: something recorded more each time the session was saved. */
export class SessionStillWrittenError extends Error {
	constructor() {
		super("This session was not left, because it is still being written to. Repeat the command.");
		this.name = "SessionStillWrittenError";
	}
}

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

export class SessionForkSourceChangedError extends Error {
	constructor() {
		super("Cannot fork session: the source changed during preparation.");
		this.name = "SessionForkSourceChangedError";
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

function artifactsDirectoryFor(sessionFile: string | undefined): string | null {
	if (!sessionFile?.endsWith(".jsonl")) return null;
	return sessionFile.slice(0, -JSONL_SUFFIX_LENGTH);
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

/**
 * Copy a session's artifact directory to another session, matching interactive
 * `/fork`. Never overwrites: a destination file written while the copy runs
 * (a session that already moved and kept working) wins over the source's copy.
 * The directory on disk holds tool artifacts; the subagent transcripts nested
 * in it are copied through `storage`, which holds them as rows under
 * `session.storage: sql` (under file storage the directory copy already
 * placed them, and the storage pass finds nothing left to do). Failures are
 * logged, never thrown. A reader of the destination's artifacts waits for the
 * copy while it runs (`awaitSessionArtifactsCopied` in `./artifact-copies`).
 */
export function copySessionArtifacts(
	sourceSessionFile: string,
	destinationSessionFile: string,
	storage: SessionStorage = defaultSessionStorage(),
): Promise<void> {
	return trackArtifactCopy(
		destinationSessionFile,
		copyArtifactsInto(sourceSessionFile, destinationSessionFile, storage),
	);
}

async function copyArtifactsInto(
	sourceSessionFile: string,
	destinationSessionFile: string,
	storage: SessionStorage,
): Promise<void> {
	// Artifacts sit beside the journal's real name: a session reached through a
	// symlink keeps them next to the link's target, not next to the link.
	let realSource = sourceSessionFile;
	try {
		realSource = await fs.promises.realpath(sourceSessionFile);
	} catch {}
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
	try {
		if (
			path.resolve(sourceArtifactsDir) !== path.resolve(destinationArtifactsDir) &&
			(await fs.promises.stat(sourceArtifactsDir)).isDirectory()
		) {
			// Create the destination first and merge into it: Bun's `cp` fails with
			// EEXIST when another writer (the moved session's artifact manager,
			// `local://`) creates the directory while the copy is starting.
			await fs.promises.mkdir(destinationArtifactsDir, { recursive: true });
			await fs.promises.cp(sourceArtifactsDir, destinationArtifactsDir, {
				recursive: true,
				force: false,
				errorOnExist: false,
			});
		}
	} catch (error) {
		if (!isEnoent(error)) {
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
		await copyTranscriptTree(
			storage,
			sourceStoredDir,
			destinationArtifactsDir,
			storage instanceof FileSessionStorage ? "*.jsonl" : "*",
		);
	} catch (error) {
		logger.warn("Failed to copy subagent transcripts", {
			sourceArtifactsDir: sourceStoredDir,
			destinationArtifactsDir,
			error: toError(error).message,
		});
	}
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
	usage.aiu = undefined;
	usage.aiuMissing = undefined;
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

/**
 * `SessionHeader.inheritedThroughEntryId` for a session holding only `kept` of `all`: the last kept
 * entry at or before `marker` in `all`'s file order, so the inherited prefix still ends where it did.
 */
function inheritedMarkerWithin(
	kept: readonly SessionEntry[],
	all: readonly SessionEntry[],
	marker: string | undefined,
): string | undefined {
	if (marker === undefined) return undefined;
	const position = new Map(all.map((entry, index) => [entry.id, index]));
	const markerAt = position.get(marker);
	if (markerAt === undefined) return undefined;
	let inherited: string | undefined;
	for (const entry of kept) {
		const at = position.get(entry.id);
		if (at !== undefined && at <= markerAt) inherited = entry.id;
	}
	return inherited;
}

/**
 * End of `entries`' inherited prefix: the header's `inheritedThroughEntryId`, else, for a `/tan` clone
 * written before that marker, the entry before its last `tan-fork-boundary` (the boundary follows the
 * copied entries). Derived sessions carry the result as their header marker, so the prefix survives a
 * branch that drops the boundary itself.
 */
function inheritedPrefixEnd(marker: string | undefined, entries: readonly SessionEntry[]): string | undefined {
	if (marker !== undefined) return marker;
	let previous: string | undefined;
	let end: string | undefined;
	for (const entry of entries) {
		if (entry.type === "custom" && entry.customType === TAN_FORK_BOUNDARY_CUSTOM_TYPE) {
			end = previous;
			continue;
		}
		previous = entry.id;
	}
	return end;
}

function isAssistantEntry(entry: SessionEntry): boolean {
	return entry.type === "message" && entry.message.role === "assistant";
}

/** Whether a stored non-header record has the identity fields of a session entry. */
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

function entriesByTimestamp(a: SessionEntry, b: SessionEntry): number {
	return new Date(a.timestamp).getTime() - new Date(b.timestamp).getTime();
}

function sameTreePosition(a: SessionTreePosition | undefined, b: SessionTreePosition | undefined): boolean {
	if (a === undefined || b === undefined) return a === b;
	return a.ahead === b.ahead && a.branch?.index === b.branch?.index && a.branch?.count === b.branch?.count;
}

/**
 * The most recent model role on `branch`, or undefined when no model change
 * was recorded. `skipEphemeral` passes over temporary switches (retry fallback
 * hops, prewalk, context promotion), returning the role last assigned.
 * `skipRouterMoves` passes over only the router's records of its route (a move to a
 * fallback and the return from it, {@link isRouterModelChange}), returning the role the
 * requested model's own entry was written under: what a resume or a session switch restores.
 */
export function lastModelChangeRole(
	branch: readonly SessionEntry[],
	options?: { skipEphemeral?: boolean; skipRouterMoves?: boolean },
): string | undefined {
	for (let index = branch.length - 1; index >= 0; index--) {
		const entry = branch[index];
		if (entry.type !== "model_change") continue;
		if (options?.skipRouterMoves && isRouterModelChange(entry)) continue;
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
 * The id of the newest entry of `path` that a copy keeps, `undefined` when there is none. A copy of the path
 * ({@link SessionManager.createBranchedSession}) re-creates every label under a new id and leaves pending
 * Hindsight records with the source ({@link isLeftOutOfBranchCopy}), so a record or event that names where a
 * branch stands for a copy to find names this entry.
 */
export function newestCopiedEntryId(path: readonly SessionEntry[]): string | undefined {
	return path.findLast(entry => !isLeftOutOfBranchCopy(entry))?.id;
}

const MIN_POSITION_SLOTS = 16;

/**
 * {@link BranchFacts.positions} of a memo's branch: an open-addressed table of 32-bit id hashes and positions that
 * doubles past three quarters full. A collection does not scan typed storage for pointers. A slot whose hash matches
 * answers only when the entry at its position in `branch` has the asked id, which holds because the ids of a branch's
 * entries never change and an append at the leaf pushes its entry onto `branch` before it sets that entry's position.
 * A journal's load checks no id field and the hash refuses `undefined` and `null`, so ids that are not strings go to a
 * Map, which answers them exactly.
 */
class BranchPositionTable implements BranchPositions {
	readonly #branch: readonly SessionEntry[];
	/** Slot `i` holds a hash at `2 * i` and a position plus one at `2 * i + 1`, 0 for an empty slot. */
	#slots: Uint32Array;
	#count = 0;
	/** Made for the first id that is not a string, so a session of string ids allocates none. */
	#others: Map<unknown, number> | undefined;

	constructor(branch: readonly SessionEntry[]) {
		this.#branch = branch;
		let capacity = MIN_POSITION_SLOTS;
		while (branch.length * 4 > capacity * 3) capacity *= 2;
		this.#slots = new Uint32Array(capacity * 2);
	}

	get(id: string): number | undefined {
		if (typeof id !== "string") return this.#others?.get(id);
		const slots = this.#slots;
		const mask = slots.length / 2 - 1;
		const hash = Bun.hash.xxHash32(id);
		for (let at = hash & mask; slots[2 * at + 1] !== 0; at = (at + 1) & mask) {
			if (slots[2 * at] !== hash) continue;
			const position = slots[2 * at + 1]! - 1;
			if (this.#branch[position]!.id === id) return position;
		}
		return undefined;
	}

	set(id: string, position: number): void {
		if (typeof id !== "string") {
			(this.#others ??= new Map<unknown, number>()).set(id, position);
			return;
		}
		const slots = this.#slots;
		const mask = slots.length / 2 - 1;
		const hash = Bun.hash.xxHash32(id);
		let at = hash & mask;
		for (; slots[2 * at + 1] !== 0; at = (at + 1) & mask) {
			if (slots[2 * at] === hash && this.#branch[slots[2 * at + 1]! - 1]!.id === id) {
				slots[2 * at + 1] = position + 1;
				return;
			}
		}
		slots[2 * at] = hash;
		slots[2 * at + 1] = position + 1;
		this.#count++;
		if (this.#count * 8 > slots.length * 3) this.#grow();
	}

	#grow(): void {
		const old = this.#slots;
		const slots = new Uint32Array(old.length * 2);
		const mask = slots.length / 2 - 1;
		for (let from = 0; from < old.length; from += 2) {
			if (old[from + 1] === 0) continue;
			let at = old[from]! & mask;
			while (slots[2 * at + 1] !== 0) at = (at + 1) & mask;
			slots[2 * at] = old[from]!;
			slots[2 * at + 1] = old[from + 1]!;
		}
		this.#slots = slots;
	}
}

/**
 * The active branch as {@link SessionEntryIndex} keeps it, with the positions its readers would otherwise scan for
 * ({@link BranchFacts}), built with the branch and extended with it on an append at the leaf.
 */
interface BranchMemo extends BranchFacts {
	leaf: string | null | undefined;
	generation: number;
	readonly branch: SessionEntry[];
	readonly compactions: number[];
	readonly positions: BranchPositionTable;
	readonly newestKept: Record<KeptWholeKind, number>;
	newestReset: number;
	notes: readonly number[];
	readonly requests: number[];
	/**
	 * Position in `branch` of its deepest fork, -1 for none, undefined until a scan finds it again. A fork stays one:
	 * the index only ever adds siblings and user turns.
	 */
	fork: number | undefined;
	/** The part of `branch` from a cut on ({@link SessionEntryIndex.branchViewFrom}), and what it was taken at. */
	fromCut?: {
		readonly start: number;
		readonly compactions: ReadCompactions["distinct"];
		readonly revision: number;
		readonly view: SessionEntry[];
	};
}

/** The facts of {@link BranchMemo} found by a walk over `branch`. */
function branchFactsOf(
	branch: readonly SessionEntry[],
): Pick<BranchMemo, "compactions" | "positions" | "newestKept" | "newestReset" | "notes" | "requests"> {
	const positions = new BranchPositionTable(branch);
	const compactions: number[] = [];
	const requests: number[] = [];
	let newestReset = -1;
	for (let index = 0; index < branch.length; index++) {
		const entry = branch[index]!;
		positions.set(entry.id, index);
		if (entry.type === "compaction") compactions.push(index);
		else if (entry.type === "reset_boundary") newestReset = index;
		if (isRolloverRequestEntry(entry)) requests.push(index);
	}
	return {
		compactions,
		positions,
		newestKept: newestKeptOnPath(branch),
		newestReset,
		notes: contextNotesEntriesRead(branch).map(entry => positions.get(entry.id)!),
		requests,
	};
}

/** Whether `entry` itself, not another entry of its id, lies on `memo`'s branch. */
function onBranch(memo: BranchMemo, entry: SessionEntry): boolean {
	const at = memo.positions.get(entry.id);
	return at !== undefined && memo.branch[at] === entry;
}

/** One instance of each registered {@link SessionEntryIndexKind}, by kind ({@link SessionManager.entryIndex}). */
type EntryIndexes = ReadonlyMap<SessionEntryIndexKind<SessionEntryIndexHooks>, SessionEntryIndexHooks>;

function freshEntryIndexes(entries: readonly SessionEntry[]): EntryIndexes {
	return new Map(sessionEntryIndexKinds().map(kind => [kind, kind.create(entries)]));
}

function noteEntry(indexes: EntryIndexes, entry: SessionEntry, position: number): void {
	for (const index of indexes.values()) index.note(entry, position);
}

function noteChanged(indexes: EntryIndexes, changed: Iterable<SessionEntry>): void {
	for (const entry of changed) for (const index of indexes.values()) index.changed?.(entry);
}

/** `targets`, adding each entry a patch or prune record looks up to `looked`. */
function targetsNoting(targets: EntryPatchTargets, looked: Set<SessionEntry>): EntryPatchTargets {
	return {
		get(id) {
			const target = targets.get(id);
			if (target) looked.add(target);
			return target;
		},
	};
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
	// (O(1)) instead of discarding it, and one that leaves the leaf where it
	// was keeps it. `branchView()` hands the memo out read-only and live: it
	// grows when such an insert lands, while a leaf change or rebuild starts a
	// fresh array (the old one is never mutated).
	#generation = 0;
	#branchCache: BranchMemo | undefined;
	/**
	 * Ids of entries that have a sibling and whose own subtree contains a user turn ({@link isUserRequestEntry}). Fork
	 * readers need only these marks. When an only child gains a sibling, {@link #holdsUserTurn} finds its state from
	 * the subtree. Recovery paths that drop a failed reply branch the session too, but leave no user turn behind, so
	 * they never read as forks.
	 */
	#withUserTurn = new Set<string>();
	#treePositionMemo: { generation: number; position: SessionTreePosition | undefined } | undefined;

	/** Empty the index, its fence too. */
	clear(): void {
		this.#entriesById.clear();
		this.#children.clear();
		this.#withUserTurn.clear();
		this.#labels.clear();
		this.#leaf = null;
		this.#usage = emptyUsageStatistics();
		this.#usageOrigins = {};
		this.#fence = undefined;
		this.#generation++;
		this.#branchCache = undefined;
	}

	/**
	 * Index `entries` afresh, fenced by `fence`; `each` is called with each entry and its position as the pass inserts
	 * it. Throws {@link SessionHistoryNotLoadedError} for a fenced index rebuilt without a fence: its walks would end at
	 * the cut. {@link clear} first drops the fence, once the entries before the cut are among `entries`.
	 */
	rebuild(
		entries: readonly SessionEntry[],
		fence?: PathFence,
		each?: (entry: SessionEntry, position: number) => void,
	): void {
		if (this.#fence && !fence) {
			throw new SessionHistoryNotLoadedError("rebuild the entry index without its fence at the cut");
		}
		this.clear();
		this.#fence = fence;
		for (let position = 0; position < entries.length; position++) {
			const entry = entries[position]!;
			this.insert(entry);
			each?.(entry, position);
		}
		this.settleLeaf(entries);
	}

	/** Fence the index's path walks at the cut of a session read from a compaction's cut on ({@link PathFence}). */
	setFence(fence: PathFence): void {
		this.#fence = fence;
		this.#generation++;
		this.#branchCache = undefined;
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
		const current =
			isNew && cache !== undefined && cache.generation === this.#generation - 1 && cache.leaf === previousLeaf;
		let extended = false;
		if (current && nextLeaf === entry.id && entry.parentId === previousLeaf && entry.parentId !== null) {
			const position = cache.branch.push(entry) - 1;
			// The part from the cut a reader holds grows in the same step, as the branch view it is part of does.
			cache.fromCut?.view.push(entry);
			cache.positions.set(entry.id, position);
			if (entry.type === "compaction") cache.compactions.push(position);
			const kind = keptWholeKindOf(entry);
			if (kind) cache.newestKept[kind] = position;
			if (entry.type === "reset_boundary") cache.newestReset = position;
			cache.notes = contextNotesReadAfter(cache.notes, entry, position);
			if (isRolloverRequestEntry(entry)) cache.requests.push(position);
			cache.leaf = entry.id;
			cache.generation = this.#generation;
			extended = true;
		} else if (
			current &&
			nextLeaf === previousLeaf &&
			nextLeaf !== entry.id &&
			// A walk from the leaf would now reach the entry only as the parent the branch's first entry lacks.
			cache.branch[0]?.parentId !== entry.id
		) {
			cache.generation = this.#generation;
		} else {
			this.#branchCache = undefined;
		}

		const bucket = this.#children.get(entry.parentId);
		if (bucket) {
			bucket.push(entry);
			// The only child until now gains a sibling: from here on a fork may count it.
			if (bucket.length === 2 && this.#holdsUserTurn(bucket[0]!)) this.#withUserTurn.add(bucket[0]!.id);
		} else this.#children.set(entry.parentId, [entry]);
		// A child indexed before its parent (an out-of-order journal) can already hold a user turn.
		const marksUserTurn = this.#holdsUserTurn(entry);
		const memo = this.#branchCache;
		const joins = marksUserTurn ? this.#markUserTurn(entry, extended ? undefined : memo) : undefined;
		// An extended branch can gain a fork only at the appended entry. A user turn that lands off the branch can make
		// one entry already on it a fork: the branch's child of the parent the newly marked entries join it at.
		if (extended && memo?.fork !== undefined && this.#forkBranches(entry)) memo.fork = memo.branch.length - 1;
		else if (joins !== undefined && memo?.fork !== undefined && joins > memo.fork) {
			if (this.#forkBranches(memo.branch[joins]!)) memo.fork = joins;
		}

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
	}

	/**
	 * Stop extending the issued branch view in place: the next insert starts a
	 * fresh memo. For inserts whose leaf move is undone right after, which must
	 * not grow a view held by callers.
	 */
	detachBranchView(): void {
		this.#branchCache = undefined;
	}

	/**
	 * Mark `entry` and its ancestors that have a sibling as holding a user turn, up to the first one marked already or
	 * the first ancestor that is a user turn itself: every ancestor of a user turn indexed before was marked then, or
	 * when it gained a sibling. With `memo`, the position in its branch of the entry whose siblings gained a newly
	 * marked one: the branch's child of the parent a newly marked entry off the branch hangs from, or the branch's root
	 * for a new root; undefined for none. An entry off the branch whose parent lies on it before the branch's end has a
	 * sibling there, so it is newly marked exactly when the walk passes it.
	 */
	#markUserTurn(entry: SessionEntry, memo?: BranchMemo): number | undefined {
		let joins: number | undefined;
		let cursor: SessionEntry | undefined = entry;
		// The bound ends a walk round a parent cycle of a corrupt journal.
		for (let steps = this.#entriesById.size; cursor && steps > 0; steps--) {
			if (this.#hasSibling(cursor)) {
				if (this.#withUserTurn.has(cursor.id)) break;
				this.#withUserTurn.add(cursor.id);
			} else if (cursor !== entry && isUserRequestEntry(cursor)) break;
			const parent: SessionEntry | undefined =
				cursor.parentId === null ? undefined : this.#entriesById.get(cursor.parentId);
			if (memo && joins === undefined && !onBranch(memo, cursor)) {
				if (parent) {
					const at = memo.positions.get(parent.id);
					if (at !== undefined && memo.branch[at] === parent && at + 1 < memo.branch.length) joins = at + 1;
				} else if (cursor.parentId === null && memo.branch[0]?.parentId === null) {
					joins = 0;
				}
			}
			cursor = parent;
		}
		return joins;
	}

	/** Whether `entry` shares its parent with another entry. */
	#hasSibling(entry: SessionEntry): boolean {
		const siblings = this.#children.get(entry.parentId);
		return siblings !== undefined && siblings.length > 1;
	}

	/**
	 * Whether `entry`'s subtree, itself included, holds a user turn: found down its line of only children, at a user
	 * turn, at a fork (whose branches {@link #withUserTurn} answers for) or at the line's end.
	 */
	#holdsUserTurn(entry: SessionEntry): boolean {
		let cursor = entry;
		for (let steps = this.#entriesById.size; steps > 0; steps--) {
			if (isUserRequestEntry(cursor)) return true;
			const children = this.#children.get(cursor.id);
			if (children === undefined || children.length === 0) return false;
			if (children.length > 1) return children.some(child => this.#withUserTurn.has(child.id));
			cursor = children[0]!;
		}
		return false;
	}

	/**
	 * Where the active leaf sits in the tree: the branch it is on at the deepest
	 * fork its path passes through, and the user turns on the newest
	 * continuation below it. Undefined at the tip of a session without forks;
	 * the same object while the position is unchanged.
	 */
	treePosition(): SessionTreePosition | undefined {
		const memo = this.#treePositionMemo;
		if (memo?.generation === this.#generation) return memo.position;
		const next = this.#computeTreePosition();
		const position = memo && sameTreePosition(memo.position, next) ? memo.position : next;
		this.#treePositionMemo = { generation: this.#generation, position };
		return position;
	}

	/** Compaction entries on the active branch: how many times its context was compacted. */
	compactionCount(): number {
		return this.#memo(true).compactions.length;
	}

	/** What the cold policy and the cut search read of the active branch ({@link BranchFacts}); unfenced. */
	branchFacts(): BranchFacts {
		return this.#memo(false);
	}

	/**
	 * The branches at the parent of `entry` that make it a fork: its own and each sibling whose subtree holds a user
	 * turn; undefined for fewer than two.
	 */
	#forkBranches(entry: SessionEntry): SessionEntry[] | undefined {
		const siblings = this.#children.get(entry.parentId);
		if (!Array.isArray(siblings) || siblings.length < 2) return undefined;
		const branches = siblings.filter(sibling => sibling === entry || this.#withUserTurn.has(sibling.id));
		return branches.length < 2 ? undefined : branches;
	}

	/** Position in `path` of its deepest fork ({@link #forkBranches}), -1 for none. */
	#deepestFork(path: readonly SessionEntry[]): number {
		for (let index = path.length - 1; index >= 0; index--) if (this.#forkBranches(path[index]!)) return index;
		return -1;
	}

	#computeTreePosition(): SessionTreePosition | undefined {
		const memo = this.#memo(true);
		memo.fork ??= this.#deepestFork(memo.branch);
		let branch: SessionTreePosition["branch"];
		if (memo.fork !== -1) {
			const entry = memo.branch[memo.fork]!;
			const branches = this.#forkBranches(entry)!.sort(entriesByTimestamp);
			branch = { index: branches.indexOf(entry) + 1, count: branches.length };
		}

		let ahead = 0;
		const seen = new Set<string>();
		let cursor = this.#leaf;
		while (true) {
			// An only child is taken unasked: it holds a user turn when any entry below it does, and a line that holds
			// none adds no turn to the count.
			const children = this.#children.get(cursor);
			const next =
				children?.length === 1
					? children[0]
					: children
							?.filter(child => this.#withUserTurn.has(child.id))
							.sort(entriesByTimestamp)
							.at(-1);
			if (!next || seen.has(next.id)) break;
			seen.add(next.id);
			if (isUserRequestEntry(next)) ahead++;
			cursor = next.id;
		}

		if (branch === undefined) return ahead === 0 ? undefined : { ahead };
		return { branch, ahead };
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

	usageSnapshot(): UsageStatistics {
		return { ...this.#usage };
	}

	pathTo(id: string | null | undefined = this.#leaf): SessionEntry[] {
		if (this.#fence && id && !this.#entriesById.has(id)) {
			this.#fence.crossed({ id, parentId: null } as SessionEntry);
		}
		// The memoized default-leaf branch stays private — callers may
		// sort/reverse/splice the result (the return type is SessionEntry[]),
		// so hand out a copy. Explicit fromId walks (rare) bypass the cache.
		if (id === undefined || id === this.#leaf) return this.branchView().slice();
		return this.#walk(id);
	}

	/** Assistant reply ending the turn at `leafId`, skipping any later side-channel entries. */
	predictionTurnId(leafId: string): string | undefined {
		const leaf = this.#entriesById.get(leafId);
		if (leaf?.type === "message" && leaf.message.role === "assistant") return leaf.id;
		const branch = leafId === this.#leaf ? this.branchView() : this.#walk(leafId);
		return branch.findLast(entry => entry.type === "message" && entry.message.role === "assistant")?.id;
	}

	/**
	 * The memoized active-leaf branch, without copying. Callers MUST NOT mutate it. Unfenced, internal folds read the
	 * loaded suffix without claiming it is a whole branch.
	 */
	branchView(fenced = true): readonly SessionEntry[] {
		return this.#memo(fenced).branch;
	}

	/**
	 * `branchView(false)` from `start`, the cut `compactions` give on it, to the leaf. The same array while the branch
	 * view, `start`, `compactions` and `revision` (the entries' body revision) hold; an insert that extends the branch
	 * view grows it at its end in the same step, so a holder sees what a holder of `branchView()` sees. A change of any
	 * of them gives a new array, and an array handed out changes only by that growth. Read-only for callers, as
	 * `branchView()`'s.
	 */
	branchViewFrom(start: number, compactions: ReadCompactions, revision: number): readonly SessionEntry[] {
		const memo = this.#memo(false);
		const { distinct } = compactions;
		const kept = memo.fromCut;
		if (
			kept?.start === start &&
			kept.revision === revision &&
			kept.compactions.length === distinct.length &&
			kept.compactions.every((compaction, index) => compaction?.entry === distinct[index]?.entry)
		) {
			return kept.view;
		}
		const view = memo.branch.slice(start);
		memo.fromCut = { start, compactions: distinct, revision, view };
		return view;
	}

	/**
	 * The branch memo, built by one walk from the leaf when the last one no longer holds. Fenced, it meets the fence
	 * where a walk would: a walk from the leaf ends early only at an entry whose parent the index lacks, which is the
	 * branch's first entry.
	 */
	#memo(fenced: boolean): BranchMemo {
		let memo = this.#branchCache;
		if (memo === undefined || memo.generation !== this.#generation) {
			const leaf = this.#leaf ? this.#entriesById.get(this.#leaf) : undefined;
			const branch = leaf ? branchPath(leaf, this.#entriesById) : [];
			let fork = -1;
			for (let index = branch.length - 1; index >= 0 && fork === -1; index--) {
				if (this.#forkBranches(branch[index]!)) fork = index;
			}
			memo = this.#branchCache = {
				leaf: this.#leaf,
				generation: this.#generation,
				branch,
				...branchFactsOf(branch),
				fork,
			};
		}
		const head = memo.branch[0];
		if (fenced && this.#fence && head?.parentId && !this.#entriesById.has(head.parentId)) this.#fence.crossed(head);
		return memo;
	}

	/**
	 * Find the branch facts again over the same branch, after held entries changed in place in a way that can change
	 * an input of theirs ({@link recheckBranchFacts}, or a change no announcement names).
	 */
	refreshBranchFacts(): void {
		const memo = this.#branchCache;
		if (memo !== undefined && memo.generation === this.#generation) {
			this.#branchCache = { ...memo, ...branchFactsOf(memo.branch) };
		}
	}

	/**
	 * Find the branch facts again when an in-place change of one of `changed` left them wrong for it
	 * ({@link branchFactsHoldFor}); an entry off the branch is in no fact.
	 */
	recheckBranchFacts(changed: Iterable<SessionEntry>): void {
		const memo = this.#branchCache;
		if (memo === undefined || memo.generation !== this.#generation) return;
		for (const entry of changed) {
			const position = memo.positions.get(entry.id);
			if (position === undefined || memo.branch[position] !== entry) continue;
			if (!branchFactsHoldFor(memo, entry, position)) {
				this.refreshBranchFacts();
				return;
			}
		}
	}

	#walk(leaf: string | null): SessionEntry[] {
		// Per-path visited set (in branchPath): a corrupt cyclic parentId chain must stop at
		// the FIRST repeated id (a bare depth cap of `size` still duplicates
		// entries when unrelated entries inflate the index — e.g. a self-cycle
		// plus one unrelated entry yields [entry, entry]).
		const cursor = leaf ? this.#entriesById.get(leaf) : undefined;
		return cursor ? branchPath(cursor, this.#entriesById, this.#fence) : [];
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
 * Opaque handle for ownership held during a transactional session change (see
 * {@link SessionManager.takeSessionClaim}, {@link SessionManager.commitSessionClaim},
 * {@link SessionManager.restoreSessionClaim}, and {@link SessionManager.reserveNewSessionId}).
 */
export interface SessionClaimHandle {
	readonly sessionId: string;
}

/** An explicit new id held before a live session's teardown; {@link SessionManager.newSession} consumes it. */
export interface NewSessionClaim extends SessionClaimHandle, Disposable {
	readonly sessionFile: string;
	readonly timestamp: string;
}

/**
 * This process's ownership claim on one session. `release` is unset while another live process
 * holds the session, once the claim was given up, and once it was lost. `refs` counts
 * `#sessionClaim`, every unsettled switch or new-session handle in `#switchClaims`, and an
 * earlier-session append authorized by that same manager. Each holder releases only its own
 * counted reference.
 */
interface OwnedSessionClaim {
	readonly sessionId: string;
	file: string;
	release: (() => void) | undefined;
	refs: number;
}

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
	settled: boolean;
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

interface SessionManagerStateSnapshot {
	cwd: string;
	sessionDir: string;
	sessionStorageDirs: readonly string[];
	sessionId: string;
	sessionName: string | undefined;
	titleSource: SessionTitleSource | undefined;
	sessionFile: string | undefined;
	archiveRestoreNotice?: SessionArchiveRestoreNotice;
	archiveLineage?: ArchiveRestoreLineage;
	expectedDiskSize: number | null;
	titleUpdatedAt: string;
	journal: Journal;
	/** See `#editsUnpublished`. */
	editsUnpublished: boolean;
	hasTitleSlot: boolean;
	onDisk: boolean;
	needsRewrite: boolean;
	/** Entries and bytes the session file durably held, when that was known exactly. */
	durable: { count: number; size: number } | undefined;
	draftOnlySessionCleanupArmed: boolean;
	fallbackRuntimeOnly: boolean;
	fallbackSessionDir: string | undefined;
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
	provenanceWholeRevision: number;
	provenancePatchRevision: number;
	provenanceInvalid: boolean;
	lineMaskEpochs: ReadonlyMap<SessionEntry, EntryMaskProvenance | undefined>;
	recordMaskEpochs: ReadonlyMap<SessionEntry, EntryMaskProvenance | undefined>;
	patchMasks: ReadonlyMap<SessionEntry, PatchedEntryMask | undefined>;
	untrustedEntries: ReadonlySet<SessionEntry>;
	acceptedEntryPatchRevisions: ReadonlyMap<SessionEntry, number>;
	/** Ids of the entries whose line on disk holds {@link TRANSCRIPT_READ_CAP} bytes or more. */
	oversizedLines: ReadonlySet<string>;
	/** The store the cold ones among `entries` were written to; shared with the manager that captured them. */
	coldStore: ColdEntryStore | undefined;
	/** The model the cut was last computed for, which the agent's context was built for. */
	coldCutModel: Model | undefined;
	/** What the entries before the cut give a session read from its newest compaction on (see `#history`). */
	history: SessionHistory | undefined;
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
	/** The entry indexes, noted in the load's pass ({@link SessionManager.entryIndex}). */
	entryIndexes: EntryIndexes;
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
}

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
}

/** The entries of a session from a compaction's cut on, as `SessionManager.#loadTranscriptTail` read them. */
interface TranscriptTail {
	header: SessionHeader;
	titleSlot: SessionTitleUpdate | undefined;
	/** The records from the cut's first entry on, in file order, as read. */
	entries: readonly FileEntry[];
	/** The session's size as the read observed it. */
	size: number;
	history: SessionHistory;
}

/** How {@link SessionManager.forkFrom} turns each source entry into one of the fork's. */
interface ForkEntryOptions {
	resetInheritedCost?: boolean;
}

/** Where `SessionManager.#loadTranscript` reads a transcript from and what it does to each entry. */
interface TranscriptLoadOptions {
	throwIfMissing?: boolean;
	/** Request a raw-byte fingerprint of this many post-header bytes, not a transcript read cap. */
	contentSnapshotBytes?: number;
	fork?: ForkEntryOptions;
	/**
	 * The transcript already read whole (a small file `probeSessionFile` loaded, right after it read the path by its
	 * key): visited instead of reading it again.
	 */
	preloaded?: SessionLoadResult;
	/** Read the transcript afresh by its key, bringing the store's view of the path up to date from that read. */
	refresh?: boolean;
}

interface DiskQueueOptions {
	ignoreEpoch?: boolean;
	epoch?: number;
}

/** A {@link SessionManager.dropSession} of the current session file whose delete has not settled. */
interface PendingDrop {
	sessionFile: string;
	/** A full rewrite was skipped while the delete ran; a failed delete runs it. */
	deferredRewrite: boolean;
	/** A title-slot write was skipped while the delete ran; a failed delete writes the current title. */
	titleHeld: boolean;
	settled: PromiseWithResolvers<void>;
}

/** A fenced rewrite published, was superseded, or handed its write conflict to queued recovery. */
type FencedRewriteOutcome = "published" | "skipped" | "handedOver" | "appends";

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
}

interface AtomicEntryBatch {
	collecting: boolean;
	entryIds: Set<string>;
	deferredNotifications: SessionEntry[];
	preBatchLeafId: string | null;
	externalLeafChanged: boolean;
	externalLeafId: string | null;
}

/**
 * The state a full-file body was serialized from, cheap to compare against
 * the live state. Entries change only by append, array replacement (which
 * bumps the entries generation), or an in-place update announced through
 * `notifyBodyMutated()` (also called by `rewriteEntries()`), `notifyPruned()`
 * or `patchEntries()` (which bump the revision); the title slot and header are
 * small and compared by value.
 */
interface SessionBodyStamp {
	generation: number;
	entryCount: number;
	revision: number;
	/** Serialized title slot and header lines. */
	prefix: string;
	layout: SessionLineLayout;
}

interface SessionLineLayout {
	readonly lines: Map<string, StoredSessionLine>;
	readonly maskEpochs: Map<string, StoreMaskEpoch>;
	readonly resumes: Map<string, ResumeRecord | undefined>;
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
	readonly confirmedAhead: Map<number, { end: number; bytes: number }>;
}

/** A frontier proving the first `count` entries of `generation` occupy exactly `size` bytes, with nothing pending. */
function durableFrontier(generation: number, count: number, size: number): DurableFrontier {
	return {
		generation,
		confirmed: count,
		confirmedSize: size,
		issued: count,
		issuedSize: size,
		confirmedAhead: new Map(),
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
		if (patchedEntryIds(records[index]!).some(id => !fromCut.has(id))) return true;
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

/** Entries another writer added to the session file, and where they sit in it (see `#foreignEntryScan`). */
interface ForeignEntries {
	foreign: SessionEntry[];
	at: number;
	/** How many of this manager's entries, in order from the first, the file holds before them. */
	shared: number;
	extendsFrontier: boolean;
	/** For a copy that only appends ({@link SessionManager.#appendsOnly}): the ids of its entries the file holds. */
	held?: ReadonlySet<string>;
}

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
	 * What the last whole pass over `lines` gave, for a body whose file this manager expects absent: the bytes a store
	 * sent, until a read-back goes over the lines again (see {@link SessionManager.#unansweredFirstPublishes}).
	 */
	readonly sent: SessionBodyDigest | undefined;
}

/**
 * A body's UTF-8 byte length and {@link snapshotFingerprint}, which {@link chunksMatchBody} and a
 * {@link StoredTranscriptState} compare a stored read with.
 */
interface SessionBodyDigest {
	readonly bytes: number;
	readonly fingerprint: string;
}

/** What whole writes that expected no file at `file` sent, while it is unknown whether one of them landed. */
interface UnansweredFirstPublishes {
	readonly file: string;
	readonly bodies: SessionBodyDigest[];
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
 * Whether `loaded` still describes the current session object without parsing
 * it again. Size, mtime, and inode are not authoritative (an in-place rewrite
 * can keep all three, and an indexed backend's stat reads only its local
 * index), and neither are display bytes (a title slot laid over a stored
 * header hides a change to it), so this compares the fingerprint of the
 * current stored bytes and title with the one taken while parsing
 * ({@link sessionSnapshotFingerprint}). A session that is gone throws ENOENT.
 */
async function sessionSnapshotIsCurrent(
	storage: SessionStorage,
	filePath: string,
	loaded: SessionLoadResult,
): Promise<boolean> {
	if (loaded.sourceFingerprint === undefined) return false;
	return (await sessionSnapshotFingerprint(filePath, storage)) === loaded.sourceFingerprint;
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
 * This session moved to a new file and keeps saving there. Not a failure:
 * nothing is latched. Delivered through {@link SessionManager.onPersistenceNotice}.
 */
export interface SessionPersistenceNotice {
	/**
	 * `"open-elsewhere"`: another live omp process wrote `from` first and still
	 * has it open, so this process saves its entries elsewhere instead of mixing
	 * them into that file. `"replaced"`: `from` changed on disk and no longer
	 * reads as this session's journal, so it is left untouched. `"contested"`:
	 * a writer without the ownership lease kept changing `from` through every
	 * read-back-and-retry pass, so this session stops racing it.
	 */
	reason: "open-elsewhere" | "replaced" | "contested";
	/** The session file this session was saving to. */
	from: string;
	/** The fresh sibling it saves to from now on: same directory, a new session id whose `parentSession` is the old one. */
	to: string;
}

/** The transcript is readable; these artifact sources remain protected until recovery completes. */
export interface SessionArchiveRestoreNotice {
	reason: "archive-recovery";
	sessionFile: string;
	archiveFile: string;
	unrestoredArtifacts: string[];
	notRestored: string[];
	restoreCommand: string;
}

export type SessionStorageNotice = SessionPersistenceNotice | SessionArchiveRestoreNotice;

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

/** What an `OMP_SESSION_EXCLUSIVE=1` stop knows of its cause when it starts. */
interface ExclusiveStopDetail {
	/** The holder the caller already knows: a refused claim's, as its wait heard it while that holder's lease was live. */
	holder?: SessionClaimHolder;
	/** The reason in words, in place of the reason's default. */
	why?: string;
	/**
	 * Set when a claim the storage refused stops the session: whether its final attempt was locked out (see
	 * `SessionAcquireOptions.onLockedOut`).
	 */
	refusedClaim?: { lockedOut: boolean };
}

/**
 * The cause an `OMP_SESSION_EXCLUSIVE=1` stop prints after `Session <id> stops (<reason>): `, from `why`, the
 * holder its lease row names (`holder`, `undefined` when the stop found none: no row, or a read that failed or
 * timed out, which the text does not tell apart) and, for a refused claim, how its final attempt ended. Database
 * lock contention on the final attempt is reported whatever the row says, and a holder whose heartbeat expired is
 * never called one that holds the lease: when `why` is the reason's default wording (`defaultWhy`), which claims a
 * live holder, an expired holder gets a neutral reason instead; a specific reason (a takeover) is kept. `lastSeen`
 * marks a holder the claim's wait heard because the stop could not read the row.
 */
export function exclusiveStopText(
	why: string,
	holder: SessionClaimHolder | undefined,
	options: { refusedClaim?: { lockedOut: boolean }; lastSeen?: boolean; defaultWhy?: boolean } = {},
): string {
	const row = holder
		? `host ${holder.host}, pid ${holder.pid}${holder.expired ? ", whose heartbeat has expired" : ""}${options.lastSeen ? ", as last seen while waiting" : ""}`
		: undefined;
	const names = row ? `its lease row names ${row}` : "the stop could not name its lease's holder";
	if (options.refusedClaim?.lockedOut) return `database lock contention blocked its final claim attempt; ${names}`;
	if (options.refusedClaim && (!holder || holder.expired)) return `its claim was refused; ${names}`;
	if (options.defaultWhy && holder?.expired) return `this process does not hold its lease (${row})`;
	return row ? `${why} (${row})` : why;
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
 * Result of reserving a launcher-chosen session id before publishing its session. `stored-elsewhere`: under a store's
 * claim, before anything is published, another stored session holds the id where the lookup does not open it (a copy
 * under another machine's sessions root). A store without claims reports that as `owned-elsewhere`.
 */
export type SessionIdCreation =
	| { status: "created"; manager: SessionManager }
	| { status: "held" }
	| { status: "owned-elsewhere" }
	| { status: "stored-elsewhere" };

/**
 * A count of a transcript's entries toward its "unindexed" verdict: it has
 * non-header entries and none of them has an id, so it may predate ids
 * altogether (see migrateToCurrentVersion).
 */
class UnindexedCount {
	#sawEntry = false;
	#sawId = false;

	/** Counts `entry`; true when it is a non-header entry with an id, which settles the verdict as false. */
	add(entry: FileEntry): boolean {
		if (entry.type === "session") return false;
		this.#sawEntry = true;
		if (lacksEntryId(entry)) return false;
		this.#sawId = true;
		return true;
	}

	/** The verdict on the entries counted so far. */
	get unindexed(): boolean {
		return this.#sawEntry && !this.#sawId;
	}
}

/**
 * What opening or switching to a requested file must do about archive recovery.
 * `live` is an availability fallback: recovery failed or its state is unknown, but
 * the requested live file has a readable session header. Its `failure` is thrown
 * if the fresh load fails, so a fallback never mints a blank session.
 */
type SessionRecovery =
	| { kind: "none" }
	| { kind: "restored"; restored: RestoredSession }
	| { kind: "live"; failure: Error };

/**
 * Reducer reads for a session this manager opens. Only a memory backend reads the memory transcript, and its live state
 * keeps a journal item for every entry it folds, so sharing the first fold with it would keep an unused journal in a
 * session without a memory backend. A memory backend folds it on its own first read; the other core reducers share
 * their first fold.
 */
function openReducerReads(): SessionReducerReads {
	return new SessionReducerReads(coreReducers().filter(reducer => reducer !== memoryTranscriptReducer));
}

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
 * On file and memory storage, a concurrent completed append supersedes an
 * in-place atomic rewrite with a synchronous full-body rewrite. Its
 * `commitGuard` then refuses to clobber the fresher body. Indexed appends wait
 * for the publish and extend its confirmed body instead.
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
		"base-rule-changed": 0,
		"encoded-state-literal": 0,
		"state-decode-failed": 0,
		"patch-source-changed": 0,
		"restored-provenance": 0,
		"foreign-session": 0,
	};
	/** Complete-history rebuilds after the base-state literal or rule-identity check rejects a base; not record omissions. */
	static readonly storeMaskRecordFallbacks = {
		"base-state-literal": 0,
		"base-rule-changed": 0,
		"encoded-state-literal": 0,
		"state-decode-failed": 0,
	};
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
	/** Where a new session goes during a fallback; unset, the default directory of the runtime cwd. */
	#fallbackSessionDir: string | undefined;
	#sessionDir: string;
	// A picked session file may sit beside project source. Its inferred parent
	// is not a storage directory; only directories designated for sessions are.
	#sessionStorageDirs: readonly string[];
	readonly #persist: boolean;
	readonly #storage: SessionStorage;
	readonly #blobs: BlobStore;
	/**
	 * history.db holding this session's idle recap journal; undefined: the
	 * process agent dir's, resolved on every write. See {@link setRecapJournalPath}.
	 */
	#recapJournalPath: string | undefined;

	#sessionId = "";
	#archiveLineage: ArchiveRestoreLineage | undefined;
	/**
	 * Every session this manager went on from, by session id: the file it last left that session at,
	 * and the order mark of that leave. See {@link getLeftSessions}.
	 */
	readonly #leftSessions = new Map<string, { file: string; mark: number }>();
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
	#branchNavigationRevision = 0;
	/** Bumped by in-place entry updates, which a {@link SessionBodyStamp} cannot otherwise see. */
	#bodyRevision = 0;
	/**
	 * Bumped with {@link #bodyRevision} by every in-place update but a prune's ({@link notifyPruned}), which changes
	 * nothing a core reducer folds: the key of the core reducers' cached states ({@link readReducer}).
	 */
	#coreFoldRevision = 0;
	/** Bumped each time the entries are read in whole ({@link loadRevision}). */
	#loadRevision = 0;
	/** Bumped each time the entries are replaced by entries read in whole ({@link readRevision}). */
	#readRevision = 0;
	/**
	 * The session reducers' states over this session's entries ({@link readReducer}), replaced with each session this
	 * manager opens ({@link openReducerReads}).
	 */
	#reducerReads = openReducerReads();
	/** The entries of `ids` from this manager's index, for a reducer state that names them ({@link readReducer}). */
	readonly #readEntries: SessionEntryReader = ids => ids.map(id => this.#index.get(id));
	#sessionFile: string | undefined;
	/**
	 * The file {@link dropSession} deleted while it was current ({@link #endDroppedSessionFile}): a close after the
	 * drop drains that path, its delete and its claim's release, not every path of the store.
	 */
	#droppedSessionFile: string | undefined;
	#header!: SessionHeader;
	#titleUpdatedAt = "";
	#hasTitleSlot = true;
	#entriesArray: SessionEntry[] = [];
	/** The registered entry indexes over `#entries` ({@link entryIndex}); replaced with every replacement of the list. */
	#entryIndexes = freshEntryIndexes(this.#entriesArray);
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
	 * {@link #staleColdBoundary} when it adopts a model, {@link #coldRulesMoved}
	 * when a named change moved what the cut keeps whole, and
	 * {@link #resetColdCut} when asked; cleared by {@link buildSessionContext}
	 * once the build that applies the cut made its entries whole and returned.
	 */
	#coldCutStale = false;
	/**
	 * Where the cut last applied lay on the branch, by a context build or a re-cool that decided every entry: its index
	 * and that of the oldest compaction a build reads ({@link ColdRules}). Unset until one applies it.
	 */
	#appliedCut: { readonly cut: number; readonly firstReadCompaction: number } | undefined;
	/**
	 * The entries changes named since the cut was last checked ({@link #coldRulesMoved}). The check drains it; the
	 * re-cool candidates keep each entry until a re-cool, so a build after every change checks only the new one.
	 */
	readonly #uncheckedChanges = new Set<SessionEntry>();
	/**
	 * What the last re-cool, or the last cut a context build applied, left ({@link recoolEntries}): the entry list and
	 * its length then, and the entries the cut kept whole by position. Unset until one of them runs, and when the cold
	 * store is replaced.
	 */
	#recooled:
		| { readonly entries: SessionEntry[]; readonly length: number; readonly kept: ReadonlySet<SessionEntry> }
		| undefined;
	/** The entries the next re-cool checks beyond those appended since: made whole by a write, or not stored. */
	readonly #recoolCandidates = new Set<SessionEntry>();

	/** A full body reached the session file and nothing has replaced it since; crosses the lazy file-creation gate. */
	#fileIsCurrent = false;
	/**
	 * Content or header changes no full rewrite has published yet (load
	 * migration or sanitize, `rewriteEntries()`, header edits, a new file).
	 * Appends never wait for it: the next full rewrite carries it, and while a
	 * rewrite a PostgreSQL lease fence timeout refused is owed, the next append
	 * queues that rewrite ({@link #owesLeaseFenceRewrite}).
	 */
	#rewriteRequired = false;
	/** What the session file durably holds; appends extend it and anything else republishes. */
	#durable: DurableFrontier | undefined;
	/** Outstanding confirmations of appends a deferring backend accepted. */
	readonly #pendingAppendConfirmations = new Set<Promise<void>>();
	/** Only a whole rewrite makes the file hold the entries as they are: one was edited in place since the last rewrite. */
	#editsUnpublished = false;
	#journal: Journal = {};
	/**
	 * The session whose journal this manager, a copy, was handed while the host left it ({@link cloneCurrentSession}), for
	 * the output of a command still running. A stored entry there is the host's: it can come back and change one, or mask
	 * it by the secrets of a project this copy is not in.
	 */
	#handedId: string | undefined;
	/** A caller asked for a whole body ({@link rewriteEntries}) that has not landed yet. */
	#askedWhole = false;

	/**
	 * What was unsaved when this session refused to be left: the entries generation and length then, and the in-place
	 * edits ({@link #bodyRevision}); a second call for the same state leaves anyway. Without `revision`, which a failed
	 * {@link dropSession} leaves out, an unsaved edit goes too. `logged`: the log names the edit it is left without.
	 */
	#refusedSessionSwitch: { generation: number; count: number; revision?: number; logged?: true } | undefined;
	/** The state in which the store had confirmed everything of this session, or what a second call gives up. */
	#savedToLeave: { generation: number; count: number; revision: number } | undefined;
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
	 * This manager's first publishes of its session file whose answer it never got: one of them may have landed. The
	 * next write that finds a file there goes on from it only where it holds exactly one of these bodies
	 * ({@link #recoverOwnFirstPublish}).
	 */
	#unansweredFirstPublishes: UnansweredFirstPublishes | undefined;
	/**
	 * A write owed after {@link seal}, which refuses it: a deferred publish's
	 * confirmation found the transcript had outgrown the body it confirmed, or
	 * the scope load that unsaved entries waited for ({@link #startScopeLoad})
	 * landed. {@link close} publishes the transcript once its drain settles.
	 */
	#closeOwesPublish = false;
	/**
	 * The subagent transcript whose write the lease fence refused because its parent's lease is another holder's
	 * (see #noteDiskFailure). Such a transcript neither moves off nor stops, so {@link close} publishes nothing of it.
	 * Only a refusal of the current file sets it, and it names the current file or nothing: cleared once a write of
	 * this manager lands, and whenever the manager adopts a file or goes on in another one.
	 */
	#parentLeaseRefusedFile: string | undefined;
	/** Lazy gate crossed (ensureOnDisk / loaded file): every entry must persist from now on. */
	#forceFileCreation = false;
	/**
	 * Armed only when this manager observed a draft sidecar lifecycle that
	 * materialized an otherwise metadata-only session file, or by
	 * dropOnCloseIfEmpty() (ACP session/close). Other explicit ensureOnDisk()
	 * records (ACP session/new, handoff) must survive close().
	 */
	#draftOnlySessionCleanupArmed = false;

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
	/** The send the store queue started for this session, while it runs (see {@link #sendOnce}). */
	#storeSend: Promise<void> | undefined;
	/** The sends of a write a lock of the lease row keeps out, from its first refusal until its entries are stored. */
	#lockWait: LeaseLockWait | undefined;
	/** Settles once a move of this session (see {@link #moveTo}) has landed or rolled back. */
	#relocation: Promise<void> | undefined;
	/** Closes of this manager now running: while one runs, no landed write chooses it for a send. */
	#runningCloses = 0;
	/**
	 * The whole rewrite a synchronous write queued for {@link #rewriteAtomically}: one of a session read from its
	 * newest compaction's cut on, which reads the entries before the cut first (see {@link #rewriteWithHistory}), or
	 * one an append queued while a rewrite a PostgreSQL lease fence timeout refused is owed
	 * ({@link #owesLeaseFenceRewrite}). Never rejects: its failure is latched as any write's is. Flush, close and a
	 * session switch wait for it.
	 */
	#pendingWholeRewrite: Promise<void> | undefined;
	/**
	 * The lock wait that {@link #pendingWholeRewrite} is a send of, whose deadline can stop it; unset for a rewrite that
	 * an ordinary write queued or joined.
	 */
	#pendingRewriteWait: LeaseLockWait | undefined;
	/** Sealed by {@link releaseRetainedEntries}: every later append/title/rewrite is a dropped no-op. */
	#released = false;
	/** Set by {@link releaseRetainedEntries}: `#entries` was cleared, so `#serializeBody()` is no longer authoritative. */
	#entriesReleased = false;
	/**
	 * Set by {@link seal} with `keepEntries`: the end of a hold does not release the entries, and close
	 * retains the cold store for its owner.
	 */
	#keepsEntries = false;
	/** A failed close kept its cold store open until `releaseRetainedEntries`. */
	#closeLeftColdStore = false;
	/** Serializes async disk work (flush/close/atomic rewrite). Appends are synchronous and bypass it. */
	#diskTail: Promise<void> = Promise.resolve();
	#diskFailure: Error | undefined;
	#diskFailureLogged = false;
	/** Lease check timeouts already latched, which the store's drain can hand out again. */
	readonly #notedLockTimeouts = new WeakSet<Error>();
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
	/** A fenced indexed rewrite canceled by seal can still owe content after its waiting entries are appended. */
	#sealSupersededRewrite = false;
	/**
	 * Active {@link moveTo} relocation. Concurrent completed appends write a
	 * full body to the live path, which its `phase` decides
	 * ({@link #liveRelocationWritePath}). Never recreates a vacated source.
	 * `null` outside an active relocation.
	 */
	#sessionFileRelocating: SessionFileRelocation | null = null;
	/** Atomic entry batch currently staged for a full-file commit. */
	#atomicEntryBatch: AtomicEntryBatch | undefined;

	#artifactManager: ArtifactManager | null = null;
	#artifactManagerLocalRoot: string | null = null;
	#adoptedArtifactManager: ArtifactManagerApi | null = null;

	#suppressBreadcrumb = false;
	/** `secrets.maskSessionStore` and agent dir of the session this manager writes for ({@link setStoreMasking}). */
	#storeMasking: StoreMaskingBinding | undefined;
	/**
	 * Client this process serves, from `PI_SESSION_ORIGIN` (the Chrome extension's native host sets `chrome`): stamped
	 * on every session file the manager starts, and such a process writes no terminal breadcrumb, so `--continue`
	 * in a terminal never picks its sessions.
	 */
	readonly #origin: SessionOrigin | undefined;
	/**
	 * Shared provenance cell for the current journal; shared with snapshots and handover clones, preserved
	 * across moves, rollbacks, same-journal reloads, and reclaims, and replaced for a new or unrelated journal.
	 */
	#journalProvenance: JournalProvenance = createJournalProvenance();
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
	#locationChangedCallbacks = new Set<() => void>();
	#persistenceErrorCallbacks = new Set<(error: Error) => void>();
	#persistenceNoticeCallbacks = new Map<(notice: SessionStorageNotice) => void, boolean>();
	/** Move history plus the current incomplete-archive latch, replayed to eligible subscribers. */
	#persistenceNotices: SessionStorageNotice[] = [];
	/**
	 * This process's ownership claim on the session it last wrote or opened
	 * for writing, keyed by session id so every path to the journal meets it.
	 * `release` is unset while another live process holds the session, after
	 * {@link close} gave the claim up, and once the claim was lost.
	 */
	#sessionClaim: OwnedSessionClaim | undefined;
	/**
	 * Claims held by transactional switches and explicit new-session reservations. A switch holds its
	 * outgoing claim until {@link commitSessionClaim} or {@link restoreSessionClaim} settles it; a
	 * new-session reservation holds the incoming claim until reset consumes it or its handle is disposed.
	 * Nested switches may share one claim. {@link close} gives them all up, so a closed manager keeps no lease.
	 */
	readonly #switchClaims = new Map<SessionClaimHandle, OwnedSessionClaim>();
	/** The id the session had in each notice's `from`, for a move to a sibling under a new id ({@link movedOffSessionId}). */
	readonly #movedOffSessionIds = new WeakMap<SessionPersistenceNotice, string>();
	/** The exclusive stop, announced before a failed flush or close reports its unsaved entries. */
	#exclusiveStop: { error: SessionExclusiveStopError; announced: Promise<void>; dropped: boolean } | undefined;
	/**
	 * Entries a load read from storage, by generation rather than by the array, so a replaced transcript stays
	 * collectable; a load proves entries even when it owes migration. A confirmed write moves the durable frontier.
	 */
	#storedEntries: { file: string; generation: number; count: number } | undefined;
	/**
	 * Set while this manager holds its session from a compaction's cut on: what the entries before the cut give it,
	 * and where {@link loadHistory} reads them. `#entries` then holds the entries from the cut on, and every count of
	 * them (the durable frontier, {@link #storedEntries}) counts from the cut.
	 */
	#history: SessionHistory | undefined;
	/** The {@link loadHistory} of {@link #history} in flight. */
	#historyLoad: Promise<void> | undefined;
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
	/** Queued-write conflicts recovered since the last confirmed publish; past the bound the session moves off as contested. */
	#queuedConflictRecoveries = 0;
	/**
	 * The session file while a write conflict's recovery has yet to read what it holds: its read got no answer. The next
	 * write, flush or close reads it again.
	 */
	#unreadFile: string | undefined;
	/** The files this manager moved off, so a conflict a write to one reports retries at the sibling it went on in. */
	readonly #movedOffFrom = new Set<string>();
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
	 * {@link #moveOffSessionFile}, {@link createBranchedSession}). Never rejects.
	 */
	#pendingArtifactCopy: { sessionFile: string; done: Promise<void> } | undefined;

	private constructor(
		cwd: string,
		sessionDir: string,
		persist: boolean,
		storage: SessionStorage,
		sessionStorageDirs?: readonly string[],
		coldStore: boolean = persist,
	) {
		this.#cwd = cwd;
		// Absolute, so session files (and `PI_SESSION_FILE` in bash and eval) stay
		// valid after a command changes directory: `--session-dir` may be relative.
		this.#sessionDir = sessionDir ? path.resolve(sessionDir) : sessionDir;
		this.#sessionStorageDirs = sessionStorageDirs ?? (persist && this.#sessionDir ? [this.#sessionDir] : []);
		this.#persist = persist;
		this.#storage = storage;
		// A storage that keeps blobs beside the local store (SQL) gets each one a session
		// persists and cannot draw again, landed before the transcript write that names it.
		this.#blobs = new BlobStore(getBlobsDir(), storage.blobTier);
		this.#origin = parseSessionOrigin($env.PI_SESSION_ORIGIN);
		this.#coldStoreEnabled = coldStore;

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
		if (this.#suppressBreadcrumb || this.#origin) return;
		writeTerminalBreadcrumb(cwd, sessionFile, fresh, {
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
		this.#unreadFile = undefined;
		this.#endLockWait();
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
	 * once per failure episode, so the agent is warned once, and of a write a
	 * lock of the lease row refused only once no later send can store it (see
	 * {@link #awaitsLock}).
	 */
	#noteDiskFailure(errorLike: unknown): Error {
		// A write the lease fence refused is no storage failure: the claim is lost, and the loss moves or stops the
		// session (see #onSessionClaimLost); a subagent transcript follows its parent. Once a main session is sealed
		// (a dispose's close), nothing moves or stops it any more, so the entries a write of its file carried are lost:
		// that refusal is the failure close() reports. A stopped session reports through its stop. A subagent
		// transcript (its path under its parent's stem) never takes that path, sealed or not: its claim is its parent's
		// lease, which it neither moves off nor stops.
		if (errorLike instanceof SessionLeaseLostError) {
			const file = this.#sessionFile;
			// A publish queued for a file this manager has since left can be refused after the switch: that refusal
			// says nothing of the current file.
			const ofCurrentFile = !!file && path.resolve(errorLike.path) === file;
			const root = file ? sessionLeaseRoot(file) : undefined;
			const subagent = !!file && !!root && path.resolve(file).startsWith(`${root.stem}${path.sep}`);
			if (subagent && ofCurrentFile) this.#parentLeaseRefusedFile = file;
			if (this.#followParentMove() || subagent || !this.#released || this.#exclusiveStop || !ofCurrentFile) {
				return errorLike;
			}
		}
		// A queued write's conflict a recovery took over is no failure either (see #recoverQueuedConflict).
		if (errorLike instanceof Error && this.#takenOverConflicts.has(errorLike)) return errorLike;
		const error = toError(errorLike);
		if (error instanceof SessionLeaseFenceTimeoutError) {
			if (this.#notedLockTimeouts.has(error)) return error;
			this.#notedLockTimeouts.add(error);
		}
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
		forgetExternalizedBlobs(this.#blobs);

		if (!this.#awaitsLock(error)) this.#reportDiskFailure(error);

		return this.#diskFailure;
	}

	/** Tell the log and the observers of `error`, once per failure episode. */
	#reportDiskFailure(error: Error): void {
		if (this.#diskFailureLogged) return;
		this.#diskFailureLogged = true;
		logger.error("Session persistence error.", {
			sessionFile: this.#sessionFile,
			error: error.message,
			stack: error.stack,
		});
		this.#notifyPersistenceErrorObservers(error);
	}

	/**
	 * Whether a later send can still store what `error` kept out, so that it is not reported yet: a lock of the lease row
	 * refused a write of this claimed session, and the deadline of the first such refusal has not passed. That first one
	 * opens the {@link LeaseLockWait} and starts its sends; an atomic batch and a close send for themselves (see
	 * {@link #untilLockGone}). Any other failure ends the wait.
	 */
	#awaitsLock(error: Error): boolean {
		const file = this.#sessionFile;
		if (!(error instanceof SessionLeaseFenceTimeoutError) || this.#lockWait?.file !== file) this.#endLockWait();
		if (!(error instanceof SessionLeaseFenceTimeoutError) || !file) return false;
		const { retryUntil } = error;
		if (!this.#lockWait) {
			if (
				retryUntil === undefined ||
				this.#heldBasis ||
				path.resolve(error.path) !== path.resolve(file) ||
				!this.#shouldHaveSessionFile() ||
				this.#holdsEveryEntry()
			)
				return false;
			this.#storage.boundLeaseWait?.(file, retryUntil);
			this.#lockWait = { file, until: retryUntil, refusals: 0, sends: undefined, ended: new AbortController() };
		}
		const wait = this.#lockWait;
		wait.refusals++;
		if (performance.now() >= wait.until) return false;
		if (!wait.sends && !this.#atomicEntryBatch && this.#runningCloses === 0) {
			wait.sends = this.#sendBehindLock(wait).finally(() => {
				wait.sends = undefined;
			});
		}
		return true;
	}

	#endLockWait(): void {
		const wait = this.#lockWait;
		if (!wait) return;
		this.#lockWait = undefined;
		wait.ended.abort();
		this.#storage.boundLeaseWait?.(wait.file, undefined);
	}

	/** Whether a send for `wait` may still start: the wait goes on, at the session's file, before its deadline. */
	#maySendFor(wait: LeaseLockWait): boolean {
		return this.#lockWait === wait && wait.file === this.#sessionFile && performance.now() < wait.until;
	}

	/**
	 * Whether a send for `wait` may still write, after what it waited for. A session that moved off the wait's file
	 * meanwhile publishes its sibling: nothing refused that write.
	 */
	#mayWriteFor(wait: LeaseLockWait): boolean {
		return wait.file !== this.#sessionFile || this.#maySendFor(wait);
	}

	/**
	 * Pause before the next send of `wait`. Resolves to `false` once none follows: its entries are stored, the session
	 * left its file, or its deadline has passed.
	 */
	async #resendDue(wait: LeaseLockWait): Promise<boolean> {
		if (this.#maySendFor(wait)) {
			const pauseMs = Math.max(0, Math.min(LOCK_RESEND_MS, wait.until - performance.now()));
			await scheduler.wait(pauseMs, { signal: wait.ended.signal }).catch(() => undefined);
		}
		if (this.#lockWait === wait && wait.file !== this.#sessionFile) this.#endLockWait();
		return this.#maySendFor(wait);
	}

	/** The sends of a live session behind a lock of its lease row, one at a time. Never rejects: past the deadline it reports. */
	async #sendBehindLock(wait: LeaseLockWait): Promise<void> {
		while (await this.#resendDue(wait)) {
			if (this.#runningCloses > 0) return;
			await this.#sendOwed(wait);
		}
		if (this.#lockWait === wait && this.#runningCloses === 0 && this.#diskFailure) {
			this.#reportDiskFailure(this.#diskFailure);
		}
	}

	/**
	 * One more write of what storage lacks, settled before this resolves: the whole file where an edit is owed too, which
	 * carries the entries, else the write the next append would make. Like that append it takes no atomic persistence
	 * lock, whose holder can be waiting for it. A refusal is latched by the write path. The writes under way settle
	 * first, which can outlast the deadline of `wait`: then this starts none.
	 */
	async #sendOwed(wait: LeaseLockWait): Promise<void> {
		try {
			await this.#queuedConflictRecovery;
			await this.#pendingWholeRewrite;
			await Promise.all(this.#pendingAppendConfirmations);
			if (this.#released || this.#atomicEntryBatch || !this.#maySendFor(wait)) return;
			if (this.#owesLeaseFenceRewrite()) this.#queueWholeRewrite(wait);
			else if (this.#hasUnsavedEntries()) this.#appendToCurrentSessionFile(wait);
			else return;
			await this.#scopeSettled();
			await this.#pendingWholeRewrite;
			await Promise.all(this.#pendingAppendConfirmations);
			await this.#scheduleDiskWork(async () => {
				await this.#storage.drain(this.#sessionFile);
			});
		} catch {}
	}

	/**
	 * Run `send`, again while a lock of the lease row refuses it, until the deadline of the first refusal; then report
	 * and reject. A repeated send gets `mayStart`, whether its write may still start.
	 */
	async #untilLockGone(send: (mayStart?: () => boolean) => Promise<void>): Promise<void> {
		let mayStart: (() => boolean) | undefined;
		for (;;) {
			try {
				return await send(mayStart);
			} catch (error) {
				const wait = this.#lockWait;
				if (!wait || !(error instanceof SessionLeaseFenceTimeoutError)) throw error;
				if (await this.#resendDue(wait)) {
					mayStart = () => this.#mayWriteFor(wait);
					continue;
				}
				this.#reportDiskFailure(error);
				throw error;
			}
		}
	}

	#notifyPersistenceNotice(notice: SessionPersistenceNotice): void {
		logger.warn("Session moved to a new file", { ...notice });
		this.#persistenceNotices.push(notice);
		for (const [observer] of this.#persistenceNoticeCallbacks) this.#invokePersistenceObserver(observer, notice);
	}

	#archiveRestoreNotice(): SessionArchiveRestoreNotice | undefined {
		for (const notice of this.#persistenceNotices) {
			if (notice.reason === "archive-recovery") return notice;
		}
		return undefined;
	}

	/** Replace the current archive notice silently, including during rollback. */
	#latchArchiveRestoreNotice(notice: SessionArchiveRestoreNotice | undefined): void {
		this.#persistenceNotices = this.#persistenceNotices.filter(entry => entry.reason !== "archive-recovery");
		if (notice) this.#persistenceNotices.push(notice);
	}

	#setArchiveRestoreNotice(notice?: SessionArchiveRestoreNotice): void {
		const previous = this.#archiveRestoreNotice();
		if (!previous && !notice) return;
		if (previous && notice && Bun.deepEquals(previous, notice)) return;
		this.#latchArchiveRestoreNotice(notice);
		if (!notice) return;
		logger.warn(
			`Archived artifacts remain unrestored: ${notice.unrestoredArtifacts.join(", ")}. Retry with \`${notice.restoreCommand}\`.`,
			{ path: notice.archiveFile, notRestored: notice.notRestored },
		);
		for (const [observer, includeArchive] of this.#persistenceNoticeCallbacks) {
			if (includeArchive) this.#invokePersistenceObserver(observer, notice);
		}
	}

	#notifySessionFileChanged(previousSessionFile: string | undefined): void {
		if (this.#sessionFile === previousSessionFile) return;
		this.#notifyLocationListeners();
	}

	/**
	 * Hold this process's ownership claim on `#sessionId`, moving it off a
	 * previous session. New drafts and write paths claim, so the first process
	 * to write a session owns it and inspection (`omp share`, `--export`,
	 * `render`) never does; on a storage that can answer at once, opening a
	 * session for writing claims it first ({@link claimOpenedSession}). Returns
	 * false when the storage refuses the claim. A failed claim of an existing
	 * session is retried on the next write, so a writer takes over once the
	 * owner closed the session or exited; a caller-chosen new id must fail
	 * before publishing its breadcrumb.
	 *
	 * The claim is a writer's: a second manager on one journal — this process
	 * reopening a session it already runs — is refused here and moved to a
	 * sibling, the same way a second process is. The one exception is the
	 * journal this manager itself handed to a clone; see
	 * {@link #reclaimsJournalHandedToClone}.
	 */
	#claimSession(options?: { draftCwd?: string; draftDirectories?: readonly string[]; handover?: boolean }): boolean {
		const sessionId = this.#sessionId;
		const sessionFile = this.#sessionFile;
		if (!this.#persist || !sessionFile || !this.#storage.claimSession) return true;
		const current = this.#sessionClaim;
		if (current?.sessionId === sessionId && current.release) return true;
		SessionManager.#releaseClaimRef(current);
		// A reload can revisit the journal whose claim this manager detached
		// for its transactional switch. Share that claim, not a second writer
		// slot, while preserving the switch handles' reference accounting.
		if (this.#shareDetachedSessionClaim(sessionId, sessionFile)) return true;
		const handover = options?.handover === true || this.#reclaimsJournalHandedToClone(sessionId, sessionFile);
		// The storage also checks that the path still holds this session: if
		// another session was moved onto it, the claim fails and the next write
		// moves this session to a sibling instead of appending into that journal.
		this.#sessionClaim = {
			sessionId,
			file: sessionFile,
			release:
				this.#storage.claimSession(sessionId, sessionFile, {
					...options,
					writer: true,
					handover,
					onLost: () => this.#onSessionClaimLost(sessionId),
				}) ?? undefined,
			refs: 1,
		};
		return this.#sessionClaim.release !== undefined;
	}

	/** Share only this manager's live detached claim on this journal, without taking another writer slot. */
	#shareDetachedSessionClaim(sessionId: string, sessionFile: string): boolean {
		if (this.#switchClaims.size === 0) return false;
		if (this.#storage.acquireSessionClaim) {
			// SQL journals need not exist on the filesystem. Their retained claim
			// and the backend's loss fence, not a native-file probe, prove ownership.
			if (this.#storage.sessionClaimLost?.(sessionLeaseId(sessionFile) || sessionId)) return false;
		} else if (readSessionHeaderIdSync(sessionFile) !== sessionId || sessionJournalLiveness(sessionFile) !== "here") {
			return false;
		}
		for (const held of this.#switchClaims.values()) {
			if (held.sessionId !== sessionId || !held.release || !isSameJournalFile(held.file, sessionFile)) continue;
			held.refs++;
			this.#sessionClaim = held;
			return true;
		}
		return false;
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
			SessionManager.#releaseClaimRef(claimed);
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
			SessionManager.#giveUpClaim(held);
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

	/** Whether this is a copy that may replace nothing stored (`#handedId`): no caller asked it for a whole body. */
	#keepsStored(): boolean {
		return this.#handedId === this.#sessionId && !this.#askedWhole;
	}

	/**
	 * Whether this is a copy that writes nothing but the entries its session's file lacks, after them. It writes a whole
	 * body only where no file is there, or at the sibling it moves to.
	 */
	#appendsOnly(): boolean {
		return (
			this.#keepsStored() &&
			this.#expectedDiskSize !== null &&
			!this.#owesMoveOff() &&
			!this.#sessionOwnedElsewhere()
		);
	}

	/**
	 * Hold the claim on `#sessionId` at `#sessionFile` once the storage has
	 * confirmed it (`acquireSessionClaim`, SQL storage): `held`, `refused` while
	 * another live omp process holds it (the claim is then left unset, as for a
	 * refused write-path claim), or `superseded` when another open or switch
	 * replaced the session while the storage answered. It moves nothing. A
	 * storage without `acquireSessionClaim` answers `held`.
	 */
	async #holdClaim(
		options: { waitMs?: number; onWait?: (holder: SessionClaimHolder) => void; onLockedOut?: () => void } = {},
	): Promise<"held" | "refused" | "superseded"> {
		const sessionFile = this.#sessionFile;
		if (!this.#storage.acquireSessionClaim || !this.#persist || !sessionFile) return "held";
		const sessionId = this.#sessionId;
		const current = this.#sessionClaim;
		if (current?.sessionId === sessionId && current.release) return "held";
		SessionManager.#releaseClaimRef(current);
		this.#sessionClaim = undefined;
		const release = await this.#storage.acquireSessionClaim(sessionId, sessionFile, {
			...options,
			writer: true,
			handover: this.#reclaimsJournalHandedToClone(sessionId, sessionFile),
			onLost: () => this.#onSessionClaimLost(sessionId),
		});
		if (this.#sessionId !== sessionId || this.#sessionFile !== sessionFile) {
			release?.();
			return "superseded";
		}
		this.#sessionClaim = { sessionId, file: sessionFile, release: release ?? undefined, refs: 1 };
		return release ? "held" : "refused";
	}

	/**
	 * Claim the session this manager opened before anything else runs, on a
	 * storage that can tell at once whether another process holds it (SQL
	 * storage): a resume of a session another live process holds then moves
	 * to a sibling with a new id (or, under `OMP_SESSION_EXCLUSIVE=1`, stops)
	 * before any hook sees the held id. With `waitMs` it first waits that long
	 * for the holder's lease to go or expire, `onWait` hearing the holder. Once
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
		let lockedOut = false;
		const outcome = await this.#holdClaim({
			waitMs: options.waitMs,
			onWait: found => {
				holder = found;
				options.onWait?.(found);
			},
			onLockedOut: () => {
				lockedOut = true;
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
			this.#moveOffSessionFile("open-elsewhere", {
				holder,
				why: "another omp process holds its lease",
				refusedClaim: { lockedOut },
			});
		} else if (outcome === "held") {
			await this.#reloadIfWrittenElsewhere();
		}
	}

	/**
	 * A reload keeps this manager's own live claim, including one detached by its transactional switch. On a store that
	 * keeps keys as given, a copy of the session at another key is another journal ({@link sameJournal}).
	 */
	#rereadsItsOwnSession(sessionId: string, sessionFile: string): boolean {
		if (
			this.#sessionId !== sessionId ||
			this.#sessionFile === undefined ||
			!sameJournal(this.#storage, this.#sessionFile, sessionFile)
		) {
			return false;
		}
		// The caller just read this id from the target through the actual storage.
		// AgentSession detached its claim before calling setSessionFile; retain a
		// manager reference before taking the reload's duplicate handover slot.
		if (!this.#sessionClaim) this.#shareDetachedSessionClaim(sessionId, sessionFile);
		const claim = this.#sessionClaim;
		return (
			claim?.sessionId === sessionId &&
			claim.release !== undefined &&
			sameJournal(this.#storage, claim.file, sessionFile) &&
			!this.#storage.sessionClaimLost?.(sessionLeaseId(sessionFile) || sessionId)
		);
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
				this.#moveOffSessionFile("open-elsewhere");
				return;
			}
			await Bun.sleep(Math.min(OPEN_FILE_CLAIM_RETRY_MS, left));
		}
		await this.#reloadIfWrittenElsewhere();
	}

	/**
	 * After an acquire: read the session again when its stored size is not
	 * the size this manager last loaded or wrote, so its next write lands on
	 * what another holder wrote before it let go, never at a stale offset.
	 */
	async #reloadIfWrittenElsewhere(): Promise<void> {
		const sessionFile = this.#sessionFile;
		const storage = this.#storage;
		if (!sessionFile) return;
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
		if (stored === this.#expectedDiskSize || this.#sessionFile !== sessionFile) return;
		await this.#setSessionFile(sessionFile, { keepClaim: true });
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
		SessionManager.#giveUpClaim(claim);
		// A subagent transcript follows its parent to the sibling the parent moves to.
		if (this.#followParentMove()) return;
		if (this.#history && !isSessionExclusive()) {
			this.#moveOffOwed = { file: sessionFile, sessionId };
			// Nothing more goes through the writer of the lease lost, as a move closes it: its refusal is no failure.
			this.#closeWriterEventually();
			this.#rewriteSynchronously();
			return;
		}
		if (this.#moveOffSessionFile("open-elsewhere", { why: "another omp process took its lease over" })) {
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
	 * copy there has landed; then publish the whole transcript over that copy.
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
		let moveOff = sessionMoveOffs.get(parent);
		while (!moveOff && Date.now() < deadline) {
			await Bun.sleep(20);
			moveOff = sessionMoveOffs.get(parent);
		}
		const copies: Array<Promise<void>> = [];
		let sibling: string | undefined;
		for (
			const seen = new Set<string>();
			moveOff && !seen.has(moveOff.to);
			moveOff = sessionMoveOffs.get(moveOff.to)
		) {
			seen.add(moveOff.to);
			copies.push(moveOff.copied);
			sibling = moveOff.to;
		}
		if (this.#sessionFile !== childFile || this.#switchedSince(generation) || this.#entriesReleased) return;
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
			if (this.#sessionFile !== childFile || this.#switchedSince(generation) || this.#entriesReleased) return;
		}
		if (sibling === undefined) {
			this.#parentMoveFollow = undefined;
			this.#heldAdoptionFile = undefined;
			const parentSession = sessionLeaseRoot(childFile)?.id ?? this.#sessionId;
			this.#closeWriterEventually();
			this.#moveOffSessionFile(
				"open-elsewhere",
				{ why: "its parent session is another omp process's" },
				{ dir: path.dirname(parentStem), parentSession },
				{ recordLeft },
			);
			if (this.#released) this.#closeOwesPublish = true;
			else this.#rewriteSynchronously();
			return;
		}
		for (const copied of copies) await copied;
		const next = path.join(
			sibling.slice(0, -JSONL_SUFFIX_LENGTH),
			path.relative(parentStem, path.resolve(childFile)),
		);
		// The size check below is synchronous: a key-indexed store answers it only for a path it loaded.
		await this.#storage.load?.({ paths: [next] });
		if (this.#sessionFile !== childFile || this.#switchedSince(generation) || this.#entriesReleased) return;
		this.#closeWriterEventually();
		SessionManager.#releaseClaimRef(this.#sessionClaim);
		this.#sessionClaim = undefined;
		this.#sessionFile = next;
		// The parent's copy holds a copy of this transcript, which this manager goes on in.
		this.#journal = { copiedFrom: this.#journal };
		this.#heldAdoptionFile = undefined;
		if (this.#activeSwitch) this.#activeSwitch.left = { id: this.#sessionId, file: next };
		// The parent's copy holds this transcript's durable bytes; the publish replaces them. The frontier
		// described the file this transcript left, so nothing it recorded is known of `next` until that publish.
		this.#expectedDiskSize = this.#storage.existsSync(next) ? this.#storage.statSync(next).size : null;
		this.#durable = undefined;
		this.#parentLeaseRefusedFile = undefined;
		this.#fileIsCurrent = false;
		this.#rewriteRequired = true;
		this.#artifactManager = null;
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
	 * and pid ({@link exclusiveStopText}). The launcher that named the session
	 * restarts it under the same id. The holder is read from the lease row as
	 * it stands for at most {@link EXCLUSIVE_STOP_HOLDER_LOOKUP_MS}: a database
	 * that stopped answering must not keep a sealed session's process alive.
	 * A refused claim's stop reads it again even when the claim's wait heard a
	 * holder, whose lease may have expired since; when that read gives nothing,
	 * the stop names the holder the wait heard, as last seen. Until the
	 * process ends, a flush or close that finds an entry storage does not
	 * hold rejects with the stop instead of reporting it saved.
	 */
	#stopExclusive(reason: SessionPersistenceNotice["reason"], detail: ExclusiveStopDetail): void {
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
		void (async () => {
			try {
				const lookup =
					reason === "open-elsewhere" && (detail.holder === undefined || detail.refusedClaim)
						? this.#storage.sessionClaimHolder?.(this.#leaseId())
						: undefined;
				const read =
					lookup &&
					(await Promise.race([
						lookup.catch(() => undefined),
						Bun.sleep(EXCLUSIVE_STOP_HOLDER_LOOKUP_MS).then(() => undefined),
					]));
				const holder = read ?? detail.holder;
				const text = exclusiveStopText(why, holder, {
					refusedClaim: detail.refusedClaim,
					lastSeen: !read && detail.holder !== undefined && detail.refusedClaim !== undefined,
					defaultWhy: detail.why === undefined,
				});
				logger.error("Session stops: OMP_SESSION_EXCLUSIVE=1 keeps it from moving to another id", {
					sessionId,
					sessionFile,
					reason,
					holder,
				});
				process.stderr.write(
					`Session ${sessionId} stops (${reason}): ${text}. OMP_SESSION_EXCLUSIVE=1 keeps it from moving to another id.\n`,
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

	/** Whether storage holds every entry, by its last confirmed write or by the load. */
	#holdsEveryEntry(): boolean {
		const stored = this.#storedEntries;
		const durable = this.#durable;
		return (
			(durable?.generation === this.#entriesGeneration && durable.confirmed === this.#entries.length) ||
			(stored !== undefined &&
				stored.file === this.#sessionFile &&
				stored.generation === this.#entriesGeneration &&
				stored.count === this.#entries.length)
		);
	}

	/** Whether entries that belong in the session file are not proven stored. */
	#lacksEntries(): boolean {
		return this.#hasUnsavedEntries() && !this.#holdsEveryEntry();
	}

	/** Whether the stop dropped an entry or left one outside the last confirmed write or load. */
	#stopLeftEntriesUnsaved(stop: { dropped: boolean }): boolean {
		return stop.dropped || (!this.#holdsEveryEntry() && this.#shouldHaveSessionFile());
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
	 * The stored size a whole write of `target` states that it replaces. Every whole write takes it here, so a copy's
	 * body replaces nothing stored whichever way it came: it lands where no file is, or where a caller asked for it with
	 * {@link rewriteEntries}. Otherwise the store refuses it as a write conflict, whose recovery appends the entries the
	 * file lacks.
	 */
	#replacedSize(target: string, stored: number | null = this.#expectedDiskSize): number | null {
		if (stored === null || !this.#keepsStored()) return stored;
		logger.warn("Kept a session copy's whole transcript from replacing the stored one", { sessionFile: target });
		return null;
	}

	/**
	 * `#sessionFile` when `error` reports that it changed since this manager
	 * last wrote it, which the caller can recover from; `undefined` reports the
	 * conflict as before. A fresh file that already exists is never recovered,
	 * so a colliding sibling cannot move again, except the handed one that a
	 * copy found missing, which it appends to, and one that may be this manager's
	 * own first publish ({@link #ownFirstPublishes}). Backends that defer sync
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
			(error.expectedSize === null && !this.#keepsStored() && !this.#ownFirstPublishes(error)) ||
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
	 * This manager's unanswered first publishes, when `error` is a write that met a file where they may have landed.
	 * None for a copy that may replace nothing stored: its own recovery appends the entries its session's file lacks.
	 */
	#ownFirstPublishes(error: unknown): UnansweredFirstPublishes | undefined {
		const own = this.#unansweredFirstPublishes;
		if (
			!own ||
			this.#keepsStored() ||
			own.file !== this.#sessionFile ||
			this.#sessionFileRelocating ||
			!(error instanceof SessionWriteConflictError) ||
			error.expectedSize !== null ||
			path.resolve(error.path) !== path.resolve(own.file)
		) {
			return undefined;
		}
		return own;
	}

	/** Keep what the failed write of `body` to `file` sent, where the store did not answer that it refused it. */
	#noteUnansweredFirstPublish(file: string, body: SessionFileBody, error: unknown): void {
		const { sent } = body;
		if (!sent || file !== this.#sessionFile || isWriterFault(error)) return;
		const own = this.#unansweredFirstPublishes;
		if (own?.file === file) own.bodies.push(sent);
		else this.#unansweredFirstPublishes = { file, bodies: [sent] };
	}

	/**
	 * Settle whose file a write met where this manager expected none, after its own writes there got no answer (`own`).
	 * Only the whole stored bytes tell: another writer can use the same session id, and even the same header, entry ids
	 * and length. Where they are one of the bodies sent, that write landed: the retry states its size, and so replaces
	 * it with the whole transcript. Any other file is left as it is, and `undefined` reports the conflict.
	 *
	 * A read that fails settles nothing and keeps the bodies for the next write. For a `queued` write it rejects, so the
	 * session waits for the store as after any outage. A close reports the conflict instead: held for an outage, the
	 * transcript would later replace whatever file its hold found ({@link #sendHeld}).
	 */
	async #recoverOwnFirstPublish(own: UnansweredFirstPublishes, queued: boolean): Promise<string | undefined> {
		const { file, bodies } = own;
		let stored: { size: number; fingerprint: string };
		try {
			await this.#storage.confirmWrites?.(file).catch(() => undefined);
			await this.#storage.refresh?.({ paths: [file] });
			stored = await retryRacedRead(() => readStoredTranscriptPass(file, this.#storage, false));
		} catch (readError) {
			if (queued) throw readError;
			return undefined;
		}
		// Another write was confirmed during the read, or the session went on in another file: retry against that.
		if (this.#unansweredFirstPublishes !== own || this.#sessionFile !== file) return this.#sessionFile;
		this.#unansweredFirstPublishes = undefined;
		if (!bodies.some(body => body.bytes === stored.size && body.fingerprint === stored.fingerprint)) return undefined;
		this.#expectedDiskSize = stored.size;
		this.#queuedConflictRecoveries = 0;
		return file;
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
	 * this manager's entries the file lacks still follow them.
	 * `extendsFrontier` reports that the file is this manager's first
	 * `shared` entries, at least the durable frontier's, followed only by
	 * them: another writer (a clone's original healing a missed entry) may
	 * have appended this manager's own next entries before them. One scan
	 * serves one read: a read again starts a new scan.
	 */
	#foreignEntryScan(): {
		visit: (entry: FileEntry) => boolean;
		options: Pick<VisitEntriesFromFileStreamOptions, "onMalformedRecord" | "onStoredChunk">;
		bytes: () => number;
		found: () => ForeignEntries | undefined;
	} {
		let ownJournal: boolean | undefined;
		let malformedRecords = 0;
		let bytes = 0;
		let sharedInOrder = true;
		const foreign: SessionEntry[] = [];
		const shared = new Set<string>();
		return {
			visit: raw => {
				if (ownJournal === undefined) {
					ownJournal = raw.type === "session" && raw.id === this.#sessionId;
					return ownJournal;
				}
				const entry = raw as SessionEntry;
				if (!this.#index.has(entry.id)) {
					// Of a session read from its newest compaction's cut on, those before the first one it holds are its own.
					if (!this.#history || shared.size > 0) foreign.push(entry);
					return true;
				}
				shared.add(entry.id);
				const sharedEntry = this.#index.get(entry.id);
				if (
					foreign.length > 0 ||
					this.#entries[shared.size - 1]?.id !== entry.id ||
					sharedEntry?.parentId !== entry.parentId
				) {
					sharedInOrder = false;
				}
				return true;
			},
			options: {
				onMalformedRecord: () => {
					malformedRecords++;
				},
				onStoredChunk: chunk => {
					bytes += chunk.byteLength;
				},
			},
			bytes: () => bytes,
			found: () => {
				if (!ownJournal) return undefined;
				const durable = this.#durable;
				const extendsFrontier =
					sharedInOrder &&
					malformedRecords === 0 &&
					durable?.generation === this.#entriesGeneration &&
					durable.issued === durable.confirmed &&
					shared.size >= durable.confirmed;
				let at = this.#entries.length;
				while (at > 0 && !shared.has(this.#entries[at - 1]!.id)) at--;
				return {
					foreign,
					at,
					shared: shared.size,
					extendsFrontier,
					held: this.#keepsStored() ? shared : undefined,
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
	 * inline and the patch record empty. The entries a copy that only appends
	 * holds and the file lacks (`held`) go last: they follow as an append,
	 * whatever else the host changed.
	 */
	#adoptForeignEntries(found: ForeignEntries, diskSize: number): void {
		// Foreign bytes have not passed the archive's content proof. Preserve
		// normal conflict recovery, but never mint archive lineage from their ids.
		this.#archiveLineage = undefined;
		const leaf = this.#index.leafId();
		const durable = this.#durable;
		const { held } = found;
		const from = durable?.generation === this.#entriesGeneration ? durable.confirmed : 0;
		const lacking = held && this.#entries.slice(from).filter(entry => !held.has(entry.id));
		const kept: SessionEntry[] = [];
		for (const entry of found.foreign) {
			// A recovery that raced this one may already have kept it.
			if (this.#index.has(entry.id)) continue;
			// Measure the stored line before replaying foreign patch records changes its content.
			if (diskSize >= TRANSCRIPT_READ_CAP && isOversizedEntry(entry)) this.#oversizedLines.add(entry.id);
			// Each insert moves the leaf onto the entry it keeps, and the leaf goes back below: a branch view handed
			// out before must not grow with entries off its branch. Detached at the first record kept, so an adoption
			// that keeps none leaves the view, which reads in flight compare, as it was.
			if (kept.length === 0) this.#index.detachBranchView();
			this.#index.insert(entry);
			kept.push(entry);
		}
		this.#index.setLeaf(leaf);
		if (lacking) {
			const last = new Set(lacking);
			this.#entries = [...this.#entries.filter(entry => !last.has(entry)), ...kept, ...lacking];
			// No record built on this copy's lines vouches for the file's.
			this.#provenanceInvalid = true;
			if (this.#rewriteRequired) {
				logger.warn("Left a session copy's own change out of the stored transcript, which only takes its entries", {
					sessionFile: this.#sessionFile,
				});
			}
			this.#fileIsCurrent = true;
			this.#rewriteRequired = false;
		} else {
			this.#entries = [...this.#entries.slice(0, found.at), ...kept, ...this.#entries.slice(found.at)];
		}
		// The spliced entries move every later one: the indexes start afresh over the whole list.
		this.#renoteEntries();
		this.#expectedDiskSize = diskSize;
		this.#unreadFile = undefined;
		// A cold target is made whole without reading its images, and goes back to the store with the values
		// the records set, as `updateEntryBody` does; one that stays whole gets its images, as whole entries hold them.
		const hydrated: SessionEntry[] = [];
		const replayed = new Set<SessionEntry>();
		const targets = targetsNoting(wholeTargetsOf(this.#index, hydrated), replayed);
		const pruned = applyToolResultPrunes(kept, targets);
		const patched = applyEntryPatches(kept, targets);
		this.#noteChanged(replayed);
		for (const target of hydrated) {
			if (!convertToColdEntry(target, () => this.#openColdStore()))
				resolveBlobRefsInEntriesSync([target], this.#blobs);
		}
		if (pruned || patched) this.#noteBodyChanged();
		if (lacking) {
			this.#durable = durableFrontier(this.#entriesGeneration, this.#entries.length - lacking.length, diskSize);
		} else {
			this.#durable =
				found.extendsFrontier && durable && kept.length === found.foreign.length
					? durableFrontier(this.#entriesGeneration, found.shared + kept.length, diskSize)
					: undefined;
		}
		if (kept.length > 0)
			logger.warn("Kept session entries another writer added", {
				sessionFile: this.#sessionFile,
				adopted: kept.length,
			});
	}

	/**
	 * Another writer appended to the session file past `durable`, the file now
	 * measuring `storedSize`: a session's previous process does with its exit
	 * marker after this one resumed it, and a clone's original does when it
	 * heals an entry both hold. A bounded header read first proves the file
	 * still names this session. It then reads only the bytes past the frontier.
	 * When they are whole records, this manager's next entries in order
	 * followed only by entries that parent into known ones or are roots
	 * (`parentId: null`, as after {@link resetLeaf}), keep those and extend
	 * the frontier over all of them. Otherwise the caller republishes, and its
	 * conflict recovery keeps them or moves the session off a file that holds
	 * another one.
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

		const foreign: SessionEntry[] = [];
		const foreignIds = new Set<string>();
		let shared = durable.confirmed;
		let position = durable.issuedSize;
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
				const line = records.slice(start, newline);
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
					const own = this.#entries[shared];
					if (!own || foreign.length > 0 || own.id !== record.id || own.parentId !== record.parentId) return false;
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
			}
			partial = records.slice(start);
			position = end;
		}
		// A record the other writer has not finished would otherwise join the next append's first line.
		if (partial.length > 0) return false;
		resolveBlobRefsInEntriesSync(foreign, this.#blobs);
		this.#adoptForeignEntries({ foreign, at: shared, shared, extendsFrontier: true }, storedSize);
		return this.#durable !== undefined;
	}

	/**
	 * Leave `#sessionFile` to a writer that changed it during each read of a write-conflict recovery: move to a sibling
	 * ({@link #moveOffSessionFile}). A copy that may replace nothing stored ({@link #keepsStored}) stays there: the
	 * sibling would get its whole transcript as it was handed over. It keeps its entries, as after a read that failed.
	 */
	#leaveContestedFile(): string | undefined {
		if (this.#sessionFile && this.#keepsStored())
			throw new SessionWriteConflictError(this.#sessionFile, this.#expectedDiskSize, null);
		return this.#moveOffSessionFile("contested");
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
	 * to a sibling. A read that another writer's full write changed between
	 * two windows (`SessionReadConflictError`, see {@link checkedTextRangeWindows})
	 * is read again from the start, at most {@link MAX_WRITE_CONFLICT_RECOVERIES}
	 * reads in all as {@link #recoverFromWriteConflict} does, then the session
	 * moves to a sibling as `contested`: the rewrite is never retried without a
	 * whole read of one body, since its size check could pass against the other
	 * writer's body and overwrite it.
	 *
	 * After {@link MAX_WRITE_CONFLICT_RECOVERIES} passes (`recoveries`) the
	 * other writer is still racing every read-to-publish window: leave the file
	 * to it and move to a sibling rather than re-serializing on every write.
	 *
	 * Returns the path to retry, or `undefined` to report the conflict as before.
	 * A read that got no answer ({@link #readUnanswered}) is thrown, and the
	 * session stays at the file ({@link #unreadFile}).
	 */
	#recoverFromWriteConflictSync(error: unknown, recoveries: number): string | undefined {
		const contested = this.#conflictedSessionFile(error);
		// The file's entries before the newest compaction's cut are not loaded, so all of them would read as another
		// writer's: the conflict is reported, and an asynchronous recovery reads them first.
		if (!contested || this.#history) return undefined;
		if (recoveries >= MAX_WRITE_CONFLICT_RECOVERIES) return this.#leaveContestedFile();
		for (let reads = 1; ; reads++) {
			const chunks = transcriptByteChunksSync(contested, this.#storage);
			if (!chunks) return undefined;
			const scan = this.#foreignEntryScan();
			try {
				visitEntriesFromChunksSync(chunks, scan.visit, scan.options);
			} catch (readError) {
				if (readError instanceof SessionReadConflictError) {
					if (reads >= MAX_WRITE_CONFLICT_RECOVERIES) return this.#leaveContestedFile();
					continue;
				}
				if (!isEnoent(readError)) {
					if (!this.#readUnanswered(readError)) return this.#moveOffSessionFile("replaced");
					this.#unreadFile = contested;
					throw readError;
				}
				this.#unreadFile = undefined;
				this.#expectedDiskSize = null;
				this.#oversizedLines = new Set();
				this.#durable = undefined;
				return contested;
			}
			const found = scan.found();
			if (!found) return this.#moveOffSessionFile("replaced");
			resolveBlobRefsInEntriesSync(found.foreign, this.#blobs);
			this.#adoptForeignEntries(found, scan.bytes());
			return contested;
		}
	}

	/**
	 * Asynchronous `#recoverFromWriteConflictSync`, reading the storage's chunk stream.
	 * Queued SQL writes first settle and refresh the index, so read-back and the
	 * retry's size describe storage, not this manager's optimistic writes.
	 * A conflict on a file already left retries at its sibling. A read another
	 * writer's full write or delete interrupts retries from the start, at most
	 * MAX_WRITE_CONFLICT_RECOVERIES reads. Past that bound the session moves
	 * off as contested; a partial read never authorizes a rewrite. A read that
	 * got no answer rejects, and moves nothing. A switch
	 * waits for a recovery the drain started before it reads the session it
	 * leaves ({@link #setSessionFile}), and records a move off one makes while
	 * it loads ({@link #activeSwitch}).
	 * Every move off here comes after the entries before the newest
	 * compaction's cut of a session read from it on are read: the sibling is
	 * published whole. A file met where none was expected is only ever taken as
	 * this manager's own first publish ({@link #recoverOwnFirstPublish}).
	 */
	async #recoverFromWriteConflict(error: unknown, recoveries: number, queued = false): Promise<string | undefined> {
		if (
			queued &&
			error instanceof SessionWriteConflictError &&
			this.#sessionFile &&
			path.resolve(error.path) !== path.resolve(this.#sessionFile) &&
			this.#movedOffFrom.has(path.resolve(error.path))
		) {
			return this.#sessionFile;
		}
		const own = this.#ownFirstPublishes(error);
		if (own) return this.#recoverOwnFirstPublish(own, queued);
		const contested = this.#conflictedSessionFile(error, queued);
		if (!contested) return undefined;
		// Every path from here retries or moves off: the conflict is this recovery's, not a failure.
		if (error instanceof Error) this.#takenOverConflicts.add(error);
		if (recoveries >= MAX_WRITE_CONFLICT_RECOVERIES) {
			if (this.#history) {
				await this.loadHistory();
				if (this.#sessionFile !== contested) return this.#sessionFile;
			}
			return this.#leaveContestedFile();
		}
		return this.#readSessionFileBack(contested);
	}

	/**
	 * Whether `error`, a session file's failed read, says nothing of the file: a store that writes to a server (one that
	 * defers its publishes) may not have answered whatever it threw, and any other store says so by an outage. A path
	 * that holds a directory or lies under a file is an answer: no session is there.
	 */
	#readUnanswered(error: unknown): boolean {
		if (isEisdir(error) || isEnotdir(error)) return false;
		return this.#storage.defersSyncPublish === true || isSessionStoreOutage(error);
	}

	/** On a store that queues its writes, let this manager's own to `file` settle, then load its stored size again. */
	async #settleStoredSize(file: string): Promise<void> {
		if (!this.#storage.defersSyncPublish) return;
		await this.#storage.confirmWrites?.(file).catch(() => undefined);
		await this.#storage.refresh?.({ paths: [file] });
	}

	/**
	 * Read `contested`, the session file, whole and take what it holds: another writer's entries are kept beside this
	 * manager's ({@link #adoptForeignEntries}), and its size is the one the next write states. Returns the path to write,
	 * or `undefined` for a session that stops. A read that got no answer ({@link #readUnanswered}) rejects, and the
	 * session stays at the file ({@link #unreadFile}).
	 */
	async #readSessionFileBack(contested: string): Promise<string | undefined> {
		this.#unreadFile = contested;
		await this.#settleStoredSize(contested);
		if (this.#sessionFile !== contested) return this.#sessionFile;
		// The scan tells this manager's entries from another writer's: the ones before the newest compaction's cut
		// are read first, or all of them would read as the other writer's.
		if (this.#history && !this.#appendsOnly()) await this.loadHistory();
		const epoch = this.#diskEpoch;
		let scan = this.#foreignEntryScan();
		for (let reads = 1; ; reads++) {
			try {
				await visitEntriesFromFileStream(contested, scan.visit, {
					...scan.options,
					storage: this.#storage,
					throwIfMissing: true,
				});
				break;
			} catch (readError) {
				// A synchronous rewrite during the read already recovered; retry against its result.
				if (this.#diskEpoch !== epoch || this.#sessionFile !== contested) return this.#sessionFile;
				if (readError instanceof SessionReadConflictError) {
					if (reads >= MAX_WRITE_CONFLICT_RECOVERIES) return this.#leaveContestedFile();
					// One scan serves one read: what the cut-off read found says nothing about the next.
					scan = this.#foreignEntryScan();
					continue;
				}
				if (readError instanceof SessionWriteConflictError) {
					if (reads >= MAX_WRITE_CONFLICT_RECOVERIES)
						throw new SessionWriteConflictError(contested, readError.expectedSize, readError.actualSize);
					await this.#settleStoredSize(contested);
					if (this.#diskEpoch !== epoch || this.#sessionFile !== contested) return this.#sessionFile;
					scan = this.#foreignEntryScan();
					continue;
				}
				if (!isEnoent(readError)) {
					if (this.#readUnanswered(readError)) throw readError;
					return this.#moveOffSessionFile("replaced");
				}
				this.#unreadFile = undefined;
				this.#expectedDiskSize = null;
				this.#oversizedLines = new Set();
				this.#durable = undefined;
				return contested;
			}
		}
		if (this.#diskEpoch !== epoch || this.#sessionFile !== contested) return this.#sessionFile;
		const found = scan.found();
		if (!found) return this.#moveOffSessionFile("replaced");
		await resolveBlobRefsInEntries(found.foreign, this.#blobs);
		if (this.#diskEpoch !== epoch || this.#sessionFile !== contested) return this.#sessionFile;
		// An append during the await may have moved the frontier past what was read; the retry republishes.
		this.#adoptForeignEntries({ ...found, extendsFrontier: false }, scan.bytes());
		return contested;
	}

	/**
	 * Append the entries of a copy that only appends ({@link #appendsOnly}) which its file lacks, after whatever else the
	 * file holds now, on the disk queue. Resolves to `false` where the copy has to write a whole body after all: no file
	 * is there now, or it moved to a sibling. Rejects with `refusal` once the host wrote during each of
	 * {@link MAX_WRITE_CONFLICT_RECOVERIES} reads: such a read no longer says what the file lacks. `mayStart` is asked
	 * after each read, as {@link #rewriteAtomically} says.
	 */
	async #appendLacking(sessionFile: string, refusal: Error, mayStart?: () => boolean): Promise<boolean> {
		for (let reads = 0; reads < MAX_WRITE_CONFLICT_RECOVERIES; reads++) {
			if (!(await this.#readSessionFileBack(sessionFile))) throw refusal;
			if (!this.#appendsOnly()) return false;
			if (this.#refusesSend(mayStart)) return true;
			this.#healMissingEntries(true);
			await this.#closeWriterHandle();
			await this.#storage.drain(sessionFile);
			await Promise.all(this.#pendingAppendConfirmations);
			if (!this.#hasUnsavedEntries()) return true;
		}
		throw refusal;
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
	 * `contested` once {@link MAX_WRITE_CONFLICT_RECOVERIES} recoveries in a
	 * row did not hold), which under `OMP_SESSION_EXCLUSIVE=1` ends the
	 * process instead. A read that got no answer does neither: it is the
	 * failure reported, and the file is read again later ({@link #unreadFile}).
	 * Without this the store's journal and this session
	 * diverge: the next publish, checked against a realigned size, would erase
	 * the other writer's entries or write this session over another one, and
	 * a publish checked against the refused size is refused again, every time.
	 * While the recovery runs no other write states a size (see
	 * {@link #rewriteAtomically} and {@link #appendToCurrentSessionFile}).
	 */
	#recoverQueuedConflict(error: unknown, sessionFile: string): boolean {
		if (!this.#recoversQueuedConflicts() || !(error instanceof SessionWriteConflictError)) return false;
		if (sessionFile !== this.#sessionFile || !this.#conflictedSessionFile(error, true)) return false;
		this.#takenOverConflicts.add(error);
		if (!this.#appendsOnly()) {
			this.#fileIsCurrent = false;
			this.#rewriteRequired = true;
		}
		if (this.#queuedConflictRecovery) return true;
		const recoveries = this.#queuedConflictRecoveries++;
		const generation = this.#switchGeneration;
		const recovery: Promise<void> = this.#recoverFromWriteConflict(error, recoveries, true)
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
					this.#takenOverConflicts.delete(error);
					this.#noteDiskFailure(error);
					return;
				}
				if (this.#appendsOnly()) {
					// A close appends what is missing once this recovery ended.
					if (!this.#released) this.#appendToCurrentSessionFile();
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
				if (this.#unreadFile === sessionFile) this.#queuedConflictRecoveries = recoveries;
				this.#noteDiskFailure(err);
			})
			.finally(() => {
				if (this.#queuedConflictRecovery === recovery) this.#queuedConflictRecovery = undefined;
			});
		this.#queuedConflictRecovery = recovery;
		return true;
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
	 * for it before scanning ids or resolving spills, and flush/close
	 * await it. Returns the sibling.
	 *
	 * The session moved off is recorded as left (see {@link getLeftSessions}), unless `recordLeft` is false: a
	 * switch that loaded a session another process holds never had it, so nothing of its own is there.
	 *
	 * A session read from its newest compaction's cut on is moved only once the entries before the cut are read:
	 * the caller publishes the sibling whole, so a move before that read would change the id and the file and then
	 * fail. Each caller reads them first, or owes the move until its rewrite has read them ({@link #moveOffOwed}).
	 */
	#moveOffSessionFile(
		reason: SessionPersistenceNotice["reason"],
		detail: ExclusiveStopDetail = {},
		place?: { dir: string; parentSession: string },
		{ recordLeft = true }: { recordLeft?: boolean } = {},
	): string | undefined {
		const from = this.#sessionFile as string;
		if (isSessionExclusive() && !place) {
			this.#stopExclusive(reason, detail);
			return undefined;
		}
		const previousSessionId = this.#sessionId;
		if (recordLeft) this.#recordLeftSession(previousSessionId, from);
		const timestamp = nowIso();
		this.#sessionId = mintSessionId();
		this.#archiveLineage = undefined;
		this.#setArchiveRestoreNotice(undefined);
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
			providerPromptCacheKey: SessionManager.getInheritedProviderPromptCacheKey(this.#header),
		};
		this.#closeWriterEventually();
		this.#sessionFile = to;
		// The sibling is a copy of the journal left behind.
		this.#journal = { copiedFrom: this.#journal };
		this.#moveOffOwed = undefined;
		// A switch loading its new file leaves this sibling, not the session moved off (see #activeSwitch).
		if (this.#activeSwitch) this.#activeSwitch.left = { id: this.#sessionId, file: to };
		this.#expectedDiskSize = null;
		this.#oversizedLines = new Set();
		this.#durable = undefined;
		this.#parentLeaseRefusedFile = undefined;
		this.#fileIsCurrent = false;
		this.#rewriteRequired = true;
		// A spill the old manager is still saving lands in the old root: copy that root once those saves settle, so the
		// link a save returns after the move opens in the sibling too. Readers of the sibling wait for the whole of it.
		const overtaken = this.#artifactManager;
		this.#artifactManager = null;
		this.#artifactManagerLocalRoot = null;
		const copied = overtaken
			? trackArtifactCopy(
					to,
					overtaken.settled().then(() => copySessionArtifacts(from, to, this.#storage)),
				)
			: copySessionArtifacts(from, to, this.#storage);
		this.#pendingArtifactCopy = { sessionFile: to, done: copied };
		sessionMoveOffs.set(path.resolve(from), { to: path.resolve(to), copied: this.#pendingArtifactCopy.done });
		this.#movedOffFrom.add(path.resolve(from));
		// The unpublished boundary follows its sibling until that sibling's first publication is confirmed.
		this.#rememberBreadcrumb(this.#cwd, to, this.#breadcrumbFresh);
		this.#claimSession();
		const notice: SessionPersistenceNotice = { reason, from, to };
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
			// A write the lease fence refused is republished in the sibling the
			// loss moved this session to, or the session stops (see
			// #onSessionClaimLost): nothing failed, unless the session was sealed
			// (see #noteDiskFailure).
			if (err instanceof SessionLeaseLostError) {
				this.#noteDiskFailure(err);
				return undefined;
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

	#closeWriterEventually(): void {
		const writer = this.#writer;
		this.#writer = undefined;
		if (writer) void writer.close().catch(() => undefined);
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
		// The frontier stays: a repair body that landed unverified starts with
		// the same entries, and any other change to the file's size makes the
		// next append republish instead.
		forgetExternalizedBlobs(this.#blobs);
		if (!this.#diskFailureLogged) {
			this.#diskFailureLogged = true;
			logger.error("Session persistence became indeterminate.", {
				sessionFile: this.#sessionFile,
				error: error.message,
			});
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
		// The repair publishes the whole file: the entries before the newest compaction's cut are read first.
		if (this.#history) await this.loadHistory();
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
		if (this.#history && !this.#appendsOnly()) await this.loadHistory();
		// A subagent transcript whose parent's lease it cannot hold publishes under the parent's sibling.
		if (sessionFile === this.#sessionFile && this.#holdForParentMove()) {
			throw new SessionLeaseLostError(sessionFile, this.#leaseId());
		}
		let target = sessionFile;
		if (this.#appendsOnly()) {
			if (await this.#appendLacking(sessionFile, operationError)) return;
			if (this.#history) await this.loadHistory();
			target = this.#sessionFile ?? sessionFile;
		}
		// The fence refuses before a move changes the id and the file.
		this.#assertHistoryLoaded("write the session file whole");
		if (target === this.#sessionFile && this.#sessionOwnedElsewhere()) {
			const sibling = this.#moveOffSessionFile("open-elsewhere");
			// A session that stops instead publishes nothing more, at its old path least of all.
			if (!sibling) throw new SessionLeaseLostError(sessionFile, this.#leaseId());
			target = sibling;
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
			const options = { expectedSize: this.#replacedSize(target), commitGuard: guard };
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
					this.#moveOffSessionFile("open-elsewhere", { why: "another omp process took its lease over" });
					throw error;
				}
				if (error instanceof SessionLeaseLostError && recoveries < MAX_WRITE_CONFLICT_RECOVERIES) {
					const sibling =
						this.#sessionFile && this.#sessionFile !== target
							? this.#sessionFile
							: this.#moveOffSessionFile("open-elsewhere");
					if (!sibling) throw error;
					this.#settleWholeWrite(writeToken, false);
					return this.#publishAuthoritativeBody(sibling, operationError, commitGuard, recoveries + 1);
				}
				const retryPath = await this.#recoverFromWriteConflict(error, recoveries);
				if (retryPath) {
					this.#settleWholeWrite(writeToken, false);
					return this.#publishAuthoritativeBody(retryPath, operationError, commitGuard, recoveries + 1);
				}
				if (error instanceof SessionLeaseFenceTimeoutError) throw error;
				this.#noteUnansweredFirstPublish(target, body, error);
				const recoveryErrors = [toError(error)];
				try {
					await this.#storage.drain(target);
				} catch (drainFailure) {
					recoveryErrors.push(toError(drainFailure));
				}
				let matches: boolean;
				try {
					matches = await this.#bodyMatchesStorage(target, body);
				} catch (readFailure) {
					if (readFailure instanceof SessionPersistenceIndeterminateError) throw readFailure;
					recoveryErrors.push(toError(readFailure));
					throw this.#latchIndeterminate(operationError, recoveryErrors);
				}
				if (!matches) {
					recoveryErrors.push(new Error("Authoritative session repair did not match durable storage."));
					throw this.#latchIndeterminate(operationError, recoveryErrors);
				}
			}
			if (refused) return;
			this.#recordPublish(body.stamp, body.bytes, body.oversizedLines, target === this.#sessionFile, writeToken);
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
	 *
	 * The mask holds the secrets.yml of every project that this journal, or one it was copied from, had
	 * in this process. A live entry keeps the value that an earlier project names, and a move, a branch
	 * or a copy handed this journal ({@link cloneCurrentSession}) writes that entry again.
	 */
	storeMask(): SessionStoreMask | null {
		const bound = this.#storeMasking ?? (isSettingsInitialized() ? storeMaskingOf(Settings.instance) : undefined);
		if (!bound?.enabled()) return null;
		this.#noteProject();
		const cwds: string[] = [];
		for (let journal: Journal | undefined = this.#journal; journal; journal = journal.copiedFrom) {
			if (journal.projects) cwds.push(...journal.projects);
		}
		return processSessionStoreMasker(bound.agentDir).snapshot(...cwds);
	}

	/** Note the present working directory for {@link storeMask}: at each write, and at each entry, which a later one stores. */
	#noteProject(): void {
		this.#journal.projects ??= new Set();
		this.#journal.projects.add(this.#cwd);
	}

	#resetJournalProvenance(
		cell: JournalProvenance = createJournalProvenance(),
		invalid = false,
		journal: Journal = {},
	): void {
		this.#journal = journal;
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
				id => this.#index.get(id),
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
	 * change settles pending content and a latched failure. While a rewrite a
	 * PostgreSQL lease fence timeout refused is owed, a body that carries every
	 * content change settles the pending content even when entries recorded
	 * since still wait for their append.
	 */
	#recordPublish(
		stamp: SessionBodyStamp,
		bytes: number,
		oversizedLines: ReadonlySet<string>,
		atSessionFile: boolean,
		writeToken: WholeWriteToken,
	): void {
		this.#expectedDiskSize = bytes;
		this.#unansweredFirstPublishes = undefined;
		this.#oversizedLines = new Set(oversizedLines);
		SessionManager.#storeAccepted(this.#storage, this);
		this.#parentLeaseRefusedFile = undefined;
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
		let emptiedPatchRecords = false;
		for (let index = 0; index < stamp.entryCount; index++) {
			const entry = this.#entries[index]!;
			const line = this.#storedLines.get(entry.id);
			if (line) rememberStoredSessionLine(entry, line);
			// A whole body writes each patch record empty (`withoutEntryPatches`): its patches are in their targets'
			// lines. The record this manager holds takes the same form, so its readers agree with the file's.
			if (isEntryPatchRecord(entry) && !holdsNoPatches(entry.data)) {
				(entry as WritableEntry<CustomEntry>).data = { patches: [] };
				emptiedPatchRecords = true;
				this.#notePublished(entry);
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
				}
				this.#notePublished(entry);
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
		if (emptiedPatchRecords) this.#coreFoldRevision++;
		this.#durable = durableFrontier(stamp.generation, stamp.entryCount, bytes);
		this.#askedWhole = false;
		const allEntries = stamp.entryCount === this.#entries.length;
		if (stamp.revision === this.#bodyRevision) this.#editsUnpublished = false;
		if (
			(allEntries || this.#owesLeaseFenceRewrite()) &&
			stamp.revision === this.#bodyRevision &&
			stamp.prefix === this.#titleSlotLine() + this.#lineFor(this.#header)
		) {
			this.#rewriteRequired = false;
			this.#sealSupersededRewrite = false;
			// The body edit has landed even if appends that raced it still need confirmation.
			if (allEntries) this.#clearDiskError();
		}
	}

	/** Whether storage has accepted every entry: the durable frontier covers the live entry array. */
	#allEntriesHandedToStorage(): boolean {
		const durable = this.#durable;
		return durable?.generation === this.#entriesGeneration && durable.issued === this.#entries.length;
	}

	/** Whether a way out of the session has entries or an in-place edit to save first, which can refuse. */
	holdsUnsavedChange(): boolean {
		return this.#hasUnsavedEntries() || this.#owesEdit();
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
	 *
	 * `onSettle` gets the error of a publish the backend rejected.
	 */
	#confirmDeferredPublish(
		sessionFile: string,
		generation: number,
		onConfirm: () => boolean | undefined,
		onSettle?: (succeeded: boolean, error?: unknown) => void,
	): void {
		const confirmed = this.#storage.confirmWrites?.(sessionFile);
		this.#unconfirmedPublishPath = confirmed ? sessionFile : undefined;
		if (!confirmed) {
			onSettle?.(false);
			return;
		}
		void confirmed
			.then(() => {
				if (generation !== this.#deferredPublishGen) {
					onSettle?.(false);
					return;
				}
				this.#unconfirmedPublishPath = undefined;
				this.#queuedConflictRecoveries = 0;
				let refreshed = false;
				try {
					refreshed = onConfirm() === true;
				} finally {
					onSettle?.(refreshed);
				}
			})
			.catch(err => {
				onSettle?.(false, err);
				if (generation === this.#deferredPublishGen) this.#unconfirmedPublishPath = undefined;
				// A sealed main session must report a fenced refusal through close; subagents follow their parent.
				if (err instanceof SessionLeaseLostError) {
					this.#noteDiskFailure(err);
					return;
				}
				// Another writer changed the file: recover as a write-time conflict does.
				if (generation === this.#deferredPublishGen && this.#recoverQueuedConflict(err, sessionFile)) return;
				// A publish for a session this manager has since left describes
				// none of the current session's state; it is only reported.
				if (sessionFile === this.#sessionFile) {
					this.#fileIsCurrent = false;
					try {
						this.#expectedDiskSize = this.#storage.existsSync(sessionFile)
							? this.#storage.statSync(sessionFile).size
							: null;
					} catch {
						// Backend unreadable: leave the record for the next write to re-establish.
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
		const mask = this.storeMask();
		if (writeToken) writeToken.bodyEpoch = storeMaskEpoch(mask);
		const titleLine = this.#titleSlotLine(mask);
		const headerLine = this.#lineFor(this.#header, mask);
		const entries = this.#entries;
		const entryCount = entries.length;
		const manager = this;
		const maskPass = { walked: 0, same: 0, storedSame: 0 };
		const layout: SessionLineLayout = {
			lines: new Map(),
			maskEpochs: new Map(),
			resumes: new Map(),
			complete: true,
			maskPass,
		};
		let bytes = 0;
		let oversizedLines = new Set<string>();
		// Hashed on each whole pass of the store's: an entry can be edited before the failure arrives, and a store whose
		// spool failed sends what it read the second time.
		const expectsNoFile = this.#expectedDiskSize === null && this.#recoversQueuedConflicts();
		let sent: SessionBodyDigest | undefined;
		const lines: Iterable<string> = {
			*[Symbol.iterator]() {
				bytes = 0;
				oversizedLines = new Set();
				layout.lines.clear();
				layout.maskEpochs.clear();
				layout.resumes.clear();
				maskPass.walked = 0;
				maskPass.same = 0;
				maskPass.storedSame = 0;
				let bytesSinceGc = 0;
				const sending = expectsNoFile ? new Bun.CryptoHasher(SNAPSHOT_DIGEST_ALGORITHM) : undefined;
				for (const line of [titleLine, headerLine]) {
					const lineBytes = Buffer.byteLength(line, "utf8");
					bytes += lineBytes;
					bytesSinceGc += lineBytes;
					sending?.update(line);
					yield line;
				}
				// A restored transcript's archive lineage covers the entry bytes a pass yields: their proof is
				// recorded once the pass is complete, before an atomic publish of them (#recordArchiveRewrite).
				const fingerprint = manager.#archiveLineage ? new Bun.CryptoHasher("sha256") : undefined;
				let contentBytes = 0;
				for (let index = 0; index < entryCount; index++) {
					const entry = entries[index]!;
					const line = withLoopPhase("session.rewrite", () =>
						manager.#lineFor(entry, mask, true, layout, bytes, writeToken),
					);
					const lineBytes = Buffer.byteLength(line, "utf8");
					layout.lines.set(entry.id, { start: bytes, bytes: lineBytes });
					if (lineBytes > TRANSCRIPT_READ_CAP) oversizedLines.add(entry.id);
					bytes += lineBytes;
					bytesSinceGc += lineBytes;
					sending?.update(line);
					if (fingerprint) {
						fingerprint.update(line);
						contentBytes += lineBytes;
					}
					yield line;
					if (bytesSinceGc >= 64 * 1024 * 1024) {
						Bun.gc(false);
						bytesSinceGc = 0;
					}
				}
				if (fingerprint) manager.#recordArchiveRewrite(headerLine, contentBytes, fingerprint.digest("hex"));
				if (sending) {
					const sha256 = sending.digest("hex");
					sent = { bytes, fingerprint: snapshotFingerprint(sha256, sha256) };
				}
			},
		};
		const stamp: SessionBodyStamp = {
			generation: this.#entriesGeneration,
			entryCount,
			revision: this.#bodyRevision,
			prefix: titleLine + headerLine,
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
			get sent() {
				return sent;
			},
			stamp,
		};
	}

	/**
	 * Extend a restored transcript's archive recovery proof to a rewrite's
	 * entry bytes (`bytes` long, SHA-256 `digest`) under `headerLine`, before
	 * the rewrite publishes them (see `recordSessionRestoreRewrite`).
	 */
	#recordArchiveRewrite(headerLine: string, bytes: number, digest: string): void {
		const lineage = this.#archiveLineage;
		if (!lineage) return;
		try {
			recordSessionRestoreRewrite(lineage, this.#sessionId, {
				bytes,
				digest,
				headerDigest: new Bun.CryptoHasher("sha256").update(headerLine).digest("hex"),
			});
		} catch (error) {
			// Metadata failure is not permission to refuse a normal rewrite.
			// The old durable proof/sources stay; later opens report uncertainty.
			this.#archiveLineage = undefined;
			logger.warn("Could not extend archive recovery snapshot; archive sources remain protected", { error });
		}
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
	 * writes go to an existing destination there.
	 */
	#liveRelocationWritePath(): string | null | undefined {
		const relocating = this.#sessionFileRelocating;
		if (!relocating) return null;
		if (relocating.phase === "dest") return relocating.dest;
		if (this.#storage.renameNoReplace) return relocating.phase === "source" ? relocating.source : undefined;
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
	 * A rewrite that this queues for a send of the lock wait `wait` keeps to that
	 * wait's deadline (see {@link #queueWholeRewrite}).
	 */
	#rewriteSynchronously(wait?: LeaseLockWait): void {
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
		if (this.#appendsOnly()) {
			// It reads the file before it appends, which waits: a write here would be a whole body.
			this.#queueWholeRewrite(wait);
			return;
		}
		if (this.#history && !(isSessionExclusive() && this.#sessionOwnedElsewhere())) {
			this.#rewriteWithHistory(wait);
			return;
		}
		try {
			if (this.#sessionOwnedElsewhere()) {
				const sibling = this.#moveOffSessionFile("open-elsewhere");
				// A session that stops instead writes nothing more, at its old path least of all.
				if (!sibling) return;
				targetPath = sibling;
			}
			// A key-indexed store that has not loaded the target's directory: the entries wait for its load.
			if (this.#waitsForScope(targetPath)) {
				this.#fileIsCurrent = false;
				this.#rewriteRequired = true;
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
						const options = { expectedSize: this.#replacedSize(targetPath) };
						if (this.#storage.writeLinesSync) this.#storage.writeLinesSync(targetPath, body.lines, options);
						else this.#storage.writeTextSync(targetPath, Array.from(body.lines).join(""), options);
						break;
					} catch (err) {
						const retryPath = this.#recoverFromWriteConflictSync(err, recoveries);
						if (retryPath) {
							targetPath = retryPath;
							this.#settleWholeWrite(writeToken, false);
							if (this.#appendsOnly()) {
								this.#queueWholeRewrite(wait);
								return;
							}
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
					const deferredPath = targetPath;
					const deferredBody = body;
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
						(succeeded, error) => {
							if (error !== undefined) this.#noteUnansweredFirstPublish(deferredPath, deferredBody, error);
							this.#settleWholeWrite(deferredToken, succeeded);
						},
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
	#rewriteWithHistory(wait?: LeaseLockWait): void {
		this.#fileIsCurrent = false;
		this.#rewriteRequired = true;
		const sessionFile = this.#sessionFile;
		if (sessionFile && !this.#owesMoveOff() && this.#sessionOwnedElsewhere()) {
			this.#moveOffOwed = { file: sessionFile, sessionId: this.#sessionId };
		}
		// Nothing more goes through a writer of a file the session moves off, as the move would close it.
		if (this.#owesMoveOff()) this.#closeWriterEventually();
		this.#queueWholeRewrite(wait);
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
	 * `mayStart` is asked for a rewrite that a lock wait sends by itself, once
	 * all that it waits for has settled and right before it writes. On `false`
	 * nothing is written (see {@link #refusesSend}).
	 */
	async #rewriteAtomically(queuedRecovery = false, mayStart?: () => boolean): Promise<void> {
		if (!this.#persist || !this.#sessionFile) return;
		if (this.#released) return;
		// The body is the whole file: the entries before the newest compaction's cut of a session read from it on are
		// read first, or the body's serialization refuses (SessionHistoryNotLoadedError).
		if (this.#history && !this.#appendsOnly()) await this.loadHistory();
		// A publish now would state the size the recovery is reading again.
		if (!queuedRecovery && this.#queuedConflictRecovery) await this.#queuedConflictRecovery;
		if (this.#appendsOnly()) {
			const sessionFile = this.#sessionFile;
			const refusal = new SessionWriteConflictError(sessionFile, this.#expectedDiskSize, null);
			const appended = await this.#scheduleDiskWork(() => this.#appendLacking(sessionFile, refusal, mayStart));
			if (appended !== false) return;
			if (this.#history) await this.loadHistory();
		}

		const startEpoch = this.#diskEpoch;
		const outcome: FencedRewriteOutcome =
			(await this.#scheduleDiskWork(
				async (): Promise<FencedRewriteOutcome> => {
					const rewrite = await this.#runFencedAtomicRewrite(startEpoch, queuedRecovery, mayStart);
					if (rewrite === "published") {
						this.#fileIsCurrent = true;
						this.#materializeBreadcrumb();
						this.#hasTitleSlot = true;
					}
					return rewrite;
				},
				{ epoch: startEpoch },
			)) ?? "skipped";
		switch (outcome) {
			case "published":
				// Entries recorded while it published follow it as one append (see #appendToCurrentSessionFile).
				if (!this.#released && this.#hasUnsavedEntries()) this.#appendToCurrentSessionFile();
				return;
			case "appends":
				return this.#rewriteAtomically(queuedRecovery);
			case "handedOver":
				await this.#queuedConflictRecovery;
				if (this.#rewriteRequired && this.#diskFailure) throw this.#diskFailure;
				return;
			case "skipped":
				return;
		}
	}

	/**
	 * The first write of a new session file (a subagent's transcript, a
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
	 * `#atomicRewriteFenceEpoch` across the writer close and full-file replace,
	 * and loops on `#atomicRewriteDirty` so any fenced append during the rewrite
	 * is captured before the task resolves. On a store that defers its
	 * publishes, entries recorded while the body published follow it as one
	 * append when they are all the body lacks, instead of another full
	 * rewrite. Returns `skipped` when the disk epoch moved so callers skip
	 * current-marking updates; a body that landed before that change still
	 * advances the durable byte record after readback. A refusal it hands to
	 * the queued-conflict recovery is `handedOver`, not thrown: the caller
	 * settles with that recovery.
	 * If seal overtook the reply, a confirmed current body also clears its own
	 * fresh breadcrumb without replacing a newer pointer.
	 * `mayStart` is asked once, after the last wait before the first pass writes
	 * (see {@link #rewriteAtomically}): a later pass finishes what that one
	 * began, in the sibling of a session that was taken over, say.
	 */
	async #runFencedAtomicRewrite(
		epoch: number,
		queuedRecovery = false,
		mayStart?: () => boolean,
	): Promise<FencedRewriteOutcome> {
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
				if (this.#refusesSend(mayStart)) return "skipped";
				mayStart = undefined;
				if (this.#holdForParentMove()) return "skipped";
				// The fence refuses before a move off another writer's file changes the id and the file.
				this.#assertHistoryLoaded("write the session file whole");
				if (this.#sessionOwnedElsewhere() && !this.#moveOffSessionFile("open-elsewhere")) return "skipped";
				const sessionFile = this.#sessionFile;
				if (!sessionFile) return "skipped";
				if (this.#diskEpoch !== epoch) return "skipped";
				const writeToken = this.#beginWholeWrite();
				let published = false;
				// The body this pass published: entries recorded meanwhile may follow it as one append.
				let publishedStamp: SessionBodyStamp | undefined;
				try {
					const body = this.#serializeBody(writeToken);
					const options = {
						expectedSize: this.#replacedSize(sessionFile),
						commitGuard: () => !this.#released && this.#diskEpoch === epoch,
					};
					try {
						await (this.#storage.writeLinesAtomic
							? this.#storage.writeLinesAtomic(sessionFile, body.lines, options)
							: this.#storage.writeTextAtomic(sessionFile, Array.from(body.lines).join(""), options));
					} catch (error) {
						// Another holder took the session over: the next pass publishes
						// the whole transcript in the sibling it moves to; a session
						// that stops instead publishes nothing more.
						if (error instanceof SessionLeaseLostError && this.#followParentMove()) throw error;
						if (error instanceof SessionLeaseLostError && isSessionExclusive()) {
							this.#moveOffSessionFile("open-elsewhere", { why: "another omp process took its lease over" });
							throw error;
						}
						const claimLost = error instanceof SessionLeaseLostError;
						if (
							(claimLost && recoveries < MAX_WRITE_CONFLICT_RECOVERIES) ||
							(await this.#recoverFromWriteConflict(error, recoveries, queuedRecovery))
						) {
							recoveries++;
							if (this.#appendsOnly()) return "appends";
							// Publish the whole transcript against what the recovery found on the next pass.
							this.#atomicRewriteDirty = true;
							continue;
						}
						// A store that recovers queued conflicts reads the stored size again in its recovery,
						// which publishes this transcript: a size the store refused published nothing to read back.
						if (!queuedRecovery && this.#recoverQueuedConflict(error, sessionFile)) return "handedOver";
						// Before the read-back, which goes over the lines again: they may no longer give what was sent.
						this.#noteUnansweredFirstPublish(sessionFile, body, error);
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
					published = true;
					publishedStamp = body.stamp;
				} finally {
					this.#settleWholeWrite(writeToken, published);
				}
				if (
					publishedStamp &&
					this.#atomicRewriteDirty &&
					this.#appendEntriesRecordedSince(sessionFile, publishedStamp)
				) {
					this.#atomicRewriteDirty = false;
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

	/**
	 * On a store that defers its publishes, save the entries that waited for the
	 * fenced rewrite of `sessionFile` (see `#appendToCurrentSessionFile`) as one
	 * append after its landed body. Returns `false`, leaving them to another
	 * full rewrite, on any other store, during an atomic entry batch or a move,
	 * when the journal changed in another way than by those entries, or when
	 * that append fails before it reaches the store.
	 */
	#appendEntriesRecordedSince(sessionFile: string, stamp: SessionBodyStamp): boolean {
		if (
			!this.#storage.defersSyncPublish ||
			this.#atomicEntryBatch ||
			this.#sessionFileRelocating ||
			sessionFile !== this.#sessionFile
		) {
			return false;
		}
		const durable = this.#durable;
		if (
			!durable ||
			stamp.generation !== this.#entriesGeneration ||
			durable.generation !== stamp.generation ||
			this.#entries.length < stamp.entryCount ||
			stamp.revision !== this.#bodyRevision ||
			stamp.prefix !== this.#titleSlotLine() + this.#lineFor(this.#header)
		) {
			return false;
		}
		// The body and the entries after it hold the whole journal: an entry
		// recorded before the caller marks the file current appends after them.
		this.#fileIsCurrent = true;
		this.#rewriteRequired = false;
		this.#appendTailPastFrontier(durable);
		return this.#allEntriesHandedToStorage();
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
	 * parent. Anything else republishes the whole journal. While a rewrite
	 * refused by a lease fence timeout is owed, it also queues that whole
	 * rewrite after the append. Never throws: the core turn loop calls it
	 * without try/catch, and a failure is reported and retried by the next
	 * append. A send of the lock wait `wait` passes it on to a whole rewrite
	 * that this queues instead, which can start later.
	 */
	#appendToCurrentSessionFile(wait?: LeaseLockWait): void {
		if (this.#pendingDropOfSessionFile()) return;
		// Atomic replacement / move window: do not open a fresh append writer that
		// a Windows EPERM replace could detach from the current JSONL path.
		// - moveTo: write a full body to the live relocation path (source pre-
		//   rename, destination post-rename) so completed entries are durable
		//   without recreating a vacated source. While a refusing rename is
		//   unconfirmed there is none: the entry waits for the move to settle.
		// - in-place atomic fence: supersede the pending publish with a
		//   synchronous full-body rewrite; bumping `#diskEpoch` abandons the
		//   in-flight atomic via its `commitGuard`. Not on a store that defers
		//   its publishes (`defersSyncPublish`): its index can already hold the
		//   in-flight body, so a synchronous rewrite stated against the size
		//   before it is refused. There the entry waits: the fenced rewrite
		//   appends it once its body lands, and an authoritative repair
		//   publishes the whole transcript again with it. The final publication
		//   of a move leaves it to the move's own flush instead, which fails the
		//   move when the append fails: a second full write would store it
		//   where the caller is told it could not be stored.
		if (this.#sessionFileRelocating) {
			this.#rewriteSynchronously(wait);
			return;
		}
		if (this.#atomicRewriteFenceEpoch !== null && this.#atomicRewriteFenceEpoch === this.#diskEpoch) {
			if (!this.#storage.defersSyncPublish) {
				this.#atomicRewriteDirty = true;
				this.#rewriteSynchronously(wait);
				return;
			}
			if (this.#authoritativeRepair || !this.#relocationWriteToken) this.#atomicRewriteDirty = true;
			return;
		}
		// The size check and the writer read the store's view of the file: wait for its directory to load.
		if (this.#sessionFile && this.#waitsForScope(this.#sessionFile)) {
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
			this.#rewriteSynchronously(wait);
			return;
		}
		this.#appendTailPastFrontier(durable);
		// The append keeps this synchronous (flushSync); only a whole rewrite carries edits to stored entries.
		if (!this.#queuedConflictRecovery && this.#owesLeaseFenceRewrite()) this.#queueWholeRewrite(wait);
	}

	/**
	 * Whether `mayStart` holds back a send that a lock wait makes by itself: with a failure still latched it rejects with
	 * that one, which the send was for; without one, another write has stored what the send was for.
	 */
	#refusesSend(mayStart: (() => boolean) | undefined): boolean {
		if (!mayStart || mayStart()) return false;
		if (this.#diskFailure) throw this.#diskFailure;
		return true;
	}

	/**
	 * Queue {@link #rewriteAtomically} as {@link #pendingWholeRewrite}, unless one is pending already. With `wait` the
	 * rewrite is a send of that lock wait, and starts only while the wait allows one, unless an ordinary write needs it
	 * too: one that joins it here, or an append that waits for it ({@link #atomicRewriteDirty}).
	 */
	#queueWholeRewrite(wait?: LeaseLockWait): void {
		if (!wait) this.#pendingRewriteWait = undefined;
		if (this.#pendingWholeRewrite) return;
		this.#pendingRewriteWait = wait;
		const mayStart = (): boolean =>
			!this.#pendingRewriteWait || this.#atomicRewriteDirty || this.#mayWriteFor(this.#pendingRewriteWait);
		const rewrite: Promise<void> = this.#rewriteAtomically(false, mayStart)
			.catch((error: unknown) => {
				this.#noteDiskFailure(error);
			})
			.finally(() => {
				if (this.#pendingWholeRewrite === rewrite) this.#pendingWholeRewrite = undefined;
			});
		this.#pendingWholeRewrite = rewrite;
	}

	/**
	 * The durable frontier when it describes the live entries and the session
	 * file, which no other live process owns, measures exactly what it issued.
	 * Entries another writer appended past it are adopted first when the
	 * bytes past it are this manager's next entries followed only by them, so
	 * this manager's entries follow them instead of a republish writing them
	 * first.
	 */
	#frontierMatchingSessionFile(): DurableFrontier | undefined {
		const sessionFile = this.#sessionFile;
		const durable = this.#durable;
		if (!sessionFile || durable?.generation !== this.#entriesGeneration || this.#sessionOwnedElsewhere())
			return undefined;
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
				complete: false,
			};
			// Whole entries, at most SESSION_TAIL_APPEND_CHUNK_BYTES per append (an
			// entry larger than that goes alone), so a long backlog never becomes
			// one transcript-sized string; every chunk that lands moves the frontier.
			let line: string | undefined;
			let lineBytes = 0;
			for (let from = start; from < end;) {
				let chunk = "";
				let bytes = 0;
				let to = from;
				for (; to < end; to++) {
					if (line === undefined) {
						const entry = this.#entries[to]!;
						line = this.#lineFor(entry, undefined, false, layout, durable.issuedSize + bytes);
						lineBytes = Buffer.byteLength(line, "utf8");
						layout.lines.set(entry.id, { start: durable.issuedSize + bytes, bytes: lineBytes });
						if (lineBytes > TRANSCRIPT_READ_CAP) this.#oversizedLines.add(entry.id);
					}
					if (bytes > 0 && bytes + lineBytes > SESSION_TAIL_APPEND_CHUNK_BYTES) break;
					chunk += line;
					bytes += lineBytes;
					line = undefined;
				}
				this.#appendTailChunk(writer, durable, from, to, chunk, bytes);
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
						if (resume) entry.resume = resume;
						else delete entry.resume;
						this.#loadRevision++;
						this.#notePublished(entry);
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
	 * follow the frontier's issued position, and advance the frontier over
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
	): void {
		// File writers apply the bytes to the OS page cache before returning,
		// so a software crash right after still keeps them.
		if (writer.appendSync && !this.#storage.defersSyncPublish) {
			writer.appendSync(chunk);
			durable.confirmed = durable.issued = end;
			durable.confirmedSize = durable.issuedSize = durable.issuedSize + bytes;
			this.#expectedDiskSize = durable.confirmedSize;
			if (end === this.#entries.length && !this.#rewriteRequired) this.#clearDiskError();
			SessionManager.#storeAccepted(this.#storage, this);
			this.#parentLeaseRefusedFile = undefined;
			return;
		}
		// A backend that only queues the publish (indexed) confirms later: the
		// issued position lets the next append extend past these entries, and
		// the durable size advances only on confirmation, so a lost publish
		// never leaves the CAS token describing bytes the store never accepted.
		if (writer.appendSync) writer.appendSync(chunk);
		const appendedTo = this.#sessionFile ?? "";
		const confirmation = writer.appendSync ? writer.flush() : writer.append(chunk);
		const startSize = durable.issuedSize;
		durable.issued = end;
		durable.issuedSize += bytes;
		const settled = confirmation.then(
			() => {
				if (this.#durable !== durable) return;
				// Confirmations can settle out of order; one that lands past
				// the confirmed position waits until the gap before it fills.
				durable.confirmedAhead.set(start, { end, bytes });
				for (let next = durable.confirmedAhead.get(durable.confirmed); next;) {
					durable.confirmedAhead.delete(durable.confirmed);
					durable.confirmed = next.end;
					durable.confirmedSize += next.bytes;
					next = durable.confirmedAhead.get(durable.confirmed);
				}
				// A later chunk's rejection may have rewound the issued position
				// before this one confirmed; what the store confirmed is issued.
				if (durable.issued < durable.confirmed) {
					durable.issued = durable.confirmed;
					durable.issuedSize = durable.confirmedSize;
				}
				this.#expectedDiskSize = durable.confirmedSize;
				if (durable.confirmed === this.#entries.length && !this.#rewriteRequired) this.#clearDiskError();
				SessionManager.#storeAccepted(this.#storage, this);
				this.#parentLeaseRefusedFile = undefined;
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
				if (err instanceof SessionLeaseFenceTimeoutError && this.#holdsEveryEntry()) return;
				this.#noteDiskFailure(err);
			},
		);
		this.#pendingAppendConfirmations.add(settled);
		void settled.finally(() => this.#pendingAppendConfirmations.delete(settled));
	}

	/**
	 * Persist a title change. Its `title_change` entry is the new leaf, so it
	 * goes through the ordinary append path; the fixed title slot is content,
	 * rewritten in place when it can be and otherwise carried by the next full
	 * rewrite.
	 */
	async #persistTitleChangeEntry(entry: TitleChangeEntry, update: SessionTitleUpdate): Promise<void> {
		if (!this.#persist || !this.#sessionFile) return;
		this.#appendToSessionFile(entry);
		if (!this.#shouldHaveSessionFile()) return;
		const drop = this.#pendingDropOfSessionFile();
		if (drop) {
			drop.titleHeld = true;
			return;
		}
		// A batch's or a move's own full rewrite publishes the slot, and while an
		// entry is missing from storage a full rewrite would only fail again.
		if (this.#atomicEntryBatch || this.#sessionFileRelocating || this.#hasUnsavedEntries()) {
			this.#rewriteRequired = true;
			return;
		}
		if (!this.#hasTitleSlot) {
			this.#rewriteRequired = true;
			await this.#rewriteAtomically();
			return;
		}
		await this.#writeTitleSlot(update);
	}

	/** Write `update` into the title slot in place on the disk queue; when that fails, rewrite the whole file. */
	async #writeTitleSlot(update: SessionTitleUpdate): Promise<void> {
		const epoch = this.#diskEpoch;
		const slotFailed = await this.#scheduleDiskWork(
			async () => {
				const sessionFile = this.#sessionFile;
				if (this.#released || !sessionFile) return false;
				const drop = this.#pendingDropOfSessionFile();
				if (drop) {
					drop.titleHeld = true;
					return false;
				}
				try {
					await this.#storage.updateSessionTitle(sessionFile, maskTitleUpdate(update, this.storeMask()));
					return false;
				} catch {
					this.#rewriteRequired = true;
					return true;
				}
			},
			{ epoch },
		);
		if (slotFailed && this.#diskEpoch === epoch) await this.#rewriteAtomically();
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

	/** `origin`: where an automatic fork that kept nothing branches off (see {@link resolveBranchOrigin}). */
	#resetToNewSession(
		options?: NewSessionOptions,
		forcedSessionFile?: string,
		origin?: SessionBranchOrigin,
		reservation?: NewSessionClaim,
	): string | undefined {
		const reservedClaim = reservation ? this.#switchClaims.get(reservation) : undefined;
		if (reservation && (reservation.sessionId !== options?.sessionId || !reservedClaim?.release)) {
			throw new Error("The new session's ownership claim is no longer held.");
		}
		const previousSessionFile = this.#sessionFile;
		this.#diskTail = Promise.resolve();
		this.#forgetMoveOffs();
		this.#clearDiskError();
		this.#parentLeaseRefusedFile = undefined;
		this.#expectedDiskSize = null;
		this.#unansweredFirstPublishes = undefined;
		this.#oversizedLines = new Set();
		this.#archiveLineage = undefined;
		this.#reconcileSessionDirForFallback();
		if (options?.sessionDir && this.#persist) {
			this.#sessionDir = path.resolve(options.sessionDir);
			this.#storage.ensureDirSync(this.#sessionDir);
			this.#rememberSessionStorageDir(this.#sessionDir);
		}
		this.#sessionId = options?.sessionId ?? mintSessionId();
		this.#taskSiblingCandidate = undefined;
		this.#sessionName = undefined;
		this.#titleSource = undefined;
		this.#titleUpdatedAt = "";
		this.#hasTitleSlot = true;

		const timestamp = reservation?.timestamp ?? nowIso();
		this.#header = {
			type: "session",
			version: CURRENT_SESSION_VERSION,
			id: this.#sessionId,
			timestamp,
			cwd: this.#cwd,
			origin: this.#origin,
			parentSession: options?.parentSession,
			forkTrigger: options?.parentSession === undefined ? undefined : (options.forkTrigger ?? "linked"),
			...origin,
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
		this.#reducerReads = openReducerReads();
		this.#entryIndexes = freshEntryIndexes(this.#entries);
		this.#recooled = undefined;
		this.#recoolCandidates.clear();
		this.#storedEntries = undefined;
		this.#history = undefined;
		this.#historyLoad = undefined;
		this.#resetJournalProvenance();
		this.#index.clear();
		this.#resetColdCut(undefined, false);
		this.#fileIsCurrent = false;
		this.#rewriteRequired = false;
		this.#editsUnpublished = false;
		this.#loadedMalformedRecords = 0;
		this.#forceFileCreation = false;
		this.#draftOnlySessionCleanupArmed = false;
		this.#turnBudgetTotal = null;
		this.#turnBudgetHard = false;
		this.#turnOutputBaseline = 0;
		this.#turnEvalOutput = 0;
		this.#artifactManager = null;
		this.#artifactManagerLocalRoot = null;
		this.#adoptedArtifactManager = null;

		if (this.#persist) {
			this.#sessionFile =
				forcedSessionFile ??
				reservation?.sessionFile ??
				path.join(this.#sessionDir, `${fileSafeTimestamp(timestamp)}_${this.#sessionId}.jsonl`);
			this.#holdPath(this.#sessionFile);
			if (reservedClaim && reservation) {
				this.#switchClaims.delete(reservation);
				SessionManager.#releaseClaimRef(this.#sessionClaim);
				this.#sessionClaim = reservedClaim;
			} else {
				const claimed = this.#claimSession({ draftCwd: this.#cwd, draftDirectories: this.#additionalDirectories });
				if (!claimed && options?.sessionId !== undefined) {
					throw new SessionIdError(`Session id ${this.#sessionId} is already in use.`);
				}
			}
			this.#rememberBreadcrumb(this.#cwd, this.#sessionFile, true);
		} else {
			this.#sessionFile = undefined;
		}

		this.#setArchiveRestoreNotice(undefined);
		this.#notifySessionFileChanged(previousSessionFile);
		return this.#sessionFile;
	}

	#applyEntries(header: SessionHeader, entries: SessionEntry[]): void {
		// Restoring the session this manager already holds (a failed move's rollback) opens no session.
		if (header.id !== this.#sessionId) this.#reducerReads = openReducerReads();
		this.#adoptHeader(header);
		this.#entries = entries;
		this.#loadRevision++;
		this.#readRevision++;
		warnRepairedUsage(normalizeLoadedUsage(entries));
		// Entries that replace the session's whole: the index starts afresh, fenced at the cut when they are a
		// session's from a compaction's cut on.
		this.#index.clear();
		this.#reindexEntries();
	}

	/**
	 * Index `#entries` again after they changed as a whole; the cut is computed again at the next context build. The
	 * index of a session read from its newest compaction on is fenced at the cut ({@link #pathFence}).
	 */
	#reindexEntries(): void {
		const indexes = freshEntryIndexes(this.#entries);
		this.#index.rebuild(this.#entries, this.#history ? this.#pathFence : undefined, (entry, position) =>
			noteEntry(indexes, entry, position),
		);
		this.#entryIndexes = indexes;
		this.#coldCutStale = true;
		this.#recooled = undefined;
		this.#recoolCandidates.clear();
		this.#uncheckedChanges.clear();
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
	 * marks it stale. A cut that is not stale is the one the load applied, for
	 * no model, to the entries it read (a cleared session holds none).
	 */
	#resetColdCut(store: ColdEntryStore | undefined, stale: boolean): void {
		this.#adoptColdStore(store);
		this.#coldCutModel = undefined;
		this.#coldCutStale = stale;
		if (stale || !this.#coldStoreEnabled) {
			this.#appliedCut = undefined;
		} else {
			const rules = coldRules(this.#index.branchView(false), undefined, this.#index.branchFacts());
			this.#appliedCut = { cut: rules.cut, firstReadCompaction: rules.firstReadCompaction };
		}
		this.#uncheckedChanges.clear();
		this.#recooled = undefined;
		this.#recoolCandidates.clear();
	}

	/** Make `store` the one new cold entries go to, holding it in place of the previous one. */
	#adoptColdStore(store: ColdEntryStore | undefined): void {
		if (store === this.#coldStore) return;
		if (this.#coldStore) {
			// The entries the left store and the re-cool name belong to the list this manager is leaving; another
			// manager's that share the store stay for it.
			this.#coldStore.takeHydrated(this.#owns);
			this.#coldStore.release(false);
			this.#recoolCandidates.clear();
			this.#uncheckedChanges.clear();
		}
		this.#closeLeftColdStore = false;
		store?.retain();
		this.#coldStore = store;
		// Entries cold in the previous store note their hydrations there, out of reach of the next re-cool.
		this.#recooled = undefined;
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
	 * The boundary to apply before the next context build, with the rules it was
	 * found by, or undefined when the last one still holds. A trigger (load,
	 * compaction, branch move) marks it stale. A build that names a model whose
	 * provider or API differs from the model the cut was computed for adopts
	 * that model, whose readable compaction can start the context earlier, and
	 * computes the cut again: the first build for a model switched to reads no
	 * cold entry. A build that only measures (`measureOnly`) changes neither.
	 * The cut stays stale until the build applies it ({@link buildSessionContext}).
	 */
	#staleColdBoundary(
		options: SessionContextBuildOptions | undefined,
	): { boundary: ColdBoundary; rules: ColdRules } | undefined {
		if (!this.#coldStoreEnabled || options?.measureOnly) return undefined;
		const model = options?.transcript ? undefined : options?.model;
		const current = this.#coldCutModel;
		if (model && (current === undefined || model.provider !== current.provider || model.api !== current.api)) {
			this.#coldCutModel = model;
			this.#coldCutStale = true;
		}
		this.#takeHydrated();
		if (!this.#coldCutStale && this.#uncheckedChanges.size === 0) return undefined;
		const path = this.#index.branchView(false);
		const rules = coldRules(path, this.#coldCutModel, this.#index.branchFacts());
		if (!this.#coldCutStale) {
			if (!this.#coldRulesMoved(path, rules)) return undefined;
			this.#coldCutStale = true;
		}
		return { boundary: coldBoundaryUnder(this.#entries, path, rules), rules };
	}

	/**
	 * Whether the changes named since the cut was last applied moved what it keeps whole under `rules`, found for
	 * `path`: the cut or the oldest compaction a build reads lies elsewhere, an entry the rules keep whole by position
	 * is cold, or a cold entry a change named belongs whole under them. A change of no input of the cold policy (a
	 * compaction's warning, an archive view kept in its preserved data) moves none of them, and the applied cut holds.
	 */
	#coldRulesMoved(path: readonly SessionEntry[], rules: ColdRules): boolean {
		try {
			const applied = this.#appliedCut;
			if (applied?.cut !== rules.cut || applied.firstReadCompaction !== rules.firstReadCompaction) return true;
			for (const entry of rules.kept) if (isColdEntry(entry)) return true;
			const positions = this.#index.branchFacts().positions;
			for (const entry of this.#uncheckedChanges) {
				if (!isColdEntry(entry) || this.#index.get(entry.id) !== entry) continue;
				const position = positions.get(entry.id);
				if (
					!belongsColdUnder(
						rules,
						entry,
						position !== undefined && path[position] === entry ? position : undefined,
					)
				)
					return true;
			}
			return false;
		} finally {
			this.#uncheckedChanges.clear();
		}
	}

	/**
	 * Take this manager's entries a write made whole from the cold store as re-cool candidates, check the branch facts
	 * against them and tell the entry indexes they changed: a write to a cold entry that no announcement names can
	 * change an input of either. Taken at a re-cool and before each context build checks the cut, not at the write.
	 */
	#takeHydrated(): void {
		const hydrated = this.#coldStore?.takeHydrated(this.#owns);
		if (!hydrated?.size) return;
		const entries = hydrated as ReadonlySet<SessionEntry>;
		// The indexes hear first: a fact found again may read what they keep of the entry.
		this.#noteChanged(entries);
		this.#index.recheckBranchFacts(entries);
	}

	/** Whether `entry` is one this manager holds; managers that share a cold store take only their own hydrations. */
	readonly #owns = (entry: object): boolean => this.#index.get((entry as SessionEntry).id) === entry;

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
		this.#noteProject();
		if (entry.type === "message" && entry.message.role === "assistant" && normalizeAssistantUsage(entry.message)) {
			logger.warn("Assistant message recorded with incomplete usage", { id: entry.id });
		}
		this.#recordedHere.add(entry);
		this.#entries.push(entry);
		const leafBefore = this.#index.leafId();
		noteEntry(this.#entryIndexes, entry, this.#entries.length - 1);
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

	/**
	 * The spill manager: the adopted parent's, else one over this session's
	 * `local://` root — `<session>/local`, or `$TMPDIR/omp-local/<sessionId>`
	 * without a session file. Rebuilt when that root moves.
	 */
	#artifactManagerForSession(): ArtifactManagerApi {
		if (this.#adoptedArtifactManager) return this.#adoptedArtifactManager;

		const sessionFile = this.#sessionFile;
		const sessionDir = artifactsDirectoryFor(sessionFile);
		const localRoot = resolveLocalRoot({ getArtifactsDir: () => sessionDir, getSessionId: () => this.#sessionId });
		if (this.#artifactManager && this.#artifactManagerLocalRoot === localRoot) return this.#artifactManager;

		const pendingCopy = this.#pendingArtifactCopy;
		this.#artifactManager = new ArtifactManager(
			localRoot,
			sessionDir,
			sessionFile && pendingCopy?.sessionFile === sessionFile ? pendingCopy.done : undefined,
		);
		this.#artifactManagerLocalRoot = localRoot;
		return this.#artifactManager;
	}

	#notifyLocationListeners(): void {
		for (const callback of Array.from(this.#locationChangedCallbacks)) {
			try {
				callback();
			} catch (err) {
				logger.warn("SessionManager: location change hook failed", { error: String(err) });
			}
		}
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
		return this.#blobs.putSync(data, options);
	}

	/** Materialize stored attachments without retaining their bytes in session history. */
	resolveRequestImages<T extends object>(values: T[]): Promise<T[]> {
		return resolveSessionRequestImages(values, this.#blobs);
	}

	/** Restore detached consumer images without writing blobs or references back to the tier. */
	resolveReadOnlyImages<T extends object>(values: T[]): Promise<T[]> {
		return resolveSessionReadOnlyImages(values, this.#blobs);
	}

	/** Capture complete entry history for external rollback readers; clones use the internal partial-state snapshot. */
	captureState(): SessionManagerStateSnapshot {
		this.#assertHistoryLoaded("capture the session's entry history");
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
		return {
			cwd: this.#cwd,
			sessionDir: this.#sessionDir,
			sessionStorageDirs: this.#sessionStorageDirs,
			sessionId: this.#sessionId,
			sessionName: this.#sessionName,
			titleSource: this.#titleSource,
			titleUpdatedAt: this.#titleUpdatedAt,
			hasTitleSlot: this.#hasTitleSlot,
			sessionFile: this.#sessionFile,
			archiveRestoreNotice: this.#archiveRestoreNotice(),
			archiveLineage: this.#archiveLineage ? { ...this.#archiveLineage } : undefined,
			expectedDiskSize: this.#expectedDiskSize,
			oversizedLines: new Set(this.#oversizedLines),
			onDisk: this.#fileIsCurrent,
			needsRewrite: this.#rewriteRequired,
			journal: this.#journal,
			editsUnpublished: this.#editsUnpublished,
			durable:
				this.#durable?.generation === this.#entriesGeneration && this.#durable.issued === this.#durable.confirmed
					? { count: this.#durable.confirmed, size: this.#durable.confirmedSize }
					: undefined,
			draftOnlySessionCleanupArmed: this.#draftOnlySessionCleanupArmed,
			fallbackRuntimeOnly: this.#fallbackRuntimeOnly,
			fallbackSessionDir: this.#fallbackSessionDir,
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
			provenanceWholeRevision,
			provenancePatchRevision,
			provenanceInvalid,
			lineMaskEpochs,
			recordMaskEpochs,
			patchMasks,
			untrustedEntries,
			acceptedEntryPatchRevisions,
			coldStore: this.#coldStore,
			coldCutModel: this.#coldCutModel,
			history: this.#history,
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
		const clone = new SessionManager(
			this.#cwd,
			this.#sessionDir,
			persist,
			this.#storage,
			this.#sessionStorageDirs,
			this.#coldStoreEnabled,
		);
		clone.#storeMasking = this.#storeMasking;
		clone.#suppressBreadcrumb = true;
		clone.restoreState(this.#captureState());
		clone.#handedId = persist ? this.#sessionId : undefined;
		// A change the host still owes stays the host's.
		clone.#rewriteRequired = false;
		if (!persist) {
			clone.#sessionFile = undefined;
			clone.#setArchiveRestoreNotice(undefined);
			clone.#archiveLineage = undefined;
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
		// A switch refused while a transcript is held (see #refuseSwitchWhileHeld) changed nothing, and a rollback must
		// not replace the entries or the file the hold sends.
		if (this.#heldBasis !== undefined) return;
		const previousSessionFile = this.#sessionFile;
		this.#closeWriterEventually();
		this.#diskTail = Promise.resolve();
		this.#clearDiskError();

		this.#cwd = snapshot.cwd;
		this.#sessionDir = snapshot.sessionDir;
		this.#sessionStorageDirs = snapshot.sessionStorageDirs;
		this.#sessionFile = snapshot.sessionFile;
		// A refusal of the file the snapshot names still holds; one of another file says nothing of it.
		if (this.#parentLeaseRefusedFile !== this.#sessionFile) this.#parentLeaseRefusedFile = undefined;
		this.#latchArchiveRestoreNotice(snapshot.archiveRestoreNotice);
		this.#archiveLineage = snapshot.archiveLineage ? { ...snapshot.archiveLineage } : undefined;
		this.#expectedDiskSize = snapshot.expectedDiskSize;
		this.#oversizedLines = new Set(snapshot.oversizedLines);
		this.#fileIsCurrent = snapshot.onDisk;
		this.#rewriteRequired = snapshot.needsRewrite;
		this.#forceFileCreation = snapshot.onDisk;
		this.#draftOnlySessionCleanupArmed = snapshot.draftOnlySessionCleanupArmed;
		this.#fallbackRuntimeOnly = snapshot.fallbackRuntimeOnly;
		this.#fallbackSessionDir = snapshot.fallbackSessionDir;
		// A completed moveTo drops the stash, so a rollback restores it here.
		this.#taskSiblingCandidate = snapshot.taskSiblingCandidate;
		// A snapshot of a session read from its newest compaction on holds the entries from the cut on.
		this.#history = snapshot.history;
		this.#historyLoad = undefined;
		this.#applyEntries(snapshot.header, [...snapshot.entries]);
		// The leaf the snapshot had, not the newest entry the replay above leaves it on.
		if (snapshot.leafId === null || this.#index.has(snapshot.leafId)) this.#index.setLeaf(snapshot.leafId);
		this.#storedLines = new Map(snapshot.storedLines);
		this.#editsUnpublished = snapshot.editsUnpublished;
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
		this.#durable = snapshot.durable
			? durableFrontier(this.#entriesGeneration, snapshot.durable.count, snapshot.durable.size)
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
			SessionManager.#releaseClaimRef(claim);
			this.#sessionClaim = undefined;
		}

		this.#titleSource = snapshot.titleSource;
		this.#titleUpdatedAt = snapshot.titleUpdatedAt;
		this.#hasTitleSlot = snapshot.hasTitleSlot;
		this.#artifactManager = null;
		this.#artifactManagerLocalRoot = null;
		this.#adoptedArtifactManager = null;

		if (this.#sessionFile) this.#rememberBreadcrumb(this.#cwd, this.#sessionFile);
		// The restored session is the one this manager's agent loop now writes.
		if (this.#writerOwned) this.#claimSession();
		this.#notifySessionFileChanged(previousSessionFile);
	}

	/**
	 * Detach the current session's ownership lease without releasing its OS lock, so a
	 * transactional switch (`AgentSession.switchSession`) can hold the outgoing lease until
	 * commit and restore it on rollback with no gap another process could claim. When an outer
	 * switch already detached a live claim for the current session (for example, a nested switch
	 * started from a same-session reload), this switch shares that claim via a handle of its own.
	 * The switch passes the returned handle back to {@link commitSessionClaim} or
	 * {@link restoreSessionClaim}.
	 */
	takeSessionClaim(): SessionClaimHandle | undefined {
		let claim = this.#sessionClaim;
		if (claim?.release && this.#heldBasis) {
			// The claim a held transcript keeps (see close) stays with the hold until its send: a switch that takes it
			// after the close (one admitted before a dispose) shares it with a reference of its own.
			claim.refs++;
		} else if (claim) {
			this.#sessionClaim = undefined;
			if (!claim.release) {
				SessionManager.#releaseClaimRef(claim);
				claim = undefined;
			}
		}
		if (!claim && !this.#released) {
			for (const active of this.#switchClaims.values()) {
				if (active.sessionId === this.#sessionId && active.release) {
					active.refs++;
					claim = active;
					break;
				}
			}
		}
		if (!claim) return undefined;
		const handle: SessionClaimHandle = { sessionId: claim.sessionId };
		this.#switchClaims.set(handle, claim);
		return handle;
	}

	/**
	 * Finalize a claim {@link takeSessionClaim} detached once its switch commits: releases this
	 * switch's reference when switching to another session (releasing the OS lock once no other
	 * holder remains), or retains the claim across a same-session reload without duplicating its
	 * holder count. On a sealed manager (a dispose ran during the switch) this reference is
	 * released either way: nothing would close it again.
	 */
	commitSessionClaim(previousClaim: SessionClaimHandle | undefined): void {
		if (!previousClaim) return;
		const claim = this.#switchClaims.get(previousClaim);
		if (!claim) return;
		this.#switchClaims.delete(previousClaim);
		if (!this.#released && claim.release && claim.sessionId === this.#sessionId && !this.#sessionClaim?.release) {
			SessionManager.#releaseClaimRef(this.#sessionClaim);
			this.#sessionClaim = claim;
			return;
		}
		SessionManager.#releaseClaimRef(claim);
	}

	/**
	 * Undo a switch's claim change on rollback: releases any claim acquired on the aborted
	 * target and restores the outgoing claim {@link takeSessionClaim} detached. On a sealed
	 * manager (a dispose ran during the switch) the outgoing claim is released, not restored.
	 * `sessionFile` is the file the rollback returns to. Where its header now names another
	 * session (a writer without the lease replaced it while the switch ran), every claim on the
	 * claim's session is given up, with every switch's handle on one, so no later commit attaches
	 * one again: the next write claims anew, the storage refuses the replaced file, and the
	 * session moves to a sibling.
	 */
	restoreSessionClaim(previousClaim: SessionClaimHandle | undefined, sessionFile: string | undefined): void {
		const claim = previousClaim ? this.#switchClaims.get(previousClaim) : undefined;
		if (previousClaim) this.#switchClaims.delete(previousClaim);
		// The claim a held transcript keeps (see close) is the hold's, not one the switch took on its target.
		if (!this.#heldBasis) {
			SessionManager.#releaseClaimRef(this.#sessionClaim);
			this.#sessionClaim = undefined;
		}
		if (!claim) return;
		if (this.#released) {
			SessionManager.#releaseClaimRef(claim);
			return;
		}
		// A restored claim lets the next write skip the storage's header check, so read the header
		// once here. A missing file or one with no readable header still counts as this session's,
		// as the storage's own claim counts it.
		const onDisk = sessionFile ? readSessionHeaderIdSync(sessionFile) : undefined;
		if (onDisk !== undefined && onDisk !== claim.sessionId) {
			this.#giveUpSessionClaims(claim.sessionId, claim);
			return;
		}
		this.#sessionClaim = claim;
	}

	/**
	 * Give up every ownership claim this manager holds on `sessionId` at once, `#sessionClaim` when
	 * it is on that session and every switch's handle on it, without closing the writer: for a
	 * session that failed closed and writes no more (`AgentSession.switchSession` when the cwd could
	 * not be changed back), so another process can claim it while this one lives on, also when a
	 * switch started meanwhile holds the claim in its own handle. Claims on other sessions stay. A
	 * later write claims anew.
	 */
	giveUpSessionClaim(sessionId: string): void {
		const claim = this.#sessionClaim?.sessionId === sessionId ? this.#sessionClaim : undefined;
		if (claim) this.#sessionClaim = undefined;
		this.#giveUpSessionClaims(sessionId, claim);
	}

	/**
	 * Give up `claim`, if any, and the claim of every switch's handle on `sessionId`, removing those
	 * handles, so no holder is left and no later commit attaches one again.
	 */
	#giveUpSessionClaims(sessionId: string, claim: OwnedSessionClaim | undefined): void {
		for (const [handle, held] of this.#switchClaims) {
			if (held.sessionId !== sessionId) continue;
			this.#switchClaims.delete(handle);
			SessionManager.#giveUpClaim(held);
		}
		SessionManager.#giveUpClaim(claim);
	}

	/** Drop one reference to `claim`, releasing its OS lease once the last holder settles. */
	static #releaseClaimRef(claim: OwnedSessionClaim | undefined): void {
		if (!claim || claim.refs <= 0) return;
		if (--claim.refs > 0) return;
		claim.release?.();
		claim.release = undefined;
	}

	/**
	 * Release `claim`'s OS lease at once regardless of remaining references: by {@link close}, and
	 * by {@link #giveUpSessionClaims} for a session whose file was replaced or that failed closed.
	 */
	static #giveUpClaim(claim: OwnedSessionClaim | undefined): void {
		if (!claim) return;
		claim.refs = 0;
		claim.release?.();
		claim.release = undefined;
	}

	/**
	 * Undo a {@link moveTo} using a {@link captureState} snapshot: rename the
	 * session and artifacts back into the captured bucket, then restore the
	 * captured metadata (cwd, header, additionalDirectories) and the stashed
	 * sibling candidate the forward move dropped. The session file goes back
	 * to the snapshot's own key: on a store that keeps keys as given, a
	 * relative key's session would otherwise land at the absolute key the
	 * resolved directory and its name make, apart from the key the restored
	 * state, its claim and its stored tree name (file storage resolves both to
	 * one file, and moves there as before). The entries and the leaf stay as
	 * they are, a record another writer appended that the move took in among
	 * them. The captured header is
	 * persisted after relocation so a fresh open of the source session sees the
	 * pre-move metadata, including workspace roots the move filtered out.
	 * Rollbacks must not re-enter forward-move hooks, so this bypasses
	 * AgentSession entirely. If the rename-back itself fails, the
	 * manager stays pointed at the actual moved file (restoring the snapshot
	 * would split the transcript across a recreated source and the stranded
	 * target) and the error names where the session file actually lives.
	 */
	async rollbackMove(snapshot: SessionManagerStateSnapshot): Promise<void> {
		try {
			const targetSessionDir = snapshot.sessionFile ? path.dirname(snapshot.sessionFile) : snapshot.sessionDir;
			// File storage moves through the public moveTo, as it always has; a store that keeps keys as given
			// names the snapshot's own key, which the public call cannot.
			if (this.#storage instanceof FileSessionStorage) await this.moveTo(snapshot.cwd, targetSessionDir);
			else await this.#moveTo(snapshot.cwd, targetSessionDir, snapshot.sessionFile);
		} catch (error) {
			const movedFile = this.getSessionFile();
			throw new Error(
				`could not relocate the session back to ${snapshot.sessionDir} (${error instanceof Error ? error.message : String(error)}); the session file remains at ${movedFile}`,
			);
		}
		// What the move changed goes back: the cwd, the directories, the file, the header with its title, and the
		// runtime-only fallback and stashed sibling candidate it dropped. The entries, the leaf and the journal state
		// stay as the move back left them: it published those entries, and #expectedDiskSize describes that body.
		// The entries can hold more than the snapshot's: a record another writer appended that either move took in,
		// which a rewrite of the snapshot's entries against that size would erase.
		this.restoreState({
			...this.#captureState(),
			cwd: snapshot.cwd,
			sessionDir: snapshot.sessionDir,
			sessionStorageDirs: snapshot.sessionStorageDirs,
			sessionFile: snapshot.sessionFile,
			header: snapshot.header,
			sessionName: snapshot.sessionName,
			titleSource: snapshot.titleSource,
			titleUpdatedAt: snapshot.titleUpdatedAt,
			hasTitleSlot: snapshot.hasTitleSlot,
			fallbackRuntimeOnly: snapshot.fallbackRuntimeOnly,
			fallbackSessionDir: snapshot.fallbackSessionDir,
			taskSiblingCandidate: snapshot.taskSiblingCandidate,
		});
		// Persist the captured header so disk and memory agree after a fresh open.
		if (this.#persist && this.#sessionFile) {
			this.#durable = undefined;
			this.#forceFileCreation = true;
			this.#rewriteRequired = true;
			await this.#rewriteAtomically();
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
	 * rejects with the failure and changes nothing.
	 *
	 * `onLeave` must stay synchronous with target adoption: a rollback snapshot
	 * taken before the final drain misses outgoing writes, and one taken
	 * after adoption holds the target instead.
	 */
	async setSessionFile(
		sessionFile: string,
		options?: {
			claim?: { waitMs?: number; onWait?: (holder: SessionClaimHolder) => void };
			onLeave?: () => void;
		},
	): Promise<void> {
		if (this.#exclusiveStop) await this.#refuseSwitchAfterStop(this.#exclusiveStop);
		this.#refuseSwitchWhileHeld();
		const previousSessionFile = this.#sessionFile;
		const leftMark = this.#leftSessionsMark;
		const switched: { left?: { id: string; file: string }; onLeave?: () => void } = { onLeave: options?.onLeave };
		await this.#setSessionFileClaiming(sessionFile, options?.claim, switched);
		const left = switched.left;
		if (left && this.#sessionId !== left.id) this.#recordLeftSession(left.id, left.file);
		// The paths this switch left settle before it returns: the session left and each sibling or fork a move off it
		// made, their writes and the releases of the claims that fence them. A drain of one path waits for that path
		// alone, so the drains of this manager's current file during the switch no longer cover them; no other
		// session's writes are waited for.
		const leftPaths = new Set(this.getLeftSessions(leftMark).map(entry => entry.file));
		if (previousSessionFile !== undefined && previousSessionFile !== this.#sessionFile)
			leftPaths.add(previousSessionFile);
		for (const file of leftPaths) await this.#storage.drain(file).catch(() => undefined);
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
		switched: { left?: { id: string; file: string }; onLeave?: () => void },
	): Promise<void> {
		const storage = this.#storage;
		if (!claim || !storage.acquireSessionClaim || !this.#persist) {
			return this.#setSessionFile(sessionFile, { switched });
		}
		// The claim is taken on the key the switch loads, so it never lands on another session's absolute key.
		const key = await SessionManager.#sessionKey(sessionFile, storage);
		// An append to this file still running (a stopped work pool's discards, `appendCustomEntriesToFile`) writes
		// as the journal's writer: let it land before this switch takes the writer claim, or the two meet, and the
		// append's session or this one moves to a sibling.
		await SessionManager.#pendingAppends.get(path.resolve(key));
		const sessionId = await readSessionHeaderId(key, storage);
		if (!sessionId) return this.#setSessionFile(key, { switched });
		// A reload of the session this manager holds keeps its own claim through the load: a write in between (a work
		// pool's record; a reload cancels no jobs) takes that claim, not the switch's handover slot, which is the only
		// one left once the manager gives its own back and which a write's claim cannot share. The adoption then lets
		// the switch's duplicate slot go.
		const rereads = this.#rereadsItsOwnSession(sessionId, key);
		let holder: SessionClaimHolder | undefined;
		let lockedOut = false;
		let release: (() => void) | null;
		for (;;) {
			holder = undefined;
			lockedOut = false;
			release = await storage.acquireSessionClaim(sessionId, key, {
				waitMs: claim.waitMs,
				onWait: found => {
					holder = found;
					claim.onWait?.(found);
				},
				onLockedOut: () => {
					lockedOut = true;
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
		const claimed = { sessionId, release, holder, lockedOut, adopted: false };
		try {
			await this.#setSessionFile(key, { claimed, switched, keepClaim: rereads });
		} finally {
			if (!claimed.adopted) release?.();
		}
	}

	/**
	 * The one archive-recovery decision for {@link open} (with or without
	 * `throwIfMissing`) and {@link setSessionFile}:
	 *
	 * - A requested archive restores, or fails with its cause and retry command.
	 *   An occupant B at its live destination is an identity conflict.
	 * - An unpaired live path without a restore record skips inspection. An owned
	 *   path with absent inspection and no archive keeps ordinary ENOENT/new loading.
	 * - A live path with evidence (a by-id or legacy record, including a pending
	 *   bound to its paired archive after a move, or an existing paired archive)
	 *   restores. A failure falls back to the requested file only after proving a
	 *   readable header and a fresh valid load, and only if it is not durably
	 *   incomplete. An identity conflict opens an existing B only as B.
	 * - Unknown lookup, inspection or archive access falls back the same way.
	 *
	 * A missing path with archive evidence therefore never becomes a blank session.
	 * Remote backends and unrelated paths have no filesystem pair.
	 */
	static async #resolveSessionRecovery(requestedFile: string, storage: SessionStorage): Promise<SessionRecovery> {
		if (!(storage instanceof FileSessionStorage)) return { kind: "none" };
		if (isArchivedSessionPath(requestedFile)) {
			try {
				return { kind: "restored", restored: await restoreArchivedSession(requestedFile) };
			} catch (error) {
				throw SessionManager.#recoveryError("Cannot finish archive recovery", requestedFile, requestedFile, error);
			}
		}
		const paired = archivedSessionPathForLive(requestedFile);
		const inspectionFailure = (error: unknown) =>
			SessionManager.#recoveryError("Cannot inspect local archive recovery state", requestedFile, paired, error);
		let archiveFile: string | undefined;
		try {
			archiveFile = await archiveForSessionRestore(requestedFile);
		} catch (error) {
			const inspection = await inspectSessionRestoreState(requestedFile).catch(() => {
				throw inspectionFailure(error);
			});
			if (inspection.state === "incomplete") throw inspectionFailure(error);
			return SessionManager.#openRequestedLive(requestedFile, inspectionFailure(error), {
				message: "Cannot inspect local archive recovery state",
				path: inspection.state === "unknown" ? inspection.path : requestedFile,
				error,
			});
		}
		// Keep the by-id lookup above: a moved session can have recovery outside
		// the sessions tree. Without that evidence an unpaired path is unrelated.
		if (!paired && archiveFile === undefined) return { kind: "none" };
		let incomplete = archiveFile !== undefined;
		if (!incomplete) {
			const inspection = await inspectSessionRestoreState(requestedFile).catch(error => {
				throw inspectionFailure(error);
			});
			if (inspection.state === "unknown") {
				return SessionManager.#openRequestedLive(requestedFile, inspectionFailure(inspection.error), {
					message: "Cannot inspect local archive recovery state",
					path: inspection.path,
					error: inspection.error,
				});
			}
			incomplete = inspection.state === "incomplete";
			archiveFile = paired;
		}
		if (!archiveFile) return { kind: "none" };
		if (!incomplete) {
			try {
				if (!(await storage.exists(archiveFile))) return { kind: "none" };
			} catch (error) {
				return SessionManager.#afterRecoveryFailure(requestedFile, archiveFile, error);
			}
		}
		try {
			return { kind: "restored", restored: await restoreArchivedSession(archiveFile, undefined, requestedFile) };
		} catch (error) {
			return SessionManager.#afterRecoveryFailure(requestedFile, archiveFile, error);
		}
	}

	/** Re-inspect after a failure: a record it left behind, or one already there, is never bypassed. */
	static async #afterRecoveryFailure(
		requestedFile: string,
		archiveFile: string,
		error: unknown,
	): Promise<SessionRecovery> {
		const failure = SessionManager.#recoveryError(
			"Cannot finish archive recovery",
			requestedFile,
			archiveFile,
			error,
		);
		if (error instanceof ArchiveRestoreIdentityError)
			return SessionManager.#openRequestedLive(requestedFile, failure);
		const inspection = await inspectSessionRestoreState(requestedFile).catch(() => {
			throw failure;
		});
		if (inspection.state === "unknown") {
			logger.warn(`Cannot inspect local archive recovery state: ${toError(inspection.error).message}`, {
				path: inspection.path,
				error: inspection.error,
			});
		}
		if (inspection.state === "incomplete") throw failure;
		return SessionManager.#openRequestedLive(requestedFile, failure, {
			message: "Cannot access paired archive",
			path: archiveFile,
			error,
		});
	}

	/** Prove a readable session header before offering the requested live file as a fallback. */
	static async #openRequestedLive(
		requestedFile: string,
		failure: Error,
		warning?: { message: string; path: string; error: unknown },
	): Promise<SessionRecovery> {
		const readable = await readSessionHeaderPrefix(requestedFile).catch(() => undefined);
		if (!readable) throw failure;
		if (warning) {
			logger.warn(`${warning.message}; opening the readable live session: ${toError(warning.error).message}`, {
				path: warning.path,
				error: warning.error,
			});
		}
		return { kind: "live", failure };
	}

	static #recoveryError(
		action: string,
		requestedFile: string,
		archiveFile: string | undefined,
		error: unknown,
	): Error {
		return new Error(
			`${action} for "${requestedFile}": ${toError(error).message}.` +
				(archiveFile ? ` Retry with \`${archiveRestoreCommand(archiveFile)}\`.` : ""),
			{ cause: error },
		);
	}

	/** Keep the recovery's cause and retry command when its fresh probe or load fails. */
	static #recoveryLoadError(requestedFile: string, recovery: SessionRecovery, error: unknown): unknown {
		if (recovery.kind === "live") return recovery.failure;
		if (recovery.kind === "restored") {
			return SessionManager.#recoveryError(
				"Cannot finish archive recovery",
				requestedFile,
				recovery.restored.archivePath,
				error,
			);
		}
		return error;
	}

	async #setSessionFile(
		sessionFile: string,
		options?: Pick<TranscriptLoadOptions, "throwIfMissing" | "preloaded"> & {
			newSession?: NewSessionOptions;
			keepClaim?: boolean;
			/** The archive recovery {@link open} already resolved for this file (see {@link #resolveSessionRecovery}). */
			recovery?: SessionRecovery;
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
				/** Whether the storage reported the claim's final attempt locked out (`onLockedOut`). */
				lockedOut: boolean;
				adopted: boolean;
			};
			/**
			 * Set to the session the switch leaves, read once the drain and the claim release are over (see
			 * {@link setSessionFile}): a write the drain runs, or a lease loss while the claim waited, can move the
			 * session to a sibling, and that sibling is the session left.
			 */
			switched?: { left?: { id: string; file: string }; onLeave?: () => void };
			/**
			 * {@link open}'s choice of workspace: the cwd of the header it probed, and the session dir and launch
			 * cwd it chose from. A transcript replaced since records its own, which then chooses.
			 */
			opened?: { probedCwd: string | undefined; sessionDir: string | undefined; initialCwd: string | undefined };
			/**
			 * The header and title slot {@link open} read from the first 4 KiB, for the partial read to start from. A
			 * fail-closed open read it before it waited for the recorded cwd: its partial read reads it again (see
			 * {@link #loadTranscriptTail}).
			 */
			head?: SessionHead;
		},
	): Promise<void> {
		if (!options?.appendsAwaited) await SessionManager.#pendingAppends.get(path.resolve(sessionFile));
		// A whole rewrite queued for the session left, such as one that reads the entries before the newest compaction's
		// cut first (#rewriteWithHistory), publishes it, or the sibling it moves to, before the switch reads anything.
		await this.#pendingWholeRewrite;
		// Entries that wait for the store to load the session file are written to it before the switch leaves it; when
		// that load fails, the switch rejects with the failure, as flush() does, and changes nothing.
		const loadFailure = await this.#writeEntriesWaitingForLoad();
		if (loadFailure) throw loadFailure;
		await this.#drainBeforeSwitch();
		const switching = options?.switched !== undefined;
		if (options?.switched) {
			this.#activeSwitch = options.switched;
			if (this.#sessionFile && this.#heldAdoptionFile !== this.#sessionFile) {
				options.switched.left = { id: this.#sessionId, file: this.#sessionFile };
			}
		}
		const priorSessionId = this.#sessionId;
		const priorSessionFile = this.#sessionFile;
		const priorCellBeforeRead = {
			journal: this.#journal,
			cell: this.#journalProvenance,
			wholeRevision: this.#journalProvenance.wholeRevision,
			patchRevision: this.#journalProvenance.patchRevision,
			quiescent: this.#journalProvenance.activeWholeWrites === 0 && this.#journalProvenance.activePatches === 0,
		};
		const peerCellsBeforeRead = new Map<
			string,
			{
				journal: Journal;
				cell: JournalProvenance;
				wholeRevision: number;
				patchRevision: number;
				quiescent: boolean;
			}
		>();
		let requestedFile = path.resolve(sessionFile);
		let resolvedSessionFile = requestedFile;
		let restored: RestoredSession | undefined;
		let archiveLineage: ArchiveRestoreLineage | undefined;
		let loaded: LoadedTranscript;
		let headerCwd: string | undefined;
		let headerCwdEnterable = false;
		let reprobedWorkspace: { cwd: string; sessionDir: string } | undefined;
		try {
			const refreshWithRead = readsRefreshing(this.#storage);
			// The key the store keeps the session under (#sessionKey): on a store that keeps keys as given, a relative
			// key it holds, or a new subagent transcript under its parent's own prefix, as given. A same-path whole
			// probe (`preloaded`, from #open) already selected that key: adoption keeps it without resolving it again.
			requestedFile = options?.preloaded
				? sessionFile
				: await SessionManager.#sessionKey(sessionFile, this.#storage, options?.newSession?.parentSession);
			resolvedSessionFile = requestedFile;
			const recovery =
				options?.recovery ?? (await SessionManager.#resolveSessionRecovery(requestedFile, this.#storage));
			restored = recovery.kind === "restored" ? recovery.restored : undefined;
			if (restored) resolvedSessionFile = restored.sessionPath;
			// An earlier probe is only a strategy hint on a refreshing store; its read below must read the current bytes.
			// A recovery never reuses a probe as its transcript either: it reads a fresh valid file through the ordinary
			// cold loader, fingerprinting the same raw bytes before migration or patch replay.
			const preloaded = refreshWithRead || recovery.kind !== "none" ? undefined : options?.preloaded;
			// A refreshing store opens with one refreshing read, so it takes no tail read (#loadTranscriptTail): it
			// reads the whole session, and its stored row with it. A recovered transcript is read whole too.
			const tailRead = !refreshWithRead && recovery.kind === "none";
			// Keep this point read after pending writes and archive restoration. On Redis it reads the transcript and
			// its stored row together; neither the resolver nor #open's earlier workspace probe can supply this row
			// because another writer may have changed the file while those calls yielded. Otherwise a key-indexed
			// store answers the synchronous calls on the session file only for a path it loaded: read it by its key,
			// anew even when an earlier load of its directory holds it, so a file another process wrote since that
			// load opens as stored, never as missing. `open`'s probe made that read of the path it names, and read the
			// transcript it hands over whole (`preloaded`) right after it, so the entries and the index come from one
			// read: load keeps that snapshot unless its scope was released, and only a release since then can have
			// let go of the key, and the load reads it again then. Its directory is not loaded; a call on another
			// path loads that path, or the directory it lists.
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
						journal: liveClone.#journal,
						cell: peerCell,
						wholeRevision: peerCell.wholeRevision,
						patchRevision: peerCell.patchRevision,
						quiescent: peerCell.activeWholeWrites === 0 && peerCell.activePatches === 0,
					});
				}
			}
			// A session that holds a compaction is read from its newest compaction's cut on, its older entries left
			// for loadHistory(); a recovered transcript (an archived copy among them), and a transcript the caller
			// already read whole, are read whole. So is one whose claim another process refused: the adoption below
			// moves it to a sibling (or its parent follow does), published whole, before any await could read the
			// entries before a cut.
			const refusedClaim = options?.claimed?.release === null;
			try {
				loaded =
					(!tailRead || preloaded || resolvedSessionFile !== requestedFile || refusedClaim
						? undefined
						: await this.#loadTranscriptTail(resolvedSessionFile, options?.head, options?.throwIfMissing)) ??
					(await this.#loadTranscript(resolvedSessionFile, {
						throwIfMissing: options?.throwIfMissing || recovery.kind !== "none",
						preloaded,
						contentSnapshotBytes: restored?.lineage?.snapshot.bytes,
						refresh: refreshWithRead,
					}));
				if (recovery.kind !== "none" && (loaded.invalidHeader || !loaded.header)) {
					loaded.coldStore?.close();
					throw new Error(
						loaded.invalidHeader
							? `Cannot resume session "${resolvedSessionFile}": the session header is missing or malformed.`
							: `Cannot resume session "${resolvedSessionFile}": the session file holds no entries.`,
					);
				}
			} catch (error) {
				throw SessionManager.#recoveryLoadError(requestedFile, recovery, error);
			}
			if (restored?.lineage && Bun.deepEquals(loaded.contentSnapshot, restored.lineage.snapshot)) {
				archiveLineage = { ...restored.lineage };
			}
			try {
				if (loaded.invalidHeader) {
					throw new Error(
						`Cannot resume session "${resolvedSessionFile}": the session header is missing or malformed. The file was not modified.`,
					);
				}
				// Every await of the load runs before the new file is set, so the file, the id and the entries change
				// in one step: a write in between would claim the session left's id at the new file's path. The load
				// itself migrates the entries, applies their prune and patch records, and gives the blobs they name
				// their reference rows (see #loadTranscript).
				// Another writer can replace the transcript between `open`'s header probe and this load, which reads
				// it again: the workspace then comes from the header loaded here, by `open`'s own rule
				// (#openWorkspace), so whether its cwd can be entered is read even when that cwd is this manager's.
				const opened = options?.opened;
				const reprobed = opened && loaded.header?.cwd !== opened.probedCwd ? opened : undefined;
				headerCwd = loaded.header?.cwd ? path.resolve(loaded.header.cwd) : undefined;
				headerCwdEnterable =
					headerCwd !== undefined &&
					(reprobed !== undefined || headerCwd !== path.resolve(this.#cwd)) &&
					(await directoryIsEnterable(headerCwd));
				if (reprobed) {
					reprobedWorkspace = await SessionManager.#openWorkspace(
						loaded.header?.cwd,
						headerCwdEnterable,
						resolvedSessionFile,
						reprobed.sessionDir,
						reprobed.initialCwd,
						this.#storage,
					);
				}
				// Writes and recoveries during the load still belong to the outgoing transcript: settle them,
				// including conflict recovery, claim-loss recovery and a whole rewrite that waits for the entries
				// before the newest compaction's cut, before any target state is adopted.
				await this.#drainBeforeSwitch();
				// A close that held its transcript while the target loaded keeps this manager on it.
				this.#refuseSwitchWhileHeld();
			} catch (error) {
				loaded.coldStore?.close();
				throw error;
			}
		} finally {
			if (switching) this.#activeSwitch = undefined;
		}
		options?.switched?.onLeave?.();
		// Only a target that loaded with a valid header clears the outgoing session's latched failure.
		this.#clearDiskError();
		this.#draftOnlySessionCleanupArmed = false;
		const archiveNotice: SessionArchiveRestoreNotice | undefined =
			restored && restored.notRestored.length > 0
				? {
						reason: "archive-recovery",
						sessionFile: restored.sessionPath,
						archiveFile: restored.archivePath,
						unrestoredArtifacts: restored.unrestoredArtifacts.sort(),
						notRestored: restored.notRestored,
						restoreCommand: archiveRestoreCommand(restored.archivePath),
					}
				: undefined;
		if (reprobedWorkspace) {
			this.#cwd = reprobedWorkspace.cwd;
			this.#sessionDir = path.resolve(reprobedWorkspace.sessionDir);
		}
		// `SessionManager.open` derived the session dir from the archive path.
		// Follow the transcript home, or /new and /branch would write there.
		if (restored && this.#sessionDir === path.dirname(requestedFile)) {
			this.#sessionDir = path.dirname(resolvedSessionFile);
		}
		const sourceSize = loaded.sourceSize;
		const { header, titleSlot } = loaded;
		// A write during the last storage drain or confirmation wait still opened
		// the outgoing file's writer. Never reuse it after adopting the new file.
		if (this.#writer) this.#closeWriterEventually();
		if (!options?.keepClaim) {
			SessionManager.#releaseClaimRef(this.#sessionClaim);
			this.#sessionClaim = undefined;
			this.#forgetMoveOffs();
		}
		this.#sessionFile = resolvedSessionFile;
		// A move owed off the file it had is the session left's: the load below is judged afresh.
		this.#moveOffOwed = undefined;
		this.#archiveLineage = archiveLineage;
		this.#durable = undefined;
		// An adopted file starts with no refusal, its old path included: the load replaces what a refused write
		// carried, and a refusal of a later write sets it again.
		this.#parentLeaseRefusedFile = undefined;
		if (switching) {
			this.#switchGeneration++;
			this.#heldAdoptionFile = undefined;
		}
		this.#rememberBreadcrumb(this.#cwd, resolvedSessionFile);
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
			this.#setArchiveRestoreNotice(archiveNotice);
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
		if (headerCwdEnterable && headerCwd && headerCwd !== path.resolve(this.#cwd)) {
			this.#cwd = headerCwd;
			this.#sessionDir = path.dirname(resolvedSessionFile);
			this.#fallbackRuntimeOnly = false;
			this.#rememberBreadcrumb(this.#cwd, resolvedSessionFile);
		} else if (headerCwd && headerCwd !== path.resolve(this.#cwd)) {
			// Header cwd not enterable: keep runtime cwd but mark fallback
			// so workspace changes stay runtime-only until the transcript
			// is relocated.
			this.#fallbackRuntimeOnly = true;
			this.#fallbackSessionDir = undefined;
		} else {
			this.#fallbackRuntimeOnly = false;
		}

		const sameAsPriorJournal =
			header.id === priorSessionId &&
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
			this.#resetJournalProvenance(cell, !quiescentAcrossRead, retainedRead.journal);
		} else if (lateReclaimedClone) {
			this.#resetJournalProvenance(lateReclaimedClone.#journalProvenance, true, lateReclaimedClone.#journal);
		} else {
			this.#resetJournalProvenance();
		}
		this.#adoptLoadedTranscript(header, loaded);
		this.#storedEntries = {
			file: resolvedSessionFile,
			generation: this.#entriesGeneration,
			count: this.#entries.length,
		};
		SessionManager.transcriptLoads[loaded.history ? "partial" : "full"]++;
		this.#expectedDiskSize = sourceSize;
		this.#oversizedLines = loaded.oversizedLines;
		this.#additionalDirectories = header.additionalDirectories ?? [];
		this.#titleUpdatedAt = titleSlot?.updatedAt ?? header.timestamp;
		this.#hasTitleSlot = titleSlot !== undefined;
		this.#fileIsCurrent = true;
		this.#rewriteRequired = loaded.migrated || loaded.malformedRecords > 0 || loaded.sanitized;
		// Migration assigns ids and parents the file lacks, and a torn record
		// would swallow the next append, so either republishes first.
		this.#durable =
			loaded.migrated || loaded.malformedRecords > 0 || sourceSize === null
				? undefined
				: durableFrontier(this.#entriesGeneration, this.#entries.length, sourceSize);
		this.#loadedMalformedRecords = loaded.malformedRecords;
		this.#forceFileCreation = true;
		this.#artifactManager = null;
		this.#artifactManagerLocalRoot = null;
		if (loaded.sanitized) this.#noteBodyChanged();
		// Before the claim adoption below: a move off a session another process holds clears the notice.
		this.#setArchiveRestoreNotice(archiveNotice);
		// What the load changed in memory is derived from the stored rows: it is no edit that the file lacks.
		this.#editsUnpublished = false;
		// Adopt a lease taken before the load with the id, before any await:
		// nothing observes the id without its claim, or a held id at all.
		const claimed = options?.claimed;
		if (claimed && claimed.sessionId === this.#sessionId) {
			claimed.adopted = true;
			const prior = this.#sessionClaim;
			if (options?.keepClaim && prior?.sessionId === claimed.sessionId && prior.release && claimed.release) {
				claimed.release();
			} else {
				SessionManager.#releaseClaimRef(prior);
				this.#sessionClaim = {
					sessionId: claimed.sessionId,
					file: resolvedSessionFile,
					release: claimed.release ?? undefined,
					refs: 1,
				};
			}
			if (!claimed.release) {
				if (this.#followParentMove({ recordLeft: false })) this.#heldAdoptionFile = this.#sessionFile;
				else {
					this.#moveOffSessionFile(
						"open-elsewhere",
						{
							holder: claimed.holder,
							why: "another omp process holds its lease",
							refusedClaim: { lockedOut: claimed.lockedOut },
						},
						undefined,
						{ recordLeft: false },
					);
				}
			}
		}
		// The agent loop that owns this manager now writes this journal: claim it
		// here rather than at its first append, so a roster scan cannot offer the
		// adopted transcript as revivable in between. A changed header leaves the
		// pre-load claim unadopted, not this writer unclaimed.
		if (this.#writerOwned) this.#claimSession();
	}

	/**
	 * Settle outgoing writes, a whole rewrite that waits for the entries before the newest compaction's cut
	 * ({@link #rewriteWithHistory}), also one a write during the drain starts, and their bounded conflict recoveries,
	 * without releasing a stopped session's claim. At most {@link MAX_WRITE_CONFLICT_RECOVERIES} further passes.
	 */
	async #drainBeforeSwitch(): Promise<void> {
		if (this.#exclusiveStop) await this.#refuseSwitchAfterStop(this.#exclusiveStop);
		for (let pass = 0; pass <= MAX_WRITE_CONFLICT_RECOVERIES; pass++) {
			// A whole rewrite queued for the session left belongs to it: let it land before the switch.
			await this.#pendingWholeRewrite;
			try {
				await this.#drainAndCloseWriter();
				await this.#storage.drain(this.#sessionFile);
			} catch (error) {
				if (this.#exclusiveStop) await this.#refuseSwitchAfterStop(this.#exclusiveStop);
				if (!this.#queuedConflictRecovery) throw error;
			}
			await Promise.all(this.#pendingAppendConfirmations);
			await this.#queuedConflictRecovery;
			if (this.#exclusiveStop) await this.#refuseSwitchAfterStop(this.#exclusiveStop);
			// A write during the waits above adds its own confirmation, and the claim it was made under goes next.
			const unconfirmed = this.#pendingAppendConfirmations.size > 0;
			if (!unconfirmed && !this.#queuedConflictRecovery && !this.#pendingWholeRewrite) return;
		}
	}

	/**
	 * {@link #drainAndCloseWriter} once a whole rewrite queued for the outgoing session
	 * ({@link #pendingWholeRewrite}) has settled, its queued-conflict recovery included, and
	 * again while the drain queued another. That recovery publishes to whatever file the
	 * manager holds when it runs, so it must end before the caller replaces the identity.
	 * Rejects with the first drain failure, after the loop.
	 */
	async #drainAfterQueuedWholeRewrite(): Promise<void> {
		let failure: unknown;
		do {
			await this.#pendingWholeRewrite;
			try {
				await this.#drainAndCloseWriter();
			} catch (error) {
				failure ??= error;
			}
		} while (this.#pendingWholeRewrite);
		if (failure !== undefined) throw failure;
	}

	/** Make a {@link LoadedTranscript} this manager's entries, under `header`. */
	#adoptLoadedTranscript(header: SessionHeader, loaded: LoadedTranscript): void {
		this.#adoptHeader(header);
		this.#history = loaded.history;
		this.#historyLoad = undefined;
		this.#entries = loaded.entries;
		this.#reducerReads = openReducerReads();
		this.#loadRevision++;
		this.#readRevision++;
		this.#index = loaded.index;
		this.#entryIndexes = loaded.entryIndexes;
		// The load built the index unfenced, to place the cold boundary on the entries it read; walks now meet the cut.
		if (loaded.history) this.#index.setFence(this.#pathFence);
		this.#resetColdCut(loaded.coldStore, false);
		warnRepairedUsage(loaded.repairedUsage);
	}

	/**
	 * Read the session at `filePath` from the cut of its newest compaction on, as a resume reads it, in place of
	 * {@link #loadTranscript}: the header its load adopts, from its first 4 KiB as stored (`probed`, when the caller
	 * read it; {@link readSessionHead}), then windows read
	 * back from its end ({@link #readTranscriptTail}), and the entries from the cut's first entry on loaded as
	 * {@link #streamTranscript} loads a transcript. The entries before the cut are fenced off until
	 * {@link loadHistory} reads them ({@link SessionHistory}). With `failClosed`, a `probed` head, read before the
	 * caller waited for the recorded cwd and the switch's drains, is read again once the windows hold a cut, and when
	 * the head stored now differs the windows are read again from it: the header adopted is the one stored after
	 * those waits, as a whole read's fingerprint is taken again after them ({@link sessionSnapshotIsCurrent}), and a
	 * session read whole reads no head again. Undefined, having kept nothing, where the session is read
	 * whole as before: a storage that cannot read from an offset (memory storage), an archived copy, a session under
	 * twice the first window, a header of another version, no usable compaction (see {@link #readTranscriptTail}), or
	 * an entry a load would migrate or sanitize, which a full rewrite then writes.
	 */
	async #loadTranscriptTail(
		filePath: string,
		probed: SessionHead | undefined,
		failClosed: boolean | undefined,
	): Promise<LoadedTranscript | undefined> {
		const storage = this.#storage;
		let head = probed;
		try {
			const { size } = storage.statSync(filePath);
			if (!canReadSessionTail(storage, filePath, size)) return undefined;
			head ??= await readSessionHead(filePath, storage, size);
		} catch {
			// A missing or unreadable path: the full load applies the missing-file rules.
			return undefined;
		}
		if (!head || head.header.version !== CURRENT_SESSION_VERSION) return undefined;
		const { header, titleSlot } = head;
		let tail = await retryRacedRead(() => this.#readTranscriptTail(filePath, header, titleSlot));
		if (tail && failClosed && probed) {
			// A path removed or unreadable since: the full load applies the missing-file rules.
			const stored = await readSessionHead(filePath, storage, tail.size).catch(() => undefined);
			if (!stored || stored.header.version !== CURRENT_SESSION_VERSION) return undefined;
			if (!Bun.deepEquals(stored, probed, true)) {
				tail = await retryRacedRead(() => this.#readTranscriptTail(filePath, stored.header, stored.titleSlot));
			}
		}
		if (!tail) return undefined;
		const loaded = await this.#streamTranscript(filePath, {}, undefined, tail);
		if (!loaded?.header || loaded.migrated || loaded.sanitized) {
			loaded?.coldStore?.close();
			return undefined;
		}
		return loaded;
	}

	/**
	 * The suffix windows of {@link #loadTranscriptTail}, each one chunked read of the session from `size - W` to its
	 * end ({@link visitSessionSuffix}, checked against a full rewrite as every chunked read is), W being
	 * {@link SESSION_TAIL_FIRST_WINDOW_BYTES} and then {@link SESSION_TAIL_WINDOW_GROWTH} times the previous W, until
	 * one holds the cut of the newest compaction on the leaf's path ({@link findTailCut}). Undefined where the session
	 * is read whole: the next window would start before half the session, a window holds a malformed record,
	 * {@link findTailCut} says so (no compaction on the path; a record missing, too large, of another version or
	 * unreadable), or a patch or prune record from the cut on names an entry before it, which the record no longer
	 * describes ({@link patchesBeforeCut}). A line that starts with a byte-order mark is a malformed record of a window:
	 * whether the full load of the whole session reads it depends on where it falls in that load's parse
	 * ({@link MarkedRecords}), so the session is read whole. The history's reads of the entries before the cut take such
	 * a record as the full load of the session, of the size read, takes it ({@link fullLoadMarkedRecords}).
	 */
	async #readTranscriptTail(
		filePath: string,
		header: SessionHeader,
		titleSlot: SessionTitleUpdate | undefined,
	): Promise<TranscriptTail | undefined> {
		let size = this.#storage.statSync(filePath).size;
		for (
			let window = SESSION_TAIL_FIRST_WINDOW_BYTES;
			size - window >= size / 2;
			window *= SESSION_TAIL_WINDOW_GROWTH
		) {
			const records: FileEntry[] = [];
			const offsets: number[] = [];
			const read = await visitSessionSuffix(filePath, this.#storage, size - window, (entry, offset) => {
				records.push(entry);
				offsets.push(offset);
			});
			if (read.malformedRecords > 0) return undefined;
			// The history reads the entries before the cut as the full load of the session, of the size read, would.
			const marks = fullLoadMarkedRecords(this.#storage, filePath, read.size);
			const cut = findTailCut(records, header.id);
			if (cut === "full") return undefined;
			if (cut !== "wider") {
				if (cut.record.cutEntryId !== (records[cut.cutIndex] as SessionEntry).id) return undefined;
				if (patchesBeforeCut(records, cut.cutIndex)) return undefined;
				return {
					header,
					titleSlot,
					entries: records.slice(cut.cutIndex),
					size: read.size,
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

	/** Admit the stored states only after the host has bound its final extension declarations. */
	async admitHistory(): Promise<void> {
		const history = this.#history;
		if (!history) return;
		const compaction = this.#index.get(history.compactionId);
		const reason =
			Date.now() < history.record.builtAt
				? "clock before record"
				: compaction?.type !== "compaction" || !readResumeRecord(compaction, history.sessionId)
					? "resume declarations or states changed"
					: undefined;
		if (reason) {
			await this.loadHistory(reason);
		}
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
	 * of the entries ({@link #durable}, {@link #storedEntries}, a refused switch) now counts from the file's first
	 * entry, the index is built again without its fence and keeps its leaf, and the prune and patch records of the
	 * whole session apply to the older entries as a load applies them.
	 */
	#spliceHistory(older: OlderEntries): void {
		const generation = this.#entriesGeneration;
		const shift = older.entries.length;
		const leaf = this.#index.leafId();
		this.#entries = [...older.entries, ...this.#entries];
		const durable = this.#durable;
		if (durable?.generation === generation) {
			durable.generation = this.#entriesGeneration;
			durable.confirmed += shift;
			durable.issued += shift;
			const ahead = [...durable.confirmedAhead];
			durable.confirmedAhead.clear();
			for (const [start, confirmed] of ahead) {
				durable.confirmedAhead.set(start + shift, { end: confirmed.end + shift, bytes: confirmed.bytes });
			}
		}
		const stored = this.#storedEntries;
		if (stored?.generation === generation) {
			this.#storedEntries = { file: stored.file, generation: this.#entriesGeneration, count: stored.count + shift };
		}
		const refused = this.#refusedSessionSwitch;
		if (refused?.generation === generation) {
			this.#refusedSessionSwitch = { ...refused, generation: this.#entriesGeneration, count: refused.count + shift };
		}
		for (const id of older.oversizedLines) this.#oversizedLines.add(id);
		this.#history = undefined;
		this.#historyLoad = undefined;
		this.#index.clear();
		this.#reindexEntries();
		if (leaf !== null && this.#index.has(leaf)) this.#index.setLeaf(leaf);
		this.#loadRevision++;
		const hydrated: SessionEntry[] = [];
		const replayed = new Set<SessionEntry>();
		const targets = targetsNoting(
			wholeTargetsOf(new Map(older.entries.map(entry => [entry.id, entry])), hydrated),
			replayed,
		);
		const pruned = applyToolResultPrunes(this.#entries, targets);
		const patched = applyEntryPatches(this.#entries, targets);
		let sanitized = false;
		for (const entry of older.unsanitized) {
			if (hydrateColdEntry(entry, { resolveBlobs: false })) hydrated.push(entry);
			if (SessionManager.#sanitizeLoadedEntry(entry)) {
				sanitized = true;
				replayed.add(entry);
			}
		}
		this.#noteChanged(replayed);
		if (this.#coldStoreEnabled) {
			for (const entry of hydrated) convertToColdEntry(entry, () => this.#openColdStore());
		}
		if (pruned || patched) this.#noteBodyChanged();
		this.#loadedMalformedRecords += older.malformedRecords;
		// As on a full open, migrations and malformed records invalidate the append frontier; sanitization also
		// requires the next write to republish, but does not change which stored entries the frontier accounts for.
		const republish = older.migrated || older.malformedRecords > 0;
		if (republish) this.#durable = undefined;
		if (republish || sanitized) {
			this.#noteBodyChanged();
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
			contentSnapshotBytes: options.contentSnapshotBytes,
			refresh: options.refresh,
		});
	}

	/** Whether `filePath` has non-header entries and none of them has an id. */
	async #transcriptIsUnindexed(filePath: string, options: TranscriptLoadOptions): Promise<boolean> {
		const count = new UnindexedCount();
		await this.#visitTranscript(
			filePath,
			{ ...options, contentSnapshotBytes: undefined },
			entry => !count.add(entry),
		);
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
		// Fresh entry indexes, noted in this pass and adopted with the entries.
		const indexes = freshEntryIndexes(entries);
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
				const entry = raw as SessionEntry;
				if (
					entry.type === "message" &&
					entry.message.role === "assistant" &&
					normalizeAssistantUsage(entry.message)
				) {
					repairedUsage++;
				}
				if (fork?.resetInheritedCost) SessionManager.#resetInheritedUsageCost(entry);
				// A resume record holds the source's spend and copies of its entries as the source holds them, which a
				// fork that resets the inherited cost changes: the copy goes without it, and a resume of it reads its
				// entries in whole.
				if (fork?.resetInheritedCost && entry.type === "compaction") delete entry.resume;
				if (
					entry.type === "message" &&
					entry.message.role === "assistant" &&
					sanitizeRehydratedOpenAIResponsesAssistantMessage(entry.message) !== entry.message
				) {
					intake.unsanitized.push(entry);
				}
				entries.push(entry);
				index.insert(entry);
				noteEntry(indexes, entry, entries.length - 1);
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
			if (tail) {
				visit(tail.header);
				for (const entry of tail.entries) visit(entry);
				visited = { titleSlot: tail.titleSlot, malformedRecords: 0, sourceSize: tail.size, invalidHeader: false };
			} else {
				visited = await this.#visitTranscript(filePath, options, visit);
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
			const boundary = this.#coldStoreEnabled
				? coldBoundary(entries, index.branchView(), undefined, index.branchFacts())
				: undefined;
			if (boundary) hydrateKeptEntries(entries, boundary, { resolveBlobs: false });
			// Prune records, then patch records, apply after migration, to targets
			// made whole without their images (wholeTargetsOf); convertColdEntries
			// below returns those to the store.
			const replayed = new Set<SessionEntry>();
			const targets = targetsNoting(wholeTargetsOf(index), replayed);
			applyToolResultPrunes(entries, targets);
			applyEntryPatches(entries, targets);
			// Sanitize after the load-time passes, as a load of the whole transcript
			// does, since a pass can change what an entry replays: every whole entry,
			// and each entry the stream found replay metadata on, made whole for it.
			for (const entry of intake.unsanitized) hydrateColdEntry(entry, { resolveBlobs: false });
			for (const entry of entries) {
				if (!isColdEntry(entry) && SessionManager.#sanitizeLoadedEntry(entry)) {
					sanitized = true;
					replayed.add(entry);
				}
			}
			noteChanged(indexes, replayed);
			// Put in the store every entry the boundary leaves cold that the load
			// holds whole: one the stream kept whole after the newest compaction's
			// kept start that the leaf's path leaves, and one a load-time pass
			// (writing through an accessor) or the replay-metadata stripping made
			// whole, which goes back with the values it now holds.
			if (boundary) convertColdEntries(entries, boundary, openStore, { paced: true });
			// The load decided every entry against the boundary: what it made whole is no write for a re-cool to take.
			intake.store?.takeHydrated(entry => index.get((entry as SessionEntry).id) === entry);
			// The blobs this session names get its reference rows, so another session's delete keeps them: those
			// of every entry the stream read (`named`), the ones now cold included. A fork's come with its own write.
			// The active snapcompact compaction is looked up among every entry, since a cold entry (a patch record)
			// can lie on its branch, by tree fields a cold entry keeps; only the whole entries are walked for blobs.
			await resolveBlobRefsInEntries(
				entries.filter(entry => !isColdEntry(entry)),
				this.#blobs,
				fork ? undefined : filePath,
				{ collected: named, transcript: entries },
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
				entryIndexes: indexes,
				coldStore: intake.store,
				migrated: migration?.needed ?? false,
				sanitized,
				repairedUsage,
				oversizedLines,
				history: tail?.history,
			};
		} catch (error) {
			intake.store?.close();
			throw error;
		}
	}

	/**
	 * Reserve a caller-chosen persistent id before a live agent disconnects or clears its context.
	 * The outgoing session and its claim stay untouched. Pass the handle to {@link newSession}, or
	 * dispose it when the transition does not commit. Uses the same ownership claims as session writes:
	 * the reserved claim is the new session's writer claim once {@link newSession} consumes it.
	 */
	reserveNewSessionId(options?: NewSessionOptions): NewSessionClaim | undefined {
		const sessionId = options?.sessionId;
		if (!this.#persist || sessionId === undefined || !this.#storage.claimSession) return undefined;
		const sessionDir =
			options?.sessionDir ?? (this.#fallbackRuntimeOnly ? this.#newSessionDirInFallback() : this.#sessionDir);
		const timestamp = nowIso();
		const sessionFile = path.join(path.resolve(sessionDir), `${fileSafeTimestamp(timestamp)}_${sessionId}.jsonl`);
		const workspace = normalizeSessionWorkspace({
			cwd: this.#cwd,
			directories: options?.additionalDirectories ?? [],
		});
		const release = this.#storage.claimSession(sessionId, sessionFile, {
			draftCwd: this.#cwd,
			draftDirectories: additionalWorkspaceDirectories(workspace),
			writer: true,
			onLost: () => this.#onSessionClaimLost(sessionId),
		});
		if (release === null) throw new SessionIdError(`Session id ${sessionId} is already in use.`);
		const handle: NewSessionClaim = {
			sessionId,
			sessionFile,
			timestamp,
			[Symbol.dispose]: () => {
				const claim = this.#switchClaims.get(handle);
				if (!claim) return;
				this.#switchClaims.delete(handle);
				SessionManager.#releaseClaimRef(claim);
			},
		};
		this.#switchClaims.set(handle, { sessionId, file: sessionFile, release, refs: 1 });
		return handle;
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
	 * load lands (see {@link #writeEntriesWaitingForLoad}). An in-place edit a
	 * store refused is written whole, except for a `drop`. When any of that
	 * fails, this rejects with the failure and switches nothing; calling again
	 * for the same unsaved state switches anyway, abandoning it.
	 * An explicit persistent id is reserved before draining or resetting the outgoing session.
	 * A caller that must tear down a live agent first can supply a claim from {@link reserveNewSessionId}.
	 */
	async newSession(options?: NewSessionOptions, reservation?: NewSessionClaim): Promise<string | undefined> {
		using nextClaim =
			reservation ?? (options?.sessionId === undefined ? undefined : this.reserveNewSessionId(options));
		// An automatic fork that kept nothing went back to the start of the conversation it leaves.
		const origin =
			options?.parentSession !== undefined && isAutomaticForkTrigger(options.forkTrigger)
				? await this.resolveBranchOrigin(null)
				: undefined;
		if (options?.drop === true) await this.#saveOrRefuse(options);
		else if (!this.isSavedForNewSession()) await this.#saveToLeave();
		if (options?.drop !== true && !this.isSavedForNewSession()) throw new SessionStillWrittenError();
		if (options?.drop !== true) this.#logLostEdit();
		this.#refusedSessionSwitch = undefined;
		this.#recordLeftSession(this.#sessionId, this.#sessionFile);
		const sessionFile = this.#resetToNewSession(options, undefined, origin, nextClaim);
		if (options?.drop !== true) await this.ensureOnDisk();
		return sessionFile;
	}

	/**
	 * What {@link newSession} asks first, for a caller that ends other parts of the session for the switch: it asks before
	 * it does, and again until {@link isSavedForNewSession}. {@link newSession} then leaves in the step that calls it.
	 */
	async saveBeforeNewSession(): Promise<void> {
		try {
			await this.#flushForLeaving();
		} catch (error) {
			if (!this.#abandonsUnsaved()) {
				this.#refusedSessionSwitch = this.#unsavedState();
				throw error;
			}
		}
		await this.#saveToLeave();
	}

	/** Whether nothing was recorded or changed since {@link saveBeforeNewSession} resolved. */
	isSavedForNewSession(): boolean {
		const saved = this.#savedToLeave;
		return (
			!this.#pendingWholeRewrite &&
			saved?.generation === this.#entriesGeneration &&
			saved.count === this.#entries.length &&
			saved.revision === this.#bodyRevision
		);
	}

	/**
	 * {@link #saveOrRefuse}, until the store has confirmed what was recorded while it answered too: what it has not
	 * confirmed it can still refuse.
	 */
	async #saveToLeave(): Promise<void> {
		await this.#saveOrRefuse();
		for (let pass = 0; this.#lacksSave(); pass++) {
			if (pass === LEAVE_PASSES) throw new SessionStillWrittenError();
			await Promise.all(this.#pendingAppendConfirmations);
			await this.#saveOrRefuse();
		}
		this.#savedToLeave = this.#unsavedState();
	}

	/**
	 * {@link flush}, for a caller that leaves the session for another one. flush() only appends to a file it knows. Where
	 * it knows none (the whole write was refused, or the load owes one) and storage is not proven to hold every entry,
	 * this writes the session whole.
	 */
	async #flushForLeaving(): Promise<void> {
		let failure: unknown;
		try {
			await this.flush();
		} catch (error) {
			failure = error;
		}
		if (!this.#exclusiveStop && this.#durable?.generation !== this.#entriesGeneration && this.#lacksEntries()) {
			await this.#rewriteAtomically();
			return this.flush();
		}
		if (failure !== undefined) throw failure;
	}

	/**
	 * Whether the store lacks something of the session that is left, beyond what an earlier refusal gives up: an edit, or
	 * an entry it has not confirmed. A journal awaiting a republish switches as before.
	 */
	#lacksSave(): boolean {
		if (this.#abandonsUnsaved()) return false;
		if (this.#owesEdit()) return !(this.#refusedForTheseEdits() && this.#holdsEveryEntry());
		return (
			this.#durable?.generation === this.#entriesGeneration &&
			this.#shouldHaveSessionFile() &&
			!this.#holdsEveryEntry()
		);
	}

	/** Whether a way out was refused for the unsaved state as it is now: the next call leaves it behind. */
	#abandonsUnsaved(): boolean {
		return this.#refusedSessionSwitch?.count === this.#entries.length && this.#refusedForTheseEdits();
	}

	/** Whether a way out was refused with the in-place edits as they are now, whatever entries came since. */
	#refusedForTheseEdits(): boolean {
		const refused = this.#refusedSessionSwitch;
		return (
			refused?.generation === this.#entriesGeneration &&
			(refused.revision ?? this.#bodyRevision) === this.#bodyRevision
		);
	}

	/** Save what this session has not stored, or refuse to leave it; the second call for the same leaves it behind. */
	async #saveOrRefuse(options?: NewSessionOptions): Promise<void> {
		// The outgoing session's queued whole rewrite settles before its state is read for the checks below.
		await this.#pendingWholeRewrite;
		const abandoning = this.#abandonsUnsaved();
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
			await this.#drainAfterQueuedWholeRewrite();
		} catch (error) {
			failure = error;
		}
		this.#refuseSwitchWhileHeld();
		const unsavedAfterDrain =
			!abandoning &&
			this.#persist &&
			this.#sessionFile !== undefined &&
			this.#durable?.generation === this.#entriesGeneration &&
			this.#hasUnsavedEntries();
		if ((loadFailure || unsaved || unsavedAfterDrain) && this.#hasUnsavedEntries()) {
			this.#refusedSessionSwitch = this.#unsavedState();
			throw (
				loadFailure ??
				failure ??
				this.#diskFailure ??
				new Error("Session entries could not be saved before switching.")
			);
		}
		if (failure !== undefined && !abandoning) throw failure;
		if (options?.drop !== true) await this.#writeOwedEdit();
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
	 *
	 * Storage also purges this session's history.db rows, including a recap
	 * journal set through {@link setRecapJournalPath}, once the transcript is gone.
	 */
	async dropSession(sessionPath: string): Promise<void> {
		const sessionFile = this.#sessionFile;
		// Another key, though it resolves to this session's path on a store that keeps keys as given, is another session.
		if (sessionFile === undefined || !sameSessionKey(this.#storage, sessionFile, sessionPath)) {
			await this.#drainAndCloseWriter();
			try {
				await SessionManager.deleteSessionFile(sessionPath, this.#storage, {
					recapJournalPath: this.#recapJournalPath,
				});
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
				await SessionManager.deleteSessionFile(sessionPath, this.#storage, {
					recapJournalPath: this.#recapJournalPath,
				});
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
				// goes through the title slot; anything else needs a full rewrite.
				if (drop.deferredRewrite || (drop.titleHeld && !this.#hasTitleSlot)) {
					this.#rewriteRequired = true;
					await this.#rewriteAtomically().catch(() => undefined);
				} else if (drop.titleHeld) {
					await this.#writeTitleSlot({
						title: this.#sessionName,
						source: this.#titleSource,
						updatedAt: this.#titleUpdatedAt,
					}).catch(() => undefined);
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
		this.#droppedSessionFile = sessionFile;
		this.#sessionFile = undefined;
		this.#durable = undefined;
		this.#parentLeaseRefusedFile = undefined;
		this.#refusedSessionSwitch = undefined;
		this.#clearDiskError();
		this.#expectedDiskSize = null;
		this.#oversizedLines = new Set();
		this.#fileIsCurrent = false;
		this.#rewriteRequired = false;
		this.#draftOnlySessionCleanupArmed = false;
		this.#artifactManager = null;
		this.#artifactManagerLocalRoot = null;
		this.giveUpSessionClaim(this.#sessionId);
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
	 * Start the load of `file` by its key as {@link #scopeLoad}. When it lands, the entries that waited are written
	 * as an append would write them, or, after a {@link seal}, left to {@link close} ({@link #closeOwesPublish}); a
	 * failed load is reported as a failed write is, and kept as {@link #failedScopeLoad}.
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
	 * process holds already is shared. Other storages delete as before. ENOENT
	 * propagates. `options` selects the history, stats and recap stores to purge.
	 */
	static async deleteSessionFile(
		sessionPath: string,
		storage: SessionStorage = defaultSessionStorage(),
		options?: { historyDbPath?: string; statsDbPath?: string; recapJournalPath?: string },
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
			await storage.deleteSessionWithArtifacts(sessionPath, options);
		} finally {
			release();
		}
	}

	/**
	 * Where a rewind, edit or retry of this session keeping the conversation through `leafId` (null: nothing)
	 * branches off: the nearest session up this one's `branchOf` chain whose own turns, not the prefix it
	 * copied, hold `leafId`. Each step up reads that session's header from the session directory; one that
	 * cannot be read ends the walk at its id. Pass the result to {@link createBranchedSession} as `origin`.
	 */
	async resolveBranchOrigin(leafId: string | null): Promise<SessionBranchOrigin> {
		const target = this.#entryPosition(leafId);
		let id = this.#sessionId;
		let header: SessionHeader | undefined = this.#header;
		const seen = new Set<string>([id]);
		for (;;) {
			const up = header && this.#branchesPast(header, leafId, target);
			if (!up || seen.has(up)) break;
			id = up;
			seen.add(id);
			header = await this.#readSessionHeader(id);
		}
		return { forkedAt: leafId, branchOf: id };
	}

	/** Position of `leafId` in this session's entries (-1: none). */
	#entryPosition(leafId: string | null): number {
		return leafId === null ? -1 : this.#entries.findIndex(entry => entry.id === leafId);
	}

	/**
	 * The session `header` branches off when `leafId` (at `target` in this file) lies in the prefix `header`'s
	 * session copied, else undefined. A copied prefix is written first, so an entry at or before a session's
	 * `forkedAt` in file order is its parent's turn; a `forkedAt` this file lacks lies past its prefix.
	 */
	#branchesPast(header: SessionHeader, leafId: string | null, target: number): string | undefined {
		const { forkedAt, branchOf } = header;
		if (!isAutomaticForkTrigger(header.forkTrigger) || !branchOf || forkedAt === undefined) return undefined;
		const end = forkedAt === null ? -1 : this.#entryPosition(forkedAt);
		const copied = leafId === null || (forkedAt !== null && (end < 0 || target <= end));
		return copied ? branchOf : undefined;
	}

	/**
	 * The header of session `id` in this session's directory, read from its file's stored prefix; undefined if
	 * absent. A session file is named `<time>_<id>.jsonl`, except one a resume by path kept writing
	 * (`current.jsonl`): files with other names are read only when that name misses. A key-indexed store lists only
	 * a directory it loaded, so the directory is loaded first.
	 */
	async #readSessionHeader(id: string): Promise<SessionHeader | undefined> {
		if (!this.#persist) return undefined;
		await this.#storage.load?.({ dirs: [this.#sessionDir] });
		const files = this.#storage.listFilesSync(this.#sessionDir, "*.jsonl");
		const named = files.filter(file => parseSessionFileName(file)?.id === id);
		const others = files.filter(file => !parseSessionFileName(file));
		for (const file of [...named, ...others]) {
			try {
				const [prefix] = await readStoredSlices(this.#storage, file, SESSION_HEADER_PEEK_BYTES, 0);
				const header = sessionHeaderFromPrefix(Buffer.from(prefix))?.header;
				if (header?.id === id) return header;
			} catch {
				// An unreadable file is not the one.
			}
		}
		return undefined;
	}

	/**
	 * Fork the current session into a new file with the same entries. With `subagentTree`, the spend of the
	 * session's subagent tree, the fork records what the copy already holds as its {@link SessionHeader.forkBaseline}.
	 * Entries that wait for a key-indexed store to load the current file are written to it first; when that load
	 * fails, the fork rejects with the failure and changes nothing.
	 * With `copyArtifacts`, the old session's artifacts are copied into the new one's once its file is written; a
	 * reader of them waits from before the write until the copy ends.
	 * `expectedSource` binds a caller's hydrated tree to the source after every preparation await; a mismatch throws
	 * {@link SessionForkSourceChangedError} before replacement. `beforeCommit` synchronously supplies `subagentTree`
	 * at that boundary, so caller admission checks and the tree's spend cannot become stale across another await.
	 * @returns the old and new session file paths, and that copy (`artifactsCopied`), or undefined when not persisting.
	 */
	async fork(
		subagentTree?: SubagentTreeSpend,
		options?: {
			copyArtifacts?: boolean;
			expectedSource?: { sessionFile: string | undefined; sessionId: string };
			beforeCommit?: () => SubagentTreeSpend;
		},
	): Promise<{ oldSessionFile: string; newSessionFile: string; artifactsCopied?: Promise<void> } | undefined> {
		if (!this.#persist || !this.#sessionFile) return undefined;
		// The fork's file holds every entry: those before the newest compaction's cut are read first.
		if (this.#history) await this.loadHistory();

		// Entries that wait for the store to load the session file are written to it, not to the fork; when that load
		// fails, the fork rejects with the failure, as flush() does, and changes nothing.
		const loadFailure = await this.#writeEntriesWaitingForLoad();
		if (loadFailure) throw loadFailure;
		await this.#drainAfterQueuedWholeRewrite();
		this.#refuseSwitchWhileHeld();
		// Read once the drain is over: a write it ran can move the session to a sibling, which is the session
		// this fork leaves and copies.
		const oldSessionFile = this.#sessionFile;
		const parentSessionId = this.#sessionId;
		const expected = options?.expectedSource;
		if (expected && (expected.sessionFile !== oldSessionFile || expected.sessionId !== parentSessionId)) {
			throw new SessionForkSourceChangedError();
		}
		if (oldSessionFile && options?.beforeCommit) subagentTree = options.beforeCommit();
		this.#clearDiskError();
		this.#reconcileSessionDirForFallback();
		if (!oldSessionFile) return undefined;
		this.#recordLeftSession(parentSessionId, oldSessionFile);

		const timestamp = nowIso();
		this.#sessionId = mintSessionId();
		this.#archiveLineage = undefined;
		this.#setArchiveRestoreNotice(undefined);
		this.#taskSiblingCandidate = undefined;
		this.#sessionFile = path.join(this.#sessionDir, `${fileSafeTimestamp(timestamp)}_${this.#sessionId}.jsonl`);
		this.#durable = undefined;
		this.#expectedDiskSize = null;
		this.#oversizedLines = new Set();
		this.#durable = undefined;
		this.#parentLeaseRefusedFile = undefined;
		this.#header = {
			type: "session",
			version: CURRENT_SESSION_VERSION,
			id: this.#sessionId,
			title: this.#header.title ?? this.#sessionName,
			titleSource: this.#header.titleSource ?? this.#titleSource,
			timestamp,
			cwd: this.#cwd,
			origin: this.#origin,
			additionalDirectories: this.#additionalDirectories.length > 0 ? [...this.#additionalDirectories] : undefined,
			parentSession: parentSessionId,
			forkTrigger: "fork",
			providerPromptCacheKey: SessionManager.getInheritedProviderPromptCacheKey(this.#header),
			taskPromptCacheKey: this.#header.taskPromptCacheKey,
			inheritedThroughEntryId: inheritedPrefixEnd(this.#header.inheritedThroughEntryId, this.#entries),
			forkBaseline: subagentTree && this.#forkBaseline(subagentTree),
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
		this.#artifactManagerLocalRoot = null;
		this.#rememberBreadcrumb(this.#cwd, this.#sessionFile);
		this.#resetJournalProvenance(undefined, undefined, { copiedFrom: this.#journal });

		const reservedCopy = options?.copyArtifacts ? reserveArtifactCopy(this.#sessionFile) : undefined;
		if (reservedCopy) this.#pendingArtifactCopy = reservedCopy;
		try {
			await this.#rewriteAtomically();
		} catch (error) {
			reservedCopy?.settle();
			if (reservedCopy && this.#pendingArtifactCopy === reservedCopy) {
				this.#pendingArtifactCopy = undefined;
				this.#artifactManager = null;
				this.#artifactManagerLocalRoot = null;
			}
			throw error;
		}
		if (reservedCopy) {
			reservedCopy.settle(copySessionArtifacts(oldSessionFile, this.#sessionFile, this.#storage));
		}
		const artifactsCopied = reservedCopy?.done;
		this.#notifySessionFileChanged(oldSessionFile);
		return { oldSessionFile, newSessionFile: this.#sessionFile, artifactsCopied };
	}

	/**
	 * Move a session transcript through the storage that holds it. A file
	 * backend cannot rename across devices, so it falls back to a copy; a
	 * `"move"` records that in the relocation, so appends that land while the
	 * copy runs reach the destination too. On a storage with a refusing rename
	 * neither a `"move"` nor a `"rollback"` replaces: a destination (or, for a
	 * rollback, an old path) another client wrote since fails with `EEXIST`
	 * and changes neither path. The relocation's phase is `"renaming"` while
	 * the rename runs, then where it left the journal: the destination of a
	 * `"move"` that landed or a `"rollback"` that failed, else the source.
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
				await moveFileAcrossDevices(from, to);
			}
			landed = true;
		} finally {
			// A move that landed, or a rollback that did not, leaves the journal at the destination.
			if (relocating) relocating.phase = landed === (mode === "move") ? "dest" : "source";
		}
	}

	/**
	 * Move the session to a new working directory. Entries held during its
	 * rename are stored before this settles: at the destination on success,
	 * at the source on refusal or successful rollback.
	 */
	async moveTo(newCwd: string, targetSessionDir?: string): Promise<void> {
		// Resolve a provable no-op without the migrating directory resolver or
		// gc.lock. Real moves resolve again under the lock after any wait. A store
		// that keeps keys as given holds a relative key and the absolute key it
		// resolves to as two sessions, so only the session directory's own key is
		// one already in place.
		if (
			path.resolve(newCwd) === path.resolve(this.#cwd) &&
			!this.#fallbackRuntimeOnly &&
			(!this.#sessionFile ||
				sameSessionKey(
					this.#storage,
					this.#sessionFile,
					path.join(path.resolve(this.#sessionDir), path.basename(this.#sessionFile)),
				))
		) {
			const target = targetSessionDir ? path.resolve(targetSessionDir) : undefined;
			const managedRoot = target ? undefined : resolveManagedSessionRoot(this.#sessionDir, this.#cwd);
			if (
				target === path.resolve(this.#sessionDir) ||
				(!target &&
					managedRoot !== undefined &&
					path.resolve(sessionDirForCwd(this.#cwd, managedRoot)) === path.resolve(this.#sessionDir))
			) {
				if (target) this.#rememberSessionStorageDir(target);
				return;
			}
		}
		if (this.#storage instanceof FileSessionStorage && this.#persist && this.#sessionFile) {
			await withGcLock(getAgentDir(), () => this.#moveTo(newCwd, targetSessionDir, undefined), { waitMs: 30_000 });
		} else {
			await this.#moveTo(newCwd, targetSessionDir, undefined);
		}
	}

	/**
	 * {@link moveTo}. With `exactSessionFile` (the key a {@link rollbackMove} snapshot holds) the session file moves
	 * to that key exactly as given, not to `path.join` of the resolved target directory and its name: a store that
	 * keeps keys as given holds a relative key's session apart from the absolute key the two resolve to.
	 */
	async #moveTo(
		newCwd: string,
		targetSessionDir: string | undefined,
		exactSessionFile: string | undefined,
	): Promise<void> {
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
		const destinationOf = (file: string): string =>
			exactSessionFile ?? path.join(nextSessionDir, path.basename(file));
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
			if (resolvedTargetDir) this.#rememberSessionStorageDir(resolvedTargetDir);
			return;
		}

		// The destination directory: a key-indexed store answers the synchronous checks of the move (where an
		// append lands while it runs) and the writes after it only for a directory it loaded, and for a key spelled
		// otherwise than under it only by that key.
		await this.#storage.load?.({ dirs: [nextSessionDir], paths: exactSessionFile ? [exactSessionFile] : undefined });
		// A move writes both paths: it must neither move a session another live
		// omp process writes nor replace a destination one writes. Checked before
		// relocation starts (appends still go to the source) and before any
		// directory is created, so a refusal touches nothing.
		let destination: { id: string; release: () => void } | undefined;
		// Hold the lease of the session in the destination file until the move
		// settles, so its owner cannot start writing mid-move. Our own id is
		// refcounted, never contended.
		const claimDestination = async (file: string): Promise<void> => {
			// A shared store (`session.storage: sql`) may hold a session another
			// client committed at the destination, or under its artifacts
			// directory, since this one loaded its view.
			const destinationArtifacts = artifactsDirectoryFor(file);
			await this.#storage.refresh?.({
				paths: [file],
				...(destinationArtifacts ? artifactsTreeScope(destinationArtifacts) : {}),
			});
			const id = await readSessionHeaderId(file, this.#storage);
			if (id === undefined || id === destination?.id) return;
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
			if (release === null) {
				throw new SessionMoveRefusedError(
					`Cannot move session to "${file}": another live omp process writes the session there. Nothing was moved.`,
				);
			}
			destination?.release();
			destination = { id, release };
		};
		// The file at the source path must still be this session: if another
		// session replaced it, moving it would carry that session away from its
		// writer, whose lease our id never covered.
		const assertSourceIsOurs = async (file: string): Promise<void> => {
			const id = await readSessionHeaderId(file, this.#storage);
			if (id !== undefined && id !== this.#sessionId) {
				throw new SessionMoveRefusedError(
					`Cannot move session "${file}": the file now holds a different session. Nothing was moved.`,
				);
			}
		};
		// A sealed session is being closed, and a held one sends its transcript where it is: a move would change the
		// file under that close or that send.
		if (this.#released || this.#heldBasis !== undefined) {
			throw new SessionMoveRefusedError(
				`Cannot move session "${this.#sessionFile}": it is closing, or its refused close holds the transcript for a later send. Nothing was moved.`,
			);
		}
		const relocation = Promise.withResolvers<void>();
		this.#relocation = relocation.promise;
		using _relocationSettles = {
			[Symbol.dispose]: () => {
				if (this.#relocation === relocation.promise) this.#relocation = undefined;
				relocation.resolve();
			},
		};
		if (this.#persist && this.#sessionFile && this.#storage.claimSession) {
			// Every persisted move rewrites the journal (at least its header cwd),
			// even when the path stays the same.
			await assertSourceIsOurs(this.#sessionFile);
			// SQL storage answers a claim only once the database has; wait for it.
			if (this.#storage.acquireSessionClaim) await this.#holdClaim();
			else this.#claimSession();
			if (this.#sessionClaim?.release === undefined) {
				throw new SessionMoveRefusedError(
					`Cannot move session "${this.#sessionFile}": another live omp process writes it. Nothing was moved.`,
				);
			}
			if (expectedSessionFile && !sameSessionKey(this.#storage, this.#sessionFile, expectedSessionFile)) {
				await claimDestination(expectedSessionFile);
			}
		}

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

		let relocationToken: WholeWriteToken | undefined;
		let moveSucceeded = false;
		try {
			if (this.#persist && this.#sessionFile) {
				this.#storage.ensureDirSync(nextSessionDir);
				await this.#drainAndCloseWriter();
				this.#clearDiskError();
				relocationToken = this.#beginWholeWrite();
				this.#relocationWriteToken = relocationToken;

				const oldSessionFile = this.#sessionFile;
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

				try {
					if (sessionFileExisted && sessionPathChanged) {
						// The drain awaited: re-check that both paths still hold the
						// sessions we checked.
						await assertSourceIsOurs(oldSessionFile);
						await claimDestination(newSessionFile);
						if (this.#storage instanceof FileSessionStorage) {
							await recordSessionRestoreMove(this.#sessionId, oldSessionFile, newSessionFile);
						}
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
							this.#sessionClaim.file = newSessionFile;
						}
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
							artifactsRenamed =
								(await relocateArtifactsDirectory(oldArtifactsDir, newArtifactsDir)) === "renamed";
						}
					}
					if (storedTreeChanged) {
						// What the directory move did not carry: under `session.storage:
						// sql` the subagent transcripts and the unsent draft are rows keyed
						// under the old directory, whatever the disk holds. Under file
						// storage the directory move placed everything but transcripts
						// whose name was taken, and it decides which tool artifacts stay.
						movedTranscripts = await moveTranscriptTree(
							this.#storage,
							oldArtifactsDir,
							newArtifactsDir,
							this.#storage instanceof FileSessionStorage ? "*.jsonl" : "*",
						);
					}
				} catch (err) {
					if (movedTranscripts.length > 0) {
						try {
							await restoreTranscripts(this.#storage, movedTranscripts);
						} catch (rollbackErr) {
							throw new Error(
								`Failed to move subagent transcripts and rollback: ${rollbackErr instanceof Error ? rollbackErr.message : String(rollbackErr)}`,
							);
						}
					}
					if (artifactsRenamed && oldArtifactsDir && newArtifactsDir) {
						try {
							await fs.promises.rename(newArtifactsDir, oldArtifactsDir);
						} catch (rollbackErr) {
							throw new Error(
								`Failed to move artifacts and rollback: ${rollbackErr instanceof Error ? rollbackErr.message : String(rollbackErr)}`,
							);
						}
					}

					if (sessionMoved) {
						if (relocating) relocating.phase = "renaming";
						try {
							await this.#moveSessionFile(newSessionFile, oldSessionFile, "rollback");
							if (this.#sessionClaim?.release) {
								this.#storage.retargetWriterClaim?.(this.#sessionClaim.sessionId, oldSessionFile);
								this.#sessionClaim.file = oldSessionFile;
							}
						} catch (rollbackErr) {
							if (relocating) relocating.phase = "dest";
							throw new Error(
								`Failed to move session file and rollback: ${rollbackErr instanceof Error ? rollbackErr.message : String(rollbackErr)}`,
							);
						}
						if (relocating) relocating.phase = "source";
					}

					throw this.#storage.renameNoReplace ? refusedByTakenKey(err) : err;
				}

				if (sessionFileExisted && sessionPathChanged) {
					this.#header.previousSessionFiles = [
						...new Set([...(this.#header.previousSessionFiles ?? []), path.resolve(oldSessionFile)]),
					];
				}

				this.#sessionFile = newSessionFile;
				this.#durable = undefined;
				// The freshness expectation must describe the NEW path. A successful
				// rename carried this manager's tracked bytes to `newSessionFile`, so
				// #expectedDiskSize still applies; without a rename the destination
				// holds no bytes this manager wrote, so a recreate-from-memory must
				// publish against an absent file rather than a stale size.
				if (sessionPathChanged && !sessionMoved) {
					this.#expectedDiskSize = null;
					this.#oversizedLines = new Set();
					this.#durable = undefined;
				}
				if (sessionPathChanged) this.#parentLeaseRefusedFile = undefined;
				this.#artifactManager = null;
				this.#artifactManagerLocalRoot = null;
				// Idempotent with the retarget above, which runs as the journal is
				// renamed; this one also covers a path change with no rename to do
				// (a session with nothing on disk yet).
				if (this.#sessionClaim?.release) {
					this.#storage.retargetWriterClaim?.(this.#sessionClaim.sessionId, newSessionFile);
					this.#sessionClaim.file = newSessionFile;
				}
				// Path is repointed; hot-path appends may use `#sessionFile` again.
				this.#sessionFileRelocating = null;
				const notice = this.#archiveRestoreNotice();
				if (notice) this.#setArchiveRestoreNotice({ ...notice, sessionFile: newSessionFile });
			}

			this.#cwd = resolvedCwd;
			this.#sessionDir = nextSessionDir;
			this.#rememberSessionStorageDir(nextSessionDir);
			this.#header.cwd = resolvedCwd;
			// The stash is scoped to the conversation's pre-move state: a completed
			// move must not let a later opted-in request promote it. Refusals and
			// the internal rollback rethrow above, and the no-op early return never
			// relocates, so all three keep it; a caller undoing this completed move
			// through rollbackMove() re-derives it from the captureState() snapshot.
			this.clearTaskSiblingCandidate();
			// Clear only after the rename has landed. If the move threw,
			// keep the flag so the next relocation retries.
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

			if (this.#sessionFile) this.#rememberBreadcrumb(resolvedCwd, this.#sessionFile);
		} catch (error) {
			if (relocationToken) {
				if (this.#relocationWriteToken === relocationToken) this.#relocationWriteToken = undefined;
				this.#settleWholeWrite(relocationToken, false);
			}
			const relocating = this.#sessionFileRelocating;
			if (relocating?.phase === "source" && this.#sessionFile === relocating.source && this.#hasUnsavedEntries()) {
				// A refused rename or a completed rollback left our journal at
				// the source. Release the routing fence so its normal append /
				// rewrite path sends entries held while the rename ran.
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
			// Whether the move landed or rolled back, the path this manager
			// writes is settled here; a rollback restores the old one and
			// notifies nothing.
			this.#notifySessionFileChanged(previousSessionFile);
		}
		if (this.#sessionFile === previousSessionFile) this.#notifyLocationListeners();
	}

	/**
	 * Delete the session file on `close()` when it still holds only startup
	 * metadata. The close-time check re-reads the file under its lock, so a
	 * session that gained conversation or extension state stays.
	 */
	dropOnCloseIfEmpty(): void {
		if (this.#persist && this.#sessionFile) this.#draftOnlySessionCleanupArmed = true;
	}

	/**
	 * Force the session onto disk even with no assistant message yet (ACP
	 * session/new must create a discoverable file immediately).
	 */
	async ensureOnDisk(): Promise<void> {
		if (!this.#persist || !this.#sessionFile) return;
		this.#forceFileCreation = true;
		if (!this.#hasUnsavedEntries()) return;
		try {
			if (!this.#lockWait?.sends) return await this.#rewriteAtomically();
		} catch (error) {
			if (!this.#lockWait?.sends) throw error;
		}
		await this.#lockWait?.sends;
		if (this.#hasUnsavedEntries() && this.#diskFailure) throw this.#diskFailure;
	}

	/** Persist this session's transcript as a newly identified OMP session. */
	async persistCopy(
		options?: { sessionDir?: string; suppressBreadcrumb?: boolean },
		storage: SessionStorage = defaultSessionStorage(),
	): Promise<SessionManager> {
		// The copy holds every entry: those before the newest compaction's cut are read first.
		if (this.#history) await this.loadHistory();
		const sessionDir = options?.sessionDir ?? SessionManager.getDefaultSessionDir(this.#cwd, undefined, storage);
		const coldStore = this.#persist ? this.#coldStoreEnabled : true;
		const manager = new SessionManager(this.#cwd, sessionDir, true, storage, this.#sessionStorageDirs, coldStore);
		manager.#rememberSessionStorageDir(manager.#sessionDir);
		manager.#storeMasking = this.#storeMasking;
		manager.#suppressBreadcrumb = options?.suppressBreadcrumb === true;
		manager.#resetToNewSession({ taskPromptCacheKey: this.#header.taskPromptCacheKey });
		manager.#sessionName = this.#sessionName;
		manager.#titleSource = this.#titleSource;
		manager.#titleUpdatedAt = this.#titleUpdatedAt;
		manager.#header.title = this.#sessionName;
		manager.#header.titleSource = this.#titleSource;
		manager.#additionalDirectories = [...this.#additionalDirectories];
		manager.#header.additionalDirectories =
			manager.#additionalDirectories.length > 0 ? [...manager.#additionalDirectories] : undefined;
		manager.#header.inheritedThroughEntryId = inheritedPrefixEnd(this.#header.inheritedThroughEntryId, this.#entries);
		// Preserve structured values in custom entries as well as deeply nested JSON trees.
		manager.#entries = this.#entries.map(entry =>
			isColdEntry(entry) ? copyColdEntry(entry) : structuredCloneDeep(entry),
		);
		manager.#loadRevision++;
		manager.#readRevision++;
		manager.#adoptColdStore(this.#coldStore);
		manager.#reindexEntries();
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

	async #appendEntriesAtomicallyLocked<T>(append: () => T): Promise<T> {
		if (!this.#persist || !this.#sessionFile) return append();
		if (this.#atomicEntryBatch) throw new Error("Atomic persistence lock ownership was violated.");
		try {
			await this.ensureOnDisk();
			await this.flush();
		} catch (error) {
			if (this.#lockWait && error instanceof SessionLeaseFenceTimeoutError) throw error;
			const operationError = toError(error);
			await this.#authoritativelyRewriteCurrentStateLocked(operationError);
			this.#notifyDurableEntries();
			throw error;
		}

		const batch: AtomicEntryBatch = {
			collecting: true,
			entryIds: new Set(),
			deferredNotifications: [],
			preBatchLeafId: this.#index.leafId(),
			externalLeafChanged: false,
			externalLeafId: null,
		};
		this.#atomicEntryBatch = batch;
		let result!: T;
		try {
			try {
				result = append();
			} finally {
				batch.collecting = false;
			}
			await this.#untilLockGone(mayStart => this.#rewriteAtomically(false, mayStart));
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
			if (this.#lockWait && operationError instanceof SessionLeaseFenceTimeoutError) {
				this.#atomicEntryBatch = undefined;
				if (this.#hasUnsavedEntries()) {
					this.#pendingDurabilityNotifications.push(
						...batch.deferredNotifications.filter(entry => !batch.entryIds.has(entry.id)),
					);
				} else if (!this.#rewriteRequired) this.#clearDiskError();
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
	 * a full rewrite and never recreates a deleted file. The one exception is
	 * a file no recovery could read ({@link #unreadFile}): with `readAgain` the
	 * next append's write goes now, whose recovery reads it again. Writes
	 * nothing while an atomic batch is open, once the entries are released, or
	 * after {@link seal} unless `afterSeal` (close's terminal write). An
	 * indeterminate failure does not stop it, because the size check already
	 * refuses a file this manager cannot account for.
	 */
	#healMissingEntries(afterSeal = false, readAgain = false): void {
		// A session that stopped under OMP_SESSION_EXCLUSIVE=1 writes nothing more, close()'s heal after the seal
		// included: another process holds its file.
		if (this.#exclusiveStop) return;
		if ((this.#released && !afterSeal) || this.#entriesReleased || this.#atomicEntryBatch) return;
		if (this.#pendingDropOfSessionFile()) return;
		if (this.#sessionFileRelocating || this.#atomicRewriteFenceEpoch === this.#diskEpoch) return;
		// A queued write's conflict recovery publishes the whole transcript (see #recoverQueuedConflict).
		if (this.#queuedConflictRecovery) return;
		if (!this.#hasUnsavedEntries()) return;
		const durable = this.#frontierMatchingSessionFile();
		if (durable) this.#appendTailPastFrontier(durable);
		else if (readAgain && this.#unreadFile === this.#sessionFile) this.#appendToCurrentSessionFile();
	}

	/** {@link #healMissingEntries} on the disk queue, then wait until a deferring backend confirms what it wrote. */
	async #healMissingEntriesAndSettle(afterSeal = false, readAgain = false): Promise<void> {
		await this.#scheduleDiskWork(async () => this.#healMissingEntries(afterSeal, readAgain), {
			ignoreEpoch: true,
		}).catch(() => undefined);
		await this.#scheduleDiskWork(async () => {
			await this.#storage.drain(this.#sessionFile);
		}).catch(() => undefined);
		await Promise.all(this.#pendingAppendConfirmations);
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
	 * A whole rewrite that waits for the entries before the newest compaction's
	 * cut (see {@link #rewriteWithHistory}) lands first, its move to a sibling
	 * and that sibling's artifact copy included, and so does a whole rewrite an
	 * append queued (see {@link #owesLeaseFenceRewrite}). A session that moves
	 * to a sibling meanwhile is flushed there. Entries a lock of the lease row
	 * keeps out are waited for until they are stored or their deadline passes
	 * (see {@link LeaseLockWait}).
	 */
	async flush(): Promise<void> {
		await this.#pendingDrop?.settled.promise;
		// Entries waiting for the store to load the session's directory are written once it has.
		if (this.#scopeLoad) await this.#scopeSettled();
		if (!this.#persist || !this.#sessionFile) return;
		if (this.#exclusiveStop) return this.#rejectIfStopLeftEntriesUnsaved();
		let waited = false;
		// A refused write found while draining may move the session to a sibling, or
		// start a parent follow (see #followParentMove); its publish there is flushed too.
		for (let pass = 0; pass < 4; pass++) {
			const file: string | undefined = this.#sessionFile;
			const sends = this.#lockWait?.sends;
			if (sends) {
				await sends;
				waited = true;
			}
			// Failures below are reported through the latch; whether they cost an
			// entry is decided once everything has settled.
			await this.#pendingWholeRewrite;
			await this.#scheduleDiskWork(async () => {
				const writer = this.#writer;
				if (writer?.isOpen() && !writer.getError()) await writer.flush();
			}).catch(() => undefined);
			// Drain any fire-and-forget backing writes (e.g. `writeTextSync` queued
			// on IndexedSessionStorage during `flushSync`) so callers relying on
			// flush() see the write durably visible to readers.
			await this.#scheduleDiskWork(async () => {
				await this.#storage.drain(this.#sessionFile);
			}).catch(() => undefined);
			await Promise.all(this.#pendingAppendConfirmations);
			await this.#pendingArtifactCopy?.done;
			if (this.#hasUnsavedEntries() && !waited && !this.#lockWait?.sends)
				await this.#healMissingEntriesAndSettle(false, pass === 0);
			if (
				file === this.#sessionFile &&
				!this.#parentMoveFollow &&
				!this.#queuedConflictRecovery &&
				!this.#pendingWholeRewrite &&
				!this.#lockWait?.sends
			)
				break;
			await this.#parentMoveFollow;
			await this.#queuedConflictRecovery;
			// A sibling's publish waits until the store has loaded its key.
			await this.#scopeSettled();
		}
		await this.#rejectIfStopLeftEntriesUnsaved();
		if (this.#diskFailure && !this.#allEntriesHandedToStorage() && !this.#holdsEveryEntry()) throw this.#diskFailure;
	}

	/** Whether the session file lacks an in-place edit, which only a whole write carries ({@link #editsUnpublished}). */
	#owesEdit(): boolean {
		return (
			this.#editsUnpublished &&
			this.#persist &&
			this.#sessionFile !== undefined &&
			!this.#entriesReleased &&
			!this.#exclusiveStop &&
			this.#shouldHaveSessionFile()
		);
	}

	/**
	 * Write the session whole when it owes an in-place edit, before it is left for another session: nothing writes it
	 * afterwards. Rejects while storage still lacks the edit, once for the same state: the next call tries the write
	 * again and lets the session be left without the edit, so that no store can keep a person in it.
	 */
	async #writeOwedEdit(): Promise<void> {
		if (!this.#owesEdit()) return;
		let failure: unknown;
		try {
			await this.#rewriteAtomically();
		} catch (error) {
			failure = error;
		}
		if (!this.#owesEdit()) return;
		const reason = toError(failure ?? this.#diskFailure ?? "the write was skipped").message;
		// An entry that a refused call added itself, as plan and goal mode do, is no loss once it is stored.
		if (this.#abandonsUnsaved() || (this.#refusedForTheseEdits() && this.#holdsEveryEntry())) return;
		this.#refusedSessionSwitch = this.#unsavedState();
		throw new Error(
			`This session was not left, because a change to it could not be saved (${reason}). Repeat the command: it tries to save the change once more, and then leaves either way.`,
			{ cause: failure },
		);
	}

	/** What a refusal to leave this session names, for {@link #refusedSessionSwitch}. */
	#unsavedState(): { generation: number; count: number; revision: number } {
		return { generation: this.#entriesGeneration, count: this.#entries.length, revision: this.#bodyRevision };
	}

	/** Names an edit that the session is left without, after its refusal was answered by a second call. */
	#logLostEdit(): void {
		const refused = this.#refusedSessionSwitch;
		if (refused?.logged || !this.#owesEdit()) return;
		if (refused) refused.logged = true;
		logger.warn("Left a session without an edit its storage refused", {
			sessionId: this.#sessionId,
			sessionFile: this.#sessionFile,
			error: this.#diskFailure?.message,
		});
	}

	/** Store the entries and an edit the session owes, for a caller that leaves it for another session. */
	async flushBeforeLeaving(): Promise<void> {
		await this.#flushForLeaving();
		if (this.#owesEdit()) {
			await this.#writeOwedEdit();
			// An entry recorded during that write follows it as an append, which the store can still refuse.
			await this.#flushForLeaving();
		}
		this.#logLostEdit();
	}

	/**
	 * Synchronously makes the current append-only session durable. Avoid rewriting
	 * an already-current file: large restored sessions can contain GiB of compacted
	 * history, and Ctrl+C must not rebuild the whole JSONL string just to flush.
	 *
	 * On a store that defers its publishes (`defersSyncPublish`) nothing is
	 * durable when this returns: its writer has no `flushSync`, and a rewrite only
	 * queues. There it reports the failures known so far. Queued appends, and
	 * entries that wait for a fenced rewrite to land (`#appendToCurrentSessionFile`),
	 * reach the store while the process runs on; {@link flush} and {@link close}
	 * wait for them.
	 * Throws the latched failure only while storage is not proven to hold every entry.
	 *
	 * While a {@link dropSession} deletes the current file this returns without
	 * touching it and without throwing: the entries it would write are either
	 * discarded with the file the caller asked to delete, or, when the delete
	 * fails, appended by the next append, `flush()` or `close()`.
	 */
	flushSync(): void {
		if (!this.#persist || !this.#sessionFile) return;
		if (this.#pendingDropOfSessionFile()) return;
		if (this.#atomicEntryBatch) throw new Error("Cannot synchronously flush during an atomic session batch.");
		const stop = this.#exclusiveStop;
		if (stop) {
			if (this.#stopLeftEntriesUnsaved(stop)) throw stop.error;
			return;
		}
		if (this.#hasUnsavedEntries()) this.#appendToCurrentSessionFile();
		else {
			const writer = this.#writer;
			if (writer?.isOpen() && !writer.getError()) writer.flushSync?.();
		}
		if (this.#diskFailure && !this.#allEntriesHandedToStorage()) throw this.#diskFailure;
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
	 * A completed fence that confirms ownership loss follows the sibling-or-stop
	 * path: the loss moves the session to a sibling, whose publish carries the
	 * refused entries, or under `OMP_SESSION_EXCLUSIVE=1` stops the session,
	 * which writes them nowhere. A PostgreSQL fence timeout instead latches a
	 * temporary store refusal and keeps the session ID. So the promise also
	 * rejects when the session stopped, or when storage still lacks an entry
	 * once the flush has settled.
	 *
	 * A session read from its newest compaction's cut on whose write needs a
	 * whole rewrite is not made durable synchronously: that rewrite reads the
	 * entries before the cut first (see {@link #rewriteWithHistory}), and on any
	 * storage the promise is then {@link flush}'s, which waits for it.
	 */
	flushSyncThenConfirm(): Promise<void> | undefined {
		if (!this.#storage.defersSyncPublish) {
			this.flushSync();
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
	 * transcript appends, or at once when `signal` fires. `undefined` when there is nothing to await:
	 * the storage admits more now, or never makes turns wait on queued appends.
	 */
	waitForAppendAdmission(signal?: AbortSignal): Promise<void> | undefined {
		return this.#storage.waitForAppendAdmission?.(signal);
	}

	/**
	 * Drop only session files that this manager saw materialized for a draft and
	 * that still contain no durable conversation or extension state, or that
	 * dropOnCloseIfEmpty() marked (ACP session/close). Other explicit
	 * ensureOnDisk() records (an ACP session/new until its session/close,
	 * handoff) stay resumable.
	 */
	async #dropIfEmptyAndNoDraft(): Promise<void> {
		if (this.#exclusiveStop) return;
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
	 * Write the entries storage is missing, then close the append writer.
	 * Rejects while entries or a seal-superseded indexed rewrite remain unproven
	 * durable. While a {@link dropSession} deletes the current file, this waits
	 * for the delete to settle first. A send of this session that the store's
	 * queue already started settles before the close writes anything, and
	 * while the close runs no landed write starts another (see
	 * {@link #storeAccepted}). A close that rejects while the store refuses
	 * this session's writes keeps the transcript (see {@link #hold}). A close
	 * that lands takes this session out of that store's queue of refused
	 * sessions, so a content change it still owes is dropped, then sends the
	 * sessions the same store refused and waits for those sends (see
	 * {@link #sendRefusedSessions}). Waits until the store has no write queued
	 * for this session or for a session this manager left
	 * ({@link getLeftSessions}), their subagents' transcripts included, since
	 * the process may exit next; {@link flush} waits for this session alone.
	 */
	close(): Promise<void> {
		return this.#close();
	}

	/** A temporary appender returns its borrowed reference; an owning close still revokes its claims. */
	async #close(borrowedClaim?: OwnedSessionClaim): Promise<void> {
		this.#closes++;
		await this.#pendingDrop?.settled.promise;
		if (this.#scopeLoad) await this.#scopeSettled();
		if (!this.#persist) {
			// A clone made without persistence shares its source's store.
			this.#releaseColdStore();
			this.#releaseHeldPaths();
			return;
		}
		// A move admitted before this close renames the file before it adopts the new path: the close writes, and a
		// refused close holds, the transcript where the move leaves it once it has landed or rolled back.
		await this.#relocation;
		// A send chosen before the close (and the recovery it hands off) lands first, and none starts while the
		// close runs: so nothing writes this session once its close has landed.
		this.#runningCloses++;
		try {
			let failed = false;
			try {
				await this.#storeSend;
				const deadlinePassed = this.#lockWait !== undefined && performance.now() >= this.#lockWait.until;
				await this.#lockWait?.sends;
				try {
					await this.#untilLockGone(() => this.#closeLocked(!deadlinePassed));
				} finally {
					this.#endLockWait();
				}
				// No later write on the store sends a session whose close landed, and none spends its one send on it.
				if (!this.#heldBasis) this.#leaveStoreQueue();
			} catch (error) {
				failed = true;
				// The rejection can be a repair failure that wraps the refusal
				// (SessionPersistenceIndeterminateError); the queue is where the
				// refusal itself was admitted (see #noteDiskFailure). A session that
				// stopped under OMP_SESSION_EXCLUSIVE=1 writes nothing more, so it holds nothing.
				if (
					(this.#waitsForStore() || (error instanceof SessionWriteConflictError && this.#keepsStored())) &&
					this.#sessionFile &&
					!this.#entriesReleased &&
					!this.#exclusiveStop &&
					this.#shouldHaveSessionFile()
				)
					await this.#hold();
				throw error;
			} finally {
				// The close's writes read older entries from the store; nothing reads them after close, also when the
				// close fails early. A failed close whose transcript stays (held for a later send, see #hold, or kept
				// for an owner that stays open, see seal's `keepEntries`) still reads them: the store then goes when
				// the hold ends (see #unhold), or when the entries are released (see releaseRetainedEntries).
				if (!failed || (!this.#heldBasis && !this.#keepsEntries)) this.#releaseColdStore();
				else this.#closeLeftColdStore = true;
				// Owner closes revoke claims, including in-flight switches, after the final
				// publish. An internal appender returns only its valid loan; it does not
				// close the originating switch. Lost or stopped claims still fail closed.
				// A later write reclaims the session. An owner's held transcript keeps the
				// session's claim until it is sent (see #unhold), so no other writer takes
				// the session before that send: a switch handle that shares that claim
				// (see #shareDetachedSessionClaim) drops only its own reference.
				if (
					borrowedClaim &&
					this.#sessionClaim === borrowedClaim &&
					!this.#exclusiveStop &&
					!this.#storage.sessionClaimLost?.(this.#leaseId())
				) {
					SessionManager.#releaseClaimRef(borrowedClaim);
					this.#sessionClaim = undefined;
				} else if (borrowedClaim || !this.#heldBasis) {
					SessionManager.#giveUpClaim(this.#sessionClaim);
					this.#sessionClaim = undefined;
				}
				const releasing = new Set([this.#closingPath()]);
				for (const claim of this.#switchClaims.values()) {
					releasing.add(claim.file);
					if (claim === this.#sessionClaim) SessionManager.#releaseClaimRef(claim);
					else SessionManager.#giveUpClaim(claim);
				}
				this.#switchClaims.clear();
				// SQL storage deletes its lease row after the release, giving up after
				// 2 s; waiting for it lets a clean exit free the session at once. The
				// release reports its own failure, and every write settled above.
				for (const file of releasing) await this.#storage.drain(file).catch(() => undefined);
				// The transcripts of this session's subagents land too: the process may exit once its owner closed. So
				// do those of each session this manager left, whose subagents may still write. On SQL such a write has
				// no claim of its own, so once the left session's claim has gone nothing else at exit waits for it.
				// All of them are looked at together, again after each wait, until nothing is queued on any: a write
				// queued on one while this close waits for another counts. A store that cannot look at them alone is
				// drained as a whole. A failure that reports can be another session's, so the close does not fail; the
				// drain has taken every failure stored, so no later drain reports it, and it is logged here.
				if (!borrowedClaim) {
					const closed = [...releasing].filter(file => file !== undefined);
					if (this.#storage.drainSessions)
						await this.#storage.drainSessions(() => [
							...closed,
							...this.getLeftSessions().map(left => left.file),
						]);
					else
						await this.#storage.drain().catch(error =>
							logger.warn(
								"The session store refused a write, maybe another session's, before a session closed",
								{
									closed,
									error: toError(error).message,
								},
							),
						);
				}
				this.#forgetMoveOffs();
			}
		} finally {
			// Also when the teardown throws (a storage's claim release, or its call to drain): the queue's selectors
			// skip a manager whose close counts as running, so a transcript it holds would never be sent.
			this.#runningCloses--;
		}
		// A close that landed: the store keeps nothing of the files this manager held that nothing else holds.
		this.#releaseHeldPaths();
		await SessionManager.#sendRefusedSessions(this.#storage, this);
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

	/**
	 * Whether content changes no full rewrite has published wait while the latest failure is a
	 * PostgreSQL lease fence timeout: only a whole rewrite carries edits to stored entries, so the
	 * next append queues one even when every entry has a stored line.
	 */
	#owesLeaseFenceRewrite(): boolean {
		return (
			this.#rewriteRequired && this.#waitsForStore() && this.#diskFailure instanceof SessionLeaseFenceTimeoutError
		);
	}

	/**
	 * A write just landed on `storage`: send the oldest session the store
	 * refused, other than `sender`, once more, after the landing write returns.
	 * One send per landed write: the sent session goes to the back of the
	 * queue, so the next landed write sends the next one. A send that lands is
	 * itself a landed write, so once the store accepts writes again the queue
	 * drains one session after another. A session leaves the queue when its
	 * write lands, when its close lands, or when its held transcript is dropped.
	 * A session whose close is running is never sent (see {@link close}).
	 */
	static #storeAccepted(storage: SessionStorage, sender: SessionManager): void {
		const queue = SessionManager.#refusedSessions.get(SessionManager.#storeKey(storage));
		if (!queue) return;
		for (const manager of queue) {
			if (manager === sender || manager.#storeSend || manager.#runningCloses > 0) continue;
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
	static async #sendRefusedSessions(storage: SessionStorage, sender: SessionManager): Promise<void> {
		const queue = SessionManager.#refusedSessions.get(SessionManager.#storeKey(storage));
		if (!queue) return;
		// A snapshot: sends change the queue as they go.
		for (const manager of Array.from(queue)) {
			if (manager !== sender && queue.has(manager) && manager.#runningCloses === 0) await manager.#sendOnce();
		}
	}

	/**
	 * One send of this session, started after the caller returns; a send already running is joined. A copy that the
	 * joined send left held is sent once more, for all who joined it: the last writes of the host that waits here can
	 * have crossed that send, and none can cross the next, which starts after them.
	 */
	#sendOnce(): Promise<void> {
		if (this.#storeSend)
			return this.#storeSend.then(() =>
				this.#heldBasis && this.#keepsStored() ? (this.#storeSend ?? this.#sendOnce()) : undefined,
			);
		const send = Promise.resolve()
			.then(() => (this.#heldBasis ? this.#sendHeld() : this.#resendRefusedEntries()))
			.finally(() => {
				this.#storeSend = undefined;
			});
		this.#storeSend = send;
		return send;
	}

	/**
	 * One more write of this live session's entries after the store refused
	 * them: the write its next append would make (the missing tail, or the
	 * whole body where the durable frontier is lost), under its atomic
	 * persistence lock so it never overlaps a repair, and settled before this
	 * resolves. A session that wrote meanwhile, or is closing, is left alone.
	 * Never rejects: a refusal is latched and keeps the session queued.
	 */
	async #resendRefusedEntries(): Promise<void> {
		try {
			await this.#withAtomicPersistenceLock(async () => {
				// A recovery in flight reads the stored size again and publishes this transcript itself: a write
				// now would extend the view that recovery replaces.
				if (this.#queuedConflictRecovery) await this.#queuedConflictRecovery;
				// A whole rewrite an append queued publishes first, and may leave nothing to send.
				await this.#pendingWholeRewrite;
				if (this.#released || this.#atomicEntryBatch || !this.#sessionFile) return;
				// A rewrite a PostgreSQL lease fence timeout refused can be owed with no entry missing: the append
				// queues it (see #owesLeaseFenceRewrite), and this waits for it.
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
	 * Keep this closed transcript in memory, as a live session keeps the
	 * entries a store refused, and wait with the other sessions the store
	 * refused (see {@link #storeAccepted}). The stored transcript the close
	 * left is read first, before the close rejects, so a send never replaces
	 * another one (see {@link #sendHeld}). Nothing limits how long or how
	 * many: held transcripts stay in memory until the store accepts them, and
	 * a process that exits while the store still refuses loses them, as it
	 * loses a live session's unsaved entries. Once the send lands, or the
	 * hold ends because another writer owns the file, a sealed session drops
	 * its transcript as {@link releaseRetainedEntries} does, unless it was
	 * sealed with `keepEntries` (see {@link seal}).
	 */
	async #hold(): Promise<void> {
		this.#heldBasis = (await this.#readStoredTranscript()).state;
		this.#joinStoreQueue();
	}

	/**
	 * Whether a close the store refused keeps this session's transcript in
	 * memory until a later write that lands on the same store sends it (see
	 * {@link #hold}). The session releases the transcript itself once the
	 * hold ends; its owner need not keep anything else for it.
	 */
	holdsTranscript(): boolean {
		return this.#heldBasis !== undefined;
	}

	/**
	 * Refuse to leave this session while a close the store refused holds its transcript (see {@link #hold}): the hold
	 * sends that transcript to this file under this session's claim, so the manager opens no other session and adopts no
	 * other file until the hold ends. The switch that meets this rolls back, as one on a disposed session does.
	 */
	#refuseSwitchWhileHeld(): void {
		if (this.#heldBasis === undefined) return;
		throw new Error(
			`Session ${this.#sessionId} holds the transcript its refused close left for a later send; it opens no other session.`,
		);
	}

	/**
	 * End the hold; a sealed session has nothing left to write, so it drops its
	 * transcript too, unless its owner sealed it with `keepEntries`.
	 */
	#unhold(): void {
		const held = this.#heldBasis !== undefined;
		this.#heldBasis = undefined;
		this.#leaveStoreQueue();
		if (held) this.#releaseHeldPaths();
		// The held transcript was the store's last reader on this closed manager, unless its owner keeps the entries.
		if (held && !this.#keepsEntries) this.#releaseColdStore();
		if (this.#released && !this.#keepsEntries && !this.#entriesReleased) this.releaseRetainedEntries();
		// The claim close kept for the held send goes with the hold.
		if (held) {
			SessionManager.#giveUpClaim(this.#sessionClaim);
			this.#sessionClaim = undefined;
		}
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
	 * Whether the store still holds the transcript this session's close left:
	 * absent then and now, or the same content as then. When the close could
	 * not read it, the byte length this session last stored and its header,
	 * the stored transcript's `first` entry.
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
	 * One send of the held transcript, only over the stored transcript the
	 * close left (see {@link #storedAsLeft}). The store holding exactly this
	 * transcript already counts as sent. Any other stored state is another
	 * writer's and is never replaced: the hold ends with a warning. A stored
	 * file that cannot be read keeps the hold without a write. A copy appends
	 * what the file lacks instead, whatever the host changed there
	 * ({@link #appendHeld}). Never rejects: a refusal is latched and keeps the
	 * hold.
	 */
	async #sendHeld(): Promise<void> {
		const sessionFile = this.#sessionFile;
		const left = this.#heldBasis;
		if (!sessionFile || !left || this.#entriesReleased) {
			this.#unhold();
			return;
		}
		let release: (() => void) | null | undefined;
		try {
			// A close that kept no claim (an internal appender returns its loan) takes one
			// again for the send, and leaves the transcript to a session that holds it now.
			if (!this.#sessionClaim?.release) {
				release = this.#storage.claimSession?.(this.#sessionId, sessionFile);
				if (release === null) return this.#dropHeld(sessionFile, "another session owns the file");
			}
			if (this.#keepsStored() && (await this.#storage.exists(sessionFile))) {
				await this.#appendHeld(sessionFile);
				return;
			}
			// When the close could not read the store, the stored header says whose transcript it holds now.
			const now = await this.#readStoredTranscript(left.kind === "unread");
			if (now.state.kind === "unread") return;
			// One body throughout: its byte count is known once a pass has read
			// every line (its digest, or the write).
			const writeToken = this.#beginWholeWrite();
			let published = false;
			try {
				const body = this.#serializeBody(writeToken);
				let digest: SessionBodyDigest | undefined;
				const storedIsBody = (stored: StoredTranscriptState): boolean => {
					if (stored.kind !== "present") return false;
					digest ??= sessionBodyDigest(body);
					return stored.size === digest.bytes && stored.fingerprint === digest.fingerprint;
				};
				if (storedIsBody(now.state)) {
					this.#heldSent(body, writeToken);
					published = true;
					return;
				}
				if (!this.#storedAsLeft(left, now.state, now.first))
					return this.#dropHeld(sessionFile, "another writer changed the file");
				const options = {
					expectedSize: this.#replacedSize(sessionFile, now.state.kind === "present" ? now.state.size : null),
				};
				try {
					await (this.#storage.writeLinesAtomic
						? this.#storage.writeLinesAtomic(sessionFile, body.lines, options)
						: this.#storage.writeTextAtomic(sessionFile, Array.from(body.lines).join(""), options));
					await this.#storage.drain(sessionFile);
				} catch (error) {
					if (!(error instanceof SessionWriteConflictError)) throw error;
					// A file is there after all, which a copy appends to.
					if (this.#keepsStored()) return await this.#appendHeld(sessionFile);
					if (storedIsBody((await this.#readStoredTranscript()).state)) {
						this.#heldSent(body, writeToken);
						published = true;
						return;
					}
					return this.#dropHeld(sessionFile, "another writer changed the file");
				}
				this.#heldSent(body, writeToken);
				published = true;
				return;
			} finally {
				this.#settleWholeWrite(writeToken, published);
			}
		} catch (error) {
			this.#noteDiskFailure(error);
			if (!isSessionStoreOutage(error)) this.#dropHeld(sessionFile, toError(error).message);
		} finally {
			release?.();
		}
	}

	/**
	 * Append the entries of a held copy that the stored file lacks, as its close does ({@link #publishAuthoritativeBody}).
	 * Rejects with what refused them. Host's writes that cross every read of the file refuse nothing: the copy stays
	 * held, and the next write that lands on the store sends it again.
	 */
	async #appendHeld(sessionFile: string): Promise<void> {
		const refusal = this.#diskFailure;
		// Unlatched while it sends: an indeterminate refusal would hide what this send meets.
		this.#diskFailure = undefined;
		const lacking = new Error("The store lacks entries of a held session.");
		try {
			await this.#publishAuthoritativeBody(sessionFile, lacking);
		} catch (error) {
			await this.#queuedConflictRecovery;
			if (this.#durable?.confirmed !== this.#entries.length) {
				const met: unknown = this.#diskFailure ?? error;
				this.#diskFailure = refusal;
				if (met === lacking || met instanceof SessionWriteConflictError) return;
				throw met;
			}
		}
		this.#clearDiskError();
		this.#unhold();
	}

	#heldSent(body: SessionFileBody, writeToken: WholeWriteToken): void {
		this.#clearDiskError();
		this.#fileIsCurrent = true;
		this.#rewriteRequired = false;
		this.#recordPublish(body.stamp, body.bytes, body.oversizedLines, true, writeToken);
		this.#materializeOwnFreshBreadcrumb();
		this.#unhold();
	}

	#dropHeld(sessionFile: string, reason: string): void {
		logger.warn("Dropped a held session transcript", { sessionFile, reason });
		this.#unhold();
	}

	/** Drop this manager's move-offs from `sessionMoveOffs`, and from its own record of files it moved off. */
	#forgetMoveOffs(): void {
		for (const from of this.#movedOffFrom) sessionMoveOffs.delete(from);
		this.#movedOffFrom.clear();
	}

	/**
	 * One pass of {@link #close}'s writes. With `oneSend` a write that a lock of the lease row refused is the pass's last:
	 * the next pass sends again, so what a close waits for past the deadline is one lease check.
	 */
	async #closeLocked(oneSend: boolean): Promise<void> {
		const refusals = this.#lockWait?.refusals ?? 0;
		const refused = (): boolean => oneSend && (this.#lockWait?.refusals ?? 0) > refusals;
		if (this.#exclusiveStop) {
			await this.#closeWriterHandle().catch(() => undefined);
			await this.#rejectIfStopLeftEntriesUnsaved();
			return;
		}
		// Failures below are reported through the latch; whether they cost an
		// entry is decided once everything has settled, as in flush(). A prior
		// `flushSync` can self-conflict with this manager's own unconfirmed
		// deferred publish, so the drain still runs and that publish can confirm.
		// Settle any queued whole rewrite before healing the tail or closing the writer.
		await this.#pendingWholeRewrite;
		if (this.#sessionFile && this.#hasUnsavedEntries() && !refused()) await this.#healMissingEntriesAndSettle(true);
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
		// a fire-and-forget publish is still on the wire.
		await this.#scheduleDiskWork(async () => {
			await this.#storage.drain(this.#closingPath());
		}).catch(() => undefined);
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
			await this.#scheduleDiskWork(async () => {
				await this.#storage.drain(this.#closingPath());
			}).catch(() => undefined);
		}
		const unread = this.#unreadFile;
		const readsAgain =
			unread !== undefined &&
			unread === this.#sessionFile &&
			(this.#hasUnsavedEntries() || this.#sealSupersededRewrite || this.#closeOwesPublish);
		let unreadable = false;
		if (readsAgain) {
			await this.#scheduleDiskWork(() => this.#readSessionFileBack(unread)).catch(() => {
				unreadable = true;
			});
		}
		// A deferring backend rejected an append while closing: append the
		// missing tail again, which needs no full rewrite.
		if (this.#sessionFile && this.#hasUnsavedEntries() && !refused()) {
			await this.#healMissingEntriesAndSettle(true);
			await this.#scheduleDiskWork(async () => this.#closeWriterHandle(), { ignoreEpoch: true }).catch(
				() => undefined,
			);
		}
		const owesTerminalWrite = this.#storage.defersSyncPublish || this.#owesMoveOff() || readsAgain;
		if (
			owesTerminalWrite &&
			!unreadable &&
			this.#sessionFile &&
			!this.#entriesReleased &&
			// A session that stopped under OMP_SESSION_EXCLUSIVE=1 writes nothing more: another process holds its
			// file, and a signal's teardown may close it during the stop's wait.
			!this.#exclusiveStop &&
			// A subagent transcript whose write the parent's lease fence refused publishes nothing more: the
			// parent's lease is another holder's, and the transcript neither moves off nor stops (see
			// #noteDiskFailure).
			this.#parentLeaseRefusedFile !== this.#sessionFile &&
			!refused() &&
			(this.#hasUnsavedEntries() || this.#sealSupersededRewrite || this.#closeOwesPublish)
		) {
			// Deferred-publish only: a synchronous backend's drain() is a
			// no-op, so any failure there is a genuine external conflict or a
			// permanent write failure, not a self-race this retry can catch
			// up on. seal() disabled the ordinary mid-life repair path, so
			// close() issues the terminal write directly instead, also for a
			// late confirmation whose body the transcript outgrew. A superseded
			// rewrite can also owe a title slot/header after its entries have
			// been recovered by append alone. A synchronous backend gets
			// here for a file only just read again, whose entries no append
			// can follow, and for a move owed off another writer's file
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
		await this.#pendingArtifactCopy?.done;
		await this.#rejectIfStopLeftEntriesUnsaved();
		// Missing content from a seal-superseded rewrite is not settled by its
		// entries' appends. Released entries cannot prove a failure harmless either.
		if (
			this.#diskFailure &&
			!this.#exclusiveStop &&
			(this.#entriesReleased || !this.#allEntriesHandedToStorage() || this.#sealSupersededRewrite)
		) {
			throw this.#diskFailure;
		}
	}

	/** Drop this manager's hold, closing the cold store once its last manager releases it. */
	#releaseColdStore(): void {
		this.#coldStore?.release(true);
		this.#coldStore = undefined;
		this.#closeLeftColdStore = false;
		this.#recooled = undefined;
		this.#recoolCandidates.clear();
		this.#uncheckedChanges.clear();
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
		this.#sealSupersededRewrite =
			this.#storage.defersSyncPublish === true &&
			this.#atomicRewriteFenceEpoch === this.#diskEpoch &&
			this.#rewriteRequired;
		this.#released = true;
		this.#diskEpoch++;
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
		this.#entryIndexes = freshEntryIndexes(this.#entries);
		this.#recooled = undefined;
		this.#recoolCandidates.clear();
		this.#storedEntries = undefined;
		this.#durable = undefined;
		this.#refusedSessionSwitch = undefined;
		this.#history = undefined;
		this.#historyLoad = undefined;
		this.#index.clear();
		if (this.#closeLeftColdStore) this.#releaseColdStore();
		this.#resetColdCut(undefined, false);
		this.#closeWriterEventually();
		this.#entriesReleased = true;
		// With its entries gone there is nothing left to send.
		this.#unhold();
		this.#releaseHeldPaths();
	}

	getCwd(): string {
		return this.#cwd;
	}

	/** True while the session runs where its opener stayed, not where its file records ({@link setCwdWithoutRelocation}). */
	get keptCwd(): boolean {
		return this.#fallbackRuntimeOnly && this.#fallbackSessionDir !== undefined;
	}

	/** Recorded cwd from the session header (original project), may differ from runtime {@link getCwd} when fallback retained launch cwd. */
	getRecordedCwd(): string | undefined {
		return this.#header?.cwd;
	}

	/**
	 * `newSessionDir`: the session directory from here on, where a new session goes and a lookup starts. Without it a
	 * new session goes to the default directory of `newCwd`, and a lookup starts where the open session is stored.
	 */
	setCwdWithoutRelocation(newCwd: string, newSessionDir?: string): void {
		const resolvedCwd = path.resolve(newCwd);
		this.#fallbackSessionDir = newSessionDir;
		if (newSessionDir) this.#sessionDir = newSessionDir;
		if (resolvedCwd === path.resolve(this.#cwd)) {
			this.#fallbackRuntimeOnly = true;
			return;
		}
		this.#cwd = resolvedCwd;
		this.#fallbackRuntimeOnly = true;
		if (this.#sessionFile) {
			this.#rememberBreadcrumb(resolvedCwd, this.#sessionFile);
		}
		this.#notifyLocationListeners();
	}
	adoptRecordedCwd(): void {
		const recordedCwd = this.#header.cwd;
		if (!recordedCwd) return;
		this.#cwd = path.resolve(recordedCwd);
		if (this.#sessionFile) this.#sessionDir = path.dirname(this.#sessionFile);
		this.#fallbackRuntimeOnly = false;
		if (this.#sessionFile) this.#rememberBreadcrumb(this.#cwd, this.#sessionFile);
		this.#notifyLocationListeners();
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
			this.#sessionDir = this.#newSessionDirInFallback();
			this.#fallbackRuntimeOnly = false;
		}
	}

	#newSessionDirInFallback(): string {
		return this.#fallbackSessionDir ?? computeDefaultSessionDir(this.#cwd, this.#storage);
	}

	/** Additional workspace directories beyond cwd (multi-root), absolute and normalized. */
	getAdditionalDirectories(): string[] {
		return [...this.#additionalDirectories];
	}

	/**
	 * Persist a workspace-directory change to the session header. Respects the
	 * lazy-persistence gate: a session with no durable output yet keeps the
	 * change in memory (the header lands with the first real write), so seeding
	 * roots at launch never materializes an empty resumable session file.
	 */
	async #persistWorkspaceDirectoriesChange(): Promise<void> {
		if (!this.#persist || !this.#sessionFile || !this.#shouldHaveSessionFile()) return;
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
			const entries = [...cache.fullPrefix, ...structuredCloneDeep(this.#entries)];
			applyToolResultPrunes(entries);
			applyEntryPatches(entries);
			const byId = new Map(entries.map(entry => [entry.id, entry]));
			const leafId = this.#index.leafId();
			const leaf = leafId === null ? undefined : byId.get(leafId);
			return fullReadSessionReducer(reducer, entries, leaf ? branchPath(leaf, byId) : [], now, query);
		}
		// Stored states match the stored prefix, not the live values a masked write leaves in memory. Never jump to a
		// compaction appended here: a partial manager keeps its loaded cut, and a whole manager folds from init().
		const records = this.storeMask() === null ? true : (this.#history?.compactionId ?? false);
		// The read compares the declaration/settings digest itself, so the revision leaves it out: one digest per read.
		// A prune moves only the body revision, which the core reducers leave out ({@link notifyPruned}); any other
		// reducer, whose contract does not promise that a prune reaches it as its record alone, folds again.
		const revision = isCoreReducer(reducer)
			? `${this.#coreFoldRevision}:${this.#loadRevision}:${records}`
			: `${this.#bodyRevision}:${this.#coreFoldRevision}:${this.#loadRevision}:${records}`;
		const branch = this.#index.branchView(false);
		try {
			const record = this.#history?.record;
			if (record && (record.rules !== carryRulesDigest() || now < record.builtAt)) {
				throw new SessionHistoryNotLoadedError("read a resume record after its rules or clock changed");
			}
			return this.#reducerReads.read(
				reducer,
				this.#entries,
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
		const branch = this.#index.branchView(false);
		let state: State;
		let plan: SessionReducerWindowPlan;
		try {
			state = captureSessionReducer(
				reducer,
				this.#entries,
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
			const held = this.#index.get(item.id) ?? cache.entries.get(item.id);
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
			this.#index.branchView(false) === branch &&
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
		const prunes = mutations.flatMap(({ entry }) => {
			if (
				entry.type !== "custom" ||
				entry.customType !== TOOL_RESULT_PRUNE_CUSTOM_TYPE ||
				!isToolResultPruneData(entry.data)
			)
				return [];
			const results = entry.data.results.filter(result => found.has(result.entryId));
			return [{ ...entry, data: { results } }];
		});
		if (prunes.length > 0) applyToolResultPrunes(prunes, found);
		const patches = mutations.map(item => item.entry).filter(isEntryPatchRecord);
		if (patches.length > 0) applyStoredEntryPatches(patches, { ...WINDOW_ENTRY_PATCH_HOOKS, targets: found });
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
	 * every message and each /tan fork boundary. Other whole reads use {@link readReducerWindow} or
	 * {@link readReducerBranchFallback}. Read the prefix once into this operation's own map, never into the manager,
	 * then use its cache.
	 * With the messages come the entries the manager holds (`residentTail`, from a partial open's cut on), the file
	 * order of the first of them (`residentFrom`: the count of entries before the cut, which the history load checks)
	 * and their messages' estimate versions (`messageVersions`), all taken before the read awaits, for the cache to
	 * cover.
	 */
	async readFullRetentionMessages(): Promise<{
		messages: SessionEntry[];
		residentTail: SessionEntry[];
		residentFrom: number;
		residentVersions: Map<string, number>;
	}> {
		const residentTail = this.#entries.slice();
		const residentVersions = messageVersions(residentTail, 0, residentTail.length - 1);
		const history = this.#history;
		if (!history) {
			const messages = residentTail.filter(
				entry =>
					entry.type === "message" ||
					(entry.type === "custom" && entry.customType === TAN_FORK_BOUNDARY_CUSTOM_TYPE),
			);
			return { messages, residentTail, residentFrom: 0, residentVersions };
		}
		const tail = structuredCloneDeep(residentTail);
		return {
			messages: (await this.#memoryOperationEntries(history, tail)).filter(
				entry =>
					entry.type === "message" ||
					(entry.type === "custom" && entry.customType === TAN_FORK_BOUNDARY_CUSTOM_TYPE),
			),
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
		applyToolResultPrunes(entries);
		applyEntryPatches(entries);
		for (const entry of entries) {
			if (entry.type === "message" && entry.message.role === "assistant") normalizeAssistantUsage(entry.message);
			SessionManager.#sanitizeLoadedEntry(entry);
		}
		return entries;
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

	/** Spend this session held when it was forked; its counters start from zero above it. */
	getForkBaseline(): SessionSpend | undefined {
		return this.#header.forkBaseline;
	}

	/**
	 * What the indexed entries and `subagentTree` spent: a fork's starting point. Undefined when they spent nothing,
	 * so a fork of a free session keeps the cost segment hidden.
	 */
	#forkBaseline(subagentTree: SubagentTreeSpend): SessionSpend | undefined {
		const usage = this.#index.usageSnapshot();
		const aiu = sessionAiu({ nano: usage.aiuNano, unknownCalls: usage.aiuUnknownCalls }, subagentTree.aiu);
		const spend = sessionSpend(usage.cost, usage.subagentCost, subagentTree.cost, aiu);
		return spend.own || spend.subagents || spend.aiu?.nano || spend.aiu?.unknownCalls ? spend : undefined;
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

	/** Designated session storage roots, excluding the incidental parent of an opened file. */
	getSessionStorageDirs(): readonly string[] {
		return this.#sessionStorageDirs;
	}

	#rememberSessionStorageDir(dir: string): void {
		if (this.#persist && !this.#sessionStorageDirs.includes(dir)) {
			this.#sessionStorageDirs = [...this.#sessionStorageDirs, dir];
		}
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
	 * Check a caller-chosen id for a session this manager would start: in `sessionDir`, else its own
	 * directory, listed through its storage. Session-starting entry points run it before taking a caller's id.
	 */
	async assertSessionIdAvailable(sessionId: string, sessionDir?: string): Promise<void> {
		await resolveExplicitSessionId(
			sessionId,
			{ sessionDir: this.#persist ? (sessionDir ?? this.#sessionDir) : undefined, resume: "never" },
			this.#storage,
		);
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
	 * spawn records.
	 */
	getLeftSessions(since = 0): Array<{ id: string; file: string }> {
		const left: Array<{ id: string; file: string; mark: number }> = [];
		for (const [id, { file, mark }] of this.#leftSessions) if (mark > since) left.push({ id, file, mark });
		return left.sort((a, b) => a.mark - b.mark).map(({ id, file }) => ({ id, file }));
	}

	/**
	 * Record that this manager left the session `id`, last written at `file`. A transcript adopted under a refused
	 * claim that no follow has forked or moved yet ({@link #heldAdoptionFile}) was never this manager's: leaving it
	 * (`/new`, `/fork`, a branch) records nothing.
	 */
	#recordLeftSession(id: string, file: string | undefined): void {
		if (!id || !file) return;
		if (file === this.#heldAdoptionFile) {
			this.#heldAdoptionFile = undefined;
			return;
		}
		this.#leftSessions.set(id, { file, mark: ++this.#leftSessionsMark });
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
	 */
	persistenceView(): SessionPersistenceView {
		const sessionFile = this.#sessionFile;
		if (!sessionFile) return "absent";
		if (this.#storage.isLoaded?.(sessionFile) === false) return "unknown";
		if (this.#confirmedSync(sessionFile)) return "confirmed";
		return this.#storage.existsSync(sessionFile) ? "pending" : "absent";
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
	 * Whether another live omp process owns this session, so this process's
	 * next write would move it to a sibling (`"open-elsewhere"`) instead of
	 * appending. Claims the session when it is free, as a write would.
	 * `AgentSession` checks it before writing its exit record: a process that
	 * only loaded a session it does not own has nothing of its own to save.
	 */
	isOwnedElsewhere(): boolean {
		return this.#sessionOwnedElsewhere();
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

	getArtifactsDir(): string | null {
		if (this.#adoptedArtifactManager) return this.#adoptedArtifactManager.sessionDir;
		return artifactsDirectoryFor(this.#sessionFile);
	}

	adoptArtifactManager(manager: ArtifactManagerApi): void {
		this.#adoptedArtifactManager = manager;
	}

	getArtifactManager(): ArtifactManagerApi {
		return this.#artifactManagerForSession();
	}

	/** Claim a spill id and file (`local://<id>.log`) without writing it. */
	async allocateArtifactPath(): Promise<{ id?: string; path?: string }> {
		if (this.#released) return {};
		return this.#artifactManagerForSession().allocatePath();
	}

	/** Save `content` as a spill read back at `spillUrl(id)`; undefined once released. */
	async saveArtifact(content: string): Promise<string | undefined> {
		if (this.#released) return undefined;
		return this.#artifactManagerForSession().save(content);
	}

	async getArtifactPath(id: string): Promise<string | null> {
		return this.#artifactManagerForSession().getPath(id);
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

	/**
	 * Bumped when entries change in place (`notifyBodyMutated`, `notifyPruned`, `rewriteEntries`, `patchEntries`,
	 * replay sanitizing); appends do not bump it.
	 */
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

	/** Subscribe to runtime cwd changes and every session-file switch, branch, relocation or rollback. */
	onLocationChanged(cb: () => void): () => void {
		this.#locationChangedCallbacks.add(cb);
		return () => {
			this.#locationChangedCallbacks.delete(cb);
		};
	}

	/**
	 * The persistence failure latched for the current session file, or
	 * `undefined`: the one a rejecting flush()/close() throws. One that sends
	 * behind a lock of the lease row can still mend is not given before their
	 * deadline (see {@link LeaseLockWait}).
	 */
	getPersistenceFailure(): Error | undefined {
		return this.#lockWait && !this.#diskFailureLogged ? undefined : this.#diskFailure;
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
		const latched = this.getPersistenceFailure();
		if (latched) this.#invokePersistenceObserver(cb, latched);
		return () => {
			this.#persistenceErrorCallbacks.delete(cb);
		};
	}

	/**
	 * Subscribe to session moves: the session now saves to a new file, not a
	 * failed write. Each subscriber receives every earlier move notice once.
	 * Pass `{ includeArchive: true }` to also receive the current incomplete
	 * archive-recovery notice. It is replayed once to late subscribers, not
	 * delivered again for an identical retry, and cleared by successful
	 * recovery or a successful session switch.
	 */
	onPersistenceNotice(cb: (notice: SessionPersistenceNotice) => void): () => void;
	onPersistenceNotice(cb: (notice: SessionStorageNotice) => void, options: { includeArchive: true }): () => void;
	onPersistenceNotice(
		cb: (notice: SessionPersistenceNotice) => void,
		options?: { includeArchive?: boolean },
	): () => void {
		// The opt-in overload requires the wider callback; default subscribers
		// receive only move notices, preserving their existing typed contract.
		const observer = cb as (notice: SessionStorageNotice) => void;
		for (const notice of this.#persistenceNotices) {
			if (notice.reason !== "archive-recovery" || options?.includeArchive) {
				this.#invokePersistenceObserver(observer, notice);
			}
		}
		this.#persistenceNoticeCallbacks.set(observer, options?.includeArchive === true);
		return () => {
			this.#persistenceNoticeCallbacks.delete(observer);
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
		noteEntry(this.#entryIndexes, entry, this.#entries.length - 1);
		this.#index.insert(entry);
		this.#notifyEntryAppended(entry);
		await this.#persistTitleChangeEntry(entry, { title, source, updatedAt: timestamp });
		// Keep the recent-sessions title index current so welcome-screen lookups
		// never have to content-scan this session's file. Another client's session
		// stays out: the picker lists indexed titles without reading the header.
		if (this.#persist && this.#storage instanceof FileSessionStorage && !this.#header.origin) {
			recordMaskedHistory(this, title, "title", stored => recordSessionTitle(this.#sessionId, stored));
		}

		this.#notifySessionNameListeners();
		return true;
	}

	/**
	 * Rename a session file that is not loaded in this process, e.g. from the
	 * resume picker. Returns the title as stored (the session canonicalizes
	 * it), or null when the rename did not happen.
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

	/** Append to an earlier session through this store, but write nothing after an exclusive stop. */
	appendCustomEntriesToSession(
		sessionId: string,
		sessionPath: string,
		entries: ReadonlyArray<{ customType: string; data: unknown }>,
		options?: { holding?: readonly string[] },
	): Promise<CustomEntriesAppend> {
		if (this.#exclusiveStop) return Promise.resolve("refused");
		// A switch still holds the outgoing writer until it commits. Only this
		// manager's recorded journal in this storage can borrow that counted claim.
		// The append checks its loaded header and the claim's release generation too.
		const left = this.#leftSessions.get(sessionId);
		if (left && isSameJournalFile(left.file, sessionPath)) {
			if (this.#storage.sessionClaimLost?.(sessionLeaseId(sessionPath) || sessionId)) {
				this.giveUpSessionClaim(sessionId);
				return Promise.resolve("refused");
			}
			for (const claim of this.#switchClaims.values()) {
				if (claim.sessionId !== sessionId || !claim.release || !isSameJournalFile(claim.file, sessionPath))
					continue;
				claim.refs++;
				return SessionManager.#appendCustomEntriesToFile(
					sessionId,
					sessionPath,
					entries,
					this.#storage,
					options,
					claim,
				);
			}
		}
		return SessionManager.appendCustomEntriesToFile(sessionId, sessionPath, entries, this.#storage, options);
	}

	/** Claim before loading so custom records follow the current leaf, and serialize appends to one path. */
	static appendCustomEntriesToFile(
		sessionId: string,
		sessionPath: string,
		entries: ReadonlyArray<{ customType: string; data: unknown }>,
		storage: SessionStorage = defaultSessionStorage(),
		options?: { holding?: readonly string[] },
	): Promise<CustomEntriesAppend> {
		return SessionManager.#appendCustomEntriesToFile(sessionId, sessionPath, entries, storage, options);
	}

	static #appendCustomEntriesToFile(
		sessionId: string,
		sessionPath: string,
		entries: ReadonlyArray<{ customType: string; data: unknown }>,
		storage: SessionStorage,
		options: { holding?: readonly string[] } | undefined,
		switchClaim?: OwnedSessionClaim,
	): Promise<CustomEntriesAppend> {
		const resolvedPath = path.resolve(sessionPath);
		const switchRelease = switchClaim?.release;
		const switchFile = switchClaim?.file;
		const append = async (): Promise<CustomEntriesAppend> => {
			// The claim and the load both take the key the store keeps the session under (#sessionKey), never another
			// session's absolute key.
			const key = await SessionManager.#sessionKey(sessionPath, storage);
			// As {@link renameSessionTitle}: SQL storage answers a claim only once the database has.
			const release = switchClaim
				? () => SessionManager.#releaseClaimRef(switchClaim)
				: storage.acquireSessionClaim
					? await storage.acquireSessionClaim(sessionId, key)
					: storage.claimSession
						? storage.claimSession(sessionId, key)
						: () => {};
			if (!release) return "refused";
			let manager: SessionManager | undefined;
			try {
				if (switchClaim && storage.sessionClaimLost?.(sessionLeaseId(resolvedPath) || sessionId)) {
					SessionManager.#giveUpClaim(switchClaim);
					return "refused";
				}
				if (
					switchClaim &&
					(!switchRelease ||
						switchClaim.release !== switchRelease ||
						switchClaim.file !== switchFile ||
						!isSameJournalFile(switchClaim.file, resolvedPath))
				)
					return "refused";
				manager = await SessionManager.#open(
					key,
					undefined,
					storage,
					{ suppressBreadcrumb: true, throwIfMissing: true },
					false,
				);
				if (switchClaim && storage.sessionClaimLost?.(sessionLeaseId(resolvedPath) || sessionId)) {
					SessionManager.#giveUpClaim(switchClaim);
					return "refused";
				}
				if (switchClaim && (switchClaim.release !== switchRelease || switchClaim.file !== switchFile))
					return "refused";
				if (manager.getSessionId() !== sessionId || manager.getSessionFile() !== key) return "refused";
				const holding = options?.holding;
				if (holding && !holding.some(entryId => manager?.getEntry(entryId) !== undefined)) return "no-records";
				if (switchClaim) {
					switchClaim.refs++;
					manager.#sessionClaim = switchClaim;
				}
				for (const entry of entries) manager.appendCustomEntry(entry.customType, entry.data);
				await manager.flush();
				return "appended";
			} finally {
				try {
					if (manager) await manager.#close(switchClaim);
				} finally {
					release();
				}
			}
		};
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

	static readonly #pendingAppends = new Map<string, Promise<void>>();

	/**
	 * Journal an idle recap for this session in its recap journal
	 * ({@link getRecapJournalPath}). Recaps never enter the session file or
	 * LLM context; in-memory sessions are not journaled. Every other store
	 * journals them, a `SqlSessionStorage` or `RedisSessionStorage` as files
	 * do: the archive's recap views and a resumed session's recap line read
	 * only this journal, so a store left out would show no recap at all.
	 */
	recordRecap(recap: string): void {
		if (this.#persist && !(this.#storage instanceof MemorySessionStorage)) {
			recordMaskedHistory(this, recap, "recap", stored =>
				recordSessionRecap(this.#sessionId, this.#cwd, stored, this.#recapJournalPath),
			);
		}
	}

	/**
	 * Keep this session's idle recaps in the history.db at `dbPath` instead of
	 * the process agent dir's; `undefined` goes back to the process agent dir's.
	 * `createAgentSession` sets it for a session rooted in an agent dir of its
	 * own, so that session's recaps stay out of the default journal and archive.
	 */
	setRecapJournalPath(dbPath: string | undefined): void {
		this.#recapJournalPath = dbPath;
	}

	/** history.db holding this session's recap journal; undefined: the process agent dir's. */
	getRecapJournalPath(): string | undefined {
		return this.#recapJournalPath;
	}

	/**
	 * Journal alternatives offered for the turn at `leafId`, returning the history IDs in rank order.
	 * In-memory sessions leave no prediction history.
	 */
	recordPredictionOffers(leafId: string, choices: readonly string[]): readonly number[] | undefined {
		if (!this.#persist || !this.#sessionFile || this.#storage instanceof MemorySessionStorage) return undefined;
		const turnId = this.#index.predictionTurnId(leafId);
		return turnId === undefined
			? undefined
			: recordPredictionOffers(this.#sessionFile, this.#sessionId, turnId, choices);
	}

	/** Record that the user inserted the composer prediction identified by `offerId`. */
	recordPredictionAcceptance(offerId: number): void {
		recordPredictionAcceptance(offerId);
	}

	/**
	 * Append a foreign (host-authored) entry verbatim, preserving its
	 * `id`/`parentId`. Used by collab guests to mirror the host session.
	 */
	ingestReplicatedEntry(entry: SessionEntry): void {
		this.#recordEntry(entry);
	}

	/**
	 * Apply the patches of a replicated `entry_patch` record, ingested before ({@link ingestReplicatedEntry}), to the
	 * entries this session holds, and announce each target it changed as {@link patchEntries} does: the body and core
	 * fold revisions move and the entry indexes are told (no field a patch sets is a branch-fact input). A cold target
	 * is made whole for the patch and goes back to the store with the values it now holds. Whether any changed.
	 */
	applyReplicatedPatches(record: SessionEntry): boolean {
		const hydrated: SessionEntry[] = [];
		const replayed = new Set<SessionEntry>();
		const patched = applyEntryPatches([record], targetsNoting(wholeTargetsOf(this.#index, hydrated), replayed));
		this.#noteChanged(replayed);
		for (const target of hydrated) {
			if (!convertToColdEntry(target, () => this.#openColdStore()))
				resolveBlobRefsInEntriesSync([target], this.#blobs);
		}
		if (patched) this.#noteBodyChanged();
		return patched;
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
		return { header: this.#header, entries: this.#entries };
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
		if (parentId !== null && !this.#index.has(parentId)) throw new Error(`Entry ${parentId} not found`);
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
		// Recording `activeLeafId` leaves the index's leaf on the active branch, as the in-memory contract requires,
		// and a branch view already handed out stays the active branch. An entry selected as the leaf instead starts a
		// new view: it never grows one handed out for the branch it leaves.
		if (options?.preserveActiveLeaf === false) this.#index.detachBranchView();
		this.#recordEntry(entry);
		if (options?.preserveActiveLeaf === false) this.#branchSelectionVersion++;
		return entry.id;
	}

	/**
	 * Record usage on its initiating branch without moving a successor branch or session.
	 * `preserveActiveLeaf` also leaves an unchanged initiating leaf in place; `timestamp` can
	 * retain the provider reply's time when a later conversation row represents the same call.
	 */
	appendModelUsage(
		usage: ModelUsageRecord,
		owner: { sessionId: string; parentId: string | null },
		options?: { preserveActiveLeaf?: boolean; timestamp?: string },
	): string | undefined {
		if (this.#sessionId !== owner.sessionId || (owner.parentId !== null && !this.#index.has(owner.parentId))) {
			return undefined;
		}
		const activeLeafId = this.#index.leafId();
		const preserveActiveLeaf = options?.preserveActiveLeaf === true || activeLeafId !== owner.parentId;
		const entry: ModelUsageEntry = {
			type: "model_usage",
			id: generateId(this.#takenIds()),
			parentId: owner.parentId,
			timestamp: options?.timestamp ?? nowIso(),
			runtime: currentRuntimeIdentity(),
			...usage,
			...(preserveActiveLeaf ? { activeLeafId } : {}),
		};
		this.#recordEntry(entry);
		// Through #setLeaf so an in-flight atomic batch restores this leaf, not the usage entry, on rollback.
		if (preserveActiveLeaf) this.#setLeaf(activeLeafId);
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

	/** Read the latest sampling snapshot, even after moving to another conversation branch. */
	getSamplingOverrides(): SamplingOverrides | undefined {
		return this.readReducer(samplingOverridesReducer);
	}

	#latestSamplingChange(): SamplingChangeEntry | undefined {
		return this.#entries.findLast(entry => entry.type === "sampling_change");
	}

	/** Journal session sampling overrides without changing the active conversation branch. */
	appendSamplingChange(sampling: SamplingOverrides): void {
		const fields = this.#freshEntryFields();
		this.#recordEntry({ type: "sampling_change", ...fields, sampling, activeLeafId: fields.parentId });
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
	 * @param options.fallback Why a retry fallback selected this model; it marks the entry `resolvedModelIsFallback`
	 * @param options.fallbackReturn The router's return to the requested model after a recorded move (`fallbackReturn`)
	 * @param options.fallbackOf The selector `model` serves in place of (`ModelChangeEntry.fallbackOf`); it marks the
	 * entry `resolvedModelIsFallback` too
	 */
	appendModelChange(
		model: string,
		role?: string,
		options?: { fallback?: ModelFallbackCause; fallbackReturn?: true; fallbackOf?: ModelFallbackOf },
	): string {
		const entry: ModelChangeEntry = {
			type: "model_change",
			...this.#freshEntryFields(),
			model,
			role,
			resolvedModelIsFallback: options?.fallback !== undefined || options?.fallbackOf !== undefined,
			fallback: options?.fallback,
			...(options?.fallbackReturn ? { fallbackReturn: true as const } : {}),
			...(options?.fallbackOf ? { fallbackOf: options.fallbackOf } : {}),
		};
		this.#recordEntry(entry);
		return entry.id;
	}

	appendSessionInit(init: PersistedSessionInit): string {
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
		} = {},
	): string {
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
		const resume = this.#resumeRecordFor(entry);
		if (resume) holdResumeRecord(entry, resume);
		this.#recordEntry(entry);
		return entry.id;
	}

	/**
	 * The resume record of `compaction`, about to be appended at the leaf ({@link buildResumeRecord}), for the session
	 * the header names: each entry it copies as this manager writes the entry's line, with its patches. Undefined
	 * where this manager no longer holds its entries, and where building it fails (the record passes its size cap, an
	 * entry's line cannot be written, an extension's carry rule throws): the compaction is then written without a
	 * record, with a warning naming the cause, and a resume reads the whole session. A partial manager composes the
	 * previous reducer states with the intervening entries; no synthetic pre-cut core entries are reconstructed.
	 */
	#resumeRecordFor(compaction: CompactionEntry): ResumeRecord | undefined {
		if (this.#released || this.#entriesReleased) return undefined;
		const mask = this.storeMask();
		const epoch = storeMaskEpoch(mask);
		const ruleIdentity = mask?.ruleIdentity ?? "off";
		const record = buildResumeRecord({
			sessionId: this.#header.id,
			entries: this.#entries,
			path: this.#index.branchView(false),
			compaction,
			copy: entry => JSON.parse(this.#lineFor(entry, mask)) as SessionEntry,
			held: id => this.#index.get(id),
			line: id => this.#storedLines.get(id),
			holdsEveryEntry: this.#history === undefined,
			maskChanged: (entry, source) =>
				this.#recordSourceMaskChanged(entry, source === "copy", mask, epoch, compaction.id),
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
	 * Announce in-place entry updates whose persistence is handled separately. A prune announces itself through
	 * {@link notifyPruned} instead. The changed entries are not named, so the branch facts are found again, the cut is
	 * computed again and the next re-cool decides every entry.
	 */
	notifyBodyMutated(): void {
		this.#noteBodyChanged();
		// The indexes hear first: the facts found again read what they keep of the entries.
		this.#renoteEntries();
		this.#index.refreshBranchFacts();
		this.#coldCutStale = true;
		this.#recooled = undefined;
		this.#recoolCandidates.clear();
		this.#uncheckedChanges.clear();
	}

	/**
	 * The current instance of the registered entry index `kind` over this session's entries. A replacement of the
	 * entries (a load, a reload, a fork copy, a splice of another writer's lines) or an in-place change that names no
	 * entry replaces it, so read it where it is used.
	 */
	entryIndex<T extends SessionEntryIndexHooks>(kind: SessionEntryIndexKind<T>): T {
		const index = this.#entryIndexes.get(kind);
		if (!index) throw new Error(`Session entry index "${kind.id}" is not registered`);
		return index as T;
	}

	/**
	 * Fresh entry indexes over every entry, for a change of the entries that names none of them: the current
	 * instances hear of it first ({@link SessionEntryIndexHooks.unknownChange}).
	 */
	#renoteEntries(): void {
		for (const index of this.#entryIndexes.values()) index.unknownChange?.();
		const indexes = freshEntryIndexes(this.#entries);
		for (let position = 0; position < this.#entries.length; position++) {
			noteEntry(indexes, this.#entries[position]!, position);
		}
		this.#entryIndexes = indexes;
	}

	/**
	 * Tell the entry indexes that `changed` changed in place, and take each as a re-cool candidate: the re-cool
	 * decides again every entry the indexes hear about. The next build or re-cool checks whether the change moved what
	 * the applied cut keeps whole ({@link #coldRulesMoved}).
	 */
	#noteChanged(changed: Iterable<SessionEntry>): void {
		for (const entry of changed) {
			this.#recoolCandidates.add(entry);
			this.#uncheckedChanges.add(entry);
			for (const index of this.#entryIndexes.values()) index.changed?.(entry);
		}
	}

	/**
	 * {@link #noteChanged} for a change a write's publication makes (a patch record emptied, a compaction's resume
	 * record set): it leaves the values the cold rules read as they were, so the cut holds.
	 */
	#notePublished(changed: SessionEntry): void {
		this.#recoolCandidates.add(changed);
		for (const index of this.#entryIndexes.values()) index.changed?.(changed);
	}

	/**
	 * Announce tool results a prune blanked in place (their `content` and `prunedAt`), each named by its entry id,
	 * ahead of the `tool_result_prune` record that persists it. Worker mirrors, body stamps, snapshot checks,
	 * every reducer outside the core set and the entry indexes see the change; the core reducers fold the record and
	 * read neither field, so their states carry on over it.
	 */
	notifyPruned(pruned: readonly { readonly entryId: string }[]): void {
		this.#bodyRevision++;
		const changed: SessionEntry[] = [];
		for (const { entryId } of pruned) {
			const entry = this.#index.get(entryId);
			if (entry) changed.push(entry);
		}
		this.#noteChanged(changed);
	}

	#noteBodyChanged(): void {
		this.#bodyRevision++;
		this.#coreFoldRevision++;
	}

	/**
	 * Rewrite the whole session file after in-place entry updates that have no
	 * append-only record. Costs the full transcript in bytes; use sparingly. It
	 * persists content changes only; re-parenting entries in place is not
	 * supported. After a PostgreSQL lease fence timeout, the next append or a
	 * successful write by another session on the same store retries the
	 * rewrite. It rejects with the store's refusal; the in-memory edit stays
	 * and is retried as above. After other failures appends stay incremental,
	 * and the edits reach the file with the next full rewrite. Field updates
	 * that {@link patchEntries} can describe go through it instead.
	 */
	async rewriteEntries(): Promise<void> {
		this.notifyBodyMutated();
		this.#editsUnpublished = true;
		if (!this.#persist || !this.#sessionFile) return;
		// The file is written whole: the entries before the newest compaction's cut are read first.
		if (this.#history) await this.loadHistory();
		this.#rewriteRequired = true;
		this.#askedWhole = true;
		await this.#rewriteAtomically();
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
			for (const { target, patch } of changes) setPatchedFields(target, patch);
			this.#noteChanged(changes.map(change => change.target));
			if (!rewrite) {
				this.#noteBodyChanged();
				const record: CustomEntry = {
					type: "custom",
					customType: ENTRY_PATCH_CUSTOM_TYPE,
					data,
					...this.#freshEntryFields(),
				};
				for (const { target } of changes) {
					const provenance = this.#patchMasks.get(target)!;
					if (provenance.records.at(-1) !== record) provenance.records.push(record);
				}
				this.#recordEntry(record);
			}
			try {
				await (rewrite ? this.rewriteEntries() : this.flush());
				writeSucceeded = this.#diskFailure === undefined;
			} catch (error) {
				this.#noteDiskFailure(error);
			}
		} finally {
			if (patchToken) this.#settlePatchWrite(patchToken, writeSucceeded);
		}
	}

	/**
	 * Append a custom message entry (for extensions) that participates in LLM context.
	 * @param customType Hook identifier for filtering on reload
	 * @param content Message content (string or TextContent/ImageContent array)
	 * @param display Whether to show in TUI (true = styled display, false = hidden)
	 * @param details Optional extension-specific metadata (not sent to LLM)
	 * @param attribution Who initiated this message for billing/attribution semantics
	 * @param timestamp The message's own timestamp; defaults to now
	 * @param excludeFromContext Render and save the message but never send it to the model
	 * @param tag Caller correlation id of the input the message came from
	 */
	appendCustomMessageEntry<T = unknown>(
		customType: string | undefined,
		content: string | (TextContent | ImageContent)[] | undefined,
		display: boolean | undefined,
		details?: T,
		attribution: MessageAttribution | undefined = "agent",
		timestamp?: number,
		excludeFromContext?: boolean,
		tag?: string,
		startedTurn?: boolean,
	): string {
		const normalized = normalizeCustomMessagePayload<T>({
			customType,
			content,
			display,
			details,
			attribution,
			excludeFromContext,
		});
		const fresh = this.#freshEntryFields();
		const entry: CustomMessageEntry<T> = {
			type: "custom_message",
			customType: normalized.customType,
			content: normalized.content,
			display: normalized.display,
			// Drop AgentSession-internal transient fields before disk persistence.
			details: stripInternalDetailsFields(normalized.details),
			attribution: normalized.attribution,
			excludeFromContext: normalized.excludeFromContext,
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
	 * a re-read, the same turn the model was sent.
	 */
	appendCustomMessage<T>(message: CustomMessage<T>): string {
		return this.appendCustomMessageEntry(
			message.customType,
			message.content,
			message.display,
			message.details,
			message.attribution,
			message.timestamp,
			message.excludeFromContext,
			message.tag,
			message.startedTurn,
		);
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

	/** Explicit branch selections, independent of ordinary journal appends. */
	get branchNavigationRevision(): number {
		return this.#branchNavigationRevision;
	}

	getLeafId(): string | null {
		return this.#index.leafId();
	}

	/** Changes when the caller selects another branch, not when it appends a row. */
	getBranchSelectionVersion(): number {
		return this.#branchSelectionVersion;
	}

	getLeafEntry(): SessionEntry | undefined {
		return this.#index.leafEntry();
	}

	/**
	 * The most recent model role on the current branch, or undefined when no
	 * model change has been recorded. `skipEphemeral` passes over temporary
	 * switches (retry fallback hops, prewalk, context promotion), returning the
	 * role the session was last assigned. `skipRouterMoves` passes over only the
	 * router's move to a fallback and its return ({@link lastModelChangeRole}).
	 */
	getLastModelChangeRole(options?: { skipEphemeral?: boolean; skipRouterMoves?: boolean }): string | undefined {
		if (options?.skipRouterMoves && !options.skipEphemeral) return this.readReducer(requestedModelRoleReducer);
		const facts = this.readReducer(branchFactsReducer);
		return options?.skipEphemeral ? facts.assignedRole : facts.lastModelChangeRole;
	}

	/**
	 * The newest model change on the current branch, of any role; undefined when none was recorded. The router's move
	 * to a fallback and its return ({@link isRouterModelChange}) are passed over: the route serving the session is not
	 * its choice of model.
	 */
	getLastModelChange(): ModelChangeEntry | undefined {
		return this.readReducer(branchFactsReducer).lastModelChange;
	}

	/**
	 * What the current branch records after {@link getLastModelChange}'s change: `served`, the selector fallback that
	 * change recorded gave its first answer (a `selector-fallback-served` entry names the change; a reply after the
	 * change from a run that started before it is the earlier route's, and records nothing); `noticed`, a
	 * `model-fallback-notice` follows the change (a notice the session delivered to the model). Both false while the
	 * branch holds no model change.
	 */
	getAfterLastModelChange(): { served: boolean; noticed: boolean } {
		return this.readReducer(branchFactsReducer).afterLastModelChange;
	}

	/**
	 * The newest model change on the current branch when it selected a model for
	 * this session only (`temporary`, or a prewalk handoff); undefined when the
	 * newest change assigned a role, was a context promotion, or none was recorded.
	 * The router's move to a fallback and its return ({@link isRouterModelChange}) are
	 * passed over: the route serving the session is not its choice.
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
		return entry;
	}

	/**
	 * The active leaf's place in the session tree ({@link SessionEntryIndex.treePosition}). Of a session read from its
	 * newest compaction on, the walk of the branch meets the fence at the cut ({@link SessionHistoryNotLoadedError})
	 * until {@link loadHistory} has read the entries before it: a fork before the cut can be the deepest one.
	 */
	getTreePosition(): SessionTreePosition | undefined {
		return this.#index.treePosition();
	}

	/** How many times the active branch's context was compacted (the status line's `1M ×2`). */
	getCompactionCount(): number {
		return this.readReducer(compactionCountReducer);
	}

	/** All direct children of an entry. */
	getChildren(parentId: string): SessionEntry[] {
		this.#assertHistoryLoaded("read entry children");
		return this.#index.childrenOf(parentId);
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
		return this.#index.pathTo(fromId ?? this.#index.leafId());
	}

	/**
	 * All session entries (excludes header) without the defensive copy. The
	 * array is live and owned by the manager: never mutate it, and use
	 * `getEntries()` when you need a snapshot that survives appends. Of a
	 * session read from its newest compaction on, only the entries from the
	 * cut's first entry on, until {@link loadHistory}: never read it as every
	 * entry then. It never meets the fence.
	 */
	getEntriesView(): readonly SessionEntry[] {
		return this.#entries;
	}

	/**
	 * The active-leaf branch (same entries as `getBranch()`) without the
	 * defensive copy. The array is the manager's memo: never mutate it. It is
	 * live — an entry appended to the current leaf is pushed onto it — so use
	 * `getBranch()` when you need a snapshot that survives appends.
	 */
	getBranchView(): readonly SessionEntry[] {
		return this.#index.branchView();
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
		const branch = this.#index.branchView(false);
		const facts = this.#index.branchFacts();
		const compactions = readCompactions(branch, this.#coldCutModel, facts);
		return this.#index.branchViewFrom(coldCutPathIndex(branch, compactions, facts), compactions, this.#bodyRevision);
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
		return this.#index.branchView(false);
	}

	/**
	 * What the manager keeps of {@link getLoadedBranch} ({@link BranchFacts}): indices in that array, its compactions
	 * and each entry's by id among them. Live and read-only: an append at the leaf extends it, any other change of the
	 * branch or its facts replaces it, so read it at the call and never hold it.
	 */
	getLoadedBranchFacts(): BranchFacts {
		return this.#index.branchFacts();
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
		const stale = this.#staleColdBoundary(options);
		if (stale) {
			this.#applyColdBoundary(stale.boundary, "hydrate");
			// The entries the cut keeps, made whole just now: no write made them whole.
			this.#coldStore?.takeHydrated(this.#owns);
		}
		const buildOptions = {
			resolveFrameData: (data: string) => this.resolveFrameData(data),
			journal: this.#journal,
			...options,
		};
		const context = options?.transcript
			? buildSessionContext(this.#entries, this.#index.leafId(), this.#index.entriesById(), {
					...buildOptions,
					fence: this.#index.fence(),
				})
			: this.readReducer(modelContextReducer, buildOptions);
		if (stale) {
			// Applied: a hydration or a build that throws leaves the cut stale, so
			// the next build applies it again instead of reading the entries it
			// keeps through their accessors.
			this.#coldCutStale = false;
			this.#appliedCut = { cut: stale.rules.cut, firstReadCompaction: stale.rules.firstReadCompaction };
			this.#uncheckedChanges.clear();
			if (this.#coldStoreTakesRecords()) {
				// Every entry is decided here; one whose record could not be made stays a candidate for the next re-cool.
				const entries = this.#entries;
				const failed: SessionEntry[] = [];
				for (let index = 0; index < entries.length; index++) {
					if (belongsCold(stale.boundary, index) && !this.#recool(entries[index]!)) failed.push(entries[index]!);
				}
				this.#recoolCandidates.clear();
				for (const entry of failed) this.#recoolCandidates.add(entry);
				this.#recooled = { entries, length: entries.length, kept: stale.rules.kept };
			}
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
		const branch = this.#index.branchView(false);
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
			if (isColdEntry(entry) || !SessionManager.#sanitizeLoadedEntry(entry)) continue;
			changed = true;
			this.#noteChanged([entry]);
		}
		if (changed) this.#noteBodyChanged();
		return changed;
	}

	/** {@link sanitizeLoadedOpenAIResponsesReplayMetadata} for one entry; whether it changed. */
	static #sanitizeLoadedEntry(entry: WritableEntry): boolean {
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
		return [...this.#entries];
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
	 * goes back to the store with its new body. The change is announced as an
	 * in-place update ({@link notifyBodyMutated}), also when `update` throws
	 * after changing some values. Persist with {@link rewriteEntries}
	 * afterwards, as for any in-place update.
	 */
	updateEntryBody<T>(id: string, update: (entry: WritableEntry) => T): T {
		const entry = this.#index.get(id);
		if (!entry) throw new Error(`Entry ${id} not found`);
		const wasCold = hydrateColdEntry(entry);
		let result: T;
		try {
			result = update(entry);
		} finally {
			this.#noteBodyChanged();
			this.#noteChanged([entry]);
			this.#index.recheckBranchFacts([entry]);
		}
		if (wasCold) convertToColdEntry(entry, () => this.#openColdStore());
		return result;
	}

	/**
	 * Put back in the store, with the values they hold now, the entries before
	 * the cut (or off the current path) that a write made whole. A write to a
	 * field of a cold entry makes it whole: a prune pass blanking a result
	 * before the cut, or a failed persist restoring the previous values; this
	 * returns the entry to the store, to its former record when the values are
	 * unchanged. Since the last re-cool or applied cut, only these can belong in
	 * the store while whole: the entries a write made whole (the cold store
	 * names them), the entries appended since (off the branch, or records past
	 * the cut), the entries the cut no longer keeps whole by position, and the
	 * ones whose record could not be made then; each is decided as the full
	 * boundary decides it. With the cut stale, the entry list replaced or no
	 * such baseline, every entry is decided.
	 */
	recoolEntries(): void {
		if (!this.#coldStoreEnabled || !this.#coldStoreTakesRecords()) return;
		// A session read from its newest compaction on holds no entry before the cut for a write to have made whole.
		if (this.#history) return;
		this.#takeHydrated();
		const last = this.#recooled;
		const entries = this.#entries;
		const path = this.#index.branchView(false);
		const facts = this.#index.branchFacts();
		const rules = coldRules(path, this.#coldCutModel, facts);
		if (!this.#coldCutStale && this.#uncheckedChanges.size > 0 && this.#coldRulesMoved(path, rules)) {
			this.#coldCutStale = true;
		}
		if (this.#coldCutStale || last === undefined || last.entries !== entries || last.length > entries.length) {
			this.#recoolEverything(path, rules);
			return;
		}
		const candidates = this.#recoolCandidates;
		for (let index = last.length; index < entries.length; index++) candidates.add(entries[index]!);
		for (const entry of last.kept) if (!rules.kept.has(entry)) candidates.add(entry);
		const failed: SessionEntry[] = [];
		for (const entry of candidates) {
			if (isColdEntry(entry) || this.#index.get(entry.id) !== entry) continue;
			const position = facts.positions.get(entry.id);
			if (!belongsColdUnder(rules, entry, position !== undefined && path[position] === entry ? position : undefined))
				continue;
			if (!this.#recool(entry)) failed.push(entry);
		}
		candidates.clear();
		for (const entry of failed) candidates.add(entry);
		this.#recooled = { entries, length: entries.length, kept: rules.kept };
	}

	/**
	 * {@link recoolEntries} deciding every entry, as the published build's re-cool does on every call: after a change
	 * of the cut, of the entry list or of the cold store. A record that could not be made leaves no baseline, so the
	 * next re-cool decides every entry again.
	 */
	#recoolEverything(path: readonly SessionEntry[], rules: ColdRules): void {
		const entries = this.#entries;
		const failures = this.#coldStore?.recordFailures ?? 0;
		this.#recoolCandidates.clear();
		this.#applyColdBoundary(coldBoundaryUnder(entries, path, rules), "convert");
		this.#appliedCut = { cut: rules.cut, firstReadCompaction: rules.firstReadCompaction };
		this.#uncheckedChanges.clear();
		this.#recooled =
			(this.#coldStore?.recordFailures ?? 0) === failures
				? { entries, length: entries.length, kept: rules.kept }
				: undefined;
	}

	/** Put `entry` in the store; false when it stays whole because its record could not be made. */
	#recool(entry: SessionEntry): boolean {
		const failures = this.#coldStore?.recordFailures ?? 0;
		if (convertToColdEntry(entry, () => this.#openColdStore())) return true;
		return (this.#coldStore?.recordFailures ?? 0) === failures;
	}

	/** {@link conversationTip} of the session at its active leaf. */
	getConversationTip(): SessionEntry | undefined {
		return this.readReducer(sessionFactsReducer).conversationTip;
	}

	/**
	 * The session as a tree. A well-formed session has exactly one root; orphaned
	 * entries (broken parent chain) are returned as roots too. Of a session read
	 * from its newest compaction on, the fence ({@link SessionHistoryNotLoadedError})
	 * until {@link loadHistory} has read the entries before the cut.
	 */
	getTree(): SessionTreeNode[] {
		this.#assertHistoryLoaded("build the session tree");
		return this.#index.tree(this.#entries);
	}

	/**
	 * Move the leaf to an earlier entry so the next append forms a new branch.
	 * Existing entries are never modified or deleted.
	 */
	branch(branchFromId: string): void {
		if (!this.#index.has(branchFromId)) throw new Error(`Entry ${branchFromId} not found`);
		this.#branchNavigationRevision++;
		if (this.#index.leafId() !== branchFromId) this.#branchSelectionVersion++;
		this.#setLeaf(branchFromId);
	}

	/** Reset the leaf to null so the next append creates a new root entry. */
	resetLeaf(): void {
		this.#branchNavigationRevision++;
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
	 * without them, of its children when they are all service tier or sampling
	 * changes. Any other subtree stays off-branch. The discard only appends, so
	 * it survives while full rewrites fail.
	 *
	 * The discarded entry stays off-branch, preserving its billed usage. Its
	 * marker records the final `errorMessage`, which a retry cap may set after
	 * the original entry was written. A caller that keeps every part of the
	 * turn off the branch (a refused reply's text) passes
	 * `recordErrorMessage: false`.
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
		} else if (children.every(child => child.type === "service_tier_change" || child.type === "sampling_change")) {
			for (const child of children) {
				if (child.type === "service_tier_change") this.appendServiceTierChange(child.serviceTier);
				else if (child.type === "sampling_change") this.appendSamplingChange(child.sampling);
			}
		}
		await this.flush();
	}

	/**
	 * Append copies to the current leaf in order, with fresh ids, parents and runtimes; keep timestamps,
	 * usage and cache-refresh state. `copyOf` always names the first original, so journal-wide totals
	 * count a logical call once while branch readers retain its active copy.
	 *
	 * References follow the copied branch: labels mark their target's copy, and compactions keep the
	 * region they kept (`compactionKeptStart`). A copied boundary names its copy; a boundary left off
	 * the branch names the first copy (`firstKeptEntryId`) or the leaf before copying
	 * (`providerReplayThroughEntryId`).
	 * A copied compaction goes without its resume record.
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
				delete copy.resume;
			}
			this.#recordEntry(copy);
		}
	}

	/** Like branch(), but also records a branch_summary of the abandoned path. */
	branchWithSummary(branchFromId: string | null, summary: string, details?: unknown, fromExtension?: boolean): string {
		if (branchFromId === null) this.resetLeaf();
		else this.branch(branchFromId);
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
		this.#recordEntry(entry);
		return entry.id;
	}

	/**
	 * Create a new session file containing only the path from root to `leafId`.
	 * Label entries are left out and the labels of kept entries re-created after the
	 * last one under new ids; an entry that followed a left-out label hangs from that
	 * label's parent, so every kept entry points at one the copy holds
	 * ({@link newestCopiedEntryId} names the newest entry kept under its own id).
	 * The retain position of each Hindsight scope is carried after the path, as the labels are,
	 * and so is a window the bank refused that the path holds part of.
	 * Pending Hindsight records stay with the parent, left out like labels, and their positions are carried.
	 * The blocks of each prompt a kept `system-prompt-digest` record names that only a record off the path stores
	 * follow as a journal-only `system-prompt` record off the copied branch ({@link journalOnlyCopiesForPath}).
	 * With `copyArtifacts`, the source artifact directory is copied in the background;
	 * the new spill manager waits for it before allocating ids or resolving
	 * spills, so kept references stay valid and new ids cannot collide.
	 * `trigger` records what made the branch ({@link SessionHeader.forkTrigger}); without it the
	 * branch records none, as branches did before triggers were recorded.
	 * Returns the new file path, or undefined when not persisting.
	 *
	 * Callers `flush()` first. On a store that defers sync publishes, the
	 * branch's publish supersedes a still-unconfirmed publish of the source,
	 * so entries the source had not yet published reach only the branch.
	 * While entries of the source wait for a key-indexed store to load its
	 * file ({@link #scopeLoad}), it throws and changes nothing: the load's
	 * failure when that load failed, else an error that asks for the flush.
	 * `onTranscriptReplaced` closes a caller's rollback scope at the in-memory replacement, even if publishing fails
	 * afterward. Persistence moves do not reach that boundary.
	 */
	createBranchedSession(
		leafId: string,
		options?: {
			trigger?: SessionForkTrigger;
			origin?: SessionBranchOrigin;
			copyArtifacts?: boolean;
			subagentTree?: SubagentTreeSpend;
			onTranscriptReplaced?: () => void;
		},
	): string | undefined {
		this.#assertHistoryLoaded("copy a branch to a new session");
		const trigger = options?.trigger;
		const sourceSessionFile = this.#sessionFile;
		const sourceEntries = this.getEntries();
		// Entries the source file waits for the store to load it to write would land in the branch once that load
		// does: refuse while they wait, as flush() rejects. Callers flush() first, which waits for the load.
		if (this.#persist && this.#hasUnsavedEntries()) {
			const failed = this.#failedScopeLoad;
			if (failed && this.#entriesWaitOnFailedLoad()) throw failed.error;
			if (this.#scopeLoad) {
				throw new Error(
					`Cannot branch session "${sourceSessionFile}" yet: its entries wait for the store to load it. Flush it first.`,
				);
			}
		}
		const branchPath = this.getBranch(leafId);
		const samplingChange = this.#latestSamplingChange();
		if (branchPath.length === 0) throw new Error(`Entry ${leafId} not found`);
		this.#refuseSwitchWhileHeld();

		// Drop label entries from the path; recreate them fresh from the resolved map.
		// Pending Hindsight records stay with the parent; carryRetainPosition writes
		// their positions below. An entry after a dropped label or pending record
		// takes that entry's own (kept) parent, so the copied branch stays linked.
		// Every kept entry lies on the forked path, so a late-usage or off-branch leaf
		// marker no longer applies.
		const entriesToKeep: SessionEntry[] = [];
		const droppedEntryParents = new Map<string, string | null>();
		for (const entry of branchPath) {
			const parentId =
				entry.parentId !== null && droppedEntryParents.has(entry.parentId)
					? (droppedEntryParents.get(entry.parentId) ?? null)
					: entry.parentId;
			if (isLeftOutOfBranchCopy(entry)) {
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
			const overrides: { parentId?: string | null; activeLeafId?: undefined; resume?: undefined } = {};
			if (reparented) overrides.parentId = parentId;
			if (entry.activeLeafId !== undefined) overrides.activeLeafId = undefined;
			if (dropsRecord) overrides.resume = undefined;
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
			origin: this.#origin,
			title: this.#sessionName,
			titleSource: this.#titleSource,
			parentSession: this.#persist ? sourceSessionFile : undefined,
			...(this.#persist && trigger ? { forkTrigger: trigger } : {}),
			// Without a resolved origin, branch off this session or the one it copied `leafId` from, reading no files.
			...(this.#persist && isAutomaticForkTrigger(trigger)
				? (options?.origin ?? {
						forkedAt: leafId,
						branchOf: this.#branchesPast(this.#header, leafId, this.#entryPosition(leafId)) ?? this.#sessionId,
					})
				: {}),
			// Keep the source's cache affinity, as full forks do; a Task sibling candidate is
			// discarded on partial sessions (see the catalog rules README).
			providerPromptCacheKey: SessionManager.getInheritedProviderPromptCacheKey(this.#header),
			additionalDirectories: this.#additionalDirectories.length > 0 ? [...this.#additionalDirectories] : undefined,
			inheritedThroughEntryId: inheritedMarkerWithin(
				entriesToKeep,
				this.#entries,
				inheritedPrefixEnd(this.#header.inheritedThroughEntryId, this.#entries),
			),
		};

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
		// The journal holds each prompt's blocks once per file, so the blocks a kept reply's digest names can lie on a
		// branch the copy leaves. They follow as journal-only records off the copied branch, which no replay reads.
		const takenIds = new Set([...keptIds, ...labels.map(entry => entry.id)]);
		if (samplingChange) takenIds.add(samplingChange.id);
		const promptCopies: CustomEntry[] = [];
		for (const data of journalOnlyCopiesForPath(entriesToKeep, sourceEntries)) {
			const id = generateId(takenIds);
			takenIds.add(id);
			promptCopies.push({
				type: "custom",
				customType: SYSTEM_PROMPT_CUSTOM_TYPE,
				data,
				id,
				parentId,
				timestamp: nowIso(),
				runtime: currentRuntimeIdentity(),
				activeLeafId: parentId,
			});
		}

		this.#header = header;
		this.#entries = [...entriesToKeep, ...labels, ...promptCopies];
		options?.onTranscriptReplaced?.();
		this.#reducerReads = openReducerReads();
		if (samplingChange && !keptIds.has(samplingChange.id)) {
			this.#entries.push({ ...samplingChange, parentId, activeLeafId: parentId });
		}
		this.#recordLeftSession(this.#sessionId, sourceSessionFile);
		this.#sessionId = newSessionId;
		this.#archiveLineage = undefined;
		this.#setArchiveRestoreNotice(undefined);
		this.#taskSiblingCandidate = undefined;
		this.#sessionName = header.title;
		this.#titleSource = header.titleSource;
		this.#titleUpdatedAt = timestamp;
		this.#hasTitleSlot = true;
		this.#reindexEntries();
		if (options?.subagentTree) header.forkBaseline = this.#forkBaseline(options.subagentTree);
		this.#resetJournalProvenance(undefined, undefined, { copiedFrom: this.#journal });
		this.#artifactManager = null;
		this.#artifactManagerLocalRoot = null;
		this.#forceFileCreation = this.#persist;
		this.#parentLeaseRefusedFile = undefined;

		if (!this.#persist) {
			this.#sessionFile = undefined;
			this.#fileIsCurrent = false;
			this.#rewriteRequired = false;
			carryRetainPosition(this, sourceEntries);
			this.#notifySessionFileChanged(sourceSessionFile);
			return undefined;
		}

		this.#sessionFile = newSessionFile;
		this.#durable = undefined;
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

	/** Resolve the canonical default session directory for a cwd. */
	static getDefaultSessionDir(
		cwd: string,
		agentDir?: string,
		storage: SessionStorage = defaultSessionStorage(),
	): string {
		return computeDefaultSessionDir(cwd, storage, getSessionsDir(agentDir));
	}

	/** Resolve and migrate the default directory without blocking on directory enumeration. */
	static getDefaultSessionDirAsync(
		cwd: string,
		agentDir?: string,
		storage: SessionStorage = defaultSessionStorage(),
	): Promise<string> {
		return computeDefaultSessionDirAsync(cwd, storage, getSessionsDir(agentDir));
	}

	/**
	 * Create a new session.
	 * On a key-indexed store that has not loaded the new session file, its key starts loading now, and its
	 * synchronous writes wait for that load ({@link loadSessionScope}).
	 * @param cwd Working directory (stored in the session header)
	 * @param sessionDir Optional session directory; defaults to the cwd-derived dir.
	 * @param options.sessionId Id in place of a minted one (see {@link NewSessionOptions.sessionId}).
	 * @param options.suppressBreadcrumb Record no terminal breadcrumb for the new session.
	 */
	static create(
		cwd: string,
		sessionDir?: string,
		storage: SessionStorage = defaultSessionStorage(),
		options?: Pick<NewSessionOptions, "sessionId"> & { suppressBreadcrumb?: boolean },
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
	 * Reserve a launcher-chosen id with a confirmed claim before creating its manager or breadcrumb.
	 * Recheck the store under the claim: a launch that stored the id during the first lookup is resumed.
	 * File sessions keep their normal lazy persistence. An indexed store is then checked, before anything
	 * is published, for another stored session of the id that the lookup does not open (a copy under
	 * another machine's sessions root): it refuses the id, where a new, empty session under it would
	 * leave that conversation behind. Indexed stores then publish the header conditionally, so another
	 * machine finds it; stores without claims also check for a competing named header.
	 */
	static async createWithSessionId(
		cwd: string,
		sessionDir: string | undefined,
		sessionId: string,
		isHeld: () => Promise<boolean>,
	): Promise<SessionIdCreation> {
		const storage = defaultSessionStorage();
		const dir = sessionDir ?? (await SessionManager.getDefaultSessionDirAsync(cwd, undefined, storage));
		const file = path.join(path.resolve(dir), `${fileSafeTimestamp(nowIso())}_${sessionId}.jsonl`);
		// Claim before reset: SQL's synchronous write-path claim is optimistic and can report a loss later.
		const release = storage.acquireSessionClaim
			? await storage.acquireSessionClaim(sessionId, file)
			: storage.claimSession
				? storage.claimSession(sessionId, file, { draftCwd: cwd })
				: () => {};
		if (!release) return { status: "owned-elsewhere" };
		let manager: SessionManager | undefined;
		try {
			if (await isHeld()) return { status: "held" };
			// Nothing is written yet, so a refusal deletes nothing, and a read that fails fails the start before a second
			// copy of the session exists. A claim excludes a launch racing for the id, so with one the session found is a
			// stored copy; without one it can be that launch.
			if (
				storage.defersSyncPublish &&
				(await SessionManager.#storedSessionNamesId(storage, sessionId, undefined, dir))
			)
				return { status: storage.claimSession ? "stored-elsewhere" : "owned-elsewhere" };
			manager = new SessionManager(cwd, dir, true, storage);
			manager.#suppressBreadcrumb = true;
			manager.#resetToNewSession({ sessionId }, file);
			if (storage.defersSyncPublish) {
				const writeToken = manager.#beginWholeWrite();
				let published = false;
				try {
					const body = manager.#serializeBody(writeToken);
					await (storage.writeLinesAtomic
						? storage.writeLinesAtomic(file, body.lines, { expectedSize: null })
						: storage.writeTextAtomic(file, Array.from(body.lines).join(""), { expectedSize: null }));
					manager.#recordPublish(body.stamp, body.bytes, body.oversizedLines, true, writeToken);
					published = true;
				} catch (error) {
					if (!(error instanceof SessionWriteConflictError)) throw error;
				} finally {
					manager.#settleWholeWrite(writeToken, published);
				}
				if (!published) {
					await manager.close();
					return { status: "owned-elsewhere" };
				}
				manager.#fileIsCurrent = true;
				manager.#forceFileCreation = true;
				if (!storage.claimSession && (await manager.#anotherSessionNamesThisId())) {
					await manager.close();
					await storage.deleteSessionWithArtifacts(file);
					await storage.drain();
					return { status: "owned-elsewhere" };
				}
			}
			manager.#suppressBreadcrumb = false;
			manager.#rememberBreadcrumb(manager.#cwd, file, !manager.#fileIsCurrent);
			return { status: "created", manager };
		} catch (error) {
			await manager?.close();
			throw error;
		} finally {
			release();
		}
	}

	/** Claim a stored session before opening it can change the terminal's last-session record. */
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
	 * store once this manager's own writes are durable there ({@link #storedSessionNamesId}).
	 */
	async #anotherSessionNamesThisId(): Promise<boolean> {
		await this.#storage.drain(this.#sessionFile);
		return await SessionManager.#storedSessionNamesId(
			this.#storage,
			this.#sessionId,
			this.#sessionFile,
			this.#sessionDir,
		);
	}

	/**
	 * Whether a session stored at a path other than `own` holds `sessionId`. A store with an id table
	 * reads the files it names for the id and matches the id each file's header names (a row is a hint,
	 * so each header is read before it counts), with no load of every path; any other store matches the
	 * files named for the id among every path it holds, from a whole load.
	 */
	static async #storedSessionNamesId(
		storage: SessionStorage,
		sessionId: string,
		own: string | undefined,
		sessionDir: string,
	): Promise<boolean> {
		const ownPath = own ? path.resolve(own) : undefined;
		const id = sessionIdRowKey(sessionId);
		const rows = id === undefined ? undefined : await storage.findPathsById?.(id);
		if (rows) {
			for (const row of rows) {
				if (path.resolve(row.path) === ownPath) continue;
				const held = await readSessionHeaderId(row.path, storage);
				if (held !== undefined && sessionIdRowKey(held) === id) return true;
			}
			return false;
		}
		await storage.refresh?.();
		const suffix = `_${sessionId}.jsonl`;
		// Key-indexed stores match only `*`, `*.ext` and exact names, so the id is matched here.
		const files = storage.listAllSync?.() ?? storage.listFilesSync(sessionDir, "*.jsonl");
		return files.some(file => file.endsWith(suffix) && path.resolve(file) !== ownPath);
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
		storage.writeTextSync(file, `${serializeTitleSlot({ updatedAt: timestamp })}${JSON.stringify(header)}\n`);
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
			/** What made the copy (see {@link SessionHeader.forkTrigger}); default `fork`. */
			trigger?: SessionForkTrigger;
			copyArtifacts?: boolean;
			suppressBreadcrumb?: boolean;
			sessionFile?: string;
			resetInheritedCost?: boolean;
			repairInterruptedTail?: boolean;
			/** Id of the fork in place of a minted one (see `NewSessionOptions.sessionId`). */
			sessionId?: string;
			/** @internal `false` keeps every entry whole in memory. */
			coldStore?: boolean;
			storeMasking?: StoreMaskingBinding;
		},
	): Promise<SessionManager> {
		const dir = sessionDir ?? SessionManager.getDefaultSessionDir(cwd, undefined, storage);
		const manager = new SessionManager(cwd, dir, true, storage, undefined, options?.coldStore);
		manager.#suppressBreadcrumb = options?.suppressBreadcrumb === true;
		if (options?.storeMasking) manager.setStoreMasking(options.storeMasking);

		// A missing source must fail instead of forking an empty parentless session:
		// the loader swallows ENOENT by default for fresh-session opens, so fork opts out.
		let loaded: LoadedTranscript;
		try {
			loaded = await manager.#loadTranscript(sourcePath, {
				throwIfMissing: true,
				fork: { resetInheritedCost: options?.resetInheritedCost },
			});
		} catch (err) {
			if (isEnoent(err) || isEnotdir(err)) throw new ForkSourceNotFoundError(sourcePath);
			throw err;
		}

		const sourceHeader = loaded.header;
		const history = loaded.entries;
		manager.#resetToNewSession(
			{
				parentSession: sourceHeader?.id,
				forkTrigger: options?.trigger ?? "fork",
				providerPromptCacheKey: SessionManager.getInheritedProviderPromptCacheKey(sourceHeader),
				taskPromptCacheKey: sourceHeader?.taskPromptCacheKey,
				sessionId: options?.sessionId,
			},
			options?.sessionFile,
		);
		manager.#header.title = sourceHeader?.title;
		manager.#header.titleSource = sourceHeader?.titleSource;
		// A reset makes everything copied the parent's; a plain copy keeps the source's own inherited prefix.
		manager.#header.inheritedThroughEntryId = options?.resetInheritedCost
			? history.at(-1)?.id
			: inheritedPrefixEnd(sourceHeader?.inheritedThroughEntryId, history);
		manager.#additionalDirectories = (sourceHeader?.additionalDirectories ?? []).filter(d => d !== path.resolve(cwd));
		manager.#header.additionalDirectories =
			manager.#additionalDirectories.length > 0 ? manager.#additionalDirectories : undefined;
		manager.#sessionName = manager.#header.title;
		manager.#titleSource = manager.#header.titleSource;
		manager.#titleUpdatedAt = nowIso();
		manager.#hasTitleSlot = true;
		manager.#entries = history;
		manager.#loadRevision++;
		if (loaded.sanitized) manager.#noteBodyChanged();
		manager.#readRevision++;
		manager.#index = loaded.index;
		manager.#entryIndexes = loaded.entryIndexes;
		manager.#resetColdCut(loaded.coldStore, false);
		if (options?.repairInterruptedTail) {
			const repairedFrom = history.length;
			SessionManager.#repairForkedInterruptedTail(history, manager.#index.pathTo());
			for (let position = repairedFrom; position < history.length; position++) {
				const entry = history[position]!;
				manager.#index.insert(entry);
				noteEntry(manager.#entryIndexes, entry, position);
			}
		}
		// A reader of the fork's artifacts waits from before its file is written until they are copied in.
		const reservedCopy = options?.copyArtifacts !== false ? reserveArtifactCopy(manager.#sessionFile!) : undefined;
		try {
			await manager.#writeNewSessionFile();
			if (reservedCopy) {
				const copied = copySessionArtifacts(sourcePath, manager.#sessionFile!, storage);
				reservedCopy.settle(copied);
				await copied;
			}
		} catch (error) {
			reservedCopy?.settle();
			// No caller gets the fork to close, so the store its load opened closes now, not at a collection.
			manager.#releaseColdStore();
			throw error;
		}
		return manager;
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
			parentSession?: string;
			/** What created a new session at a missing path from `parentSession`. */
			forkTrigger?: SessionForkTrigger;
			suppressBreadcrumb?: boolean;
			throwIfMissing?: boolean;
			coldStore?: boolean;
		},
	): Promise<SessionManager> {
		return SessionManager.#open(filePath, sessionDir, storage, options, true);
	}

	static async #open(
		filePath: string,
		sessionDir: string | undefined,
		storage: SessionStorage,
		options:
			| {
					initialCwd?: string;
					parentSession?: string;
					forkTrigger?: SessionForkTrigger;
					suppressBreadcrumb?: boolean;
					throwIfMissing?: boolean;
					coldStore?: boolean;
			  }
			| undefined,
		awaitPendingAppends: boolean,
	): Promise<SessionManager> {
		if (awaitPendingAppends) await SessionManager.#pendingAppends.get(path.resolve(filePath));
		// The probe, the freshness check and the load all read the key the load adopts (#sessionKey).
		const key = await SessionManager.#sessionKey(filePath, storage, options?.parentSession);
		// Restore through bounded streams before loading. In particular, a moved
		// readable session must not first require allocating/reading its old gzip.
		const recovery = await SessionManager.#resolveSessionRecovery(key, storage);
		const loadPath = recovery.kind === "restored" ? recovery.restored.sessionPath : key;
		// A recovered transcript's probe serves only its header, which chooses the workspace: #setSessionFile reads
		// the file again, fresh, with the content snapshot that proves its archive lineage. Redis reads the header,
		// transcript and point metadata together at #setSessionFile's fresh-read stage: the constructor below only
		// records the provisional workspace and makes its flat directory, and `opened` then selects the final
		// workspace from the header actually loaded. Other stores retain the earlier probe and snapshot check: a
		// streamed transcript, and one the load may read from its newest compaction on, yields only its header here
		// (its first 4 KiB); its entries are read below. Such a transcript under 8 MiB whose header those bytes do
		// not give is read whole here instead, once (probeSessionFile).
		let probed: { header: SessionHeader | undefined; loaded: SessionLoadResult | undefined; head?: SessionHead };
		if (recovery.kind !== "none") {
			probed = await probeSessionFile(loadPath, storage, { throwIfMissing: true }).catch(error => {
				throw SessionManager.#recoveryLoadError(key, recovery, error);
			});
			if (probed.loaded) {
				// Recovery always loads again after workspace selection, even for a plain open: neither a valid
				// probe nor the header checked before an availability warning certifies the later file.
				probed.loaded.entries = [];
				probed.loaded = undefined;
			}
		} else if (readsRefreshing(storage) && !isArchivedSessionPath(key)) {
			probed = { header: undefined, loaded: undefined };
		} else {
			probed = await probeSessionFile(key, storage, {
				throwIfMissing: options?.throwIfMissing,
				digest: options?.throwIfMissing,
				tail: true,
			});
		}
		const probedCwd = probed.header?.cwd;
		const workspace = await SessionManager.#openWorkspace(
			probedCwd,
			!!probedCwd && (await directoryIsEnterable(probedCwd)),
			loadPath,
			sessionDir,
			options?.initialCwd,
			storage,
		);
		const manager = new SessionManager(
			workspace.cwd,
			workspace.sessionDir,
			true,
			storage,
			sessionDir === undefined ? [] : undefined,
			options?.coldStore,
		);
		manager.#suppressBreadcrumb = options?.suppressBreadcrumb === true;
		// Fail-closed callers yield while probing the recorded cwd. Before
		// adoption, fingerprint the current stored bytes and title, and parse
		// again only if they differ from the snapshot parsed above. A deleted,
		// truncated, or replaced transcript, or one whose stored header changed
		// under a title slot that shows the same display bytes, then still fails
		// closed, and a stable session is read once more but parsed only once. A
		// streamed transcript was not parsed above: it streams in after the probe.
		// Recovery never reuses the probe, with or without `throwIfMissing`. A
		// transcript read from its newest compaction on reads its stored head
		// again once its windows hold the cut, and adopts the header stored then.
		const preloaded =
			probed.loaded && options?.throwIfMissing && !(await sessionSnapshotIsCurrent(storage, loadPath, probed.loaded))
				? undefined
				: probed.loaded;
		try {
			await manager.#setSessionFile(key, {
				throwIfMissing: options?.throwIfMissing,
				recovery,
				newSession: { parentSession: options?.parentSession, forkTrigger: options?.forkTrigger },
				preloaded,
				appendsAwaited: true,
				opened: { probedCwd, sessionDir, initialCwd: options?.initialCwd },
				head: probed.head,
			});
		} catch (error) {
			manager.#releaseHeldPaths();
			throw error;
		}
		return manager;
	}

	/**
	 * The cwd and session dir {@link open} resumes a session in whose header records `recordedCwd`: that
	 * cwd only when `recordedCwdUsable`, the caller's check that it is verifiably accessible. A deleted
	 * or permission-blocked (macOS TCC denial) project dir would make the constructor's #cwd — and the
	 * `setProjectDir` chdir interactive mode runs next — fail, so fall back to `initialCwd` (the launch
	 * cwd by default) and anchor /new and /branch there too, keeping the resumed session where the user
	 * already is. `sessionDir` when given, else the parent of `loadPath`, the file the session loads from.
	 */
	static async #openWorkspace(
		recordedCwd: string | undefined,
		recordedCwdUsable: boolean,
		loadPath: string,
		sessionDir: string | undefined,
		initialCwd: string | undefined,
		storage: SessionStorage,
	): Promise<{ cwd: string; sessionDir: string }> {
		const cwd = recordedCwd && recordedCwdUsable ? recordedCwd : (initialCwd ?? getProjectDir());
		return {
			cwd,
			sessionDir:
				sessionDir ??
				(recordedCwd && !recordedCwdUsable
					? await SessionManager.getDefaultSessionDirAsync(cwd, undefined, storage)
					: path.dirname(path.resolve(loadPath))),
		};
	}

	/**
	 * Whether `session` is filed under `cwd` (its cwd-derived session directory,
	 * or a worktree sibling's) while the directory it recorded no longer exists:
	 * a `/wt` worktree removed since, or the project folder moved or renamed.
	 * Such a session belongs to `cwd`; resume it through {@link openRelocated},
	 * its own directory cannot be entered. A custom `--session-dir` is shared
	 * across projects, so filing there proves nothing.
	 * @param sessionDir `cwd`'s session directory; defaults to the cwd-derived one.
	 */
	static async isStrandedIn(
		session: Pick<SessionInfo, "path" | "cwd">,
		cwd: string,
		sessionDir?: string,
		settings?: Settings,
	): Promise<boolean> {
		if (!session.cwd || !(await directoryIsMissing(session.cwd))) return false;
		const dir = path.resolve(sessionDir ?? sessionDirForCwd(cwd));
		const home = path.resolve(path.dirname(session.path));
		if (home === dir) return resolveManagedSessionRoot(dir, cwd) !== undefined;
		return (await worktreeSessionDirs(cwd, dir, { settings, stranded: true, candidates: [home] })).some(
			sibling => path.resolve(sibling) === home,
		);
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
	 * null when the file can't be read; `init` is null for files written before
	 * `session_init` was recorded (no faithful contract to rebuild from).
	 */
	static async peekSessionInit(
		filePath: string,
		storage: SessionStorage = defaultSessionStorage(),
	): Promise<{
		cwd: string;
		init: PersistedSessionInit | null;
		/** Legacy consults remain readable but cannot be revived by a host without that capability. */
		retiredConsult?: true;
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
		} catch {
			return null;
		}
		// A missing, empty, or invalid file has no usable session.
		if (!header) return null;
		return {
			cwd: header.cwd ?? getProjectDir(),
			init: extractSessionInit(initEntries),
			...(header.seanceSource === undefined ? {} : { retiredConsult: true as const }),
		};
	}
	/**
	 * Continue the most recent session, or create a new one if none exists.
	 * A session another live omp process writes
	 * ({@link SessionStorage.isSessionOwnedElsewhere}) is passed over for the
	 * newest one in the directory nobody else writes; resuming it would
	 * duplicate the running conversation into a sibling on the first write.
	 *
	 * When the chosen session's conversation went on in another file (it moved
	 * off its file; see `findSessionContinuation`), this opens the copy to
	 * resume instead and reports it to `onSessionContinuation`. The session the
	 * terminal's record of its last session names was chosen, as a file named
	 * to `--resume` is, so it is kept when it has turns its continuation lacks
	 * ({@link findSessionContinuation}). Without that record the pick goes by
	 * file time, and a process writes its exit record or an idle cache refresh
	 * long after its last turn, so the pick can be any copy
	 * ({@link findRecentSessionContinuation}). Either way, a newer stored
	 * copy of the conversation elsewhere (another machine's or project's path
	 * in a shared store) opens in place of the copy chosen
	 * ({@link findNewestSessionContinuation}).
	 */
	static async continueRecent(
		cwd: string,
		sessionDir?: string,
		storage: SessionStorage = defaultSessionStorage(),
		options: {
			onSessionContinuation?: (continuation: SessionContinuation) => void;
		} = {},
	): Promise<SessionManager> {
		const dir = sessionDir ?? (await SessionManager.getDefaultSessionDirAsync(cwd, undefined, storage));
		const resolvedCwd = path.resolve(cwd);
		const breadcrumb = await readTerminalBreadcrumbEntry();
		let chosenSession: string | null | undefined;
		let recentSelection: RecentSessionSelection | undefined;

		if (breadcrumb?.fresh && !breadcrumb.exists) {
			// A lazy fresh-session boundary whose JSONL was never materialized
			// (for example, initial creation followed by exit before any assistant
			// output). In its own cwd, honor the boundary rather than falling back to
			// findMostRecentNonEmptySession(), which would resurrect an older
			// transcript. From another cwd it names no transcript to resume or
			// relocate, so this cwd's newest session wins.
			// Explicit newSession() boundaries are materialized before it returns so
			// this remains correct even when the relaunch has a different terminal id.
			if (
				path.resolve(breadcrumb.cwd) === resolvedCwd &&
				(!sessionDir || pathIsWithin(dir, path.dirname(breadcrumb.sessionFile)))
			) {
				const manager = new SessionManager(cwd, dir, true, storage);
				manager.#resetToNewSession();
				return manager;
			}
		} else if (breadcrumb) {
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
					// The breadcrumb names this session, as a file named to `--resume` is named. Only this
					// directory's copies count: the move re-roots a local file, never a copy another machine stored.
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

		/** The copy of `picked` to resume, or undefined while another omp process writes it. */
		const resumableCopy = async (picked: string): Promise<string | undefined> => {
			const fromBreadcrumb = !!breadcrumb && path.resolve(picked) === path.resolve(breadcrumb.sessionFile);
			const continuation = fromBreadcrumb
				? await findNewestSessionContinuation(picked, storage)
				: picked === recentSelection?.path
					? recentSelection.continuation
					: await findRecentSessionContinuation(picked, storage);
			const resumable = continuation?.session.path ?? picked;
			if (storage.isSessionOwnedElsewhere?.(resumable)) {
				logger.debug("Not continuing a session another omp process writes", { sessionFile: resumable });
				return undefined;
			}
			if (continuation) options.onSessionContinuation?.(continuation);
			return resumable;
		};

		if (chosenSession === undefined) {
			// A fresh read of the directory: a store that cannot read it fails `--continue` rather than starting a new
			// conversation, and a header another writer changed since a listing is judged by the bytes stored now.
			recentSelection = await findMostRecentSessionWithContinuation(dir, storage);
			chosenSession = recentSelection?.path ?? null;
		}
		let resumed = chosenSession ? await resumableCopy(chosenSession) : undefined;
		// Another process writes the pick: the newest session nobody else writes.
		if (resumed === undefined && chosenSession) {
			const skipped = path.resolve(chosenSession);
			for (const session of await listSessions(dir, storage)) {
				if (isEmptySession(session) || path.resolve(session.path) === skipped) continue;
				resumed = await resumableCopy(session.path);
				if (resumed !== undefined) break;
			}
		}

		const manager = new SessionManager(cwd, dir, true, storage);
		if (resumed) await manager.setSessionFile(resumed);
		else manager.#resetToNewSession();
		return manager;
	}

	/**
	 * Create an in-memory session (no file persistence).
	 * @param options.sessionId Id in place of a minted one (see {@link NewSessionOptions.sessionId}).
	 */
	static inMemory(
		cwd: string = getProjectDir(),
		storage: SessionStorage = new MemorySessionStorage(),
		options?: Pick<NewSessionOptions, "sessionId">,
	): SessionManager {
		const manager = new SessionManager(cwd, "", false, storage);
		manager.#resetToNewSession(options);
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
		const dir = sessionDir ?? (await SessionManager.getDefaultSessionDirAsync(cwd, undefined, storage));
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
	 * Arrives in two passes: cached, title-indexed, or freshly scanned recent
	 * rows first, the full listing in `complete` (see {@link listSessionsForPicker}).
	 * By default includes the same folder in the repository's Git and ovnfs worktrees,
	 * so a session `/wt` moved stays reachable from the checkout it left.
	 * The directory scope limits the picker to its own session bucket.
	 */
	static async listForPicker(
		cwd: string,
		sessionDir?: string,
		storage: SessionStorage = defaultSessionStorage(),
		worktreeScope: "directory" | "repo" = "repo",
		settings?: Settings,
	): Promise<PickerListing> {
		const dir = sessionDir ?? (await SessionManager.getDefaultSessionDirAsync(cwd, undefined, storage));
		const [pinned, siblingDirs] = await Promise.all([
			loadPinnedSessionIds(),
			worktreeScope === "repo" ? worktreeSessionDirs(cwd, dir, { settings, storage }) : [],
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
 * Latest persisted `session_init` contract among already-loaded entries, or
 * null when the transcript carries none.
 */
export function extractSessionInit(entries: readonly FileEntry[]): PersistedSessionInit | null {
	let init: PersistedSessionInit | null = null;
	for (const entry of entries) {
		if (entry.type !== "session_init") continue;
		init = {
			systemPrompt: typeof entry.systemPrompt === "string" ? [entry.systemPrompt] : entry.systemPrompt,
			...(entry.systemPromptRequestSwitches &&
			typeof entry.systemPromptRequestSwitches.pruneToolDescriptions === "boolean" &&
			typeof entry.systemPromptRequestSwitches.intentTracing === "boolean"
				? { systemPromptRequestSwitches: entry.systemPromptRequestSwitches }
				: undefined),
			...(entry.systemPromptSources ? { systemPromptSources: entry.systemPromptSources } : undefined),
			task: entry.task,
			tools: entry.tools,
			mountedTools: entry.mountedTools,
			agent: entry.agent,
			modelRole: entry.modelRole,
			resolvedModel: entry.resolvedModel,
			...(entry.perCallModel ? { perCallModel: true } : undefined),
			perCallModelIdentity: entry.perCallModelIdentity,
			perCallThinkingLevel: entry.perCallThinkingLevel,
			...(entry.taskEffortCeiling ? { taskEffortCeiling: true } : undefined),
			retryFallback: entry.retryFallback,
			readOnly: entry.readOnly,
			outputSchema: entry.outputSchema,
			outputSchemaMode: entry.outputSchemaMode,
			restrictToolNames: entry.restrictToolNames,
			readSummarize: entry.readSummarize,
			memory: entry.memory,
			skills: entry.skills,
			hiddenSkills: entry.hiddenSkills,
			spawns: entry.spawns,
			advisor: entry.advisor,
			isolated: entry.isolated,
			...(entry.compactionThreshold !== undefined ? { compactionThreshold: entry.compactionThreshold } : undefined),
			...(entry.workPoolYieldItems !== undefined ? { workPoolYieldItems: entry.workPoolYieldItems } : undefined),
			...(entry.parentToolCallId !== undefined ? { parentToolCallId: entry.parentToolCallId } : undefined),
			...(entry.spawnSpec !== undefined ? { spawnSpec: entry.spawnSpec } : undefined),
			...(entry.livePromptBuild !== undefined ? { livePromptBuild: entry.livePromptBuild } : undefined),
			...(entry.heldChangeBase !== undefined ? { heldChangeBase: entry.heldChangeBase } : undefined),
			...(entry.spawnCallId !== undefined ? { spawnCallId: entry.spawnCallId } : undefined),
		};
	}
	return init;
}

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
