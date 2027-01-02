/**
 * Turns whose model's `!command` apiKey produces no key, at the start of a session or after the cached key was dropped
 * in the middle of a run. If one of these fails, a key service that is away for a moment ends an agent's work.
 *
 * The providers are stand-ins at a closed local port: `fetch` answers them itself and refuses every other URL.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "bun:test";
import * as fs from "node:fs";
import { type } from "@oh-my-pi/omptype";
import type { AssistantMessage } from "@oh-my-pi/pi-ai";
import * as AIError from "@oh-my-pi/pi-ai/error";
import { requestBodyText } from "@oh-my-pi/pi-ai/utils/request-body";
import { ModelRegistry } from "@oh-my-pi/pi-coding-agent/config/model-registry";
import { invalidateAllCommandConfigs } from "@oh-my-pi/pi-coding-agent/config/resolve-config-value";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import type { AgentSession } from "@oh-my-pi/pi-coding-agent/session/agent-session";
import { hasRestorableTurn, SESSION_EXIT_CUSTOM_TYPE } from "@oh-my-pi/pi-coding-agent/session/exit-diagnostics";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import { answer, toolCallAnswer } from "./helpers/anthropic-gateway";
import { asGlobalFetch } from "./helpers/fetch-mock";
import { mockSchedulerWaitWithClock } from "./helpers/mock-scheduler-clock";
import { LeanSessionKit } from "./helpers/sdk-lean-session";

const HOST = "http://127.0.0.1:9";
const PROMPT = "Do the work.";
/** The command's failure backoff, less what a slow machine spends before the retry reads what is left of it. */
const MOST_OF_BACKOFF_MS = 20_000;

let kit: LeanSessionKit;
let keyFile: string;
let runsFile: string;
/** Each request of a turn: `<provider>/<model> <key it carried>`. The checks omp makes of a new gateway are left out. */
let requests: string[];
/** The delay of each retry the session announced. */
let retryDelays: number[];
/** The first request of a run calls `drop_key`, whose call takes the key away. */
let callsTool: boolean;
/** `drop_key` also drops the cached key, so that the next request runs the command. */
let dropsCachedKey: boolean;
/** The keys the provider answers with a 401. */
let refusedKeys: Set<string>;
/** Called when a request of the turn arrives, which then runs until its signal aborts. */
let onRequestInFlight: (() => void) | undefined;

beforeEach(() => {
	requests = [];
	retryDelays = [];
	callsTool = false;
	dropsCachedKey = true;
	refusedKeys = new Set();
	onRequestInFlight = undefined;
	kit = new LeanSessionKit("omp-key-command-retry-", {
		registry: (authStorage, modelsPath) => {
			const dir = modelsPath.slice(0, -"models.yml".length);
			keyFile = `${dir}key`;
			runsFile = `${dir}runs`;
			const provider = (name: string, apiKey: string, models: string[]) => ({
				[name]: {
					baseUrl: `${HOST}/${name}`,
					api: "anthropic-messages",
					apiKey,
					models: models.map(id => ({ id, name: id, contextWindow: 200_000, maxTokens: 8_000 })),
				},
			});
			const providers = {
				...provider("keyed", `!echo run >> '${runsFile}'; cat '${keyFile}'`, ["main", "second"]),
				...provider("spare", "spare-key", ["other"]),
			};
			fs.writeFileSync(modelsPath, JSON.stringify({ providers }));
			return new ModelRegistry(authStorage, modelsPath);
		},
	});
	vi.spyOn(globalThis, "fetch").mockImplementation(
		asGlobalFetch(async (input, init) => {
			const url = new URL(input instanceof Request ? input.url : String(input));
			if (url.origin !== HOST) throw new Error(`Unexpected request to ${url.href}`);
			const body = requestBodyText(init) ?? "{}";
			if (!body.includes(PROMPT)) return answer(0);
			const headers = new Headers(init?.headers);
			const key = headers.get("x-api-key") ?? headers.get("authorization")?.replace("Bearer ", "") ?? "none";
			requests.push(`${url.pathname.split("/")[1]}/${JSON.parse(body).model} ${key}`);
			if (refusedKeys.has(key)) {
				return Response.json(
					{ type: "error", error: { type: "authentication_error", message: "invalid x-api-key" } },
					{ status: 401 },
				);
			}
			if (onRequestInFlight) {
				const signal = init?.signal;
				if (!signal) throw new Error("setup: expected a request signal");
				queueMicrotask(onRequestInFlight);
				const { promise, reject } = Promise.withResolvers<Response>();
				signal.addEventListener("abort", () => reject(signal.reason), { once: true });
				return promise;
			}
			return callsTool && !body.includes("tool_result")
				? toolCallAnswer(requests.length, "drop_key", {})
				: answer(requests.length);
		}),
	);
});

