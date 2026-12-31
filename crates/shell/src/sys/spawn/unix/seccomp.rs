//! File-change tracking of a spawned process tree (Linux): a seccomp filter
//! in the child turns every call that may create, write, rename, link,
//! truncate or remove a file into a user notification
//! (`SECCOMP_RET_USER_NOTIF`), wherever in the tree it is made and whatever
//! the program: static binaries, `env -i`, interpreters started without
//! their environment.
//!
//! **Handshake.** [`ChildSetup::new`] makes a socket pair before the child.
//! As its last step before `execve` the child installs the filter
//! ([`ChildSetup::install_in_child`]), which yields the filter's listener,
//! and passes the listener to the parent over the socket (`SCM_RIGHTS`).
//! [`ParentChannel::start_supervisor`] hands the parent's end to a thread
//! that serves every listener arriving on it (one spawn may start more than
//! one child) until the socket ends.
//!
//! The child is a vfork child (`vfork`), or the fork that opens its
//! redirections itself (`fork_redirs`). A vfork child shares the host's
//! memory, and the thread that started it waits for its exec, so the step
//! makes system calls alone, on data prepared before the child. The filter,
//! `PR_SET_NO_NEW_PRIVS` and the descriptors are the child's own: none of
//! them reaches the host. After the install the child sends one message, for
//! which the socket has room, closes two descriptors and execs; the filter
//! notifies of none of these calls ([`TRACED`]), so the child never waits
//! for the supervisor while the host waits for the child.
//!
//! A listener that is closed has the program's calls that change files fail
//! with `ENOSYS`. So one that arrives while the host has no free descriptor
//! stays on the socket until there is one, and the program waits at its first
//! such call.
//!
//! **Supervision.** For each notification the thread reads the call's paths
//! from the caller's memory (`process_vm_readv`), resolves relative ones
//! against the caller's working directory or directory descriptor
//! (`/proc`) and [`ChangeCollector::touch`]es them, which remembers what
//! they hold; then it lets the call proceed
//! (`SECCOMP_USER_NOTIF_FLAG_CONTINUE`). The call waits for that, so a path
//! is remembered before it changes. The thread ends once every process of
//! the tree is gone (each listener hangs up), dropping its collector.
//!
//! The filter is inherited across `fork` and `execve` and cannot be removed,
//! and installing it takes `PR_SET_NO_NEW_PRIVS`: set-user-ID programs in
//! the tree run without their privileges (the spawner does not track a
//! spawn of one, [`is_setuid_or_setgid`], nor a launch whose environment turns
//! `PI_DISABLE_SECCOMP_TRACKING` on beside the touch hook). Untracked: calls
//! through another ABI (32-bit code on `x86_64`), writes through descriptors
//! opened before the spawn, processes the host may not read (Yama: an orphan
//! reparented away from the host), and trees under a listener already
//! (nested tracking: the install fails and the program runs untracked).
//!
//! **Timed waits** (tests, `test-support`): `timed_waits` builds a second
//! filter from the same builder, child step and supervisor loop, for a test
//! that counts, or forbids, the calls of a shell's tree that wait on time.

use std::{
	ffi::OsStr,
	io,
	mem::offset_of,
	os::{
		fd::{AsRawFd, FromRawFd, OwnedFd, RawFd},
		unix::{ffi::OsStrExt, fs::MetadataExt},
	},
	path::{Component, Path, PathBuf},
	ptr,
	sync::LazyLock,
	thread,
	time::Duration,
};

use omp_vfs::ChangeCollector;

use self::arch::{AUDIT_ARCH, TRACED};
use super::{dup_above, errno};

const SECCOMP_SET_MODE_FILTER: libc::c_uint = 1;
const SECCOMP_GET_ACTION_AVAIL: libc::c_uint = 2;
const SECCOMP_FILTER_FLAG_NEW_LISTENER: libc::c_ulong = 1 << 3;
const SECCOMP_RET_ALLOW: u32 = 0x7fff_0000;
const SECCOMP_RET_USER_NOTIF: u32 = 0x7fc0_0000;
const SECCOMP_USER_NOTIF_FLAG_CONTINUE: u32 = 1;
/// `openat2`: one number on every architecture (calls added since 5.1
/// share one table).
const SYS_OPENAT2: libc::c_long = 437;

/// The oldest kernel tracking relies on: 5.5 lets a notified call proceed
/// (`SECCOMP_USER_NOTIF_FLAG_CONTINUE`), 5.8 hangs up a listener once no
/// process uses its filter, which ends the supervisor.
const MIN_KERNEL: (u32, u32) = (5, 8);

/// Open flags that may change the file opened.
const WRITE_FLAGS: u32 = (libc::O_WRONLY | libc::O_RDWR | libc::O_CREAT | libc::O_TRUNC) as u32;
/// `O_DIRECTORY`: the open names a directory (`O_TMPFILE` includes it: an
/// unnamed file, which only a later `linkat` names).
const DIRECTORY_FLAG: u32 = libc::O_DIRECTORY as u32;

/// `BPF_LD | BPF_W | BPF_ABS`: load the 32-bit word at offset `k` of the
/// call's `seccomp_data`.
const BPF_LD_W_ABS: u16 = 0x20;
/// `BPF_JMP | BPF_JEQ | BPF_K`: jump on `A == k`.
const BPF_JEQ_K: u16 = 0x15;
/// `BPF_JMP | BPF_JSET | BPF_K`: jump on `A & k != 0`.
const BPF_JSET_K: u16 = 0x45;
/// `BPF_RET | BPF_K`: return `k`.
const BPF_RET_K: u16 = 0x06;

/// `struct sock_filter`: one classic BPF instruction.
#[repr(C)]
#[derive(Clone, Copy)]
#[allow(dead_code, reason = "read by the kernel")]
struct SockFilter {
	code: u16,
	jt:   u8,
	jf:   u8,
	k:    u32,
}

/// `struct sock_fprog`: a classic BPF program.
#[repr(C)]
#[allow(dead_code, reason = "read by the kernel")]
struct SockFprog {
	len:    u16,
	filter: *const SockFilter,
}

/// `struct seccomp_data`: the call a filter sees.
#[repr(C)]
#[derive(Clone, Copy, Default)]
#[allow(dead_code, reason = "written by the kernel; the filter reads `arch`")]
struct SeccompData {
	nr:                  i32,
	arch:                u32,
	instruction_pointer: u64,
	args:                [u64; 6],
}

/// `struct seccomp_notif`: a notified call.
#[repr(C)]
#[derive(Clone, Copy, Default)]
#[allow(dead_code, reason = "written by the kernel")]
struct SeccompNotif {
	id:    u64,
	pid:   u32,
	flags: u32,
	data:  SeccompData,
}

/// `struct seccomp_notif_resp`: the answer to a notified call.
#[repr(C)]
#[allow(dead_code, reason = "read by the kernel")]
struct SeccompNotifResp {
	id:    u64,
	val:   i64,
	error: i32,
	flags: u32,
}

const _: () = assert!(size_of::<SockFilter>() == 8);
const _: () = assert!(size_of::<SeccompData>() == 64);
const _: () = assert!(size_of::<SeccompNotif>() == 80);
const _: () = assert!(size_of::<SeccompNotifResp>() == 24);

/// A Linux ioctl request number (`_IOC`): direction, type, number and the
/// size of the argument.
const fn ioc(dir: u32, ty: u8, nr: u8, size: usize) -> u32 {
	(dir << 30) | ((size as u32) << 16) | ((ty as u32) << 8) | nr as u32
}

/// `_IOWR('!', 0, struct seccomp_notif)`.
const NOTIF_RECV: u32 = ioc(3, b'!', 0, size_of::<SeccompNotif>());
/// `_IOWR('!', 1, struct seccomp_notif_resp)`.
const NOTIF_SEND: u32 = ioc(3, b'!', 1, size_of::<SeccompNotifResp>());
const _: () = assert!(NOTIF_RECV == 0xc050_2100 && NOTIF_SEND == 0xc018_2101);
// `libc::Ioctl`: `c_ulong` on glibc, `c_int` on musl.
const SECCOMP_IOCTL_NOTIF_RECV: libc::Ioctl = NOTIF_RECV as libc::Ioctl;
const SECCOMP_IOCTL_NOTIF_SEND: libc::Ioctl = NOTIF_SEND as libc::Ioctl;

/// A path a traced call changes: the argument holding the directory
/// descriptor it is relative to (`None`: the working directory), and the
/// argument pointing at it.
type PathArg = (Option<usize>, usize);

/// A call the filter reports, and the paths it changes.
struct Traced {
	nr:    libc::c_long,
	gate:  Gate,
	paths: &'static [PathArg],
}

