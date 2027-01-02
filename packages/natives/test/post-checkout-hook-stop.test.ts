import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { runPostCheckoutHook } from "@oh-my-pi/pi-natives/vcs";
import { $ } from "bun";

/** True while `pid` runs; on Linux a process that exited and was not reaped yet counts as gone. */
async function running(pid: number): Promise<boolean> {
	try {
		process.kill(pid, 0);
	} catch {
		return false;
	}
	const stat = await Bun.file(`/proc/${pid}/stat`)
		.text()
		.catch(() => "");
	return !/^\d+ \(.*\) Z/.test(stat);
}

describe.skipIf(process.platform === "win32")("a post-checkout hook run with a signal", () => {
	let root: string;
	let repo: string;

	beforeEach(async () => {
		root = await fs.mkdtemp(path.join(os.tmpdir(), "omp-hook-stop-"));
		repo = path.join(root, "repo");
		await $`git init -q ${repo}`.quiet();
		await $`git -C ${repo} -c user.name=Probe -c user.email=probe@example.invalid -c commit.gpgsign=false commit --allow-empty -qm probe`.quiet();
		const hooks = path.join(repo, ".git", "hooks");
		await $`git -C ${repo} config core.hooksPath ${hooks}`.quiet();
	});

	afterEach(async () => {
		await fs.rm(root, { recursive: true, force: true });
	});

	it("stops the hook and the process it started once the signal aborts, and settles after both exited", async () => {
		const pidFile = path.join(root, "background.pid");
		const hook = path.join(repo, ".git", "hooks", "post-checkout");
		// The hook starts a process of its own and waits for it: neither ends by itself.
		await Bun.write(hook, `#!/bin/sh\nsleep 300 &\necho $! > "${pidFile}"\nwait\n`);
		await fs.chmod(hook, 0o755);
		const head = (await $`git -C ${repo} rev-parse HEAD`.text()).trim();
		const controller = new AbortController();
		const run = runPostCheckoutHook(repo, head, controller.signal);
		let background = 0;
		for (let tries = 0; tries < 500 && !background; tries++) {
			const text = await Bun.file(pidFile)
				.text()
				.catch(() => "");
			background = Number.parseInt(text, 10) || 0;
			if (!background) await Bun.sleep(10);
		}
		if (!background) throw new Error("Expected the hook to start its process");

		try {
			controller.abort();
			// A real bound, only for a run that does not stop the hook: the stop is done well within it.
			const result = await Promise.race([run, Bun.sleep(5_000).then(() => undefined)]);

			expect(result?.exitCode).toBeGreaterThan(128);
			expect(await running(background)).toBe(false);
		} finally {
			// A hook the run did not stop ends with its process.
			try {
				process.kill(background, "SIGKILL");
			} catch {}
			await Promise.race([run.catch(() => {}), Bun.sleep(5_000)]);
		}
	});
});
