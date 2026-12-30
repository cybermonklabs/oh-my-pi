/**
 * `ShellTrace`: the live model of one embedded-shell run, produced by pi-shell's
 * `RunTrace` (`crates/pi-shell/src/bash/trace.rs`), polled over napi, carried in
 * the bash tool's `details.trace`, and forwarded verbatim to Tern as the `shell`
 * node's props. Every offset is a BYTE offset; UIs convert bytes to characters
 * when the script is not ASCII. Fields at their default are omitted.
 */

/**
 * Bytes a run produced (expansions, assignments, eval bodies, diagnostics):
 * a string when they are UTF-8, else the raw byte values. Nothing is replaced,
 * so values and byte offsets stay exactly what the engine recorded.
 */
export type ShellTraceBytes = string | number[];

/** NodeKind of the engine's AST, snake_case. `assign` and `word` are not statements. */
export type ShellTraceNodeKind =
	| "and_or"
	| "pipeline"
	| "simple"
	| "brace"
	| "subshell"
	| "if"
	| "while"
	| "until"
	| "for"
	| "arith_for"
	| "select"
	| "case"
	| "arith"
	| "cond"
	| "func_def"
	| "coproc"
	| "assign"
	| "word";

/** How the engine resolved a simple command's name. */
export type ShellTraceResolved =
	| "function"
	| "intrinsic"
	| "tool"
	| "native"
	| "device"
	| "self_shell"
	| "external"
	| "not_found"
	| "none";

/** Derived at snapshot time (contract §3); always present. */
export type ShellTraceState = "pending" | "running" | "ok" | "fail" | "skipped";

export interface ShellTraceRedir {
	fd: number;
	op: string;
	target: ShellTraceBytes;
}

export interface ShellTraceDiag {
	code: string;
	message: ShellTraceBytes;
}

/** One AST node of a unit; the unit's `nodes` index is the AstNodeId. */
export interface ShellTraceNode {
	k: ShellTraceNodeKind;
	/** Byte span relative to the unit source. */
	lo: number;
	hi: number;
	/** Parent node id; absent for the root. */
	p?: number;
	state: ShellTraceState;
	/** CmdStart count. */
	runs?: number;
	/** CmdStart − CmdEnd. */
	live?: number;
	/** Status of the last CmdEnd. */
	st?: number;
	/** CmdEnds with a non-zero status. */
	fails?: number;
	/** Sum of `dur_ns` over the ended runs. */
	ns?: number;
	/** `t_ns` of the last CmdStart, relative to RunStart. */
	at?: number;
	/** Last CmdExpanded argv (each arg ≤ 256 bytes, ≤ 64 args). */
	argv?: ShellTraceBytes[];
	/** The full argv length when `argv` was cut. */
	argc?: number;
	/** Last CmdExpanded assigns. */
	env?: [ShellTraceBytes, ShellTraceBytes][];
	res?: ShellTraceResolved;
	redirs?: ShellTraceRedir[];
	/** Pipestatus of the last CmdEnd. */
	pipe?: number[];
	/** Last IterStart n. */
	iter?: number;
	/** LoopEnd iterations. */
	iters?: number;
	/** Last Branch decision. */
	taken?: boolean;
	/** A Background event named this node. */
	bg?: boolean;
	/** Last Spawn pid. */
	pid?: number;
	/** Actual last command completion timestamp and trace revision. */
	end_ns?: number;
	end_seq?: number;
}

/** One compiled unit (a top-level command, or an eval/function body). */
export interface ShellTraceUnit {
	/** Byte offset of the unit inside `script`; absent when the unit is not part of the script. */
	at?: number;
	/** 1-based script line. */
	line: number;
	/** Exact UTF-8 source byte length, including heredocs; absent in older traces. */
	bytes?: number;
	/** The unit's source; present only for unlocated units (an eval or function body). */
	source?: ShellTraceBytes;
	/** Opaque canonical native syntax archive. Only pi-shell may interpret it. */
	syntax?: unknown;
	/** Compiler-known wrapper bytes removed from this unit's displayed source. */
	projection?: number;
	/** Script a callout (`timeout`, `git`, `xargs`, …) ran for its operands; its calling command stands for it. */
	callout?: boolean;
	/**
	 * Cut at the trace's limit on unit bytes after the trace kept it: no source, nodes or syntax, and counted in
	 * {@link ShellTrace.unitsDropped}. A replay draws it as dropped there, and its commands without source.
	 */
	cut?: boolean;
	nodes: ShellTraceNode[];
}

