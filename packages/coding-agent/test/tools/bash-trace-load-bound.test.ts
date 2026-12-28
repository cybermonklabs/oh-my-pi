/**
 * A bash card's replay waits a bounded time for the whole history its result's artifact holds
 * (`details.traceArtifact`). A read still unanswered at the bound stops holding Play: the card says the rest of the
 * history did not load, names the artifact, and replays the preview its result keeps. A read that answers within the
 * bound plays the whole history as before. An answer after the bound is dropped: the card keeps replaying the preview
 * with its notice. Going live after a timed-out load lets the next replay read the artifact again.
 */
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "bun:test";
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
import { ToolExecutionComponent } from "@oh-my-pi/pi-tui/chat/tool-execution";
import type { DescribeContext, NativeNode } from "@oh-my-pi/pi-tui/native/node";
import { getThemeByName, setThemeInstance } from "@oh-my-pi/pi-tui/theme";
import { TempDir } from "@oh-my-pi/pi-utils";
import { isShellTrace, type ShellTrace, type ShellVizPresentation } from "@oh-my-pi/pi-wire";
import { useAgentDir } from "../helpers/settings-test-state";

const TIMEOUT_MS = 120_000;
const FILLER = "x".repeat(64);
/** 400 lines of 75 bytes: far more replay history than a result keeps, so its preview no longer holds the first ones. */
const COMMAND = `i=0; while [ $i -lt 400 ]; do printf 'line-%04d-%s\\n' "$i" '${FILLER}'; i=$((i+1)); done`;
const FIRST = "line-0000-";
const LAST = `line-0399-${FILLER}\n`;
/**
 * The cards' bound on the artifact read; the rows pass it on fake timers. It is not a multiple of the replay's 80 ms
 * tick, so the bound passes between two ticks and the card's state at the bound is read before the replay moves on.
 */
const BOUND_MS = 1_000;

const context: DescribeContext = {
	cols: 120,
	dark: true,
	reduceMotion: true,
	supports: () => true,
	feature: () => false,
};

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

function presentation(card: ToolExecutionComponent): ShellVizPresentation {
	const value = findPresentation(card.describe(context));
	if (!value) throw new Error("Expected a native shell presentation");
	return value;
}

/** The transcript card of a bash result, its artifact reads answered by `readArtifact` within {@link BOUND_MS}. */
function card(details: Details, readArtifact: (url: string) => Promise<string | null>): ToolExecutionComponent {
	const component = new ToolExecutionComponent(
		"bash",
		{ command: COMMAND },
		{ useBuiltInRenderer: true, showImages: false, readArtifact, shellHistoryLoadBoundMs: BOUND_MS },
		undefined,
		{ requestRender() {}, requestComponentRender() {}, resetDisplay() {} },
	);
	component.updateResult({ content: [{ type: "text", text: "lines" }], details }, false);
	return component;
}

/** A read that never answers. */
function unanswered(): Promise<string | null> {
	return new Promise<string | null>(() => {});
}

/**
 * Fake timers, and `performance.now()` on a clock the row moves. `wait(ms)` moves both by `ms`, running every timer due
 * on the way (the replay's ticks, the load's bound); `tick(ms)` sets `performance.now()` to `ms` and runs one replay
 * tick.
 */
function fakeClock(): { wait(ms: number): void; tick(ms: number): void } {
	vi.useFakeTimers({ now: 0 });
	let now = 0;
	vi.spyOn(performance, "now").mockImplementation(() => now);
	return {
		wait: ms => {
			now += ms;
			vi.advanceTimersByTime(ms);
		},
		tick: ms => {
			now = ms;
			vi.advanceTimersByTime(80);
		},
	};
}

/** How many of `history`'s records a replay has applied when its clock reads `ns`. */
function appliedAt(history: readonly { t_ns: number }[], ns: number): number {
	const index = history.findIndex(record => record.t_ns > ns);
	return index < 0 ? history.length : index;
}

