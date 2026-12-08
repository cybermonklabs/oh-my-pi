/**
 * Regression: the fullscreen transcript viewer must align header, body, and footer on one gutter.
 * Transcript components carry their own 1-column pad, so the viewer must not add a second one
 * (the reported "title shift"). Also covers scrolling, local tailing, and remote polling.
 */
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, type Mock, vi } from "bun:test";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { resetSettingsForTest, Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { agentTranscriptSource } from "@oh-my-pi/pi-coding-agent/modes/agent-hub-runtime";
import type {
	AgentHubRemote,
	AgentHubRemoteTranscript,
} from "@oh-my-pi/pi-coding-agent/modes/view-model/overlays/agent-hub";
import { AgentRegistry } from "@oh-my-pi/pi-coding-agent/registry/agent-registry";
import { CURRENT_SESSION_VERSION } from "@oh-my-pi/pi-coding-agent/session/session-entries";
import { TerminalImages } from "@oh-my-pi/pi-tui/driver/images/store";
import { driverImages } from "@oh-my-pi/pi-tui/term/backend";
import { paintNode, staticEnvironment } from "@oh-my-pi/pi-tui/term/paint";
import { currentTheme } from "@oh-my-pi/pi-tui/theme/runtime";
import { removeSyncWithRetries } from "@oh-my-pi/pi-utils";
import { AgentTranscriptViewer } from "../src/ui/overlays/panels/agent-transcript-viewer";
import { AgentTranscriptViewerModel } from "../src/ui/overlays/panels/agent-transcript-viewer-model";
import { type LayerTerminal, mountLayer } from "./helpers/layer-terminal";
import { KITTY } from "./ui/transcript/figures/harness";

const TS = new Date().toISOString();
const HEADER = `${JSON.stringify({ type: "session", version: CURRENT_SESSION_VERSION, id: "adv", timestamp: TS, cwd: "/tmp" })}\n`;
const OVERSIZED = "transcript entry exceeds transcript fetch cap (4194304 bytes)";

function entry(id: string, message: Record<string, unknown>): string {
	return `${JSON.stringify({ type: "message", id, parentId: null, timestamp: TS, message })}\n`;
}

function userLine(id: string, content: string): string {
	return entry(id, { role: "user", synthetic: true, attribution: "agent", content: `### ${content}`, timestamp: 0 });
}

/** "qq" has no catalog pricing, so token usage cannot be costed. */
function assistantLine(id: string, text: string, usage?: { input: number; output: number }): string {
	return entry(id, {
		role: "assistant",
		content: [{ type: "text", text }],
		model: "qq",
		provider: "qq",
		usage,
		stopReason: "stop",
		timestamp: 0,
	});
}

/** Header, a PROMPTMARKER user row, then 40 assistant rows: taller than the 24-row viewport. */
const LONG = `${HEADER}${userLine("u0", "PROMPTMARKER")}${Array.from({ length: 40 }, (_, i) =>
	assistantLine(`a${i}`, `Reviewing step ${i}.`),
).join("")}`;

function buildImageJsonl(): string {
	const call = entry("image-call", {
		role: "assistant",
		content: [{ type: "toolCall", id: "image-tool", name: "image_tool", arguments: {} }],
		model: "qq",
		provider: "qq",
		stopReason: "toolUse",
		timestamp: 0,
	});
	const result = entry("image-result", {
		role: "toolResult",
		toolCallId: "image-tool",
		toolName: "image_tool",
		content: [
			{
				type: "image",
				data: "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAAAAAA6fptVAAAACklEQVR4nGNgAAAAAgABSK+kcQAAAABJRU5ErkJggg==",
				mimeType: "image/png",
			},
		],
		isError: false,
		timestamp: 0,
	});
	return HEADER + call + result;
}

const cleanups: (() => void)[] = [];
let reads: Mock<typeof agentTranscriptSource.readFrom>;

/** Await source reads and the model continuations they schedule, including a rebuild after a sentinel mismatch. */
async function settleReads(): Promise<void> {
	for (let index = 0; index < reads.mock.results.length; index++) {
		await Promise.resolve(reads.mock.results[index]!.value).catch(() => {});
	}
	await Promise.resolve();
	await Promise.resolve();
}

function localFile(content: string): string {
	const dir = fs.mkdtempSync(path.join(os.tmpdir(), "adv-view-"));
	cleanups.push(() => removeSyncWithRetries(dir));
	const file = path.join(dir, "__advisor.jsonl");
	fs.writeFileSync(file, content);
	return file;
}

function remoteOf(readTranscript: (fromByte: number) => Promise<AgentHubRemoteTranscript>): AgentHubRemote {
	return {
		chat: () => {},
		kill: () => {},
		revive: () => {},
		readTranscript: (_id, fromByte) => readTranscript(fromByte),
	};
}

function openViewer(source: string | AgentHubRemote): LayerTerminal {
	const agents = new AgentRegistry();
	agents.register({
		id: "Main/advisor",
		displayName: "advisor",
		kind: "advisor",
		parentId: "Main",
		session: null,
		sessionFile: typeof source === "string" ? source : undefined,
		status: "parked",
	});
	const model = new AgentTranscriptViewerModel({
		transcript: agentTranscriptSource,
		agentId: "Main/advisor",
		registry: agents,
		remote: typeof source === "string" ? undefined : source,
		terminalRows: () => 24,
		expandKeys: ["ctrl+o"],
		hubKeys: ["ctrl+s"],
		onClose: () => {},
		onHubClose: () => {},
	});
	const viewer = mountLayer(() => AgentTranscriptViewer({ model }), { columns: 80, rows: 24, focusKind: "editor" });
	cleanups.push(() => {
		viewer.dispose();
		model.dispose();
	});
	return viewer;
}

function lines(viewer: LayerTerminal): string[] {
	return viewer.render(80).map(line => Bun.stripANSI(line));
}

function text(viewer: LayerTerminal): string {
	return lines(viewer).join("\n");
}

/** Populates the scroll view, then jumps to the top. */
function scrollTop(viewer: LayerTerminal): void {
	viewer.render(80);
	viewer.handleInput("g");
}

async function settleRemoteRefresh(): Promise<void> {
	await Promise.resolve();
	await Promise.resolve();
}

describe("AgentTranscriptViewer", () => {
	beforeAll(async () => {
		resetSettingsForTest();
		await Settings.init({ inMemory: true });
	});
	afterAll(() => resetSettingsForTest());
	beforeEach(() => {
		vi.useFakeTimers();
		reads = vi.spyOn(agentTranscriptSource, "readFrom");
	});

	afterEach(() => {
		// A leaked transcript-source spy would feed the next test's reads stale stubs.
		vi.restoreAllMocks();
		for (const cleanup of cleanups.splice(0).reverse()) cleanup();
		vi.useRealTimers();
	});

	it("aligns the title and body content on the same gutter", async () => {
		const viewer = openViewer(localFile(LONG));
		await settleReads();
		scrollTop(viewer);
		const rendered = lines(viewer);
		const title = rendered.find(l => l.includes("Agent Hub"));
		const body = rendered.find(l => l.includes("PROMPTMARKER"));
		expect(title && body).toBeTruthy();
		// The body must not sit one column right of the title.
		expect(body!.length - body!.trimStart().length).toBe(title!.length - title!.trimStart().length);
	});

	it.each([
		["without usage", undefined],
		["with tokens but no cost", { input: 1, output: 2 }],
	])("shows a synthetic assistant reply %s", async (_label, usage) => {
		const viewer = openViewer(localFile(HEADER + assistantLine("a0", "SYNTHETICREPLY", usage)));
		await settleReads();
		scrollTop(viewer);
		expect(text(viewer)).toContain("SYNTHETICREPLY");
	});

	it("collapses synthetic advisor inputs on cold open and expands their body on ctrl+o", async () => {
		// A body far larger than the viewport must not be laid out until ctrl+o.
		const body = Array.from({ length: 500 }, (_, i) => `- SYNTHBODYMARKER line ${i}`).join("\n");
		const viewer = openViewer(
			localFile(`${HEADER}${userLine("u0", `Session update\n\n${body}`)}${assistantLine("a0", "Advice.")}`),
		);
		await settleReads();
		scrollTop(viewer);
		const collapsed = lines(viewer);
		expect(collapsed.join("\n")).not.toContain("SYNTHBODYMARKER");
		expect(collapsed.some(l => /Session update .* line/.test(l))).toBe(true);

		viewer.handleInput("\x0f");
		scrollTop(viewer);
		expect(text(viewer)).toContain("SYNTHBODYMARKER");
	});

	it("renders tool-result images through the shared Kitty placeholder budget", async () => {
		const file = localFile(buildImageJsonl());
		const viewer = openViewer(file);
		await settleReads();
		expect(reads.mock.calls.some(([target]) => target === file)).toBe(true);
		const capabilities = () => KITTY;
		const images = new TerminalImages({ capabilities, placeholders: () => true, budget: 8 });
		const env = staticEnvironment(currentTheme(), { images: driverImages(images, capabilities) });
		const node = viewer.term.surface.layer()[0]!;
		const rendered = paintNode(env, node, 80, 24).rows.join("\n");
		images.settle();
		// The shared store now queues virtual placements beside transmits, rather than in the painted rows.
		const sequences = images.takeSequences();
		expect(sequences).toContain("a=p,U=1");
		expect(rendered).toContain("\u{10eeee}");
		expect(sequences).toContain("a=t");
	});

	it("scrolls the visible window with g", async () => {
		const viewer = openViewer(localFile(LONG));
		await settleReads();
		const atBottom = text(viewer);
		viewer.handleInput("g");
		const atTop = text(viewer);
		expect(atTop).toContain("PROMPTMARKER");
		expect(atBottom).not.toContain("PROMPTMARKER");
	});

	it("clears stale content when the transcript file is deleted while open", async () => {
		const file = localFile(LONG);
		const viewer = openViewer(file);
		await settleReads();
		scrollTop(viewer);
		expect(text(viewer)).toContain("PROMPTMARKER");
		removeSyncWithRetries(file);
		vi.advanceTimersByTime(250);
		expect(text(viewer)).not.toContain("PROMPTMARKER");
	});

	it("tails appended local transcript bytes without rereading the whole file", async () => {
		const file = localFile(`${LONG}${userLine("tail-before", "BEFORETAIL")}`);
		const viewer = openViewer(file);
		await settleReads();
		reads.mockClear();
		viewer.render(80);
		fs.appendFileSync(file, userLine("tail-after", "TAILMARKER"));
		vi.advanceTimersByTime(250);
		await settleReads();
		expect(text(viewer)).toContain("TAILMARKER");
		expect(reads.mock.calls.some(([, offset]) => offset > 0)).toBe(true);
		expect(reads.mock.calls.every(([, offset, maxBytes]) => offset > 0 || maxBytes !== undefined)).toBe(true);
	});

	it("anchors the tail cursor to bytes actually read so a stat/read growth race never duplicates rows", async () => {
		const file = localFile(`${HEADER}${userLine("base", "BASEMARK")}`);
		// A stale stat plus a read that appends in between: the tail cursor must record
		// `data.byteLength`, not the pre-race `stat.size`, so the next poll doesn't replay it.
		const baselineStat = agentTranscriptSource.stat(file);
		const realStat = agentTranscriptSource.stat;
		const realReadFrom = reads.getMockImplementation()!;
		let raceArmed = true;
		const statSpy = vi
			.spyOn(agentTranscriptSource, "stat")
			.mockImplementation(p => (raceArmed && p === file ? baselineStat : realStat(p)));
		reads.mockImplementation((p, offset, maxBytes) => {
			if (raceArmed && p === file) {
				fs.appendFileSync(file, userLine("race", "RACEMARK"));
				raceArmed = false;
			}
			return realReadFrom(p, offset, maxBytes);
		});

		const viewer = openViewer(file);
		await settleReads();
		viewer.render(80);
		statSpy.mockRestore();
		fs.appendFileSync(file, userLine("tail", "TAILMARK"));
		vi.advanceTimersByTime(250);
		await settleReads();
		const body = text(viewer);
		expect(body).toContain("BASEMARK");
		expect(body).toContain("TAILMARK");
		expect(body.match(/RACEMARK/g)?.length ?? 0).toBe(1);
	});

	it("reloads a rewrite that keeps the file size and mtime within a few idle polls", async () => {
		const file = localFile(`${LONG}${userLine("same", "OLDMARKER")}`);
		const original = fs.statSync(file);
		const viewer = openViewer(file);
		await settleReads();
		reads.mockClear();
		expect(text(viewer)).toContain("OLDMARKER");
		fs.writeFileSync(file, `${LONG}${userLine("same", "NEWMARKER")}`);
		fs.utimesSync(file, original.atime, original.mtime);
		vi.advanceTimersByTime(250 * 5);
		await settleReads();
		expect(reads.mock.calls.filter(([, offset, maxBytes]) => offset === 0 && maxBytes === undefined)).toHaveLength(1);
		expect(text(viewer)).toContain("NEWMARKER");
		expect(text(viewer)).not.toContain("OLDMARKER");
	});

	it("preserves a partial trailing line through the full rebuild so the completion lands on the next poll", async () => {
		const file = localFile(`${HEADER}${userLine("a0", "FIRSTMARK")}${userLine("a1", "PARTIALMARK").trimEnd()}`);
		const viewer = openViewer(file);
		await settleReads();
		expect(text(viewer)).toContain("FIRSTMARK");
		expect(text(viewer)).not.toContain("PARTIALMARK");
		// The completing newline must surface the buffered entry, not drop it as a fragment.
		fs.appendFileSync(file, "\n");
		vi.advanceTimersByTime(250);
		await settleReads();
		expect(text(viewer)).toContain("PARTIALMARK");
	});

	it("keeps the transcript and retries when a read fails after the stat", async () => {
		const file = localFile(LONG);
		const realStat = agentTranscriptSource.stat(file);
		const viewer = openViewer(file);
		await settleReads();
		vi.spyOn(agentTranscriptSource, "stat").mockReturnValue({
			size: realStat.size + 200,
			mtimeMs: realStat.mtimeMs + 10,
		});
		reads.mockRejectedValue(Object.assign(new Error("transcript vanished"), { code: "ENOENT" }));
		reads.mockClear();
		vi.advanceTimersByTime(250);
		await settleReads();
		expect(text(viewer)).toContain("Reviewing step 39.");
		const firstPoll = reads.mock.calls.length;
		expect(firstPoll).toBeGreaterThan(0);
		vi.advanceTimersByTime(250);
		await settleReads();
		expect(reads.mock.calls.length).toBeGreaterThan(firstPoll);
	});

	it("clears the remote loading placeholder after a header-only first fetch", async () => {
		const viewer = openViewer(remoteOf(async () => ({ text: HEADER, newSize: Buffer.byteLength(HEADER) })));
		await settleRemoteRefresh();
		expect(text(viewer)).toContain("No messages yet.");
	});

	it("stops polling after the host reports an oversized remote JSONL entry on the first fetch", async () => {
		const calls: number[] = [];
		const viewer = openViewer(
			remoteOf(async fromByte => {
				calls.push(fromByte);
				return { text: "", newSize: fromByte, error: OVERSIZED };
			}),
		);
		await settleRemoteRefresh();
		vi.advanceTimersByTime(650);
		await settleRemoteRefresh();
		expect(calls.filter(offset => offset === 0).length).toBe(1);
		expect(text(viewer)).toContain("entry exceeds transcript fetch cap");
	});

	it("surfaces an oversized remote transcript error after existing rows", async () => {
		const before = `${HEADER}${userLine("a0", "BEFORE_OVERSIZED")}`;
		const beforeSize = Buffer.byteLength(before);
		const calls: number[] = [];
		const viewer = openViewer(
			remoteOf(async fromByte => {
				calls.push(fromByte);
				return fromByte === 0
					? { text: before, newSize: beforeSize }
					: { text: "", newSize: fromByte, error: OVERSIZED };
			}),
		);
		await settleRemoteRefresh();
		vi.advanceTimersByTime(250);
		await settleRemoteRefresh();
		vi.advanceTimersByTime(400);
		const body = text(viewer);
		expect(body).toContain("BEFORE_OVERSIZED");
		expect(body).toContain(OVERSIZED);
		expect(calls.filter(offset => offset === beforeSize).length).toBe(1);
	});

	it("drops stale rendered rows when the host transcript rotates", async () => {
		const before = `${HEADER}${userLine("a0", "BEFORE_ROTATE")}`;
		const after = `${HEADER}${userLine("a1", "AFTER_ROTATE")}`;
		const responses: AgentHubRemoteTranscript[] = [
			{ text: before, newSize: Buffer.byteLength(before) },
			// Rotated: newSize is smaller than the byte cursor we sent.
			{ text: "", newSize: 0 },
		];
		const viewer = openViewer(
			remoteOf(async fromByte => {
				const next = responses.shift();
				if (next) return next;
				expect(fromByte).toBe(0);
				return { text: after, newSize: Buffer.byteLength(after) };
			}),
		);
		await settleRemoteRefresh();
		vi.advanceTimersByTime(250);
		await settleRemoteRefresh();
		expect(text(viewer)).toContain("AFTER_ROTATE");
		expect(text(viewer)).not.toContain("BEFORE_ROTATE");
	});
});
