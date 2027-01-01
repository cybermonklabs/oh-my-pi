/**
 * Date/cwd reminder injection.
 *
 * The system prompt must stay byte-stable so open-weight chat templates that
 * render tool schemas *after* the system content keep their prefix cache
 * (#7404). The per-request date/cwd line used to live at the tail of the
 * system prompt (`project-prompt.md`), which invalidated the whole tool array
 * on every directory change or day rollover. It now rides on the first user
 * turn of each provider request instead: built at request time, deterministic
 * per `(date, cwd)`, so the bytes are stable for the lifetime of a session/day
 * and refresh automatically at midnight. Each placement is journaled in the
 * session ({@link DATE_CWD_REMINDER_CUSTOM_TYPE}), so a resumed session or a
 * revived subagent sends its earlier turns with the reminders they were sent
 * with instead of today's.
 */
import type { Context, Message, UserMessage } from "@oh-my-pi/pi-ai";
import { isPerCallContextMessage, markPerCallContextMessage } from "@oh-my-pi/pi-ai/utils/block-symbols";
import { isRecord, prompt } from "@oh-my-pi/pi-utils";
import dateCwdReminderTemplate from "../prompts/system/date-cwd-reminder.md" with { type: "text" };
import type { BranchFacts } from "./cold-entry-policy";
import type { SessionEntry } from "./session-entries";
import {
	registerSessionEntryIndex,
	type SessionEntryIndexHooks,
	type SessionEntryIndexKind,
} from "./session-entry-indexes";

/** Renders the reminder text for the given local calendar date and cwd. */
export function renderDateCwdReminder(date: string, cwd: string): string {
	return prompt.render(dateCwdReminderTemplate, { date, cwd }).trim();
}

/** Session custom entry recording one reminder an injector placed. */
export const DATE_CWD_REMINDER_CUSTOM_TYPE = "date-cwd-reminder";

/** One reminder as sent: prepended to a user turn, or a developer turn placed after a turn. */
export interface DateCwdReminderPlacement {
	/** Key of the first turn of the conversation the placement belongs to, as that conversation began. */
	conversation: string;
	/** Key of the user turn the reminder prefixes, or of the turn the developer turn follows. */
	turn: string;
	reminder: string;
	placement: "prefix" | "control";
	/**
	 * On the conversation's own first turn: a digest of that turn, which finds the conversation again
	 * when a context hook re-creates its first turn under a new key on every request.
	 */
	firstTurn?: string;
	/**
	 * On a control moved off a per-call message an earlier injector anchored it on: that old anchor.
	 * It replaces the control journaled there, so a resumed session keeps the move instead of
	 * re-deriving it from a request whose shape has since changed.
	 */
	movedFrom?: string;
}

/** Where an injector records the reminders it places, and reads back those an earlier injector placed. */
export interface DateCwdReminderJournal {
	/** Placements recorded on the session's current branch since its last `/clear`, oldest first. */
	load(): readonly DateCwdReminderPlacement[];
	record(placement: DateCwdReminderPlacement): void;
	/**
	 * Names the history the journal reads and writes; it changes when that history is replaced
	 * rather than continued (a switched-in session, a move to another branch of the tree). The
	 * injector then forgets what it sent: that history's turns were sent with its own reminders.
	 */
	scope?(): string | undefined;
}

function placementOfEntry(entry: SessionEntry): DateCwdReminderPlacement | undefined {
	if (entry.type !== "custom" || entry.customType !== DATE_CWD_REMINDER_CUSTOM_TYPE) return undefined;
	const data = entry.data;
	if (!isRecord(data)) return undefined;
	const { conversation, turn, reminder, placement, firstTurn, movedFrom } = data;
	if (typeof conversation !== "string" || typeof turn !== "string" || typeof reminder !== "string") return undefined;
	if (placement !== "prefix" && placement !== "control") return undefined;
	return {
		conversation,
		turn,
		reminder,
		placement,
		...(typeof firstTurn === "string" ? { firstTurn } : {}),
		...(typeof movedFrom === "string" ? { movedFrom } : {}),
	};
}

/** Identifies a first turn by what it carries, not by its key: a re-created copy digests the same. */
function firstTurnDigest(message: UserMessage): string {
	return Bun.hash(JSON.stringify([message.attribution ?? "", message.content])).toString(16);
}

/**
 * The reminder records of a session's entries ({@link DATE_CWD_REMINDER_CUSTOM_TYPE}), as the session manager keeps them
 * current ({@link SessionEntryIndexHooks}): a journal that starts reads them, not every entry. Kept whatever their
 * branch; the reader places them on its own.
 */
export class DateCwdReminderRecords implements SessionEntryIndexHooks {
	readonly #records = new Set<SessionEntry>();

