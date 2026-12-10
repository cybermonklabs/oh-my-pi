/**
 * The rows of LINUX-2309's round-8 triage of the member (87d725fd) for GPT-6.1 Sol's blocking findings 1 and 2
 * (review comment dca1ddf8): the router's `none` answer must serve no candidate the effort cap excluded, and a route
 * stop of a run that resumes a tail of unpaired tool calls must reach every prompt queued while its hook chose, and
 * let the session settle. Each row drives a production entry point (startup's `createAgentSession` and a prompt as RPC
 * mode sends it; a restored tail continued through `Agent.continue` with RPC mode's `prompt_result` and
 * `session_settled` reporters) and asserts what a caller sees. ba438879, the code before the member, runs the same
 * rows as their control; the outcome-only row of finding 2 asserts what the code before the member answers too.
 */
import { describe, expect, it, vi } from "bun:test";
import { type } from "@oh-my-pi/omptype";
import type { AgentMessage, AgentTool } from "@oh-my-pi/pi-agent-core";
import { type AssistantMessage, Effort, type Model } from "@oh-my-pi/pi-ai";
import { RpcPromptResults, reportPromptResult } from "@oh-my-pi/pi-coding-agent/modes/rpc/rpc-prompt-results";
import { RpcSessionSettleWatcher } from "@oh-my-pi/pi-coding-agent/modes/rpc/rpc-session-settle";
import type { RpcPromptResultFrame } from "@oh-my-pi/pi-coding-agent/modes/rpc/rpc-types";
import { modelSupportsEffortCeiling } from "@oh-my-pi/pi-tui/thinking";
import {
	HOUR_MS,
	OK,
	OPUS_ROUTE,
	routeOf,
	routesOf,
	SOL_ROUTE,
	storedOnBranch,
	terminalTurn,
	useRouteRows,
} from "./helpers/model-route-rows";

const rows = useRouteRows({ name: "model-route-rows-round8-stops" });

const DEEPSEEK_ROUTE = "openrouter/deepseek/deepseek-v4-pro";
const MINI_ROUTE = "openai/gpt-4o-mini";
const SOL_TO_OPUS = { [SOL_ROUTE]: [OPUS_ROUTE] };

/** A session held to the models it was given (`--model A,B` as a task subagent's held list starts it). */
const HELD = {
	modelPatternFallbackRole: "subagent:held",
	modelPatternDefaultFallbackChain: [],
	exclusiveRetryFallbackRole: "subagent:held",
};

/**
 * Whether `predicate` holds within `ms`, polled on the real clock: the session's runs wait on real timers, and a
 * row must read a report that never comes as `false`, not hang.
 */
async function eventually(predicate: () => boolean, ms = 3_000): Promise<boolean> {
	const end = performance.now() + ms;
	while (!predicate()) {
		if (performance.now() > end) return false;
		await Bun.sleep(20);
	}
	return true;
}

/** What an RPC client reads off a `prompt_result`: its status and its error's stop fields, or that none came. */
function outcomeOf(frame: RpcPromptResultFrame | undefined) {
	if (!frame) return "no prompt_result";
	return {
		status: frame.status,
		code: frame.error?.code,
		retryable: frame.error?.retryable,
		route: frame.error?.route,
		retryAtMs: frame.error?.retryAtMs,
	};
}

const TAIL_CALL = "call-tail-r8";
const TAIL_RESULT = "TAIL-RESULT-R8";
const STEER = "A steer sent while the restored run chose its route";

/** The reply of `model` whose one runnable tool call (`note`) has no result yet: a tail a run resumes by running it. */
function unpairedTail(model: Model): AssistantMessage {
	return {
		role: "assistant",
		content: [{ type: "toolCall", id: TAIL_CALL, name: "note", arguments: {} }],
		api: model.api,
		provider: model.provider,
		model: model.id,
		stopReason: "toolUse",
		usage: {
			input: 10,
			output: 1,
			cacheRead: 0,
			cacheWrite: 0,
			totalTokens: 11,
			cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
		},
		timestamp: Date.now(),
	};
}

/**
 * Whether the history the next request reads keeps the tail's call paired: the message after the tail is the call's
 * result, or nothing (the tail still ends the history), never input between the call and its result.
 */
function tailKeptPaired(messages: readonly AgentMessage[]): boolean {
	const at = messages.findIndex(
		message =>
			message.role === "assistant" &&
			message.content.some(block => block.type === "toolCall" && block.id === TAIL_CALL),
	);
	if (at < 0) return false;
	const next = messages[at + 1];
	return next === undefined || (next.role === "toolResult" && next.toolCallId === TAIL_CALL);
}

