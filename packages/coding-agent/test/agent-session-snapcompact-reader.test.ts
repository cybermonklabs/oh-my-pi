// A snapcompact archive rendered under GPT keeps its `¶think:` reasoning, which Claude refuses to replay
// (`reasoning_extraction`): a switch, resume, or side request bringing Claude to it must send its no-reasoning view.
// A model without image input must get the archive's kept text in place of frames, as must one whose catalog rule says
// it reads that text better (DeepSeek V4.1 Flash), and a model that reads another frame shape best the archive
// re-rendered in its own. The original stays intact.
import { afterEach, beforeEach, describe, expect, it, setSystemTime, vi } from "bun:test";
import { Agent, type AgentMessage, Tokenizer } from "@oh-my-pi/pi-agent-core";
import type { AssistantMessage, Message, Model } from "@oh-my-pi/pi-ai";
import { getBundledModel } from "@oh-my-pi/pi-catalog/models";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import type { AgentSession } from "@oh-my-pi/pi-coding-agent/session/agent-session";
import { compactionArchiveKey } from "@oh-my-pi/pi-coding-agent/session/compaction-summary-entry";
import { cfgCompactionV2RetainedMessageBudget } from "@oh-my-pi/pi-coding-agent/session/context-settings";
import { convertToLlm } from "@oh-my-pi/pi-coding-agent/session/messages";
import type { CompactionEntry, SessionEntry } from "@oh-my-pi/pi-coding-agent/session/session-entries";
import { SessionMaintenance, type SessionMaintenanceHost } from "@oh-my-pi/pi-coding-agent/session/session-maintenance";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import * as snapcompact from "@oh-my-pi/snapcompact";
import { createAssistantMessage } from "./helpers/agent-session-setup";
import { useAgentDir } from "./helpers/settings-test-state";
import * as harness from "./helpers/t-agent-session-7";

const REASONING = "PRIVATE-REASONING";
const NO_REASONING = ["¶think:", REASONING];
const PLAIN_LEGEND = "`¶user:`, `¶ai:`, `¶call:`: user, assistant reply, tool call.";
const FRAME_LEGEND = "Some middle sections: images, not text.";
const OMITTED = "middle history omitted above";
// An extension may write its own summary over an archive, without the `¶think:` legend, while the archive's kept
// source still carries GPT's reasoning. The fact only that summary holds must survive the swap.
const EXTENSION_FACT = "deployment is paused";
const EXTENSION_SUMMARY = `Earlier work, summarized by an extension: ${EXTENSION_FACT}.`;
const gpt = getBundledModel("openai", "gpt-5.4")!;
const claude = getBundledModel("anthropic", "claude-opus-5-5")!;
const deepseek = getBundledModel("fireworks", "deepseek-v4-flash")!; // No image input.
// Takes image input, but reads an archive's text better than its frames (catalog `snapcompact-text-archive`).
const deepseekFlash = getBundledModel("opencode-go", "deepseek-v4.1-flash")!;
const gemini = getBundledModel("google", "gemini-3.5-flash")!;
const textOnlyClaude: Model = { ...claude, input: ["text"] };
const textOnlyFlash: Model = { ...deepseekFlash, input: ["text"] };
const IMAGE = {
	type: "image",
	mimeType: "image/png",
	data: "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8DwHwAFBQIAX8jx0gAAAABJRU5ErkJggg==",
} as const;

interface Reader extends Pick<harness.TestSession, "session" | "mock" | "sessionManager"> {
	original: snapcompact.CompactionResult;
	archive: snapcompact.Archive;
}

/** `frames`: `variant` = every frame of the stored no-reasoning variant (or these payloads); `original` = the newest. */
interface Expected {
	contains?: string[];
	absent?: string[];
	frames: "variant" | "original" | "none" | string[];
}

const VARIANT: Expected = { contains: ["HISTORY", PLAIN_LEGEND], absent: NO_REASONING, frames: "variant" };
const EXTENSION_VARIANT: Expected = { contains: [EXTENSION_FACT], absent: NO_REASONING, frames: "variant" };
const TEXT_ONLY_EXTENSION: Expected = { ...EXTENSION_VARIANT, frames: "none" };
// DeepSeek may read reasoning: the archive keeps it.
const TEXT_WITH_REASONING: Expected = { contains: ["HISTORY", REASONING], absent: [FRAME_LEGEND], frames: "none" };

function gptReply(content: AssistantMessage["content"]): AssistantMessage {
	return { ...createAssistantMessage(""), api: gpt.api, provider: gpt.provider, model: gpt.id, content };
}

/** Every text block and image payload the request's user turns carry. */
function requestContent(messages: readonly Message[] = []): { text: string; images: string[] } {
	const blocks = messages.flatMap(message =>
		message.role === "user" && typeof message.content !== "string" ? message.content : [],
	);
	return {
		text: blocks.flatMap(block => (block.type === "text" ? [block.text] : [])).join("\n"),
		images: blocks.flatMap(block => (block.type === "text" ? [] : [block.data])),
	};
}

function expectText(text: string, contains: string[], absent: string[] = []): void {
	for (const part of contains) expect(text).toContain(part);
	for (const part of absent) expect(text).not.toContain(part);
}

async function sideRequestText(session: AgentSession, model?: Model): Promise<string> {
	return requestContent(await session.convertMessagesToLlm(session.messages, undefined, model)).text;
}

function storedArchive(sessionManager: SessionManager) {
	const entry = sessionManager.getBranch().findLast(entry => entry.type === "compaction");
	if (entry?.type !== "compaction") throw new Error("Expected a compaction entry");
	return { summary: entry.summary, archive: snapcompact.getPreservedArchive(entry.preserveData)! };
}

/** A reply marker the archive keeps only on its frames, not in its plain text edges. */
function imagedReply({ text, textHead, textTail }: snapcompact.Archive): string {
	const marker = Array.from({ length: 40 }, (_, i) => `reply ${i}:`).find(
		marker => !textHead?.includes(marker) && !textTail?.includes(marker) && text?.includes(marker),
	);
	if (!marker) throw new Error("Expected a reply kept only on frames");
	return marker;
}

function expectOriginalIntact({ sessionManager, original }: Reader): void {
	const { summary, archive } = storedArchive(sessionManager);
	const expected = snapcompact.getPreservedArchive(original.preserveData)!;
	expect(summary).toBe(original.summary);
	const shape = ({ frames, ...rest }: snapcompact.Archive) => ({ ...rest, frames: frames.length, withoutThinking: 0 });
	expect(shape(archive)).toEqual(shape(expected));
	archive.frames.forEach((frame, index) => {
		if (!frame.data.startsWith("blob:sha256:")) expect(frame.data).toBe(expected.frames[index]!.data);
	});
}

/** Prompts `reader` (after switching to `model`), checks the request and that the stored original is untouched. */
async function turn(reader: Reader, model: Model | undefined, expected: Expected) {
	if (model) await reader.session.setModel(model);
	await reader.session.prompt("Continue.");
	const { text, images } = requestContent(reader.mock.calls.at(-1)?.context.messages);
	expectText(text, expected.contains ?? [], expected.absent);
	expectOriginalIntact(reader);
	expect(images.length > 0).toBe(expected.frames !== "none");
	if (expected.frames === "original") {
		expect(images).toEqual(reader.archive.frames.slice(-images.length).map(frame => frame.data));
	} else if (expected.frames !== "none") {
		const variant = storedArchive(reader.sessionManager).archive.withoutThinking!;
		expect(variant.summary).not.toContain("¶think:");
		expect(snapcompact.archiveSourceText(variant.archive)).not.toContain(REASONING);
		const variantFrames = variant.archive.frames.map(frame => frame.data);
		expect(images).toEqual(expected.frames === "variant" ? variantFrames : expected.frames);
	}
	return { text, images };
}

