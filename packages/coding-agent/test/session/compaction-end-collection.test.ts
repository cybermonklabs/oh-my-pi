/**
 * A compaction's resume record copies every entry since the last record, the cold ones read back from the store, and
 * the copies are garbage once the record is built. Nothing holds them, but the engine frees old garbage only in a full
 * collection, and the record build forces its own full collections almost to its end, so the engine's timer for the
 * next one can leave the garbage in memory long after the compaction, in an idle session too. The probe runs a real
 * `session.compact()` on a long session in its own process and reads the process's memory, starting no collection,
 * from the compaction's end event to 10 s after `compact()` returns; the live memory after two full collections at the
 * end is the floor. The engine may collect on its own at any time, so this reads the outcome; the session's request
 * for the collection is held to its order in compaction-end-collection-lifecycle.test.ts.
 */
import { expect, it } from "bun:test";
import * as path from "node:path";
import { TempDir } from "@oh-my-pi/pi-utils";

const probePath = path.join(import.meta.dir, "../fixtures/compaction-end-collection-probe.ts");
const MIB = 1024 * 1024;
/** What may stay in memory above the live floor once the session has given the compaction's garbage back. */
const LEFT_OVER_BYTES = 32 * MIB;
/** How long after `compact()` returns the session may take to give it back. */
const WITHIN_MS = 5_000;

interface Memory {
	heapUsed: number;
	external: number;
	rss: number;
}

interface ProbeResult {
	entries: number;
	fileBytes: number;
	coldEntries: number;
	recorded: boolean;
	atEnd: Memory | undefined;
	endToReturnMs: number;
	samples: (Memory & { ms: number })[];
	live: Memory;
}

async function probe(root: string): Promise<{ output: string; result: ProbeResult }> {
	const child = Bun.spawn([process.execPath, probePath, root], {
		cwd: path.join(import.meta.dir, "../../../.."),
		env: {
			...process.env,
			HOME: path.join(root, "home"),
			USERPROFILE: path.join(root, "home"),
			PI_CODING_AGENT_DIR: path.join(root, "agent"),
		},
		stdout: "pipe",
		stderr: "pipe",
	});
	const [stdout, stderr, exitCode] = await Promise.all([
		new Response(child.stdout).text(),
		new Response(child.stderr).text(),
		child.exited,
	]);
	expect(exitCode, stderr).toBe(0);
	const output = stdout.trim();
	return { output, result: JSON.parse(output) as ProbeResult };
}

// If this regresses, a long session keeps the hundreds of MiB a compaction's resume record copied in memory after the
// compaction ends, until the engine's next full collection, which in an idle session may not come for minutes.
it("gives the garbage of a compaction's resume record back within seconds of the compaction's return", async () => {
	using tempDir = TempDir.createSync("@omp-compaction-end-collection-");
	const { output, result } = await probe(tempDir.path());
	console.log(`COMPACTION_END_COLLECTION ${output}`);
	const held = (memory: Memory): number => memory.heapUsed + memory.external;
	const floor = held(result.live);
	// The precondition: the record copied the cold entries.
	expect(result.recorded, output).toBe(true);
	expect(result.coldEntries, output).toBeGreaterThanOrEqual(result.entries - 2);
	const released = result.samples.find(sample => held(sample) - floor <= LEFT_OVER_BYTES);
	expect(released?.ms ?? Number.POSITIVE_INFINITY, output).toBeLessThanOrEqual(WITHIN_MS);
}, 240_000);