/// Which calls of an entry the filter acts on.
#[derive(Clone, Copy)]
enum Gate {
	/// Every call.
	Always,
	/// Calls whose open flags (this argument) may write; the filter checks.
	Flags(usize),
	/// Calls whose `struct open_how` (pointed at by this argument) may
	/// write; the supervisor checks, as the filter cannot read memory.
	OpenHow(usize),
	// Each timed-wait gate exists only where an arch table (`mod arch`) uses it,
	// so no build has a variant it never constructs.
	/// Calls whose argument (an `int` or an `unsigned int`) is 0.
	#[cfg(all(
		any(test, feature = "test-support"),
		any(
			all(target_arch = "x86_64", target_pointer_width = "64"),
			all(target_arch = "aarch64", target_endian = "little", target_pointer_width = "64")
		)
	))]
	Zero(usize),
	/// Calls whose argument (an `int` or an `unsigned int`) is not 0.
	#[cfg(all(
		any(test, feature = "test-support"),
		target_arch = "x86_64",
		target_pointer_width = "64"
	))]
	NonZero(usize),
	/// `setsockopt` calls that set a socket option of [`SOCKET_TIMEOUTS`].
	#[cfg(all(
		any(test, feature = "test-support"),
		any(
			all(target_arch = "x86_64", target_pointer_width = "64"),
			all(target_arch = "aarch64", target_endian = "little", target_pointer_width = "64")
		)
	))]
	SockTimeout,
}

/// `SO_LINGER`, then `SO_RCVTIMEO` and `SO_SNDTIMEO` by their old and new
/// numbers (`include/uapi/asm-generic/socket.h`, which x86 uses too): a
/// time-out for a later receive or send, or for a `close`.
#[cfg(all(
	any(test, feature = "test-support"),
	any(
		all(target_arch = "x86_64", target_pointer_width = "64"),
		all(target_arch = "aarch64", target_endian = "little", target_pointer_width = "64")
	)
))]
const SOCKET_TIMEOUTS: [u32; 5] = [13, 20, 21, 66, 67];

impl Gate {
	/// Instructions of this gate's check; 0 for a gate the filter does not
	/// check.
	const fn check_len(self) -> usize {
		match self {
			Self::Always | Self::OpenHow(_) => 0,
			Self::Flags(_) => FLAGS_CHECK,
			#[cfg(all(
				any(test, feature = "test-support"),
				any(
					all(target_arch = "x86_64", target_pointer_width = "64"),
					all(target_arch = "aarch64", target_endian = "little", target_pointer_width = "64")
				)
			))]
			Self::Zero(_) => 2,
			#[cfg(all(
				any(test, feature = "test-support"),
				target_arch = "x86_64",
				target_pointer_width = "64"
			))]
			Self::NonZero(_) => 2,
			#[cfg(all(
				any(test, feature = "test-support"),
				any(
					all(target_arch = "x86_64", target_pointer_width = "64"),
					all(target_arch = "aarch64", target_endian = "little", target_pointer_width = "64")
				)
			))]
			Self::SockTimeout => 3 + SOCKET_TIMEOUTS.len(),
		}
	}

	/// Appends this gate's check, which jumps to `act` for a call that
	/// passes, else to `allow`.
	fn check(self, filter: &mut Vec<SockFilter>, allow: usize, act: usize) {
		match self {
			Self::Always | Self::OpenHow(_) => {},
			Self::Flags(arg) => {
				filter.push(load_arg(arg));
				let next = filter.len() + 1;
				jump(filter, BPF_JSET_K, DIRECTORY_FLAG, allow, next);
				jump(filter, BPF_JSET_K, WRITE_FLAGS, act, allow);
			},
			#[cfg(all(
				any(test, feature = "test-support"),
				any(
					all(target_arch = "x86_64", target_pointer_width = "64"),
					all(target_arch = "aarch64", target_endian = "little", target_pointer_width = "64")
				)
			))]
			Self::Zero(arg) => {
				filter.push(load_arg(arg));
				jump(filter, BPF_JEQ_K, 0, act, allow);
			},
			#[cfg(all(
				any(test, feature = "test-support"),
				target_arch = "x86_64",
				target_pointer_width = "64"
			))]
			Self::NonZero(arg) => {
				filter.push(load_arg(arg));
				jump(filter, BPF_JEQ_K, 0, allow, act);
			},
			#[cfg(all(
				any(test, feature = "test-support"),
				any(
					all(target_arch = "x86_64", target_pointer_width = "64"),
					all(target_arch = "aarch64", target_endian = "little", target_pointer_width = "64")
				)
			))]
			Self::SockTimeout => {
				filter.push(load_arg(1));
				let next = filter.len() + 1;
				jump(filter, BPF_JEQ_K, libc::SOL_SOCKET as u32, next, allow);
				filter.push(load_arg(2));
				for (i, &option) in SOCKET_TIMEOUTS.iter().enumerate() {
					let no = if i + 1 == SOCKET_TIMEOUTS.len() {
						allow
					} else {
						filter.len() + 1
					};
					jump(filter, BPF_JEQ_K, option, act, no);
				}
			},
		}
	}
}

/// A call the timed-wait filter acts on.
#[cfg(any(test, feature = "test-support"))]
#[derive(Clone, Copy)]
struct Watched {
	name: &'static str,
	nr:   libc::c_long,
	gate: Gate,
	/// Also in mode K's program, which acts in the whole session.
	kill: bool,
}

#[cfg(all(
	any(test, feature = "test-support"),
	any(
		all(target_arch = "x86_64", target_pointer_width = "64"),
		all(target_arch = "aarch64", target_endian = "little", target_pointer_width = "64")
	)
))]
impl Watched {
	/// A call that both modes' programs act on.
	const fn both(name: &'static str, nr: libc::c_long, gate: Gate) -> Self {
		Self { name, nr, gate, kill: true }
	}

	/// `rt_sigsuspend`, which mode K leaves out: zsh waits for its children
	/// with it outside the window.
	const fn sigsuspend() -> Self {
		Self { kill: false, ..Self::both("rt_sigsuspend", libc::SYS_rt_sigsuspend, Gate::Always) }
	}
}

#[cfg(all(target_arch = "x86_64", target_pointer_width = "64"))]
mod arch {
	#[cfg(any(test, feature = "test-support"))]
	use super::Watched;
	use super::{Gate, SYS_OPENAT2, Traced};

	/// `AUDIT_ARCH_X86_64`.
	pub(super) const AUDIT_ARCH: Option<u32> = Some(0xc000_003e);

	pub(super) const TRACED: &[Traced] = &[
		Traced { nr: libc::SYS_openat, gate: Gate::Flags(2), paths: &[(Some(0), 1)] },
		Traced { nr: SYS_OPENAT2, gate: Gate::OpenHow(2), paths: &[(Some(0), 1)] },
		Traced {
			nr:    libc::SYS_renameat,
			gate:  Gate::Always,
			paths: &[(Some(0), 1), (Some(2), 3)],
		},
		Traced {
			nr:    libc::SYS_renameat2,
			gate:  Gate::Always,
			paths: &[(Some(0), 1), (Some(2), 3)],
		},
		Traced { nr: libc::SYS_unlinkat, gate: Gate::Always, paths: &[(Some(0), 1)] },
		Traced { nr: libc::SYS_linkat, gate: Gate::Always, paths: &[(Some(2), 3)] },
		Traced { nr: libc::SYS_truncate, gate: Gate::Always, paths: &[(None, 0)] },
		Traced { nr: libc::SYS_open, gate: Gate::Flags(1), paths: &[(None, 0)] },
		Traced { nr: libc::SYS_creat, gate: Gate::Always, paths: &[(None, 0)] },
		Traced { nr: libc::SYS_rename, gate: Gate::Always, paths: &[(None, 0), (None, 1)] },
		Traced { nr: libc::SYS_unlink, gate: Gate::Always, paths: &[(None, 0)] },
		Traced { nr: libc::SYS_link, gate: Gate::Always, paths: &[(None, 1)] },
	];

	/// The x32 ABI's bit in a call's number: x32 calls share
	/// [`AUDIT_ARCH`] with native ones.
	#[cfg(any(test, feature = "test-support"))]
	pub(super) const X32_BIT: Option<u32> = Some(0x4000_0000);

	/// `io_pgetevents`, which `libc` leaves out for glibc.
	#[cfg(any(test, feature = "test-support"))]
	const SYS_IO_PGETEVENTS: libc::c_long = 333;

