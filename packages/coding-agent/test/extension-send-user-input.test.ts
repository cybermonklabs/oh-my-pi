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
import { setImmediate } from "node:timers/promises";
import { Agent, type AgentMessage } from "@oh-my-pi/pi-agent-core";
import { createMockModel, type MockModel, type MockResponse } from "@oh-my-pi/pi-ai/providers/mock";
import { getBundledModel } from "@oh-my-pi/pi-catalog/models";
import type { PromptTemplate } from "@oh-my-pi/pi-coding-agent/config/prompt-templates";
import { ModelRegistry } from "@oh-my-pi/pi-coding-agent/config/model-registry";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import type { LoadedCustomCommand } from "@oh-my-pi/pi-coding-agent/extensibility/custom-commands/types";
import { ExtensionRuntime, loadExtensionFromFactory } from "@oh-my-pi/pi-coding-agent/extensibility/extensions/loader";
import { ExtensionRunner } from "@oh-my-pi/pi-coding-agent/extensibility/extensions/runner";
import {
	headlessSlashCommandHost,
	listUserInputBuiltinCommands,
} from "@oh-my-pi/pi-coding-agent/extensibility/extensions/send-user-input-handler";
import type {
	ExtensionAPI,
	ExtensionContext,
	InputEvent,
	InputEventResult,
	SendUserInputResult,
} from "@oh-my-pi/pi-coding-agent/extensibility/extensions/types";
import type { Skill } from "@oh-my-pi/pi-coding-agent/extensibility/skills";
import { initializeExtensions } from "@oh-my-pi/pi-coding-agent/modes/runtime-init";
import { ExtensionUiController } from "@oh-my-pi/pi-coding-agent/modes/controllers/extension-ui-controller";
import type { RpcCommand } from "@oh-my-pi/pi-coding-agent/modes/rpc/rpc-types";
import type { SlashCommandHost } from "@oh-my-pi/pi-coding-agent/slash-commands/types";
import type { InteractiveModeContext } from "@oh-my-pi/pi-coding-agent/modes/types";
import { AgentSession } from "@oh-my-pi/pi-coding-agent/session/agent-session";
import { AuthStorage } from "@oh-my-pi/pi-coding-agent/session/auth-storage";
import {
	convertToLlm,
	SKILL_PROMPT_MESSAGE_TYPE,
	USER_INTERRUPT_LABEL,
} from "@oh-my-pi/pi-coding-agent/session/messages";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import { EventBus } from "@oh-my-pi/pi-coding-agent/utils/event-bus";
import { isRecord, readJsonl, removeWithRetries, Snowflake } from "@oh-my-pi/pi-utils";
import { awaitJsonlRecords } from "./helpers/jsonl-records";

interface Harness {
	api: ExtensionAPI;
	session: AgentSession;
	manager: SessionManager;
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
	/** The model, whose `calls` hold each request's context. */
	mock: MockModel;
	/** Each built-in's `terminalOnly` mark as the extension's factory read it. */
	factoryMarks: Map<string, boolean>;
	/** The bus the bridge extension's `pi.events` uses. */
	eventBus: EventBus;
	/**
	 * One entry per `host-event` the bridge extension's `pi.events` listener received: the marks it read, and the
	 * answer `pi.sendUserInput` gave the event's text.
	 */
	eventReads: Promise<{ listed: Map<string, boolean>; result: SendUserInputResult }>[];
}

/** Each built-in's `terminalOnly` mark from `listUserInputBuiltinCommands()`, by name. */
function builtinMarks(): Map<string, boolean> {
	return new Map(listUserInputBuiltinCommands().map(command => [command.name, command.terminalOnly]));
}

/** The marks as the extension code of `session` reads them. */
function sessionMarks(session: AgentSession): Map<string, boolean> {
	const runner = session.extensionRunner;
	if (!runner) throw new Error("expected an extension runner");
	return runner.runScoped(builtinMarks);
}

type WithdrawalMembers = Pick<ExtensionContext, "withdrawQueued" | "withdrawsQueuedCards">;

