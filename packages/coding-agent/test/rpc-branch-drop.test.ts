/**
 * A branch can drop plain prompts, skill prompts, and steers before they reach the model. Check that the RPC
 * reporter sends one aborted result for each dropped id and that no model request contains the dropped text.
 * Ordinary aborts and prompts refused by the cost cap keep their own results.
 */
import { afterEach, describe, expect, test, vi } from "bun:test";
import { Agent, type AgentMessage } from "@oh-my-pi/pi-agent-core";
import type { ImageContent, Message } from "@oh-my-pi/pi-ai";
import { createMockModel } from "@oh-my-pi/pi-ai/providers/mock";
import { getBundledModel } from "@oh-my-pi/pi-catalog/models";
import { ModelRegistry } from "@oh-my-pi/pi-coding-agent/config/model-registry";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { dispatchRpcSkillPrompt } from "@oh-my-pi/pi-coding-agent/modes/rpc/rpc-mode";
import {
	RpcExtensionUserMessageTracker,
	RpcPromptResults,
	watchAndReportPromptResult,
} from "@oh-my-pi/pi-coding-agent/modes/rpc/rpc-prompt-results";
import type { RpcPromptResultFrame } from "@oh-my-pi/pi-coding-agent/modes/rpc/rpc-types";
import { AgentSession } from "@oh-my-pi/pi-coding-agent/session/agent-session";
import { CostGate } from "@oh-my-pi/pi-coding-agent/session/cost-gate";
import { convertToLlm } from "@oh-my-pi/pi-coding-agent/session/messages";
import { SessionAdvisors } from "@oh-my-pi/pi-coding-agent/session/session-advisors";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import { TurnRecovery } from "@oh-my-pi/pi-coding-agent/session/turn-recovery";
import * as imageLoading from "@oh-my-pi/pi-coding-agent/utils/image-loading";
import { TempDir, withTimeout } from "@oh-my-pi/pi-utils";
import { createInMemoryAuthStorage } from "./helpers/agent-session-setup";

const BODY = "Review the supplied code carefully.";
const LATE = "Typed while the branch replaces the transcript";
const QUEUED = "Queued while the branch replaces the transcript";
const LIVE = "A run that streams across the branch";
const PIXEL_PNG = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==";
const image: ImageContent = { type: "image", data: PIXEL_PNG, mimeType: "image/png" };

const holds: Array<() => void> = [];
const cleanups: Array<() => unknown> = [];

afterEach(async () => {
	for (const release of holds.splice(0)) release();
	vi.restoreAllMocks();
	for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});

function reached<T>(signal: Promise<T>, what: string): Promise<T> {
	return withTimeout(signal, 10_000, `Timed out waiting for ${what}`);
}

/** Observe failures even if the row fails before it can await the operation. */
function rejection(promise: Promise<unknown>): Promise<unknown> {
	return promise.then(
		() => undefined,
		(error: unknown) => error,
	);
}

function hold() {
	const entered = Promise.withResolvers<void>();
	const resume = Promise.withResolvers<void>();
	holds.push(resume.resolve);
	return {
		reached: entered.promise,
		release: resume.resolve,
		wait: () => {
			entered.resolve();
			return resume.promise;
		},
	};
}

function messageTexts(messages: readonly Message[]): string[] {
	return messages.map(message =>
		typeof message.content === "string"
			? message.content
			: message.content.flatMap(part => (part.type === "text" ? [part.text] : [])).join("\n"),
	);
}

/** A persisted session with two messages and a model that records every request. */
async function seededSession(costGate?: CostGate) {
	const model = getBundledModel("anthropic", "claude-sonnet-4-5");
	if (!model) throw new Error("Expected claude-sonnet-4-5 model to exist");
	const dir = await TempDir.create("@omp-rpc-branch-drop-");
	cleanups.push(() => dir.remove());
	const manager = SessionManager.create(dir.path(), dir.path());
	manager.appendMessage({ role: "user", content: "Retained", timestamp: 1 });
	const abandoned = manager.appendMessage({ role: "user", content: "Abandoned", timestamp: 2 });
	await reached(manager.ensureOnDisk(), "the seeded session file to reach disk");
	const skillPath = dir.join("SKILL.md");
	await Bun.write(skillPath, `---\nname: reviewer\ndescription: Review code\n---\n\n${BODY}\n`);

	const live = hold();
	const requests: string[][] = [];
	const mock = createMockModel({
		handler: async context => {
			const texts = messageTexts(context.messages);
			requests.push(texts);
			if (texts.at(-1) === LIVE) await live.wait();
			return { content: ["Done"] };
		},
	});
	const authStorage = createInMemoryAuthStorage();
	cleanups.push(() => authStorage.close());
	authStorage.keys.setRuntime(model.provider, "test-key");
	const modelRegistry = new ModelRegistry(authStorage, dir.join("models.yml"));
	const agent = new Agent({
		getApiKey: () => "test-key",
		streamFn: mock.stream,
		convertToLlm,
		initialState: { model, systemPrompt: ["Test"], tools: [], messages: manager.buildSessionContext().messages },
	});
	const session = new AgentSession({
		agent,
		sessionManager: manager,
		settings: Settings.isolated({ "compaction.enabled": false, "retry.enabled": false }),
		modelRegistry,
		costGate,
		skillsSettings: { enableSkillCommands: true },
		skills: [
			{ name: "reviewer", description: "Review code", filePath: skillPath, baseDir: dir.path(), source: "project" },
		],
	});
	cleanups.push(() => session.dispose());
	return { session, modelRegistry, abandoned, requests, live };
}