	note(entry: SessionEntry): void {
		if (isReminderRecord(entry)) this.#records.add(entry);
	}

	changed(entry: SessionEntry): void {
		if (isReminderRecord(entry)) this.#records.add(entry);
		else this.#records.delete(entry);
	}

	records(): ReadonlySet<SessionEntry> {
		return this.#records;
	}
}

function isReminderRecord(entry: SessionEntry): boolean {
	return entry.type === "custom" && entry.customType === DATE_CWD_REMINDER_CUSTOM_TYPE;
}

/** The kind each session manager keeps a {@link DateCwdReminderRecords} of. */
export const dateCwdReminderRecords: SessionEntryIndexKind<DateCwdReminderRecords> = {
	id: "core.date-cwd-reminder-records",
	create: () => new DateCwdReminderRecords(),
};
registerSessionEntryIndex(dateCwdReminderRecords);

/** A journal kept as custom entries on the session's branch: fork, branch switch and resume read the right set. */
export function createSessionDateCwdReminderJournal(sessionManager: {
	getBranchView(): readonly SessionEntry[];
	appendCustomEntry(customType: string, data?: unknown): string;
	getSessionId(): string;
	getLeafId(): string | null;
	getEntry(id: string): SessionEntry | undefined;
	/** With both, a load reads the reminder records the manager keeps, not the whole branch. */
	entryIndex?<T extends SessionEntryIndexHooks>(kind: SessionEntryIndexKind<T>): T;
	getBranchFacts?(): BranchFacts;
}): DateCwdReminderJournal {
	let session: string | undefined;
	let leaf: string | null = null;
	let generation = 0;
	/** Placements this journal wrote; any other on the path since the last request came from another writer. */
	const written = new Set<string>();
	/**
	 * Whether the branch ending at `id` continues the one ending at `ancestor` with entries only this
	 * journal's injector placed reminders in: a walk of the entries appended since. A placement another
	 * writer appended (a reloaded session another process continued) means turns this injector never sent.
	 */
	const continues = (id: string | null, ancestor: string | null): boolean => {
		if (ancestor === null) return true;
		for (let cursor = id; cursor !== null;) {
			if (cursor === ancestor) return true;
			const entry = sessionManager.getEntry(cursor);
			if (entry && placementOfEntry(entry) && !written.has(cursor)) return false;
			cursor = entry?.parentId ?? null;
		}
		return false;
	};
	return {
		load: () => {
			// The model's history starts after the latest `/clear`; earlier placements belong to a history it no longer sees.
			const branch = sessionManager.getBranchView();
			const records = sessionManager.entryIndex?.(dateCwdReminderRecords).records();
			const facts = records && sessionManager.getBranchFacts?.();
			if (!records || !facts) {
				const start = branch.findLastIndex(entry => entry.type === "reset_boundary") + 1;
				return branch.slice(start).flatMap(entry => placementOfEntry(entry) ?? []);
			}
			// The records on the branch after its newest reset, in branch order: a record is on it when the entry at its
			// branch position is that record itself.
			const placed: { at: number; placement: DateCwdReminderPlacement }[] = [];
			for (const entry of records) {
				const at = facts.positions.get(entry.id);
				if (at === undefined || at <= facts.newestReset || branch[at] !== entry) continue;
				const placement = placementOfEntry(entry);
				if (placement) placed.push({ at, placement });
			}
			return placed.sort((left, right) => left.at - right.at).map(({ placement }) => placement);
		},
		record: placement => {
			written.add(sessionManager.appendCustomEntry(DATE_CWD_REMINDER_CUSTOM_TYPE, placement));
		},
		scope: () => {
			const id = sessionManager.getSessionId();
			const current = sessionManager.getLeafId();
			if (id !== session || !continues(current, leaf)) generation++;
			session = id;
			leaf = current;
			return `${id}#${generation}`;
		},
	};
}

function messageStartsWithReminder(message: UserMessage, reminder: string): boolean {
	if (typeof message.content === "string") return message.content.startsWith(reminder);
	return message.content[0]?.type === "text" && message.content[0].text === reminder;
}

function injectReminder(message: UserMessage, reminder: string): UserMessage {
	const content: UserMessage["content"] =
		typeof message.content === "string"
			? `${reminder}\n\n${message.content}`
			: [{ type: "text", text: reminder }, ...message.content];
	return { ...message, content };
}

/** Developer turns the injector inserted; every other output message maps to an input one. */
const reminderControls = new WeakSet<Message>();

/** Whether `message` is a developer turn a {@link DateCwdReminderInjector} inserted. */
export function isDateCwdReminderControl(message: Message): boolean {
	return reminderControls.has(message);
}