/** Exact output/execution identity; repeated visits to one node have distinct seq values. */
export interface ShellTraceCommandTag {
	/** Actual engine field: descendant vprocs without a root run queue use 0.
	 * Do not reject those tags; capture generation and explicit fork events
	 * establish run ownership, while vpid/seq distinguish the producer. */
	run: number;
	vpid: number;
	seq: number;
}

/** Proven byte fragment of a decoded scalar spanning different producers.
 * The containing Output has no single primary producer; these at-most-four
 * bytes retain the exact contributing executions without guessing ownership. */
export interface ShellTraceOutputContributor {
	t_ns: number;
	bytes: number[];
	command?: ShellTraceCommandTag;
	vpid?: number;
	u?: number;
	n?: number;
}

/** Bounded replay journal entry. Missing u/n explicitly means unknown attribution. */
export interface ShellTraceHistoryEvent {
	/** Trace revision, including coalesced output growth. */
	seq: number;
	/** Measured monotonic engine/host nanoseconds since RunStart, like node.at. */
	t_ns: number;
	/** Original engine event sequence; absent for Output callbacks. */
	event_seq?: number;
	/** Zero-based actual minimizer segment submission; lifecycle entries remain real engine events. */
	segment?: number;
	/** The last real root RunEnd finalized the entire logical segmented call. */
	logicalEnd?: boolean;
	/** Actual host outcome after output/close draining, without replacing engine status. */
	logicalStatus?: number;
	/** Actual emitting vproc, present on semantic entries even without a command tag. */
	vpid?: number;
	kind:
		| "CmdStart"
		| "CmdExpanded"
		| "CmdEnd"
		| "Pipeline"
		| "Branch"
		| "IterStart"
		| "LoopEnd"
		| "Background"
		| "FuncEnter"
		| "FuncExit"
		| "Assign"
		| "RunStart"
		| "RunEnd"
		| "Output"
		| "Diag"
		| "Exit"
		| "ErrExit"
		| "Spawn";
	u?: number;
	n?: number;
	command?: ShellTraceCommandTag;
	status?: number;
	dur_ns?: number;
	pipestatus?: number[];
	argv?: ShellTraceBytes[];
	assigns?: [ShellTraceBytes, ShellTraceBytes][];
	resolved?: ShellTraceResolved;
	redirs?: ShellTraceRedir[];
	name?: ShellTraceBytes;
	value?: ShellTraceBytes;
	full_len?: number;
	scope?: string;
	iteration?: number;
	iterations?: number;
	taken?: boolean;
	construct?: string;
	/** `Output` text is always a string (undecodable bytes arrive as U+FFFD); `Diag` text is run bytes. */
	text?: ShellTraceBytes;
	contributors?: ShellTraceOutputContributor[];
	/** Final visible capture descriptor; merged stderr uses stdout's descriptor. */
	fd?: number;
	pid?: number;
}

/**
 * A retention limit of the native replay journal: its records, its visible output bytes, its payload bytes, or the
 * bytes of event JSON the run's trace artifact takes.
 */
export type ShellTraceHistoryLimit = "events" | "outputBytes" | "bytes" | "artifactBytes";

/**
 * An exact event count or limit: a decimal string of an unsigned 64-bit value. A trace written before counts were
 * strings carries a safe-integer number instead.
 */
export type ShellTraceCount = string | number;

/** Records the native journal lost for good, oldest first, while it was over one limit. */
export interface ShellTraceHistoryDrop {
	limit: ShellTraceHistoryLimit;
	/** The limit's value when the records were lost: records for `events`, bytes otherwise. */
	max: ShellTraceCount;
	/** How many records it lost. */
	events: ShellTraceCount;
	/**
	 * Only on an `artifactBytes` drop: decimal count of the events the trace artifact keeps before the ones it lost
	 * (its head). `"0"`, or absent in an artifact written before this field, when the loss comes before the artifact's
	 * first event.
	 */
	after?: string;
}

