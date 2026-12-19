// What each getEntry fence of a resume led to, decided by the call that handled the fence's error, never by what else
// ran at the time: a load or a window read made by a frame of the fence's own call chain, or the fence's error
// escaping a reducer's read inside a window that then read whole. A chain that met several fences handled each older
// one before it went on to the next, so its calls are the newest fence's.
import { PACKAGE_ROOT, PLUGIN_ROOT } from "./common";

/** One getEntry fence of a stop: who asked, for which id, where the export holds it, and what it led to. */
export interface EntryFence {
	phase: string;
	/** The nearest frame in this package's `src/` that called getEntry, and the nearest frame of all where that lies
	 *  elsewhere (a plugin's). */
	caller: string;
	via: string | null;
	id: string;
	/** Where the export holds the id against the stop's open: before its cut, from its cut on (which a partial open
	 *  holds, so a fence there is unexpected), after the stop (not yet in the session the pod held), or nowhere. */
	place: "before the cut" | "from the cut on" | "after the stop" | "absent";
	/** The id's entry in the export, by its index in file order and the start of its line, and the open's cut. */
	entry: { index: number; start: number } | null;
	cutStart: number;
	/** {@link FenceLedger.finish}. */
	led: string;
}

/** A stack frame as `function (path:line)`, with this package's and the plugins' roots cut, and without its column. */
const frameOf = (line: string) =>
	line
		.trim()
		.replace(/^at /, "")
		.replaceAll(PACKAGE_ROOT, "")
		.replaceAll(PLUGIN_ROOT, "")
		.replace(/:(\d+):\d+(\)?)$/, ":$1$2");

/**
 * The frames that called the instrumented method, nearest first, as {@link frameOf} writes them: this tool's frames
 * and the runtime's own (`node:` modules, native code) left out, as they name no caller.
 */
