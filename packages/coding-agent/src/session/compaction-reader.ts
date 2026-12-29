import type { CompactionEntry } from "./session-entries";

/**
 * Whether the route live at the append can start its context from `entry` (`isCompactionReadable`): undefined when
 * it can, else the refusal. {@link SessionManager.appendCompaction} asks it just before the journal holds the entry,
 * so it reads the route live then, never one read at dispatch. It must be synchronous and free of side effects.
 */
export type CompactionReader = (
	entry: Pick<CompactionEntry, "preserveData" | "method" | "fromExtension">,
) => UnreadableCompactionError | undefined;

/**
 * The route live at the append cannot start its context from what the pass produced ({@link CompactionReader}).
 * Nothing was written, so the pass falls to its next method from unchanged history. `fromExtension` marks a payload
 * a `session_before_compact` hook supplied.
 */
export class UnreadableCompactionError extends Error {
	readonly fromExtension: boolean;
	constructor(message: string, fromExtension: boolean) {
		super(message);
		this.name = "UnreadableCompactionError";
		this.fromExtension = fromExtension;
	}
}
