/**
 * A compaction of a long session brings no older body back into memory: soon after `session.compact()` returns, the
 * process holds little beyond what it holds after two full collections. The probe runs a real compaction in its own
 * process and reads the process's memory, starting no collection, from the compaction's end event to 10 s after
 * `compact()` returns; the live memory after two full collections at the end is the floor.
 */
import { expect, it } from "bun:test";
import * as path from "node:path";
import { TempDir } from "@oh-my-pi/pi-utils";

const probePath = path.join(import.meta.dir, "../fixtures/compaction-end-collection-probe.ts");
const MIB = 1024 * 1024;
/** What may stay in memory above the live floor after the compaction: the file's bodies are four times as much. */
const LEFT_OVER_BYTES = 32 * MIB;
/** How long after `compact()` returns the memory may take to come down to that. */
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

it("holds no older body in memory within seconds of the compaction's return", async () => {
	using tempDir = TempDir.createSync("@omp-compaction-end-collection-");
	const { output, result } = await probe(tempDir.path());
	console.log(`COMPACTION_END_COLLECTION ${output}`);
	const held = (memory: Memory): number => memory.heapUsed + memory.external;
	const floor = held(result.live);
	// The precondition: the older bodies are in the store.
	expect(result.coldEntries, output).toBeGreaterThanOrEqual(result.entries - 2);
	const released = result.samples.find(sample => held(sample) - floor <= LEFT_OVER_BYTES);
	expect(released?.ms ?? Number.POSITIVE_INFINITY, output).toBeLessThanOrEqual(WITHIN_MS);
}, 240_000);
