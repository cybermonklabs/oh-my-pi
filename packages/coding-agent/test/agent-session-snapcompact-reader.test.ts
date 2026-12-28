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
import { Agent, type AgentMessage, Tokenizer } from "@oh-my-pi/pi-agent-core";
import type { CompactionSummaryMessage } from "@oh-my-pi/pi-agent-core/compaction/messages";
import type { AssistantMessage, Context, Message, Model } from "@oh-my-pi/pi-ai";
import { restoreAnthropicFallback } from "@oh-my-pi/pi-ai/providers/anthropic";
import { createMockModel, type MockModel } from "@oh-my-pi/pi-ai/providers/mock";
import { getLeftOutTurns, isReplyLeftOut } from "@oh-my-pi/pi-ai/utils/block-symbols";
import { type GeneratedProvider, getBundledModel } from "@oh-my-pi/pi-catalog/models";
import { ModelRegistry } from "@oh-my-pi/pi-coding-agent/config/model-registry";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { deobfuscateAgentMessages } from "@oh-my-pi/pi-coding-agent/secrets/message-transform";
import type { SecretObfuscator } from "@oh-my-pi/pi-coding-agent/secrets/obfuscator";
import { AgentSession } from "@oh-my-pi/pi-coding-agent/session/agent-session";
import { AuthStorage } from "@oh-my-pi/pi-coding-agent/session/auth-storage";
import {
	compactionArchiveKey,
	compactionSummaryEntry,
} from "@oh-my-pi/pi-coding-agent/session/compaction-summary-entry";
import { type EntryPatch, toEntryPatchData } from "@oh-my-pi/pi-coding-agent/session/entry-patches";
import { convertToLlm } from "@oh-my-pi/pi-coding-agent/session/messages";
import { PROVIDER_FALLBACKS_ENTRY_TYPE } from "@oh-my-pi/pi-coding-agent/session/open-facts";
import {
	type CompactionEntry,
	CURRENT_SESSION_VERSION,
	type SessionHeader,
} from "@oh-my-pi/pi-coding-agent/session/session-entries";
import { SessionHistoryNotLoadedError } from "@oh-my-pi/pi-coding-agent/session/session-history-error";
import { SessionMaintenance, type SessionMaintenanceHost } from "@oh-my-pi/pi-coding-agent/session/session-maintenance";
import { SessionManager, type SessionPersistenceNotice } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import { registerSessionReducer } from "@oh-my-pi/pi-coding-agent/session/session-reducers";
import { FileSessionStorage } from "@oh-my-pi/pi-coding-agent/session/session-storage";
import { SessionTools } from "@oh-my-pi/pi-coding-agent/session/session-tools";
import { getAgentDir, setAgentDir } from "@oh-my-pi/pi-utils";
import * as snapcompact from "@oh-my-pi/snapcompact";

const REASONING = "PRIVATE-REASONING";

function isRecord(value: unknown): value is Record<string, unknown> {
	return typeof value === "object" && value !== null;
}

/**
 * A reducer registered for the whole file, so every resume record it writes is built under the same reducer settings,
 * whose value {@link probeLimit} changes where a case needs a read of the branch from the cut to check them again.
 */
let probeLimit = 1;
registerSessionReducer(
	{
		id: "arr2.bound-probe",
		version: 1,
		scope: "path",
		retains: "nothing",
		init: () => ({ seen: 0 }),
		step: state => {
			state.seen++;
		},
		read: state => state.seen,
		validate: (state): state is { seen: number } => isRecord(state) && typeof state.seen === "number",
	},
	{ settings: () => ({ limit: probeLimit }) },
);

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

