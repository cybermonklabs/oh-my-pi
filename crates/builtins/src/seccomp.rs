//! The classic BPF instructions of a seccomp filter (`linux/filter.h`,
//! `linux/bpf_common.h`) and its install. A filter cannot be taken off: it
//! lasts as long as the thread that installs it, and a child inherits it
//! across `exec`.

use std::io;

/// An instruction that jumps nowhere: `code` with its constant `k`.
pub(crate) fn statement(code: u32, k: u32) -> libc::sock_filter {
	libc::sock_filter { code: u16::try_from(code).unwrap(), jt: 0, jf: 0, k }
}

/// Loads the word at offset `at` of `struct seccomp_data` (`BPF_W`, as the
/// call's number is an `int`).
pub(crate) fn load(at: usize) -> libc::sock_filter {
	statement(libc::BPF_LD | libc::BPF_W | libc::BPF_ABS, u32::try_from(at).unwrap())
}

/// Equal to `k`: over `jt` instructions; anything else: over `jf`.
pub(crate) fn equal(k: u32, jt: u8, jf: u8) -> libc::sock_filter {
	libc::sock_filter { jt, jf, ..statement(libc::BPF_JMP | libc::BPF_JEQ | libc::BPF_K, k) }
}

/// Returns the action `k`.
pub(crate) fn answer(k: u32) -> libc::sock_filter {
	statement(libc::BPF_RET | libc::BPF_K, k)
}

/// The offset in `struct seccomp_data` of the low word of the call's
/// argument `n`, counted from 0.
pub(crate) const fn argument(n: usize) -> usize {
	let low_word = if cfg!(target_endian = "big") { 4 } else { 0 };
	std::mem::offset_of!(libc::seccomp_data, args) + n * size_of::<u64>() + low_word
}

/// Sets `no_new_privs`, which a filter needs where the thread lacks
/// `CAP_SYS_ADMIN`, and puts `program` on the calling thread. Makes only
/// system calls, so a forked child may call it before it execs.
pub(crate) fn install(program: &mut [libc::sock_filter]) -> io::Result<()> {
	let Ok(len) = u16::try_from(program.len()) else {
		return Err(io::Error::from_raw_os_error(libc::EINVAL));
	};
	let filter = libc::sock_fprog { len, filter: program.as_mut_ptr() };
	let (on, none): (libc::c_ulong, libc::c_ulong) = (1, 0);
	let mode = libc::c_ulong::from(libc::SECCOMP_MODE_FILTER);
	// SAFETY: `prctl` reads these as `unsigned long`, and the kernel copies
	// the program, which outlives the call.
	let installed = unsafe {
		libc::prctl(libc::PR_SET_NO_NEW_PRIVS, on, none, none, none) == 0
			&& libc::prctl(libc::PR_SET_SECCOMP, mode, &raw const filter, none, none) == 0
	};
	if installed {
		Ok(())
	} else {
		Err(io::Error::last_os_error())
	}
}
