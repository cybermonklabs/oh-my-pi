/**
 * What a long bash run's card says at the head of its replay, and how it opens the run's whole history.
 *
 * - A sealed trace artifact holds the run from its first event: a run past the lineage tables (more processes than the
 *   trace keeps parents for) loses no event, so its replay names nothing at its head and is not trimmed.
 * - Once the run ended (a final result, or a card sealed with none), the events its live journal saved to the trace
 *   artifact do not replay from the card's copy of the trace: the notice says so instead of promising them later.
 * - A count that reaches 2^64 - 1 (where the producers saturate) reads "more than 18,446,744,073,709,551,615".
 * - A trace artifact that could not be saved is named after the replay notice.
 * - An artifact with no seek index (a result saved before seek indexes) or a damaged one has its index rebuilt off the
 *   render path, and the card replays the whole history; one that cannot be read keeps the preview with a notice that
 *   names the damage. A seek never throws.
 * - The replay clock starts at 0 for every artifact, capped too.
 * - A capped artifact that fit no head starts the replay after the events it dropped; one that kept a head skips them,
 *   and at 80 columns that count comes before the generic trimmed-history warning.
 */
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "bun:test";
import * as fs from "node:fs/promises";
import * as path from "node:path";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { boundSettledTrace } from "@oh-my-pi/pi-coding-agent/exec/bash-executor";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import {
	defaultSessionStorage,
	FileSessionStorage,
	setDefaultSessionStorage,
} from "@oh-my-pi/pi-coding-agent/session/session-storage";
import { readArtifactText } from "@oh-my-pi/pi-coding-agent/spotlight/sink";
import type { ToolSession } from "@oh-my-pi/pi-coding-agent/tools";
import { BashTool } from "@oh-my-pi/pi-coding-agent/tools/bash";
import { ToolExecutionComponent, type ToolExecutionUi } from "@oh-my-pi/pi-tui/chat/tool-execution";
import type { DescribeContext, NativeNode } from "@oh-my-pi/pi-tui/native/node";
import { getThemeByName, setThemeInstance, type Theme } from "@oh-my-pi/pi-tui/theme";
import { renderShellVisualization } from "@oh-my-pi/pi-tui/tools/shell-viz-render";
import { TempDir } from "@oh-my-pi/pi-utils";
// A namespace import: a build without a wire export still loads this file, and its rows fail on their own.
import * as wire from "@oh-my-pi/pi-wire";
import { useAgentDir } from "../helpers/settings-test-state";

const TIMEOUT_MS = 240_000;
const FILLER = "x".repeat(64);
const LINES = 2_500;
/**
 * 2,500 lines of 75 bytes, about a dozen journal events each: more events than the native journal keeps (20,000), so
 * it saves the first ones to the run's trace artifact, and far more history than a result keeps.
 */
const COMMAND = `i=0; while [ $i -lt ${LINES} ]; do printf 'line-%04d-%s\\n' "$i" '${FILLER}'; i=$((i+1)); done`;
const LAST = `line-${String(LINES - 1).padStart(4, "0")}-${FILLER}\n`;
/**
 * 2,400 iterations of a 10-stage pipeline of builtins: about 24,000 child processes, more than the lineage tables
 * keep.
 */
const LINEAGE_COMMAND = `i=0; while [ $i -lt 2400 ]; do : | : | : | : | : | : | : | : | : | :; printf 'p-%05d\\n' "$i"; i=$((i+1)); done`;
const LINEAGE_LIMIT = 20_000;
const ARTIFACT = /^artifact:\/\/\d+$/;
/** `tools.artifactMaxBytes` (MB) of a capped run that keeps a head: 256 KiB. */
const CAPPED_MB = 0.25;
/** `tools.artifactMaxBytes` (MB) of a cap too small for the run's start: 1 byte. */
const ONE_BYTE_MB = 1 / 1048576;
const MID_TRACE = /^Replay starts mid-trace/;
const LATER = "they replay once the run ends";
const CANNOT = "which this result cannot replay";
const DAMAGED = "The trace artifact is damaged: ";
const UNSAVED = "The run's trace artifact could not be saved: ";
const LOADING = "Loading the rest of the replay history";
const MAX = "18446744073709551615";