/**
 * A session restored on a user message and Sol's reply with one runnable, unpaired tool call; Sol cools an hour, past
 * `retry.maxDelayMs`, and the chain is Sol, then Opus. The restored work starts through `Agent.continue`; while the
 * run's route choice reads Opus's key, an RPC client sends a `prompt` with `streamingBehavior: "steer"`, and once it
 * is queued Opus has no key. (Where a run reads no route's key before its request, the steer arrives at the run's own
 * key read.) Returns what the client received: the steer's `prompt_result` and the `session_settled` frames, waited
 * for up to three seconds after the session is idle, and what the next request would read.
 */
async function steerDuringTailRouteChoice() {
	const cooldownEnd = Date.now() + HOUR_MS;
	rows.registry.suppressSelector(SOL_ROUTE, cooldownEnd);
	const executed: string[] = [];
	const note: AgentTool = {
		name: "note",
		label: "Note",
		description: "Records a note",
		parameters: type({}),
		execute: async id => {
			executed.push(id);
			return { content: [{ type: "text", text: TAIL_RESULT }] };
		},
	};
	const sol = rows.sol;
	const { live, requests } = rows.session({
		model: sol,
		chains: SOL_TO_OPUS,
		tools: [note],
		seed: manager => manager.appendMessage({ role: "user", content: "Take a note", timestamp: Date.now() }),
		answer: () => OK,
	});
	// The run before stopped after Sol's reply and before its tool call ran: the reply is the agent's last message.
	const tail = unpairedTail(sol);
	live.sessionManager.appendMessage(tail);
	live.agent.appendMessage(tail);

	// RPC mode's reporters, fed every session event as rpc-mode feeds them.
	const frames = new Map<string | undefined, RpcPromptResultFrame>();
	let settledFrames = 0;
	const results = new RpcPromptResults(live, frame => frames.set(frame.id, frame));
	const settleWatcher = new RpcSessionSettleWatcher(live, () => settledFrames++);
	live.subscribe(event => {
		results.observe(event);
		settleWatcher.observe(event);
	});

	let steerSent: Promise<boolean> | undefined;
	let steerQueued = false;
	const sendSteer = async (): Promise<void> => {
		if (!steerSent) {
			// RPC mode's `prompt` command with `streamingBehavior: "steer"` (dispatchOrderedUserInput).
			const ticket = results.begin("steer");
			steerSent = live.prompt(STEER, { streamingBehavior: "steer", origin: "outside" });
			reportPromptResult({ ticket, prompt: steerSent, results, onError: () => {} });
			void steerSent.then(
				queued => {
					steerQueued = queued && live.queuedMessageCount > 0;
				},
				() => {},
			);
		}
		// The key read goes on once the steer is queued (bounded, so a queue that waited on the run would not hang it).
		await Promise.race([steerSent.catch(() => false), Bun.sleep(2_000)]);
	};
	const getApiKey = rows.registry.getApiKey.bind(rows.registry);
	vi.spyOn(rows.registry, "getApiKey").mockImplementation(async (model, ...rest) => {
		if (model.provider !== "anthropic") return getApiKey(model, ...rest);
		if (live.agent.state.isStreaming) await sendSteer();
		return undefined;
	});
	const agentKey = live.agent.getApiKey;
	live.agent.getApiKey = async (model: Model) => {
		if (live.agent.state.isStreaming) await sendSteer();
		return agentKey?.(model);
	};

	// The restored work goes on through the public continuation.
	await live.agent.continue().catch(() => {});
	await live.waitForIdle();
	await eventually(() => frames.has("steer") && settledFrames > 0);
	const messages = live.agent.state.messages;
	const queuedSteers = JSON.stringify(live.agent.peekSteeringQueue());
	return {
		cooldownEnd,
		executed,
		routes: routesOf(requests),
		steerQueued,
		steer: frames.get("steer"),
		sessionSettled: settledFrames > 0,
		streaming: live.isStreaming,
		tailPaired: tailKeptPaired(messages),
		steerKept: JSON.stringify(messages).includes(STEER) || queuedSteers.includes(STEER),
	};
}

