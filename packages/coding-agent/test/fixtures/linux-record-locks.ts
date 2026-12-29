import { dlopen, ptr } from "bun:ffi";
import { closeSync, openSync } from "node:fs";

const F_GETLK = 5;
const F_OFD_GETLK = 36;
const F_WRLCK = 1;
const F_UNLCK = 2;

interface RecordLock {
	readonly file: string;
	readonly type: number;
	readonly start: string;
	readonly length: string;
	readonly ownerPid: number;
}

/** Read conflicts in a separate process, which cannot drop the caller's POSIX locks. */
export async function observeLinuxRecordLocks(...paths: string[]): Promise<RecordLock[]> {
	const child = Bun.spawn([process.execPath, import.meta.path, ...paths], { stdout: "pipe", stderr: "pipe" });
	const [status, text, error] = await Promise.all([
		child.exited,
		new Response(child.stdout).text(),
		new Response(child.stderr).text(),
	]);
	if (status !== 0) throw new Error(`Could not observe the SQLite locks: ${error}`);
	return JSON.parse(text) as RecordLock[];
}

/** Inspect locks held by another process. Use the child observer for locks owned here. */
export function observeRecordLocks(paths: string[]): RecordLock[] {
	// The supported x64 and arm64 Linux builds use this LP64 flock layout.
	const symbols = { fcntl: { args: ["i32", "i32", "ptr"], returns: "i32" } } as const;
	const arch = process.arch === "arm64" ? "aarch64" : "x86_64";
	let libc;
	try {
		libc = dlopen("libc.so.6", symbols);
	} catch {
		libc = dlopen(`/lib/ld-musl-${arch}.so.1`, symbols);
	}
	const locks = new Map<string, RecordLock>();
	try {
		for (const file of paths) {
			const fd = openSync(file, "r");
			try {
				for (const query of [F_GETLK, F_OFD_GETLK]) {
					let next = 0n;
					const request = new Uint8Array(32);
					const flock = new DataView(request.buffer);
					for (;;) {
						request.fill(0);
						flock.setInt16(0, F_WRLCK, true);
						flock.setBigInt64(8, next, true);
						if (libc.symbols.fcntl(fd, query, ptr(request)) !== 0) {
							throw new Error(`fcntl(${query}) failed for ${file}`);
						}
						const type = flock.getInt16(0, true);
						if (type === F_UNLCK) break;
						const start = flock.getBigInt64(8, true);
						const length = flock.getBigInt64(16, true);
						// Linux can return the same conflict for both queries. Older gVisor
						// can report shared locks only through their own command family.
						const range = { file, type, start: String(start), length: String(length) };
						const key = JSON.stringify(range);
						if (!locks.has(key)) locks.set(key, { ...range, ownerPid: flock.getInt32(24, true) });
						if (length === 0n) break;
						if (start + length <= next) throw new Error(`fcntl(${query}) did not advance the query for ${file}`);
						next = start + length;
					}
				}
			} finally {
				closeSync(fd);
			}
		}
		return [...locks.values()];
	} finally {
		libc.close();
	}
}

if (import.meta.main) console.log(JSON.stringify(observeRecordLocks(process.argv.slice(2))));
