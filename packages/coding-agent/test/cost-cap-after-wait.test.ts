/**
 * Composition-only rows: a provider that waits on the dispatch hold at its own wire reads the cost cap after that
 * wait, before anything it sends leaves. The ticket's hold leaves its read to the model-call guards only when the
 * step that sends reads them next, with no wait between (`dispatchWhenOpen`'s `readsGuards`); nothing a provider
 * declares elsewhere removes it.
 *
 * - Apple Foundation Models (`generate`): a request of a session's own scope parks in the hold of its on-device wire
 *   step, engaged from the extensions' payload hook after the chat dispatch read the guards. That step reads no guard
 *   itself. Past the cap crossed in that wait, the hold's read refuses it, held and reported once, and the bridge
 *   starts nothing. The reply keeps the held mark (`heldByModelCallGuard`), so with retries on and a fallback chain
 *   that covers the model, turn recovery neither retries it nor falls back to another model.
 * - The session's stream function (`sdk.ts`) reads the cap once more, after the loop's gates and its /pause waits.
 *   Past the cap crossed in a gate that runs after the cost cap's gate, or while /pause holds the call after the gates,
 *   it refuses the request, held and reported once, and the bridge starts nothing: with retries on and a fallback
 *   chain, turn recovery neither retries it nor falls back to another model.
 * - Tiny local inference (`runLocalInference`): it reads the hold again at its own wire, after pi-ai's chokepoint
 *   read the guards and handed it the request. Past the cap crossed while it waits there, the hold's read refuses it,
 *   held, and the worker is asked for nothing.
 * - Codex live steering (`CodexSteerPump`): its frame step reads the model's guards after the hold, so the hold leaves
 *   the cap to that read. Past the cap crossed while a steer waits out /pause, the frame is held, its claim is
 *   rejected and the cap is reported once; the response it steers keeps its request signal and ends as its transport
 *   ends it, with no held mark (the steer is held, not the request). With a cooldown recorded in the same wait, the
 *   cooldown's guard holds the frame first and the cap is not reported. Without the frame step's declaration the hold
 *   reads the cap itself: its refusal aborts the response's request signal, the caller gets a held cap refusal in
 *   place of the response's own end, and a cooldown in the same wait no longer keeps the cap notice away.
 *
 * Each table has a control below the cap: the request, or the steer, goes out once.
 */
import { afterEach, expect, it, mock, vi } from "bun:test";
import { agentPauseGate } from "@oh-my-pi/pi-agent-core";
import {
	type AssistantMessage,
	addModelCallGuard,
	type DispatchHold,
	type LiveSteering,
	ModelCallRefusedError,
	registerCustomApi,
	runInModelCallScope,
	unregisterCustomApis,
} from "@oh-my-pi/pi-ai";
import * as AIError from "@oh-my-pi/pi-ai/error";
import { modelCallHoldReason } from "@oh-my-pi/pi-ai/model-call-guard";
import { type CodexSteerSocket, CodexSteerPump } from "@oh-my-pi/pi-ai/providers/openai-codex/live-steering";
import { AssistantMessageEventStream } from "@oh-my-pi/pi-ai/utils/event-stream";
import { buildModel } from "@oh-my-pi/pi-catalog/build";
import { getBundledModel } from "@oh-my-pi/pi-catalog/models";
import { ModelRegistry } from "@oh-my-pi/pi-coding-agent/config/model-registry";
import { formatModelStringWithRouting } from "@oh-my-pi/pi-coding-agent/config/model-resolver";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import {
	type CreateAgentSessionOptions,
	createAgentSession,
	initializeExtensions,
} from "@oh-my-pi/pi-coding-agent/sdk";
import { CostCapError, CostGate } from "@oh-my-pi/pi-coding-agent/session/cost-gate";
import { installSendGates, noConversation, sendStream } from "@oh-my-pi/pi-coding-agent/session/provider-send";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import { registerLocalInferenceApi } from "@oh-my-pi/pi-coding-agent/tiny/local-inference-api";
import { tinyModelClient } from "@oh-my-pi/pi-coding-agent/tiny/title-client";
import * as natives from "@oh-my-pi/pi-natives";
import { TempDir } from "@oh-my-pi/pi-utils";
import { createAssistantMessage, createInMemoryAuthStorage } from "./helpers/agent-session-setup";

