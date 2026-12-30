/**
 * The AgentDrawer's incremental transcript reads: the poll loop and its
 * per-reply decision.
 *
 * Mirrors the TUI guest's contract (agent-transcript-viewer): a `null` reply
 * (timeout / session end) is transient and retryable from the same cursor; a
 * frame-level host `error` is terminal — the host replies with an unchanged
 * cursor, so retrying would loop hot without ever surfacing the failure.
 *
 * Each reply is one window of the transcript (at most a few MiB of whole
 * lines). Its `entry_patch` and `tool_result_prune` records apply, in journal
 * order, through the loop's one {@link EntryPatchReplay}, which holds every
 * entry read so far: a record set on a target from an earlier reply comes back
 * in `changed`, so the drawer shows that entry again, and a record read before
 * its target applies when the target arrives. A record is never a row.
 *
 * A host that projects a window (withheld entries, invalid summaries) sends
 * its entries with the window's own records applied, a `projectionRevision`,
 * and the next offset as `nextByte`. A reply with another revision than the
 * earlier ones, or one that ends before the offset it was asked from (the
 * transcript was replaced by a shorter one), starts the read again from byte 0;
 * the first reply of that read is published even with no row, so a replacement
 * with no visible row clears the rows shown. An entry that a record of its
 * own projected window named reaches the replay with that record's fields, so
 * the replay cannot give them back when a later entry with its id takes the
 * record: the loop then reads again from byte 0, unless that would come back to
 * the same reply (a transcript longer than one reply, 4 MiB), where it reports
 * the ids whose earlier rows keep the records' fields (`onUnrestored`, which
 * the drawer shows under the transcript) until the next read from byte 0.
 */

import {
	EntryPatchReplay,
	entryPatchTargetId,
	isReplayedRecord,
	replayedPatchesOf,
} from "@oh-my-pi/pi-utils/entry-patches";
import type { SessionEntry } from "@oh-my-pi/pi-wire";
import type { TranscriptResult } from "./client";
import { isShownEntry, repaintPatchedRows, type TranscriptLine } from "./entry-patch-rows";
import { parseJsonl } from "./jsonl";

/** What one transcript poll round decided (the drawer's effect executes it). */
export type TranscriptPollDecision =
	/** Transient failure (timeout / not yet available): keep the cursor, poll again. */
	| { action: "retry" }
	/** Terminal host error: stop polling and surface the message (prior rows stay). */
	| { action: "stop"; message: string }
	/**
	 * Rows read: advance the cursor to `newSize`, append the parsed entries, and
	 * show again the entries of earlier replies that this reply's records
	 * changed. `repeated` lists the ids of this reply's entries that a record of
	 * an earlier projected reply named in that same reply.
	 */
	| {
			action: "advance";
			newSize: number;
			carry: string;
			fresh: readonly SessionEntry[];
			changed: readonly TranscriptLine[];
			projectionRevision?: string;
			repeated?: readonly string[];
	  };

/**
 * Maps one {@link TranscriptResult} reply to a polling decision. Rows read go
 * through `patches`, the loop's replay of this transcript's records; a
 * projected reply adds to `patchedInWindow` the ids its own records name among
 * its entries.
 */
export function decideTranscriptPoll(
	reply: TranscriptResult | null,
	carry: string,
	patches: EntryPatchReplay<TranscriptLine>,
	patchedInWindow = new Set<string>(),
): TranscriptPollDecision {
	if (reply === null) return { action: "retry" };
	if (reply.kind === "error") return { action: "stop", message: reply.message };
	const parsed = parseJsonl(reply.text, carry);
	const lines: TranscriptLine[] = [];
	for (const item of parsed.items) {
		if (typeof item !== "object" || item === null) continue;
		if ("type" in item && item.type === "session") continue;
		lines.push(item as TranscriptLine);
	}
	const repeated: string[] = [];
	const ids = new Set<string>();
	for (const line of lines) {
		const id = entryPatchTargetId(line);
		if (id === undefined) continue;
		if (patchedInWindow.has(id)) repeated.push(id);
		ids.add(id);
	}
	const changed = patches.add(lines);
	if (reply.projectionRevision) {
		for (const line of lines) {
			if (!isReplayedRecord(line)) continue;
			for (const patch of replayedPatchesOf(line) ?? []) {
				if (ids.has(patch.entryId)) patchedInWindow.add(patch.entryId);
			}
		}
	}
	return {
		action: "advance",
		newSize: reply.nextByte ?? reply.newSize,
		carry: parsed.carry,
		fresh: lines.filter(isShownEntry),
		changed,
		projectionRevision: reply.projectionRevision,
		repeated: repeated.length > 0 ? repeated : undefined,
	};
}

