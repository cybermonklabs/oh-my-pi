/**
 * The native shell's trace journal keeps a run's newest 20,000 events. A longer run rolls it: the journal drops the
 * oldest events, so the whole trace a bash result saves (`details.traceArtifact`) holds only the rest, and a replay of
 * it starts after them. The trace counts the events the journal dropped, per limit (`historyDropped`), and a replay
 * names that count and the limit at its head: on the card after a restart, in its inspector, and over the run's own
 * journal. The count is checked against the loop's own events at sizes the journal keeps whole. A run the journal keeps
 * whole names nothing.
 */
import { afterAll, beforeAll, describe, expect, it } from "bun:test";
import * as fs from "node:fs/promises";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import {
	defaultSessionStorage,
	FileSessionStorage,
	type SessionStorage,
	setDefaultSessionStorage,
} from "@oh-my-pi/pi-coding-agent/session/session-storage";
import { readArtifactText } from "@oh-my-pi/pi-coding-agent/spotlight/sink";
import type { ToolSession } from "@oh-my-pi/pi-coding-agent/tools";
import { BashTool } from "@oh-my-pi/pi-coding-agent/tools/bash";
import { RunTrace } from "@oh-my-pi/pi-natives";
import type { Component } from "@oh-my-pi/pi-tui";
import { ToolExecutionComponent, type ToolExecutionUi } from "@oh-my-pi/pi-tui/chat/tool-execution";
import type { DescribeContext, NativeNode } from "@oh-my-pi/pi-tui/native/node";
import { getThemeByName, setThemeInstance, type Theme } from "@oh-my-pi/pi-tui/theme";
import {
	defaultShellVizPreferences,
	readShellPresentation,
	shellVisualization,
} from "@oh-my-pi/pi-tui/tools/shell-viz";
import { renderShellVisualization } from "@oh-my-pi/pi-tui/tools/shell-viz-render";
import { TempDir } from "@oh-my-pi/pi-utils";
import { isShellTrace, type ShellTrace, type ShellVizPresentation } from "@oh-my-pi/pi-wire";
import { useAgentDir } from "../helpers/settings-test-state";

const TIMEOUT_MS = 120_000;
/** The native journal's limit on the events it keeps (`HISTORY_EVENTS`). */
const JOURNAL_EVENTS = 20_000;
const FILLER = "x".repeat(240);
/** A loop printing `lines` lines of 251 bytes, about a dozen journal events each. */
const command = (lines: number) =>
	`i=0; while [ $i -lt ${lines} ]; do printf 'line-%04d-%s\\n' "$i" '${FILLER}'; i=$((i+1)); done`;
/** 2,500 lines: about 30,000 events, so the journal rolls, and 627,500 bytes, well inside its 2 MiB of output. */
const LONG = 2_500;
/** Sizes the journal keeps whole, to measure the loop's events per line. */
const SHORT = [10, 20, 30] as const;
const NOTICE = "Replay starts after";

const context: DescribeContext = {
	cols: 120,
	dark: true,
	reduceMotion: true,
	supports: () => true,
	feature: () => false,
};

let theme: Theme;

beforeAll(async () => {
	const dark = await getThemeByName("dark");
	if (!dark) throw new Error("Missing dark theme");
	theme = dark;
	setThemeInstance(dark);
});

function toolSession(cwd: string, manager: SessionManager): ToolSession {
	return {
		cwd,
		hasUI: false,
		skills: [],
		getSessionFile: () => manager.getSessionFile() ?? null,
		settings: Settings.isolated({
			"async.enabled": false,
			"bash.autoBackground.enabled": false,
			"bashInterceptor.enabled": false,
		}),
		getClientBridge: () => undefined,
		allocateOutputArtifact: (toolType: string) => manager.allocateArtifactPath(toolType),
	} as unknown as ToolSession;
}

type Details = { trace?: ShellTrace; traceArtifact?: string };

const USAGE = {
	input: 1,
	output: 1,
	cacheRead: 0,
	cacheWrite: 0,
	totalTokens: 2,
	cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
};

