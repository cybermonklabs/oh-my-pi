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
import { createMockModel, type MockResponse } from "@oh-my-pi/pi-ai/providers/mock";
import { CredentialCipher } from "@oh-my-pi/pi-ai/auth/credential-cipher";
import { getBundledModel } from "@oh-my-pi/pi-catalog/models";
import type { PromptTemplate } from "@oh-my-pi/pi-coding-agent/config/prompt-templates";
import { ModelRegistry } from "@oh-my-pi/pi-coding-agent/config/model-registry";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { ExtensionRuntime, loadExtensionFromFactory } from "@oh-my-pi/pi-coding-agent/extensibility/extensions/loader";
import { ExtensionRunner } from "@oh-my-pi/pi-coding-agent/extensibility/extensions/runner";
import type {
	ExtensionAPI,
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
import { convertToLlm, SKILL_PROMPT_MESSAGE_TYPE } from "@oh-my-pi/pi-coding-agent/session/messages";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import { EventBus } from "@oh-my-pi/pi-coding-agent/utils/event-bus";
import { isRecord, readJsonl, removeWithRetries, Snowflake, withTimeout } from "@oh-my-pi/pi-utils";

interface Harness {
	api: ExtensionAPI;
	session: AgentSession;
	manager: SessionManager;
	mock: ReturnType<typeof createMockModel>;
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
		 * the interactive TUI's controller, or a host that leaves `sendUserInput` out.
		 */
		host?: "runtime-init" | "interactive" | "unwired";
		/** An `input` handler the bridge extension registers. */
		onInput?: (event: InputEvent) => InputEventResult | undefined | Promise<InputEventResult | undefined>;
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
				const onInput = options?.onInput;
				if (onInput) pi.on("input", event => onInput(event));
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
		});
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
			extensionRunner: runner,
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
		} else {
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
		return { api, session: created, manager, mock, started, deployRuns, statuses, reports, invoking };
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
				expect(manager.getSessionFile()).toBe(switched ? copy : file);
				expect(manager.getSessionId()).toBe(id);
			} finally {
				release.resolve();
			}
			const outcome = await sending;
			await session.waitForIdle();
			await manager.flush();
			const requests = mock.calls.map(call => call.context.messages.map(messageText));
			const journalContainsInput = (await Bun.file(switched ? copy : file).text()).includes(rewritten);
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
		expect(
			manager.buildSessionContext().messages.filter(message => message.role === "custom" && message.tag === "msg-4"),
		).toMatchObject([{ customType: SKILL_PROMPT_MESSAGE_TYPE }]);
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
