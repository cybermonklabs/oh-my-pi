/**
 * A prompt whose stored login cannot be refreshed for a passing reason (network, timeout, 5xx, broker down) waits
 * out the outage in its key check, as a turn's retry waits, and reads the key again, instead of ending at once with
 * a text that asks for a new login. A login the provider revoked, or none at all, still ends the prompt at once.
 */
import { Database } from "bun:sqlite";
import { afterEach, beforeEach, describe, expect, it, vi } from "bun:test";
import { scheduler } from "node:timers/promises";
import { AuthStorage, SqliteAuthCredentialStore } from "@oh-my-pi/pi-ai";
import { AuthBrokerClient, RemoteAuthCredentialStore, startAuthBroker } from "@oh-my-pi/pi-ai/auth-broker";
import * as AIError from "@oh-my-pi/pi-ai/error";
import * as oauthUtils from "@oh-my-pi/pi-ai/registry/oauth";
import { ModelRegistry } from "@oh-my-pi/pi-coding-agent/config/model-registry";
import {
	type AgentSession,
	type AgentSessionEvent,
	isAnnouncedPromptError,
} from "@oh-my-pi/pi-coding-agent/session/agent-session";
import { withTimeout } from "@oh-my-pi/pi-utils";
import { createInMemoryAuthStorage } from "./helpers/agent-session-setup";
import { mockSchedulerWaitWithClock } from "./helpers/mock-scheduler-clock";
import { createTestSession, disposeTestSessions, harnessDir, onDispose } from "./helpers/t-agent-session-7";

const ENV_KEYS = ["ANTHROPIC_API_KEY", "ANTHROPIC_OAUTH_TOKEN"] as const;
const saved: Partial<Record<(typeof ENV_KEYS)[number], string>> = {};
const OUTAGE = "fetch failed: ECONNRESET";

beforeEach(() => {
	for (const key of ENV_KEYS) {
		saved[key] = process.env[key];
		delete process.env[key];
	}
});

afterEach(async () => {
	vi.restoreAllMocks();
	await disposeTestSessions();
	for (const key of ENV_KEYS) {
		if (saved[key] === undefined) delete process.env[key];
		else process.env[key] = saved[key];
	}
});

/**
 * A session whose only anthropic login is an expired OAuth token, so every key read refreshes it. `authStorage`
 * replaces the in-memory store, with the login it already holds. `dropHandler: false` leaves the session without a
 * client that takes a dropped prompt back, as RPC and print mode leave it.
 */
async function loggedIn(
	options: {
		settings?: Record<string, unknown>;
		responses?: string[];
		login?: boolean;
		authStorage?: AuthStorage;
		persisted?: boolean;
		dropHandler?: boolean;
	} = {},
) {
	const authStorage = options.authStorage ?? createInMemoryAuthStorage();
	onDispose(() => authStorage.close());
	if (options.login !== false && !options.authStorage) {
		await authStorage.credentials.set("anthropic", [
			{ type: "oauth", access: "expired-access", refresh: "refresh-1", expires: Date.now() - 60_000 },
		]);
	}
	const modelRegistry = new ModelRegistry(authStorage, harnessDir().join("models.yml"));
	const harness = createTestSession({
		sessionManager: options.persisted ? "persisted" : undefined,
		registry: { authStorage, modelRegistry },
		responses: (options.responses ?? ["answer"]).map(text => ({ content: [text] })),
		settings: { "retry.enabled": true, "retry.maxRetries": 3, "todo.enabled": false, ...options.settings },
	});
	const handed: string[] = [];
	// Each dropped prompt with the texts that came back with it.
	const handedBack: { text: string; followUps: string[] }[] = [];
	if (options.dropHandler !== false) {
		harness.session.setPromptDropped(prompt => {
			handed.push(prompt.text);
			handedBack.push({
				text: prompt.text,
				followUps: (prompt.followUps ?? []).map(item => (typeof item === "string" ? item : item.text)),
			});
		});
	}
	const events: Extract<AgentSessionEvent, { type: "auto_retry_start" | "auto_retry_end" }>[] = [];
	harness.session.subscribe(event => {
		if (event.type === "auto_retry_start" || event.type === "auto_retry_end") events.push(event);
	});
	return { ...harness, authStorage, modelRegistry, handed, handedBack, events };
}

