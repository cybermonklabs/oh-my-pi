import { expect, test } from "bun:test";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";

const git = Bun.which("git");
if (!git) throw new Error("UNKNOWN: git executable unavailable");
const statusFixture = path.join(import.meta.dir, "fixtures/status-line-child-reads-probe.ts");
const quote = (text: string) => `'${text.replaceAll("'", "'\\''")}'`;
const mark = (dir: string, file: string) => path.join(dir, file);

function run(dir: string, ...args: string[]) {
	return Bun.spawnSync([git!, ...args], { cwd: dir, stdout: "pipe", stderr: "pipe" });
}
function checked(dir: string, ...args: string[]) {
	const cmd = run(dir, ...args);
	if (cmd.exitCode !== 0) throw new Error(`UNKNOWN: git ${args.join(" ")} failed: ${cmd.stderr}`);
}
async function waitFor(test: () => boolean, what: string, ms = 10_000) {
	const by = performance.now() + ms;
	while (performance.now() < by) {
		if (test()) return;
		await Bun.sleep(10);
	}
	throw new Error(`UNKNOWN: did not observe ${what}`);
}
function state(pid: number) {
	try {
		const stat = fs.readFileSync(`/proc/${pid}/stat`, "utf8");
		return stat[stat.lastIndexOf(")") + 2];
	} catch {
		return undefined;
	}
}
function live(pid: number) {
	const procState = state(pid);
	return Boolean(procState && procState !== "Z");
}
function repo(root: string, reftable = false) {
	const dir = mark(root, "repo");
	fs.mkdirSync(dir);
	checked(dir, "init", "-q", "-b", "main", ...(reftable ? ["--ref-format=reftable"] : []));
	fs.writeFileSync(mark(dir, "f"), "tracked\n");
	checked(dir, "add", "f");
	checked(dir, "-c", "user.email=probe@example.invalid", "-c", "user.name=Probe", "commit", "-qm", "seed");
	return dir;
}
function shim(root: string, text: string) {
	const bin = mark(root, "bin");
	fs.mkdirSync(bin);
	fs.writeFileSync(mark(bin, "git"), `#!/bin/sh\n${text}\nexec ${quote(git!)} "$@"\n`, { mode: 0o755 });
	return { ...process.env, PATH: `${bin}:${process.env.PATH}` };
}

async function afterPostmortem(stopGit: boolean) {
	const root = fs.mkdtempSync(path.join(os.tmpdir(), "omp-stopped-index-writer-"));
	let writer: number | undefined;
	let app: Bun.Subprocess | undefined;
	try {
		const checkout = repo(root);
		fs.unlinkSync(mark(checkout, ".git/index"));
		checked(checkout, "read-tree", "HEAD");
		fs.writeFileSync(mark(checkout, "new"), "to be staged\n");
		const lock = mark(checkout, ".git/index.lock");
		const fifo = mark(root, "input");
		expect(Bun.spawnSync(["mkfifo", fifo]).exitCode).toBe(0);
		const pidFile = mark(root, "writer.pid");
		const gate = mark(root, "fixture.pids");
		const env = shim(
			root,
			`
case " $* " in
  *' update-index '*' --refresh '*)
    printf '%s\\n' "$$" > ${quote(pidFile)}
    exec 9<> ${quote(fifo)}
    exec ${quote(git!)} update-index --index-info <&9
    ;;
esac`,
		);
		app = Bun.spawn([process.execPath, statusFixture, checkout, gate, "postmortem", "2000", "git"], {
			env,
			stdout: "pipe",
			stderr: "pipe",
		});
		await waitFor(() => fs.existsSync(pidFile) && fs.existsSync(lock), "the real Git writer owning index.lock");
		writer = Number(fs.readFileSync(pidFile, "utf8").trim());
		expect(live(writer)).toBe(true);
		expect(fs.readFileSync(`/proc/${writer}/cmdline`, "utf8")).toContain("update-index\0--index-info");
		const before = run(checkout, "add", "new");
		expect(before.exitCode).toBe(128);
		expect(before.stderr.toString()).toContain("index.lock");
		if (stopGit) {
			process.kill(writer, "SIGSTOP");
			await waitFor(() => state(writer!) === "T", "the lock owner stopped before teardown");
		}
		fs.writeFileSync(gate, `${writer}\n`);
		await waitFor(() => app!.exitCode !== null, "the status-line probe to exit", 7500);
		const exitCode = await app.exited;
		const stdout = await new Response(app.stdout as ReadableStream).text();
		const stderr = await new Response(app.stderr as ReadableStream).text();
		expect({ exitCode, stderr }).toEqual({ exitCode: 0, stderr: "" });
		expect(stdout).toContain('"aliveBefore":true');
		// Git's SIGTERM handler runs in a different process after postmortem exits: give it
		// 5 s, stopped or not (a stopped writer runs it only once something continues it).
		const by = performance.now() + 5000;
		while ((fs.existsSync(lock) || live(writer)) && performance.now() < by) await Bun.sleep(10);
		const after = run(checkout, "add", "new");
		const report = {
			exitCode: after.exitCode,
			lock: fs.existsSync(lock),
			writer: state(writer),
			stderr: after.stderr.toString(),
		};
		console.log("STOPPED-WRITER-POSTMORTEM", JSON.stringify({ stopGit, ...report }));
		if (stopGit && live(writer)) {
			// Clean up after a writer still stopped: resume it, and its handler removes the lock.
			process.kill(writer, "SIGCONT");
			await waitFor(() => !fs.existsSync(lock) && !live(writer!), "SIGTERM to remove the real Git lock");
			checked(checkout, "add", "new");
		}
		return report;
	} finally {
		if (app && app.exitCode === null) app.kill("SIGKILL");
		if (writer && live(writer)) process.kill(writer, "SIGKILL");
		if (app) await app.exited;
		fs.rmSync(root, { recursive: true, force: true });
	}
}

test("control: after ordinary SIGTERM cleanup, the next Git add succeeds", async () => {
	expect((await afterPostmortem(false)).exitCode).toBe(0);
}, 30_000);

test("the next Git add succeeds after postmortem exits during a stopped index refresh", async () => {
	const report = await afterPostmortem(true);
	expect({ exitCode: report.exitCode, lock: report.lock }).toEqual({ exitCode: 0, lock: false });
}, 30_000);
