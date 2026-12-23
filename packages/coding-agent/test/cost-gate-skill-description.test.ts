import { afterAll, beforeAll, expect, it } from "bun:test";
import * as path from "node:path";
import * as os from "node:os";
import { createProductionChildEnv } from "../../../scripts/test-env";
import { IsolatedDaemon } from "./fixtures/daemon-harness";

const fixture = path.join(import.meta.dir, "fixtures/cost-gate-skill-description.ts");

// The fixture is not a test runner, so its skill compression needs a daemon this file can shut down.
let daemon: IsolatedDaemon | undefined;
beforeAll(async () => {
	daemon = await IsolatedDaemon.create();
});
// dispose() can wait 10 s for the daemon; Bun gives a hook only 5 s without --timeout.
afterAll(async () => {
	await daemon?.dispose();
}, 15_000);

async function run(mode: "supplied" | "root" | "metered" | "queued"): Promise<{ calls: number; spent: number }> {
	if (!daemon) throw new Error("The isolated daemon was not created");
	// Production fixtures get a private home and no machine credentials or test-runtime marker.
	const child = Bun.spawn([process.execPath, fixture, mode], {
		env: {
			...createProductionChildEnv(),
			OMP_DAEMON_DIR: daemon.dir,
			// Share only Bun's transpiler cache, not the developer's configuration or state.
			BUN_RUNTIME_TRANSPILER_CACHE_PATH: path.join(os.homedir(), ".bun", "install", "cache", "@t@"),
		},
		stdin: "ignore",
		stdout: "pipe",
		stderr: "pipe",
	});
	try {
		const [stdout, stderr, exitCode] = await Promise.all([
			new Response(child.stdout).text(),
			new Response(child.stderr).text(),
			child.exited,
		]);
		if (exitCode !== 0) throw new Error(stderr);
		return JSON.parse(stdout);
	} finally {
		child.kill();
		await child.exited;
	}
}

it.each([
	["supplied", 0, 1],
	["root", 0, 1],
	["metered", 1, 1.25],
	["queued", 1, 1],
] as const)(
	"applies the session-tree budget to startup skill compression: %s",
	async (mode, calls, spent) => {
		expect(await run(mode)).toEqual({ calls, spent });
	},
	15_000,
);
