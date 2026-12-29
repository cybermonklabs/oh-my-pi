// A snapcompact archive rendered under GPT keeps its `¶think:` reasoning, which Claude refuses to replay
// (`reasoning_extraction`): a switch, resume, or side request bringing Claude to it must send its no-reasoning view.
// A model without image input must get the archive's kept text in place of frames, as must one whose catalog rule says
// it reads that text better (DeepSeek V4.1 Flash), and a model that reads another frame shape best the archive
// re-rendered in its own. The original stays intact.
import { afterEach, beforeEach, describe, expect, it, onTestFinished, setSystemTime, vi } from "bun:test";
import * as path from "node:path";
import { Agent, type CompactionSummaryMessage, Tokenizer } from "@oh-my-pi/pi-agent-core";
import type { AssistantMessage, Message, Model } from "@oh-my-pi/pi-ai";
import { getBundledModel } from "@oh-my-pi/pi-catalog/models";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import type { AgentSession } from "@oh-my-pi/pi-coding-agent/session/agent-session";
import type { SessionEntry } from "@oh-my-pi/pi-coding-agent/session/session-entries";
import { convertToLlm } from "@oh-my-pi/pi-coding-agent/session/messages";
import { SessionMaintenance, type SessionMaintenanceHost } from "@oh-my-pi/pi-coding-agent/session/session-maintenance";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import { TempDir } from "@oh-my-pi/pi-utils";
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

/** Seeds an archive rendered under `archiveModel` into `sessionManager` (`summary` replaces its summary, as an
 *  extension may). */