/** Each generation the fake on-device bridge was asked to start. */
const started: string[] = [];
const actual = { ...natives };
mock.module("@oh-my-pi/pi-natives", () => ({
	...actual,
	appleFmGenerate: (body: string, onEvent: (error: null | Error, event: string) => void) => {
		started.push(body);
		setTimeout(() => {
			onEvent(null, JSON.stringify({ type: "text", text: "Apple response" }));
			onEvent(null, JSON.stringify({ type: "done" }));
		}, 0);
		return started.length;
	},
	appleFmCancel: () => {},
}));

const LOCAL_INFERENCE_SOURCE = "omp/local-inference";
const STEER_API = "cost-cap-after-wait-steer";

/** Resolves when a send parks on the pause gate in a dispatch hold. */
function parkedOnPause(): Promise<"parked"> {
	const parked = Promise.withResolvers<"parked">();
	const waitUntilResumed = agentPauseGate.waitUntilResumed.bind(agentPauseGate);
	vi.spyOn(agentPauseGate, "waitUntilResumed").mockImplementation(signal => {
		parked.resolve("parked");
		return waitUntilResumed(signal);
	});
	return parked.promise;
}

/**
 * A model-call scope whose own guard and send gates read one cost gate's cap (`session.maxCost` 1), as a session's do
 * (`AgentSession`), with each read of the cap counted once `reads.atWire` is set.
 */
function cappedScope() {
	const settings = Settings.isolated({ "session.maxCost": 1 });
	const gate = new CostGate(settings, 0, () => {});
	const scope = {};
	const reads = { atWire: false, count: 0 };
	const check = gate.check.bind(gate);
	gate.check = () => {
		if (reads.atWire) reads.count++;
		return check();
	};
	const capRefusal = () => gate.check()?.message;
	const removeGuard = addModelCallGuard({ refuse: capRefusal }, scope, { ownScopeOnly: true });
	const removeGates = installSendGates(
		scope,
		{ costGate: () => gate, settings: () => settings },
		{ capGuard: capRefusal },
	);
	return {
		gate,
		scope,
		reads,
		remove: () => {
			removeGates();
			removeGuard();
		},
	};
}

/**
 * The reply's stop reason and whether it carries the held mark; a refusal of the cap, the hold's own or the guard's,
 * reads as `"error"`, held when it is the guard's (`isHeldModelCall`).
 */
function outcomeOf(reply: Promise<AssistantMessage>): Promise<{ stop: string; held: boolean }> {
	return reply.then(
		message => ({ stop: message.stopReason, held: message.heldByModelCallGuard === true }),
		error =>
			error instanceof CostCapError || error instanceof ModelCallRefusedError
				? { stop: "error", held: AIError.isHeldModelCall(error) }
				: Promise.reject(error),
	);
}

function untilAborted(signal: AbortSignal): Promise<void> {
	const { promise, resolve } = Promise.withResolvers<void>();
	signal.addEventListener("abort", () => resolve(), { once: true });
	return promise;
}

afterEach(() => {
	agentPauseGate.resume();
	vi.restoreAllMocks();
	started.length = 0;
});

/**
 * A session on an Apple on-device model served by the fake bridge, capped at `session.maxCost` 1, with its cost-gate
 * error notices counted. With `recovery`, retries are on and a fallback chain covers the model, so a hard failure of
 * its request could move the session to another model.
 */
async function appleSession(dir: TempDir, recovery: boolean, extensions: CreateAgentSessionOptions["extensions"] = []) {
	const model = buildModel({
		api: "apple-foundation-models",
		provider: "apple",
		id: "apple-fm-row",
		name: "Apple row",
		baseUrl: "http://127.0.0.1:9/apple",
		input: ["text"],
		cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
		reasoning: false,
		contextWindow: 4096,
		maxTokens: 1024,
	});
	const authStorage = createInMemoryAuthStorage();
	authStorage.keys.setRuntime("apple", "unused");
	authStorage.keys.setRuntime("openai", "unused");
	const settings = Settings.isolated({
		"session.maxCost": 1,
		"compaction.enabled": false,
		"providers.cacheWarming": "off",
		"retry.enabled": recovery,
		"retry.maxRetries": 1,
		"retry.baseDelayMs": 1,
		// A model the session could move to: a hard failure of an Apple request consults this chain.
		...(recovery ? { "retry.fallbackChains": { "apple/*": ["openai/gpt-4o-mini"] } } : {}),
	});
	const { session } = await createAgentSession({
		cwd: dir.path(),
		agentDir: dir.path(),
		sessionManager: SessionManager.inMemory(dir.path()),
		disableExtensionDiscovery: true,
		skills: [],
		contextFiles: [],
		promptTemplates: [],
		slashCommands: [],
		enableMCP: false,
		enableLsp: false,
		skipPythonPreflight: true,
		cacheWarming: false,
		toolNames: [],
		authStorage,
		modelRegistry: new ModelRegistry(authStorage, dir.join("models.yml"), { settings }),
		settings,
		model,
		extensions,
	});
	await initializeExtensions(session, { reportSendError: () => {}, reportRuntimeError: () => {} });
	const notices = { cap: 0 };
	session.subscribe(event => {
		if (event.type === "notice" && event.source === "cost-gate" && event.level === "error") notices.cap++;
	});
	return { model, session, authStorage, notices };
}

