/**
 * A turn while no model provider answers. The session's retries hold the provider's own, so an outage keeps a turn for
 * ten minutes to ten hours; `retry.giveUpAfterMinutes` ends it after that many minutes without an answer.
 */
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "bun:test";
import { agentPauseGate } from "@oh-my-pi/pi-agent-core";
import { type FetchImpl, type SimpleStreamOptions, streamSimple } from "@oh-my-pi/pi-ai";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import type { ExtensionFactory } from "@oh-my-pi/pi-coding-agent/extensibility/extensions";
import type { AgentSession, AgentSessionEvent } from "@oh-my-pi/pi-coding-agent/session/agent-session";
import * as settingsStream from "@oh-my-pi/pi-coding-agent/session/settings-stream-fn";
import { createSubagentSettings } from "@oh-my-pi/pi-coding-agent/task/executor";
import { sonnet } from "./helpers/agent-session-setup";
import { withOfficialAnthropicEndpoint } from "./helpers/anthropic-endpoint";
import {
	headersOnly,
	refused,
	silent,
	slowReply,
	timeOnFakeClock,
	toolCallReply,
	useFakeOutageClock,
	withPlainRequestBodies,
} from "./helpers/provider-outage";
import { LeanSessionKit } from "./helpers/sdk-lean-session";

const SECOND = 1_000;
const MINUTE = 60 * SECOND;
/** What the steps of the fake clock add up to over a turn's retries. */
const CLOCK_SLACK = 10 * SECOND;
/** Where a test stops waiting for a turn that does not end. */
const GIVE_UP = 90 * MINUTE;
const LIMIT = { "retry.giveUpAfterMinutes": 2 };

const answered = (): Promise<Response> => slowReply(SECOND, SECOND, 2);

/** An error reply of the provider, with the headers a retry reads. */
function errorReply(status: number, type: string, message: string, headers: Record<string, string> = {}): Response {
	return Response.json({ type: "error", error: { type, message } }, { status, headers });
}

