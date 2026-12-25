import { afterEach, expect, it, vi } from "bun:test";
import * as path from "node:path";
import type { AssistantMessage, ImageContent, Message, Model } from "@oh-my-pi/pi-ai";
import { createMockModel } from "@oh-my-pi/pi-ai/providers/mock";
import { parseSessionFile } from "@oh-my-pi/omp-stats/parser";
import { loadAdvisorTranscriptCosts } from "@oh-my-pi/pi-coding-agent/advisor/transcript-recorder";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import type {
	ExtensionHandler,
	SessionBeforeBranchEvent,
	SessionBeforeBranchResult,
} from "@oh-my-pi/pi-coding-agent/extensibility/extensions/types";
import { InternalUrlRouter } from "@oh-my-pi/pi-coding-agent/internal-urls";
import { RpcBtwController } from "@oh-my-pi/pi-coding-agent/modes/rpc/rpc-btw";
import { AgentRegistry } from "@oh-my-pi/pi-coding-agent/registry/agent-registry";
import type { AgentSession } from "@oh-my-pi/pi-coding-agent/session/agent-session";
import type { BtwAssistantMessage } from "@oh-my-pi/pi-coding-agent/session/agent-session-types";
import { runBtwTurn } from "@oh-my-pi/pi-coding-agent/session/btw-turn";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import { sessionSpend, spendSinceFork } from "@oh-my-pi/pi-coding-agent/session/session-spend";
import { spillUrl, withTimeout } from "@oh-my-pi/pi-utils";
import { createAssistantMessage } from "./helpers/agent-session-setup";
import { createTestImageDescriptions } from "./helpers/image-description";
import {
	createExtensionSession,
	createTestRegistry,
	createTestSession,
	disposeTestSessions,
	harnessDir,
	onDispose,
	sonnet,
	type TestSessionOptions,
} from "./helpers/t-agent-session-7";

const BUSY = "Cannot branch /btw while session maintenance or user work is still running";
const CHANGED = "Cannot branch /btw: session changed since /btw started";
const BILLING_MISMATCH = "Cannot branch /btw: the answer's billed side call is not recorded at this branch point";
const SIDE_QUESTION = "Side question.";
const THINKING = "Check the failure mode first.";
const ANSWER = "The fix is to branch the side answer.";
const PAID_USAGE = {
	input: 100,
	output: 1,
	cacheRead: 0,
	cacheWrite: 0,
	totalTokens: 101,
	cost: { input: 0.01, output: 0, cacheRead: 0, cacheWrite: 0, total: 0.01 },
};

function btwAssistant(): AssistantMessage {
	return {
		...createAssistantMessage(""),
		content: [
			{ type: "thinking", thinking: THINKING, thinkingSignature: "sig" },
			{ type: "redactedThinking", data: "encrypted-side-channel-thinking" },
			{ type: "text", text: ANSWER },
		],
		providerPayload: { type: "openaiResponsesHistory", items: [{ id: "side-channel" }] },
	};
}

/** The branch ends with the user's question and the /btw answer stripped of signatures and provider payload. */
function expectPromoted(session: AgentSession, question: string): void {
	expect(
		session.sessionManager
			.getBranch()
			.findLast(entry => entry.type === "message" && entry.message.role === "assistant")?.copyOf,
	).toBeUndefined();
	expect(session.messages.slice(-2)).toEqual([
		expect.objectContaining({ role: "user", content: [{ type: "text", text: question }], attribution: "user" }),
		expect.objectContaining({
			role: "assistant",
			providerPayload: undefined,
			content: [
				{ type: "thinking", thinking: THINKING },
				{ type: "text", text: ANSWER },
			],
		}),
	]);
}

interface BtwOptions {
	inMemory?: boolean;
	model?: Model;
	onBranch?: ExtensionHandler<SessionBeforeBranchEvent, SessionBeforeBranchResult>;
}

