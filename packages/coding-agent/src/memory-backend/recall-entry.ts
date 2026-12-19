/**
 * Keeps a transcript's first-turn memory recall with the transcript.
 *
 * The recall block becomes part of the system prompt, so it is history: a
 * session resumed in a new process sends the block it was sent with instead of
 * recalling again from a memory store that has changed since, which would
 * change the prompt bytes and miss every provider prompt-cache entry built on
 * them. Backends that can look memories up again also record which memories
 * the block holds, so a resume can report what changed since as a new message
 * rather than rewriting the block.
 */
import { isRecord, once } from "@oh-my-pi/pi-utils";
import { SYSTEM_PROMPT_CUSTOM_TYPE } from "../session/append-only-system-prompt";
import { setOwnField } from "../session/cold-entries";
import type { SessionEntry, SessionInitEntry } from "../session/session-entries";
import type { SessionHistoryNotLoadedError } from "../session/session-history-error";
import type { SessionManager } from "../session/session-manager";
import { pastReducerBound, type SessionReducer } from "../session/session-reducers";
import type { MemoryBackendId } from "./types";

export const MEMORY_RECALL_ENTRY_TYPE = "memory_recall";

/**
 * Whether `backend` recalls into the conversation (Hindsight, Mnemopi): only then is a transcript's recall the
 * conversation's own, which the session sends again ({@link findConversationRecall}).
 */
export function recallsIntoConversation(backend: MemoryBackendId): boolean {
	return backend === "hindsight" || backend === "mnemopi";
}

/**
 * Hidden message reporting what changed in a reused recall's memories. Its details
 * ({@link MemoryRecallChangesDetails}) carry the memories still current, so the
 * report and its bookkeeping reach the transcript together, only once delivered.
 * The session keeps every report the reused recall carries ({@link findDeliveredRecallChanges}),
 * and a model call whose context holds no message with a report's text (a compaction
 * summarized it, a branch it is not on) sends that report again after its newest content.
 */
export const MEMORY_RECALL_CHANGES_MESSAGE_TYPE = "memory-recall-changes";

/** A {@link MEMORY_RECALL_CHANGES_MESSAGE_TYPE} message's text and its backend's details. */
export interface RecallChangesReport {
	content: string;
	details: unknown;
}

/**
 * Hidden message carrying a recall that first succeeded after the conversation's prompt had been
 * sent without one: delivered after the turn's newest content instead of as a new system block, so
 * the cached prompt holds. The session keeps that recall as the conversation's own
 * (`AgentSession.memoryRecall`): a model call whose context holds no such message with it (a
 * branch the message is not on, a compaction that summarized it, an older recall in its place) sends
 * it again after its newest content, a resume does not add it to the system prompt, and a prompt
 * rebuild asks the backend to leave it out of the memory instructions (`recallDelivered`).
 */
export const MEMORY_RECALL_MESSAGE_TYPE = "memory-recall";

/** One memory in a recall block, as last reported to the model. */
export interface RecalledMemory {
	id: string;
	/** The memory's text as the model last saw it: the recall preview, clipped. */
	text: string;
	/** The block's token budget cut this memory: `text` is the visible prefix only. */
	cut?: true;
}

export interface PersistedRecall {
	/** Recall block, `""` when the recall found nothing. */
	text: string;
	/** Memories the block holds that are still current as far as the model knows. */
	memories: RecalledMemory[];
}

/** Details of a {@link MEMORY_RECALL_CHANGES_MESSAGE_TYPE} message. */
export interface MemoryRecallChangesDetails {
	scope: string;
	/** The reused recall's memories still current after the report. */
	memories: RecalledMemory[];
}

interface MemoryRecallEntryData extends PersistedRecall {
	version: 1;
	/**
	 * Backend and memory banks the recall read. A recall is only restored into
	 * the same scope, so a backend switch or a cwd move never carries one
	 * project's memories into another.
	 */
	scope: string;
}

function isRecalledMemories(value: unknown): value is RecalledMemory[] {
	return (
		Array.isArray(value) &&
		value.every(
			memory =>
				typeof memory === "object" &&
				memory !== null &&
				"id" in memory &&
				typeof memory.id === "string" &&
				"text" in memory &&
				typeof memory.text === "string" &&
				(!("cut" in memory) || memory.cut === true),
		)
	);
}

