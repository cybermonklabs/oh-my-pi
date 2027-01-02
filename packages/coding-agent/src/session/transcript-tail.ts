/**
 * A read of a range of the display transcript's turns (`history://<id>?turns=-2`), built back from the branch's leaf.
 * The whole build reads every entry, and each cold entry of a long session parses its record for it; this read parses
 * the user messages, to count the user turns the heading names, and the entries from where the range's first turn
 * opens to the leaf. Its text is the one the whole transcript's rendering gives for the range (`transcript-view.ts`).
 */
import type { AgentMessage } from "@oh-my-pi/pi-agent-core";
import { assistantToolCallContent } from "./cold-message";
import { isUserCompanionNotice } from "./queued-messages";
import { type BuildSessionContextOptions, buildBranchContextWork } from "./session-context";
import type { SessionEntry } from "./session-entries";
import { contentToText } from "./session-history-format";
import { noTurnSelected, renderTranscriptTailWork, type TranscriptViewOptions, turnRange } from "./transcript-view";

/** Entries or messages a walk reads between two points where it may pause. */
const WALK_PAUSE_STRIDE = 32;

/**
 * The text of a read of `view`'s turns of the display transcript that `options` (with `transcript`) build of `path`,
 * as work run in slices; `undefined` where only the whole build gives it: no range of turns, a range that starts at
 * the first user turn or before it, a time window, or a build other than the whole display transcript (diagnostic,
 * collapsed or bounded). Entries are read as the walk reaches them, as in the whole build: a caller that runs the
 * loop between slices checks that none on the branch changed in place.
 */
export function* transcriptTailWork(
	path: readonly SessionEntry[],
	options: BuildSessionContextOptions,
	view: TranscriptViewOptions,
): Generator<void, string | undefined> {
	const pick = view.turns;
	if (pick === undefined || view.window !== undefined) return undefined;
	if (
		!options.transcript ||
		options.diagnosticTranscript ||
		options.collapseCompactedHistory ||
		options.transcriptHistoryMessages !== undefined ||
		options.transcriptRunningJobs !== undefined ||
		options.includeLiveTranscript
	) {
		return undefined;
	}
	const named = typeof pick === "number" ? pick : pick[0];
	if (named >= 0 && named < 2) return undefined;

	// The entries that open the user turns: user messages whose text is not blank, as the rendering counts them.
	const opens: number[] = [];
	for (let index = 0; index < path.length; index++) {
		if ((index + 1) % WALK_PAUSE_STRIDE === 0) yield;
		if (opensUserTurn(path[index]!)) opens.push(index);
	}
	const prompts = opens.length;
	if (prompts === 0) return undefined;
	const [first, last] = turnRange(pick, prompts);
	// Turn 0 and turn 1 are the whole build's: whether a turn 0 exists decides the heading of a range from turn 1.
	if (first < 2) return undefined;
	if (first > prompts || first > last) return noTurnSelected(view.title, prompts);

	const opening = opens[first - 1]!;
	let from = opening;
	while (from > 0) {
		// The build starts at the last entry before the turn's user message that gives the transcript a message other
		// than a custom one: a custom message between them may open the turn, as a companion notice opens its prompt's.
		from = otherThanCustomBefore(path, from);
		const paired = new Set(options.inFlightToolCallIds);
		for (let index = 0; index < from; index++) {
			if ((index + 1) % WALK_PAUSE_STRIDE === 0) yield;
			const entry = path[index]!;
			// A result anywhere on the branch keeps its call's block, as in the whole build.
			if (entry.type === "message" && entry.message.role === "toolResult") paired.add(entry.message.toolCallId);
		}
		const { messages } = yield* buildBranchContextWork(path.slice(from), { ...options, inFlightToolCallIds: paired });
		let before = 0;
		for (const index of opens) if (index >= from && index < opening) before++;
		const start = turnStart(messages, before);
		// A start at the first message built may lie before it: build from further back.
		if (start === undefined || (start === 0 && from > 0)) continue;
		const tail = yield* renderTranscriptTailWork(messages.slice(start), view, { prompts, before: first - 1 }, ids =>
			openCallsWork(ids, messages.slice(0, start), path, from),
		);
		return tail.text;
	}
	return undefined;
}

