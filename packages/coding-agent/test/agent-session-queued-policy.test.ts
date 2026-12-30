<<<<<<< HEAD
import { afterEach, describe, expect, it, vi } from "bun:test";
||||||| 571236a1085b
import { afterEach, describe, expect, it, vi } from "bun:test";
import { setImmediate } from "node:timers/promises";
=======
import { afterEach, describe, expect, it, setSystemTime, vi } from "bun:test";
import { setImmediate } from "node:timers/promises";
>>>>>>> 899836acd5f0
import { Type } from "@oh-my-pi/omptype/typebox";
import { Agent, type AgentMessage, type AgentTool } from "@oh-my-pi/pi-agent-core";
import type { Context, ImageContent } from "@oh-my-pi/pi-ai";
import { createMockModel, type MockResponseSource } from "@oh-my-pi/pi-ai/providers/mock";
import { buildModel } from "@oh-my-pi/pi-catalog/build";
import type { ModelRegistry } from "@oh-my-pi/pi-coding-agent/config/model-registry";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { ExtensionRuntime } from "@oh-my-pi/pi-coding-agent/extensibility/extensions/loader";
import { ExtensionRunner } from "@oh-my-pi/pi-coding-agent/extensibility/extensions/runner";
import { sendSessionUserInput } from "@oh-my-pi/pi-coding-agent/extensibility/extensions/send-user-input-handler";
import type {
	BeforeAgentStartEvent,
	Extension,
	SessionBeforeCompactEvent,
	SessionBeforeCompactResult,
} from "@oh-my-pi/pi-coding-agent/extensibility/extensions/types";
import { HindsightApi } from "@oh-my-pi/pi-coding-agent/hindsight/client";
import { loadHindsightConfig } from "@oh-my-pi/pi-coding-agent/hindsight/config";
import { HindsightSessionState } from "@oh-my-pi/pi-coding-agent/hindsight/state";
import * as memoryBackend from "@oh-my-pi/pi-coding-agent/memory-backend";
import { MEMORY_RECALL_ENTRY_TYPE } from "@oh-my-pi/pi-coding-agent/memory-backend/recall-entry";
import type { MemoryBackend } from "@oh-my-pi/pi-coding-agent/memory-backend/types";
import { loadMnemopiConfig } from "@oh-my-pi/pi-coding-agent/mnemopi/config";
import { cfgMnemopiInjectionTokenLimit } from "@oh-my-pi/pi-coding-agent/mnemopi/settings";
import { loadMnemopi, loadMnemopiCore } from "@oh-my-pi/pi-coding-agent/mnemopi/module";
import {
	getMnemopiSessionState,
	MnemopiSessionState,
	setMnemopiSessionState,
} from "@oh-my-pi/pi-coding-agent/mnemopi/state";
import { MAIN_AGENT_ID } from "@oh-my-pi/pi-coding-agent/registry/agent-registry";
import { AgentSession, PromptDroppedError } from "@oh-my-pi/pi-coding-agent/session/agent-session";
import type { AgentSessionConfig } from "@oh-my-pi/pi-coding-agent/session/agent-session-types";
import { convertToLlm, USER_INTERRUPT_LABEL } from "@oh-my-pi/pi-coding-agent/session/messages";
import { SessionMaintenance } from "@oh-my-pi/pi-coding-agent/session/session-maintenance";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import { SessionProviderBoundary } from "@oh-my-pi/pi-coding-agent/session/session-provider-boundary";
import { toolsDigestOfEntry } from "@oh-my-pi/pi-coding-agent/session/session-tools";
import { TempDir } from "@oh-my-pi/pi-utils";
import { createAssistantMessage } from "./helpers/agent-session-setup";
import { until } from "./helpers/tcodingagen21";

const BASE = ["base identity", "base tools"];
const BACKENDS = ["mnemopi", "hindsight"] as const;
const PNG: ImageContent = {
	type: "image",
	mimeType: "image/png",
	data: "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jD3sAAAAASUVORK5CYII=",
};

function preparedContexts(manager: SessionManager) {
	return manager
		.getEntries()
		.flatMap(entry =>
			entry.type === "custom_message" && entry.customType === "prepared-context" ? [entry.content] : [],
		);
}

function extension(name: string, handler: (event: BeforeAgentStartEvent) => Promise<unknown>): Extension {
	return {
		path: name,
		resolvedPath: name,
		handlers: new Map([
			["before_agent_start", [async (...args: unknown[]) => handler(args[0] as BeforeAgentStartEvent)]],
		]),
		tools: new Map(),
		assistantThinkingRenderers: [],
		assistantTextRenderers: [],
		transcriptPresenters: [],
		linkSchemes: [],
		fileWriteFallbackHandlers: [],
		fileDeleteFallbackHandlers: [],
		messageRenderers: new Map(),
		composerShapes: new Map(),
		commands: new Map(),
		flags: new Map(),
		shortcuts: new Map(),
	};
}

function tool(name: string, run: () => Promise<void> = async () => {}): AgentTool {
	return {
		name,
		label: name,
		description: name,
		parameters: Type.Object({}),
		execute: async () => {
			await run();
			return { content: [{ type: "text", text: "done" }], details: {} };
		},
	};
}

const makeTools = () => [tool("old_tool"), tool("new_tool")];

/** A pause point: `pause` signals `started` and blocks until `release` resolves. */
function gate() {
	const started = Promise.withResolvers<void>();
	const release = Promise.withResolvers<void>();
	return {
		started,
		release,
		pause: async () => {
			started.resolve();
			await release.promise;
		},
	};
}

const queued = (text: string) => ({ content: [{ type: "text" as const, text }] });
const userOrCustom = (messages: AgentMessage[]) =>
	messages.filter(message => message.role === "user" || message.role === "custom");
const customOf = (messages: AgentMessage[], type: string) =>
	messages.filter(message => message.role === "custom" && message.customType === type);

/**
 * Whether `promise` settles within `turns` macrotask turns. Every session here is in memory, so work that waits on
 * nothing the test holds settles within them; work that waits on a held handler does not settle at all.
 */
async function settlesWithin(promise: Promise<unknown>, turns = 200): Promise<boolean> {
	let settled = false;
	void promise.then(
		() => {
			settled = true;
		},
		() => {
			settled = true;
		},
	);
	for (let turn = 0; turn < turns && !settled; turn++) await setImmediate();
	return settled;
}