function isMemoryRecallEntryData(data: unknown): data is MemoryRecallEntryData {
	return (
		typeof data === "object" &&
		data !== null &&
		"version" in data &&
		data.version === 1 &&
		"scope" in data &&
		typeof data.scope === "string" &&
		"text" in data &&
		typeof data.text === "string" &&
		"memories" in data &&
		isRecalledMemories(data.memories)
	);
}

function isMemoryRecallChangesDetails(details: unknown): details is MemoryRecallChangesDetails {
	return (
		typeof details === "object" &&
		details !== null &&
		"scope" in details &&
		typeof details.scope === "string" &&
		"memories" in details &&
		isRecalledMemories(details.memories)
	);
}

/** The recall `entry` records ({@link MEMORY_RECALL_ENTRY_TYPE}) with the scope it read; undefined for any other entry. */
function recordedRecall(entry: SessionEntry): MemoryRecallEntryData | undefined {
	return entry.type === "custom" &&
		entry.customType === MEMORY_RECALL_ENTRY_TYPE &&
		isMemoryRecallEntryData(entry.data)
		? entry.data
		: undefined;
}

/**
 * The newest recall `branch` recorded with the text `text` at or before `from`, since its last context reset;
 * undefined without one.
 */
function newestRecordedRecall(
	branch: readonly SessionEntry[],
	text: string,
	from: number,
): MemoryRecallEntryData | undefined {
	for (let index = from; index >= 0; index--) {
		const entry = branch[index];
		if (entry.type === "reset_boundary") return undefined;
		const recall = recordedRecall(entry);
		if (recall?.text === text) return recall;
	}
	return undefined;
}

/**
 * The recall the hidden {@link MEMORY_RECALL_MESSAGE_TYPE} message at `index` of `branch` carries, unless it is
 * another scope's than `scope` (any is taken without it): the newest recall recorded before it with its text, since
 * the last context reset, read another scope. Undefined for any other entry. The message names no scope; the backend
 * records the recall it carries, with the scope it read, when it adopts it, and one no record names (a backend that
 * records none) is not another scope's.
 */
function hiddenRecallOf(
	branch: readonly SessionEntry[],
	index: number,
	scope: (() => string | undefined) | undefined,
): string | undefined {
	const message = branch[index];
	if (
		message.type !== "custom_message" ||
		message.customType !== MEMORY_RECALL_MESSAGE_TYPE ||
		typeof message.content !== "string"
	) {
		return undefined;
	}
	if (!scope) return message.content;
	const recorded = newestRecordedRecall(branch, message.content, index - 1);
	return recorded === undefined || recorded.scope === scope() ? message.content : undefined;
}

/**
 * The latest recall for `scope` on the current branch that a turn followed, with the
 * memories still current per the latest change report delivered after it. Undefined
 * when the branch needs a fresh recall: none was recorded since the last context
 * reset, or no turn followed one (a branch that edits the first prompt asks a
 * different question).
 */
export function findPersistedRecall(
	sessionManager: Pick<SessionManager, "getBranch">,
	scope: string,
): PersistedRecall | undefined {
	const entries: SessionEntry[] = sessionManager.getBranch();
	let turnFollowed = false;
	let reported: RecalledMemory[] | undefined;
	for (let index = entries.length - 1; index >= 0; index--) {
		const entry = entries[index];
		if (entry.type === "reset_boundary") return undefined;
		if (entry.type === "message") {
			turnFollowed = true;
		} else if (entry.type === "custom_message" && entry.customType === MEMORY_RECALL_CHANGES_MESSAGE_TYPE) {
			if (reported === undefined && isMemoryRecallChangesDetails(entry.details) && entry.details.scope === scope) {
				reported = entry.details.memories;
			}
		} else if (turnFollowed) {
			const recall = recordedRecall(entry);
			if (recall?.scope === scope) return { text: recall.text, memories: reported ?? recall.memories };
		}
	}
	return undefined;
}