/** A seeded session (persisted unless `inMemory`) whose text-only requests get images described as "A red square.". */
async function btwSession({ inMemory, model, onBranch }: BtwOptions = {}) {
	const registry = createTestRegistry();
	const settings = Settings.isolated({ "compaction.enabled": false });
	const descriptions = createTestImageDescriptions({
		...registry,
		settings,
		artifactsDir: harnessDir().path(),
		description: "A red square.",
	});
	const options: TestSessionOptions = {
		model,
		responses: [{ content: ["ok"] }],
		settings,
		registry,
		sessionManager: inMemory ? undefined : "persisted",
		agent: { transformProviderContext: descriptions.transform },
	};
	const { session, mock } = onBranch
		? await createExtensionSession(pi => pi.on("session_before_branch", onBranch), options)
		: createTestSession(options);
	session.sessionManager.appendMessage({ role: "user", content: "seed", timestamp: Date.now() });
	session.sessionManager.appendMessage(createAssistantMessage("seed response"));
	session.agent.replaceMessages(session.sessionManager.buildSessionContext().messages);
	await session.sessionManager.flush();
	return { session, mock, visionCalls: descriptions.calls, originalFile: session.sessionFile };
}

function branch(session: AgentSession, question = "question", sessionId?: string, images?: ImageContent[]) {
	const { sessionManager } = session;
	const leafId = sessionManager.getLeafId()!;
	return session.branchFromBtw(question, btwAssistant(), leafId, sessionId ?? sessionManager.getSessionId(), images);
}

afterEach(async () => {
	await disposeTestSessions();
	vi.restoreAllMocks();
});

async function expectBusy({ session, originalFile }: { session: AgentSession; originalFile?: string }) {
	await expect(branch(session)).rejects.toThrow(BUSY);
	expect(session.sessionFile).toBe(originalFile);
}

it("bills a paid /btw reply once through promotion while replayed topic history carries zero usage", async () => {
	let replayed: Message | undefined;
	const sideMock = createMockModel({
		handler: context => {
			replayed = context.messages.find(
				message =>
					message.role === "assistant" &&
					message.content.some(block => block.type === "text" && block.text === "Earlier side answer."),
			);
			return { content: ["The paid side answer."], usage: PAID_USAGE, responseId: "paid-btw-reply" };
		},
	});
	const { session: activeSession } = createTestSession({
		sessionManager: "persisted",
		config: { sideStreamFn: sideMock.stream },
	});
	const manager = activeSession.sessionManager;
	const now = Date.now();
	const leafId = manager.appendMessage({ role: "user", content: "Seed.", timestamp: now });
	activeSession.agent.replaceMessages(manager.buildSessionContext().messages);
	await manager.ensureOnDisk();
	await manager.flush();
	const sourceFile = manager.getSessionFile();
	if (!sourceFile) throw new Error("Expected the source journal");
	const sourceId = manager.getSessionId();
	const before = manager.getUsageStatistics();
	const originalEntries = manager.getEntries().map(entry => entry.id);
	const originalMessages = [...activeSession.messages];
	const answer = await runBtwTurn(activeSession, {
		question: "What should I do next?",
		history: [
			{
				question: "What happened earlier?",
				answer: "Earlier side answer.",
				status: "complete",
				createdAt: now - 2,
				updatedAt: now - 1,
			},
		],
		conversationKey: "btw:first-write",
		onTextDelta: () => {},
		signal: new AbortController().signal,
	});
	expect(replayed?.role === "assistant" ? replayed.usage : undefined).toEqual({
		input: 0,
		output: 0,
		cacheRead: 0,
		cacheWrite: 0,
		totalTokens: 0,
		cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
	});
	expect(answer.assistantMessage).toMatchObject({ responseId: "paid-btw-reply", usage: PAID_USAGE });
	const billed = manager.getEntries().slice(originalEntries.length);
	expect(billed).toMatchObject([
		{
			type: "model_usage",
			parentId: leafId,
			activeLeafId: leafId,
			purpose: "btw",
			usage: PAID_USAGE,
			completion: { reply: "The paid side answer." },
		},
	]);
	const usageEntry = billed[0]!;
	expect(usageEntry.copyOf).toBeUndefined();
	const accountedEntries = [...originalEntries, usageEntry.id];
	expect(manager.getEntries().map(entry => entry.id)).toEqual(accountedEntries);
	expect(manager.getBranch().map(entry => entry.id)).toEqual(originalEntries);
	expect(activeSession.messages).toEqual(originalMessages);
	expect(manager.getLeafId()).toBe(leafId);
	const accountedUsage = manager.getUsageStatistics();
	expect(accountedUsage).toMatchObject({ input: 100, output: 1, totalTokens: 101, cost: 0.01 });
	expect(before).toMatchObject({ input: 0, output: 0, totalTokens: 0, cost: 0 });
	const result = await activeSession.branchFromBtw(
		"What should I do next?",
		{ ...answer.assistantMessage },
		leafId,
		sourceId,
	);
	expect(result.cancelled).toBe(false);
	const promoted = manager.getBranch().filter(entry => entry.type === "message" && entry.message.role === "assistant");
	expect(promoted).toHaveLength(1);
	expect(promoted[0]?.id).not.toBe(usageEntry.id);
	expect(promoted[0]?.copyOf).toBe(usageEntry.id);
	expect(manager.getBranch().filter(entry => entry.type === "model_usage")).toEqual([]);
	expect(manager.getUsageStatistics()).toMatchObject({ input: 100, output: 1, totalTokens: 101, cost: 0.01 });
	expect(activeSession.getSessionStats()).toMatchObject({
		tokens: { input: 100, output: 1, total: 101 },
		cost: 0.01,
	});
	await manager.flush();
	const file = manager.getSessionFile();
	if (!file || file === sourceFile) throw new Error("Expected a new promoted journal");
	const source = await SessionManager.open(sourceFile);
	const reopened = await SessionManager.open(file);
	try {
		expect(source.getEntries().map(entry => entry.id)).toEqual(accountedEntries);
		expect(source.getUsageStatistics()).toEqual(accountedUsage);
		expect(source.getEntry(usageEntry.id)?.copyOf).toBeUndefined();
		expect(reopened.getUsageStatistics()).toEqual(manager.getUsageStatistics());
		expect(reopened.getEntry(promoted[0]!.id)?.type).toBe("message");
		expect(reopened.getEntry(promoted[0]!.id)?.copyOf).toBe(usageEntry.id);
		expect(reopened.getEntry(promoted[0]!.id)?.timestamp).toBe(usageEntry.timestamp);
	} finally {
		await reopened.close();
		await source.close();
	}
});