/** Archived turns long enough to image the middle even without their reasoning; `tag` marks each reply. */
function archivedTurns(tag = ""): Message[] {
	const filler = "the quick brown fox jumps over the lazy dog. ".repeat(20);
	return Array.from({ length: 40 }, (_, i) => [
		{ role: "user" as const, content: `turn ${i}: ${filler}`, timestamp: Date.now() },
		assistant(gpt, [
			{ type: "thinking", thinking: `${REASONING} ${i}: ${filler}\n\n${REASONING} ${i} continued: ${filler}` },
			{ type: "text", text: `reply ${i}: ${tag}${filler}` },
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
	async function renderArchive(keptId: string, tag?: string): Promise<snapcompact.CompactionResult> {
		const rendered = await snapcompact.compact(
			{
				firstKeptEntryId: keptId,
				messagesToSummarize: archivedTurns(tag),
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
		await session.dispose();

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
		// A later one reads the branch from the cut again, whose check refuses once the model context needs entries
		// before the bound (as a replicated compaction can make it).
		vi.spyOn(resumedManager, "getBranchFromCut").mockImplementation(() => {
			throw new SessionHistoryNotLoadedError("read the branch from the cut");
		});
		await expect(session.convertMessagesToLlm(session.messages, undefined, claude)).rejects.toThrow(
			SessionHistoryNotLoadedError,
		);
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

	/**
	 * Append, as a writer that takes no lease does, an entry patch record of `patches` to `sessionManager`'s journal;
	 * after this session's own writes reach it, unless `flush` is false (a write of this session is in flight).
	 */
	async function patchElsewhere(sessionManager: SessionManager, patches: EntryPatch[], flush = true): Promise<string> {
		if (flush) await sessionManager.flush();
		const sessionFile = sessionManager.getSessionFile()!;
		const lines = Bun.JSONL.parse(await Bun.file(sessionFile).text()) as { id: string }[];
		const record = {
			type: "custom",
			customType: "entry_patch",
			data: toEntryPatchData(patches),
			id: `foreign-${crypto.randomUUID().slice(0, 8)}`,
			parentId: lines.at(-1)!.id,
			timestamp: new Date().toISOString(),
		};
		await fs.appendFile(sessionFile, `${JSON.stringify(record)}\n`);
		return record.id;
	}

	/** The compaction summary of `messages`. */
	function liveSummary(messages: readonly AgentMessage[]): CompactionSummaryMessage {
		const summary = messages.find(message => message.role === "compactionSummary");
		if (summary?.role !== "compactionSummary") throw new Error("Expected a compaction summary");
		return summary;
	}

	it("sends, in that same request, patches of frozen notes the archive renders' own writes took in", async () => {
		const cwd = path.join(tempDir, "render-takes-in");
		const sessionDir = path.join(cwd, "sessions");
		const sessionManager = SessionManager.create(cwd, sessionDir);
		const original = await seedArchive(sessionManager);
		const noteId = sessionManager.appendCustomMessageEntry("foreign.note", "OLD FROZEN NOTE", true);
		const laterId = sessionManager.appendCustomMessageEntry("foreign.later", "OLD LATER NOTE", true);
		await sessionManager.flush();
		const { session, mock } = startSession(sessionManager, claude);
		for (const customType of ["foreign.note", "foreign.later"]) {
			const live = session.agent.state.messages.find(
				message => message.role === "custom" && message.customType === customType,
			);
			if (!live) throw new Error(`Expected ${customType} in the live messages`);
			Object.freeze(live);
		}
		const sessionFile = sessionManager.getSessionFile()!;
		/** Append, as a writer that takes no lease does, a patch of `entryId`'s content. */
		const commitElsewhere = async (entryId: string, content: string, id: string): Promise<void> => {
			const lines = Bun.JSONL.parse(await Bun.file(sessionFile).text()) as { id: string }[];
			const record = {
				type: "custom",
				customType: "entry_patch",
				data: toEntryPatchData([{ entryId, entry: { content } }]),
				id,
				parentId: lines.at(-1)!.id,
				timestamp: new Date().toISOString(),
			};
			await fs.appendFile(sessionFile, `${JSON.stringify(record)}\n`);
		};
		// Claude's first request makes the render store the archive's no-reasoning variant (patchEntries). Just before
		// that write, the other writer patches the first note, which the render's write takes in: after this request's
		// own take-in ran.
		const patchEntries = sessionManager.patchEntries.bind(sessionManager);
		let committed = false;
		vi.spyOn(sessionManager, "patchEntries").mockImplementation(async (...args) => {
			if (!committed) {
				committed = true;
				await commitElsewhere(noteId, "NOTE PATCHED BY ANOTHER WRITER", "foreign02");
			}
			return patchEntries(...args);
		});
		// The render run again for that note writes too: the other writer patches the later note first, which that
		// write takes in.
		const render = SessionMaintenance.prototype.renderArchiveForModel;
		let renders = 0;
		let committedLater = false;
		vi.spyOn(SessionMaintenance.prototype, "renderArchiveForModel").mockImplementation(async function (
			this: SessionMaintenance,
			...args
		) {
			renders++;
			await render.apply(this, args);
			if (committed && !committedLater && renders > 1) {
				committedLater = true;
				await commitElsewhere(laterId, "LATER NOTE PATCHED BY ANOTHER WRITER", "foreign03");
				await sessionManager.patchEntries([
					{ entryId: latestCompaction(sessionManager).id, entry: { tokensAfter: 4321 } },
				]);
			}
		});

		await session.prompt("Continue.");

		const sent = JSON.stringify(mock.calls[0]?.context.messages ?? []);
		expect({
			committed,
			committedLater,
			patchedSent: sent.includes("NOTE PATCHED BY ANOTHER WRITER"),
			laterPatchedSent: sent.includes("LATER NOTE PATCHED BY ANOTHER WRITER"),
			oldSent: sent.includes("OLD FROZEN NOTE"),
			oldLaterSent: sent.includes("OLD LATER NOTE"),
		}).toEqual({
			committed: true,
			committedLater: true,
			patchedSent: true,
			laterPatchedSent: true,
			oldSent: false,
			oldLaterSent: false,
		});
		expectVariantSent(sessionManager, original, mock.calls[0]?.context);
	});

	it.each(["settling", "rereading a competing variant", "releasing a held prompt"])(
		"sends the patched note when the archive's variant write takes in a patch across the resume cut before %s",
		async nextReader => {
			const cwd = path.join(tempDir, `render-takes-in-before-cut-${nextReader}`);
			const sessionDir = path.join(cwd, "sessions");
			const creator = SessionManager.create(cwd, sessionDir);
			const older = creator.appendCustomMessageEntry("foreign.older", "OLDER NOTE BEFORE PATCH", true);
			appendOlderTurns(creator);
			const original = await seedArchive(creator);
			const recent = creator.appendCustomMessageEntry("foreign.recent", "RECENT NOTE BEFORE PATCH", true);
			const manager = await openFromCut(creator, sessionDir);
			await creator.close();
			const { session, mock } = startSession(manager, claude, {
				settings: Settings.isolated({ "compaction.enabled": false, "providers.cacheRetention": "long" }),
			});
			const competingVariant = "VARIANT STORED BY THE OTHER WRITER";
			const foreignPatches: EntryPatch[] = [
				{ entryId: older, entry: { content: "OLDER NOTE AFTER PATCH" } },
				{ entryId: recent, entry: { content: "RECENT NOTE AFTER PATCH" } },
			];
			if (nextReader === "rereading a competing variant") {
				const compaction = manager.getLoadedBranch().findLast(entry => entry.type === "compaction");
				if (!compaction) throw new Error("Expected the loaded compaction");
				foreignPatches.push({
					entryId: compaction.id,
					entry: {
						preserveData: withVariant(
							compaction,
							textVariant(compaction, competingVariant, original.preserveData),
						),
					},
				});
			}
			let adoptedWithHistoryUnread = false;
			const keptPrompt = Object.getOwnPropertyDescriptor(SessionTools.prototype, "keepsStoredPromptBytes")!;
			if (nextReader === "releasing a held prompt") {
				// Select the held-prompt path after adoption. Its real cache lookup reads the resumed journal.
				Object.defineProperty(SessionTools.prototype, "keepsStoredPromptBytes", {
					...keptPrompt,
					get: () => adoptedWithHistoryUnread,
				});
			}
			const patchEntries = manager.patchEntries.bind(manager);
			let patchId: string | undefined;
			vi.spyOn(manager, "patchEntries").mockImplementation(async patches => {
				if (patchId !== undefined) return patchEntries(patches);
				patchId = await patchElsewhere(manager, foreignPatches, false);
				// The variant write itself adopts the append. The earlier request hook has already run.
				await patchEntries(patches);
				adoptedWithHistoryUnread = manager.getEntry(patchId) !== undefined && !manager.isHistoryLoaded();
			});

			try {
				await session.prompt("Continue after the variant write.");
				expect(adoptedWithHistoryUnread).toBe(true);
				expect({
					requests: mock.calls.length,
					error: session.getLastAssistantMessage()?.errorMessage,
					historyLoaded: manager.isHistoryLoaded(),
				}).toEqual({ requests: 1, error: undefined, historyLoaded: true });
				const sent = JSON.stringify(mock.calls[0]?.context.messages);
				expect(sent).toContain("RECENT NOTE AFTER PATCH");
				expect(sent).not.toContain("RECENT NOTE BEFORE PATCH");
				expect(sent).toContain("OLDER NOTE AFTER PATCH");
				expect(sent).not.toContain("OLDER NOTE BEFORE PATCH");
				expect(manager.getEntry(older)).toMatchObject({ content: "OLDER NOTE AFTER PATCH" });
				expect(sent).not.toContain(competingVariant);
				expect(manager.getBranch().some(entry => entry.type === "compaction")).toBe(false);
			} finally {
				Object.defineProperty(SessionTools.prototype, "keepsStoredPromptBytes", keptPrompt);
				// Dispose reads the active branch to record the exit. Leave it readable even when the request failed.
				await manager.loadHistory();
			}
		},
	);

	it("records a provider fallback after rendering the archive and before sending a request with no foreign write", async () => {
		const manager = SessionManager.inMemory();
		await seedArchive(manager);
		const { session, mock } = startSession(manager, claude);
		await session.prompt("Store the archive variant first.");
		const providerState = session.agent.providerSessionState;
		if (!providerState) throw new Error("Expected provider state");
		const fallback = {
			api: "anthropic-messages",
			baseUrl: claude.baseUrl,
			modelId: claude.id,
			off: "strict-tools",
		} as const;
		restoreAnthropicFallback(providerState, fallback);
		const record = () =>
			manager
				.getEntries()
				.findLast(entry => entry.type === "custom" && entry.customType === PROVIDER_FALLBACKS_ENTRY_TYPE);
		expect(record()).toBeUndefined();
		const render = SessionMaintenance.prototype.renderArchiveForModel;
		let afterRender: unknown;
		let atRequest: unknown;
		vi.spyOn(SessionMaintenance.prototype, "renderArchiveForModel").mockImplementation(async function (
			this: SessionMaintenance,
			...args
		) {
			await render.apply(this, args);
			if (args[0]) afterRender = record();
		});
		mock.push(() => {
			atRequest = record();
			return { content: ["ok"] };
		});

		await session.prompt("Continue with the provider fallback.");

		expect(mock.calls).toHaveLength(2);
		expect(afterRender).toBeUndefined();
		expect(atRequest).toMatchObject({ data: { version: 1, fallbacks: [fallback] } });
	});

	it("reads a variant already committed by another writer without rendering a local one first", async () => {
		const cwd = path.join(tempDir, "variant-before-request");
		const manager = SessionManager.create(cwd, path.join(cwd, "sessions"));
		await seedArchive(manager, { summary: EXTENSION_SUMMARY });
		const { session, mock } = startSession(manager, claude);
		const compaction = latestCompaction(manager);
		const marker = "VARIANT ALREADY COMMITTED";
		await patchElsewhere(manager, [
			{ entryId: compaction.id, entry: { preserveData: withVariant(compaction, textVariant(compaction, marker)) } },
		]);
		const render = vi.spyOn(snapcompact, "compact");

		await session.prompt("Continue with the committed variant.");

		expect(mock.calls).toHaveLength(1);
		expect(requestContent(mock.calls[0]?.context.messages).text).toContain(marker);
		expect(render).not.toHaveBeenCalled();
	});

	it("renders a replay's replacement summary when the running array keeps its first message", async () => {
		const cwd = path.join(tempDir, "reshape-after-first-message");
		const manager = SessionManager.create(cwd, path.join(cwd, "sessions"));
		const { failedId } = await seedCarriedReply(manager);
		const { session, mock } = startSession(manager, claude);
		const prefix: AgentMessage = {
			role: "custom",
			customType: "live-prefix",
			content: "LIVE PREFIX BEFORE THE SUMMARY",
			attribution: "agent",
			display: false,
			timestamp: Date.now(),
		};
		session.agent.replaceMessages([prefix, ...session.messages]);
		await session.prompt("Store the reader's variant.");
		const variantFrames = requestContent(mock.calls[0]?.context.messages).images;
		expect(variantFrames.length).toBeGreaterThan(0);
		// The display rebuilds between scan and conversion. The running array keeps its original first message
		// and still holds the old carrier, which its own replay has to replace after the scan.
		const render = SessionMaintenance.prototype.renderArchiveForModel;
		let patched = false;
		vi.spyOn(SessionMaintenance.prototype, "renderArchiveForModel").mockImplementation(async function (
			this: SessionMaintenance,
			...args
		) {
			await render.apply(this, args);
			if (patched || args[0]?.[0] !== prefix) return;
			patched = true;
			await patchElsewhere(
				manager,
				[{ entryId: failedId, message: { content: [{ type: "text", text: "PATCHED CARRIED REPLY" }] } }],
				false,
			);
			expect(await manager.takeInForeignWrites()).toBe(true);
			const rebuilt = session.buildDisplaySessionContext().messages;
			session.agent.replaceMessages([prefix, ...(await this.messagesForModel(rebuilt, claude))]);
		});

		await session.prompt("Continue after the replay.");

		expect(patched).toBe(true);
		expect(mock.calls).toHaveLength(2);
		const sent = mock.calls[1]?.context.messages;
		expect(JSON.stringify(sent)).toContain("LIVE PREFIX BEFORE THE SUMMARY");
		expect(JSON.stringify(sent)).toContain("PATCHED CARRIED REPLY");
		expect(requestContent(sent).images).toEqual(variantFrames);
	});

	it("sends a no-reasoning variant another writer patched after the request's archive render, in that request", async () => {
		const cwd = path.join(tempDir, "variant-patch");
		const sessionDir = path.join(cwd, "sessions");
		const sessionManager = SessionManager.create(cwd, sessionDir);
		await seedArchive(sessionManager);
		const { session, mock } = startSession(sessionManager, claude);
		// The first request stores the variant, and the second's render reads it as stored.
		await session.prompt("Continue.");
		await sessionManager.flush();
		const compaction = latestCompaction(sessionManager);
		type Slot = { withoutThinking: snapcompact.ArchiveView };
		const preserveData = structuredClone(compaction.preserveData) as Record<string, Slot>;
		const slot = preserveData[snapcompact.PRESERVE_KEY];
		if (!slot?.withoutThinking) throw new Error("Expected the stored no-reasoning variant");
		// Only the variant changes: the original archive, and the summary every other reader sees, stay.
		const renderedSummary = `${slot.withoutThinking.renderedSummary}\nVARIANT PATCHED BY ANOTHER WRITER`;
		slot.withoutThinking.renderedSummary = renderedSummary;
		slot.withoutThinking.summary = snapcompact.viewSummary(compaction.summary, renderedSummary, true);
		// After the second request's regular archive render, the other writer patches the stored variant, and an own
		// write takes it in, before conversion.
		const render = SessionMaintenance.prototype.renderArchiveForModel;
		let committed = false;
		vi.spyOn(SessionMaintenance.prototype, "renderArchiveForModel").mockImplementation(async function (
			this: SessionMaintenance,
			...args
		) {
			await render.apply(this, args);
			if (committed) return;
			committed = true;
			await patchElsewhere(sessionManager, [{ entryId: compaction.id, entry: { preserveData } }], false);
			await sessionManager.patchEntries([{ entryId: compaction.id, entry: { tokensAfter: 4321 } }]);
		});

		await session.prompt("Continue after the other writer's variant.");

		const { text } = requestContent(mock.calls[1]?.context.messages);
		expect({
			committed,
			requests: mock.calls.length,
			variantPatchSent: text.includes("VARIANT PATCHED BY ANOTHER WRITER"),
			reasoningSent: text.includes(REASONING),
		}).toEqual({ committed: true, requests: 2, variantPatchSent: true, reasoningSent: false });
	});

	it("keeps sending the no-reasoning variant after another writer patched the compaction, and shows the patch live", async () => {
		const cwd = path.join(tempDir, "foreign-patch");
		const sessionDir = path.join(cwd, "sessions");
		const sessionManager = SessionManager.create(cwd, sessionDir);
		const original = await seedArchive(sessionManager);
		const { session, mock } = startSession(sessionManager, claude);
		await session.prompt("Continue.");
		const variantFrames = expectVariantSent(sessionManager, original, mock.calls[0]?.context);
		const before = liveSummary(session.messages);

		// A writer that takes no lease patches the compaction (its dead-end warning and the tokens after it); the next
		// prompt's request takes it in while the live messages hold Claude's copy of the summary.
		const compaction = latestCompaction(sessionManager);
		await patchElsewhere(sessionManager, [
			{ entryId: compaction.id, entry: { warning: "FOREIGN DEAD-END WARNING", tokensAfter: 4242 } },
		]);

		await session.prompt("Continue after the other writer's patch.");

		expect(latestCompaction(sessionManager).warning).toBe("FOREIGN DEAD-END WARNING");
		expectVariantSent(sessionManager, original, mock.calls[1]?.context, variantFrames);
		const after = liveSummary(session.messages);
		expect({
			requests: mock.calls.length,
			before: [before.warning, before.tokensAfter === 4242],
			warning: after.warning,
			tokensAfter: after.tokensAfter,
			// Still Claude's copy: the summary and frames of the no-reasoning view.
			summary: after.summary.includes("¶think:") || after.summary.includes(REASONING),
			images: after.images?.map(image => image.data),
		}).toEqual({
			requests: 2,
			before: [undefined, false],
			warning: "FOREIGN DEAD-END WARNING",
			tokensAfter: 4242,
			summary: false,
			images: variantFrames,
		});
	});

	it("shows a compaction's patch on a reader's summary cached before it, once the session switches back to that reader", async () => {
		const cwd = path.join(tempDir, "foreign-patch-readers");
		const sessionDir = path.join(cwd, "sessions");
		const sessionManager = SessionManager.create(cwd, sessionDir);
		const original = await seedArchive(sessionManager);
		const { session, mock } = startSession(sessionManager, claude);
		// Claude's copy of the summary, then DeepSeek's: each reader's copy is cached.
		await session.prompt("Continue.");
		const variantFrames = expectVariantSent(sessionManager, original, mock.calls[0]?.context);
		await session.setModel(deepseek);
		await session.prompt("Continue under DeepSeek.");
		const compaction = latestCompaction(sessionManager);
		await patchElsewhere(sessionManager, [
			{ entryId: compaction.id, entry: { warning: "FOREIGN DEAD-END WARNING", tokensAfter: 4242 } },
		]);
		// DeepSeek's request takes the patch in.
		await session.prompt("Continue after the other writer's patch.");
		const underDeepSeek = liveSummary(session.messages);

		await session.setModel(claude);

		const underClaude = liveSummary(session.messages);
		expect({
			requests: mock.calls.length,
			deepseek: [underDeepSeek.warning, underDeepSeek.tokensAfter, underDeepSeek.images],
			claude: [underClaude.warning, underClaude.tokensAfter],
			claudeImages: underClaude.images?.map(image => image.data),
			claudeReasoning: underClaude.summary.includes(REASONING),
		}).toEqual({
			requests: 3,
			deepseek: ["FOREIGN DEAD-END WARNING", 4242, undefined],
			claude: ["FOREIGN DEAD-END WARNING", 4242],
			claudeImages: variantFrames,
			claudeReasoning: false,
		});
	});

	it("fails a request whose archive a write replaces at each render, before any provider request", async () => {
		const sessionManager = SessionManager.inMemory();
		await seedArchive(sessionManager, { summary: EXTENSION_SUMMARY });
		const compaction = latestCompaction(sessionManager);
		const other = await renderArchive(compaction.firstKeptEntryId, "OTHER ");
		const archives = [compaction.preserveData, other.preserveData];
		const { session, mock } = startSession(sessionManager, gpt);
		// Each render of the request's archive meets a write that puts another archive in place.
		const render = SessionMaintenance.prototype.renderArchiveForModel;
		let renders = 0;
		vi.spyOn(SessionMaintenance.prototype, "renderArchiveForModel").mockImplementation(async function (
			this: SessionMaintenance,
			...args
		) {
			await render.apply(this, args);
			if (args[0] === undefined) return;
			renders++;
			await sessionManager.patchEntries([
				{ entryId: compaction.id, entry: { preserveData: archives[renders % 2] } },
			]);
		});

		let failure: unknown;
		await session.prompt("Continue.").catch(error => {
			failure = error;
		});
		await session.waitForIdle();

		const outcome = session.getLastAssistantMessage();
		expect({
			renders,
			requests: mock.calls.length,
			reported: `${String(failure ?? "")} ${outcome?.errorMessage ?? ""}`.includes("kept changing the archive"),
		}).toEqual({ renders: 3, requests: 0, reported: true });
	});

	/** A failed reply with text the compaction keeps first, carried on the summary, and a prompt after it. */
	async function seedCarriedReply(
		sessionManager: SessionManager,
	): Promise<{ failedId: string; compactionId: string }> {
		const failed: AssistantMessage = {
			...assistant(gpt, [{ type: "text", text: "CARRIED FAILED REPLY" }]),
			stopReason: "error",
			errorMessage: "overloaded",
		};
		const failedId = sessionManager.appendMessage(failed);
		const rendered = await renderArchive(failedId);
		const compactionId = sessionManager.appendCompaction(
			EXTENSION_SUMMARY,
			rendered.shortSummary,
			failedId,
			rendered.tokensBefore,
			{ details: rendered.details, preserveData: rendered.preserveData, method: "snapcompact" },
		);
		sessionManager.appendMessage({ role: "user", content: "Next turn.", timestamp: Date.now() });
		return { failedId, compactionId };
	}

	it("sends another writer's patch of the failed reply Claude's copy of a summary carries", async () => {
		const cwd = path.join(tempDir, "carried-reply");
		const sessionManager = SessionManager.create(cwd, path.join(cwd, "sessions"));
		const { failedId } = await seedCarriedReply(sessionManager);
		const { session, mock } = startSession(sessionManager, claude);
		await session.prompt("Continue.");
		const carrier = liveSummary(session.messages);
		const before = JSON.stringify(mock.calls[0]?.context.messages ?? []);
		await patchElsewhere(sessionManager, [
			{ entryId: failedId, message: { content: [{ type: "text", text: "PATCHED CARRIED REPLY" }] } },
		]);

		await session.prompt("Continue after the other writer's patch.");

		const sent = JSON.stringify(mock.calls[1]?.context.messages ?? []);
		expect({
			carried: getLeftOutTurns(carrier)?.length,
			before: [before.includes("CARRIED FAILED REPLY"), before.includes(REASONING)],
			requests: mock.calls.length,
			patched: sent.includes("PATCHED CARRIED REPLY"),
			stale: sent.includes("CARRIED FAILED REPLY"),
			reasoning: sent.includes(REASONING),
		}).toEqual({
			carried: 1,
			before: [true, false],
			requests: 2,
			patched: true,
			stale: false,
			reasoning: false,
		});
	});

	it("sends another writer's patch of a carried failed reply's text after a patch of the archive rebuilt the summary", async () => {
		const cwd = path.join(tempDir, "carried-reply-rebuilt");
		const sessionManager = SessionManager.create(cwd, path.join(cwd, "sessions"));
		const { failedId, compactionId } = await seedCarriedReply(sessionManager);
		const { session, mock } = startSession(sessionManager, gpt);
		const built = liveSummary(session.messages);
		const other = await renderArchive(failedId, "OTHER ");
		await sessionManager.patchEntries([{ entryId: compactionId, entry: { preserveData: other.preserveData } }]);
		// GPT reads the summary rebuilt with the archive put in place, the failed reply riding on it.
		await session.prompt("Continue.");
		const rebuilt = liveSummary(session.messages);
		await patchElsewhere(sessionManager, [
			{ entryId: failedId, message: { content: [{ type: "text", text: "PATCHED CARRIED REPLY" }] } },
		]);

		await session.prompt("Continue after the other writer's patch.");

		const sent = JSON.stringify(mock.calls[1]?.context.messages ?? []);
		expect({
			rebuilt: rebuilt !== built && getLeftOutTurns(rebuilt)?.length === 1,
			requests: mock.calls.length,
			patched: sent.includes("PATCHED CARRIED REPLY"),
			stale: sent.includes("CARRIED FAILED REPLY"),
		}).toEqual({ rebuilt: true, requests: 2, patched: true, stale: false });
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

	it("gives Claude the archive a patch adds in a tool loop after the loop's first request found none", async () => {
		const sessionManager = SessionManager.inMemory();
		const keptId = sessionManager.appendMessage({ role: "user", content: "Kept turn.", timestamp: Date.now() });
		const compactionId = sessionManager.appendCompaction(EXTENSION_SUMMARY, "Earlier work.", keptId, 100);
		const rendered = await renderArchive(keptId);
		const { session, mock } = startSession(sessionManager, claude);
		// The loop's first request finds no archive; its tool turn then gives the compaction one in place.
		mock.push(async () => {
			await sessionManager.patchEntries([{ entryId: compactionId, entry: { preserveData: rendered.preserveData } }]);
			return { content: [{ type: "toolCall", name: "missing_tool", arguments: {} }] };
		});
		await session.prompt("Continue.");
		await session.waitForIdle();
		expect(mock.calls).toHaveLength(2);
		const first = requestContent(mock.calls[0]?.context.messages);
		expect(first.text).toContain(EXTENSION_FACT);
		expect(first.images).toEqual([]);

		const second = requestContent(mock.calls[1]?.context.messages);
		expect(second.text).toContain(EXTENSION_FACT);
		expect(second.text).not.toContain(REASONING);
		const variant = snapcompact.getPreservedArchive(latestCompaction(sessionManager).preserveData)?.withoutThinking;
		expect(second.images.length).toBeGreaterThan(0);
		expect(second.images).toEqual(variant?.archive.frames.map(frame => frame.data) ?? []);
	});

	it("sends a summary without the archive a patch removes after requests found it", async () => {
		const sessionManager = SessionManager.inMemory();
		const keptId = sessionManager.appendMessage({ role: "user", content: "Kept turn.", timestamp: Date.now() });
		const compactionId = sessionManager.appendCompaction(EXTENSION_SUMMARY, "Earlier work.", keptId, 100);
		const { session } = startSession(sessionManager, gpt);
		// A text reader in a window of another size than DeepSeek's: a view of its own, not read before the removal.
		const smallDeepseek: Model = { ...deepseek, contextWindow: 20_000 };
		const readers = [smallDeepseek, claude, deepseek];
		const request = async (model: Model) =>
			requestContent(await session.convertMessagesToLlm(session.messages, undefined, model));
		const plain: { text: string; images: string[] }[] = [];
		for (const model of readers) plain.push(await request(model));
		for (const sent of plain) {
			expect(sent.text).toContain(EXTENSION_FACT);
			expect(sent.text).not.toContain(PLAIN_LEGEND);
			expect(sent.images).toEqual([]);
		}

		const rendered = await renderArchive(keptId);
		await sessionManager.patchEntries([{ entryId: compactionId, entry: { preserveData: rendered.preserveData } }]);
		const found = await request(claude);
		expect(found.text).toContain(PLAIN_LEGEND);
		expect(found.images.length).toBeGreaterThan(0);
		expect((await request(deepseek)).text).toContain(
			imagedReply(snapcompact.getPreservedArchive(rendered.preserveData)!),
		);

		// A patch removes the archive in place, leaving an empty slot; the compaction and its summary message stay.
		await sessionManager.patchEntries([
			{ entryId: compactionId, entry: { preserveData: { [snapcompact.PRESERVE_KEY]: {} } } },
		]);
		expect(snapcompact.getPreservedArchive(latestCompaction(sessionManager).preserveData)).toBeUndefined();
		for (const [index, model] of readers.entries()) {
			expect(await request(model)).toEqual(plain[index]!);
		}
	});

	it("sends the archive a patch puts in place of the one requests found", async () => {
		const sessionManager = SessionManager.inMemory();
		await seedArchive(sessionManager, { summary: EXTENSION_SUMMARY });
		const compaction = latestCompaction(sessionManager);
		const { session } = startSession(sessionManager, gpt);
		const request = async (model: Model) =>
			requestContent(await session.convertMessagesToLlm(session.messages, undefined, model));
		const variantFrames = () =>
			snapcompact
				.getPreservedArchive(latestCompaction(sessionManager).preserveData)
				?.withoutThinking?.archive.frames.map(frame => frame.data) ?? [];
		const REPLACED = "REPLACED-ARCHIVE ";
		const before = await request(claude);
		expect(before.images.length).toBeGreaterThan(0);
		expect(before.images).toEqual(variantFrames());
		expect((await request(deepseek)).text).not.toContain(REPLACED);

		const replacement = await renderArchive(compaction.firstKeptEntryId, REPLACED);
		await sessionManager.patchEntries([
			{ entryId: compaction.id, entry: { preserveData: replacement.preserveData } },
		]);
		expect(latestCompaction(sessionManager)).toBe(compaction);
		expect((await request(deepseek)).text).toContain(`reply 39: ${REPLACED}`);
		const after = await request(claude);
		expect(after.text).toContain(EXTENSION_FACT);
		expect(after.text).not.toContain(REASONING);
		expect(after.images.length).toBeGreaterThan(0);
		expect(after.images).not.toEqual(before.images);
		expect(after.images).toEqual(variantFrames());
	});

	it("reads a summary's archive again after a patch replaces it, with no branch search, and not after its variant is stored, the same archive is written again or another field changes", async () => {
		const sessionManager = SessionManager.inMemory();
		await seedArchive(sessionManager, { summary: EXTENSION_SUMMARY });
		const compaction = latestCompaction(sessionManager);
		const { session } = startSession(sessionManager, gpt);
		const lookups = vi.spyOn(sessionManager.getLoadedBranch(), "findLast");
		const archiveScans = vi.spyOn(snapcompact, "archiveIncludesThinking");
		// The view of a stored variant: read again only when another writer stores one, not after this session's own.
		const variantReads = vi.spyOn(snapcompact, "viewWithoutThinking");
		const request = async () =>
			requestContent(await session.convertMessagesToLlm(session.messages, undefined, claude));
		const counts = () => [lookups.mock.calls.length, archiveScans.mock.calls.length, variantReads.mock.calls.length];
		// The first request finds the archive, decides it replays reasoning, and stores the variant beside it.
		const first = await request();
		expect(snapcompact.getPreservedArchive(compaction.preserveData)?.withoutThinking).toBeDefined();
		const found = counts();
		expect(found[0]).toBe(1);
		const revision = sessionManager.bodyRevision;
		await sessionManager.patchEntries([{ entryId: compaction.id, entry: { tokensAfter: 123 } }]);
		expect(sessionManager.bodyRevision).toBeGreaterThan(revision);
		expect(await request()).toEqual(first);
		expect(counts()).toEqual(found);
		// The same archive written again (a patch keeps a copy of what it is given) and a full collection, which takes the
		// slot the entry held, before the next request: the archive is still the one found, read with no lookup, no scan
		// and no variant read.
		const written = weakRefsToArchive(sessionManager, compaction);
		await sessionManager.patchEntries([
			{ entryId: compaction.id, entry: { preserveData: structuredClone(compaction.preserveData) } },
		]);
		await collectGarbage();
		expect(written.slot.deref()).toBeUndefined();
		expect(await request()).toEqual(first);
		expect(counts()).toEqual(found);

		const replacement = await renderArchive(compaction.firstKeptEntryId, "REPLACED-ARCHIVE ");
		await sessionManager.patchEntries([
			{ entryId: compaction.id, entry: { preserveData: replacement.preserveData } },
		]);
		expect((await request()).images).not.toEqual(first.images);
		const [lookupsAfter, scansAfter] = counts();
		// The compaction is the same entry: the replacement is read without searching the branch.
		expect(lookupsAfter).toBe(found[0]!);
		expect(scansAfter).toBeGreaterThan(found[1]!);
	});

	it("reads the archive a patch writes into the objects the entry already holds", async () => {
		const sessionManager = SessionManager.inMemory();
		await seedArchive(sessionManager, { summary: EXTENSION_SUMMARY });
		const compaction = latestCompaction(sessionManager);
		const { session } = startSession(sessionManager, gpt);
		const request = async (model: Model) =>
			requestContent(await session.convertMessagesToLlm(session.messages, undefined, model));
		const IN_PLACE = "IN-PLACE-ARCHIVE ";
		const before = await request(gpt);
		expect(before.images.length).toBeGreaterThan(0);
		expect((await request(deepseek)).text).not.toContain(IN_PLACE);

		// Another archive's fields written into the slot the entry holds, and that object passed back: a patch keeps an
		// object the entry already holds.
		const rendered = await renderArchive(compaction.firstKeptEntryId, IN_PLACE);
		const slot = compaction.preserveData?.[snapcompact.PRESERVE_KEY] as Record<string, unknown>;
		for (const field of Object.keys(slot)) delete slot[field];
		Object.assign(slot, rendered.preserveData?.[snapcompact.PRESERVE_KEY]);
		await sessionManager.patchEntries([{ entryId: compaction.id, entry: { preserveData: compaction.preserveData } }]);
		expect(compaction.preserveData?.[snapcompact.PRESERVE_KEY]).toBe(slot);
		expect((await request(deepseek)).text).toContain(`reply 39: ${IN_PLACE}`);
		const after = await request(gpt);
		expect(after.images.length).toBeGreaterThan(0);
		expect(after.images).not.toEqual(before.images);
	});

	it("reads the archive an append observer puts in place while the variant of the one before is written", async () => {
		const sessionManager = SessionManager.inMemory();
		await seedArchive(sessionManager, { summary: EXTENSION_SUMMARY });
		const compaction = latestCompaction(sessionManager);
		const { session } = startSession(sessionManager, gpt);
		const REPLACED = "REPLACED-ARCHIVE ";
		const replacement = await renderArchive(compaction.firstKeptEntryId, REPLACED);
		// The record of the variant's write reaches the observer before that write returns.
		const observe = sessionManager.onEntryAppended;
		let replaced = false;
		sessionManager.onEntryAppended = entry => {
			observe?.(entry);
			if (replaced || entry.type !== "custom" || entry.customType !== "entry_patch") return;
			replaced = true;
			void sessionManager.patchEntries([
				{ entryId: compaction.id, entry: { preserveData: replacement.preserveData } },
			]);
		};
		const sent = requestContent(await session.convertMessagesToLlm(session.messages, undefined, claude));
		expect(replaced).toBe(true);
		const variant = snapcompact.getPreservedArchive(latestCompaction(sessionManager).preserveData)?.withoutThinking;
		expect(variant && snapcompact.archiveSourceText(variant.archive)).toContain(`reply 0: ${REPLACED}`);
		expect(sent.text).not.toContain(REASONING);
		expect(sent.images.length).toBeGreaterThan(0);
		expect(sent.images).toEqual(variant?.archive.frames.map(frame => frame.data) ?? []);
	});

	/** A distinguishable text-only layout of the same accepted archive source. */
	function textVariant(
		compaction: CompactionEntry,
		renderedSummary: string,
		preserveData = compaction.preserveData,
	): snapcompact.ArchiveView {
		const source = snapcompact.getPreservedArchive(preserveData);
		if (!source) throw new Error("Expected archive source for the variant");
		const text = snapcompact.archiveTextWithoutThinking(source);
		return {
			forEntry: compaction.id,
			renderedSummary,
			summary: snapcompact.viewSummary(compaction.summary, renderedSummary, true),
			archive: { frames: [], totalChars: text.length, truncatedChars: 0, text, textHead: text },
		};
	}

	/** `compaction`'s preserveData with `variant` stored beside its archive, which stays as it is. */
	function withVariant(compaction: CompactionEntry, variant: unknown): Record<string, unknown> {
		const slot = compaction.preserveData?.[snapcompact.PRESERVE_KEY];
		return {
			...compaction.preserveData,
			[snapcompact.PRESERVE_KEY]: { ...(slot as object), withoutThinking: variant },
		};
	}

	it("sends Claude the no-reasoning variant a patch stores beside an archive in place of the one it rendered", async () => {
		const sessionManager = SessionManager.inMemory();
		await seedArchive(sessionManager, { summary: EXTENSION_SUMMARY });
		const compaction = latestCompaction(sessionManager);
		const { session } = startSession(sessionManager, gpt);
		const request = async () =>
			requestContent(await session.convertMessagesToLlm(session.messages, undefined, claude));
		// The first request renders the variant and stores it.
		expect((await request()).images.length).toBeGreaterThan(0);

		const MARKER = "variant-only marker: deployment window confirmed";
		await sessionManager.patchEntries([
			{ entryId: compaction.id, entry: { preserveData: withVariant(compaction, textVariant(compaction, MARKER)) } },
		]);
		const after = await request();
		expect(after.text).toContain(MARKER);
		expect(after.images).toEqual([]);
	});

	it("keeps the variant another writer stores beside an archive while this session renders its own", async () => {
		const sessionManager = SessionManager.inMemory();
		await seedArchive(sessionManager, { summary: EXTENSION_SUMMARY });
		const compaction = latestCompaction(sessionManager);
		const { session } = startSession(sessionManager, gpt);
		const MARKER = "variant-only marker: deployment window confirmed";
		const render = snapcompact.compact;
		vi.spyOn(snapcompact, "compact").mockImplementationOnce(async (...args) => {
			await sessionManager.patchEntries([
				{
					entryId: compaction.id,
					entry: { preserveData: withVariant(compaction, textVariant(compaction, MARKER)) },
				},
			]);
			return render(...args);
		});
		const request = async () =>
			requestContent(await session.convertMessagesToLlm(session.messages, undefined, claude));
		// The request that saw the variant change sends the stored one.
		const first = await request();
		expect(first.text).toContain(MARKER);
		expect(first.text).not.toContain(REASONING);
		const stored = snapcompact.getPreservedArchive(latestCompaction(sessionManager).preserveData)?.withoutThinking;
		expect(stored?.summary).toContain(MARKER);
		expect((await request()).text).toContain(MARKER);
	});

	it("stores no variant of the archive it rendered beside another a reload and a patch put in place meanwhile", async () => {
		const sessionManager = SessionManager.create(tempDir, path.join(tempDir, "reload-render"));
		await seedArchive(sessionManager, { summary: EXTENSION_SUMMARY });
		await sessionManager.ensureOnDisk();
		const { session } = startSession(sessionManager, gpt);
		const REPLACED = "REPLACED-ARCHIVE ";
		const replacement = await renderArchive(latestCompaction(sessionManager).firstKeptEntryId, REPLACED);
		const render = snapcompact.compact;
		// While the variant renders, the journal is read again and the compaction read back gets another archive.
		vi.spyOn(snapcompact, "compact").mockImplementationOnce(async (...args) => {
			await sessionManager.setSessionFile(sessionManager.getSessionFile()!);
			const reloaded = latestCompaction(sessionManager);
			await sessionManager.patchEntries([
				{ entryId: reloaded.id, entry: { preserveData: replacement.preserveData } },
			]);
			return render(...args);
		});
		// The request that saw the entry read back sends the variant of the archive in place.
		const first = requestContent(await session.convertMessagesToLlm(session.messages, undefined, claude));
		expect(first.text).toContain(`reply 0: ${REPLACED}`);
		expect(first.text).not.toContain(REASONING);
		// The archive in place stays, with no variant of the one before beside it.
		const stored = snapcompact.getPreservedArchive(latestCompaction(sessionManager).preserveData);
		expect(stored?.text).toContain(`reply 0: ${REPLACED}`);
		const variant = stored?.withoutThinking;
		expect(variant === undefined || snapcompact.archiveSourceText(variant.archive)?.includes(REPLACED)).toBe(true);
	});

	it("finds the archive a patch puts in place after the session reads its journal again", async () => {
		const sessionManager = SessionManager.create(tempDir, path.join(tempDir, "reload"));
		await seedArchive(sessionManager, { summary: EXTENSION_SUMMARY });
		await sessionManager.ensureOnDisk();
		const { session } = startSession(sessionManager, gpt);
		const request = async () =>
			requestContent(await session.convertMessagesToLlm(session.messages, undefined, deepseek));
		const REPLACED = "REPLACED-ARCHIVE ";
		expect((await request()).text).not.toContain(REPLACED);

		// A reload of the same journal keeps its identity and installs entries read again.
		const journal = sessionManager.getJournal();
		const before = latestCompaction(sessionManager);
		await sessionManager.setSessionFile(sessionManager.getSessionFile()!);
		expect(sessionManager.getJournal()).toBe(journal);
		const reloaded = latestCompaction(sessionManager);
		expect(reloaded).not.toBe(before);
		const replacement = await renderArchive(reloaded.firstKeptEntryId, REPLACED);
		await sessionManager.patchEntries([{ entryId: reloaded.id, entry: { preserveData: replacement.preserveData } }]);
		expect((await request()).text).toContain(`reply 39: ${REPLACED}`);
	});

	it("sends and stores the variant of an archive a patch puts in place while the variant of the one before renders", async () => {
		const sessionManager = SessionManager.inMemory();
		await seedArchive(sessionManager, { summary: EXTENSION_SUMMARY });
		const compaction = latestCompaction(sessionManager);
		const { session } = startSession(sessionManager, gpt);
		const REPLACED = "REPLACED-ARCHIVE ";
		const replacement = await renderArchive(compaction.firstKeptEntryId, REPLACED);
		const render = snapcompact.compact;
		vi.spyOn(snapcompact, "compact").mockImplementationOnce(async (...args) => {
			await sessionManager.patchEntries([
				{ entryId: compaction.id, entry: { preserveData: replacement.preserveData } },
			]);
			return render(...args);
		});
		const request = async () =>
			requestContent(await session.convertMessagesToLlm(session.messages, undefined, claude));
		const first = await request();
		expect(first.text).not.toContain(REASONING);
		// The variant stored beside the archive in place is its own, not the one the request began rendering.
		const stored = snapcompact.getPreservedArchive(latestCompaction(sessionManager).preserveData);
		expect(stored?.text).toContain(`reply 0: ${REPLACED}`);
		const variant = stored?.withoutThinking;
		expect(variant && snapcompact.archiveSourceText(variant.archive)).toContain(`reply 0: ${REPLACED}`);
		// The request that saw the archive change reads it again, and sends that variant.
		expect(first.images.length).toBeGreaterThan(0);
		expect(first.images).toEqual(variant?.archive.frames.map(frame => frame.data) ?? []);
		expect((await request()).images).toEqual(first.images);
	});

	it("gives Claude no reasoning from an archive with some a patch puts in place of one without", async () => {
		const sessionManager = SessionManager.inMemory();
		const keptId = sessionManager.appendMessage({ role: "user", content: "Kept turn.", timestamp: Date.now() });
		const text = "¶user: when is the deployment window?\n¶ai: on Friday";
		const plain: snapcompact.Archive = {
			frames: [],
			totalChars: text.length,
			truncatedChars: 0,
			text,
			textHead: text,
		};
		expect(snapcompact.archiveIncludesThinking(EXTENSION_SUMMARY, plain)).toBe(false);
		const compactionId = sessionManager.appendCompaction(EXTENSION_SUMMARY, "Earlier work.", keptId, 100, {
			preserveData: { [snapcompact.PRESERVE_KEY]: plain },
		});
		const { session } = startSession(sessionManager, gpt);
		const request = async () =>
			requestContent(await session.convertMessagesToLlm(session.messages, undefined, claude));
		// Claude reads the archive as built: it replays no reasoning.
		expect((await request()).text).toContain("on Friday");

		const rendered = await renderArchive(keptId);
		await sessionManager.patchEntries([{ entryId: compactionId, entry: { preserveData: rendered.preserveData } }]);
		const after = await request();
		expect(after.text).toContain(EXTENSION_FACT);
		expect(after.text).not.toContain("on Friday");
		expect(after.text).not.toContain(REASONING);
		expect(after.images.length).toBeGreaterThan(0);
	});

	it("looks GPT's summary built without an archive up once per branch, and not again after another patch", async () => {
		const sessionManager = SessionManager.inMemory();
		const keptId = sessionManager.appendMessage({ role: "user", content: "Kept turn.", timestamp: Date.now() });
		const compactionId = sessionManager.appendCompaction(EXTENSION_SUMMARY, "Earlier work.", keptId, 100);
		const { session } = startSession(sessionManager, gpt);
		const lookups = vi.spyOn(sessionManager.getLoadedBranch(), "findLast");
		const request = async () => requestContent(await session.convertMessagesToLlm(session.messages, undefined, gpt));
		// The first request finds the compaction on this branch, to tell whether a patch has given it an archive since.
		const first = await request();
		expect(first.text).toContain(EXTENSION_FACT);
		expect(lookups).toHaveBeenCalledTimes(1);
		await sessionManager.patchEntries([{ entryId: compactionId, entry: { tokensAfter: 123 } }]);
		expect(await request()).toEqual(first);
		expect(lookups).toHaveBeenCalledTimes(1);
	});

	it("counts locally the archive a second patch puts in place of the one a model call refreshed its summary to", async () => {
		const sessionManager = SessionManager.inMemory();
		await seedArchive(sessionManager, { summary: EXTENSION_SUMMARY });
		const compaction = latestCompaction(sessionManager);
		const messages = sessionManager.buildSessionContext().messages;
		const agent = new Agent({ initialState: { model: gpt, systemPrompt: [], tools: [], messages } });
		const host = {
			agent,
			settings: Settings.isolated({ "compaction.enabled": false }),
			model: () => gpt,
			messages: () => agent.state.messages,
			nonMessageTokenSource: () => ({}),
			sessionManager,
			buildDisplaySessionContext: (model: Model = gpt) => sessionManager.buildSessionContext({ model }),
			getContextUsage: () => undefined,
			getContextAnswer: () => undefined,
		} as unknown as SessionMaintenanceHost;
		const maintenance = new SessionMaintenance(host);
		const counted: AgentMessage[] = [];
		const countMessages = Tokenizer.prototype.countMessages;
		vi.spyOn(Tokenizer.prototype, "countMessages").mockImplementation(function (this: Tokenizer, ...args) {
			counted.push(...args[0]);
			return countMessages.apply(this, args);
		});
		// The summary a local count of GPT's request reads.
		const countedSummary = () => {
			counted.length = 0;
			maintenance.contextFitsModel(gpt);
			return JSON.stringify(counted.find(message => message.role === "compactionSummary"));
		};
		const textArchive = (marker: string) => {
			const text = `¶ai: ${marker}`;
			const archive: snapcompact.Archive = {
				frames: [],
				totalChars: text.length,
				truncatedChars: 0,
				text,
				textHead: text,
			};
			return { [snapcompact.PRESERVE_KEY]: archive };
		};

		// A model call after the first patch puts the summary as it reads now in the live messages.
		await sessionManager.patchEntries([
			{ entryId: compaction.id, entry: { preserveData: textArchive("FIRST-PATCH") } },
		]);
		await maintenance.renderArchiveForModel();
		expect(JSON.stringify(agent.state.messages)).toContain("FIRST-PATCH");
		expect(countedSummary()).toContain("FIRST-PATCH");

		// A second patch before the next call: the local count reads the archive now in place.
		await sessionManager.patchEntries([
			{ entryId: compaction.id, entry: { preserveData: textArchive("SECOND-PATCH") } },
		]);
		const summary = countedSummary();
		expect(summary).toContain("SECOND-PATCH");
		expect(summary).not.toContain("FIRST-PATCH");
	});

	// A summary is built with its archive's blocks on it. Readers that take the summary as built (GPT reads frames and
	// reasoning; DeepSeek reads an archive that already reads as text as built) must not keep reading an archive a patch
	// has removed or replaced since.
	it("gives GPT and DeepSeek the summary without the archive it was built with once a patch removes it", async () => {
		const sessionManager = SessionManager.inMemory();
		const original = await seedArchive(sessionManager, { summary: EXTENSION_SUMMARY });
		const compaction = latestCompaction(sessionManager);
		const { session } = startSession(sessionManager, gpt);
		const request = async (model: Model) =>
			requestContent(await session.convertMessagesToLlm(session.messages, undefined, model));
		const marker = imagedReply(snapcompact.getPreservedArchive(original.preserveData)!);
		expect((await request(gpt)).images.length).toBeGreaterThan(0);
		expect((await request(deepseek)).text).toContain(marker);

		await sessionManager.patchEntries([{ entryId: compaction.id, entry: { preserveData: {} } }]);
		const plain: { text: string; images: string[] }[] = [];
		for (const model of [gpt, deepseek, claude]) {
			const sent = await request(model);
			expect(sent.text).toContain(EXTENSION_FACT);
			expect(sent.text).not.toContain("HISTORY");
			expect(sent.text).not.toContain(REASONING);
			expect(sent.images).toEqual([]);
			plain.push(sent);
		}
		// A patch to another field: the summary GPT reads is decided again without searching the branch.
		const lookups = vi.spyOn(sessionManager.getLoadedBranch(), "findLast");
		await sessionManager.patchEntries([{ entryId: compaction.id, entry: { tokensAfter: 123 } }]);
		expect(await request(gpt)).toEqual(plain[0]!);
		expect(lookups).not.toHaveBeenCalled();
	});

	it("sends GPT a frame whose blob this session lacked once the blob is in its store", async () => {
		const sessionManager = SessionManager.create(tempDir, path.join(tempDir, "missing-blob"));
		const original = await seedArchive(sessionManager, { summary: EXTENSION_SUMMARY });
		const compaction = latestCompaction(sessionManager);
		const frames = snapcompact.getPreservedArchive(original.preserveData)!.frames;
		// Bytes no store of this session holds: the archive's own frames are in it already.
		const bytes = Buffer.concat([Buffer.from(frames[0]!.data, "base64"), Buffer.from("ARR2-LATE-BLOB")]);
		const hash = new Bun.SHA256().update(bytes).digest("hex");
		// Frame 0 names a blob this session's store does not hold yet: a request reads it as a notice.
		await sessionManager.patchEntries([
			{
				entryId: compaction.id,
				entry: {
					preserveData: {
						[snapcompact.PRESERVE_KEY]: {
							...(compaction.preserveData?.[snapcompact.PRESERVE_KEY] as object),
							frames: [{ ...frames[0]!, data: `blob:sha256:${hash}` }, ...frames.slice(1)],
						},
					},
				},
			},
		]);
		const { session } = startSession(sessionManager, gpt);
		const request = async () => requestContent(await session.convertMessagesToLlm(session.messages, undefined, gpt));
		const before = await request();
		expect(before.images).toEqual(frames.slice(1).map(frame => frame.data));

		// The blob arrives, with no patch and no change to any body: the next request carries the image.
		expect(sessionManager.putBlobSync(bytes).hash).toBe(hash);
		const after = await request();
		expect(after.images.length).toBe(frames.length);
		expect(after.images[0]).toBe(bytes.toString("base64"));
	});

	it("reads an archive text a patch writes a lone surrogate or a padded frame into as it then is", async () => {
		const sessionManager = SessionManager.inMemory();
		await seedArchive(sessionManager, { summary: EXTENSION_SUMMARY });
		const compaction = latestCompaction(sessionManager);
		const { session } = startSession(sessionManager, gpt);
		const request = async () =>
			requestContent(await session.convertMessagesToLlm(session.messages, undefined, deepseek));
		/** A text archive whose text ends in `mark`. */
		const textArchive = (mark: string) => {
			const text = `¶ai: the window is open ${mark}`;
			return {
				[snapcompact.PRESERVE_KEY]: {
					frames: [],
					totalChars: text.length,
					truncatedChars: 0,
					text,
					textHead: text,
				},
			};
		};
		await sessionManager.patchEntries([{ entryId: compaction.id, entry: { preserveData: textArchive("\ud800") } }]);
		expect((await request()).text.includes("the window is open \ud800")).toBe(true);
		// U+FFFD in its place: the same bytes in UTF-8, another string.
		await sessionManager.patchEntries([{ entryId: compaction.id, entry: { preserveData: textArchive("\ufffd") } }]);
		const replaced = (await request()).text;
		expect(replaced).toContain("the window is open \ufffd");
		// `toContain` compares as UTF-8, where a lone surrogate is U+FFFD: this reads the code units.
		expect(replaced.includes("\ud800")).toBe(false);
	});

	it("sends GPT a frame whose base64 a patch writes again without its padding noise", async () => {
		const sessionManager = SessionManager.inMemory();
		const original = await seedArchive(sessionManager, { summary: EXTENSION_SUMMARY });
		const compaction = latestCompaction(sessionManager);
		const frames = snapcompact.getPreservedArchive(original.preserveData)!.frames;
		const framesWith = (data: string) => ({
			[snapcompact.PRESERVE_KEY]: {
				...(compaction.preserveData?.[snapcompact.PRESERVE_KEY] as object),
				frames: [{ ...frames[0]!, data }, ...frames.slice(1)],
			},
		});
		// Base64 a writer left a newline in: it decodes to the clean form's bytes, and a request carries it as it is.
		const padded = `${frames[0]!.data}\n`;
		await sessionManager.patchEntries([{ entryId: compaction.id, entry: { preserveData: framesWith(padded) } }]);
		const { session } = startSession(sessionManager, gpt);
		const request = async () => requestContent(await session.convertMessagesToLlm(session.messages, undefined, gpt));
		expect((await request()).images[0]).toBe(padded);

		await sessionManager.patchEntries([
			{ entryId: compaction.id, entry: { preserveData: framesWith(frames[0]!.data) } },
		]);
		expect((await request()).images[0]).toBe(frames[0]!.data);
	});

	it("gives GPT and DeepSeek the archive a patch puts in place of the one their summary was built with", async () => {
		const sessionManager = SessionManager.inMemory();
		await seedArchive(sessionManager, { summary: EXTENSION_SUMMARY });
		const compaction = latestCompaction(sessionManager);
		const { session } = startSession(sessionManager, gpt);
		const request = async (model: Model) =>
			requestContent(await session.convertMessagesToLlm(session.messages, undefined, model));
		expect((await request(gpt)).images.length).toBeGreaterThan(0);
		expect((await request(deepseek)).text).toContain("HISTORY");

		// An archive that reads as text whole: DeepSeek takes it as the summary carries it.
		const REPLACED = "replacement archive: deployment window moved";
		const text = `¶user: when is the deployment window?\n¶ai: ${REPLACED}`;
		const replacement: snapcompact.Archive = {
			frames: [],
			totalChars: text.length,
			truncatedChars: 0,
			text,
			textHead: text,
		};
		await sessionManager.patchEntries([
			{ entryId: compaction.id, entry: { preserveData: { [snapcompact.PRESERVE_KEY]: replacement } } },
		]);
		for (const model of [gpt, deepseek]) {
			const sent = await request(model);
			expect(sent.text).toContain(EXTENSION_FACT);
			expect(sent.text).toContain(REPLACED);
			expect(sent.text).not.toContain("reply 0:");
			expect(sent.images).toEqual([]);
		}
	});

	it("gives each of two compactions that hold one archive object the view of its own summary, and of what is written into it", async () => {
		const sessionManager = SessionManager.inMemory();
		const keptId = sessionManager.appendMessage({ role: "user", content: "Kept turn.", timestamp: Date.now() });
		const rendered = await renderArchive(keptId);
		const FIRST = "first compaction: the deployment is paused";
		const SECOND = "second compaction: the deployment resumed";
		const compact = (summary: string, kept: string) =>
			sessionManager.appendCompaction(`Earlier work, summarized by an extension: ${summary}.`, summary, kept, 100, {
				details: rendered.details,
				preserveData: rendered.preserveData,
				method: "snapcompact",
			});
		compact(FIRST, keptId);
		const first = latestCompaction(sessionManager);
		// No variant is stored beside the archive, so both compactions keep the one object.
		const refuse = vi.spyOn(sessionManager, "patchEntries").mockRejectedValue(new Error("store refused"));
		const { session } = startSession(sessionManager, gpt);
		const request = async (model: Model) =>
			requestContent(await session.convertMessagesToLlm(session.messages, undefined, model));
		for (const model of [deepseek, claude]) expect((await request(model)).text).toContain(FIRST);

		// A later compaction holds the same preserveData object under a summary of its own.
		sessionManager.branch(keptId);
		compact(SECOND, sessionManager.appendMessage({ role: "user", content: "Later turn.", timestamp: Date.now() }));
		expect(latestCompaction(sessionManager)).not.toBe(first);
		expect(latestCompaction(sessionManager).preserveData).toBe(first.preserveData);
		session.agent.replaceMessages(sessionManager.buildSessionContext().messages);
		const forText = await request(deepseek);
		const forClaude = await request(claude);
		for (const sent of [forText, forClaude]) {
			expect(sent.text).toContain(SECOND);
			expect(sent.text).not.toContain(FIRST);
		}
		// DeepSeek reads the archive's reasoning; Claude reads none.
		expect(forClaude.text).not.toContain(REASONING);

		// Another archive's fields written into the shared slot and passed back through the first compaction (a patch
		// keeps an object the entry holds): the second, which holds the same object, reads them too.
		refuse.mockRestore();
		const IN_PLACE = "IN-PLACE-ARCHIVE ";
		const other = await renderArchive(keptId, IN_PLACE);
		const slot = first.preserveData?.[snapcompact.PRESERVE_KEY] as Record<string, unknown>;
		for (const field of Object.keys(slot)) delete slot[field];
		Object.assign(slot, other.preserveData?.[snapcompact.PRESERVE_KEY]);
		await sessionManager.patchEntries([{ entryId: first.id, entry: { preserveData: first.preserveData } }]);
		const written = await request(deepseek);
		expect(written.text).toContain(SECOND);
		expect(written.text).toContain(`reply 39: ${IN_PLACE}`);
	});

	it("gives Claude its own summary for a compaction holding an archive another's no-reasoning variant was stored beside", async () => {
		const sessionManager = SessionManager.inMemory();
		const keptId = sessionManager.appendMessage({ role: "user", content: "Kept turn.", timestamp: Date.now() });
		const rendered = await renderArchive(keptId);
		const FIRST = "first compaction: the deployment is paused";
		const SECOND = "second compaction: the deployment resumed";
		const compact = (summary: string, kept: string, preserveData: Record<string, unknown> | undefined) =>
			sessionManager.appendCompaction(`Earlier work, summarized by an extension: ${summary}.`, summary, kept, 100, {
				details: rendered.details,
				preserveData,
				method: "snapcompact",
			});
		compact(FIRST, keptId, rendered.preserveData);
		const first = latestCompaction(sessionManager);
		const { session } = startSession(sessionManager, gpt);
		const request = async () =>
			requestContent(await session.convertMessagesToLlm(session.messages, undefined, claude));
		// The first compaction's request stores its own variant beside the archive.
		expect((await request()).text).toContain(FIRST);
		const stored = snapcompact.getPreservedArchive(first.preserveData)?.withoutThinking;
		expect(stored?.summary).toContain(FIRST);

		// A later compaction takes that preserveData object, the stored variant with it.
		const laterId = sessionManager.appendMessage({ role: "user", content: "Later turn.", timestamp: Date.now() });
		compact(SECOND, laterId, first.preserveData);
		const second = latestCompaction(sessionManager);
		expect(second.preserveData?.[snapcompact.PRESERVE_KEY]).toBe(first.preserveData?.[snapcompact.PRESERVE_KEY]);
		session.agent.replaceMessages(sessionManager.buildSessionContext().messages);
		const sent = await request();
		expect(sent.text).toContain(SECOND);
		expect(sent.text).not.toContain(FIRST);
		expect(sent.text).not.toContain(REASONING);
	});

	it("checks a resumed session's history bound once per Claude conversion of a summary that declares no reasoning", async () => {
		const cwd = path.join(tempDir, "bound-once");
		const sessionDir = path.join(cwd, "sessions");
		const sessionManager = SessionManager.create(cwd, sessionDir);
		appendOlderTurns(sessionManager);
		await seedArchive(sessionManager, { summary: EXTENSION_SUMMARY });
		// Stores the no-reasoning variant, which the resumed session reads.
		const live = startSession(sessionManager, claude);
		await live.session.prompt("Continue.");

		const resumedManager = await openFromCut(sessionManager, sessionDir);
		const { session } = startSession(resumedManager, gpt);
		const convert = async () =>
			requestContent(await session.convertMessagesToLlm(session.messages, undefined, claude));
		// The first conversion finds the archive and decides that it replays reasoning.
		expect((await convert()).text).not.toContain(REASONING);
		const boundChecks = vi.spyOn(resumedManager, "getBranchFromCut");
		for (let call = 0; call < 3; call++) {
			const sent = await convert();
			expect(sent.text).toContain(EXTENSION_FACT);
			expect(sent.text).not.toContain(REASONING);
			expect(sent.images.length).toBeGreaterThan(0);
		}
		expect(boundChecks).toHaveBeenCalledTimes(3);
		expect(resumedManager.isHistoryLoaded()).toBe(false);

		// A summary over an archive that keeps no reasoning: the decision holds with no read of the branch from the cut,
		// while the resume record holds and the loaded branch, the bodies and the cut model are the ones it was checked
		// at.
		const plainCwd = path.join(tempDir, "bound-plain");
		const plainManager = SessionManager.create(plainCwd, path.join(plainCwd, "sessions"));
		appendOlderTurns(plainManager);
		const plainKeptId = plainManager.appendMessage({ role: "user", content: "Kept turn.", timestamp: Date.now() });
		const text = "¶user: when is the deployment window?\n¶ai: on Friday";
		const plain: snapcompact.Archive = {
			frames: [],
			totalChars: text.length,
			truncatedChars: 0,
			text,
			textHead: text,
		};
		plainManager.appendCompaction(EXTENSION_SUMMARY, "Earlier work.", plainKeptId, 100, {
			preserveData: { [snapcompact.PRESERVE_KEY]: plain },
		});
		plainManager.appendMessage(assistant(gpt, [{ type: "text", text: "Kept reply." }]));
		const plainResumed = await openFromCut(plainManager, path.join(plainCwd, "sessions"));
		const plainSession = startSession(plainResumed, gpt).session;
		const convertPlain = async () =>
			requestContent(await plainSession.convertMessagesToLlm(plainSession.messages, undefined, claude));
		expect((await convertPlain()).text).toContain("on Friday");
		expect(plainResumed.isHistoryLoaded()).toBe(false);
		const plainChecks = vi.spyOn(plainResumed, "getBranchFromCut");
		for (let call = 0; call < 3; call++) expect((await convertPlain()).text).toContain("on Friday");
		expect(plainChecks).not.toHaveBeenCalled();

		// The reducer settings change, with every body and the branch as they were: the decision is checked again, and
		// the read of the branch from the cut refuses, as it does for a reader that looks the compaction up.
		probeLimit = 2;
		await expect(plainSession.convertMessagesToLlm(plainSession.messages, undefined, claude)).rejects.toThrow(
			SessionHistoryNotLoadedError,
		);
		expect(plainChecks).toHaveBeenCalled();
		// Back to the settings the record was built under: the decision holds again, with no further read.
		probeLimit = 1;
		plainChecks.mockClear();
		expect((await convertPlain()).text).toContain("on Friday");
		expect(plainChecks).not.toHaveBeenCalled();

		// The resume record no longer holds: the clock went back before it was built.
		setSystemTime(new Date(Date.now() - 86_400_000));
		try {
			await expect(plainSession.convertMessagesToLlm(plainSession.messages, undefined, claude)).rejects.toThrow(
				SessionHistoryNotLoadedError,
			);
		} finally {
			setSystemTime();
		}
		expect((await convertPlain()).text).toContain("on Friday");

		// A turn appended to the resumed session: the loaded branch grows, so the decision is checked again, with a read
		// of the branch from the cut.
		const leafBefore = plainResumed.getLoadedBranch().at(-1)!.id;
		plainChecks.mockClear();
		const laterTurn = plainResumed.appendMessage({ role: "user", content: "A later turn.", timestamp: Date.now() });
		plainSession.agent.replaceMessages(plainResumed.buildSessionContext().messages);
		expect((await convertPlain()).text).toContain("on Friday");
		expect(plainChecks).toHaveBeenCalled();

		// The leaf moves back over that turn: another loaded branch array, with every body as it was.
		plainChecks.mockClear();
		expect(plainResumed.getEntry(laterTurn)).toBeDefined();
		plainResumed.branch(leafBefore);
		expect((await convertPlain()).text).toContain("on Friday");
		expect(plainChecks).toHaveBeenCalled();
	});

	it("stores a valid no-reasoning variant in place of a malformed one beside the archive", async () => {
		const sessionManager = SessionManager.inMemory();
		await seedArchive(sessionManager, { summary: EXTENSION_SUMMARY });
		const compaction = latestCompaction(sessionManager);
		// A variant with no summary, which the archive reads past: a reader renders one.
		const malformed = { ...textVariant(compaction, "malformed variant"), summary: "" };
		await sessionManager.patchEntries([
			{ entryId: compaction.id, entry: { preserveData: withVariant(compaction, malformed) } },
		]);
		expect(snapcompact.getPreservedArchive(compaction.preserveData)?.withoutThinking).toBeUndefined();
		const { session } = startSession(sessionManager, gpt);
		const compact = snapcompact.compact;
		const render = vi.spyOn(snapcompact, "compact");
		const sent = requestContent(await session.convertMessagesToLlm(session.messages, undefined, claude));
		expect(sent.text).not.toContain(REASONING);
		expect(render).toHaveBeenCalledTimes(1);
		const stored = snapcompact.getPreservedArchive(latestCompaction(sessionManager).preserveData)?.withoutThinking;
		expect(stored?.summary).toContain(EXTENSION_FACT);
		expect(sent.images.length).toBeGreaterThan(0);
		expect(sent.images).toEqual(stored?.archive.frames.map(frame => frame.data) ?? []);

		// Another session reads the variant stored in its place without rendering one.
		const other = startSession(sessionManager, gpt);
		const again = requestContent(await other.session.convertMessagesToLlm(other.session.messages, undefined, claude));
		expect(again.images).toEqual(sent.images);
		expect(render).toHaveBeenCalledTimes(1);

		// Another writer repairs a malformed variant in place, in the object the entry holds, while this session renders
		// one: its repair stays.
		const repaired = SessionManager.inMemory();
		await seedArchive(repaired, { summary: EXTENSION_SUMMARY });
		const target = latestCompaction(repaired);
		render.mockClear();
		await repaired.patchEntries([
			{ entryId: target.id, entry: { preserveData: withVariant(target, { ...malformed }) } },
		]);
		const REPAIRED = "variant-only marker: repaired in place";
		render.mockImplementationOnce(async (...args) => {
			const slot = target.preserveData?.[snapcompact.PRESERVE_KEY] as { withoutThinking: object };
			Object.assign(slot.withoutThinking, textVariant(target, REPAIRED));
			await repaired.patchEntries([{ entryId: target.id, entry: { preserveData: target.preserveData } }]);
			return compact(...args);
		});
		const writer = startSession(repaired, gpt);
		const read = requestContent(
			await writer.session.convertMessagesToLlm(writer.session.messages, undefined, claude),
		);
		expect(read.text).not.toContain(REASONING);
		expect(render).toHaveBeenCalledTimes(1);
		const kept = snapcompact.getPreservedArchive(latestCompaction(repaired).preserveData)?.withoutThinking;
		expect(kept?.summary).toContain(REPAIRED);
		// The request that saw it reads the summary again and sends that variant, as the next request does.
		expect(read.text).toContain(REPAIRED);
		const next = requestContent(
			await writer.session.convertMessagesToLlm(writer.session.messages, undefined, claude),
		);
		expect(next.text).toContain(REPAIRED);
		expect(render).toHaveBeenCalledTimes(1);
	});

	it("reads a summary again only a few times while patches keep replacing its archive under the render, then as one without", async () => {
		const sessionManager = SessionManager.inMemory();
		await seedArchive(sessionManager, { summary: EXTENSION_SUMMARY });
		const compaction = latestCompaction(sessionManager);
		const { session } = startSession(sessionManager, gpt);
		/** A small archive that keeps reasoning, so a Claude reader renders its variant, marked `index`. */
		const replacement = (index: number) => {
			const text = `¶user: what changed?\n¶think: ${REASONING} ${index}\n¶ai: REPLACEMENT-${index}`;
			const archive: snapcompact.Archive = {
				frames: [],
				totalChars: text.length,
				truncatedChars: 0,
				text,
				textHead: text,
			};
			return { [snapcompact.PRESERVE_KEY]: archive };
		};
		const compact = snapcompact.compact;
		let renders = 0;
		// Renders 1-6 each see another archive put in place, render 7 sees it removed, and none after.
		vi.spyOn(snapcompact, "compact").mockImplementation(async (...args) => {
			renders++;
			const preserveData = renders <= 6 ? replacement(renders) : renders === 7 ? {} : undefined;
			if (preserveData) await sessionManager.patchEntries([{ entryId: compaction.id, entry: { preserveData } }]);
			return compact(...args);
		});
		const sent = requestContent(await session.convertMessagesToLlm(session.messages, undefined, claude));
		// The first read and four more; then it reads as a summary no archive backs, not as the view it just found stale.
		expect(renders).toBe(5);
		expect(sent.text).toContain(EXTENSION_FACT);
		expect(sent.text).not.toContain(REASONING);
		expect(sent.text).not.toContain("REPLACEMENT-");
		expect(sent.images).toEqual([]);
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

	/**
	 * Full collections, each once the job before it has ended, so neither a weak reference made in this job nor a value
	 * a stale stack slot still names keeps its target: one pass leaves a value a settled promise's job read.
	 */
	async function collectGarbage(passes = 6): Promise<void> {
		for (let pass = 0; pass < passes; pass++) {
			const { promise, resolve } = Promise.withResolvers<void>();
			setImmediate(resolve);
			await promise;
			// Allocation between the passes: a value a stale slot of this job's frame still names is dropped once
			// another frame has written over it.
			void Array.from({ length: 2048 }, (_unused, index) => ({ pad: `pass ${pass} ${index}`.repeat(8) })).length;
			Bun.gc(true);
		}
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

	/** Weak references to the archive slot `compaction` holds now and to that archive's key, as `sessionManager` reads it. */
	function weakRefsToArchive(
		sessionManager: SessionManager,
		compaction: CompactionEntry,
	): { slot: WeakRef<object>; key: WeakRef<object> } {
		const slot = compaction.preserveData?.[snapcompact.PRESERVE_KEY];
		const key = compactionArchiveKey(compaction, data => sessionManager.resolveFrameData(data));
		if (typeof slot !== "object" || slot === null || !key) throw new Error("Expected an archive slot and its key");
		return { slot: new WeakRef(slot), key: new WeakRef(key) };
	}

	/** A weak reference to the first frame of the no-reasoning variant stored beside `compaction`'s archive. */
	function weakRefToVariantFrame(compaction: CompactionEntry): WeakRef<object> {
		const frame = snapcompact.getPreservedArchive(compaction.preserveData)?.withoutThinking?.archive.frames[0];
		if (!frame) throw new Error("Expected a stored variant with frames");
		return new WeakRef(frame);
	}

	/** A weak reference to the no-reasoning variant stored beside `compaction`'s archive. */
	function weakRefToStoredVariant(compaction: CompactionEntry): WeakRef<object> {
		const slot = compaction.preserveData?.[snapcompact.PRESERVE_KEY] as { withoutThinking?: unknown } | undefined;
		const variant = slot?.withoutThinking;
		if (typeof variant !== "object" || variant === null) throw new Error("Expected a stored variant");
		return new WeakRef(variant);
	}

	/** A newer compaction, kept from a turn appended now, that the session's context is built from again. */
	function compactAgain(sessionManager: SessionManager, session: AgentSession): void {
		const keptId = sessionManager.appendMessage({ role: "user", content: "Later turn.", timestamp: Date.now() });
		sessionManager.appendCompaction(EXTENSION_SUMMARY, "Later work.", keptId, 100);
		session.agent.replaceMessages(sessionManager.buildSessionContext().messages);
	}

	it("keeps none of an archive a patch removes alive, nor its key once a newer compaction follows", async () => {
		const sessionManager = SessionManager.inMemory();
		await seedArchive(sessionManager, { summary: EXTENSION_SUMMARY });
		const compaction = latestCompaction(sessionManager);
		const { session } = startSession(sessionManager, gpt);
		const request = async () => requestContent(await session.convertMessagesToLlm(session.messages, undefined, gpt));
		expect((await request()).images.length).toBeGreaterThan(0);
		const archive = weakRefsToArchive(sessionManager, compaction);

		await sessionManager.patchEntries([{ entryId: compaction.id, entry: { preserveData: {} } }]);
		expect((await request()).images).toEqual([]);
		const control = weakRefToUnattached();
		await collectGarbage();
		expect(control.deref()).toBeUndefined();
		expect(archive.slot.deref()).toBeUndefined();

		// The summary built with the archive gives way to a newer one: nothing derived from the removed archive is kept
		// for the compaction that held it.
		compactAgain(sessionManager, session);
		expect((await request()).text).toContain(EXTENSION_FACT);
		const laterControl = weakRefToUnattached();
		await collectGarbage();
		expect(laterControl.deref()).toBeUndefined();
		expect(archive.key.deref()).toBeUndefined();
	});

	it("keeps none of an older compaction's archive alive once its body goes to the cold store", async () => {
		const sessionManager = SessionManager.create(tempDir, path.join(tempDir, "retention-cold"));
		await seedArchive(sessionManager, { summary: EXTENSION_SUMMARY });
		await sessionManager.ensureOnDisk();
		const older = latestCompaction(sessionManager);
		const { session } = startSession(sessionManager, gpt);
		const request = async () => requestContent(await session.convertMessagesToLlm(session.messages, undefined, gpt));
		expect((await request()).images.length).toBeGreaterThan(0);
		const archive = weakRefsToArchive(sessionManager, older);
		// Held here, so the key read after the body goes cold can be the same one.
		const resolve = (data: string) => sessionManager.resolveFrameData(data);
		const key = compactionArchiveKey(older, resolve);
		const inline = (slot: unknown) =>
			(slot as snapcompact.Archive).frames.every(frame => !frame.data.startsWith("blob:"));
		expect(inline(older.preserveData?.[snapcompact.PRESERVE_KEY])).toBe(true);

		// The newer compaction's cut lies past the older one, whose body the context build sends to the cold store.
		compactAgain(sessionManager, session);
		expect(Object.getOwnPropertyDescriptor(older, "preserveData")?.get).toBeDefined();
		expect((await request()).text).toContain(EXTENSION_FACT);
		const control = weakRefToUnattached();
		await collectGarbage();
		expect(control.deref()).toBeUndefined();
		expect(archive.slot.deref()).toBeUndefined();
		// Read back from the store, its frames name blobs in place of their data: the same archive, under the same key.
		expect(inline(older.preserveData?.[snapcompact.PRESERVE_KEY])).toBe(false);
		expect(compactionArchiveKey(older, resolve)).toBe(key);
	});

	it("keeps none of the variant Claude stored beside an archive alive once its compaction's body goes cold", async () => {
		const sessionManager = SessionManager.create(tempDir, path.join(tempDir, "retention-variant"));
		await seedArchive(sessionManager, { summary: EXTENSION_SUMMARY });
		await sessionManager.ensureOnDisk();
		const older = latestCompaction(sessionManager);
		const { session } = startSession(sessionManager, gpt);
		const request = async () =>
			requestContent(await session.convertMessagesToLlm(session.messages, undefined, claude));
		// The first request renders the variant and stores it; the second reads it as the session's own.
		expect((await request()).images.length).toBeGreaterThan(0);
		expect((await request()).text).not.toContain(REASONING);
		const variant = weakRefToStoredVariant(older);

		compactAgain(sessionManager, session);
		expect(Object.getOwnPropertyDescriptor(older, "preserveData")?.get).toBeDefined();
		expect((await request()).text).toContain(EXTENSION_FACT);
		const control = weakRefToUnattached();
		await collectGarbage();
		expect(control.deref()).toBeUndefined();
		expect(variant.deref()).toBeUndefined();
	});

	it.each(["control", "variant", "archive", "rewrite"])(
		"keeps another process's compaction write through its own no-reasoning variant store (%s)",
		async scenario => {
			const root = path.join(tempDir, `archive-variant-race-${scenario}`);
			const journalDir = path.join(root, "sessions");
			const manager = SessionManager.create(root, journalDir, new FileSessionStorage());
			await seedArchive(manager);
			await manager.flush();
			const sessionFile = manager.getSessionFile()!;
			const compaction = latestCompaction(manager);
			const note = "FOREIGN_VARIANT_VALUE";
			const replacementArchive =
				scenario === "archive" || scenario === "rewrite"
					? await renderArchive(compaction.firstKeptEntryId, "FOREIGN_REPLACED_ARCHIVE ")
					: undefined;
			const preserveData = replacementArchive?.preserveData ?? compaction.preserveData!;
			const foreign = withVariant({ ...compaction, preserveData }, textVariant(compaction, note, preserveData));
			const childScript = path.join(root, "foreign.ts");
			const childData = path.join(root, "foreign.json");
			const patchModule = path.join(import.meta.dir, "../src/session/entry-patches.ts");
			await Bun.write(childData, JSON.stringify([{ entryId: compaction.id, entry: { preserveData: foreign } }]));
			await Bun.write(
				childScript,
				`
import * as fs from "node:fs";
import { toEntryPatchData } from ${JSON.stringify(patchModule)};
const [file, payload, mode] = process.argv.slice(2);
const lines = fs.readFileSync(file, "utf8").trimEnd().split("\\n");
const patches = JSON.parse(fs.readFileSync(payload, "utf8"));
if (mode === "rewrite") {
	const { entryId, entry } = patches[0];
	const at = lines.findIndex(line => JSON.parse(line).id === entryId);
	if (at < 0) throw new Error("The journal has no compaction to rewrite");
	lines[at] = JSON.stringify({ ...JSON.parse(lines[at]), ...entry });
	fs.writeFileSync(file, lines.join("\\n") + "\\n");
	process.stdout.write(JSON.stringify({ id: entryId, pid: process.pid }));
	process.exit(0);
}
const record = {
	type: "custom", customType: "entry_patch", id: crypto.randomUUID().slice(0, 8),
	parentId: JSON.parse(lines.at(-1)).id, timestamp: new Date().toISOString(),
	data: toEntryPatchData(patches),
};
fs.appendFileSync(file, JSON.stringify(record) + "\\n");
process.stdout.write(JSON.stringify({ id: record.id, pid: process.pid }));
`,
			);
			const { session, mock } = startSession(manager, claude);
			const originalPatch = manager.patchEntries.bind(manager);
			let firstAttempt = true;
			let foreignId: string | undefined;
			let foreignPid: number | undefined;
			let localWrites = 0;
			vi.spyOn(manager, "patchEntries").mockImplementation(async patches => {
				localWrites++;
				if (firstAttempt && scenario !== "control") {
					firstAttempt = false;
					const child = Bun.spawn([process.execPath, childScript, sessionFile, childData, scenario], {
						stdout: "pipe",
						stderr: "pipe",
					});
					const [exit, stdout, stderr] = await Promise.all([
						child.exited,
						new Response(child.stdout).text(),
						new Response(child.stderr).text(),
					]);
					if (exit !== 0) throw new Error(`foreign writer exited ${exit}: ${stderr}`);
					const result = JSON.parse(stdout) as { id: string; pid: number };
					foreignId = result.id;
					foreignPid = result.pid;
				}
				await originalPatch(patches);
			});
			await session.prompt("Read the archive in this request.");
			await session.waitForIdle();
			await manager.flush();
			const live = latestCompaction(manager);
			const textOfArchive = (entry: CompactionEntry): string | undefined => {
				const stored = snapcompact.getPreservedArchive(entry.preserveData);
				return stored && snapcompact.archiveSourceText(stored);
			};
			const textOfVariant = (entry: CompactionEntry): string | undefined =>
				snapcompact.getPreservedArchive(entry.preserveData)?.withoutThinking?.summary;
			const raw = await Bun.file(sessionFile).text();
			const patches = (Bun.JSONL.parse(raw) as { customType?: string; id: string; data?: unknown }[])
				.filter(entry => entry.customType === "entry_patch")
				.map(entry => ({
					foreign: entry.id === foreignId,
					hasReplacement: JSON.stringify(entry.data).includes(note),
				}));
			const reopened = await SessionManager.open(sessionFile, journalDir, new FileSessionStorage(), {
				suppressBreadcrumb: true,
				throwIfMissing: true,
			});
			try {
				const durable = latestCompaction(reopened);
				const evidence = {
					scenario,
					localWrites,
					foreignPid,
					readerPid: process.pid,
					patches,
					requests: mock.calls.length,
					providerReplacement: JSON.stringify(mock.calls[0]?.context.messages).includes(note),
					liveReplacement: textOfVariant(live)?.includes(note),
					durableReplacement: textOfVariant(durable)?.includes(note),
					liveNewArchive: textOfArchive(live)?.includes("FOREIGN_REPLACED_ARCHIVE"),
					durableNewArchive: textOfArchive(durable)?.includes("FOREIGN_REPLACED_ARCHIVE"),
				};
				console.log("FOREIGN_WRITE " + JSON.stringify(evidence));
				expect(localWrites).toBeGreaterThan(0);
				expect(evidence.requests).toBe(1);
				if (scenario !== "control") {
					expect(foreignPid).not.toBe(process.pid);
					if (scenario !== "rewrite") expect(evidence.patches.some(record => record.foreign)).toBe(true);
				}
				expect(evidence.liveReplacement).toBe(scenario !== "control");
				expect(evidence.providerReplacement).toBe(scenario !== "control");
				expect({ variant: evidence.durableReplacement, archive: evidence.durableNewArchive }).toEqual({
					variant: scenario !== "control",
					archive: scenario === "archive" || scenario === "rewrite",
				});
			} finally {
				await reopened.close();
			}
		},
		60_000,
	);

	it("stores no variant of its own when another process stored one while its render ran", async () => {
		const root = path.join(tempDir, "archive-variant-prepare");
		const journalDir = path.join(root, "sessions");
		const manager = SessionManager.create(root, journalDir, new FileSessionStorage());
		await seedArchive(manager);
		await manager.flush();
		const sessionFile = manager.getSessionFile()!;
		const compaction = latestCompaction(manager);
		const note = "FOREIGN_VARIANT_BEFORE_STORE";
		const foreign = withVariant(compaction, textVariant(compaction, note));
		const childScript = path.join(root, "foreign.ts");
		const childData = path.join(root, "foreign.json");
		const patchModule = path.join(import.meta.dir, "../src/session/entry-patches.ts");
		await Bun.write(childData, JSON.stringify([{ entryId: compaction.id, entry: { preserveData: foreign } }]));
		await Bun.write(
			childScript,
			`
import * as fs from "node:fs";
import { toEntryPatchData } from ${JSON.stringify(patchModule)};
const [file, payload] = process.argv.slice(2);
const lines = fs.readFileSync(file, "utf8").trimEnd().split("\\n");
const record = {
	type: "custom", customType: "entry_patch", id: crypto.randomUUID().slice(0, 8),
	parentId: JSON.parse(lines.at(-1)).id, timestamp: new Date().toISOString(),
	data: toEntryPatchData(JSON.parse(fs.readFileSync(payload, "utf8"))),
};
fs.appendFileSync(file, JSON.stringify(record) + "\\n");
process.stdout.write(JSON.stringify({ id: record.id, pid: process.pid }));
`,
		);
		// The other process writes its variant while this session's own render runs, before its store prepares a patch.
		const render = snapcompact.compact;
		let foreignPid: number | undefined;
		vi.spyOn(snapcompact, "compact").mockImplementation(async (...args) => {
			const rendered = await render(...args);
			if (foreignPid === undefined) {
				const child = Bun.spawn([process.execPath, childScript, sessionFile, childData], {
					stdout: "pipe",
					stderr: "pipe",
				});
				const [exit, stdout, stderr] = await Promise.all([
					child.exited,
					new Response(child.stdout).text(),
					new Response(child.stderr).text(),
				]);
				if (exit !== 0) throw new Error(`foreign writer exited ${exit}: ${stderr}`);
				foreignPid = (JSON.parse(stdout) as { pid: number }).pid;
			}
			return rendered;
		});
		const { session, mock } = startSession(manager, claude);
		await session.prompt("Read the archive in this request.");
		await session.waitForIdle();
		await manager.flush();
		expect(foreignPid).not.toBe(process.pid);
		const variantOf = (entry: CompactionEntry): string | undefined =>
			snapcompact.getPreservedArchive(entry.preserveData)?.withoutThinking?.summary;
		expect(variantOf(latestCompaction(manager))).toBe(note);
		expect(JSON.stringify(mock.calls[0]?.context.messages)).toContain(note);
		// This session writes no record at all: its store takes in the other process's record before it builds a patch,
		// so it prepares none. (Without that take-in it writes a record whose only field the trim then removes.)
		const raw = await Bun.file(sessionFile).text();
		const localPatches = (Bun.JSONL.parse(raw) as { customType?: string; data?: { patches?: unknown[] } }[]).filter(
			record => record.customType === "entry_patch" && !JSON.stringify(record.data).includes(note),
		);
		expect(localPatches.map(record => JSON.stringify(record.data))).toEqual([]);
		const reopened = await SessionManager.open(sessionFile, journalDir, new FileSessionStorage(), {
			suppressBreadcrumb: true,
			throwIfMissing: true,
		});
		try {
			expect(variantOf(latestCompaction(reopened))).toBe(note);
		} finally {
			await reopened.close();
		}
	}, 60_000);

	it("keeps no frame of a stored variant Claude read alive once its compaction's body goes cold", async () => {
		const sessionManager = SessionManager.create(tempDir, path.join(tempDir, "retention-read-variant"));
		await seedArchive(sessionManager, { summary: EXTENSION_SUMMARY });
		// Another writer's variant, stored beside the archive before this session reads it: this session renders none.
		const older = latestCompaction(sessionManager);
		const stored = await renderArchive(older.firstKeptEntryId, "STORED-VARIANT ");
		const variantArchive = snapcompact.getPreservedArchive(stored.preserveData)!;
		const source = textVariant(older, "STORED-VARIANT");
		await sessionManager.patchEntries([
			{
				entryId: older.id,
				entry: {
					preserveData: withVariant(older, {
						...source,
						archive: { ...source.archive, frames: variantArchive.frames },
					}),
				},
			},
		]);
		await sessionManager.ensureOnDisk();
		const { session } = startSession(sessionManager, gpt);
		const render = vi.spyOn(snapcompact, "compact");
		const sent = requestContent(await session.convertMessagesToLlm(session.messages, undefined, claude));
		expect(render).not.toHaveBeenCalled();
		expect(sent.images.length).toBeGreaterThan(0);
		// A frame object of the variant the request read, which nothing but the reader's cached view may keep.
		const frame = weakRefToVariantFrame(older);

		compactAgain(sessionManager, session);
		expect(Object.getOwnPropertyDescriptor(older, "preserveData")?.get).toBeDefined();
		expect(requestContent(await session.convertMessagesToLlm(session.messages, undefined, claude)).text).toContain(
			EXTENSION_FACT,
		);
		const control = weakRefToUnattached();
		await collectGarbage();
		expect(control.deref()).toBeUndefined();
		expect(frame.deref()).toBeUndefined();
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
			// The move off left a debt on the file. Its reconcile counts the compaction, held at the leave, as crossing it:
			// no request sends that summary, or the archive the patch gave it, until a compaction regenerates it.
			expect(second.getInvalidCompactionIds().has("c-move")).toBe(true);
			const { session } = startSession(second, gpt);

			const ownSent = await session.convertMessagesToLlm(session.messages, undefined, claude);
			const own = requestContent(ownSent);
			expect(own.images).toEqual([]);
			// The request reads the session's turns with no summary.
			expect(JSON.stringify(ownSent)).toContain("Second turn.");
			expect(JSON.stringify(ownSent)).not.toContain(EXTENSION_FACT);
			const fromBefore = requestContent(await session.convertMessagesToLlm([held], undefined, claude));
			expect(fromBefore.images).toEqual([]);
			expect(fromBefore.text).not.toContain(EXTENSION_FACT);
		} finally {
			await owner.close();
		}
	});
});