/** Start an independent run without opening an RPC ticket for it. */
function startLiveRun(session: AgentSession): Promise<unknown> {
	const message: AgentMessage = {
		role: "user",
		content: [{ type: "text", text: LIVE }],
		attribution: "user",
		timestamp: Date.now(),
	};
	return rejection(session.agent.prompt(message));
}

/** Wire prompt results to the same start calls and session events as RPC mode. */
function rpcResults(session: AgentSession) {
	const frames: RpcPromptResultFrame[] = [];
	const errors: Error[] = [];
	const onError = (error: Error) => errors.push(error);
	const results = new RpcPromptResults(session, frame => frames.push(frame), undefined, {
		costCapRefusal: () => session.costCapRefusal,
	});
	cleanups.push(session.subscribe(event => results.observe(event)));
	const extensionUserMessageTracker = new RpcExtensionUserMessageTracker();
	return {
		frames,
		errors,
		prompt: (id: string, text: string, streamingBehavior?: "steer") =>
			watchAndReportPromptResult({
				ticket: results.begin(id),
				startPrompt: (onPromptAdmitted, onPromptClaimed) =>
					session.prompt(text, {
						streamingBehavior,
						onPromptAdmitted,
						onPromptClaimed,
						origin: "outside",
						throwOnDrop: true,
					}),
				results,
				onError,
				extensionUserMessageTracker,
			}),
		skill: (id: string, options: { images?: ImageContent[]; streamingBehavior?: "steer" } = {}) =>
			dispatchRpcSkillPrompt({
				ticket: results.begin(id),
				session,
				message: "/skill:reviewer go",
				streamingBehavior: options.streamingBehavior,
				images: options.images,
				results,
				onError,
				extensionUserMessageTracker,
			}),
	};
}

function aborted(id: string) {
	return expect.objectContaining({ type: "prompt_result", id, agentInvoked: true, status: "aborted" });
}

/** The reporter writes results on the event-loop turn after the command response. */
async function flushFrames(): Promise<void> {
	for (let hop = 0; hop < 2; hop++) {
		const { promise, resolve } = Promise.withResolvers<void>();
		setImmediate(resolve);
		await reached(promise, "deferred prompt results to flush");
	}
}

function holdApiKey(registry: ModelRegistry) {
	const key = hold();
	const getApiKey = registry.getApiKey.bind(registry);
	vi.spyOn(registry, "getApiKey").mockImplementationOnce(async (...args) => {
		await key.wait();
		return getApiKey(...args);
	});
	return key;
}

/** Hold the branch after the barrier closes but before it replaces the transcript. */
function holdDrainWindow() {
	const window = hold();
	const drain = SessionAdvisors.prototype.drainAndDetachRecorders;
	vi.spyOn(SessionAdvisors.prototype, "drainAndDetachRecorders").mockImplementationOnce(
		async function (this: SessionAdvisors) {
			await window.wait();
			await drain.call(this);
		},
	);
	return window;
}

/** Observe the real claim's wait at the closed barrier without changing its answer. */
function observeClaimWait(): Promise<void> {
	const parked = Promise.withResolvers<void>();
	const claim = TurnRecovery.prototype.promptAgentWithIdleRetry;
	vi.spyOn(TurnRecovery.prototype, "promptAgentWithIdleRetry").mockImplementation(function (
		this: TurnRecovery,
		...args: Parameters<TurnRecovery["promptAgentWithIdleRetry"]>
	) {
		const gate = args[2];
		if (gate) {
			args[2] = {
				check: () => gate.check(),
				wait: () => {
					const waiting = gate.wait();
					parked.resolve();
					return waiting;
				},
			};
		}
		return claim.apply(this, args);
	});
	return parked.promise;
}

