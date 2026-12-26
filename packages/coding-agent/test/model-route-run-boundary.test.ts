import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, setSystemTime, vi } from "bun:test";
import * as fs from "node:fs";
import * as path from "node:path";
import { type } from "@oh-my-pi/omptype";
import { Agent, type AgentTool } from "@oh-my-pi/pi-agent-core";
import * as compactionModule from "@oh-my-pi/pi-agent-core/compaction";
import { type AssistantMessage, type Context, type Model, streamSimple } from "@oh-my-pi/pi-ai";
import { unregisterCustomApis } from "@oh-my-pi/pi-ai/api-registry";
import * as envApiKey from "@oh-my-pi/pi-ai/env-api-key";
import { createMockModel, type MockModel, type MockResponse, registerMockApi } from "@oh-my-pi/pi-ai/providers/mock";
import { ModelRegistry } from "@oh-my-pi/pi-coding-agent/config/model-registry";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { sendSessionUserInput } from "@oh-my-pi/pi-coding-agent/extensibility/extensions/send-user-input-handler";
import { AgentSession } from "@oh-my-pi/pi-coding-agent/session/agent-session";
import { AuthStorage } from "@oh-my-pi/pi-coding-agent/session/auth-storage";
import { convertToLlm } from "@oh-my-pi/pi-coding-agent/session/messages";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import { TempDir } from "@oh-my-pi/pi-utils";

/**
 * The route that serves a run is chosen once, before the run's first request (`Agent.setRouteHook`), and a
 * route other than the agent's model replaces the run's one copy of the messages with the history rebuilt for
 * it. The case: a session on openai/gpt-6.2-sol, chain -> anthropic/claude-opus-5-5, whose earlier history
 * OpenAI compacted remotely; Claude cannot read that compaction, and the history behind it does not fit
 * Claude. OpenAI refuses the next turn with an empty reply and `cyber_policy`. Synthetic providers only:
 * every request goes through pi-ai's real `streamSimple`, so the process's model-call guard sees it.
 */
const MOCK_API_SOURCE = "test/model-route-run-boundary";
const CYBER_POLICY: MockResponse = {
	stopReason: "error",
	errorMessage:
		"cyber_policy: This content was flagged for possible cybersecurity risk. If this seems wrong, try rephrasing your request.",
};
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
				[`${requested.provider}/${requested.id}`]: [`${fallback.provider}/${fallback.id}`],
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

	it.each([
		["with automatic compaction on", true],
		["with automatic compaction off", false],
	])("an empty cyber_policy refusal goes on on Claude in the same session, %s", async (_label, autoCompaction) => {
		const { gpt, claude } = models();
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
				if (model.identity.class === "openai")
					return attempt === 1 ? CYBER_POLICY : { content: ["answered by GPT"] };
				// Claude's first answer of a run calls a tool, so that run makes a second request.
				return attempt % 2 === 1
					? { content: [{ type: "toolCall", name: "note", arguments: {} }] }
					: { content: ["answered by Claude"] };
			},
		});
		expectHistoryTooLargeForClaude(live, claude);

		await live.prompt(PROMPT);
		await live.waitForIdle();

		// The first request went to OpenAI on its own compaction, and was refused.
		const gptRoute = `${gpt.provider}/${gpt.id}`;
		const claudeRoute = `${claude.provider}/${claude.id}`;
		expect(requests[0]?.route).toBe(gptRoute);
		expect(countFacts(requestText(requests[0]!.context))).toBe(0);
		// The next request went to Claude, in the same session, in a new run, on a context Claude reads and that fits.
		expect(requests.slice(1).map(request => request.route)).toEqual([claudeRoute, claudeRoute]);
		expect(requests[1]!.run).toBeGreaterThan(requests[0]!.run);
		expectReadableFittingClaudeRequest(requests[1]);
		// The serving route stayed Claude for the whole run: its tool call ran and the run's next request went to Claude.
		expect(executed).toHaveLength(1);
		expect(requests[2]!.run).toBe(requests[1]!.run);
		// No part of the refused reply is left in the context, the stored branch or a request.
		for (const request of requests.slice(1)) expect(requestText(request.context)).not.toContain("cyber_policy");
		expect(JSON.stringify(live.messages)).not.toContain("cyber_policy");
		const branch = live.sessionManager.getBranch();
		for (const entry of branch) {
			if (entry.type === "model_change" && (entry.model === claudeRoute || entry.fallback !== undefined)) {
				expect(entry.resolvedModelIsFallback).toBe(true);
			}
		}
		// U records the refusal text as the `reason` of a flagged fallback install's cause, never as replayable
		// conversation; its `from` and `trigger` stay in the scan.
		expect(
			JSON.stringify(
				branch.map(entry =>
					entry.type === "model_change" && entry.resolvedModelIsFallback === true && entry.fallback
						? { ...entry, fallback: { ...entry.fallback, reason: undefined } }
						: entry,
				),
			),
		).not.toContain("cyber_policy");
		expect(live.messages.findLast(message => message.role === "assistant")?.stopReason).toBe("stop");
		// The compaction for Claude ran on Claude, sent nothing to OpenAI, and Claude reads its result.
		expect(summarizers.length).toBeGreaterThan(0);
		expect(summarizers.filter(model => model.identity.class !== "anthropic")).toEqual([]);
		const compaction = live.sessionManager.getBranch().findLast(entry => entry.type === "compaction");
		expect(compaction?.type === "compaction" && compaction.method).toBe("soft");
		// The requested model stayed GPT; the refusal cools every OpenAI route for retry.cyberPolicyCooldownMs (1 h).
		expect(live.requestedModel?.id).toBe(gpt.id);
		expect(live.model?.id).toBe(claude.id);
		const endsAt = live.cyberPolicyClosure.endsAt;
		expect(endsAt).toBeDefined();
		expect(endsAt! - Date.now()).toBeGreaterThan(60 * 60 * 1000 - 60_000);

		// A person's next prompt while the cooldown runs still goes to Claude: no OpenAI request.
		await live.prompt("And the next lemma", { origin: "outside" });
		await live.waitForIdle();
		expect(requests.slice(1).filter(request => request.family !== "anthropic")).toEqual([]);

		// Once the cooldown ends, the next run returns to the session's own model.
		setSystemTime(new Date(endsAt! + 1_000));
		await live.prompt("Back on GPT?", { origin: "outside" });
		await live.waitForIdle();
		expect(requests.at(-1)?.route).toBe(gptRoute);
		expect(live.model?.id).toBe(gpt.id);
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
});
