/**
 * Spotlight ranks tool output with a priced call (`POST /v1/spotlight`, `stencil-cost-usd`). Inside a session the
 * client reads the session's cost gate right before each request leaves, so a session past `session.maxCost` sends
 * none (a `SpotlightError` with code `cost_cap`, which shaping, `find` and compaction fall back on), and none leaves
 * before the session's gate exists. What a ranking cost goes, before its reply is read, on the gate that admitted it
 * and in the journal of the session that asked for it, the file it was left at after `/new` included, so a gate
 * rebuilt from the session's recorded usage counts it too; a charge that journal refuses is told to the person.
 */
import { afterEach, describe, expect, it, vi } from "bun:test";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { CostCapError, CostGate } from "@oh-my-pi/pi-coding-agent/session/cost-gate";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import { MemorySessionStorage } from "@oh-my-pi/pi-coding-agent/session/session-storage";
import { SpotlightClient, SpotlightError } from "@oh-my-pi/pi-coding-agent/spotlight/client";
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

function client(
	spotlightFetch: typeof fetch,
	costGate: () => CostGate | undefined,
	ledger?: ConstructorParameters<typeof SpotlightClient>[0]["ledger"],
): SpotlightClient {
	const credential = new StencilCredential();
	vi.spyOn(credential, "resolve").mockResolvedValue("test-token");
	return new SpotlightClient({
		url: "http://spotlight.test/v1/spotlight",
		timeoutMs: 2_000,
		credential,
		fetch: spotlightFetch,
		costGate,
		ledger,
	});
}

/** Whether `error` is a ranking the session's cap refused: the `cost_cap` refusal callers fall back on. */
function capRefusal(error: unknown): boolean {
	return (
		error instanceof SpotlightError &&
		error.code === "cost_cap" &&
		error.cause instanceof CostCapError &&
		error.message.includes("Cost cap reached:")
	);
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
	it("a capped session's ranking sends nothing and fails as a cost_cap refusal", async () => {
		const capped = gate(1.2);
		const spotlight = countingSpotlight("0.02");

		const error = await rejection(client(spotlight.fetch, () => capped).rank(request));

		expect(spotlight.calls()).toBe(0);
		expect(capRefusal(error)).toBe(true);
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
			expect(capRefusal(await rejection(spotlight.rank(request)))).toBe(true);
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
				// The session's experiment client, as the session builds it, ranks once; the control journals a priced
				// assistant reply instead.
				vi.spyOn(StencilCredential.prototype, "resolve").mockResolvedValue("test-key");
				const fetchSpy = vi
					.spyOn(globalThis, "fetch")
					.mockResolvedValue(
						Response.json({ answers: { q: { scores: [1, 1] } } }, { headers: { "stencil-cost-usd": "0.02" } }),
					);
				const experiment = startSpotlightExperiment(settings, manager, undefined, () => running);
				try {
					expect(experiment).toBeDefined();
					await experiment?.client.rank(request);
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

	it("a ranking whose reply comes after /new is written to the session that asked, at the file it was left at", async () => {
		using dir = TempDir.createSync("@pi-spotlight-left-session-");
		const storage = new MemorySessionStorage();
		const manager = SessionManager.create(dir.path(), dir.path(), storage);
		manager.appendMessage({ role: "user", content: "earlier", timestamp: Date.now() });
		const earlier = createAssistantMessage("earlier reply");
		earlier.usage.cost.total = 0.5;
		manager.appendMessage(earlier);
		await manager.flush();
		const askedIn = manager.getSessionId();
		const file = manager.getSessionFile();
		if (!file) throw new Error("the session has no file");
		const running = gate(0.5);
		const arrived = Promise.withResolvers<void>();
		const response = Promise.withResolvers<Response>();
		const spotlight = client(
			(async () => {
				arrived.resolve();
				return response.promise;
			}) as unknown as typeof fetch,
			() => running,
			manager,
		);

		const ranking = spotlight.rank(request);
		await arrived.promise;
		await manager.newSession();
		response.resolve(
			Response.json({ answers: { q: { scores: [1, 1] } } }, { headers: { "stencil-cost-usd": "0.02" } }),
		);
		await ranking;

		const reopened = await SessionManager.open(file, dir.path(), storage, { suppressBreadcrumb: true });
		try {
			expect({
				id: reopened.getSessionId(),
				spent: Number(reopened.getUsageStatistics().cost.toFixed(10)),
				journaled: reopened
					.getEntries()
					.filter(entry => entry.type === "model_usage")
					.map(entry => (entry as { purpose?: string }).purpose),
				gate: Number(running.spent.toFixed(10)),
			}).toEqual({ id: askedIn, spent: 0.52, journaled: ["spotlight"], gate: 0.52 });
			// Control: the new session holds none of it.
			expect(manager.getUsageStatistics().cost).toBe(0);
		} finally {
			await reopened.close();
			await manager.close();
		}
	});

	it.each(["refused", "appended"] as const)(
		"a priced ranking the session journal %s is told to the person only when it was not written",
		async outcome => {
			const notices: string[] = [];
			const running = new CostGate(Settings.isolated({ "session.maxCost": 1 }), 0.5, message =>
				notices.push(message),
			);
			const ledger = {
				getSessionId: () => "session-asked",
				getLeafId: () => null,
				appendSideCallUsage: async () => outcome,
			};
			const spotlight = countingSpotlight("0.02");

			await client(spotlight.fetch, () => running, ledger).rank(request);
			await Bun.sleep(0);

			expect(spotlight.calls()).toBe(1);
			expect(running.spent).toBeCloseTo(0.52, 10);
			if (outcome === "appended") expect(notices).toEqual([]);
			else {
				expect(notices).toHaveLength(1);
				expect(notices[0]).toStartWith(
					"Cost not recorded: the $0.02 that a spotlight request cost was not written to session session-asked",
				);
			}
		},
	);

	it.each([false, true])(
		"a priced ranking whose session journal is sealed is told to the person (sealed: %s)",
		async sealed => {
			using dir = TempDir.createSync("@pi-spotlight-sealed-journal-");
			const manager = SessionManager.inMemory(dir.path());
			const notices: string[] = [];
			const running = new CostGate(Settings.isolated({ "session.maxCost": 1 }), 0.5, message =>
				notices.push(message),
			);
			const spotlight = countingSpotlight("0.02");
			// A sealed manager takes every later append and drops it; the control is the same manager unsealed.
			if (sealed) manager.seal();

			await client(spotlight.fetch, () => running, manager).rank(request);
			await Bun.sleep(0);

			expect({
				calls: spotlight.calls(),
				spent: Number(running.spent.toFixed(10)),
				journaled: manager.getEntries().filter(entry => entry.type === "model_usage").length,
				notices: notices.map(notice => notice.split(" (")[0]),
			}).toEqual({
				calls: 1,
				spent: 0.52,
				journaled: sealed ? 0 : 1,
				notices: sealed
					? [
							`Cost not recorded: the $0.02 that a spotlight request cost was not written to session ${manager.getSessionId()}`,
						]
					: [],
			});
		},
	);
});