async function seedArchive(sessionManager: SessionManager, summary?: string, archiveModel: Model = gpt) {
	const keptId = sessionManager.appendMessage({ role: "user", content: "Kept turn.", timestamp: Date.now() });
	const filler = "the quick brown fox jumps over the lazy dog. ".repeat(20);
	const messagesToSummarize = Array.from({ length: 40 }, (_, i): Message[] => [
		{ role: "user", content: `turn ${i}: ${filler}`, timestamp: Date.now() },
		gptReply([
			{ type: "thinking", thinking: `${REASONING} ${i}: ${filler}\n\n${REASONING} ${i} continued: ${filler}` },
			{ type: "text", text: `reply ${i}: ${filler}` },
		]),
	]).flat();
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

/** A one-frame archive whose kept source carries `marker`: a reader of its text in place of frames reads it, while the
 *  summary as built for frames shows only the frame. */
function frameArchive(marker: string): Record<string, unknown> {
	const text = `archived history line: ${marker}\n`;
	const frame = { data: "ZmFrZQ==", mimeType: "image/png", cols: 4, rows: 2, chars: 8 };
	return { [snapcompact.PRESERVE_KEY]: { frames: [frame], text, totalChars: text.length + 8, truncatedChars: 0 } };
}

/** An archive of forty turns whose user text carries `marker`, rendered for `model`. With `thinking` its replies carry
 *  reasoning and its summary declares it; without, neither does, as in a stored no-reasoning view. */
async function renderArchive(marker: string, model: Model, thinking = true): Promise<snapcompact.CompactionResult> {
	const filler = "the quick brown fox jumps over the lazy dog. ".repeat(20);
	const messagesToSummarize = Array.from({ length: 40 }, (_, i): Message[] => [
		{ role: "user", content: `turn ${i}: ${marker} ${filler}`, timestamp: Date.now() },
		gptReply([
			...(thinking ? [{ type: "thinking" as const, thinking: `${REASONING} ${i}: ${filler}` }] : []),
			{ type: "text", text: `reply ${i}: ${filler}` },
		]),
	]).flat();
	const fileOps = snapcompact.createFileOps();
	return snapcompact.compact(
		{ firstKeptEntryId: "kept", messagesToSummarize, turnPrefixMessages: [], tokensBefore: 100_000, fileOps },
		{ model, includeThinking: thinking },
	);
}

function liveSummary(session: AgentSession): CompactionSummaryMessage {
	const summary = session.messages.find(message => message.role === "compactionSummary");
	if (summary?.role !== "compactionSummary") throw new Error("Expected a compaction summary in the live context");
	return summary;
}

/** The text `model`, by default a reader of an archive's text in place of its frames, reads for `summary`. */
async function textRead(session: AgentSession, summary: CompactionSummaryMessage, model = deepseek): Promise<string> {
	return requestContent(await session.convertMessagesToLlm([summary], undefined, model)).text;
}

/** Counts, from now on, the entries of `branch` the archive lookup visits: each read of an entry's type it makes. */
function countArchiveLookupVisits(branch: readonly SessionEntry[]): () => number {
	let visits = 0;
	for (const entry of branch) {
		const { type } = entry;
		Object.defineProperty(entry, "type", {
			get() {
				if (new Error().stack?.includes("archiveEntry")) visits++;
				return type;
			},
			configurable: true,
			enumerable: true,
		});
	}
	return () => visits;
}

/** Appends a compaction holding `archived`'s archive after a kept turn, and a reply; the compaction's id. */
function appendArchive(sessionManager: SessionManager, archived: snapcompact.CompactionResult): string {
	const keptId = sessionManager.appendMessage({ role: "user", content: "Kept turn.", timestamp: Date.now() });
	const compactionId = sessionManager.appendCompaction(
		archived.summary,
		archived.shortSummary,
		keptId,
		archived.tokensBefore,
		{ details: archived.details, preserveData: archived.preserveData, method: "snapcompact" },
	);
	sessionManager.appendMessage(gptReply([{ type: "text", text: "Kept reply." }]));
	return compactionId;
}

/** A session on GPT whose compaction holds `archived`'s archive, with the compaction's id and the live summary. */
function archivedSession(archived: snapcompact.CompactionResult) {
	const sessionManager = SessionManager.inMemory();
	const compactionId = appendArchive(sessionManager, archived);
	const started = startSession(sessionManager, gpt);
	return { ...started, compactionId, summary: liveSummary(started.session) };
}

/** Counts the archive renders from now on. */
function countRenders(): () => number {
	const compact = snapcompact.compact;
	let renders = 0;
	vi.spyOn(snapcompact, "compact").mockImplementation(async (...args) => {
		renders++;
		return compact(...args);
	});
	return () => renders;
}

/** The archive slot `compactionId`'s compaction holds now. */
function archiveSlot(sessionManager: SessionManager, compactionId: string): Record<string, unknown> {
	const entry = sessionManager.getEntry(compactionId);
	if (entry?.type !== "compaction") throw new Error("Expected the compaction");
	return entry.preserveData![snapcompact.PRESERVE_KEY] as Record<string, unknown>;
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
		const lookupVisits = countArchiveLookupVisits(sessionManager.getBranchView());
		expect(await sideRequestText(session, claude)).toContain(EXTENSION_FACT);
		const first = lookupVisits();
		expect(first).toBeGreaterThan(0);
		for (let call = 0; call < 2; call++) expect(await sideRequestText(session, claude)).toContain(EXTENSION_FACT);
		expect(lookupVisits()).toBe(first);
	});

	it("visits only the branch's compactions to find the archive behind a summary, however long the branch", async () => {
		const lookupVisits = async (turns: number) => {
			const sessionManager = SessionManager.inMemory();
			const keptId = sessionManager.appendMessage({ role: "user", content: "Kept turn.", timestamp: Date.now() });
			sessionManager.appendCompaction("Archived onto frames.", undefined, keptId, 40_000, {
				method: "snapcompact",
				preserveData: frameArchive("ARCHIVED-MARKER"),
			});
			for (let turn = 0; turn < turns; turn++) {
				sessionManager.appendMessage({ role: "user", content: `request ${turn}`, timestamp: Date.now() });
				sessionManager.appendMessage(gptReply([{ type: "text", text: `answer ${turn}` }]));
			}
			const { session } = startSession(sessionManager, gpt);
			const branch = sessionManager.getLoadedBranch();
			const visits = countArchiveLookupVisits(branch);
			expect(await textRead(session, liveSummary(session))).toContain("ARCHIVED-MARKER");
			expect(sessionManager.getLoadedBranch()).toBe(branch);
			return visits();
		};

		expect({ short: await lookupVisits(100), long: await lookupVisits(1_000) }).toEqual({ short: 1, long: 1 });
	});

	it("finds an archive a patch added to a summary's compaction after a lookup found none", async () => {
		const sessionManager = SessionManager.inMemory();
		const keptId = sessionManager.appendMessage({ role: "user", content: "Kept turn.", timestamp: Date.now() });
		const compactionId = sessionManager.appendCompaction("Archived onto frames.", undefined, keptId, 40_000, {
			method: "snapcompact",
		});
		sessionManager.appendMessage(gptReply([{ type: "text", text: "Kept reply." }]));
		const { session } = startSession(sessionManager, gpt);
		const summary = liveSummary(session);
		expect(await textRead(session, summary)).not.toContain("PATCHED-MARKER");

		await sessionManager.patchEntries([
			{ entryId: compactionId, entry: { preserveData: frameArchive("PATCHED-MARKER") } },
		]);

		expect(await textRead(session, summary)).toContain("PATCHED-MARKER");
	});

	it("drops the archive it found once the branch moves off that compaction", async () => {
		const sessionManager = SessionManager.inMemory();
		const keptId = sessionManager.appendMessage({ role: "user", content: "Kept turn.", timestamp: Date.now() });
		sessionManager.appendCompaction("Archived onto frames.", undefined, keptId, 40_000, {
			method: "snapcompact",
			preserveData: frameArchive("LEFT-MARKER"),
		});
		sessionManager.appendMessage(gptReply([{ type: "text", text: "Kept reply." }]));
		const { session } = startSession(sessionManager, gpt);
		const summary = liveSummary(session);
		expect(await textRead(session, summary)).toContain("LEFT-MARKER");

		sessionManager.branch(keptId);
		sessionManager.appendMessage({ role: "user", content: "Another direction.", timestamp: Date.now() });

		expect(sessionManager.getLoadedBranch().some(entry => entry.type === "compaction")).toBe(false);
		expect(await textRead(session, summary)).not.toContain("LEFT-MARKER");
	});

	it("reads a summary's own compaction once a newer one with its text and time joins the branch", async () => {
		const sessionManager = SessionManager.inMemory();
		// Both compactions get one timestamp and one text, the summary's; only the entry it was made from is its own.
		const at = new Date();
		const compactAt = (keptId: string, marker: string) => {
			setSystemTime(at);
			try {
				return sessionManager.appendCompaction("Archived onto frames.", undefined, keptId, 40_000, {
					method: "snapcompact",
					preserveData: frameArchive(marker),
				});
			} finally {
				setSystemTime();
			}
		};
		compactAt(sessionManager.appendMessage({ role: "user", content: "Kept turn.", timestamp: Date.now() }), "OLDER");
		sessionManager.appendMessage(gptReply([{ type: "text", text: "Kept reply." }]));
		const { session } = startSession(sessionManager, gpt);
		const summary = liveSummary(session);
		expect(await textRead(session, summary)).toContain("OLDER");

		const newer = compactAt(
			sessionManager.appendMessage({ role: "user", content: "Next turn.", timestamp: Date.now() }),
			"NEWER",
		);

		const matching = sessionManager
			.getLoadedBranch()
			.findLast(
				entry =>
					entry.type === "compaction" &&
					entry.summary === summary.summary &&
					new Date(entry.timestamp).getTime() === summary.timestamp,
			);
		expect(matching?.id).toBe(newer);
		const text = await textRead(session, summary);
		expect(text).toContain("OLDER");
		expect(text).not.toContain("NEWER");
	});

	it.each([
		["the text in place of its frames", deepseek],
		["the no-reasoning view", claude],
		["the frames in its own shape", gemini],
	] as const)("gives a reader %s of an archive a patch replaced after it read the one before", async (_, model) => {
		const sessionManager = SessionManager.inMemory();
		const keptId = sessionManager.appendMessage({ role: "user", content: "Kept turn.", timestamp: Date.now() });
		const first = await renderArchive("FIRST-SOURCE", gpt);
		const compactionId = sessionManager.appendCompaction(
			first.summary,
			first.shortSummary,
			keptId,
			first.tokensBefore,
			{ details: first.details, preserveData: first.preserveData, method: "snapcompact" },
		);
		sessionManager.appendMessage(gptReply([{ type: "text", text: "Kept reply." }]));
		const { session } = startSession(sessionManager, gpt);
		const summary = liveSummary(session);
		expect(await textRead(session, summary, model)).toContain("FIRST-SOURCE");

		const second = await renderArchive("SECOND-SOURCE", gpt);
		await sessionManager.patchEntries([{ entryId: compactionId, entry: { preserveData: second.preserveData } }]);

		expectText(await textRead(session, summary, model), ["SECOND-SOURCE"], ["FIRST-SOURCE"]);
	});

	it.each([
		["variant", (frame: snapcompact.Frame): object => ({ ...frame, variant: "metadata-test" })],
		["lineRepeat", (frame: snapcompact.Frame): object => ({ ...frame, lineRepeat: 7 })],
		["columns", (frame: snapcompact.Frame): object => ({ ...frame, columns: 9 })],
		["stopwordDim", (frame: snapcompact.Frame): object => ({ ...frame, stopwordDim: !(frame.stopwordDim ?? false) })],
	] as const)(
		"decides again how a reader of another shape reads frames whose %s a patch changed",
		async (_, change) => {
			const { session, sessionManager, compactionId, summary } = archivedSession(
				await renderArchive("GEMINI-SOURCE", gemini, false),
			);
			await textRead(session, summary, gemini);
			const renders = countRenders();
			const slot = archiveSlot(sessionManager, compactionId) as unknown as snapcompact.Archive;
			await sessionManager.patchEntries([
				{
					entryId: compactionId,
					entry: { preserveData: { [snapcompact.PRESERVE_KEY]: { ...slot, frames: slot.frames.map(change) } } },
				},
			]);

			await textRead(session, summary, gemini);

			// Frames no longer drawn in the reader's shape are drawn again in it.
			expect(renders()).toBe(1);
		},
	);

	it.each([
		["replaced", true],
		["removed", false],
	] as const)("gives Claude the archive's stored no-reasoning view after a patch %s it", async (_, replace) => {
		const other = await renderArchive("OTHER-SOURCE", claude, false);
		const { session, sessionManager, compactionId, summary } = archivedSession(
			await renderArchive("FIRST-SOURCE", gpt),
		);
		expectText(await textRead(session, summary, claude), ["FIRST-SOURCE"], NO_REASONING);
		const { withoutThinking, ...archive } = archiveSlot(sessionManager, compactionId);
		expect(withoutThinking).toBeDefined();
		const renders = countRenders();
		const otherVariant = { summary: other.summary, archive: other.preserveData![snapcompact.PRESERVE_KEY] };
		await sessionManager.patchEntries([
			{
				entryId: compactionId,
				entry: {
					preserveData: {
						[snapcompact.PRESERVE_KEY]: replace ? { ...archive, withoutThinking: otherVariant } : archive,
					},
				},
			},
		]);

		const text = await textRead(session, summary, claude);

		if (replace) {
			expectText(text, ["OTHER-SOURCE"], [...NO_REASONING, "FIRST-SOURCE"]);
			expect(renders()).toBe(0);
		} else {
			expectText(text, ["FIRST-SOURCE"], NO_REASONING);
			expect(renders()).toBe(1);
		}
	});

	it("keeps the no-reasoning view it stored beside an archive: the next read renders nothing", async () => {
		const { session, summary } = archivedSession(await renderArchive("FIRST-SOURCE", gpt));
		const renders = countRenders();
		const read = await textRead(session, summary, claude);
		expect(renders()).toBe(1);

		expect(await textRead(session, summary, claude)).toBe(read);
		expect(renders()).toBe(1);
	});

	it("keeps an archive's views across a prune and a patch of another entry", async () => {
		const { session, sessionManager, summary } = archivedSession(await renderArchive("FIRST-SOURCE", gpt));
		const renders = countRenders();
		const read = await textRead(session, summary, claude);
		const reply = sessionManager.appendMessage(gptReply([{ type: "text", text: "Another reply." }]));
		sessionManager.notifyPruned([{ entryId: reply }]);
		await sessionManager.patchEntries([{ entryId: reply, message: { continued: true } }]);

		expect(await textRead(session, summary, claude)).toBe(read);
		expect(renders()).toBe(1);
	});

	it("stores no no-reasoning view beside an archive a patch put in place while the view rendered, and reads the new one", async () => {
		const second = await renderArchive("SECOND-SOURCE", gpt);
		const { session, sessionManager, compactionId, summary } = archivedSession(
			await renderArchive("FIRST-SOURCE", gpt),
		);
		// The first render, the no-reasoning view of the first archive, waits until the patch below has landed.
		const compact = snapcompact.compact;
		const rendering = Promise.withResolvers<void>();
		const release = Promise.withResolvers<void>();
		let renders = 0;
		vi.spyOn(snapcompact, "compact").mockImplementation(async (...args) => {
			if (renders++ === 0) {
				rendering.resolve();
				await release.promise;
			}
			return compact(...args);
		});

		const pending = textRead(session, summary, claude);
		await rendering.promise;
		await sessionManager.patchEntries([{ entryId: compactionId, entry: { preserveData: second.preserveData } }]);
		release.resolve();

		expectText(await pending, ["SECOND-SOURCE"], [...NO_REASONING, "FIRST-SOURCE"]);
		const variant = storedArchive(sessionManager).archive.withoutThinking;
		expect(variant ? snapcompact.archiveSourceText(variant.archive) : "").not.toContain("FIRST-SOURCE");
		expectText(await textRead(session, summary, claude), ["SECOND-SOURCE"], [...NO_REASONING, "FIRST-SOURCE"]);
	});

	it.each([
		["as the flush starts", false],
		["once the flush has yielded", true],
	] as const)(
		"reads the archive a patch put in place %s, while the no-reasoning view it rendered was being stored",
		async (_, yielded) => {
			const second = await renderArchive("SECOND-SOURCE", gpt);
			const { session, sessionManager, compactionId, summary } = archivedSession(
				await renderArchive("FIRST-SOURCE", gpt),
			);
			// The write of the stored view flushes once the view is set; the other patch lands during that flush,
			// before the write's call returns or after.
			const flush = sessionManager.flush.bind(sessionManager);
			let replaced = false;
			vi.spyOn(sessionManager, "flush").mockImplementation(async () => {
				if (!replaced && archiveSlot(sessionManager, compactionId).withoutThinking) {
					replaced = true;
					if (yielded) await Promise.resolve();
					await sessionManager.patchEntries([
						{ entryId: compactionId, entry: { preserveData: second.preserveData } },
					]);
				}
				return flush();
			});

			expectText(await textRead(session, summary, claude), ["SECOND-SOURCE"], [...NO_REASONING, "FIRST-SOURCE"]);
			expect(replaced).toBe(true);
			const variant = storedArchive(sessionManager).archive.withoutThinking;
			expect(variant ? snapcompact.archiveSourceText(variant.archive) : "").not.toContain("FIRST-SOURCE");
		},
	);

	it("leaves a re-drawn view settled before a frame was written in place out of a synchronous count", async () => {
		const sessionManager = SessionManager.inMemory();
		const compactionId = appendArchive(sessionManager, await renderArchive("FIRST-SOURCE", gpt));
		const messages = sessionManager.buildSessionContext().messages;
		const summary = messages.find(message => message.role === "compactionSummary");
		if (summary?.role !== "compactionSummary") throw new Error("Expected a compaction summary");
		const agent = new Agent({ initialState: { model: gpt, systemPrompt: [], tools: [], messages } });
		const maintenance = new SessionMaintenance({
			agent,
			settings: Settings.isolated(),
			model: () => gpt,
			messages: () => agent.state.messages,
			nonMessageTokenSource: () => ({}),
			sessionManager,
			buildDisplaySessionContext: (model: Model = gpt) => sessionManager.buildSessionContext({ model }),
			getContextUsage: () => undefined,
			getContextAnswer: () => undefined,
		} as unknown as SessionMaintenanceHost);
		// Re-drawn in Gemini's frame shape, and settled for synchronous counts.
		await maintenance.messagesForModel([summary], gemini);
		const counts = vi.spyOn(Tokenizer.prototype, "countMessages");
		const countedSummary = () =>
			counts.mock.calls.flatMap(([counted]) => counted).findLast(message => message.role === "compactionSummary");
		maintenance.contextFitsModel(gemini);
		expect(countedSummary()).not.toBe(summary);
		counts.mockClear();

		sessionManager.updateEntryBody(compactionId, entry => {
			if (entry.type !== "compaction") throw new Error("Expected the compaction");
			(entry.preserveData![snapcompact.PRESERVE_KEY] as snapcompact.Archive).frames[0]!.data = "ZmFrZQ==";
		});
		maintenance.contextFitsModel(gemini);

		expect(countedSummary()).toBe(summary);
		const renders = countRenders();
		await maintenance.messagesForModel([summary], gemini);
		expect(renders()).toBe(1);
	});

	it("keeps Claude on a legendless summary's own archive once a newer one with reasoning, its text and time follows", async () => {
		const sessionManager = SessionManager.inMemory();
		const older = await renderArchive("OLDER-SOURCE", claude, false);
		const newer = await renderArchive("NEWER-SOURCE", claude);
		// Both compactions get one timestamp and the extension's summary; only the first is the live summary's own.
		const at = new Date();
		const compactAt = (keptId: string, preserveData: Record<string, unknown> | undefined) => {
			setSystemTime(at);
			try {
				sessionManager.appendCompaction(EXTENSION_SUMMARY, "Earlier work.", keptId, 100_000, {
					preserveData,
					method: "snapcompact",
				});
			} finally {
				setSystemTime();
			}
		};
		compactAt(
			sessionManager.appendMessage({ role: "user", content: "Kept turn.", timestamp: Date.now() }),
			older.preserveData,
		);
		sessionManager.appendMessage(gptReply([{ type: "text", text: "Kept reply." }]));
		const { session } = startSession(sessionManager, gpt);
		const summary = liveSummary(session);
		const own = await textRead(session, summary, claude);
		expect(own).toContain("OLDER-SOURCE");

		compactAt(
			sessionManager.appendMessage({ role: "user", content: "Next turn.", timestamp: Date.now() }),
			newer.preserveData,
		);

		expect(await textRead(session, summary, claude)).toBe(own);
		expectText(own, [], [...NO_REASONING, "NEWER-SOURCE"]);
	});

	it("sends the archive a patch adds to the summary's compaction during a tool loop at the loop's next model call", async () => {
		const sessionManager = SessionManager.inMemory();
		const keptId = sessionManager.appendMessage({ role: "user", content: "Kept turn.", timestamp: Date.now() });
		const compactionId = sessionManager.appendCompaction("Archived onto frames.", undefined, keptId, 40_000, {
			method: "snapcompact",
		});
		sessionManager.appendMessage(gptReply([{ type: "text", text: "Kept reply." }]));
		const { session, mock } = startSession(sessionManager, deepseek);
		const sent: string[] = [];
		let patched: Promise<void> | undefined;
		mock.push(context => {
			sent.push(requestContent(context.messages).text);
			patched = sessionManager.patchEntries([
				{ entryId: compactionId, entry: { preserveData: frameArchive("LOOP-MARKER") } },
			]);
			return { content: [{ type: "toolCall" as const, name: "missing_tool", arguments: {} }] };
		});
		mock.push(context => {
			sent.push(requestContent(context.messages).text);
			return { content: ["done"] };
		});

		await session.prompt("Continue.");
		await patched;

		expect(sent).toHaveLength(2);
		expect(sent[0]).not.toContain("LOOP-MARKER");
		expect(sent[1]).toContain("LOOP-MARKER");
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

	// A large session resumes read from its newest compaction on: the entries before the cut stay unread, and a
	// path walk that reaches them throws. Side requests must decide the same way there, without reading them. Beside
	// a snapcompact archive the context also keeps the user prompts from before its kept entries, which the resume
	// record does not hold, so the first context build of that session reads the older history, as a resume's does.
	it("gives side requests to Claude no reasoning after a resume read from the newest compaction on, reading no history and deciding once", async () => {
		const tempDir = TempDir.createSync("@omp-partial-side-requests-");
		onTestFinished(() => tempDir.removeSync());
		const cwd = path.join(tempDir.absolute(), "partial-side-requests");
		const sessionDir = path.join(cwd, "sessions");
		/** Stores a session whose older turns fill most of its file, then `seed`'s compaction, and resumes it alone. */
		async function resume(seed: (manager: SessionManager) => Promise<unknown>): Promise<SessionManager> {
			const manager = SessionManager.create(cwd, sessionDir);
			const older = "o".repeat(100_000);
			for (let turn = 0; turn < 12; turn++) {
				manager.appendMessage({ role: "user", content: `older turn ${turn}: ${older}`, timestamp: Date.now() });
				manager.appendMessage(gptReply([{ type: "text", text: `older reply ${turn}` }]));
			}
			await seed(manager);
			await manager.flush();
			const sessionFile = manager.getSessionFile()!;
			await manager.close();
			const resumed = await SessionManager.open(sessionFile, sessionDir, undefined, { suppressBreadcrumb: true });
			expect(resumed.isHistoryLoaded()).toBe(false);
			return resumed;
		}

		const archived = await resume(manager => seedArchive(manager, EXTENSION_SUMMARY));
		await archived.withHistory(() => archived.buildSessionContext());
		expect(archived.isHistoryLoaded()).toBe(true);
		const { session } = startSession(archived, gpt);
		const archiveScans = vi.spyOn(snapcompact, "archiveIncludesThinking");
		const scansAtCall: number[] = [];
		const imagesAtCall: string[][] = [];
		for (let call = 0; call < 3; call++) {
			const sent = requestContent(await session.convertMessagesToLlm(session.messages, undefined, claude));
			scansAtCall.push(archiveScans.mock.calls.length);
			imagesAtCall.push(sent.images);
			expect(sent.text).toContain(EXTENSION_FACT);
			expect(sent.text).toContain("older turn 11:");
			expect(sent.text).not.toContain(REASONING);
		}
		expect(scansAtCall[0]).toBeGreaterThan(0);
		expect(scansAtCall.slice(1)).toEqual([scansAtCall[0]!, scansAtCall[0]!]);
		// The frames sent are the no-reasoning variant's.
		const compaction = archived.getLoadedBranch().findLast(entry => entry.type === "compaction");
		if (compaction?.type !== "compaction") throw new Error("Expected the resumed compaction entry");
		const variant = snapcompact.getPreservedArchive(compaction.preserveData)?.withoutThinking;
		if (!variant) throw new Error("Expected the archive's no-reasoning variant");
		expect(snapcompact.archiveSourceText(variant.archive)).not.toContain(REASONING);
		const variantFrames = variant.archive.frames.map(frame => frame.data);
		expect(variantFrames.length).toBeGreaterThan(0);
		expect(imagesAtCall).toEqual([variantFrames, variantFrames, variantFrames]);

		const plain = await resume(async manager => {
			const keptId = manager.appendMessage({ role: "user", content: "Kept turn.", timestamp: Date.now() });
			manager.appendCompaction(EXTENSION_SUMMARY, "Earlier work.", keptId, 100);
			manager.appendMessage(gptReply([{ type: "text", text: "Kept reply." }]));
		});
		const plainSession = startSession(plain, gpt).session;
		// The branch as far back as the manager holds it: the whole branch once the history is loaded. The lookup reads
		// only its compactions, and decides once while the branch stays as it is.
		const lookupVisits = countArchiveLookupVisits(plain.getLoadedBranch());
		for (let call = 0; call < 3; call++) {
			const sent = requestContent(await plainSession.convertMessagesToLlm(plainSession.messages, undefined, claude));
			expect(sent.text).toContain(EXTENSION_FACT);
		}
		expect(lookupVisits()).toBe(1);
		expect(plain.isHistoryLoaded()).toBe(false);
	});
});