	#[cfg(any(test, feature = "test-support"))]
	pub(super) const WATCHED: &[Watched] = &[
		Watched::both("nanosleep", libc::SYS_nanosleep, Gate::Always),
		Watched::both("clock_nanosleep", libc::SYS_clock_nanosleep, Gate::Always),
		Watched::both("select", libc::SYS_select, Gate::Always),
		Watched::both("pselect6", libc::SYS_pselect6, Gate::Always),
		// `nfds`: a poll with no descriptor is a pure sleep.
		Watched::both("poll", libc::SYS_poll, Gate::Zero(1)),
		Watched::both("ppoll", libc::SYS_ppoll, Gate::Always),
		Watched::both("epoll_wait", libc::SYS_epoll_wait, Gate::Always),
		Watched::both("epoll_pwait", libc::SYS_epoll_pwait, Gate::Always),
		Watched::both("epoll_pwait2", libc::SYS_epoll_pwait2, Gate::Always),
		Watched::both("rt_sigtimedwait", libc::SYS_rt_sigtimedwait, Gate::Always),
		Watched::sigsuspend(),
		Watched::both("pause", libc::SYS_pause, Gate::Always),
		// zsh's `alarm(0)` cancels a timer.
		Watched::both("alarm", libc::SYS_alarm, Gate::NonZero(0)),
		Watched::both("setitimer", libc::SYS_setitimer, Gate::Always),
		Watched::both("timerfd_settime", libc::SYS_timerfd_settime, Gate::Always),
		Watched::both("timer_settime", libc::SYS_timer_settime, Gate::Always),
		Watched::both("setsockopt", libc::SYS_setsockopt, Gate::SockTimeout),
		Watched::both("futex_waitv", libc::SYS_futex_waitv, Gate::Always),
		Watched::both("semtimedop", libc::SYS_semtimedop, Gate::Always),
		Watched::both("mq_timedsend", libc::SYS_mq_timedsend, Gate::Always),
		Watched::both("mq_timedreceive", libc::SYS_mq_timedreceive, Gate::Always),
		Watched::both("io_getevents", libc::SYS_io_getevents, Gate::Always),
		Watched::both("io_pgetevents", SYS_IO_PGETEVENTS, Gate::Always),
		Watched::both("recvmmsg", libc::SYS_recvmmsg, Gate::Always),
		Watched::both("io_uring_enter", libc::SYS_io_uring_enter, Gate::Always),
	];
}

#[cfg(all(target_arch = "aarch64", target_endian = "little", target_pointer_width = "64"))]
mod arch {
	#[cfg(any(test, feature = "test-support"))]
	use super::Watched;
	use super::{Gate, SYS_OPENAT2, Traced};

	/// `AUDIT_ARCH_AARCH64`.
	pub(super) const AUDIT_ARCH: Option<u32> = Some(0xc000_00b7);

	pub(super) const TRACED: &[Traced] = &[
		Traced { nr: libc::SYS_openat, gate: Gate::Flags(2), paths: &[(Some(0), 1)] },
		Traced { nr: SYS_OPENAT2, gate: Gate::OpenHow(2), paths: &[(Some(0), 1)] },
		Traced {
			nr:    libc::SYS_renameat,
			gate:  Gate::Always,
			paths: &[(Some(0), 1), (Some(2), 3)],
		},
		Traced {
			nr:    libc::SYS_renameat2,
			gate:  Gate::Always,
			paths: &[(Some(0), 1), (Some(2), 3)],
		},
		Traced { nr: libc::SYS_unlinkat, gate: Gate::Always, paths: &[(Some(0), 1)] },
		Traced { nr: libc::SYS_linkat, gate: Gate::Always, paths: &[(Some(2), 3)] },
		Traced { nr: libc::SYS_truncate, gate: Gate::Always, paths: &[(None, 0)] },
	];

	/// No other ABI shares [`AUDIT_ARCH`].
	#[cfg(any(test, feature = "test-support"))]
	pub(super) const X32_BIT: Option<u32> = None;

	/// `io_pgetevents`, which `libc` leaves out for glibc.
	#[cfg(any(test, feature = "test-support"))]
	const SYS_IO_PGETEVENTS: libc::c_long = 292;

	/// No `select`, `poll`, `epoll_wait`, `pause` or `alarm` here, and
	/// `setitimer` stays out: zsh's `alarm(0)` is one, with its value behind
	/// a pointer.
	#[cfg(any(test, feature = "test-support"))]
	pub(super) const WATCHED: &[Watched] = &[
		Watched::both("nanosleep", libc::SYS_nanosleep, Gate::Always),
		Watched::both("clock_nanosleep", libc::SYS_clock_nanosleep, Gate::Always),
		Watched::both("pselect6", libc::SYS_pselect6, Gate::Always),
		// `nfds`: glibc's `poll` and `pause` are `ppoll` here, and one with no
		// descriptor is a pure sleep.
		Watched::both("ppoll", libc::SYS_ppoll, Gate::Zero(1)),
		Watched::both("epoll_pwait", libc::SYS_epoll_pwait, Gate::Always),
		Watched::both("epoll_pwait2", libc::SYS_epoll_pwait2, Gate::Always),
		Watched::both("rt_sigtimedwait", libc::SYS_rt_sigtimedwait, Gate::Always),
		Watched::sigsuspend(),
		Watched::both("timerfd_settime", libc::SYS_timerfd_settime, Gate::Always),
		Watched::both("timer_settime", libc::SYS_timer_settime, Gate::Always),
		Watched::both("setsockopt", libc::SYS_setsockopt, Gate::SockTimeout),
		Watched::both("futex_waitv", libc::SYS_futex_waitv, Gate::Always),
		Watched::both("semtimedop", libc::SYS_semtimedop, Gate::Always),
		Watched::both("mq_timedsend", libc::SYS_mq_timedsend, Gate::Always),
		Watched::both("mq_timedreceive", libc::SYS_mq_timedreceive, Gate::Always),
		Watched::both("io_getevents", libc::SYS_io_getevents, Gate::Always),
		Watched::both("io_pgetevents", SYS_IO_PGETEVENTS, Gate::Always),
		Watched::both("recvmmsg", libc::SYS_recvmmsg, Gate::Always),
		Watched::both("io_uring_enter", libc::SYS_io_uring_enter, Gate::Always),
	];
}

/// Other architectures: no tracking.
#[cfg(not(any(
	all(target_arch = "x86_64", target_pointer_width = "64"),
	all(target_arch = "aarch64", target_endian = "little", target_pointer_width = "64"),
)))]
mod arch {
	use super::Traced;
	#[cfg(any(test, feature = "test-support"))]
	use super::Watched;

	pub(super) const AUDIT_ARCH: Option<u32> = None;
	pub(super) const TRACED: &[Traced] = &[];
	#[cfg(any(test, feature = "test-support"))]
	pub(super) const X32_BIT: Option<u32> = None;
	#[cfg(any(test, feature = "test-support"))]
	pub(super) const WATCHED: &[Watched] = &[];
}

/// The filter, built before any child, which only reads it.
/// Empty where tracking is unsupported.
static FILTER: LazyLock<Vec<SockFilter>> = LazyLock::new(|| {
	let calls = TRACED.iter().map(|call| (call.nr, call.gate));
	build_filter(calls, SECCOMP_RET_USER_NOTIF, OtherAbi::Allow)
});

/// Instructions of one flags check.
const FLAGS_CHECK: usize = 3;

/// What a filter does with a call through another ABI than the
/// architecture's own (32-bit code on `x86_64`).
#[derive(Clone, Copy)]
enum OtherAbi {
	/// Allows it: file tracking leaves such calls untracked.
	Allow,
	/// Acts on it, x32 calls on `x86_64` included (bit 30 of the number).
	#[cfg(any(test, feature = "test-support"))]
	Act,
}

/// A filter that returns `action` for each call of `calls` whose gate
/// passes and allows every other call, and treats a call through another
/// ABI as `other_abi` says. Empty where the architecture has no filter.
fn build_filter(
	calls: impl ExactSizeIterator<Item = (libc::c_long, Gate)> + Clone,
	action: u32,
	other_abi: OtherAbi,
) -> Vec<SockFilter> {
	let Some(audit_arch) = AUDIT_ARCH else {
		return Vec::new();
	};
	let x32 = match other_abi {
		OtherAbi::Allow => None,
		#[cfg(any(test, feature = "test-support"))]
		OtherAbi::Act => arch::X32_BIT,
	};
	let checks: usize = calls.clone().map(|(_, gate)| gate.check_len()).sum();
	// Layout: the ABI check (load, compare), the number's load and, for an
	// acting filter on `x86_64`, the x32 check; one comparison per call;
	// allow any other call; the gates' checks; the shared returns. Jumps
	// only go forward.
	let header = 3 + usize::from(x32.is_some());
	let first_check = header + calls.len() + 1;
	let allow = first_check + checks;
	let act = allow + 1;
	let other = match other_abi {
		OtherAbi::Allow => allow,
		#[cfg(any(test, feature = "test-support"))]
		OtherAbi::Act => act,
	};

	let mut filter = Vec::with_capacity(act + 1);
	filter.push(load(offset_of!(SeccompData, arch)));
	jump(&mut filter, BPF_JEQ_K, audit_arch, 2, other);
	filter.push(load(offset_of!(SeccompData, nr)));
	if let Some(bit) = x32 {
		jump(&mut filter, BPF_JSET_K, bit, act, header);
	}
	let mut check = first_check;
	for (nr, gate) in calls.clone() {
		let to = match gate.check_len() {
			0 => act,
			len => {
				let at = check;
				check += len;
				at
			},
		};
		let next = filter.len() + 1;
		jump(&mut filter, BPF_JEQ_K, nr as u32, to, next);
	}
	filter.push(ret(SECCOMP_RET_ALLOW));
	assert_eq!(filter.len(), first_check, "seccomp filter layout");
	for (_, gate) in calls {
		gate.check(&mut filter, allow, act);
	}
	assert_eq!(filter.len(), allow, "seccomp filter layout");
	filter.push(ret(SECCOMP_RET_ALLOW));
	filter.push(ret(action));
	filter
}

