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
import { CredentialCipher } from "@oh-my-pi/pi-ai/auth/credential-cipher";
import { getBundledModel } from "@oh-my-pi/pi-catalog/models";
import type { PromptTemplate } from "@oh-my-pi/pi-coding-agent/config/prompt-templates";
import { ModelRegistry } from "@oh-my-pi/pi-coding-agent/config/model-registry";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import type { LoadedCustomCommand } from "@oh-my-pi/pi-coding-agent/extensibility/custom-commands/types";
import { ExtensionRuntime, loadExtensionFromFactory } from "@oh-my-pi/pi-coding-agent/extensibility/extensions/loader";
import { ExtensionRunner } from "@oh-my-pi/pi-coding-agent/extensibility/extensions/runner";
import type {
	ExtensionAPI,
	ExtensionContext,
	InputEvent,
	InputEventResult,
} from "@oh-my-pi/pi-coding-agent/extensibility/extensions/types";
import type { Skill } from "@oh-my-pi/pi-coding-agent/extensibility/skills";
import { initializeExtensions } from "@oh-my-pi/pi-coding-agent/modes/runtime-init";
import { ExtensionUiController } from "@oh-my-pi/pi-coding-agent/modes/controllers/extension-ui-controller";
import type { RpcCommand } from "@oh-my-pi/pi-coding-agent/modes/rpc/rpc-types";
import type { InteractiveModeContext } from "@oh-my-pi/pi-coding-agent/modes/types";
import { getSecretPlaceholderKey, SecretObfuscator, UserSecretStore } from "@oh-my-pi/pi-coding-agent/secrets";
import { SessionSecrets } from "@oh-my-pi/pi-coding-agent/secrets/session-secrets";
import { AgentSession } from "@oh-my-pi/pi-coding-agent/session/agent-session";
import { AuthStorage } from "@oh-my-pi/pi-coding-agent/session/auth-storage";
import {
	convertToLlm,
	SKILL_PROMPT_MESSAGE_TYPE,
	USER_INTERRUPT_LABEL,
} from "@oh-my-pi/pi-coding-agent/session/messages";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import { EventBus } from "@oh-my-pi/pi-coding-agent/utils/event-bus";
import { isRecord, readJsonl, removeWithRetries, Snowflake, withTimeout } from "@oh-my-pi/pi-utils";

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
	let session: AgentSession | undefined;
	let tempDir: string | undefined;

	beforeEach(async () => {
		authStorage = await AuthStorage.create(":memory:");
		authStorage.keys.setRuntime("anthropic", "test-key");
		modelRegistry = new ModelRegistry(authStorage);
	});

	afterEach(async () => {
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
		 * the interactive TUI's controller, a host that leaves `sendUserInput` out, or a session without extensions.
		 */
		host?: "runtime-init" | "interactive" | "unwired" | "no-runner";
		/** An `input` handler the bridge extension registers. */
		onInput?: (event: InputEvent) => InputEventResult | undefined | Promise<InputEventResult | undefined>;
		/** Sees the context of each `before_agent_start` event, `/read-extension-context` and `/read-context` run. */
		onContext?: (context: string, ctx: WithdrawalMembers) => void;
		sessionManager?: SessionManager;
		secrets?: SessionSecrets;
		/** The model's scripted replies, one per turn. */
		responses?: MockResponse[];
	}): Promise<Harness> {
		const manager = options?.sessionManager ?? SessionManager.inMemory();
		const runtime = new ExtensionRuntime();
		const started: AgentMessage[] = [];
		const deployRuns: string[] = [];
		const statuses: string[] = [];
		const reports: string[] = [];
		const invoking: Promise<unknown>[] = [];
		let api: ExtensionAPI | undefined;
		const extension = await loadExtensionFromFactory(
			pi => {
				api = pi;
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
			},
			manager.getCwd(),
			new EventBus(),
			runtime,
			"bridge",
		);
		if (!api) throw new Error("extension factory did not run");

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
			secrets: options?.secrets,
			extensionRunner: options?.host === "no-runner" ? undefined : runner,
			customCommands: options?.onContext && [contextCommand(options.onContext)],
			skills: options?.skills,
			skillsSettings: { enableSkillCommands: true },
			promptTemplates: options?.promptTemplates,
		});
		session = created;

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
			});
		}
		return { api, session: created, manager, started, deployRuns, statuses, reports, invoking, mock };
	}

	it("refuses an input submitted during a switch that rolls back", async () => {
		const directory = (tempDir = await fs.mkdtemp(path.join(os.tmpdir(), "omp-input-rollback-")));
		const manager = SessionManager.create(directory, path.join(directory, "sessions"));
		const { api, session } = await start({ sessionManager: manager });
		manager.appendMessage({ role: "user", content: "Open the target journal.", timestamp: Date.now() });
		await manager.ensureOnDisk();
		const target = manager.getSessionFile();
		if (!target) throw new Error("Expected a durable journal to switch to");
		expect(await session.newSession()).toBe(true);
		const outgoing = manager.getSessionId();
		const installing = Promise.withResolvers<void>();
		const release = Promise.withResolvers<void>();
		const setSessionFile = manager.setSessionFile.bind(manager);
		// Release 5's switch learns it left the outgoing session from the manager's `onLeave`: pass the options on.
		const install = spyOn(manager, "setSessionFile").mockImplementation(async (file, options) => {
			installing.resolve();
			await release.promise;
			await setSessionFile(file, options);
			expect(manager.getSessionId()).not.toBe(outgoing);
			throw new Error("Switch failed after installing the target");
		});
		try {
			const switching = session.switchSession(target).catch((error: unknown) => error);
			await withTimeout(installing.promise, 5_000, "The switch did not reach journal installation");
			expect(manager.getSessionId()).toBe(outgoing);
			const sent = api.sendUserInput("/rename submitted during rollback").catch((error: unknown) => error);
			release.resolve();
			expect(await switching).toMatchObject({ message: "Switch failed after installing the target" });
			expect(manager.getSessionId()).toBe(outgoing);
			expect(await sent).toMatchObject({ message: "The session changed while processing extension input." });
			expect(session.sessionName).toBeUndefined();
		} finally {
			release.resolve();
			install.mockRestore();
		}
	});

	// If this regresses, a send that an input hook makes while extension discovery holds sends and a directory veto is
	// pending takes its ownership only once discovery ends, after the veto restored A, and lands in A's journal.
	it.each(["sendMessage", "sendUserMessage"] as const)(
		"refuses a held %s that an input hook made while a vetoed switch was staged",
		async action => {
			const directory = (tempDir = await fs.mkdtemp(path.join(os.tmpdir(), "omp-held-hook-send-")));
			const sessions = path.join(directory, "sessions");
			const manager = SessionManager.create(directory, sessions);
			manager.appendMessage({ role: "user", content: "Open journal A.", timestamp: Date.now() });
			await manager.ensureOnDisk();
			const fileA = manager.getSessionFile();
			const cwdB = path.join(directory, "cwd-b");
			await fs.mkdir(cwdB);
			const target = SessionManager.create(cwdB, sessions);
			target.appendMessage({ role: "user", content: "Journal B only.", timestamp: Date.now() });
			await target.ensureOnDisk();
			const fileB = target.getSessionFile();
			await target.close();
			if (!fileA || !fileB) throw new Error("Expected durable journals A and B");
			const hookEntered = Promise.withResolvers<void>();
			const releaseHook = Promise.withResolvers<void>();
			const hookSent = Promise.withResolvers<void>();
			const vetoReached = Promise.withResolvers<void>();
			const veto = Promise.withResolvers<void>();
			const discovered = Promise.withResolvers<void>();
			let hookSend: Promise<string> | undefined;
			const bridge: { api?: ExtensionAPI } = {};
			const { api, session, mock, invoking } = await start({
				sessionManager: manager,
				onInput: async event => {
					if (event.source !== "extension" || event.text !== "relay") return undefined;
					hookEntered.resolve();
					await releaseHook.promise;
					// B is staged and its directory decision is pending.
					const sent =
						action === "sendMessage"
							? bridge.api?.sendMessage(
									{ customType: "hook-note", content: "HELD HOOK SEND", display: true },
									{ triggerTurn: true },
								)
							: bridge.api?.sendUserMessage("HELD HOOK SEND");
					hookSend = Promise.resolve(sent).then(
						() => "accepted",
						(error: unknown) => (error instanceof Error ? error.name : String(error)),
					);
					hookSent.resolve();
					return { handled: true };
				},
			});
			bridge.api = api;
			const runner = session.extensionRunner;
			if (!runner) throw new Error("Expected the extension runner");
			// Extension discovery holds every extension send until it ends.
			const discovery = runner.sends.withHeld(() => discovered.promise);
			let switching: Promise<boolean> | undefined;
			try {
				const relayed = api.sendUserInput("relay").then(
					result => result.handled,
					(error: Error) => error.message,
				);
				await withTimeout(hookEntered.promise, 5_000, "The input hook did not start");
				switching = session.switchSession(fileB, {
					async onCwdChange() {
						vetoReached.resolve();
						await veto.promise;
						return false;
					},
				});
				await withTimeout(vetoReached.promise, 5_000, "The switch did not stage journal B");
				expect(manager.getSessionFile()).toBe(fileB);
				releaseHook.resolve();
				await withTimeout(hookSent.promise, 5_000, "The input hook did not send");
				veto.resolve();
				expect(await switching).toBe(false);
				expect(manager.getSessionFile()).toBe(fileA);
				discovered.resolve();
				await discovery;
				const handled = await relayed;
				await Promise.allSettled(invoking);
				await session.waitForIdle();
				await manager.flush();
				expect({
					handled,
					hookSend: await hookSend,
					requests: mock.calls.length,
					inA: (await Bun.file(fileA).text()).includes("HELD HOOK SEND"),
					inB: (await Bun.file(fileB).text()).includes("HELD HOOK SEND"),
				}).toEqual({
					handled: "command",
					// A held `sendMessage` answers once the hold accepts it.
					hookSend: action === "sendMessage" ? "accepted" : "PromptDroppedError",
					requests: 0,
					inA: false,
					inB: false,
				});
			} finally {
				releaseHook.resolve();
				veto.resolve();
				discovered.resolve();
				await Promise.allSettled([switching, discovery]);
			}
		},
	);

	it("a vanished skill cannot refresh the replacement session", async () => {
		const directory = (tempDir = await fs.mkdtemp(path.join(os.tmpdir(), "omp-input-vanished-skill-")));
		const skillPath = path.join(directory, "SKILL.md");
		await Bun.write(skillPath, "---\nname: probe\ndescription: Probe\n---\n\nReview the supplied context.\n");
		const { api, session, mock } = await start({
			skills: [{ name: "probe", description: "Probe", filePath: skillPath, baseDir: directory, source: "project" }],
		});
		const readEntered = Promise.withResolvers<void>();
		const releaseRead = Promise.withResolvers<void>();
		const file = Bun.file.bind(Bun);
		const refresh = spyOn(session, "refreshSkills");
		const read = spyOn(Bun, "file").mockImplementation((source, options) => {
			const result = file(source as string, options);
			if (source === skillPath) {
				const text = result.text.bind(result);
				result.text = async () => {
					readEntered.resolve();
					await releaseRead.promise;
					return text();
				};
			}
			return result;
		});
		try {
			const sent = api.sendUserInput("/skill:probe").catch((error: unknown) => error);
			await withTimeout(readEntered.promise, 5_000, "The send did not reach the skill read");
			expect(await session.newSession()).toBe(true);
			expect(session.skills.some(skill => skill.filePath === skillPath)).toBe(true);
			await fs.unlink(skillPath);
			releaseRead.resolve();
			expect(await sent).toMatchObject({ message: "The session changed while processing extension input." });
			expect(session.skills.some(skill => skill.filePath === skillPath)).toBe(true);
			expect(refresh).not.toHaveBeenCalled();
			expect(mock.calls).toHaveLength(0);
		} finally {
			releaseRead.resolve();
			read.mockRestore();
			refresh.mockRestore();
		}
	});

	it.each(["original", "reopened", "veto-before-authorization", "veto-after-authorization"] as const)(
		"keeps a skill's model alias with its input during secret authorization (%s)",
		async selection => {
			const directory = (tempDir = await fs.mkdtemp(path.join(os.tmpdir(), "omp-skill-authorization-")));
			const manager = SessionManager.create(directory, path.join(directory, "sessions"));
			manager.appendMessage({ role: "user", content: "Open the original journal.", timestamp: Date.now() });
			await manager.ensureOnDisk();
			const originalFile = manager.getSessionFile();
			if (!originalFile) throw new Error("Expected a durable journal for the reopen");
			const originalId = manager.getSessionId();
			const veto = selection.startsWith("veto-");
			const cwdB = path.join(directory, "cwd-b");
			let targetFile: string | undefined;
			if (veto) {
				await fs.mkdir(cwdB);
				const target = SessionManager.create(cwdB, path.join(directory, "sessions"));
				target.appendMessage({ role: "user", content: "Journal B only.", timestamp: Date.now() });
				await target.ensureOnDisk();
				targetFile = target.getSessionFile();
				await target.close();
			}
			const skillPath = path.join(directory, "SKILL.md");
			await Bun.write(skillPath, "---\nname: probe\ndescription: Probe\n---\n\nReview the supplied context.\n");
			const secrets = new SessionSecrets(
				Settings.isolated({ "secrets.enabled": "auto" }),
				directory,
				() => manager.getCwd(),
				directory,
			);
			const { api, session, mock } = await start({
				sessionManager: manager,
				secrets,
				skills: [
					{ name: "probe", description: "Probe", filePath: skillPath, baseDir: directory, source: "project" },
				],
			});
			await session.registerNamedSecret("skill-probe", "synthetic-skill-authorization-value");
			const authorizationReached = Promise.withResolvers<void>();
			const releaseAuthorization = Promise.withResolvers<void>();
			const cwdChangeReached = Promise.withResolvers<void>();
			const vetoCwdChange = Promise.withResolvers<void>();
			let switching: Promise<boolean> | undefined;
			const activate = secrets.activate.bind(secrets);
			const authorization = spyOn(secrets, "activate").mockImplementation(async (id, isCurrent) => {
				const result = await activate(id, isCurrent);
				if (id === "skill-probe") {
					expect(result).toMatchObject({ type: "secret", id: "skill-probe" });
					authorizationReached.resolve();
					await releaseAuthorization.promise;
				}
				return result;
			});
			try {
				let sendSettled = false;
				const sent = api
					.sendUserInput("/skill:probe ^anthropic/claude-sonnet-4-5 @s:skill-probe")
					.catch((error: unknown) => error)
					.finally(() => {
						sendSettled = true;
					});
				await withTimeout(authorizationReached.promise, 5_000, "The skill did not await secret authorization");
				expect(session.modelMentions).toEqual([]);
				if (selection === "reopened") {
					expect(await session.newSession()).toBe(true);
					expect(manager.getSessionId()).not.toBe(originalId);
					expect(await session.switchSession(originalFile)).toBe(true);
					expect(manager.getSessionId()).toBe(originalId);
					expect(manager.getSessionFile()).toBe(originalFile);
				}
				if (veto) {
					if (!targetFile) throw new Error("Expected a durable journal B");
					switching = session.switchSession(targetFile, {
						async onCwdChange(to, from) {
							expect([to, from]).toEqual([cwdB, directory]);
							cwdChangeReached.resolve();
							await vetoCwdChange.promise;
							return false;
						},
					});
					await withTimeout(cwdChangeReached.promise, 5_000, "The switch did not stage journal B");
					expect(manager.getSessionFile()).toBe(targetFile);
					if (selection === "veto-after-authorization") {
						releaseAuthorization.resolve();
						await setImmediate();
						await setImmediate();
						expect({ sendSettled, requests: mock.calls.length, mentions: session.modelMentions }).toEqual({
							sendSettled: false,
							requests: 0,
							mentions: [],
						});
					}
					vetoCwdChange.resolve();
					expect(await switching).toBe(false);
					expect(manager.getSessionFile()).toBe(originalFile);
				}
				releaseAuthorization.resolve();
				const result = await sent;
				await session.waitForIdle();
				const aliases = manager
					.getEntries()
					.filter(entry => entry.type === "custom" && entry.customType === "model_mention");
				const state = {
					mentions: session.modelMentions.map(({ agent, selector }) => ({ agent, selector })),
					agents: session.getSessionAgents().map(({ name, model }) => ({ name, model })),
					journal: aliases,
					requests: mock.calls.length,
				};
				if (selection === "reopened") {
					expect(result).toMatchObject({ message: "The session changed while processing extension input." });
					expect(state).toEqual({ mentions: [], agents: [], journal: [], requests: 0 });
				} else {
					expect(result).toEqual({ handled: "skill" });
					expect(state).toEqual({
						mentions: [{ agent: "m1", selector: "anthropic/claude-sonnet-4-5" }],
						agents: [{ name: "m1", model: ["anthropic/claude-sonnet-4-5"] }],
						journal: [expect.objectContaining({ customType: "model_mention" })],
						requests: 1,
					});
				}
				if (targetFile) {
					await manager.flush();
					expect(await Bun.file(originalFile).text()).toContain('"customType":"model_mention"');
					expect(await Bun.file(targetFile).text()).not.toContain('"customType":"model_mention"');
					expect(JSON.stringify(mock.calls[0]?.context.messages)).not.toContain("Journal B only.");
				}
			} finally {
				releaseAuthorization.resolve();
				vetoCwdChange.resolve();
				await switching;
				authorization.mockRestore();
			}
		},
	);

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

	it.each([true, false])("checks the expected session before input effects (matches: %s)", async matches => {
		const input = "Deliver this input to its intended session.";
		const hookInputs: string[] = [];
		const { api, session, manager, mock } = await start({
			onInput: event => {
				hookInputs.push(event.text);
				return undefined;
			},
		});
		const currentId = manager.getSessionId();
		const expectedSessionId = matches ? currentId : "a0000000-b000-4000-9000-c00000000000";
		expect(expectedSessionId === currentId).toBe(matches);
		const options = { tag: "expected-session-control", expectedSessionId };
		const outcome = await api.sendUserInput(input, options).catch((error: unknown) => String(error));
		await session.waitForIdle();
		const persisted = manager
			.getEntries()
			.flatMap(entry =>
				entry.type === "message" && entry.message.role === "user" ? [messageText(entry.message)] : [],
			);
		expect({ outcome, hookInputs, requests: mock.calls.length, persisted }).toEqual(
			matches
				? { outcome: { handled: "prompt" }, hookInputs: [input], requests: 1, persisted: [input] }
				: {
						outcome: "Error: The session changed while processing extension input.",
						hookInputs: [],
						requests: 0,
						persisted: [],
					},
		);
	});

	it.each([false, true])(
		"keeps a held input in its selected journal (switch to a same-ID copy: %s)",
		async switched => {
			tempDir = await fs.mkdtemp(path.join(os.tmpdir(), "omp-forward-input-selection-"));
			const manager = SessionManager.create(tempDir, path.join(tempDir, "sessions"));
			await manager.ensureOnDisk();
			const file = manager.getSessionFile()!;
			const id = manager.getSessionId();
			const copyDir = path.join(tempDir, "copy");
			await fs.mkdir(copyDir);
			const copy = path.join(copyDir, path.basename(file));
			await fs.copyFile(file, copy);
			const entered = Promise.withResolvers<void>();
			const release = Promise.withResolvers<void>();
			const rewritten = "Ledger rows for the first journal.";
			const { api, session, mock } = await start({
				sessionManager: manager,
				onInput: async () => {
					entered.resolve();
					await release.promise;
					return { text: rewritten };
				},
			});
			const sending = api
				.sendUserInput("Summarize the ledger.", { tag: "held-journal-input" })
				.catch((error: unknown) => String(error));
			try {
				await Promise.race([
					entered.promise,
					sending.then(() => {
						throw new Error("Input settled before the hook held it.");
					}),
				]);
				expect(mock.calls).toHaveLength(0);
				if (switched) expect(await session.switchSession(copy)).toBe(true);
				// Release 5 leases a session id: the copy of the id this process still holds opens as a sibling in the
				// copy's directory, with an id of its own. It is another journal all the same.
				if (switched) {
					expect(path.dirname(manager.getSessionFile()!)).toBe(copyDir);
					expect(manager.getSessionFile()).not.toBe(file);
				} else {
					expect(manager.getSessionFile()).toBe(file);
					expect(manager.getSessionId()).toBe(id);
				}
			} finally {
				release.resolve();
			}
			const selected = manager.getSessionFile()!;
			const outcome = await sending;
			await session.waitForIdle();
			await manager.flush();
			const requests = mock.calls.map(call => call.context.messages.map(messageText));
			const journals = switched ? [selected, copy, file] : [file];
			const texts = await Promise.all(
				journals.map(journal =>
					Bun.file(journal)
						.text()
						.catch(() => ""),
				),
			);
			const journalContainsInput = texts.some(text => text.includes(rewritten));
			expect({ outcome, requests, journalContainsInput }).toEqual(
				switched
					? {
							outcome: "Error: The session changed while processing extension input.",
							requests: [],
							journalContainsInput: false,
						}
					: { outcome: { handled: "prompt" }, requests: [[rewritten]], journalContainsInput: true },
			);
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

	it.each(["unchanged", "same-ID copy"] as const)(
		"keeps saved-secret activation with its receiving journal (%s)",
		async selection => {
			const directory = (tempDir = await fs.mkdtemp(path.join(os.tmpdir(), "omp-saved-input-switch-")));
			const manager = SessionManager.create(directory, path.join(directory, "sessions"));
			await manager.ensureOnDisk();
			const originalFile = manager.getSessionFile();
			if (!originalFile) throw new Error("Expected a durable receiving journal");
			const originalJournal = manager.getSessionFile();
			const originalId = manager.getSessionId();
			const copyFile = path.join(directory, "copy", path.basename(originalFile));

			const fixtureId = "fixture-saved-input";
			const fixtureValue = "synthetic-saved-input-value-37";
			const cipher = new CredentialCipher(Buffer.alloc(32, 7));
			const openStore = UserSecretStore.open.bind(UserSecretStore);
			const store = await openStore(directory, { cipher });
			try {
				store.set(fixtureId, fixtureValue);
			} finally {
				store.close();
			}
			const key = await getSecretPlaceholderKey(directory);
			// Start with a real registry so activation introduces the saved ID through one mutation.
			const initialObfuscator = new SecretObfuscator([], key);
			const openingVault = Promise.withResolvers<void>();
			const releaseVault = Promise.withResolvers<void>();
			const vault = spyOn(UserSecretStore, "open").mockImplementation(async agentDir => {
				if (agentDir !== directory) throw new Error("Expected the private fixture vault");
				openingVault.resolve();
				await releaseVault.promise;
				return openStore(directory, { cipher });
			});

			let copyJournal: typeof originalJournal | undefined;
			const registrations: Array<{ journal: string; hasFixtureValue: boolean }> = [];
			const register = SecretObfuscator.prototype.registerNamedSecret;
			const registration = spyOn(SecretObfuscator.prototype, "registerNamedSecret").mockImplementation(function (
				this: SecretObfuscator,
				id,
				value,
				options,
			) {
				const placeholder = register.call(this, id, value, options);
				if (id === fixtureId) {
					const journal = manager.getSessionFile();
					registrations.push({
						journal: journal === originalJournal ? "original" : journal === copyJournal ? "copy" : "unexpected",
						hasFixtureValue: value === fixtureValue,
					});
				}
				return placeholder;
			});

			let sending: Promise<string> | undefined;
			try {
				const { api, session, mock } = await start({
					sessionManager: manager,
					secrets: new SessionSecrets(
						Settings.isolated(),
						directory,
						() => manager.getCwd(),
						directory,
						initialObfuscator,
					),
				});
				sending = api.sendUserInput("Use saved fixture @s:fixture-saved-input", { origin: "outside" }).then(
					result => result.handled,
					(error: unknown) => (String(error).includes("session changed") ? "session changed" : "unexpected error"),
				);
				await withTimeout(
					Promise.race([
						openingVault.promise,
						sending.then(() => {
							throw new Error("Input settled before reaching the vault");
						}),
					]),
					5_000,
					"Saved-secret activation did not reach the vault",
				);
				expect(manager.getSessionFile() === originalJournal).toBe(true);
				expect(registrations).toEqual([]);
				expect(mock.calls.length).toBe(0);

				if (selection === "same-ID copy") {
					await manager.flush();
					await fs.mkdir(path.dirname(copyFile));
					await fs.copyFile(originalFile, copyFile);
					manager.giveUpSessionClaim(originalId);
					await manager.setSessionFile(copyFile);
					copyJournal = manager.getSessionFile();
					expect(copyJournal === originalJournal).toBe(false);
					expect(manager.getSessionFile() === copyJournal).toBe(true);
					expect(manager.getSessionFile()).toBe(copyFile);
					expect(manager.getSessionId()).toBe(originalId);
				}

				releaseVault.resolve();
				const result = await sending;
				await session.waitForIdle();
				await session.settleInFlightMessagePersistence();
				await manager.flush();

				const userRows = manager.getEntries().flatMap(entry => {
					if (entry.type !== "message" || entry.message.role !== "user") return [];
					const { richText } = entry.message;
					const hasSavedAtom =
						Array.isArray(richText) &&
						richText.some(
							part =>
								typeof part !== "string" &&
								part.type === "secret" &&
								part.id === "fixture-saved-input" &&
								!part.ephemeral,
						);
					return [{ hasSavedAtom }];
				});
				const requests = mock.calls.map(({ context }) => ({
					hasPrompt: context.messages.some(
						message => message.role === "user" && messageText(message).includes("Use saved fixture"),
					),
					hasFixtureValue: JSON.stringify(context.messages).includes(fixtureValue),
				}));
				const originalRows = await Bun.file(originalFile).text();
				const observed = {
					registrations,
					result,
					requests,
					userRows,
					originalHasInput: originalRows.includes("Use saved fixture"),
					originalHasFixtureValue: originalRows.includes(fixtureValue),
				};
				if (selection === "same-ID copy") {
					expect(manager.getSessionFile() === copyJournal).toBe(true);
					expect(manager.getSessionFile()).toBe(copyFile);
					const copyRows = await Bun.file(copyFile).text();
					expect({
						...observed,
						copyHasInput: copyRows.includes("Use saved fixture"),
						copyHasFixtureValue: copyRows.includes(fixtureValue),
					}).toEqual({
						registrations: [],
						result: "session changed",
						requests: [],
						userRows: [],
						originalHasInput: false,
						originalHasFixtureValue: false,
						copyHasInput: false,
						copyHasFixtureValue: false,
					});
				} else {
					expect(manager.getSessionFile() === originalJournal).toBe(true);
					expect(manager.getSessionFile()).toBe(originalFile);
					expect(observed).toMatchObject({
						registrations: [
							{ journal: "original", hasFixtureValue: true },
							{ journal: "original", hasFixtureValue: true },
						],
						result: "prompt",
						requests: [{ hasPrompt: true, hasFixtureValue: false }],
						originalHasFixtureValue: false,
					});
				}
			} finally {
				releaseVault.resolve();
				await Promise.allSettled([sending]);
				registration.mockRestore();
				vault.mockRestore();
			}
		},
		20_000,
	);
});