/** What the poll loop reads from and reports to (the AgentDrawer's effect). */
export interface TranscriptPollOptions {
	/** One read of the transcript from byte `cursor` on. */
	fetch(cursor: number): Promise<TranscriptResult | null>;
	/** Every row read so far, with the fields its records set; a row a record changed is a new object. */
	onRows(rows: readonly SessionEntry[]): void;
	/** A terminal host error: the loop has stopped. */
	onError(message: string): void;
	/**
	 * The ids of rows shown that keep the fields of records naming a later entry with their id, because reading
	 * again from byte 0 would come back to the same reply; an empty list once a read from byte 0 starts.
	 */
	onUnrestored?(ids: readonly string[]): void;
	/** Whether the agent is not running; only then do unchanged polls count towards stopping. */
	quiescent(): boolean;
	intervalMs: number;
	/** Unchanged polls of a quiescent agent, with no partial line pending, before the loop stops. */
	idlePollsBeforeStop: number;
}

export interface TranscriptPoller {
	/** Start a loop that stopped idle again; a no-op while it runs, after an error, and after `dispose`. */
	resume(): void;
	/** Stop for good; a reply still in flight is dropped. */
	dispose(): void;
}

/** Poll the transcript now and every `intervalMs`, until idle, a terminal error, or `dispose`. */
export function startTranscriptPolling(options: TranscriptPollOptions): TranscriptPoller {
	let disposed = false;
	let failed = false;
	let inFlight = false;
	let cursor = 0;
	let carry = "";
	let rows: readonly SessionEntry[] = [];
	const patches = new EntryPatchReplay<TranscriptLine>();
	const patchedInWindow = new Set<string>();
	/** The projection revision of the replies read since byte 0. */
	let revision: string | undefined;
	/** The end of the reply that last made the loop read again from byte 0; a reply that starts before it does not. */
	let readAgainThrough = 0;
	/** The ids reported to `onUnrestored` since the last read from byte 0. */
	const unrestored = new Set<string>();
	/** Publish the rows of the next reply read, even none: the rows shown are from before the read from byte 0. */
	let publishNext = false;
	/** Read from byte 0 at the next poll; the rows shown stay until its reply replaces them. */
	const readAgain = (): void => {
		cursor = 0;
		carry = "";
		rows = [];
		revision = undefined;
		patches.clear();
		patchedInWindow.clear();
		publishNext = true;
		if (unrestored.size > 0) {
			unrestored.clear();
			options.onUnrestored?.([]);
		}
	};
	let idlePolls = 0;
	let timer: Timer | null = null;
	const stop = (): void => {
		if (timer !== null) {
			clearInterval(timer);
			timer = null;
		}
	};
	const poll = async (): Promise<void> => {
		if (disposed || failed || inFlight) return;
		inFlight = true;
		try {
			const from = cursor;
			const reply = await options.fetch(from);
			if (disposed) return;
			if (from > 0 && reply?.kind === "rows" && (reply.projectionRevision !== revision || reply.newSize < from)) {
				// The host projects the transcript otherwise than for the earlier replies, or the transcript is now
				// shorter than what was read of it (replaced): the earlier replies no longer apply.
				readAgainThrough = 0;
				readAgain();
				return;
			}
			const decision = decideTranscriptPoll(reply, carry, patches, patchedInWindow);
			switch (decision.action) {
				case "retry":
					return; // timeout/transient → keep polling from the same cursor
				case "stop":
					failed = true;
					stop();
					options.onError(decision.message);
					return;
				case "advance": {
					if (decision.repeated) {
						if (from >= readAgainThrough) {
							readAgainThrough = decision.newSize;
							readAgain();
							return;
						}
						console.warn(
							"collab: earlier rows keep the fields of records that name a later entry",
							decision.repeated,
						);
						for (const id of decision.repeated) unrestored.add(id);
						options.onUnrestored?.([...unrestored]);
					}
					revision = decision.projectionRevision;
					const grew = decision.newSize !== cursor;
					cursor = decision.newSize;
					carry = decision.carry;
					if (publishNext || decision.fresh.length > 0 || decision.changed.length > 0) {
						publishNext = false;
						const shown = decision.changed.length > 0 ? repaintPatchedRows(rows, decision.changed) : rows;
						rows = [...shown, ...decision.fresh];
						options.onRows(rows);
					}
					idlePolls = grew || !options.quiescent() ? 0 : idlePolls + 1;
					if (carry === "" && idlePolls >= options.idlePollsBeforeStop) stop();
					return;
				}
			}
		} finally {
			inFlight = false;
		}
	};
	const start = (): void => {
		idlePolls = 0;
		void poll();
		timer = setInterval(() => {
			void poll();
		}, options.intervalMs);
	};
	start();
	return {
		resume: () => {
			if (!disposed && !failed && timer === null) start();
		},
		dispose: () => {
			disposed = true;
			stop();
		},
	};
}
