/**
 * A bash run's trace artifact, round 8: the work one move of a replay does stays within what one 80 ms tick can do,
 * at every artifact length the settings allow (256 MB, 1 GB, unlimited).
 * - The checkpoints' 32 MiB budget pays for the output and table records they hold in common, not for the run's
 *   length: the reduction keeps the node of each command still running, not of every command the run ran, so a run
 *   that prints a short line at a time keeps the 2 MiB checkpoint stride at 2.6 million events, and a backward seek
 *   reduces at most 16,000 events and one stride of weight there, as it does at 540,013.
 * - A run whose output alone passes that budget cannot keep the stride (the checkpoints would hold its whole output),
 *   so a move through it is done in slices: the replay reduces at most one slice's work per call and the card shows
 *   the checkpoint before the cursor until the move arrives. No render reduces a whole move, prepared copy included.
 *
 * Every row asserts work (events reduced and their weight), never wall time: a shared runner's clock varies with its
 * load, so the time each move took is printed in the row as information only.
 *
 * Round 10 (review): the budget binds per paint, however the host coalesces its paint requests, and a preparation
 * that fails asks the host to paint. The seek row counts the events the move back to the end reduces after each
 * backward seek, as work done, not a prediction read where the replay already stands. Round 11: the failed
 * preparation leaves the replay on the render-thread copy, named, and a move that reaches the damage falls back to the
 * preview, named.
 */
import { afterAll, describe, expect, it, vi } from "bun:test";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { RunTrace, Shell, ShellHistoryReplay, type ShellVizOptions } from "@oh-my-pi/pi-natives";
import * as toolExecution from "@oh-my-pi/pi-tui/chat/tool-execution";
import { ToolExecutionComponent } from "@oh-my-pi/pi-tui/chat/tool-execution";
import type { DescribeContext, NativeNode } from "@oh-my-pi/pi-tui/native/node";
import * as wire from "@oh-my-pi/pi-wire";

const TIMEOUT_MS = 1_800_000;
const MiB = 1024 * 1024;
/** The checkpoint stride `replay.rs` starts at, and the events a backward seek may reduce. */
const CHECKPOINT_STRIDE = 2 * MiB;
const CHECKPOINT_BYTES = 32 * MiB;
const BACK_EVENTS = 16_000;
/**
 * What the card lets one presentation reduce when a move needs more than one slice. A build from before this round
 * has no slice limits; its rows read the most it reduced before waiting, and fail at their own assertions.
 */
const budgets = toolExecution as Partial<
	Record<"SHELL_HISTORY_SLICE_WEIGHT" | "SHELL_HISTORY_SLICE_EVENTS" | "SHELL_HISTORY_SYNC_WEIGHT", number>
>;
const SLICE_WEIGHT = budgets.SHELL_HISTORY_SLICE_WEIGHT ?? budgets.SHELL_HISTORY_SYNC_WEIGHT ?? 8 * MiB;
const SLICE_EVENTS = budgets.SHELL_HISTORY_SLICE_EVENTS ?? BACK_EVENTS;
const root = fs.mkdtempSync(path.join(os.tmpdir(), "bash-trace-r8-"));
afterAll(() => fs.rmSync(root, { recursive: true, force: true }));

const options = (cursor?: number): ShellVizOptions => ({
	view: "pseudo",
	layers: { color: true, inline: true, idioms: true, effects: true, unwrap: false },
	split: false,
	...(cursor === undefined ? {} : { cursor }),
	playing: false,
	speed: 1,
	expandedNodes: [],
});
const loop = (lines: number, filler = "") =>
	`i=0; while [ $i -lt ${lines} ]; do printf 'line-%06d${filler}\\n' "$i"; i=$((i+1)); done`;

interface Sealed {
	dir: string;
	historyPath: string;
	indexPath: string;
	live: string;
	events: number;
	bytes: number;
}

let runs = 0;
async function seal(command: string, maxBytes = 0): Promise<Sealed> {
	const dir = path.join(root, `run-${runs++}`);
	fs.mkdirSync(dir);
	const historyPath = path.join(dir, "trace.json");
	const indexPath = path.join(dir, "trace.index");
	const trace = new RunTrace(command, { historyPath, indexPath, maxBytes });
	const result = await new Shell().run({ command, cwd: dir, trace }, () => {});
	expect(result.exitCode).toBe(0);
	const live = trace.snapshot();
	const events = Number(trace.sealHistory());
	return { dir, historyPath, indexPath, live, events, bytes: fs.statSync(historyPath).size };
}

interface Checkpoints {
	count: number;
	stride: number;
	bytes: number;
}

