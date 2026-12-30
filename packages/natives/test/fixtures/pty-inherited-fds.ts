// Starts two PTY children, one after the other, while this process holds descriptors 48 and 192 open without
// close-on-exec, under a lowered RLIMIT_NOFILE, and prints `RESULTS:{"first":..,"second":..}`: for each child,
// which of the two it still has (`FD_RESULT:<list>`), or `SPAWN_ERROR:<message>` when the spawn fails. A warning
// the spawns write goes to this process's stderr, after a line `SPAWN:1` or `SPAWN:2` naming the spawn about to
// start (written with one write(2), so it is in order with the addon's own write). The addon's log records go to
// the omp log file this process names for it under $HOME, as omp's logger names its part. Linux only. The mode
// picks the way the child can mark its inherited descriptors close-on-exec, by refusing the syscalls of the ways
// before it with a seccomp filter this process installs after its imports (Bun reads directories while it loads
// modules):
//   fast                nothing refused: close_range; limits 128/128
//   list                close_range refused (ENOSYS): the child reads /proc/self/fd; limits 128/128
//   count               close_range and getdents64 refused (ENOSYS): the child counts to the hard limit; 128/256
//   lowered             as count, with limits 128/128: descriptor 192 was opened before both limits were lowered
//   report-write-error  as lowered, and a one-byte write to a descriptor from 3 up refused (EPERM): the child's
//                       report of the way it marked never reaches this process
//   report-read-error   as lowered, and a one-byte read from a descriptor from 3 up refused (EPERM): this process
//                       cannot read the report
//   stderr-unwritable   as lowered, with descriptor 2 open read-only (EBADF) for the first spawn and restored before
//                       the second
//   stderr-broken-pipe  as stderr-unwritable, with descriptor 2 a pipe whose reader is closed (EPIPE)
//   stderr-full         as lowered, with descriptor 2 a full pipe nobody reads (blocking writes) for the first spawn
//                       and restored before the second, which runs while the warning waits for that pipe; prints
//                       whether each call settled in time and the lines the pipe got once drained
//   stderr-drained      as lowered, with descriptor 2 a full pipe for both spawns, drained after the second;
//                       prints the lines the pipe got after the drain
//   closed-reader       as lowered, with descriptor 2 a full pipe for the only spawn, whose reader is then closed
//                       (EPIPE) and stderr restored with no later spawn; prints each call's `descriptorWarning` and
//                       the warnings in the omp log file under $HOME
//   closed-reader-recovered  as closed-reader, then a second spawn on the restored stderr
//   competing-writer    as lowered, with descriptor 2 an empty pipe and the shim $PTY_STDERR_SHIM (LD_PRELOAD)
//                       armed: pwritev2 on descriptor 2 fails with EOPNOTSUPP, and the first write(2) to it is
//                       preceded by a write that fills the pipe, as another writer could after poll found room; two
//                       calls run while that write waits, then the pipe is drained
//   competing-writer-control  as competing-writer, with nothing filling the pipe
//   lower-again         as count for the first spawn; then the hard limit is lowered to 128 for the second
//   mark-error          close_range refused, and fcntl(192, F_SETFD) refused with EPERM; limits 128/128
//   stderr-nonblocking  as lowered, with descriptor 2 a full pipe left nonblocking (any process sharing it can do so)
//                       for the only spawn; prints whether the call settled in time and the lines the pipe got while
//                       read from 300 ms after the call returned
//   stderr-nonblocking-bound  as stderr-nonblocking, with nothing read from the pipe for 6.5 s after the call
//                       returned; prints the lines the pipe got then, and after a second spawn
//   restored-then-closed  as lowered, with descriptor 2 a full blocking pipe for the first spawn; while the warning
//                       waits for that pipe, stderr is restored and a second spawn runs, then the pipe's reader closes
//                       (EPIPE)
//   log-unwritable      as lowered, with the omp log file's directory a regular file; prints each call's
//                       `descriptorWarning` and the warnings in the omp log file
//   setup-error         as lowered, and fcntl(F_DUPFD_CLOEXEC) from descriptor 0 up refused (EMFILE), as the PTY
//                       writer and reader are duplicated from the master; the only call's child would create a marker
//                       file. Prints the call's outcome, whether the marker exists and the warnings in the omp log file
import { dlopen, FFIType, ptr, read } from "bun:ffi";
import {
	closeSync,
	existsSync,
	mkdirSync,
	openSync,
	readdirSync,
	readFileSync,
	readlinkSync,
	writeFileSync,
} from "node:fs";
import * as path from "node:path";
import * as natives from "../../native/index.js";

