import { RunTrace, ShellHistoryReplay, ShellVisualization, type ShellVizOptions } from "@oh-my-pi/pi-natives";
import { logger } from "@oh-my-pi/pi-utils";
import {
	isShellTrace,
	type ShellTrace,
	type ShellVizPreferences,
	type ShellVizPresentation,
	type ShellVizRow,
	type ShellVizSegment,
	type ShellVizWatch,
	shellTraceReplayNotice,
} from "@oh-my-pi/pi-wire";

/** Native live-run or restored-trace owner; the UI never holds shell syntax. */
export type ShellVisualizationSource = RunTrace | ShellVisualization;
/** Each snapshot's native owner; `null` marks one the engine rejected, so it is not restored again per paint. */
const visualizations = new WeakMap<ShellTrace, ShellVisualizationSource | null>();

/** Bind the immutable snapshot before publishing it; live paints borrow the actual run. */
export function attachShellTrace(snapshot: ShellTrace, trace: RunTrace): void {
	visualizations.set(snapshot, trace);
}

/**
 * Unbind `snapshot` from its run once the run settled: the run's native journal then dies with its `RunTrace`
 * instead of living as long as the snapshot (a tool result keeps its snapshot for the conversation's life). A later
 * paint restores the snapshot like any historical trace ({@link shellVisualization}).
 */
export function detachShellTrace(snapshot: ShellTrace): void {
	visualizations.delete(snapshot);
}

/**
 * Historical traces restore their canonical native archive only once per snapshot.
 * `undefined` when the engine rejects the snapshot (e.g. a `tool_result` hook rewrote
 * `script`); callers then render the plain command and output.
 */
export function shellVisualization(snapshot: ShellTrace): ShellVisualizationSource | undefined {
	let visualization = visualizations.get(snapshot);
	if (visualization === undefined) {
		try {
			visualization = new ShellVisualization(JSON.stringify(snapshot));
		} catch (error) {
			logger.warn("Stored shell trace cannot be restored; rendering without visualization", {
				error: error instanceof Error ? error.message : String(error),
			});
			visualization = null;
		}
		visualizations.set(snapshot, visualization);
	}
	return visualization ?? undefined;
}

/** Python-like Pseudo, all layers enabled, one pane, live, paused, normal speed. */
export function defaultShellVizPreferences(): ShellVizPreferences {
	return {
		view: "pseudo",
		layers: { color: true, inline: true, idioms: true, effects: true, unwrap: true },
		split: false,
		playing: false,
		speed: 1,
		expandedNodes: [],
	};
}

/** Render through native ownership; an explicit replay cursor never uses the normal output sink. */
export function readShellPresentation(
	source: ShellVisualizationSource,
	preferences: ShellVizPreferences,
	snapshot?: ShellTrace,
	output?: string,
): ShellVizPresentation {
	const options: ShellVizOptions = {
		...preferences,
		cursorSeq: preferences.cursor === undefined ? undefined : snapshot?.history?.[preferences.cursor - 1]?.seq,
	};
	const presentation = decodeShellPresentation(source.present(options));
	if (preferences.cursor === undefined && output !== undefined) presentation.output = output;
	return presentation;
}

/**
 * A settled run's whole history, replayed from its sealed trace artifact through the artifact's seek index: the native
 * source reads events and output from disk a page at a time, so no JS heap holds the history.
 */
export interface ShellHistory {
	readonly source: ShellHistoryReplay;
	/**
	 * What the replay of the artifact leaves out ({@link shellTraceReplayNotice} of its header). A sealed artifact holds
	 * the run from its first event (`fromStart`): it never starts mid-trace, and the events it dropped at its size limit
	 * after its head read as a skip. A pre-index artifact (one JSON trace, saved before seek indexes, whose index was
	 * rebuilt) is read as the trace it is, which may start mid-run.
	 */
	readonly notice: string | undefined;
}

/**
 * Why the trace artifact cannot be replayed: its bytes do not read as a trace (`damaged`: the same bytes fail the same
 * way on every read), or the system refused the read (`unreadable`: an OS error, such as no free file handles or no
 * such file, which another open may not meet).
 */
export type ShellHistoryFault =
	| { readonly kind: "damaged"; readonly damage: string }
	| { readonly kind: "unreadable"; readonly error: string };

/** What opening the trace artifact a stored preview names found. */
export type ShellHistoryOpening =
	/** It holds the run the preview shows. */
	| { readonly kind: "opened"; readonly history: ShellHistory }
	/** It holds another run (another script or last revision): the replay keeps the preview. */
	| { readonly kind: "other-run" }
	/** It or its index cannot be read, and why. */
	| ShellHistoryFault;

function errorText(error: unknown): string {
	return error instanceof Error ? error.message : String(error);
}

/**
 * The native reader's error as a fault, by its `code`, never its message: a file name can hold any text. The reader
 * throws a `ShellTraceError` whose `code` is `TRACE_UNREADABLE` when the system refused a read (an OS error, such as no
 * free file handles or no such file); any other error, `TRACE_DAMAGED` included, is damage.
 */