// The rows also run against a build from before this round, to show they fail there at their own assertions. Such a
// build has no `checkpoints`, `reduceToward` or `presentCheckpoint`: each helper below then reads as what that build
// does (no stride it could report, a whole move in one call), never as a pass.

/** What the replay's checkpoints hold; a build that does not report them reads as a stride no assertion passes. */
function checkpoints(replay: ShellHistoryReplay): Checkpoints {
	if (!("checkpoints" in replay)) {
		return { count: 0, stride: Number.POSITIVE_INFINITY, bytes: Number.POSITIVE_INFINITY };
	}
	return replay.checkpoints;
}

/**
 * One slice of a move to `cursor`, as the card makes it: the replay reduces at most one tick's work and says whether
 * it arrived. A build that cannot move in slices moves the whole way in this call.
 */
function slice(replay: ShellHistoryReplay, cursor: number): boolean {
	const reduce = "reduceToward" in replay ? replay.reduceToward.bind(replay) : undefined;
	if (!reduce) {
		replay.present(options(cursor));
		return true;
	}
	return reduce(cursor, SLICE_WEIGHT, SLICE_EVENTS);
}

/** The presentation of the checkpoint before `cursor`, which a card shows while its move is still arriving. */
function atCheckpoint(replay: ShellHistoryReplay, cursor: number): wire.ShellVizPresentation {
	const present = "presentCheckpoint" in replay ? replay.presentCheckpoint.bind(replay) : undefined;
	const json = present ? present(options(cursor)) : replay.present(options(cursor));
	return JSON.parse(json) as wire.ShellVizPresentation;
}

/** Eight backward targets, as round 7's seek table takes them. */
function backTargets(length: number): number[] {
	return Array.from({ length: 8 }, (_, i) => Math.floor((length * (7 - i)) / 8) + 1);
}

/** The work one call asks of a replay: the events it reduced and their weight. */
interface RenderWork {
	events: number;
	weight: number;
}

/** The events the last call reduced; a build that cannot say reduced whatever the call needed, never a pass. */
function reducedEvents(replay: ShellHistoryReplay): number {
	return "reduced" in replay ? replay.reduced : Number.POSITIVE_INFINITY;
}

/** The weight a presentation at `cursor` would still reduce; a build that cannot say reads as unbounded. */
function pending(replay: ShellHistoryReplay, cursor: number): number {
	return "pendingWeight" in replay ? replay.pendingWeight(cursor) : Number.POSITIVE_INFINITY;
}

/** The weight between two pending readings: what the call in between reduced, unbounded when either is. */
function reducedWeight(before: number, after: number): number {
	return Number.isFinite(before) && Number.isFinite(after) ? Math.max(before - after, 0) : Number.POSITIVE_INFINITY;
}

/**
 * The weight of the artifact's heaviest event, as `replay.rs` weighs events: the bytes from the previous event's end
 * to its own (its JSON and the comma before it; the first event's from the artifact's start), plus 64. A reduction
 * stops once the events it applied weigh its limit, so it passes that limit by at most this, and a bound on the work
 * of one call is the limit plus one event.
 */
function heaviestEventWeight(indexPath: string): number {
	const index = fs.readFileSync(indexPath);
	const word = (at: number) => index.readUInt32LE(at) + index.readUInt32LE(at + 4) * 2 ** 32;
	let heaviest = 0;
	let previousEnd = 0;
	// Each 32-byte record is four little-endian u64s: the event's offset, its length, its t_ns and its seq.
	for (let at = 0; at + 32 <= index.length; at += 32) {
		const end = word(at) + word(at + 8);
		heaviest = Math.max(heaviest, end - previousEnd + 64);
		previousEnd = end;
	}
	return heaviest;
}

/**
 * Watch the work every call to the replay does until the returned function puts the class back. The card holds its
 * replay itself, so this is how a row reads what one render reduced; a build that reduces a whole move in one call
 * reads as that call's work, never as a pass.
 */
function watchRenderWork(works: RenderWork[]): () => void {
	type Call = (this: ShellHistoryReplay, ...args: never[]) => unknown;
	const proto = ShellHistoryReplay.prototype as unknown as Record<string, Call>;
	const watched = (["present", "presentCheckpoint", "reduceToward"] as const).filter(
		name => typeof proto[name] === "function",
	);
	const originals = watched.map(name => [name, proto[name]] as const);
	for (const [name, original] of originals) {
		proto[name] = function patched(this: ShellHistoryReplay, ...args: never[]): unknown {
			const asked =
				name === "reduceToward" ? (args[0] as unknown as number) : (args[0] as unknown as ShellVizOptions).cursor;
			const cursor = asked ?? this.length;
			const before = pending(this, cursor);
			const result = original.apply(this, args);
			// `presentCheckpoint` reduces nothing by contract: it presents the checkpoint the replay already holds.
			const events = name === "presentCheckpoint" ? 0 : reducedEvents(this);
			works.push({ events, weight: reducedWeight(before, pending(this, cursor)) });
			return result;
		};
	}
	return () => {
		for (const [name, original] of originals) proto[name] = original;
	};
}

