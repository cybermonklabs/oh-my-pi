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
import type { SendUserInputResult } from "@oh-my-pi/pi-coding-agent/extensibility/extensions/types";
import type { InteractiveModeContext } from "@oh-my-pi/pi-coding-agent/modes/types";
import { createAgentSession } from "@oh-my-pi/pi-coding-agent/sdk";
import { AgentSession } from "@oh-my-pi/pi-coding-agent/session/agent-session";
import type { AuthStorage } from "@oh-my-pi/pi-coding-agent/session/auth-storage";
import { convertToLlm, USER_INTERRUPT_LABEL } from "@oh-my-pi/pi-coding-agent/session/messages";
import { PREWALK_MODEL_CHANGE_ROLE } from "@oh-my-pi/pi-coding-agent/session/session-entries";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import { SessionMaintenance } from "@oh-my-pi/pi-coding-agent/session/session-maintenance";
import { cfgPrewalkAuto } from "@oh-my-pi/pi-coding-agent/session/settings";
import { EAGER_TODO_PRELUDE_MESSAGE_TYPE } from "@oh-my-pi/pi-coding-agent/session/todo-tracker";
import { executeBuiltinSlashCommand } from "@oh-my-pi/pi-coding-agent/slash-commands/builtin-registry";
import type { ConfiguredThinkingLevel } from "@oh-my-pi/pi-tui/thinking";
import { TempDir, withTimeout } from "@oh-my-pi/pi-utils";
import * as snapcompact from "@oh-my-pi/snapcompact";
import { createInMemoryAuthStorage } from "./helpers/agent-session-setup";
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

	function toolCall(id: string, name: string): MockResponse {
		return { content: [{ type: "toolCall", id, name, arguments: {} }], stopReason: "toolUse" };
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
	function stubJudge(replies: Reply[] = [], gate?: { hold: Promise<void>; requested: () => void }): JudgeCall[] {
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
				if (gate) {
					gate.requested();
					await gate.hold;
				}
				const reply = replies.shift() ?? DIRECT;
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
		persist?: boolean;
		/** `todo.eager`, which adds a first-turn reminder before the judge answers. */
		todoEager?: "preferred" | "always";
		beforeStream?: (context: Context, options?: SimpleStreamOptions) => Promise<void>;
	}

	function createFixture(responses: MockResponse[], options: FixtureOptions = {}) {
		const primary = modelOrThrow("claude-sonnet-4-5");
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
		const created = new AgentSession({
			agent,
			sessionManager: options.persist
				? SessionManager.create(tempDir.path(), tempDir.join("sessions"))
				: SessionManager.inMemory(tempDir.path()),
			settings,
			modelRegistry,
			toolRegistry,
			thinkingLevel: Effort.High,
			prewalk: startupTarget ? { target: startupTarget, thinkingLevel: Effort.Low } : undefined,
			agentKind: options.agentKind,
			suppressAutoPrewalk: options.suppressAutoPrewalk,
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
			authStorage,
			primary,
			target,
			requested,
			efforts,
			nudges,
			customs,
			contexts,
			notices,
			ctx,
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
	});

	describe("one task at a time", () => {
		function waitForTaggedSetup(
			ready: Promise<void>,
			sending: Promise<SendUserInputResult>,
			stage: string,
		): Promise<void> {
			return withTimeout(
				Promise.race([
					ready,
					sending.then(result => {
						throw new Error(`Tagged input returned ${result.handled} before reaching ${stage}`);
					}),
				]),
				2_000,
				`Tagged input did not reach ${stage}`,
			);
		}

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

			await f.session.prompt("task two");

			expect(asked(calls).at(-1)?.model).toBe(f.primary.id);
			expect(f.requested.at(-1)).toBe(f.primary.id);
			expect(f.efforts.at(-1)).toBe(Effort.High);
			expect(f.session.getPrewalkState()).toBeUndefined();
		});

		it.each([
			{
				name: "keeps the previous handed-off model when a tagged replacement is withdrawn",
				handoff: true,
				resume: false,
			},
			{
				name: "keeps the previous unused arm when a tagged replacement is withdrawn",
				handoff: false,
				resume: false,
			},
			{
				name: "resumes the handed-off model and effort after withdrawing the next task",
				handoff: true,
				resume: true,
			},
		])("$name", async ({ handoff, resume }) => {
			stubJudge([PREWALK, PREWALK]);
			const responses = handoff ? cycle() : [done("plan only"), done("still planning")];
			const f = createFixture([...responses, done("independent request")], { auto: "on", persist: resume });
			await f.session.prompt(TASK);
			const originalModel = handoff ? f.target.id : f.primary.id;
			const originalEffort = handoff ? Effort.Low : Effort.High;
			const originalArm = f.session.getPrewalkState();
			expect(f.session.model?.id).toBe(originalModel);
			expect(originalArm?.target.id).toBe(handoff ? undefined : f.target.id);
			const requestsBefore = f.requested.length;
			const journal = () =>
				f.session.sessionManager
					.getEntries()
					.filter(entry => entry.type === "model_change" || entry.type === "thinking_level_change");
			const entriesBefore = journal();
			const noticesBefore = [...f.notices];
			const entered = Promise.withResolvers<void>();
			const release = Promise.withResolvers<void>();
			const maintenance = vi
				.spyOn(SessionMaintenance.prototype, "runPrePromptCompactionIfNeeded")
				.mockImplementationOnce(async () => {
					entered.resolve();
					await release.promise;
				});
			const followUp = "Replace the earlier task";
			const tag = "bridge-msg-1";
			const modelChanges: Array<{
				model: string | undefined;
				configured: ConfiguredThinkingLevel | undefined;
				effective: AgentSession["thinkingLevel"];
			}> = [];
			const unsubscribe = f.session.subscribe(event => {
				if (event.type !== "model_changed") return;
				modelChanges.push({
					model: f.session.model?.id,
					configured: f.session.configuredThinkingLevel(),
					effective: f.session.thinkingLevel,
				});
			});
			const sending = sendSessionUserInput(f.session, followUp, { tag });
			try {
				await waitForTaggedSetup(entered.promise, sending, "pre-prompt maintenance");
				expect(f.session.model?.id).toBe(f.primary.id);
				expect(f.session.withdrawQueued([tag]).withdrawn).toEqual([
					expect.objectContaining({ state: "admitting" }),
				]);
				expect(f.session.model?.id).toBe(originalModel);
				expect(f.session.configuredThinkingLevel()).toBe(originalEffort);
				if (handoff) {
					expect(modelChanges.at(-1)).toEqual({
						model: originalModel,
						configured: originalEffort,
						effective: originalEffort,
					});
				}
				release.resolve();
				expect(await sending).toEqual({ handled: "withdrawn" });
				expect(f.requested).toHaveLength(requestsBefore);
				expect(f.session.model?.id).toBe(originalModel);
				expect(f.session.configuredThinkingLevel()).toBe(originalEffort);
				expect(f.session.getPrewalkState()).toBe(originalArm);
				const entries = journal();
				expect(f.notices).toEqual(noticesBefore);
				await f.session.agent.prompt("independent request");
				expect(f.requested.at(requestsBefore)).toBe(originalModel);
				expect(f.efforts.at(requestsBefore)).toBe(originalEffort);
				expect(f.contexts.at(requestsBefore)).not.toContain(followUp);
				expect(f.nudges.at(requestsBefore)?.filter(nudge => nudge === "prewalk-plan")).toHaveLength(
					handoff ? 0 : 1,
				);
				expect(f.session.messages.some(message => "tag" in message && message.tag === tag)).toBe(false);
				expect(
					f.session.sessionManager
						.getEntries()
						.some(entry => entry.type === "message" && "tag" in entry.message && entry.message.tag === tag),
				).toBe(false);
				if (resume) {
					const file = f.session.sessionManager.getSessionFile();
					if (!file) throw new Error("Expected a persisted session");
					await f.session.sessionManager.flush();
					await f.session.dispose();
					session = undefined;
					const reopened = await createAgentSession({
						cwd: tempDir.path(),
						agentDir: tempDir.path(),
						authStorage: f.authStorage,
						modelRegistry: f.modelRegistry,
						sessionManager: await SessionManager.open(file, tempDir.join("startup")),
						settings: f.settings,
						prewalk: { target: f.target, thinkingLevel: Effort.Low },
						disableExtensionDiscovery: true,
						skills: [],
						contextFiles: [],
						promptTemplates: [],
						slashCommands: [],
						enableMCP: false,
						enableLsp: false,
						skipPythonPreflight: true,
					});
					session = reopened.session;
					expect(session.model?.id).toBe(f.target.id);
					expect(session.configuredThinkingLevel()).toBe(Effort.Low);
					expect(session.getPrewalkState()).toBeUndefined();
					expect(session.messages.some(message => "tag" in message && message.tag === tag)).toBe(false);
				}
				expect(entries.slice(0, entriesBefore.length)).toEqual(entriesBefore);
				expect(entries.slice(entriesBefore.length)).toEqual(
					handoff
						? [
								expect.objectContaining({
									type: "model_change",
									model: `${f.primary.provider}/${f.primary.id}`,
									role: PREWALK_MODEL_CHANGE_ROLE,
								}),
								expect.objectContaining({ type: "thinking_level_change", thinkingLevel: Effort.High }),
								expect.objectContaining({
									type: "model_change",
									model: `${f.target.provider}/${f.target.id}`,
									role: PREWALK_MODEL_CHANGE_ROLE,
								}),
								expect.objectContaining({ type: "thinking_level_change", thinkingLevel: Effort.Low }),
							]
						: [],
				);
			} finally {
				unsubscribe();
				release.resolve();
				await sending.catch(() => undefined);
				maintenance.mockRestore();
			}
		});

		it("keeps the newer archive view when a tagged prewalk switch finishes rendering late", async () => {
			const executionModel = getBundledModel("openai", "gpt-5.4");
			if (!executionModel) throw new Error("Expected bundled gpt-5.4");
			stubJudge([PREWALK, PREWALK]);
			const f = createFixture(cycle(), { auto: "on", target: executionModel });
			await f.session.prompt(TASK);
			expect(f.session.model?.id).toBe(executionModel.id);

			const manager = f.session.sessionManager;
			const kept = manager.appendMessage({ role: "user", content: "Kept archive turn", timestamp: Date.now() });
			const marker = "ARCHIVE-PLANNING-REASONING";
			const summary = `¶user: archived turn\n¶think: ${marker}\n¶ai: archived reply`;
			const archive: snapcompact.Archive = {
				frames: [],
				totalChars: summary.length,
				truncatedChars: 0,
				text: summary,
			};
			manager.appendCompaction(summary, "Earlier archive", kept, 1_000, {
				method: "snapcompact",
				preserveData: { [snapcompact.PRESERVE_KEY]: archive },
			});
			f.session.agent.replaceMessages(manager.buildSessionContext().messages);
			const liveSummary = () => f.session.messages.find(message => message.role === "compactionSummary")?.summary;
			expect(liveSummary()).toContain(marker);

			const rendering = Promise.withResolvers<void>();
			const finishRender = Promise.withResolvers<void>();
			const compact = snapcompact.compact;
			const render = vi.spyOn(snapcompact, "compact").mockImplementationOnce(async (...args) => {
				rendering.resolve();
				await finishRender.promise;
				return compact(...args);
			});
			const preparing = Promise.withResolvers<void>();
			const finishPreparation = Promise.withResolvers<void>();
			const maintenance = vi
				.spyOn(SessionMaintenance.prototype, "runPrePromptCompactionIfNeeded")
				.mockImplementationOnce(async () => {
					preparing.resolve();
					await finishPreparation.promise;
				});
			const tag = "archive-switch";
			const pending = sendSessionUserInput(f.session, "replace the task", { tag });
			let selecting: Promise<void> | undefined;
			try {
				await waitForTaggedSetup(rendering.promise, pending, "archive rendering");
				expect(f.session.model?.id).toBe(f.primary.id);
				selecting = f.session.setModelTemporary(executionModel, Effort.Medium);
				await withTimeout(selecting, 2_000, "The explicit reader did not finish switching");
				expect(f.session.model?.id).toBe(executionModel.id);
				expect(liveSummary()).toContain(marker);
				finishRender.resolve();
				await waitForTaggedSetup(preparing.promise, pending, "maintenance after archive rendering");
				expect(liveSummary()).toContain(marker);
				expect(f.session.withdrawQueued([tag]).withdrawn).toEqual([
					expect.objectContaining({ tag, state: "admitting" }),
				]);
				finishPreparation.resolve();
				expect(await pending).toEqual({ handled: "withdrawn" });
				expect(f.session.model?.id).toBe(executionModel.id);
				expect(f.session.configuredThinkingLevel()).toBe(Effort.Medium);
			} finally {
				f.session.withdrawQueued([tag]);
				finishRender.resolve();
				finishPreparation.resolve();
				await Promise.allSettled([pending, selecting]);
				render.mockRestore();
				maintenance.mockRestore();
			}
		});

		it("does not switch or judge a tagged task withdrawn during planning model metadata resolution", async () => {
			const calls = stubJudge([PREWALK, PREWALK]);
			const f = createFixture(cycle(), { auto: "on" });
			await f.session.prompt(TASK);
			const entered = Promise.withResolvers<Model>();
			const release = Promise.withResolvers<void>();
			const refresh = vi
				.spyOn(f.modelRegistry, "refreshSelectedModelMetadata")
				.mockImplementationOnce(async model => {
					entered.resolve(model);
					await release.promise;
					return model;
				});
			const entries = f.session.sessionManager.getEntries();
			const tag = "bridge-msg-1";
			const sending = sendSessionUserInput(f.session, "Replace the task during metadata lookup", { tag });
			try {
				const planning = await withTimeout(entered.promise, 2_000, "the task did not resolve the planning model");
				expect(planning.id).toBe(f.primary.id);
				expect(f.session.withdrawQueued([tag]).withdrawn).toEqual([
					expect.objectContaining({ state: "admitting" }),
				]);
				release.resolve();
				expect(await sending).toEqual({ handled: "withdrawn" });
				expect(asked(calls)).toHaveLength(1);
				expect(f.session.model?.id).toBe(f.target.id);
				expect(f.session.configuredThinkingLevel()).toBe(Effort.Low);
				expect(f.session.sessionManager.getEntries()).toEqual(entries);
			} finally {
				release.resolve();
				refresh.mockRestore();
				await sending;
			}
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
				name: "restores the planning model and nudge when a tagged follow-up reaches the provider",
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
				expect(draftedModel.id).toBe(f.primary.id);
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
					const expectedModel = outcome === "withdraw" ? f.target : f.primary;
					const expectedEffort = outcome === "withdraw" ? Effort.Low : Effort.High;
					expect(modelAtStop).toBe(expectedModel.id);
					expect(effortAtStop).toBe(expectedEffort);
					expect(f.session.model?.id).toBe(expectedModel.id);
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
					expect(f.requested.slice(requestsBefore)).toEqual([
						f.target.id,
						f.primary.id,
						f.primary.id,
						f.target.id,
					]);
					expect(f.efforts[requestsBefore + 1]).toBe(Effort.High);
					expect(f.nudges[requestsBefore + 1]?.filter(nudge => nudge === "prewalk-plan")).toHaveLength(1);
					expect(f.contexts[requestsBefore + 1]).toContain(followUp);
				}
			} finally {
				release.resolve();
				credentials.resolve("test-key");
				removeGate();
				if (f.session.isStreaming) await f.session.abort({ reason: USER_INTERRUPT_LABEL });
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

	it("never judges a subagent's tasks", async () => {
		const calls = stubJudge([PREWALK]);
		const f = createFixture([done("one"), done("two")], { auto: "on", agentKind: "sub" });

		await f.session.prompt("task one");
		await f.session.prompt("task two");

		expect(asked(calls)).toHaveLength(0);
		expect(f.requested).toEqual([f.primary.id, f.primary.id]);
	});
});