/** Each refresh fails as an outage of the login service does, until `comesBack` is set. */
function loginService() {
	const state = { comesBack: false };
	const refresh = vi.spyOn(oauthUtils, "refreshOAuthToken").mockImplementation(async () => {
		if (!state.comesBack) throw new Error(OUTAGE);
		return { access: "fresh-access", refresh: "refresh-2", expires: Date.now() + 3_600_000 };
	});
	return { state, refresh };
}

/**
 * Parks the sleep of each backoff `session` announces (`auto_retry_start`) until it is aborted or `release()` ends
 * it. The clock is fake: a released sleep and every other wait of the prompt path advance it by their delay at once.
 */
function parkedWaits(session: Pick<AgentSession, "isRetrying" | "subscribe">) {
	let reached = Promise.withResolvers<number>();
	const releases: Array<() => void> = [];
	let announced: number | undefined;
	session.subscribe(event => {
		if (event.type === "auto_retry_start") announced = event.delayMs;
	});
	const now = performance.now.bind(performance);
	let advancedMs = 0;
	vi.spyOn(performance, "now").mockImplementation(() => now() + advancedMs);
	vi.spyOn(scheduler, "wait").mockImplementation((delayMs, options) => {
		const { promise, resolve, reject } = Promise.withResolvers<void>();
		const signal = options?.signal;
		if (signal?.aborted) {
			reject(signal.reason);
			return promise;
		}
		// sleepLong asks for what is left of the delay: a hair under the announced one.
		if (announced === undefined || !session.isRetrying || Math.abs(delayMs - announced) > 100) {
			advancedMs += delayMs;
			resolve();
			return promise;
		}
		announced = undefined;
		const onAbort = () => reject(signal?.reason);
		signal?.addEventListener("abort", onAbort, { once: true });
		releases.push(() => {
			signal?.removeEventListener("abort", onAbort);
			advancedMs += delayMs;
			resolve();
		});
		reached.resolve(delayMs);
		return promise;
	});
	return {
		/** Resolves with the delay of the next wait that parks. */
		next: async () => {
			const delay = await withTimeout(reached.promise, 5_000, "the key check never began its wait");
			reached = Promise.withResolvers<number>();
			return delay;
		},
		release: () => releases.shift()?.(),
	};
}

function userTexts(messages: readonly { role: string; content?: unknown }[]): string[] {
	return messages.flatMap(message => {
		if (message.role !== "user") return [];
		if (typeof message.content === "string") return [message.content];
		if (!Array.isArray(message.content)) return [];
		return message.content.flatMap(part =>
			part && typeof part === "object" && "text" in part && typeof part.text === "string" ? [part.text] : [],
		);
	});
}

/** Where each text is now: handed back with its prompt, still queued, or in a request sent to the model. */
function whereTheTextsAre(
	session: AgentSession,
	handedBack: readonly { text: string; followUps: string[] }[],
	mock: { calls: readonly { context: { messages: readonly { role: string; content?: unknown }[] } }[] },
) {
	return {
		handedBack,
		queued: [...session.agent.peekSteeringQueue(), ...session.agent.peekFollowUpQueue()].flatMap(message =>
			userTexts([message]),
		),
		sent: mock.calls.map(call => userTexts(call.context.messages)),
	};
}