describe("round 8: a long run keeps its checkpoint stride, so a backward seek reduces at most one stride", () => {
	async function table(label: string, lines: number, maxBytes: number): Promise<Record<string, number | string>> {
		const run = await seal(loop(lines), maxBytes);
		expect(run.events).toBeGreaterThan(2_400_000);
		const heaviestEvent = heaviestEventWeight(run.indexPath);
		const started = performance.now();
		const prepared = await ShellHistoryReplay.open(run.historyPath, run.indexPath);
		const prepareMs = performance.now() - started;
		expect(prepared.prepared).toBe(true);
		expect(JSON.parse(prepared.present(options(run.events))).timeline.cursor).toBe(run.events);
		let worstBackMs = 0;
		let worstForwardMs = 0;
		let mostBackReduced = 0;
		let mostForwardReduced = 0;
		let worstPendingWeight = 0;
		let moves = 0;
		for (const cursor of backTargets(run.events)) {
			worstPendingWeight = Math.max(worstPendingWeight, pending(prepared, cursor));
			const at = performance.now();
			expect(JSON.parse(prepared.present(options(cursor))).timeline.cursor).toBe(cursor);
			worstBackMs = Math.max(worstBackMs, performance.now() - at);
			mostBackReduced = Math.max(mostBackReduced, reducedEvents(prepared));
			// The move back to the end after each backward seek is this row's forward move, so the next backward seek
			// starts from the end too. What it reduced is read from the replay itself, as work done: `pendingWeight` to
			// the end right after `open()` reads 0, because the prepare pass already stands at the end.
			const forwardAt = performance.now();
			expect(JSON.parse(prepared.present(options(run.events))).timeline.cursor).toBe(run.events);
			worstForwardMs = Math.max(worstForwardMs, performance.now() - forwardAt);
			mostForwardReduced = Math.max(mostForwardReduced, reducedEvents(prepared));
			moves++;
		}
		const held = checkpoints(prepared);
		prepared.close();
		const row = {
			label,
			events: run.events,
			artifactMiB: Math.round(run.bytes / MiB),
			prepareMs: Math.round(prepareMs),
			worstForwardMs: Math.round(worstForwardMs * 10) / 10,
			worstBackMs: Math.round(worstBackMs * 10) / 10,
			moves,
			mostBackReduced,
			mostForwardReduced,
			worstPendingWeightMiB: Math.round((worstPendingWeight / MiB) * 100) / 100,
			worstPendingWeight,
			heaviestEvent,
			checkpointCount: held.count,
			checkpointStride: held.stride,
			checkpointMiB: Math.round((held.bytes / MiB) * 100) / 100,
		};
		console.log(`R8_SEEK ${JSON.stringify(row)}`);
		fs.rmSync(run.dir, { recursive: true, force: true });
		return row;
	}

	it(
		"2,640,013 events unlimited and under the 1 GB cap, and 2,460,013: the stride holds and a backward seek reduces at most 16,000 events",
		async () => {
			const rows = [
				await table("anth-2.64m-unlimited", 220_000, 0),
				await table("anth-2.64m-cap-1gb", 220_000, 1024 * MiB),
				await table("sol-2.46m", 205_000, 0),
			];
			for (const row of rows) {
				expect(Number(row.mostBackReduced)).toBeLessThanOrEqual(BACK_EVENTS);
				// The forward move back to the end after each backward seek starts from the newest checkpoint at or
				// before the end, so it too reduces at most one stride of events. The control: those moves reduced
				// something, so the row read work that was done, not a replay that was already there.
				expect(Number(row.mostForwardReduced)).toBeGreaterThan(0);
				expect(Number(row.mostForwardReduced)).toBeLessThanOrEqual(BACK_EVENTS);
				// A backward seek reduces less than one stride of weight plus one event, from the newest checkpoint at
				// or before the cursor. The time each move took is printed in the row and decides nothing: a shared
				// runner's clock is no measure of the work a move does.
				expect(Number(row.worstPendingWeight)).toBeLessThan(CHECKPOINT_STRIDE + Number(row.heaviestEvent));
				// The budget pays for the distinct output and table records the checkpoints hold, which this run keeps
				// small: the stride never doubles, so a backward seek reduces at most one stride of events.
				expect(Number(row.checkpointStride)).toBe(CHECKPOINT_STRIDE);
				expect(Number(row.checkpointMiB) * MiB).toBeLessThanOrEqual(CHECKPOINT_BYTES);
				expect(Number(row.checkpointCount)).toBeGreaterThan(100);
			}
		},
		TIMEOUT_MS,
	);
});

