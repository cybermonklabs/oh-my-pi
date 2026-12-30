/**
 * The `continued` marks of the turns a continuation kept were never written because preparing them failed: a read
 * of the stored branch threw on a session whose records are partial. No write was refused and the file holds what
 * it held, so a waiter must not say a mark was not written. The turns stay kept for the next mark.
 */
export class KeptTurnMarksUnpreparedError extends Error {
	constructor(cause: unknown) {
		super(
			`The marks of the kept turns could not be prepared: ${cause instanceof Error ? cause.message : String(cause)}`,
			{ cause },
		);
		this.name = "KeptTurnMarksUnpreparedError";
	}
}
