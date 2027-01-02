/**
 * RPC teardown with a session persistence failure still latched (`fixtures/persistence-teardown-rpc-agent.ts` in a
 * child process): the stderr line says what became of the entries. A latched failure whose outcome is unknown says
 * the store's state is unknown, not that entries are lost; a refused write says they are lost.
 *
 * Linux only: the fixture tells the append writer's descriptor by its file in `/proc/self/fd`. Elsewhere it could not
 * refuse the appends, and the rows would read a write that landed as no failure.
 */
import { afterEach, expect, it } from "bun:test";
import * as path from "node:path";
import { TempDir } from "@oh-my-pi/pi-utils";

const FIXTURE = path.join(import.meta.dir, "..", "fixtures", "persistence-teardown-rpc-agent.ts");
const STILL_FAILING = "Session persistence is still failing at shutdown";
const LOST = "unsaved entries are lost";

const cleanups: Array<() => void> = [];

afterEach(() => {
	for (const cleanup of cleanups.splice(0).reverse()) cleanup();
});

/** Run the fixture with `failure`, end its input, and give its stderr once it exited. */
async function teardown(failure: "unknown" | "refused"): Promise<{ stderr: string; exitCode: number | null }> {
	const temp = TempDir.createSync("@rpc-persistence-teardown-");
	cleanups.push(() => temp.removeSync());
	const env: Record<string, string | undefined> = {
		...process.env,
		PI_CODING_AGENT_DIR: temp.join("agent"),
		PI_NO_TITLE: "1",
	};
	delete env.OMP_SESSION_STORAGE;
	delete env.OMP_SESSION_SQL_DSN_FILE;
	const child = Bun.spawn([process.execPath, FIXTURE, failure], {
		cwd: temp.path(),
		env,
		stdin: "pipe",
		stdout: "pipe",
		stderr: "pipe",
		timeout: 30_000,
	});
	cleanups.push(() => {
		if (child.exitCode === null && child.signalCode === null) child.kill("SIGKILL");
	});
	const stderr = new Response(child.stderr).text();
	void new Response(child.stdout).text();
	child.stdin.end();
	await child.exited;
	return { stderr: await stderr, exitCode: child.exitCode };
}

for (const failure of ["unknown", "refused"] as const) {
	it.skipIf(process.platform !== "linux")(
		failure === "unknown"
			? "says the session store's state is unknown, not that entries are lost, for a latched unknown outcome"
			: "control: says unsaved entries are lost for a latched refused write",
		async () => {
			// If this regresses, RPC tells the client that entries are lost when the store may hold them.
			const { stderr, exitCode } = await teardown(failure);
			const line = stderr.split("\n").find(text => text.startsWith(STILL_FAILING));
			if (!line)
				throw new Error(`UNKNOWN: the teardown wrote no durability line (exit ${exitCode}): ${stderr.slice(-600)}`);
			expect({ lost: line.includes(LOST), unknown: line.includes("is unknown"), exitCode }).toEqual({
				lost: failure === "refused",
				unknown: failure === "unknown",
				exitCode: 1,
			});
		},
		40_000,
	);
}