it("promotes the selected side call's origin rather than the newest billed /btw call", async () => {
	const sideMock = createMockModel({
		responses: [
			{ content: ["Selected answer."], usage: PAID_USAGE },
			{ content: ["Later answer."], usage: PAID_USAGE },
		],
	});
	const { session } = createTestSession({ sessionManager: "persisted", config: { sideStreamFn: sideMock.stream } });
	const manager = session.sessionManager;
	const leafId = manager.appendMessage({ role: "user", content: "Seed.", timestamp: Date.now() });
	session.agent.replaceMessages(manager.buildSessionContext().messages);
	await manager.ensureOnDisk();
	const sourceId = manager.getSessionId();
	const args = {
		question: "Side question.",
		conversationKey: "btw:chosen-origin",
		onTextDelta: () => {},
		signal: new AbortController().signal,
	};
	const selected = await runBtwTurn(session, args);
	await runBtwTurn(session, { ...args, conversationKey: "btw:later-origin" });
	const billed = manager.getEntries().filter(entry => entry.type === "model_usage");
	expect(billed).toHaveLength(2);
	expect(manager.getUsageStatistics()).toMatchObject({ input: 200, output: 2, totalTokens: 202, cost: 0.02 });
	expect(manager.getLeafId()).toBe(leafId);

	const result = await session.branchFromBtw(args.question, selected.assistantMessage, leafId, sourceId);

	expect(result.cancelled).toBe(false);
	const promoted = manager.getBranch().filter(entry => entry.type === "message" && entry.message.role === "assistant");
	expect(promoted).toHaveLength(1);
	expect(promoted[0]).toMatchObject({
		copyOf: billed[0]!.id,
		message: { content: [{ type: "text", text: "Selected answer." }] },
	});
	expect(promoted[0]?.copyOf).not.toBe(billed[1]!.id);
	expect(manager.getUsageStatistics()).toMatchObject({ input: 100, output: 1, totalTokens: 101, cost: 0.01 });
});

