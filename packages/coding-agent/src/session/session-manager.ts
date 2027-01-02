import { hasSessionModelPresetEdits, type SessionModelPreset } from "../config/model-settings";
import { cfgDefaultThinkingLevel } from "./settings";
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
	nestsDeeperThan,
	normalizePathForComparison,
	pathIsWithin,
	stringifyDeepJson,
	toError,
	withLoopPhase,
} from "@oh-my-pi/pi-utils";
import { isEntryPatchData } from "@oh-my-pi/pi-utils/entry-patches";
import { isTaskToolDetails } from "../task/task-details";
import { isUserRequestEntry } from "./transcript/transcript-entry";
import { TRANSCRIPT_READ_CAP } from "../collab/protocol";
import {
	type KeptHeads,
	keepUnsentRecordsAtExit,
	storeUnsentRecords,
	type UnsentRecordBasis,
	type UnsentRecordSource,
} from "./unsent-exit-records";
import { sessionAiu } from "./aiu-billing";
import type { SessionTreePosition } from "../modes/view-model/status-line/host";
import * as snapcompact from "@oh-my-pi/snapcompact";
import { moveFileAcrossDevices } from "../utils/atomic-file";
import { hasAnnotationDraftsSync } from "../extensibility/custom-commands/bundled/annotate/draft-store";
import { resolveLocalRoot } from "../internal-urls/local-root";
import { isSettingsInitialized, Settings } from "../config/settings";
import {
	processSessionStoreMasker,
	recordMaskedHistory,
	type SessionStoreMask,
	type StoreMaskingBinding,
	storeMaskingOf,
} from "../secrets/session-store-mask";
import { MARKER_PREFIX } from "../secrets/session-store-matcher";
import { PARENT_MOVE_WAIT_MS, reserveArtifactCopy, trackArtifactCopy } from "./artifact-copies";
import { ArtifactManager, type ArtifactManagerApi } from "./artifacts";
import { type ProjectPathMove, remapMovePath } from "./move-control";
import { ProjectMoveWriter } from "./project-move-writer";
import { type BlobPutOptions, type BlobPutResult, BlobStore, lazyImageDataSync } from "./blob-store";
import {
	coldEntryForPersistence,
	compactColdStore,
	convertColdEntries,
	convertToColdEntry,
	copyColdEntry,
	forgetEntryUnits,
	hydrateColdEntry,
	hydrateKeptEntries,
	isColdEntry,
	setOwnField,
	wholeTargetsOf,
} from "./cold-entries";
import {
	type BranchFacts,
	type BranchPositions,
	belongsCold,
	belongsColdUnder,
	branchFactsHoldFor,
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
import { ColdEntryStore, type ColdStoreBacking, type ColdStoreNotice } from "./cold-entry-store";
import type { CompactionMethod } from "./compaction";
import type { Journal } from "./compaction-summary-entry";
import { EntryChanges } from "./entry-changes";
import {
	type BashExecutionMessage,
	type CustomMessage,
	type FileMentionMessage,
	type HookMessage,
	MODEL_FALLBACK_NOTICE_TYPE,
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
	type BranchPrefixSlot,
	type BuildSessionContextOptions,
	buildBranchContext,
	buildBranchContextWork,
	displayWindowStart,
	isRolloverRequestEntry,
	type RetainedPromptsSlot,
	type SessionContext,
	snapcompactHistoryBlockOptions,
} from "./session-context";
import {
	copiedShakeData,
	isShakeRecord,
	maskShakeRecord,
	projectShakeBranch,
	SHAKE_DELTA_TYPE,
	type ShakeDelta,
} from "./shake-delta";
import { transcriptTailWork } from "./transcript-tail";
import type { TranscriptViewOptions } from "./transcript-view";
import { isToolArchive } from "./diagnostic-transcript";
import {
	type AssistantCacheStatistics,
	type BranchSummaryEntry,
	branchPath,
	type CompactionEntry,
	type CredentialPinEntry,
	CURRENT_SESSION_VERSION,
	type CustomEntry,
	type CustomMessageEntry,
	EPHEMERAL_MODEL_CHANGE_ROLE,
	PREWALK_MODEL_CHANGE_ROLE,
	SELECTOR_FALLBACK_SERVED_ENTRY_TYPE,
	TEMPORARY_MODEL_CHANGE_ROLE,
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
	type ResetBoundaryEntry,
	type SamplingChangeEntry,
	type SamplingOverrides,
	type ServiceTierChangeEntry,
	sessionEntryLeafId,
	type SessionEntry,
	type SessionEntryLookup,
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
	readRestoreSessionId,
	restoreArchivedSession,
	recordSessionRestoreMove,
	recordSessionRestoreRewrite,
} from "./session-archive";
import {
	allProjectsRootFor,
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
	collectBlobRefNames,
	holdsTruncatedSnapcompactFrames,
	isValidSessionHeader,
	normalizeAssistantMessage,
	parseSessionContent,
	probeSessionFile,
	readSessionHeaderId,
	readsRefreshing,
	repairTruncatedSnapcompactFrames,
	resolveBlobRefsInEntries,
	resolveBlobRefsInEntriesSync,
	resolveSessionReadOnlyImages,
	type SessionFileVisit,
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
} from "./session-loader";
import { generateId, lacksEntryId, SessionEntryMigration } from "./session-migrations";
// Registers the compaction-change, cold-mark and date/cwd reminder record indexes before any manager creates its
// indexes.
import "./cold-mark-changes";
import "./date-cwd-reminder";
import {
	type SessionEntryIndexHooks,
	type SessionEntryIndexKind,
	sessionEntryIndexKinds,
} from "./session-entry-indexes";
import { dropOldResumeRecord, holdsOldResumeRecord } from "./old-resume-records";
import { isOversizedEntry, keepStoredSize } from "./oversized-lines";
import { addEntryUsage, countedUsage, emptyUsageStatistics, entryUsage, taskUsageFrom } from "./session-usage";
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
import { SessionBodyLinesChangedError } from "./session-body";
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
	namesAnotherFile,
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
	SessionLockError,
	SessionStoreUnleasedError,
	SessionReadConflictError,
	SessionFileMissingError,
	sessionFileIdentity,
	type SessionStorage,
	type SessionStorageWriteOptions,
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
	withoutEntryPatches,
} from "./entry-patches";
import { applyToolResultPrunes, TOOL_RESULT_PRUNE_CUSTOM_TYPE } from "./tool-result-prunes";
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
	/** Settles once the background sends end; unset while a close makes them, and past `until`. */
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
	| { kind: "present"; size: number; fingerprint: string; identity?: string };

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

/** How long an `OMP_SESSION_EXCLUSIVE=1` stop waits to learn who holds the session before it ends the process without naming them. */
const EXCLUSIVE_STOP_HOLDER_LOOKUP_MS = 2000;

/** How often an open that waits on a session's file lease (see `#waitForOpenFileClaim`) tries to take it again. */
const OPEN_FILE_CLAIM_RETRY_MS = 100;
/** How often `/new` saves again what was recorded while it saved, before it gives up with {@link SessionStillWrittenError}. */
export const LEAVE_PASSES = 4;

/** A command did not leave the session: something recorded more each time the session was saved or its writes settled. */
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
	skip?: ReadonlySet<string>,
): Promise<void> {
	return trackArtifactCopy(
		destinationSessionFile,
		copyArtifactsInto(sourceSessionFile, destinationSessionFile, storage, skip),
	);
}