describe("round 8: a move no stride can hold is made in slices", () => {
	it(
		"2,460,013 events of output-heavy lines fill the checkpoint budget, and every slice of a backward move reduces at most one slice's work",
		async () => {
			const run = await seal(loop(205_000, "x".repeat(768)));
			expect(run.events).toBeGreaterThan(2_400_000);
			const heaviestEvent = heaviestEventWeight(run.indexPath);
			const prepared = await ShellHistoryReplay.open(run.historyPath, run.indexPath);
			expect(prepared.prepared).toBe(true);
			prepared.present(options(run.events));
			const held = checkpoints(prepared);
			let worstSliceMs = 0;
			let mostSliceReduced = 0;
			let mostSliceWeight = 0;
			let mostSlices = 0;
			let shownBehind = 0;
			for (const cursor of backTargets(run.events)) {
				let slices = 0;
				for (;;) {
					const before = pending(prepared, cursor);
					const at = performance.now();
					const arrived = slice(prepared, cursor);
					worstSliceMs = Math.max(worstSliceMs, performance.now() - at);
					mostSliceReduced = Math.max(mostSliceReduced, reducedEvents(prepared));
					mostSliceWeight = Math.max(mostSliceWeight, reducedWeight(before, pending(prepared, cursor)));
					slices++;
					if (arrived) break;
					// While the move arrives the card shows the checkpoint before the cursor, never a later state.
					const shown = atCheckpoint(prepared, cursor).timeline.cursor;
					expect(shown).toBeLessThanOrEqual(cursor);
					shownBehind++;
				}
				mostSlices = Math.max(mostSlices, slices);
				expect(JSON.parse(prepared.present(options(cursor))).timeline.cursor).toBe(cursor);
				prepared.present(options(run.events));
			}
			// The state a sliced move reaches is the state one move reaches: a fresh replay's at the same cursor.
			const cursor = backTargets(run.events)[3];
			prepared.present(options(run.events));
			while (!slice(prepared, cursor));
			const sliced = prepared.present(options(cursor));
			prepared.close();
			const fresh = new ShellHistoryReplay(run.historyPath, run.indexPath);
			const forward = fresh.present(options(cursor));
			// Control: the comparison can fail. The same replay at another cursor presents differently.
			const elsewhere = fresh.present(options(cursor - 5_000));
			fresh.close();
			const row = {
				events: run.events,
				artifactMiB: Math.round(run.bytes / MiB),
				checkpointCount: held.count,
				checkpointStride: held.stride,
				checkpointMiB: Math.round((held.bytes / MiB) * 100) / 100,
				worstSliceMs: Math.round(worstSliceMs * 10) / 10,
				mostSliceReduced,
				mostSliceWeightMiB: Math.round((mostSliceWeight / MiB) * 100) / 100,
				mostSliceWeight,
				heaviestEvent,
				mostSlices,
				shownBehind,
			};
			console.log(`R8_SLICE ${JSON.stringify(row)}`);
			fs.rmSync(run.dir, { recursive: true, force: true });
			// The move is made in slices, each at most the card's events and its weight plus the one event that reaches
			// it. The time a slice took is printed in the row and decides nothing: a shared runner's clock is no measure
			// of the work a slice does ...
			expect(row.mostSliceReduced).toBeLessThanOrEqual(SLICE_EVENTS);
			expect(row.mostSliceWeight).toBeLessThan(SLICE_WEIGHT + heaviestEvent);
			expect(row.mostSlices).toBeGreaterThan(1);
			// ... because this run's output alone passes the budget: the checkpoints cannot keep the 2 MiB stride.
			expect(row.checkpointStride).toBeGreaterThan(CHECKPOINT_STRIDE);
			expect(row.checkpointMiB * MiB).toBeLessThanOrEqual(CHECKPOINT_BYTES);
			expect(row.shownBehind).toBeGreaterThan(0);
			expect(elsewhere).not.toBe(forward);
			expect(sliced).toBe(forward);
		},
		TIMEOUT_MS,
	);

	it(
		"the card never reduces a whole move on the render thread, prepared copy included",
		async () => {
			const command = loop(205_000, "x".repeat(768));
			const run = await seal(command);
			const snapshot = JSON.parse(run.live) as wire.ShellTrace;
			const header = JSON.parse(new ShellHistoryReplay(run.historyPath, run.indexPath).header()) as wire.ShellTrace;
			const stored = { ...snapshot, history: snapshot.history?.slice(-16) ?? [], seq: header.seq };
			const context: DescribeContext = {
				cols: 80,
				dark: true,
				reduceMotion: true,
				supports: () => true,
				feature: () => false,
			};
			const find = (node: NativeNode): wire.ShellVizPresentation | undefined => {
				if (node.k === "shell") return node.p?.presentation;
				for (const child of node.c ?? []) {
					const described = "k" in child ? child : child.describe?.(context);
					const found = described ? find(described) : undefined;
					if (found) return found;
				}
				return undefined;
			};
			let wake: (() => void) | undefined;
			const nextRender = () => {
				const { promise, resolve } = Promise.withResolvers<void>();
				wake = resolve;
				return promise;
			};
			const card = new ToolExecutionComponent(
				"bash",
				{ command },
				{
					useBuiltInRenderer: true,
					showImages: false,
					artifactPath: async url => (url === "artifact://2" ? run.indexPath : run.historyPath),
				},
				undefined,
				{
					requestRender() {
						wake?.();
					},
					requestComponentRender() {},
					resetDisplay() {},
				},
			);
			try {
				card.updateResult(
					{
						content: [{ type: "text", text: "lines" }],
						details: { trace: stored, traceArtifact: "artifact://1", traceIndex: "artifact://2" },
					},
					false,
				);
				card.shellVizAction("reset");
				// Wait for the load, then move to the end, which prepares the copy (as the round-7 row does): a backward
				// move on the prepared copy is the one this row measures.
				for (;;) {
					const next = nextRender();
					if (!(find(card.describe(context))?.message ?? "").includes("Loading")) break;
					await next;
				}
				const length = find(card.describe(context))?.timeline.length ?? 0;
				expect(length).toBeGreaterThan(2_400_000);
				card.shellVizAction(`seek:${length}`);
				for (;;) {
					const next = nextRender();
					const message = find(card.describe(context))?.message ?? "";
					if (!message.includes("Preparing") && !message.includes("Moving the replay")) break;
					await next;
				}
				expect(find(card.describe(context))?.timeline.cursor).toBe(length);
				let describes = 0;
				let worstMs = 0;
				let moving = 0;
				// The backward target farthest past its checkpoint, as a replay prepared the card's way weighs it: a move
				// there needs more than two slices of work, so a card that reduced it whole would block.
				const probe = await ShellHistoryReplay.open(run.historyPath, run.indexPath);
				probe.present(options(length));
				const candidates = Array.from({ length: 64 }, (_, i) => Math.floor((length * (i + 1)) / 65));
				const weights = candidates.map(cursor => probe.pendingWeight(cursor));
				probe.close();
				const heaviest = Math.max(...weights);
				const target = candidates[weights.indexOf(heaviest)];
				expect(heaviest).toBeGreaterThan(2 * SLICE_WEIGHT);
				const heaviestEvent = heaviestEventWeight(run.indexPath);
				// From here every reduction the card asks of a replay, its prepared copy included, is watched. One
				// render's work is what the replays reduced since the render before it, the wait between them included.
				const calls: RenderWork[] = [];
				const renders: RenderWork[] = [];
				const endRender = () => {
					const since = calls.splice(0);
					renders.push({
						events: since.reduce((sum, call) => sum + call.events, 0),
						weight: since.reduce((sum, call) => sum + call.weight, 0),
					});
				};
				const unwatch = watchRenderWork(calls);
				let shown: wire.ShellVizPresentation | undefined;
				try {
					let at = performance.now();
					card.shellVizAction(`seek:${target}`);
					shown = find(card.describe(context));
					worstMs = performance.now() - at;
					endRender();
					// Each slice the card leaves for later asks for the next render, which reduces it.
					while ((shown?.timeline.cursor ?? -1) !== target) {
						expect(shown?.message ?? "").toContain("Moving the replay");
						expect(shown?.timeline.cursor ?? Number.POSITIVE_INFINITY).toBeLessThan(target);
						moving++;
						expect(moving).toBeLessThan(500);
						await nextRender();
						at = performance.now();
						shown = find(card.describe(context));
						worstMs = Math.max(worstMs, performance.now() - at);
						endRender();
						describes++;
					}
				} finally {
					unwatch();
				}
				const mostRenderEvents = Math.max(...renders.map(render => render.events));
				const mostRenderWeight = Math.max(...renders.map(render => render.weight));
				const movedWeight = renders.reduce((sum, render) => sum + render.weight, 0);
				console.log(
					`R8_CARD ${JSON.stringify({
						length,
						target,
						heaviestMiB: Math.round((heaviest / MiB) * 100) / 100,
						describes,
						moving,
						renders: renders.length,
						mostRenderEvents,
						mostRenderWeightMiB: Math.round((mostRenderWeight / MiB) * 100) / 100,
						mostRenderWeight,
						movedWeight,
						heaviestEvent,
						worstMs: Math.round(worstMs * 10) / 10,
					})}`,
				);
				// Control: the watch sees the card's reductions. The renders together reduced the whole move, as much
				// weight as a replay prepared the card's way measured for it; a watch that saw nothing reads 0 here.
				expect(movedWeight).toBeGreaterThanOrEqual(heaviest);
				// No render reduces more than one slice: the card's events, and its weight plus the one event that reaches
				// it. The time a render took is printed in the row and decides nothing: a shared runner's clock is no
				// measure of the work a render does.
				expect(mostRenderEvents).toBeLessThanOrEqual(SLICE_EVENTS);
				expect(mostRenderWeight).toBeLessThan(SLICE_WEIGHT + heaviestEvent);
				expect(moving).toBeGreaterThan(0);
				expect(shown?.timeline.cursor).toBe(target);
			} finally {
				card.dispose();
				fs.rmSync(run.dir, { recursive: true, force: true });
			}
		},
		TIMEOUT_MS,
	);
});

