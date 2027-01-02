import { afterEach, expect, it, vi } from "bun:test";
import * as fs from "node:fs";
import * as path from "node:path";
import type { AssistantMessage, ImageContent, Message, Model } from "@oh-my-pi/pi-ai";
import { createMockModel, type MockModel } from "@oh-my-pi/pi-ai/providers/mock";
import { parseSessionFile } from "@oh-my-pi/omp-stats/parser";
import { loadAdvisorTranscriptCosts } from "@oh-my-pi/pi-coding-agent/advisor/transcript-recorder";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import type { BashResult } from "@oh-my-pi/pi-coding-agent/exec/bash-executor";
import type {
	ExtensionHandler,
	SessionBeforeBranchEvent,
	SessionBeforeBranchResult,
	SessionBranchEvent,
} from "@oh-my-pi/pi-coding-agent/extensibility/extensions/types";
import { LocalProtocolHandler } from "@oh-my-pi/pi-coding-agent/internal-urls/local-protocol";
import { parseInternalUrl } from "@oh-my-pi/pi-coding-agent/internal-urls/parse";
import { RpcBtwController } from "@oh-my-pi/pi-coding-agent/modes/rpc/rpc-btw";
import type { AgentSession } from "@oh-my-pi/pi-coding-agent/session/agent-session";
import type { BtwAssistantMessage } from "@oh-my-pi/pi-coding-agent/session/agent-session-types";
import { runBtwTurn } from "@oh-my-pi/pi-coding-agent/session/btw-turn";
import { convertToLlm } from "@oh-my-pi/pi-coding-agent/session/messages";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import * as imageLoading from "@oh-my-pi/pi-coding-agent/utils/image-loading";
import { spillUrl, withTimeout } from "@oh-my-pi/pi-utils";
import { createAssistantMessage } from "./helpers/agent-session-setup";
import { createTestImageDescriptions } from "./helpers/image-description";
import {
	createExtensionSession,
	createTestRegistry,
	createTestSession,
	disposeTestSessions,
	harnessDir,
	holdApiKey,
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
	onBranched?: ExtensionHandler<SessionBranchEvent>;
}