describe("c-member-tests rows: review round 8 of the member (87d725fd), stops", () => {
	it("round 8, Sol finding 1 (the router's none answer serves no route the effort cap excluded): a held list [DeepSeek V4 Pro, GPT-4o Mini] capped at low, DeepSeek keyed and Mini's key resolving to nothing, sends nothing to DeepSeek from the first prompt, and the prompt gets its result", async () => {
		expect(modelSupportsEffortCeiling(rows.model("openrouter", "deepseek/deepseek-v4-pro"), Effort.Low)).toBe(false);

		const getApiKey = rows.registry.getApiKey.bind(rows.registry);
		vi.spyOn(rows.registry, "getApiKey").mockImplementation((model, ...rest) =>
			routeOf(model) === MINI_ROUTE ? Promise.resolve(undefined) : getApiKey(model, ...rest),
		);

		const { live, requests, calls } = await rows.start({
			modelPattern: [DEEPSEEK_ROUTE, MINI_ROUTE],
			thinkingLevel: "low",
			thinkingLevelCeiling: "low",
			...HELD,
		});

		const result = await terminalTurn(live, "The first prompt: DeepSeek is above the cap and Mini has no key");

		expect({
			calls: calls.filter(route => route === DEEPSEEK_ROUTE),
			requests: routesOf(requests).filter(route => route === DEEPSEEK_ROUTE),
			reported: result.prompt.type,
		}).toEqual({ calls: [], requests: [], reported: "prompt_result" });
	}, 20_000);

	it("round 8, Sol finding 1 (the router's none answer serves no route the effort cap excluded), no candidate within the cap: a held list [DeepSeek V4 Pro] capped at low, DeepSeek keyed, sends nothing to DeepSeek, keeps the prompt, and the prompt's result is the stop no_route naming DeepSeek, not retryable", async () => {
		expect(modelSupportsEffortCeiling(rows.model("openrouter", "deepseek/deepseek-v4-pro"), Effort.Low)).toBe(false);

		const { live, requests, calls } = await rows.start({
			modelPattern: [DEEPSEEK_ROUTE],
			thinkingLevel: "low",
			thinkingLevelCeiling: "low",
			...HELD,
		});

		const text = "The first prompt: every model of the list is above the cap";
		const result = await terminalTurn(live, text);

		expect({
			calls: calls.filter(route => route === DEEPSEEK_ROUTE),
			requests: routesOf(requests),
			result: outcomeOf(result.prompt),
			kept: storedOnBranch(live, text),
		}).toEqual({
			calls: [],
			requests: [],
			result: { status: "error", code: "no_route", retryable: false, route: DEEPSEEK_ROUTE, retryAtMs: undefined },
			kept: true,
		});
	}, 20_000);

	describe("round 8, Sol finding 2 (report the route stop to steering queued behind an unpaired tool-call tail)", () => {
		it("round 8, Sol finding 2 (report the route stop to steering queued behind an unpaired tool-call tail): a restored run over an unpaired tool call, continued through Agent.continue, with Sol cooling past the bound and an RPC steer queued while the route choice reads Opus's key, Opus then keyless: the steer's prompt_result is the retryable stop naming Sol and its deadline, the RPC session settles, and no input stands between the tail's call and its result", async () => {
			const outcome = await steerDuringTailRouteChoice();

			expect({
				steerQueued: outcome.steerQueued,
				routes: outcome.routes,
				steer: outcomeOf(outcome.steer),
				sessionSettled: outcome.sessionSettled,
				tailPaired: outcome.tailPaired,
				steerKept: outcome.steerKept,
			}).toEqual({
				steerQueued: true,
				routes: [],
				steer: {
					status: "error",
					code: "model_cooldown",
					retryable: true,
					route: SOL_ROUTE,
					retryAtMs: outcome.cooldownEnd,
				},
				sessionSettled: true,
				tailPaired: true,
				steerKept: true,
			});
		}, 20_000);

		it("round 8, Sol finding 2 (report the route stop to steering queued behind an unpaired tool-call tail), outcome only: an RPC steer accepted as a restored run over an unpaired tool call starts, on a chain whose first route cools, receives its prompt_result, the RPC session settles, and no input stands between the tail's call and its result", async () => {
			const outcome = await steerDuringTailRouteChoice();

			expect({
				steerQueued: outcome.steerQueued,
				steerAnswered: outcome.steer !== undefined,
				sessionSettled: outcome.sessionSettled,
				streaming: outcome.streaming,
				tailPaired: outcome.tailPaired,
			}).toEqual({
				steerQueued: true,
				steerAnswered: true,
				sessionSettled: true,
				streaming: false,
				tailPaired: true,
			});
		}, 20_000);
	});
});
