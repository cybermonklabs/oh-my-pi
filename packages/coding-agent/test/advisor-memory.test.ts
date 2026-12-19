import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, onTestFinished, vi } from "bun:test";
import * as fs from "node:fs/promises";
import * as path from "node:path";
import { Agent, type AgentMessage, type StreamFn, ThinkingLevel } from "@oh-my-pi/pi-agent-core";
import { type CompactionResult, shouldUseAnthropicNativeCompaction } from "@oh-my-pi/pi-agent-core/compaction";
import { agentPauseGate } from "@oh-my-pi/pi-agent-core/pause";
import {
	type AssistantMessage,
	type Context,
	type DispatchHold,
	type LiveSteerClaim,
	type Model,
	type ModelUsageHealth,
	type SimpleStreamOptions,
	streamSimple,
} from "@oh-my-pi/pi-ai";
import { createMockModel, type MockResponse, registerMockApi } from "@oh-my-pi/pi-ai/providers/mock";
import { setCodexAttestationProvider } from "@oh-my-pi/pi-ai/providers/openai-codex-attestation";
import { dispatchWhenOpen, reportDispatch } from "@oh-my-pi/pi-ai/utils/dispatch-hold";
import { AssistantMessageEventStream } from "@oh-my-pi/pi-ai/utils/event-stream";
import { requestBodyText } from "@oh-my-pi/pi-ai/utils/request-body";
import { buildModel } from "@oh-my-pi/pi-catalog/build";
import { getBundledModel } from "@oh-my-pi/pi-catalog/models";
import * as autoPrewalk from "@oh-my-pi/pi-coding-agent/auto-prewalk/classifier";
import { ModelRegistry } from "@oh-my-pi/pi-coding-agent/config/model-registry";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import type { ExtensionFactory } from "@oh-my-pi/pi-coding-agent/extensibility/extensions";
import { hindsightBackend } from "@oh-my-pi/pi-coding-agent/hindsight/backend";
import { HindsightApi } from "@oh-my-pi/pi-coding-agent/hindsight/client";
import {
	buildMemoryToolDeveloperInstructions,
	clearMemoryData,
	getMemoryRoot,
	refreshMemoryToolDeveloperInstructionsCacheAfterStartup,
	saveLearnedLesson,
} from "@oh-my-pi/pi-coding-agent/memories";
import { localBackend } from "@oh-my-pi/pi-coding-agent/memory-backend/local-backend";
import * as publication from "@oh-my-pi/pi-coding-agent/memory-backend/publication";
import { mnemopiBackend } from "@oh-my-pi/pi-coding-agent/mnemopi/backend";
import { getMnemopiSessionState } from "@oh-my-pi/pi-coding-agent/mnemopi/state";
import { AgentRegistry } from "@oh-my-pi/pi-coding-agent/registry/agent-registry";
import { createAgentSession } from "@oh-my-pi/pi-coding-agent/sdk";
import { AgentSession } from "@oh-my-pi/pi-coding-agent/session/agent-session";
import type { AuthStorage } from "@oh-my-pi/pi-coding-agent/session/auth-storage";
import { USER_INTERRUPT_LABEL } from "@oh-my-pi/pi-coding-agent/session/messages";
import { SessionAdvisors } from "@oh-my-pi/pi-coding-agent/session/session-advisors";
import { SessionMaintenance } from "@oh-my-pi/pi-coding-agent/session/session-maintenance";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import { SessionMemory } from "@oh-my-pi/pi-coding-agent/session/session-memory";
import type { SessionReducer, SessionReducerWindowCache } from "@oh-my-pi/pi-coding-agent/session/session-reducers";
import * as settingsStream from "@oh-my-pi/pi-coding-agent/session/settings-stream-fn";
import { sharpshooterBackend } from "@oh-my-pi/pi-coding-agent/sharpshooter/backend";
import { sharpshooterMemoryFilePath } from "@oh-my-pi/pi-coding-agent/sharpshooter/paths";
import { getAgentDir, logger, setAgentDir, TempDir } from "@oh-my-pi/pi-utils";
import { refusalDisplayRows } from "../../agent/test/helpers";
import { createInMemoryAuthStorage } from "./helpers/agent-session-setup";
import { flush } from "./helpers/fake-clock";
import { asGlobalFetch } from "./helpers/fetch-mock";
import { outcomeOf } from "./helpers/rejection";
import { nextTurn } from "./helpers/refusing-session-stores";
import { userTexts as userTextsIn } from "./helpers/user-texts";

registerMockApi();

const MEMORY_REFUSAL = "Memory changed before this request could be sent";

/** Whether `message` is a turn the memory barrier refused, as the agent loop records it. */
function isMemoryRefusal(message: unknown): boolean {
	return (
		typeof message === "object" &&
		message !== null &&
		"role" in message &&
		message.role === "assistant" &&
		"stopReason" in message &&
		message.stopReason === "error" &&
		"errorMessage" in message &&
		typeof message.errorMessage === "string" &&
		message.errorMessage.includes(MEMORY_REFUSAL)
	);
}

/** The refusal a consumer surfaced: its rejection, else the error its turn ended with. */
function expectMemoryRefusal(outcome: unknown, advised: AgentSession): void {
	if (outcome !== undefined) expect(outcome).toMatchObject({ name: "MemoryPublicationError" });
	else expect(isMemoryRefusal(advised.messages.at(-1))).toBe(true);
}

/** The memory refusal a compaction failed with: native compaction carries it as the cause of its own error. */
function compactionRefusalOf(failure: unknown): unknown {
	return failure instanceof Error && failure.name === "NativeCompactionError" ? failure.cause : failure;
}

function recordMemoryRefusals(): Error[] {
	const originals: Error[] = [];
	const refuse = publication.refuseMemoryRequest;
	vi.spyOn(publication, "refuseMemoryRequest").mockImplementation(onRefusal => {
		const error = refuse(onRefusal);
		originals.push(error);
		return error;
	});
	return originals;
}

async function expectUsableAfter(advised: AgentSession, requests: string[], laterPrompt: string): Promise<void> {
	const before = requests.length;
	const messagesBefore = advised.messages.length;
	await advised.prompt(laterPrompt, { origin: "outside" });
	expect(
		requests
			.slice(before)
			.flatMap(request => userTextsIn((JSON.parse(request) as Context).messages))
			.filter(text => text === laterPrompt),
	).toEqual([laterPrompt]);
	expect(
		advised.messages
			.slice(messagesBefore)
			.flatMap(message =>
				message.role === "assistant" ? [{ stopReason: message.stopReason, content: message.content }] : [],
			),
	).toEqual([{ stopReason: "stop", content: [{ type: "text", text: "## Goal\n\nKeep the current task." }] }]);
}

/** Captures each run's completion before a refused run can clear the maintenance's current speculation. */
function captureSpeculationCompletion(): () => Promise<void> | undefined {
	const start = SessionMaintenance.prototype.maybeStartSpeculativeCompaction;
	let completion: Promise<void> | undefined;
	vi.spyOn(SessionMaintenance.prototype, "maybeStartSpeculativeCompaction").mockImplementation(function (
		this: SessionMaintenance,
		...args
	) {
		const result = start.apply(this, args);
		const current = this.speculationCompletion;
		if (current !== undefined && current !== completion) completion = current;
		return result;
	});
	return () => completion;
}

/** One Anthropic Messages SSE answer that says "ok"; `cacheWrite` input tokens written to the prompt cache. */
function anthropicAnswer(cacheWrite = 0): Response {
	const events = [
		{
			type: "message_start",
			message: {
				id: "msg_wire",
				type: "message",
				role: "assistant",
				content: [],
				model: "claude-sonnet-4-5",
				usage: { input_tokens: 1, output_tokens: 0, cache_creation_input_tokens: cacheWrite },
				stop_reason: null,
				stop_sequence: null,
			},
		},
		{ type: "content_block_start", index: 0, content_block: { type: "text", text: "" } },
		{ type: "content_block_delta", index: 0, delta: { type: "text_delta", text: "ok" } },
		{ type: "content_block_stop", index: 0 },
		{ type: "message_delta", delta: { stop_reason: "end_turn", stop_sequence: null }, usage: { output_tokens: 1 } },
		{ type: "message_stop" },
	];
	return new Response(events.map(event => `event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`).join(""), {
		headers: { "content-type": "text/event-stream" },
	});
}

function anthropicCompactionAnswer(id: string, content: string, signature: string): Response {
	const events = [
		{
			type: "message_start",
			message: {
				id,
				type: "message",
				role: "assistant",
				content: [],
				model: "claude-opus-5-5",
				usage: { input_tokens: 10, output_tokens: 0 },
				stop_reason: null,
				stop_sequence: null,
			},
		},
		{
			type: "content_block_start",
			index: 0,
			content_block: { type: "compaction", content, signature },
		},
		{ type: "content_block_stop", index: 0 },
		{
			type: "message_delta",
			delta: { stop_reason: "compaction", stop_sequence: null },
			usage: { output_tokens: 5 },
		},
		{ type: "message_stop" },
	];
	return new Response(events.map(event => `event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`).join(""), {
		headers: { "content-type": "text/event-stream" },
	});
}

/** A Codex OAuth token for an account, as the Codex transport reads it. */
function codexToken(): string {
	const payload = Buffer.from(
		JSON.stringify({ "https://api.openai.com/auth": { chatgpt_account_id: "acc_memory" } }),
		"utf8",
	).toBase64();
	return `aaa.${payload}.bbb`;
}

/** The events of one native Codex compaction: its compaction item, then the completed response. */
const CODEX_COMPACTION_EVENTS = [
	{ type: "response.output_item.done", item: { type: "compaction", encrypted_content: "safe-codex-compaction" } },
	{
		type: "response.completed",
		response: {
			id: "resp_codex_compaction",
			status: "completed",
			usage: { input_tokens: 1, output_tokens: 1, total_tokens: 2 },
		},
	},
];

/** A WebSocket the Codex transport opens: it records each frame and answers it with a native compaction. */
class CodexCompactionSocket {
	static readonly CONNECTING = 0;
	static readonly OPEN = 1;
	static readonly CLOSING = 2;
	static readonly CLOSED = 3;
	static frames: string[] = [];

	readyState = CodexCompactionSocket.CONNECTING;
	binaryType: "blob" | "arraybuffer" | "nodebuffer" = "blob";
	onopen: ((event: Event) => void) | null = null;
	onmessage: ((event: MessageEvent) => void) | null = null;
	onerror: ((event: Event) => void) | null = null;
	onclose: ((event: Event) => void) | null = null;

	constructor(readonly url: string) {
		setTimeout(() => {
			this.readyState = CodexCompactionSocket.OPEN;
			this.onopen?.(new Event("open"));
		}, 0);
	}

	send(data: string): void {
		CodexCompactionSocket.frames.push(data);
		for (const event of CODEX_COMPACTION_EVENTS) {
			this.onmessage?.({ data: JSON.stringify(event) } as MessageEvent);
		}
	}

	close(): void {
		this.readyState = CodexCompactionSocket.CLOSED;
	}
}

/** Retries and a fallback chain on: a session that would send a failed run again, on its model or another. */
function retryFallbackSettings(): Record<string, unknown> {
	return {
		"retry.enabled": true,
		"retry.baseDelayMs": 1,
		"retry.modelFallback": true,
		"retry.fallbackOn": "any",
		"retry.fallbackChains": { default: ["anthropic/claude-haiku-4-5"] },
	};
}

/** A session whose published memory a clear made stale while the repair the next request asks for fails. */
interface StaleMemorySession {
	advised: AgentSession;
	/** Each request that left, as the transport's send step read it. */
	requests: string[];
	/** `refused` counts the failed repairs. */
	repair: { failing: boolean; refused: number };
	/** The automatic retries the session announced, and the runs it started and ended. */
	events: { retryStarts: number; agentStarts: number; agentEnds: number };
}

