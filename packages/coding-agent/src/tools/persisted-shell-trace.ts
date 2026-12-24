import type { ShellTrace, ShellTraceHistoryEvent, ShellTraceNode, ShellTraceUnit } from "@oh-my-pi/pi-wire";

/** Serialized bytes of replay history a persisted trace keeps, newest first; older records are evicted as the engine evicts them. */
export const PERSISTED_HISTORY_BYTES = 256 * 1024;
/** A trace whose script and units alone serialize past this is not persisted; a restored card then shows the plain command. */
const PERSISTED_TRACE_BYTES = 1024 * 1024;

/**
 * The snapshot a final bash result carries (session file, result event, and the tool result the session keeps in
 * memory for as long as it stays in context): the run's structure, states and timing, without the values it
 * expanded (argv, assignments, redirect targets, loop variables), and with its replay history bounded to the newest
 * records. The native run keeps up to 2 MiB of output in its history; the result keeps {@link PERSISTED_HISTORY_BYTES}.
 * Live progress frames are not routed through here: they carry the full trace so live views can draw values while
 * the run is going. The native syntax archive is not kept. Undefined when the structure alone is too large to
 * persist, or when the run executed script text read at run time.
 *
 * Backport of upstream can1357/oh-my-pi 2847f53b (`persistedShellTrace` in tools/shell-viz.ts). Upstream refuses a
 * unit with a `runner`, which this engine does not report; here an unlocated unit (an eval or function body) whose
 * source is not text of the script itself counts as read at run time, and so does one whose source is not UTF-8.
 */
export function persistedShellTrace(trace: ShellTrace): ShellTrace | undefined {
	if (trace.units.some(unit => unit.source !== undefined && !sourceIsScriptText(unit.source, trace.script))) {
		return undefined;
	}
	let bytes = Buffer.byteLength(JSON.stringify(trace.script));
	if (bytes > PERSISTED_TRACE_BYTES) return undefined;
	const units: ShellTraceUnit[] = [];
	for (const unit of trace.units) {
		// The native syntax archive holds the parser's aliases and the expanded tree (alias bodies and command
		// substitution results among them), and nothing outside pi-shell can tell them from structure: never kept.
		const { syntax: _archive, ...structure } = unit;
		const kept = structure.nodes.some(nodeHasValues)
			? { ...structure, nodes: structure.nodes.map(nodeWithoutValues) }
			: structure;
		bytes += Buffer.byteLength(JSON.stringify(kept));
		if (bytes > PERSISTED_TRACE_BYTES) return undefined;
		units.push(kept);
	}
	let history: ShellTraceHistoryEvent[] | undefined;
	let evicted = false;
	if (trace.history) {
		history = [];
		let budget = PERSISTED_HISTORY_BYTES;
		for (let index = trace.history.length - 1; index >= 0; index--) {
			const entry = historyEventWithoutValues(trace.history[index]!);
			if (!entry) continue;
			budget -= Buffer.byteLength(JSON.stringify(entry));
			if (budget < 0) {
				evicted = true;
				break;
			}
			history.push(entry);
		}
		history.reverse();
	}
	return {
		...trace,
		units,
		...(history ? { history } : {}),
		...(evicted ? { historyTruncated: true } : {}),
		// A diagnostic names expanded values (a command name, a redirect path) even when the run sent stderr nowhere:
		// only its code is kept.
		...(trace.diags ? { diags: trace.diags.map(diag => ({ code: diag.code, message: "" })) } : {}),
	};
}

/**
 * Whether an unlocated unit's source is text of the script: a function body the script defines. An `eval` or `.`
 * body is built or read at run time, so its source holds expanded values; non-UTF-8 source cannot be checked.
 */
function sourceIsScriptText(source: string | number[], script: string): boolean {
	return typeof source === "string" && script.includes(source);
}

function nodeHasValues(node: ShellTraceNode): boolean {
	return node.argv !== undefined || node.argc !== undefined || node.env !== undefined || node.redirs !== undefined;
}

/** Redirect targets are expanded (paths, here-strings), so they go with argv and assignments. */
function nodeWithoutValues(node: ShellTraceNode): ShellTraceNode {
	if (!nodeHasValues(node)) return node;
	const kept = { ...node };
	delete kept.argv;
	delete kept.argc;
	delete kept.env;
	delete kept.redirs;
	return kept;
}

/** A replay record without the values the run bound; undefined for a record that is only a value (an assignment). */
function historyEventWithoutValues(event: ShellTraceHistoryEvent): ShellTraceHistoryEvent | undefined {
	switch (event.kind) {
		case "Assign":
			return undefined;
		case "CmdExpanded":
			return { ...event, argv: [], assigns: [], ...(event.redirs ? { redirs: [] } : {}) };
		case "FuncEnter":
		case "Spawn":
			return { ...event, argv: [] };
		// An unnamed iteration still counts its loop, without binding a value.
		case "IterStart":
			return { ...event, name: "", value: "" };
		// Diagnostic text names expanded values (see the top-level `diags`); the record keeps its place in the replay,
		// and its `text` stays present because the engine requires it to restore the trace.
		case "Diag":
			return { ...event, text: "" };
		default:
			return event;
	}
}