const mode = process.argv[2] ?? "";
const limits: Record<string, [bigint, bigint]> = {
	fast: [128n, 128n],
	list: [128n, 128n],
	count: [128n, 256n],
	lowered: [128n, 128n],
	"report-write-error": [128n, 128n],
	"report-read-error": [128n, 128n],
	"stderr-unwritable": [128n, 128n],
	"stderr-broken-pipe": [128n, 128n],
	"stderr-full": [128n, 128n],
	"stderr-drained": [128n, 128n],
	"closed-reader": [128n, 128n],
	"closed-reader-recovered": [128n, 128n],
	"competing-writer": [128n, 128n],
	"competing-writer-control": [128n, 128n],
	"lower-again": [128n, 256n],
	"mark-error": [128n, 128n],
	"stderr-nonblocking": [128n, 128n],
	"stderr-nonblocking-bound": [128n, 128n],
	"restored-then-closed": [128n, 128n],
	"log-unwritable": [128n, 128n],
	"setup-error": [128n, 128n],
};
const limit = limits[mode];
if (!limit) throw new Error(`unknown mode ${JSON.stringify(mode)}`);
const syscalls = {
	x64: { closeRange: 436, getdents64: 217, read: 0, write: 1, fcntl: 72, seccomp: 317 },
	arm64: { closeRange: 436, getdents64: 61, read: 63, write: 64, fcntl: 25, seccomp: 277 },
} as const;
const numbers = syscalls[process.arch as keyof typeof syscalls];
if (!numbers) throw new Error(`no syscall numbers for ${process.arch}`);
const ENOSYS = 38;
const EPERM = 1;
const EBADF = 9;
const EPIPE = 32;
const EMFILE = 24;
const F_DUPFD_CLOEXEC = 1030;
const F_GETFD = 1;
const F_SETFD = 2;
const RLIMIT_NOFILE = 7;
const INHERITED = [48, 192];

const libc = dlopen("libc.so.6", {
	dup2: { args: [FFIType.i32, FFIType.i32], returns: FFIType.i32 },
	pipe: { args: [FFIType.ptr], returns: FFIType.i32 },
	fcntl: { args: [FFIType.i32, FFIType.i32, FFIType.i32], returns: FFIType.i32 },
	setrlimit: { args: [FFIType.i32, FFIType.ptr], returns: FFIType.i32 },
	prctl: { args: [FFIType.i32, FFIType.u64, FFIType.u64, FFIType.u64, FFIType.u64], returns: FFIType.i32 },
	syscall: { args: [FFIType.i64, FFIType.i64, FFIType.i64, FFIType.i64], returns: FFIType.i64 },
	__errno_location: { args: [], returns: FFIType.ptr },
}).symbols;
const errno = (): number => read.i32(libc.__errno_location()!, 0);
// Writes `text` to descriptor 2 with one write(2); the number of bytes written, or -1.
const writeStderr = (text: string): number => {
	const data = new TextEncoder().encode(text);
	return Number(libc.syscall(numbers.write, 2, BigInt(ptr(data)), data.length));
};

// The omp log file, named for the addon as omp's logger names the part it writes: `omp.<local day>.<pid>.log` in
// $HOME/.omp/logs. An addon without `setNativeLogFile` writes to that same file of its own accord. In log-unwritable
// the directory is a regular file.
const logsDir = path.join(process.env.HOME ?? "", ".omp", "logs");
const day = (date: Date) =>
	`${date.getFullYear()}-${String(date.getMonth() + 1).padStart(2, "0")}-${String(date.getDate()).padStart(2, "0")}`;
if (mode === "log-unwritable") {
	mkdirSync(path.dirname(logsDir), { recursive: true });
	writeFileSync(logsDir, "");
} else {
	mkdirSync(logsDir, { recursive: true });
}
const nameLogFile: unknown = Reflect.get(natives, "setNativeLogFile");
if (typeof nameLogFile === "function") nameLogFile(path.join(logsDir, `omp.${day(new Date())}.${process.pid}.log`));