describe("round 10: the replay's budget binds per paint, and a failed preparation shows the damage", () => {
	it(
		"a host that coalesces paint requests gets at most one budget of replay work per paint, and the move arrives",
		async () => {
			const command = loop(55_000, "x".repeat(768));
			const run = await seal(command);
			const snapshot = JSON.parse(run.live) as wire.ShellTrace;
			const header = JSON.parse(new ShellHistoryReplay(run.historyPath, run.indexPath).header()) as wire.ShellTrace;
			const stored = { ...snapshot, history: snapshot.history?.slice(-16) ?? [], seq: header.seq };
			const context: DescribeContext = {
				cols: 80,
				dark: true,
				reduceMotion: true,
				supports: () => true,
				feature: () => false,
			};
			const find = (node: NativeNode): wire.ShellVizPresentation | undefined => {
				if (node.k === "shell") return node.p?.presentation;
				for (const child of node.c ?? []) {
					const described = "k" in child ? child : child.describe?.(context);
					const found = described ? find(described) : undefined;
					if (found) return found;
				}
				return undefined;
			};
			let wake: (() => void) | undefined;
			const nextRender = () => {
				const { promise, resolve } = Promise.withResolvers<void>();
				wake = resolve;
				return promise;
			};
			const card = new ToolExecutionComponent(
				"bash",
				{ command },
				{
					useBuiltInRenderer: true,
					showImages: false,
					artifactPath: async url => (url === "artifact://2" ? run.indexPath : run.historyPath),
				},
				undefined,
				{
					requestRender() {
						wake?.();
					},
					requestComponentRender() {},
					resetDisplay() {},
				},
			);
			try {
				card.updateResult(
					{
						content: [{ type: "text", text: "lines" }],
						details: { trace: stored, traceArtifact: "artifact://1", traceIndex: "artifact://2" },
					},
					false,
				);
				card.shellVizAction("reset");
				// Wait for the load, then move to the end, which prepares the copy: a backward move on the prepared copy
				// is the one this row measures.
				for (;;) {
					const next = nextRender();
					if (!(find(card.describe(context))?.message ?? "").includes("Loading")) break;
					await next;
				}
				const length = find(card.describe(context))?.timeline.length ?? 0;
				expect(length).toBeGreaterThan(600_000);
				card.shellVizAction(`seek:${length}`);
				for (;;) {
					const next = nextRender();
					const message = find(card.describe(context))?.message ?? "";
					if (!message.includes("Preparing") && !message.includes("Moving the replay")) break;
					await next;
				}
				expect(find(card.describe(context))?.timeline.cursor).toBe(length);
				// The backward target farthest past its checkpoint: a move there needs more than two budgets of work, so
				// a card that let the timers between two paints reduce it would put it all in one paint.
				const probe = await ShellHistoryReplay.open(run.historyPath, run.indexPath);
				probe.present(options(length));
				const candidates = Array.from({ length: 64 }, (_, i) => Math.floor((length * (i + 1)) / 65));
				const weights = candidates.map(cursor => probe.pendingWeight(cursor));
				probe.close();
				const heaviest = Math.max(...weights);
				const target = candidates[weights.indexOf(heaviest)];
				expect(heaviest).toBeGreaterThan(2 * SLICE_WEIGHT);
				const heaviestEvent = heaviestEventWeight(run.indexPath);
				// Three more targets, each farther past its checkpoint than one budget reaches: seeks to them between two
				// paints (a key held on a terminal that coalesces its paints) share that paint's budget.
				const farther = candidates
					.map((cursor, at) => ({ cursor, weight: weights[at] }))
					.filter(({ cursor }) => cursor !== target)
					.sort((a, b) => b.weight - a.weight)
					.slice(0, 3);
				expect(farther.map(({ weight }) => weight > SLICE_WEIGHT)).toEqual([true, true, true]);
				// One paint's work is what the replays reduced since the paint before it, every timer between them
				// included, and the calls the card made of them meanwhile.
				const calls: RenderWork[] = [];
				const paints: (RenderWork & { calls: number })[] = [];
				const endPaint = () => {
					const since = calls.splice(0);
					paints.push({
						events: since.reduce((sum, call) => sum + call.events, 0),
						weight: since.reduce((sum, call) => sum + call.weight, 0),
						calls: since.length,
					});
				};
				const unwatch = watchRenderWork(calls);
				let shown: wire.ShellVizPresentation | undefined;
				let arrived: number | undefined;
				vi.useFakeTimers();
				try {
					card.shellVizAction(`seek:${target}`);
					shown = find(card.describe(context));
					endPaint();
					expect(shown?.message).toContain("Moving the replay");
					// The host holds each paint request while a whole second of the card's timers runs, then paints once.
					while ((shown?.timeline.cursor ?? -1) !== target && paints.length < 500) {
						vi.advanceTimersByTime(1_000);
						shown = find(card.describe(context));
						endPaint();
					}
					arrived = shown?.timeline.cursor;
					for (const { cursor } of farther) card.shellVizAction(`seek:${cursor}`);
					find(card.describe(context));
					endPaint();
				} finally {
					unwatch();
					vi.useRealTimers();
				}
				const seeksPaint = paints[paints.length - 1];
				const mostPaintEvents = Math.max(...paints.map(paint => paint.events));
				const mostPaintWeight = Math.max(...paints.map(paint => paint.weight));
				const mostPaintCalls = Math.max(...paints.map(paint => paint.calls));
				const movedWeight = paints.reduce((sum, paint) => sum + paint.weight, 0);
				console.log(
					`R10_COALESCED ${JSON.stringify({
						length,
						target,
						heaviestMiB: Math.round((heaviest / MiB) * 100) / 100,
						farther,
						paints: paints.length,
						firstPaintEvents: paints[0]?.events,
						secondPaintEvents: paints[1]?.events,
						seeksPaint,
						mostPaintEvents,
						mostPaintWeight,
						mostPaintCalls,
						movedWeight,
						heaviestEvent,
						arrived,
					})}`,
				);
				// Controls: the watch sees the card's work. The paints together reduced the whole move, as much weight as
				// a replay prepared the card's way measured for it, and the seeks did work before their paint; a watch
				// that saw nothing reads 0 in both.
				expect(movedWeight).toBeGreaterThanOrEqual(heaviest);
				expect(seeksPaint?.events ?? 0).toBeGreaterThan(0);
				// No paint draws more than one budget: its events, and its weight plus the one event that reaches it.
				expect(mostPaintEvents).toBeLessThanOrEqual(SLICE_EVENTS);
				expect(mostPaintWeight).toBeLessThan(SLICE_WEIGHT + heaviestEvent);
				// Between two paints the card asks its replay for a presentation a few times, not once per timer turn.
				expect(mostPaintCalls).toBeLessThanOrEqual(8);
				// And the move still arrives, one budget per paint.
				expect(arrived).toBe(target);
			} finally {
				card.dispose();
				fs.rmSync(run.dir, { recursive: true, force: true });
			}
		},
		TIMEOUT_MS,
	);

	it(
		"a failed preparation asks the host to repaint a waiting seek, which goes on, named, and falls back to the preview at the damage",
		async () => {
			const command = loop(12_000, "x".repeat(850));
			const run = await seal(command);
			const stored = JSON.parse(run.live) as wire.ShellTrace;
			const previewLength = stored.history?.length ?? 0;
			// The index still describes the file; the event bytes halfway through the history are garbage.
			const damaged = path.join(run.dir, "damaged-events.json");
			fs.copyFileSync(run.historyPath, damaged);
			const index = fs.readFileSync(run.indexPath);
			const offset = Number(index.readBigUInt64LE(Math.floor(run.events / 2) * 32));
			const fd = fs.openSync(damaged, "r+");
			try {
				fs.writeSync(fd, Buffer.from("#####"), 0, 5, offset);
			} finally {
				fs.closeSync(fd);
			}
			const context: DescribeContext = {
				cols: 80,
				dark: true,
				reduceMotion: true,
				supports: () => true,
				feature: () => false,
			};
			const find = (node: NativeNode): wire.ShellVizPresentation | undefined => {
				if (node.k === "shell") return node.p?.presentation;
				for (const child of node.c ?? []) {
					const described = "k" in child ? child : child.describe?.(context);
					const found = described ? find(described) : undefined;
					if (found) return found;
				}
				return undefined;
			};
			// The preparation off the render thread waits for the gate, then runs the native open, whose rejection
			// this row records.
			const gate = Promise.withResolvers<void>();
			const started = Promise.withResolvers<void>();
			const ended = Promise.withResolvers<void>();
			let nativeError = "";
			let requests = 0;
			const nativeOpen = ShellHistoryReplay.open.bind(ShellHistoryReplay);
			const open = vi.spyOn(ShellHistoryReplay, "open").mockImplementation(async (...args) => {
				started.resolve();
				await gate.promise;
				try {
					return await nativeOpen(...args);
				} catch (error) {
					nativeError = String(error);
					throw error;
				} finally {
					ended.resolve();
				}
			});
			const card = new ToolExecutionComponent(
				"bash",
				{ command },
				{
					useBuiltInRenderer: true,
					showImages: false,
					artifactPath: async url => (url === "artifact://2" ? run.indexPath : damaged),
				},
				undefined,
				{
					requestRender() {
						requests++;
					},
					requestComponentRender() {},
					resetDisplay() {},
				},
			);
			const describeCard = () => find(card.describe(context));
			try {
				card.updateResult(
					{
						content: [{ type: "text", text: "lines" }],
						details: { trace: stored, traceArtifact: "artifact://1", traceIndex: "artifact://2" },
					},
					false,
				);
				card.shellVizAction("reset");
				await started.promise;
				expect(describeCard()?.timeline.length).toBe(run.events);
				card.shellVizAction(`seek:${run.events}`);
				// Control: the seek waits for the prepared copy, so nothing but that copy's answer can wake the card.
				expect(describeCard()?.message).toContain("Preparing the replay");
				const requestedBefore = requests;
				vi.useFakeTimers();
				try {
					gate.resolve();
					await ended.promise;
					for (let turn = 0; turn < 20; turn++) await Promise.resolve();
					// Control: the native preparation itself rejected, naming the damaged file.
					expect(nativeError).toContain("damaged-events.json");
					const notified = requests > requestedBefore;
					// Paint only once the card asked for it, as a quiet terminal does: the seek goes on over the
					// render-thread copy, a budget per paint, until it reaches the damage.
					let first: wire.ShellVizPresentation | undefined;
					let shown: wire.ShellVizPresentation | undefined;
					let paints = 0;
					if (notified) {
						first = describeCard();
						for (; paints < 400; paints++) {
							shown = describeCard();
							if (shown?.timeline.length === previewLength) break;
							vi.advanceTimersByTime(1);
						}
					}
					console.log(
						`R10_PREPARE ${JSON.stringify({
							nativeError,
							notified,
							previewLength,
							paints,
							first: { length: first?.timeline.length, message: first?.message },
							length: shown?.timeline.length,
							cursor: shown?.timeline.cursor,
							message: shown?.message,
						})}`,
					);
					expect({
						notified,
						whole: first?.timeline.length === run.events,
						namedFirst: first?.message?.includes("The trace artifact is damaged:") ?? false,
						waiting: first?.message?.includes("Preparing the replay") ?? true,
						preview: shown?.timeline.length === previewLength,
						namedDamage: shown?.message?.includes("The trace artifact is damaged:") ?? false,
					}).toEqual({
						notified: true,
						whole: true,
						namedFirst: true,
						waiting: false,
						preview: true,
						namedDamage: true,
					});
				} finally {
					vi.useRealTimers();
				}
			} finally {
				card.dispose();
				gate.resolve();
				open.mockRestore();
				fs.rmSync(run.dir, { recursive: true, force: true });
			}
		},
		TIMEOUT_MS,
	);
});