/** Run `lines` lines through the bash tool; `onTrace` sees each live trace snapshot its updates carry. */
async function run(
	cwd: string,
	manager: SessionManager,
	lines: number,
	onTrace: (trace: ShellTrace) => void = () => {},
): Promise<Details> {
	const result = await new BashTool(toolSession(cwd, manager)).execute(
		`call-${lines}`,
		{ command: command(lines) },
		undefined,
		update => {
			const trace = (update.details as Details | undefined)?.trace;
			if (trace) onTrace(trace);
		},
	);
	return (result.details ?? {}) as Details;
}

/** The long run's live native trace: the run's own journal, which the updates' snapshots are bound to. */
interface LiveRun {
	source: RunTrace;
	snapshot: ShellTrace;
}

/**
 * Run the long loop in a session on `storage`, store the turn so the session reads as idle, and close it. `live` is
 * the run's own journal, as its last update bound it.
 */
async function writeSession(
	storage: SessionStorage,
	cwd: string,
	sessionDir: string,
): Promise<{ file: string; details: Details; live: LiveRun | undefined }> {
	const manager = SessionManager.create(cwd, sessionDir, storage);
	let live: LiveRun | undefined;
	const details = await run(cwd, manager, LONG, snapshot => {
		const source = shellVisualization(snapshot);
		if (source instanceof RunTrace) live = { source, snapshot };
	});
	const reply = { api: "anthropic-messages", provider: "anthropic", model: "test-model", usage: USAGE } as const;
	manager.appendMessage({ role: "user", content: "print the lines", timestamp: Date.now() });
	manager.appendMessage({
		role: "assistant",
		content: [{ type: "toolCall", id: `call-${LONG}`, name: "bash", arguments: { command: command(LONG) } }],
		...reply,
		stopReason: "toolUse",
		timestamp: Date.now(),
	});
	manager.appendMessage({
		role: "toolResult",
		toolCallId: `call-${LONG}`,
		toolName: "bash",
		content: [{ type: "text", text: "lines" }],
		details,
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
	await manager.flush();
	const file = manager.getSessionFile();
	await manager.close();
	if (!file) throw new Error("the session has no session file");
	return { file, details, live };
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

/** The run's whole trace: the artifact a cut result names, else the result's own trace. */
async function wholeTrace(manager: SessionManager, details: Details): Promise<ShellTrace> {
	if (!details.traceArtifact) {
		if (!details.trace) throw new Error("Expected the result's trace");
		return details.trace;
	}
	const text = await readArtifactText(manager, details.traceArtifact);
	if (text === null) throw new Error(`Expected ${details.traceArtifact} to be readable`);
	const whole: unknown = JSON.parse(text);
	if (!isShellTrace(whole)) throw new Error(`Expected ${details.traceArtifact} to hold a shell trace`);
	return whole;
}

function findPresentation(node: NativeNode): ShellVizPresentation | undefined {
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

/** What the card's command pane and inspector draw: the presentation its shell node carries. */
function presentation(card: ToolExecutionComponent): ShellVizPresentation {
	const value = findPresentation(card.describe(context));
	if (!value) throw new Error("Expected a native shell presentation");
	return value;
}

/** The first line the card's command pane draws for `shown` (`visualCommandLines` in the bash renderer). */
function firstPaneLine(shown: ShellVizPresentation): string {
	return Bun.stripANSI(renderShellVisualization(shown, theme, 240, false)[0] ?? "");
}

/** A transcript card, the latest artifact read it asked for, and the inspector it opened. */
interface ShownCard {
	card: ToolExecutionComponent;
	read(): Promise<unknown>;
	inspector(): Component;
}

/**
 * The transcript card of `details`, its artifact reads answered by `readArtifact`; `read` awaits the latest read and
 * `inspector` is the overlay `openShellVisualizer` showed.
 */
function card(details: Details, lines: number, readArtifact: (url: string) => Promise<string | null>): ShownCard {
	let pending: Promise<string | null> | undefined;
	let inspector: Component | undefined;
	const ui: ToolExecutionUi = {
		requestRender() {},
		requestComponentRender() {},
		resetDisplay() {},
		setFocus() {},
		showOverlay(component) {
			inspector = component;
			return { hide() {}, setHidden() {}, isHidden: () => false };
		},
	};
	const component = new ToolExecutionComponent(
		"bash",
		{ command: command(lines) },
		{
			useBuiltInRenderer: true,
			showImages: false,
			readArtifact: url => {
				pending = readArtifact(url);
				return pending;
			},
		},
		undefined,
		ui,
	);
	component.updateResult({ content: [{ type: "text", text: "lines" }], details }, false);
	return {
		card: component,
		read: async () => await pending,
		inspector: () => {
			if (!inspector) throw new Error("Expected the inspector to be open");
			return inspector;
		},
	};
}

/** The replay `card` shows from its start (`reset`), once the whole history it asked for has loaded. */
async function replayStart(shown: ShownCard): Promise<ShellVizPresentation> {
	shown.card.shellVizAction("reset");
	await shown.read();
	return presentation(shown.card);
}

describe("a bash run that rolls the native trace journal", () => {
	let dir: TempDir;
	let cwd: string;
	let writer: SessionManager;
	let long: Details;
	let longWhole: ShellTrace;
	let live: LiveRun | undefined;
	let reopened: SessionManager;
	const short = new Map<number, { details: Details; whole: ShellTrace }>();
	/** The events the long run emitted, from the loop's events per line at sizes the journal keeps whole. */
	let emitted: number;
	let perLine: number;
	let base: number;
	const cleanup = new AsyncDisposableStack();

	/** The notice for `dropped` events the journal's event limit dropped. */
	const notice = (dropped: number) =>
		`${NOTICE} ${dropped.toLocaleString("en-US")} events the trace journal dropped at its limit of ${JOURNAL_EVENTS.toLocaleString("en-US")} events`;

	beforeAll(async () => {
		const previousStorage = defaultSessionStorage();
		cleanup.defer(() => setDefaultSessionStorage(previousStorage));
		dir = TempDir.createSync("@omp-trace-journal-limit-");
		cleanup.defer(() => dir.removeSync());
		useAgentDir(cleanup, dir.join("agent"));
		cwd = dir.join("work");
		await fs.mkdir(cwd, { recursive: true });
		const storage = new FileSessionStorage();
		setDefaultSessionStorage(storage);
		const written = await writeSession(storage, cwd, dir.join("sessions"));
		long = written.details;
		live = written.live;
		// The restart: a later process opens the stored session and reads the artifact through it.
		reopened = await SessionManager.open(written.file, dir.join("sessions"), new FileSessionStorage());
		cleanup.defer(() => reopened.close());
		longWhole = await wholeTrace(reopened, long);

		writer = SessionManager.create(cwd, dir.join("short-sessions"), storage);
		cleanup.defer(() => writer.close());
		for (const lines of SHORT) {
			const details = await run(cwd, writer, lines);
			short.set(lines, { details, whole: await wholeTrace(writer, details) });
		}
		const events = (lines: number) => short.get(lines)?.whole.history?.length ?? 0;
		perLine = (events(SHORT[1]) - events(SHORT[0])) / (SHORT[1] - SHORT[0]);
		base = events(SHORT[0]) - SHORT[0] * perLine;
		emitted = base + LONG * perLine;
	}, TIMEOUT_MS);

	afterAll(async () => {
		await cleanup.disposeAsync();
	});

	it(
		"counts in its trace the events the journal dropped",
		() => {
			// The measurement holds: each short run is whole, and the loop's events grow by the same count per line.
			for (const { whole } of short.values()) {
				expect(whole.historyTruncated).toBeUndefined();
				expect(whole.historyDropped).toBeUndefined();
			}
			expect(Number.isInteger(perLine) && perLine > 0).toBe(true);
			expect(short.get(SHORT[2])?.whole.history?.length).toBe(base + SHORT[2] * perLine);
			expect(emitted).toBeGreaterThan(JOURNAL_EVENTS);

			// The journal kept its newest 20,000 events, and the replay of them starts past the first line.
			expect(longWhole.historyTruncated).toBe(true);
			expect(longWhole.history?.length).toBe(JOURNAL_EVENTS);
			const first = longWhole.history?.find(event => event.kind === "Output");
			expect(typeof first?.text === "string" && first.text.startsWith("line-0000-")).toBe(false);

			expect(longWhole.historyDropped).toEqual([
				{ limit: "events", max: JOURNAL_EVENTS, events: emitted - JOURNAL_EVENTS },
			]);
			// The result's preview keeps the same count: it is the journal's, not the preview's own cut.
			expect(long.trace?.historyDropped).toEqual(longWhole.historyDropped);
		},
		TIMEOUT_MS,
	);

	it(
		"names the dropped count and the journal's limit at the head of the card's replay after a restart",
		async () => {
			const stored = storedDetails(reopened);
			expect(stored.traceArtifact).toBe(long.traceArtifact);
			const shown = card(stored, LONG, url => readArtifactText(reopened, url));
			try {
				const start = await replayStart(shown);
				expect(start.timeline.length).toBe(JOURNAL_EVENTS);
				expect(start.timeline.cursor).toBe(0);
				expect(start.message).toBe(notice(emitted - JOURNAL_EVENTS));
				expect(firstPaneLine(start)).toBe(notice(emitted - JOURNAL_EVENTS));
				// Every frame of the replay keeps it, through the end.
				for (const cursor of [1, JOURNAL_EVENTS]) {
					shown.card.shellVizAction(`seek:${cursor}`);
					const frame = presentation(shown.card);
					expect(frame.preferences.cursor).toBe(cursor);
					expect(firstPaneLine(frame)).toBe(notice(emitted - JOURNAL_EVENTS));
				}
			} finally {
				shown.card.dispose();
			}
		},
		TIMEOUT_MS,
	);

	it(
		"names them at the head of a replay over the run's own journal, and only in a replay",
		() => {
			if (!live) throw new Error("Expected an update bound to the run's own journal");
			const start = readShellPresentation(
				live.source,
				{ ...defaultShellVizPreferences(), cursor: 0 },
				live.snapshot,
			);
			expect(start.timeline.length).toBe(JOURNAL_EVENTS);
			expect(start.message).toBe(notice(emitted - JOURNAL_EVENTS));
			expect(firstPaneLine(start)).toBe(notice(emitted - JOURNAL_EVENTS));
			// The run's end, with no replay position, is not a replay: no notice.
			const end = readShellPresentation(live.source, defaultShellVizPreferences(), live.snapshot);
			expect(end.message ?? "").not.toContain(NOTICE);
		},
		TIMEOUT_MS,
	);

	it(
		"names them in the inspector's replay",
		async () => {
			const shown = card(long, LONG, url => readArtifactText(reopened, url));
			try {
				shown.card.openShellVisualizer();
				await shown.read();
				shown.inspector().handleInput?.("r");
				const rendered = shown.inspector().render(240);
				const lines = rendered.map(line => Bun.stripANSI(line));
				// The inspector's body follows its header, which ends with the playback keys.
				const header = lines.findIndex(line => line.startsWith("Space "));
				expect(header).toBeGreaterThanOrEqual(0);
				expect(lines[header + 1]).toBe(notice(emitted - JOURNAL_EVENTS));
			} finally {
				shown.card.dispose();
			}
		},
		TIMEOUT_MS,
	);

	it(
		"names nothing at the head of a replay of a run the journal keeps whole",
		async () => {
			const lines = SHORT[2];
			const entry = short.get(lines);
			if (!entry) throw new Error("Expected the short run");
			const shown = card(entry.details, lines, url => readArtifactText(writer, url));
			try {
				const start = await replayStart(shown);
				expect(start.timeline.length).toBe(entry.whole.history?.length ?? -1);
				expect(start.message ?? "").not.toContain(NOTICE);
				expect(firstPaneLine(start)).not.toContain(NOTICE);
			} finally {
				shown.card.dispose();
			}
		},
		TIMEOUT_MS,
	);

	it(
		"takes a stored trace's dropped count only as a count",
		() => {
			expect(isShellTrace(longWhole)).toBe(true);
			const drop = longWhole.historyDropped?.[0];
			if (!drop) throw new Error("Expected the journal's drop record");
			for (const bad of [
				{ ...drop, events: -1 },
				{ ...drop, events: 1.5 },
				{ ...drop, events: "many" },
				{ ...drop, limit: "lines" },
				{ limit: drop.limit, events: drop.events },
			]) {
				expect(isShellTrace({ ...longWhole, historyDropped: [bad] })).toBe(false);
			}
			expect(isShellTrace({ ...longWhole, historyDropped: drop })).toBe(false);
		},
		TIMEOUT_MS,
	);
});