afterEach(async () => {
	await kit[Symbol.asyncDispose]();
	invalidateAllCommandConfigs();
	vi.restoreAllMocks();
});

/** A session on `keyed/main`; with `recovers`, the command prints `late-key` once the first retry is announced. */
async function startSession({ chain, recovers = true }: { chain?: string; recovers?: boolean } = {}) {
	const session = await kit.start({
		model: kit.modelRegistry.find("keyed", "main"),
		settings: Settings.isolated({
			"compaction.enabled": false,
			"features.unexpectedStopDetection": "none",
			"todo.enabled": false,
			"todo.reminders": false,
			"retry.fallbackChains": chain ? { "keyed/main": [chain] } : {},
		}),
		toolNames: ["drop_key"],
		customTools: [
			{
				name: "drop_key",
				label: "Drop key",
				description: "Takes the key away",
				parameters: type({}),
				execute: async () => {
					fs.rmSync(keyFile);
					if (dropsCachedKey) kit.modelRegistry.invalidateCommandConfigs("keyed");
					return { content: [{ type: "text" as const, text: "dropped" }] };
				},
			},
		],
	});
	mockSchedulerWaitWithClock();
	session.subscribe(event => {
		if (event.type !== "auto_retry_start") return;
		retryDelays.push(event.delayMs);
		if (recovers) fs.writeFileSync(keyFile, "late-key");
	});
	return session;
}

/** Sends the prompt and answers with the reply its turn ended on. */
async function ask(session: AgentSession) {
	await session.prompt(PROMPT);
	await session.waitForIdle();
	const reply = session.getLastAssistantMessage();
	if (!reply) throw new Error("Expected a reply");
	return reply;
}

const commandRuns = () => fs.readFileSync(runsFile, "utf8").split("\n").filter(Boolean).length;

describe("a turn whose key command fails", () => {
	it("waits out the command's backoff at the start of a session and asks its model with the new key", async () => {
		const reply = await ask(await startSession());

		expect(reply.stopReason).toBe("stop");
		expect(requests).toEqual(["keyed/main late-key"]);
		expect(retryDelays).toHaveLength(1);
		expect(retryDelays[0]).toBeGreaterThan(MOST_OF_BACKOFF_MS);
		expect(commandRuns()).toBe(2);
	});

	for (const [name, chain] of [
		["no fallback chain", undefined],
		["a chain that names only a model of the same provider", "keyed/second"],
	] as const) {
		it(`waits and stays on its model in the middle of a run, with ${name}`, async () => {
			callsTool = true;
			const session = await startSession({ chain });
			fs.writeFileSync(keyFile, "first-key");
			const reply = await ask(session);

			expect(reply.stopReason).toBe("stop");
			expect(requests).toEqual(["keyed/main first-key", "keyed/main late-key"]);
			expect(retryDelays).toHaveLength(1);
			expect(retryDelays[0]).toBeGreaterThan(MOST_OF_BACKOFF_MS);
			expect(commandRuns()).toBe(3);
		});
	}

	it("goes on at once on a model of its chain that has a key, at the start of a session", async () => {
		const reply = await ask(await startSession({ chain: "spare/other" }));

		expect(reply.stopReason).toBe("stop");
		expect(requests).toEqual(["spare/other spare-key"]);
		expect(retryDelays).toEqual([]);
		expect(commandRuns()).toBe(1);
	});

	it("goes on at once on a model of its chain that has a key, in the middle of a run", async () => {
		callsTool = true;
		const session = await startSession({ chain: "spare/other" });
		fs.writeFileSync(keyFile, "first-key");
		const reply = await ask(session);

		expect(reply.stopReason).toBe("stop");
		expect(requests).toEqual(["keyed/main first-key", "spare/other spare-key"]);
		expect(retryDelays).toEqual([0]);
		expect(commandRuns()).toBe(2);
	});

	it("ends after three more runs of the command with an error that can be sent again, and a retry gets three more", async () => {
		const session = await startSession({ recovers: false });
		const reply = await ask(session);

		expect(requests).toEqual([]);
		expect(commandRuns()).toBe(4);
		expect(retryDelays).toHaveLength(3);
		expect(Math.min(...retryDelays)).toBeGreaterThan(MOST_OF_BACKOFF_MS);
		expect(reply.stopReason).toBe("error");
		expect(reply.errorMessage).toContain("The apiKey command for provider keyed produced no key");
		expect(reply.errorMessage).not.toContain("/login");
		expect(AIError.is(AIError.classifyMessage(reply), AIError.Flag.Transient)).toBe(true);

		expect(await session.retry()).toBe(true);
		await session.waitForIdle();
		expect(retryDelays).toHaveLength(6);
		expect(requests).toEqual([]);
	});

	it("ends the turn with the provider's 401 when the command fails while it renews a refused key", async () => {
		callsTool = true;
		dropsCachedKey = false;
		const session = await startSession();
		fs.writeFileSync(keyFile, "first-key");
		session.subscribe(event => {
			if (event.type === "tool_execution_end") refusedKeys.add("first-key");
		});
		const reply = await ask(session);

		expect(reply).toMatchObject({ stopReason: "error", errorStatus: 401 });
		expect(requests).toEqual(["keyed/main first-key", "keyed/main first-key"]);
		expect(retryDelays).toEqual([]);
		expect(commandRuns()).toBe(2);
	});
});