/** A persisted session whose default /btw answer was billed once, off the path, at `leafId`. */
async function billedSideAnswer() {
	const sideMock = createMockModel({
		responses: [{ content: ["Paid side answer."], usage: PAID_USAGE, responseId: "paid-json-reply" }],
	});
	const { session } = createTestSession({ sessionManager: "persisted", config: { sideStreamFn: sideMock.stream } });
	const manager = session.sessionManager;
	const leafId = manager.appendMessage({ role: "user", content: "Seed.", timestamp: Date.now() });
	session.agent.replaceMessages(manager.buildSessionContext().messages);
	await manager.ensureOnDisk();
	const sourceFile = manager.getSessionFile();
	if (!sourceFile) throw new Error("Expected the source journal");
	const sourceId = manager.getSessionId();
	const answer = await runBtwTurn(session, {
		question: SIDE_QUESTION,
		conversationKey: "btw:serialized",
		onTextDelta: () => {},
		signal: new AbortController().signal,
	});
	const usage = manager.getEntries().at(-1);
	if (usage?.type !== "model_usage") throw new Error("Expected the side call's billing row");
	expect(manager.getLeafId()).toBe(leafId);
	return { session, manager, leafId, sourceFile, sourceId, answer, usage };
}

it("promotes a JSON round trip of a billed /btw answer as that call, counted once by the journal and by stats", async () => {
	const { session, manager, leafId, sourceFile, sourceId, answer, usage } = await billedSideAnswer();
	// The answer as a caller that serialized it (to a file, over a wire) hands it back.
	const message: BtwAssistantMessage = JSON.parse(JSON.stringify(answer.assistantMessage));
	expect(message.btwUsageOrigin).toEqual({
		sessionId: sourceId,
		entryId: usage.id,
		parentId: leafId,
		timestamp: usage.timestamp,
	});

	const result = await session.branchFromBtw(SIDE_QUESTION, message, leafId, sourceId);

	expect(result.cancelled).toBe(false);
	const promoted = manager.getBranch().filter(entry => entry.type === "message" && entry.message.role === "assistant");
	expect(promoted).toHaveLength(1);
	expect(promoted[0]).toMatchObject({
		copyOf: usage.id,
		timestamp: usage.timestamp,
		message: { responseId: "paid-json-reply", usage: PAID_USAGE },
	});
	// The binding is transport metadata: neither the conversation nor the journal keeps it.
	expect(promoted[0]?.type === "message" ? promoted[0].message : undefined).not.toHaveProperty("btwUsageOrigin");
	expect(session.messages.at(-1)).not.toHaveProperty("btwUsageOrigin");
	expect(manager.getUsageStatistics()).toMatchObject({ input: 100, output: 1, totalTokens: 101, cost: 0.01 });
	await manager.flush();
	const file = manager.getSessionFile();
	if (!file || file === sourceFile) throw new Error("Expected a new promoted journal");
	expect(await Bun.file(file).text()).not.toContain("btwUsageOrigin");
	const reopened = await SessionManager.open(file);
	try {
		expect(reopened.getUsageStatistics()).toMatchObject({ input: 100, output: 1, totalTokens: 101, cost: 0.01 });
	} finally {
		await reopened.close();
	}
	// `omp stats` counts a call once per `(origin, timestamp)`: the source's billing row and the promoted reply share it.
	const rows = [...(await parseSessionFile(sourceFile)).stats, ...(await parseSessionFile(file)).stats];
	expect(rows.map(row => [row.origin ?? row.entryId, row.timestamp, row.usage.totalTokens])).toEqual([
		[usage.id, Date.parse(usage.timestamp), 101],
		[usage.id, Date.parse(usage.timestamp), 101],
	]);
});

it.each<[string, (message: BtwAssistantMessage) => BtwAssistantMessage]>([
	["is not an object", message => ({ ...message, btwUsageOrigin: "billed" as never })],
	[
		"names another journal",
		message => ({ ...message, btwUsageOrigin: { ...message.btwUsageOrigin!, sessionId: "x" } }),
	],
	["names no recorded row", message => ({ ...message, btwUsageOrigin: { ...message.btwUsageOrigin!, entryId: "x" } })],
	["rides on another call's usage", message => ({ ...message, usage: { ...message.usage, output: 2 } })],
	["rides on another reply time", message => ({ ...message, timestamp: message.timestamp + 1 })],
])("refuses a serialized /btw answer whose billing binding %s, writing nothing", async (_label, tamper) => {
	const { session, manager, leafId, sourceId, answer } = await billedSideAnswer();
	const entries = manager.getEntries().map(entry => entry.id);
	const usage = manager.getUsageStatistics();

	await expect(
		session.branchFromBtw(
			SIDE_QUESTION,
			tamper(JSON.parse(JSON.stringify(answer.assistantMessage))),
			leafId,
			sourceId,
		),
	).rejects.toThrow(BILLING_MISMATCH);

	expect(manager.getSessionId()).toBe(sourceId);
	expect(manager.getEntries().map(entry => entry.id)).toEqual(entries);
	expect(manager.getUsageStatistics()).toEqual(usage);
});