/** Records a fresh recall. */
export function persistRecall(
	sessionManager: Pick<SessionManager, "appendCustomEntry">,
	scope: string,
	recall: PersistedRecall,
): void {
	sessionManager.appendCustomEntry(MEMORY_RECALL_ENTRY_TYPE, {
		version: 1,
		scope,
		text: recall.text,
		memories: recall.memories,
	} satisfies MemoryRecallEntryData);
}

/**
 * The recall the branch delivered as a hidden {@link MEMORY_RECALL_MESSAGE_TYPE} message since its last context reset:
 * the newest one, or with `scope`, the scope the live backend's recall reads (read once, only when the branch holds a
 * hidden recall), the newest one of that scope. The sign that a recall the backend reuses went out as a hidden message.
 */
export function findDeliveredRecall(
	branch: readonly SessionEntry[],
	scope?: () => string | undefined,
): string | undefined {
	const live = scope && once(scope);
	for (let index = branch.length - 1; index >= 0; index--) {
		if (branch[index].type === "reset_boundary") return undefined;
		const hidden = hiddenRecallOf(branch, index, live);
		if (hidden !== undefined) return hidden;
	}
	return undefined;
}

/**
 * The recall a conversation carries since its last context reset, and how it rides: as a hidden
 * {@link MEMORY_RECALL_MESSAGE_TYPE} message, or as the system prompt's own last block, as a recall
 * the conversation's first request sent goes out. A prompt build leaves it out of the memory
 * instructions (`recallDelivered`) and, for a block, appends it after the prompt as that block.
 */
export interface ConversationRecall {
	text: string;
	hidden: boolean;
}

/**
 * `blocks` with `recall` as its own last block ({@link ConversationRecall}): `blocks` itself when it ends
 * with that block already, else a copy with the block appended.
 */
export function appendRecallBlock(blocks: string[], recall: string): string[] {
	return blocks.at(-1) === recall ? blocks : [...blocks, recall];
}

/**
 * The recall a loaded transcript's branch leaves the conversation carrying ({@link ConversationRecall}), of `scope`, the
 * scope the live backend's recall reads (read once, only when the branch holds a recall): the newest one of that scope
 * it delivered as a hidden message since its last context reset, else the newest recall of that scope it recorded since
 * then that a turn followed, whose request sent it as the system prompt's last block. Undefined without one, and when
 * that recall found nothing. Another backend's, bank's or server's recall is not the conversation's: that backend
 * recalls afresh.
 */
export function findConversationRecall(
	branch: readonly SessionEntry[],
	scope: () => string | undefined,
): ConversationRecall | undefined {
	const live = once(scope);
	let turnFollowed = false;
	for (let index = branch.length - 1; index >= 0; index--) {
		const entry = branch[index];
		if (entry.type === "reset_boundary") return undefined;
		if (entry.type === "message") {
			turnFollowed = true;
			continue;
		}
		const hidden = hiddenRecallOf(branch, index, live);
		if (hidden !== undefined) return { text: hidden, hidden: true };
		const recall = turnFollowed ? recordedRecall(entry) : undefined;
		if (recall && recall.scope === live()) return recall.text ? { text: recall.text, hidden: false } : undefined;
	}
	return undefined;
}

/**
 * The {@link MEMORY_RECALL_CHANGES_MESSAGE_TYPE} reports of `scope`, the scope the live backend's recall reads (read
 * once, only when the branch holds a recall or a report), the branch delivered for the recall it reuses: every one
 * since the newest recall of that scope it recorded or its last context reset, oldest first, each text once. A loaded
 * transcript's reports, and those before a reused recall's new one; another scope's reports report on another recall.
 */
export function findDeliveredRecallChanges(
	branch: readonly SessionEntry[],
	scope: () => string | undefined,
): RecallChangesReport[] {
	const live = once(scope);
	const start =
		branch.findLastIndex(entry => {
			if (entry.type === "reset_boundary") return true;
			const recall = recordedRecall(entry);
			return recall !== undefined && recall.scope === live();
		}) + 1;
	const reports: RecallChangesReport[] = [];
	const seen = new Set<string>();
	for (let index = start; index < branch.length; index++) {
		const entry = branch[index];
		if (
			entry.type !== "custom_message" ||
			entry.customType !== MEMORY_RECALL_CHANGES_MESSAGE_TYPE ||
			typeof entry.content !== "string" ||
			seen.has(entry.content) ||
			!isMemoryRecallChangesDetails(entry.details) ||
			entry.details.scope !== live()
		) {
			continue;
		}
		seen.add(entry.content);
		reports.push({ content: entry.content, details: entry.details });
	}
	return reports;
}