function contextCommand(onContext: (context: string, ctx: WithdrawalMembers) => void): LoadedCustomCommand {
	return {
		path: "read-context.ts",
		resolvedPath: path.resolve("read-context.ts"),
		source: "user",
		command: {
			name: "read-context",
			description: "Read the command's context",
			execute: (_args, ctx) => {
				onContext("custom command", ctx);
				return undefined;
			},
		},
	};
}

function messageText(message: AgentMessage): string {
	if (!("content" in message)) return "";
	const { content } = message;
	if (typeof content === "string") return content;
	return content.map(part => (part.type === "text" ? part.text : "")).join("");
}

function userTurns(started: AgentMessage[]): AgentMessage[] {
	return started.filter(message => message.role === "user" || message.role === "custom");
}

describe("pi.sendUserInput", () => {
	let authStorage: AuthStorage;
	let modelRegistry: ModelRegistry;
	const sessions: AgentSession[] = [];
	let tempDir: string | undefined;

	beforeEach(async () => {
		authStorage = await AuthStorage.create(":memory:");
		authStorage.keys.setRuntime("anthropic", "test-key");
		modelRegistry = new ModelRegistry(authStorage);
	});

	afterEach(async () => {
		for (const open of sessions.splice(0)) await open.dispose();
		authStorage.close();
		if (tempDir) await removeWithRetries(tempDir);
		tempDir = undefined;
	});

	async function start(options?: {
		skills?: Skill[];
		promptTemplates?: PromptTemplate[];
		/**
		 * Which host wires the actions: `initializeExtensions` as subagent sessions use it (default) or as print mode
		 * does, with its headless host, the interactive TUI's controller, a host that leaves `sendUserInput` out, or a
		 * session without extensions.
		 */
		host?: "runtime-init" | "print" | "interactive" | "unwired" | "no-runner";
		/** An `input` handler the bridge extension registers. */
		onInput?: (event: InputEvent) => InputEventResult | undefined;
		/** Sees the context of each `before_agent_start` event, `/read-extension-context` and `/read-context` run. */
		onContext?: (context: string, ctx: WithdrawalMembers) => void;
		/** The model's scripted replies, one per turn. */
		responses?: MockResponse[];
		/** The relay host `initializeExtensions` gets, for the default host. */
		slashCommandHost?: (session: AgentSession) => SlashCommandHost;
		/** The bus the bridge extension's `pi.events` uses; its own by default. */
		eventBus?: EventBus;
	}): Promise<Harness> {
		const manager = SessionManager.inMemory();
		const runtime = new ExtensionRuntime();
		const started: AgentMessage[] = [];
		const deployRuns: string[] = [];
		const statuses: string[] = [];
		const reports: string[] = [];
		const invoking: Promise<unknown>[] = [];
		let api: ExtensionAPI | undefined;
		let factoryMarks: Map<string, boolean> | undefined;
		const eventBus = options?.eventBus ?? new EventBus();
		const eventReads: Harness["eventReads"] = [];
		const extension = await loadExtensionFromFactory(
			pi => {
				api = pi;
				factoryMarks = builtinMarks();
				pi.registerCommand("deploy", {
					handler: async args => {
						deployRuns.push(args);
					},
				});
				pi.on("message_start", event => {
					started.push(event.message);
				});
				const onContext = options?.onContext;
				if (onContext) {
					pi.on("before_agent_start", (_event, ctx) => {
						onContext("handler", ctx);
						return undefined;
					});
					pi.registerCommand("read-extension-context", {
						handler: async (_args, ctx) => onContext("extension command", ctx),
					});
				}
				const onInput = options?.onInput;
				if (onInput) pi.on("input", event => onInput(event));
				pi.events.on("host-event", data => {
					eventReads.push(
						(async () => ({ listed: builtinMarks(), result: await pi.sendUserInput(String(data)) }))(),
					);
				});
			},
			manager.getCwd(),
			eventBus,
			runtime,
			"bridge",
		);
		if (!api || !factoryMarks) throw new Error("extension factory did not run");

		const mock = createMockModel({
			responses: options?.responses ?? [{ content: ["First reply"] }, { content: ["Second reply"] }],
		});
		const model = getBundledModel("anthropic", "claude-sonnet-4-5");
		if (!model) throw new Error("Expected claude-sonnet-4-5 model to exist");
		const agent = new Agent({
			getApiKey: () => "test-key",
			initialState: { model, systemPrompt: ["Test"], tools: [], messages: [] },
			convertToLlm,
			streamFn: mock.stream,
		});
		const runner = new ExtensionRunner([extension], runtime, manager.getCwd(), manager, modelRegistry);
		const created = new AgentSession({
			agent,
			sessionManager: manager,
			// No automatic retry, so a failed turn stays failed for `/retry`.
			settings: Settings.isolated({
				"compaction.enabled": false,
				"retry.enabled": false,
				"title.icons": "boring",
			}),
			modelRegistry,
			extensionRunner: options?.host === "no-runner" ? undefined : runner,
			customCommands: options?.onContext && [contextCommand(options.onContext)],
			skills: options?.skills,
			skillsSettings: { enableSkillCommands: true },
			promptTemplates: options?.promptTemplates,
		});
		sessions.push(created);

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
			await new ExtensionUiController(ctx).initHooksAndCustomTools();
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
				...(options?.host === "print"
					? { slashCommandHost: headlessSlashCommandHost(created) }
					: options?.slashCommandHost
						? { slashCommandHost: options.slashCommandHost(created) }
						: {}),
			});
		}
		return {
			api,
			session: created,
			manager,
			started,
			deployRuns,
			statuses,
			reports,
			invoking,
			mock,
			factoryMarks,
			eventBus,
			eventReads,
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

		expect(await api.sendUserInput("/greet Alex", { tag: "msg-3" })).toEqual({ handled: "prompt" });
		await session.waitForIdle();

		const [turn] = userTurns(started);
		expect(messageText(turn!)).toBe("Say hello to Alex");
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
		expect(
			manager.buildSessionContext().messages.filter(message => message.role === "custom" && message.tag === "msg-4"),
		).toMatchObject([{ customType: SKILL_PROMPT_MESSAGE_TYPE }]);
	});

	it("a withdrawn tagged /skill leaves no model alias its arguments mention", async () => {
		tempDir = await fs.mkdtemp(path.join(os.tmpdir(), `omp-send-user-input-${Snowflake.next()}-`));
		const skillPath = path.join(tempDir, "SKILL.md");
		await Bun.write(skillPath, "---\nname: reviewer\ndescription: Review code\n---\n\nReview the supplied code.\n");
		const { api, session } = await start({
			skills: [
				{ name: "reviewer", description: "Review code", filePath: skillPath, baseDir: tempDir, source: "project" },
			],
			responses: [{ content: ["working"], delayMs: 300 }, { content: ["done"] }],
		});
		const mention = "^anthropic/claude-sonnet-4-5";
		const running = session.prompt("first task");
		while (!session.isStreaming) await Bun.sleep(1);
		expect(
			await api.sendUserInput(`/skill:reviewer +500k ask ${mention}`, { tag: "msg-skill", deliverAs: "followUp" }),
		).toEqual({ handled: "skill" });
		expect(session.modelMentions).toEqual([]);
		expect(session.withdrawQueued(["msg-skill"]).withdrawn.map(entry => entry.tag)).toEqual(["msg-skill"]);
		await running;
		await session.waitForIdle();
		expect(session.modelMentions).toEqual([]);
		expect(session.sessionManager.getTurnBudget().total).toBeNull();
		// The withdrawn skill released its alias name: the next mention gets m1.
		await session.prompt(`ask ${mention}`);
		await session.waitForIdle();
		expect(session.modelMentions.map(item => item.agent)).toEqual(["m1"]);
	});

	it("a /skill send that /new replaced during its file read changes nothing in the new session", async () => {
		tempDir = await fs.mkdtemp(path.join(os.tmpdir(), `omp-send-user-input-${Snowflake.next()}-`));
		const skillPath = path.join(tempDir, "SKILL.md");
		await Bun.write(skillPath, "---\nname: probe\ndescription: Probe\n---\n\nProbe the session.\n");
		const { api, session, started } = await start({
			skills: [{ name: "probe", description: "Probe", filePath: skillPath, baseDir: tempDir, source: "project" }],
		});
		const readEntered = Promise.withResolvers<void>();
		const releaseRead = Promise.withResolvers<void>();
		const file = Bun.file;
		// Hold the skill file read until `/new` has replaced the session the send was made to.
		const read = spyOn(Bun, "file").mockImplementation(((target: string, options?: BlobPropertyBag) => {
			const real = file(target, options);
			if (target !== skillPath) return real;
			return {
				text: async () => {
					readEntered.resolve();
					await releaseRead.promise;
					return real.text();
				},
			};
		}) as unknown as typeof Bun.file);
		try {
			const sent = api.sendUserInput("/skill:probe ^anthropic/claude-sonnet-4-5").catch((error: unknown) => error);
			await readEntered.promise;
			expect(await session.newSession()).toBe(true);
			releaseRead.resolve();
			expect(((await sent) as Error).message).toBe("The session changed while processing extension input.");
		} finally {
			releaseRead.resolve();
			read.mockRestore();
		}
		await session.waitForIdle();
		expect(session.modelMentions).toEqual([]);
		expect(
			session.sessionManager
				.getEntries()
				.filter(entry => entry.type === "custom" && entry.customType === "model_mention"),
		).toEqual([]);
		expect(userTurns(started)).toEqual([]);
	});

	it("runs a built-in the headless modes run and returns what it printed", async () => {
		const { api, session, started } = await start();

		const result = await api.sendUserInput("/jobs");
		await session.waitForIdle();

		// What `/jobs` prints in a session with no background jobs, so the result proves the handler ran.
		expect(result).toEqual({ handled: "command", output: expect.stringContaining("No background jobs running.") });
		expect(userTurns(started)).toHaveLength(0);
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

	it.each(["interactive", "print"] as const)(
		"lists /goal, /guided-goal, /loop, /plan and /live terminal-only in the %s host, whose relay cannot run them, from the factory on, and answers terminal-only for each",
		async host => {
			const { api, session, started, statuses, factoryMarks } = await start({ host });
			const inputs = {
				goal: "/goal show",
				"guided-goal": "/guided-goal ship the release",
				loop: "/loop 3 check the build",
				plan: "/plan",
				live: "/live status",
			};
			const listed = sessionMarks(session);

			expect(Object.keys(inputs).map(name => [name, factoryMarks.get(name), listed.get(name)])).toEqual(
				Object.keys(inputs).map(name => [name, true, true]),
			);
			expect([factoryMarks.get("rename"), listed.get("rename")]).toEqual([false, false]);
			for (const text of Object.values(inputs)) {
				expect([text, await api.sendUserInput(text)]).toEqual([text, { handled: "terminal-only" }]);
			}
			await session.waitForIdle();
			expect(userTurns(started)).toHaveLength(0);
			expect(statuses).toEqual([]);
		},
	);

	it.each([
		{
			hook: "runGoalCommand",
			host: { runGoalCommand: async () => ({ message: "Ran goal hook" }) },
			runnable: "goal",
			text: "/goal show",
			answer: { handled: "command", output: "Ran goal hook" },
		},
		{
			hook: "startGuidedGoal",
			host: { startGuidedGoal: async (initial: string) => `Interview about ${initial}` },
			runnable: "guided-goal",
			text: "/guided-goal ship the release",
			answer: { handled: "prompt" },
		},
	])("lists and runs only the goal command whose hook a relay host with just $hook has", async options => {
		const { api, session } = await start({
			slashCommandHost: created => ({ ...headlessSlashCommandHost(created), ...options.host }),
		});
		const listed = sessionMarks(session);
		const other = options.runnable === "goal" ? "/guided-goal ship the release" : "/goal show";

		expect({ goal: listed.get("goal"), "guided-goal": listed.get("guided-goal") }).toEqual({
			goal: options.runnable !== "goal",
			"guided-goal": options.runnable !== "guided-goal",
		});
		expect(await api.sendUserInput(options.text)).toEqual(options.answer);
		expect(await api.sendUserInput(other)).toEqual({ handled: "terminal-only" });
		await session.waitForIdle();
	});

	it("lists /plan runnable in a pi.events listener that a host event outside extension code calls, as its relay runs it", async () => {
		const { eventBus, eventReads } = await start({
			slashCommandHost: created => ({ ...headlessSlashCommandHost(created), setPlanMode: async () => {} }),
		});

		eventBus.emit("host-event", "/plan off");
		const [read] = await Promise.all(eventReads);

		expect([read?.listed.get("plan"), read?.result.handled]).toEqual([false, "command"]);
	});

	it("gives each session's pi.events listener its own session's marks when another session's extension emits", async () => {
		const eventBus = new EventBus();
		const planning = await start({
			eventBus,
			slashCommandHost: created => ({ ...headlessSlashCommandHost(created), setPlanMode: async () => {} }),
		});
		const printing = await start({ eventBus, host: "print" });

		printing.session.extensionRunner!.runScoped(() => eventBus.emit("host-event", "/plan off"));
		planning.session.extensionRunner!.runScoped(() => eventBus.emit("host-event", "/plan off"));
		const plan = async (reads: Harness["eventReads"]) =>
			(await Promise.all(reads)).map(read => [read.listed.get("plan"), read.result.handled]);

		expect(await plan(planning.eventReads)).toEqual([
			[false, "command"],
			[false, "command"],
		]);
		expect(await plan(printing.eventReads)).toEqual([
			[true, "terminal-only"],
			[true, "terminal-only"],
		]);
	});

	it("lists /plan runnable in a pi.events presence watcher that a listener outside extension code wakes", async () => {
		const { api, eventBus } = await start({
			slashCommandHost: created => ({ ...headlessSlashCommandHost(created), setPlanMode: async () => {} }),
		});
		const seen: Array<boolean | undefined> = [];
		api.events.watchListeners("host-presence", () => {
			seen.push(builtinMarks().get("plan"));
		});

		eventBus.on("host-presence", () => {})();

		expect(seen).toEqual([false, false]);
	});

	it("keeps the session's marks in callbacks its extension code schedules and in work after an await", async () => {
		const { session } = await start({
			slashCommandHost: created => ({ ...headlessSlashCommandHost(created), setPlanMode: async () => {} }),
		});
		const plan = () => builtinMarks().get("plan");

		const later = await session.extensionRunner!.runScoped(async () => {
			const immediate = Promise.withResolvers<boolean | undefined>();
			const microtask = Promise.withResolvers<boolean | undefined>();
			globalThis.setImmediate(() => immediate.resolve(plan()));
			queueMicrotask(() => microtask.resolve(plan()));
			const scheduled = await Promise.all([immediate.promise, microtask.promise]);
			await setImmediate();
			return [...scheduled, plan()];
		});

		expect([later, plan()]).toEqual([[false, false, false], true]);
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

	it.each([
		{ host: "runtime-init", cards: true },
		{ host: "interactive", cards: true },
		{ host: "no-runner", cards: true },
		{ host: "unwired", cards: undefined },
	] as const)(
		"every context of a $host session has withdrawsQueuedCards exactly where it has withdrawQueued",
		async ({ host, cards }) => {
			const seen: { context: string; withdrawsInput: boolean; withdrawsCards: true | undefined }[] = [];
			const { session } = await start({
				host,
				onContext: (context, ctx) => {
					const withdrawsInput = typeof ctx.withdrawQueued === "function";
					seen.push({ context, withdrawsInput, withdrawsCards: ctx.withdrawsQueuedCards });
				},
			});
			await session.prompt("/read-context");
			if (host !== "no-runner") {
				await session.prompt("/read-extension-context");
				await session.prompt("hello there");
			}
			const contexts =
				host === "no-runner" ? ["custom command"] : ["custom command", "extension command", "handler"];
			expect(seen).toEqual(
				contexts.map(context => ({ context, withdrawsInput: cards === true, withdrawsCards: cards })),
			);
		},
	);

	it("a retained context loses withdrawsQueuedCards when its session is bound again without withdrawQueued", async () => {
		const retained: { context: string; ctx: WithdrawalMembers }[] = [];
		const { session } = await start({ onContext: (context, ctx) => retained.push({ context, ctx }) });
		await session.prompt("/read-context");
		await session.prompt("/read-extension-context");
		await session.prompt("hello there");
		const runner = session.extensionRunner!;
		const initialize = runner.initialize.bind(runner);
		const rebind = spyOn(runner, "initialize").mockImplementation((actions, context, ...rest) =>
			initialize(actions, { ...context, withdrawQueued: undefined }, ...rest),
		);
		try {
			await initializeExtensions(session, {
				reportSendError: (_action, error) => {
					throw error;
				},
				reportRuntimeError: error => {
					throw new Error(error.error);
				},
			});
		} finally {
			rebind.mockRestore();
		}
		expect(retained.map(({ context, ctx }) => [context, ctx.withdrawQueued, ctx.withdrawsQueuedCards])).toEqual(
			["custom command", "extension command", "handler"].map(context => [context, undefined, undefined]),
		);
	});

	it.each(["runtime-init", "interactive"] as const)(
		"C16: a card a Stop withdraws while a plugin reload holds it is never sent, and the cards beside it are sent once (%s)",
		async host => {
			const { api, session, manager, started, mock } = await start({ host });
			const holding = Promise.withResolvers<void>();
			const release = Promise.withResolvers<void>();
			api.on("resources_discover", async () => {
				holding.resolve();
				await release.promise;
				return undefined;
			});
			const reload = session.reloadSources();
			try {
				await holding.promise;
				for (const [content, tag] of [
					["target card", "card-1"],
					["other card", "card-2"],
					["untagged card", undefined],
				] as const) {
					await api.sendMessage(
						{ customType: "bridge-card", content, display: true, tag },
						{ deliverAs: "aside", triggerTurn: true },
					);
				}
				const result = session.withdrawQueued(["card-1"], { forInterrupt: true });
				await session.abort({ reason: USER_INTERRUPT_LABEL });
				release.resolve();
				await reload;
				await session.extensionRunner!.sends.drain();
				do {
					await session.waitForIdle();
					await setImmediate();
				} while (session.isStreaming);

				expect(result).toEqual({
					withdrawn: [{ tag: "card-1", queue: "aside", state: "admitting", companions: [] }],
					taken: [],
				});
				const requests = mock.calls.map(call => JSON.stringify(call.context.messages));
				expect(requests.filter(request => request.includes("target card"))).toEqual([]);
				for (const text of ["other card", "untagged card"]) {
					expect((requests.at(-1) ?? "").split(text)).toHaveLength(2);
				}
				const rows = manager.getEntries().flatMap(entry => (entry.type === "custom_message" ? [entry] : []));
				expect(rows.map(row => [row.content, row.tag])).toEqual([
					["other card", "card-2"],
					["untagged card", undefined],
				]);
				expect(started.map(messageText)).not.toContain("target card");
			} finally {
				release.resolve();
				await reload;
			}
		},
	);
});

/**
 * Sends RPC commands in response order to the bridge fixture, `--no-ui` when `headless`; once each is answered, waits
 * for the fixture to record `results` results, and returns the client's frames and those results in order.
 */
async function runRpcBridge(
	commands: RpcCommand[],
	options: { results: number; headless?: boolean },
): Promise<{ frames: Record<string, unknown>[]; results: unknown[] }> {
	const directory = await fs.mkdtemp(path.join(os.tmpdir(), `omp-send-user-input-rpc-${Snowflake.next()}-`));
	const child = Bun.spawn([process.execPath, path.join(import.meta.dir, "fixtures", "send-user-input-rpc-agent.ts")], {
		cwd: directory,
		env: {
			PATH: Bun.env.PATH,
			HOME: directory,
			PI_CODING_AGENT_DIR: directory,
			PI_NO_TITLE: "1",
			...(options.headless ? { BRIDGE_HEADLESS: "1" } : {}),
		},
		stdin: "pipe",
		stdout: "pipe",
		stderr: "pipe",
		timeout: 20_000,
	});
	const stderr = new Response(child.stderr).text();
	const frames: Record<string, unknown>[] = [];
	const responses = new Map<string, PromiseWithResolvers<void>>();
	const reader = (async () => {
		for await (const frame of readJsonl<unknown>(child.stdout)) {
			if (!isRecord(frame)) continue;
			frames.push(frame);
			if (frame.type === "response") responses.get(String(frame.id))?.resolve();
		}
		const ended = new Error(`RPC bridge ended early: ${await stderr}`);
		for (const response of responses.values()) response.reject(ended);
	})();
	try {
		for (const [index, command] of commands.entries()) {
			const response = Promise.withResolvers<void>();
			responses.set(`p${index}`, response);
			child.stdin.write(`${JSON.stringify({ ...command, id: `p${index}` })}\n`);
			await child.stdin.flush();
			await response.promise;
		}
		const results = await awaitJsonlRecords<unknown>(
			path.join(directory, "bridge-results.jsonl"),
			records => records.length >= options.results,
		);
		return { frames: [...frames], results };
	} finally {
		child.stdin.end();
		await child.exited;
		await reader;
		await removeWithRetries(directory);
	}
}

interface BridgeCheck {
	listed: Record<string, boolean>;
	answers: Array<{ text: string; result: SendUserInputResult }>;
}

/** For each host-feature input of `check`: the command, its mark, and whether the relay answered it terminal-only. */
function markAgreement(check: BridgeCheck): Array<[string, boolean | undefined, boolean]> {
	return check.answers.map(({ text, result }) => {
		const name = text.slice(1).split(" ")[0]!;
		return [name, check.listed[name], result.handled === "terminal-only"];
	});
}

/** {@link markAgreement} when each mark matches its answer. */
function agreeing(check: BridgeCheck): Array<[string, boolean | undefined, boolean]> {
	return markAgreement(check).map(([name, _listed, refused]) => [name, refused, refused]);
}

describe("pi.sendUserInput in RPC mode", () => {
	it("keeps typed and extension rename notifications on the durable session after provider rotation", async () => {
		const { frames, results } = await runRpcBridge(
			[
				{ type: "get_state" },
				{ type: "prompt", message: "/session info" },
				{ type: "prompt", message: "/fresh" },
				{ type: "prompt", message: "/session info" },
				{ type: "prompt", message: "/rename Typed title" },
				{ type: "get_state" },
				{ type: "prompt", message: "/bridge /rename Bridge title" },
				{ type: "get_state" },
			],
			{ results: 1 },
		);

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

	it.each([false, true])(
		"lists each host-feature built-in for the RPC session's extension as its relay answers it (--no-ui: %p)",
		async headless => {
			const { results } = await runRpcBridge([{ type: "prompt", message: "/bridge-check" }], {
				results: 1,
				headless,
			});

			const [check] = results as [BridgeCheck];
			expect(markAgreement(check)).toEqual(agreeing(check));
			expect(
				check.answers.filter(({ text }) => ["/plan off", "/live status", "/loop 3 check the build"].includes(text)),
			).toEqual([
				{ text: "/loop 3 check the build", result: { handled: "terminal-only" } },
				{
					text: "/plan off",
					result: headless ? { handled: "terminal-only" } : { handled: "command", output: "Plan mode off." },
				},
				{ text: "/live status", result: { handled: "command", output: "No live call is open." } },
			]);
			for (const { result } of check.answers)
				expect(result.output ?? "").not.toContain("not available in this mode");
		},
		30_000,
	);

	it.each([false, true])(
		"lists each host-feature built-in terminal-only for a subagent's extension in an RPC process, as its relay answers (--no-ui: %p)",
		async headless => {
			const { results } = await runRpcBridge([{ type: "prompt", message: "/bridge-child" }], {
				results: 1,
				headless,
			});

			const [child] = results as [BridgeCheck];
			expect(markAgreement(child)).toEqual(markAgreement(child).map(([name]) => [name, true, true]));
		},
		30_000,
	);

	it.each([false, true])(
		"keeps the RPC session's marks to its own relay while a print-wired session runs in the process and after it closes (--no-ui: %p)",
		async headless => {
			const { results } = await runRpcBridge([{ type: "prompt", message: "/bridge-print" }], {
				results: 3,
				headless,
			});

			const [beside, printed, after] = results as [BridgeCheck, BridgeCheck, BridgeCheck];
			expect(markAgreement(beside)).toEqual(agreeing(beside));
			expect(markAgreement(after)).toEqual(agreeing(after));
			expect([beside.listed.live, after.listed.live]).toEqual([false, false]);
			expect(markAgreement(printed)).toEqual(markAgreement(printed).map(([name]) => [name, true, true]));
		},
		30_000,
	);
});
