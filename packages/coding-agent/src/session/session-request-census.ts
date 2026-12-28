/**
 * The census of the requests an {@link AgentSession} sends to a provider.
 *
 * Every request takes what it sends from the session's request builder (`AgentSession.#requestConversation`), the
 * one reader of the session's stale mark: after a committed transition (`/tree`, a checkpoint rewind, a handoff)
 * failed to install its context, the live history lacks what the journal holds, and the builder rebuilds it from the
 * journal or refuses with the cause. The builder issues a ticket for each request it lets through. Every provider call
 * the session makes passes one check of its ticket ({@link SessionRequestCensus.admit}): the main loop's calls through
 * the agent's provider-call guard, the side requests through the session's side stream, the advisors' requests
 * through the advisor stream, the prompt-cache warmer's replays through the guard the session installs on the warmer,
 * and the requests whose transport the session does not own (judgments, title requests, remote compactions) through a
 * dispatch hold the transport reads in the step that sends. A call without a ticket the builder issued is a path that
 * built its own request: it is refused before anything is sent, in production as in tests
 * ({@link SessionRequestCensusError}).
 */
import type { DispatchHold } from "@oh-my-pi/pi-ai";

/**
 * What a path's request is built from, and so what the builder does while the session is stale:
 * - `turn`: a run the path starts snapshots the live history; the builder rebuilds it from the journal first (an
 *   agent already streaming refuses with `AgentBusyError`, as a run start does). The run's calls take `model-call`
 *   tickets.
 * - `run`: a request that sends a history captured before it (a model call of a run in flight, which captured it
 *   when the run started; a warm replay of an earlier request; an advisor's reviews of the primary's turns): refused.
 * - `side`: a request outside the agent loop that sends the live history: rebuilt from the journal first, refused
 *   while a run streams on it.
 * - `journal`: a request built from the journal's entries, never from the live history: no rebuild needed.
 */
export type SessionRequestSource = "turn" | "run" | "side" | "journal";

/** Every path by which a session sends a provider request, by name, with what its request is built from. */
export const SESSION_REQUEST_PATHS = {
	prompt: { source: "turn", sends: "a prompt's run: the live history" },
	continuation: { source: "turn", sends: "a continuation's run (`Agent.continue`): the live history" },
	"irc-wake": { source: "turn", sends: "an IRC wake's run: the live history" },
	"idle-delivery": { source: "turn", sends: "the run an idle yield-queue delivery starts: the live history" },
	"custom-message": { source: "turn", sends: "the run a custom message with `triggerTurn` starts: the live history" },
	resume: { source: "turn", sends: "a resume's runs: the live history, read before the resume" },
	"model-call": { source: "run", sends: "each model call of a run: the history the run took at its start" },
	"cache-warm": {
		source: "run",
		sends: "a prompt-cache warm replay of the main loop's latest request: the history that request sent",
	},
	advisor: {
		source: "run",
		sends: "an advisor's request: the primary history its reviews captured at the primary's turn boundaries",
	},
	ephemeral: { source: "side", sends: "a side turn (`/btw`, `/omfg`, a composer prediction): the live history" },
	handoff: { source: "side", sends: "a handoff document request: the live history" },
	"prewalk-classifier": {
		source: "side",
		sends: "the auto-prewalk classifier's judgment: the live history's latest request and reply",
	},
	"title-drift": { source: "side", sends: "the title-drift judgment: the live history's latest turns" },
	"replan-title": {
		source: "side",
		sends: "a title request from the conversation (`/rename`, a deferred or refreshed title): the live history",
	},
	"compaction-summary": { source: "journal", sends: "a compaction's summary request: the branch's entries" },
	"remote-compaction": {
		source: "journal",
		sends: "every request a compaction puts on the wire itself (remote, provider-native): the branch's entries",
	},
	"branch-summary": { source: "journal", sends: "a `/tree` branch summary request: the left branch's entries" },
} as const satisfies Record<string, { source: SessionRequestSource; sends: string }>;

/** A path by which a session sends a provider request ({@link SESSION_REQUEST_PATHS}). */
export type SessionRequestPath = keyof typeof SESSION_REQUEST_PATHS;

/** The builder's admission of one request: what a provider call shows the census. */
export interface SessionRequestTicket {
	readonly path: SessionRequestPath;
	/**
	 * The session's count of stale marks when the builder issued the ticket. A mark after it means a transition
	 * committed and failed its install while the request was being built: what the builder handed out is no longer
	 * what the journal holds.
	 */
	readonly staleMarks: number;
}

/** A provider call of the session that carries no ticket its request builder issued. */
export class SessionRequestCensusError extends Error {
	override readonly name = "SessionRequestCensusError";
}

/** The key of the ticket in a side request's stream options; never sent, the side stream takes it off. */
const REQUEST_TICKET = Symbol("session-request-ticket");

/** `options` carrying `ticket`, for the session's side stream ({@link takeRequestTicket}). */
export function carryRequestTicket<Options extends object>(
	options: Options | undefined,
	ticket: SessionRequestTicket,
): Options {
	return { ...(options as Options), [REQUEST_TICKET]: ticket };
}

/** The ticket `options` carry ({@link carryRequestTicket}), and the options without it. */
export function takeRequestTicket<Options extends object>(
	options: Options | undefined,
): { ticket: unknown; options: Options | undefined } {
	if (!options || !(REQUEST_TICKET in options)) return { ticket: undefined, options };
	const { [REQUEST_TICKET]: ticket, ...rest } = options as Options & { [REQUEST_TICKET]: unknown };
	return { ticket, options: rest as Options };
}

/** The tickets one session's request builder issued, and the check each provider call of the session passes. */
export class SessionRequestCensus {
	readonly #issued = new WeakSet<SessionRequestTicket>();

	/** A ticket for one request of `path`, issued while the session had `staleMarks` stale marks. Only the builder calls it. */
	issue(path: SessionRequestPath, staleMarks: number): SessionRequestTicket {
		const ticket: SessionRequestTicket = Object.freeze({ path, staleMarks });
		this.#issued.add(ticket);
		return ticket;
	}

	/**
	 * The ticket of the provider call `call` names when it is one this census issued; otherwise
	 * {@link SessionRequestCensusError}, thrown before anything is sent.
	 */
	admit(ticket: unknown, call: string): SessionRequestTicket {
		if (typeof ticket === "object" && ticket !== null && this.#issued.has(ticket as SessionRequestTicket)) {
			return ticket as SessionRequestTicket;
		}
		throw new SessionRequestCensusError(
			`${call} reached the provider without a ticket from the session's request builder, so nothing checked that ` +
				`it sends what the journal holds. Known request paths: ${Object.keys(SESSION_REQUEST_PATHS).join(", ")}.`,
		);
	}
}

/**
 * The census check `admit` of one request, as a dispatch hold for a transport the session does not own (a judgment, a
 * title request, a compaction's own requests): the transport runs it when it asks the hold, and again at the hold's
 * probe ({@link DispatchHold.isClosed}), which it reads in the synchronous step that sends. A check that throws fails
 * the attempt with nothing sent. The probe reads open whenever the check passes; a pause gate composes around it.
 */
export function censusDispatchHold(admit: () => void): DispatchHold {
	const hold: DispatchHold = () => admit();
	hold.isClosed = () => {
		admit();
		return false;
	};
	return hold;
}