/**
 * Whether `text` is a recall the branch recorded since its last context reset, of whichever scope: a stored prompt
 * whose last block it is carries that recall as its own block.
 */
export function isRecordedRecall(branch: readonly SessionEntry[], text: string): boolean {
	return newestRecordedRecall(branch, text, branch.length - 1) !== undefined;
}

/**
 * A memory backend's `instructions` without `recall`, the recall the conversation carries itself
 * ({@link ConversationRecall}), as a hidden message or as the prompt's own last block, where they carry it verbatim:
 * the fallback for a backend that ignores `recallDelivered`. A backend that re-renders its recall, as Mnemopi cuts its
 * own to the current token budget on every render, may carry text this search misses, so it leaves the recall out
 * itself.
 */
export function withoutDeliveredRecall(instructions: string | undefined, recall: string): string | undefined {
	if (!instructions || !recall) return instructions;
	const index = instructions.lastIndexOf(recall);
	if (index < 0) return instructions;
	const rest = `${instructions.slice(0, index).trimEnd()}${instructions.slice(index + recall.length)}`.trim();
	return rest || undefined;
}

/** A recall {@link recallReducer} holds: its text and memories, the newest change report after it, its place. */
interface HeldRecall {
	text: string;
	memories: RecalledMemory[];
	report?: RecalledMemory[];
	at: number;
}

/** What {@link recallReducer} holds of one scope since the last context reset. */
interface RecallScopeState {
	/** The newest recall of the scope, and whether a message followed it. */
	newest?: HeldRecall;
	newestFollowed: boolean;
	/** The newest recall of the scope a message followed, where the newest is not followed yet. */
	followed?: HeldRecall;
	/** The scope's change reports since its newest recall, oldest first, each text once. */
	reports: RecallChangesReport[];
	/** The newest hidden recall message the newest recall of its text, of this scope, resolves. */
	hidden?: { text: string; at: number };
}

/** Bits of {@link RecallState.seen}. */
const SEEN_BITS = 4096;
/** The bits each text sets in {@link RecallState.seen}. */
const SEEN_HASHES = 7;

/** The {@link SEEN_HASHES} bits of `text`: 16-bit words of its SHA-256, each taken below {@link SEEN_BITS}. */
function seenBits(text: string): number[] {
	const digest = new Uint8Array(new Bun.CryptoHasher("sha256").update(text).digest());
	const bits: number[] = [];
	for (let index = 0; index < SEEN_HASHES; index++) {
		bits.push(((digest[index * 2]! << 8) | digest[index * 2 + 1]!) % SEEN_BITS);
	}
	return bits;
}

/** `seen` with each of `texts` added; `seen` itself when `texts` is empty. */
function addSeen(seen: string | undefined, texts: readonly string[]): string | undefined {
	if (texts.length === 0) return seen;
	const filter = seen === undefined ? new Uint8Array(SEEN_BITS / 8) : Buffer.from(seen, "base64");
	for (const text of texts) for (const bit of seenBits(text)) filter[bit >> 3]! |= 1 << (bit & 7);
	return Buffer.from(filter).toString("base64");
}

/** Whether `seen` may hold `text`: false only for a text never added to it. */
function maySee(seen: string | undefined, text: string): boolean {
	if (seen === undefined) return false;
	const filter = Buffer.from(seen, "base64");
	return seenBits(text).every(bit => (filter[bit >> 3]! & (1 << (bit & 7))) !== 0);
}

/** Whether `seen` is a filter as {@link addSeen} writes it. */
function isSeen(seen: unknown): seen is string {
	if (typeof seen !== "string") return false;
	const filter = Buffer.from(seen, "base64");
	return filter.length === SEEN_BITS / 8 && filter.toString("base64") === seen;
}

