/**
 * Reads this process's anonymous resident memory after the natives addon has trimmed glibc, with a witness that the
 * trim ran. Used by test/fixtures/base-memory-probe.ts for its readings and by test/task/native-trim-witness.test.ts,
 * which checks the witness against counted native work that keeps the trimmer from its quiet period.
 *
 * Linux and glibc only: it reads /proc/self and the addon trims nothing elsewhere (see crates/pi-natives/src/memory.rs).
 */
import { readdirSync, readFileSync } from "node:fs";
import { htmlToMarkdown } from "@oh-my-pi/pi-natives";

/** The natives trimmer's quiet period (`QUIET_PERIOD` in crates/pi-natives/src/memory.rs). */
export const NATIVE_TRIM_QUIET_MS = 5_000;
/**
 * How long the trim thread must stay blocked after its last block for {@link trimmedReading} to count the trim as
 * done: longer than the quiet period, so the thread is not waiting that period out but idle with nothing pending.
 */
export const NATIVE_TRIM_STABLE_MS = NATIVE_TRIM_QUIET_MS + 1_000;
/** How long {@link trimmedReading} waits for that by default before it reads anyway and reports the trim UNKNOWN. */
export const NATIVE_TRIM_DEADLINE_MS = 60_000;

/** `RssAnon` after the trim, with what witnesses that the trim ran. */
export interface TrimResult {
	/** `RssAnon` when the reading was taken, in bytes; null when /proc/self/status has none (UNKNOWN). */
	rssAnon: number | null;
	/** The trim thread blocked at least once after the counted job. */
	trimThreadWoke: boolean;
	/** The thread blocked at least twice and then stayed blocked past its quiet period: it trimmed. False: UNKNOWN. */
	trimCompleted: boolean;
	/** Blocks of the trim thread counted after the counted job. */
	wakeups: number;
	/** How long the thread had been blocked when the reading was taken. */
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
 * `RssAnon` after a full trim: the natives addon trims glibc (`malloc_trim(0)`, every arena) once its quiet period
 * passes after the last counted job, so one counted job and the trim after it leave in glibc's arenas only what is in
 * use or what a trim cannot return.
 *
 * The witness that the trim ran is the trim thread's blocks (its voluntary context switches). After the counted job
 * the thread blocks once to wait the quiet period out, and once more, idle, after it trims. Counted work in that
 * period wakes it early and it blocks again for a new period, which ends within {@link NATIVE_TRIM_QUIET_MS} of the
 * last such job with one more block. So two blocks after the counted job, and then none for
 * {@link NATIVE_TRIM_STABLE_MS}, mean the thread waits idle with every finished job trimmed. Anything else is
 * UNKNOWN: `trimCompleted` is false, and the reading is not evidence of a trimmed heap.
 *
 * One block and then quiet is the untrimmed case this witness exists for: the thread is waiting a period out that
 * later work keeps renewing, which the wake-up count alone (`trimThreadWoke`) reads as a completed trim.
 */
export async function trimmedReading(deadlineMs: number = NATIVE_TRIM_DEADLINE_MS): Promise<TrimResult> {
	const tidBefore = trimThreadId();
	const before = trimThreadSwitches(tidBefore);
	await htmlToMarkdown("<p>trim</p>");
	const start = performance.now();
	// A thread not listed before started with the counted job: every block it counts is this trim's.
	const base = typeof before === "number" ? before : 0;
	const tid = tidBefore ?? trimThreadId();
	let last = trimThreadSwitches(tid);
	let lastChange = start;
	for (;;) {
		await Bun.sleep(100);
		const now = performance.now();
		const current = trimThreadSwitches(tid);
		if (current !== last) {
			last = current;
			lastChange = now;
		}
		const wakeups = typeof last === "number" ? last - base : 0;
		const quietMs = now - lastChange;
		const trimCompleted = wakeups >= 2 && quietMs >= NATIVE_TRIM_STABLE_MS;
		if (trimCompleted || now - start >= deadlineMs) {
			return {
				rssAnon: rssAnon(),
				trimThreadWoke: wakeups > 0,
				trimCompleted,
				wakeups,
				quietMs: Math.round(quietMs),
				waitedMs: Math.round(now - start),
			};
		}
	}
}
