/**
 * One identity, and one hold API, for every message an extension sends into a session
 * (`AgentSession.sendCustomMessage`).
 *
 * A send that cannot be delivered at once waits: in the hidden next-turn queue, the IRC aside queue,
 * the deferred-wake queue, the agent's steering or follow-up queue, or an await inside the dispatch
 * itself. Those waits left no trace, so a send waiting for an event nothing would fire looked the
 * same as one delivered at once. Two things fix that:
 *
 * 1. A send id allocated at `sendCustomMessage` entry, and the transcript it was admitted to,
 *    captured once before the dispatch waits for anything. The snapshot never changes: queue moves
 *    and message replacements carry it, and a `/new` that installs its file before it bumps the
 *    session generation cannot relabel a send that is already outgoing.
 * 2. {@link ExtensionSendHolds.park}, which takes no wait without a release event. Each event in
 *    {@link EXTENSION_SEND_HOLD_RELEASES} names the path that consumes the send.
 *
 * One record per hold episode reaches the file log. A recheck that finds the same gate reuses the
 * episode and logs nothing. A take followed by a restore opens a new episode, also under the same
 * reason: the second wait is a new one.
 *
 * A send is delivered at the first model request that carries its bytes, once that request's write happened
 * ({@link ExtensionSendHolds.carried}, {@link ExtensionSendHolds.deliver}), or at the transcript append that records
 * it, whichever comes first. Each delivery logs one record. A withdrawal, a disposal or a committed transcript
 * replacement logs its cancellation.
 */
import { types as utilTypes } from "node:util";
import { logger } from "@oh-my-pi/pi-utils";

/** The log message of one hold episode. */
export const EXTENSION_SEND_HOLD_LOG = "Extension send held for a later delivery";
/** The log message of a send that will never be delivered. */
export const EXTENSION_SEND_CANCEL_LOG = "Extension send cancelled before delivery";
/** The log message of a delivered send. */
export const EXTENSION_SEND_DELIVERED_LOG = "Extension send delivered";
/** The log message of a send the transcript did not record, which stays in the agent's history undelivered. */
export const EXTENSION_SEND_UNRECORDED_LOG = "Extension send not recorded; a request that carries it delivers it";

/** The request whose written input carried a send, as its delivery record names it. */
export interface ExtensionSendRequest {
	readonly provider: string;
	readonly api: string;
	readonly transport: "http" | "websocket";
}

/**
 * The events that release a parked extension send, each with the path that fires it. A park names
 * one: a wait that nothing can release is the fault this module makes visible.
 */
export const EXTENSION_SEND_HOLD_RELEASES = {
	"startup-extension-load": "the startup-deferred extension load finishing, in the admission the send waits in",
	"context-replacement": "the running compaction or handoff finishing its history replacement",
	"session-transition": "the session transition settling: its commit cancels the send, its rollback restores it",
	"running-turn": "the running turn's steering or follow-up poll, or the queued-message drain after that turn",
	"turn-step-boundary": "the running turn's next step boundary, or the stranded-aside resume when that turn settles",
	"scheduled-continuation": "the continuation this send scheduled for the end of the running turn",
	"next-client-prompt": "the ACP client's next prompt, which takes the queue the send waits in into its request",
	"next-prompt": "the next prompt, which takes the queue the send waits in into its request",
	"pooled-contract-clear": "the pooled yield contract clearing, which resumes the parked wakes",
	"mode-exit-drain": "the mode exit ending, whose drain resumes the queued asides",
	"image-normalization": "the image normalization of the send's record finishing, in the dispatch the send waits in",
	"usage-preflight":
		"the usage check before the send's turn finishing: its quota lookup, and a fallback confirmation it asks a person for",
	"turn-preparation":
		"the preparation of the send's turn finishing: a deferred extension load, the MCP discovery the first turn waits for, a memory recall, before_agent_start handlers",
} as const;

/** A release event of {@link EXTENSION_SEND_HOLD_RELEASES}. */
export type ExtensionSendRelease = keyof typeof EXTENSION_SEND_HOLD_RELEASES;

/**
 * The releases the send's own dispatch fires as one of its awaits ends. A disposal fires none of them and does not
 * cancel a send parked on one ({@link ExtensionSendHolds.cancelHeld}): the await still ends, and the dispatch after it
 * delivers or cancels the send, or the send's own failure cancels it.
 */