it.each([
	["control: below the cap, it starts once", false, false],
	["past the cap: the hold's read refuses it, held and reported once, and nothing starts", true, false],
	["past the cap, with retries and a fallback chain: turn recovery neither retries nor falls back", true, true],
] as const)(
	"an Apple on-device request of the session's scope that waited out /pause: %s",
	async (_label, crossCap, recovery) => {
		using dir = TempDir.createSync("@pi-cost-cap-after-wait-");
		const { model, session, authStorage, notices } = await appleSession(dir, recovery, [
			pi => {
				// Engaged after the chat dispatch read the guards: the request parks in Apple's own wire step's hold.
				pi.on("before_provider_request", () => {
					agentPauseGate.pause();
				});
			},
		]);
		let resumed = false;
		let readsAfterResume = 0;
		const check = session.costGate.check.bind(session.costGate);
		session.costGate.check = () => {
			if (resumed && started.length === 0) readsAfterResume++;
			return check();
		};
		try {
			const parked = parkedOnPause();
			const prompt = session.prompt("One short response").then(
				() => "completed",
				error => String(error),
			);
			expect(await Promise.race([parked, prompt])).toBe("parked");
			expect(started).toEqual([]);
			if (crossCap) session.costGate.record(2);
			resumed = true;
			agentPauseGate.resume();
			await prompt;
			await session.waitForIdle();

			const replies = session.agent.state.messages.filter(message => message.role === "assistant") as Array<{
				heldByModelCallGuard?: true;
				model?: string;
				stopReason?: string;
			}>;
			const last = replies.at(-1);
			const outcome = {
				started: started.length,
				stop: last?.stopReason,
				held: last?.heldByModelCallGuard === true,
				capNotices: notices.cap,
				reported: session.costCapRefusal?.spent,
			};
			if (crossCap) {
				expect({
					...outcome,
					readAfterResume: readsAfterResume > 0,
					replies: replies.map(reply => reply.model),
					model: session.model?.id,
				}).toEqual({
					started: 0,
					stop: "error",
					held: true,
					capNotices: 1,
					reported: 2,
					readAfterResume: true,
					replies: [model.id],
					model: model.id,
				});
			} else {
				expect(outcome).toEqual({ started: 1, stop: "stop", held: false, capNotices: 0, reported: undefined });
			}
		} finally {
			await session.dispose();
			authStorage.close();
		}
	},
);

it.each([
	["control: below the cap, with /pause engaged after the gates, it starts once", "pause", false],
	["past the cap crossed in a gate after the cap's gate (a side request that finished in between)", "gate", true],
	["past the cap crossed while /pause holds the call after the gates", "pause", true],
] as const)(
	"an Apple request the session's stream function refuses, with retries and a fallback chain: %s",
	async (_label, window, crossCap) => {
		using dir = TempDir.createSync("@pi-cost-cap-after-wait-");
		const { model, session, authStorage, notices } = await appleSession(dir, true);
		// Added after the session's own gates, so it runs after the cost cap's gate read the cap: the stream function's
		// read is the next one.
		let gateRuns = 0;
		const removeGate = session.agent.addBeforeModelCall(() => {
			gateRuns++;
			if (gateRuns !== 1) return undefined;
			if (window === "gate" && crossCap) session.costGate.record(2);
			if (window === "pause") agentPauseGate.pause();
			return undefined;
		});
		try {
			const parked = window === "pause" ? parkedOnPause() : undefined;
			const prompt = session.prompt("One short response").then(
				() => "completed",
				error => String(error),
			);
			if (parked) {
				expect(await Promise.race([parked, prompt])).toBe("parked");
				expect(started).toEqual([]);
				if (crossCap) session.costGate.record(2);
				agentPauseGate.resume();
			}
			await prompt;
			await session.waitForIdle();

			const replies = session.agent.state.messages.filter(message => message.role === "assistant") as Array<{
				heldByModelCallGuard?: true;
				model?: string;
				stopReason?: string;
			}>;
			const last = replies.at(-1);
			expect({
				started: started.length,
				stop: last?.stopReason,
				held: last?.heldByModelCallGuard === true,
				capNotices: notices.cap,
				replies: replies.map(reply => reply.model),
				model: session.model?.id,
			}).toEqual(
				crossCap
					? { started: 0, stop: "error", held: true, capNotices: 1, replies: [model.id], model: model.id }
					: { started: 1, stop: "stop", held: false, capNotices: 0, replies: [model.id], model: model.id },
			);
		} finally {
			removeGate();
			await session.dispose();
			authStorage.close();
		}
	},
);

