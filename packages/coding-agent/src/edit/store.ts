/**
 * Session-scoped native edit state: full-file snapshots that mint hashline
 * tags (recorded by `read`/`search`/`write`), `CUT`/`PUT` clipboard
 * registers, and the byte-identical no-op loop guard. One store per
 * conversation ({@link ToolSession.state}); every {@link EditSession} the edit
 * tool opens shares it.
 */
import { EditStore } from "@oh-my-pi/pi-natives";
import type { ToolSession } from "../tools";
import { getToolConversationState } from "../tools/tool-state";

/** The session's store, created on first use. */
export function getEditStore(session: ToolSession): EditStore {
	const state = getToolConversationState(session);
	state.editStore ??= new EditStore();
	return state.editStore;
}

/**
 * Bytes every live read-snapshot store of this process retains, each as its native store counts it. The native addon
 * lists the stores, so the count covers every thread: a worker thread's subagent too. `null` when the loaded addon
 * (`native`, the loaded `EditStore` class unless given) cannot count them, as one built before the count existed
 * cannot: a sample then reports the gap instead of failing.
 */
export function estimateEditStoreBytes(native: typeof EditStore = EditStore): number | null {
	const count: unknown = Reflect.get(native, "processRetainedBytes");
	return typeof count === "function" ? (count.call(native) as number) : null;
}

const SEEN_ROW_PREFIX = /^[ *]?(\d+)(?:-(\d+))?:/;

/**
 * Seen-line entry that no edit can anchor (lines are 1-based). An empty seen set
 * means unrestricted provenance (a `write` tag), so a snapshot whose rows are yet
 * to be delivered, or were all hidden or cut, records this instead: provenance
 * present, no source line fully shown.
 */
export const NO_FULL_LINE = 0;

/**
 * Snapshot a file a tool is about to show: `text`, or its content on disk. No line counts as seen until the rows are
 * recorded, so a call that fails first leaves none editable.
 */
export function recordUnseenSnapshot(store: EditStore, path: string, text?: string): string | null {
	return text === undefined
		? store.recordSnapshotFile(path, [NO_FULL_LINE])
		: store.recordSnapshot(path, text, [NO_FULL_LINE]);
}

/** One file's rows in a tool's output. */
export interface OutputRows {
	path: string;
	tag: string;
	/** `N:text` rows with the header above them, or raw text when `lines` is set. */
	body: string;
	/** The 0-based line of the tool's text that `body` starts on. */
	at: number;
	/** The source line of each row of a raw `body`, which prints no numbers. */
	lines?: number[];
	/** Numbered rows the tool itself shortened. */
	cutLines?: ReadonlySet<number>;
}

/**
 * Record a tool's rows as seen, given a snapshot {@link recordUnseenSnapshot} took. `kept` says, per line of the tool's
 * text, whether a later cut left it whole; without it nothing was cut.
 */
export function recordOutputRows(store: EditStore, files: readonly OutputRows[], kept?: readonly boolean[]): void {
	for (const { path, tag, body, at, lines, cutLines } of files) {
		if (lines) {
			store.recordSeenLines(path, tag, kept ? lines.filter((_, i) => kept[at + i]) : lines);
		} else if (!kept && !cutLines?.size) {
			store.recordSeenLinesFromBody(path, tag, body);
		} else {
			const whole = body.split("\n").filter((row, i) => {
				if (kept && !kept[at + i]) return false;
				const prefix = cutLines?.size ? SEEN_ROW_PREFIX.exec(row) : null;
				return !prefix || !(cutLines?.has(Number(prefix[1])) || cutLines?.has(Number(prefix[2])));
			});
			store.recordSeenLinesFromBody(path, tag, whole.join("\n"));
		}
	}
}