/**
 * What a fold from `init()` (over every entry, or since a context reset) knows of the texts {@link RecallState.seen}
 * holds, from which it answers the reads that {@link RecallState.unknown} fences on a stored state.
 */
interface DisplacedRecalls {
	/** By text moved out of {@link RecallState.texts}, the scope of the newest recall recorded with it. */
	scopes: Record<string, string>;
	/** By scope, the newest hidden recall message of that scope whose text had moved out. */
	hidden: Record<string, { text: string; at: number }>;
	/** The newest hidden recall message whose text the filter holds by a false hit: no recall recorded it. */
	unresolved?: { text: string; at: number };
}

/** State of {@link recallReducer}: the branch's recalls since its last context reset, as the recall readers read them. */
export interface RecallState {
	/** Entries folded: the place of each held recall and message. */
	at: number;
	scopes: Record<string, RecallScopeState>;
	/**
	 * By text of each recall a role held at the newest recall's step (a scope's newest, or the newest one a message
	 * followed), the scope of the newest recall recorded with it.
	 */
	texts: Record<string, string>;
	/**
	 * A Bloom filter, base64, of every recall text a recall's step moved out of {@link texts} since the last context
	 * reset: a text in neither was never recorded. Absent until one moves. It follows the entries alone, so a record
	 * built on the previous record holds the filter a record built from every entry holds.
	 */
	seen?: string;
	/** The newest hidden recall message, of any scope. */
	newestHidden?: { text: string; at: number };
	/** The newest hidden recall message no recorded recall resolves: of every scope. */
	unresolved?: { text: string; at: number };
	/**
	 * The place of the newest hidden recall message whose text {@link seen} may hold and {@link texts} does not: every
	 * fold sets it alike, and only {@link displaced} tells its scope, so a stored state fences the reads it may answer.
	 */
	unknown?: number;
	/** Only in a fold from `init()` or since a context reset; a bound drops it. */
	displaced?: DisplacedRecalls;
}

/** What the readers of the branch's memory recalls give, for `scope` and for each of `texts`. */
export interface RecallAnswer {
	/** {@link findPersistedRecall}. */
	persisted: PersistedRecall | undefined;
	/** {@link findConversationRecall}. */
	conversation: ConversationRecall | undefined;
	/** {@link findDeliveredRecall} with the scope. */
	delivered: string | undefined;
	/** {@link findDeliveredRecall} without a scope. */
	newestDelivered: string | undefined;
	/** {@link findDeliveredRecallChanges}. */
	changes: RecallChangesReport[];
	/** {@link isRecordedRecall} of each text. */
	recorded: boolean[];
}

function scopeState(state: RecallState, scope: string): RecallScopeState {
	if (!Object.hasOwn(state.scopes, scope)) setOwnField(state.scopes, scope, { newestFollowed: false, reports: [] });
	return state.scopes[scope]!;
}

/** The newer of two places, either absent. */
function newer<T extends { at: number }>(a: T | undefined, b: T | undefined): T | undefined {
	if (!a) return b;
	if (!b) return a;
	return a.at > b.at ? a : b;
}

/**
 * Moves each text of {@link RecallState.texts} no role holds (a scope's newest recall, or the newest one a message
 * followed) to {@link RecallState.seen}. Only a recall's step runs it: a message that lets the followed recall go
 * leaves its text, which the prompt sent since may end with, in {@link RecallState.texts} until the next recall.
 */
function displaceUnheld(state: RecallState): void {
	const held = new Set<string>();
	for (const scope of Object.values(state.scopes)) {
		if (scope.newest) held.add(scope.newest.text);
		if (scope.followed) held.add(scope.followed.text);
	}
	const left = Object.keys(state.texts).filter(text => !held.has(text));
	if (left.length === 0) return;
	for (const text of left) {
		if (state.displaced) setOwnField(state.displaced.scopes, text, state.texts[text]!);
		delete state.texts[text];
	}
	state.seen = addSeen(state.seen, left);
}