describe("a turn while no provider answers", () => {
	withOfficialAnthropicEndpoint();
	withPlainRequestBodies();
	let kit: LeanSessionKit;

	// The provider's modules load on the first request, and the fake clock would run on while they do.
	beforeAll(async () => {
		const context = { messages: [{ role: "user" as const, content: "warm up", timestamp: 1 }] };
		await streamSimple(sonnet(), context, { apiKey: "test-key", fetch: refused, maxHttpAttempts: 1 }).result();
	});

	beforeEach(() => {
		kit = new LeanSessionKit("pi-turn-unanswered-", { keys: ["anthropic"] });
	});

	afterEach(async () => {
		// The gate belongs to the process: a later test must not find it engaged.
		agentPauseGate.resume();
		vi.useRealTimers();
		vi.restoreAllMocks();
		await kit[Symbol.asyncDispose]();
	});

	/** A session whose requests reach `fetch`, on the fake clock. */
	async function start(
		fetch: FetchImpl,
		settings: Record<string, unknown> | Settings,
		extensions: ExtensionFactory[] = [],
	) {
		const bodies: string[] = [];
		const create = settingsStream.createSettingsAwareStreamFn;
		vi.spyOn(settingsStream, "createSettingsAwareStreamFn").mockImplementation((sessionSettings, _base, slow) =>
			create(
				sessionSettings,
				(model, context, options) =>
					streamSimple(model, context, {
						...options,
						fetch: (input, init) => {
							bodies.push(String(init?.body));
							return fetch(input, init);
						},
					}),
				slow,
			),
		);
		const session = await kit.start({
			model: sonnet(),
			settings:
				settings instanceof Settings
					? settings
					: Settings.isolated({ "compaction.enabled": false, "todo.enabled": false, ...settings }),
			toolNames: [],
			cacheWarming: "off",
			extensions,
		});
		const ends: Extract<AgentSessionEvent, { type: "auto_retry_end" }>[] = [];
		/** The error of each run's last reply as `agent_end` carries it, which an RPC client is told. */
		const reported: (string | undefined)[] = [];
		session.subscribe(event => {
			if (event.type === "auto_retry_end") ends.push(event);
			if (event.type !== "agent_end") return;
			const last = event.messages.at(-1);
			reported.push(last?.role === "assistant" ? last.errorMessage : undefined);
		});
		useFakeOutageClock();
		return { session, bodies, ends, reported };
	}

	const outcome = (session: AgentSession) => {
		const last = session.getLastAssistantMessage();
		const text = last?.content.map(block => (block.type === "text" ? block.text : "")).join("");
		return { stopReason: last?.stopReason, error: last?.errorMessage, text };
	};

	it("gives each request ten seconds for its connection", async () => {
		let asked: SimpleStreamOptions | undefined;
		const stream = settingsStream.createSettingsAwareStreamFn(Settings.isolated({}), (model, context, options) => {
			asked = options;
			return streamSimple(model, context, { ...options, fetch: refused, maxHttpAttempts: 1 });
		});
		await (await stream(sonnet(), { messages: [] }, { apiKey: "test-key" })).result();
		expect(asked?.connectTimeoutMs).toBe(10 * SECOND);
	});

	it("goes on with the turn when the provider comes back, however long it was away, without the setting", async () => {
		let back = false;
		const { session, ends } = await start((input, init) => (back ? answered() : silent(input, init)), {});
		const endedAfterMs = await timeOnFakeClock(() => session.prompt("first question"), GIVE_UP, {
			60: () => (back = true),
		});
		expect(outcome(session)).toMatchObject({ stopReason: "stop", text: expect.stringContaining("word1") });
		expect(endedAfterMs).toBeGreaterThan(60 * MINUTE);
		expect(ends.map(end => end.success)).toEqual([true]);
	});

	it("ends the turn with an error that says so, and runs the next prompt with the whole conversation", async () => {
		let back = false;
		const { session, bodies, ends, reported } = await start(
			(input, init) => (back ? answered() : refused(input, init)),
			LIMIT,
		);
		const endedAfterMs = await timeOnFakeClock(() => session.prompt("first question"), GIVE_UP);
		const error = outcome(session).error;
		expect(error).toStartWith(
			"No model provider answered for 2m, so the turn ended (retry.giveUpAfterMinutes). Last error: ",
		);
		expect(error).toContain("connection refused");
		expect(endedAfterMs).toBeGreaterThanOrEqual(2 * MINUTE);
		expect(endedAfterMs).toBeLessThan(2 * MINUTE + CLOCK_SLACK);
		expect(ends).toMatchObject([{ success: false, finalError: error }]);
		expect(reported).toEqual([error]);
		expect(session.isStreaming).toBe(false);

		const asked = bodies.length;
		vi.advanceTimersByTime(10 * MINUTE);
		expect(bodies).toHaveLength(asked);

		back = true;
		await timeOnFakeClock(() => session.prompt("second question"), GIVE_UP);
		expect(outcome(session)).toMatchObject({ stopReason: "stop", text: expect.stringContaining("word1") });
		expect(bodies.at(-1)).toContain("first question");
		expect(bodies.at(-1)).toContain("second question");
	});

	it("masks a secret that the provider's last error repeats", async () => {
		const secret = "synthetic-service-key-8842";
		process.env.SYNTHETIC_SERVICE_API_KEY = secret;
		try {
			const { session, ends, reported } = await start(
				async () => errorReply(503, "api_error", `the upstream refused ${secret}`),
				{ ...LIMIT, "secrets.enabled": "on" },
			);
			await timeOnFakeClock(() => session.prompt("first question"), GIVE_UP);
			const { error } = outcome(session);
			expect(error).toContain("the upstream refused");
			expect(JSON.stringify([error, ends, reported])).not.toContain(secret);
		} finally {
			delete process.env.SYNTHETIC_SERVICE_API_KEY;
		}
	});

	it("ends a request that a silent provider took, before the request's own timeout", async () => {
		const { session, bodies } = await start(silent, LIMIT);
		const endedAfterMs = await timeOnFakeClock(() => session.prompt("first question"), GIVE_UP);
		expect(outcome(session)).toMatchObject({
			stopReason: "error",
			error: "No model provider answered for 2m, so the turn ended (retry.giveUpAfterMinutes).",
		});
		expect(bodies).toHaveLength(1);
		expect(endedAfterMs).toBeLessThan(2 * MINUTE + CLOCK_SLACK);
	});

	it("lets a request whose headers came run to its own timeout, and makes no new one", async () => {
		const { session, bodies } = await start(headersOnly, LIMIT);
		const endedAfterMs = await timeOnFakeClock(() => session.prompt("first question"), GIVE_UP);
		expect(outcome(session).error).toStartWith("No model provider answered for 2m");
		expect(bodies).toHaveLength(1);
		expect(endedAfterMs).toBeLessThan(5 * MINUTE + CLOCK_SLACK);
	});

	it("ends the turn with the setting's error when retries are off", async () => {
		const { session } = await start(silent, { ...LIMIT, "retry.enabled": false });
		const endedAfterMs = await timeOnFakeClock(() => session.prompt("first question"), GIVE_UP);
		expect(outcome(session).error).toStartWith("No model provider answered for 2m, so the turn ended");
		expect(endedAfterMs).toBeLessThan(2 * MINUTE + CLOCK_SLACK);
	});

	it("starts the count again at an answer", async () => {
		const startedAt = { first: 0, second: 0 };
		const { session } = await start(async (input, init) => {
			startedAt.first ||= Date.now();
			if (Date.now() - startedAt.first < 1.5 * MINUTE) return refused(input, init);
			if (!startedAt.second) {
				startedAt.second = Date.now();
				return toolCallReply("no_such_tool");
			}
			return Date.now() - startedAt.second < 1.5 * MINUTE ? refused(input, init) : answered();
		}, LIMIT);
		const endedAfterMs = await timeOnFakeClock(() => session.prompt("first question"), GIVE_UP);
		expect(outcome(session)).toMatchObject({ stopReason: "stop", text: expect.stringContaining("word1") });
		expect(endedAfterMs).toBeGreaterThan(3 * MINUTE);
	});

	it("counts no time of an answer that runs longer than the limit", async () => {
		const { session } = await start(() => slowReply(SECOND, MINUTE, 6), LIMIT);
		await timeOnFakeClock(() => session.prompt("first question"), GIVE_UP);
		expect(outcome(session)).toMatchObject({ stopReason: "stop", text: expect.stringContaining("word5") });
	});

	it.each([
		["the provider's own retry waits", { "retry-after": "100" }],
		["the turn's retry waits", { "retry-after": "100", "x-should-retry": "false" }],
	])("counts no wait that the provider asked for: %s", async (_name, headers) => {
		let refusals = 0;
		const { session } = await start(
			async () => (++refusals <= 3 ? errorReply(429, "rate_limit_error", "busy", headers) : answered()),
			LIMIT,
		);
		const endedAfterMs = await timeOnFakeClock(() => session.prompt("first question"), GIVE_UP);
		expect(outcome(session)).toMatchObject({ stopReason: "stop", text: expect.stringContaining("word1") });
		expect(endedAfterMs).toBeGreaterThan(5 * MINUTE);
	});

	it("counts no wait for a usage reset", async () => {
		let refusals = 0;
		const { session } = await start(
			async () =>
				++refusals === 1
					? errorReply(429, "rate_limit_error", "You have hit your usage limit.", { "retry-after": "240" })
					: answered(),
			LIMIT,
		);
		const endedAfterMs = await timeOnFakeClock(() => session.prompt("first question"), GIVE_UP);
		expect(outcome(session)).toMatchObject({ stopReason: "stop", text: expect.stringContaining("word1") });
		expect(endedAfterMs).toBeGreaterThan(4 * MINUTE);
	});

	it.each([
		["the provider's own waits", 503, {}],
		["the turn's waits", 429, { "x-should-retry": "false" }],
	])("counts the waits after error replies that state none: %s", async (_name, status, headers) => {
		const { session, ends, reported } = await start(
			async () => errorReply(status, "api_error", "Rate limit exceeded: upstream is busy", headers),
			LIMIT,
		);
		const endedAfterMs = await timeOnFakeClock(() => session.prompt("first question"), GIVE_UP);
		const error = outcome(session).error;
		expect(error).toStartWith("No model provider answered for 2m");
		expect(error).toContain("upstream is busy");
		expect(endedAfterMs).toBeLessThan(2 * MINUTE + CLOCK_SLACK);
		expect(ends).toMatchObject([{ success: false, finalError: error }]);
		expect(reported).toEqual([error]);
	});

	it.each([
		["a request in flight", silent],
		["a wait between retries", refused],
	])("counts no process pause during %s", async (_name, outage) => {
		let back = false;
		const { session } = await start((input, init) => (back ? answered() : outage(input, init)), LIMIT);
		// The request in flight ends by itself after 5 minutes, before the limit has passed without the pause.
		const endedAfterMs = await timeOnFakeClock(() => session.prompt("first question"), GIVE_UP, {
			0.5: () => agentPauseGate.pause(),
			4: () => {
				back = true;
				agentPauseGate.resume();
			},
		});
		expect(outcome(session)).toMatchObject({ stopReason: "stop", text: expect.stringContaining("word1") });
		expect(endedAfterMs).toBeGreaterThan(4 * MINUTE);
	});

	it.each([
		["before its first request", undefined],
		["after a pause gave its slot up", 0.05],
	])("counts no wait for a request slot %s", async (_name, pauseAt) => {
		const other = Promise.withResolvers<Response>();
		let back = pauseAt === undefined;
		const { session } = await start((input, init) => (back ? answered() : refused(input, init)), {
			...LIMIT,
			"providers.maxInFlightRequests": { anthropic: 1 },
		});
		const takeSlot = () =>
			streamSimple(
				sonnet(),
				{ messages: [{ role: "user", content: "other", timestamp: 1 }] },
				{ apiKey: "test-key", maxInFlightRequests: { anthropic: 1 }, fetch: () => other.promise },
			);
		if (pauseAt === undefined) takeSlot();
		const endedAfterMs = await timeOnFakeClock(() => session.prompt("first question"), GIVE_UP, {
			...(pauseAt !== undefined && { [pauseAt]: () => agentPauseGate.pause() }),
			1: () => {
				if (pauseAt === undefined) return;
				back = true;
				takeSlot();
				agentPauseGate.resume();
			},
			5: async () => other.resolve(await answered()),
		});
		expect(outcome(session)).toMatchObject({ stopReason: "stop", text: expect.stringContaining("word1") });
		expect(endedAfterMs).toBeGreaterThan(5 * MINUTE);
	});

	it.each([
		["a request in flight", silent, 0.5],
		["the provider's retry wait", refused, 0.5],
		[
			"the turn's retry wait",
			async () => errorReply(429, "rate_limit_error", "busy", { "x-should-retry": "false" }),
			0.25,
		],
	])("stops at once when a person aborts %s", async (_name, outage, minute) => {
		const { session } = await start(outage, LIMIT);
		let abortedAt = 0;
		let stopped: Promise<void> | undefined;
		await timeOnFakeClock(() => session.prompt("first question"), GIVE_UP, {
			[minute]: () => {
				abortedAt = Date.now();
				stopped = session.abort();
			},
		});
		await stopped;
		expect(abortedAt).toBeGreaterThan(0);
		expect(Date.now() - abortedAt).toBeLessThanOrEqual(SECOND);
		expect(outcome(session).error ?? "").not.toContain("No model provider answered");
		expect(session.isStreaming).toBe(false);
	});

	const askAgain = (session: AgentSession) => session.prompt("second question");
	const retryByHand = async (session: AgentSession) => {
		expect(await session.retry()).toBe(true);
		await session.waitForIdle();
	};

	it.each<[string, (session: AgentSession) => Promise<unknown>, (session: AgentSession) => Promise<unknown>]>([
		["a person stopped", session => session.abort(), askAgain],
		["a person stopped and then retried", session => session.abort(), retryByHand],
		["a new session cut off", session => session.newSession(), askAgain],
	])("counts anew in the turn after one that %s", async (_name, cutOff, goOn) => {
		let back = false;
		const { session } = await start((input, init) => (back ? answered() : refused(input, init)), LIMIT);
		let over: Promise<unknown> | undefined;
		await timeOnFakeClock(() => session.prompt("first question"), GIVE_UP, { 1.5: () => (over = cutOff(session)) });
		await over;
		await timeOnFakeClock(() => goOn(session), GIVE_UP, { 1.5: () => (back = true) });
		expect(outcome(session)).toMatchObject({ stopReason: "stop", text: expect.stringContaining("word1") });
	});

	it("gives the turn that a stop hook continues the whole time again", async () => {
		let stops = 0;
		const { session, bodies } = await start(silent, LIMIT, [
			pi => {
				pi.on("session_stop", () => (++stops === 1 ? { continue: true, additionalContext: "go on" } : undefined));
			},
		]);
		const endedAfterMs = await timeOnFakeClock(() => session.prompt("first question"), GIVE_UP);
		expect(stops).toBe(2);
		expect(bodies).toHaveLength(2);
		expect(endedAfterMs).toBeGreaterThanOrEqual(4 * MINUTE);
		expect(endedAfterMs).toBeLessThan(4 * MINUTE + CLOCK_SLACK);
		expect(outcome(session).error).toStartWith("No model provider answered for 2m");
	});

	it("holds for a subagent as its parent's setting stands", async () => {
		const parent = Settings.isolated({ "compaction.enabled": false, "todo.enabled": false, ...LIMIT });
		const { session } = await start(silent, createSubagentSettings(parent));
		const endedAfterMs = await timeOnFakeClock(() => session.prompt("assignment"), GIVE_UP);
		expect(outcome(session).error).toStartWith("No model provider answered for 2m");
		expect(endedAfterMs).toBeLessThan(2 * MINUTE + CLOCK_SLACK);
	});
});
