// Measures what scripts/test-env.ts of the tree does in the cases the port has to get right. Prints one line per case,
// decides nothing. Run as `bun <this file>` from the tree's root; everything it starts lives in its own temp dir.
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";

const repo = process.cwd();
const preload = path.join(repo, "scripts/test-preload.ts");
const testEnv = path.join(repo, "scripts/test-env.ts");
const alive = (pid: number) => {
	try {
		process.kill(pid, 0);
		return true;
	} catch {
		return false;
	}
};
const until = async (what: () => boolean, ms: number) => {
	const end = Date.now() + ms;
	while (Date.now() < end) {
		if (what()) return true;
		await Bun.sleep(20);
	}
	return what();
};

function project(files: Record<string, string>) {
	const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "measure-")));
	for (const sub of ["project", "tmp", "home", "shims"]) fs.mkdirSync(path.join(dir, sub));
	fs.writeFileSync(path.join(dir, "project/bunfig.toml"), `[test]\npreload = [${JSON.stringify(preload)}]\n`);
	for (const [name, text] of Object.entries(files)) fs.writeFileSync(path.join(dir, "project", name), text);
	fs.writeFileSync(path.join(dir, "shims/bun"), `#!/bin/sh\nexec ${JSON.stringify(process.execPath)} "$@"\n`, { mode: 0o755 });
	const env = {
		PATH: `${dir}/shims:/usr/bin:/bin`,
		HOME: `${dir}/home`,
		TMPDIR: `${dir}/tmp`,
		MARK: `${dir}/mark`,
	};
	const start = (argv: string[], extra: Record<string, string> = {}) =>
		Bun.spawn(argv, { cwd: `${dir}/project`, env: { ...env, ...extra }, stdin: "ignore", stdout: "pipe", stderr: "pipe" });
	const left = () => fs.readdirSync(`${dir}/tmp`).filter(n => n.startsWith("omp-test-")).map(n => n.split("-")[2]).sort();
	return { dir, start, left, mark: env.MARK };
}
const bunTest = (...args: string[]) => [process.execPath, "--no-env-file", "test", ...args];
const say = (name: string, value: unknown) => console.log(`MEASURE ${name}: ${JSON.stringify(value)}`);

// 1. A test that never yields, stopped by a signal.
for (const signal of ["SIGTERM", "SIGINT"] as const) {
	const p = project({
		"spin.test.ts": `import { it } from "bun:test"; import * as fs from "node:fs";
it("spins", () => { fs.writeFileSync(process.env.MARK, String(process.pid)); while (true) {} }, 600_000);`,
	});
	const run = p.start(bunTest());
	await until(() => fs.existsSync(p.mark), 30_000);
	const pid = run.pid;
	run.kill(signal);
	const ended = await until(() => !alive(pid) || run.exitCode !== null || run.signalCode !== null, 10_000);
	say(`a test that never yields gets ${signal}`, { endedWithin10s: ended, signalCode: run.signalCode, left: p.left() });
	run.kill("SIGKILL");
	await run.exited;
	fs.rmSync(p.dir, { recursive: true, force: true });
}

// 2. A runner like scripts/ci-test-ts.ts gives its child the environment it made, and is ended alone. Its child, a
// test run, goes on. Does the child keep the `bun` first on its PATH, before and after another run starts?
for (const signal of ["SIGTERM", "SIGKILL"] as const) {
	const p = project({
		"hang.test.ts": `import { it } from "bun:test"; import * as fs from "node:fs";
it("hangs", async () => { fs.writeFileSync(process.env.MARK, JSON.stringify({ pid: process.pid, first: process.env.PATH.split(":")[0] })); await new Promise(() => {}); }, 600_000);`,
		"quick.test.ts": `import { it } from "bun:test"; it("ends", () => {});`,
		"runner.ts": `import { createTestChildEnv } from ${JSON.stringify(testEnv)};
const env = createTestChildEnv(process.env);
await Bun.spawn([process.execPath, "--no-env-file", "test", "./hang.test.ts"], { env, stdin: "ignore", stdout: "ignore", stderr: "ignore" }).exited;`,
	});
	const runner = p.start([process.execPath, "--no-env-file", "runner.ts"]);
	await until(() => fs.existsSync(p.mark) && fs.readFileSync(p.mark, "utf8").endsWith("}"), 30_000);
	const { pid, first } = JSON.parse(fs.readFileSync(p.mark, "utf8"));
	const before = fs.existsSync(path.join(first, "bun"));
	runner.kill(signal);
	await runner.exited;
	await Bun.sleep(200);
	const afterEnd = fs.existsSync(path.join(first, "bun"));
	await p.start(bunTest("./quick.test.ts")).exited;
	const afterNext = fs.existsSync(path.join(first, "bun"));
	say(`a runner ends on ${signal}, its test run goes on`, { first: path.basename(first).split("-").slice(0, 3).join("-"), childAlive: alive(pid), before, afterEnd, afterNextRun: afterNext });
	if (alive(pid)) process.kill(pid, "SIGKILL");
	await until(() => !alive(pid), 5_000);
	await p.start(bunTest("./quick.test.ts")).exited;
	say(`  and after the child ended and one more run`, { left: p.left() });
	fs.rmSync(p.dir, { recursive: true, force: true });
}