/// Loads the 32-bit word at `offset` of the call's `seccomp_data`.
const fn load(offset: usize) -> SockFilter {
	SockFilter { code: BPF_LD_W_ABS, jt: 0, jf: 0, k: offset as u32 }
}

/// Loads the low word of the call's argument `arg`: the whole of an `int`
/// or an `unsigned int` (little-endian).
const fn load_arg(arg: usize) -> SockFilter {
	load(offset_of!(SeccompData, args) + arg * size_of::<u64>())
}

/// Returns `action`.
const fn ret(action: u32) -> SockFilter {
	SockFilter { code: BPF_RET_K, jt: 0, jf: 0, k: action }
}

/// Appends a conditional jump to instruction `yes` (condition met) or `no`.
fn jump(filter: &mut Vec<SockFilter>, code: u16, k: u32, yes: usize, no: usize) {
	let at = filter.len();
	// Classic BPF jumps forward only, by an 8-bit count of skipped
	// instructions.
	let skip = |to: usize| {
		to.checked_sub(at + 1)
			.and_then(|skip| u8::try_from(skip).ok())
			.expect("seccomp filter jumps go forward by at most 255 instructions")
	};
	filter.push(SockFilter { code, jt: skip(yes), jf: skip(no), k });
}

/// Whether spawns can track their process tree's file changes: a supported
/// architecture, a kernel of at least [`MIN_KERNEL`] offering user
/// notifications, and `/proc`. Builds the filter.
pub(crate) fn supported() -> bool {
	static SUPPORTED: LazyLock<bool> =
		LazyLock::new(|| !FILTER.is_empty() && notifications_usable());
	*SUPPORTED
}

/// Whether the kernel is at least [`MIN_KERNEL`] and offers user
/// notifications.
fn notifications_usable() -> bool {
	std::fs::read_to_string("/proc/sys/kernel/osrelease")
		.is_ok_and(|release| kernel_at_least(&release, MIN_KERNEL))
		&& user_notifications().is_ok()
}

/// Whether kernel `release` (`6.8.0-45-generic`) is at least
/// `major.minor`.
fn kernel_at_least(release: &str, (major, minor): (u32, u32)) -> bool {
	let mut numbers = release.trim().split('.').map(|part| {
		let digits = part.bytes().take_while(u8::is_ascii_digit).count();
		part[..digits].parse::<u32>().ok()
	});
	let version = (numbers.next().flatten(), numbers.next().flatten());
	matches!(version, (Some(have_major), Some(have_minor)) if (have_major, have_minor) >= (major, minor))
}

/// Whether the kernel offers `SECCOMP_RET_USER_NOTIF`: where it does not,
/// seccomp(2)'s refusal of the `SECCOMP_GET_ACTION_AVAIL` check.
fn user_notifications() -> io::Result<()> {
	let action = SECCOMP_RET_USER_NOTIF;
	// SAFETY: SECCOMP_GET_ACTION_AVAIL reads the `u32` action behind the
	// pointer, which outlives the call.
	let asked =
		unsafe { libc::syscall(libc::SYS_seccomp, SECCOMP_GET_ACTION_AVAIL, 0, &raw const action) };
	if asked == 0 {
		Ok(())
	} else {
		Err(io::Error::last_os_error())
	}
}

/// Whether `path` is a set-user-ID or set-group-ID program, which loses its
/// privileges under the filter (`PR_SET_NO_NEW_PRIVS`).
pub(super) fn is_setuid_or_setgid(path: &Path) -> bool {
	std::fs::metadata(path).is_ok_and(|meta| meta.mode() & (libc::S_ISUID | libc::S_ISGID) != 0)
}

/// The child's half of a tracked spawn: its end of the socket, and the
/// filter to install.
pub(super) struct ChildSetup {
	sock:   OwnedFd,
	filter: &'static [SockFilter],
}

/// The parent's half of a tracked spawn: its end of the socket the
/// children's listeners arrive on.
pub(super) struct ParentChannel {
	sock: OwnedFd,
}

/// Written by a child that installed the filter but could not pass on its
/// listener.
const LOST_LISTENER: &[u8] = b"omp: file-change tracking: cannot pass the seccomp listener on\n";

impl ChildSetup {
	/// Both halves of a tracked spawn; builds the filter, so the child only
	/// reads it. The child's socket is numbered `floor` or above, where none of
	/// the descriptors the child installs before the filter replaces it.
	/// `Unsupported` on architectures without tracking.
	pub(super) fn new(floor: RawFd) -> io::Result<(Self, ParentChannel)> {
		let filter: &'static [SockFilter] = &FILTER;
		if filter.is_empty() {
			return Err(io::ErrorKind::Unsupported.into());
		}
		let (parent, mut child) = socket_pair()?;
		if child.as_raw_fd() < floor {
			child = dup_above(child.as_raw_fd(), floor)?;
		}
		Ok((Self { sock: child, filter }, ParentChannel { sock: parent }))
	}

	/// The child keeps this socket when it closes the host's descriptors,
	/// until [`Self::install_in_child`] sends the listener and closes it.
	pub(super) fn socket_fd(&self) -> RawFd {
		self.sock.as_raw_fd()
	}

	/// Installs the filter and sends its listener to the parent, then closes
	/// the listener and this end of the socket. Without the filter (no
	/// `PR_SET_NO_NEW_PRIVS`, a refused filter, a tree under a listener
	/// already) it only closes the socket, and the program runs untracked.
	/// A child holding the filter but unable to pass its listener on exits
	/// with status 126: every call the filter traps would fail with `ENOSYS`.
	///
	/// Makes system calls alone, those that are cancellation points in a libc
	/// without its wrapper: no allocation, no lock. `errno`, which a vfork
	/// child shares with the thread that cloned it, stays as it was.
	///
	/// # Safety
	///
	/// Call in the child, with a descriptor table of its own, as its last step
	/// before `execve`: the filter judges every later call. The child must then
	/// exec or `_exit` without dropping `self`, whose descriptor this closes.
	pub(super) unsafe fn install_in_child(&self) {
		let sock = self.sock.as_raw_fd();
		// SAFETY: the caller's contract is `install_filter`'s; the caller
		// owns `sock` and is about to exec. libc's errno location of the
		// calling thread is always valid.
		unsafe {
			let errno = libc::__errno_location();
			let before = *errno;
			if let Ok(Some(listener)) = install_filter(self.filter, SECCOMP_FILTER_FLAG_NEW_LISTENER) {
				let sent = send_fd(sock, listener);
				libc::syscall(libc::SYS_close, listener);
				if !sent {
					libc::syscall(
						libc::SYS_write,
						libc::STDERR_FILENO,
						LOST_LISTENER.as_ptr(),
						LOST_LISTENER.len(),
					);
					libc::_exit(126);
				}
			}
			libc::syscall(libc::SYS_close, sock);
			*errno = before;
		}
	}
}

/// A connected pair of close-on-exec `SOCK_SEQPACKET` sockets: the parent's
/// end, then the child's.
fn socket_pair() -> io::Result<(OwnedFd, OwnedFd)> {
	let mut fds = [0; 2];
	// SAFETY: `fds` has room for the two descriptors socketpair returns.
	let made = unsafe {
		libc::socketpair(
			libc::AF_UNIX,
			libc::SOCK_SEQPACKET | libc::SOCK_CLOEXEC,
			0,
			fds.as_mut_ptr(),
		)
	};
	if made < 0 {
		return Err(io::Error::last_os_error());
	}
	// SAFETY: socketpair returned two new descriptors, now ours.
	Ok(unsafe { (OwnedFd::from_raw_fd(fds[0]), OwnedFd::from_raw_fd(fds[1])) })
}

/// Installs `filter` in the calling process (with `PR_SET_NO_NEW_PRIVS`):
/// the listener when `flags` asks for one, `None` when it does not, or the
/// errno of a refused `prctl` or `seccomp`.
///
/// Makes system calls alone: no allocation, no lock.
///
/// # Safety
///
/// Call in a child as its last step before `execve`: the filter applies to
/// every later call of the process and of everything it starts.
unsafe fn install_filter(
	filter: &[SockFilter],
	flags: libc::c_ulong,
) -> Result<Option<RawFd>, libc::c_int> {
	let prog = SockFprog { len: filter.len() as u16, filter: filter.as_ptr() };
	let (on, unused): (libc::c_ulong, libc::c_ulong) = (1, 0);
	// SAFETY: plain calls on integers and on `prog`, which points at
	// `filter`, live for the calls.
	unsafe {
		if libc::prctl(libc::PR_SET_NO_NEW_PRIVS, on, unused, unused, unused) != 0 {
			return Err(errno());
		}
		let installed =
			libc::syscall(libc::SYS_seccomp, SECCOMP_SET_MODE_FILTER, flags, &raw const prog);
		if installed < 0 {
			return Err(errno());
		}
		Ok((flags & SECCOMP_FILTER_FLAG_NEW_LISTENER != 0).then_some(installed as RawFd))
	}
}