function holdFirstImageNormalization() {
	const preparing = hold();
	const normalize = imageLoading.normalizeModelContextImages;
	vi.spyOn(imageLoading, "normalizeModelContextImages").mockImplementationOnce(async (images, options) => {
		await preparing.wait();
		return normalize(images, options);
	});
	return preparing;
}

async function branch(session: AgentSession, abandoned: string): Promise<void> {
	expect((await reached(session.branch(abandoned), "the branch to finish")).cancelled).toBe(false);
}

describe("RPC prompt results at a branch", () => {
	test("a plain prompt a branch drops at its claim, retried behind a live run, reports aborted once", async () => {
		const { session, modelRegistry, abandoned, requests, live } = await seededSession();
		const rpc = rpcResults(session);
		// Let the prompt enter setup before the independent run takes the agent.
		const apiKey = holdApiKey(modelRegistry);
		const acked = rpc.prompt("P", LATE);
		await reached(apiKey.reached, "P to reach its API key in turn setup");
		const running = startLiveRun(session);
		await reached(live.reached, "the live run to reach the model");
		const retrying = Promise.withResolvers<void>();
		const waitForIdle = session.agent.waitForIdle.bind(session.agent);
		vi.spyOn(session.agent, "waitForIdle").mockImplementation(() => {
			retrying.resolve();
			return waitForIdle();
		});
		apiKey.release();
		await reached(retrying.promise, "P's claim to wait out the live run");
		await branch(session, abandoned);
		expect(session.agent.state.isStreaming).toBe(true);
		live.release();

		expect(await reached(running, "the live run to finish")).toBeUndefined();
		await reached(acked, "P to be acknowledged");
		await reached(session.waitForIdle(), "the session to go idle");
		await flushFrames();
		expect(rpc.frames).toEqual([aborted("P")]);
		expect(requests).toHaveLength(1);
		expect(requests.flat().join("\n")).not.toContain(LATE);
		expect(rpc.errors).toEqual([]);
	}, 30_000);

	test("a plain prompt a branch drops while it waits at the closed window reports aborted once", async () => {
		const { session, abandoned, requests } = await seededSession();
		const rpc = rpcResults(session);
		const window = holdDrainWindow();
		const parked = observeClaimWait();
		const branched = rejection(branch(session, abandoned));
		await reached(window.reached, "the branch to hold in its recorder drain");
		const acked = rpc.prompt("P", LATE);
		await reached(parked, "P to wait at its claim while the barrier is closed");
		expect(session.isStreaming).toBe(true);
		expect(session.agent.state.isStreaming).toBe(false);
		window.release();

		expect(await reached(branched, "the branch to settle")).toBeUndefined();
		await reached(acked, "P to be acknowledged");
		await reached(session.waitForIdle(), "the session to go idle");
		await flushFrames();
		expect(rpc.frames).toEqual([aborted("P")]);
		expect(requests).toEqual([]);
		expect(rpc.errors).toEqual([]);
	}, 30_000);

	test("a skill prompt a branch drops at its claim, waiting at the closed window, reports aborted once", async () => {
		const { session, abandoned, requests } = await seededSession();
		const rpc = rpcResults(session);
		const window = holdDrainWindow();
		const parked = observeClaimWait();
		const branched = rejection(branch(session, abandoned));
		await reached(window.reached, "the branch to hold in its recorder drain");
		const acked = rpc.skill("K");
		await reached(parked, "the skill prompt to wait at its claim while the barrier is closed");
		expect(session.agent.state.isStreaming).toBe(false);
		window.release();

		expect(await reached(branched, "the branch to settle")).toBeUndefined();
		expect(await reached(acked, "the skill prompt to be acknowledged")).toEqual({ agentInvoked: true });
		await reached(session.waitForIdle(), "the session to go idle");
		await flushFrames();
		expect(rpc.frames).toEqual([aborted("K")]);
		expect(requests).toEqual([]);
		expect(rpc.errors).toEqual([]);
	}, 30_000);

	test("a skill prompt a branch drops during its image preparation reports aborted once", async () => {
		const { session, abandoned, requests } = await seededSession();
		const rpc = rpcResults(session);
		const preparing = holdFirstImageNormalization();
		const acked = rpc.skill("K", { images: [image] });
		await reached(preparing.reached, "the skill prompt to prepare its image");
		await branch(session, abandoned);
		preparing.release();

		expect(await reached(acked, "the skill prompt to be acknowledged")).toEqual({ agentInvoked: true });
		await reached(session.waitForIdle(), "the session to go idle");
		await flushFrames();
		expect(rpc.frames).toEqual([aborted("K")]);
		expect(requests).toEqual([]);
		expect(rpc.errors).toEqual([]);
	}, 30_000);

	test("a steer sent while a plain prompt waits at the closed window reports aborted once, and no request carries it", async () => {
		const { session, abandoned, requests } = await seededSession();
		const rpc = rpcResults(session);
		const window = holdDrainWindow();
		const parked = observeClaimWait();
		const branched = rejection(branch(session, abandoned));
		await reached(window.reached, "the branch to hold in its recorder drain");
		const plain = rpc.prompt("P", LATE);
		await reached(parked, "P to wait at its claim while the barrier is closed");
		expect(session.isStreaming).toBe(true);
		expect(session.agent.state.isStreaming).toBe(false);
		const steered = rpc.prompt("S", QUEUED, "steer");
		// This text-only steer has no I/O before its queue fence. Drain its microtasks while the fence is closed.
		await flushFrames();
		expect(session.agent.peekSteeringQueue()).toEqual([]);
		expect(rpc.frames).toEqual([]);
		window.release();

		expect(await reached(branched, "the branch to settle")).toBeUndefined();
		await reached(Promise.all([plain, steered]), "P and the steer to be acknowledged");
		await reached(session.waitForIdle(), "the session to go idle");
		await flushFrames();
		expect(rpc.frames).toHaveLength(2);
		expect(rpc.frames).toEqual(expect.arrayContaining([aborted("P"), aborted("S")]));
		expect(session.agent.peekSteeringQueue()).toEqual([]);
		expect(requests).toEqual([]);
		expect(rpc.errors).toEqual([]);
	}, 30_000);

	test(
		"a skill steer whose image preparation spans the branch behind a live run reports aborted once," +
			" and no request carries it",
		async () => {
			const { session, abandoned, requests, live } = await seededSession();
			const rpc = rpcResults(session);
			const running = startLiveRun(session);
			await reached(live.reached, "the live run to reach the model");
			const preparing = holdFirstImageNormalization();
			const acked = rpc.skill("K", { streamingBehavior: "steer", images: [image] });
			await reached(preparing.reached, "the skill steer to prepare its image behind the live run");
			await branch(session, abandoned);
			expect(session.agent.state.isStreaming).toBe(true);
			preparing.release();

			expect(await reached(acked, "the skill steer to be acknowledged")).toEqual({ agentInvoked: true });
			await flushFrames();
			// Report the drop before the independent run yields, then check for duplicates after it ends.
			expect(rpc.frames).toEqual([aborted("K")]);
			expect(session.agent.peekSteeringQueue()).toEqual([]);
			live.release();
			expect(await reached(running, "the live run to finish")).toBeUndefined();
			await reached(session.waitForIdle(), "the session to go idle");
			await flushFrames();
			expect(rpc.frames).toEqual([aborted("K")]);
			expect(requests).toHaveLength(1);
			expect(requests.flat().join("\n")).not.toContain(BODY);
			expect(rpc.errors).toEqual([]);
		},
		30_000,
	);
});