describe("queued user delivery policy", () => {
	let session: AgentSession;
	const tempDirs: TempDir[] = [];

	afterEach(async () => {
		setSystemTime();
		await session?.dispose();
		for (const dir of tempDirs.splice(0)) dir.removeSync();
		vi.restoreAllMocks();
	});

	function setup(
		responses: MockResponseSource = Array.from({ length: 8 }, () => ({ content: ["done"] })),
		rebuildSystemPrompt?: AgentSessionConfig["rebuildSystemPrompt"],
		options: { settings?: Settings; tools?: AgentTool[]; policy?: boolean; companions?: boolean } = {},
	) {
		const mock = createMockModel({ responses });
		const requests: Context[] = [];
		const events: BeforeAgentStartEvent[] = [];
		const delivered: AgentMessage[] = [];
		const manager = SessionManager.inMemory();
<<<<<<< HEAD
		// Only credential and model lookups are needed; requests use the local scripted provider.
		const registry = { getApiKey: async () => "test-key", find: () => undefined } as unknown as ModelRegistry;
||||||| 571236a1085b
		// Only credential lookup is needed; requests use the local scripted provider.
		const registry = { getApiKey: async () => "test-key" } as unknown as ModelRegistry;
=======
		// Only credential lookup is needed, a model list for a manual compaction to read, and the lookup and
		// cooldown reads of each run's route choice; requests use the local scripted provider.
		const registry = {
			getApiKey: async () => "test-key",
			getAvailable: () => [],
			find: () => undefined,
			selectorSuppression: () => undefined,
		} as unknown as ModelRegistry;
>>>>>>> 899836acd5f0
		let beforePrepare: (() => Promise<void>) | undefined;
		const extensions = [
			extension("policy", async event => {
				events.push(structuredClone(event));
				await beforePrepare?.();
				if (options.policy === false) return undefined;
				const mode = manager
					.getBranch()
					.findLast(entry => entry.type === "custom" && entry.customType === "policy-mode");
				const data = mode?.type === "custom" ? mode.data : undefined;
				const enabled = !data || typeof data !== "object" || !("enabled" in data) || data.enabled !== false;
				return {
					systemPrompt: enabled ? [...event.systemPrompt, `policy:${event.prompt}`] : event.systemPrompt,
					message:
						options.companions === false
							? undefined
							: { customType: "prepared-context", content: `context:${event.prompt}`, display: false },
				};
			}),
			extension("independent", async event =>
				options.policy === false ? undefined : { systemPrompt: [...event.systemPrompt, "independent policy"] },
			),
		];
		const runner = new ExtensionRunner(extensions, new ExtensionRuntime(), manager.getCwd(), manager, registry);
		const model = buildModel({
			id: "mock",
			name: "mock",
			api: "openai-completions",
			provider: "openai",
			baseUrl: "https://example.invalid",
			reasoning: false,
			input: ["text", "image"],
			cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
			contextWindow: 8192,
			maxTokens: 2048,
		});
		const agent = new Agent({
			initialState: { model, systemPrompt: BASE, tools: options.tools ?? [], messages: [] },
			getApiKey: () => "test-key",
			convertToLlm,
			streamFn: (model, context, options) => {
				requests.push({
					systemPrompt: [...(context.systemPrompt ?? [])],
					messages: structuredClone(context.messages),
					tools: context.tools ? [...context.tools] : undefined,
				});
				return mock.stream(model, context, options);
			},
		});
		session = new AgentSession({
			agent,
			sessionManager: manager,
			modelRegistry: registry,
			extensionRunner: runner,
			settings: options.settings ?? Settings.isolated({ "compaction.enabled": false, "todo.enabled": false }),
			toolRegistry: new Map(options.tools?.map(tool => [tool.name, tool])),
			builtInToolNames: options.tools?.map(tool => tool.name),
			rebuildSystemPrompt,
		});
		session.subscribe(event => {
			if (event.type === "message_end") delivered.push(event.message);
		});
		/** Joined system prompt of the request at `index` (negative counts from the end). */
		const prompt = (index: number) => requests.at(index)?.systemPrompt?.join("\n") ?? "";
		return {
			agent,
			requests,
			events,
			delivered,
			manager,
			extensions,
			prompt,
			/** Asserts the request at `index` carries `present` and not `absent`. */
			expectPrompt: (index: number, present: string, absent: string | RegExp) => {
				expect(prompt(index)).toContain(present);
				expect(prompt(index)).not.toMatch(absent);
			},
			toolsAt: (index: number) => requests.at(index)?.tools?.map(tool => tool.name),
			pausePreparation: (fn?: () => Promise<void>) => {
				beforePrepare = fn;
			},
			/** Holds preparation at the policy hook, runs `stop` there, then releases it. */
			interrupt: async (start: () => Promise<unknown>, stop: () => Promise<unknown> = () => session.abort()) => {
				const held = gate();
				beforePrepare = held.pause;
				const run = start();
				await held.started.promise;
				const stopped = stop();
				held.release.resolve();
				await Promise.all([run, stopped]);
				beforePrepare = undefined;
			},
		};
	}

	/** Real memory backend whose recall returns `recall(attempt, query)`; attempts count from 1. */
	async function setupMemory(
		backendId: "mnemopi" | "hindsight",
		recall: (attempt: number, query: string) => Promise<string | undefined> | string | undefined,
		policy = false,
		overrides: Record<string, unknown> = {},
	) {
		const dir = TempDir.createSync("pi-queued-memory-");
		tempDirs.push(dir);
		const settings = Settings.isolated({
			"compaction.enabled": false,
			"todo.enabled": false,
			"tools.commands": false,
			"memory.backend": backendId,
			"mnemopi.dbPath": dir.join("memory.db"),
			"mnemopi.scoping": "global",
			"mnemopi.noEmbeddings": true,
			"mnemopi.llmMode": "none",
			"mnemopi.autoRetain": false,
			"mnemopi.autoRecall": true,
			"hindsight.apiUrl": "http://unused.invalid",
			"hindsight.autoRetain": false,
			"hindsight.autoRecall": true,
			"hindsight.mentalModelsEnabled": false,
			...overrides,
		});
		const backend = await memoryBackend.resolveMemoryBackend(settings);
		let recalls = 0;
		const nextRecall = (query: string) => recall(++recalls, query);
		const fixture = setup(
			undefined,
			async toolNames => ({
				systemPrompt: [
					...BASE,
					`tools:${toolNames.join(",")}`,
					// Production omits a recall the conversation carries hidden (`recallDelivered`, sdk.ts).
					memoryBackend.renderMemoryInstructions(
						await backend.buildDeveloperInstructions(dir.path(), dir.path(), settings, session),
						{ toolRefs: {}, recallDelivered: session.memoryRecall?.hidden === true },
					) ?? "",
				],
			}),
			{ settings, tools: makeTools(), policy },
		);
		if (backendId === "mnemopi") {
			await Promise.all([loadMnemopi(), loadMnemopiCore()]);
			const state = new MnemopiSessionState({
				sessionId: session.sessionId,
				session,
				config: loadMnemopiConfig(settings, dir.path()),
			});
			setMnemopiSessionState(session, state);
			state.attachSessionListeners();
			vi.spyOn(state.memory, "recallEnhanced").mockImplementation(async query => {
				const content = await nextRecall(query);
				return content ? [{ id: "recalled", content, source: null, timestamp: null, score: 1 }] : [];
			});
		} else {
			const client = new HindsightApi({ baseUrl: "http://unused.invalid" });
			session.setHindsightSessionState(
				new HindsightSessionState({
					sessionId: session.sessionId,
					session,
					config: loadHindsightConfig(settings),
					client,
					bankId: "test-bank",
					banksSet: new Set(["test-bank"]),
				}),
			);
			vi.spyOn(client, "recall").mockImplementation(async (_bank, query) => {
				const text = await nextRecall(query);
				return { results: text ? [{ id: "recalled", text }] : [] };
			});
		}
		await session.setActiveToolsByName(["old_tool"]);
		return { ...fixture, recalls: () => recalls };
	}

	it.each(["hindsight", "mnemopi"] as const)(
		"commits real %s recall during ordinary setup for a tagged opener",
		async backendId => {
			const task = "tagged task starting its own run";
			const recallText = "opening-task-memory";
			const queries: string[] = [];
			const { agent, events, manager, requests } = await setupMemory(
				backendId,
				async (_attempt, query) => {
					queries.push(query);
					return recallText;
				},
				true,
			);
			const reached = Promise.withResolvers<void>();
			const release = Promise.withResolvers<void>();
			const maintenance = vi
				.spyOn(SessionMaintenance.prototype, "runPrePromptCompactionIfNeeded")
				.mockImplementationOnce(() => {
					reached.resolve();
					return release.promise;
				});
			const sending = sendSessionUserInput(session, task, { tag: "opening-tag" });
			try {
				await reached.promise;
				expect(queries).toHaveLength(1);
				expect(queries[0]).toContain(task);
				expect(events[0]?.systemPrompt.join("\n")).toContain(recallText);
				expect(agent.state.systemPrompt.join("\n")).toContain(recallText);
				const recall = manager
					.getEntries()
					.filter(entry => entry.type === "custom" && entry.customType === MEMORY_RECALL_ENTRY_TYPE);
				expect(recall).toHaveLength(1);
				expect(JSON.stringify(recall)).toContain(recallText);
				expect(session.withdrawQueued(["opening-tag"])).toEqual({ withdrawn: [], taken: ["opening-tag"] });
				expect(session.withdrawQueued(["opening-tag"], { forInterrupt: true })).toEqual({
					withdrawn: [],
					taken: ["opening-tag"],
				});
				expect(requests).toEqual([]);
				release.resolve();
				expect(await sending).toEqual({ handled: "prompt" });
				expect(requests).toHaveLength(1);
				expect(requests[0]?.systemPrompt?.join("\n").match(/opening-task-memory/g)).toHaveLength(1);
			} finally {
				release.resolve();
				await sending;
				maintenance.mockRestore();
			}
		},
	);

	it("does not publish mixed queued recall or stamp its preview during a late tagged abort", async () => {
		const tagged = "remove only this queued input";
		const survivor = "keep this queued input";
		const queries: string[] = [];
		const { agent, manager, requests } = await setupMemory(
			"hindsight",
			async (_attempt, query) => {
				queries.push(query);
				return query.includes(tagged) ? "rejected-mixed-memory" : "surviving-input-memory";
			},
			true,
		);
		manager.appendSessionInit({ systemPrompt: agent.state.systemPrompt, task: "seeded task", tools: ["old_tool"] });
		const journalBefore = JSON.stringify(manager.getEntries());
		agent.setFollowUpMode("all");
		agent.followUp({ role: "user", content: tagged, tag: "withdraw-mixed", timestamp: 1 });
		agent.followUp({ role: "user", content: survivor, timestamp: 2 });
		const previews: Context[] = [];
		const removeGate = agent.addBeforeModelCall(context => {
			previews.push(context);
		});
		const credentialStarted = Promise.withResolvers<AbortSignal | undefined>();
		const credential = Promise.withResolvers<string>();
		agent.getApiKey =
			() =>
			({ signal }) => {
				credentialStarted.resolve(signal);
				return credential.promise;
			};
		const run = agent.continue();
		try {
			const signal = await credentialStarted.promise;
			expect(queries).toHaveLength(1);
			expect(queries[0]).toContain(tagged);
			expect(queries[0]).toContain(survivor);
			expect(previews[0]?.systemPrompt?.join("\n")).toContain("rejected-mixed-memory");
			expect(previews[0]?.systemPrompt?.join("\n")).toContain(`policy:${tagged}\n\n${survivor}`);
			expect(JSON.stringify(previews[0]?.messages)).toContain(`context:${tagged}\\n\\n${survivor}`);
			expect(JSON.stringify(manager.getEntries())).toEqual(journalBefore);

			const result = session.withdrawQueued(["withdraw-mixed"], { forInterrupt: true });
			const abort = session.abort({ reason: USER_INTERRUPT_LABEL });
			expect(signal?.aborted).toBe(true);
			credential.resolve("test-key");
			await abort;
			await run;
			expect(result.withdrawn.map(record => [record.tag, record.state])).toEqual([["withdraw-mixed", "dequeued"]]);
			expect(requests).toEqual([]);
			expect(JSON.stringify(manager.getEntries())).toEqual(journalBefore);
			expect(agent.peekFollowUpQueue().map(message => "content" in message && message.content)).toEqual([survivor]);

			agent.getApiKey = () => "test-key";
			await agent.continue();
			await session.waitForIdle();
			expect(queries).toHaveLength(2);
			expect(queries[1]).toContain(survivor);
			expect(queries[1]).not.toContain(tagged);
			expect(requests).toHaveLength(1);
			expect(requests[0]?.systemPrompt?.join("\n")).toContain(`policy:${survivor}`);
			expect(requests[0]?.systemPrompt?.join("\n").match(/surviving-input-memory/g)).toHaveLength(1);
			expect(JSON.stringify(requests[0]?.messages)).toContain(`context:${survivor}`);
			const journal = manager.getEntries();
			expect(journal.filter(entry => entry.type === "message" && entry.message.role === "user")).toHaveLength(1);
			const inits = journal.filter(entry => entry.type === "session_init");
			expect(inits).toHaveLength(2);
			expect(JSON.stringify(inits[1]?.systemPrompt)).toContain("surviving-input-memory");
			expect(JSON.stringify(inits[1]?.systemPrompt)).not.toContain(`policy:${survivor}`);
			expect(JSON.stringify([requests, journal])).not.toContain(tagged);
			expect(JSON.stringify([requests, journal])).not.toContain("rejected-mixed-memory");
		} finally {
			credential.resolve("test-key");
			removeGate();
			await run;
		}
	});

	it("records a complete tagged recall and companions on a deliberate model gate stop without stamping a call", async () => {
		const { agent, manager, requests } = await setupMemory("hindsight", async () => "record-only-memory", true);
		manager.appendSessionInit({ systemPrompt: agent.state.systemPrompt, task: "seeded task", tools: ["old_tool"] });
		const stop = agent.addBeforeModelCall(() => ({ stop: true }));
		try {
			await sendSessionUserInput(session, "record without sending", { tag: "record-only" });
			await session.waitForIdle();
		} finally {
			stop();
		}
		expect(requests).toEqual([]);
		const journal = manager.getEntries();
		expect(journal.some(entry => entry.type === "session_init")).toBe(true);
		expect(
			journal.filter(entry => entry.type === "custom" && entry.customType === MEMORY_RECALL_ENTRY_TYPE),
		).toHaveLength(1);
		expect(JSON.stringify(journal)).toContain("record-only-memory");
		expect(JSON.stringify(journal)).toContain("context:record without sending");
	});

	it.each(["direct", "opening follow-up"] as const)(
		"uses the later untagged steer's policy after a tagged %s",
		async origin => {
			const { agent, manager, requests, pausePreparation } = setup();
			const entered = Promise.withResolvers<void>();
			const release = Promise.withResolvers<void>();
			pausePreparation(async () => {
				entered.resolve();
				await release.promise;
			});
			if (origin === "opening follow-up") {
				agent.followUp({ role: "user", content: "first task", tag: "first-task", timestamp: 1 });
			}
			const run =
				origin === "direct" ? sendSessionUserInput(session, "first task", { tag: "first-task" }) : agent.continue();
			try {
				await entered.promise;
				agent.steer({ role: "user", content: "later steer", timestamp: 2 });
			} finally {
				release.resolve();
				await run;
			}
			await session.waitForIdle();
			expect(requests).toHaveLength(1);
			expect(requests[0].systemPrompt).toContain("policy:later steer");
			expect(requests[0].systemPrompt).not.toContain("policy:first task");
			const wire = JSON.stringify(requests[0].messages);
			expect(wire).toContain("context:first task");
			expect(wire).toContain("context:later steer");
			const users = manager
				.getEntries()
				.flatMap(entry =>
					entry.type === "message" && entry.message.role === "user" ? [JSON.stringify(entry.message.content)] : [],
				);
			expect(users).toEqual([expect.stringContaining("first task"), expect.stringContaining("later steer")]);
			expect(wire.indexOf("first task")).toBeLessThan(wire.indexOf("later steer"));
			expect(wire.indexOf("context:first task")).toBeLessThan(wire.indexOf("later steer"));
			expect(preparedContexts(manager)).toEqual(["context:first task", "context:later steer"]);
		},
	);

	it("records both prepared batches and one recall when context sync throws", async () => {
		const { agent, manager, requests, pausePreparation } = await setupMemory(
			"hindsight",
			async (_attempt, query) => (query.includes("opening task") ? "opening-memory" : "steer-memory"),
			true,
		);
		const entered = Promise.withResolvers<void>();
		const release = Promise.withResolvers<void>();
		pausePreparation(async () => {
			entered.resolve();
			await release.promise;
		});
		manager.appendSessionInit({ systemPrompt: agent.state.systemPrompt, task: "seed task", tools: ["old_tool"] });
		agent.followUp({ role: "user", content: "opening task", tag: "opening-tag", timestamp: 1 });
		const remove = agent.addBeforeModelCallHook(() => {
			throw new Error("context sync failed before the request");
		});
		const run = agent.continue();
		try {
			await entered.promise;
			agent.steer({ role: "user", content: "later task", tag: "later-tag", timestamp: 2 });
		} finally {
			release.resolve();
			await run;
			remove();
		}
		await session.waitForIdle();
		expect(agent.state.error).toBe("context sync failed before the request");
		expect(requests).toEqual([]);
		const entries = manager.getEntries();
		expect(entries.filter(entry => entry.type === "session_init")).toHaveLength(1);
		const recall = entries.filter(entry => entry.type === "custom" && entry.customType === MEMORY_RECALL_ENTRY_TYPE);
		expect(recall).toHaveLength(1);
		expect(JSON.stringify(recall)).toContain("opening-memory");
		expect(entries.filter(entry => entry.type === "message" && entry.message.role === "user")).toHaveLength(2);
		expect(preparedContexts(manager)).toEqual(["context:opening task", "context:later task"]);
	});

	it("records the claimed direct input's recall and companion on an ordinary abort", async () => {
		const { agent, manager, requests } = await setupMemory("hindsight", async () => "retained-direct-memory", true);
		manager.appendSessionInit({ systemPrompt: agent.state.systemPrompt, task: "seed task", tools: ["old_tool"] });
		const entered = Promise.withResolvers<void>();
		const release = Promise.withResolvers<string>();
		agent.getApiKey = () => () => {
			entered.resolve();
			return release.promise;
		};
		const run = sendSessionUserInput(session, "retained direct task", { tag: "retained-direct" });
		try {
			await entered.promise;
			expect(JSON.stringify(manager.getEntries())).toContain("retained-direct-memory");
			expect(session.withdrawQueued(["retained-direct"], { forInterrupt: true })).toEqual({
				withdrawn: [],
				taken: ["retained-direct"],
			});
			const abort = session.abort();
			release.resolve("test-key");
			await abort;
		} finally {
			release.resolve("test-key");
			await run;
		}
		expect(requests).toEqual([]);
		const entries = manager.getEntries();
		expect(entries.filter(entry => entry.type === "message" && entry.message.role === "user")).toHaveLength(1);
		const recall = entries.filter(entry => entry.type === "custom" && entry.customType === MEMORY_RECALL_ENTRY_TYPE);
		expect(recall).toHaveLength(1);
		expect(JSON.stringify(recall)).toContain("retained-direct-memory");
		expect(preparedContexts(manager)).toEqual(["context:retained direct task"]);
	});

	it.each(["dispatch", "gate stop"] as const)(
		"rebuilds a queued preview after real background Mnemopi recall wins before %s",
		async outcome => {
			const task = "tagged owner task";
			const background = Promise.withResolvers<string>();
			const published = Promise.withResolvers<void>();
			const { agent, manager, requests, events } = await setupMemory(
				"mnemopi",
				async (_attempt, query) => (query.includes(task) ? "discarded-candidate-memory" : background.promise),
				true,
			);
			const state = getMnemopiSessionState(session)!;
			const maybeRecall = state.maybeRecallOnAgentStart.bind(state);
			vi.spyOn(state, "maybeRecallOnAgentStart").mockImplementation(async () => {
				try {
					await maybeRecall();
				} finally {
					published.resolve();
				}
			});
			const oldUser: AgentMessage = { role: "user", content: "prior recorded task", timestamp: 1 };
			const oldReply = createAssistantMessage("prior recorded reply");
			manager.appendMessage(oldUser);
			manager.appendMessage(oldReply);
			agent.replaceMessages([oldUser, oldReply]);
			manager.appendSessionInit({ systemPrompt: agent.state.systemPrompt, task: "seed task", tools: ["old_tool"] });
			const entered = Promise.withResolvers<void>();
			const release = Promise.withResolvers<void>();
			const gates: Context[] = [];
			const remove = agent.addBeforeModelCall(async context => {
				gates.push(context);
				if (outcome === "gate stop") {
					entered.resolve();
					await release.promise;
					return { stop: true };
				}
			});
			if (outcome === "dispatch") {
				agent.getApiKey = () => async () => {
					entered.resolve();
					await release.promise;
					return "test-key";
				};
			}
			agent.followUp({ role: "user", content: task, tag: "background-owner", timestamp: 2 });
			const run = agent.continue();
			try {
				await entered.promise;
				expect(gates[0]?.systemPrompt?.join("\n")).toContain("discarded-candidate-memory");
				background.resolve("winning-background-memory");
				await published.promise;
			} finally {
				background.resolve("winning-background-memory");
				release.resolve();
				await run;
				remove();
			}
			await session.waitForIdle();
			const entries = manager.getEntries();
			const recall = entries.filter(
				entry => entry.type === "custom" && entry.customType === MEMORY_RECALL_ENTRY_TYPE,
			);
			expect(recall).toHaveLength(1);
			expect(JSON.stringify(recall)).toContain("winning-background-memory");
			expect(JSON.stringify(entries)).not.toContain("discarded-candidate-memory");
			expect(events.filter(event => event.prompt === task).map(event => event.systemPrompt.join("\n"))).toEqual([
				expect.stringContaining("discarded-candidate-memory"),
				expect.stringContaining("winning-background-memory"),
			]);
			expect(preparedContexts(manager)).toEqual([`context:${task}`]);
			if (outcome === "dispatch") {
				expect(gates).toHaveLength(2);
				expect(requests).toHaveLength(1);
				expect(requests[0].systemPrompt?.join("\n")).toContain("winning-background-memory");
				expect(JSON.stringify(requests[0].messages).match(new RegExp(`context:${task}`, "g"))).toHaveLength(1);
			} else {
				expect(gates).toHaveLength(1);
				expect(requests).toEqual([]);
				expect(entries.filter(entry => entry.type === "session_init")).toHaveLength(1);
			}
		},
	);

	it("rebuilds the same queued owner after the base changes during credentials", async () => {
		let base = "old base draft";
		const { agent, manager, requests, events } = setup(undefined, async () => ({ systemPrompt: [base] }));
		const entered = Promise.withResolvers<void>();
		const release = Promise.withResolvers<string>();
		const task = "keep the existing owner";
		await session.refreshBaseSystemPrompt();
		manager.appendSessionInit({ systemPrompt: [base], task: "seed task", tools: [] });
		const gate = vi.fn();
		const remove = agent.addBeforeModelCall(gate);
		agent.getApiKey = () => () => {
			entered.resolve();
			return release.promise;
		};
		agent.followUp({ role: "user", content: task, tag: "base-refresh", timestamp: 1 });
		const run = agent.continue();
		try {
			await entered.promise;
			base = "new base draft";
			await session.refreshBaseSystemPrompt();
			expect(requests).toEqual([]);
		} finally {
			release.resolve("test-key");
			await run;
			remove();
		}
		await session.waitForIdle();
		expect(gate).toHaveBeenCalledTimes(2);
		expect(requests).toHaveLength(1);
		expect(requests[0].systemPrompt).toContain("new base draft");
		expect(requests[0].systemPrompt).not.toContain("old base draft");
		expect(events.filter(event => event.prompt === task).map(event => event.systemPrompt)).toEqual([
			["old base draft"],
			["new base draft"],
		]);
		expect(preparedContexts(manager)).toEqual([`context:${task}`]);
		expect(manager.getEntries().findLast(entry => entry.type === "session_init")).toMatchObject({
			systemPrompt: ["new base draft"],
		});
	});

	it("stamps the staged draft's tools rather than a roster changed while credentials wait", async () => {
		const tools: AgentTool[] = ["draft_tool", "later_tool"].map(name => ({
			name,
			label: name,
			description: name,
			parameters: Type.Object({}),
			execute: async () => ({ content: [{ type: "text", text: "done" }], details: {} }),
		}));
		const { agent, manager, requests } = setup(undefined, undefined, { tools });
		agent.setTools([tools[0]]);
		const draftDigest = agent.declaredToolsFingerprint(agent.state.model);
		const entered = Promise.withResolvers<void>();
		const release = Promise.withResolvers<string>();
		agent.getApiKey = () => () => {
			entered.resolve();
			return release.promise;
		};
		agent.followUp({ role: "user", content: "capture tools", tag: "capture-tools", timestamp: 1 });
		const run = agent.continue();
		try {
			await entered.promise;
			agent.setTools([tools[1]]);
			expect(agent.declaredToolsFingerprint(agent.state.model)).not.toBe(draftDigest);
		} finally {
			release.resolve("test-key");
			await run;
		}
		await session.waitForIdle();
		expect(requests).toHaveLength(1);
		expect(requests[0].tools?.map(tool => tool.name)).toEqual(["draft_tool"]);
		expect(
			manager
				.getEntries()
				.map(toolsDigestOfEntry)
				.filter(digest => digest !== null),
		).toEqual([draftDigest]);
	});

	it("stamps the updated native base even when untagged credentials throw", async () => {
		const { agent, manager, requests } = setup(undefined, async () => ({ systemPrompt: ["current base"] }));
		manager.appendSessionInit({ systemPrompt: BASE, task: "seed task", tools: [] });
		await session.refreshBaseSystemPrompt();
		agent.getApiKey = () => () => {
			throw new Error("credential lookup failed");
		};
		agent.followUp({ role: "user", content: "ordinary input", timestamp: 1 });
		await agent.continue();
		await session.waitForIdle();
		expect(agent.state.error).toBe("credential lookup failed");
		expect(requests).toEqual([]);
		expect(
			manager
				.getEntries()
				.filter(entry => entry.type === "session_init")
				.map(entry => entry.systemPrompt),
		).toEqual([BASE, ["current base"]]);
	});

	it("records accepted companions once when the staged session stamp throws", async () => {
		const { agent, manager, requests } = setup(undefined, async () => ({ systemPrompt: ["staged base"] }));
		manager.appendSessionInit({ systemPrompt: BASE, task: "seed task", tools: [] });
		await session.refreshBaseSystemPrompt();
		const stamp = vi.spyOn(manager, "appendSessionInit").mockImplementation(() => {
			throw new Error("session stamp failed");
		});
		agent.followUp({ role: "user", content: "stamped task", tag: "stamp-task", timestamp: 1 });
		await agent.continue();
		await session.waitForIdle();
		expect(stamp).toHaveBeenCalledTimes(1);
		expect(agent.state.error).toBe("session stamp failed");
		expect(requests).toEqual([]);
		const entries = manager.getEntries();
		expect(entries.filter(entry => entry.type === "message" && entry.message.role === "user")).toHaveLength(1);
		expect(preparedContexts(manager)).toEqual(["context:stamped task"]);
	});

	it("applies a tagged live steer policy when the accepted input is recorded by the next request", async () => {
		const { agent, delivered, requests } = setup(undefined, undefined, { companions: false });
		const opened = Promise.withResolvers<void>();
		const response = new AbortController();
		const stream = agent.streamFn;
		agent.streamFn = async (model, context, options) => {
			if (requests.length === 0) {
				const live = options?.liveSteering;
				if (!live) throw new Error("Live steering was not offered");
				opened.resolve();
				await live.wait(response.signal);
				const claim = await live.claim(response.signal);
				if (!claim) throw new Error("The provider could not take the tagged steer");
				claim.accept();
				// The polling signal is scoped to this response, not the accepted batch's next request.
				response.abort();
			}
			return stream(model, context, options);
		};
		const previousDialect = Bun.env.PI_DIALECT;
		delete Bun.env.PI_DIALECT;
		const run = session.prompt("running");
		try {
			await Promise.race([
				opened.promise,
				run.then(() => {
					throw new Error("The run ended before opening the live steering channel");
				}),
			]);
			await sendSessionUserInput(session, "tagged live steer", { tag: "live-steer" });
			await run;
		} finally {
			response.abort();
			try {
				await run;
			} finally {
				if (previousDialect === undefined) delete Bun.env.PI_DIALECT;
				else Bun.env.PI_DIALECT = previousDialect;
			}
		}
		await session.waitForIdle();
		expect(requests.map(request => request.systemPrompt)).toEqual([
			[...BASE, "policy:running", "independent policy"],
			[...BASE, "policy:tagged live steer", "independent policy"],
		]);
		expect(delivered.filter(message => message.role === "user" && message.tag === "live-steer")).toMatchObject([
			{ liveSteered: true },
		]);
		expect(JSON.stringify(requests[1]?.messages)).toContain("tagged live steer");
	});

	it.each(BACKENDS.flatMap(backend => [[backend, "recall-"] as const, [backend, ""] as const]))(
		"retries cancelled real %s recall %p and commits it once across later turns",
		async (backendId, recalled) => {
			// An empty successful recall must likewise be consumed only when delivery commits.
			const fx = await setupMemory(backendId, attempt => (recalled ? `${recalled}${attempt}` : undefined));
			await fx.interrupt(() => session.steer("remember the project"));
			expect(fx.requests).toEqual([]);
			expect(session.systemPrompt.join("\n")).not.toContain("recall-1");

			await session.prompt("resume");
			await session.waitForIdle();
			expect(fx.recalls()).toBe(2);
			expect(fx.prompt(0)).not.toContain("recall-1");
			if (recalled) expect(fx.prompt(0)).toContain("recall-2");
			for (const next of ["continue", "after canonical rebuild"]) {
				if (next !== "continue") await session.proposeHeadRefresh();
				await session.prompt(next);
				expect(fx.recalls()).toBe(2);
				if (recalled) expect(fx.prompt(-1).match(/recall-2/g)).toHaveLength(1);
			}
		},
	);

	it("retries failed real mnemopi recall on the next committed turn", async () => {
		const fx = await setupMemory("mnemopi", attempt => {
			if (attempt === 1) throw new Error("recall unavailable");
			return "recovered recall";
		});
		await session.prompt("lookup unavailable");
		expect(fx.prompt(0)).not.toContain("recovered recall");
		await session.prompt("lookup recovered");
		expect(fx.prompt(1)).toContain("recovered recall");
		await session.prompt("already recalled");
		expect(fx.recalls()).toBe(2);
	});

	it("does not retry failed real hindsight recall once its turn is delivered (#21424)", async () => {
		const fx = await setupMemory("hindsight", attempt => {
			if (attempt === 1) throw new Error("recall unavailable");
			return "recovered recall";
		});
		await session.prompt("lookup unavailable");
		await session.prompt("lookup recovered");
		// The first request went out without the recall; inserting it now would rewrite its cached prefix.
		expect(fx.prompt(1)).not.toContain("recovered recall");
		expect(fx.prompt(1)).toEqual(fx.prompt(0));
		expect(fx.recalls()).toBe(1);
	});

	it("recovers a real failed hindsight recall after its pause as hidden context without changing the cached system prompt", async () => {
		const failedAt = Date.now();
		setSystemTime(failedAt);
		const fx = await setupMemory("hindsight", attempt => {
			if (attempt === 1) throw new Error("recall unavailable");
			return "late recovered recall";
		});
		await session.prompt("first lookup fails");
		expect(fx.recalls()).toBe(1);
		const originalPrompt = fx.requests[0]?.systemPrompt;

		setSystemTime(failedAt + 61_000);
		await session.prompt("retry the lookup after the pause");
		expect(fx.recalls()).toBe(2);
		expect(fx.requests[1]?.systemPrompt).toEqual(originalPrompt);
		expect(JSON.stringify(fx.requests[1]?.messages).match(/late recovered recall/g)).toHaveLength(1);
		expect(JSON.stringify(originalPrompt)).not.toContain("late recovered recall");
		expect(
			fx.manager
				.getEntries()
				.filter(entry => entry.type === "custom" && entry.customType === MEMORY_RECALL_ENTRY_TYPE),
		).toHaveLength(1);

		await session.refreshBaseSystemPrompt();
		await session.prompt("keep using the recovered context");
		expect(fx.recalls()).toBe(2);
		expect(fx.requests[2]?.systemPrompt).toEqual(originalPrompt);
		expect(JSON.stringify(fx.requests[2]?.messages).match(/late recovered recall/g)).toHaveLength(1);
	});

	it("pauses compaction recall after a failed first-turn recall without rewriting the prompt", async () => {
		const fx = await setupMemory("hindsight", async attempt => {
			if (attempt === 1) throw new Error("recall unavailable");
			return "recovered recall";
		});
		const { requests } = fx;
		await session.prompt("lookup unavailable");
		await session.prompt("lookup skipped");
		await session.prompt("lookup skipped again");
		const state = session.getHindsightSessionState()!;
		const messages = [{ role: "user", content: "look up the project" }];
		expect(await state.recallForCompaction(messages)).toBeUndefined();
		expect(fx.recalls()).toBe(1);
		expect(requests).toHaveLength(3);
		for (const request of requests) expect(JSON.stringify(request)).not.toContain("recovered recall");

		setSystemTime(Date.now() + 60_000 + 1_000);
		expect(await state.recallForCompaction(messages)).toContain("recovered recall");
		expect(fx.recalls()).toBe(2);
		await session.prompt("lookup after the wait");
		expect(requests.at(-1)?.systemPrompt).toEqual(requests[0]?.systemPrompt);
	});

	it("does not rewrite hindsight prompts after a first turn delivered during a reset's pause", async () => {
		const failedAt = Date.now();
		setSystemTime(failedAt);
		const fx = await setupMemory("hindsight", attempt => {
			if (attempt === 1) throw new Error("recall unavailable");
			return "recovered recall";
		});
		await session.prompt("lookup unavailable");
		expect(await session.newSession()).toBe(true);

		await session.prompt("first prompt during the pause");
		expect(fx.recalls()).toBe(1);
		expect(fx.requests).toHaveLength(2);
		expect(fx.prompt(1)).not.toContain("recovered recall");
		const pausedPrompt = fx.requests[1].systemPrompt;

		setSystemTime(failedAt + 60_000 + 1_000);
		await session.prompt("ordinary prompt after the pause");
		expect(fx.recalls()).toBe(1);
		expect(fx.requests).toHaveLength(3);
		expect(fx.requests[2].systemPrompt).toEqual(pausedPrompt);
	});

	it("a replacement hindsight state recalls without inheriting the prior state's pause", async () => {
		const fx = await setupMemory("hindsight", attempt => {
			if (attempt === 1) throw new Error("recall unavailable");
			return "recovered recall";
		});
		await session.prompt("lookup unavailable");
		const state = session.getHindsightSessionState()!;
		session.setHindsightSessionState(
			new HindsightSessionState({
				sessionId: session.sessionId,
				session,
				config: state.config,
				client: state.client,
				bankId: state.bankId,
				banksSet: state.banksSet,
			}),
		);
		state.dispose();

		await session.prompt("first prompt in the replacement state");
		expect(fx.recalls()).toBe(2);
		expect(fx.requests).toHaveLength(2);
		expect(fx.prompt(1)).toContain("recovered recall");
		const recalledPrompt = fx.requests[1].systemPrompt;

		setSystemTime(Date.now() + 60_000 + 1_000);
		await session.prompt("ordinary prompt after the pause");
		expect(fx.recalls()).toBe(2);
		expect(fx.requests).toHaveLength(3);
		expect(fx.requests[2].systemPrompt).toEqual(recalledPrompt);
	});

	it("recalls after the pause when its first paused turn was cancelled before delivery", async () => {
		const failedAt = Date.now();
		setSystemTime(failedAt);
		const fx = await setupMemory("hindsight", attempt => {
			if (attempt === 1) throw new Error("recall unavailable");
			return "recovered recall";
		});
		const state = session.getHindsightSessionState()!;
		expect(await state.recallForCompaction([{ role: "user", content: "look up the project" }])).toBeUndefined();
		await fx.interrupt(() => session.steer("cancel paused first turn"));
		expect(fx.requests).toEqual([]);
		expect(fx.recalls()).toBe(1);

		setSystemTime(failedAt + 60_000 + 1_000);
		await session.prompt("deliver after the pause");
		await session.waitForIdle();
		expect(fx.recalls()).toBe(2);
		expect(fx.prompt(0)).toContain("recovered recall");
	});

	it.each(BACKENDS)("discards late real %s recall after the queue is replaced", async backendId => {
		const held = gate();
		const fx = await setupMemory(backendId, async attempt => {
			if (attempt > 1) return "current recall";
			await held.pause();
			return "discarded recall";
		});
		await session.steer("discarded task");
		await held.started.promise;
		fx.agent.replaceQueues([], []);
		held.release.resolve();
		await session.waitForIdle();
		expect(fx.requests).toEqual([]);
		await session.prompt("replacement task");
		expect(fx.recalls()).toBe(2);
		fx.expectPrompt(0, "current recall", "discarded recall");
	});

	it.each(BACKENDS)("does not carry pending real %s recall into a replacement session", async backendId => {
		const fx = await setupMemory(backendId, attempt => `session-recall-${attempt}`);
		await fx.interrupt(
			() => session.steer("old session task"),
			() => session.newSession(),
		);
		expect(fx.requests).toEqual([]);
		expect(fx.agent.peekSteeringQueue()).toEqual([]);
		await session.prompt("new session task");
		fx.expectPrompt(0, "session-recall-2", "session-recall-1");
	});

	it.each(BACKENDS.flatMap(backend => (["reset", "rekey"] as const).map(change => [backend, change] as const)))(
		"declines real %s delivery when its memory state is invalidated by %s in the hook",
		async (backendId, change) => {
			const fx = await setupMemory(backendId, attempt => `owned-recall-${attempt}`, true);
			const state = backendId === "mnemopi" ? getMnemopiSessionState(session) : session.getHindsightSessionState();
			if (!state) throw new Error("Real memory state was not installed");
			const basePrompt = session.systemPrompt;
			fx.pausePreparation(async () => {
				if (change === "reset") state.resetConversationTracking();
				else state.setSessionId("rekeyed-memory-session");
			});
			await session.steer("retain rejected delivery");
			await session.waitForIdle();
			expect(fx.requests).toEqual([]);
			expect(fx.delivered).toEqual([]);
			expect(session.systemPrompt).toEqual(basePrompt);
			expect(fx.agent.peekSteeringQueue()).toMatchObject([queued("retain rejected delivery")]);

			fx.pausePreparation();
			await session.prompt("resume valid delivery");
			await session.waitForIdle();
			expect(fx.recalls()).toBe(2);
			fx.expectPrompt(0, "owned-recall-2", "owned-recall-1");
		},
	);

	it("discards older real mnemopi background recall when a tool-tail user preparation takes ownership", async () => {
		const background = gate();
		const backgroundRecall = vi.spyOn(MnemopiSessionState.prototype, "maybeRecallOnAgentStart");
		const fx = await setupMemory("mnemopi", async attempt => {
			if (attempt === 1) await background.pause();
			return `overlap-recall-${attempt}`;
		});
		const previousUser: AgentMessage = { role: "user", ...queued("previous unfinished task"), timestamp: 1 };
		const toolTail = createAssistantMessage("");
		toolTail.content = [{ type: "toolCall", id: "unfinished", name: "old_tool", arguments: {} }];
		toolTail.stopReason = "toolUse";
		fx.manager.appendMessage(previousUser);
		fx.manager.appendMessage(toolTail);
		fx.agent.replaceMessages([previousUser, toolTail]);

		const removeDequeueGate = fx.agent.addBeforeQueuedMessageDequeueHook(() => background.started.promise);
		const policy = gate();
		fx.pausePreparation(policy.pause);
		await session.steer("new task supersedes background recall");
		await policy.started.promise;
		expect(fx.recalls()).toBe(2);
		background.release.resolve();
		// Settles once the older recall has been adopted or discarded.
		await backgroundRecall.mock.results[0]!.value;
		session.clearQueue({ forInterrupt: true });
		const abort = session.abort();
		policy.release.resolve();
		await abort;
		removeDequeueGate();
		expect(fx.requests).toEqual([]);
		fx.pausePreparation();
		await session.prompt("resume user delivery");
		await session.waitForIdle();
		expect(fx.recalls()).toBe(3);
		fx.expectPrompt(0, "overlap-recall-3", /overlap-recall-[12]/);
	});

	it.each([64, 512])("bounds real mnemopi staged recall at an injection limit of %s", async limit => {
		const fx = await setupMemory("mnemopi", () => `recall prefix ${"memory detail ".repeat(500)}recall overflow`);
		cfgMnemopiInjectionTokenLimit.set(session.settings, limit);
		await session.proposeHeadRefresh();
		await session.prompt("bounded first recall");
		// The fixture's base/tool blocks precede the backend-owned instruction blocks.
		const memoryPrompt = fx.requests[0].systemPrompt?.slice(BASE.length + 1).join("\n\n") ?? "";
		expect(memoryPrompt.length).toBeLessThanOrEqual(limit * 4);
		expect(memoryPrompt).not.toContain("recall overflow");
		expect(memoryPrompt.includes("recall prefix")).toBe(limit !== 64);

		cfgMnemopiInjectionTokenLimit.set(session.settings, 6000);
		await session.proposeHeadRefresh();
		await session.prompt("use the committed full recall");
		expect(fx.recalls()).toBe(1);
		expect(fx.prompt(1)).toContain("recall overflow");
	});

	it("prepares idle steer, follow-up and a synthetic batch starting its own run from saved policy", async () => {
		const { requests, manager, events, delivered } = setup();
		await session.steer("first queued task");
		await session.waitForIdle();
		manager.appendCustomEntry("policy-mode", { enabled: false });
		await session.steer("off steer");
		await session.waitForIdle();
		manager.appendCustomEntry("policy-mode", { enabled: true });
		await session.followUp("on follow-up");
		await session.waitForIdle();
		await session.followUp("internal continuation", undefined, { synthetic: true });
		await session.waitForIdle();
		const on = [...BASE, "policy:on follow-up", "independent policy"];
		expect(requests.map(request => request.systemPrompt)).toEqual([
			[...BASE, "policy:first queued task", "independent policy"],
			[...BASE, "independent policy"],
			on,
			[...BASE, "policy:", "independent policy"],
		]);
		expect(events.map(event => event.prompt)).toEqual(["first queued task", "off steer", "on follow-up", ""]);
		expect(events.map(event => event.reason)).toEqual(["prompt", "prompt", "prompt", "wake"]);
		expect(customOf(delivered, "prepared-context")).toMatchObject([
			{ content: "context:first queued task", attribution: "user" },
			{ content: "context:off steer" },
			{ content: "context:on follow-up" },
		]);
	});

	it("refreshes policy for live queued work without preparing tool-free iterations again", async () => {
		const held = gate();
		const { requests, manager, events } = setup([
			async () => {
				await held.pause();
				return { content: ["first response"] };
			},
			{ content: ["queued response"] },
		]);
		const prompt = session.prompt("running");
		await held.started.promise;
		manager.appendCustomEntry("policy-mode", { enabled: false });
		await session.steer("live steer");
		held.release.resolve();
		await prompt;
		await session.waitForIdle();
		expect(requests.map(request => request.systemPrompt)).toEqual([
			[...BASE, "policy:running", "independent policy"],
			[...BASE, "independent policy"],
		]);
		expect(events.map(event => event.prompt)).toEqual(["running", "live steer"]);
	});

	it("prepares all actual user bodies in a batch and preserves skill identity and companions", async () => {
		const { agent, requests, delivered, events } = setup();
		agent.setSteeringMode("all");
		const companion: AgentMessage = {
			role: "custom",
			customType: "workflow-notice",
			content: "hidden notice",
			display: false,
			attribution: "user",
			timestamp: 1,
		};
		const skill: AgentMessage = {
			role: "custom",
			customType: "skill-prompt",
			content: [{ type: "text", text: "expanded " }, { type: "text", text: "skill body" }, PNG],
			display: true,
			attribution: "user",
			details: { name: "review", args: "focus", __queueChipText: "/skill:review focus" },
			timestamp: 2,
		};
		agent.steer(companion);
		agent.steer(skill);
		await session.steer("second task");
		await session.waitForIdle();
		expect(events.map(event => event.prompt)).toEqual(["expanded skill body\n\nsecond task"]);
		expect(events[0].images).toEqual([PNG]);
		expect(requests[0].systemPrompt).toEqual([
			...BASE,
			"policy:expanded skill body\n\nsecond task",
			"independent policy",
		]);
		expect(customOf(delivered, "skill-prompt")).toEqual([skill]);
		expect(customOf(delivered, "workflow-notice")).toEqual([companion]);
	});

	it.each<[string, string[], boolean, string[]]>([
		["uses a changed", [...BASE, "updated tool policy"], false, [...BASE, "updated tool policy"]],
		["does not re-enter handlers for a no-op", [...BASE], true, [...BASE, "policy:first", "independent policy"]],
	])("%s base refreshed by a handler in the same request", async (_, rebuilt, policy, expected) => {
		const { requests, events, pausePreparation } = setup(undefined, async () => ({ systemPrompt: rebuilt }), {
			policy,
		});
		pausePreparation(() => session.proposeHeadRefresh());
		await session.steer("first");
		await session.waitForIdle();
		expect(events).toHaveLength(1);
		expect(requests.map(request => request.systemPrompt)).toEqual([expected]);
	});

	it.each(["ordinary", "queued"] as const)(
		"rederives %s overrides from current tools and publishes only the successful context and recall",
		async delivery => {
			const fx = await setupMemory("hindsight", attempt => `override-memory-${attempt}`, true);
			let attempts = 0;
			fx.extensions.push(
				extension("attempt-context", async () => ({
					message: { customType: "attempt-context", content: `attempt-context-${++attempts}`, display: false },
				})),
			);
			// Repeating the same tool selection on retry must converge, not invalidate it again.
			fx.pausePreparation(() => session.setActiveToolsByName(["new_tool"]));
			if (delivery === "ordinary") await session.prompt("first");
			else await session.steer("first");
			await session.waitForIdle();
			expect(fx.requests.map(request => request.tools?.map(tool => tool.name))).toEqual([["new_tool"]]);
			for (const part of ["policy:first", "independent policy"]) expect(fx.prompt(0)).toContain(part);
			fx.expectPrompt(0, "tools:new_tool", "tools:old_tool");
			expect(fx.prompt(0).match(/override-memory-2/g)).toHaveLength(1);
			expect(fx.prompt(0)).not.toContain("override-memory-1");
			const context = JSON.stringify(fx.requests[0].messages);
			expect(context.match(/attempt-context-2/g)).toHaveLength(1);
			expect(context).not.toContain("attempt-context-1");
			expect(context.match(/context:first/g)).toHaveLength(1);
			expect(fx.delivered.filter(message => message.role === "user")).toMatchObject([queued("first")]);

			await session.prompt("next turn");
			expect(fx.recalls()).toBe(2);
			fx.expectPrompt(1, "override-memory-2", "override-memory-1");
		},
	);

	it("preserves absolute overrides and their downstream chain after a source-base retry", async () => {
		const fx = await setupMemory("hindsight", () => "hidden memory", true);
		// An absolute policy can intentionally mention old/base text. Never infer a patch from it.
		const absolute = "tools:old_tool is a historical example; use only this absolute policy";
		fx.extensions.push(
			extension("absolute", async () => ({ systemPrompt: absolute })),
			extension("after-absolute", async event => ({ systemPrompt: [...event.systemPrompt, "absolute follower"] })),
		);
		fx.pausePreparation(() => session.setActiveToolsByName(["new_tool"]));
		await session.steer("absolute policy");
		await session.waitForIdle();
		expect(fx.toolsAt(0)).toEqual(["new_tool"]);
		expect(fx.requests[0].systemPrompt).toEqual([absolute, "absolute follower"]);
	});

	it("retries a base change during returned-image normalization before publishing the request", async () => {
		const fx = await setupMemory("hindsight", () => "image memory", true);
		fx.extensions.push(
			extension("image-context", async () => ({
				message: { customType: "image-context", content: [PNG], display: false },
			})),
		);
		const normalizeImages = SessionProviderBoundary.prototype.normalizeImagesForModel;
		let changed = false;
		vi.spyOn(SessionProviderBoundary.prototype, "normalizeImagesForModel").mockImplementation(async function (
			this: SessionProviderBoundary,
			images,
		) {
			const normalized = await normalizeImages.call(this, images);
			if (!changed) {
				changed = true;
				await session.setActiveToolsByName(["new_tool"]);
			}
			return normalized;
		});
		await session.steer("image policy");
		await session.waitForIdle();
		expect(fx.requests.map(request => request.tools?.map(tool => tool.name))).toEqual([["new_tool"]]);
		fx.expectPrompt(0, "tools:new_tool", "tools:old_tool");
		expect(fx.prompt(0)).toContain("policy:image policy");
		expect(JSON.stringify(fx.requests[0].messages).match(/"type":"image"/g)).toHaveLength(1);
	});

	it.each(["ordinary", "queued"] as const)(
		"bounds repeated %s source-base churn and retains the original without publishing staged work",
		async delivery => {
			const fx = await setupMemory("hindsight", attempt => `churn-memory-${attempt}`, true);
			const dropped: string[] = [];
			session.setPromptDropped(prompt => dropped.push(prompt.text));
			let attempts = 0;
			fx.pausePreparation(() => session.setActiveToolsByName([++attempts % 2 === 1 ? "new_tool" : "old_tool"]));
			if (delivery === "ordinary") {
				await expect(session.prompt("retain original")).rejects.toThrow("System prompt changed");
				expect(dropped).toEqual(["retain original"]);
			} else {
				// Use the real queue transaction without the session's idle scheduler swallowing its error.
				fx.agent.steer({ role: "user", ...queued("retain original"), timestamp: 1 });
				await expect(fx.agent.continue()).rejects.toThrow("System prompt changed");
				expect(fx.agent.peekSteeringQueue()).toMatchObject([queued("retain original")]);
			}
			expect(fx.events).toHaveLength(3);
			expect(fx.requests).toEqual([]);
			expect(userOrCustom(fx.delivered)).toEqual([]);
			expect(session.systemPrompt.join("\n")).not.toMatch(/churn-memory-|policy:retain original/);

			fx.pausePreparation();
			await session.prompt("resumed original");
			await session.waitForIdle();
			fx.expectPrompt(0, "churn-memory-4", /churn-memory-[123]/);
		},
	);

	it("pauses automatic draining after live queued policy exhaustion until an explicit retry", async () => {
		const held = gate();
		const { agent, requests, delivered, extensions } = setup(
			[
				{ content: ["existing turn"] },
				async () => {
					await held.pause();
					return { content: ["running turn"] };
				},
				{ content: ["queued response"] },
				{ content: ["explicit resume response"] },
			],
			async toolNames => ({ systemPrompt: [...BASE, `tools:${toolNames.join(",")}`] }),
			{ tools: makeTools() },
		);
		await session.setActiveToolsByName(["old_tool"]);
		let attempts = 0;
		extensions.push(
			extension("churn", async event => {
				if (event.prompt === "retain original" && ++attempts <= 3) {
					// Stabilize after three changes so a broken scheduler retries once more, not forever.
					await session.setActiveToolsByName([attempts % 2 === 1 ? "new_tool" : "old_tool"]);
				}
			}),
		);
		await session.prompt("existing work");
		await session.steer("running work");
		await held.started.promise;
		await session.steer("retain original");
		held.release.resolve();
		await session.waitForIdle();

		const errors = () => delivered.filter(message => message.role === "assistant" && message.stopReason === "error");
		expect(attempts).toBe(3);
		expect(requests).toHaveLength(2);
		expect(agent.peekSteeringQueue()).toMatchObject([
			{ role: "user", ...queued("retain original"), attribution: "user" },
		]);
		const [error, ...extraErrors] = errors();
		expect(extraErrors).toEqual([]);
		expect(error?.role === "assistant" && error.errorMessage).toContain("System prompt changed");
		expect(customOf(delivered, "prepared-context")).toMatchObject([
			{ content: "context:existing work" },
			{ content: "context:running work" },
		]);

		await session.followUp("resume paused queue");
		await session.waitForIdle();
		expect(attempts).toBe(4);
		expect(requests).toHaveLength(4);
		expect(requests[2].tools?.map(tool => tool.name)).toEqual(["new_tool"]);
		expect(requests[2].systemPrompt).toContain("policy:retain original");
		expect(delivered.filter(message => message.role === "user")).toMatchObject(
			["existing work", "running work", "retain original", "resume paused queue"].map(queued),
		);
		expect(errors()).toHaveLength(1);
		expect(agent.hasQueuedMessages()).toBe(false);
	});

	it("lets cancellation during retry retain the queued original without consuming recall", async () => {
		const fx = await setupMemory("hindsight", attempt => `retry-memory-${attempt}`, true);
		const retry = gate();
		let attempts = 0;
		fx.pausePreparation(async () => {
			await session.setActiveToolsByName(["new_tool"]);
			if (++attempts === 2) await retry.pause();
		});
		await session.steer("cancel retry");
		await retry.started.promise;
		const abort = session.abort();
		retry.release.resolve();
		await abort;
		expect(fx.requests).toEqual([]);
		expect(userOrCustom(fx.delivered)).toEqual([]);
		expect(session.systemPrompt.join("\n")).not.toContain("retry-memory-");
		expect(fx.agent.peekSteeringQueue()).toMatchObject([queued("cancel retry")]);

		fx.pausePreparation();
		await session.prompt("resume cancelled retry");
		await session.waitForIdle();
		fx.expectPrompt(0, "retry-memory-3", /retry-memory-[12]/);
	});

	it("declines a source-base change after preparation without partially committing memory or context", async () => {
		const fx = await setupMemory("hindsight", attempt => `commit-memory-${attempt}`, true);
		const prepare = fx.agent.prepareQueuedMessages;
		if (!prepare) throw new Error("Session queue preparation was not installed");
		fx.agent.prepareQueuedMessages = async (messages, signal, queue) => {
			const preparation = await prepare(messages, signal, queue);
			await session.setActiveToolsByName(["new_tool"]);
			return preparation;
		};
		await session.steer("changed before commit");
		await session.waitForIdle();
		expect(fx.requests).toEqual([]);
		expect(userOrCustom(fx.delivered)).toEqual([]);
		expect(session.systemPrompt.join("\n")).not.toMatch(/commit-memory-|policy:changed before commit/);
		expect(fx.agent.peekSteeringQueue()).toMatchObject([queued("changed before commit")]);

		fx.agent.prepareQueuedMessages = prepare;
		await session.prompt("resume commit");
		await session.waitForIdle();
		expect(fx.toolsAt(0)).toEqual(["new_tool"]);
		fx.expectPrompt(0, "commit-memory-2", "commit-memory-1");
	});

	it.each(["memory lookup", "prompt rebuild", "extension hook", "extension hook after rebuild"] as const)(
		"does not apply late policy or context after abort during %s",
		async phase => {
			const held = gate();
			const { agent, requests, delivered, pausePreparation } = setup(
				undefined,
				phase === "prompt rebuild" || phase === "extension hook after rebuild"
					? async () => {
							if (phase === "prompt rebuild") await held.pause();
							return { systemPrompt: [...BASE, "rebuilt cancelled memory"] };
						}
					: undefined,
			);
			if (phase === "extension hook" || phase === "extension hook after rebuild") pausePreparation(held.pause);
			const backend: MemoryBackend = {
				id: "mnemopi",
				async start() {},
				async buildDeveloperInstructions() {
					return "";
				},
				async clear() {},
				async enqueue() {},
				async beforeAgentStartPrompt() {
					if (phase === "memory lookup") await held.pause();
					return { context: "memory from cancelled work", commit: () => true };
				},
			};
			vi.spyOn(memoryBackend, "resolveMemoryBackend").mockResolvedValue(backend);
			await session.steer("cancel memory preparation");
			await held.started.promise;
			const abort = session.abort();
			held.release.resolve();
			await abort;
			expect(requests).toEqual([]);
			expect(userOrCustom(delivered)).toEqual([]);
			expect(session.systemPrompt).toEqual(BASE);
			expect(agent.peekSteeringQueue()).toMatchObject([queued("cancel memory preparation")]);
		},
	);

	it("does not commit an ordinary prompt's stale policy after abort during preparation", async () => {
		const { requests, interrupt } = setup();
		await interrupt(() => session.prompt("cancel ordinary"));
		expect(requests).toEqual([]);
		expect(session.systemPrompt).toEqual(BASE);
	});

	it("prepares a steer after a running tool settles, not on subsequent tool iterations", async () => {
		const held = gate();
		const { agent, requests, events, delivered } = setup([
			{ content: [{ type: "toolCall", name: "work", arguments: {} }] },
			{ content: [{ type: "toolCall", name: "work", arguments: {} }] },
			{ content: ["finished"] },
		]);
		let calls = 0;
		agent.setTools([
			tool("work", async () => {
				if (calls++ === 0) await held.pause();
			}),
		]);
		const prompt = session.prompt("initial work");
		await held.started.promise;
		await session.steer("changed work");
		held.release.resolve();
		await prompt;
		await session.waitForIdle();
		expect(events.map(event => event.prompt)).toEqual(["initial work", "changed work"]);
		expect(requests.map(request => request.systemPrompt)).toEqual([
			[...BASE, "policy:initial work", "independent policy"],
			[...BASE, "policy:changed work", "independent policy"],
			[...BASE, "policy:changed work", "independent policy"],
		]);
		expect(customOf(delivered, "prepared-context")).toMatchObject([
			{ content: "context:initial work" },
			{ content: "context:changed work" },
		]);
	});

	/** Holds every model call after the first; `onFirstCall` runs inside the first call's hook. */
	function holdSecondModelCall(agent: Agent, onFirstCall: () => Promise<void> = async () => {}) {
		const held = gate();
		let calls = 0;
		const remove = agent.addBeforeModelCallHook(async () => {
			if (calls++ === 0) return onFirstCall();
			if (calls === 2) held.started.resolve();
			await held.release.promise;
		});
		return { ...held, remove };
	}

	it.each(["steering", "followUp"] as const)(
		"withdraws %s input already dequeued for the next model call when interrupted",
		async queue => {
			const { agent, delivered } = setup();
			const image: ImageContent = { type: "image", mimeType: "image/png", data: "AAAA" };
			const enqueue = (text: string) =>
				queue === "steering" ? session.steer(text, [image]) : session.followUp(text, [image]);
			// Queued during the first call, dequeued when it ends, held before the transcript records it.
			const held = holdSecondModelCall(agent, () => enqueue("dequeued input"));
			const ends: AgentMessage[][] = [];
			session.subscribe(event => {
				if (event.type === "agent_end") ends.push(event.messages);
			});
			const run = session.prompt("first task");
			await held.started.promise;
			expect([...agent.peekSteeringQueue(), ...agent.peekFollowUpQueue()]).toEqual([]);
			await enqueue("queued after");

			const restored = session.clearQueue({ forInterrupt: true });
			const abort = session.abort();
			held.release.resolve();
			await abort;
			await run;
			held.remove();

			// Neither the aborted turn, a requeue, nor the run's agent_end records it or its context.
			expect(ends).not.toEqual([]);
			expect(
				[...delivered, ...ends.flat()].filter(message =>
					/dequeued input|queued after/.test(JSON.stringify(message)),
				),
			).toEqual([]);
			// The input dequeued first is restored first.
			expect(restored).toEqual({
				steering: [],
				followUp: [],
				[queue]: [
					{ text: "dequeued input", images: [image], richText: ["dequeued input"] },
					{ text: "queued after", images: [image], richText: ["queued after"] },
				],
			});
			expect(agent.hasQueuedMessages()).toBe(false);
			expect(agent.peekUndeliveredQueuedMessages()).toEqual([]);
		},
	);

	it("withdraws dequeued steering and follow-up into their own queues when interrupted", async () => {
		const { agent, delivered } = setup();
		const held = holdSecondModelCall(agent);
		// Queued as the first response yields, so one yield-point drain dequeues both.
		agent.setOnBeforeYield(async () => {
			agent.setOnBeforeYield(undefined);
			await session.steer("dequeued steer");
			await session.followUp("dequeued follow-up");
		});
		const run = session.prompt("first task");
		await held.started.promise;
		expect([...agent.peekSteeringQueue(), ...agent.peekFollowUpQueue()]).toEqual([]);

		const restored = session.clearQueue({ forInterrupt: true });
		const abort = session.abort();
		held.release.resolve();
		await abort;
		await run;
		held.remove();

		expect(delivered.filter(message => JSON.stringify(message).includes("dequeued"))).toEqual([]);
		expect(restored).toEqual({
			steering: [{ text: "dequeued steer", images: undefined, richText: ["dequeued steer"] }],
			followUp: [{ text: "dequeued follow-up", images: undefined, richText: ["dequeued follow-up"] }],
		});
		expect(agent.hasQueuedMessages()).toBe(false);
	});

	it("leaves input dequeued for the next model call to the continuing run on a plain queue clear", async () => {
		const { agent, delivered } = setup();
		const held = holdSecondModelCall(agent, () => session.steer("dequeued input"));
		const run = session.prompt("first task");
		await held.started.promise;

		// Alt+Up only takes back what is still queued; the run keeps the batch it already took.
		expect(session.clearQueue()).toEqual({ steering: [], followUp: [] });
		held.release.resolve();
		await run;
		held.remove();

		expect(delivered.filter(message => message.role === "user")).toMatchObject(
			["first task", "dequeued input"].map(queued),
		);
	});

	it("does not add policy preparation to synthetic-only queue continuations", async () => {
		const started = Promise.withResolvers<void>();
		const release = Promise.withResolvers<void>();
		const { requests, events } = setup([
			async () => {
				started.resolve();
				await release.promise;
				return { content: ["first response"] };
			},
			{ content: ["continued"] },
		]);
		const prompt = session.prompt("user task");
		await started.promise;
		await session.followUp("internal continuation", undefined, { synthetic: true });
		release.resolve();
		await prompt;
		await session.waitForIdle();
		expect(events.map(event => event.prompt)).toEqual(["user task"]);
		expect(requests).toHaveLength(2);
		expect(requests[1].systemPrompt).toEqual(requests[0].systemPrompt);
	});

	it("prepares a run that agent messages start with the handlers' current answer, after the run before it ended and after /new", async () => {
		const live = Promise.withResolvers<void>();
		const { requests, events, manager } = setup([
			{ content: ["done"] },
			{ content: ["done"] },
			() => {
				live.resolve();
				return { content: ["working"], delayMs: 60_000 };
			},
			{ content: ["done"] },
		]);
		await session.prompt("original");
		// The handler answers otherwise from here on.
		manager.appendCustomEntry("policy-mode", { enabled: false });
		await session.followUp("internal continuation", undefined, { synthetic: true });
		await session.waitForIdle();
		// A prepared run is still going when /new replaces the session.
		const running = session.prompt("in flight");
		await live.promise;
		expect(await session.newSession()).toBe(true);
		await running.catch(() => {});
		// The new transcript is empty, so an agent's steer, not a follow-up, starts its first run.
		await session.steer("carry on", undefined, { attribution: "agent" });
		await session.waitForIdle();

		expect(events.map(event => event.reason)).toEqual(["prompt", "wake", "prompt", "wake"]);
		expect(requests.map(request => request.systemPrompt)).toEqual([
			[...BASE, "policy:original", "independent policy"],
			// The handler's answer when the batch started its run, not the override the run before committed.
			[...BASE, "independent policy"],
			[...BASE, "independent policy"],
			// The new session's transcript holds no policy entry, so the handler applies its policy again.
			[...BASE, "policy:", "independent policy"],
		]);
	});

	it("prepares the batch a manual compaction drains with the handlers' current answer, not the answer of the run it aborted", async () => {
		const live = Promise.withResolvers<void>();
		const { requests, events, manager, extensions } = setup(
			[
				{ content: ["done"] },
				() => {
					live.resolve();
					return { content: ["working"], delayMs: 60_000 };
				},
				{ content: ["done"] },
			],
			undefined,
			{
				settings: Settings.isolated({
					"compaction.enabled": false,
					"compaction.autoContinue": false,
					"compaction.keepRecentTokens": 1,
					"todo.enabled": false,
				}),
			},
		);
		// The summary comes from the hook, so the compaction sends no request of its own.
		extensions[0]!.handlers.set("session_before_compact", [
			async (...args: unknown[]): Promise<SessionBeforeCompactResult> => {
				const { preparation } = args[0] as SessionBeforeCompactEvent;
				return {
					compaction: {
						summary: "compacted",
						shortSummary: undefined,
						firstKeptEntryId: preparation.firstKeptEntryId,
						tokensBefore: preparation.tokensBefore,
						details: {},
					},
				};
			},
		]);
		await session.prompt("original");
		// A prepared run is going, under the handler's override, when an agent steer is queued behind it.
		const running = session.prompt("in flight");
		await live.promise;
		await session.steer("carry on", undefined, { attribution: "agent" });
		// The handler answers otherwise from here on.
		manager.appendCustomEntry("policy-mode", { enabled: false });
		// /compact aborts the run while the session is disconnected from the agent, and drains the steer afterwards.
		await session.compact();
		await running.catch(() => {});
		await session.waitForIdle();

		expect(events.map(event => event.reason)).toEqual(["prompt", "prompt", "wake"]);
		expect(requests.map(request => request.systemPrompt)).toEqual([
			[...BASE, "policy:original", "independent policy"],
			[...BASE, "policy:in flight", "independent policy"],
			// The handler's answer when the steer started its run, not the override of the run /compact aborted.
			[...BASE, "independent policy"],
		]);
	});

	it("prepares the run agent messages start with the handlers' current answer after a prompt that committed its preparation and ended before its run went live", async () => {
		const { requests, events, manager } = setup();
		await session.prompt("original");
		// The next prompt commits its preparation, then waits in pre-prompt maintenance before its run goes live.
		const reached = Promise.withResolvers<void>();
		const release = Promise.withResolvers<void>();
		const maintain = SessionMaintenance.prototype.runPrePromptCompactionIfNeeded;
		let calls = 0;
		vi.spyOn(SessionMaintenance.prototype, "runPrePromptCompactionIfNeeded").mockImplementation(async function (
			this: SessionMaintenance,
			messages,
		) {
			if (calls++ === 0) {
				reached.resolve();
				await release.promise;
			}
			return maintain.call(this, messages);
		});
		const dropped = session.prompt("dropped", { throwOnDrop: true });
		await reached.promise;
		// A /tree move to the first prompt invalidates the waiting prompt's setup with no abort: the prompt ends there.
		const first = manager.getBranch().find(entry => entry.type === "message" && entry.message.role === "user");
		if (!first) throw new Error("Expected the first prompt's entry");
		await session.navigateTree(first.id);
		release.resolve();
		await expect(dropped).rejects.toBeInstanceOf(PromptDroppedError);
		// The handler answers otherwise from here on.
		manager.appendCustomEntry("policy-mode", { enabled: false });
		// The move left the transcript empty, so an agent's steer starts the next run.
		await session.steer("carry on", undefined, { attribution: "agent" });
		await session.waitForIdle();

		expect(events.map(event => event.reason)).toEqual(["prompt", "prompt", "wake"]);
		expect(requests.map(request => request.systemPrompt)).toEqual([
			[...BASE, "policy:original", "independent policy"],
			// The handler's answer when the steer started its run, not the override the dropped prompt committed.
			[...BASE, "independent policy"],
		]);
	});

	it("ends a background delivery's preparation at an abort without waiting on a held handler, and keeps the delivery", async () => {
		const { events, requests, delivered, pausePreparation } = setup();
		const entered = Promise.withResolvers<void>();
		const held = Promise.withResolvers<void>();
		pausePreparation(() => {
			entered.resolve();
			return held.promise;
		});
		// A delivery with no receipt, as an advisor note, an MCP notification or a late diagnostic is sent.
		session.yieldQueue.register<string>("note", {
			build: notes => ({
				role: "custom",
				customType: "note",
				content: notes.join("\n"),
				display: false,
				attribution: "agent",
				timestamp: Date.now(),
			}),
		});
		session.yieldQueue.enqueue("note", "late diagnostic");
		// A build that prepares no turn for the delivery sends it at once.
		await Promise.race([entered.promise, session.waitForIdle()]);

		const aborted = session.abort();
		const abortSettled = await settlesWithin(aborted);
		held.resolve();
		await aborted;
		await session.waitForIdle();

		expect(abortSettled).toBe(true);
		expect(events.map(event => event.reason)).toEqual(["wake"]);
		expect(requests).toEqual([]);
		expect(delivered.filter(message => message.role === "custom" && message.customType === "note")).toHaveLength(1);
	});

	it.each(["in a held handler", "while it waits for a pooled yield transition"] as const)(
		"ends an IRC wake's preparation at an abort %s, and keeps the message",
		async where => {
			let rebuildGate: Promise<void> | undefined;
			const { events, delivered, pausePreparation } = setup(undefined, async () => {
				await rebuildGate;
				return { systemPrompt: [...BASE] };
			});
			const entered = Promise.withResolvers<void>();
			const held = Promise.withResolvers<void>();
			const transitionHeld = Promise.withResolvers<void>();
			const discovery = Promise.withResolvers<void>();
			if (where === "in a held handler") {
				// Only the first preparation is held: the message may wake again after the abort.
				pausePreparation(() => {
					if (events.length > 1) return Promise.resolve();
					entered.resolve();
					return held.promise;
				});
			} else {
				// The wake waits for the transition first; an MCP discovery still running would then hold its
				// preparation up to the turn's discovery wait, unless the abort already ended that wait.
				session.setPendingMCPDiscovery(discovery.promise);
				rebuildGate = transitionHeld.promise;
				void session.setWorkPoolYieldItems([{ id: "pool#1", index: 1 }]);
			}
			const waitingForTransition = vi.spyOn(session, "whenWorkPoolYieldSettled");
			await session.deliverIrcMessage({
				id: "irc-1",
				from: "Peer",
				to: MAIN_AGENT_ID,
				body: "ping",
				ts: Date.now(),
			});
			// A build that prepares no turn for the wake sends it at once.
			if (where === "in a held handler") await Promise.race([entered.promise, session.waitForIdle()]);
			else {
				await until(
					() => waitingForTransition.mock.calls.length > 0,
					"the IRC wake to wait for the pooled yield transition",
				);
			}

			await session.abort();
			rebuildGate = undefined;
			transitionHeld.resolve();
			await session.whenWorkPoolYieldSettled();
			// Idle deliveries share a one-second window; let the retry enter before measuring its settle.
			if (where === "in a held handler") {
				await until(() => events.length > 1, "the stranded IRC wake to prepare after its delivery window");
			}
			const idleSettled = await settlesWithin(session.waitForIdle());
			held.resolve();
			discovery.resolve();
			await session.setWorkPoolYieldItems([]);
			await session.waitForIdle();

			expect(idleSettled).toBe(true);
			expect(events[0]?.reason).toBe("wake");
			expect(
				delivered.filter(message => message.role === "custom" && message.customType === "irc:incoming"),
			).toHaveLength(1);
		},
	);

	it("cancels both a prompt's setup and an IRC wake's preparation that run at once", async () => {
		const { events, pausePreparation } = setup();
		const bothEntered = Promise.withResolvers<void>();
		const wakeEntered = Promise.withResolvers<void>();
		const held = Promise.withResolvers<void>();
		// The first two preparations are held; anything after the abort runs through.
		pausePreparation(() => {
			if (events.length > 2) return Promise.resolve();
			if (events.length === 1) wakeEntered.resolve();
			if (events.length === 2) bothEntered.resolve();
			return held.promise;
		});
		await session.deliverIrcMessage({ id: "irc-1", from: "Peer", to: MAIN_AGENT_ID, body: "ping", ts: Date.now() });
		await wakeEntered.promise;
		// While the wake is preparing, a hidden next-turn message starts a prompt of its own, whose setup runs as well.
		await session.sendCustomMessage(
			{ customType: "nudge", content: "carry on", display: false, attribution: "agent" },
			{ deliverAs: "nextTurn", triggerTurn: true },
		);
		// A build that prepares no turn for the wake has only the prompt's preparation to hold.
		const bothPreparing = await settlesWithin(bothEntered.promise);

		const abortSettled = await settlesWithin(session.abort());
		await until(() => events.length > 2, "the stranded IRC wake to prepare after its delivery window");
		const idleSettled = await settlesWithin(session.waitForIdle());
		held.resolve();
		await session.waitForIdle();

		expect(events.slice(0, 2).map(event => event.reason)).toEqual(["wake", "prompt"]);
		expect({ bothPreparing, abortSettled, idleSettled }).toEqual({
			bothPreparing: true,
			abortSettled: true,
			idleSettled: true,
		});
	});

	/** Holds the first `count` preparations until `release`; `entered(i)` settles when the i-th (from 0) starts. */
	function holdPreparations(
		events: BeforeAgentStartEvent[],
		pausePreparation: (fn: () => Promise<void>) => void,
		count: number,
	) {
		const starts = Array.from({ length: count }, () => Promise.withResolvers<void>());
		const held = Promise.withResolvers<void>();
		pausePreparation(() => {
			starts[events.length - 1]?.resolve();
			return events.length <= count ? held.promise : Promise.resolve();
		});
		const entered = (index: number): Promise<void> => {
			const start = starts[index];
			if (!start) throw new Error(`Only ${count} preparations are held`);
			return start.promise;
		};
		return { entered, release: () => held.resolve() };
	}

	/** A hidden next-turn message that asks for a turn: sent while a run is being set up, it starts a prompt of its own. */
	function sendHiddenNextTurn(content: string): Promise<boolean> {
		return session.sendCustomMessage(
			{ customType: "nudge", content, display: false, attribution: "agent" },
			{ deliverAs: "nextTurn", triggerTurn: true },
		);
	}

	it("cancels both a turn-triggering message's preparation and a hidden next-turn prompt's setup that run at once", async () => {
		const { events, pausePreparation } = setup();
		const { entered, release } = holdPreparations(events, pausePreparation, 2);
		const sent = session.sendCustomMessage(
			{ customType: "card", content: "card text", display: true },
			{ triggerTurn: true },
		);
		const messagePreparing = await settlesWithin(entered(0));
		await sendHiddenNextTurn("carry on");
		const promptPreparing = await settlesWithin(entered(1));

		const abortSettled = await settlesWithin(session.abort());
		const sendSettled = await settlesWithin(sent);
		const idleSettled = await settlesWithin(session.waitForIdle());
		release();
		await sent;
		await session.waitForIdle();

		expect(events.slice(0, 2).map(event => event.reason)).toEqual(["wake", "prompt"]);
		expect({ messagePreparing, promptPreparing, abortSettled, sendSettled, idleSettled }).toEqual({
			messagePreparing: true,
			promptPreparing: true,
			abortSettled: true,
			sendSettled: true,
			idleSettled: true,
		});
	});

	it("cancels two hidden next-turn prompts' setups that run at once", async () => {
		const { events, pausePreparation } = setup();
		const { entered, release } = holdPreparations(events, pausePreparation, 3);
		// A turn-triggering message's preparation is the run being set up when the hidden messages arrive.
		const sent = session.sendCustomMessage(
			{ customType: "card", content: "card text", display: true },
			{ triggerTurn: true },
		);
		await settlesWithin(entered(0));
		await sendHiddenNextTurn("first nudge");
		const firstPreparing = await settlesWithin(entered(1));
		await sendHiddenNextTurn("second nudge");
		const secondPreparing = await settlesWithin(entered(2));

		const abortSettled = await settlesWithin(session.abort());
		const idleSettled = await settlesWithin(session.waitForIdle());
		release();
		await sent;
		await session.waitForIdle();

		expect(events.slice(0, 3).map(event => event.reason)).toEqual(["wake", "prompt", "prompt"]);
		expect({ firstPreparing, secondPreparing, abortSettled, idleSettled }).toEqual({
			firstPreparing: true,
			secondPreparing: true,
			abortSettled: true,
			idleSettled: true,
		});
	});
});
