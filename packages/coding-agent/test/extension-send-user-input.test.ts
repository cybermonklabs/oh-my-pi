/**
 * `pi.sendUserInput()` runs text the way a headless host runs typed input and
 * says how it handled it. A bridge extension (a chat or web front end that
 * forwards what a person typed into a live session) relies on each answer:
 * which inputs start a turn, which run locally, which it must refuse, and how
 * to find the message its input became (`tag` on `message_start`).
 */
import { afterEach, beforeEach, describe, expect, it, spyOn } from "bun:test";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { Agent, type AgentMessage } from "@oh-my-pi/pi-agent-core";
import { createMockModel, type MockHandler, type MockModel } from "@oh-my-pi/pi-ai/providers/mock";
import { getBundledModel } from "@oh-my-pi/pi-catalog/models";
import type { PromptTemplate } from "@oh-my-pi/pi-coding-agent/config/prompt-templates";
import { ModelRegistry } from "@oh-my-pi/pi-coding-agent/config/model-registry";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import type { LoadedCustomCommand } from "@oh-my-pi/pi-coding-agent/extensibility/custom-commands/types";
import { ExtensionRuntime, loadExtensionFromFactory } from "@oh-my-pi/pi-coding-agent/extensibility/extensions/loader";
import { ExtensionRunner } from "@oh-my-pi/pi-coding-agent/extensibility/extensions/runner";
import type {
	ExtensionAPI,
	InputEvent,
	InputEventResult,
} from "@oh-my-pi/pi-coding-agent/extensibility/extensions/types";
import type { Skill } from "@oh-my-pi/pi-coding-agent/extensibility/skills";
import { AcpAgent } from "@oh-my-pi/pi-coding-agent/modes/acp/acp-agent";
import { ExtensionUiController } from "@oh-my-pi/pi-coding-agent/modes/controllers/extension-ui-controller";
import { initializeExtensions } from "@oh-my-pi/pi-coding-agent/modes/runtime-init";
import type { InteractiveModeContext } from "@oh-my-pi/pi-coding-agent/modes/types";
import { AgentSession } from "@oh-my-pi/pi-coding-agent/session/agent-session";
import { AuthStorage } from "@oh-my-pi/pi-coding-agent/session/auth-storage";
import {
	convertToLlm,
	SKILL_PROMPT_MESSAGE_TYPE,
	USER_INTERRUPT_LABEL,
} from "@oh-my-pi/pi-coding-agent/session/messages";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import { lookupBuiltinSlashCommand } from "@oh-my-pi/pi-coding-agent/slash-commands/builtin-registry";
import { EventBus } from "@oh-my-pi/pi-coding-agent/utils/event-bus";
import { isRecord, readJsonl, removeWithRetries, Snowflake } from "@oh-my-pi/pi-utils";
import type { AgentSideConnection } from "@oh-my-pi/pi-utils/acp";
import {
	assertDelivery,
	assertTagGone,
	contentText as messageText,
	type Delivery,
	OTHER,
	OTHER_TAG,
	pendingInput,
	persistedTranscript,
	queueInput,
	queueTarget,
	TAG,
	tagOf,
	TARGET,
	TYPED,
	type WithdrawQueued,
} from "./fixtures/queued-withdrawal";

type Host = "runtime-init" | "interactive" | "interactive-reinit" | "acp" | "no-runner" | "unwired";

interface Harness {
	api: ExtensionAPI;
	session: AgentSession;
	manager: SessionManager;
	mock: MockModel;
	withdrawAction: () => Promise<unknown>;
	prompt: (text: string) => Promise<unknown>;
	/** Every message whose `message_start` reached the extension, in order. */
	started: AgentMessage[];
	/** Arguments each `/deploy` extension-command run received. */
	deployRuns: string[];
	/** Status lines the interactive host showed (only with `host: "interactive"`). */
	statuses: string[];
	/** Each turn-ownership task `initializeExtensions` reported for a `sendUserInput` call, in order. */
	invoking: Promise<unknown>[];
}

