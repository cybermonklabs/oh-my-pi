/**
 * Signal-safe session teardown: persists the in-progress editor draft, then
 * disposes the session (which emits `session_shutdown`, cancels the session's
 * background async jobs, and closes the session manager). Shared by the TUI
 * Ctrl+C/Ctrl+D/`/exit` keypress path in `InteractiveMode.shutdown()` and by
 * the postmortem `SIGINT`/`SIGTERM`/`SIGHUP`/`uncaughtException` handlers so a
 * real kernel signal executes the exact same teardown as a keypress exit.
 *
 * Extracted (rather than inlined into `InteractiveMode`) so the callback body
 * is directly unit-testable without instantiating the full TUI stack.
 */
import { logger, type postmortem } from "@oh-my-pi/pi-utils";
import { safeErrorMessage } from "@oh-my-pi/pi-utils/type-guards";
import { throwStepErrors } from "../registry/session-close";

/** Dependencies the teardown captures at construction time. */
export interface SessionTeardownDeps {
	/** Snapshot the current editor text; called once, before disposal touches session state. */
	getDraftText: () => string;
	/**
	 * Synchronously mark the session as disposing before any awaited teardown
	 * work. This closes the async gap where deferred jobs could otherwise start
	 * after a signal requested shutdown but before `disposeSession()` begins.
	 */
	beginDispose: () => void;
	/**
	 * Persist the snapshotted draft. Called even for an empty string so a
	 * previously-persisted draft sidecar is cleared on a clean exit.
	 */
	saveDraft: (text: string) => Promise<void>;
	/**
	 * Dispose the session — emits `session_shutdown`, drains async jobs, closes
	 * the manager. Receives the postmortem reason that triggered the teardown
	 * (undefined on the keypress/`/exit` path) so `AgentSession.dispose()` can
	 * persist the real exit reason instead of the generic `"dispose"`.
	 */
	disposeSession: (reason?: postmortem.Reason) => Promise<void>;
	/**
	 * Whether the session began its dispose. A teardown that failed and left the session undisposed ended nothing (a
	 * project move refused the session's end): it is not kept, so the next call runs it again. A start that left the
	 * session undisposed was refused, and that refusal no longer holds once the dispose ended the session. Without
	 * this, every settled teardown is kept, with every error of its start.
	 */
	isDisposed?: () => boolean;
}

/**
 * Idempotent teardown: concurrent/repeat invocations share one settled
 * promise, except a failed one that left the session undisposed, which the
 * next call runs again. The optional `reason` is the postmortem reason that
 * triggered the teardown (`sigterm`, `sighup`, `uncaught_exception`, …); only
 * the FIRST call's reason is used — later callers await the same promise.
 */
export type SessionTeardown = (reason?: postmortem.Reason) => Promise<void>;

/**
 * Build a promise-memoized teardown function. The first call snapshots the
 * draft text, marks the session disposing synchronously, runs `saveDraft`
 * (draft-loss protection for `--resume`), then `disposeSession`; subsequent
 * calls await the same settled promise, so the keypress
 * `InteractiveMode.shutdown()` path and the postmortem signal callback cannot
 * double-emit `session_shutdown`, double-dispose the session's async-job
 * manager, or race each other.
 *
 * The postmortem callback forwards its `Reason` so the persisted
 * `session_exit` diagnostic carries the real trigger (`sigterm`, `sighup`,
 * `uncaught_exception`, …) instead of the generic `"dispose"` that plain
 * programmatic disposal records. First call wins: a signal arriving after a
 * keypress-initiated teardown awaits the in-flight promise and its reason
 * does not reach this teardown — by then the exit entry is already being
 * written as a normal exit. The mode's postmortem callback tells the session
 * right after this teardown's synchronous start has marked it disposing
 * (`AgentSession.markProcessEnding`, which a session not disposing ignores),
 * before `saveDraft` spends the cleanup window, so the session still keeps
 * its completed background results at once and names on stderr any it
 * could not.
 *
 * `saveDraft` failures are logged but never abort the disposal chain — a
 * draft-write error must not leak background bash/task jobs or skip the
 * extension `session_shutdown` event. Nor does a throw from `beginDispose`
 * (a session disposer's error, a project move's refusal): the draft is saved and
 * `disposeSession` runs all the same, and the teardown then rejects with what
 * `beginDispose` and `disposeSession` threw, in that order. A project move's
 * refusal ends nothing (the session's dispose is refused too), so that teardown
 * is not kept ({@link SessionTeardownDeps.isDisposed}). A move that ends while
 * the draft is saved lets the dispose end the session: the start's refusal then
 * refused nothing, and the teardown does not reject with it.
 */
export function createSessionTeardown(deps: SessionTeardownDeps): SessionTeardown {
	let pending: Promise<void> | undefined;
	const run = async (reason?: postmortem.Reason): Promise<void> => {
		const draftText = deps.getDraftText();
		let startError: { error: unknown; refused: boolean } | undefined;
		try {
			deps.beginDispose();
		} catch (error) {
			// A start that marked nothing was refused (a project move held the session's writers).
			startError = { error, refused: deps.isDisposed?.() === false };
		}
		try {
			await deps.saveDraft(draftText);
		} catch (err) {
			logger.warn("Failed to save session draft during teardown", { error: safeErrorMessage(err) });
		}
		let disposeError: { error: unknown } | undefined;
		try {
			await deps.disposeSession(reason);
		} catch (error) {
			disposeError = { error };
		}
		const errors: unknown[] = [];
		// A refused start whose end the dispose ran all the same (the move ended meanwhile) refused nothing.
		if (startError && !(startError.refused && deps.isDisposed?.() === true)) errors.push(startError.error);
		if (disposeError) errors.push(disposeError.error);
		throwStepErrors(errors, "Tearing down the session failed");
	};
	return (reason?: postmortem.Reason) => {
		if (!pending) {
			const attempt = run(reason);
			pending = attempt;
			// A refused end ended nothing: the next quit or signal tears the session down again.
			attempt.catch(() => {
				if (pending === attempt && deps.isDisposed?.() === false) pending = undefined;
			});
		}
		return pending;
	};
}