async function copyArtifactsInto(
	sourceSessionFile: string,
	destinationSessionFile: string,
	storage: SessionStorage,
	skip: ReadonlySet<string> | undefined,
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
			// The copy walks real paths, so compare skipped files by theirs.
			const skipped = skip?.size
				? new Set(await Promise.all(Array.from(skip, file => fs.promises.realpath(file).catch(() => file))))
				: undefined;
			// Create the destination first and merge into it: Bun's `cp` fails with
			// EEXIST when another writer (the moved session's artifact manager,
			// `local://`) creates the directory while the copy is starting.
			await fs.promises.mkdir(destinationArtifactsDir, { recursive: true });
			await fs.promises.cp(sourceArtifactsDir, destinationArtifactsDir, {
				recursive: true,
				force: false,
				errorOnExist: false,
				...(skipped && { filter: (source: string) => !skipped.has(source) }),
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

/** Complete incomplete assistant messages in loaded history; returns how many were repaired. */
function normalizeLoadedMessages(entries: SessionEntry[]): number {
	let repaired = 0;
	for (const entry of entries) {
		if (entry.type === "message" && entry.message.role === "assistant" && normalizeAssistantMessage(entry.message)) {
			repaired++;
		}
	}
	return repaired;
}

/** Report the assistant messages a load completed the usage of. */
function warnRepairedMessages(count: number): void {
	if (count > 0) logger.warn("Loaded assistant messages with missing usage or model", { count });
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
		case "model_preset":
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
 * re-creates under a new id.
 */
function isLeftOutOfBranchCopy(entry: SessionEntry): boolean {
	return entry.type === "label";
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

/** A session's mode and whether it records a model, as its model context reads them. */
export interface SessionModeFacts {
	readonly mode: string;
	readonly modeData: Record<string, unknown> | undefined;
	readonly hasModel: boolean;
}

/** The model changes of one branch view, as far as it was read. */
interface ModelChangeScan {
	/** {@link SessionManager.changeCount} at the last read. */
	changes: number;
	scanned: number;
	/** Oldest first, and where each lies on the branch. */
	readonly entries: ModelChangeEntry[];
	readonly positions: number[];
}

/** The credential pins of one branch view, as far as it was read. */
interface CredentialPinScan {
	/** {@link SessionManager.editRevision} at the read: an entry edited in place since is read again. */
	readonly editRevision: number;
	scanned: number;
	/** {@link SessionManager.getCredentialPins}. */
	readonly pins: Map<string, { hash: string; lastUsedAt: number }>;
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

// A batch can relink entries shared by more than one index.
let entryLinkEpoch = 0;

/**
 * The id of the newest entry of `path` that a copy keeps, `undefined` when there is none. A copy of the path
 * ({@link SessionManager.createBranchedSession}) re-creates every label under a new id
 * ({@link isLeftOutOfBranchCopy}), so a record or event that names where a branch stands for a copy to find names
 * this entry.
 */
export function newestCopiedEntryId(path: readonly SessionEntry[]): string | undefined {
	return path.findLast(entry => !isLeftOutOfBranchCopy(entry))?.id;
}

/** Log slots and id slots an empty {@link SessionEntryIndex} starts with. */
const MIN_INDEX_SLOTS = 16;

/**
 * `old`, an open-addressed table of (32-bit hash, value) slot pairs with 0 for an empty value, at twice its capacity:
 * each pair moved to the first free slot from its hash.
 */
function grownHashSlots(old: Uint32Array): Uint32Array<ArrayBuffer> {
	const slots = new Uint32Array(old.length * 2);
	const mask = slots.length / 2 - 1;
	for (let from = 0; from < old.length; from += 2) {
		if (old[from + 1] === 0) continue;
		let at = old[from]! & mask;
		while (slots[2 * at + 1] !== 0) at = (at + 1) & mask;
		slots[2 * at] = old[from]!;
		slots[2 * at + 1] = old[from + 1]!;
	}
	return slots;
}

/**
 * {@link BranchFacts.positions} of a memo's branch: for each id, at the log index the entry index first gave it, the
 * position on the branch plus one, 0 for an id off the branch. A lookup finds that log index in the entry index's id
 * table ({@link SessionEntryIndex}), which answers every id exactly, strings and ids that are not strings alike, so
 * the positions keep 4 bytes for each entry the index holds and no id of their own. They grow with the log as appends
 * at the leaf extend the branch. Every entry of a branch is in the index before its position is set: the walk from the
 * leaf reaches entries through the index, and an append inserts its entry first. The log indices hold while the
 * memo does: only {@link SessionEntryIndex.clear} renumbers them, and it drops the memo.
 */
class BranchPositionArray implements BranchPositions {
	readonly #firstIndexOf: (id: unknown) => number;
	#positions: Uint32Array;

	constructor(firstIndexOf: (id: unknown) => number, logLength: number) {
		this.#firstIndexOf = firstIndexOf;
		this.#positions = new Uint32Array(Math.max(logLength, MIN_INDEX_SLOTS));
	}

	get(id: string): number | undefined {
		const at = this.#firstIndexOf(id);
		// A log index past the array, of an entry inserted off the branch since it was built, reads undefined.
		const position = at === -1 ? undefined : this.#positions[at];
		return position ? position - 1 : undefined;
	}

	set(id: string, position: number): void {
		const at = this.#firstIndexOf(id);
		if (at === -1) return;
		if (at >= this.#positions.length) {
			const grown = new Uint32Array(Math.max(at + 1, this.#positions.length * 2));
			grown.set(this.#positions);
			this.#positions = grown;
		}
		this.#positions[at] = position + 1;
	}
}

/**
 * The active branch as {@link SessionEntryIndex} keeps it, with the positions its readers would otherwise scan for
 * ({@link BranchFacts}), built with the branch and extended with it on an append at the leaf.
 */
interface BranchMemo extends BranchFacts {
	leaf: string | null | undefined;
	generation: number;
	/** The {@link entryLinkEpoch} at which the links along `branch` were last known to hold. */
	linkEpoch: number;
	readonly branch: SessionEntry[];
	readonly compactions: number[];
	readonly positions: BranchPositionArray;
	readonly newestKept: Record<KeptWholeKind, number>;
	newestReset: number;
	notes: readonly number[];
	readonly requests: number[];
	/**
	 * Position in `branch` of its deepest fork, -1 for none, undefined until a scan finds it again. A fork stays one:
	 * the index only ever adds siblings and user turns.
	 */
	fork: number | undefined;
	/** `branch` with its model-only edits applied ({@link SessionEntryIndex.modelBranchView}). */
	model?: {
		readonly revision: number;
		readonly appliedCut: object | undefined;
		scanned: number;
		projected?: SessionEntry[];
	};
	/** The part of `branch` from a cut on ({@link SessionEntryIndex.branchViewFrom}), and what it was taken at. */
	fromCut?: {
		readonly start: number;
		readonly compactions: ReadCompactions["distinct"];
		readonly revision: number;
		readonly view: SessionEntry[];
	};
}

/** The facts of {@link BranchMemo} found by a walk over `branch`, its positions set in `positions`, which hold none. */
function branchFactsOf(
	branch: readonly SessionEntry[],
	positions: BranchPositionArray,
): Pick<BranchMemo, "compactions" | "positions" | "newestKept" | "newestReset" | "notes" | "requests"> {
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

/** Fresh entry indexes that note the entries of `entries` in slices: `next` is the first entry they have not noted. */
type EntryRenote = { indexes: EntryIndexes; entries: readonly SessionEntry[]; next: number };

function freshEntryIndexes(entries: readonly SessionEntry[]): EntryIndexes {
	return new Map(sessionEntryIndexKinds().map(kind => [kind, kind.create(entries)]));
}

function noteEntry(indexes: EntryIndexes, entry: SessionEntry, position: number): void {
	for (const index of indexes.values()) index.note(entry, position);
}

function noteChanged(indexes: EntryIndexes, changed: Iterable<SessionEntry>): void {
	for (const entry of changed) for (const index of indexes.values()) index.changed?.(entry);
}

/** What the cut applied under `rules` keeps to compare with the rules a later build finds ({@link ColdRules}). */
function appliedCutOf(rules: ColdRules): { cut: number; firstReadCompaction: number; displayFrom: number | undefined } {
	return { cut: rules.cut, firstReadCompaction: rules.firstReadCompaction, displayFrom: rules.displayFrom };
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
 * the main thread's read-only view of a worker-homed session's entries.
 *
 * Ids and children live in typed storage over an insertion log, not in Maps: a long resumed session holds one log
 * slot, one id slot and two link slots per entry. An id's first log index keys its children; a later insert under the
 * same id replaces the entry the id gives, as a Map's `set` did.
 */
export class SessionEntryIndex implements SessionEntryLookup {
	/** Each inserted entry in insertion order, one inserted again under an id it already had too. */
	#log: SessionEntry[] = [];
	/**
	 * The first log index of each string id: an open-addressed table whose slot `i` holds the id's 32-bit hash at
	 * `2 * i` and the log index plus one at `2 * i + 1`, 0 for an empty slot, doubled past three quarters full. A slot
	 * whose hash matches answers only when the entry at its log index has the asked id: an entry's id never changes.
	 */
	#idSlots = new Uint32Array(MIN_INDEX_SLOTS * 2);
	#stringIds = 0;
	/** The first log index of each id that is not a string, which a journal's unchecked fields can hold. */
	#otherIds: Map<unknown, number> | undefined;
	/** The newest entry of each id inserted more than once. */
	#latest: Map<unknown, SessionEntry> | undefined;
	/** At the first log index of an id: the log index plus one of the newest child of that id, 0 for none. */
	#newestChild = new Uint32Array(MIN_INDEX_SLOTS);
	/** At a child's log index: the log index plus one of the next older child of the same parent id, 0 for none. */
	#olderSibling = new Uint32Array(MIN_INDEX_SLOTS);
	/** The log index plus one of the newest entry whose parent is null, 0 for none. */
	#newestRoot = 0;
	/**
	 * By parent id: the log index plus one of the newest child whose parent no entry had when it was inserted (an
	 * out-of-order journal). The parent's first insert takes the children over.
	 */
	#waiting: Map<unknown, number> | undefined;
	/** Each origin's copies ({@link SessionManager.appendEntryCopies}), by its id. */
	#copies = new Map<string, SessionEntry[]>();
	#labels = new Map<string, string>();
	#leaf: string | null = null;
	#usage = emptyUsageStatistics();
	/**
	 * The origins (`copyOf ?? id`) whose usage {@link #usage} counted ({@link addEntryUsage}), kept from the first entry
	 * that is not alone in its origin on: one with `copyOf`, an id inserted before, or an id that is not a string, which
	 * can print as another. Undefined until then: each entry is then the only one of its origin and counts.
	 */
	#usageOrigins: Record<string, true> | undefined;
	/** The log index the record of origins starts at; each entry before it is alone in its origin, its own id. */
	#usageRecordFrom = 0;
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
	/** Own assistant prompt-cache counters on `branch` since the latest compaction or reset boundary. */
	#assistantCacheMemo:
		| { branch: readonly SessionEntry[]; scanned: number; input: number; cacheRead: number; cacheWrite: number }
		| undefined;

	clear(): void {
		this.#log = [];
		this.#idSlots = new Uint32Array(MIN_INDEX_SLOTS * 2);
		this.#stringIds = 0;
		this.#otherIds = undefined;
		this.#latest = undefined;
		this.#newestChild = new Uint32Array(MIN_INDEX_SLOTS);
		this.#olderSibling = new Uint32Array(MIN_INDEX_SLOTS);
		this.#newestRoot = 0;
		this.#waiting = undefined;
		this.#copies.clear();
		this.#withUserTurn.clear();
		this.#labels.clear();
		this.#leaf = null;
		this.#usage = emptyUsageStatistics();
		this.#usageOrigins = undefined;
		this.#usageRecordFrom = 0;
		this.#generation++;
		this.#branchCache = undefined;
		this.#assistantCacheMemo = undefined;
	}

	/** Index `entries` afresh; `each` is called with each entry and its position as the pass inserts it. */
	rebuild(entries: readonly SessionEntry[], each?: (entry: SessionEntry, position: number) => void): void {
		this.clear();
		// Sized for every entry up front: the pass below grows no typed storage.
		let capacity = MIN_INDEX_SLOTS;
		while (entries.length * 4 > capacity * 3) capacity *= 2;
		this.#idSlots = new Uint32Array(capacity * 2);
		this.#reserveLinks(entries.length);
		for (let position = 0; position < entries.length; position++) {
			const entry = entries[position]!;
			this.insert(entry);
			each?.(entry, position);
		}
		this.settleLeaf(entries);
	}

	/**
	 * Finish inserting `entries`, all of them, one by one: a captured late-usage
	 * leaf can dangle after its target was rolled back or rewritten away.
	 */
	settleLeaf(entries: readonly SessionEntry[]): void {
		if (this.#leaf !== null && !this.has(this.#leaf)) this.setLeaf(lastSelfSelectedLeafId(entries));
	}

	insert(entry: SessionEntry): void {
		const previousLeaf = this.#leaf;
		// Late usage is physically last but replays to the active leaf captured at append time.
		const nextLeaf = sessionEntryLeafId(entry);
		const cache = this.#branchCache;
		const current =
			cache !== undefined &&
			cache.generation === this.#generation &&
			cache.leaf === previousLeaf &&
			!this.has(entry.id);
		// The links are read before the entry is indexed: it can be the parent the branch's first entry lacks.
		const extended =
			current &&
			nextLeaf === entry.id &&
			!!entry.parentId &&
			entry.parentId === previousLeaf &&
			this.#branchLinksHold(cache);
		const at = this.#log.push(entry) - 1;
		if (at >= this.#olderSibling.length) this.#reserveLinks(this.#olderSibling.length * 2);
		const isNew = this.#claimId(entry.id, at) === -1;
		if (isNew) {
			const waiting = this.#waiting?.get(entry.id);
			if (waiting !== undefined) {
				this.#newestChild[at] = waiting;
				this.#waiting!.delete(entry.id);
			}
		} else (this.#latest ??= new Map<unknown, SessionEntry>()).set(entry.id, entry);
		const { copyOf } = entry;
		if (copyOf !== undefined) {
			const copies = this.#copies.get(copyOf);
			if (copies) copies.push(entry);
			else this.#copies.set(copyOf, [entry]);
		}
		this.#leaf = nextLeaf;
		this.#generation++;
		if (extended) {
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

		const older = this.#linkChild(entry.parentId, at);
		// The only child until now gains a sibling: from here on a fork may count it.
		if (older !== 0 && this.#olderSibling[older - 1] === 0) {
			const only = this.#log[older - 1]!;
			if (this.#holdsUserTurn(only)) this.#withUserTurn.add(only.id);
		}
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

		this.#countUsage(entry, at, isNew);
	}

	has(id: string): boolean {
		return this.#firstIndexOf(id) !== -1;
	}

	get(id: string): SessionEntry | undefined {
		const latest = this.#latest?.get(id);
		if (latest !== undefined) return latest;
		const first = this.#firstIndexOf(id);
		return first === -1 ? undefined : this.#log[first];
	}

	/** How many distinct ids the index holds. */
	get size(): number {
		return this.#stringIds + (this.#otherIds?.size ?? 0);
	}

	/**
	 * The live id lookup: this index, read-only for callers (lookups + `generateId` collision checks); entries come in
	 * through `insert`/`rebuild` only.
	 */
	entriesById(): SessionEntryLookup {
		return this;
	}

	/** The first log index of `id`, -1 for an id no entry has. */
	#firstIndexOf(id: unknown): number {
		if (typeof id !== "string") return this.#otherIds?.get(id) ?? -1;
		const slots = this.#idSlots;
		const mask = slots.length / 2 - 1;
		const hash = Bun.hash.xxHash32(id);
		for (let at = hash & mask; slots[2 * at + 1] !== 0; at = (at + 1) & mask) {
			if (slots[2 * at] !== hash) continue;
			const first = slots[2 * at + 1]! - 1;
			if (this.#log[first]!.id === id) return first;
		}
		return -1;
	}

	/** The first log index of `id`; for an id no entry had, -1, and `at` becomes its first log index. */
	#claimId(id: unknown, at: number): number {
		if (typeof id !== "string") {
			const others = (this.#otherIds ??= new Map<unknown, number>());
			const first = others.get(id);
			if (first !== undefined) return first;
			others.set(id, at);
			return -1;
		}
		const slots = this.#idSlots;
		const mask = slots.length / 2 - 1;
		const hash = Bun.hash.xxHash32(id);
		let slot = hash & mask;
		for (; slots[2 * slot + 1] !== 0; slot = (slot + 1) & mask) {
			if (slots[2 * slot] !== hash) continue;
			const first = slots[2 * slot + 1]! - 1;
			if (this.#log[first]!.id === id) return first;
		}
		slots[2 * slot] = hash;
		slots[2 * slot + 1] = at + 1;
		if (++this.#stringIds * 8 > slots.length * 3) this.#idSlots = grownHashSlots(slots);
		return -1;
	}

	/** Grow the link storage to hold `count` log slots. */
	#reserveLinks(count: number): void {
		if (count <= this.#olderSibling.length) return;
		const newestChild = new Uint32Array(count);
		newestChild.set(this.#newestChild);
		this.#newestChild = newestChild;
		const olderSibling = new Uint32Array(count);
		olderSibling.set(this.#olderSibling);
		this.#olderSibling = olderSibling;
	}

	/**
	 * Link the entry at log index `at` as the newest child of `parentId`. Returns the log index plus one of the child
	 * that was the newest before, 0 for none.
	 */
	#linkChild(parentId: unknown, at: number): number {
		let older: number;
		if (parentId === null) {
			older = this.#newestRoot;
			this.#newestRoot = at + 1;
		} else {
			const parent = this.#firstIndexOf(parentId);
			if (parent !== -1) {
				older = this.#newestChild[parent]!;
				this.#newestChild[parent] = at + 1;
			} else {
				const waiting = (this.#waiting ??= new Map<unknown, number>());
				older = waiting.get(parentId) ?? 0;
				waiting.set(parentId, at + 1);
			}
		}
		this.#olderSibling[at] = older;
		return older;
	}

	/** The log index plus one of the newest child of `parentId`, 0 for none. */
	#newestChildOf(parentId: unknown): number {
		if (parentId === null) return this.#newestRoot;
		const parent = this.#firstIndexOf(parentId);
		return parent !== -1 ? this.#newestChild[parent]! : (this.#waiting?.get(parentId) ?? 0);
	}

	/** The children of `parentId` in insertion order. */
	#childrenOf(parentId: unknown): SessionEntry[] {
		const children: SessionEntry[] = [];
		for (let child = this.#newestChildOf(parentId); child !== 0; child = this.#olderSibling[child - 1]!) {
			children.push(this.#log[child - 1]!);
		}
		return children.reverse();
	}

	leafId(): string | null {
		return this.#leaf;
	}

	leafEntry(): SessionEntry | undefined {
		return this.#leaf ? this.get(this.#leaf) : undefined;
	}

	setLeaf(id: string | null): void {
		if (this.#leaf === id) return;
		this.#leaf = id;
		this.#generation++;
		this.#branchCache = undefined;
	}

	/**
	 * Drop the branch memo: the next read walks the branch again, and a view
	 * already handed out no longer grows. For an insert whose leaf move may be
	 * undone right after, and for in-place entry edits, which can change what
	 * the memo and the counters scanned from it were built from.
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
		for (let steps = this.size; cursor && steps > 0; steps--) {
			if (this.#hasSibling(cursor)) {
				if (this.#withUserTurn.has(cursor.id)) break;
				this.#withUserTurn.add(cursor.id);
			} else if (cursor !== entry && isUserRequestEntry(cursor)) break;
			const parent: SessionEntry | undefined = cursor.parentId === null ? undefined : this.get(cursor.parentId);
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
		const newest = this.#newestChildOf(entry.parentId);
		return newest !== 0 && this.#olderSibling[newest - 1] !== 0;
	}

	/**
	 * Whether `entry`'s subtree, itself included, holds a user turn: found down its line of only children, at a user
	 * turn, at a fork (whose branches {@link #withUserTurn} answers for) or at the line's end.
	 */
	#holdsUserTurn(entry: SessionEntry): boolean {
		let cursor = entry;
		for (let steps = this.size; steps > 0; steps--) {
			if (isUserRequestEntry(cursor)) return true;
			const newest = this.#newestChildOf(cursor.id);
			if (newest === 0) return false;
			if (this.#olderSibling[newest - 1] !== 0) {
				for (let child = newest; child !== 0; child = this.#olderSibling[child - 1]!) {
					if (this.#withUserTurn.has(this.#log[child - 1]!.id)) return true;
				}
				return false;
			}
			cursor = this.#log[newest - 1]!;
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
		return this.#memo().compactions.length;
	}

	/** The newest compaction entry on the active branch, or null. */
	latestCompaction(): CompactionEntry | null {
		const { branch, compactions } = this.#memo();
		const at = compactions.at(-1);
		return at === undefined ? null : (branch[at] as CompactionEntry);
	}

	/**
	 * Prompt-cache token counters for this session's own assistant turns on the
	 * active branch since the latest compaction or reset boundary. Excludes
	 * auxiliary `model_usage` calls, subagent `task` rollups, and pre-compaction
	 * or off-branch history so `cache_hit` reflects current agent cache health.
	 */
	assistantCacheUsage(): AssistantCacheStatistics {
		const { branch, compactions, newestReset } = this.#memo();
		let memo = this.#assistantCacheMemo;
		if (memo?.branch !== branch) {
			// The counters restart at each compaction and reset boundary, so the walk starts at the newest one: the replies
			// before it are mostly cold, and their usage lies in the store.
			const scanned = Math.max(compactions.at(-1) ?? 0, newestReset, 0);
			memo = this.#assistantCacheMemo = { branch, scanned, input: 0, cacheRead: 0, cacheWrite: 0 };
		}
		for (; memo.scanned < branch.length; memo.scanned++) {
			const entry = branch[memo.scanned]!;
			if (entry.type === "compaction" || entry.type === "reset_boundary") {
				memo.input = 0;
				memo.cacheRead = 0;
				memo.cacheWrite = 0;
				continue;
			}
			if (entry.type === "message" && entry.message.role === "assistant" && entry.message.usage) {
				memo.input += entry.message.usage.input;
				memo.cacheRead += entry.message.usage.cacheRead;
				memo.cacheWrite += entry.message.usage.cacheWrite;
			}
		}
		return { input: memo.input, cacheRead: memo.cacheRead, cacheWrite: memo.cacheWrite };
	}

	/** What the cold policy and the cut search read of the active branch ({@link BranchFacts}). */
	branchFacts(): BranchFacts {
		return this.#memo();
	}

	/**
	 * Position on the active branch of the first entry a change of `changed` reached, the branch's length for none. An
	 * entry and its copies can hold one message object, so a change inside it reaches each, on the branch or off it.
	 */
	firstReached(changed: readonly SessionEntry[]): number {
		const { branch, positions } = this.#memo();
		let first = branch.length;
		const take = (entry: SessionEntry | undefined): void => {
			if (!entry) return;
			const position = positions.get(entry.id);
			if (position !== undefined && position < first && branch[position] === entry) first = position;
		};
		for (const entry of changed) {
			const origin = entry.copyOf ?? entry.id;
			take(this.get(origin));
			const copies = this.#copies.get(origin);
			if (copies) for (const copy of copies) take(copy);
		}
		return first;
	}

	/**
	 * The branches at the parent of `entry` that make it a fork: its own and each sibling whose subtree holds a user
	 * turn; undefined for fewer than two.
	 */
	#forkBranches(entry: SessionEntry): SessionEntry[] | undefined {
		const newest = this.#newestChildOf(entry.parentId);
		if (newest === 0 || this.#olderSibling[newest - 1] === 0) return undefined;
		const branches = this.#childrenOf(entry.parentId).filter(
			sibling => sibling === entry || this.#withUserTurn.has(sibling.id),
		);
		return branches.length < 2 ? undefined : branches;
	}

	/** Position in `path` of its deepest fork ({@link #forkBranches}), -1 for none. */
	#deepestFork(path: readonly SessionEntry[]): number {
		for (let index = path.length - 1; index >= 0; index--) if (this.#forkBranches(path[index]!)) return index;
		return -1;
	}

	#computeTreePosition(): SessionTreePosition | undefined {
		const memo = this.#memo();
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
			const newest = this.#newestChildOf(cursor);
			const next =
				newest === 0
					? undefined
					: this.#olderSibling[newest - 1] === 0
						? this.#log[newest - 1]
						: this.#childrenOf(cursor)
								.filter(child => this.#withUserTurn.has(child.id))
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
		return this.#childrenOf(parentId);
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

	/**
	 * Count the usage of `entries`, every one of this index in file order, again after a change in place: of two that
	 * share an id or an origin the first counts, as {@link insert} counted them. The prompt-cache counters count again
	 * at their next read.
	 */
	recountUsage(entries: readonly SessionEntry[]): void {
		this.#usage = emptyUsageStatistics();
		this.#assistantCacheMemo = undefined;
		// With no record kept, no two entries inserted shared an origin; an edit in place can give two one (`copyOf`).
		if (this.#usageOrigins === undefined && !entries.some(entry => entry.copyOf !== undefined)) {
			for (const entry of entries) addEntryUsage(this.#usage, entry);
			return;
		}
		const origins: Record<string, true> = {};
		this.#usageOrigins = origins;
		this.#usageRecordFrom = 0;
		for (const entry of entries) addEntryUsage(this.#usage, entry, origins);
	}

	/** Add the usage of `entry`, inserted at log index `at`, to the totals: of entries of one origin the first counts. */
	#countUsage(entry: SessionEntry, at: number, isNew: boolean): void {
		let origins = this.#usageOrigins;
		if (origins === undefined) {
			if (isNew && entry.copyOf === undefined && typeof entry.id === "string") {
				addEntryUsage(this.#usage, entry);
				return;
			}
			origins = this.#usageOrigins = {};
			this.#usageRecordFrom = at;
		}
		if (this.#usageRecordFrom > 0 && entryUsage(entry)) {
			// An origin counted before the record: the entry of that id, alone in its origin, had usage.
			const origin = String(entry.copyOf ?? entry.id);
			const first = Object.hasOwn(origins, origin) ? -1 : this.#firstIndexOf(origin);
			if (first !== -1 && first < this.#usageRecordFrom && entryUsage(this.#log[first]!)) {
				setOwnField(origins, origin, true);
			}
		}
		addEntryUsage(this.#usage, entry, origins);
	}

	pathTo(id: string | null | undefined = this.#leaf): SessionEntry[] {
		// The memoized default-leaf branch stays private — callers may
		// sort/reverse/splice the result (the return type is SessionEntry[]),
		// so hand out a copy. Explicit fromId walks (rare) bypass the cache.
		if (id === undefined || id === this.#leaf) return this.branchView().slice();
		return this.#walk(id);
	}

	/** Assistant reply ending the turn at `leafId`, skipping any later side-channel entries. */
	predictionTurnId(leafId: string): string | undefined {
		const leaf = this.get(leafId);
		if (leaf?.type === "message" && leaf.message.role === "assistant") return leaf.id;
		const branch = leafId === this.#leaf ? this.branchView() : this.#walk(leafId);
		return branch.findLast(entry => entry.type === "message" && entry.message.role === "assistant")?.id;
	}

	/** The memoized active-leaf branch, without copying. Callers MUST NOT mutate it. */
	branchView(): readonly SessionEntry[] {
		return this.#memo().branch;
	}

	/**
	 * {@link branchView} from `start`, the cut `compactions` give on it, to the leaf. The same array while the branch
	 * view, `start`, `compactions` and `revision` (the entries' body revision) hold; an insert that extends the branch
	 * view grows it at its end in the same step, so a holder sees what a holder of `branchView()` sees. A change of any
	 * of them gives a new array, and an array handed out changes only by that growth. Read-only for callers, as
	 * `branchView()`'s.
	 */
	branchViewFrom(start: number, compactions: ReadCompactions, revision: number): readonly SessionEntry[] {
		const memo = this.#memo();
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

	#branchLinksHold(memo: BranchMemo): boolean {
		if (memo.linkEpoch === entryLinkEpoch) return true;
		const { branch } = memo;
		for (let index = branch.length - 1; index > 0; index--) {
			const parentId = branch[index]!.parentId;
			if (!parentId || this.get(parentId) !== branch[index - 1]) return false;
		}
		const parentId = branch[0]?.parentId;
		// The walk stops at a missing parent or a cycle, but must follow a newly reachable parent.
		if (parentId && this.has(parentId) && memo.positions.get(parentId) === undefined) return false;
		memo.linkEpoch = entryLinkEpoch;
		return true;
	}

	/** The branch memo, built by one walk from the leaf when the last one no longer holds. */
	#memo(): BranchMemo {
		let memo = this.#branchCache;
		if (memo === undefined || memo.generation !== this.#generation || !this.#branchLinksHold(memo)) {
			const leaf = this.#leaf ? this.get(this.#leaf) : undefined;
			const branch = leaf ? branchPath(leaf, this) : [];
			let fork = -1;
			for (let index = branch.length - 1; index >= 0 && fork === -1; index--) {
				if (this.#forkBranches(branch[index]!)) fork = index;
			}
			memo = this.#branchCache = {
				leaf: this.#leaf,
				generation: this.#generation,
				linkEpoch: entryLinkEpoch,
				branch,
				...branchFactsOf(branch, new BranchPositionArray(id => this.#firstIndexOf(id), this.#log.length)),
				fork,
			};
		}
		return memo;
	}

	/**
	 * Find the branch facts again over the same branch, after held entries changed in place in a way that can change
	 * an input of theirs ({@link recheckBranchFacts}, or a change no announcement names).
	 */
	refreshBranchFacts(): void {
		const memo = this.#branchCache;
		if (memo !== undefined && memo.generation === this.#generation) {
			const positions = new BranchPositionArray(id => this.#firstIndexOf(id), this.#log.length);
			this.#branchCache = { ...memo, ...branchFactsOf(memo.branch, positions) };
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

	/**
	 * Active branch with its model-only edits applied; ordinary appends extend the cached projection. `appliedCut` is
	 * the cut that last moved entries to and from the cold store: the projection holds the edited copies of the entries
	 * that were in memory when it was made, so after another cut it is made again.
	 */
	modelBranchView(revision: number, appliedCut: object | undefined): readonly SessionEntry[] {
		const cache = this.#memo();
		const branch = cache.branch;
		let memo = cache.model;
		if (!memo || memo.revision !== revision || memo.appliedCut !== appliedCut) {
			cache.model = memo = { revision, appliedCut, scanned: 0 };
		}
		let needsProjection = false;
		for (let i = memo.scanned; i < branch.length; i++) {
			const entry = branch[i];
			memo.projected?.push(entry);
			if (isShakeRecord(entry)) needsProjection = true;
		}
		if (needsProjection) memo.projected = projectShakeBranch(memo.projected ?? branch);
		memo.scanned = branch.length;
		return memo.projected ?? branch;
	}

	#walk(leaf: string | null): SessionEntry[] {
		// Per-path visited set (in branchPath): a corrupt cyclic parentId chain must stop at
		// the FIRST repeated id (a bare depth cap of `size` still duplicates
		// entries when unrelated entries inflate the index — e.g. a self-cycle
		// plus one unrelated entry yields [entry, entry]).
		const cursor = leaf ? this.get(leaf) : undefined;
		return cursor ? branchPath(cursor, this) : [];
	}

	tree(entries: readonly SessionEntry[], entryOf?: (entry: SessionEntry) => SessionEntry): SessionTreeNode[] {
		const nodes = new Map<string, SessionTreeNode>();
		const roots: SessionTreeNode[] = [];

		for (const entry of entries) {
			nodes.set(entry.id, {
				entry: entryOf ? entryOf(entry) : entry,
				children: [],
				label: this.#labels.get(entry.id),
			});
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
	| "getModelBranch"
	| "getHeader"
	| "getEntries"
	| "getTree"
	| "getUsageStatistics"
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
	expectedIdentity: string | undefined;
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
	/** Ids of the entries whose line on disk holds {@link TRANSCRIPT_READ_CAP} bytes or more. */
	oversizedLines: ReadonlySet<string>;
	/** The store the cold ones among `entries` were written to; shared with the manager that captured them. */
	coldStore: ColdEntryStore | undefined;
	/** The model the cut was last computed for, which the agent's context was built for. */
	coldCutModel: Model | undefined;
	/** The in-place changes of `entries`, which this snapshot shares with the manager that captured it. */
	entryChanges: EntryChanges;
	/** Entries of `entries` that wait to be announced until they are stored (see `#pendingDurabilityNotifications`). */
	unannounced: readonly SessionEntry[];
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
	/** Whether new records go into compressed memory. */
	storeInMemory: boolean;
	/** Where new records go, or `null` before any entries need a store. */
	storeBacking: ColdStoreBacking | null;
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
	/** Assistant messages whose missing usage or model was filled in. */
	repairedMessages: number;
	/** Ids of the entries whose line, as read, holds {@link TRANSCRIPT_READ_CAP} bytes or more. */
	oversizedLines: Set<string>;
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
	/** A single journal record needs no atomic file replacement. */
	appendOnly: boolean;
	collecting: boolean;
	entryIds: Set<string>;
	deferredNotifications: SessionEntry[];
	preBatchLeafId: string | null;
	externalLeafChanged: boolean;
	externalLeafId: string | null;
	/** The title set while an append-only batch was open: its append leaves the title slot as it was. */
	titleHeld?: boolean;
}

/**
 * The state a full-file body was serialized from, cheap to compare against
 * the live state. Entries change only by append, array replacement (which
 * bumps the entries generation), or an in-place update announced through
 * `notifyBodyMutated()` (also called by `rewriteEntries()`) or `patchEntries()`
 * (which bump the revision); the title slot and header are small and compared by
 * value.
 */
interface SessionBodyStamp {
	generation: number;
	entryCount: number;
	revision: number;
	/** Serialized title slot and header lines. */
	prefix: string;
	/**
	 * Each entry's {@link storedRecordDigest} as the last pass over the body wrote its line: the bases a publish of the
	 * body records ({@link SessionManager.#storedBases}), then drops.
	 */
	digests?: Map<SessionEntry, bigint>;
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

/** Entries another writer added to the session file, and where they sit in it (see `#foreignEntryScan`). */
interface ForeignEntries {
	foreign: SessionEntry[];
	at: number;
	/** How many of this manager's entries, in order from the first, the file holds before them. */
	shared: number;
	extendsFrontier: boolean;
	/** For a copy that only appends ({@link SessionManager.#appendsOnly}): the ids of its entries the file holds. */
	held?: ReadonlySet<string>;
	/**
	 * Entries both writers hold whose stored record is no longer the one this manager last read or wrote
	 * ({@link SessionManager.#storedBases}): the record the file holds now, and its digest.
	 */
	changed?: Array<{ entry: SessionEntry; stored: SessionEntry; digest: bigint }>;
}

/** This manager's patch records that hold patches, by record id in record order, and the ids of their targets. */
interface HeldPatchRecords {
	records: Map<string, readonly EntryPatch[]>;
	targets: Set<string>;
}

/**
 * The digest of a session record's line, newline aside, as an append or a whole write writes it; a record a read
 * parsed digests the text `JSON.stringify` gives it ({@link readRecordDigest}), which is that line for any line this
 * code wrote.
 */
function storedRecordDigest(line: string): bigint {
	return Bun.hash.wyhash(line);
}

/**
 * Levels past which a record is not compared with its base: `JSON.stringify` takes most of a second at 30,000 levels
 * and throws at 40,000 after about two, and the walks that take another writer's value recurse.
 */
const COMPARED_RECORD_LEVELS = 1_000;

/**
 * The {@link storedRecordDigest} of `record`, a record a read parsed, by the `JSON.stringify` text of it; `undefined`
 * for one nested past {@link COMPARED_RECORD_LEVELS} levels, which gets no base and is not compared.
 */
function readRecordDigest(record: FileEntry): bigint | undefined {
	if (nestsDeeperThan(record, COMPARED_RECORD_LEVELS)) return undefined;
	return storedRecordDigest(JSON.stringify(record));
}

/** A marker the store writes in place of a held secret ({@link SessionStoreMask}), kept by a split. */
const STORE_MARKER_SPLIT = /(\[REDACTED:[^[\]]*\])/;
const STORE_MARKER = /\[REDACTED:[^[\]]*\]/g;

/** Whether `a` and `b`, two parsed session records or parts of them, are the same JSON value. */
function sameStoredValue(a: unknown, b: unknown): boolean {
	if (a === b) return true;
	if (Array.isArray(a))
		return Array.isArray(b) && a.length === b.length && a.every((item, i) => sameStoredValue(item, b[i]));
	if (!isRecord(a) || !isRecord(b)) return false;
	const keys = Object.keys(a);
	return (
		keys.length === Object.keys(b).length &&
		keys.every(key => Object.hasOwn(b, key) && sameStoredValue(a[key], b[key]))
	);
}

/** How many texts {@link markedValuesOf} asks the mask about for one stored string before it gives up on it. */
const MARKED_VALUE_TRIES = 1_000;

/**
 * The text `live` holds for each marker in `parts`, `live`'s stored string split by {@link STORE_MARKER_SPLIT} (text,
 * marker, text, ..., text): each a text `mask` turns into exactly its marker, with the texts between them as stored.
 * A text between two markers can also occur inside the secret before it, so each place it occurs is tried, up to
 * {@link MARKED_VALUE_TRIES} texts. `undefined` when no way lines up.
 */
function markedValuesOf(
	live: string,
	parts: readonly string[],
	mask: SessionStoreMask,
): Array<[marker: string, value: string]> | undefined {
	if (parts.length < 3 || !live.startsWith(parts[0]!)) return undefined;
	let tries = MARKED_VALUE_TRIES;
	const masksTo = (value: string, marker: string): boolean => {
		tries--;
		try {
			return mask.maskText(value) === marker;
		} catch {
			return false;
		}
	};
	/** Where the text of each marker lined up so far starts and ends, by the marker's index in `parts`. */
	const chosen: Array<{ index: number; at: number; end: number }> = [];
	let index = 1;
	let at = parts[0]!.length;
	let from = at + 1;
	for (;;) {
		const marker = parts[index]!;
		const next = parts[index + 1]!;
		/** The first place at or after `start` where the stored text after this marker occurs in `live`, else -1. */
		const nextAt = (start: number) => {
			const found = live.indexOf(next, start);
			return found >= start ? found : -1;
		};
		let end = -1;
		if (index + 2 >= parts.length) {
			// The last marker: its text runs to the stored text after it, which ends the string.
			const last = live.length - next.length;
			if (last > at && tries > 0 && live.endsWith(next) && masksTo(live.slice(at, last), marker)) {
				chosen.push({ index, at, end: last });
				return chosen.map((each): [marker: string, value: string] => [
					parts[each.index]!,
					live.slice(each.at, each.end),
				]);
			}
		} else {
			for (let candidate = nextAt(from); candidate !== -1 && tries > 0; candidate = nextAt(candidate + 1)) {
				if (masksTo(live.slice(at, candidate), marker)) {
					end = candidate;
					break;
				}
			}
			if (end !== -1) {
				chosen.push({ index, at, end });
				index += 2;
				at = end + next.length;
				from = at + 1;
				continue;
			}
		}
		// No text lines up for this marker after `from`: try the previous marker's next place.
		const previous = chosen.pop();
		if (previous === undefined || tries <= 0) return undefined;
		({ index, at } = previous);
		from = previous.end + 1;
	}
}

/**
 * Note in `into`, by marker, the text `live` holds where `stored`, its record as the store writes it with `mask`,
 * holds a marker: each text `mask` turns into exactly that marker ({@link markedValuesOf}). A marker found for two
 * texts maps to `undefined`. A string whose other parts do not line up with `live`'s gives nothing.
 */
function noteMarkedValues(
	live: unknown,
	stored: unknown,
	mask: SessionStoreMask,
	into: Map<string, string | undefined>,
) {
	if (typeof stored === "string") {
		if (typeof live !== "string" || live === stored || !stored.includes(MARKER_PREFIX)) return;
		const found = markedValuesOf(live, stored.split(STORE_MARKER_SPLIT), mask);
		for (const [marker, value] of found ?? []) {
			into.set(marker, into.has(marker) && into.get(marker) !== value ? undefined : value);
		}
		return;
	}
	if (Array.isArray(stored)) {
		if (!Array.isArray(live) || live.length !== stored.length) return;
		for (let i = 0; i < stored.length; i++) noteMarkedValues(live[i], stored[i], mask, into);
		return;
	}
	if (!isRecord(stored) || !isRecord(live)) return;
	for (const key of Object.keys(stored))
		if (Object.hasOwn(live, key)) noteMarkedValues(live[key], stored[key], mask, into);
}

/** Set `key` on `target` as an own data property: an assignment to a key named `__proto__` would set the prototype. */
function setOwn(target: Record<string, unknown>, key: string, value: unknown): void {
	Object.defineProperty(target, key, { value, writable: true, enumerable: true, configurable: true });
}

/** `value` with each marker `values` maps to a text put back as that text. */
function unmarked(value: unknown, values: ReadonlyMap<string, string | undefined>): unknown {
	if (values.size === 0) return value;
	if (typeof value === "string") {
		return value.includes(MARKER_PREFIX)
			? value.replace(STORE_MARKER, marker => values.get(marker) ?? marker)
			: value;
	}
	if (Array.isArray(value)) return value.map(item => unmarked(item, values));
	if (!isRecord(value)) return value;
	const out: Record<string, unknown> = {};
	for (const key of Object.keys(value)) setOwn(out, key, unmarked(value[key], values));
	return out;
}

/**
 * `restored`, a value taken with markers put back ({@link unmarked}), with each put-back text kept only where
 * `masked`, `restored` as the store writes it, holds the text as taken (`plain`): elsewhere the store keeps the text
 * as it is (an id), and would write the secret itself, so the text stays as taken.
 */
function keepRestored(restored: unknown, plain: unknown, masked: unknown): unknown {
	if (restored === plain) return restored;
	if (typeof restored === "string") return masked === plain ? restored : plain;
	if (Array.isArray(restored) && Array.isArray(plain) && restored.length === plain.length) {
		const at = Array.isArray(masked) ? masked : [];
		return plain.map((item, i) => keepRestored(restored[i], item, at[i]));
	}
	if (!isRecord(restored) || !isRecord(plain)) return plain;
	const out: Record<string, unknown> = {};
	for (const key of Object.keys(plain)) {
		const at = isRecord(masked) && Object.hasOwn(masked, key) ? masked[key] : undefined;
		setOwn(out, key, Object.hasOwn(restored, key) ? keepRestored(restored[key], plain[key], at) : plain[key]);
	}
	return out;
}

/**
 * `live` with the other writer's stored value `theirs` taken where it is not `ours`, this manager's stored form of
 * `live`. A part both store alike stays `live`'s: the text a mask or a clip stored otherwise, and a field the store
 * omits (a widget kept only in memory). An object and an array of the same length are taken part by part; an array
 * whose length changed keeps `live`'s items at its start and its end that both store alike, and takes the items
 * between as stored; a field `ours` holds and `theirs` lacks goes. What is taken goes through `restore`. New objects
 * and arrays, never `live`'s own.
 */
function takeStoredValue(live: unknown, ours: unknown, theirs: unknown, restore: (value: unknown) => unknown): unknown {
	if (sameStoredValue(ours, theirs)) return live;
	if (Array.isArray(live) && Array.isArray(ours) && Array.isArray(theirs)) {
		if (live.length !== ours.length) return restore(theirs);
		if (ours.length === theirs.length)
			return live.map((item, i) => takeStoredValue(item, ours[i], theirs[i], restore));
		const shorter = Math.min(ours.length, theirs.length);
		let head = 0;
		while (head < shorter && sameStoredValue(ours[head], theirs[head])) head++;
		let tail = 0;
		while (tail < shorter - head && sameStoredValue(ours[ours.length - 1 - tail], theirs[theirs.length - 1 - tail])) {
			tail++;
		}
		return [
			...live.slice(0, head),
			...theirs.slice(head, theirs.length - tail).map(restore),
			...live.slice(live.length - tail),
		];
	}
	if (!isRecord(live) || !isRecord(ours) || !isRecord(theirs)) return restore(theirs);
	const out: Record<string, unknown> = {};
	for (const key of Object.keys(live))
		if (!Object.hasOwn(ours, key) || Object.hasOwn(theirs, key)) setOwn(out, key, live[key]);
	for (const key of Object.keys(theirs)) {
		setOwn(
			out,
			key,
			Object.hasOwn(ours, key) && Object.hasOwn(live, key)
				? takeStoredValue(live[key], ours[key], theirs[key], restore)
				: restore(theirs[key]),
		);
	}
	return out;
}

/** A copy of `record`, a stored session record, with each of `patches` that fits it set, as a reader replays them. */
function patchedCopy(record: SessionEntry, patches: readonly EntryPatch[]): SessionEntry {
	const copy = structuredCloneDeep(record);
	for (const patch of patches) if (entryAcceptsPatch(copy, patch)) setPatchedFields(copy, patch);
	return copy;
}

/**
 * `record`, a stored session record, as a load reads it: a copy with the truncated snapcompact frames the load
 * repairs repaired ({@link repairTruncatedSnapcompactFrames}), or `record` itself.
 */
function loadedForm<T extends FileEntry>(record: T): T {
	if (!holdsTruncatedSnapcompactFrames(record)) return record;
	const copy = structuredCloneDeep(record);
	repairTruncatedSnapcompactFrames(copy);
	return copy;
}

/**
 * {@link SessionManager.rewriteEntries} found entries this session changed in place that another writer changed too.
 * The other writer's value stands, in the journal and in the session; `entries` holds this session's refused edits,
 * by entry id, each as it was made, oldest first. `entryIds` names each entry once.
 */
export class SessionEntryEditConflictError extends Error {
	readonly entryIds: string[];
	constructor(
		readonly entries: ReadonlyMap<string, readonly SessionEntry[]>,
		options?: ErrorOptions,
	) {
		const entryIds = [...entries.keys()];
		super(
			`Another writer changed session entries this session edited in place; their values were kept and these edits were not saved: ${entryIds.join(", ")}`,
			options,
		);
		this.name = "SessionEntryEditConflictError";
		this.entryIds = entryIds;
	}
}

/**
 * Whether `entry` is a `title_change` record whose fields hold a title: a title that is not empty once its spaces and
 * control characters go (as {@link SessionManager.setSessionName} refuses one that is), a source that is one of the
 * two, and a time a date reads, as the title slot's reader takes them. Another writer's record can hold anything; one
 * that does not counts as no record.
 */
function isTitleRecord(entry: SessionEntry): entry is TitleChangeEntry {
	if (entry.type !== TITLE_CHANGE_ENTRY_TYPE) return false;
	const record = entry as Partial<Record<keyof TitleChangeEntry, unknown>>;
	return (
		typeof record.title === "string" &&
		/[^\s\u0000-\u001f\u007f-\u009f]/.test(record.title) &&
		(record.source === "user" || record.source === "auto") &&
		typeof record.timestamp === "string" &&
		record.timestamp.length <= 64 &&
		Number.isFinite(Date.parse(record.timestamp))
	);
}

/**
 * Whether `record` replaces a title from `source` set at `at` (epoch milliseconds): a user rename outranks a title
 * that is no user's, and between titles of one rank the newer stands. A held time no date reads is older than any.
 */
function outranksTitle(record: TitleChangeEntry, source: SessionTitleSource | undefined, at: number): boolean {
	const user = record.source === "user";
	if (user !== (source === "user")) return user;
	return !(Date.parse(record.timestamp) <= at);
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
	/** The file that holds the body, once a write put it there or a read-back found it ({@link SessionStorageStat.identity}). */
	identity?: string;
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
 * What a person can do about a held transcript, by the state its line reports, with each route named by what it
 * reads. The held entries are the part the store does NOT have, so every route that reads the store misses them: a
 * parent's `/dump all` builds a child's document from its stored transcript, and a parked or revived copy reads the
 * store too. The one route that reaches them reads this manager's journal: a retained `AgentSession` handle's
 * `exportToHtml()`. The closed session's own `/export` and `/dump` go when it closes. Whether the journal outlives
 * the hold is its owner's choice (`seal`'s `keepEntries`), so the line after a drop differs by it.
 */
const HELD_ACTIONS: Record<"open" | "published" | "dropped" | "dropped-kept" | "released", string> = {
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

/** The sentence a held transcript's line in state `reason` gives a person (see {@link HELD_ACTIONS}). */
function heldAction(reason: string): string {
	return Object.hasOwn(HELD_ACTIONS, reason) ? HELD_ACTIONS[reason as keyof typeof HELD_ACTIONS] : HELD_ACTIONS.open;
}

/** How a session's unsent entries end if the process ends first: `kept`, exit records are on ({@link keepUnsentAtExit}). */
const atExit = (kept: boolean): string => `${kept ? "are kept in an exit record" : "are lost"} if this process ends`;

/** What the line that counts every unsent session says: true of each, whatever sends its entries again. */
const unsentSummary = (kept: boolean): string =>
	`The entries are in memory, and ${atExit(kept)} before the store takes them. The line that ` +
	"names each session says what sends its entries again.";

/**
 * What a person can do about one live session whose entries the store has not accepted: `queued`, a write that lands
 * on its store sends them again (an outage's refusal, see {@link isSessionStoreOutage}); `writesAgain`, the session
 * is not sealed, so its own next write sends them, and the store queue's timer takes it in turn (see
 * {@link SessionManager.unsentEntriesReportMs}). A sealed session whose refusal is no outage has neither.
 */
function unsentAction(queued: boolean, writesAgain: boolean, kept: boolean): string {
	if (queued && writesAgain)
		return `The entries are in memory. They are sent again when a write to this store lands, when the session writes again, or when the timer that sends one waiting session of this store each minute takes it, and ${atExit(kept)} first.`;
	if (queued)
		return `The entries are in memory. They are sent again when a write to this store lands, and ${atExit(kept)} first.`;
	if (writesAgain)
		return `The entries are in memory. They are sent again when the session writes again, and ${atExit(kept)} first.`;
	return `The entries are in memory, and nothing sends them again: the session is sealed, and this refusal does not end when the store takes another write. They are lost when the session is released, and ${atExit(kept)} first.`;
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
		// A failed repair of an already indeterminate session names the failure that started it, not the
		// latched report, which would nest one level deeper on every retry.
		const cause =
			operationError instanceof SessionPersistenceIndeterminateError
				? operationError.operationError
				: operationError;
		super(
			[cause, ...recoveryErrors],
			`Session persistence is indeterminate after "${cause.message}" and authoritative repair failed.`,
		);
		this.name = "SessionPersistenceIndeterminateError";
		this.operationError = cause;
		this.recoveryErrors = [...recoveryErrors];
	}
}

/**
 * A stable code for why the store did not take a write of a session, read only from what the error shows, for the
 * lines that report it:
 * - `unknown-outcome`: a write whose result is not known, and whose repair failed
 *   ({@link SessionPersistenceIndeterminateError});
 * - `lock-wait`: a lease check waited past its bound for a lock of the lease row ({@link SessionLeaseFenceTimeoutError});
 * - `lock-wait-or-lapsed-claim`: the same, once one lease expiry has passed since the write began
 *   (its `retryUntil`): whether the claim lapsed in that time is known only to the lease code;
 * - `lease-lost`: another process holds the session's lease ({@link SessionLeaseLostError});
 * - `write-conflict`, `publish-lock`: the file changed under the write, or its publish lock is held;
 * - `store-full`: a full disk, quota or database; `idle-transaction-timeout`: PostgreSQL ended a transaction this
 *   process left idle (25P03); `store-unreachable`: any other refusal that ends when the store comes back (down,
 *   busy, read-only for now);
 * - `store-read-only`: a permission refusal, which ends only when someone changes the permission;
 * - `other`: anything else.
 */
export function sessionRefusalReason(error: unknown, now = performance.now()): string {
	if (error instanceof SessionPersistenceIndeterminateError) return "unknown-outcome";
	if (error instanceof SessionLeaseFenceTimeoutError)
		return error.retryUntil !== undefined && now >= error.retryUntil ? "lock-wait-or-lapsed-claim" : "lock-wait";
	if (error instanceof SessionLeaseLostError) return "lease-lost";
	if (error instanceof SessionWriteConflictError) return "write-conflict";
	if (error instanceof SessionLockError) return "publish-lock";
	if (isSessionStoreOutage(error)) {
		const codes = errorCodesIn(error, 0);
		if (codes.some(code => Object.hasOwn(STORE_FULL_CODES, code))) return "store-full";
		return codes.includes("25P03") ? "idle-transaction-timeout" : "store-unreachable";
	}
	return isSessionStoreWriteRefusal(error) ? "store-read-only" : "other";
}

/** The codes of a store that is full: a file system's, SQLite's, and PostgreSQL's SQLSTATE 53100. */
const STORE_FULL_CODES: Record<string, true> = { ENOSPC: true, EDQUOT: true, SQLITE_FULL: true, "53100": true };

/** The `code` and `errno` strings of `error` and of what it wraps (an `AggregateError`'s errors, a `cause`), four deep. */
function errorCodesIn(error: unknown, depth: number): string[] {
	if (!(error instanceof Error) || depth > 4) return [];
	const { code, errno } = error as { code?: unknown; errno?: unknown };
	const own = [code, errno].filter((value): value is string => typeof value === "string");
	const inner = error instanceof AggregateError ? (error.errors as unknown[]) : [error.cause];
	return [...own, ...inner.flatMap(item => errorCodesIn(item, depth + 1))];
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
	 * reads as this session's journal, or a close could not read it, so it is
	 * left untouched. `"contested"`: a writer without the ownership lease kept
	 * changing `from` through every read-back-and-retry pass, so this session
	 * stops racing it.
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
type SessionStorageWarning = SessionStorageNotice | ColdStoreNotice;
type SessionStorageWarningOptions = { includeArchive?: boolean; includeColdStore?: boolean };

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
 * How many stored bases of a publish's body {@link StoredBases} takes before it lets the event loop turn: a body of
 * about 480,000 entries (1 GB) took 180 to 200 ms in one turn.
 */
const STORED_BASES_SLICE = 8192;

/**
 * How many entries fresh entry indexes note before they let the event loop turn (`SessionManager.#startRenote`): the
 * notes of about 480,000 entries (1 GB) took up to 175 ms in one turn.
 */
const ENTRY_NOTE_SLICE = 8192;

/**
 * The stored bases of a session's entries (see `SessionManager.#storedBases`). A publish that the store accepted gives
 * the bases of every entry of its body at once ({@link addLater}); they are taken in slices of
 * {@link STORED_BASES_SLICE}, with a turn of the event loop between slices, oldest publish first. Until its slice is
 * taken, an entry reads its base from the newest publish that holds it, and a later set or delete of the entry
 * replaces that base, so a read always answers as if every base had been taken at once.
 */
class StoredBases {
	readonly #bases = new WeakMap<SessionEntry, bigint>();
	/** Bases not taken yet, one map per publish, oldest first. */
	readonly #later: Map<SessionEntry, bigint>[] = [];
	#taking = false;

	get(entry: SessionEntry): bigint | undefined {
		for (let index = this.#later.length - 1; index >= 0; index--) {
			const base = this.#later[index]!.get(entry);
			if (base !== undefined) return base;
		}
		return this.#bases.get(entry);
	}

	set(entry: SessionEntry, base: bigint): void {
		this.#forget(entry);
		this.#bases.set(entry, base);
	}

	delete(entry: SessionEntry): void {
		this.#forget(entry);
		this.#bases.delete(entry);
	}

	/** Take the bases of `bases`, which this now owns, in slices after the current turn. */
	addLater(bases: Map<SessionEntry, bigint>): void {
		if (bases.size === 0) return;
		this.#later.push(bases);
		if (this.#taking) return;
		this.#taking = true;
		setImmediate(() => this.#takeSlice());
	}

	#forget(entry: SessionEntry): void {
		for (const bases of this.#later) bases.delete(entry);
	}

	#takeSlice(): void {
		let left = STORED_BASES_SLICE;
		for (let bases = this.#later[0]; bases !== undefined && left > 0; bases = this.#later[0]) {
			for (const [entry, base] of bases) {
				bases.delete(entry);
				this.#bases.set(entry, base);
				if (--left === 0) break;
			}
			if (bases.size === 0) this.#later.shift();
		}
		if (this.#later.length === 0) {
			this.#taking = false;
			return;
		}
		setImmediate(() => this.#takeSlice());
	}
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
	#cwd: string;
	/** Additional workspace directories beyond cwd (multi-root). Normalized absolute, deduped, excludes cwd. */
	#additionalDirectories: string[] = [];
	#fallbackRuntimeOnly = false;
	/** Where a new session goes during a fallback; unset, the default directory of the runtime cwd. */
	#fallbackSessionDir: string | undefined;
	#sessionDir: string;
	/** See {@link getLaunchSessionDir}. */
	#launchSessionDir: string;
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
	/**
	 * The sessions this manager's agent loop may write on a store that takes no ownership lease
	 * ({@link SessionStorage.sharedWithoutLease}): the ones it started (a new session, a fork, a branch, a sibling it
	 * moved to) and the ones a caller opted in to resume (`allowUnleasedResume`). Any other stored session is refused.
	 */
	#leaselessWritable = new Set<string>();
	#archiveLineage: ArchiveRestoreLineage | undefined;
	/**
	 * Every session this manager went on from, by session id: the file it last left that session at,
	 * and the order mark of that leave. See {@link getLeftSessions}.
	 */
	readonly #leftSessions = new Map<string, { file: string; mark: number }>();
	/** The order mark of the latest leave recorded in {@link #leftSessions}; 0 before any. */
	#leftSessionsMark = 0;
	/**
	 * The files of the sessions this manager left, which {@link close} waits for beside its own. {@link #leftSessions}
	 * lacks some: it holds one file for each session id, and none that a restored state took back.
	 */
	#leftFiles = new Set<string>();
	/** Ids this conversation had before {@link #moveOffSessionFile} gave it a new one; see {@link continuesSession}. */
	#movedOffSessionIds: string[] = [];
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
	/** The in-place changes of the entries, prunes left out; shared with each manager that holds the same entries. */
	#entryChanges = new EntryChanges();
	/** {@link EntryChanges.usageEdits} when the index last counted the usage of every entry. */
	#countedUsageEdits = 0;
	readonly #modelChangeScans = new WeakMap<readonly SessionEntry[], ModelChangeScan>();
	readonly #credentialPinScans = new WeakMap<readonly SessionEntry[], CredentialPinScan>();
	readonly #retainedPromptsSlot: RetainedPromptsSlot = {};
	readonly #branchPrefixSlot: BranchPrefixSlot = {};
	/** Bumped each time the entries are read in whole ({@link loadRevision}). */
	#loadRevision = 0;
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
	#entryIndexesNoted = freshEntryIndexes(this.#entriesArray);
	/** Fresh entry indexes still noting the entries in slices ({@link #startRenote}). */
	#renote: EntryRenote | undefined;

	/** The current entry indexes, with every entry noted: a reader finishes their notes first ({@link #startRenote}). */
	get #entryIndexes(): EntryIndexes {
		this.#finishRenote();
		return this.#entryIndexesNoted;
	}

	/** Put `indexes`, which noted every entry of the current list, in place: a build in slices stops. */
	set #entryIndexes(indexes: EntryIndexes) {
		this.#renote = undefined;
		this.#entryIndexesNoted = indexes;
	}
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
	/** The bytes of {@link #coldStore} at the last check for records no entry names ({@link #compactColdStore}). */
	#coldStoreBytesChecked = 0;
	#unsubscribeColdStoreNotice: (() => void) | undefined;
	readonly #deliveredColdStoreNotices = new WeakSet<ColdStoreNotice>();
	readonly #coldStoreNoticeListener = (notice: ColdStoreNotice) => this.#notifyColdStoreNotice(notice);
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
	#appliedCut:
		| { readonly cut: number; readonly firstReadCompaction: number; readonly displayFrom: number | undefined }
		| undefined;
	/**
	 * The stored messages the chat draws before the collapsed transcript's start
	 * ({@link keepDisplayWindowWhole}); undefined while no chat draws a bounded full transcript.
	 */
	#displayWindowMessages: number | undefined;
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
	/**
	 * A change of the session's head (its title, a header field) that no whole write has stored yet: set where the
	 * change starts or defers its whole write, cleared once a body with the current head reaches the session file.
	 */
	#headUnstored = false;
	/**
	 * The session's close owes the whole write of its head ({@link #owesRefusedRewrite}): set where the store refused a
	 * write while a head change was unstored ({@link #noteDiskFailure}), or where this session took the head an exit
	 * record kept ({@link #adoptKeptHeads}); cleared once a body with the current head reaches the session file, or a
	 * hold takes the transcript, whose send writes it whole.
	 */
	#headOwed = false;
	/** What the session file durably holds; appends extend it and anything else republishes. */
	#durable: DurableFrontier | undefined;
	/** Outstanding confirmations of appends a deferring backend accepted. */
	readonly #pendingAppendConfirmations = new Set<Promise<void>>();
	/** Settles at the next {@link #notifyStoredEntries}; made only while a confirm waits for one ({@link #untilEntriesConfirmed}). */
	#storedEntriesSignal: PromiseWithResolvers<void> | undefined;
	/** Only a whole rewrite makes the file hold the entries as they are: one was edited in place since the last rewrite. */
	#editsUnpublished = false;
	/**
	 * What the journal held of each entry when this manager last read, appended or wrote it: the
	 * {@link storedRecordDigest} of its line. A whole read after another writer's write tells by it which of the two
	 * changed an entry both hold ({@link #takeChangedShared}). An entry the load changed from its line (a migration, a
	 * replayed patch or prune, a repair) has none until this manager writes it. Limit: a record nested past
	 * {@link COMPARED_RECORD_LEVELS} levels gets none from a read ({@link readRecordDigest}), and an entry nested
	 * that deep is not decided, so this session's whole write keeps its own copy of it, as before bases.
	 */
	#storedBases = new StoredBases();
	/** One map per {@link rewriteEntries} in flight: the in-place edits a whole read refused, by entry id, oldest first. */
	#editConflictSinks = new Set<Map<string, SessionEntry[]>>();
	/** Refused in-place edits no persistence-error observer has heard yet: the next one registered hears them. */
	#unheardEditConflicts: SessionEntryEditConflictError[] = [];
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
	 * The file those bytes are in ({@link SessionStorageStat.identity}): another session's file can have their length.
	 * `undefined` where nothing tells files apart; the size then decides alone.
	 */
	#expectedIdentity: string | undefined;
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
	/**
	 * How often a held transcript that nothing wakes says it is still held, and sends itself once (see
	 * {@link #armHeldEscalation}): a send otherwise runs only when another write lands on the store, so a quiet hold
	 * would report nothing at all, and would wait for good once nothing else writes.
	 */
	static heldTranscriptEscalateMs = 300_000;
	/** Names the current hold in its lines: one process can hold one path twice, so the path does not name it. */
	#heldId: string | undefined;
	/** When the current hold began, for the age its lines carry; unset while nothing is held. */
	#heldSince: number | undefined;
	/** How many sends have looked at the store for the current hold. */
	#heldChecks = 0;
	/** The timer that says a hold is still open while no write lands to drive a send; ends with the hold. */
	#heldEscalation: NodeJS.Timeout | undefined;
	/** Whether a send of this session started since the hold's timer last ticked (see {@link #armHeldEscalation}). */
	#heldWoken = false;
	/**
	 * How often one line names the live sessions whose entries the store has not accepted (see {@link #reportUnsent}),
	 * and the same tick sends one of them that waits for its store (see {@link #sendWaitingSessions}).
	 */
	static unsentEntriesReportMs = 60_000;
	/**
	 * The largest stored transcript whose in-place edits (or owed whole rewrite) an exit keeps in a whole record when a
	 * tail would keep its entries: a whole record of a 1.6 GB transcript took 27 to 31 s on a loaded machine (52 to 60
	 * MB/s), so 16 MiB takes about 0.3 s of the 2 s an exit writes records for (see unsent-exit-records.ts).
	 */
	static unsentWholeRecordMaxBytes = 16 * 1024 * 1024;
	/**
	 * The sessions whose entries the store refused and has not taken since, live and held, each from its first
	 * refusal until its entries land, its hold ends, it moves on, or it releases its entries.
	 */
	static readonly #unsent = new Set<SessionManager>();
	/** The one timer of {@link #reportUnsent}, armed while {@link #unsent} holds a session; it never keeps the process alive. */
	static #unsentReport: { timer: NodeJS.Timeout; periodMs: number } | undefined;
	/**
	 * Managers whose close runs now ({@link #runningCloses}): an exit that comes meanwhile keeps their entries the
	 * store may not have taken ({@link keepUnsentAtExit}).
	 */
	static readonly #closing = new Set<SessionManager>();
	/** Where a process exit keeps the entries of sessions the store has not taken; unset, it keeps none. */
	static #unsentRecordsDir: string | undefined;
	/** When this session's unsent episode began (see {@link #enterUnsent}); unset outside one. */
	#unsentSince: number | undefined;
	/** The refusals this episode has met. */
	#unsentRefusals = 0;
	/** Whether a line named this episode, so that its end, once its entries land, is said too. */
	#unsentReported = false;
	/** Whether the timer's line for this one session named this episode yet (see {@link #reportUnsent}). */
	#unsentNamed = false;
	/** The send the store queue started for this session, while it runs (see {@link #sendOnce}). */
	#storeSend: Promise<void> | undefined;
	/** The sends of a write a lock of the lease row keeps out, from its first refusal until its entries are stored. */
	#lockWait: LeaseLockWait | undefined;
	/** Settles once a move of this session (see {@link #moveTo}) has landed or rolled back. */
	#relocation: Promise<void> | undefined;
	/** Closes of this manager now running: while one runs, no landed write chooses it for a send. */
	#runningCloses = 0;
	/** Whether a write landed on the store while a close of this manager ran, which the queue then skipped. */
	#wokeWhileClosing = false;
	/**
	 * The {@link #rewriteAtomically} a synchronous write queued: a copy's that only appends ({@link #appendsOnly}),
	 * which reads the file first, or one an append queued while a rewrite a PostgreSQL lease fence timeout refused is
	 * owed ({@link #owesLeaseFenceRewrite}). Never rejects: its failure is latched as any write's is. Flush, close and
	 * a session switch wait for it.
	 */
	#pendingWholeRewrite: Promise<void> | undefined;
	/**
	 * The lock wait that {@link #pendingWholeRewrite} is a send of, whose deadline can stop it; unset for a rewrite that
	 * an ordinary write queued or joined.
	 */
	#pendingRewriteWait: LeaseLockWait | undefined;
	#detachedWriterCloses?: Set<Promise<void>>;
	#moveRollbackDirs?: string[];
	/** Sealed by {@link releaseRetainedEntries}: every later append/title/rewrite is a dropped no-op. */
	#released = false;
	// A move owns the journal descriptor, not the manager's lifetime claim. Async operations
	// that retain a path across an await must settle before we can hand that descriptor over.
	readonly #moveWriter = new ProjectMoveWriter();
	static readonly #local = new Set<WeakRef<SessionManager>>();
	static readonly #finalizer = new FinalizationRegistry<WeakRef<SessionManager>>(ref =>
		SessionManager.#local.delete(ref),
	);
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
	/** An observer has been told of the current failure episode, so its end is told too. */
	#diskFailureTold = false;
	/** When the first write of the current failure episode was refused, in Unix milliseconds. */
	#diskFailureSince: number | undefined;
	/**
	 * The session left a file an observer was told had failed, before the store held every entry of it: no write of
	 * another file stores those entries, so no end of a failure is told again.
	 */
	#diskFailureLeftUnstored = false;
	/** Lease check timeouts already latched, which the store's drain can hand out again. */
	readonly #notedLockTimeouts = new WeakSet<Error>();
	/** FIFO reservation for atomic batches and authoritative recovery. */
	#atomicPersistenceTail: Promise<void> = Promise.resolve();
	/**
	 * Observer notifications withheld until their entries are proven durable. They belong to the session of those
	 * entries: the observers of the next one never get them, and a rolled-back switch has them again.
	 */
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
	/** A move is under way ({@link moveTo}): its own flush stores the entries that come during its rewrite. */
	#moveUnderWay = false;
	/**
	 * The last breadcrumb this manager wrote marked a lazy fresh session whose
	 * JSONL is not yet on disk. Publication clears this state so a later external
	 * deletion does not preserve the boundary. Delayed held confirmation only
	 * re-stamps a still-matching fresh crumb, leaving later pointers alone.
	 */
	#breadcrumbFresh = false;
	#sessionNameChangedCallbacks = new Set<() => void>();
	#locationChangedCallbacks = new Set<() => void>();
	#persistenceErrorCallbacks = new Set<(error: Error, since: number) => void>();
	#persistenceRecoveredCallbacks = new Set<() => void>();
	#persistenceNoticeCallbacks = new Map<(notice: SessionStorageWarning) => void, SessionStorageWarningOptions>();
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
	readonly #noticeSessionIds = new WeakMap<SessionPersistenceNotice, string>();
	/** The exclusive stop, announced before a failed flush or close reports its unsaved entries. */
	#exclusiveStop: { error: SessionExclusiveStopError; announced: Promise<void>; dropped: boolean } | undefined;
	/**
	 * Entries a load read from storage, by generation rather than by the array, so a replaced transcript stays
	 * collectable; a load proves entries even when it owes migration. A confirmed write moves the durable frontier.
	 */
	#storedEntries: { file: string; generation: number; count: number } | undefined;
	/** How many times {@link close} has begun: a file-lease wait that began before a close ends without the claim. */
	#closes = 0;
	/**
	 * Whether a close of this manager ended and it has taken no session since ({@link #setSessionFile}): with no hold
	 * and no place in the store's queue, nothing sends its entries again (see {@link #closedForGood}).
	 */
	#closeEnded = false;
	/**
	 * Why the last close of this manager ended without knowing what the store holds
	 * ({@link SessionPersistenceIndeterminateError}): `another-writer` when it met another program's write of the
	 * session. Such a close does not count as closed for good ({@link #closedForGood}): the entries and head the store
	 * never confirmed stay for the exit to keep ({@link keepsUnsentEntries}).
	 */
	#closeUnknown: "another-writer" | "unknown" | undefined;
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
	/**
	 * The session file while a reload that read another session in it settles. Its size can be the one this manager
	 * expects, so nothing else keeps a write out of that session: one now goes to a sibling.
	 */
	#replacedJournal: string | undefined;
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
		this.#launchSessionDir = this.#sessionDir;
		this.#sessionStorageDirs = sessionStorageDirs ?? (persist && this.#sessionDir ? [this.#sessionDir] : []);
		this.#persist = persist;
		this.#storage = storage;
		// A storage that keeps blobs beside the local store (SQL) gets each one a session
		// persists and cannot draw again, landed before the transcript write that names it.
		this.#blobs = new BlobStore(getBlobsDir(), storage.blobTier);
		this.#origin = parseSessionOrigin($env.PI_SESSION_ORIGIN);
		this.#coldStoreEnabled = coldStore;
		const ref = new WeakRef(this);
		SessionManager.#local.add(ref);
		SessionManager.#finalizer.register(this, ref);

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

	/** Include every local manager for these identities (not only sessions with a UI). */
	static projectMoveManagers(ids: ReadonlySet<string>): SessionManager[] {
		const managers: SessionManager[] = [];
		const owned = new Set<string>();
		for (const reference of SessionManager.#local) {
			const manager = reference.deref();
			if (!manager || manager.#released) continue;
			for (const claim of manager.#switchClaims.values()) {
				if (ids.has(claim.sessionId)) throw new Error(`Session ${claim.sessionId} is switching journals`);
			}
			if (!ids.has(manager.#sessionId)) continue;
			if (manager.#sessionClaim?.release && manager.#sessionClaim.sessionId === manager.#sessionId) {
				owned.add(manager.#sessionId);
			}
			managers.push(manager);
		}
		const unmatched = [...ids].filter(id => !owned.has(id));
		if (unmatched.length) throw new Error(`No cooperating journal owner for: ${unmatched.join(", ")}`);
		return managers;
	}

	async freezeProjectJournal(): Promise<void> {
		if (this.#sessionFileRelocating || this.#switchClaims.size) {
			throw new Error(`Session ${this.#sessionId} has a filesystem operation in progress`);
		}
		this.#moveWriter.freeze();
		try {
			this.#moveRollbackDirs = [this.#sessionDir, this.#cwd].filter(dir => dir && fs.existsSync(dir));
			await this.flush({ untilIdle: true });
			if (this.#detachedWriterCloses?.size) await Promise.all(this.#detachedWriterCloses);
			await this.#drainAndCloseWriter();
			this.verifyProjectJournal([]);
		} catch (error) {
			this.#moveWriter.thaw();
			throw error;
		}
	}

	/** Take `size` bytes in the file `identity` as what the next write meets. An open writer appends to the file before. */
	#expectFile(size: number | null, identity?: string): void {
		if (identity !== this.#expectedIdentity) this.#closeWriterEventually();
		this.#expectedDiskSize = size;
		this.#expectedIdentity = identity;
	}

	/** {@link #expectFile} with what the store holds at `file` now. */
	#expectStored(file: string): void {
		const stored = this.#storage.existsSync(file) ? this.#storage.statSync(file) : undefined;
		this.#expectFile(stored?.size ?? null, stored?.identity);
	}

	/** Verify the identity at the published (or rollback) path, including an unmaterialized draft. */
	verifyProjectJournal(paths: readonly ProjectPathMove[], rollback = false): void {
		if (rollback && this.#moveRollbackDirs?.some(dir => !fs.existsSync(dir))) {
			throw new Error(`Cannot thaw session ${this.#sessionId}: its original directory was not restored`);
		}
		if (!this.#persist || !this.#sessionFile) return;
		const file = remapMovePath(this.#sessionFile, paths);
		if (this.#expectedDiskSize === null && !this.#storage.existsSync(file)) return;
		if (readSessionHeaderIdSync(file) !== this.#sessionId) {
			throw new Error(`Cannot identify session ${this.#sessionId} at ${file}`);
		}
	}

	/** Called only after verification, with all writers parked. The coordinator already moved the bytes. */
	adoptProjectJournal(paths: readonly ProjectPathMove[]): void {
		const map = (value: string): string => remapMovePath(value, paths);
		const previousSessionFile = this.#sessionFile;
		if (this.#sessionFile) {
			this.#sessionFile = map(this.#sessionFile);
			this.#expectStored(this.#sessionFile);
		}
		this.#cwd = map(this.#cwd);
		this.#sessionDir = map(this.#sessionDir);
		this.#sessionStorageDirs = this.#sessionStorageDirs.map(map);
		this.#additionalDirectories = this.#additionalDirectories.map(map);
		this.#header.cwd = map(this.#header.cwd);
		if (this.#header.parentSession) this.#header.parentSession = map(this.#header.parentSession);
		if (this.#header.additionalDirectories) {
			this.#header.additionalDirectories = this.#header.additionalDirectories.map(map);
		}
		if (this.#artifactManagerLocalRoot) this.#artifactManagerLocalRoot = map(this.#artifactManagerLocalRoot);
		this.#durable = undefined;
		if (this.#sessionFile) {
			this.#holdPath(this.#sessionFile);
			if (this.#sessionClaim?.release) {
				this.#storage.retargetWriterClaim?.(this.#sessionClaim.sessionId, this.#sessionFile);
				this.#sessionClaim.file = this.#sessionFile;
			}
		}
		if (this.#storedEntries) this.#storedEntries.file = map(this.#storedEntries.file);
		for (const left of this.#leftSessions.values()) left.file = map(left.file);
		this.#leftFiles = new Set([...this.#leftFiles].map(map));
		if (this.#sessionFile === previousSessionFile) this.#notifyLocationListeners();
		else this.#notifySessionFileChanged(previousSessionFile);
	}

	thawProjectJournal(): void {
		this.#moveRollbackDirs = undefined;
		this.#moveWriter.thaw();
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

	/**
	 * End the latched failure. `stored`: the store holds every entry of the session again. An observer told of the
	 * failure hears its end, and so does the log where an earlier line named the session (see {@link #leaveUnsent}).
	 * `left`: the session leaves the file (a new session, a load, a switch, a fork, a delete) with the entries the
	 * store refused, so the end of that failure is never told. `retry`: the same entries go to the store again (a
	 * move, a rollback): the episode an observer heard of stays open until a write holds them all. The unsent episode
	 * of a held transcript ends with its hold.
	 */
	#clearDiskError(end: "stored" | "left" | "retry"): void {
		const told = this.#diskFailureTold;
		if (end !== "retry") {
			this.#diskFailureTold = false;
			this.#diskFailureSince = undefined;
		}
		if (end === "left" && told) this.#diskFailureLeftUnstored = true;
		this.#diskFailure = undefined;
		this.#diskFailureLogged = false;
		if (!this.#heldBasis) this.#leaveStoreQueue();
		this.#unreadFile = undefined;
		this.#endLockWait();
		if (!this.#heldBasis) this.#leaveUnsent(end === "stored" ? "stored" : undefined);
		if (end !== "stored" || !told || this.#diskFailureLeftUnstored) return;
		for (const observer of this.#persistenceRecoveredCallbacks) this.#invokePersistenceObserver(observer);
	}

	/**
	 * Begin, or go on with, this manager's unsent episode: the store refused entries it holds and has not taken them
	 * since. While it lasts the manager is in {@link SessionManager.#unsent}, which one line names on a timer.
	 */
	#enterUnsent(): void {
		if (this.#entriesReleased) return;
		// A write a closed manager makes later (a copy's patch, an append after the close) that the store refuses for
		// good leaves nothing that sends it again: no line counts it, and no exit keeps it.
		if (this.#closedForGood()) return;
		if (this.#unsentSince === undefined) {
			this.#unsentSince = Date.now();
			this.#unsentRefusals = 0;
			this.#unsentReported = false;
			this.#unsentNamed = false;
		}
		SessionManager.#unsent.add(this);
		SessionManager.#armUnsentReport();
	}

	/**
	 * Whether this manager's close ended and left nothing that sends its entries again: no close runs, no hold, no
	 * place in the store's queue, no close that ended without knowing what the store holds. The others still count.
	 */
	#closedForGood(): boolean {
		return (
			this.#closeEnded &&
			this.#runningCloses === 0 &&
			!this.#heldBasis &&
			!this.#waitsForStore() &&
			this.#closeUnknown === undefined
		);
	}

	/**
	 * Have this process's exit keep, in `dir`, the entries of each session the store has not taken then: held, refused
	 * and not sent since, or in a close that still runs ({@link keepUnsentRecordsAtExit}); and have each open of a
	 * session here store the entries an earlier exit kept for it first ({@link storeUnsentRecords}). `undefined` stops
	 * both. Only the command line sets it, so that tests and embedders never write to the user's agent folder. It sets
	 * it for the main thread alone: a session that a worker thread hosts keeps nothing at exit yet, and an open in a
	 * worker thread stores no record, which stays for an open on the main thread.
	 */
	static keepUnsentAtExit(dir: string | undefined): void {
		SessionManager.#unsentRecordsDir = dir;
		if (dir !== undefined)
			keepUnsentRecordsAtExit(
				() => SessionManager.#unsentRecordsDir,
				() => SessionManager.#unsentRecordSources(),
			);
	}

	/**
	 * Store the entries an earlier exit kept for the session a switch to `sessionFile` loads, before it loads, and return
	 * what the records give that session ({@link #adoptKeptHeads}); not for the session `current` already is, whose
	 * records its own open stored, nor for one an archive may restore: the restore proves its lineage by the restored
	 * bytes, so those records wait for a later open.
	 */
	static async #storeKeptEntries(
		sessionFile: string,
		storage: SessionStorage,
		current: string | undefined,
	): Promise<KeptHeads | undefined> {
		const dir = SessionManager.#unsentRecordsDir;
		if (dir === undefined) return undefined;
		const key = await SessionManager.#sessionKey(sessionFile, storage);
		if (current !== undefined && path.resolve(current) === path.resolve(key)) return undefined;
		if (storage instanceof FileSessionStorage) {
			const archive = isArchivedSessionPath(key) ? key : archivedSessionPathForLive(key);
			if (archive !== undefined && fs.existsSync(archive)) return undefined;
		}
		return storeUnsentRecords(dir, key, storage);
	}

	/**
	 * Take what the exit records of this session give it ({@link storeUnsentRecords}), right after its load and before
	 * anything reads its header, with no wait in between: the head of a record whose entries the store now holds, as
	 * the session held it when it exited, with the whole write that stores it owed (a title slot stored after the
	 * record's stays, as the open loaded it; the cwd the open chose from stays too), and then the record goes; and the
	 * stop of the request capture of a record the store could not take, in memory only, which leaves that record.
	 */
	#adoptKeptHeads(kept: KeptHeads | undefined): void {
		this.#headOwed = false;
		this.#headUnstored = false;
		const head = kept?.head;
		if (head && head.sessionId === this.#sessionId) {
			const header: SessionHeader = { ...head.header, id: this.#sessionId, cwd: this.#header.cwd };
			const slot = head.slot;
			const storedLater = slot === undefined || Date.parse(this.#titleUpdatedAt) > Date.parse(slot.updatedAt);
			const title = storedLater ? { title: this.#header.title, source: this.#header.titleSource } : slot;
			if (title.title) header.title = title.title;
			else delete header.title;
			if (title.source) header.titleSource = title.source;
			else delete header.titleSource;
			this.#header = header;
			this.#sessionName = header.title;
			this.#titleSource = header.titleSource;
			if (!storedLater) this.#titleUpdatedAt = slot.updatedAt;
			this.#additionalDirectories = header.additionalDirectories ?? [];
			this.#rewriteRequired = true;
			this.#headOwed = true;
			if (storedLater && slot !== undefined)
				logger.warn(
					"Kept the stored session title, not the one an earlier exit kept: it was renamed after that exit",
					{
						sessionFile: this.#sessionFile,
						record: head.record,
					},
				);
			try {
				head.taken();
			} catch (error) {
				logger.warn("Could not delete an exit record whose session head this session took", {
					sessionFile: this.#sessionFile,
					record: head.record,
					error: toError(error).message,
				});
			}
			logger.warn("Took the session head an earlier exit kept; the session's next whole write stores it", {
				sessionFile: this.#sessionFile,
				record: head.record,
				writtenAt: head.writtenAt,
			});
		}
		const stop = kept?.stop;
		if (stop && stop.sessionId === this.#sessionId && !this.#header.requestCaptureStop) {
			this.#header.requestCaptureStop = stop.reason;
			logger.warn("Holds the stop of the request capture that an exit record the store could not take holds", {
				sessionFile: this.#sessionFile,
				record: stop.record,
				reason: stop.reason,
			});
		}
	}

	/**
	 * Store at once the head this session took from an exit record ({@link #adoptKeptHeads}). A refusal leaves it owed:
	 * the session's next whole write, its close, or its exit keeps it.
	 */
	async #storeKeptHead(): Promise<void> {
		if (!this.#headOwed || !this.#rewriteRequired) return;
		try {
			await this.#rewriteAtomically();
		} catch (error) {
			logger.warn("Could not store yet the session head an earlier exit kept", {
				sessionFile: this.#sessionFile,
				error: toError(error).message,
			});
		}
	}

	/**
	 * Whether this session's close owes the whole write of its head ({@link #headOwed}): a change of its title or a
	 * header field whose whole write the store refused and no whole write stored since, or the head an exit record gave
	 * it. A whole rewrite owed for anything else (a migration at the load, an in-place edit of stored entry lines) waits
	 * for the session's next write, as before, so the close of an unchanged session writes nothing. A copy that keeps
	 * what is stored publishes no whole body.
	 */
	#owesRefusedRewrite(): boolean {
		return this.#rewriteRequired && this.#headOwed && !this.#keepsStored();
	}

	/** The whole write that stores a change of the session's head (its title, a header field); see {@link #headUnstored}. */
	async #rewriteHead(): Promise<void> {
		this.#headUnstored = true;
		this.#rewriteRequired = true;
		await this.#rewriteAtomically();
	}

	/** Every session whose entries the store has not taken, as a process exit keeps them (see {@link keepUnsentAtExit}). */
	static #unsentRecordSources(): UnsentRecordSource[] {
		const sources: UnsentRecordSource[] = [];
		for (const manager of new Set([...SessionManager.#unsent, ...SessionManager.#closing])) {
			const source = manager.#unsentRecordSource();
			// A close that met another program's write says so at the exit (see #closeUnknown).
			const anotherWriter = !manager.#heldBasis && manager.#closeUnknown === "another-writer";
			if (source) sources.push(anotherWriter ? { ...source, anotherWriter } : source);
		}
		return sources;
	}

	/**
	 * This session as an exit keeps it, or `undefined` when the store has all of it, nothing sends it again, or it is
	 * not this process's to write: its entries released, another process took it over, or it keeps no file. A tail
	 * where {@link #unsentTail} gives one, else the whole next write.
	 */
	#unsentRecordSource(): UnsentRecordSource | undefined {
		const sessionFile = this.#sessionFile;
		if (!this.#persist || !sessionFile || this.#entriesReleased || this.#exclusiveStop) return undefined;
		const held = this.#heldBasis;
		if (!held) {
			if (this.#closedForGood()) return undefined;
			if (!this.holdsUnsavedChange() && this.#unconfirmedEntryCount() === 0 && !this.#owesRefusedRewrite())
				return undefined;
		}
		const reason = held ? "held" : this.#runningCloses > 0 ? "closing" : "refused";
		const sessionId = this.#sessionId;
		const tail = this.#unsentTail(held);
		if (tail) {
			const { from, basis, editsOwed, headOwed } = tail;
			const entryCount = this.#entries.length - from;
			const lines = () => this.#unsentTailLines(from);
			const head = headOwed ? () => this.#unsentHeadLines() : undefined;
			return { sessionFile, sessionId, reason, form: "tail", basis, editsOwed, entryCount, lines, head };
		}
		const known: UnsentRecordBasis =
			this.#expectedDiskSize === null ? { kind: "absent" } : { kind: "size", size: this.#expectedDiskSize };
		const basis: UnsentRecordBasis =
			held?.kind === "present"
				? { kind: "held", size: held.size, storedSha256: held.fingerprint.split(":")[0]! }
				: held?.kind === "absent"
					? { kind: "absent" }
					: known;
		const entryCount = this.#entries.length;
		const lines = () => this.#unsentRecordLines();
		return { sessionFile, sessionId, reason, form: "whole", basis, editsOwed: false, entryCount, lines };
	}

	/**
	 * Where this session's exit record can start after the stored transcript, without reading a cold entry: at the first
	 * entry the store has not confirmed, when it confirmed the ones before it under the live entry array (their ids and
	 * parent links in order, `confirmedSize` bytes: {@link DurableFrontier}). The tail follows those bytes by their
	 * length and header, or, for a held transcript whose close read them, by their digest: a held transcript of another
	 * length, or none, gives no tail. One whose close could not read it follows by length and header, as its whole record
	 * would. `undefined` where the stored beginning is not known to be this session's, and where an in-place edit of a
	 * stored line or a whole rewrite is owed and the whole write is small enough to keep instead
	 * ({@link unsentWholeRecordMaxBytes}). A larger one keeps the entries and, where a whole rewrite is owed (a new
	 * title or header field), the session's head (`headOwed`), which the next open stores over the stored one; the
	 * in-place edits of stored entry lines it leaves out (`editsOwed`).
	 */
	#unsentTail(
		held: StoredTranscriptState | undefined,
	): { from: number; basis: UnsentRecordBasis; editsOwed: boolean; headOwed: boolean } | undefined {
		const durable = this.#durable;
		if (durable?.generation !== this.#entriesGeneration) return undefined;
		let basis: UnsentRecordBasis = { kind: "size", size: durable.confirmedSize };
		if (held?.kind === "present") {
			if (held.size !== durable.confirmedSize) return undefined;
			basis = { kind: "held", size: held.size, storedSha256: held.fingerprint.split(":")[0]! };
		} else if (held?.kind === "absent") return undefined;
		const editsOwed = this.#owesEdit();
		const headOwed = this.#rewriteRequired;
		if ((editsOwed || headOwed) && durable.confirmedSize <= SessionManager.unsentWholeRecordMaxBytes)
			return undefined;
		return { from: durable.confirmed, basis, editsOwed, headOwed };
	}

	/** The lines of the entries from `from` on, masked as the store gets them, as {@link #appendTailPastFrontier} writes them. */
	*#unsentTailLines(from: number): Generator<string> {
		const mask = this.storeMask();
		for (let index = from; index < this.#entries.length; index++) yield this.#lineFor(this.#entries[index]!, mask);
	}

	/** The first two lines of this session's next whole write ({@link #unsentRecordLines}): its title slot and header. */
	*#unsentHeadLines(): Generator<string> {
		const mask = this.storeMask();
		yield this.#titleSlotLine(mask);
		yield this.#lineFor(this.#header, mask);
	}

	/**
	 * The lines of this session's next whole write, masked as the store gets them: {@link #serializeBody}'s pass,
	 * without the archive proof it records for a rewrite about to publish, since an exit publishes nothing.
	 */
	*#unsentRecordLines(): Generator<string> {
		const mask = this.storeMask();
		yield this.#titleSlotLine(mask);
		yield this.#lineFor(this.#header, mask);
		for (const entry of this.#entries) yield this.#lineFor(entry, mask, true);
	}

	/**
	 * End this manager's unsent episode. One that a line named (the persistence error, or the timer's line) and whose
	 * entries reached the store (`stored`) ends with a line too, so a monitor pairs the two. Every other end is said by
	 * what ended it: a hold's resolution, the line of dropped entries, or a session that moved on.
	 */
	#leaveUnsent(outcome?: "stored"): void {
		if (this.#unsentSince === undefined) return;
		if (outcome === "stored" && this.#unsentReported)
			logger.warn("Session entries reached the store", {
				sessionFile: this.#sessionFile,
				sessionId: this.#sessionId,
				unsentMs: Date.now() - this.#unsentSince,
				refusals: this.#unsentRefusals,
			});
		this.#unsentSince = undefined;
		this.#unsentRefusals = 0;
		this.#unsentReported = false;
		this.#unsentNamed = false;
		this.#forgetUnsent();
	}

	/**
	 * Take this manager out of the set {@link #reportUnsent} reads, and keep its episode: a close that leaves nothing
	 * to send its entries again (see {@link #close}) drops the only static reference to it.
	 */
	#forgetUnsent(): void {
		SessionManager.#unsent.delete(this);
		if (SessionManager.#unsent.size === 0) SessionManager.#disarmUnsentReport();
	}

	/**
	 * How many entries the last write the store confirmed (or the load) does not cover; `undefined` when no write of
	 * these entries, or load of them, was confirmed since the entry array was last replaced: the store then holds an
	 * older body, and how many of these entries it lacks is not known here.
	 */
	#unconfirmedEntryCount(): number | undefined {
		const durable = this.#durable;
		const stored = this.#storedEntries;
		if (durable?.generation === this.#entriesGeneration) return Math.max(0, this.#entries.length - durable.confirmed);
		if (stored && stored.file === this.#sessionFile && stored.generation === this.#entriesGeneration)
			return Math.max(0, this.#entries.length - stored.count);
		return undefined;
	}

	/**
	 * What the lines about an unsent session say of it at `now`. `unconfirmedEntries` is left out where the count is
	 * not known ({@link #unconfirmedEntryCount}), so the field is a number wherever it is set.
	 */
	#unsentStatus(now: number): Record<string, unknown> {
		const unconfirmedEntries = this.#unconfirmedEntryCount();
		return {
			sessionFile: this.#sessionFile,
			sessionId: this.#sessionId,
			reason: this.#diskFailure ? sessionRefusalReason(this.#diskFailure) : "other",
			unsentMs: this.#unsentSince === undefined ? 0 : now - this.#unsentSince,
			refusals: this.#unsentRefusals,
			...(unconfirmedEntries === undefined ? {} : { unconfirmedEntries }),
			rewriteOwed: this.#rewriteRequired,
		};
	}

	/**
	 * Arm the timer of {@link #reportUnsent} if it is not armed at {@link unsentEntriesReportMs}: a period changed since
	 * it was armed takes effect at the next refusal of any session.
	 */
	static #armUnsentReport(): void {
		const periodMs = SessionManager.unsentEntriesReportMs;
		if (SessionManager.#unsentReport?.periodMs === periodMs) return;
		SessionManager.#disarmUnsentReport();
		const timer = setInterval(() => SessionManager.#reportUnsent(), periodMs);
		timer.unref?.();
		SessionManager.#unsentReport = { timer, periodMs };
	}

	static #disarmUnsentReport(): void {
		if (SessionManager.#unsentReport === undefined) return;
		clearInterval(SessionManager.#unsentReport.timer);
		SessionManager.#unsentReport = undefined;
	}

	/**
	 * The timer's lines about live sessions whose entries the store refused and has not taken since. Each session is
	 * named once, the first time the timer finds it, with its status. Then one line on every tick says how many are
	 * unsent now, how long the oldest has waited and the count by reason: the only line that repeats while they stay
	 * unsent, since the lines of each session are written once and not every episode ends with a line. A held
	 * transcript is left out: its own timer speaks for it. After the lines, the tick sends one waiting session of each
	 * store ({@link #sendWaitingSessions}).
	 */
	static #reportUnsent(): void {
		const now = Date.now();
		const reasons: Record<string, number> = {};
		let sessions = 0;
		let oldestMs = 0;
		for (const manager of SessionManager.#unsent) {
			if (manager.#heldBasis !== undefined || manager.#unsentSince === undefined) continue;
			const status = manager.#unsentStatus(now);
			manager.#unsentReported = true;
			if (!manager.#unsentNamed) {
				manager.#unsentNamed = true;
				logger.warn("A session's entries have not reached the store", {
					...status,
					action: unsentAction(manager.#waitsForStore(), !manager.#released, !!SessionManager.#unsentRecordsDir),
				});
			}
			const reason = String(status.reason);
			reasons[reason] = (reasons[reason] ?? 0) + 1;
			sessions++;
			oldestMs = Math.max(oldestMs, now - manager.#unsentSince);
		}
		if (sessions > 0) {
			logger.warn("Sessions have entries the store has not accepted", {
				sessions,
				oldestMs,
				reasons,
				action: unsentSummary(!!SessionManager.#unsentRecordsDir),
			});
		}
		SessionManager.#sendWaitingSessions();
	}

	/**
	 * The timer's new try of live sessions the store refused as an outage: one waiting session of each store per tick,
	 * sent as a landed write sends one ({@link #storeAccepted}). Without it such a session waited for another write to
	 * land on its store or for its own next write: a refusal after its lock wait's deadline starts no resend of its own
	 * ({@link #awaitsLock}), so a process whose sessions all waited, and whose idle ones wrote nothing, sent none of
	 * them again. A send that lands sends the next session, as every landed write does, so once the store takes writes
	 * again one tick starts the queue draining; a send refused again leaves the rest to the next tick or write. Only
	 * one session per tick and store: the sessions of one process write to one store in turn, and twenty sends at once
	 * would wait behind each other as their refused writes did. The session sent goes to the back of its queue, so one
	 * the store keeps refusing for its own reason takes one try, and the next tick takes another. A session whose send
	 * still runs is passed over, not joined: a send that never settles holds up no other. Each send is a write of its
	 * own, so the store's wait for the session's lease counts from that write's start, not from the refusal.
	 */
	static #sendWaitingSessions(): void {
		const queues = new Set<Set<SessionManager>>();
		for (const manager of SessionManager.#unsent) {
			const queue = SessionManager.#refusedSessions.get(SessionManager.#storeKey(manager.#storage));
			if (queue?.has(manager)) queues.add(queue);
		}
		for (const queue of queues) {
			for (const manager of queue) {
				if (!manager.#takesTimedSend()) continue;
				queue.delete(manager);
				queue.add(manager);
				void manager.#sendOnce();
				break;
			}
		}
	}

	/**
	 * Whether the store queue's timer may send this session now ({@link #sendWaitingSessions}): a live session in an
	 * unsent episode, not sealed, not closing (its close sends it), with no send of the queue and no resend of its lock
	 * wait still running, and not a held transcript, which its own timer sends ({@link #armHeldEscalation}). Nor a
	 * session whose lease another process took, or a subagent transcript its parent's lease fence refused: the claim's
	 * loss moves or stops the session, and the lease fence would refuse the write in any case, so nothing is written
	 * over the other holder's transcript.
	 */
	#takesTimedSend(): boolean {
		return (
			this.#heldBasis === undefined &&
			this.#unsentSince !== undefined &&
			!this.#released &&
			!this.#entriesReleased &&
			this.#runningCloses === 0 &&
			this.#storeSend === undefined &&
			this.#lockWait?.sends === undefined &&
			!!this.#sessionFile &&
			this.#parentLeaseRefusedFile !== this.#sessionFile &&
			this.#storage.sessionClaimLost?.(this.#leaseId()) !== true
		);
	}

	/**
	 * Deliver one failure or notice to a single observer. Observer failures are
	 * swallowed: a host surface that throws must not corrupt session teardown.
	 */
	#invokePersistenceObserver<T extends unknown[]>(observer: (...values: T) => void, ...values: T): void {
		try {
			observer(...values);
		} catch (callbackError) {
			logger.warn("Session persistence observer failed", {
				error: toError(callbackError).message,
			});
		}
	}

	#notifyPersistenceErrorObservers(error: Error): void {
		for (const observer of this.#persistenceErrorCallbacks) this.#tellPersistenceError(observer, error);
	}

	#tellPersistenceError(observer: (error: Error, since: number) => void, error: Error): void {
		this.#diskFailureTold = true;
		this.#diskFailureSince ??= Date.now();
		this.#invokePersistenceObserver(observer, error, this.#diskFailureSince);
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
		this.#diskFailureSince ??= Date.now();
		// Only an outage waits for the store to accept writes again. A
		// write whose lines changed between the store's two passes counts as
		// one: it replaced nothing. A permission refusal, a conflict or any
		// other failure of a live session does not end when another session's
		// write lands: it leaves the queue, and its own next append retries, as
		// before. A held transcript leaves it in #sendHeld.
		if (isSessionStoreOutage(error) || error instanceof SessionBodyLinesChangedError) this.#joinStoreQueue();
		else if (!this.#heldBasis) this.#leaveStoreQueue();
		// A head change no whole write stored yet, and a refusal: the close owes that whole write (see #owesRefusedRewrite).
		if (this.#headUnstored) this.#headOwed = true;
		// A line that failed to land leaves its blob refs unreferenced on disk,
		// so the next persist must re-check those blobs instead of trusting the memo.
		forgetExternalizedBlobs(this.#blobs);
		this.#enterUnsent();
		this.#unsentRefusals++;

		if (!this.#awaitsLock(error)) this.#reportDiskFailure(error);

		return this.#diskFailure;
	}

	/** Tell the log and the observers of `error`, once per failure episode. */
	#reportDiskFailure(error: Error): void {
		if (this.#diskFailureLogged) return;
		this.#diskFailureLogged = true;
		this.#unsentReported = true;
		logger.error("Session persistence error.", {
			sessionFile: this.#sessionFile,
			error: error.message,
			stack: error.stack,
			reason: sessionRefusalReason(error),
		});
		this.#notifyPersistenceErrorObservers(error);
	}

	/**
	 * Whether a later send can still store what `error` kept out, so that it is not reported yet: a lock of the lease row
	 * refused a write of this claimed session, and the deadline of the first such refusal has not passed. That first one
	 * opens the {@link LeaseLockWait} and starts its sends; a close sends for itself (see {@link #untilLockGone}). An
	 * atomic batch is never sent again: its caller gets the refusal. Any other failure ends the wait.
	 */
	#awaitsLock(error: Error): boolean {
		const file = this.#sessionFile;
		if (!(error instanceof SessionLeaseFenceTimeoutError) || this.#lockWait?.file !== file) this.#endLockWait();
		if (!(error instanceof SessionLeaseFenceTimeoutError) || !file || this.#atomicEntryBatch) return false;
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
		if (!wait.sends && this.#runningCloses === 0) {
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
				await this.#drainOwnWrites("queued");
			});
		} catch {}
	}

	/**
	 * Run `send`, again while a lock of the lease row refuses it, until the deadline of the first refusal; then report
	 * and reject.
	 */
	async #untilLockGone(send: () => Promise<void>): Promise<void> {
		for (;;) {
			try {
				return await send();
			} catch (error) {
				const wait = this.#lockWait;
				if (!wait || !(error instanceof SessionLeaseFenceTimeoutError)) throw error;
				if (await this.#resendDue(wait)) continue;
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
		for (const [observer, options] of this.#persistenceNoticeCallbacks) {
			if (options.includeArchive) this.#invokePersistenceObserver(observer, notice);
		}
	}

	#notifyColdStoreNotice(notice: ColdStoreNotice): void {
		if (this.#deliveredColdStoreNotices.has(notice)) return;
		this.#deliveredColdStoreNotices.add(notice);
		for (const [observer, options] of this.#persistenceNoticeCallbacks) {
			if (options.includeColdStore) this.#invokePersistenceObserver(observer, notice);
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
	#claimSession(options?: { handover?: boolean }): boolean {
		const sessionId = this.#sessionId;
		const sessionFile = this.#sessionFile;
		if (!this.#persist || !sessionFile) return true;
		if (!this.#storage.claimSession) {
			// Nothing keeps another process off a stored session on a store that takes no lease: this manager's agent
			// loop writes only a session it started or one its caller opted in to resume.
			if (this.#writerOwned && this.#refusesLeaseless(sessionId)) throw new SessionStoreUnleasedError(sessionId);
			return true;
		}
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
					draftCwd: this.#cwd,
					draftDirectories: this.#additionalDirectories,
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

	/** Whether this manager's agent loop may not write `sessionId`: a stored session on a store that takes no lease. */
	#refusesLeaseless(sessionId: string): boolean {
		return this.#persist && this.#storage.sharedWithoutLease === true && !this.#leaselessWritable.has(sessionId);
	}

	/**
	 * Refuse, before anything writes it, the session an agent loop is about to start on when {@link claimForWriting}
	 * would refuse it ({@link SessionStoreUnleasedError}), unless `allowUnleasedResume`. `createAgentSession` asks
	 * before its startup writes, which a manager no agent loop owns makes without a claim.
	 */
	refuseUnleasedResume(allowUnleasedResume: boolean | undefined): void {
		if (allowUnleasedResume || !this.#sessionFile || !this.#refusesLeaseless(this.#sessionId)) return;
		throw new SessionStoreUnleasedError(this.#sessionId);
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
	claimForWriting(options?: {
		/**
		 * The caller keeps every other process off this session: its agent loop may resume it on a store that takes
		 * no ownership lease. Without it such a resume is refused ({@link SessionStoreUnleasedError}). The undo
		 * withdraws the opt-in with the claim.
		 */
		allowUnleasedResume?: boolean;
	}): () => void {
		const consentedId = this.#sessionId;
		const consents = options?.allowUnleasedResume === true && !this.#leaselessWritable.has(consentedId);
		if (consents) this.#leaselessWritable.add(consentedId);
		const withdraw = () => {
			if (consents) this.#leaselessWritable.delete(consentedId);
		};
		const alreadyOwned = this.#writerOwned;
		const claimBefore = this.#sessionClaim;
		this.#writerOwned = true;
		try {
			this.#claimSession();
		} catch (error) {
			// A refused claim starts no agent loop: the manager stays as it was, without the opt-in.
			this.#writerOwned = alreadyOwned;
			withdraw();
			throw error;
		}
		const claimed = this.#sessionClaim;
		if (alreadyOwned) return withdraw;
		let undone = false;
		return () => {
			if (undone) return;
			undone = true;
			withdraw();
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
	 * parent, and its write, refused, writes nothing.
	 */
	#sessionOwnedElsewhere(): boolean {
		if (this.#sessionFileRelocating) return false;
		if (this.#released) return false;
		const held = this.#sessionClaim;
		if (held?.sessionId === this.#sessionId && held.release && this.#storage.sessionClaimLost?.(this.#leaseId())) {
			SessionManager.#giveUpClaim(held);
			return !this.#followParentMove();
		}
		this.#claimSession();
		const claim = this.#sessionClaim;
		return claim !== undefined && claim.sessionId === this.#sessionId && claim.release === undefined;
	}

	/** Why this session's next write goes to a sibling and not to its file; undefined while the file is its own. */
	#leavesFile(): "replaced" | "open-elsewhere" | undefined {
		if (this.#sessionFileRelocating || this.#released) return undefined;
		if (this.#sessionFile !== undefined && this.#sessionFile === this.#replacedJournal) return "replaced";
		return this.#sessionOwnedElsewhere() ? "open-elsewhere" : undefined;
	}

	/** The lease this session is written under: its parent session's for a subagent transcript (see `sessionLeaseId`). */
	#leaseId(): string {
		return (this.#sessionFile && sessionLeaseId(this.#sessionFile)) || this.#sessionId;
	}

	/** The path a close drains: the current file, else the one {@link dropSession} deleted while it was current. */
	#closingPath(): string | undefined {
		return this.#sessionFile ?? this.#droppedSessionFile;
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
		return this.#keepsStored() && this.#expectedDiskSize !== null && !this.#leavesFile();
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
	 * ({@link #waitForOpenFileClaim}).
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
	 * A loss of a session this manager already left changes nothing.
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
	 * ({@link #activeSwitch}).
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
		this.#expectStored(next);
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
	 * What a whole write of `body` to `target` states that it replaces. Every whole write takes it here, so a copy's
	 * body replaces nothing stored whichever way it came: it lands where no file is, or where a caller asked for it with
	 * {@link rewriteEntries}. Otherwise the store refuses it as a write conflict, whose recovery appends the entries the
	 * file lacks.
	 */
	#replacing(
		target: string,
		body: SessionFileBody,
		stored: { size: number | null; identity?: string } = {
			size: this.#expectedDiskSize,
			// A move renames the file, or copies it to another device, while a write can land at either path.
			identity: this.#sessionFileRelocating ? undefined : this.#expectedIdentity,
		},
	): SessionStorageWriteOptions {
		const onPublished = (identity: string | undefined): void => {
			body.identity = identity;
		};
		if (stored.size === null || !this.#keepsStored()) {
			return { expectedSize: stored.size, expectedIdentity: stored.identity, onPublished };
		}
		logger.warn("Kept a session copy's whole transcript from replacing the stored one", { sessionFile: target });
		return { expectedSize: null, onPublished };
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
		this.#expectFile(stored.size);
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
		const changed: NonNullable<ForeignEntries["changed"]> = [];
		let ownPatches: HeldPatchRecords | undefined;
		/** This manager's patch records the journal holds as a whole write writes them, with no patches. */
		const emptiedRecords = new Set<string>();
		/** Targets of this manager's patch records, compared once the whole journal is read. */
		const patchTargets: Array<{ entry: SessionEntry; loaded: SessionEntry; base: bigint }> = [];
		const compare = (entry: SessionEntry, stored: SessionEntry, base: bigint) => {
			const digest = readRecordDigest(stored);
			if (digest !== undefined && digest !== base) changed.push({ entry, stored, digest });
		};
		return {
			visit: raw => {
				if (ownJournal === undefined) {
					ownJournal = raw.type === "session" && raw.id === this.#sessionId;
					return ownJournal;
				}
				const entry = raw as SessionEntry;
				if (!this.#index.has(entry.id)) {
					// What the journal holds of it as a load reads it, should it be kept (see #storedBases).
					const digest = readRecordDigest(loadedForm(entry));
					if (digest !== undefined) this.#storedBases.set(entry, digest);
					foreign.push(entry);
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
				// The stored record of an entry both hold, as a load reads it, against what this manager last read or
				// wrote of it. A target of this manager's patch records is compared with their patches set, as a reader
				// of the journal holds it (see #notePatchedBases): the file holds its line as it was beside the record,
				// or, once a whole write emptied the record, the target as that write wrote it, which nothing is set on.
				ownPatches ??= this.#heldPatchRecords();
				if (ownPatches.records.has(entry.id) && isEntryPatchRecord(entry) && holdsNoPatches(entry.data)) {
					emptiedRecords.add(entry.id);
				}
				const base = sharedEntry && !isColdEntry(sharedEntry) ? this.#storedBases.get(sharedEntry) : undefined;
				if (sharedEntry && base !== undefined) {
					const loaded = loadedForm(entry);
					if (ownPatches.targets.has(entry.id)) patchTargets.push({ entry: sharedEntry, loaded, base });
					else compare(sharedEntry, loaded, base);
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
				for (const { entry, loaded, base } of patchTargets.splice(0)) {
					// Too deep to compare as the journal holds it (see readRecordDigest), whatever a patch sets.
					if (nestsDeeperThan(loaded, COMPARED_RECORD_LEVELS)) continue;
					const patches: EntryPatch[] = [];
					for (const [recordId, recordPatches] of ownPatches?.records ?? []) {
						if (emptiedRecords.has(recordId)) continue;
						for (const patch of recordPatches) if (patch.entryId === entry.id) patches.push(patch);
					}
					compare(entry, patches.length > 0 ? patchedCopy(loaded, patches) : loaded, base);
				}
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
					changed,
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
	 * whatever else the host changed. `identity` is the file at the path right
	 * before the read, so one that replaced it since is met as another. An
	 * entry both hold whose stored record changed is decided first
	 * ({@link #takeChangedShared}), so a patch record among them sets its
	 * fields on the value that stands. A title record among them can give
	 * the session its title ({@link #takeStandingTitle}).
	 */
	#adoptForeignEntries(found: ForeignEntries, diskSize: number, identity: string | undefined): void {
		// Foreign bytes have not passed the archive's content proof. Preserve
		// normal conflict recovery, but never mint archive lineage from their ids.
		this.#archiveLineage = undefined;
		if (found.changed?.length) this.#takeChangedShared(found.changed);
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
		this.#expectFile(diskSize, identity);
		this.#unreadFile = undefined;
		// A cold target is made whole without reading its images, and goes back to the store with the values
		// the records set, as `updateEntryBody` does; one that stays whole gets its images, as whole entries hold them.
		const hydrated: SessionEntry[] = [];
		const replayed = new Set<SessionEntry>();
		const targets = targetsNoting(wholeTargetsOf(this.#index, hydrated), replayed);
		const pruned = applyToolResultPrunes(kept, targets);
		const patched = applyEntryPatches(kept, targets);
		this.#noteChanged(replayed);
		// A replayed record changed them from their lines: they have no base until this manager writes them.
		for (const target of replayed) this.#storedBases.delete(target);
		for (const target of hydrated) {
			if (!convertToColdEntry(target, () => this.#openColdStore()))
				resolveBlobRefsInEntriesSync([target], this.#blobs);
		}
		if (pruned || patched) this.#noteBodyPatched(replayed);
		if (lacking) {
			this.#durable = durableFrontier(this.#entriesGeneration, this.#entries.length - lacking.length, diskSize);
		} else {
			this.#durable =
				found.extendsFrontier && durable && kept.length === found.foreign.length
					? durableFrontier(this.#entriesGeneration, found.shared + kept.length, diskSize)
					: undefined;
		}
		this.#takeStandingTitle(kept);
		if (kept.length > 0)
			logger.warn("Kept session entries another writer added", {
				sessionFile: this.#sessionFile,
				adopted: kept.length,
			});
	}

	/**
	 * Decide each entry both writers hold whose stored record changed since this manager last read or wrote it
	 * (`changed`, see {@link #storedBases}), by this manager's line of it as a whole write gives it now. The same as the
	 * stored record: both agree (an edit that gave the other writer's value, compared as the store masks both), and
	 * nothing changes. The base: only the other writer changed it, and its value is taken. Anything else: both did; the
	 * other writer's value stands too, and this session's edit is refused. A value is taken field by field
	 * ({@link takeStoredValue}): what both store alike stays as this session holds it, a secret the store masks and a
	 * field it omits included, and a marker in a taken text that this session's text of the entry stood for is put
	 * back as that text where the store masks that text again ({@link keepRestored}). A {@link rewriteEntries} in
	 * flight rejects with the refused edits once its write lands; with
	 * none in flight the persistence-error observers hear them ({@link #reportEditConflict}). A record whose type or
	 * parent is not the entry's stays as it is (an entry is not re-parented in place), and so do patch and prune
	 * records, which a whole write writes empty.
	 */
	#takeChangedShared(changed: NonNullable<ForeignEntries["changed"]>): void {
		const mask = this.storeMask();
		const taken: SessionEntry[] = [];
		const refused = new Map<string, SessionEntry>();
		for (const { entry, stored, digest } of changed) {
			if (stored.type !== entry.type || stored.parentId !== entry.parentId || isColdEntry(entry)) continue;
			// Too deep to compare as the stored record is (see readRecordDigest): this session's copy stays.
			if (nestsDeeperThan(entry, COMPARED_RECORD_LEVELS)) continue;
			if (
				entry.type === "custom" &&
				(entry.customType === ENTRY_PATCH_CUSTOM_TYPE || entry.customType === TOOL_RESULT_PRUNE_CUSTOM_TYPE)
			) {
				continue;
			}
			const line = this.#lineFor(entry, mask, true).slice(0, -1);
			const ours = storedRecordDigest(line);
			if (ours !== digest) {
				if (ours !== this.#storedBases.get(entry)) refused.set(entry.id, structuredCloneDeep(entry));
				const oursStored: unknown = JSON.parse(line);
				const values = new Map<string, string | undefined>();
				if (mask && line.includes(MARKER_PREFIX)) noteMarkedValues(entry, oursStored, mask, values);
				const plain = takeStoredValue(entry, oursStored, stored, value => value);
				let merged = plain;
				if (values.size > 0) {
					// A marker goes back to this session's text only where the store masks that text again: in a
					// text the store keeps as it is (an id) the whole write would store the secret itself.
					const restored = takeStoredValue(entry, oursStored, stored, value => unmarked(value, values));
					merged = keepRestored(restored, plain, this.#storedFormOf(restored as FileEntry, mask, true));
				}
				const fields = entry as unknown as Record<string, unknown>;
				for (const key of Object.keys(fields))
					if (!isRecord(merged) || !Object.hasOwn(merged, key)) delete fields[key];
				if (isRecord(merged)) for (const key of Object.keys(merged)) setOwn(fields, key, merged[key]);
				taken.push(entry);
			}
			this.#storedBases.set(entry, digest);
		}
		if (taken.length > 0) {
			this.#noteChanged(taken);
			this.#noteBodyChanged(taken);
			this.#index.recheckBranchFacts(taken);
			logger.warn("Took another writer's values of session entries both hold", {
				sessionFile: this.#sessionFile,
				taken: taken.length,
				refused: refused.size,
			});
		}
		if (refused.size === 0) return;
		if (this.#editConflictSinks.size === 0) {
			this.#reportEditConflict(
				new SessionEntryEditConflictError(new Map([...refused].map(([id, edit]) => [id, [edit]]))),
			);
			return;
		}
		for (const sink of this.#editConflictSinks) {
			for (const [id, edit] of refused) {
				const edits = sink.get(id);
				if (edits) edits.push(edit);
				else sink.set(id, [edit]);
			}
		}
	}

	/**
	 * Tell the persistence-error observers of in-place edits a whole read refused; with none registered, the next one
	 * registered hears them ({@link onPersistenceError}), so a refusal no caller rejects with is never lost unheard.
	 */
	#reportEditConflict(error: SessionEntryEditConflictError): void {
		if (this.#persistenceErrorCallbacks.size === 0) this.#unheardEditConflicts.push(error);
		for (const observer of this.#persistenceErrorCallbacks)
			this.#invokePersistenceObserver(observer, error, Date.now());
	}

	/**
	 * The patches this manager's patch records still hold (one appended since its last whole write, one a load or an
	 * adoption replayed), by record id in record order, as the store writes them: what a reader of the journal sets on
	 * each target's line while the journal holds the record so. A cold record is left out: none this manager appended
	 * since its last whole write is cold.
	 */
	#heldPatchRecords(): HeldPatchRecords {
		const records = new Map<string, readonly EntryPatch[]>();
		const targets = new Set<string>();
		let mask: SessionStoreMask | null | undefined;
		for (const entry of this.#entries) {
			if (!isEntryPatchRecord(entry) || isColdEntry(entry) || holdsNoPatches(entry.data)) continue;
			mask ??= this.storeMask();
			const stored = JSON.parse(this.#lineFor(entry, mask)) as { data?: unknown };
			if (!isEntryPatchData(stored.data)) continue;
			const patches = stored.data.patches as readonly EntryPatch[];
			records.set(entry.id, patches);
			for (const patch of patches) targets.add(patch.entryId);
		}
		return { records, targets };
	}

	/**
	 * Before `apply` sets patch fields on `targets` for a patch record this manager appends, and after: a target whose
	 * line was its base (no in-place edit of it unwritten) takes the patched line as its base, which the foreign scan
	 * compares with the file's record with the record's patches set ({@link #foreignEntryScan}); any other target has
	 * none until this manager writes it, as an in-place edit and a patch on one entry, both unwritten, cannot be told
	 * apart from the base.
	 */
	#notePatchedBases(targets: readonly SessionEntry[], apply: () => void): void {
		const mask = this.storeMask();
		const digestOf = (target: SessionEntry) => storedRecordDigest(this.#lineFor(target, mask, true).slice(0, -1));
		const unedited = new Set<SessionEntry>();
		for (const target of targets) {
			const base = this.#storedBases.get(target);
			if (base !== undefined && !isColdEntry(target) && digestOf(target) === base) unedited.add(target);
		}
		apply();
		for (const target of targets) {
			if (unedited.has(target)) this.#storedBases.set(target, digestOf(target));
			else this.#storedBases.delete(target);
		}
	}

	/**
	 * Take the title that another writer's title records among `kept` give, as {@link setSessionName} took each when
	 * its writer set it: a user rename replaces an auto title and an older user rename, an auto title replaces only an
	 * older title that is no user's. The record's time decides, not its place in the journal, which a recovery can
	 * reorder; a title this manager holds without a readable time is older than any record. A record whose title,
	 * source or time cannot be a title's counts as none ({@link isTitleRecord}).
	 *
	 * Only the live title and the header change, and the recent-sessions title index when the title does. The next
	 * write of the slot (on SQL storage, the stored title) stores the title: a whole write (a /move, a batch,
	 * `rewriteEntries`, a refused write's recovery), or a title this manager sets, which writes the slot after its
	 * record. An append writes no slot: a writer that set the record set its slot too, and the title of one that wrote
	 * only the record (a hand edit) waits for that next write.
	 */
	#takeStandingTitle(kept: readonly SessionEntry[]): void {
		let taken: TitleChangeEntry | undefined;
		for (const entry of kept) {
			if (isTitleRecord(entry) && (!taken || outranksTitle(entry, taken.source, Date.parse(taken.timestamp))))
				taken = entry;
		}
		if (!taken) return;
		const heldAt = Date.parse(this.#titleUpdatedAt || this.#header.timestamp);
		if (this.#sessionName !== undefined && !outranksTitle(taken, this.#titleSource, heldAt)) return;
		this.#titleUpdatedAt = new Date(Date.parse(taken.timestamp)).toISOString();
		if (taken.title === this.#sessionName && taken.source === this.#titleSource) return;
		this.#sessionName = taken.title;
		this.#titleSource = taken.source;
		this.#header.title = taken.title;
		this.#header.titleSource = taken.source;
		if (taken.source === "user") this.#titleRevision++;
		// The recent-sessions title index follows, as a rename's does (setSessionName).
		if (this.#persist && this.#storage instanceof FileSessionStorage && !this.#header.origin) {
			recordMaskedHistory(this, taken.title, "title", stored => recordSessionTitle(this.#sessionId, stored));
		}
		this.#notifySessionNameListeners();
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
			// A character has at most four bytes, so a chunk ends inside one at most three bytes in. Whatever still does
			// not fit is no UTF-8, or the file ends before it by now.
			const shortest = Math.max(position + 1, end - 3);
			while (end >= shortest) {
				try {
					chunk = this.#storage.readTextRangeSync(sessionFile, position, end);
				} catch {
					return false;
				}
				if (Buffer.byteLength(chunk, "utf8") === end - position) break;
				end--;
			}
			if (chunk === undefined || end < shortest) return false;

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
				if (holdsOldResumeRecord(record)) keepStoredSize(record, Buffer.byteLength(line, "utf8"));
				dropOldResumeRecord(record);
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
				const digest = readRecordDigest(loadedForm(record));
				if (digest !== undefined) this.#storedBases.set(record, digest);
				foreign.push(record);
				foreignIds.add(record.id);
			}
			partial = records.slice(start);
			position = end;
		}
		// A record the other writer has not finished would otherwise join the next append's first line.
		if (partial.length > 0) return false;
		resolveBlobRefsInEntriesSync(foreign, this.#blobs);
		this.#adoptForeignEntries(
			{ foreign, at: shared, shared, extendsFrontier: true },
			storedSize,
			this.#expectedIdentity,
		);
		return this.#durable !== undefined;
	}

	/**
	 * A reload found another session in the journal of the live one, or no journal, and adopts nothing. The size this
	 * manager expects can still be the file's, and the next append would then go into that other session: look at the
	 * file now, as a write conflict does, and store the live transcript in the sibling it moves to.
	 */
	async #leaveReplacedJournal(): Promise<void> {
		const file = this.#sessionFile;
		if (!file || this.#exclusiveStop) return;
		const next = await this.#readSessionFileBack(file);
		if (next !== undefined && next !== file && next === this.#sessionFile) await this.#rewriteAtomically();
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
		if (!contested) return undefined;
		if (recoveries >= MAX_WRITE_CONFLICT_RECOVERIES) return this.#leaveContestedFile();
		for (let reads = 1; ; reads++) {
			const identity = sessionFileIdentity(this.#storage, contested);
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
				this.#expectFile(null);
				this.#oversizedLines = new Set();
				this.#durable = undefined;
				return contested;
			}
			const found = scan.found();
			if (!found) return this.#moveOffSessionFile("replaced");
			resolveBlobRefsInEntriesSync(
				[...found.foreign, ...(found.changed ?? []).map(each => each.stored)],
				this.#blobs,
			);
			this.#adoptForeignEntries(found, scan.bytes(), identity);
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
	 * it loads ({@link #activeSwitch}). A file met where none was expected is
	 * only ever taken as this manager's own first publish
	 * ({@link #recoverOwnFirstPublish}).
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
		if (recoveries >= MAX_WRITE_CONFLICT_RECOVERIES) return this.#leaveContestedFile();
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
		const epoch = this.#diskEpoch;
		let scan = this.#foreignEntryScan();
		let identity: string | undefined;
		for (let reads = 1; ; reads++) {
			identity = sessionFileIdentity(this.#storage, contested);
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
				this.#expectFile(null);
				this.#oversizedLines = new Set();
				this.#durable = undefined;
				return contested;
			}
		}
		if (this.#diskEpoch !== epoch || this.#sessionFile !== contested) return this.#sessionFile;
		const found = scan.found();
		if (!found) return this.#moveOffSessionFile("replaced");
		await resolveBlobRefsInEntries(
			[...found.foreign, ...(found.changed ?? []).map(each => each.stored)],
			this.#blobs,
		);
		if (this.#diskEpoch !== epoch || this.#sessionFile !== contested) return this.#sessionFile;
		// An append during the await may have moved the frontier past what was read; the retry republishes.
		this.#adoptForeignEntries({ ...found, extendsFrontier: false }, scan.bytes(), identity);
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
	 * nothing more, its old path least of all. A subagent transcript moves under
	 * the variable too, off a file that is no longer its own (`replaced`, `contested`) and as a fork
	 * (`place`: the directory to fork into and the session its header names as parent).
	 *
	 * The artifact copy runs in the background so a move never blocks the turn
	 * loop on a large artifacts directory; the sibling's artifact manager waits
	 * for it before scanning ids or resolving spills, and flush/close
	 * await it. Returns the sibling.
	 *
	 * The session moved off is recorded as left (see {@link getLeftSessions}), unless `recordLeft` is false: a
	 * switch that loaded a session another process holds never had it, so nothing of its own is there.
	 */
	#moveOffSessionFile(
		reason: SessionPersistenceNotice["reason"],
		detail: ExclusiveStopDetail = {},
		place?: { dir: string; parentSession: string },
		{ recordLeft = true }: { recordLeft?: boolean } = {},
	): string | undefined {
		const from = this.#sessionFile as string;
		// A subagent's id is never the one the launcher named. It runs under its session's lease, though: once another
		// process holds that, the whole process stops.
		if (isSessionExclusive() && !place && (reason === "open-elsewhere" || this.#leaseId() === this.#sessionId)) {
			this.#stopExclusive(reason, detail);
			return undefined;
		}
		const previousSessionId = this.#sessionId;
		if (recordLeft) this.#recordLeftSession(previousSessionId, from);
		const timestamp = nowIso();
		this.#movedOffSessionIds.push(previousSessionId);
		this.#sessionId = mintSessionId();
		this.#leaselessWritable.add(this.#sessionId);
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
		// A switch loading its new file leaves this sibling, not the session moved off (see #activeSwitch).
		if (this.#activeSwitch) this.#activeSwitch.left = { id: this.#sessionId, file: to };
		this.#expectFile(null);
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
		this.#noticeSessionIds.set(notice, previousSessionId);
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
		using _writer = this.#moveWriter.enter();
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
		if (writer) {
			const closing = writer.close();
			(this.#detachedWriterCloses ??= new Set()).add(closing);
			void closing.catch(() => {}).finally(() => this.#detachedWriterCloses?.delete(closing));
		}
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
		this.#enterUnsent();
		this.#unsentRefusals++;
		if (!this.#diskFailureLogged) {
			this.#diskFailureLogged = true;
			this.#unsentReported = true;
			logger.error("Session persistence became indeterminate.", {
				sessionFile: this.#sessionFile,
				error: error.message,
				reason: sessionRefusalReason(error),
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

	/**
	 * Announce the withheld entries that storage has confirmed. An open atomic batch announces them itself, at its end.
	 * Also wakes a confirm that waits for storage to confirm entries ({@link #untilEntriesConfirmed}).
	 */
	#notifyStoredEntries(): void {
		const signal = this.#storedEntriesSignal;
		this.#storedEntriesSignal = undefined;
		signal?.resolve();
		const withheld = this.#pendingDurabilityNotifications;
		if (withheld.length === 0 || this.#atomicEntryBatch) return;
		const durable = this.#durable;
		if (durable?.generation !== this.#entriesGeneration) return;
		const waiting = withheld.findIndex(entry => this.#entries.lastIndexOf(entry) >= durable.confirmed);
		const stored = withheld.splice(0, waiting === -1 ? withheld.length : waiting);
		for (const entry of stored) this.#notifyEntryAppended(entry);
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
		this.#enterUnsent();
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
			this.#clearDiskError("stored");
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
	 */
	async #publishAuthoritativeBody(
		sessionFile: string,
		operationError: Error,
		commitGuard?: () => boolean,
		recoveries = 0,
	): Promise<void> {
		// A subagent transcript whose parent's lease it cannot hold publishes under the parent's sibling.
		if (sessionFile === this.#sessionFile && this.#holdForParentMove()) {
			throw new SessionLeaseLostError(sessionFile, this.#leaseId());
		}
		let target = sessionFile;
		if (this.#appendsOnly()) {
			if (await this.#appendLacking(sessionFile, operationError)) return;
			target = this.#sessionFile ?? sessionFile;
		}
		const leaves = target === this.#sessionFile ? this.#leavesFile() : undefined;
		if (leaves) {
			const sibling = this.#moveOffSessionFile(leaves);
			// A session that stops instead publishes nothing more, at its old path least of all.
			if (!sibling) throw new SessionLeaseLostError(sessionFile, this.#leaseId());
			target = sibling;
		}
		const body = this.#serializeBody();
		// Storage asks the guard last right before it publishes, so its last answer says whether the body landed.
		let refused = false;
		const guard =
			commitGuard &&
			(() => {
				refused = !commitGuard();
				return !refused;
			});
		const options = { ...this.#replacing(target, body), commitGuard: guard };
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
				return this.#publishAuthoritativeBody(sibling, operationError, commitGuard, recoveries + 1);
			}
			const retryPath = await this.#recoverFromWriteConflict(error, recoveries);
			if (retryPath) {
				return this.#publishAuthoritativeBody(retryPath, operationError, commitGuard, recoveries + 1);
			}
			if (error instanceof SessionLeaseFenceTimeoutError) throw error;
			// The store fails a write whose lines changed between its passes before it replaces anything: there is
			// nothing to read back. A close latches it as the refusal it is (#noteDiskFailure keeps the session queued
			// for the next landed write), a held copy's send keeps its hold (#appendHeld), and a live session's repair
			// latches it as indeterminate, as it does every failure of the repair.
			if (error instanceof SessionBodyLinesChangedError) throw error;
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
		this.#recordPublish(
			body.stamp,
			body.bytes,
			body.oversizedLines,
			target === this.#sessionFile,
			body.identity,
			target,
		);
		if (target === this.#sessionFile) {
			if (this.#released) this.#materializeOwnFreshBreadcrumb();
			else this.#materializeBreadcrumb();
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
			managed: true,
			expectedIdentity: this.#expectedIdentity,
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

	/**
	 * The stored line of `entry`, without its patches when `withoutPatches`: a
	 * cold entry's whole form read back from its record, masked with `mask` in
	 * that form, so the store gets the same bytes whether the entry is cold or
	 * whole ({@link maskSessionEntry}). An `entry_patch` record stays one line,
	 * each of its patches masked by the rules of the entry this manager holds
	 * under its id ({@link maskEntryPatchRecord}). A shake record names where its
	 * passages lie in the masked texts of the entries before it ({@link maskShakeRecord}).
	 */
	#lineFor(entry: FileEntry, mask = this.storeMask(), withoutPatches = false): string {
		return `${persistedEntryText(this.#storedFormOf(entry, mask, withoutPatches), this.#blobs)}\n`;
	}

	/** The record {@link #lineFor} serializes for `entry`: masked, before blobs are stored apart and text is written. */
	#storedFormOf(entry: FileEntry, mask: SessionStoreMask | null, withoutPatches: boolean) {
		const record = coldEntryForPersistence(entry);
		const read = record ?? entry;
		const source = withoutPatches ? withoutEntryPatches(read) : read;
		const form = record === undefined ? "live" : "record";
		return isEntryPatchRecord(source)
			? maskEntryPatchRecord(source, this.#index, mask, form)
			: isShakeRecord(source)
				? maskShakeRecord(source, () => this.#index.pathTo(source.parentId), mask)
				: maskSessionEntry(source, mask, form);
	}

	/**
	 * Record that the session file (when `atSessionFile`) now holds the body
	 * serialized as `stamp`, `bytes` long, in the file `identity`. Only a body
	 * serialized from the live entry array moves the durable frontier; one that also carries every later
	 * change settles pending content and a latched failure. While a rewrite a
	 * PostgreSQL lease fence timeout refused is owed, a body that carries every
	 * content change settles the pending content even when entries recorded
	 * since still wait for their append. A body published at `publishedAt`, the
	 * destination of a move under way, gives its entries their bases too: that
	 * file is the session file once the move repoints it.
	 */
	#recordPublish(
		stamp: SessionBodyStamp,
		bytes: number,
		oversizedLines: ReadonlySet<string>,
		atSessionFile: boolean,
		identity?: string,
		publishedAt?: string,
	): void {
		this.#expectFile(bytes, identity);
		this.#unansweredFirstPublishes = undefined;
		this.#oversizedLines = new Set(oversizedLines);
		SessionManager.#storeAccepted(this.#storage, this);
		this.#parentLeaseRefusedFile = undefined;
		const { digests } = stamp;
		stamp.digests = undefined;
		const atMoveDestination = publishedAt !== undefined && publishedAt === this.#sessionFileRelocating?.dest;
		if (digests && (atSessionFile || atMoveDestination) && stamp.generation === this.#entriesGeneration) {
			// What the file holds of each entry now, the base a whole read after another writer's write is told by,
			// taken in slices with turns of the event loop between them; reads answer at once (see StoredBases).
			this.#storedBases.addLater(digests);
		}
		if (atSessionFile && stamp.prefix === this.#titleSlotLine() + this.#lineFor(this.#header)) {
			this.#headUnstored = false;
			this.#headOwed = false;
		}
		if (!atSessionFile || stamp.generation !== this.#entriesGeneration) {
			this.#durable = undefined;
			return;
		}
		const emptiedPatchRecords: SessionEntry[] = [];
		for (let index = 0; index < stamp.entryCount; index++) {
			const entry = this.#entries[index]!;
			// A whole body writes each patch record empty (`withoutEntryPatches`): its patches are in their targets'
			// lines. The record this manager holds takes the same form, so its readers agree with the file's.
			if (isEntryPatchRecord(entry) && !holdsNoPatches(entry.data)) {
				(entry as WritableEntry<CustomEntry>).data = { patches: [] };
				emptiedPatchRecords.push(entry);
				this.#notePublished(entry);
			}
		}
		if (emptiedPatchRecords.length > 0) this.#entryChanges.notePatched(emptiedPatchRecords);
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
			if (allEntries) this.#clearDiskError("stored");
		}
		this.#notifyStoredEntries();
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
	 * {@link #hasUnsavedEntries} for the first `count` entries of the entry array of `generation`, not for an entry
	 * recorded after them; once that array was replaced, for every entry of the live one.
	 */
	#hasUnsavedEntriesOf(generation: number, count: number): boolean {
		if (generation !== this.#entriesGeneration) return this.#hasUnsavedEntries();
		const durable = this.#durable;
		return !(durable?.generation === generation && durable.issued >= count) && this.#shouldHaveSessionFile();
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
		if (this.#storage instanceof FileSessionStorage) {
			const identity = sessionFileIdentity(this.#storage, sessionFile);
			if (!(await fileMatchesLines(sessionFile, body.lines))) return false;
			body.identity = identity;
			return true;
		}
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
	 * `onReject` gets the error of a publish the backend rejected, whichever
	 * publish is the latest.
	 */
	#confirmDeferredPublish(
		sessionFile: string,
		generation: number,
		onConfirm: () => void,
		onReject: (error: unknown) => void,
	): void {
		const confirmed = this.#storage.confirmWrites?.(sessionFile);
		this.#unconfirmedPublishPath = confirmed ? sessionFile : undefined;
		if (!confirmed) {
			return;
		}
		void confirmed
			.then(() => {
				if (generation !== this.#deferredPublishGen) return;
				this.#unconfirmedPublishPath = undefined;
				this.#queuedConflictRecoveries = 0;
				onConfirm();
			})
			.catch(err => {
				onReject(err);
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
						this.#expectStored(sessionFile);
					} catch {
						// Backend unreadable: leave the record for the next write to re-establish.
					}
				}
				this.#noteDiskFailure(err);
			});
	}

	/** The title as it is now, masked for the store. */
	#storedTitle(mask = this.storeMask()): SessionTitleUpdate {
		return maskTitleUpdate(
			{
				title: this.#sessionName,
				source: this.#titleSource,
				updatedAt: this.#titleUpdatedAt || this.#header.timestamp,
			},
			mask,
		);
	}

	#titleSlotLine(mask = this.storeMask()): string {
		return serializeTitleSlot(this.#storedTitle(mask));
	}

	/** Serialize the whole file lazily, retaining only one JSONL record at a time. */
	#serializeBody(): SessionFileBody {
		const mask = this.storeMask();
		const titleLine = this.#titleSlotLine(mask);
		const headerLine = this.#lineFor(this.#header, mask);
		const entries = this.#entries;
		const entryCount = entries.length;
		const manager = this;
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
				let bytesSinceGc = 0;
				// The bases a publish of this pass records (#recordPublish).
				const digests = new Map<SessionEntry, bigint>();
				stamp.digests = digests;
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
					const line = withLoopPhase("session.rewrite", () => manager.#lineFor(entry, mask, true));
					digests.set(entry, storedRecordDigest(line.slice(0, -1)));
					const lineBytes = Buffer.byteLength(line, "utf8");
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
		try {
			const leaves = this.#leavesFile();
			if (leaves) {
				const sibling = this.#moveOffSessionFile(leaves);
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
			// A store that publishes later (`defersSyncPublish`, SQL storage) only queues this publish, so a body built
			// here stores nothing sooner, and building it stops the event loop for seconds per GB of transcript. The
			// asynchronous rewrite builds and sends it with turns of the event loop between its windows, with the
			// entries recorded until then; flush, close and the exit wait for it as they wait for a queued publish.
			// Not during a move, whose writes go to the live relocation path, nor while this manager's own atomic
			// publish is under way: this rewrite supersedes that one below, and a queued one would join it instead.
			if (this.#storage.defersSyncPublish && livePath === null && this.#atomicRewriteFenceEpoch === null) {
				this.#fileIsCurrent = false;
				this.#rewriteRequired = true;
				this.#queueWholeRewrite(wait);
				return;
			}
			let body = this.#serializeBody();
			// This manager's own atomic publish in flight: the store's index already holds its body.
			const atomicInFlight = this.#atomicRewriteFenceEpoch !== null;
			this.#diskEpoch++;
			this.#diskTail = Promise.resolve();
			this.#closeWriterEventually();
			for (let recoveries = 0; ; recoveries++) {
				try {
					const options = this.#replacing(targetPath, body);
					if (this.#storage.writeLinesSync) this.#storage.writeLinesSync(targetPath, body.lines, options);
					else this.#storage.writeTextSync(targetPath, Array.from(body.lines).join(""), options);
					break;
				} catch (err) {
					const retryPath = this.#recoverFromWriteConflictSync(err, recoveries);
					if (retryPath) {
						targetPath = retryPath;
						if (this.#appendsOnly()) {
							this.#queueWholeRewrite(wait);
							return;
						}
						body = this.#serializeBody();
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
				const publishPath = targetPath;
				this.#confirmDeferredPublish(
					publishPath,
					generation,
					() => {
						// The manager switched to another session since: this body
						// says nothing about the current session's file.
						if (publishPath !== this.#sessionFile && !this.#sessionFileRelocating) return;
						this.#recordPublish(
							stamp,
							bytes,
							oversizedLines,
							publishPath === this.#sessionFile,
							undefined,
							publishPath,
						);
						if (publishPath !== this.#sessionFile) return;
						this.#fileIsCurrent = true;
						this.#materializeBreadcrumb();
						this.#hasTitleSlot = true;
						// Entries that raced the unconfirmed publish follow it as one append (rvEW).
						// A sealed manager leaves that write to close().
						if (this.#hasUnsavedEntries()) {
							if (this.#released) this.#closeOwesPublish = true;
							else this.#appendToCurrentSessionFile();
						}
					},
					error => this.#noteUnansweredFirstPublish(publishPath, body, error),
				);
				return;
			}
			this.#recordPublish(
				body.stamp,
				body.bytes,
				body.oversizedLines,
				targetPath === this.#sessionFile,
				body.identity,
				targetPath,
			);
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
		} catch (err) {
			// The durable frontier still describes the file, so a later append
			// restores whatever this rewrite carried without republishing.
			this.#noteDiskFailure(err);
		}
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
		// A publish now would state the size the recovery is reading again.
		if (!queuedRecovery && this.#queuedConflictRecovery) await this.#queuedConflictRecovery;
		if (this.#appendsOnly()) {
			const sessionFile = this.#sessionFile;
			const refusal = new SessionWriteConflictError(sessionFile, this.#expectedDiskSize, null);
			const appended = await this.#scheduleDiskWork(() => this.#appendLacking(sessionFile, refusal, mayStart));
			if (appended !== false) return;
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
				const leaves = this.#leavesFile();
				if (leaves && !this.#moveOffSessionFile(leaves)) return "skipped";
				const sessionFile = this.#sessionFile;
				if (!sessionFile) return "skipped";
				if (this.#diskEpoch !== epoch) return "skipped";
				const body = this.#serializeBody();
				const options = {
					...this.#replacing(sessionFile, body),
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
						this.#expectFile(body.bytes, body.identity);
						this.#oversizedLines = new Set(body.oversizedLines);
						this.#durable = undefined;
						throw error;
					}
				}
				if (this.#diskEpoch !== epoch) {
					try {
						if (await this.#bodyMatchesStorage(sessionFile, body)) {
							this.#recordPublish(body.stamp, body.bytes, body.oversizedLines, true, body.identity);
							if (
								this.#released &&
								sessionFile === this.#sessionFile &&
								this.#allEntriesHandedToStorage() &&
								!this.#rewriteRequired
							) {
								this.#materializeOwnFreshBreadcrumb();
							}
						}
					} catch {
						// A superseding rewrite owns the durability record when its body cannot be read back.
					}
					return "skipped";
				}
				this.#recordPublish(body.stamp, body.bytes, body.oversizedLines, true, body.identity);
				if (
					// Entries recorded meanwhile may follow the body as one append.
					this.#atomicRewriteDirty &&
					this.#appendEntriesRecordedSince(sessionFile, body.stamp)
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
		if (this.#atomicEntryBatch && !this.#atomicEntryBatch.appendOnly) {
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
				this.#storage.withSessionFileLockSync(this.#sessionFile, () => this.#appendToCurrentSessionFile(), {
					inPlace: true,
				});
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
			if (this.#authoritativeRepair || !this.#moveUnderWay) this.#atomicRewriteDirty = true;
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
	 * file, which no other live process owns and no other file replaced,
	 * measures exactly what it issued.
	 * Entries another writer appended past it are adopted first when the
	 * bytes past it are this manager's next entries followed only by them, so
	 * this manager's entries follow them instead of a republish writing them
	 * first.
	 */
	#frontierMatchingSessionFile(): DurableFrontier | undefined {
		const sessionFile = this.#sessionFile;
		const durable = this.#durable;
		if (!sessionFile || durable?.generation !== this.#entriesGeneration || this.#leavesFile()) return undefined;
		let storedSize: number;
		try {
			const stored = this.#storage.statSync(sessionFile);
			const lookAgain = (): string | undefined => this.#storage.statSync(sessionFile).identity;
			if (namesAnotherFile(this.#expectedIdentity, stored.identity, lookAgain)) return undefined;
			storedSize = stored.size;
		} catch {
			// Absent or unreadable: nothing on disk is known, and a rewrite restores the journal unless its directory went too.
			return this.#writer?.removedWithDirectory?.() ? durable : undefined;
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
						line = this.#lineFor(entry);
						this.#storedBases.set(entry, storedRecordDigest(line.slice(0, -1)));
						lineBytes = Buffer.byteLength(line, "utf8");
						if (lineBytes > TRANSCRIPT_READ_CAP) this.#oversizedLines.add(entry.id);
					}
					if (bytes > 0 && bytes + lineBytes > SESSION_TAIL_APPEND_CHUNK_BYTES) break;
					chunk += line;
					bytes += lineBytes;
					line = undefined;
				}
				this.#appendTailChunk(writer, durable, from, to, chunk, bytes);
				from = to;
			}
		} catch (err) {
			const missing = err instanceof SessionFileMissingError;
			if (missing || (err instanceof SessionWriteConflictError && !this.#storage.defersSyncPublish)) {
				// Deleted or replaced from outside while open. Republish every entry now: waiting
				// for the next write would leave this one only in memory if the
				// session ends first.
				logger.warn(`Session file was ${missing ? "deleted" : "replaced"} while open; writing the session whole`, {
					sessionFile: err.path,
				});
				this.#rewriteSynchronously();
				return;
			}
			this.#noteDiskFailure(err);
		}
		// Once every chunk is out: an observer can append an entry of its own.
		this.#notifyStoredEntries();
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
			if (end === this.#entries.length && !this.#rewriteRequired) this.#clearDiskError("stored");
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
				if (durable.confirmed === this.#entries.length && !this.#rewriteRequired) this.#clearDiskError("stored");
				SessionManager.#storeAccepted(this.#storage, this);
				this.#parentLeaseRefusedFile = undefined;
				this.#notifyStoredEntries();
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
	async #persistTitleChangeEntry(entry: TitleChangeEntry): Promise<void> {
		if (!this.#persist || !this.#sessionFile) return;
		this.#appendToSessionFile(entry);
		if (!this.#shouldHaveSessionFile()) return;
		const drop = this.#pendingDropOfSessionFile();
		if (drop) {
			drop.titleHeld = true;
			return;
		}
		// An append-only batch writes no slot, so it stores the title once its own record is stored.
		if (this.#atomicEntryBatch?.appendOnly) {
			this.#atomicEntryBatch.titleHeld = true;
			return;
		}
		// A batch's or a move's own full rewrite publishes the slot, and while an
		// entry is missing from storage a full rewrite would only fail again.
		if (this.#atomicEntryBatch || this.#sessionFileRelocating || this.#hasUnsavedEntries()) {
			this.#headUnstored = true;
			this.#rewriteRequired = true;
			return;
		}
		await this.#storeTitle();
	}

	/** Store the title in its slot, or with the whole file where the file has no slot. */
	async #storeTitle(): Promise<void> {
		if (!this.#hasTitleSlot) {
			await this.#rewriteHead();
			return;
		}
		await this.#writeTitleSlot();
	}

	/**
	 * Write the title into its slot in place on the disk queue; when that fails, rewrite the whole file. The title is
	 * the one of the moment it is written: two that were set meanwhile can reach this out of order.
	 */
	async #writeTitleSlot(): Promise<void> {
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
					await this.#storage.updateSessionTitle(sessionFile, this.#storedTitle());
					return false;
				} catch {
					this.#headUnstored = true;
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
		this.#clearDiskError("left");
		this.#parentLeaseRefusedFile = undefined;
		this.#expectFile(null);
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
		this.#leaselessWritable.add(this.#sessionId);
		this.#movedOffSessionIds = [];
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
		this.#pendingDurabilityNotifications = [];
		this.#entryIndexes = freshEntryIndexes(this.#entries);
		this.#recooled = undefined;
		this.#recoolCandidates.clear();
		this.#storedEntries = undefined;
		this.#journal = {};
		this.#index.clear();
		this.#resetColdCut(undefined, false);
		this.#fileIsCurrent = false;
		this.#rewriteRequired = false;
		this.#headUnstored = false;
		this.#headOwed = false;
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
				const claimed = this.#claimSession();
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
		this.#adoptHeader(header);
		this.#entries = entries;
		this.#loadRevision++;
		warnRepairedMessages(normalizeLoadedMessages(entries));
		// Entries that replace the session's whole: the index starts afresh.
		this.#index.clear();
		this.#reindexEntries();
	}

	/** Index `#entries` again after they changed as a whole; the cut is computed again at the next context build. */
	#reindexEntries(): void {
		this.#index.rebuild(this.#entries);
		this.#startRenote();
		this.#coldCutStale = true;
		this.#recooled = undefined;
		this.#recoolCandidates.clear();
		this.#uncheckedChanges.clear();
	}

	/** Take the session's identity and title from a loaded `header`. */
	#adoptHeader(header: SessionHeader): void {
		this.#header = header;
		if (header.id !== this.#sessionId) this.#movedOffSessionIds = [];
		this.#sessionId = header.id;
		this.#sessionName = header.title;
		this.#titleSource = header.titleSource;
		this.#titleUpdatedAt = header.timestamp;
	}

	/**
	 * Start over with `store` as the cold store: the cut is computed again, for
	 * no model yet, at the next context build when `stale`, else once a trigger
	 * marks it stale. A cut that is not stale is the one the load applied, for
	 * no model, to the entries it read (a cleared session holds none). A load
	 * keeps no drawn window whole ({@link keepDisplayWindowWhole}), so while a
	 * window is kept the cut is stale and the next build applies it.
	 */
	#resetColdCut(store: ColdEntryStore | undefined, stale: boolean): void {
		this.#adoptColdStore(store);
		this.#coldCutModel = undefined;
		this.#coldCutStale = stale || this.#displayWindowMessages !== undefined;
		if (this.#coldCutStale || !this.#coldStoreEnabled) {
			this.#appliedCut = undefined;
		} else {
			const rules = this.#coldRulesFor(this.#index.branchView(), undefined, this.#index.branchFacts());
			this.#appliedCut = appliedCutOf(rules);
		}
		this.#uncheckedChanges.clear();
		this.#recooled = undefined;
		this.#recoolCandidates.clear();
	}

	/** Make `store` the one new cold entries go to, holding it in place of the previous one. */
	#adoptColdStore(store: ColdEntryStore | undefined): void {
		if (store === this.#coldStore) return;
		this.#unsubscribeColdStoreNotice?.();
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
		this.#coldStoreBytesChecked = 0;
		// Entries cold in the previous store note their hydrations there, out of reach of the next re-cool.
		this.#recooled = undefined;
		this.#unsubscribeColdStoreNotice = store?.onNotice(this.#coldStoreNoticeListener);
		if (store) {
			for (const notice of store.notices) this.#notifyColdStoreNotice(notice);
		}
	}

	/**
	 * Rewrite the cold store without the records that no entry names, and
	 * make the new store the one new cold entries go to ({@link compactColdStore}).
	 * A check reads every entry, so it runs only after the store has grown by
	 * an eighth since the last check. Only a store that no other manager holds
	 * is rewritten: a clone that shares the entries would then read them from a
	 * store that only this manager holds, and this manager's close closes it.
	 */
	#compactColdStore(): void {
		const store = this.#coldStore;
		if (!store?.writable || store.holders !== 1) return;
		if (store.bytes - this.#coldStoreBytesChecked < store.bytes / 8) return;
		this.#coldStoreBytesChecked = store.bytes;
		const compacted = compactColdStore(this.#entries, store);
		if (!compacted) return;
		// Not #adoptColdStore: the re-cool candidates and the changes not yet
		// checked stay, and a failed close that left the store open for these
		// entries must close the store that they now name.
		compacted.retain();
		this.#coldStore = compacted;
		this.#coldStoreBytesChecked = compacted.bytes;
		// New records go to the new store, whose warnings this manager reports from now on.
		this.#unsubscribeColdStoreNotice?.();
		this.#unsubscribeColdStoreNotice = compacted.onNotice(this.#coldStoreNoticeListener);
		for (const notice of compacted.notices) this.#notifyColdStoreNotice(notice);
		store.release(false);
		// An entry whose slots could not move stays cold in the old store and notes its hydration there, out of
		// reach of the next re-cool, which therefore decides every entry.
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
			this.#compactColdStore();
			return;
		}
		hydrateKeptEntries(entries, boundary);
	}

	/** {@link coldRules} for `path`, with the window the chat draws ({@link keepDisplayWindowWhole}). */
	#coldRulesFor(path: readonly SessionEntry[], model: Model | undefined, facts: BranchFacts): ColdRules {
		const historyMessages = this.#displayWindowMessages;
		return coldRules(
			path,
			model,
			facts,
			historyMessages === undefined
				? undefined
				: { from: displayWindowStart(path, historyMessages), historyMessages },
		);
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
		const path = this.#index.branchView();
		const rules = this.#coldRulesFor(path, this.#coldCutModel, this.#index.branchFacts());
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
			if (
				applied?.cut !== rules.cut ||
				applied.firstReadCompaction !== rules.firstReadCompaction ||
				applied.displayFrom !== rules.displayFrom
			) {
				return true;
			}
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
			id: generateId(this.#index),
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
		this.#moveWriter.assertWritable();
		if (this.#released) {
			logger.warn("Dropped session entry appended after terminal release", { type: entry.type });
			// A flush or close of a stopped session reports it unsaved (see #stopLeftEntriesUnsaved).
			if (this.#exclusiveStop) this.#exclusiveStop.dropped = true;
			return;
		}
		this.#noteProject();
		if (entry.type === "message" && entry.message.role === "assistant" && normalizeAssistantMessage(entry.message)) {
			logger.warn("Assistant message recorded with missing usage or model", { id: entry.id });
		}
		this.#entries.push(entry);
		const leafBefore = this.#index.leafId();
		this.#noteAppended(entry);
		this.#index.insert(entry);
		// An insert that selects an off-branch entry moves the leaf as `#setLeaf` does.
		if (this.#index.leafId() !== leafBefore && entry.parentId !== leafBefore) this.#coldCutStale = true;
		// A compaction moves the cut once the agent's context is rebuilt from it
		// (the next context build). A model change moves it at the first build
		// for the new model, which adopts that model.
		if (entry.type === "compaction") this.#coldCutStale = true;
		// A `/clear` moves the start of the window a chat draws, which the cold rules keep whole.
		if (entry.type === "reset_boundary" && this.#displayWindowMessages !== undefined) this.#coldCutStale = true;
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
		entryLinkEpoch++;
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

	/** Refresh a held lease before mutating locations; a connected move fence may refuse the edit. */
	#updateOwner(file: string | undefined, cwd: string, directories: readonly string[]): void {
		if (file && this.#sessionClaim?.sessionId === this.#sessionId && this.#sessionClaim.release) {
			this.#storage.updateSessionOwner?.(this.#sessionId, file, { draftCwd: cwd, draftDirectories: directories });
		}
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

	/** Restore detached consumer images without writing blobs or references back to the tier. */
	resolveReadOnlyImages<T extends object>(values: T[]): Promise<T[]> {
		return resolveSessionReadOnlyImages(values, this.#blobs);
	}

	captureState(): SessionManagerStateSnapshot {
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
			expectedIdentity: this.#expectedIdentity,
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
			unannounced: [...this.#pendingDurabilityNotifications],
			entryChanges: this.#entryChanges,
			leafId: this.#index.leafId(),
			coldStore: this.#coldStore,
			coldCutModel: this.#coldCutModel,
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
		// The clone writes what this manager may write, and nothing more.
		clone.#leaselessWritable = new Set(this.#leaselessWritable);
		clone.restoreState(this.captureState());
		clone.#handedId = persist ? this.#sessionId : undefined;
		// The clone holds the same entries and writes the same journal: what this manager last read or wrote of each
		// is the clone's base too, so its whole read tells another writer's change from its own ({@link #storedBases}).
		if (persist) {
			for (const entry of clone.#entries) {
				const base = this.#storedBases.get(entry);
				if (base !== undefined) clone.#storedBases.set(entry, base);
			}
		}
		// A change the host still owes stays the host's.
		clone.#rewriteRequired = false;
		if (!persist) {
			clone.#sessionFile = undefined;
			clone.#setArchiveRestoreNotice(undefined);
			clone.#archiveLineage = undefined;
			clone.#expectFile(null);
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
		this.#moveWriter.assertWritable();
		// A switch refused while a transcript is held (see #refuseSwitchWhileHeld) changed nothing, and a rollback must
		// not replace the entries or the file the hold sends.
		if (this.#heldBasis !== undefined) return;
		const previousSessionFile = this.#sessionFile;
		this.#closeWriterEventually();
		this.#diskTail = Promise.resolve();
		this.#clearDiskError("retry");

		this.#cwd = snapshot.cwd;
		this.#sessionDir = snapshot.sessionDir;
		this.#sessionStorageDirs = snapshot.sessionStorageDirs;
		this.#sessionFile = snapshot.sessionFile;
		// The transcript of a refused adoption was never this manager's: its close waits for no write of it.
		if (previousSessionFile && previousSessionFile !== this.#heldAdoptionFile)
			this.#leftFiles.add(previousSessionFile);
		// A refusal of the file the snapshot names still holds; one of another file says nothing of it.
		if (this.#parentLeaseRefusedFile !== this.#sessionFile) this.#parentLeaseRefusedFile = undefined;
		this.#latchArchiveRestoreNotice(snapshot.archiveRestoreNotice);
		this.#archiveLineage = snapshot.archiveLineage ? { ...snapshot.archiveLineage } : undefined;
		this.#expectFile(snapshot.expectedDiskSize, snapshot.expectedIdentity);
		this.#oversizedLines = new Set(snapshot.oversizedLines);
		this.#fileIsCurrent = snapshot.onDisk;
		this.#rewriteRequired = snapshot.needsRewrite;
		this.#forceFileCreation = snapshot.onDisk;
		this.#draftOnlySessionCleanupArmed = snapshot.draftOnlySessionCleanupArmed;
		this.#fallbackRuntimeOnly = snapshot.fallbackRuntimeOnly;
		this.#fallbackSessionDir = snapshot.fallbackSessionDir;
		// A completed moveTo drops the stash, so a rollback restores it here.
		this.#taskSiblingCandidate = snapshot.taskSiblingCandidate;
		this.#applyEntries(snapshot.header, [...snapshot.entries]);
		this.#pendingDurabilityNotifications = [...snapshot.unannounced];
		this.#entryChanges = snapshot.entryChanges;
		this.#countedUsageEdits = this.#entryChanges.usageEdits;
		// The leaf the snapshot had, not the newest entry the replay above leaves it on.
		if (snapshot.leafId === null || this.#index.has(snapshot.leafId)) this.#index.setLeaf(snapshot.leafId);
		this.#editsUnpublished = snapshot.editsUnpublished;
		this.#journal = snapshot.journal;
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
		this.#moveWriter.assertWritable();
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
	 * one file, and moves there as before). A sibling a write during either
	 * move moved the session off to keeps its own id and name, which name its
	 * own lease on SQL storage. The entries and the leaf stay as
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
		using _writer = this.#moveWriter.enter();
		try {
			const targetSessionDir = snapshot.sessionFile ? path.dirname(snapshot.sessionFile) : snapshot.sessionDir;
			// File storage moves through the public moveTo, as it always has; a store that keeps keys as given
			// names the snapshot's own key, which the public call cannot. Only the original session goes back to that
			// key: SQL derives the lease from the key's basename, so a sibling brings its own basename back. A write
			// during the move back's awaits can move the session off to a sibling, so #moveTo decides which with the
			// id the session has after its last await.
			if (this.#storage instanceof FileSessionStorage) await this.moveTo(snapshot.cwd, targetSessionDir);
			else {
				const exactKey = snapshot.sessionFile
					? { sessionId: snapshot.header.id, sessionFile: snapshot.sessionFile }
					: undefined;
				await this.#moveTo(snapshot.cwd, targetSessionDir, exactKey);
			}
		} catch (error) {
			const movedFile = this.getSessionFile();
			throw new Error(
				`could not relocate the session back to ${snapshot.sessionDir} (${error instanceof Error ? error.message : String(error)}); the session file remains at ${movedFile}`,
			);
		}
		// What the move changed goes back: the cwd, the directories, the file, the header (its title aside), and the
		// runtime-only fallback and stashed sibling candidate it dropped. The entries, the leaf and the journal state
		// stay as the move back left them: it published those entries, and #expectedDiskSize describes that body.
		// The entries can hold more than the snapshot's: a record another writer appended that either move took in,
		// which a rewrite of the snapshot's entries against that size would erase. A move changes no title, so the
		// title stays too: a rename such a record gave (#takeStandingTitle) is the session's, which the snapshot's
		// older title would overwrite in the title slot.
		const current = this.captureState();
		// A move off during either move left the snapshot's session for a sibling with a new id, which the move back
		// carried into the snapshot's directory. That leave stands, as a move off at any other write does: the journal
		// left is another writer's now, or holds another session. The manager keeps the sibling's id, its file and the
		// record of the leave, and takes the snapshot's metadata under that id. The snapshot's id and file would put a
		// second journal of the session left beside it, under a key whose basename names the lease the sibling lost.
		const leftForSibling = current.header.id !== snapshot.header.id;
		let header = snapshot.header;
		if (leftForSibling) {
			// The identity a move off gives the sibling (#moveOffSessionFile), which has no continuationOf.
			const { id, timestamp, parentSession, providerPromptCacheKey } = current.header;
			const { continuationOf: _continuationOf, ...metadata } = snapshot.header;
			header = { ...metadata, id, timestamp, parentSession, providerPromptCacheKey };
		}
		this.restoreState({
			...current,
			cwd: snapshot.cwd,
			sessionDir: snapshot.sessionDir,
			sessionStorageDirs: snapshot.sessionStorageDirs,
			sessionFile: leftForSibling ? current.sessionFile : snapshot.sessionFile,
			header: { ...header, title: current.header.title, titleSource: current.header.titleSource },
			hasTitleSlot: snapshot.hasTitleSlot,
			fallbackRuntimeOnly: snapshot.fallbackRuntimeOnly,
			fallbackSessionDir: snapshot.fallbackSessionDir,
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
	 * rejects with the failure and changes nothing. It also rejects, and
	 * changes nothing, while storage lacks entries of a sibling the session
	 * moved to during the switch, or of a file whose read after a write
	 * conflict got no answer. This asks for no such read: {@link flush} does.
	 * A switch to the file the session is in, a reload, first stores what
	 * storage lacks of it, and rejects while storage refuses that.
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
			/** As {@link claimForWriting}'s option, for the session this switch opens. */
			allowUnleasedResume?: boolean;
		},
	): Promise<void> {
		using _writer = this.#moveWriter.enter();
		if (this.#exclusiveStop) await this.#refuseSwitchAfterStop(this.#exclusiveStop);
		this.#refuseSwitchWhileHeld();
		const previousSessionFile = this.#sessionFile;
		const leftMark = this.#leftSessionsMark;
		const switched: { from: string | undefined; left?: { id: string; file: string }; onLeave?: () => void } = {
			from: previousSessionFile,
			onLeave: options?.onLeave,
		};
		await this.#setSessionFileClaiming(sessionFile, options?.claim, switched, options?.allowUnleasedResume);
		const left = switched.left;
		if (left) this.#leftFiles.add(left.file);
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
		await this.#storeKeptHead();
	}

	/**
	 * On a store that takes no ownership lease ({@link SessionStorage.sharedWithoutLease}), for session `sessionId`,
	 * which a load read and is about to adopt: record the caller's opt-in for it, on any manager, or else refuse it
	 * ({@link SessionStoreUnleasedError}) when this manager's agent loop may not write it.
	 */
	#admitLeaseless(sessionId: string | undefined, allow: boolean): void {
		if (sessionId === undefined || !this.#persist || this.#storage.sharedWithoutLease !== true) return;
		if (this.#leaselessWritable.has(sessionId)) return;
		if (allow) this.#leaselessWritable.add(sessionId);
		else if (this.#writerOwned) throw new SessionStoreUnleasedError(sessionId);
	}

	/** Settles once the background artifact copy into this session file (a branch or move-off) is done. */
	async waitForArtifactCopy(): Promise<void> {
		await this.#pendingArtifactCopy?.done;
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
		switched: { from: string | undefined; left?: { id: string; file: string }; onLeave?: () => void },
		allowUnleasedResume?: boolean,
	): Promise<void> {
		const storage = this.#storage;
		// The entries an earlier exit kept for the session this switch loads reach the store before it loads.
		const keptHeads = this.#persist
			? await SessionManager.#storeKeptEntries(sessionFile, storage, this.#sessionFile)
			: undefined;
		if (!claim || !storage.acquireSessionClaim || !this.#persist) {
			return this.#setSessionFile(sessionFile, { switched, allowUnleasedResume, keptHeads });
		}
		// The claim is taken on the key the switch loads, so it never lands on another session's absolute key.
		const key = await SessionManager.#sessionKey(sessionFile, storage);
		// An append to this file still running (a stopped work pool's discards, `appendCustomEntriesToFile`) writes
		// as the journal's writer: let it land before this switch takes the writer claim, or the two meet, and the
		// append's session or this one moves to a sibling.
		await SessionManager.#pendingAppends.get(path.resolve(key));
		const sessionId = await readSessionHeaderId(key, storage);
		if (!sessionId) return this.#setSessionFile(key, { switched, allowUnleasedResume, keptHeads });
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
			await this.#setSessionFile(key, { claimed, switched, keepClaim: rereads, allowUnleasedResume, keptHeads });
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
		const restoreId = readRestoreSessionId(requestedFile);
		let archiveFile: string | undefined;
		try {
			archiveFile = await archiveForSessionRestore(requestedFile, restoreId);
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
			const inspection = await inspectSessionRestoreState(requestedFile, undefined, restoreId).catch(error => {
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
			switched?: {
				/** The session file before the wait for the target's claim, during which it can move to a sibling. */
				from: string | undefined;
				left?: { id: string; file: string };
				onLeave?: () => void;
			};
			/**
			 * {@link open}'s choice of workspace: the cwd of the header it probed, and the session dir and launch
			 * cwd it chose from. A transcript replaced since records its own, which then chooses.
			 */
			opened?: { probedCwd: string | undefined; sessionDir: string | undefined; initialCwd: string | undefined };
			/**
			 * Set when the journal of the live session is read once more, since the session recorded something during
			 * the read before: `sessionFile` is then the key that read resolved. A journal that is gone by now, or
			 * holds another session, is not adopted: the live transcript stays, and is stored at once, again at its path
			 * or in a sibling ({@link #leaveReplacedJournal}).
			 */
			reread?: { sessionId: string; count: number };
			/** As {@link claimForWriting}'s option, for the session this load reads ({@link #admitLeaseless}). */
			allowUnleasedResume?: boolean;
			/** What the exit records of the session this load adopts give it ({@link #adoptKeptHeads}). */
			keptHeads?: KeptHeads;
		},
	): Promise<void> {
		if (!options?.appendsAwaited) await SessionManager.#pendingAppends.get(path.resolve(sessionFile));
		await this.#drainBeforeSwitch(sessionFile);
		// A manager that takes a session after its close counts its refusals again (see #closedForGood).
		this.#closeEnded = false;
		this.#closeUnknown = undefined;
		const heldEntries = this.#entries;
		const heldCount = heldEntries.length;
		const heldRevision = this.#bodyRevision;
		const switching = options?.switched !== undefined;
		if (options?.switched) {
			this.#activeSwitch = options.switched;
			if (this.#sessionFile && this.#heldAdoptionFile !== this.#sessionFile) {
				options.switched.left = { id: this.#sessionId, file: this.#sessionFile };
			}
		}
		const priorSessionId = this.#sessionId;
		const priorSessionFile = this.#sessionFile;
		const priorJournal = this.#journal;
		const peerJournals = new Map<string, Journal>();
		let requestedFile = path.resolve(sessionFile);
		let resolvedSessionFile = requestedFile;
		let restored: RestoredSession | undefined;
		let archiveLineage: ArchiveRestoreLineage | undefined;
		let loaded: LoadedTranscript;
		let readAgain = false;
		const reread = options?.reread;
		let staysLive = false;
		/** The journal of the live session, which is read, holds another session. */
		let holdsAnother = false;
		/** A write during the read moved the live session from the journal being read to a sibling, which it stays in. */
		let movedOff = false;
		let headerCwd: string | undefined;
		let headerCwdEnterable = false;
		let reprobedWorkspace: { cwd: string; sessionDir: string } | undefined;
		try {
			const refreshWithRead = readsRefreshing(this.#storage);
			// The key the store keeps the session under (#sessionKey): on a store that keeps keys as given, a relative
			// key it holds, or a new subagent transcript under its parent's own prefix, as given. A same-path whole
			// probe (`preloaded`, from #open) already selected that key: adoption keeps it without resolving it again.
			requestedFile =
				options?.preloaded || reread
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
				if (liveClone) peerJournals.set(handedId, liveClone.#journal);
			}
			try {
				loaded = await this.#loadTranscript(resolvedSessionFile, {
					throwIfMissing: options?.throwIfMissing || recovery.kind !== "none",
					preloaded,
					contentSnapshotBytes: restored?.lineage?.snapshot.bytes,
					refresh: refreshWithRead,
				});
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
				staysLive = reread !== undefined && loaded.header?.id !== reread.sessionId;
				holdsAnother =
					loaded.header !== undefined &&
					loaded.header.id !== this.#sessionId &&
					this.#sessionFile !== undefined &&
					sameJournal(this.#storage, this.#sessionFile, resolvedSessionFile);
				if (holdsAnother) this.#replacedJournal = this.#sessionFile;
				if (loaded.invalidHeader && !staysLive) {
					throw new Error(
						`Cannot resume session "${resolvedSessionFile}": the session header is missing or malformed. The file was not modified.`,
					);
				}
				// By the header this read returned, before anything is adopted: an earlier probe can predate another
				// process's write of the target.
				if (!staysLive) this.#admitLeaseless(loaded.header?.id, options?.allowUnleasedResume === true);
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
				// including conflict recovery, claim-loss recovery, the load of a sibling it moved to and a queued whole
				// rewrite, before any target state is adopted.
				const storedSinceRead = await this.#drainBeforeSwitch(resolvedSessionFile);
				// A close that held its transcript while the target loaded keeps this manager on it.
				this.#refuseSwitchWhileHeld();
				// The same journal read again: what this session recorded since the read began is in the file, not in what
				// was read. Adopting that would drop the turn here and count the file's size wrong for the next write.
				movedOff =
					priorSessionFile !== undefined &&
					this.#sessionFile !== priorSessionFile &&
					sameJournal(this.#storage, priorSessionFile, resolvedSessionFile);
				if (
					!staysLive &&
					!movedOff &&
					this.#sessionFile &&
					(storedSinceRead ||
						this.#entries !== heldEntries ||
						heldEntries.length !== heldCount ||
						this.#bodyRevision !== heldRevision) &&
					sameJournal(this.#storage, this.#sessionFile, resolvedSessionFile)
				) {
					if (holdsAnother) staysLive = true;
					else if (reread?.count === MAX_WRITE_CONFLICT_RECOVERIES) throw new SessionStillWrittenError();
					else readAgain = true;
				}
				// Nothing but the sibling holds what a write moved there, and another caller's drain can have taken its
				// refusal. An unanswered read after a write conflict refused nothing: the next one can still store the
				// entries. Any other refused write lets the switch go, so that no store can keep a person here.
				const switchedFrom = options?.switched ? options.switched.from : priorSessionFile;
				if (
					this.#sessionFile &&
					(this.#sessionFile !== switchedFrom || this.#unreadFile === this.#sessionFile) &&
					this.#lacksEntries()
				) {
					throw this.#diskFailure ?? new SessionStillWrittenError();
				}
				// A fail-closed open reads its transcript once, after its probe yields. A file the store no longer holds
				// is not adopted: the stat throws ENOENT, and nothing is stored at the path. On the file store that is a
				// transcript deleted since the read; a key-indexed store answers from its own index. The stat is
				// synchronous, so nothing runs between it and the adoption below. A refreshing store read its current
				// row above. An archive recovery reports a file gone here as it reports one its load found missing.
				if (options?.throwIfMissing && !refreshWithRead && !staysLive && !movedOff && !readAgain) {
					try {
						this.#storage.statSync(resolvedSessionFile);
					} catch (error) {
						throw SessionManager.#recoveryLoadError(requestedFile, recovery, error);
					}
				}
			} catch (error) {
				loaded.coldStore?.close();
				throw error;
			}
			if (staysLive && !movedOff) {
				loaded.coldStore?.close();
				return await this.#leaveReplacedJournal();
			}
		} finally {
			this.#replacedJournal = undefined;
			if (switching) this.#activeSwitch = undefined;
		}
		if (movedOff || readAgain) loaded.coldStore?.close();
		if (movedOff) return;
		if (readAgain) {
			return this.#setSessionFile(requestedFile, {
				...options,
				preloaded: undefined,
				reread: { sessionId: this.#sessionId, count: (reread?.count ?? 0) + 1 },
			});
		}
		options?.switched?.onLeave?.();
		// Only a target that loaded with a valid header clears the outgoing session's latched failure.
		this.#clearDiskError("left");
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
		this.#archiveLineage = archiveLineage;
		this.#durable = undefined;
		this.#pendingDurabilityNotifications = [];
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
			this.#expectFile(sourceSize, loaded.sourceIdentity);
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
		// A symlink spelling of the runtime cwd (`/tmp/x` vs `/private/tmp/x`) is the same
		// directory: keep the runtime spelling so later cwd checks still match it (#23311).
		const movesCwd =
			headerCwd !== undefined && normalizePathForComparison(headerCwd) !== normalizePathForComparison(this.#cwd);
		if (headerCwdEnterable && headerCwd && movesCwd) {
			this.#cwd = headerCwd;
			this.#sessionDir = path.dirname(resolvedSessionFile);
			this.#fallbackRuntimeOnly = false;
			this.#rememberBreadcrumb(this.#cwd, resolvedSessionFile);
		} else if (movesCwd) {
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
		const reclaimed = sameAsPriorJournal ? undefined : this.#liveHandedClone(header.id, resolvedSessionFile);
		this.#journal = sameAsPriorJournal
			? priorJournal
			: (peerJournals.get(header.id) ?? (reclaimed ? reclaimed.#journal : {}));
		this.#adoptLoadedTranscript(header, loaded);
		this.#storedEntries = {
			file: resolvedSessionFile,
			generation: this.#entriesGeneration,
			count: this.#entries.length,
		};
		this.#expectFile(sourceSize, loaded.sourceIdentity);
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
		// The load counted the usage of every entry it now holds.
		this.#countedUsageEdits = this.#entryChanges.usageEdits;
		// Before the claim adoption below: a move off a session another process holds clears the notice.
		this.#setArchiveRestoreNotice(archiveNotice);
		// What the load changed in memory is derived from the stored rows: it is no edit that the file lacks.
		this.#editsUnpublished = false;
		// What the session's exit records kept of its head, before anything reads the header: the stop of its request
		// capture holds from here on.
		this.#adoptKeptHeads(options?.keptHeads);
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
	 * Settle outgoing writes: a queued whole rewrite ({@link #pendingWholeRewrite}), also one a write during the drain
	 * starts, the entries that wait for the store to load the session file or the sibling a write moved to
	 * ({@link #scopeLoad}), and their bounded conflict recoveries, without releasing a stopped session's claim. Rejects,
	 * and the switch then changes nothing, with the failure of that load, as {@link flush} does, or when at most
	 * {@link MAX_WRITE_CONFLICT_RECOVERIES} further passes leave a write unsettled: it would land in no session once the
	 * target is adopted.
	 *
	 * When `target` is the live session's own journal, the entries the store refused are stored first, or this rejects
	 * with the refusal: what is read from it replaces the entries here, and nothing else holds those. Resolves to
	 * whether it stored any, which an earlier read of `target` then lacks.
	 */
	async #drainBeforeSwitch(target: string): Promise<boolean> {
		if (this.#exclusiveStop) await this.#refuseSwitchAfterStop(this.#exclusiveStop);
		const targetLacksEntries = (): boolean =>
			this.#persist &&
			this.#sessionFile !== undefined &&
			this.#lacksEntries() &&
			sameJournal(this.#storage, this.#sessionFile, target);
		let stored = false;
		for (let pass = 0; pass <= MAX_WRITE_CONFLICT_RECOVERIES; pass++) {
			if (targetLacksEntries()) {
				await this.#flushForLeaving();
				if (targetLacksEntries()) throw this.#diskFailure ?? new SessionStillWrittenError();
				stored = true;
			}
			await this.#pendingWholeRewrite;
			const loadFailure = await this.#writeEntriesWaitingForLoad();
			if (loadFailure) throw loadFailure;
			try {
				await this.#drainAndCloseWriter();
				// A manager without a file has written nothing; a drain without a path would wait for every session of the
				// store, and take their failures from them.
				const own = this.#closingPath();
				if (own !== undefined) await this.#storage.drain(own);
			} catch (error) {
				if (this.#exclusiveStop) await this.#refuseSwitchAfterStop(this.#exclusiveStop);
				if (!this.#queuedConflictRecovery) {
					// A refused append counts as lacking once its confirmation has settled; the next pass sends it again.
					await Promise.all(this.#pendingAppendConfirmations);
					if (!targetLacksEntries()) throw error;
				}
			}
			await Promise.all(this.#pendingAppendConfirmations);
			await this.#queuedConflictRecovery;
			if (this.#exclusiveStop) await this.#refuseSwitchAfterStop(this.#exclusiveStop);
			// A write during the waits above adds its own confirmation, and the claim it was made under goes next.
			const unconfirmed =
				this.#pendingAppendConfirmations.size > 0 ||
				(this.#unconfirmedPublishPath !== undefined && this.#unconfirmedPublishPath === this.#sessionFile);
			if (
				!unconfirmed &&
				!this.#scopeLoad &&
				!this.#queuedConflictRecovery &&
				!this.#pendingWholeRewrite &&
				!targetLacksEntries()
			) {
				return stored;
			}
		}
		throw new SessionStillWrittenError();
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
		this.#entries = loaded.entries;
		this.#loadRevision++;
		this.#index = loaded.index;
		this.#entryIndexes = loaded.entryIndexes;
		this.#resetColdCut(loaded.coldStore, false);
		warnRepairedMessages(loaded.repairedMessages);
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
	 */
	async #streamTranscript(
		filePath: string,
		options: TranscriptLoadOptions,
		unindexed: boolean | undefined,
	): Promise<LoadedTranscript | undefined> {
		const fork = options.fork;
		let header: SessionHeader | undefined;
		let migration: SessionEntryMigration | undefined;
		let needsIndexCheck = false;
		// What this pass's body says of a known `unindexed`; an unknown one is not counted.
		const count = unindexed === undefined ? undefined : new UnindexedCount();
		let sanitized = false;
		let repairedMessages = 0;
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
				// What the journal holds of the record, before the load changes it (see #storedBases), as a load reads
				// it: a compaction's truncated frames repaired, as the blob pass below repairs them. A body the load
				// migrates, a fork's, which writes a journal of its own, and a record nested too deep to compare
				// (readRecordDigest) keep none.
				const base =
					raw.type === "session" || migration.needed || fork ? undefined : readRecordDigest(loadedForm(raw));
				migration.migrate(raw);
				if (raw.type === "session" && fork) return;
				const entry = raw as SessionEntry;
				if (base !== undefined) this.#storedBases.set(entry, base);
				if (
					entry.type === "message" &&
					entry.message.role === "assistant" &&
					normalizeAssistantMessage(entry.message)
				) {
					repairedMessages++;
					this.#storedBases.delete(entry);
				}
				if (fork?.resetInheritedCost) SessionManager.#resetInheritedUsageCost(entry);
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
			const visited = await this.#visitTranscript(filePath, options, visit);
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
			// A replayed patch or prune and a repair changed them from their lines: no base until this manager writes them.
			for (const entry of replayed) this.#storedBases.delete(entry);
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
				repairedMessages,
				oversizedLines,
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
		using _writer = this.#moveWriter.enter();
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
		await this.#flushOrRefuse();
		await this.#saveToLeave();
	}

	/** {@link #flushForLeaving}, or refuse to leave this session; the second call for the same leaves it behind. */
	async #flushOrRefuse(): Promise<void> {
		try {
			await this.#flushForLeaving();
		} catch (error) {
			if (this.#abandonsUnsaved()) return;
			this.#refusedSessionSwitch = this.#unsavedState();
			throw error;
		}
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
	 * {@link flush} until the session file is idle, for a caller that leaves the session for another one. flush() only
	 * appends to a file it knows. Where it knows none (the whole write was refused, or the load owes one) and storage is
	 * not proven to hold every entry, this writes the session whole.
	 */
	async #flushForLeaving(): Promise<void> {
		let failure: unknown;
		try {
			await this.flush({ untilIdle: true });
		} catch (error) {
			failure = error;
		}
		if (!this.#exclusiveStop && this.#durable?.generation !== this.#entriesGeneration && this.#lacksEntries()) {
			await this.#rewriteAtomically();
			return this.flush({ untilIdle: true });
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
		// Of a whole write that the store has not answered, or refused, nothing is known to be stored. An abandoning call
		// tries it once more too.
		if (!loadFailure && options?.drop !== true && this.#durable?.generation !== this.#entriesGeneration) {
			await this.#flushOrRefuse();
		}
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
	 *   or one that missed the journal before the drop); otherwise it is the
	 *   next write.
	 *   The next
	 *   {@link newSession} for the same entries switches without appending
	 *   the ones the file is missing, so it writes nothing to it.
	 *
	 * Storage also purges this session's history.db rows, including a recap
	 * journal set through {@link setRecapJournalPath}, once the transcript is gone.
	 */
	async dropSession(sessionPath: string): Promise<void> {
		using _writer = this.#moveWriter.enter();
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
					await this.#writeTitleSlot().catch(() => undefined);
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
		this.#clearDiskError("left");
		this.#expectFile(null);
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
	 * The current file is saved first; when the store does not load it, or refuses a write to it, the fork rejects with
	 * the failure and changes nothing.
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
			/** Spill files the copy leaves behind: ones running commands are still writing. */
			skipArtifacts?: ReadonlySet<string>;
			expectedSource?: { sessionFile: string | undefined; sessionId: string };
			beforeCommit?: () => SubagentTreeSpend;
		},
	): Promise<{ oldSessionFile: string; newSessionFile: string; artifactsCopied?: Promise<void> } | undefined> {
		using _writer = this.#moveWriter.enter();
		if (!this.#persist || !this.#sessionFile) return undefined;
		// Entries that wait for the store to load the session file are written to it, not to the fork; when that load
		// fails, the fork rejects with the failure, as flush() does, and changes nothing.
		const loadFailure = await this.#writeEntriesWaitingForLoad();
		if (loadFailure) throw loadFailure;
		// A store that has not answered a write of this session can still refuse it.
		await this.#flushForLeaving();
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
		this.#clearDiskError("left");
		this.#reconcileSessionDirForFallback();
		if (!oldSessionFile) return undefined;
		this.#recordLeftSession(parentSessionId, oldSessionFile);

		const timestamp = nowIso();
		this.#sessionId = mintSessionId();
		this.#leaselessWritable.add(this.#sessionId);
		this.#movedOffSessionIds = [];
		this.#archiveLineage = undefined;
		this.#setArchiveRestoreNotice(undefined);
		this.#taskSiblingCandidate = undefined;
		this.#pendingDurabilityNotifications = [];
		this.#sessionFile = path.join(this.#sessionDir, `${fileSafeTimestamp(timestamp)}_${this.#sessionId}.jsonl`);
		this.#durable = undefined;
		this.#expectFile(null);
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
		this.#journal = { copiedFrom: this.#journal };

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
			reservedCopy.settle(
				copySessionArtifacts(oldSessionFile, this.#sessionFile, this.#storage, options?.skipArtifacts),
			);
		}
		const artifactsCopied = reservedCopy?.done;
		this.#notifySessionFileChanged(oldSessionFile);
		return { oldSessionFile, newSessionFile: this.#sessionFile, artifactsCopied };
	}

	/**
	 * Move a session transcript through the storage that holds it. A file
	 * backend cannot rename across devices, so it falls back to a copy; a
	 * `"move"` records that in the relocation, so appends that land while the
	 * copy runs reach the destination too. The copy takes this manager's own
	 * rewrite of the journal meanwhile, and leaves a journal another file
	 * replaced where it is (`MoveSourceChangedError`). On a storage with a refusing rename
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
				await moveFileAcrossDevices(from, to, {
					isOwnReplacement: identity => identity === this.#expectedIdentity,
				});
			}
			landed = true;
			this.#expectFile(this.#expectedDiskSize, sessionFileIdentity(this.#storage, to));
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
		using _writer = this.#moveWriter.enter();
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
			if (resolvedTargetDir) this.#rememberSessionStorageDir(resolvedTargetDir);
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
			if (superseded()) return false;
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
			await assertSourceIsOurs(this.#sessionFile, this.#sessionId);
			// SQL storage answers a claim only once the database has; wait for it.
			if (this.#storage.acquireSessionClaim) await this.#holdClaim();
			else this.#claimSession();
			if (this.#sessionClaim?.release === undefined) {
				throw new SessionMoveRefusedError(
					`Cannot move session "${this.#sessionFile}": another live omp process writes it. Nothing was moved.`,
				);
			}
			// A write during the awaits above, or during the destination's own checks, can move the session off to a
			// sibling with a new id and file: the key checked is the one the session has after the last of them, never
			// one named before an await. A sibling goes under its own name, which no other session holds.
			for (let sessionFile = this.#sessionFile; ; sessionFile = this.#sessionFile) {
				const destinationKey = destinationOf(sessionFile);
				if (sameSessionKey(this.#storage, sessionFile, destinationKey)) break;
				const superseded = () => destinationOf(this.#sessionFile ?? sessionFile) !== destinationKey;
				if (await claimDestination(destinationKey, superseded)) {
					// Read again once this loop resumes: a move off can land between the check's return and here.
					if (!superseded()) break;
					destination?.release();
					destination = undefined;
				}
			}
		}

		try {
			// Where the session goes as it is now: the checks above can have moved it off to a sibling.
			this.#updateOwner(
				this.#sessionFile ? destinationOf(this.#sessionFile) : undefined,
				resolvedCwd,
				this.#additionalDirectories.filter(dir => dir !== resolvedCwd),
			);
		} catch (error) {
			destination?.release();
			throw error;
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

		try {
			if (this.#persist && this.#sessionFile) {
				this.#storage.ensureDirSync(nextSessionDir);
				await this.#drainAndCloseWriter();
				// A move off to a sibling copies the left session's artifact tree (its unsent draft among it) into the
				// sibling's in the background: the tree moved below is the sibling's once that copy has landed.
				await this.#pendingArtifactCopy?.done;
				this.#clearDiskError("retry");
				this.#moveUnderWay = true;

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
						await assertSourceIsOurs(oldSessionFile, this.#sessionId);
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
					this.#expectFile(null);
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
			if (this.#persist && this.#sessionFile && (sessionFileExisted || hasAssistant)) {
				this.#forceFileCreation = true;
				await this.#rewriteAtomically();
				// The rewrite can queue appends for entries recorded while it
				// published. Confirm those too before reporting the move complete.
				await this.flush({ untilIdle: true });
			}

			if (this.#sessionFile) this.#rememberBreadcrumb(resolvedCwd, this.#sessionFile);
		} catch (error) {
			this.#moveUnderWay = false;
			try {
				this.#updateOwner(this.#sessionFile, this.#cwd, this.#additionalDirectories);
			} catch (restoreError) {
				this.#moveWriter.failClosed();
				throw new AggregateError([error, restoreError], "Cannot restore the journal owner's location");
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
				await this.flush({ untilIdle: true }).catch(() => undefined);
			}
			throw error;
		} finally {
			this.#moveUnderWay = false;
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
		using _writer = this.#moveWriter.enter();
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
		using _writer = this.#moveWriter.enter();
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
	 * The batch is never sent again by itself, also when a lock of the lease
	 * row refused it. When the repair that takes it out cannot be proven, this
	 * rejects with {@link SessionPersistenceIndeterminateError}: the file can
	 * still hold the staged entries.
	 *
	 * The callback MUST be synchronous.
	 */
	appendEntriesAtomically<T>(append: () => T): Promise<T> {
		return this.#withAtomicPersistenceLock(() => this.#appendEntriesAtomicallyLocked(append));
	}

	/** Append a shake as one durable record; a failed write leaves the previous model context in effect. */
	appendShakeDelta(delta: ShakeDelta, assertCurrent?: () => void): Promise<string> {
		return this.#withAtomicPersistenceLock(() =>
			this.#appendEntriesAtomicallyLocked(() => this.appendCustomEntry(SHAKE_DELTA_TYPE, delta), {
				appendOnly: true,
				assertCurrent,
			}),
		);
	}

	async #appendEntriesAtomicallyLocked<T>(
		append: () => T,
		options?: { appendOnly: true; assertCurrent?: () => void },
	): Promise<T> {
		if (!this.#persist || !this.#sessionFile) {
			options?.assertCurrent?.();
			return append();
		}
		if (this.#atomicEntryBatch) throw new Error("Atomic persistence lock ownership was violated.");
		try {
			await this.ensureOnDisk();
			await this.flush();
		} catch (error) {
			const operationError = toError(error);
			try {
				await this.#authoritativelyRewriteCurrentStateLocked(operationError);
			} finally {
				// The earlier entries' wait bounds this repair too, and is over with it: a later entry opens its own.
				this.#endLockWait();
			}
			this.#notifyDurableEntries();
			throw error;
		}

		options?.assertCurrent?.();
		const file = this.#sessionFile;
		const appendStart = this.#expectedDiskSize;
		const batch: AtomicEntryBatch = {
			appendOnly: options?.appendOnly === true,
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
			if (batch.appendOnly) await this.flush();
			else await this.#rewriteAtomically();
			if (this.#hasUnsavedEntries()) {
				throw new Error("Atomic session batch was superseded before commit.");
			}
			this.#atomicEntryBatch = undefined;
			this.#notifyDurableEntries(batch.deferredNotifications);
			if (batch.titleHeld && file === this.#sessionFile) {
				// The batch is stored: a title the store refuses is reported, and the next full rewrite carries it.
				await this.#storeTitle().catch(titleError => this.#noteDiskFailure(titleError));
			}
			return result;
		} catch (error) {
			batch.collecting = false;
			const operationError = toError(error);
			const uncertain = batch.appendOnly && file === this.#sessionFile && appendStart !== null;
			batch.appendOnly = false;
			const submitted = uncertain ? batch.deferredNotifications.slice() : undefined;
			this.#rollbackAtomicEntryBatch(batch);
			try {
				// An append can land before its acknowledgement fails. If the extra bytes belong
				// to this batch, repair this file rather than treating our own tail as a foreign edit.
				if (submitted && appendStart !== null && this.#storage.existsSync(file)) {
					const size = this.#storage.statSync(file).size;
					if (size > (this.#expectedDiskSize ?? appendStart)) {
						const attempted = submitted.map(entry => this.#lineFor(entry)).join("");
						const length = size - appendStart;
						if (length > 0 && length <= Buffer.byteLength(attempted)) {
							const [, tail] = await this.#storage.readTextSlices(file, 0, length);
							if (Buffer.byteLength(tail) === length && attempted.startsWith(tail)) {
								this.#expectedDiskSize = size;
								this.#durable = undefined;
							}
						}
					}
				}
				await this.#authoritativelyRewriteCurrentStateLocked(operationError);
			} catch (repairError) {
				this.#pendingDurabilityNotifications.push(...batch.deferredNotifications.filter(this.#owns));
				this.#atomicEntryBatch = undefined;
				this.#fileIsCurrent = false;
				this.#rewriteRequired = true;
				if (repairError instanceof SessionPersistenceIndeterminateError) throw repairError;
				throw this.#latchIndeterminate(operationError, [toError(repairError)]);
			}
			// Neither a staged entry, which the rollback took out, nor one of a session this manager left meanwhile.
			const retainedNotifications = batch.deferredNotifications.filter(this.#owns);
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

	/**
	 * {@link #healMissingEntries} on the disk queue, then wait until a deferring backend confirms what it wrote. With
	 * `drain` "queued" (a flush of a session that goes on) it waits for the writes queued when its drain begins; else,
	 * as a close or switch does, for every write on the file, a later one too ({@link #drainOwnWrites}).
	 */
	async #healMissingEntriesAndSettle(
		afterSeal = false,
		readAgain = false,
		drain: "queued" | "all" = "all",
	): Promise<void> {
		await this.#scheduleDiskWork(async () => this.#healMissingEntries(afterSeal, readAgain), {
			ignoreEpoch: true,
		}).catch(() => undefined);
		await this.#scheduleDiskWork(async () => {
			await this.#drainOwnWrites(drain);
		}).catch(() => undefined);
		await Promise.all(this.#pendingAppendConfirmations);
	}

	/**
	 * The paths this manager's own writes for its current session may still be queued on: its session file, and,
	 * while {@link moveTo} is part-way through, the path its writes go to ({@link #liveRelocationWritePath}: the
	 * destination once the rename landed, while `#sessionFile` still names the source). A publish to a file this
	 * manager has since left holds none of the current session's entries, so a flush does not wait for it.
	 */
	#ownWritePaths(): string[] {
		const paths = new Set<string>();
		if (this.#sessionFile) paths.add(this.#sessionFile);
		const live = this.#liveRelocationWritePath();
		if (live) paths.add(live);
		return [...paths];
	}

	/**
	 * Drain every path of {@link #ownWritePaths}, and any path that becomes one while they drain, each once; then
	 * reject with the first failure a drain reported. A drain of one path never waits for another path's writes (see
	 * {@link SessionStorage.drain}), so the session file's drain alone would let a flush during a move return while
	 * the entries written at the destination are still queued, and miss their failure. With `drain` "all" each path's
	 * drain waits for a write queued while it waits too, until none is queued: a close, move, switch or exit, after
	 * which nothing writes the session again, must not miss it. With "queued" ({@link SessionStorage.drainQueued})
	 * only for the writes queued when it begins: a session that keeps writing, as a running agent does, would
	 * otherwise keep its own wait going for as long as it writes.
	 */
	async #drainOwnWrites(drain: "queued" | "all" = "all"): Promise<void> {
		const storage = this.#storage;
		const drained = new Set<string>();
		let failure: { error: unknown } | undefined;
		let next = this.#ownWritePaths();
		while (next.length > 0) {
			for (const path of next) {
				drained.add(path);
				try {
					await (drain === "queued" && storage.drainQueued ? storage.drainQueued(path) : storage.drain(path));
				} catch (error) {
					failure ??= { error };
				}
			}
			next = this.#ownWritePaths().filter(path => !drained.has(path));
		}
		if (failure) throw failure.error;
	}

	/**
	 * Flush pending writes: wait until storage holds the entries appended before this call.
	 * Entries storage is missing (an append that failed, a snapshot restored
	 * past them) are written first. Rejects with the latched failure only
	 * while storage is still not proven to hold every entry; content a failed
	 * rewrite could not publish (a maintenance edit, a header change) waits
	 * for the next full rewrite instead. While a {@link dropSession} deletes
	 * the current file, this waits for the delete to settle first. After an
	 * `OMP_SESSION_EXCLUSIVE=1` stop it rejects with the stop
	 * ({@link SessionExclusiveStopError}) while storage does not hold every entry.
	 * A queued whole rewrite ({@link #pendingWholeRewrite}) lands first, its
	 * move to a sibling and that sibling's artifact copy included. A session
	 * that moves to a sibling meanwhile is flushed there. Entries a lock of the
	 * lease row keeps out are waited for until they are stored or their deadline
	 * passes (see {@link LeaseLockWait}). Each drain waits for the writes
	 * queued on the session file when it begins, not for later ones, so a
	 * session that keeps writing does not keep its flush waiting.
	 *
	 * A caller that leaves the session next, stops writing it, or lets another
	 * reader open its file (a branch, a move, a fork into another terminal, a
	 * /tan clone) passes `untilIdle`: each drain then waits for the
	 * writes queued while it waits too, until none is queued on the file. An
	 * entry appended during the flush could otherwise be refused after it
	 * returns, when nothing writes the session to store that entry again, or
	 * still be queued when the other reader reads the file.
	 */
	async flush(options?: { untilIdle?: boolean }): Promise<void> {
		const [generation, count] = [this.#entriesGeneration, this.#entries.length];
		const drain = options?.untilIdle ? "all" : "queued";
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
			// flush() see the write durably visible to readers: this manager's own
			// writes only, never another session's (see #drainOwnWrites).
			await this.#scheduleDiskWork(async () => {
				await this.#drainOwnWrites(drain);
			}).catch(() => undefined);
			await Promise.all(this.#pendingAppendConfirmations);
			await this.#pendingArtifactCopy?.done;
			if (this.#hasUnsavedEntries() && !waited && !this.#lockWait?.sends)
				await this.#healMissingEntriesAndSettle(false, pass === 0, drain);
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
		// Another flush's heal may hand the entries appended before this call to the store again after the waits
		// above: wait until the store takes or refuses them, not for an entry appended since. Nothing is awaited
		// between this wait and the check below.
		for (let durable = this.#durable; ; durable = this.#durable) {
			const unconfirmed = durable?.generation === generation && durable.confirmed < count;
			if (!unconfirmed || this.#pendingAppendConfirmations.size === 0) break;
			await Promise.race(this.#pendingAppendConfirmations);
		}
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
		this.#moveWriter.assertWritable();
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
	 * Settle once storage confirmed the first `count` entries of the entry array of `generation`, by an append or by a
	 * whole write ({@link #notifyStoredEntries}), or once `flushed` settles, whichever comes first: a write queued after
	 * those entries is not waited for. Rejects when `flushed` rejects first. Once the entries are confirmed, a later
	 * rejection of `flushed` is about a later write, which the persistence log reports.
	 */
	async #untilEntriesConfirmed(flushed: Promise<void>, generation: number, count: number): Promise<void> {
		const settled = flushed.then(() => true);
		for (;;) {
			const durable = this.#durable;
			if (durable?.generation === generation && durable.confirmed >= count) {
				settled.catch(() => undefined);
				return;
			}
			this.#storedEntriesSignal ??= Promise.withResolvers<void>();
			if (await Promise.race([settled, this.#storedEntriesSignal.promise])) return;
		}
	}

	/**
	 * {@link flushSync}, then, on a storage that only queues the publish
	 * (indexed backends such as SQL), the wait for that publish: the promise
	 * settles once storage confirmed the entries the session had when this is
	 * called, or once {@link flush} has settled, and rejects when one of those
	 * entries failed. A write queued after the call is not waited for, so a
	 * session that keeps writing (a running turn, its subagents' reports) does
	 * not keep the wait going; at exit the store's own exit wait takes those
	 * writes. `undefined` when the synchronous flush alone made the session
	 * durable (file and memory storage).
	 *
	 * On such a storage a rewrite queued while this manager's own earlier
	 * publish is unconfirmed fails the store's size check. That publish's
	 * confirmation rewrites the transcript, the refused entries included, so
	 * the wait covers it before {@link flush} reports what is left. When the
	 * drain of this manager's own writes fails and the flush still fails after
	 * it, the wait rejects with the drain's error (a failed write to this file,
	 * or to the path a move writes to; see {@link #drainOwnWrites}) instead of
	 * the size-check conflict the flush still holds.
	 *
	 * A completed fence that confirms ownership loss follows the sibling-or-stop
	 * path: the loss moves the session to a sibling, whose publish carries the
	 * refused entries, or under `OMP_SESSION_EXCLUSIVE=1` stops the session,
	 * which writes them nowhere. A PostgreSQL fence timeout instead latches a
	 * temporary store refusal and keeps the session ID. So the promise also
	 * rejects when the session stopped, or when storage still lacks an entry the
	 * session had when this was called, once the flush has settled.
	 *
	 * A session with a whole rewrite queued ({@link #pendingWholeRewrite}) is
	 * not made durable synchronously: on any storage the promise is then
	 * {@link flush}'s, which waits for it.
	 */
	flushSyncThenConfirm(): Promise<void> | undefined {
		const [generation, count] = [this.#entriesGeneration, this.#entries.length];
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
			// The drain hands back (and clears) the first failure of this manager's
			// own writes, and the conflict latched first keeps that failure out of the
			// persistence log: report it in place of the conflict when the flush fails too.
			flushed = this.#drainOwnWrites("queued").then(
				() => this.flush(),
				drainError =>
					this.flush().catch(() => {
						throw drainError;
					}),
			);
		}
		return this.#untilEntriesConfirmed(flushed, generation, count).then(() => {
			if (this.#exclusiveStop) {
				throw new Error("The session stopped under OMP_SESSION_EXCLUSIVE=1 before storage held its last entries.");
			}
			if (this.#hasUnsavedEntriesOf(generation, count))
				throw new Error("Storage does not hold every entry of the session.");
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
	 * that cannot read a file another writer changed ({@link #unreadFile})
	 * leaves it and goes on in a sibling, or stops under
	 * `OMP_SESSION_EXCLUSIVE=1` ({@link #moveOffSessionFile}). A close
	 * that lands takes this session out of that store's queue of refused
	 * sessions, so a content change it still owes is dropped, then sends the
	 * sessions the same store refused and waits for those sends (see
	 * {@link #sendRefusedSessions}). Waits until the store has no write queued
	 * for this session or for a file this manager left
	 * ({@link #leftFiles}), their subagents' transcripts included, since
	 * the process may exit next; {@link flush} waits for this session alone.
	 */
	async close(): Promise<void> {
		using _writer = this.#moveWriter.enter();
		await this.#close();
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
		this.#closeUnknown = undefined;
		SessionManager.#closing.add(this);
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
				const unknown = error instanceof SessionPersistenceIndeterminateError ? error : this.#diskFailure;
				// Only an exit that keeps records writes the entries down; without one, the close releases them as before.
				if (unknown instanceof SessionPersistenceIndeterminateError && SessionManager.#unsentRecordsDir)
					this.#closeUnknown = [unknown.operationError, ...unknown.recoveryErrors].some(
						inner => inner instanceof SessionWriteConflictError,
					)
						? "another-writer"
						: "unknown";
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
				// close fails early. A failed close whose transcript stays (held for a later send, see #hold, kept for the
				// exit's record, see #closeUnknown, or kept for an owner that stays open, see seal's `keepEntries`) still
				// reads them: the store then goes when the hold ends (see #unhold), or when the entries are released (see
				// releaseRetainedEntries).
				if (!failed || (!this.#heldBasis && !this.#keepsEntries && this.#closeUnknown === undefined))
					this.#releaseColdStore();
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
						await this.#storage.drainSessions(() => [...closed, ...this.#leftFiles]);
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
			if (this.#runningCloses === 0) {
				SessionManager.#closing.delete(this);
				this.#closeEnded = true;
			}
			// A write that landed while this close ran skipped it. A transcript the close left held takes that wake
			// now: it may be the only one, and nothing else sends a hold.
			if (this.#runningCloses === 0 && this.#wokeWhileClosing) {
				this.#wokeWhileClosing = false;
				if (this.#heldBasis) void this.#sendOnce();
			}
			// A close that ended with no hold and no place in the store's queue leaves nothing that sends its entries
			// again: the set the unsent report reads lets the manager go, so one its owner drops without a release is
			// neither kept nor counted. The episode stays for a release's line. A later refusal of a write it makes adds it
			// again only while that refusal queues it for the store, or a new close runs (see #closedForGood).
			if (this.#closedForGood()) this.#forgetUnsent();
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
	 * A session whose close is running is never sent (see {@link close}), nor a
	 * live one the store queue's timer would not send ({@link #takesTimedSend}):
	 * its send would write nothing, or nothing it may write, and end the chain.
	 */
	static #storeAccepted(storage: SessionStorage, sender: SessionManager): void {
		const queue = SessionManager.#refusedSessions.get(SessionManager.#storeKey(storage));
		if (!queue) return;
		for (const manager of queue) {
			if (manager === sender || manager.#storeSend) continue;
			// A close that runs sends nothing of its own here, and the hold a refused close begins can have no later
			// wake than this write: it takes this one once the close ends (see #close).
			if (manager.#runningCloses > 0) {
				manager.#wokeWhileClosing = true;
				continue;
			}
			if (manager.#heldBasis === undefined && !manager.#takesTimedSend()) continue;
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
			if (manager === sender || !queue.has(manager)) continue;
			if (manager.#runningCloses === 0) await manager.#sendOnce();
			else manager.#wokeWhileClosing = true;
		}
	}

	/**
	 * One send of this session, started after the caller returns; a send already running is joined. A copy that the
	 * joined send left held is sent once more, for all who joined it: the last writes of the host that waits here can
	 * have crossed that send, and none can cross the next, which starts after them.
	 */
	#sendOnce(): Promise<void> {
		// A wake of this session: the hold's next tick sends nothing of its own (see #armHeldEscalation).
		this.#heldWoken = true;
		if (this.#storeSend)
			return this.#storeSend.then(() =>
				this.#heldBasis && this.#keepsStored() ? (this.#storeSend ?? this.#sendOnce()) : undefined,
			);
		const send = Promise.resolve()
			.then(async () => {
				using _writer = this.#moveWriter.enter();
				await (this.#heldBasis ? this.#sendHeld() : this.#resendRefusedEntries());
			})
			.catch(error => {
				this.#noteDiskFailure(error);
			})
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
		this.#beginHold((await this.#readStoredTranscript()).state);
	}

	/**
	 * Hold `basis`, and say so when a hold begins rather than continues: a monitor closes what it saw open, and a
	 * hold assigned without a line of its own would end without ever having started. Its id names this hold: a
	 * session id and a path name the file, and one process can hold the same file twice.
	 */
	#beginHold(basis: StoredTranscriptState): void {
		// A released journal is empty, and its manager has left the resend queue: a hold over it would be held for
		// nothing, checked by nothing, and would keep saying so on its timer. The close's read of the stored
		// transcript, which comes before this, is where such a release can arrive.
		if (this.#entriesReleased) return;
		// Read after that store read, never before it: two closes that both found no hold would otherwise both open
		// one, and an unpaired open is what the id exists to prevent.
		const opening = this.#heldSince === undefined;
		this.#heldBasis = basis;
		// The held send writes the transcript whole, head included: the close owes it no more.
		this.#headOwed = false;
		// Join the resend queue where a hold begins, before it is announced: a write that lands while the
		// announcement runs (a synchronous log sink can make one) may be the only wake this hold gets.
		this.#joinStoreQueue();
		this.#enterUnsent();
		if (!opening) return;
		this.#heldSince = Date.now();
		this.#heldId = crypto.randomUUID();
		this.#heldChecks = 0;
		this.#heldWoken = false;
		this.#armHeldEscalation();
		logger.warn("Holding a session transcript a refused close could not save", this.#heldStatus("held-open"));
	}

	/**
	 * A held transcript's state, for an operator reading the log and for a monitor counting: the stable `reason`, how
	 * long the hold has lasted, how many sends have looked at the store for it, and what a person can do about it now.
	 */
	#heldStatus(reason: string): Record<string, unknown> {
		return {
			sessionFile: this.#sessionFile,
			sessionId: this.#sessionId,
			holdId: this.#heldId,
			reason,
			heldMs: this.#heldSince === undefined ? 0 : Date.now() - this.#heldSince,
			checks: this.#heldChecks,
			// After a drop the entries go only where the hold's end releases them: a sealed session whose owner did not
			// ask to keep them. A session sealed with `keepEntries`, or never sealed, still holds them.
			action:
				reason === "dropped" && !this.#entriesReleased && (!this.#released || this.#keepsEntries)
					? HELD_ACTIONS["dropped-kept"]
					: heldAction(reason),
		};
	}

	/**
	 * Say again, while nothing lands on the store, that a transcript is still held, and send it once when nothing sent
	 * it since the last tick: the sends that would report and save it run only when another write lands, so a hold
	 * nothing wakes would say nothing, and a hold whose last send was refused (or replaced nothing, its lines having
	 * changed while the store streamed them) would wait for good once nothing else writes to the store. A send that
	 * still runs is not joined, and a close that runs takes the send when it ends, as it takes a landed write's. The
	 * timer never keeps the process alive, and ends with the hold.
	 */
	#armHeldEscalation(): void {
		if (this.#heldEscalation !== undefined) return;
		const timer = setInterval(() => {
			if (this.#heldBasis === undefined) return;
			logger.warn("A held session transcript has not reached the store", this.#heldStatus("held-unsent"));
			const woken = this.#heldWoken || this.#storeSend !== undefined;
			if (!woken) {
				if (this.#runningCloses > 0) this.#wokeWhileClosing = true;
				else void this.#sendOnce();
			}
			// Cleared after this tick's own send, which is no wake: the next tick looks again.
			this.#heldWoken = false;
		}, SessionManager.heldTranscriptEscalateMs);
		timer.unref?.();
		this.#heldEscalation = timer;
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
	 * Whether a close that ended without knowing what the store holds left entries or a head the store never confirmed:
	 * the exit keeps them in a record ({@link keepUnsentAtExit}), so the owner keeps this manager's entries until then.
	 */
	keepsUnsentEntries(): boolean {
		return this.#closeUnknown !== undefined && this.#unsentRecordSource() !== undefined;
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
	 * End the hold; a sealed session has nothing left to write, so it drops its transcript too, unless its owner
	 * sealed it with `keepEntries`. A hold that existed ends with one line saying how, at the level of the line that
	 * opened it: `published`, `dropped` (after the drop's own line) or `released`.
	 */
	#unhold(outcome: "published" | "dropped" | "released" = "released"): void {
		const held = this.#heldBasis !== undefined;
		if (held) logger.warn("Held session transcript resolved", { ...this.#heldStatus(outcome), outcome });
		this.#heldBasis = undefined;
		if (this.#heldEscalation !== undefined) {
			clearInterval(this.#heldEscalation);
			this.#heldEscalation = undefined;
		}
		this.#heldSince = undefined;
		this.#heldId = undefined;
		this.#heldChecks = 0;
		// The line above reported how the hold's entries ended; no other line reports them again.
		if (held) this.#leaveUnsent();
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
		const identity = sessionFileIdentity(this.#storage, sessionFile);
		try {
			const { size, fingerprint, first } = await retryRacedRead(() =>
				readStoredTranscriptPass(sessionFile, this.#storage, parseHeader),
			);
			return { state: { kind: "present", size, fingerprint, identity }, first };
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
		// A release of the entries ends the hold (see #unhold), as any other end does, and a later hold has a basis
		// of its own: either, while the send waits on the store, ends the send. It writes nothing (an emptied journal
		// would replace the stored transcript), and says nothing of a hold that is over.
		const stale = (): boolean => this.#heldBasis !== left;
		let release: (() => void) | null | undefined;
		try {
			// A close that kept no claim (an internal appender returns its loan) takes one
			// again for the send, and leaves the transcript to a session that holds it now.
			if (!this.#sessionClaim?.release) {
				release = this.#storage.claimSession?.(this.#sessionId, sessionFile);
				if (release === null) return this.#dropHeld(sessionFile, "another session owns the file");
			}
			// This send looks at the store for the hold, by a read of the file or of what a copy lacks.
			this.#heldChecks++;
			if (this.#keepsStored() && (await this.#storage.exists(sessionFile))) {
				if (!stale()) await this.#appendHeld(sessionFile, stale);
				return;
			}
			// When the close could not read the store, the stored header says whose transcript it holds now.
			const now = await this.#readStoredTranscript(left.kind === "unread");
			if (now.state.kind === "unread" || stale()) return;
			// One body throughout: its byte count is known once a pass has read
			// every line (its digest, or the write).
			const body = this.#serializeBody();
			let digest: SessionBodyDigest | undefined;
			const storedIsBody = (stored: StoredTranscriptState): boolean => {
				if (stored.kind !== "present") return false;
				digest ??= sessionBodyDigest(body);
				return stored.size === digest.bytes && stored.fingerprint === digest.fingerprint;
			};
			if (storedIsBody(now.state)) return this.#heldSent(body);
			if (!this.#storedAsLeft(left, now.state, now.first))
				return this.#dropHeld(sessionFile, "another writer changed the file");
			const options = {
				...this.#replacing(sessionFile, body, now.state.kind === "present" ? now.state : { size: null }),
				// The store asks this last, before it publishes: a release meanwhile refuses the write.
				commitGuard: () => !stale(),
			};
			try {
				await (this.#storage.writeLinesAtomic
					? this.#storage.writeLinesAtomic(sessionFile, body.lines, options)
					: this.#storage.writeTextAtomic(sessionFile, Array.from(body.lines).join(""), options));
				await this.#storage.drain(sessionFile);
			} catch (error) {
				// The lines changed between the store's two passes over them (its streamed fallback), so it replaced
				// nothing: the hold stays, and the next landed write sends the body as it stands then.
				if (error instanceof SessionBodyLinesChangedError) return;
				if (!(error instanceof SessionWriteConflictError)) throw error;
				// A file is there after all, which a copy appends to.
				if (this.#keepsStored()) return await this.#appendHeld(sessionFile, stale);
				const stored = (await this.#readStoredTranscript()).state;
				if (stale()) return;
				if (storedIsBody(stored)) return this.#heldSent(body);
				return this.#dropHeld(sessionFile, "another writer changed the file");
			}
			if (stale()) return;
			this.#heldSent(body);
		} catch (error) {
			if (stale()) return;
			this.#noteDiskFailure(error);
			if (!isSessionStoreOutage(error)) this.#dropHeld(sessionFile, toError(error).message);
		} finally {
			release?.();
		}
	}

	/**
	 * Append the entries of a held copy that the stored file lacks, as its close does ({@link #publishAuthoritativeBody}).
	 * Rejects with what refused them. Host's writes that cross every read of the file refuse nothing, nor does a whole
	 * body whose lines changed between the store's passes (a copy moved to a sibling writes one): the copy stays held,
	 * and the next write that lands on the store sends it again.
	 */
	async #appendHeld(sessionFile: string, stale: () => boolean): Promise<void> {
		const refusal = this.#diskFailure;
		// Unlatched while it sends: an indeterminate refusal would hide what this send meets.
		this.#diskFailure = undefined;
		const lacking = new Error("The store lacks entries of a held session.");
		try {
			await this.#publishAuthoritativeBody(sessionFile, lacking, () => !stale());
		} catch (error) {
			await this.#queuedConflictRecovery;
			if (stale()) {
				this.#diskFailure ??= refusal;
				return;
			}
			// A whole body whose lines changed between the store's passes replaced nothing: the copy stays held.
			if (error instanceof SessionBodyLinesChangedError) {
				this.#diskFailure = refusal;
				return;
			}
			if (this.#durable?.confirmed !== this.#entries.length) {
				const met: unknown = this.#diskFailure ?? error;
				this.#diskFailure = refusal;
				if (met === lacking || met instanceof SessionWriteConflictError) return;
				throw met;
			}
		}
		if (stale()) {
			this.#diskFailure ??= refusal;
			return;
		}
		this.#clearDiskError("stored");
		this.#unhold("published");
	}

	#heldSent(body: SessionFileBody): void {
		this.#clearDiskError("stored");
		this.#fileIsCurrent = true;
		this.#rewriteRequired = false;
		this.#recordPublish(body.stamp, body.bytes, body.oversizedLines, true, body.identity);
		this.#materializeOwnFreshBreadcrumb();
		this.#unhold("published");
	}

	/**
	 * End the hold without a write, and say why: `reason` stays the stable code `dropped` a monitor counts, and
	 * `detail` says which writer changed the file or what the send met.
	 */
	#dropHeld(sessionFile: string, detail: string): void {
		logger.warn("Dropped a held session transcript", { ...this.#heldStatus("dropped"), sessionFile, detail });
		this.#unhold("dropped");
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
			await this.#scheduleDiskWork(() => this.#readSessionFileBack(unread)).catch((error: unknown) => {
				if (this.#sessionFile !== unread || this.#entriesReleased) return;
				// Nothing reads the file again after a close, and a held send would take the other writer's entries for
				// what the close left there. A copy the close holds stays: its send appends only what the file lacks.
				unreadable = this.#appendsOnly() && (this.#waitsForStore() || error instanceof SessionWriteConflictError);
				if (!unreadable) this.#moveOffSessionFile("replaced");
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
		if (
			(this.#storage.defersSyncPublish || readsAgain) &&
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
			// can follow, or for the sibling of one it could not read.
			const operationError =
				this.#diskFailure ?? new Error("Session entries were still unpublished when the session closed.");
			const sessionFile = this.#sessionFile;
			await this.#scheduleDiskWork(async () => {
				await this.#publishAuthoritativeBody(sessionFile, operationError);
				this.#closeOwesPublish = false;
			}).catch(() => undefined);
		}
		// The whole write of a head the store refused, or that an exit record gave this session, is published now, on any
		// store, unless a send of this session still owns the transcript: a hold, whose send writes it whole, or a send the
		// store chose. If the store refuses it again, the close fails below, and the session is held as any refused close
		// holds it.
		let publishesHead = false;
		if (
			this.#owesRefusedRewrite() &&
			!this.#heldBasis &&
			!this.#storeSend &&
			!unreadable &&
			this.#sessionFile &&
			!this.#entriesReleased &&
			!this.#exclusiveStop &&
			this.#parentLeaseRefusedFile !== this.#sessionFile &&
			!refused()
		) {
			publishesHead = true;
			const operationError =
				this.#diskFailure ?? new Error("The whole write of the session's head was still owed when it closed.");
			const sessionFile = this.#sessionFile;
			await this.#scheduleDiskWork(() => this.#publishAuthoritativeBody(sessionFile, operationError)).catch(
				() => undefined,
			);
		}
		await this.#pendingArtifactCopy?.done;
		await this.#rejectIfStopLeftEntriesUnsaved();
		// Missing content from a seal-superseded rewrite is not settled by its
		// entries' appends, nor the whole write of a head this close published and
		// the store refused again. Released entries cannot prove a failure harmless either.
		if (
			this.#diskFailure &&
			!this.#exclusiveStop &&
			(this.#entriesReleased ||
				!this.#allEntriesHandedToStorage() ||
				this.#sealSupersededRewrite ||
				(publishesHead && this.#owesRefusedRewrite()))
		) {
			throw this.#diskFailure;
		}
	}

	/** Drop this manager's hold, closing the cold store once its last manager releases it. */
	#releaseColdStore(): void {
		this.#unsubscribeColdStoreNotice?.();
		this.#unsubscribeColdStoreNotice = undefined;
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
		// Entries the store refused and never took go with the journal: say how many and why, once. A hold's
		// entries are reported by the hold's own end (see #unhold), which then leaves this episode.
		if (this.#unsentSince !== undefined && this.#heldBasis === undefined && this.#diskFailure) {
			const unconfirmedEntries = this.#unconfirmedEntryCount();
			if (unconfirmedEntries === undefined || unconfirmedEntries > 0 || this.#rewriteRequired)
				logger.warn("Dropped unsaved session entries", {
					...this.#unsentStatus(Date.now()),
					action: "These entries are not in the store, and this process no longer holds them.",
				});
		}
		this.seal();
		this.#entries = [];
		this.#entryIndexes = freshEntryIndexes(this.#entries);
		this.#recooled = undefined;
		this.#recoolCandidates.clear();
		this.#storedEntries = undefined;
		this.#durable = undefined;
		this.#refusedSessionSwitch = undefined;
		this.#index.clear();
		if (this.#closeLeftColdStore) this.#releaseColdStore();
		this.#resetColdCut(undefined, false);
		this.#closeWriterEventually();
		this.#entriesReleased = true;
		// With its entries gone there is nothing left to send.
		this.#unhold();
		this.#leaveUnsent();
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
		this.#moveWriter.assertWritable();
		const resolvedCwd = path.resolve(newCwd);
		this.#fallbackSessionDir = newSessionDir;
		if (newSessionDir) this.#sessionDir = newSessionDir;
		if (resolvedCwd === path.resolve(this.#cwd)) {
			this.#fallbackRuntimeOnly = true;
			return;
		}
		this.#updateOwner(this.#sessionFile, resolvedCwd, this.#additionalDirectories);
		this.#cwd = resolvedCwd;
		this.#fallbackRuntimeOnly = true;
		if (this.#sessionFile) {
			this.#rememberBreadcrumb(resolvedCwd, this.#sessionFile);
		}
		this.#notifyLocationListeners();
	}
	adoptRecordedCwd(): void {
		this.#moveWriter.assertWritable();
		const recordedCwd = this.#header.cwd;
		if (!recordedCwd) return;
		this.#updateOwner(this.#sessionFile, path.resolve(recordedCwd), this.#additionalDirectories);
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
		await this.#rewriteHead();
	}

	/**
	 * Add a workspace directory. Normalizes (relative to cwd), dedupes, rejects
	 * the cwd itself, persists to the session header, and triggers an atomic
	 * rewrite so the change survives a crash. Returns the resolved absolute
	 * path or `null` when the directory was already present (no-op).
	 */
	async addWorkspaceDirectory(directory: string): Promise<string | null> {
		using _writer = this.#moveWriter.enter();
		const resolved = normalizeWorkspaceDirectory(directory, this.#cwd);
		if (resolved === path.resolve(this.#cwd)) {
			throw new Error("The current working directory is already the primary workspace root.");
		}
		if (this.#additionalDirectories.includes(resolved)) return null;
		const next = [...this.#additionalDirectories, resolved];
		this.#updateOwner(this.#sessionFile, this.#cwd, next);
		this.#additionalDirectories = next;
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
		using _writer = this.#moveWriter.enter();
		const resolved = normalizeWorkspaceDirectory(directory, this.#cwd);
		const idx = this.#additionalDirectories.findIndex(p => path.resolve(p) === resolved);
		if (idx === -1) return null;
		const next = this.#additionalDirectories.filter((_, i) => i !== idx);
		this.#updateOwner(this.#sessionFile, this.#cwd, next);
		this.#additionalDirectories = next;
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
		using _writer = this.#moveWriter.enter();
		const workspace = normalizeSessionWorkspace({ cwd: this.#cwd, directories });
		const next = additionalWorkspaceDirectories(workspace);
		if (
			next.length === this.#additionalDirectories.length &&
			next.every((d, i) => d === this.#additionalDirectories[i])
		) {
			return;
		}
		this.#updateOwner(this.#sessionFile, this.#cwd, next);
		this.#additionalDirectories = next;
		if (this.#fallbackRuntimeOnly) return;
		if (this.#additionalDirectories.length > 0) {
			this.#header.additionalDirectories = this.#additionalDirectories;
		} else {
			this.#header.additionalDirectories = undefined;
		}
		await this.#persistWorkspaceDirectoriesChange();
	}

	/** Usage of every entry of the file, a copied entry counted once. */
	getUsageStatistics(): UsageStatistics {
		this.#recountEditedUsage();
		return this.#index.usageSnapshot();
	}

	/** Prompt-cache counters for this session's own assistant turns since the latest compaction or reset. */
	getAssistantCacheStatistics(): AssistantCacheStatistics {
		this.#recountEditedUsage();
		return this.#index.assistantCacheUsage();
	}

	/** Count again when an edit through this manager, or another of the same entries, changed what an entry counts. */
	#recountEditedUsage(): void {
		if (this.#countedUsageEdits === this.#entryChanges.usageEdits) return;
		this.#countedUsageEdits = this.#entryChanges.usageEdits;
		this.#index.recountUsage(this.#entries);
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
		const usage = this.getUsageStatistics();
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
		this.#turnOutputBaseline = this.getUsageStatistics().output;
		this.#turnEvalOutput = 0;
	}

	recordEvalSubagentOutput(output: number): void {
		if (Number.isFinite(output) && output > 0) this.#turnEvalOutput += output;
	}

	getTurnBudget(): { total: number | null; spent: number; hard: boolean } {
		const mainOutput = Math.max(0, this.getUsageStatistics().output - this.#turnOutputBaseline);
		return { total: this.#turnBudgetTotal, spent: mainOutput + this.#turnEvalOutput, hard: this.#turnBudgetHard };
	}

	/** The storage this session's transcripts, and its subagents', are read from and written to. */
	getStorage(): SessionStorage {
		return this.#storage;
	}

	getSessionDir(): string {
		return this.#sessionDir;
	}

	/**
	 * The session dir this manager was launched with (`--session-dir`, else the project's default one); `""` when
	 * there is none: in memory, or a session file opened without one, whose folder says nothing about the store.
	 * Unlike {@link getSessionDir}, resume and move never reassign it.
	 */
	getLaunchSessionDir(): string {
		return this.#launchSessionDir;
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

	/**
	 * Whether this is still the conversation that had `sessionId`: the id is current, or a write conflict moved
	 * the conversation to a new file and id since. False after a new, switched, forked or branched session.
	 */
	continuesSession(sessionId: string): boolean {
		return sessionId === this.#sessionId || this.#movedOffSessionIds.includes(sessionId);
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
		this.#leftFiles.add(file);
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
		using _writer = this.#moveWriter.enter();
		if (this.#released) return {};
		return await this.#artifactManagerForSession().allocatePath();
	}

	/** Save `content` as a spill read back at `spillUrl(id)`; undefined once released. */
	async saveArtifact(content: string): Promise<string | undefined> {
		using _writer = this.#moveWriter.enter();
		if (this.#released) return undefined;
		return await this.#artifactManagerForSession().save(content);
	}

	async getArtifactPath(id: string): Promise<string | null> {
		return this.#artifactManagerForSession().getPath(id);
	}

	/**
	 * Save the unsent prompt draft at this session's own key ({@link #draftKey}); an empty `text` deletes the draft
	 * a later {@link consumeDraft} would read ({@link #storedDraftKey}).
	 */
	async saveDraft(text: string): Promise<void> {
		using _writer = this.#moveWriter.enter();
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
		using _writer = this.#moveWriter.enter();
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
	 * Bumped when entries change in place (`notifyBodyMutated`, `rewriteEntries`, `patchEntries`,
	 * replay sanitizing); appends do not bump it.
	 */
	get bodyRevision(): number {
		return this.#bodyRevision;
	}

	/**
	 * Bumped by each in-place change that can reach any field of an entry. A patch cannot, and does not bump it: it sets
	 * only the fields that `EntryPatch` names ({@link patchEntries}). A reader that reads none of those fields keeps its answer for a branch
	 * view or the entry list while this count stands, and reads on from the entry where it stopped: both arrays grow only
	 * at their end. Another manager of the same entries bumps it too.
	 */
	get editRevision(): number {
		return this.#entryChanges.edits;
	}

	/** Bumped by each in-place change of an entry; see {@link firstChangedSince}. */
	get changeCount(): number {
		return this.#entryChanges.count;
	}

	/**
	 * Where on {@link getBranchView} the first entry lies that changed in place since
	 * {@link changeCount} was `count`, a change of an entry reaching its copies and a change of a copy its original too:
	 * the view's length when none on it did, 0 when that is not known. A reader that keeps an answer drops what it read
	 * from there on, and reads on from there.
	 */
	firstChangedSince(count: number): number {
		const changed = this.#entryChanges.since(count);
		return changed ? this.#index.firstReached(changed) : 0;
	}

	/**
	 * Bumped each time the entries are read in whole: a session file opened, resumed or read again (a `/resume` of the
	 * session already held, a reload), copied into a new session (`forkFrom`: `omp --fork`, a resume of a session that
	 * moved away, a `/tan` or task fork; {@link persistCopy}), a captured state restored. Records read from the entries
	 * and kept by session (image drops, the provider's fallbacks, Hindsight's full-session transcript) are read again at
	 * a new revision: another process may have continued the session file since this one last read it, and the records a
	 * read brings stand over what this process held before it.
	 */
	get loadRevision(): number {
		return this.#loadRevision;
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
	 * attribute to persistence (issue #11493). `since` is when the first write
	 * of the episode was refused, in Unix milliseconds. The first subscriber
	 * also gets each {@link SessionEntryEditConflictError} no subscriber heard:
	 * an edit a whole read refused while none was registered. The store holds
	 * the other writer's value of that entry, so it begins no episode.
	 */
	onPersistenceError(cb: (error: Error, since: number) => void): () => void {
		this.#persistenceErrorCallbacks.add(cb);
		const latched = this.getPersistenceFailure();
		if (latched) this.#tellPersistenceError(cb, latched);
		// Refused in-place edits no observer heard (see #reportEditConflict).
		for (const unheard of this.#unheardEditConflicts.splice(0))
			this.#invokePersistenceObserver(cb, unheard, Date.now());
		return () => {
			this.#persistenceErrorCallbacks.delete(cb);
		};
	}

	/**
	 * Subscribe to the end of a failure that {@link onPersistenceError} reported: the store holds every entry of the
	 * session again. A session that leaves the failed file first (a new session, a load, a switch, a fork, a delete)
	 * never stored those entries, so this manager reports no end after that.
	 */
	onPersistenceRecovered(cb: () => void): () => void {
		this.#persistenceRecoveredCallbacks.add(cb);
		return () => {
			this.#persistenceRecoveredCallbacks.delete(cb);
		};
	}

	/**
	 * Subscribe to session moves: the session now saves to a new file, not a
	 * failed write. Each subscriber receives every earlier move notice once.
	 * Pass `{ includeArchive: true }` to also receive the current incomplete
	 * archive-recovery notice. It is replayed once to late subscribers, not
	 * delivered again for an identical retry, and cleared by successful
	 * recovery or a successful session switch.
	 * Pass `{ includeColdStore: true }` to receive a warning when older
	 * entries need a replacement file or compressed memory. Late subscribers
	 * receive the current store's warnings in order.
	 */
	onPersistenceNotice(cb: (notice: SessionPersistenceNotice) => void): () => void;
	onPersistenceNotice(
		cb: (notice: SessionStorageWarning) => void,
		options: SessionStorageWarningOptions & { includeColdStore: true },
	): () => void;
	onPersistenceNotice(
		cb: (notice: SessionStorageNotice) => void,
		options: { includeArchive: true; includeColdStore?: false },
	): () => void;
	onPersistenceNotice(
		cb: (notice: SessionPersistenceNotice) => void,
		{ includeArchive, includeColdStore }: SessionStorageWarningOptions = {},
	): () => void {
		// The opt-in overload requires the wider callback; default subscribers
		// receive only move notices, preserving their existing typed contract.
		const observer = cb as (notice: SessionStorageWarning) => void;
		for (const notice of this.#persistenceNotices) {
			if (notice.reason !== "archive-recovery" || includeArchive) {
				this.#invokePersistenceObserver(observer, notice);
			}
		}
		if (includeColdStore && this.#coldStore) {
			for (const notice of this.#coldStore.notices) this.#invokePersistenceObserver(observer, notice);
		}
		this.#persistenceNoticeCallbacks.set(observer, { includeArchive, includeColdStore });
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
		return this.#noticeSessionIds.get(notice);
	}

	/**
	 * Set the session display name.
	 * @param source "user" for explicit renames; "auto" for generated titles.
	 *   Auto titles are ignored once the user has set a name.
	 */
	async setSessionName(name: string, source: SessionTitleSource = "auto", trigger?: string): Promise<boolean> {
		using _writer = this.#moveWriter.enter();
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
		this.#noteAppended(entry);
		this.#index.insert(entry);
		this.#notifyEntryAppended(entry);
		await this.#persistTitleChangeEntry(entry);
		// Keep the recent-sessions title index current so welcome-screen lookups
		// never have to content-scan this session's file. Another client's session
		// stays out: the picker lists indexed titles without reading the header.
		// The title recorded is the one that stands: the write can take in another
		// writer's user rename that outranks this one (#takeStandingTitle).
		if (this.#persist && this.#storage instanceof FileSessionStorage && !this.#header.origin) {
			const stands = this.#sessionName ?? title;
			recordMaskedHistory(this, stands, "title", stored => recordSessionTitle(this.#sessionId, stored));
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
	async appendCustomEntriesToSession(
		sessionId: string,
		sessionPath: string,
		entries: ReadonlyArray<{ customType: string; data: unknown }>,
		options?: { holding?: readonly string[] },
	): Promise<CustomEntriesAppend> {
		using _writer = this.#moveWriter.enter();
		if (this.#exclusiveStop) return "refused";
		// A switch still holds the outgoing writer until it commits. Only this
		// manager's recorded journal in this storage can borrow that counted claim.
		// The append checks its loaded header and the claim's release generation too.
		const left = this.#leftSessions.get(sessionId);
		if (left && isSameJournalFile(left.file, sessionPath)) {
			if (this.#storage.sessionClaimLost?.(sessionLeaseId(sessionPath) || sessionId)) {
				this.giveUpSessionClaim(sessionId);
				return "refused";
			}
			for (const claim of this.#switchClaims.values()) {
				if (claim.sessionId !== sessionId || !claim.release || !isSameJournalFile(claim.file, sessionPath))
					continue;
				claim.refs++;
				return await SessionManager.#appendCustomEntriesToFile(
					sessionId,
					sessionPath,
					entries,
					this.#storage,
					options,
					claim,
				);
			}
		}
		return await SessionManager.appendCustomEntriesToFile(sessionId, sessionPath, entries, this.#storage, options);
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
	 * entries this session holds, and announce each target it changed as {@link patchEntries} does: the body revision
	 * and change count move and the entry indexes are told (no field a patch sets is a branch-fact input). A cold target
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
		if (patched) this.#noteBodyPatched(replayed);
		return patched;
	}

	/**
	 * The live header and entries, for collab replication. Nothing is copied:
	 * the host mutates entries in place on rewrite paths, so callers must not
	 * mutate what this returns and must serialize it synchronously, before any
	 * such rewrite can run.
	 */
	snapshotForReplication(): { header: SessionHeader; entries: readonly SessionEntry[] } {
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
			id: generateId(this.#index),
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
			id: generateId(this.#index),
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

	/**
	 * Append the session's model preset (`null`: it is on none and holds no edits) as a child of the
	 * current leaf, then advance the leaf. Edits made on no preset record `preset: null` with them.
	 */
	appendModelPreset(preset: SessionModelPreset | null): void {
		this.#recordEntry({
			type: "model_preset",
			...this.#freshEntryFields(),
			...preset,
			preset: preset?.preset ?? null,
		});
	}

	/**
	 * The model preset the active branch last recorded: `null` when it left its preset without edits
	 * of its own, undefined when it never recorded one. A session file can hold anything: malformed
	 * entries are skipped, malformed role selectors and thinking levels dropped.
	 */
	getModelPreset(): SessionModelPreset | null | undefined {
		const entry = this.getBranch().findLast(
			candidate =>
				candidate.type === "model_preset" && (candidate.preset === null || typeof candidate.preset === "string"),
		);
		if (entry?.type !== "model_preset") return undefined;
		const preset: SessionModelPreset = entry.preset === null ? {} : { preset: entry.preset };
		if (isRecord(entry.roles)) {
			const roles: Record<string, string | null> = {};
			for (const [role, value] of Object.entries(entry.roles)) {
				if (value === null || (typeof value === "string" && value.trim() !== "")) roles[role] = value;
			}
			preset.roles = roles;
		}
		if (cfgDefaultThinkingLevel.accepts(entry.defaultThinkingLevel)) {
			preset.defaultThinkingLevel = entry.defaultThinkingLevel;
		}
		if (preset.preset === undefined && !hasSessionModelPresetEdits(preset)) return null;
		return preset;
	}

	/** Read the latest sampling snapshot, even after moving to another conversation branch. */
	getSamplingOverrides(): SamplingOverrides | undefined {
		return this.#latestSamplingChange()?.sampling;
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

	/** Append a compaction as a child of the current leaf, then advance the leaf. */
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
			idle?: CompactionEntry["idle"];
			providerReplayThroughEntryId?: string;
			tokensAfter?: number;
		} = {},
	): string {
		const entry: CompactionEntry<T> = {
			type: "compaction",
			...this.#freshEntryFields(),
			summary,
			shortSummary,
			firstKeptEntryId,
			tokensBefore,
			tokensAfter: options.tokensAfter,
			method: options.method,
			idle: options.idle,
			providerReplayThroughEntryId: options.providerReplayThroughEntryId,
			details: options.details,
			fromExtension: options.fromExtension,
			preserveData: options.preserveData,
		};
		this.#recordEntry(entry);
		return entry.id;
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
	 * Announce in-place entry updates whose persistence is handled separately. The changed entries are not named, so the branch facts are found again, the cut is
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
	 * instances hear of it first ({@link SessionEntryIndexHooks.unknownChange}), with every entry noted.
	 */
	#renoteEntries(): void {
		for (const index of this.#entryIndexes.values()) index.unknownChange?.();
		this.#startRenote();
	}

	/**
	 * Put fresh entry indexes over `#entries` in place, which note the entries in slices of {@link ENTRY_NOTE_SLICE},
	 * in list order, with a turn of the event loop between slices; an entry appended meanwhile is noted by the slice
	 * that reaches it, at the same position. A reader of the indexes, a change that names entries and the next
	 * re-index first finish their notes ({@link #entryIndexes}), so each finds every entry noted, as after one pass.
	 */
	#startRenote(): void {
		const entries = this.#entries;
		const renote = { indexes: freshEntryIndexes(entries), entries, next: 0 };
		this.#entryIndexesNoted = renote.indexes;
		this.#renote = renote;
		this.#noteSlice(renote);
	}

	/** Note the next {@link ENTRY_NOTE_SLICE} entries while `renote` is the build under way, then let the loop turn. */
	#noteSlice(renote: EntryRenote): void {
		if (this.#renote !== renote) return;
		// The list was replaced without fresh indexes: they note the rest of the list they were made over, as one pass did.
		if (renote.entries !== this.#entries) return this.#finishRenote();
		const end = Math.min(renote.entries.length, renote.next + ENTRY_NOTE_SLICE);
		for (; renote.next < end; renote.next++) noteEntry(renote.indexes, renote.entries[renote.next]!, renote.next);
		if (renote.next < renote.entries.length) setImmediate(() => this.#noteSlice(renote));
		else this.#renote = undefined;
	}

	/** Note every entry the build under way has not noted yet ({@link #startRenote}). */
	#finishRenote(): void {
		const renote = this.#renote;
		if (!renote) return;
		this.#renote = undefined;
		for (; renote.next < renote.entries.length; renote.next++) {
			noteEntry(renote.indexes, renote.entries[renote.next]!, renote.next);
		}
	}

	/** Note `entry`, just appended to `#entries`, unless the build under way notes it when its slice reaches it. */
	#noteAppended(entry: SessionEntry): void {
		if (this.#renote?.entries === this.#entries) return;
		noteEntry(this.#entryIndexes, entry, this.#entries.length - 1);
	}

	/**
	 * Tell the entry indexes that `changed` changed in place, and take each as a re-cool candidate: the re-cool
	 * decides again every entry the indexes hear about. The next build or re-cool checks whether the change moved what
	 * the applied cut keeps whole ({@link #coldRulesMoved}).
	 */
	#noteChanged(changed: Iterable<SessionEntry>): void {
		for (const entry of changed) {
			forgetEntryUnits(entry);
			this.#recoolCandidates.add(entry);
			this.#uncheckedChanges.add(entry);
			for (const index of this.#entryIndexes.values()) index.changed?.(entry);
		}
	}

	#notePublished(changed: SessionEntry): void {
		this.#recoolCandidates.add(changed);
		for (const index of this.#entryIndexes.values()) index.changed?.(changed);
	}

	/** Any field of `changed` may have changed; of any entry when none is named. */
	#noteBodyChanged(changed?: Iterable<SessionEntry>): void {
		if (changed === undefined) forgetEntryUnits();
		this.#bodyRevision++;
		this.#entryChanges.noteEdited(changed);
	}

	/** Patches, or a prune another writer recorded, changed `changed`. */
	#noteBodyPatched(changed: Iterable<SessionEntry>): void {
		this.#bodyRevision++;
		this.#entryChanges.notePatched(changed);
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
	 * that {@link patchEntries} can describe go through it instead. When the
	 * write meets another writer's write, an entry that writer changed and
	 * this session left as it last read or wrote it takes the other writer's
	 * value; an in-place edit of an entry the other writer changed too is
	 * refused: the journal and the session keep the other writer's value, the
	 * rest of the write lands, and this rejects with a
	 * {@link SessionEntryEditConflictError} that holds the refused edits. An
	 * edit that gave the entry the other writer's value, as the store writes
	 * it (masked when the store masks), is no conflict.
	 */
	async rewriteEntries(): Promise<void> {
		using _writer = this.#moveWriter.enter();
		this.notifyBodyMutated();
		this.#editsUnpublished = true;
		// In-place edits may have changed parents or bodies the branch memo was built from.
		this.#index.detachBranchView();
		if (!this.#persist || !this.#sessionFile) return;
		this.#rewriteRequired = true;
		this.#askedWhole = true;
		const refused = new Map<string, SessionEntry[]>();
		this.#editConflictSinks.add(refused);
		try {
			await this.#rewriteAtomically();
		} catch (error) {
			if (refused.size > 0) throw new SessionEntryEditConflictError(refused, { cause: error });
			throw error;
		} finally {
			this.#editConflictSinks.delete(refused);
		}
		if (refused.size > 0) throw new SessionEntryEditConflictError(refused);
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
	 * A whole write that meets another writer's change to a target keeps it
	 * and the patch both when the patch went as a record; the rewrite instead
	 * refuses the patch as {@link rewriteEntries} refuses an in-place edit, and
	 * the persistence-error observers hear the refusal (the next one registered
	 * when none is).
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
		const targets = changes.map(change => change.target);
		const apply = () => {
			for (const { target, patch } of changes) setPatchedFields(target, patch);
		};
		if (rewrite) apply();
		else this.#notePatchedBases(targets, apply);
		this.#noteChanged(targets);
		if (!rewrite) {
			this.#noteBodyPatched(targets);
			this.appendCustomEntry(ENTRY_PATCH_CUSTOM_TYPE, data);
		}
		try {
			await (rewrite ? this.rewriteEntries() : this.flush());
		} catch (error) {
			// A refused edit is the other writer's value standing, not a write that failed; the write's own failure is.
			if (error instanceof SessionEntryEditConflictError) {
				this.#reportEditConflict(error);
				if (error.cause !== undefined) this.#noteDiskFailure(error.cause);
			} else {
				this.#noteDiskFailure(error);
			}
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
	 * @param startedTurn A run took the message as its input
	 */
	appendCustomMessageEntry<T = unknown>(
		customType: string | undefined,
		content: string | (TextContent | ImageContent)[] | undefined,
		display: boolean | undefined,
		details?: T,
		attribution: MessageAttribution | undefined = "agent",
		timestamp?: number,
		excludeFromContext?: boolean,
		promptPrelude?: boolean,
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
			promptPrelude,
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
	appendCustomMessage<T>(message: CustomMessage<T> & Pick<CustomMessageEntry, "promptPrelude">): string {
		return this.appendCustomMessageEntry(
			message.customType,
			message.content,
			message.display,
			message.details,
			message.attribution,
			message.timestamp,
			message.excludeFromContext,
			message.promptPrelude,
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
		const names = new Set<string>();
		for (const entry of this.#index.branchView()) {
			if (entry.type !== "ttsr_injection") continue;
			for (const name of entry.injectedRules) names.add(name);
		}
		return [...names];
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
		const branch = this.#index.branchView();
		const { editRevision } = this;
		let scan = this.#credentialPinScans.get(branch);
		if (!scan || scan.editRevision !== editRevision) {
			scan = { editRevision, scanned: 0, pins: new Map() };
			this.#credentialPinScans.set(branch, scan);
		}
		const { pins } = scan;
		for (; scan.scanned < branch.length; scan.scanned++) {
			const entry = branch[scan.scanned]!;
			if (entry.type === "credential_pin") {
				pins.set(entry.provider, { hash: entry.hash, lastUsedAt: new Date(entry.timestamp).getTime() });
			} else if (entry.type === "message" && entry.message.role === "assistant") {
				const pin = pins.get(entry.message.provider);
				if (pin) pin.lastUsedAt = Math.max(pin.lastUsedAt, entry.message.timestamp);
			}
		}
		return new Map(Array.from(pins, ([provider, pin]) => [provider, { ...pin }]));
	}

	/** The model changes of the current branch, oldest first. A call reads the entries added or changed since the last. */
	#modelChanges(): readonly ModelChangeEntry[] {
		const branch = this.#index.branchView();
		const { changeCount } = this;
		let scan = this.#modelChangeScans.get(branch);
		if (!scan) {
			scan = { changes: changeCount, scanned: 0, entries: [], positions: [] };
			this.#modelChangeScans.set(branch, scan);
		}
		const { entries, positions } = scan;
		if (scan.changes !== changeCount) {
			const first = this.firstChangedSince(scan.changes);
			scan.changes = changeCount;
			scan.scanned = Math.min(scan.scanned, first);
			while (positions.length > 0 && positions.at(-1)! >= first) {
				positions.pop();
				entries.pop();
			}
		}
		for (; scan.scanned < branch.length; scan.scanned++) {
			const entry = branch[scan.scanned]!;
			if (entry.type !== "model_change") continue;
			entries.push(entry);
			positions.push(scan.scanned);
		}
		return entries;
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
		return lastModelChangeRole(this.#modelChanges(), options);
	}

	/**
	 * The newest model change on the current branch, of any role; undefined when none was recorded. The router's move
	 * to a fallback and its return ({@link isRouterModelChange}) are passed over: the route serving the session is not
	 * its choice of model.
	 */
	getLastModelChange(): ModelChangeEntry | undefined {
		return this.#modelChanges().findLast(entry => !isRouterModelChange(entry));
	}

	/**
	 * What the current branch records after {@link getLastModelChange}'s change: `served`, the selector fallback that
	 * change recorded gave its first answer (a `selector-fallback-served` entry names the change; a reply after the
	 * change from a run that started before it is the earlier route's, and records nothing); `noticed`, a
	 * `model-fallback-notice` follows the change (a notice the session delivered to the model). Both false while the
	 * branch holds no model change.
	 */
	getAfterLastModelChange(): { served: boolean; noticed: boolean } {
		const branch = this.#index.branchView();
		const servedIds = new Set<unknown>();
		let noticed = false;
		for (let index = branch.length - 1; index >= 0; index--) {
			const entry = branch[index]!;
			if (entry.type === "model_change" && !isRouterModelChange(entry)) {
				return { served: servedIds.has(entry.id), noticed };
			}
			if (entry.type === "custom_message" && entry.customType === MODEL_FALLBACK_NOTICE_TYPE) noticed = true;
			if (
				entry.type === "custom" &&
				entry.customType === SELECTOR_FALLBACK_SERVED_ENTRY_TYPE &&
				isRecord(entry.data)
			) {
				servedIds.add(entry.data.entryId);
			}
		}
		return { served: false, noticed: false };
	}

	/**
	 * Whether the branch's newest model change is the router's move to a fallback: the requested model may then have
	 * no credential, and a restore keeps it, since the next run's route serves the session.
	 */
	servedByFallback(): boolean {
		const newest = this.#index.branchView().findLast(entry => entry.type === "model_change");
		return newest?.type === "model_change" && isRouterModelChange(newest) && newest.resolvedModelIsFallback === true;
	}

	/**
	 * The newest model change on the current branch when it selected a model for
	 * this session only (`temporary`, or a prewalk handoff); undefined when the
	 * newest change assigned a role, was a context promotion, or none was recorded.
	 * The router's move to a fallback and its return ({@link isRouterModelChange}) are
	 * passed over: the route serving the session is not its choice.
	 */
	getSessionLocalModelChange(): ModelChangeEntry | undefined {
		const change = this.getLastModelChange();
		return change?.role === TEMPORARY_MODEL_CHANGE_ROLE || change?.role === PREWALK_MODEL_CHANGE_ROLE
			? change
			: undefined;
	}

	getEntry(id: string): SessionEntry | undefined {
		return this.#index.get(id);
	}

	/** The active leaf's place in the session tree ({@link SessionEntryIndex.treePosition}). */
	getTreePosition(): SessionTreePosition | undefined {
		return this.#index.treePosition();
	}

	/** How many times the active branch's context was compacted (the status line's `1M ×2`). */
	getCompactionCount(): number {
		return this.#index.compactionCount();
	}

	/** The active branch's newest compaction entry (the live object, so in-place updates show), or null. */
	getLatestCompaction(): CompactionEntry | null {
		return this.#index.latestCompaction();
	}

	/** All direct children of an entry. */
	getChildren(parentId: string): SessionEntry[] {
		return this.#index.childrenOf(parentId);
	}

	getLabel(id: string): string | undefined {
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
	 * `getEntries()` when you need a snapshot that survives appends.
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
	 * Snapshot of the active branch with its branch-local edits applied: a tool result, thinking block, image or
	 * other block that a shake or the per-turn stale-result prune dropped or shortened holds here what the model
	 * gets in its place, while {@link getBranch} returns the stored original. It is still the whole branch: it lists
	 * the entries before the newest compaction's kept start and before the newest `/clear`, which the model no
	 * longer has, so ask whether the model still holds something only after that boundary. The changes made to
	 * each request as it is sent (image eviction, `context` handlers, masking) are not applied. The live build
	 * reads these same entries: never change them. Rebuild state and show history from {@link getBranch}.
	 */
	getModelBranch(): SessionEntry[] {
		return this.getModelBranchView().slice();
	}

	/** Read-only model branch for synchronous accounting and context assembly. */
	getModelBranchView(): readonly SessionEntry[] {
		return this.#index.modelBranchView(this.#bodyRevision, this.#appliedCut);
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
		const branch = this.#index.branchView();
		const facts = this.#index.branchFacts();
		const compactions = readCompactions(branch, this.#coldCutModel, facts);
		return this.#index.branchViewFrom(coldCutPathIndex(branch, compactions, facts), compactions, this.#bodyRevision);
	}

	/**
	 * What the manager keeps of {@link getBranchView} ({@link BranchFacts}): indices in that array, its compactions and
	 * each entry's by id among them. Live and read-only: an append at the leaf extends it, any other change of the
	 * branch or its facts replaces it, so read it at the call and never hold it.
	 */
	getBranchFacts(): BranchFacts {
		return this.#index.branchFacts();
	}

	/** What a build of this session's context passes to keep the prompts beside its archive between builds. */
	get retainedPrompts(): NonNullable<BuildSessionContextOptions["retainedPrompts"]> {
		return { slot: this.#retainedPromptsSlot, changeCount: this.changeCount };
	}

	/** What a model-context build of this session passes to keep what it reads of the entries before its kept region. */
	get branchPrefix(): NonNullable<BuildSessionContextOptions["branchPrefix"]> {
		return { slot: this.#branchPrefixSlot, changeCount: this.changeCount };
	}

	/**
	 * The mode, its data and whether a model is recorded, as {@link buildSessionContext} reads them, from the branch's
	 * entries: the newest mode change, and any model change that names a model or assistant reply with a real model.
	 */
	modeFacts(): SessionModeFacts {
		const branch = this.#index.branchView();
		const last = branch.findLast((entry): entry is ModeChangeEntry => entry.type === "mode_change");
		const hasModel = branch.some(
			entry =>
				(entry.type === "model_change" && !!entry.model) ||
				(entry.type === "message" && entry.message.role === "assistant" && entry.message.model !== "<synthetic>"),
		);
		// A recorded plan pause already restored the normal tools and model.
		return { mode: !last || last.mode === "plan_paused" ? "none" : last.mode, modeData: last?.data, hasModel };
	}

	/**
	 * Keep whole the messages of the window a chat draws of the full transcript, from the window's start
	 * ({@link displayWindowStart}, `historyMessages` stored messages before the collapsed transcript's start) to the
	 * cut: each whose size whole fits `DISPLAY_WINDOW_MAX_RECORD_BYTES`, the newest first, at most
	 * `DISPLAY_WINDOW_MESSAGE_FACTOR` times `historyMessages` of them and `DISPLAY_WINDOW_MAX_BYTES` together, so a
	 * redraw after a compaction reads none back from the store. One that leaves the window goes back to the store at
	 * the next full re-cool; undefined keeps none. Only where entries live changes: what a context build returns stays
	 * as it is. The next context build applies a changed value, as it applies a compaction, a `/clear` or a branch move.
	 */
	keepDisplayWindowWhole(historyMessages: number | undefined): void {
		const limit = historyMessages !== undefined && historyMessages > 0 ? historyMessages : undefined;
		if (limit === this.#displayWindowMessages) return;
		this.#displayWindowMessages = limit;
		this.#coldCutStale = true;
	}

	/**
	 * Build the session context (LLM messages), or — with `{ transcript: true }` —
	 * the full-history display transcript, from the current leaf path. For a
	 * request-only replay policy, pass `measureOnly: true` to leave the agent's
	 * cold cut alone.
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
		const buildOptions = this.#contextBuildOptions(options);
		// A frame resolver can append to the live branch while the context is built.
		const branch = options?.transcript
			? this.getBranch()
			: [...this.#index.modelBranchView(this.#bodyRevision, stale?.rules ?? this.#appliedCut)];
		const context = buildBranchContext(branch, buildOptions);
		// Applied: a hydration or a build that throws leaves the cut stale, so
		// the next build applies it again instead of reading the entries it
		// keeps through their accessors.
		if (stale) this.#markColdCutApplied(stale);
		return context;
	}

	/**
	 * {@link buildSessionContext} with `{ transcript: true }` as work run in slices (`utils/sliced-work.ts`), for a
	 * reader of the whole display transcript that must leave the event loop its turns. A stale cut is applied in full
	 * before the first slice, so no build that runs between the slices applies it again; then the build walks the branch
	 * as it was when the work started. Entries are read as the walk reaches them: the caller checks between slices that
	 * none on that branch changed in place ({@link changeCount}, {@link firstChangedSince}).
	 */
	*transcriptContextWork(options?: Omit<SessionContextBuildOptions, "transcript">): Generator<void, SessionContext> {
		const transcriptOptions: SessionContextBuildOptions = { ...options, transcript: true };
		this.#takeStaleTranscriptCut(transcriptOptions);
		const buildOptions = this.#contextBuildOptions(transcriptOptions);
		return yield* buildBranchContextWork(this.getBranch(), buildOptions);
	}

	/**
	 * A read of the display transcript's turns `view.turns`, built back from the branch's leaf (`transcript-tail.ts`)
	 * as work run in slices, with what {@link transcriptContextWork} would read of the whole transcript before it: its
	 * text, or `undefined` where only that whole build gives it. The stale cut is applied first, as there.
	 */
	*transcriptTailWork(
		options: Omit<SessionContextBuildOptions, "transcript"> | undefined,
		view: TranscriptViewOptions,
	): Generator<void, string | undefined> {
		const transcriptOptions: SessionContextBuildOptions = { ...options, transcript: true };
		this.#takeStaleTranscriptCut(transcriptOptions);
		return yield* transcriptTailWork(this.getBranch(), this.#contextBuildOptions(transcriptOptions), view);
	}

	/** Apply a stale cut in full before a display transcript's sliced work starts, so no build between its slices does. */
	#takeStaleTranscriptCut(options: SessionContextBuildOptions): void {
		const stale = this.#staleColdBoundary(options);
		if (!stale) return;
		this.#applyColdBoundary(stale.boundary, "hydrate");
		this.#coldStore?.takeHydrated(this.#owns);
		this.#markColdCutApplied(stale);
	}

	#contextBuildOptions(options: SessionContextBuildOptions | undefined) {
		return {
			resolveFrameData: (data: string) => this.resolveFrameData(data),
			journal: this.#journal,
			retainedPrompts: this.retainedPrompts,
			branchPrefix: this.branchPrefix,
			...options,
			diagnosticTranscript:
				options?.diagnosticTranscript || (options?.transcript && isToolArchive(this.#sessionFile)),
		};
	}

	/** Record the cut `stale` as applied, and take the entries it leaves behind cold again. */
	#markColdCutApplied(stale: { boundary: ColdBoundary; rules: ColdRules }): void {
		this.#coldCutStale = false;
		this.#appliedCut = appliedCutOf(stale.rules);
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

	/**
	 * The display transcript (`buildSessionContext({ transcript: true })`) of
	 * the active branch from its newest compaction or `/clear` on. The full transcript ends
	 * with these same messages, since that compaction renders as its summary
	 * there too, so a reader of the last turns (the retry check of an idle
	 * session) gets them without reading an entry before the compaction.
	 */
	buildTranscriptSinceCompaction(): SessionContext["messages"] {
		const branch = this.#index.branchView();
		const start = branch.findLastIndex(entry => entry.type === "compaction" || entry.type === "reset_boundary");
		if (start < 0) return this.buildSessionContext({ transcript: true }).messages;
		return buildBranchContext(branch.slice(start), {
			transcript: true,
			diagnosticTranscript: isToolArchive(this.#sessionFile),
			resolveFrameData: data => this.resolveFrameData(data),
		}).messages;
	}

	/** Prompt blocks for a snapcompact archive, budgeted and resolved as {@link buildSessionContext} attaches them:
	 *  frames past `maxFrameDataBytes` of base64 (the reading model's {@link snapcompact.frameDataBytesBudget}) are
	 *  omitted, oldest first. */
	snapcompactHistoryBlocks(archive: snapcompact.Archive, maxFrameDataBytes: number): (TextContent | ImageContent)[] {
		const resolveFrameData = (data: string) => this.resolveFrameData(data);
		return snapcompact.historyBlocks(
			archive,
			snapcompactHistoryBlockOptions(archive, { resolveFrameData, maxFrameDataBytes }),
		);
	}

	/** A snapcompact frame's payload, read from the blob store when persistence externalized it. */
	resolveFrameData(data: string): snapcompact.LazyFrameData | undefined {
		return lazyImageDataSync(this.#blobs, data);
	}

	/** Strip stale OpenAI Responses replay metadata from loaded assistant entries. */
	sanitizeLoadedOpenAIResponsesReplayMetadata(): boolean {
		const changed: SessionEntry[] = [];
		// A cold entry was sanitized when it was loaded, before it went cold.
		for (const entry of this.#entries) {
			if (!isColdEntry(entry) && SessionManager.#sanitizeLoadedEntry(entry)) changed.push(entry);
		}
		if (changed.length === 0) return false;
		this.#noteChanged(changed);
		this.#noteBodyChanged(changed);
		return true;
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
		using _writer = this.#moveWriter.enter();
		if (this.#header.id !== sessionId || this.#header.requestCaptureStop) return;
		this.#header.requestCaptureStop = reason;
		if (!this.#persist || !this.#sessionFile || !this.#shouldHaveSessionFile()) return;
		await this.#rewriteHead();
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
		using _writer = this.#moveWriter.enter();
		if (this.#sessionId !== sessionId || !this.holdsRequestCaptureLease(sessionId)) return false;
		if (this.#header.requestCaptureDestination) return this.#header.requestCaptureDestination === destination;
		this.#header.requestCaptureDestination = destination;
		if (this.#shouldHaveSessionFile()) {
			await this.#rewriteHead();
		}
		return this.holdsRequestCaptureLease(sessionId);
	}

	static getInheritedProviderPromptCacheKey(header: SessionHeader | undefined): string | undefined {
		return header?.taskPromptCacheKey !== undefined ? undefined : (header?.providerPromptCacheKey ?? header?.id);
	}

	/** Seed automatic affinity without turning a legacy fork identity into an explicit override. */
	async setTaskPromptCacheKey(key: string): Promise<void> {
		using _writer = this.#moveWriter.enter();
		if (this.#header.taskPromptCacheKey === key && this.#header.providerPromptCacheKey === undefined) return;
		this.#header.taskPromptCacheKey = key;
		this.#header.providerPromptCacheKey = undefined;
		if (!this.#persist || !this.#sessionFile || !this.#shouldHaveSessionFile()) return;
		await this.#rewriteHead();
	}

	/** Forget an inherited `providerPromptCacheKey` the live session stopped sending; a different key is kept. */
	async dropProviderPromptCacheKey(key: string): Promise<void> {
		using _writer = this.#moveWriter.enter();
		if (this.#header.providerPromptCacheKey !== key) return;
		this.#header.providerPromptCacheKey = undefined;
		if (!this.#persist || !this.#sessionFile || !this.#shouldHaveSessionFile()) return;
		await this.#rewriteHead();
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

	hasEntries(): boolean {
		return this.#entries.length > 0;
	}

	/** All session entries (excludes header). Returns a shallow copy. */
	getEntries(): SessionEntry[] {
		return [...this.#entries];
	}

	/** Recoveries of the active cold store, in the order they occurred. */
	coldStoreNotices(): readonly ColdStoreNotice[] {
		return this.#coldStore?.notices ?? [];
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
			storeBacking: store?.backing ?? null,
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
		const counted = countedUsage(entry);
		let result: T;
		try {
			result = update(entry);
		} finally {
			this.#noteBodyChanged([entry]);
			this.#noteChanged([entry]);
			this.#index.recheckBranchFacts([entry]);
			if (!Bun.deepEquals(countedUsage(entry), counted)) this.#entryChanges.usageEdits++;
		}
		if (wasCold) {
			convertToColdEntry(entry, () => this.#openColdStore());
			this.#compactColdStore();
		}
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
		this.#takeHydrated();
		const last = this.#recooled;
		const entries = this.#entries;
		const path = this.#index.branchView();
		const facts = this.#index.branchFacts();
		const rules = this.#coldRulesFor(path, this.#coldCutModel, facts);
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
		this.#compactColdStore();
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
		this.#appliedCut = appliedCutOf(rules);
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
		return conversationTip(this.#entries, this.#index.branchView());
	}

	/**
	 * The session as a tree. A well-formed session has exactly one root; orphaned
	 * entries (broken parent chain) are returned as roots too. `entryOf` gives the
	 * entry a node holds, such as a copy fit to leave the process.
	 */
	getTree(entryOf?: (entry: SessionEntry) => SessionEntry): SessionTreeNode[] {
		return this.#index.tree(this.#entries, entryOf);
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
		using _writer = this.#moveWriter.enter();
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
		} else if (
			children.every(
				child =>
					child.type === "service_tier_change" ||
					child.type === "model_preset" ||
					child.type === "sampling_change",
			)
		) {
			for (const child of children) {
				if (child.type === "service_tier_change") this.appendServiceTierChange(child.serviceTier);
				else if (child.type === "sampling_change") this.appendSamplingChange(child.sampling);
				else if (child.type === "model_preset") {
					const { preset, roles, defaultThinkingLevel } = child;
					this.appendModelPreset({ preset: preset ?? undefined, roles, defaultThinkingLevel });
				}
			}
		}
		await this.flush();
	}

	/**
	 * Append copies to the current leaf in order, with fresh ids, parents and runtimes, each selecting itself (no
	 * `activeLeafId`); keep timestamps, usage and cache-refresh state. `copyOf` always names the first original, so
	 * journal-wide totals count a logical call once while branch readers retain its active copy.
	 *
	 * References follow the copied branch: labels mark their target's copy, a shake shortens the copies of
	 * the entries it names, a served fallback names its model change's copy, and compactions keep the region
	 * they kept (`compactionKeptStart`). A copied boundary names its copy; a boundary left off the branch
	 * names the first copy (`firstKeptEntryId`) or the leaf before copying (`providerReplayThroughEntryId`).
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
			// A copy goes on the current leaf and selects itself. The original's `activeLeafId` names the leaf of the branch
			// it was written beside, which can be an entry the caller has just taken off: replayed, it would select that one.
			delete copy.activeLeafId;
			if (copy.type === "label") copy.targetId = copyIds.get(copy.targetId) ?? copy.targetId;
			if (copy.type === "custom" && copy.customType === SHAKE_DELTA_TYPE)
				copy.data = copiedShakeData(copy.data, copyIds);
			if (copy.type === "custom" && copy.customType === SELECTOR_FALLBACK_SERVED_ENTRY_TYPE && isRecord(copy.data)) {
				const { entryId } = copy.data;
				if (typeof entryId === "string") copy.data = { ...copy.data, entryId: copyIds.get(entryId) ?? entryId };
			}
			if (copy.type === "compaction") {
				const keptId = copy.firstKeptEntryId;
				if (keptId !== "" && leftOff(keptId)) copy.firstKeptEntryId = copyIds.get(keptId) ?? firstCopyId;
				const throughId = copy.providerReplayThroughEntryId;
				if (throughId && leftOff(throughId)) {
					copy.providerReplayThroughEntryId = copyIds.get(throughId) ?? leafBefore ?? undefined;
				}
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
			id: generateId(this.#index),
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
			/** Spill files the copy leaves behind: ones running commands are still writing. */
			skipArtifacts?: ReadonlySet<string>;
			subagentTree?: SubagentTreeSpend;
			onTranscriptReplaced?: () => void;
		},
	): string | undefined {
		this.#moveWriter.assertWritable();
		const trigger = options?.trigger;
		const sourceSessionFile = this.#sessionFile;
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
		// An entry after a dropped label takes that label's own (kept) parent, so the
		// copied branch stays linked.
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
			if (!reparented && entry.activeLeafId === undefined) {
				entriesToKeep.push(entry);
				continue;
			}
			const overrides: { parentId?: string | null; activeLeafId?: undefined } = {};
			if (reparented) overrides.parentId = parentId;
			if (entry.activeLeafId !== undefined) overrides.activeLeafId = undefined;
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
		this.#header = header;
		this.#entries = [...entriesToKeep, ...labels];
		this.#pendingDurabilityNotifications = [];
		options?.onTranscriptReplaced?.();
		if (samplingChange && !keptIds.has(samplingChange.id)) {
			this.#entries.push({ ...samplingChange, parentId, activeLeafId: parentId });
		}
		this.#recordLeftSession(this.#sessionId, sourceSessionFile);
		this.#sessionId = newSessionId;
		this.#leaselessWritable.add(newSessionId);
		this.#movedOffSessionIds = [];
		this.#archiveLineage = undefined;
		this.#setArchiveRestoreNotice(undefined);
		this.#taskSiblingCandidate = undefined;
		this.#sessionName = header.title;
		this.#titleSource = header.titleSource;
		this.#titleUpdatedAt = timestamp;
		this.#hasTitleSlot = true;
		this.#reindexEntries();
		if (options?.subagentTree) header.forkBaseline = this.#forkBaseline(options.subagentTree);
		this.#journal = { copiedFrom: this.#journal };
		this.#artifactManager = null;
		this.#artifactManagerLocalRoot = null;
		this.#forceFileCreation = this.#persist;
		this.#parentLeaseRefusedFile = undefined;

		if (!this.#persist) {
			this.#sessionFile = undefined;
			this.#fileIsCurrent = false;
			this.#rewriteRequired = false;
			this.#notifySessionFileChanged(sourceSessionFile);
			return undefined;
		}

		this.#sessionFile = newSessionFile;
		this.#durable = undefined;
		if (options?.copyArtifacts && sourceSessionFile) {
			this.#pendingArtifactCopy = {
				sessionFile: newSessionFile,
				done: copySessionArtifacts(sourceSessionFile, newSessionFile, this.#storage, options.skipArtifacts),
			};
		}
		this.#expectFile(null);
		this.#oversizedLines = new Set();
		this.#rewriteSynchronously();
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
				let published = false;
				try {
					const body = manager.#serializeBody();
					await (storage.writeLinesAtomic
						? storage.writeLinesAtomic(file, body.lines, { expectedSize: null })
						: storage.writeTextAtomic(file, Array.from(body.lines).join(""), { expectedSize: null }));
					manager.#recordPublish(body.stamp, body.bytes, body.oversizedLines, true);
					published = true;
				} catch (error) {
					if (!(error instanceof SessionWriteConflictError)) throw error;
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
					// Durable before the refusal, so the launch that goes on never sees this one again. The delete is
					// one op over the session's paths, so the drain of its file waits for all of them, and for no other
					// session's writes.
					await storage.drain(file);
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
		manager.#index = loaded.index;
		manager.#countedUsageEdits = manager.#entryChanges.usageEdits;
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
			// No caller gets the fork to close: the store its load opened closes now, not at a collection, and its claim
			// goes back, so the same id can be tried again.
			manager.#releaseColdStore();
			SessionManager.#giveUpClaim(manager.#sessionClaim);
			manager.#sessionClaim = undefined;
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
	 * @param options.launchSessionDir {@link getLaunchSessionDir} for a caller that leaves `sessionDir` to the file.
	 * @param options.readOnly For a caller that only reads the session (an export, a share): the open leaves an exit
	 * record that holds a session head, and the records after it, for an open that writes.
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
			launchSessionDir?: string;
			readOnly?: boolean;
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
					launchSessionDir?: string;
					readOnly?: boolean;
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
		// The entries an earlier exit kept for this session reach the store before the probe reads it. An archive this
		// open restores proves its lineage by the restored bytes, so its records wait for a later open.
		const keptHeads =
			SessionManager.#unsentRecordsDir !== undefined && recovery.kind !== "restored"
				? await storeUnsentRecords(SessionManager.#unsentRecordsDir, key, storage, { readOnly: options?.readOnly })
				: undefined;
		const loadPath = recovery.kind === "restored" ? recovery.restored.sessionPath : key;
		// A recovered transcript's probe serves only its header, which chooses the workspace: #setSessionFile reads
		// the file again, fresh, with the content snapshot that proves its archive lineage. Redis reads the header,
		// transcript and point metadata together at #setSessionFile's fresh-read stage: the constructor below only
		// records the provisional workspace and makes its flat directory, and `opened` then selects the final
		// workspace from the header actually loaded. Other stores probe here: a fail-closed open and a streamed transcript
		// yield only the header (its first 4 KiB), and their entries are read below; any other open keeps the probe's load.
		let probed: { header: SessionHeader | undefined; loaded: SessionLoadResult | undefined };
		if (recovery.kind !== "none") {
			probed = await probeSessionFile(loadPath, storage, { throwIfMissing: true, headOnly: true }).catch(error => {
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
				headOnly: options?.throwIfMissing,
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
		if (sessionDir === undefined) {
			manager.#launchSessionDir = options?.launchSessionDir ? path.resolve(options.launchSessionDir) : "";
		}
		manager.#suppressBreadcrumb = options?.suppressBreadcrumb === true;
		// A fail-closed probe parses the transcript only when its head alone holds
		// no valid header, and yields while probing the recorded cwd. Before
		// adoption, fingerprint the current stored bytes and title, and parse
		// again only if they differ from the snapshot parsed above. A deleted,
		// truncated, or replaced transcript, or one whose stored header changed
		// under a title slot that shows the same display bytes, then still fails
		// closed. A transcript whose head the probe read alone was not parsed
		// above: it is read once, after the probe, and #setSessionFile refuses
		// it if it is gone by adoption.
		// Recovery never reuses the probe, with or without `throwIfMissing`.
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
				keptHeads,
			});
		} catch (error) {
			manager.#releaseHeldPaths();
			throw error;
		}
		await manager.#storeKeptHead();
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
						{ initialCwd: breadcrumbCwd, launchSessionDir: sessionDir },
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
			const selected = !fromBreadcrumb && picked === recentSelection?.path ? recentSelection : undefined;
			const continuation = fromBreadcrumb
				? await findNewestSessionContinuation(picked, storage)
				: selected
					? selected.continuation
					: await findRecentSessionContinuation(picked, storage);
			const resumable = continuation?.session.path ?? picked;
			if (storage.isSessionOwnedElsewhere?.(resumable, continuation?.session.id ?? selected?.id)) {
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

	/**
	 * Picker-facing cross-project listing, same rules and passes as {@link listForPicker}.
	 * @param sessionDir The launch's session dir; one outside the default store is listed in its place.
	 */
	static async listAllForPicker(
		storage: SessionStorage = defaultSessionStorage(),
		sessionDir?: string,
	): Promise<PickerListing> {
		return listAllSessionsForPicker(storage, await loadPinnedSessionIds(), allProjectsRootFor(sessionDir));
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
			parentEffortCeiling: entry.parentEffortCeiling,
			retryFallback: entry.retryFallback,
			readOnly: entry.readOnly,
			outputSchema: entry.outputSchema,
			outputSchemaMode: entry.outputSchemaMode,
			restrictToolNames: entry.restrictToolNames,
			mcpServers: entry.mcpServers,
			readSummarize: entry.readSummarize,
			memory: entry.memory,
			skills: entry.skills,
			hiddenSkills: entry.hiddenSkills,
			spawns: entry.spawns,
			advisor: entry.advisor,
			isolated: entry.isolated,
			...(entry.enableLsp === false ? { enableLsp: false } : undefined),
			...(entry.compactionThreshold !== undefined ? { compactionThreshold: entry.compactionThreshold } : undefined),
			...(entry.cacheRetention !== undefined ? { cacheRetention: entry.cacheRetention } : undefined),
			...(entry.workPoolYieldItems !== undefined ? { workPoolYieldItems: entry.workPoolYieldItems } : undefined),
			...(entry.parentToolCallId !== undefined ? { parentToolCallId: entry.parentToolCallId } : undefined),
			...(entry.context !== undefined ? { context: entry.context } : undefined),
			...(entry.spawnSpec !== undefined ? { spawnSpec: entry.spawnSpec } : undefined),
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
	if (hasConversationalHistory(sessionManager.getEntries())) return;
	try {
		await sessionManager.dropSession(sessionFile);
	} catch (err) {
		logger.warn("Failed to clean up empty move session", { sessionFile, error: String(err) });
	}
}