describe("advisor memory context", () => {
	let authStorage: AuthStorage;
	let modelRegistry: ModelRegistry;
	let model: Model;

	beforeAll(() => {
		authStorage = createInMemoryAuthStorage();
		authStorage.keys.setRuntime("anthropic", "test-key");
		modelRegistry = new ModelRegistry(authStorage);
		const bundled = getBundledModel("anthropic", "claude-sonnet-4-5");
		if (!bundled) throw new Error("Expected built-in anthropic model to exist");
		model = bundled;
	});

	afterAll(() => {
		authStorage.close();
	});

	let tempDir: TempDir;
	let session: AgentSession | undefined;
	const originalWebSocket = globalThis.WebSocket;

	afterEach(async () => {
		try {
			await session?.dispose();
		} finally {
			session = undefined;
			vi.restoreAllMocks();
			globalThis.WebSocket = originalWebSocket;
			setCodexAttestationProvider(undefined);
			await tempDir.remove().catch(() => {});
		}
	});

	async function createAdvisedSession(
		backend: string,
		sessionManager = SessionManager.create(tempDir.path(), tempDir.path()),
		systemPrompt?: string[],
		overrides: Record<string, unknown> = {},
		extensions: ExtensionFactory[] = [],
	): Promise<AgentSession> {
		const settings = Settings.isolated({
			"async.enabled": false,
			"advisor.enabled": true,
			"compaction.enabled": false,
			"memory.backend": backend,
			"mnemopi.noEmbeddings": true,
			"mnemopi.llmMode": "none",
			"mnemopi.autoRecall": false,
			"mnemopi.autoRetain": false,
			...overrides,
		});
		settings.setModelRole("advisor", `${model.provider}/${model.id}`);
		await settings.reloadForCwd(tempDir.path());
		const result = await createAgentSession({
			cwd: tempDir.path(),
			agentDir: tempDir.path(),
			sessionManager,
			agentRegistry: new AgentRegistry(),
			authStorage,
			modelRegistry,
			settings,
			model,
			systemPrompt,
			extensions,
			disableExtensionDiscovery: true,
			skills: [],
			contextFiles: [],
			workspaceTree: {
				rootPath: tempDir.path(),
				rendered: "",
				truncated: false,
				totalLines: 0,
				agentsMdFiles: [],
			},
			promptTemplates: [],
			slashCommands: [],
			enableMCP: false,
			enableLsp: false,
		});
		return result.session;
	}

	/** The system prompt of an advisor runtime built now, from the memory block the session published to advisors. */
	function rebuiltAdvisorPrompt(advised: AgentSession): string {
		advised.setAdvisorEnabled(false);
		advised.setAdvisorEnabled(true);
		const advisor = advised.getAdvisorAgent();
		if (!advisor) throw new Error("Expected advisor agent to exist");
		return advisor.state.systemPrompt.join("\n");
	}

	/** A persisted session of the same project with a user message, for a switch to fail on. */
	async function targetSessionFile(): Promise<string> {
		const target = SessionManager.create(tempDir.path(), tempDir.path());
		target.appendMessage({ role: "user", content: "Another task.", timestamp: Date.now() });
		const file = target.getSessionFile();
		await target.close();
		if (!file) throw new Error("Expected the target session's file");
		return file;
	}

	/** The test project's consolidated summary, the file startup consolidation writes. */
	const summaryFile = () => path.join(getMemoryRoot(tempDir.path(), tempDir.path()), "memory_summary.md");

	/** The local backend's memory render fails with `message` while `failing` holds, as a broken repair does; `refused` counts those. */
	function failingRepair(message = "memory repair unavailable"): { failing: boolean; refused: number } {
		const repair = { failing: false, refused: 0 };
		const build = localBackend.buildDeveloperInstructions;
		vi.spyOn(localBackend, "buildDeveloperInstructions").mockImplementation(async (...args) => {
			if (!repair.failing) return build.apply(localBackend, args);
			repair.refused++;
			throw new Error(message);
		});
		return repair;
	}

	/**
	 * Captures the SDK's primary and side requests at a transport's send step: every hold answers, then every probe is
	 * read in the step that sends ({@link dispatchWhenOpen}). `respond` answers a request once it was sent.
	 */
	function captureMemoryRequests(
		hooks: {
			beforeNative?: (context: Context) => Promise<void>;
			beforeDispatch?: (context: Context, options?: SimpleStreamOptions) => Promise<void>;
			respond?: (context: Context, options?: SimpleStreamOptions) => Promise<MockResponse | undefined>;
			onRequest?: (request: string) => void;
		} = {},
	): string[] {
		const requests: string[] = [];
		const answer: MockResponse = { content: [{ type: "text", text: "## Goal\n\nKeep the current task." }] };
		const mock = createMockModel({
			handler: async (context, options) => (await hooks.respond?.(context, options)) ?? answer,
		});
		const factory = settingsStream.createSettingsAwareStreamFn;
		vi.spyOn(settingsStream, "createSettingsAwareStreamFn").mockImplementation((settings, _base, slow) =>
			factory(
				settings,
				async (model, context, options) => {
					if (hooks.beforeNative && options?.anthropicCompaction) {
						await hooks.beforeNative(context);
						// The real provider holds the request at its own send.
						return streamSimple(model, context, { ...options, fetch: globalThis.fetch });
					}
					if (hooks.beforeDispatch) await hooks.beforeDispatch(context, options);
					await dispatchWhenOpen(options?.beforeDispatch, options?.signal, () => {
						reportDispatch(options?.beforeDispatch);
						const request = JSON.stringify(context);
						requests.push(request);
						hooks.onRequest?.(request);
					});
					return mock.stream(model, context, options);
				},
				slow,
			),
		);
		return requests;
	}

	/** Sends the SDK's primary and side requests through the real Anthropic provider; returns each payload that left. */
	function captureProviderWire(cacheWrite = 0): string[] {
		const wire: string[] = [];
		const send = asGlobalFetch(async (_input, init) => {
			wire.push(requestBodyText(init) ?? "");
			return anthropicAnswer(cacheWrite);
		});
		const factory = settingsStream.createSettingsAwareStreamFn;
		vi.spyOn(settingsStream, "createSettingsAwareStreamFn").mockImplementation((settings, _base, slow) =>
			factory(
				settings,
				(model, context, options) => streamSimple(model, context, { ...options, fetch: send }),
				slow,
			),
		);
		return wire;
	}

	/**
	 * A session with retries and a fallback chain on, whose published prompt carries `marker` from the memory summary,
	 * after a clear made that publication stale: the repair the next request asks for fails with an error that reads
	 * transient.
	 */
	async function createStaleMemorySession(
		marker: string,
		manager = SessionManager.inMemory(tempDir.path()),
		extensions: ExtensionFactory[] = [],
	): Promise<StaleMemorySession> {
		const requests = captureMemoryRequests();
		vi.spyOn(localBackend, "start").mockImplementation(() => {});
		await Bun.write(summaryFile(), marker);
		const repair = failingRepair("socket hang up");
		const advised = await createAdvisedSession("local", manager, undefined, retryFallbackSettings(), extensions);
		session = advised;
		advised.setAdvisorEnabled(false);
		const events = { retryStarts: 0, agentStarts: 0, agentEnds: 0 };
		advised.subscribe(event => {
			if (event.type === "auto_retry_start") events.retryStarts++;
			else if (event.type === "agent_start") events.agentStarts++;
			else if (event.type === "agent_end") events.agentEnds++;
		});
		// Precondition: the prompt the session published carries the memory the clear removes.
		expect(advised.agent.state.systemPrompt.join("\n")).toContain(marker);
		await localBackend.clear(tempDir.path(), tempDir.path(), advised);
		repair.failing = true;
		return { advised, requests, repair, events };
	}

	/** The run was refused once, before any request left: one failed repair, no retry announced, the same model. */
	function expectRefusedOnce({ advised, requests, repair, events }: StaleMemorySession): void {
		expect({
			requests: requests.length,
			repairs: repair.refused,
			retryStarts: events.retryStarts,
			model: advised.model?.id,
		}).toEqual({ requests: 0, repairs: 1, retryStarts: 0, model: model.id });
	}

	it("injects the sharpshooter summary into main and advisor prompts without a recall tool", async () => {
		tempDir = TempDir.createSync("@pi-advisor-memory-");
		const decision = "Keep storage project-scoped for advisor memory test.";
		const memoryFile = sharpshooterMemoryFilePath(tempDir.path(), tempDir.path(), "architecture.md");
		await fs.mkdir(memoryFile.slice(0, memoryFile.lastIndexOf("/")), { recursive: true });
		await Bun.write(memoryFile, `- ${decision}\n`);

		session = await createAdvisedSession("sharpshooter");
		// Primary path: the decision file lands in the main agent's system prompt.
		expect(session.agent.state.systemPrompt.join("\n")).toContain(decision);

		const advisor = session.getAdvisorAgent();
		if (!advisor) throw new Error("Expected advisor agent to exist");
		// Advisor path: same summary, wrapped as shared background knowledge.
		const advisorPrompt = advisor.state.systemPrompt.join("\n");
		expect(advisorPrompt).toContain("<memory-context>");
		expect(advisorPrompt).toContain(decision);
		// Sharpshooter builds no recall tool, so the default roster stays read-only.
		expect(advisor.state.tools.map(tool => tool.name)).not.toContain("recall");
	});

	it("grants the default advisor roster a recall tool when the backend builds one", async () => {
		tempDir = TempDir.createSync("@pi-advisor-memory-");
		// Hindsight without apiUrl is inert at runtime but still builds the recall
		// tool (MemoryRecallTool.createIf gates on the setting alone), which is
		// exactly what the advisor roster filter consumes.
		session = await createAdvisedSession("hindsight");
		const advisor = session.getAdvisorAgent();
		if (!advisor) throw new Error("Expected advisor agent to exist");
		const names = advisor.state.tools.map(tool => tool.name);
		expect(names).toContain("recall");
		// Default read-only investigative set is unchanged otherwise.
		expect(names).toContain("read");
		expect(names).not.toContain("retain");
		expect(names).not.toContain("edit");
	});

	it.each(["hindsight", "mnemopi"])("keeps in-memory advisor URL tools bound to the %s session", async backend => {
		tempDir = TempDir.createSync("@pi-advisor-memory-urls-");
		const previousAgentDir = getAgentDir();
		setAgentDir(tempDir.path());
		try {
			const memoryRoot = getMemoryRoot(tempDir.path(), tempDir.path());
			await fs.mkdir(memoryRoot, { recursive: true });
			await Bun.write(`${memoryRoot}/memory_summary.md`, "Advisor project summary marker.\n");

			session = await createAdvisedSession(backend, SessionManager.inMemory(tempDir.path()));
			expect(session.sessionFile).toBeUndefined();
			const advisor = session.getAdvisorAgent();
			if (!advisor) throw new Error("Expected advisor agent to exist");
			const read = advisor.state.tools.find(tool => tool.name === "read");
			const grep = advisor.state.tools.find(tool => tool.name === "grep");
			const glob = advisor.state.tools.find(tool => tool.name === "glob");
			if (!read || !grep || !glob) throw new Error("Expected default advisor URL tools");

			const unavailableRoot = `active backend: ${backend}`;
			await expect(read.execute("advisor-root-read", { path: "memory://root" })).rejects.toThrow(unavailableRoot);
			await expect(
				grep.execute("advisor-root-grep", {
					path: "memory://root",
					pattern: "Advisor project summary marker",
				}),
			).rejects.toThrow(unavailableRoot);
			await expect(glob.execute("advisor-root-glob", { path: "memory://root" })).rejects.toThrow(unavailableRoot);
			await expect(glob.execute("advisor-root-glob", { path: "memory://root/*.md" })).rejects.toThrow(
				unavailableRoot,
			);

			if (backend === "mnemopi") {
				for (let attempt = 0; !session.getMnemopiSessionState() && attempt < 100; attempt++) {
					await Bun.sleep(10);
				}
				const id = session.getMnemopiSessionState()?.rememberInScope("Advisor scoped memory marker.");
				if (!id) throw new Error("Expected a stored memory id");
				const row = await read.execute("advisor-memory-read", { path: `memory://${id}` });
				expect(JSON.stringify(row.content)).toContain("Advisor scoped memory marker.");
				const match = await grep.execute("advisor-memory-grep", {
					path: `memory://${id}`,
					pattern: "Advisor scoped memory marker",
				});
				expect(JSON.stringify(match.content)).toContain("Advisor scoped memory marker.");
			} else {
				await expect(read.execute("advisor-memory-read", { path: "memory://some-id" })).rejects.toThrow(
					"Hindsight memories are not addressable via memory://",
				);
			}
		} finally {
			await session?.dispose();
			session = undefined;
			setAgentDir(previousAgentDir);
		}
	});

	// Failure mode: under a host's fixed prompt the startup rebuild renders the base's own array again. Its commit gave the
	// advisors the adopted summary but kept it from the session's own memory, so the next rebuild took it back out of them.
	it("keeps a startup summary a fixed-prompt session adopted with its advisors across later rebuilds", async () => {
		tempDir = TempDir.createSync("@pi-advisor-memory-fixed-");
		const adopted = "Adopted startup summary marker.";
		// In memory: no background startup runs, so the adoption below is the session's only one.
		session = await createAdvisedSession("local", SessionManager.inMemory(tempDir.path()), ["Fixed host prompt."]);
		// Startup consolidation writes the summary after the first build read none, and adopts it.
		await Bun.write(summaryFile(), `${adopted}\n`);
		await refreshMemoryToolDeveloperInstructionsCacheAfterStartup(
			session,
			tempDir.path(),
			tempDir.path(),
			session.settings,
			() => true,
		);
		expect(rebuiltAdvisorPrompt(session)).toContain(adopted);

		// A later rebuild, for anything else, renders the memory the session's builds read from then on.
		await session.refreshBaseSystemPrompt();
		expect(rebuiltAdvisorPrompt(session)).toContain(adopted);
		expect(
			await buildMemoryToolDeveloperInstructions(tempDir.path(), tempDir.path(), session.settings, session),
		).toContain(adopted);
	});

	// Failure mode: a startup whose rebuild rendered the summary and was then refused still hands it to the advisors.
	it("gives the advisors of a fixed-prompt session nothing of a startup summary whose rebuild was refused", async () => {
		tempDir = TempDir.createSync("@pi-advisor-memory-fixed-");
		const refused = "Refused startup summary marker.";
		session = await createAdvisedSession("local", SessionManager.inMemory(tempDir.path()), ["Fixed host prompt."]);
		await Bun.write(summaryFile(), `${refused}\n`);
		let active = true;
		const build = localBackend.buildDeveloperInstructions;
		vi.spyOn(localBackend, "buildDeveloperInstructions").mockImplementation(async (...args) => {
			const instructions = await build.apply(localBackend, args);
			// The startup is cancelled while its rebuild renders the summary (a memory backend switch, a disposal).
			if (instructions?.includes(refused)) active = false;
			return instructions;
		});
		await refreshMemoryToolDeveloperInstructionsCacheAfterStartup(
			session,
			tempDir.path(),
			tempDir.path(),
			session.settings,
			() => active,
		);
		// Precondition: the refused rebuild rendered the summary.
		expect(active).toBe(false);

		await session.refreshBaseSystemPrompt();
		expect(rebuiltAdvisorPrompt(session)).not.toContain(refused);
		expect(
			await buildMemoryToolDeveloperInstructions(tempDir.path(), tempDir.path(), session.settings, session),
		).toBeUndefined();
	});

	// Failure mode: a switch that fails after the target's rebuild leaves the advisors on the target's memory, while the
	// session is back on its own prompt and memory.
	it("puts the advisors back on the session's own memory when a switch to another session fails", async () => {
		tempDir = TempDir.createSync("@pi-advisor-memory-switch-");
		const own = "Own session summary marker.";
		const targets = "Target session summary marker.";
		await Bun.write(summaryFile(), `${own}\n`);
		// No background startup: the session's memory is what its first build read.
		vi.spyOn(localBackend, "start").mockImplementation(() => {});
		const advised = await createAdvisedSession("local");
		session = advised;
		await advised.advisorCostRestore;
		// The target's rebuild reads the memory files afresh, after they changed.
		await Bun.write(summaryFile(), `${targets}\n`);
		const targetFile = await targetSessionFile();
		let targetPrompt = "";
		vi.spyOn(SessionAdvisors.prototype, "restoreCost").mockImplementationOnce(() => {
			targetPrompt = advised.agent.state.systemPrompt.join("\n");
			throw new Error("forced switch failure");
		});
		await expect(advised.switchSession(targetFile)).rejects.toThrow("forced switch failure");
		// Precondition: the switch failed after the target's rebuild, which read the changed files.
		expect(targetPrompt).toContain(targets);
		expect(advised.agent.state.systemPrompt.join("\n")).toContain(own);

		const advisorPrompt = rebuiltAdvisorPrompt(advised);
		expect(advisorPrompt).toContain(own);
		expect(advisorPrompt).not.toContain(targets);
	});

	// Failure mode: memory cleared while a failed switch ran returns in the main prompt, an advisor, a side or primary
	// request, a rebuild of the memory view, or a reopen of the session.
	it.each(["local", "sharpshooter"] as const)(
		"does not resurrect %s memory in main, advisor, side or primary request, view or reopen after a failed switch",
		async backendName => {
			tempDir = TempDir.createSync("@pi-memory-rollback-all-consumers-");
			const requests = captureMemoryRequests();
			vi.spyOn(localBackend, "start").mockImplementation(() => {});
			const backend = backendName === "local" ? localBackend : sharpshooterBackend;
			const memoryFile =
				backendName === "local"
					? summaryFile()
					: sharpshooterMemoryFilePath(tempDir.path(), tempDir.path(), "architecture.md");
			const own = "SOURCE-MEMORY-MUST-NOT-RETURN";
			const target = "TARGET-MEMORY-MUST-NOT-RETURN";
			await Bun.write(memoryFile, own);
			const advised = await createAdvisedSession(backendName);
			session = advised;
			await advised.advisorCostRestore;
			expect(advised.systemPrompt.join("\n")).toContain(own);
			await Bun.write(memoryFile, target);
			const targetFile = await targetSessionFile();
			let clearing: Promise<void> | undefined;
			let seenTarget = "";
			vi.spyOn(SessionAdvisors.prototype, "restoreCost").mockImplementationOnce(() => {
				seenTarget = advised.systemPrompt.join("\n");
				clearing = backend.clear(tempDir.path(), tempDir.path(), advised);
				throw new Error("forced switch failure");
			});
			await expect(advised.switchSession(targetFile)).rejects.toThrow("forced switch failure");
			expect(seenTarget).toContain(target);
			expect(rebuiltAdvisorPrompt(advised)).not.toContain(own);
			await clearing;
			await advised.runEphemeralTurn({ promptText: "Continue without cleared memory.", tools: false });
			expect(requests).toHaveLength(1);
			for (const text of [requests[0], rebuiltAdvisorPrompt(advised)]) {
				expect(text).not.toContain(own);
				expect(text).not.toContain(target);
			}
			// An advisor review is a request of its own; the primary request is the session's.
			advised.setAdvisorEnabled(false);
			await advised.prompt("Primary request after the failed switch.");
			expect(requests).toHaveLength(2);
			expect(requests[1]).not.toContain(own);
			expect(requests[1]).not.toContain(target);
			await advised.refreshBaseSystemPrompt();
			const view = await backend.buildDeveloperInstructions(
				tempDir.path(),
				tempDir.path(),
				advised.settings,
				advised,
			);
			expect(view ?? "").not.toContain(own);
			expect(view ?? "").not.toContain(target);
			expect(advised.systemPrompt.join("\n")).not.toContain(own);
			const file = advised.sessionManager.getSessionFile();
			if (!file) throw new Error("Expected a persisted source session");
			await advised.sessionManager.flush();
			await advised.dispose();
			const manager = await SessionManager.open(file, tempDir.path());
			const reopened = await createAdvisedSession(backendName, manager);
			session = reopened;
			expect(reopened.systemPrompt.join("\n")).not.toContain(own);
			expect(reopened.systemPrompt.join("\n")).not.toContain(target);
			expect(rebuiltAdvisorPrompt(reopened)).not.toContain(own);
			await reopened.runEphemeralTurn({ promptText: "Continue after reopen.", tools: false });
			expect(requests).toHaveLength(3);
			expect(requests[2]).not.toContain(own);
			expect(requests[2]).not.toContain(target);
		},
	);

	// Failure mode: a request blocked behind a clear that a failed switch left running cannot be cancelled, or goes out
	// with the memory the clear is removing once it ends; or the session never sends again after the clear.
	it.each(["local", "sharpshooter"] as const)(
		"rolls back while a %s clear is pending, aborts its blocked send, then recovers",
		async backendName => {
			tempDir = TempDir.createSync("@pi-memory-pending-rollback-");
			const requests = captureMemoryRequests();
			vi.spyOn(localBackend, "start").mockImplementation(() => {});
			const backend = backendName === "local" ? localBackend : sharpshooterBackend;
			const memoryFile =
				backendName === "local"
					? summaryFile()
					: sharpshooterMemoryFilePath(tempDir.path(), tempDir.path(), "architecture.md");
			await Bun.write(memoryFile, "PENDING-CLEAR-MEMORY");
			const advised = await createAdvisedSession(backendName);
			session = advised;
			await advised.advisorCostRestore;
			const targetFile = await targetSessionFile();
			const release = Promise.withResolvers<void>();
			const removalStarted = Promise.withResolvers<void>();
			const rm = fs.rm;
			const root = path.dirname(memoryFile);
			vi.spyOn(fs, "rm").mockImplementation(async (target, options) => {
				if (String(target) === root) {
					removalStarted.resolve();
					await release.promise;
				}
				return rm(target, options);
			});
			let clearing: Promise<void> | undefined;
			vi.spyOn(SessionAdvisors.prototype, "restoreCost").mockImplementationOnce(() => {
				clearing = backend.clear(tempDir.path(), tempDir.path(), advised);
				throw new Error("forced pending-clear failure");
			});
			try {
				await expect(advised.switchSession(targetFile)).rejects.toThrow("forced pending-clear failure");
				await removalStarted.promise;
				const abort = new AbortController();
				const blocked = advised.runEphemeralTurn({ promptText: "Must wait.", tools: false, signal: abort.signal });
				abort.abort(new Error("cancel pending memory request"));
				await expect(blocked).rejects.toThrow("cancel pending memory request");
				expect(requests).toHaveLength(0);
				expect(rebuiltAdvisorPrompt(advised)).not.toContain("PENDING-CLEAR-MEMORY");
			} finally {
				release.resolve();
				await clearing;
			}
			await advised.runEphemeralTurn({ promptText: "Recovered.", tools: false });
			expect(requests).toHaveLength(1);
			expect(requests[0]).not.toContain("PENDING-CLEAR-MEMORY");
		},
	);

	// Failure mode: a side turn waiting out a memory clear, or the repair after one, outlives the session that asked for
	// it: disposal leaves it parked until the wait ends, and its caller, which passed no signal of its own, waits on a
	// session that is gone; or, once the wait ends, the turn sends for that session.
	it.each(["clear", "repair"] as const)(
		"ends a side turn waiting on a memory %s when its session is disposed, before the wait ends",
		async wait => {
			tempDir = TempDir.createSync("@pi-memory-side-dispose-");
			const requests = captureMemoryRequests();
			vi.spyOn(localBackend, "start").mockImplementation(() => {});
			await Bun.write(summaryFile(), "DISPOSED-SIDE-MEMORY");
			const advised = await createAdvisedSession("local", SessionManager.inMemory(tempDir.path()));
			session = advised;
			const release = Promise.withResolvers<void>();
			const entered = Promise.withResolvers<void>();
			let clearing: Promise<void> = Promise.resolve();
			if (wait === "clear") {
				// The clear's removal waits for the test; the side turn enters the clear wait behind it.
				const rm = fs.rm;
				const root = path.dirname(summaryFile());
				vi.spyOn(fs, "rm").mockImplementation(async (target, options) => {
					if (String(target) === root) await release.promise;
					return rm(target, options);
				});
				const waitForClears = publication.waitForMemoryClears;
				vi.spyOn(publication, "waitForMemoryClears").mockImplementation((owner, signal) => {
					entered.resolve();
					return waitForClears(owner, signal);
				});
				clearing = localBackend.clear(tempDir.path(), tempDir.path(), advised);
			} else {
				await localBackend.clear(tempDir.path(), tempDir.path(), advised);
				// The repair the side turn asks for renders the memory, which waits for the test.
				const build = localBackend.buildDeveloperInstructions;
				vi.spyOn(localBackend, "buildDeveloperInstructions").mockImplementation(async (...args) => {
					entered.resolve();
					await release.promise;
					return build.apply(localBackend, args);
				});
			}
			let side = "pending";
			const sideSettled = advised
				.runEphemeralTurn({ promptText: "Side question during the wait.", tools: false })
				.then(
					() => {
						side = "answered";
					},
					() => {
						side = "rejected";
					},
				);
			let disposing: Promise<void> | undefined;
			try {
				await Promise.race([
					entered.promise,
					sideSettled.then(() => {
						throw new Error(`The side turn was ${side} before its memory ${wait} wait`);
					}),
				]);
				disposing = advised.dispose();
				await flush();
				// Settled while the wait it was parked on still holds.
				expect(side).toBe("rejected");
			} finally {
				release.resolve();
				await clearing;
				await sideSettled;
				await disposing;
			}
			// Nor does the end of the wait send anything for the disposed session.
			expect(requests).toHaveLength(0);
		},
	);

	// Failure mode: a side request after a clear whose prompt refresh failed goes out on the memory from before the clear,
	// or the session never recovers; or the recovered prompt loses the clear's empty memory.
	it("refuses a side send after clear-refresh failure and recovers without losing an empty clear", async () => {
		tempDir = TempDir.createSync("@pi-memory-failed-refresh-");
		const requests = captureMemoryRequests();
		const advised = await createAdvisedSession("local", SessionManager.inMemory(tempDir.path()), [
			"An unchanged empty-memory host prompt.",
		]);
		session = advised;
		await localBackend.clear(tempDir.path(), tempDir.path(), advised);
		const build = vi.spyOn(localBackend, "buildDeveloperInstructions").mockRejectedValue(new Error("render failed"));
		const blocked = await outcomeOf(advised.runEphemeralTurn({ promptText: "Blocked.", tools: false }));
		expect(requests).toHaveLength(0);
		expect(blocked).toMatchObject({ name: "MemoryPublicationError" });
		build.mockRestore();
		await advised.runEphemeralTurn({ promptText: "Recovered.", tools: false });
		expect(requests).toHaveLength(1);
		expect(advised.systemPrompt).toEqual(["An unchanged empty-memory host prompt."]);
	});

	// Failure mode: a clear that lands while a tool change's commit reads the stored prompt listing, after the render
	// read the memory, leaves that render, which carries what the clear removed, as the session's base prompt.
	it("holds a tool change's render that a clear made stale while its commit read the prompt listing", async () => {
		tempDir = TempDir.createSync("@pi-memory-listing-read-clear-");
		const requests = captureMemoryRequests();
		vi.spyOn(localBackend, "start").mockImplementation(() => {});
		const marker = "CLEARED-DURING-LISTING-READ";
		await Bun.write(summaryFile(), marker);
		const advised = await createAdvisedSession("local", SessionManager.inMemory(tempDir.path()));
		session = advised;
		advised.setAdvisorEnabled(false);
		const before = [...advised.systemPrompt];
		expect(before.join("\n")).toContain(marker);
		const stage = { changing: false, rendered: false };
		const build = localBackend.buildDeveloperInstructions;
		vi.spyOn(localBackend, "buildDeveloperInstructions").mockImplementation(async (...args) => {
			const instructions = await build.apply(localBackend, args);
			if (stage.changing) stage.rendered = true;
			return instructions;
		});
		const manager = advised.sessionManager;
		const read = manager.readReducer.bind(manager);
		let clearing: Promise<void> | undefined;
		// The commit's listing read asks for the record of the prompt it rendered.
		const listingRead: typeof manager.readReducer = <State, Answer, Query>(
			reducer: SessionReducer<State, Answer, Query>,
			query?: Query,
			now?: number,
			cache?: SessionReducerWindowCache,
		): Answer => {
			if (stage.rendered && !clearing && typeof query === "object" && query !== null && "record" in query) {
				clearing = localBackend.clear(tempDir.path(), tempDir.path(), advised);
			}
			return read(reducer, query as Query, now, cache);
		};
		vi.spyOn(manager, "readReducer").mockImplementation(listingRead);
		stage.changing = true;
		await advised.setActiveToolsByName(["read"]);
		stage.changing = false;
		// Precondition: the clear began between the render and its commit.
		expect(clearing).toBeDefined();
		await clearing;
		expect(advised.systemPrompt).toEqual(before);
		await advised.prompt("Request after the clear.");
		expect(requests).toHaveLength(1);
		expect(requests[0]).not.toContain(marker);
	});

	// Failure mode: `/memory clear` that lands while the SDK's first build reads the memory files, before the session
	// exists, leaves the session publishing what the clear removed.
	it("fences a clear after the SDK first instruction read, before AgentSession exists", async () => {
		tempDir = TempDir.createSync("@pi-memory-first-sdk-read-");
		const requests = captureMemoryRequests();
		vi.spyOn(localBackend, "start").mockImplementation(() => {});
		await Bun.write(summaryFile(), "CLEARED-DURING-FIRST-SDK-READ");
		const manager = SessionManager.inMemory(tempDir.path());
		const build = localBackend.buildDeveloperInstructions;
		let first = true;
		vi.spyOn(localBackend, "buildDeveloperInstructions").mockImplementation(async (...args) => {
			const instructions = await build.apply(localBackend, args);
			if (first) {
				first = false;
				expect(instructions).toContain("CLEARED-DURING-FIRST-SDK-READ");
				// The clear `/memory clear` runs, for the manager the session is about to own.
				await clearMemoryData(tempDir.path(), tempDir.path(), { sessionManager: manager });
			}
			return instructions;
		});
		const advised = await createAdvisedSession("local", manager);
		session = advised;
		expect(rebuiltAdvisorPrompt(advised)).not.toContain("CLEARED-DURING-FIRST-SDK-READ");
		advised.setAdvisorEnabled(false);
		await advised.prompt("Use the cleared first build.");
		expect(requests).toHaveLength(1);
		expect(requests[0]).not.toContain("CLEARED-DURING-FIRST-SDK-READ");
	});

	// Failure mode: a failed session switch with no clear puts back a prompt or advisor memory other than the source's
	// published one, or the next build reads a summary and lessons the source's startup had refused.
	it.each(["empty", "nonempty"] as const)(
		"restores the source's %s published snapshot and first lessons without rereading a refused summary",
		async initial => {
			tempDir = TempDir.createSync("@pi-memory-no-clear-twin-");
			vi.spyOn(localBackend, "start").mockImplementation(() => {});
			if (initial === "nonempty") {
				await Bun.write(summaryFile(), "SOURCE-FIRST-SUMMARY");
				await saveLearnedLesson(tempDir.path(), tempDir.path(), { content: "SOURCE-FIRST-LESSON" });
			}
			const advised = await createAdvisedSession("local");
			session = advised;
			await advised.advisorCostRestore;
			const before = [...advised.systemPrompt];
			const beforeAdvisor = rebuiltAdvisorPrompt(advised);
			await Bun.write(summaryFile(), "REFUSED-LATER-SUMMARY");
			await saveLearnedLesson(tempDir.path(), tempDir.path(), { content: "LATER-LESSON" });
			let active = true;
			const build = localBackend.buildDeveloperInstructions;
			const render = vi.spyOn(localBackend, "buildDeveloperInstructions").mockImplementation(async (...args) => {
				const result = await build.apply(localBackend, args);
				if (result?.includes("REFUSED-LATER-SUMMARY")) active = false;
				return result;
			});
			await refreshMemoryToolDeveloperInstructionsCacheAfterStartup(
				advised,
				tempDir.path(),
				tempDir.path(),
				advised.settings,
				() => active,
			);
			expect(active).toBe(false);
			render.mockRestore();
			const target = await targetSessionFile();
			vi.spyOn(SessionAdvisors.prototype, "restoreCost").mockImplementationOnce(() => {
				throw new Error("no-clear switch failure");
			});
			await expect(advised.switchSession(target)).rejects.toThrow("no-clear switch failure");
			expect(advised.systemPrompt).toEqual(before);
			expect(rebuiltAdvisorPrompt(advised)).toBe(beforeAdvisor);
			await advised.refreshBaseSystemPrompt();
			expect(advised.systemPrompt).toEqual(before);
			const view = await buildMemoryToolDeveloperInstructions(
				tempDir.path(),
				tempDir.path(),
				advised.settings,
				advised,
			);
			expect(view ?? "").not.toContain("REFUSED-LATER-SUMMARY");
			expect(view ?? "").not.toContain("LATER-LESSON");
			if (initial === "nonempty") expect(view).toContain("SOURCE-FIRST-LESSON");
			else expect(view).toBeUndefined();
		},
	);

	// Failure mode: a startup adoption that lands after a `before_agent_start` override committed, but before the primary
	// call captured the prompt, changes the memory of a request already built from the override.
	it("rejects startup adoption after an override commits but before the primary prompt is captured", async () => {
		tempDir = TempDir.createSync("@pi-memory-override-before-capture-");
		const requests = captureMemoryRequests();
		vi.spyOn(localBackend, "start").mockImplementation(() => {});
		await saveLearnedLesson(tempDir.path(), tempDir.path(), { content: "FIRST-REQUEST-LESSON" });
		const override: ExtensionFactory = pi => {
			pi.on("before_agent_start", async event => ({
				systemPrompt: [...event.systemPrompt, "PRESERVE-TURN-OVERRIDE"],
			}));
		};
		const advised = await createAdvisedSession("local", undefined, undefined, {}, [override]);
		session = advised;
		// An advisor review is a request of its own; only the session's primary requests are counted here.
		advised.setAdvisorEnabled(false);
		const entered = Promise.withResolvers<void>();
		const release = Promise.withResolvers<void>();
		const detach = advised.agent.addBeforeModelCallHook(async () => {
			entered.resolve();
			await release.promise;
		});
		const turn = advised.prompt("First request.");
		try {
			await Promise.race([
				entered.promise,
				turn.then(() => {
					throw new Error("The primary request did not reach its capture checkpoint");
				}),
			]);
			expect(advised.agent.state.systemPrompt).toContain("PRESERVE-TURN-OVERRIDE");
			expect(advised.isStreaming).toBe(true);
			expect(requests).toHaveLength(0);
			await Bun.write(summaryFile(), "REJECTED-IN-FLIGHT-STARTUP");
			await refreshMemoryToolDeveloperInstructionsCacheAfterStartup(
				advised,
				tempDir.path(),
				tempDir.path(),
				advised.settings,
				() => true,
			);
		} finally {
			release.resolve();
			detach();
			await turn;
		}
		await advised.prompt("Second request.");
		expect(requests).toHaveLength(2);
		for (const request of requests) {
			expect(request).toContain("FIRST-REQUEST-LESSON");
			expect(request).toContain("PRESERVE-TURN-OVERRIDE");
			expect(request).not.toContain("REJECTED-IN-FLIGHT-STARTUP");
		}
		expect(JSON.stringify(advised.sessionManager.getBranch())).not.toContain("REJECTED-IN-FLIGHT-STARTUP");
	});

	// Failure mode: a clear between an override's commit and its send leaves the override carrying cleared memory, or the
	// repair drops an override it cannot rebase and sends the turn without the extension's policy.
	it.each(["append", "opaque"] as const)(
		"repairs or refuses a stale %s active override without silently dropping it",
		async kind => {
			tempDir = TempDir.createSync("@pi-memory-stale-override-");
			const requests = captureMemoryRequests();
			vi.spyOn(localBackend, "start").mockImplementation(() => {});
			await Bun.write(summaryFile(), "CLEARED-OVERRIDE-MEMORY");
			let clearDuringHook: (() => Promise<void>) | undefined;
			const override: ExtensionFactory = pi => {
				pi.on("before_agent_start", async event => {
					const clear = clearDuringHook;
					if (!clear) return undefined;
					clearDuringHook = undefined;
					await clear();
					return {
						systemPrompt:
							kind === "append"
								? [...event.systemPrompt, "KEEP-OVERRIDE"]
								: [`${event.systemPrompt.join("\n")}\nKEEP-OVERRIDE`],
					};
				});
			};
			const advised = await createAdvisedSession("local", SessionManager.inMemory(tempDir.path()), undefined, {}, [
				override,
			]);
			session = advised;
			advised.setAdvisorEnabled(false);
			clearDuringHook = () => localBackend.clear(tempDir.path(), tempDir.path(), advised);
			const outcome = await outcomeOf(advised.prompt("Request with an override."));
			if (kind === "append") {
				// The override holds the base as one run of blocks: it is rebased onto the repaired base.
				expect(requests).toHaveLength(1);
				expect(outcome).toBeUndefined();
				expect(requests[0]).toContain("KEEP-OVERRIDE");
				expect(requests[0]).not.toContain("CLEARED-OVERRIDE-MEMORY");
			} else {
				// An override that rewrote the base cannot be rebased: its turn is refused, not sent without it.
				expect(requests).toHaveLength(0);
				expectMemoryRefusal(outcome, advised);
			}
			await advised.prompt("Recover without an override.", { origin: "outside" });
			expect(requests.at(-1)).not.toContain("CLEARED-OVERRIDE-MEMORY");
			expect(requests.at(-1)).not.toContain("KEEP-OVERRIDE");
		},
	);

	// Failure mode: a request the barrier refused while memory repair fails still goes out, sends the cleared prompt, or
	// the consumer never recovers once memory is republished.
	it.each(["primary", "wake", "ephemeral", "continuation", "handoff", "compaction"] as const)(
		"refuses a %s request while memory repair fails, then sends only the repaired prompt",
		async lane => {
			tempDir = TempDir.createSync("@pi-memory-consumer-admission-");
			const requests = captureMemoryRequests();
			vi.spyOn(localBackend, "start").mockImplementation(() => {});
			await Bun.write(summaryFile(), "CLEARED-CONSUMER-MEMORY");
			const advised = await createAdvisedSession("local", undefined, undefined, {
				"compaction.enabled": true,
				"compaction.methodOrder": ["soft"],
				"compaction.keepRecentTokens": 1,
				"compaction.autoContinue": false,
				"compaction.asyncEnabled": false,
				"compaction.handoffSaveToDisk": false,
				"retry.enabled": false,
			});
			session = advised;
			advised.setAdvisorEnabled(false);
			await advised.prompt("Establish the source branch.");
			await advised.prompt("Leave a second turn to summarize.");
			requests.length = 0;
			await localBackend.clear(tempDir.path(), tempDir.path(), advised);
			const repair = failingRepair();
			repair.failing = true;
			const consume = (): Promise<unknown> => {
				switch (lane) {
					case "primary":
						return advised.prompt("Primary request after clear.");
					case "wake":
						return advised.sendCustomMessage(
							{
								customType: "memory-recovery-wake",
								content: "Wake after clear.",
								display: false,
								attribution: "agent",
							},
							{ triggerTurn: true },
						);
					case "ephemeral":
						return advised.runEphemeralTurn({ promptText: "Side request after clear.", tools: false });
					case "continuation":
						return advised.resume();
					case "handoff":
						return advised.handoff();
					case "compaction":
						return advised.compact();
				}
			};
			const outcome = await outcomeOf(consume());
			expect(requests).toHaveLength(0);
			expectMemoryRefusal(outcome, advised);
			repair.failing = false;
			await consume();
			expect(requests.length).toBeGreaterThan(0);
			for (const request of requests) expect(request).not.toContain("CLEARED-CONSUMER-MEMORY");
		},
	);

	// Failure mode: a follow-up queued behind a running turn is refused at delivery, goes back to its queue, and the
	// settle drain reclaims it at once, refusing it again and again; or the refused follow-up is lost.
	it("refuses a queued follow-up once while repair fails, keeps it queued, then delivers it", async () => {
		tempDir = TempDir.createSync("@pi-memory-queued-follow-up-");
		const live: { session?: AgentSession } = {};
		const repair = failingRepair();
		let clearOnSend = true;
		const requests = captureMemoryRequests({
			respond: async () => {
				const advised = live.session;
				if (!clearOnSend || !advised) return undefined;
				clearOnSend = false;
				// The running turn's request went out before the clear; its follow-up is queued behind it.
				await localBackend.clear(tempDir.path(), tempDir.path(), advised);
				repair.failing = true;
				await advised.followUp("Queued follow-up after the clear.");
				return undefined;
			},
		});
		vi.spyOn(localBackend, "start").mockImplementation(() => {});
		await Bun.write(summaryFile(), "CLEARED-QUEUED-MEMORY");
		const advised = await createAdvisedSession("local", SessionManager.inMemory(tempDir.path()));
		session = advised;
		live.session = advised;
		advised.setAdvisorEnabled(false);
		await advised.prompt("Running turn.");
		await advised.waitForIdle();
		expect(requests).toHaveLength(1);
		expect(repair.refused).toBe(1);
		expect(advised.agent.hasQueuedMessages()).toBe(true);
		repair.failing = false;
		await advised.followUp("Resume after publication.", undefined, { origin: "outside" });
		await advised.waitForIdle();
		const delivered = requests.slice(1);
		expect(delivered.length).toBeGreaterThan(0);
		for (const request of delivered) expect(request).not.toContain("CLEARED-QUEUED-MEMORY");
		expect(delivered.join("\n")).toContain("Queued follow-up after the clear.");
		expect(advised.agent.hasQueuedMessages()).toBe(false);
	});

	/** How many user messages of the transcript carry `text`: a queued input delivered once is there once. */
	function deliveries(advised: AgentSession, text: string): number {
		return userTextsIn(advised.messages).filter(each => each.includes(text)).length;
	}

	/** Text of a steer typed while a model call streams, which the call's live steering prepares at once. */
	const LIVE_STEER = "Steer typed while the call streams.";

	// A steer typed while the model call streams is prepared at once for the call's live steering, and memory refuses
	// it: that refusal ends the run's request there. Whatever the call returns afterwards (a provider error, an answer
	// or a tool call), the run ends with memory's refusal, before any recovery, tool or later request, and the call
	// itself is stopped. The steer stays queued until the next explicit request takes it, once. Failure mode: the
	// refusal reaches the run's record only; the call goes on and the run acts on what it returns: it ends on the
	// provider's error or on the answer, or runs the tool and asks memory again for the next call.
	it.each(["error", "stop", "toolUse"] as const)(
		"ends a run on memory's refusal of a steer its call prepared live, whatever the call returns after (%s)",
		async outcome => {
			tempDir = TempDir.createSync("@pi-memory-live-steer-");
			useOwnCredentials();
			const notes = tempDir.join("notes.txt");
			await Bun.write(notes, "LIVE-STEER-TOOL-OUTPUT");
			const repair = failingRepair("socket hang up");
			const requests: string[] = [];
			const opened = Promise.withResolvers<void>();
			let callStopped: boolean | undefined;
			const returned: Record<typeof outcome, MockResponse> = {
				error: { stopReason: "error", errorMessage: "503 Service Unavailable: upstream connect error" },
				stop: { content: ["Answer the call gave after the steer."] },
				toolUse: { content: [{ type: "toolCall", name: "read", arguments: { path: notes } }] },
			};
			const later = createMockModel({ handler: { content: ["Answer after the refusal."] } });
			let calls = 0;
			const factory = settingsStream.createSettingsAwareStreamFn;
			vi.spyOn(settingsStream, "createSettingsAwareStreamFn").mockImplementation((settings, _base, slow) =>
				factory(
					settings,
					async (model, context, options) => {
						await dispatchWhenOpen(options?.beforeDispatch, options?.signal, () => {
							reportDispatch(options?.beforeDispatch);
							requests.push(JSON.stringify(context));
						});
						if (++calls > 1) return later.stream(model, context, options);
						opened.resolve();
						const steering = options?.liveSteering;
						const signal = options?.signal;
						if (!steering || !signal) throw new Error("Expected the call to offer live steering");
						await steering.wait(signal);
						// The steer's preparation runs inside the claim, and memory refuses it there.
						await steering.claim(signal);
						callStopped = signal.aborted;
						return createMockModel({ responses: [returned[outcome]] }).stream(model, context, options);
					},
					slow,
				),
			);
			vi.spyOn(localBackend, "start").mockImplementation(() => {});
			await Bun.write(summaryFile(), "CLEARED-LIVE-STEER-MEMORY");
			const advised = await createAdvisedSession("local", SessionManager.inMemory(tempDir.path()), undefined, {
				...retryFallbackSettings(),
				"providers.openaiLiveSteering": true,
			});
			session = advised;
			advised.setAdvisorEnabled(false);
			let retryStarts = 0;
			advised.subscribe(event => {
				if (event.type === "auto_retry_start") retryStarts++;
			});
			const running = outcomeOf(advised.prompt("Running turn."));
			await opened.promise;
			await localBackend.clear(tempDir.path(), tempDir.path(), advised);
			repair.failing = true;
			await advised.steer(LIVE_STEER);
			await running;
			await advised.waitForIdle();

			expect({
				requests: requests.length,
				repairs: repair.refused,
				retryStarts,
				model: advised.model?.id,
				toolRan: advised.messages.some(
					message =>
						message.role === "toolResult" && JSON.stringify(message.content).includes("LIVE-STEER-TOOL-OUTPUT"),
				),
				refused: isMemoryRefusal(advised.messages.findLast(message => message.role === "assistant")),
				callStopped,
				queued: advised.getQueuedMessages().steering,
			}).toEqual({
				requests: 1,
				repairs: 1,
				retryStarts: 0,
				model: model.id,
				toolRan: false,
				refused: true,
				callStopped: true,
				queued: [LIVE_STEER],
			});

			repair.failing = false;
			await advised.prompt("Explicit request after the refusal.", { origin: "outside" });
			await advised.waitForIdle();
			expect({ delivered: deliveries(advised, LIVE_STEER), queued: advised.getQueuedMessages().steering }).toEqual({
				delivered: 1,
				queued: [],
			});
			// The running turn's request went out before the clear; every request after it carries the repaired memory.
			for (const request of requests.slice(1)) expect(request).not.toContain("CLEARED-LIVE-STEER-MEMORY");
		},
	);

	/**
	 * Start a live queued preparation, but keep its real memory render parked while the provider completes.
	 * The consumer then parks in result() or the assistant transform, on either terminal-event or trailing-result paths,
	 * or, with "approval", in the approval hook of the tool call the committed response made.
	 */
	async function refusalDuringCompletion(
		ending: "terminal" | "trailing",
		waiting: "result" | "transform" | "quiet" | "approval",
		producer: "memory" | "string" | "undefined",
		order: "refusal first" | "cancellation first" | "ordinary delivery" = "refusal first",
	) {
		tempDir = TempDir.createSync("@pi-memory-finalization-refusal-");
		useOwnCredentials();
		const notes = tempDir.join("late-tool.txt");
		const marker = "LATE-FINALIZATION-TOOL-EXECUTED";
		await Bun.write(notes, marker);
		const repair = controlledRepair(producer === "memory" && order !== "ordinary delivery");
		const opened = Promise.withResolvers<void>();
		const entered = Promise.withResolvers<void>();
		const release = Promise.withResolvers<void>();
		const memoryRefusals: unknown[] = [];
		const dispatchRefusals: unknown[] = [];
		const requests: string[] = [];
		const counts = { transforms: 0, approvals: 0, executions: 0, retryStarts: 0 };
		const toolCallId = "late-finalization-read";
		let claiming: Promise<LiveSteerClaim | undefined> | undefined;
		let callOptions: Parameters<StreamFn>[2];
		let coreSignal: AbortSignal | undefined;
		let terminal: AssistantMessage | undefined;
		let quietResponse: { stream: AssistantMessageEventStream; message: AssistantMessage } | undefined;
		const refuse = publication.refuseMemoryRequest;
		vi.spyOn(publication, "refuseMemoryRequest").mockImplementation(record => {
			const value = refuse(record);
			memoryRefusals.push(value);
			return value;
		});
		const later = createMockModel({ handler: { content: ["Answer after finalization."] } });
		const factory = settingsStream.createSettingsAwareStreamFn;
		vi.spyOn(settingsStream, "createSettingsAwareStreamFn").mockImplementation((settings, _base, slow) =>
			factory(
				settings,
				async (streamModel, context, options) => {
					await dispatchWhenOpen(options?.beforeDispatch, options?.signal, () => {
						reportDispatch(options?.beforeDispatch);
						requests.push(JSON.stringify(context));
					});
					if (requests.length > 1) return later.stream(streamModel, context, options);
					callOptions = options;
					const live = options?.liveSteering;
					const signal = options?.signal;
					if (!live || !signal) throw new Error("Expected the primary call's live steering");
					opened.resolve();
					await live.wait(signal);
					claiming = live.claim(signal);
					await repair.parked.promise;
					const message: AssistantMessage = {
						role: "assistant",
						content: [{ type: "toolCall", id: toolCallId, name: "read", arguments: { path: notes } }],
						api: streamModel.api,
						provider: streamModel.provider,
						model: streamModel.id,
						stopReason: "toolUse",
						usage: {
							input: 1,
							output: 1,
							cacheRead: 0,
							cacheWrite: 0,
							totalTokens: 2,
							cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
						},
						timestamp: Date.now(),
					};
					const response = new AssistantMessageEventStream();
					if (waiting === "result") {
						// SDK cost metering reads result() eagerly. Gate only after the consumer has taken the iterator,
						// so this refusal lands after the loop's pre-result guard, not during SDK construction.
						let consuming = false;
						const iterate = response[Symbol.asyncIterator].bind(response);
						vi.spyOn(response, Symbol.asyncIterator).mockImplementation(() => {
							consuming = true;
							return iterate();
						});
						const result = response.result.bind(response);
						vi.spyOn(response, "result").mockImplementation(async () => {
							if (consuming) {
								entered.resolve();
								await release.promise;
							}
							return result();
						});
					}
					if (waiting === "quiet") {
						quietResponse = { stream: response, message };
						const addWaiter = response.waiting.push.bind(response.waiting);
						vi.spyOn(response.waiting, "push").mockImplementation((...waiters) => {
							entered.resolve();
							return addWaiter(...waiters);
						});
					} else if (ending === "terminal") {
						response.push({ type: "done", reason: "toolUse", message });
					} else {
						response.end(message);
					}
					return response;
				},
				slow,
			),
		);
		vi.spyOn(localBackend, "start").mockImplementation(() => {});
		await Bun.write(summaryFile(), "CLEARED-FINALIZATION-MEMORY");
		const advised = await createAdvisedSession("local", SessionManager.inMemory(tempDir.path()), undefined, {
			...retryFallbackSettings(),
			"providers.openaiLiveSteering": true,
		});
		session = advised;
		advised.setAdvisorEnabled(false);
		advised.agent.addBeforeModelCallHook(signal => {
			coreSignal ??= signal;
		});
		const transform = advised.agent.transformAssistantMessage;
		advised.agent.transformAssistantMessage = async (message, signal) => {
			if (message.content.some(part => part.type === "toolCall" && part.id === toolCallId)) {
				counts.transforms++;
				if (waiting === "transform") {
					entered.resolve();
					await release.promise;
				}
			}
			await transform?.(message, signal);
		};
		const approve = advised.agent.beforeToolCall;
		advised.agent.beforeToolCall = (context, signal) => {
			if (context.toolCall.id !== toolCallId) return approve?.(context, signal);
			counts.approvals++;
			if (waiting !== "approval") return approve?.(context, signal);
			// The response committed this call; its approval waits here while the refusal lands.
			entered.resolve();
			return release.promise.then(() => approve?.(context, signal));
		};
		advised.agent.subscribe(event => {
			if (event.type === "tool_execution_start" && event.toolCallId === toolCallId) counts.executions++;
			if (event.type === "agent_end" && !terminal) {
				const last = event.messages.findLast(message => message.role === "assistant");
				if (last?.role === "assistant") terminal = last;
			}
		});
		advised.subscribe(event => {
			if (event.type === "auto_retry_start") counts.retryStarts++;
		});
		const running = outcomeOf(advised.prompt("Wait for the live steering, then return a read call."));
		try {
			await opened.promise;
			await localBackend.clear(tempDir.path(), tempDir.path(), advised);
			repair.mode = "park";
			await advised.steer(LIVE_STEER);
			await entered.promise;
			const dispatchValue = producer === "string" ? "held during finalization" : undefined;
			if (producer !== "memory" && order !== "ordinary delivery") {
				const held = Promise.withResolvers<void>();
				const reject = Promise.withResolvers<void>();
				const refused = outcomeOf(
					dispatchWhenOpen(
						() => {
							held.resolve();
							return reject.promise;
						},
						callOptions?.signal,
						() => {
							throw new Error("A refused dispatch hold must not send");
						},
						undefined,
						value => {
							dispatchRefusals.push(value);
							callOptions?.liveSteering?.refuse?.();
							callOptions?.onDispatchRefusal?.(value);
						},
					),
				);
				await held.promise;
				if (order === "cancellation first") advised.agent.abort("cancelled before dispatch refusal");
				reject.reject(dispatchValue);
				await refused;
			} else if (order === "cancellation first") {
				advised.agent.abort("cancelled before memory refusal");
			}
			repair.late.resolve();
			const claim = await claiming;
			if (order === "ordinary delivery") claim?.accept();
			let settledWithoutProviderEvent: boolean | undefined;
			if (waiting === "quiet") {
				// Drain ready promise jobs without a timer or a provider event. End the silent fixture only afterwards
				// as a rescue, so a missing abort race fails the assertion rather than hanging this whole test file.
				await nextTurn();
				settledWithoutProviderEvent = terminal !== undefined;
				quietResponse?.stream.end(quietResponse.message);
			}
			release.resolve();
			await running;
			await advised.waitForIdle();
			return {
				counts,
				memoryRefusals,
				dispatchRefusals,
				original: producer === "memory" ? memoryRefusals[0] : dispatchValue,
				terminal,
				settledWithoutProviderEvent,
				providerAborted: callOptions?.signal?.aborted === true,
				coreAborted: coreSignal?.aborted === true,
				providerAbortReason: callOptions?.signal?.reason,
				coreAbortReason: coreSignal?.reason,
				requests: requests.length,
				toolRan: advised.messages.some(
					message =>
						message.role === "toolResult" &&
						message.toolCallId === toolCallId &&
						JSON.stringify(message.content).includes(marker),
				),
				// Each result the transcript pairs with the committed call, by its error flag.
				pairedResults: advised.messages.flatMap(message =>
					message.role === "toolResult" && message.toolCallId === toolCallId ? [message.isError] : [],
				),
				// The idle session the refusal left, and every request it sent, kept live for later turns.
				advised,
				requestLog: requests,
			};
		} finally {
			repair.late.resolve();
			release.resolve();
		}
	}

	describe.each([
		["terminal", "result"],
		["terminal", "transform"],
		["trailing", "result"],
		["trailing", "transform"],
	] as const)("%s completion awaiting %s", (ending, waiting) => {
		it.each([
			["real queued-memory Error", "memory"],
			["SDK dispatch string", "string"],
			["SDK dispatch undefined", "undefined"],
		] as const)("runs no later finalization work after a %s refusal", async (_name, producer) => {
			const result = await refusalDuringCompletion(ending, waiting, producer);
			expect(result.counts).toEqual({
				transforms: waiting === "result" ? 0 : 1,
				approvals: 0,
				executions: 0,
				retryStarts: 0,
			});
			expect({
				providerAborted: result.providerAborted,
				coreAborted: result.coreAborted,
				requests: result.requests,
				toolRan: result.toolRan,
			}).toEqual({ providerAborted: true, coreAborted: false, requests: 1, toolRan: false });
			if (producer === "memory") expect(result.memoryRefusals).toEqual([result.original]);
			else expect(result.dispatchRefusals).toStrictEqual([result.original]);
			expect(result.terminal).toMatchObject({
				stopReason: "error",
				errorMessage: result.original instanceof Error ? result.original.message : String(result.original),
			});
		});

		it("keeps a real memory repair cancelled before its failure a cancellation", async () => {
			const result = await refusalDuringCompletion(ending, waiting, "memory", "cancellation first");
			// A cancellation must not be recorded, projected, or announced as a later refusal.
			expect(result.memoryRefusals).toEqual([]);
			expect(result.dispatchRefusals).toEqual([]);
			expect(result.coreAbortReason).toBe("cancelled before memory refusal");
			expect(result.providerAbortReason).toBe("cancelled before memory refusal");
			expect(result.terminal?.stopReason).not.toBe("error");
			expect(result.counts.retryStarts).toBe(0);
			expect(result.coreAborted).toBe(true);
			expect(result.providerAborted).toBe(true);
		});

		it("keeps ordinary live preparation and approved tool delivery working", async () => {
			const result = await refusalDuringCompletion(ending, waiting, "memory", "ordinary delivery");
			expect(result.counts).toEqual({ transforms: 1, approvals: 1, executions: 1, retryStarts: 0 });
			expect(result.toolRan).toBe(true);
			expect(result.memoryRefusals).toEqual([]);
			expect(result.providerAborted).toBe(false);
		});
	});

	it.each([
		["terminal", "result", "string"],
		["trailing", "transform", "undefined"],
	] as const)(
		"keeps %s/%s SDK dispatch %s cancelled before hold rejection a cancellation",
		async (ending, waiting, producer) => {
			const result = await refusalDuringCompletion(ending, waiting, producer, "cancellation first");
			expect(result.dispatchRefusals).toEqual([]);
			expect(result.memoryRefusals).toEqual([]);
			expect(result.coreAbortReason).toBe("cancelled before dispatch refusal");
			expect(result.providerAbortReason).toBe("cancelled before dispatch refusal");
			expect(result.terminal?.stopReason).not.toBe("error");
			expect(result.counts.retryStarts).toBe(0);
			expect(result.coreAborted).toBe(true);
			expect(result.providerAborted).toBe(true);
		},
	);

	// The refusal lands after the response committed its tool call and before that call runs: here, while the call's
	// approval hook awaits. The committed call is answered unexecuted, so the transcript keeps its tool-use pairing,
	// and the run ends with the refusal. Failure mode: nothing reads the run's record between the call's preparation
	// and its dispatch, so the approved tool runs although the run's request already ended.
	describe.each(["terminal", "trailing"] as const)("%s completion awaiting the tool call's approval", ending => {
		it.each([
			["real queued-memory Error", "memory"],
			["SDK dispatch string", "string"],
			["SDK dispatch undefined", "undefined"],
		] as const)("runs no committed tool call after a %s refusal", async (_name, producer) => {
			const result = await refusalDuringCompletion(ending, "approval", producer);
			expect(result.toolRan).toBe(false);
			expect(result.pairedResults).toEqual([true]);
			expect({
				transforms: result.counts.transforms,
				approvals: result.counts.approvals,
				retryStarts: result.counts.retryStarts,
				requests: result.requests,
			}).toEqual({ transforms: 1, approvals: 1, retryStarts: 0, requests: 1 });
			if (producer === "memory") expect(result.memoryRefusals).toEqual([result.original]);
			else expect(result.dispatchRefusals).toStrictEqual([result.original]);
			expect(result.terminal).toMatchObject({
				stopReason: "error",
				errorMessage: result.original instanceof Error ? result.original.message : String(result.original),
			});
		});

		it.each([
			["real queued-memory repair", "memory", "cancelled before memory refusal"],
			["SDK dispatch string", "string", "cancelled before dispatch refusal"],
			["SDK dispatch undefined", "undefined", "cancelled before dispatch refusal"],
		] as const)("keeps a %s cancelled before its refusal a cancellation", async (_name, producer, reason) => {
			const result = await refusalDuringCompletion(ending, "approval", producer, "cancellation first");
			// A cancellation is not recorded, projected or announced as a refusal.
			expect(result.memoryRefusals).toEqual([]);
			expect(result.dispatchRefusals).toEqual([]);
			expect(result.coreAbortReason).toBe(reason);
			expect(result.terminal?.stopReason).not.toBe("error");
			expect(result.counts.retryStarts).toBe(0);
			expect(result.coreAborted).toBe(true);
		});

		it("keeps an approved tool call running when no preparation refused", async () => {
			const result = await refusalDuringCompletion(ending, "approval", "memory", "ordinary delivery");
			expect(result.counts).toEqual({ transforms: 1, approvals: 1, executions: 1, retryStarts: 0 });
			expect(result.toolRan).toBe(true);
			expect(result.pairedResults).toEqual([false]);
			expect(result.memoryRefusals).toEqual([]);
		});
	});

	it("settles a silent provider call on a real queued-memory refusal without another provider event", async () => {
		const result = await refusalDuringCompletion("terminal", "quiet", "memory");
		expect(result.settledWithoutProviderEvent).toBe(true);
		expect(result.counts).toEqual({ transforms: 0, approvals: 0, executions: 0, retryStarts: 0 });
		expect(result.memoryRefusals).toEqual([result.original]);
		expect(result.terminal).toMatchObject({
			stopReason: "error",
			errorMessage: result.original instanceof Error ? result.original.message : String(result.original),
		});
	});

	/** Text of a follow-up queued behind a running turn, which that turn's end prepares. */
	const QUEUED_FOLLOW_UP = "Follow-up queued behind the running turn.";

	/** In "park", hold one real memory render, then fail it unless `fail` is false. */
	function controlledRepair(fail = true) {
		const state = {
			mode: "pass" as "pass" | "park",
			repairs: 0,
			parked: Promise.withResolvers<void>(),
			late: Promise.withResolvers<void>(),
		};
		const build = localBackend.buildDeveloperInstructions;
		vi.spyOn(localBackend, "buildDeveloperInstructions").mockImplementation(async (...args) => {
			if (state.mode === "pass") return build.apply(localBackend, args);
			state.repairs++;
			state.mode = "pass";
			state.parked.resolve();
			await state.late.promise;
			if (fail) throw new Error("socket hang up");
			return build.apply(localBackend, args);
		});
		return state;
	}

	/** Calls `onRefusal` right after each memory refusal is made and recorded, before the producer throws it. */
	function afterMemoryRefusal(onRefusal: () => void): void {
		const refuse = publication.refuseMemoryRequest;
		vi.spyOn(publication, "refuseMemoryRequest").mockImplementation(record => {
			const refusal = refuse(record);
			onRefusal();
			return refusal;
		});
	}

	// Memory refuses a follow-up queued behind a running turn, prepared at that turn's end, and the user aborts the run
	// right after the refusal is recorded, before the preparation reads it. The refusal came first and stands: the
	// follow-up stays queued and withheld from the abort's drain and every automatic run, and the next explicit request
	// delivers it once. Twin (control): an abort while the repair waits, before memory refuses, is a cancellation, and
	// the follow-up is delivered as after any abort. Failure mode: the preparation reads the final cancellation first,
	// drops the recorded refusal and hands the follow-up back as an ordinary one; the abort's drain takes it at once and
	// memory refuses it a second time.
	it.each(["refusal first, abort second", "abort first, refusal second (control)"] as const)(
		"keeps a queued follow-up memory refused, %s",
		async order => {
			tempDir = TempDir.createSync("@pi-memory-queued-refusal-order-");
			const refusalFirst = order === "refusal first, abort second";
			const repair = controlledRepair();
			const live: { session?: AgentSession } = {};
			let aborting: Promise<void> | undefined;
			let clearOnSend = true;
			const requests = captureMemoryRequests({
				respond: async () => {
					const advised = live.session;
					if (!clearOnSend || !advised) return undefined;
					clearOnSend = false;
					await localBackend.clear(tempDir.path(), tempDir.path(), advised);
					repair.mode = "park";
					await advised.followUp(QUEUED_FOLLOW_UP);
					return undefined;
				},
			});
			if (refusalFirst) {
				afterMemoryRefusal(() => {
					aborting ??= live.session?.abort();
				});
			}
			vi.spyOn(localBackend, "start").mockImplementation(() => {});
			await Bun.write(summaryFile(), "CLEARED-REFUSAL-ORDER-MEMORY");
			const advised = await createAdvisedSession("local", SessionManager.inMemory(tempDir.path()));
			session = advised;
			live.session = advised;
			advised.setAdvisorEnabled(false);
			const running = outcomeOf(advised.prompt("Running turn."));
			await repair.parked.promise;
			if (!refusalFirst) aborting = advised.abort();
			repair.late.resolve();
			await running;
			await aborting;
			await advised.waitForIdle();

			expect({
				repairs: repair.repairs,
				requests: requests.length,
				delivered: deliveries(advised, QUEUED_FOLLOW_UP),
				queued: advised.getQueuedMessages().followUp,
			}).toEqual(
				refusalFirst
					? { repairs: 1, requests: 1, delivered: 0, queued: [QUEUED_FOLLOW_UP] }
					: { repairs: 1, requests: 2, delivered: 1, queued: [] },
			);

			repair.mode = "pass";
			await advised.prompt("Explicit request after the refusal.", { origin: "outside" });
			await advised.waitForIdle();
			expect({
				delivered: deliveries(advised, QUEUED_FOLLOW_UP),
				queued: advised.getQueuedMessages().followUp,
			}).toEqual({
				delivered: 1,
				queued: [],
			});
		},
	);

	function queueInput(advised: AgentSession, kind: "steer" | "followUp", text: string): Promise<void> {
		return kind === "steer" ? advised.steer(text) : advised.followUp(text);
	}

	/** Starts a turn that clears memory and queues `text` on its first send, then fails the queued input's repair. */
	async function startRefusedInput(
		kind: "steer" | "followUp",
		text: string,
		options: {
			repair?: { failing: boolean; refused: number };
			live?: { session?: AgentSession };
			summary?: string;
		} = {},
	) {
		const repair = options.repair ?? failingRepair("socket hang up");
		const live = options.live ?? {};
		let clearOnSend = true;
		const requests = captureMemoryRequests({
			respond: async () => {
				const advised = live.session;
				if (!clearOnSend || !advised) return undefined;
				clearOnSend = false;
				await localBackend.clear(tempDir.path(), tempDir.path(), advised);
				repair.failing = true;
				await queueInput(advised, kind, text);
				return undefined;
			},
		});
		vi.spyOn(localBackend, "start").mockImplementation(() => {});
		if (options.summary !== undefined) await Bun.write(summaryFile(), options.summary);
		const advised = await createAdvisedSession("local", SessionManager.inMemory(tempDir.path()));
		session = advised;
		live.session = advised;
		advised.setAdvisorEnabled(false);
		const running = outcomeOf(advised.prompt("Running turn."));
		return { advised, requests, running, repair };
	}

	/** Waits for the queued input's refusal, then republishes memory for the next request. */
	async function retainRefusedInput(kind: "steer" | "followUp", text: string) {
		const { advised, requests, running, repair } = await startRefusedInput(kind, text, {
			summary: "CLEARED-RETAINED-MEMORY",
		});
		await running;
		await advised.waitForIdle();
		// Precondition: the first turn's request went out, and memory refused the queued input once.
		expect({ requests: requests.length, repairs: repair.refused }).toEqual({ requests: 1, repairs: 1 });
		repair.failing = false;
		return { advised, requests };
	}

	/** The queue `kind` input waits in: a refused steer or follow-up, and a promoted follow-up, which is a steer. */
	function queuedOf(advised: AgentSession, queue: "steering" | "followUp"): readonly string[] {
		const queued = advised.getQueuedMessages();
		return queue === "steering" ? queued.steering : queued.followUp;
	}

	/** Text of an agent's notice queued after the refusal: input unrelated to the refused request. */
	const UNRELATED_NOTICE = "UNRELATED-AGENT-NOTICE";

	/** A run the session starts on its own after the refusal, or a queue edit; none of them is an explicit request. */
	const automaticRoutes = {
		"a peer's IRC message wakes it": async (advised: AgentSession) => {
			await advised.deliverIrcMessage({
				id: "irc-after-refusal",
				from: "peer",
				to: "me",
				body: "Peer message after the refusal.",
				ts: Date.now(),
			});
		},
		"an idle background delivery starts it": async (advised: AgentSession) => {
			const kind = "retained-input-delivery";
			advised.yieldQueue.register<string>(kind, {
				build: entries => ({
					role: "custom",
					customType: kind,
					content: entries.join("\n"),
					display: true,
					attribution: "agent",
					timestamp: Date.now(),
				}),
				// A background job's result: outside input, which starts a turn of its own after a refused run.
				outside: true,
			});
			await advised.yieldQueue.enqueueWithReceipt(kind, "Background result after the refusal.");
		},
		"an agent's unrelated notice starts it": async (advised: AgentSession) => {
			await advised.sendCustomMessage(
				{ customType: "retained-unrelated", content: UNRELATED_NOTICE, display: false, attribution: "agent" },
				{ triggerTurn: true },
			);
		},
	};

	// Memory's refusal of a queued steer or follow-up ends the request that prepared it. The input stays queued and
	// shown, but a run the session starts on its own afterwards (a peer's IRC wake, an idle background delivery, an
	// agent's notice) does not carry it, whatever memory now admits; that run carries its own input. The next explicit
	// request delivers the refused input once. Failure mode: only the settle drain is blocked, so the first automatic
	// run's steering or follow-up poll takes the refused input and sends it without any request for it.
	it.each([
		["steer", "a peer's IRC message wakes it"],
		["steer", "an idle background delivery starts it"],
		["steer", "an agent's unrelated notice starts it"],
		["followUp", "a peer's IRC message wakes it"],
		["followUp", "an idle background delivery starts it"],
		["followUp", "an agent's unrelated notice starts it"],
	] as const)("withholds a refused queued %s from the run the session starts when %s", async (kind, route) => {
		tempDir = TempDir.createSync("@pi-memory-retained-input-");
		const text = `REFUSED-QUEUED-${kind.toUpperCase()}`;
		const queue = kind === "steer" ? "steering" : "followUp";
		const { advised, requests } = await retainRefusedInput(kind, text);

		await automaticRoutes[route](advised);
		await advised.waitForIdle();
		const automatic = requests.slice(1);
		// An agent's notice after the refused run is held as a pending next-turn message: no model call starts for it.
		const held = route === "an agent's unrelated notice starts it";
		expect({
			started: automatic.length > 0,
			carried: automatic.some(request => request.includes(text)),
			queued: queuedOf(advised, queue),
		}).toEqual({ started: !held, carried: false, queued: [text] });

		const explicitFrom = requests.length;
		await advised.prompt("Explicit request after the automatic run.", { origin: "outside" });
		await advised.waitForIdle();
		expect({ delivered: deliveries(advised, text), queued: queuedOf(advised, queue) }).toEqual({
			delivered: 1,
			queued: [],
		});
		if (held) {
			// The explicit request's run carries the held notice and the refused input (a follow-up comes in a later
			// request of that run); its last request holds each once.
			const explicit = requests.length > explicitFrom ? (requests.at(-1) ?? "") : "";
			expect({
				notice: explicit.split(UNRELATED_NOTICE).length - 1,
				refused: explicit.split(text).length - 1,
			}).toEqual({ notice: 1, refused: 1 });
		}
	});

	it.each(
		(
			[
				["steer", "ordinary", "a peer's IRC message wakes it"],
				["steer", "ordinary", "an idle background delivery starts it"],
				["followUp", "ordinary", "a peer's IRC message wakes it"],
				["followUp", "ordinary", "an idle background delivery starts it"],
				["steer", "prewalk", "a peer's IRC message wakes it"],
				["steer", "prewalk", "an idle background delivery starts it"],
				["followUp", "prewalk", "a peer's IRC message wakes it"],
				["followUp", "prewalk", "an idle background delivery starts it"],
			] as const
		).flatMap(row =>
			(["pre-model memory admission", "staged refresh"] as const).map(boundary => [...row, boundary] as const),
		),
	)(
		"withholds the exact tagged %s batch with %s preparation when %s after %s refuses",
		async (kind, preparationKind, route, boundary) => {
			const prewalk = preparationKind === "prewalk";
			tempDir = TempDir.createSync("@pi-memory-staged-refresh-cohort-");
			const repair = controlledRepair();
			const opened = Promise.withResolvers<void>();
			const finishFirst = Promise.withResolvers<void>();
			const refreshedRefusal = Promise.withResolvers<unknown>();
			let first = true;
			const requests = captureMemoryRequests({
				respond: async () => {
					if (!first) return undefined;
					first = false;
					opened.resolve();
					await finishFirst.promise;
					return undefined;
				},
			});
			vi.spyOn(localBackend, "start").mockImplementation(() => {});
			if (prewalk) {
				vi.spyOn(autoPrewalk, "classifyAutoPrewalk").mockResolvedValue({
					route: "prewalk",
					probabilities: { prewalk: 0.9, primary: 0.07, direct: 0.03 },
					confidence: 0.9,
					arm: true,
				});
			}
			await Bun.write(summaryFile(), "MEMORY-BEFORE-STAGED-REFRESH");
			const advised = await createAdvisedSession("local", SessionManager.inMemory(tempDir.path()), undefined, {
				"prewalk.auto": prewalk ? "on" : "off",
				"prewalk.enabled": false,
				modelRoles: { smol: `${model.provider}/${model.id}` },
			});
			session = advised;
			advised.setAdvisorEnabled(false);
			advised.agent.setSteeringMode("all");
			advised.agent.setFollowUpMode("all");
			const queue = kind === "steer" ? "steering" : "followUp";
			const texts = ["STAGED-REFRESH-COHORT-FIRST", "STAGED-REFRESH-COHORT-SECOND"];
			const prepare = advised.agent.prepareQueuedMessages;
			if (!prepare) throw new Error("Expected real queued preparation");
			let invalidated = false;
			let cohort: readonly AgentMessage[] = [];
			advised.agent.prepareQueuedMessages = async (messages, signal, preparedQueue) => {
				const preparation = await prepare(messages, signal, preparedQueue);
				if (invalidated || preparedQueue !== queue) return preparation;
				invalidated = true;
				cohort = [...messages];
				expect(preparation?.inputContext?.initial.isCurrent()).toBe(true);
				// Invalidate the successful preparation. The two rows arm the failed repair on opposite sides
				// of the existing memory-admission hook, so only the later row reaches the staged callback.
				await localBackend.clear(tempDir.path(), tempDir.path(), advised);
				await Bun.write(summaryFile(), "MEMORY-INVALIDATING-STAGED-REFRESH");
				await advised.refreshBaseSystemPrompt();
				expect(preparation?.inputContext?.initial.isCurrent()).toBe(false);
				if (boundary === "pre-model memory admission") {
					await localBackend.clear(tempDir.path(), tempDir.path(), advised);
					repair.mode = "park";
					return preparation;
				}
				const inputContext = preparation?.inputContext;
				if (!inputContext) throw new Error("Expected the real tagged input context");
				return {
					...preparation,
					inputContext: {
						...inputContext,
						prepare: async (...args) => {
							try {
								return await inputContext.prepare(...args);
							} catch (error) {
								refreshedRefusal.resolve(error);
								throw error;
							}
						},
					},
				};
			};
			let armRefresh = boundary === "staged refresh";
			const removeLastHook = advised.agent.addBeforeModelCallHook(async (_signal, context) => {
				if (!armRefresh || !invalidated || !context.messages.some(message => cohort.includes(message))) return;
				armRefresh = false;
				// The session's earlier prepareMemoryRequest hook has succeeded. The loop composes staged
				// input immediately after these hooks, so the real refresh now owns the failed repair.
				await localBackend.clear(tempDir.path(), tempDir.path(), advised);
				repair.mode = "park";
			});
			const running = outcomeOf(advised.prompt("Running task before tagged input."));
			try {
				await opened.promise;
				for (const [index, text] of texts.entries()) {
					await advised.prompt(text, { tag: `refresh-${index}`, streamingBehavior: kind });
				}
				finishFirst.resolve();
				await repair.parked.promise;
				repair.late.resolve();
				await running;
				await advised.waitForIdle();
				if (boundary === "staged refresh") {
					expect(await refreshedRefusal.promise).toMatchObject({ name: "MemoryPublicationError" });
				}
				const pendingBeforeWake =
					queue === "steering" ? advised.agent.peekSteeringQueue() : advised.agent.peekFollowUpQueue();
				const beforeWake = {
					queued: [...queuedOf(advised, queue)],
					eligible: advised.agent.hasDeliverableQueuedMessages(),
					sameCohort:
						cohort.length === 2 && cohort.every((message, index) => pendingBeforeWake[index] === message),
				};
				const requestsBeforeWake = requests.length;
				await automaticRoutes[route](advised);
				await advised.waitForIdle();
				const pendingAfterWake =
					queue === "steering" ? advised.agent.peekSteeringQueue() : advised.agent.peekFollowUpQueue();
				expect({
					beforeWake,
					queued: queuedOf(advised, queue),
					eligible: advised.agent.hasDeliverableQueuedMessages(),
					sameCohort: cohort.every((message, index) => pendingAfterWake[index] === message),
					automaticDelivery: requests
						.slice(requestsBeforeWake)
						.some(request => texts.some(text => request.includes(text))),
					delivered: texts.map(text => deliveries(advised, text)),
				}).toEqual({
					beforeWake: { queued: texts, eligible: false, sameCohort: true },
					queued: texts,
					eligible: false,
					sameCohort: true,
					automaticDelivery: false,
					delivered: [0, 0],
				});

				await advised.prompt("Explicit request releases the refreshed cohort.", { origin: "outside" });
				await advised.waitForIdle();
				expect({
					queued: queuedOf(advised, queue),
					delivered: texts.map(text => deliveries(advised, text)),
				}).toEqual({
					queued: [],
					delivered: [1, 1],
				});
			} finally {
				finishFirst.resolve();
				repair.late.resolve();
				removeLastHook();
				await running;
			}
		},
	);

	/** Text of the background result {@link automaticRoutes}' idle delivery sends. */
	const BACKGROUND_RESULT = "Background result after the refusal.";

	/** Whether the background result reached the transcript, whether a turn took it or it was folded in without one. */
	function backgroundRecorded(advised: AgentSession): boolean {
		return advised.messages.some(
			message =>
				message.role === "custom" &&
				message.customType === "retained-input-delivery" &&
				JSON.stringify(message.content).includes(BACKGROUND_RESULT),
		);
	}

	/** An idle session holding only input a refusal withheld: a live-prepared steer, or a queued follow-up. */
	async function idleWithWithheldInput(input: "live steer" | "queued follow-up") {
		if (input === "live steer") {
			// Memory refused the steer the call's live steering prepared; the agent withholds it (`onSteeringRefused`).
			const { advised, requestLog } = await refusalDuringCompletion("terminal", "result", "memory");
			return { advised, requests: requestLog, text: LIVE_STEER };
		}
		tempDir = TempDir.createSync("@pi-memory-withheld-idle-esc-");
		const text = "REFUSED-FOLLOW-UP-BEFORE-IDLE-ESC";
		const { advised, requests } = await retainRefusedInput("followUp", text);
		return { advised, requests, text };
	}

	// An Esc on an idle session whose only queued input is input a refusal withheld stops nothing: no run would take
	// that input. It latches no auto-resume suppression, so a later background delivery starts its own turn, and that
	// turn does not carry the withheld input. Failure mode: the latch reads retained presence, so that idle Esc latches
	// and every later background delivery is folded into context without a turn until the next prompt.
	it.each(["live steer", "queued follow-up"] as const)(
		"lets a background delivery start a turn after an idle Esc that leaves a withheld %s queued",
		async input => {
			const { advised, requests, text } = await idleWithWithheldInput(input);
			const queue = input === "live steer" ? "steering" : "followUp";
			// Precondition: the session is idle, and the withheld input is all it has queued.
			expect({
				streaming: advised.isStreaming,
				steering: queuedOf(advised, "steering"),
				followUp: queuedOf(advised, "followUp"),
			}).toEqual({
				streaming: false,
				steering: queue === "steering" ? [text] : [],
				followUp: queue === "followUp" ? [text] : [],
			});
			const before = requests.length;

			await advised.abort({ reason: USER_INTERRUPT_LABEL });
			await automaticRoutes["an idle background delivery starts it"](advised);
			await advised.waitForIdle();
			const after = requests.slice(before);
			expect({
				started: after.some(request => request.includes(BACKGROUND_RESULT)),
				carried: after.some(request => request.includes(text)),
				queued: queuedOf(advised, queue),
			}).toEqual({ started: true, carried: false, queued: [text] });

			await advised.prompt("Explicit request after the background turn.", { origin: "outside" });
			await advised.waitForIdle();
			expect({ delivered: deliveries(advised, text), queued: queuedOf(advised, queue) }).toEqual({
				delivered: 1,
				queued: [],
			});
		},
	);

	// Controls: an Esc that stops something still latches, and a background delivery after it is folded into context
	// without a turn. Here the Esc either leaves deliverable input queued on an idle session or stops a streaming run.
	it("folds a background delivery after an idle Esc that leaves deliverable input queued (control)", async () => {
		tempDir = TempDir.createSync("@pi-memory-deliverable-idle-esc-");
		const requests = captureMemoryRequests();
		vi.spyOn(localBackend, "start").mockImplementation(() => {});
		const advised = await createAdvisedSession("local", SessionManager.inMemory(tempDir.path()));
		session = advised;
		advised.setAdvisorEnabled(false);
		await advised.prompt("First turn.");
		await advised.waitForIdle();
		const text = "DELIVERABLE-FOLLOW-UP-BEFORE-IDLE-ESC";
		// Queued without starting a run; the Esc comes in the same synchronous step, before any drain the queue schedules.
		advised.agent.followUp({ role: "user", content: [{ type: "text", text }], timestamp: Date.now() });
		const before = requests.length;
		await advised.abort({ reason: USER_INTERRUPT_LABEL });
		await automaticRoutes["an idle background delivery starts it"](advised);
		await advised.waitForIdle();
		expect({
			started: requests.length > before,
			recorded: backgroundRecorded(advised),
			queued: queuedOf(advised, "followUp"),
		}).toEqual({ started: false, recorded: true, queued: [text] });
	});

	it("folds a background delivery after an Esc that stops a streaming run (control)", async () => {
		tempDir = TempDir.createSync("@pi-memory-streaming-esc-");
		const streaming = Promise.withResolvers<void>();
		const hold = Promise.withResolvers<void>();
		let first = true;
		const requests = captureMemoryRequests({
			respond: async () => {
				if (!first) return undefined;
				first = false;
				streaming.resolve();
				await hold.promise;
				return undefined;
			},
		});
		vi.spyOn(localBackend, "start").mockImplementation(() => {});
		const advised = await createAdvisedSession("local", SessionManager.inMemory(tempDir.path()));
		session = advised;
		advised.setAdvisorEnabled(false);
		const running = outcomeOf(advised.prompt("Running turn."));
		try {
			await streaming.promise;
			expect(advised.isStreaming).toBe(true);
			const aborting = advised.abort({ reason: USER_INTERRUPT_LABEL });
			hold.resolve();
			await aborting;
			await running;
			await advised.waitForIdle();
		} finally {
			hold.resolve();
		}
		const before = requests.length;
		await automaticRoutes["an idle background delivery starts it"](advised);
		await advised.waitForIdle();
		expect({ started: requests.length > before, recorded: backgroundRecorded(advised) }).toEqual({
			started: false,
			recorded: true,
		});
	});

	it.each(["steer", "followUp"] as const)("keeps a refused queued %s out of a direct continuation", async kind => {
		tempDir = TempDir.createSync("@pi-memory-refused-continuation-");
		const text = `REFUSED-CONTINUATION-${kind}`;
		const queue = kind === "steer" ? "steering" : "followUp";
		const { advised, requests } = await retainRefusedInput(kind, text);

		await outcomeOf(advised.agent.continue());
		await advised.waitForIdle();
		expect({ requests: requests.length, queued: queuedOf(advised, queue) }).toEqual({
			requests: 1,
			queued: [text],
		});

		await advised.prompt("Explicit request after the continuation.", { origin: "outside" });
		await advised.waitForIdle();
		expect({ delivered: deliveries(advised, text), queued: queuedOf(advised, queue) }).toEqual({
			delivered: 1,
			queued: [],
		});
	});

	it.each(["steer", "followUp"] as const)(
		"keeps a refused queued %s out of a drain scheduled before its refusal",
		async kind => {
			tempDir = TempDir.createSync("@pi-memory-refused-scheduled-drain-");
			const text = `REFUSED-SCHEDULED-DRAIN-${kind}`;
			const queue = kind === "steer" ? "steering" : "followUp";
			const repair = failingRepair("socket hang up");
			const requests = captureMemoryRequests();
			vi.spyOn(localBackend, "start").mockImplementation(() => {});
			const advised = await createAdvisedSession("local", SessionManager.inMemory(tempDir.path()));
			session = advised;
			advised.setAdvisorEnabled(false);
			await advised.prompt("First turn.");
			const started = Promise.withResolvers<void>();
			const release = Promise.withResolvers<void>();
			const continueAgent = advised.agent.continue.bind(advised.agent);
			vi.spyOn(advised.agent, "continue").mockImplementation(async (...args) => {
				started.resolve();
				await release.promise;
				return continueAgent(...args);
			});
			try {
				await queueInput(advised, kind, text);
				await started.promise;
				await localBackend.clear(tempDir.path(), tempDir.path(), advised);
				repair.failing = true;
				const prepare = advised.agent.prepareQueuedMessages;
				if (!prepare) throw new Error("Expected queued preparation");
				const batch = queue === "steering" ? advised.agent.peekSteeringQueue() : advised.agent.peekFollowUpQueue();
				const refusal = await outcomeOf(Promise.resolve(prepare([...batch], new AbortController().signal, queue)));
				expect(refusal).toMatchObject({ name: "MemoryPublicationError" });
				repair.failing = false;
				release.resolve();
				await advised.waitForIdle();
				expect({ requests: requests.length, queued: queuedOf(advised, queue) }).toEqual({
					requests: 1,
					queued: [text],
				});

				await advised.prompt("Explicit request after the scheduled drain.", { origin: "outside" });
				await advised.waitForIdle();
				expect({ delivered: deliveries(advised, text), queued: queuedOf(advised, queue) }).toEqual({
					delivered: 1,
					queued: [],
				});
			} finally {
				release.resolve();
			}
		},
	);

	const RESERVE_MODEL = "claude-sonnet-4-5";
	const SWITCH_TARGET = "claude-opus-4-5";

	async function createSwitchingPreparationSession(reason: "prompt" | "wake", refuse: boolean) {
		useOwnCredentials();
		vi.spyOn(authStorage.health, "model").mockImplementation(async (_provider, opts) => {
			const state = opts?.modelId === RESERVE_MODEL ? "reserve" : "healthy";
			const report: ModelUsageHealth = {
				state,
				accounts: [
					{
						credentialId: 1,
						credentialType: "api_key",
						selected: true,
						state,
						remainingFraction: state === "reserve" ? 0.05 : 0.8,
					},
				],
			};
			return report;
		});
		const refusals = recordMemoryRefusals();
		const repair = failingRepair("socket hang up");
		let firstTurn = true;
		const requests = captureMemoryRequests({
			respond: async () => {
				if (!firstTurn) return undefined;
				firstTurn = false;
				return { stopReason: "error", errorMessage: "The fallback's first request failed." };
			},
		});
		vi.spyOn(localBackend, "start").mockImplementation(() => {});
		const live: { session?: AgentSession } = {};
		const handler = { armed: false, ran: false };
		const switching: ExtensionFactory = pi => {
			pi.on("before_agent_start", async event => {
				const advised = live.session;
				if (handler.armed && !handler.ran && advised && event.reason === reason) {
					handler.ran = true;
					const target = advised.modelRegistry.find("anthropic", SWITCH_TARGET);
					if (!target) throw new Error(`Expected anthropic/${SWITCH_TARGET}`);
					await advised.setModel(target);
					advised.setThinkingLevel(ThinkingLevel.Low);
					await advised.setActiveToolsByName(["read"]);
					if (refuse) {
						await localBackend.clear(tempDir.path(), tempDir.path(), advised);
						repair.failing = true;
					}
				}
				return { systemPrompt: [...event.systemPrompt, "Guidance of the switching preparation."] };
			});
		};
		const advised = await createAdvisedSession(
			"local",
			SessionManager.inMemory(tempDir.path()),
			undefined,
			{
				"retry.enabled": false,
				"retry.modelFallback": true,
				"retry.usageAwareFallback": true,
				"retry.usageReservePolicy": "auto",
				"retry.fallbackChains": { [`anthropic/${RESERVE_MODEL}`]: ["anthropic/claude-haiku-4-5"] },
			},
			[switching],
		);
		session = advised;
		live.session = advised;
		advised.setAdvisorEnabled(false);
		advised.setThinkingLevel(ThinkingLevel.High);
		await outcomeOf(advised.prompt("First turn."));
		await advised.waitForIdle();
		expect({ requests: requests.length, fallback: advised.servingModel?.isFallback }).toEqual({
			requests: 1,
			fallback: true,
		});
		const undoFailure = new Error("Sonnet's metadata is unavailable");
		const registry = advised.modelRegistry;
		const refresh = registry.refreshSelectedModelMetadata.bind(registry);
		vi.spyOn(registry, "refreshSelectedModelMetadata").mockImplementation(async model => {
			if (handler.ran && model.id === RESERVE_MODEL) throw undoFailure;
			return refresh(model);
		});
		const warn = vi.spyOn(logger, "warn");
		handler.armed = true;
		return { advised, requests, refusals, repair, handler, undoFailure, warn };
	}

	async function prepareSteerBeforeAnyRun(advised: AgentSession): Promise<{ thrown: unknown; release: () => void }> {
		const started = Promise.withResolvers<void>();
		const release = Promise.withResolvers<void>();
		const continueAgent = advised.agent.continue.bind(advised.agent);
		vi.spyOn(advised.agent, "continue").mockImplementation(async (...args) => {
			started.resolve();
			await release.promise;
			return continueAgent(...args);
		});
		try {
			await advised.steer("Steer whose preparation switches the model.");
			await started.promise;
			const prepare = advised.agent.prepareQueuedMessages;
			if (!prepare) throw new Error("Expected queued preparation");
			const batch = [...advised.agent.peekSteeringQueue()];
			const thrown = await outcomeOf(Promise.resolve(prepare(batch, new AbortController().signal, "steering")));
			return { thrown, release: release.resolve };
		} catch (error) {
			release.resolve();
			throw error;
		}
	}

	it("fails a queued batch memory refused after its model switch with the refusal, logs its failed model undo and still restores its thinking level and retry-fallback state", async () => {
		tempDir = TempDir.createSync("@pi-memory-refused-batch-rollback-");
		const { advised, requests, refusals, repair, handler, undoFailure, warn } =
			await createSwitchingPreparationSession("prompt", true);
		const { thrown, release } = await prepareSteerBeforeAnyRun(advised);
		try {
			expect({ switched: handler.ran, refusals: refusals.length, requests: requests.length }).toEqual({
				switched: true,
				refusals: 1,
				requests: 1,
			});
			expect(thrown).toBe(refusals[0]);
			expect({
				undoLogged: warn.mock.calls.some(([, context]) => context?.error === undoFailure),
				thinking: advised.thinkingLevel,
				fallback: advised.servingModel?.isFallback,
				model: advised.model?.id,
				requestedModel: advised.requestedModel?.id,
			}).toEqual({
				undoLogged: true,
				thinking: ThinkingLevel.High,
				fallback: true,
				model: SWITCH_TARGET,
				requestedModel: SWITCH_TARGET,
			});
		} finally {
			repair.failing = false;
			release();
		}
		await advised.waitForIdle();
		await expectUsableAfter(advised, requests, "Later prompt after the refused batch.");
	});

	it("keeps an ordinary queued preparation failure's failed model undo as the batch's failure (control)", async () => {
		tempDir = TempDir.createSync("@pi-memory-failed-batch-rollback-");
		const { advised, handler, undoFailure } = await createSwitchingPreparationSession("prompt", false);
		const runner = advised.extensionRunner;
		if (!runner) throw new Error("Expected the session's extension runner");
		const emit = runner.emitBeforeAgentStart.bind(runner);
		const failing = vi.spyOn(runner, "emitBeforeAgentStart").mockImplementation(async (...args) => {
			const result = await emit(...args);
			if (handler.ran) throw new Error("Queued preparation failed after its handler");
			return result;
		});
		const { thrown, release } = await prepareSteerBeforeAnyRun(advised);
		try {
			expect(handler.ran).toBe(true);
			expect(thrown).toBe(undoFailure);
		} finally {
			failing.mockRestore();
			release();
		}
		await advised.waitForIdle();
	});

	it("logs a refused wake's failed model undo and still restores its thinking level and retry-fallback state", async () => {
		tempDir = TempDir.createSync("@pi-memory-refused-wake-rollback-");
		const { advised, requests, refusals, repair, handler, undoFailure, warn } =
			await createSwitchingPreparationSession("wake", true);
		await outcomeOf(advised.retry());
		await advised.waitForIdle();
		expect({ switched: handler.ran, refusals: refusals.length, requests: requests.length }).toEqual({
			switched: true,
			refusals: 1,
			requests: 1,
		});
		expect({
			refusedTurn: isMemoryRefusal(advised.messages.at(-1)),
			undoLogged: warn.mock.calls.some(([, context]) => context?.error === undoFailure),
			thinking: advised.thinkingLevel,
			fallback: advised.servingModel?.isFallback,
			model: advised.model?.id,
			requestedModel: advised.requestedModel?.id,
		}).toEqual({
			refusedTurn: true,
			undoLogged: true,
			thinking: ThinkingLevel.High,
			fallback: true,
			model: "claude-haiku-4-5",
			requestedModel: SWITCH_TARGET,
		});
		repair.failing = false;
		await expectUsableAfter(advised, requests, "Later prompt after the refused wake.");
	});

	// Usage denial before dequeue retains custody, but an unrelated wake may not deliver the denied batch.
	it.each(["steer", "followUp"] as const)(
		"retains a queued %s denied before dequeue without delivering it on an unrelated wake",
		async kind => {
			tempDir = TempDir.createSync("@pi-usage-denied-dequeue-");
			const text = `USAGE-DENIED-QUEUED-${kind}`;
			const queue = kind === "steer" ? "steering" : "followUp";
			const live: { session?: AgentSession } = {};
			let depleted = false;
			vi.spyOn(authStorage.health, "model").mockImplementation(async () => ({
				state: depleted ? "depleted" : "healthy",
				accounts: [],
			}));
			let queueOnSend = true;
			const requests = captureMemoryRequests({
				respond: async () => {
					const advised = live.session;
					if (!queueOnSend || !advised) return undefined;
					queueOnSend = false;
					depleted = true;
					await queueInput(advised, kind, text);
					return undefined;
				},
			});
			vi.spyOn(localBackend, "start").mockImplementation(() => {});
			const advised = await createAdvisedSession("local", SessionManager.inMemory(tempDir.path()), undefined, {
				"retry.usageAwareFallback": true,
				"retry.usageReservePolicy": "fail-closed",
			});
			session = advised;
			live.session = advised;
			advised.setAdvisorEnabled(false);
			await outcomeOf(advised.prompt("Running turn."));
			await advised.waitForIdle();
			expect({
				requests: requests.length,
				retained: advised.agent.hasQueuedMessages(),
				queued: queuedOf(advised, queue),
			}).toEqual({ requests: 1, retained: true, queued: [text] });

			depleted = false;
			await automaticRoutes["a peer's IRC message wakes it"](advised);
			await advised.waitForIdle();
			expect({
				started: requests.length > 1,
				carried: requests.slice(1).some(request => request.includes(text)),
				retained: advised.agent.hasQueuedMessages(),
				queued: queuedOf(advised, queue),
			}).toEqual({ started: true, carried: false, retained: true, queued: [text] });

			await advised.prompt("Explicit request after the wake.", { origin: "outside" });
			await advised.waitForIdle();
			expect({ delivered: deliveries(advised, text), queued: queuedOf(advised, queue) }).toEqual({
				delivered: 1,
				queued: [],
			});
		},
	);

	// Promoting a refused follow-up to a steer moves it between queues; it requests nothing, so the refusal's hold moves
	// with it, and only the next explicit request delivers it, once. Failure mode: the promotion's queue drain takes the
	// promoted steer at once and sends it without any request for it.
	it("keeps a refused follow-up withheld once it is promoted to a steer", async () => {
		tempDir = TempDir.createSync("@pi-memory-retained-promotion-");
		const text = "REFUSED-QUEUED-PROMOTED";
		const { advised, requests } = await retainRefusedInput("followUp", text);

		expect(advised.promoteQueuedMessage(text)).toBe(true);
		await advised.waitForIdle();
		expect({ requests: requests.length, queued: queuedOf(advised, "steering") }).toEqual({
			requests: 1,
			queued: [text],
		});

		await advised.prompt("Explicit request after the promotion.", { origin: "outside" });
		await advised.waitForIdle();
		expect({ delivered: deliveries(advised, text), queued: queuedOf(advised, "steering") }).toEqual({
			delivered: 1,
			queued: [],
		});
	});

	// Automatic input queued while the refused run unwinds has no authority: it waits with the refused input for the
	// next explicit request, which carries each once. Failure mode: the automatic input starts a run after the refusal.
	it("holds unrelated automatic input queued after refusal before restoration for the next explicit request", async () => {
		tempDir = TempDir.createSync("@pi-memory-refused-unrelated-before-restore-");
		const old = "REFUSED-BEFORE-UNRELATED-INPUT";
		const fresh = "UNRELATED-INPUT-BEFORE-RESTORATION";
		const repair = failingRepair("socket hang up");
		const unwinding = Promise.withResolvers<void>();
		const restore = Promise.withResolvers<void>();
		const ensure = SessionMemory.prototype.ensurePublishedMemory;
		let holdFailure = true;
		vi.spyOn(SessionMemory.prototype, "ensurePublishedMemory").mockImplementation(async function (
			this: SessionMemory,
			...args: Parameters<SessionMemory["ensurePublishedMemory"]>
		) {
			try {
				return await ensure.apply(this, args);
			} catch (error) {
				if (holdFailure) {
					holdFailure = false;
					unwinding.resolve();
					await restore.promise;
				}
				throw error;
			}
		});
		const { advised, requests, running } = await startRefusedInput("followUp", old, { repair });
		try {
			await unwinding.promise;
			repair.failing = false;
			await advised.sendCustomMessage(
				{ customType: "unrelated-before-restoration", content: fresh, display: false, attribution: "agent" },
				{ deliverAs: "followUp", triggerTurn: true },
			);
			restore.resolve();
			await running;
			await advised.waitForIdle();
			expect({
				carriedOld: requests.slice(1).some(request => request.includes(old)),
				carriedFresh: requests.slice(1).some(request => request.includes(fresh)),
				queued: advised.getQueuedMessages().followUp,
			}).toEqual({ carriedOld: false, carriedFresh: false, queued: [old] });

			const explicitFrom = requests.length;
			await advised.prompt("Explicit request after restoration.", { origin: "outside" });
			await advised.waitForIdle();
			expect({
				old: deliveries(advised, old),
				fresh: requests.slice(explicitFrom).some(request => request.includes(fresh)),
				heldFresh: advised.messages.filter(message => message.role === "custom" && message.content === fresh)
					.length,
			}).toEqual({ old: 1, fresh: true, heldFresh: 1 });
		} finally {
			restore.resolve();
		}
	});

	// Explicit input the user submits after memory refused a queued follow-up, while the refused request is still
	// unwinding, releases the refused input: once the run ends, the session delivers both without another request, each
	// once. Failure mode: the refused preparation marks the queue only in its late catch, after that explicit input
	// arrived, and blocks the queue again, so the explicit input waits for yet another request.
	it("delivers explicit input submitted after a queued refusal, before its preparation unwound, with the refused input", async () => {
		tempDir = TempDir.createSync("@pi-memory-retained-explicit-");
		const explicit = "EXPLICIT-INPUT-AFTER-REFUSAL";
		const repair = failingRepair("socket hang up");
		const live: { session?: AgentSession } = {};
		let submitted: Promise<void> | undefined;
		const refused = Promise.withResolvers<void>();
		afterMemoryRefusal(() => {
			submitted ??= live.session?.followUp(explicit, undefined, { origin: "outside" });
			refused.resolve();
		});
		const { advised, requests, running } = await startRefusedInput("followUp", QUEUED_FOLLOW_UP, {
			repair,
			live,
			summary: "CLEARED-RETAINED-EXPLICIT-MEMORY",
		});
		// Memory refuses only the follow-up's preparation: the explicit input's own request is admitted.
		await refused.promise;
		repair.failing = false;
		await submitted;
		await running;
		await advised.waitForIdle();

		expect({
			repairs: repair.refused,
			refused: deliveries(advised, QUEUED_FOLLOW_UP),
			explicit: deliveries(advised, explicit),
			queued: advised.getQueuedMessages().followUp,
		}).toEqual({ repairs: 1, refused: 1, explicit: 1, queued: [] });
		expect(requests.length).toBeGreaterThan(1);
	});

	/**
	 * Runs a manual or automatic compaction that memory refuses at its admission, cancelled right after that refusal is
	 * recorded when `refusalFirst`, else while the repair waits, before memory refuses. Returns the compaction's end
	 * events and the repairs that failed.
	 */
	async function cancelledRefusedCompaction(kind: "manual" | "automatic", refusalFirst: boolean) {
		const repair = controlledRepair();
		const live: { session?: AgentSession } = {};
		let clearOnSend = false;
		captureMemoryRequests({
			respond: async () => {
				const advised = live.session;
				if (!clearOnSend || !advised) return undefined;
				clearOnSend = false;
				// The turn's own request already left; the clear lands before its threshold compaction.
				await localBackend.clear(tempDir.path(), tempDir.path(), advised);
				repair.mode = "park";
				return { content: ["Answer past the compaction threshold."], usage: { input: 25_000 } };
			},
		});
		if (refusalFirst) afterMemoryRefusal(() => live.session?.abortCompaction());
		vi.spyOn(localBackend, "start").mockImplementation(() => {});
		await Bun.write(summaryFile(), "CLEARED-CANCELLED-COMPACTION-MEMORY");
		const advised = await createAdvisedSession("local", SessionManager.inMemory(tempDir.path()), undefined, {
			"compaction.enabled": true,
			"compaction.asyncEnabled": false,
			"compaction.methodOrder": ["soft", "handoff"],
			"compaction.thresholdTokens": 20_000,
			"compaction.keepRecentTokens": 1,
			"compaction.autoContinue": false,
			"compaction.handoffSaveToDisk": false,
			"retry.enabled": false,
		});
		session = advised;
		live.session = advised;
		advised.setAdvisorEnabled(false);
		const ends: Array<{ aborted: boolean; errorMessage?: string }> = [];
		advised.subscribe(event => {
			if (event.type === "auto_compaction_end" || event.type === "manual_compaction_end") {
				ends.push({ aborted: event.aborted, errorMessage: event.errorMessage });
			}
		});
		await advised.prompt("First turn.");
		let compacting: Promise<unknown>;
		if (kind === "automatic") {
			clearOnSend = true;
			compacting = outcomeOf(advised.prompt("Second turn passes the threshold."));
		} else {
			await advised.prompt("Leave a second turn to summarize.");
			await localBackend.clear(tempDir.path(), tempDir.path(), advised);
			repair.mode = "park";
			compacting = outcomeOf(advised.compact());
		}
		await repair.parked.promise;
		if (!refusalFirst) advised.abortCompaction();
		repair.late.resolve();
		await compacting;
		await advised.waitForIdle();
		return { ends, repairs: repair.repairs };
	}

	// A compaction memory refuses at its admission, cancelled right after that refusal is recorded, reports the refusal
	// as its end: not an abort, and with no next method. Twin (control): a compaction cancelled while its repair waits,
	// before memory refuses, reports a cancellation. Failure mode: the compaction's end reads the cancellation that came
	// second and reports the refused compaction as aborted.
	it.each([
		["manual", "refusal first, cancellation second"],
		["manual", "cancellation first, refusal second (control)"],
		["automatic", "refusal first, cancellation second"],
		["automatic", "cancellation first, refusal second (control)"],
	] as const)("reports the end of a %s compaction memory refused, %s", async (kind, order) => {
		tempDir = TempDir.createSync("@pi-memory-cancelled-refused-compaction-");
		const refusalFirst = order === "refusal first, cancellation second";
		const { ends, repairs } = await cancelledRefusedCompaction(kind, refusalFirst);
		expect({
			repairs,
			ends: ends.map(end => ({
				aborted: end.aborted,
				refused: end.errorMessage?.includes(MEMORY_REFUSAL) === true,
			})),
		}).toEqual({ repairs: 1, ends: [{ aborted: !refusalFirst, refused: refusalFirst }] });
	});

	for (const order of ["refusal first", "cancellation first"] as const) {
		it.each([
			["Error", new Error("memory admission refused the compaction")],
			["string", "memory admission refused the compaction"],
			["undefined", undefined],
		] as const)(`preserves an automatic compaction's %s refusal text with ${order}`, async (_kind, refusal) => {
			tempDir = TempDir.createSync("@pi-memory-auto-refusal-projection-");
			const entered = Promise.withResolvers<void>();
			const release = Promise.withResolvers<void>();
			let thresholdTurn = false;
			let refusingCompaction = false;
			const requests = captureMemoryRequests({
				respond: async () => {
					if (!thresholdTurn) return undefined;
					thresholdTurn = false;
					refusingCompaction = true;
					return { content: ["Answer past the compaction threshold."], usage: { input: 25_000 } };
				},
			});
			vi.spyOn(localBackend, "start").mockImplementation(() => {});
			const advised = await createAdvisedSession("local", SessionManager.inMemory(tempDir.path()), undefined, {
				"compaction.enabled": true,
				"compaction.asyncEnabled": false,
				"compaction.methodOrder": ["soft", "handoff"],
				"compaction.thresholdTokens": 20_000,
				"compaction.keepRecentTokens": 1,
				"compaction.autoContinue": false,
				"compaction.handoffSaveToDisk": false,
				"retry.enabled": false,
			});
			session = advised;
			advised.setAdvisorEnabled(false);
			const prepare = SessionMemory.prototype.prepareMemoryRequest;
			vi.spyOn(SessionMemory.prototype, "prepareMemoryRequest").mockImplementation(
				async function (this: SessionMemory, signal, onRefusal) {
					if (!refusingCompaction) return prepare.call(this, signal, onRefusal);
					entered.resolve();
					await release.promise;
					if (!signal?.aborted) onRefusal?.(refusal);
					if (order === "refusal first") advised.abortCompaction();
					throw new Error("cleanup after the compaction admission failed");
				},
			);
			const ends: Array<{ aborted: boolean; errorMessage?: string }> = [];
			advised.subscribe(event => {
				if (event.type === "auto_compaction_end") {
					ends.push({ aborted: event.aborted, errorMessage: event.errorMessage });
				}
			});
			await advised.prompt("First turn.");
			thresholdTurn = true;
			const running = outcomeOf(advised.prompt("Second turn crosses the threshold."));
			await entered.promise;
			if (order === "cancellation first") advised.abortCompaction();
			release.resolve();
			await running;
			await advised.waitForIdle();

			const refusalText =
				refusal instanceof Error ? refusal.message : refusal === undefined ? "compaction failed" : String(refusal);
			expect(ends).toEqual([
				order === "refusal first"
					? { aborted: false, errorMessage: `Auto-compaction failed: ${refusalText}` }
					: { aborted: true, errorMessage: undefined },
			]);
			expect(requests).toHaveLength(2);
		});
	}

	// Failure mode: the retry of a transient provider error, or the tool loop's next model call, goes out past the barrier
	// after a clear during the first call; or the refusal is itself retried in a loop.
	it.each(["retry", "tool loop"] as const)(
		"refuses the %s model call after a clear while repair fails, once, then recovers",
		async lane => {
			tempDir = TempDir.createSync("@pi-memory-loop-admission-");
			const notes = tempDir.join("notes.txt");
			await Bun.write(notes, "Tool output.");
			const live: { session?: AgentSession } = {};
			const repair = failingRepair();
			let clearOnSend = false;
			const requests = captureMemoryRequests({
				respond: async () => {
					const advised = live.session;
					if (!clearOnSend || !advised) return undefined;
					clearOnSend = false;
					await localBackend.clear(tempDir.path(), tempDir.path(), advised);
					repair.failing = true;
					return lane === "retry"
						? { stopReason: "error", errorMessage: "503 Service Unavailable: upstream connect error" }
						: { content: [{ type: "toolCall", name: "read", arguments: { path: notes } }] };
				},
			});
			vi.spyOn(localBackend, "start").mockImplementation(() => {});
			await Bun.write(summaryFile(), "CLEARED-LOOP-MEMORY");
			const advised = await createAdvisedSession("local", SessionManager.inMemory(tempDir.path()), undefined, {
				"retry.enabled": true,
				"retry.baseDelayMs": 1,
				"retry.modelFallback": false,
			});
			session = advised;
			live.session = advised;
			advised.setAdvisorEnabled(false);
			clearOnSend = true;
			await outcomeOf(advised.prompt("First attempt."));
			await advised.waitForIdle();
			expect(requests).toHaveLength(1);
			expect(repair.refused).toBe(1);
			expect(isMemoryRefusal(advised.messages.at(-1))).toBe(true);
			if (lane === "tool loop") expect(advised.messages.some(message => message.role === "toolResult")).toBe(true);
			repair.failing = false;
			await advised.prompt("After publication.", { origin: "outside" });
			expect(requests).toHaveLength(2);
			expect(requests[1]).not.toContain("CLEARED-LOOP-MEMORY");
		},
	);

	// Failure mode: a model call refused by memory (its repair failing with an error that reads transient) is taken by
	// turn recovery for a failure another model can fix, or one worth retrying: the session switches to the fallback
	// chain's model, announces an automatic retry and sends the refused turn again.
	it("keeps the model and resends nothing when memory refuses a tool loop's next call, with a fallback chain", async () => {
		tempDir = TempDir.createSync("@pi-memory-fallback-chain-");
		const notes = tempDir.join("notes.txt");
		await Bun.write(notes, "Tool output.");
		const live: { session?: AgentSession } = {};
		const repair = failingRepair("socket hang up");
		let clearOnSend = false;
		const requests = captureMemoryRequests({
			respond: async () => {
				const advised = live.session;
				if (!clearOnSend || !advised) return undefined;
				clearOnSend = false;
				await localBackend.clear(tempDir.path(), tempDir.path(), advised);
				repair.failing = true;
				return { content: [{ type: "toolCall", name: "read", arguments: { path: notes } }] };
			},
		});
		vi.spyOn(localBackend, "start").mockImplementation(() => {});
		await Bun.write(summaryFile(), "CLEARED-FALLBACK-MEMORY");
		const advised = await createAdvisedSession(
			"local",
			SessionManager.inMemory(tempDir.path()),
			undefined,
			retryFallbackSettings(),
		);
		session = advised;
		live.session = advised;
		advised.setAdvisorEnabled(false);
		let retryStarts = 0;
		advised.subscribe(event => {
			if (event.type === "auto_retry_start") retryStarts++;
		});
		clearOnSend = true;
		await outcomeOf(advised.prompt("First attempt."));
		await advised.waitForIdle();
		// The tool loop's first call went out before the clear; nothing after it, on this model or another.
		expect({ requests: requests.length, retryStarts, model: advised.model?.id }).toEqual({
			requests: 1,
			retryStarts: 0,
			model: model.id,
		});
		expect(isMemoryRefusal(advised.messages.at(-1))).toBe(true);
		repair.failing = false;
		await advised.prompt("After publication.", { origin: "outside" });
		expect(requests).toHaveLength(2);
		expect(requests[1]).not.toContain("CLEARED-FALLBACK-MEMORY");
		expect(advised.model?.id).toBe(model.id);
	});

	// Failure mode: `resume()` goes on with an interrupted prompt through `agent.continue()`, which runs no prompt-start
	// memory check. After a clear, its first model call sends the memory the clear removed; or, refused there with a
	// repair failure that reads transient, turn recovery retries the call or sends it again on the fallback chain's model.
	it("refuses a resumed prompt's first model call after a clear, once, on the same model, then resumes it", async () => {
		tempDir = TempDir.createSync("@pi-memory-continue-entry-");
		// The transcript ends on a prompt no reply answered: `resume()` continues it, it does not prompt again.
		const manager = SessionManager.inMemory(tempDir.path());
		manager.appendMessage({ role: "user", content: "Interrupted task.", timestamp: Date.now() });
		const stale = await createStaleMemorySession("CLEARED-CONTINUE-MEMORY", manager);
		const { advised, requests, repair } = stale;
		const outcome = await outcomeOf(advised.resume());
		await advised.waitForIdle();
		expectRefusedOnce(stale);
		// The continued run itself ended on the refusal (a prompt would have rejected before any run started).
		expect(outcome).toBeUndefined();
		expect(isMemoryRefusal(advised.messages.at(-1))).toBe(true);
		expect({ starts: stale.events.agentStarts, ends: stale.events.agentEnds }).toEqual({ starts: 1, ends: 1 });
		repair.failing = false;
		await advised.resume();
		expect(requests).toHaveLength(1);
		expect(requests[0]).not.toContain("CLEARED-CONTINUE-MEMORY");
		expect(requests[0]).toContain("Interrupted task.");
		expect(advised.model?.id).toBe(model.id);
	});

	// Failure mode: an IRC message to an idle session wakes a turn no prompt starts. After a clear, the wake sends the
	// memory the clear removed; or, refused with a repair failure that reads transient, the wake is retried or sent again
	// on the fallback chain's model.
	it("refuses an idle IRC wake after a clear before any model call, once, on the same model, then wakes", async () => {
		tempDir = TempDir.createSync("@pi-memory-irc-entry-");
		const stale = await createStaleMemorySession("CLEARED-IRC-MEMORY");
		const { advised, requests, repair } = stale;
		const warn = vi.spyOn(logger, "warn");
		const woken = await advised.deliverIrcMessage({
			id: "irc-after-clear",
			from: "peer",
			to: "me",
			body: "Wake after the clear.",
			ts: Date.now(),
		});
		await advised.waitForIdle();
		expect(woken).toBe("woken");
		expectRefusedOnce(stale);
		// The wake's preparation refused it, before any run started. The peer's message stays in the transcript with no
		// turn after it, and the session reports the refusal as the wake's failure.
		expect(stale.events.agentStarts).toBe(0);
		expect(advised.messages.at(-1)).toMatchObject({ role: "custom", customType: "irc:incoming" });
		expect(warn.mock.calls.some(([, context]) => String(context?.error).includes(MEMORY_REFUSAL))).toBe(true);
		repair.failing = false;
		await advised.deliverIrcMessage({
			id: "irc-after-publication",
			from: "peer",
			to: "me",
			body: "Wake after publication.",
			ts: Date.now(),
		});
		await advised.waitForIdle();
		expect(requests).toHaveLength(1);
		expect(requests[0]).not.toContain("CLEARED-IRC-MEMORY");
		expect(requests[0]).toContain("Wake after the clear.");
		expect(requests[0]).toContain("Wake after publication.");
		expect(advised.model?.id).toBe(model.id);
	});

	// Failure mode: a background result the yield queue delivers to an idle session starts a turn no prompt starts.
	// After a clear, it sends the memory the clear removed; or, refused with a repair failure that reads transient, the
	// delivery is retried or sent again on the fallback chain's model; or the refused result is dropped, and no later
	// turn sees it.
	it("refuses an idle background delivery after a clear, once, on the same model, then the next turn carries it", async () => {
		tempDir = TempDir.createSync("@pi-memory-delivery-entry-");
		const stale = await createStaleMemorySession("CLEARED-DELIVERY-MEMORY");
		const { advised, requests, repair } = stale;
		const kind = "memory-entry-delivery";
		advised.yieldQueue.register<string>(kind, {
			build: entries => ({
				role: "custom",
				customType: kind,
				content: entries.join("\n"),
				display: true,
				attribution: "agent",
				timestamp: Date.now(),
			}),
		});
		// The receipt settles once the idle flush has handled the refused delivery.
		await outcomeOf(advised.yieldQueue.enqueueWithReceipt(kind, "REFUSED-DELIVERY-RESULT"));
		await advised.waitForIdle();
		expectRefusedOnce(stale);
		// The delivery's preparation refused it, before any run started.
		expect(stale.events.agentStarts).toBe(0);
		repair.failing = false;
		await advised.yieldQueue.enqueueWithReceipt(kind, "LATER-DELIVERY-RESULT");
		await advised.waitForIdle();
		expect(requests).toHaveLength(1);
		// The refused result stays in the conversation: the next request carries it.
		expect(requests[0]).toContain("REFUSED-DELIVERY-RESULT");
		expect(requests[0]).toContain("LATER-DELIVERY-RESULT");
		expect(requests[0]).not.toContain("CLEARED-DELIVERY-MEMORY");
		expect(advised.model?.id).toBe(model.id);
	});

	/** Text a session_stop hook asks a hidden continuation turn to carry. */
	const HIDDEN_CONTINUATION = "STOP-HOOK-CONTINUATION";

	/**
	 * A session_stop hook that asks for a hidden continuation turn (`continue`, or Claude's `block`) at the first stop it
	 * hears of, and observes every later one. `onStop` runs at each stop, before the hook answers.
	 */
	function stopHook(
		answer: "continue" | "block",
		onStop: () => void,
	): { factory: ExtensionFactory; stops: () => number } {
		let stops = 0;
		const factory: ExtensionFactory = pi => {
			pi.on("session_stop", () => {
				stops++;
				onStop();
				if (stops > 1) return undefined;
				return answer === "continue"
					? { continue: true, additionalContext: HIDDEN_CONTINUATION }
					: { decision: "block", reason: HIDDEN_CONTINUATION };
			});
		};
		return { factory, stops: () => stops };
	}

	// A memory refusal ends its run. A session_stop hook still hears of the stop, but its `continue` or `block` answer
	// starts no hidden turn, which would send the refused request again once memory repairs (as it now would: the hook's
	// stop lets the next repair succeed). Failure mode: the refused run takes the normal stop route, and the hook's answer
	// queues a hidden continuation turn before any new input.
	it.each([
		["tool loop", "continue"],
		["tool loop", "block"],
		["continue", "continue"],
		["continue", "block"],
	] as const)(
		"starts no hidden turn when memory refuses a %s call and session_stop answers %s",
		async (lane, answer) => {
			tempDir = TempDir.createSync("@pi-memory-stop-hook-");
			const marker = "CLEARED-STOP-HOOK-MEMORY";
			let repair: { failing: boolean; refused: number } | undefined;
			const hook = stopHook(answer, () => {
				if (repair) repair.failing = false;
			});
			let advised: AgentSession;
			let requests: string[];
			let agentStarts = 0;
			if (lane === "continue") {
				// The transcript ends on a prompt no reply answered: `resume()` continues it.
				const manager = SessionManager.inMemory(tempDir.path());
				manager.appendMessage({ role: "user", content: "Interrupted task.", timestamp: Date.now() });
				const stale = await createStaleMemorySession(marker, manager, [hook.factory]);
				({ advised, requests, repair } = stale);
				advised.subscribe(event => {
					if (event.type === "agent_start") agentStarts++;
				});
				await outcomeOf(advised.resume());
			} else {
				const notes = tempDir.join("notes.txt");
				await Bun.write(notes, "Tool output.");
				const live: { session?: AgentSession; repair?: { failing: boolean; refused: number } } = {};
				let clearOnSend = false;
				requests = captureMemoryRequests({
					respond: async () => {
						if (!clearOnSend || !live.session || !live.repair) return undefined;
						clearOnSend = false;
						await localBackend.clear(tempDir.path(), tempDir.path(), live.session);
						live.repair.failing = true;
						return { content: [{ type: "toolCall", name: "read", arguments: { path: notes } }] };
					},
				});
				repair = failingRepair();
				live.repair = repair;
				vi.spyOn(localBackend, "start").mockImplementation(() => {});
				await Bun.write(summaryFile(), marker);
				advised = await createAdvisedSession(
					"local",
					SessionManager.inMemory(tempDir.path()),
					undefined,
					{ "retry.enabled": false },
					[hook.factory],
				);
				session = advised;
				live.session = advised;
				advised.setAdvisorEnabled(false);
				advised.subscribe(event => {
					if (event.type === "agent_start") agentStarts++;
				});
				clearOnSend = true;
				await outcomeOf(advised.prompt("First attempt."));
			}
			await advised.waitForIdle();
			const sentBeforeRefusal = lane === "tool loop" ? 1 : 0;
			expect({ requests: requests.length, stops: hook.stops(), agentStarts }).toEqual({
				requests: sentBeforeRefusal,
				stops: 1,
				agentStarts: 1,
			});
			expect(isMemoryRefusal(advised.messages.at(-1))).toBe(true);

			await advised.prompt("Explicit request after the refusal.", { origin: "outside" });
			await advised.waitForIdle();
			expect(requests).toHaveLength(sentBeforeRefusal + 1);
			expect(requests.at(-1)).not.toContain(marker);
			expect(requests.at(-1)).not.toContain(HIDDEN_CONTINUATION);
		},
	);

	/** Error text that reads as a transient provider failure: turn recovery retries a turn that ends with it. */
	const TRANSIENT_TEXT = "503 Service Unavailable: upstream connect error";

	/**
	 * Rewrites the error text of each failed turn as `text` once its message ends, as a host that sanitizes what a failed
	 * turn shows would, and calls `onFailedTurn` then.
	 */
	function rewriteFailedTurnText(advised: AgentSession, text: string, onFailedTurn?: () => void): void {
		advised.agent.subscribe(event => {
			if (event.type !== "message_end" || event.message.role !== "assistant") return;
			if (event.message.stopReason !== "error") return;
			event.message.errorMessage = text;
			onFailedTurn?.();
		});
	}

	/**
	 * Puts the calling test on credentials and a model registry of its own, as the describe "a turn whose model call a
	 * hold refuses" does for each of its tests. A turn that recovery retries cools its model on the registry (and may
	 * hold its key back), so a test whose failure is that retry must keep that record from every later test of this
	 * describe, which would wait on the cooling model. The shared ones come back once the test's `afterEach` hooks have
	 * disposed its session, whether it passed or failed.
	 */
	function useOwnCredentials(): void {
		const shared = { authStorage, modelRegistry };
		authStorage = createInMemoryAuthStorage();
		authStorage.keys.setRuntime("anthropic", "test-key");
		modelRegistry = new ModelRegistry(authStorage);
		onTestFinished(() => {
			authStorage.close();
			authStorage = shared.authStorage;
			modelRegistry = shared.modelRegistry;
		});
	}

	// A memory refusal ends its run on the run's record of it, not on the text its turn shows: with that text sanitized
	// into one that reads transient, the run still ends at once, a session_stop hook's `continue` starts no hidden turn,
	// and the next explicit request sends the retained prompt with the repaired memory. Failure mode: the run's end reads
	// the text, takes the turn for a transient failure and retries it, which the repaired memory now admits.
	it("ends a run memory refuses before any stream on its record, whatever text its turn shows", async () => {
		tempDir = TempDir.createSync("@pi-memory-refusal-record-");
		useOwnCredentials();
		const marker = "CLEARED-RECORDED-REFUSAL-MEMORY";
		const hook = stopHook("continue", () => {});
		// The transcript ends on a prompt no reply answered: `resume()` continues it, and its first call is refused.
		const manager = SessionManager.inMemory(tempDir.path());
		manager.appendMessage({ role: "user", content: "Interrupted task.", timestamp: Date.now() });
		const stale = await createStaleMemorySession(marker, manager, [hook.factory]);
		const { advised, requests, repair } = stale;
		// Memory refuses once: the repair a retry would ask for succeeds.
		rewriteFailedTurnText(advised, TRANSIENT_TEXT, () => {
			repair.failing = false;
		});
		await outcomeOf(advised.resume());
		await advised.waitForIdle();
		expectRefusedOnce(stale);
		expect({ stops: hook.stops(), starts: stale.events.agentStarts, ends: stale.events.agentEnds }).toEqual({
			stops: 1,
			starts: 1,
			ends: 1,
		});

		await advised.resume();
		expect(requests).toHaveLength(1);
		expect(requests[0]).toContain("Interrupted task.");
		expect(requests[0]).not.toContain(marker);
		expect(requests[0]).not.toContain(HIDDEN_CONTINUATION);
		expect(advised.model?.id).toBe(model.id);
	});

	// A request whose memory goes stale after the memory hook admitted its call, while the call's later hooks run, is
	// refused where the SDK captures it, before the stream that hears of a send's refusal exists. That refusal ends the
	// run on the run's record, whatever text its turn shows, and the next explicit request sends the retained prompt with
	// the republished memory. Failure mode: nothing records the capture's refusal, so the run's end reads the turn's text,
	// takes it for a transient failure and retries it, which the republished memory admits.
	it("ends a run whose request memory refuses at capture on the run's record, whatever text its turn shows", async () => {
		tempDir = TempDir.createSync("@pi-memory-capture-refusal-");
		useOwnCredentials();
		const requests = captureMemoryRequests();
		await Bun.write(summaryFile(), "CLEARED-CAPTURE-MEMORY");
		const { advised, events } = await createRetryingSession();
		let clearOnce = true;
		advised.agent.addBeforeModelCall(async () => {
			if (!clearOnce) return;
			clearOnce = false;
			// The memory hook admitted the call; the clear lands before its request captures the prompt.
			await localBackend.clear(tempDir.path(), tempDir.path(), advised);
		});
		rewriteFailedTurnText(advised, TRANSIENT_TEXT);
		await outcomeOf(advised.prompt("Refused at capture."));
		await advised.waitForIdle();
		expect({ requests: requests.length, retryStarts: events.retryStarts, model: advised.model?.id }).toEqual({
			requests: 0,
			retryStarts: 0,
			model: model.id,
		});

		await advised.prompt("Explicit request after the refusal.", { origin: "outside" });
		expect(requests).toHaveLength(1);
		expect(requests[0]).toContain("Refused at capture.");
		expect(requests[0]).not.toContain("CLEARED-CAPTURE-MEMORY");
	});

	// Failure mode: a run cancelled while its memory repair waits is taken for a refused one, or for a failure to recover
	// from, once the repair fails after the cancellation.
	it("keeps a run cancelled while its memory repair waits a cancellation when the repair fails afterwards", async () => {
		tempDir = TempDir.createSync("@pi-memory-cancelled-repair-");
		useOwnCredentials();
		const requests = captureMemoryRequests();
		vi.spyOn(localBackend, "start").mockImplementation(() => {});
		await Bun.write(summaryFile(), "CLEARED-CANCELLED-REPAIR-MEMORY");
		const manager = SessionManager.inMemory(tempDir.path());
		manager.appendMessage({ role: "user", content: "Interrupted task.", timestamp: Date.now() });
		const advised = await createAdvisedSession("local", manager, undefined, retryFallbackSettings());
		session = advised;
		advised.setAdvisorEnabled(false);
		let retryStarts = 0;
		advised.subscribe(event => {
			if (event.type === "auto_retry_start") retryStarts++;
		});
		await localBackend.clear(tempDir.path(), tempDir.path(), advised);
		const parked = Promise.withResolvers<void>();
		const late = Promise.withResolvers<void>();
		let park = true;
		const build = localBackend.buildDeveloperInstructions;
		vi.spyOn(localBackend, "buildDeveloperInstructions").mockImplementation(async (...args) => {
			if (!park) return build.apply(localBackend, args);
			park = false;
			parked.resolve();
			await late.promise;
			throw new Error("socket hang up");
		});

		const run = outcomeOf(advised.resume());
		await parked.promise;
		await advised.abort();
		late.resolve();
		await run;
		await advised.waitForIdle();
		expect({
			requests: requests.length,
			retryStarts,
			errorTurns: advised.messages.filter(message => message.role === "assistant" && message.stopReason === "error")
				.length,
		}).toEqual({ requests: 0, retryStarts: 0, errorTurns: 0 });

		await advised.resume();
		expect(requests).toHaveLength(1);
		expect(requests[0]).toContain("Interrupted task.");
		expect(requests[0]).not.toContain("CLEARED-CANCELLED-REPAIR-MEMORY");
	});

	/**
	 * Sends the SDK's primary requests through pi-ai's stream layer to a mock model, held by the request's own hold and
	 * then by `gateway`, an admission of the transport's own: a refusal of either fails the request at its send and is
	 * told to the request's record of its refusals, as a real transport's is. Returns each request the model received.
	 */
	function captureGatedRequests(gateway: DispatchHold, responses: MockResponse[] = []): string[] {
		const requests: string[] = [];
		const received = (context: Context): void => void requests.push(JSON.stringify(context));
		const mock = createMockModel({
			responses: responses.map(response => (context: Context) => {
				received(context);
				return response;
			}),
			handler: context => {
				received(context);
				return { content: ["ok"] };
			},
		});
		const factory = settingsStream.createSettingsAwareStreamFn;
		vi.spyOn(settingsStream, "createSettingsAwareStreamFn").mockImplementation((settings, _base, slow) =>
			factory(
				settings,
				(_model, context, options) => {
					const own = options?.beforeDispatch;
					const held: DispatchHold = Object.assign(
						async () => {
							await own?.();
							await gateway();
						},
						{ isClosed: () => own?.isClosed?.() === true, onDispatch: () => own?.onDispatch?.() },
					);
					return streamSimple(mock, context, { ...options, beforeDispatch: held });
				},
				slow,
			),
		);
		return requests;
	}

	/** A session with retries and a fallback chain on, and what turn recovery announced. */
	async function createRetryingSession(): Promise<{ advised: AgentSession; events: { retryStarts: number } }> {
		vi.spyOn(localBackend, "start").mockImplementation(() => {});
		const advised = await createAdvisedSession(
			"local",
			SessionManager.inMemory(tempDir.path()),
			undefined,
			retryFallbackSettings(),
		);
		session = advised;
		advised.setAdvisorEnabled(false);
		const events = { retryStarts: 0 };
		advised.subscribe(event => {
			if (event.type === "auto_retry_start") events.retryStarts++;
		});
		return { advised, events };
	}

	// Turn recovery records what a failed request did to its credential (a transient failure can hold the key back for a
	// while), so each of these tests runs on credentials of its own, and that record reaches no later test.
	describe("a turn whose model call a hold refuses", () => {
		beforeEach(useOwnCredentials);
		afterEach(async () => {
			try {
				await session?.dispose();
			} finally {
				session = undefined;
				// useOwnCredentials restores the shared credentials after the test's cleanup hooks.
			}
		});

		// A hold's refusal of the turn's model call ends the turn, whatever the refused value reads like: turn recovery
		// does not retry it, move it to the fallback chain's model, or send it again. Failure mode: the refusal reaches
		// recovery as an error that reads transient, or as one it cannot place, and the turn is sent again, on the same
		// model or the fallback chain's, which the hold then admits.
		it.each([
			["an Error", new Error("503 Service Unavailable: upstream connect error")],
			["a string", "503 Service Unavailable: upstream connect error"],
			["undefined", undefined],
		] as const)("ends a turn whose model call a hold refuses once with %s", async (_name, refusal) => {
			tempDir = TempDir.createSync("@pi-turn-refusal-");
			let asked = 0;
			const requests = captureGatedRequests(() => {
				if (asked++ === 0) return Promise.reject(refusal);
			});
			const { advised, events } = await createRetryingSession();

			await outcomeOf(advised.prompt("Refused turn."));
			await advised.waitForIdle();
			const last = advised.messages.at(-1);
			expect({
				requests: requests.length,
				retryStarts: events.retryStarts,
				model: advised.model?.id,
				stopReason: last?.role === "assistant" ? last.stopReason : last?.role,
			}).toEqual({ requests: 0, retryStarts: 0, model: model.id, stopReason: "error" });

			await advised.prompt("Explicit request after the refusal.", { origin: "outside" });
			expect(requests).toHaveLength(1);
			expect(requests[0]).toContain("Refused turn.");
			expect(advised.model?.id).toBe(model.id);
		});

		it("retries a turn the provider fails with a transient error (control)", async () => {
			tempDir = TempDir.createSync("@pi-turn-transient-");
			const requests = captureGatedRequests(() => {}, [
				{ stopReason: "error", errorMessage: "503 Service Unavailable: upstream connect error" },
			]);
			const { advised, events } = await createRetryingSession();

			await advised.prompt("Transient turn.");
			await advised.waitForIdle();
			expect({ requests: requests.length, retryStarts: events.retryStarts }).toEqual({
				requests: 2,
				retryStarts: 1,
			});
		});

		// Failure mode: a hold that rejects once the turn was cancelled is taken for a refusal, or its value for a
		// failure to recover from.
		it("keeps a turn cancelled while its hold waits a cancellation when the hold rejects afterwards", async () => {
			tempDir = TempDir.createSync("@pi-turn-cancel-");
			const parked = Promise.withResolvers<void>();
			const late = Promise.withResolvers<void>();
			let asked = 0;
			const requests = captureGatedRequests(() => {
				if (asked++ > 0) return;
				parked.resolve();
				return late.promise;
			});
			const { advised, events } = await createRetryingSession();

			const turn = outcomeOf(advised.prompt("Cancelled turn."));
			await parked.promise;
			await advised.abort();
			late.reject("503 Service Unavailable: upstream connect error");
			await turn;
			await advised.waitForIdle();
			const last = advised.messages.at(-1);
			expect({
				requests: requests.length,
				retryStarts: events.retryStarts,
				stopReason: last?.role === "assistant" ? last.stopReason : last?.role,
			}).toEqual({ requests: 0, retryStarts: 0, stopReason: "aborted" });

			await advised.prompt("Explicit request after the cancellation.");
			expect(requests).toHaveLength(1);
		});

		// A refusal's listeners are told independently: the session's run record hears of a hold's refusal of the turn's
		// model call even when a listener told before it (one the loop's caller hands the call) throws. Failure mode: the
		// listener's exception stops the telling, the run's record stays empty, and turn recovery takes the refusal,
		// which reads transient, for a failure to retry: the turn is sent again, which the hold then admits.
		it("ends a turn a hold refuses once when a listener told before the run's record throws", async () => {
			tempDir = TempDir.createSync("@pi-turn-refusal-listener-");
			let asked = 0;
			const requests = captureGatedRequests(() => {
				if (asked++ === 0) return Promise.reject(new Error("503 Service Unavailable: upstream connect error"));
			});
			const { advised, events } = await createRetryingSession();
			const sessionStreamFn = advised.agent.streamFn;
			let told = 0;
			advised.agent.streamFn = (streamModel, context, streamOptions) =>
				sessionStreamFn(streamModel, context, {
					...streamOptions,
					onDispatchRefusal: () => {
						told++;
						throw new Error("listener failure");
					},
				});

			await outcomeOf(advised.prompt("Refused turn."));
			await advised.waitForIdle();
			const last = advised.messages.at(-1);
			expect({
				requests: requests.length,
				retryStarts: events.retryStarts,
				model: advised.model?.id,
				stopReason: last?.role === "assistant" ? last.stopReason : last?.role,
				told,
			}).toEqual({ requests: 0, retryStarts: 0, model: model.id, stopReason: "error", told: 1 });

			await advised.prompt("Explicit request after the refusal.", { origin: "outside" });
			expect(requests).toHaveLength(1);
			expect(requests[0]).toContain("Refused turn.");
		});
	});

	// Failure mode: a background speculative compaction sends its summary request after a clear, past the barrier.
	it("refuses a speculative compaction while repair fails, then speculates after publication", async () => {
		tempDir = TempDir.createSync("@pi-memory-speculation-admission-");
		const speculationCompletion = captureSpeculationCompletion();
		const live: { session?: AgentSession } = {};
		const repair = failingRepair();
		let clearOnSend = false;
		let nearThreshold = false;
		const summarized = Promise.withResolvers<void>();
		const isSummary = (request: string) => request.includes("Summarize");
		const requests = captureMemoryRequests({
			respond: async () => {
				const advised = live.session;
				if (clearOnSend && advised) {
					clearOnSend = false;
					// The turn's own request already left; the clear lands before its post-turn speculation.
					await localBackend.clear(tempDir.path(), tempDir.path(), advised);
					repair.failing = true;
				}
				if (!nearThreshold) return undefined;
				nearThreshold = false;
				return { content: ["Answer near the compaction threshold."], usage: { input: 15_000 } };
			},
			onRequest: request => {
				if (isSummary(request)) summarized.resolve();
			},
		});
		vi.spyOn(localBackend, "start").mockImplementation(() => {});
		await Bun.write(summaryFile(), "CLEARED-SPECULATION-MEMORY");
		const advised = await createAdvisedSession("local", SessionManager.inMemory(tempDir.path()), undefined, {
			"compaction.enabled": true,
			"compaction.asyncEnabled": true,
			"compaction.methodOrder": ["soft"],
			"compaction.thresholdTokens": 20_000,
			"compaction.keepRecentTokens": 1,
			"compaction.autoContinue": false,
		});
		session = advised;
		live.session = advised;
		advised.setAdvisorEnabled(false);
		await advised.prompt("First turn.");
		clearOnSend = true;
		nearThreshold = true;
		await advised.prompt("Second turn nears the threshold.");
		const refusedSpeculation = speculationCompletion();
		if (!refusedSpeculation) throw new Error("Expected the memory-refused speculation to start");
		// Settled either way: refused and idle, or (the failure) its summary request sent.
		await Promise.race([refusedSpeculation, summarized.promise]);
		expect(repair.refused).toBeGreaterThan(0);
		expect(advised.compactionSpeculation).toBe("idle");
		expect(requests.filter(isSummary)).toHaveLength(0);
		repair.failing = false;
		nearThreshold = true;
		await advised.prompt("Third turn nears the threshold again.");
		await summarized.promise;
		for (const request of requests.filter(isSummary)) expect(request).not.toContain("CLEARED-SPECULATION-MEMORY");
	}, 20_000);

	// Failure mode: an automatic compaction that memory refuses (its repair failing with an error that reads transient)
	// is retried with backoff, handed to the next candidate, or handed to the next configured method, each asking the
	// failing repair again and, once it succeeds, sending the refused compaction another way.
	it("ends an automatic compaction memory refuses: no retry, no next candidate, no next method", async () => {
		tempDir = TempDir.createSync("@pi-memory-auto-compaction-refusal-");
		const live: { session?: AgentSession } = {};
		const repair = failingRepair("socket hang up");
		let clearOnSend = false;
		const requests = captureMemoryRequests({
			respond: async () => {
				const advised = live.session;
				if (!clearOnSend || !advised) return undefined;
				clearOnSend = false;
				// The turn's own request already left; the clear lands before its threshold compaction.
				await localBackend.clear(tempDir.path(), tempDir.path(), advised);
				repair.failing = true;
				return { content: ["Answer past the compaction threshold."], usage: { input: 25_000 } };
			},
		});
		vi.spyOn(localBackend, "start").mockImplementation(() => {});
		await Bun.write(summaryFile(), "CLEARED-AUTO-COMPACTION-MEMORY");
		const advised = await createAdvisedSession("local", SessionManager.inMemory(tempDir.path()), undefined, {
			"compaction.enabled": true,
			"compaction.asyncEnabled": false,
			"compaction.methodOrder": ["soft", "handoff"],
			"compaction.thresholdTokens": 20_000,
			"compaction.keepRecentTokens": 1,
			"compaction.autoContinue": false,
			"compaction.handoffSaveToDisk": false,
			"retry.enabled": true,
			"retry.baseDelayMs": 1,
			"retry.maxRetries": 2,
		});
		session = advised;
		live.session = advised;
		advised.setAdvisorEnabled(false);
		const ended: (string | undefined)[] = [];
		advised.subscribe(event => {
			if (event.type === "auto_compaction_end") ended.push(event.errorMessage);
		});
		await advised.prompt("First turn.");
		clearOnSend = true;
		await advised.prompt("Second turn passes the threshold.");
		await advised.waitForIdle();
		// One refusal ends the compaction: the turn's two requests went out, and nothing after them.
		expect({ refused: repair.refused, requests: requests.length, compactions: ended.length }).toEqual({
			refused: 1,
			requests: 2,
			compactions: 1,
		});
		expect(ended[0]).toContain(MEMORY_REFUSAL);
		repair.failing = false;
		await advised.compact();
		expect(requests.length).toBeGreaterThan(2);
		for (const request of requests.slice(2)) expect(request).not.toContain("CLEARED-AUTO-COMPACTION-MEMORY");
	}, 20_000);

	// Failure mode: a manual compaction that memory refuses moves to the next configured method, which asks the failing
	// repair again and, once it succeeds, sends the refused compaction another way.
	it("ends a manual compaction memory refuses without trying the next method", async () => {
		tempDir = TempDir.createSync("@pi-memory-manual-cascade-refusal-");
		const requests = captureMemoryRequests();
		vi.spyOn(localBackend, "start").mockImplementation(() => {});
		await Bun.write(summaryFile(), "CLEARED-MANUAL-CASCADE-MEMORY");
		const advised = await createAdvisedSession("local", SessionManager.inMemory(tempDir.path()), undefined, {
			"compaction.enabled": true,
			"compaction.asyncEnabled": false,
			"compaction.methodOrder": ["soft", "handoff"],
			"compaction.keepRecentTokens": 1,
			"compaction.autoContinue": false,
			"compaction.handoffSaveToDisk": false,
			"retry.enabled": false,
		});
		session = advised;
		advised.setAdvisorEnabled(false);
		await advised.prompt("Establish the source branch.");
		await advised.prompt("Leave a second turn to summarize.");
		requests.length = 0;
		await localBackend.clear(tempDir.path(), tempDir.path(), advised);
		const repair = failingRepair("socket hang up");
		repair.failing = true;
		const outcome = compactionRefusalOf(await outcomeOf(advised.compact()));
		// The compaction ends with the refusal itself: a next method would end it with its own failure or result.
		expect({
			refused: repair.refused,
			requests: requests.length,
			outcome: outcome instanceof Error ? outcome.name : outcome,
		}).toEqual({ refused: 1, requests: 0, outcome: "MemoryPublicationError" });
		repair.failing = false;
		await advised.compact();
		expect(requests.length).toBeGreaterThan(0);
		for (const request of requests) expect(request).not.toContain("CLEARED-MANUAL-CASCADE-MEMORY");
	});

	it.each(refusalDisplayRows())(
		"keeps a refused manual compaction and its cleanup when a %s end subscriber throws",
		async (_label, failure) => {
			tempDir = TempDir.createSync("@pi-memory-manual-subscriber-");
			const requests = captureMemoryRequests();
			vi.spyOn(localBackend, "start").mockImplementation(() => {});
			await Bun.write(summaryFile(), "CLEARED-MANUAL-SUBSCRIBER-MEMORY");
			const advised = await createAdvisedSession("local", SessionManager.inMemory(tempDir.path()), undefined, {
				"compaction.enabled": true,
				"compaction.asyncEnabled": false,
				"compaction.methodOrder": ["soft"],
				"compaction.keepRecentTokens": 1,
				"compaction.autoContinue": false,
				"retry.enabled": false,
			});
			session = advised;
			advised.setAdvisorEnabled(false);
			await advised.prompt("First turn to compact.");
			await advised.prompt("A retained second turn.");
			await localBackend.clear(tempDir.path(), tempDir.path(), advised);
			const repair = failingRepair();
			repair.failing = true;
			const originals = recordMemoryRefusals();
			const later: Array<{ aborted: boolean; errorMessage?: string }> = [];
			const first = advised.subscribe(event => {
				if (event.type === "manual_compaction_end") throw failure;
			});
			const second = advised.subscribe(event => {
				if (event.type === "manual_compaction_end") later.push(event);
			});
			try {
				const reason = compactionRefusalOf(await outcomeOf(advised.compact()));
				expect(originals).toHaveLength(1);
				expect({
					originalRefusal: reason === originals[0],
					laterEnds: later.length,
					compacting: advised.isCompacting,
				}).toEqual({ originalRefusal: true, laterEnds: 1, compacting: false });
				expect(later[0]).toMatchObject({ aborted: false, errorMessage: expect.stringContaining(MEMORY_REFUSAL) });
				repair.failing = false;
				await expectUsableAfter(advised, requests, "Usable after the failed end subscriber.");
			} finally {
				first();
				second();
				repair.failing = false;
			}
		},
	);

	it.each(["accepted primary refusal", "ordinary primary failure (control)"] as const)(
		"preserves an automatic %s through the real extension handler and onError listener",
		async kind => {
			tempDir = TempDir.createSync("@pi-memory-auto-notification-error-");
			let failing = false;
			let notify = true;
			const requests = captureMemoryRequests({
				respond: async () =>
					failing ? { stopReason: "error", errorMessage: "400 genuine automatic primary failure" } : undefined,
			});
			vi.spyOn(localBackend, "start").mockImplementation(() => {});
			const handlerFailure = new Error("automatic compaction extension handler failed");
			const notificationFailure = new Error("automatic compaction error listener failed");
			const advised = await createAdvisedSession(
				"local",
				SessionManager.inMemory(tempDir.path()),
				undefined,
				{
					"compaction.enabled": true,
					"compaction.asyncEnabled": false,
					"compaction.methodOrder": ["soft"],
					"compaction.keepRecentTokens": 1,
					"compaction.autoContinue": false,
					"retry.enabled": false,
				},
				[
					pi => {
						pi.on("auto_compaction_end", () => {
							if (notify) throw handlerFailure;
						});
					},
				],
			);
			session = advised;
			advised.setAdvisorEnabled(false);
			const runner = advised.extensionRunner;
			if (!runner) throw new Error("Expected the real extension runner");
			const observed: string[] = [];
			const unsubscribe = runner.onError(event => {
				if (event.event !== "auto_compaction_end") return;
				observed.push(event.error);
				throw notificationFailure;
			});
			const originals = recordMemoryRefusals();
			const repair = failingRepair();
			const warn = vi.spyOn(logger, "warn");
			try {
				await advised.prompt("Establish the automatic notification source branch.");
				await advised.prompt("Leave another turn for automatic notification compaction.");
				if (kind === "accepted primary refusal") {
					await localBackend.clear(tempDir.path(), tempDir.path(), advised);
					repair.failing = true;
				} else {
					failing = true;
				}
				const outcome = await advised.runIdleCompaction().then(
					() => ({ rejected: false, reason: undefined }),
					reason => ({ rejected: true, reason }),
				);
				expect(observed).toEqual([handlerFailure.message]);
				expect(outcome.rejected).toBe(true);
				if (kind === "accepted primary refusal") {
					expect(originals).toHaveLength(1);
					expect(outcome.reason).toBe(originals[0]);
					expect(warn.mock.calls.some(([, context]) => context?.error === notificationFailure)).toBe(true);
				} else {
					expect(originals).toEqual([]);
					expect(outcome.reason).toBe(notificationFailure);
				}
				expect(advised.isCompacting).toBe(false);
				notify = false;
				repair.failing = failing = false;
				await expectUsableAfter(advised, requests, "A usable answer after the automatic notification failure.");
				await advised.compact();
				expect(advised.sessionManager.getBranch().at(-1)?.type).toBe("compaction");
			} finally {
				unsubscribe();
			}
		},
	);

	it.each(["committed result", "commit failure", "completion observer failure", "error observer failure"] as const)(
		"keeps an optional display-summary refusal separate from the manual %s",
		async ending => {
			tempDir = TempDir.createSync("@pi-memory-optional-manual-summary-");
			const live: { session?: AgentSession } = {};
			let refuseDisplay = false;
			const originals = recordMemoryRefusals();
			const requests = captureMemoryRequests({
				beforeDispatch: async (_context, options) => {
					if (!refuseDisplay || options?.disableReasoning !== true || !live.session) return;
					refuseDisplay = false;
					await localBackend.clear(tempDir.path(), tempDir.path(), live.session);
				},
			});
			vi.spyOn(localBackend, "start").mockImplementation(() => {});
			const advised = await createAdvisedSession("local", SessionManager.inMemory(tempDir.path()), undefined, {
				"compaction.enabled": true,
				"compaction.asyncEnabled": false,
				"compaction.methodOrder": ["soft"],
				"compaction.keepRecentTokens": 1,
				"compaction.autoContinue": false,
				"retry.enabled": false,
			});
			session = live.session = advised;
			advised.setAdvisorEnabled(false);
			await advised.prompt("Establish the optional-summary source branch.");
			await advised.prompt("Leave another turn to summarize.");
			const ends: Array<{ result?: CompactionResult; aborted: boolean; errorMessage?: string }> = [];
			advised.subscribe(event => {
				if (event.type === "manual_compaction_end") {
					ends.push({ result: event.result, aborted: event.aborted, errorMessage: event.errorMessage });
				}
			});
			const genuine = new Error(`genuine ${ending}`);
			const errorObserverFailure = new Error("genuine optional-summary error observer failure");
			const observerErrors: Error[] = [];
			const append = advised.sessionManager.appendCompaction.bind(advised.sessionManager);
			const committing = vi.spyOn(advised.sessionManager, "appendCompaction").mockImplementation((...args) => {
				if (ending === "commit failure") throw genuine;
				return append(...args);
			});
			refuseDisplay = true;
			const outcome = await advised
				.compact(undefined, {
					onComplete: () => {
						if (ending === "completion observer failure" || ending === "error observer failure") throw genuine;
					},
					onError: error => {
						observerErrors.push(error);
						if (ending === "error observer failure") throw errorObserverFailure;
					},
				})
				.then(
					result => ({ result }),
					error => ({ error }),
				);
			expect(originals).toHaveLength(1);
			expect(originals[0]).toMatchObject({ name: "MemoryPublicationError" });
			expect(advised.isCompacting).toBe(false);
			if (ending === "committed result") {
				if (!("result" in outcome)) throw outcome.error;
				expect(outcome.result.summary).toContain("Keep the current task");
				expect(outcome.result.shortSummary).toBeUndefined();
				expect(ends).toEqual([{ result: outcome.result, aborted: false, errorMessage: undefined }]);
				expect(observerErrors).toEqual([]);
			} else {
				expect(outcome).toEqual({ error: ending === "error observer failure" ? errorObserverFailure : genuine });
				expect(observerErrors).toEqual([genuine]);
				expect(ends).toEqual([{ result: undefined, aborted: false, errorMessage: genuine.message }]);
			}
			committing.mockRestore();
			await expectUsableAfter(advised, requests, "A usable session after optional display refusal.");
		},
	);

	it.each(["accepted primary refusal", "ordinary primary failure (control)"] as const)(
		"preserves a manual %s when the real synchronous onError callback throws",
		async kind => {
			tempDir = TempDir.createSync("@pi-memory-manual-error-observer-");
			let failing = false;
			const requests = captureMemoryRequests({
				respond: async () =>
					failing ? { stopReason: "error", errorMessage: "400 genuine primary failure" } : undefined,
			});
			vi.spyOn(localBackend, "start").mockImplementation(() => {});
			const advised = await createAdvisedSession("local", SessionManager.inMemory(tempDir.path()), undefined, {
				"compaction.enabled": true,
				"compaction.asyncEnabled": false,
				"compaction.methodOrder": ["soft"],
				"compaction.keepRecentTokens": 1,
				"compaction.autoContinue": false,
				"retry.enabled": false,
			});
			session = advised;
			advised.setAdvisorEnabled(false);
			await advised.prompt("Establish the error-observer source branch.");
			await advised.prompt("Leave another turn for the observer compaction.");
			const originals = recordMemoryRefusals();
			const repair = failingRepair();
			if (kind === "accepted primary refusal") {
				await localBackend.clear(tempDir.path(), tempDir.path(), advised);
				repair.failing = true;
			} else {
				failing = true;
			}
			const callbackFailure = new Error("synchronous manual error observer failed");
			const observed: Error[] = [];
			const warn = vi.spyOn(logger, "warn");
			const outcome = await outcomeOf(
				advised.compact(undefined, {
					onError: error => {
						observed.push(error);
						throw callbackFailure;
					},
				}),
			);
			expect(observed).toHaveLength(1);
			if (kind === "accepted primary refusal") {
				expect(originals).toHaveLength(1);
				expect(outcome).toBe(originals[0]);
				expect(observed[0]).toBe(originals[0]);
				expect(warn.mock.calls.some(([, context]) => context?.error === callbackFailure)).toBe(true);
			} else {
				expect(originals).toEqual([]);
				expect(observed[0]?.message).toContain("genuine primary failure");
				expect(outcome).toBe(callbackFailure);
			}
			expect(advised.isCompacting).toBe(false);
			repair.failing = failing = false;
			await expectUsableAfter(advised, requests, "Later usable session after the real manual callback.");
			await advised.compact();
			expect(advised.sessionManager.getBranch().at(-1)?.type).toBe("compaction");
		},
	);

	it("reports a later genuine primary failure after an optional-only no-reduction summary", async () => {
		tempDir = TempDir.createSync("@pi-memory-optional-no-reduction-");
		const live: { session?: AgentSession } = {};
		let compacting = false;
		let refuseDisplay = true;
		let handoffStarted = false;
		const originals = recordMemoryRefusals();
		const requests = captureMemoryRequests({
			beforeDispatch: async (_context, options) => {
				if (!compacting || !refuseDisplay || options?.disableReasoning !== true || !live.session) return;
				refuseDisplay = false;
				await localBackend.clear(tempDir.path(), tempDir.path(), live.session);
			},
			respond: async () => {
				if (!compacting) return undefined;
				if (handoffStarted)
					return { stopReason: "error", errorMessage: "400 genuine later handoff primary failure" };
				return { content: ["oversized summary ".repeat(20_000)] };
			},
		});
		vi.spyOn(localBackend, "start").mockImplementation(() => {});
		const advised = await createAdvisedSession("local", SessionManager.inMemory(tempDir.path()), undefined, {
			"compaction.enabled": true,
			"compaction.asyncEnabled": false,
			"compaction.methodOrder": ["soft", "handoff"],
			"compaction.keepRecentTokens": 1,
			"compaction.autoContinue": false,
			"compaction.handoffSaveToDisk": false,
			"retry.enabled": false,
		});
		session = live.session = advised;
		advised.setAdvisorEnabled(false);
		await advised.prompt("First turn before the no-reduction test.");
		await advised.prompt("Second turn before the no-reduction test.");
		const ends: Array<{ action: string; errorMessage?: string; result?: CompactionResult }> = [];
		advised.subscribe(event => {
			if (event.type === "auto_compaction_start" && event.action === "handoff") handoffStarted = true;
			if (event.type === "auto_compaction_end") {
				ends.push({ action: event.action, errorMessage: event.errorMessage, result: event.result });
			}
		});
		compacting = true;
		await advised.runIdleCompaction();
		expect(originals).toHaveLength(1);
		expect(originals[0]).toMatchObject({ name: "MemoryPublicationError" });
		expect(ends).toEqual([
			{
				action: "context-full",
				result: undefined,
				errorMessage: expect.stringContaining("would not reduce context"),
			},
			{
				action: "handoff",
				result: undefined,
				errorMessage: expect.stringContaining("genuine later handoff primary failure"),
			},
		]);
		expect(ends[1]?.errorMessage).not.toContain(MEMORY_REFUSAL);
		expect(advised.sessionManager.getBranch().some(entry => entry.type === "compaction")).toBe(false);
		expect(advised.isCompacting).toBe(false);
		compacting = false;
		await expectUsableAfter(advised, requests, "A valid later turn after no-reduction fallback.");
	});

	it.each(["late primary refusal", "ordinary sibling failure (control)", "outer cancellation (control)"] as const)(
		"joins the real split-summary lifetime for %s before later methods or admissions",
		async ending => {
			tempDir = TempDir.createSync("@pi-memory-split-summary-lifetime-");
			let compacting = false;
			let summaryEntries = 0;
			let primarySends = 0;
			let admissions = 0;
			let settled = false;
			const firstSent = Promise.withResolvers<void>();
			const siblingHeld = Promise.withResolvers<void>();
			const firstFailed = Promise.withResolvers<void>();
			const releaseEnd = Promise.withResolvers<void>();
			const methods: string[] = [];
			const ends: Array<{ action: string; errorMessage?: string }> = [];
			const originals = recordMemoryRefusals();
			const requests = captureMemoryRequests({
				beforeDispatch: async (_context, options) => {
					if (!compacting || options?.disableReasoning === true || ++summaryEntries !== 2) return;
					await firstSent.promise;
					agentPauseGate.pause();
					siblingHeld.resolve();
				},
				onRequest: () => {
					if (compacting) {
						primarySends++;
						firstSent.resolve();
					}
				},
				respond: async () => {
					if (!compacting) return undefined;
					if (primarySends === 1) {
						await siblingHeld.promise;
						firstFailed.resolve();
						return { stopReason: "error", errorMessage: "400 original split primary failure" };
					}
					if (ending === "ordinary sibling failure (control)") {
						return { stopReason: "error", errorMessage: "400 second split primary failure" };
					}
					return undefined;
				},
			});
			vi.spyOn(localBackend, "start").mockImplementation(() => {});
			const advised = await createAdvisedSession(
				"local",
				SessionManager.inMemory(tempDir.path()),
				undefined,
				{
					"compaction.enabled": true,
					"compaction.asyncEnabled": false,
					"compaction.methodOrder": ending === "late primary refusal" ? ["soft", "handoff"] : ["soft"],
					"compaction.keepRecentTokens": 1,
					"compaction.autoContinue": false,
					"compaction.handoffSaveToDisk": false,
					"retry.enabled": false,
				},
				[
					pi => {
						pi.on("auto_compaction_end", async event => {
							if (event.errorMessage?.includes("original split primary failure")) await releaseEnd.promise;
						});
					},
				],
			);
			session = advised;
			advised.setAdvisorEnabled(false);
			await advised.prompt("History before the split turn.");
			await advised.prompt("The user prefix of the split turn.");
			const prepare = SessionMemory.prototype.prepareMemoryRequest;
			vi.spyOn(SessionMemory.prototype, "prepareMemoryRequest").mockImplementation(
				function (this: SessionMemory, signal, onRefusal) {
					if (compacting) admissions++;
					return prepare.call(this, signal, onRefusal);
				},
			);
			advised.subscribe(event => {
				if (event.type === "auto_compaction_start") methods.push(event.action);
				if (event.type === "auto_compaction_end")
					ends.push({ action: event.action, errorMessage: event.errorMessage });
			});
			onTestFinished(() => {
				agentPauseGate.resume();
				releaseEnd.resolve();
			});
			compacting = true;
			const pending = (ending === "late primary refusal" ? advised.runIdleCompaction() : advised.compact())
				.then(
					result => ({ result }),
					error => ({ error }),
				)
				.finally(() => {
					settled = true;
				});
			try {
				await siblingHeld.promise;
				await firstFailed.promise;
				await flush();
				const beforeSiblingSettles = {
					settled,
					methods: [...methods],
					ends: ends.length,
					admissions,
					primarySends,
					refusals: originals.length,
				};
				if (ending === "outer cancellation (control)") {
					await advised.abort();
				} else {
					if (ending === "late primary refusal") await localBackend.clear(tempDir.path(), tempDir.path(), advised);
					agentPauseGate.resume();
				}
				await flush();
				releaseEnd.resolve();
				const outcome = await pending;
				if (ending === "late primary refusal") {
					expect(originals[0]).toMatchObject({ name: "MemoryPublicationError" });
				}
				expect(beforeSiblingSettles).toEqual({
					settled: false,
					methods: ending === "late primary refusal" ? ["context-full"] : [],
					ends: 0,
					admissions: 1,
					primarySends: 1,
					refusals: 0,
				});
				if (ending === "late primary refusal") {
					expect({ methods, admissions, primarySends }).toEqual({
						methods: ["context-full"],
						admissions: 1,
						primarySends: 1,
					});
					expect(ends).toEqual([
						{ action: "context-full", errorMessage: expect.stringContaining(MEMORY_REFUSAL) },
					]);
				} else if (ending === "ordinary sibling failure (control)") {
					expect(outcome).toMatchObject({
						error: { message: expect.stringContaining("original split primary failure") },
					});
					expect(primarySends).toBe(2);
					expect(originals).toEqual([]);
				} else {
					expect(advised.isCompacting).toBe(false);
					expect(primarySends).toBe(1);
					expect(originals).toEqual([]);
				}
				expect(advised.isCompacting).toBe(false);
				agentPauseGate.resume();
				compacting = false;
				await expectUsableAfter(advised, requests, "Valid later use after the split-summary join.");
			} finally {
				agentPauseGate.resume();
				releaseEnd.resolve();
				await pending;
			}
		},
	);

	// Failure mode: a speculative native compaction that memory refuses at its send marks native compaction failed for
	// the session, so the next speculation, once memory is republished, summarizes locally instead of natively.
	it("keeps native speculation after memory refuses a speculative native compaction", async () => {
		tempDir = TempDir.createSync("@pi-memory-speculation-demotion-");
		const speculationCompletion = captureSpeculationCompletion();
		const entered = Promise.withResolvers<void>();
		const release = Promise.withResolvers<void>();
		let pause = false;
		let waiting = false;
		let nearThreshold = false;
		const isSummary = (request: string) => request.includes("Summarize");
		const requests = captureMemoryRequests({
			beforeNative: async () => {
				if (!pause) return;
				pause = false;
				waiting = true;
				entered.resolve();
				await release.promise;
			},
			respond: async () => {
				if (!nearThreshold) return undefined;
				nearThreshold = false;
				return { content: ["Answer near the compaction threshold."], usage: { input: 15_000 } };
			},
		});
		const wire: string[] = [];
		vi.spyOn(globalThis, "fetch").mockImplementation(
			asGlobalFetch(async (_input, init) => {
				wire.push(requestBodyText(init) ?? "");
				return anthropicCompactionAnswer("speculative_compaction", "Native summary.", "native-signature");
			}),
		);
		vi.spyOn(localBackend, "start").mockImplementation(() => {});
		await Bun.write(summaryFile(), "CLEARED-SPECULATION-DEMOTION-MEMORY");
		const advised = await createAdvisedSession("local", SessionManager.inMemory(tempDir.path()), undefined, {
			"compaction.enabled": true,
			"compaction.asyncEnabled": true,
			"compaction.methodOrder": ["remote", "soft"],
			"compaction.thresholdTokens": 20_000,
			"compaction.keepRecentTokens": 1,
			"compaction.autoContinue": false,
			"retry.enabled": false,
			"retry.modelFallback": false,
		});
		session = advised;
		advised.setAdvisorEnabled(false);
		const native = getBundledModel("anthropic", "claude-opus-5-5");
		if (!native) throw new Error("Expected the native compaction model fixture");
		await advised.setModel(native);
		await advised.prompt("First turn.");
		pause = true;
		nearThreshold = true;
		await advised.prompt("Second turn nears the threshold.");
		const refusedSpeculation = speculationCompletion();
		try {
			if (!refusedSpeculation) throw new Error("Expected the native speculation to start");
			await entered.promise;
			expect(waiting).toBe(true);
			// Memory clears while the speculation's native request waits at its send, and its repair fails.
			await localBackend.clear(tempDir.path(), tempDir.path(), advised);
			const repair = failingRepair();
			repair.failing = true;
			release.resolve();
			await refusedSpeculation;
			expect(advised.compactionSpeculation).toBe("idle");
			expect(wire).toHaveLength(0);
			repair.failing = false;
			nearThreshold = true;
			await advised.prompt("Third turn nears the threshold again.");
			const nextSpeculation = speculationCompletion();
			if (!nextSpeculation || nextSpeculation === refusedSpeculation)
				throw new Error("Expected the next native speculation to start");
			await nextSpeculation;
			expect(wire.length > 0 || requests.some(isSummary)).toBe(true);
			expect({ native: wire.length, local: requests.filter(isSummary).length }).toEqual({ native: 1, local: 0 });
			expect(wire[0]).not.toContain("CLEARED-SPECULATION-DEMOTION-MEMORY");
		} finally {
			release.resolve();
		}
	}, 20_000);

	// Failure mode: memory cleared while the provider prepares a request (`onPayload`, auth, request recording) still
	// leaves in the payload, because the request was admitted only at provider entry.
	it.each(["primary", "side"] as const)(
		"dispatches no %s payload when memory clears after provider entry, then recovers",
		async lane => {
			tempDir = TempDir.createSync("@pi-memory-provider-window-");
			const wire = captureProviderWire();
			vi.spyOn(localBackend, "start").mockImplementation(() => {});
			await Bun.write(summaryFile(), "CLEARED-AFTER-PROVIDER-ENTRY");
			let clearDuringPayload: (() => Promise<void>) | undefined;
			const payloadHook: ExtensionFactory = pi => {
				pi.on("before_provider_request", async () => {
					const clear = clearDuringPayload;
					clearDuringPayload = undefined;
					await clear?.();
				});
			};
			const advised = await createAdvisedSession("local", SessionManager.inMemory(tempDir.path()), undefined, {}, [
				payloadHook,
			]);
			session = advised;
			advised.setAdvisorEnabled(false);
			const send = (text: string) =>
				lane === "primary"
					? advised.prompt(text, { origin: "outside" })
					: advised.runEphemeralTurn({ promptText: text, tools: false });
			clearDuringPayload = () => localBackend.clear(tempDir.path(), tempDir.path(), advised);
			const outcome = await outcomeOf(send("Built before the clear."));
			expect(wire).toHaveLength(0);
			expectMemoryRefusal(outcome, advised);
			await send("Sent after a valid publication.");
			expect(wire).toHaveLength(1);
			expect(wire[0]).not.toContain("CLEARED-AFTER-PROVIDER-ENTRY");
		},
	);

	// Failure mode: after a clear the prompt-cache warmer still holds the last request and replays it as it was sent,
	// without the request's memory admission, with the cleared memory.
	it("stops warming the cache of a request sent before a memory clear", async () => {
		tempDir = TempDir.createSync("@pi-memory-cache-warmer-");
		captureProviderWire(4_096);
		vi.spyOn(localBackend, "start").mockImplementation(() => {});
		await Bun.write(summaryFile(), "CLEARED-WARMED-MEMORY");
		const advised = await createAdvisedSession("local", SessionManager.inMemory(tempDir.path()), undefined, {
			"providers.cacheWarming": "idle",
		});
		session = advised;
		advised.setAdvisorEnabled(false);
		advised.setThinkingLevel("off");
		await advised.prompt("Warm this prompt.");
		await advised.waitForIdle();
		expect(advised.cacheWarmingStatus?.state).toBe("scheduled");
		await localBackend.clear(tempDir.path(), tempDir.path(), advised);
		expect(advised.cacheWarmingStatus?.state).toBe("inactive");
	});

	// Failure mode: the prompt-cache warmer keeps the replay of a request a run answered scheduled after the next run's
	// request was refused, so the replay, a model call, fires although no request followed the refusal.
	it("stops warming the cache once a run ends refused", async () => {
		tempDir = TempDir.createSync("@pi-memory-cache-warmer-refused-");
		captureProviderWire(4_096);
		vi.spyOn(localBackend, "start").mockImplementation(() => {});
		await Bun.write(summaryFile(), "WARMED-MEMORY");
		const advised = await createAdvisedSession("local", SessionManager.inMemory(tempDir.path()), undefined, {
			"providers.cacheWarming": "idle",
		});
		session = advised;
		advised.setAdvisorEnabled(false);
		advised.setThinkingLevel("off");
		await advised.prompt("Warm this prompt.", { origin: "outside" });
		await advised.waitForIdle();
		expect(advised.cacheWarmingStatus?.state).toBe("scheduled");

		// The next run's request is refused by its dispatch hold, which the run records as its own refusal.
		const refusal = new RangeError("refused before the request");
		advised.agent.streamFn = async () => {
			advised.primaryRunRefusalRecorder()(refusal);
			throw refusal;
		};
		await advised.prompt("Next request.", { origin: "outside" }).catch(() => {});
		await advised.waitForIdle();
		expect(advised.messages.at(-1)).toMatchObject({ role: "assistant", stopReason: "error" });
		// Stopped by the refusal, not by another stop of the warmer.
		expect(advised.cacheWarmingStatus).toMatchObject({ state: "inactive", reason: "agent run refused" });
	});

	// Failure mode: after a failed switch, Hindsight or Mnemopi recall and mental models drop what the source session had
	// (no clear), or keep what a clear during the switch removed, in the next request, the prompt, the advisors or a reopen.
	it.each([
		["mnemopi", false],
		["mnemopi", true],
		["hindsight", false],
		["hindsight", true],
	] as const)(
		"reconciles %s recall and mental models after a failed switch (clear=%p)",
		async (backendName, clear) => {
			tempDir = TempDir.createSync("@pi-memory-backend-rollback-");
			const requests = captureMemoryRequests();
			const recalled = "DEPLOY-HOST-RECALLED-BEFORE-CLEAR";
			const mentalModel = "MENTAL-MODEL-BEFORE-CLEAR";
			vi.spyOn(HindsightApi.prototype, "createBank").mockResolvedValue({} as never);
			const recall = vi.spyOn(HindsightApi.prototype, "recall").mockResolvedValue({
				results: [{ id: "host", text: recalled, type: "world" }],
			} as never);
			const models = vi.spyOn(HindsightApi.prototype, "listMentalModels").mockResolvedValue({
				items: [{ id: "host-model", bank_id: "memory-recovery", name: "Host model", content: mentalModel }],
			} as never);
			const backend = backendName === "mnemopi" ? mnemopiBackend : hindsightBackend;
			let started = Promise.withResolvers<void>();
			const start = backend.start;
			vi.spyOn(backend, "start").mockImplementation(async options => {
				try {
					await start.call(backend, options);
				} finally {
					started.resolve();
				}
			});
			const overrides = {
				"mnemopi.dbPath": tempDir.join("mnemopi.db"),
				"mnemopi.scoping": "global",
				"mnemopi.autoRecall": true,
				"hindsight.apiUrl": "http://127.0.0.1:1",
				"hindsight.bankId": "memory-recovery",
				"hindsight.autoRecall": true,
				"hindsight.autoRetain": false,
				"hindsight.mentalModelsEnabled": true,
			};
			const advised = await createAdvisedSession(backendName, undefined, undefined, overrides);
			session = advised;
			await started.promise;
			await advised.advisorCostRestore;
			advised.setAdvisorEnabled(false);
			if (backendName === "mnemopi") {
				const state = getMnemopiSessionState(advised);
				if (!state) throw new Error("Expected the actual Mnemopi backend to start");
				await state.rememberScoped(recalled);
			} else {
				await advised.getHindsightSessionState()?.mentalModelsLoadPromise;
			}
			await advised.prompt("Where is the deploy host?");
			expect(requests[0]).toContain(recalled);
			if (backendName === "hindsight") expect(requests[0]).toContain(mentalModel);
			await advised.refreshBaseSystemPrompt();
			const previousPrompt = [...advised.systemPrompt];
			const target = await targetSessionFile();
			let clearing: Promise<void> | undefined;
			vi.spyOn(SessionAdvisors.prototype, "restoreCost").mockImplementationOnce(() => {
				if (clear) clearing = backend.clear(tempDir.path(), tempDir.path(), advised);
				throw new Error("forced backend-clear switch failure");
			});
			await expect(advised.switchSession(target)).rejects.toThrow("forced backend-clear switch failure");
			if (!clear) expect(advised.systemPrompt).toEqual(previousPrompt);
			recall.mockResolvedValue({ results: [] } as never);
			models.mockResolvedValue({ items: [] } as never);
			await clearing;
			requests.length = 0;
			await advised.runEphemeralTurn({ promptText: "Continue after the clear.", tools: false });
			await advised.refreshBaseSystemPrompt();
			const view = await backend.buildDeveloperInstructions(
				tempDir.path(),
				tempDir.path(),
				advised.settings,
				advised,
			);
			for (const text of [requests[0], advised.systemPrompt.join("\n"), rebuiltAdvisorPrompt(advised), view ?? ""]) {
				if (clear) {
					expect(text).not.toContain(recalled);
					expect(text).not.toContain(mentalModel);
				} else {
					expect(text).toContain(recalled);
					if (backendName === "hindsight") expect(text).toContain(mentalModel);
				}
			}
			expect(requests).toHaveLength(1);
			if (!clear) expect(requests[0]?.match(new RegExp(recalled, "g"))).toHaveLength(1);
			if (clear) {
				const file = advised.sessionManager.getSessionFile();
				if (!file) throw new Error("Expected a source transcript to reopen");
				await advised.sessionManager.flush();
				await advised.dispose();
				started = Promise.withResolvers<void>();
				const manager = await SessionManager.open(file, tempDir.path());
				const reopened = await createAdvisedSession(backendName, manager, undefined, overrides);
				session = reopened;
				await started.promise;
				await reopened.getHindsightSessionState()?.mentalModelsLoadPromise;
				reopened.setAdvisorEnabled(false);
				requests.length = 0;
				await reopened.prompt("Continue after reopening the cleared source.");
				expect(requests).toHaveLength(1);
				// The first-turn recall the transcript recorded is history: the reopen sends that block again, never a fresh
				// recall from the cleared bank, and Mnemopi reports that the clear removed what it recalled.
				expect(requests[0]).toContain(recalled);
				if (backendName === "mnemopi") expect(requests[0]).toContain("No longer in memory");
				expect(requests[0]).not.toContain(mentalModel);
				expect(rebuiltAdvisorPrompt(reopened)).not.toContain(recalled);
			}
		},
	);

	// Failure mode: after a clear, `/tree` back to a reply sent before it gives the live session one memory and a reopen of
	// that same selected branch another.
	it("gives the live session and a reopen of a branch /tree selected before a clear the same memory", async () => {
		tempDir = TempDir.createSync("@pi-memory-tree-differential-");
		const requests = captureMemoryRequests();
		vi.spyOn(localBackend, "start").mockImplementation(() => {});
		await Bun.write(summaryFile(), "SELECTED-BRANCH-MEMORY");
		const advised = await createAdvisedSession("local");
		session = advised;
		advised.setAdvisorEnabled(false);
		await advised.prompt("First branch.");
		const firstReply = advised.sessionManager
			.getBranch()
			.find(entry => entry.type === "message" && entry.message.role === "assistant");
		if (!firstReply) throw new Error("Expected the first branch's reply");
		await localBackend.clear(tempDir.path(), tempDir.path(), advised);
		await advised.prompt("After the clear.");
		expect(requests.at(-1)).not.toContain("SELECTED-BRANCH-MEMORY");
		await advised.navigateTree(firstReply.id, { summarize: false });
		await advised.prompt("Continue the selected branch.");
		const live = requests.at(-1);
		const file = advised.sessionManager.getSessionFile();
		if (!file) throw new Error("Expected a persisted session");
		const leaf = advised.sessionManager.getLeafId();
		await advised.sessionManager.flush();
		await advised.dispose();
		const manager = await SessionManager.open(file, tempDir.path());
		if (leaf) manager.branch(leaf);
		const reopened = await createAdvisedSession("local", manager);
		session = reopened;
		reopened.setAdvisorEnabled(false);
		await reopened.prompt("Continue the selected branch.");
		const resumed = requests.at(-1);
		const systemOf = (request: string | undefined) => JSON.stringify(JSON.parse(request ?? "{}").systemPrompt);
		expect(systemOf(resumed)).toBe(systemOf(live));
	});

	// Failure mode: a native or remote compaction that memory clears while its request waits at the provider entry sends
	// the cleared prompt, or the session cannot compact again after a republished prompt.
	it.each(["native", "remote"] as const)(
		"blocks late-cleared %s compaction before provider dispatch, then recovers",
		async lane => {
			tempDir = TempDir.createSync("@pi-memory-native-remote-admission-");
			const entered = Promise.withResolvers<void>();
			const release = Promise.withResolvers<void>();
			let hold = true;
			const pauseRequest = async () => {
				if (!hold) return;
				hold = false;
				entered.resolve();
				await release.promise;
			};
			let nativeContext: Context | undefined;
			captureMemoryRequests({
				beforeNative: async context => {
					if (hold) nativeContext = context;
					await pauseRequest();
				},
			});
			const wire: string[] = [];
			vi.spyOn(globalThis, "fetch").mockImplementation(
				asGlobalFetch(async (_input, init) => {
					wire.push(requestBodyText(init) ?? "");
					if (lane === "remote") return Response.json({ summary: "Safe remote summary." });
					return anthropicCompactionAnswer(
						"memory_compaction",
						"Safe native summary.",
						"safe-compaction-signature",
					);
				}),
			);
			vi.spyOn(localBackend, "start").mockImplementation(() => {});
			await Bun.write(summaryFile(), "CLEARED-NATIVE-PROMPT");
			const advised = await createAdvisedSession("local", undefined, undefined, {
				"compaction.enabled": true,
				"compaction.methodOrder": ["remote"],
				"compaction.keepRecentTokens": 1,
				"compaction.autoContinue": false,
				"compaction.asyncEnabled": false,
				"retry.enabled": false,
				"retry.modelFallback": false,
				...(lane === "remote" ? { "compaction.remoteEndpoint": "https://memory-compaction.invalid/summary" } : {}),
			});
			session = advised;
			advised.setAdvisorEnabled(false);
			const selected = getBundledModel("anthropic", lane === "native" ? "claude-opus-5-5" : "claude-haiku-4-5");
			if (!selected) throw new Error("Expected the compaction model fixture");
			expect(shouldUseAnthropicNativeCompaction(selected)).toBe(lane === "native");
			await advised.setModel(selected);
			await advised.prompt("First turn to compact.");
			await advised.prompt("A retained second turn.");
			if (lane === "remote") {
				const runner = advised.extensionRunner;
				if (!runner) throw new Error("Expected the real extension runner");
				const hasHandlers = runner.hasHandlers.bind(runner);
				vi.spyOn(runner, "hasHandlers").mockImplementation(
					event => event === "before_provider_request" || hasHandlers(event),
				);
				vi.spyOn(runner, "emitBeforeProviderRequest").mockImplementation(async () => {
					await pauseRequest();
					return undefined;
				});
			}
			const compacting = outcomeOf(advised.compact());
			let restoreBuild: (() => void) | undefined;
			let failure: unknown;
			try {
				await Promise.race([
					entered.promise,
					compacting.then(cause => {
						throw new Error("Compaction did not reach its dispatch checkpoint", { cause });
					}),
				]);
				if (lane === "native") expect(nativeContext?.systemPrompt?.join("\n")).toContain("CLEARED-NATIVE-PROMPT");
				await localBackend.clear(tempDir.path(), tempDir.path(), advised);
				const build = vi
					.spyOn(localBackend, "buildDeveloperInstructions")
					.mockRejectedValue(new Error("clear refresh failed"));
				restoreBuild = build.mockRestore.bind(build);
			} finally {
				release.resolve();
				failure = await compacting;
			}
			expect(wire).toHaveLength(0);
			expect(compactionRefusalOf(failure)).toMatchObject({ name: "MemoryPublicationError" });
			restoreBuild?.();
			await advised.compact();
			expect(wire.length).toBeGreaterThan(0);
			for (const body of wire) expect(body).not.toContain("CLEARED-NATIVE-PROMPT");
		},
		60_000,
	);

	// Failure mode: native Codex compaction enters below the provider's stream, so a clear that lands while its transport
	// attests the send (after the compaction's memory admission) still sends the cleared prompt over the socket or SSE.
	it.each(["websocket", "sse"] as const)(
		"refuses a native Codex %s compaction when memory clears while its send attests, then recovers",
		async transport => {
			tempDir = TempDir.createSync("@pi-memory-codex-compaction-");
			captureMemoryRequests();
			vi.spyOn(localBackend, "start").mockImplementation(() => {});
			await Bun.write(summaryFile(), "CLEARED-CODEX-PROMPT");
			const bundled = getBundledModel("openai-codex", "gpt-5.6-sol");
			if (!bundled) throw new Error("Expected bundled openai-codex/gpt-5.6-sol");
			const codex: Model = { ...bundled, preferWebsockets: transport === "websocket" };
			const keys = authStorage.keys;
			onTestFinished(() => {
				keys.removeRuntime("openai-codex");
			});
			authStorage.keys.setRuntime("openai-codex", codexToken());
			const sse: string[] = [];
			vi.spyOn(globalThis, "fetch").mockImplementation(
				asGlobalFetch(async (_input, init) => {
					sse.push(requestBodyText(init) ?? "");
					return new Response(
						CODEX_COMPACTION_EVENTS.map(event => `data: ${JSON.stringify(event)}\n\n`).join(""),
						{ headers: { "content-type": "text/event-stream" } },
					);
				}),
			);
			CodexCompactionSocket.frames = [];
			globalThis.WebSocket = CodexCompactionSocket as unknown as typeof WebSocket;
			const advised = await createAdvisedSession("local", undefined, undefined, {
				"compaction.enabled": true,
				"compaction.methodOrder": ["remote"],
				"compaction.keepRecentTokens": 1,
				"compaction.autoContinue": false,
				"compaction.asyncEnabled": false,
				"retry.enabled": false,
				"retry.modelFallback": false,
			});
			session = advised;
			advised.setAdvisorEnabled(false);
			await advised.setModel(codex);
			await advised.prompt("First turn to compact.");
			await advised.prompt("A retained second turn.");
			const repair = failingRepair();
			let clearAtSend: (() => Promise<void>) | undefined = async () => {
				await localBackend.clear(tempDir.path(), tempDir.path(), advised);
				repair.failing = true;
			};
			setCodexAttestationProvider(async () => {
				const clear = clearAtSend;
				clearAtSend = undefined;
				await clear?.();
				return undefined;
			});
			const sent = () => (transport === "websocket" ? CodexCompactionSocket.frames : sse);
			const outcome = await outcomeOf(advised.compact());
			expect(clearAtSend).toBeUndefined();
			expect(sent()).toHaveLength(0);
			expect(compactionRefusalOf(outcome)).toMatchObject({ name: "MemoryPublicationError" });
			repair.failing = false;
			await advised.compact();
			expect(sent().length).toBeGreaterThan(0);
			for (const body of sent()) expect(body).not.toContain("CLEARED-CODEX-PROMPT");
		},
		60_000,
	);

	// Failure mode: a repair render that a second clear overtakes publishes the memory that clear removed, and the next
	// request sends it; or the session stays refused after a later repair succeeds.
	it("refuses a repair render invalidated by another clear and recovers on the next send", async () => {
		tempDir = TempDir.createSync("@pi-memory-clear-during-repair-");
		const requests = captureMemoryRequests();
		vi.spyOn(localBackend, "start").mockImplementation(() => {});
		await Bun.write(summaryFile(), "PRE-CLEAR-SNAPSHOT");
		const advised = await createAdvisedSession("local", SessionManager.inMemory(tempDir.path()));
		session = advised;
		await localBackend.clear(tempDir.path(), tempDir.path(), advised);
		await Bun.write(summaryFile(), "RACING-REPAIR-SNAPSHOT");
		const build = localBackend.buildDeveloperInstructions;
		let clearDuringRender = true;
		let rendered: string | undefined;
		const render = vi.spyOn(localBackend, "buildDeveloperInstructions").mockImplementation(async (...args) => {
			const result = await build.apply(localBackend, args);
			if (clearDuringRender) {
				clearDuringRender = false;
				rendered = result;
				await localBackend.clear(tempDir.path(), tempDir.path(), advised);
			}
			return result;
		});
		const blocked = await outcomeOf(advised.runEphemeralTurn({ promptText: "A racing repair.", tools: false }));
		expect(requests).toHaveLength(0);
		expect(blocked).toMatchObject({ name: "MemoryPublicationError" });
		expect(rendered).toContain("RACING-REPAIR-SNAPSHOT");
		expect(rebuiltAdvisorPrompt(advised)).not.toContain("RACING-REPAIR-SNAPSHOT");
		render.mockRestore();
		await advised.runEphemeralTurn({ promptText: "A safe repair.", tools: false });
		expect(requests).toHaveLength(1);
		expect(requests[0]).not.toContain("PRE-CLEAR-SNAPSHOT");
		expect(requests[0]).not.toContain("RACING-REPAIR-SNAPSHOT");
	});
});

