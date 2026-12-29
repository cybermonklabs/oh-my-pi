import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, setSystemTime, vi } from "bun:test";
import * as fs from "node:fs";
import * as path from "node:path";
import { type } from "@oh-my-pi/omptype";
import { Agent, type AgentTool } from "@oh-my-pi/pi-agent-core";
import * as compactionModule from "@oh-my-pi/pi-agent-core/compaction";
import { type AssistantMessage, type Context, Effort, type Model, streamSimple } from "@oh-my-pi/pi-ai";
import { unregisterCustomApis } from "@oh-my-pi/pi-ai/api-registry";
import * as envApiKey from "@oh-my-pi/pi-ai/env-api-key";
import { createMockModel, type MockModel, type MockResponse, registerMockApi } from "@oh-my-pi/pi-ai/providers/mock";
import { ModelRegistry } from "@oh-my-pi/pi-coding-agent/config/model-registry";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { sendSessionUserInput } from "@oh-my-pi/pi-coding-agent/extensibility/extensions/send-user-input-handler";
import { AgentSession } from "@oh-my-pi/pi-coding-agent/session/agent-session";
import { AuthStorage } from "@oh-my-pi/pi-coding-agent/session/auth-storage";
import { convertToLlm } from "@oh-my-pi/pi-coding-agent/session/messages";
import { modelCooldownHoldMessage } from "@oh-my-pi/pi-coding-agent/session/model-cooldown-guard";
import { ModelRouter } from "@oh-my-pi/pi-coding-agent/session/model-router";
import { SessionCommitPoint } from "@oh-my-pi/pi-coding-agent/session/selection/commit-point";
import type { PreparedRoute } from "@oh-my-pi/pi-coding-agent/session/selection/route-prepare";
import type { RouteReport, SelectionOutcome } from "@oh-my-pi/pi-coding-agent/session/selection/types";
import { SessionMaintenance } from "@oh-my-pi/pi-coding-agent/session/session-maintenance";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import { SessionTools } from "@oh-my-pi/pi-coding-agent/session/session-tools";
import { TempDir } from "@oh-my-pi/pi-utils";

/**
 * The route that serves a run is chosen once, before the run's first request (`Agent.setRouteHook`), and a
 * route other than the agent's model replaces the run's one copy of the messages with the history rebuilt for
 * it. The case: a session on openai/gpt-6.2-sol, chain -> anthropic/claude-opus-5-5, whose earlier history
 * OpenAI compacted remotely; Claude cannot read that compaction, and the history behind it does not fit
 * Claude. Synthetic providers only:
 * every request goes through pi-ai's real `streamSimple`, so the process's model-call guard sees it.
 */
const MOCK_API_SOURCE = "test/model-route-run-boundary";
const GPT = { provider: "openai", id: "gpt-6.2-sol" } as const;
const CLAUDE = { provider: "anthropic", id: "claude-opus-5-5" } as const;
/** Claude's window here: the history behind the remote compaction is several times larger. */
const CLAUDE_WINDOW = 64_000;
// OpenAI's Sol route as the machines declare it, and the bundled Claude with a small window.
const MODELS_YML = `providers:
  openai:
    baseUrl: https://api.openai.com/v1
    api: openai-responses
    apiKey: openai-test-key
    models:
      - {id: ${GPT.id}, name: GPT-6.2 Sol, reasoning: true, input: [text, image], contextWindow: 922000, maxTokens: 128000, cost: {input: 2, output: 10, cacheRead: 0.1, cacheWrite: 2.5}}
  anthropic:
    modelOverrides:
      ${CLAUDE.id}:
        contextWindow: ${CLAUDE_WINDOW}
`;
const REMOTE_TURNS = 300;
const FACT = "COMPACTED-FACT";
const PLACEHOLDER = "Remote compaction preserved provider-native history for this session.";
const NATIVE_STATE = "opaque-native-state";
const PROMPT = "Go on with the proof";

/** `turns` turns of `gpt` behind an OpenAI remote compaction, then one kept exchange. */
function seedRemoteCompaction(sessionManager: SessionManager, gpt: Model, turns = REMOTE_TURNS): void {
	const filler = "the quick brown fox jumps over the lazy dog. ".repeat(20);
	const reply = (text: string, input: number): AssistantMessage => ({
		role: "assistant",
		content: [{ type: "text", text }],
		api: gpt.api,
		provider: gpt.provider,
		model: gpt.id,
		stopReason: "stop",
		usage: {
			input,
			output: 0,
			cacheRead: 0,
			cacheWrite: 0,
			totalTokens: input,
			cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
		},
		timestamp: Date.now(),
	});
	let lastId = "";
	for (let i = 0; i < turns; i++) {
		sessionManager.appendMessage({ role: "user", content: `${FACT} ${i}: ${filler}`, timestamp: Date.now() });
		lastId = sessionManager.appendMessage(reply(`reply ${i}: ${filler}`, 1_000 + i * 400));
	}
	const compactionItem = { type: "compaction", encrypted_content: NATIVE_STATE };
	sessionManager.appendCompaction(PLACEHOLDER, "Remote compaction", lastId, turns * 400, {
		method: "remote",
		preserveData: {
			openaiRemoteCompaction: {
				provider: gpt.provider,
				replacementHistory: [
					{ type: "message", role: "user", content: [{ type: "input_text", text: "retained request" }] },
					compactionItem,
				],
				compactionItem,
			},
		},
	});
	sessionManager.appendMessage({ role: "user", content: "After compaction.", timestamp: Date.now() });
	sessionManager.appendMessage(reply("Post-compaction reply.", 2_000));
}

const requestText = (context: Context): string => JSON.stringify(context.messages);
const countFacts = (text: string): number => text.match(new RegExp(`${FACT} \\d+`, "g"))?.length ?? 0;
/** A rough token count of a request: 4 characters a token, which overcounts English prose. */
const roughTokens = (context: Context): number => Math.ceil(JSON.stringify(context).length / 4);

type Request = { route: string; family: Model["identity"]["class"]; context: Context; run: number };

