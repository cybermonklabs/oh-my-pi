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

const SEEN_ROW_PREFIX = /^[ *]?(\d+)(?:-(\d+))?:/;

/**
 * Seen-line entry that no edit can anchor (lines are 1-based). An empty seen set
 * means unrestricted provenance (a `write` tag), so a snapshot whose rows are yet
 * to be delivered, or were all hidden or cut, records this instead: provenance
 * present, no source line fully shown.
 */
const NO_FULL_LINE = 0;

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
	/**
	 * The rows come from a read of the file other than the one that took the snapshot (a search): a row counts as seen
	 * only when its text is the whole line the snapshot holds at that number. So a row that shows part of its line, or
	 * a line the file no longer held when the snapshot was taken, leaves that line unseen.
	 */
	checkText?: boolean;
}

/**
 * Record a tool's rows as seen, given a snapshot {@link recordUnseenSnapshot} took. `kept` says, per line of the tool's
 * text, whether a later cut left it whole; without it nothing was cut.
 */
export function recordOutputRows(store: EditStore, files: readonly OutputRows[], kept?: readonly boolean[]): void {
	for (const { path, tag, body, at, lines, cutLines, checkText } of files) {
		if (lines) {
			store.recordSeenLines(path, tag, kept ? lines.filter((_, i) => kept[at + i]) : lines);
		} else if (checkText) {
			const rows = body.split("\n").filter((_, i) => !kept || kept[at + i]);
			const seen = rowsMatchingSnapshot(store, path, tag, rows, cutLines);
			if (seen.length > 0) store.recordSeenLines(path, tag, seen);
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

const WHITE_SPACE_UNIT = /\p{White_Space}/u;

/**
 * `text` without trailing Unicode white space, as native grep (Rust's `trim_end`) prints a line. A backward scan, one
 * test per UTF-16 unit, since every White_Space character is one unit; an end-anchored regex retries at each position
 * of an inner run and is quadratic in it.
 */
function trimEndWhiteSpace(text: string): string {
	let end = text.length;
	while (end > 0 && WHITE_SPACE_UNIT.test(text[end - 1]!)) end--;
	return end === text.length ? text : text.slice(0, end);
}

/**
 * The line numbers of the `N:text` rows whose text is the line that the snapshot tagged `tag` holds at `N`, trailing
 * white space aside. A row the tool shortened (`cutLines`), a range row, and every row of a snapshot the store no
 * longer holds count for nothing. Seen lines come from each row's own number, so `7: value` in a line's text does not
 * make it line 7.
 */
function rowsMatchingSnapshot(
	store: EditStore,
	path: string,
	tag: string,
	rows: readonly string[],
	cutLines: ReadonlySet<number> | undefined,
): number[] {
	let source: string[] | undefined;
	const seen: number[] = [];
	for (const row of rows) {
		const prefix = SEEN_ROW_PREFIX.exec(row);
		if (!prefix || prefix[2] !== undefined) continue;
		const lineNumber = Number(prefix[1]);
		if (cutLines?.has(lineNumber)) continue;
		source ??= store.byHashText(path, tag)?.split("\n") ?? [];
		const line = source[lineNumber - 1];
		if (line === undefined) continue;
		const printed = row.slice(prefix[0].length);
		// The snapshot drops the byte-order mark that a search prints on line 1.
		const shown = lineNumber === 1 ? printed.replace(/^\uFEFF/, "") : printed;
		if (trimEndWhiteSpace(shown) === trimEndWhiteSpace(line)) seen.push(lineNumber);
	}
	return seen;
}
