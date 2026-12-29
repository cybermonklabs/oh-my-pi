import { afterEach, expect, it } from "bun:test";
import { addModelCallGuard, ModelCallRefusedError } from "@oh-my-pi/pi-ai/model-call-guard";
import type { Api, Model } from "@oh-my-pi/pi-ai/types";
import { ticketedRequestUrl } from "@oh-my-pi/pi-coding-agent/session/provider-send";
import { fetchWithRetry } from "@oh-my-pi/pi-utils";
import { sessionlessTicket } from "./helpers/send-ticket";

// `ticketedRequestUrl` reads the model-call guards before each attempt of a `fetchWithRetry` request, on its own: a
// guard that starts refusing between two attempts holds the second, and the request ends unretried. The control
// answers the URL for every attempt while no guard refuses. `fetchWithRetry` numbers its attempts from 0, so the
// second attempt reads index 1.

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
	expect([attempt(url, 0), attempt(url, 1)]).toEqual([URL_OF_REQUEST, URL_OF_REQUEST]);
});

it("holds the attempt after a guard starts refusing", () => {
	const url = ticketedRequestUrl(sessionlessTicket(), model, URL_OF_REQUEST);
	const first = attempt(url, 0);
	removeGuard = addModelCallGuard({ refuse: () => REASON });
	expect([first, attempt(url, 1)]).toEqual([URL_OF_REQUEST, "held"]);
});

// The same, through `fetchWithRetry` itself: its first attempt gets a retryable 503, and a guard that starts refusing
// then holds the retry before it is sent. The control retries and gets the 200.
it.each([false, true])(
	"a fetchWithRetry request meets a guard that starts refusing after its first attempt (%p)",
	async refuse => {
		const url = ticketedRequestUrl(sessionlessTicket(), model, URL_OF_REQUEST);
		const attempts: number[] = [];
		const calls: string[] = [];
		let outcome: string;
		try {
			const response = await fetchWithRetry(
				index => {
					attempts.push(index);
					return url(index);
				},
				{
					maxAttempts: 2,
					defaultDelayMs: () => 0,
					fetch: async input => {
						calls.push(String(input));
						if (calls.length === 1) {
							if (refuse) removeGuard = addModelCallGuard({ refuse: () => REASON });
							return new Response(null, { status: 503 });
						}
						return new Response(null, { status: 200 });
					},
				},
			);
			outcome = String(response.status);
		} catch (error) {
			outcome = error instanceof ModelCallRefusedError ? "held" : String(error);
		}
		expect(attempts).toEqual([0, 1]);
		expect({ outcome, calls: calls.length }).toEqual(
			refuse ? { outcome: "held", calls: 1 } : { outcome: "200", calls: 2 },
		);
	},
);