export interface ShellTrace {
	v: 1;
	/** Semantic/output revision, including assignments/coalesced bytes; monotonic poll key. */
	seq: number;
	/** Root RunEnd status; absent while running. */
	status?: number;
	/** Actual root vproc, even if history trimming removed its RunStart. */
	rootVpid?: number;
	/** Run clock (ns since RunStart) at the last folded event. */
	t_ns: number;
	/** The command text given at construction. */
	script: string;
	/** Compiled units, in announce order. */
	units: ShellTraceUnit[];
	/** Newest ≤20,000 semantic/output records, ≤2 MiB visible output and ≤8 MiB retained payload.
	 * Adjacent output from the same execution may coalesce; its seq changes
	 * when text grows. Consumers must replace the full journal on revision. */
	history?: ShellTraceHistoryEvent[];
	/** True when any replay record or output byte was evicted. */
	historyTruncated?: boolean;
	/**
	 * Decimal count of the processes and runs the trace's lineage tables dropped: the ones evicted when a table was
	 * full, and the ones those started after. Their later events are not in {@link history}; {@link lineageEventsDropped}
	 * counts them. Absent when 0.
	 */
	lineageDropped?: string;
	/**
	 * Decimal count of the events the trace dropped because they came from a process or run its lineage tables dropped
	 * ({@link lineageDropped}): a replay skips them, and names how many ({@link shellTraceReplayNotice}). Absent when 0.
	 */
	lineageEventsDropped?: string;
	/**
	 * Decimal count of the compiled units the trace dropped past its bound on unit bytes (each `eval` of a new string
	 * compiles one): it keeps no source or node table for them, so their commands replay without source. Absent when 0.
	 */
	unitsDropped?: string;
	/**
	 * The records the native journal lost for good, per limit that lost them: evicted with no trace artifact to save
	 * them to, past the artifact's size, or not written; absent when it lost none. A replay names their count and limit
	 * at its head ({@link shellTraceReplayNotice}).
	 */
	historyDropped?: ShellTraceHistoryDrop[];
	/**
	 * Decimal count of the events before this copy's first history event that are not in {@link historyDropped}: the
	 * ones a result's bounded preview of the trace left out. Absent when it left none out.
	 */
	historyCut?: string;
	/**
	 * Decimal count of the events a live run's journal saved to its trace artifact and evicted; {@link history} starts
	 * after them. Live snapshots only; absent when it saved none.
	 */
	historySpilled?: string;
	/** The last ≤ 8 diagnostics. */
	diags?: ShellTraceDiag[];
}

function record(value: unknown): value is Record<string, unknown> {
	return typeof value === "object" && value !== null && !Array.isArray(value);
}

function finite(value: unknown): value is number {
	return typeof value === "number" && Number.isFinite(value);
}

function byteValues(value: unknown): value is number[] {
	return (
		Array.isArray(value) &&
		value.every((byte: unknown) => finite(byte) && Number.isInteger(byte) && byte >= 0 && byte <= 255)
	);
}

function bytes(value: unknown): value is ShellTraceBytes {
	return typeof value === "string" || byteValues(value);
}

function byteList(value: unknown): value is ShellTraceBytes[] {
	return Array.isArray(value) && value.every(bytes);
}

function numbers(value: unknown): value is number[] {
	return Array.isArray(value) && value.every(finite);
}

function bytePairs(value: unknown): value is [ShellTraceBytes, ShellTraceBytes][] {
	return (
		Array.isArray(value) &&
		value.every((item: unknown) => Array.isArray(item) && item.length === 2 && bytes(item[0]) && bytes(item[1]))
	);
}

function optional(value: Record<string, unknown>, key: string, check: (item: unknown) => boolean): boolean {
	return value[key] === undefined || check(value[key]);
}

function string(value: unknown): value is string {
	return typeof value === "string";
}

function boolean(value: unknown): value is boolean {
	return typeof value === "boolean";
}

function resolved(value: unknown): value is ShellTraceResolved {
	return (
		value === "function" ||
		value === "intrinsic" ||
		value === "tool" ||
		value === "native" ||
		value === "device" ||
		value === "self_shell" ||
		value === "external" ||
		value === "not_found" ||
		value === "none"
	);
}

function redirection(value: unknown): value is ShellTraceRedir {
	return record(value) && finite(value.fd) && string(value.op) && bytes(value.target);
}

function redirections(value: unknown): value is ShellTraceRedir[] {
	return Array.isArray(value) && value.every(redirection);
}