it.each([
	["control: below the cap, the worker is asked once", false],
	["past the cap crossed while it waits at its own wire: refused, and the worker is asked for nothing", true],
] as const)(
	"tiny local inference, which reads the dispatch hold again at its own wire: %s",
	async (_label, crossCap) => {
		registerLocalInferenceApi();
		const model = getBundledModel("local", "lfm2.5-230m");
		if (!model) throw new Error("the bundled tiny model is missing");
		const chats: string[] = [];
		vi.spyOn(tinyModelClient, "chat").mockImplementation(async modelKey => {
			chats.push(modelKey);
			return "Tiny response";
		});
		const { gate, scope, reads, remove } = cappedScope();
		// The caller's own hold: pi-ai's chokepoint asks it first; tiny local inference asks it again at its own wire,
		// where it engages /pause, so the request waits there.
		let asked = 0;
		const callerHold: DispatchHold = () => {
			asked++;
			if (asked === 2) agentPauseGate.pause();
		};
		try {
			const parked = parkedOnPause();
			const sent = outcomeOf(
				runInModelCallScope(scope, () =>
					sendStream(
						model,
						{ messages: [{ role: "user", content: "One short response", timestamp: 1 }] },
						{ beforeDispatch: callerHold },
						noConversation("skill-description"),
					).result(),
				),
			);
			expect(await Promise.race([parked, sent])).toBe("parked");
			expect({ chats, asked }).toEqual({ chats: [], asked: 2 });
			if (crossCap) gate.record(2);
			reads.atWire = true;
			agentPauseGate.resume();

			const outcome = await sent;
			if (crossCap) {
				expect({ chats, ...outcome, readAtWire: reads.count > 0 }).toEqual({
					chats: [],
					stop: "error",
					held: true,
					readAtWire: true,
				});
			} else {
				expect({ chats, ...outcome }).toEqual({ chats: [model.id], stop: "stop", held: false });
			}
		} finally {
			remove();
			unregisterCustomApis(LOCAL_INFERENCE_SOURCE);
		}
	},
);