describe("RPC prompt results without a branch", () => {
	test.each(["plain", "skill"] as const)(
		"an ordinary abort before dispatch reports the %s prompt as aborted",
		async kind => {
			const { session, modelRegistry, requests } = await seededSession();
			const rpc = rpcResults(session);
			const apiKey = holdApiKey(modelRegistry);
			const acked: Promise<unknown> = kind === "plain" ? rpc.prompt("P", LATE) : rpc.skill("P");
			await reached(apiKey.reached, "the prompt to reach its API key in turn setup");
			await reached(session.abort(), "the abort to settle");
			apiKey.release();

			await reached(acked, "the prompt to be acknowledged");
			await reached(session.waitForIdle(), "the session to go idle");
			await flushFrames();
			expect(rpc.frames).toEqual([aborted("P")]);
			expect(requests).toEqual([]);
			expect(rpc.errors).toEqual([]);
		},
		30_000,
	);

	test.each(["plain", "skill"] as const)(
		"the cost cap's refusal of the %s prompt's own dispatch reports error with code cost_cap",
		async kind => {
			const costGate = new CostGate(Settings.isolated({ "session.maxCost": 1 }), 2, () => {});
			const { session, requests } = await seededSession(costGate);
			const rpc = rpcResults(session);
			const acked: Promise<unknown> = kind === "plain" ? rpc.prompt("P", LATE) : rpc.skill("P");

			await reached(acked, "the prompt to be acknowledged");
			await reached(session.waitForIdle(), "the session to go idle");
			await flushFrames();
			const refusal = session.costCapRefusal;
			expect(refusal).toBeDefined();
			expect(rpc.frames).toEqual([
				expect.objectContaining({
					type: "prompt_result",
					id: "P",
					agentInvoked: true,
					status: "error",
					error: { message: refusal?.message, retryable: false, code: "cost_cap" },
				}),
			]);
			expect(requests).toEqual([]);
			expect(rpc.errors).toEqual([]);
		},
		30_000,
	);
});