impl ParentChannel {
	/// Starts the thread that serves the children's listeners for
	/// `collector`; it ends once the socket has ended (every child's end and
	/// the parent's [`ChildSetup`] closed) and every listener has hung up.
	/// Never blocks: a child may still be on its way to its exec (an open of
	/// a FIFO).
	///
	/// # Errors
	///
	/// When the thread cannot start. The socket is closed then, so no child may
	/// install the filter: it could not pass its listener on.
	pub(super) fn start_supervisor(self, collector: ChangeCollector) -> io::Result<()> {
		let sock = self.sock;
		crate::sys::thread::spawn_helper(
			thread::Builder::new()
				.name("omp-seccomp".to_owned())
				.stack_size(128 << 10),
			move || {
				let recorder = Recorder { collector, buf: [0; PATH_BYTES] };
				supervisor_loop(sock, Vec::with_capacity(1), recorder);
			},
		)?;
		Ok(())
	}
}

/// Bytes of one `SCM_RIGHTS` message carrying one descriptor.
const FD_SPACE: usize = {
	// SAFETY: CMSG_SPACE only computes a size.
	let space = unsafe { libc::CMSG_SPACE(size_of::<RawFd>() as libc::c_uint) };
	space as usize
};

/// Room for one `SCM_RIGHTS` message carrying one descriptor, aligned for
/// its header.
#[repr(C, align(8))]
struct Control {
	bytes: [u8; FD_SPACE],
}

const _: () = assert!(align_of::<Control>() >= align_of::<libc::cmsghdr>());

/// A message of the one buffer `iov` with `control` for its ancillary
/// data. Async-signal-safe.
const fn message(iov: &mut libc::iovec, control: &mut Control) -> libc::msghdr {
	// SAFETY: all-zero bytes are a valid `msghdr`: null pointers, zero
	// lengths and (musl) zero padding.
	let mut msg: libc::msghdr = unsafe { std::mem::zeroed() };
	msg.msg_iov = iov;
	msg.msg_iovlen = 1;
	msg.msg_control = control.bytes.as_mut_ptr().cast();
	msg.msg_controllen = FD_SPACE as _;
	msg
}

/// Sends `fd` over `sock` with a byte of payload; false when it could not.
/// Makes system calls alone, not the libc's `sendmsg`, a cancellation point:
/// a vfork child, which shares the host's thread state, calls it.
fn send_fd(sock: RawFd, fd: RawFd) -> bool {
	let mut byte = [1u8];
	let mut iov = libc::iovec { iov_base: byte.as_mut_ptr().cast(), iov_len: byte.len() };
	let mut control = Control { bytes: [0; FD_SPACE] };
	let msg = message(&mut iov, &mut control);
	// SAFETY: `msg` describes `control`, aligned and with room for one
	// header and one descriptor, so its first header is not null.
	unsafe {
		let cmsg = libc::CMSG_FIRSTHDR(&raw const msg);
		(*cmsg).cmsg_level = libc::SOL_SOCKET;
		(*cmsg).cmsg_type = libc::SCM_RIGHTS;
		(*cmsg).cmsg_len = libc::CMSG_LEN(size_of::<RawFd>() as libc::c_uint) as _;
		libc::CMSG_DATA(cmsg).cast::<RawFd>().write_unaligned(fd);
	}
	loop {
		// SAFETY: `msg` and the buffers it points at are live for the call.
		if unsafe { libc::syscall(libc::SYS_sendmsg, sock, &raw const msg, libc::MSG_NOSIGNAL) } >= 0
		{
			return true;
		}
		if errno() != libc::EINTR {
			return false;
		}
	}
}

/// What one message on the parent's socket brought.
enum Received {
	/// A child's listener.
	Listener(OwnedFd),
	/// A child's listener, still on the socket: this process has no free
	/// descriptor.
	Full,
	/// No descriptor, with the message's byte: the child sent a byte alone.
	#[cfg_attr(
		not(any(test, feature = "test-support")),
		expect(dead_code, reason = "only timed_waits reads the byte")
	)]
	Nothing(u8),
	/// Every child's end is closed.
	End,
}

/// Receives one message from `sock`, its descriptor close-on-exec.
///
/// The message is looked at first (`MSG_PEEK`), which gives a descriptor of
/// its own, and then taken without one: taking it with no descriptor free
/// would close the listener.
fn recv_fd(sock: RawFd) -> Received {
	let mut byte = [0u8];
	let mut iov = libc::iovec { iov_base: byte.as_mut_ptr().cast(), iov_len: byte.len() };
	let mut control = Control { bytes: [0; FD_SPACE] };
	let mut msg = message(&mut iov, &mut control);
	// SAFETY: `msg` describes `iov` and `control`, live and writable.
	if unsafe { receive(sock, &mut msg, libc::MSG_PEEK | libc::MSG_CMSG_CLOEXEC) } <= 0 {
		return Received::End;
	}
	let listener = listener_of(&msg);
	if listener.is_none() && msg.msg_flags & libc::MSG_CTRUNC != 0 {
		return Received::Full;
	}
	msg.msg_control = ptr::null_mut();
	msg.msg_controllen = 0;
	// A message that cannot be taken would be looked at again and again.
	// SAFETY: `msg` describes `iov` alone now, live and writable.
	if unsafe { receive(sock, &mut msg, 0) } <= 0 {
		return Received::End;
	}
	listener.map_or(Received::Nothing(byte[0]), Received::Listener)
}

/// `recvmsg` on `sock`, again on `EINTR`: the bytes received, 0 at the end,
/// or less where it failed.
///
/// # Safety
///
/// The buffers `msg` describes are live and writable for the call.
unsafe fn receive(sock: RawFd, msg: &mut libc::msghdr, flags: libc::c_int) -> isize {
	loop {
		// SAFETY: the caller's contract.
		let received = unsafe { libc::recvmsg(sock, msg, flags) };
		if received >= 0 || errno() != libc::EINTR {
			return received;
		}
	}
}

/// The descriptor a received message gave this process.
fn listener_of(msg: &libc::msghdr) -> Option<OwnedFd> {
	// SAFETY: `msg` holds the control length the kernel wrote, which
	// CMSG_FIRSTHDR checks covers a header.
	let cmsg = unsafe { libc::CMSG_FIRSTHDR(msg) };
	if cmsg.is_null() {
		return None;
	}
	// SAFETY: a non-null header lies at the start of the message's control
	// buffer, aligned.
	let header = unsafe { cmsg.read() };
	if header.cmsg_level != libc::SOL_SOCKET || header.cmsg_type != libc::SCM_RIGHTS {
		return None;
	}
	// SAFETY: the kernel writes a rights header only with a descriptor
	// after it, installed in our table.
	let fd = unsafe { libc::CMSG_DATA(cmsg).cast::<RawFd>().read_unaligned() };
	// SAFETY: the received descriptor is new and ours.
	Some(unsafe { OwnedFd::from_raw_fd(fd) })
}

/// How long the supervisor waits for a free descriptor before it looks at a
/// listener again.
const FULL_WAIT: Duration = Duration::from_millis(10);

/// What a supervisor does with each call its listeners report, before the
/// call proceeds, and with each listener that arrives.
trait Handler {
	/// The call of `req` is about to proceed.
	fn notified(&mut self, req: &SeccompNotif);

	/// `listener` arrived, to be served from now on.
	fn arrived(&mut self, _listener: &OwnedFd) {}
}

/// File tracking's handler: remembers the paths each call is about to
/// change.
struct Recorder {
	collector: ChangeCollector,
	buf:       [u8; PATH_BYTES],
}

impl Handler for Recorder {
	fn notified(&mut self, req: &SeccompNotif) {
		record(req, &self.collector, &mut self.buf);
	}
}

/// Serves `listeners`, and the listeners arriving on `sock`, for `handler`
/// until the socket has ended and every listener has hung up.
fn supervisor_loop(sock: OwnedFd, listeners: Vec<OwnedFd>, mut handler: impl Handler) {
	// The listeners and the socket must close before the handler (a
	// `Recorder`'s collector) drops, and parameters drop after every local.
	let mut sock = Some(sock);
	let mut listeners = listeners;
	let mut polled: Vec<libc::pollfd> = Vec::with_capacity(2);
	while sock.is_some() || !listeners.is_empty() {
		polled.clear();
		polled.extend(sock.iter().chain(&listeners).map(|fd| libc::pollfd {
			fd:      fd.as_raw_fd(),
			events:  libc::POLLIN,
			revents: 0,
		}));
		// SAFETY: `polled` holds `polled.len()` initialized entries.
		if unsafe { libc::poll(polled.as_mut_ptr(), polled.len() as libc::nfds_t, -1) } < 0 {
			if errno() == libc::EINTR {
				continue;
			}
			break;
		}
		let (sock_polled, listeners_polled) = polled.split_at(usize::from(sock.is_some()));
		let mut events = listeners_polled.iter().map(|entry| entry.revents);
		listeners.retain(|listener| match events.next() {
			Some(revents) if revents & libc::POLLIN != 0 => serve(listener.as_raw_fd(), &mut handler),
			// Hung up: every process using its filter is gone. (A bare
			// POLLERR is a poll interrupted by a signal.)
			Some(revents) => revents & libc::POLLHUP == 0,
			None => true,
		});
		if sock_polled.first().is_some_and(|entry| entry.revents != 0)
			&& let Some(socket) = &sock
		{
			match recv_fd(socket.as_raw_fd()) {
				Received::Listener(listener) => {
					handler.arrived(&listener);
					listeners.push(listener);
				},
				Received::Full => thread::sleep(FULL_WAIT),
				Received::Nothing(_) => {},
				Received::End => sock = None,
			}
		}
	}
}