/**
 * The memory recall readers ({@link findPersistedRecall}, {@link findConversationRecall}, {@link findDeliveredRecall},
 * {@link findDeliveredRecallChanges}, {@link isRecordedRecall}) as a fold over the branch since its last context reset.
 * Read with the scope the live backend's recall reads and the texts to look up.
 */
export const recallReducer: SessionReducer<
	RecallState,
	RecallAnswer,
	{ readonly scope: string | undefined; readonly texts?: readonly string[] }
> = {
	id: "core.memory-recall",
	version: 3,
	scope: "path",
	retains:
		"since the last context reset: per scope the newest recall, the newest one a turn followed, the change reports " +
		"since the newest and the newest hidden recall message; the newest hidden message; the texts of the newest " +
		"recalls, and a fixed-size digest of every recall text that left them",
	init: () => ({ at: 0, scopes: {}, texts: {}, displaced: { scopes: {}, hidden: {} } }),
	step(state, entry) {
		state.at++;
		if (entry.type === "reset_boundary") {
			const at = state.at;
			for (const key of Object.keys(state)) delete (state as unknown as Record<string, unknown>)[key];
			Object.assign(state, recallReducer.init(), { at });
			return;
		}
		if (entry.type === "message") {
			for (const scope of Object.values(state.scopes)) {
				if (scope.newest && !scope.newestFollowed) {
					scope.newestFollowed = true;
					delete scope.followed;
				}
			}
			return;
		}
		const recall = recordedRecall(entry);
		if (recall) {
			const scope = scopeState(state, recall.scope);
			if (scope.newestFollowed) scope.followed = scope.newest;
			scope.newest = { text: recall.text, memories: recall.memories, at: state.at };
			scope.newestFollowed = false;
			scope.reports = [];
			setOwnField(state.texts, recall.text, recall.scope);
			displaceUnheld(state);
			return;
		}
		if (entry.type !== "custom_message" || typeof entry.content !== "string") return;
		if (entry.customType === MEMORY_RECALL_CHANGES_MESSAGE_TYPE) {
			if (!isMemoryRecallChangesDetails(entry.details)) return;
			const scope = scopeState(state, entry.details.scope);
			if (scope.newest) scope.newest.report = entry.details.memories;
			if (scope.followed) scope.followed.report = entry.details.memories;
			if (!scope.reports.some(report => report.content === entry.content)) {
				scope.reports.push({ content: entry.content, details: entry.details });
			}
			return;
		}
		if (entry.customType !== MEMORY_RECALL_MESSAGE_TYPE) return;
		const hidden = { text: entry.content, at: state.at };
		state.newestHidden = hidden;
		if (Object.hasOwn(state.texts, entry.content)) {
			scopeState(state, state.texts[entry.content]!).hidden = hidden;
		} else if (maySee(state.seen, entry.content)) {
			state.unknown = state.at;
			const { displaced } = state;
			if (displaced && Object.hasOwn(displaced.scopes, entry.content)) {
				setOwnField(displaced.hidden, displaced.scopes[entry.content]!, hidden);
			} else if (displaced) displaced.unresolved = hidden;
		} else state.unresolved = hidden;
	},
	// The stored state takes one key order whatever the order its fields and entries were set in: a field the stored
	// JSON leaves out while undefined, or a text that left the roles and a later recall records again, would otherwise
	// take another place in a state built on the previous record than in one built from every entry. No read or bound
	// depends on the order of `scopes` or `texts` (each is read by key; `seen` is a set), so both are sorted by key.
	bound(state) {
		const scopes: Record<string, RecallScopeState> = {};
		for (const name of Object.keys(state.scopes).sort()) {
			const { newest, newestFollowed, followed, reports, hidden } = state.scopes[name]!;
			setOwnField(scopes, name, { newest, newestFollowed, followed, reports, hidden });
		}
		const texts: Record<string, string> = {};
		for (const text of Object.keys(state.texts).sort()) setOwnField(texts, text, state.texts[text]!);
		return {
			at: state.at,
			scopes,
			texts,
			seen: state.seen,
			newestHidden: state.newestHidden,
			unresolved: state.unresolved,
			unknown: state.unknown,
		};
	},
	read(state, _now, { scope, texts = [] }) {
		const held = scope !== undefined && Object.hasOwn(state.scopes, scope) ? state.scopes[scope] : undefined;
		const followed = held?.newestFollowed ? held.newest : held?.followed;
		const { displaced } = state;
		let hidden = newer(held?.hidden, state.unresolved);
		if (displaced) {
			const ofScope =
				scope !== undefined && Object.hasOwn(displaced.hidden, scope) ? displaced.hidden[scope] : undefined;
			hidden = newer(hidden, newer(ofScope, displaced.unresolved));
		} else if (state.unknown !== undefined && state.unknown > (hidden?.at ?? -1)) {
			throw pastReducerBound(recallReducer, "a hidden recall message repeats a recall from before the cut");
		}
		const conversation = newer(hidden, followed);
		return {
			persisted: followed && { text: followed.text, memories: followed.report ?? followed.memories },
			conversation:
				conversation === undefined
					? undefined
					: conversation === hidden
						? { text: hidden.text, hidden: true }
						: conversation.text
							? { text: conversation.text, hidden: false }
							: undefined,
			delivered: hidden?.text,
			newestDelivered: state.newestHidden?.text,
			changes: held ? [...held.reports] : [],
			recorded: texts.map(text => {
				if (Object.hasOwn(state.texts, text)) return true;
				if (displaced) return Object.hasOwn(displaced.scopes, text);
				if (maySee(state.seen, text)) throw pastReducerBound(recallReducer, "a recall text from before the cut");
				return false;
			}),
		};
	},
	validate: (state): state is RecallState =>
		isRecord(state) &&
		Number.isSafeInteger(state.at) &&
		isRecord(state.scopes) &&
		isRecord(state.texts) &&
		(state.seen === undefined || isSeen(state.seen)),
};

