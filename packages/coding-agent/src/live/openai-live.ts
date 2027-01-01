/**
 * GPT-Live on OpenAI's own API (`live.provider: openai`), billed to the key of the `openai` provider: where a
 * call goes, and OpenAI's form of the public dialect in `public-protocol.ts`.
 *
 * It differs from Stencil Cloud's socket in three ways: a delegation can arrive before the transcript of the
 * words that led to it, the sideband repeats events the data channel delivered, and an `error` refuses one
 * message while the session stays open.
 */
import { isRecord, logger } from "@oh-my-pi/pi-utils";
import { kNoAuth } from "../config/model-provider-discovery";
import type { ModelRegistry } from "../config/model-registry";
import type { LiveClientMessage, LiveServerEvent } from "./protocol";
import { PublicLiveAdapter, parseRecord, toPublicLiveMessage } from "./public-protocol";

/** The model provider whose key and base URL a call uses; also its proxy scope. */
export const OPENAI_PROVIDER = "openai";

/** Prefix of user-facing errors from OpenAI's API. */
export const OPENAI_LIVE_LABEL = "GPT-Live";

const DEFAULT_OPENAI_BASE_URL = "https://api.openai.com/v1";

/** The longest a delegation waits for the transcript of the words that led to it. */
const WORDS_WAIT_MS = 3_000;
/** A delegation that has words goes once no more of them came for this long. */
const WORDS_QUIET_MS = 1_000;
/** Words spoken longer than this before a delegation did not lead to it. */
const WORDS_WINDOW_MS = 60_000;
/** The request of a delegation none of whose words were transcribed. */
const NO_WORDS = "No words of the user were transcribed for this request. Say so, and ask the user to say it again.";

/** Events remembered to drop repeats; the sideband repeats at most the 3 s before it attached. */
const SEEN_EVENTS_LIMIT = 1_024;

/** Starts the `event_id` of messages the voice speaks, so that an `error` about one names it. */
const SPOKEN_EVENT_ID = "omp_spoken_";
const SILENT_EVENT_ID = "omp_silent_";

/** The model registry calls that find a call's key and base URL. */
export type OpenAILiveRegistry = Pick<ModelRegistry, "getProviderBaseUrl" | "getApiKeyForProvider">;

/** Where a call goes and with which key. */
export interface OpenAILiveRoute {
	/** Base URL the live paths hang off, e.g. `https://api.openai.com/v1`. */
	baseUrl: string;
	apiKey: string;
}

/**
 * The key and base URL of the `openai` provider, as omp resolves them for any OpenAI model: a gateway that
 * models.yml sets as its base URL gets the call too.
 */
export async function resolveOpenAILiveRoute(
	registry: OpenAILiveRegistry,
	sessionId: string,
): Promise<OpenAILiveRoute> {
	const apiKey = await registry.getApiKeyForProvider(OPENAI_PROVIDER, sessionId);
	if (!apiKey || apiKey === kNoAuth) {
		throw new Error(
			"live.provider openai: the openai provider has no key (its apiKey in models.yml, or OPENAI_API_KEY)",
		);
	}
	return { baseUrl: registry.getProviderBaseUrl(OPENAI_PROVIDER)?.trim() || DEFAULT_OPENAI_BASE_URL, apiKey };
}

/** Takes `apiKey` out of a text: a server can repeat the request's bearer in anything it sends. */
export function redactApiKey(text: string, apiKey: string): string {
	return text.replaceAll(apiKey, "[key]").replaceAll(encodeURIComponent(apiKey), "[key]");
}

/** A fragment of the user's speech that no request holds yet. */
interface UserWords {
	text: string;
	/** Start on the session timeline (ms); a gateway that rewrites events can leave it out. */
	start: number | undefined;
	/** Counts the user's turns: a request is made of one turn's words. */
	turn: number;
}

/** A delegation whose words may still be on their way. */
interface WaitingDelegation {
	event: Record<string, unknown>;
	/** Its place on the session timeline (ms): the user's words before it led to it. */
	offset: number;
	/** When it arrived (`performance.now()`). */
	since: number;
}

/**
 * {@link PublicLiveAdapter} for OpenAI's API. A delegation is handed over once the user's transcript has passed
 * its offset, or no more words came for {@link WORDS_QUIET_MS}, or after {@link WORDS_WAIT_MS} (timed by the
 * caller, through {@link dueAt} and {@link handOverDue}). Its request is the user's last turn before the offset;
 * earlier turns, and words transcribed after the hand-over, reach the agent as conversation. No delegation is
 * dropped: one without any words says so.
 */
export class OpenAILiveAdapter extends PublicLiveAdapter {
	/** Takes the key out of server text bound for an error or a log. */
	readonly #redact: (text: string) => string;
	readonly #seen = new Set<string>();
	#words: UserWords[] = [];
	#wordsAt = Number.NEGATIVE_INFINITY;
	#turn = 0;
	/** How far the user's transcript has come on the session timeline (ms). */
	#transcribedTo = Number.NEGATIVE_INFINITY;
	/** Offset of the latest delegation handed over: words from before it came too late for its request. */
	#handedOverTo = Number.NEGATIVE_INFINITY;
	readonly #waiting: WaitingDelegation[] = [];
	#sent = 0;

	constructor(redact: (text: string) => string) {
		super();
		this.#redact = redact;
	}