function createReminderControl(reminder: string): Message {
	const control: Message = { role: "developer", content: reminder, synthetic: true, timestamp: Date.now() };
	reminderControls.add(control);
	return control;
}

/** The per-call copy of each control, sent while only per-call messages follow its anchor. */
const perCallReminderControls = new WeakMap<Message, Message>();

function perCallReminderControl(control: Message): Message {
	let copy = perCallReminderControls.get(control);
	if (!copy) {
		copy = { ...control };
		markPerCallContextMessage(copy);
		reminderControls.add(copy);
		perCallReminderControls.set(control, copy);
	}
	return copy;
}

/** Trailing `#n` that tells apart turns of one request that would otherwise share a key. */
const ORDINAL_SUFFIX = /#(\d+)$/;

/** A turn key's key before ordinals, and its ordinal ({@link ORDINAL_SUFFIX}). */
function splitTurnKey(key: string): { base: string; ordinal: number } {
	const match = ORDINAL_SUFFIX.exec(key);
	return match ? { base: key.slice(0, match.index), ordinal: Number(match[1]) } : { base: key, ordinal: 0 };
}

/**
 * A turn of the history a request was built from, for a request on a model that
 * is not sent every turn some model is sent ({@link DateCwdReminderInjector.transform}).
 */
export interface HeldTurn {
	message: Message;
	/** False for a turn the request leaves out, one only other models are sent (an interrupted-thinking note). */
	sent: boolean;
}

/** A reminder already sent with one user turn, and the copy carrying it. */
interface Injection {
	reminder: string;
	source: UserMessage;
	injected: UserMessage;
}

/** A developer reminder and the key of the turn it was placed after. */
interface AnchoredControl {
	anchor: string;
	message: Message;
}

/** Everything the injector remembers about one conversation. */
interface RootState {
	/** The journal's name for this conversation: its first turn's key when it began. */
	conversation: string;
	/** The reminder the conversation was last sent. */
	reminder: string | undefined;
	injections: Map<string, Injection>;
	controls: AnchoredControl[];
	seen: Set<string>;
	/** How many turns of the previous request shared each key, before ordinals. */
	counts: Map<string, number>;
}

/**
 * How many conversations the injector keeps state for. Each compaction or branch
 * switch starts another conversation, and a side request through the main loop's
 * transform can send a history of its own; the oldest is forgotten first.
 */
const MAX_ROOTS = 8;

/**
 * Start of the key a conversation whose first turn a compaction cut is kept under
 * ({@link DateCwdReminderInjector.retainTurns}). Every turn key starts with its
 * role, so no turn has such a key and no request continues the conversation as
 * its own; it can only be the one a request with a new first turn continues.
 */
const CUT_ROOT_PREFIX = "\u0000cut#";

/**
 * Keeps volatile date/cwd reminders append-only across provider requests.
 *
 * The first value is attached to the first user turn. A changed value attaches
 * to a newly appended user turn or a persistent developer turn, leaving every
 * previously sent message byte-identical. Neither is ever a per-call message
 * (one a context hook or side request builds for a single provider call) unless
 * the request has no other user turn: the next request can leave it out or move
 * it, and the reminder would go with it.
 *
 * Turns are recognised by a key, not by object identity: context hooks, secret
 * obfuscation and conversion-cache resets hand the injector equal but newly
 * allocated messages on every request, and an identity miss on the first user
 * turn would read as a new conversation and rewrite the reminder that turn was
 * first sent with. The key leaves content out, so a turn whose content a later
 * request rewrites (a newly redacted secret, a clamped image) stays the same turn.
 *
 * One injector can see more than one conversation: a compaction or a branch
 * switch starts another history, and a side request goes through the main
 * loop's transform. State is therefore held per conversation root, so a request
 * for one conversation leaves the reminders of the others alone. Each advisor
 * has an injector of its own: two advisors can start their histories with turns
 * that share a key, so a root key alone cannot tell them apart.
 *
 * A compaction tells the injector which turns its history still holds
 * ({@link DateCwdReminderInjector.retainTurns}): no request sends a turn the
 * compaction cut again, so no conversation keeps state for one.
 *
 * A request on a model that is not sent some turn (an interrupted-thinking note
 * reaches only a model that reads it) leaves that turn out, and a later request
 * on a model that is sent it sends it again. The caller then names the turns the
 * history holds (`heldTurns` of {@link DateCwdReminderInjector.transform}), so
 * such a turn keeps the reminders placed on it while a request leaves it out, and
 * the turns that share its key keep theirs.
 *
 * With a journal, every placement is recorded, and a conversation this injector
 * has not served starts from the placements an earlier injector recorded for it
 * (a resumed session, a revived subagent, a switched-in transcript).
 */
