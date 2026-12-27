import { afterEach, describe, expect, it, vi } from "bun:test";
import { type } from "@oh-my-pi/omptype";
import { Agent } from "@oh-my-pi/pi-agent-core";
import type { AssistantMessage } from "@oh-my-pi/pi-ai";
import { getBundledModel } from "@oh-my-pi/pi-catalog/models";
import { reset as resetCapabilities } from "@oh-my-pi/pi-coding-agent/capability";
import { ModelRegistry } from "@oh-my-pi/pi-coding-agent/config/model-registry";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import type { Skill } from "@oh-my-pi/pi-coding-agent/extensibility/skills";
import { initializeExtensions } from "@oh-my-pi/pi-coding-agent/modes/runtime-init";
import {
	type CreateAgentSessionOptions,
	type CustomTool,
	createAgentSession,
	type ExtensionFactory,
} from "@oh-my-pi/pi-coding-agent/sdk";
import type { AgentSession } from "@oh-my-pi/pi-coding-agent/session/agent-session";
import {
	AppendOnlySystemPrompt,
	systemPromptDigest,
} from "@oh-my-pi/pi-coding-agent/session/append-only-system-prompt";
import { AuthStorage } from "@oh-my-pi/pi-coding-agent/session/auth-storage";
import { isColdEntry } from "@oh-my-pi/pi-coding-agent/session/cold-entries";
import type { ObservedPromptCacheEntry } from "@oh-my-pi/pi-coding-agent/session/prompt-cache-status";
import type { FileEntry, SessionEntry } from "@oh-my-pi/pi-coding-agent/session/session-entries";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import { FileSessionStorage } from "@oh-my-pi/pi-coding-agent/session/session-storage";
import { SessionTools, type SessionToolsHost } from "@oh-my-pi/pi-coding-agent/session/session-tools";
import { isRecord, TempDir } from "@oh-my-pi/pi-utils";
import * as logger from "@oh-my-pi/pi-utils/logger";
import { reloadOverlay } from "./helpers/agent-session-setup";
import {
	answer,
	continuesCachedPrompt,
	copiesIn,
	firstPromptDifference,
	gatewayModelsYml,
	gatewaySessionOptions,
	instructionSectionNotices,
	type MessagesRequest,
	mockGatewayFetch,
	mockHindsightGatewayFetch,
	withoutCacheControl,
	textOf,
} from "./helpers/anthropic-gateway";
import { COLLECT_DEADLINE_MS, collected } from "./helpers/gc";

/**
 * What one process builds its prompt from: a context file whose text differs between runs, the operator's role text,
 * and the `--config` overlay its settings load (long cache retention without one).
 */
interface ProcessInputs extends Pick<
	CreateAgentSessionOptions,
	| "systemPrompt"
	| "systemPromptRequestSwitches"
	| "systemPromptTemplate"
	| "customSystemPrompt"
	| "toolNames"
	| "mcpTools"
> {
	/**
	 * The context file's text, given to the process; absent, the process reads its context files from disk (`AGENTS.md`
	 * in its working directory), as `/new` reads them again.
	 */
	agentsMd?: string;
	appendSystemPrompt: string;
	overlay?: string;
	inlineToolDescriptors?: "on" | "off" | "auto";
	intentTracing?: boolean;
	/** The gateway model the process runs on; claude-opus-5-5 unless given. */
	modelId?: string;
	/** What the Hindsight server answers each recall with; the overlay names the server and bank. */
	recall?: string;
	/** The entry lifetime the gateway's replies report their cache writes under; no split unless given. */
	cacheWriteTtl?: "5m" | "1h";
	/** Extensions loaded before startup lifecycle events. */
	extensions?: ExtensionFactory[];
	/** Inherited skills, merged with startup resource discovery when present. */
	skills?: Skill[];
}

interface ProcessRun {
	requests: MessagesRequest[];
	sessionFile: string;
	/** The `system-prompt-digest` records on the branch when the process exits. */
	promptDigests: unknown[];
	/** The prompt-cache entry the transcript left, as the process judged it before its first request. */
	cacheEntryAtStart: ObservedPromptCacheEntry | undefined;
	/** The prompts the branch stores for a resumed process to send again (`system-prompt` records) at exit. */
	storedPrompts: Record<string, unknown>[];
	/** The `system-prompt-hold` records on the branch when the process exits. */
	holds: unknown[];
}

const ROLE = "You review the parser changes of this repository.";

const PROBE_DESCRIPTION = "Look up the committed prompt's paired-state fixture.";
const PROBE: CustomTool = {
	name: "mcp__paired_lookup",
	label: "paired/lookup",
	description: PROBE_DESCRIPTION,
	parameters: type({ query: "string" }),
	loadMode: "essential",
	mcpServerName: "paired",
	mcpToolName: "lookup",
	async execute() {
		return { content: [{ type: "text", text: "Fixture lookup result" }] };
	},
};

/** An overlay that asks for the one-hour cache entries every reply writes. */
const OVERLAY = "providers:\n  cacheRetention: long\n";

/**
 * {@link OVERLAY}, and a `/compact` that asks the model for a summary and keeps the newest 2,000 tokens of history as
 * they are, as the default keeps 20,000: {@link LONG_OPENING} is summarized, the turns after it are kept.
 */
const COMPACTING_OVERLAY = `${OVERLAY}compaction:\n  methodOrder: [soft]\n  keepRecentTokens: 2000\n`;

/** A first prompt of several thousand tokens, which a compaction that keeps 2,000 summarizes. */
const LONG_OPENING = `first: ${"Read the parser module and list each function it exports. ".repeat(500)}`;

const HOUR_MS = 60 * 60_000;

/** How many instruction-section notices the session's context holds (the transcript's, not what a request sends). */
function contextSectionNotices(session: AgentSession): number {
	return session.messages.filter(
		message => message.role === "custom" && message.customType === "instruction-section-notice",
	).length;
}

/** The Hindsight server a memory overlay names; the `fetch` spy answers it, so no request leaves the process. */
const HINDSIGHT_URL = "http://127.0.0.1:1";

/** An overlay on one-hour cache entries whose memory backend is Hindsight, reading `bank`. */
function hindsightOverlay(bank: string): string {
	return `${OVERLAY}memory:
  backend: hindsight
hindsight:
  apiUrl: ${HINDSIGHT_URL}
  bankId: ${bank}
  scoping: per-project-tagged
  recallTypes: [world, experience, observation]
  recallMaxTokens: 2000
  retainMode: last-turn
  retainEveryNTurns: 1
  retainOverlapTurns: 0
  mentalModelsEnabled: false
`;
}

/** The gateway's models: claude-opus-5-5, which binds its thinking to the prompt, and claude-sonnet-4-6, which does not. */
const MODELS_WITH_UNBOUND_YML = `${gatewayModelsYml()}      - {id: claude-sonnet-4-6, name: Claude Sonnet 4.6, reasoning: true, input: [text, image], contextWindow: 1000000, maxTokens: 128000, cost: {input: 3, output: 15, cacheRead: 0.3, cacheWrite: 3.75}}\n`;

const MINUTE_MS = 60_000;

/** The real clock, read before any test moves it. */
const realNow = Date.now.bind(Date);

/** Moves the clock `offsetMs` ahead of real time from now on. */
function setClock(offsetMs: number): void {
	vi.spyOn(Date, "now").mockImplementation(() => realNow() + offsetMs);
}

/**
 * The system prompt `request` carries, exactly: the text of each of its `system` blocks, one per prompt block (a fixed
 * string prompt is one block, an array one block per element), joined by a line break. {@link textOf} ends each text
 * block with a line break of its own, so it cannot compare a whole prompt.
 */
function systemTextOf(request: MessagesRequest | undefined): string {
	const system = request?.system;
	if (!Array.isArray(system)) throw new Error("Expected the request's system blocks");
	return system
		.map(block => {
			if (!isRecord(block) || block.type !== "text" || typeof block.text !== "string") {
				throw new Error("Expected a text block in the request's system prompt");
			}
			return block.text;
		})
		.join("\n");
}

/** The data of each `customType` record on the session's current branch, oldest first. */
function branchRecords(sessionManager: SessionManager, customType: string): unknown[] {
	return sessionManager
		.getBranchView()
		.flatMap(entry => (entry.type === "custom" && entry.customType === customType ? [entry.data] : []));
}

/** The `system-prompt` records of `branch`, oldest first. */
function storedPromptRecords(branch: readonly SessionEntry[]): SessionEntry[] {
	return branch.filter(entry => entry.type === "custom" && entry.customType === "system-prompt");
}

/**
 * A weak reference to the blocks the one `system-prompt` record of `branch` holds, taken here so that no local of
 * the caller keeps them.
 */
function weakStoredBlocks(branch: readonly SessionEntry[]): WeakRef<object> {
	const records = storedPromptRecords(branch);
	const record = records[0];
	const blocks = record?.type === "custom" && isRecord(record.data) ? record.data.blocks : undefined;
	if (records.length !== 1 || !Array.isArray(blocks)) throw new Error("Expected one stored prompt with its blocks");
	return new WeakRef(blocks);
}

/** A weak reference to the manager's current branch view, taken here so that no local of the caller keeps it. */
function weakBranchView(sessionManager: SessionManager): WeakRef<object> {
	return new WeakRef(sessionManager.getBranchView());
}

/** A session tool surface over `sessionManager` alone, with no model, extensions or UI. */
function standaloneSessionTools(sessionManager: SessionManager): SessionTools {
	const host: SessionToolsHost = {
		agent: new Agent({ initialState: { tools: [], messages: [], systemPrompt: [] } }),
		sessionManager,
		settings: Settings.isolated(),
		effectiveExtensionRoots: () => ({}) as never,
		modelRegistry: { getAll: () => [], getAvailable: () => [] } as never,
		extensionRunner: () => undefined,
		clientBridge: () => undefined,
		agentKind: () => "main",
		isDisposed: () => false,
		isStreaming: () => false,
		steeringArrivalSignal: () => new AbortController().signal,
		steeringArrivalSeq: () => 0,
		steeringArrivalAdmitted: () => undefined,
		steeringArrivalRelease: () => {},
		queuedMessageCount: () => 0,
		planModeEnabled: () => false,
		sessionSpawns: () => "*",
		model: () => undefined,
		memoryBackendSession: () => ({}) as never,
		clearInheritedProviderPromptCacheKey: () => {},
		transcriptPromptCacheLive: () => false,
		toolDefinitionsDigest: tools => host.agent.declaredToolsFingerprint(host.model(), tools),
		clearMemoryPromotionSnapshot: () => {},
		captureMemoryPromotionSnapshot: () => {},
		adoptMemoryRecall: () => {},
		memoryRecall: () => undefined,
		memoryRecallScope: () => undefined,
		emitNotice: () => {},
		mcpStartupMount: () => false,
		notifyCommandMetadataChanged: () => {},
		localProtocolOptions: () => ({}),
		evalPreludes: () => [],
		sessionAgents: () => [],
		waitForUser: dialog => dialog(),
	};
	return new SessionTools(host, {
		baseSystemPrompt: [],
		rebuildSystemPrompt: async () => ({ systemPrompt: ["base"] }),
	});
}

/**
 * Compacts the session from its newest prompt on, as a `/compact` that keeps only the newest turn does, and rebuilds
 * its context from the compaction, as after any compaction: what the earlier turns recorded lies before the cut.
 */
function compactFromNewestPrompt(session: AgentSession, sessionManager: SessionManager): void {
	const newest = sessionManager
		.getBranchView()
		.findLast(entry => entry.type === "message" && entry.message.role === "user");
	if (!newest) throw new Error("Expected a prompt on the branch");
	sessionManager.appendCompaction("summary of the earlier turns", undefined, newest.id, 1000);
	session.agent.replaceMessages(session.buildDisplaySessionContext().messages);
}

/** Appended operator text of two sections, `# Role` and `# Rules`, its rules section `rules`. */
function roleAndRules(rules: string): string {
	return `# Role\n${ROLE}\n\n# Rules\n${rules}`;
}