export function shellHistoryFault(error: unknown): ShellHistoryFault {
	const text = errorText(error);
	const code = typeof error === "object" && error !== null ? (error as { code?: unknown }).code : undefined;
	return code === "TRACE_UNREADABLE" ? { kind: "unreadable", error: text } : { kind: "damaged", damage: text };
}

/** `source` when its header is the run `stored` previews (same script, same last revision); closes it otherwise. */
function checkedShellHistory(source: ShellHistoryReplay, stored: ShellTrace, historyPath: string): ShellHistoryOpening {
	let header: unknown;
	try {
		header = JSON.parse(source.header());
	} catch (error) {
		source.close();
		return { kind: "damaged", damage: `its trailer cannot be read: ${errorText(error)}` };
	}
	if (!isShellTrace(header)) {
		source.close();
		return { kind: "damaged", damage: "its trailer is not a shell trace" };
	}
	if (header.script === stored.script && header.seq === stored.seq) {
		const preIndex = source.indexRebuilt?.startsWith("pre-index") === true;
		const notice = shellTraceReplayNotice(header, preIndex ? undefined : { fromStart: true });
		return { kind: "opened", history: { source, notice } };
	}
	logger.warn("Trace artifact holds another run; the replay keeps the preview", { historyPath });
	source.close();
	return { kind: "other-run" };
}

/**
 * Open the sealed trace artifact at `historyPath` through its seek index at `indexPath`, on this thread: the native
 * reader checks every index record and reads no event. A fault when either file is unreadable or malformed (an index
 * {@link rebuildShellHistory} can rebuild, or an artifact that is not a whole trace).
 */
export function readShellHistory(historyPath: string, indexPath: string, stored: ShellTrace): ShellHistoryOpening {
	let source: ShellHistoryReplay;
	try {
		source = new ShellHistoryReplay(historyPath, indexPath);
	} catch (error) {
		logger.debug("Trace artifact cannot be opened through its index", { historyPath, error: errorText(error) });
		return shellHistoryFault(error);
	}
	return checkedShellHistory(source, stored, historyPath);
}

/**
 * Open the trace artifact at `historyPath` off the JS thread: when its seek index is absent (`indexPath` null, as for
 * a result saved before seek indexes), empty or damaged, or the artifact is a pre-index trace, one streaming pass over
 * the artifact rebuilds the index. Never rejects: a fault names why the artifact cannot be replayed.
 */
export async function rebuildShellHistory(
	historyPath: string,
	indexPath: string | null,
	stored: ShellTrace,
): Promise<ShellHistoryOpening> {
	let source: ShellHistoryReplay;
	try {
		source = await ShellHistoryReplay.open(historyPath, indexPath);
	} catch (error) {
		logger.warn("Trace artifact cannot be replayed", { historyPath, error: errorText(error) });
		return shellHistoryFault(error);
	}
	return checkedShellHistory(source, stored, historyPath);
}

/**
 * {@link readShellHistory}: the whole history when the artifact opens through its index and holds the run `stored`
 * previews, else `undefined` (the replay then keeps the preview).
 */
export function openShellHistory(historyPath: string, indexPath: string, stored: ShellTrace): ShellHistory | undefined {
	const opened = readShellHistory(historyPath, indexPath, stored);
	return opened.kind === "opened" ? opened.history : undefined;
}

/**
 * What a replay may still reduce before the host paints again: event weight (JSON bytes plus 64 each, as
 * `pendingWeight` measures) and events. {@link readShellHistoryPresentation} takes what it reduces off it.
 */
export interface ShellReplayWork {
	weight: number;
	events: number;
}

/**
 * Render a whole history's replay; the cursor counts the artifact's events. With no cursor `output` replaces the
 * native output, as {@link readShellPresentation} does.
 *
 * `work` bounds what the call reduces, and the call takes what it reduced off it: the replay reduces toward the cursor
 * (the end, with none) by at most what `work` has left, nothing once it is spent, and until it arrives this renders
 * the checkpoint before it instead, whose `timeline.cursor` is the checkpoint's. A caller that must not block for a
 * whole move passes the same `work` to every call until its next paint, gives it a new budget then, and calls this
 * again until the presentation stands at the cursor it asked for. Without `work` one call reduces whatever the cursor
 * needs.
 */
export function readShellHistoryPresentation(
	source: ShellHistoryReplay,
	preferences: ShellVizPreferences,
	output?: string,
	work?: ShellReplayWork,
): ShellVizPresentation {
	const cursor = preferences.cursor ?? source.length;
	let arrived = true;
	if (work) {
		const before = source.pendingWeight(cursor);
		if (before > 0 && (work.weight <= 0 || work.events <= 0)) arrived = false;
		else if (before > 0) {
			// `reduceToward` reduces one event at least, so the weight it takes can pass what was left by that event.
			arrived = source.reduceToward(cursor, work.weight, work.events);
			work.events -= source.reduced;
			work.weight -= Math.max(before - source.pendingWeight(cursor), 0);
		}
	}
	const presentation = decodeShellPresentation(
		arrived ? source.present({ ...preferences }) : source.presentCheckpoint({ ...preferences, cursor }),
	);
	if (arrived && preferences.cursor === undefined && output !== undefined) presentation.output = output;
	return presentation;
}