/// Answers one notification on `listener`: lets `handler` see the call,
/// then lets the call proceed. False when the listener failed.
fn serve(listener: RawFd, handler: &mut impl Handler) -> bool {
	// Zeroed: the kernel refuses anything else.
	let mut req = SeccompNotif::default();
	// SAFETY: `req` is a writable `struct seccomp_notif`, the size the
	// request encodes.
	if unsafe { libc::ioctl(listener, SECCOMP_IOCTL_NOTIF_RECV, &raw mut req) } < 0 {
		// ENOENT: the caller is gone (killed while waiting).
		return matches!(errno(), libc::EINTR | libc::ENOENT);
	}
	handler.notified(&req);
	let resp = SeccompNotifResp {
		id:    req.id,
		val:   0,
		error: 0,
		flags: SECCOMP_USER_NOTIF_FLAG_CONTINUE,
	};
	loop {
		// SAFETY: `resp` is a `struct seccomp_notif_resp`, the size the
		// request encodes.
		if unsafe { libc::ioctl(listener, SECCOMP_IOCTL_NOTIF_SEND, &raw const resp) } == 0 {
			return true;
		}
		match errno() {
			libc::EINTR => {},
			// The caller is gone, or a signal interrupted its call (which
			// restarts with a new notification).
			libc::ENOENT => return true,
			_ => return false,
		}
	}
}

/// Touches the paths the call of `req` is about to change.
fn record(req: &SeccompNotif, collector: &ChangeCollector, buf: &mut [u8; PATH_BYTES]) {
	let Some(call) = TRACED
		.iter()
		.find(|call| call.nr == libc::c_long::from(req.data.nr))
	else {
		return;
	};
	let pid = req.pid as libc::pid_t;
	let args = &req.data.args;
	if let Gate::OpenHow(arg) = call.gate
		&& !read_u64(pid, args[arg]).is_some_and(opens_to_write)
	{
		return;
	}
	for &(dir_arg, path_arg) in call.paths {
		let dirfd = dir_arg.map_or(libc::AT_FDCWD, |arg| args[arg] as libc::c_int);
		if let Some(path) =
			read_child_cstr(pid, args[path_arg], buf).and_then(|path| resolve_at(pid, dirfd, path))
		{
			collector.touch(&path);
		}
	}
}

/// Whether open `flags` may change the file they name.
const fn opens_to_write(flags: u64) -> bool {
	flags & WRITE_FLAGS as u64 != 0 && flags & DIRECTORY_FLAG as u64 == 0
}

/// Longest path a call takes, with its NUL (`PATH_MAX`).
const PATH_BYTES: usize = libc::PATH_MAX as usize;
/// The smallest page: a read within one never runs into an unmapped
/// neighbour, whatever the page size.
const PAGE: usize = 4096;

/// Reads into `buf` as many bytes at `addr` in process `pid` as it can.
fn read_child(pid: libc::pid_t, addr: u64, buf: &mut [u8]) -> Option<usize> {
	let local = libc::iovec { iov_base: buf.as_mut_ptr().cast(), iov_len: buf.len() };
	let remote =
		libc::iovec { iov_base: ptr::without_provenance_mut(addr as usize), iov_len: buf.len() };
	// SAFETY: `local` covers `buf`, writable for its length; the kernel
	// checks `remote` against the other process's address space.
	let read = unsafe { libc::process_vm_readv(pid, &raw const local, 1, &raw const remote, 1, 0) };
	usize::try_from(read).ok()
}

/// The `u64` at `addr` in process `pid`.
fn read_u64(pid: libc::pid_t, addr: u64) -> Option<u64> {
	let mut bytes = [0; 8];
	if read_child(pid, addr, &mut bytes)? < bytes.len() {
		return None;
	}
	Some(u64::from_ne_bytes(bytes))
}

/// The NUL-terminated string at `addr` in process `pid`, read into `buf` a
/// page at most at a time, so the page after the string's end is never
/// read; `None` past `PATH_MAX` or unreadable memory.
fn read_child_cstr(pid: libc::pid_t, addr: u64, buf: &mut [u8; PATH_BYTES]) -> Option<&[u8]> {
	let mut len = 0;
	while len < buf.len() {
		let at = addr.checked_add(len as u64)?;
		let chunk = (buf.len() - len).min(PAGE - (at as usize % PAGE));
		let read = read_child(pid, at, &mut buf[len..len + chunk])?;
		if let Some(nul) = buf[len..len + read].iter().position(|&byte| byte == 0) {
			return Some(&buf[..len + nul]);
		}
		if read < chunk {
			return None;
		}
		len += read;
	}
	None
}

/// Host path `path` names for process `pid` relative to directory
/// descriptor `dirfd` (`AT_FDCWD`: its working directory); `None` for an
/// empty path or a directory that cannot be resolved.
fn resolve_at(pid: libc::pid_t, dirfd: libc::c_int, path: &[u8]) -> Option<PathBuf> {
	let path = Path::new(OsStr::from_bytes(path));
	if path.as_os_str().is_empty() {
		return None;
	}
	if path.is_absolute() {
		return Some(normalize(path));
	}
	let dir = match dirfd {
		libc::AT_FDCWD => format!("/proc/{pid}/cwd"),
		fd if fd >= 0 => format!("/proc/{pid}/fd/{fd}"),
		_ => return None,
	};
	// Not a directory (`socket:[…]`): the call fails anyway.
	let dir = std::fs::read_link(dir)
		.ok()
		.filter(|dir| dir.is_absolute())?;
	Some(normalize(&dir.join(path)))
}

/// Absolute `path` without `.` components or repeated separators; with
/// `..` components, its directory's real path joined with its name, as the
/// kernel resolves it.
fn normalize(path: &Path) -> PathBuf {
	let lexical = || path.components().collect::<PathBuf>();
	if !path.components().any(|part| part == Component::ParentDir) {
		return lexical();
	}
	match (path.parent(), path.file_name()) {
		(Some(dir), Some(name)) => {
			std::fs::canonicalize(dir).map_or_else(|_| lexical(), |dir| dir.join(name))
		},
		_ => std::fs::canonicalize(path).unwrap_or_else(|_| lexical()),
	}
}

/// The calls of a spawned shell's tree that wait on time, for a test.
///
/// Where the kernel offers user notification (mode N) the filter counts
/// each such call ([`CALLS`](timed_waits::CALLS)) and lets it proceed;
/// elsewhere (mode K, gVisor) a call ends the process that makes it. The
/// test's spawn installs the filter as its child's last step
/// ([`Setup`](timed_waits::Setup)), and reads what it saw through
/// [`Channel::start`](timed_waits::Channel::start) and
/// [`Observer::settled`](timed_waits::Observer::settled).
///
/// Unlike file tracking, which runs the program untracked when the install
/// fails, every failure here fails the spawn: a test that observes nothing
/// must not pass.
#[cfg(any(test, feature = "test-support"))]
pub mod timed_waits {
	use std::{
		io,
		os::fd::{AsRawFd, OwnedFd, RawFd},
		sync::{
			Arc, LazyLock,
			atomic::{AtomicU64, Ordering},
		},
		thread,
		time::{Duration, Instant},
	};

	use parking_lot::Mutex;

	use super::{
		Handler, OtherAbi, Received, SECCOMP_FILTER_FLAG_NEW_LISTENER, SECCOMP_RET_USER_NOTIF,
		SeccompNotif, SockFilter, arch::WATCHED, build_filter, errno, install_filter,
		notifications_usable, recv_fd, send_fd, socket_pair, supervisor_loop,
	};

	/// `SECCOMP_RET_KILL_PROCESS`: the call ends its whole process with
	/// `SIGSYS`.
	const SECCOMP_RET_KILL_PROCESS: u32 = 0x8000_0000;

	/// The names of the calls the filter acts on, in its order. Mode K
	/// leaves out `rt_sigsuspend`, with which zsh waits for its children
	/// outside the window. Any call through another ABI is acted on too.
	pub const CALLS: [&str; WATCHED.len()] = {
		let mut names = [""; WATCHED.len()];
		let mut i = 0;
		while i < names.len() {
			names[i] = WATCHED[i].name;
			i += 1;
		}
		names
	};