describe("system prompt of a resumed session", () => {
	afterEach(() => {
		vi.restoreAllMocks();
	});

	/**
	 * One process on the session file (a new session without one): runs `startup` as the process's own startup
	 * steps would before any prompt, sends each prompt, then exits.
	 */
	async function runProcess(
		tempDir: TempDir,
		inputs: ProcessInputs,
		prompts: string[],
		sessionFile?: string,
		startup?: (session: AgentSession, sessionManager: SessionManager, settings: Settings) => Promise<void>,
	): Promise<ProcessRun> {
		// Each reply writes the prompt cache, so a reopened transcript says what its newest reply left there.
		const { requests, restore: restoreFetch } =
			inputs.recall === undefined
				? mockGatewayFetch(turn => answer(turn, { cacheWriteTokens: 100, cacheWriteTtl: inputs.cacheWriteTtl }))
				: mockHindsightGatewayFetch([{ id: "m1", text: inputs.recall, type: "world" }], { origin: HINDSIGHT_URL });
		const authStorage = await AuthStorage.create(tempDir.join("auth.db"));
		const modelRegistry = new ModelRegistry(authStorage, tempDir.join("models.yml"));
		const modelId = inputs.modelId ?? "claude-opus-5-5";
		const model = modelRegistry.find("anthropic", modelId);
		if (!model) throw new Error(`Expected the gateway's ${modelId}`);
		const sessionManager = sessionFile
			? await SessionManager.open(sessionFile)
			: SessionManager.create(tempDir.path(), tempDir.join("sessions"));
		const settings = inputs.overlay
			? await Settings.loadIsolated({ cwd: tempDir.path(), agentDir: tempDir.path(), configFiles: [inputs.overlay] })
			: Settings.isolated({
					"providers.cacheRetention": "long",
					...(inputs.inlineToolDescriptors !== undefined && {
						inlineToolDescriptors: inputs.inlineToolDescriptors,
					}),
					...(inputs.intentTracing !== undefined && { "tools.intentTracing": inputs.intentTracing }),
				});
		const { session } = await createAgentSession({
			...gatewaySessionOptions(tempDir),
			sessionManager,
			authStorage,
			modelRegistry,
			settings,
			model,
			appendSystemPrompt: inputs.appendSystemPrompt,
			systemPrompt: inputs.systemPrompt,
			systemPromptRequestSwitches: inputs.systemPromptRequestSwitches,
			systemPromptTemplate: inputs.systemPromptTemplate,
			customSystemPrompt: inputs.customSystemPrompt,
			toolNames: inputs.toolNames,
			mcpTools: inputs.mcpTools,
			contextFiles:
				inputs.agentsMd === undefined ? undefined : [{ path: tempDir.join("AGENTS.md"), content: inputs.agentsMd }],
			skills: inputs.skills ?? [],
			mergeDiscoveredSkillPaths: inputs.skills !== undefined,
			extensions: inputs.extensions,
		});
		try {
			if (inputs.recall !== undefined) await session.settleMemoryBackend();
			await startup?.(session, sessionManager, settings);
			const cacheEntryAtStart = session.observedPromptCacheEntry();
			for (const text of prompts) await session.prompt(text);
			const file = sessionManager.getSessionFile();
			if (!file) throw new Error("Expected a persisted session");
			const promptDigests = branchRecords(sessionManager, "system-prompt-digest");
			const storedPrompts = sessionManager
				.getBranchView()
				.flatMap(entry =>
					entry.type === "custom" &&
					entry.customType === "system-prompt" &&
					isRecord(entry.data) &&
					entry.data.journalOnly !== true
						? [entry.data]
						: [],
				);
			const holds = branchRecords(sessionManager, "system-prompt-hold");
			return { requests, sessionFile: file, promptDigests, cacheEntryAtStart, storedPrompts, holds };
		} finally {
			await session.dispose();
			authStorage.close();
			restoreFetch();
		}
	}

	it("journals exact base prompts once across repeated turns, resume, and branches", async () => {
		using tempDir = TempDir.createSync("@pi-journal-system-prompt-");
		await Bun.write(tempDir.join("models.yml"), MODELS_WITH_UNBOUND_YML);
		const promptA = ["First instruction α.\n", "Second block of prompt A."];
		const promptB = ["New instruction β.", "\nSecond block of prompt B."];
		const inputs = { appendSystemPrompt: "", modelId: "claude-sonnet-4-6" };
		const first = await runProcess(tempDir, { ...inputs, systemPrompt: promptA }, ["first", "again"]);
		const second = await runProcess(tempDir, { ...inputs, systemPrompt: promptB }, ["change"], first.sessionFile);
		const sibling = await runProcess(
			tempDir,
			{ ...inputs, systemPrompt: promptB },
			["on a sibling"],
			first.sessionFile,
			async (session, manager) => {
				const ancestor = manager
					.getBranchView()
					.find(entry => entry.type === "message" && entry.message.role === "assistant");
				if (!ancestor) throw new Error("Expected a reply under prompt A");
				await session.navigateTree(ancestor.id);
			},
		);
		const last = await runProcess(tempDir, { ...inputs, systemPrompt: promptA }, ["return"], first.sessionFile);

		const entries = Bun.JSONL.parse(await Bun.file(first.sessionFile).text()) as FileEntry[];
		const rows = entries.flatMap(entry =>
			entry.type === "custom" && entry.customType === "system-prompt" && isRecord(entry.data) ? [entry.data] : [],
		);
		expect(rows).toHaveLength(2);
		const [a, b] = rows;
		expect(a).toEqual({ digest: expect.any(String), blocks: promptA, journalOnly: true });
		expect(b).toEqual({ digest: expect.any(String), blocks: promptB, journalOnly: true });
		expect(a?.digest).not.toBe(b?.digest);
		const blocks = new Map(rows.map(row => [row.digest, row.blocks]));
		const byId = new Map(entries.flatMap(entry => (entry.type === "session" ? [] : ([[entry.id, entry]] as const))));
		const reconstructed = entries.flatMap(entry => {
			if (entry.type !== "message" || entry.message.role !== "assistant") return [];
			for (let parent = entry.parentId; parent;) {
				const record = byId.get(parent);
				if (!record) throw new Error(`Journal has no ancestor ${parent}`);
				if (record.type === "custom" && record.customType === "system-prompt-digest") {
					expect(typeof record.data).toBe("string");
					return [blocks.get(record.data)];
				}
				parent = record.parentId;
			}
			throw new Error("Reply has no inherited system prompt digest");
		});
		const sent = [...first.requests, ...second.requests, ...sibling.requests, ...last.requests].map(request => {
			if (!Array.isArray(request.system)) throw new Error("Expected provider system blocks");
			return request.system.map(block => {
				if (!isRecord(block) || typeof block.text !== "string") throw new Error("Expected provider text block");
				return block.text;
			});
		});
		expect(sent).toEqual([promptA, promptA, promptB, promptB, promptA]);
		expect(reconstructed).toEqual(sent);
	}, 60_000);

	// A resume of a session of 1 MiB or more reads it from its newest compaction's cut on, so a prompt journaled
	// before the cut is not among the entries it holds. The journal must still hold that prompt's blocks once.
	it("journals a prompt once when a partial resume's cut hides its earlier record", async () => {
		using tempDir = TempDir.createSync("@pi-journal-prompt-partial-");
		const dir = tempDir.path();
		const promptA = ["Journaled before the cut.", "Second block of prompt A."];
		const promptB = ["First sent after the resume."];
		const [digestA, digestB] = [systemPromptDigest(promptA), systemPromptDigest(promptB)];
		const reply = (text: string): AssistantMessage => ({
			role: "assistant",
			content: [{ type: "text", text }],
			api: "anthropic-messages",
			provider: "anthropic",
			model: "claude-opus-5-5",
			usage: {
				input: 10,
				output: 2,
				cacheRead: 0,
				cacheWrite: 0,
				totalTokens: 12,
				cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
			},
			stopReason: "stop",
			timestamp: Date.now(),
		});
		const writer = SessionManager.create(dir, dir, new FileSessionStorage(), { suppressBreadcrumb: true });
		writer.appendModelChange("anthropic/claude-opus-5-5");
		await writer.ensureOnDisk();
		standaloneSessionTools(writer).recordPromptDigest(digestA, undefined, promptA);
		let kept = "";
		for (let n = 0; n < 400; n++) {
			const text = `turn ${n} `.repeat(400);
			const id = writer.appendMessage(
				n % 2 === 0 ? { role: "user", content: text, timestamp: Date.now() } : reply(text),
			);
			if (n === 396) kept = id;
		}
		writer.appendCompaction("summary of the earlier turns", undefined, kept, 1000);
		const file = writer.getSessionFile();
		if (!file) throw new Error("Expected a session file");
		await writer.close();
		expect(Bun.file(file).size).toBeGreaterThan(1024 * 1024);

		const loads = { ...SessionManager.transcriptLoads };
		const reader = await SessionManager.open(file, dir, new FileSessionStorage(), { suppressBreadcrumb: true });
		try {
			expect(SessionManager.transcriptLoads.partial - loads.partial).toBe(1);
			expect(reader.isHistoryLoaded()).toBe(false);
			expect(
				reader.getEntriesView().some(entry => entry.type === "custom" && entry.customType === "system-prompt"),
			).toBe(false);
			const tools = standaloneSessionTools(reader);
			tools.recordPromptDigest(digestA, undefined, promptA);
			tools.recordPromptDigest(digestB, undefined, promptB);
			tools.recordPromptDigest(digestA, undefined, promptA);
			await reader.flush();
			expect(reader.isHistoryLoaded()).toBe(false);
		} finally {
			await reader.close();
		}

		const rows = (Bun.JSONL.parse(await Bun.file(file).text()) as FileEntry[]).flatMap(entry =>
			entry.type === "custom" && entry.customType === "system-prompt" ? [entry.data] : [],
		);
		expect(rows).toEqual([
			{ digest: digestA, blocks: promptA, journalOnly: true },
			{ digest: digestB, blocks: promptB, journalOnly: true },
		]);
	}, 60_000);

	// The journal writes a prompt's blocks once per session file, so they can lie on a branch other than the replies
	// that name them. A copy of one branch into a new session file (`/branch`) keeps, for each reply it holds, the
	// blocks its prompt digest names: once, journal-only so no replay reads them, and no prompt no reply of it names.
	it("keeps each copied reply's base prompt in a branched copy, once and journal-only, without an unnamed sibling prompt", async () => {
		using tempDir = TempDir.createSync("@pi-journal-branch-copy-");
		await Bun.write(tempDir.join("models.yml"), MODELS_WITH_UNBOUND_YML);
		const promptA = ["Instruction of prompt A.\n", "Second block of prompt A."];
		const promptB = ["Instruction of prompt B, sent only in the copy."];
		const promptC = ["Instruction of prompt C, sent on a sibling branch only."];
		const [digestA, digestB, digestC] = [promptA, promptB, promptC].map(systemPromptDigest);
		const unbound = { appendSystemPrompt: "", modelId: "claude-sonnet-4-6" };
		const beforeFirstPrompt = async (session: AgentSession, manager: SessionManager) => {
			const first = manager.getBranchView().find(entry => entry.type === "message" && entry.message.role === "user");
			if (!first) throw new Error("Expected a prompt on the branch");
			await session.navigateTree(first.id);
		};
		const systemOf = (request: MessagesRequest | undefined) => {
			if (!Array.isArray(request?.system)) throw new Error("Expected provider system blocks");
			return request.system.map(block => {
				if (!isRecord(block) || typeof block.text !== "string") throw new Error("Expected provider text block");
				return block.text;
			});
		};

		// A prefix-bound model stores prompt A's blocks on the first branch, in the form a resume replays.
		const first = await runProcess(tempDir, { appendSystemPrompt: "", systemPrompt: promptA }, ["first"]);
		const source = first.sessionFile;
		// A sibling under prompt C, which no reply of the copied branch names.
		const sibling = await runProcess(
			tempDir,
			{ ...unbound, systemPrompt: promptC },
			["unrelated"],
			source,
			beforeFirstPrompt,
		);
		// The branch to copy: its replies name prompt A, whose blocks the file holds only on the first branch.
		const copied = await runProcess(
			tempDir,
			{ ...unbound, systemPrompt: promptA },
			["second", "follow"],
			source,
			beforeFirstPrompt,
		);
		const sourceRows = (Bun.JSONL.parse(await Bun.file(source).text()) as FileEntry[]).flatMap(entry =>
			entry.type === "custom" && entry.customType === "system-prompt" ? [entry.data] : [],
		);
		expect(sourceRows).toEqual([
			expect.objectContaining({ digest: digestA, blocks: promptA }),
			{ digest: digestC, blocks: promptC, journalOnly: true },
		]);
		expect(sourceRows[0]).not.toHaveProperty("journalOnly");
		// `/branch` at the newest prompt copies the path up to the reply before it into a new session file, which goes
		// on under prompt B, so no later reply under prompt A journals its blocks there.
		const branched = await runProcess(
			tempDir,
			{ ...unbound, systemPrompt: promptB },
			["in the copy"],
			source,
			async (session, manager) => {
				const newest = manager
					.getBranchView()
					.findLast(entry => entry.type === "message" && entry.message.role === "user");
				if (!newest) throw new Error("Expected a prompt on the branch");
				expect((await session.branch(newest.id)).cancelled).toBe(false);
			},
		);
		const copy = branched.sessionFile;
		expect(copy).not.toBe(source);
		const reopened = await runProcess(tempDir, { ...unbound, systemPrompt: promptB }, ["after the reopen"], copy);

		// The copy holds prompt A's blocks once, journal-only, and nothing of prompt C.
		const entries = Bun.JSONL.parse(await Bun.file(copy).text()) as FileEntry[];
		const rows = entries.flatMap(entry =>
			entry.type === "custom" && entry.customType === "system-prompt" ? [entry.data] : [],
		);
		expect(rows).toEqual([
			{ digest: digestA, blocks: promptA, journalOnly: true },
			{ digest: digestB, blocks: promptB, journalOnly: true },
		]);
		// Each reply of the copy recovers, from its newest digest record, the prompt the provider received for it.
		const blocks = new Map((rows as { digest: string; blocks: string[] }[]).map(row => [row.digest, row.blocks]));
		const byId = new Map(entries.flatMap(entry => (entry.type === "session" ? [] : ([[entry.id, entry]] as const))));
		const recovered = entries.flatMap(entry => {
			if (entry.type !== "message" || entry.message.role !== "assistant") return [];
			for (let parent = entry.parentId; parent;) {
				const record = byId.get(parent);
				if (!record) throw new Error(`Journal has no ancestor ${parent}`);
				if (record.type === "custom" && record.customType === "system-prompt-digest") {
					return [blocks.get(record.data as string)];
				}
				parent = record.parentId;
			}
			throw new Error("Reply has no inherited system prompt digest");
		});
		expect([first, sibling, copied, branched, reopened].map(run => run.requests.map(systemOf))).toEqual([
			[promptA],
			[promptC],
			[promptA, promptA],
			[promptB],
			[promptB],
		]);
		// The copy's replies: the copied branch's first, then one in each process on the copy.
		expect(recovered).toEqual([copied.requests[0], branched.requests[0], reopened.requests[0]].map(systemOf));
	}, 90_000);

	// Each prompt a prefix-bound model was sent with is stored on the branch once, whole, and a compaction moves a
	// record before its cut to the store. If this regresses, the lookup that finds a stored prompt by its digest keeps
	// the blocks of every record a compaction moved to the store in memory for as long as the session runs.
	it("lets the blocks of a stored prompt leave memory once a compaction moved its record before the cut", async () => {
		using tempDir = TempDir.createSync("@pi-resume-system-prompt-");
		await Bun.write(tempDir.join("models.yml"), gatewayModelsYml());
		let blocksCollected: boolean | undefined;
		let coldRecords: boolean[] = [];
		const live = await runProcess(
			tempDir,
			{ agentsMd: "Build with make.", appendSystemPrompt: ROLE },
			[],
			undefined,
			async (session, sessionManager) => {
				await session.prompt("first");
				// The second reply looks its prompt up among the stored ones, the first reply's record among them.
				await session.prompt("second");
				// Written out, so no pending write holds the record's values.
				await sessionManager.flush();
				const branch = sessionManager.getBranchView();
				const blocks = weakStoredBlocks(branch);
				compactFromNewestPrompt(session, sessionManager);
				blocksCollected = await collected(blocks, COLLECT_DEADLINE_MS);
				// Read after the collection, so the branch the lookup scanned and the record on it stay alive through it.
				coldRecords = storedPromptRecords(branch).map(isColdEntry);
				await session.prompt("after the compaction");
			},
		);

		// Precondition: the record is cold, on the branch the lookup scanned.
		expect(coldRecords).toEqual([true]);
		expect(blocksCollected).toBe(true);
		// The lookup still finds the record: the request after the compaction stores its prompt no second time.
		expect(live.storedPrompts).toHaveLength(1);
	}, 45_000);

	// A `/tree` move, `/new` or a switch hands out another branch view. If this regresses, the lookup that finds a
	// stored prompt by its digest keeps the last view it scanned, with every entry on it, until another lookup or the
	// session's disposal; a session on a model that binds no prefix never looks a stored prompt up again.
	it("lets a branch view the stored-prompt lookup scanned leave memory once the leaf moved off it", async () => {
		const sessionManager = SessionManager.inMemory();
		const first = sessionManager.appendMessage({ role: "user", content: "first", timestamp: Date.now() });
		const requestSwitches = { pruneToolDescriptions: false, intentTracing: true };
		sessionManager.appendCustomEntry("system-prompt", {
			digest: "stored-digest",
			blocks: ["Stored base prompt."],
			toolNames: [],
			toolCommandNames: [],
			skills: [],
			operatorDigest: "operator-digest",
			requestSwitches,
		});
		sessionManager.appendCustomEntry("system-prompt-digest", "stored-digest");
		const tools = standaloneSessionTools(sessionManager);
		expect(tools.promptRequestSwitchesForReply(undefined)).toEqual(requestSwitches);
		const view = weakBranchView(sessionManager);
		sessionManager.branch(first);
		const viewCollected = await collected(view, COLLECT_DEADLINE_MS);
		// Read after the collection, so the surface and its manager stay alive through it. The new view records no
		// digest, so this reads no stored prompt.
		expect(tools.promptRequestSwitchesForReply(undefined)).toBeUndefined();
		expect(viewCollected).toBe(true);
	}, 45_000);

	// A prompt is stored once per digest and exact request-switch pair, so after a compaction that keeps only the
	// newest turn its only record lies before the cut. A lookup only from the cut on would lose the cached prefix.
	it("R4: a restart after a compaction past the stored prompt's only record sends the stored prompt", async () => {
		using tempDir = TempDir.createSync("@pi-resume-system-prompt-");
		await Bun.write(tempDir.join("models.yml"), gatewayModelsYml());
		const live = await runProcess(
			tempDir,
			{ agentsMd: "Build with make.", appendSystemPrompt: ROLE },
			[],
			undefined,
			async (session, sessionManager) => {
				await session.prompt("first");
				await session.prompt("second");
				compactFromNewestPrompt(session, sessionManager);
				await session.prompt("after the compaction");
			},
		);
		let coldRecords: boolean[] = [];
		// The context file changed while no process ran: the new process's own build differs.
		const resumed = await runProcess(
			tempDir,
			{ agentsMd: "Build with ninja.", appendSystemPrompt: ROLE },
			["third"],
			live.sessionFile,
			async (_session, sessionManager) => {
				coldRecords = storedPromptRecords(sessionManager.getBranchView()).map(isColdEntry);
			},
		);

		const lastBefore = live.requests.at(-1);
		if (!lastBefore) throw new Error("Expected the first process's requests");
		// Precondition: the branch stores the prompt once, before the cut.
		expect(coldRecords).toEqual([true]);
		expect(withoutCacheControl(resumed.requests[0]?.system)).toBe(withoutCacheControl(lastBefore.system));
		// The resumed reply was produced under the recorded prompt, so nothing new is recorded for it.
		expect(resumed.promptDigests).toEqual(live.promptDigests);
	}, 30_000);

	// The first lookup on each new branch view must pass over cold append-only records without reading their bodies.
	it("reads back at a resumed process's first committed rebuild only the stored prompt it commits", async () => {
		using tempDir = TempDir.createSync("@pi-resume-system-prompt-");
		await Bun.write(tempDir.join("models.yml"), gatewayModelsYml());
		const inputs = { agentsMd: "Build with make.", appendSystemPrompt: ROLE };
		const live = await runProcess(tempDir, inputs, [], undefined, async (session, sessionManager) => {
			await session.prompt("first");
			// The prompts the session's earlier requests on two append-only models led with, recorded as they were sent.
			const appendOnly = new AppendOnlySystemPrompt(sessionManager);
			for (const id of ["claude-sonnet-4-5", "claude-opus-4-5"]) {
				const model = getBundledModel("anthropic", id);
				if (!model) throw new Error(`Expected the bundled anthropic/${id}`);
				appendOnly.record(model, [`${id} prompt ${"x".repeat(4096)}`], [`${id} prompt ${"x".repeat(4096)}`]);
			}
			await session.prompt("second");
			compactFromNewestPrompt(session, sessionManager);
			await session.prompt("after the compaction");
		});
		let coldRecords: boolean[] = [];
		let reads: number | undefined;
		// Same inputs: startup restores no prompt, and the committed rebuild's lookup is the first full prompt read.
		await runProcess(tempDir, inputs, [], live.sessionFile, async (session, sessionManager) => {
			coldRecords = storedPromptRecords(sessionManager.getBranchView()).map(isColdEntry);
			const before = sessionManager.coldStoreStats().materializations;
			await session.refreshBaseSystemPrompt();
			reads = sessionManager.coldStoreStats().materializations - before;
		});

		// Precondition: the base prompt's record and the two append-only ones lie before the cut, cold.
		expect(coldRecords).toEqual([true, true, true]);
		// The record of the prompt the rebuild committed, read for what that prompt lists, and no other.
		expect(reads).toBe(1);
	}, 30_000);

	function pairedInputs(overrides: Partial<ProcessInputs> = {}): ProcessInputs {
		return {
			agentsMd: "Build with make.",
			appendSystemPrompt: ROLE,
			inlineToolDescriptors: "off",
			intentTracing: false,
			toolNames: ["read"],
			mcpTools: [PROBE],
			...overrides,
		};
	}

	/** Appends an older-format record without removing its conversation, notices or earlier metadata. */
	function appendLegacyPrompt(
		manager: SessionManager,
		reads: Array<{ id: string; value?: unknown }>,
	): Record<string, unknown> {
		const entry = manager
			.getBranchView()
			.findLast(item => item.type === "custom" && item.customType === "system-prompt");
		if (entry?.type !== "custom" || !isRecord(entry.data) || !Array.isArray(entry.data.toolCommandNames)) {
			throw new Error("Expected the SDK request's stored prompt and tool-command metadata");
		}
		const data = entry.data;
		const legacy: Record<string, unknown> = {
			...data,
			xdevNames: data.toolCommandNames,
			settingsRead: [
				...(Array.isArray(data.settingsRead)
					? data.settingsRead.filter(
							record =>
								isRecord(record) &&
								record.id !== "inlineToolDescriptors" &&
								record.id !== "tools.intentTracing",
						)
					: []),
				...reads,
			],
		};
		delete legacy.toolCommandNames;
		delete legacy.requestSwitches;
		manager.appendCustomEntry("system-prompt", legacy);
		return legacy;
	}

	/** Checks what a real provider request can read, rather than the SDK's copied config fields. */
	function expectPairedRequest(request: MessagesRequest | undefined, pruned: boolean, intent: boolean): void {
		const tool = request?.tools?.find(item => item.name === PROBE.name);
		if (!request || !tool || !isRecord(tool.input_schema) || !isRecord(tool.input_schema.properties)) {
			throw new Error("Expected the paired lookup tool on the provider request");
		}
		expect(Object.hasOwn(tool.input_schema.properties, "i")).toBe(intent);
		const wireDescription = tool.description ?? "";
		expect(wireDescription === "").toBe(pruned);
		expect(wireDescription.includes(PROBE_DESCRIPTION) || textOf(request.system).includes(PROBE_DESCRIPTION)).toBe(
			true,
		);
	}

	it("records changed request switches for the same prompt bytes even when the previous record is cold", async () => {
		using dir = TempDir.createSync("@pi-resume-cold-pair-");
		await Bun.write(dir.join("models.yml"), gatewayModelsYml());
		const overlay = dir.join("overlay.yml");
		const initial = `${OVERLAY}inlineToolDescriptors: off\ntools:\n  intentTracing: false\n`;
		await Bun.write(overlay, initial);
		let coldRecords: boolean[] = [];
		const live = await runProcess(
			dir,
			pairedInputs({ systemPrompt: "Fixed instructions with no generated inventory.", overlay }),
			[],
			undefined,
			async (session, manager, settings) => {
				await session.prompt("first");
				await session.prompt("second");
				await manager.flush();
				compactFromNewestPrompt(session, manager);
				coldRecords = storedPromptRecords(manager.getBranchView()).map(isColdEntry);
				await reloadOverlay(
					{ session, settings, overlay },
					`${OVERLAY}inlineToolDescriptors: off\ntools:\n  intentTracing: true\n`,
				);
				setClock(HOUR_MS + MINUTE_MS);
				// Advancing Date.now does not emit a settings change; commit the now-eligible rebuild explicitly.
				await session.refreshBaseSystemPrompt();
				await session.prompt("same bytes, new intent decision");
			},
		);
		expect(coldRecords).toEqual([true]);
		expectPairedRequest(live.requests[0], false, false);
		expectPairedRequest(live.requests.at(-1), false, true);
		expect(withoutCacheControl(live.requests.at(-1)?.system)).toBe(withoutCacheControl(live.requests[0]?.system));
		expect(live.storedPrompts).toHaveLength(2);
		expect(live.storedPrompts.at(-1)?.digest).toBe(live.storedPrompts[0]?.digest);
		expect(live.storedPrompts.at(-1)?.requestSwitches).toEqual({
			pruneToolDescriptions: false,
			intentTracing: true,
		});
	}, 60_000);

	it.each<["on" | "off", boolean]>([
		["on", true],
		["on", false],
		["off", true],
		["off", false],
	])(
		"reuses a provable legacy inline=%s intent=%p pair instead of fresh settings",
		async (inline, intent) => {
			using dir = TempDir.createSync("@pi-resume-legacy-pair-");
			await Bun.write(dir.join("models.yml"), gatewayModelsYml());
			const inputs = pairedInputs({ inlineToolDescriptors: inline, intentTracing: intent });
			const live = await runProcess(dir, inputs, [], undefined, async (session, manager) => {
				await session.prompt("before legacy resume");
				appendLegacyPrompt(manager, [
					{ id: "inlineToolDescriptors", value: inline },
					{ id: "tools.intentTracing", value: intent },
				]);
			});
			const resumed = await runProcess(
				dir,
				pairedInputs({
					agentsMd: "Build with ninja.",
					inlineToolDescriptors: inline === "on" ? "off" : "on",
					intentTracing: !intent,
				}),
				["after legacy resume"],
				live.sessionFile,
			);
			expectPairedRequest(live.requests[0], inline === "on", intent);
			expectPairedRequest(resumed.requests[0], inline === "on", intent);
			expect(continuesCachedPrompt(live.requests[0]!, resumed.requests[0]!)).toBe(true);
			expect(resumed.promptDigests).toEqual(live.promptDigests);
			expect(textOf(resumed.requests[0]?.messages)).toContain("before legacy resume");
		},
		60_000,
	);

	it.each<[string, Array<{ id: string; value?: unknown }>]>([
		[
			"auto without a bound render model",
			[
				{ id: "inlineToolDescriptors", value: "auto" },
				{ id: "tools.intentTracing", value: false },
			],
		],
		["missing intent", [{ id: "inlineToolDescriptors", value: "off" }]],
		[
			"conflicting reads",
			[
				{ id: "inlineToolDescriptors", value: "off" },
				{ id: "inlineToolDescriptors", value: "on" },
				{ id: "tools.intentTracing", value: false },
			],
		],
	])(
		"refreshes ambiguous legacy metadata (%s), then reuses the committed decisions",
		async (_label, reads) => {
			using dir = TempDir.createSync("@pi-resume-unknown-pair-");
			await Bun.write(dir.join("models.yml"), gatewayModelsYml());
			let legacy: Record<string, unknown> | undefined;
			const live = await runProcess(dir, pairedInputs(), [], undefined, async (session, manager) => {
				await session.prompt("before legacy resume");
				legacy = appendLegacyPrompt(manager, reads);
			});
			if (!legacy) throw new Error("Expected the appended legacy prompt record");
			const debug = vi.spyOn(logger, "debug");
			const refreshed = await runProcess(
				dir,
				pairedInputs({ agentsMd: "Build with ninja.", inlineToolDescriptors: "on", intentTracing: true }),
				["refresh the ambiguous record"],
				live.sessionFile,
			);
			expect(textOf(refreshed.requests[0]?.system)).toContain("Build with ninja.");
			expect(textOf(refreshed.requests[0]?.system)).not.toContain("Build with make.");
			expectPairedRequest(refreshed.requests[0], true, true);
			expect(refreshed.storedPrompts).toContainEqual(legacy);
			expect(refreshed.storedPrompts.at(-1)?.requestSwitches).toEqual({
				pruneToolDescriptions: true,
				intentTracing: true,
			});
			expect(textOf(refreshed.requests[0]?.messages)).toContain("before legacy resume");
			expect(debug).toHaveBeenCalledWith(
				"Kept freshly rendered prompt because stored request switches are unknown",
				expect.objectContaining({
					reason: "Missing or ambiguous original pruneToolDescriptions/intentTracing metadata",
				}),
			);
			debug.mockClear();
			const reused = await runProcess(
				dir,
				pairedInputs({ agentsMd: "Build with cargo.", inlineToolDescriptors: "off", intentTracing: false }),
				["reuse the refreshed decisions"],
				refreshed.sessionFile,
			);
			expectPairedRequest(reused.requests[0], true, true);
			expect(continuesCachedPrompt(refreshed.requests[0]!, reused.requests[0]!)).toBe(true);
			expect(reused.promptDigests).toEqual(refreshed.promptDigests);
			expect(
				debug.mock.calls.some(
					([message]) => message === "Kept freshly rendered prompt because stored request switches are unknown",
				),
			).toBe(false);
		},
		60_000,
	);

	it.each<string | string[]>([
		"Fixed paired-state operator instructions.",
		["Fixed paired-state operator instructions.", "Keep the second fixed block."],
	])(
		"preserves fixed prompt %j on unknown-pair refresh and subsequent same-text reuse",
		async systemPrompt => {
			using dir = TempDir.createSync("@pi-resume-fixed-pair-");
			await Bun.write(dir.join("models.yml"), gatewayModelsYml());
			const live = await runProcess(dir, pairedInputs({ systemPrompt }), [], undefined, async (session, manager) => {
				await session.prompt("before legacy resume");
				appendLegacyPrompt(manager, [
					{ id: "inlineToolDescriptors", value: "auto" },
					{ id: "tools.intentTracing", value: false },
				]);
			});
			const refreshed = await runProcess(
				dir,
				pairedInputs({ systemPrompt, inlineToolDescriptors: "on", intentTracing: true }),
				["refresh a fixed prompt without a generated inventory"],
				live.sessionFile,
			);
			expect(systemTextOf(refreshed.requests[0])).toBe(
				Array.isArray(systemPrompt) ? systemPrompt.join("\n") : systemPrompt,
			);
			expectPairedRequest(refreshed.requests[0], false, true);
			expect(refreshed.storedPrompts.at(-1)?.requestSwitches).toEqual({
				pruneToolDescriptions: false,
				intentTracing: true,
			});
			const reused = await runProcess(
				dir,
				pairedInputs({ systemPrompt, inlineToolDescriptors: "on", intentTracing: false }),
				["same prompt bytes, use the recorded hidden intent decision"],
				refreshed.sessionFile,
			);
			expectPairedRequest(reused.requests[0], false, true);
			expect(continuesCachedPrompt(refreshed.requests[0]!, reused.requests[0]!)).toBe(true);
			expect(reused.promptDigests).toEqual(refreshed.promptDigests);
		},
		60_000,
	);

	it.each<[string, Partial<ProcessInputs>, boolean]>([
		["custom template without inventory", { systemPromptTemplate: "Custom paired-state template." }, false],
		[
			"custom template with inventory",
			{
				systemPromptTemplate: "Custom paired-state template.\n{{toolInventory}}",
			},
			true,
		],
		["custom SYSTEM.md source", { customSystemPrompt: "Custom paired-state SYSTEM.md instructions." }, false],
	])(
		"keeps the %s when ambiguous legacy flags require a refresh",
		async (_label, custom, pruned) => {
			using dir = TempDir.createSync("@pi-resume-custom-pair-");
			await Bun.write(dir.join("models.yml"), gatewayModelsYml());
			const live = await runProcess(dir, pairedInputs(custom), [], undefined, async (session, manager) => {
				await session.prompt("before legacy resume");
				appendLegacyPrompt(manager, []);
			});
			const refreshed = await runProcess(
				dir,
				pairedInputs({ ...custom, inlineToolDescriptors: "on", intentTracing: true }),
				["refresh without replacing the operator's custom prompt source"],
				live.sessionFile,
			);
			const marker = custom.customSystemPrompt ?? "Custom paired-state template.";
			expect(textOf(refreshed.requests[0]?.system)).toContain(marker);
			expectPairedRequest(refreshed.requests[0], pruned, true);
		},
		60_000,
	);

	it("keeps an opaque callback's replacement prompt and its required wire descriptions on resume", async () => {
		using dir = TempDir.createSync("@pi-resume-callback-pair-");
		await Bun.write(dir.join("models.yml"), gatewayModelsYml());
		const systemPrompt = () => ["Callback paired-state instructions."];
		const live = await runProcess(dir, pairedInputs({ systemPrompt }), ["before callback resume"]);
		const resumed = await runProcess(
			dir,
			pairedInputs({ systemPrompt, inlineToolDescriptors: "on", intentTracing: true }),
			["after callback resume"],
			live.sessionFile,
		);
		expect(systemTextOf(resumed.requests[0])).toBe("Callback paired-state instructions.");
		expectPairedRequest(resumed.requests[0], false, true);
		expect(textOf(resumed.requests[0]?.messages)).toContain("before callback resume");
	}, 60_000);

	it.each([true, false])(
		"uses the copied pair %p instead of a new fixed-prompt session's opposite settings",
		async enabled => {
			using dir = TempDir.createSync("@pi-fixed-copy-pair-");
			await Bun.write(dir.join("models.yml"), gatewayModelsYml());
			const captured: { copy?: Pick<ProcessInputs, "systemPrompt" | "systemPromptRequestSwitches"> } = {};
			const live = await runProcess(
				dir,
				pairedInputs({ inlineToolDescriptors: enabled ? "on" : "off", intentTracing: enabled }),
				[],
				undefined,
				async session => {
					await session.prompt("render and send the original prompt");
					captured.copy = {
						systemPrompt: [...session.baseSystemPrompt],
						systemPromptRequestSwitches: {
							pruneToolDescriptions: session.agent.pruneToolDescriptions,
							intentTracing: session.agent.intentTracing,
						},
					};
				},
			);
			const copy = captured.copy;
			if (!copy) throw new Error("Expected the original request's fixed-copy metadata");
			const copied = await runProcess(
				dir,
				pairedInputs({ inlineToolDescriptors: enabled ? "off" : "on", intentTracing: !enabled, ...copy }),
				["send the captured fixed prompt"],
			);
			expectPairedRequest(live.requests[0], enabled, enabled);
			expectPairedRequest(copied.requests[0], enabled, enabled);
			expect(withoutCacheControl(copied.requests[0]?.tools)).toBe(withoutCacheControl(live.requests[0]?.tools));
			expect(withoutCacheControl(copied.requests[0]?.system)).toBe(withoutCacheControl(live.requests[0]?.system));
		},
		60_000,
	);

	it("continues the transcript's cached prompt after a restart that builds another system prompt", async () => {
		using tempDir = TempDir.createSync("@pi-resume-system-prompt-");
		await Bun.write(tempDir.join("models.yml"), gatewayModelsYml());
		const live = await runProcess(tempDir, { agentsMd: "Build with make.", appendSystemPrompt: ROLE }, [
			"first",
			"second",
		]);
		// The context file changed while no process ran: the new process's own build differs.
		const resumed = await runProcess(
			tempDir,
			{ agentsMd: "Build with ninja.", appendSystemPrompt: ROLE },
			["third"],
			live.sessionFile,
		);

		const lastBefore = live.requests.at(-1);
		if (!lastBefore) throw new Error("Expected the first process's requests");
		expect(withoutCacheControl(resumed.requests[0]?.system)).toBe(withoutCacheControl(lastBefore.system));
		expect(continuesCachedPrompt(lastBefore, resumed.requests[0]!)).toBe(true);
		// The cache status reads the transcript's entry as one the next request still reads.
		expect(resumed.cacheEntryAtStart).toMatchObject({ inferred: true });
		expect(resumed.cacheEntryAtStart?.change).toBeUndefined();
		// The resumed reply was produced under the recorded prompt, so nothing new is recorded for it.
		expect(resumed.promptDigests).toEqual(live.promptDigests);
	}, 30_000);

	/**
	 * A CLI process's extension tools register after the session is built, as a tool-set apply. `eval`'s
	 * description lists the tools a cell can call, so the tool definitions follow the set too.
	 */
	const registerExtensionTools = (session: AgentSession) =>
		session.setActiveToolPresentation(["read", "bash", "eval"], []);

	it("keeps the transcript's cached prompt through a startup rebuild that changes nothing of its own", async () => {
		using tempDir = TempDir.createSync("@pi-resume-system-prompt-");
		await Bun.write(tempDir.join("models.yml"), gatewayModelsYml());
		const live = await runProcess(
			tempDir,
			{ agentsMd: "Build with make.", appendSystemPrompt: ROLE },
			["first"],
			undefined,
			registerExtensionTools,
		);
		// Then, before the first request, an extension's startup skill discovery (or a memory backend) rebuilds the
		// prompt from the inputs the process started with.
		const resumed = await runProcess(
			tempDir,
			{ agentsMd: "Build with ninja.", appendSystemPrompt: ROLE },
			["second"],
			live.sessionFile,
			async session => {
				await registerExtensionTools(session);
				await session.refreshBaseSystemPrompt();
			},
		);

		const lastBefore = live.requests.at(-1);
		if (!lastBefore) throw new Error("Expected the first process's requests");
		expect(continuesCachedPrompt(lastBefore, resumed.requests[0]!)).toBe(true);
		expect(resumed.promptDigests).toEqual(live.promptDigests);
	}, 30_000);

	it("sends a startup rebuild that changes the prompt, such as an added workspace directory", async () => {
		using tempDir = TempDir.createSync("@pi-resume-system-prompt-");
		await Bun.write(tempDir.join("models.yml"), gatewayModelsYml());
		await Bun.write(tempDir.join("added-workspace-root/README.md"), "A second root.\n");
		const live = await runProcess(
			tempDir,
			{ agentsMd: "Build with make.", appendSystemPrompt: ROLE },
			["first"],
			undefined,
			registerExtensionTools,
		);
		const resumed = await runProcess(
			tempDir,
			{ agentsMd: "Build with ninja.", appendSystemPrompt: ROLE },
			["second"],
			live.sessionFile,
			async (session, sessionManager) => {
				await registerExtensionTools(session);
				// `/add-dir` before the first prompt.
				await sessionManager.addWorkspaceDirectory(tempDir.join("added-workspace-root"));
				await session.refreshBaseSystemPrompt();
			},
		);

		const system = withoutCacheControl(resumed.requests[0]?.system);
		expect(system).toContain("added-workspace-root");
		expect(system).toContain("Build with ninja.");
	}, 30_000);

	// A relaunch whose operator text changed in one section (a role prompt or the deployment instructions) keeps the
	// stored prompt for the transcript's live cache entry; the changed section reaches the model at the request's tail.
	it("R4: a restart after one appended section changed sends the stored system prompt and one section notice", async () => {
		using tempDir = TempDir.createSync("@pi-resume-system-prompt-");
		await Bun.write(tempDir.join("models.yml"), gatewayModelsYml());
		const live = await runProcess(
			tempDir,
			{ agentsMd: "Build with make.", appendSystemPrompt: roleAndRules("Run the parser tests before each commit.") },
			["first"],
		);
		const resumed = await runProcess(
			tempDir,
			{ agentsMd: "Build with make.", appendSystemPrompt: roleAndRules("Run the parser tests after each commit.") },
			["second"],
			live.sessionFile,
		);

		const lastBefore = live.requests.at(-1);
		const [first] = resumed.requests;
		if (!lastBefore || !first) throw new Error("Expected both processes' requests");
		expect({
			continues: continuesCachedPrompt(lastBefore, first),
			difference: firstPromptDifference(lastBefore, first),
		}).toEqual({ continues: true, difference: undefined });
		expect(withoutCacheControl(first.system)).toBe(withoutCacheControl(lastBefore.system));
		// The restore ran: the resumed reply was produced under the digest the transcript recorded.
		expect(resumed.promptDigests.at(-1)).toBe(live.promptDigests.at(-1));
		const notices = instructionSectionNotices(first);
		expect(notices).toHaveLength(1);
		expect(notices[0]).toContain("`Rules`");
		expect(notices[0]).toContain("Run the parser tests after each commit.");
		// The unchanged section is told by the system prompt alone.
		expect(notices[0]).not.toContain("`Role`");
		expect(notices[0]).not.toContain(ROLE);
	}, 30_000);

	// What the stored prompt withholds from a context file edited between the processes is told in full by the section
	// notice, so the stored prompt is kept as long as the cache entry lives, past five minutes and a further restart,
	// until the next compaction rewrites the conversation anyway. The compaction keeps the newest turns, the notice's
	// among them, but the request after it carries the file's text in its system prompt and leaves the notice out.
	it("R4: a restored prompt whose context file changed is kept past five minutes and released at the compaction", async () => {
		using tempDir = TempDir.createSync("@pi-resume-system-prompt-");
		await Bun.write(tempDir.join("models.yml"), gatewayModelsYml());
		const overlay = tempDir.join("overlay.yml");
		await Bun.write(overlay, COMPACTING_OVERLAY);
		const live = await runProcess(tempDir, { agentsMd: "Build with make.", appendSystemPrompt: ROLE, overlay }, [
			LONG_OPENING,
		]);
		const inputs = { agentsMd: "Build with ninja.", appendSystemPrompt: ROLE, overlay };
		// The newest `system-prompt-digest` record after each process's calls.
		const digests: unknown[] = [];
		// A call every minute keeps the one-hour entry warm.
		const callEveryMinute =
			(from: number, to: number) => async (session: AgentSession, sessionManager: SessionManager) => {
				for (let minute = from; minute <= to; minute++) {
					setClock(minute * MINUTE_MS);
					await session.prompt(`a call at minute ${minute}`);
				}
				digests.push(branchRecords(sessionManager, "system-prompt-digest").at(-1));
			};
		const restored = await runProcess(tempDir, inputs, [], live.sessionFile, callEveryMinute(0, 2));
		let keptNotices = 0;
		const restarted = await runProcess(tempDir, inputs, [], live.sessionFile, async (session, sessionManager) => {
			await callEveryMinute(3, 6)(session, sessionManager);
			await session.compact();
			await session.prompt("after the compaction");
			keptNotices = contextSectionNotices(session);
		});

		const lastBefore = live.requests.at(-1);
		const calls = [...restored.requests, ...restarted.requests.slice(0, 4)];
		const lastCall = calls.at(-1);
		const afterCompaction = restarted.requests.at(-1);
		if (!lastBefore || !lastCall || !afterCompaction) throw new Error("Expected the requests around the restarts");
		expect(calls.map(call => firstPromptDifference(lastBefore, call))).toEqual(Array<undefined>(7).fill(undefined));
		// The restore ran in both processes.
		expect(digests).toEqual([live.promptDigests.at(-1), live.promptDigests.at(-1)]);
		const notices = instructionSectionNotices(lastCall);
		expect(notices).toHaveLength(1);
		expect(notices[0]).toContain(tempDir.join("AGENTS.md"));
		expect(notices[0]).toContain("Build with ninja.");
		// The compaction releases the stored prompt: the system prompt takes the file's text. It kept the turns after
		// the opening, the notice among them, in the context; the request leaves the notice out.
		expect(copiesIn(afterCompaction.messages, "a call at minute 0")).toBe(1);
		expect(copiesIn(afterCompaction.messages, "Read the parser module")).toBe(0);
		expect(keptNotices).toBe(1);
		const system = withoutCacheControl(afterCompaction.system);
		expect(system).toContain("Build with ninja.");
		expect(system).not.toContain("Build with make.");
		expect(instructionSectionNotices(afterCompaction)).toEqual([]);
	}, 60_000);

	// A lapse of the cache entry releases the stored prompt too: the request writes the whole prompt either way, so it
	// takes the current texts, and the notice that told them while the prompt was kept stays in the transcript but is
	// no longer sent.
	it("R4: a restored prompt whose context file changed is released when its cache entry lapses, with no section notice left in the request", async () => {
		using tempDir = TempDir.createSync("@pi-resume-system-prompt-");
		await Bun.write(tempDir.join("models.yml"), gatewayModelsYml());
		const live = await runProcess(tempDir, { agentsMd: "Build with make.", appendSystemPrompt: ROLE }, ["first"]);
		let keptNotices = 0;
		const resumed = await runProcess(
			tempDir,
			{ agentsMd: "Build with ninja.", appendSystemPrompt: ROLE },
			[],
			live.sessionFile,
			async session => {
				await session.prompt("while the entry lives");
				// Past the one-hour entry's life.
				setClock(2 * HOUR_MS);
				await session.prompt("after the entry lapsed");
				keptNotices = contextSectionNotices(session);
			},
		);

		const [stored] = live.requests;
		const [kept, lapsed] = resumed.requests;
		if (!stored || !kept || !lapsed) throw new Error("Expected both processes' requests");
		// Precondition: the restored prompt was kept, and its notice told the file's change.
		expect(withoutCacheControl(kept.system)).toBe(withoutCacheControl(stored.system));
		expect(instructionSectionNotices(kept)).toHaveLength(1);
		const system = withoutCacheControl(lapsed.system);
		expect(system).toContain("Build with ninja.");
		expect(system).not.toContain("Build with make.");
		expect(instructionSectionNotices(lapsed)).toEqual([]);
		// The transcript keeps the notice.
		expect(keptNotices).toBe(1);
	}, 30_000);

	// A settings change held on the bound prompt when the first process stopped is still withheld by the prompt the
	// resumed process restores: it goes out five minutes after the change, not five minutes after the restart.
	it("sends a settings change held before a restart at the first request five minutes after the change", async () => {
		using tempDir = TempDir.createSync("@pi-resume-system-prompt-");
		await Bun.write(tempDir.join("models.yml"), gatewayModelsYml());
		const overlay = tempDir.join("overlay.yml");
		await Bun.write(overlay, OVERLAY);
		const inputs = { agentsMd: "Build with make.", appendSystemPrompt: ROLE, overlay };
		const live = await runProcess(tempDir, inputs, [], undefined, async (session, _sessionManager, settings) => {
			await session.prompt("first");
			await reloadOverlay({ session, settings, overlay }, `${OVERLAY}personality: pragmatic\n`);
			await session.prompt("second");
		});
		// What a process started on the changed settings sends.
		const fresh = await runProcess(tempDir, inputs, ["a fresh session"]);

		setClock(3 * MINUTE_MS);
		const resumed = await runProcess(tempDir, inputs, [], live.sessionFile, async session => {
			await session.prompt("three minutes after the change");
			setClock(5 * MINUTE_MS);
			await session.prompt("five minutes after the change");
		});

		const bound = withoutCacheControl(live.requests[0]?.system);
		// Precondition: the first process held the change on its bound prompt.
		expect(withoutCacheControl(live.requests[1]?.system)).toBe(bound);
		const [beforeBound, atBound] = resumed.requests.map(request => withoutCacheControl(request.system));
		expect(beforeBound).toBe(bound);
		expect(atBound).toBe(withoutCacheControl(fresh.requests[0]?.system));
	}, 60_000);

	// R4's cases where Oh My Pi sends this process's own build after a restart, because a stored prompt saves nothing
	// there or would break another rule. Each resumes within the transcript's cache entry with a context file edited
	// between the processes, so the stored prompt and this process's own build differ.

	it("R4 v4: a changed cache tier sends this process's own build after a restart", async () => {
		using tempDir = TempDir.createSync("@pi-resume-system-prompt-");
		await Bun.write(tempDir.join("models.yml"), gatewayModelsYml());
		const shortTier = tempDir.join("short.yml");
		await Bun.write(shortTier, "providers:\n  cacheRetention: short\n");
		// The first process's replies report one-hour entries, as the provider does; the resumed process asks for
		// five-minute ones, which read none of them.
		const live = await runProcess(
			tempDir,
			{ agentsMd: "Build with make.", appendSystemPrompt: ROLE, cacheWriteTtl: "1h" },
			["first"],
		);
		const resumed = await runProcess(
			tempDir,
			{ agentsMd: "Build with ninja.", appendSystemPrompt: ROLE, overlay: shortTier, cacheWriteTtl: "5m" },
			["second"],
			live.sessionFile,
		);

		const [first] = resumed.requests;
		if (!first) throw new Error("Expected the resumed process's request");
		const system = withoutCacheControl(first.system);
		expect(system).toContain("Build with ninja.");
		expect(system).not.toContain("Build with make.");
		expect(resumed.promptDigests.at(-1)).not.toBe(live.promptDigests.at(-1));
		expect(instructionSectionNotices(first)).toEqual([]);
	}, 30_000);

	it("R4 v4: a model whose thinking does not bind to the prompt sends this process's own build after a restart", async () => {
		using tempDir = TempDir.createSync("@pi-resume-system-prompt-");
		await Bun.write(tempDir.join("models.yml"), MODELS_WITH_UNBOUND_YML);
		const modelId = "claude-sonnet-4-6";
		const live = await runProcess(tempDir, { agentsMd: "Build with make.", appendSystemPrompt: ROLE, modelId }, [
			"first",
		]);
		const resumed = await runProcess(
			tempDir,
			{ agentsMd: "Build with ninja.", appendSystemPrompt: ROLE, modelId },
			["second"],
			live.sessionFile,
		);

		const [first] = resumed.requests;
		if (!first) throw new Error("Expected the resumed process's request");
		const system = withoutCacheControl(first.system);
		expect(system).toContain("Build with ninja.");
		expect(system).not.toContain("Build with make.");
		expect(instructionSectionNotices(first)).toEqual([]);
	}, 30_000);

	it("R4 v4: a stored prompt with no operator digest is not sent again", async () => {
		using tempDir = TempDir.createSync("@pi-resume-system-prompt-");
		await Bun.write(tempDir.join("models.yml"), gatewayModelsYml());
		// A prompt function cannot be compared, so the first process stores no prompt with an operator digest.
		const live = await runProcess(
			tempDir,
			{ agentsMd: "Build with make.", appendSystemPrompt: ROLE, systemPrompt: prompt => prompt },
			["first"],
		);
		const resumed = await runProcess(
			tempDir,
			{ agentsMd: "Build with ninja.", appendSystemPrompt: ROLE },
			["second"],
			live.sessionFile,
		);

		const [first] = resumed.requests;
		if (!first) throw new Error("Expected the resumed process's request");
		expect(live.storedPrompts).toHaveLength(0);
		const system = withoutCacheControl(first.system);
		expect(system).toContain("Build with ninja.");
		expect(system).not.toContain("Build with make.");
		expect(instructionSectionNotices(first)).toEqual([]);
	}, 30_000);

	// The memory recall a first request sends is the stored prompt's last block. Another bank's recall is not the
	// conversation's, so the stored prompt that ends with it is not sent again even while its cache entry lives:
	// `agent-session-resumed-recall-other-bank.test.ts` resumes after the entry lapsed, where the lapse decides first.
	it("R4 v4: a stored prompt that ends with a recall the conversation does not carry is not sent again within the entry's life", async () => {
		using tempDir = TempDir.createSync("@pi-resume-system-prompt-");
		await Bun.write(tempDir.join("models.yml"), gatewayModelsYml());
		const fleetBank = tempDir.join("fleet-bank.yml");
		await Bun.write(fleetBank, hindsightOverlay("fleet-bank"));
		const otherBank = tempDir.join("other-bank.yml");
		await Bun.write(otherBank, hindsightOverlay("other-bank"));
		const oldRecall = "The deploy host is alpha-7.";
		const live = await runProcess(
			tempDir,
			{ agentsMd: "Build with make.", appendSystemPrompt: ROLE, overlay: fleetBank, recall: oldRecall },
			["first"],
		);
		const resumed = await runProcess(
			tempDir,
			{
				agentsMd: "Build with ninja.",
				appendSystemPrompt: ROLE,
				overlay: otherBank,
				recall: "The staging host is beta-3.",
			},
			["second"],
			live.sessionFile,
		);

		const [stored] = live.requests;
		const [first] = resumed.requests;
		if (!stored || !first) throw new Error("Expected both processes' requests");
		// Precondition: the stored prompt ends with the old bank's recall.
		expect(copiesIn(stored.system, oldRecall)).toBe(1);
		expect(copiesIn(first, oldRecall)).toBe(0);
		const system = withoutCacheControl(first.system);
		expect(system).toContain("Build with ninja.");
		expect(system).not.toContain("Build with make.");
		expect(instructionSectionNotices(first)).toEqual([]);
	}, 60_000);

	// A setting changed in the configuration while no process ran is held by no record and told by no notice, and the
	// instruction-section notices tell only the instruction texts: the restore is not told in full, so the five-minute
	// bound holds and the change goes out five minutes after the restore at the latest, however warm the entry stays.
	it("R5: a setting changed in the config while no process ran goes out within five minutes of the restore", async () => {
		using tempDir = TempDir.createSync("@pi-resume-system-prompt-");
		await Bun.write(tempDir.join("models.yml"), gatewayModelsYml());
		const overlay = tempDir.join("overlay.yml");
		await Bun.write(overlay, OVERLAY);
		const inputs = { agentsMd: "Build with make.", appendSystemPrompt: ROLE, overlay };
		const live = await runProcess(tempDir, inputs, ["first"]);
		await Bun.write(overlay, `${OVERLAY}personality: pragmatic\n`);
		// What a process started on the changed settings sends.
		const fresh = await runProcess(tempDir, inputs, ["a fresh session"]);
		// A call every minute keeps the one-hour entry warm.
		setClock(0);
		const resumed = await runProcess(tempDir, inputs, [], live.sessionFile, async session => {
			for (let minute = 0; minute <= 5; minute++) {
				setClock(minute * MINUTE_MS);
				await session.prompt(`a call at minute ${minute}`);
			}
		});

		const stored = withoutCacheControl(live.requests[0]?.system);
		const changed = withoutCacheControl(fresh.requests[0]?.system);
		// Precondition: the changed setting moves the prompt.
		expect(changed).not.toBe(stored);
		const sent = resumed.requests.map(request => withoutCacheControl(request.system));
		expect(sent.slice(0, 5)).toEqual(Array<string>(5).fill(stored));
		expect(sent[5]).toBe(changed);
		// The hold the restore recorded is bounded: it carries no told-in-full mark.
		expect(resumed.holds).toEqual([{ digest: live.promptDigests.at(-1), since: expect.any(Number) }]);
	}, 60_000);

	// A change is told by its section notices while the stored prompt is kept; when it is reverted before a later
	// restart, that process's own build is the stored prompt again, so nothing is restored, but the notices that gave
	// the changed texts are still in the context. Each section they told is told reverted after them, which keeps the
	// prefix, and the changed texts are never given as current again.
	it("R4: a change reverted before a later restart gives one reverted notice per changed section, and keeps the prefix", async () => {
		using tempDir = TempDir.createSync("@pi-resume-system-prompt-");
		await Bun.write(tempDir.join("models.yml"), gatewayModelsYml());
		const original = {
			agentsMd: "Build with make.",
			appendSystemPrompt: roleAndRules("Run the parser tests before each commit."),
		};
		const live = await runProcess(tempDir, original, ["first"]);
		const changed = await runProcess(
			tempDir,
			{ agentsMd: "Build with ninja.", appendSystemPrompt: roleAndRules("Run the parser tests after each commit.") },
			["second"],
			live.sessionFile,
		);
		const reverted = await runProcess(tempDir, original, ["third", "fourth"], live.sessionFile);

		const told = changed.requests.at(-1);
		const [third, fourth] = reverted.requests;
		if (!told || !third || !fourth) throw new Error("Expected the three processes' requests");
		// Preconditions: the changed process restored the stored prompt and told both sections' new texts.
		const changedNotices = instructionSectionNotices(told);
		expect(changedNotices).toHaveLength(2);
		expect(changedNotices[0]).toContain("Build with ninja.");
		expect(changedNotices[1]).toContain("after each commit");
		// The reverted process sends the stored prompt as its own build, and each request continues the one before.
		expect(withoutCacheControl(third.system)).toBe(withoutCacheControl(live.requests[0]?.system));
		for (const [earlier, later] of [
			[told, third],
			[third, fourth],
		] as const) {
			expect({
				continues: continuesCachedPrompt(earlier, later),
				difference: firstPromptDifference(earlier, later),
			}).toEqual({ continues: true, difference: undefined });
		}
		// After the two notices of the changed texts come one reverted notice per section, at the first request.
		const notices = instructionSectionNotices(third);
		expect(notices.slice(0, 2)).toEqual(changedNotices);
		expect(notices).toHaveLength(4);
		const [file, rules] = notices.slice(2);
		expect(file).toContain(tempDir.join("AGENTS.md"));
		expect(rules).toContain("`Rules`");
		for (const notice of [file, rules]) {
			expect(notice).toContain("applies as your system prompt gives it");
			expect(notice).not.toContain("Build with ninja.");
			expect(notice).not.toContain("after each commit");
		}
		// No later request gives the changed texts as current again, nor repeats the reverted notices.
		expect(instructionSectionNotices(fourth)).toEqual(notices);
	}, 60_000);

	// The same revert, where each process's tools register late (as a CLI process's extension tools do, with the
	// startup rebuild after them): the last process's startup build lacks them, so it differs from the stored prompt
	// and the process restores that prompt; the late tools' rebuild then renders the stored bytes, which become this
	// process's own build before its first request. The notices that gave the changed texts are told reverted all the
	// same.
	it("R4: a reverted change is told reverted when a late tool makes the restored prompt this process's own build", async () => {
		using tempDir = TempDir.createSync("@pi-resume-system-prompt-");
		await Bun.write(tempDir.join("models.yml"), gatewayModelsYml());
		const original = {
			agentsMd: "Build with make.",
			appendSystemPrompt: roleAndRules("Run the parser tests before each commit."),
		};
		const lateTools = async (session: AgentSession) => {
			await registerExtensionTools(session);
			await session.refreshBaseSystemPrompt();
		};
		const live = await runProcess(tempDir, original, ["first"], undefined, registerExtensionTools);
		const changed = await runProcess(
			tempDir,
			{ agentsMd: "Build with ninja.", appendSystemPrompt: roleAndRules("Run the parser tests after each commit.") },
			["second"],
			live.sessionFile,
			lateTools,
		);
		// What the last process withholds before its tools register, and after.
		const withheld: Array<string[] | undefined> = [];
		const reverted = await runProcess(tempDir, original, ["third", "fourth"], live.sessionFile, async session => {
			withheld.push(session.withheldPromptBuild);
			await lateTools(session);
			withheld.push(session.withheldPromptBuild);
		});

		const told = changed.requests.at(-1);
		const [third, fourth] = reverted.requests;
		if (!told || !third || !fourth) throw new Error("Expected the three processes' requests");
		// Preconditions: the changed process told both sections' new texts; the last process restored the stored prompt
		// in place of its startup build, and the late tools' rebuild made the stored bytes its own build.
		const changedNotices = instructionSectionNotices(told);
		expect(changedNotices).toHaveLength(2);
		expect(withheld[0]).toBeDefined();
		expect(withheld[1]).toBeUndefined();
		expect(withoutCacheControl(third.system)).toBe(withoutCacheControl(live.requests[0]?.system));
		for (const [earlier, later] of [
			[told, third],
			[third, fourth],
		] as const) {
			expect({
				continues: continuesCachedPrompt(earlier, later),
				difference: firstPromptDifference(earlier, later),
			}).toEqual({ continues: true, difference: undefined });
		}
		// After the two notices of the changed texts come one reverted notice per section, at the first request.
		const notices = instructionSectionNotices(third);
		expect(notices.slice(0, 2)).toEqual(changedNotices);
		expect(notices).toHaveLength(4);
		const [file, rules] = notices.slice(2);
		expect(file).toContain(tempDir.join("AGENTS.md"));
		expect(rules).toContain("`Rules`");
		for (const notice of [file, rules]) {
			expect(notice).toContain("applies as your system prompt gives it");
			expect(notice).not.toContain("Build with ninja.");
			expect(notice).not.toContain("after each commit");
		}
		expect(instructionSectionNotices(fourth)).toEqual(notices);
	}, 60_000);

	// A restored prompt that holds a setting gives a changed section by its notice. The setting is then set back, so
	// the stored bytes are this process's own build but for the section that notice gives: when the held change is
	// due, the release keeps them as the base. The notice still gives the live text, so it stays in each request, no
	// section is told reverted, and the prefix holds.
	it("R4: a restored prompt whose held setting was set back keeps its section notice through the release, with no reverted notice", async () => {
		using tempDir = TempDir.createSync("@pi-resume-system-prompt-");
		await Bun.write(tempDir.join("models.yml"), gatewayModelsYml());
		const overlay = tempDir.join("overlay.yml");
		const builtUnder = `${OVERLAY}personality: default\n`;
		await Bun.write(overlay, builtUnder);
		setClock(0);
		// A `personality` change is held on the bound prompt; the process exits.
		const live = await runProcess(
			tempDir,
			{ agentsMd: "Build with make.", appendSystemPrompt: ROLE, overlay },
			[],
			undefined,
			async (session, _sessionManager, settings) => {
				await session.prompt("first");
				await reloadOverlay({ session, settings, overlay }, `${OVERLAY}personality: pragmatic\n`);
				setClock(MINUTE_MS);
				await session.prompt("after the change");
			},
		);
		// The context file changed while no process ran. The resumed process restores the stored prompt, which holds
		// `personality`; the configuration sets it back, and six minutes after the change the held change is due.
		setClock(2 * MINUTE_MS);
		// What the resumed process withholds after its first request, after the set back, and after the release.
		const withheld: Array<string[] | undefined> = [];
		const resumed = await runProcess(
			tempDir,
			{ agentsMd: "Build with ninja.", appendSystemPrompt: ROLE, overlay },
			[],
			live.sessionFile,
			async (session, _sessionManager, settings) => {
				await session.prompt("after the resume");
				withheld.push(session.withheldPromptBuild);
				await reloadOverlay({ session, settings, overlay }, builtUnder);
				withheld.push(session.withheldPromptBuild);
				setClock(3 * MINUTE_MS);
				await session.prompt("after the set back");
				setClock(6 * MINUTE_MS);
				await session.prompt("after the held change is due");
				withheld.push(session.withheldPromptBuild);
				setClock(7 * MINUTE_MS);
				await session.prompt("after the release");
			},
		);

		const [stored] = live.requests;
		const [restored, setBack, released, after] = resumed.requests;
		if (!stored || !restored || !setBack || !released || !after) throw new Error("Expected both processes' requests");
		// Preconditions: the resumed process restored the stored prompt, holding `personality` from its own build, and
		// the notice gave the file's new text; the set back made the stored prompt the build that goes out with it, and
		// the release ended the change it withheld.
		const storedSystem = withoutCacheControl(stored.system);
		expect(resumed.requests.map(request => withoutCacheControl(request.system))).toEqual(
			Array<string>(4).fill(storedSystem),
		);
		expect(withheld[0]?.join("\n")).toContain("Build with ninja.");
		expect(withheld[1]?.join("\n")).toContain("Build with make.");
		expect(withheld[1]?.join("\n")).not.toContain("Build with ninja.");
		expect(withheld[2]).toBeUndefined();
		const notices = instructionSectionNotices(restored);
		expect(notices).toHaveLength(1);
		expect(notices[0]).toContain(tempDir.join("AGENTS.md"));
		expect(notices[0]).toContain("Build with ninja.");
		for (const [earlier, later] of [
			[restored, setBack],
			[setBack, released],
			[released, after],
		] as const) {
			expect({
				continues: continuesCachedPrompt(earlier, later),
				difference: firstPromptDifference(earlier, later),
			}).toEqual({ continues: true, difference: undefined });
		}
		// The notice stands in each request from the release on, and no notice tells the section reverted.
		expect(instructionSectionNotices(released)).toEqual(notices);
		expect(instructionSectionNotices(after)).toEqual(notices);
	}, 60_000);

	/**
	 * A first process whose overlay is `base` with `personality: default`, which builds the stored prompt at its first
	 * prompt `opening` with `inputs` (the context file `Build with make.` unless given), then holds a `personality`
	 * change on it at minute 0 and sends one more prompt at minute 1. The overlay is then set back, as a sync between the
	 * processes would: a resumed process restores the stored prompt for the held setting, and the held change is due
	 * five minutes after it was made.
	 */
	async function holdPersonalityThenSetBack(
		tempDir: TempDir,
		overlay: string,
		{
			base = OVERLAY,
			opening = "first",
			inputs = {},
		}: { base?: string; opening?: string; inputs?: Partial<ProcessInputs> } = {},
		startup?: (session: AgentSession) => Promise<void>,
	) {
		const builtUnder = `${base}personality: default\n`;
		await Bun.write(overlay, builtUnder);
		setClock(0);
		const live = await runProcess(
			tempDir,
			{ agentsMd: "Build with make.", appendSystemPrompt: ROLE, overlay, ...inputs },
			[],
			undefined,
			async (session, _sessionManager, settings) => {
				await startup?.(session);
				await session.prompt(opening);
				await reloadOverlay({ session, settings, overlay }, `${base}personality: pragmatic\n`);
				setClock(MINUTE_MS);
				await session.prompt("after the change");
			},
		);
		await Bun.write(overlay, builtUnder);
		return live;
	}

	// A process restores the stored prompt for a context file changed X → Y and tells Y, then holds a setting on that
	// prompt. The file and the setting both go back before a later restart, whose own build is the stored prompt but
	// which restores it for the held setting; the held change is due at its first prompt, so the release keeps the
	// stored bytes before that process told anything. The context still gives Y: the request tells the file reverted
	// after that notice, and keeps the prefix.
	it("R4: a set-back release at a restart's first prompt tells reverted what an earlier process's notice changed", async () => {
		using tempDir = TempDir.createSync("@pi-resume-system-prompt-");
		await Bun.write(tempDir.join("models.yml"), gatewayModelsYml());
		const overlay = tempDir.join("overlay.yml");
		const builtUnder = `${OVERLAY}personality: default\n`;
		await Bun.write(overlay, builtUnder);
		const original = { agentsMd: "Build with make.", appendSystemPrompt: ROLE, overlay };
		setClock(0);
		const live = await runProcess(tempDir, original, ["first"]);
		// At minute 1 the next process restores the stored prompt for the edited file, tells its new text, then holds
		// a `personality` change on that prompt.
		setClock(MINUTE_MS);
		const changed = await runProcess(
			tempDir,
			{ ...original, agentsMd: "Build with ninja." },
			[],
			live.sessionFile,
			async (session, _sessionManager, settings) => {
				await session.prompt("after the resume");
				await reloadOverlay({ session, settings, overlay }, `${OVERLAY}personality: pragmatic\n`);
				await session.prompt("after the change");
			},
		);
		// Both go back while no process ran. The last process starts at minute 2 and prompts at minute 7, when the held
		// change is due. What it withholds before its first prompt, and after.
		await Bun.write(overlay, builtUnder);
		setClock(2 * MINUTE_MS);
		const withheld: Array<string[] | undefined> = [];
		const reverted = await runProcess(tempDir, original, [], live.sessionFile, async session => {
			withheld.push(session.withheldPromptBuild);
			setClock(7 * MINUTE_MS);
			await session.prompt("after the held change is due");
			withheld.push(session.withheldPromptBuild);
			await session.prompt("after the release");
		});

		const told = changed.requests.at(-1);
		const [first, next] = reverted.requests;
		if (!told || !first || !next) throw new Error("Expected the three processes' requests");
		// Preconditions: the changed process told the file's new text; the last process restored the stored prompt for
		// the held setting, and its first prompt released it, keeping the stored bytes.
		const changedNotices = instructionSectionNotices(told);
		expect(changedNotices).toHaveLength(1);
		expect(changedNotices[0]).toContain("Build with ninja.");
		expect(withheld[0]).toBeDefined();
		expect(withheld[1]).toBeUndefined();
		expect(withoutCacheControl(first.system)).toBe(withoutCacheControl(live.requests[0]?.system));
		for (const [earlier, later] of [
			[told, first],
			[first, next],
		] as const) {
			expect({
				continues: continuesCachedPrompt(earlier, later),
				difference: firstPromptDifference(earlier, later),
			}).toEqual({ continues: true, difference: undefined });
		}
		// After the earlier process's notice comes a reverted notice of the file, at the first request.
		const notices = instructionSectionNotices(first);
		expect(notices).toHaveLength(2);
		expect(notices[0]).toBe(changedNotices[0]);
		expect(notices[1]).toContain(tempDir.join("AGENTS.md"));
		expect(notices[1]).toContain("applies as your system prompt gives it");
		expect(notices[1]).not.toContain("Build with ninja.");
		expect(instructionSectionNotices(next)).toEqual(notices);
	}, 60_000);

	// A setting held on the stored prompt is set back, and a context file changed X → Z, while no process ran. The
	// resumed process restores the stored prompt for the held setting, and the held change is due at its first prompt:
	// the release keeps the stored bytes before any notice went out. The system prompt still gives X, so that request
	// gives Z in one notice, and keeps the prefix.
	it("R4: a set-back release before any notice gives the changed context file's new text in one notice", async () => {
		using tempDir = TempDir.createSync("@pi-resume-system-prompt-");
		await Bun.write(tempDir.join("models.yml"), gatewayModelsYml());
		const overlay = tempDir.join("overlay.yml");
		const live = await holdPersonalityThenSetBack(tempDir, overlay);
		// The process starts at minute 2 and prompts at minute 6, when the held change is due. What it withholds before
		// its first prompt, and after.
		setClock(2 * MINUTE_MS);
		const withheld: Array<string[] | undefined> = [];
		const resumed = await runProcess(
			tempDir,
			{ agentsMd: "Build with bazel.", appendSystemPrompt: ROLE, overlay },
			[],
			live.sessionFile,
			async session => {
				withheld.push(session.withheldPromptBuild);
				setClock(6 * MINUTE_MS);
				await session.prompt("after the held change is due");
				withheld.push(session.withheldPromptBuild);
				await session.prompt("after the release");
			},
		);

		const lastBefore = live.requests.at(-1);
		const [first, next] = resumed.requests;
		if (!lastBefore || !first || !next) throw new Error("Expected both processes' requests");
		// Preconditions: the process restored the stored prompt for the held setting, and its first prompt released it,
		// keeping the stored bytes.
		expect(withheld[0]?.join("\n")).toContain("Build with make.");
		expect(withheld[1]).toBeUndefined();
		expect(withoutCacheControl(first.system)).toBe(withoutCacheControl(live.requests[0]?.system));
		for (const [earlier, later] of [
			[lastBefore, first],
			[first, next],
		] as const) {
			expect({
				continues: continuesCachedPrompt(earlier, later),
				difference: firstPromptDifference(earlier, later),
			}).toEqual({ continues: true, difference: undefined });
		}
		const notices = instructionSectionNotices(first);
		expect(notices).toHaveLength(1);
		expect(notices[0]).toContain(tempDir.join("AGENTS.md"));
		expect(notices[0]).toContain("Build with bazel.");
		expect(instructionSectionNotices(next)).toEqual(notices);
	}, 60_000);

	// After such a release, which keeps the stored bytes, `/tree` moves the session to a branch that holds none of this
	// process's notices. That branch's context does not give the file's new text, so its next request does.
	it("R4: after a set-back release, a /tree move to a branch without this process's notice gets the notice it lacks", async () => {
		using tempDir = TempDir.createSync("@pi-resume-system-prompt-");
		await Bun.write(tempDir.join("models.yml"), gatewayModelsYml());
		const overlay = tempDir.join("overlay.yml");
		const live = await holdPersonalityThenSetBack(tempDir, overlay);
		// The process starts at minute 2 and tells the file's new text; at minute 6 the held change is due, and the
		// user then rewinds to edit the process's first prompt (`/tree` on it). What it withholds after the release.
		setClock(2 * MINUTE_MS);
		let withheld: string[] | undefined;
		const resumed = await runProcess(
			tempDir,
			{ agentsMd: "Build with bazel.", appendSystemPrompt: ROLE, overlay },
			[],
			live.sessionFile,
			async (session, sessionManager) => {
				await session.prompt("after the resume");
				const resumePrompt = sessionManager
					.getBranchView()
					.findLast(entry => entry.type === "message" && entry.message.role === "user");
				if (!resumePrompt) throw new Error("Expected the resumed process's prompt on the branch");
				setClock(6 * MINUTE_MS);
				await session.prompt("after the held change is due");
				withheld = session.withheldPromptBuild;
				await session.navigateTree(resumePrompt.id);
				await session.prompt("in place of the first prompt");
			},
		);

		const lastBefore = live.requests.at(-1);
		const [restored, released, moved] = resumed.requests;
		if (!lastBefore || !restored || !released || !moved) throw new Error("Expected both processes' requests");
		// Preconditions: the restored prompt's notice gave the file's new text on the first branch, and stood through the
		// release, which kept the stored bytes; the branch `/tree` moved to holds none of this process's turns.
		const stored = withoutCacheControl(live.requests[0]?.system);
		expect(resumed.requests.map(request => withoutCacheControl(request.system))).toEqual([stored, stored, stored]);
		const notices = instructionSectionNotices(restored);
		expect(notices).toHaveLength(1);
		expect(notices[0]).toContain(tempDir.join("AGENTS.md"));
		expect(notices[0]).toContain("Build with bazel.");
		expect(instructionSectionNotices(released)).toEqual(notices);
		expect(withheld).toBeUndefined();
		expect(copiesIn(moved.messages, "after the resume")).toBe(0);
		expect({
			continues: continuesCachedPrompt(lastBefore, moved),
			difference: firstPromptDifference(lastBefore, moved),
		}).toEqual({ continues: true, difference: undefined });
		// The moved branch's request gives the file's new text in a notice of its own.
		const movedNotices = instructionSectionNotices(moved);
		expect(movedNotices).toHaveLength(1);
		expect(movedNotices[0]).toContain(tempDir.join("AGENTS.md"));
		expect(movedNotices[0]).toContain("Build with bazel.");
	}, 60_000);

	// A process restores the stored prompt for a held setting, which is set back, while the context file it reads from
	// disk went X → Z, so its notice tells Z. The file then goes back to X, and `/new` while the stored prompt is kept
	// reads it again: the rebuild renders the stored bytes, which stay the base, and the new conversation's first
	// request, where the set-back release falls, carries X in its system prompt and no notice of Z.
	it("R4: /new after the context file went back sends no notice of the text it no longer has", async () => {
		using tempDir = TempDir.createSync("@pi-resume-system-prompt-");
		await Bun.write(tempDir.join("models.yml"), gatewayModelsYml());
		const overlay = tempDir.join("overlay.yml");
		const agentsMd = tempDir.join("AGENTS.md");
		await Bun.write(agentsMd, "Build with make.\n");
		const live = await holdPersonalityThenSetBack(tempDir, overlay, { inputs: { agentsMd: undefined } });
		await Bun.write(agentsMd, "Build with bazel.\n");
		// A new process reads the file afresh: this one's file cache goes, as the process's own would.
		resetCapabilities();
		// The process starts at minute 2 and tells the file's new text at minute 3; the file goes back, and `/new`.
		setClock(2 * MINUTE_MS);
		const withheld: Array<string[] | undefined> = [];
		const resumed = await runProcess(
			tempDir,
			{ appendSystemPrompt: ROLE, overlay },
			[],
			live.sessionFile,
			async session => {
				setClock(3 * MINUTE_MS);
				await session.prompt("after the resume");
				await Bun.write(agentsMd, "Build with make.\n");
				await session.newSession();
				withheld.push(session.withheldPromptBuild);
				await session.prompt("a new task");
				withheld.push(session.withheldPromptBuild);
			},
		);

		const [restored, fresh] = resumed.requests;
		if (!restored || !fresh) throw new Error("Expected the resumed process's requests");
		// Preconditions: the process restored the stored prompt and told the file's text Z; `/new` left the stored bytes
		// the base, and the new conversation's first prompt released them.
		const stored = withoutCacheControl(live.requests[0]?.system);
		expect(withoutCacheControl(restored.system)).toBe(stored);
		const told = instructionSectionNotices(restored);
		expect(told).toHaveLength(1);
		expect(told[0]).toContain("Build with bazel.");
		expect(withheld[0]).toBeDefined();
		expect(withheld[1]).toBeUndefined();
		expect(copiesIn(fresh.messages, "after the resume")).toBe(0);
		// The new conversation's request gives the file as it is on disk, and nothing of Z.
		expect(withoutCacheControl(fresh.system)).toBe(stored);
		expect(copiesIn(fresh, "Build with bazel.")).toBe(0);
		expect(instructionSectionNotices(fresh)).toEqual([]);
	}, 60_000);

	// The same restore, kept while the file goes back to X and a skill and command refresh reads it again: the rebuild
	// renders the stored bytes, which stay the base, and that render is this process's own build from then on. The
	// next request tells the file reverted after the notice of Z, keeps the prefix, and gives Z as current no more. The
	// row holds that a rebuild which renders the stored bytes into the kept base moves the stand-in build with it, so the
	// live sections are read again from that render rather than from the build read before it.
	it("R4: a skill and command refresh that renders the stored bytes into the kept base, after the context file went back, tells the file reverted", async () => {
		using tempDir = TempDir.createSync("@pi-resume-system-prompt-");
		await Bun.write(tempDir.join("models.yml"), gatewayModelsYml());
		const overlay = tempDir.join("overlay.yml");
		const agentsMd = tempDir.join("AGENTS.md");
		await Bun.write(agentsMd, "Build with make.\n");
		const live = await holdPersonalityThenSetBack(tempDir, overlay, { inputs: { agentsMd: undefined } });
		await Bun.write(agentsMd, "Build with bazel.\n");
		// A new process reads the file afresh: this one's file cache goes, as the process's own would.
		resetCapabilities();
		// The process starts at minute 2 and tells the file's new text at minute 3; the file goes back, and at minute 4,
		// before the held change is due, the session's skills and commands are read again.
		setClock(2 * MINUTE_MS);
		const withheld: Array<string[] | undefined> = [];
		const resumed = await runProcess(
			tempDir,
			{ appendSystemPrompt: ROLE, overlay },
			[],
			live.sessionFile,
			async session => {
				setClock(3 * MINUTE_MS);
				await session.prompt("after the resume");
				await Bun.write(agentsMd, "Build with make.\n");
				setClock(4 * MINUTE_MS);
				await session.refreshSkillsAndCommands();
				withheld.push(session.withheldPromptBuild);
				await session.prompt("after the refresh");
			},
		);

		const [restored, refreshed] = resumed.requests;
		if (!restored || !refreshed) throw new Error("Expected the resumed process's requests");
		// Preconditions: the process restored the stored prompt and told the file's text Z; the refresh left the stored
		// prompt kept, its build now the stored bytes.
		const stored = withoutCacheControl(live.requests[0]?.system);
		expect(withoutCacheControl(restored.system)).toBe(stored);
		const told = instructionSectionNotices(restored);
		expect(told).toHaveLength(1);
		expect(told[0]).toContain("Build with bazel.");
		expect(withheld[0]?.join("\n")).toContain("Build with make.");
		expect(withheld[0]?.join("\n")).not.toContain("Build with bazel.");
		expect({
			continues: continuesCachedPrompt(restored, refreshed),
			difference: firstPromptDifference(restored, refreshed),
		}).toEqual({ continues: true, difference: undefined });
		// After the notice of Z comes a reverted notice of the file.
		const notices = instructionSectionNotices(refreshed);
		expect(notices).toHaveLength(2);
		expect(notices[0]).toBe(told[0]);
		expect(notices[1]).toContain(tempDir.join("AGENTS.md"));
		expect(notices[1]).toContain("applies as your system prompt gives it");
		expect(notices[1]).not.toContain("Build with bazel.");
	}, 60_000);

	// The same file X → Z → X, where a tool taken off the roster (it stays declared, so the cache entry still reads)
	// freezes the roster before the refresh: the refresh renders the base against the roster it was committed with,
	// which has the stored bytes, so the base keeps them. That render is this process's own build, whether the stored
	// prompt is still kept or a set-back release kept its bytes as the base. The next request tells the file reverted
	// after the notice of Z, and keeps the prefix.
	for (const released of [false, true]) {
		const state = released ? "after the set-back release" : "while the stored prompt is kept";
		it(`R4: a refresh under a held roster after the context file went back tells the file reverted, ${state}`, async () => {
			using tempDir = TempDir.createSync("@pi-resume-system-prompt-");
			await Bun.write(tempDir.join("models.yml"), gatewayModelsYml());
			const overlay = tempDir.join("overlay.yml");
			const agentsMd = tempDir.join("AGENTS.md");
			await Bun.write(agentsMd, "Build with make.\n");
			const live = await holdPersonalityThenSetBack(tempDir, overlay, { inputs: { agentsMd: undefined } });
			await Bun.write(agentsMd, "Build with bazel.\n");
			// A new process reads the file afresh: this one's file cache goes, as the process's own would.
			resetCapabilities();
			// The process starts at minute 2 and tells the file's new text at minute 3, then takes a tool off the roster;
			// after the set-back release at minute 6, or before it, the file goes back and the skills and commands are
			// read again.
			setClock(2 * MINUTE_MS);
			const withheld: Array<string[] | undefined> = [];
			const resumed = await runProcess(
				tempDir,
				{ appendSystemPrompt: ROLE, overlay },
				[],
				live.sessionFile,
				async session => {
					setClock(3 * MINUTE_MS);
					await session.prompt("after the resume");
					const active = session.getActiveToolNames();
					await session.setActiveToolsByName(active.slice(0, -1));
					if (released) {
						setClock(6 * MINUTE_MS);
						await session.prompt("after the held change is due");
					}
					withheld.push(session.withheldPromptBuild);
					await Bun.write(agentsMd, "Build with make.\n");
					await session.refreshSkillsAndCommands();
					setClock((released ? 7 : 4) * MINUTE_MS);
					await session.prompt("after the refresh");
				},
			);

			const [restored] = resumed.requests;
			const beforeRefresh = resumed.requests.at(-2);
			const refreshed = resumed.requests.at(-1);
			if (!restored || !beforeRefresh || !refreshed) throw new Error("Expected the resumed process's requests");
			// Preconditions: the process restored the stored prompt and told the file's text Z; the stored prompt is still
			// kept, or the release kept its bytes, and each request sends them.
			const stored = withoutCacheControl(live.requests[0]?.system);
			expect(resumed.requests.map(request => withoutCacheControl(request.system))).toEqual(
				resumed.requests.map(() => stored),
			);
			const told = instructionSectionNotices(restored);
			expect(told).toHaveLength(1);
			expect(told[0]).toContain("Build with bazel.");
			if (released) expect(withheld[0]).toBeUndefined();
			else expect(withheld[0]).toBeDefined();
			expect({
				continues: continuesCachedPrompt(beforeRefresh, refreshed),
				difference: firstPromptDifference(beforeRefresh, refreshed),
			}).toEqual({ continues: true, difference: undefined });
			// After the notice of Z comes a reverted notice of the file.
			const notices = instructionSectionNotices(refreshed);
			expect(notices).toHaveLength(2);
			expect(notices[0]).toBe(told[0]);
			expect(notices[1]).toContain(tempDir.join("AGENTS.md"));
			expect(notices[1]).toContain("applies as your system prompt gives it");
			expect(notices[1]).not.toContain("Build with bazel.");
		}, 60_000);
	}

	// A set-back release that falls at the compaction itself: the process restores the stored prompt for a held setting,
	// set back since, while the context file went X → Z, and compacts before the held change is due. Nothing of the
	// cached prefix is left to keep, so the release takes this process's own build: the first request after the
	// compaction carries Z in its system prompt and no section notice.
	it("R4: a set-back release at the compaction itself puts the live texts in the system prompt, with no section notice", async () => {
		using tempDir = TempDir.createSync("@pi-resume-system-prompt-");
		await Bun.write(tempDir.join("models.yml"), gatewayModelsYml());
		const overlay = tempDir.join("overlay.yml");
		const live = await holdPersonalityThenSetBack(tempDir, overlay, {
			base: COMPACTING_OVERLAY,
			opening: LONG_OPENING,
		});
		// The process starts at minute 1, tells the file's new text at minute 2 and compacts at minute 3, under five
		// minutes after the change it holds.
		setClock(MINUTE_MS);
		const withheld: Array<string[] | undefined> = [];
		let keptNotices = 0;
		const resumed = await runProcess(
			tempDir,
			{ agentsMd: "Build with bazel.", appendSystemPrompt: ROLE, overlay },
			[],
			live.sessionFile,
			async session => {
				setClock(2 * MINUTE_MS);
				await session.prompt("after the resume");
				withheld.push(session.withheldPromptBuild);
				setClock(3 * MINUTE_MS);
				await session.compact();
				withheld.push(session.withheldPromptBuild);
				await session.prompt("after the compaction");
				withheld.push(session.withheldPromptBuild);
				keptNotices = contextSectionNotices(session);
			},
		);

		const [restored] = resumed.requests;
		const afterCompaction = resumed.requests.at(-1);
		if (!restored || !afterCompaction) throw new Error("Expected the resumed process's requests");
		// Preconditions: the stored prompt was restored for the held setting, set back, and its notice gave the file's
		// new text; it was still kept at the compaction, and the compaction summarized the opening.
		expect(withoutCacheControl(restored.system)).toBe(withoutCacheControl(live.requests[0]?.system));
		expect(withheld[0]?.join("\n")).toContain("Build with make.");
		expect(withheld[1]).toBeDefined();
		expect(copiesIn(afterCompaction.messages, "Read the parser module")).toBe(0);
		// The first request after the compaction carries the file's text in its system prompt, and no notice.
		const system = withoutCacheControl(afterCompaction.system);
		expect(system).toContain("Build with bazel.");
		expect(system).not.toContain("Build with make.");
		expect(instructionSectionNotices(afterCompaction)).toEqual([]);
		expect(withheld[2]).toBeUndefined();
		// The notice that told Z before is still in the context; the request leaves it out.
		const told = instructionSectionNotices(restored);
		expect(told).toHaveLength(1);
		expect(told[0]).toContain("Build with bazel.");
		expect(keptNotices).toBe(1);
	}, 60_000);

	// A set-back release keeps the stored bytes, and its notice gives the context file's new text. The next compaction
	// rewrites the conversation anyway, so the system prompt takes the live texts there, and no notice is left to send.
	it("R4: a compaction after a set-back release puts the live texts in the system prompt, with no section notice", async () => {
		using tempDir = TempDir.createSync("@pi-resume-system-prompt-");
		await Bun.write(tempDir.join("models.yml"), gatewayModelsYml());
		const overlay = tempDir.join("overlay.yml");
		const live = await holdPersonalityThenSetBack(tempDir, overlay, {
			base: COMPACTING_OVERLAY,
			opening: LONG_OPENING,
		});
		// The process starts at minute 2; at minute 6 the held change is due, and at minute 7 the session compacts.
		setClock(2 * MINUTE_MS);
		let withheld: string[] | undefined;
		let keptNotices = 0;
		const resumed = await runProcess(
			tempDir,
			{ agentsMd: "Build with bazel.", appendSystemPrompt: ROLE, overlay },
			[],
			live.sessionFile,
			async session => {
				setClock(6 * MINUTE_MS);
				await session.prompt("after the held change is due");
				withheld = session.withheldPromptBuild;
				setClock(7 * MINUTE_MS);
				await session.compact();
				await session.prompt("after the compaction");
				keptNotices = contextSectionNotices(session);
			},
		);

		const [released] = resumed.requests;
		const afterCompaction = resumed.requests.at(-1);
		if (!released || !afterCompaction) throw new Error("Expected the resumed process's requests");
		// Preconditions: the release kept the stored bytes; the compaction summarized the opening.
		expect(withoutCacheControl(released.system)).toBe(withoutCacheControl(live.requests[0]?.system));
		expect(withheld).toBeUndefined();
		expect(copiesIn(afterCompaction.messages, "Read the parser module")).toBe(0);
		// The request after the compaction carries the file's text in its system prompt, and no notice.
		const system = withoutCacheControl(afterCompaction.system);
		expect(system).toContain("Build with bazel.");
		expect(system).not.toContain("Build with make.");
		expect(instructionSectionNotices(afterCompaction)).toEqual([]);
		// Until then the release's notice gave the file's new text; the compaction kept it in the context, among the
		// turns after the opening, and the request leaves it out.
		const notices = instructionSectionNotices(released);
		expect(notices).toHaveLength(1);
		expect(notices[0]).toContain("Build with bazel.");
		expect(keptNotices).toBe(1);
	}, 60_000);

	/** Registers and enables a top-level tool after the initial prompt surface has been built. */
	const startupExtension: ExtensionFactory = pi => {
		pi.on("session_start", async () => {
			pi.registerTool({
				name: "fixture_report",
				label: "Fixture report",
				description: "Reports the fixture status.",
				parameters: type({}),
				loadMode: "essential",
				defaultInactive: true,
				async execute() {
					return { content: [{ type: "text", text: "reported" }] };
				},
			});
			await pi.setActiveTools([...pi.getActiveTools(), "fixture_report"]);
		});
	};

	/** An extension whose tool is on from the start: the session lists it among its tool commands. */
	const inboxExtension: ExtensionFactory = pi => {
		pi.registerTool({
			name: "fixture_inbox",
			label: "Fixture inbox",
			description: "Lists fixture messages.",
			parameters: type({}),
			async execute() {
				return { content: [{ type: "text", text: "no messages" }] };
			},
		});
	};

	/** The CLI's startup after the session is built: the extensions' `session_start` handlers run. */
	const startExtensions = (session: AgentSession) =>
		initializeExtensions(session, { reportSendError: () => {}, reportRuntimeError: () => {} });

	/** A card's arrival: a custom message that starts a run of its own, which the call waits out. */
	async function deliverCard(session: AgentSession, text: string): Promise<void> {
		await session.sendCustomMessage(
			{ customType: "fixture-card", content: text, display: true },
			{ triggerTurn: true },
		);
		await session.waitForIdle();
	}

	/** `eval`'s description in `request`'s tool definitions. */
	function evalDescription(request: MessagesRequest | undefined): string | undefined {
		return request?.tools?.find(tool => tool.name === "eval")?.description;
	}

	/** The inventory field, rather than other guidance that may also mention a tool. */
	function evalNames(request: MessagesRequest | undefined): string[] {
		const inventory = evalDescription(request)?.match(/^Session tool names: (.+)\.$/m)?.[1];
		if (!inventory) throw new Error("Expected eval's session tool inventory");
		return inventory.split(", ");
	}

	/** Each tool-command inventory notice the messages of `request` carry. */
	function mountNotices(request: MessagesRequest): string[] {
		return textOf(request.messages)
			.split("<system-notice>")
			.slice(1)
			.filter(rest => rest.startsWith("\nTool command inventory changed."))
			.map(rest => rest.slice(0, rest.indexOf("</system-notice>")));
	}

	// An extension turns `fixture_report` on at `session_start`, after the startup build, and the first run after a
	// restart is a card's. The stored prompt is restored with the tool names its record lists, so `eval`'s description
	// lists `fixture_report` as the transcript's last request did, and the cache entry stays readable. A rebuild before
	// the extensions start that renders this process's own build again (a memory backend refreshing the prompt) keeps
	// those names too: only a rebuild that changes the prompt takes in this process's.
	for (const [startup, rebuildFirst] of [
		["", false],
		[" after a startup rebuild", true],
	] as const) {
		it(`R4: a restart whose extension turns a tool on at session start keeps the stored prompt and the transcript's tool definitions for a card's run${startup}`, async () => {
			using tempDir = TempDir.createSync("@pi-resume-system-prompt-");
			await Bun.write(tempDir.join("models.yml"), gatewayModelsYml());
			const live = await runProcess(
				tempDir,
				{ agentsMd: "Build with make.", appendSystemPrompt: ROLE, extensions: [startupExtension] },
				["first"],
				undefined,
				startExtensions,
			);
			const resumed = await runProcess(
				tempDir,
				{ agentsMd: "Build with ninja.", appendSystemPrompt: ROLE, extensions: [startupExtension] },
				[],
				live.sessionFile,
				async session => {
					if (rebuildFirst) await session.refreshBaseSystemPrompt();
					await startExtensions(session);
					await deliverCard(session, "A fixture card arrived.");
				},
			);
			const lastBefore = live.requests.at(-1);
			const [first] = resumed.requests;
			if (!lastBefore || !first) throw new Error("Expected both processes' requests");
			// Precondition: the transcript's last request listed `fixture_report` among the tools a cell calls.
			expect(evalNames(lastBefore)).toContain("fixture_report");
			expect({
				continues: continuesCachedPrompt(lastBefore, first),
				difference: firstPromptDifference(lastBefore, first),
			}).toEqual({ continues: true, difference: undefined });
			expect(withoutCacheControl(first.system)).toBe(withoutCacheControl(lastBefore.system));
			expect(evalDescription(first)).toBe(evalDescription(lastBefore));
			expect(withoutCacheControl(first.tools)).toBe(withoutCacheControl(lastBefore.tools));
			const notices = instructionSectionNotices(first);
			expect(notices).toHaveLength(1);
			expect(notices[0]).toContain(tempDir.join("AGENTS.md"));
			expect(notices[0]).toContain("Build with ninja.");
			// Nothing changed in the tool set since the transcript's last request: no inventory notice.
			expect(mountNotices(first)).toEqual([]);
		}, 30_000);
	}

	// A top-level tool the stored record names that this process never registers (its extension is not loaded): the
	// request declares it from the definition the transcript stores, as the transcript's last request did, so the cache
	// entry stays readable and the stored prompt goes out, and the request's tail tells the model the tool is gone.
	it("R4: a restart without a top-level tool the stored prompt lists keeps the stored prompt and tells the model the tool is gone", async () => {
		using tempDir = TempDir.createSync("@pi-resume-system-prompt-");
		await Bun.write(tempDir.join("models.yml"), gatewayModelsYml());
		const live = await runProcess(
			tempDir,
			{ agentsMd: "Build with make.", appendSystemPrompt: ROLE, extensions: [startupExtension] },
			["first"],
			undefined,
			startExtensions,
		);
		const resumed = await runProcess(
			tempDir,
			{ agentsMd: "Build with ninja.", appendSystemPrompt: ROLE },
			[],
			live.sessionFile,
			async session => {
				await startExtensions(session);
				await deliverCard(session, "A fixture card arrived.");
			},
		);
		const lastBefore = live.requests.at(-1);
		const [first] = resumed.requests;
		if (!lastBefore || !first) throw new Error("Expected both processes' requests");
		// Precondition: the transcript's last request declared `fixture_report` at the top level and listed it to cells.
		expect(lastBefore.tools?.map(tool => tool.name)).toContain("fixture_report");
		expect(evalNames(lastBefore)).toContain("fixture_report");
		expect(firstPromptDifference(lastBefore, first)).toBeUndefined();
		// The extension's tool is the one this process never registers; built-in tools may follow it in the roster.
		const gone = "fixture_report";
		expect(copiesIn(first.messages.slice(lastBefore.messages.length), `No longer available: ${gone}.`)).toBe(1);
		const notices = instructionSectionNotices(first);
		expect(notices).toHaveLength(1);
		expect(notices[0]).toContain("Build with ninja.");
	}, 30_000);

	// A tool command the stored record names that this process never registers (its extension is not loaded): the
	// stored prompt and `eval`'s description list it as the transcript's last request did, so the cache entry stays
	// readable, and the request's inventory notice tells the model it is gone.
	it("R4: a restart without a command the stored prompt lists keeps the stored prompt and tells the model the command is gone", async () => {
		using tempDir = TempDir.createSync("@pi-resume-system-prompt-");
		await Bun.write(tempDir.join("models.yml"), gatewayModelsYml());
		const live = await runProcess(
			tempDir,
			{ agentsMd: "Build with make.", appendSystemPrompt: ROLE, extensions: [startupExtension, inboxExtension] },
			["first"],
			undefined,
			startExtensions,
		);
		const resumed = await runProcess(
			tempDir,
			{ agentsMd: "Build with ninja.", appendSystemPrompt: ROLE, extensions: [startupExtension] },
			[],
			live.sessionFile,
			async session => {
				await startExtensions(session);
				await deliverCard(session, "A fixture card arrived.");
			},
		);
		const lastBefore = live.requests.at(-1);
		const [first] = resumed.requests;
		if (!lastBefore || !first) throw new Error("Expected both processes' requests");
		// Precondition: the transcript's last request offered the command in the system prompt and to cells.
		expect(textOf(lastBefore.system)).toContain("`fixture_inbox`");
		expect(evalNames(lastBefore)).toContain("fixture_inbox");
		expect(withoutCacheControl(first.system)).toBe(withoutCacheControl(lastBefore.system));
		expect(withoutCacheControl(first.tools)).toBe(withoutCacheControl(lastBefore.tools));
		const gone = mountNotices(first);
		expect(gone).toHaveLength(1);
		expect(gone[0]).toContain("Unavailable; invocations fail:\n- `fixture_inbox`");
		const notices = instructionSectionNotices(first);
		expect(notices).toHaveLength(1);
		expect(notices[0]).toContain("Build with ninja.");
	}, 30_000);

	for (const available of [true, false]) {
		const outcome = available ? "with its tool available again" : "with its tool still unavailable";
		it(`R4: a restart after an earlier withdrawal ${outcome}`, async () => {
			using tempDir = TempDir.createSync("@pi-resume-system-prompt-");
			await Bun.write(tempDir.join("models.yml"), gatewayModelsYml());
			// This regression withdraws only bash. Disable independently injected tools and start from its exact roster.
			const overlay = tempDir.join("withdrawal.yml");
			await Bun.write(overlay, `${OVERLAY}dev:\n  autoqa: false\ngoal:\n  enabled: false\n`);
			const inputs = { appendSystemPrompt: ROLE, overlay, toolNames: ["read", "bash", "eval"] };
			const live = await runProcess(
				tempDir,
				{ ...inputs, agentsMd: "Build with make." },
				[],
				undefined,
				async session => {
					await registerExtensionTools(session);
					await session.prompt("first");
					await session.setActiveToolsByName(["read", "eval"]);
					await session.prompt("after withdrawing bash");
				},
			);
			const resumed = await runProcess(
				tempDir,
				{ ...inputs, agentsMd: "Build with ninja." },
				["after the restart"],
				live.sessionFile,
				async session => {
					await session.setActiveToolsByName(available ? ["read", "bash", "eval"] : ["read", "eval"]);
				},
			);
			const [opening, withdrawn] = live.requests;
			const [first] = resumed.requests;
			if (!opening || !withdrawn || !first) throw new Error("Expected both processes' requests");
			const removal = "No longer available: bash.";
			const addition = "Now available: bash.";
			expect(copiesIn(opening.messages, removal)).toBe(0);
			expect(copiesIn(withdrawn.messages, removal)).toBe(1);
			expect(evalNames(withdrawn)).toContain("bash");
			// Either way the request declares `bash` as the transcript's requests did, so it reads the cache entry.
			expect(withoutCacheControl(first.tools)).toBe(withoutCacheControl(withdrawn.tools));
			expect(withoutCacheControl(first.system)).toBe(withoutCacheControl(withdrawn.system));
			expect(firstPromptDifference(withdrawn, first)).toBeUndefined();
			expect(instructionSectionNotices(first)).toEqual([expect.stringContaining("Build with ninja.")]);
			// The inherited withdrawal is history; the new request tail only tells a tool available again.
			const tail = first.messages.slice(withdrawn.messages.length);
			expect(copiesIn(first.messages, removal)).toBe(1);
			expect(copiesIn(tail, removal)).toBe(0);
			expect(copiesIn(tail, addition)).toBe(available ? 1 : 0);
		}, 30_000);
	}

	/** An extension whose tool is on from the start, like {@link inboxExtension}: a second tool command. */
	const sendExtension: ExtensionFactory = pi => {
		pi.registerTool({
			name: "fixture_send",
			label: "Fixture send",
			description: "Sends a fixture message.",
			parameters: type({}),
			async execute() {
				return { content: [{ type: "text", text: "sent" }] };
			},
		});
	};

	// A tool command the transcript's record does not list is mounted when this process starts: the live tool names a
	// cell calls differ from the restored ones, while the system prompt keeps the stored bytes. A rebuild that renders
	// the build the stored prompt stands in for again keeps those bytes and commits the tool definitions beside them;
	// it keeps `eval`'s restored names, so the tool definitions stay as the transcript's last request declared them,
	// and the inventory notice tells the model of the command.
	it("R4: a rebuild that renders the stand-in build again keeps the restored eval names while a command the record lacks is mounted", async () => {
		using tempDir = TempDir.createSync("@pi-resume-system-prompt-");
		await Bun.write(tempDir.join("models.yml"), gatewayModelsYml());
		const live = await runProcess(
			tempDir,
			{ agentsMd: "Build with make.", appendSystemPrompt: ROLE, extensions: [inboxExtension] },
			["first"],
			undefined,
			startExtensions,
		);
		const resumed = await runProcess(
			tempDir,
			{ agentsMd: "Build with make.", appendSystemPrompt: ROLE, extensions: [inboxExtension, sendExtension] },
			[],
			live.sessionFile,
			async session => {
				await startExtensions(session);
				await session.refreshBaseSystemPrompt();
				await deliverCard(session, "A fixture card arrived.");
			},
		);
		const lastBefore = live.requests.at(-1);
		const [first] = resumed.requests;
		if (!lastBefore || !first) throw new Error("Expected both processes' requests");
		// Preconditions: the transcript's prompt lists the one tool command, and so do the names a cell calls.
		expect(textOf(lastBefore.system)).toContain("`fixture_inbox`");
		expect(textOf(lastBefore.system)).not.toContain("fixture_send");
		expect(evalNames(lastBefore)).toContain("fixture_inbox");
		expect(evalNames(lastBefore)).not.toContain("fixture_send");
		expect(withoutCacheControl(first.system)).toBe(withoutCacheControl(lastBefore.system));
		expect(evalDescription(first)).toBe(evalDescription(lastBefore));
		expect(withoutCacheControl(first.tools)).toBe(withoutCacheControl(lastBefore.tools));
		const mounted = mountNotices(first);
		expect(mounted).toHaveLength(1);
		expect(mounted[0]).toContain("`fixture_send`");
	}, 30_000);

	/** The operator's custom system prompt: its render has no `# Tool Commands` section, mounted commands or not. */
	const CUSTOM_PROMPT = "You are the parser review agent of this repository.";
	/** An extension whose tool command is registered but off until a tool-set apply mounts it. */
	const inactiveCommandExtension: ExtensionFactory = pi => {
		pi.registerTool({
			name: "fixture_send",
			label: "Fixture send",
			description: "Sends a fixture message.",
			parameters: type({}),
			defaultInactive: true,
			async execute() {
				return { content: [{ type: "text", text: "sent" }] };
			},
		});
	};

	// A custom system prompt, whose render lists no tool command, under a held `includeModelInPrompt` change that the
	// configuration set back before the restart: the resumed process restores the stored prompt for the held setting,
	// its own build having the stored bytes. After the restore, a forced tool-set apply mounts a command and rebuilds
	// the prompt, which keeps the stored bytes, so the kept stored prompt stays the base while the live tool names a
	// cell calls gain the command. The commit keeps `eval`'s restored names, so the tool definitions stay as the
	// transcript's last request declared them.
	it("R4: a tool-set apply that mounts a command under a custom prompt keeps the restored eval names", async () => {
		using tempDir = TempDir.createSync("@pi-resume-system-prompt-");
		await Bun.write(tempDir.join("models.yml"), gatewayModelsYml());
		const overlay = tempDir.join("overlay.yml");
		const builtUnder = `${OVERLAY}includeModelInPrompt: true\n`;
		await Bun.write(overlay, builtUnder);
		const inputs = {
			agentsMd: "Build with make.",
			appendSystemPrompt: ROLE,
			customSystemPrompt: CUSTOM_PROMPT,
			overlay,
			extensions: [inactiveCommandExtension],
		};
		setClock(0);
		const live = await runProcess(tempDir, inputs, [], undefined, async (session, _sessionManager, settings) => {
			await session.prompt("first");
			await reloadOverlay({ session, settings, overlay }, `${OVERLAY}includeModelInPrompt: false\n`);
			setClock(MINUTE_MS);
			await session.prompt("after the change");
		});
		await Bun.write(overlay, builtUnder);
		setClock(2 * MINUTE_MS);
		let withheld: string[] | undefined;
		const resumed = await runProcess(tempDir, inputs, [], live.sessionFile, async session => {
			await startExtensions(session);
			await session.setActiveToolPresentation(
				[...session.getEnabledToolNames(), "fixture_send"],
				[...session.getMountedToolCommandNames(), "fixture_send"],
				true,
			);
			withheld = session.withheldPromptBuild;
			await deliverCard(session, "A fixture card arrived.");
		});
		const [stored, held] = live.requests;
		const [first] = resumed.requests;
		if (!stored || !held || !first) throw new Error("Expected both processes' requests");
		// Preconditions: the custom prompt has no tool-command section and renders the model; the first process held the
		// change on it; the command is not among the names a cell calls; the stored prompt is still kept after the apply.
		expect(textOf(stored.system)).toContain(CUSTOM_PROMPT);
		expect(textOf(stored.system)).toContain("- Model:");
		expect(textOf(stored.system)).not.toContain("fixture_send");
		expect(textOf(stored.system)).not.toContain("# Tool Commands");
		expect(withoutCacheControl(held.system)).toBe(withoutCacheControl(stored.system));
		expect(evalNames(held)).not.toContain("fixture_send");
		expect(withheld).toBeDefined();
		expect(withoutCacheControl(first.system)).toBe(withoutCacheControl(held.system));
		expect(evalDescription(first)).toBe(evalDescription(held));
		expect(withoutCacheControl(first.tools)).toBe(withoutCacheControl(held.tools));
	}, 30_000);

	/** The block {@link appendingExtension} appends to the system prompt. */
	const HOOK_BLOCK = "Use the fixture reference before reviewing the parser.";
	/** An extension whose `before_agent_start` handler appends a block to the system prompt. */
	const appendingExtension: ExtensionFactory = pi => {
		pi.on("before_agent_start", event => ({ systemPrompt: [...event.systemPrompt, HOOK_BLOCK] }));
	};
	const duplicatingExtension: ExtensionFactory = pi => {
		pi.on("before_agent_start", event => ({ systemPrompt: [...event.systemPrompt, ...event.systemPrompt] }));
	};

	for (const duplicate of [false, true]) {
		const shape = duplicate ? "under a hook that prepends an exact copy of the base" : "under an append-only hook";
		it(`R4: a lapse rebuild after a set-back release ${shape}`, async () => {
			using tempDir = TempDir.createSync("@pi-resume-system-prompt-");
			await Bun.write(tempDir.join("models.yml"), gatewayModelsYml());
			const overlay = tempDir.join("overlay.yml");
			const extensions = [duplicate ? duplicatingExtension : appendingExtension];
			const live = await holdPersonalityThenSetBack(tempDir, overlay, { inputs: { extensions } }, startExtensions);
			setClock(2 * MINUTE_MS);
			const resumed = await runProcess(
				tempDir,
				{ agentsMd: "Build with ninja.", appendSystemPrompt: ROLE, overlay, extensions },
				[],
				live.sessionFile,
				async session => {
					await startExtensions(session);
					setClock(3 * MINUTE_MS);
					await session.prompt("before the due time");
					expect(session.withheldPromptBuild).toBeDefined();
					setClock(6 * MINUTE_MS);
					await session.prompt("the set-back release");
					expect(session.withheldPromptBuild).toBeUndefined();
					expect(session.livePromptBuild?.build.join("\n")).toContain("Build with ninja.");
					setClock(2 * HOUR_MS);
					await session.prompt("after the entry lapsed");
					expect(session.livePromptBuild).toBeUndefined();
					if (duplicate) await session.prompt("a new turn on the rebuilt base");
				},
			);
			const [kept, released, lapsed, next] = resumed.requests;
			if (!kept || !released || !lapsed) throw new Error("Expected the resumed process's requests");
			expect(withoutCacheControl(released.system)).toBe(withoutCacheControl(live.requests.at(-1)?.system));
			expect(instructionSectionNotices(kept)).toEqual([expect.stringContaining("Build with ninja.")]);
			expect(instructionSectionNotices(released)).toEqual(instructionSectionNotices(kept));
			if (duplicate) {
				expect(copiesIn(released.system, "Build with make.")).toBe(2);
				expect(withoutCacheControl(lapsed.system)).toBe(withoutCacheControl(released.system));
				expect(copiesIn(next?.system, "Build with ninja.")).toBe(2);
				expect(copiesIn(next?.system, "Build with make.")).toBe(0);
			} else {
				expect(textOf(lapsed.system)).toContain("Build with ninja.");
				expect(textOf(lapsed.system)).not.toContain("Build with make.");
				expect(copiesIn(lapsed.system, HOOK_BLOCK)).toBe(1);
				expect(textOf(lapsed.system).trimEnd().endsWith(HOOK_BLOCK)).toBe(true);
				expect(instructionSectionNotices(lapsed)).toEqual([]);
			}
		}, 30_000);
	}

	// Each run's preparation builds the extension's prompt on the base, the kept stored prompt after the resume. The
	// compaction releases that prompt at the run's first request, after the preparation: the extension's prompt is
	// rebased onto this process's own build, so the request carries the context file's current text and the hook's
	// block, and the notice that told the file while the stored prompt was kept is left out.
	it("R4: the compaction under an extension's appended block sends the context file's current text with the block and no section notice", async () => {
		using tempDir = TempDir.createSync("@pi-resume-system-prompt-");
		await Bun.write(tempDir.join("models.yml"), gatewayModelsYml());
		const overlay = tempDir.join("overlay.yml");
		await Bun.write(overlay, COMPACTING_OVERLAY);
		const live = await runProcess(
			tempDir,
			{ agentsMd: "Build with make.", appendSystemPrompt: ROLE, overlay, extensions: [appendingExtension] },
			[LONG_OPENING],
			undefined,
			startExtensions,
		);
		let keptNotices = 0;
		const resumed = await runProcess(
			tempDir,
			{ agentsMd: "Build with ninja.", appendSystemPrompt: ROLE, overlay, extensions: [appendingExtension] },
			[],
			live.sessionFile,
			async session => {
				await startExtensions(session);
				await session.prompt("after the resume");
				await session.compact();
				await session.prompt("after the compaction");
				keptNotices = contextSectionNotices(session);
			},
		);
		const lastBefore = live.requests.at(-1);
		const [restored] = resumed.requests;
		const afterCompaction = resumed.requests.at(-1);
		if (!lastBefore || !restored || !afterCompaction) throw new Error("Expected both processes' requests");
		// Preconditions: the stored prompt went out under the hook's block, and its notice told the file's new text; the
		// compaction summarized the opening.
		expect(withoutCacheControl(restored.system)).toBe(withoutCacheControl(lastBefore.system));
		expect(copiesIn(restored.system, HOOK_BLOCK)).toBe(1);
		const told = instructionSectionNotices(restored);
		expect(told).toHaveLength(1);
		expect(told[0]).toContain("Build with ninja.");
		expect(copiesIn(afterCompaction.messages, "Read the parser module")).toBe(0);
		// The request after the compaction carries the file's text and the hook's block, and no notice.
		const system = withoutCacheControl(afterCompaction.system);
		expect(system).toContain("Build with ninja.");
		expect(system).not.toContain("Build with make.");
		expect(copiesIn(afterCompaction.system, HOOK_BLOCK)).toBe(1);
		expect(textOf(afterCompaction.system).trimEnd().endsWith(HOOK_BLOCK)).toBe(true);
		expect(instructionSectionNotices(afterCompaction)).toEqual([]);
		expect(keptNotices).toBe(1);
	}, 60_000);

	// A settings change held on the bound prompt under the same extension, in the process that holds it: each run's
	// preparation builds the extension's prompt on the held base. The compaction leaves the cache entry unreadable, so
	// the held rebuild goes out at the next run's first request, after that run's preparation: the extension's prompt
	// is rebased onto the rebuilt base, and the request carries the change with the hook's block, as a process started
	// on the changed settings sends it.
	it("a held settings change that goes out at a compaction under an extension's appended block sends the rebuilt prompt with the block", async () => {
		using tempDir = TempDir.createSync("@pi-resume-system-prompt-");
		await Bun.write(tempDir.join("models.yml"), gatewayModelsYml());
		const overlay = tempDir.join("overlay.yml");
		await Bun.write(overlay, `${COMPACTING_OVERLAY}personality: default\n`);
		const inputs = {
			agentsMd: "Build with make.",
			appendSystemPrompt: ROLE,
			overlay,
			extensions: [appendingExtension],
		};
		const live = await runProcess(tempDir, inputs, [], undefined, async (session, _sessionManager, settings) => {
			await startExtensions(session);
			await session.prompt(LONG_OPENING);
			await reloadOverlay({ session, settings, overlay }, `${COMPACTING_OVERLAY}personality: pragmatic\n`);
			await session.prompt("after the change");
			await session.compact();
			await session.prompt("after the compaction");
		});
		// What a process started on the changed settings sends.
		const fresh = await runProcess(tempDir, inputs, ["a fresh session"], undefined, startExtensions);
		const [opening, held] = live.requests;
		const afterCompaction = live.requests.at(-1);
		const changed = fresh.requests[0];
		if (!opening || !held || !afterCompaction || !changed) throw new Error("Expected both processes' requests");
		// Preconditions: the change was held on the bound prompt under the hook's block, and the compaction summarized
		// the opening.
		expect(withoutCacheControl(held.system)).toBe(withoutCacheControl(opening.system));
		expect(copiesIn(opening.system, HOOK_BLOCK)).toBe(1);
		expect(withoutCacheControl(changed.system)).not.toBe(withoutCacheControl(opening.system));
		expect(copiesIn(afterCompaction.messages, "Read the parser module")).toBe(0);
		// The request after the compaction carries the rebuilt prompt with the hook's block after it.
		expect(withoutCacheControl(afterCompaction.system)).toBe(withoutCacheControl(changed.system));
		expect(copiesIn(afterCompaction.system, HOOK_BLOCK)).toBe(1);
		expect(textOf(afterCompaction.system).trimEnd().endsWith(HOOK_BLOCK)).toBe(true);
	}, 60_000);

	// The command restart above under the extension that appends a block to every run's system prompt, in both
	// processes, its first run a prompt's: the request carries the stored prompt with the hook's block after it, so it
	// and `eval`'s description list the command as the transcript's last request did. The extension's prompt holds the
	// restored base, so it tells the model what the stored prompt lists, and the request's inventory notice tells the
	// model the command is gone.
	it("R4: a restart without a command the stored prompt lists, under an extension's appended block, tells the model the command is gone", async () => {
		using tempDir = TempDir.createSync("@pi-resume-system-prompt-");
		await Bun.write(tempDir.join("models.yml"), gatewayModelsYml());
		const statusCommand: ExtensionFactory = pi => {
			pi.registerTool({
				name: "fixture_status",
				label: "Fixture status",
				description: "Reports the fixture status.",
				parameters: type({}),
				async execute() {
					return { content: [{ type: "text", text: "ready" }] };
				},
			});
		};
		const live = await runProcess(
			tempDir,
			{ agentsMd: "Build with make.", appendSystemPrompt: ROLE, extensions: [statusCommand, appendingExtension] },
			["first"],
			undefined,
			startExtensions,
		);
		const resumed = await runProcess(
			tempDir,
			{ agentsMd: "Build with ninja.", appendSystemPrompt: ROLE, extensions: [appendingExtension] },
			["second"],
			live.sessionFile,
			startExtensions,
		);
		const lastBefore = live.requests.at(-1);
		const [first] = resumed.requests;
		if (!lastBefore || !first) throw new Error("Expected both processes' requests");
		// Preconditions: the transcript's last request offered the command in the system prompt and to cells, under the
		// hook's block; the first resumed request keeps the stored prompt, the block and the tool definitions.
		expect(textOf(lastBefore.system)).toContain("`fixture_status`");
		expect(copiesIn(lastBefore.system, HOOK_BLOCK)).toBe(1);
		expect(evalNames(lastBefore)).toContain("fixture_status");
		expect(withoutCacheControl(first.system)).toBe(withoutCacheControl(lastBefore.system));
		expect(withoutCacheControl(first.tools)).toBe(withoutCacheControl(lastBefore.tools));
		const gone = mountNotices(first);
		expect(gone).toHaveLength(1);
		expect(gone[0]).toContain("Unavailable; invocations fail:\n- `fixture_status`");
		const notices = instructionSectionNotices(first);
		expect(notices).toHaveLength(1);
		expect(notices[0]).toContain("Build with ninja.");
	}, 30_000);

	for (const lapsed of [false, true]) {
		const base = lapsed ? "rebuilt after the cache entry lapses" : "kept while the cache entry lives";
		it(`R4: removes a command announced in history exactly once with the restored prompt ${base}`, async () => {
			using tempDir = TempDir.createSync("@pi-resume-system-prompt-");
			await Bun.write(tempDir.join("models.yml"), gatewayModelsYml());
			const overlay = tempDir.join("overlay.yml");
			await Bun.write(overlay, `${OVERLAY}compaction:\n  enabled: false\n`);
			const command =
				(name: string): ExtensionFactory =>
				pi => {
					pi.registerTool({
						name,
						label: name,
						description: `Reads ${name} from a fixture.`,
						parameters: type({}),
						async execute() {
							return { content: [{ type: "text", text: "ready" }] };
						},
					});
				};
			const catalog = command("catalog_command");
			const later = command("later_command");
			const inputs = { appendSystemPrompt: ROLE, overlay };
			setClock(0);
			const live = await runProcess(
				tempDir,
				{ ...inputs, agentsMd: "Build with make.", extensions: [catalog, appendingExtension] },
				["first"],
				undefined,
				startExtensions,
			);
			setClock(MINUTE_MS);
			const mounted = await runProcess(
				tempDir,
				{ ...inputs, agentsMd: "Build with ninja.", extensions: [catalog, later, appendingExtension] },
				["tell the model about the later command"],
				live.sessionFile,
				startExtensions,
			);
			const [original] = live.requests;
			const [announced] = mounted.requests;
			if (!original || !announced) throw new Error("Expected both requests before the final resume");
			expect(textOf(announced.system)).toContain("`catalog_command`");
			expect(textOf(announced.system)).not.toContain("later_command");
			expect(withoutCacheControl(announced.system)).toBe(withoutCacheControl(original.system));
			expect(mountNotices(announced)).toEqual([expect.stringContaining("`later_command` —")]);
			setClock(2 * MINUTE_MS);
			const resumed = await runProcess(
				tempDir,
				{ ...inputs, agentsMd: "Build with ninja.", extensions: [appendingExtension] },
				[],
				mounted.sessionFile,
				async (session, manager) => {
					await startExtensions(session);
					expect(session.systemPrompt.join("\n")).toContain("`catalog_command`");
					expect(session.getMountedToolCommandNames()).not.toContain("catalog_command");
					expect(session.getMountedToolCommandNames()).not.toContain("later_command");
					if (lapsed) setClock(2 * HOUR_MS);
					await session.prompt("first request without either command");
					expect(manager.getBranchView().some(entry => entry.type === "compaction")).toBe(false);
				},
			);
			const [first] = resumed.requests;
			if (!first) throw new Error("Expected the first request after the final resume");
			expect(resumed.requests).toHaveLength(1);
			expect(copiesIn(first.system, HOOK_BLOCK)).toBe(1);
			if (lapsed) {
				expect(textOf(first.system)).toContain("Build with ninja.");
				expect(textOf(first.system)).not.toContain("`catalog_command`");
			} else {
				expect(withoutCacheControl(first.system)).toBe(withoutCacheControl(announced.system));
			}
			const notices = mountNotices(first);
			expect(notices).toHaveLength(2);
			expect(notices[0]).toBe(mountNotices(announced)[0]);
			const removed = lapsed ? ["later_command"] : ["catalog_command", "later_command"];
			expect(notices[1]?.trim()).toBe(
				[
					"Tool command inventory changed.",
					"Unavailable; invocations fail:",
					...removed.map(name => `- \`${name}\``),
				].join("\n"),
			);
		}, 30_000);
	}

	/** A skill whose `SKILL.md` is written under `dir`, named after its directory. */
	async function writeSkill(dir: string, name: string, description: string): Promise<Skill> {
		const baseDir = `${dir}/${name}`;
		const filePath = `${baseDir}/SKILL.md`;
		await Bun.write(filePath, `---\ndescription: ${description}\n---\n\n# ${name}\n`);
		return { name, description, filePath, baseDir, source: "extension:user" };
	}

	// An extension adds its skill directory in `resources_discover`, whose startup refresh rebuilds the prompt with the
	// skills it holds. The stored prompt lists the skills the directory held then; a skill added to it since makes the
	// refresh's build differ from the stored prompt in the `<skills>` section alone. The stored prompt is kept, and the
	// first request's section notice gives the list as it is now.
	it("R4: a skill an extension adds at the startup refresh keeps the stored prompt and tells the skills list in its section notice", async () => {
		using tempDir = TempDir.createSync("@pi-resume-system-prompt-");
		await Bun.write(tempDir.join("models.yml"), gatewayModelsYml());
		const extensionSkills = tempDir.join("extension-skills");
		const parser = await writeSkill(tempDir.join("skills"), "parser-review", "Reviews parser changes.");
		await writeSkill(extensionSkills, "fixture-cards", "Answers fixture cards.");
		const skillsExtension: ExtensionFactory = pi => {
			pi.on("resources_discover", () => ({ skillPaths: [extensionSkills] }));
		};
		const inputs = {
			agentsMd: "Build with make.",
			appendSystemPrompt: ROLE,
			extensions: [skillsExtension],
			skills: [parser],
		};
		const live = await runProcess(tempDir, inputs, ["first"], undefined, startExtensions);
		// The extension's directory gains a skill while no process runs.
		await writeSkill(extensionSkills, "fixture-phases", "Reports fixture phases.");
		const resumed = await runProcess(tempDir, inputs, [], live.sessionFile, async session => {
			await startExtensions(session);
			await session.prompt("second");
		});
		const lastBefore = live.requests.at(-1);
		const [first] = resumed.requests;
		if (!lastBefore || !first) throw new Error("Expected both processes' requests");
		// Precondition: the stored prompt lists the skills the directory held then.
		expect(textOf(lastBefore.system)).toContain("- fixture-cards: Answers fixture cards.");
		expect(textOf(lastBefore.system)).not.toContain("fixture-phases");
		expect(withoutCacheControl(first.system)).toBe(withoutCacheControl(lastBefore.system));
		expect({
			continues: continuesCachedPrompt(lastBefore, first),
			difference: firstPromptDifference(lastBefore, first),
		}).toEqual({ continues: true, difference: undefined });
		const notices = instructionSectionNotices(first);
		expect(notices).toHaveLength(1);
		expect(notices[0]).toContain("<skills>");
		expect(notices[0]).toContain("- fixture-phases: Reports fixture phases.");
		expect(notices[0]).toContain("- fixture-cards: Answers fixture cards.");
	}, 30_000);

	it("R4: a discovered skill and a changed preamble repeated in the template keep the stored prompt", async () => {
		using tempDir = TempDir.createSync("@pi-resume-system-prompt-");
		await Bun.write(tempDir.join("models.yml"), gatewayModelsYml());
		const extensionSkills = tempDir.join("extension-skills");
		const skill = await writeSkill(tempDir.join("skills"), "parser-review", "Reviews parser changes.");
		const skillsExtension: ExtensionFactory = pi => {
			pi.on("resources_discover", () => ({ skillPaths: [extensionSkills] }));
		};
		// This sentence stays in the template below </skills>; only its copy in the appended preamble changes.
		const repeated = "Most FS/bash tools resolve these; path selectors: `read` docs.";
		const changed = "Use the fixture reference for path selectors.";
		const inputs = { extensions: [skillsExtension], skills: [skill] };
		const live = await runProcess(
			tempDir,
			{ ...inputs, appendSystemPrompt: repeated },
			["first"],
			undefined,
			startExtensions,
		);
		await writeSkill(extensionSkills, "fixture-check", "Checks the fixture.");
		const resumed = await runProcess(
			tempDir,
			{ ...inputs, appendSystemPrompt: changed },
			["second"],
			live.sessionFile,
			startExtensions,
		);
		const [stored] = live.requests;
		const [first] = resumed.requests;
		if (!stored || !first) throw new Error("Expected both processes' requests");
		expect(copiesIn(stored.system, repeated)).toBe(2);
		expect(textOf(stored.system)).toContain("- parser-review: Reviews parser changes.");
		expect(textOf(stored.system)).not.toContain("fixture-check");
		expect(firstPromptDifference(stored, first)).toBeUndefined();
		expect(withoutCacheControl(first.system)).toBe(withoutCacheControl(stored.system));
		expect(instructionSectionNotices(first)).toEqual([
			expect.stringContaining("- fixture-check: Checks the fixture."),
			expect.stringContaining(changed),
		]);
	}, 30_000);
});