it.each([
	["control: below the cap, the steer goes out once", false, false],
	["control: a cooldown recorded while the steer waits out /pause holds its frame, with no cap notice", false, true],
	["past the cap crossed while a steer waits out /pause: held and reported once; the response goes on", true, false],
	["past the cap and a cooldown recorded in that wait: the cooldown's guard holds it, with no cap notice", true, true],
] as const)(
	"Codex live steering, whose frame step reads the model's guards after the hold: %s",
	async (_label, crossCap, cooldown) => {
		using dir = TempDir.createSync("@pi-cost-cap-after-wait-");
		const model = buildModel({
			api: STEER_API,
			provider: "openai-codex",
			id: "steer-row",
			name: "Steer row",
			baseUrl: "http://127.0.0.1:9/v1",
			input: ["text"],
			cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
			reasoning: false,
			contextWindow: 4096,
			maxTokens: 1024,
		});
		const authStorage = createInMemoryAuthStorage();
		authStorage.keys.setRuntime("openai-codex", "unused");
		const settings = Settings.isolated({ "session.maxCost": 1, "providers.cacheWarming": "off" });
		const modelRegistry = new ModelRegistry(authStorage, dir.join("models.yml"), { settings });
		const { session } = await createAgentSession({
			cwd: dir.path(),
			agentDir: dir.path(),
			sessionManager: SessionManager.inMemory(dir.path()),
			disableExtensionDiscovery: true,
			skills: [],
			contextFiles: [],
			promptTemplates: [],
			slashCommands: [],
			enableMCP: false,
			enableLsp: false,
			skipPythonPreflight: true,
			cacheWarming: false,
			toolNames: [],
			authStorage,
			modelRegistry,
			settings,
			model,
		});
		let capNotices = 0;
		session.subscribe(event => {
			if (event.type === "notice" && event.source === "cost-gate" && event.level === "error") capNotices++;
		});
		const claimSettled = Promise.withResolvers<"accepted" | "rejected">();
		// The response's own end: the test ends it, or an abort of its request signal does.
		const responseEnds = Promise.withResolvers<void>();
		const transportError = "Codex transport closed after the original request";
		let frames = 0;
		let converted = 0;
		let requestAborted = false;
		let submitted: boolean | undefined;
		let claimed = false;
		const source: LiveSteering = {
			wait: signal => (claimed && !signal.aborted ? untilAborted(signal) : Promise.resolve()),
			claim: async () => {
				claimed = true;
				// The caller's preparation of the input, which /pause can outlast: the frame then waits in the hold.
				agentPauseGate.pause();
				return {
					messages: [{ role: "user", content: "Steer", timestamp: 2 }],
					accept: () => claimSettled.resolve("accepted"),
					reject: () => claimSettled.resolve("rejected"),
				};
			},
		};
		const socket: CodexSteerSocket = {
			steer: async (_responseId, _input, onSent) => {
				frames++;
				onSent();
				return { accepted: true, id: "steer-1" };
			},
		};
		registerCustomApi(
			STEER_API,
			(activeModel, _context, options) => {
				const events = new AssistantMessageEventStream();
				// As the Codex provider does, one request signal serves the response's reader and the pump.
				options?.signal?.addEventListener(
					"abort",
					() => {
						requestAborted = true;
						responseEnds.resolve();
					},
					{ once: true },
				);
				const pump = new CodexSteerPump(
					source,
					socket,
					() => {
						converted++;
						return modelCallHoldReason(activeModel) === undefined ? [] : undefined;
					},
					{ hold: options?.beforeDispatch, signal: options?.signal, model: activeModel },
				);
				pump.start("response-1");
				void responseEnds.promise
					.then(async () => {
						submitted = (await pump.finish()).submitted;
						const reply = {
							...createAssistantMessage("partial reply"),
							provider: activeModel.provider,
							model: activeModel.id,
							stopReason: "error" as const,
							errorMessage: transportError,
						};
						events.push({ type: "error", reason: "error", error: reply });
					})
					.catch(error => events.fail(error));
				return events;
			},
			STEER_API,
			undefined,
			{ readsDispatchHoldAtWire: true },
		);
		try {
			const parked = parkedOnPause();
			const sent = runInModelCallScope(session.agent.modelCallScope, () =>
				sendStream(model, { messages: [] }, { apiKey: "unused" }, noConversation("skill-description")).result(),
			).then(
				reply => ({ held: reply.heldByModelCallGuard === true, error: reply.errorMessage }),
				(error: unknown) => ({
					held: AIError.isHeldModelCall(error),
					error: error instanceof Error ? error.message : String(error),
				}),
			);
			expect(await Promise.race([parked, sent])).toBe("parked");
			expect({ frames, converted }).toEqual({ frames: 0, converted: 1 });
			if (cooldown) {
				modelRegistry.suppressSelector(
					formatModelStringWithRouting(model),
					Date.now() + 120_000,
					"parallel call failed",
				);
			}
			if (crossCap) session.costGate.record(2);
			agentPauseGate.resume();
			const claim = await claimSettled.promise;
			responseEnds.resolve();
			const outcome = await sent;
			const steerOut = !crossCap && !cooldown;
			// The steer is held, not the request: the response keeps its signal and ends as its transport ends it.
			expect({ claim, frames, submitted, capNotices, requestAborted, ...outcome }).toEqual({
				claim: steerOut ? "accepted" : "rejected",
				frames: steerOut ? 1 : 0,
				submitted: steerOut,
				capNotices: crossCap && !cooldown ? 1 : 0,
				requestAborted: false,
				held: false,
				error: transportError,
			});
		} finally {
			agentPauseGate.resume();
			responseEnds.resolve();
			unregisterCustomApis(STEER_API);
			await session.dispose();
			authStorage.close();
		}
	},
);