export class DateCwdReminderInjector {
	#states = new Map<string, RootState>();
	readonly #journal: DateCwdReminderJournal | undefined;
	#scope: string | undefined;
	/** Conversations whose first turn a compaction cut, for their keys ({@link CUT_ROOT_PREFIX}). */
	#cutRoots = 0;

	constructor(journal?: DateCwdReminderJournal) {
		this.#journal = journal;
		this.#scope = journal?.scope?.();
	}

	/**
	 * Apply the current reminder while preserving all earlier injected bytes.
	 *
	 * `heldTurns`, for a request on a model that is not sent every turn some model
	 * is sent, gives every such turn of the history, marked with whether this
	 * request is sent it. A turn the request leaves out keeps its reminders, and
	 * the request's turns are numbered as the history numbers them: a later request
	 * on another model sends that turn again, and it finds its reminders and those
	 * of the turns that share its key where they were.
	 */
	transform(context: Context, date: string, cwd: string, heldTurns?: () => readonly HeldTurn[]): Context {
		if (!context.systemPrompt || context.systemPrompt.length === 0 || context.messages.length === 0) return context;
		const scope = this.#journal?.scope?.();
		if (scope !== this.#scope) {
			this.#states.clear();
			this.#scope = scope;
		}
		const reminder = renderDateCwdReminder(date, cwd);
		const messages = this.#inject(context.messages, reminder, heldTurns);
		return messages === context.messages ? context : { ...context, messages };
	}

	/**
	 * Keep state only for the turns of `messages`, the history a compaction left:
	 * no request after it sends a turn the compaction cut again, so the injector
	 * keeps nothing for one. Each conversation keeps the reminders of the turns
	 * that remain, under the ordinals they hold now, as the next request would
	 * find them, so that request continues it as before ({@link #predecessorOf}).
	 * A conversation whose first turn was cut waits for it under a key no turn
	 * has; one left with no turn is forgotten, and a request that comes back to
	 * it starts from the journal like any conversation this injector no longer holds.
	 */
	retainTurns(messages: Message[]): void {
		const { keys, counts } = this.#keysOf(messages);
		const present = new Set(keys);
		const states = new Map<string, RootState>();
		for (const [root, state] of this.#states) {
			this.#keepTurns(state, counts, present);
			// Every turn a conversation keeps state for was sent, so a conversation with no sent turn left keeps none.
			if (state.seen.size === 0) continue;
			if (present.has(root)) {
				states.set(root, state);
				continue;
			}
			states.set(`${CUT_ROOT_PREFIX}${this.#cutRoots++}`, state);
		}
		this.#states = states;
	}

