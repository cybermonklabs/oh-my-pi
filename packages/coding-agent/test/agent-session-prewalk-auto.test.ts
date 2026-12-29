import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "bun:test";
import * as path from "node:path";
import { type } from "@oh-my-pi/omptype";
import { Agent, type AgentTool } from "@oh-my-pi/pi-agent-core";
import { type Api, type Context, Effort, type Model, type SimpleStreamOptions } from "@oh-my-pi/pi-ai";
import { createMockModel, type MockResponse } from "@oh-my-pi/pi-ai/providers/mock";
import { getBundledModel } from "@oh-my-pi/pi-catalog/models";
import { AUTO_PREWALK_TIMEOUT_MS, type PrewalkRoute } from "@oh-my-pi/pi-coding-agent/auto-prewalk/classifier";
import { ModelRegistry } from "@oh-my-pi/pi-coding-agent/config/model-registry";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { sendSessionUserInput } from "@oh-my-pi/pi-coding-agent/extensibility/extensions/send-user-input-handler";
import type { InteractiveModeContext } from "@oh-my-pi/pi-coding-agent/modes/types";
import { type CreateAgentSessionOptions, createAgentSession } from "@oh-my-pi/pi-coding-agent/sdk";
import { AgentSession } from "@oh-my-pi/pi-coding-agent/session/agent-session";
import type { AuthStorage } from "@oh-my-pi/pi-coding-agent/session/auth-storage";
import { convertToLlm, USER_INTERRUPT_LABEL } from "@oh-my-pi/pi-coding-agent/session/messages";
import { PREWALK_MODEL_CHANGE_ROLE } from "@oh-my-pi/pi-coding-agent/session/session-entries";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import { cfgPrewalkAuto } from "@oh-my-pi/pi-coding-agent/session/settings";
import { EAGER_TODO_PRELUDE_MESSAGE_TYPE } from "@oh-my-pi/pi-coding-agent/session/todo-tracker";
import { executeBuiltinSlashCommand } from "@oh-my-pi/pi-coding-agent/slash-commands/builtin-registry";
import type { ConfiguredThinkingLevel } from "@oh-my-pi/pi-tui/thinking";
import { TempDir, withTimeout } from "@oh-my-pi/pi-utils";
import { createInMemoryAuthStorage } from "./helpers/agent-session-setup";
import { gatewaySessionOptions } from "./helpers/anthropic-gateway";
import { asGlobalFetch } from "./helpers/fetch-mock";

/**
 * `prewalk.auto`: the native judge decides per user task whether to arm the
 * existing prewalk handoff from the active model. The judge is the real
 * TypeSafe client against a stubbed `fetch`, so the whole path — classifier,
 * judge chain, coordinator, handoff — runs without network.
 */
