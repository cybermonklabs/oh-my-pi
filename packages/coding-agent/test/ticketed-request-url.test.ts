import { afterEach, expect, it } from "bun:test";
import { addModelCallGuard, ModelCallRefusedError } from "@oh-my-pi/pi-ai/model-call-guard";
import type { Api, Model } from "@oh-my-pi/pi-ai/types";
import { ticketedRequestUrl } from "@oh-my-pi/pi-coding-agent/session/provider-send";
import { fetchWithRetry } from "@oh-my-pi/pi-utils";
import { sessionlessTicket } from "./helpers/send-ticket";

// `ticketedRequestUrl` reads the model-call guards before each attempt of a `fetchWithRetry` request, on its own: a
// guard that already refuses holds the first attempt, and a guard that starts refusing between two attempts holds the
// next one, so the request ends unretried. The control answers the URL for every attempt while no guard refuses.
// `fetchWithRetry` numbers its attempts from 0: the first attempt reads index 0, the second 1 and the third 2.

const URL_OF_REQUEST = "https://generativelanguage.invalid/v1/models/row:generateContent";
const REASON = "the model is cooling down";
const model = { provider: "google", id: "url-row-gemini", api: "google-generative-ai" } as unknown as Model<Api>;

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

it("answers the URL for each attempt while no guard refuses", () => {
	const url = ticketedRequestUrl(sessionlessTicket(), model, URL_OF_REQUEST);
	expect([0, 1, 2].map(n => attempt(url, n))).toEqual([URL_OF_REQUEST, URL_OF_REQUEST, URL_OF_REQUEST]);
});

it("holds attempt 0 when a guard already refuses", () => {
	const url = ticketedRequestUrl(sessionlessTicket(), model, URL_OF_REQUEST);
	removeGuard = addModelCallGuard({ refuse: () => REASON });
	expect(attempt(url, 0)).toBe("held");
});

it("holds attempt 1 after a guard starts refusing", () => {
	const url = ticketedRequestUrl(sessionlessTicket(), model, URL_OF_REQUEST);
	const first = attempt(url, 0);
	removeGuard = addModelCallGuard({ refuse: () => REASON });
	expect([first, attempt(url, 1)]).toEqual([URL_OF_REQUEST, "held"]);
});

it("holds attempt 2 after a guard starts refusing", () => {
	const url = ticketedRequestUrl(sessionlessTicket(), model, URL_OF_REQUEST);
	const first = [attempt(url, 0), attempt(url, 1)];
	removeGuard = addModelCallGuard({ refuse: () => REASON });
	expect([...first, attempt(url, 2)]).toEqual([URL_OF_REQUEST, URL_OF_REQUEST, "held"]);
});

// The same, through `fetchWithRetry` itself with three attempts. The fake fetch answers 503, 503, then 200, and a
// guard that starts refusing does so inside a call, before the retry's wait. A guard that already refuses holds
// attempt 0, so nothing is sent; one that starts refusing after attempt 0 or 1 holds the next attempt before it is
// sent, so the request ends held and never gets the 200. The control retries twice and gets the 200.
interface RetryCell {
	guard: string;
	/** The call after which a guard starts refusing: 0 is before the first attempt; none is never. */
	refuseAfterCalls?: number;
	expected: { attempts: number[]; outcome: string; calls: number };
}

const RETRY_CELLS: RetryCell[] = [
	{ guard: "no guard refuses", expected: { attempts: [0, 1, 2], outcome: "200", calls: 3 } },
	{ guard: "a guard already refuses", refuseAfterCalls: 0, expected: { attempts: [0], outcome: "held", calls: 0 } },
	{
		guard: "a guard starts refusing after attempt 0",
		refuseAfterCalls: 1,
		expected: { attempts: [0, 1], outcome: "held", calls: 1 },
	},
	{
		guard: "a guard starts refusing after attempt 1",
		refuseAfterCalls: 2,
		expected: { attempts: [0, 1, 2], outcome: "held", calls: 2 },
	},
];

it.each(RETRY_CELLS)("a three-attempt fetchWithRetry request where $guard", async ({ refuseAfterCalls, expected }) => {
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
				maxAttempts: 3,
				defaultDelayMs: () => 0,
				fetch: async input => {
					calls.push(String(input));
					if (calls.length === refuseAfterCalls) removeGuard = addModelCallGuard({ refuse: () => REASON });
					return new Response(null, { status: calls.length < 3 ? 503 : 200 });
				},
			},
		);
		outcome = String(response.status);
	} catch (error) {
		outcome = error instanceof ModelCallRefusedError ? "held" : String(error);
	}
	expect({ attempts, outcome, calls: calls.length }).toEqual(expected);
});
