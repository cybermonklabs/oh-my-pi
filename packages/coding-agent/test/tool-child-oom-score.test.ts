import { afterAll, expect, it } from "bun:test";
import * as fs from "node:fs";
import * as path from "node:path";
import { TempDir } from "@oh-my-pi/pi-utils";
import { runBoundedProbe } from "@oh-my-pi/pi-coding-agent/eval/probe";
import { getOrCreateSnapshot } from "@oh-my-pi/pi-coding-agent/utils/shell-snapshot";

const dirs: TempDir[] = [];
afterAll(() => {
	for (const dir of dirs.splice(0)) dir[Symbol.dispose]();
});

function hostScoreNow(): string {
	try {
		return fs.readFileSync("/proc/self/oom_score_adj", "utf8").trim();
	} catch {
		return "";
	}
}

/**
 * Put this process below the maximum, so a child at the maximum reads differently from its host. Raising needs no
 * privilege and lowering reaches the floor a privileged writer last set, which is below the maximum on an ordinary
 * machine; a floor at the maximum (a container that asks for it) refuses, and then the rows cannot tell the two
 * apart. The change holds for the rest of this process and only makes it a worse pick for the killer.
 */
function hostBelowMaximum(): string {
	if (process.platform !== "linux" || hostScoreNow() !== "1000") return hostScoreNow();
	try {
		fs.writeFileSync("/proc/self/oom_score_adj", "999");
	} catch {
		// The floor refuses; the rows say so rather than pass.
	}
	return hostScoreNow();
}

const hostScore = hostBelowMaximum();

/**
 * A program that reports its own `oom_score_adj` after the spawn has settled, so the value it writes is the one the
 * child runs with rather than the one it started with. Ignores the arguments it is given, as the shells these sites
 * spawn would use them.
 */
function reporter(): { program: string; read: () => string } {
	const dir = TempDir.createSync("omp-oom-site-");
	dirs.push(dir);
	const out = dir.join("score");
	const program = dir.join("reporter.sh");
	fs.writeFileSync(program, `#!/bin/sh\nsleep 0.3\ncat /proc/self/oom_score_adj > ${JSON.stringify(out)}\n`, {
		mode: 0o700,
	});
	return { program, read: () => (fs.existsSync(out) ? fs.readFileSync(out, "utf8").trim() : "") };
}

const runnable = process.platform === "linux" && hostScore !== "" && hostScore !== "1000";
/** Named in each row, so a skip says what it could not tell rather than only that it did not run. */
const why = runnable ? "" : " (this host sits at the maximum and cannot be lowered)";

it.skipIf(!runnable)(
	`runs an interpreter probe at the raised score${why}`,
	async () => {
		const { program, read } = reporter();
		const result = await runBoundedProbe([program], { cwd: process.cwd(), env: process.env, timeoutMs: 5_000 });
		expect(result.timedOut).toBe(false);
		expect(read()).toBe("1000");
		expect(hostScoreNow()).toBe(hostScore);
	},
	15_000,
);

it.skipIf(!runnable)(
	`runs the rc-file snapshot shell at the raised score${why}`,
	async () => {
		const { program, read } = reporter();
		const home = TempDir.createSync("omp-oom-home-");
		dirs.push(home);
		await getOrCreateSnapshot(program, { HOME: home.path(), PATH: process.env.PATH }, 5_000);
		expect(read()).toBe("1000");
		expect(hostScoreNow()).toBe(hostScore);
	},
	15_000,
);

it.skipIf(!runnable)(
	`leaves a program that is not run for a tool at the host's score${why}`,
	async () => {
		const { program, read } = reporter();
		const child = Bun.spawn([program, path.basename(program)], {
			stdin: "ignore",
			stdout: "ignore",
			stderr: "ignore",
		});
		await child.exited;
		expect(read()).toBe(hostScore);
	},
	15_000,
);
