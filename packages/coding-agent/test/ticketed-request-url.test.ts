import { afterEach, expect, it } from "bun:test";
import { addModelCallGuard, ModelCallRefusedError } from "@oh-my-pi/pi-ai/model-call-guard";
import type { Api, Model } from "@oh-my-pi/pi-ai/types";
import { ticketedRequestUrl } from "@oh-my-pi/pi-coding-agent/session/provider-send";
import { fetchWithRetry } from "@oh-my-pi/pi-utils";
import { sessionlessTicket } from "./helpers/send-ticket";

// `ticketedRequestUrl` reads the model-call guards before each attempt of a `fetchWithRetry` request, on its own: a
// guard that already refuses holds the first attempt, and a guard that starts refusing between two attempts holds the
// next one, so the request ends unretried. The control answers the URL for every attempt while no guard refuses.
// `fetchWithRetry` numbers its attempts from 0. The rows cover every attempt of Gemini's two requests
// (`web/search/providers/gemini.ts`, `maxAttempts: MAX_RETRIES + 1`), with the count read from that file.

const URL_OF_REQUEST = "https://generativelanguage.invalid/v1/models/row:generateContent";
const REASON = "the model is cooling down";
const model = { provider: "google", id: "url-row-gemini", api: "google-generative-ai" } as unknown as Model<Api>;

const GEMINI_SOURCE = await Bun.file(new URL("../src/web/search/providers/gemini.ts", import.meta.url)).text();
const MAX_RETRIES = Number(/^const MAX_RETRIES = (\d+);$/m.exec(GEMINI_SOURCE)?.[1]);
/** The attempts of one Gemini request, and their indexes. */
const ATTEMPTS = MAX_RETRIES + 1;
const INDEXES = Array.from({ length: ATTEMPTS }, (_, index) => index);

let removeGuard: (() => void) | undefined;
afterEach(() => {
	removeGuard?.();
	removeGuard = undefined;
});

/** The URL an attempt reads, or `held` when the guards refuse it. */
function attempt(url: (attempt: number) => string, n: number): string {
	try {
		return url(n);
	} catch (error) {
		return error instanceof ModelCallRefusedError ? "held" : `error: ${String(error)}`;
	}
}

it("reads Gemini's attempt count, which both of its requests use", () => {
	expect(MAX_RETRIES).toBeGreaterThan(0);
	expect(GEMINI_SOURCE.match(/maxAttempts: MAX_RETRIES \+ 1,/g)).toHaveLength(2);
});

it("answers the URL for each attempt while no guard refuses", () => {
	const url = ticketedRequestUrl(sessionlessTicket(), model, URL_OF_REQUEST);
	expect(INDEXES.map(n => attempt(url, n))).toEqual(INDEXES.map(() => URL_OF_REQUEST));
});

it.each(INDEXES)("holds attempt %d when a guard starts refusing just before it", index => {
	const url = ticketedRequestUrl(sessionlessTicket(), model, URL_OF_REQUEST);
	const before = INDEXES.slice(0, index).map(n => attempt(url, n));
	removeGuard = addModelCallGuard({ refuse: () => REASON });
	expect([...before, attempt(url, index)]).toEqual([...before.map(() => URL_OF_REQUEST), "held"]);
});

// The same, through `fetchWithRetry` itself with Gemini's attempt count. The fake fetch answers 503 to every attempt
// but the last and 200 to the last, and a guard that starts refusing does so inside a call, before the retry's wait.
// A guard that already refuses holds attempt 0, so nothing is sent; one that starts refusing after attempt k holds
// attempt k + 1 before it is sent, so the request ends held and never gets the 200. The control sends every attempt
// and gets the 200 on the last.
interface RetryCell {
	guard: string;
	/** The call after which a guard starts refusing: 0 is before the first attempt; none is never. */
	refuseAfterCalls?: number;
	expected: { attempts: number[]; outcome: string; calls: number };
}

const RETRY_CELLS: RetryCell[] = [
	{ guard: "no guard refuses", expected: { attempts: INDEXES, outcome: "200", calls: ATTEMPTS } },
	...INDEXES.map(index => ({
		guard: index === 0 ? "a guard already refuses" : `a guard starts refusing after attempt ${index - 1}`,
		refuseAfterCalls: index,
		expected: { attempts: INDEXES.slice(0, index + 1), outcome: "held", calls: index },
	})),
];

it.each(RETRY_CELLS)("a fetchWithRetry request where $guard", async ({ refuseAfterCalls, expected }) => {
	const url = ticketedRequestUrl(sessionlessTicket(), model, URL_OF_REQUEST);
	const attempts: number[] = [];
	const calls: string[] = [];
	if (refuseAfterCalls === 0) removeGuard = addModelCallGuard({ refuse: () => REASON });
	let outcome: string;
	try {
		const response = await fetchWithRetry(
			index => {
				attempts.push(index);
				return url(index);
			},
			{
				maxAttempts: ATTEMPTS,
				defaultDelayMs: () => 0,
				fetch: async input => {
					calls.push(String(input));
					if (calls.length === refuseAfterCalls) removeGuard = addModelCallGuard({ refuse: () => REASON });
					return new Response(null, { status: calls.length < ATTEMPTS ? 503 : 200 });
				},
			},
		);
		outcome = String(response.status);
	} catch (error) {
		outcome = error instanceof ModelCallRefusedError ? "held" : String(error);
	}
	expect({ attempts, outcome, calls: calls.length }).toEqual(expected);
});
