/**
 * The native shell's trace journal keeps a run's newest 20,000 events, at most 2 MiB of output and 8 MiB in all. A
 * longer run rolls it. With a session artifact store, the journal appends each event it evicts to the run's trace
 * artifact, so the sealed artifact holds the whole run from its first event (`details.traceArtifact`, with its seek
 * index `details.traceIndex`). With no store (an in-memory session, a subagent without a session file), the journal
 * drops what it evicts and counts it per limit (`historyDropped`), and the result's preview counts what it left out
 * itself (`historyCut`): a replay of the stored trace names both at its head, exactly (`shellTraceReplayNotice`).
 * At the artifact's size limit (`tools.artifactMaxBytes`), the artifact and its index together stay within it: the
 * artifact keeps the run's head and the journal's newest tail, and counts the events between them (`artifactBytes`,
 * `after` the head's events): a replay from its start skips that gap, and the result's preview, the tail, counts it.
 * Every count is checked against the loop's own events, measured at sizes the journal keeps whole.
 */
import { afterAll, beforeAll, describe, expect, it } from "bun:test";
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
import { RunTrace } from "@oh-my-pi/pi-natives";
import {
	defaultShellVizPreferences,
	readShellPresentation,
	shellVisualization,
} from "@oh-my-pi/pi-tui/tools/shell-viz";
import { TempDir } from "@oh-my-pi/pi-utils";
import { isShellTrace, type ShellTrace, shellTraceReplayNotice } from "@oh-my-pi/pi-wire";
import { useAgentDir } from "../helpers/settings-test-state";

const TIMEOUT_MS = 180_000;
/** The native journal's limit on the events it keeps (`HISTORY_EVENTS`). */
const JOURNAL_EVENTS = 20_000;
const NOTICE = "Replay starts";
/** A loop printing `lines` lines of `width` + 10 bytes. */
const command = (lines: number, width: number) =>
	`i=0; while [ $i -lt ${lines} ]; do printf 'line-%04d-%s\\n' "$i" '${"x".repeat(width)}'; i=$((i+1)); done`;
/** 2,500 lines of 251 bytes: about 30,000 events, so the event limit rolls the journal, inside 2 MiB of output. */
const LONG = 2_500;
const SMALL = 240;
const SHORT = [10, 20, 30] as const;
/** 400 lines of about 8 KB: 3.2 MB of output, so the 2 MiB output limit rolls the journal, in a few thousand events. */
const BIG_LINES = 400;
const BIG = 8_000;
const BIG_SHORT = [2, 4, 6] as const;
/** A trace artifact limit of 1/16 MB (64 KiB of event JSON): the LONG loop's evicted output alone is over 200 KB. */
const ARTIFACT_MB = 1 / 16;
const ARTIFACT_BYTES = 64 * 1024;

const fmt = (value: number | bigint) => value.toLocaleString("en-US");

function toolSession(cwd: string, manager: SessionManager, settings: Readonly<Record<string, unknown>>): ToolSession {
	return {
		cwd,
		hasUI: false,
		skills: [],
		getSessionFile: () => manager.getSessionFile() ?? null,
		settings: Settings.isolated({
			"async.enabled": false,
			"bash.autoBackground.enabled": false,
			"bashInterceptor.enabled": false,
			...settings,
		}),
		getClientBridge: () => undefined,
		allocateOutputArtifact: (toolType: string) => manager.allocateArtifactPath(toolType),
	} as unknown as ToolSession;
}

type Details = { trace?: ShellTrace; traceArtifact?: string; traceIndex?: string };

/** A run's result details, its last live snapshot (the journal's whole retained history), and the live journal. */
interface Run {
	details: Details;
	live: ShellTrace;
	source: RunTrace | undefined;
}

async function run(
	cwd: string,
	manager: SessionManager,
	lines: number,
	width: number,
	settings: Readonly<Record<string, unknown>> = {},
): Promise<Run> {
	let live: ShellTrace | undefined;
	let source: RunTrace | undefined;
	const result = await new BashTool(toolSession(cwd, manager, settings)).execute(
		`call-${lines}-${width}`,
		{ command: command(lines, width) },
		undefined,
		update => {
			const trace = (update.details as Details | undefined)?.trace;
			if (!trace) return;
			live = trace;
			const bound = shellVisualization(trace);
			if (bound instanceof RunTrace) source = bound;
		},
	);
	if (!live) throw new Error("Expected live trace frames");
	return { details: (result.details ?? {}) as Details, live, source };
}

