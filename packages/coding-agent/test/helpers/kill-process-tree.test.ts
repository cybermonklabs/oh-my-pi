import { expect, it } from "bun:test";
import * as fs from "node:fs";
import { killProcessTree, type ReadChildren } from "./kill-process-tree";

/** Whether `pid` runs: it has a stat, and its state is neither zombie nor dead. */
function running(pid: number): boolean {
	let stat: string;
	try {
		stat = fs.readFileSync(`/proc/${pid}/stat`, "utf8");
	} catch {
		return false;
	}
	return !/^[ZX]/.test(stat.slice(stat.lastIndexOf(")") + 2));
}

/** A kernel built without `CONFIG_PROC_CHILDREN`: no `children` file to read. */
const hidden: ReadChildren = path => {
	throw Object.assign(new Error(`ENOENT: no such file or directory, open '${path}'`), { code: "ENOENT" });
};

const arms: [string, ReadChildren | undefined][] = [
	["as the kernel gives them", undefined],
	["hidden", hidden],
];

for (const [arm, read] of arms) {
	it.skipIf(process.platform !== "linux")(
		`killProcessTree ends the grandchildren of a tree with the children files ${arm}`,
		async () => {
			const root = Bun.spawn(["bash", "-c", "sleep 60 & echo $!; sleep 60 & echo $!; wait"], {
				stdout: "pipe",
			});
			const pids: number[] = [];
			try {
				const reader = root.stdout.getReader();
				let text = "";
				while (text.split("\n").length < 3) {
					const next = await reader.read();
					if (next.done) throw new Error(`the root ended before naming its sleeps: ${JSON.stringify(text)}`);
					text += new TextDecoder().decode(next.value);
				}
				reader.releaseLock();
				pids.push(...text.trim().split("\n").map(Number));
				// The control: the probe sees both sleeps run before the kill, so their end below is
				// the kill's.
				expect(pids.filter(running)).toEqual(pids);
				killProcessTree(root.pid, read);
				await root.exited;
				// An orphaned sleep that took the kill is reaped by init or a subreaper, which tells
				// this process nothing: its state is polled, up to 2 s.
				const deadline = Date.now() + 2_000;
				while (pids.some(running) && Date.now() < deadline) await Bun.sleep(5);
				expect(pids.filter(running)).toEqual([]);
			} finally {
				for (const pid of pids) {
					try {
						process.kill(pid, "SIGKILL");
					} catch {}
				}
				root.kill("SIGKILL");
			}
		},
		10_000,
	);
}
