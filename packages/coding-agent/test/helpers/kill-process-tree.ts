import * as fs from "node:fs";

/** Reads one thread's list of children, `/proc/<pid>/task/<tid>/children`. */
export type ReadChildren = (path: string) => string;

/**
 * Kill process `pid` and its descendants, children first (Linux /proc; elsewhere just the process).
 *
 * The children are read from every thread's `children` file: a child that a worker thread forked is
 * listed under that thread. Where a file cannot be read (a kernel built without
 * `CONFIG_PROC_CHILDREN`, as some microVM guests are, has none), they are found by the parent pid in
 * each process's `/proc/<pid>/stat` instead. `readChildren` reads a `children` file (a test hides
 * them through it).
 */
export function killProcessTree(pid: number, readChildren: ReadChildren = path => fs.readFileSync(path, "utf8")): void {
	for (const child of childrenOf(pid, readChildren)) killProcessTree(child, readChildren);
	try {
		process.kill(pid, "SIGKILL");
	} catch {}
}

/** The children of `pid` ({@link killProcessTree}); none once it has gone, or outside Linux. */
function childrenOf(pid: number, readChildren: ReadChildren): number[] {
	if (process.platform !== "linux") return [];
	let tids: string[];
	try {
		tids = fs.readdirSync(`/proc/${pid}/task`);
	} catch {
		return [];
	}
	const children = new Set<number>();
	let byParent = false;
	for (const tid of tids) {
		try {
			for (const part of readChildren(`/proc/${pid}/task/${tid}/children`).trim().split(/\s+/)) {
				if (part) children.add(Number(part));
			}
		} catch {
			byParent = true;
		}
	}
	if (byParent) for (const child of childrenByParent(pid)) children.add(child);
	return [...children];
}

/**
 * The processes whose `/proc/<pid>/stat` names `parent` as their parent. A process that went away
 * since the listing is skipped; any other read that fails throws, so no child is passed over unseen.
 */
function childrenByParent(parent: number): number[] {
	const children: number[] = [];
	for (const name of fs.readdirSync("/proc")) {
		if (!/^\d+$/.test(name)) continue;
		let stat: string;
		try {
			stat = fs.readFileSync(`/proc/${name}/stat`, "utf8");
		} catch (error) {
			const code = (error as NodeJS.ErrnoException).code;
			if (code === "ENOENT" || code === "ESRCH") continue;
			throw error;
		}
		// The name in parentheses may hold spaces and parentheses; after the last `)` come the state and
		// the parent pid.
		const ppid = Number(stat.slice(stat.lastIndexOf(")") + 2).split(" ")[1]);
		if (ppid === parent) children.push(Number(name));
	}
	return children;
}
