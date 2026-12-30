/**
 * Type-only checks of the session view recovery code holds (`RecoverySessionView` in `session/turn-recovery.ts`): it
 * reads the session and changes nothing. Every row recovery adds and every move of the branch's leaf go through
 * `RecoveryJournal`, the one writer that holds the whole session manager. Checked by `bun check`; a failure names the
 * methods that came back into the view.
 */
import type { AssistantMessage } from "@oh-my-pi/pi-ai";
import type { SessionMaintenance } from "@oh-my-pi/pi-coding-agent/session/session-maintenance";
import type { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import type {
	JournalGuard,
	JournalPlace,
	RecoveryJournal,
	RecoverySessionView,
	TurnRecovery,
} from "@oh-my-pi/pi-coding-agent/session/turn-recovery";

type Assert<T extends true> = T;
/** `true`, or the methods named in `Names` that the view has. */
type Absent<Names extends keyof SessionManager> = [Extract<keyof RecoverySessionView, Names>] extends [never]
	? true
	: { inView: Extract<keyof RecoverySessionView, Names> };
type Same<A, B> = [A] extends [B] ? ([B] extends [A] ? true : { left: A; right: B }) : { left: A; right: B };

/**
 * The reads recovery makes of the session. The view has these and nothing else: a method that joins the view joins
 * this list, as a read.
 */
type Reads =
	| "buildTranscriptSinceCompaction"
	| "getBranch"
	| "getBranchFromCut"
	| "getBranchView"
	| "getEntry"
	| "getLastModelChangeRole"
	| "getLeafId"
	| "getSessionId"
	| "isHistoryLoaded"
	| "loadHistory"
	| "readReducer";

/** Leaf moves: only the journal moves the branch's leaf, in the step that reads the branch it moves. */
export type LeafMoves = Assert<Absent<"branch" | "resetLeaf">>;
/** A title write adds a `session_info` row. */
export type TitleWrite = Assert<Absent<"setSessionName">>;
/** Rows: each append, a branch summary, a durable discard, a patch or rewrite of entries, an entry's body edit. */
export type Rows = Assert<
	Absent<
		| Extract<keyof SessionManager, `append${string}`>
		| "branchWithSummary"
		| "discardEntryDurably"
		| "patchEntries"
		| "rewriteEntries"
		| "updateEntryBody"
	>
>;
/** Nothing else either: the view's methods are the reads above, each with the manager's own signature. */
export type OnlyReads = Assert<Same<keyof RecoverySessionView, Reads>>;
export type ReadSignatures = Assert<Same<RecoverySessionView, Pick<SessionManager, Reads>>>;

/**
 * The empty-stop handler takes its end's place, read as the end began: a call without one, or with an undefined place,
 * does not type-check, so no caller can leave the stored reminder out.
 */
type EmptyStopArgs = Parameters<TurnRecovery["handleEmptyAssistantStop"]>;
export type NoCallWithoutPlace = Assert<[AssistantMessage, number | undefined] extends EmptyStopArgs ? false : true>;
export type NoUndefinedPlace = Assert<undefined extends EmptyStopArgs[2] ? false : true>;
export type EmptyStopSignature = Assert<Same<EmptyStopArgs, [AssistantMessage, number | undefined, JournalPlace]>>;

/**
 * A compaction check takes its end's place too: a recovery compaction puts the failed turn back only there, and the
 * length-stop retry's reminder is stored only there.
 */
export type CompactionCheckPlace = Assert<Same<Parameters<SessionMaintenance["checkCompaction"]>[1], JournalPlace>>;
/** A leaf move is checked at its guard's place, not only for ownership ({@link RecoveryJournal.moveLeaf}). */
export type LeafMoveGuard = Assert<Same<Parameters<RecoveryJournal["moveLeaf"]>[0], JournalGuard>>;
