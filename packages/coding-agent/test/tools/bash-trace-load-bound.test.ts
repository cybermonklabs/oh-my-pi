/**
 * A bash card's replay waits a bounded time for the paths of the whole history its result's artifact holds
 * (`details.traceArtifact`, through its seek index `details.traceIndex`). Lookups still unanswered at the bound stop
 * holding Play: the card says the rest of the history did not load, names the artifact, and replays the preview its
 * result keeps. Lookups that answer within the bound play the whole history as before. An answer after the bound is
 * dropped: the card keeps replaying the preview with its notice. Going live after a timed-out load, or closing the
 * inspector with no replay position, lets the next replay look the artifact up again. A disposed card lets go of its
 * pending lookups: it is collectible while they are unanswered, and an answer after dispose opens nothing.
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
import type { Component } from "@oh-my-pi/pi-tui";
import { ToolExecutionComponent, type ToolExecutionUi } from "@oh-my-pi/pi-tui/chat/tool-execution";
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
 * The cards' bound on the artifact path lookups; the rows pass it on fake timers. It is not a multiple of the replay's 80 ms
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

type Details = { trace?: ShellTrace; traceArtifact?: string; traceIndex?: string };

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

/**
 * The transcript card of a bash result, its artifact path lookups answered by `artifactPath` within {@link BOUND_MS}
 * (`bound: null` keeps the card's own default).
 */
function card(
	details: Details,
	artifactPath: (url: string) => Promise<string | null>,
	ui: ToolExecutionUi = { requestRender() {}, requestComponentRender() {}, resetDisplay() {} },
	bound: number | null = BOUND_MS,
): ToolExecutionComponent {
	const component = new ToolExecutionComponent(
		"bash",
		{ command: COMMAND },
		{
			useBuiltInRenderer: true,
			showImages: false,
			artifactPath,
			...(bound === null ? {} : { shellHistoryLoadBoundMs: bound }),
		},
		undefined,
		ui,
	);
	component.updateResult({ content: [{ type: "text", text: "lines" }], details }, false);
	return component;
}

/** A lookup that never answers. */
function unanswered(): Promise<string | null> {
	return new Promise<string | null>(() => {});
}

/**
 * Wait until a card has taken the answers of every lookup in `pending`: its reactions run a few promise jobs after the
 * last answer.
 */
