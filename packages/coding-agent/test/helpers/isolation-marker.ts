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
 * The text of a slot's marker, or of a baseline's record, that names `fields` in this process's PID namespace, as a
 * marker of this build names it: its pid is judged here. A marker without the namespace is an older build's, which
 * this process cannot judge where it reads its own namespace.
 */
export async function markerText(fields: {
	pid: number;
	id: string;
	startToken?: string;
	launch?: string;
}): Promise<string> {
	return JSON.stringify({ ...fields, pidNamespace: await ownPidNamespace() });
}

/** This host's boot time in seconds since the epoch (`btime` in `/proc/stat`). Throws where it cannot be read. */
export async function hostBootSeconds(): Promise<number> {
	const btime = /^btime (\d+)$/m.exec(await Bun.file("/proc/stat").text());
	if (!btime) throw new Error("UNKNOWN: /proc/stat names no btime, so this host's boot time cannot be read");
	return Number(btime[1]);
}

/** Date the record file `file` an hour before this host booted, as a record a run wrote before the boot. */
export async function dateBeforeBoot(file: string): Promise<void> {
	const before = (await hostBootSeconds()) - 3600;
	await fs.utimes(file, before, before);
}