describe("a host session whose prompt build stamps no memory read", () => {
	let tempDir: TempDir;
	let authStorage: AuthStorage | undefined;
	let session: AgentSession | undefined;

	afterEach(async () => {
		try {
			await session?.dispose();
		} finally {
			session = undefined;
			authStorage?.close();
			await tempDir.remove().catch(() => {});
		}
	});

	// Failure mode: only a build that carries a stamp makes memory current, so after a clear every request of a session
	// whose host builder returns none, or that builds no prompt at all, is refused for good.
	it.each(["a builder without stamps", "no builder"] as const)(
		"republishes after a memory clear and sends the next request with %s",
		async host => {
			tempDir = TempDir.createSync("@pi-memory-unstamped-host-");
			authStorage = createInMemoryAuthStorage();
			authStorage.keys.setRuntime("openai", "test-key");
			const hostModel = buildModel({
				id: "mock",
				name: "mock",
				api: "openai-responses",
				provider: "openai",
				baseUrl: "https://example.invalid",
				reasoning: false,
				input: ["text"],
				cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
				contextWindow: 8192,
				maxTokens: 2048,
			});
			const mock = createMockModel({ handler: { content: ["ok"] } });
			const agent = new Agent({
				getApiKey: () => "test-key",
				initialState: { model: hostModel, systemPrompt: ["Host prompt without memory stamps."], tools: [] },
				streamFn: mock.stream,
			});
			session = new AgentSession({
				agent,
				sessionManager: SessionManager.inMemory(tempDir.path()),
				settings: Settings.isolated({ "compaction.enabled": false, "memory.backend": "local" }),
				modelRegistry: new ModelRegistry(authStorage, path.join(tempDir.path(), "models.yml")),
				memoryAgentDir: tempDir.path(),
				...(host === "no builder"
					? {}
					: { rebuildSystemPrompt: async () => ({ systemPrompt: ["Host prompt without memory stamps."] }) }),
			});
			await localBackend.clear(tempDir.path(), tempDir.path(), session);
			await session.prompt("After the clear.");
			expect(mock.calls).toHaveLength(1);
			expect(session.messages.at(-1)).toMatchObject({ role: "assistant", stopReason: "stop" });
		},
	);
});