/** A seeded session (persisted unless `inMemory`) whose text-only requests get images described as "A red square.". */
async function btwSession({ inMemory, model, onBranch, onBranched }: BtwOptions = {}) {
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
	const { session, mock } =
		onBranch || onBranched
			? await createExtensionSession(pi => {
					if (onBranch) pi.on("session_before_branch", onBranch);
					if (onBranched) pi.on("session_branch", onBranched);
				}, options)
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

async function citedSpillSession() {
	const harness = await btwSession();
	const manager = harness.session.sessionManager;
	const spillId = await manager.saveArtifact("kept tool output");
	if (spillId === undefined) throw new Error("Expected a persisted spill");
	await Bun.write(path.join(manager.getArtifactsDir()!, "local", "notes.md"), "kept local notes");
	manager.appendMessage(createAssistantMessage(`Full output: ${spillUrl(spillId)}, notes: local://notes.md`));
	harness.session.agent.replaceMessages(manager.buildSessionContext().messages);
	await manager.flush();
	const read = (url: string): Promise<string> =>
		new LocalProtocolHandler()
			.resolve(parseInternalUrl(url), {
				localProtocolOptions: {
					getArtifactsDir: () => manager.getArtifactsDir(),
					getSessionId: () => manager.getSessionId(),
				},
			})
			.then(resource => resource.content);
	return { ...harness, manager, spillId, read };
}

it("copies the session's local:// files so the promoted session reads its kept spill links", async () => {
	const { session, manager, spillId, read, originalFile } = await citedSpillSession();

	expect((await branch(session)).cancelled).toBe(false);

	expect(session.sessionFile).not.toBe(originalFile);
	expect(JSON.stringify(session.messages)).toContain(spillUrl(spillId));
	expect(await read(spillUrl(spillId))).toBe("kept tool output");
	expect(await read("local://notes.md")).toBe("kept local notes");
	const newId = await manager.saveArtifact("promoted output");
	expect(newId).not.toBe(spillId);
	expect(await read(spillUrl(spillId))).toBe("kept tool output");
});

it("returns while the local:// copy runs, and a local:// read waits for the copy", async () => {
	const { session, manager, spillId, read } = await citedSpillSession();
	const release = Promise.withResolvers<void>();
	onDispose(() => release.resolve());
	const sourceDir = fs.realpathSync(manager.getArtifactsDir()!);
	const cp = fs.promises.cp;
	vi.spyOn(fs.promises, "cp").mockImplementation(async (from, to, options) => {
		if (String(from) === sourceDir) await release.promise;
		return cp(from, to, options);
	});

	expect((await branch(session)).cancelled).toBe(false);
	let settled = false;
	const reading = read(spillUrl(spillId)).finally(() => {
		settled = true;
	});
	await Bun.sleep(50);
	expect(settled).toBe(false);
	release.resolve();
	expect(await reading).toBe("kept tool output");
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
	const bash = harness.session.executeBash(
		`${bun} -e "console.log('ready'); await Bun.sleep(60_000)"`,
		chunk => chunk.includes("ready") && ready.resolve(),
		{ useUserShell: false },
	);
	onDispose(() => {
		harness.session.abortBash();
		return bash.catch(() => undefined);
	});
	await Promise.race([ready.promise, bash.then(() => Promise.reject(new Error("bash ended before it ran")))]);
	await expectBusy(harness);
});

it("lets a session_branch hook run a bash command that saves its output while a /btw answer is promoted", async () => {
	const bun = `'${process.execPath.replaceAll("'", `'\\''`)}'`;
	const lines = 50_000;
	const hooked = Promise.withResolvers<AgentSession>();
	let hookBash: Promise<BashResult> | undefined;
	const harness = await btwSession({
		onBranched: async () => {
			hookBash = (await hooked.promise).executeBash(
				`${bun} -e "for (let i = 0; i < ${lines}; i++) console.log('line ' + i)"`,
				undefined,
				{ useUserShell: false },
			);
			await hookBash;
		},
	});
	hooked.resolve(harness.session);
	onDispose(() => harness.session.abortBash());

	const promoted = await withTimeout(branch(harness.session), 10_000, "The /btw promotion waited on its branch hook");

	expect(promoted.cancelled).toBe(false);
	const result = await hookBash!;
	expect(result.exitCode).toBe(0);
	const saved = await harness.session.sessionManager.getArtifactPath(result.artifactId!);
	expect(await Bun.file(saved!).text()).toContain(`line ${lines - 1}\n`);
}, 30_000);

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

const FOLLOW_UP = "A follow-up typed while the branch waits.";
const TYPED = "A prompt typed while the branch waits.";
const NOTICE = "A notice queued while the branch waits.";
const PREPARING = "Input typed while the branch waits, still being prepared.";

/** A seeded, persisted session whose model answers every request; custom messages reach it as the session sends them. */
async function answeringSession() {
	const { session, mock, modelRegistry } = createTestSession({
		sessionManager: "persisted",
		mock: { handler: () => ({ content: ["ok"] }) },
		agent: { convertToLlm },
	});
	session.sessionManager.appendMessage({ role: "user", content: "seed", timestamp: Date.now() });
	session.sessionManager.appendMessage(createAssistantMessage("seed response"));
	session.agent.replaceMessages(session.sessionManager.buildSessionContext().messages);
	await session.sessionManager.flush();
	return { session, mock, modelRegistry, originalFile: session.sessionFile };
}

/** Hold a store flush of the /btw branch until `open`: its first one, or the first after its sort took the yield queue. */
function holdBranchFlush(session: AgentSession, which: "first" | "after the sort") {
	const manager = session.sessionManager;
	const flush = manager.flush.bind(manager);
	const entered = Promise.withResolvers<void>();
	const open = Promise.withResolvers<void>();
	onDispose(() => open.resolve());
	let sorted = which === "first";
	let held = false;
	if (!sorted) {
		const take = session.yieldQueue.takeEntries.bind(session.yieldQueue);
		vi.spyOn(session.yieldQueue, "takeEntries").mockImplementation((...args) => {
			sorted = true;
			return take(...args);
		});
	}
	vi.spyOn(manager, "flush").mockImplementation(async (...args) => {
		if (sorted && !held) {
			held = true;
			entered.resolve();
			await open.promise;
		}
		return flush(...args);
	});
	return { entered: entered.promise, open: () => open.resolve() };
}

/** Hold the agent's first `method` call until `release`: a run that is set up but has not started. */
function holdRunStart(session: AgentSession, method: "continue" | "prompt") {
	const reached = Promise.withResolvers<void>();
	const gate = Promise.withResolvers<void>();
	onDispose(() => gate.resolve());
	const { agent } = session;
	if (method === "continue") {
		const start = agent.continue.bind(agent);
		vi.spyOn(agent, "continue").mockImplementationOnce(async (...args) => {
			reached.resolve();
			await gate.promise;
			return start(...args);
		});
	} else {
		const { prompt } = agent;
		vi.spyOn(agent, "prompt").mockImplementationOnce(async (...args) => {
			reached.resolve();
			await gate.promise;
			return Reflect.apply(prompt, agent, args);
		});
	}
	return { reached: reached.promise, release: () => gate.resolve() };
}

/** For each model request so far: whether it carried `text`, and whether it carried the /btw question. */
function carried(mock: MockModel, text: string): { text: boolean; side: boolean }[] {
	return mock.calls.map(call => {
		const sent = JSON.stringify(call.context.messages);
		return { text: sent.includes(text), side: sent.includes(SIDE_QUESTION) };
	});
}

it.each(["first", "after the sort"] as const)(
	"refuses to branch /btw when a follow-up typed during its store flush (%s) has a run set up that has not started",
	async which => {
		const { session, mock, originalFile } = await answeringSession();
		const flush = holdBranchFlush(session, which);
		const run = holdRunStart(session, "continue");
		const branching = branch(session, SIDE_QUESTION);
		await flush.entered;
		await session.followUp(FOLLOW_UP);
		await run.reached;
		flush.open();

		await expect(branching).rejects.toThrow(BUSY);
		expect(session.sessionFile).toBe(originalFile);
		run.release();
		await session.waitForIdle();
		expect(carried(mock, FOLLOW_UP)).toEqual([{ text: true, side: false }]);
	},
);

it("refuses to branch /btw when post-prompt work sets up a turn during its store flush that has not started", async () => {
	const { session, mock, originalFile } = await answeringSession();
	const flush = holdBranchFlush(session, "first");
	const run = holdRunStart(session, "prompt");
	const branching = branch(session, SIDE_QUESTION);
	await flush.entered;
	session.queueDeferredMessage({
		role: "custom",
		customType: "btw-wait-notice",
		content: NOTICE,
		display: false,
		timestamp: Date.now(),
	});
	await run.reached;
	flush.open();

	await expect(branching).rejects.toThrow(BUSY);
	expect(session.sessionFile).toBe(originalFile);
	run.release();
	await session.waitForIdle();
	expect(carried(mock, NOTICE)).toEqual([{ text: true, side: false }]);
});

it("refuses to branch /btw when a prompt typed during its store flush is past its setup and has not started", async () => {
	const { session, mock, originalFile } = await answeringSession();
	const flush = holdBranchFlush(session, "first");
	const run = holdRunStart(session, "prompt");
	const branching = branch(session, SIDE_QUESTION);
	await flush.entered;
	const prompting = session.prompt(TYPED);
	await run.reached;
	flush.open();

	await expect(branching).rejects.toThrow(BUSY);
	expect(session.sessionFile).toBe(originalFile);
	run.release();
	expect(await prompting).toBe(true);
	await session.waitForIdle();
	expect(carried(mock, TYPED)).toEqual([{ text: true, side: false }]);
});

it("refuses to branch /btw when a follow-up typed during its store flush waits behind a prompt still in setup", async () => {
	const { session, mock, modelRegistry, originalFile } = await answeringSession();
	const flush = holdBranchFlush(session, "after the sort");
	const key = holdApiKey(modelRegistry);
	const branching = branch(session, SIDE_QUESTION);
	await flush.entered;
	const prompting = session.prompt(TYPED);
	await key.reached;
	await session.followUp(FOLLOW_UP);
	flush.open();

	await expect(branching).rejects.toThrow(BUSY);
	expect(session.sessionFile).toBe(originalFile);
	key.release();
	expect(await prompting).toBe(true);
	await session.waitForIdle();
	const sent = mock.calls.map(call => JSON.stringify(call.context.messages));
	expect(sent.some(request => request.includes(TYPED))).toBe(true);
	expect(sent.some(request => request.includes(FOLLOW_UP))).toBe(true);
	expect(sent.some(request => request.includes(SIDE_QUESTION))).toBe(false);
});

it.each([
	["followUp", "first"],
	["steer", "first"],
	["followUp", "after the sort"],
	["steer", "after the sort"],
] as const)(
	"refuses to branch /btw when a %s typed during its store flush (%s) is still being prepared",
	async (mode, which) => {
		const { session, mock, originalFile } = await answeringSession();
		const flush = holdBranchFlush(session, which);
		const branching = branch(session, SIDE_QUESTION);
		await flush.entered;
		// Held from here on, after the branch prepared the images of its own question.
		const preparing = Promise.withResolvers<void>();
		const prepared = Promise.withResolvers<void>();
		onDispose(() => prepared.resolve());
		vi.spyOn(imageLoading, "normalizeModelContextImages").mockImplementationOnce(async images => {
			preparing.resolve();
			await prepared.promise;
			return images;
		});
		const sending = session[mode](PREPARING);
		await preparing.promise;
		flush.open();

		await expect(branching).rejects.toThrow(BUSY);
		expect(session.sessionFile).toBe(originalFile);
		prepared.resolve();
		await sending;
		await session.waitForIdle();
		expect(carried(mock, PREPARING)).toEqual([{ text: true, side: false }]);
	},
);

it("branches /btw and drops a prompt typed during its store flush that is still in setup", async () => {
	const { session, mock, modelRegistry, originalFile } = await answeringSession();
	const dropped: string[] = [];
	session.setPromptDropped(prompt => dropped.push(prompt.text));
	const flush = holdBranchFlush(session, "first");
	const key = holdApiKey(modelRegistry);
	const branching = branch(session, SIDE_QUESTION);
	await flush.entered;
	const prompting = session.prompt(TYPED);
	await key.reached;
	flush.open();

	expect((await branching).cancelled).toBe(false);
	expect(session.sessionFile).not.toBe(originalFile);
	key.release();
	await prompting;
	await session.waitForIdle();
	expect(dropped).toEqual([TYPED]);
	expect(carried(mock, TYPED)).toEqual([]);
	expect(JSON.stringify(session.sessionManager.getBranch())).not.toContain(TYPED);
});
