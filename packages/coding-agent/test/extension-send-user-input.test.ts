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
import { type } from "@oh-my-pi/omptype";
import { Agent, type AgentMessage, type AgentTool } from "@oh-my-pi/pi-agent-core";
import { createMockModel, type MockHandler, type MockModel } from "@oh-my-pi/pi-ai/providers/mock";
import type { Context, Model } from "@oh-my-pi/pi-ai";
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
	SendUserInputResult,
	WithdrawQueuedResult,
} from "@oh-my-pi/pi-coding-agent/extensibility/extensions/types";
import type { Skill } from "@oh-my-pi/pi-coding-agent/extensibility/skills";
import { InternalUrlRouter, resolveLocalRoot } from "@oh-my-pi/pi-coding-agent/internal-urls";
import { AcpAgent } from "@oh-my-pi/pi-coding-agent/modes/acp/acp-agent";
import { ExtensionUiController } from "@oh-my-pi/pi-coding-agent/modes/controllers/extension-ui-controller";
import { type InitializeExtensionsOptions, initializeExtensions } from "@oh-my-pi/pi-coding-agent/modes/runtime-init";
import type { InteractiveModeContext } from "@oh-my-pi/pi-coding-agent/modes/types";
import { AgentSession, type AgentSessionEvent } from "@oh-my-pi/pi-coding-agent/session/agent-session";
import { AuthStorage } from "@oh-my-pi/pi-coding-agent/session/auth-storage";
import {
	convertToLlm,
	SKILL_PROMPT_MESSAGE_TYPE,
	USER_INTERRUPT_LABEL,
} from "@oh-my-pi/pi-coding-agent/session/messages";
import { MODEL_MENTION_ENTRY_TYPE, readModelMentions } from "@oh-my-pi/pi-coding-agent/session/model-mentions";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import { FileSessionStorage } from "@oh-my-pi/pi-coding-agent/session/session-storage";
import { IMAGE_ATTACHMENT_DESCRIPTION_TYPE } from "@oh-my-pi/pi-coding-agent/session/queued-messages";
import { lookupBuiltinSlashCommand } from "@oh-my-pi/pi-coding-agent/slash-commands/builtin-registry";
import { cfgTaskDisabledAgents } from "@oh-my-pi/pi-coding-agent/task/settings";
import { resolveEffectiveSubagentPolicy } from "@oh-my-pi/pi-coding-agent/task/structured-subagent";
import type { ToolSession } from "@oh-my-pi/pi-coding-agent/tools";
import { EventBus } from "@oh-my-pi/pi-coding-agent/utils/event-bus";
import * as imageLoading from "@oh-my-pi/pi-coding-agent/utils/image-loading";
import { ImageDescriptions } from "@oh-my-pi/pi-coding-agent/utils/image-vision-fallback";
import { isRecord, readJsonl, removeWithRetries, Snowflake, withTimeout } from "@oh-my-pi/pi-utils";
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
import { streamedAnswer } from "./helpers/anthropic-gateway";
import { ONE_PIXEL_PNG } from "./helpers/skill-image-vision";

type Host = "runtime-init" | "interactive" | "acp" | "no-runner" | "unwired";

interface Harness {
	api: ExtensionAPI;
	session: AgentSession;
	manager: SessionManager;
	mock: MockModel;
	withdrawAction: () => Promise<unknown>;
	withdrawForInterrupt: (tags: readonly string[]) => Promise<WithdrawQueuedResult | undefined>;
	prompt: (text: string) => Promise<unknown>;
	/** Every message whose `message_start` reached the extension, in order. */
	started: AgentMessage[];
	/** Arguments each `/deploy` extension-command run received. */
	deployRuns: string[];
	/** Status lines the interactive host showed (only with `host: "interactive"`). */
	statuses: string[];
	/** Titles of reports opened by the interactive host. */
	reports: string[];
	/** Each turn-ownership task `initializeExtensions` reported for a `sendUserInput` call, in order. */
	invoking: Promise<unknown>[];
}

function userTurns(started: AgentMessage[]): AgentMessage[] {
	return started.filter(message => message.role === "user" || message.role === "custom");
}

/** A supported context hook can turn the hidden notice into live-steerable user text. */
async function exposeAliasNotices(messages: AgentMessage[]): Promise<AgentMessage[]> {
	return messages.map(message =>
		message.role === "custom" && message.customType === "session-agent-notice"
			? { role: "user", content: messageText(message), timestamp: message.timestamp }
			: message,
	);
}

const agentNoticeMarker = '<system-notice id="session-agents">';

function waitForPhase<T>(ready: Promise<T>, work: Promise<unknown>, phase: string): Promise<T> {
	return Promise.race([
		ready,
		work.then(() => {
			throw new Error(`The run or submission ended before ${phase}`);
		}),
	]);
}