describe("recursive compaction refusal-record retirement", () => {
	let tempDir: TempDir;
	let authStorage: AuthStorage;
	let session: AgentSession | undefined;

	beforeEach(() => {
		tempDir = TempDir.createSync("@pi-recursive-compaction-refusal-");
		authStorage = createInMemoryAuthStorage();
		authStorage.keys.setRuntime("anthropic", "test-key");
		vi.spyOn(localBackend, "start").mockImplementation(() => {});
	});

	afterEach(async () => {
		try {
			await session?.dispose();
		} finally {
			session = undefined;
			vi.restoreAllMocks();
			authStorage.close();
			await tempDir.remove();
		}
	});

	type Path =
		| "direct"
		| "manual fallback"
		| "shake fallback"
		| "empty handoff"
		| "snapcompact blocker"
		| "no reduction"
		| "failed handoff";
	type Refusal = "optional summary" | "primary (control)";

	async function createRecursiveSession(route: Path, kind: Refusal) {
		const bundled = getBundledModel("anthropic", "claude-sonnet-4-5");
		if (!bundled) throw new Error("Expected the bundled Anthropic model");
		const modelRegistry = new ModelRegistry(authStorage);
		const methods =
			route === "direct"
				? ["soft"]
				: route === "manual fallback" || route === "snapcompact blocker"
					? ["snapcompact", "soft"]
					: route === "shake fallback"
						? ["snapcompact", "shake", "soft"]
						: route === "failed handoff"
							? ["snapcompact", "handoff", "soft"]
							: ["handoff", "soft"];
		const originals: Error[] = [];
		const refuse = publication.refuseMemoryRequest;
		vi.spyOn(publication, "refuseMemoryRequest").mockImplementation(onRefusal => {
			const error = refuse(onRefusal);
			originals.push(error);
			return error;
		});
		let compacting = false;
		let currentAction = route === "direct" || route === "manual fallback" ? "context-full" : "";
		let refused = false;
		const requests: string[] = [];
		let thresholdTurn = false;
		const mock = createMockModel({
			handler: () => {
				if (compacting && currentAction === "handoff") {
					if (route === "failed handoff") throw new Error("genuine first handoff failure");
					return { content: [route === "empty handoff" ? " \n " : "oversized handoff ".repeat(20_000)] };
				}
				if (thresholdTurn) {
					thresholdTurn = false;
					return { content: ["## Goal\n\nKeep the current task."], usage: { input: 25_000 } };
				}
				return { content: ["## Goal\n\nKeep the current task."] };
			},
		});
		const factory = settingsStream.createSettingsAwareStreamFn;
		vi.spyOn(settingsStream, "createSettingsAwareStreamFn").mockImplementation((settings, _base, slow) =>
			factory(
				settings,
				async (model, context, options) => {
					if (
						compacting &&
						currentAction === "context-full" &&
						!refused &&
						(kind === "primary (control)" || options?.disableReasoning === true)
					) {
						refused = true;
						if (!session) throw new Error("Expected the live compaction session");
						await localBackend.clear(tempDir.path(), tempDir.path(), session);
					}
					await dispatchWhenOpen(
						options?.beforeDispatch,
						options?.signal,
						() => {
							reportDispatch(options?.beforeDispatch);
							requests.push(JSON.stringify(context));
						},
						undefined,
						options?.onDispatchRefusal,
					);
					return mock.stream(model, context, options);
				},
				slow,
			),
		);
		const genuine = new Error("genuine post-primary commit failure");
		const notificationFailure = new Error("genuine recursive notification failure");
		let failNotification = false;
		const extensions: ExtensionFactory[] = [
			pi => {
				pi.on("auto_compaction_end", event => {
					if (
						failNotification &&
						(event.aborted ||
							event.errorMessage?.includes(genuine.message) ||
							event.errorMessage?.includes(MEMORY_REFUSAL))
					) {
						throw new Error("automatic end handler failed");
					}
				});
			},
		];
		const settings = Settings.isolated({
			"async.enabled": false,
			"advisor.enabled": false,
			"memory.backend": "local",
			"compaction.enabled": true,
			"compaction.asyncEnabled": false,
			"compaction.methodOrder": methods,
			"compaction.keepRecentTokens": 60,
			"compaction.autoContinue": false,
			"compaction.handoffSaveToDisk": false,
			...(route === "shake fallback" ? { "compaction.thresholdTokens": 20_000 } : {}),
			"contextPromotion.enabled": false,
			"retry.enabled": false,
		});
		await settings.reloadForCwd(tempDir.path());
		const result = await createAgentSession({
			cwd: tempDir.path(),
			agentDir: tempDir.path(),
			sessionManager: SessionManager.inMemory(tempDir.path()),
			agentRegistry: new AgentRegistry(),
			authStorage,
			modelRegistry,
			settings,
			model: bundled,
			extensions,
			disableExtensionDiscovery: true,
			skills: [],
			contextFiles: [],
			workspaceTree: {
				rootPath: tempDir.path(),
				rendered: "",
				truncated: false,
				totalLines: 0,
				agentsMdFiles: [],
			},
			promptTemplates: [],
			slashCommands: [],
			enableMCP: false,
			enableLsp: false,
		});
		session = result.session;
		const advised = result.session;
		const source =
			route === "manual fallback" ||
			route === "snapcompact blocker" ||
			route === "shake fallback" ||
			route === "failed handoff"
				? "\uE000\uE001\uE002\uE003\uE004\uE005\uE006\uE007\uE008\uE009 ".repeat(200)
				: "A source conversation for recursive compaction. ".repeat(100);
		await advised.prompt(source);
		if (route !== "shake fallback") await advised.prompt("Keep the latest turn.");
		const ends: Array<{ type: string; action?: string; aborted: boolean; errorMessage?: string }> = [];
		const starts: string[] = [];
		const notices: string[] = [];
		advised.subscribe(event => {
			if (event.type === "auto_compaction_start") {
				currentAction = event.action;
				starts.push(event.action);
			} else if (event.type === "auto_compaction_end" || event.type === "manual_compaction_end") {
				ends.push({
					type: event.type,
					action: event.type === "auto_compaction_end" ? event.action : undefined,
					aborted: event.aborted,
					errorMessage: event.errorMessage,
				});
			} else if (event.type === "notice") {
				notices.push(event.message);
			}
		});
		return {
			advised,
			originals,
			requests,
			ends,
			starts,
			notices,
			genuine,
			notificationFailure,
			armThreshold: () => {
				thresholdTurn = true;
			},
			start: () => {
				compacting = true;
			},
			stop: () => {
				compacting = false;
				failNotification = false;
			},
			failNotifications: () => {
				failNotification = true;
			},
		};
	}

	async function expectUsableAfter(advised: AgentSession, requests: string[]): Promise<void> {
		const before = requests.length;
		const later = "A usable turn after recursive compaction.";
		await advised.prompt(later);
		expect(
			requests
				.slice(before)
				.flatMap(request => userTextsIn((JSON.parse(request) as Context).messages))
				.filter(text => text === later),
		).toEqual([later]);
		expect(advised.messages.at(-1)).toMatchObject({
			role: "assistant",
			stopReason: "stop",
			content: [{ type: "text", text: "## Goal\n\nKeep the current task." }],
		});
	}

	describe.each(["direct", "manual fallback"] as const)("manual %s", route => {
		it.each(["optional summary", "primary (control)"] as const)(
			"reports the pre-commit cancellation rather than a retired %s refusal",
			async kind => {
				const fixture = await createRecursiveSession(route, kind);
				const { advised, originals, requests, ends } = fixture;
				const cancelled = new Error("cancelled after the primary resolved");
				let cancelledAtBoundary = false;
				const unregister = logger.registerLogSink(event => {
					if (event.message !== "Compaction short summary skipped") return;
					cancelledAtBoundary = true;
					advised.abortCompaction(cancelled);
				});
				const errors: Error[] = [];
				try {
					fixture.start();
					const outcome = await advised.compact(undefined, { onError: error => errors.push(error) }).then(
						result => ({ result }),
						error => ({ error }),
					);
					expect(originals).toHaveLength(1);
					if (kind === "primary (control)") {
						expect(outcome).toEqual({ error: originals[0] });
						expect(errors).toEqual([originals[0]]);
						expect(cancelledAtBoundary).toBe(false);
						expect(ends.at(-1)).toMatchObject({
							aborted: false,
							errorMessage: expect.stringContaining(MEMORY_REFUSAL),
						});
					} else {
						expect(cancelledAtBoundary).toBe(true);
						expect(outcome).toMatchObject({ error: { name: "CompactionCancelledError", cause: cancelled } });
						expect(ends.at(-1)).toMatchObject({ aborted: true });
						expect(ends.at(-1)?.errorMessage).not.toContain(MEMORY_REFUSAL);
						expect(errors).toHaveLength(1);
						expect(errors[0]).toMatchObject({ name: "CompactionCancelledError", cause: cancelled });
					}
					expect(advised.isCompacting).toBe(false);
					fixture.stop();
					await expectUsableAfter(advised, requests);
				} finally {
					unregister();
				}
			},
		);
	});

	describe.each(["shake fallback", "empty handoff", "snapcompact blocker", "no reduction", "failed handoff"] as const)(
		"automatic %s",
		route => {
			it.each(["optional summary", "primary (control)"] as const)(
				"keeps the notification outcome separate from a %s refusal",
				async kind => {
					const fixture = await createRecursiveSession(route, kind);
					const { advised, originals, requests, ends, starts, notices, genuine, notificationFailure } = fixture;
					const append = vi.spyOn(advised.sessionManager, "appendCompaction").mockImplementation(() => {
						throw genuine;
					});
					const runner = advised.extensionRunner;
					if (!runner) throw new Error("Expected the real extension runner");
					const observed: string[] = [];
					const unsubscribe = runner.onError(event => {
						if (event.event !== "auto_compaction_end") return;
						observed.push(event.error);
						throw notificationFailure;
					});
					try {
						fixture.start();
						fixture.failNotifications();
						if (route === "shake fallback") {
							fixture.armThreshold();
							await advised.prompt("Trigger threshold shake fallback.");
							await advised.waitForIdle();
							expect(starts).toEqual(["snapcompact", "shake", "context-full"]);
							expect(originals.length).toBeGreaterThanOrEqual(1);
							if (kind === "optional summary") expect(originals).toHaveLength(1);
							expect(observed.length).toBeGreaterThan(0);
							const expectedNotice = kind === "primary (control)" ? MEMORY_REFUSAL : notificationFailure.message;
							expect(notices.some(message => message.includes(expectedNotice))).toBe(true);
							if (kind === "optional summary") {
								expect(notices.some(message => message.includes(MEMORY_REFUSAL))).toBe(false);
								expect(ends.some(event => event.errorMessage?.includes(genuine.message))).toBe(true);
								expect(ends.some(event => event.errorMessage?.includes(MEMORY_REFUSAL))).toBe(false);
							} else {
								expect(ends.some(event => event.errorMessage?.includes(MEMORY_REFUSAL))).toBe(true);
								expect(append).not.toHaveBeenCalled();
							}
						} else {
							const outcome = await advised.runIdleCompaction().then(
								() => ({ rejected: false, error: undefined }),
								error => ({ rejected: true, error }),
							);
							expect(starts.at(-1)).toBe("context-full");
							expect(originals).toHaveLength(1);
							expect(outcome.rejected).toBe(true);
							expect(outcome.error).toBe(kind === "primary (control)" ? originals[0] : notificationFailure);
							expect(observed.length).toBeGreaterThan(0);
							if (kind === "optional summary") {
								expect(ends.some(event => event.errorMessage?.includes(genuine.message))).toBe(true);
								expect(ends.some(event => event.errorMessage?.includes(MEMORY_REFUSAL))).toBe(false);
							} else {
								expect(ends.some(event => event.errorMessage?.includes(MEMORY_REFUSAL))).toBe(true);
								expect(append).not.toHaveBeenCalled();
							}
						}
						expect(advised.isCompacting).toBe(false);
						append.mockRestore();
						fixture.stop();
						await expectUsableAfter(advised, requests);
					} finally {
						unsubscribe();
					}
				},
			);
		},
	);
});
