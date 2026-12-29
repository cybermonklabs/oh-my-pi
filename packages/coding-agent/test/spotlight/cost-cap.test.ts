/**
 * Spotlight ranks tool output with a priced call (`POST /v1/spotlight`, `stencil-cost-usd`). Inside a session the
 * client reads the session's cost gate right before each request leaves, so a session past `session.maxCost` sends
 * none (`CostCapError`), and what a ranking cost goes on the session's spend.
 */
import { afterEach, describe, expect, it, vi } from "bun:test";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { CostCapError, CostGate } from "@oh-my-pi/pi-coding-agent/session/cost-gate";
import { SpotlightClient } from "@oh-my-pi/pi-coding-agent/spotlight/client";
import { StencilCredential } from "@oh-my-pi/pi-coding-agent/stencil/credential";

afterEach(() => {
	vi.restoreAllMocks();
});

function gate(recordedSpend = 0): CostGate {
	return new CostGate(Settings.isolated({ "session.maxCost": 1 }), recordedSpend, () => {});
}

/** A Spotlight endpoint scoring every item 1 and pricing each ranking at `costUsd`; counts the requests it got. */
function countingSpotlight(costUsd: string): { fetch: typeof fetch; calls: () => number } {
	let calls = 0;
	const spotlightFetch = (async (_url: string | URL | Request, init?: RequestInit) => {
		calls += 1;
		const body = JSON.parse(String(init?.body)) as { items: string[]; questions: Record<string, unknown> };
		const answers: Record<string, { scores: number[] }> = {};
		for (const id in body.questions) answers[id] = { scores: body.items.map(() => 1) };
		return Response.json({ answers, usage: { input_tokens: 12 } }, { headers: { "stencil-cost-usd": costUsd } });
	}) as typeof fetch;
	return { fetch: spotlightFetch, calls: () => calls };
}

function client(spotlightFetch: typeof fetch, costGate: CostGate): SpotlightClient {
	const credential = new StencilCredential();
	vi.spyOn(credential, "resolve").mockResolvedValue("test-token");
	return new SpotlightClient({
		url: "http://spotlight.test/v1/spotlight",
		timeoutMs: 2_000,
		credential,
		fetch: spotlightFetch,
		costGate: () => costGate,
	});
}

const request = {
	state: { task: "find the failing test" },
	source: "bun test",
	items: ["pass a", "fail b"],
	questions: { q: "The line that matters most is: `" },
};

describe("SpotlightClient and the session's cost cap", () => {
	it("a capped session's ranking sends nothing and rejects with CostCapError", async () => {
		const capped = gate(1.2);
		const spotlight = countingSpotlight("0.02");

		const error = await client(spotlight.fetch, capped)
			.rank(request)
			.then(
				() => undefined,
				(cause: unknown) => cause,
			);

		expect(spotlight.calls()).toBe(0);
		expect(error).toBeInstanceOf(CostCapError);
		expect(error instanceof Error ? error.message : "").toStartWith("Cost cap reached:");
		expect(capped.spent).toBe(1.2);
	});

	it("below the cap the ranking is sent once", async () => {
		const below = gate();
		const spotlight = countingSpotlight("0.02");

		const reply = await client(spotlight.fetch, below).rank(request);

		expect(spotlight.calls()).toBe(1);
		expect(reply.scores.q).toEqual([1, 1]);
		expect(reply.costUsd).toBe(0.02);
	});

	it("charges what a ranking cost to the session's gate", async () => {
		const below = gate(0.5);
		const spotlight = countingSpotlight("0.02");

		await client(spotlight.fetch, below).rank(request);

		expect(spotlight.calls()).toBe(1);
		expect(below.spent).toBeCloseTo(0.52, 10);
	});
});