export function callFrames(): string[] {
	const limit = Error.stackTraceLimit;
	// A plugin's call can run through many frames before one of this package's.
	Error.stackTraceLimit = 60;
	const stack = new Error().stack ?? "";
	Error.stackTraceLimit = limit;
	return stack
		.split("\n")
		.slice(1)
		.filter(line => !line.includes("resume-replay/") && !/\(?node:|native/.test(line))
		.map(frameOf);
}

/** {@link EntryFence.caller} and {@link EntryFence.via} of a fence whose call came from `frames`. */
export function fenceCaller(frames: readonly string[]): Pick<EntryFence, "caller" | "via"> {
	// With the roots cut, this package's `src/` frames start their path at `src/`, a plugin's at its package.
	const src = frames.find(frame => /(^|\()src\//.test(frame));
	const nearest = frames[0];
	return { caller: src ?? "-", via: nearest !== undefined && nearest !== src ? nearest : null };
}

/** A frame without its line: the function it names, wherever in it the call was made. */
const functionOf = (frame: string) => frame.replace(/:\d+(\)?)$/, "$1");

/**
 * Whether a call made from `call` (its frames, nearest first) was made by a frame of the chain that met a fence
 * (`fence`): the call's own frame is one of the chain's functions, and every frame outside it is the chain's own, line
 * for line, as far as both stacks reach. A catch that loads, or reads a window, right where it caught the fence is
 * such a call; another caller's call, also in the same phase or task, is not.
 */
function madeBy(fence: readonly string[], call: readonly string[]): boolean {
	const own = call[0];
	if (own === undefined) return false;
	for (let at = 0; at < fence.length; at++) {
		if (functionOf(fence[at]!) !== functionOf(own)) continue;
		const outer = fence.slice(at + 1);
		const callOuter = call.slice(1);
		const reach = Math.min(outer.length, callOuter.length);
		if (outer.slice(0, reach).every((frame, index) => frame === callOuter[index])) return true;
	}
	return false;
}

/** Whether two fences' chains share an invocation: a function on both stacks under the same outer frames. */
const sharesInvocation = (older: readonly string[], newer: readonly string[]) =>
	newer.some((_, at) => madeBy(older, newer.slice(at)));

interface Trace {
	fence: EntryFence;
	frames: readonly string[];
	/** Whether a load ran when the fence was met. */
	loadRunning: boolean;
	/** The window read the fence's chain started after it, and the window its error escaped a reducer's read in. */
	window?: object;
	escapedIn?: object;
	/** A load started after the fence that nothing explains: it may be this fence's, so its outcome is undecided. */
	ambiguous: boolean;
	decided: boolean;
}

/** The getEntry fences of one way of one stop, and what each led to. */
export class FenceLedger {
	readonly #traces: Trace[] = [];
	readonly #byError = new WeakMap<object, Trace>();

	/**
	 * A getEntry fence: `error` is what getEntry threw, `frames` the frames that called it. Each older open fence of the
	 * same phase whose chain shares an invocation with this one was handled before this one was met, so it is closed
	 * now, unless a window its chain started, or its error escaped in, is still reading.
	 */
	met(error: object, fence: Omit<EntryFence, "led">, frames: readonly string[], loadRunning: boolean): void {
		for (const trace of this.#traces) {
			if (trace.decided || trace.window !== undefined || trace.escapedIn !== undefined) continue;
			if (trace.fence.phase === fence.phase && sharesInvocation(trace.frames, frames)) this.#close(trace);
		}
		const trace: Trace = { fence: { ...fence, led: "" }, frames, loadRunning, ambiguous: false, decided: false };
		this.#traces.push(trace);
		this.#byError.set(error, trace);
	}

	#decide(trace: Trace, led: string): void {
		trace.fence.led = led;
		trace.decided = true;
	}

	/** A fence no call of its chain decided: see {@link finish}. */
	#close(trace: Trace): void {
		this.#decide(
			trace,
			trace.ambiguous ? "undecided" : trace.loadRunning ? "met while a load ran" : "no load or whole read",
		);
	}

	/** The newest open fence whose chain made a call from `frames`: a chain's calls are its newest fence's. */
	#newestMadeBy(frames: readonly string[]): Trace | undefined {
		return this.#traces.findLast(trace => !trace.decided && madeBy(trace.frames, frames));
	}

	/**
	 * A loadHistory call from `frames`: one that starts a load (`start`; while the session opens it turns the open into
	 * a full read), joins a load in flight (`join`), or finds the history loaded (`loaded`). The newest open fence whose
	 * chain made the call led to it. A load started that no fence's chain made, and that nothing else explains
	 * (`explained`: a reducer's fences, or a named reason other than a getEntry fence's), leaves every open fence
	 * undecided.
	 */
	loadCalled(
		frames: readonly string[],
		how: "start" | "join" | "loaded",
		whileOpening: boolean,
		explained: boolean,
	): void {
		const led =
			how === "join"
				? "joined a running load"
				: how === "loaded"
					? "found the history loaded"
					: whileOpening
						? "turned the open into a full read"
						: "started a load";
		const trace = this.#newestMadeBy(frames);
		if (trace) {
			this.#decide(trace, led);
			return;
		}
		if (how !== "start" || explained) return;
		for (const open of this.#traces) if (!open.decided) open.ambiguous = true;
	}

	/** A window read (`window`, a token) started from `frames`: the newest open fence whose chain made it awaits its end. */
	windowStarted(window: object, frames: readonly string[]): void {
		const trace = this.#newestMadeBy(frames);
		if (trace && trace.window === undefined) trace.window = window;
	}

	/** `error` escaped a reducer's read inside `window`: where it is a fence's, the window's fallback answers it. */
	escaped(error: unknown, window: object | undefined): void {
		if (error === null || typeof error !== "object" || window === undefined) return;
		const trace = this.#byError.get(error);
		if (trace && !trace.decided) trace.escapedIn = window;
	}

	/** `window` ended, with a whole read of `reducer` or without one. */
	windowEnded(window: object, wholeRead: boolean, reducer: string): void {
		for (const trace of this.#traces) {
			if (trace.decided) continue;
			if (wholeRead && (trace.window === window || trace.escapedIn === window)) {
				this.#decide(trace, `started a reducer's whole read (${reducer})`);
			} else if (trace.window === window) {
				this.#decide(trace, "no load or whole read");
			} else if (trace.escapedIn === window) {
				trace.escapedIn = undefined;
			}
		}
	}

	/**
	 * Every fence, each open one decided now: undecided where a load nothing explains started after it, met while a
	 * load ran where one was in flight and its chain made no call to it, else no load or whole read.
	 */
	finish(): EntryFence[] {
		for (const trace of this.#traces) if (!trace.decided) this.#close(trace);
		return this.#traces.map(trace => trace.fence);
	}
}