it("bills the real RPC /btw default path even when its answer is never promoted", async () => {
	const sideMock = createMockModel({ responses: [{ content: ["Unpromoted answer."], usage: PAID_USAGE }] });
	const { session } = createTestSession({ sessionManager: "persisted", config: { sideStreamFn: sideMock.stream } });
	const manager = session.sessionManager;
	const leafId = manager.appendMessage({ role: "user", content: "Main conversation.", timestamp: Date.now() });
	session.agent.replaceMessages(manager.buildSessionContext().messages);
	const before = manager.getEntries().map(entry => entry.id);
	const completed = Promise.withResolvers<void>();
	const controller = new RpcBtwController(session, frame => {
		if (frame.type !== "btw_record" || frame.record.status === "running") return;
		if (frame.record.status === "complete") completed.resolve();
		else completed.reject(new Error(`Unexpected side-turn status: ${frame.record.status}`));
	});
	onDispose(() => controller.close());
	await controller.ask("A side question.");
	await withTimeout(completed.promise, 1_000, "Expected the RPC side answer");
	await controller.close();

	const billed = manager.getEntries().slice(before.length);
	expect(billed).toMatchObject([
		{ type: "model_usage", parentId: leafId, activeLeafId: leafId, purpose: "btw", usage: PAID_USAGE },
	]);
	expect(manager.getEntries().map(entry => entry.id)).toEqual([...before, billed[0]!.id]);
	expect(manager.getLeafId()).toBe(leafId);
	expect(manager.getBranch().map(entry => entry.id)).toEqual(before);
	expect(session.messages).toEqual(manager.buildSessionContext().messages);
	expect(manager.getUsageStatistics()).toMatchObject({ input: 100, output: 1, totalTokens: 101, cost: 0.01 });
	expect(await controller.history()).toMatchObject([{ status: "complete", answer: "Unpromoted answer." }]);
});

it.each(["conversation message", "unrelated model usage"] as const)(
	"does not let a billed /btw answer authorize promotion past an intervening %s",
	async change => {
		const entered = Promise.withResolvers<void>();
		const release = Promise.withResolvers<void>();
		const sideMock = createMockModel({
			handler: async () => {
				entered.resolve();
				await release.promise;
				return { content: ["Paid side answer."], usage: PAID_USAGE };
			},
		});
		const { session } = createTestSession({ sessionManager: "persisted", config: { sideStreamFn: sideMock.stream } });
		const manager = session.sessionManager;
		const leafId = manager.appendMessage({ role: "user", content: "Seed.", timestamp: Date.now() });
		session.agent.replaceMessages(manager.buildSessionContext().messages);
		await manager.ensureOnDisk();
		const sourceId = manager.getSessionId();
		const turn = runBtwTurn(session, {
			question: "Side question.",
			conversationKey: "btw:intervening-change",
			onTextDelta: () => {},
			signal: new AbortController().signal,
		});
		await entered.promise;
		const message = createAssistantMessage("Unrelated call.");
		const changedId =
			change === "conversation message"
				? manager.appendMessage({ role: "user", content: "Intervening edit.", timestamp: Date.now() })
				: manager.appendModelUsage(
						{
							purpose: "unrelated",
							api: message.api,
							provider: message.provider,
							model: message.model,
							usage: message.usage,
							stopReason: message.stopReason,
						},
						{ sessionId: sourceId, parentId: leafId },
					);
		if (!changedId) throw new Error("Expected the intervening entry");
		release.resolve();
		const answer = await turn;
		const entries = manager.getEntries().map(entry => entry.id);
		expect(manager.getLeafId()).toBe(changedId);
		expect(manager.getEntries().at(-1)).toMatchObject({
			type: "model_usage",
			purpose: "btw",
			parentId: leafId,
			activeLeafId: changedId,
			usage: PAID_USAGE,
		});
		await expect(session.branchFromBtw("Side question.", answer.assistantMessage, leafId, sourceId)).rejects.toThrow(
			CHANGED,
		);
		expect(manager.getSessionId()).toBe(sourceId);
		expect(manager.getEntries().map(entry => entry.id)).toEqual(entries);
		expect(manager.getLeafId()).toBe(changedId);
	},
);