describe("a prompt whose login service cannot be reached", () => {
	it("waits, reads the key again, and runs the turn once the service is back", async () => {
		mockSchedulerWaitWithClock();
		const { session, handed, events } = await loggedIn();
		const service = loginService();
		service.refresh.mockImplementationOnce(async () => {
			throw new Error(OUTAGE);
		});
		service.state.comesBack = true;

		await session.prompt("Work through the outage");

		expect(handed).toEqual([]);
		expect(userTexts(session.messages)).toEqual(["Work through the outage"]);
		expect(session.getLastAssistantMessage()?.stopReason).toBe("stop");
		expect(service.refresh).toHaveBeenCalledTimes(2);
		expect(events).toEqual([
			{
				type: "auto_retry_start",
				attempt: 1,
				maxAttempts: 3,
				delayMs: expect.any(Number),
				errorMessage: `OAuth token refresh failed for provider anthropic: ${OUTAGE}`,
			},
			{ type: "auto_retry_end", success: true, attempt: 1, finalError: undefined },
		]);
		expect(session.isRetrying).toBe(false);
	});

	it("backs off as a turn's retry does: retry.baseDelayMs doubling, under the 8 s cap", async () => {
		const waits = mockSchedulerWaitWithClock();
		const { session, events } = await loggedIn({ settings: { "retry.maxRetries": 6, "retry.baseDelayMs": 500 } });
		loginService();

		await expect(session.prompt("Keep trying")).rejects.toThrow("could not be reached");

		const delays = events.flatMap(event => (event.type === "auto_retry_start" ? [event.delayMs] : []));
		expect(delays).toHaveLength(6);
		for (const [index, cap] of [500, 1_000, 2_000, 4_000, 8_000, 8_000].entries()) {
			expect(delays[index]).toBeLessThanOrEqual(cap);
			expect(delays[index]).toBeGreaterThanOrEqual(cap * 0.75);
		}
		// Each announced delay is slept: sleepLong asks for what is left of it, a hair under the announced one.
		const slept = waits.mock.calls.map(([delayMs]) => delayMs);
		for (const delay of delays) expect(slept.some(ms => ms <= delay && ms > delay - 100)).toBe(true);
	});

	it("gives the prompt back after the last try with a text that asks for no new login", async () => {
		mockSchedulerWaitWithClock();
		const { session, handed, events } = await loggedIn();
		const service = loginService();

		const error = await session.prompt("A long typed text").catch((failure: unknown) => failure);

		expect(error).toBeInstanceOf(Error);
		const message = (error as Error).message;
		// No count of its own: a terminal shows it once, after the notice's "Retry failed after 3 attempts".
		expect(message).toMatch(/^The login service for anthropic could not be reached for \d+ s \(/);
		expect(message).toContain(`OAuth token refresh failed for provider anthropic: ${OUTAGE}`);
		expect(message).toContain("The message was not sent.");
		expect(message).toContain("no new login is needed");
		expect(message).not.toContain("/login");
		expect((error as Error).cause).toBeInstanceOf(AIError.OAuthRefreshUnavailableError);
		expect(handed).toEqual(["A long typed text"]);
		expect(session.messages).toEqual([]);
		expect(service.refresh).toHaveBeenCalledTimes(4);
		expect(events.map(event => [event.type, event.attempt])).toEqual([
			["auto_retry_start", 1],
			["auto_retry_start", 2],
			["auto_retry_start", 3],
			["auto_retry_end", 3],
		]);
		expect(events.at(-1)).toMatchObject({ success: false, finalError: message });
		expect(isAnnouncedPromptError(error)).toBe(true);
		expect(session.isRetrying).toBe(false);
	});

	it("does not wait with retry.enabled off, and still says what is true", async () => {
		mockSchedulerWaitWithClock();
		const { session, handed, events } = await loggedIn({ settings: { "retry.enabled": false } });
		const service = loginService();

		const error = await session.prompt("No retries here").catch((failure: unknown) => failure);
		expect((error as Error).message).toMatch(
			/^The login service for anthropic could not be reached \(OAuth token refresh failed for provider anthropic: fetch failed: ECONNRESET\)\.\n\nThe message was not sent\./,
		);
		// No retry notice told of it, so a terminal shows this error itself.
		expect(isAnnouncedPromptError(error)).toBe(false);
		expect(service.refresh).toHaveBeenCalledTimes(1);
		expect(events).toEqual([]);
		expect(handed).toEqual(["No retries here"]);
	});

	it("ends the wait at once on Escape and gives the prompt back", async () => {
		const { session, handed, events } = await loggedIn();
		const parked = parkedWaits(session);
		const service = loginService();

		const prompting = session.prompt("Stop waiting");
		await parked.next();
		expect(session.isRetrying).toBe(true);
		expect(session.isRetryRequestInFlight).toBe(false);
		session.abortRetry();
		await withTimeout(prompting, 5_000, "Escape did not end the wait");

		expect(handed).toEqual(["Stop waiting"]);
		expect(session.messages).toEqual([]);
		expect(service.refresh).toHaveBeenCalledTimes(1);
		expect(events.at(-1)).toEqual({
			type: "auto_retry_end",
			success: false,
			attempt: 1,
			finalError: "Retry cancelled",
		});
		expect(session.isRetrying).toBe(false);
	});

	it.each(["abort", "dispose"] as const)("ends the wait at once on %s", async command => {
		const { session, handed } = await loggedIn();
		const parked = parkedWaits(session);
		const service = loginService();

		const prompting = session.prompt("Stop waiting");
		await parked.next();
		if (command === "abort") await session.abort();
		else await session.dispose();
		await withTimeout(prompting, 5_000, `${command} did not end the wait`);

		expect(handed).toEqual(["Stop waiting"]);
		expect(service.refresh).toHaveBeenCalledTimes(1);
		expect(session.isRetrying).toBe(false);
	});

	it("keeps a message that arrives during the wait queued, and sends both once, in order, when the service is back", async () => {
		const { session, handed, mock } = await loggedIn({ responses: ["answer", "second answer"] });
		const parked = parkedWaits(session);
		const service = loginService();

		const prompting = session.prompt("First message");
		await parked.next();
		await session.prompt("Second message", { streamingBehavior: "steer" });
		expect(session.isRetrying).toBe(true);
		service.state.comesBack = true;
		parked.release();
		await withTimeout(prompting, 5_000, "the prompt did not run after the service came back");
		await withTimeout(session.waitForIdle(), 5_000, "the session did not settle");

		expect(handed).toEqual([]);
		expect(userTexts(session.messages)).toEqual(["First message", "Second message"]);
		expect(session.queuedMessageCount).toBe(0);
		const sent = mock.calls.map(call => userTexts(call.context.messages));
		expect(sent.at(-1)).toEqual(["First message", "Second message"]);
	});

	it("gives a message typed during the wait back with the prompt after the last try, and sends nothing", async () => {
		const { session, handedBack, mock } = await loggedIn();
		const parked = parkedWaits(session);
		loginService();

		const prompting = session.prompt("First message");
		await parked.next();
		await session.prompt("Second message", { streamingBehavior: "steer" });
		for (let attempt = 2; attempt <= 3; attempt++) {
			parked.release();
			await parked.next();
		}
		parked.release();
		await expect(withTimeout(prompting, 5_000, "the prompt did not end")).rejects.toThrow("could not be reached");
		await withTimeout(session.waitForIdle(), 5_000, "the session did not settle");

		expect(whereTheTextsAre(session, handedBack, mock)).toEqual({
			handedBack: [{ text: "First message", followUps: ["Second message"] }],
			queued: [],
			sent: [],
		});
	});

	it.each(["abortRetry", "abort"] as const)(
		"on %s gives a message typed during the wait back with the prompt, sends nothing, and both go once, in order, when sent again",
		async stop => {
			const { session, handedBack, mock } = await loggedIn({ responses: ["answer", "second answer"] });
			const parked = parkedWaits(session);
			const service = loginService();

			const prompting = session.prompt("First message");
			await parked.next();
			await session.prompt("Second message", { streamingBehavior: "steer" });
			if (stop === "abortRetry") session.abortRetry();
			else await session.abort();
			await withTimeout(prompting, 5_000, `${stop} did not end the wait`);
			await withTimeout(session.waitForIdle(), 5_000, "the session did not settle");

			expect(whereTheTextsAre(session, handedBack, mock)).toEqual({
				handedBack: [{ text: "First message", followUps: ["Second message"] }],
				queued: [],
				sent: [],
			});

			service.state.comesBack = true;
			const [{ text, followUps }] = handedBack;
			await session.prompt(text, { followUps });
			await withTimeout(session.waitForIdle(), 5_000, "the session did not settle after the prompt was sent again");
			expect(userTexts(session.messages)).toEqual(["First message", "Second message"]);
			expect(mock.calls.map(call => userTexts(call.context.messages)).at(-1)).toEqual([
				"First message",
				"Second message",
			]);
		},
	);

	it("keeps a message from another agent queued and held on Escape, and the next prompt takes it", async () => {
		const { session, handedBack, mock } = await loggedIn({ responses: ["answer", "second answer", "third answer"] });
		const parked = parkedWaits(session);
		const service = loginService();

		const prompting = session.prompt("First message");
		await parked.next();
		await session.prompt("Second message", { streamingBehavior: "steer" });
		await session.prompt("A note from another agent", { streamingBehavior: "steer", attribution: "agent" });
		session.abortRetry();
		await withTimeout(prompting, 5_000, "Escape did not end the wait");
		await withTimeout(session.waitForIdle(), 5_000, "the session did not settle");

		expect(whereTheTextsAre(session, handedBack, mock)).toEqual({
			handedBack: [{ text: "First message", followUps: ["Second message"] }],
			queued: ["A note from another agent"],
			sent: [],
		});

		service.state.comesBack = true;
		const [{ text, followUps }] = handedBack;
		await session.prompt(text, { followUps });
		await withTimeout(session.waitForIdle(), 5_000, "the session did not settle after the prompt was sent again");
		const sent = userTexts(session.messages);
		expect(sent[0]).toBe("First message");
		expect(sent.toSorted()).toEqual(["A note from another agent", "First message", "Second message"]);
	});

	it("keeps a typed message queued and held on a stop without a client that takes the prompt back (RPC abort_retry)", async () => {
		const { session, mock } = await loggedIn({ responses: ["answer", "second answer"], dropHandler: false });
		const parked = parkedWaits(session);
		const service = loginService();

		const prompting = session.prompt("First message");
		await parked.next();
		await session.prompt("Second message", { streamingBehavior: "steer" });
		// RPC mode answers `abort_retry` with this call and sets no drop handler.
		session.abortRetry();
		await withTimeout(prompting, 5_000, "abort_retry did not end the wait");
		await withTimeout(session.waitForIdle(), 5_000, "the session did not settle");

		expect(whereTheTextsAre(session, [], mock)).toEqual({ handedBack: [], queued: ["Second message"], sent: [] });

		service.state.comesBack = true;
		await session.prompt("First message");
		await withTimeout(session.waitForIdle(), 5_000, "the session did not settle after the prompt was sent again");
		expect(userTexts(session.messages)).toEqual(["First message", "Second message"]);
	});

	it("reads the key of the model chosen during the wait, and runs the prompt on it", async () => {
		const { session, handed, events, authStorage, modelRegistry } = await loggedIn();
		await authStorage.credentials.set("openai", [{ type: "api_key", key: "sk-test-openai" } as never]);
		const other = modelRegistry.find("openai", "gpt-4o-mini");
		expect(other).toBeDefined();
		const parked = parkedWaits(session);
		const service = loginService();

		const prompting = session.prompt("Typed before the switch");
		await parked.next();
		await session.setModel(other!);
		parked.release();
		await withTimeout(prompting, 5_000, "the prompt did not run on the new model");
		await withTimeout(session.waitForIdle(), 5_000, "the session did not settle");

		expect(handed).toEqual([]);
		expect(userTexts(session.messages)).toEqual(["Typed before the switch"]);
		expect(session.model?.provider).toBe("openai");
		// One anthropic refresh, before the switch; the try after it read the openai key.
		expect(service.refresh).toHaveBeenCalledTimes(1);
		expect(events.at(-1)).toEqual({ type: "auto_retry_end", success: true, attempt: 1, finalError: undefined });
	});

	it("ends the wait at its next wake after fork(), reads no key more, and gives the prompt back", async () => {
		const { session, handed, events, authStorage } = await loggedIn({
			responses: ["first answer", "answer"],
			persisted: true,
		});
		const service = loginService();
		service.state.comesBack = true;
		await session.prompt("Earlier turn");
		await authStorage.credentials.set("anthropic", [
			{ type: "oauth", access: "expired-access", refresh: "refresh-9", expires: Date.now() - 60_000 },
		]);
		service.state.comesBack = false;
		const refreshesBefore = service.refresh.mock.calls.length;
		const parked = parkedWaits(session);

		const prompting = session.prompt("Typed before the fork");
		await parked.next();
		expect(await withTimeout(session.fork(), 5_000, "fork did not finish")).toBe(true);
		parked.release();
		await withTimeout(prompting, 5_000, "the wait went on after fork()");

		expect(handed).toEqual(["Typed before the fork"]);
		expect(service.refresh.mock.calls.length - refreshesBefore).toBe(1);
		expect(events.filter(event => event.type === "auto_retry_start")).toHaveLength(1);
		expect(events.at(-1)).toEqual({
			type: "auto_retry_end",
			success: false,
			attempt: 1,
			finalError: "Retry cancelled",
		});
		expect(session.isRetrying).toBe(false);
	});

	describe("with a message typed while the first key read is still out", () => {
		/**
		 * The login service of {@link loginService}, whose first refresh is held until `fail()`: a refresh can take up to
		 * its timeout, and the session is busy meanwhile.
		 */
		function slowFirstRefresh() {
			const service = loginService();
			const started = Promise.withResolvers<void>();
			const gate = Promise.withResolvers<void>();
			service.refresh.mockImplementationOnce(async () => {
				started.resolve();
				await gate.promise;
				throw new Error(OUTAGE);
			});
			return {
				service,
				started: () => withTimeout(started.promise, 5_000, "the first refresh never started"),
				fail: () => gate.resolve(),
			};
		}

		/** Lets the three backoffs of the wait pass, each read failing, until the prompt gives up. */
		async function lastTry(parked: { next(): Promise<number>; release(): void }, prompting: Promise<unknown>) {
			await parked.next();
			for (let attempt = 2; attempt <= 3; attempt++) {
				parked.release();
				await parked.next();
			}
			parked.release();
			await expect(withTimeout(prompting, 5_000, "the prompt did not end")).rejects.toThrow("could not be reached");
		}

		it("gives it back with the prompt after the last try, and sends nothing", async () => {
			const { session, handedBack, mock } = await loggedIn();
			const parked = parkedWaits(session);
			const first = slowFirstRefresh();

			const prompting = session.prompt("First message");
			await first.started();
			await session.prompt("Second message", { streamingBehavior: "steer" });
			first.fail();
			await lastTry(parked, prompting);
			await withTimeout(session.waitForIdle(), 5_000, "the session did not settle");

			expect(whereTheTextsAre(session, handedBack, mock)).toEqual({
				handedBack: [{ text: "First message", followUps: ["Second message"] }],
				queued: [],
				sent: [],
			});
		});

		it("keeps it queued and held after the last try without a client that takes the prompt back", async () => {
			const { session, mock } = await loggedIn({ responses: ["answer", "second answer"], dropHandler: false });
			const parked = parkedWaits(session);
			const first = slowFirstRefresh();

			const prompting = session.prompt("First message");
			await first.started();
			await session.prompt("Second message", { streamingBehavior: "steer" });
			first.fail();
			await lastTry(parked, prompting);
			await withTimeout(session.waitForIdle(), 5_000, "the session did not settle");

			expect(whereTheTextsAre(session, [], mock)).toEqual({ handedBack: [], queued: ["Second message"], sent: [] });

			first.service.state.comesBack = true;
			await session.prompt("First message");
			await withTimeout(session.waitForIdle(), 5_000, "the session did not settle after the prompt was sent again");
			expect(userTexts(session.messages)).toEqual(["First message", "Second message"]);
		});

		it("gives it back after the last try when abortRetry came before the wait began (RPC abort_retry)", async () => {
			const { session, handedBack, mock } = await loggedIn();
			const parked = parkedWaits(session);
			const first = slowFirstRefresh();

			const prompting = session.prompt("First message");
			await first.started();
			await session.prompt("Second message", { streamingBehavior: "steer" });
			// No wait exists yet, so there is no retry to cancel: the wait that follows runs its tries.
			session.abortRetry();
			first.fail();
			await lastTry(parked, prompting);
			await withTimeout(session.waitForIdle(), 5_000, "the session did not settle");

			expect(whereTheTextsAre(session, handedBack, mock)).toEqual({
				handedBack: [{ text: "First message", followUps: ["Second message"] }],
				queued: [],
				sent: [],
			});
		});
	});
});

describe("a prompt whose login cannot serve for a lasting reason", () => {
	it("ends at once when the provider revoked the login", async () => {
		mockSchedulerWaitWithClock();
		const { session, handed, events } = await loggedIn();
		const refresh = vi
			.spyOn(oauthUtils, "refreshOAuthToken")
			.mockRejectedValue(new Error('HTTP 400 invalid_grant {"error":"invalid_grant"}'));

		await expect(session.prompt("After a revoke")).rejects.toThrow("No API key found for anthropic");
		expect(refresh).toHaveBeenCalledTimes(1);
		expect(events).toEqual([]);
		expect(handed).toEqual(["After a revoke"]);
	});

	it("ends at once with no login at all", async () => {
		mockSchedulerWaitWithClock();
		const { session, handed, events } = await loggedIn({ login: false });

		await expect(session.prompt("Never logged in")).rejects.toThrow("No API key found for anthropic");
		expect(events).toEqual([]);
		expect(handed).toEqual(["Never logged in"]);
	});
});

describe("a prompt whose every pool account rests", () => {
	it("starts on a resting account, as the selector's last pass hands one out", async () => {
		mockSchedulerWaitWithClock();
		const { session, handed, events, authStorage } = await loggedIn({ login: false });
		await authStorage.credentials.set("anthropic", [
			{ type: "oauth", access: "resting-access", refresh: "refresh-1", expires: Date.now() + 3_600_000 },
		]);
		const [row] = authStorage.credentials.list("anthropic");
		if (!row) throw new Error("Expected the seeded anthropic login");
		authStorage.blocks.upsert({
			credentialId: row.id,
			providerKey: "anthropic:oauth",
			blockScope: "",
			blockedUntilMs: Date.now() + 3_600_000,
		});
		const refresh = vi.spyOn(oauthUtils, "refreshOAuthToken");

		await session.prompt("While every account rests");

		expect(handed).toEqual([]);
		expect(events).toEqual([]);
		expect(userTexts(session.messages)).toEqual(["While every account rests"]);
		expect(refresh).not.toHaveBeenCalled();
	});
});

describe("a prompt whose login is refreshed by the auth broker", () => {
	/** A broker on 127.0.0.1 over an in-memory store with an expired login, and a session store reading through it. */
	async function throughBroker() {
		const serverStore = new SqliteAuthCredentialStore(new Database(":memory:"));
		await serverStore.saveOAuth("anthropic", {
			access: "server-expired",
			refresh: "server-refresh",
			expires: Date.now() - 60_000,
			accountId: "account-1",
			email: "a@example.com",
		});
		const serverStorage = new AuthStorage(serverStore, { usageProviderResolver: () => undefined });
		onDispose(() => {
			serverStorage.close();
			serverStore.close();
		});
		await serverStorage.credentials.reload();
		const broker = startAuthBroker({
			storage: serverStorage,
			bind: "127.0.0.1:0",
			bearerTokens: ["broker-bearer"],
			disableRefresher: true,
		});
		onDispose(() => broker.close());
		const client = new AuthBrokerClient({ url: broker.url, token: "broker-bearer" });
		const initial = await client.fetchSnapshot();
		if (initial.status !== 200) throw new Error("expected the broker's snapshot");
		const authStorage = new AuthStorage(
			new RemoteAuthCredentialStore({ streamSnapshots: false, initialSnapshot: initial.snapshot, client }),
			{ usageProviderResolver: () => undefined },
		);
		await authStorage.credentials.reload();
		return { broker, authStorage };
	}

	it("waits while the broker's refresh fails for a passing reason, and runs once it serves", async () => {
		const { authStorage } = await throughBroker();
		// The broker host refreshes: its first call meets the outage, the next one serves.
		const refresh = vi
			.spyOn(oauthUtils, "refreshOAuthToken")
			.mockRejectedValueOnce(new Error(OUTAGE))
			.mockResolvedValue({
				access: "fresh-from-broker",
				refresh: "server-refresh-2",
				expires: Date.now() + 3_600_000,
			});
		mockSchedulerWaitWithClock();
		const { session, handed, events } = await loggedIn({ authStorage });

		await session.prompt("Through the broker");

		expect(handed).toEqual([]);
		expect(userTexts(session.messages)).toEqual(["Through the broker"]);
		expect(refresh).toHaveBeenCalledTimes(2);
		expect(events.map(event => [event.type, event.attempt])).toEqual([
			["auto_retry_start", 1],
			["auto_retry_end", 1],
		]);
		expect(events.at(-1)).toMatchObject({ success: true });
	});

	it("waits while the broker cannot be reached, and then asks for no new login", async () => {
		const { broker, authStorage } = await throughBroker();
		await broker.close();
		// Nothing reaches the broker host: it never refreshes.
		const refresh = vi.spyOn(oauthUtils, "refreshOAuthToken");
		mockSchedulerWaitWithClock();
		const { session, handed, events } = await loggedIn({ authStorage });

		await expect(session.prompt("Broker down")).rejects.toThrow(
			/^The login service for anthropic could not be reached for \d+ s \(OAuth token refresh failed for provider anthropic: Auth broker request failed/,
		);
		expect(handed).toEqual(["Broker down"]);
		expect(events.filter(event => event.type === "auto_retry_start")).toHaveLength(3);
		expect(refresh).not.toHaveBeenCalled();
	});
});