const context: DescribeContext = {
	cols: 80,
	dark: true,
	reduceMotion: true,
	supports: () => true,
	feature: () => false,
};

type Details = { trace?: wire.ShellTrace; traceArtifact?: string; traceIndex?: string; traceArtifactError?: string };
type Frame = { content: { type: "text"; text: string }[]; details?: Details };
type WholeTrace = wire.ShellTrace & { history: wire.ShellTraceHistoryEvent[] };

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

/** `lookup`, each answer it gives also pushed to `pending`. */
function tracked(
	lookup: (url: string) => Promise<string | null>,
	pending: Promise<string | null>[],
): (url: string) => Promise<string | null> {
	return url => {
		const answer = lookup(url);
		pending.push(answer);
		return answer;
	};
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
 * Run `command` in a new session under `sessions`, its settings changed by `overrides`, store the turn (call, result
 * and closing reply), and open the session anew, as a later omp process does. `onUpdate` sees each progress frame.
 */
async function runAndReopen(
	cwd: string,
	sessions: string,
	overrides: Record<string, unknown> = {},
	command = COMMAND,
	onUpdate: (update: unknown) => void = () => {},
): Promise<SessionManager> {
	const writer = SessionManager.create(cwd, sessions, new FileSessionStorage());
	const result = await new BashTool(toolSession(cwd, writer, overrides)).execute(
		"call-trace",
		{ command },
		undefined,
		onUpdate,
	);
	const reply = { api: "anthropic-messages", provider: "anthropic", model: "test-model", usage: USAGE } as const;
	writer.appendMessage({ role: "user", content: "print the lines", timestamp: Date.now() });
	writer.appendMessage({
		role: "assistant",
		content: [{ type: "toolCall", id: "call-trace", name: "bash", arguments: { command } }],
		...reply,
		stopReason: "toolUse",
		timestamp: Date.now(),
	});
	writer.appendMessage({
		role: "toolResult",
		toolCallId: "call-trace",
		toolName: "bash",
		content: result.content,
		details: result.details,
		isError: false,
		timestamp: Date.now(),
	});
	writer.appendMessage({
		role: "assistant",
		content: [{ type: "text", text: "Printed the lines." }],
		...reply,
		stopReason: "stop",
		timestamp: Date.now(),
	});
	await writer.flush();
	const file = writer.getSessionFile();
	await writer.close();
	if (!file) throw new Error("the session has no session file");
	return SessionManager.open(file, sessions, new FileSessionStorage());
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

/** The trace a trace artifact's text holds, with its whole history. */
function wholeTrace(text: string | null | undefined): WholeTrace {
	const parsed: unknown = text ? JSON.parse(text) : undefined;
	if (!wire.isShellTrace(parsed) || !parsed.history) throw new Error("Expected a whole trace in the artifact");
	return parsed as WholeTrace;
}

/** `trace`'s fields other than `keys`, in their order. */
function without(trace: wire.ShellTrace, keys: readonly string[]): Record<string, unknown> {
	return Object.fromEntries(Object.entries(trace).filter(([key]) => !keys.includes(key)));
}

/** `trace` as a result written before the journal counted what it left out: no counts, only `historyTruncated`. */
function legacy(trace: wire.ShellTrace): wire.ShellTrace {
	const copy = { ...without(trace, ["historyDropped", "historyCut", "historySpilled"]), historyTruncated: true };
	if (!wire.isShellTrace(copy)) throw new Error("Expected the stripped copy to stay a shell trace");
	return copy;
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

/** A card's UI whose render requests wake {@link RenderSignal.next}. */
interface RenderSignal {
	ui: ToolExecutionUi;
	/** Resolves at the card's next render request. */
	next(): Promise<void>;
}

function renderSignal(): RenderSignal {
	let wake: (() => void) | undefined;
	return {
		ui: {
			requestRender() {
				wake?.();
			},
			requestComponentRender() {},
			resetDisplay() {},
		},
		next: () => {
			const { promise, resolve } = Promise.withResolvers<void>();
			wake = resolve;
			return promise;
		},
	};
}

/** The transcript card of a bash call, its artifact path lookups answered by `artifactPath`. */
function card(
	artifactPath: (url: string) => Promise<string | null>,
	command = COMMAND,
	ui: ToolExecutionUi = renderSignal().ui,
): ToolExecutionComponent {
	return new ToolExecutionComponent(
		"bash",
		{ command },
		{ useBuiltInRenderer: true, showImages: false, artifactPath },
		undefined,
		ui,
	);
}

/** The transcript card of a final bash result. */
function resultCard(
	details: Details,
	artifactPath: (url: string) => Promise<string | null>,
	command = COMMAND,
	ui?: ToolExecutionUi,
): ToolExecutionComponent {
	const component = card(artifactPath, command, ui);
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

/**
 * The card's presentation once its history load ended. An index rebuild runs on a native worker thread, so this waits
 * for the card's render requests: the load's end asks for one, and so does its own bound (10 s) when it never ends.
 */
async function loaded(view: ToolExecutionComponent, signal: RenderSignal): Promise<wire.ShellVizPresentation> {
	for (;;) {
		const shown = presentation(view);
		if (!(shown.message ?? "").includes(LOADING)) return shown;
		await signal.next();
	}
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

/** The message's segments (joined with ` · `). */
function segments(shown: wire.ShellVizPresentation): string[] {
	return (shown.message ?? "").split(" · ");
}

describe("a long bash run's card, round 6", () => {
	let dir: TempDir;
	let cwd: string;
	let theme: Theme;
	let reopened: SessionManager;
	/** The reopened session's stored result, and its trace artifact: its text and how many events it holds. */
	let stored: Details;
	let wholeText: string;
	let wholeLength: number;
	/** The last progress frame of the run whose live trace counted events its journal saved, and only those. */
	let spilledFrame: Frame | undefined;
	const cleanup = new AsyncDisposableStack();

	/** `count` events, as the notice groups them. */
	const grouped = (count: string | undefined) => BigInt(count ?? "0").toLocaleString("en-US");

	/** The rendered lines of `shown` at 80 columns, without colour. */
	const pane = (shown: wire.ShellVizPresentation) =>
		renderShellVisualization(shown, theme, 80, false).map(line => Bun.stripANSI(line));

	/** The files the card's lookups answer for the stored result's two URLs, `files` replacing either. */
	const lookupWith = (files: { artifact?: string | null; index?: string | null }) => {
		const lookup = artifactPaths(reopened);
		return (url: string): Promise<string | null> => {
			if (url === stored.traceArtifact && files.artifact !== undefined) return Promise.resolve(files.artifact);
			if (url === stored.traceIndex && files.index !== undefined) return Promise.resolve(files.index);
			return lookup(url);
		};
	};

	beforeAll(async () => {
		const found = await getThemeByName("dark");
		if (!found) throw new Error("Missing dark theme");
		theme = found;
		setThemeInstance(found);
		const previousStorage = defaultSessionStorage();
		cleanup.defer(() => setDefaultSessionStorage(previousStorage));
		dir = TempDir.createSync("@omp-trace-card-r6-");
		cleanup.defer(() => dir.removeSync());
		useAgentDir(cleanup, dir.join("agent"));
		cwd = dir.join("work");
		await fs.mkdir(cwd, { recursive: true });
		setDefaultSessionStorage(new FileSessionStorage());
		reopened = await runAndReopen(cwd, dir.join("sessions"), {}, COMMAND, update => {
			const frame = update as Frame;
			const live = frame.details?.trace;
			if (live?.historySpilled === undefined) return;
			// A notice of one part: the saved events alone.
			if (wire.shellTraceReplayNotice(live)?.endsWith(LATER)) spilledFrame = frame;
		});
		cleanup.defer(() => reopened.close());
		stored = storedDetails(reopened);
		wholeText = (await readArtifactText(reopened, stored.traceArtifact ?? "")) ?? "";
		wholeLength = wholeTrace(wholeText).history.length;
	}, TIMEOUT_MS);

	afterEach(() => {
		vi.restoreAllMocks();
		vi.useRealTimers();
	});

	afterAll(async () => {
		await cleanup.disposeAsync();
	});

	it(
		"A (Anth V2): replays a run past the lineage tables from its whole artifact with nothing at its head, untrimmed",
		async () => {
			const session = await runAndReopen(
				cwd,
				dir.join("lineage-sessions"),
				{ "tools.artifactMaxBytes": 0 },
				LINEAGE_COMMAND,
			);
			try {
				const details = storedDetails(session);
				expect(details.traceArtifact).toMatch(ARTIFACT);
				expect(details.traceIndex).toMatch(ARTIFACT);
				const whole = wholeTrace(await readArtifactText(session, details.traceArtifact ?? ""));
				// The trigger: more child processes than the lineage tables keep, no event lost.
				const vpids = new Set(
					whole.history.flatMap(event => ("vpid" in event && typeof event.vpid === "number" ? [event.vpid] : [])),
				);
				expect(vpids.size).toBeGreaterThan(LINEAGE_LIMIT);
				const pending: Promise<string | null>[] = [];
				const view = resultCard(details, tracked(artifactPaths(session), pending), LINEAGE_COMMAND);
				try {
					view.shellVizAction("reset");
					await settle(pending);
					expect(pending).toHaveLength(2);
					const shown = presentation(view);
					const lines = pane(shown);
					console.log(
						JSON.stringify({
							length: shown.timeline.length,
							trimmed: shown.timeline.trimmed,
							message: shown.message,
							lineageDropped: whole.lineageDropped,
							head: lines.slice(0, 2),
						}),
					);
					expect(shown.timeline.length).toBe(whole.history.length);
					expect(segments(shown)[0]).not.toMatch(MID_TRACE);
					expect(lines[0] ?? "").not.toMatch(MID_TRACE);
					expect(shown.timeline.trimmed).not.toBe(true);
					// The trace counts the parents it forgot, and the replay names nothing for them.
					expect(BigInt(whole.lineageDropped ?? "0")).toBeGreaterThan(0n);
					expect(segments(shown)[0]).not.toMatch(/^Replay /);
				} finally {
					view.dispose();
				}
			} finally {
				await session.close();
			}
		},
		TIMEOUT_MS,
	);

	it(
		"B (Anth A1): once the run ended, the saved events read as ones the result cannot replay, never as later ones",
		() => {
			const frame = spilledFrame;
			const live = frame?.details?.trace;
			if (!frame || !live) throw new Error("Expected a progress frame whose journal saved events");
			const count = grouped(live.historySpilled);
			const saved = `Replay starts after ${count} events the trace journal saved to the run's trace artifact`;
			// The control: the live frame's notice promises the saved events once the run ends.
			expect(wire.shellTraceReplayNotice(live)).toBe(`${saved}; ${LATER}`);
			const message = (final: Frame | undefined) => {
				const view = card(async () => null);
				try {
					view.updateResult(frame, true);
					if (final) view.updateResult(final, false);
					view.shellVizAction("reset");
					return segments(presentation(view))[0];
				} finally {
					view.dispose();
				}
			};
			// What the agent loop hands the card for a tool that threw (the user stopped it).
			const stopped = message({
				content: [{ type: "text", text: "ToolAbortError: Operation aborted" }],
				details: {},
			});
			expect(stopped).toBe(`${saved}, ${CANNOT}`);
			expect(message(undefined)).toBe(`${saved}; ${LATER}`);
		},
		TIMEOUT_MS,
	);

	it(
		"B2: a card sealed with no result (an aborted turn) stops promising the saved events",
		() => {
			if (!spilledFrame?.details?.trace) throw new Error("Expected a progress frame whose journal saved events");
			const view = card(async () => null);
			try {
				view.updateResult(spilledFrame, true);
				view.shellVizAction("reset");
				expect(segments(presentation(view))[0]).toEndWith(LATER);
				view.seal();
				const sealed = segments(presentation(view))[0];
				expect(sealed).toEndWith(CANNOT);
				expect(sealed).not.toContain(LATER);
			} finally {
				view.dispose();
			}
		},
		TIMEOUT_MS,
	);

	it("C (Anth S1): a settled preview whose cut reaches 2^64 - 1 reads 'more than' in its notice", () => {
		const base = {
			v: 1,
			seq: 1,
			t_ns: 0,
			script: "true",
			units: [],
			history: Array.from({ length: 400 }, (_, i) => ({
				kind: "Output",
				seq: i + 1,
				t_ns: i,
				fd: 1,
				text: "y".repeat(200),
			})),
		} as unknown as wire.ShellTrace;
		const preview = boundSettledTrace({ ...base, historyCut: MAX });
		expect(preview.history?.length ?? 0).toBeLessThan(400);
		expect(wire.shellTraceReplayNotice(preview)).toContain("more than 18,446,744,073,709,551,615");
	});

	it(
		"D (Sol review 523, Anth F3): names a trace artifact that could not be saved after the replay notice",
		() => {
			const trace = stored.trace;
			if (!trace) throw new Error("Expected the stored trace");
			const error = "trace index: No space left on device (os error 28)";
			const notice = wire.shellTraceReplayNotice(trace, { ended: true });
			expect(notice).toMatch(/^Replay starts after /);
			const message = (details: Details) => {
				const view = resultCard(details, async () => null);
				try {
					view.shellVizAction("reset");
					return segments(presentation(view));
				} finally {
					view.dispose();
				}
			};
			expect(message({ trace, traceArtifactError: error })).toEqual([notice ?? "", `${UNSAVED}${error}`]);
			// The control: a result with no write failure names none.
			expect(message({ trace })).toEqual([notice ?? ""]);
		},
		TIMEOUT_MS,
	);

	it(
		"D2 (Anth F3): BashTool whose trace artifacts cannot be written says so on the card",
		async () => {
			const broken = dir.join("gone");
			let next = 900;
			const session = {
				cwd,
				hasUI: false,
				skills: [],
				getSessionFile: () => null,
				settings: Settings.isolated({
					"async.enabled": false,
					"bash.autoBackground.enabled": false,
					"bashInterceptor.enabled": false,
				}),
				getClientBridge: () => undefined,
				allocateOutputArtifact: async (toolType: string) => {
					const id = String(next++);
					const where = toolType.startsWith("bash-trace") ? broken : cwd;
					return { id, path: path.join(where, `${id}.${toolType}.log`) };
				},
			} as unknown as ToolSession;
			const result = await new BashTool(session).execute("call-trace", { command: COMMAND }, undefined, () => {});
			const details = result.details as Details;
			console.log(JSON.stringify({ traceArtifact: details.traceArtifact, error: details.traceArtifactError }));
			expect(details.traceArtifact).toBeUndefined();
			expect(details.traceIndex).toBeUndefined();
			expect(details.traceArtifactError).toMatch(/\S/);
			const trace = details.trace;
			if (!trace) throw new Error("Expected the result's trace");
			const lookups: string[] = [];
			const view = resultCard(details, async url => {
				lookups.push(url);
				return null;
			});
			try {
				view.shellVizAction("reset");
				expect(segments(presentation(view))).toEqual([
					wire.shellTraceReplayNotice(trace, { ended: true }) ?? "",
					`${UNSAVED}${details.traceArtifactError}`,
				]);
				expect(lookups).toEqual([]);
			} finally {
				view.dispose();
			}
		},
		TIMEOUT_MS,
	);

	it(
		"E: replays the whole history of a result saved before seek indexes, its notice read as a trace that starts late",
		async () => {
			if (!stored.trace) throw new Error("Expected the stored trace");
			const whole = wholeTrace(wholeText);
			// A trace written before seek indexes and counts: one JSON object, `history` after its other fields.
			const kept = whole.history.slice(-20_000);
			const preIndex = {
				...without(whole, ["history", "historyDropped", "historyCut", "historySpilled"]),
				historyTruncated: true,
				history: kept,
			};
			const preIndexPath = dir.join("pre-index-trace.json");
			await fs.writeFile(preIndexPath, JSON.stringify(preIndex));
			const old: Details = { trace: legacy(stored.trace), traceArtifact: "artifact://998" };
			const requests: string[] = [];
			const signal = renderSignal();
			const view = resultCard(
				old,
				async url => {
					requests.push(url);
					return url === old.traceArtifact ? preIndexPath : null;
				},
				COMMAND,
				signal.ui,
			);
			try {
				view.shellVizAction("reset");
				const shown = await loaded(view, signal);
				console.log(JSON.stringify({ requests, length: shown.timeline.length, message: shown.message }));
				expect(requests).toEqual([old.traceArtifact ?? ""]);
				expect(shown.timeline.length).toBe(kept.length);
				expect(shown.message ?? "").not.toContain(DAMAGED);
				// Read without `fromStart`: the artifact's own history starts mid-run.
				expect(segments(shown)[0]).toMatch(MID_TRACE);
				view.shellVizAction(`seek:${kept.length}`);
				expect(presentation(view).output).toContain(LAST);
			} finally {
				view.dispose();
			}
		},
		TIMEOUT_MS,
	);

	it(
		"E2 (Sol compat 522): replays the 20,000 events a result with a trace artifact and no index saved",
		async () => {
			if (!stored.trace) throw new Error("Expected the stored trace");
			const whole = wholeTrace(wholeText);
			const kept = whole.history.slice(-20_000);
			const oldTrace = {
				history: kept,
				...without(whole, ["history", "historyCut", "historySpilled", "historyDropped"]),
				historyTruncated: true,
				historyDropped: [{ limit: "events", max: "20000", events: String(whole.history.length - kept.length) }],
			};
			const oldPath = dir.join("old-trace-without-index.json");
			await fs.writeFile(oldPath, JSON.stringify(oldTrace));
			const old = { trace: { ...oldTrace, history: stored.trace.history }, traceArtifact: "artifact://997" };
			const signal = renderSignal();
			const lookup = async (url: string) => (url === old.traceArtifact ? oldPath : null);
			const view = resultCard(old as Details, lookup, COMMAND, signal.ui);
			try {
				view.shellVizAction("reset");
				const shown = await loaded(view, signal);
				console.log(JSON.stringify({ length: shown.timeline.length, message: shown.message }));
				expect(shown.timeline.length).toBe(kept.length);
				expect(shown.message ?? "").not.toContain(DAMAGED);
			} finally {
				view.dispose();
			}
		},
		TIMEOUT_MS,
	);

	it(
		"F (Sol review 590): rebuilds an index with a malformed middle record and seeks past it",
		async () => {
			const index = await artifactPaths(reopened)(stored.traceIndex ?? "");
			if (!index) throw new Error("Expected the stored index on disk");
			const bytes = await fs.readFile(index);
			const badRecord = 2048;
			expect(bytes.length).toBeGreaterThan((badRecord + 2) * 32);
			const malformed = Buffer.from(bytes);
			malformed.writeBigUInt64LE(1n, badRecord * 32 + 8);
			const badIndex = dir.join("malformed.index");
			await fs.writeFile(badIndex, malformed);
			const signal = renderSignal();
			const view = resultCard(stored, lookupWith({ index: badIndex }), COMMAND, signal.ui);
			try {
				view.shellVizAction("reset");
				const opened = await loaded(view, signal);
				expect(opened.timeline.length).toBe(wholeLength);
				expect(() => view.shellVizAction(`seek:${badRecord + 2}`)).not.toThrow();
				let after: wire.ShellVizPresentation | undefined;
				expect(() => {
					after = presentation(view);
				}).not.toThrow();
				console.log(JSON.stringify({ cursor: after?.timeline.cursor, message: after?.message }));
				expect(after?.timeline.length).toBe(wholeLength);
				expect(after?.timeline.cursor).toBe(badRecord + 2);
				expect(after?.message ?? "").not.toContain(DAMAGED);
			} finally {
				view.dispose();
			}
		},
		TIMEOUT_MS,
	);

	it(
		"G: a seek through event bytes the artifact cannot read falls back to the preview with the damage, never throws",
		async () => {
			const lookup = artifactPaths(reopened);
			const artifact = await lookup(stored.traceArtifact ?? "");
			const index = await lookup(stored.traceIndex ?? "");
			if (!artifact || !index) throw new Error("Expected the stored artifact and index on disk");
			// The same length, so the index still describes the file: garbage where events were, mid-history.
			const bytes = Buffer.from(await fs.readFile(artifact));
			bytes.fill("#", Math.floor(bytes.length / 2), Math.floor(bytes.length / 2) + 256);
			const damagedPath = dir.join("damaged-events.json");
			await fs.writeFile(damagedPath, bytes);
			const previewLength = stored.trace?.history?.length ?? 0;
			const pending: Promise<string | null>[] = [];
			const view = resultCard(stored, tracked(lookupWith({ artifact: damagedPath, index }), pending));
			try {
				view.shellVizAction("reset");
				await settle(pending);
				expect(presentation(view).timeline.length).toBe(wholeLength);
				expect(() => view.shellVizAction(`seek:${wholeLength}`)).not.toThrow();
				// The move to the end is made in slices (round 8), so the damaged bytes can be in a later one: render
				// until the fallback lands, as the card's move timer asks the host to. No render throws.
				let after: wire.ShellVizPresentation | undefined;
				let renders = 0;
				for (; renders < 200; renders++) {
					expect(() => {
						after = presentation(view);
					}).not.toThrow();
					if ((after?.timeline.length ?? 0) === previewLength) break;
					await new Promise(resolve => setTimeout(resolve, 0));
				}
				console.log(JSON.stringify({ length: after?.timeline.length, message: after?.message, renders }));
				expect(after?.timeline.length).toBe(previewLength);
				expect(after?.message ?? "").toContain(DAMAGED);
				expect(after?.output).toContain(LAST);
				// The fallback holds: the next seek and play stay on the preview.
				expect(() => view.shellVizAction("seek:1")).not.toThrow();
				expect(presentation(view).timeline.length).toBe(previewLength);
			} finally {
				view.dispose();
			}
		},
		TIMEOUT_MS,
	);

	it(
		"H: keeps the preview and names the damage when an artifact with no index cannot be read",
		async () => {
			const artifact = await artifactPaths(reopened)(stored.traceArtifact ?? "");
			if (!artifact) throw new Error("Expected the stored artifact on disk");
			const bytes = await fs.readFile(artifact);
			const truncatedPath = dir.join("truncated-trace.json");
			await fs.writeFile(truncatedPath, bytes.subarray(0, Math.floor(bytes.length / 2)));
			const old: Details = { trace: stored.trace, traceArtifact: stored.traceArtifact };
			const signal = renderSignal();
			const view = resultCard(old, lookupWith({ artifact: truncatedPath }), COMMAND, signal.ui);
			try {
				view.shellVizAction("reset");
				const shown = await loaded(view, signal);
				console.log(JSON.stringify({ length: shown.timeline.length, message: shown.message }));
				expect(shown.timeline.length).toBe(stored.trace?.history?.length ?? -1);
				expect(shown.message ?? "").toContain(`${DAMAGED}trace artifact ${truncatedPath}`);
			} finally {
				view.dispose();
			}
		},
		TIMEOUT_MS,
	);

	it(
		"I (Sol clock 524): the replay clock starts at 0 on the first 80 ms tick, even when the cap kept no head",
		async () => {
			const source = `sleep 1; ${COMMAND}`;
			const samples: { label: string; startNs: bigint; length: number; elapsedNs: number }[] = [];
			for (const [label, cap] of [
				["retained head", CAPPED_MB],
				["no retained head", ONE_BYTE_MB],
			] as const) {
				const session = await runAndReopen(
					cwd,
					dir.join(`clock-${label.replaceAll(" ", "-")}`),
					{ "tools.artifactMaxBytes": cap },
					source,
				);
				try {
					const details = storedDetails(session);
					const lookup = artifactPaths(session);
					const index = await lookup(details.traceIndex ?? "");
					if (!index) throw new Error(`Expected the index of the ${label} run`);
					const startNs = (await fs.readFile(index)).readBigUInt64LE(16);
					const pending: Promise<string | null>[] = [];
					const view = resultCard(details, tracked(lookup, pending), source);
					try {
						view.shellVizAction("reset");
						await settle(pending);
						expect(pending).toHaveLength(2);
						const length = presentation(view).timeline.length;
						const clock = fakeClock();
						view.shellVizAction("play");
						clock.wait(80);
						samples.push({ label, startNs, length, elapsedNs: presentation(view).timeline.elapsedNs });
					} finally {
						view.dispose();
						vi.useRealTimers();
						vi.restoreAllMocks();
					}
				} finally {
					await session.close();
				}
			}
			console.log(JSON.stringify(samples, (_key, value) => (typeof value === "bigint" ? String(value) : value)));
			// The trigger: the capped artifact that kept no head starts more than the run's opening second in.
			expect(samples[0]?.startNs).toBe(0n);
			expect(samples[1]?.startNs).toBeGreaterThan(900_000_000n);
			for (const sample of samples) {
				// Adapted (contract): a cap keeps the run within it, a 1-byte cap one event.
				expect(sample.length, sample.label).toBeGreaterThanOrEqual(1);
				expect(sample.elapsedNs, sample.label).toBeLessThanOrEqual(80_000_000);
			}
		},
		TIMEOUT_MS,
	);

	it(
		"J (Sol compat 558): a cap that fit no head starts the replay after the events it dropped, never a skip",
		async () => {
			const tiny = await runAndReopen(cwd, dir.join("tiny-capped"), { "tools.artifactMaxBytes": ONE_BYTE_MB });
			try {
				const details = storedDetails(tiny);
				const trace = wholeTrace(await readArtifactText(tiny, details.traceArtifact ?? ""));
				expect(trace.historyDropped?.find(drop => drop.limit === "artifactBytes")?.max).toBe("1");
				expect(trace.history[0]?.seq).toBeGreaterThan(1);
				const pending: Promise<string | null>[] = [];
				const view = resultCard(details, tracked(artifactPaths(tiny), pending));
				try {
					view.shellVizAction("reset");
					await settle(pending);
					const shown = presentation(view);
					console.log(JSON.stringify({ first: trace.history[0], message: shown.message }));
					expect(shown.timeline.length).toBe(trace.history.length);
					expect(shown.message).toMatch(/^Replay starts after /);
					expect(shown.message).not.toContain("Replay skips");
				} finally {
					view.dispose();
				}
			} finally {
				await tiny.close();
			}
		},
		TIMEOUT_MS,
	);

	it(
		"K (Sol review 669): at 80 columns the gap count comes before the generic trimmed-history warning",
		async () => {
			const capped = await runAndReopen(cwd, dir.join("capped-sessions"), {
				"tools.artifactMaxBytes": CAPPED_MB,
			});
			try {
				const details = storedDetails(capped);
				const trace = wholeTrace(await readArtifactText(capped, details.traceArtifact ?? ""));
				const pending: Promise<string | null>[] = [];
				const view = resultCard(details, tracked(artifactPaths(capped), pending));
				try {
					view.shellVizAction("reset");
					await settle(pending);
					expect(pending).toHaveLength(2);
					const shown = presentation(view);
					const lines = pane(shown);
					console.log(
						JSON.stringify({ trimmed: shown.timeline.trimmed, message: shown.message, head: lines.slice(0, 3) }),
					);
					expect(shown.timeline.length).toBe(trace.history.length);
					expect(shown.message).toMatch(/^Replay skips /);
					expect(lines[0]).toMatch(/^Replay skips /);
				} finally {
					view.dispose();
				}
			} finally {
				await capped.close();
			}
		},
		TIMEOUT_MS,
	);
});
