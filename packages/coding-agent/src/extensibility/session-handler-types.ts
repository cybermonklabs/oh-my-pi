/**
 * Session-lifecycle handler types shared by the extension runner and the hook
 * loader/runner. Both surfaces wire the same new-session / branch / navigate
 * handlers into their command contexts; this is the single source of truth.
 */
import type { LostBashResult } from "../session/bash-runner";
import type { SessionJournalView } from "../session/session-manager";

/** Handler for `ctx.newSession()` — creates (and optionally seeds) a session. */
export type NewSessionHandler = (options?: {
	parentSession?: string;
	setup?: (sessionManager: SessionJournalView) => Promise<void>;
}) => Promise<{ cancelled: boolean }>;

/** Handler for `ctx.branch()` — branches from a transcript entry. */
export type BranchHandler = (entryId: string) => Promise<{ cancelled: boolean }>;

/**
 * What `ctx.navigateTree()` answers. `lostBashResult` names a queued Bash result the navigation's flush could not
 * write when its branch summary was aborted (the cancellation keeps it out of an error); the session also shows it to
 * the person in an error notice.
 */
export interface NavigateTreeOutcome {
	cancelled: boolean;
	lostBashResult?: LostBashResult;
}

/** Handler for `ctx.navigateTree()` — navigates the session tree. */
export type NavigateTreeHandler = (targetId: string, options?: { summarize?: boolean }) => Promise<NavigateTreeOutcome>;