function userTurns(started: AgentMessage[]): AgentMessage[] {
	return started.filter(message => message.role === "user" || message.role === "custom");
}

describe("pi.sendUserInput", () => {
	let authStorage: AuthStorage;
	let modelRegistry: ModelRegistry;
	let session: AgentSession | undefined;
	let acpAgent: AcpAgent | undefined;
	let tempDir: string | undefined;

	beforeEach(async () => {
		authStorage = await AuthStorage.create(":memory:");
		authStorage.keys.setRuntime("anthropic", "test-key");
		modelRegistry = new ModelRegistry(authStorage);
	});

	afterEach(async () => {
		await acpAgent?.dispose();
		acpAgent = undefined;
		await session?.dispose();
		session = undefined;
		authStorage.close();
		if (tempDir) await removeWithRetries(tempDir);
		tempDir = undefined;
	});

	async function start(options?: {
		skills?: Skill[];
		promptTemplates?: PromptTemplate[];
		/**
		 * Which host wires the actions: `initializeExtensions`, as print, RPC and subagent sessions use (default),
		 * the interactive TUI's controller, or a host that leaves `sendUserInput` out.
		 */
		host?: Host;
		inspectWithdrawal?: boolean;
		/** An `input` handler the bridge extension registers. */
		onInput?: (event: InputEvent) => InputEventResult | undefined | Promise<InputEventResult | undefined>;
		secondInput?: (event: InputEvent) => InputEventResult | undefined;
		beforeAgentStart?: (text: string) => Promise<void>;
		customCommands?: LoadedCustomCommand[];
		/** The model's scripted replies, one per turn. */
		responses?: MockHandler[];
	}): Promise<Harness> {
		const manager = SessionManager.inMemory(options?.inspectWithdrawal ? tempDir : undefined);
		const runtime = new ExtensionRuntime();
		const started: AgentMessage[] = [];
		const deployRuns: string[] = [];
		const statuses: string[] = [];
		const invoking: Promise<unknown>[] = [];
		let api: ExtensionAPI | undefined;
		const contextActions: unknown[] = [];
		const extension = await loadExtensionFromFactory(
			pi => {
				api = pi;
				pi.registerCommand("deploy", {
					handler: async args => {
						deployRuns.push(args);
					},
				});
				if (options?.inspectWithdrawal) {
					pi.registerCommand("inspect-withdrawal", {
						handler: async (_args, ctx) => {
							contextActions.push(Reflect.get(ctx, "withdrawQueued"));
						},
					});
				}
				pi.on("message_start", event => {
					started.push(event.message);
				});
				const onInput = options?.onInput;
				if (onInput) pi.on("input", event => onInput(event));
				const secondInput = options?.secondInput;
				if (secondInput) pi.on("input", event => secondInput(event));
				const beforeAgentStart = options?.beforeAgentStart;
				if (beforeAgentStart) {
					pi.on("before_agent_start", async event => {
						await beforeAgentStart(event.prompt);
						return undefined;
					});
				}
			},
			manager.getCwd(),
			new EventBus(),
			runtime,
			"bridge",
		);
		if (!api) throw new Error("extension factory did not run");

		const model = getBundledModel("anthropic", "claude-sonnet-4-5");
		if (!model) throw new Error("Expected claude-sonnet-4-5 model to exist");
		const mock = createMockModel({
			responses: options?.responses ?? [{ content: ["First reply"] }, { content: ["Second reply"] }],
			handler: options?.inspectWithdrawal ? { content: ["Done"] } : undefined,
		});
		const agent = new Agent({
			getApiKey: () => "test-key",
			initialState: { model, systemPrompt: ["Test"], tools: [], messages: [] },
			convertToLlm: options?.inspectWithdrawal ? convertToLlm : undefined,
			streamFn: mock.stream,
		});
		const runner = new ExtensionRunner([extension], runtime, manager.getCwd(), manager, modelRegistry);
		const created = new AgentSession({
			agent,
			sessionManager: manager,
			// No automatic retry, so a failed turn stays failed for `/retry`.
			settings: Settings.isolated({ "compaction.enabled": false, "retry.enabled": false }),
			modelRegistry,
			extensionRunner: options?.host === "no-runner" ? undefined : runner,
			skills: options?.skills,
			skillsSettings: { enableSkillCommands: true },
			promptTemplates: options?.promptTemplates,
			customCommands:
				options?.host === "no-runner"
					? [
							{
								path: "inspect-withdrawal.ts",
								resolvedPath: path.resolve("inspect-withdrawal.ts"),
								source: "user",
								command: {
									name: "inspect-withdrawal",
									description: "Read the command's withdrawal action",
									execute: async (_args, ctx) => {
										contextActions.push(Reflect.get(ctx, "withdrawQueued"));
									},
								},
							},
						]
					: options?.customCommands,
		});
		session = created;
		let prompt: Harness["prompt"] = text => created.prompt(text);

		if (options?.host === "unwired") {
			runner.initialize(
				{
					sendMessage: () => {},
					sendUserMessage: async () => {},
					appendEntry: () => {},
					setLabel: () => {},
					getActiveTools: () => [],
					getAllTools: () => [],
					setActiveTools: async () => {},
					getCommands: () => [],
					setModel: async () => false,
					getThinkingLevel: () => undefined,
					setThinkingLevel: () => {},
					getSessionName: () => undefined,
					setSessionName: async () => {},
				},
				{
					getModel: () => created.model,
					isIdle: () => !created.isStreaming,
					abort: () => {},
					hasPendingMessages: () => false,
					shutdown: () => {},
					getContextUsage: () => undefined,
					compact: async () => {},
					getSystemPrompt: () => [],
				},
			);
		} else if (options?.host === "interactive" || options?.host === "interactive-reinit") {
			const ctx = {
				session: created,
				sessionManager: manager,
				settings: created.settings,
				showStatus: (text: string) => {
					statuses.push(text);
				},
				setToolUIContext: () => {},
				syncComposerShape: () => {},
				// Upstream's extension-owned link routing (#16239) makes the controller
				// re-sync links next to the composer shapes; this host paints neither.
				syncExtensionLinks: () => {},
			} as unknown as InteractiveModeContext;
			const controller = new ExtensionUiController(ctx);
			await controller.initHooksAndCustomTools();
			if (options.host === "interactive-reinit") controller.initializeHookRunner(runner.getUIContext(), true);
		} else if (options?.host === "acp") {
			const connection = {
				sessionUpdate: async () => {},
				extNotification: async () => {},
				signal: new AbortController().signal,
				closed: Promise.withResolvers<void>().promise,
			} as unknown as AgentSideConnection;
			const acp = (acpAgent = new AcpAgent(connection, async () => created, undefined, { persistSessions: false }));
			await acp.initialize({ protocolVersion: 1, clientCapabilities: {} });
			const { sessionId } = await acp.newSession({ cwd: manager.getCwd(), mcpServers: [] });
			prompt = text => acp.prompt({ sessionId, prompt: [{ type: "text", text }] });
		} else if (options?.host !== "no-runner") {
			await initializeExtensions(created, {
				reportSendError: (_action, error) => {
					throw error;
				},
				reportRuntimeError: error => {
					throw new Error(error.error);
				},
				trackAgentInvokingMessage: task => {
					invoking.push(task);
				},
			});
		}
		return {
			api,
			session: created,
			manager,
			mock,
			started,
			deployRuns,
			statuses,
			invoking,
			prompt,
			withdrawAction: async () => {
				await created.prompt("/inspect-withdrawal");
				expect(contextActions).toHaveLength(1);
				return contextActions[0];
			},
		};
	}

	it("submits plain text as a user turn whose message carries the caller's tag", async () => {
		const { api, session, manager, started } = await start();

		expect(await api.sendUserInput("hello there", { tag: "msg-1" })).toEqual({ handled: "prompt" });
		await session.waitForIdle();

		const [turn, ...rest] = userTurns(started);
		expect(rest).toHaveLength(0);
		expect(turn?.role).toBe("user");
		expect(messageText(turn!)).toBe("hello there");
		expect(turn && "tag" in turn ? turn.tag : undefined).toBe("msg-1");
		expect(session.messages.some(message => message.role === "assistant")).toBe(true);
		// A bridge that rebuilds from the transcript finds the same tag on disk.
		const persisted = manager
			.getEntries()
			.flatMap(entry => (entry.type === "message" && entry.message.role === "user" ? [entry.message] : []));
		expect(persisted.map(message => ("tag" in message ? message.tag : undefined))).toEqual(["msg-1"]);
	});

	it("runs an extension command locally and submits nothing", async () => {
		const { api, session, started, deployRuns } = await start();

		expect(await api.sendUserInput("/deploy staging", { tag: "msg-2" })).toEqual({ handled: "command" });
		await session.waitForIdle();

		expect(deployRuns).toEqual(["staging"]);
		expect(userTurns(started)).toHaveLength(0);
		expect(session.messages.some(message => message.role === "assistant")).toBe(false);
	});

	it("runs extension input handlers first, with source extension, and answers command when one consumes the text", async () => {
		const sources: string[] = [];
		const { api, session, started } = await start({
			onInput: event => {
				sources.push(event.source);
				return event.text.startsWith("secret:") ? { handled: true } : undefined;
			},
		});

		expect(await api.sendUserInput("secret: keep this local")).toEqual({ handled: "command" });
		await session.waitForIdle();

		expect(sources).toEqual(["extension"]);
		expect(userTurns(started)).toHaveLength(0);
		expect(session.messages.some(message => message.role === "assistant")).toBe(false);
	});

	it("withdraws while the first input hook is paused and does not call the second hook", async () => {
		const entered = Promise.withResolvers<void>();
		const release = Promise.withResolvers<void>();
		const later: string[] = [];
		const { api, session, started, mock } = await start({
			onInput: async event => {
				expect(event.text).toBe(TARGET);
				entered.resolve();
				await release.promise;
				return { text: "transformed input" };
			},
			secondInput: event => {
				later.push(event.text);
				return { handled: true };
			},
		});
		const sending = api.sendUserInput(TARGET, { tag: TAG });
		try {
			await entered.promise;
			expect(session.withdrawQueued([TAG])).toEqual({
				withdrawn: [{ tag: TAG, queue: "steering", state: "admitting", companions: [] }],
				taken: [],
			});
			release.resolve();
			expect(await sending).toEqual({ handled: "withdrawn" });
			expect(later).toEqual([]);
			expect(userTurns(started)).toEqual([]);
			expect(mock.calls).toEqual([]);
			assertTagGone(session);
		} finally {
			release.resolve();
			await sending;
		}
	});

	it("dispatches the text an input handler rewrites it to", async () => {
		const { api, session, started, deployRuns } = await start({
			onInput: event => (event.text.startsWith("ship ") ? { text: `/deploy ${event.text.slice(5)}` } : undefined),
		});

		expect(await api.sendUserInput("ship staging")).toEqual({ handled: "command" });
		await session.waitForIdle();

		expect(deployRuns).toEqual(["staging"]);
		expect(userTurns(started)).toHaveLength(0);
	});

	it("expands a prompt template into the tagged user turn it submits", async () => {
		const { api, session, started } = await start({
			promptTemplates: [
				{ name: "greet", description: "Greet someone", content: "Say hello to $1", source: "(test)" },
			],
		});

		expect(await api.sendUserInput("/greet Sami", { tag: "msg-3" })).toEqual({ handled: "prompt" });
		await session.waitForIdle();

		const [turn] = userTurns(started);
		expect(messageText(turn!)).toBe("Say hello to Sami");
		expect(turn && "tag" in turn ? turn.tag : undefined).toBe("msg-3");
	});

	it("invokes /skill:<name> as the user's skill prompt, tagged and persisted with its tag", async () => {
		tempDir = await fs.mkdtemp(path.join(os.tmpdir(), `omp-send-user-input-${Snowflake.next()}-`));
		const skillPath = path.join(tempDir, "SKILL.md");
		await Bun.write(skillPath, "---\nname: reviewer\ndescription: Review code\n---\n\nReview the supplied code.\n");
		const { api, session, manager, started } = await start({
			skills: [
				{ name: "reviewer", description: "Review code", filePath: skillPath, baseDir: tempDir, source: "project" },
			],
		});

		expect(await api.sendUserInput("/skill:reviewer focus on risks", { tag: "msg-4" })).toEqual({ handled: "skill" });
		await session.waitForIdle();

		const [turn, ...rest] = userTurns(started);
		expect(rest).toHaveLength(0);
		expect(turn?.role).toBe("custom");
		expect(turn && turn.role === "custom" ? turn.customType : undefined).toBe(SKILL_PROMPT_MESSAGE_TYPE);
		expect(turn && turn.role === "custom" ? turn.attribution : undefined).toBe("user");
		expect(messageText(turn!)).toContain("Review the supplied code.");
		expect(turn && "tag" in turn ? turn.tag : undefined).toBe("msg-4");
		const persisted = manager.getEntries().flatMap(entry => (entry.type === "custom_message" ? [entry] : []));
		expect(persisted.map(entry => entry.tag)).toEqual(["msg-4"]);
	});

	it("runs a built-in the headless modes run and returns what it printed", async () => {
		const { api, session, started } = await start();

		const result = await api.sendUserInput("/jobs");
		await session.waitForIdle();

		// What `/jobs` prints in a session with no background jobs, so the result proves the handler ran.
		expect(result).toEqual({ handled: "command", output: expect.stringContaining("No background jobs running.") });
		expect(userTurns(started)).toHaveLength(0);
	});

	it.each(["built-in", "custom"] as const)(
		"withdraws the prompt returned by a %s command without withdrawing the command itself",
		async kind => {
			const enteredCommand = Promise.withResolvers<void>();
			const releaseCommand = Promise.withResolvers<void>();
			const enteredSetup = Promise.withResolvers<void>();
			const releaseSetup = Promise.withResolvers<void>();
			const runCommand = async () => {
				enteredCommand.resolve();
				await releaseCommand.promise;
				return TARGET;
			};
			const { api, session, manager, mock, started } = await start({
				beforeAgentStart: async text => {
					if (text !== TARGET) return;
					enteredSetup.resolve();
					await releaseSetup.promise;
				},
				customCommands: [
					{
						path: "return-prompt.ts",
						resolvedPath: path.resolve("return-prompt.ts"),
						source: "user",
						command: { name: "return-prompt", description: "Return prompt text", execute: runCommand },
					},
				],
			});
			const builtin = lookupBuiltinSlashCommand("ratchet");
			if (!builtin?.handle) throw new Error("Expected a text-mode ratchet command");
			const handle =
				kind === "built-in"
					? spyOn(builtin, "handle").mockImplementation(async () => ({ prompt: await runCommand() }))
					: undefined;
			const sending = api.sendUserInput(kind === "built-in" ? "/ratchet" : "/return-prompt", { tag: TAG });
			try {
				await enteredCommand.promise;
				expect(session.withdrawQueued([TAG])).toEqual({ withdrawn: [], taken: [] });
				releaseCommand.resolve();
				await enteredSetup.promise;
				expect(session.withdrawQueued([TAG])).toEqual({
					withdrawn: [{ tag: TAG, queue: "steering", state: "admitting", companions: [] }],
					taken: [],
				});
				releaseSetup.resolve();
				expect(await sending).toEqual({ handled: "withdrawn" });
				expect(mock.calls).toEqual([]);
				expect(userTurns(started)).toEqual([]);
				expect(persistedTranscript(manager).map(message => message.tag)).not.toContain(TAG);
				assertTagGone(session);

				expect(await api.sendUserInput("fresh input", { tag: TAG })).toEqual({ handled: "prompt" });
				expect(userTurns(started).map(message => [tagOf(message), messageText(message)])).toEqual([
					[TAG, "fresh input"],
				]);
			} finally {
				releaseCommand.resolve();
				releaseSetup.resolve();
				await sending.catch(() => {});
				handle?.mockRestore();
			}
		},
	);

	it("reports a built-in that starts a turn, as /retry does, so the host counts the input as invoking the agent", async () => {
		const { api, session, invoking } = await start({
			responses: [{ throw: "first attempt fails" }, { content: ["Recovered"] }],
		});
		await session.prompt("fail once");
		await session.waitForIdle();

		const result = await api.sendUserInput("/retry");
		await session.waitForIdle();

		expect(result).toEqual({ handled: "command", agentInvoked: true, output: "Retrying the last failed turn." });
		expect(invoking).toHaveLength(1);
		await expect(invoking[0]).resolves.toBeUndefined();
		expect(messageText(session.messages.at(-1)!)).toBe("Recovered");
	});

	it("shows a built-in's output in the interactive TUI's status line, as typing it there does", async () => {
		const { api, statuses } = await start({ host: "interactive" });

		const result = await api.sendUserInput("/rename Bridge title");

		expect(result).toEqual({ handled: "command", output: "Session renamed to Bridge title." });
		expect(statuses).toEqual(["Session renamed to Bridge title."]);
	});

	it.each(["/new", "/resume"])("answers terminal-only for %s and sends nothing", async text => {
		const { api, session, started } = await start();
		const sessionId = session.sessionId;

		expect(await api.sendUserInput(text)).toEqual({ handled: "terminal-only" });
		await session.waitForIdle();

		expect(userTurns(started)).toHaveLength(0);
		expect(session.sessionId).toBe(sessionId);
	});

	it("answers /live as not available on a host with no live call, and starts nothing", async () => {
		const { api, session, started } = await start();

		expect(await api.sendUserInput("/live on")).toEqual({
			handled: "command",
			output: "Live voice is not available here: only RPC mode and the interactive terminal run /live.",
		});
		await session.waitForIdle();
		expect(userTurns(started)).toHaveLength(0);
	});

	it("sends slash text that names no command to the model, as typed input does", async () => {
		const { api, session, started } = await start();
		// Both shapes: a bare `/name` word, and prose that starts with an absolute path.
		const inputs = ["/nosuch argument", "/var/log/app.log shows a crash, why?"];

		for (const text of inputs) {
			expect(await api.sendUserInput(text)).toEqual({ handled: "prompt" });
			await session.waitForIdle();
		}

		expect(userTurns(started).map(messageText)).toEqual(inputs);
		expect(session.messages.filter(message => message.role === "assistant")).toHaveLength(2);
	});

	it("answers unavailable when the host mode does not wire sendUserInput", async () => {
		const { api, started } = await start({ host: "unwired" });

		expect(await api.sendUserInput("hello there")).toEqual({ handled: "unavailable" });
		expect(userTurns(started)).toHaveLength(0);
	});

	it("M0: a runner initialized without the action gives ctx.withdrawQueued === undefined", async () => {
		const { withdrawAction } = await start({ host: "unwired", inspectWithdrawal: true });
		expect(await withdrawAction()).toBeUndefined();
	});

	const kinds = [
		{ name: "tagged steer", delivery: "steer" },
		{ name: "tagged follow-up", delivery: "followUp" },
		{ name: "tagged skill prompt", delivery: "steer", skill: true },
		{ name: "tagged aside", delivery: "aside" },
	] satisfies readonly { name: string; delivery: Delivery; skill?: boolean }[];
	for (const row of [
		{ name: "M1: runtime-init", host: "runtime-init", kinds },
		{ name: "M2: initHooksAndCustomTools", host: "interactive", kinds },
		{ name: "M3: initializeHookRunner", host: "interactive-reinit", kinds: [kinds[3]!] },
		{ name: "M4: ACP", host: "acp", kinds: [kinds[0]!] },
		{ name: "M5: no runner", host: "no-runner", kinds: [kinds[2]!] },
	] as const) {
		for (const kind of row.kinds) {
			it(`${row.name} withdraws a ${kind.name}`, async () => {
				const streaming = Promise.withResolvers<void>();
				tempDir = await fs.mkdtemp(path.join(os.tmpdir(), "omp-withdraw-mode-"));
				const { session, manager, mock, prompt, withdrawAction } = await start({
					host: row.host,
					inspectWithdrawal: true,
					responses: [
						() => {
							streaming.resolve();
							return { content: ["working"], delayMs: 60_000 };
						},
					],
				});
				const running = prompt("first task");
				try {
					await streaming.promise;
					const { delivery, skill } = kind;
					const target = await queueTarget(session, delivery, { skill, companion: !skill });
					await queueInput(session, delivery, TYPED, undefined, skill);
					await queueInput(session, delivery, OTHER, OTHER_TAG, skill);
					const queued = pendingInput(session);
					if (delivery === "aside") {
						expect(session.agent.hasQueuedAsides?.()).toBe(true);
					} else {
						expect(queued.map(tagOf)).toEqual([...(skill ? [] : [undefined]), TAG, undefined, OTHER_TAG]);
					}

					const observed = await withdrawAction();
					expect(typeof observed).toBe("function");
					const action = observed as WithdrawQueued;
					const before = mock.calls.length;
					expect(action([TAG])).toEqual({
						withdrawn: [
							{ tag: TAG, queue: delivery === "steer" ? "steering" : delivery, state: "queued", ...target },
						],
						taken: [],
					});
					assertTagGone(session, target.companions);
					if (delivery === "aside") {
						expect(session.agent.hasQueuedAsides?.()).toBe(true);
					} else {
						const queue =
							delivery === "steer" ? session.agent.peekSteeringQueue() : session.agent.peekFollowUpQueue();
						expect(queue).toEqual(queued.slice(-2));
						expect(pendingInput(session)).toEqual([...queue]);
					}

					await session.abort({ reason: USER_INTERRUPT_LABEL });
					await running;
					await session.waitForIdle();
					await prompt("one more prompt");
					await session.waitForIdle();
					assertTagGone(session);
					assertDelivery(session, manager, mock, before);
				} finally {
					if (session.isStreaming) await session.abort({ reason: USER_INTERRUPT_LABEL });
					await running;
				}
			});
		}
	}
});

