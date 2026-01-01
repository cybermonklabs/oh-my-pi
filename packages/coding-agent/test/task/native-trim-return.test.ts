/**
 * The base-memory probe's trim witness (test/fixtures/native-trim-witness.ts) against the allocator call itself: a
 * preloaded `malloc_trim` (test/fixtures/native-trim-delay.c) that marks when the call starts and when it returns, and
 * that can stay inside the call for 25 s. A reading taken while the call has not returned is of a heap the trim has
 * not returned yet, so the witness must not call it trimmed; a reading after the call returned must.
 *
 * Linux with glibc only (nothing trims elsewhere), and only where a C compiler can build the interposer.
 */
import { describe, expect, it } from "bun:test";
import { existsSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

/** Where the witness and the addon can work: Linux's /proc and the trim thread the addon starts there. */
const HAS_PROC = existsSync("/proc/self/status") && existsSync("/proc/self/task");
/** Builds the interposer at test time; without one the row is skipped, not passed. */
const COMPILER = Bun.which("cc") ?? Bun.which("gcc") ?? Bun.which("clang");
const FIXTURES = join(import.meta.dir, "../fixtures");
/** The child reads this long before it reports; shorter than the interposer's 25 s delay. */
const CHILD_DEADLINE_MS = 16_000;

interface ChildReading {
	reading: { trimCompleted: boolean; trimInProgress?: boolean; waitedMs: number; rssAnon: number | null };
	marks: string[];
}

/** Builds the interposer into `folder` and returns its path. */
async function buildInterposer(folder: string): Promise<string> {
	const object = join(folder, "native-trim-delay.so");
	const build = Bun.spawn(
		[COMPILER!, "-shared", "-fPIC", "-o", object, join(FIXTURES, "native-trim-delay.c"), "-ldl"],
		{
			stdout: "pipe",
			stderr: "pipe",
		},
	);
	const [code, stderr] = await Promise.all([build.exited, new Response(build.stderr).text()]);
	expect(code, `UNKNOWN: the interposer did not build\n${stderr}`).toBe(0);
	return object;
}

/** One reading taken in a child whose trim calls are interposed, with the marks the interposer left by then. */
async function readingWithTrim(delayed: boolean): Promise<ChildReading> {
	const folder = mkdtempSync(join(tmpdir(), "native-trim-return-"));
	try {
		const object = await buildInterposer(folder);
		const marker = join(folder, "marks");
		const child = Bun.spawn([process.execPath, join(FIXTURES, "native-trim-child.ts")], {
			env: {
				...process.env,
				LD_PRELOAD: object,
				OMP_TRIM_PROBE_MARKER: marker,
				OMP_TRIM_PROBE_DEADLINE_MS: String(CHILD_DEADLINE_MS),
				...(delayed ? { OMP_TRIM_PROBE_DELAY: "yes" } : {}),
			},
			stdout: "pipe",
			stderr: "pipe",
		});
		const [code, stdout, stderr] = await Promise.all([
			child.exited,
			new Response(child.stdout).text(),
			new Response(child.stderr).text(),
		]);
		expect(code, `UNKNOWN: the child did not report\n${stderr}`).toBe(0);
		return JSON.parse(stdout) as ChildReading;
	} finally {
		rmSync(folder, { recursive: true, force: true });
	}
}

describe("native trim witness against the allocator call", () => {
	it.skipIf(!HAS_PROC || !COMPILER)(
		"calls a reading trimmed once the allocator call has returned",
		async () => {
			const observed = await readingWithTrim(false);
			const evidence = JSON.stringify(observed);
			expect(observed.marks, `UNKNOWN: no trim call was interposed\n${evidence}`).toContain("entered");
			expect(observed.marks, evidence).toContain("returned");
			expect(observed.reading.trimCompleted, evidence).toBe(true);
			expect(typeof observed.reading.rssAnon, evidence).toBe("number");
		},
		60_000,
	);

	it.skipIf(!HAS_PROC || !COMPILER)(
		"does not call a reading trimmed while the allocator call has not returned",
		async () => {
			const observed = await readingWithTrim(true);
			const evidence = JSON.stringify(observed);
			expect(observed.marks, `UNKNOWN: the trim call never started\n${evidence}`).toEqual(["entered"]);
			expect(observed.reading.trimCompleted, evidence).toBe(false);
			expect(observed.reading.trimInProgress, evidence).toBe(true);
			expect(observed.reading.waitedMs, evidence).toBeGreaterThanOrEqual(CHILD_DEADLINE_MS);
		},
		60_000,
	);
});