/** Sends RPC commands in response order, collecting bridge results alongside the client's frames. */
async function runRpcBridge(
	commands: RpcCommand[],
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
	let completed = 0;
	const send = async (index: number): Promise<void> => {
		child.stdin.write(`${JSON.stringify({ ...commands[index], id: `p${index}` })}\n`);
		await child.stdin.flush();
	};
	try {
		await send(0);
		for await (const frame of readJsonl<unknown>(child.stdout)) {
			if (!isRecord(frame)) continue;
			frames.push(frame);
			if (frame.type === "extension_ui_request" && frame.method === "notify") {
				results.push(JSON.parse(String(frame.message)));
			}
			if (frame.type !== "response" || frame.id !== `p${completed}`) continue;
			completed++;
			if (completed === commands.length) break;
			await send(completed);
		}
	} finally {
		child.stdin.end();
		await child.exited;
		await removeWithRetries(directory);
	}
	if (completed !== commands.length) throw new Error(`RPC bridge ended early: ${await stderr}`);
	return { frames, results };
}

describe("pi.sendUserInput in RPC mode", () => {
	it("keeps typed and extension rename notifications on the durable session after provider rotation", async () => {
		const { frames, results } = await runRpcBridge([
			{ type: "get_state" },
			{ type: "prompt", message: "/session info" },
			{ type: "prompt", message: "/fresh" },
			{ type: "prompt", message: "/session info" },
			{ type: "prompt", message: "/rename Typed title" },
			{ type: "get_state" },
			{ type: "prompt", message: "/bridge /rename Bridge title" },
			{ type: "get_state" },
		]);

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
});
