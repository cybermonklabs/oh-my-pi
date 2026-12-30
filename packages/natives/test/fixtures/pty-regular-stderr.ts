// Holds descriptors 48 and 192 open without close-on-exec under RLIMIT_NOFILE 128/128, and refuses close_range and
// getdents64 (ENOSYS), so a PTY child counts to the hard limit and leaves 192 open: the counted warning is due.
// Descriptor 2 is a REGULAR FILE opened O_WRONLY|O_CREAT|O_APPEND|O_NONBLOCK, the way omp's stderr guard opens the
// omp log file it points descriptor 2 at while the TUI runs (packages/utils/src/stderr-guard.ts). Linux x64/arm64.
//
// Modes:
//   eagain      pwritev2(2, .., RWF_NOWAIT) returns EAGAIN: what btrfs returns for every buffered RWF_NOWAIT write
//               to a copy-on-write file, and xfs whenever the file's mtime or ctime needs an update. A plain write(2)
//               still works.
//   eopnotsupp  control: pwritev2(2, .., RWF_NOWAIT) returns EOPNOTSUPP: what ext4 and tmpfs return.
//   real        control: nothing planted on pwritev2: the kernel's own answer for this file.
// Prints `RESULTS:{...}` with the warning lines the file holds 3 s after the spawn.
import { dlopen, FFIType, ptr, read } from "bun:ffi";
import { closeSync, existsSync, mkdtempSync, openSync, readFileSync, constants as C } from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { PtySession } from "../../native/index.js";

process.on("uncaughtException", error => {
	console.log(`FIXTURE_ERROR:${error?.stack ?? error}`);
	process.exit(3);
});
process.on("unhandledRejection", error => {
	console.log(`FIXTURE_ERROR:${(error as Error)?.stack ?? error}`);
	process.exit(3);
});
const mode = process.argv[2] ?? "";
if (!["eagain", "eopnotsupp", "real"].includes(mode)) throw new Error(`unknown mode ${mode}`);
const numbers = {
	x64: { closeRange: 436, getdents64: 217, pwritev2: 328, seccomp: 317, write: 1 },
	arm64: { closeRange: 436, getdents64: 61, pwritev2: 287, seccomp: 277, write: 64 },
}[process.arch as "x64" | "arm64"];
if (!numbers) throw new Error(`no syscall numbers for ${process.arch}`);
const ENOSYS = 38;
const EAGAIN = 11;
const EOPNOTSUPP = 95;
const RWF_NOWAIT = 8;
const F_DUPFD_CLOEXEC = 1030;
const F_GETFD = 1;

const libc = dlopen("libc.so.6", {
	dup2: { args: [FFIType.i32, FFIType.i32], returns: FFIType.i32 },
	fcntl: { args: [FFIType.i32, FFIType.i32, FFIType.i32], returns: FFIType.i32 },
	setrlimit: { args: [FFIType.i32, FFIType.ptr], returns: FFIType.i32 },
	prctl: { args: [FFIType.i32, FFIType.u64, FFIType.u64, FFIType.u64, FFIType.u64], returns: FFIType.i32 },
	syscall: { args: [FFIType.i64, FFIType.i64, FFIType.i64, FFIType.i64], returns: FFIType.i64 },
	pwritev2: { args: [FFIType.i32, FFIType.ptr, FFIType.i32, FFIType.i64, FFIType.i32], returns: FFIType.i64 },
	getpid: { args: [], returns: FFIType.i32 },
	__errno_location: { args: [], returns: FFIType.ptr },
}).symbols;
const errno = (): number => read.i32(libc.__errno_location()!, 0);
const writeFd2 = (text: string): number => {
	const data = new TextEncoder().encode(text);
	return Number(libc.syscall(numbers.write, 2, BigInt(ptr(data)), data.length));
};
const nowaitFd2 = (text: string): { ret: number; errno: number } => {
	const data = new TextEncoder().encode(text);
	const iov = new BigUint64Array([BigInt(ptr(data)), BigInt(data.length)]);
	const ret = Number(libc.pwritev2(2, ptr(iov), 1, -1n, RWF_NOWAIT));
	return { ret, errno: ret < 0 ? errno() : 0 };
};

// Descriptors 48 and 192 open without close-on-exec, then both limits lowered to 128.
const devnull = openSync("/dev/null", "r");
for (const fd of [48, 192]) if (libc.dup2(devnull, fd) !== fd) throw new Error(`dup2 ${fd}: ${errno()}`);
closeSync(devnull);
if (libc.setrlimit(7, ptr(new BigUint64Array([128n, 128n]))) !== 0) throw new Error(`setrlimit: ${errno()}`);
if (libc.fcntl(192, F_GETFD, 0) !== 0) throw new Error("control: 192 is not open without close-on-exec");

// The regular file descriptor 2 will be, opened as the stderr guard opens the omp log.
const dir = process.argv[3] ?? mkdtempSync(path.join(os.tmpdir(), "pty-regular-stderr-"));
const logPath = path.join(dir, "omp.log");
const logFd = openSync(logPath, C.O_WRONLY | C.O_CREAT | C.O_APPEND | C.O_NONBLOCK);
const fsType = (() => {
	let best = { type: "?", mount: "" };
	for (const line of readFileSync("/proc/self/mounts", "utf8").split("\n")) {
		const [, mount, type] = line.split(" ");
		if (mount && type && `${dir}/`.startsWith(`${mount.replace(/\/$/, "")}/`) && mount.length >= best.mount.length) {
			best = { type, mount };
		}
	}
	return best.type;
})();
const savedStderr = libc.fcntl(2, F_DUPFD_CLOEXEC, 3);
if (savedStderr < 3) throw new Error(`save stderr: ${errno()}`);
if (libc.dup2(logFd, 2) !== 2) throw new Error(`stderr: ${errno()}`);