async function settle(pending: readonly Promise<unknown>[]): Promise<void> {
	await Promise.allSettled(pending);
	for (let i = 0; i < 10; i++) await Promise.resolve();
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
	/** The files of the result's trace artifact and seek index, by their `artifact://` URLs. */
	const files = new Map<string, string>();
	const cleanup = new AsyncDisposableStack();

	/** Lookups that answer the artifact's files once `gate` resolves. */
	function gated(gate: Promise<unknown>): (url: string) => Promise<string | null> {
		return url => gate.then(() => files.get(url) ?? null);
	}

	/** The result's two artifact URLs, in the order the card looks them up. */
	function urls(): string[] {
		return [url, details.traceIndex ?? ""];
	}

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
		for (const ref of [url, details.traceIndex ?? ""]) {
			const file = await manager.getArtifactPath(ref.replace(/^artifact:\/\//, ""));
			if (!file) throw new Error(`Expected ${ref} on disk`);
			files.set(ref, file);
		}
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

	/** The notice a card shows once its lookups are still unanswered at the bound. */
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
		"stops holding Play at the bound, names the artifact, and replays the preview when the lookups never answer",
		() => {
			const clock = fakeClock();
			const reads: string[] = [];
			const replay = card(details, read => {
				reads.push(read);
				return unanswered();
			});
			try {
				replay.shellVizAction("play");
				expect(reads).toEqual(urls());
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
				expect(reads).toEqual(urls());
			} finally {
				replay.dispose();
			}
		},
		TIMEOUT_MS,
	);

	it(
		"plays the whole history from the preview's position when the lookups answer within the bound",
		async () => {
			const clock = fakeClock();
			const gate = Promise.withResolvers<void>();
			const replay = card(details, gated(gate.promise));
			try {
				replay.shellVizAction("play");
				clock.wait(BOUND_MS - 1);
				gate.resolve();
				await settle([gate.promise]);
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
			const gate = Promise.withResolvers<void>();
			const reads: string[] = [];
			const lookup = gated(gate.promise);
			const replay = card(details, read => {
				reads.push(read);
				return lookup(read);
			});
			try {
				replay.shellVizAction("play");
				clock.wait(BOUND_MS);
				const middle = previewMidpoint();
				clock.tick(BOUND_MS + middle.ns / 1_000_000);
				expect(presentation(replay).timeline.cursor).toBe(middle.cursor);
				gate.resolve();
				await settle([gate.promise]);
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
				// Played again, the card does not look the artifact up again or wait on it.
				replay.shellVizAction("play");
				expect(reads).toEqual(urls());
				expect(presentation(replay).message).toContain(boundNotice());
			} finally {
				replay.dispose();
			}
		},
		TIMEOUT_MS,
	);

	it(
		"looks the artifact up again on the next replay after going live past the bound",
		async () => {
			const clock = fakeClock();
			const gate = Promise.withResolvers<void>();
			const lookup = gated(gate.promise);
			const reads: string[] = [];
			const replay = card(details, read => {
				reads.push(read);
				// The first Play's two lookups never answer; the second Play's answer once the gate opens.
				return reads.length <= 2 ? unanswered() : lookup(read);
			});
			try {
				replay.shellVizAction("play");
				clock.wait(BOUND_MS);
				expect(presentation(replay).message).toContain(boundNotice());
				replay.shellVizAction("live");
				expect(presentation(replay).message ?? "").not.toContain(url);
				replay.shellVizAction("play");
				expect(reads).toEqual([...urls(), ...urls()]);
				expect(presentation(replay).message).toContain(`Loading the rest of the replay history from ${url}`);
				gate.resolve();
				await settle([gate.promise]);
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

	it(
		"shares one load between two Plays and gives up at its default bound of 10 seconds",
		() => {
			const clock = fakeClock();
			const reads: string[] = [];
			const replay = card(
				details,
				read => {
					reads.push(read);
					return unanswered();
				},
				undefined,
				null,
			);
			try {
				replay.shellVizAction("play");
				clock.wait(250);
				replay.shellVizAction("play");
				expect(reads).toEqual(urls());
				clock.wait(9_749);
				const held = presentation(replay);
				expect(held.timeline.cursor).toBe(0);
				expect(held.message).toContain(`Loading the rest of the replay history from ${url}`);
				clock.wait(1);
				const timedOut = presentation(replay);
				expect(timedOut.message).toContain(`the rest of the history (${url}) did not load within 10s`);
				expect(timedOut.timeline.length).toBe(preview.length);
				replay.shellVizAction("play");
				expect(reads).toEqual(urls());
			} finally {
				replay.dispose();
			}
		},
		TIMEOUT_MS,
	);

	it(
		"looks the artifact up again on the next Play after the inspector closes past the bound with no replay position",
		async () => {
			const clock = fakeClock();
			const gate = Promise.withResolvers<void>();
			const lookup = gated(gate.promise);
			const reads: string[] = [];
			let inspector: Component | undefined;
			const replay = card(
				details,
				read => {
					reads.push(read);
					// The inspector's two lookups never answer; the next Play's answer once the gate opens.
					return reads.length <= 2 ? unanswered() : lookup(read);
				},
				{
					requestRender() {},
					requestComponentRender() {},
					resetDisplay() {},
					setFocus() {},
					showOverlay(component) {
						inspector = component;
						return { hide() {}, setHidden() {}, isHidden: () => false };
					},
				},
			);
			try {
				replay.openShellVisualizer();
				expect(reads).toEqual(urls());
				clock.wait(BOUND_MS);
				expect(presentation(replay).message).toContain(boundNotice());
				if (!inspector) throw new Error("Expected the inspector to be open");
				inspector.handleInput?.("q");
				expect(presentation(replay).message ?? "").not.toContain(url);
				replay.shellVizAction("play");
				expect(reads).toEqual([...urls(), ...urls()]);
				expect(presentation(replay).message).toContain(`Loading the rest of the replay history from ${url}`);
				gate.resolve();
				await settle([gate.promise]);
				const loaded = presentation(replay);
				expect(loaded.timeline.length).toBe(whole.history?.length ?? 0);
				expect(loaded.message ?? "").not.toContain(url);
			} finally {
				replay.dispose();
			}
		},
		TIMEOUT_MS,
	);

	it(
		"lets a disposed card go while its lookups are unanswered, and opens nothing when they answer after dispose",
		async () => {
			const clock = fakeClock();
			const keptGate = Promise.withResolvers<void>();
			const disposedGate = Promise.withResolvers<void>();
			const reads = { kept: 0, disposed: 0 };
			/**
			 * Two cards whose replays wait on their gates past most of the bound, the second one disposed; the row holds
			 * them only through the returned weak references.
			 */
			function waiting(): { kept: WeakRef<ToolExecutionComponent>; disposed: WeakRef<ToolExecutionComponent> } {
				const keptLookup = gated(keptGate.promise);
				const disposedLookup = gated(disposedGate.promise);
				const replays = {
					kept: card(details, read => {
						reads.kept++;
						return keptLookup(read);
					}),
					disposed: card(details, read => {
						reads.disposed++;
						return disposedLookup(read);
					}),
				};
				replays.kept.shellVizAction("play");
				replays.disposed.shellVizAction("play");
				clock.wait(BOUND_MS - 1);
				for (const replay of [replays.kept, replays.disposed])
					expect(presentation(replay).message).toContain(`Loading the rest of the replay history from ${url}`);
				replays.disposed.dispose();
				return { kept: new WeakRef(replays.kept), disposed: new WeakRef(replays.disposed) };
			}
			const { kept, disposed } = waiting();
			expect(reads).toEqual({ kept: 2, disposed: 2 });
			vi.useRealTimers();
			/**
			 * Collect until `ref` is gone, at most 30 full collections, each from a new event-loop turn. The collector
			 * scans the stack conservatively, so a stale stack slot can keep a dead card one collection longer; a card
			 * something really holds survives every one.
			 */
			const collect = async (ref: WeakRef<ToolExecutionComponent>) => {
				for (let round = 0; round < 30; round++) {
					await new Promise<void>(resolve => setImmediate(resolve));
					Bun.gc(true);
					await new Promise<void>(resolve => setImmediate(resolve));
					if (ref.deref() === undefined) return;
				}
			};
			try {
				await collect(disposed);
				// The control: a card whose lookups are pending and that nobody disposed stays reachable through them.
				expect(kept.deref()).toBeDefined();
				expect(disposed.deref()).toBeUndefined();
				// An answer after dispose: no trace JSON (the artifact's header names the command) is parsed for it.
				const parse = vi.spyOn(JSON, "parse");
				const parsedTrace = () =>
					parse.mock.calls.some(([text]) => typeof text === "string" && text.includes(JSON.stringify(COMMAND)));
				disposedGate.resolve();
				await settle([disposedGate.promise]);
				expect(parsedTrace()).toBe(false);
				// The control: the card that was not disposed opens its history when its answer comes, and parses its header.
				keptGate.resolve();
				await settle([keptGate.promise]);
				expect(parsedTrace()).toBe(true);
				const shown = kept.deref();
				if (!shown) throw new Error("Expected the card that was not disposed to stay reachable");
				expect(presentation(shown).timeline.length).toBe(whole.history?.length ?? 0);
				expect(reads).toEqual({ kept: 2, disposed: 2 });
			} finally {
				kept.deref()?.dispose();
			}
		},
		TIMEOUT_MS,
	);
});