describe("the route that serves a run, chosen at the run boundary", () => {
	let tempDir: TempDir;
	let authStorage: AuthStorage;
	let modelRegistry: ModelRegistry;
	let session: AgentSession | undefined;

	beforeAll(async () => {
		registerMockApi(MOCK_API_SOURCE);
		tempDir = TempDir.createSync("@pi-route-run-boundary-");
		fs.writeFileSync(path.join(tempDir.path(), "models.yml"), MODELS_YML);
		authStorage = await AuthStorage.create(path.join(tempDir.path(), "testauth.db"));
		modelRegistry = new ModelRegistry(authStorage, path.join(tempDir.path(), "models.yml"));
	});

	beforeEach(() => {
		vi.spyOn(envApiKey, "getEnvApiKey").mockReturnValue(undefined);
		authStorage.keys.setRuntime("anthropic", "anthropic-test-key");
		authStorage.keys.setRuntime("openai", "openai-test-key");
		modelRegistry.clearSuppressedSelectors();
	});

	afterEach(async () => {
		setSystemTime();
		await session?.dispose();
		session = undefined;
		vi.restoreAllMocks();
	});

	afterAll(() => {
		authStorage.close();
		tempDir.removeSync();
		unregisterCustomApis(MOCK_API_SOURCE);
	});

	function models(): { gpt: Model; claude: Model } {
		const gpt = modelRegistry.find(GPT.provider, GPT.id);
		const claude = modelRegistry.find(CLAUDE.provider, CLAUDE.id);
		if (!gpt || !claude) {
			const error = modelRegistry.getError();
			throw new Error(
				`Expected both routes in the registry: gpt ${!!gpt}, claude ${!!claude}. ${error ? String(error) : ""}`,
			);
		}
		expect(gpt.identity.class).toBe("openai");
		expect(claude.identity.class).toBe("anthropic");
		expect(claude.contextWindow).toBe(CLAUDE_WINDOW);
		return { gpt, claude };
	}

	/** The compaction's summaries, which call the provider directly: each records the model it ran on. */
	function stubSummaries(): Model[] {
		const summarizers: Model[] = [];
		vi.spyOn(compactionModule, "compact").mockImplementation(async (preparation, model) => {
			summarizers.push(model);
			return {
				summary: `SUMMARY by ${model.provider}`,
				firstKeptEntryId: preparation.firstKeptEntryId,
				tokensBefore: preparation.tokensBefore,
			};
		});
		return summarizers;
	}

	/**
	 * A session on `gpt` with the chain gpt -> claude over a remotely compacted history; `answer` answers each
	 * request that got past the model-call guard, and `requests` records it with the run it belongs to. With
	 * `requestClaude`, the session asks for Claude, with the chain claude -> gpt, over the same history.
	 */
	function startSession(options: {
		autoCompaction: boolean;
		answer: (model: Model, attempt: number) => MockResponse;
		tools?: AgentTool[];
		sessionManager?: SessionManager;
		requestClaude?: boolean;
		/** The chain entry the requested model falls back to; `provider/id` by default, so the entry names no effort. */
		fallbackEntry?: string;
	}): { live: AgentSession; requests: Request[] } {
		const { gpt, claude } = models();
		const [requested, fallback] = options.requestClaude ? [claude, gpt] : [gpt, claude];
		const requests: Request[] = [];
		const attempts = new Map<string, number>();
		const mocks = new Map<string, MockModel>();
		let run = 0;
		const mockFor = (model: Model): MockModel => {
			const route = `${model.provider}/${model.id}`;
			let mock = mocks.get(route);
			if (!mock) {
				mock = createMockModel({
					provider: model.provider,
					id: model.id,
					handler: context => {
						requests.push({ route, family: model.identity.class, context, run });
						const attempt = (attempts.get(route) ?? 0) + 1;
						attempts.set(route, attempt);
						return options.answer(model, attempt);
					},
				});
				expect(mock.identity.class).toBe(model.identity.class);
				mocks.set(route, mock);
			}
			return mock;
		};
		const sessionManager = options.sessionManager ?? SessionManager.inMemory();
		if (!options.sessionManager) seedRemoteCompaction(sessionManager, gpt);
		const agent = new Agent({
			getApiKey: model => `${model.provider}-test-key`,
			initialState: {
				model: requested,
				systemPrompt: ["Test"],
				tools: options.tools ?? [],
				// What a resume builds: the context the session's model reads.
				messages: sessionManager.buildSessionContext().messages,
			},
			convertToLlm,
			streamFn: (model, context, streamOptions) => streamSimple(mockFor(model), context, streamOptions),
		});
		agent.subscribe(event => {
			if (event.type === "agent_start") run++;
		});
		const settings = Settings.isolated({
			"compaction.enabled": options.autoCompaction,
			"compaction.methodOrder": ["soft"],
			"retry.baseDelayMs": 1,
			"retry.maxRetries": 3,
			"retry.modelFallback": true,
			"retry.fallbackChains": {
				[`${requested.provider}/${requested.id}`]: [options.fallbackEntry ?? `${fallback.provider}/${fallback.id}`],
			},
		});
		settings.setModelRole("default", `${requested.provider}/${requested.id}`);
		const live = new AgentSession({
			agent,
			sessionManager,
			settings,
			modelRegistry,
			sideStreamFn: (model, context, streamOptions) => streamSimple(mockFor(model), context, streamOptions),
		});
		session = live;
		return { live, requests };
	}

	/** The history behind the remote compaction, as Claude would be sent it without compacting: too large for it. */
	function expectHistoryTooLargeForClaude(live: AgentSession, claude: Model): void {
		const behind = live.buildDisplaySessionContext(claude).messages;
		expect(countFacts(JSON.stringify(behind))).toBe(REMOTE_TURNS);
		expect(Math.ceil(JSON.stringify(behind).length / 4)).toBeGreaterThan(2 * CLAUDE_WINDOW);
	}

	/** A request Claude reads and that fits it: no OpenAI compaction item, no history behind it, under its window. */
	function expectReadableFittingClaudeRequest(request: Request | undefined): void {
		expect(request?.route).toBe(`${CLAUDE.provider}/${CLAUDE.id}`);
		const sent = requestText(request!.context);
		expect(sent).toContain(PROMPT);
		expect(sent).not.toContain(NATIVE_STATE);
		expect(sent).not.toContain(PLACEHOLDER);
		expect(countFacts(sent)).toBeLessThan(REMOTE_TURNS / 4);
		expect(roughTokens(request!.context)).toBeLessThan(CLAUDE_WINDOW * 0.75);
	}

	// The run-boundary routing a walk takes: the model-cooldown guard holds GPT's call (another session cooled its route
	// while the call was out), so the held reply is dropped and the turn goes on on Claude in a new run.
	it.each([
		["with automatic compaction on", true],
		["with automatic compaction off", false],
	])("a held call goes on on Claude in the same session, %s", async (_label, autoCompaction) => {
		const { gpt, claude } = models();
		const gptRoute = `${gpt.provider}/${gpt.id}`;
		const claudeRoute = `${claude.provider}/${claude.id}`;
		const summarizers = stubSummaries();
		const executed: string[] = [];
		const note: AgentTool = {
			name: "note",
			label: "Note",
			description: "Records a note",
			parameters: type({}),
			execute: async id => {
				executed.push(id);
				return { content: [{ type: "text", text: "noted" }] };
			},
		};
		const { live, requests } = startSession({
			autoCompaction,
			tools: [note],
			answer: (model, attempt) => {
				if (model.identity.class === "openai") {
					if (attempt !== 1) return { content: ["answered by GPT"] };
					const untilMs = Date.now() + 60 * 60 * 1000;
					modelRegistry.suppressSelector(gptRoute, untilMs, "error: 503 Service Unavailable");
					return {
						stopReason: "error",
						errorMessage: modelCooldownHoldMessage(gptRoute, untilMs, "error: 503 Service Unavailable"),
					};
				}
				// Claude's first answer of a run calls a tool, so that run makes a second request.
				return attempt % 2 === 1
					? { content: [{ type: "toolCall", name: "note", arguments: {} }] }
					: { content: ["answered by Claude"] };
			},
		});
		expectHistoryTooLargeForClaude(live, claude);

		await live.prompt(PROMPT);
		await live.waitForIdle();

		// The first request went to GPT on its own compaction, and was held.
		expect(requests[0]?.route).toBe(gptRoute);
		expect(countFacts(requestText(requests[0]!.context))).toBe(0);
		// The next request went to Claude, in the same session, in a new run, on a context Claude reads and that fits.
		expect(requests.slice(1).map(request => request.route)).toEqual([claudeRoute, claudeRoute]);
		expect(requests[1]!.run).toBeGreaterThan(requests[0]!.run);
		expectReadableFittingClaudeRequest(requests[1]);
		// The serving route stayed Claude for the whole run: its tool call ran and the run's next request went to Claude.
		expect(executed).toHaveLength(1);
		expect(requests[2]!.run).toBe(requests[1]!.run);
		// No part of the held reply is left in the context, the stored branch or a request.
		for (const request of requests.slice(1))
			expect(requestText(request.context)).not.toContain("The route is cooling");
		expect(JSON.stringify(live.messages)).not.toContain("The route is cooling");
		expect(live.messages.findLast(message => message.role === "assistant")?.stopReason).toBe("stop");
		// The compaction for Claude ran on Claude and sent nothing to OpenAI.
		expect(summarizers.length).toBeGreaterThan(0);
		expect(summarizers.filter(model => model.identity.class !== "anthropic")).toEqual([]);
		const compaction = live.sessionManager.getBranch().findLast(entry => entry.type === "compaction");
		expect(compaction?.type === "compaction" && compaction.method).toBe("soft");
		expect(live.requestedModel?.id).toBe(gpt.id);
		expect(live.model?.id).toBe(claude.id);
	});

	it("a remotely compacted session resumed with Claude as its serving route sends Claude a context it reads and that fits it", async () => {
		const { gpt, claude } = models();
		const summarizers = stubSummaries();
		const stored = SessionManager.inMemory();
		seedRemoteCompaction(stored, gpt);
		// The resumed session asks for GPT, whose route is cooling: its first run serves on Claude.
		modelRegistry.suppressSelector(`${gpt.provider}/${gpt.id}`, Date.now() + 60 * 60 * 1000);
		const { live, requests } = startSession({
			autoCompaction: false,
			sessionManager: stored,
			answer: () => ({ content: ["answered"] }),
		});
		expect(live.model?.id).toBe(gpt.id);
		expectHistoryTooLargeForClaude(live, claude);

		await live.prompt(PROMPT);
		await live.waitForIdle();

		expect(requests.map(request => request.route)).toEqual([`${claude.provider}/${claude.id}`]);
		expectReadableFittingClaudeRequest(requests[0]);
		expect(summarizers.filter(model => model.identity.class !== "anthropic")).toEqual([]);
		expect(live.requestedModel?.id).toBe(gpt.id);
	});

	/**
	 * c-boundary (4): a session that asks for Claude serves on GPT while Claude cools, on GPT's remotely
	 * compacted history; GPT's first tool call moves the clock to before Claude's cooldown ends, the second past it.
	 */
	function startReturnSession(autoCompaction: boolean): {
		live: AgentSession;
		requests: Request[];
		executed: string[];
		stops: Array<string | undefined>;
	} {
		const { claude } = models();
		const start = Date.now();
		setSystemTime(new Date(start));
		const until = start + 10 * 60_000;
		modelRegistry.suppressSelector(`${claude.provider}/${claude.id}`, until);
		const executed: string[] = [];
		const note: AgentTool = {
			name: "note",
			label: "Note",
			description: "Records a note",
			parameters: type({}),
			execute: async id => {
				executed.push(id);
				setSystemTime(new Date(executed.length === 1 ? start + 5 * 60_000 : until + 60_000));
				return { content: [{ type: "text", text: "noted" }] };
			},
		};
		const { live, requests } = startSession({
			autoCompaction,
			requestClaude: true,
			tools: [note],
			answer: (model, attempt) =>
				model.identity.class === "openai"
					? attempt <= 2
						? { content: [{ type: "toolCall", name: "note", arguments: {} }] }
						: { content: ["answered by GPT"] }
					: { content: ["answered by Claude"] },
		});
		const stops: Array<string | undefined> = [];
		live.subscribe(event => {
			if (event.type === "agent_end") stops.push(event.stop?.code);
		});
		return { live, requests, executed, stops };
	}

	it.each([
		["with automatic compaction on", true],
		["with automatic compaction off", false],
	])(
		"c-boundary (4): a remotely compacted fallback history goes back to Claude at the turn after Claude's cooldown ends, in one prompt, on a context Claude reads and that fits it, %s",
		async (_label, autoCompaction) => {
			const { gpt, claude } = models();
			const summarizers = stubSummaries();
			const { live, requests, executed } = startReturnSession(autoCompaction);
			expectHistoryTooLargeForClaude(live, claude);

			await live.prompt(PROMPT);
			await live.waitForIdle();

			const gptRoute = `${gpt.provider}/${gpt.id}`;
			const claudeRoute = `${claude.provider}/${claude.id}`;
			expect(requests.map(request => request.route)).toEqual([gptRoute, gptRoute, claudeRoute]);
			expect(requests[1]!.run).toBe(requests[0]!.run);
			expect(requests[2]!.run).toBe(requests[1]!.run + 1);
			expect(executed).toHaveLength(2);
			expectReadableFittingClaudeRequest(requests[2]);
			expect(summarizers.length).toBeGreaterThan(0);
			expect(summarizers.filter(model => model.identity.class !== "anthropic")).toEqual([]);
			expect(live.requestedModel?.id).toBe(claude.id);
			expect(live.model?.id).toBe(claude.id);
		},
	);

	it.each([
		{ label: "without fallback, compaction on", fallback: false, autoCompaction: true },
		{ label: "without fallback, compaction off", fallback: false, autoCompaction: false },
		{ label: "after fallback, compaction on", fallback: true, autoCompaction: true },
		{ label: "after fallback, compaction off", fallback: true, autoCompaction: false },
	])("a typed model switch fits the selected route's history: $label", async ({ fallback, autoCompaction }) => {
		const { gpt, claude } = models();
		const summarizers = stubSummaries();
		const start = Date.now();
		const until = start + 10 * 60_000;
		if (fallback) modelRegistry.suppressSelector(`${claude.provider}/${claude.id}`, until);
		const executed: string[] = [];
		const note: AgentTool = {
			name: "note",
			label: "Note",
			description: "Records a note",
			parameters: type({}),
			execute: async id => {
				executed.push(id);
				setSystemTime(new Date(until + 60_000));
				const result = await sendSessionUserInput(live, `/model ${claude.provider}/${claude.id}`, {
					origin: "outside",
					tag: "switch-model",
					deliverAs: "steer",
				});
				expect(result.handled).toBe("command");
				return { content: [{ type: "text", text: "noted" }] };
			},
		};
		const { live, requests } = startSession({
			autoCompaction,
			requestClaude: fallback,
			tools: [note],
			answer: (model, attempt) =>
				model.identity.class === "openai" && attempt === 1
					? { content: [{ type: "toolCall", name: "note", arguments: {} }] }
					: { content: ["done"] },
		});
		expectHistoryTooLargeForClaude(live, claude);
		await live.prompt(PROMPT);
		await live.waitForIdle();

		expect(requests.map(request => request.route)).toEqual([
			`${gpt.provider}/${gpt.id}`,
			`${claude.provider}/${claude.id}`,
		]);
		expect(requests.map(request => request.run)).toEqual([1, 2]);
		expect(executed).toHaveLength(1);
		expectReadableFittingClaudeRequest(requests[1]);
		expect(summarizers.length).toBeGreaterThan(0);
		expect(summarizers.every(model => model.identity.class === "anthropic")).toBe(true);
	});

	it("fits a second selection made at the old run's end before the continuation chooses", async () => {
		const { claude } = models();
		stubSummaries();
		const note: AgentTool = {
			name: "note",
			label: "Note",
			description: "Records a note",
			parameters: type({}),
			execute: async () => {
				await live.setModel(claude);
				return { content: [{ type: "text", text: "noted" }] };
			},
		};
		const { live, requests } = startSession({
			autoCompaction: false,
			tools: [note],
			answer: (model, attempt) =>
				model.identity.class === "openai" && attempt === 1
					? { content: [{ type: "toolCall", name: "note", arguments: {} }] }
					: { content: ["done"] },
		});
		let selection: Promise<unknown> | undefined;
		live.agent.subscribe(event => {
			if (event.type === "agent_end" && !selection) selection = live.setModel(claude);
		});
		await live.prompt(PROMPT);
		await live.waitForIdle();
		await selection;
		expect(requests).toHaveLength(2);
		expectReadableFittingClaudeRequest(requests[1]);
	});

	it("does not strand a selection when its handoff is interrupted before the next run", async () => {
		const { gpt, claude } = models();
		const note: AgentTool = {
			name: "note",
			label: "Note",
			description: "Records a note",
			parameters: type({}),
			execute: async () => {
				await live.setModel(claude);
				return { content: [{ type: "text", text: "noted" }] };
			},
		};
		const { live, requests } = startSession({
			autoCompaction: false,
			tools: [note],
			answer: (model, attempt) =>
				model.identity.class === "openai" && attempt === 1
					? { content: [{ type: "toolCall", name: "note", arguments: {} }] }
					: { content: ["done"] },
		});
		let interrupted: Promise<void> | undefined;
		live.agent.subscribe(event => {
			if (event.type === "agent_end" && !interrupted) interrupted = live.abort();
		});
		await live.prompt(PROMPT);
		await interrupted;
		await live.waitForIdle();
		expect(requests.map(request => request.route)).toEqual([`${gpt.provider}/${gpt.id}`]);
		expect(live.requestedModel?.id).toBe(claude.id);
		await live.setModel(claude);
		expect(live.model?.id).toBe(claude.id);
	});

	it("a typed switch whose history cannot be fitted stops with context_overflow before sending to the selected model", async () => {
		const { gpt, claude } = models();
		vi.spyOn(compactionModule, "compact").mockImplementation(async preparation => ({
			summary: "too large ".repeat(CLAUDE_WINDOW * 2),
			firstKeptEntryId: preparation.firstKeptEntryId,
			tokensBefore: preparation.tokensBefore,
		}));
		const note: AgentTool = {
			name: "note",
			label: "Note",
			description: "Records a note",
			parameters: type({}),
			execute: async () => {
				await sendSessionUserInput(live, `/model ${claude.provider}/${claude.id}`, {
					origin: "outside",
					tag: "switch-model",
					deliverAs: "steer",
				});
				return { content: [{ type: "text", text: "noted" }] };
			},
		};
		const { live, requests } = startSession({
			autoCompaction: false,
			tools: [note],
			answer: (_model, attempt) =>
				attempt === 1 ? { content: [{ type: "toolCall", name: "note", arguments: {} }] } : { content: ["done"] },
		});
		const stops: Array<string | undefined> = [];
		live.subscribe(event => {
			if (event.type === "agent_end") stops.push(event.stop?.code);
		});
		await live.prompt(PROMPT);
		await live.waitForIdle();
		expect(requests.map(request => request.route)).toEqual([`${gpt.provider}/${gpt.id}`]);
		expect(stops).toContain("context_overflow");
		expect(live.requestedModel?.id).toBe(claude.id);
	});

	it("c-boundary (4): a fallback history that no compaction fits to Claude ends the returned run with context_overflow, and Claude is sent nothing", async () => {
		const { gpt, claude } = models();
		// Every summary is larger than Claude's window.
		vi.spyOn(compactionModule, "compact").mockImplementation(async preparation => ({
			summary: "too large ".repeat(CLAUDE_WINDOW * 2),
			firstKeptEntryId: preparation.firstKeptEntryId,
			tokensBefore: preparation.tokensBefore,
		}));
		const { live, requests, stops } = startReturnSession(false);

		await live.prompt(PROMPT);
		await live.waitForIdle();

		const gptRoute = `${gpt.provider}/${gpt.id}`;
		expect(requests.map(request => request.route)).toEqual([gptRoute, gptRoute]);
		expect(stops).toContain("context_overflow");
		expect(live.requestedModel?.id).toBe(claude.id);
	});

	/** The route reports the session settles, as `<generation> <kind> [route] [kept]`, and `run` as each run starts. */
	function traceReports(live: AgentSession): string[] {
		const trace: string[] = [];
		live.subscribe(event => {
			if (event.type === "agent_start") trace.push("run");
			if (event.type === "route_report") trace.push(`${event.generation} ${describeReport(event.report)}`);
		});
		return trace;
	}

	function describeReport(report: RouteReport | "pending"): string {
		if (report === "pending") return "pending";
		switch (report.kind) {
			case "installed":
				return `installed ${report.route.id}${report.kept ? " kept" : ""}`;
			case "refused":
				return `refused ${report.stop.code}`;
			case "failed":
				return `failed ${report.cause instanceof Error ? report.cause.message : String(report.cause)}`;
			default:
				return report.kind;
		}
	}

	/** The outcome of each selection the session commits from here (`SessionCommitPoint.select`), in order. */
	function recordSelections(): SelectionOutcome[] {
		const outcomes: SelectionOutcome[] = [];
		const select = SessionCommitPoint.prototype.select;
		vi.spyOn(SessionCommitPoint.prototype, "select").mockImplementation(
			async function (this: SessionCommitPoint, intent) {
				const outcome = await select.call(this, intent);
				outcomes.push(outcome);
				return outcome;
			},
		);
		return outcomes;
	}

	/** The newest selection that committed while a run was in flight: its generation and the route report it awaits. */
	function deferredReport(outcomes: readonly SelectionOutcome[]): {
		generation: number;
		installed: Promise<RouteReport>;
	} {
		for (const outcome of outcomes.toReversed()) {
			if (outcome.kind === "committed" && "deferred" in outcome.route) {
				return { generation: outcome.generation, installed: outcome.route.installed };
			}
		}
		throw new Error("No selection committed while a run was in flight");
	}

	/** `promise`'s value, or `"pending"` when it has not settled within `ms`. */
	function within<T>(promise: Promise<T>, ms = 2_000): Promise<T | "pending"> {
		return Promise.race([promise, Bun.sleep(ms).then(() => "pending" as const)]);
	}

	/** A tool whose call makes the selection `select` makes, while its run is in flight. */
	function selectingTool(select: () => Promise<unknown>): AgentTool {
		return {
			name: "note",
			label: "Note",
			description: "Records a note",
			parameters: type({}),
			execute: async () => {
				await select();
				return { content: [{ type: "text", text: "noted" }] };
			},
		};
	}

	/** GPT's first answer calls the tool; every other answer ends its run. */
	const toolThenDone = (model: Model, attempt: number): MockResponse =>
		model.identity.class === "openai" && attempt === 1
			? { content: [{ type: "toolCall", name: "note", arguments: {} }] }
			: { content: ["done"] };

	const routeOf = (model: Model): string => `${model.provider}/${model.id}`;

	/**
	 * A fault switch for the route preparation of the session's second run alone: `armed()` holds from the start of that
	 * run's route hook preparation until it settles, and at no other time (not in the first run's hand-off check, not
	 * after the preparation, so the session's steps after a failed run read as they would). It wraps the hook the
	 * session registers: call it before `startSession`.
	 */
	function armSecondRoutePreparation(): () => boolean {
		let prepares = 0;
		let armed = false;
		const register = Agent.prototype.setSessionRouteHook;
		vi.spyOn(Agent.prototype, "setSessionRouteHook").mockImplementation(function (
			this: Agent,
			...[hook]: Parameters<Agent["setSessionRouteHook"]>
		) {
			register.call(
				this,
				hook && {
					prepare: async request => {
						armed = ++prepares === 2;
						try {
							return await hook.prepare(request);
						} finally {
							armed = false;
						}
					},
					commit: (prepared, request) => hook.commit(prepared, request),
				},
			);
		});
		return () => armed;
	}

	/** Every route the session's run hook prepared ({@link PreparedRoute}), in order. Call it before `startSession`. */
	function recordPreparedRoutes(): PreparedRoute[] {
		const tokens: PreparedRoute[] = [];
		const register = Agent.prototype.setSessionRouteHook;
		vi.spyOn(Agent.prototype, "setSessionRouteHook").mockImplementation(function (
			this: Agent,
			...[hook]: Parameters<Agent["setSessionRouteHook"]>
		) {
			register.call(
				this,
				hook && {
					prepare: async request => {
						const prepared = await hook.prepare(request);
						if ("kind" in prepared) tokens.push(prepared.token as PreparedRoute);
						return prepared;
					},
					commit: (prepared, request) => hook.commit(prepared, request),
				},
			);
		});
		return tokens;
	}

	/** What a reader of the agent sees of a route: its model, its effort, and the context it holds. */
	function routeView(model: Model | undefined, effort: unknown, messages: readonly unknown[]) {
		const text = JSON.stringify(messages);
		return {
			route: model?.id,
			effort,
			messages: messages.length,
			last: JSON.stringify(messages.at(-1)),
			native: text.includes(NATIVE_STATE),
			facts: countFacts(text),
		};
	}

	/**
	 * `read()` as it stands when the session's second run ends: the run whose route attempt a fault ended, before the
	 * automatic retry of its error starts another.
	 */
	function atFailedAttemptEnd<T>(live: AgentSession, read: () => T): () => T | undefined {
		let ends = 0;
		let value: T | undefined;
		live.agent.subscribe(event => {
			if (event.type === "agent_end" && ++ends === 2) value = read();
		});
		return () => value;
	}

	/** The route serving, the requests sent so far, and how the agent's last message ended. */
	function runEnd(live: AgentSession, requests: readonly Request[]) {
		const last = live.agent.state.messages.at(-1);
		return {
			route: live.agent.state.model?.id,
			sent: requests.map(request => request.route),
			last: last?.role === "assistant" ? `${last.stopReason}: ${last.errorMessage ?? ""}` : last?.role,
		};
	}

	/** Cools GPT for an hour: its runs serve on Claude. */
	function coolGpt(gpt: Model): void {
		modelRegistry.suppressSelector(routeOf(gpt), Date.now() + 60 * 60 * 1000);
	}

	it("Row 9: an idle preflight install settles the selection's route report before the run hook; the report settles once", async () => {
		const { gpt, claude } = models();
		const outcomes = recordSelections();
		let selection: Promise<unknown> | undefined;
		const { live, requests } = startSession({
			autoCompaction: false,
			sessionManager: SessionManager.inMemory(),
			answer: (model, attempt) => {
				// Chosen while the run's request is out: the run keeps its route, and the next prompt serves the choice.
				if (model.identity.class === "openai" && attempt === 1) selection = live.setModel(claude);
				return { content: ["done"] };
			},
		});
		const trace = traceReports(live);
		await live.prompt(PROMPT);
		await live.waitForIdle();
		await selection;
		expect(live.model?.id).toBe(gpt.id);
		const { generation, installed } = deferredReport(outcomes);

		await live.prompt("Go on");
		await live.waitForIdle();

		expect(describeReport(await within(installed))).toBe(`installed ${claude.id}`);
		// Settled by the preflight before the second run started, and by nothing after it.
		expect(trace.filter(line => line === "run" || line.startsWith(`${generation} `))).toEqual([
			"run",
			`${generation} installed ${claude.id}`,
			"run",
		]);
		expect(requests.map(request => request.route)).toEqual([routeOf(gpt), routeOf(claude)]);
	});

	it("Row 9: a selection deferred to the next prompt whose route that prompt keeps settles installed, kept", async () => {
		const { gpt } = models();
		const outcomes = recordSelections();
		let selection: Promise<unknown> | undefined;
		const { live } = startSession({
			autoCompaction: false,
			sessionManager: SessionManager.inMemory(),
			answer: (model, attempt) => {
				if (model.identity.class === "openai" && attempt === 1) selection = live.setModel(gpt);
				return { content: ["done"] };
			},
		});
		const trace = traceReports(live);
		await live.prompt(PROMPT);
		await live.waitForIdle();
		await selection;
		const { generation, installed } = deferredReport(outcomes);

		await live.prompt("Go on");
		await live.waitForIdle();

		expect(describeReport(await within(installed))).toBe(`installed ${gpt.id} kept`);
		expect(trace.filter(line => line.startsWith(`${generation} `))).toEqual([
			`${generation} installed ${gpt.id} kept`,
		]);
	});

	it("Row 10: a fault in the run hook's route preparation after a deferred selection leaves route, context and report together", async () => {
		const { gpt, claude } = models();
		const outcomes = recordSelections();
		const armed = armSecondRoutePreparation();
		let selected = false;
		// A short history behind GPT's remote compaction: the context GPT serves holds its native state, and the one
		// Claude reads (all of that history, which fits it) does not.
		const sessionManager = SessionManager.inMemory();
		seedRemoteCompaction(sessionManager, gpt, 3);
		const { live, requests } = startSession({
			autoCompaction: false,
			sessionManager,
			tools: [
				selectingTool(async () => {
					await live.setModel(claude);
					selected = true;
				}),
			],
			answer: toolThenDone,
		});
		// The run that goes on on Claude (the second) builds Claude's context in its route preparation, and that build
		// fails.
		const build = live.sessionManager.buildSessionContext.bind(live.sessionManager);
		vi.spyOn(live.sessionManager, "buildSessionContext").mockImplementation((...args) => {
			if (armed() && args[0]?.model?.id === claude.id) throw new Error("context build fault");
			return build(...args);
		});
		// The route each `model_changed` after the selection's own commit announces (the selection's announces the
		// requested model, with GPT serving).
		const announced: Array<string | undefined> = [];
		live.subscribe(event => {
			if (event.type === "model_changed" && selected) announced.push(live.agent.state.model?.id);
		});
		const failedEnd = atFailedAttemptEnd(live, () => ({
			...runEnd(live, requests),
			context: routeView(live.agent.state.model, live.agent.state.thinkingLevel, live.agent.state.messages),
			announced: [...announced],
		}));
		await live.prompt(PROMPT);
		await live.waitForIdle();

		expect(selected).toBe(true);
		const { installed } = deferredReport(outcomes);
		expect(describeReport(await within(installed))).toBe("failed context build fault");
		// When the run whose attempt failed ends, nothing of Claude was installed, announced or sent: the route serving
		// and the context it holds stay GPT's, with its native compaction state, and the run ends in its assistant error
		// (design section 3b, step 5).
		expect(failedEnd()).toEqual({
			route: gpt.id,
			sent: [routeOf(gpt)],
			last: expect.stringMatching(/^error: .*context build fault/),
			context: expect.objectContaining({ route: gpt.id, native: true, facts: 0 }),
			announced: [],
		});
		// Then, as before the commit point, the automatic retry of that error runs again, and its own attempt installs,
		// announces and serves the requested model.
		expect(announced).toEqual([claude.id]);
		expect(requests.map(request => `${request.route}@${request.run}`)).toEqual([
			`${routeOf(gpt)}@1`,
			`${routeOf(claude)}@3`,
		]);
	});

	it("Row 10: a fallback hop's model_changed subscriber sees the hop's route, effort and context together", async () => {
		const { gpt, claude } = models();
		coolGpt(gpt);
		// A short history behind GPT's remote compaction: Claude reads all of it and it fits, so the hop compacts nothing,
		// and the context prepared for Claude is not the one GPT serves (GPT's holds its native compaction state).
		const sessionManager = SessionManager.inMemory();
		seedRemoteCompaction(sessionManager, gpt, 3);
		const prepared = recordPreparedRoutes();
		const { live, requests } = startSession({
			autoCompaction: false,
			sessionManager,
			answer: () => ({ content: ["answered"] }),
		});
		const seen: Array<ReturnType<typeof routeView>> = [];
		const hops: Array<{ from: string; to: string }> = [];
		live.subscribe(event => {
			if (event.type === "model_changed") {
				const { model, thinkingLevel, messages } = live.agent.state;
				seen.push(routeView(model, thinkingLevel, messages));
			} else if (event.type === "retry_fallback_applied") {
				hops.push({ from: event.from, to: event.to });
			}
		});
		await live.prompt(PROMPT);
		await live.waitForIdle();

		expect(requests.map(request => request.route)).toEqual([routeOf(claude)]);
		// One announcement of the hop, read with Claude's route, effort and context installed: the history behind GPT's
		// compaction, not GPT's native state.
		expect(seen.filter(entry => entry.route === claude.id)).toEqual([
			expect.objectContaining({ route: claude.id, effort: live.agent.state.thinkingLevel, native: false, facts: 3 }),
		]);
		// The hop is announced from the route the run left, to Claude.
		expect(hops.map(hop => [hop.from.includes(gpt.id), hop.to.includes(claude.id)])).toEqual([[true, true]]);
		// What that announcement read is exactly what the hop prepared: its route, its effort and its context.
		const hop = prepared.find(token => !token.kept);
		if (!hop?.context) throw new Error("The run's hook prepared no hop");
		expect(seen.filter(entry => entry.route === claude.id)).toEqual([
			routeView(hop.route.resolved, hop.effort.level, hop.context.messages),
		]);
	});

	it("Row 11: a kept route with another prepared effort sends at that effort and settles installed, kept", async () => {
		const { gpt } = models();
		const outcomes = recordSelections();
		let selection: Promise<unknown> | undefined;
		const efforts: unknown[] = [];
		const { live } = startSession({
			autoCompaction: false,
			sessionManager: SessionManager.inMemory(),
			answer: (model, attempt) => {
				efforts.push(live.agent.state.thinkingLevel);
				if (model.identity.class === "openai" && attempt === 1) selection = live.setModel(gpt);
				return { content: ["done"] };
			},
		});
		await live.prompt(PROMPT);
		await live.waitForIdle();
		await selection;
		const { installed } = deferredReport(outcomes);
		// The agent now runs at another effort than the one the session's level gives GPT.
		const prepared = efforts[0];
		live.agent.setThinkingLevel(prepared === Effort.Minimal ? Effort.Low : Effort.Minimal);

		await live.prompt("Go on");
		await live.waitForIdle();

		expect(efforts).toEqual([prepared, prepared]);
		expect(describeReport(await within(installed))).toBe(`installed ${gpt.id} kept`);
	});

	it.each(["router", "resolver", "context build", "fit"])(
		"Row 12: a thrown %s in route preparation settles the waiter failed with its cause, nothing installed, no send",
		async fault => {
			const { gpt, claude } = models();
			const outcomes = recordSelections();
			// Armed for the route preparation of the run that goes on on Claude (the second) alone.
			const armed = armSecondRoutePreparation();
			const { live, requests } = startSession({
				autoCompaction: false,
				sessionManager: SessionManager.inMemory(),
				tools: [selectingTool(() => live.setModel(claude))],
				answer: toolThenDone,
			});
			const error = new Error(`${fault} fault`);
			if (fault === "router") {
				const choose = ModelRouter.prototype.choose;
				vi.spyOn(ModelRouter.prototype, "choose").mockImplementation(function (
					this: ModelRouter,
					...args: Parameters<ModelRouter["choose"]>
				) {
					if (armed()) return Promise.reject(error);
					return choose.apply(this, args);
				} as ModelRouter["choose"]);
			} else if (fault === "resolver") {
				live.agent.setModelResolver(model => {
					if (armed() && model.id === claude.id) throw error;
					return model;
				});
			} else if (fault === "context build") {
				const build = live.sessionManager.buildSessionContext.bind(live.sessionManager);
				vi.spyOn(live.sessionManager, "buildSessionContext").mockImplementation((...args) => {
					if (armed() && args[0]?.model?.id === claude.id) throw error;
					return build(...args);
				});
			} else {
				vi.spyOn(SessionMaintenance.prototype, "requestFits").mockImplementation(() => {
					if (armed()) throw error;
					return true;
				});
			}
			const failedEnd = atFailedAttemptEnd(live, () => runEnd(live, requests));
			await live.prompt(PROMPT);
			await live.waitForIdle();

			const { installed } = deferredReport(outcomes);
			expect(describeReport(await within(installed))).toBe(`failed ${fault} fault`);
			// When the run whose attempt failed ends: nothing installed, nothing sent, and the run ends in its assistant
			// error (design section 3b, step 5).
			expect(failedEnd()).toEqual({
				route: gpt.id,
				sent: [routeOf(gpt)],
				last: expect.stringMatching(new RegExp(`^error: .*${fault} fault`)),
			});
			// Then, as before the commit point, the automatic retry of that error runs again, and its own attempt serves
			// the requested model.
			expect(requests.map(request => `${request.route}@${request.run}`)).toEqual([
				`${routeOf(gpt)}@1`,
				`${routeOf(claude)}@3`,
			]);
			expect(live.agent.state.model?.id).toBe(claude.id);
		},
	);

	it("Row 13: a hop from OpenAI to Claude whose fit compacts chooses Claude's compaction, rebuilds the serving context, then prepares Claude again", async () => {
		const { gpt, claude } = models();
		const summarizers = stubSummaries();
		coolGpt(gpt);
		const { live, requests } = startSession({ autoCompaction: false, answer: () => ({ content: ["answered"] }) });
		// What the session holds each time Claude's request surface is prepared.
		const passes: Array<{ route: string | undefined; context: string }> = [];
		const prepareSurface = SessionTools.prototype.prepareRequestSurface;
		vi.spyOn(SessionTools.prototype, "prepareRequestSurface").mockImplementation(function (
			this: SessionTools,
			...args: Parameters<SessionTools["prepareRequestSurface"]>
		) {
			if (args[0].id === claude.id) {
				passes.push({ route: live.agent.state.model?.id, context: JSON.stringify(live.agent.state.messages) });
			}
			return prepareSurface.apply(this, args);
		});
		await live.prompt(PROMPT);
		await live.waitForIdle();

		// Claude's compaction ran on Claude, and Claude's request reads it and fits.
		expect(summarizers.map(model => model.id)).toEqual([claude.id]);
		expectReadableFittingClaudeRequest(requests[0]);
		// Claude was prepared twice, GPT serving both times; the context GPT serves on was rebuilt between them.
		expect(passes.map(pass => pass.route)).toEqual([gpt.id, gpt.id]);
		expect(passes[1]!.context).not.toBe(passes[0]!.context);
		expect(passes[1]!.context).toContain("SUMMARY by anthropic");
	});

	it.each([true, false])(
		"Row 14: the first route fit counts the candidate's prepared system prompt (large: %s)",
		async large => {
			const { gpt, claude } = models();
			stubSummaries();
			coolGpt(gpt);
			const { live, requests } = startSession({
				autoCompaction: false,
				sessionManager: SessionManager.inMemory(),
				answer: () => ({ content: ["answered"] }),
			});
			const stops: Array<string | undefined> = [];
			live.subscribe(event => {
				if (event.type === "agent_end") stops.push(event.stop?.code);
			});
			const prepareSurface = SessionTools.prototype.prepareRequestSurface;
			vi.spyOn(SessionTools.prototype, "prepareRequestSurface").mockImplementation(async function (
				this: SessionTools,
				...args: Parameters<SessionTools["prepareRequestSurface"]>
			) {
				const view = await prepareSurface.apply(this, args);
				// Claude's prompt as its own render would make it: larger than Claude's window when `large`.
				return large && args[0].id === claude.id
					? { ...view, systemPrompt: ["x ".repeat(CLAUDE_WINDOW * 2)] }
					: view;
			});
			await live.prompt(PROMPT);
			await live.waitForIdle();

			if (large) {
				expect(requests).toEqual([]);
				expect(stops).toContain("context_overflow");
				expect(live.agent.state.model?.id).toBe(gpt.id);
			} else {
				expect(requests.map(request => request.route)).toEqual([routeOf(claude)]);
			}
		},
	);

	it("Row 16: a hop whose route does not fit settles refused with the previous route and context still installed", async () => {
		const { gpt } = models();
		vi.spyOn(compactionModule, "compact").mockImplementation(async preparation => ({
			summary: "too large ".repeat(CLAUDE_WINDOW * 2),
			firstKeptEntryId: preparation.firstKeptEntryId,
			tokensBefore: preparation.tokensBefore,
		}));
		coolGpt(gpt);
		const { live, requests } = startSession({ autoCompaction: false, answer: () => ({ content: ["answered"] }) });
		const trace = traceReports(live);
		const announced: Array<string | undefined> = [];
		live.subscribe(event => {
			if (event.type === "model_changed") announced.push(live.agent.state.model?.id);
		});
		await live.prompt(PROMPT);
		await live.waitForIdle();

		expect(requests).toEqual([]);
		expect(trace.some(line => line.endsWith(" refused context_overflow"))).toBe(true);
		expect(live.agent.state.model?.id).toBe(gpt.id);
		expect(announced).toEqual([]);
		// GPT's own context: its remote compaction, none of the history behind it.
		const held = JSON.stringify(live.agent.state.messages);
		expect(held).toContain(PLACEHOLDER);
		expect(countFacts(held)).toBe(0);
	});

	it("Row 16: a hop whose fit compacts prepares again and installs the context built from the compacted history", async () => {
		const { gpt, claude } = models();
		stubSummaries();
		coolGpt(gpt);
		const { live, requests } = startSession({ autoCompaction: false, answer: () => ({ content: ["answered"] }) });
		await live.prompt(PROMPT);
		await live.waitForIdle();

		expectReadableFittingClaudeRequest(requests[0]);
		expect(requestText(requests[0]!.context)).toContain("SUMMARY by anthropic");
		expect(live.agent.state.model?.id).toBe(claude.id);
		const held = JSON.stringify(live.agent.state.messages);
		expect(held).toContain("SUMMARY by anthropic");
		expect(held).not.toContain(NATIVE_STATE);
	});

	it("Row 16: a hop from a native-compaction route to an older-summary reader whose context alone exceeds the window settles refused", async () => {
		const { gpt } = models();
		// Behind GPT's remote compaction, an older summary larger than Claude's window; a summary of it keeps it all.
		const older = `OLDER-SUMMARY ${"the older summary of the work. ".repeat(CLAUDE_WINDOW)}`;
		vi.spyOn(compactionModule, "compact").mockImplementation(async preparation => ({
			summary: `${preparation.previousSummary ?? older} SUMMARY`,
			firstKeptEntryId: preparation.firstKeptEntryId,
			tokensBefore: preparation.tokensBefore,
		}));
		const stored = SessionManager.inMemory();
		const first = stored.appendMessage({ role: "user", content: "The first turn.", timestamp: Date.now() });
		stored.appendCompaction(older, "Older summary", first, 1_000, { method: "soft" });
		seedRemoteCompaction(stored, gpt, 20);
		coolGpt(gpt);
		const { live, requests } = startSession({
			autoCompaction: false,
			sessionManager: stored,
			answer: () => ({ content: ["answered"] }),
		});
		const trace = traceReports(live);
		await live.prompt(PROMPT);
		await live.waitForIdle();

		expect(requests).toEqual([]);
		expect(trace.some(line => line.endsWith(" refused context_overflow"))).toBe(true);
		expect(live.agent.state.model?.id).toBe(gpt.id);
	});

	it.each([
		["repairs the view and sends", false],
		["is refused with the rebuild's error", true],
	])("Row 19: a main request after a failed view rebuild %s", async (_label, keepsFailing) => {
		const { claude } = models();
		let failing = true;
		let rebuilds = 0;
		const sync = SessionTools.prototype.syncAfterModelChange;
		vi.spyOn(SessionTools.prototype, "syncAfterModelChange").mockImplementation(async function (
			this: SessionTools,
			...args: Parameters<SessionTools["syncAfterModelChange"]>
		) {
			rebuilds++;
			if (failing) throw new Error("view rebuild fault");
			return sync.apply(this, args);
		});
		const rebuildsAtRequest: number[] = [];
		const { live, requests } = startSession({
			autoCompaction: false,
			sessionManager: SessionManager.inMemory(),
			answer: () => {
				rebuildsAtRequest.push(rebuilds);
				return { content: ["done"] };
			},
		});
		// The selection's view rebuild fails: the view is stale.
		await live.setModel(claude);
		const failed = rebuilds;
		expect(failed).toBeGreaterThan(0);
		failing = keepsFailing;
		let thrown: unknown;
		await live.prompt(PROMPT).catch((error: unknown) => {
			thrown = error;
		});
		await live.waitForIdle();

		if (keepsFailing) {
			expect(requests).toEqual([]);
			const last = live.messages.findLast(message => message.role === "assistant");
			const reported = `${thrown instanceof Error ? thrown.message : ""} ${last?.role === "assistant" ? (last.errorMessage ?? "") : ""}`;
			expect(reported).toContain("view rebuild fault");
		} else {
			// Repaired once before the request went out.
			expect(rebuildsAtRequest).toEqual([failed + 1]);
			expect(requests.map(request => request.route)).toEqual([routeOf(claude)]);
		}
	});

	it("the run's route commit prepares again when the view's inputs moved after its surface was prepared", async () => {
		const { gpt, claude } = models();
		coolGpt(gpt);
		const { live, requests } = startSession({
			autoCompaction: false,
			sessionManager: SessionManager.inMemory(),
			answer: () => ({ content: ["answered"] }),
		});
		let pass = 0;
		const installed: number[] = [];
		const prepareSurface = SessionTools.prototype.prepareRequestSurface;
		vi.spyOn(SessionTools.prototype, "prepareRequestSurface").mockImplementation(async function (
			this: SessionTools,
			...args: Parameters<SessionTools["prepareRequestSurface"]>
		) {
			const view = await prepareSurface.apply(this, args);
			if (args[0].id !== claude.id) return view;
			const own = ++pass;
			// A tool-registry mutation lands after the first surface was prepared and before its commit.
			if (own === 1) await live.runToolRegistryMutation(async () => {});
			return {
				...view,
				install: () => {
					installed.push(own);
					view.install();
				},
			};
		});
		await live.prompt(PROMPT);
		await live.waitForIdle();

		expect(installed).toEqual([2]);
		expect(requests.map(request => request.route)).toEqual([routeOf(claude)]);
	});

	it("a selection whose likely route is a fallback entry with its own effort installs that route at that effort", async () => {
		const { gpt, claude } = models();
		const { live } = startSession({
			autoCompaction: false,
			sessionManager: SessionManager.inMemory(),
			fallbackEntry: `${routeOf(claude)}:high`,
			answer: () => ({ content: ["done"] }),
		});
		// The control: the session's own effort is not the entry's.
		expect(live.agent.state.thinkingLevel).not.toBe(Effort.High);
		coolGpt(gpt);
		await live.setModel(gpt);

		expect(live.model?.id).toBe(claude.id);
		expect(live.agent.state.thinkingLevel).toBe(Effort.High);
	});
});