// The seccomp filter, on every thread: close_range and getdents64 refused (ENOSYS); in eagain/eopnotsupp also
// pwritev2 on descriptor 2 with flags RWF_NOWAIT (args[0] = 2, args[5] = RWF_NOWAIT) answered with that errno.
const LD = 0x20;
const JEQ = 0x15;
const RET = 0x06;
const ALLOW = 0x7fff0000;
const err = (code: number) => 0x00050000 | code;
const program: Array<[number, number, number, number]> = [
	[LD, 0, 0, 0],
	[JEQ, 0, 1, numbers.closeRange],
	[RET, 0, 0, err(ENOSYS)],
	[JEQ, 0, 1, numbers.getdents64],
	[RET, 0, 0, err(ENOSYS)],
];
const planted = mode === "eagain" ? EAGAIN : mode === "eopnotsupp" ? EOPNOTSUPP : undefined;
if (planted !== undefined) {
	program.push(
		[JEQ, 0, 5, numbers.pwritev2],
		[LD, 0, 0, 16],
		[JEQ, 0, 3, 2],
		[LD, 0, 0, 16 + 8 * 5],
		[JEQ, 0, 1, RWF_NOWAIT],
		[RET, 0, 0, err(planted)],
	);
}
program.push([RET, 0, 0, ALLOW]);
const filter = new DataView(new ArrayBuffer(8 * program.length));
program.forEach(([code, jt, jf, k], at) => {
	filter.setUint16(8 * at, code, true);
	filter.setUint8(8 * at + 2, jt);
	filter.setUint8(8 * at + 3, jf);
	filter.setUint32(8 * at + 4, k, true);
});
const fprog = new DataView(new ArrayBuffer(16));
fprog.setUint16(0, program.length, true);
fprog.setBigUint64(8, BigInt(ptr(filter)), true);
if (libc.prctl(38, 1n, 0n, 0n, 0n) !== 0) throw new Error(`NO_NEW_PRIVS: ${errno()}`);
if (Number(libc.syscall(numbers.seccomp, 1, 1, BigInt(ptr(fprog)))) !== 0) throw new Error(`seccomp: ${errno()}`);

// Controls, each in this process (and so in the PTY child it forks).
const controls: Record<string, unknown> = { fsType };
const cr = Number(libc.syscall(numbers.closeRange, 300, 300, 4));
if (cr !== -1 || errno() !== ENOSYS) throw new Error(`control: close_range not refused (${cr}, ${errno()})`);
// The planted answer holds for RWF_NOWAIT on fd 2, and a plain write(2) to the same file takes a whole line.
const probe = nowaitFd2("\n");
controls.nowaitOneByte = probe;
if (planted !== undefined && (probe.ret !== -1 || probe.errno !== planted)) {
	throw new Error(`control: pwritev2 RWF_NOWAIT on fd 2 gave ${JSON.stringify(probe)}, not errno ${planted}`);
}
const line = "control: the stderr file takes a plain write\n";
const wrote = writeFd2(line);
if (wrote !== line.length) throw new Error(`control: plain write to the stderr file gave ${wrote} (${errno()})`);
controls.plainWrite = wrote;

const check = 'printf FD_RESULT:; for fd in 48 192; do [ -e /proc/self/fd/$fd ] && printf "%s," $fd; done; echo';
const startChild = async (): Promise<string> => {
	let output = "";
	return await new PtySession()
		.startArgv(
			{ application: "/bin/sh", args: ["-c", check], cwd: import.meta.dir, timeoutMs: 8_000, cols: 80, rows: 24 },
			(error, chunk) => {
				if (error) throw error;
				output += chunk;
			},
		)
		.then(
			result => /FD_RESULT:[\d,]*/.exec(output)?.[0] ?? `no FD_RESULT (exit ${result.exitCode})`,
			(error: Error) => `SPAWN_ERROR:${error.message}`,
		);
};
// The addon's warning thread, found by stat-ing /proc/self/task/<tid>/comm (getdents64 is refused here).
const warningThread = (): { tid: number; switches: number } | undefined => {
	const pid = libc.getpid();
	for (let tid = pid; tid < pid + 20_000; tid++) {
		const comm = `/proc/self/task/${tid}/comm`;
		if (!existsSync(comm)) continue;
		try {
			if (!readFileSync(comm, "utf8").startsWith("pi-natives-warn")) continue;
			const status = readFileSync(`/proc/self/task/${tid}/status`, "utf8");
			return { tid, switches: Number(/voluntary_ctxt_switches:\s+(\d+)/.exec(status)?.[1] ?? -1) };
		} catch {}
	}
	return undefined;
};
const warningLines = () =>
	readFileSync(logPath, "utf8")
		.split("\n")
		.filter(line => line.startsWith("pi-natives: warning:"));

const first = await startChild();
const t1 = warningThread();
await Bun.sleep(3_000);
const t2 = warningThread();
const before = warningLines();
if (libc.dup2(savedStderr, 2) !== 2) throw new Error(`restore stderr: ${errno()}`);
const results = {
	mode,
	first,
	controls,
	warningInFileAfter3s: before.length,
	warningText: before[0]?.slice(0, 140),
	thread:
		t1 && t2
			? { alive3s: t2.tid === t1.tid, switchesIn3s: t2.switches - t1.switches }
			: t2
				? { lateStart: t2 }
				: null,
};
console.log(`RESULTS:${JSON.stringify(results)}`);
process.exit(0);