function startSession(
	sessionManager: SessionManager,
	model: Model,
	settings?: Record<string, unknown>,
): harness.TestSession {
	const registry = harness.createTestRegistry();
	for (const provider of ["openai", "fireworks", "opencode-go", "google"])
		registry.authStorage.keys.setRuntime(provider, "test-key");
	const mock = { handler: { content: ["ok"] } };
	return harness.createTestSession({ model, sessionManager, registry, mock, settings, agent: { convertToLlm } });
}

/** Archived turns long enough to image the middle even without their reasoning; `tag` marks each reply. */
function archivedTurns(tag = ""): Message[] {
	const filler = "the quick brown fox jumps over the lazy dog. ".repeat(20);
	return Array.from({ length: 40 }, (_, i): Message[] => [
		{ role: "user", content: `turn ${i}: ${filler}`, timestamp: Date.now() },
		gptReply([
			{ type: "thinking", thinking: `${REASONING} ${i}: ${filler}\n\n${REASONING} ${i} continued: ${filler}` },
			{ type: "text", text: `reply ${i}: ${tag}${filler}` },
		]),
	]).flat();
}

/** An archive of {@link archivedTurns} (`tag` marking each reply) rendered under GPT, reasoning included, that keeps
 *  `keptId` on. */
async function renderArchive(keptId: string, tag?: string): Promise<snapcompact.CompactionResult> {
	const fileOps = snapcompact.createFileOps();
	const messagesToSummarize = archivedTurns(tag);
	return snapcompact.compact(
		{ firstKeptEntryId: keptId, messagesToSummarize, turnPrefixMessages: [], tokensBefore: 100_000, fileOps },
		{ model: gpt },
	);
}

/** The newest compaction entry on `sessionManager`'s branch. */
function latestCompaction(sessionManager: SessionManager): CompactionEntry {
	const entry = sessionManager.getBranch().findLast(entry => entry.type === "compaction");
	if (entry?.type !== "compaction") throw new Error("Expected a compaction entry");
	return entry;
}

/** Seeds an archive rendered under `archiveModel` into `sessionManager` (`summary` replaces its summary, as an
 *  extension may). */
async function seedArchive(sessionManager: SessionManager, summary?: string, archiveModel: Model = gpt) {
	const keptId = sessionManager.appendMessage({ role: "user", content: "Kept turn.", timestamp: Date.now() });
	const messagesToSummarize = archivedTurns();
	const fileOps = snapcompact.createFileOps();
	const rendered = await snapcompact.compact(
		{ firstKeptEntryId: keptId, messagesToSummarize, turnPrefixMessages: [], tokensBefore: 100_000, fileOps },
		{ model: archiveModel },
	);
	const archive = snapcompact.getPreservedArchive(rendered.preserveData)!;
	expect(archive.frames.length).toBeGreaterThan(0);
	expect(rendered.summary).toContain("¶think:");
	const original = { ...rendered, summary: summary ?? rendered.summary };
	sessionManager.appendCompaction(original.summary, original.shortSummary, keptId, original.tokensBefore, {
		details: original.details,
		preserveData: original.preserveData,
		method: "snapcompact",
	});
	sessionManager.appendMessage(gptReply([{ type: "text", text: "Kept reply." }]));
	return { original, archive };
}

/** Seeds an archive rendered under `archiveModel` and starts `model` on it. */
async function setup(
	model: Model,
	summary?: string,
	sessionManager = SessionManager.inMemory(),
	archiveModel: Model = gpt,
): Promise<Reader> {
	const seeded = await seedArchive(sessionManager, summary, archiveModel);
	return { ...startSession(sessionManager, model), ...seeded };
}