function traceNode(value: unknown): value is ShellTraceNode {
	if (!record(value) || !finite(value.lo) || !finite(value.hi)) return false;
	if (
		!string(value.k) ||
		![
			"and_or",
			"pipeline",
			"simple",
			"brace",
			"subshell",
			"if",
			"while",
			"until",
			"for",
			"arith_for",
			"select",
			"case",
			"arith",
			"cond",
			"func_def",
			"coproc",
			"assign",
			"word",
		].includes(value.k)
	)
		return false;
	if (
		value.state !== "pending" &&
		value.state !== "running" &&
		value.state !== "ok" &&
		value.state !== "fail" &&
		value.state !== "skipped"
	)
		return false;
	for (const key of ["p", "runs", "live", "st", "fails", "ns", "at", "argc", "iter", "iters", "pid"]) {
		if (!optional(value, key, finite)) return false;
	}
	return (
		optional(value, "argv", byteList) &&
		optional(value, "env", bytePairs) &&
		optional(value, "res", resolved) &&
		optional(value, "redirs", redirections) &&
		optional(value, "pipe", numbers) &&
		optional(value, "taken", boolean) &&
		optional(value, "bg", boolean)
	);
}

function traceUnit(value: unknown): value is ShellTraceUnit {
	return (
		record(value) &&
		finite(value.line) &&
		optional(value, "at", finite) &&
		optional(value, "bytes", finite) &&
		optional(value, "source", bytes) &&
		optional(value, "callout", boolean) &&
		optional(value, "cut", boolean) &&
		Array.isArray(value.nodes) &&
		value.nodes.every(traceNode)
	);
}

function commandTag(value: unknown): value is ShellTraceCommandTag {
	return record(value) && finite(value.run) && finite(value.vpid) && finite(value.seq);
}

function outputContributor(value: unknown): value is ShellTraceOutputContributor {
	return (
		record(value) &&
		finite(value.t_ns) &&
		byteValues(value.bytes) &&
		optional(value, "u", finite) &&
		optional(value, "n", finite) &&
		optional(value, "vpid", finite) &&
		optional(value, "command", commandTag)
	);
}

function historyEntry(value: unknown): value is ShellTraceHistoryEvent {
	if (!record(value) || !finite(value.seq) || !finite(value.t_ns)) return false;
	if (
		!string(value.kind) ||
		![
			"CmdStart",
			"CmdExpanded",
			"CmdEnd",
			"Pipeline",
			"Branch",
			"IterStart",
			"LoopEnd",
			"Background",
			"FuncEnter",
			"FuncExit",
			"Assign",
			"RunStart",
			"RunEnd",
			"Output",
			"Diag",
			"Exit",
			"ErrExit",
			"Spawn",
		].includes(value.kind)
	)
		return false;
	for (const key of [
		"event_seq",
		"segment",
		"logicalStatus",
		"vpid",
		"u",
		"n",
		"status",
		"dur_ns",
		"full_len",
		"iteration",
		"iterations",
		"fd",
		"pid",
	]) {
		if (!optional(value, key, finite)) return false;
	}
	for (const key of ["name", "value", "text"]) {
		if (!optional(value, key, bytes)) return false;
	}
	for (const key of ["scope", "construct"]) {
		if (!optional(value, key, string)) return false;
	}
	return (
		optional(value, "argv", byteList) &&
		optional(value, "assigns", bytePairs) &&
		optional(value, "redirs", redirections) &&
		optional(value, "resolved", resolved) &&
		optional(value, "pipestatus", numbers) &&
		optional(value, "taken", boolean) &&
		optional(value, "logicalEnd", boolean) &&
		optional(value, "command", commandTag) &&
		optional(value, "contributors", items => Array.isArray(items) && items.every(outputContributor)) &&
		(value.kind !== "Output" || (string(value.text) && finite(value.fd))) &&
		(value.kind !== "Assign" ||
			(bytes(value.name) && bytes(value.value) && finite(value.full_len) && string(value.scope)))
	);
}

/** The largest count a trace carries, 2^64 - 1: the native journal counts in unsigned 64 bits and saturates there. */
const MAX_TRACE_COUNT = (1n << 64n) - 1n;

const DECIMAL = /^(?:0|[1-9][0-9]*)$/;

/** A count as a trace carries it: a decimal string of at most {@link MAX_TRACE_COUNT}. */
function decimalCount(value: unknown): value is string {
	return typeof value === "string" && value.length <= 20 && DECIMAL.test(value) && BigInt(value) <= MAX_TRACE_COUNT;
}