it.each<[string, BtwOptions["onBranch"]]>([
	["creates a persisted branch with the /btw user input and complete assistant message", undefined],
	["syncs promoted messages into live context when hooks skip restore", () => ({ skipConversationRestore: true })],
])("%s", async (_label, onBranch) => {
	const { session, originalFile } = await btwSession({ onBranch });
	const originalRaw = await Bun.file(originalFile!).text();

	const result = await branch(session, "why did this fail?");

	expect(result).toEqual({ cancelled: false, sessionFile: session.sessionFile });
	expect(result.sessionFile).not.toBe(originalFile);
	expect(await Bun.file(originalFile!).text()).toBe(originalRaw);
	expectPromoted(session, "why did this fail?");
});

/** Read `url` as the session's own tools do: through the router, at the session's `local://` root. */
function readLocal(session: AgentSession, url: string) {
	const { sessionManager } = session;
	return InternalUrlRouter.instance().resolve(url, {
		localProtocolOptions: {
			getArtifactsDir: () => sessionManager.getArtifactsDir(),
			getSessionId: () => sessionManager.getSessionId(),
		},
	});
}

/** A persisted /btw session whose history cites a spill it saved. */
async function btwSessionCitingSpill() {
	const harness = await btwSession();
	const manager = harness.session.sessionManager;
	const spillId = await manager.saveArtifact("kept tool output");
	if (spillId === undefined) throw new Error("Expected a persisted spill");
	const citation = `Full output: ${spillUrl(spillId)}`;
	manager.appendMessage({ role: "user", content: "what ran?", timestamp: Date.now() });
	manager.appendMessage(createAssistantMessage(citation));
	harness.session.agent.replaceMessages(manager.buildSessionContext().messages);
	await manager.flush();
	return { ...harness, spillId, citation };
}

it("copies the session's spills, so the promoted session reads its kept local:// links and gives new spills new ids", async () => {
	const { session, originalFile, spillId, citation } = await btwSessionCitingSpill();

	const result = await branch(session, "what did that print?");

	expect(result.cancelled).toBe(false);
	expect(session.sessionFile).not.toBe(originalFile);
	expect(JSON.stringify(session.messages)).toContain(citation);
	const manager = session.sessionManager;
	const keptPath = await manager.getArtifactPath(spillId);
	expect(keptPath).not.toBeNull();
	expect(path.dirname(keptPath!)).toBe(path.join(manager.getArtifactsDir()!, "local"));
	expect((await readLocal(session, spillUrl(spillId))).content).toBe("kept tool output");
	// The copy's ids continue past the kept ones, so a new spill cannot overwrite a cited one.
	const newId = await manager.saveArtifact("promoted output");
	if (newId === undefined) throw new Error("Expected a persisted spill");
	expect(newId).not.toBe(spillId);
	expect((await readLocal(session, spillUrl(newId))).content).toBe("promoted output");
	expect((await readLocal(session, spillUrl(spillId))).content).toBe("kept tool output");
});

/** Writes the transcript of a subagent of `session` that spent 0.25, as its run would have left it. */
async function writeSpentSubagent(session: AgentSession, agent: string): Promise<string> {
	const now = new Date().toISOString();
	const records = [
		{ type: "session", id: `${agent}-header`, timestamp: now },
		{ type: "session_init", id: `${agent}-init`, parentId: null, timestamp: now, agent: "task", task: "fixture" },
		{
			type: "message",
			id: `${agent}-reply`,
			parentId: `${agent}-init`,
			timestamp: now,
			message: {
				...createAssistantMessage("done"),
				usage: { ...PAID_USAGE, cost: { ...PAID_USAGE.cost, total: 0.25 } },
			},
		},
	];
	const file = path.join(session.sessionManager.getArtifactsDir()!, `${agent}.jsonl`);
	await Bun.write(file, `${records.map(entry => JSON.stringify(entry)).join("\n")}\n`);
	return file;
}

