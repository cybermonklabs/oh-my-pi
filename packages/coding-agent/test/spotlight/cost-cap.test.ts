/**
 * Spotlight ranks tool output with a priced call (`POST /v1/spotlight`, `stencil-cost-usd`). Inside a session the
 * client reads the session's cost gate right before each request leaves, so a session past `session.maxCost` sends
 * none (`CostCapError`), and none leaves before the session's gate exists. What a ranking cost goes, before its reply
 * is read, on the gate that admitted it and in the journal of the session that asked for it, so a gate rebuilt from
 * the session's recorded usage counts it too.
 */
import { afterEach, describe, expect, it, vi } from "bun:test";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { CostCapError, CostGate } from "@oh-my-pi/pi-coding-agent/session/cost-gate";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import { SpotlightClient } from "@oh-my-pi/pi-coding-agent/spotlight/client";
import { startSpotlightExperiment } from "@oh-my-pi/pi-coding-agent/spotlight/session";
import { StencilCredential } from "@oh-my-pi/pi-coding-agent/stencil/credential";
import { TempDir } from "@oh-my-pi/pi-utils";
import { createAssistantMessage } from "../helpers/agent-session-setup";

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

function client(spotlightFetch: typeof fetch, costGate: () => CostGate | undefined): SpotlightClient {
	const credential = new StencilCredential();
	vi.spyOn(credential, "resolve").mockResolvedValue("test-token");
	return new SpotlightClient({
		url: "http://spotlight.test/v1/spotlight",
		timeoutMs: 2_000,
		credential,
		fetch: spotlightFetch,
		costGate,
	});
}

function rejection(promise: Promise<unknown>): Promise<unknown> {
	return promise.then(
		() => undefined,
		(cause: unknown) => cause,
	);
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

		const error = await rejection(client(spotlight.fetch, () => capped).rank(request));

		expect(spotlight.calls()).toBe(0);
		expect(error).toBeInstanceOf(CostCapError);
		expect(error instanceof Error ? error.message : "").toStartWith("Cost cap reached:");
		expect(capped.spent).toBe(1.2);
	});

	it("below the cap the ranking is sent once", async () => {
		const spotlight = countingSpotlight("0.02");

		const reply = await client(spotlight.fetch, () => gate()).rank(request);

		expect(spotlight.calls()).toBe(1);
		expect(reply.scores.q).toEqual([1, 1]);
		expect(reply.costUsd).toBe(0.02);
	});

	it("charges what a ranking cost to the session's gate", async () => {
		const below = gate(0.5);
		const spotlight = countingSpotlight("0.02");

		await client(spotlight.fetch, () => below).rank(request);

		expect(spotlight.calls()).toBe(1);
		expect(below.spent).toBeCloseTo(0.52, 10);
	});

	it("a session-bound client whose session's gate is not built yet sends nothing", async () => {
		const spotlight = countingSpotlight("0.02");

		const error = await rejection(client(spotlight.fetch, () => undefined).rank(request));

		expect(spotlight.calls()).toBe(0);
		expect(error instanceof Error ? error.message : "").toContain("cost gate is not built yet");
	});

	it.each([false, true])(
		"a priced ranking counts toward the cap before its reply is read (malformed: %s)",
		async malformed => {
			const nearCap = gate(0.99);
			const valid = countingSpotlight("0.02");
			const spotlightFetch = (async (input: string | URL | Request, init?: RequestInit) => {
				const response = await valid.fetch(input, init);
				return malformed ? new Response("{}", { headers: response.headers }) : response;
			}) as typeof fetch;
			const spotlight = client(spotlightFetch, () => nearCap);

			const error = await rejection(spotlight.rank(request));

			expect(valid.calls()).toBe(1);
			if (malformed) expect(error).toMatchObject({ code: "bad_reply" });
			else expect(error).toBeUndefined();
			expect(nearCap.spent).toBeCloseTo(1.01, 10);
			expect(await rejection(spotlight.rank(request))).toBeInstanceOf(CostCapError);
			expect(valid.calls()).toBe(1);
		},
	);

	it.each([false, true])(
		"a charge stays with the gate that admitted the ranking (gate changed: %s)",
		async changeGate => {
			const oldGate = gate(0.5);
			const newGate = gate(0.7);
			let currentGate = oldGate;
			const arrived = Promise.withResolvers<void>();
			const response = Promise.withResolvers<Response>();
			const spotlight = client(
				(async () => {
					arrived.resolve();
					return response.promise;
				}) as unknown as typeof fetch,
				() => currentGate,
			);

			const ranking = spotlight.rank(request);
			await arrived.promise;
			if (changeGate) currentGate = newGate;
			response.resolve(
				Response.json({ answers: { q: { scores: [1, 1] } } }, { headers: { "stencil-cost-usd": "0.02" } }),
			);

			expect((await ranking).scores.q).toEqual([1, 1]);
			expect(oldGate.spent).toBeCloseTo(0.52, 10);
			expect(newGate.spent).toBe(0.7);
		},
	);

	it.each([false, true])(
		"a gate rebuilt from the session's usage keeps a Spotlight charge (Spotlight: %s)",
		async useSpotlight => {
			using dir = TempDir.createSync("@pi-spotlight-saved-usage-");
			const manager = SessionManager.inMemory(dir.path());
			manager.appendMessage({ role: "user", content: "earlier", timestamp: Date.now() });
			const earlier = createAssistantMessage("earlier reply");
			earlier.usage.cost.total = 0.99;
			manager.appendMessage(earlier);
			const settings = Settings.isolated({ "session.maxCost": 1, "spotlight.experiment.enabled": true });
			const fromHistory = () => new CostGate(settings, manager.getUsageStatistics().cost, () => {});
			const running = fromHistory();
			expect(running.spent).toBeCloseTo(0.99, 10);
			expect(running.check()).toBeUndefined();
			if (useSpotlight) {
				// The experiment's warm-up is a billed ranking; the control journals a priced assistant reply instead.
				const recorded = Promise.withResolvers<void>();
				const record = running.record.bind(running);
				vi.spyOn(running, "record").mockImplementation(value => {
					record(value);
					recorded.resolve();
				});
				vi.spyOn(StencilCredential.prototype, "resolve").mockResolvedValue("test-key");
				const fetchSpy = vi
					.spyOn(globalThis, "fetch")
					.mockResolvedValue(
						Response.json({ answers: { q: { scores: [1] } } }, { headers: { "stencil-cost-usd": "0.02" } }),
					);
				const experiment = startSpotlightExperiment(settings, manager, () => running);
				try {
					expect(experiment).toBeDefined();
					await recorded.promise;
					expect(fetchSpy).toHaveBeenCalledTimes(1);
				} finally {
					experiment?.client.close();
				}
			} else {
				const reply = createAssistantMessage("paid reply");
				reply.usage.cost.total = 0.02;
				manager.appendMessage(reply);
				running.record(reply.usage.cost.total);
			}

			expect(running.check()?.spent).toBeCloseTo(1.01, 10);
			expect(fromHistory().check()?.spent).toBeCloseTo(1.01, 10);
		},
	);
});
