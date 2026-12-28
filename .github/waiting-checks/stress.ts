/**
 * Many `bun test` runs at once in one temp dir, a third of them ended by SIGKILL at a random moment.
 * Each run that is not killed checks, until it ends, that its own directories are still there.
 * Exit 1 when one of them lost a directory, or when a run after all others leaves any.
 */
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";

const RUNS = 600;
const AT_ONCE = 24;
const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "stress-")));
const [project, tmp, home, shims] = ["project", "tmp", "home", "shims"].map(name => path.join(dir, name));
for (const sub of [project!, tmp!, home!, shims!]) fs.mkdirSync(sub);
fs.writeFileSync(path.join(shims!, "bun"), `#!/bin/sh\nexec ${JSON.stringify(process.execPath)} "$@"\n`, { mode: 0o755 });
const preload = path.join(process.cwd(), "scripts/test-preload.ts");
fs.writeFileSync(path.join(project!, "bunfig.toml"), `[test]\npreload = [${JSON.stringify(preload)}]\n`);
fs.writeFileSync(
	path.join(project!, "run.test.ts"),
	`import { it } from "bun:test"; import * as fs from "node:fs";
it("keeps its directories", async () => {
	const mine = [process.env.OMP_CONFIG_ROOT + "/file", process.env.PATH.split(":")[0] + "/bun"];
	fs.writeFileSync(mine[0], "mine");
	const end = Date.now() + Number(process.env.STRESS_MS);
	do {
		await Bun.sleep(5);
		for (const file of mine) if (!fs.existsSync(file)) throw new Error("LOST " + file);
	} while (Date.now() < end);
}, 60_000);`,
);
let next = 0;
const counts = { ended: 0, killed: 0, lost: 0, failedOtherwise: 0 };
const samples: string[] = [];
const one = async (kill: boolean) => {
	const ms = 20 + Math.floor(Math.random() * 200);
	const child = Bun.spawn([process.execPath, "--no-env-file", "test"], {
		cwd: project,
		env: { PATH: `${shims}:${process.env.PATH}`, HOME: home, TMPDIR: tmp, STRESS_MS: String(ms) },
		stdin: "ignore",
		stdout: "ignore",
		stderr: "pipe",
	});
	if (kill) setTimeout(() => child.kill("SIGKILL"), Math.floor(Math.random() * 200));
	const [report] = await Promise.all([new Response(child.stderr).text(), child.exited]);
	if (child.signalCode === "SIGKILL") counts.killed++;
	else if (child.exitCode === 0) counts.ended++;
	else {
		if (report.includes("LOST")) counts.lost++;
		else counts.failedOtherwise++;
		if (samples.length < 3) samples.push(report.slice(0, 600));
	}
};
await Promise.all(
	Array.from({ length: AT_ONCE }, async () => {
		while (next < RUNS) await one(next++ % 3 === 0);
	}),
);
const before = fs.readdirSync(tmp!).length;
await one(false);
const left = fs.readdirSync(tmp!);
console.log(`STRESS ${JSON.stringify({ ...counts, leftBeforeLastRun: before, left })}`);
for (const sample of samples) console.log(sample);
fs.rmSync(dir, { recursive: true, force: true });
process.exit(counts.lost + counts.failedOtherwise + left.length > 0 ? 1 : 0);