	override receive(payload: unknown): LiveServerEvent[] {
		const event = parseRecord(payload);
		if (!event || this.#isRepeat(event.event_id)) return [];
		switch (event.type) {
			case "session.input_transcript.delta":
				return this.#hear(event);
			case "session.delegation.created":
				return this.#delegate(event);
			case "error":
				return this.#refusal(event.error);
			// Copies of the call's audio, many a second, and receipts of omp's messages: not worth a log line each.
			case "session.input_audio.append":
			case "session.output_audio.delta":
			case "session.thinking.appended":
			case "session.commentary.appended":
				return [];
			default:
				return this.#countTurns(super.receive(event));
		}
	}

	override endTurns(): LiveServerEvent[] {
		return this.#countTurns(super.endTurns());
	}

	/** When the oldest waiting delegation goes with the words it has (`performance.now()`); undefined while none waits. */
	get dueAt(): number | undefined {
		const next = this.#waiting[0];
		if (!next) return undefined;
		if (next.offset <= this.#transcribedTo) return next.since;
		const latest = next.since + WORDS_WAIT_MS;
		if (this.#lastTurnBefore(next.offset).length === 0) return latest;
		return Math.min(latest, Math.max(next.since, this.#wordsAt) + WORDS_QUIET_MS);
	}

	/** Hands over each delegation that is due, oldest first. */
	handOverDue(): LiveServerEvent[] {
		const events: LiveServerEvent[] = [];
		for (let due = this.dueAt; due !== undefined && due <= performance.now(); due = this.dueAt) {
			const next = this.#waiting.shift();
			if (next) events.push(...this.#handOver(next));
		}
		return events;
	}

	/** The wire form of `message`: progress is silent thinking, everything else is for the voice to say. */
	encode(message: LiveClientMessage): object {
		const wire = toPublicLiveMessage(message);
		this.#sent += 1;
		if ("channel" in message && message.channel === "commentary") {
			return { ...wire, type: "session.thinking.append", event_id: `${SILENT_EVENT_ID}${this.#sent}` };
		}
		return { ...wire, event_id: `${SPOKEN_EVENT_ID}${this.#sent}` };
	}

	#isRepeat(id: unknown): boolean {
		if (typeof id !== "string") return false;
		if (this.#seen.has(id)) return true;
		this.#seen.add(id);
		if (this.#seen.size > SEEN_EVENTS_LIMIT) {
			const [oldest] = this.#seen;
			if (oldest !== undefined) this.#seen.delete(oldest);
		}
		return false;
	}

	#countTurns(events: LiveServerEvent[]): LiveServerEvent[] {
		for (const event of events) if (event.type === "turn.done" && event.turn.role === "user") this.#turn += 1;
		return events;
	}

	#hear(event: Record<string, unknown>): LiveServerEvent[] {
		const { delta } = event;
		if (typeof delta !== "string" || !delta) return [];
		const start = typeof event.start_ms === "number" ? event.start_ms : undefined;
		// Before the turn grows: these words may start after the offset of a request that still waits.
		if (start !== undefined) this.#transcribedTo = Math.max(this.#transcribedTo, start);
		const events = this.handOverDue();
		events.push(...this.#countTurns(super.receive(event)));
		if (start === undefined || start >= this.#handedOverTo) {
			this.#words.push({ text: delta, start, turn: this.#turn });
			this.#wordsAt = performance.now();
		}
		if (typeof event.end_ms === "number") this.#transcribedTo = Math.max(this.#transcribedTo, event.end_ms);
		events.push(...this.handOverDue());
		return events;
	}

	#delegate(event: Record<string, unknown>): LiveServerEvent[] {
		const { delegation, offset_ms: offset } = event;
		if (!isRecord(delegation) || typeof delegation.id !== "string" || delegation.target !== "client") return [];
		this.#waiting.push({
			event,
			offset: typeof offset === "number" ? offset : this.#transcribedTo,
			since: performance.now(),
		});
		return this.handOverDue();
	}

	/** The words of the user's last turn before `offset`; none when it is too long ago to have led to a request there. */
	#lastTurnBefore(offset: number): UserWords[] {
		const before = this.#words.filter(words => words.start === undefined || words.start < offset);
		const last = before.at(-1);
		if (!last || (last.start !== undefined && last.start < offset - WORDS_WINDOW_MS)) return [];
		return before.filter(words => words.turn === last.turn);
	}

	#handOver({ event, offset }: WaitingDelegation): LiveServerEvent[] {
		let request = "";
		for (const words of this.#lastTurnBefore(offset)) request += words.text;
		const events = this.#countTurns(super.receive(event)).map((adapted): LiveServerEvent =>
			adapted.type === "delegation.created"
				? {
						...adapted,
						item: { ...adapted.item, content: [{ type: "input_text", text: request.trim() || NO_WORDS }] },
					}
				: adapted,
		);
		// What the user said after the offset opens the turn that follows.
		this.#words = this.#words
			.filter(words => words.start !== undefined && words.start >= offset)
			.map(words => ({ ...words, turn: this.#turn }));
		this.#handedOverTo = Math.max(this.#handedOverTo, offset);
		return events;
	}

	/** Only a refused answer ends the call: the user would wait for words that never come. */
	#refusal(error: unknown): LiveServerEvent[] {
		const { client_event_id: id, message }: Record<string, unknown> = isRecord(error) ? error : {};
		if (typeof id === "string" && id.startsWith(SPOKEN_EVENT_ID)) {
			const reason = typeof message === "string" ? this.#redact(message) : "no reason given";
			return [{ type: "error", message: `${OPENAI_LIVE_LABEL} refused the agent's answer: ${reason}` }];
		}
		logger.warn("GPT-Live reported an error; the call goes on", {
			error: this.#redact(JSON.stringify(error) ?? "none given"),
		});
		return [];
	}
}