/**
 * {@link recallReducer}'s whole state, copied: what a deferred prompt restore checks the stored prompt's recall
 * against. It lives beside the reducer so a module that imports this one never spreads the reducer before this module
 * has defined it.
 */
export const recallStateReader: SessionReducer<RecallState, RecallState, { readonly scope: string | undefined }> = {
	...recallReducer,
	read: state => structuredClone(state),
};

/**
 * The refusal of a first-turn recall of `backend` whose read of `reducer` a partial resume's record cannot answer, read
 * past the record's bound instead: the older entries loaded, or read into the recall's own snapshot of the session
 * ({@link SessionManager.readReducerBranchFallback}). Its message is what that read counts in
 * `SessionManager.historyFallbacks`.
 */
export function firstTurnRecallPastBound(
	backend: "Hindsight" | "Mnemopi",
	reducer: { readonly id: string },
): SessionHistoryNotLoadedError {
	return pastReducerBound(reducer, `${backend} first-turn recall`);
}

/**
 * `entry` as the frozen recall capture of a deferred prompt restore keeps it ({@link SessionManager.captureReducerBranch}).
 * Neither {@link recallStateReader} nor the capture's fallback passes read a stored system prompt record's `data`, or
 * any field of a `session_init` but its place in the branch. So the record keeps every field but `data`, and a
 * `session_init` keeps only its id, parent, timestamp, runtime, active leaf and copy origin, with an empty prompt, task
 * and tool list. Every other entry is `entry` itself, so recalls, recall messages and every message, entry patch and
 * prune record stay exact. `entry` itself is never changed.
 */
export function recallBranchEntry(entry: SessionEntry): SessionEntry {
	if (entry.type === "custom" && entry.customType === SYSTEM_PROMPT_CUSTOM_TYPE) return { ...entry, data: undefined };
	if (entry.type !== "session_init") return entry;
	const { id, parentId, timestamp, runtime, activeLeafId, copyOf } = entry;
	const init: SessionInitEntry = {
		type: "session_init",
		id,
		parentId,
		timestamp,
		systemPrompt: [],
		task: "",
		tools: [],
	};
	if (runtime !== undefined) init.runtime = runtime;
	if (Object.hasOwn(entry, "activeLeafId")) init.activeLeafId = activeLeafId;
	if (copyOf !== undefined) init.copyOf = copyOf;
	return init;
}
