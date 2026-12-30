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
 * reason: the second wait is a new one. A send settles where it is delivered (the model input a run
 * commits, a fold into the transcript, or the transcript append), and a withdrawal, a disposal or a
 * committed transcript replacement logs its cancellation.
 */
import { logger } from "@oh-my-pi/pi-utils";

/** The log message of one hold episode. */
export const EXTENSION_SEND_HOLD_LOG = "Extension send held for a later delivery";
/** The log message of a send that will never be delivered. */
export const EXTENSION_SEND_CANCEL_LOG = "Extension send cancelled before delivery";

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
	"idle-delivery-window": "the idle delivery window closing or a prompt taking its pending deliveries",
	"mode-exit-drain": "the mode exit ending, whose drain resumes the queued asides",
	"image-normalization": "the image normalization of the send's record finishing, in the dispatch the send waits in",
	"usage-preflight":
		"the usage check before the send's turn finishing: its quota lookup, and a fallback confirmation it asks a person for",
} as const;

/** A release event of {@link EXTENSION_SEND_HOLD_RELEASES}. */
export type ExtensionSendRelease = keyof typeof EXTENSION_SEND_HOLD_RELEASES;

/** An await the send's own dispatch, rather than a queue, is responsible for finishing. */
export const EXTENSION_SEND_DISPATCH_RELEASES: Readonly<Partial<Record<ExtensionSendRelease, true>>> = {
	"startup-extension-load": true,
	"image-normalization": true,
	"usage-preflight": true,
};

/** Why a send waits: the gate. {@link ExtensionSendRelease} is the event that opens it. */
export type ExtensionSendHoldReason =
	| "startup-extension-load"
	| "context-replacement"
	| "session-transition"
	| "acp-client-owns-turns"
	| "awaiting-prompt"
	| "streaming"
	| "pooled-contract"
	| "mode-exit"
	| "awaiting-assignment"
	| "admitted-submission"
	| "next-prompt"
	| "image-normalization"
	| "usage-preflight";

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
	/** Delivered: committed as model input or appended to the transcript. */
	delivered?: true;
	cancelled?: ExtensionSendCancellation;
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

	constructor(snapshot: () => ExtensionSendAdmission) {
		this.#snapshot = snapshot;
	}

	/** Allocates the identity of one `sendCustomMessage` call, before any of its awaits. */
	receive(): ExtensionSend {
		const send: ExtensionSend = { id: `send-${++nextSendSequence}`, receipt: this.#snapshot() };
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

	/** Binds the record a send built, so a queue path that moves or replaces it finds the send. */
	bind(send: ExtensionSend, record: object): void {
		this.#sends.set(record, send);
	}

	/** The send of a subject; undefined for a record no extension send built. */
	of(subject: ExtensionSendSubject): ExtensionSend | undefined {
		if (subject === undefined) return undefined;
		return this.#own.has(subject as ExtensionSend) ? (subject as ExtensionSend) : this.#sends.get(subject);
	}

	/** Subjects whose queues or dispatch still owe delivery or cancellation, in their original order. */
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
			if (!send.lastEpisode) continue;
			const restored = episode ?? send.lastEpisode;
			if (send.episode?.reason === restored.reason && send.episode.release === restored.release) continue;
			this.#begin(send, restored, true);
		}
	}

	/**
	 * Records the delivery of sends: the model input a run committed, a fold into the transcript, or the dispatch's own
	 * append. A delivered send is out of every method here ({@link #open}); leaving {@link #held} only frees it.
	 */
	settle(subjects: ExtensionSendSubject | readonly ExtensionSendSubject[]): void {
		for (const send of this.#open(subjects)) {
			send.delivered = true;
			this.#held.delete(send);
		}
	}

	/** Records, and logs, that sends will never be delivered: no path is left to settle them. */
	cancel(subjects: ExtensionSendSubject | readonly ExtensionSendSubject[], why: ExtensionSendCancellation): void {
		for (const send of this.#open(subjects)) {
			send.cancelled = why;
			const episode = send.episode;
			send.episode = undefined;
			this.#held.delete(send);
			logger.debug(EXTENSION_SEND_CANCEL_LOG, {
				sendId: send.id,
				...admissionFields(send.admission ?? send.receipt),
				why,
				...(episode ? { heldFor: episode.reason, release: episode.release } : {}),
			});
		}
	}

	/**
	 * Cancels every send still parked: a disposed session fires none of their releases. A send waiting
	 * for its own dispatch can still finish the await, then deliver or cancel itself.
	 */
	cancelHeld(why: ExtensionSendCancellation): void {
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
}

function admissionFields(admission: ExtensionSendAdmission): Record<string, unknown> {
	return {
		session: admission.instanceKey,
		transcript: admission.transcriptId,
		...(admission.transcriptFile === undefined ? {} : { transcriptFile: admission.transcriptFile }),
		sessionGeneration: admission.sessionGeneration,
	};
}
