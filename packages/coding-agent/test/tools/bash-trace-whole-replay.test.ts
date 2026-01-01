/**
 * A long bash run's card replays the run's whole history from its first event. The trace journal appends every event
 * it evicts to the run's trace artifact, and the card opens that artifact through its seek index
 * (`details.traceArtifact`, `details.traceIndex`): the native source reads events and output from disk a page at a
 * time, so the card's JS heap never holds the history. Where no artifact store exists, the replay's message names every
 * event the replayed trace leaves out before its first one. A trace written before the journal counted what it left out
 * warns at the replay's head, on the card and on the inspector's first screen.
 * A trace artifact full at its size limit keeps the run's first events and the journal's tail: the replay's message
 * names the events it dropped between them as a skip, while a preview counts them before its first event.
 */
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "bun:test";
import { heapStats } from "bun:jsc";
import * as fs from "node:fs/promises";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import {
	defaultSessionStorage,
	FileSessionStorage,
	setDefaultSessionStorage,
} from "@oh-my-pi/pi-coding-agent/session/session-storage";
import { readArtifactText } from "@oh-my-pi/pi-coding-agent/spotlight/sink";
import type { ToolSession } from "@oh-my-pi/pi-coding-agent/tools";
import { BashTool } from "@oh-my-pi/pi-coding-agent/tools/bash";
import type { Component } from "@oh-my-pi/pi-tui";
import { ToolExecutionComponent, type ToolExecutionUi } from "@oh-my-pi/pi-tui/chat/tool-execution";
import type { DescribeContext, NativeNode } from "@oh-my-pi/pi-tui/native/node";
import { getThemeByName, setThemeInstance, type Theme } from "@oh-my-pi/pi-tui/theme";
import { renderShellVisualization } from "@oh-my-pi/pi-tui/tools/shell-viz-render";
import { TempDir } from "@oh-my-pi/pi-utils";
// A namespace import: a build without `shellTraceReplayNotice` still loads this file, and its rows fail on their own.
import * as wire from "@oh-my-pi/pi-wire";
import { useAgentDir } from "../helpers/settings-test-state";

const TIMEOUT_MS = 180_000;
const FILLER = "x".repeat(64);
const LINES = 2_500;
/**
 * 2,500 lines of 75 bytes, about a dozen journal events each: more events than the native journal keeps (20,000), so
 * it evicts the first ones, and far more history than a result keeps.
 */
const COMMAND = `i=0; while [ $i -lt ${LINES} ]; do printf 'line-%04d-%s\\n' "$i" '${FILLER}'; i=$((i+1)); done`;
const FIRST = "line-0000-";
const LAST = `line-${String(LINES - 1).padStart(4, "0")}-${FILLER}\n`;
const ARTIFACT = /^artifact:\/\/\d+$/;
/** `tools.artifactMaxBytes` (MB) of the capped run: 256 KiB of event JSON, a part of the events the journal evicts. */
const CAPPED_MB = 0.25;

const context: DescribeContext = {
	cols: 120,
	dark: true,
	reduceMotion: true,
	supports: () => true,
	feature: () => false,
};

type Details = { trace?: wire.ShellTrace; traceArtifact?: string; traceIndex?: string };

function toolSession(cwd: string, manager: SessionManager, overrides: Record<string, unknown> = {}): ToolSession {
	return {
		cwd,
		hasUI: false,
		skills: [],
		getSessionFile: () => manager.getSessionFile() ?? null,
		settings: Settings.isolated({
			"async.enabled": false,
			"bash.autoBackground.enabled": false,
			"bashInterceptor.enabled": false,
			...overrides,
		}),
		getClientBridge: () => undefined,
		allocateOutputArtifact: (toolType: string) => manager.allocateArtifactPath(toolType),
	} as unknown as ToolSession;
}