export const EXTENSION_SEND_DISPATCH_RELEASES: Readonly<Partial<Record<ExtensionSendRelease, true>>> = {
	"startup-extension-load": true,
	"image-normalization": true,
	"usage-preflight": true,
	"turn-preparation": true,
};

/**
 * The releases only a later prompt fires. A disposed session takes no prompt, so once its disposal has cancelled what
 * was parked ({@link ExtensionSendHolds.cancelHeld}), a send that would park on one of these is cancelled instead.
 */
export const EXTENSION_SEND_PROMPT_RELEASES: Readonly<Partial<Record<ExtensionSendRelease, true>>> = {
	"next-client-prompt": true,
	"next-prompt": true,
};

/** Why a send waits: the gate. {@link ExtensionSendRelease} is the event that opens it. */
export type ExtensionSendHoldReason =
	| "startup-extension-load"
	| "context-replacement"
	| "session-transition"
	| "acp-client-owns-turns"
	/** The hidden send is back in the queue with no scheduled continuation to deliver it. */
	| "awaiting-prompt"
	| "streaming"
	| "pooled-contract"
	| "mode-exit"
	| "awaiting-assignment"
	| "admitted-submission"
	| "image-normalization"
	| "usage-preflight"
	| "turn-preparation";

/** Why a send will never be delivered. */
export type ExtensionSendCancellation = "withdrawn" | "disposed" | "transcript-replaced" | "send-failed";

/**
 * The session a send was admitted to: captured once, before the dispatch waits for a context
 * replacement or normalizes images, and carried unchanged from there.
 */
export interface ExtensionSendAdmission {
	/** The `AgentSession.instanceKey` of the session that admitted the send. */
	readonly instanceKey: string;
	/** The transcript id the send was admitted to. */
	readonly transcriptId: string | undefined;
	/** The transcript file the send was admitted to, when the session persists one. */
	readonly transcriptFile: string | undefined;
	/** The session generation the send was admitted in. */
	readonly sessionGeneration: number;
}

/** A hold episode: why a send waits, and the event that ends the wait. */
export interface ExtensionSendEpisode {
	readonly reason: ExtensionSendHoldReason;
	readonly release: ExtensionSendRelease;
}

/** One `sendCustomMessage` call, from its entry to its delivery or cancellation. */
export interface ExtensionSend {
	readonly id: string;
	/** The session at receipt: what a hold before admission (the startup wait) is logged against. */
	readonly receipt: ExtensionSendAdmission;
	/** Set once, at transcript admission. */
	admission?: ExtensionSendAdmission;
	/** The open hold episode. */
	episode?: ExtensionSendEpisode;
	/** The latest episode, open or taken: what a restore to the same queue waits for again. */
	lastEpisode?: ExtensionSendEpisode;
	/** Delivered: carried by a written request, or appended to the transcript. */
	delivered?: true;
	cancelled?: ExtensionSendCancellation;
	/**
	 * The bytes the send's record carries ({@link contentKey}), read at {@link ExtensionSendHolds.bind}; undefined when
	 * the record cannot be read without running code, and then only its append delivers it.
	 */
	key?: string;
	/** Allocation order: equal bytes are credited in send order. */
	readonly sequence: number;
}

/** A send, the record one built, or a record no extension send built (which every method skips). */
export type ExtensionSendSubject = ExtensionSend | object | undefined;

let nextSendSequence = 0;

/**
 * One session's extension sends. Every wait such a send makes goes through {@link park} or
 * {@link restore}, and every delivery through {@link settle}. Each method takes a send or the
 * records a queue holds; records no extension send built pass through untouched, so a path that
 * moves IRC records and extension asides together calls it once for the batch.
 */
export class ExtensionSendHolds {
	readonly #snapshot: () => ExtensionSendAdmission;
	readonly #own = new WeakSet<ExtensionSend>();
	/** The send each record belongs to, so a queue path can find the send of what it moves. */
	readonly #sends = new WeakMap<object, ExtensionSend>();
	/** Sends with an open episode: what a disposal cancels. */
	readonly #held = new Set<ExtensionSend>();
	/**
	 * Sends whose record a run committed or the transcript recorded, or that sits in the agent's history after a failed
	 * append, and which are not yet delivered: a request built from that history can carry them before their append.
	 */
	readonly #inHistory = new Set<ExtensionSend>();
	/** Set by {@link cancelHeld}: why a later wait for a prompt is cancelled instead of parked. */
	#promptsClosed?: ExtensionSendCancellation;