/** The sealed trace artifact a result names, read back whole. */
async function sealedTrace(manager: SessionManager, details: Details): Promise<ShellTrace> {
	if (!details.traceArtifact) throw new Error("Expected a sealed trace artifact");
	const text = await readArtifactText(manager, details.traceArtifact);
	if (text === null) throw new Error(`Expected ${details.traceArtifact} to be readable`);
	const whole: unknown = JSON.parse(text);
	if (!isShellTrace(whole)) throw new Error(`Expected ${details.traceArtifact} to hold a shell trace`);
	return whole;
}

function output(trace: ShellTrace): string {
	return (trace.history ?? []).flatMap(event => (event.kind === "Output" ? [event.text] : [])).join("");
}

/** The sum of a trace's journal drops. */
function dropped(trace: ShellTrace): bigint {
	return (trace.historyDropped ?? []).reduce((sum, drop) => sum + BigInt(drop.events), 0n);
}

describe("a bash run that rolls the native trace journal", () => {
	let dir: TempDir;
	let cwd: string;
	let fileManager: SessionManager;
	let memManager: SessionManager;
	const cleanup = new AsyncDisposableStack();
	/** The events each long loop emits, from its events per line at sizes the journal keeps whole. */
	let emittedSmall = 0;
	let emittedBig = 0;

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
		fileManager = SessionManager.create(cwd, dir.join("sessions"), storage);
		cleanup.defer(() => fileManager.close());
		memManager = SessionManager.inMemory(cwd);
		cleanup.defer(() => memManager.close());
		const measure = async (sizes: readonly number[], width: number, lines: number) => {
			const events: number[] = [];
			for (const size of sizes) {
				// The journal keeps these whole (the result's preview may still cut them): its last snapshot is every event.
				const { live } = await run(cwd, fileManager, size, width);
				if (live.historyTruncated || live.historyDropped || live.historySpilled)
					throw new Error(`size ${size}x${width} rolled the journal`);
				events.push(live.history?.length ?? 0);
			}
			const perLine = ((events[1] ?? 0) - (events[0] ?? 0)) / ((sizes[1] ?? 0) - (sizes[0] ?? 0));
			const base = (events[0] ?? 0) - (sizes[0] ?? 0) * perLine;
			if (!Number.isInteger(perLine) || perLine <= 0 || (events[2] ?? -1) !== base + (sizes[2] ?? 0) * perLine)
				throw new Error(`events per line not constant: ${events.join(",")}`);
			return base + lines * perLine;
		};
		emittedSmall = await measure(SHORT, SMALL, LONG);
		emittedBig = await measure(BIG_SHORT, BIG, BIG_LINES);
	}, TIMEOUT_MS);

	afterAll(async () => {
		await cleanup.disposeAsync();
	});

	it(
		"A: with no artifact store, counts the output limit's drops and names them with the preview's cut",
		async () => {
			const { details, live } = await run(cwd, memManager, BIG_LINES, BIG);
			const trace = details.trace;
			if (!trace?.history || !live.history) throw new Error("Expected the stored and live traces");
			const info = `emitted ${emittedBig}, journal kept ${live.history.length}, preview ${trace.history.length}, historyDropped ${JSON.stringify(trace.historyDropped)}, historyCut ${trace.historyCut}`;
			expect(details.traceArtifact, info).toBeUndefined();
			expect(details.traceIndex, info).toBeUndefined();
			expect(live.history.length, info).toBeLessThan(JOURNAL_EVENTS);
			const drops = emittedBig - live.history.length;
			expect(trace.historyDropped, info).toEqual([
				{ limit: "outputBytes", max: String(2 * 1024 * 1024), events: String(drops) },
			]);
			const cut = live.history.length - trace.history.length;
			expect(trace.historyCut, info).toBe(cut === 0 ? undefined : String(cut));
			const journal = "the trace journal dropped at its limit of 2 MiB of output";
			expect(shellTraceReplayNotice(trace), info).toBe(
				cut === 0
					? `${NOTICE} after ${fmt(drops)} events ${journal}`
					: `${NOTICE} after ${fmt(drops + cut)} events: ${fmt(drops)} ${journal}, and ${fmt(cut)} this result's preview left out`,
			);
		},
		TIMEOUT_MS,
	);

	it(
		"B: with no artifact store, the notice counts every event before the replay's first, by the cut that left it out",
		async () => {
			const { details, live } = await run(cwd, memManager, LONG, SMALL);
			const trace = details.trace;
			if (!trace?.history || !live.history) throw new Error("Expected the stored and live traces");
			const before = emittedSmall - trace.history.length;
			const info = `emitted ${emittedSmall}, journal kept ${live.history.length}, preview ${trace.history.length}, historyDropped ${JSON.stringify(trace.historyDropped)}, historyCut ${trace.historyCut}`;
			expect(details.traceArtifact, info).toBeUndefined();
			expect(live.history.length, info).toBe(JOURNAL_EVENTS);
			const drops = emittedSmall - JOURNAL_EVENTS;
			const cut = JOURNAL_EVENTS - trace.history.length;
			expect(trace.historyDropped, info).toEqual([
				{ limit: "events", max: String(JOURNAL_EVENTS), events: String(drops) },
			]);
			expect(trace.historyCut, info).toBe(String(cut));
			expect(dropped(trace) + BigInt(trace.historyCut ?? 0), info).toBe(BigInt(before));
			expect(shellTraceReplayNotice(trace), info).toBe(
				`${NOTICE} after ${fmt(before)} events: ${fmt(drops)} the trace journal dropped at its limit of 20,000 events, and ${fmt(cut)} this result's preview left out`,
			);
			// The stored copy restores, and its replay's first event is the one after them.
			const restored: unknown = JSON.parse(JSON.stringify(trace));
			expect(isShellTrace(restored)).toBe(true);
		},
		TIMEOUT_MS,
	);

	it(
		"C: with a file store, the sealed artifact holds the whole run from its first line, and its index",
		async () => {
			const { details } = await run(cwd, fileManager, LONG, SMALL);
			expect(details.traceArtifact).toMatch(/^artifact:\/\/\d+$/);
			expect(details.traceIndex).toMatch(/^artifact:\/\/\d+$/);
			const whole = await sealedTrace(fileManager, details);
			const info = `emitted ${emittedSmall}, artifact ${whole.history?.length}, historyDropped ${JSON.stringify(whole.historyDropped)}`;
			expect(whole.history?.length, info).toBe(emittedSmall);
			expect(whole.historyDropped, info).toBeUndefined();
			expect(whole.historySpilled, info).toBeUndefined();
			expect(output(whole)).toBe(
				Array.from({ length: LONG }, (_, i) => `line-${String(i).padStart(4, "0")}-${"x".repeat(SMALL)}\n`).join(
					"",
				),
			);
			// The index has a 32-byte record per event of the artifact.
			const indexPath = await fileManager.getArtifactPath(details.traceIndex?.slice("artifact://".length) ?? "");
			if (!indexPath) throw new Error(`Expected ${details.traceIndex} to resolve`);
			expect((await fs.stat(indexPath)).size).toBe(emittedSmall * 32);
			// The stored preview counts what it left out, none of it dropped.
			const trace = details.trace;
			if (!trace?.history || !whole.history) throw new Error("Expected the stored and sealed traces");
			expect(trace.historyDropped).toBeUndefined();
			expect(trace.historyCut).toBe(String(emittedSmall - trace.history.length));
			expect(trace.history).toEqual(whole.history.slice(-trace.history.length));
		},
		TIMEOUT_MS,
	);

	it(
		"E: at the artifact's size limit, the artifact and its index stay within it: the run's head, the gap counted after it, and the tail",
		async () => {
			const { details } = await run(cwd, fileManager, LONG, SMALL, { "tools.artifactMaxBytes": ARTIFACT_MB });
			expect(details.traceArtifact).toMatch(/^artifact:\/\/\d+$/);
			expect(details.traceIndex).toMatch(/^artifact:\/\/\d+$/);
			const whole = await sealedTrace(fileManager, details);
			const trace = details.trace;
			if (!whole.history || !trace?.history) throw new Error("Expected the sealed history and the stored trace");
			const historyPath = await fileManager.getArtifactPath(
				details.traceArtifact?.slice("artifact://".length) ?? "",
			);
			const indexPath = await fileManager.getArtifactPath(details.traceIndex?.slice("artifact://".length) ?? "");
			if (!historyPath || !indexPath) throw new Error(`Expected ${details.traceArtifact} and its index to resolve`);
			const artifactBytes = (await fs.stat(historyPath)).size;
			const indexBytes = (await fs.stat(indexPath)).size;
			const gap = emittedSmall - whole.history.length;
			// The stored preview is the artifact's tail (it fits the preview's budget whole): the head is before it.
			const head = whole.history.length - trace.history.length;
			const info = `emitted ${emittedSmall}, artifact ${whole.history.length} events in ${artifactBytes} bytes, index ${indexBytes} bytes, head ${head}, preview ${trace.history.length}, historyDropped ${JSON.stringify(whole.historyDropped)}`;
			// The limit bounds the artifact and its index together, and cut the run: it holds a head and a tail.
			expect(artifactBytes + indexBytes, info).toBeLessThanOrEqual(ARTIFACT_BYTES);
			expect(indexBytes, info).toBe(whole.history.length * 32);
			expect(gap, info).toBeGreaterThan(0);
			expect(head, info).toBeGreaterThan(0);
			expect(whole.historyDropped, info).toEqual([
				{ limit: "artifactBytes", max: String(ARTIFACT_BYTES), events: String(gap), after: String(head) },
			]);
			expect(whole.historySpilled, info).toBeUndefined();
			// It replays from the run's first line, and its last.
			const text = output(whole);
			expect(text.slice(0, 10 + SMALL + 1), info).toBe(`line-0000-${"x".repeat(SMALL)}\n`);
			expect(text.endsWith(`line-${LONG - 1}-${"x".repeat(SMALL)}\n`), info).toBe(true);
			// The preview is the newest of it, and counts every event before its first: the gap dropped, the head cut.
			expect(trace.history).toEqual(whole.history.slice(-trace.history.length));
			expect(trace.historyDropped, info).toEqual(whole.historyDropped);
			expect(trace.historyCut, info).toBe(String(head));
			expect(dropped(trace) + BigInt(trace.historyCut ?? 0) + BigInt(trace.history.length), info).toBe(
				BigInt(emittedSmall),
			);
			// A replay from the artifact's start skips the gap; a preview's replay starts after it.
			expect(shellTraceReplayNotice(whole, { fromStart: true }), info).toBe(
				`Replay skips ${fmt(gap)} events the trace artifact dropped at its limit of 64 KiB`,
			);
			expect(shellTraceReplayNotice(whole), info).toBe(
				`${NOTICE} after ${fmt(gap)} events the trace journal dropped at its limit of 64 KiB of trace artifact`,
			);
			expect(shellTraceReplayNotice(trace), info).toBe(
				`${NOTICE} after ${fmt(gap + head)} events: ${fmt(gap)} the trace journal dropped at its limit of 64 KiB of trace artifact, and ${fmt(head)} this result's preview left out`,
			);
		},
		TIMEOUT_MS,
	);

	it(
		"D: the run's end, with no replay position, names nothing, and no native presentation composes the notice",
		async () => {
			const { details, live, source } = await run(cwd, memManager, LONG, SMALL);
			const trace = details.trace;
			if (!trace || !source) throw new Error("Expected the stored trace and the run's own journal");
			const stored = shellVisualization(trace);
			if (!stored) throw new Error("Expected the stored trace to restore");
			for (const [label, presentation] of [
				["live end", readShellPresentation(source, defaultShellVizPreferences(), live)],
				["stored end", readShellPresentation(stored, defaultShellVizPreferences(), trace)],
				["stored replay", readShellPresentation(stored, { ...defaultShellVizPreferences(), cursor: 0 }, trace)],
			] as const)
				expect(presentation.message ?? "", label).not.toContain(NOTICE);
		},
		TIMEOUT_MS,
	);
});
