import { afterEach, expect, it } from "bun:test";
import { addModelCallGuard, ModelCallRefusedError } from "@oh-my-pi/pi-ai/model-call-guard";
import type { Api, Model } from "@oh-my-pi/pi-ai/types";
import { ticketedRequestUrl } from "@oh-my-pi/pi-coding-agent/session/provider-send";
import { sessionlessTicket } from "./helpers/send-ticket";

// `ticketedRequestUrl` reads the model-call guards before each attempt of a `fetchWithRetry` request, on its own: a
// guard that starts refusing between two attempts holds the second, and the request ends unretried. The control
// answers the URL for every attempt while no guard refuses.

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
	expect([attempt(url, 1), attempt(url, 2)]).toEqual([URL_OF_REQUEST, URL_OF_REQUEST]);
});

it("holds the attempt after a guard starts refusing", () => {
	const url = ticketedRequestUrl(sessionlessTicket(), model, URL_OF_REQUEST);
	const first = attempt(url, 1);
	removeGuard = addModelCallGuard({ refuse: () => REASON });
	expect([first, attempt(url, 2)]).toEqual([URL_OF_REQUEST, "held"]);
});