describe("snapcompact archive read by another model", () => {
	let cleanup: AsyncDisposableStack;
	beforeEach(() => {
		cleanup = new AsyncDisposableStack();
		useAgentDir(cleanup, harness.harnessDir().join("agent"));
	});
	afterEach(async () => {
		try {
			vi.restoreAllMocks();
			await harness.disposeTestSessions();
		} finally {
			await cleanup.disposeAsync();
		}
	});

	it.each([
		["Claude the no-reasoning variant", undefined, claude, VARIANT],
		["a model without image input the archive's text", undefined, deepseek, TEXT_WITH_REASONING],
		["Claude no reasoning under an extension's summary", EXTENSION_SUMMARY, claude, EXTENSION_VARIANT],
		["a text-only Claude the same, as text", EXTENSION_SUMMARY, textOnlyClaude, TEXT_ONLY_EXTENSION],
	] as const)("sends %s after a switch, then GPT the original", async (_, summary, model, expected) => {
		const reader = await setup(gpt, summary);
		const marker = imagedReply(reader.archive);
		// A text-only reader gets the frames' text in their place.
		const contains = [...(expected.contains ?? []), ...(expected.frames === "none" ? [marker] : [])];
		await turn(reader, model, { ...expected, contains });
		// An extension's summary carries neither the `¶think:` legend nor the frame legend.
		const original = summary ? [REASONING] : [...NO_REASONING, FRAME_LEGEND];
		await turn(reader, gpt, { contains: original, absent: [marker], frames: "original" });
	});

	it("sends the no-reasoning variant on resume under Claude, persisted beside the original", async () => {
		const sessionDir = harness.harnessDir().join("sessions");
		const reader = await setup(claude, undefined, SessionManager.create(harness.harnessDir().path(), sessionDir));
		const { images } = await turn(reader, undefined, VARIANT);

		// Both archives' frames persist as blob references, and a resume reads the stored variant without re-rendering.
		await reader.sessionManager.flush();
		const sessionFile = reader.sessionManager.getSessionFile()!;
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

		const resumed = await SessionManager.open(sessionFile, sessionDir, undefined, { suppressBreadcrumb: true });
		const render = vi.spyOn(snapcompact, "compact");
		await turn({ ...reader, ...startSession(resumed, claude) }, undefined, { ...VARIANT, frames: images });
		expect(render).not.toHaveBeenCalled();
	});

	it.each([
		["an archive", undefined, PLAIN_LEGEND],
		["an archive whose summary declares none", EXTENSION_SUMMARY, EXTENSION_FACT],
	])("gives Claude side requests the no-reasoning view of %s, deciding it once", async (_, summary, kept) => {
		const reader = await setup(gpt, summary);
		const { session } = reader;
		const messages = session.messages;
		const archiveScans = vi.spyOn(snapcompact, "archiveIncludesThinking");

		expectText(await sideRequestText(session, claude), [kept], NO_REASONING);

		// A copy: the caller's array and the live context keep the original.
		expect(session.messages).toBe(messages);
		expect(await sideRequestText(session)).toContain(REASONING);
		expectOriginalIntact(reader);
		// Later side requests read the same view without scanning the archive's text again.
		const firstScans = archiveScans.mock.calls.length;
		for (let call = 0; call < 3; call++) expect(await sideRequestText(session, claude)).not.toContain(REASONING);
		expect(archiveScans).toHaveBeenCalledTimes(firstScans);
	});

	it("looks up a summary no archive backs once per branch, not once per side request", async () => {
		const sessionManager = SessionManager.inMemory();
		const keptId = sessionManager.appendMessage({ role: "user", content: "Kept turn.", timestamp: Date.now() });
		sessionManager.appendCompaction(EXTENSION_SUMMARY, "Earlier work.", keptId, 100);
		const { session } = startSession(sessionManager, gpt);
		const branchLookups = vi.spyOn(sessionManager.getBranchView(), "findLast");
		for (let call = 0; call < 3; call++) expect(await sideRequestText(session, claude)).toContain(EXTENSION_FACT);
		expect(branchLookups).toHaveBeenCalledTimes(1);
	});

	it("sends text without reasoning and no frames when the variant cannot be rendered", async () => {
		const reader = await setup(gpt);
		vi.spyOn(snapcompact, "compact").mockRejectedValue(new Error("renderer unavailable"));

		const { text } = await turn(reader, claude, { ...VARIANT, frames: "none" });
		expect(text).toContain("reply 39");
		expect(storedArchive(reader.sessionManager).archive.withoutThinking).toBeUndefined();
	});

	it("checks only messages appended since the previous model call of a tool loop", async () => {
		const reader = await setup(claude);
		const summaryChecks = vi.spyOn(snapcompact, "summaryIncludesThinking");
		const checksAtCall: number[] = [];
		for (let call = 0; call < 4; call++) {
			reader.mock.push(() => {
				checksAtCall.push(summaryChecks.mock.calls.length);
				const toolCall = { type: "toolCall" as const, name: "missing_tool", arguments: {} };
				return { content: call < 3 ? [toolCall] : ["done"] };
			});
		}

		await turn(reader, undefined, VARIANT);

		expect(checksAtCall).toHaveLength(4);
		// The swap replaces the message list once, which the next call checks in full; then only appended turns are.
		expect(checksAtCall[3]).toBe(checksAtCall[2]);
	});

	it.each([
		["a model that reads another frame shape best", gpt, gemini],
		// Equal 192x192 grids at another edge, read after a cached scan by the same model id configured differently.
		[
			"the same model configured to read another frame shape",
			{ ...gpt, snapcompactShape: { variant: "6x6u-bw", frameSize: 1152 } },
			{ ...gpt, snapcompactShape: { variant: "8x8u-bw", frameSize: 1536 } },
		],
	] as const)(
		"re-renders the archive for %s, and sends the original frames after a switch back",
		async (_, archiveModel, model) => {
			const reader = await setup(archiveModel, undefined, undefined, archiveModel);
			const edge = snapcompact.resolveShape(model).frameSize;
			expect(edge).not.toBe(snapcompact.resolveShape(archiveModel).frameSize);
			// PNG IHDR width: the frame edge (a frame's height stops at its last grid row).
			const expectEdge = (images: string[]) => {
				expect(images.length).toBeGreaterThan(0);
				expect(images.map(data => Buffer.from(data, "base64").readUInt32BE(16))).toEqual(images.map(() => edge));
			};
			// The compacting model's own scan of the live context is cached first.
			await turn(reader, undefined, { contains: [REASONING], frames: "original" });

			// The switch itself swaps the re-rendered frames into the live context, before any call.
			await reader.session.setModel(model);
			expectEdge(requestContent(convertToLlm(reader.session.agent.state.messages)).images);
			await reader.session.prompt("Continue.");
			const { text, images } = requestContent(reader.mock.calls.at(-1)?.context.messages);
			expectText(text, ["¶think:", REASONING]);
			expectEdge(images);
			expectOriginalIntact(reader);

			await turn(reader, archiveModel, { contains: [REASONING], frames: "original" });
		},
	);

	it("re-renders for a model that reads another frame shape best the archive a patch puts in place of the one it read", async () => {
		const { session, sessionManager } = await setup(gpt);
		const compaction = latestCompaction(sessionManager);
		const shaped = async () =>
			requestContent(await session.convertMessagesToLlm(session.messages, undefined, gemini));
		const before = await shaped();
		expect(before.images.length).toBeGreaterThan(0);

		const TAG = "REPLACED-ARCHIVE ";
		const replacement = await renderArchive(compaction.firstKeptEntryId, TAG);
		await sessionManager.patchEntries([
			{ entryId: compaction.id, entry: { preserveData: replacement.preserveData } },
		]);
		const after = await shaped();
		expect(after.text).toContain(`reply 0: ${TAG}`);
		expect(after.images.length).toBeGreaterThan(0);
		expect(after.images).not.toEqual(before.images);
	});

	it("gives Claude no reasoning, and stores nothing, when a patch removes the archive while its variant renders", async () => {
		const { session, sessionManager } = await setup(gpt);
		const compaction = latestCompaction(sessionManager);
		const render = snapcompact.compact;
		vi.spyOn(snapcompact, "compact").mockImplementationOnce(async (...args) => {
			// The archive goes, its slot stays: what the reader holds of it is checked, not assumed.
			await sessionManager.patchEntries([
				{ entryId: compaction.id, entry: { preserveData: { [snapcompact.PRESERVE_KEY]: {} } } },
			]);
			return render(...args);
		});
		expectText(await sideRequestText(session, claude), [], NO_REASONING);
		// No variant was written into the compaction the patch left without an archive.
		expect(compaction.preserveData?.[snapcompact.PRESERVE_KEY]).toEqual({});

		// The next request finds no archive: the summary without reasoning, and no frames.
		const after = requestContent(await session.convertMessagesToLlm(session.messages, undefined, claude));
		expectText(after.text, [], NO_REASONING);
		expect(after.images).toEqual([]);
	});

	it("sends Claude the no-reasoning variant of the archive a patch puts in place of the one it read", async () => {
		const { session, sessionManager } = await setup(gpt);
		const compaction = latestCompaction(sessionManager);
		const request = async () =>
			requestContent(await session.convertMessagesToLlm(session.messages, undefined, claude));
		const before = await request();
		expect(before.images.length).toBeGreaterThan(0);

		const TAG = "REPLACED-ARCHIVE ";
		const replacement = await renderArchive(compaction.firstKeptEntryId, TAG);
		await sessionManager.patchEntries([
			{ entryId: compaction.id, entry: { preserveData: replacement.preserveData } },
		]);
		const after = await request();
		expectText(after.text, [`reply 0: ${TAG}`], NO_REASONING);
		expect(after.images.length).toBeGreaterThan(0);
		expect(after.images).not.toEqual(before.images);
	});

	it("sends and stores the variant of an archive a patch puts in place while the variant of the one before renders", async () => {
		const { session, sessionManager } = await setup(gpt);
		const compaction = latestCompaction(sessionManager);
		const TAG = "REPLACED-ARCHIVE ";
		const replacement = await renderArchive(compaction.firstKeptEntryId, TAG);
		const render = snapcompact.compact;
		vi.spyOn(snapcompact, "compact").mockImplementationOnce(async (...args) => {
			await sessionManager.patchEntries([
				{ entryId: compaction.id, entry: { preserveData: replacement.preserveData } },
			]);
			return render(...args);
		});
		const first = requestContent(await session.convertMessagesToLlm(session.messages, undefined, claude));
		expectText(first.text, [], NO_REASONING);
		// The variant stored beside the archive in place is its own, and the request that saw the archive change read it.
		const variant = storedArchive(sessionManager).archive.withoutThinking;
		expect(variant && snapcompact.archiveSourceText(variant.archive)).toContain(`reply 0: ${TAG}`);
		expect(first.images.length).toBeGreaterThan(0);
		expect(first.images).toEqual(variant?.archive.frames.map(frame => frame.data) ?? []);
	});

	/** A no-reasoning variant of `marker` as text, as another writer may store one beside an archive. */
	function textVariant(marker: string): { summary: string; archive: snapcompact.Archive } {
		const text = `¶ai: ${marker}`;
		return {
			summary: EXTENSION_SUMMARY,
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

	const VARIANT_MARKER = "variant-only marker: deployment window confirmed";

	it("sends Claude the no-reasoning variant a patch stores beside an archive in place of the one it rendered", async () => {
		const { session, sessionManager } = await setup(gpt, EXTENSION_SUMMARY);
		const compaction = latestCompaction(sessionManager);
		const request = async () =>
			requestContent(await session.convertMessagesToLlm(session.messages, undefined, claude));
		// The first request renders the variant and stores it.
		expect((await request()).images.length).toBeGreaterThan(0);

		await sessionManager.patchEntries([
			{ entryId: compaction.id, entry: { preserveData: withVariant(compaction, textVariant(VARIANT_MARKER)) } },
		]);
		const after = await request();
		expect(after.text).toContain(VARIANT_MARKER);
		expect(after.images).toEqual([]);
	});

	it("keeps the variant another writer stores beside an archive while this session renders its own", async () => {
		const { session, sessionManager } = await setup(gpt, EXTENSION_SUMMARY);
		const compaction = latestCompaction(sessionManager);
		const render = snapcompact.compact;
		vi.spyOn(snapcompact, "compact").mockImplementationOnce(async (...args) => {
			await sessionManager.patchEntries([
				{ entryId: compaction.id, entry: { preserveData: withVariant(compaction, textVariant(VARIANT_MARKER)) } },
			]);
			return render(...args);
		});
		// The request that saw the variant change sends the stored one.
		expectText(await sideRequestText(session, claude), [VARIANT_MARKER], NO_REASONING);
		expect(storedArchive(sessionManager).archive.withoutThinking?.archive.text).toContain(VARIANT_MARKER);
		expect(await sideRequestText(session, claude)).toContain(VARIANT_MARKER);
	});

	it("finds the archive a patch puts in place after the session reads its file again", async () => {
		const sessionManager = SessionManager.create(harness.harnessDir().path(), harness.harnessDir().join("reload"));
		harness.onDispose(() => sessionManager.close());
		const { session } = await setup(gpt, EXTENSION_SUMMARY, sessionManager);
		await sessionManager.ensureOnDisk();
		const TAG = "REPLACED-ARCHIVE ";
		expect(await sideRequestText(session, deepseek)).not.toContain(TAG);

		// A reload installs entries read again from the file.
		const before = latestCompaction(sessionManager);
		await sessionManager.setSessionFile(sessionManager.getSessionFile()!);
		const reloaded = latestCompaction(sessionManager);
		expect(reloaded).not.toBe(before);
		const replacement = await renderArchive(reloaded.firstKeptEntryId, TAG);
		await sessionManager.patchEntries([{ entryId: reloaded.id, entry: { preserveData: replacement.preserveData } }]);
		expect(await sideRequestText(session, deepseek)).toContain(`reply 39: ${TAG}`);
	});

	it("stores no variant of the archive it rendered beside another a reload and a patch put in place meanwhile", async () => {
		const sessionManager = SessionManager.create(
			harness.harnessDir().path(),
			harness.harnessDir().join("reload-render"),
		);
		harness.onDispose(() => sessionManager.close());
		const { session } = await setup(gpt, EXTENSION_SUMMARY, sessionManager);
		await sessionManager.ensureOnDisk();
		const TAG = "REPLACED-ARCHIVE ";
		const replacement = await renderArchive(latestCompaction(sessionManager).firstKeptEntryId, TAG);
		const render = snapcompact.compact;
		// While the variant renders, the file is read again and the compaction read back gets another archive.
		vi.spyOn(snapcompact, "compact").mockImplementationOnce(async (...args) => {
			await sessionManager.setSessionFile(sessionManager.getSessionFile()!);
			const reloaded = latestCompaction(sessionManager);
			await sessionManager.patchEntries([
				{ entryId: reloaded.id, entry: { preserveData: replacement.preserveData } },
			]);
			return render(...args);
		});
		// The request that saw the entry read back sends the variant of the archive in place.
		expectText(await sideRequestText(session, claude), [`reply 0: ${TAG}`], NO_REASONING);
		// The archive in place stays, with no variant of the one before beside it.
		const { archive } = storedArchive(sessionManager);
		expect(archive.text).toContain(`reply 0: ${TAG}`);
		const variant = archive.withoutThinking;
		expect(variant === undefined || snapcompact.archiveSourceText(variant.archive)?.includes(TAG)).toBe(true);
	});

	it("gives Claude the no-reasoning variant of an archive with reasoning a patch puts in place of one without", async () => {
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
		expect((await request()).text).not.toContain(REASONING);

		// An archive Claude reads with no re-shaping (text only), with reasoning: only the decision keeps that out.
		const reasoned = `¶think: ${REASONING}\n¶ai: on Monday`;
		const withReasoning: snapcompact.Archive = {
			frames: [],
			totalChars: reasoned.length,
			truncatedChars: 0,
			text: reasoned,
			textHead: reasoned,
		};
		expect(snapcompact.archiveIncludesThinking(EXTENSION_SUMMARY, withReasoning)).toBe(true);
		await sessionManager.patchEntries([
			{ entryId: compactionId, entry: { preserveData: { [snapcompact.PRESERVE_KEY]: withReasoning } } },
		]);
		const after = await request();
		expectText(after.text, [EXTENSION_FACT, "on Monday"], ["on Friday", ...NO_REASONING]);
	});

	/**
	 * SessionMaintenance on GPT over `sessionManager`'s context, with the host a local count needs, and the summary its
	 * local count of a request to `model` reads ({@link SessionMaintenance.contextFitsModel}).
	 */
	function localCounts(sessionManager: SessionManager) {
		const messages = sessionManager.buildSessionContext().messages;
		const agent = new Agent({ initialState: { model: gpt, systemPrompt: [], tools: [], messages } });
		const settings = Settings.isolated({ "compaction.enabled": false });
		const host = {
			agent,
			settings,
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
		const summaryOf = (list: readonly AgentMessage[]) => list.find(message => message.role === "compactionSummary");
		return {
			messages,
			settings,
			maintenance,
			/** The summary a request to `model` swaps in. */
			sent: async (model: Model) => summaryOf(await maintenance.messagesForModel(messages, model)),
			/** The summary a local count of a request to `model` reads. */
			counted: (model: Model) => {
				counted.length = 0;
				maintenance.contextFitsModel(model);
				return summaryOf(counted);
			},
		};
	}

	it("no longer counts locally the re-render a model that reads another shape had of an archive a patch replaced", async () => {
		const sessionManager = SessionManager.inMemory();
		await seedArchive(sessionManager);
		const counts = localCounts(sessionManager);
		const shaped = await counts.sent(gemini);
		expect(shaped).not.toBe(counts.messages.find(message => message.role === "compactionSummary"));
		// The control: the count reads the re-render Gemini's request settled on.
		expect(counts.counted(gemini)).toBe(shaped);

		const compaction = latestCompaction(sessionManager);
		const replacement = await renderArchive(compaction.firstKeptEntryId, "REPLACED-ARCHIVE ");
		await sessionManager.patchEntries([
			{ entryId: compaction.id, entry: { preserveData: replacement.preserveData } },
		]);
		expect(counts.counted(gemini)).not.toBe(shaped);
	});

	// Claude stores its variant drawn in its own shape; a Claude configured to read another re-renders that variant.
	const reshapedClaude: Model = { ...claude, snapcompactShape: { variant: "8x8u-bw", frameSize: 1536 } };

	it("reads back none of the variant it stores for Claude across Claude's requests", async () => {
		const { session, sessionManager } = await setup(gpt, EXTENSION_SUMMARY);
		const variantReads = vi.spyOn(snapcompact, "viewWithoutThinking");
		for (let call = 0; call < 3; call++) {
			expectText(await sideRequestText(session, claude), [EXTENSION_FACT], NO_REASONING);
		}
		// The first request rendered the variant and stored it beside the archive: the stored copy is the view it holds,
		// so the archive keeps its key and no request reads that copy back.
		expect(storedArchive(sessionManager).archive.withoutThinking).toBeDefined();
		expect(variantReads).not.toHaveBeenCalled();
	});

	it("re-renders for a Claude that reads another shape the variant a patch stores beside the archive", async () => {
		const { session, sessionManager } = await setup(gpt, EXTENSION_SUMMARY);
		const compaction = latestCompaction(sessionManager);
		const request = async (model: Model) =>
			requestContent(await session.convertMessagesToLlm(session.messages, undefined, model));
		expect((await request(claude)).images.length).toBeGreaterThan(0);
		const before = await request(reshapedClaude);
		expectText(before.text, [EXTENSION_FACT], [VARIANT_MARKER, ...NO_REASONING]);

		await sessionManager.patchEntries([
			{ entryId: compaction.id, entry: { preserveData: withVariant(compaction, textVariant(VARIANT_MARKER)) } },
		]);
		// The variant in place is read as it is: the re-render decided for the one before is not kept.
		expectText((await request(reshapedClaude)).text, [VARIANT_MARKER], NO_REASONING);
	});

	it("does not count locally the re-render of a variant another patch replaced while it rendered", async () => {
		const sessionManager = SessionManager.inMemory();
		await seedArchive(sessionManager, EXTENSION_SUMMARY);
		const counts = localCounts(sessionManager);
		const original = counts.messages.find(message => message.role === "compactionSummary");
		// Claude stores its variant; the Claude that reads another shape starts re-rendering it.
		await counts.sent(claude);
		const compaction = latestCompaction(sessionManager);
		const scan = snapcompact.scanRenderability;
		const patched = vi.spyOn(snapcompact, "scanRenderability").mockImplementationOnce(async (...args) => {
			// Another writer stores a variant that reads as text, which needs no re-shaping.
			await sessionManager.patchEntries([
				{ entryId: compaction.id, entry: { preserveData: withVariant(compaction, textVariant(VARIANT_MARKER)) } },
			]);
			return scan(...args);
		});
		// The request that saw the variant change reads the stored one.
		expect(JSON.stringify(await counts.sent(reshapedClaude))).toContain(VARIANT_MARKER);
		expect(patched).toHaveBeenCalled();
		// The local count reads no re-render of the variant before: the summary as built, the stored variant unswapped.
		expect(counts.counted(reshapedClaude)).toBe(original);
	});

	it("no longer counts locally the retained prompts of a re-shaped summary a configured budget change leaves no room for", async () => {
		const sessionManager = SessionManager.inMemory();
		const RETAINED = "keep the deploy paused until the audit ends";
		sessionManager.appendMessage({ role: "user", content: `Earlier prompt: ${RETAINED}.`, timestamp: Date.now() });
		await seedArchive(sessionManager, EXTENSION_SUMMARY);
		const counts = localCounts(sessionManager);
		// Claude stores its variant; the Claude that reads another shape re-renders it, which its local count reads.
		await counts.sent(claude);
		const shaped = await counts.sent(reshapedClaude);
		expect(JSON.stringify(shaped)).toContain(RETAINED);
		expect(counts.counted(reshapedClaude)).toBe(shaped);

		// The setting changes, no entry does: the local count reads the re-shaped summary without the prompt.
		cfgCompactionV2RetainedMessageBudget.set(counts.settings, 0);
		const counted = JSON.stringify(counts.counted(reshapedClaude));
		expect(counted).toContain(EXTENSION_FACT);
		expect(counted).not.toContain(RETAINED);
	});

	it("no longer counts locally a re-render of the variant another patch replaced", async () => {
		const sessionManager = SessionManager.inMemory();
		await seedArchive(sessionManager, EXTENSION_SUMMARY);
		const counts = localCounts(sessionManager);
		// Claude stores its variant; the Claude that reads another shape re-renders it, which its local count reads.
		await counts.sent(claude);
		const shaped = await counts.sent(reshapedClaude);
		expect(counts.counted(reshapedClaude)).toBe(shaped);

		const compaction = latestCompaction(sessionManager);
		await sessionManager.patchEntries([
			{ entryId: compaction.id, entry: { preserveData: withVariant(compaction, textVariant(VARIANT_MARKER)) } },
		]);
		expect(counts.counted(reshapedClaude)).not.toBe(shaped);
	});

	// A summary built while its compaction held an archive carries that archive's blocks: once a patch removes the
	// archive, no reader gets them, whether its summary text names reasoning or not.
	it("gives GPT, DeepSeek and Claude the summary without the archive it was built with once a patch removes it", async () => {
		const { session, sessionManager, archive } = await setup(gpt, EXTENSION_SUMMARY);
		const compaction = latestCompaction(sessionManager);
		expect(requestContent(await session.convertMessagesToLlm(session.messages, undefined, gpt)).images).not.toEqual(
			[],
		);
		expect(await sideRequestText(session, deepseek)).toContain(imagedReply(archive));

		await sessionManager.patchEntries([{ entryId: compaction.id, entry: { preserveData: {} } }]);
		for (const model of [gpt, deepseek, claude]) {
			const sent = requestContent(await session.convertMessagesToLlm(session.messages, undefined, model));
			expectText(sent.text, [EXTENSION_FACT], ["HISTORY", REASONING]);
			expect(sent.images).toEqual([]);
		}
	});

	it("sends a summary whose compaction the branch no longer holds as it was built", async () => {
		const { session, sessionManager } = await setup(gpt, EXTENSION_SUMMARY);
		const compaction = latestCompaction(sessionManager);
		// A run's own copy of the messages, taken while the compaction was on the branch, which holds its frames.
		const held = [...session.messages];
		const summary = held.find(message => message.role === "compactionSummary");
		expect(summary?.role === "compactionSummary" && summary.images?.length).toBeGreaterThan(0);

		// The branch moves back before the compaction: no compaction on it has the summary's text and time, which is not
		// a removed archive.
		sessionManager.branch(compaction.firstKeptEntryId);
		expect(sessionManager.getBranchView().some(entry => entry.id === compaction.id)).toBe(false);
		const sent = requestContent(await session.convertMessagesToLlm(held, undefined, gpt));
		expect(sent.images.length).toBeGreaterThan(0);
	});

	it("sends Claude's main loop no frames or reasoning of an archive a patch removed", async () => {
		const { session, sessionManager, mock, archive } = await setup(claude, EXTENSION_SUMMARY);
		const compaction = latestCompaction(sessionManager);
		await session.prompt("Continue.");
		expect(requestContent(mock.calls.at(-1)?.context.messages).images.length).toBeGreaterThan(0);

		await sessionManager.patchEntries([{ entryId: compaction.id, entry: { preserveData: {} } }]);
		await session.prompt("Again.");
		const sent = requestContent(mock.calls.at(-1)?.context.messages);
		expectText(sent.text, [EXTENSION_FACT], ["HISTORY", REASONING, imagedReply(archive)]);
		expect(sent.images).toEqual([]);
	});

	it("sends a model that reads another frame shape no frames of an archive a patch removes while it re-renders", async () => {
		const { session, sessionManager, archive } = await setup(gpt, EXTENSION_SUMMARY);
		const compaction = latestCompaction(sessionManager);
		const scan = snapcompact.scanRenderability;
		vi.spyOn(snapcompact, "scanRenderability").mockImplementationOnce(async (...args) => {
			await sessionManager.patchEntries([{ entryId: compaction.id, entry: { preserveData: {} } }]);
			return scan(...args);
		});
		const sent = requestContent(await session.convertMessagesToLlm(session.messages, undefined, gemini));
		expectText(sent.text, [EXTENSION_FACT], ["HISTORY", imagedReply(archive)]);
		expect(sent.images).toEqual([]);
	});

	it("re-renders for a model that reads another frame shape the archive it read, not one a patch put in place while it rendered", async () => {
		const { session, sessionManager } = await setup(gpt, EXTENSION_SUMMARY);
		const compaction = latestCompaction(sessionManager);
		const original = compaction.preserveData;
		const TAG = "REPLACED-ARCHIVE ";
		const replacement = await renderArchive(compaction.firstKeptEntryId, TAG);
		const scan = snapcompact.scanRenderability;
		const compact = snapcompact.compact;
		// While the shape renders, another archive is put in place; the render reads the entry after that, then the
		// first archive's own object is put back in place before the render ends.
		vi.spyOn(snapcompact, "scanRenderability").mockImplementationOnce(async (...args) => {
			await sessionManager.patchEntries([
				{ entryId: compaction.id, entry: { preserveData: replacement.preserveData } },
			]);
			return scan(...args);
		});
		vi.spyOn(snapcompact, "compact").mockImplementationOnce(async (...args) => {
			const rendered = await compact(...args);
			compaction.preserveData = original;
			return rendered;
		});
		const request = async () =>
			requestContent(await session.convertMessagesToLlm(session.messages, undefined, gemini));
		const first = await request();
		expect(compaction.preserveData).toBe(original);
		expect(first.images.length).toBeGreaterThan(0);
		expect(first.text).not.toContain(`reply 0: ${TAG}`);
		const next = await request();
		expect(next.text).not.toContain(`reply 0: ${TAG}`);
		expect(next.images).toEqual(first.images);
	});

	it("gives an archive another key once the blob a frame names becomes readable, and the same one until then", async () => {
		const sessionManager = SessionManager.inMemory();
		const keptId = sessionManager.appendMessage({ role: "user", content: "Kept turn.", timestamp: Date.now() });
		const rendered = await renderArchive(keptId);
		const archive = rendered.preserveData?.[snapcompact.PRESERVE_KEY] as snapcompact.Archive;
		// A first frame named by a reference to a blob no store holds yet.
		const bytes = Buffer.concat([
			Buffer.from(archive.frames[0]!.data, "base64"),
			crypto.getRandomValues(new Uint8Array(64)),
		]);
		const hash = new Bun.SHA256().update(bytes).digest("hex");
		sessionManager.appendCompaction(EXTENSION_SUMMARY, "Earlier work.", keptId, 100, {
			details: rendered.details,
			preserveData: {
				[snapcompact.PRESERVE_KEY]: {
					...archive,
					frames: archive.frames.map((frame, index) =>
						index === 0 ? { ...frame, data: `blob:sha256:${hash}` } : frame,
					),
				},
			},
			method: "snapcompact",
		});
		const compaction = latestCompaction(sessionManager);
		const resolves = (data: string) => sessionManager.resolveFrameData(data) !== undefined;
		const before = compactionArchiveKey(compaction, resolves);
		// Nothing changed: the same entry object, the same slot, no write.
		expect(compactionArchiveKey(compaction, resolves)).toBe(before);

		sessionManager.putBlobSync(bytes);
		const after = compactionArchiveKey(compaction, resolves);
		expect(after).not.toBe(before);
		expect(compactionArchiveKey(compaction, resolves)).toBe(after);
	});

	it("gives an archive another key once a patch writes text that differs only in a lone surrogate", () => {
		const sessionManager = SessionManager.inMemory();
		const keptId = sessionManager.appendMessage({ role: "user", content: "Kept turn.", timestamp: Date.now() });
		const textArchive = (text: string) => ({
			[snapcompact.PRESERVE_KEY]: { frames: [], totalChars: text.length, truncatedChars: 0, text, textHead: text },
		});
		sessionManager.appendCompaction(EXTENSION_SUMMARY, "Earlier work.", keptId, 100, {
			preserveData: textArchive("¶ai: marker \uD800 end"),
		});
		const compaction = latestCompaction(sessionManager);
		const before = compactionArchiveKey(compaction);
		compaction.preserveData = textArchive("¶ai: marker \uFFFD end");
		expect(compactionArchiveKey(compaction)).not.toBe(before);
	});

	it("gives an archive another key once its image is written in place of a reference the store cannot read", () => {
		const sessionManager = SessionManager.inMemory();
		const keptId = sessionManager.appendMessage({ role: "user", content: "Kept turn.", timestamp: Date.now() });
		const image = Buffer.from("frame image bytes").toString("base64");
		const hash = new Bun.SHA256().update(Buffer.from(image, "base64")).digest("hex");
		const withFrame = (data: string) => ({
			[snapcompact.PRESERVE_KEY]: {
				frames: [{ data, mimeType: "image/png", width: 1, height: 1, chars: 1 }],
				totalChars: 1,
				truncatedChars: 0,
			},
		});
		sessionManager.appendCompaction(EXTENSION_SUMMARY, "Earlier work.", keptId, 100, {
			preserveData: withFrame(`blob:sha256:${hash}`),
		});
		const compaction = latestCompaction(sessionManager);
		// The store holds no blob under the reference.
		const resolves = (data: string) => !data.startsWith("blob:");
		const unreadable = compactionArchiveKey(compaction, resolves);
		compaction.preserveData = withFrame(image);
		expect(compactionArchiveKey(compaction, resolves)).not.toBe(unreadable);
		// A reference the store reads digests as the image it names: the same archive.
		compaction.preserveData = withFrame(`blob:sha256:${hash}`);
		const readable = compactionArchiveKey(compaction);
		compaction.preserveData = withFrame(image);
		expect(compactionArchiveKey(compaction)).toBe(readable);
	});

	// A summary is built with the blocks of its archive; readers that take it as built must not keep an archive a
	// patch replaced since. And a summary is matched to its own compaction, not to one with its text and time, which two
	// compactions written in the same millisecond share.
	it("gives GPT and DeepSeek the archive a patch puts in place of the one their summary was built with", async () => {
		const { session, sessionManager } = await setup(gpt, EXTENSION_SUMMARY);
		const compaction = latestCompaction(sessionManager);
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
			const sent = requestContent(await session.convertMessagesToLlm(session.messages, undefined, model));
			expectText(sent.text, [EXTENSION_FACT, REPLACED], ["reply 0:"]);
			expect(sent.images).toEqual([]);
		}
	});

	it("gives a summary its own compaction's archive only, not an older one's with the same text and time", async () => {
		setSystemTime(new Date("2026-12-25T00:00:00.000Z"));
		try {
			const sessionManager = SessionManager.inMemory();
			await seedArchive(sessionManager, EXTENSION_SUMMARY);
			const keptId = sessionManager.appendMessage({
				role: "user",
				content: "Later turn.",
				timestamp: Date.now(),
			});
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

	it("keeps reasoning from an alias that newly points at Claude after a side request warmed it under GPT", async () => {
		const reader = await setup(gpt);
		const alias: Model = {
			...getBundledModel("openrouter", "anthropic/claude-opus-4.6")!,
			id: "alias",
			snapcompactShape: { variant: "8on22-bw", frameSize: 1024 },
		};

		expect(await sideRequestText(reader.session, { ...alias, requestModelId: "openai/gpt-5.4" })).toContain(
			REASONING,
		);
		const forClaude = await sideRequestText(reader.session, {
			...alias,
			requestModelId: "anthropic/claude-opus-4.6",
		});
		expectText(forClaude, [], NO_REASONING);
	});

	it.each([
		["no installed font covers it", (capacity: number) => "abcd0123\u0378".repeat(4 * capacity)],
		[
			"its frames would hold the glyphs no font covers",
			(capacity: number) =>
				`${"abcd0123".repeat((35 * capacity) / 8)}${"\u0378".repeat(capacity / 2)}${"abcd0123".repeat(capacity / 8)}`,
		],
	])(
		"sends a model that reads another frame shape the archive as text within its window share when %s",
		async (_, source) => {
			const reader = await setup(gpt);
			// Two frames of this shape fit the archive share (0.6 of the compaction threshold, less the text edges) of
			// either window, so both readers share one render, and the smaller reads after the larger warmed it.
			const reader43k: Model = {
				...gemini,
				snapcompactShape: { variant: "8on22-bw", frameSize: 1024 },
				contextWindow: 43_000,
			};
			// The source as kept where an installed font covered it, so the frames were drawn there.
			const text = source(snapcompact.geometry(snapcompact.resolveShape(reader43k)).capacity);
			const entry = reader.sessionManager.getBranch().findLast(entry => entry.type === "compaction");
			if (entry?.type !== "compaction") throw new Error("Expected a compaction entry");
			(entry.preserveData![snapcompact.PRESERVE_KEY] as snapcompact.Archive).text = text;
			const read = async (model: Model) =>
				requestContent(await reader.session.convertMessagesToLlm(reader.session.messages, undefined, model));

			const warmed = await read({ ...reader43k, contextWindow: 50_000 });
			const { text: sent, images } = await read(reader43k);
			expect([...warmed.images, ...images]).toEqual([]);
			expect(sent).toContain(OMITTED);
			expect(sent.length).toBeLessThan(warmed.text.length);
			expect(reader.session.agent.tokenizer.countTokens(sent)).toBeLessThan(43_000 * 0.6);
			expect(storedArchive(reader.sessionManager).archive.text).toBe(text);
		},
	);

	it("keeps both ends of an archive's text that would crowd a small window, and all of it in a large one", async () => {
		const reader = await setup({ ...deepseek, contextWindow: 20_000 });

		const { text } = await turn(reader, undefined, { contains: ["turn 0:", "reply 39:", OMITTED], frames: "none" });
		// The archive takes at most its share of the window (0.6 of the compaction threshold).
		expect(reader.session.agent.tokenizer.countTokens(text)).toBeLessThan(20_000 * 0.6);
		expect(text.length).toBeLessThan(reader.archive.text!.length);

		await turn(reader, deepseek, { contains: [imagedReply(reader.archive)], absent: [OMITTED], frames: "none" });
	});

	it.each([
		// Already in the shape DeepSeek would read: text still wins over keeping the frames.
		["GPT", gpt, true],
		// Drawn at Claude's 1932px, not the shape DeepSeek would read: text still wins over a re-render.
		["Claude Opus 5.5", claude, false],
	] as const)(
		"sends DeepSeek V4.1 Flash the archive's text in place of its frames after %s, and the user's image as an image",
		async (_, archiveModel, sameShape) => {
			const edge = snapcompact.resolveShape(deepseekFlash).frameSize;
			expect(snapcompact.resolveShape(archiveModel).frameSize === edge).toBe(sameShape);
			const reader = await setup(archiveModel, undefined, undefined, archiveModel);

			await reader.session.setModel(deepseekFlash);
			await reader.session.prompt("What is in this image?", { images: [IMAGE] });
			const sent = reader.mock.calls.at(-1)?.context.messages ?? [];
			const { text, images } = requestContent(sent);
			// The image the user attached, in the user's own turn; no archive frames beside it.
			expect(images).toHaveLength(1);
			expect(requestContent(sent.slice(-1)).images).toEqual(images);
			expectText(text, [...TEXT_WITH_REASONING.contains!, imagedReply(reader.archive)], TEXT_WITH_REASONING.absent);
			expectOriginalIntact(reader);
		},
	);

	// Written before `Archive.text` (or by an extension): its middle exists only as frames, or not at all.
	const framesOnly = (archive: snapcompact.Archive) => delete archive.text;
	const edgesOnly = (archive: snapcompact.Archive) => {
		delete archive.text;
		archive.frames = [];
		archive.textHead = "edge line of archived history\n".repeat(4_000);
	};
	const smallFlash: Model = { ...deepseekFlash, contextWindow: 20_000 };
	it.each([
		["its frames to the image profile, then text to the text-only one", framesOnly, [deepseekFlash, textOnlyFlash]],
		["text to the text-only profile, then its frames to the image one", framesOnly, [textOnlyFlash, deepseekFlash]],
		["text within a small window's share when it has no frames either", edgesOnly, [smallFlash]],
	] as const)("sends DeepSeek V4.1 Flash an archive with no kept source text: %s", async (_, legacy, models) => {
		const sessionManager = SessionManager.inMemory();
		const { archive } = await seedArchive(sessionManager);
		const entry = sessionManager.getBranch().findLast(entry => entry.type === "compaction");
		const stored = entry?.type === "compaction" ? entry.preserveData?.[snapcompact.PRESERVE_KEY] : undefined;
		if (!stored) throw new Error("Expected a stored snapcompact archive");
		legacy(stored as snapcompact.Archive);
		const { session, mock } = startSession(sessionManager, models[0]);

		for (const model of models) {
			await session.setModel(model);
			await session.prompt("Continue.");
			const { text, images } = requestContent(mock.calls.at(-1)?.context.messages);
			if (model.input.includes("image") && legacy === framesOnly) {
				expect(images).toEqual(archive.frames.map(frame => frame.data));
				expect(text).toContain(FRAME_LEGEND);
			} else {
				expect(images).toEqual([]);
				expect(text).not.toContain(FRAME_LEGEND);
				// The archive takes at most its share of the window (0.6 of the compaction threshold).
				expect(session.agent.tokenizer.countTokens(text)).toBeLessThan((model.contextWindow ?? 0) * 0.6);
			}
		}
	});

	it("judges DeepSeek V4.1 Flash's first pass after a resume against the archive text it reads", async () => {
		const sessionManager = SessionManager.inMemory();
		await seedArchive(sessionManager);
		sessionManager.appendMessage({ role: "user", content: "A newer task. ".repeat(100), timestamp: Date.now() });
		sessionManager.appendMessage(gptReply([{ type: "text", text: "New task done." }]));
		sessionManager.appendMessage({ role: "user", content: "Current turn.", timestamp: Date.now() });
		// No model call yet, so the live summary still carries GPT's frames.
		const { session } = startSession(sessionManager, deepseekFlash, {
			"compaction.keepRecentTokens": 1,
			"compaction.thresholdTokens": 60_000,
		});

		await session.compact(undefined, { mode: "snapcompact" });
		expect(sessionManager.getBranch().filter(entry => entry.type === "compaction")).toHaveLength(2);
	});

	it.each([
		// One frame in front of ~33,000 tokens of kept source: the text DeepSeek reads costs more than the frame.
		{ side: "compacts first once", frameCount: 1, lines: 6_000, atRequest: { attempts: 1, compactions: 2 } },
		// Four frames in front of ~1,100 tokens: the text costs less than the frames.
		{ side: "does not compact first until", frameCount: 4, lines: 200, atRequest: { attempts: 0, compactions: 1 } },
	])(
		"$side the archive text DeepSeek V4.1 Flash reads after a resume crosses the trigger",
		async ({ frameCount, lines, atRequest }) => {
			const sessionManager = SessionManager.inMemory();
			const keptId = sessionManager.appendMessage({ role: "user", content: "Kept turn.", timestamp: Date.now() });
			const text = "archived history line\n".repeat(lines);
			const frame = { data: "ZmFrZQ==", mimeType: "image/png", cols: 4, rows: 2, chars: 8 };
			sessionManager.appendCompaction("Archived onto frames.", undefined, keptId, 40_000, {
				method: "snapcompact",
				preserveData: {
					snapcompact: {
						frames: Array.from({ length: frameCount }, () => frame),
						text,
						textHead: text.slice(0, 100),
						textTail: text.slice(-100),
						totalChars: 200 + 8 * frameCount,
						truncatedChars: 0,
					},
				},
			});
			sessionManager.appendMessage(gptReply([{ type: "text", text: "Kept reply." }]));
			const { session, agent, mock } = startSession(sessionManager, deepseekFlash, {
				"compaction.enabled": true,
				"compaction.thresholdTokens": 40_000,
				"compaction.methodOrder": ["snapcompact"],
				"compaction.autoContinue": false,
				"compaction.asyncEnabled": false,
				"compaction.keepRecentTokens": 1,
				"contextPromotion.enabled": false,
			});
			// No model call yet, so the live summary still carries the frames.
			const framed = agent.tokenizer.countMessages(session.messages);
			const read = agent.tokenizer.countMessages(
				await session.convertMessagesToLlm(session.messages, undefined, deepseekFlash),
			);
			// A prompt that crosses the trigger counted one way and not the other.
			expect(Math.abs(read - framed)).toBeGreaterThan(4_000);
			expect(read > framed).toBe(atRequest.attempts === 1);
			const sentence = "the quick brown fox jumps over the lazy dog. ";
			const promptTokens = 40_000 - Math.round((framed + read) / 2);
			const prompt = sentence.repeat(Math.ceil(promptTokens / agent.tokenizer.countTokens(sentence)));
			let attempts = 0;
			session.subscribe(event => {
				if (event.type === "auto_compaction_start") attempts++;
			});
			let seen: { attempts: number; compactions: number } | undefined;
			mock.push(() => {
				seen = {
					attempts,
					compactions: sessionManager.getBranch().filter(entry => entry.type === "compaction").length,
				};
				return { content: ["ok"] };
			});

			await session.prompt(prompt);
			expect(seen).toEqual(atRequest);
		},
	);

	/** A file-backed session under the harness directory, closed when the test ends. */
	function fileSession(name: string): SessionManager {
		const sessionManager = SessionManager.create(harness.harnessDir().path(), harness.harnessDir().join(name));
		harness.onDispose(() => sessionManager.close());
		return sessionManager;
	}

	/** A full collection once the current job ends, so the weak references made in it keep none of their targets. */
	async function collectGarbage(): Promise<void> {
		const { promise, resolve } = Promise.withResolvers<void>();
		setImmediate(resolve);
		await promise;
		Bun.gc(true);
	}

	/** A weak reference to an object nothing else holds: the control that a collection ran. */
	function weakRefToUnattached(): WeakRef<object> {
		return new WeakRef({ unattached: true });
	}

	/** Weak references to the archive slot `compaction` holds now and to that archive's key. */
	function weakRefsToArchive(compaction: CompactionEntry): { slot: WeakRef<object>; key: WeakRef<object> } {
		const slot = compaction.preserveData?.[snapcompact.PRESERVE_KEY];
		const key = compactionArchiveKey(compaction);
		if (typeof slot !== "object" || slot === null || !key) throw new Error("Expected an archive slot and its key");
		return { slot: new WeakRef(slot), key: new WeakRef(key) };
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
		const { session, sessionManager } = await setup(gpt, EXTENSION_SUMMARY);
		const compaction = latestCompaction(sessionManager);
		const request = async () => requestContent(await session.convertMessagesToLlm(session.messages, undefined, gpt));
		expect((await request()).images.length).toBeGreaterThan(0);
		const archive = weakRefsToArchive(compaction);

		await sessionManager.patchEntries([{ entryId: compaction.id, entry: { preserveData: {} } }]);
		// A request after the removal reads the compaction again; its key's record goes with the archive.
		await request();
		expect(compactionArchiveKey(compaction)).toBeUndefined();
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
		const { session, sessionManager } = await setup(gpt, EXTENSION_SUMMARY, fileSession("retention-cold"));
		await sessionManager.ensureOnDisk();
		const older = latestCompaction(sessionManager);
		const request = async () => requestContent(await session.convertMessagesToLlm(session.messages, undefined, gpt));
		expect((await request()).images.length).toBeGreaterThan(0);
		const archive = weakRefsToArchive(older);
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
		expect(compactionArchiveKey(older)).toBe(archive.key.deref());
	});

	it("keeps none of the variant Claude stored beside an archive alive once its compaction's body goes cold", async () => {
		const { session, sessionManager } = await setup(gpt, EXTENSION_SUMMARY, fileSession("retention-variant"));
		await sessionManager.ensureOnDisk();
		const older = latestCompaction(sessionManager);
		const request = async (model: Model) =>
			requestContent(await session.convertMessagesToLlm(session.messages, undefined, model));
		// The first request renders the variant and stores it; the second reads it as the session's own; the Claude that
		// reads another shape re-renders it and keeps that re-render for its local counts.
		expect((await request(claude)).images.length).toBeGreaterThan(0);
		expect((await request(claude)).text).not.toContain(REASONING);
		expect((await request(reshapedClaude)).text).not.toContain(REASONING);
		const variant = weakRefToStoredVariant(older);

		compactAgain(sessionManager, session);
		expect(Object.getOwnPropertyDescriptor(older, "preserveData")?.get).toBeDefined();
		for (const model of [claude, reshapedClaude]) expect((await request(model)).text).toContain(EXTENSION_FACT);
		const control = weakRefToUnattached();
		await collectGarbage();
		expect(control.deref()).toBeUndefined();
		expect(variant.deref()).toBeUndefined();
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
		for (const model of [deepseek, claude, reshapedClaude]) expect((await request(model)).text).toContain(FIRST);

		// A later compaction holds the same preserveData object under a summary of its own.
		compact(SECOND, sessionManager.appendMessage({ role: "user", content: "Later turn.", timestamp: Date.now() }));
		expect(latestCompaction(sessionManager)).not.toBe(first);
		expect(latestCompaction(sessionManager).preserveData).toBe(first.preserveData);
		session.agent.replaceMessages(sessionManager.buildSessionContext().messages);
		const forText = await request(deepseek);
		const forClaude = await request(claude);
		const forReshaped = await request(reshapedClaude);
		for (const sent of [forText, forClaude, forReshaped]) {
			expect(sent.text).toContain(SECOND);
			expect(sent.text).not.toContain(FIRST);
		}
		// DeepSeek reads the archive's reasoning; Claude reads none.
		expect(forClaude.text).not.toContain(REASONING);
		expect(forReshaped.text).not.toContain(REASONING);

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

	it("stores a valid no-reasoning variant in place of a malformed one beside the archive", async () => {
		const sessionManager = SessionManager.inMemory();
		await seedArchive(sessionManager, EXTENSION_SUMMARY);
		const compaction = latestCompaction(sessionManager);
		// A variant with no summary, which the archive reads past: a reader renders one.
		const malformed = { ...textVariant("malformed variant"), summary: "" };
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
		await seedArchive(repaired, EXTENSION_SUMMARY);
		const target = latestCompaction(repaired);
		render.mockClear();
		await repaired.patchEntries([
			{ entryId: target.id, entry: { preserveData: withVariant(target, { ...malformed }) } },
		]);
		const REPAIRED = "variant-only marker: repaired in place";
		render.mockImplementationOnce(async (...args) => {
			const slot = target.preserveData?.[snapcompact.PRESERVE_KEY] as { withoutThinking: object };
			Object.assign(slot.withoutThinking, textVariant(REPAIRED));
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
		expect(kept?.archive.text).toContain(REPAIRED);
		// The request that saw it reads the summary again and sends that variant, as the next request does.
		expect(read.text).toContain(REPAIRED);
		const next = requestContent(
			await writer.session.convertMessagesToLlm(writer.session.messages, undefined, claude),
		);
		expect(next.text).toContain(REPAIRED);
		expect(render).toHaveBeenCalledTimes(1);
	});

	it("reads the archive a patch writes into the objects the entry already holds", async () => {
		const { session, sessionManager } = await setup(gpt, EXTENSION_SUMMARY);
		const compaction = latestCompaction(sessionManager);
		const request = async (model: Model) =>
			requestContent(await session.convertMessagesToLlm(session.messages, undefined, model));
		const IN_PLACE = "IN-PLACE-ARCHIVE ";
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
	});

	it("reads the archive an in-place update of the compaction's body writes, and one a rewrite after an in-place edit does", async () => {
		const { session, sessionManager } = await setup(gpt, EXTENSION_SUMMARY);
		const compaction = latestCompaction(sessionManager);
		const request = async () =>
			requestContent(await session.convertMessagesToLlm(session.messages, undefined, deepseek));
		/** Writes `tag`'s archive's fields into the slot the compaction holds, keeping that object. */
		const writeInto = async (tag: string) => {
			const rendered = await renderArchive(compaction.firstKeptEntryId, tag);
			return (entry: SessionEntry) => {
				if (entry.type !== "compaction") throw new Error("Expected the compaction");
				const slot = entry.preserveData?.[snapcompact.PRESERVE_KEY] as Record<string, unknown>;
				for (const field of Object.keys(slot)) delete slot[field];
				Object.assign(slot, rendered.preserveData?.[snapcompact.PRESERVE_KEY]);
			};
		};
		expect((await request()).text).not.toContain("UPDATED-");

		const UPDATED = "UPDATED-BODY ";
		sessionManager.updateEntryBody(compaction.id, await writeInto(UPDATED));
		expect((await request()).text).toContain(`reply 39: ${UPDATED}`);

		const REWRITTEN = "UPDATED-REWRITE ";
		(await writeInto(REWRITTEN))(compaction);
		await sessionManager.rewriteEntries();
		expect((await request()).text).toContain(`reply 39: ${REWRITTEN}`);
	});
});