/** A count as a trace written before counts were strings carries it: a non-negative safe integer. */
function legacyCount(value: unknown): value is number {
	return typeof value === "number" && Number.isSafeInteger(value) && value >= 0;
}

function traceCount(value: unknown): value is ShellTraceCount {
	return decimalCount(value) || legacyCount(value);
}

const HISTORY_LIMITS: Record<ShellTraceHistoryLimit, true> = {
	events: true,
	outputBytes: true,
	bytes: true,
	artifactBytes: true,
};

function historyLimit(value: unknown): value is ShellTraceHistoryLimit {
	return typeof value === "string" && Object.hasOwn(HISTORY_LIMITS, value);
}

function historyDrop(value: unknown): value is ShellTraceHistoryDrop {
	return (
		record(value) &&
		historyLimit(value.limit) &&
		traceCount(value.max) &&
		traceCount(value.events) &&
		optional(value, "after", decimalCount)
	);
}

/** Validate an untrusted persisted/native trace, including nested nodes and replay entries.
 * Callers should memoize by input reference; validating a journal is linear in its retained size.
 * This guard never caches mutable input objects as trusted. */
export function isShellTrace(value: unknown): value is ShellTrace {
	if (!record(value) || value.v !== 1 || !finite(value.seq) || !finite(value.t_ns) || !string(value.script))
		return false;
	return (
		optional(value, "status", finite) &&
		optional(value, "rootVpid", finite) &&
		Array.isArray(value.units) &&
		value.units.every(traceUnit) &&
		optional(
			value,
			"diags",
			items =>
				Array.isArray(items) &&
				items.every((item: unknown) => record(item) && string(item.code) && bytes(item.message)),
		) &&
		optional(value, "history", items => Array.isArray(items) && items.every(historyEntry)) &&
		optional(value, "historyTruncated", boolean) &&
		optional(value, "lineageDropped", decimalCount) &&
		optional(value, "lineageEventsDropped", decimalCount) &&
		optional(value, "unitsDropped", decimalCount) &&
		optional(value, "historyDropped", items => Array.isArray(items) && items.every(historyDrop)) &&
		optional(value, "historyCut", decimalCount) &&
		optional(value, "historySpilled", decimalCount)
	);
}

/** The notice of a trace that starts mid-run and did not count what it left out (written before the counts). */
const UNCOUNTED_REPLAY_NOTICE =
	"Replay starts mid-trace: the trace journal dropped earlier events and did not record how many";

/** `12345n` as `12,345`. */
function grouped(value: bigint): string {
	const digits = value.toString();
	let out = "";
	for (let index = 0; index < digits.length; index++) {
		if (index !== 0 && (digits.length - index) % 3 === 0) out += ",";
		out += digits[index];
	}
	return out;
}

/**
 * An exact count, or `more than 18,446,744,073,709,551,615` for one that reaches what a trace counts: the native
 * journal saturates its counts at 2^64 - 1, so a count or sum there may stand for more.
 */
function countText(value: bigint): string {
	return value >= MAX_TRACE_COUNT ? `more than ${grouped(MAX_TRACE_COUNT)}` : grouped(value);
}

function eventsText(value: bigint): string {
	return `${countText(value)} ${value === 1n ? "event" : "events"}`;
}

/** A byte limit: in MiB when it is a whole number of them, else in KiB when whole, else in bytes. */
function bytesText(value: bigint): string {
	const kib = 1024n;
	const mib = kib * kib;
	if (value !== 0n && value % mib === 0n) return `${grouped(value / mib)} MiB`;
	if (value !== 0n && value % kib === 0n) return `${grouped(value / kib)} KiB`;
	return `${grouped(value)} ${value === 1n ? "byte" : "bytes"}`;
}

/** A journal limit as a replay notice names it: `20,000 events`, `2 MiB of output`, `8 MiB of payload`. */
function limitText(limit: ShellTraceHistoryLimit, max: bigint): string {
	switch (limit) {
		case "events":
			return eventsText(max);
		case "outputBytes":
			return `${bytesText(max)} of output`;
		case "bytes":
			return `${bytesText(max)} of payload`;
		case "artifactBytes":
			return `${bytesText(max)} of trace artifact`;
	}
}

/** A count field of a trace, or undefined when it is malformed. */
function countOf(value: ShellTraceCount): bigint | undefined {
	return traceCount(value) ? BigInt(value) : undefined;
}