/** Whether `entry` opens a user turn of the display transcript: a user message whose text is not blank. */
function opensUserTurn(entry: SessionEntry): boolean {
	return (
		entry.type === "message" && entry.message.role === "user" && contentToText(entry.message.content).trim() !== ""
	);
}

/**
 * The index of the last entry before `index` that may give the display transcript a message other than a custom one
 * (role `custom`), read from fields a cold entry keeps in memory; 0 when none does.
 */
function otherThanCustomBefore(path: readonly SessionEntry[], index: number): number {
	for (let at = index - 1; at > 0; at--) {
		const entry = path[at]!;
		const other =
			entry.type === "message"
				? entry.message.role !== "custom"
				: entry.type === "compaction" || entry.type === "branch_summary";
		if (other) return at;
	}
	return 0;
}

/**
 * Where the rendering's user turn opens in `messages` when `before` user turns open in them ahead of it: at its user
 * message, or at the companion notice its rendering pairs with that message across hidden custom messages.
 * `undefined` when `messages` hold no such turn.
 */
function turnStart(messages: readonly AgentMessage[], before: number): number | undefined {
	let opening: number | undefined;
	for (let index = 0, seen = 0; index < messages.length; index++) {
		const message = messages[index]!;
		if (message.role !== "user" || contentToText(message.content).trim() === "") continue;
		if (seen++ === before) {
			opening = index;
			break;
		}
	}
	if (opening === undefined) return undefined;
	let start = opening;
	for (let index = opening - 1; index >= 0; index--) {
		const message = messages[index]!;
		if (message.role !== "custom") break;
		// The rendering pairs a companion notice with the prompt after it across hidden custom messages only; a notice is
		// hidden itself, so the first notice of such a run takes the prompt.
		if (message.attribution === "user" && isUserCompanionNotice(message)) start = index;
		else if (message.display !== false && !message.excludeFromContext) break;
	}
	return start;
}

/**
 * Of `ids`, those whose last call before the tail no result answered before it: the whole build's messages before
 * the tail are `built` (from the entry `from` on) after those of `path` before `from`. Walks back from the tail until
 * each id is decided; a turn's calls are read from its mark where the entry is cold, so no record is parsed for them.
 */
function* openCallsWork(
	ids: ReadonlySet<string>,
	built: readonly AgentMessage[],
	path: readonly SessionEntry[],
	from: number,
): Generator<void, ReadonlySet<string>> {
	const pending = new Set(ids);
	const open = new Set<string>();
	const seeResult = (id: string) => pending.delete(id);
	const seeCall = (id: string) => {
		if (pending.delete(id)) open.add(id);
	};
	let steps = 0;
	for (let index = built.length - 1; index >= 0 && pending.size > 0; index--) {
		if (++steps % WALK_PAUSE_STRIDE === 0) yield;
		const message = built[index]!;
		if (message.role === "toolResult") seeResult(message.toolCallId);
		else if (message.role === "assistant") {
			for (const block of message.content) if (block.type === "toolCall") seeCall(block.id);
		}
	}
	for (let index = from - 1; index >= 0 && pending.size > 0; index--) {
		if (++steps % WALK_PAUSE_STRIDE === 0) yield;
		const entry = path[index]!;
		if (entry.type !== "message") continue;
		if (entry.message.role === "toolResult") seeResult(entry.message.toolCallId);
		else if (entry.message.role === "assistant") {
			// A call whose id a result in the tail answers keeps its block in the whole build.
			for (const block of assistantToolCallContent(entry)) if (block?.type === "toolCall") seeCall(block.id);
		}
	}
	return open;
}
