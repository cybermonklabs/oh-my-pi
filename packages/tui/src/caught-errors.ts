/**
 * Where a catch sends an error it keeps from its caller, when the error came out of a component, an editor callback,
 * an autocomplete provider or a listener the TUI's host may not own. The coding agent records there a session-history
 * failure that a plugin's code let escape: a plugin component the TUI calls while that plugin's own code runs reaches
 * this catch without the boundary that would have recorded it. One recorder per process; with none, the error goes
 * only to the catch's own handling.
 */
let recorder: ((error: unknown) => void) | undefined;

/** Installs `record` as the recorder, and answers the function that puts the earlier one back. */
export function setCaughtErrorRecorder(record: ((error: unknown) => void) | undefined): () => void {
	const previous = recorder;
	recorder = record;
	return () => {
		if (recorder === record) recorder = previous;
	};
}

/** Hands `error`, which a catch keeps from its caller, to the recorder; a recorder that throws changes nothing. */
export function recordCaughtError(error: unknown): void {
	try {
		recorder?.(error);
	} catch {
		// The catch that called this goes on with its own handling of `error`.
	}
}