	/// Mode N's program, built before any fork: the forked child only reads
	/// it.
	static PROG_N: LazyLock<Vec<SockFilter>> = LazyLock::new(|| program(Mode::Notify));
	/// Mode K's program, built likewise.
	static PROG_K: LazyLock<Vec<SockFilter>> = LazyLock::new(|| program(Mode::Kill));

	/// The program of `mode`: each call of [`CALLS`] that its gate passes,
	/// and each call through another ABI, is notified (N) or ends its
	/// process (K). Empty on an architecture with no table.
	fn program(mode: Mode) -> Vec<SockFilter> {
		let (kill, action) = match mode {
			Mode::Notify => (false, SECCOMP_RET_USER_NOTIF),
			Mode::Kill => (true, SECCOMP_RET_KILL_PROCESS),
		};
		let calls: Vec<_> = WATCHED
			.iter()
			.filter(|call| call.kill || !kill)
			.map(|call| (call.nr, call.gate))
			.collect();
		build_filter(calls.iter().copied(), action, OtherAbi::Act)
	}

	/// How the filter observes a call.
	#[derive(Clone, Copy, Debug, PartialEq, Eq)]
	pub enum Mode {
		/// Seccomp user notification: each call is counted, then proceeds.
		Notify,
		/// No user notification (gVisor): each call ends its process with
		/// `SIGSYS`.
		Kill,
	}

	impl Mode {
		/// [`Self::Notify`] where the kernel is recent enough for file
		/// tracking and offers user notification, else [`Self::Kill`].
		pub fn for_this_kernel() -> Self {
			if notifications_usable() {
				Self::Notify
			} else {
				Self::Kill
			}
		}

		/// `e` from a spawn under this mode, with the reason a refused
		/// install has. A child step passes only an errno back to the
		/// spawn, so the text is built here, in the parent.
		#[must_use]
		pub fn explain(self, e: io::Error) -> io::Error {
			if self == Self::Notify && e.raw_os_error() == Some(libc::EBUSY) {
				return io::Error::new(
					e.kind(),
					"seccomp user notification refused (EBUSY): child processes would go uncounted, \
					 and the test does not fall back to mode K",
				);
			}
			e
		}
	}

	/// The child's half: its end of the socket, the program to install and
	/// the mode.
	pub struct Setup {
		sock:   OwnedFd,
		filter: &'static [SockFilter],
		mode:   Mode,
	}

	/// The parent's half: its end of the socket, and the mode that the
	/// child's one message must match.
	pub struct Channel {
		sock: OwnedFd,
		mode: Mode,
	}

	impl Setup {
		/// Both halves for `mode`; builds the mode's program, so the forked
		/// child only reads it. `Unsupported` on an architecture with no
		/// table.
		pub fn new(mode: Mode) -> io::Result<(Self, Channel)> {
			let filter: &'static [SockFilter] = match mode {
				Mode::Notify => &PROG_N,
				Mode::Kill => &PROG_K,
			};
			if filter.is_empty() {
				return Err(io::ErrorKind::Unsupported.into());
			}
			let (parent, child) = socket_pair()?;
			Ok((Self { sock: child, filter, mode }, Channel { sock: parent, mode }))
		}

		/// Installs the program, then tells the parent through the socket:
		/// in mode N it sends the listener, in mode K the byte `b'K'`. Then
		/// it closes this end of the socket. A refused `prctl` or `seccomp`
		/// returns its errno, a listener that cannot be sent `EPIPE`, and a
		/// byte that cannot be sent its errno: each fails the spawn.
		///
		/// Async-signal-safe: no allocation, no lock.
		///
		/// # Safety
		///
		/// Call in the forked child as its last step before `execve`: the
		/// program applies to every later call, and in mode N a call waits
		/// for the supervisor that [`Channel::start`] starts in the parent.
		/// The child must then exec or `_exit` without dropping `self`,
		/// whose descriptor this closes.
		pub unsafe fn install_in_child(&self) -> io::Result<()> {
			let sock = self.sock.as_raw_fd();
			let flags = match self.mode {
				Mode::Notify => SECCOMP_FILTER_FLAG_NEW_LISTENER,
				Mode::Kill => 0,
			};
			// SAFETY: the caller's contract is `install_filter`'s.
			let told = match unsafe { install_filter(self.filter, flags) } {
				Err(code) => Err(code),
				Ok(Some(listener)) => {
					let sent = send_fd(sock, listener);
					// SAFETY: the listener is this child's, and it is sent or
					// lost by now.
					unsafe { libc::close(listener) };
					if sent { Ok(()) } else { Err(libc::EPIPE) }
				},
				Ok(None) => send_byte(sock, b'K'),
			};
			// SAFETY: the caller owns `sock` and is about to exec.
			unsafe { libc::close(sock) };
			told.map_err(io::Error::from_raw_os_error)
		}
	}

	/// Sends the one byte `byte` over `sock`, retrying on `EINTR`; the errno
	/// when it cannot. Async-signal-safe.
	fn send_byte(sock: RawFd, byte: u8) -> Result<(), libc::c_int> {
		loop {
			// A plain send, not `message`: that sets a control length over a
			// zeroed header, which gVisor refuses with `EINVAL`.
			// SAFETY: `byte` is one readable byte, live for the call.
			if unsafe { libc::send(sock, (&raw const byte).cast(), 1, libc::MSG_NOSIGNAL) } >= 0 {
				return Ok(());
			}
			let error = errno();
			if error != libc::EINTR {
				return Err(error);
			}
		}
	}

	impl Channel {
		/// Reads the child's one message and checks it against the mode. In
		/// mode N only a listener passes, and the counting supervisor starts
		/// on it; in mode K only the byte `b'K'` passes. Any other message
		/// is an error that names what arrived. Blocks until the child has
		/// sent it, or its end has closed without (it exec'd or ended).
		pub fn start(self) -> io::Result<Observer> {
			let Self { sock, mode } = self;
			match (mode, recv_fd(sock.as_raw_fd())) {
				(Mode::Notify, Received::Listener(listener)) => {
					let counted = Arc::new(Counted::default());
					let mut counter = Counter(Arc::clone(&counted));
					counter.arrived(&listener);
					crate::sys::thread::spawn_helper(
						thread::Builder::new()
							.name("omp-timed-waits".to_owned())
							.stack_size(128 << 10),
						move || supervisor_loop(sock, vec![listener], counter),
					)?;
					Ok(Observer { counted: Some(counted) })
				},
				(Mode::Kill, Received::Nothing(b'K')) => Ok(Observer { counted: None }),
				(_, Received::End) => Err(io::Error::other("no observer was installed in the child")),
				(Mode::Notify, Received::Full) => Err(io::Error::other(
					"the child's listener did not arrive (the parent's descriptor table is full)",
				)),
				(Mode::Notify, Received::Nothing(byte)) => {
					Err(io::Error::other(format!("the child sent the byte {byte:#04x}, not a listener")))
				},
				(Mode::Kill, Received::Nothing(byte)) => {
					Err(io::Error::other(format!("the child sent the byte {byte:#04x}, not b'K'")))
				},
				(Mode::Kill, Received::Listener(_) | Received::Full) => {
					Err(io::Error::other("a listener arrived from a child in mode K"))
				},
			}
		}
	}

	/// What the counting supervisor shares with the [`Observer`].
	#[derive(Default)]
	struct Counted {
		/// The calls reported so far.
		calls:     AtomicU64,
		/// A clone of each listener, for settling, or why one could not be
		/// cloned.
		listeners: Mutex<Vec<io::Result<OwnedFd>>>,
	}

	impl Counted {
		/// Whether a listener holds a call that is reported but not yet
		/// answered: waiting to be read (`POLLIN`), or read and waiting for
		/// its answer (`POLLOUT`).
		fn in_flight(&self) -> io::Result<bool> {
			let listeners = self.listeners.lock();
			let mut polled = Vec::with_capacity(listeners.len());
			for listener in listeners.iter() {
				let fd = match listener {
					Ok(fd) => fd.as_raw_fd(),
					Err(e) => {
						return Err(io::Error::new(
							e.kind(),
							format!("a listener of the observer could not be watched: {e}"),
						));
					},
				};
				polled.push(libc::pollfd { fd, events: libc::POLLIN | libc::POLLOUT, revents: 0 });
			}
			loop {
				// SAFETY: `polled` holds `polled.len()` initialized entries,
				// whose descriptors the held lock keeps open.
				if unsafe { libc::poll(polled.as_mut_ptr(), polled.len() as libc::nfds_t, 0) } >= 0 {
					break;
				}
				let e = io::Error::last_os_error();
				if e.kind() != io::ErrorKind::Interrupted {
					return Err(e);
				}
			}
			Ok(polled
				.iter()
				.any(|entry| entry.revents & (libc::POLLIN | libc::POLLOUT) != 0))
		}
	}

	/// The counting supervisor's handler.
	struct Counter(Arc<Counted>);

	impl Handler for Counter {
		fn notified(&mut self, _req: &SeccompNotif) {
			// Before the answer: once a call's listener shows nothing in
			// flight, the count holds the call.
			self.0.calls.fetch_add(1, Ordering::SeqCst);
		}

		fn arrived(&mut self, listener: &OwnedFd) {
			self.0.listeners.lock().push(listener.try_clone());
		}
	}

	/// What [`Channel::start`] gives the test.
	pub struct Observer {
		/// Mode N's counts; `None` in mode K.
		counted: Option<Arc<Counted>>,
	}

	impl Observer {
		/// In mode N, the calls counted so far, once no listener holds a call
		/// in flight; an error once `timeout` has passed first. In mode K,
		/// [`Observation::Killing`].
		pub fn settled(&self, timeout: Duration) -> io::Result<Observation> {
			let Some(counted) = &self.counted else {
				return Ok(Observation::Killing);
			};
			let deadline = Instant::now() + timeout;
			loop {
				if !counted.in_flight()? {
					return Ok(Observation::Counted(counted.calls.load(Ordering::SeqCst)));
				}
				if Instant::now() >= deadline {
					return Err(io::Error::new(
						io::ErrorKind::TimedOut,
						"a call the observer counts was still in flight",
					));
				}
				thread::sleep(Duration::from_millis(1));
			}
		}
	}

	/// What the observer saw.
	#[derive(Clone, Copy, Debug, PartialEq, Eq)]
	pub enum Observation {
		/// Mode N: the calls the shell's tree made.
		Counted(u64),
		/// Mode K: a call ends its process, so a tree that ran on made none.
		Killing,
	}

	impl Observation {
		/// The calls made since `earlier`, an earlier observation of the
		/// same observer.
		#[must_use]
		pub const fn since(self, earlier: Self) -> Self {
			match (self, earlier) {
				(Self::Counted(now), Self::Counted(then)) => Self::Counted(now.wrapping_sub(then)),
				_ => Self::Killing,
			}
		}
	}
}

