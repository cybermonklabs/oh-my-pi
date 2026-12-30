import { describe, expect, it } from "bun:test";
import * as path from "node:path";

const PROBE_PATH = path.join(import.meta.dir, "fixtures", "terminate-unpinnable-probe.ts");

interface Reading {
	free: number;
	children: number;
	held: number;
	outcome: { resolved: boolean } | { rejected: string };
	rootEnded: boolean;
	alive: number;
}

async function probe(free: number): Promise<Reading> {
	// A low descriptor limit, so the probe can run its descriptors out fast.
	const child = Bun.spawn(["sh", "-c", 'ulimit -n 256 && exec "$0" "$@"', process.execPath, PROBE_PATH], {
		env: { ...process.env, PROBE_FREE: String(free) },
		stdin: "ignore",
		stdout: "pipe",
		stderr: "pipe",
	});
	const [stdout, stderr, code] = await Promise.all([
		new Response(child.stdout).text(),
		new Response(child.stderr).text(),
		child.exited,
	]);
	if (code !== 0) throw new Error(`the probe exited ${code}: ${stderr}`);
	const reading = JSON.parse(stdout.trim()) as Reading;
	console.log(JSON.stringify(reading));
	return reading;
}

// The Rust walk now names a child it cannot pin; the addon's terminate()
// stays best effort and answers as it did before that, with each child it
// could not pin left as it is.
describe.skipIf(process.platform !== "linux")("Process.terminate with children it cannot pin", () => {
	for (const free of [0, 1, 2]) {
		it(`resolves true with ${free} descriptor(s) left`, async () => {
			const reading = await probe(free);
			expect(reading.children).toBe(17);
			expect(reading.held).toBeGreaterThan(0);
			expect(reading.outcome).toEqual({ resolved: true });
			expect(reading.rootEnded).toBe(true);
			// With one descriptor left the list reads and no child pins: the
			// children the walk could not pin still run, so the case was had.
			if (free === 1) expect(reading.alive).toBeGreaterThan(0);
		}, 30_000);
	}
});
