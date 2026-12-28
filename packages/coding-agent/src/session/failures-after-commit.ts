/**
 * The steps that failed after a session transition committed, and the one place that shows them.
 *
 * A transition (a switch, reload, new session, branch, fork, `/btw` promotion, context reset, tree navigation or
 * move) commits at one step and keeps the session where that step took it. A step after the commit that fails does
 * not undo it and does not reject: the transition resolves as committed and reports the failure once every step ran.
 *
 * Exactly one party shows each failure. A host that passes a {@link FailuresAfterCommit} to the transition is that
 * party: the session records each failure in it and emits no notice for it, and the host shows
 * {@link FailuresAfterCommit.messages} once, after its own work for the transition (a re-render), on every exit of
 * that work. Without one, the session is that party and emits each failure as an `error` notice.
 */

/** The steps that failed after a transition committed, recorded for the host that passed it to the transition. */
export class FailuresAfterCommit {
	readonly #messages: string[] = [];

	/** One message per failed step, naming the move and the failure, in the order the steps failed. */
	get messages(): readonly string[] {
		return this.#messages;
	}

	/** Records a failure of the host's own step after the commit, such as an extension's setup of the new session. */
	add(message: string): void {
		FailuresAfterCommit.record(this, message);
	}

	/** Records a failure; the session's own path, which runs nothing a subclass overrides. */
	static record(failures: FailuresAfterCommit, message: string): void {
		failures.#messages.push(message);
	}
}

/**
 * What `error` says, whatever was thrown: the message of an `Error`, else its string form. Never throws, also for a
 * value with no string conversion (`Object.create(null)`, also as an `Error`'s message) or a getter that throws: the
 * conversion runs inside the guard, so no caller's template string converts a value that throws.
 */
export function describeThrown(error: unknown): string {
	try {
		return error instanceof Error ? String(error.message) : String(error);
	} catch {
		try {
			return Object.prototype.toString.call(error);
		} catch {
			return "an error that cannot be described";
		}
	}
}

/**
 * The message that reports a step which failed after a transition committed: `moved` names where the transition took
 * the session (`Switched to session <id>`), `transition` names the transition (`switch`).
 */
export function failureAfterCommitMessage(moved: string, transition: string, error: unknown): string {
	return `${moved}, but finishing the ${transition} failed: ${describeThrown(error)}`;
}