// 3. A directory that cannot be removed: what the run reports.
for (const passes of [true, false]) {
	const p = project({
		"locked.test.ts": `import { expect, it } from "bun:test"; import * as fs from "node:fs";
it("leaves a directory nobody may write", () => { const d = process.env.OMP_CONFIG_ROOT + "/locked"; fs.mkdirSync(d); fs.writeFileSync(d + "/file", ""); fs.chmodSync(d, 0o500); expect(1).toBe(${passes ? 1 : 2}); });`,
	});
	const run = p.start(bunTest());
	const [err] = await Promise.all([new Response(run.stderr).text(), run.exited]);
	say(`a ${passes ? "passing" : "failing"} test leaves a directory that cannot be removed`, { exit: run.exitCode, left: p.left(), stderr: err.slice(-900) });
	for (const n of fs.readdirSync(`${p.dir}/tmp`)) if (fs.existsSync(`${p.dir}/tmp/${n}/locked`)) fs.chmodSync(`${p.dir}/tmp/${n}/locked`, 0o700);
	fs.rmSync(p.dir, { recursive: true, force: true });
}

// 4. A hook of a preload that blocks longer than the hook's bound (Bun's own, not scripts/test-env.ts).
for (const [label, options] of [["no bound of its own", ""], ["a bound of 60 s", ", 60_000"], ["the bound 0", ", 0"]]) {
	const p = project({ "a.test.ts": `import { it } from "bun:test"; it("ends", () => {});` });
	fs.writeFileSync(path.join(p.dir, "project/slow.ts"), `import { afterAll } from "bun:test"; afterAll(() => Bun.sleepSync(6_500)${options});\n`);
	fs.writeFileSync(path.join(p.dir, "project/bunfig.toml"), `[test]\npreload = ["./slow.ts"]\n`);
	const run = p.start(bunTest());
	const [err] = await Promise.all([new Response(run.stderr).text(), run.exited]);
	say(`a hook that blocks 6.5 s with ${label}`, { exit: run.exitCode, stderr: err.slice(-400) });
	fs.rmSync(p.dir, { recursive: true, force: true });
}

// 5. process.exit in a test, and a run that ends normally.
for (const [label, text] of [["process.exit", "process.exit(0)"], ["a normal end", "1"]]) {
	const p = project({ "a.test.ts": `import { it } from "bun:test"; it("ends", () => { ${text}; });` });
	await p.start(bunTest()).exited;
	say(label, { left: p.left() });
	fs.rmSync(p.dir, { recursive: true, force: true });
}

// 6. What one start costs in a temp dir with many entries, and what the preload costs in all.
{
	const p = project({ "a.test.ts": `import { it } from "bun:test"; it("ends", () => {});` });
	for (const many of [0, 20_000]) {
		for (let i = 0; i < many; i++) fs.mkdirSync(`${p.dir}/tmp/some-other-dir-${i}`);
		const times: number[] = [];
		for (let i = 0; i < 9; i++) {
			const t = performance.now();
			await p.start(bunTest()).exited;
			times.push(Math.round(performance.now() - t));
		}
		say(`a one-test run with ${many} other entries in the temp dir, ms`, times.sort((a, b) => a - b));
	}
	fs.rmSync(p.dir, { recursive: true, force: true });
}