describe("a turn whose key outage outlasts its retries", () => {
	it("is a turn that omp --restore and /restart go on with, and it runs once the key is back", async () => {
		const session = await startSession({ recovers: false });
		const reply = await ask(session);
		expect(reply.stopReason).toBe("error");
		expect(retryDelays).toHaveLength(3);

		expect(hasRestorableTurn(session.sessionManager.getBranch())).toBe(true);
		fs.writeFileSync(keyFile, "late-key");
		expect(await session.restoreInterruptedTurn()).toBe(true);
		await session.waitForIdle();
		expect(requests).toEqual(["keyed/main late-key"]);
		expect(session.getLastAssistantMessage()?.stopReason).toBe("stop");
	});

	it("is not one after a person stopped it while it waited to retry", async () => {
		const session = await startSession({ recovers: false });
		session.subscribe(event => {
			if (event.type === "auto_retry_start") session.abortRetry();
		});
		const reply = await ask(session);
		expect(reply.stopReason).toBe("error");
		expect(retryDelays).toHaveLength(1);

		expect(hasRestorableTurn(session.sessionManager.getBranch())).toBe(false);
	});

	it("ends with one stop record when the person stops it with the retried request in flight", async () => {
		const session = await startSession({ recovers: true });
		session.subscribe(event => {
			// The first retry sends a request, which the mock holds open; the stop then ends that request too.
			if (event.type === "auto_retry_start") onRequestInFlight = () => session.abortRetry();
		});
		await ask(session);

		const stopRecords = session.sessionManager
			.getBranch()
			.filter(
				entry =>
					entry.type === "message" && entry.message.role === "assistant" && entry.message.stopReason === "aborted",
			);
		expect(stopRecords).toHaveLength(1);
		expect(hasRestorableTurn(session.sessionManager.getBranch())).toBe(false);
	});

	it("is not one when the provider refused the key", async () => {
		callsTool = true;
		dropsCachedKey = false;
		const session = await startSession();
		fs.writeFileSync(keyFile, "first-key");
		session.subscribe(event => {
			if (event.type === "tool_execution_end") refusedKeys.add("first-key");
		});
		expect(await ask(session)).toMatchObject({ stopReason: "error", errorStatus: 401 });

		expect(hasRestorableTurn(session.sessionManager.getBranch())).toBe(false);
	});

	/** A branch whose turn failed with `failure`, then a SIGTERM exit. */
	function branchEndingOn(failure: Partial<AssistantMessage>) {
		const sm = SessionManager.inMemory();
		sm.appendMessage({ role: "user", content: PROMPT, timestamp: Date.now() });
		sm.appendMessage({
			role: "assistant",
			content: [{ type: "text", text: "" }],
			api: "anthropic-messages",
			provider: "keyed",
			model: "main",
			usage: {
				input: 0,
				output: 0,
				cacheRead: 0,
				cacheWrite: 0,
				totalTokens: 0,
				cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
			},
			stopReason: "error",
			timestamp: Date.now(),
			...failure,
		});
		sm.appendCustomEntry(SESSION_EXIT_CUSTOM_TYPE, {
			reason: "SIGTERM",
			kind: "signal",
			recordedAt: new Date().toISOString(),
		});
		return sm.getBranch();
	}

	it("is not one when the context was full", () => {
		const branch = branchEndingOn({
			errorMessage: "prompt is too long: 250000 tokens > 200000 maximum",
			errorId: AIError.create(AIError.Flag.ContextOverflow),
		});

		expect(hasRestorableTurn(branch)).toBe(false);
	});

	it("is one for the session, and not for a subagent, whose parent may hold the failure", () => {
		const branch = branchEndingOn({
			errorMessage: "OAuth token refresh failed for provider keyed: ETIMEDOUT",
			errorId: AIError.create(AIError.Flag.Transient),
			credentialUnavailable: true,
		});

		expect(hasRestorableTurn(branch)).toBe(true);
		expect(hasRestorableTurn(branch, { keyOutage: false })).toBe(false);
	});
});