describe("AgentSession auto-prewalk", () => {
	let tempDir: TempDir;
	let authStorage: AuthStorage | undefined;
	let session: AgentSession | undefined;

	beforeAll(() => {
		tempDir = TempDir.createSync("@pi-prewalk-auto-");
	});

	afterEach(async () => {
		if (session) await session.dispose();
		session = undefined;
		authStorage?.close();
		authStorage = undefined;
		vi.restoreAllMocks();
	});

	afterAll(() => {
		tempDir.removeSync();
	});

	function modelOrThrow(id: string): Model<Api> {
		const model = getBundledModel("anthropic", id);
		if (!model) throw new Error(`Expected bundled model ${id}`);
		return model;
	}

	const toolSchema = type({});
	const todoTool: AgentTool<typeof toolSchema, undefined> = {
		name: "todo",
		label: "Todo",
		description: "Track tasks",
		parameters: toolSchema,
		async execute() {
			return { content: [{ type: "text", text: "listed" }], details: undefined };
		},
	};
	const writeTool: AgentTool<typeof toolSchema, undefined> = {
		name: "write",
		label: "Write",
		description: "Write a file",
		parameters: toolSchema,
		async execute() {
			return { content: [{ type: "text", text: "wrote" }], details: undefined };
		},
	};
	const toolRegistry = new Map<string, AgentTool>([
		[todoTool.name, todoTool as AgentTool],
		[writeTool.name, writeTool as AgentTool],
	]);

	function toolCall(id: string, name: string, args: Record<string, unknown> = {}): MockResponse {
		return { content: [{ type: "toolCall", id, name, arguments: args }], stopReason: "toolUse" };
	}

	/** One task that plans, writes its todo list, then edits: the shape that crosses the handoff. */
	const cycle = (): MockResponse[] => [toolCall("todo", "todo"), toolCall("write", "write"), { content: ["done"] }];
	const done = (label: string): MockResponse => ({ content: [`done ${label}`] });

	const TASK = "trace the sync engine, then fix the stale cursor";

	function verdict(prewalk: number, primary: number, direct: number) {
		const probabilities: Record<PrewalkRoute, number> = { prewalk, primary, direct };
		const choice: PrewalkRoute =
			prewalk >= primary && prewalk >= direct ? "prewalk" : primary >= direct ? "primary" : "direct";
		return { type: "choice", choice, probabilities, confidence: probabilities[choice] };
	}
	const PREWALK = verdict(0.9, 0.07, 0.03);
	const PRIMARY = verdict(0.1, 0.8, 0.1);
	const DIRECT = verdict(0.05, 0.1, 0.85);
	const WEAK_PREWALK = verdict(0.55, 0.35, 0.1);
	const MALFORMED = { type: "choice", choice: "prewalk" };

	type Reply = "http-400" | { type: string; [key: string]: unknown };
	interface JudgeCall {
		questions: string[];
		state: Record<string, string>;
		/** Session state at the moment the judge was asked. */
		model: string | undefined;
		configured: ConfiguredThinkingLevel | undefined;
	}

	/**
	 * Answer System One requests from `replies` (then `DIRECT`) and record each one.
	 * `gate` parks the route question until its promise settles.
	 */
	function stubJudge(
		replies: Reply[] = [],
		gate?: {
			hold: Promise<void>;
			requested?: () => void;
			request?: string;
			captureSignal?: (signal: AbortSignal | null | undefined) => void;
		},
	): JudgeCall[] {
		const calls: JudgeCall[] = [];
		const usage = { input_tokens: 8, output_tokens: 2 };
		vi.spyOn(globalThis, "fetch").mockImplementation(
			asGlobalFetch(async (input, init) => {
				if (!String(input).endsWith("/v1/systemone")) throw new Error(`unexpected request: ${String(input)}`);
				const body = JSON.parse(String(init?.body)) as {
					state: Record<string, string>;
					questions: Record<string, unknown>;
				};
				const questions = Object.keys(body.questions);
				calls.push({
					questions,
					state: body.state,
					model: session?.model?.id,
					configured: session?.configuredThinkingLevel(),
				});
				const reply = replies.shift() ?? DIRECT;
				if (gate && (gate.request === undefined || body.state.request === gate.request)) {
					gate.requested?.();
					gate.captureSignal?.(init?.signal);
					await gate.hold;
				}
				if (reply === "http-400") return new Response("bad request", { status: 400 });
				return Response.json({ model: "jev", answers: { route: reply }, usage });
			}),
		);
		return calls;
	}

	const asked = (calls: JudgeCall[]) => calls.filter(call => call.questions.includes("route"));

	interface FixtureOptions {
		auto?: "off" | "suggest" | "on";
		/** Credential the native judge (default true). */
		judge?: boolean;
		agentKind?: "main" | "sub";
		/** Arm prewalk at startup, as `--prewalk`/`prewalk.enabled` (true = the default `@smol` target) or task prewalk would. */
		startupArm?: boolean | Model;
		target?: Model;
		suppressAutoPrewalk?: boolean;
		/** `todo.eager`, which adds a first-turn reminder before the judge answers. */
		todoEager?: "preferred" | "always";
		beforeStream?: (context: Context, options?: SimpleStreamOptions) => Promise<void>;
		/** The API the host chose for the primary: one the catalog does not list for that selector. */
		primaryApi?: Api;
		/**
		 * Re-read the model's catalog description at each discovery landing, as a host that named its model does
		 * (`rebindModelAfterDiscovery`). Also gives the fixture `setCatalogApi` and `landDiscovery`.
		 */
		rebindModelAfterDiscovery?: boolean;
		/**
		 * A prewalk hand-off a previous session recorded, which startup replays: the journal keeps the selector and
		 * no API, so a revived session decides from its live model whether that hand-off is spent.
		 */
		recordedHandoff?: Model;
		/**
		 * What preparing a selected model answers (`ModelRegistry.refreshSelectedModelMetadata`), as a backend that
		 * describes a model only once it is up does: the selection installs this, not the catalog row.
		 */
		prepareModel?: (model: Model) => Model;
	}

	function prepareFixture(options: FixtureOptions) {
		const catalogPrimary = modelOrThrow("claude-sonnet-4-5");
		const primary = options.primaryApi ? ({ ...catalogPrimary, api: options.primaryApi } as Model) : catalogPrimary;
		const target = options.target ?? modelOrThrow("claude-sonnet-4-6");
		authStorage = createInMemoryAuthStorage();
		authStorage.keys.setRuntime("anthropic", "test-key");
		if (options.judge !== false) authStorage.keys.setRuntime("typesafe", "ts-key");
		// Only the credentials set here exist. Ambient provider keys (TYPESAFE_API_KEY, OPENROUTER_API_KEY, …) must
		// neither conjure a native judge nor give the chain a fallback candidate that reaches the network.
		const credentialed = options.judge === false ? ["anthropic"] : ["anthropic", "typesafe"];
		if (target.provider !== "anthropic") {
			authStorage.keys.setRuntime(target.provider, "test-key");
			credentialed.push(target.provider);
		}
		const source = authStorage.keys.source.bind(authStorage.keys);
		vi.spyOn(authStorage.keys, "source").mockImplementation((provider, sourceOptions) =>
			credentialed.includes(provider) ? source(provider, sourceOptions) : undefined,
		);
		const modelRegistry = new ModelRegistry(authStorage, path.join(tempDir.path(), "models.yml"));
		const settings = Settings.isolated({
			"compaction.enabled": false,
			"prewalk.enabled": false,
			modelRoles: { judge: "typesafe/jev-1.14.0" },
			...(options.auto ? { "prewalk.auto": options.auto } : {}),
			...(options.todoEager ? { "todo.eager": options.todoEager } : {}),
		});
		settings.setModelRole("smol", `${target.provider}/${target.id}:low`);
		return { primary, target, settings, modelRegistry, authStorage };
	}

	function createFixture(responses: MockResponse[], options: FixtureOptions = {}) {
		const { primary, target, settings, modelRegistry } = prepareFixture(options);
		// What the catalog answers per selector, which a discovery landing may move while the session runs, and the
		// landing listeners the session registers (captured before it is built).
		const catalogRows = new Map<string, Partial<Model>>();
		const discoveryLandings: Array<() => void> = [];
		const patchCatalogRow = (model: Model, patch: Partial<Model>) => {
			const key = `${model.provider}/${model.id}`;
			const next = { ...catalogRows.get(key), ...patch };
			for (const [field, value] of Object.entries(next)) {
				if (value === undefined) delete next[field as keyof Model];
			}
			if (Object.keys(next).length === 0) catalogRows.delete(key);
			else catalogRows.set(key, next);
		};
		if (options.rebindModelAfterDiscovery) {
			const find = modelRegistry.find.bind(modelRegistry);
			vi.spyOn(modelRegistry, "find").mockImplementation((provider, id) => {
				const row = find(provider, id);
				const patch = catalogRows.get(`${provider}/${id}`);
				return row && patch ? ({ ...row, ...patch } as Model) : row;
			});
			const onDiscoveryLanded = modelRegistry.onDiscoveryLanded.bind(modelRegistry);
			vi.spyOn(modelRegistry, "onDiscoveryLanded").mockImplementation(listener => {
				discoveryLandings.push(listener);
				return onDiscoveryLanded(listener);
			});
		}
		if (options.prepareModel) {
			const prepare = options.prepareModel;
			vi.spyOn(modelRegistry, "refreshSelectedModelMetadata").mockImplementation(async model => prepare(model));
		}
		const mock = createMockModel({ responses });
		const requested: string[] = [];
		const efforts: Array<string | undefined> = [];
		const nudges: string[][] = [];
		const customs: string[][] = [];
		const contexts: string[] = [];
		let requestCustoms: string[] = [];
		const agent = new Agent({
			getApiKey: () => "test-key",
			initialState: {
				model: primary,
				systemPrompt: ["Test"],
				tools: [todoTool as AgentTool, writeTool as AgentTool],
				messages: [],
				thinkingLevel: Effort.High,
			},
			convertToLlm: messages => {
				requestCustoms = messages.flatMap(message => (message.role === "custom" ? [message.customType] : []));
				return convertToLlm(messages);
			},
			streamFn: async (model, context, streamOptions) => {
				requested.push(model.id);
				efforts.push(streamOptions?.reasoning);
				nudges.push(requestCustoms.filter(customType => customType.startsWith("prewalk-")));
				customs.push(requestCustoms);
				contexts.push(JSON.stringify(context.messages));
				await options.beforeStream?.(context, streamOptions);
				return mock.stream(model, context, streamOptions);
			},
		});
		const startupTarget = options.startupArm === true ? target : options.startupArm || undefined;
		const sessionManager = SessionManager.inMemory(tempDir.path());
		if (options.recordedHandoff) {
			sessionManager.appendModelChange(
				`${options.recordedHandoff.provider}/${options.recordedHandoff.id}`,
				PREWALK_MODEL_CHANGE_ROLE,
			);
		}
		const created = new AgentSession({
			agent,
			sessionManager,
			settings,
			modelRegistry,
			toolRegistry,
			thinkingLevel: Effort.High,
			prewalk: startupTarget ? { target: startupTarget, thinkingLevel: Effort.Low } : undefined,
			agentKind: options.agentKind,
			suppressAutoPrewalk: options.suppressAutoPrewalk,
			rebindModelAfterDiscovery: options.rebindModelAfterDiscovery,
		});
		session = created;
		const notices: string[] = [];
		created.subscribe(event => {
			if (event.type === "notice" && event.source === "prewalk") notices.push(event.message);
		});
		const ctx = {
			session: created,
			sessionManager: created.sessionManager,
			settings,
			collabGuest: false,
			showStatus: vi.fn(),
			editor: { setText: vi.fn() },
			refreshSlashCommandState: vi.fn(),
		} as unknown as InteractiveModeContext;
		return {
			session: created,
			settings,
			modelRegistry,
			primary,
			target,
			requested,
			efforts,
			nudges,
			customs,
			contexts,
			notices,
			/** What the catalog answers for `model`'s selector; `undefined` restores the bundled row's API. */
			setCatalogApi: (model: Model, api: Api | undefined) => patchCatalogRow(model, { api }),
			/** A re-description of `model`'s row that leaves its route alone. */
			setCatalogContextWindow: (model: Model, contextWindow: number) => patchCatalogRow(model, { contextWindow }),
			/** Land a discovery pass and let the description refresh it starts settle. */
			landDiscovery: async () => {
				for (const listener of discoveryLandings) listener();
				const settled = Promise.withResolvers<void>();
				setImmediate(settled.resolve);
				await settled.promise;
			},
			ctx,
		};
	}

	async function createSdkFixture(responses: MockResponse[]) {
		const { primary, target, settings, modelRegistry, authStorage } = prepareFixture({ auto: "on" });
		const mock = createMockModel({ responses });
		const requested: string[] = [];
		async function open(
			sessionManager: SessionManager,
			selection: Pick<CreateAgentSessionOptions, "model" | "thinkingLevel" | "prewalk">,
		) {
			const { session: created } = await createAgentSession({
				...gatewaySessionOptions(tempDir),
				sessionManager,
				authStorage,
				modelRegistry,
				settings,
				contextFiles: [],
				skills: [],
				toolNames: ["todo", "write"],
				...selection,
			});
			session = created;
			created.agent.streamFn = (model, context, options) => {
				requested.push(model.id);
				return mock.stream(model, context, options);
			};
			return created;
		}
		const active = await open(SessionManager.create(tempDir.path(), tempDir.join("sessions")), {
			model: primary,
			thinkingLevel: Effort.High,
		});
		return {
			session: active,
			primary,
			target,
			requested,
			calls: mock.calls,
			reopen: async () => {
				const file = active.sessionFile;
				if (!file) throw new Error("Expected a persisted session");
				await active.dispose();
				return open(await SessionManager.open(file), { prewalk: { target, thinkingLevel: Effort.Low } });
			},
		};
	}

	describe("modes", () => {
		it("does nothing and asks the judge nothing while prewalk.auto is off, the default", async () => {
			const calls = stubJudge([PREWALK]);
			const f = createFixture(cycle());

			await f.session.prompt(TASK);

			expect(calls).toEqual([]);
			expect(f.requested).toEqual([f.primary.id, f.primary.id, f.primary.id]);
			expect(f.session.getPrewalkState()).toBeUndefined();
			expect(f.notices).toEqual([]);
		});

		it("suggest reports each decision without arming, nudging, or switching models", async () => {
			const calls = stubJudge([PREWALK, PRIMARY]);
			const f = createFixture([...cycle(), done("two")], { auto: "suggest" });

			await f.session.prompt(TASK);
			expect(f.notices).toEqual(["Auto-prewalk: prewalk 0.90"]);
			expect(f.requested).toEqual([f.primary.id, f.primary.id, f.primary.id]);
			expect(f.session.getPrewalkState()).toBeUndefined();
			expect(f.nudges.flat()).toEqual([]);

			await f.session.prompt("what races in the cache layer?");
			expect(f.notices).toEqual(["Auto-prewalk: prewalk 0.90", "Auto-prewalk: primary (prewalk 0.10)"]);
			expect(asked(calls)).toHaveLength(2);
			expect(f.session.model?.id).toBe(f.primary.id);
		});

		it("on arms a confident prewalk from the active model, and the todo-gated first write does the switch", async () => {
			const calls = stubJudge([PREWALK]);
			const f = createFixture(
				[toolCall("early", "write"), toolCall("todo", "todo"), toolCall("write", "write"), { content: ["done"] }],
				{ auto: "on" },
			);

			await f.session.prompt(TASK);

			expect(asked(calls)).toHaveLength(1);
			// The write before the todo list leaves the gate shut; the one after it hands off.
			expect(f.requested).toEqual([f.primary.id, f.primary.id, f.primary.id, f.target.id]);
			expect(f.session.model?.id).toBe(f.target.id);
			// The plan nudge rides the task's own first request.
			expect(f.nudges[0]).toContain("prewalk-plan");
			expect(f.nudges[3]).toContain("prewalk-checklist");
			expect(f.notices.filter(message => message.startsWith("Prewalk: armed"))).toHaveLength(1);
			expect(f.notices.some(message => message.startsWith("Auto-prewalk"))).toBe(false);
			const usage = f.session.sessionManager.getBranch().filter(entry => entry.type === "model_usage");
			expect(usage).toEqual([expect.objectContaining({ purpose: "auto-prewalk", role: "typesafe" })]);
		});

		it.each([
			["an arm drops the eager todo reminder, as a configured prewalk would", "on", false, false],
			["a suggestion leaves the eager todo reminder alone", "suggest", true, false],
			["a tagged task's plan nudge replaces its eager todo reminder", "on", false, true],
			["a tagged suggestion leaves its eager todo reminder alone", "suggest", true, true],
		] as const)("todo.eager: %s", async (_label, auto, keeps, tagged) => {
			stubJudge([PREWALK]);
			const f = createFixture(cycle(), { auto, todoEager: "preferred" });

			if (tagged) {
				expect(await sendSessionUserInput(f.session, TASK, { tag: "bridge-msg-1" })).toEqual({ handled: "prompt" });
			} else {
				await f.session.prompt(TASK);
			}

			expect(f.customs[0]?.includes(EAGER_TODO_PRELUDE_MESSAGE_TYPE)).toBe(keeps);
			expect(f.nudges[0]?.includes("prewalk-plan")).toBe(!keeps);
		});

		it("on stays quiet when the active model already is the target", async () => {
			stubJudge([PREWALK]);
			const f = createFixture([done("one")], { auto: "on" });
			f.settings.setModelRole("smol", `${f.primary.provider}/${f.primary.id}:high`);

			await f.session.prompt(TASK);

			expect(f.session.getPrewalkState()).toBeUndefined();
			expect(f.notices).toEqual([]);
			expect(f.requested).toEqual([f.primary.id]);
		});

		it("on arms nothing, and reports nothing, for primary, direct, or a prewalk below the threshold", async () => {
			stubJudge([PRIMARY, DIRECT, WEAK_PREWALK]);
			const f = createFixture([done("one"), done("two"), done("three")], { auto: "on" });

			await f.session.prompt("fix the race in the lock manager");
			await f.session.prompt("what does this function return?");
			await f.session.prompt("maybe tidy up the retry code");

			expect(f.requested).toEqual(Array(3).fill(f.primary.id));
			expect(f.session.getPrewalkState()).toBeUndefined();
			expect(f.notices).toEqual([]);
		});
	});

	describe("failing open", () => {
		it("continues the turn without arming when the judge errors, answers garbage, or times out", async () => {
			stubJudge(["http-400", MALFORMED, PREWALK]);
			const f = createFixture([done("one"), done("two"), done("three")], { auto: "on" });

			await f.session.prompt("first task");
			await f.session.prompt("second task");
			// A stuck judge: the timeout fires before the request is ever sent.
			const realTimeout = AbortSignal.timeout.bind(AbortSignal);
			vi.spyOn(AbortSignal, "timeout").mockImplementation(ms =>
				ms === AUTO_PREWALK_TIMEOUT_MS
					? AbortSignal.abort(new DOMException("timed out", "TimeoutError"))
					: realTimeout(ms),
			);
			await f.session.prompt("third task");

			expect(f.requested).toEqual(Array(3).fill(f.primary.id));
			expect(f.session.getPrewalkState()).toBeUndefined();
			expect(f.notices).toEqual([]);
		});

		it("drops a judgment that lands after the prompt was aborted", async () => {
			const hold = Promise.withResolvers<void>();
			const requested = Promise.withResolvers<void>();
			const calls = stubJudge([PREWALK], { hold: hold.promise, requested: requested.resolve });
			const f = createFixture([done("never requested")], { auto: "on" });

			const first = f.session.prompt(TASK);
			await requested.promise;
			await f.session.abort();
			hold.resolve();
			await first.catch(() => {});

			expect(asked(calls)).toHaveLength(1);
			expect(f.session.getPrewalkState()).toBeUndefined();
			expect(f.requested).toEqual([]);
			expect(f.notices).toEqual([]);
		});

		it("makes no judgment and no change without a native judge", async () => {
			const calls = stubJudge([PREWALK]);
			const f = createFixture(cycle(), { auto: "on", judge: false });

			await f.session.prompt(TASK);

			expect(calls).toEqual([]);
			expect(f.requested).toEqual([f.primary.id, f.primary.id, f.primary.id]);
			expect(f.session.getPrewalkState()).toBeUndefined();
		});
	});

	describe("eligibility", () => {
		it.each([
			["a synthetic continuation", { synthetic: true }],
			["an agent-attributed prompt", { attribution: "agent" }],
		] as const)("never classifies %s", async (_label, promptOptions) => {
			const calls = stubJudge([PREWALK]);
			const f = createFixture([done("one")], { auto: "on" });

			await f.session.prompt(TASK, promptOptions);

			expect(calls).toEqual([]);
			expect(f.session.getPrewalkState()).toBeUndefined();
		});

		it("never asks the judge about an acknowledgement", async () => {
			const calls = stubJudge([PREWALK]);
			const f = createFixture([done("one")], { auto: "on" });

			await f.session.prompt("thanks");

			expect(calls).toEqual([]);
		});

		it("never classifies a plan-mode turn, whose plan-file write would trip the handoff", async () => {
			const calls = stubJudge([PREWALK]);
			const f = createFixture([done("one")], { auto: "on" });
			f.session.setPlanModeState({ enabled: true, planFilePath: "local://PLAN.md", workflow: "parallel" });

			await f.session.prompt(TASK);

			expect(calls).toEqual([]);
			expect(f.session.getPrewalkState()).toBeUndefined();
		});

		it("hands a short follow-up the earlier request and the agent's reply", async () => {
			const calls = stubJudge([DIRECT, PREWALK]);
			const reply = "The cursor resets because sync() reads a stale offset. Fix: persist it before awaiting.";
			const f = createFixture([{ content: [reply] }, ...cycle()], { auto: "on" });

			await f.session.prompt("why does the sync cursor reset after a reconnect?");
			await f.session.prompt("do that");

			const [first, second] = asked(calls);
			expect(first!.state).toEqual({ request: "why does the sync cursor reset after a reconnect?" });
			expect(second!.state).toEqual({
				request: "do that",
				previous_request: "why does the sync cursor reset after a reconnect?",
				previous_response: reply,
			});
			expect(f.session.model?.id).toBe(f.target.id);
		});
	});

	describe("queued input", () => {
		it("never judges steering, which amends the running task", async () => {
			const calls = stubJudge([DIRECT, PREWALK]);
			let steered = false;
			const f = createFixture([done("first"), done("steered")], {
				auto: "on",
				beforeStream: async () => {
					if (steered) return;
					steered = true;
					await f.session.steer(TASK);
				},
			});

			await f.session.prompt("explain the sync engine");
			await f.session.waitForIdle();

			expect(asked(calls).map(call => call.state.request)).toEqual(["explain the sync engine"]);
			expect(f.contexts.some(context => context.includes(TASK))).toBe(true);
			expect(f.session.getPrewalkState()).toBeUndefined();
			expect(f.requested.every(id => id === f.primary.id)).toBe(true);
		});

		it("judges a queued follow-up as its own task in suggest mode", async () => {
			const calls = stubJudge([DIRECT, PREWALK]);
			const f = createFixture([done("first"), done("follow-up")], { auto: "suggest" });
			let queued = false;
			f.session.agent.setOnBeforeYield(async () => {
				if (queued) return;
				queued = true;
				await f.session.followUp("fix the cursor next");
			});

			await f.session.prompt("explain the sync engine");
			await f.session.waitForIdle();

			expect(asked(calls).map(call => call.state.request)).toEqual([
				"explain the sync engine",
				"fix the cursor next",
			]);
			expect(f.notices).toEqual(["Auto-prewalk: direct (prewalk 0.05)", "Auto-prewalk: prewalk 0.90"]);
			expect(f.requested).toEqual([f.primary.id, f.primary.id]);
			expect(f.nudges.flat()).toEqual([]);
		});

		it("arms a queued follow-up and delivers its plan nudge with it", async () => {
			stubJudge([DIRECT, PREWALK]);
			const f = createFixture([done("first"), ...cycle()], { auto: "on" });
			let queued = false;
			f.session.agent.setOnBeforeYield(async () => {
				if (queued) return;
				queued = true;
				await f.session.followUp(TASK);
			});

			await f.session.prompt("explain the sync engine");
			await f.session.waitForIdle();

			expect(f.nudges[0]).toEqual([]);
			expect(f.nudges[1]).toContain("prewalk-plan");
			expect(f.requested).toEqual([f.primary.id, f.primary.id, f.primary.id, f.target.id]);
		});

		it.each([false, true])("W10c: withdraws a claimed follow-up around the judge (request sent: %s)", async sent => {
			const pending = "fix the stale cursor after tracing the sync engine";
			const surviving = "explain the journal ordering instead";
			const firstReached = Promise.withResolvers<void>();
			const releaseFirst = Promise.withResolvers<void>();
			const judgeReached = Promise.withResolvers<AbortSignal | null | undefined>();
			const releaseJudge = Promise.withResolvers<void>();
			const releaseCredential = Promise.withResolvers<void>();
			const calls = stubJudge(
				sent ? [PREWALK, DIRECT] : [DIRECT],
				sent ? { request: pending, hold: releaseJudge.promise, captureSignal: judgeReached.resolve } : undefined,
			);
			const f = createFixture([done("first"), done("surviving follow-up")], {
				auto: "on",
				beforeStream: async () => {
					if (f.requested.length !== 1) return;
					firstReached.resolve();
					await releaseFirst.promise;
				},
			});
			if (!sent) {
				const resolveHeaders = f.modelRegistry.resolveModelHeaders.bind(f.modelRegistry);
				let hold = true;
				vi.spyOn(f.modelRegistry, "resolveModelHeaders").mockImplementation(async (model, signal) => {
					if (hold && model.provider === "typesafe") {
						hold = false;
						judgeReached.resolve(signal);
						await releaseCredential.promise;
					}
					return resolveHeaders(model, signal);
				});
			}
			const running = f.session.agent.prompt("opening work");
			const tag = "bridge-msg-1";
			try {
				await withTimeout(firstReached.promise, 2_000, "the opening request did not start");
				expect(await sendSessionUserInput(f.session, pending, { tag, deliverAs: "followUp" })).toEqual({
					handled: "prompt",
				});
				releaseFirst.resolve();
				const signal = await withTimeout(
					judgeReached.promise,
					2_000,
					"the claimed follow-up did not reach the judge",
				);
				expect(asked(calls).map(call => call.state.request)).toEqual(sent ? [pending] : []);
				expect(await sendSessionUserInput(f.session, surviving, { deliverAs: "followUp" })).toEqual({
					handled: "prompt",
				});
				expect(f.session.withdrawQueued([tag])).toEqual({
					withdrawn: [expect.objectContaining({ tag, queue: "followUp", state: "queued" })],
					taken: [],
				});
				expect(signal?.aborted).toBe(true);
				releaseCredential.resolve();
				releaseJudge.resolve();
				await running;
				await f.session.waitForIdle();
				expect(asked(calls).map(call => call.state.request)).toEqual(sent ? [pending, surviving] : [surviving]);
				expect(f.requested).toEqual([f.primary.id, f.primary.id]);
				expect(f.contexts[1]).toContain(surviving);
				expect(f.contexts[1]).not.toContain(pending);
				expect(f.nudges.flat()).toEqual([]);
				expect(f.session.getPrewalkState()).toBeUndefined();
				expect(f.session.messages.some(message => "tag" in message && message.tag === tag)).toBe(false);
			} finally {
				releaseFirst.resolve();
				releaseCredential.resolve();
				releaseJudge.resolve();
				await running;
			}
		});
	});

	describe("one task at a time", () => {
		it.each([
			["primary", PRIMARY],
			["direct", DIRECT],
			["a prewalk below the threshold", WEAK_PREWALK],
			["a failed judgment", "http-400" as const],
		] as const)("the next task starts back on the planning model and effort for %s", async (_label, reply) => {
			const calls = stubJudge([PREWALK, reply]);
			const f = createFixture([...cycle(), done("two")], { auto: "on" });
			await f.session.prompt("task one");
			expect(f.session.model?.id).toBe(f.target.id);

			expect(await sendSessionUserInput(f.session, "task two", { tag: "bridge-msg-1" })).toEqual({
				handled: "prompt",
			});
			expect(f.session.messages.some(message => "tag" in message && message.tag === "bridge-msg-1")).toBe(true);

			expect(asked(calls).at(-1)?.model).toBe(f.primary.id);
			expect(f.requested.at(-1)).toBe(f.primary.id);
			expect(f.efforts.at(-1)).toBe(Effort.High);
			expect(f.session.getPrewalkState()).toBeUndefined();
		});

		it.each([
			{
				name: "keeps the previous handed-off model when a tagged follow-up is withdrawn during credentials",
				outcome: "withdraw",
			},
			{
				name: "keeps the previous unused arm when a tagged follow-up is withdrawn during credentials",
				outcome: "arm",
			},
			{
				name: "requests the planning model and delivers the nudge when a tagged follow-up reaches the provider",
				outcome: "deliver",
			},
			{ name: "keeps a newer same-model explicit selection when a tagged follow-up is withdrawn", outcome: "model" },
			{
				name: "keeps a newer same-effort explicit selection when a tagged follow-up is withdrawn",
				outcome: "effort",
			},
		])("$name", async ({ outcome }) => {
			stubJudge([PREWALK, PREWALK]);
			const hadArm = outcome === "arm";
			const firstTask = hadArm ? [done("plan only"), done("still planning")] : cycle();
			const f = createFixture([...firstTask, done("independent request"), ...cycle()], { auto: "on" });
			await f.session.prompt(TASK);
			const initialModel = hadArm ? f.primary : f.target;
			const initialArm = f.session.getPrewalkState();
			expect(f.session.model?.id).toBe(initialModel.id);
			expect(initialArm?.target.id).toBe(hadArm ? f.target.id : undefined);
			const requestsBefore = f.requested.length;
			const modelsBefore = f.session.sessionManager.getEntries().filter(entry => entry.type === "model_change");
			const noticesBefore = [...f.notices];
			const independent = "independent work before a follow-up";
			const followUp = "start another planning task";
			const entered = Promise.withResolvers<void>();
			const release = Promise.withResolvers<void>();
			const credentialsEntered = Promise.withResolvers<Model>();
			const credentials = Promise.withResolvers<string>();
			let holdCredentials = false;
			const removeGate = f.session.agent.addBeforeModelCall(async context => {
				const messages = JSON.stringify(context.messages);
				if (messages.includes(followUp)) holdCredentials = true;
				else if (messages.includes(independent)) {
					entered.resolve();
					await release.promise;
				}
			});
			f.session.agent.getApiKey = model => () => {
				if (!holdCredentials) return "test-key";
				credentialsEntered.resolve(model);
				return credentials.promise;
			};
			const running = f.session.agent.prompt(independent);
			const tag = "bridge-msg-1";
			try {
				await withTimeout(entered.promise, 2_000, "the independent request did not reach its model gate");
				expect(await sendSessionUserInput(f.session, followUp, { tag, deliverAs: "followUp" })).toEqual({
					handled: "prompt",
				});
				release.resolve();
				const draftedModel = await withTimeout(
					credentialsEntered.promise,
					2_000,
					"the follow-up did not reach credentials",
				);
				// The follow-up's prewalk selection is served at the new turn's run boundary.
				expect(draftedModel.id).toBe(f.primary.id);
				expect(f.session.requestedModel?.id).toBe(f.primary.id);
				if (outcome === "model") await f.session.setModelTemporary(f.primary, Effort.High);
				else if (outcome === "effort") f.session.setThinkingLevel(Effort.High);
				const cancel = outcome !== "deliver";
				const result = cancel ? f.session.withdrawQueued([tag], { forInterrupt: true }) : undefined;
				const aborting = cancel ? f.session.abort({ reason: USER_INTERRUPT_LABEL }) : undefined;
				const modelAtStop = f.session.model?.id;
				const effortAtStop = f.session.configuredThinkingLevel();
				credentials.resolve("test-key");
				await aborting;
				await running;
				await f.session.waitForIdle();
				if (cancel) {
					expect(result?.withdrawn).toEqual([expect.objectContaining({ state: "dequeued" })]);
					expect(f.requested.slice(requestsBefore)).toEqual([initialModel.id]);
					// The withdrawn selection rolls back unless a newer explicit choice owns it. The new run was
					// admitted on the planning route and keeps it until the next run.
					const expectedModel = outcome === "withdraw" ? f.target : f.primary;
					const expectedEffort = outcome === "withdraw" ? Effort.Low : Effort.High;
					expect(modelAtStop).toBe(f.primary.id);
					expect(effortAtStop).toBe(expectedEffort);
					expect(f.session.model?.id).toBe(f.primary.id);
					expect(f.session.requestedModel?.id).toBe(expectedModel.id);
					expect(f.session.configuredThinkingLevel()).toBe(expectedEffort);
					expect(f.session.getPrewalkState()).toBe(initialArm);
					const models = f.session.sessionManager.getEntries().filter(entry => entry.type === "model_change");
					expect(models.slice(0, modelsBefore.length)).toEqual(modelsBefore);
					const delta = models.slice(modelsBefore.length).map(entry => [entry.model, entry.role]);
					const planningChange = [`${f.primary.provider}/${f.primary.id}`, PREWALK_MODEL_CHANGE_ROLE];
					if (outcome === "model") expect(delta).toEqual([planningChange, [planningChange[0], "temporary"]]);
					else if (outcome === "effort") expect(delta).toEqual([planningChange]);
					else if (outcome === "arm") expect(delta).toEqual([]);
					else {
						expect(delta).toEqual([
							planningChange,
							[`${f.target.provider}/${f.target.id}`, PREWALK_MODEL_CHANGE_ROLE],
						]);
					}
					expect(f.notices).toEqual(noticesBefore);
					expect(f.session.messages.some(message => "tag" in message && message.tag === tag)).toBe(false);
					expect(
						f.session.sessionManager
							.getEntries()
							.some(entry => entry.type === "message" && "tag" in entry.message && entry.message.tag === tag),
					).toBe(false);
					await f.session.agent.prompt("Unrelated request after withdrawal");
					expect(f.requested.at(requestsBefore + 1)).toBe(expectedModel.id);
					expect(f.efforts.at(requestsBefore + 1)).toBe(expectedEffort);
					const nextNudges = f.nudges.at(requestsBefore + 1);
					expect(nextNudges?.filter(nudge => nudge === "prewalk-plan")).toHaveLength(hadArm ? 1 : 0);
					expect(f.contexts.at(requestsBefore + 1)).not.toContain(followUp);
				} else {
					// The follow-up opens a new run on the planning route with its effort and plan nudge; its later
					// prewalk handoff goes to the target in another run.
					expect({
						requests: f.requested.slice(requestsBefore),
						effort: f.efforts[requestsBefore + 1],
						nudges: f.nudges[requestsBefore + 1]?.filter(nudge => nudge === "prewalk-plan").length,
						delivered: f.contexts[requestsBefore + 1]?.includes(followUp),
					}).toEqual({
						requests: [f.target.id, f.primary.id, f.primary.id, f.target.id],
						effort: Effort.High,
						nudges: 1,
						delivered: true,
					});
				}
			} finally {
				release.resolve();
				credentials.resolve("test-key");
				removeGate();
				if (f.session.isStreaming) await f.session.abort({ reason: USER_INTERRUPT_LABEL });
				await running;
			}
		});

		it.each(["none", "before rollback", "during rollback"] as const)(
			"P2: the next request uses the owned cache key (new selection: %s)",
			async selection => {
				stubJudge([PREWALK, PREWALK]);
				const f = await createSdkFixture([
					toolCall("todo", "todo", { op: "view" }),
					toolCall("write", "write", { path: "prewalk.txt", content: "fixed" }),
					done("handoff"),
					done("existing run"),
					done("next request"),
				]);
				await f.session.prompt(TASK);
				expect(f.session.model?.id).toBe(f.target.id);
				const inherited = f.session.sessionId;
				expect(await f.session.fork()).toBe(true);
				expect(f.session.sessionManager.getHeader()?.providerPromptCacheKey).toBe(inherited);

				const firstReached = Promise.withResolvers<void>();
				const releaseFirst = Promise.withResolvers<void>();
				const credentialReached = Promise.withResolvers<Model>();
				const releaseCredential = Promise.withResolvers<string>();
				const releaseMutation = Promise.withResolvers<void>();
				const pending = "plan a separate fix for the stale lock";
				let holdCredential = false;
				const remove = f.session.agent.addBeforeModelCall(async context => {
					const request = JSON.stringify(context.messages);
					if (request.includes(pending)) holdCredential = true;
					else if (request.includes("independent work before cache rollback")) {
						firstReached.resolve();
						await releaseFirst.promise;
					}
				});
				f.session.agent.getApiKey = model => () => {
					if (!holdCredential) return "test-key";
					credentialReached.resolve(model);
					return releaseCredential.promise;
				};
				const running = f.session.agent.prompt("independent work before cache rollback");
				const tag = "bridge-msg-1";
				let mutation: Promise<void> | undefined;
				let selecting: Promise<void> | undefined;
				try {
					await withTimeout(firstReached.promise, 2_000, "the existing run did not reach its gate");
					expect(await sendSessionUserInput(f.session, pending, { tag, deliverAs: "followUp" })).toEqual({
						handled: "prompt",
					});
					releaseFirst.resolve();
					const preparingModel = await withTimeout(
						credentialReached.promise,
						2_000,
						"follow-up did not reach credentials",
					);
					// The follow-up's prewalk selection takes effect at the new turn's run boundary.
					expect({
						preparing: preparingModel.id,
						requested: f.session.requestedModel?.id,
						promptNamesRoute: f.session.baseSystemPrompt.join("\n").includes(f.target.id),
						lastKey: f.calls.at(-1)?.options?.promptCacheKey,
						agentKey: f.session.agent.promptCacheKey,
					}).toEqual({
						preparing: f.primary.id,
						requested: f.primary.id,
						promptNamesRoute: false,
						lastKey: inherited,
						agentKey: undefined,
					});

					const newer = selection !== "none";
					const expectedModel = newer ? modelOrThrow("claude-opus-4-6") : f.target;
					const expectedEffort = newer ? Effort.High : Effort.Low;
					const expectedKey = newer ? "new-selection-cache-key" : inherited;
					if (selection === "before rollback") {
						await f.session.setModelTemporary(expectedModel, Effort.High);
						f.session.agent.promptCacheKey = expectedKey;
					}
					if (selection === "during rollback") {
						// Hold model reconciliation on the restored model until another selection takes over.
						const mutationReached = Promise.withResolvers<void>();
						mutation = f.session.runToolRegistryMutation(async () => {
							mutationReached.resolve();
							await releaseMutation.promise;
						});
						await withTimeout(mutationReached.promise, 2_000, "the tool registry mutation did not start");
					}
					// The withdrawal puts the target back as the requested model; the aborting run stays on the primary.
					const restored = Promise.withResolvers<void>();
					const unsubscribeRestore = f.session.subscribe(event => {
						if (event.type === "model_changed" && f.session.requestedModel?.id === f.target.id)
							restored.resolve();
					});
					expect(f.session.withdrawQueued([tag], { forInterrupt: true })).toEqual({
						withdrawn: [expect.objectContaining({ tag, state: "dequeued" })],
						taken: [],
					});
					const aborting = f.session.abort({ reason: USER_INTERRUPT_LABEL });
					if (selection === "none") {
						try {
							await withTimeout(restored.promise, 2_000, "the withdrawal did not restore the target");
							for (let turn = 0; turn < 20; turn++) {
								const yielded = Promise.withResolvers<void>();
								setImmediate(yielded.resolve);
								await yielded.promise;
							}
						} finally {
							unsubscribeRestore();
						}
						// The inherited key names the target's route: the primary route the aborting run is on holds none of it.
						expect(f.session.model?.id).toBe(f.primary.id);
						expect(f.session.agent.promptCacheKey).toBeUndefined();
					} else {
						unsubscribeRestore();
					}
					if (selection === "during rollback") {
						expect(f.session.model?.id).toBe(f.primary.id);
						const selectionReached = Promise.withResolvers<void>();
						// The newer selection is the requested model; the aborting run keeps its route.
						const unsubscribe = f.session.subscribe(event => {
							if (event.type === "model_changed" && f.session.requestedModel?.id === expectedModel.id) {
								selectionReached.resolve();
							}
						});
						try {
							selecting = f.session.setModelTemporary(expectedModel, expectedEffort);
							await withTimeout(selectionReached.promise, 2_000, "the newer selection did not take over");
						} finally {
							unsubscribe();
							releaseMutation.resolve();
						}
					}
					releaseCredential.resolve("test-key");
					await aborting;
					await running;
					await f.session.waitForIdle();
					if (selecting) {
						await selecting;
						expect(f.session.agent.promptCacheKey).toBeUndefined();
						f.session.agent.promptCacheKey = expectedKey;
					}
					expect(f.requested.at(-1)).toBe(f.target.id);
					remove();
					await f.session.agent.prompt("an unrelated request after rollback");
					expect(f.requested.at(-1)).toBe(expectedModel.id);
					const next = f.calls.at(-1);
					expect(next?.options?.reasoning).toBe(expectedEffort);
					expect(next?.options?.promptCacheKey).toBe(expectedKey);
					expect(next?.context.systemPrompt?.join("\n")).toContain(expectedModel.id);
					expect(JSON.stringify(next?.context.messages)).not.toContain(pending);

					if (!newer) {
						const reopened = await f.reopen();
						expect(reopened.model?.id).toBe(f.target.id);
						expect(reopened.configuredThinkingLevel()).toBe(Effort.Low);
						expect(reopened.sessionManager.getSessionLocalModelChange()).toMatchObject({
							model: `${f.target.provider}/${f.target.id}`,
							role: PREWALK_MODEL_CHANGE_ROLE,
						});
						// Startup proposes the same arm, but replay sees that its handoff is already spent.
						expect(reopened.getPrewalkState()).toBeUndefined();
					}
				} finally {
					releaseFirst.resolve();
					releaseCredential.resolve("test-key");
					releaseMutation.resolve();
					remove();
					await running;
					await mutation;
					await selecting;
				}
			},
		);

		// `/new` and a new auto task end an explicit choice's ownership of the hand-off with no selection
		// (`SessionCommitPoint.endHandoffOwnership`): a tagged task that started before either one neither withdraws its
		// prewalk return nor records one after it.
		it.each([
			{ name: "a tagged task started before /new neither withdraws nor records after it", end: "new-session" },
			{
				name: "a tagged task started before a new auto task neither withdraws nor records after it",
				end: "auto-task",
			},
		] as const)("$name", async ({ end }) => {
			const nextTask = "summarize the sync engine for the changelog";
			const judgeReached = Promise.withResolvers<void>();
			const releaseJudge = Promise.withResolvers<void>();
			stubJudge([PREWALK, PREWALK, DIRECT], {
				request: nextTask,
				hold: releaseJudge.promise,
				requested: judgeReached.resolve,
			});
			const f = createFixture([...cycle(), done("independent request"), done("next task")], { auto: "on" });
			await f.session.prompt(TASK);
			expect(f.session.model?.id).toBe(f.target.id);
			const requestsBefore = f.requested.length;
			const modelChanges = () =>
				f.session.sessionManager
					.getEntries()
					.flatMap(entry => (entry.type === "model_change" ? [[entry.model, entry.role]] : []));
			const modelsBefore = modelChanges();
			const noticesBefore = [...f.notices];
			const independent = "independent work before a follow-up";
			const followUp = "start another planning task";
			const entered = Promise.withResolvers<void>();
			const release = Promise.withResolvers<void>();
			const credentialsEntered = Promise.withResolvers<Model>();
			const credentials = Promise.withResolvers<string>();
			let holdCredentials = false;
			const removeGate = f.session.agent.addBeforeModelCall(async context => {
				const messages = JSON.stringify(context.messages);
				if (messages.includes(followUp)) holdCredentials = true;
				else if (messages.includes(independent)) {
					entered.resolve();
					await release.promise;
				}
			});
			f.session.agent.getApiKey = model => () => {
				if (!holdCredentials) return "test-key";
				credentialsEntered.resolve(model);
				return credentials.promise;
			};
			const running = f.session.agent.prompt(independent);
			const tag = "bridge-msg-1";
			let next: Promise<boolean> | undefined;
			try {
				await withTimeout(entered.promise, 2_000, "the independent request did not reach its model gate");
				expect(await sendSessionUserInput(f.session, followUp, { tag, deliverAs: "followUp" })).toEqual({
					handled: "prompt",
				});
				release.resolve();
				const draftedModel = await withTimeout(
					credentialsEntered.promise,
					2_000,
					"the follow-up did not reach credentials",
				);
				// The tagged task's prewalk return committed and is journaled: until an end of ownership, a withdrawal
				// would put the handed-off model back.
				const planningChange = [`${f.primary.provider}/${f.primary.id}`, PREWALK_MODEL_CHANGE_ROLE];
				expect({
					drafted: draftedModel.id,
					requested: f.session.requestedModel?.id,
					delta: modelChanges().slice(modelsBefore.length),
				}).toEqual({ drafted: f.primary.id, requested: f.primary.id, delta: [planningChange] });
				// The interrupt stops the run before its request; the tagged follow-up is not withdrawn by it.
				const aborting = f.session.abort({ reason: USER_INTERRUPT_LABEL });
				credentials.resolve("test-key");
				await aborting;
				await running;
				await f.session.waitForIdle();
				expect(f.requested.slice(requestsBefore)).toEqual([f.target.id]);

				const state = () => ({
					requested: f.session.requestedModel?.id,
					effort: f.session.configuredThinkingLevel(),
					models: modelChanges(),
				});
				let atEnd: ReturnType<typeof state>;
				if (end === "new-session") {
					expect(await f.session.newSession()).toBe(true);
					atEnd = state();
					// /new took the tagged follow-up with the session it left.
					expect(f.session.withdrawQueued([tag], { forInterrupt: true }).withdrawn).toEqual([]);
				} else {
					// A new auto task starts: its judgment holds it before its run takes any queued input.
					next = f.session.prompt(nextTask);
					await withTimeout(judgeReached.promise, 2_000, "the new task did not reach its judgment");
					atEnd = state();
					// The withdrawal reaches the tagged follow-up the new task left queued.
					expect(f.session.withdrawQueued([tag], { forInterrupt: true }).withdrawn).toEqual([
						expect.objectContaining({ tag }),
					]);
				}
				for (let turn = 0; turn < 20; turn++) {
					const yielded = Promise.withResolvers<void>();
					setImmediate(yielded.resolve);
					await yielded.promise;
				}
				// No withdrawal of the prewalk return and no record of one: the session keeps the planning model the
				// return selected, at its effort.
				expect(state()).toEqual(atEnd);
				expect({ requested: atEnd.requested, effort: atEnd.effort }).toEqual({
					requested: f.primary.id,
					effort: Effort.High,
				});
				if (end === "auto-task") expect(atEnd.models).toEqual([...modelsBefore, planningChange]);
				expect(f.notices).toEqual(noticesBefore);
				if (next) {
					releaseJudge.resolve();
					await next;
					await f.session.waitForIdle();
					expect({
						request: f.requested.at(-1),
						followUpSent: f.contexts.at(-1)?.includes(followUp),
						now: state(),
					}).toEqual({ request: f.primary.id, followUpSent: false, now: atEnd });
				}
			} finally {
				release.resolve();
				credentials.resolve("test-key");
				releaseJudge.resolve();
				removeGate();
				if (f.session.isStreaming) await f.session.abort({ reason: USER_INTERRUPT_LABEL });
				await running;
				await next;
			}
		});

		it("P2: a withdrawal whose restored model a host resolver serves on another API does not put the inherited cache key on that API", async () => {
			stubJudge([PREWALK, PREWALK]);
			const f = await createSdkFixture([
				toolCall("todo", "todo", { op: "view" }),
				toolCall("write", "write", { path: "prewalk.txt", content: "fixed" }),
				done("handoff"),
				done("existing run"),
				done("next request"),
			]);
			await f.session.prompt(TASK);
			expect(f.session.model?.id).toBe(f.target.id);
			const inherited = f.session.sessionId;
			expect(await f.session.fork()).toBe(true);
			expect(f.session.sessionManager.getHeader()?.providerPromptCacheKey).toBe(inherited);

			const firstReached = Promise.withResolvers<void>();
			const releaseFirst = Promise.withResolvers<void>();
			const credentialReached = Promise.withResolvers<Model>();
			const releaseCredential = Promise.withResolvers<string>();
			const pending = "plan a separate fix for the stale lock";
			let holdCredential = false;
			const remove = f.session.agent.addBeforeModelCall(async context => {
				const request = JSON.stringify(context.messages);
				if (request.includes(pending)) holdCredential = true;
				else if (request.includes("independent work before cache rollback")) {
					firstReached.resolve();
					await releaseFirst.promise;
				}
			});
			f.session.agent.getApiKey = model => () => {
				if (!holdCredential) return "test-key";
				credentialReached.resolve(model);
				return releaseCredential.promise;
			};
			const running = f.session.agent.prompt("independent work before cache rollback");
			const tag = "bridge-msg-1";
			try {
				await withTimeout(firstReached.promise, 2_000, "the existing run did not reach its gate");
				expect(await sendSessionUserInput(f.session, pending, { tag, deliverAs: "followUp" })).toEqual({
					handled: "prompt",
				});
				releaseFirst.resolve();
				await withTimeout(credentialReached.promise, 2_000, "follow-up did not reach credentials");
				// The host's resolver serves the model the withdrawal restores on another API than the one whose cache
				// the inherited key names.
				f.session.agent.setModelResolver(model =>
					model.provider === f.target.provider && model.id === f.target.id
						? ({ ...model, api: "openai-completions" } as Model)
						: model,
				);
				expect(f.session.withdrawQueued([tag], { forInterrupt: true })).toEqual({
					withdrawn: [expect.objectContaining({ tag, state: "dequeued" })],
					taken: [],
				});
				const aborting = f.session.abort({ reason: USER_INTERRUPT_LABEL });
				releaseCredential.resolve("test-key");
				await aborting;
				await running;
				await f.session.waitForIdle();
				remove();
				await f.session.agent.prompt("an unrelated request after rollback");
				expect(f.requested.at(-1)).toBe(f.target.id);
				expect(f.session.model?.api).toBe("openai-completions");
				expect(f.calls.at(-1)?.options?.promptCacheKey).not.toBe(inherited);
			} finally {
				releaseFirst.resolve();
				releaseCredential.resolve("test-key");
				remove();
				await running;
			}
		});

		it("P2: a key the prewalk took while a host resolver served its model on another API is not restored on the requested route", async () => {
			stubJudge([PREWALK, PREWALK]);
			const f = await createSdkFixture([
				toolCall("todo", "todo", { op: "view" }),
				toolCall("write", "write", { path: "prewalk.txt", content: "fixed" }),
				done("handoff"),
				done("existing run"),
				done("next request"),
			]);
			await f.session.prompt(TASK);
			expect(f.session.model?.id).toBe(f.target.id);
			const inherited = f.session.sessionId;
			expect(await f.session.fork()).toBe(true);
			expect(f.session.sessionManager.getHeader()?.providerPromptCacheKey).toBe(inherited);

			const firstReached = Promise.withResolvers<void>();
			const releaseFirst = Promise.withResolvers<void>();
			const credentialReached = Promise.withResolvers<Model>();
			const releaseCredential = Promise.withResolvers<string>();
			const pending = "plan a separate fix for the stale lock";
			let holdCredential = false;
			const remove = f.session.agent.addBeforeModelCall(async context => {
				const request = JSON.stringify(context.messages);
				if (request.includes(pending)) holdCredential = true;
				else if (request.includes("independent work before cache rollback")) {
					firstReached.resolve();
					await releaseFirst.promise;
				}
			});
			f.session.agent.getApiKey = model => () => {
				if (!holdCredential) return "test-key";
				credentialReached.resolve(model);
				return releaseCredential.promise;
			};
			const running = f.session.agent.prompt("independent work before cache rollback");
			const tag = "bridge-msg-1";
			try {
				await withTimeout(firstReached.promise, 2_000, "the existing run did not reach its gate");
				// The host's resolver serves the target on another API, and the agent adopts it: the inherited key is
				// on that route when the follow-up's prewalk takes it.
				f.session.agent.setModelResolver(model =>
					model.provider === f.target.provider && model.id === f.target.id
						? ({ ...model, api: "openai-completions" } as Model)
						: model,
				);
				const serving = f.session.model;
				if (!serving) throw new Error("Expected the serving model");
				f.session.agent.setModel(serving);
				expect(f.session.model?.api).toBe("openai-completions");
				expect(f.session.agent.promptCacheKey).toBe(inherited);
				expect(await sendSessionUserInput(f.session, pending, { tag, deliverAs: "followUp" })).toEqual({
					handled: "prompt",
				});
				releaseFirst.resolve();
				await withTimeout(credentialReached.promise, 2_000, "follow-up did not reach credentials");
				// The resolver goes away: the withdrawal restores the requested target on its catalog API.
				f.session.agent.setModelResolver(model => model);
				expect(f.session.withdrawQueued([tag], { forInterrupt: true })).toEqual({
					withdrawn: [expect.objectContaining({ tag, state: "dequeued" })],
					taken: [],
				});
				const aborting = f.session.abort({ reason: USER_INTERRUPT_LABEL });
				releaseCredential.resolve("test-key");
				await aborting;
				await running;
				await f.session.waitForIdle();
				remove();
				await f.session.agent.prompt("an unrelated request after rollback");
				expect(f.requested.at(-1)).toBe(f.target.id);
				expect(f.session.model?.api).toBe(f.target.api);
				expect(f.calls.at(-1)?.options?.promptCacheKey).not.toBe(inherited);
			} finally {
				releaseFirst.resolve();
				releaseCredential.resolve("test-key");
				remove();
				await running;
			}
		});

		it("a later positive task plans on the planning model and hands off again", async () => {
			stubJudge([PREWALK, PREWALK]);
			const f = createFixture([...cycle(), ...cycle()], { auto: "on" });
			await f.session.prompt("task one");
			const boundary = f.requested.length;

			await f.session.prompt("task two");

			expect(f.requested.slice(boundary)).toEqual([f.primary.id, f.primary.id, f.target.id]);
			expect(f.nudges[boundary]).toContain("prewalk-plan");
		});

		it("a tagged replacement plans on the planning model and hands off again after claiming its run", async () => {
			stubJudge([PREWALK, PREWALK]);
			const f = createFixture([...cycle(), ...cycle()], { auto: "on" });
			await f.session.prompt("task one");
			const boundary = f.requested.length;

			expect(await sendSessionUserInput(f.session, "task two", { tag: "bridge-msg-1" })).toEqual({
				handled: "prompt",
			});

			expect(f.requested.slice(boundary)).toEqual([f.primary.id, f.primary.id, f.target.id]);
			expect(f.efforts[boundary]).toBe(Effort.High);
			expect(f.nudges[boundary]?.filter(nudge => nudge === "prewalk-plan")).toHaveLength(1);
			expect(f.contexts[boundary]).toContain("task two");
		});

		it("drops an auto arm its task never used and judges the next task afresh", async () => {
			const calls = stubJudge([PREWALK, PRIMARY]);
			const f = createFixture([{ content: ["plan only"] }, { content: ["still planning"] }, done("two")], {
				auto: "on",
			});
			await f.session.prompt(TASK);
			expect(f.session.getPrewalkState()?.target.id).toBe(f.target.id);

			await f.session.prompt("now fix the lock race");

			expect(asked(calls)).toHaveLength(2);
			expect(f.session.getPrewalkState()).toBeUndefined();
			// Only the dropped arm's plan nudge is withdrawn; delivered continuations stay in history.
			expect(f.nudges.at(-1)).not.toContain("prewalk-plan");
		});

		it.each([
			["another model", "other"],
			["the handoff model again", "target"],
		] as const)("an explicit selection of %s after the handoff keeps the session there", async (_label, pick) => {
			stubJudge([PREWALK, DIRECT]);
			const f = createFixture([...cycle(), done("two")], { auto: "on" });
			await f.session.prompt("task one");
			const manual = pick === "other" ? modelOrThrow("claude-opus-4-6") : f.target;
			await f.session.setModel(manual);

			await f.session.prompt("task two");

			expect(f.requested.at(-1)).toBe(manual.id);
		});

		it("an explicit effort selection after the handoff keeps the model and effort the user chose", async () => {
			stubJudge([PREWALK, DIRECT]);
			const f = createFixture([...cycle(), done("two")], { auto: "on" });
			await f.session.prompt("task one");
			f.session.setThinkingLevel(Effort.Medium);

			await f.session.prompt("task two");

			expect(f.requested.at(-1)).toBe(f.target.id);
			expect(f.efforts.at(-1)).toBe(Effort.Medium);
		});

		it("never restores a handoff that /prewalk made", async () => {
			stubJudge([DIRECT]);
			const f = createFixture([...cycle(), done("two")], { auto: "on" });
			expect(f.session.armPrewalk(f.target, Effort.Low)).toBe(true);
			await f.session.prompt("task one");
			expect(f.session.model?.id).toBe(f.target.id);

			await f.session.prompt("task two");

			expect(f.requested.at(-1)).toBe(f.target.id);
		});

		/** `model` on an API it is not on: the catalog's description of its selector on another API. */
		function onAnotherApi(model: Model): Model {
			return {
				...model,
				api: model.api === "openai-completions" ? "anthropic-messages" : "openai-completions",
			} as Model;
		}

		it("/prewalk for the armed target's model resolved on another API is not the armed target", async () => {
			const f = createFixture([]);
			expect(f.session.armPrewalk(f.target, Effort.Low)).toBe(true);
			// The catalog re-described the selector on another API; the armed handoff would still serve the first row.
			const reResolved = onAnotherApi(f.target);
			expect(f.session.armPrewalk(reResolved, Effort.Low)).toBe(false);
		});

		it("a restart toward the armed target's model resolved on another API is rejected before the model changes", async () => {
			const f = createFixture([]);
			expect(f.session.armPrewalk(f.target, Effort.Low)).toBe(true);
			const reResolved = onAnotherApi(f.target);
			expect(await f.session.restartPrewalk(f.primary, undefined, reResolved, Effort.Low)).toBe("rejected");
			expect(f.session.model?.id).toBe(f.primary.id);
		});

		// A restart restores the planning model, as a hand-off's return does: both carry the API provenance its
		// chooser gave it, so a discovery that re-describes the selector does not move the restored model.
		it("keeps the host's API on the planning model a restart restores", async () => {
			const hostApi = "openai-completions" as const;
			const f = createFixture([], { primaryApi: hostApi, rebindModelAfterDiscovery: true });
			expect(f.session.requestedModel?.api).toBe(hostApi);
			// The catalog agrees with the host's API when the restart restores the planning model, so only the
			// provenance the restore carries tells the two apart later.
			f.setCatalogApi(f.primary, hostApi);
			expect(await f.session.restartPrewalk(f.primary, undefined, f.target, undefined)).toBe("armed");
			expect(f.session.requestedModel?.api).toBe(hostApi);
			// Discovery lands the catalog back on the row the host chose against: the chooser's API stays.
			f.setCatalogApi(f.primary, undefined);
			await f.landDiscovery();
			expect(f.session.requestedModel?.api).toBe(hostApi);
		});

		it("a prewalk from a model to the same model on another API is a handoff, not a no-op", async () => {
			const f = createFixture([]);
			const otherApi = onAnotherApi(f.primary);
			const level = f.session.configuredThinkingLevel();
			// Control: the same model on the same API is a no-op.
			expect(f.session.armPrewalk(f.primary, level)).toBe(false);
			expect(f.session.armPrewalk(otherApi, level)).toBe(true);
		});

		it("a prewalk from a model to the same model pinned to an upstream is a handoff, not a no-op", async () => {
			const f = createFixture([]);
			const level = f.session.configuredThinkingLevel();
			// The same provider, id and API through an aggregator, pinned to one upstream: another route.
			const pinned = {
				...f.primary,
				baseUrl: "https://openrouter.ai/api/v1",
				compat: { ...f.primary.compat, openRouterRouting: { only: ["amazon-bedrock"] } },
			} as Model;
			expect(f.session.armPrewalk(pinned, level)).toBe(true);
		});

		it("/new returns an auto handoff to its planning model", async () => {
			stubJudge([PREWALK]);
			const f = createFixture(cycle(), { auto: "on" });
			await f.session.prompt(TASK);
			expect(f.session.model?.id).toBe(f.target.id);

			expect(await f.session.newSession()).toBe(true);

			expect(f.session.model?.id).toBe(f.primary.id);
			expect(f.session.configuredThinkingLevel()).toBe(Effort.High);
		});

		it("suggest never moves models, even over an earlier auto handoff", async () => {
			stubJudge([PREWALK, PRIMARY]);
			const f = createFixture([...cycle(), done("two")], { auto: "on" });
			await f.session.prompt(TASK);
			expect(f.session.model?.id).toBe(f.target.id);

			cfgPrewalkAuto.override(f.settings, "suggest");
			await f.session.prompt("what races in the cache layer?");

			expect(f.requested.at(-1)).toBe(f.target.id);
			expect(f.notices.at(-1)).toBe("Auto-prewalk: primary (prewalk 0.10)");
		});
	});

	describe("manual control", () => {
		it("leaves a configured arm untouched: no judgment, no retargeting", async () => {
			const calls = stubJudge([PREWALK]);
			const configured = modelOrThrow("claude-opus-4-6");
			const f = createFixture(cycle(), { auto: "on", startupArm: configured });

			await f.session.prompt(TASK);

			expect(asked(calls)).toHaveLength(0);
			expect(f.requested).toEqual([f.primary.id, f.primary.id, configured.id]);
		});

		it("an explicit /prewalk takes over a pending auto arm, so the next task keeps it", async () => {
			const calls = stubJudge([PREWALK]);
			const f = createFixture(
				[{ content: ["plan only"] }, { content: ["still planning"] }, ...cycle(), done("three")],
				{ auto: "on" },
			);
			await f.session.prompt(TASK);

			expect(f.session.armPrewalk(f.target, Effort.Low)).toBe(true);
			await f.session.prompt("go ahead");
			expect(f.session.model?.id).toBe(f.target.id);
			await f.session.prompt("task three");

			expect(asked(calls)).toHaveLength(2);
			expect(f.requested.at(-1)).toBe(f.target.id);
		});

		it("/prewalk off keeps auto-prewalk out of the session until /new", async () => {
			const calls = stubJudge([PREWALK]);
			const f = createFixture([done("one"), ...cycle()], { auto: "on" });
			expect(await executeBuiltinSlashCommand("/prewalk off", { ctx: f.ctx })).toBe(true);

			await f.session.prompt(TASK);
			expect(asked(calls)).toHaveLength(0);

			expect(await f.session.newSession()).toBe(true);
			const boundary = f.requested.length;
			await f.session.prompt(TASK);

			expect(asked(calls)).toHaveLength(1);
			expect(f.requested.slice(boundary)).toEqual([f.primary.id, f.primary.id, f.target.id]);
		});

		it("--no-prewalk keeps auto-prewalk out of the startup session only", async () => {
			const calls = stubJudge([PREWALK]);
			const f = createFixture([done("one"), ...cycle()], { auto: "on", suppressAutoPrewalk: true });

			await f.session.prompt(TASK);
			expect(asked(calls)).toHaveLength(0);

			expect(await f.session.newSession()).toBe(true);
			const boundary = f.requested.length;
			await f.session.prompt(TASK);

			expect(f.requested.slice(boundary)).toEqual([f.primary.id, f.primary.id, f.target.id]);
		});
	});

	/**
	 * A hand-off puts the planning model aside, and the catalog may agree with a chosen API while the hand-off runs.
	 * The restore must put the model's API provenance back with the model, or the next discovery landing moves a
	 * chosen API to whatever row the catalog carries by then.
	 */
	describe("API provenance across a handoff", () => {
		/** An API the bundled rows are not on, so the catalog and a chooser can disagree about a selector. */
		const OTHER_API = "openai-completions" as const;

		it("keeps the host's API on the planning model the next task returns to", async () => {
			stubJudge([PREWALK, DIRECT]);
			const f = createFixture([...cycle(), done("two")], {
				auto: "on",
				primaryApi: OTHER_API,
				rebindModelAfterDiscovery: true,
			});
			// The host chose the primary on an API the catalog does not list for its selector.
			expect(f.session.requestedModel?.api).toBe(OTHER_API);

			await f.session.prompt("task one");
			expect(f.session.model?.id).toBe(f.target.id);

			// The catalog agrees with the host's API while the hand-off runs.
			f.setCatalogApi(f.primary, OTHER_API);
			await f.session.prompt("task two");
			expect(f.session.requestedModel?.id).toBe(f.primary.id);

			// Discovery lands the catalog back on the row the host chose against.
			f.setCatalogApi(f.primary, undefined);
			await f.landDiscovery();

			expect(f.session.requestedModel?.id).toBe(f.primary.id);
			expect(f.session.requestedModel?.api).toBe(OTHER_API);
		});

		it("keeps the handoff target's API when a tagged follow-up's restore is withdrawn", async () => {
			stubJudge([PREWALK, PREWALK]);
			const f = createFixture([...cycle(), done("independent request"), ...cycle()], {
				auto: "on",
				rebindModelAfterDiscovery: true,
				beforeStream: async () => {
					// The arm has resolved its target from the catalog and the hand-off has not taken it yet: the
					// catalog moves that selector to another API, so the target's API is the arm's own from here.
					if (f.requested.length === 1) f.setCatalogApi(f.target, OTHER_API);
				},
			});
			await f.session.prompt(TASK);
			expect(f.session.model?.id).toBe(f.target.id);
			expect(f.session.requestedModel?.api).toBe(f.target.api);

			// The catalog agrees with the target again while the tagged follow-up runs.
			f.setCatalogApi(f.target, undefined);
			const independent = "independent work before a follow-up";
			const followUp = "start another planning task";
			const entered = Promise.withResolvers<void>();
			const release = Promise.withResolvers<void>();
			const credentialsEntered = Promise.withResolvers<Model>();
			const credentials = Promise.withResolvers<string>();
			let holdCredentials = false;
			const removeGate = f.session.agent.addBeforeModelCall(async context => {
				const messages = JSON.stringify(context.messages);
				if (messages.includes(followUp)) holdCredentials = true;
				else if (messages.includes(independent)) {
					entered.resolve();
					await release.promise;
				}
			});
			f.session.agent.getApiKey = model => () => {
				if (!holdCredentials) return "test-key";
				credentialsEntered.resolve(model);
				return credentials.promise;
			};
			const running = f.session.agent.prompt(independent);
			const tag = "bridge-msg-1";
			try {
				await withTimeout(entered.promise, 2_000, "the independent request did not reach its model gate");
				expect(await sendSessionUserInput(f.session, followUp, { tag, deliverAs: "followUp" })).toEqual({
					handled: "prompt",
				});
				release.resolve();
				await withTimeout(credentialsEntered.promise, 2_000, "the follow-up did not reach credentials");
				expect(f.session.requestedModel?.id).toBe(f.primary.id);
				const result = f.session.withdrawQueued([tag], { forInterrupt: true });
				const aborting = f.session.abort({ reason: USER_INTERRUPT_LABEL });
				credentials.resolve("test-key");
				await aborting;
				await running;
				await f.session.waitForIdle();
				expect(result?.withdrawn).toEqual([expect.objectContaining({ state: "dequeued" })]);
				expect(f.session.requestedModel?.id).toBe(f.target.id);

				// Discovery lands the catalog back on the row the arm's target disagreed with.
				f.setCatalogApi(f.target, OTHER_API);
				await f.landDiscovery();

				expect(f.session.requestedModel?.id).toBe(f.target.id);
				expect(f.session.requestedModel?.api).toBe(f.target.api);
			} finally {
				release.resolve();
				credentials.resolve("test-key");
				removeGate();
				if (f.session.isStreaming) await f.session.abort({ reason: USER_INTERRUPT_LABEL });
				await running;
			}
		});

		it("control: a catalog-sourced API still follows the catalog after a handoff's return", async () => {
			stubJudge([PREWALK, DIRECT]);
			const f = createFixture([...cycle(), done("two")], { auto: "on", rebindModelAfterDiscovery: true });
			await f.session.prompt("task one");
			expect(f.session.model?.id).toBe(f.target.id);

			await f.session.prompt("task two");
			expect(f.session.requestedModel?.id).toBe(f.primary.id);
			expect(f.session.requestedModel?.api).toBe(f.primary.api);

			// Nobody chose this model's API, so the re-described row is the one to follow.
			f.setCatalogApi(f.primary, OTHER_API);
			await f.landDiscovery();

			expect(f.session.requestedModel?.api).toBe(OTHER_API);
		});

		it("keeps the host's API when a tagged follow-up's return to the planning model commits", async () => {
			stubJudge([PREWALK, DIRECT]);
			const f = createFixture([...cycle(), done("independent request"), done("follow-up")], {
				auto: "on",
				primaryApi: OTHER_API,
				rebindModelAfterDiscovery: true,
			});
			await f.session.prompt(TASK);
			expect(f.session.model?.id).toBe(f.target.id);

			// The catalog agrees with the host's API while the hand-off runs.
			f.setCatalogApi(f.primary, OTHER_API);
			const independent = "independent work before a follow-up";
			const followUp = "start another planning task";
			const entered = Promise.withResolvers<void>();
			const release = Promise.withResolvers<void>();
			const credentialsEntered = Promise.withResolvers<Model>();
			const credentials = Promise.withResolvers<string>();
			let holdCredentials = false;
			const removeGate = f.session.agent.addBeforeModelCall(async context => {
				const messages = JSON.stringify(context.messages);
				if (messages.includes(followUp)) holdCredentials = true;
				else if (messages.includes(independent)) {
					entered.resolve();
					await release.promise;
				}
			});
			f.session.agent.getApiKey = model => () => {
				if (!holdCredentials) return "test-key";
				credentialsEntered.resolve(model);
				return credentials.promise;
			};
			const running = f.session.agent.prompt(independent);
			try {
				await withTimeout(entered.promise, 2_000, "the independent request did not reach its model gate");
				expect(
					await sendSessionUserInput(f.session, followUp, { tag: "bridge-msg-1", deliverAs: "followUp" }),
				).toEqual({ handled: "prompt" });
				release.resolve();
				await withTimeout(credentialsEntered.promise, 2_000, "the follow-up did not reach credentials");
				// The follow-up is delivered, so the return to the planning model commits.
				credentials.resolve("test-key");
				await running;
				await f.session.waitForIdle();
				expect(f.session.requestedModel?.id).toBe(f.primary.id);

				// Discovery lands the catalog back on the row the host chose against.
				f.setCatalogApi(f.primary, undefined);
				await f.landDiscovery();

				expect(f.session.requestedModel?.id).toBe(f.primary.id);
				expect(f.session.requestedModel?.api).toBe(OTHER_API);
			} finally {
				release.resolve();
				credentials.resolve("test-key");
				removeGate();
				if (f.session.isStreaming) await f.session.abort({ reason: USER_INTERRUPT_LABEL });
				await running;
			}
		});

		it("keeps the host's API when discovery lands inside the restoring write", async () => {
			stubJudge([PREWALK, DIRECT]);
			const f = createFixture([...cycle(), done("two")], {
				auto: "on",
				primaryApi: OTHER_API,
				rebindModelAfterDiscovery: true,
			});
			await f.session.prompt("task one");
			expect(f.session.model?.id).toBe(f.target.id);

			// The catalog agrees with the host's API while the hand-off runs.
			f.setCatalogApi(f.primary, OTHER_API);
			let landedInsideWrite = false;
			const unsubscribe = f.session.subscribe(event => {
				if (event.type !== "model_changed" || landedInsideWrite) return;
				if (f.session.requestedModel?.id !== f.primary.id) return;
				// The restoring write has written the planning model and has not returned yet: the catalog moves
				// back and a discovery pass lands from this very `model_changed`.
				landedInsideWrite = true;
				f.setCatalogApi(f.primary, undefined);
				void f.landDiscovery();
			});
			try {
				await f.session.prompt("task two");
			} finally {
				unsubscribe();
			}

			expect(landedInsideWrite).toBe(true);
			expect(f.session.requestedModel?.id).toBe(f.primary.id);
			expect(f.session.requestedModel?.api).toBe(OTHER_API);
		});
	});

	/**
	 * Which route a hand-off owns. The selector names a model, not a route: the same selector on another API is
	 * another route, so a session there is not where the hand-off put it, at startup or while it runs.
	 */
	describe("handoff route identity", () => {
		const OTHER_API = "openai-completions" as const;
		const onOtherApi = (model: Model): Model => ({ ...model, api: OTHER_API }) as Model;

		it("keeps a revived handoff armed when the session resumed on another API of its target's selector", async () => {
			const armed = onOtherApi(modelOrThrow("claude-sonnet-4-5"));
			const f = createFixture([], { startupArm: armed, recordedHandoff: armed });

			// The journal recorded this selector, but the session resumed on the catalog's route for it, not the
			// armed one: the hand-off never happened here, so the arm stands.
			expect(f.session.model?.api).toBe(f.primary.api);
			expect(f.session.getPrewalkState()?.target.api).toBe(OTHER_API);
		});

		it("control: a revived handoff whose own route the session resumed on is still spent", async () => {
			const armed = onOtherApi(modelOrThrow("claude-sonnet-4-5"));
			const f = createFixture([], { primaryApi: OTHER_API, startupArm: armed, recordedHandoff: armed });

			expect(f.session.model?.api).toBe(OTHER_API);
			expect(f.session.getPrewalkState()).toBeUndefined();
		});

		it("leaves the next task on a handoff target discovery moved to another API", async () => {
			stubJudge([PREWALK, DIRECT]);
			const f = createFixture([...cycle(), done("two")], { auto: "on", rebindModelAfterDiscovery: true });
			await f.session.prompt("task one");
			expect(f.session.model?.id).toBe(f.target.id);

			// Discovery re-describes the target's selector onto another API: another route, which this hand-off
			// never chose and the session now serves.
			f.setCatalogApi(f.target, OTHER_API);
			await f.landDiscovery();
			expect(f.session.requestedModel?.api).toBe(OTHER_API);

			await f.session.prompt("task two");

			expect(f.session.requestedModel?.id).toBe(f.target.id);
			expect(f.session.requestedModel?.api).toBe(OTHER_API);
			expect(f.requested.at(-1)).toBe(f.target.id);
		});

		it("control: the next task still returns to its planning model after a catalog re-description that keeps the route", async () => {
			stubJudge([PREWALK, DIRECT]);
			const f = createFixture([...cycle(), done("two")], { auto: "on", rebindModelAfterDiscovery: true });
			await f.session.prompt("task one");
			expect(f.session.model?.id).toBe(f.target.id);

			// The same route, re-described: a smaller context window, which route identity does not read.
			f.setCatalogContextWindow(f.target, 123_456);
			await f.landDiscovery();
			expect(f.session.requestedModel?.contextWindow).toBe(123_456);

			await f.session.prompt("task two");

			expect(f.session.requestedModel?.id).toBe(f.primary.id);
			expect(f.requested.at(-1)).toBe(f.primary.id);
		});

		it("leaves the next task alone while a fallback serves the handoff target's requested route", async () => {
			stubJudge([PREWALK, DIRECT]);
			const f = createFixture([...cycle(), done("two")], { auto: "on" });
			await f.session.prompt("task one");
			expect(f.session.requestedModel?.id).toBe(f.target.id);

			// What a router does between runs when the hand-off target cannot serve: the target stays requested
			// while another route serves.
			const fallback = modelOrThrow("claude-opus-4-6");
			f.session.agent.setModel(fallback);
			expect(f.session.model?.id).toBe(fallback.id);

			await f.session.prompt("task two");

			expect(f.session.requestedModel?.id).toBe(f.target.id);
			expect(f.requested.at(-1)).toBe(f.target.id);
		});

		it("control: the next task returns to its planning model while the handoff target's own route serves", async () => {
			stubJudge([PREWALK, DIRECT]);
			const f = createFixture([...cycle(), done("two")], { auto: "on" });
			await f.session.prompt("task one");
			expect(f.session.requestedModel?.id).toBe(f.target.id);

			// The same write, with the route the hand-off chose: the lever is the route, not the write.
			f.session.agent.setModel(f.target);
			expect(f.session.model?.id).toBe(f.target.id);

			await f.session.prompt("task two");

			expect(f.session.requestedModel?.id).toBe(f.primary.id);
			expect(f.requested.at(-1)).toBe(f.primary.id);
		});

		it("returns the next task to its planning model after a handoff a resolver served on another API", async () => {
			stubJudge([PREWALK, DIRECT]);
			const f = createFixture([...cycle(), done("two")], { auto: "on" });
			// The host serves this target on another API on purpose, from before the hand-off takes it.
			f.session.agent.setModelResolver(model =>
				model.provider === f.target.provider && model.id === f.target.id
					? ({ ...model, api: OTHER_API } as Model)
					: model,
			);

			await f.session.prompt("task one");
			// The hand-off succeeded: it asked for the catalog row and got the resolver's route for it.
			expect(f.session.requestedModel?.id).toBe(f.target.id);
			expect(f.session.requestedModel?.api).toBe(f.target.api);
			expect(f.session.model?.api).toBe(OTHER_API);

			await f.session.prompt("task two");

			expect(f.session.requestedModel?.id).toBe(f.primary.id);
			expect(f.requested.at(-1)).toBe(f.primary.id);
		});

		it("returns the next task to its planning model when preparing the target changes the resolver's answer", async () => {
			stubJudge([PREWALK, DIRECT]);
			// The window a backend reports for this target only once it is up, which no catalog row carries.
			const LOADED_WINDOW = 987_654;
			const f = createFixture([...cycle(), done("two")], {
				auto: "on",
				prepareModel: model =>
					model.provider === f.target.provider && model.id === f.target.id
						? ({ ...model, contextWindow: LOADED_WINDOW } as Model)
						: model,
			});
			// The host picks the API from the window it is given: the catalog row keeps its own API, the model as
			// prepared goes to the other one. Nothing can predict that from the row.
			f.session.agent.setModelResolver(model =>
				model.contextWindow === LOADED_WINDOW ? ({ ...model, api: OTHER_API } as Model) : model,
			);

			await f.session.prompt("task one");
			// The hand-off succeeded on the route its prepared target resolved to.
			expect(f.session.requestedModel?.id).toBe(f.target.id);
			expect(f.session.requestedModel?.contextWindow).toBe(LOADED_WINDOW);
			expect(f.session.model?.api).toBe(OTHER_API);

			await f.session.prompt("task two");

			expect(f.session.requestedModel?.id).toBe(f.primary.id);
			expect(f.requested.at(-1)).toBe(f.primary.id);
		});
	});

	it("never judges a subagent's tasks", async () => {
		const calls = stubJudge([PREWALK]);
		const f = createFixture([done("one"), done("two")], { auto: "on", agentKind: "sub" });

		await f.session.prompt("task one");
		await f.session.prompt("task two");

		expect(asked(calls)).toHaveLength(0);
		expect(f.requested).toEqual([f.primary.id, f.primary.id]);
	});
});