/** The events the journal saved to the artifact, as a replay notice names them. */
const SAVED_TEXT = "the trace journal saved to the run's trace artifact";

/** The events a settled result's preview of the trace left out, as a replay notice names them. */
const PREVIEW_TEXT = "this result's preview left out";

/** How a replay reads the trace it names (see {@link shellTraceReplayNotice}). */
export interface ShellTraceReplayNoticeOptions {
	/**
	 * The trace is a sealed trace artifact whose history starts at the run's first event, so it never warns that the
	 * replay starts mid-trace. The events the artifact dropped at its size limit (`artifactBytes`) after its head
	 * (`after` above 0) are a gap inside the replay: the notice names them as a skip, in a sentence of their own. With no
	 * head (`after` "0" or absent) they come before the artifact's first event: the replay starts after them.
	 */
	fromStart?: boolean;
	/**
	 * The run ended (a final result): the events its live journal saved to the run's trace artifact
	 * ({@link ShellTrace.historySpilled}) do not replay from this copy of the trace.
	 */
	ended?: boolean;
}

/** A drop of {@link ShellTrace.historyDropped} with its counts read exactly. */
interface CountedDrop {
	limit: ShellTraceHistoryLimit;
	max: bigint;
	events: bigint;
}

/** `at its limit of X` for one drop, `at its limits of X (a) and Y (b)` for several, each limit named by `name`. */
function limitsText(drops: readonly CountedDrop[], name: (drop: CountedDrop) => string): string {
	if (drops.length === 1) return `at its limit of ${name(drops[0])}`;
	const each = drops.map(drop => `${name(drop)} (${countText(drop.events)})`);
	return `at its limits of ${each.join(" and ")}`;
}

/** The events before the replayed trace's first one, by why they are not there; see {@link headNotice}. */
interface HeadCuts {
	/** The journal's drops. */
	journal: CountedDrop[];
	/** The drops of a sealed trace artifact at its size limit before its first event (`fromStart`, no head). */
	artifact: CountedDrop[];
	spilled: bigint;
	cut: bigint;
}

/**
 * What a replay of `trace` names at its head: every event before its first history event, by why it is not there.
 * The journal's drops per limit ({@link ShellTrace.historyDropped}), the events a live journal saved to the run's
 * trace artifact ({@link ShellTrace.historySpilled}) and the ones a result's preview left out
 * ({@link ShellTrace.historyCut}), each exact. A count or total that reaches 2^64 - 1 reads "more than
 * 18,446,744,073,709,551,615". A trace cut before the counts existed (`historyTruncated` and none of the three) says
 * it did not record how many, except with `fromStart`.
 * With `fromStart` (a sealed trace artifact, whose history starts at the run's first event), the drops at the
 * artifact's own limit after its head are a gap the replay skips: `Replay skips 12,345 events the trace artifact
 * dropped at its limit of 16 MiB`, joined to the rest of the notice with ` · `; with no head the replay starts after
 * them. With `ended`, the saved events read as ones this copy cannot replay.
 * The events the trace dropped with the processes its lineage tables dropped ({@link ShellTrace.lineageEventsDropped})
 * are a skip as well: `Replay skips 12 events from processes the trace stopped tracking at its lineage limit`. The
 * compiled units it dropped ({@link ShellTrace.unitsDropped}) come last.
 * Undefined when the trace starts at its first event and skips none.
 */
export function shellTraceReplayNotice(trace: ShellTrace, options?: ShellTraceReplayNoticeOptions): string | undefined {
	const parts = [historyReplayNotice(trace, options), lineageReplayNotice(trace), unitsReplayNotice(trace)].filter(
		part => part !== undefined,
	);
	return parts.length > 0 ? parts.join(" · ") : undefined;
}

/** The events {@link ShellTrace.lineageEventsDropped} counts, named; undefined when it counts none (or is malformed). */
function lineageReplayNotice(trace: ShellTrace): string | undefined {
	const dropped = trace.lineageEventsDropped === undefined ? undefined : countOf(trace.lineageEventsDropped);
	if (dropped === undefined || dropped === 0n) return undefined;
	return `Replay skips ${eventsText(dropped)} from processes the trace stopped tracking at its lineage limit`;
}