	constructor(snapshot: () => ExtensionSendAdmission) {
		this.#snapshot = snapshot;
	}

	/** Allocates the identity of one `sendCustomMessage` call, before any of its awaits. */
	receive(): ExtensionSend {
		const sequence = ++nextSendSequence;
		const send: ExtensionSend = { id: `send-${sequence}`, sequence, receipt: this.#snapshot() };
		this.#own.add(send);
		return send;
	}

	/**
	 * Captures the transcript a send is admitted to. Called once, at the dispatch's entry, before it waits for a
	 * context replacement or normalizes images.
	 */
	admit(send: ExtensionSend): void {
		send.admission = this.#snapshot();
	}

	/**
	 * Binds the record a send built (its image-normalized message), so a queue path that moves it finds the send. The
	 * input replacements a fold or turn applies key only records the session builds itself (model notices, plan
	 * references, mention-bearing prompts, image description notices), never an extension send's record.
	 */
	bind(send: ExtensionSend, record: object): void {
		this.#sends.set(record, send);
		send.key = contentKey(ownValue(record, "content"));
	}

	/** The send of a subject; undefined for a record no extension send built. */
	of(subject: ExtensionSendSubject): ExtensionSend | undefined {
		if (subject === undefined) return undefined;
		return this.#own.has(subject as ExtensionSend) ? (subject as ExtensionSend) : this.#sends.get(subject);
	}

	/**
	 * The subjects, in their order, whose sends are neither delivered nor cancelled: what a path that took them still
	 * owes a delivery or a cancellation. Records no extension send built are left out.
	 */
	outstanding<T extends ExtensionSendSubject>(subjects: readonly T[]): T[] {
		return subjects.filter(subject => !this.#open(subject).next().done);
	}

	/**
	 * Parks sends until `release`, because of `reason`. A recheck that finds the same gate reuses the
	 * open episode and logs nothing; another gate ends it and opens a new one.
	 */
	park(
		subjects: ExtensionSendSubject | readonly ExtensionSendSubject[],
		reason: ExtensionSendHoldReason,
		release: ExtensionSendRelease,
	): void {
		for (const send of this.#open(subjects)) {
			if (send.episode?.reason === reason && send.episode.release === release) continue;
			this.#begin(send, { reason, release }, false);
		}
	}

	/**
	 * Ends the open episode of sends a path took out of their queue to deliver them. The path settles
	 * each, cancels it, or restores it: a restore is a new wait, not this one going on.
	 */
	take(subjects: ExtensionSendSubject | readonly ExtensionSendSubject[]): void {
		for (const send of this.#open(subjects)) {
			send.episode = undefined;
			this.#held.delete(send);
		}
	}

	/**
	 * Reopens a wait after a path put back a send it did not deliver. Pass the live episode when the
	 * previous release cannot consume it again. A wait still open for the same gate keeps its episode.
	 */
	restore(subjects: ExtensionSendSubject | readonly ExtensionSendSubject[], episode?: ExtensionSendEpisode): void {
		for (const send of this.#open(subjects)) {
			// Every queue entry parks, so a send put back was held at least once.
			if (!send.lastEpisode) continue;
			const next = episode ?? send.lastEpisode;
			if (send.episode?.reason === next.reason && send.episode.release === next.release) continue;
			this.#begin(send, next, true);
		}
	}

	/**
	 * Records the delivery of sends by the transcript append that records them: a run's input, a fold, or the
	 * dispatch's own append. A delivered send is out of every method here ({@link #open}).
	 */
	settle(subjects: ExtensionSendSubject | readonly ExtensionSendSubject[]): void {
		for (const send of this.#open(subjects)) this.#deliver(send, { via: "transcript" });
	}

	/**
	 * Logs that the transcript did not record sends whose records the agent's history holds: they stay undelivered
	 * there, for a request that carries them, the transcript replacement that cancels them, or a disposal.
	 */
	unrecorded(
		subjects: ExtensionSendSubject | readonly ExtensionSendSubject[],
		why: "append-failed" | "append-skipped" | "transcript-generation-changed",
	): void {
		for (const send of this.#open(subjects)) {
			logger.debug(EXTENSION_SEND_UNRECORDED_LOG, {
				sendId: send.id,
				...admissionFields(send.admission ?? send.receipt),
				why,
			});
		}
	}

	/**
	 * Records that sends left their queue for the agent's history (a run committed them, the transcript recorded them,
	 * or their append failed) and are not yet delivered: a request that carries them, or their append, delivers them.
	 */
	enterHistory(subjects: ExtensionSendSubject | readonly ExtensionSendSubject[]): void {
		for (const send of this.#open(subjects)) {
			send.episode = undefined;
			this.#held.delete(send);
			this.#inHistory.add(send);
		}
	}

	/** Whether a send waits in the agent's history for a request or its append ({@link enterHistory}). */
	inHistory(subject: ExtensionSendSubject): boolean {
		const send = this.of(subject);
		return send !== undefined && this.#inHistory.has(send);
	}

	/** The undelivered sends in the agent's history ({@link enterHistory}), in send order. */
	historySends(): ExtensionSend[] {
		return [...this.#inHistory].sort((a, b) => a.sequence - b.sequence);
	}

	/**
	 * The undelivered sends a request carries: `messages` is the message list its adapter gets, `history` the agent
	 * history it was built from. Each user or developer message whose bytes equal a send's key is one occurrence of
	 * that key. Delivered or cancelled sends whose records are in `history` take the first occurrences of their key,
	 * so an old equal record cannot stand for a new send a hook dropped; the rest go to the undelivered sends with that
	 * key, in send order. Reads only own data properties, and nothing when no send waits in the history.
	 */
	carried(messages: readonly unknown[], history: readonly object[]): ExtensionSend[] {
		const waiting = new Map<string, ExtensionSend[]>();
		for (const send of this.historySends()) {
			if (send.key === undefined) continue;
			const sends = waiting.get(send.key);
			if (sends) sends.push(send);
			else waiting.set(send.key, [send]);
		}
		if (waiting.size === 0) return [];
		const occurrences = new Map<string, number>();
		for (const message of messages) {
			const role = ownValue(message, "role");
			if (role !== "user" && role !== "developer") continue;
			const key = contentKey(ownValue(message, "content"));
			if (key !== undefined && waiting.has(key)) occurrences.set(key, (occurrences.get(key) ?? 0) + 1);
		}
		if (occurrences.size === 0) return [];
		for (const record of history) {
			const send = this.#sends.get(record);
			if (!send || send.key === undefined || this.#inHistory.has(send)) continue;
			const left = occurrences.get(send.key);
			if (left !== undefined) occurrences.set(send.key, left - 1);
		}
		const carried: ExtensionSend[] = [];
		for (const [key, sends] of waiting) {
			const count = Math.min(sends.length, Math.max(0, occurrences.get(key) ?? 0));
			carried.push(...sends.slice(0, count));
		}
		return carried;
	}

	/** Records that a written request delivered sends {@link carried} found in it. */
	deliver(sends: readonly ExtensionSend[], request: ExtensionSendRequest): void {
		for (const send of this.#open(sends)) this.#deliver(send, { via: "request", ...request });
	}

	/** Records, and logs, that sends will never be delivered: no path is left to settle them. */
	cancel(subjects: ExtensionSendSubject | readonly ExtensionSendSubject[], why: ExtensionSendCancellation): void {
		for (const send of this.#open(subjects)) {
			send.cancelled = why;
			const episode = send.episode;
			send.episode = undefined;
			this.#held.delete(send);
			this.#inHistory.delete(send);
			logger.debug(EXTENSION_SEND_CANCEL_LOG, {
				sendId: send.id,
				...admissionFields(send.admission ?? send.receipt),
				why,
				...(episode ? { heldFor: episode.reason, release: episode.release } : {}),
			});
		}
	}

	/**
	 * Cancels every send still parked: a disposed session fires none of their releases. A send waiting in one of its
	 * dispatch's own awaits ({@link EXTENSION_SEND_DISPATCH_RELEASES}: the startup extension load, its image
	 * normalization, its usage check, its turn preparation) is the exception: that await still ends, and the dispatch
	 * after it delivers or cancels the send; a send whose await throws is cancelled by its own failure. From here on a
	 * send that would wait for a prompt ({@link EXTENSION_SEND_PROMPT_RELEASES}) is cancelled for the same reason: no
	 * prompt comes. A wait a run in progress can end (a turn an admitted send still gets) parks as before.
	 */
	cancelHeld(why: ExtensionSendCancellation): void {
		this.#promptsClosed = why;
		this.cancel(
			[...this.#held].filter(send => !send.episode || !EXTENSION_SEND_DISPATCH_RELEASES[send.episode.release]),
			why,
		);
	}

	/** The sends of `subjects` that are neither delivered nor cancelled. */
	*#open(subjects: ExtensionSendSubject | readonly ExtensionSendSubject[]): Generator<ExtensionSend> {
		const list = Array.isArray(subjects) ? subjects : [subjects];
		for (const subject of list) {
			const send = this.of(subject);
			if (send && !send.delivered && !send.cancelled) yield send;
		}
	}

	#begin(send: ExtensionSend, episode: ExtensionSendEpisode, restored: boolean): void {
		if (this.#promptsClosed && EXTENSION_SEND_PROMPT_RELEASES[episode.release]) {
			this.cancel(send, this.#promptsClosed);
			return;
		}
		send.episode = episode;
		send.lastEpisode = episode;
		this.#held.add(send);
		logger.debug(EXTENSION_SEND_HOLD_LOG, {
			sendId: send.id,
			// A send waiting before its admission (the startup extension load) is logged against the
			// session that received it; its delivery target is bound when that wait ends.
			...admissionFields(send.admission ?? send.receipt),
			reason: episode.reason,
			release: episode.release,
			releasedBy: EXTENSION_SEND_HOLD_RELEASES[episode.release],
			...(restored ? { restored } : {}),
		});
	}

	#deliver(send: ExtensionSend, how: Record<string, unknown>): void {
		send.delivered = true;
		send.episode = undefined;
		this.#held.delete(send);
		this.#inHistory.delete(send);
		logger.debug(EXTENSION_SEND_DELIVERED_LOG, {
			sendId: send.id,
			...admissionFields(send.admission ?? send.receipt),
			...how,
		});
	}
}

function admissionFields(admission: ExtensionSendAdmission): Record<string, unknown> {
	return {
		session: admission.instanceKey,
		transcript: admission.transcriptId,
		...(admission.transcriptFile === undefined ? {} : { transcriptFile: admission.transcriptFile }),
		sessionGeneration: admission.sessionGeneration,
	};
}

/** What {@link ownValue} returns for a value it cannot read without running code. */
const UNREADABLE = Symbol("unreadable");

/**
 * An object's own data property, read without running code: a proxy (whose descriptor lookup is a trap) or an
 * accessor gives {@link UNREADABLE}.
 */
function ownValue(object: unknown, key: string): unknown {
	if (object === null || typeof object !== "object" || utilTypes.isProxy(object)) return UNREADABLE;
	const descriptor = Object.getOwnPropertyDescriptor(object, key);
	if (descriptor === undefined) return undefined;
	return "value" in descriptor ? descriptor.value : UNREADABLE;
}

/**
 * The bytes a message content carries, as one string: its parts in order, a string being one text part, a text part
 * its text, an image part its MIME type and data. Undefined for content with any other part or any part it cannot
 * read without running code.
 */
export function contentKey(content: unknown): string | undefined {
	if (typeof content === "string") return JSON.stringify([["text", content]]);
	if (!Array.isArray(content)) return undefined;
	const length = ownValue(content, "length");
	if (typeof length !== "number") return undefined;
	const parts: string[][] = [];
	for (let index = 0; index < length; index++) {
		const part = ownValue(content, String(index));
		const type = ownValue(part, "type");
		if (type === "text") {
			const text = ownValue(part, "text");
			if (typeof text !== "string") return undefined;
			parts.push(["text", text]);
		} else if (type === "image") {
			const mimeType = ownValue(part, "mimeType");
			const data = ownValue(part, "data");
			if (typeof mimeType !== "string" || typeof data !== "string") return undefined;
			parts.push(["image", mimeType, data]);
		} else return undefined;
	}
	return JSON.stringify(parts);
}