describe("a long bash run's card whose whole history does not load within the bound", () => {
	let dir: TempDir;
	let details: Details;
	let url: string;
	let preview: NonNullable<ShellTrace["history"]>;
	let whole: ShellTrace;
	let wholeText: string;
	const cleanup = new AsyncDisposableStack();

	beforeAll(async () => {
		const theme = await getThemeByName("dark");
		if (!theme) throw new Error("Missing dark theme");
		setThemeInstance(theme);
		const previousStorage = defaultSessionStorage();
		cleanup.defer(() => setDefaultSessionStorage(previousStorage));
		dir = TempDir.createSync("@omp-trace-load-bound-");
		cleanup.defer(() => dir.removeSync());
		useAgentDir(cleanup, dir.join("agent"));
		const cwd = dir.join("work");
		await fs.mkdir(cwd, { recursive: true });
		const storage = new FileSessionStorage();
		setDefaultSessionStorage(storage);
		const manager = SessionManager.create(cwd, dir.join("sessions"), storage);
		cleanup.defer(() => manager.close());
		const result = await new BashTool(toolSession(cwd, manager)).execute(
			"call-trace",
			{ command: COMMAND },
			undefined,
			() => {},
		);
		details = (result.details ?? {}) as Details;
		if (!details.trace?.history || !details.trace.historyTruncated) throw new Error("Expected a cut preview");
		preview = details.trace.history;
		url = details.traceArtifact ?? "";
		if (!/^artifact:\/\/\d+$/.test(url)) throw new Error(`Expected an artifact reference, got ${url}`);
		wholeText = (await readArtifactText(manager, url)) ?? "";
		const parsed: unknown = JSON.parse(wholeText);
		if (!isShellTrace(parsed) || !parsed.history) throw new Error("Expected the artifact to hold a shell trace");
		// The run is sized for the native journal to keep all of it; a snapshot it cut cannot show the first line.
		if (parsed.historyTruncated) throw new Error("Expected the native journal to keep the run's whole history");
		whole = parsed;
	}, TIMEOUT_MS);

	afterEach(() => {
		vi.restoreAllMocks();
		vi.useRealTimers();
	});

	afterAll(async () => {
		await cleanup.disposeAsync();
	});

	/** The notice a card shows once its read is still unanswered at the bound. */
	function boundNotice(): string {
		return `the rest of the history (${url}) did not load within ${BOUND_MS / 1000}s`;
	}

	/** The preview's middle record: the replay clock's reading there (ns past the first record) and the cursor. */
	function previewMidpoint(): { ns: number; cursor: number } {
		const first = preview[0]?.t_ns ?? 0;
		const ns = (preview[Math.floor(preview.length / 2)]?.t_ns ?? first) + 0.5;
		const cursor = appliedAt(preview, ns);
		// A midpoint the replay could not stop short of, or that ends it, could not tell a held replay from a run one.
		if (cursor <= 0 || cursor >= preview.length)
			throw new Error(`Expected a cursor inside the preview, got ${cursor}`);
		return { ns: ns - first, cursor };
	}

	/** The whole history's first output, as the replay clock reads it, half a nanosecond past so float error cannot miss it. */
	function firstOutputNs(): number {
		const history = whole.history ?? [];
		const index = history.findIndex(
			event => event.kind === "Output" && typeof event.text === "string" && event.text.includes(FIRST),
		);
		if (index < 0) throw new Error(`Expected ${FIRST} in the whole history`);
		return (history[index]?.t_ns ?? 0) + 0.5;
	}

	it(
		"stops holding Play at the bound, names the artifact, and replays the preview when the read never answers",
		() => {
			const clock = fakeClock();
			const reads: string[] = [];
			const replay = card(details, read => {
				reads.push(read);
				return unanswered();
			});
			try {
				replay.shellVizAction("play");
				expect(reads).toEqual([url]);
				clock.wait(BOUND_MS - 1);
				const held = presentation(replay);
				expect(held.message).toContain(`Loading the rest of the replay history from ${url}`);
				expect(held.timeline.cursor).toBe(0);
				clock.wait(1);
				const timedOut = presentation(replay);
				expect(timedOut.message).toContain(boundNotice());
				expect(timedOut.message).not.toContain("Loading");
				expect(timedOut.timeline.length).toBe(preview.length);
				expect(timedOut.preferences.playing).toBe(true);
				expect(timedOut.timeline.cursor).toBe(0);
				// Play is no longer held: it runs through the preview from where it started.
				const middle = previewMidpoint();
				clock.tick(BOUND_MS + middle.ns / 1_000_000);
				const playing = presentation(replay);
				expect(playing.preferences.playing).toBe(true);
				expect(playing.timeline.cursor).toBe(middle.cursor);
				clock.wait(600_000);
				const ended = presentation(replay);
				expect(ended.preferences.playing).toBe(false);
				expect(ended.timeline.cursor).toBe(preview.length);
				expect(ended.output).toContain(LAST);
				expect(ended.output).not.toContain(FIRST);
				expect(ended.message).toContain(boundNotice());
				expect(reads).toEqual([url]);
			} finally {
				replay.dispose();
			}
		},
		TIMEOUT_MS,
	);

	it(
		"plays the whole history from the preview's position when the read answers within the bound",
		async () => {
			const clock = fakeClock();
			const gate = Promise.withResolvers<string | null>();
			const replay = card(details, () => gate.promise);
			try {
				replay.shellVizAction("play");
				clock.wait(BOUND_MS - 1);
				gate.resolve(wholeText);
				await gate.promise;
				const loaded = presentation(replay);
				expect(loaded.timeline.length).toBe(whole.history?.length ?? 0);
				expect(loaded.preferences.playing).toBe(true);
				expect(loaded.timeline.cursor).toBe(0);
				expect(loaded.message ?? "").not.toContain(url);
				// Past the bound's moment, it plays on through the whole history's first output.
				clock.tick(BOUND_MS - 1 + firstOutputNs() / 1_000_000);
				const playing = presentation(replay);
				expect(playing.output).toContain(`${FIRST}${FILLER}\n`);
				expect(playing.preferences.playing).toBe(true);
				expect(playing.timeline.cursor).toBe(appliedAt(whole.history ?? [], firstOutputNs()));
				expect(playing.message ?? "").not.toContain(url);
				clock.wait(600_000);
				const ended = presentation(replay);
				expect(ended.timeline.length).toBe(whole.history?.length ?? 0);
				expect(ended.timeline.cursor).toBe(whole.history?.length ?? 0);
				expect(ended.output).toContain(LAST);
				expect(ended.message ?? "").not.toContain(url);
			} finally {
				replay.dispose();
			}
		},
		TIMEOUT_MS,
	);

	it(
		"drops an answer that comes after the bound and keeps replaying the preview with the notice",
		async () => {
			const clock = fakeClock();
			const gate = Promise.withResolvers<string | null>();
			const reads: string[] = [];
			const replay = card(details, read => {
				reads.push(read);
				return gate.promise;
			});
			try {
				replay.shellVizAction("play");
				clock.wait(BOUND_MS);
				const middle = previewMidpoint();
				clock.tick(BOUND_MS + middle.ns / 1_000_000);
				expect(presentation(replay).timeline.cursor).toBe(middle.cursor);
				gate.resolve(wholeText);
				await gate.promise;
				const late = presentation(replay);
				expect(late.timeline.length).toBe(preview.length);
				expect(late.timeline.cursor).toBe(middle.cursor);
				expect(late.preferences.playing).toBe(true);
				expect(late.message).toContain(boundNotice());
				clock.wait(600_000);
				const ended = presentation(replay);
				expect(ended.preferences.playing).toBe(false);
				expect(ended.timeline.length).toBe(preview.length);
				expect(ended.timeline.cursor).toBe(preview.length);
				expect(ended.output).toContain(LAST);
				expect(ended.output).not.toContain(FIRST);
				expect(ended.message).toContain(boundNotice());
				// Played again, the card does not read the artifact again or wait on it.
				replay.shellVizAction("play");
				expect(reads).toEqual([url]);
				expect(presentation(replay).message).toContain(boundNotice());
			} finally {
				replay.dispose();
			}
		},
		TIMEOUT_MS,
	);

	it(
		"reads the artifact again on the next replay after going live past the bound",
		async () => {
			const clock = fakeClock();
			const gate = Promise.withResolvers<string | null>();
			const answers = [unanswered(), gate.promise];
			const reads: string[] = [];
			const replay = card(details, read => {
				reads.push(read);
				return answers[reads.length - 1] ?? unanswered();
			});
			try {
				replay.shellVizAction("play");
				clock.wait(BOUND_MS);
				expect(presentation(replay).message).toContain(boundNotice());
				replay.shellVizAction("live");
				expect(presentation(replay).message ?? "").not.toContain(url);
				replay.shellVizAction("play");
				expect(reads).toEqual([url, url]);
				expect(presentation(replay).message).toContain(`Loading the rest of the replay history from ${url}`);
				gate.resolve(wholeText);
				await gate.promise;
				const loaded = presentation(replay);
				expect(loaded.timeline.length).toBe(whole.history?.length ?? 0);
				expect(loaded.preferences.playing).toBe(true);
				expect(loaded.message ?? "").not.toContain(url);
			} finally {
				replay.dispose();
			}
		},
		TIMEOUT_MS,
	);
});