/** The units {@link ShellTrace.unitsDropped} counts, named; undefined when it counts none (or is malformed). */
function unitsReplayNotice(trace: ShellTrace): string | undefined {
	const dropped = trace.unitsDropped === undefined ? undefined : countOf(trace.unitsDropped);
	if (dropped === undefined || dropped === 0n) return undefined;
	const units = `${countText(dropped)} compiled ${dropped === 1n ? "unit" : "units"}`;
	return `Replay draws the commands of ${units} without source: the trace dropped them at its limit on unit bytes`;
}

/** What the replay of `trace` leaves out before its first event, and the gaps it skips ({@link shellTraceReplayNotice}). */
function historyReplayNotice(trace: ShellTrace, options?: ShellTraceReplayNoticeOptions): string | undefined {
	const fromStart = options?.fromStart === true;
	// A sealed artifact holds the run from its first event: a loss it did not count (an artifact written before the
	// counts, or a lineage table that overflowed before `lineageDropped`) is not a start mid-trace.
	const uncounted = fromStart ? undefined : UNCOUNTED_REPLAY_NOTICE;
	const { historyDropped, historySpilled, historyCut } = trace;
	if (historyDropped === undefined && historySpilled === undefined && historyCut === undefined)
		return trace.historyTruncated === true ? uncounted : undefined;
	const journal: CountedDrop[] = [];
	const artifact: CountedDrop[] = [];
	const skips: CountedDrop[] = [];
	for (const drop of historyDropped ?? []) {
		const max = countOf(drop.max);
		const events = countOf(drop.events);
		if (max === undefined || events === undefined || !historyLimit(drop.limit)) return uncounted;
		if (events === 0n) continue;
		const counted = { limit: drop.limit, max, events };
		if (!fromStart || drop.limit !== "artifactBytes") journal.push(counted);
		else if (drop.after !== undefined && !decimalCount(drop.after)) return uncounted;
		else if (drop.after !== undefined && BigInt(drop.after) > 0n) skips.push(counted);
		else artifact.push(counted);
	}
	const spilled = historySpilled === undefined ? 0n : countOf(historySpilled);
	const cut = historyCut === undefined ? 0n : countOf(historyCut);
	if (spilled === undefined || cut === undefined) return uncounted;
	const parts: string[] = [];
	const head = headNotice({ journal, artifact, spilled, cut }, options?.ended === true);
	if (head !== undefined) parts.push(head);
	const skipped = skips.reduce((sum, skip) => sum + skip.events, 0n);
	if (skipped !== 0n) {
		const limits = limitsText(skips, skip => bytesText(skip.max));
		parts.push(`Replay skips ${eventsText(skipped)} the trace artifact dropped ${limits}`);
	}
	return parts.length > 0 ? parts.join(" · ") : undefined;
}

/**
 * The `Replay starts after ...` sentence for `cuts`; undefined when they count none. The saved events read as ones
 * that replay once the run ends, or, when it `ended`, as ones this copy cannot replay.
 */
function headNotice(cuts: HeadCuts, ended: boolean): string | undefined {
	const parts: { count: bigint; text: string }[] = [];
	const dropped = cuts.journal.reduce((total, drop) => total + drop.events, 0n);
	if (dropped !== 0n) {
		const limits = limitsText(cuts.journal, drop => limitText(drop.limit, drop.max));
		parts.push({ count: dropped, text: `the trace journal dropped ${limits}` });
	}
	const artifactDropped = cuts.artifact.reduce((total, drop) => total + drop.events, 0n);
	if (artifactDropped !== 0n) {
		const limits = limitsText(cuts.artifact, drop => bytesText(drop.max));
		parts.push({ count: artifactDropped, text: `the trace artifact dropped ${limits}` });
	}
	if (cuts.spilled !== 0n)
		parts.push({ count: cuts.spilled, text: ended ? `${SAVED_TEXT}, which this result cannot replay` : SAVED_TEXT });
	if (cuts.cut !== 0n) parts.push({ count: cuts.cut, text: PREVIEW_TEXT });
	if (parts.length === 0) return undefined;
	if (parts.length === 1) {
		const [only] = parts;
		const later = only.text === SAVED_TEXT ? "; they replay once the run ends" : "";
		return `Replay starts after ${eventsText(only.count)} ${only.text}${later}`;
	}
	const total = parts.reduce((all, part) => all + part.count, 0n);
	const named = parts.map(part => `${countText(part.count)} ${part.text}`);
	return `Replay starts after ${eventsText(total)}: ${named.slice(0, -1).join(", ")}, and ${named[named.length - 1]}`;
}
