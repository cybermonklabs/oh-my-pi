import * as fs from "node:fs";
import * as path from "node:path";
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
	isEisdir,
	isEnoent,
	isEnotdir,
	isEnotempty,
	isFsError,
	isRecord,
	logger,
	pathIsWithin,
	stringifyDeepJson,
	stringifyJson,
	structuredCloneDeep,
	toError,
} from "@oh-my-pi/pi-utils";
import { nextSlice, runInSlices, sliceExpired } from "@oh-my-pi/pi-utils/event-loop-slice";
import { getAnthropicCompactionPayload } from "@oh-my-pi/pi-agent-core/compaction";
import {
	applyEntryPatches as applyStoredEntryPatches,
	ENTRY_PATCH_CUSTOM_TYPE,
	entryAcceptsPatch,
	isEntryPatchData,
	isEntryPatchRecord,
} from "@oh-my-pi/pi-utils/entry-patches";
import { isTaskToolDetails, type StructuredSubagentSchemaMode } from "@oh-my-pi/pi-tui/tools/task";
import type { ConfiguredThinkingLevel } from "@oh-my-pi/pi-tui/thinking";
import * as snapcompact from "@oh-my-pi/snapcompact";
import { TRANSCRIPT_READ_CAP } from "../collab/protocol";
import { hasAnnotationDraftsSync } from "../extensibility/custom-commands/bundled/annotate/draft-store";
import { bindExtensionFunction, type ExtensionFailureRecorder } from "../extensibility/extensions/boundary";
import { isSettingsInitialized, Settings } from "../config/settings";
import { HINDSIGHT_APPEND_PENDING_ENTRY_TYPE } from "../hindsight/append-entry";
import { carryRetainPosition, HINDSIGHT_RETAIN_PENDING_ENTRY_TYPE } from "../hindsight/retain-entry";
import { messageVersions } from "../hindsight/transcript";
import { hasStoredMemoryTranscriptRanges, sealMemoryTranscriptRanges } from "../hindsight/memory-transcript";
import { hasStoredPromptRanges, sealStoredPromptRanges } from "./session-tools";
import {
	addStoredLineTerm,
	coalesceStoredSessionLines,
	hashedStoredLine,
	STORED_LINE_PROOF_MODULUS,
	storedLineHash,
	storedLineTerm,
	storedSessionLine,
	rememberStoredSessionLine,
	type StoredSessionLine,
} from "./session-entry-ranges";
import {
	recordMaskedHistory,
	type SessionStoreMask,
	type StoreMaskingBinding,
	sessionStoreMaskFor,
	settingsStoreMask,
} from "../secrets/session-store-mask";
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
	CarryRuleError,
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
	getOpenAiRemoteCompactionPayload,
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
	type ResumeLeftOut,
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
import { isArchivedSessionPath, restoreArchivedSession } from "./session-archive";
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
	readSessionHead,
	readSessionHeaderId,
	readsRefreshing,
	resolveBlobRefsInEntries,
	resolveBlobRefsInEntriesSync,
	SESSION_TAIL_FIRST_WINDOW_BYTES,
	SESSION_TAIL_WINDOW_GROWTH,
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
import { generateId, lacksEntryId, SessionEntryMigration, UnindexedCount } from "./session-migrations";
import {
	buildResumeRecord,
	buildResumeRecordSteps,
	laterChangesBeforeCut,
	type ResumeRecordSource,
	resumeRecordCutIndex,
	cappedResumeRecord,
	holdResumeRecord,
	RESUME_RECORD_MAX_BYTES,
	readResumeIdSet,
	readResumeRecord,
	resumeRecordRefusal,
	refreshedResumeRecord,
} from "./resume-record";
import { type ResumeStateMaskChange, resumeStateMaskChange } from "./resume-state-mask";
import {
	captureSessionReducer,
	changesBeforeCut,
	decodeReducerState,
	entriesStreamReader,
	fullReadSessionReducer,
	readSessionReducer,
	type SessionEntryReader,
	type SessionEntryStreamReader,
	type SessionReducer,
	type SessionReducerStream,
	type SessionReducerWindowPlan,
	SessionReducerWindowCache,
	type ReducerReadInputs,
	SessionReducerReads,
	sessionReducerRegistryRevision,
	sessionReducersDigest,
} from "./session-reducers";
import {
	answerHistoryFence,
	answerHistoryFenceAsync,
	type FenceAnswerOwner,
	type HistoryGuardFailure,
	HistoryFailureLedger,
	HistoryGuardRevokedError,
	isHistoryGuardFailure,
	type MaintenanceFenceOwner,
	SessionChangedDuringReadError,
	SessionHistoryNotLoadedError,
} from "./session-history-error";
import "./core-reducers";
import { addEntryUsage, emptyUsageStatistics, entryUsage, taskUsageFrom, usageReducer } from "./session-usage";
import { branchFactsReducer, type ConversationTip, type SessionFactsAnswer, sessionFactsReducer } from "./open-facts";
import {
	computeDefaultSessionDir,
	hasPositiveMovedProjectEvidence,
	materializeTerminalBreadcrumb,
	readTerminalBreadcrumbEntry,
	resolveManagedSessionRoot,
	worktreeSessionDirs,
	writeTerminalBreadcrumb,
} from "./session-paths";
import { maskSessionEntry, maskTitleUpdate } from "./session-entry-mask";
import { forgetExternalizedImages, persistedEntryText } from "./session-persistence";
import { loadPinnedSessionIds, sortPinnedFirst } from "./session-pins";
import {
	type AdoptHow,
	absentExpectedFile,
	artifactKey,
	artifactsKeyPrefix,
	artifactsTreeScope,
	defaultSessionStorage,
	DRAFT_ONLY_SESSION_MARKER,
	type ExpectedFile,
	ExpectedFileSlot,
	FileSessionStorage,
	isSameJournalFile,
	isSessionStoreLockWait,
	isSessionStoreOutage,
	isSessionStoreWriteRefusal,
	isSqlStoreError,
	isWriterFault,
	leavesWriteOpen,
	MemorySessionStorage,
	namesFiles,
	type ReadWitness,
	readWitness,
	refusesEveryWrite,
	retryRacedRead,
	SESSION_DRAFT_NAME,
	SESSION_HEADER_PREFIX_BYTES,
	type SessionClaimHolder,
	SessionLeaseLostError,
	SessionLockError,
	SessionMoveUnstableError,
	SessionReadConflictError,
	type SessionStorage,
	type SessionStorageWriteOptions,
	type SessionStorageDeleteOptions,
	type SessionStorageWriter,
	SessionWriteConflictError,
	sessionHeaderIdInPrefix,
	sessionIdRowKey,
	sessionLeaseId,
	sessionLeaseRoot,
	storedExpectedFile,
	unknownExpectedFile,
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
import { recordSessionRecap, recordSessionTitle } from "./session-index";
import {
	applyEntryPatches,
	type EntryPatch,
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
 * Whole reads of the session file one write may make to recover from another writer's changes, every read counted:
 * each re-reads the file, so only a writer that changes it inside every read-to-publish window exhausts them.
 */
const MAX_WRITE_CONFLICT_RECOVERIES = 3;
/** The pace of a lock-wait window's sends: the pause after each one settles, on top of the 2 s its fence may wait. */
const LOCK_WAIT_RESEND_MS = 250;
/**
 * The longest random wait before a session no caller waits for reads its file back after an answer was lost: an outage
 * leaves many processes with such a file, and their reads must not all meet the store as it comes back.
 */
const READ_BACK_SPREAD_MS = 3000;

/**
 * The one send of a lock-wait window. `queued`: the window's timer asked for a send, which does not hold the atomic
 * persistence lock yet and has issued nothing. `inFlight`: a send holds that lock and has issued its write; `settled`
 * resolves once that write has (the append's confirmation, the deferred whole publish's, the rewrite it started).
 */
type LockWaitSend =
	| { readonly state: "idle" }
	| { readonly state: "queued" }
	| { readonly state: "inFlight"; readonly settled: Promise<void>; error?: Error };

const IDLE_SEND: LockWaitSend = { state: "idle" };
const QUEUED_SEND: LockWaitSend = { state: "queued" };

/** What settles once every write `started` has, none when nothing started. Each settles without rejecting. */
function writesSettled(started: readonly Promise<void>[]): Promise<void> | undefined {
	if (started.length < 2) return started[0];
	return Promise.all(started).then(() => undefined);
}

/** A lock-wait window: one send state, one send schedule and one expiry, whoever sends. */
interface LockWait {
	readonly since: number;
	readonly windowMs: number;
	/** {@link SessionStorage.lockWaitSettleMs}: how long past the expiry a send in flight decides the window. */
	readonly settleMs: number;
	readonly sessionId: string;
	readonly file: string;
	attempts: number;
	error: Error;
	send: LockWaitSend;
	/** When the next send may start: {@link LOCK_WAIT_RESEND_MS} after the last attempt settled. */
	nextSendAt: number;
	timer: Timer | undefined;
	expiry: Timer | undefined;
	/** Armed when the window passes with a send in flight: the window's end, at the latest. */
	settle: Timer | undefined;
	awaited: boolean;
	/** A waiting flush may accept this issued write's success, never a fresh request's later recovery. */
	landedLate: boolean;
	readonly ended: PromiseWithResolvers<void>;
}

/** The {@link SessionManager.historyFallbacks} reason of a write-conflict recovery's read of the whole session file. */
export const WRITE_CONFLICT_READ = "a write found the session file changed by another writer";
/**
 * The {@link SessionManager.historyFallbacks} reason of the read of the entries before the newest compaction's cut
 * that a close makes to write whole a rewrite the session still owes.
 */
export const CLOSE_OWED_REWRITE_READ = "a close wrote whole a rewrite the session still owed";
/**
 * The {@link SessionManager.historyFallbacks} reason of the read of the entries before the newest compaction's cut
 * that a park makes to write whole a rewrite the session still owes before it closes the session.
 */
export const PARK_OWED_REWRITE_READ = "a park wrote whole a rewrite the session still owed";

/**
 * What one write's conflict recovery spent of {@link MAX_WRITE_CONFLICT_RECOVERIES}: each whole read of the session
 * file, and each retry at the sibling a lost lease moved it to.
 */
interface RecoveryBudget {
	spent: number;
}

/**
 * `file`'s stored size, with its identity on a store that names its files ({@link SessionStorage.identifySync}),
 * from a stat by name: what may only show that the file differs from the one expected, never stand for one.
 * Throws as `statSync` does.
 */
function storedSizeAndIdentity(storage: SessionStorage, file: string): { size: number; identity?: string } {
	return storage.identifySync?.(file) ?? { size: storage.statSync(file).size };
}

/**
 * Whether what a read of a session file threw shows that no session file is there: a directory is in its place, or a
 * file in place of a directory above it. Any other error, an I/O or permission error or a store that is away, shows
 * nothing of what is there.
 */
function showsNoSessionFile(error: unknown): boolean {
	return isEisdir(error) || isEnotdir(error);
}

/**
 * How an `entry_patch` record's line writes its data: a bigint as its decimal
 * string, and a value nested past `JSON.stringify`'s reach (an elided turn's
 * tool call) by the deep writer.
 */
const RECORD_LINE_JSON = { bigintAsString: true, probeDepth: true } as const;

/** Drains a switch runs for writes made while it loads its target, before it sets the new file (#setSessionFile). */
const GAP_DRAIN_PASSES = 4;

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
 * logged, never thrown.
 */
export async function copySessionArtifacts(
	sourceSessionFile: string,
	destinationSessionFile: string,
	storage: SessionStorage = defaultSessionStorage(),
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

/** The numeric id an artifact file name (`<id>.<tool>.log`) carries, if any. */
function artifactIdOf(name: string): string | undefined {
	return /^(\d+)\./.exec(name)?.[1];
}

/**
 * Move one directory entry without replacing anything that has appeared at
 * `to` since the caller listed the destination. `link(2)` refuses an existing
 * target where `rename(2)` would silently overwrite it; where hard links are
 * unavailable an exclusive copy keeps the same guarantee. A directory rename
 * only ever replaces an empty directory, which is harmless.
 */
async function moveEntryWithoutReplacing(from: string, to: string, isDirectory: boolean): Promise<void> {
	if (isDirectory) {
		await fs.promises.rename(from, to);
		return;
	}
	try {
		await fs.promises.link(from, to);
	} catch (err) {
		if (isEexist(err)) throw err;
		await fs.promises.copyFile(from, to, fs.constants.COPYFILE_EXCL);
	}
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
		const id = artifactIdOf(entry.name);
		if (id !== undefined) takenIds.add(id);
	}
	return { occupants, takenIds };
}

/**
 * Move `source`'s entries into `destination`, recursing into directories that
 * exist on both sides, then remove `source` once it is empty. Nothing at the
 * destination is ever replaced: an entry whose name — or, for `<id>.<tool>.log`
 * artifact files, whose id — is already taken stays at the source, as does one
 * whose move fails. Once moving has begun this never throws, so the caller is
 * never left with a session file rolled back away from artifacts that already
 * moved. Returns the entries left at the source, each with its reason.
 */
async function mergeDirectoryInto(
	source: string,
	destination: string,
	stranded: string[] = [],
	prefix = "",
): Promise<string[]> {
	let { occupants, takenIds } = await destinationOccupancy(destination);
	const strandedBefore = stranded.length;
	for (const entry of await fs.promises.readdir(source, { withFileTypes: true })) {
		const from = path.join(source, entry.name);
		const to = path.join(destination, entry.name);
		const label = prefix + entry.name;
		const id = artifactIdOf(entry.name);
		try {
			// A writer can publish another `<id>.*` file while earlier entries move,
			// and a different file name slips past link(2)'s EEXIST; list again right
			// before an id-bearing move so the check is one syscall old, not the
			// whole merge. Inside the boundary: a failed listing strands this entry
			// like a failed move would, instead of aborting a merge already under way.
			if (id !== undefined) ({ occupants, takenIds } = await destinationOccupancy(destination));
			const occupant = occupants.get(entry.name);
			if (occupant === undefined && (id === undefined || !takenIds.has(id))) {
				if (entry.isDirectory()) {
					try {
						await moveEntryWithoutReplacing(from, to, true);
					} catch (err) {
						if (!isFsError(err) || err.code !== "EXDEV") throw err;
						await fs.promises.mkdir(to);
						await mergeDirectoryInto(from, to, stranded, `${label}/`);
					}
				} else {
					await moveEntryWithoutReplacing(from, to, false);
				}
			} else if (occupant?.isDirectory() && entry.isDirectory()) {
				await mergeDirectoryInto(from, to, stranded, `${label}/`);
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
		if (!isEnoent(err) && (stranded.length === strandedBefore || !isEnotempty(err))) {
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
 * resolved: artifact ids resolve by `<id>.` prefix against one directory, so
 * overwriting the destination copy or parking a renamed duplicate beside it
 * would each destroy or misdirect a referenced artifact. The copy already at
 * the destination keeps the id; the session's own copy stays at the source,
 * retained on disk under the path the header's `previousSessionFiles` records
 * but not reachable through `artifact://` — two writers that shared one id
 * space cannot both be.
 */
async function relocateArtifactsDirectory(source: string, destination: string): Promise<"renamed" | "merged"> {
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
	const stranded = await mergeDirectoryInto(source, destination);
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
 * The newest of `entries` that {@link movesConversation}, when `branch` ends at it: where the conversation stands, by
 * its id and time. `undefined` when there is none, or the branch sits on an older entry or another branch.
 */
export function conversationTip(
	entries: readonly SessionEntry[],
	branch: readonly SessionEntry[],
): ConversationTip | undefined {
	const branchTip = branch.findLast(movesConversation);
	return branchTip && branchTip === entries.findLast(movesConversation)
		? { id: branchTip.id, timestamp: branchTip.timestamp }
		: undefined;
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
	/** The origins the loaded copies name (`copyOf`), which a new entry must not take as its id. */
	#copyOrigins = new Set<string>();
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
		this.#copyOrigins.clear();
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
		if (entry.copyOf !== undefined) this.#copyOrigins.add(entry.copyOf);
	}

	has(id: string): boolean {
		return this.#entriesById.has(id);
	}

	/** Whether a loaded copy names `id` as its origin (`copyOf`). */
	holdsOrigin(id: string): boolean {
		return this.#copyOrigins.has(id);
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

/** A written line's bytes before its line ending, as {@link hashedStoredLine} hashes them. */
function lineContent(line: string): string {
	return line.endsWith("\n") ? line.slice(0, -1) : line;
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

/** The mask a line was written under, its epoch, and the working directory whose secrets it holds. */
interface LineMask {
	readonly epoch: StoreMaskEpoch;
	readonly cwd: string;
	/**
	 * Holds secret values: it stays in memory, in no log, error text, stored or serialized value, and is collected with
	 * the last entry that names it.
	 */
	readonly mask: SessionStoreMask | null;
}

type LineMaskProvenance = EntryMaskProvenance & LineMask;

/** Active whole-journal write or relocation token on a shared {@link JournalProvenance} cell. */
interface WholeWriteToken {
	readonly cell: JournalProvenance;
	readonly wholeRevisionAtStart: number;
	publishedRevision: number | undefined;
	readonly preWriteValid: boolean;
	readonly patchRevisionAtStart: number;
	/** The mask epoch of the body this token writes, once serialized; a relocation writes no body. */
	bodyEpoch: StoreMaskEpoch | undefined;
	/** The manager's wanted revision when the write began. */
	readonly wanted: number;
	settled: boolean;
}

/** A whole write that got no answer, and the time it sent with its body, where the store told one that names it. */
interface UnansweredRewrite {
	readonly body: SessionFileBody;
	readonly token: WholeWriteToken;
	readonly sentAt: number | undefined;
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

interface DeferredEntryNotification {
	readonly entry: SessionEntry;
	readonly requiresDurability: boolean;
	delivered: boolean;
}

interface SessionManagerStateSnapshot {
	cwd: string;
	sessionDir: string;
	sessionId: string;
	sessionName: string | undefined;
	titleSource: SessionTitleSource | undefined;
	sessionFile: string | undefined;
	titleUpdatedAt: string;
	/** The session had a file then: a restore keeps it past the lazy file-creation gate. */
	onDisk: boolean;
	/**
	 * Entries and bytes the session file durably held, when that was known exactly; a restore keeps them only while
	 * the file the manager expects still measures those bytes.
	 */
	durable: { count: number; size: number } | undefined;
	/** The file the manager expected at {@link sessionFile}: a restore after it held another file expects this one again. */
	expectedFile: ExpectedFile | undefined;
	/**
	 * The wanted revision the file the manager expected then carried, which only a whole write or a read changes: a
	 * restore that still finds that file carrying it knows the file's body is the one the capture found, appends aside.
	 */
	heldRevision: number | undefined;
	/** Whether that file carried every change counted then. */
	owedNothing: boolean;
	draftOnlySessionCleanupArmed: boolean;
	fallbackRuntimeOnly: boolean;
	/** Stashed sibling family candidate; moveTo drops it, so a rollback must restore it. */
	taskSiblingCandidate: string | undefined;
	header: SessionHeader;
	entries: SessionEntry[];
	pendingDurabilityNotifications: readonly DeferredEntryNotification[];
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
	lineMaskEpochs: ReadonlyMap<SessionEntry, LineMaskProvenance | undefined>;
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

/** A reducer window's stream whose stored lines do not match the record ({@link SessionManager.reducerStreams}). */
class ReducerStreamMismatch extends SessionHistoryNotLoadedError {}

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
	seance?: boolean;
}

/** Where `SessionManager.#loadTranscript` reads a transcript from and what it does to each entry. */
interface TranscriptLoadOptions {
	throwIfMissing?: boolean;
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

/**
 * What a fenced atomic rewrite did. `published`: it published the transcript.
 * `skipped`: it stopped before publishing (a released manager, a pending drop,
 * a move) or the disk epoch moved under it, so the file is not marked current
 * and a later write publishes the transcript; a body that landed before the
 * epoch moved is still recorded as durable. `handedOver`: it handed the
 * store's refusal of it to the queued-conflict recovery, which publishes it.
 * `reconciled`: a rewrite that owed no content change met a file that holds
 * this manager's entries in order, then only entries it now keeps; it
 * published nothing, and the entries past that file follow as an append.
 */
type FencedRewriteOutcome = "published" | "skipped" | "handedOver" | "reconciled";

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
	/** Resolves once the move settled, landed or not ({@link SessionManager.ownWholeWriteSettled}). */
	settled: Promise<void>;
}

interface AtomicEntryBatch {
	collecting: boolean;
	entryIds: Set<string>;
	deferredNotifications: SessionEntry[];
	committedCount: number;
	generation: number;
	preBatchLeafId: string | null;
	externalLeafChanged: boolean;
	externalLeafId: string | null;
}

interface CompactionAppendOptions<T> {
	details?: T;
	fromExtension?: boolean;
	preserveData?: Record<string, unknown>;
	method?: CompactionMethod;
	providerReplayThroughEntryId?: string;
	tokensAfter?: number;
}

function compactionEntry<T>(
	fresh: { id: string; parentId: string | null; timestamp: string; runtime: RuntimeIdentity },
	summary: string,
	shortSummary: string | undefined,
	firstKeptEntryId: string,
	tokensBefore: number,
	options: CompactionAppendOptions<T>,
): CompactionEntry<T> {
	return {
		type: "compaction",
		...fresh,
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
}

/**
 * A resume record built across turns of the event loop ({@link SessionManager.appendCompactionBuilt}): the entries it
 * reads, the index of its cut among them (an entry before it lies before the cut), and the first in-place change to
 * an entry before the cut seen meanwhile.
 */
interface RecordBuildWatch {
	readonly entries: readonly SessionEntry[];
	readonly cutIndex: number | undefined;
	changed?: string;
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
	/** The manager's wanted revision (`#wantedRevision`) when the body was serialized: what a file holding it carries. */
	wanted: number;
	/** Serialized title slot and header lines. */
	prefix: string;
	layout: SessionLineLayout;
}

interface SessionLineLayout {
	readonly lines: Map<string, StoredSessionLine>;
	readonly masks: Map<string, LineMask>;
	readonly resumes: Map<string, ResumeRecord | undefined>;
	/** The marks of the compactions whose records `resumes` leaves out because they pass their size cap. */
	readonly leftOut: Map<string, ResumeLeftOut>;
	readonly complete: boolean;
	/**
	 * A whole-body walk only, reset at the start of each walk: how many entries its masking pass has masked, how many
	 * leading ones came back as the same object (`same`, the entry-identity check for loaded records), and how many
	 * leading ones have the line this manager wrote for them or, where it wrote none, came back unchanged (`storedSame`).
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
 * The suffix windows of a resume's read of the session at `filePath` in `storage` (`SessionManager.#loadTranscriptTail`
 * and {@link SessionManager.peekSessionInit}), each one chunked read of the session from `size - W` to its end
 * ({@link visitSessionSuffix}, checked against a full rewrite as every chunked read is), W being
 * {@link SESSION_TAIL_FIRST_WINDOW_BYTES} and then {@link SESSION_TAIL_WINDOW_GROWTH} times the previous W, until one
 * holds the cut of the newest compaction on the leaf's path ({@link findTailCut}). Undefined where the session is read
 * whole: the next window would start before half the session, a window holds a malformed record, {@link findTailCut}
 * says so (no compaction on the path; a record missing, too large, of another version or unreadable), or a patch or
 * prune record from the cut on names an entry before it, which the record no longer describes
 * ({@link patchesBeforeCut}). A line that starts with a byte-order mark is a malformed record of a window: whether the
 * full load of the whole session reads it depends on where it falls in that load's parse ({@link MarkedRecords}), so
 * the session is read whole. The history's reads of the entries before the cut take such a record as the full load of
 * the session, of the size read, takes it ({@link fullLoadMarkedRecords}).
 */
async function readTranscriptTail(
	storage: SessionStorage,
	filePath: string,
	header: SessionHeader,
	titleSlot: SessionTitleUpdate | undefined,
): Promise<TranscriptTail | undefined> {
	let size = storage.statSync(filePath).size;
	for (let window = SESSION_TAIL_FIRST_WINDOW_BYTES; size - window >= size / 2; window *= SESSION_TAIL_WINDOW_GROWTH) {
		const records: FileEntry[] = [];
		const offsets: number[] = [];
		const read = await visitSessionSuffix(filePath, storage, size - window, (entry, offset) => {
			records.push(entry);
			offsets.push(offset);
		});
		if (read.malformedRecords > 0) return undefined;
		// The history reads the entries before the cut as the full load of the session, of the size read, would.
		const marks = fullLoadMarkedRecords(storage, filePath, read.size);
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

/** What {@link SessionManager.peekSessionInit} gives for a readable session. */
interface PeekedSessionInit {
	cwd: string;
	init: PersistedSessionInit | null;
	seanceSource?: string;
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
 * Proof that a read runs under a counted history guard ({@link SessionManager.withHistory},
 * {@link SessionManager.withHistoryAsync}, {@link SessionManager.withHistoryBeforeWrite}): of a session read from its
 * newest compaction on, a read of the cut that meets the fence there has the entries before the cut read, counted
 * under the fence's reason. Only those guards make one: the type is exported alone, and its private field keeps any
 * other object from passing for it. Each guard ends when its callback settles, and a read handed an ended guard throws
 * {@link HistoryGuardRevokedError}, recorded in the ledger of the manager that made the guard.
 */
class HistoryGuard {
	#ended = false;
	readonly #record: (error: HistoryGuardRevokedError) => void;

	constructor(record: (error: HistoryGuardRevokedError) => void) {
		this.#record = record;
	}

	/** Throws {@link HistoryGuardRevokedError} for `operation` once this guard's callback has settled. */
	assertOpen(operation: string): void {
		if (!this.#ended) return;
		const error = new HistoryGuardRevokedError(operation);
		this.#record(error);
		throw error;
	}

	end(): void {
		this.#ended = true;
	}
}
export type { HistoryGuard };

function runGuarded<T>(read: (guard: HistoryGuard) => T, record: (error: HistoryGuardRevokedError) => void): T {
	const guard = new HistoryGuard(record);
	try {
		return read(guard);
	} finally {
		guard.end();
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
	 * Full-history retries by the reason the bounded reader could not answer, reducer-window operations' local
	 * whole reads by the reason their window was refused ({@link readReducerWindow}), and each whole read of the
	 * session file a write-conflict recovery makes ({@link WRITE_CONFLICT_READ}). Keys are refusal reasons, not
	 * operation labels; a byte-limit reason includes its operation label when constructed.
	 */
	static readonly historyFallbacks: Record<string, number> = {};
	/**
	 * What the streamed reads of reducer windows took ({@link readReducerWindow}): stored lines read from a stored state's
	 * stream start to its cut, in windows of at most the plan's byte limit. `bytes` and `windows` count what storage
	 * gave, `milliseconds` the time from the first window to the last entry kept, and `mismatches` the streams whose
	 * lines did not match the record, which a whole read then answered. `reuses` counts the streams an operation took
	 * from the stored entries it streamed for an earlier read, reading no stored line. A replay diffs it around each
	 * operation.
	 * `heldBytes` is no count but the most bytes one stream owned at once outside the line parser: the stored chunk it
	 * handed the parser and had not been asked past, and the stored lines of the entries and records it held whole
	 * after the parser gave them. The parser's own buffer (the unfinished line, and the entries of one chunk not yet
	 * visited) is not in it, so it is no measure of the process's memory. A stream hands over one chunk of at most its
	 * byte limit and holds one entry with one of its records at a time.
	 */
	static readonly reducerStreams = {
		reads: 0,
		entries: 0,
		bytes: 0,
		windows: 0,
		milliseconds: 0,
		mismatches: 0,
		reuses: 0,
		heldBytes: 0,
	};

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
	/** Records a full rewrite kept because its own masking pass proved them unchanged, counted per walk. */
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

	/**
	 * {@link getEntry}'s fences in this process, each in {@link historyFenceHits} too, by what `getEntry` gives for the
	 * id once {@link loadHistory} has read the entries before the cut: `older`, the entry, from before the cut; `absent`,
	 * nothing, for an id the record's id set may hold that the session does not have. A fence is counted when its
	 * manager reads those entries; one whose manager never does counts in neither.
	 */
	static readonly entryFences = { older: 0, absent: 0 };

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
	/** Bumped by in-place entry updates, which a {@link SessionBodyStamp} cannot otherwise see. */
	#bodyRevision = 0;
	/** Bumped each time the entries are read in whole ({@link loadRevision}). */
	#loadRevision = 0;
	/** Bumped each time the entries are replaced by entries read in whole ({@link readRevision}). */
	#readRevision = 0;
	/** The session reducers' states over this session's entries ({@link readReducer}). */
	readonly #reducerReads = new SessionReducerReads();
	/** The entries of `ids` from this manager's index, for a reducer state that names them ({@link readReducer}). */
	readonly #readEntries: SessionEntryReader = ids => ids.map(id => this.#index.get(id));
	/** The entries this manager holds from a reducer state's stream start on ({@link readReducer}). */
	readonly #streamEntries: SessionEntryStreamReader = stream => entriesStreamReader(this.#entries)(stream);
	#sessionFile: string | undefined;
	#header!: SessionHeader;
	#titleUpdatedAt = "";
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
		const removed =
			this.#pendingDurabilityNotifications.length > 0
				? new Set(this.#pendingDurabilityNotifications.map(notification => notification.entry))
				: undefined;
		let reservedKept = this.#reservedOrdinaryNotification === undefined;
		for (const entry of entries) {
			removed?.delete(entry);
			if (!reservedKept && entry === this.#reservedOrdinaryNotification) reservedKept = true;
			const line =
				this.#index.get(entry.id) === entry
					? (this.#storedLines.get(entry.id) ?? storedSessionLine(entry))
					: storedSessionLine(entry);
			if (line) lines.set(entry.id, line);
		}
		if (!reservedKept) this.#reservedOrdinaryNotification = undefined;
		if (removed?.size) {
			this.#pendingDurabilityNotifications = this.#pendingDurabilityNotifications.filter(
				notification => !notification.delivered && !removed.has(notification.entry),
			);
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

	/**
	 * The file this manager expects at its session path, as storage measured it ({@link ExpectedFile}): only
	 * {@link #adopt} changes it.
	 */
	readonly #expected = new ExpectedFileSlot();
	/**
	 * Bumped by every change a full rewrite must carry: content or header edits, a load's migration or sanitize,
	 * `rewriteEntries()`, a title the file's slot cannot take in place, a restore ({@link #oweRewrite}).
	 */
	#wantedRevision = 0;
	/**
	 * The {@link #wantedRevision} the expected file carries, which only {@link #adopt} sets: the one a body this manager
	 * published was serialized at, or one a read proved the file holds; `undefined` for a file whose whole body this
	 * manager does not know.
	 */
	#heldRevision: number | undefined;
	/**
	 * The highest {@link #wantedRevision} a body of this manager's that landed carried, or a read proved a file holds
	 * ({@link #adopt}): a change counted past it is one no file holds yet ({@link #owedChange}), also after the file
	 * turned into one whose whole body this manager does not know.
	 */
	#landedRevision = 0;
	/** The highest {@link #wantedRevision} that a lock wait past its bound kept from storage ({@link #owedChange}). */
	#refusedRevision = 0;
	/** The highest {@link #wantedRevision} that a store taking no write at all kept out ({@link #owedChange}). */
	#outageRevision = 0;
	/** The highest {@link #wantedRevision} whose body went after an append that landed ({@link #followAppend}). */
	#followedRevision = 0;
	/** The highest {@link #wantedRevision} whose refusal the log names ({@link #keptFromStorage}). */
	#namedRevision = 0;
	/** The same as {@link #loadOwed} for a title that its slot can still take ({@link #oweTitle}). */
	#titleOwed: { held: number | undefined; wanted: number } | undefined;
	/**
	 * {@link #heldRevision} and {@link #wantedRevision} when the only rewrite owed was the one a load owes: a
	 * migration, a torn or malformed record, or a sanitize ({@link #oweLoadRewrite}).
	 */
	#loadOwed: { held: number | undefined; wanted: number } | undefined;
	/** What the session file durably holds; appends extend it and anything else republishes. */
	#durable: DurableFrontier | undefined;
	/** Outstanding confirmations of appends a deferring backend accepted. */
	readonly #pendingAppendConfirmations = new Set<Promise<void>>();
	/**
	 * What a {@link newSession} refused to abandon: the entries generation and length then, and the owed changes
	 * ({@link #wantedRevision}); a second call for the same state switches anyway. Without `wanted`, which a failed
	 * {@link dropSession} leaves out, whatever is owed goes too.
	 */
	#refusedSessionSwitch: { generation: number; count: number; wanted?: number } | undefined;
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
	 * The session whose journal this manager, a copy, was handed while the host left it ({@link cloneCurrentSession}), for
	 * the output of a command still running. A stored entry there is the host's: it can come back and change one, or mask
	 * it by the secrets of a project this copy is not in, and a change it owed when it left stays its own to write.
	 */
	#handedId: string | undefined;
	/** The {@link #wantedRevision} of the last {@link rewriteEntries}, a whole body that a caller asked for. */
	#askedRevision = 0;
	/** Lazy gate crossed (ensureOnDisk / loaded file): every entry must persist from now on. */
	#forceFileCreation = false;
	/**
	 * Armed only when this manager observed a draft sidecar lifecycle that
	 * materialized an otherwise metadata-only session file. Explicit
	 * ensureOnDisk() callers (ACP session/new, handoff) must survive close().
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
	 * The window in which a write that failed with a lock wait past its bound is sent again before the failure is
	 * latched: on SQL storage the store fails a held claim's write that way while its lease row is still this
	 * store's (another transaction, or this store's own heartbeat, held the row), so the session keeps its claim and
	 * its id, and a latch at once would warn the agent of a failure the next send ends.
	 */
	#lockWait: LockWait | undefined;
	#expiredLockWait: LockWait | undefined;
	/**
	 * Set while {@link close} runs its writes: a lock wait they meet is latched at once, since a close that went on
	 * with entries unsaved and nothing latched would resolve as if they had landed.
	 */
	#closing = false;
	/** Whether a {@link close} of this manager has ended (see {@link #endedOwingChange}). */
	#closeEnded = false;
	/**
	 * The lock-wait failures a window took. An indexed store's drain hands back a path's first failure later, once,
	 * also after a send of the entries landed; such a report of one of these is no failure any more.
	 */
	readonly #handledLockWaits = new WeakSet<Error>();
	/** FIFO reservation for atomic batches and authoritative recovery. */
	#atomicPersistenceTail: Promise<void> = Promise.resolve();
	/** Deferred batch confirmations and reentrant observer calls share ordered, snapshot-visible delivery progress. */
	#pendingDurabilityNotifications: DeferredEntryNotification[] = [];
	#deliveringDurabilityNotifications = false;
	#reservedOrdinaryNotification: SessionEntry | undefined;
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
	/** Resolves once the rewrite that set {@link #atomicRewriteFenceEpoch} last settled. */
	#atomicRewriteFenceSettled: Promise<void> = Promise.resolve();
	/** Set by synchronous appends that land while an atomic replacement is active. */
	#atomicRewriteDirty = false;
	/**
	 * Active {@link moveTo} relocation. Concurrent completed appends write a
	 * full body to the live path, which its `phase` decides
	 * ({@link #liveRelocationWritePath}). Never recreates a vacated source.
	 * `null` outside an active relocation.
	 */
	#sessionFileRelocating: SessionFileRelocation | null = null;
	/** Atomic entry batch currently staged for a full-file commit. */
	#atomicEntryBatch: AtomicEntryBatch | undefined;
	/** Ids taken for compactions whose resume record is built before they are appended ({@link appendCompactionBuilt}). */
	readonly #reservedIds = new Set<string>();
	/** The resume records built across turns of the event loop now ({@link appendCompactionBuilt}). */
	readonly #recordBuildWatches = new Set<RecordBuildWatch>();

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
	#lineMaskEpochs = new WeakMap<object, LineMaskProvenance>();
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
	#persistenceErrorCallbacks = new Set<(error: Error) => void>();
	#persistenceNoticeCallbacks = new Set<(notice: SessionPersistenceNotice) => void>();
	/**
	 * Observers of the journal this manager writes moving to another path or
	 * another session. Whoever published this manager's file keeps its copy
	 * current from here: the agent registry carries it as the running agent's
	 * `sessionFile`, and a roster scan reads that to tell which session runs a
	 * transcript, so a stale copy hides the agent under one name and answers
	 * for it under another.
	 */
	#sessionFileChangedCallbacks = new Set<() => void>();
	#unsavedChangeCallbacks = new Set<(unsaved: boolean) => void>();
	/** What {@link holdsUnsavedChange} answers: what {@link onUnsavedChange} observers last heard. */
	#unsaved = false;
	/** Every notice raised so far, replayed to each later subscriber. */
	#persistenceNotices: SessionPersistenceNotice[] = [];
	/**
	 * This process's ownership claim on the session it last wrote or opened
	 * for writing, keyed by session id so every path to the journal meets it.
	 * `release` is unset while another live process holds the session, after
	 * {@link close} gave the claim up, and once the claim was lost.
	 */
	#sessionClaim: { sessionId: string; release: (() => void) | undefined } | undefined;
	/**
	 * Set once an `OMP_SESSION_EXCLUSIVE=1` session began to stop (see {@link #stopExclusive}): what a flush or close
	 * that finds an entry unsaved rejects with, once `announced` (the stop line is on stderr), and whether the seal
	 * dropped an entry appended after the stop.
	 */
	#exclusiveStop: { error: SessionExclusiveStopError; announced: Promise<void>; dropped: boolean } | undefined;
	/**
	 * The entries the last load read from storage, by file, entries generation and count: storage holds each of them,
	 * also when the load leaves no durable frontier (a migrated file, a torn last record, an unknown size), until the
	 * array is replaced, the session moves to another file, or an entry is appended.
	 */
	#loadedEntries: { file: string; generation: number; count: number } | undefined;
	/**
	 * Set while this manager holds its session from a compaction's cut on: what the entries before the cut give it,
	 * and where {@link loadHistory} reads them. `#entries` then holds the entries from the cut on, and every count of
	 * them (the durable frontier, {@link #loadedEntries}) counts from the cut.
	 */
	#history: SessionHistory | undefined;
	/** The {@link loadHistory} of {@link #history} in flight. */
	#historyLoad: Promise<void> | undefined;
	/** The ids {@link getEntry} fenced on {@link #history}, counted in {@link SessionManager.entryFences} once it loads. */
	#entryFences: { history: SessionHistory; ids: string[] } | undefined;
	/**
	 * An atomic rewrite queued by a synchronous write that needs older history or that a lock wait past its bound
	 * refused before. Failures are latched for flush and close.
	 */
	#pendingWholeRewrite: Promise<void> | undefined;
	#pendingWholeRewriteWait: LockWait | undefined;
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
	 * The session file while nothing here knows what it holds: a write of this manager's to it got no answer, so it may
	 * have landed or not ({@link #noteUnanswered}), or the store refused one for the size it stated
	 * ({@link #recoverQueuedConflict}). Until it is read back no write states a size of it: the frontier does not count
	 * ({@link #frontierMatchingSessionFile}), so the entries stay owed, and the next write reads the file first: its
	 * row, header and tail ({@link #settleUnreadFile}), or all of it where those do not tell
	 * ({@link #readSessionFileBack}). Nothing else ends it; while the store cannot be read, the session keeps its id,
	 * its file and what it owes. Only on a store whose appends are checked against a size this manager states
	 * ({@link #recoversQueuedConflicts}).
	 */
	#unreadFile: string | undefined;
	/** The whole write whose lost answer left {@link #unreadFile} unread: the row tells whether it landed. */
	#unansweredRewrite: UnansweredRewrite | undefined;
	/**
	 * What {@link #pendingWholeRewrite} sends: the `whole` body, only the missing entries (`append`) once the unread
	 * file is settled, or the body that follows an append that landed (`followUp`, {@link #followAppend}).
	 */
	#pendingSends: "whole" | "append" | "followUp" = "whole";
	/** How many flushes, closes and batches a caller waits for ({@link #waitedFor}). */
	#waitingCallers = 0;
	/** Ends the random wait before a read-back ({@link READ_BACK_SPREAD_MS}). */
	#hastenReadBack: (() => void) | undefined;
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
	 * {@link #moveOffSessionFile}, {@link createBranchedSession}). Never rejects.
	 */
	#pendingArtifactCopy: { sessionFile: string; done: Promise<void> } | undefined;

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
		// persists and cannot draw again, landed before the transcript write that names it.
		this.#blobs = new BlobStore(getBlobsDir(), storage.blobTier);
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
		if (this.#suppressBreadcrumb) return;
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
		const wait = this.#lockWait;
		if (wait) {
			const landed = this.#sessionFile === wait.file && this.#sendsStored();
			this.#endLockWait(wait, landed ? "landed" : "left");
		}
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
	 * once per failure episode, so the agent is warned once. A lock wait past
	 * its bound ({@link isSessionStoreLockWait}) of a live session with entries
	 * unsaved, on a store that sets {@link SessionStorage.lockWaitWindowMs}, is
	 * latched only once that window has passed since the first such failure
	 * and no send of what storage lacks landed: until then it is sent again.
	 * Such a failure the store reports again (its drain hands back a path's
	 * first failure) once that is stored is no failure any more.
	 */
	#noteDiskFailure(errorLike: unknown, issuer?: LockWait): Error {
		if (errorLike instanceof Error && this.#handledLockWaits.has(errorLike) && this.#sendsStored()) return errorLike;
		if (this.#absorbedByLockWait(errorLike, issuer)) return toError(errorLike);
		// Lease loss moves or stops a live session (see #onSessionClaimLost). A sealed main session instead
		// reports a refused final write from close(). A stopped session reports its stop and a subagent
		// follows its parent's lease.
		if (errorLike instanceof SessionLeaseLostError) {
			const file = this.#sessionFile;
			const root = file ? sessionLeaseRoot(file) : undefined;
			const subagent = !!file && !!root && path.resolve(file).startsWith(`${root.stem}${path.sep}`);
			if (
				this.#followParentMove() ||
				subagent ||
				!this.#released ||
				this.#exclusiveStop ||
				path.resolve(errorLike.path) !== file
			) {
				return errorLike;
			}
		}
		// A queued write's conflict a recovery took over is no failure either (see #recoverQueuedConflict).
		if (errorLike instanceof Error && this.#takenOverConflicts.has(errorLike)) return errorLike;
		return this.#latchDiskFailure(errorLike);
	}

	#latchDiskFailure(errorLike: unknown): Error {
		const error = toError(errorLike);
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
			logger.error("Session persistence error.", {
				sessionFile: this.#sessionFile,
				error: error.message,
				stack: error.stack,
			});
			this.#notifyPersistenceErrorObservers(error);
		}

		return this.#diskFailure;
	}

	/**
	 * Whether {@link #lockWait} takes `errorLike` instead of the latch. Entries count as unsaved until storage confirms
	 * them, not until they are handed: an indexed writer reports its failure before the rejected append's confirmation
	 * moves the frontier back over the entries. Only an unsaved entry opens a window: a whole write refused with every
	 * entry stored is latched at once, and the session's next send carries its change ({@link #owedChange}).
	 */
	#absorbedByLockWait(errorLike: unknown, issuer?: LockWait): boolean {
		const open = this.#lockWait;
		const stored = open ? this.#sendsStored() : this.#entriesStored();
		if (!isSessionStoreLockWait(errorLike) || !this.#lockWaitLive() || stored) {
			if (open) this.#endLockWait(open, "failed", errorLike);
			return false;
		}
		if (errorLike instanceof Error) this.#handledLockWaits.add(errorLike);
		if (open) {
			if (open.send.state === "inFlight") {
				if (issuer === open) open.send.error ??= toError(errorLike);
				forgetExternalizedImages(this.#blobs);
				return true;
			}
			open.error = toError(errorLike);
			if (this.#lockWaitPassed(open)) {
				this.#endLockWait(open, "expired");
				return false;
			}
			open.nextSendAt = Math.max(open.nextSendAt, performance.now() + LOCK_WAIT_RESEND_MS);
			forgetExternalizedImages(this.#blobs);
			this.#scheduleLockWaitResend(open);
			return true;
		}
		const windowMs = this.#storage.lockWaitWindowMs;
		const settleMs = this.#storage.lockWaitSettleMs;
		if (windowMs === undefined || settleMs === undefined || this.#diskFailure) return false;
		const since = performance.now();
		const wait: LockWait = {
			since,
			windowMs,
			settleMs,
			sessionId: this.#sessionId,
			file: this.#sessionFile ?? "",
			attempts: 1,
			error: toError(errorLike),
			send: IDLE_SEND,
			nextSendAt: since + LOCK_WAIT_RESEND_MS,
			timer: undefined,
			expiry: undefined,
			settle: undefined,
			landedLate: false,
			awaited: false,
			ended: Promise.withResolvers<void>(),
		};
		this.#lockWait = wait;
		wait.expiry = setTimeout(() => this.#expireLockWait(wait), windowMs);
		wait.expiry.unref();
		logger.warn("Session write waits behind a database lock; it is sent again until it lands", {
			sessionId: wait.sessionId,
			sessionFile: wait.file,
			windowMs,
			error: wait.error.message,
		});
		forgetExternalizedImages(this.#blobs);
		this.#scheduleLockWaitResend(wait);
		return true;
	}

	#lockWaitLive(): boolean {
		return this.#persist && !this.#released && !this.#closing && !this.#exclusiveStop && !this.#heldBasis;
	}

	#lockWaitPassed(wait: LockWait): boolean {
		return performance.now() - wait.since >= wait.windowMs;
	}

	/**
	 * The window's timer, at {@link LockWait.nextSendAt}: it ends a window whose sends are stored, waits while the
	 * window's send is queued or in flight, ends a window that passed (see {@link #expireLockWait}) or that its session
	 * left, and otherwise asks for a send ({@link #queueLockWaitSend}).
	 */
	#scheduleLockWaitResend(wait: LockWait, delayMs = wait.nextSendAt - performance.now()): void {
		if (this.#lockWait !== wait || wait.timer) return;
		wait.timer = setTimeout(
			() => {
				wait.timer = undefined;
				if (this.#lockWait !== wait) return;
				if (this.#sendsStored()) {
					this.#endLockWait(wait, "landed");
					return;
				}
				// A queued send asks the timer again once it has run (see #queueLockWaitSend).
				if (wait.send.state === "queued") return;
				if (wait.send.state === "inFlight") {
					this.#scheduleLockWaitResend(wait, LOCK_WAIT_RESEND_MS);
					return;
				}
				if (this.#lockWaitPassed(wait)) {
					this.#expireLockWait(wait);
					return;
				}
				if (!this.#lockWaitLive()) {
					this.#endLockWait(wait, "left");
					this.#latchDiskFailure(wait.error);
					return;
				}
				if (performance.now() < wait.nextSendAt) {
					this.#scheduleLockWaitResend(wait);
					return;
				}
				this.#queueLockWaitSend(wait);
			},
			Math.max(delayMs, 0),
		);
		if (!wait.awaited) wait.timer.unref();
	}

	/**
	 * Idle to queued: the timer asks for the atomic persistence lock, and issues nothing until it holds it
	 * ({@link #startLockWaitSend}). Meanwhile the lock's holder may send itself; the timer runs again once the request
	 * has had its turn.
	 */
	#queueLockWaitSend(wait: LockWait): void {
		wait.send = QUEUED_SEND;
		void this.#withAtomicPersistenceLock(async () => {
			await this.#startLockWaitSend(wait);
		}).finally(() => this.#scheduleLockWaitResend(wait));
	}

	/**
	 * Queued or idle to in flight, for a caller that holds the atomic persistence lock, and the only point where a
	 * window's send starts: when `wait` is still the open window, no send of it is in flight, it has not passed and its
	 * schedule allows one now, the window's write ({@link #resendRefusedEntriesLocked}) is issued, and the promise that
	 * settles it is returned. A send that starts nothing leaves the window idle.
	 */
	#startLockWaitSend(wait: LockWait): Promise<void> | undefined {
		const due =
			this.#lockWait === wait &&
			wait.send.state !== "inFlight" &&
			!this.#lockWaitPassed(wait) &&
			performance.now() >= wait.nextSendAt;
		const write = due ? this.#resendRefusedEntriesLocked(wait) : undefined;
		if (!write) {
			if (due) wait.nextSendAt = Math.max(wait.nextSendAt, performance.now() + LOCK_WAIT_RESEND_MS);
			if (wait.send.state === "queued") wait.send = IDLE_SEND;
			return undefined;
		}
		wait.attempts++;
		const settled: Promise<void> = write
			.then(() => this.#queuedConflictRecovery)
			.then(() => this.#settleLockWaitSend(wait, settled));
		wait.send = { state: "inFlight", settled };
		return settled;
	}

	/**
	 * In flight to idle, once the write of the send `settled` tracks has settled: the next send starts
	 * {@link LOCK_WAIT_RESEND_MS} later, and a window that passed meanwhile ends by that write's outcome.
	 */
	#settleLockWaitSend(wait: LockWait, settled: Promise<void>): void {
		if (wait.send.state !== "inFlight" || wait.send.settled !== settled) return;
		if (wait.send.error && this.#lockWait === wait) wait.error = wait.send.error;
		wait.send = IDLE_SEND;
		wait.nextSendAt = performance.now() + LOCK_WAIT_RESEND_MS;
		if (this.#lockWait === wait && this.#lockWaitPassed(wait)) this.#expireLockWait(wait);
	}

	/**
	 * The window's end by time. A send in flight decides it once settled, not cancelled: one that lands has landed,
	 * one that fails reports its own error. Past the store's settle allowance ({@link LockWait.settleMs}) the window
	 * ends without it. A queued send has issued nothing, so it decides nothing.
	 */
	#expireLockWait(wait: LockWait): void {
		if (this.#lockWait !== wait) return;
		if (wait.send.state !== "inFlight") {
			this.#endPassedLockWait(wait);
			return;
		}
		if (wait.settle) return;
		wait.settle = setTimeout(() => this.#endPassedLockWait(wait), wait.settleMs);
		if (!wait.awaited) wait.settle.unref();
	}

	/** End a window that passed: landed if its sends are stored, else its last lock wait is latched. */
	#endPassedLockWait(wait: LockWait): void {
		if (this.#lockWait !== wait) return;
		if (this.#sendsStored()) {
			this.#endLockWait(wait, "landed");
			return;
		}
		this.#endLockWait(wait, "expired");
		this.#latchDiskFailure(wait.error);
	}

	/**
	 * Wait for the window to end, its timers referenced from now on: a host with nothing else running (print mode
	 * awaiting its dispose, RPC once stdin closed) would otherwise exit between sends, its entries unsaved.
	 */
	async #awaitLockWait(): Promise<void> {
		const wait = this.#lockWait;
		if (!wait) return;
		wait.awaited = true;
		wait.timer?.ref();
		wait.expiry?.ref();
		wait.settle?.ref();
		await wait.ended.promise;
	}

	/**
	 * Drive the window from the atomic persistence lock's holder, whose lock the window's timer needs to send: start
	 * its sends there ({@link #startLockWaitSend}) on the window's schedule until it ends, also while the timer's send
	 * is only queued. Only that holder drives, so there is one driver at most; every other caller waits
	 * ({@link #awaitLockWait}). The holder waits for a send in flight until the window ends (see
	 * {@link #expireLockWait}), except an atomic batch's publish.
	 */
	async #driveLockWait(): Promise<void> {
		for (let wait = this.#lockWait; wait; wait = this.#lockWait) {
			if (this.#sendsStored()) {
				this.#endLockWait(wait, "landed");
				continue;
			}
			const send = wait.send;
			if (send.state === "inFlight") {
				// Unbounded on purpose: the batch's rollback must not race its own publish while that can still commit,
				// and the publish's fence already bounds its wait for the lease row.
				await (this.#atomicEntryBatch ? send.settled : Promise.race([send.settled, wait.ended.promise]));
				continue;
			}
			if (this.#lockWaitPassed(wait)) {
				this.#expireLockWait(wait);
				continue;
			}
			if (this.#startLockWaitSend(wait)) continue;
			const pauseMs = wait.nextSendAt - performance.now();
			await Promise.race([wait.ended.promise, Bun.sleep(pauseMs > 0 ? pauseMs : LOCK_WAIT_RESEND_MS)]);
		}
	}

	/**
	 * Run `write`, a whole write of this manager's, unless a lock-wait window is open, whose sends then carry the
	 * entries instead (see {@link #resendRefusedEntriesLocked}). A lock wait past its bound that the write meets joins
	 * the window (see {@link #noteDiskFailure}). The atomic persistence lock's holder (`holdsLock`) drives the window,
	 * any other caller waits for it; rejects with the failure latched once it ends with something still to send.
	 */
	async #writeJoiningLockWait(
		write: () => Promise<void>,
		holdsLock: boolean,
		baseline: LockWait | undefined,
	): Promise<void> {
		this.#rejectExpiredLockWait(baseline);
		let failure: unknown;
		if (!this.#lockWait) {
			try {
				await write();
				return;
			} catch (error) {
				if (!isSessionStoreLockWait(error) || !this.#lockWait) throw error;
				failure = error;
			}
		}
		await (holdsLock ? this.#driveLockWait() : this.#awaitLockWait());
		const stored = this.#sendsStored() || this.#atomicBatchStored();
		if (!this.#atomicEntryBatch || !stored) this.#rejectExpiredLockWait(baseline);
		const failed = stored ? undefined : (this.#diskFailure ?? failure);
		if (failed !== undefined) throw failed;
	}

	#endLockWait(wait: LockWait, outcome: "landed" | "expired" | "failed" | "left", cause?: unknown): void {
		if (this.#lockWait !== wait) return;
		this.#lockWait = undefined;
		if (outcome === "expired") this.#expiredLockWait = wait;
		clearTimeout(wait.timer);
		clearTimeout(wait.expiry);
		clearTimeout(wait.settle);
		wait.timer = undefined;
		wait.expiry = undefined;
		wait.settle = undefined;
		const context: Record<string, unknown> = {
			sessionId: wait.sessionId,
			sessionFile: wait.file,
			outcome,
			elapsedMs: Math.round(performance.now() - wait.since),
			attempts: wait.attempts,
		};
		if (cause !== undefined) context.error = toError(cause).message;
		if (outcome === "landed") logger.info("Session write's wait behind a database lock ended", context);
		else logger.warn("Session write's wait behind a database lock ended", context);
		wait.ended.resolve();
	}

	#expiredSince(baseline: LockWait | undefined): LockWait | undefined {
		const expired = this.#expiredLockWait;
		return expired && expired !== baseline ? expired : undefined;
	}

	#rejectExpiredLockWait(baseline: LockWait | undefined): void {
		const expired = this.#expiredSince(baseline);
		if (expired) throw expired.error;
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

	#notifySessionFileChanged(previousSessionFile: string | undefined): void {
		if (this.#sessionFile === previousSessionFile) return;
		for (const observer of this.#sessionFileChangedCallbacks) this.#invokePersistenceObserver(observer, undefined);
		this.#noteUnsaved(false);
	}

	/**
	 * Observe {@link holdsUnsavedChange} changing. The callback runs synchronously, inside the write path, in the step
	 * that makes the change or that storage acknowledged it, so it must only note the change. Returns the unsubscribe.
	 */
	onUnsavedChange(callback: (unsaved: boolean) => void): () => void {
		this.#unsavedChangeCallbacks.add(callback);
		return () => this.#unsavedChangeCallbacks.delete(callback);
	}

	/**
	 * Whether the session holds a change its storage has not durably taken: a rewrite owed past the one a load alone
	 * owes, or an entry storage has not acknowledged (not handed, or handed and not confirmed). Set in the synchronous
	 * step that makes the change, and cleared only once storage acknowledged it and no rewrite is owed; after the
	 * entries are released it keeps its last answer.
	 */
	holdsUnsavedChange(): boolean {
		return this.#unsaved;
	}

	/**
	 * Bring {@link holdsUnsavedChange} up to date: a change can only set it, and only an acknowledgement of storage
	 * (`acknowledged`) clears it, so no step between a change and its write reads as saved.
	 */
	#noteUnsaved(acknowledged: boolean): void {
		if (this.#entriesReleased) return;
		const unsaved = this.#persist && this.#sessionFile !== undefined && this.#lacksChange();
		if (unsaved === this.#unsaved || (!unsaved && !acknowledged)) return;
		this.#unsaved = unsaved;
		for (const observer of this.#unsavedChangeCallbacks) this.#invokePersistenceObserver(observer, unsaved);
	}

	/**
	 * Hold this process's ownership claim on `#sessionId`, moving it off a
	 * previous session. Write paths claim, so the first process to write a
	 * session owns it and inspection (`omp share`, `--export`, `render`) never
	 * does; on a storage that can answer at once, opening a session for
	 * writing claims it first ({@link claimOpenedSession}). A failed claim is
	 * retried on the next write, so a writer takes over once the owner closed
	 * the session or exited.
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

	/** Whether this manager owes a move off the file it has now ({@link #moveOffOwed}). */
	#owesMoveOff(): boolean {
		const owed = this.#moveOffOwed;
		return owed !== undefined && owed.file === this.#sessionFile && owed.sessionId === this.#sessionId;
	}

	/** Whether this is a copy that may replace nothing stored (`#handedId`): no caller asked it for a whole body. */
	#keepsStored(): boolean {
		return this.#handedId === this.#sessionId && this.#askedRevision <= this.#landedRevision;
	}

	/** Whether this is a copy that writes nothing but the entries its session's file lacks, after them. */
	#appendsOnly(): boolean {
		return (
			this.#keepsStored() &&
			this.#expected.at(this.#sessionFile)?.size !== null &&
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
		options: { waitMs?: number; onWait?: (holder: SessionClaimHolder) => void } = {},
	): Promise<"held" | "refused" | "superseded"> {
		const sessionFile = this.#sessionFile;
		if (!this.#storage.acquireSessionClaim || !this.#persist || !sessionFile) return "held";
		const sessionId = this.#sessionId;
		const current = this.#sessionClaim;
		if (current?.sessionId === sessionId && current.release) return "held";
		if (current && current.sessionId !== sessionId) current.release?.();
		this.#sessionClaim = undefined;
		// Opening for writing claims as the journal's one writer, as #claimSession does.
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
		this.#sessionClaim = { sessionId, release: release ?? undefined };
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
			this.#moveOffSessionFile("open-elsewhere", { holder, why: "another omp process holds its lease" });
		} else if (outcome === "held") {
			await this.#reloadIfWrittenElsewhere();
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
				this.#moveOffSessionFile("open-elsewhere");
				return;
			}
			await Bun.sleep(Math.min(OPEN_FILE_CLAIM_RETRY_MS, left));
		}
		await this.#reloadIfWrittenElsewhere();
	}

	/**
	 * After an acquire: read the session again when what the store holds is not what this manager last loaded or
	 * wrote, so its next write lands on what another holder wrote before it let go, never at a stale offset or over a
	 * body it never read. A stored size other than the one it expects shows that; at the same size, another file at
	 * the path on file storage, or on a store that keeps a write time beside the size (SQL storage) a time other than
	 * the one its load read while it has written nothing that changed the size since.
	 */
	async #reloadIfWrittenElsewhere(): Promise<void> {
		const sessionFile = this.#sessionFile;
		const storage = this.#storage;
		if (!sessionFile) return;
		let stored: { size: number; mtimeMs?: number } | null;
		try {
			if (storage.readStoredStat) stored = await storage.readStoredStat(sessionFile);
			else if (storage.readTextFrom)
				stored = { size: (await storage.readTextFrom(sessionFile, Number.MAX_SAFE_INTEGER, 0)).size };
			else return;
		} catch (err) {
			if (!isEnoent(err)) throw err;
			stored = null;
		}
		if (this.#sessionFile !== sessionFile) return;
		const expected = this.#expected.at(sessionFile);
		if (
			(stored?.size ?? null) === (expected?.size ?? null) &&
			!this.#rewrittenAtSameSize(sessionFile, stored, expected)
		)
			return;
		await this.#setSessionFile(sessionFile, { keepClaim: true });
	}

	/**
	 * Whether `stored`, which measures what this manager expects (`expected`), is a body other than the one it loaded
	 * or wrote: another file by a stat by name, on a store that names its files; elsewhere another stored write time
	 * than its last read found, while it has written nothing since.
	 */
	#rewrittenAtSameSize(
		sessionFile: string,
		stored: { size: number; mtimeMs?: number } | null,
		expected: ExpectedFile | undefined,
	): boolean {
		if (!stored) return false;
		if (this.#storage.identifySync) {
			try {
				return storedSizeAndIdentity(this.#storage, sessionFile).identity !== expected?.identity;
			} catch {
				return true;
			}
		}
		return (
			stored.mtimeMs !== undefined && expected?.storedTime !== undefined && expected.storedTime !== stored.mtimeMs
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
		this.#oweRewrite();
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
		this.#sessionClaim?.release?.();
		this.#sessionClaim = undefined;
		this.#sessionFile = next;
		// The parent's copy holds a copy of this transcript, which this manager goes on in.
		this.#journal = { copiedFrom: this.#journal };
		this.#heldAdoptionFile = undefined;
		if (this.#activeSwitch) this.#activeSwitch.left = { id: this.#sessionId, file: next };
		// The parent's copy holds this transcript's durable bytes, a file this manager did not write: the publish
		// replaces them, checked against what the store says it holds there.
		this.#adoptStored(next);
		this.#oweRewrite();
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
		this.#noteUnsaved(false);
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
	 * Whether the `OMP_SESSION_EXCLUSIVE=1` stop `stop` left something storage does not hold: an entry the durable
	 * frontier does not cover as confirmed (its write was refused, or never confirmed) and the last load did not read
	 * from storage either, a change no append carries, or an entry appended after the stop, which the seal dropped.
	 * Nothing writes any of them once the session stopped, so a change that only a later full rewrite would carry
	 * counts too.
	 */
	#stopLeftEntriesUnsaved(stop: { dropped: boolean }): boolean {
		return stop.dropped || this.#lacksChange();
	}

	/**
	 * Whether storage lacks an entry of the session, or a change no append carries, whichever write would carry it
	 * ({@link #owedChange}).
	 */
	#lacksChange(): boolean {
		return (this.#owedChange() !== undefined || !this.#entriesStored()) && this.#shouldHaveSessionFile();
	}

	/**
	 * Whether the session ended owing a change no append carries: it is sealed and its close is over without it, so no
	 * later write is certain. A transcript a refused close holds is sent only once the store takes writes again, and
	 * goes with the process before that ({@link #hold}).
	 */
	#endedOwingChange(): boolean {
		return this.#released && this.#closeEnded && !this.#closing && this.#unsaved && this.#owedChange() !== undefined;
	}

	/**
	 * Whether storage holds every entry: the durable frontier covers them as confirmed (a handed write storage has not
	 * confirmed does not count), or the last load read them all from the session file.
	 */
	#entriesStored(): boolean {
		const durable = this.#durable;
		const loaded = this.#loadedEntries;
		return (
			(durable?.generation === this.#entriesGeneration && durable.confirmed === this.#entries.length) ||
			(loaded !== undefined &&
				loaded.file === this.#sessionFile &&
				loaded.generation === this.#entriesGeneration &&
				loaded.count === this.#entries.length)
		);
	}

	/**
	 * Whether storage holds all that a lock-wait window sends: every entry, and every change owed now
	 * ({@link #owedChange}). Only then is a window over, and a lock wait it took no failure any more.
	 */
	#sendsStored(): boolean {
		return this.#entriesStored() && this.#owedChange() !== "now";
	}

	#atomicBatchStored(): boolean {
		const batch = this.#atomicEntryBatch;
		const durable = this.#durable;
		return (
			batch !== undefined &&
			!batch.collecting &&
			durable?.generation === batch.generation &&
			batch.generation === this.#entriesGeneration &&
			durable.confirmed >= batch.committedCount
		);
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
		await this.#storage.drain(this.#sessionFile).catch(() => undefined);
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
	 * Take this process's writer claim, as a write would, and keep the entries another writer appended to the file
	 * since this manager last read or wrote it, reading the header and only the bytes past what it wrote: a caller
	 * that builds an entry from what the session holds calls this first, so the entry builds on them and not on what
	 * this manager loaded before that writer appended. `"elsewhere"`: another live process holds the session, and
	 * this did what a write does there (the session moves to a sibling, or under `OMP_SESSION_EXCLUSIVE=1` stops).
	 * `"adopted"`: it kept such entries. `"unadopted"`: the file holds bytes it could not keep that way (a torn or
	 * malformed record, a file rewritten or renamed over it), or this manager's own whole rewrite or move is in flight
	 * and its durable frontier does not describe the file; this manager's next write reads them back (write-conflict
	 * recovery); {@link ownWholeWriteSettled} tells the second case apart. `"current"`: nothing another writer appended.
	 */
	adoptEntriesWrittenElsewhere(): "elsewhere" | "adopted" | "unadopted" | "current" {
		if (this.#sessionOwnedElsewhere()) {
			this.#rewriteSynchronously();
			return "elsewhere";
		}
		const before = this.#entries.length;
		const durable = this.#frontierMatchingSessionFile();
		if (this.#entries.length !== before) return "adopted";
		return durable || !this.#storedPastExpected() ? "current" : "unadopted";
	}

	/**
	 * While a whole rewrite or move of this manager's own is in flight, during which
	 * {@link adoptEntriesWrittenElsewhere} answers `"unadopted"`, a promise that resolves once it settled: the session
	 * may hold other entries then (the rewrite keeps what another writer left when it meets it), so a caller asks
	 * again. `undefined` while none is: an `"unadopted"` then is bytes another writer left, which only this manager's
	 * next write reads back.
	 */
	ownWholeWriteSettled(): Promise<void> | undefined {
		return (
			this.#sessionFileRelocating?.settled ??
			(this.#atomicRewriteFenceEpoch !== null ? this.#atomicRewriteFenceSettled : undefined)
		);
	}

	/**
	 * Whether the file now measures other than what this manager last loaded or wrote, or is another file, on a store
	 * that applies writes before they return: only another writer changes it there while no write of this manager is
	 * in flight. While this manager's own whole rewrite or move is in flight the file may hold bytes that rewrite has
	 * not read back yet, so it counts as changed.
	 */
	#storedPastExpected(): boolean {
		const sessionFile = this.#sessionFile;
		if (!sessionFile || !this.#persist || this.#storage.defersSyncPublish) return false;
		if (this.#sessionFileRelocating || this.#atomicRewriteFenceEpoch !== null) return true;
		const expected = this.#expected.at(sessionFile);
		try {
			const stored = storedSizeAndIdentity(this.#storage, sessionFile);
			return (
				stored.size !== (expected?.size ?? null) ||
				(stored.identity !== undefined && stored.identity !== expected?.identity)
			);
		} catch {
			return (expected?.size ?? null) !== null;
		}
	}

	/** A full body of this manager's reached the session file and nothing has replaced it since; crosses the lazy file-creation gate. */
	get #fileIsCurrent(): boolean {
		return this.#heldRevision !== undefined && this.#expected.at(this.#sessionFile) !== undefined;
	}

	/**
	 * The session file does not carry every change {@link #wantedRevision} counts. Whether storage lacks one of them, and
	 * which write carries it, {@link #owedChange} answers.
	 */
	get #rewriteRequired(): boolean {
		return this.#heldRevision !== this.#wantedRevision || this.#expected.at(this.#sessionFile) === undefined;
	}

	/**
	 * The one answer to whether storage lacks a change no append carries (an in-place edit, a header or title change its
	 * slot could not take, a restore, a republish a recovery owes), and to which write carries it. {@link #oweRewrite}
	 * counts such a change, and only a body that carries it settles it: one that landed, or one a read proved a file
	 * holds ({@link #adopt}). An append that lands, a failure latched or cleared and a window's end do not.
	 *
	 * - `"now"`: the session's next send, whoever makes it, is the whole body. A lock wait past its bound kept the
	 *   change from storage: it refused a whole write that carried it ({@link #settleWholeWrite}), or the change was
	 *   made while a lock-wait window held the session's writes back.
	 * - `"afterAppend"`: a store that takes no write at all, away or read-only, refused it. The entries go first, as
	 *   appends, and the body once after the first that lands ({@link #followAppend}). A {@link flush} sends it too.
	 * - `"later"`: the next full rewrite carries it, which {@link close} makes at the latest. Appends stay incremental,
	 *   so that a store that takes appends and refuses whole writes keeps the entries.
	 *
	 * What a load alone owes is no such change: the next load owes it again.
	 */
	#owedChange(): "now" | "afterAppend" | "later" | undefined {
		if (this.#wantedRevision <= this.#landedRevision || this.#owesLoadRewriteOnly()) return undefined;
		if (this.#refusedRevision > this.#landedRevision) return "now";
		return this.#outageRevision > this.#landedRevision ? "afterAppend" : "later";
	}

	/** Whether {@link flush} sends the owed change, and rejects while storage lacks it. */
	#flushOwesChange(): boolean {
		const owed = this.#owedChange();
		return owed === "now" || owed === "afterAppend";
	}

	/** The session file starts with a title slot, which a title change then writes in place. */
	get #hasTitleSlot(): boolean {
		return this.#expected.at(this.#sessionFile)?.titleSlot === true;
	}

	/** The wanted file changed in a way only a full rewrite carries: the next one is owed ({@link #owedChange}). */
	#oweRewrite(): void {
		this.#wantedRevision++;
		if (this.#lockWait) this.#refusedRevision = this.#wantedRevision;
		else if (refusesEveryWrite(this.#diskFailure)) this.#outageRevision = this.#wantedRevision;
		this.#noteUnsaved(false);
	}

	/**
	 * A load's migration, torn or malformed record, or sanitize owes the next full rewrite ({@link #oweRewrite}); it is
	 * the only rewrite owed while nothing else was.
	 */
	#oweLoadRewrite(): void {
		const loadOnly = !this.#rewriteRequired || this.#owesLoadRewriteOnly();
		this.#wantedRevision++;
		if (loadOnly) this.#loadOwed = { held: this.#heldRevision, wanted: this.#wantedRevision };
		this.#noteUnsaved(false);
	}

	/** Whether the only rewrite owed is the one a load owes ({@link #oweLoadRewrite}). */
	#owesLoadRewriteOnly(): boolean {
		return this.#owesOnly(this.#loadOwed);
	}

	/** Whether nothing was owed or written since `owed` was the only rewrite owed. */
	#owesOnly(owed: { held: number | undefined; wanted: number } | undefined): boolean {
		return owed !== undefined && owed.held === this.#heldRevision && owed.wanted === this.#wantedRevision;
	}

	/** A title the store did not take is owed ({@link #oweRewrite}); while nothing else is, its slot can still take it. */
	#oweTitle(): void {
		const titleOnly = !this.#rewriteRequired || this.#owesOnly(this.#titleOwed);
		this.#oweRewrite();
		if (titleOnly) this.#titleOwed = { held: this.#heldRevision, wanted: this.#wantedRevision };
	}

	/**
	 * Note that `refusal` kept the changes up to `wanted` from storage, which the log says once for each. They go once a
	 * store that took no write at all takes one again ({@link #owedChange}). One that can still take appends leaves them
	 * to the next full rewrite, so neither an entry nor a flush waits for a body that it may refuse for good. A lock wait
	 * past its bound has its own window and answer.
	 */
	#keptFromStorage(wanted: number, refusal: unknown): void {
		if (isSessionStoreLockWait(refusal)) return;
		const everyWrite = refusesEveryWrite(refusal);
		if (!everyWrite && !isSessionStoreWriteRefusal(refusal) && !isSqlStoreError(refusal)) return;
		this.#outageRevision = everyWrite ? Math.max(this.#outageRevision, wanted) : 0;
		if (this.#namedRevision >= wanted || this.#owedChange() === undefined) return;
		this.#namedRevision = wanted;
		logger.warn("A change of the session is not stored: its storage refused the write", {
			sessionId: this.#sessionId,
			sessionFile: this.#sessionFile,
			error: toError(refusal).message,
		});
	}

	/**
	 * Whether a close must write the wanted state whole: a change no append carries is owed ({@link #owedChange}),
	 * which nothing writes once the session is closed, whether or not the file still holds a body of this manager's (a
	 * recovery that took in another writer's entries, or a restore that dropped some, leaves one it does not know
	 * whole). A file that never landed, with no change owed, waits for the next writer as missing entries do. The
	 * rewrite a load alone owes waits: the next load owes it again, so closing a session that was only read writes
	 * nothing, and never moves one another process holds to a sibling.
	 */
	#closeOwesRewrite(): boolean {
		return !this.#exclusiveStop && this.#owesFileChange();
	}

	/** Whether the session file lacks a change no append carries ({@link #owedChange}). */
	#owesFileChange(): boolean {
		// The history scan last: a manager with nothing owed answers on every append without it.
		return (
			this.#persist &&
			this.#sessionFile !== undefined &&
			!this.#entriesReleased &&
			this.#owedChange() !== undefined &&
			this.#shouldHaveSessionFile()
		);
	}
	/** Whether a way out of the session writes it whole first. */
	#owesWholeWrite(): boolean {
		// A transcript adopted under a refused claim was never this manager's: it owes only its move to a sibling.
		return this.#owesFileChange() && this.#heldAdoptionFile !== this.#sessionFile;
	}

	/**
	 * Write the session whole when it owes a change no append carries, before it is left for another session: nothing
	 * writes it afterwards. Rejects while storage still lacks the change, naming the failure and the way out.
	 */
	async #writeOwedChange(): Promise<void> {
		if (!this.#owesWholeWrite()) return;
		let failure: unknown;
		try {
			await this.#rewriteAtomically(this.#expiredLockWait);
		} catch (error) {
			failure = error;
		}
		if (!this.#owesFileChange()) return;
		failure ??= this.#diskFailure ?? "its write was skipped";
		const reason = failure instanceof Error ? failure.message : String(failure);
		throw new Error(
			`The session holds an edit that is not saved (${reason}), so it was not left. /new leaves it without that edit when it is asked a second time.`,
			{ cause: failure },
		);
	}

	/** Whether this manager writes `file`: its session file, or either end of the move in progress. */
	#holdsPath(file: string): boolean {
		const relocating = this.#sessionFileRelocating;
		return file === this.#sessionFile || file === relocating?.source || file === relocating?.dest;
	}

	/**
	 * Take `next` as the file at its path ({@link ExpectedFileSlot.adopt}), which carries the wanted revision `holds`
	 * (`undefined`: a body this manager does not know whole). Only a file at a path this manager writes is taken
	 * ({@link #holdsPath}); a report of a write to a file it has left says nothing about the one it writes. The owed
	 * work follows from it alone: a rewrite is owed while it carries less than {@link #wantedRevision}, a title change
	 * goes in place only into its slot, and the durable frontier counts only while it measures this file
	 * ({@link #frontierMatchingSessionFile}). Returns whether it was taken.
	 */
	#adopt(next: ExpectedFile, how: AdoptHow, holds: number | undefined): boolean {
		if (!this.#holdsPath(next.path)) return false;
		if (!this.#expected.adopt(next, how)) return false;
		this.#heldRevision = holds;
		if (holds !== undefined && holds > this.#landedRevision) this.#landedRevision = holds;
		this.#noteUnsaved(true);
		return true;
	}

	/** Adopt what the store holds at `file` by its own answer ({@link storedExpectedFile}), which holds no known body. */
	#adoptStored(file: string): void {
		const next = storedExpectedFile(this.#storage, file);
		this.#adoptMeasured(next, undefined);
	}

	/** Adopt nothing known at `file`: a new target, whose first write must find it absent. */
	#adoptAbsent(file: string): void {
		this.#adopt(absentExpectedFile(file), "unknown", undefined);
	}

	/**
	 * Options of a delete of the session file: what it reports, no file at the path, is adopted inside the call, and
	 * `reported` learns that the delete reported the file gone.
	 */
	#deleteOptions(reported?: () => void): SessionStorageDeleteOptions {
		return {
			onDeleted: next => {
				this.#adopt(next, "unknown", undefined);
				reported?.();
			},
		};
	}

	/** After a delete of `file` that landed: no file there, which a storage that reported nothing leaves to adopt. */
	#adoptDeleted(file: string): void {
		if (this.#expected.at(file)?.size !== null) this.#adoptAbsent(file);
	}

	/** The wanted revision a publish of `body` to `target` carries: none unless it is the live entries' at the session file. */
	#revisionOf(body: SessionFileBody, target: string): number | undefined {
		return target === this.#sessionFile && body.stamp.generation === this.#entriesGeneration
			? body.stamp.wanted
			: undefined;
	}

	/**
	 * The options of a whole write of `body` to `target`: its precondition, the file this manager expects there, and a
	 * report that adopts the file the write left as this manager's own, under the store's publish lock, before the
	 * write returns. `published()` gives that file once reported. `landed(proven)` gives what the acknowledgement of a
	 * write that landed records: `proven`, the file a read found holding the body when the acknowledgement failed, else
	 * the reported file, or, from a storage that reported none, {@link ExpectedFileSlot.unreported}, adopted then; and
	 * `undefined` once a later write of this manager's or a restore ran since these options were made, which the
	 * acknowledgement then says nothing about. Which later write counts depends on the store: one that lands writes as
	 * they are made counts any (the disk epoch); one that defers its publishes lands them in the order they were made,
	 * so only a later deferred publish (the deferred publish generation, which `issueDeferred()` takes for this write)
	 * supersedes this one there. A restore (the entry generation) supersedes it on both.
	 *
	 * Every whole write takes its options here, so a copy's body replaces nothing stored whichever way it came: it lands
	 * where no file is, or where a caller asked for it with {@link rewriteEntries}. Otherwise the store refuses it as a
	 * write conflict, whose recovery appends the entries the file lacks.
	 */
	#wholeWriteOptions(
		target: string,
		body: SessionFileBody,
	): {
		options: SessionStorageWriteOptions;
		published: () => ExpectedFile | undefined;
		landed: (proven?: ExpectedFile) => ExpectedFile | undefined;
		issueDeferred: () => number;
		sentAt: () => number | undefined;
	} {
		const epoch = this.#diskEpoch;
		let deferred = this.#deferredPublishGen;
		let published: ExpectedFile | undefined;
		let sentAt: number | undefined;
		const options = this.#expected.writeOptions(this.#storage, target, next => {
			published = next;
			this.#adopt(next, "own", this.#revisionOf(body, target));
		});
		options.onSent = mtimeMs => {
			sentAt = mtimeMs;
		};
		if (options.expectedSize !== null && this.#keepsStored()) {
			logger.warn("Kept a session copy's whole transcript from replacing the stored one", { sessionFile: target });
			options.expectedSize = null;
		}
		const landed = (proven?: ExpectedFile): ExpectedFile | undefined => {
			const superseded = this.#storage.defersSyncPublish
				? this.#deferredPublishGen !== deferred
				: this.#diskEpoch !== epoch;
			if (superseded || body.stamp.generation !== this.#entriesGeneration) return undefined;
			if (proven) return proven;
			if (published) return published;
			const next = this.#expected.unreported(this.#storage, target, body.bytes, true);
			return this.#adopt(next, next.origin === "unknown" ? "unknown" : "own", this.#revisionOf(body, target))
				? next
				: undefined;
		};
		const issueDeferred = (): number => {
			deferred = ++this.#deferredPublishGen;
			return deferred;
		};
		return { options, published: () => published, landed, issueDeferred, sentAt: () => sentAt };
	}

	/**
	 * Whether no write of this manager's (the disk epoch) and no restore (the entry generation) ran since `epoch` and
	 * `generation` were read: a read records what it found only then.
	 */
	#nothingWrittenSince(epoch: number, generation: number): boolean {
		return this.#diskEpoch === epoch && this.#entriesGeneration === generation;
	}

	/**
	 * The write conflict a whole rewrite of `file` would meet when a stat by name finds another file than the one this
	 * manager expects there. A write that owes no content change recovers it before it builds a body: when the file
	 * read back holds this manager's entries in order, then only entries it now keeps, the rest goes as an append.
	 */
	#replacedSinceExpected(file: string): SessionWriteConflictError | undefined {
		const expected = this.#expected.at(file);
		if (!expected || expected.size === null || !this.#storage.identifySync) return undefined;
		let stored: { size: number; identity?: string };
		try {
			stored = storedSizeAndIdentity(this.#storage, file);
		} catch {
			return undefined;
		}
		if (stored.identity === expected.identity) return undefined;
		return new SessionWriteConflictError(file, expected.size, stored.size, true);
	}

	/**
	 * `#sessionFile` when `error` reports that it changed since this manager
	 * last wrote it, which the caller can recover from; `undefined` reports the
	 * conflict as before. A fresh file that already exists is never recovered,
	 * so a colliding sibling cannot move again, except the handed one that a
	 * copy found missing, which it appends to. Backends that defer sync
	 * publishes also report as before: there a conflict can be this manager
	 * racing its own unconfirmed publish, not another writer. The one
	 * exception is a write this manager queued (`queued`) on a store that
	 * recovers queued conflicts (see {@link #recoversQueuedConflicts}), which
	 * lets this manager's own writes settle before it reads the file again; a
	 * refused full rewrite on such a store goes to that recovery too (see
	 * {@link #recoverQueuedConflict}). A move in progress reports as before,
	 * except the refusal of its own copy of the source (`moving`, see
	 * {@link #moveSessionFile}), which leaves both paths as they were.
	 */
	#conflictedSessionFile(error: unknown, queued = false, moving = false): string | undefined {
		const sessionFile = this.#sessionFile;
		if (
			!(error instanceof SessionWriteConflictError) ||
			(error.expectedSize === null && !this.#keepsStored()) ||
			!sessionFile ||
			path.resolve(error.path) !== path.resolve(sessionFile) ||
			!this.#persist ||
			this.#released ||
			(this.#sessionFileRelocating && !moving) ||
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
	 * Note what `error`, which ended a write of `file`, leaves unknown: where the write may have landed without its
	 * answer ({@link leavesWriteOpen}), the session file is unread until a read tells ({@link #unreadFile}). `rewrite` is
	 * that write when it was a whole one. Returns whether it did. An open atomic batch rolls its entries back instead,
	 * so its write is its repair's to settle ({@link #latchIndeterminate}).
	 */
	#noteUnanswered(file: string, error: unknown, rewrite?: UnansweredRewrite): boolean {
		if (file !== this.#sessionFile || this.#atomicEntryBatch || !this.#recoversQueuedConflicts()) return false;
		if (!leavesWriteOpen(error)) return false;
		this.#unreadFile = file;
		this.#unansweredRewrite = rewrite;
		return true;
	}

	/** What {@link #unreadFile} holds is known again. */
	#fileRead(): void {
		this.#unreadFile = undefined;
		this.#unansweredRewrite = undefined;
		// Closed later, the writer whose append got no answer would report that again, as if it were still open.
		if (this.#writer?.getError()) this.#closeWriterEventually();
	}

	/**
	 * Settle {@link #unreadFile} from its row, its header and the bytes past the size storage last confirmed, which cost
	 * the same however long the session is. A whole write that got no answer landed when the file has its body's size and
	 * the time that write sent. Any other file of the confirmed size holds nothing new, so the retry writes that body
	 * again. Other bytes past it must be this session's next entries, then ones another writer appended
	 * ({@link #tailScan}). `false` when these do not tell, as for a shorter file or another session's: then only a whole
	 * read does. Rejects when the store cannot be read, and changes nothing. Bytes another writer changed before the
	 * confirmed size without moving it stay unseen, as they are to the size check of every append.
	 */
	async #settleUnreadFile(): Promise<boolean> {
		const file = this.#unreadFile;
		const confirmed = this.#expected.at(file);
		if (file === undefined || file !== this.#sessionFile || !this.#storage.readChunks) return false;
		await this.#storage.confirmWrites?.(file).catch(() => undefined);
		await this.#storage.refresh?.({ paths: [file] });
		if (!this.#storage.existsSync(file)) return false;
		const { size, mtimeMs } = this.#storage.statSync(file);
		const [head] = await this.#storage.readTextSlices(file, SESSION_HEADER_PREFIX_BYTES, 0);
		if (sessionHeaderIdInPrefix(head) !== this.#sessionId) return false;
		const current = (): boolean =>
			this.#unreadFile === file && this.#sessionFile === file && this.#expected.at(file) === confirmed;
		if (!current()) return false;
		const rewrite = this.#unansweredRewrite;
		// The size alone proves nothing: an older build's append can reach it, and the body before the edit can have it.
		// Two stores can still give a write the same time, so a writer without the lease that also reaches this size in
		// the same millisecond is taken for this write.
		const landed = rewrite?.sentAt !== undefined && size === rewrite.body.bytes && mtimeMs === rewrite.sentAt;
		if (size === confirmed?.size && !landed) {
			this.#fileRead();
			return true;
		}
		const witness = readWitness(this.#storage, file);
		if (rewrite && landed) {
			const stored = witness.end(size, true);
			this.#fileRead();
			this.#adoptMeasured(stored, this.#revisionOf(rewrite.body, file));
			this.#recordPublish(rewrite.body, file, rewrite.token, stored);
			return true;
		}
		const durable = this.#durable;
		if (
			!confirmed ||
			durable?.generation !== this.#entriesGeneration ||
			durable.issued !== durable.confirmed ||
			durable.confirmedSize !== confirmed.size ||
			size < durable.confirmedSize
		)
			return false;
		const scan = this.#tailScan(durable);
		const decoder = new TextDecoder("utf-8", { ignoreBOM: true });
		let position = durable.confirmedSize;
		try {
			for await (const chunk of this.#storage.readChunks(file, position)) {
				position += chunk.byteLength;
				if (!scan.take(decoder.decode(chunk, { stream: true }))) return false;
			}
		} catch (error) {
			// Another writer's whole write or delete cut the read off.
			if (error instanceof SessionReadConflictError || isEnoent(error)) return false;
			throw error;
		}
		const tail = position === size ? scan.end() : undefined;
		if (!tail) return false;
		await resolveBlobRefsInEntries(tail.foreign, this.#blobs);
		if (!current() || this.#durable !== durable) return false;
		this.#fileRead();
		const held = this.#heldRevision;
		this.#adoptForeignEntries(tail, witness.end(size, confirmed.titleSlot), () => held);
		return true;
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
	 * Keep the entries another writer added to `#sessionFile`, which `file`, the read that found them, measured (an
	 * append past the frontier reads the same file further). They join this session's tree as a side branch (their
	 * parents are entries both writers loaded) at their place in the file, and the active leaf stays this session's.
	 * When the file is exactly this manager's first entries, at least the durable frontier's, followed by them, the
	 * frontier extends over all of them, so this manager's next entries follow as an append; otherwise the retried
	 * rewrite republishes them with the rest. `holds` gives, from whether it extended, the wanted revision the file
	 * carries ({@link #adopt}). A `tool_result_prune` record among them blanks the tool results it names, and an
	 * `entry_patch` record sets its fields on the entries it names, as a load does: the rewrite writes those effects
	 * inline and the patch record empty. The entries a copy that only appends holds and the file
	 * lacks (`held`) go last: they follow as an append, whatever else the host changed.
	 */
	#adoptForeignEntries(
		found: ForeignEntries,
		file: ExpectedFile,
		holds: (extended: boolean) => number | undefined,
	): void {
		const leaf = this.#index.leafId();
		const durable = this.#durable;
		const { held } = found;
		const from = durable?.generation === this.#entriesGeneration ? durable.confirmed : 0;
		const lacking = held && this.#entries.slice(from).filter(entry => !held.has(entry.id));
		const kept: SessionEntry[] = [];
		for (const entry of found.foreign) {
			// A recovery that raced this one may already have kept it.
			if (this.#index.has(entry.id)) continue;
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
		} else {
			this.#entries = [...this.#entries.slice(0, found.at), ...kept, ...this.#entries.slice(found.at)];
		}
		const extended = found.extendsFrontier && durable !== undefined && kept.length === found.foreign.length;
		if (lacking && this.#owedChange() !== undefined) {
			logger.warn("Left a session copy's own change out of the stored transcript, which only takes its entries", {
				sessionFile: this.#sessionFile,
			});
		}
		const adopted = this.#adoptMeasured(file, lacking ? this.#wantedRevision : holds(extended));
		// A cold target is made whole without reading its images, and goes back to the store with the values
		// the records set, as `updateEntryBody` does; one that stays whole gets its images, as whole entries hold them.
		const hydrated: SessionEntry[] = [];
		const targets = wholeTargetsOf(this.#index, hydrated);
		const pruned = applyToolResultPrunes(kept, targets);
		const patched = applyEntryPatches(kept, targets);
		for (const target of hydrated) {
			if (!convertToColdEntry(target, () => this.#openColdStore()))
				resolveBlobRefsInEntriesSync([target], this.#blobs);
		}
		if (pruned || patched) {
			this.#bodyRevision++;
			this.#noteEntriesChanged("another writer's patch or prune");
		}
		this.#durable =
			adopted && (lacking || extended) && file.size !== null
				? durableFrontier(
						this.#entriesGeneration,
						lacking ? this.#entries.length - lacking.length : found.shared + kept.length,
						file.size,
					)
				: undefined;
		if (kept.length > 0)
			logger.warn("Kept session entries another writer added", {
				sessionFile: this.#sessionFile,
				adopted: kept.length,
			});
	}

	/**
	 * Reads, piece by piece, the text of the session file past `durable`: what another writer, or a write of this
	 * manager's that got no answer, left there. `take` answers `false` once the text cannot be that. `end` gives what
	 * {@link #adoptForeignEntries} takes, or `undefined` for a record that is not whole. The text must be whole
	 * records, this manager's next entries in order followed only by entries that parent into known ones or are roots
	 * (`parentId: null`, as after {@link resetLeaf}).
	 */
	#tailScan(durable: DurableFrontier): { take: (text: string) => boolean; end: () => ForeignEntries | undefined } {
		const foreign: SessionEntry[] = [];
		const foreignIds = new Set<string>();
		let shared = durable.confirmed;
		let partial = "";
		return {
			take: text => {
				const records = partial + text;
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
						if (foreign.length > 0 || this.#entries[shared]?.id !== record.id) return false;
						shared++;
						continue;
					}
					const parentId: unknown = record.parentId;
					// A session read from its newest compaction's cut on holds no entry before it: there a parent is one the
					// record's id set may hold. A false positive admits an entry whose parent the file does not hold, which a
					// full read of the file keeps as well, with the same missing parent.
					const parentKnown =
						parentId === null ||
						(typeof parentId === "string" &&
							(this.#index.has(parentId) ||
								foreignIds.has(parentId) ||
								this.#history?.mayHoldId(parentId) === true));
					if (!parentKnown || foreignIds.has(record.id)) return false;
					foreign.push(record);
					foreignIds.add(record.id);
				}
				partial = records.slice(start);
				return true;
			},
			// A record the other writer has not finished would otherwise join the next append's first line.
			end: () => (partial.length > 0 ? undefined : { foreign, at: shared, shared, extendsFrontier: true }),
		};
	}

	/**
	 * Another writer appended to the session file past `durable`, the file now
	 * measuring `storedSize`: a session's previous process does with its exit
	 * marker after this one resumed it, and a clone's original does when it
	 * heals an entry both hold. A bounded header read first proves the file
	 * still names this session. It then reads only the bytes past the frontier.
	 * When they are what {@link #tailScan} takes, keep those entries and extend
	 * the frontier over all of them. Otherwise the caller republishes, and its
	 * conflict recovery keeps them or moves the session off a file that holds
	 * another one.
	 */
	#adoptEntriesAppendedPastFrontier(sessionFile: string, durable: DurableFrontier, storedSize: number): boolean {
		if (this.#storage.defersSyncPublish || !this.#storage.readTextRangeSync || durable.issued !== durable.confirmed)
			return false;
		const expected = this.#expected.at(sessionFile);
		if (!expected) return false;
		const witness = readWitness(this.#storage, sessionFile);
		let headerId: string | undefined;
		try {
			headerId = sessionHeaderIdInPrefix(
				this.#storage.readTextRangeSync(sessionFile, 0, Math.min(SESSION_HEADER_PREFIX_BYTES, durable.issuedSize)),
			);
		} catch {
			return false;
		}
		if (headerId !== this.#sessionId) return false;

		const scan = this.#tailScan(durable);
		let position = durable.issuedSize;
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
			if (!scan.take(chunk)) return false;
			position = end;
		}
		const tail = scan.end();
		if (!tail) return false;
		// The windows were read by path: they extend the file this manager expects only when it is the file read.
		const file = witness.end(storedSize, expected.titleSlot);
		if (file.origin !== "read" || file.identity !== expected.identity) return false;
		resolveBlobRefsInEntriesSync(tail.foreign, this.#blobs);
		const held = this.#heldRevision;
		this.#adoptForeignEntries(tail, file, () => held);
		return this.#durable !== undefined;
	}

	/**
	 * A synchronous full rewrite of `#sessionFile` met bytes this manager did
	 * not write: usually a writer without the ownership lease (an older omp,
	 * an external tool) appending to the file this process owns. Overwriting
	 * would erase those entries and retrying blindly can never succeed, so read
	 * the file back, keep its new entries, and retry against the file just read
	 * ({@link readWitness}). File storage, and a storage with `readTextRangeSync`,
	 * read the file in bounded windows parsed as they arrive, so the transcript is
	 * not held whole; a storage with only `readTextSync` gives its whole text at
	 * once (see `transcriptByteChunksSync`). A deleted file is recreated; a file
	 * that no longer reads as this session is left untouched and the session
	 * moves to a sibling. A read that another writer's full write changed between
	 * two windows (`SessionReadConflictError`, see {@link checkedTextRangeWindows})
	 * is read again from the start. A read that fails shows nothing of the file
	 * ({@link showsNoSessionFile}): it is thrown, and moves nothing.
	 *
	 * Every whole read counts against the write's `budget`, which the reconcile
	 * read before a write that owes no content change shares: once a write made
	 * {@link MAX_WRITE_CONFLICT_RECOVERIES} reads, the other writer is still
	 * racing every read-to-publish window, and the session moves to a sibling as
	 * `contested` rather than re-serializing on every write. The rewrite is never
	 * retried without a whole read of one body, since its size check could pass
	 * against the other writer's body and overwrite it. `reconcileAt` is the
	 * wanted revision of a write that owed no content change ({@link #reconciledRevision}).
	 *
	 * Returns the path to retry, or `undefined` to report the conflict as before.
	 */
	#recoverFromWriteConflictSync(error: unknown, budget: RecoveryBudget, reconcileAt?: number): string | undefined {
		const contested = this.#conflictedSessionFile(error);
		// The file's entries before the newest compaction's cut are not loaded, so all of them would read as another
		// writer's: the conflict is reported, and an asynchronous recovery reads them first.
		if (!contested || this.#history) return undefined;
		for (;;) {
			if (budget.spent >= MAX_WRITE_CONFLICT_RECOVERIES) return this.#leaveContestedFile("contested");
			const witness = readWitness(this.#storage, contested);
			const chunks = transcriptByteChunksSync(contested, this.#storage);
			if (!chunks) return undefined;
			this.#countRecoveryRead(budget);
			const scan = this.#foreignEntryScan();
			let titleSlot: boolean;
			try {
				titleSlot = visitEntriesFromChunksSync(chunks, scan.visit, scan.options) !== undefined;
			} catch (readError) {
				if (readError instanceof SessionReadConflictError) continue;
				if (!isEnoent(readError)) {
					if (!showsNoSessionFile(readError)) throw readError;
					return this.#moveOffSessionFile("replaced");
				}
				this.#adoptMissing(witness.end(null, false));
				return contested;
			}
			const file = witness.end(scan.bytes(), titleSlot);
			const found = scan.found();
			if (!found) return this.#moveOffSessionFile("replaced");
			resolveBlobRefsInEntriesSync(found.foreign, this.#blobs);
			this.#adoptForeignEntries(found, file, this.#reconciledRevision(file, reconcileAt));
			return contested;
		}
	}

	/** Count one whole read of a write-conflict recovery against the write's `budget`. */
	#countRecoveryRead(budget: RecoveryBudget): void {
		budget.spent++;
		SessionManager.historyFallbacks[WRITE_CONFLICT_READ] =
			(SessionManager.historyFallbacks[WRITE_CONFLICT_READ] ?? 0) + 1;
	}

	/** A recovery read found no file at the session path (`file`): the retry recreates it, from no known prefix. */
	#adoptMissing(file: ExpectedFile): void {
		this.#adoptMeasured(file, undefined);
		this.#oversizedLines = new Set();
		this.#durable = undefined;
	}

	/**
	 * What a recovery read of `file` that extended the frontier proves the file carries: `reconcileAt`, the wanted
	 * revision of a write that owed no content change when it began, while nothing has been owed since and the file
	 * starts with a title slot as this manager's bodies do. Anything else carries no revision this manager knows, so
	 * its next write republishes.
	 */
	#reconciledRevision(file: ExpectedFile, reconcileAt: number | undefined): (extended: boolean) => number | undefined {
		return extended =>
			extended && file.origin === "read" && file.titleSlot && reconcileAt === this.#wantedRevision
				? reconcileAt
				: undefined;
	}

	/**
	 * Asynchronous {@link #recoverFromWriteConflictSync}, under the same `budget`: it reads the file back
	 * ({@link #readSessionFileBack}). For a write this manager queued (`queued`, see {@link #recoverQueuedConflict}), a
	 * conflict on a file this manager moved off retries at the sibling it writes now, and one on a file a restore
	 * brought it back to is recovered there. A switch waits for a recovery the drain started before it reads the
	 * session it leaves ({@link #setSessionFile}), and records a move off one makes while it loads
	 * ({@link #activeSwitch}). `moving` recovers a move's refused copy of the source ({@link #conflictedSessionFile}):
	 * where the recovery would move to a sibling, the move is refused instead ({@link #leaveContestedFile}).
	 */
	async #recoverFromWriteConflict(
		error: unknown,
		budget: RecoveryBudget,
		queued = false,
		moving = false,
		reconcileAt?: number,
	): Promise<string | undefined> {
		if (
			queued &&
			error instanceof SessionWriteConflictError &&
			this.#sessionFile &&
			path.resolve(this.#sessionFile) !== path.resolve(error.path) &&
			this.#movedOffFrom.has(path.resolve(error.path))
		) {
			return this.#sessionFile;
		}
		const contested = this.#conflictedSessionFile(error, queued, moving);
		if (!contested) return undefined;
		// Every path from here retries or moves off: the conflict is this recovery's, not a failure.
		if (error instanceof Error) this.#takenOverConflicts.add(error);
		if (budget.spent >= MAX_WRITE_CONFLICT_RECOVERIES) {
			if (this.#history) {
				await this.loadHistory();
				if (this.#sessionFile !== contested) return this.#sessionFile;
			}
			return this.#leaveContestedFile("contested", moving);
		}
		return this.#readSessionFileBack(contested, budget, moving, reconcileAt);
	}

	/**
	 * Read `contested`, the session file, whole through the storage's chunk stream, and take what it holds: this
	 * manager's entries there as stored, another writer's kept beside them ({@link #adoptForeignEntries}), and its size
	 * as the one the next write states. On a backend that defers publishes it first lets this manager's own queued
	 * writes to the file settle and reloads the store's index, so what it reads is the store's, never a write of this
	 * manager still in flight. Returns the path to write, or `undefined` for a session that stops.
	 *
	 * Only what the read shows moves the session: a file of another session, or no session file at all
	 * ({@link showsNoSessionFile}). A read that fails, on a store that is away above all, rejects with its error and
	 * changes nothing, so an {@link #unreadFile} stays unread.
	 *
	 * A read that another writer's full write or delete cut off
	 * (`SessionReadConflictError`: SQL storage's chunked read) is read again
	 * from the start, within the budget; past it the other writer is still
	 * rewriting the file, and the session moves to a sibling as `contested`.
	 * The file still holds this session, so it is never taken for a `replaced`
	 * one, and the publish is never retried without a whole read: its size
	 * check could pass against the other writer's body of the same size and
	 * overwrite it. Every move off here comes after the entries before the
	 * newest compaction's cut of a session read from it on are read: the
	 * sibling is published whole.
	 */
	async #readSessionFileBack(
		contested: string,
		budget: RecoveryBudget,
		moving = false,
		reconcileAt?: number,
	): Promise<string | undefined> {
		if (this.#storage.defersSyncPublish) {
			await this.#storage.confirmWrites?.(contested).catch(() => undefined);
			await this.#storage.refresh?.({ paths: [contested] });
			if (this.#sessionFile !== contested) return this.#sessionFile;
		}
		// The scan tells this manager's entries from another writer's: the ones before the newest compaction's cut
		// are read first, or all of them would read as the other writer's.
		if (this.#history && !this.#appendsOnly()) await this.loadHistory();
		const epoch = this.#diskEpoch;
		let scan = this.#foreignEntryScan();
		let witness = readWitness(this.#storage, contested);
		let titleSlot: boolean;
		for (;;) {
			this.#countRecoveryRead(budget);
			try {
				titleSlot =
					(await visitEntriesFromFileStream(contested, scan.visit, {
						...scan.options,
						storage: this.#storage,
						throwIfMissing: true,
					})) !== undefined;
				break;
			} catch (readError) {
				// A synchronous rewrite during the read already recovered; retry against its result.
				if (this.#diskEpoch !== epoch || this.#sessionFile !== contested) return this.#sessionFile;
				if (readError instanceof SessionReadConflictError) {
					if (budget.spent >= MAX_WRITE_CONFLICT_RECOVERIES) return this.#leaveContestedFile("contested", moving);
					// One scan serves one read: what the cut-off read found says nothing about the next.
					scan = this.#foreignEntryScan();
					witness = readWitness(this.#storage, contested);
					continue;
				}
				if (!isEnoent(readError)) {
					if (!showsNoSessionFile(readError)) throw readError;
					return this.#leaveContestedFile("replaced", moving);
				}
				this.#fileRead();
				this.#adoptMissing(witness.end(null, false));
				return contested;
			}
		}
		const file = witness.end(scan.bytes(), titleSlot);
		if (this.#diskEpoch !== epoch || this.#sessionFile !== contested) return this.#sessionFile;
		const found = scan.found();
		if (!found) return this.#leaveContestedFile("replaced", moving);
		// This manager never knew a file there, and the one it finds holds none of its entries: another writer's under
		// the same id, not a first write of its own that lost its answer.
		if (found.shared === 0 && found.foreign.length > 0 && (this.#expected.at(contested)?.size ?? null) === null)
			throw new SessionWriteConflictError(contested, null, scan.bytes());
		const frontier = this.#durable;
		const confirmed = frontier?.confirmed;
		await resolveBlobRefsInEntries(found.foreign, this.#blobs);
		if (this.#diskEpoch !== epoch || this.#sessionFile !== contested) return this.#sessionFile;
		// An append during the await may have moved the frontier past what was read.
		const extendsFrontier =
			found.extendsFrontier &&
			frontier !== undefined &&
			this.#durable === frontier &&
			frontier.confirmed === confirmed &&
			frontier.issued === confirmed;
		this.#fileRead();
		this.#adoptForeignEntries({ ...found, extendsFrontier }, file, this.#reconciledRevision(file, reconcileAt));
		return contested;
	}

	/**
	 * Leave `#sessionFile` to the writer a write-conflict recovery met: move to a sibling ({@link #moveOffSessionFile}),
	 * or, for a move's refused copy of the source (`moving`), refuse the move, which leaves both paths as they were
	 * and the session at the source, whose next write recovers as any write does. A copy that may replace nothing
	 * stored ({@link #keepsStored}) stays at a file that is only written too often to read: the sibling would get its
	 * whole transcript as it was handed over. It keeps its entries, as after a read that failed.
	 */
	#leaveContestedFile(reason: "replaced" | "contested", moving = false): string | undefined {
		if (moving) {
			throw new SessionMoveRefusedError(
				`Cannot move session "${this.#sessionFile}": another writer changed the file during the move. Nothing was moved.`,
			);
		}
		if (reason === "contested" && this.#sessionFile && this.#keepsStored())
			throw new SessionWriteConflictError(this.#sessionFile, this.#durable?.confirmedSize ?? null, null);
		return this.#moveOffSessionFile(reason);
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
	 * process instead. Without this the store's journal and this session
	 * diverge: the next publish, checked against a realigned size, would erase
	 * the other writer's entries or write this session over another one, and
	 * a publish checked against the refused size is refused again, every time.
	 * While the recovery runs no other write states a size (see
	 * {@link #rewriteAtomically} and {@link #appendToCurrentSessionFile}).
	 */
	#recoverQueuedConflict(
		error: unknown,
		sessionFile: string,
		baseline: LockWait | undefined,
		issuer?: LockWait,
	): boolean {
		if (!this.#recoversQueuedConflicts() || !(error instanceof SessionWriteConflictError)) return false;
		if (sessionFile !== this.#sessionFile || !this.#conflictedSessionFile(error, true)) return false;
		this.#takenOverConflicts.add(error);
		if (!this.#appendsOnly()) this.#oweRewrite();
		this.#unreadFile = sessionFile;
		this.#unansweredRewrite = undefined;
		if (this.#queuedConflictRecovery) return true;
		// Queued recoveries in a row, with no confirmation between them, share one bound with the rewrites they start.
		const budget: RecoveryBudget = { spent: this.#queuedConflictRecoveries++ };
		const generation = this.#switchGeneration;
		const wait = issuer ?? (this.#lockWait?.send.state === "inFlight" ? this.#lockWait : undefined);
		const recovery: Promise<void> = this.#recoverFromWriteConflict(error, budget, true)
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
					this.#noteDiskFailure(error, wait);
					return;
				}
				if (this.#appendsOnly()) {
					// A close appends what is missing once this recovery ended.
					if (!this.#released && !this.#expiredSince(baseline)) await this.#appendToCurrentSessionFile(true);
					return;
				}
				this.#oweRewrite();
				if (this.#released) {
					this.#closeOwesPublish = true;
					return;
				}
				// Awaited, so a flush that waits for this recovery sees the transcript durable.
				if (this.#expiredSince(baseline)) return;
				await this.#rewriteAtomically(baseline, true, undefined, budget);
			})
			.catch((err: unknown) => {
				if (err !== this.#expiredSince(baseline)?.error) this.#noteDiskFailure(err, wait);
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
	#moveOffSessionFile(
		reason: SessionPersistenceNotice["reason"],
		detail: { holder?: SessionClaimHolder; why?: string } = {},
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
		// The sibling is a fork of the journal left behind.
		this.#journal = { copiedFrom: this.#journal };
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
		this.#moveOffOwed = undefined;
		// A switch loading its new file leaves this sibling, not the session moved off (see #activeSwitch).
		if (this.#activeSwitch) this.#activeSwitch.left = { id: this.#sessionId, file: to };
		this.#adoptAbsent(to);
		this.#oversizedLines = new Set();
		this.#durable = undefined;
		this.#noteUnsaved(false);
		this.#artifactManager = null;
		this.#artifactManagerSessionFile = null;
		// The unpublished boundary follows its sibling until that sibling's first publication is confirmed.
		this.#pendingArtifactCopy = { sessionFile: to, done: copySessionArtifacts(from, to, this.#storage) };
		sessionMoveOffs.set(path.resolve(from), { to: path.resolve(to), copied: this.#pendingArtifactCopy.done });
		this.#movedOffFrom.add(path.resolve(from));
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
			if (err instanceof Error && this.#handledLockWaits.has(err)) return;
			throw err;
		}
	}

	#latchIndeterminate(operationError: Error, recoveryErrors: readonly Error[]): SessionPersistenceIndeterminateError {
		const error = new SessionPersistenceIndeterminateError(operationError, recoveryErrors);
		this.#diskFailure = error;
		// The frontier stays: a repair body that landed unverified starts with
		// the same entries, and any other change to the file's size makes the
		// next append republish instead.
		forgetExternalizedImages(this.#blobs);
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

	#materializeReservedNotification(): void {
		const reserved = this.#reservedOrdinaryNotification;
		if (!reserved) return;
		this.#reservedOrdinaryNotification = undefined;
		if (this.#index.get(reserved.id) === reserved)
			this.#pendingDurabilityNotifications.push({ entry: reserved, requiresDurability: false, delivered: false });
	}

	#queueDurabilityNotifications(entries: readonly SessionEntry[]): void {
		if (entries.length === 0) return;
		this.#materializeReservedNotification();
		for (const entry of entries)
			this.#pendingDurabilityNotifications.push({ entry, requiresDurability: true, delivered: false });
	}

	#notifyDurableEntries(entries?: readonly SessionEntry[]): void {
		if (entries) this.#queueDurabilityNotifications(entries);
		this.#flushPendingDurabilityNotifications();
	}

	#flushPendingDurabilityNotifications(): void {
		if (
			this.#pendingDurabilityNotifications.length === 0 ||
			this.#atomicEntryBatch ||
			this.#deliveringDurabilityNotifications
		)
			return;
		this.#deliveringDurabilityNotifications = true;
		try {
			this.#drainEntryNotifications();
		} finally {
			this.#deliveringDurabilityNotifications = false;
		}
	}

	#drainEntryNotifications(): void {
		while (this.#pendingDurabilityNotifications.length > 0) {
			const generation = this.#entriesGeneration;
			const durable = this.#durable;
			const epoch = this.#diskEpoch;
			const retainedEntries = new Set<SessionEntry>();
			if (!this.#entriesStored()) {
				for (const notification of this.#pendingDurabilityNotifications)
					if (notification.requiresDurability) retainedEntries.add(notification.entry);
				if (durable?.generation === generation) {
					for (let index = 0; index < durable.confirmed && retainedEntries.size > 0; index++)
						retainedEntries.delete(this.#entries[index]!);
				}
			}
			const selected: DeferredEntryNotification[] = [];
			this.#pendingDurabilityNotifications = this.#pendingDurabilityNotifications.filter(notification => {
				const { entry } = notification;
				if (notification.delivered || this.#index.get(entry.id) !== entry) return false;
				if (!notification.requiresDurability || (!this.#atomicEntryBatch && !retainedEntries.has(entry)))
					selected.push(notification);
				return true;
			});
			if (selected.length === 0) return;
			for (const notification of selected) {
				if (generation !== this.#entriesGeneration || durable !== this.#durable || epoch !== this.#diskEpoch) break;
				const { entry } = notification;
				if (notification.delivered || this.#index.get(entry.id) !== entry) continue;
				notification.delivered = true;
				this.#invokeEntryAppended(entry);
			}
			this.#pendingDurabilityNotifications = this.#pendingDurabilityNotifications.filter(
				notification => !notification.delivered,
			);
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
		this.#oweRewrite();
		this.#atomicRewriteFenceEpoch = epoch;
		if (!this.#diskFailure) this.#diskFailure = operationError;
		const repair = Promise.withResolvers<void>();
		this.#authoritativeRepair = repair.promise;
		this.#atomicRewriteFenceSettled = repair.promise;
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
		budget: RecoveryBudget = { spent: 0 },
	): Promise<void> {
		if (this.#history && !this.#appendsOnly()) await this.loadHistory();
		// A subagent transcript whose parent's lease it cannot hold publishes under the parent's sibling.
		if (sessionFile === this.#sessionFile && this.#holdForParentMove()) {
			throw new SessionLeaseLostError(sessionFile, this.#leaseId());
		}
		let target = sessionFile;
		if (this.#appendsOnly()) {
			const read = await this.#readSessionFileBack(sessionFile, budget);
			if (!read) throw operationError;
			if (this.#appendsOnly()) {
				this.#healMissingEntries(true);
				await this.#closeWriterHandle();
				await this.#storage.drain(sessionFile);
				await Promise.all(this.#pendingAppendConfirmations);
				if (!this.#hasUnsavedEntries()) return;
				if (budget.spent >= MAX_WRITE_CONFLICT_RECOVERIES) throw operationError;
				// The host wrote during the read, so the read no longer says what the file lacks.
				return this.#publishAuthoritativeBody(sessionFile, operationError, commitGuard, budget);
			}
			target = read;
		}
		// The fence refuses before a move changes the id and the file.
		this.#assertHistoryLoaded("write the session file whole");
		if (sessionFile === this.#sessionFile && this.#sessionOwnedElsewhere()) {
			const sibling = this.#moveOffSessionFile("open-elsewhere");
			// A session that stops instead publishes nothing more, at its old path least of all.
			if (!sibling) throw new SessionLeaseLostError(sessionFile, this.#leaseId());
			target = sibling;
		}
		if (this.#unreadFile === target && !(await this.#settleUnreadFile())) {
			const read = await this.#readSessionFileBack(target, budget);
			if (!read) throw operationError;
			target = read;
		}
		const writeToken = this.#beginWholeWrite();
		let published = false;
		let refusal: unknown;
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
			const epoch = this.#diskEpoch;
			const write = this.#wholeWriteOptions(target, body);
			let file: ExpectedFile | undefined;
			try {
				const options = { ...write.options, commitGuard: guard };
				await (this.#storage.writeLinesAtomic
					? this.#storage.writeLinesAtomic(target, body.lines, options)
					: this.#storage.writeTextAtomic(target, Array.from(body.lines).join(""), options));
			} catch (error) {
				refusal = error;
				// Another holder took the session over: publish in the sibling the loss
				// moved this session to, or move it there now (see #onSessionClaimLost).
				// A session that stops instead publishes nothing more.
				if (error instanceof SessionLeaseLostError && this.#followParentMove()) throw error;
				if (error instanceof SessionLeaseLostError && isSessionExclusive()) {
					this.#moveOffSessionFile("open-elsewhere", { why: "another omp process took its lease over" });
					throw error;
				}
				if (error instanceof SessionLeaseLostError && budget.spent < MAX_WRITE_CONFLICT_RECOVERIES) {
					const sibling =
						this.#sessionFile && this.#sessionFile !== target
							? this.#sessionFile
							: this.#moveOffSessionFile("open-elsewhere");
					if (!sibling) throw error;
					budget.spent++;
					this.#settleWholeWrite(writeToken, false);
					return this.#publishAuthoritativeBody(sibling, operationError, commitGuard, budget);
				}
				const retryPath = await this.#recoverFromWriteConflict(error, budget);
				if (retryPath) {
					this.#settleWholeWrite(writeToken, false);
					return this.#publishAuthoritativeBody(retryPath, operationError, commitGuard, budget);
				}
				const recoveryErrors = [toError(error)];
				try {
					await this.#storage.drain(target);
				} catch (drainFailure) {
					recoveryErrors.push(toError(drainFailure));
				}
				try {
					file = await this.#readBackBody(
						target,
						body,
						this.#revisionOf(body, target),
						() => this.#diskEpoch === epoch,
						error,
					);
					// A write of this manager's that ran meanwhile supersedes the repair, which its caller reports.
					if (this.#diskEpoch !== epoch) return;
					if (!file) {
						recoveryErrors.push(new Error("Authoritative session repair did not match durable storage."));
						throw this.#latchIndeterminate(operationError, recoveryErrors);
					}
				} catch (readFailure) {
					this.#noteUnanswered(target, error, { body, token: writeToken, sentAt: write.sentAt() });
					if (readFailure instanceof SessionPersistenceIndeterminateError) throw readFailure;
					recoveryErrors.push(toError(readFailure));
					throw this.#latchIndeterminate(operationError, recoveryErrors);
				}
			}
			if (refused) return;
			this.#recordPublish(body, target, writeToken, write.landed(file));
			if (target === this.#sessionFile) {
				if (this.#released) this.#materializeOwnFreshBreadcrumb();
				else this.#materializeBreadcrumb();
			}
			published = true;
		} finally {
			this.#settleWholeWrite(writeToken, published, refusal);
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
			// On a store that names its files, read under the writer's publish lock: the frontier check before it cannot
			// see a file renamed over the path between that check and the append.
			expected: namesFiles(this.#storage) ? () => this.#expected.at(writerFile) : undefined,
			// The file the append left, measured under that lock: what it held, and the appended bytes.
			onAppended: this.#expected.receiver(next => {
				this.#adopt(next, "own", this.#heldRevision);
			}),
			onError: err => {
				if (err instanceof SessionWriteConflictError) return;
				// Before the failure's observers hear of it: an entry one of them appends must not state the old size.
				this.#noteUnanswered(writerFile, err);
				this.#noteDiskFailure(err);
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
			wanted: this.#wantedRevision,
			settled: false,
		};
		this.#ownActiveWholeTokens.add(token);
		return token;
	}

	/**
	 * Settle a whole write. One that `refusal` kept from landing leaves its changes owed: now after a lock wait past its
	 * bound, else as {@link #keptFromStorage} says ({@link #owedChange}).
	 */
	#settleWholeWrite(token: WholeWriteToken, succeeded: boolean, refusal?: unknown): void {
		if (token.settled) return;
		token.settled = true;
		this.#ownActiveWholeTokens.delete(token);
		if (!succeeded && isSessionStoreLockWait(refusal)) {
			if (token.wanted > this.#refusedRevision) this.#refusedRevision = token.wanted;
		} else if (!succeeded) this.#keptFromStorage(token.wanted, refusal);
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
							? !this.#sameLineUnder(patch, written, mask)
							: !this.#recordedHere.has(patch) || this.#index.get(patch.id) !== patch
					) {
						return this.#omitMaskedRecord("written-entry-epoch", compactionId);
					}
				}
			}
			const written = this.#lineMaskEpochs.get(entry);
			if (written !== undefined) {
				return (
					!this.#sameLineUnder(entry, written, mask) && this.#omitMaskedRecord("written-entry-epoch", compactionId)
				);
			}
			// The write checks this entry and the compaction at the same monotonically increasing epoch.
			if (this.#recordedHere.has(entry)) return false;
		} else if (this.#journalProvenanceInvalid()) {
			return this.#omitRestoredProvenance(compactionId);
		}
		return this.#maskChangesEntry(entry, mask) && this.#omitMaskedRecord("stored-entry-changed", compactionId);
	}

	/**
	 * Whether a full rewrite proves a record unchanged under `mask`: its
	 * rule identity is the snapshot's; the base-state check finds no held literal in its decoded states; and this walk's own masking
	 * pass gave back every entry before its cut (at `cut` in the file) as the same object, or, for a record this manager
	 * built from live entries, with the line it wrote for each entry it wrote. That covers every carried
	 * copy whose entry the session holds, since a record copies only entries before its cut and the rewrite copies each
	 * such copy again from its entry ({@link refreshedResumeRecord}); a copy of an entry the session does not hold is
	 * written as stored, so it gets the entry-identity check's persistence projection of its own.
	 */
	#rewriteProvesRecord(
		record: ResumeRecord,
		cut: number,
		mask: SessionStoreMask,
		layout: SessionLineLayout,
		builtHere: boolean,
	): boolean {
		const pass = layout.maskPass;
		if (!pass || cut === -1 || record.storeMaskRules !== mask.ruleIdentity) return false;
		if ((builtHere ? pass.storedSame : pass.same) < cut) return false;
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

	/**
	 * `entry` as its line holds it, without a compaction's resume record, and what a mask makes of it: the same object
	 * where the mask changes nothing.
	 */
	#storeProjection(entry: SessionEntry): { source: FileEntry; under: (mask: SessionStoreMask | null) => FileEntry } {
		const cold = coldEntryForPersistence(entry);
		let source: FileEntry = cold ?? entry;
		if (source.type === "compaction" && Object.hasOwn(source, "resume")) {
			const { resume: _resume, ...withoutRecord } = source;
			source = withoutRecord;
		}
		const form = cold === undefined ? "live" : "record";
		return {
			source,
			under: mask =>
				isEntryPatchRecord(source)
					? maskEntryPatchRecord(source, this.#index, mask, form)
					: maskSessionEntry(source, mask, form),
		};
	}

	/** The entry-identity persistence projection, shared with the first check of a loaded patch target. */
	#maskChangesEntry(entry: SessionEntry, mask: SessionStoreMask | null): boolean {
		if (mask === null || mask.empty) return false;
		const { source, under } = this.#storeProjection(entry);
		return under(mask) !== source;
	}

	#lineMask(mask: SessionStoreMask | null): LineMask {
		return { epoch: storeMaskEpoch(mask), cwd: this.#cwd, mask };
	}

	/**
	 * Whether `mask` makes the line of `entry` that the mask it was written under makes, both from what the entry holds
	 * now: a prune, an elision or a patch changes an entry in place, so its stored line can no longer be compared, and a
	 * load applies the same change to that line. False in doubt: another rule set, another working directory, a mask
	 * that throws. An entry that passes is moved to `mask`, so it is compared once for each change of the mask and names
	 * no older one. Where `mask` changes nothing in the entry, which `unmasked` says is known, and holds all of the older
	 * mask, that one changed nothing either: a rewrite of a long session asks this for almost every entry.
	 */
	#sameLineUnder(
		entry: SessionEntry,
		written: LineMaskProvenance,
		mask: SessionStoreMask | null,
		unmasked = false,
	): boolean {
		const present = this.#lineMask(mask);
		if (written.epoch === present.epoch) return true;
		if (mask === null || written.mask === null) return false;
		if (written.cwd !== present.cwd || written.mask.ruleIdentity !== mask.ruleIdentity) return false;
		try {
			const holdsAll = mask.holdsAllOf(written.mask);
			if (!unmasked || !holdsAll) {
				const { source, under } = this.#storeProjection(entry);
				const after = under(mask);
				const before = after === source && holdsAll ? source : under(written.mask);
				if (
					before !== after &&
					persistedEntryText(before, this.#blobs) !== persistedEntryText(after, this.#blobs)
				) {
					return false;
				}
			}
		} catch {
			return false;
		}
		this.#lineMaskEpochs.set(entry, { ...written, ...present });
		return true;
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
	 * ({@link #rewriteProvesRecord}); the record is then written at the rewrite's epoch, like every line of it. A record
	 * that sealing its stored ranges at `layout` takes past its size cap is written as a mark that it was left out for it
	 * ({@link cappedResumeRecord}), which the entry then holds too.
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
			layout.masks.set(entry.id, this.#lineMask(mask));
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
						mask !== null &&
						this.#rewriteProvesRecord(source.resume, cut, mask, layout, built !== undefined);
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
			let leftOut: ResumeLeftOut | undefined;
			if (resume) {
				const lineOf = (id: string) =>
					id === source.id && lineStart !== undefined
						? { start: lineStart, bytes: 0 }
						: (layout.lines.get(id) ?? (layout.complete ? undefined : this.#storedLines.get(id)));
				/** The proofs of the stored lines from each of `starts` to `end`: every line between is one this writer holds. */
				const proofs = (end: number, starts: readonly number[]): Map<number, number> => {
					const wanted = new Set(starts);
					const from = Math.min(...starts);
					const before = new Map<number, number>();
					let proof = 0;
					let at = from;
					for (const entry of this.#entries) {
						if (at >= end) break;
						const line = lineOf(entry.id);
						if (line === undefined) {
							if (at !== from) return new Map();
							continue;
						}
						if (line.start + line.bytes <= from) continue;
						const hash = storedLineHash(line);
						if (line.start !== at || hash === undefined) return new Map();
						if (wanted.has(at)) before.set(at, proof);
						proof = addStoredLineTerm(proof, storedLineTerm(line.start, line.bytes, hash));
						at += line.bytes;
					}
					if (at !== end) return new Map();
					return new Map(
						[...before].map(([start, sum]) => [
							start,
							(proof - sum + STORED_LINE_PROOF_MODULUS) % STORED_LINE_PROOF_MODULUS,
						]),
					);
				};
				resume = sealMemoryTranscriptRanges(resume, lineOf, layout.complete, proofs);
				if (resume) resume = sealStoredPromptRanges(resume, lineOf, layout.complete);
				if (resume) {
					try {
						({ record: resume, leftOut } = cappedResumeRecord(resume, {
							sessionId: this.#header.id,
							compactionId: source.id,
							storeMaskRules: mask?.ruleIdentity ?? "off",
							now: Date.now(),
						}));
					} catch (error) {
						// A carry rule that throws leaves the record out unmarked, as it does a build, and the write goes on.
						if (!(error instanceof CarryRuleError)) throw error;
						logger.warn(
							`Compaction written without its resume record: the carry rule of "${error.rule}" threw in its \`${error.part}\``,
							{ rule: error.rule, part: error.part, error: String(error.reason) },
						);
						resume = undefined;
					}
				}
			}
			if (proven && resume) SessionManager.storeMaskRewriteKeptRecords++;
			layout.resumes.set(source.id, resume);
			if (leftOut) layout.leftOut.set(source.id, leftOut);
			const { resume: _previous, ...compaction } = source;
			source = resume ? { ...compaction, resume } : leftOut ? { ...compaction, resumeLeftOut: leftOut } : compaction;
		}
		const form = record === undefined ? "live" : "record";
		const masked = isEntryPatchRecord(source)
			? maskEntryPatchRecord(source, this.#index, mask, form)
			: maskSessionEntry(source, mask, form);
		const pass = layout?.maskPass;
		if (pass) {
			if (masked === source && pass.same === pass.walked) pass.same++;
			if (pass.storedSame === pass.walked) {
				// A line that this mask leaves as it is can still have been written masked, under another project's mask.
				const written = this.#lineMaskEpochs.get(entry);
				const sameLine =
					written !== undefined && entry.type !== "session"
						? // A patch record is rewritten without its patches, so its new line says nothing of the old one.
							this.#sameLineUnder(entry, written, mask, masked === source && !isEntryPatchRecord(source))
						: masked === source || this.#recordedHere.has(entry);
				if (sameLine) pass.storedSame++;
			}
			pass.walked++;
		}
		return `${persistedEntryText(masked, this.#blobs)}\n`;
	}

	/**
	 * Record that `target` now holds `body`, in `file`: the file its write left, or one a read found holding it, which
	 * was adopted. Whether nothing of this manager's was written since is the caller's to decide (an acknowledgement's
	 * `landed`, a read-back's `current`), and nothing is recorded without `file`; this checks only the body and the
	 * path. A path this manager no longer writes ({@link #holdsPath}) records nothing: the session moved off it (a lost
	 * lease moves it to a sibling), and a body there describes nothing of the file it writes now, its durable frontier
	 * least of all. Only a body serialized from the live entry array, at the session file, moves the durable frontier;
	 * one that also carries every later change settles pending content and a latched failure.
	 */
	#recordPublish(
		body: SessionFileBody,
		target: string,
		writeToken: WholeWriteToken,
		file: ExpectedFile | undefined,
		wait?: LockWait,
	): void {
		if (!file) return;
		const { stamp, bytes } = body;
		const atSessionFile = target === this.#sessionFile;
		SessionManager.#storeAccepted(this.#storage, this);
		if (!this.#holdsPath(target)) return;
		this.#oversizedLines = new Set(body.oversizedLines);
		if (!atSessionFile || stamp.generation !== this.#entriesGeneration) {
			if (atSessionFile) {
				for (const entry of this.#entries) {
					const previous = this.#lineMaskEpochs.get(entry);
					const published = stamp.layout.masks.get(entry.id);
					if (previous !== undefined && published !== undefined && previous.epoch !== published.epoch) {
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
		this.#noteEntriesChanged("a whole write of the session landed");
		for (let index = 0; index < stamp.entryCount; index++) {
			const entry = this.#entries[index]!;
			const line = this.#storedLines.get(entry.id);
			if (line) rememberStoredSessionLine(entry, line);
			const written = stamp.layout.masks.get(entry.id);
			if (written !== undefined && refreshProvenance) {
				this.#lineMaskEpochs.set(entry, { ...written, wholeRevision: refreshedRev });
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
					holdResumeRecord(entry, resume);
					if (refreshProvenance) {
						const built = this.#recordMaskEpochs.get(entry);
						if (built !== undefined) {
							this.#recordMaskEpochs.set(entry, { epoch: built.epoch, wholeRevision: refreshedRev });
						}
					}
				} else {
					delete entry.resume;
					this.#recordMaskEpochs.delete(entry);
					const leftOut = stamp.layout.leftOut.get(entry.id);
					if (leftOut) entry.resumeLeftOut = leftOut;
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
		this.#noteUnsaved(true);
		this.#flushPendingDurabilityNotifications();
		if (
			stamp.entryCount === this.#entries.length &&
			stamp.revision === this.#bodyRevision &&
			stamp.prefix === this.#titleSlotLine() + this.#lineFor(this.#header)
		) {
			this.#clearDiskError();
			if (wait && this.#expiredLockWait === wait && wait.sessionId === this.#sessionId && wait.file === target)
				wait.landedLate = true;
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

	/** Whether a send of the session has something to carry: an entry not handed to storage, or a change owed now. */
	#owesSend(): boolean {
		return this.#hasUnsavedEntries() || this.#owedChange() === "now";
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
	 * {@link #bodyMatchesStorage}, as a whole read ({@link readWitness}): the file read, adopted as carrying `holds`,
	 * when it holds `body` and `current` still answers true once the read ends; `undefined`, adopting nothing, when it
	 * does not. A body read back whole is this manager's whichever write left it, but the file is one a read found,
	 * never one a write of its own returned: a write of its own that landed during the read is newer than it.
	 * `failure` is what the write of `body` threw: nothing is read when storage says that it stored nothing
	 * ({@link SessionStorage.storedNothing}).
	 */
	async #readBackBody(
		target: string,
		body: SessionFileBody,
		holds: number | undefined,
		current: () => boolean,
		failure?: unknown,
	): Promise<ExpectedFile | undefined> {
		if (this.#storage.storedNothing?.(failure)) return undefined;
		const witness = readWitness(this.#storage, target);
		if (!(await this.#bodyMatchesStorage(target, body))) return undefined;
		const file = witness.end(body.bytes, true);
		if (!current()) return undefined;
		this.#adoptMeasured(file, holds);
		return file;
	}

	/**
	 * Confirm a publish the backend only queued. The manager's durability state
	 * (durable size, current-marking) advances only here, never at queue time:
	 * until the store confirms, the record still describes the last confirmed
	 * publish. A rejected publish is realigned with the size the store actually
	 * holds and latched; the durable frontier still describes the last
	 * confirmed body, so the next append extends that body.
	 *
	 * `onConfirm` runs for every confirmation, a superseded publish's too: its
	 * acknowledgement (`landed()` of {@link #wholeWriteOptions}) records nothing
	 * once a later deferred publish, which owns the durability record then
	 * (rvEW), or a restore ran. A deferred rewrite must neither record the
	 * replacement nor mark the manager current before the backend confirms it
	 * (hV-oB): an append racing the
	 * unconfirmed publish would otherwise take the hot path and land a bare
	 * append on a body the backend may still reject, inflating the CAS token
	 * past anything durable. A rewrite racing it queues nothing (see
	 * {@link #unconfirmedPublishPath}); `onConfirm` re-issues the transcript.
	 */
	#confirmDeferredPublish(
		sessionFile: string,
		generation: number,
		baseline: LockWait | undefined,
		onConfirm: () => boolean | undefined,
		onSettle?: (succeeded: boolean, refusal?: unknown) => void,
		issuer?: LockWait,
	): Promise<void> | undefined {
		const confirmed = this.#storage.confirmWrites?.(sessionFile);
		this.#unconfirmedPublishPath = confirmed ? sessionFile : undefined;
		if (!confirmed) {
			onSettle?.(false);
			return undefined;
		}
		return confirmed
			.then(() => {
				// Only the newest deferred publish clears what an unconfirmed publish held back; whether this one records
				// is its acknowledgement's to decide.
				if (generation === this.#deferredPublishGen) {
					this.#unconfirmedPublishPath = undefined;
					this.#queuedConflictRecoveries = 0;
				}
				let refreshed = false;
				try {
					refreshed = onConfirm() === true;
				} finally {
					onSettle?.(refreshed);
				}
			})
			.catch(err => {
				onSettle?.(false, err);
				// The loss already moved this session and republished it, or stopped it (see #onSessionClaimLost),
				// unless the session was sealed (see #noteDiskFailure).
				if (err instanceof SessionLeaseLostError) {
					if (generation === this.#deferredPublishGen) this.#unconfirmedPublishPath = undefined;
					this.#noteDiskFailure(err, issuer);
					return;
				}
				// A publish for a session this manager has since left describes
				// none of the current session's state; it is only reported.
				if (sessionFile === this.#sessionFile) {
					if (generation === this.#deferredPublishGen) this.#unconfirmedPublishPath = undefined;
					// Another writer changed the file: recover as a write-time conflict does.
					if (
						generation === this.#deferredPublishGen &&
						this.#recoverQueuedConflict(err, sessionFile, baseline, issuer)
					)
						return;
					try {
						this.#adoptStored(sessionFile);
					} catch {
						// Backend unreadable: the next write re-establishes what the file holds.
						this.#oweRewrite();
					}
				}
				this.#noteDiskFailure(err, issuer);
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
			masks: new Map(),
			resumes: new Map(),
			leftOut: new Map(),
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
				layout.masks.clear();
				layout.resumes.clear();
				layout.leftOut.clear();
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
					const lineBytes = Buffer.byteLength(line, "utf8");
					layout.lines.set(entry.id, hashedStoredLine(bytes, lineBytes, lineContent(line)));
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
			wanted: this.#wantedRevision,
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
			stamp,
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
	 */
	#rewriteSynchronously(issuer?: LockWait): Promise<void> | undefined {
		const baseline = this.#expiredLockWait;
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
		// Older entries to read, or a file to read back, before anything is written.
		if (
			(this.#history || this.#unreadFile === targetPath || this.#appendsOnly()) &&
			!(isSessionExclusive() && this.#sessionOwnedElsewhere())
		) {
			this.#rewriteWithHistory(baseline, issuer);
			return this.#pendingWholeRewrite;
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
				this.#oweRewrite();
				return;
			}
			// One bound for every whole read this write makes, the reconcile read before it included.
			const budget: RecoveryBudget = { spent: 0 };
			// A write that owes no content change meets another file at the path before it builds a body: the read-back
			// keeps the file when it holds this manager's entries in order and owes nothing against it.
			const reconcileAt =
				targetPath === this.#sessionFile && !this.#rewriteRequired && this.#fileIsCurrent
					? this.#wantedRevision
					: undefined;
			const replaced = reconcileAt !== undefined ? this.#replacedSinceExpected(targetPath) : undefined;
			if (replaced) {
				const retryPath = this.#recoverFromWriteConflictSync(replaced, budget, reconcileAt);
				if (retryPath) targetPath = retryPath;
				const frontier =
					retryPath === this.#sessionFile && !this.#rewriteRequired
						? this.#frontierMatchingSessionFile()
						: undefined;
				if (frontier) {
					// Its lines are another writer's bytes, which no record built on this manager's lines vouches for.
					this.#provenanceInvalid = true;
					const started: Promise<void>[] = [];
					const refused = this.#appendTailPastFrontier(frontier, started, issuer);
					if (refused) this.#noteDiskFailure(refused, issuer);
					return writesSettled(started);
				}
			}
			let writeToken = this.#beginWholeWrite();
			const wait = this.#lockWait;
			let published = false;
			let deferred = false;
			try {
				let body = this.#serializeBody(writeToken);
				// This manager's own atomic publish in flight: the store's index already holds its body.
				const atomicInFlight = this.#atomicRewriteFenceEpoch !== null;
				this.#diskEpoch++;
				this.#diskTail = Promise.resolve();
				this.#closeWriterEventually();
				let write = this.#wholeWriteOptions(targetPath, body);
				for (;;) {
					try {
						if (this.#storage.writeLinesSync) this.#storage.writeLinesSync(targetPath, body.lines, write.options);
						else this.#storage.writeTextSync(targetPath, Array.from(body.lines).join(""), write.options);
						break;
					} catch (err) {
						const retryPath = this.#recoverFromWriteConflictSync(err, budget);
						if (retryPath) {
							targetPath = retryPath;
							this.#settleWholeWrite(writeToken, false);
							if (this.#appendsOnly()) {
								this.#rewriteWithHistory(baseline, issuer);
								return this.#pendingWholeRewrite;
							}
							writeToken = this.#beginWholeWrite();
							body = this.#serializeBody(writeToken);
							write = this.#wholeWriteOptions(targetPath, body);
							continue;
						}
						// A store that publishes later reads nothing synchronously: its recovery reads the
						// stored size again before any write states one, so the refused size is never stated again.
						if (!atomicInFlight && this.#recoverQueuedConflict(err, targetPath, baseline, issuer))
							return this.#queuedConflictRecovery;
						throw err;
					}
				}
				if (this.#storage.defersSyncPublish) {
					// The publish is only queued: nothing is taken as the file until the backend confirms it (hV-oB),
					// so the expected file still describes the last confirmed body. A racing rewrite still carries the
					// last confirmed token, so the store's queue-time size check fail-fasts it instead of queueing a
					// second provisional publish behind the unconfirmed one; a racing append finds the store's size
					// past the durable frontier and takes the same path. The success handler below is the single place
					// the replacement becomes durable state.
					const generation = write.issueDeferred();
					const deferredBody = body;
					const deferredWrite = write;
					const deferredToken = writeToken;
					const deferredTarget = targetPath;
					const settled = this.#confirmDeferredPublish(
						deferredTarget,
						generation,
						baseline,
						() => {
							// The manager switched to another session since: this body
							// says nothing about the current session's file.
							if (deferredTarget !== this.#sessionFile && !this.#sessionFileRelocating) return false;
							const file = deferredWrite.landed();
							// A later deferred publish of this manager's, or a restore, since: that one's confirmation records.
							if (!file) return false;
							this.#recordPublish(deferredBody, deferredTarget, deferredToken, file, wait);
							if (deferredTarget !== this.#sessionFile) return false;
							this.#materializeBreadcrumb();
							// Settle the active write BEFORE any trailing append runs so the trailing append sees activeWholeWrites === 0.
							this.#settleWholeWrite(deferredToken, true);
							if (this.#hasUnsavedEntries()) {
								if (this.#released) this.#closeOwesPublish = true;
								else if (!this.#lockWait && !this.#expiredSince(baseline)) this.#appendToCurrentSessionFile();
							}
							return true;
						},
						(succeeded, refusal) => {
							this.#settleWholeWrite(deferredToken, succeeded, refusal);
							if (refusal)
								this.#noteUnanswered(deferredTarget, refusal, {
									body: deferredBody,
									token: deferredToken,
									sentAt: deferredWrite.sentAt(),
								});
						},
						issuer,
					);
					deferred = true;
					return settled;
				}
				this.#recordPublish(body, targetPath, writeToken, write.landed(), wait);
				published = true;
				// Mid-move writes update the live relocation path; `#sessionFile` is
				// still the pre-repoint source until moveTo repoints it, and the
				// header there still owes the move's cwd.
				if (!this.#sessionFileRelocating || targetPath === this.#sessionFile) this.#materializeBreadcrumb();
			} finally {
				if (!deferred) this.#settleWholeWrite(writeToken, published);
			}
		} catch (err) {
			// The durable frontier still describes the file, so a later append
			// restores whatever this rewrite carried without republishing.
			this.#noteDiskFailure(err, issuer);
		}
		return undefined;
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
	#rewriteWithHistory(baseline: LockWait | undefined, issuer?: LockWait): void {
		// A write that owes no content change now may keep a file another writer left that holds its entries; the
		// rewrite compares what is owed after the history load against this revision.
		const reconcileAt = !this.#rewriteRequired && this.#fileIsCurrent ? this.#wantedRevision : undefined;
		const sessionFile = this.#sessionFile;
		if (sessionFile && !this.#owesMoveOff() && this.#sessionOwnedElsewhere()) {
			this.#moveOffOwed = { file: sessionFile, sessionId: this.#sessionId };
		}
		// Nothing more goes through a writer of a file the session moves off, as the move would close it.
		if (this.#owesMoveOff()) this.#closeWriterEventually();
		this.#queueWholeRewrite(baseline, issuer, this.#owesMoveOff() ? undefined : reconcileAt);
	}

	/** Queue {@link #rewriteAtomically}, or join the one queued. `issuer` is the lock-wait window whose send this is. */
	#queueWholeRewrite(
		baseline: LockWait | undefined,
		issuer?: LockWait,
		reconcileAt?: number,
		sends: "whole" | "append" | "followUp" = "whole",
	): void {
		if (issuer) this.#pendingWholeRewriteWait = issuer;
		if (this.#pendingWholeRewrite) {
			if (sends === "whole" && this.#pendingSends === "append") this.#pendingSends = "whole";
			return;
		}
		this.#pendingSends = sends;
		const rewrite: Promise<void> = (
			this.#unreadFile === undefined && this.#owedChange() !== "afterAppend"
				? this.#rewriteAtomically(baseline, false, reconcileAt)
				: this.#rewriteAfterOutage(baseline, reconcileAt)
		)
			.catch((error: unknown) => {
				if (error !== this.#expiredSince(baseline)?.error)
					this.#noteDiskFailure(error, this.#pendingWholeRewriteWait);
			})
			.finally(() => {
				if (this.#pendingWholeRewrite === rewrite) {
					this.#pendingWholeRewrite = undefined;
					this.#pendingWholeRewriteWait = undefined;
				}
			});
		this.#pendingWholeRewrite = rewrite;
	}

	/**
	 * The queued rewrite of an unread file, or of a change that a store taking no write kept out, after its random wait.
	 * The older entries stay unread and no body goes where less is enough: missing entries, once the row, the header and
	 * the tail settle the file, go as an append; a body whose answer was lost can be the one the row holds; and the slot
	 * takes a title.
	 */
	async #rewriteAfterOutage(baseline: LockWait | undefined, reconcileAt: number | undefined): Promise<void> {
		await this.#spreadReadBack();
		if (this.#released) return;
		const owed = this.#owedChange() !== undefined;
		if (this.#unreadFile !== undefined && !(await this.#settleUnreadFile()))
			return this.#rewriteAtomically(baseline, false, reconcileAt);
		if (this.#pendingSends !== "append") {
			if (this.#owesOnly(this.#titleOwed) && this.#hasTitleSlot) {
				await this.#writeTitleSlot({
					title: this.#sessionName,
					source: this.#titleSource,
					updatedAt: this.#titleUpdatedAt,
				});
			}
			if (!owed || this.#owedChange() !== undefined) return this.#rewriteAtomically(baseline, false, reconcileAt);
		}
		if (!this.#lockWait && !this.#expiredSince(baseline)) this.#appendToCurrentSessionFile();
	}

	/**
	 * A write that landed shows that a store which took none takes them again: send the change it kept out, after the
	 * entries. Once for each change: a body that is refused again goes by a {@link flush} or the next full rewrite.
	 */
	#followAppend(): void {
		if (this.#owedChange() !== "afterAppend" || this.#followedRevision >= this.#wantedRevision) return;
		if (this.#released || this.#closing || this.#pendingWholeRewrite || this.#atomicEntryBatch || this.#lockWait)
			return;
		this.#queueWholeRewrite(this.#expiredLockWait, undefined, undefined, "followUp");
	}

	/**
	 * Ask a store that took no write for the length of the session's row. While the store is away that fails before the
	 * older entries are read and the body is sent.
	 */
	async #askStore(): Promise<void> {
		const file = this.#sessionFile;
		if (!file) return;
		await this.#storage.readStoredStat?.(file).catch((error: unknown) => {
			if (!isEnoent(error)) throw this.#noteDiskFailure(error);
		});
	}

	/** The random wait before a send to a store that was away, when no caller waits for it ({@link READ_BACK_SPREAD_MS}). */
	#spreadReadBack(): Promise<void> | undefined {
		if (this.#waitingCallers > 0) return undefined;
		const { promise, resolve } = Promise.withResolvers<void>();
		const timer = setTimeout(resolve, Math.random() * READ_BACK_SPREAD_MS);
		this.#hastenReadBack = () => {
			clearTimeout(timer);
			resolve();
		};
		return promise;
	}

	/** Run `work`, which a caller waits for, so a read-back it may meet does not wait first. */
	async #waitedFor<T>(work: () => Promise<T>): Promise<T> {
		this.#waitingCallers++;
		this.#hastenReadBack?.();
		try {
			return await work();
		} finally {
			this.#waitingCallers--;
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
	 * conflicts recover the same way, within that recovery's `budget`.
	 * `reconcileAt` marks a rewrite that owed no content change at that wanted
	 * revision, which a file holding this manager's entries reconciles
	 * (`reconciled`) while nothing has been owed since. Any other rewrite starts
	 * only once a recovery in flight has read the stored size again, and on a
	 * store that recovers queued conflicts hands its own refusal to that
	 * recovery and settles with it, rejecting when it did not publish; elsewhere
	 * a rewrite that meets a file changed on a deferring store rejects.
	 */
	async #rewriteAtomically(
		baseline: LockWait | undefined,
		queuedRecovery = false,
		reconcileAt?: number,
		budget: RecoveryBudget = { spent: 0 },
	): Promise<void> {
		if (!this.#persist || !this.#sessionFile) return;
		if (this.#released) return;
		this.#rejectExpiredLockWait(baseline);
		const wanted = this.#wantedRevision;
		const refused = (error: unknown): never => {
			this.#keptFromStorage(wanted, error);
			throw error;
		};
		// Before the older entries: the row, the header and the tail settle most unread files ({@link #unreadFile}).
		if (this.#unreadFile !== undefined && !queuedRecovery) {
			await this.#settleUnreadFile().catch(error => refused(this.#noteDiskFailure(error)));
		} else if (this.#owedChange() === "afterAppend") await this.#askStore().catch(refused);
		if (this.#pendingWholeRewrite && this.#pendingSends === "followUp") this.#followedRevision = this.#wantedRevision;
		// The body is the whole file: the entries before the newest compaction's cut of a session read from it on are
		// read first, or the body's serialization refuses (SessionHistoryNotLoadedError).
		if (this.#history && !this.#appendsOnly()) await this.loadHistory().catch(refused);
		// A publish now would state the size the recovery is reading again.
		if (!queuedRecovery && this.#queuedConflictRecovery) await this.#queuedConflictRecovery;
		this.#rejectExpiredLockWait(baseline);

		const startEpoch = this.#diskEpoch;
		const outcome: FencedRewriteOutcome | "expired" =
			(await this.#scheduleDiskWork(
				async () => {
					if (this.#expiredSince(baseline)) return "expired";
					const rewrite = await this.#runFencedAtomicRewrite(
						startEpoch,
						queuedRecovery,
						reconcileAt,
						budget,
						baseline,
					);
					if (rewrite === "published") this.#materializeBreadcrumb();
					return rewrite;
				},
				{ epoch: startEpoch },
			).catch(refused)) ?? "skipped";
		if (outcome === "expired") this.#rejectExpiredLockWait(baseline);
		switch (outcome) {
			case "published":
			case "reconciled":
				if (!this.#released && !this.#lockWait && !this.#expiredSince(baseline) && this.#hasUnsavedEntries())
					this.#appendToCurrentSessionFile();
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
			await this.#rewriteAtomically(this.#expiredLockWait);
			return true;
		} catch (error) {
			if (isWriterFault(error) || !(isSessionStoreWriteRefusal(error) || isSqlStoreError(error))) throw error;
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
	async #runFencedAtomicRewrite(
		epoch: number,
		queuedRecovery: boolean,
		reconcileAt: number | undefined,
		budget: RecoveryBudget,
		baseline: LockWait | undefined,
	): Promise<FencedRewriteOutcome | "expired"> {
		if (this.#released) return "skipped";
		if (this.#deferRewriteForPendingDrop()) return "skipped";
		this.#atomicRewriteFenceEpoch = epoch;
		const fence = Promise.withResolvers<void>();
		this.#atomicRewriteFenceSettled = fence.promise;
		let reconciling = reconcileAt !== undefined;
		try {
			do {
				this.#atomicRewriteDirty = false;
				await this.#closeWriterHandle();
				// This manager's own publish of the file is still unconfirmed: its confirmation adopts the file (or
				// re-issues, which moves the epoch and supersedes this rewrite below).
				const unconfirmed = this.#unconfirmedPublishPath;
				if (unconfirmed !== undefined && unconfirmed === this.#sessionFile) {
					await this.#storage.confirmWrites?.(unconfirmed).catch(() => undefined);
				}
				if (this.#expiredSince(baseline)) return "expired";
				if (this.#holdForParentMove()) return "skipped";
				const appendsOnly = this.#appendsOnly();
				// The fence refuses before a move off another writer's file changes the id and the file.
				if (!appendsOnly) this.#assertHistoryLoaded("write the session file whole");
				if (this.#sessionOwnedElsewhere() && !this.#moveOffSessionFile("open-elsewhere")) return "skipped";
				const sessionFile = this.#sessionFile;
				if (!sessionFile) return "skipped";
				if (this.#diskEpoch !== epoch) return "skipped";
				const unread = appendsOnly || this.#unreadFile === sessionFile;
				const replaced = reconciling && !unread ? this.#replacedSinceExpected(sessionFile) : undefined;
				reconciling = false;
				if (unread || replaced) {
					const held = this.#entries.length;
					const retryPath = replaced
						? await this.#recoverFromWriteConflict(replaced, budget, queuedRecovery, false, reconcileAt)
						: await this.#readSessionFileBack(
								sessionFile,
								appendsOnly ? budget : { spent: 0 },
								false,
								reconcileAt,
							);
					// Kept only while the file read holds this manager's entries in order and nothing is owed against it,
					// a title or history change made while the rewrite waited included.
					if (retryPath === sessionFile && !this.#rewriteRequired && this.#frontierMatchingSessionFile()) {
						// Another writer's lines, which no record built on this manager's lines vouches for.
						if (replaced || this.#entries.length > held) this.#provenanceInvalid = true;
						return "reconciled";
					}
					if (retryPath) {
						// The host wrote again after each read: the next append or the close reads once more.
						if (this.#appendsOnly() && budget.spent >= MAX_WRITE_CONFLICT_RECOVERIES)
							throw new SessionWriteConflictError(sessionFile, this.#durable?.confirmedSize ?? null, null);
						this.#atomicRewriteDirty = true;
						continue;
					}
				}
				if (this.#expiredSince(baseline)) return "expired";
				const writeToken = this.#beginWholeWrite();
				const wait = this.#lockWait;
				let published = false;
				let refusal: unknown;
				try {
					const body = this.#serializeBody(writeToken);
					const write = this.#wholeWriteOptions(sessionFile, body);
					let file: ExpectedFile | undefined;
					try {
						const options = { ...write.options, commitGuard: () => !this.#released && this.#diskEpoch === epoch };
						await (this.#storage.writeLinesAtomic
							? this.#storage.writeLinesAtomic(sessionFile, body.lines, options)
							: this.#storage.writeTextAtomic(sessionFile, Array.from(body.lines).join(""), options));
					} catch (error) {
						refusal = error;
						// Another holder took the session over: the next pass publishes
						// the whole transcript in the sibling it moves to; a session
						// that stops instead publishes nothing more.
						if (error instanceof SessionLeaseLostError && this.#followParentMove()) throw error;
						if (error instanceof SessionLeaseLostError && isSessionExclusive()) {
							this.#moveOffSessionFile("open-elsewhere", { why: "another omp process took its lease over" });
							throw error;
						}
						if (error instanceof SessionLeaseLostError && budget.spent < MAX_WRITE_CONFLICT_RECOVERIES) {
							budget.spent++;
							this.#atomicRewriteDirty = true;
							continue;
						}
						if (await this.#recoverFromWriteConflict(error, budget, queuedRecovery)) {
							// Publish the whole transcript against what the recovery found on the next pass.
							this.#atomicRewriteDirty = true;
							continue;
						}
						// A store that recovers queued conflicts reads the stored size again in its recovery,
						// which publishes this transcript: a size the store refused published nothing to read back.
						if (!queuedRecovery && this.#recoverQueuedConflict(error, sessionFile, baseline)) return "handedOver";
						const batch = this.#atomicEntryBatch !== undefined;
						// Its row tells later whether it landed ({@link #settleUnreadFile}): the body is not read for it here.
						if (!batch && this.#diskEpoch === epoch) {
							const rewrite = { body, token: writeToken, sentAt: write.sentAt() };
							if (this.#noteUnanswered(sessionFile, error, rewrite)) throw error;
						}
						// A body proven durable despite its failed acknowledgement has published, except while an
						// atomic entry batch is open: the body carries the batch's uncommitted entries, so the
						// batch must still see the failure and roll them back. The file read back carries no wanted
						// revision then, so the rollback's repair replaces that body instead of adopting the staged
						// entries back as another writer's.
						try {
							file = await this.#readBackBody(
								sessionFile,
								body,
								batch ? undefined : this.#revisionOf(body, sessionFile),
								() => this.#diskEpoch === epoch,
								error,
							);
						} catch {
							// Preserve the publish error when durable state cannot be read back.
						}
						// A write of this manager's that ran meanwhile supersedes this one and owns the durability record.
						if (!batch && this.#diskEpoch !== epoch) return "skipped";
						if (!file) throw error;
						if (batch) {
							this.#oversizedLines = new Set(body.oversizedLines);
							this.#durable = undefined;
							throw error;
						}
					}
					file = write.landed(file);
					if (!file) {
						// A write or a restore of this manager's ran since this one was made, so the acknowledgement records
						// nothing; this body may still have landed after that write (a store that committed before it
						// noticed), which only a read of the store tells. The read records only if nothing of this
						// manager's ran from its start to the record.
						const readEpoch = this.#diskEpoch;
						const readGeneration = this.#entriesGeneration;
						try {
							const current = () => this.#nothingWrittenSince(readEpoch, readGeneration);
							const read = await this.#readBackBody(
								sessionFile,
								body,
								this.#revisionOf(body, sessionFile),
								current,
							);
							// Checked again: a write can run between the read's end and the record.
							if (read && current()) {
								this.#recordPublish(body, sessionFile, writeToken, read, wait);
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
					this.#recordPublish(body, sessionFile, writeToken, file, wait);
					published = true;
				} finally {
					this.#settleWholeWrite(writeToken, published, refusal);
				}
				if (this.#atomicRewriteDirty && this.#expiredSince(baseline)) break;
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
			fence.resolve();
		}
	}

	#appendToSessionFile(entry: SessionEntry): void {
		if (this.#released || !this.#persist || !this.#sessionFile) return;
		// The delete of this file is running: the entry stays past the frontier.
		if (this.#pendingDropOfSessionFile()) return;
		if (this.#atomicEntryBatch) {
			this.#atomicRewriteDirty = true;
			return;
		}
		// A lock-wait window's next send carries the entry (see #resendRefusedEntriesLocked), so the window's one send is
		// the only write of the entries in flight.
		if (this.#lockWait) return;

		// Lazy gate: a brand-new session is not written until it has an assistant
		// message (or someone forced creation), so sessions that never produce
		// output never create a file.
		if (!this.#shouldHaveSessionFile()) return;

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
	 * retried by the next append. When `waitForWrite` is set, returns what settles once the write it started has (an
	 * append's confirmation, a deferred publish's, a rewrite), nothing when it started none or already settled.
	 */
	#appendToCurrentSessionFile(waitForWrite = false, issuer?: LockWait): Promise<void> | undefined {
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
		//   publishes later: once that store has prepared the in-flight body
		//   and put it in its index, a synchronous rewrite checked against the
		//   size before it is refused. There the entry waits: it follows the
		//   rewrite as one append once the rewrite lands, and a repair
		//   publishes again with it.
		if (this.#sessionFileRelocating) return this.#rewriteSynchronously(issuer);
		if (this.#atomicRewriteFenceEpoch !== null && this.#atomicRewriteFenceEpoch === this.#diskEpoch) {
			if (this.#storage.defersSyncPublish) {
				if (this.#authoritativeRepair) this.#atomicRewriteDirty = true;
				return undefined;
			}
			this.#atomicRewriteDirty = true;
			return this.#rewriteSynchronously(issuer);
		}
		// The size check and the writer read the store's view of the file: wait for its directory to load.
		if (this.#sessionFile && this.#waitsForScope(this.#sessionFile)) return undefined;
		// The pending rewrite's post-publish call must be able to send entries that raced it.
		if (!this.#pendingWholeRewrite && !this.#queuedConflictRecovery && this.#owedChange() === "now") {
			this.#queueWholeRewrite(this.#expiredLockWait, issuer);
			return this.#pendingWholeRewrite;
		}
		// Not written yet, a structural change, another live owner, or bytes
		// this manager cannot account for (a publish not yet confirmed, another
		// writer, a write that got no answer) → rewrite the whole file, unless a
		// recovery of a refused write is reading the stored size again: a rewrite now
		// would state the refused size, and the recovery's publish carries this entry.
		const durable = this.#frontierMatchingSessionFile();
		if (!durable) {
			if (this.#queuedConflictRecovery) return undefined;
			if (this.#unreadFile !== this.#sessionFile || this.#sessionOwnedElsewhere())
				return this.#rewriteSynchronously(issuer);
			const reconcileAt = !this.#rewriteRequired && this.#fileIsCurrent ? this.#wantedRevision : undefined;
			this.#queueWholeRewrite(this.#expiredLockWait, issuer, reconcileAt, "append");
			return this.#pendingWholeRewrite;
		}
		const started: Promise<void>[] | undefined = waitForWrite ? [] : undefined;
		// A file renamed over the path after the frontier check: the republish reads it back.
		if (this.#appendTailPastFrontier(durable, started, issuer)) {
			const republish = this.#rewriteSynchronously(issuer);
			if (republish) started?.push(republish);
		}
		return started ? writesSettled(started) : undefined;
	}

	/**
	 * The durable frontier when it describes the live entries and the session
	 * file, which no other live process owns, is the file this manager expects
	 * there and measures exactly what it issued: the frontier counts only while
	 * the expected file measures what it confirmed, and not while the file is
	 * unread ({@link #unreadFile}). Entries another writer
	 * appended past it are adopted first when the bytes past it are this
	 * manager's next entries followed only by them, so this manager's entries
	 * follow them instead of a republish writing them first.
	 */
	#frontierMatchingSessionFile(): DurableFrontier | undefined {
		const sessionFile = this.#sessionFile;
		const durable = this.#durable;
		if (!sessionFile || this.#unreadFile === sessionFile) return undefined;
		if (durable?.generation !== this.#entriesGeneration || this.#sessionOwnedElsewhere()) return undefined;
		const expected = this.#expected.at(sessionFile);
		// A store that confirms appends later and reports each append's file as it lands measures the issued bytes.
		if (expected?.size !== durable.confirmedSize && expected?.size !== durable.issuedSize) return undefined;
		let stored: { size: number; identity?: string };
		try {
			stored = storedSizeAndIdentity(this.#storage, sessionFile);
		} catch {
			// Absent or unreadable: nothing on disk is known.
			return undefined;
		}
		// Another file renamed over the path can measure what the frontier issued; the republish reads it back.
		if (stored.identity !== undefined && stored.identity !== expected.identity) return undefined;
		const storedSize = stored.size;
		if (storedSize === durable.issuedSize) return durable;
		if (storedSize < durable.issuedSize || !this.#adoptEntriesAppendedPastFrontier(sessionFile, durable, storedSize))
			return undefined;
		const adopted = this.#durable;
		return adopted?.issuedSize === storedSize ? adopted : undefined;
	}

	/**
	 * Append every entry past `durable`'s issued position to the session file,
	 * which holds exactly what the frontier issued. Never throws; a failure is
	 * latched and the entries stay unsaved. The writer's refusal of a file it
	 * does not expect at the path (another file renamed over it, or none: one
	 * deleted since the frontier check) is returned instead, unlatched, for the
	 * caller to republish or report. What settles each append issued on a
	 * deferring backend goes into `started`.
	 */
	#appendTailPastFrontier(
		durable: DurableFrontier,
		started?: Promise<void>[],
		issuer?: LockWait,
	): SessionWriteConflictError | undefined {
		const start = durable.issued;
		const end = this.#entries.length;
		if (start === end) return undefined;
		try {
			const writer = this.#appendWriter();
			const layout: SessionLineLayout = {
				lines: new Map(),
				masks: new Map(),
				resumes: new Map(),
				leftOut: new Map(),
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
						layout.lines.set(
							entry.id,
							hashedStoredLine(durable.issuedSize + bytes, lineBytes, lineContent(line)),
						);
						if (lineBytes > TRANSCRIPT_READ_CAP) this.#oversizedLines.add(entry.id);
					}
					if (bytes > 0 && bytes + lineBytes > SESSION_TAIL_APPEND_CHUNK_BYTES) break;
					chunk += line;
					bytes += lineBytes;
					line = undefined;
				}
				const settled = this.#appendTailChunk(writer, durable, from, to, chunk, bytes, issuer);
				if (settled) started?.push(settled);
				for (let index = from; index < to; index++) {
					const entry = this.#entries[index]!;
					const observed = layout.lines.get(entry.id)!;
					this.#storedLines.set(entry.id, observed);
					rememberStoredSessionLine(entry, observed);
					this.#lineMaskEpochs.set(entry, {
						...layout.masks.get(entry.id)!,
						wholeRevision: this.#provenanceWholeRevision,
					});
					if (entry.type === "compaction" && layout.resumes.has(entry.id)) {
						const resume = layout.resumes.get(entry.id);
						if (resume) {
							holdResumeRecord(entry, resume);
						} else {
							delete entry.resume;
							const leftOut = layout.leftOut.get(entry.id);
							if (leftOut) entry.resumeLeftOut = leftOut;
						}
						this.#loadRevision++;
					}
				}
				from = to;
			}
		} catch (err) {
			if (err instanceof SessionWriteConflictError) return err;
			this.#noteDiskFailure(err, issuer);
		} finally {
			this.#flushPendingDurabilityNotifications();
		}
		return undefined;
	}

	/**
	 * Append `chunk`, the `bytes` of serialized entries `[start, end)` that
	 * follow the frontier's issued position, and advance the frontier over
	 * them: at once on storage that applies the bytes before returning, on
	 * confirmation on a deferring backend, whose confirmation, settled after
	 * that, is returned. Throws when the writer refuses it.
	 */
	#appendTailChunk(
		writer: SessionStorageWriter,
		durable: DurableFrontier,
		start: number,
		end: number,
		chunk: string,
		bytes: number,
		issuer?: LockWait,
	): Promise<void> | undefined {
		const wait = this.#lockWait;
		const baseline = this.#expiredLockWait;
		// File writers apply the bytes to the OS page cache before returning,
		// so a software crash right after still keeps them.
		if (writer.appendSync && !this.#storage.defersSyncPublish) {
			const before = this.#expected.value;
			writer.appendSync(chunk);
			durable.confirmed = durable.issued = end;
			durable.confirmedSize = durable.issuedSize = durable.issuedSize + bytes;
			this.#adoptAppended(this.#expected.value !== before, durable.confirmedSize);
			if (end === this.#entries.length && !this.#rewriteRequired) this.#clearDiskError();
			SessionManager.#storeAccepted(this.#storage, this);
			this.#noteUnsaved(true);
			this.#followAppend();
			return undefined;
		}
		// A backend that only queues the publish (indexed) confirms later: the
		// issued position lets the next append extend past these entries, and
		// the durable size advances only on confirmation, so a lost publish
		// never leaves the CAS token describing bytes the store never accepted.
		// A writer that reports the file it appended to does so under its lock, as the bytes land, and the report is
		// adopted there; only a store that names no files gets its value at confirmation.
		let reported = false;
		if (writer.appendSync) {
			const before = this.#expected.value;
			writer.appendSync(chunk);
			reported = this.#expected.value !== before;
			if (reported) this.#adoptAppended(true, durable.issuedSize + bytes);
		}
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
				if (!reported) this.#adoptAppended(false, durable.confirmedSize);
				if (durable.confirmed === this.#entries.length && !this.#rewriteRequired) {
					this.#clearDiskError();
					if (
						wait &&
						this.#expiredLockWait === wait &&
						wait.sessionId === this.#sessionId &&
						wait.file === appendedTo
					)
						wait.landedLate = true;
				}
				SessionManager.#storeAccepted(this.#storage, this);
				this.#noteUnsaved(true);
				this.#followAppend();
				this.#flushPendingDurabilityNotifications();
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
				if (this.#recoverQueuedConflict(err, appendedTo, baseline, issuer)) return;
				this.#noteDiskFailure(err, issuer);
			},
		);
		this.#pendingAppendConfirmations.add(settled);
		void settled.finally(() => this.#pendingAppendConfirmations.delete(settled));
		return settled;
	}

	/**
	 * Settle the expected file after an append of this manager's that leaves the session file `size` bytes long. A
	 * writer that `reported` the file it appended to gave it under its lock ({@link #appendWriter}), and it was adopted
	 * there: one that measures other than `size` holds bytes this manager did not write, so it is unknown and the next
	 * write reads it back. With no report (a store that names no files, or a wrapper that drops the report)
	 * {@link ExpectedFileSlot.unreported}.
	 */
	#adoptAppended(reported: boolean, size: number): void {
		const sessionFile = this.#sessionFile;
		if (!sessionFile) return;
		const current = this.#expected.at(sessionFile);
		if (reported) {
			if (current && current.size !== size) this.#adopt(unknownExpectedFile(current), "unknown", this.#heldRevision);
			return;
		}
		const next = this.#expected.unreported(this.#storage, sessionFile, size, current?.titleSlot ?? true);
		this.#adopt(next, next.origin === "unknown" ? "unknown" : "own", this.#heldRevision);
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
			this.#oweTitle();
			return;
		}
		// The file has no slot to take the title in place: only a full rewrite carries it.
		if (!this.#hasTitleSlot) {
			this.#oweRewrite();
			await this.#rewriteAtomically(this.#expiredLockWait);
			return;
		}
		await this.#writeTitleSlot(update);
	}

	/**
	 * Write `update` into the title slot in place on the disk queue, into the file this manager expects only, which
	 * storage checks under its publish lock along with the slot. When that fails, rewrite the whole file as any full
	 * rewrite does ({@link #rewriteAtomically}), once that disk work settled: it waits for a recovery in flight, the
	 * entries recorded meanwhile follow it as one append, and it settles with a recovery it hands its refusal to. A
	 * write that moved the disk epoch meanwhile (a synchronous rewrite, a repair) already published the header, and
	 * with it the title.
	 */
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
				const owed = this.#titleOwed;
				try {
					await this.#storage.updateSessionTitle(
						sessionFile,
						maskTitleUpdate(update, this.storeMask()),
						this.#expected.writeOptions(this.#storage, sessionFile, next => {
							this.#adopt(next, "own", this.#heldRevision);
						}),
					);
					if (this.#owesOnly(owed)) {
						this.#heldRevision = this.#landedRevision = this.#wantedRevision;
						this.#noteUnsaved(true);
						if (this.#entriesStored()) this.#clearDiskError();
					}
					return false;
				} catch (error) {
					// A title that was owed already is counted, and a refused try of it changes nothing.
					if (!this.#owesOnly(owed)) this.#oweTitle();
					if (refusesEveryWrite(error)) this.#keptFromStorage(this.#wantedRevision, error);
					return true;
				}
			},
			{ epoch },
		);
		if (slotFailed && this.#diskEpoch === epoch) await this.#rewriteAtomically(this.#expiredLockWait);
	}

	#notifyEntryAppended(entry: SessionEntry, persistEntry = false): void {
		if (this.#deliveringDurabilityNotifications) {
			this.#materializeReservedNotification();
			this.#pendingDurabilityNotifications.push({ entry, requiresDurability: false, delivered: false });
			if (persistEntry) this.#appendToSessionFile(entry);
			return;
		}
		this.#deliveringDurabilityNotifications = true;
		try {
			if (this.#pendingDurabilityNotifications.length > 0) {
				this.#pendingDurabilityNotifications.push({ entry, requiresDurability: false, delivered: false });
				if (persistEntry) this.#appendToSessionFile(entry);
			} else {
				this.#reservedOrdinaryNotification = entry;
				if (persistEntry) this.#appendToSessionFile(entry);
				const direct = this.#reservedOrdinaryNotification;
				this.#reservedOrdinaryNotification = undefined;
				if (direct === entry && this.#index.get(entry.id) === entry) this.#invokeEntryAppended(entry);
			}
			this.#drainEntryNotifications();
		} finally {
			this.#reservedOrdinaryNotification = undefined;
			this.#deliveringDurabilityNotifications = false;
		}
	}

	#invokeEntryAppended(entry: SessionEntry): void {
		const callback = this.onEntryAppended;
		if (callback) {
			try {
				callback(entry);
			} catch (err) {
				logger.warn("collab entry hook failed", { error: String(err) });
			}
		}
	}

	/**
	 * Start a new session, at `forcedSessionFile` when given, where `found` is the file a read found there, if any:
	 * otherwise nothing is expected at its file, which its first write must find absent.
	 */
	#resetToNewSession(
		options?: NewSessionOptions,
		forcedSessionFile?: string,
		found?: ExpectedFile,
	): string | undefined {
		const previousSessionFile = this.#sessionFile;
		this.#diskTail = Promise.resolve();
		this.#forgetMoveOffs();
		this.#clearDiskError();
		// What the session left behind owes is not the new one's.
		this.#landedRevision = this.#wantedRevision;
		this.#oversizedLines = new Set();
		this.#reconcileSessionDirForFallback();
		if (options?.sessionDir && this.#persist) {
			this.#sessionDir = path.resolve(options.sessionDir);
			this.#storage.ensureDirSync(this.#sessionDir);
		}
		this.#sessionId = options?.sessionId ?? mintSessionId();
		this.#taskSiblingCandidate = undefined;
		this.#sessionName = undefined;
		this.#titleSource = undefined;
		this.#titleUpdatedAt = "";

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
		this.#history = undefined;
		this.#historyLoad = undefined;
		this.#resetJournalProvenance();
		this.#journal = {};
		this.#index.clear();
		this.#resetColdCut(undefined, false);
		this.#loadedMalformedRecords = 0;
		this.#forceFileCreation = false;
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

		if (this.#persist) {
			this.#sessionFile =
				forcedSessionFile ??
				path.join(this.#sessionDir, `${fileSafeTimestamp(timestamp)}_${this.#sessionId}.jsonl`);
			if (found?.path === this.#sessionFile) {
				this.#adoptMeasured(found, undefined);
			} else {
				this.#adoptAbsent(this.#sessionFile);
			}
			this.#holdPath(this.#sessionFile);
			this.#rememberBreadcrumb(this.#cwd, this.#sessionFile, true);
		} else {
			this.#sessionFile = undefined;
		}

		this.#notifySessionFileChanged(previousSessionFile);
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
	}

	/**
	 * Index `#entries` again after they changed as a whole; the cut is computed again at the next context build. The
	 * index of a session read from its newest compaction on is fenced at the cut ({@link #pathFence}).
	 */
	#reindexEntries(): void {
		try {
			this.#index.rebuild(this.#entries, this.#history ? this.#pathFence : undefined);
		} catch (error) {
			this.#recordEscapingHistoryFailure(error);
			throw error;
		}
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
		const failure = error ?? new SessionHistoryNotLoadedError(operation);
		this.#recordHistoryFailure("a read past the history fence", failure);
		throw failure;
	}

	/** {@link #fence} for `operation` while {@link #history} is not loaded. */
	#assertHistoryLoaded(operation: string): void {
		if (this.#history) this.#fence(operation);
	}

	/** The fence every path walk of a session read from its newest compaction on meets at the cut. */
	readonly #pathFence: PathFence = { crossed: () => this.#fence("walk a branch past the newest compaction's cut") };

	/** The guard failures this manager threw, until a turn's end or the close sends those no route delivered. */
	readonly #historyFailures = new HistoryFailureLedger();
	/** Set by {@link close}: a failure thrown after it goes to the sink once its catch has had its turn. */
	#historyFailuresOwnerEnded = false;
	readonly #recordRevokedGuard = (error: HistoryGuardRevokedError): void =>
		this.#recordHistoryFailure("a read on an ended history guard", error);

	#recordHistoryFailure(where: string, error: HistoryGuardFailure): void {
		this.#historyFailures.record(`Session ${this.#sessionId}: ${where}`, error);
		if (this.#historyFailuresOwnerEnded) this.#historyFailures.flushSettled(true);
	}

	/** A {@link SessionHistoryNotLoadedError} for `operation` a read of the stored history throws, recorded first. */
	#historyNotLoaded(operation: string): SessionHistoryNotLoadedError {
		const error = new SessionHistoryNotLoadedError(operation);
		this.#recordHistoryFailure("a read of the stored history", error);
		return error;
	}

	/**
	 * Records `error` when it is a guard failure leaving this manager that code it ran threw (a reducer, the resume
	 * record's build, the entry index), not the manager itself; one already recorded keeps its first label.
	 */
	#recordEscapingHistoryFailure(error: unknown): void {
		if (isHistoryGuardFailure(error))
			this.#recordHistoryFailure("a read the session's reducers or records refused", error);
	}

	/**
	 * A {@link SessionHistoryNotLoadedError} for `operation` that a reader outside this manager meets where the entries
	 * this manager holds cannot answer it (the held branch stops at the cut), recorded as one the manager throws is: one
	 * that nothing answers or delivers reaches the process's sink.
	 */
	heldHistoryNotLoaded(operation: string): SessionHistoryNotLoadedError {
		const error = new SessionHistoryNotLoadedError(operation);
		this.#recordHistoryFailure("a read past the held entries", error);
		return error;
	}

	/**
	 * At the end of a turn: one macrotask from now, sends each guard failure this manager threw so far that no route
	 * delivered to the process's sink ({@link HistoryFailureLedger.flushSettled}), and forgets them.
	 */
	reportUndeliveredHistoryFailures(): void {
		this.#historyFailures.flushSettled();
	}

	/** Sends each guard failure this manager threw that no route delivered to the process's sink now, and forgets all. */
	flushHistoryFailures(): void {
		this.#historyFailures.flush();
	}

	/** Drops `error` from this manager's ledger where it is a guard failure: an extension's catch owns it now. */
	#releaseHistoryFailure(error: unknown): void {
		if (isHistoryGuardFailure(error)) this.#historyFailures.release(error);
	}

	/**
	 * Records `error` again where it is a guard failure that extension code let escape into a core catch (a handler,
	 * a tool, a command, a fallback): the extension view released it as it left this manager, and no extension caught
	 * it. One still recorded keeps its first label.
	 */
	recordExtensionHistoryFailure(error: unknown): void {
		if (isHistoryGuardFailure(error)) this.#recordHistoryFailure("a read an extension did not catch", error);
	}

	/** Members of this manager that only core code calls: the extension view answers none of them. */
	static readonly #coreOnlyMembers: ReadonlySet<PropertyKey> = new Set([
		"flushHistoryFailures",
		"reportUndeliveredHistoryFailures",
		"heldHistoryNotLoaded",
		"recordExtensionHistoryFailure",
		"withMaintenanceHistory",
		"withMaintenanceHistoryAsync",
		"readMaintenanceReducerWindow",
		"readReducerAsync",
		"appendCompactionBuilt",
		"hasLoadedEntry",
	]);

	/** Callback members core calls on the manager that an extension may assign through the view. */
	static readonly #assignableCallbacks: ReadonlySet<PropertyKey> = new Set(["onEntryAppended"]);

	#extensionView: SessionManager | undefined;
	/** Every manager's extension view: a view a member answers reaches the extension as it is. */
	static readonly #views = new WeakSet<SessionManager>();

	/**
	 * This manager as an extension sees it, one view per manager. A member this manager's class chain defines (below
	 * `Object.prototype`) is read and called on the manager itself, which its private state needs, except the
	 * ledger's core-only members, which the view does not answer. A member `Object.prototype` defines (`valueOf`,
	 * `__defineGetter__`, `toString`, …) runs with the view as its receiver, so the view's traps apply to it. A
	 * history-guard failure that a member call throws, that a promise it answers rejects with, or that a property read
	 * throws leaves this manager's ledger as it reaches the extension: the extension's own catch owns it, and the
	 * boundary that wraps the extension's functions records one it lets escape again
	 * ({@link recordExtensionHistoryFailure}). `loadHistory`'s failures stay recorded: they are the load's own reads,
	 * which are core reads. A function the extension hands to core through the view, as a member's argument or an
	 * assigned callback, is bound at the extension boundary (`bindExtensionFunction`),
	 * once per function, which records a guard failure it lets escape. A member, or a callback assigned through the
	 * view, that answers the manager itself or is called on it answers and sees the view. The view keeps the manager's
	 * shape: it assigns only the assignable callback members and keys the manager does not have (or that the view
	 * added), and refuses to assign any other key (the class chain's, `__proto__` and the hidden core-only names
	 * included), to define a property, to delete one it did not add, to set the prototype, and to prevent extensions.
	 */
	extensionView(): SessionManager {
		if (this.#extensionView) return this.#extensionView;
		const release = (error: unknown): never => {
			this.#releaseHistoryFailure(error);
			throw error;
		};
		// A manager a member answers (this one, a `cloneCurrentSession()` copy) reaches the extension as its view.
		const own = (answer: unknown): unknown =>
			answer instanceof SessionManager && !SessionManager.#views.has(answer) ? answer.extensionView() : answer;
		const definedOnClassChain = (target: object, prop: PropertyKey): boolean => {
			for (let object: object | null = target; object && object !== Object.prototype;) {
				if (Object.hasOwn(object, prop)) return true;
				object = Object.getPrototypeOf(object);
			}
			return false;
		};
		const recorder: ExtensionFailureRecorder = {
			recordExtensionFailure: error => this.recordExtensionHistoryFailure(error),
		};
		const guardViews = new WeakMap<HistoryGuard, HistoryGuard>();
		// A guard an extension keeps past its callback throws an ended guard's failure to the extension, whose catch
		// owns it as it owns a member's; one it lets escape into core is recorded again at the boundary. The guard
		// view keeps the view's receiver and shape rules, so no inherited member answers the guard itself.
		const guardView = (guard: HistoryGuard): HistoryGuard => {
			const known = guardViews.get(guard);
			if (known) return known;
			const assertOpen = (operation: string): void => {
				try {
					guard.assertOpen(operation);
				} catch (error) {
					release(error);
				}
			};
			const seen: HistoryGuard = new Proxy(guard, {
				get: (target, prop) => {
					if (prop === "assertOpen") return assertOpen;
					if (!definedOnClassChain(target, prop)) return Reflect.get(target, prop, seen);
					const value: unknown = Reflect.get(target, prop, target);
					return typeof value === "function" ? value.bind(target) : value;
				},
				set: () => false,
				defineProperty: () => false,
				deleteProperty: () => false,
				setPrototypeOf: () => false,
				preventExtensions: () => false,
			});
			guardViews.set(guard, seen);
			return seen;
		};
		// A function an extension hands to a member: bound at the boundary, and called with the view and guard views.
		// One wrapper per function, so a listener registered twice, or removed by the function it was registered with,
		// is the same function to the member.
		const argumentWrappers = new WeakMap<(...args: unknown[]) => unknown, unknown>();
		const bindArgument = (fn: (...args: unknown[]) => unknown): unknown => {
			const known = argumentWrappers.get(fn);
			if (known) return known;
			const bound = bindExtensionFunction(function (this: unknown, ...args: unknown[]): unknown {
				const seen = args.map(arg => (arg instanceof HistoryGuard ? guardView(arg) : own(arg)));
				return Reflect.apply(fn, this, seen);
			}, recorder);
			argumentWrappers.set(fn, bound);
			return bound;
		};
		// Only function arguments: no member takes an options object that holds a function, and an object an extension
		// passes (a reducer it reads with) keeps its identity, which a member may key on.
		const bindArguments = (args: unknown[]): unknown[] =>
			args.some(arg => typeof arg === "function")
				? args.map(arg => (typeof arg === "function" ? bindArgument(arg as (...args: unknown[]) => unknown) : arg))
				: args;
		const wrappers = new Map<PropertyKey, { member: (...args: unknown[]) => unknown; wrapper: unknown }>();
		/** Keys the manager did not have that an extension assigned through the view. */
		const added = new Set<PropertyKey>();
		const view = new Proxy(this, {
			get: (target, prop) => {
				if (SessionManager.#coreOnlyMembers.has(prop)) return undefined;
				if (!definedOnClassChain(target, prop)) return Reflect.get(target, prop, view);
				let value: unknown;
				try {
					value = Reflect.get(target, prop, target);
				} catch (error) {
					return release(error);
				}
				if (value instanceof SessionManager) return own(value);
				// `constructor` is the class, whose statics (the history counters) an extension reads.
				if (typeof value !== "function" || prop === "constructor") return value;
				const member = value as (...args: unknown[]) => unknown;
				const cached = wrappers.get(prop);
				if (cached?.member === member) return cached.wrapper;
				const core = prop === "loadHistory";
				const wrapper = (...args: unknown[]): unknown => {
					let result: unknown;
					try {
						result = Reflect.apply(member, target, bindArguments(args));
					} catch (error) {
						if (core) throw error;
						return release(error);
					}
					if (result instanceof Promise) return core ? result.then(own) : result.then(own, release);
					return own(result);
				};
				wrappers.set(prop, { member, wrapper });
				return wrapper;
			},
			has: (target, prop) => !SessionManager.#coreOnlyMembers.has(prop) && Reflect.has(target, prop),
			set: (target, prop, value) => {
				const assignable =
					SessionManager.#assignableCallbacks.has(prop) ||
					added.has(prop) ||
					(!SessionManager.#coreOnlyMembers.has(prop) && !Reflect.has(target, prop));
				if (!assignable) return false;
				let stored = value;
				if (typeof value === "function") {
					const assigned = value as (...args: unknown[]) => unknown;
					// Core calls an assigned function on the manager itself; the extension that assigned it sees the view.
					stored = bindExtensionFunction(function (this: unknown, ...args: unknown[]): unknown {
						return own(Reflect.apply(assigned, this === target ? view : this, args));
					}, recorder);
				}
				if (!Reflect.set(target, prop, stored, target)) return false;
				if (!SessionManager.#assignableCallbacks.has(prop)) added.add(prop);
				return true;
			},
			defineProperty: () => false,
			deleteProperty: (target, prop) => {
				if (!added.has(prop) || !Reflect.deleteProperty(target, prop)) return false;
				added.delete(prop);
				return true;
			},
			setPrototypeOf: () => false,
			preventExtensions: () => false,
		});
		SessionManager.#views.add(view);
		this.#extensionView = view;
		return view;
	}

	/**
	 * The ids a new entry must not take: the loaded entries', the origins their copies name (the usage totals counted
	 * a copy under its origin, so an entry under that id would count as already counted), and, of a session read from
	 * its newest compaction on, every id the record's id set may hold, which holds those of the entries and copies
	 * before the cut.
	 */
	#takenIds(): { has(id: string): boolean } {
		const index = this.#index;
		const history = this.#history;
		const reserved = this.#reservedIds;
		if (!history) return { has: id => index.has(id) || index.holdsOrigin(id) || reserved.has(id) };
		return { has: id => index.has(id) || index.holdsOrigin(id) || history.mayHoldId(id) || reserved.has(id) };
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
		return coldBoundary(this.#entries, this.#index.branchView(false), this.#coldCutModel);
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
		this.#entries.push(entry);
		this.#noteUnsaved(false);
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
		if (batch) {
			this.#appendToSessionFile(entry);
			batch.deferredNotifications.push(entry);
		} else this.#notifyEntryAppended(entry, true);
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

	/** Capture complete entry history for external rollback readers; clones use the internal partial-state snapshot. */
	captureState(): SessionManagerStateSnapshot {
		this.#assertHistoryLoaded("capture the session's entry history");
		return this.#captureState();
	}

	#captureState(): SessionManagerStateSnapshot {
		this.#materializeReservedNotification();
		const cell = this.#journalProvenance;
		const provenanceWholeRevision = this.#provenanceWholeRevision;
		const provenancePatchRevision = this.#provenancePatchRevision;
		const provenanceInvalid =
			this.#provenanceInvalid ||
			cell.activeWholeWrites > 0 ||
			cell.activePatches > 0 ||
			cell.wholeRevision !== provenanceWholeRevision ||
			cell.patchRevision !== provenancePatchRevision;
		const lineMaskEpochs = new Map<SessionEntry, LineMaskProvenance>();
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
			sessionId: this.#sessionId,
			sessionName: this.#sessionName,
			titleSource: this.#titleSource,
			titleUpdatedAt: this.#titleUpdatedAt,
			sessionFile: this.#sessionFile,
			onDisk: this.#fileIsCurrent,
			durable:
				this.#durable?.generation === this.#entriesGeneration && this.#durable.issued === this.#durable.confirmed
					? { count: this.#durable.confirmed, size: this.#durable.confirmedSize }
					: undefined,
			expectedFile: this.#expected.at(this.#sessionFile),
			heldRevision: this.#heldRevision,
			owedNothing: !this.#rewriteRequired,
			draftOnlySessionCleanupArmed: this.#draftOnlySessionCleanupArmed,
			fallbackRuntimeOnly: this.#fallbackRuntimeOnly,
			taskSiblingCandidate: this.#taskSiblingCandidate,
			// Entries are snapshotted by reference (switch/reload replaces the
			// array wholesale). The header is cloned: moveTo mutates it in place
			// (cwd, additionalDirectories), so a by-reference capture would let
			// a rollback observe the move it is undoing.
			header: structuredClone(this.#header),
			entries: [...this.#entries],
			pendingDurabilityNotifications: this.#pendingDurabilityNotifications.filter(
				notification => !notification.delivered,
			),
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
		const clone = new SessionManager(this.#cwd, this.#sessionDir, persist, this.#storage, this.#coldStoreEnabled);
		clone.#storeMasking = this.#storeMasking;
		clone.#handedId = persist ? this.#sessionId : undefined;
		clone.#suppressBreadcrumb = true;
		// The clone is another writer of the journal: it starts from the file this manager expects there, which storage
		// measured, as one it observed, never as a write of its own.
		const handed = persist ? this.#expected.at(this.#sessionFile) : undefined;
		clone.#restoreState(this.#captureState(), handed && { file: handed, whole: true }, false);
		if (!persist) {
			clone.#sessionFile = undefined;
			clone.#oversizedLines = new Set();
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
		this.#restoreState(snapshot, undefined, true);
	}

	/**
	 * {@link restoreState}, for a clone with `handed`, the file the manager it came from expected at that path, and
	 * whether that file held everything that manager wanted written (`whole`).
	 */
	#restoreState(
		snapshot: SessionManagerStateSnapshot,
		handed: { file: ExpectedFile; whole: boolean } | undefined,
		restoreNotifications: boolean,
	): void {
		const previousSessionFile = this.#sessionFile;
		this.#closeWriterEventually();
		this.#diskTail = Promise.resolve();
		this.#clearDiskError();

		this.#cwd = snapshot.cwd;
		this.#sessionDir = snapshot.sessionDir;
		this.#sessionFile = snapshot.sessionFile;
		// Which file is at the path is no state a restore rolls back: the expected one stays while it describes the
		// restored path, and otherwise only a file storage measured stands for the file there. That is the one expected
		// when the path was left, with what it held then: what another writer or a clone appended since is no part of
		// it, so the next write meets a conflict and takes it in, also on a store that knows a file by its size alone.
		if (handed) this.#adoptMeasured(handed.file, undefined);
		const asLeft = this.#persist && !this.#expected.at(snapshot.sessionFile) ? snapshot.expectedFile : undefined;
		if (asLeft) this.#adoptMeasured(asLeft, snapshot.heldRevision);
		if (snapshot.sessionFile && this.#persist && !this.#expected.at(snapshot.sessionFile)) {
			try {
				this.#adoptStored(snapshot.sessionFile);
			} catch {
				// Unreadable: nothing is expected there, so the next write finds what is.
			}
		}
		// Entries of another writer's this manager took in since the capture are in the file and not in the restored
		// entries, so the file it expects is one it no longer holds whole: its next write reads that file back. A
		// manager that returns holds the entries of the session it leaves, which say nothing about this file.
		const restored = new Set(snapshot.entries.map(entry => entry.id));
		const kept = snapshot.sessionFile ? this.#expected.at(snapshot.sessionFile) : undefined;
		if (kept && !asLeft && this.#entries.some(entry => !restored.has(entry.id) && !this.#recordedHere.has(entry))) {
			this.#adoptMeasured(snapshot.expectedFile ?? unknownExpectedFile(kept), undefined);
		}
		// The file is still the body the capture found, appends aside, when it carries the revision it carried then:
		// only a whole write or a read changes that.
		const sameBody =
			kept !== undefined &&
			this.#expected.value === kept &&
			kept.origin !== "unknown" &&
			snapshot.heldRevision !== undefined &&
			this.#heldRevision === snapshot.heldRevision;
		// The file holds exactly the restored state when the capture found it carrying every wanted change, and it is
		// still that body at that size: nothing this manager wrote landed there since. A clone holds it when the
		// manager it came from held all it wanted.
		const holdsRestored = handed
			? handed.whole
			: sameBody &&
				snapshot.owedNothing &&
				snapshot.durable?.count === snapshot.entries.length &&
				kept.size === snapshot.durable.size;
		const restoredFile = holdsRestored ? this.#expected.at(snapshot.sessionFile) : undefined;
		this.#oversizedLines = new Set(snapshot.oversizedLines);
		this.#forceFileCreation = snapshot.onDisk;
		this.#draftOnlySessionCleanupArmed = snapshot.draftOnlySessionCleanupArmed;
		this.#fallbackRuntimeOnly = snapshot.fallbackRuntimeOnly;
		// A completed moveTo drops the stash, so a rollback restores it here.
		this.#taskSiblingCandidate = snapshot.taskSiblingCandidate;
		// A snapshot of a session read from its newest compaction on holds the entries from the cut on.
		this.#history = snapshot.history;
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
		// The file still holds the snapshot's durable prefix while it is the body the capture found at the size it had
		// (a clone's handed file is that body at that instant); a file of that size with another body does not.
		this.#durable =
			snapshot.durable &&
			(handed !== undefined || sameBody) &&
			this.#expected.at(this.#sessionFile)?.size === snapshot.durable.size
				? durableFrontier(this.#entriesGeneration, snapshot.durable.count, snapshot.durable.size)
				: undefined;
		// The wanted state is the snapshot's now: a file that holds it carries the new revision, any other owes it.
		this.#oweRewrite();
		if (restoredFile) this.#adopt(restoredFile, "observed", this.#wantedRevision);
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

		this.#titleSource = snapshot.titleSource;
		this.#titleUpdatedAt = snapshot.titleUpdatedAt;
		this.#artifactManager = null;
		this.#artifactManagerSessionFile = null;
		this.#adoptedArtifactManager = null;

		if (this.#sessionFile) this.#rememberBreadcrumb(this.#cwd, this.#sessionFile);
		// The restored session is the one this manager's agent loop now writes.
		if (this.#writerOwned) this.#claimSession();
		if (restoreNotifications && snapshot.pendingDurabilityNotifications.length > 0) {
			const pending = new Set(this.#pendingDurabilityNotifications);
			for (const notification of snapshot.pendingDurabilityNotifications) {
				if (!notification.delivered && this.#index.get(notification.entry.id) === notification.entry)
					pending.add(notification);
			}
			this.#pendingDurabilityNotifications = [...pending];
		}
		this.#notifySessionFileChanged(previousSessionFile);
	}

	/**
	 * Undo a {@link moveTo} using a {@link captureState} snapshot: rename the
	 * session and artifacts back into the captured bucket, then restore the
	 * captured metadata (cwd, header, additionalDirectories) and the stashed
	 * sibling candidate the forward move dropped. The entries and the leaf
	 * stay as they are, a record another writer appended that the move took
	 * in among them. The session file goes back
	 * to the snapshot's own key: on a store that keeps keys as given, a
	 * relative key's session would otherwise land at the absolute key the
	 * resolved directory and its name make, apart from the key the restored
	 * state, its claim and its stored tree name (file storage resolves both to
	 * one file, and moves there as before). The captured header is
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
		// What the move changed goes back: the cwd, the directory, the file, the header with its title, and the
		// runtime-only fallback and stashed sibling candidate it dropped. The entries, the leaf and the journal state
		// stay as the move back left them, in the file it published. The entries can hold more than the snapshot's: a
		// record another writer appended that either move took in, which a rewrite of the snapshot's entries would erase.
		this.restoreState({
			...this.#captureState(),
			cwd: snapshot.cwd,
			sessionDir: snapshot.sessionDir,
			sessionFile: snapshot.sessionFile,
			header: snapshot.header,
			sessionName: snapshot.sessionName,
			titleSource: snapshot.titleSource,
			titleUpdatedAt: snapshot.titleUpdatedAt,
			fallbackRuntimeOnly: snapshot.fallbackRuntimeOnly,
			taskSiblingCandidate: snapshot.taskSiblingCandidate,
		});
		// Persist the captured header so disk and memory agree after a fresh open.
		if (this.#persist && this.#sessionFile) {
			this.#durable = undefined;
			this.#forceFileCreation = true;
			// The state restored above is the one the file holds, but for what the snapshot put back.
			this.#oweRewrite();
			await this.#rewriteAtomically(this.#expiredLockWait);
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
	 * rejects with the failure and changes nothing. `leaving` runs in the step
	 * that leaves the session, once the other file is loaded: entries recorded
	 * until then belong to the session left, so a caller that can roll the
	 * switch back captures its state there.
	 */
	async setSessionFile(
		sessionFile: string,
		options?: {
			claim?: { waitMs?: number; onWait?: (holder: SessionClaimHolder) => void };
			leaving?: () => void;
		},
	): Promise<void> {
		if (this.#exclusiveStop) await this.#refuseSwitchAfterStop(this.#exclusiveStop);
		const key = await SessionManager.#sessionKey(sessionFile, this.#storage);
		await SessionManager.#sendHeldTranscript(key, this.#storage);
		const previousSessionFile = this.#sessionFile;
		const switched: { left?: { id: string; file: string }; leaving?: () => void } = { leaving: options?.leaving };
		await this.#setSessionFileClaiming(sessionFile, options?.claim, switched);
		const left = switched.left;
		if (left && this.#sessionId !== left.id) this.#recordLeftSession(left.id, left.file);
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
		switched: { left?: { id: string; file: string }; leaving?: () => void },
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
			await this.#setSessionFile(key, { claimed, switched, keepClaim: rereads });
		} finally {
			if (!claimed.adopted) release?.();
		}
	}

	async #setSessionFile(
		sessionFile: string,
		options?: Pick<TranscriptLoadOptions, "throwIfMissing" | "preloaded"> & {
			newSession?: NewSessionOptions;
			keepClaim?: boolean;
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
			 * session to a sibling, and that sibling is the session left. `leaving` runs right before it is left.
			 */
			switched?: { left?: { id: string; file: string }; leaving?: () => void };
			/**
			 * {@link open}'s choice of workspace: the cwd of the header it probed, and the session dir
			 * and launch cwd it chose from. A transcript replaced since records its own, which then chooses.
			 */
			opened?: { probedCwd: string | undefined; sessionDir: string | undefined; initialCwd: string | undefined };
			/**
			 * The header and title slot {@link open} read from the first 4 KiB, for the partial read to start from. A
			 * fail-closed open read it before it waited for the recorded cwd: its partial read reads it again (see
			 * {@link #loadTranscriptTail}).
			 */
			head?: SessionHead;
			/**
			 * The read of `sessionFile` {@link open} began before its probe read the bytes `preloaded` and `head` hold
			 * ({@link readWitness}): the load ends it, so its first stat comes before those bytes were read.
			 */
			witness?: ReadWitness;
		},
	): Promise<void> {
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
		let witness: ReadWitness | undefined;
		let headerCwd: string | undefined;
		let headerCwdEnterable = false;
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
			// The read, between two stats storage takes, the last once the file is this manager's target: a file renamed
			// over the path between them leaves no file the load could expect, and the next write reads the file back.
			witness =
				options?.witness !== undefined && resolvedSessionFile === sessionFile
					? options.witness
					: readWitness(this.#storage, resolvedSessionFile);
			loaded =
				(!tailRead || preloaded || resolvedSessionFile !== requestedFile || refusedClaim
					? undefined
					: await this.#loadTranscriptTail(resolvedSessionFile, options?.head, options?.throwIfMissing)) ??
				(await this.#loadTranscript(resolvedSessionFile, {
					throwIfMissing: options?.throwIfMissing,
					preloaded,
					refresh: refreshWithRead,
				}));
			if (loaded.invalidHeader) {
				throw new Error(
					`Cannot resume session "${resolvedSessionFile}": the session header is missing or malformed. The file was not modified.`,
				);
			}
			// Every await of the load runs before the new file is set, so the file, the id and the entries change in
			// one step: a write in between would claim the session left's id at the new file's path. The load itself
			// migrates the entries, applies their prune and patch records, and gives the blobs they name their
			// reference rows (see #loadTranscript).
			// Another writer can replace the transcript between `open`'s header probe and this load, which reads it
			// again: the workspace then comes from the header loaded here (#openWorkspace, set with the new file
			// below), so whether its cwd can be entered is read even when that cwd is this manager's.
			const opened = options?.opened;
			const reprobed = opened && loaded.header?.cwd !== opened.probedCwd ? opened : undefined;
			const recordedCwd = loaded.header?.cwd;
			if (recordedCwd) {
				headerCwd = path.resolve(recordedCwd);
				headerCwdEnterable =
					(reprobed !== undefined || headerCwd !== path.resolve(this.#cwd)) &&
					(await directoryIsEnterable(headerCwd));
			}
			// A write while the switch loaded went to the session left, or to the sibling a move off it made: let it
			// land there, and a recovery it started finish, before the new file is set, as the drain above did for the
			// writes before. A follow is not waited for: one that moves now is recorded (#activeSwitch), and once the
			// new file is set it moves nothing (#switchedSince). Bound: GAP_DRAIN_PASSES drains. A write's bytes go to
			// the writer of the file it was made at when it is made (#appendToCurrentSessionFile), so a write after the
			// last drain still lands in the session left; only its confirmation is not waited for.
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
			// A write in the session left that the gap drains were the first to see refused can stop the session too.
			if (this.#exclusiveStop) await this.#refuseSwitchAfterStop(this.#exclusiveStop);
			// A writer a write opened since then is the session left's too: its appends go there.
			if (this.#writer) this.#closeWriterEventually();
			options?.switched?.leaving?.();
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
			this.#sessionFile = resolvedSessionFile;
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
			this.#resetToNewSession(options?.newSession, resolvedSessionFile, witness.end(sourceSize, false));
			await this.#writeNewSessionFile();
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
			this.#journal = {};
		}
		this.#adoptLoadedTranscript(header, loaded);
		SessionManager.transcriptLoads[loaded.history ? "partial" : "full"]++;
		// The file the load read, as storage measured it, carries what the load gave the entries; a migration, a torn
		// record or a sanitize owes the next full rewrite.
		const loadedFile = witness.end(sourceSize, titleSlot !== undefined);
		this.#adoptMeasured(loadedFile, this.#wantedRevision);
		if (loaded.migrated || loaded.malformedRecords > 0 || loaded.sanitized) this.#oweLoadRewrite();
		this.#oversizedLines = loaded.oversizedLines;
		this.#additionalDirectories = header.additionalDirectories ?? [];
		this.#titleUpdatedAt = titleSlot?.updatedAt ?? header.timestamp;
		// Migration assigns ids and parents the file lacks, and a torn record
		// would swallow the next append, so either republishes first.
		this.#durable =
			loaded.migrated || loaded.malformedRecords > 0 || sourceSize === null
				? undefined
				: durableFrontier(this.#entriesGeneration, this.#entries.length, sourceSize);
		// Storage holds every entry just read, whether or not the frontier can prove it (see #stopLeftEntriesUnsaved).
		this.#loadedEntries = {
			file: resolvedSessionFile,
			generation: this.#entriesGeneration,
			count: this.#entries.length,
		};
		this.#noteUnsaved(true);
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
					this.#moveOffSessionFile(
						"open-elsewhere",
						{ holder: claimed.holder, why: "another omp process holds its lease" },
						undefined,
						{ recordLeft: false },
					);
				}
			}
		}
		// The agent loop that owns this manager now writes this journal: claim it
		// here rather than at its first append, so a roster scan cannot offer the
		// adopted transcript as revivable in between.
		if (this.#writerOwned) this.#claimSession();
	}

	/** Make a {@link LoadedTranscript} this manager's entries, under `header`. */
	#adoptLoadedTranscript(header: SessionHeader, loaded: LoadedTranscript): void {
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
		let tail = await retryRacedRead(() => readTranscriptTail(storage, filePath, header, titleSlot));
		if (tail && failClosed && probed) {
			// A path removed or unreadable since: the full load applies the missing-file rules.
			const stored = await readSessionHead(filePath, storage, tail.size).catch(() => undefined);
			if (!stored || stored.header.version !== CURRENT_SESSION_VERSION) return undefined;
			if (!Bun.deepEquals(stored, probed, true)) {
				tail = await retryRacedRead(() => readTranscriptTail(storage, filePath, stored.header, stored.titleSlot));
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
	 * Whether this manager holds every entry of its session: false after a resume read it from its newest
	 * compaction on, until {@link loadHistory} has read the entries before that compaction's cut.
	 */
	isHistoryLoaded(): boolean {
		return this.#history === undefined;
	}

	/**
	 * Whether a close would write the wanted state whole ({@link #closeOwesRewrite}). It reads only what the manager
	 * holds, so it answers for a session a resume read from its newest compaction on, as {@link captureState} does not.
	 */
	closeOwesRewrite(): boolean {
		return this.#closeOwesRewrite();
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
		if (!reason) return;
		const cause = reason === "clock before record" ? reason : resumeRecordRefusal(history.record);
		const started = performance.now();
		await this.loadHistory(reason);
		logger.info("Session read whole: its newest compaction's resume record was refused", {
			compactionId: history.compactionId,
			cause,
			bytes: history.cutOffset,
			ms: Math.round(performance.now() - started),
		});
	}

	/**
	 * A read retried after the load `older` asked for met `newer`, another fence (a session switch during the load
	 * brought in another session read from its newest compaction on). The read's outcome is now `newer`'s, which stays
	 * recorded here for its route or the next flush, so `older` is answered by it and reports nothing of its own.
	 */
	#supersedeFence(older: SessionHistoryNotLoadedError, newer: SessionHistoryNotLoadedError): void {
		this.#recordHistoryFailure("a read past the history fence", newer);
		answerHistoryFence(older, () => undefined);
	}

	/** Runs `read` again after the load `older` asked for: a fence it meets stands for `older` ({@link #supersedeFence}). */
	#retryGuarded<T>(older: SessionHistoryNotLoadedError, read: (guard: HistoryGuard) => T): T {
		try {
			return runGuarded(read, this.#recordRevokedGuard);
		} catch (error) {
			if (error instanceof SessionHistoryNotLoadedError) this.#supersedeFence(older, error);
			throw error;
		}
	}

	/**
	 * Retry only a side-effect-free reader after it asks for history outside the loaded tail. `read` gets a guard that
	 * ends when it returns, so a read it hands on to settle later throws {@link HistoryGuardRevokedError}.
	 */
	withHistory<T>(read: (guard: HistoryGuard) => T): Promise<T> {
		return this.#withHistoryFor(read, "caller");
	}

	/**
	 * {@link withHistory} for a read only the session's automatic maintenance awaits: its answer still in flight when the
	 * manager closes is dropped ({@link answerHistoryFenceAsync}), unless `owner` is a pass's probe that says a caller
	 * waits on it then. Core only: the extension view does not answer it.
	 */
	withMaintenanceHistory<T>(read: (guard: HistoryGuard) => T, owner: MaintenanceFenceOwner): Promise<T> {
		return this.#withHistoryFor(read, owner);
	}

	async #withHistoryFor<T>(read: (guard: HistoryGuard) => T, owner: FenceAnswerOwner): Promise<T> {
		try {
			return runGuarded(read, this.#recordRevokedGuard);
		} catch (error) {
			if (!(error instanceof SessionHistoryNotLoadedError) || this.isHistoryLoaded()) throw error;
			return answerHistoryFenceAsync(
				error,
				async () => {
					await this.loadHistory(error.message);
					return this.#retryGuarded(error, read);
				},
				owner,
			);
		}
	}

	/**
	 * {@link withHistory} for a side-effect-free reader that awaits: its guard lasts until the read settles. A session
	 * switch can land while the entries are read and bring in another session read from its newest compaction on,
	 * whose fence the next read meets: that session's entries are read the same way.
	 */
	withHistoryAsync<T>(read: (guard: HistoryGuard) => Promise<T>): Promise<T> {
		return this.#withHistoryAsync(read, undefined, "caller");
	}

	/**
	 * {@link withHistoryAsync} for a read only the session's automatic maintenance awaits, as
	 * {@link withMaintenanceHistory} is for {@link withHistory}. Core only: the extension view does not answer it.
	 */
	withMaintenanceHistoryAsync<T>(read: (guard: HistoryGuard) => Promise<T>, owner: MaintenanceFenceOwner): Promise<T> {
		return this.#withHistoryAsync(read, undefined, owner);
	}

	/** {@link withHistoryAsync}, run again after the load `older` asked for. */
	async #withHistoryAsync<T>(
		read: (guard: HistoryGuard) => Promise<T>,
		older: SessionHistoryNotLoadedError | undefined,
		owner: FenceAnswerOwner,
	): Promise<T> {
		const guard = new HistoryGuard(this.#recordRevokedGuard);
		let failure: unknown;
		try {
			return await read(guard);
		} catch (error) {
			failure = error;
		} finally {
			guard.end();
		}
		if (older && failure instanceof SessionHistoryNotLoadedError) this.#supersedeFence(older, failure);
		if (!(failure instanceof SessionHistoryNotLoadedError) || this.isHistoryLoaded()) throw failure;
		const fence = failure;
		return answerHistoryFenceAsync(
			fence,
			async () => {
				await this.loadHistory(fence.message);
				return this.#withHistoryAsync(read, fence, owner);
			},
			owner,
		);
	}

	/**
	 * Runs `write` once, with a guard, after `prepare` has read the history `write` needs. `prepare` is a side-effect-free
	 * read that meets the fence, or answers a reason to read the entries before the cut; either load is counted.
	 * `write` changes state before it reads, so a run again after a load would change it twice: a fence `write` still
	 * meets reaches the caller.
	 */
	async withHistoryBeforeWrite<T>(
		prepare: (guard: HistoryGuard) => string | undefined,
		write: (guard: HistoryGuard) => T,
	): Promise<T> {
		let reason: string | undefined;
		try {
			reason = runGuarded(prepare, this.#recordRevokedGuard);
		} catch (error) {
			if (!(error instanceof SessionHistoryNotLoadedError) || this.isHistoryLoaded()) throw error;
			return answerHistoryFenceAsync(
				error,
				async () => {
					await this.loadHistory(error.message);
					return this.#retryGuarded(error, write);
				},
				"caller",
			);
		}
		if (reason !== undefined && !this.isHistoryLoaded()) await this.loadHistory(reason);
		return runGuarded(write, this.#recordRevokedGuard);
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
		const fenced = this.#entryFences;
		if (fenced?.history === history) {
			this.#entryFences = undefined;
			for (const id of fenced.ids) SessionManager.entryFences[this.#index.has(id) ? "older" : "absent"]++;
		}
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
			this.#loadedEntries = { file: loaded.file, generation: this.#entriesGeneration, count: loaded.count + shift };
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
		const targets = wholeTargetsOf(new Map(older.entries.map(entry => [entry.id, entry])), hydrated);
		const pruned = applyToolResultPrunes(this.#entries, targets);
		const patched = applyEntryPatches(this.#entries, targets);
		let sanitized = false;
		for (const entry of older.unsanitized) {
			if (hydrateColdEntry(entry, { resolveBlobs: false })) hydrated.push(entry);
			if (SessionManager.#sanitizeLoadedEntry(entry)) sanitized = true;
		}
		if (this.#coldStoreEnabled) {
			for (const entry of hydrated) convertToColdEntry(entry, () => this.#openColdStore());
		}
		if (pruned || patched) this.#bodyRevision++;
		this.#loadedMalformedRecords += older.malformedRecords;
		// As on a full open, migrations and malformed records invalidate the append frontier; sanitization also
		// requires the next write to republish, but does not change which stored entries the frontier accounts for.
		const republish = older.migrated || older.malformedRecords > 0;
		if (republish) this.#durable = undefined;
		if (republish || sanitized) {
			this.#bodyRevision++;
			this.#oweLoadRewrite();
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
				if ((fork?.resetInheritedCost || fork?.seance) && entry.type === "compaction") delete entry.resume;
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
			const boundary = this.#coldStoreEnabled ? coldBoundary(entries, index.branchView(), undefined) : undefined;
			if (boundary) hydrateKeptEntries(entries, boundary, { resolveBlobs: false });
			// Prune records, then patch records, apply after migration, to targets
			// made whole without their images (wholeTargetsOf); convertColdEntries
			// below returns those to the store.
			const targets = wholeTargetsOf(index);
			applyToolResultPrunes(entries, targets);
			applyEntryPatches(entries, targets);
			// Sanitize after the load-time passes, as a load of the whole transcript
			// does, since a pass can change what an entry replays: every whole entry,
			// and each entry the stream found replay metadata on, made whole for it.
			for (const entry of intake.unsanitized) hydrateColdEntry(entry, { resolveBlobs: false });
			for (const entry of entries) {
				if (!isColdEntry(entry) && SessionManager.#sanitizeLoadedEntry(entry)) sanitized = true;
			}
			// Put in the store every entry the boundary leaves cold that the load
			// holds whole: one the stream kept whole after the newest compaction's
			// kept start that the leaf's path leaves, and one a load-time pass
			// (writing through an accessor) or the replay-metadata stripping made
			// whole, which goes back with the values it now holds.
			if (boundary) convertColdEntries(entries, boundary, openStore, { paced: true });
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
	 * load lands (see {@link #writeEntriesWaitingForLoad}). A change no append
	 * carries is written whole, except for a `drop`. When any of that fails,
	 * this rejects with the failure and switches nothing; calling again for the
	 * same unsaved state switches anyway, abandoning it. `leaving` runs in the
	 * step that leaves the session, after everything that can refuse.
	 */
	async newSession(options?: NewSessionOptions, leaving?: () => void): Promise<string | undefined> {
		const refused = this.#refusedSessionSwitch;
		const abandoning =
			refused?.generation === this.#entriesGeneration &&
			refused.count === this.#entries.length &&
			(refused.wanted === undefined || refused.wanted === this.#wantedRevision);
		const refuse = (): void => {
			this.#refusedSessionSwitch = {
				generation: this.#entriesGeneration,
				count: this.#entries.length,
				wanted: this.#wantedRevision,
			};
		};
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
			refuse();
			throw (
				loadFailure ??
				failure ??
				this.#diskFailure ??
				new Error("Session entries could not be saved before switching.")
			);
		}
		if (failure !== undefined && !abandoning) throw failure;
		if (abandoning && this.#lacksChange()) {
			logger.warn("Left a session without the changes its storage refused", {
				sessionId: this.#sessionId,
				sessionFile: this.#sessionFile,
				entries: this.#entriesStored() ? 0 : this.#entries.length - (this.#durable?.confirmed ?? 0),
				edit: this.#owesFileChange(),
				error: this.#diskFailure?.message,
			});
		}
		// Asked again after each answer: an edit can come up while the answer is on its way.
		while (!abandoning && options?.drop !== true && this.#owesWholeWrite()) {
			try {
				await this.#writeOwedChange();
			} catch (error) {
				refuse();
				throw error;
			}
		}
		this.#refusedSessionSwitch = undefined;
		this.#recordLeftSession(this.#sessionId, this.#sessionFile);
		const sessionFile = this.#resetToNewSession(options);
		leaving?.();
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
	 * - The file counts as gone when the delete succeeds, or when it fails
	 *   after it reported the journal gone under its lock (its artifact
	 *   cleanup can fail after the journal was deleted). A delete that failed
	 *   without that report leaves it present, whatever a later stat by name
	 *   would find. Once gone, the file's persistence ends: the entries stay in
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
			let unlinked = false;
			try {
				await this.#storage.deleteSessionWithArtifacts(
					sessionPath,
					this.#deleteOptions(() => {
						unlinked = true;
					}),
				);
			} catch (err) {
				if (!isEnoent(err)) failure = err;
			}
			if (failure === undefined) {
				this.#endDroppedSessionFile(sessionFile);
				return;
			}
			// The delete's own report decides whether the journal is gone, not a later stat by name, which can find a
			// file another writer made or removed since. A delete that reported it gone and then failed (its artifact
			// cleanup) ends persistence too.
			if (unlinked) {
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
					this.#oweRewrite();
					await this.#rewriteAtomically(this.#expiredLockWait).catch(() => undefined);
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

	/** End the persistence of `sessionFile`, which {@link dropSession} deleted, when it is still the current file. */
	#endDroppedSessionFile(sessionFile: string): void {
		if (this.#sessionFile !== sessionFile) return;
		this.#adoptDeleted(sessionFile);
		this.#sessionFile = undefined;
		this.#noteUnsaved(false);
		this.#durable = undefined;
		this.#refusedSessionSwitch = undefined;
		this.#clearDiskError();
		this.#oversizedLines = new Set();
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
		this.#oweRewrite();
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
				if (this.#owesSend()) {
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
	 * propagates.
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
	 * Fork the current session into a new file with the same entries.
	 * Entries that wait for a key-indexed store to load the current file are
	 * written to it first; when that load fails, the fork rejects with the
	 * failure and changes nothing.
	 * @returns the old and new session file paths, or undefined when not persisting.
	 */
	async fork(): Promise<{ oldSessionFile: string; newSessionFile: string } | undefined> {
		if (!this.#persist || !this.#sessionFile) return undefined;
		// The fork's file holds every entry: those before the newest compaction's cut are read first.
		if (this.#history) await this.loadHistory();

		// Entries that wait for the store to load the session file are written to it, not to the fork; when that load
		// fails, the fork rejects with the failure, as flush() does, and changes nothing.
		const loadFailure = await this.#writeEntriesWaitingForLoad();
		if (loadFailure) throw loadFailure;
		await this.#drainAndCloseWriter();
		this.#clearDiskError();
		this.#reconcileSessionDirForFallback();
		// Read once the drain is over: a write it ran can move the session to a sibling, which is the session
		// this fork leaves and copies.
		const oldSessionFile = this.#sessionFile;
		if (!oldSessionFile) return undefined;
		const parentSessionId = this.#sessionId;
		this.#recordLeftSession(parentSessionId, oldSessionFile);

		const timestamp = nowIso();
		this.#sessionId = mintSessionId();
		this.#taskSiblingCandidate = undefined;
		this.#sessionFile = path.join(this.#sessionDir, `${fileSafeTimestamp(timestamp)}_${this.#sessionId}.jsonl`);
		this.#adoptAbsent(this.#sessionFile);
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
			providerPromptCacheKey: SessionManager.getInheritedProviderPromptCacheKey(this.#header),
			taskPromptCacheKey: this.#header.taskPromptCacheKey,
		};
		this.#sessionName = this.#header.title;
		this.#titleSource = this.#header.titleSource;
		this.#titleUpdatedAt = timestamp;
		this.#forceFileCreation = true;
		this.#draftOnlySessionCleanupArmed = false;
		this.#artifactManager = null;
		this.#artifactManagerSessionFile = null;
		this.#rememberBreadcrumb(this.#cwd, this.#sessionFile);
		this.#resetJournalProvenance();
		// The fork is another journal that holds the same entries under the same ids.
		this.#journal = { copiedFrom: this.#journal };
		// Storage holds none of the fork until the write below lands.
		this.#noteUnsaved(false);

		await this.#rewriteAtomically(this.#expiredLockWait);
		this.#notifySessionFileChanged(oldSessionFile);
		return { oldSessionFile, newSessionFile: this.#sessionFile };
	}

	/**
	 * Move a session transcript through the storage that holds it, as the file this manager expects at `from`, which
	 * file storage checks under the publish locks of both paths and reports at `to`: the report is adopted as this
	 * manager's own file there ({@link #adopt}). A file backend cannot rename across devices, so it falls back to a copy
	 * ({@link FileSessionStorage.moveAcrossDevices}); a `"move"` records that in the relocation, so appends that land
	 * while the copy runs reach the destination too. Another file at the source is refused with
	 * `SessionWriteConflictError` (`replaced`), and a source that changed during each of
	 * {@link MAX_WRITE_CONFLICT_RECOVERIES} copies with `SessionMoveRefusedError`; either changes neither path. On a
	 * storage with a refusing rename neither a `"move"` nor a `"rollback"` replaces: a destination (or, for a rollback,
	 * an old path) another client wrote since fails with `EEXIST` and changes neither path. The relocation's phase is
	 * `"renaming"` while the rename runs, then where it left the journal: the destination of a `"move"` that landed or
	 * a `"rollback"` that failed, else the source.
	 */
	async #moveSessionFile(from: string, to: string, mode: "move" | "rollback"): Promise<void> {
		const relocating = this.#sessionFileRelocating;
		if (relocating) relocating.phase = "renaming";
		let landed = false;
		try {
			// With nothing expected at the source, file storage refuses whatever is there and the recovery reads it. Read
			// at each check, so a write of this manager's own that lands at the source while a copy runs is its file.
			const expected = () => this.#expected.at(from) ?? absentExpectedFile(from);
			let moved: ExpectedFile | undefined;
			const options = {
				expected,
				onMoved: this.#expected.receiver(next => {
					moved = next;
					// The moved file carries what the source did when it moved.
					this.#adopt(next, "own", this.#heldRevision);
				}),
			};
			try {
				if (this.#storage.renameNoReplace) await this.#storage.renameNoReplace(from, to);
				else await this.#storage.rename(from, to, namesFiles(this.#storage) ? options : undefined);
			} catch (error) {
				const storage = this.#storage;
				if (!(storage instanceof FileSessionStorage) || !isFsError(error) || error.code !== "EXDEV") throw error;
				if (mode === "move" && relocating) relocating.copying = true;
				try {
					await storage.moveAcrossDevices(from, to, { ...options, maxCopies: MAX_WRITE_CONFLICT_RECOVERIES });
				} catch (copyError) {
					if (!(copyError instanceof SessionMoveUnstableError)) throw copyError;
					throw new SessionMoveRefusedError(
						`Cannot move session "${from}": the file kept changing while the move copied it. Nothing was moved.`,
					);
				}
			}
			landed = true;
			if (!moved) {
				const { size, titleSlot } = expected();
				const next = this.#expected.unreported(this.#storage, to, size, titleSlot);
				this.#adopt(next, next.origin === "unknown" ? "unknown" : "own", this.#heldRevision);
			}
		} finally {
			// A move that landed, or a rollback that did not, leaves the journal at the destination.
			if (relocating) relocating.phase = landed === (mode === "move") ? "dest" : "source";
		}
	}

	/**
	 * Move the session to a new working directory. Entries held during its
	 * rename are stored before this settles: at the destination on success,
	 * at the source on a refusal of the rename or a successful rollback. A move
	 * refused because another writer changed the source leaves both paths as
	 * they were and the entries in memory, for the next write, which reads that
	 * file back first.
	 */
	async moveTo(newCwd: string, targetSessionDir?: string): Promise<void> {
		await this.#moveTo(newCwd, targetSessionDir, undefined);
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
		// Another writer's file met the copy at the source: the next write reads it back, not this move's cleanup.
		let sourceContested = false;
		// Track source+dest for concurrent completed appends during relocation
		// (see `#sessionFileRelocating`). The rename phase and, on file storage,
		// the existence of either path decide the live write target — not a
		// `#diskEpoch` bump, which would cancel any disk task already queued at
		// the current epoch (e.g. a header-only `ensureOnDisk()` materializing
		// rewrite) before the drain below runs it.
		let relocating: SessionFileRelocation | undefined;
		const relocated = Promise.withResolvers<void>();
		if (this.#persist && this.#sessionFile) {
			const source = this.#sessionFile;
			relocating = { source, dest: destinationOf(source), phase: "source", settled: relocated.promise };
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
						// Until the store confirms the rename, a write waits for it (see #liveRelocationWritePath).
						if (relocating) relocating.phase = "renaming";
						const budget: RecoveryBudget = { spent: 0 };
						for (;;) {
							try {
								await this.#moveSessionFile(oldSessionFile, newSessionFile, "move");
								break;
							} catch (err) {
								if (relocating) relocating.phase = "source";
								// Another file at the source, or one that kept changing through every copy, is another
								// writer's to the move: the next write reads it back, never this move's cleanup.
								sourceContested ||=
									err instanceof SessionWriteConflictError || err instanceof SessionMoveRefusedError;
								// A copy that refused another file at the source copies again once that file is read back;
								// past the bound of recoveries, or a file that is not this session, the move is refused.
								if ((await this.#recoverFromWriteConflict(err, budget, false, true)) !== oldSessionFile)
									throw err;
							}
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

					// The directory and the transcripts in it move by plain renames, under no transcript's publish lock.
					// A /move (AgentSession.moveSession) reaches here only once no live session wrote a transcript
					// under the old directory and no subagent run of this session was under way, and it holds new
					// runs of this process until it and any rollback of it are over. A move that is no /move (openRelocated,
					// the continue re-root), and a writer another process starts after that check, can still have a
					// transcript moved from under it.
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
				// A move that landed already adopted the file it left at `newSessionFile`; without one the destination
				// holds no file this manager wrote, so a recreate-from-memory publishes against an absent file.
				if (sessionPathChanged && !sessionMoved) {
					this.#adoptAbsent(newSessionFile);
					this.#oversizedLines = new Set();
					this.#durable = undefined;
				}
				this.#artifactManager = null;
				this.#artifactManagerSessionFile = null;
				// Idempotent with the retarget above, which runs as the journal is
				// renamed; this one also covers a path change with no rename to do
				// (a session with nothing on disk yet).
				if (this.#sessionClaim?.release) {
					this.#storage.retargetWriterClaim?.(this.#sessionClaim.sessionId, newSessionFile);
				}
				// Path is repointed; hot-path appends may use `#sessionFile` again.
				this.#sessionFileRelocating = null;
			}

			this.#cwd = resolvedCwd;
			this.#sessionDir = nextSessionDir;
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
				// The header changes above reach storage only with this rewrite: owed from the same step, so a stop
				// before it lands finds the change unsaved.
				this.#oweRewrite();
				await this.#rewriteAtomically(this.#expiredLockWait);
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
			if (
				!sourceContested &&
				relocating?.phase === "source" &&
				this.#sessionFile === relocating.source &&
				this.#owesSend()
			) {
				// A refused rename or a completed rollback left our journal at
				// the source. Release the routing fence so its normal append /
				// rewrite path sends entries held while the rename ran, and a
				// change owed since before the move, whose failure it cleared.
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
			relocated.resolve();
			// The destination is ours or untouched now.
			destination?.release();
			// Whether the move landed or rolled back, the path this manager
			// writes is settled here; a rollback restores the old one and
			// notifies nothing.
			this.#notifySessionFileChanged(previousSessionFile);
		}
	}

	/**
	 * Force the session onto disk even with no assistant message yet (ACP
	 * session/new must create a discoverable file immediately).
	 */
	async ensureOnDisk(): Promise<void> {
		await this.#ensureOnDisk(false, this.#expiredLockWait);
	}

	/**
	 * {@link ensureOnDisk}. Its rewrite joins a lock-wait window as {@link #writeJoiningLockWait} says, driven by the
	 * atomic persistence lock's holder (`holdsLock`).
	 */
	async #ensureOnDisk(holdsLock: boolean, baseline: LockWait | undefined): Promise<void> {
		this.#rejectExpiredLockWait(baseline);
		if (!this.#persist || !this.#sessionFile) return;
		this.#forceFileCreation = true;
		this.#noteUnsaved(false);
		if (!this.#hasUnsavedEntries()) return;
		await this.#writeJoiningLockWait(() => this.#rewriteAtomically(baseline), holdsLock, baseline);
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
		manager.#sessionName = this.#sessionName;
		manager.#titleSource = this.#titleSource;
		manager.#titleUpdatedAt = this.#titleUpdatedAt;
		manager.#header.title = this.#sessionName;
		manager.#header.titleSource = this.#titleSource;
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
		manager.#forceFileCreation = true;
		try {
			await manager.#rewriteAtomically(manager.#expiredLockWait);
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
		const baseline = this.#expiredLockWait;
		return this.#waitedFor(() =>
			this.#withAtomicPersistenceLock(() => this.#appendEntriesAtomicallyLocked(append, baseline)),
		);
	}

	/**
	 * {@link appendEntriesAtomically}, holding the atomic persistence lock. A request keeps its expired-outcome
	 * baseline across the wait for the lock and its preflight, so a window that opened and expired there cannot be
	 * mistaken for a fresh request after its failure.
	 */
	async #appendEntriesAtomicallyLocked<T>(append: () => T, baseline: LockWait | undefined): Promise<T> {
		if (!this.#persist || !this.#sessionFile) return append();
		if (this.#atomicEntryBatch) throw new Error("Atomic persistence lock ownership was violated.");
		this.#rejectExpiredLockWait(baseline);
		try {
			await this.#ensureOnDisk(true, baseline);
			await this.#flush(true, baseline);
		} catch (error) {
			// A write that waited past its lock bound wrote nothing: the store holds what it confirmed, with nothing to
			// repair, and a repair would only wait behind the same lock.
			if (!isSessionStoreLockWait(error)) await this.#authoritativelyRewriteCurrentStateLocked(toError(error));
			this.#notifyDurableEntries();
			throw error;
		}
		this.#rejectExpiredLockWait(baseline);

		const batch: AtomicEntryBatch = {
			collecting: true,
			entryIds: new Set(),
			deferredNotifications: [],
			committedCount: 0,
			generation: this.#entriesGeneration,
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
				batch.committedCount = this.#entries.length;
				batch.generation = this.#entriesGeneration;
			}
			await this.#writeJoiningLockWait(() => this.#rewriteAtomically(baseline), true, baseline);
			if (this.#hasUnsavedEntries() && !this.#atomicBatchStored()) {
				throw new Error("Atomic session batch was superseded before commit.");
			}
			this.#atomicEntryBatch = undefined;
			this.#notifyDurableEntries(batch.deferredNotifications);
			return result;
		} catch (error) {
			batch.collecting = false;
			const operationError = toError(error);
			this.#rollbackAtomicEntryBatch(batch);
			// A publish that waited past its lock bound wrote nothing, so the store still holds the state before the batch.
			if (!isSessionStoreLockWait(error)) {
				try {
					await this.#authoritativelyRewriteCurrentStateLocked(operationError);
				} catch (repairError) {
					const retainedNotifications = batch.deferredNotifications.filter(entry => !batch.entryIds.has(entry.id));
					this.#queueDurabilityNotifications(retainedNotifications);
					this.#atomicEntryBatch = undefined;
					this.#oweRewrite();
					if (repairError instanceof SessionPersistenceIndeterminateError) throw repairError;
					throw this.#latchIndeterminate(operationError, [toError(repairError)]);
				}
			}
			const retainedNotifications = batch.deferredNotifications.filter(entry => !batch.entryIds.has(entry.id));
			this.#atomicEntryBatch = undefined;
			// The rollback dropped the staged entries storage lacked, which no later acknowledgement would report.
			this.#noteUnsaved(true);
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
	 * a full rewrite for them and never recreates a deleted file. A change
	 * owed now ({@link #owedChange}) queues the whole rewrite instead, except
	 * for a close, which writes what it owes itself. Writes nothing while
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
		if (this.#sessionFileRelocating || this.#atomicRewriteFenceEpoch === this.#diskEpoch) return;
		// A queued write's conflict recovery publishes the whole transcript (see #recoverQueuedConflict).
		if (this.#queuedConflictRecovery) return;
		if (!afterSeal && this.#owedChange() === "now") {
			this.#appendToCurrentSessionFile();
			return;
		}
		if (!this.#hasUnsavedEntries()) return;
		const durable = this.#frontierMatchingSessionFile();
		if (!durable) {
			// An unread file is read back by the next write, which then sends what it lacks; close makes its own.
			if (!afterSeal && this.#unreadFile === this.#sessionFile) this.#appendToCurrentSessionFile();
			return;
		}
		// A file renamed over the path after the frontier check needs a republish, which is the next append's.
		const replaced = this.#appendTailPastFrontier(durable);
		if (replaced) this.#noteDiskFailure(replaced);
	}

	/** {@link #healMissingEntries} on the disk queue, then wait until a deferring backend confirms what it wrote. */
	async #healMissingEntriesAndSettle(
		afterSeal = false,
		checkExpired = false,
		baseline?: LockWait,
		ownWrites = false,
	): Promise<void> {
		await this.#scheduleDiskWork(
			async () => {
				if (checkExpired && (this.#lockWait || this.#expiredSince(baseline))) return;
				// The close's own append needs the file settled; before it, the append settles it itself.
				if (afterSeal && this.#unreadFile !== undefined) await this.#settleUnreadFile();
				this.#healMissingEntries(afterSeal);
			},
			{ ignoreEpoch: true },
		).catch(() => undefined);
		await this.#pendingWholeRewrite;
		await this.#settleStorage(ownWrites);
		await Promise.all(this.#pendingAppendConfirmations);
	}

	/**
	 * Wait until the storage has settled every write it has queued, any session's, or with `ownWrites` those of this
	 * session's file. A failure stays with the write path, which latched it.
	 */
	async #settleStorage(ownWrites: boolean): Promise<void> {
		await this.#scheduleDiskWork(async () => {
			const file = this.#sessionFile;
			if (ownWrites && file && this.#storage.confirmWrites) await this.#storage.confirmWrites(file);
			else await this.#storage.drain(file);
		}).catch(() => undefined);
	}

	/**
	 * {@link flush}, then the whole write of a change the session owes, for a caller that leaves it for another session
	 * ({@link #writeOwedChange}).
	 */
	async flushBeforeLeaving(): Promise<void> {
		await this.flush({ leavesChange: true });
		await this.#writeOwedChange();
	}

	/**
	 * Flush pending writes. Call before switching sessions or on shutdown.
	 * Entries storage is missing (an append that failed, a snapshot restored
	 * past them) are written first, or the session whole when a lock wait past
	 * its bound refused a change no append carries ({@link #owedChange}). A
	 * change that a store taking no write kept out goes after them, once for
	 * each call. Rejects with the latched failure only while storage is still
	 * not proven to hold every entry and every such change; content a rewrite
	 * could not publish for another reason (a full disk) waits for the next full
	 * rewrite instead, and counts too once the sealed session's close is over
	 * without it. A caller that writes an owed change itself next, and refuses
	 * while storage lacks it, leaves it out (`leavesChange`). While a
	 * {@link dropSession} deletes
	 * the current file, this waits for the delete to settle first. After an
	 * `OMP_SESSION_EXCLUSIVE=1` stop it rejects with the stop
	 * ({@link SessionExclusiveStopError}) while storage does not hold all of that.
	 * A queued whole rewrite settles first along with any sibling's artifact copy.
	 * While the session is sent again after a lock wait past its
	 * bound (see {@link #noteDiskFailure}), this waits for that to end first: a
	 * send lands, or the store's {@link SessionStorage.lockWaitWindowMs}
	 * passes, a send then on its way settles for at most one fence wait, and
	 * the failure is latched.
	 *
	 * On a storage that queues its writes this waits until no session has one
	 * pending, which busy sessions on a few connections seldom leave. With
	 * `ownWrites` it waits for those of this session alone, and all else holds.
	 */
	async flush(options?: { leavesChange?: boolean; ownWrites?: boolean }): Promise<void> {
		const baseline = this.#expiredLockWait;
		await this.#waitedFor(() => this.#flush(false, baseline, options?.leavesChange, options?.ownWrites));
	}

	/**
	 * Wait until the writes this session has under way have settled, for a caller about to run a long synchronous step:
	 * a write transaction left open across it can idle past the store's cap, and the server ends it. Unlike
	 * {@link flush}, which waits until no session of the store has a pending write, a moment that busy sessions on a
	 * few connections seldom leave, this waits for no other session: a store runs such a write of another one again.
	 * Never rejects: a failed write stays with the write path, which latched it.
	 */
	async settleOwnWrites(): Promise<void> {
		await this.#waitedFor(async () => {
			for (let pass = 0; pass < GAP_DRAIN_PASSES; pass++) {
				const file = this.#sessionFile;
				if (!this.#persist || !file) return;
				await this.#pendingWholeRewrite?.catch(() => undefined);
				await this.#scheduleDiskWork(async () => {
					const writer = this.#writer;
					if (writer?.isOpen() && !writer.getError()) await writer.flush();
				}).catch(() => undefined);
				await this.#storage.confirmWrites?.(file).catch(() => undefined);
				await Promise.all(this.#pendingAppendConfirmations);
				if (!this.#parentMoveFollow && !this.#queuedConflictRecovery && !this.#pendingWholeRewrite) return;
				await this.#parentMoveFollow?.catch(() => undefined);
				await this.#queuedConflictRecovery?.catch(() => undefined);
			}
		});
	}

	/**
	 * {@link flush}. The atomic persistence lock's holder (`holdsLock`) drives an open lock-wait window, since the
	 * window's own sends need that lock ({@link #driveLockWait}), and rejects as soon as the window ends with its lock
	 * wait latched: the steps after it would wait behind a send still on its way while the holder keeps every other
	 * write of the session out. Every other caller waits for the window. While a window is open its sends carry all
	 * that storage lacks, so this sends nothing; nor does it once a window this call waited for passed with something
	 * unsaved, since the window already sent it again for its whole length. The lock's holder leaves an owed change
	 * (`leavesChange`) to its atomic batch, whose own whole write carries it.
	 */
	async #flush(
		holdsLock: boolean,
		baseline: LockWait | undefined,
		leavesChange = holdsLock,
		ownWrites = false,
	): Promise<void> {
		await this.#pendingDrop?.settled.promise;
		// Entries waiting for the store to load the session's directory are written once it has.
		if (this.#scopeLoad) await this.#scopeSettled();
		if (!this.#persist || !this.#sessionFile) return;
		this.#rejectExpiredLockWait(baseline);
		let windowPassed = false;
		let joined: LockWait | undefined;
		const followed = this.#followedRevision;
		let sentChange = false;
		do {
			if (this.#lockWait) {
				joined = this.#lockWait;
				await (holdsLock ? this.#driveLockWait() : this.#awaitLockWait());
				if (holdsLock) this.#rejectExpiredLockWait(baseline);
				windowPassed = isSessionStoreLockWait(this.#diskFailure) && !this.#sendsStored();
				if (windowPassed && holdsLock) throw this.#diskFailure;
			}
			// A refused write found while draining may start a parent follow (see
			// #followParentMove); its publish in the parent's sibling is flushed too.
			for (let pass = 0; pass < 4; pass++) {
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
				await this.#settleStorage(ownWrites);
				await Promise.all(this.#pendingAppendConfirmations);
				await this.#pendingArtifactCopy?.done;
				const expired = this.#expiredSince(baseline);
				if (
					expired &&
					(holdsLock ||
						joined !== expired ||
						!expired.landedLate ||
						expired.sessionId !== this.#sessionId ||
						expired.file !== this.#sessionFile ||
						!this.#sendsStored())
				)
					throw expired.error;
				const windowSends = this.#lockWait !== undefined || windowPassed || expired !== undefined;
				if (!windowSends && (this.#hasUnsavedEntries() || (!leavesChange && this.#owedChange() === "now")))
					await this.#healMissingEntriesAndSettle(false, true, baseline, ownWrites);
				// The body may have gone already, after an entry that this call saw land.
				if (
					!windowSends &&
					!leavesChange &&
					!sentChange &&
					this.#owedChange() === "afterAppend" &&
					this.#followedRevision === followed &&
					!this.#pendingWholeRewrite &&
					!this.#hasUnsavedEntries()
				) {
					sentChange = true;
					this.#queueWholeRewrite(baseline);
				}
				if (!this.#parentMoveFollow && !this.#queuedConflictRecovery && !this.#pendingWholeRewrite) break;
				await this.#parentMoveFollow;
				await this.#queuedConflictRecovery;
			}
		} while (this.#lockWait);
		const expiredAfter = this.#expiredSince(baseline);
		if (
			expiredAfter &&
			(holdsLock ||
				joined !== expiredAfter ||
				!expiredAfter.landedLate ||
				expiredAfter.sessionId !== this.#sessionId ||
				expiredAfter.file !== this.#sessionFile ||
				!this.#sendsStored())
		)
			throw expiredAfter.error;
		await this.#rejectIfStopLeftEntriesUnsaved();
		if ((!leavesChange && this.#flushOwesChange()) || (!holdsLock && this.#endedOwingChange()))
			throw this.#diskFailure ?? new Error("A rewrite of the session is still owed.");
		if (this.#diskFailure && !this.#allEntriesHandedToStorage()) throw this.#diskFailure;
	}

	/**
	 * Synchronously makes the current append-only session durable. Avoid rewriting
	 * an already-current file: large restored sessions can contain GiB of compacted
	 * history, and Ctrl+C must not rebuild the whole JSONL string just to flush.
	 * Throws the latched failure only while storage is not proven to hold every entry,
	 * or once the sealed session's close is over without a change it owed.
	 * While entries are sent again after a lock wait past its bound (see {@link #noteDiskFailure}),
	 * no failure is latched yet: it throws that lock wait's last error instead while
	 * storage has not been handed every entry, and the sends go on.
	 * After an `OMP_SESSION_EXCLUSIVE=1` stop that left an entry or an owed change unsaved it throws the stop.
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
		if (stop && this.#stopLeftEntriesUnsaved(stop)) throw stop.error;
		if (this.#endedOwingChange()) throw this.#diskFailure ?? new Error("A rewrite of the session is still owed.");
		// A lock-wait window's next send carries the entries.
		if (this.#hasUnsavedEntries() && !this.#lockWait) this.#appendToCurrentSessionFile();
		else {
			const writer = this.#writer;
			if (writer?.isOpen() && !writer.getError()) writer.flushSync?.();
		}
		if (this.#diskFailure && !this.#allEntriesHandedToStorage()) throw this.#diskFailure;
		if (this.#lockWait && !this.#allEntriesHandedToStorage()) throw this.#lockWait.error;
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
	 */
	flushSyncThenConfirm(): Promise<void> | undefined {
		if (!this.#storage.defersSyncPublish) {
			this.flushSync();
			return this.#pendingWholeRewrite ? this.flush() : undefined;
		}
		let flushed: Promise<void>;
		try {
			// An unread file takes nothing synchronously: flush() reads it back first.
			if (this.#unreadFile === undefined || this.#unreadFile !== this.#sessionFile) this.flushSync();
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
			const deleted = await this.#storage.deleteSessionWithArtifactsIf(
				sessionFile,
				content => {
					// An `/annotate` draft is work in progress the session must keep.
					if (artifactsDir && hasAnnotationDraftsSync(artifactsDir, this.#header.id)) return false;
					const onDisk = parseSessionContent(content);
					return (
						!onDisk.invalidHeader &&
						onDisk.malformedRecords === 0 &&
						(onDisk.entries.slice(1) as SessionEntry[]).every(isDraftOnlyMetadataEntry)
					);
				},
				this.#deleteOptions(),
			);
			if (!deleted) {
				await this.#clearDraftOnlySessionMarker();
				this.#draftOnlySessionCleanupArmed = false;
				return;
			}
			// The delete answered for the file it removed: nothing is at the path now.
			this.#adoptDeleted(sessionFile);
			this.#durable = undefined;
			this.#forceFileCreation = false;
			this.#draftOnlySessionCleanupArmed = false;
		} catch (err) {
			if (!isEnoent(err)) {
				logger.warn("Failed to drop empty session on close", { sessionFile, error: String(err) });
			}
		}
	}

	/**
	 * Write the entries storage is missing and, while a rewrite is still owed for a change no append carries, the
	 * wanted state whole ({@link #closeOwesRewrite}); then close the append writer and,
	 * unless a clone still holds it, the store of older entry bodies, so its
	 * descriptor and disk are freed now rather than at a collection. A manager
	 * that does not persist only lets go of the store. Close a
	 * manager last: an older entry of it cannot be read once its store is
	 * closed. Rejects only while storage is still not proven to hold every
	 * entry or that whole write failed, and after an `OMP_SESSION_EXCLUSIVE=1` stop with the stop
	 * ({@link SessionExclusiveStopError}) while it does not. While a
	 * {@link dropSession} deletes the current file, this waits for the delete
	 * to settle first. A close that rejects while the store refuses this
	 * session's writes keeps the transcript (see {@link #hold}); a close that
	 * lands sends the sessions the same store refused and waits for those
	 * sends (see {@link #sendRefusedSessions}). Then, landed or not, each guard failure this manager threw that no
	 * route delivered goes to the process's sink ({@link HistoryFailureLedger}), as does any thrown after the close.
	 */
	async close(): Promise<void> {
		try {
			await this.#waitedFor(() => this.#close());
		} finally {
			this.#historyFailuresOwnerEnded = true;
			this.#historyFailures.flush();
		}
	}

	async #close(): Promise<void> {
		this.#closes++;
		await this.#pendingDrop?.settled.promise;
		if (this.#scopeLoad) await this.#scopeSettled();
		if (!this.#persist) {
			// A clone made without persistence shares its source's store.
			this.#releaseColdStore();
			this.#releaseHeldPaths();
			return;
		}
		let failed = false;
		if (this.#lockWait) await this.#awaitLockWait();
		this.#closing = true;
		try {
			await this.#closeLocked();
		} catch (error) {
			failed = true;
			// The rejection can be a repair failure that wraps the refusal
			// (SessionPersistenceIndeterminateError); the queue is where the
			// refusal itself was admitted (see #noteDiskFailure).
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
			this.#closing = false;
			this.#closeEnded = true;
			// The close's writes read older entries from the store; nothing reads them after close, also when the
			// close fails early (a marker unlink that throws). A failed close whose transcript stays (held for a
			// later send, see #hold, or kept for an owner that stays open, see seal's `keepEntries`) still reads
			// them: the store then goes when the hold ends (see #unhold), or when the entries are released (see
			// releaseRetainedEntries).
			if (!failed || (!this.#heldBasis && !this.#keepsEntries)) this.#releaseColdStore();
			else this.#closeLeftColdStore = true;
			// Closing gives up this process's ownership claim; a later write
			// reclaims it. It goes last: until the final publish has run, the
			// claim keeps the session's write fence in place, so no write of this
			// close can land after another process claimed the session. A held
			// transcript keeps the claim until it is sent (see #unhold), so its
			// send is fenced the same way.
			if (!this.#heldBasis) this.#releaseSessionClaim();
			// SQL storage deletes its lease row after the release, giving up after
			// 2 s; waiting for it lets a clean exit free the session at once. The
			// release reports its own failure, and every write settled above.
			await this.#storage.drain(this.#sessionFile).catch(() => undefined);
			this.#forgetMoveOffs();
		}
		// A close that landed: the store keeps nothing of the files this manager held that nothing else holds.
		this.#releaseHeldPaths();
		await SessionManager.#sendRefusedSessions(this.#storage, this);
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
	static async #sendRefusedSessions(storage: SessionStorage, sender: SessionManager): Promise<void> {
		const queue = SessionManager.#refusedSessions.get(SessionManager.#storeKey(storage));
		if (!queue) return;
		// A snapshot: sends change the queue as they go.
		for (const manager of Array.from(queue)) {
			if (manager !== sender && queue.has(manager)) await manager.#waitedFor(() => manager.#sendOnce());
		}
	}

	/**
	 * Send the transcript a close of this process left held under `key` on `storage` ({@link #hold}), for an open of or
	 * a switch to that key: the held manager is the session's one writer in this process, so the manager opened now
	 * would take its claim for another process's. `key` is the store's own ({@link #sessionKey}): another spelling of
	 * the path can be another session. Rejects with what the store refused while the transcript stays held. A send that
	 * finds another process's claim or writes ends the hold and writes nothing, and the caller's own claim meets them.
	 */
	static async #sendHeldTranscript(key: string, storage: SessionStorage): Promise<void> {
		const queue = SessionManager.#refusedSessions.get(SessionManager.#storeKey(storage));
		for (const manager of Array.from(queue ?? [])) {
			if (!manager.#heldBasis || manager.#sessionFile !== key) continue;
			await manager.#waitedFor(() => manager.#sendOnce());
			if (manager.#heldBasis)
				throw manager.#diskFailure ?? new Error(`${key} still lacks entries of its last close`);
			await storage.drain(key).catch(() => undefined);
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
	 * One more write of this live session after the store refused one, under its atomic persistence lock so it never
	 * overlaps a repair. While a lock-wait window is open it is the window's send, which starts there or not at all
	 * ({@link #startLockWaitSend}). Never rejects.
	 */
	async #resendRefusedEntries(): Promise<void> {
		await this.#withAtomicPersistenceLock(async () => {
			const wait = this.#lockWait;
			if (wait) {
				await this.#startLockWaitSend(wait);
				return;
			}
			const rewrite = this.#flushOwesChange();
			await this.#resendRefusedEntriesLocked();
			if (!rewrite) return;
			// While the store loads the file's directory the rewrite is only queued once that load lands.
			await this.#scopeSettled();
			await this.#pendingWholeRewrite;
		});
	}

	/**
	 * The one resend of refused entries, for a caller that holds the atomic persistence lock: the write the session's
	 * next write would make. That is the open atomic batch's publish, else the missing tail, or the whole body where
	 * the durable frontier is lost or a change no append carries is owed now ({@link #owedChange}; see
	 * {@link #appendToCurrentSessionFile}). Returns what settles once that write has, nothing when it starts none (a
	 * released session, or one with nothing left to send). Never rejects: a refusal is latched, or taken by the
	 * lock-wait window (see {@link #noteDiskFailure}), and keeps the session queued.
	 */
	#resendRefusedEntriesLocked(issuer?: LockWait): Promise<void> | undefined {
		if (this.#released || !this.#sessionFile) return undefined;
		if (!this.#owesSend()) {
			this.#followAppend();
			return undefined;
		}
		if (this.#atomicEntryBatch) {
			const baseline = this.#expiredLockWait;
			return this.#rewriteAtomically(baseline).catch(error => {
				if (error !== this.#expiredSince(baseline)?.error) this.#noteDiskFailure(error, issuer);
			});
		}
		return this.#appendToCurrentSessionFile(true, issuer);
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
	 * End the hold; a sealed session has nothing left to write, so it drops its
	 * transcript too, unless its owner sealed it with `keepEntries`.
	 */
	#unhold(): void {
		const held = this.#heldBasis !== undefined;
		this.#heldBasis = undefined;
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
	 * entry the read parsed; and the file read, as storage measured it around
	 * the read ({@link readWitness}). Never rejects.
	 */
	async #readStoredTranscript(
		parseHeader = false,
	): Promise<{ state: StoredTranscriptState; first?: FileEntry; file?: ExpectedFile }> {
		const sessionFile = this.#sessionFile;
		if (!sessionFile) return { state: { kind: "absent" } };
		const witness = readWitness(this.#storage, sessionFile);
		try {
			const { size, fingerprint, first } = await retryRacedRead(() =>
				readStoredTranscriptPass(sessionFile, this.#storage, parseHeader),
			);
			return { state: { kind: "present", size, fingerprint }, first, file: witness.end(size, false) };
		} catch (error) {
			if (!isEnoent(error)) return { state: { kind: "unread" } };
			return { state: { kind: "absent" }, file: witness.end(null, false) };
		}
	}

	/**
	 * Whether the store still holds the transcript this session's close left:
	 * absent then and now, or the same content as then. When the close could
	 * not read it, the file this session expects there and its header, the
	 * stored transcript's `first` entry.
	 */
	#storedAsLeft(left: StoredTranscriptState, now: StoredTranscriptState, first: FileEntry | undefined): boolean {
		if (left.kind === "absent") return now.kind === "absent";
		if (left.kind === "present")
			return now.kind === "present" && now.size === left.size && now.fingerprint === left.fingerprint;
		const expectedSize = this.#expected.at(this.#sessionFile)?.size ?? null;
		if (now.kind === "absent") return expectedSize === null;
		if (now.kind !== "present" || now.size !== expectedSize) return false;
		return isValidSessionHeader(first) && first.id === this.#sessionId;
	}

	/**
	 * Whether the stored transcript at `file` is this session's and holds only entries it has: all that a write which
	 * got no answer ({@link #unreadFile}) can have left there, whatever its size. Rejects when it cannot be read.
	 */
	async #storedOnlyOwn(file: string): Promise<boolean> {
		const scan = this.#foreignEntryScan();
		let whole = true;
		await visitEntriesFromFileStream(file, scan.visit, {
			onMalformedRecord: () => {
				whole = false;
			},
			storage: this.#storage,
			throwIfMissing: true,
		});
		return whole && scan.found()?.foreign.length === 0;
	}

	/** Adopt `file`, which storage measured and no write of this manager's returned: observed, or unknown where storage could not tell which file it is. */
	#adoptMeasured(file: ExpectedFile, holds: number | undefined): boolean {
		return this.#adopt(file, file.origin === "unknown" ? "unknown" : "observed", holds);
	}

	/**
	 * One send of the held transcript, only over the stored transcript the
	 * close left (see {@link #storedAsLeft}, and {@link #storedOnlyOwn} when a
	 * write before it got no answer), checked against the file the read
	 * before it found there. The store holding exactly this transcript already
	 * counts as sent. Any other stored state is another writer's and is never
	 * replaced: the hold ends with a warning. A stored file that cannot be read
	 * keeps the hold without a write. A copy appends what the file lacks
	 * instead, whatever the host changed there ({@link #appendHeld}). Never
	 * rejects: a refusal is latched and keeps the hold.
	 */
	async #sendHeld(): Promise<void> {
		const sessionFile = this.#sessionFile;
		const left = this.#heldBasis;
		if (!sessionFile || !left || this.#entriesReleased) {
			this.#unhold();
			return;
		}
		const epoch = this.#diskEpoch;
		const generation = this.#entriesGeneration;
		try {
			if (this.#keepsStored() && (await this.#storage.exists(sessionFile))) {
				await this.#appendHeld(sessionFile);
				return;
			}
			const unread = this.#unreadFile === sessionFile && !(await this.#settleUnreadFile());
			// The send is the whole file: a session read from its newest compaction's cut on needs the entries before it,
			// which its close could not read either.
			if (this.#history) await this.loadHistory();
			// When the close could not read the store, the stored header says whose transcript it holds now.
			const now = await this.#readStoredTranscript(left.kind === "unread");
			if (now.state.kind === "unread" || !now.file) return;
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
					this.#adoptMeasured(now.file, this.#revisionOf(body, sessionFile));
					this.#heldSent(body, writeToken, this.#nothingWrittenSince(epoch, generation) ? now.file : undefined);
					published = true;
					return;
				}
				if (
					!this.#storedAsLeft(left, now.state, now.first) &&
					!(unread && now.file.size !== null && (await this.#storedOnlyOwn(sessionFile)))
				)
					return this.#dropHeld("another writer changed the file");
				// The send replaces the file the read found, and only that one: a read that raced a rename found
				// none, and the send is refused.
				this.#adoptMeasured(now.file, undefined);
				const write = this.#wholeWriteOptions(sessionFile, body);
				try {
					await (this.#storage.writeLinesAtomic
						? this.#storage.writeLinesAtomic(sessionFile, body.lines, write.options)
						: this.#storage.writeTextAtomic(sessionFile, Array.from(body.lines).join(""), write.options));
					await this.#storage.drain(sessionFile);
				} catch (error) {
					if (!(error instanceof SessionWriteConflictError)) throw error;
					// A file is there after all, which a copy appends to.
					if (this.#keepsStored()) return await this.#appendHeld(sessionFile);
					const stored = await this.#readStoredTranscript();
					if (stored.file && storedIsBody(stored.state)) {
						this.#adoptMeasured(stored.file, this.#revisionOf(body, sessionFile));
						this.#heldSent(
							body,
							writeToken,
							this.#nothingWrittenSince(epoch, generation) ? stored.file : undefined,
						);
						published = true;
						return;
					}
					return this.#dropHeld("another writer changed the file");
				}
				this.#heldSent(body, writeToken, write.landed());
				published = true;
				return;
			} finally {
				this.#settleWholeWrite(writeToken, published);
			}
		} catch (error) {
			this.#noteUnanswered(sessionFile, error);
			this.#noteDiskFailure(error);
			if (isSessionStoreOutage(error)) return;
			this.#dropHeld(toError(error).message);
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
			if (!this.#entriesStored()) {
				const met: unknown = this.#diskFailure ?? error;
				this.#diskFailure = refusal;
				if (met === lacking || met instanceof SessionWriteConflictError) return;
				throw met;
			}
		}
		this.#clearDiskError();
		this.#unhold();
	}

	#heldSent(body: SessionFileBody, writeToken: WholeWriteToken, file: ExpectedFile | undefined): void {
		this.#clearDiskError();
		this.#recordPublish(body, this.#sessionFile ?? "", writeToken, file);
		this.#materializeOwnFreshBreadcrumb();
		this.#unhold();
	}

	/**
	 * End the hold with entries the store does not have, which nothing sends any more, and log how many, never what.
	 * Their number is known only while the durable frontier is of the present entries, not once a change no append
	 * carries owes the whole body. The line follows the drop, with the process that holds the session where the store
	 * names it within {@link EXCLUSIVE_STOP_HOLDER_LOOKUP_MS}.
	 */
	#dropHeld(reason: string): void {
		const durable = this.#durable;
		const dropped = {
			sessionFile: this.#sessionFile,
			reason,
			...(durable?.generation === this.#entriesGeneration
				? { entries: this.#entries.length - durable.confirmed }
				: { entriesUncounted: true }),
		};
		const lookup = this.#storage.sessionClaimHolder?.(this.#leaseId()).catch(() => undefined);
		this.#unhold();
		void (async () => {
			const holder = await Promise.race([lookup, Bun.sleep(EXCLUSIVE_STOP_HOLDER_LOOKUP_MS).then(() => undefined)]);
			logger.warn("Dropped a held session transcript", { ...dropped, holder });
		})();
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
		await this.#scheduleDiskWork(async () => {
			const hadWriter = this.#writer !== undefined;
			await this.#closeWriterHandle();
			// A file is there: past the lazy file-creation gate. By its key: after a failed load of the file, a
			// synchronous check would throw `SessionIndexScopeError` in place of the store's own failure.
			if (hadWriter || (this.#sessionFile && (await this.#storage.exists(this.#sessionFile))))
				this.#forceFileCreation = true;
		}).catch(() => undefined);
		await this.#pendingArtifactCopy?.done;
		await this.#dropIfEmptyAndNoDraft();
		// Wait for any queued backing writes (IndexedSessionStorage per-path
		// tail) to become durable so a graceful shutdown does not exit while
		// a fire-and-forget publish is still on the wire.
		await this.#scheduleDiskWork(async () => {
			await this.#storage.drain(this.#sessionFile);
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
				await this.#storage.drain(this.#sessionFile);
			}).catch(() => undefined);
		}
		// A deferring backend rejected an append while closing: append the
		// missing tail again, which needs no full rewrite.
		if (this.#sessionFile && this.#hasUnsavedEntries()) {
			await this.#healMissingEntriesAndSettle(true);
			await this.#scheduleDiskWork(async () => this.#closeWriterHandle(), { ignoreEpoch: true }).catch(
				() => undefined,
			);
		}
		const owesTerminalWrite =
			((this.#diskFailure || this.#closeOwesPublish) && this.#storage.defersSyncPublish) || this.#owesMoveOff();
		if (
			owesTerminalWrite &&
			this.#sessionFile &&
			!this.#entriesReleased &&
			// A session that stopped under OMP_SESSION_EXCLUSIVE=1 writes nothing more: another process holds its
			// file, and a signal's teardown may close it during the stop's wait.
			!this.#exclusiveStop &&
			this.#hasUnsavedEntries()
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
		const owedRewrite = this.#closeOwesRewrite();
		const owedFile = this.#sessionFile;
		const owedError = new Error("A rewrite of the session was still owed when the session closed.");
		let owedFailure: Error | undefined;
		if (owedRewrite && owedFile) {
			const operationError = this.#diskFailure ?? owedError;
			await this.#scheduleDiskWork(async () => {
				// The body is the whole file: the entries before the newest compaction's cut are read first.
				if (this.#history) await this.loadHistory(CLOSE_OWED_REWRITE_READ);
				await this.#publishAuthoritativeBody(owedFile, operationError);
			}).catch((error: unknown) => {
				owedFailure = toError(error);
			});
		}
		// A move the terminal publish made copies the artifacts to the sibling in the background: let it land.
		await this.#pendingArtifactCopy?.done;
		await this.#rejectIfStopLeftEntriesUnsaved();
		// After a terminal release the entries are gone, so a latched failure cannot be shown harmless.
		if (this.#diskFailure && (this.#entriesReleased || !this.#allEntriesHandedToStorage())) throw this.#diskFailure;
		// An owed rewrite that did not land loses the changes only it carries.
		if (owedRewrite && this.#owedChange() !== undefined) throw this.#diskFailure ?? owedFailure ?? owedError;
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
	 * Persist a workspace-directory change to the session header. Respects the
	 * lazy-persistence gate: a session with no durable output yet keeps the
	 * change in memory (the header lands with the first real write), so seeding
	 * roots at launch never materializes an empty resumable session file.
	 */
	async #persistWorkspaceDirectoriesChange(): Promise<void> {
		if (!this.#persist || !this.#sessionFile || !this.#shouldHaveSessionFile()) return;
		this.#oweRewrite();
		await this.#rewriteAtomically(this.#expiredLockWait);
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
			try {
				return fullReadSessionReducer(reducer, entries, leaf ? branchPath(leaf, byId) : [], now, query);
			} catch (error) {
				this.#recordEscapingHistoryFailure(error);
				throw error;
			}
		}
		const inputs = this.#reducerReadInputs(now);
		try {
			const record = this.#history?.record;
			if (record && (record.rules !== carryRulesDigest() || now < record.builtAt)) {
				throw new SessionHistoryNotLoadedError("read a resume record after its rules or clock changed");
			}
			return this.#reducerReads.read(
				reducer,
				inputs.entries,
				inputs.path,
				inputs.revision,
				now,
				query,
				inputs.holdsEveryEntry,
				inputs.useRecords,
				inputs.sessionId,
				inputs.history,
				inputs.stream,
			);
		} catch (error) {
			if (this.#history && error instanceof SessionHistoryNotLoadedError) this.#fence(error.message, error);
			this.#recordEscapingHistoryFailure(error);
			throw error;
		}
	}

	/**
	 * {@link readReducer}'s answer with the reducer's fold run a slice of the event loop at a time: it joins a fold of
	 * the reducer in flight, or starts one, and calls {@link readReducer} once the fold kept a state that serves it, in
	 * a step whose slice has budget, so that the read steps only the entries appended since and reads back to back do
	 * not hold the event loop as one run. A synchronous read that comes during the fold finishes the same fold. Where
	 * this manager holds every entry and the read goes past what a stored state retains, every entry is folded from
	 * `init()` the same way, its fence answered for `owner`, and the read runs again. The read answers for the session
	 * this manager held when it was called: once the manager holds another, it rejects with
	 * {@link SessionChangedDuringReadError} and reads nothing. `reducer`'s `read` reads no other reducer: a nested
	 * read throws `NestedReducerReadError`. Core only: the extension view does not answer it.
	 */
	async readReducerAsync<State, Answer, Query>(
		reducer: SessionReducer<State, Answer, Query>,
		query: Query,
		now = Date.now(),
		cache?: SessionReducerWindowCache,
		owner: FenceAnswerOwner = "caller",
	): Promise<Answer> {
		const sessionId = this.#header.id;
		const sameSession = () => {
			if (this.#header.id !== sessionId) throw new SessionChangedDuringReadError(sessionId, this.#header.id);
		};
		const read = () => {
			sameSession();
			return this.readReducer(reducer, query, now, cache);
		};
		if (cache?.fullPrefix && this.#history) {
			while (sliceExpired()) await nextSlice();
			return read();
		}
		try {
			return await this.#reducerReads.readAsync(
				reducer,
				() => {
					sameSession();
					return this.#reducerReadInputs(now);
				},
				() => this.#history === undefined,
				read,
				owner,
			);
		} catch (error) {
			this.#recordEscapingHistoryFailure(error);
			throw error;
		}
	}

	#reducerReadInputs(now: number): ReducerReadInputs {
		// Stored states match the stored prefix, not the live values a masked write leaves in memory. Never jump to a
		// compaction appended here: a partial manager keeps its loaded cut, and a whole manager folds from init().
		const records = this.storeMask() === null ? true : (this.#history?.compactionId ?? false);
		return {
			entries: this.#entries,
			path: this.#index.branchView(false),
			revision: `${this.#bodyRevision}:${this.#loadRevision}:${sessionReducersDigest()}:${records}`,
			now,
			holdsEveryEntry: this.#history === undefined,
			useRecords: () => records,
			sessionId: this.#header.id,
			history: this.#readEntries,
			stream: this.#streamEntries,
		};
	}

	/**
	 * A reducer operation's captured answer with older bodies and named mutations read only by exact stored byte
	 * ranges into an operation-local map, and a plan's stream ({@link SessionReducerStream}) read from its first stored
	 * line to the cut in windows of at most the plan's byte limit ({@link #streamStoredEntries}), once per operation
	 * while this process holds the session's writer lease and the stream and its stored lines stay as they were
	 * ({@link SessionReducerWindowCache.stream}). Never mutates `#entries`, branch, index or history load state.
	 * Storage failures throw `SessionHistoryNotLoadedError`. A refused
	 * plan or read runs one operation-local full read instead ({@link #memoryReducerFallback}), so no valid
	 * reducer-window operation is permanently refused. Memory and stored prompts share this reader; `operation` labels
	 * its logs and errors, defaulting to "memory" for existing callers. Besides the first Hindsight full-session retain
	 * ({@link readFullRetentionMessages}), memory's whole reads include a record/transcript disagreement, reported as a
	 * defect, and reads past the record's bound by design, such as a Hindsight scope's first append
	 * (`MEMORY_FIRST_APPEND` in hindsight/memory-transcript.ts). Where this manager holds every entry it answers
	 * through {@link readReducerAsync}, so `reducer`'s `read` reads no other reducer: a nested read throws
	 * `NestedReducerReadError`.
	 */
	readReducerWindow<State, Answer, Query>(
		reducer: SessionReducer<State, Answer, Query>,
		query: Query,
		planOf: (state: State, query: Query) => SessionReducerWindowPlan,
		now = Date.now(),
		cache?: SessionReducerWindowCache,
		operation = "memory",
	): Promise<Answer> {
		return this.#readReducerWindowFor(reducer, query, planOf, now, cache, operation, "caller");
	}

	/**
	 * {@link readReducerWindow} for a read only the session's automatic maintenance awaits (a memory retain cadence):
	 * the whole read a refused window runs answers its fence as {@link withMaintenanceHistory} does. Core only: the
	 * extension view does not answer it.
	 */
	readMaintenanceReducerWindow<State, Answer, Query>(
		reducer: SessionReducer<State, Answer, Query>,
		query: Query,
		planOf: (state: State, query: Query) => SessionReducerWindowPlan,
		owner: MaintenanceFenceOwner,
		now = Date.now(),
		cache?: SessionReducerWindowCache,
	): Promise<Answer> {
		return this.#readReducerWindowFor(reducer, query, planOf, now, cache, "memory", owner);
	}

	async #readReducerWindowFor<State, Answer, Query>(
		reducer: SessionReducer<State, Answer, Query>,
		query: Query,
		planOf: (state: State, query: Query) => SessionReducerWindowPlan,
		now: number,
		cache: SessionReducerWindowCache | undefined,
		operation: string,
		owner: FenceAnswerOwner,
	): Promise<Answer> {
		try {
			return await this.#readReducerWindow(reducer, query, planOf, now, cache, operation, owner);
		} catch (error) {
			this.#recordEscapingHistoryFailure(error);
			throw error;
		}
	}

	async #readReducerWindow<State, Answer, Query>(
		reducer: SessionReducer<State, Answer, Query>,
		query: Query,
		planOf: (state: State, query: Query) => SessionReducerWindowPlan,
		now: number,
		cache: SessionReducerWindowCache | undefined,
		operation: string,
		owner: FenceAnswerOwner,
	): Promise<Answer> {
		const history = this.#history;
		if (!history) return this.readReducerAsync(reducer, query, now, undefined, owner);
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
			// From the record this manager opened at, also after a compaction this process wrote: a stream reads the
			// stored lines to this history's cut and checks them against the record's proofs, which end at the cut of
			// the record that sealed them.
			state = captureSessionReducer(reducer, this.#entries, branch, now, history.sessionId, history.compactionId);
			plan = planOf(state, query);
		} catch (error) {
			if (!(error instanceof SessionHistoryNotLoadedError)) throw error;
			return answerHistoryFenceAsync(
				error,
				() =>
					this.#memoryReducerFallback(
						reducer,
						query,
						history,
						structuredCloneDeep(this.#entries),
						this.#index.leafId(),
						now,
						error,
						cache,
						operation,
					),
				owner,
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
		if (missing.length === 0 && (!plan.stream || this.#index.get(plan.stream.firstId))) {
			try {
				return reducer.read(state, now, query, read, this.#streamEntries);
			} catch (error) {
				if (!(error instanceof SessionHistoryNotLoadedError)) throw error;
				return answerHistoryFenceAsync(
					error,
					() =>
						this.#memoryReducerFallback(
							reducer,
							query,
							history,
							structuredCloneDeep(this.#entries),
							this.#index.leafId(),
							now,
							error,
							cache,
							operation,
						),
					owner,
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
		// The cell this manager shares with its snapshots and handover clones: a whole write by any of them moves every
		// stored line, also those this read reads.
		const provenance = this.#journalProvenance;
		const wholeRevision = provenance.wholeRevision;
		const current = () =>
			this.#history === history &&
			this.#bodyRevision === revision &&
			this.#index.branchView(false) === branch &&
			sessionReducersDigest() === digest &&
			this.#journalProvenance === provenance &&
			provenance.wholeRevision === wholeRevision &&
			provenance.activeWholeWrites === 0;
		const readRange = this.#storage.readBytesRange;
		if (missing.length > 0 && !readRange) {
			return fallback({ kind: "capability", reason: "storage lacks an exact range reader" });
		}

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
				bytes = await readRange!.call(this.#storage, history.file, range.start, range.bytes);
			} catch (error) {
				throw this.#historyNotLoaded(`read a ${operation} range (${toError(error).message})`);
			}
			if (!current()) throw this.#historyNotLoaded(`finish a ${operation} range after its snapshot changed`);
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
		SessionManager.#applyWindowMutations(mutations, found);
		let streamed: readonly SessionEntry[] | undefined;
		let stored: SessionReducerWindowCache["stream"];
		const stream = plan.stream;
		if (stream) {
			if (!this.#index.get(stream.firstId) && plan.byteLimit < 1) {
				return fallback({ kind: "byte-limit", reason: `${operation} ranges exceed byte limit` });
			}
			try {
				if (this.#index.get(stream.firstId)) streamed = this.#streamEntries(stream);
				else {
					const read = await this.#streamStoredEntries(
						history,
						stream,
						plan.byteLimit,
						mutations,
						current,
						operation,
						cache.stream,
					);
					streamed = read.entries;
					stored = read.stored;
				}
			} catch (error) {
				if (error instanceof ReducerStreamMismatch) return fallback(error);
				if (error instanceof SessionHistoryNotLoadedError && !this.#storage.readChunks) {
					return answerHistoryFenceAsync(
						error,
						() => fallback({ kind: "capability", reason: "storage lacks a chunked read from an offset" }),
						owner,
					);
				}
				throw error;
			}
		}
		try {
			const answer = reducer.read(
				captured,
				now,
				operationQuery,
				asked => asked.map(id => found.get(id)),
				streamed &&
					(asked => {
						if (
							asked.firstId !== stream!.firstId ||
							asked.order !== stream!.order ||
							asked.count !== stream!.count
						) {
							throw this.#historyNotLoaded(`read a ${operation} stream the plan did not name`);
						}
						return streamed;
					}),
			);
			for (const [id, entry] of found) cache.entries.set(id, entry);
			for (const { entry } of mutations) cache.entries.set(entry.id, entry);
			if (stored) cache.stream = stored;
			return answer;
		} catch (error) {
			if (!(error instanceof SessionHistoryNotLoadedError)) throw error;
			return answerHistoryFenceAsync(error, () => fallback(error), owner);
		}
	}

	/**
	 * Apply `mutations`, patch and prune records by their stored offsets, to the entries of `found` they name, in stored
	 * order, prunes before patches as a full read applies them; then complete and sanitize each entry of `found`.
	 */
	static #applyWindowMutations(
		mutations: Array<{ offset: number; entry: SessionEntry }>,
		found: Map<string, SessionEntry>,
	): void {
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
	}

	/**
	 * The entries of `stream`, a reducer window's stream, each through the stream's `keep`: those of the stored lines
	 * from the stream's first line to the cut, then those this manager holds from the cut to the stream's end. An
	 * operation answers from the stored lines its first read of the stream proved: the stored lines' entries are
	 * `held`'s, what that read took from storage, where this process still holds the session's writer lease, confirmed
	 * by the storage before that read, after it and now ({@link #heldWriterLease}), and `held` names this stream, its
	 * key, the records of `named` and the stored lines' snapshot as they are now ({@link #storedStreamIdentity});
	 * otherwise they are read and proved again ({@link #readStreamLines}). The lease is what makes that safe: while the
	 * storage confirms it no other omp process writes the session's journal (`SessionStorage.sessionClaimConfirmed`:
	 * file storage's OS lock, SQL storage's answered claim and heartbeat), and this process's own whole writes and
	 * patches move the snapshot. With them, what the operation's cache keeps of them once its read answers: nothing
	 * without a confirmed lease or an identity, or where either moved while the lines were read. A storage without a
	 * chunked read from an offset, stored lines that do not match the stream, or a stream that does not end at the
	 * record's cut among the entries this manager holds throws `SessionHistoryNotLoadedError`. Counted in
	 * {@link reducerStreams}.
	 */
	async #streamStoredEntries(
		history: SessionHistory,
		stream: SessionReducerStream,
		limit: number,
		named: readonly { offset: number; entry: SessionEntry }[],
		current: () => boolean,
		operation: string,
		held: SessionReducerWindowCache["stream"],
	): Promise<{ entries: SessionEntry[]; stored: SessionReducerWindowCache["stream"] }> {
		if (!this.#storage.readChunks) {
			throw this.#historyNotLoaded(`stream a ${operation} range (the storage reads no chunks from an offset)`);
		}
		const counts = SessionManager.reducerStreams;
		const journal = this.#journalProvenance;
		const lease = this.#heldWriterLease();
		const identity = lease && this.#storedStreamIdentity(history, stream, named);
		let kept: SessionEntry[];
		let stored: SessionReducerWindowCache["stream"];
		let started: number | undefined;
		if (
			identity !== undefined &&
			held !== undefined &&
			held.lease === lease &&
			held.journal === journal &&
			held.identity === identity
		) {
			counts.reuses++;
			kept = [...held.entries];
			stored = held;
		} else {
			started = performance.now();
			counts.reads++;
			kept = await this.#readStreamLines(history, stream, limit, named, current, operation);
			// Taken again after the read: a lease lost or given back, or a whole write or a patch of the journal, during
			// it leaves its entries unheld.
			if (
				lease !== undefined &&
				identity !== undefined &&
				this.#heldWriterLease() === lease &&
				this.#journalProvenance === journal &&
				this.#storedStreamIdentity(history, stream, named) === identity
			) {
				stored = { journal, lease, identity, entries: [...kept] };
			}
		}
		const rest = stream.count - kept.length;
		if (rest > 0) {
			const entries = this.#entries;
			if (
				entries[0]?.id !== history.cutEntry.id ||
				entries.length < rest ||
				(stream.endId !== undefined && entries[rest]?.id !== stream.endId)
			) {
				SessionManager.#refuseStream(operation, "it ends past the entries the session holds");
			}
			for (let index = 0; index < rest; index++) kept.push(stream.keep(entries[index]!, stream.order + kept.length));
		} else if (stream.endId !== undefined && stream.endId !== history.cutEntry.id) {
			SessionManager.#refuseStream(operation, "it ends before the entry the record cuts at");
		}
		if (started !== undefined) {
			counts.entries += kept.length;
			counts.milliseconds += performance.now() - started;
		}
		return { entries: kept, stored };
	}

	/**
	 * This process's writer lease on the session it holds now, while the storage confirms it held: the claim
	 * ({@link #sessionClaim}) a write or {@link claimForWriting} took through the storage's `claimSession`, not given
	 * back, on a session that owes no move off, which the storage confirms held now (`sessionClaimConfirmed`: taken,
	 * not pending, not lapsed, not lost). Undefined otherwise, and on a storage that confirms no claim. Reading takes
	 * no lease.
	 */
	#heldWriterLease(): object | undefined {
		const claim = this.#sessionClaim;
		const sessionFile = this.#sessionFile;
		if (this.#released || !this.#persist || !sessionFile || this.#owesMoveOff()) return undefined;
		if (claim?.sessionId !== this.#sessionId || claim.release === undefined) return undefined;
		return this.#storage.sessionClaimConfirmed?.(claim.sessionId, sessionFile) === true ? claim : undefined;
	}

	/**
	 * What the stored lines of `stream` give, in a reducer window of `history` that applies the records of `named`: the
	 * stream as its plan names it, with its `keep` key; each record of `named` by its stored offset and id; and the
	 * stored lines' snapshot, by the session's file, the history's file and cut, the journal's whole and patch
	 * revisions and the store mask. Undefined for a stream without a key, and while a whole write or a patch of the
	 * journal is under way: such a stream is always read.
	 */
	#storedStreamIdentity(
		history: SessionHistory,
		stream: SessionReducerStream,
		named: readonly { offset: number; entry: SessionEntry }[],
	): string | undefined {
		const journal = this.#journalProvenance;
		if (stream.key === undefined || journal.activeWholeWrites > 0 || journal.activePatches > 0) return undefined;
		return JSON.stringify([
			this.#sessionFile ?? null,
			history.file,
			history.compactionId,
			history.cutOffset,
			stream.firstId,
			stream.order,
			stream.line?.start ?? null,
			stream.line?.bytes ?? null,
			stream.proof?.sum ?? null,
			stream.proof?.end ?? null,
			stream.count,
			stream.endId ?? null,
			stream.key,
			named.map(({ offset, entry }) => [offset, entry.id]),
			journal.wholeRevision,
			journal.patchRevision,
			storeMaskEpoch(this.storeMask()),
		]);
	}

	/** Counts a reducer window's stream whose stored lines do not match its record, and refuses it. */
	static #refuseStream(operation: string, what: string): never {
		SessionManager.reducerStreams.mismatches++;
		throw new ReducerStreamMismatch(`stream a ${operation} range (${what})`);
	}

	/**
	 * The entries of the stored lines of `stream`, a reducer window's stream, from the stream's first line to the cut,
	 * read by chunked reads from an offset in windows of at most `limit` bytes. Each entry is given to the stream's
	 * `keep` as a full read holds it: the prunes and patches of the stream's own records and of `named` (the plan's
	 * records, read by id) applied, by a second read of each line one names, and completed and sanitized; of every line
	 * it keeps its id and stored range. A stored line that does not match the stream (its first entry, the count of
	 * entries, a malformed or shifted line) or a snapshot that changed throws `SessionHistoryNotLoadedError`.
	 */
	async #readStreamLines(
		history: SessionHistory,
		stream: SessionReducerStream,
		limit: number,
		named: readonly { offset: number; entry: SessionEntry }[],
		current: () => boolean,
		operation: string,
	): Promise<SessionEntry[]> {
		const storage = this.#storage;
		const counts = SessionManager.reducerStreams;
		const refuse = (what: string): never => SessionManager.#refuseStream(operation, what);
		const { file, cutOffset } = history;
		const first = stream.line;
		if (!first || first.start + first.bytes > cutOffset)
			return refuse("its first line lies outside the stored prefix");
		let heldBytes = 0;
		const hold = (bytes: number): void => {
			heldBytes += bytes;
			if (heldBytes > counts.heldBytes) counts.heldBytes = heldBytes;
		};
		/** The stored bytes of `[start, start + bytes)`, window by window; `whole.read` false once storage gives fewer. */
		async function* storedBytes(start: number, bytes: number, whole: { read: boolean }): AsyncGenerator<Uint8Array> {
			for (let at = start; at < start + bytes; at += limit) {
				const size = Math.min(limit, start + bytes - at);
				let read = 0;
				counts.windows++;
				for await (const item of storage.readChunks!(file, at, "stored", size)) {
					if (!(item instanceof Uint8Array)) continue;
					read += item.byteLength;
					counts.bytes += item.byteLength;
					hold(item.byteLength);
					yield item;
				}
				if (read !== size) {
					whole.read = false;
					return;
				}
			}
		}
		/** `chunks` as the parser takes them: each is released once the parser asks for the next, or stops. */
		async function* parsing(chunks: AsyncIterable<Uint8Array>): AsyncGenerator<Uint8Array> {
			for await (const chunk of chunks) {
				try {
					yield chunk;
				} finally {
					heldBytes -= chunk.byteLength;
				}
			}
		}
		const kept: SessionEntry[] = [];
		const lines: Array<{ id: string; start: number; bytes: number; hash: number }> = [];
		let proof = 0;
		/** The stream's own patch and prune records by their stored lines and the entries they name, never whole. */
		const records: Array<{ start: number; bytes: number; hash: number; targets: readonly string[]; prune: boolean }> =
			[];
		const isPruneRecord = (entry: SessionEntry) =>
			entry.type === "custom" && entry.customType === TOOL_RESULT_PRUNE_CUSTOM_TYPE;
		const whole = { read: true };
		let malformed = 0;
		let mismatch: string | undefined;
		try {
			await visitEntriesFromFileStream(
				file,
				parsed => {
					const line = storedSessionLine(parsed);
					if (!isRecord(parsed) || typeof parsed.id !== "string" || parsed.type === "session" || !line) {
						malformed++;
						return false;
					}
					const entry = parsed;
					const index = kept.length;
					if (index === 0 && (entry.id !== stream.firstId || line.start !== 0 || line.bytes !== first.bytes)) {
						mismatch = "its first line is not the entry the record names";
						return false;
					}
					if (index >= stream.count) {
						mismatch = "it holds more entries than the record counts";
						return false;
					}
					const start = first.start + line.start;
					const hash = storedLineHash(line);
					if (hash === undefined) {
						malformed++;
						return false;
					}
					proof = addStoredLineTerm(proof, storedLineTerm(start, line.bytes, hash));
					lines.push({ id: entry.id, start, bytes: line.bytes, hash });
					if (
						entry.type === "custom" &&
						(entry.customType === ENTRY_PATCH_CUSTOM_TYPE || entry.customType === TOOL_RESULT_PRUNE_CUSTOM_TYPE)
					) {
						records.push({
							start,
							bytes: line.bytes,
							hash,
							targets: patchedEntryIds(entry),
							prune: isPruneRecord(entry),
						});
					}
					if (entry.type === "message" && entry.message.role === "assistant")
						normalizeAssistantUsage(entry.message);
					SessionManager.#sanitizeLoadedEntry(entry);
					hold(line.bytes);
					kept.push(stream.keep(entry, stream.order + index));
					heldBytes -= line.bytes;
				},
				{
					chunks: parsing(storedBytes(first.start, cutOffset - first.start, whole)),
					maxBytes: cutOffset - first.start,
					markedRecords: history.markedRecords,
					onMalformedRecord: () => {
						malformed++;
					},
					throwIfMissing: true,
				},
			);
		} catch (error) {
			throw this.#historyNotLoaded(`stream a ${operation} range (${toError(error).message})`);
		}
		if (!current()) throw this.#historyNotLoaded(`finish a ${operation} stream after its snapshot changed`);
		if (mismatch !== undefined) refuse(mismatch);
		if (malformed > 0 || !whole.read) refuse("a malformed, shifted or short stored line");
		if (stream.proof === undefined || stream.proof.end !== cutOffset)
			refuse("no proof of its stored lines to the cut");
		if (proof !== stream.proof!.sum) refuse("stored lines other than those the record's proof names");
		const byId = new Map(lines.map((line, index) => [line.id, index]));
		// Each line a record names, with the records that name it: the plan's, which the read holds, and the stream's,
		// by their stored lines. One at a time, it and its records are read again, applied in stored order and kept,
		// so no more than one entry and the records that name it are held whole.
		const targets = new Map<
			number,
			{ named: Array<{ offset: number; entry: SessionEntry }>; stored: typeof records }
		>();
		const targetOf = (id: string) => {
			const at = byId.get(id);
			if (at === undefined) return undefined;
			let target = targets.get(at);
			if (!target) targets.set(at, (target = { named: [], stored: [] }));
			return target;
		};
		for (const mutation of named)
			for (const id of patchedEntryIds(mutation.entry)) targetOf(id)?.named.push(mutation);
		for (const record of records) for (const id of record.targets) targetOf(id)?.stored.push(record);
		/** The one entry stored at `[start, start + bytes)`, read again: refused unless it hashes as the stream read it. */
		const readAgain = async (start: number, bytes: number, hash: number): Promise<SessionEntry> => {
			const rangeRead = { read: true };
			let found: SessionEntry | undefined;
			let shifted = 0;
			try {
				await visitEntriesFromFileStream(
					file,
					parsed => {
						const line = storedSessionLine(parsed);
						if (
							found !== undefined ||
							parsed.type === "session" ||
							!line ||
							line.start !== 0 ||
							line.bytes !== bytes ||
							storedLineHash(line) !== hash
						) {
							shifted++;
							return false;
						}
						found = parsed as SessionEntry;
					},
					{
						chunks: parsing(storedBytes(start, bytes, rangeRead)),
						maxBytes: bytes,
						markedRecords: history.markedRecords,
						onMalformedRecord: () => {
							shifted++;
						},
						throwIfMissing: true,
					},
				);
			} catch (error) {
				throw this.#historyNotLoaded(`stream a ${operation} range (${toError(error).message})`);
			}
			if (shifted > 0 || !rangeRead.read || found === undefined) {
				return refuse("a patched line, or a record of it, that changed since the stream read it");
			}
			return found;
		};
		for (const at of [...targets.keys()].sort((a, b) => a - b)) {
			const { named: plan, stored } = targets.get(at)!;
			const line = lines[at]!;
			const entry = await readAgain(line.start, line.bytes, line.hash);
			if (entry.id !== line.id) refuse("a patched line that changed since the stream read it");
			hold(line.bytes);
			const target = new Map([[entry.id, entry]]);
			// Prunes before patches, each in stored order, as a full read applies them, one record held at a time.
			const steps = [
				...plan.map(mutation => ({
					offset: mutation.offset,
					prune: isPruneRecord(mutation.entry),
					held: mutation,
				})),
				...stored.map(record => ({ offset: record.start, prune: record.prune, record })),
			].sort((a, b) => (a.prune === b.prune ? a.offset - b.offset : a.prune ? -1 : 1));
			for (const step of steps) {
				if ("held" in step) {
					SessionManager.#applyWindowMutations([step.held], target);
					continue;
				}
				const { record } = step;
				const applied = await readAgain(record.start, record.bytes, record.hash);
				hold(record.bytes);
				SessionManager.#applyWindowMutations([{ offset: record.start, entry: applied }], target);
				heldBytes -= record.bytes;
			}
			kept[at] = stream.keep(entry, stream.order + at);
			heldBytes -= line.bytes;
		}
		if (!current()) throw this.#historyNotLoaded(`finish a ${operation} stream after its snapshot changed`);
		return kept;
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
		try {
			return await this.#readReducerBranchFallback(reducer, query, snapshot, now, refusal, operation);
		} catch (error) {
			this.#recordEscapingHistoryFailure(error);
			throw error;
		}
	}

	async #readReducerBranchFallback<State, Answer, Query>(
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
			throw this.#historyNotLoaded(`read a ${operation} transcript after its snapshot changed`);
		}
		if (!history) {
			return answerHistoryFence(refusal, () =>
				fullReadSessionReducer(reducer, snapshot.tail, activeBranch(snapshot.tail, snapshot.leafId), now, query),
			);
		}
		return answerHistoryFenceAsync(
			refusal,
			() =>
				this.#memoryReducerFallback(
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
				),
			"caller",
		);
	}

	/**
	 * The first Hindsight full-session retain is a deliberate exception to the memory-window byte bound: its upsert needs
	 * every message. Other whole reads use {@link readReducerWindow} or {@link readReducerBranchFallback}. Read the prefix
	 * once into this operation's own map, never into the manager, then use its cache.
	 * With the messages come the entries the manager holds (`residentTail`, from a partial open's cut on), the file
	 * order of the first of them (`residentFrom`: the count of entries before the cut, which the history load checks)
	 * and their messages' estimate versions (`messageVersions`), all taken before the read awaits, for the cache to
	 * cover. A read of the entries before the cut counts in {@link SessionManager.historyFallbacks} under `reason`, when
	 * the caller gives one.
	 */
	async readFullRetentionMessages(reason?: string): Promise<{
		messages: SessionEntry[];
		residentTail: SessionEntry[];
		residentFrom: number;
		residentVersions: Map<string, number>;
	}> {
		const residentTail = this.#entries.slice();
		const residentVersions = messageVersions(residentTail, 0, residentTail.length - 1);
		const history = this.#history;
		if (!history) {
			const messages = residentTail.filter(entry => entry.type === "message");
			return { messages, residentTail, residentFrom: 0, residentVersions };
		}
		if (reason) SessionManager.historyFallbacks[reason] = (SessionManager.historyFallbacks[reason] ?? 0) + 1;
		const tail = structuredCloneDeep(residentTail);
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
			throw this.#historyNotLoaded(`read a ${operation} transcript after its snapshot changed`);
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
			throw this.#historyNotLoaded(`read a ${operation} transcript (${toError(error).message})`);
		}
		if (
			(currentSnapshot
				? !currentSnapshot()
				: this.#history !== history ||
					this.#bodyRevision !== revision ||
					this.#index.branchView(false) !== branch) ||
			headerId !== history.sessionId
		) {
			throw this.#historyNotLoaded(`read a ${operation} transcript after its snapshot changed`);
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
	 * The file this manager expects at its session file, as storage measured it: what its next write is checked
	 * against. `undefined` while it expects no file there.
	 */
	getExpectedFile(): ExpectedFile | undefined {
		return this.#expected.at(this.#sessionFile);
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
	 * The persistence failure latched for the current session file, or
	 * `undefined`: the one a rejecting flush()/close() throws.
	 */
	getPersistenceFailure(): Error | undefined {
		return this.#diskFailure;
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
	 * Subscribe to {@link SessionPersistenceNotice}s: this session moved to a new
	 * file and keeps saving there, which the user should hear about but which is
	 * not a failure. Every notice raised before this call is replayed to the new
	 * subscriber, as {@link onPersistenceError} replays a latched failure, so each
	 * subscriber sees each notice once however late it subscribed.
	 */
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
		this.#noteUnsaved(false);
		this.#index.insert(entry);
		this.#notifyEntryAppended(entry);
		await this.#persistTitleChangeEntry(entry, { title, source, updatedAt: timestamp });
		// Keep the recent-sessions title index current so welcome-screen lookups
		// never have to content-scan this session's file.
		if (this.#persist && this.#storage instanceof FileSessionStorage) {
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
		const resolvedPath = path.resolve(sessionPath);
		const append = async (): Promise<CustomEntriesAppend> => {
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
				const holding = options?.holding;
				const opened = manager;
				// A spawn record before the opened session's newest compaction's cut is read with the entries before it, and
				// only when no newer one, asked first, lies after the cut.
				const holds = () =>
					holding === undefined ||
					holding.findLast(entryId => opened.getEntry(entryId) !== undefined) !== undefined;
				if (!(await opened.withHistory(holds))) return "no-records";
				for (const entry of entries) manager.appendCustomEntry(entry.customType, entry.data);
				await manager.flush();
				return "appended";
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
		options: CompactionAppendOptions<T> = {},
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
		const entry = compactionEntry(
			this.#freshEntryFields(),
			summary,
			shortSummary,
			firstKeptEntryId,
			tokensBefore,
			options,
		);
		let resume: ResumeRecord | undefined;
		try {
			resume = this.#resumeRecordFor(entry);
		} catch (error) {
			this.#recordEscapingHistoryFailure(error);
			throw error;
		}
		if (resume) holdResumeRecord(entry, resume);
		this.#recordEntry(entry);
		return entry.id;
	}

	/**
	 * {@link appendCompaction} for core's compaction flow, which can wait. On a manager that holds every entry, the
	 * compaction's resume record is built first, from the entries and the branch as they are at this call, a slice of
	 * the event loop at a time (`event-loop-slice`), and the compaction is then appended with it, at the leaf as it is
	 * then. Its id is taken at this call, since the record names it where the compaction keeps no entry before it; its
	 * parent, time and runtime at the append. Entries appended while the record is built are recorded and written as
	 * usual, before the compaction and after its cut. Where it kept nothing, the first later entry becomes its kept
	 * boundary, so the summary never hides entries it did not cover. OpenAI-native replay also pins a missing
	 * replay-through to the snapshot leaf, since its model-context selector ignores the ordinary kept boundary.
	 * Resolves undefined, appending nothing, where `signal` aborts, another compaction is appended, no kept boundary
	 * can preserve the snapshot and live branch, the manager is sealed or released, or its entries are replaced
	 * (a switch, a restore, a reload) before the record is built. A manager read from a compaction's cut on appends at
	 * once, as {@link appendCompaction} does, and throws its fence.
	 */
	async appendCompactionBuilt<T = unknown>(
		summary: string,
		shortSummary: string | undefined,
		firstKeptEntryId: string,
		tokensBefore: number,
		options: CompactionAppendOptions<T> = {},
		signal?: AbortSignal,
	): Promise<string | undefined> {
		if (this.#history || this.#released || this.#entriesReleased) {
			return this.appendCompaction(summary, shortSummary, firstKeptEntryId, tokensBefore, options);
		}
		const now = Date.now();
		const startedAt = this.#entries.length;
		const startedGeneration = this.#entriesGeneration;
		const startedEntries = this.#entries.slice();
		const startedPath = this.#index.branchView(false).slice();
		const startedLeaf = this.#index.leafId();
		const id = generateId(this.#takenIds());
		this.#reservedIds.add(id);
		try {
			// Session-line serialization removes accessors and caller ownership before any build callback can run.
			const draft = JSON.parse(
				stringifyDeepJson(
					compactionEntry(
						{ id, parentId: null, timestamp: "", runtime: { version: "" } },
						summary,
						shortSummary,
						firstKeptEntryId,
						tokensBefore,
						options,
					),
					{ bigintAsString: true, deep: true },
				)!,
			) as CompactionEntry;
			const originalThrough = draft.providerReplayThroughEntryId;
			const openAi = getOpenAiRemoteCompactionPayload(draft) !== undefined;
			const anthropic = getAnthropicCompactionPayload(draft.preserveData) !== undefined;
			const originalCut = resumeRecordCutIndex(startedEntries, startedPath, draft);
			if (openAi && !originalThrough) draft.providerReplayThroughEntryId = startedLeaf ?? undefined;
			return await this.#recordFirst(
				draft,
				signal,
				{
					now,
					startedAt,
					startedGeneration,
					startedPath,
					originalCut,
					originalThrough,
					openAi,
					anthropic,
				},
				(record, warning, omission) => {
					if (record) draft.resume = record;
					else delete draft.resume;
					this.#recordEntry(draft);
					if (omission === "restored-provenance") this.#omitRestoredProvenance(id);
					else if (omission) this.#omitMaskedRecord(omission, id);
					if (warning)
						logger.warn(`Compaction written without its resume record: ${warning}`, { compactionId: id });
					return id;
				},
			);
		} finally {
			this.#reservedIds.delete(id);
		}
	}

	/**
	 * Build the resume record of `draft` from snapshots of the entries and the branch, a slice of the event loop at a
	 * time, check it against the session as it is now, and `append` the compaction with it in that same synchronous
	 * step, so that no other append (a second build's among them) lands between the checks and this one; undefined,
	 * appending nothing, where the build stopped ({@link appendCompactionBuilt}). The record is left out, with a
	 * warning, where the leaf left the branch it was built for: the compaction is appended there anyway, as a
	 * synchronous append is. Where an entry before the cut changed in place meanwhile (`updateEntryBody`, a rewrite, a
	 * whole write that landed, a patch or prune recorded since, another writer's patch), or the carry rules or reducers
	 * changed, it is built once more from new snapshots. A keep-nothing cut stays at the snapshot: the first entry
	 * appended after it becomes the kept boundary. Another compaction appended since the call cancels this one.
	 * Where the second build sees another pre-cut change, the record is left out, with a warning.
	 */
	async #recordFirst(
		draft: CompactionEntry,
		signal: AbortSignal | undefined,
		start: {
			now: number;
			startedAt: number;
			startedGeneration: number;
			startedPath: readonly SessionEntry[];
			originalCut: number | undefined;
			originalThrough: string | undefined;
			openAi: boolean;
			anthropic: boolean;
		},
		append: (
			record: ResumeRecord | undefined,
			warning?: string,
			omission?: "restored-provenance" | "written-entry-epoch",
		) => string,
	): Promise<string | undefined> {
		const { now, startedAt, startedGeneration, startedPath, originalCut, originalThrough, openAi, anthropic } = start;
		const interrupted = () =>
			signal?.aborted === true ||
			this.#released ||
			this.#entriesReleased ||
			this.#entriesGeneration !== startedGeneration;
		let pinnedEntry: SessionEntry | undefined;
		const pin = (entries: readonly SessionEntry[], path: readonly SessionEntry[]): boolean => {
			if (pinnedEntry) return path.includes(pinnedEntry);
			if (entries.length <= startedAt || draft.firstKeptEntryId !== "" || originalCut !== startedAt) return true;
			const kept = entries[startedAt];
			if (!kept || !path.includes(kept)) return false;
			draft.firstKeptEntryId = kept.id;
			pinnedEntry = kept;
			return true;
		};
		for (let attempt = 1; ; attempt++) {
			delete draft.resumeLeftOut;
			delete draft.resume;
			const mask = this.storeMask();
			const epoch = storeMaskEpoch(mask);
			const reducerRevision = sessionReducerRegistryRevision();
			const reducers = sessionReducersDigest();
			const rules = carryRulesDigest();
			if (interrupted()) return undefined;
			const entries = this.#entries.slice();
			if (entries.slice(startedAt).some(entry => entry.type === "compaction")) return undefined;
			const path = this.#index.branchView(false).slice();
			if (!pin(entries, path)) return undefined;
			const watch: RecordBuildWatch = { entries, cutIndex: resumeRecordCutIndex(entries, path, draft) };
			const steps = buildResumeRecordSteps({
				...this.#resumeRecordSource(draft, entries, path, mask),
				now,
			});
			this.#recordBuildWatches.add(watch);
			try {
				const record = await runInSlices({
					next: () => (interrupted() ? { done: true, value: undefined } : steps.next()),
				});
				if (interrupted()) return undefined;
				const prepared: Pick<CompactionEntry, "resume"> = {};
				if (record) holdResumeRecord(prepared, record);
				const preparedRecord = prepared.resume;
				draft.runtime = JSON.parse(stringifyDeepJson(currentRuntimeIdentity(), { deep: true })!) as RuntimeIdentity;
				let finalReducers: string;
				let finalRules: string;
				let finalRevision: number;
				let laterChanged = false;
				let scanned = entries.length;
				for (let phase = 0; ; phase++) {
					const checkedLength = this.#entries.length;
					laterChanged ||=
						watch.cutIndex !== undefined &&
						laterChangesBeforeCut(entries, watch.cutIndex, this.#entries.slice(scanned, checkedLength));
					scanned = checkedLength;
					finalReducers = sessionReducersDigest();
					finalRules = carryRulesDigest();
					finalRevision = sessionReducerRegistryRevision();
					if (interrupted()) return undefined;
					if (this.#entries.length === checkedLength) break;
					if (phase === 1) return undefined;
				}
				draft.parentId = this.#index.leafId();
				draft.timestamp = nowIso();
				const preparedEntries = this.#entries;
				const preparedLength = preparedEntries.length;
				const preparedPath = this.#index.branchView(false).slice();
				const pathIds = preparedPath.map(entry => entry.id);
				const interveningCompaction = preparedEntries.slice(startedAt).some(entry => entry.type === "compaction");
				const branchChanged = startedPath.length > 0 && preparedPath[startedPath.length - 1] !== startedPath.at(-1);
				const pinned = pin(preparedEntries, preparedPath);
				const through = draft.providerReplayThroughEntryId;
				const missingThrough =
					through !== undefined &&
					(openAi || (anthropic && draft.firstKeptEntryId === "")) &&
					!pathIds.includes(through);
				const cutIndex = resumeRecordCutIndex(preparedEntries, preparedPath, draft);
				const cutEntryId =
					cutIndex !== undefined && cutIndex < preparedLength ? preparedEntries[cutIndex]!.id : draft.id;
				if (interrupted()) return undefined;
				const live = this.#entries;
				if (live !== preparedEntries || live.length !== preparedLength || draft.parentId !== this.#index.leafId())
					return undefined;
				if (interveningCompaction || !pinned || missingThrough) return undefined;
				if (openAi && !through && live.length > startedAt) return undefined;
				if (live.length === startedAt && originalThrough === undefined) delete draft.providerReplayThroughEntryId;
				if (!record) return append(undefined);
				if (branchChanged) return append(undefined, "the leaf left the branch it was built for");
				const changed =
					watch.changed ??
					(laterChanged
						? "a patch or prune changed an entry before its cut"
						: finalRules !== rules
							? "the carry rules changed"
							: finalReducers !== reducers || finalRevision !== reducerRevision
								? "the session reducers changed"
								: undefined);
				if (changed === undefined && cutIndex !== undefined && cutIndex === watch.cutIndex) {
					const omission = this.#recordAttachmentOmission(epoch);
					if (omission) return append(undefined, undefined, omission);
					this.#rememberRecordAttachment(draft, epoch);
					preparedRecord!.cutEntryId = cutEntryId;
					return append(preparedRecord);
				}
				if (attempt === 2 || changed === undefined) {
					return append(undefined, `${changed ?? "its cut moved"} while the record was built`);
				}
			} finally {
				this.#recordBuildWatches.delete(watch);
			}
		}
	}

	/** A change in place of `entry`, or of entries this manager cannot name, while a record is built ({@link #recordFirst}). */
	#noteEntriesChanged(what: string, entry?: SessionEntry): void {
		for (const watch of this.#recordBuildWatches) {
			if (watch.changed !== undefined) continue;
			const { cutIndex } = watch;
			if (
				entry === undefined ||
				(cutIndex !== undefined && cutIndex > 0 && watch.entries.lastIndexOf(entry, cutIndex - 1) !== -1)
			) {
				watch.changed = what;
			}
		}
	}

	/**
	 * The resume record of `compaction`, about to be appended at the leaf ({@link buildResumeRecord}), for the session
	 * the header names: each entry it copies as this manager writes the entry's line, with its patches. Undefined
	 * where this manager no longer holds its entries, and where building it fails (the record passes its size cap, an
	 * entry's line cannot be written, an extension's carry rule throws): the compaction is then written without a
	 * record, with a warning naming the cause, and a resume reads the whole session. A record left out for its size
	 * marks the compaction ({@link CompactionEntry.resumeLeftOut}), so a later compaction builds none either. A partial
	 * manager composes the previous reducer states with the intervening entries; no synthetic pre-cut core entries are
	 * reconstructed.
	 */
	#resumeRecordFor(compaction: CompactionEntry): ResumeRecord | undefined {
		if (this.#released || this.#entriesReleased) return undefined;
		const mask = this.storeMask();
		const epoch = storeMaskEpoch(mask);
		const source = this.#resumeRecordSource(compaction, this.#entries, this.#index.branchView(false), mask);
		const record = buildResumeRecord(source);
		return record && this.#attachableRecord(compaction, record, epoch);
	}

	#resumeRecordSource(
		compaction: CompactionEntry,
		entries: readonly SessionEntry[],
		path: readonly SessionEntry[],
		mask: SessionStoreMask | null,
	): ResumeRecordSource {
		const ruleIdentity = mask?.ruleIdentity ?? "off";
		return {
			sessionId: this.#header.id,
			entries,
			path,
			compaction,
			copy: entry => JSON.parse(this.#lineFor(entry, mask)) as SessionEntry,
			held: id => this.#index.get(id),
			line: id => this.#storedLines.get(id),
			leftOut: leftOut => {
				compaction.resumeLeftOut = leftOut;
			},
			holdsEveryEntry: this.#history === undefined,
			maskChanged: (entry, source) => this.#recordSourceMaskChanged(entry, source === "copy", mask, compaction.id),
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
		};
	}

	/**
	 * `record`, built for `compaction` under store mask epoch `epoch`, where the journal's provenance still vouches for
	 * it and no pending whole write of another epoch would carry it; undefined, with a warning, where not.
	 */
	#attachableRecord(compaction: CompactionEntry, record: ResumeRecord, epoch: number): ResumeRecord | undefined {
		const omission = this.#recordAttachmentOmission(epoch);
		if (omission === "restored-provenance") {
			this.#omitRestoredProvenance(compaction.id);
			return undefined;
		}
		if (omission) {
			this.#omitMaskedRecord(omission, compaction.id);
			return undefined;
		}
		this.#rememberRecordAttachment(compaction, epoch);
		return record;
	}

	#recordAttachmentOmission(epoch: number): "restored-provenance" | "written-entry-epoch" | undefined {
		if (this.#journalProvenanceInvalid()) return "restored-provenance";
		const pendingWholeToken = this.#latestPendingWholeWriteOn(this.#journalProvenance);
		if (pendingWholeToken?.bodyEpoch !== undefined && pendingWholeToken.bodyEpoch !== epoch) {
			return "written-entry-epoch";
		}
		return undefined;
	}

	#rememberRecordAttachment(compaction: CompactionEntry, epoch: number): void {
		const pendingWholeToken = this.#latestPendingWholeWriteOn(this.#journalProvenance);
		this.#recordMaskEpochs.set(compaction, {
			epoch,
			wholeRevision: this.#provenanceWholeRevision,
			...(pendingWholeToken ? { pendingWholeToken } : {}),
		});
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
	 * Entry parents must stay the same. Use {@link patchEntries} for changes it can describe.
	 * After a lock wait past its bound, the next append or {@link flush}, or a successful write by
	 * another session on the same store, retries the rewrite. After a refusal by a store that takes no
	 * write at all, it follows the first append that lands, once, and each {@link flush} sends it. After other
	 * failures, appends stay incremental until the next full rewrite carries the edits, which {@link close}
	 * makes at the latest.
	 */
	async rewriteEntries(): Promise<void> {
		this.#noteEntriesChanged("the session's entries were rewritten in place");
		this.#bodyRevision++;
		if (!this.#persist || !this.#sessionFile) {
			this.#dropSizeMarks();
			return;
		}
		// Owed before the read below, which can fail: a refused rewrite still owes it, and close writes it.
		this.#oweRewrite();
		this.#askedRevision = this.#wantedRevision;
		// The file is written whole: the entries before the newest compaction's cut are read first, and their size
		// marks drop with the rest.
		if (this.#history) {
			await this.loadHistory().catch(error => {
				this.#keptFromStorage(this.#wantedRevision, error);
				throw error;
			});
		}
		this.#dropSizeMarks();
		await this.#rewriteAtomically(this.#expiredLockWait);
	}

	/**
	 * An in-place update can make any entry smaller and appends no entry a later compaction reads, so the size marks
	 * that let compactions skip their resume records ({@link CompactionEntry.resumeLeftOut}) no longer hold.
	 */
	#dropSizeMarks(): void {
		for (const entry of this.#entries) {
			if (entry.type === "compaction" && entry.resumeLeftOut !== undefined) {
				this.updateEntryBody(entry.id, compaction => {
					delete (compaction as CompactionEntry).resumeLeftOut;
				});
			}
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
						this.#lineMaskEpochs.set(target, {
							...this.#lineMask(mask),
							wholeRevision: this.#provenanceWholeRevision,
						});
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
			if (!rewrite) {
				this.#bodyRevision++;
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
		const history = this.#history;
		if (!entry && history?.mayHoldId(id)) {
			if (this.#entryFences?.history !== history) this.#entryFences = { history, ids: [] };
			this.#entryFences.ids.push(id);
			this.#fence("read an entry before the newest compaction's cut");
		}
		return entry;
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
		const compactions = readCompactions(branch, this.#coldCutModel);
		return this.#index.branchViewFrom(coldCutPathIndex(branch, compactions), compactions, this.#bodyRevision);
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
		};
		const context = options?.transcript
			? buildSessionContext(this.#entries, this.#index.leafId(), this.#index.entriesById(), {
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
			if (!isColdEntry(entry) && SessionManager.#sanitizeLoadedEntry(entry)) changed = true;
		}
		if (changed) {
			this.#bodyRevision++;
			this.#noteEntriesChanged("stored replay metadata was stripped");
		}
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
		this.#oweRewrite();
		await this.#rewriteAtomically(this.#expiredLockWait);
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
			this.#oweRewrite();
			await this.#rewriteAtomically(this.#expiredLockWait);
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
		this.#oweRewrite();
		await this.#rewriteAtomically(this.#expiredLockWait);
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

	/** Whether the held journal entries, including off-branch entries, contain at least `minimum` messages. */
	hasLoadedMessages(minimum: number): boolean {
		let count = 0;
		for (const entry of this.#entries) {
			if (entry.type === "message" && ++count >= minimum) return true;
		}
		return count >= minimum;
	}

	/**
	 * Whether this manager holds the entry `id`, on any branch, read without the fence: false says nothing of the
	 * entries before the cut.
	 */
	hasLoadedEntry(id: string): boolean {
		return this.#index.has(id);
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
		this.#noteEntriesChanged("an entry before its cut was updated in place", entry);
		const wasCold = hydrateColdEntry(entry);
		const result = update(entry);
		if (wasCold) convertToColdEntry(entry, () => this.#openColdStore());
		return result;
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
	getConversationTip(): ConversationTip | undefined {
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
				delete copy.resume;
			}
			this.#recordEntry(copy);
		}
	}

	/** Like branch(), but also records a branch_summary of the abandoned path. */
	branchWithSummary(branchFromId: string | null, summary: string, details?: unknown, fromExtension?: boolean): string {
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
			title: this.#sessionName,
			titleSource: this.#titleSource,
			parentSession: this.#persist ? sourceSessionFile : undefined,
			additionalDirectories: this.#additionalDirectories.length > 0 ? [...this.#additionalDirectories] : undefined,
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
		this.#recordLeftSession(this.#sessionId, sourceSessionFile);
		this.#sessionId = newSessionId;
		this.#taskSiblingCandidate = undefined;
		this.#sessionName = header.title;
		this.#titleSource = header.titleSource;
		this.#titleUpdatedAt = timestamp;
		this.#reindexEntries();
		this.#resetJournalProvenance();
		// The branch is another journal that holds entries of this one under the same ids.
		this.#journal = { copiedFrom: this.#journal };
		this.#artifactManager = null;
		this.#artifactManagerSessionFile = null;
		this.#forceFileCreation = this.#persist;

		if (!this.#persist) {
			this.#sessionFile = undefined;
			carryRetainPosition(this, sourceEntries);
			this.#notifySessionFileChanged(sourceSessionFile);
			return undefined;
		}

		this.#sessionFile = newSessionFile;
		if (options?.copyArtifacts && sourceSessionFile) {
			this.#pendingArtifactCopy = {
				sessionFile: newSessionFile,
				done: copySessionArtifacts(sourceSessionFile, newSessionFile, this.#storage),
			};
		}
		this.#adoptAbsent(newSessionFile);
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
			// Nothing is expected at the new file yet: the publish lands only where no file is, and its report is
			// adopted as the manager's own file, size and all, under the store's publish lock.
			const write = manager.#wholeWriteOptions(sessionFile, body);
			try {
				await manager.#storage.writeTextAtomic(sessionFile, Array.from(body.lines).join(""), write.options);
			} catch (error) {
				if (!(error instanceof SessionWriteConflictError)) throw error;
				await manager.close();
				return { status: "owned-elsewhere" };
			}
			write.landed();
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
		manager.#header.title = sourceHeader?.title;
		manager.#header.titleSource = sourceHeader?.titleSource;
		manager.#additionalDirectories = options?.seance
			? []
			: (sourceHeader?.additionalDirectories ?? []).filter(d => d !== path.resolve(cwd));
		manager.#header.additionalDirectories =
			manager.#additionalDirectories.length > 0 ? manager.#additionalDirectories : undefined;
		if (options?.seance) manager.#header.seanceSource = path.resolve(sourcePath);
		manager.#sessionName = manager.#header.title;
		manager.#titleSource = manager.#header.titleSource;
		manager.#titleUpdatedAt = nowIso();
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
			suppressBreadcrumb?: boolean;
			throwIfMissing?: boolean;
			coldStore?: boolean;
		},
	): Promise<SessionManager> {
		return SessionManager.#open(filePath, sessionDir, storage, options, { awaitPendingAppends: true });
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
					parentSession?: string;
					suppressBreadcrumb?: boolean;
					throwIfMissing?: boolean;
					coldStore?: boolean;
			  }
			| undefined,
		internal: { awaitPendingAppends: boolean },
	): Promise<SessionManager> {
		if (internal.awaitPendingAppends) await SessionManager.#pendingAppends.get(path.resolve(filePath));
		// The probe, the freshness check and the load all read the key the load adopts (#sessionKey).
		const key = await SessionManager.#sessionKey(filePath, storage, options?.parentSession);
		await SessionManager.#sendHeldTranscript(key, storage);
		// Redis reads the header, transcript and point metadata together at #setSessionFile's fresh-read stage.
		// The constructor below only records the provisional workspace and makes its flat directory; loading uses
		// the global blob store, not cwd. `opened` then selects the final workspace from the header actually loaded.
		// Other stores retain the earlier probe and snapshot check: a streamed transcript, and one the load may read
		// from its newest compaction on, yields only its header here (its first 4 KiB); its entries are read below.
		// Such a transcript under 8 MiB whose header those bytes do not give is read whole here instead, once
		// (probeSessionFile).
		// The load's read of the file begins here, before the probe reads the bytes it may hand over.
		const witness = readWitness(storage, key);
		const probed =
			readsRefreshing(storage) && !isArchivedSessionPath(key)
				? { header: undefined, loaded: undefined, head: undefined }
				: await probeSessionFile(key, storage, {
						throwIfMissing: options?.throwIfMissing,
						digest: options?.throwIfMissing,
						tail: true,
					});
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
		// Fail-closed callers yield while probing the recorded cwd. Before
		// adoption, fingerprint the current stored bytes and title, and parse
		// again only if they differ from the snapshot parsed above. A deleted,
		// truncated, or replaced transcript, or one whose stored header changed
		// under a title slot that shows the same display bytes, then still fails
		// closed, and a stable session is read once more but parsed only once. A
		// streamed transcript was not parsed above: it streams in after the probe.
		// A transcript read from its newest compaction on reads its stored head
		// again once its windows hold the cut, and adopts the header stored then.
		const preloaded =
			probed.loaded && options?.throwIfMissing && !(await sessionSnapshotIsCurrent(storage, key, probed.loaded))
				? undefined
				: probed.loaded;
		try {
			await manager.#setSessionFile(key, {
				throwIfMissing: options?.throwIfMissing,
				newSession: { parentSession: options?.parentSession },
				preloaded,
				appendsAwaited: true,
				witness,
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

	/** How long {@link openRelocated} goes on trying a move that another process's publish lock refuses. */
	static readonly #relocateLockWaitMs = 5000;

	/**
	 * Open a session whose recorded directory `recordedCwd` is gone and move it,
	 * artifacts included, into `cwd` so it resumes from there. A move that another
	 * process's publish lock refuses past the storage's wait, leaving the session
	 * where it was, is tried again until {@link #relocateLockWaitMs} has passed since the first try.
	 * @param sessionDir Target session directory; defaults to `cwd`'s.
	 * @param options.lockWaitMs `@internal` That bound in milliseconds in place of {@link #relocateLockWaitMs}.
	 * @throws {SessionMoveRefusedError} when another live omp process writes the session.
	 * @throws {SessionLockError} when another process still holds the session's publish lock after that bound.
	 */
	static async openRelocated(
		sessionPath: string,
		recordedCwd: string,
		cwd: string,
		sessionDir?: string,
		options?: { lockWaitMs?: number },
	): Promise<SessionManager> {
		// Anchor at the missing recorded cwd: `open` otherwise falls back to the
		// launch cwd, which would make the `moveTo` below a no-op whenever the move
		// target equals it. moveTo never chdirs, so the stale cwd is only the
		// relocation source, not a directory we enter.
		const manager = await SessionManager.open(sessionPath, sessionDir, undefined, { initialCwd: recordedCwd });
		const source = manager.getSessionFile();
		const deadline = Date.now() + (options?.lockWaitMs ?? SessionManager.#relocateLockWaitMs);
		try {
			for (;;) {
				const attempt = Date.now();
				try {
					await manager.moveTo(cwd, sessionDir);
					return manager;
				} catch (error) {
					// Only a refusal that left the journal at its source is tried again: once it moved, moveTo finds the
					// session already in `cwd` and would report the refused header rewrite there as a finished move.
					if (!(error instanceof SessionLockError) || manager.getSessionFile() !== source) throw error;
					const left = deadline - Date.now();
					if (left <= 0) throw error;
					// The storage's own wait for the lock blocks the event loop: leave the loop free as long before the next try.
					await Bun.sleep(Math.min(Date.now() - attempt, left));
				}
			}
		} catch (error) {
			await manager.close();
			throw error;
		}
	}

	/**
	 * Lock-free peek for cold subagent revival: returns the recorded working
	 * directory (session header) and the latest `session_init` contract (system
	 * prompt / tools / output schema) WITHOUT taking the single-writer lock that
	 * {@link open} acquires — the caller re-opens for the actual revive. Returns
	 * null when the file can't be read; `init` is null for files written before
	 * `session_init` was recorded (no faithful contract to rebuild from). It reads
	 * what a resume reads ({@link #peekSessionInitFromTail}), and the whole file
	 * only where a resume reads it whole or the newest compaction's resume record
	 * cannot answer.
	 */
	static async peekSessionInit(
		filePath: string,
		storage: SessionStorage = defaultSessionStorage(),
	): Promise<PeekedSessionInit | null> {
		const fromTail = await SessionManager.#peekSessionInitFromTail(filePath, storage);
		if (fromTail !== undefined) return fromTail;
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
			seanceSource: header.seanceSource,
		};
	}

	/**
	 * {@link peekSessionInit} from the newest compaction's cut on, as a resume reads the session
	 * ({@link #loadTranscriptTail}): the header from the session's first 4 KiB as stored ({@link readSessionHead}), the
	 * suffix windows ({@link readTranscriptTail}), the head again, and the newest `session_init` that
	 * `core.session-facts` gives, folded from that compaction's resume record over the entries from the cut on.
	 * Undefined where a resume reads the session whole, where the head read after the windows differs from the one
	 * before them, and where the record cannot answer ({@link SessionHistoryNotLoadedError}): the caller reads the
	 * whole file. Null where a window cannot be read.
	 */
	static async #peekSessionInitFromTail(
		filePath: string,
		storage: SessionStorage,
	): Promise<PeekedSessionInit | null | undefined> {
		let head: SessionHead | undefined;
		try {
			const { size } = storage.statSync(filePath);
			if (!canReadSessionTail(storage, filePath, size)) return undefined;
			head = await readSessionHead(filePath, storage, size);
		} catch {
			// A missing or unreadable path: the whole read gives null for it.
			return undefined;
		}
		if (!head || head.header.version !== CURRENT_SESSION_VERSION) return undefined;
		const { header, titleSlot } = head;
		let tail: TranscriptTail | undefined;
		try {
			tail = await retryRacedRead(() => readTranscriptTail(storage, filePath, header, titleSlot));
		} catch {
			return null;
		}
		if (!tail) return undefined;
		// A full rewrite between the two head reads could pair one stored state's header with another's entries; the
		// whole read reads one state.
		const stored = await readSessionHead(filePath, storage, tail.size).catch(() => undefined);
		if (!stored || !Bun.deepEquals(stored, head, true)) return undefined;
		const entries = tail.entries as SessionEntry[];
		let facts: SessionFactsAnswer;
		try {
			facts = readSessionReducer(
				sessionFactsReducer,
				entries,
				activeBranch(entries),
				Date.now(),
				undefined,
				header.id,
			);
		} catch (error) {
			// The caller reads the whole file. No manager recorded this fold's fence, so nothing owes it a report.
			if (error instanceof SessionHistoryNotLoadedError) return undefined;
			throw error;
		}
		return {
			cwd: header.cwd ?? getProjectDir(),
			init: facts.sessionInit ? extractSessionInit([facts.sessionInit]) : null,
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
						if (!(err instanceof SessionMoveRefusedError) && !(err instanceof SessionLockError)) throw err;
						// Another live omp process still writes the session (the project was renamed under it), or
						// holds its publish lock past the wait: leave it there and continue as if no move were possible.
						logger.warn("Not re-rooting moved session: another omp process holds it", {
							from: breadcrumbCwd,
							to: resolvedCwd,
							reason: err.message,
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