	/**
	 * One key per turn, equal for every copy of it: role, timestamp and, for user
	 * and developer turns, attribution (the identity session persistence uses),
	 * plus an ordinal for the second and later turns that would otherwise share a key.
	 */
	#keysOf(messages: readonly Message[]): { keys: string[]; counts: Map<string, number> } {
		const counts = new Map<string, number>();
		const keys = messages.map(message => {
			const key =
				message.role === "user" || message.role === "developer"
					? `${message.role}:${message.timestamp}:${message.attribution ?? ""}`
					: `${message.role}:${message.timestamp}`;
			const count = counts.get(key) ?? 0;
			counts.set(key, count + 1);
			return count === 0 ? key : `${key}#${count}`;
		});
		return { keys, counts };
	}

	/**
	 * Move a conversation's state to the ordinals its turns hold now, for the keys
	 * that fewer turns share than in its previous request.
	 *
	 * With a new first turn the history lost its start (a compaction), so every
	 * survivor's ordinal falls by the number of turns lost and the state of the
	 * dropped turns goes with them. With the same first turn the history only lost
	 * its end (an aborted turn's messages are not resent), so the ordinals that
	 * remain keep their state and the state above the new count is dropped.
	 */
	#followOrdinals(state: RootState, counts: Map<string, number>, rootChanged: boolean): void {
		const shift = (key: string): string | undefined => {
			const match = ORDINAL_SUFFIX.exec(key);
			const base = match ? key.slice(0, match.index) : key;
			const now = counts.get(base) ?? 0;
			const lost = (state.counts.get(base) ?? 0) - now;
			if (lost <= 0) return key;
			const ordinal = match ? Number(match[1]) : 0;
			if (!rootChanged) return ordinal < now ? key : undefined;
			const shifted = ordinal - lost;
			if (shifted < 0) return undefined;
			return shifted === 0 ? base : `${base}#${shifted}`;
		};
		const injections = new Map<string, Injection>();
		for (const [key, injection] of state.injections) {
			const shifted = shift(key);
			if (shifted !== undefined) injections.set(shifted, injection);
		}
		state.injections = injections;
		const seen = new Set<string>();
		for (const key of state.seen) {
			const shifted = shift(key);
			if (shifted !== undefined) seen.add(shifted);
		}
		state.seen = seen;
		const controls: AnchoredControl[] = [];
		for (const control of state.controls) {
			const shifted = shift(control.anchor);
			if (shifted !== undefined) controls.push({ anchor: shifted, message: control.message });
		}
		state.controls = controls;
		state.counts = counts;
	}

	/**
	 * Fit a conversation's state to a history that lost its start: its turns move
	 * to the ordinals they hold among `counts`, and the state of every turn not in
	 * `present` is dropped.
	 */
	#keepTurns(state: RootState, counts: Map<string, number>, present: ReadonlySet<string>): void {
		this.#followOrdinals(state, counts, true);
		for (const key of state.injections.keys()) {
			if (!present.has(key)) state.injections.delete(key);
		}
		for (const key of state.seen) {
			if (!present.has(key)) state.seen.delete(key);
		}
		state.controls = state.controls.filter(control => present.has(control.anchor));
	}

	/**
	 * The keys of a request's turns as `held`, the history it was built from,
	 * numbers them, when the request leaves out some of its turns (`sent` false):
	 * a turn left out that shares a key with turns sent would otherwise move their
	 * ordinals, and their reminders would follow the wrong turn. Each sent turn
	 * of such a key takes the key of the history's turn in its place; a per-call
	 * message, and a turn past the history's, numbers on after them, so it never
	 * takes a saved turn's reminders. `present` holds the request's keys and those
	 * of the turns it leaves out, whose state the conversation keeps for a later
	 * request that sends them. `counts` counts, for such a key, the history's turns
	 * only: a turn past them (a per-call message, a side request's own turn) is not
	 * one of them, and counted, it would read as a turn the history lost from its
	 * start once a later request (a compaction's first) does not repeat it.
	 */
	#heldKeys(
		messages: Message[],
		keys: string[],
		held: readonly HeldTurn[],
	): { keys: string[]; counts: Map<string, number>; present: Set<string> } {
		const history = this.#keysOf(held.map(turn => turn.message));
		const sentKeys = new Map<string, string[]>();
		const leftOut: string[] = [];
		for (const [index, turn] of held.entries()) {
			const key = history.keys[index]!;
			if (!turn.sent) {
				leftOut.push(key);
				continue;
			}
			const { base } = splitTurnKey(key);
			const sent = sentKeys.get(base);
			if (sent) sent.push(key);
			else sentKeys.set(base, [key]);
		}
		const renumbered = new Set(leftOut.map(key => splitTurnKey(key).base));
		const counted = [...leftOut];
		const taken = new Map<string, number>();
		const past = new Map<string, number>();
		const numbered = keys.map((key, index) => {
			const { base } = splitTurnKey(key);
			if (!renumbered.has(base)) {
				counted.push(key);
				return key;
			}
			const sent = sentKeys.get(base) ?? [];
			const next = taken.get(base) ?? 0;
			if (!isPerCallContextMessage(messages[index]) && next < sent.length) {
				taken.set(base, next + 1);
				counted.push(sent[next]!);
				return sent[next]!;
			}
			const after = past.get(base) ?? 0;
			past.set(base, after + 1);
			return `${base}#${(history.counts.get(base) ?? 0) + after}`;
		});
		const counts = new Map<string, number>();
		for (const key of counted) {
			const { base, ordinal } = splitTurnKey(key);
			counts.set(base, Math.max(counts.get(base) ?? 0, ordinal + 1));
		}
		return { keys: numbered, counts, present: new Set([...numbered, ...leftOut]) };
	}

	/**
	 * The conversation a request with an unserved first turn continues: the one
	 * that sent the most of this request's turns (`present`, which holds those it
	 * leaves out that another model is sent), the most recent on a tie. A
	 * compaction keeps the end of the history it summarises, so its state is the one
	 * to inherit, and it is not always the last conversation served: forks share
	 * the turns before their branch point, so the fork used last can share some of
	 * a compaction's retained turns with it while the compacted fork shares them all.
	 */
	#predecessorOf(present: ReadonlySet<string>): { root: string; state: RootState } | undefined {
		let best: { root: string; state: RootState } | undefined;
		let bestShared = 0;
		for (const [root, state] of this.#states) {
			let shared = 0;
			for (const key of present) {
				if (state.seen.has(key) || state.injections.has(key)) shared++;
			}
			// `>=`: the map runs oldest to newest, so a tie goes to the most recent.
			if (shared > 0 && shared >= bestShared) {
				best = { root, state };
				bestShared = shared;
			}
		}
		return best;
	}

	/**
	 * State for a first user turn this injector has not served yet: a compaction
	 * summary, another conversation, or the first request of all. Turns the
	 * conversation it continues shares with this one keep the reminders they were
	 * sent with, or their bytes change under signed thinking; its other turns are
	 * left out, but for those in `present` the request leaves out that another
	 * model is sent. That conversation keeps its own state, because a later request
	 * can return to it: a branch switch can go back to the history before a compaction.
	 *
	 * A first turn equal to the one the conversation it continues started with is
	 * that turn again under a new timestamp: a context hook that inserts its own
	 * first message can build it afresh, stamped `Date.now()`, for every request.
	 * The conversation goes on under the new key with the reminder that turn was
	 * first sent with, so a changed reminder is appended instead of rewriting it.
	 *
	 * Any other new conversation journals every reminder it starts with under its
	 * own name, the inherited ones under the keys they hold now: a compaction can
	 * renumber the turns that share a key.
	 */
	#newRootState(
		keys: string[],
		counts: Map<string, number>,
		present: ReadonlySet<string>,
		root: string,
		firstUser: UserMessage,
		reminder: string,
		predecessor: { root: string; state: RootState } | undefined,
	): RootState {
		const previous = predecessor?.state;
		const previousFirst = predecessor?.state.injections.get(predecessor.root);
		const recreated =
			predecessor !== undefined &&
			previousFirst !== undefined &&
			previousFirst.source.attribution === firstUser.attribution &&
			Bun.deepEquals(previousFirst.source.content, firstUser.content);
		const state: RootState = {
			conversation: recreated ? predecessor.state.conversation : root,
			reminder: recreated ? predecessor.state.reminder : reminder,
			injections: new Map(previous?.injections),
			controls: previous ? [...previous.controls] : [],
			seen: new Set(previous?.seen),
			counts: previous ? previous.counts : new Map(),
		};
		this.#keepTurns(state, counts, present);
		if (recreated) {
			state.injections.set(root, {
				reminder: previousFirst.reminder,
				source: firstUser,
				injected: injectReminder(firstUser, previousFirst.reminder),
			});
			state.reminder = this.#carriedReminder(state, keys) ?? previousFirst.reminder;
			// One conversation under a new first-turn key: the old key is never sent again.
			this.#states.delete(predecessor.root);
			return state;
		}
		if (!state.injections.has(root) && !messageStartsWithReminder(firstUser, reminder)) {
			state.injections.set(root, { reminder, source: firstUser, injected: injectReminder(firstUser, reminder) });
		}
		if (this.#journal) {
			for (const [turn, injection] of state.injections) {
				this.#journal.record({
					conversation: root,
					turn,
					reminder: injection.reminder,
					placement: "prefix",
					...(turn === root ? { firstTurn: firstTurnDigest(firstUser) } : {}),
				});
			}
			for (const { anchor, message } of state.controls) {
				if (typeof message.content !== "string") continue;
				this.#journal.record({ conversation: root, turn: anchor, reminder: message.content, placement: "control" });
			}
		}
		return state;
	}

	/**
	 * State for a conversation an earlier injector served, rebuilt from its journal:
	 * each turn gets back the reminder it was sent with, and the turns up to the
	 * last reply count as sent, so a changed reminder is appended after them. The
	 * conversation is the one journaled under this first turn's key, else the
	 * latest whose first turn digests the same (a context hook re-created it).
	 * Undefined when there is none: a new conversation, or a transcript from
	 * before reminders were journaled.
	 */
	#restoredRootState(
		messages: Message[],
		keys: string[],
		counts: Map<string, number>,
		present: ReadonlySet<string>,
		root: string,
		firstUser: UserMessage,
	): RootState | undefined {
		const placements = this.#journal?.load();
		if (!placements || placements.length === 0) return undefined;
		let conversation: string | undefined = root;
		if (!placements.some(placement => placement.conversation === root && placement.turn === root)) {
			const digest = firstTurnDigest(firstUser);
			conversation = placements.findLast(placement => placement.firstTurn === digest)?.conversation;
		}
		if (conversation === undefined) return undefined;
		const indexOf = new Map(keys.map((key, index) => [key, index]));
		const state: RootState = {
			conversation,
			reminder: undefined,
			injections: new Map(),
			controls: [],
			seen: new Set(),
			counts,
		};
		// A journaled turn was sent even when no reply followed it (an interrupted request).
		let lastSent = messages.findLastIndex(message => message.role === "assistant");
		for (const placement of placements) {
			if (placement.conversation !== conversation) continue;
			// The conversation's first turn may be back under a new key; it is this request's first turn.
			const turn = placement.turn === conversation ? root : placement.turn;
			const index = indexOf.get(turn);
			if (index !== undefined) lastSent = Math.max(lastSent, index);
			if (placement.placement === "control") {
				// Controls are replayed in journal order even when their turn is not in this request (a
				// per-call message an older build anchored one on), so a journaled move replaces the control
				// it moved where it stands: it keeps its order ahead of any newer control at the same turn.
				const control = { anchor: turn, message: createReminderControl(placement.reminder) };
				let moved = -1;
				if (placement.movedFrom !== undefined) {
					const from = placement.movedFrom === conversation ? root : placement.movedFrom;
					moved = state.controls.findLastIndex(
						existing => existing.anchor === from && existing.message.content === placement.reminder,
					);
				}
				if (moved === -1) state.controls.push(control);
				else state.controls[moved] = control;
				continue;
			}
			if (index === undefined) continue;
			const source = messages[index]!;
			if (source.role !== "user") continue;
			state.injections.set(turn, {
				reminder: placement.reminder,
				source,
				injected: injectReminder(source, placement.reminder),
			});
		}
		// A control stays on a turn this request leaves out that the history still holds (a turn another model is sent).
		state.controls = state.controls.filter(control => present.has(control.anchor));
		for (let index = 0; index <= lastSent; index++) state.seen.add(keys[index]!);
		// Such a turn was sent with its reminder: a compaction that keeps it alone keeps the conversation.
		for (const { anchor } of state.controls) if (!indexOf.has(anchor)) state.seen.add(anchor);
		state.reminder = this.#carriedReminder(state, keys);
		return state;
	}

	/**
	 * The newest reminder this request's turns still carry: the last reminder placed
	 * at or after the latest turn that has one. A request can leave out the turn that
	 * carried the conversation's newest reminder (a side request's question, a branch
	 * point before it), and the model must then be told again.
	 */
	#carriedReminder(state: RootState, keys: string[]): string | undefined {
		for (let index = keys.length - 1; index >= 0; index--) {
			const key = keys[index]!;
			const control = state.controls.findLast(control => control.anchor === key);
			if (control && typeof control.message.content === "string") return control.message.content;
			const injection = state.injections.get(key);
			if (injection) return injection.reminder;
		}
		return undefined;
	}

	/** Make `root` the most recent conversation, forgetting the oldest over the cap. */
	#activate(root: string, state: RootState): void {
		this.#states.delete(root);
		this.#states.set(root, state);
		while (this.#states.size > MAX_ROOTS) {
			const oldest = this.#states.keys().next().value;
			if (oldest === undefined) break;
			this.#states.delete(oldest);
		}
	}

	/**
	 * An injector from before per-call messages were excluded may have anchored a control on one (a
	 * context hook's tail message, its key the same on every request). Such a control belongs to the
	 * last turn before that message: anchored where it is, it would sort after today's reminder and
	 * look newest. Runs once, on the request that restores the conversation from the journal, and
	 * journals each move, so a later resume keeps it instead of re-deriving it from a request whose
	 * shape has changed. Controls this injector placed are never moved.
	 */
	#moveLegacyControls(state: RootState, messages: Message[], keys: string[], root: string): void {
		let previousTurn: string | undefined;
		const turnBefore = new Map<string, string>();
		for (const [index, message] of messages.entries()) {
			if (!isPerCallContextMessage(message)) previousTurn = keys[index]!;
			else if (previousTurn !== undefined) turnBefore.set(keys[index]!, previousTurn);
		}
		let moved = false;
		for (const control of state.controls) {
			const anchor = turnBefore.get(control.anchor);
			if (anchor === undefined || typeof control.message.content !== "string") continue;
			// The journal names the first turn after its conversation: a hook may re-create it under a new key.
			const journalName = (key: string) => (key === root ? state.conversation : key);
			this.#journal?.record({
				conversation: state.conversation,
				turn: journalName(anchor),
				reminder: control.message.content,
				placement: "control",
				movedFrom: journalName(control.anchor),
			});
			control.anchor = anchor;
			moved = true;
		}
		if (moved) state.reminder = this.#carriedReminder(state, keys) ?? state.reminder;
	}

	#inject(messages: Message[], reminder: string, heldTurns: (() => readonly HeldTurn[]) | undefined): Message[] {
		// The root is the first persistent user turn: a per-call one (a context hook's bootstrap) need
		// not come back, and the turn after it would then take a second first reminder. A request of
		// per-call turns only (a side question on an empty history) still gets the reminder.
		let firstIndex = messages.findIndex(message => message.role === "user" && !isPerCallContextMessage(message));
		if (firstIndex === -1) firstIndex = messages.findIndex(message => message.role === "user");
		if (firstIndex === -1) return messages;
		const firstUser = messages[firstIndex] as UserMessage;
		const own = this.#keysOf(messages);
		// A request that leaves out turns of the history (`heldTurns`) numbers its turns as the history does, and
		// the turns it leaves out keep their state: a later request on another model sends them.
		const { keys, counts, present } = heldTurns
			? this.#heldKeys(messages, own.keys, heldTurns())
			: { ...own, present: new Set(own.keys) };
		const root = keys[firstIndex]!;
		let state = this.#states.get(root);
		if (state) {
			this.#followOrdinals(state, counts, false);
			state.reminder = this.#carriedReminder(state, keys) ?? state.reminder;
		} else {
			// A conversation this injector serves already shares turns with this one (a compaction, a
			// re-created first turn): continue it in memory. Only a conversation it has never seen
			// reads the journal.
			const predecessor = this.#predecessorOf(present);
			const restored = predecessor
				? undefined
				: this.#restoredRootState(messages, keys, counts, present, root, firstUser);
			state = restored ?? this.#newRootState(keys, counts, present, root, firstUser, reminder, predecessor);
			if (restored) this.#moveLegacyControls(restored, messages, keys, root);
		}
		this.#activate(root, state);
		if (state.reminder !== reminder) {
			// Only a turn appended after everything already sent takes the changed
			// reminder: an unsent key earlier in the history is a turn a context hook
			// builds afresh for every request (a new timestamp, the same bytes), and
			// writing into it would rewrite the middle of the cached history. A per-call
			// message (a context hook's, a side request's) is rebuilt for every request
			// and need not come back where it is now, so it neither counts as sent nor
			// carries the reminder: a hook that stamps one with a fixed timestamp gives it
			// the same key on every request, and the reminder would follow it to the tail.
			let lastSent = -1;
			for (let index = messages.length - 1; index >= 0; index--) {
				if (!isPerCallContextMessage(messages[index]) && state.seen.has(keys[index]!)) {
					lastSent = index;
					break;
				}
			}
			let lastTurn = messages.length - 1;
			while (lastTurn >= 0 && isPerCallContextMessage(messages[lastTurn])) lastTurn--;
			let newUser: number | undefined;
			for (let index = lastTurn; index > lastSent; index--) {
				const message = messages[index]!;
				if (message.role === "user" && !isPerCallContextMessage(message)) {
					newUser = index;
					break;
				}
			}
			const turnIndex = newUser ?? (lastTurn >= 0 ? lastTurn : messages.length - 1);
			if (newUser !== undefined) {
				const message = messages[newUser] as UserMessage;
				state.injections.set(keys[newUser]!, {
					reminder,
					source: message,
					injected: injectReminder(message, reminder),
				});
			} else {
				state.controls.push({ anchor: keys[turnIndex]!, message: createReminderControl(reminder) });
			}
			this.#journal?.record({
				conversation: state.conversation,
				// The journal names the first turn after its conversation: a hook may re-create it under a new key.
				turn: turnIndex === firstIndex ? state.conversation : keys[turnIndex]!,
				reminder,
				placement: newUser === undefined ? "control" : "prefix",
			});
			state.reminder = reminder;
		}

		const controlsByAnchor = new Map<string, Message[]>();
		for (const control of state.controls) {
			const controls = controlsByAnchor.get(control.anchor);
			if (controls) controls.push(control.message);
			else controlsByAnchor.set(control.anchor, [control.message]);
		}
		// The per-call messages that end this request. A control anchored on the last
		// turn before them (or among them) goes after them, as a per-call message itself:
		// right after its anchor it would be followed by messages the next request leaves
		// out, so a provider that renders a developer turn by what follows it (Anthropic's
		// mid-conversation `system`) would send it differently next time, and a prompt-cache
		// breakpoint on it would cache bytes no later request repeats. From the first
		// request in which a turn follows its anchor, it sits right after the anchor.
		let perCallTail = messages.length;
		while (perCallTail > 0 && isPerCallContextMessage(messages[perCallTail - 1])) perCallTail--;
		const trailing: Message[] = [];

		let changed = false;
		const out: Message[] = [];
		for (const [index, message] of messages.entries()) {
			const key = keys[index]!;
			const injection = state.injections.get(key);
			if (injection && message.role === "user") {
				// A new copy of an injected turn gets the reminder that turn was first sent with.
				if (injection.source !== message) {
					injection.source = message;
					injection.injected = injectReminder(message, injection.reminder);
				}
				out.push(injection.injected);
				changed = true;
			} else {
				out.push(message);
			}
			const controls = controlsByAnchor.get(key);
			if (controls) {
				if (perCallTail < messages.length && index >= perCallTail - 1) {
					for (const control of controls) trailing.push(perCallReminderControl(control));
				} else {
					out.push(...controls);
				}
				changed = true;
			}
			state.seen.add(key);
		}
		out.push(...trailing);
		return changed ? out : messages;
	}
}
