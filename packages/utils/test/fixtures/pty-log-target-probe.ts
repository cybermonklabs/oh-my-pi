/**
 * Starts one PTY child while omp's logger writes its file, and prints `RESULTS:{"live":..,"warning":..}`: the log
 * part the logger writes when the child starts, and the call's `descriptorWarning`. The logger writes the record
 * "native log control" to that part first. Then this process holds descriptor 192 open without close-on-exec above
 * RLIMIT_NOFILE lowered to 128, and refuses close_range and getdents64 (ENOSYS) with a seccomp filter on every
 * thread, so the child counts to the hard limit and the addon warns. Linux only. The test sets the profile and the
 * config root; mode `rotated` first writes 64 KiB records until the logger has rotated past its 10 MiB part to
 * `.log.1`. All logging before the filter: the logger may list directories.
 */
import { dlopen, FFIType, ptr, read } from "bun:ffi";
import { closeSync, openSync } from "node:fs";
import { PtySession } from "@oh-my-pi/pi-natives";
import { currentLogPath, flush, info, setTransports, warn } from "../../src/logger";

const mode = process.argv[2] ?? "";
if (!["default", "profile", "config-root", "rotated"].includes(mode)) throw new Error(`unknown mode ${mode}`);

setTransports({ console: false, file: true });
if (mode === "rotated") {
	const filler = "f".repeat(64 * 1024);
	for (let records = 0; !currentLogPath().endsWith(".log.1"); records++) {
		if (records > 4_000) throw new Error(`the log did not rotate: ${currentLogPath()}`);
		info(filler);
		flush();
	}
}
warn("native log control");
flush();
const live = currentLogPath();

const syscalls = {
	x64: { closeRange: 436, getdents64: 217, seccomp: 317 },
	arm64: { closeRange: 436, getdents64: 61, seccomp: 277 },
} as const;
const numbers = syscalls[process.arch as keyof typeof syscalls];
if (!numbers) throw new Error(`no syscall numbers for ${process.arch}`);
const ENOSYS = 38;
const RLIMIT_NOFILE = 7;
const libc = dlopen("libc.so.6", {
	dup2: { args: [FFIType.i32, FFIType.i32], returns: FFIType.i32 },
	setrlimit: { args: [FFIType.i32, FFIType.ptr], returns: FFIType.i32 },
	prctl: { args: [FFIType.i32, FFIType.u64, FFIType.u64, FFIType.u64, FFIType.u64], returns: FFIType.i32 },
	syscall: { args: [FFIType.i64, FFIType.i64, FFIType.i64, FFIType.i64], returns: FFIType.i64 },
	__errno_location: { args: [], returns: FFIType.ptr },
}).symbols;
const errno = (): number => read.i32(libc.__errno_location()!, 0);

const source = openSync("/dev/null", "r");
if (libc.dup2(source, 192) !== 192) throw new Error(`dup2 to 192: errno ${errno()}`);
closeSync(source);
if (libc.setrlimit(RLIMIT_NOFILE, ptr(new BigUint64Array([128n, 128n]))) !== 0) {
	throw new Error(`setrlimit: errno ${errno()}`);
}

// close_range and getdents64 return ENOSYS; everything else is allowed.
const LD_ABS = 0x20;
const JEQ = 0x15;
const RET = 0x06;
const ALLOW = 0x7fff0000;
const refused = 0x00050000 | ENOSYS;
const program: Array<[code: number, jt: number, jf: number, k: number]> = [
	[LD_ABS, 0, 0, 0],
	[JEQ, 2, 0, numbers.closeRange],
	[JEQ, 1, 0, numbers.getdents64],
	[RET, 0, 0, ALLOW],
	[RET, 0, 0, refused],
];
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
// Every thread (SECCOMP_FILTER_FLAG_TSYNC): the PTY child is forked on a worker thread this process already holds.
if (libc.prctl(38, 1n, 0n, 0n, 0n) !== 0) throw new Error(`PR_SET_NO_NEW_PRIVS: errno ${errno()}`);
if (Number(libc.syscall(numbers.seccomp, 1, 1, BigInt(ptr(fprog)))) !== 0) {
	throw new Error(`seccomp(SET_MODE_FILTER, TSYNC): errno ${errno()}`);
}
// Control: the refusal holds in this process, and so in the child it forks.
if (Number(libc.syscall(numbers.closeRange, 300, 300, 4)) !== -1 || errno() !== ENOSYS) {
	throw new Error(`control: close_range is not refused (errno ${errno()})`);
}

let output = "";
const result = await new PtySession().startArgv(
	{
		application: "/bin/sh",
		args: ["-c", "if [ -e /proc/self/fd/192 ]; then echo inherited; else echo closed; fi"],
		cwd: import.meta.dir,
		timeoutMs: 5_000,
		cols: 80,
		rows: 24,
	},
	(error, chunk) => {
		if (error) throw error;
		output += chunk;
	},
);
await Bun.sleep(300);
flush();
console.log(
	`RESULTS:${JSON.stringify({ live, warning: result.descriptorWarning ?? null, output: output.trim(), exitCode: result.exitCode })}`,
);
