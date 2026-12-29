/**
 * Reads this process's anonymous resident memory after the natives addon has trimmed glibc, with a witness that the
 * trim ran. Used by test/fixtures/base-memory-probe.ts for its readings and by test/task/native-trim-witness.test.ts,
 * which checks the witness against counted native work that keeps the trimmer from its quiet period.
 *
 * Linux and glibc only: it reads /proc/self and the addon trims nothing elsewhere (see crates/pi-natives/src/memory.rs).
 */
import { readdirSync, readFileSync } from "node:fs";
import { htmlToMarkdown, type NativeTrimState, nativeTrimState } from "@oh-my-pi/pi-natives";

/** The natives trimmer's quiet period (`QUIET_PERIOD` in crates/pi-natives/src/memory.rs). */
export const NATIVE_TRIM_QUIET_MS = 5_000;
/**
 * How long a reading waits past the quiet period for the trim to run and return before it reports the trim UNKNOWN,
 * where a caller gives no deadline of its own.
 */
export const NATIVE_TRIM_STABLE_MS = NATIVE_TRIM_QUIET_MS + 1_000;
/** How long {@link trimmedReading} waits for that by default before it reads anyway and reports the trim UNKNOWN. */
export const NATIVE_TRIM_DEADLINE_MS = 60_000;

/** `RssAnon` after the trim, with what witnesses that the trim ran. */
export interface TrimResult {
	/** `RssAnon` when the reading was taken, in bytes; null when /proc/self/status has none (UNKNOWN). */
	rssAnon: number | null;
	/**
	 * The trimmer's counts when the reading was taken; null where nothing trims (anything but Linux with glibc) or
	 * where this addon has no such reader, which makes every field below UNKNOWN rather than false.
	 */
	trim: NativeTrimState | null;
	/**
	 * A trim whose `malloc_trim` call has returned covers the counted job, and no counted job was running: the
	 * reading is of a trimmed heap. False is UNKNOWN, not "untrimmed".
	 */
	trimCompleted: boolean;
	/**
	 * A trim call had started and not returned when the reading was taken. The heap it will return is still held, so
	 * the reading is of a trim in progress and says nothing about what that trim returns.
	 */
	trimInProgress: boolean;
	/** Diagnostic: the trim thread blocked at least once after the counted job. */
	trimThreadWoke: boolean;
	/** Diagnostic: blocks of the trim thread counted after the counted job. */
	wakeups: number;
	/** Diagnostic: how long the thread had been blocked when the reading was taken. */
	quietMs: number;
	/** Milliseconds from the counted job to the reading. */
	waitedMs: number;
}

/** This process's anonymous resident memory (`RssAnon`), in bytes; null when /proc/self/status has none. */
export function rssAnon(): number | null {
	const match = /^RssAnon:\s+(\d+) kB$/m.exec(readFileSync("/proc/self/status", "utf8"));
	return match ? Number(match[1]) * 1024 : null;
}

/** The natives addon's trim thread (`pi-heap-trim`, crates/pi-natives/src/memory.rs); undefined when none is listed. */
export function trimThreadId(): string | undefined {
	for (const tid of readdirSync("/proc/self/task")) {
		try {
			if (readFileSync(`/proc/self/task/${tid}/comm`, "utf8").trim() === "pi-heap-trim") return tid;
		} catch {
			// The thread ended between the listing and the read.
		}
	}
	return undefined;
}

/** The trim thread's voluntary context switches, one per time it blocks; UNKNOWN when it is not listed. */
export function trimThreadSwitches(tid: string | undefined): number | "UNKNOWN" {
	if (tid === undefined) return "UNKNOWN";
	try {
		const match = /^voluntary_ctxt_switches:\s+(\d+)$/m.exec(readFileSync(`/proc/self/task/${tid}/status`, "utf8"));
		return match ? Number(match[1]) : "UNKNOWN";
	} catch {
		return "UNKNOWN";
	}
}

/**
 * The trimmer's counts, or null where nothing trims or this addon has no reader for them (an addon built before
 * `nativeTrimState` existed throws on the call).
 */
export function trimState(): NativeTrimState | null {
	try {
		return nativeTrimState();
	} catch {
		return null;
	}
}

/**
 * `RssAnon` after a full trim: the natives addon trims glibc (`malloc_trim(0)`, every arena) once its quiet period
 * passes after the last counted job, so one counted job and the trim after it leave in glibc's arenas only what is in
 * use or what a trim cannot return.
 *
 * The witness is the allocator call's return, which the addon records itself: `trimmed` is the finished work the
 * latest trim covers from the moment its call starts, and `returned` the work covered by the latest trim whose call
 * has returned (crates/pi-natives/src/memory.rs). A reading counts as trimmed only once `returned` covers the counted
 * job with no counted job running. While `trimmed` is ahead of `returned` a call has started and not returned: the
 * pages it will return are still held, so that reading is of a trim in progress and is UNKNOWN by name, never
 * completed.
 *
 * The trim thread's blocks (its voluntary context switches) stay as diagnostics only. They cannot witness a trim: a
 * `malloc_trim` call that blocks inside the allocator is itself a voluntary switch, so "blocked in the call" and
 * "idle, nothing left to trim" are the same reading from /proc.
 */
export async function trimmedReading(deadlineMs: number = NATIVE_TRIM_DEADLINE_MS): Promise<TrimResult> {
	const tidBefore = trimThreadId();
	const before = trimThreadSwitches(tidBefore);
	await htmlToMarkdown("<p>trim</p>");
	const start = performance.now();
	// Finished work at this point: the trim that covers the counted job is the first whose `returned` reaches it.
	const target = trimState()?.finished ?? 0;
	// A thread not listed before started with the counted job: every block it counts is this trim's.
	const base = typeof before === "number" ? before : 0;
	// The thread names itself once it runs, which can be after the counted job returns: look again until it is listed.
	let tid = tidBefore ?? trimThreadId();
	let last = trimThreadSwitches(tid);
	let lastChange = start;
	for (;;) {
		await Bun.sleep(100);
		const now = performance.now();
		tid ??= trimThreadId();
		const current = trimThreadSwitches(tid);
		if (current !== last) {
			last = current;
			lastChange = now;
		}
		const trim = trimState();
		const trimInProgress = trim !== null && trim.trimmed !== trim.returned;
		const trimCompleted = trim !== null && trim.running === 0 && !trimInProgress && trim.returned >= target;
		if (trimCompleted || now - start >= deadlineMs) {
			return {
				rssAnon: rssAnon(),
				trim,
				trimCompleted,
				trimInProgress,
				trimThreadWoke: typeof last === "number" && last - base > 0,
				wakeups: typeof last === "number" ? last - base : 0,
				quietMs: Math.round(now - lastChange),
				waitedMs: Math.round(now - start),
			};
		}
	}
}