it.each([
	["after a scan of its subagents", true],
	["before any scan of its subagents", false],
])(
	"starts a promotion of a reopened session %s from the spend its subagents' transcripts record",
	async (_label, scanned) => {
		const agent = `BtwReopenedWorker${scanned ? "Scanned" : "Unscanned"}`;
		const registry = AgentRegistry.global();
		onDispose(() => {
			for (const entry of registry.list()) if (entry.id.includes(agent)) registry.unregister(entry.id);
		});
		const { session: writer } = await btwSession();
		await writeSpentSubagent(writer, agent);
		const sourceFile = writer.sessionFile!;
		const storage = writer.sessionManager.getStorage();
		await writer.dispose();
		await writer.sessionManager.close();
		const reopened = await SessionManager.open(sourceFile, undefined, storage, { throwIfMissing: true });
		onDispose(() => reopened.close());
		const { session } = createTestSession({ sessionManager: reopened });
		if (scanned) await session.hydratePersistedSubagents();
		expect(session.getSubagentTreeSpend().cost).toBeCloseTo(scanned ? 0.25 : 0, 10);

		await branch(session);

		expect(session.sessionFile).not.toBe(sourceFile);
		// The copy holds the subagent's transcript, so a later scan of the promoted session counts it again.
		await session.sessionManager.flush();
		await session.hydratePersistedSubagents();
		const baseline = session.sessionManager.getForkBaseline()?.subagents ?? 0;
		const current = session.getSubagentTreeSpend().cost;
		expect(current).toBeCloseTo(0.25, 10);
		expect(baseline).toBeCloseTo(0.25, 10);
		// None of it is spend since the promotion.
		expect(
			spendSinceFork(sessionSpend(0, 0, current), session.sessionManager.getForkBaseline()).subagents,
		).toBeCloseTo(0, 10);
	},
);

it("carries the session's real subagent spend into the promoted session", async () => {
	const { session } = await btwSession();
	const sourceId = session.sessionManager.getSessionId();
	const registry = AgentRegistry.global();
	const worker = "BtwPromotionSpendWorker";
	registry.register({
		id: worker,
		displayName: worker,
		kind: "sub",
		session: null,
		sessionFile: null,
		status: "parked",
		history: {
			rootSessionId: sourceId,
			metrics: { tokens: 1, requests: 1, tools: 0, cost: 0.25, durationMs: 0 },
		},
	});
	onDispose(() => registry.unregister(worker));
	const spend = session.getSubagentTreeSpend();
	expect(spend.cost).toBeCloseTo(0.25, 10);

	await branch(session);

	const promotedId = session.sessionManager.getSessionId();
	expect(promotedId).not.toBe(sourceId);
	// The copy's baseline holds the spend so far, so its own counters start at zero,
	expect(session.sessionManager.getForkBaseline()?.subagents ?? 0).toBeCloseTo(spend.cost, 10);
	// and the copied subagent counts in the promoted session's tree, as it will when its file is restored.
	expect(registry.get(worker)?.history?.rootSessionId).toBe(promotedId);
	expect(session.getSubagentTreeSpend().cost).toBeCloseTo(spend.cost, 10);
});

it.each([
	["a vision model", ["text", "image"]],
	["a text-only model, with a vision description", ["text"]],
] as const)("keeps the images of the /btw question in the branch for %s", async (_label, input) => {
	const { session, mock, visionCalls } = await btwSession({ model: { ...sonnet(), input: [...input] } });
	const screenshot: ImageContent = { type: "image", data: "c2NyZWVuc2hvdA==", mimeType: "image/png" };
	const asked = "what is wrong here? [Image #1]";

	await branch(session, asked, undefined, [screenshot]);

	expect(session.messages.at(-2)).toMatchObject({
		role: "user",
		content: [{ type: "text", text: asked }, screenshot],
	});
	// The next request carries the branched image, or its description for a text-only model.
	await session.prompt("continue");
	const textOnly = input.length === 1;
	const request = mock.calls.at(-1)?.context.messages ?? [];
	const question = JSON.stringify(request.find(m => JSON.stringify(m.content).includes("what is wrong"))?.content);
	expect(question.includes('"type":"image"')).toBe(!textOnly);
	expect(question.includes("A red square.")).toBe(textOnly);
	expect(visionCalls).toHaveLength(textOnly ? 1 : 0);
});

