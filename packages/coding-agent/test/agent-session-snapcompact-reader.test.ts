/**
 * A snapcompact archive is rendered for the model that compacted, and the
 * model reading it later may differ:
 * - The archive keeps its `¶think:` sections and reasoning legend. Claude
 *   refuses requests that replay them (`reasoning_extraction`), so whatever
 *   brings a Claude model to such an archive (a model switch, a resume, a side
 *   request) must send the archive's no-reasoning view.
 * - A model without image input reads frames as image-omitted placeholders, so
 *   it must get the archive's kept text in place of the frames.
 * The original stays intact for other readers.
 */
import { afterAll, afterEach, beforeAll, describe, expect, it, setSystemTime, vi } from "bun:test";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { Agent, type AgentMessage } from "@oh-my-pi/pi-agent-core";
import type { AssistantMessage, Context, Message, Model } from "@oh-my-pi/pi-ai";
import { createMockModel, type MockModel } from "@oh-my-pi/pi-ai/providers/mock";
import { getLeftOutTurns, isReplyLeftOut } from "@oh-my-pi/pi-ai/utils/block-symbols";
import { type GeneratedProvider, getBundledModel } from "@oh-my-pi/pi-catalog/models";
import { ModelRegistry } from "@oh-my-pi/pi-coding-agent/config/model-registry";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { deobfuscateAgentMessages } from "@oh-my-pi/pi-coding-agent/secrets/message-transform";
import type { SecretObfuscator } from "@oh-my-pi/pi-coding-agent/secrets/obfuscator";
import { AgentSession } from "@oh-my-pi/pi-coding-agent/session/agent-session";
import { AuthStorage } from "@oh-my-pi/pi-coding-agent/session/auth-storage";
import { compactionSummaryEntry } from "@oh-my-pi/pi-coding-agent/session/compaction-summary-entry";
import { convertToLlm } from "@oh-my-pi/pi-coding-agent/session/messages";
import {
	type CompactionEntry,
	CURRENT_SESSION_VERSION,
	type SessionHeader,
} from "@oh-my-pi/pi-coding-agent/session/session-entries";
import { SessionHistoryNotLoadedError } from "@oh-my-pi/pi-coding-agent/session/session-history-error";
import { SessionManager, type SessionPersistenceNotice } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import { FileSessionStorage } from "@oh-my-pi/pi-coding-agent/session/session-storage";
import { getAgentDir, setAgentDir } from "@oh-my-pi/pi-utils";
import * as snapcompact from "@oh-my-pi/snapcompact";

const REASONING = "PRIVATE-REASONING";
const PLAIN_LEGEND = "`¶user:`, `¶ai:`, `¶call:`: user, assistant reply, tool call.";
const FRAME_LEGEND = "Some middle sections: images, not text.";

function bundled(provider: GeneratedProvider, modelId: string): Model {
	const model = getBundledModel(provider, modelId);
	if (!model) throw new Error(`Expected bundled ${provider}/${modelId}`);
	return model;
}

const gpt = bundled("openai", "gpt-5.4");
const claude = bundled("anthropic", "claude-opus-5-5");
// Takes no image input.
const deepseek = bundled("deepseek", "deepseek-v4-flash");

function assistant(model: Model, content: AssistantMessage["content"]): AssistantMessage {
	return {
		role: "assistant",
		content,
		api: model.api,
		provider: model.provider,
		model: model.id,
		stopReason: "stop",
		usage: {
			input: 0,
			output: 0,
			cacheRead: 0,
			cacheWrite: 0,
			totalTokens: 0,
			cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
		},
		timestamp: Date.now(),
	};
}

/** Archived turns long enough to image the middle even without their reasoning. */
function archivedTurns(): Message[] {
	const filler = "the quick brown fox jumps over the lazy dog. ".repeat(20);
	return Array.from({ length: 40 }, (_, i) => [
		{ role: "user" as const, content: `turn ${i}: ${filler}`, timestamp: Date.now() },
		assistant(gpt, [
			{ type: "thinking", thinking: `${REASONING} ${i}: ${filler}\n\n${REASONING} ${i} continued: ${filler}` },
			{ type: "text", text: `reply ${i}: ${filler}` },
		]),
	]).flat();
}

/** Every text block and image payload the request's user turns carry. */
function requestContent(messages: readonly Message[] | undefined): { text: string; images: string[] } {
	const texts: string[] = [];
	const images: string[] = [];
	for (const message of messages ?? []) {
		if (message.role !== "user" || typeof message.content === "string") continue;
		for (const block of message.content) {
			if (block.type === "text") texts.push(block.text);
			else images.push(block.data);
		}
	}
	return { text: texts.join("\n"), images };
}

function latestCompaction(sessionManager: SessionManager): CompactionEntry {
	const entry = sessionManager.getBranch().findLast(entry => entry.type === "compaction");
	if (entry?.type !== "compaction") throw new Error("Expected a compaction entry");
	return entry;
}

/** A reply marker the archive keeps only on its frames, not in its plain text edges. */
function imagedReply(archive: snapcompact.Archive): string {
	for (let i = 0; i < 40; i++) {
		const marker = `reply ${i}:`;
		if (archive.textHead?.includes(marker) || archive.textTail?.includes(marker)) continue;
		if (archive.text?.includes(marker)) return marker;
	}
	throw new Error("Expected a reply kept only on frames");
}

