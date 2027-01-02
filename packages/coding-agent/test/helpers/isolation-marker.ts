import * as fs from "node:fs/promises";

/** The inode of this process's PID namespace, as this build's markers record it, or `undefined` where none is read. */
export async function ownPidNamespace(): Promise<number | undefined> {
	if (process.platform !== "linux") return undefined;
	return fs.stat("/proc/self/ns/pid").then(
		stat => stat.ino,
		() => undefined,
	);
}

/**
 * The text of a slot's marker that names `fields` in this process's PID namespace, as a marker of this build names
 * it: its pid is judged here. A marker without the namespace is an older build's, which this process cannot judge
 * where it reads its own namespace.
 */
export async function markerText(fields: { pid: number; id: string; startToken?: string }): Promise<string> {
	return JSON.stringify({ ...fields, pidNamespace: await ownPidNamespace() });
}

/** The pid of a process that ran and was reaped: `kill(pid, 0)` reports ESRCH for it (until the pid is reused). */
export async function deadPid(): Promise<number> {
	const proc = Bun.spawn(["true"], { stdout: "ignore", stderr: "ignore" });
	await proc.exited;
	return proc.pid;
}

/** The start token Linux reports for `pid` (`/proc/<pid>/stat` field 22). Throws where it cannot be read. */
export async function linuxStartToken(pid: number): Promise<string> {
	const stat = await Bun.file(`/proc/${pid}/stat`).text();
	const token = stat.slice(stat.lastIndexOf(")") + 2).split(" ")[19];
	if (!token) throw new Error(`UNKNOWN: /proc/${pid}/stat names no start token`);
	return token;
}

/** Date the file `file` an hour before this host booted (`btime` in `/proc/stat`). Throws where it cannot be read. */
export async function dateBeforeBoot(file: string): Promise<void> {
	const btime = /^btime (\d+)$/m.exec(await Bun.file("/proc/stat").text());
	if (!btime) throw new Error("UNKNOWN: /proc/stat names no btime, so this host's boot time cannot be read");
	const before = Number(btime[1]) - 3600;
	await fs.utimes(file, before, before);
}

/** A process that runs until its stdin closes, as another omp process that owns a slot. */
export function liveProcess() {
	return Bun.spawn([process.execPath, "-e", "await new Response(Bun.stdin.stream()).text()"], {
		stdin: "pipe",
		stdout: "ignore",
		stderr: "inherit",
	});
}