interface RpcBridgeClient {
	send: (command: { id: string; type: string; message?: string }) => Promise<void>;
	next: (match: (frame: Record<string, unknown>) => boolean) => Promise<Record<string, unknown>>;
	directory: string;
}

/** Frames a real RPC-mode process writes while a bridge extension forwards each input through `sendUserInput`. */
async function runRpcBridge(
	inputs: string[] | ((client: RpcBridgeClient) => Promise<void>),
): Promise<{ frames: Record<string, unknown>[]; results: unknown[] }> {
	const directory = await fs.mkdtemp(path.join(os.tmpdir(), `omp-send-user-input-rpc-${Snowflake.next()}-`));
	const child = Bun.spawn([process.execPath, path.join(import.meta.dir, "fixtures", "send-user-input-rpc-agent.ts")], {
		cwd: directory,
		env: { PATH: Bun.env.PATH, HOME: directory, PI_CODING_AGENT_DIR: directory, PI_NO_TITLE: "1" },
		stdin: "pipe",
		stdout: "pipe",
		stderr: "pipe",
		timeout: 20_000,
	});
	const stderr = new Response(child.stderr).text();
	const frames: Record<string, unknown>[] = [];
	const results: unknown[] = [];
	const reader = readJsonl<unknown>(child.stdout)[Symbol.asyncIterator]();
	const send: RpcBridgeClient["send"] = async command => {
		child.stdin.write(`${JSON.stringify(command)}\n`);
		await child.stdin.flush();
	};
	const next: RpcBridgeClient["next"] = async match => {
		for (;;) {
			const { value: frame, done } = await reader.next();
			if (done) throw new Error(`RPC bridge ended early: ${await stderr}`);
			if (!isRecord(frame)) continue;
			frames.push(frame);
			if (frame.type === "extension_ui_request" && frame.method === "notify") {
				results.push(JSON.parse(String(frame.message)));
			}
			if (match(frame)) return frame;
		}
	};
	try {
		if (typeof inputs === "function") {
			await inputs({ send, next, directory });
		} else {
			for (const [index, input] of inputs.entries()) {
				await send({ type: "prompt", id: `p${index}`, message: `/bridge ${input}` });
				await next(frame => frame.type === "extension_ui_request" && frame.method === "notify");
			}
		}
	} catch (error) {
		child.kill();
		throw error;
	} finally {
		child.stdin.end();
		await child.exited;
		await reader.return?.(undefined);
		await removeWithRetries(directory);
	}
	await stderr;
	return { frames, results };
}

