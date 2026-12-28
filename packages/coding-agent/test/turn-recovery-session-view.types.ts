/**
 * Type-only checks of the session view recovery code holds (`RecoverySessionView` in `session/turn-recovery.ts`): it
 * reads the session and changes nothing. Every row recovery adds and every move of the branch's leaf go through
 * `RecoveryJournal`, the one writer that holds the whole session manager. Checked by `bun check`; a failure names the
 * methods that came back into the view.
 */
import type { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import type { RecoverySessionView } from "@oh-my-pi/pi-coding-agent/session/turn-recovery";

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