it("does not record a late advisor turn into a /btw branch", async () => {
	const { session } = await btwSession();
	session.settings.setModelRole("advisor", "anthropic/claude-sonnet-4-5");
	session.toggleAdvisorEnabled();
	const createBranchedSession = session.sessionManager.createBranchedSession.bind(session.sessionManager);
	vi.spyOn(session.sessionManager, "createBranchedSession").mockImplementation(parentId => {
		const result = createBranchedSession(parentId);
		const lateMessage = btwAssistant();
		lateMessage.usage.cost.total = 9;
		session.getAdvisorAgent()!.emitExternalEvent({ type: "message_end", message: lateMessage });
		return result;
	});

	expect((await branch(session)).cancelled).toBe(false);
	const replacementFile = session.sessionFile!;
	await session.dispose();
	expect((await loadAdvisorTranscriptCosts(replacementFile)).get("")).toBeUndefined();
});

it("honors session_before_branch cancellation without creating a branch", async () => {
	const events: SessionBeforeBranchEvent[] = [];
	const { session, originalFile } = await btwSession({
		onBranch: event => {
			events.push(event);
			return { cancel: true };
		},
	});

	expect(await branch(session)).toEqual({ cancelled: true, sessionFile: originalFile });
	expect(session.sessionFile).toBe(originalFile);
	const entryId = session.sessionManager.getLeafId();
	expect(events).toEqual([expect.objectContaining({ type: "session_before_branch", reason: "btw", entryId })]);
});

it("refuses when the session leaf advances while a branch hook is pending", async () => {
	const hookStarted = Promise.withResolvers<void>();
	const hookRelease = Promise.withResolvers<void>();
	onDispose(() => hookRelease.resolve());
	const { session, originalFile } = await btwSession({
		onBranch: async () => {
			hookStarted.resolve();
			await hookRelease.promise;
		},
	});

	const branching = branch(session);
	await hookStarted.promise;
	session.sessionManager.appendMessage({ role: "user", content: "late work", timestamp: Date.now() });
	await session.sessionManager.flush();
	hookRelease.resolve();

	await expect(branching).rejects.toThrow(CHANGED);
	expect(session.sessionFile).toBe(originalFile);
});

it.each([
	// A resumed/branched session preserves the entry id, so the leaf still matches.
	["the authorized session id no longer matches the loaded session", {}, "some-other-session", CHANGED],
	["the session is in-memory", { inMemory: true }, undefined, "Cannot branch /btw: session is not persisted"],
] as const)("refuses when %s", async (_label, options, sessionId, error) => {
	const { session, originalFile } = await btwSession(options);
	await expect(branch(session, "question", sessionId)).rejects.toThrow(error);
	expect(session.sessionFile).toBe(originalFile);
});

// Real streaming refusal through the same guard is covered by agent-session-fork-at-entry.
it.each(["isStreaming", "isCompacting"])("refuses to branch /btw while %s", async flag => {
	const harness = await btwSession();
	Object.defineProperty(harness.session, flag, { get: () => true });
	await expectBusy(harness);
});

it("refuses to branch /btw while user bash work is running", async () => {
	const harness = await btwSession();
	// The bun running this test, by path (PATH's `bun` may be a shim); `ready` proves the work is running.
	const bun = `'${process.execPath.replaceAll("'", `'\\''`)}'`;
	const ready = Promise.withResolvers<void>();
	let output = "";
	const bash = harness.session.executeBash(
		`${bun} -e "console.log('ready'); await Bun.sleep(60_000)"`,
		chunk => {
			output += chunk;
			if (output.includes("ready")) ready.resolve();
		},
		{ useUserShell: false },
	);
	onDispose(() => {
		harness.session.abortBash();
		return bash.catch(() => undefined);
	});
	await Promise.race([
		ready.promise,
		bash.then(() => {
			throw new Error(`the bash work ended before it ran: ${output}`);
		}),
	]);
	expect(harness.session.isBashRunning).toBe(true);
	await expectBusy(harness);
});

it("refuses to branch /btw while user Python work is running", async () => {
	const harness = await btwSession();
	const abortController = new AbortController();
	onDispose(() => abortController.abort());
	harness.session.trackEvalExecution(Promise.withResolvers<void>().promise, abortController).catch(() => undefined);
	await expectBusy(harness);
});

it("refuses when post-prompt work starts a turn while a branch hook is pending", async () => {
	const harness = await btwSession({ onBranch: async () => undefined });
	const { session } = harness;
	session.queueDeferredMessage({ role: "custom", customType: "hidden", content: "", display: false, timestamp: 0 });
	await expectBusy(harness);
});