describe("snapcompact archive read by another model", () => {
	const originalAgentDir = getAgentDir();
	let tempDir: string;
	let authStorage: AuthStorage;
	let modelRegistry: ModelRegistry;
	const sessions: AgentSession[] = [];

	beforeAll(async () => {
		tempDir = await fs.mkdtemp(path.join(os.tmpdir(), "omp-snapcompact-reader-"));
		setAgentDir(path.join(tempDir, "agent"));
		authStorage = await AuthStorage.create(":memory:");
		authStorage.keys.setRuntime("anthropic", "test-key");
		authStorage.keys.setRuntime("openai", "test-key");
		authStorage.keys.setRuntime("deepseek", "test-key");
		modelRegistry = new ModelRegistry(authStorage);
	});

	afterEach(async () => {
		vi.restoreAllMocks();
		await Promise.all(sessions.splice(0).map(session => session.dispose()));
	});

	afterAll(async () => {
		authStorage.close();
		setAgentDir(originalAgentDir);
		await fs.rm(tempDir, { recursive: true, force: true });
	});

	/** An archive of {@link archivedTurns} rendered under GPT, reasoning included, that keeps `keptId` on. */
	async function renderArchive(keptId: string): Promise<snapcompact.CompactionResult> {
		const rendered = await snapcompact.compact(
			{
				firstKeptEntryId: keptId,
				messagesToSummarize: archivedTurns(),
				turnPrefixMessages: [],
				tokensBefore: 100_000,
				fileOps: snapcompact.createFileOps(),
			},
			{ model: gpt },
		);
		expect(snapcompact.getPreservedArchive(rendered.preserveData)?.frames.length).toBeGreaterThan(0);
		expect(rendered.summary).toContain("¶think:");
		return rendered;
	}

	/** Appends an archive rendered under GPT (reasoning included) and a kept reply; `withoutMethod`
	 *  records it as a legacy or extension-provided entry would, with no method, and `summary`
	 *  stands in for one an extension wrote over the archive. */
	async function seedArchive(
		sessionManager: SessionManager,
		{ withoutMethod = false, summary }: { withoutMethod?: boolean; summary?: string } = {},
	): Promise<snapcompact.CompactionResult> {
		const keptId = sessionManager.appendMessage({ role: "user", content: "Kept turn.", timestamp: Date.now() });
		const rendered = await renderArchive(keptId);
		const archive = summary === undefined ? rendered : { ...rendered, summary };
		sessionManager.appendCompaction(archive.summary, archive.shortSummary, keptId, archive.tokensBefore, {
			details: archive.details,
			preserveData: archive.preserveData,
			...(withoutMethod ? {} : { method: "snapcompact" }),
		});
		sessionManager.appendMessage(assistant(gpt, [{ type: "text", text: "Kept reply." }]));
		return archive;
	}

	/** A session on `model` whose requests the returned mock answers, stamped as `replyAs` when given ("mock" else). */
	function startSession(
		sessionManager: SessionManager,
		model: Model,
		options: { settings?: Settings; maxFrameDataBytes?: number; replyAs?: Model } = {},
	): { session: AgentSession; mock: MockModel } {
		const { replyAs } = options;
		const mock = createMockModel({
			handler: { content: ["ok"] },
			...(replyAs ? { id: replyAs.id, provider: replyAs.provider } : {}),
		});
		const agent = new Agent({
			initialState: {
				model,
				systemPrompt: ["Test"],
				tools: [],
				messages: sessionManager.buildSessionContext({ maxFrameDataBytes: options.maxFrameDataBytes }).messages,
			},
			convertToLlm,
			streamFn: mock.stream,
		});
		const session = new AgentSession({
			agent,
			sessionManager,
			settings: options.settings ?? Settings.isolated({ "compaction.enabled": false }),
			modelRegistry,
		});
		sessions.push(session);
		return { session, mock };
	}

	/**
	 * The request carries the stored no-reasoning variant (`frames`, or the
	 * entry's own when its payloads are loaded), and the original archive is
	 * untouched. Returns the variant's frame payloads.
	 */
	function expectVariantSent(
		sessionManager: SessionManager,
		original: snapcompact.CompactionResult,
		context: Context | undefined,
		frames?: string[],
	): string[] {
		const { text, images } = requestContent(context?.messages);
		expect(text).toContain("HISTORY");
		expect(text).toContain(PLAIN_LEGEND);
		expect(text).not.toContain("¶think:");
		expect(text).not.toContain(REASONING);
		const entry = latestCompaction(sessionManager);
		const archive = snapcompact.getPreservedArchive(entry.preserveData)!;
		const variant = archive.withoutThinking!;
		expect(variant.summary).not.toContain("¶think:");
		expect(snapcompact.archiveSourceText(variant.archive)).not.toContain(REASONING);
		expect(images.length).toBeGreaterThan(0);
		expect(images).toEqual(frames ?? variant.archive.frames.map(frame => frame.data));
		expectOriginalIntact(entry, original);
		return images;
	}

	function expectOriginalIntact(entry: CompactionEntry, original: snapcompact.CompactionResult): void {
		const stored = snapcompact.getPreservedArchive(entry.preserveData)!;
		const expected = snapcompact.getPreservedArchive(original.preserveData)!;
		expect(entry.summary).toBe(original.summary);
		expect({ ...stored, frames: stored.frames.length, withoutThinking: undefined }).toEqual({
			...expected,
			frames: expected.frames.length,
			withoutThinking: undefined,
		});
		stored.frames.forEach((frame, index) => {
			if (!frame.data.startsWith("blob:sha256:")) expect(frame.data).toBe(expected.frames[index]!.data);
		});
	}

	it("sends the no-reasoning variant after a switch to Claude, and the original after a switch back", async () => {
		const sessionManager = SessionManager.inMemory();
		const original = await seedArchive(sessionManager);
		const { session, mock } = startSession(sessionManager, gpt);

		await session.setModel(claude);
		await session.prompt("Continue.");
		expectVariantSent(sessionManager, original, mock.calls[0]?.context);

		await session.setModel(gpt);
		await session.prompt("Continue again.");
		const { text, images } = requestContent(mock.calls[1]?.context.messages);
		expect(text).toContain("¶think:");
		expect(text).toContain(REASONING);
		expect(images).toEqual(snapcompact.getPreservedArchive(original.preserveData)!.frames.map(frame => frame.data));
	});

	it("sends the no-reasoning variant on resume under Claude, persisted beside the original", async () => {
		const cwd = path.join(tempDir, "resume");
		const sessionDir = path.join(cwd, "sessions");
		const sessionManager = SessionManager.create(cwd, sessionDir);
		const original = await seedArchive(sessionManager);
		const { session, mock } = startSession(sessionManager, claude);

		await session.prompt("Continue.");
		const variantFrames = expectVariantSent(sessionManager, original, mock.calls[0]?.context);

		// Both archives' frames persist as blob references, and a resume reads
		// the stored variant without rendering it again.
		await sessionManager.flush();
		const sessionFile = sessionManager.getSessionFile()!;
		type ArchiveSlot = { frames: { data: string }[]; withoutThinking: { archive: { frames: { data: string }[] } } };
		type Line = {
			type: string;
			id: string;
			customType?: string;
			data?: { patches: { entryId: string; entry?: { preserveData?: Record<string, ArchiveSlot> } }[] };
		};
		const lines = Bun.JSONL.parse(await Bun.file(sessionFile).text()) as Line[];
		const compaction = lines.find(entry => entry.type === "compaction");
		// The variant lands in an appended entry_patch record that sets the
		// compaction's preserveData, not in a rewrite of the compaction's line.
		const patched = lines
			.filter(entry => entry.type === "custom" && entry.customType === "entry_patch")
			.flatMap(entry => entry.data?.patches ?? [])
			.findLast(patch => patch.entryId === compaction?.id && patch.entry?.preserveData);
		const slot = patched?.entry?.preserveData?.[snapcompact.PRESERVE_KEY];
		if (!slot) throw new Error("Expected an entry_patch record that sets the compaction's archive");
		const refs = [...slot.frames, ...slot.withoutThinking.archive.frames].map(frame => frame.data);
		expect(refs.length).toBeGreaterThan(slot.frames.length);
		expect(refs.every(data => data.startsWith("blob:sha256:"))).toBe(true);

		const resumedManager = await SessionManager.open(sessionFile, sessionDir, undefined, {
			suppressBreadcrumb: true,
		});
		const render = vi.spyOn(snapcompact, "compact");
		const resumed = startSession(resumedManager, claude);
		await resumed.session.prompt("Continue.");
		expect(render).not.toHaveBeenCalled();
		expectVariantSent(resumedManager, original, resumed.mock.calls[0]?.context, variantFrames);
	});

	/**
	 * Turns before a compaction's cut that make the journal long enough to resume from that compaction on: the cut
	 * falls in a suffix window that starts after half the journal (session-loader.ts canReadSessionTail).
	 */
	function appendOlderTurns(sessionManager: SessionManager): void {
		const older = "older turn ".repeat(6 * 1024);
		for (let turn = 0; turn < 64; turn++) {
			sessionManager.appendMessage({ role: "user", content: `${turn}: ${older}`, timestamp: Date.now() });
		}
	}

	/** `sessionManager`'s file opened again, read from its newest compaction on. */
	async function openFromCut(sessionManager: SessionManager, sessionDir: string): Promise<SessionManager> {
		await sessionManager.flush();
		const opened = await SessionManager.open(sessionManager.getSessionFile()!, sessionDir, new FileSessionStorage(), {
			suppressBreadcrumb: true,
		});
		expect(opened.isHistoryLoaded()).toBe(false);
		return opened;
	}

	it("reads a resumed session's branch from the cut at each Claude conversion, so its history bound still applies", async () => {
		const cwd = path.join(tempDir, "bound");
		const sessionDir = path.join(cwd, "sessions");
		const sessionManager = SessionManager.create(cwd, sessionDir);
		appendOlderTurns(sessionManager);
		const original = await seedArchive(sessionManager);
		// Stores the no-reasoning variant, which the resumed session reads.
		const live = startSession(sessionManager, claude);
		await live.session.prompt("Continue.");
		const variantFrames = expectVariantSent(sessionManager, original, live.mock.calls[0]?.context);

		const resumedManager = await openFromCut(sessionManager, sessionDir);
		const { session } = startSession(resumedManager, gpt);
		// The first conversion finds the archive's entry and keeps it.
		const first = requestContent(await session.convertMessagesToLlm(session.messages, undefined, claude));
		expect(first.text).not.toContain(REASONING);
		expect(first.images).toEqual(variantFrames);
		expect(resumedManager.isHistoryLoaded()).toBe(false);
		// A later one reads the branch from the cut again, whose check meets the fence once the model context needs
		// entries before the bound (as a replicated compaction can make it): the history is read, then the request sent.
		vi.spyOn(resumedManager, "getBranchFromCut").mockImplementationOnce(() => {
			throw new SessionHistoryNotLoadedError("read the branch from the cut");
		});
		const later = requestContent(await session.convertMessagesToLlm(session.messages, undefined, claude));
		expect(later.text).not.toContain(REASONING);
		expect(later.images).toEqual(variantFrames);
		expect(resumedManager.isHistoryLoaded()).toBe(true);
	});

	it("looks up a resumed session's summary that no archive backs once, checking its history bound each time", async () => {
		const cwd = path.join(tempDir, "bound-miss");
		const sessionDir = path.join(cwd, "sessions");
		const sessionManager = SessionManager.create(cwd, sessionDir);
		appendOlderTurns(sessionManager);
		const keptId = sessionManager.appendMessage({ role: "user", content: "Kept turn.", timestamp: Date.now() });
		sessionManager.appendCompaction(EXTENSION_SUMMARY, "Earlier work.", keptId, 100);
		sessionManager.appendMessage(assistant(gpt, [{ type: "text", text: "Kept reply." }]));

		const resumedManager = await openFromCut(sessionManager, sessionDir);
		const { session } = startSession(resumedManager, gpt);
		const lookups = vi.spyOn(resumedManager.getLoadedBranch(), "findLast");
		const boundChecks = vi.spyOn(resumedManager, "getBranchFromCut");
		for (let call = 0; call < 3; call++) {
			const sent = requestContent(await session.convertMessagesToLlm(session.messages, undefined, claude));
			expect(sent.text).toContain(EXTENSION_FACT);
		}
		expect(lookups).toHaveBeenCalledTimes(1);
		expect(boundChecks).toHaveBeenCalledTimes(3);
		expect(resumedManager.isHistoryLoaded()).toBe(false);
	});

	it("gives a side request to Claude the no-reasoning view while GPT stays active", async () => {
		const sessionManager = SessionManager.inMemory();
		const original = await seedArchive(sessionManager);
		const { session } = startSession(sessionManager, gpt);
		const messages = session.messages;

		const forClaude = requestContent(await session.convertMessagesToLlm(messages, undefined, claude));
		expect(forClaude.text).toContain(PLAIN_LEGEND);
		expect(forClaude.text).not.toContain("¶think:");
		expect(forClaude.text).not.toContain(REASONING);
		// A copy: the caller's array and the live context keep the original.
		expect(session.messages).toBe(messages);
		expect(requestContent(await session.convertMessagesToLlm(messages)).text).toContain(REASONING);
		expectOriginalIntact(latestCompaction(sessionManager), original);
	});

	it("sends text without reasoning and no frames when the variant cannot be rendered", async () => {
		const sessionManager = SessionManager.inMemory();
		const original = await seedArchive(sessionManager);
		const { session, mock } = startSession(sessionManager, gpt);
		vi.spyOn(snapcompact, "compact").mockRejectedValue(new Error("renderer unavailable"));

		await session.setModel(claude);
		await session.prompt("Continue.");

		const { text, images } = requestContent(mock.calls[0]?.context.messages);
		expect(text).toContain("HISTORY");
		expect(text).toContain(PLAIN_LEGEND);
		expect(text).not.toContain("¶think:");
		expect(text).not.toContain(REASONING);
		expect(text).toContain("reply 39");
		expect(images).toEqual([]);
		const entry = latestCompaction(sessionManager);
		expect(snapcompact.getPreservedArchive(entry.preserveData)?.withoutThinking).toBeUndefined();
		expectOriginalIntact(entry, original);
	});

	it("checks only messages appended since the previous model call of a tool loop", async () => {
		const sessionManager = SessionManager.inMemory();
		const original = await seedArchive(sessionManager);
		const { session, mock } = startSession(sessionManager, claude);
		const summaryChecks = vi.spyOn(snapcompact, "summaryIncludesThinking");
		const checksAtCall: number[] = [];
		for (let call = 0; call < 4; call++) {
			mock.push(() => {
				checksAtCall.push(summaryChecks.mock.calls.length);
				return call < 3
					? { content: [{ type: "toolCall", name: "missing_tool", arguments: {} }] }
					: { content: ["done"] };
			});
		}

		await session.prompt("Continue.");

		expect(checksAtCall).toHaveLength(4);
		// The swap replaces the agent's message list once, which the next call
		// checks in full; after that only the appended tool turns are visited.
		expect(checksAtCall[3]).toBe(checksAtCall[2]);
		expectVariantSent(sessionManager, original, mock.calls[3]?.context);
	});

	it("sends a model without image input the archive's text in place of its frames, and frames after a switch back", async () => {
		const sessionManager = SessionManager.inMemory();
		const original = await seedArchive(sessionManager);
		const archive = snapcompact.getPreservedArchive(original.preserveData)!;
		const marker = imagedReply(archive);
		const { session, mock } = startSession(sessionManager, gpt);

		await session.setModel(deepseek);
		await session.prompt("Continue.");
		const textOnly = requestContent(mock.calls[0]?.context.messages);
		expect(textOnly.images).toEqual([]);
		expect(textOnly.text).toContain("HISTORY");
		expect(textOnly.text).toContain(marker);
		expect(textOnly.text).not.toContain(FRAME_LEGEND);
		// DeepSeek may read reasoning: the archive keeps it.
		expect(textOnly.text).toContain(REASONING);
		expectOriginalIntact(latestCompaction(sessionManager), original);

		await session.setModel(gpt);
		await session.prompt("Continue again.");
		const vision = requestContent(mock.calls[1]?.context.messages);
		expect(vision.images).toEqual(archive.frames.map(frame => frame.data));
		expect(vision.text).toContain(FRAME_LEGEND);
		expect(vision.text).not.toContain(marker);
	});

	it("keeps both ends of an archive's text that would crowd a small window, and all of it in a large one", async () => {
		const sessionManager = SessionManager.inMemory();
		const original = await seedArchive(sessionManager);
		const archive = snapcompact.getPreservedArchive(original.preserveData)!;
		const smallWindow = 20_000;
		const small: Model = { ...deepseek, contextWindow: smallWindow };
		const { session, mock } = startSession(sessionManager, small);

		await session.prompt("Continue.");
		const { text, images } = requestContent(mock.calls[0]?.context.messages);
		expect(images).toEqual([]);
		expect(text).toContain("turn 0:");
		expect(text).toContain("reply 39:");
		expect(text).toContain("middle history omitted above");
		// The archive takes at most its share of the window (0.6 of the compaction threshold).
		const summaryTokens = session.agent.tokenizer.countTokens(text);
		expect(summaryTokens).toBeLessThan(smallWindow * 0.6);
		expect(text.length).toBeLessThan(archive.text!.length);

		await session.setModel(deepseek);
		await session.prompt("Continue again.");
		const large = requestContent(mock.calls[1]?.context.messages);
		expect(large.text).toContain(imagedReply(archive));
		expect(large.text).not.toContain("middle history omitted above");
	});

	// An extension or custom template may write its own summary over a snapcompact archive, without
	// the `¶think:` legend, while the archive's kept source still carries GPT's reasoning. The fact it
	// alone holds must survive the swap.
	const EXTENSION_FACT = "deployment is paused";
	const EXTENSION_SUMMARY = `Earlier work, summarized by an extension: ${EXTENSION_FACT}.`;

	it("sends Claude no reasoning from an archive whose summary declares none, keeping that summary", async () => {
		const sessionManager = SessionManager.inMemory();
		const original = await seedArchive(sessionManager, { summary: EXTENSION_SUMMARY });
		const { session, mock } = startSession(sessionManager, gpt);

		await session.setModel(claude);
		await session.prompt("Continue.");
		const { text, images } = requestContent(mock.calls[0]?.context.messages);
		expect(text).toContain(EXTENSION_FACT);
		expect(text).not.toContain("¶think:");
		expect(text).not.toContain(REASONING);
		const entry = latestCompaction(sessionManager);
		const variant = snapcompact.getPreservedArchive(entry.preserveData)!.withoutThinking!;
		expect(snapcompact.archiveSourceText(variant.archive)).not.toContain(REASONING);
		expect(images.length).toBeGreaterThan(0);
		expect(images).toEqual(variant.archive.frames.map(frame => frame.data));
		expectOriginalIntact(entry, original);
	});

	it("sends a model without image input that refuses quoted reasoning no reasoning from an archive whose summary declares none", async () => {
		const sessionManager = SessionManager.inMemory();
		const original = await seedArchive(sessionManager, { summary: EXTENSION_SUMMARY });
		const archive = snapcompact.getPreservedArchive(original.preserveData)!;
		const textOnlyClaude: Model = { ...claude, input: ["text"] };
		const { session, mock } = startSession(sessionManager, textOnlyClaude);

		await session.prompt("Continue.");
		const { text, images } = requestContent(mock.calls[0]?.context.messages);
		expect(images).toEqual([]);
		expect(text).toContain(imagedReply(archive));
		expect(text).toContain(EXTENSION_FACT);
		expect(text).not.toContain("¶think:");
		expect(text).not.toContain(REASONING);
		expectOriginalIntact(latestCompaction(sessionManager), original);
	});

	it("gives side requests to Claude no reasoning from an archive whose summary declares none, deciding it once", async () => {
		const sessionManager = SessionManager.inMemory();
		await seedArchive(sessionManager, { summary: EXTENSION_SUMMARY });
		const { session } = startSession(sessionManager, gpt);
		const archiveScans = vi.spyOn(snapcompact, "archiveIncludesThinking");
		const forClaude = requestContent(await session.convertMessagesToLlm(session.messages, undefined, claude));
		expect(forClaude.text).toContain(EXTENSION_FACT);
		expect(forClaude.text).not.toContain(REASONING);
		expect(requestContent(await session.convertMessagesToLlm(session.messages)).text).toContain(REASONING);
		// Each side request reads the same view without scanning the archive's text again.
		const firstScans = archiveScans.mock.calls.length;
		for (let call = 0; call < 3; call++) {
			const again = requestContent(await session.convertMessagesToLlm(session.messages, undefined, claude));
			expect(again.text).not.toContain(REASONING);
		}
		expect(archiveScans).toHaveBeenCalledTimes(firstScans);

		// A summary no archive backs is looked up once per branch, not once per request.
		const plain = SessionManager.inMemory();
		const keptId = plain.appendMessage({ role: "user", content: "Kept turn.", timestamp: Date.now() });
		const compactionId = plain.appendCompaction(EXTENSION_SUMMARY, "Earlier work.", keptId, 100);
		const plainSession = startSession(plain, gpt).session;
		const view = plain.getBranchView();
		const branchLookups = vi.spyOn(view, "findLast");
		for (let call = 0; call < 3; call++) {
			const sent = requestContent(await plainSession.convertMessagesToLlm(plainSession.messages, undefined, claude));
			expect(sent.text).toContain(EXTENSION_FACT);
		}
		expect(branchLookups).toHaveBeenCalledTimes(1);
		// A turn appended to the branch grows the same array and keeps that answer; once the leaf moves, the
		// summary is looked up again, once.
		plain.appendMessage({ role: "user", content: "Next turn.", timestamp: Date.now() });
		expect(plain.getBranchView()).toBe(view);
		await plainSession.convertMessagesToLlm(plainSession.messages, undefined, claude);
		expect(branchLookups).toHaveBeenCalledTimes(1);
		plain.branch(compactionId);
		const movedLookups = vi.spyOn(plain.getBranchView(), "findLast");
		for (let call = 0; call < 2; call++) {
			await plainSession.convertMessagesToLlm(plainSession.messages, undefined, claude);
		}
		expect(movedLookups).toHaveBeenCalledTimes(1);
	});

	it("gives Claude the no-reasoning view of an archive a patch adds after a request found none", async () => {
		const sessionManager = SessionManager.inMemory();
		const keptId = sessionManager.appendMessage({ role: "user", content: "Kept turn.", timestamp: Date.now() });
		const compactionId = sessionManager.appendCompaction(EXTENSION_SUMMARY, "Earlier work.", keptId, 100);
		const { session } = startSession(sessionManager, gpt);
		const before = requestContent(await session.convertMessagesToLlm(session.messages, undefined, claude));
		expect(before.text).toContain(EXTENSION_FACT);
		expect(before.images).toEqual([]);

		// The patch changes the entry in place: the branch keeps its array, and the summary message stays the same.
		const branch = sessionManager.getBranchView();
		const rendered = await renderArchive(keptId);
		await sessionManager.patchEntries([{ entryId: compactionId, entry: { preserveData: rendered.preserveData } }]);
		expect(sessionManager.getBranchView()).toBe(branch);
		const after = requestContent(await session.convertMessagesToLlm(session.messages, undefined, claude));
		expect(after.text).toContain(EXTENSION_FACT);
		expect(after.text).not.toContain(REASONING);
		const variant = snapcompact.getPreservedArchive(latestCompaction(sessionManager).preserveData)!.withoutThinking!;
		expect(after.images.length).toBeGreaterThan(0);
		expect(after.images).toEqual(variant.archive.frames.map(frame => frame.data));
	});

	// Compactions written in the same millisecond with the same text: the reader goes by the summary's own entry.
	const SAME_MILLISECOND = new Date("2026-12-25T00:00:00.000Z");

	it("gives a summary its own compaction's archive only, not an older one's with the same text and time", async () => {
		setSystemTime(SAME_MILLISECOND);
		try {
			const sessionManager = SessionManager.inMemory();
			await seedArchive(sessionManager, { summary: EXTENSION_SUMMARY });
			const keptId = sessionManager.appendMessage({ role: "user", content: "Later turn.", timestamp: Date.now() });
			sessionManager.appendCompaction(EXTENSION_SUMMARY, "Earlier work.", keptId, 100);
			const [older, newer] = sessionManager.getBranch().filter(entry => entry.type === "compaction");
			expect(newer!.timestamp).toBe(older!.timestamp);
			const { session } = startSession(sessionManager, gpt);

			const sent = requestContent(await session.convertMessagesToLlm(session.messages, undefined, claude));
			expect(sent.text).toContain(EXTENSION_FACT);
			expect(sent.images).toEqual([]);
		} finally {
			setSystemTime();
		}
	});

	it("reads a summary and a copy of it alike after a compaction with its text, its time and an archive follows", async () => {
		setSystemTime(SAME_MILLISECOND);
		try {
			const sessionManager = SessionManager.inMemory();
			const keptId = sessionManager.appendMessage({ role: "user", content: "Kept turn.", timestamp: Date.now() });
			sessionManager.appendCompaction(EXTENSION_SUMMARY, "Earlier work.", keptId, 100);
			const { session } = startSession(sessionManager, gpt);
			const summary = session.messages[0]!;
			expect(summary.role).toBe("compactionSummary");
			const first = requestContent(await session.convertMessagesToLlm([summary], undefined, claude));
			expect(first.images).toEqual([]);

			// Appended in place: the branch keeps its array and the body revision, so the first answer still holds.
			const branch = sessionManager.getBranchView();
			const bodyRevision = sessionManager.bodyRevision;
			const rendered = await renderArchive(keptId);
			sessionManager.appendCompaction(EXTENSION_SUMMARY, "Earlier work.", keptId, 100, {
				preserveData: rendered.preserveData,
			});
			expect(sessionManager.getBranchView()).toBe(branch);
			expect(sessionManager.bodyRevision).toBe(bodyRevision);
			const cached = requestContent(await session.convertMessagesToLlm([summary], undefined, claude));
			const copy = requestContent(await session.convertMessagesToLlm([{ ...summary }], undefined, claude));
			expect(cached).toEqual(first);
			expect(copy).toEqual(cached);
		} finally {
			setSystemTime();
		}
	});

	it("reads no older compaction's body back from the store to find that a summary has no archive", async () => {
		const dir = path.join(tempDir, "cold");
		await fs.mkdir(dir, { recursive: true });
		const file = path.join(dir, "session.jsonl");
		// Larger than any value a cold entry keeps in memory.
		const body = "x".repeat(4096);
		const at = (second: number) => new Date(Date.UTC(2026, 0, 1, 0, 0, second)).toISOString();
		const turn = (id: string, parentId: string | null, second: number) => ({
			type: "message",
			id,
			parentId,
			timestamp: at(second),
			message: { role: "user", content: `${id} ${body}`, timestamp: second },
		});
		const header: SessionHeader = {
			type: "session",
			version: CURRENT_SESSION_VERSION,
			id: "cold-session",
			timestamp: at(0),
			cwd: dir,
		};
		// c0 lies before c1's cut (u2), so its body goes to the cold store; c1, the summary's own, holds no archive.
		const entries = [
			turn("u1", null, 1),
			{
				type: "compaction",
				id: "c0",
				parentId: "u1",
				timestamp: at(2),
				summary: `${EXTENSION_SUMMARY} ${body}`,
				firstKeptEntryId: "u1",
				tokensBefore: 1000,
			},
			turn("u2", "c0", 3),
			{
				type: "compaction",
				id: "c1",
				parentId: "u2",
				timestamp: at(4),
				summary: EXTENSION_SUMMARY,
				firstKeptEntryId: "u2",
				tokensBefore: 1000,
			},
			turn("u3", "c1", 5),
		];
		await Bun.write(file, [header, ...entries].map(entry => `${JSON.stringify(entry)}\n`).join(""));
		const manager = await SessionManager.open(file, undefined, new FileSessionStorage(), {
			suppressBreadcrumb: true,
			coldStore: true,
		});
		expect(manager.coldStoreStats().coldEntries).toBeGreaterThan(0);
		const { session } = startSession(manager, gpt);
		const before = manager.coldStoreStats();

		const sent = requestContent(await session.convertMessagesToLlm(session.messages, undefined, claude));
		expect(sent.text).toContain(EXTENSION_FACT);
		const after = manager.coldStoreStats();
		expect([after.materializations, after.hydrations]).toEqual([before.materializations, before.hydrations]);
		// The control: c0's summary is read back from the store, and the count shows it.
		expect((manager.getEntry("c0") as CompactionEntry).summary).toContain(EXTENSION_FACT);
		expect(manager.coldStoreStats().materializations).toBeGreaterThan(after.materializations);
	});

	it("sends Claude no blocks of a copied summary that lost which compaction made it, as they may hold reasoning", async () => {
		const sessionManager = SessionManager.inMemory();
		const original = await seedArchive(sessionManager, { summary: EXTENSION_SUMMARY });
		const { session } = startSession(sessionManager, gpt);
		// A structured copy (a caller's snapshot) keeps the summary's text, time and blocks, but not its compaction.
		const detached = structuredClone(session.messages);

		const { text, images } = requestContent(await session.convertMessagesToLlm(detached, undefined, claude));
		expect(text).toContain(EXTENSION_FACT);
		expect(text).not.toContain(REASONING);
		const frames = snapcompact.getPreservedArchive(original.preserveData)!.frames.map(frame => frame.data);
		expect(images.filter(image => frames.includes(image))).toEqual([]);
	});

	/**
	 * A failed turn the compaction keeps first, so the rebuild carries it on the summary (`getLeftOutTurns`). With
	 * `archive: false` the compaction holds none, and its summary no blocks, until {@link expectPatchedArchiveSent}.
	 */
	async function seedCompactionAfterFailedTurn(
		sessionManager: SessionManager,
		{ archive = true }: { archive?: boolean } = {},
	): Promise<{ failedId: string; compactionId: string }> {
		const failed: AssistantMessage = { ...assistant(gpt, []), stopReason: "error", errorMessage: "overloaded" };
		const failedId = sessionManager.appendMessage(failed);
		if (!archive) {
			const compactionId = sessionManager.appendCompaction(EXTENSION_SUMMARY, "Earlier work.", failedId, 100);
			return { failedId, compactionId };
		}
		const rendered = await renderArchive(failedId);
		const compactionId = sessionManager.appendCompaction(
			EXTENSION_SUMMARY,
			rendered.shortSummary,
			failedId,
			rendered.tokensBefore,
			{ details: rendered.details, preserveData: rendered.preserveData, method: "snapcompact" },
		);
		return { failedId, compactionId };
	}

	/** Claude's view of `messages`: the summary's own text and the no-reasoning frames of its compaction's archive. */
	function expectVariantFrames(sessionManager: SessionManager, messages: Message[] | undefined): void {
		const { text, images } = requestContent(messages);
		expect(text).toContain(EXTENSION_FACT);
		expect(text).not.toContain(REASONING);
		const variant = snapcompact.getPreservedArchive(latestCompaction(sessionManager).preserveData)!.withoutThinking!;
		expect(images.length).toBeGreaterThan(0);
		expect(images).toEqual(variant.archive.frames.map(frame => frame.data));
	}

	/**
	 * Patches an archive into a compaction that had none (as an extension can), then expects Claude to get its frames
	 * for the live messages. A summary copy with no blocks is known by nothing but the compaction it names, so this
	 * fails for a copy that lost it.
	 */
	async function expectPatchedArchiveSent(
		sessionManager: SessionManager,
		session: AgentSession,
		{ failedId, compactionId }: { failedId: string; compactionId: string },
	): Promise<void> {
		const before = requestContent(await session.convertMessagesToLlm(session.messages, undefined, claude));
		expect(before.images).toEqual([]);
		const rendered = await renderArchive(failedId);
		await sessionManager.patchEntries([{ entryId: compactionId, entry: { preserveData: rendered.preserveData } }]);
		expectVariantFrames(sessionManager, await session.convertMessagesToLlm(session.messages, undefined, claude));
	}

	/**
	 * Retries, under Claude, the empty failed turn the summary carries, and has the retried request cut off before any
	 * text. The rebuild marks the summary for that failed turn, and Retry hands it out again without the mark; the
	 * turn's check then drops the cut-off reply and marks the summary, which the request ended with, on a new copy.
	 * The session needs `replyAs: claude`: the length-stop path passes over a reply from another model, and the mock
	 * stamps its replies "mock/mock-model" otherwise.
	 */
	async function retryIntoCutOffReply(session: AgentSession, mock: MockModel): Promise<void> {
		await session.setModel(claude);
		expect(isReplyLeftOut(session.messages[0]!)).toBe(true);
		let markedAtRequest: boolean | undefined;
		mock.push(() => {
			markedAtRequest = isReplyLeftOut(session.messages[0]!);
			return { content: [], stopReason: "length" };
		});
		expect(await session.retry()).toBe(true);
		await session.waitForIdle();
		expect(markedAtRequest).toBe(false);
		// The cut-off reply left the context, and the summary it answered is marked again, without the failed turn.
		expect(session.messages.map(message => message.role)).toEqual(["compactionSummary"]);
		expect(getLeftOutTurns(session.messages[0])).toBeUndefined();
		expect(isReplyLeftOut(session.messages[0]!)).toBe(true);
	}

	it("finds the archive of a summary that carries a turn the rebuild left out right after it", async () => {
		const sessionManager = SessionManager.inMemory();
		await seedCompactionAfterFailedTurn(sessionManager);
		sessionManager.appendMessage({ role: "user", content: "Next turn.", timestamp: Date.now() });
		const { session } = startSession(sessionManager, gpt);
		// The failed turn rides on the summary, which the rebuild hands out as a copy.
		expect(getLeftOutTurns(session.messages[0])).toHaveLength(1);

		expectVariantFrames(sessionManager, await session.convertMessagesToLlm(session.messages, undefined, claude));
	});

	it("finds an archive patched in later behind a blockless summary the rebuild carries a left-out turn on", async () => {
		const sessionManager = SessionManager.inMemory();
		const ids = await seedCompactionAfterFailedTurn(sessionManager, { archive: false });
		sessionManager.appendMessage({ role: "user", content: "Next turn.", timestamp: Date.now() });
		const { session } = startSession(sessionManager, gpt);
		expect(getLeftOutTurns(session.messages[0])).toHaveLength(1);

		await expectPatchedArchiveSent(sessionManager, session, ids);
	});

	it("still sends Claude the no-reasoning frames after a Retry drops the failed turn the summary carries", async () => {
		const sessionManager = SessionManager.inMemory();
		await seedCompactionAfterFailedTurn(sessionManager);
		const { session, mock } = startSession(sessionManager, gpt);
		// The switch puts the no-reasoning copy of the summary in the live context, the failed turn riding on it.
		await session.setModel(claude);
		expect(getLeftOutTurns(session.messages[0])).toHaveLength(1);

		// Retry drops that turn from a new copy of the summary, then asks again.
		expect(await session.retry()).toBe(true);
		await session.waitForIdle();
		expect(getLeftOutTurns(session.messages[0])).toBeUndefined();
		expectVariantFrames(sessionManager, mock.calls.at(-1)?.context.messages);
	});

	it("finds an archive patched in later behind a blockless summary whose carried turn a Retry dropped", async () => {
		const sessionManager = SessionManager.inMemory();
		const ids = await seedCompactionAfterFailedTurn(sessionManager, { archive: false });
		const { session } = startSession(sessionManager, gpt);
		await session.setModel(claude);
		expect(await session.retry()).toBe(true);
		await session.waitForIdle();
		expect(getLeftOutTurns(session.messages[0])).toBeUndefined();

		await expectPatchedArchiveSent(sessionManager, session, ids);
	});

	it("still sends Claude the no-reasoning frames after the context drops a cut-off reply to the summary", async () => {
		const sessionManager = SessionManager.inMemory();
		await seedCompactionAfterFailedTurn(sessionManager);
		const { session, mock } = startSession(sessionManager, gpt, { replyAs: claude });
		await retryIntoCutOffReply(session, mock);

		expectVariantFrames(sessionManager, await session.convertMessagesToLlm(session.messages, undefined, claude));
	});

	it("finds an archive patched in later behind a blockless summary marked for a cut-off reply", async () => {
		const sessionManager = SessionManager.inMemory();
		const ids = await seedCompactionAfterFailedTurn(sessionManager, { archive: false });
		const { session, mock } = startSession(sessionManager, gpt, { replyAs: claude });
		await retryIntoCutOffReply(session, mock);

		await expectPatchedArchiveSent(sessionManager, session, ids);
	});

	it("reads a spread copy of an archived summary, which keeps its blocks, as the summary itself", async () => {
		const sessionManager = SessionManager.inMemory();
		await seedArchive(sessionManager, { summary: EXTENSION_SUMMARY });
		const { session } = startSession(sessionManager, gpt);
		const [summary, ...rest] = session.messages;

		const copy = { ...summary! };
		expectVariantFrames(sessionManager, await session.convertMessagesToLlm([copy, ...rest], undefined, claude));
	});

	it("keeps a summary's compaction through the copy that puts its secrets back", () => {
		const sessionManager = SessionManager.inMemory();
		const keptId = sessionManager.appendMessage({ role: "user", content: "Kept turn.", timestamp: Date.now() });
		const compactionId = sessionManager.appendCompaction(`${EXTENSION_SUMMARY} #S#`, "Earlier work.", keptId, 100);
		const [summary] = sessionManager.buildSessionContext().messages;
		if (summary?.role !== "compactionSummary") throw new Error("Expected the compaction summary");
		const obfuscator = {
			deobfuscate: (text: string) => text.replace("#S#", "hunter2"),
		} as unknown as SecretObfuscator;

		const [restored] = deobfuscateAgentMessages(obfuscator, [summary]);
		if (restored?.role !== "compactionSummary") throw new Error("Expected the compaction summary");
		expect(restored).not.toBe(summary);
		expect(restored.summary).toContain("hunter2");
		expect(compactionSummaryEntry(summary)?.journal).toBe(sessionManager.getJournal());
		expect(compactionSummaryEntry(summary)?.entryId).toBe(compactionId);
		expect(compactionSummaryEntry(restored)).toBe(compactionSummaryEntry(summary));
	});

	it("sends Claude the no-reasoning frames of a summary whose stored text holds a secret placeholder", async () => {
		const sessionManager = SessionManager.inMemory();
		await seedArchive(sessionManager, { summary: `${EXTENSION_SUMMARY} #S#` });
		const { session } = startSession(sessionManager, gpt);
		const obfuscator = {
			deobfuscate: (text: string) => text.replace("#S#", "hunter2"),
		} as unknown as SecretObfuscator;
		// The session reads the summary with its secret put back, so its text is not the stored one.
		const [stored, ...rest] = session.messages;
		const [summary] = deobfuscateAgentMessages(obfuscator, [stored!]);
		if (summary?.role !== "compactionSummary") throw new Error("Expected the compaction summary");
		expect(summary.summary).toContain("hunter2");

		const sent = await session.convertMessagesToLlm([summary, ...rest], undefined, claude);
		expectVariantFrames(sessionManager, sent);
		// The variant is built from the stored summary, placeholder included.
		expect(requestContent(sent).text).toContain("#S#");
	});

	/** A journal another process wrote: a kept turn and a compaction under `compactionId`, with no archive. */
	async function writeJournal(
		file: string,
		sessionId: string,
		compactionId: string,
		summary: string,
		second: number,
	): Promise<void> {
		const at = (offset: number) => new Date(Date.UTC(2026, 0, 1, 0, 0, second + offset)).toISOString();
		const header: SessionHeader = {
			type: "session",
			version: CURRENT_SESSION_VERSION,
			id: sessionId,
			timestamp: at(0),
			cwd: path.dirname(file),
		};
		const entries = [
			{
				type: "message",
				id: "kept",
				parentId: null,
				timestamp: at(1),
				message: { role: "user", content: "Kept turn.", timestamp: 1 },
			},
			{
				type: "compaction",
				id: compactionId,
				parentId: "kept",
				timestamp: at(2),
				summary,
				firstKeptEntryId: "kept",
				tokensBefore: 1000,
			},
		];
		await fs.mkdir(path.dirname(file), { recursive: true });
		await Bun.write(file, [header, ...entries].map(entry => `${JSON.stringify(entry)}\n`).join(""));
	}

	function openJournal(file: string): Promise<SessionManager> {
		return SessionManager.open(file, path.dirname(file), new FileSessionStorage(), { suppressBreadcrumb: true });
	}

	function summaryOf(sessionManager: SessionManager): AgentMessage {
		return sessionManager.buildSessionContext().messages.find(message => message.role === "compactionSummary")!;
	}

	it("gives a summary held from before a fork none of the archive the fork's copy of its compaction takes", async () => {
		const sessionManager = SessionManager.create(tempDir, path.join(tempDir, "fork-held"));
		const keptId = sessionManager.appendMessage({ role: "user", content: "Parent turn.", timestamp: Date.now() });
		const compactionId = sessionManager.appendCompaction(EXTENSION_SUMMARY, "Earlier work.", keptId, 100);
		sessionManager.appendMessage(assistant(gpt, [{ type: "text", text: "Parent reply." }]));
		await sessionManager.flush();
		const parentSessionId = sessionManager.getSessionId();
		const held = summaryOf(sessionManager);
		const rendered = await renderArchive(keptId);

		// The fork holds the entries under the same ids; its copy of the compaction then takes other text and an archive.
		expect(await sessionManager.fork()).toBeDefined();
		expect(sessionManager.getSessionId()).not.toBe(parentSessionId);
		const forked = latestCompaction(sessionManager);
		expect(forked.id).toBe(compactionId);
		forked.summary = "The fork's own summary.";
		forked.preserveData = rendered.preserveData;
		await sessionManager.rewriteEntries();
		const { session } = startSession(sessionManager, gpt);

		const own = requestContent(await session.convertMessagesToLlm(session.messages, undefined, claude));
		expect(own.images.length).toBeGreaterThan(0);
		const fromParent = requestContent(await session.convertMessagesToLlm([held], undefined, claude));
		expect(fromParent.images).toEqual([]);
		expect(fromParent.text).toContain(EXTENSION_FACT);
	});

	it("gives a summary none of the archive another journal keeps under its compaction's id", async () => {
		const other = SessionManager.inMemory();
		await seedArchive(other, { summary: EXTENSION_SUMMARY });
		const reusedId = latestCompaction(other).id;
		// Other text and another time under the same id.
		const file = path.join(tempDir, "reused-id", "session.jsonl");
		await writeJournal(file, "reused-id-session", reusedId, "Another journal's summary: the build is green.", 10);
		const held = summaryOf(await openJournal(file));
		const { session } = startSession(other, gpt);

		const own = requestContent(await session.convertMessagesToLlm(session.messages, undefined, claude));
		expect(own.images.length).toBeGreaterThan(0);
		const sent = requestContent(await session.convertMessagesToLlm([held], undefined, claude));
		expect(sent.images).toEqual([]);
		expect(sent.text).toContain("the build is green");
	});

	it("gives a summary none of the archive a copy of its journal under the same header id takes", async () => {
		const file = path.join(tempDir, "same-id", "session.jsonl");
		await writeJournal(file, "same-id-session", "c-same", EXTENSION_SUMMARY, 20);
		const copyFile = path.join(tempDir, "same-id-copy", "session.jsonl");
		await fs.mkdir(path.dirname(copyFile), { recursive: true });
		await fs.copyFile(file, copyFile);
		const journal = await openJournal(file);
		const held = summaryOf(journal);
		const copy = await openJournal(copyFile);
		expect(copy.getSessionId()).toBe(journal.getSessionId());
		const rendered = await renderArchive("kept");
		await copy.patchEntries([{ entryId: "c-same", entry: { preserveData: rendered.preserveData } }]);
		const { session } = startSession(copy, gpt);

		const own = requestContent(await session.convertMessagesToLlm(session.messages, undefined, claude));
		expect(own.images.length).toBeGreaterThan(0);
		const sent = requestContent(await session.convertMessagesToLlm([held], undefined, claude));
		expect(sent.images).toEqual([]);
		expect(sent.text).toContain(EXTENSION_FACT);
	});

	it("still finds a summary's archive after its journal moves to another directory", async () => {
		const cwdA = path.join(tempDir, "move-a");
		const cwdB = path.join(tempDir, "move-b");
		await fs.mkdir(cwdA, { recursive: true });
		await fs.mkdir(cwdB, { recursive: true });
		const sessionManager = SessionManager.create(cwdA, path.join(tempDir, "move-sessions-a"));
		await seedArchive(sessionManager, { summary: EXTENSION_SUMMARY });
		// Built before the move.
		const { session } = startSession(sessionManager, gpt);
		await sessionManager.ensureOnDisk();
		const before = sessionManager.getSessionFile();
		const sessionId = sessionManager.getSessionId();

		await sessionManager.moveTo(cwdB, path.join(tempDir, "move-sessions-b"));
		expect(sessionManager.getSessionFile()).not.toBe(before);
		expect(sessionManager.getSessionId()).toBe(sessionId);
		expectVariantFrames(sessionManager, await session.convertMessagesToLlm(session.messages, undefined, claude));
	});

	it("keeps the live conversation's archive through a fork, and none for a copy of its summary held from before", async () => {
		const sessionManager = SessionManager.create(tempDir, path.join(tempDir, "fork-live"));
		await seedArchive(sessionManager, { summary: EXTENSION_SUMMARY });
		const { session } = startSession(sessionManager, gpt);
		await sessionManager.ensureOnDisk();
		// A copy that shares the summary's blocks, as an extension could keep one.
		const held = { ...session.messages[0]! };
		expect(held.role).toBe("compactionSummary");
		expectVariantFrames(sessionManager, await session.convertMessagesToLlm([held], undefined, claude));
		const sessionId = sessionManager.getSessionId();

		expect(await session.fork()).toBe(true);
		expect(sessionManager.getSessionId()).not.toBe(sessionId);
		expectVariantFrames(sessionManager, await session.convertMessagesToLlm(session.messages, undefined, claude));
		const fromBefore = requestContent(await session.convertMessagesToLlm([held], undefined, claude));
		expect(fromBefore.images).toEqual([]);
		expect(fromBefore.text).toContain(EXTENSION_FACT);
		expect(fromBefore.text).not.toContain(REASONING);
	});

	it("writes no variant into a journal the session took up while it rendered one for another", async () => {
		const sessionManager = SessionManager.create(tempDir, path.join(tempDir, "render-switch"));
		await seedArchive(sessionManager, { summary: EXTENSION_SUMMARY });
		await sessionManager.ensureOnDisk();
		const file = sessionManager.getSessionFile()!;
		// A copy of the journal: the same entries under the same ids, no variant yet.
		const copyFile = path.join(tempDir, "render-switch-copy", path.basename(file));
		await fs.mkdir(path.dirname(copyFile), { recursive: true });
		await fs.copyFile(file, copyFile);
		const { session } = startSession(sessionManager, gpt);
		const compact = snapcompact.compact;
		const started = Promise.withResolvers<void>();
		const release = Promise.withResolvers<void>();
		vi.spyOn(snapcompact, "compact").mockImplementation(async (...args) => {
			started.resolve();
			await release.promise;
			return compact(...args);
		});

		const converting = session.convertMessagesToLlm(session.messages, undefined, claude);
		await started.promise;
		await sessionManager.setSessionFile(copyFile);
		release.resolve();
		await converting;
		const stored = snapcompact.getPreservedArchive(latestCompaction(sessionManager).preserveData);
		expect(stored?.frames.length).toBeGreaterThan(0);
		expect(stored?.withoutThinking).toBeUndefined();
	});

	it("keeps the frames through a tool turn its journal is copied in, and after it", async () => {
		const sessionManager = SessionManager.create(tempDir, path.join(tempDir, "fork-mid-turn"));
		await seedArchive(sessionManager, { summary: EXTENSION_SUMMARY });
		await sessionManager.ensureOnDisk();
		const { session, mock } = startSession(sessionManager, claude);
		const sessionId = sessionManager.getSessionId();
		// The first request forks the journal under the running turn, which nothing tells the session of.
		mock.push(async () => {
			await sessionManager.fork();
			return { content: [{ type: "toolCall", name: "missing_tool", arguments: {} }] };
		});
		await session.prompt("Continue.");
		await session.waitForIdle();
		expect(sessionManager.getSessionId()).not.toBe(sessionId);
		expect(mock.calls.length).toBeGreaterThanOrEqual(2);

		expectVariantFrames(sessionManager, mock.calls[1]?.context.messages);
		expectVariantFrames(sessionManager, await session.convertMessagesToLlm(session.messages, undefined, claude));
	});

	/**
	 * A session on `sessionManager` whose persistence listeners `notify` calls as a subagent transcript's follow of its
	 * parent's copy does: a notice that names no moved-off session, from `from` to the manager's file now.
	 */
	function startNotifiedSession(sessionManager: SessionManager): {
		session: AgentSession;
		notify: (from: string) => void;
	} {
		const listeners: ((notice: SessionPersistenceNotice) => void)[] = [];
		const subscribe = sessionManager.onPersistenceNotice.bind(sessionManager);
		vi.spyOn(sessionManager, "onPersistenceNotice").mockImplementation(listener => {
			listeners.push(listener);
			return subscribe(listener);
		});
		const { session } = startSession(sessionManager, gpt);
		expect(listeners.length).toBeGreaterThan(0);
		const notify = (from: string) => {
			const notice: SessionPersistenceNotice = {
				reason: "open-elsewhere",
				from,
				to: sessionManager.getSessionFile()!,
			};
			expect(sessionManager.movedOffSessionId(notice)).toBeUndefined();
			for (const listener of listeners) listener(notice);
		};
		return { session, notify };
	}

	it("follows a copy a persistence notice names no moved-off session for, before the next model call", async () => {
		const sessionManager = SessionManager.create(tempDir, path.join(tempDir, "follow-notice"));
		await seedArchive(sessionManager, { summary: EXTENSION_SUMMARY });
		await sessionManager.ensureOnDisk();
		const { session, notify } = startNotifiedSession(sessionManager);
		const file = sessionManager.getSessionFile()!;
		// The transcript goes on in a copy of its journal, and the notice names no session moved off.
		await sessionManager.fork();
		notify(file);

		// A side request before the next model call.
		expectVariantFrames(sessionManager, await session.convertMessagesToLlm(session.messages, undefined, claude));
	});

	it("follows a copy again into messages installed after it with summaries linked to the journal left", async () => {
		const sessionManager = SessionManager.create(tempDir, path.join(tempDir, "follow-installed"));
		await seedArchive(sessionManager, { summary: EXTENSION_SUMMARY });
		await sessionManager.ensureOnDisk();
		const { session, notify } = startNotifiedSession(sessionManager);
		// A context built before the copy, as a session switch builds one before it installs it.
		const builtBefore = session.agent.state.messages.slice();
		expect(builtBefore[0]?.role).toBe("compactionSummary");
		const file = sessionManager.getSessionFile()!;
		await sessionManager.fork();
		notify(file);
		expect(session.agent.state.messages[0]).not.toBe(builtBefore[0]);

		// Installed after the follow, its summary still names the journal left behind; the next notice moves it too.
		session.agent.replaceMessages(builtBefore);
		expect(session.agent.state.messages[0]).toBe(builtBefore[0]);
		notify(file);
		expect(session.agent.state.messages[0]).not.toBe(builtBefore[0]);
		expectVariantFrames(sessionManager, await session.convertMessagesToLlm(session.messages, undefined, claude));

		// The control: an append grows the same array, and nothing is followed again.
		const live = session.agent.state.messages;
		const replace = vi.spyOn(session.agent, "replaceMessages");
		session.agent.appendMessage({ role: "user", content: "Next turn.", timestamp: Date.now() });
		notify(file);
		expect(replace).not.toHaveBeenCalled();
		expect(session.agent.state.messages).toBe(live);
	});

	/** Weak references to the session's live message array, its compaction summary, and that summary's blocks. */
	function weakRefsToLiveHistory(session: AgentSession): {
		messages: WeakRef<object>;
		summary: WeakRef<object>;
		blocks: WeakRef<object>;
	} {
		const messages = session.agent.state.messages;
		const summary = messages.find(message => message.role === "compactionSummary");
		if (summary?.role !== "compactionSummary" || !summary.blocks) throw new Error("Expected a summary with blocks");
		return { messages: new WeakRef(messages), summary: new WeakRef(summary), blocks: new WeakRef(summary.blocks) };
	}

	/** A weak reference to an object nothing else holds: the control that a full collection runs. */
	function weakRefToUnattached(): WeakRef<object> {
		return new WeakRef({ unattached: true });
	}

	it("keeps none of the history a manual snapcompact replaced alive after a model call followed it", async () => {
		const sessionManager = SessionManager.create(tempDir, path.join(tempDir, "retention"));
		await seedArchive(sessionManager);
		for (const message of archivedTurns()) sessionManager.appendMessage(message);
		const { session, mock } = startSession(sessionManager, gpt, {
			settings: Settings.isolated({ "compaction.enabled": false, "compaction.keepRecentTokens": 1 }),
		});
		// One model call: the reader marks the live message array it followed the journal in.
		await session.prompt("Continue.");
		await session.waitForIdle();
		// The mock keeps each request's context, which holds the history; nothing here reads it.
		mock.calls.splice(0);
		const before = session.agent.state.messages.length;
		const history = weakRefsToLiveHistory(session);
		const control = weakRefToUnattached();

		await session.compact(undefined, { mode: "snapcompact" });
		await sessionManager.flush();
		expect(before).toBeGreaterThan(80);
		expect(session.agent.state.messages.length).toBeLessThan(5);
		Bun.gc(true);
		expect(control.deref()).toBeUndefined();
		expect(history.messages.deref()).toBeUndefined();
		expect(history.summary.deref()).toBeUndefined();
		expect(history.blocks.deref()).toBeUndefined();
	});

	/** Weak references to the manager's loaded branch, its first entry, and the body of the message entry `keptId`. */
	function weakRefsToLoadedBranch(
		sessionManager: SessionManager,
		keptId: string,
	): { branch: WeakRef<object>; first: WeakRef<object>; keptBody: WeakRef<object> } {
		const branch = sessionManager.getLoadedBranch();
		const kept = branch.find(entry => entry.id === keptId);
		if (kept?.type !== "message" || !branch[0]) throw new Error("Expected the kept turn on the branch");
		return { branch: new WeakRef(branch), first: new WeakRef(branch[0]), keptBody: new WeakRef(kept.message) };
	}

	it("keeps none of the branch /new left alive after a text-only request looked for a summary's archive", async () => {
		const sessionManager = SessionManager.create(tempDir, path.join(tempDir, "retention-new"));
		for (const message of archivedTurns()) sessionManager.appendMessage(message);
		const keptId = sessionManager.appendMessage({ role: "user", content: "Kept turn.", timestamp: Date.now() });
		// A legacy compaction: no method and no archive, so a reader without image input looks for one and finds none.
		sessionManager.appendCompaction("Earlier work.", "Earlier work.", keptId, 100);
		sessionManager.appendMessage(assistant(deepseek, [{ type: "text", text: "Kept reply." }]));
		await sessionManager.ensureOnDisk();
		const { session, mock } = startSession(sessionManager, deepseek);
		await session.prompt("Continue.");
		await session.waitForIdle();
		// The mock keeps each request's context, which holds the history; nothing here reads it.
		mock.calls.splice(0);
		const left = weakRefsToLoadedBranch(sessionManager, keptId);
		const control = weakRefToUnattached();

		// /new empties the live message array in place and leaves the branch.
		expect(await session.newSession()).toBe(true);
		expect(session.agent.state.messages).toEqual([]);
		Bun.gc(true);
		expect(control.deref()).toBeUndefined();
		expect(left.branch.deref()).toBeUndefined();
		expect(left.first.deref()).toBeUndefined();
		expect(left.keptBody.deref()).toBeUndefined();
	});

	it("keeps the frames of a run's first request when its journal is copied while its route is chosen", async () => {
		const sessionManager = SessionManager.create(tempDir, path.join(tempDir, "fork-route"));
		await seedArchive(sessionManager, { summary: EXTENSION_SUMMARY });
		await sessionManager.ensureOnDisk();
		const { session, mock } = startSession(sessionManager, claude);
		const sessionId = sessionManager.getSessionId();
		// The run holds its own copy of the messages while its route is chosen; the journal is forked meanwhile.
		session.agent.setRouteHook(async request => {
			await sessionManager.fork();
			return { model: request.model };
		});
		await session.prompt("Continue.");
		await session.waitForIdle();
		expect(sessionManager.getSessionId()).not.toBe(sessionId);

		expectVariantFrames(sessionManager, mock.calls[0]?.context.messages);
	});

	it("gives a summary held from before a move off its file none of the archive the sibling's compaction takes", async () => {
		const file = path.join(tempDir, "move-off", "session.jsonl");
		await writeJournal(file, "move-off-session", "c-move", EXTENSION_SUMMARY, 30);
		// Another manager in this process writes the journal first.
		const owner = await openJournal(file);
		owner.appendMessage({ role: "user", content: "Owner turn.", timestamp: Date.now() });
		await owner.flush();
		try {
			const second = await openJournal(file);
			// Built while the second manager still names the file the first one writes.
			expect(second.getSessionFile()).toBe(file);
			const held = summaryOf(second);
			const sessionId = second.getSessionId();
			second.appendMessage({ role: "user", content: "Second turn.", timestamp: Date.now() });
			await second.flush();
			// Moved off to a sibling under a new id; the sibling's compaction then takes an archive.
			expect(second.getSessionFile()).not.toBe(file);
			expect(second.getSessionId()).not.toBe(sessionId);
			const rendered = await renderArchive("kept");
			await second.patchEntries([{ entryId: "c-move", entry: { preserveData: rendered.preserveData } }]);
			const { session } = startSession(second, gpt);

			const own = requestContent(await session.convertMessagesToLlm(session.messages, undefined, claude));
			expect(own.images.length).toBeGreaterThan(0);
			const fromBefore = requestContent(await session.convertMessagesToLlm([held], undefined, claude));
			expect(fromBefore.images).toEqual([]);
			expect(fromBefore.text).toContain(EXTENSION_FACT);
		} finally {
			await owner.close();
		}
	});

	// A large session resumes read from its newest compaction on: the entries before the cut stay unread, and a
	// path walk that reaches them throws. Side requests must decide the same way there, without reading them.
	it("gives side requests to Claude no reasoning after a resume read from the newest compaction on, reading no history and deciding once", async () => {
		const cwd = path.join(tempDir, "partial-side-requests");
		const sessionDir = path.join(cwd, "sessions");
		/** Stores a session whose older turns fill most of its file, then `seed`'s compaction, and resumes it alone. */
		async function resume(seed: (manager: SessionManager) => Promise<unknown>): Promise<SessionManager> {
			const manager = SessionManager.create(cwd, sessionDir);
			const older = "o".repeat(100_000);
			for (let turn = 0; turn < 12; turn++) {
				manager.appendMessage({ role: "user", content: `older turn ${turn}: ${older}`, timestamp: Date.now() });
				manager.appendMessage(assistant(gpt, [{ type: "text", text: `older reply ${turn}` }]));
			}
			await seed(manager);
			await manager.flush();
			const sessionFile = manager.getSessionFile()!;
			await manager.close();
			const resumed = await SessionManager.open(sessionFile, sessionDir, undefined, { suppressBreadcrumb: true });
			expect(resumed.isHistoryLoaded()).toBe(false);
			return resumed;
		}

		const archived = await resume(manager => seedArchive(manager, { summary: EXTENSION_SUMMARY }));
		const { session } = startSession(archived, gpt);
		const archiveScans = vi.spyOn(snapcompact, "archiveIncludesThinking");
		const scansAtCall: number[] = [];
		const imagesAtCall: string[][] = [];
		for (let call = 0; call < 3; call++) {
			const sent = requestContent(await session.convertMessagesToLlm(session.messages, undefined, claude));
			scansAtCall.push(archiveScans.mock.calls.length);
			imagesAtCall.push(sent.images);
			expect(sent.text).toContain(EXTENSION_FACT);
			expect(sent.text).not.toContain(REASONING);
		}
		expect(scansAtCall[0]).toBeGreaterThan(0);
		expect(scansAtCall.slice(1)).toEqual([scansAtCall[0]!, scansAtCall[0]!]);
		// The frames sent are the no-reasoning variant's (`getBranch()` would walk past the cut).
		const compaction = archived.getLoadedBranch().findLast(entry => entry.type === "compaction");
		if (compaction?.type !== "compaction") throw new Error("Expected the resumed compaction entry");
		const variant = snapcompact.getPreservedArchive(compaction.preserveData)?.withoutThinking;
		if (!variant) throw new Error("Expected the archive's no-reasoning variant");
		expect(snapcompact.archiveSourceText(variant.archive)).not.toContain(REASONING);
		const variantFrames = variant.archive.frames.map(frame => frame.data);
		expect(variantFrames.length).toBeGreaterThan(0);
		expect(imagesAtCall).toEqual([variantFrames, variantFrames, variantFrames]);
		expect(archived.isHistoryLoaded()).toBe(false);

		const plain = await resume(async manager => {
			const keptId = manager.appendMessage({ role: "user", content: "Kept turn.", timestamp: Date.now() });
			manager.appendCompaction(EXTENSION_SUMMARY, "Earlier work.", keptId, 100);
			manager.appendMessage(assistant(gpt, [{ type: "text", text: "Kept reply." }]));
		});
		const plainSession = startSession(plain, gpt).session;
		// The branch as far back as the manager holds it: the whole branch once the history is loaded.
		const branchLookups = vi.spyOn(plain.getLoadedBranch(), "findLast");
		for (let call = 0; call < 3; call++) {
			const sent = requestContent(await plainSession.convertMessagesToLlm(plainSession.messages, undefined, claude));
			expect(sent.text).toContain(EXTENSION_FACT);
		}
		expect(branchLookups).toHaveBeenCalledTimes(1);
		expect(plain.isHistoryLoaded()).toBe(false);
	});
});