const source = openSync("/dev/null", "r");
for (const fd of INHERITED) {
	if (libc.dup2(source, fd) !== fd) throw new Error(`dup2 to ${fd}: errno ${errno()}`);
}
closeSync(source);
const rlimit = new BigUint64Array(limit);
if (libc.setrlimit(RLIMIT_NOFILE, ptr(rlimit)) !== 0) throw new Error(`setrlimit: errno ${errno()}`);
// Control: lowering the limits leaves both descriptors open, without close-on-exec.
for (const fd of INHERITED) {
	if (readlinkSync(`/proc/self/fd/${fd}`) !== "/dev/null" || libc.fcntl(fd, F_GETFD, 0) !== 0) {
		throw new Error(`control: descriptor ${fd} is not open without close-on-exec after setrlimit`);
	}
}

const errnoReturn = (code: number): number => 0x00050000 | code;

// One rule: the syscall `nr`, with the low 32 bits of its first arguments equal to `args`, returns `ret`; an
// argument given as `undefined` may be anything.
type Rule = { nr: number; args?: (number | undefined)[]; ret: number };
// With `oneByteIo`, also: that syscall (read or write) on a descriptor from 3 up, for one byte, returns EPERM.
function refuse(rules: Rule[], oneByteIo?: number): void {
	const LD_ABS = 0x20;
	const JEQ = 0x15;
	const RET = 0x06;
	const ALLOW = 0x7fff0000;
	const program: Array<[code: number, jt: number, jf: number, k: number]> = [];
	for (const rule of rules) {
		const args = (rule.args ?? []).flatMap((value, index) => (value === undefined ? [] : [[index, value] as const]));
		const size = 3 + 2 * args.length;
		program.push([LD_ABS, 0, 0, 0], [JEQ, 0, size - 2, rule.nr]);
		args.forEach(([index, value], at) => {
			program.push([LD_ABS, 0, 0, 16 + 8 * index], [JEQ, 0, size - 4 - 2 * at, value]);
		});
		program.push([RET, 0, 0, rule.ret]);
	}
	if (oneByteIo !== undefined) {
		const JGE = 0x35;
		program.push(
			[LD_ABS, 0, 0, 0],
			[JEQ, 0, 5, oneByteIo],
			[LD_ABS, 0, 0, 16],
			[JGE, 0, 3, 3],
			[LD_ABS, 0, 0, 32],
			[JEQ, 0, 1, 1],
			[RET, 0, 0, errnoReturn(EPERM)],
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
	// Every thread, not this one alone: the PTY child is forked on a worker thread this process already holds,
	// and a filter from prctl(PR_SET_SECCOMP) binds the calling thread only, so that thread would keep the
	// syscall the case refuses. seccomp(SECCOMP_SET_MODE_FILTER, SECCOMP_FILTER_FLAG_TSYNC) binds them all.
	if (libc.prctl(38, 1n, 0n, 0n, 0n) !== 0) throw new Error(`PR_SET_NO_NEW_PRIVS: errno ${errno()}`);
	if (Number(libc.syscall(numbers.seccomp, 1, 1, BigInt(ptr(fprog)))) !== 0) {
		throw new Error(`seccomp(SET_MODE_FILTER, TSYNC): errno ${errno()}`);
	}
}

const closeRangeRefused: Rule = { nr: numbers.closeRange, ret: errnoReturn(ENOSYS) };
const counted = mode !== "fast" && mode !== "list" && mode !== "mark-error";
const oneByteIo =
	mode === "report-write-error" ? numbers.write : mode === "report-read-error" ? numbers.read : undefined;
if (mode === "list") refuse([closeRangeRefused]);
// setup-error: the PTY writer and reader are dups of the master from descriptor 0 up; std's dups start at 3.
const setupRefused: Rule[] =
	mode === "setup-error"
		? [{ nr: numbers.fcntl, args: [undefined, F_DUPFD_CLOEXEC, 0], ret: errnoReturn(EMFILE) }]
		: [];
if (counted) {
	refuse([closeRangeRefused, { nr: numbers.getdents64, ret: errnoReturn(ENOSYS) }, ...setupRefused], oneByteIo);
}
if (mode === "mark-error") {
	refuse([closeRangeRefused, { nr: numbers.fcntl, args: [192, F_SETFD], ret: errnoReturn(EPERM) }]);
}

// Controls: each refusal holds in this process, and so in the PTY child it forks.
const closeRange = Number(libc.syscall(numbers.closeRange, 300, 300, 4));
if (mode === "fast" ? closeRange !== 0 : closeRange !== -1 || errno() !== ENOSYS) {
	throw new Error(`control: close_range returned ${closeRange} (errno ${errno()}) in mode ${mode}`);
}
if (counted) {
	let listed = true;
	try {
		readdirSync("/proc/self/fd");
	} catch {
		listed = false;
	}
	if (listed) throw new Error("control: /proc/self/fd can still be listed");
}
if (mode === "mark-error" && (libc.fcntl(192, F_SETFD, 0) !== -1 || errno() !== EPERM)) {
	throw new Error("control: fcntl(192, F_SETFD) is not refused");
}
if (mode === "setup-error") {
	// A dup from 0 up is refused, one from 3 up is not.
	const low = libc.fcntl(0, F_DUPFD_CLOEXEC, 0);
	const lowError = errno();
	const high = libc.fcntl(0, F_DUPFD_CLOEXEC, 3);
	if (high >= 3) closeSync(high);
	if (low !== -1 || lowError !== EMFILE || high < 3) {
		throw new Error(`control: fcntl(F_DUPFD_CLOEXEC) gave ${low} (errno ${lowError}) from 0 and ${high} from 3`);
	}
}
if (oneByteIo !== undefined) {
	// The one-byte call is refused, a two-byte one on the same descriptor is not, and stderr stays writable.
	const buffer = new Uint8Array([65, 66]);
	const fd = mode === "report-write-error" ? openSync("/dev/null", "w") : openSync("/dev/zero", "r");
	try {
		const address = BigInt(ptr(buffer));
		if (Number(libc.syscall(oneByteIo, fd, address, 1)) !== -1 || errno() !== EPERM) {
			throw new Error("control: one-byte descriptor I/O was not refused");
		}
		if (Number(libc.syscall(oneByteIo, fd, address, 2)) !== 2) throw new Error("control: two-byte I/O was refused");
		// A whole line, so the next line on stderr still starts at its first byte.
		const line = "control: stderr is writable\n";
		if (writeStderr(line) !== line.length) throw new Error("control: stderr is not writable");
	} finally {
		closeSync(fd);
	}
}

const check = 'printf FD_RESULT:; for fd in 48 192; do [ -e /proc/self/fd/$fd ] && printf "%s," $fd; done; echo';
// Each call's `descriptorWarning` (null when it has none), in order.
const resultWarnings: (string | null)[] = [];
const startChild = async (timeoutMs = 8_000, script = check): Promise<string> => {
	let output = "";
	return await new natives.PtySession()
		.startArgv(
			{ application: "/bin/sh", args: ["-c", script], cwd: import.meta.dir, timeoutMs, cols: 80, rows: 24 },
			(error, chunk) => {
				if (error) throw error;
				output += chunk;
			},
		)
		.then(
			result => {
				const match = /FD_RESULT:[\d,]*/.exec(output);
				resultWarnings.push(result.descriptorWarning ?? null);
				if (result.exitCode !== 0 || result.timedOut || !match) {
					throw new Error(`control: the child reported nothing: ${JSON.stringify({ result, output })}`);
				}
				return match[0];
			},
			(error: Error) => `SPAWN_ERROR:${error.message}`,
		);
};
// The descriptor 2 of the first spawn, and the errno a write to it fails with.
const unwritableStderr = (): { fd: number; error: number } | undefined => {
	if (mode === "stderr-unwritable") return { fd: openSync("/dev/null", "r"), error: EBADF };
	if (mode !== "stderr-broken-pipe") return undefined;
	const ends = new Int32Array(2);
	if (libc.pipe(ptr(ends)) !== 0) throw new Error(`pipe: errno ${errno()}`);
	closeSync(ends[0]);
	return { fd: ends[1], error: EPIPE };
};

const F_GETFL = 3;
const F_SETFL = 4;
const F_GETPIPE_SZ = 1032;
const O_NONBLOCK = 2048;
const EAGAIN = 11;
// A pipe whose write end is full, as a stderr nobody reads; blocking unless `keepNonblocking`.
const fullPipe = (keepNonblocking = false): { read: number; write: number } => {
	const ends = new Int32Array(2);
	if (libc.pipe(ptr(ends)) !== 0) throw new Error(`pipe: errno ${errno()}`);
	const [readEnd, writeEnd] = [ends[0]!, ends[1]!];
	const flags = libc.fcntl(writeEnd, F_GETFL, 0);
	if (flags === -1 || libc.fcntl(writeEnd, F_SETFL, flags | O_NONBLOCK) === -1) {
		throw new Error(`fcntl: errno ${errno()}`);
	}
	const capacity = libc.fcntl(writeEnd, F_GETPIPE_SZ, 0);
	const fill = new Uint8Array(capacity).fill(120);
	if (Number(libc.syscall(numbers.write, writeEnd, BigInt(ptr(fill)), capacity)) !== capacity) {
		throw new Error(`fill: errno ${errno()}`);
	}
	// Control: the pipe takes no more.
	if (Number(libc.syscall(numbers.write, writeEnd, BigInt(ptr(fill)), 1)) !== -1 || errno() !== EAGAIN) {
		throw new Error(`control: the pipe is not full (errno ${errno()})`);
	}
	if (!keepNonblocking && libc.fcntl(writeEnd, F_SETFL, flags) === -1) throw new Error(`fcntl: errno ${errno()}`);
	return { read: readEnd, write: writeEnd };
};
// Everything `fd` holds now, read without waiting (the fill comes first: callers strip it).
const drain = (fd: number): string => {
	const flags = libc.fcntl(fd, F_GETFL, 0);
	libc.fcntl(fd, F_SETFL, flags | O_NONBLOCK);
	const buffer = new Uint8Array(65_536);
	let text = "";
	for (;;) {
		const got = Number(libc.syscall(numbers.read, fd, BigInt(ptr(buffer)), buffer.length));
		if (got <= 0) break;
		text += new TextDecoder().decode(buffer.subarray(0, got));
	}
	return text;
};
// Whether `call` settles within `ms`; a PTY call held by a stderr write does not.
const settlesWithin = async (call: Promise<string>, ms: number): Promise<boolean> => {
	const late = Promise.withResolvers<boolean>();
	const timer = setTimeout(() => late.resolve(false), ms);
	try {
		return await Promise.race([call.then(() => true), late.promise]);
	} finally {
		clearTimeout(timer);
	}
};
// The `pi-natives: warning` messages of the warn records in this process's omp log files under $HOME.
const loggedWarnings = (): string[] => {
	const now = new Date();
	// getdents64 may be refused here, so the files are named, not listed: today's, and yesterday's after midnight.
	return [new Date(now.getTime() - 86_400_000), now]
		.map(date => path.join(logsDir, `omp.${day(date)}.${process.pid}.log`))
		.filter(file => existsSync(file))
		.flatMap(file => readFileSync(file, "utf8").split("\n"))
		.filter(line => line.length > 0)
		.map(line => JSON.parse(line) as { level: string; message: string })
		.filter(record => record.level === "warn" && record.message.startsWith("pi-natives: warning:"))
		.map(record => record.message);
};
// Put the saved descriptor back as stderr and close the copy.
const restoreStderr = (saved: number) => {
	if (libc.dup2(saved, 2) !== 2) throw new Error(`restore stderr: errno ${errno()}`);
	closeSync(saved);
};

let first: string;
let second: string;
let extra: Record<string, unknown> = {};
if (mode === "stderr-full" || mode === "stderr-drained") {
	if (writeStderr("SPAWN:1\n") <= 0) throw new Error(`control: write the first marker: errno ${errno()}`);
	const full = fullPipe();
	const saved = libc.fcntl(2, F_DUPFD_CLOEXEC, 3);
	if (saved < 3 || libc.dup2(full.write, 2) !== 2) throw new Error(`replace stderr: errno ${errno()}`);
	closeSync(full.write);
	const restore = () => restoreStderr(saved);
	// Each call's own deadline is 1 s; a call held past 2.5 s did not meet it.
	const firstCall = startChild(1_000);
	const firstInTime = await settlesWithin(firstCall, 2_500);
	if (mode === "stderr-full") {
		restore();
		if (writeStderr("SPAWN:2\n") <= 0) throw new Error(`control: write the second marker: errno ${errno()}`);
	}
	const secondCall = startChild(1_000);
	const secondInTime = await settlesWithin(secondCall, 2_500);
	const held = drain(full.read);
	// The pipe is empty now: what it gets in the next 3 s. The warning's writer may write as soon as the first
	// read makes room, so `held` counts too.
	let after = "";
	for (let waited = 0; waited < 3_000; waited += 100) {
		await Bun.sleep(100);
		after += drain(full.read);
	}
	if (mode === "stderr-drained") restore();
	[first, second] = await Promise.all([firstCall, secondCall]);
	closeSync(full.read);
	const lines = `${held}${after}`.replace(/^x+/, "").split("\n");
	extra = { pipeLines: lines.filter(line => line.length > 0), firstInTime, secondInTime };
} else if (mode === "closed-reader" || mode === "closed-reader-recovered") {
	if (writeStderr("SPAWN:1\n") <= 0) throw new Error(`control: write the first marker: errno ${errno()}`);
	const full = fullPipe();
	const saved = libc.fcntl(2, F_DUPFD_CLOEXEC, 3);
	if (saved < 3 || libc.dup2(full.write, 2) !== 2) throw new Error(`replace stderr: errno ${errno()}`);
	closeSync(full.write);
	const firstCall = startChild(5_000);
	const firstInTime = await settlesWithin(firstCall, 1_300);
	// The pipe's only reader goes: the warning can never reach this stderr.
	closeSync(full.read);
	const broken = writeStderr("proof") === -1 && errno() === EPIPE;
	if (!broken) throw new Error(`control: the closed pipe did not give EPIPE (errno ${errno()})`);
	first = await firstCall;
	await Bun.sleep(350);
	restoreStderr(saved);
	if (mode === "closed-reader-recovered") {
		if (writeStderr("SPAWN:2\n") <= 0) throw new Error(`control: write the second marker: errno ${errno()}`);
		second = await startChild();
	} else {
		second = "no second spawn";
		await Bun.sleep(850);
	}
	extra = { firstInTime, broken, resultWarnings, logged: loggedWarnings() };
} else if (mode === "competing-writer" || mode === "competing-writer-control") {
	const shim = dlopen(process.env.PTY_STDERR_SHIM ?? "", {
		stderr_shim_arm: { args: [FFIType.i32], returns: FFIType.void },
		stderr_shim_hits: { args: [], returns: FFIType.i32 },
	}).symbols;
	const ends = new Int32Array(2);
	if (libc.pipe(ptr(ends)) !== 0) throw new Error(`pipe: errno ${errno()}`);
	const [readEnd, writeEnd] = [ends[0]!, ends[1]!];
	const capacity = libc.fcntl(writeEnd, F_GETPIPE_SZ, 0);
	const saved = libc.fcntl(2, F_DUPFD_CLOEXEC, 3);
	if (capacity <= 0 || saved < 3 || libc.dup2(writeEnd, 2) !== 2) throw new Error(`replace stderr: errno ${errno()}`);
	closeSync(writeEnd);
	shim.stderr_shim_arm(mode === "competing-writer" ? 1 : 0);
	// Each call's own deadline is 5 s; a call held past 1.3 s waited for the pipe.
	const firstCall = startChild(5_000);
	const firstInTime = await settlesWithin(firstCall, 1_300);
	const secondCall = startChild(5_000);
	const secondInTime = await settlesWithin(secondCall, 1_300);
	let text = drain(readEnd);
	[first, second] = await Promise.all([firstCall, secondCall]);
	for (let waited = 0; waited < 1_000; waited += 100) {
		await Bun.sleep(100);
		text += drain(readEnd);
	}
	restoreStderr(saved);
	closeSync(readEnd);
	const filler = /^x*/.exec(text)?.[0].length ?? 0;
	const lines = text.slice(filler).split("\n");
	extra = {
		firstInTime,
		secondInTime,
		hits: shim.stderr_shim_hits(),
		filled: filler === capacity,
		pipeLines: lines.filter(line => line.length > 0),
	};
} else if (mode === "stderr-nonblocking" || mode === "stderr-nonblocking-bound") {
	if (writeStderr("SPAWN:1\n") <= 0) throw new Error(`control: write the first marker: errno ${errno()}`);
	const full = fullPipe(true);
	const saved = libc.fcntl(2, F_DUPFD_CLOEXEC, 3);
	if (saved < 3 || libc.dup2(full.write, 2) !== 2) throw new Error(`replace stderr: errno ${errno()}`);
	closeSync(full.write);
	const nonblocking = (libc.fcntl(2, F_GETFL, 0) & O_NONBLOCK) !== 0;
	// The call's own deadline is 5 s; a call held past 1.3 s waited for the pipe.
	const firstCall = startChild(5_000);
	const firstInTime = await settlesWithin(firstCall, 1_300);
	first = await firstCall;
	// The lines the pipe gets while it is read every 100 ms for `ms` (the fill comes first, and is dropped).
	const read = async (ms: number) => {
		let text = "";
		for (let waited = 0; waited < ms; waited += 100) {
			await Bun.sleep(100);
			text += drain(full.read);
		}
		return text
			.replace(/^x+/, "")
			.split("\n")
			.filter(line => line.length > 0);
	};
	if (mode === "stderr-nonblocking") {
		await Bun.sleep(300);
		second = "no second spawn";
		extra = { nonblocking, firstInTime, pipeLines: await read(3_000) };
	} else {
		// Past the writer's wait for the pipe: what it still writes once the pipe is read, then what the next
		// spawn asks it to write.
		await Bun.sleep(6_500);
		const afterWait = await read(1_000);
		second = await startChild(5_000);
		extra = { nonblocking, firstInTime, afterWait, afterSecond: await read(1_500) };
	}
	restoreStderr(saved);
	closeSync(full.read);
} else if (mode === "restored-then-closed") {
	if (writeStderr("SPAWN:1\n") <= 0) throw new Error(`control: write the first marker: errno ${errno()}`);
	const full = fullPipe();
	const saved = libc.fcntl(2, F_DUPFD_CLOEXEC, 3);
	if (saved < 3 || libc.dup2(full.write, 2) !== 2) throw new Error(`replace stderr: errno ${errno()}`);
	closeSync(full.write);
	const firstCall = startChild(5_000);
	const firstInTime = await settlesWithin(firstCall, 1_300);
	first = await firstCall;
	// The warning's write still waits on the full pipe: stderr is restored, and a spawn asks again.
	restoreStderr(saved);
	if (writeStderr("SPAWN:2\n") <= 0) throw new Error(`control: write the second marker: errno ${errno()}`);
	second = await startChild();
	await Bun.sleep(300);
	// The pipe's only reader goes: the waiting write fails (EPIPE), and no later spawn comes.
	closeSync(full.read);
	await Bun.sleep(1_000);
	extra = { firstInTime, resultWarnings };
} else if (mode === "setup-error") {
	const marker = path.join(process.env.HOME ?? "", "child-ran");
	if (writeStderr("SPAWN:1\n") <= 0) throw new Error(`control: write the first marker: errno ${errno()}`);
	first = await startChild(5_000, `: > ${marker}; ${check}`);
	second = "no second spawn";
	await Bun.sleep(500);
	extra = { childRan: existsSync(marker), resultWarnings, logged: loggedWarnings() };
} else {
	if (writeStderr("SPAWN:1\n") <= 0) throw new Error(`control: write the first marker: errno ${errno()}`);
	const replacement = unwritableStderr();
	if (replacement) {
		const saved = libc.fcntl(2, F_DUPFD_CLOEXEC, 3);
		if (saved < 3) throw new Error(`save stderr: errno ${errno()}`);
		try {
			if (libc.dup2(replacement.fd, 2) !== 2) throw new Error(`replace stderr: errno ${errno()}`);
			// Control: a write to descriptor 2 fails (a SIGPIPE this process does not ignore ends it here).
			if (writeStderr("AB") !== -1 || errno() !== replacement.error) {
				throw new Error(`control: descriptor 2 is writable during the first spawn (errno ${errno()})`);
			}
			first = await startChild();
		} finally {
			restoreStderr(saved);
			closeSync(replacement.fd);
		}
	} else {
		first = await startChild();
	}
	if (mode === "lower-again") {
		const lowered = new BigUint64Array([128n, 128n]);
		if (libc.setrlimit(RLIMIT_NOFILE, ptr(lowered)) !== 0 || libc.fcntl(192, F_GETFD, 0) !== 0) {
			throw new Error(`control: the hard limit was not lowered with descriptor 192 still open (errno ${errno()})`);
		}
	}
	if (writeStderr("SPAWN:2\n") <= 0) throw new Error(`control: write the second marker: errno ${errno()}`);
	second = await startChild();
	if (mode === "log-unwritable") extra = { resultWarnings, logged: loggedWarnings() };
}
// One thread writes the stderr warning after the spawn that queued it: give it time before exiting.
await Bun.sleep(300);
console.log(`RESULTS:${JSON.stringify({ first, second, ...extra })}`);