function record(value: unknown): value is Record<string, unknown> {
	return typeof value === "object" && value !== null && !Array.isArray(value);
}
function finite(value: unknown): value is number {
	return typeof value === "number" && Number.isFinite(value);
}
function string(value: unknown): value is string {
	return typeof value === "string";
}
function boolean(value: unknown): value is boolean {
	return typeof value === "boolean";
}
/** Node keys are opaque; validation must never invent or reinterpret engine identity. */
export function isShellVizNode(value: unknown): value is string {
	return typeof value === "string" && /^(0|[1-9][0-9]*):(0|[1-9][0-9]*):(0|[1-9][0-9]*)$/.test(value);
}
function optional(value: Record<string, unknown>, key: string, valid: (value: unknown) => boolean): boolean {
	return value[key] === undefined || valid(value[key]);
}
function range(value: unknown): boolean {
	return Array.isArray(value) && value.length === 2 && value.every(finite) && value[0] >= 0 && value[1] >= value[0];
}
function state(value: unknown): boolean {
	return value === "pending" || value === "running" || value === "ok" || value === "fail" || value === "skipped";
}
function preferences(value: unknown): value is ShellVizPreferences {
	if (!record(value) || !record(value.layers)) return false;
	const layers = value.layers;
	return (
		(value.view === "raw" || value.view === "pseudo") &&
		["color", "inline", "idioms", "effects", "unwrap"].every(key => boolean(layers[key])) &&
		boolean(value.split) &&
		boolean(value.playing) &&
		finite(value.speed) &&
		optional(value, "cursor", finite) &&
		optional(value, "selectedNode", isShellVizNode) &&
		Array.isArray(value.expandedNodes) &&
		value.expandedNodes.every(isShellVizNode)
	);
}
function watch(value: unknown): value is ShellVizWatch {
	return (
		record(value) &&
		string(value.name) &&
		string(value.value) &&
		optional(value, "fullLength", finite) &&
		optional(value, "scope", string) &&
		optional(value, "scopeId", string) &&
		optional(value, "node", isShellVizNode) &&
		optional(value, "range", range) &&
		optional(value, "setterSeq", finite)
	);
}
function segment(value: unknown): value is ShellVizSegment {
	return (
		record(value) &&
		string(value.text) &&
		optional(value, "active", boolean) &&
		optional(value, "state", state) &&
		optional(value, "executedAtNs", finite) &&
		optional(value, "executionSeq", finite) &&
		optional(value, "style", string) &&
		optional(value, "node", isShellVizNode) &&
		optional(value, "executionNode", isShellVizNode) &&
		optional(value, "range", range) &&
		optional(value, "tip", string) &&
		optional(value, "expanded", string) &&
		optional(value, "language", string)
	);
}
function row(value: unknown): value is ShellVizRow {
	return (
		record(value) &&
		string(value.id) &&
		finite(value.depth) &&
		optional(value, "node", isShellVizNode) &&
		optional(value, "range", range) &&
		optional(value, "active", boolean) &&
		optional(value, "state", state) &&
		optional(value, "role", role => ["stmt", "head", "mid", "tail", "raw", "document"].includes(String(role))) &&
		Array.isArray(value.segments) &&
		value.segments.every(segment) &&
		Array.isArray(value.effects) &&
		value.effects.every(
			effect =>
				record(effect) &&
				["network", "write", "destructive", "secret", "privilege", "background"].includes(String(effect.kind)) &&
				string(effect.glyph) &&
				string(effect.label) &&
				string(effect.why),
		) &&
		optional(value, "executedAtNs", finite) &&
		optional(value, "executionSeq", finite) &&
		optional(value, "meta", string) &&
		optional(value, "detail", string) &&
		optional(value, "annotations", annotations => Array.isArray(annotations) && annotations.every(watch))
	);
}
function presentation(value: unknown): value is ShellVizPresentation {
	if (!record(value) || !record(value.timeline)) return false;
	const timeline = value.timeline;
	return (
		preferences(value.preferences) &&
		Array.isArray(value.rows) &&
		value.rows.every(row) &&
		Array.isArray(value.original) &&
		value.original.every(row) &&
		string(value.output) &&
		optional(value, "running", boolean) &&
		boolean(value.executing) &&
		Array.isArray(value.watches) &&
		value.watches.every(watch) &&
		["length", "cursor", "elapsedNs", "durationNs"].every(key => finite(timeline[key])) &&
		optional(timeline, "trimmed", boolean) &&
		optional(value, "message", string)
	);
}

/** Decode semantic display data, never shell syntax or execution state. */
export function decodeShellPresentation(json: string): ShellVizPresentation {
	const value: unknown = JSON.parse(json);
	if (!presentation(value)) throw new Error("Native shell returned an invalid visualization presentation");
	return value;
}