describe("pi.sendUserInput in RPC mode", () => {
	it("runs a built-in with the hooks RPC gives typed input, so the client sees its output and the new title", async () => {
		const { frames, results } = await runRpcBridge(["/rename Bridge title"]);

		expect(results).toEqual([{ handled: "command", output: "Session renamed to Bridge title." }]);
		expect(frames).toContainEqual(
			expect.objectContaining({ type: "command_output", text: "Session renamed to Bridge title." }),
		);
		expect(frames).toContainEqual(expect.objectContaining({ type: "session_info_update", title: "Bridge title" }));
	}, 30_000);

	it("RPC1: withdraws a tagged steer and aside through a real RPC extension command", async () => {
		await runRpcBridge(async ({ send, next, directory }) => {
			const reply = async (id: string) => {
				const frame = await next(frame => frame.type === "response" && frame.id === id);
				expect(frame.success).toBe(true);
				return frame.data;
			};
			const notify = async (): Promise<unknown> => {
				const frame = await next(frame => frame.type === "extension_ui_request" && frame.method === "notify");
				return JSON.parse(String(frame.message));
			};

			await next(frame => frame.type === "ready");
			await send({ id: "start", type: "prompt", message: "park the RPC turn" });
			await next(frame => frame.type === "agent_start");

			const aside = "withdraw this RPC aside";
			for (const [tag, deliverAs, text] of [
				[TAG, "steer", TARGET],
				[OTHER_TAG, "aside", aside],
			]) {
				// The command's notification is published only after sendUserInput queues the actual message.
				await send({ id: tag, type: "prompt", message: `/bridge ${JSON.stringify({ tag, deliverAs, text })}` });
				expect(await notify()).toEqual({ handled: "prompt" });
			}
			await send({ id: "before", type: "get_state" });
			expect(await reply("before")).toMatchObject({ queuedMessages: { steering: [TARGET] } });

			await send({ id: "withdraw", type: "prompt", message: `/withdraw ${TAG} ${OTHER_TAG}` });
			expect(await notify()).toEqual({
				withdrawn: [
					expect.objectContaining({
						tag: TAG,
						queue: "steering",
						state: "queued",
						message: expect.objectContaining({ tag: TAG }),
						companions: [],
					}),
					expect.objectContaining({
						tag: OTHER_TAG,
						queue: "aside",
						state: "queued",
						message: expect.objectContaining({ tag: OTHER_TAG }),
						companions: [],
					}),
				],
				taken: [],
			});
			await send({ id: "after", type: "get_state" });
			expect(await reply("after")).toMatchObject({ queuedMessages: { steering: [] } });
			await send({ id: "stop", type: "abort" });
			await reply("stop");
			await send({ id: "next", type: "prompt", message: "one more RPC prompt" });
			const completed = await next(frame => frame.type === "prompt_result" && frame.id === "next");
			expect(completed.status).toBe("completed");

			const request = await Bun.file(path.join(directory, "model-requests.json")).text();
			expect(request).toContain("one more RPC prompt");
			for (const marker of [TAG, TARGET, OTHER_TAG, aside]) expect(request).not.toContain(marker);
		});
	}, 30_000);
});
