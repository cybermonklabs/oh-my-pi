/**
 * Statements that load a seccomp filter making `pidfd_open` fail with ENOSYS in every thread of the process that runs
 * them and in everything it starts, as a container's seccomp profile can. They throw, naming the step, when the
 * filter cannot be installed, and leave the syscall's number in `pidfdOpen`. They import `bun:ffi` dynamically
 * because the probe runs them inside a `try` block, where a static import cannot stand.
 */
export const PIDFD_FILTER = `const { dlopen, FFIType, ptr, read } = await import("bun:ffi");
const seccomp = dlopen("libseccomp.so.2", {
	seccomp_init: { args: [FFIType.u32], returns: FFIType.ptr },
	seccomp_attr_set: { args: [FFIType.ptr, FFIType.u32, FFIType.u32], returns: FFIType.i32 },
	seccomp_syscall_resolve_name: { args: [FFIType.ptr], returns: FFIType.i32 },
	seccomp_rule_add_array: { args: [FFIType.ptr, FFIType.u32, FFIType.i32, FFIType.u32, FFIType.ptr], returns: FFIType.i32 },
	seccomp_load: { args: [FFIType.ptr], returns: FFIType.i32 },
}).symbols;
const SCMP_ACT_ALLOW = 0x7fff0000;
const SCMP_ACT_ERRNO_ENOSYS = 0x00050000 | 38;
const SCMP_FLTATR_CTL_TSYNC = 4;
const filter = seccomp.seccomp_init(SCMP_ACT_ALLOW);
if (!filter) throw new Error("seccomp_init failed");
const pidfdOpen = seccomp.seccomp_syscall_resolve_name(ptr(Buffer.from("pidfd_open\\0")));
if (pidfdOpen < 0) throw new Error("libseccomp does not know pidfd_open");
for (const [step, rc] of [
	["seccomp_attr_set(TSYNC)", () => seccomp.seccomp_attr_set(filter, SCMP_FLTATR_CTL_TSYNC, 1)],
	["seccomp_rule_add_array", () => seccomp.seccomp_rule_add_array(filter, SCMP_ACT_ERRNO_ENOSYS, pidfdOpen, 0, null)],
	["seccomp_load", () => seccomp.seccomp_load(filter)],
]) {
	const code = rc();
	if (code !== 0) throw new Error(step + " returned " + code);
}
`;

/**
 * Whether {@link PIDFD_FILTER} installs here and makes `pidfd_open` fail with ENOSYS, checked in a child that
 * installs it and calls the syscall; otherwise why not. Loading libseccomp is not enough: an outer seccomp profile
 * can refuse to install another filter.
 */
export function probePidfdFilter(): { ok: true } | { ok: false; reason: string } {
	if (process.platform !== "linux") return { ok: false, reason: "seccomp is Linux-only" };
	const probe = Bun.spawnSync(
		[
			process.execPath,
			"-e",
			`try {
${PIDFD_FILTER}
	const libc = dlopen("libc.so.6", {
		syscall: { args: [FFIType.i32, FFIType.i32, FFIType.i32], returns: FFIType.i32 },
		__errno_location: { args: [], returns: FFIType.ptr },
	}).symbols;
	const fd = libc.syscall(pidfdOpen, process.pid, 0);
	console.log(JSON.stringify({ fd, errno: read.i32(libc.__errno_location(), 0) }));
} catch (error) {
	console.log(JSON.stringify({ error: String(error) }));
}`,
		],
		{ stdout: "pipe", stderr: "pipe" },
	);
	let report: { fd?: number; errno?: number; error?: string };
	try {
		report = JSON.parse(probe.stdout.toString());
	} catch {
		return { ok: false, reason: `the probe exited ${probe.exitCode}: ${probe.stderr.toString().trim()}` };
	}
	if (report.error) return { ok: false, reason: report.error };
	if (report.fd === -1 && report.errno === 38) return { ok: true };
	return {
		ok: false,
		reason: `pidfd_open returned ${report.fd}, errno ${report.errno}, under the filter, not ENOSYS`,
	};
}