#[cfg(test)]
mod tests {
	use std::{
		os::unix::process::CommandExt as _,
		path::{Path, PathBuf},
		process::{Command, ExitStatus, Stdio},
		sync::{Arc, Mutex},
		time::{Duration, Instant},
	};

	use omp_vfs::{ChangeCollector, ChangeSink, Fs};
	use tempfile::TempDir;

	use super::{ChildSetup, supported, user_notifications};

	/// A reported change: the file's name below the root, and its text before
	/// and after (`None`: no file).
	type Change = (String, Option<String>, Option<String>);

	fn change(name: &str, before: Option<&str>, after: Option<&str>) -> Change {
		(name.to_owned(), before.map(str::to_owned), after.map(str::to_owned))
	}

	/// Records what a collector asks and tells about paths below `root`, and
	/// refuses every other path.
	struct Log {
		root:    PathBuf,
		asked:   Mutex<Vec<PathBuf>>,
		changes: Mutex<Vec<Change>>,
	}

	impl ChangeSink for Log {
		fn wants(&self, path: &Path) -> bool {
			let wanted = path.starts_with(&self.root);
			if wanted {
				self.asked.lock().unwrap().push(path.to_owned());
			}
			wanted
		}

		fn changed(&self, path: PathBuf, before: Option<Vec<u8>>, after: Option<Vec<u8>>) {
			let text = |side: Option<Vec<u8>>| side.map(|bytes| String::from_utf8(bytes).unwrap());
			let name = path
				.strip_prefix(&self.root)
				.unwrap()
				.to_string_lossy()
				.into_owned();
			self
				.changes
				.lock()
				.unwrap()
				.push((name, text(before), text(after)));
		}
	}

	/// A directory whose changes a collector reports to a [`Log`].
	struct Tracked {
		_dir:      TempDir,
		log:       Arc<Log>,
		collector: ChangeCollector,
	}

	impl Tracked {
		/// A directory holding `files` (name, text); `None` where the kernel
		/// cannot track. Where seccomp(2) refuses the user-notification check
		/// with `EINVAL`, as gVisor's does for every operation but
		/// `SECCOMP_SET_MODE_FILTER`, `test` records that absence
		/// (`crate::testkit::absent`), or prints it where nothing records it;
		/// any other refusal fails `test`.
		fn new(test: &str, files: &[(&str, &str)]) -> Option<Self> {
			if !supported() {
				match user_notifications() {
					Ok(()) => eprintln!("seccomp user notifications unavailable: skipped"),
					Err(e) if e.raw_os_error() == Some(libc::EINVAL) => {
						let line = format!(
							"ABSENT: seccomp user notifications: SECCOMP_GET_ACTION_AVAIL for \
							 SECCOMP_RET_USER_NOTIF: {e}"
						);
						if !crate::testkit::absent::record(test, &line) {
							eprintln!("{line}");
						}
					},
					Err(e) => panic!("seccomp(SECCOMP_GET_ACTION_AVAIL, SECCOMP_RET_USER_NOTIF): {e}"),
				}
				return None;
			}
			let dir = tempfile::tempdir().unwrap();
			// Canonical, as the supervisor resolves paths through `/proc`.
			let root = dir.path().canonicalize().unwrap();
			for &(name, text) in files {
				std::fs::write(root.join(name), text).unwrap();
			}
			let log = Arc::new(Log { root, asked: Mutex::default(), changes: Mutex::default() });
			let collector = Fs::native()
				.with_change_sink(log.clone())
				.change_collector()
				.unwrap();
			Some(Self { _dir: dir, log, collector })
		}

		/// Runs `program` with `args` in the directory under the filter, until
		/// it exits.
		fn run(&self, program: &str, args: &[&str]) -> ExitStatus {
			let (setup, channel) = ChildSetup::new(3).unwrap();
			let mut command = Command::new(program);
			command
				.args(args)
				.current_dir(&self.log.root)
				.stdin(Stdio::null())
				.stdout(Stdio::null())
				.stderr(Stdio::null());
			let install = move || {
				// SAFETY: runs in the forked child, last before its exec.
				unsafe { setup.install_in_child() };
				Ok(())
			};
			// SAFETY: the hook is async-signal-safe.
			unsafe { command.pre_exec(install) };
			let mut child = command.spawn().unwrap();
			// The hook goes with the command, and our end of the child's
			// socket with it.
			drop(command);
			channel.start_supervisor(self.collector.clone()).unwrap();
			child.wait().unwrap()
		}

		/// The changes reported once the collector flushed, sorted.
		fn changes(&self) -> Vec<Change> {
			self.collector.flush();
			let mut changes = std::mem::take(&mut *self.log.changes.lock().unwrap());
			changes.sort();
			changes
		}
	}

	#[test]
	fn tracks_native_write_rename_and_unlink() {
		let files = [("a.txt", "old\n"), ("b.txt", "b\n"), ("gone.txt", "gone\n")];
		let Some(tracked) = Tracked::new("tracks_native_write_rename_and_unlink", &files) else {
			return;
		};
		let status =
			tracked.run("/bin/sh", &["-c", "echo edited > a.txt; mv b.txt c.txt; rm gone.txt"]);
		assert!(status.success());
		assert_eq!(tracked.changes(), [
			change("a.txt", Some("old\n"), Some("edited\n")),
			change("b.txt", Some("b\n"), None),
			change("c.txt", None, Some("b\n")),
			change("gone.txt", Some("gone\n"), None),
		]);
	}

	#[test]
	fn tracks_grandchild_across_env_i() {
		let Some(tracked) = Tracked::new("tracks_grandchild_across_env_i", &[]) else {
			return;
		};
		// `; true`: the outer shell forks the inner one rather than exec it.
		let status = tracked.run("/usr/bin/env", &[
			"-i",
			"/bin/sh",
			"-c",
			"/bin/sh -c \"echo deep > deep.txt\"; true",
		]);
		assert!(status.success());
		assert_eq!(tracked.changes(), [change("deep.txt", None, Some("deep\n"))]);
	}

	#[test]
	fn does_not_report_readonly_opens() {
		let files = [("a.txt", "kept\n")];
		let Some(tracked) = Tracked::new("does_not_report_readonly_opens", &files) else {
			return;
		};
		let status = tracked.run("/bin/sh", &["-c", "cat a.txt > /dev/null"]);
		assert!(status.success());
		assert_eq!(tracked.changes(), Vec::<Change>::new());
		// The filter let the read-only open through unnotified.
		assert_eq!(*tracked.log.asked.lock().unwrap(), Vec::<PathBuf>::new());
	}

	#[test]
	fn flush_does_not_hang_on_background_grandchild() {
		let Some(tracked) = Tracked::new("flush_does_not_hang_on_background_grandchild", &[]) else {
			return;
		};
		let started = Instant::now();
		// The orphaned sleep keeps the filter, and so the supervisor, alive
		// past the shell's exit.
		let status = tracked.run("/bin/sh", &["-c", "echo ok > a.txt; (sleep 5 &)"]);
		let changes = tracked.changes();
		let elapsed = started.elapsed();
		assert!(status.success());
		assert!(elapsed < Duration::from_secs(2), "flushed after {elapsed:?}");
		assert_eq!(changes, [change("a.txt", None, Some("ok\n"))]);
	}
}