function useNativeDialect(): Disposable {
	const previous = Bun.env.PI_DIALECT;
	delete Bun.env.PI_DIALECT;
	return {
		[Symbol.dispose]() {
			if (previous === undefined) delete Bun.env.PI_DIALECT;
			else Bun.env.PI_DIALECT = previous;
		},
	};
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

	const selector = "anthropic/claude-opus-4-6";
	const establishedSelector = "anthropic/claude-sonnet-4-5";
	const independentSelector = "anthropic/claude-haiku-4-5";
	const mentionedModelName = getBundledModel("anthropic", "claude-opus-4-6")!.name;
	const independentModelName = getBundledModel("anthropic", "claude-haiku-4-5")!.name;

	async function writeMentionSkill(): Promise<Skill> {
		tempDir = await fs.mkdtemp(path.join(os.tmpdir(), "omp-withdraw-skill-"));
		const filePath = path.join(tempDir, "SKILL.md");
		await Bun.write(filePath, `Review the supplied code. Keep ^${independentSelector} literal in this skill.`);
		return { name: "reviewer", description: "Review code", filePath, baseDir: tempDir, source: "project" };
	}

	async function start(options?: {
		skills?: Skill[];
		tools?: AgentTool[];
		promptTemplates?: PromptTemplate[];
		/**
		 * Which host wires the actions: `initializeExtensions`, as print, RPC and subagent sessions use (default),
		 * the interactive TUI's controller, or a host that leaves `sendUserInput` out.
		 */
		host?: Host;
		sessionManager?: SessionManager;
		inspectWithdrawal?: boolean;
		/** An `input` handler the bridge extension registers. */
		onInput?: (event: InputEvent) => InputEventResult | undefined | Promise<InputEventResult | undefined>;
		secondInput?: (event: InputEvent) => InputEventResult | undefined;
		onDeploy?: () => Promise<void>;
		beforeAgentStart?: (text: string) => Promise<void>;
		customCommands?: LoadedCustomCommand[];
		/** The model's scripted replies, one per turn. */
		responses?: MockHandler[];
		transformContext?: (messages: AgentMessage[]) => Promise<AgentMessage[]>;
		transformProviderContext?: (context: Context) => Context | Promise<Context>;
		model?: Model;
	}): Promise<Harness> {
		const manager =
			options?.sessionManager ?? SessionManager.inMemory(options?.inspectWithdrawal ? tempDir : undefined);
		const runtime = new ExtensionRuntime();
		const started: AgentMessage[] = [];
		const deployRuns: string[] = [];
		const statuses: string[] = [];
		const reports: string[] = [];
		const invoking: Promise<unknown>[] = [];
		let api: ExtensionAPI | undefined;
		const contextActions: unknown[] = [];
		let interruptResult: WithdrawQueuedResult | undefined;
		const extension = await loadExtensionFromFactory(
			pi => {
				api = pi;
				pi.registerCommand("deploy", {
					handler: async args => {
						deployRuns.push(args);
						await options?.onDeploy?.();
					},
				});
				if (options?.inspectWithdrawal) {
					pi.registerCommand("inspect-withdrawal", {
						handler: async (_args, ctx) => {
							contextActions.push(ctx.withdrawQueued);
						},
					});
					pi.registerCommand("withdraw-and-abort", {
						handler: async (args, ctx) => {
							const result = ctx.withdrawQueued?.(args.split(/\s+/), { forInterrupt: true });
							ctx.abort();
							interruptResult = result;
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

		const model = options?.model ?? getBundledModel("anthropic", "claude-sonnet-4-5");
		if (!model) throw new Error("Expected claude-sonnet-4-5 model to exist");
		const mock = createMockModel({
			responses: options?.responses ?? [{ content: ["First reply"] }, { content: ["Second reply"] }],
			handler: options?.inspectWithdrawal ? { content: ["Done"] } : undefined,
		});
		const settings = Settings.isolated({
			"compaction.enabled": false,
			"retry.enabled": false,
			"title.icons": "boring",
		});
		const imageDescriptions = new ImageDescriptions(() => ({
			modelRegistry,
			settings,
			sessionId: manager.getSessionId(),
			localProtocolOptions: {
				getArtifactsDir: () => manager.getArtifactsDir(),
				getSessionId: () => manager.getSessionId(),
			},
		}));
		const agent = new Agent({
			getApiKey: () => "test-key",
			initialState: { model, systemPrompt: ["Test"], tools: options?.tools ?? [], messages: [] },
			convertToLlm,
			transformContext: options?.transformContext,
			transformProviderContext: async (context, model, signal) => {
				const described = await imageDescriptions.transform(context, model, signal);
				return options?.transformProviderContext ? options.transformProviderContext(described) : described;
			},
			getToolChoice: () => session?.nextToolChoiceDirective(),
			streamFn: mock.stream,
		});
		const runner = new ExtensionRunner([extension], runtime, manager.getCwd(), manager, modelRegistry);
		const created = new AgentSession({
			agent,
			sessionManager: manager,
			// No automatic retry, so a failed turn stays failed for `/retry`.
			settings,
			imageDescriptions,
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
										contextActions.push(ctx.withdrawQueued);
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
					getSkills: () => created.skills,
					setSkillHidden: (name, hidden) => created.setSkillHidden(name, hidden),
				},
			);
		} else if (options?.host === "interactive") {
			const ctx = {
				session: created,
				sessionManager: manager,
				settings: created.settings,
				showStatus: (text: string) => {
					statuses.push(text);
				},
				showCommandReport: ({ title }: { title: string }) => {
					reports.push(title);
				},
				setToolUIContext: () => {},
				syncComposerShape: () => {},
				syncExtensionLinks: () => {},
			} as unknown as InteractiveModeContext;
			const controller = new ExtensionUiController(ctx);
			await controller.initHooksAndCustomTools();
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
			reports,
			invoking,
			prompt,
			withdrawAction: async () => {
				await created.prompt("/inspect-withdrawal");
				expect(contextActions).toHaveLength(1);
				return contextActions[0];
			},
			withdrawForInterrupt: async tags => {
				await created.prompt(`/withdraw-and-abort ${tags.join(" ")}`);
				return interruptResult;
			},
		};
	}

	it.each([{}, { origin: "outside" }] as const)(
		"submits plain text as a tagged user turn with origin %j",
		async originOptions => {
			const { api, session, manager, started } = await start();

			expect(await api.sendUserInput("hello there", { tag: "msg-1", ...originOptions })).toEqual({
				handled: "prompt",
			});
			await session.waitForIdle();

			const [turn, ...rest] = userTurns(started);
			expect(rest).toHaveLength(0);
			expect(turn).toMatchObject({ role: "user", attribution: "user" });
			expect(messageText(turn!)).toBe("hello there");
			expect(turn && "tag" in turn ? turn.tag : undefined).toBe("msg-1");
			expect(session.messages.some(message => message.role === "assistant")).toBe(true);
			const persisted = manager
				.getEntries()
				.flatMap(entry => (entry.type === "message" && entry.message.role === "user" ? [entry.message] : []));
			expect(persisted).toMatchObject([{ attribution: "user", tag: "msg-1" }]);
		},
	);

	it("withdraws the queued input under the tag and delivery chosen at admission", async () => {
		const entered = Promise.withResolvers<void>();
		const release = Promise.withResolvers<void>();
		const { api, session, mock } = await start({
			responses: [
				async () => {
					entered.resolve();
					await release.promise;
					return { content: ["first result"] };
				},
			],
		});
		let tag: string = TAG;
		let deliverAs: "followUp" | "steer" = "followUp";
		const reads: string[] = [];
		const running = session.prompt("first prompt");
		try {
			await waitForPhase(entered.promise, running, "the first model request");
			expect(
				await api.sendUserInput(TARGET, {
					get deliverAs() {
						reads.push("deliverAs");
						const selected = deliverAs;
						deliverAs = "steer";
						return selected;
					},
					get tag() {
						reads.push("tag");
						const selected = tag;
						tag = OTHER_TAG;
						return selected;
					},
				}),
			).toEqual({ handled: "prompt" });
			expect(session.withdrawQueued([TAG]).withdrawn).toEqual([
				expect.objectContaining({ tag: TAG, queue: "followUp", state: "queued" }),
			]);
			expect(reads).toEqual(["deliverAs", "tag"]);
			release.resolve();
			await running;
			expect(mock.calls).toHaveLength(1);
		} finally {
			release.resolve();
			await running;
		}
	});

	it.each(["handler", "command"] as const)(
		"withdraws only from the current session when a %s context survives rebinding",
		async kind => {
			const { session: former } = await start();
			try {
				const { session: current } = await start();
				const formerRunner = former.extensionRunner!;
				const currentRunner = current.extensionRunner!;
				const retained = kind === "handler" ? formerRunner.createContext() : formerRunner.createCommandContext();
				const initialize = currentRunner.initialize.bind(currentRunner);
				let removeWithdrawal = false;
				const rebind = spyOn(currentRunner, "initialize").mockImplementation((actions, context, ...rest) => {
					formerRunner.initialize(
						actions,
						{ ...context, withdrawQueued: removeWithdrawal ? undefined : context.withdrawQueued },
						...rest,
					);
					initialize(actions, context, ...rest);
				});
				const options: InitializeExtensionsOptions = {
					reportSendError: (_action, error) => {
						throw error;
					},
					reportRuntimeError: error => {
						throw new Error(error.error);
					},
				};
				try {
					former.agent.steer({ role: "user", content: "former input", tag: TAG, timestamp: Date.now() });
					current.agent.steer({ role: "user", content: "current input", tag: TAG, timestamp: Date.now() });
					await initializeExtensions(current, options);
					expect(retained.withdrawQueued?.([TAG]).withdrawn.map(input => messageText(input.message!))).toEqual([
						"current input",
					]);
					expect(former.getQueuedMessages().steering).toEqual(["former input"]);
					expect(current.getQueuedMessages().steering).toEqual([]);
					removeWithdrawal = true;
					await initializeExtensions(current, options);
					expect(retained.withdrawQueued).toBeUndefined();
				} finally {
					rebind.mockRestore();
				}
			} finally {
				await former.dispose();
			}
		},
	);

	it("runs an extension command locally and submits nothing", async () => {
		const { api, session, started, deployRuns } = await start();

		expect(await api.sendUserInput("/deploy staging", { tag: "msg-2" })).toEqual({ handled: "command" });
		await session.waitForIdle();

		expect(deployRuns).toEqual(["staging"]);
		expect(userTurns(started)).toHaveLength(0);
		expect(session.messages.some(message => message.role === "assistant")).toBe(false);
	});

	it("opens a tagged Send while a local extension command is still waiting", async () => {
		const commandEntered = Promise.withResolvers<void>();
		const releaseCommand = Promise.withResolvers<void>();
		const inputEntered = Promise.withResolvers<void>();
		const releaseInput = Promise.withResolvers<void>();
		const openingSetup = Promise.withResolvers<void>();
		const releaseOpening = Promise.withResolvers<void>();
		const commandTag = "local-command";
		const { api, session, started, manager, mock, deployRuns } = await start({
			onDeploy: async () => {
				commandEntered.resolve();
				await releaseCommand.promise;
			},
			onInput: async event => {
				if (event.text !== TARGET) return;
				inputEntered.resolve();
				await releaseInput.promise;
			},
			beforeAgentStart: async text => {
				if (text !== TARGET) return;
				openingSetup.resolve();
				await releaseOpening.promise;
			},
		});
		const command = api.sendUserInput("/deploy staging", { tag: commandTag });
		let sending: Promise<SendUserInputResult> | undefined;
		try {
			await waitForPhase(commandEntered.promise, command, "the local command handler");
			expect(session.hasAdmittedSubmission).toBe(true);
			expect(session.isStreaming).toBe(false);
			let settled = false;
			const settling = session.waitForAdmittedSubmissions().then(() => {
				settled = true;
			});

			sending = api.sendUserInput(TARGET, { tag: TAG });
			await waitForPhase(inputEntered.promise, sending, "the second Send's input handler");
			expect(session.withdrawQueued([commandTag, TAG])).toEqual({ withdrawn: [], taken: [] });
			expect(session.withdrawQueued([commandTag, TAG], { forInterrupt: true })).toEqual({
				withdrawn: [],
				taken: [],
			});
			releaseInput.resolve();
			await waitForPhase(openingSetup.promise, sending, "the second Send's run setup");
			expect(session.withdrawQueued([commandTag, TAG])).toEqual({ withdrawn: [], taken: [TAG] });
			expect(session.withdrawQueued([commandTag, TAG], { forInterrupt: true })).toEqual({
				withdrawn: [],
				taken: [TAG],
			});
			expect(mock.calls).toEqual([]);

			releaseOpening.resolve();
			expect(await sending).toEqual({ handled: "prompt" });
			expect(deployRuns).toEqual(["staging"]);
			expect(session.hasAdmittedSubmission).toBe(true);
			expect(settled).toBe(false);
			expect(userTurns(started).map(tagOf)).toEqual([TAG]);
			expect(persistedTranscript(manager)).toContainEqual({ tag: TAG, text: TARGET });
			expect(mock.calls).toHaveLength(1);
			expect(mock.calls[0]?.context.messages.map(messageText)).toContain(TARGET);
			releaseCommand.resolve();
			expect(await command).toEqual({ handled: "command" });
			await settling;
			expect(session.hasAdmittedSubmission).toBe(false);
		} finally {
			releaseCommand.resolve();
			releaseInput.resolve();
			releaseOpening.resolve();
			await Promise.allSettled([command, sending]);
		}
	});

	it("does not let a withdrawn setup own the next Send", async () => {
		const setup = Promise.withResolvers<void>();
		const releaseSetup = Promise.withResolvers<void>();
		const loader = Promise.withResolvers<void>();
		const releaseLoader = Promise.withResolvers<void>();
		const later = Promise.withResolvers<void>();
		const releaseLater = Promise.withResolvers<void>();
		const { api, session, mock } = await start({
			onInput: async event => {
				if (event.text !== OTHER) return;
				later.resolve();
				await releaseLater.promise;
			},
		});
		const normalize = spyOn(imageLoading, "normalizeModelContextImages").mockImplementationOnce(async () => {
			setup.resolve();
			await releaseSetup.promise;
			throw new Error("Opening setup stopped");
		});
		const first = session.prompt("Opening setup", {
			images: [{ type: "image", mimeType: "image/png", data: ONE_PIXEL_PNG }],
		});
		const stopped = first.catch(error => error);
		let pending: Promise<SendUserInputResult> | undefined;
		let following: Promise<SendUserInputResult> | undefined;
		try {
			await waitForPhase(setup.promise, first, "the opening normalization");
			session.setDeferredExtensionLoader(async () => {
				loader.resolve();
				await releaseLoader.promise;
			});
			pending = api.sendUserInput(TARGET, { tag: TAG });
			await waitForPhase(loader.promise, pending, "the pending Send's deferred loader");
			expect(session.withdrawQueued([TAG]).withdrawn.map(entry => entry.tag)).toEqual([TAG]);
			releaseSetup.resolve();
			expect(await stopped).toEqual(new Error("Opening setup stopped"));
			following = api.sendUserInput(OTHER, { tag: OTHER_TAG });
			await waitForPhase(later.promise, following, "the next Send's input hook");
			expect(session.withdrawQueued([OTHER_TAG])).toEqual({ withdrawn: [], taken: [] });
			releaseLater.resolve();
			releaseLoader.resolve();
			expect(await pending).toEqual({ handled: "withdrawn" });
			expect(await following).toEqual({ handled: "prompt" });
			expect(mock.calls[0]?.context.messages.map(messageText)).toContain(OTHER);
		} finally {
			releaseSetup.resolve();
			releaseLoader.resolve();
			releaseLater.resolve();
			await Promise.allSettled([first, pending, following]);
			normalize.mockRestore();
		}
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

	it("withdraws a second Send in its first input hook while the opening Send is in setup", async () => {
		const entered = Promise.withResolvers<void>();
		const release = Promise.withResolvers<void>();
		const later: string[] = [];
		const openingSetup = Promise.withResolvers<void>();
		const releaseOpening = Promise.withResolvers<void>();
		const openingText = "first Send owns the run";
		const openerTag = "opening-send";
		const { api, session, started, mock } = await start({
			beforeAgentStart: async text => {
				if (text !== openingText) return;
				openingSetup.resolve();
				await releaseOpening.promise;
			},
			onInput: async event => {
				if (event.text !== TARGET) return;
				entered.resolve();
				await release.promise;
				return { text: "transformed input" };
			},
			secondInput: event => {
				later.push(event.text);
				if (event.text !== openingText) return { handled: true };
			},
		});
		const opening = api.sendUserInput(openingText, { tag: openerTag });
		let sending: Promise<SendUserInputResult> | undefined;
		try {
			await waitForPhase(openingSetup.promise, opening, "opening Send setup");
			sending = api.sendUserInput(TARGET, { tag: TAG });
			await waitForPhase(entered.promise, sending, "the first input hook");
			expect(session.withdrawQueued([openerTag, TAG], { forInterrupt: true })).toEqual({
				withdrawn: [{ tag: TAG, queue: "steering", state: "admitting", companions: [] }],
				taken: [openerTag],
			});
			release.resolve();
			expect(await sending).toEqual({ handled: "withdrawn" });
			expect(later).toEqual([openingText]);
			expect(userTurns(started)).toEqual([]);
			expect(mock.calls).toEqual([]);
			assertTagGone(session);
			releaseOpening.resolve();
			expect(await opening).toEqual({ handled: "prompt" });
			expect(userTurns(started).map(tagOf)).toEqual([openerTag]);
			expect(mock.calls).toHaveLength(1);
			expect(JSON.stringify(mock.calls[0]?.context.messages)).not.toContain(TARGET);
		} finally {
			release.resolve();
			releaseOpening.resolve();
			await Promise.allSettled([opening, sending]);
		}
	});

	it("W10a: withdraws an admission at the deferred extension load without changing other sends", async () => {
		const streaming = Promise.withResolvers<void>();
		const finish = Promise.withResolvers<void>();
		const loading = Promise.withResolvers<void>();
		const loaded = Promise.withResolvers<void>();
		const opener = "opening Send";
		const openerTag = "opening-send";
		const { api, session, manager, mock } = await start({
			inspectWithdrawal: true,
			responses: [
				async () => {
					streaming.resolve();
					await finish.promise;
					return { content: ["opening answer"] };
				},
			],
		});
		session.agent.setSteeringMode("all");
		const running = api.sendUserInput(opener, { tag: openerTag });
		let sending: Promise<SendUserInputResult> | undefined;
		try {
			await waitForPhase(streaming.promise, running, "the opening request");
			session.setDeferredExtensionLoader(async () => {
				loading.resolve();
				await loaded.promise;
			});
			sending = api.sendUserInput(TARGET, { tag: TAG });
			await waitForPhase(loading.promise, sending, "the deferred extension load");
			expect(session.withdrawQueued([openerTag, TAG]).withdrawn).toEqual([
				{ tag: TAG, queue: "steering", state: "admitting", companions: [] },
			]);
			loaded.resolve();
			expect(await sending).toEqual({ handled: "withdrawn" });
			expect(await api.sendUserInput(OTHER, { tag: OTHER_TAG })).toEqual({ handled: "prompt" });
			expect(await api.sendUserInput(TYPED)).toEqual({ handled: "prompt" });
			expect(pendingInput(session).map(messageText)).toEqual([OTHER, TYPED]);
			finish.resolve();
			expect(await running).toEqual({ handled: "prompt" });
			await session.waitForIdle();
			expect(mock.calls).toHaveLength(2);
			expect(JSON.stringify(mock.calls[0]?.context.messages)).toContain(opener);
			expect(JSON.stringify(mock.calls[1]?.context.messages)).toContain(OTHER);
			expect(JSON.stringify(mock.calls[1]?.context.messages)).toContain(TYPED);
			expect(JSON.stringify(mock.calls.map(call => call.context.messages))).not.toContain(TARGET);
			expect(
				persistedTranscript(manager).filter(item => [openerTag, TAG, OTHER_TAG].includes(item.tag ?? "")),
			).toEqual([
				{ text: opener, tag: openerTag },
				{ text: OTHER, tag: OTHER_TAG },
			]);
			expect(persistedTranscript(manager)).toContainEqual({ text: TYPED, tag: undefined });
		} finally {
			loaded.resolve();
			finish.resolve();
			await Promise.allSettled([running, sending]);
		}
	});

	it.each([
		{ stage: "credential", idle: false, shared: false },
		{ stage: "request", idle: false, shared: false },
		{ stage: "credential", idle: true, shared: false },
		{ stage: "credential", idle: false, shared: true },
		{ stage: "queued", idle: false, shared: false },
		{ stage: "dequeued", idle: false, shared: false },
		{ stage: "before preparation", idle: false, shared: false },
	] as const)("W10b: $stage withdrawal (idle: $idle, shared: $shared)", async ({ stage, idle, shared }) => {
		tempDir = await fs.mkdtemp(path.join(os.tmpdir(), "omp-withdraw-vision-"));
		const bundled = getBundledModel("anthropic", "claude-sonnet-4-5");
		if (!bundled) throw new Error("Expected the bundled vision test model");
		const textOnly: Model = { ...bundled, input: ["text"] };
		const image = { type: "image", mimeType: "image/png", data: ONE_PIXEL_PNG } as const;
		const input = idle ? `${TARGET} ^${establishedSelector}` : TARGET;
		const opener = "open a turn before attaching an image";
		const queued = stage === "queued" || stage === "before preparation";
		const deliversSurvivor = stage === "queued";
		const ownerDescription = "description for the kept attachment";
		const description = "description for the withdrawn attachment";
		const sessionManager = SessionManager.create(tempDir, path.join(tempDir, "sessions"), new FileSessionStorage());
		const localProtocolOptions = {
			getArtifactsDir: () => sessionManager.getArtifactsDir(),
			getSessionId: () => sessionManager.getSessionId(),
		};
		const urlContext = { localProtocolOptions };
		const router = InternalUrlRouter.instance();
		const normalized = (
			await imageLoading.normalizeModelContextImages([image], { model: textOnly, autoResize: true })
		)?.[0];
		if (!normalized) throw new Error("Expected a normalized test image");
		let imageUrl: string | undefined;
		const directoryContents = async () => {
			const root = resolveLocalRoot(localProtocolOptions);
			const names = await fs.readdir(root).catch((error: unknown) => {
				if (!isRecord(error) || error.code !== "ENOENT") throw error;
				return [] as string[];
			});
			return Promise.all(
				names.sort().map(async name => [name, (await fs.readFile(path.join(root, name))).toString("base64")]),
			);
		};
		const checkFile = async (exists: boolean) => {
			const listing = await router.resolve("local://", urlContext);
			// The description sidecar is another real file; identify the image by its artifact path, not listing order.
			// U normalizes the attachment for the text-only model, which may store it as WebP.
			const listedUrl = String(listing.content).match(/\]\((local:\/\/image-[^)]+\.(?:png|webp))\)/)?.[1];
			const file = listedUrl === undefined ? null : await router.locate(listedUrl, urlContext);
			if (exists) {
				expect(listing.content).toContain("2 files available:");
				expect(listedUrl).toBeDefined();
				imageUrl = listedUrl;
				expect(file).not.toBeNull();
				expect((await fs.readFile(file!)).toString("base64")).toBe(normalized.data);
				expect(await fs.readFile(`${file}.description.md`, "utf8")).toBe(ownerDescription);
				expect(await directoryContents()).toEqual([
					[path.basename(file!), normalized.data],
					[`${path.basename(file!)}.description.md`, Buffer.from(ownerDescription).toString("base64")],
				]);
			} else {
				expect(listing.content).toContain("(empty)");
				expect(listedUrl).toBeUndefined();
				expect(file).toBeNull();
				expect(await directoryContents()).toEqual([]);
			}
			return file;
		};
		let fileAtNextCall: string | null | undefined;
		const normalizing = Promise.withResolvers<void>();
		const releaseNormalization = Promise.withResolvers<void>();
		const streaming = Promise.withResolvers<void>();
		const finish = Promise.withResolvers<void>();
		const credentialReached = Promise.withResolvers<void>();
		const releaseCredential = Promise.withResolvers<void>();
		const requestReached = Promise.withResolvers<void>();
		const releaseResponse = Promise.withResolvers<void>();
		const dequeued = Promise.withResolvers<void>();
		const releaseDequeued = Promise.withResolvers<void>();
		const { api, session, manager, mock, started, withdrawAction } = await start({
			inspectWithdrawal: true,
			model: textOnly,
			sessionManager,
			onInput: event => {
				if (event.text === input) return { images: stage === "request" ? [image, image] : [image] };
				if ((shared && event.text === opener) || (deliversSurvivor && event.text === OTHER))
					return { images: [image] };
				return undefined;
			},
			transformProviderContext: async context => {
				if (
					(stage === "dequeued" || shared) &&
					context.messages.some(message => messageText(message).includes(TARGET))
				) {
					dequeued.resolve();
					await releaseDequeued.promise;
				}
				return context;
			},
			responses: [
				async () => {
					streaming.resolve();
					await finish.promise;
					return { content: ["opening answer"] };
				},
				async () => {
					fileAtNextCall = await checkFile(shared || deliversSurvivor);
					return { content: ["next answer"] };
				},
			],
		});
		const withdraw = (await withdrawAction()) as WithdrawQueued;
		const requests: string[] = [];
		const server = Bun.serve({
			hostname: "127.0.0.1",
			port: 0,
			async fetch(request) {
				if (request.method !== "POST" || new URL(request.url).pathname !== "/v1/messages") {
					return new Response("Unexpected vision request", { status: 404 });
				}
				const body = await request.text();
				const forOwner = shared || deliversSurvivor;
				if (!forOwner) {
					requests.push(body);
					requestReached.resolve();
					if (stage === "request") await releaseResponse.promise;
				}
				return streamedAnswer(
					requests.length + 1,
					{ type: "text", text: "" },
					[{ type: "text_delta", text: forOwner ? ownerDescription : description }],
					"end_turn",
				);
			},
		});
		const vision = { ...bundled, baseUrl: server.url.origin };
		const list = spyOn(modelRegistry, "getAvailable").mockReturnValue([vision]);
		const getApiKey = spyOn(modelRegistry, "getApiKey").mockResolvedValue("test-key");
		let visionSignal: AbortSignal | undefined;
		const resolver = spyOn(modelRegistry, "resolver").mockImplementation(() => async ({ signal }) => {
			visionSignal = signal;
			if (stage === "credential" && !shared) {
				credentialReached.resolve();
				await releaseCredential.promise;
			}
			return "test-key";
		});
		const normalizeImages = imageLoading.normalizeModelContextImages;
		const imageBoundary = idle ? spyOn(imageLoading, "normalizeModelContextImages") : undefined;
		const removeGate =
			stage === "before preparation"
				? session.agent.addBeforeQueuedMessageDequeueHook(async () => {
						if (!session.agent.peekSteeringQueue().some(message => tagOf(message) === TAG)) return;
						dequeued.resolve();
						await releaseDequeued.promise;
					})
				: undefined;
		let running: Promise<SendUserInputResult> | undefined;
		let sending: Promise<SendUserInputResult> | undefined;
		let stopping: Promise<void> | undefined;
		try {
			if (imageBoundary) {
				imageBoundary.mockImplementationOnce(async (images, options) => {
					const result = await normalizeImages(images, options);
					normalizing.resolve();
					await releaseNormalization.promise;
					return result;
				});
				sending = api.sendUserInput(input, { tag: TAG });
				await waitForPhase(normalizing.promise, sending, "idle image normalization");
				expect(session.isStreaming).toBe(false);
				expect(withdraw([TAG])).toEqual({ withdrawn: [], taken: [] });
				expect(readModelMentions(manager.getBranch())).toEqual([]);
			}
			running = api.sendUserInput(opener, { tag: "opening-send" });
			await waitForPhase(streaming.promise, running, "the opening request");
			sending ??= api.sendUserInput(input, { tag: TAG });
			releaseNormalization.resolve();
			expect(await sending).toEqual({ handled: "prompt" });
			if (deliversSurvivor) {
				expect(await api.sendUserInput(OTHER, { tag: OTHER_TAG })).toEqual({ handled: "prompt" });
			}
			if (stage !== "queued") {
				finish.resolve();
				const reached =
					shared || stage === "dequeued" || stage === "before preparation"
						? dequeued.promise
						: stage === "credential"
							? credentialReached.promise
							: requestReached.promise;
				await withTimeout(
					waitForPhase(reached, running, "attachment preparation"),
					2_000,
					"attachment did not reach its preparation boundary",
				);
			}
			if (stage === "request") {
				const request = JSON.parse(requests[0]!);
				expect(request.messages[0]).toMatchObject({
					role: "user",
					content: [
						{ type: "image", source: { type: "base64", data: expect.stringMatching(/^[A-Za-z0-9+/]{16}/) } },
						{ type: "text" },
					],
				});
			}
			const requestCount = shared || queued || stage === "credential" ? 0 : 1;
			expect(requests).toHaveLength(requestCount);
			const ownedPath = await checkFile(shared);
			const acceptedBaseline = await directoryContents();
			const result = withdraw([TAG], { forInterrupt: !queued });
			if (!queued) stopping = session.abort({ reason: USER_INTERRUPT_LABEL });
			expect(result.taken).toEqual([]);
			expect(result.withdrawn).toEqual([
				expect.objectContaining({
					tag: TAG,
					queue: "steering",
					state: queued ? "queued" : "dequeued",
					// U `e90473d48b` queues a notice of the aliases a message references with it.
					companions: idle ? [expect.objectContaining({ customType: "session-agent-notice" })] : [],
				}),
			]);
			if ((stage === "credential" && !shared) || stage === "request") expect(visionSignal?.aborted).toBe(true);
			expect(await checkFile(shared)).toBe(ownedPath);
			expect(await directoryContents()).toEqual(acceptedBaseline);
			releaseCredential.resolve();
			releaseResponse.resolve();
			releaseDequeued.resolve();
			expect(requests).toHaveLength(requestCount);
			assertTagGone(session);
			expect(session.agent.hasQueuedAsides?.()).toBe(false);
			finish.resolve();
			await running;
			await stopping;
			await session.waitForIdle();
			if (!deliversSurvivor)
				expect(await api.sendUserInput(OTHER, { tag: OTHER_TAG })).toEqual({ handled: "prompt" });
			expect(fileAtNextCall).toBe(await checkFile(shared || deliversSurvivor));
			expect(requests).toHaveLength(requestCount);
			expect(mock.calls).toHaveLength(2);
			const modelRequests = JSON.stringify(mock.calls.map(call => call.context.messages));
			for (const marker of [TARGET, description, establishedSelector, agentNoticeMarker])
				expect(modelRequests).not.toContain(marker);
			if (shared || deliversSurvivor) {
				expect(modelRequests).toContain(ownerDescription);
				expect(mock.calls[shared ? 0 : 1]?.context.messages.map(messageText).join("\n")).toContain(imageUrl!);
				const ownerTag = shared ? "opening-send" : OTHER_TAG;
				const ownerRecord = manager
					.getBranch()
					.find(entry => entry.type === "message" && "tag" in entry.message && entry.message.tag === ownerTag);
				// Bun's `toMatchObject` writes an asymmetric matcher into the received object, which would replace this
				// live message's content; read the field and match it with `toEqual` instead.
				expect(ownerRecord?.type).toBe("message");
				expect(
					ownerRecord?.type === "message" && "content" in ownerRecord.message
						? ownerRecord.message.content
						: undefined,
				).toEqual(expect.arrayContaining([normalized]));
				expect(await fs.readFile(`${fileAtNextCall}.description.md`, "utf8")).toBe(ownerDescription);
				if (shared) expect(await directoryContents()).toEqual(acceptedBaseline);
			} else expect(modelRequests).not.toContain('<image path="');
			// U describes an attachment at request time, in the message that carries it (the image decision).
			expect(mock.calls[0]?.context.messages.some(message => messageText(message).startsWith(opener))).toBe(true);
			expect(mock.calls[1]?.context.messages.some(message => messageText(message).startsWith(OTHER))).toBe(true);
			expect(persistedTranscript(manager)).toContainEqual({ text: opener, tag: "opening-send" });
			expect(persistedTranscript(manager)).toContainEqual({ text: OTHER, tag: OTHER_TAG });
			expect(readModelMentions(manager.getBranch())).toEqual([]);
			expect(session.getSessionAgents()).toEqual([]);
			expect(started.map(tagOf)).not.toContain(TAG);
			expect(persistedTranscript(manager).map(item => item.tag)).not.toContain(TAG);
			expect(
				manager
					.getBranch()
					.filter(
						entry => entry.type === "custom_message" && entry.customType === IMAGE_ATTACHMENT_DESCRIPTION_TYPE,
					),
			).toEqual([]);
			expect(manager.getBranch()).not.toContainEqual(
				expect.objectContaining({ type: "custom_message", customType: "session-agent-notice" }),
			);
		} finally {
			withdraw([TAG]);
			releaseNormalization.resolve();
			releaseCredential.resolve();
			releaseResponse.resolve();
			releaseDequeued.resolve();
			finish.resolve();
			await Promise.allSettled([running, sending, stopping]);
			removeGate?.();
			imageBoundary?.mockRestore();
			server.stop(true);
			resolver.mockRestore();
			getApiKey.mockRestore();
			list.mockRestore();
		}
	});

	it("leaves no picture file under local:// for a pi.sendMessage card a Stop withdraws from a run", async () => {
		tempDir = await fs.mkdtemp(path.join(os.tmpdir(), "omp-withdraw-card-picture-"));
		const bundled = getBundledModel("anthropic", "claude-sonnet-4-5");
		if (!bundled) throw new Error("Expected the bundled vision test model");
		const sessionManager = SessionManager.create(tempDir, path.join(tempDir, "sessions"), new FileSessionStorage());
		const description = "description for the withdrawn card's picture";
		const streaming = Promise.withResolvers<void>();
		const finish = Promise.withResolvers<void>();
		const prepared = Promise.withResolvers<string>();
		const release = Promise.withResolvers<void>();
		const { api, session, manager, mock } = await start({
			model: { ...bundled, input: ["text"] },
			sessionManager,
			transformProviderContext: async context => {
				if (context.messages.some(message => messageText(message).includes(TARGET))) {
					prepared.resolve(JSON.stringify(context.messages));
					await release.promise;
				}
				return context;
			},
			responses: [
				async () => {
					streaming.resolve();
					await finish.promise;
					return { content: ["opening answer"] };
				},
			],
		});
		const server = Bun.serve({
			hostname: "127.0.0.1",
			port: 0,
			fetch: () =>
				streamedAnswer(1, { type: "text", text: "" }, [{ type: "text_delta", text: description }], "end_turn"),
		});
		const list = spyOn(modelRegistry, "getAvailable").mockReturnValue([{ ...bundled, baseUrl: server.url.origin }]);
		const getApiKey = spyOn(modelRegistry, "getApiKey").mockResolvedValue("test-key");
		const resolver = spyOn(modelRegistry, "resolver").mockImplementation(() => async () => "test-key");
		let running: Promise<SendUserInputResult> | undefined;
		let stopping: Promise<void> | undefined;
		try {
			running = api.sendUserInput("open a turn before the card arrives");
			await waitForPhase(streaming.promise, running, "the opening request");
			await api.sendMessage(
				{
					customType: "bridge-card",
					content: [
						{ type: "text", text: TARGET },
						{ type: "image", mimeType: "image/png", data: ONE_PIXEL_PNG },
					],
					display: true,
					tag: TAG,
				},
				{ deliverAs: "aside", triggerTurn: true },
			);
			finish.resolve();
			const request = await withTimeout(
				waitForPhase(prepared.promise, running, "the card's request"),
				2_000,
				"the card's picture was not described",
			);
			expect(request).toContain(description);
			const result = session.withdrawQueued([TAG], { forInterrupt: true });
			stopping = session.abort({ reason: USER_INTERRUPT_LABEL });
			release.resolve();
			await running;
			await stopping;
			await session.waitForIdle();
			const root = resolveLocalRoot({
				getArtifactsDir: () => manager.getArtifactsDir(),
				getSessionId: () => manager.getSessionId(),
			});
			const files = await fs.readdir(root).catch((error: unknown) => {
				if (!isRecord(error) || error.code !== "ENOENT") throw error;
				return [] as string[];
			});
			expect(files).toEqual([]);
			expect(persistedTranscript(manager).map(item => item.tag)).not.toContain(TAG);
			expect(mock.calls).toHaveLength(1);
			expect(result).toEqual({
				withdrawn: [expect.objectContaining({ tag: TAG, queue: "aside", state: "drained" })],
				taken: [],
			});
		} finally {
			finish.resolve();
			release.resolve();
			await Promise.allSettled([running, stopping]);
			server.stop(true);
			resolver.mockRestore();
			getApiKey.mockRestore();
			list.mockRestore();
		}
	});

	it("C16: a card a Stop withdraws while a plugin reload holds it is never sent, and the cards beside it are sent once", async () => {
		const { api, session, manager, mock, started } = await start();
		const reloading = Promise.withResolvers<void>();
		const release = Promise.withResolvers<void>();
		api.on("resources_discover", async () => {
			reloading.resolve();
			await release.promise;
		});
		const reload = api.sendUserInput("/reload-plugins");
		try {
			await waitForPhase(reloading.promise, reload, "its discovery round held the cards");
			for (const [content, tag] of [
				[TARGET, TAG],
				[OTHER, OTHER_TAG],
				[TYPED, undefined],
			] as const) {
				await api.sendMessage(
					{ customType: "bridge-card", content, display: true, tag },
					{ deliverAs: "aside", triggerTurn: true },
				);
			}
			const result = session.withdrawQueued([TAG], { forInterrupt: true });
			await session.abort({ reason: USER_INTERRUPT_LABEL });
			release.resolve();
			await reload;
			await session.extensionRunner?.sends.drain();
			await session.waitForIdle();

			const requests = mock.calls.map(call => JSON.stringify(call.context.messages));
			expect(requests.filter(request => request.includes(TARGET))).toEqual([]);
			expect([OTHER, TYPED].map(text => (requests.at(-1) ?? "").split(text).length - 1)).toEqual([1, 1]);
			expect(persistedTranscript(manager).filter(({ text }) => [TARGET, OTHER, TYPED].includes(text))).toEqual([
				{ text: OTHER, tag: OTHER_TAG },
				{ text: TYPED, tag: undefined },
			]);
			expect(started.map(tagOf)).not.toContain(TAG);
			expect(result).toEqual({
				withdrawn: [{ tag: TAG, queue: "aside", state: "admitting", companions: [] }],
				taken: [],
			});
		} finally {
			release.resolve();
			await reload;
		}
	});

	it("omits an attachment notice when a queued input cannot publish the file", async () => {
		tempDir = await fs.mkdtemp(path.join(os.tmpdir(), "omp-queued-attachment-"));
		const model = getBundledModel("anthropic", "claude-sonnet-4-5");
		if (!model) throw new Error("Expected the bundled vision test model");
		const manager = SessionManager.create(tempDir, path.join(tempDir, "sessions"), new FileSessionStorage());
		const started = Promise.withResolvers<void>();
		const release = Promise.withResolvers<void>();
		const models = spyOn(modelRegistry, "getAvailable").mockReturnValue([]);
		const transformed = "derived from an attachment description";
		let transformedNotice = false;
		let draftUrl: string | undefined;
		const localRoot = resolveLocalRoot({
			getArtifactsDir: () => manager.getArtifactsDir(),
			getSessionId: () => manager.getSessionId(),
		});
		const { api, session, mock } = await start({
			inspectWithdrawal: true,
			model: { ...model, input: ["text"] },
			sessionManager: manager,
			onInput: event =>
				event.text === TARGET
					? { images: [{ type: "image", mimeType: "image/png", data: ONE_PIXEL_PNG }] }
					: undefined,
			// U describes the image when its request is prepared and names the file it will publish
			// (`7f31531c97`). The file then cannot be published: its root is occupied once the draft names it.
			transformProviderContext: async context => {
				const draft = context.messages
					.map(messageText)
					.join("\n")
					.match(/local:\/\/image-[^"]+/)?.[0];
				if (!draft) return context;
				transformedNotice = true;
				draftUrl = draft;
				await fs.mkdir(path.dirname(localRoot), { recursive: true });
				await fs.rmdir(localRoot).catch((error: unknown) => {
					if (!isRecord(error) || error.code !== "ENOENT") throw error;
				});
				await Bun.write(localRoot, "the attachment directory is occupied");
				return {
					...context,
					messages: [...context.messages, { role: "developer", content: transformed, timestamp: Date.now() }],
				};
			},
			responses: [
				async () => {
					started.resolve();
					await release.promise;
					return { content: ["opening answer"] };
				},
				{ content: ["queued answer"] },
			],
		});
		const running = session.prompt("hold the first request while the attachment queues");
		try {
			await waitForPhase(started.promise, running, "the opening request");
			expect(await api.sendUserInput(TARGET, { tag: TAG })).toEqual({ handled: "prompt" });
			release.resolve();
			await running;
			await session.waitForIdle();
			expect(mock.calls[1]?.context.messages.map(messageText)).toContain(TARGET);
			expect(persistedTranscript(manager)).toContainEqual({ text: TARGET, tag: TAG });
			expect({
				request: mock.calls[1]?.context.messages.some(message => messageText(message).includes("local://image-")),
				transcript: manager
					.getBranch()
					.some(
						entry => entry.type === "custom_message" && entry.customType === IMAGE_ATTACHMENT_DESCRIPTION_TYPE,
					),
			}).toEqual({ request: false, transcript: false });
			expect(transformedNotice).toBe(true);
			// No request names the file that was not published.
			expect(draftUrl).toBeDefined();
			expect(JSON.stringify(mock.calls.map(call => call.context.messages))).not.toContain(draftUrl!);
			// The corrected request leaves the image out of its message (`ImageDescriptions.withDescriptions`).
			const queued = mock.calls[1]?.context.messages.find(message => messageText(message) === TARGET);
			expect(queued?.content).toEqual([expect.objectContaining({ type: "text", text: TARGET })]);
			expect(mock.calls[1]?.context.messages.map(messageText)).not.toContain(transformed);
			expect(await Bun.file(localRoot).text()).toBe("the attachment directory is occupied");
			// No saved description of the image is left: nothing under the occupied root, no staging directory.
			const stagingParent = path.dirname(path.dirname(localRoot));
			expect((await fs.readdir(stagingParent)).filter(name => name.startsWith(".image-"))).toEqual([]);
		} finally {
			release.resolve();
			await running;
			models.mockRestore();
		}
	});

	it.each([
		{ label: "withdraws queued input while corrected attachment context is still preparing", withdraw: true },
		{ label: "retains queued attachments after ordinary abort during correction", withdraw: false },
	])("$label", async ({ withdraw }) => {
		tempDir = await fs.mkdtemp(path.join(os.tmpdir(), "omp-attachment-correction-"));
		const model = getBundledModel("anthropic", "claude-sonnet-4-5");
		if (!model) throw new Error("Expected the bundled model");
		const manager = SessionManager.create(tempDir, path.join(tempDir, "sessions"), new FileSessionStorage());
		const localProtocolOptions = {
			getArtifactsDir: () => manager.getArtifactsDir(),
			getSessionId: () => manager.getSessionId(),
		};
		const started = Promise.withResolvers<void>();
		const release = Promise.withResolvers<void>();
		const correcting = Promise.withResolvers<void>();
		const releaseCorrection = Promise.withResolvers<void>();
		const otherImage = await new Bun.Image(Buffer.from(ONE_PIXEL_PNG, "base64"))
			.resize(8, 4, { fit: "fill", filter: "nearest" })
			.png()
			.toBase64();
		const expectedImages = await imageLoading.normalizeModelContextImages(
			[ONE_PIXEL_PNG, otherImage].map(data => ({ type: "image" as const, mimeType: "image/png", data })),
			{ model: { ...model, input: ["text"] }, autoResize: true },
		);
		if (!expectedImages) throw new Error("Expected normalized test images");
		// Each image is described at request time for the text-only model, and each gets its own description.
		const descriptions = new Map([
			[expectedImages[0]!.data, "the first attachment, a single pixel"],
			[expectedImages[1]!.data, "the second attachment, eight pixels wide and four high"],
		]);
		const server = Bun.serve({
			hostname: "127.0.0.1",
			port: 0,
			async fetch(request) {
				if (request.method !== "POST" || new URL(request.url).pathname !== "/v1/messages") {
					return new Response("Unexpected vision request", { status: 404 });
				}
				const body = await request.text();
				const description = [...descriptions].find(([data]) => body.includes(data))?.[1];
				return streamedAnswer(
					1,
					{ type: "text", text: "" },
					[{ type: "text_delta", text: description ?? "an image this input did not attach" }],
					"end_turn",
				);
			},
		});
		const models = spyOn(modelRegistry, "getAvailable").mockReturnValue([{ ...model, baseUrl: server.url.origin }]);
		const getApiKey = spyOn(modelRegistry, "getApiKey").mockResolvedValue("test-key");
		const resolver = spyOn(modelRegistry, "resolver").mockImplementation(() => async () => "test-key");
		let pathToKeep: string | undefined;
		let pathToBlock: string | undefined;
		let heldCorrection = false;
		const { api, session, mock } = await start({
			inspectWithdrawal: true,
			model: { ...model, input: ["text"] },
			sessionManager: manager,
			onInput: event =>
				event.text === TARGET
					? { images: [ONE_PIXEL_PNG, otherImage].map(data => ({ type: "image", mimeType: "image/png", data })) }
					: undefined,
			transformProviderContext: async context => {
				const text = context.messages.map(messageText).join("\n");
				if (!text.includes(TARGET)) return context;
				const names = [...text.matchAll(/path="local:\/\/([^"]+)"/g)].map(match => match[1]!);
				if (!pathToKeep) {
					expect(names).toHaveLength(2);
					const localRoot = resolveLocalRoot(localProtocolOptions);
					pathToKeep = path.join(localRoot, names[0]!);
					pathToBlock = path.join(localRoot, names[1]!);
					await fs.mkdir(pathToBlock, { recursive: true });
				} else if (!heldCorrection) {
					heldCorrection = true;
					expect(names).toEqual([path.basename(pathToKeep)]);
					correcting.resolve();
					await releaseCorrection.promise;
				}
				return context;
			},
			responses: [
				async () => {
					started.resolve();
					await release.promise;
					return { content: ["opening answer"] };
				},
				{ content: ["next answer"] },
			],
		});
		const running = session.prompt("hold the opening request");
		let aborting: Promise<void> | undefined;
		try {
			await waitForPhase(started.promise, running, "the opening request");
			expect(await api.sendUserInput(TARGET, { tag: TAG })).toEqual({ handled: "prompt" });
			release.resolve();
			await withTimeout(
				waitForPhase(correcting.promise, running, "the corrected provider transform"),
				2_000,
				"the corrected provider transform did not start",
			);
			const publishedBeforeStop = await Bun.file(pathToKeep!).exists();
			const result = withdraw ? session.withdrawQueued([TAG], { forInterrupt: true }) : undefined;
			aborting = session.abort({ reason: USER_INTERRUPT_LABEL });
			if (!withdraw) await fs.rmdir(pathToBlock!);
			releaseCorrection.resolve();
			if (result) {
				expect({
					withdrawn: result.withdrawn.map(({ tag, state }) => ({ tag, state })),
					taken: result.taken,
					publishedBeforeStop,
				}).toEqual({ withdrawn: [{ tag: TAG, state: "dequeued" }], taken: [], publishedBeforeStop: false });
			} else {
				expect(publishedBeforeStop).toBe(false);
			}
			await aborting;
			await running;
			await session.waitForIdle();
			if (!withdraw) {
				expect(mock.calls).toHaveLength(2);
				const keptUrl = `local://${path.basename(pathToKeep!)}`;
				const blockedUrl = `local://${path.basename(pathToBlock!)}`;
				const sent = mock.calls[1]!.context.messages.map(messageText).join("\n");
				expect(sent).toContain(TARGET);
				expect(sent).toContain(keptUrl);
				expect(sent).toContain(blockedUrl);
				expect(persistedTranscript(manager).filter(message => message.tag === TAG)).toEqual([
					{ text: TARGET, tag: TAG },
				]);
				const notices = manager
					.getBranch()
					.filter(
						entry => entry.type === "custom_message" && entry.customType === IMAGE_ATTACHMENT_DESCRIPTION_TYPE,
					);
				expect(notices).toEqual([]);
				const recorded = manager
					.getBranch()
					.find(entry => entry.type === "message" && "tag" in entry.message && entry.message.tag === TAG);
				expect(recorded).toMatchObject({ type: "message", message: { role: "user" } });
				if (
					recorded?.type !== "message" ||
					recorded.message.role !== "user" ||
					!Array.isArray(recorded.message.content)
				) {
					throw new Error("Expected the original tagged image input in the transcript");
				}
				expect(recorded.message.content.filter(part => part.type === "image")).toEqual(expectedImages);
				const accepted: string[] = [];
				for (const attachment of [pathToKeep!, pathToBlock!]) {
					const bytes = await fs.readFile(attachment);
					expect(path.parse(attachment).name).toBe(`image-${Bun.hash(bytes.toString("base64")).toString(16)}`);
					// The retried request and the saved sidecar both hold this image's own accepted description.
					const description = descriptions.get(bytes.toString("base64"));
					if (!description) throw new Error(`Expected ${attachment} to hold one of the attached images`);
					accepted.push(description);
					expect(sent).toContain(`<image path="local://${path.basename(attachment)}">\n${description}\n</image>`);
					expect(await fs.readFile(`${attachment}.description.md`, "utf8")).toBe(description);
				}
				expect(accepted.sort()).toEqual([...descriptions.values()].sort());
				return;
			}
			expect(mock.calls).toHaveLength(1);
			expect(persistedTranscript(manager).map(message => message.tag)).not.toContain(TAG);
			expect(
				manager
					.getBranch()
					.some(
						entry => entry.type === "custom_message" && entry.customType === IMAGE_ATTACHMENT_DESCRIPTION_TYPE,
					),
			).toBe(false);
			expect(await Bun.file(pathToKeep!).exists()).toBe(false);
			expect((await fs.stat(pathToBlock!)).isDirectory()).toBe(true);
			// No saved description of the withdrawn input remains: the occupying directory is all the root holds.
			expect(await Bun.file(`${pathToKeep!}.description.md`).exists()).toBe(false);
			expect(await Bun.file(`${pathToBlock!}.description.md`).exists()).toBe(false);
			expect(await fs.readdir(path.dirname(pathToKeep!))).toEqual([path.basename(pathToBlock!)]);
			await session.prompt("a later independent request");
			expect(mock.calls).toHaveLength(2);
			const next = mock.calls[1]!.context.messages.map(messageText).join("\n");
			expect(next).not.toContain(TARGET);
			expect(next).not.toContain("local://image-");
		} finally {
			release.resolve();
			releaseCorrection.resolve();
			await Promise.allSettled([running, aborting]);
			server.stop(true);
			resolver.mockRestore();
			getApiKey.mockRestore();
			models.mockRestore();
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

	it.each([{}, { origin: "outside" }] as const)(
		"invokes a tagged user skill prompt with origin %j",
		async originOptions => {
			tempDir = await fs.mkdtemp(path.join(os.tmpdir(), `omp-send-user-input-${Snowflake.next()}-`));
			const skillPath = path.join(tempDir, "SKILL.md");
			await Bun.write(
				skillPath,
				"---\nname: reviewer\ndescription: Review code\n---\n\nReview the supplied code.\n",
			);
			const { api, session, manager, started } = await start({
				skills: [
					{
						name: "reviewer",
						description: "Review code",
						filePath: skillPath,
						baseDir: tempDir,
						source: "project",
					},
				],
			});

			expect(await api.sendUserInput("/skill:reviewer focus on risks", { tag: "msg-4", ...originOptions })).toEqual({
				handled: "skill",
			});
			await session.waitForIdle();

			const [turn, ...rest] = userTurns(started);
			expect(rest).toHaveLength(0);
			expect(turn?.role).toBe("custom");
			expect(turn && turn.role === "custom" ? turn.customType : undefined).toBe(SKILL_PROMPT_MESSAGE_TYPE);
			expect(turn && turn.role === "custom" ? turn.attribution : undefined).toBe("user");
			expect(messageText(turn!)).toContain("Review the supplied code.");
			expect(turn && "tag" in turn ? turn.tag : undefined).toBe("msg-4");
			const persisted = manager.getEntries().flatMap(entry => (entry.type === "custom_message" ? [entry] : []));
			expect(persisted).toMatchObject([{ attribution: "user", tag: "msg-4" }]);
			expect(
				manager
					.buildSessionContext()
					.messages.filter(message => message.role === "custom" && message.tag === "msg-4"),
			).toMatchObject([{ customType: SKILL_PROMPT_MESSAGE_TYPE, attribution: "user" }]);
		},
	);

	it.each([{}, { origin: "outside" }] as const)(
		"runs a built-in's tagged user prompt and forces its tool with origin %j",
		async originOptions => {
			let executions = 0;
			const noop: AgentTool = {
				name: "noop",
				label: "No-op",
				description: "Complete the requested check",
				parameters: type({}),
				execute: async () => {
					executions += 1;
					return { content: [{ type: "text", text: "checked" }] };
				},
			};
			const { api, session, manager, started, mock } = await start({
				tools: [noop],
				responses: [
					{ content: [{ type: "toolCall", name: "noop", arguments: {} }] },
					{ content: ["Check complete"] },
				],
			});

			expect(
				await api.sendUserInput("/force:noop Check the supplied change", { tag: "forced-input", ...originOptions }),
			).toEqual({ handled: "prompt", output: "Next turn forced to use noop." });
			await session.waitForIdle();

			const turns = userTurns(started);
			expect(turns).toMatchObject([{ role: "user", attribution: "user", tag: "forced-input" }]);
			expect(turns.map(messageText)).toEqual(["Check the supplied change"]);
			expect(
				manager
					.getEntries()
					.flatMap(entry => (entry.type === "message" && entry.message.role === "user" ? [entry.message] : [])),
			).toMatchObject([{ attribution: "user", tag: "forced-input" }]);
			expect(mock.calls[0]?.options?.toolChoice).toEqual({ type: "tool", name: "noop" });
			expect(executions).toBe(1);
		},
	);

	it.each([{}, { origin: "outside" }] as const)(
		"handles /compact on an empty session through its lifecycle events with origin %j",
		async originOptions => {
			const { api, session, started } = await start();
			const lifecycle: AgentSessionEvent[] = [];
			const unsubscribe = session.subscribe(event => {
				if (event.type === "manual_compaction_start" || event.type === "manual_compaction_end") {
					lifecycle.push(event);
				}
			});
			try {
				expect(await api.sendUserInput("/compact", originOptions)).toEqual({
					handled: "command",
					output: "Compaction failed: Nothing to compact (session too small)",
				});
				expect(lifecycle).toEqual([
					{ type: "manual_compaction_start" },
					{
						type: "manual_compaction_end",
						aborted: false,
						skipped: true,
						errorMessage: "Nothing to compact (session too small)",
					},
				]);
				expect(userTurns(started)).toHaveLength(0);
			} finally {
				unsubscribe();
			}
		},
	);

	it("refuses a built-in prompt naming an inactive tool without submitting user input", async () => {
		const { api, session, started } = await start();

		expect(await api.sendUserInput("/force:missing Check the supplied change", { origin: "outside" })).toEqual({
			handled: "command",
			output: 'Tool "missing" is not currently active.',
		});
		await session.waitForIdle();
		expect(userTurns(started)).toHaveLength(0);
	});

	it.each([
		{ competingStage: "already streaming" },
		{ competingStage: "provider request" },
		{ competingStage: "turn setup" },
		{ competingStage: "deferred extension load" },
	])("W10d: withdraws a skill with its file read held ($competingStage)", async ({ competingStage }) => {
		const skill = await writeMentionSkill();
		const streaming = Promise.withResolvers<void>();
		const finish = Promise.withResolvers<void>();
		const localStarted = Promise.withResolvers<void>();
		const releaseLocal = Promise.withResolvers<void>();
		const input = `/skill:reviewer ${TARGET} ^${selector}`;
		const opener = "first prompt";
		const starting = Promise.withResolvers<void>();
		const releaseSetup = Promise.withResolvers<void>();
		const { api, session, manager, mock, started, withdrawAction } = await start({
			skills: [skill],
			inspectWithdrawal: true,
			onDeploy: async () => {
				localStarted.resolve();
				await releaseLocal.promise;
			},
			beforeAgentStart: async text => {
				if (text !== opener || competingStage !== "turn setup") return;
				starting.resolve();
				await releaseSetup.promise;
			},
			responses: [
				async () => {
					streaming.resolve();
					await finish.promise;
					return { content: ["opening answer"] };
				},
				{ content: ["later answer"] },
			],
		});
		const withdraw = (await withdrawAction()) as WithdrawQueued;
		const reading = Promise.withResolvers<void>();
		const release = Promise.withResolvers<void>();
		const realFile = Bun.file.bind(Bun);
		const fileSpy = spyOn(Bun, "file").mockImplementation((source, options) => {
			const file = realFile(source as string, options);
			if (source === skill.filePath) {
				const text = file.text.bind(file);
				file.text = async () => {
					// Hold the actual file read, before the skill's arguments can be rendered.
					reading.resolve();
					await release.promise;
					return text();
				};
			}
			return file;
		});
		const render = spyOn(session, "renderUserSkillPrompt");
		let running: Promise<boolean> | undefined;
		let sending: Promise<SendUserInputResult> | undefined;
		let local: Promise<SendUserInputResult> | undefined;
		try {
			if (competingStage === "already streaming") {
				running = session.prompt(opener);
				await waitForPhase(streaming.promise, running, "the first model request");
			}
			sending = api.sendUserInput(input, { tag: TAG, origin: "outside" });
			await waitForPhase(reading.promise, sending, "the skill file read");
			if (!running) {
				expect(session.isStreaming).toBe(false);
				expect(withdraw([TAG])).toEqual({ withdrawn: [], taken: [] });
				if (competingStage === "provider request") {
					local = api.sendUserInput("/deploy staging");
					await waitForPhase(localStarted.promise, local, "the local command during the read");
					expect(withdraw([TAG])).toEqual({ withdrawn: [], taken: [] });
				}
				if (competingStage === "deferred extension load") {
					session.setDeferredExtensionLoader(async () => {
						starting.resolve();
						await releaseSetup.promise;
					});
				}
				running = session.prompt(opener);
				const ready = competingStage === "provider request" ? streaming : starting;
				await waitForPhase(ready.promise, running, competingStage);
			}
			expect(render).not.toHaveBeenCalled();
			expect(readModelMentions(manager.getBranch())).toEqual([]);
			expect(withdraw([TAG])).toEqual({
				withdrawn: [{ tag: TAG, queue: "steering", state: "admitting", companions: [] }],
				taken: [],
			});
			release.resolve();
			expect(await sending).toEqual({ handled: "withdrawn" });
			expect(render).not.toHaveBeenCalled();
			assertTagGone(session);
			expect(pendingInput(session)).toEqual([]);
			expect(session.agent.hasQueuedAsides?.()).toBe(false);
			expect(started.map(tagOf)).not.toContain(TAG);
			releaseSetup.resolve();
			await waitForPhase(streaming.promise, running, "the competing model request");
			expect(mock.calls).toHaveLength(1);
			expect(await api.sendUserInput(OTHER, { tag: OTHER_TAG, origin: "outside" })).toEqual({ handled: "prompt" });
			releaseLocal.resolve();
			if (local) expect(await local).toEqual({ handled: "command" });
			finish.resolve();
			await running;
			await session.waitForIdle();
			expect(mock.calls).toHaveLength(2);
			await session.prompt("after the canceled skill read");
			expect(manager.getEntries()).not.toContainEqual(
				expect.objectContaining({ type: "custom", customType: MODEL_MENTION_ENTRY_TYPE }),
			);
			expect(session.getSessionAgents()).toEqual([]);
			expect(persistedTranscript(manager).map(message => message.tag)).not.toContain(TAG);
			expect(persistedTranscript(manager)).toContainEqual({ text: opener, tag: undefined });
			expect(persistedTranscript(manager)).toContainEqual({ text: OTHER, tag: OTHER_TAG });
			expect(manager.getBranch()).not.toContainEqual(
				expect.objectContaining({ type: "custom_message", customType: "session-agent-notice" }),
			);
			expect(mock.calls).toHaveLength(3);
			expect(mock.calls[0]?.context.messages.map(messageText)).toContain(opener);
			expect(mock.calls[1]?.context.messages.map(messageText)).toContain(OTHER);
			const requests = JSON.stringify(mock.calls.map(call => call.context.messages));
			for (const marker of [selector, TARGET, "<model agent=", "<MDL ", agentNoticeMarker]) {
				expect(requests).not.toContain(marker);
			}
		} finally {
			release.resolve();
			releaseSetup.resolve();
			releaseLocal.resolve();
			finish.resolve();
			await Promise.allSettled([running, sending, local]);
			render.mockRestore();
			fileSpy.mockRestore();
		}
	});

	it("does not withdraw a skill when its only competing setup was aborted", async () => {
		const skill = await writeMentionSkill();
		const { api, session, manager, mock } = await start({ skills: [skill], inspectWithdrawal: true });
		const reading = Promise.withResolvers<void>();
		const releaseRead = Promise.withResolvers<void>();
		const normalizing = Promise.withResolvers<void>();
		const releaseNormalization = Promise.withResolvers<void>();
		const realFile = Bun.file.bind(Bun);
		const fileSpy = spyOn(Bun, "file").mockImplementation((source, options) => {
			const file = realFile(source as string, options);
			if (source === skill.filePath) {
				const text = file.text.bind(file);
				file.text = async () => {
					reading.resolve();
					await releaseRead.promise;
					return text();
				};
			}
			return file;
		});
		const normalize = imageLoading.normalizeModelContextImages;
		const imageSpy = spyOn(imageLoading, "normalizeModelContextImages").mockImplementationOnce(
			async (images, options) => {
				normalizing.resolve();
				await releaseNormalization.promise;
				return normalize(images, options);
			},
		);
		const sending = api.sendUserInput(`/skill:reviewer ${TARGET}`, { tag: TAG });
		let competing: Promise<boolean> | undefined;
		try {
			await waitForPhase(reading.promise, sending, "the held skill read");
			competing = session.prompt("competing setup to abort", {
				images: [{ type: "image", mimeType: "image/png", data: ONE_PIXEL_PNG }],
			});
			await waitForPhase(normalizing.promise, competing, "the competing prompt's normalization");
			await withTimeout(
				session.abort({ reason: USER_INTERRUPT_LABEL }),
				2_000,
				"the competing setup still held abort open",
			);
			expect(session.withdrawQueued([TAG])).toEqual({ withdrawn: [], taken: [] });
			releaseRead.resolve();
			releaseNormalization.resolve();
			expect(await sending).toEqual({ handled: "skill" });
			await competing;
			await session.waitForIdle();
			expect(persistedTranscript(manager).map(message => message.tag)).toContain(TAG);
			expect(mock.calls.map(call => call.context.messages.map(messageText))).toEqual([
				expect.arrayContaining([expect.stringContaining(TARGET)]),
			]);
		} finally {
			releaseRead.resolve();
			releaseNormalization.resolve();
			await Promise.allSettled([sending, competing]);
			fileSpy.mockRestore();
			imageSpy.mockRestore();
		}
	});

	it("W10d: releases a rendered skill's staged alias while its image is still normalizing", async () => {
		const skill = await writeMentionSkill();
		const streaming = Promise.withResolvers<void>();
		const finish = Promise.withResolvers<void>();
		const normalizing = Promise.withResolvers<void>();
		const releaseNormalization = Promise.withResolvers<void>();
		const input = `/skill:reviewer ${TARGET} ^${selector}`;
		const { api, session, manager, mock } = await start({
			skills: [skill],
			inspectWithdrawal: true,
			onInput: event =>
				event.text === input
					? { images: [{ type: "image", mimeType: "image/png", data: ONE_PIXEL_PNG }] }
					: undefined,
			responses: [
				async () => {
					streaming.resolve();
					await finish.promise;
					return { content: ["opening answer"] };
				},
				{ content: ["later answer"] },
			],
		});
		const running = session.prompt("hold a request while the skill renders");
		const normalize = imageLoading.normalizeModelContextImages;
		let restoreImageSpy: (() => void) | undefined;
		let sending: Promise<SendUserInputResult> | undefined;
		try {
			await waitForPhase(streaming.promise, running, "the competing request");
			const imageSpy = spyOn(imageLoading, "normalizeModelContextImages").mockImplementationOnce(
				async (images, options) => {
					normalizing.resolve();
					await releaseNormalization.promise;
					return normalize(images, options);
				},
			);
			restoreImageSpy = () => imageSpy.mockRestore();
			sending = api.sendUserInput(input, { tag: TAG, origin: "outside" });
			await waitForPhase(normalizing.promise, sending, "the rendered skill's image normalization");
			expect(session.withdrawQueued([TAG])).toEqual({
				withdrawn: [{ tag: TAG, queue: "steering", state: "admitting", companions: [] }],
				taken: [],
			});
			releaseNormalization.resolve();
			expect(await sending).toEqual({ handled: "withdrawn" });
			finish.resolve();
			await running;
			await session.waitForIdle();
			await session.prompt("Inspect the next request");
			assertTagGone(session);
			expect(readModelMentions(manager.getBranch())).toEqual([]);
			expect(session.getSessionAgents()).toEqual([]);
			expect(persistedTranscript(manager).map(message => message.tag)).not.toContain(TAG);
			expect(JSON.stringify(mock.calls.map(call => call.context.messages))).not.toContain(selector);
		} finally {
			releaseNormalization.resolve();
			finish.resolve();
			await Promise.allSettled([running, sending]);
			restoreImageSpy?.();
		}
	});

	for (const kind of ["typed prompt", "skill prompt"] as const) {
		it(`does not authorize models from a withdrawn tagged ${kind}`, async () => {
			const isSkill = kind === "skill prompt";
			const first = Promise.withResolvers<void>();
			const releaseFirst = Promise.withResolvers<void>();
			const taken = Promise.withResolvers<void>();
			const releaseTaken = Promise.withResolvers<void>();
			const { api, session, manager, mock } = await start({
				inspectWithdrawal: true,
				skills: isSkill ? [await writeMentionSkill()] : undefined,
				responses: [
					async () => {
						first.resolve();
						await releaseFirst.promise;
						return { content: ["first response"] };
					},
				],
			});
			const removeGate = session.agent.addBeforeModelCall(async context => {
				if (!context.messages.some(message => messageText(message).includes(TARGET))) return;
				taken.resolve();
				await releaseTaken.promise;
			});
			const running = session.prompt("first task");
			try {
				await first.promise;
				const text = `${isSkill ? "/skill:reviewer " : ""}${TARGET} ^${selector}`;
				expect(await api.sendUserInput(text, { tag: TAG })).toEqual({ handled: isSkill ? "skill" : "prompt" });
				expect(manager.getEntries()).not.toContainEqual(
					expect.objectContaining({ type: "custom", customType: MODEL_MENTION_ENTRY_TYPE }),
				);
				expect(session.getSessionAgents()).toEqual([]);
				const group = [...session.agent.peekSteeringQueue()];
				expect(group).toEqual([
					expect.objectContaining({ role: "custom", customType: "session-agent-notice", display: false }),
					expect.objectContaining({ tag: TAG }),
				]);
				expect(messageText(group[0]!)).toContain(selector);
				const atom = { type: "model", selector, name: mentionedModelName, agent: "m1" };
				// A skill keeps structured arguments in `details.argsRichText`, not in its text (U `ed93236f4a`). The fields
				// are matched with `toEqual`: Bun's `toMatchObject` writes the matcher into the queued message it checks.
				const queued = group[1]!;
				if (isSkill) {
					expect(
						queued.role === "custom" && isRecord(queued.details) ? queued.details.argsRichText : undefined,
					).toEqual(expect.arrayContaining([expect.stringContaining(TARGET), atom]));
				} else {
					expect(messageText(queued)).toContain(`${TARGET} ^${selector}`);
					expect(queued.role === "user" ? queued.richText : undefined).toEqual(expect.arrayContaining([atom]));
				}
				releaseFirst.resolve();
				await taken.promise;
				const result = session.withdrawQueued([TAG], { forInterrupt: true });
				const aborting = session.abort({ reason: USER_INTERRUPT_LABEL });
				releaseTaken.resolve();
				await aborting;
				await running;
				expect(result).toEqual({
					withdrawn: [
						{ tag: TAG, queue: "steering", state: "dequeued", message: group[1], companions: [group[0]] },
					],
					taken: [],
				});
				await session.prompt("after the withdrawn model selector");
				expect(manager.getEntries()).not.toContainEqual(
					expect.objectContaining({ type: "custom", customType: MODEL_MENTION_ENTRY_TYPE }),
				);
				expect(session.getSessionAgents()).toEqual([]);
				expect(persistedTranscript(manager).map(message => message.tag)).not.toContain(TAG);
				expect(manager.getBranch()).not.toContainEqual(
					expect.objectContaining({ type: "custom_message", customType: "session-agent-notice" }),
				);
				expect(mock.calls).toHaveLength(2);
				const next = JSON.stringify(mock.calls[1]?.context.messages);
				for (const marker of [selector, TARGET, "<model agent=", "<MDL "]) expect(next).not.toContain(marker);
			} finally {
				releaseFirst.resolve();
				releaseTaken.resolve();
				removeGate();
				if (session.isStreaming) await session.abort({ reason: USER_INTERRUPT_LABEL });
				await running;
			}
		});
	}

	it.each(["prompt", "skill"] as const)("publishes an opening %s's model before provider start", async kind => {
		const skills = kind === "skill" ? [await writeMentionSkill()] : undefined;
		const { api, session, manager, mock } = await start({ skills, inspectWithdrawal: true });
		const stream = session.agent.streamFn;
		let liveAtRequest: string[] | undefined;
		session.agent.streamFn = (model, context, options) => {
			liveAtRequest = session.getSessionAgents().find(agent => agent.name === "m1")?.model;
			return stream(model, context, options);
		};
		const input = `${kind === "skill" ? "/skill:reviewer " : ""}direct ^${selector}`;
		expect(await api.sendUserInput(input, { tag: TAG })).toEqual({ handled: kind });
		expect(liveAtRequest).toEqual([selector]);
		expect(readModelMentions(manager.getBranch())).toEqual([expect.objectContaining({ agent: "m1", selector })]);
		const request = mock.calls[0]?.context.messages.map(messageText).join("\n");
		expect(request).toContain(`direct <MDL id="1" agent="m1" name="${mentionedModelName}"/>`);
		expect(request).toContain(`(${selector})`);
		expect(request).not.toContain("No longer available");
	});

	it("reuses the first alias after withdrawing its only owner even if the result is retained", async () => {
		const parked = Promise.withResolvers<void>();
		const release = Promise.withResolvers<void>();
		const { api, session, manager, mock } = await start({
			inspectWithdrawal: true,
			responses: [
				async () => {
					parked.resolve();
					await release.promise;
					return { content: ["first response"] };
				},
			],
		});
		const running = session.prompt("hold the first request");
		try {
			await parked.promise;
			await api.sendUserInput(`${TARGET} ^${selector}`, { tag: TAG, deliverAs: "followUp" });
			const result = session.withdrawQueued([TAG]);
			await api.sendUserInput(`${OTHER} ^${independentSelector}`, { tag: OTHER_TAG, deliverAs: "followUp" });
			expect(readModelMentions(manager.getBranch())).toEqual([]);
			release.resolve();
			await running;
			await session.waitForIdle();
			expect(result.withdrawn).toEqual([
				expect.objectContaining({ tag: TAG, state: "queued", message: expect.objectContaining({ tag: TAG }) }),
			]);
			expect(messageText(result.withdrawn[0]!.message!)).toBe(`${TARGET} ^${selector}`);
			expect(result.withdrawn[0]!.message).toMatchObject({
				richText: expect.arrayContaining([{ type: "model", selector, name: mentionedModelName, agent: "m1" }]),
			});
			expect(readModelMentions(manager.getBranch())).toEqual([
				expect.objectContaining({ agent: "m1", selector: independentSelector }),
			]);
			const request = mock.calls[1]?.context.messages.map(messageText).join("\n");
			expect(request).toContain(`${OTHER} <MDL id="1" agent="m1" name="${independentModelName}"/>`);
			expect(request).not.toContain(TARGET);
			expect(request).not.toContain(selector);
		} finally {
			release.resolve();
			if (session.isStreaming) await session.abort({ reason: USER_INTERRUPT_LABEL });
			await running;
		}
	});

	it.each([
		{ change: "enabled", initiallyDisabled: true },
		{ change: "disabled", initiallyDisabled: false },
	])("refreshes a queued alias notice when the alias is $change before delivery", async ({ initiallyDisabled }) => {
		const parked = Promise.withResolvers<void>();
		const release = Promise.withResolvers<void>();
		const { api, session, manager, mock } = await start({
			inspectWithdrawal: true,
			responses: [
				async () => {
					parked.resolve();
					await release.promise;
					return { content: ["first response"] };
				},
			],
		});
		cfgTaskDisabledAgents.override(session.settings, initiallyDisabled ? ["m1"] : []);
		const running = session.prompt("hold while the roster changes");
		try {
			await parked.promise;
			await api.sendUserInput(`${TARGET} ^${selector}`, { tag: TAG, deliverAs: "followUp" });
			const previews = session.agent
				.peekFollowUpQueue()
				.filter(message => message.role === "custom" && message.customType === "session-agent-notice");
			expect(previews).toHaveLength(initiallyDisabled ? 0 : 1);
			expect(readModelMentions(manager.getBranch())).toEqual([]);
			cfgTaskDisabledAgents.override(session.settings, initiallyDisabled ? [] : ["m1"]);
			release.resolve();
			await running;
			await session.waitForIdle();
			expect(readModelMentions(manager.getBranch())).toEqual([expect.objectContaining({ agent: "m1", selector })]);
			const request = mock.calls[1]?.context.messages.map(messageText).join("\n") ?? "";
			expect(request).toContain(`${TARGET} <MDL id="1" agent="m1" name="${mentionedModelName}"/>`);
			expect(request.match(/<system-notice id="session-agents">/g) ?? []).toHaveLength(initiallyDisabled ? 1 : 0);
			if (initiallyDisabled) expect(request).toContain("Now available:");
			expect(request).not.toContain("No longer available");
			expect(
				manager
					.getBranch()
					.filter(entry => entry.type === "custom_message" && entry.customType === "session-agent-notice"),
			).toHaveLength(initiallyDisabled ? 1 : 0);
		} finally {
			release.resolve();
			if (session.isStreaming) await session.abort({ reason: USER_INTERRUPT_LABEL });
			await running;
		}
	});

	it("announces a staged steer alias only once when a queued ordinary prompt authorized it", async () => {
		const parked = Promise.withResolvers<void>();
		const release = Promise.withResolvers<void>();
		const { api, session, manager, mock } = await start({
			inspectWithdrawal: true,
			responses: [
				async () => {
					parked.resolve();
					await release.promise;
					return { content: ["first response"] };
				},
			],
		});
		const running = session.prompt("hold while both inputs queue");
		try {
			await parked.promise;
			await api.sendUserInput(`${TARGET} ^${selector}`, { tag: TAG });
			await session.prompt(`ordinary input ^${selector}`, { streamingBehavior: "followUp" });
			expect(readModelMentions(manager.getBranch())).toEqual([expect.objectContaining({ agent: "m1", selector })]);
			release.resolve();
			await running;
			await session.waitForIdle();
			const request = mock.calls[1]?.context.messages.map(messageText).join("\n") ?? "";
			expect(request).toContain(`${TARGET} <MDL id="1" agent="m1" name="${mentionedModelName}"/>`);
			expect(request).not.toContain("ordinary input");
			expect(request.match(/<system-notice id="session-agents">/g) ?? []).toHaveLength(1);
			expect(request).toContain(`(${selector})`);
			expect(request).not.toContain("No longer available");
			expect(readModelMentions(manager.getBranch())).toHaveLength(1);
		} finally {
			release.resolve();
			if (session.isStreaming) await session.abort({ reason: USER_INTERRUPT_LABEL });
			await running;
		}
	});

	it("resolves only provider-accepted live aliases in the same response's task preflight before recording them", async () => {
		const opened = Promise.withResolvers<void>();
		const accepted = Promise.withResolvers<string>();
		const { api, session, manager } = await start({
			inspectWithdrawal: true,
			transformContext: exposeAliasNotices,
			responses: [
				async (_context, options) => {
					opened.resolve();
					const { liveSteering, signal } = options ?? {};
					if (!liveSteering || !signal) throw new Error("Expected live steering");
					await liveSteering.wait(signal);
					const claim = await liveSteering.claim(signal);
					if (!claim) throw new Error("Expected the provider to take the first steer");
					claim.accept();
					accepted.resolve(claim.messages.map(messageText).join("\n"));
					await liveSteering.wait(signal);
					const rejected = await liveSteering.claim(signal);
					if (!rejected) throw new Error("Expected a second steer to reject");
					rejected.reject();
					return { content: [{ type: "toolCall", id: "live-task", name: "task", arguments: { agent: "m1" } }] };
				},
			],
		});
		const toolSession: ToolSession = {
			cwd: manager.getCwd(),
			hasUI: false,
			getSessionFile: () => manager.getSessionFile() ?? null,
			settings: session.settings,
			getSessionSpawns: () => "*",
			getSessionAgents: () => session.getSessionAgents(),
			authorizeModelAliasForToolCall: name => session.authorizeModelAliasForToolCall(name),
		};
		const schema = type({ agent: "string" });
		let atTool: { journal: unknown; global: unknown } | undefined;
		session.agent.setTools([
			{
				name: "task",
				label: "Task",
				description: "Resolve the requested task agent without launching it",
				parameters: schema,
				async execute(_callId, { agent }) {
					atTool = { journal: readModelMentions(manager.getBranch()), global: session.getSessionAgents() };
					const resolve = (name: string) =>
						resolveEffectiveSubagentPolicy({
							session: toolSession,
							assignment: "Check the agent alias",
							invocationKind: "task",
							agent: name,
						});
					const policy = await resolve(agent);
					await expect(resolve("m2")).rejects.toThrow('Unknown agent "m2"');
					return { content: [{ type: "text", text: `resolved ${policy.agent.model?.[0]}` }], details: {} };
				},
			},
		]);
		using _nativeDialect = useNativeDialect();
		const running = session.prompt("start a live response");
		try {
			await waitForPhase(opened.promise, running, "the live response");
			await api.sendUserInput(`${TARGET} ^${selector}`, { tag: TAG });
			const liveText = await waitForPhase(accepted.promise, running, "live steering acceptance");
			expect(liveText).toContain(`${TARGET} <MDL id="1" agent="m1" name="${mentionedModelName}"/>`);
			expect(liveText).toContain("Now available:");
			expect(session.getSessionAgents()).toEqual([]);
			expect(readModelMentions(manager.getBranch())).toEqual([]);
			await api.sendUserInput(`${OTHER} ^${independentSelector}`, { tag: OTHER_TAG });
			await running;
			await session.waitForIdle();
			expect(atTool).toEqual({ journal: [], global: [] });
			expect(session.messages).toContainEqual(
				expect.objectContaining({
					role: "toolResult",
					toolCallId: "live-task",
					isError: false,
					content: [{ type: "text", text: `resolved ${selector}` }],
				}),
			);
			expect(readModelMentions(manager.getBranch())).toEqual([
				expect.objectContaining({ agent: "m1", selector }),
				expect.objectContaining({ agent: "m2", selector: independentSelector }),
			]);
			expect(
				manager
					.getBranch()
					.filter(entry => entry.type === "custom" && entry.customType === MODEL_MENTION_ENTRY_TYPE),
			).toHaveLength(2);
		} finally {
			try {
				if (session.isStreaming) await session.abort({ reason: USER_INTERRUPT_LABEL });
			} finally {
				await running;
			}
		}
	});

	it.each([
		{ label: "enabled then disabled", initiallyDisabled: false, disabledAfterFirst: true },
		{ label: "disabled then enabled", initiallyDisabled: true, disabledAfterFirst: false },
		{ label: "enabled throughout", initiallyDisabled: false, disabledAfterFirst: false },
	])(
		"replays exact live alias notices when the alias is $label",
		async ({ initiallyDisabled, disabledAfterFirst }) => {
			const opened = Promise.withResolvers<void>();
			const claims = [
				Promise.withResolvers<string[]>(),
				Promise.withResolvers<string[]>(),
				Promise.withResolvers<string[]>(),
			];
			const { api, session, manager, mock } = await start({
				transformContext: exposeAliasNotices,
				responses: [
					async (_context, options) => {
						opened.resolve();
						const { liveSteering, signal } = options ?? {};
						if (!liveSteering || !signal) throw new Error("Expected live steering");
						for (const [index, outcome] of claims.entries()) {
							await liveSteering.wait(signal);
							const claim = await liveSteering.claim(signal);
							if (!claim) throw new Error(`No live claim at index ${index}`);
							if (index === 2) {
								claim.reject();
								// The rejected notice must be prepared again with the settings
								// of its actual delivery, not the settings in this offer.
								cfgTaskDisabledAgents.override(session.settings, disabledAfterFirst ? ["m1", "m2"] : ["m2"]);
							} else {
								claim.accept();
								if (index === 0) {
									cfgTaskDisabledAgents.override(session.settings, disabledAfterFirst ? ["m1"] : []);
								}
							}
							outcome.resolve(claim.messages.map(messageText));
						}
						return { content: ["first response"] };
					},
				],
			});
			cfgTaskDisabledAgents.override(session.settings, initiallyDisabled ? ["m1"] : []);
			using _nativeDialect = useNativeDialect();
			const running = session.prompt("start a live response");
			try {
				await waitForPhase(opened.promise, running, "the live response");
				await api.sendUserInput(`${TARGET} ^${selector}`, { tag: TAG });
				const first = await waitForPhase(claims[0]!.promise, running, "the first live claim");
				expect(first.filter(text => text.includes(agentNoticeMarker))).toHaveLength(initiallyDisabled ? 0 : 1);
				expect(first.join("\n")).toContain(`${TARGET} <MDL id="1" agent="m1" name="${mentionedModelName}"/>`);
				await api.sendUserInput(`${OTHER} ^${selector}`, { tag: OTHER_TAG });
				const second = await waitForPhase(claims[1]!.promise, running, "the second live claim");
				expect(second.filter(text => text.includes(agentNoticeMarker))).toHaveLength(initiallyDisabled ? 1 : 0);
				expect(second.join("\n")).toContain(`${OTHER} <MDL id="1" agent="m1" name="${mentionedModelName}"/>`);
				expect(readModelMentions(manager.getBranch())).toEqual([]);

				await api.sendUserInput(`rejected steer ^${independentSelector}`, { tag: "bridge-msg-3" });
				const rejected = await waitForPhase(claims[2]!.promise, running, "the rejected live claim");
				expect(rejected.filter(text => text.includes(agentNoticeMarker))).toEqual([
					expect.stringContaining(independentSelector),
				]);
				await running;
				await session.waitForIdle();
				const exactNotice = [...first, ...second].filter(text => text.includes(agentNoticeMarker));
				const replay = mock.calls[1]!.context.messages.map(messageText);
				expect(replay.filter(text => text.includes(agentNoticeMarker))).toEqual(exactNotice);
				const liveOwner = initiallyDisabled ? OTHER : TARGET;
				expect(replay.indexOf(exactNotice[0]!)).toBe(replay.findIndex(text => text.includes(liveOwner)) - 1);
				expect(replay.join("\n")).toContain(
					`rejected steer <MDL id="2" agent="m2" name="${independentModelName}"/>`,
				);
				expect(
					manager
						.getBranch()
						.flatMap(entry =>
							entry.type === "custom_message" && entry.customType === "session-agent-notice"
								? [entry.content]
								: [],
						),
				).toEqual(exactNotice);
				expect(readModelMentions(manager.getBranch())).toEqual([
					expect.objectContaining({ agent: "m1", selector }),
					expect.objectContaining({ agent: "m2", selector: independentSelector }),
				]);
			} finally {
				try {
					if (session.isStreaming) await session.abort({ reason: USER_INTERRUPT_LABEL });
				} finally {
					await running;
				}
			}
		},
	);

	it("does not write or replay the notice from a withdrawn unsent live claim", async () => {
		const opened = Promise.withResolvers<void>();
		const prepared = Promise.withResolvers<string[]>();
		const { api, session, manager, mock } = await start({
			transformContext: exposeAliasNotices,
			responses: [
				async (_context, options) => {
					opened.resolve();
					const { liveSteering, signal } = options ?? {};
					if (!liveSteering || !signal) throw new Error("Expected live steering");
					await liveSteering.wait(signal);
					const claim = await liveSteering.claim(signal);
					if (!claim) throw new Error("No live claim to withdraw");
					prepared.resolve(claim.messages.map(messageText));
					return { content: ["working"], delayMs: 60_000 };
				},
			],
		});
		using _nativeDialect = useNativeDialect();
		const running = session.prompt("start a live response");
		let aborting: Promise<void> | undefined;
		try {
			await waitForPhase(opened.promise, running, "the live response");
			await api.sendUserInput(`${TARGET} ^${selector}`, { tag: TAG });
			const live = await waitForPhase(prepared.promise, running, "live steering preparation");
			const notice = live.find(text => text.includes(agentNoticeMarker));
			expect(notice).toContain(selector);
			const result = session.withdrawQueued([TAG], { forInterrupt: true });
			aborting = session.abort({ reason: USER_INTERRUPT_LABEL });
			expect(result.withdrawn).toEqual([expect.objectContaining({ tag: TAG, state: "dequeued" })]);
			await aborting;
			await running;
			await session.prompt("next prompt after the live interrupt");
			expect(persistedTranscript(manager).map(message => message.tag)).not.toContain(TAG);
			expect(
				manager
					.getBranch()
					.filter(entry => entry.type === "custom_message" && entry.customType === "session-agent-notice"),
			).toEqual([]);
			expect(readModelMentions(manager.getBranch())).toEqual([]);
			const next = mock.calls.at(-1)!.context.messages.map(messageText);
			expect(next).not.toContain(notice);
			expect(next.join("\n")).not.toContain(TARGET);
		} finally {
			try {
				if (aborting) await aborting;
				else if (session.isStreaming) await session.abort({ reason: USER_INTERRUPT_LABEL });
			} finally {
				await running;
			}
		}
	});

	it.each(["before", "after"] as const)(
		"authorizes a surviving skill's model when it queued %s another owner that was withdrawn",
		async order => {
			const parked = Promise.withResolvers<void>();
			const release = Promise.withResolvers<void>();
			const { api, session, manager, mock } = await start({
				inspectWithdrawal: true,
				skills: [await writeMentionSkill()],
				responses: [
					{ content: ["established"] },
					async () => {
						parked.resolve();
						await release.promise;
						return { content: ["parked response"] };
					},
				],
			});
			await session.prompt(`establish ^${establishedSelector}`);
			const established = readModelMentions(manager.getBranch());
			expect(established).toEqual([expect.objectContaining({ agent: "m1", selector: establishedSelector })]);
			const running = session.prompt("park for both owners");
			try {
				await parked.promise;
				for (const tag of order === "before" ? [OTHER_TAG, TAG] : [TAG, OTHER_TAG]) {
					const text =
						tag === TAG
							? `${TARGET} ^${selector} ^${establishedSelector}`
							: `/skill:reviewer ${OTHER} ^${selector}`;
					expect(await api.sendUserInput(text, { tag, deliverAs: "followUp" })).toEqual({
						handled: tag === TAG ? "prompt" : "skill",
					});
				}
				expect(readModelMentions(manager.getBranch())).toEqual(established);
				// An ordinary prompt can authorize an unrelated selector while both owners wait.
				await session.prompt(`unrelated ^${independentSelector}`, { streamingBehavior: "followUp" });
				expect(readModelMentions(manager.getBranch())).toEqual([
					...established,
					expect.objectContaining({ agent: "m3", selector: independentSelector }),
				]);
				const result = session.withdrawQueued([TAG]);
				expect(result).toEqual({
					withdrawn: [
						expect.objectContaining({
							tag: TAG,
							queue: "followUp",
							state: "queued",
							companions: [expect.objectContaining({ customType: "session-agent-notice" })],
						}),
					],
					taken: [],
				});
				release.resolve();
				await running;
				await session.waitForIdle();
				const mentions = readModelMentions(manager.getBranch());
				expect(mentions).toEqual([
					...established,
					expect.objectContaining({ agent: "m3", selector: independentSelector }),
					expect.objectContaining({ agent: "m2", selector }),
				]);
				expect(session.getSessionAgents().find(agent => agent.name === "m2")?.model).toEqual([selector]);
				expect(persistedTranscript(manager).map(message => message.tag)).toContain(OTHER_TAG);
				expect(manager.getBranch()).toContainEqual(
					expect.objectContaining({
						type: "custom_message",
						customType: SKILL_PROMPT_MESSAGE_TYPE,
						tag: OTHER_TAG,
						details: expect.objectContaining({
							argsRichText: expect.arrayContaining([
								expect.stringContaining(OTHER),
								{ type: "model", selector, name: mentionedModelName, agent: "m2" },
							]),
						}),
					}),
				);
				expect(persistedTranscript(manager).map(message => message.tag)).not.toContain(TAG);
				expect(manager.getBranch()).toContainEqual(
					expect.objectContaining({
						type: "custom_message",
						customType: "session-agent-notice",
						content: expect.stringContaining(selector),
					}),
				);
				const request = mock.calls
					.slice(2)
					.find(call => call.context.messages.some(message => messageText(message).includes(OTHER)));
				expect(request).toBeDefined();
				const providerText = request?.context.messages.map(messageText).join("\n");
				expect(providerText).toContain(`${OTHER} <MDL id="2" agent="m2" name="${mentionedModelName}"/>`);
				expect(providerText).toContain(`^${independentSelector} literal`);
				expect(providerText).toContain(`(${selector})`);
				expect(providerText).not.toContain("No longer available");
				expect(providerText).not.toContain(TARGET);
			} finally {
				release.resolve();
				if (session.isStreaming) await session.abort({ reason: USER_INTERRUPT_LABEL });
				await running;
			}
		},
	);

	it("runs a built-in the headless modes run and returns what it printed", async () => {
		const { api, session, started } = await start();

		const result = await api.sendUserInput("/jobs");
		await session.waitForIdle();

		// What `/jobs` prints in a session with no background jobs, so the result proves the handler ran.
		expect(result).toEqual({ handled: "command", output: expect.stringContaining("No background jobs running.") });
		expect(userTurns(started)).toHaveLength(0);
	});

	it.each([
		{ kind: "built-in", queue: false },
		{ kind: "custom", queue: false },
		{ kind: "built-in", queue: true },
		{ kind: "custom", queue: true },
		{ kind: "input hook", queue: true },
	])("routes a $kind prompt after waiting (competing run: $queue)", async ({ kind, queue }) => {
		const enteredCommand = Promise.withResolvers<void>();
		const releaseCommand = Promise.withResolvers<void>();
		const enteredSetup = Promise.withResolvers<void>();
		const releaseSetup = Promise.withResolvers<void>();
		const competingStarted = Promise.withResolvers<void>();
		const releaseCompeting = Promise.withResolvers<void>();
		const normalizing = Promise.withResolvers<void>();
		const normalized = Promise.withResolvers<void>();
		const runCommand = async () => {
			enteredCommand.resolve();
			await releaseCommand.promise;
			return TARGET;
		};
		const input = kind === "built-in" ? "/ratchet" : kind === "custom" ? "/return-prompt" : "rewrite this input";
		const image = { type: "image", mimeType: "image/png", data: ONE_PIXEL_PNG } as const;
		const nativePrompt = "a native run claimed the session";
		const { api, session, manager, mock, started } = await start({
			onInput: async event => {
				if (event.text !== input || !queue) return;
				const text = kind === "input hook" ? await runCommand() : undefined;
				return { text, images: [image] };
			},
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
			responses: queue
				? [
						async () => {
							competingStarted.resolve();
							await releaseCompeting.promise;
							return { content: ["native run completed"] };
						},
					]
				: undefined,
		});
		const builtin = lookupBuiltinSlashCommand("ratchet");
		if (!builtin?.handle) throw new Error("Expected a text-mode ratchet command");
		const handle =
			kind === "built-in"
				? spyOn(builtin, "handle").mockImplementation(async (_input, ctx) => {
						await ctx.output("Local command output");
						return { prompt: await runCommand() };
					})
				: undefined;
		const normalizeImages = imageLoading.normalizeModelContextImages;
		const imageBoundary = spyOn(imageLoading, "normalizeModelContextImages");
		const sending = api.sendUserInput(input, { tag: TAG });
		let competing: Promise<unknown> | undefined;
		try {
			await waitForPhase(enteredCommand.promise, sending, "the ingress or command wait");
			expect(session.withdrawQueued([TAG])).toEqual({ withdrawn: [], taken: [] });
			if (queue) {
				competing = session.prompt(nativePrompt);
				await waitForPhase(competingStarted.promise, competing, "the native provider call");
				imageBoundary.mockImplementationOnce(async (images, options) => {
					const result = await normalizeImages(images, options);
					normalizing.resolve();
					await normalized.promise;
					return result;
				});
				releaseCommand.resolve();
				await waitForPhase(normalizing.promise, sending, "the queued image preparation");
				expect(session.withdrawQueued([TAG])).toEqual({
					withdrawn: [{ tag: TAG, queue: "steering", state: "admitting", companions: [] }],
					taken: [],
				});
				normalized.resolve();
				expect(await sending).toEqual({ handled: "withdrawn" });
				assertTagGone(session);
				expect(session.isStreaming).toBe(true);
				releaseCompeting.resolve();
				await competing;
				await session.waitForIdle();
				expect(userTurns(started).map(tagOf)).not.toContain(TAG);
				expect(persistedTranscript(manager)).toContainEqual({ text: nativePrompt, tag: undefined });
				expect(persistedTranscript(manager)).toContainEqual({ text: "native run completed", tag: undefined });
				expect(persistedTranscript(manager).map(item => item.tag)).not.toContain(TAG);
				expect(mock.calls).toHaveLength(1);
				expect(mock.calls[0]?.context.messages.map(messageText)).toContain(nativePrompt);
				expect(JSON.stringify(mock.calls.map(call => call.context.messages))).not.toContain(TARGET);
			} else {
				releaseCommand.resolve();
				await waitForPhase(enteredSetup.promise, sending, "the opening prompt setup");
				expect(session.withdrawQueued([TAG])).toEqual({ withdrawn: [], taken: [TAG] });
				expect(session.withdrawQueued([TAG], { forInterrupt: true })).toEqual({ withdrawn: [], taken: [TAG] });
				releaseSetup.resolve();
				expect(await sending).toEqual(
					kind === "built-in" ? { handled: "prompt", output: "Local command output" } : { handled: "prompt" },
				);
				expect(mock.calls).toHaveLength(1);
				expect(persistedTranscript(manager)).toContainEqual({ tag: TAG, text: TARGET });
				expect(session.withdrawQueued([TAG])).toEqual({ withdrawn: [], taken: [] });

				expect(await api.sendUserInput("fresh input", { tag: TAG })).toEqual({ handled: "prompt" });
				expect(userTurns(started).map(message => [tagOf(message), messageText(message)])).toEqual([
					[TAG, TARGET],
					[TAG, "fresh input"],
				]);
			}
		} finally {
			releaseCommand.resolve();
			releaseSetup.resolve();
			normalized.resolve();
			releaseCompeting.resolve();
			await Promise.allSettled([sending, competing]);
			imageBoundary.mockRestore();
			handle?.mockRestore();
		}
	});

	it.each([
		{ deliverAs: "steer", queue: "steering", skill: false },
		{ deliverAs: "followUp", queue: "followUp", skill: true },
	] as const)("publishes a tagged $deliverAs and its companion before notifying queue observers", async row => {
		const streaming = Promise.withResolvers<void>();
		const finish = Promise.withResolvers<void>();
		const { api, session, manager, mock, started } = await start({
			inspectWithdrawal: true,
			skills: row.skill ? [await writeMentionSkill()] : undefined,
			responses: [
				async () => {
					streaming.resolve();
					await finish.promise;
					return { content: ["opening answer"] };
				},
			],
		});
		const running = session.prompt("independent opening input");
		let unsubscribe: (() => void) | undefined;
		try {
			await waitForPhase(streaming.promise, running, "the opening provider call");
			await queueInput(session, row.deliverAs, TYPED);
			await queueInput(session, row.deliverAs, OTHER, OTHER_TAG);
			const pending = () => (row.skill ? session.agent.peekFollowUpQueue() : session.agent.peekSteeringQueue());
			const survivors = [...pending()];
			let observed: AgentMessage[] | undefined;
			let withdrawal: WithdrawQueuedResult | undefined;
			unsubscribe = session.agent.onQueueChange(() => {
				if (observed) return;
				observed = [...pending()].slice(survivors.length);
				withdrawal = session.withdrawQueued([TAG]);
			});
			const text = `${row.skill ? "/skill:reviewer " : ""}${TARGET} ^${selector}`;
			expect(await api.sendUserInput(text, { deliverAs: row.deliverAs, tag: TAG })).toEqual({
				handled: "withdrawn",
			});
			if (!observed) throw new Error("The queue observer did not see publication");
			expect(observed).toEqual([
				expect.objectContaining({ customType: "session-agent-notice" }),
				expect.objectContaining({ tag: TAG }),
			]);
			expect(withdrawal).toEqual({
				withdrawn: [
					{
						tag: TAG,
						queue: row.queue,
						state: "queued",
						message: observed[1],
						companions: observed.slice(0, 1),
					},
				],
				taken: [],
			});
			expect(pending()).toEqual(survivors);
			finish.resolve();
			await running;
			await session.waitForIdle();
			expect(started.map(tagOf)).not.toContain(TAG);
			expect(persistedTranscript(manager).map(item => item.tag)).not.toContain(TAG);
			expect(readModelMentions(manager.getBranch())).toEqual([]);
			const requests = JSON.stringify(mock.calls.map(call => call.context.messages));
			expect(requests).not.toContain(TARGET);
			expect(requests).not.toContain(agentNoticeMarker);
			expect(requests).toContain(TYPED);
			expect(requests).toContain(OTHER);
		} finally {
			unsubscribe?.();
			finish.resolve();
			await running;
		}
	});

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

	it("returns a report's body while keeping the TUI's report surface", async () => {
		const { api, manager, reports, started } = await start({ host: "interactive" });

		expect(await api.sendUserInput("/dirs")).toEqual({
			handled: "command",
			output: `${manager.getCwd()} (working directory)`,
		});
		expect(reports).toEqual(["Workspace Directories"]);
		expect(userTurns(started)).toHaveLength(0);
	});

	it.each(["/new", "/resume"])("answers terminal-only for %s and sends nothing", async text => {
		const { api, session, started } = await start();
		const sessionId = session.sessionId;

		expect(await api.sendUserInput(text)).toEqual({ handled: "terminal-only" });
		await session.waitForIdle();

		expect(userTurns(started)).toHaveLength(0);
		expect(session.sessionId).toBe(sessionId);
	});

	it("refuses typed /goal on a host without a goal controller", async () => {
		const { api, session, started } = await start();
		await expect(api.sendUserInput("/goal Sort the fixture colors")).rejects.toThrow(
			"Goal mode is not available in this mode.",
		);
		await session.waitForIdle();
		expect(session.getGoalModeState()).toBeUndefined();
		expect(userTurns(started)).toHaveLength(0);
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

	it.each(["interactive"] as const)(
		"withdraws dequeued input with forInterrupt and aborts through the %s extension context",
		async host => {
			tempDir = await fs.mkdtemp(path.join(os.tmpdir(), "omp-withdraw-mode-"));
			const first = Promise.withResolvers<void>();
			const releaseFirst = Promise.withResolvers<void>();
			const taken = Promise.withResolvers<void>();
			const releaseTaken = Promise.withResolvers<void>();
			const { api, session, manager, mock, prompt, withdrawForInterrupt } = await start({
				host,
				inspectWithdrawal: true,
				responses: [
					async () => {
						first.resolve();
						await releaseFirst.promise;
						return { content: ["first response"] };
					},
				],
			});
			const removeGate = session.agent.addBeforeModelCallHook(async (_signal, context) => {
				if (!context.messages.some(message => tagOf(message) === TAG)) return;
				taken.resolve();
				await releaseTaken.promise;
			});
			const running = prompt("first task");
			try {
				await first.promise;
				expect(await api.sendUserInput(TARGET, { tag: TAG })).toEqual({ handled: "prompt" });
				releaseFirst.resolve();
				await taken.promise;
				expect(session.agent.peekSteeringQueue()).toEqual([]);
				const dequeued = session.agent.peekUndeliveredQueuedMessages();
				expect(dequeued.map(tagOf)).toEqual([TAG]);
				const result = await withdrawForInterrupt([TAG]);
				releaseTaken.resolve();
				await running;
				await session.waitForIdle();
				expect(result).toEqual({
					withdrawn: [{ tag: TAG, queue: "steering", state: "dequeued", message: dequeued[0], companions: [] }],
					taken: [],
				});
				await prompt("one more terminal prompt");
				await session.waitForIdle();
				assertTagGone(session);
				const transcript = persistedTranscript(manager);
				expect(transcript.map(message => message.tag)).not.toContain(TAG);
				expect(transcript.map(message => message.text)).not.toContain(TARGET);
				expect(mock.calls).toHaveLength(2);
				const next = mock.calls[1]?.context.messages.map(messageText);
				expect(next).toContain("one more terminal prompt");
				expect(next).not.toContain(TARGET);
			} finally {
				releaseFirst.resolve();
				releaseTaken.resolve();
				removeGate();
				if (session.isStreaming) await session.abort({ reason: USER_INTERRUPT_LABEL });
				await running;
			}
		},
	);

	const kinds = [
		{ name: "tagged steer", delivery: "steer" },
		{ name: "tagged follow-up", delivery: "followUp" },
		{ name: "tagged skill prompt", delivery: "steer", skill: true },
		{ name: "tagged aside", delivery: "aside" },
	] satisfies readonly { name: string; delivery: Delivery; skill?: boolean }[];
	for (const row of [
		{ name: "M1: runtime-init", host: "runtime-init", kinds },
		{ name: "M2: initHooksAndCustomTools", host: "interactive", kinds },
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
	notify: () => Promise<unknown>;
	directory: string;
}

/** Frames a real RPC-mode process writes while a bridge extension forwards each input through `sendUserInput`. */
async function runRpcBridge(
	inputs: string[] | ((client: RpcBridgeClient) => Promise<void>),
): Promise<{ frames: Record<string, unknown>[]; results: unknown[] }> {
	const directory = await fs.mkdtemp(path.join(os.tmpdir(), `omp-send-user-input-rpc-${Snowflake.next()}-`));
	await using _directory = { [Symbol.asyncDispose]: () => removeWithRetries(directory) };
	// A typed /rename can ask for a title icon even with PI_NO_TITLE. Keep its optional request local.
	using titleProvider = Bun.serve({
		hostname: "127.0.0.1",
		port: 0,
		fetch: () => new Response("No title icon configured for this fixture", { status: 400 }),
	});
	const child = Bun.spawn([process.execPath, path.join(import.meta.dir, "fixtures", "send-user-input-rpc-agent.ts")], {
		cwd: directory,
		env: {
			PATH: Bun.env.PATH,
			HOME: directory,
			TMPDIR: directory,
			PI_CODING_AGENT_DIR: directory,
			PI_NO_TITLE: "1",
			ANTHROPIC_BASE_URL: titleProvider.url.origin,
		},
		stdin: "pipe",
		stdout: "pipe",
		stderr: "pipe",
		timeout: 20_000,
		killSignal: "SIGKILL",
	});
	const stderr = new Response(child.stderr).text();
	const frames: Record<string, unknown>[] = [];
	const results: unknown[] = [];
	const reading = new AbortController();
	const reader = readJsonl<unknown>(child.stdout, reading.signal);
	const send: RpcBridgeClient["send"] = async command => {
		child.stdin.write(`${JSON.stringify(command)}\n`);
		await child.stdin.flush();
	};
	const isNotify = (frame: Record<string, unknown>): boolean =>
		frame.type === "extension_ui_request" && frame.method === "notify";
	const readFrame: RpcBridgeClient["next"] = async match => {
		for (;;) {
			const { value: frame, done } = await reader.next();
			if (done) throw new Error(`RPC bridge ended early: ${await stderr}`);
			if (!isRecord(frame)) continue;
			frames.push(frame);
			if (isNotify(frame)) {
				results.push(JSON.parse(String(frame.message)));
			}
			if (match(frame)) return frame;
		}
	};
	const next: RpcBridgeClient["next"] = match =>
		withTimeout(readFrame(match), 10_000, "The RPC bridge did not send the expected frame");
	const notify: RpcBridgeClient["notify"] = async () => {
		await next(isNotify);
		return results.at(-1);
	};
	try {
		if (typeof inputs === "function") {
			await inputs({ send, next, notify, directory });
		} else {
			for (const [index, input] of inputs.entries()) {
				await send({ type: "prompt", id: `p${index}`, message: `/bridge ${input}` });
				await notify();
			}
		}
		child.stdin.end();
		await withTimeout(child.exited, 5_000, "The RPC bridge did not exit after stdin closed");
		await stderr;
		return { frames, results };
	} finally {
		// A frame read may still be pending after its deadline. Stop this child before ending the reader.
		if (child.exitCode === null && child.signalCode === null) child.kill("SIGKILL");
		try {
			await child.exited;
		} finally {
			reading.abort();
			await reader.return(undefined);
		}
	}
}

describe("pi.sendUserInput in RPC mode", () => {
	it("keeps typed and extension rename notifications on the durable session after provider rotation", async () => {
		const commands: Array<{ type: string; message?: string }> = [
			{ type: "get_state" },
			{ type: "prompt", message: "/session info" },
			{ type: "prompt", message: "/fresh" },
			{ type: "prompt", message: "/session info" },
			{ type: "prompt", message: "/rename Typed title" },
			{ type: "get_state" },
			{ type: "prompt", message: "/bridge /rename Bridge title" },
			{ type: "get_state" },
		];
		// Each command waits for its own response, in order, as a client that reads its replies does.
		const { frames, results } = await runRpcBridge(async ({ send, next }) => {
			for (const [index, command] of commands.entries()) {
				await send({ ...command, id: `p${index}` });
				await next(frame => frame.type === "response" && frame.id === `p${index}`);
			}
		});

		expect(results).toEqual([{ handled: "command", output: "Session renamed to Bridge title." }]);
		expect(frames).toContainEqual(
			expect.objectContaining({ type: "command_output", text: "Session renamed to Bridge title." }),
		);
		expect(frames).toContainEqual(
			expect.objectContaining({ type: "command_output", text: "Session renamed to Typed title." }),
		);
		const states = frames.flatMap(frame =>
			frame.type === "response" && frame.command === "get_state" && isRecord(frame.data) ? [frame.data] : [],
		);
		expect(states).toHaveLength(3);
		const durableId = states[0]!.sessionId;
		if (typeof durableId !== "string") throw new Error("Expected get_state to return a string sessionId");
		expect(states[1]).toMatchObject({ sessionId: durableId, sessionName: "Typed title" });
		expect(states[2]).toMatchObject({ sessionId: durableId, sessionName: "Bridge title" });

		// `/session info` reports the live provider id; `/fresh` must rotate it, not the durable conversation.
		const providerIds = frames.flatMap(frame => {
			if (frame.type !== "command_output" || typeof frame.text !== "string") return [];
			const match = /^Session: ([^\n]+)\n/.exec(frame.text);
			return match ? [match[1]!] : [];
		});
		expect(providerIds).toHaveLength(2);
		expect(providerIds[0]).toBe(durableId);
		expect(providerIds[1]).not.toBe(durableId);

		const titleUpdates = frames.filter(frame => frame.type === "session_info_update");
		expect(titleUpdates).toEqual([
			{ type: "session_info_update", title: "Typed title", sessionId: durableId },
			{ type: "session_info_update", title: "Bridge title", sessionId: durableId },
		]);
		expect(titleUpdates.map(frame => frame.sessionId)).not.toContain(providerIds[1]);
	}, 30_000);

	it("forwards a brace-prefixed literal without parsing it as bridge options", async () => {
		const literal = "{not JSON}";
		await runRpcBridge(async ({ send, next, directory }) => {
			await next(frame => frame.type === "ready");
			await send({ id: "literal", type: "prompt", message: `/bridge ${literal}` });
			const event = await next(
				frame =>
					frame.type === "extension_error" || (frame.type === "extension_ui_request" && frame.method === "notify"),
			);
			expect(event).toMatchObject({
				type: "extension_ui_request",
				method: "notify",
				message: JSON.stringify({ handled: "prompt" }),
			});
			expect(await Bun.file(path.join(directory, "model-requests.json")).text()).toContain(literal);
		});
	}, 30_000);

	it("RPC1: withdraws a tagged steer and aside through a real RPC extension command", async () => {
		await runRpcBridge(async ({ send, next, notify, directory }) => {
			const reply = async (id: string) => {
				const frame = await next(frame => frame.type === "response" && frame.id === id);
				expect(frame.success).toBe(true);
				return frame.data;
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
				await send({
					id: tag,
					type: "prompt",
					message: `/bridge-options ${JSON.stringify({ tag, deliverAs, text })}`,
				});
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

	it("withdraws dequeued input with forInterrupt and aborts through a real RPC extension command", async () => {
		await runRpcBridge(async ({ send, next, notify, directory }) => {
			const command = async (id: string, message: string): Promise<unknown> => {
				await send({ id, type: "prompt", message });
				return notify();
			};

			await next(frame => frame.type === "ready");
			await send({ id: "start", type: "prompt", message: "hold RPC before dequeue" });
			expect(await command("wait", "/dequeue wait")).toBe("first model started");
			expect(
				await command("queue", `/bridge-options ${JSON.stringify({ tag: TAG, deliverAs: "steer", text: TARGET })}`),
			).toEqual({ handled: "prompt" });
			expect(await command("dequeue", "/dequeue release")).toEqual([TAG]);
			expect(await command("stop", `/withdraw-and-abort ${TAG}`)).toEqual({
				withdrawn: [
					{
						tag: TAG,
						queue: "steering",
						state: "dequeued",
						message: expect.objectContaining({ tag: TAG }),
						companions: [],
					},
				],
				taken: [],
			});
			await send({ id: "next", type: "prompt", message: "one more RPC interrupt prompt" });
			const completed = await next(frame => frame.type === "prompt_result" && frame.id === "next");
			expect(completed.status).toBe("completed");

			const transcript = JSON.stringify(await command("transcript", "/inspect-transcript"));
			expect(transcript).toContain("one more RPC interrupt prompt");
			expect(transcript).not.toContain(TAG);
			expect(transcript).not.toContain(TARGET);
			const requests = await Bun.file(path.join(directory, "model-requests.json")).json();
			expect(requests).toHaveLength(2);
			const request = JSON.stringify(requests[1]);
			expect(request).toContain("one more RPC interrupt prompt");
			expect(request).not.toContain(TAG);
			expect(request).not.toContain(TARGET);
		});
	}, 30_000);
});
