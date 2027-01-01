/**
 * `inEmptyContext` runs in the async context of pi-utils' first load (src/async.ts). Each child process loads pi-utils,
 * then arms a timer through it inside a caller's store, and reports the store the callback ran in.
 */
import { afterEach, describe, expect, it } from "bun:test";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";

const fixtureDir = path.join(import.meta.dir, "fixtures");
const homes: string[] = [];

afterEach(async () => {
	await Promise.all(homes.splice(0).map(home => fs.rm(home, { recursive: true, force: true })));
});

interface Seen {
	timer: string | null;
	control: string | null;
}

/** Runs `fixture` in a new process with an empty HOME and returns what it printed. */
async function runChild(fixture: string): Promise<Seen> {
	const home = await fs.mkdtemp(path.join(os.tmpdir(), "omp-empty-context-"));
	homes.push(home);
	const proc = Bun.spawn([process.execPath, path.join(fixtureDir, fixture)], {
		cwd: path.resolve(import.meta.dir, "../../.."),
		env: { HOME: home, PATH: process.env.PATH ?? "" },
		stdin: "ignore",
		stdout: "pipe",
		stderr: "pipe",
	});
	const [stdout, stderr, exitCode] = await Promise.all([
		new Response(proc.stdout).text(),
		new Response(proc.stderr).text(),
		proc.exited,
	]);
	expect(exitCode, stderr).toBe(0);
	return JSON.parse(stdout) as Seen;
}

describe("inEmptyContext and the first load of pi-utils", () => {
	it("keeps no caller's store when pi-utils is first loaded by a static import at process start", async () => {
		const warm = await runChild("empty-context-load-warm.ts");
		// Control: a process that first loads pi-utils inside a host caller's store. The context taken then holds that
		// store, so the same check fails there.
		const cold = await runChild("empty-context-load-child.ts");
		expect({ warm, cold }).toEqual({
			warm: { timer: null, control: "arming-caller" },
			cold: { timer: "first-host-caller", control: "arming-caller" },
		});
	}, 30_000);
});
