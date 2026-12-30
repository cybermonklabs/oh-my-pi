// A root shell with sleeping children, then `Process.terminate()` on it with
// this process's descriptors run out but `PROBE_FREE` of them: one pidfd
// and one /proc read at a time is what a pin takes, so with one free the
// children list reads and each child is left unpinned.
import * as fs from "node:fs";
import { Process } from "../../native/index.js";

const free = Number(process.env.PROBE_FREE);
if (!Number.isSafeInteger(free) || free < 0) {
	throw new Error(`invalid PROBE_FREE: ${String(process.env.PROBE_FREE)}`);
}
const CHILDREN = 17;

interface Stat {
	state: string;
	parent: number;
	start: string;
}

function readStat(pid: number): Stat | null {
	let text: string;
	try {
		text = fs.readFileSync(`/proc/${pid}/stat`, "latin1");
	} catch (error) {
		const code = (error as NodeJS.ErrnoException).code;
		if (code === "ENOENT" || code === "ESRCH") return null;
		throw error;
	}
	const fields = text.slice(text.lastIndexOf(")") + 2).split(" ");
	return { state: fields[0], parent: Number(fields[1]), start: fields[19] };
}

function childrenOf(parent: number): { pid: number; start: string }[] {
	const found: { pid: number; start: string }[] = [];
	for (const name of fs.readdirSync("/proc")) {
		if (!/^\d+$/.test(name)) continue;
		const stat = readStat(Number(name));
		if (stat?.parent === parent && stat.state !== "Z") found.push({ pid: Number(name), start: stat.start });
	}
	return found;
}

function running(child: { pid: number; start: string }): boolean {
	const stat = readStat(child.pid);
	return stat !== null && stat.start === child.start && stat.state !== "Z";
}

const shell = Bun.spawn(["sh", "-c", `i=0; while [ $i -lt ${CHILDREN} ]; do sleep 60 & i=$((i+1)); done; wait`], {
	detached: true,
	stdio: ["ignore", "ignore", "ignore"],
});
try {
	let sleeps = childrenOf(shell.pid);
	const deadline = performance.now() + 10_000;
	while (sleeps.length < CHILDREN && performance.now() < deadline) {
		await Bun.sleep(20);
		sleeps = childrenOf(shell.pid);
	}
	const root = Process.fromPid(shell.pid);
	if (!root) throw new Error("the root cannot be pinned");
	// The native runtime that runs terminate() starts on its first call: a
	// wait starts it while descriptors are left.
	await root.waitForExit({ timeoutMs: 1 });

	const held: number[] = [];
	let outcome: { resolved: boolean } | { rejected: string };
	try {
		try {
			for (;;) held.push(fs.openSync("/dev/null", "r"));
		} catch (error) {
			if ((error as NodeJS.ErrnoException).code !== "EMFILE") throw error;
		}
		for (let i = 0; i < free; i++) {
			const fd = held.pop();
			if (fd !== undefined) fs.closeSync(fd);
		}
		try {
			outcome = { resolved: await root.terminate({ gracefulMs: 200, timeoutMs: 2_000 }) };
		} catch (error) {
			outcome = { rejected: error instanceof Error ? error.message : String(error) };
		}
	} finally {
		for (const fd of held) fs.closeSync(fd);
	}
	const rootEnded = (await Promise.race([shell.exited.then(() => true), Bun.sleep(2_000).then(() => false)])) === true;
	const alive = sleeps.filter(running).length;
	process.stdout.write(
		`${JSON.stringify({ free, children: sleeps.length, held: held.length, outcome, rootEnded, alive })}\n`,
	);
} finally {
	try {
		process.kill(-shell.pid, "SIGKILL");
	} catch {}
}