/** The files of `manager`'s session artifacts, by their `artifact://` URLs, as the interactive mode looks them up. */
function artifactPaths(manager: SessionManager): (url: string) => Promise<string | null> {
	return url => manager.getArtifactPath(url.replace(/^artifact:\/\//, ""));
}

const USAGE = {
	input: 1,
	output: 1,
	cacheRead: 0,
	cacheWrite: 0,
	totalTokens: 2,
	cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
};

/**
 * Run the long command in `manager`'s session, its settings changed by `overrides`, and store the turn (call, result
 * and closing reply).
 */
async function runAndStore(
	cwd: string,
	manager: SessionManager,
	overrides: Record<string, unknown> = {},
): Promise<Details> {
	const result = await new BashTool(toolSession(cwd, manager, overrides)).execute(
		"call-trace",
		{ command: COMMAND },
		undefined,
		() => {},
	);
	const reply = { api: "anthropic-messages", provider: "anthropic", model: "test-model", usage: USAGE } as const;
	manager.appendMessage({ role: "user", content: "print the lines", timestamp: Date.now() });
	manager.appendMessage({
		role: "assistant",
		content: [{ type: "toolCall", id: "call-trace", name: "bash", arguments: { command: COMMAND } }],
		...reply,
		stopReason: "toolUse",
		timestamp: Date.now(),
	});
	manager.appendMessage({
		role: "toolResult",
		toolCallId: "call-trace",
		toolName: "bash",
		content: result.content,
		details: result.details,
		isError: false,
		timestamp: Date.now(),
	});
	manager.appendMessage({
		role: "assistant",
		content: [{ type: "text", text: "Printed the lines." }],
		...reply,
		stopReason: "stop",
		timestamp: Date.now(),
	});
	return (result.details ?? {}) as Details;
}

/** The stored bash result's details, read back by a session manager that opened the session anew. */
function storedDetails(manager: SessionManager): Details {
	for (const entry of manager.getEntries()) {
		if (entry.type !== "message") continue;
		const message = entry.message as { role?: string; toolName?: string; details?: unknown };
		if (message.role === "toolResult" && message.toolName === "bash") return message.details as Details;
	}
	throw new Error("the reopened session holds no bash result");
}

/**
 * Run the long command in a new session under `sessions` and store the turn; then the restart: a later omp process
 * opens the session anew.
 */
async function runAndReopen(
	cwd: string,
	sessions: string,
	storage: FileSessionStorage,
	overrides: Record<string, unknown> = {},
): Promise<SessionManager> {
	const writer = SessionManager.create(cwd, sessions, storage);
	await runAndStore(cwd, writer, overrides);
	await writer.flush();
	const file = writer.getSessionFile();
	await writer.close();
	if (!file) throw new Error("the session has no session file");
	return SessionManager.open(file, sessions, new FileSessionStorage());
}

/** The cursor past the output of the run's first line in `history`; 0 when it holds none. */
function cursorPastFirstLine(history: readonly wire.ShellTraceHistoryEvent[]): number {
	return (
		history.findIndex(
			event => event.kind === "Output" && typeof event.text === "string" && event.text.includes(FIRST),
		) + 1
	);
}

function findPresentation(node: NativeNode): wire.ShellVizPresentation | undefined {
	if (node.k === "shell") return node.p?.presentation;
	for (const child of node.c ?? []) {
		const described = "k" in child ? child : child.describe?.(context);
		if (described) {
			const found = findPresentation(described);
			if (found) return found;
		}
	}
	return undefined;
}

function presentation(card: ToolExecutionComponent): wire.ShellVizPresentation {
	const value = findPresentation(card.describe(context));
	if (!value) throw new Error("Expected a native shell presentation");
	return value;
}

/** The transcript card of a bash result, its artifact path lookups answered by `artifactPath`. */
function card(
	details: Details,
	artifactPath: (url: string) => Promise<string | null>,
	ui: ToolExecutionUi = { requestRender() {}, requestComponentRender() {}, resetDisplay() {} },
): ToolExecutionComponent {
	const component = new ToolExecutionComponent(
		"bash",
		{ command: COMMAND },
		{ useBuiltInRenderer: true, showImages: false, artifactPath },
		undefined,
		ui,
	);
	component.updateResult({ content: [{ type: "text", text: "lines" }], details }, false);
	return component;
}

/**
 * Wait until a card has taken the answers of every lookup in `pending`: its reactions run a few promise jobs after the
 * last answer.
 */
async function settle(pending: readonly Promise<unknown>[]): Promise<void> {
	await Promise.allSettled(pending);
	for (let i = 0; i < 10; i++) await Promise.resolve();
}

/** Fake timers, and `performance.now()` on a clock `wait(ms)` moves, running every timer due on the way. */
function fakeClock(): { wait(ms: number): void } {
	vi.useFakeTimers({ now: 0 });
	let now = 0;
	vi.spyOn(performance, "now").mockImplementation(() => now);
	return {
		wait: ms => {
			now += ms;
			vi.advanceTimersByTime(ms);
		},
	};
}

/** Live JS heap objects after a full collection. */
function liveObjects(): number {
	Bun.gc(true);
	return heapStats().objectCount;
}

/** How many history events `value` holds, when it is a trace. */
function historyLength(value: unknown): number {
	if (typeof value !== "object" || value === null || !("history" in value)) return 0;
	return Array.isArray(value.history) ? value.history.length : 0;
}

/** `trace` as a result written before the journal counted what it left out: no counts, only `historyTruncated`. */
function legacy(trace: wire.ShellTrace): wire.ShellTrace {
	const copy: unknown = JSON.parse(
		JSON.stringify(trace, (key, value) =>
			key === "historyDropped" || key === "historyCut" || key === "historySpilled" ? undefined : value,
		),
	);
	if (!wire.isShellTrace(copy)) throw new Error("Expected the stripped copy to stay a shell trace");
	return { ...copy, historyTruncated: true };
}

describe("a long bash run's card replaying its whole history", () => {
	let dir: TempDir;
	let theme: Theme;
	let reopened: SessionManager;
	/** The reopened session's stored result. */
	let stored: Details;
	/** The result of the same run in a session that stores no artifacts. */
	let noStore: Details;
	/** The stored trace artifact's text, and what it holds: its events and the cursor past the first line's output. */
	let wholeText: string;
	let wholeLength: number;
	let firstOutputCursor: number;
	/** The run in a session whose trace artifact takes at most {@link CAPPED_MB} MB, reopened, and its result. */
	let cappedReopened: SessionManager;
	let capped: Details;
	/** The capped artifact's trailer (its trace without `history`), its events, and the cursor past line-0000. */
	let cappedHeader: wire.ShellTrace | undefined;
	let cappedLength = 0;
	let cappedFirstOutputCursor = 0;
	const cleanup = new AsyncDisposableStack();

	beforeAll(async () => {
		const found = await getThemeByName("dark");
		if (!found) throw new Error("Missing dark theme");
		theme = found;
		setThemeInstance(found);
		const previousStorage = defaultSessionStorage();
		cleanup.defer(() => setDefaultSessionStorage(previousStorage));
		dir = TempDir.createSync("@omp-trace-whole-replay-");
		cleanup.defer(() => dir.removeSync());
		useAgentDir(cleanup, dir.join("agent"));
		const cwd = dir.join("work");
		await fs.mkdir(cwd, { recursive: true });
		const storage = new FileSessionStorage();
		setDefaultSessionStorage(storage);
		reopened = await runAndReopen(cwd, dir.join("sessions"), storage);
		cleanup.defer(() => reopened.close());
		stored = storedDetails(reopened);
		wholeText = (await readArtifactText(reopened, stored.traceArtifact ?? "")) ?? "";
		const whole: unknown = wholeText ? JSON.parse(wholeText) : undefined;
		const history = wire.isShellTrace(whole) ? (whole.history ?? []) : [];
		wholeLength = history.length;
		firstOutputCursor = cursorPastFirstLine(history);
		// `--no-session`: an in-memory session allocates no artifact files.
		const memory = SessionManager.inMemory(cwd);
		cleanup.defer(() => memory.close());
		noStore = await runAndStore(cwd, memory);
		// The artifact takes the journal's first evictions, drops the later ones at its limit, and its seal writes the
		// journal's tail after them.
		cappedReopened = await runAndReopen(cwd, dir.join("capped-sessions"), storage, {
			"tools.artifactMaxBytes": CAPPED_MB,
		});
		cleanup.defer(() => cappedReopened.close());
		capped = storedDetails(cappedReopened);
		const cappedText = (await readArtifactText(cappedReopened, capped.traceArtifact ?? "")) ?? "";
		const cappedWhole: unknown = cappedText ? JSON.parse(cappedText) : undefined;
		if (wire.isShellTrace(cappedWhole)) {
			const { history: cappedHistory = [], ...header } = cappedWhole;
			cappedHeader = header;
			cappedLength = cappedHistory.length;
			cappedFirstOutputCursor = cursorPastFirstLine(cappedHistory);
		}
	}, TIMEOUT_MS);

	afterEach(() => {
		vi.restoreAllMocks();
		vi.useRealTimers();
	});

	afterAll(async () => {
		await cleanup.disposeAsync();
	});

	it(
		"replays a reopened session's 2,500-line run from line-0000 without holding its history in the card",
		async () => {
			expect(stored.traceArtifact).toMatch(ARTIFACT);
			expect(stored.traceIndex).toMatch(ARTIFACT);
			// The artifact holds the run from its first event, past what the journal and the preview keep.
			expect(wholeLength).toBeGreaterThan(20_000);
			expect(firstOutputCursor).toBeGreaterThan(0);
			expect(wholeLength).toBeGreaterThan(stored.trace?.history?.length ?? 0);
			const clock = fakeClock();
			const pending: Promise<string | null>[] = [];
			const lookup = artifactPaths(reopened);
			const replay = card(stored, url => {
				const path = lookup(url);
				pending.push(path);
				return path;
			});
			const parse = vi.spyOn(JSON, "parse");
			try {
				const before = liveObjects();
				replay.shellVizAction("reset");
				await settle(pending);
				expect(pending).toHaveLength(2);
				expect(presentation(replay).timeline.length).toBe(wholeLength);
				replay.shellVizAction(`seek:${firstOutputCursor}`);
				const first = presentation(replay);
				expect(first.timeline.cursor).toBe(firstOutputCursor);
				expect(first.output).toContain(`${FIRST}${FILLER}\n`);
				replay.shellVizAction("play");
				clock.wait(3_600_000);
				// An hour of play with no paint between: each paint draws one budget of replay work (round 10), so the
				// card is painted, as a host does when it asks, until the replay stands at the end.
				let ended = presentation(replay);
				let paints = 1;
				for (; ended.timeline.cursor !== wholeLength && paints < 100; paints++) {
					expect(ended.message ?? "").toContain("Moving the replay");
					clock.wait(1);
					ended = presentation(replay);
				}
				console.log(JSON.stringify({ wholeLength, paints }));
				expect(ended.preferences.playing).toBe(false);
				expect(ended.timeline.length).toBe(wholeLength);
				expect(ended.timeline.cursor).toBe(wholeLength);
				expect(ended.output).toContain(LAST);
				// The card parsed no whole trace, and its heap grew by far less than one object per event.
				const parsedWhole = parse.mock.results.some(
					result => result.type === "return" && historyLength(result.value) >= wholeLength,
				);
				expect(parsedWhole).toBe(false);
				// The spy's own record of each parse's result is not the card's: drop it before counting.
				parse.mockClear();
				parse.mockRestore();
				const held = liveObjects() - before;
				// The control: a JS copy of the whole history, held as the card would hold it, shows in the count.
				const copy: unknown = JSON.parse(wholeText);
				const withCopy = liveObjects() - before;
				expect(historyLength(copy)).toBe(wholeLength);
				expect(withCopy - held).toBeGreaterThanOrEqual(wholeLength);
				expect(held).toBeLessThan(wholeLength / 2);
			} finally {
				replay.dispose();
			}
		},
		TIMEOUT_MS,
	);

	it(
		"names every event the replayed preview leaves out first in its message when the session stores no artifacts",
		() => {
			expect(typeof wire.shellTraceReplayNotice).toBe("function");
			const trace = noStore.trace;
			if (!trace) throw new Error("Expected the result's trace");
			expect(noStore.traceArtifact).toBeUndefined();
			// The journal dropped the first events for good, and the preview left out more after them.
			expect(trace.historyDropped?.length ?? 0).toBeGreaterThan(0);
			expect(trace.historyCut).toMatch(/^[1-9][0-9]*$/);
			const notice = wire.shellTraceReplayNotice(trace);
			expect(notice).toMatch(/^Replay starts after /);
			const lookups: string[] = [];
			const replay = card(noStore, async url => {
				lookups.push(url);
				return null;
			});
			try {
				replay.shellVizAction("reset");
				const message = presentation(replay).message ?? "";
				expect(message.split(" · ")[0]).toBe(notice ?? "");
				expect(lookups).toEqual([]);
			} finally {
				replay.dispose();
			}
		},
		TIMEOUT_MS,
	);

	it(
		"warns first, on the card and on the inspector's first screen, when a stored trace starts mid-run with no counts",
		() => {
			expect(typeof wire.shellTraceReplayNotice).toBe("function");
			if (!stored.trace) throw new Error("Expected the stored trace");
			// A result written before the seek index and the counts: the trace artifact alone, and `historyTruncated`.
			const old: Details = { trace: legacy(stored.trace), traceArtifact: stored.traceArtifact };
			const notice = old.trace ? wire.shellTraceReplayNotice(old.trace) : undefined;
			expect(notice).toMatch(/^Replay starts mid-trace/);
			let inspector: Component | undefined;
			const replay = card(old, artifactPaths(reopened), {
				terminal: { rows: 8 },
				requestRender() {},
				requestComponentRender() {},
				resetDisplay() {},
				setFocus() {},
				showOverlay(component) {
					inspector = component;
					return { hide() {}, setHidden() {}, isHidden: () => false };
				},
			});
			try {
				replay.shellVizAction("reset");
				const pane = renderShellVisualization(presentation(replay), theme, 240, false).map(line =>
					Bun.stripANSI(line),
				);
				expect(pane[0]?.startsWith(notice ?? "-")).toBe(true);
				replay.openShellVisualizer();
				if (!inspector) throw new Error("Expected the inspector to be open");
				inspector.handleInput?.("r");
				const screen = inspector.render(240).map(line => Bun.stripANSI(line));
				expect(screen.length).toBeLessThanOrEqual(8);
				// The inspector's body follows its header, which ends with the playback keys.
				const header = screen.findIndex(line => line.startsWith("Space "));
				expect(header).toBeGreaterThanOrEqual(0);
				expect(screen[header + 1]?.startsWith(notice ?? "-")).toBe(true);
			} finally {
				replay.dispose();
			}
		},
		TIMEOUT_MS,
	);

	it(
		"names the events a capped trace artifact dropped as a skip, and replays it from line-0000 to the last line",
		async () => {
			expect(capped.traceArtifact).toMatch(ARTIFACT);
			expect(capped.traceIndex).toMatch(ARTIFACT);
			if (!cappedHeader) throw new Error("Expected the capped run's trace artifact");
			// The artifact dropped events at its limit, between the run's first line and the journal's tail.
			const skipped = cappedHeader.historyDropped?.find(drop => drop.limit === "artifactBytes");
			expect(String(skipped?.max)).toBe("262144");
			expect(String(skipped?.events)).toMatch(/^[1-9][0-9]*$/);
			expect(cappedFirstOutputCursor).toBeGreaterThan(0);
			const count = BigInt(skipped?.events ?? 0).toLocaleString("en-US");
			const notice = `Replay skips ${count} events the trace artifact dropped at its limit of 256 KiB`;
			expect(wire.shellTraceReplayNotice(cappedHeader, { fromStart: true })).toBe(notice);
			// The control: read as a trace that starts late, the same header counts the drops before its first event.
			expect(wire.shellTraceReplayNotice(cappedHeader)).toMatch(/^Replay starts after /);
			const pending: Promise<string | null>[] = [];
			const lookup = artifactPaths(cappedReopened);
			const replay = card(capped, url => {
				const path = lookup(url);
				pending.push(path);
				return path;
			});
			try {
				replay.shellVizAction("reset");
				await settle(pending);
				expect(pending).toHaveLength(2);
				const start = presentation(replay);
				expect(start.timeline.length).toBe(cappedLength);
				expect((start.message ?? "").split(" · ")[0]).toBe(notice);
				replay.shellVizAction(`seek:${cappedFirstOutputCursor}`);
				expect(presentation(replay).output).toContain(`${FIRST}${FILLER}\n`);
				replay.shellVizAction(`seek:${cappedLength}`);
				expect(presentation(replay).output).toContain(LAST);
			} finally {
				replay.dispose();
			}
		},
		TIMEOUT_MS,
	);

	it(
		"counts a capped artifact's drops before the preview's first event while the artifact is missing",
		async () => {
			const trace = capped.trace;
			if (!trace) throw new Error("Expected the capped result's trace");
			// The preview starts late: the events the artifact dropped came before its first one.
			expect(trace.historyDropped?.some(drop => drop.limit === "artifactBytes")).toBe(true);
			const notice = wire.shellTraceReplayNotice(trace);
			expect(notice).toMatch(/^Replay starts after /);
			// The control: a sealed artifact's header words the same drops otherwise.
			expect(wire.shellTraceReplayNotice(trace, { fromStart: true })).not.toBe(notice);
			const pending: Promise<string | null>[] = [];
			const replay = card(capped, () => {
				const path = Promise.resolve(null);
				pending.push(path);
				return path;
			});
			try {
				replay.shellVizAction("reset");
				await settle(pending);
				const message = presentation(replay).message ?? "";
				expect(message.split(" · ")[0]).toBe(notice ?? "");
				expect(message).toContain("is missing");
			} finally {
				replay.dispose();
			}
		},
		TIMEOUT_MS,
	);
});
