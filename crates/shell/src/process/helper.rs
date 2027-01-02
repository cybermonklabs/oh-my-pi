//! Helper processes: the OS processes that stand for the shell's forks.
//!
//! bash and zsh fork for a subshell, a pipeline stage, a substitution or a
//! background job, and the programs such a fork starts are its children.
//! obash runs those forks as vprocs of one process. A vproc that needs an OS
//! process of its own, because it starts a program or its pid is read
//! (`$BASHPID`, `$!`), gets a helper: a new process of the obash binary,
//! started when first needed, as a child of the helper of the fork that
//! made the vproc, or of obash for one the root made. The helper's pid is
//! the vproc's pid. The helper starts the vproc's programs as its own
//! children and reaps them, and reports their stops, continues and exits
//! over a socket; each event stays with the helper until the engine
//! acknowledges it. A program that ends the vproc (bash's and zsh's `exec`
//! of a fork's last command) replaces the helper's process, and the
//! helper's parent reports it.
//!
//! The helper is the only parent of the programs the vproc waits for. When
//! obash hands its work to a new process ([`super::handoff`]), the sockets
//! go with the image, and the new process takes over each program where
//! the old one stopped: no status is lost, as none is held by a process
//! that ends.
//!
//! A helper catches each catchable signal sent to it and reports it; the
//! engine gives the vproc what its own process would have got. A helper
//! that ends without being told (killed) ends its vproc as by the same
//! signal. When obash ends without handing over (it was killed, or its
//! run was cancelled) each helper sees its socket close, ends the programs
//! it started (but detached ones) and exits: nothing is left behind.

use std::{
	collections::{HashMap, HashSet, VecDeque},
	ffi::{CString, OsStr, OsString},
	future::Future,
	io,
	os::{
		fd::{AsFd, AsRawFd, BorrowedFd, FromRawFd, IntoRawFd, OwnedFd, RawFd},
		unix::ffi::OsStrExt,
	},
	pin::Pin,
	sync::{
		Arc,
		atomic::{AtomicI32, Ordering},
	},
	task::{Context, Poll, Wake, Waker},
	time::Instant,
};

use bstr::{BStr, BString};
use serde::{Deserialize, Serialize, de::DeserializeOwned};

use super::relaunch;
use crate::{
	bash::{
		ChildRedirs, CmdTag, EnvView, ExitStatus, ExtProc, JobId, Lineage, OnBusy, OsHandle,
		PgroupSpec, Platform, ProcEvent, ProcUsage, Rlimit, SigSet, Signal, SpawnSpec, StdioSpec,
		Vpid,
	},
	sys::{NativeSpawner, Sessions, SpawnConfig},
};

/// The environment variable that makes a process serve as a helper:
/// `fd=N,ignored=BITS,comm=HEX`. Fd `N` is its socket to the engine;
/// `ignored` the signals (bits n - 1) it keeps ignored, as the shell's
/// process did on entry; `comm` the command name it takes.
pub const ENV: &str = "PI_SHELL_HELPER";

/// Longest a helper that exits waits for the programs it ends
/// ([`crate::sys::settle_escalations`]): past the spawner's grace.
const SETTLE: std::time::Duration = std::time::Duration::from_secs(10);

/// Largest frame either side sends.
const MAX_FRAME: usize = 1 << 24;

/// Most descriptors one message carries: Linux's `SCM_MAX_FD`, past which
/// a sender's `sendmsg` fails. The receiver has room for them all.
const MAX_FDS: usize = 253;

// ---------------------------------------------------------------- the wire

/// One descriptor of a program a helper starts.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
pub(super) enum Slot {
	/// The `n`th descriptor passed with the frame.
	Fd(u32),
	/// `/dev/null`.
	Null,
	/// Closed in the program.
	Closed,
}

/// Where a program a helper starts goes ([`PgroupSpec`]).
#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
pub(super) enum Group {
	New(JobId),
	Join(u32),
	Job { join: Option<u32>, terminal: Option<u32> },
}

/// [`OnBusy`], as it crosses.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
pub(super) enum Busy {
	Retry,
	Fail,
	Child { report: BString, status: u8, exec_diag: BString },
}

/// Whether `spec` gives its program an engine object through a pump of
/// this process ([`StdioSpec::Pipe`]).
fn pumped(spec: &SpawnSpec<'_>) -> bool {
	spec
		.stdio
		.iter()
		.chain(spec.extra_fds.iter().map(|(_, s)| s))
		.any(|s| matches!(s, StdioSpec::Pipe(_)))
}

/// A program for a helper to start ([`SpawnSpec`] without the engine's
/// objects: each descriptor travels with the frame).
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
pub(super) struct Launch {
	pub path:     BString,
	pub argv:     Vec<BString>,
	pub env:      Vec<(BString, BString)>,
	pub cwd:      BString,
	pub stdio:    [Slot; 3],
	pub extra:    Vec<(i32, Slot)>,
	pub group:    Group,
	pub tag:      CmdTag,
	pub vpid:     Vpid,
	pub umask:    u32,
	pub ign:      SigSet,
	pub rlimits:  Vec<(Rlimit, Option<u64>, Option<u64>)>,
	pub label:    u32,
	pub detached: bool,
	pub redirs:   Option<ChildRedirs>,
	pub ctty:     Option<u32>,
	pub busy:     Busy,
}

/// What the engine asks of a helper.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
pub(super) enum Down {
	/// Start `launch` as a child; `fds` descriptors come with the frame.
	Spawn {
		token:  u64,
		launch: Launch,
		fds:    u32,
	},
	/// Become `launch` (the vproc's last command): the helper's parent
	/// reports it from now on. Answered only when refused, before anything
	/// changed ([`Up::Refused`]).
	Exec {
		launch: Launch,
		fds:    u32,
	},
	/// Start a helper as a child, on the socket that comes with the frame.
	Helper {
		token:   u64,
		ignored: u64,
		comm:    u128,
	},
	/// Send the OS signal `sig` to the program or helper `token`.
	Signal {
		token: u64,
		sig:   i32,
	},
	/// Stop, continue it ([`ExtProc::stop`], [`ExtProc::cont`]).
	Stop {
		token: u64,
	},
	Cont {
		token: u64,
	},
	/// [`ExtProc::release`], [`ExtProc::take_custody`].
	Release {
		token: u64,
	},
	Custody {
		token: u64,
	},
	/// The engine let go of it ([`ExtProc`]'s drop).
	Drop {
		token: u64,
	},
	/// The engine took every event of `token` up to `seq`.
	Ack {
		token: u64,
		seq:   u64,
	},
	/// A new process took the engine over: each event after `seq` of
	/// `token` again.
	Hello {
		acked: Vec<(u64, u64)>,
	},
	/// The vproc ended: exit.
	Bye,
}

/// What a helper tells the engine.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
pub(super) enum Up {
	/// `token` runs as `pid` (in group `pgid`, when it leads or joined one).
	Started { token: u64, pid: u32, pgid: Option<u32> },
	/// `token` did not start: errno (0: not an OS error) and the text.
	Failed { token: u64, errno: i32, text: String },
	/// The helper did not become the program ([`Down::Exec`]).
	Refused { errno: i32 },
	/// The `seq`th change of `token` (from 1 on); its resource usage with
	/// its exit.
	Event { token: u64, seq: u64, event: ProcEvent, usage: Option<ProcUsage> },
	/// OS signal `sig` reached the helper.
	Signal { sig: i32 },
}

// ---------------------------------------------------------------- framing

/// Send `msg` as one frame on socket `fd`, `fds` with its first byte.
pub(super) fn send<T: Serialize>(fd: BorrowedFd<'_>, msg: &T, fds: &[RawFd]) -> io::Result<()> {
	let body = postcard::to_stdvec(msg).map_err(io::Error::other)?;
	let len = u32::try_from(body.len()).map_err(io::Error::other)?;
	let mut frame = Vec::with_capacity(4 + body.len());
	frame.extend_from_slice(&len.to_le_bytes());
	frame.extend_from_slice(&body);
	send_all(fd.as_raw_fd(), &frame, fds)
}

#[cfg(any(target_os = "linux", target_os = "android"))]
const SEND_FLAGS: libc::c_int = libc::MSG_NOSIGNAL;
#[cfg(not(any(target_os = "linux", target_os = "android")))]
const SEND_FLAGS: libc::c_int = 0;

/// Send all of `data` on `sock`, `fds` (`SCM_RIGHTS`) with its first bytes:
/// at most [`MAX_FDS`] in one message, as the kernel refuses more, each
/// further part with the next byte ([`Inbox::take_fds`] collects them).
fn send_all(sock: RawFd, mut data: &[u8], fds: &[RawFd]) -> io::Result<()> {
	let mut parts = fds.chunks(MAX_FDS);
	let mut fds = parts.next().unwrap_or_default();
	// SAFETY: CMSG_SPACE only computes a size.
	let most = unsafe { libc::CMSG_SPACE((MAX_FDS * size_of::<RawFd>()) as u32) } as usize;
	// `u64`s align the control buffer for `cmsghdr`.
	let mut control = vec![0u64; most.div_ceil(8)];
	let mut begun = false;
	while !data.is_empty() {
		// A part another follows goes with one byte: the next part needs
		// bytes of its own.
		let len = if fds.is_empty() || parts.len() == 0 {
			data.len()
		} else {
			1
		};
		let mut iov = libc::iovec { iov_base: data.as_ptr().cast_mut().cast(), iov_len: len };
		// SAFETY: msghdr is plain data, valid zeroed.
		let mut msg: libc::msghdr = unsafe { std::mem::zeroed() };
		msg.msg_iov = &raw mut iov;
		msg.msg_iovlen = 1;
		if !fds.is_empty() {
			let fd_bytes = size_of_val(fds);
			// SAFETY: CMSG_SPACE only computes a size.
			let space = unsafe { libc::CMSG_SPACE(fd_bytes as u32) } as usize;
			msg.msg_control = control.as_mut_ptr().cast();
			msg.msg_controllen = space as _;
			// SAFETY: the control buffer holds one header and `fds`
			// (CMSG_SPACE, at most `most`), aligned for `cmsghdr`; the data
			// may be unaligned.
			unsafe {
				let cmsg = libc::CMSG_FIRSTHDR(&raw const msg);
				(*cmsg).cmsg_level = libc::SOL_SOCKET;
				(*cmsg).cmsg_type = libc::SCM_RIGHTS;
				(*cmsg).cmsg_len = libc::CMSG_LEN(fd_bytes as u32) as _;
				let out = libc::CMSG_DATA(cmsg).cast::<RawFd>();
				for (i, &fd) in fds.iter().enumerate() {
					out.add(i).write_unaligned(fd);
				}
			}
		}
		// SAFETY: `msg` points at live buffers for the call.
		let sent = unsafe { libc::sendmsg(sock, &raw const msg, SEND_FLAGS) };
		if let Ok(sent) = usize::try_from(sent) {
			data = &data[sent..];
			fds = parts.next().unwrap_or_default();
			begun = true;
		} else {
			let error = io::Error::last_os_error();
			if error.kind() != io::ErrorKind::Interrupted {
				return Err(cut(sock, begun, error));
			}
		}
	}
	if !fds.is_empty() {
		return Err(cut(
			sock,
			begun,
			io::Error::new(
				io::ErrorKind::InvalidInput,
				"more parts of descriptors than bytes to carry them",
			),
		));
	}
	Ok(())
}

/// `error` of a send on `sock`: when part of the frame went out (`begun`),
/// the stream has lost its frame boundary, so the socket is shut down both
/// ways and no later frame goes on it.
fn cut(sock: RawFd, begun: bool, error: io::Error) -> io::Error {
	if begun {
		// SAFETY: shutdown(2) on a socket this process holds.
		unsafe { libc::shutdown(sock, libc::SHUT_RDWR) };
	}
	error
}

/// The reading side of a socket: bytes and descriptors received and not yet
/// taken as frames.
#[derive(Default)]
pub(super) struct Inbox {
	pub bytes: Vec<u8>,
	/// The descriptors of each message that carried some, in order: each
	/// one frame's ([`Self::take_fds`]). `None` for a message the kernel cut
	/// short (`MSG_CTRUNC`): the descriptors of it that came are closed.
	fds:       VecDeque<Option<Vec<OwnedFd>>>,
}

impl Inbox {
	/// One `recvmsg` from `sock` (blocking as the socket is); `false` at
	/// end of file.
	pub(super) fn fill(&mut self, sock: RawFd) -> io::Result<bool> {
		let mut buf = [0u8; 16384];
		// SAFETY: CMSG_SPACE only computes a size.
		let space = unsafe { libc::CMSG_SPACE((MAX_FDS * size_of::<RawFd>()) as u32) } as usize;
		let mut control = vec![0u64; space.div_ceil(8)];
		loop {
			let mut iov = libc::iovec { iov_base: buf.as_mut_ptr().cast(), iov_len: buf.len() };
			// SAFETY: msghdr is plain data, valid zeroed.
			let mut msg: libc::msghdr = unsafe { std::mem::zeroed() };
			msg.msg_iov = &raw mut iov;
			msg.msg_iovlen = 1;
			msg.msg_control = control.as_mut_ptr().cast();
			msg.msg_controllen = space as _;
			#[cfg(any(target_os = "linux", target_os = "android"))]
			let flags = libc::MSG_CMSG_CLOEXEC;
			#[cfg(not(any(target_os = "linux", target_os = "android")))]
			let flags = 0;
			// SAFETY: `msg` points at live buffers for the call.
			let n = unsafe { libc::recvmsg(sock, &raw mut msg, flags) };
			let Ok(n) = usize::try_from(n) else {
				let error = io::Error::last_os_error();
				if error.kind() == io::ErrorKind::Interrupted {
					continue;
				}
				return Err(error);
			};
			let mut got = Vec::new();
			// SAFETY: the kernel filled the control buffer it was given;
			// the walk stays within `msg_controllen`, and so does each read
			// (the header of a cut message may claim more).
			unsafe {
				let end = control
					.as_ptr()
					.cast::<u8>()
					.add(msg.msg_controllen as usize);
				let mut cmsg = libc::CMSG_FIRSTHDR(&raw const msg);
				while !cmsg.is_null() {
					if (*cmsg).cmsg_level == libc::SOL_SOCKET && (*cmsg).cmsg_type == libc::SCM_RIGHTS {
						let data = libc::CMSG_DATA(cmsg);
						let len = ((*cmsg).cmsg_len as usize)
							.saturating_sub(libc::CMSG_LEN(0) as usize)
							.min((end as usize).saturating_sub(data as usize));
						let data = data.cast::<RawFd>();
						for i in 0..len / size_of::<RawFd>() {
							let fd = data.add(i).read_unaligned();
							#[cfg(not(any(target_os = "linux", target_os = "android")))]
							libc::fcntl(fd, libc::F_SETFD, libc::FD_CLOEXEC);
							got.push(OwnedFd::from_raw_fd(fd));
						}
					}
					cmsg = libc::CMSG_NXTHDR(&raw const msg, cmsg);
				}
			}
			if msg.msg_flags & libc::MSG_CTRUNC != 0 {
				// Not all of the message's descriptors came (the kernel
				// closed the rest): the frame they go with fails, and none
				// of them is kept for another frame.
				drop(got);
				self.fds.push_back(None);
			} else if !got.is_empty() {
				self.fds.push_back(Some(got));
			}
			self.bytes.extend_from_slice(&buf[..n]);
			return Ok(n > 0);
		}
	}

	/// The next whole frame received, if one is.
	pub(super) fn next<T: DeserializeOwned>(&mut self) -> io::Result<Option<T>> {
		let Some(head) = self.bytes.get(..4) else {
			return Ok(None);
		};
		let len = u32::from_le_bytes([head[0], head[1], head[2], head[3]]) as usize;
		if len > MAX_FRAME {
			return Err(io::Error::new(io::ErrorKind::InvalidData, "frame too long"));
		}
		if self.bytes.len() < 4 + len {
			return Ok(None);
		}
		let msg = postcard::from_bytes(&self.bytes[4..4 + len]).map_err(io::Error::other);
		self.bytes.drain(..4 + len);
		msg.map(Some)
	}

	/// The `n` descriptors a frame carries, from the next messages that
	/// carried some: a frame's come with its first bytes, in parts of at
	/// most [`MAX_FDS`], one message each ([`send_all`]). Each part is taken,
	/// whole or not, so that none is left as a later frame's; a part cut
	/// short, or another count, fails the frame, its descriptors closed.
	pub(super) fn take_fds(&mut self, n: u32) -> io::Result<Vec<OwnedFd>> {
		let n = n as usize;
		let mut fds = Vec::with_capacity(n);
		let mut whole = true;
		for _ in 0..n.div_ceil(MAX_FDS) {
			match self.fds.pop_front() {
				Some(Some(part)) => fds.extend(part),
				Some(None) | None => whole = false,
			}
		}
		if !whole {
			return Err(io::Error::new(
				io::ErrorKind::InvalidData,
				"the descriptors did not all arrive",
			));
		}
		if fds.len() != n {
			return Err(io::Error::new(io::ErrorKind::InvalidData, "descriptors missing"));
		}
		Ok(fds)
	}
}

/// A connected pair of stream sockets, both close-on-exec.
pub(super) fn socket_pair() -> io::Result<(OwnedFd, OwnedFd)> {
	let mut fds = [0 as RawFd; 2];
	#[cfg(any(target_os = "linux", target_os = "android"))]
	let kind = libc::SOCK_STREAM | libc::SOCK_CLOEXEC;
	#[cfg(not(any(target_os = "linux", target_os = "android")))]
	let kind = libc::SOCK_STREAM;
	// SAFETY: `fds` has room for both ends.
	if unsafe { libc::socketpair(libc::AF_UNIX, kind, 0, fds.as_mut_ptr()) } != 0 {
		return Err(io::Error::last_os_error());
	}
	// SAFETY: socketpair returned two new descriptors we now own.
	let pair = unsafe { (OwnedFd::from_raw_fd(fds[0]), OwnedFd::from_raw_fd(fds[1])) };
	#[cfg(not(any(target_os = "linux", target_os = "android")))]
	for fd in [&pair.0, &pair.1] {
		// SAFETY: plain fcntl/setsockopt on descriptors we own.
		unsafe {
			libc::fcntl(fd.as_raw_fd(), libc::F_SETFD, libc::FD_CLOEXEC);
			#[cfg(target_vendor = "apple")]
			{
				let on: libc::c_int = 1;
				libc::setsockopt(
					fd.as_raw_fd(),
					libc::SOL_SOCKET,
					libc::SO_NOSIGPIPE,
					(&raw const on).cast(),
					size_of::<libc::c_int>() as libc::socklen_t,
				);
			}
		}
	}
	Ok(pair)
}

/// Start a helper, a new process of this binary with this process's
/// command line, on socket `sock`; it keeps the signals `ignored` (bits
/// n - 1) ignored and takes command name `comm`. Its standard streams are
/// the null device: its programs get theirs with each launch.
pub(super) fn start_helper(sock: RawFd, ignored: u64, comm: u128) -> io::Result<u32> {
	let exe = exe()?;
	let argv: Vec<CString> = std::env::args_os()
		.map(relaunch::c_string)
		.collect::<io::Result<_>>()?;
	let first = sock.max(9) + 1;
	let envp = relaunch::environment_with(
		ENV,
		OsString::from(format!("{ENV}=fd={first},ignored={ignored},comm={comm:x}")),
	)?;
	let pid = relaunch::spawn(&exe, &argv, &envp, &[sock], first, true, [false; 3])?;
	Ok(pid as u32)
}

/// This binary: `/proc/self/exe` on Linux (a binary replaced on disk
/// meanwhile does not take over), else the path it was started as.
fn exe() -> io::Result<CString> {
	#[cfg(any(target_os = "linux", target_os = "android"))]
	let path = std::path::PathBuf::from("/proc/self/exe");
	#[cfg(not(any(target_os = "linux", target_os = "android")))]
	let path = std::env::current_exe()?;
	relaunch::c_string(path.into_os_string())
}

// ---------------------------------------------------------------- the helper

/// Serve as a helper when the environment says so ([`ENV`]), and exit
/// there. Call first in `main`: nothing of the shell may run before.
pub fn enter() {
	SERVES.store(true, Ordering::Relaxed);
	if let Some(text) = std::env::var_os(ENV) {
		let code = match parse(&text) {
			Some((fd, ignored, comm)) => serve(fd, ignored, comm),
			None => 2,
		};
		std::process::exit(code);
	}
}

/// `fd=N,ignored=BITS,comm=HEX`.
fn parse(text: &OsStr) -> Option<(RawFd, u64, u128)> {
	let text = text.to_str()?;
	let (mut fd, mut ignored, mut comm) = (None, 0, 0);
	for part in text.split(',') {
		let (key, value) = part.split_once('=')?;
		match key {
			"fd" => fd = Some(value.parse().ok()?),
			"ignored" => ignored = value.parse().ok()?,
			"comm" => comm = u128::from_str_radix(value, 16).ok()?,
			_ => return None,
		}
	}
	Some((fd?, ignored, comm))
}

/// The write end of the helper's signal pipe: each caught signal writes its
/// number there.
static SIGNAL_PIPE: AtomicI32 = AtomicI32::new(-1);

extern "C" fn on_signal(sig: libc::c_int) {
	let fd = SIGNAL_PIPE.load(Ordering::Relaxed);
	if fd >= 0 {
		let byte = sig as u8;
		// SAFETY: write(2) is async-signal-safe; one byte from the stack.
		unsafe { libc::write(fd, (&raw const byte).cast(), 1) };
	}
}

/// The signals an instruction raises. A helper relays one that another
/// process sent ([`on_fault`]); a real fault ends it as it would end the
/// fork it stands for (its parent reports that end, and the engine ends the
/// vproc so).
const fn fault(sig: libc::c_int) -> bool {
	matches!(
		sig,
		libc::SIGSEGV | libc::SIGBUS | libc::SIGFPE | libc::SIGILL | libc::SIGTRAP | libc::SIGSYS
	)
}

extern "C" fn on_fault(sig: libc::c_int, info: *mut libc::siginfo_t, _: *mut libc::c_void) {
	// SAFETY: the kernel passes a valid `siginfo_t` to an `SA_SIGINFO` handler.
	let code = unsafe { (*info).si_code };
	// Sent (Linux `SI_USER` 0 and below; Apple's and the BSDs' from 0x10001
	// on); the kernel's own codes are small and positive.
	if code <= 0 || code >= 0x1_0000 {
		on_signal(sig);
	} else {
		// SAFETY: async-signal-safe; the faulting instruction runs again on
		// return and ends the process by the default action.
		unsafe { libc::signal(sig, libc::SIG_DFL) };
	}
}

/// Wakes the helper's loop: a byte down its wake pipe.
struct WakePipe(RawFd);

impl Wake for WakePipe {
	fn wake(self: Arc<Self>) {
		self.wake_by_ref();
	}

	fn wake_by_ref(self: &Arc<Self>) {
		let byte = 0u8;
		// SAFETY: a one-byte write to a pipe this process keeps open.
		unsafe { libc::write(self.0, (&raw const byte).cast(), 1) };
	}
}

/// A non-blocking pipe, both ends close-on-exec.
fn wake_pipe() -> io::Result<(OwnedFd, OwnedFd)> {
	let (r, w) = relaunch::pipe()?;
	for fd in [&r, &w] {
		// SAFETY: fcntl on a descriptor we own.
		unsafe {
			let flags = libc::fcntl(fd.as_raw_fd(), libc::F_GETFL);
			libc::fcntl(fd.as_raw_fd(), libc::F_SETFL, flags | libc::O_NONBLOCK);
		}
	}
	Ok((r, w))
}

/// Read and drop what is in non-blocking pipe `fd`; the bytes.
fn drain(fd: RawFd) -> Vec<u8> {
	let mut out = Vec::new();
	let mut buf = [0u8; 256];
	loop {
		// SAFETY: reading into a local buffer of the size passed.
		let n = unsafe { libc::read(fd, buf.as_mut_ptr().cast(), buf.len()) };
		match usize::try_from(n) {
			Ok(0) | Err(_) => return out,
			Ok(n) => out.extend_from_slice(&buf[..n]),
		}
	}
}

/// What a helper runs for the engine, by token.
enum Work {
	/// A program being started (its program was busy: tried again).
	Starting(Pin<Box<dyn Future<Output = io::Result<Box<dyn ExtProc>>>>>),
	/// A program.
	Program(Box<dyn ExtProc>),
	/// A helper it started, by pid.
	Helper(libc::pid_t),
	/// Ended and reaped; kept until the engine let go and took each event.
	Done,
}

/// One token's work and its events not yet acknowledged.
struct Entry {
	work:     Work,
	seq:      u64,
	unacked:  VecDeque<Up>,
	dropped:  bool,
	/// A program that outlives its job's shell ([`Lineage::detached`]).
	detached: bool,
}

impl Entry {
	fn new(work: Work) -> Self {
		Self { work, seq: 0, unacked: VecDeque::new(), dropped: false, detached: false }
	}
}

/// The helper's state.
struct Served {
	sock:    OwnedFd,
	inbox:   Inbox,
	spawner: NativeSpawner,
	timers:  super::timer::Timers,
	entries: HashMap<u64, Entry>,
	waker:   Waker,
}

impl Served {
	fn up(&self, msg: &Up) {
		let _ = send(self.sock.as_fd(), msg, &[]);
	}

	/// Record and send the next event of `token`.
	fn event(&mut self, token: u64, event: ProcEvent, usage: Option<ProcUsage>) {
		let Some(entry) = self.entries.get_mut(&token) else {
			return;
		};
		entry.seq += 1;
		let msg = Up::Event { token, seq: entry.seq, event, usage };
		let _ = send(self.sock.as_fd(), &msg, &[]);
		entry.unacked.push_back(msg);
	}

	/// Poll every program for its changes, and the starts in flight.
	fn poll(&mut self) {
		let waker = self.waker.clone();
		let mut cx = Context::from_waker(&waker);
		let tokens: Vec<u64> = self.entries.keys().copied().collect();
		for token in tokens {
			let Some(entry) = self.entries.get_mut(&token) else {
				continue;
			};
			let mut work = std::mem::replace(&mut entry.work, Work::Done);
			let mut started = None;
			let mut events = Vec::new();
			match &mut work {
				Work::Starting(fut) => {
					if let Poll::Ready(done) = fut.as_mut().poll(&mut cx) {
						started = Some(done);
					}
				},
				Work::Program(proc) => loop {
					match proc.poll_event(&mut cx) {
						Poll::Ready(ProcEvent::Exited(status)) => {
							events.push((ProcEvent::Exited(status), proc.usage()));
							break;
						},
						Poll::Ready(event) => events.push((event, None)),
						Poll::Pending => break,
					}
				},
				Work::Helper(_) | Work::Done => {},
			}
			if events
				.iter()
				.any(|(e, _)| matches!(e, ProcEvent::Exited(_)))
			{
				// Ended: its drop reaps it.
				work = Work::Done;
			}
			if let Some(entry) = self.entries.get_mut(&token) {
				entry.work = work;
			}
			if let Some(done) = started {
				self.started(token, done);
			}
			for (event, usage) in events {
				self.event(token, event, usage);
			}
			self.forget_if_done(token);
		}
	}

	/// Reap the helpers this one started that changed.
	fn reap_helpers(&mut self) {
		let helpers: Vec<(u64, libc::pid_t)> = self
			.entries
			.iter()
			.filter_map(|(&t, e)| match e.work {
				Work::Helper(pid) => Some((t, pid)),
				_ => None,
			})
			.collect();
		for (token, pid) in helpers {
			loop {
				let mut status = 0;
				// SAFETY: waits for our own child, writing its status.
				let got = unsafe {
					libc::waitpid(
						pid,
						&raw mut status,
						libc::WNOHANG | libc::WUNTRACED | libc::WCONTINUED,
					)
				};
				if got != pid {
					break;
				}
				let event = wait_event(status);
				let ended = matches!(event, ProcEvent::Exited(_));
				if ended && let Some(entry) = self.entries.get_mut(&token) {
					entry.work = Work::Done;
				}
				self.event(token, event, None);
				if ended {
					break;
				}
			}
			self.forget_if_done(token);
		}
	}

	fn forget_if_done(&mut self, token: u64) {
		if self
			.entries
			.get(&token)
			.is_some_and(|e| matches!(e.work, Work::Done) && e.dropped && e.unacked.is_empty())
		{
			self.entries.remove(&token);
		}
	}

	/// A start finished.
	fn started(&mut self, token: u64, started: io::Result<Box<dyn ExtProc>>) {
		match started {
			Ok(proc) => {
				let msg = Up::Started { token, pid: proc.pid(), pgid: proc.pgid() };
				if let Some(entry) = self.entries.get_mut(&token) {
					entry.work = Work::Program(proc);
				}
				self.up(&msg);
			},
			Err(err) => {
				self.entries.remove(&token);
				self.up(&Up::Failed {
					token,
					errno: err.raw_os_error().unwrap_or(0),
					text: err.to_string(),
				});
			},
		}
	}

	/// Do what the engine asks; `false` to exit.
	fn handle(&mut self, msg: Down) -> bool {
		match msg {
			Down::Spawn { token, launch, fds } => {
				// A launch whose descriptors did not all come fails: started
				// with other streams in their place, its output would be lost.
				let fds = match self.inbox.take_fds(fds) {
					Ok(fds) => fds,
					Err(err) => {
						self.started(token, Err(err));
						return true;
					},
				};
				let mut entry = Entry::new(Work::Done);
				entry.detached = launch.detached;
				self.entries.insert(token, entry);
				let started = spawn_here(&self.spawner, &launch, &fds);
				drop(fds);
				match started {
					crate::sys::Started::Done(done) => self.started(token, done),
					busy @ crate::sys::Started::Busy(_) => {
						let timers = self.timers.clone();
						let fut = busy.settle(move |wait| timers.arm(Instant::now() + wait));
						if let Some(entry) = self.entries.get_mut(&token) {
							entry.work = Work::Starting(Box::pin(fut));
						}
					},
				}
			},
			Down::Exec { launch, fds } => {
				// Without all its descriptors it is refused, before anything
				// changed: the engine starts it as a child, sending them again.
				let fds = match self.inbox.take_fds(fds) {
					Ok(fds) => fds,
					Err(_) => {
						self.up(&Up::Refused { errno: libc::EBADF });
						return true;
					},
				};
				// A program or helper it waits for would lose its parent's
				// waits: it starts as a child then.
				let busy = self.entries.values().any(|e| !matches!(e.work, Work::Done));
				let errno = if busy {
					libc::EBUSY
				} else {
					become_program(&launch, fds)
				};
				self.up(&Up::Refused { errno });
			},
			Down::Helper { token, ignored, comm } => {
				let fd = self.inbox.take_fds(1).ok().and_then(|mut v| v.pop());
				let started = fd.map_or_else(
					|| Err(io::Error::new(io::ErrorKind::InvalidData, "no socket")),
					|fd| start_helper(fd.as_raw_fd(), ignored, comm),
				);
				match started {
					Ok(pid) => {
						self
							.entries
							.insert(token, Entry::new(Work::Helper(pid as libc::pid_t)));
						self.up(&Up::Started { token, pid, pgid: None });
					},
					Err(err) => self.up(&Up::Failed {
						token,
						errno: err.raw_os_error().unwrap_or(0),
						text: err.to_string(),
					}),
				}
			},
			Down::Signal { token, sig } => self.signal(token, sig),
			Down::Stop { token } => self.signal(token, libc::SIGSTOP),
			Down::Cont { token } => self.signal(token, libc::SIGCONT),
			Down::Release { token } => {
				if let Some(Entry { work: Work::Program(p), .. }) = self.entries.get_mut(&token) {
					p.release();
				}
			},
			Down::Custody { token } => {
				if let Some(Entry { work: Work::Program(p), .. }) = self.entries.get_mut(&token) {
					p.take_custody();
				}
			},
			Down::Drop { token } => {
				if let Some(entry) = self.entries.get_mut(&token) {
					entry.dropped = true;
					if let Work::Program(_) | Work::Starting(_) = entry.work {
						// Its drop ends it (TERM, then KILL) unless released.
						entry.work = Work::Done;
					}
				}
				self.forget_if_done(token);
			},
			Down::Ack { token, seq } => {
				if let Some(entry) = self.entries.get_mut(&token) {
					entry
						.unacked
						.retain(|m| !matches!(m, Up::Event { seq: s, .. } if *s <= seq));
				}
				self.forget_if_done(token);
			},
			Down::Hello { acked } => {
				for (token, seq) in acked {
					if let Some(entry) = self.entries.get_mut(&token) {
						entry
							.unacked
							.retain(|m| !matches!(m, Up::Event { seq: s, .. } if *s <= seq));
					}
				}
				let again: Vec<Up> = self
					.entries
					.values()
					.flat_map(|e| e.unacked.iter().cloned())
					.collect();
				for msg in &again {
					self.up(msg);
				}
			},
			Down::Bye => {
				// What the vproc let go of while it ran gets its KILL step
				// first; what it did not runs on, as a fork's child does.
				crate::sys::settle_escalations(Instant::now() + SETTLE);
				return false;
			},
		}
		true
	}

	fn signal(&mut self, token: u64, sig: i32) {
		match self.entries.get_mut(&token).map(|e| &mut e.work) {
			Some(Work::Program(p)) => {
				let _ = match Signal::from_number(sig as u8, Platform::current()) {
					Some(Signal::Stop) => p.stop(),
					Some(Signal::Cont) => p.cont(),
					Some(s) => p.signal(s),
					None => Ok(()),
				};
			},
			Some(Work::Helper(pid)) => {
				// SAFETY: a signal to our own unreaped child.
				unsafe { libc::kill(*pid, sig) };
			},
			_ => {},
		}
	}

	/// The engine is gone without telling (killed): end every program but
	/// the detached ones, which run on, and exit once each had its KILL
	/// step. What took the helper's place ([`Down::Exec`]) runs on, as a
	/// program the shell itself started does.
	fn abandon(&mut self) {
		for entry in self.entries.values_mut() {
			if let Work::Program(p) = &mut entry.work {
				if entry.detached {
					p.release();
				} else {
					p.take_custody();
				}
			}
		}
		self.entries.clear();
		crate::sys::settle_escalations(Instant::now() + SETTLE);
	}
}

/// The event a `waitpid` status is.
fn wait_event(status: libc::c_int) -> ProcEvent {
	if libc::WIFSTOPPED(status) {
		let sig = Signal::from_number(libc::WSTOPSIG(status) as u8, Platform::current())
			.unwrap_or(Signal::Stop);
		ProcEvent::Stopped(sig)
	} else if libc::WIFCONTINUED(status) {
		ProcEvent::Continued
	} else if libc::WIFSIGNALED(status) {
		let n = libc::WTERMSIG(status);
		ProcEvent::Exited(match Signal::from_number(n as u8, Platform::current()) {
			Some(sig) => ExitStatus::Signaled(sig),
			None => ExitStatus::SignaledRaw(n),
		})
	} else {
		ProcEvent::Exited(ExitStatus::Exited(libc::WEXITSTATUS(status)))
	}
}

/// Start `launch` with the descriptors `fds` on this helper's spawner.
fn spawn_here(spawner: &NativeSpawner, launch: &Launch, fds: &[OwnedFd]) -> crate::sys::Started {
	// A slot past the descriptors that came fails the launch, rather than
	// start it with the null device in that slot's place.
	let missing = launch
		.stdio
		.iter()
		.chain(launch.extra.iter().map(|(_, s)| s))
		.any(|s| matches!(s, Slot::Fd(n) if *n as usize >= fds.len()));
	if missing {
		return crate::sys::Started::Done(Err(io::Error::new(
			io::ErrorKind::InvalidData,
			"descriptors missing",
		)));
	}
	let handle = |slot: Slot| match slot {
		Slot::Fd(n) => fds
			.get(n as usize)
			.map_or(StdioSpec::Null, |fd| StdioSpec::Inherit(OsHandle(fd.as_raw_fd() as u64))),
		Slot::Null => StdioSpec::Null,
		Slot::Closed => StdioSpec::Closed,
	};
	let os = |n: Option<u32>| {
		n.and_then(|n| fds.get(n as usize))
			.map(|fd| OsHandle(fd.as_raw_fd() as u64))
	};
	let env = EnvView::new(launch.env.clone());
	let spec = SpawnSpec {
		path:        BStr::new(&launch.path),
		argv:        &launch.argv,
		env:         &env,
		cwd:         BStr::new(&launch.cwd),
		stdio:       launch.stdio.map(handle),
		extra_fds:   launch
			.extra
			.iter()
			.map(|&(fd, s)| (fd, handle(s)))
			.collect(),
		pgroup:      match launch.group {
			Group::New(job) => PgroupSpec::New(job),
			Group::Join(pgid) => PgroupSpec::Join(pgid),
			Group::Job { join, terminal } => PgroupSpec::Job { join, terminal: os(terminal) },
		},
		tag:         launch.tag,
		vpid:        launch.vpid,
		umask:       launch.umask,
		sigmask_ign: launch.ign,
		rlimits:     &launch.rlimits,
		lineage:     Lineage { label: launch.label, detached: launch.detached, unit: None },
		redirs:      launch.redirs.clone(),
		ctty:        os(launch.ctty),
		on_busy:     match &launch.busy {
			Busy::Retry => OnBusy::Retry,
			Busy::Fail => OnBusy::Fail,
			Busy::Child { report, status, exec_diag } => OnBusy::Child {
				report:    report.clone(),
				status:    *status,
				exec_diag: exec_diag.clone(),
			},
		},
		fork:        None,
	};
	spawner.start(spec)
}

/// Serve the engine on socket `fd` until it says `Bye` or goes; the exit
/// status.
fn serve(fd: RawFd, ignored: u64, comm: u128) -> i32 {
	super::handoff::set_comm(comm);
	// SAFETY: the engine passed this descriptor for us to own.
	let sock = unsafe { OwnedFd::from_raw_fd(fd) };
	// SAFETY: fcntl on the descriptor we own.
	unsafe { libc::fcntl(fd, libc::F_SETFD, libc::FD_CLOEXEC) };
	let Ok((sig_r, sig_w)) = wake_pipe() else {
		return 2;
	};
	let Ok((wake_r, wake_w)) = wake_pipe() else {
		return 2;
	};
	SIGNAL_PIPE.store(sig_w.as_raw_fd(), Ordering::Relaxed);
	for sig in 1..=31 {
		if sig == libc::SIGKILL || sig == libc::SIGSTOP {
			continue;
		}
		// What the shell's process ignored on entry stays ignored, as in the
		// fork it stands for.
		let (action, flags) = if ignored & (1 << (sig - 1)) != 0 {
			(libc::SIG_IGN, 0)
		} else if fault(sig) {
			(
				on_fault as extern "C" fn(libc::c_int, *mut libc::siginfo_t, *mut libc::c_void)
					as libc::sighandler_t,
				libc::SA_SIGINFO,
			)
		} else {
			(on_signal as extern "C" fn(libc::c_int) as libc::sighandler_t, 0)
		};
		// SAFETY: sigaction with a zeroed, then filled, action.
		unsafe {
			let mut act: libc::sigaction = std::mem::zeroed();
			act.sa_sigaction = action;
			act.sa_flags = libc::SA_RESTART | flags;
			libc::sigfillset(&raw mut act.sa_mask);
			libc::sigaction(sig, &raw const act, std::ptr::null_mut());
		}
	}
	// The spawn started it with every signal blocked.
	let _ = relaunch::set_signal_mask(0);
	let waker = Waker::from(Arc::new(WakePipe(wake_w.as_raw_fd())));
	let mut served = Served {
		sock,
		inbox: Inbox::default(),
		spawner: NativeSpawner::new(SpawnConfig {
			sessions: Sessions::Inherit,
			..SpawnConfig::default()
		}),
		timers: super::timer::Timers::default(),
		entries: HashMap::new(),
		waker,
	};
	loop {
		let mut fds = [
			libc::pollfd { fd: served.sock.as_raw_fd(), events: libc::POLLIN, revents: 0 },
			libc::pollfd { fd: sig_r.as_raw_fd(), events: libc::POLLIN, revents: 0 },
			libc::pollfd { fd: wake_r.as_raw_fd(), events: libc::POLLIN, revents: 0 },
		];
		// SAFETY: three valid pollfds.
		let n = unsafe { libc::poll(fds.as_mut_ptr(), 3, -1) };
		if n < 0 {
			if io::Error::last_os_error().kind() == io::ErrorKind::Interrupted {
				continue;
			}
			served.abandon();
			return 2;
		}
		if fds[1].revents != 0 {
			for sig in drain(sig_r.as_raw_fd()) {
				if i32::from(sig) == libc::SIGCHLD {
					served.reap_helpers();
				} else {
					served.up(&Up::Signal { sig: i32::from(sig) });
				}
			}
		}
		if fds[2].revents != 0 {
			drain(wake_r.as_raw_fd());
			served.poll();
		}
		if fds[0].revents != 0 {
			match served.inbox.fill(served.sock.as_raw_fd()) {
				Ok(true) => {},
				Ok(false) | Err(_) => {
					served.abandon();
					return 0;
				},
			}
			loop {
				match served.inbox.next::<Down>() {
					Ok(Some(msg)) => {
						if !served.handle(msg) {
							return 0;
						}
					},
					Ok(None) => break,
					Err(_) => {
						served.abandon();
						return 2;
					},
				}
			}
			served.poll();
		}
	}
}

/// Replace this process with `launch`, its descriptors from `fds`; the
/// errno of a refusal, before anything changed: a file that may be a
/// script the engine runs itself (no `#!`), a program the helper may not
/// run, a launch that needs what a spawn alone does (its own terminal
/// session). Past the checks, a failed exec reports as a forked child's
/// does and exits 126 or 127.
fn become_program(launch: &Launch, fds: Vec<OwnedFd>) -> i32 {
	let Ok(path) = CString::new(launch.path.to_vec()) else {
		return libc::EINVAL;
	};
	if launch.ctty.is_some() || launch.redirs.is_some() || !matches!(launch.busy, Busy::Retry) {
		return libc::EPERM;
	}
	// SAFETY: access(2) on a valid C string.
	if unsafe { libc::access(path.as_ptr(), libc::X_OK) } != 0 {
		return io::Error::last_os_error()
			.raw_os_error()
			.unwrap_or(libc::EACCES);
	}
	let Ok(meta) = std::fs::metadata(OsStr::from_bytes(&launch.path)) else {
		return libc::ENOENT;
	};
	if !meta.is_file() || may_be_script(&launch.path) {
		return libc::ENOEXEC;
	}
	let Ok(argv) = launch
		.argv
		.iter()
		.map(|a| CString::new(a.to_vec()))
		.collect::<Result<Vec<_>, _>>()
	else {
		return libc::EINVAL;
	};
	let Ok(envp) = launch
		.env
		.iter()
		.map(|(k, v)| {
			let mut pair = k.to_vec();
			pair.push(b'=');
			pair.extend_from_slice(v);
			CString::new(pair)
		})
		.collect::<Result<Vec<_>, _>>()
	else {
		return libc::EINVAL;
	};
	let Ok(cwd) = CString::new(launch.cwd.to_vec()) else {
		return libc::EINVAL;
	};
	// Each descriptor copied clear of the slots first. Without a free
	// descriptor for that (a low limit) this is still a refusal, nothing
	// changed: the engine starts the program as a child.
	let lifted = match lift(launch, &fds) {
		Ok(lifted) => lifted,
		Err(err) => return err.raw_os_error().unwrap_or(libc::EMFILE),
	};
	// From here on the process is the program's: no refusal comes back. A
	// descriptor it cannot install fails it as a failed exec does, rather
	// than run it with the helper's own streams.
	if let Err(err) = install(launch, &fds, &lifted, &cwd) {
		exec_failed(launch, &err);
	}
	let argv_p: Vec<*const libc::c_char> = argv
		.iter()
		.map(|a| a.as_ptr())
		.chain([std::ptr::null()])
		.collect();
	let envp_p: Vec<*const libc::c_char> = envp
		.iter()
		.map(|a| a.as_ptr())
		.chain([std::ptr::null()])
		.collect();
	// SAFETY: NUL-terminated arrays of valid C strings.
	unsafe { libc::execve(path.as_ptr(), argv_p.as_ptr(), envp_p.as_ptr()) };
	exec_failed(launch, &io::Error::last_os_error())
}

/// Report that `launch` did not run, `err`, on fd 2 as a forked child's
/// failed exec does, and exit 127 (not found) or 126.
fn exec_failed(launch: &Launch, err: &io::Error) -> ! {
	let name = launch.argv.first().cloned().unwrap_or_default();
	let mut line = name.to_vec();
	line.extend_from_slice(b": ");
	line.extend_from_slice(crate::bash::diag::strerror(err).as_bytes());
	line.push(b'\n');
	// SAFETY: a write to fd 2 and an immediate exit.
	unsafe {
		libc::write(2, line.as_ptr().cast(), line.len());
		libc::_exit(if err.kind() == io::ErrorKind::NotFound {
			127
		} else {
			126
		});
	}
}

/// A file with no `#!` and no NUL in its first line: its exec may fail with
/// `ENOEXEC`, which the engine runs as a script.
fn may_be_script(path: &[u8]) -> bool {
	use std::io::Read;
	let Ok(mut file) = std::fs::File::open(OsStr::from_bytes(path)) else {
		return false;
	};
	let mut head = [0u8; 80];
	let Ok(n) = file.read(&mut head) else {
		return false;
	};
	let head = &head[..n];
	!head.starts_with(b"#!")
		&& !head
			.split(|&c| c == b'\n')
			.next()
			.unwrap_or_default()
			.contains(&0)
}

/// The descriptors `launch` installs, each with where it comes from.
fn targets(launch: &Launch) -> Vec<(i32, Slot)> {
	[(0, launch.stdio[0]), (1, launch.stdio[1]), (2, launch.stdio[2])]
		.into_iter()
		.chain(launch.extra.iter().copied())
		.collect()
}

/// A close-on-exec copy of each of `fds` in no descriptor `launch`
/// installs, so that no `dup2` replaces one still to be installed: above
/// them all (64 and up) where the descriptor limit allows, else the lowest
/// free one that is none of them (a low limit leaves no room above). On
/// failure the copies made are closed again: nothing changed.
fn lift(launch: &Launch, fds: &[OwnedFd]) -> io::Result<Vec<RawFd>> {
	let targets = targets(launch);
	let taken = |fd: RawFd| targets.iter().any(|&(t, _)| t == fd);
	let floor = targets.iter().map(|(t, _)| *t).max().unwrap_or(2).max(2) + 1;
	let mut lifted = Vec::with_capacity(fds.len());
	for fd in fds {
		// SAFETY: fcntl on a descriptor we own; the copy is ours.
		let mut copy = unsafe { libc::fcntl(fd.as_raw_fd(), libc::F_DUPFD_CLOEXEC, floor.max(64)) };
		let mut min = 0;
		while copy < 0 {
			// SAFETY: as above.
			let low = unsafe { libc::fcntl(fd.as_raw_fd(), libc::F_DUPFD_CLOEXEC, min) };
			if low < 0 {
				let err = io::Error::last_os_error();
				for made in lifted {
					// SAFETY: a copy made here, ours.
					unsafe { libc::close(made) };
				}
				return Err(err);
			}
			if taken(low) {
				// A descriptor to install: look past it.
				// SAFETY: the copy just made, ours.
				unsafe { libc::close(low) };
				min = low + 1;
			} else {
				copy = low;
			}
		}
		lifted.push(copy);
	}
	Ok(lifted)
}

/// Set up this process as `launch` asks, before its exec: descriptors
/// (from `lifted`, [`lift`]'s copies of `fds`), directory, mask, limits,
/// dispositions and group. Fails when a descriptor cannot be installed:
/// the program must not run with other streams in its slots.
fn install(launch: &Launch, fds: &[OwnedFd], lifted: &[RawFd], cwd: &CString) -> io::Result<()> {
	// SAFETY: plain descriptor, directory, mask, limit and signal calls on
	// this process, which nothing else runs in any more but its threads,
	// which the exec ends.
	unsafe {
		for &(target, slot) in &targets(launch) {
			match slot {
				Slot::Fd(n) => {
					let Some(&src) = lifted.get(n as usize) else {
						return Err(io::Error::new(io::ErrorKind::InvalidData, "descriptors missing"));
					};
					if libc::dup2(src, target) < 0 {
						return Err(io::Error::last_os_error());
					}
				},
				Slot::Null => {
					let null = libc::open(c"/dev/null".as_ptr(), libc::O_RDWR);
					if null < 0 {
						return Err(io::Error::last_os_error());
					}
					if null != target {
						let moved = libc::dup2(null, target);
						let err = io::Error::last_os_error();
						libc::close(null);
						if moved < 0 {
							return Err(err);
						}
					}
				},
				Slot::Closed => {
					libc::close(target);
				},
			}
		}
		for &src in lifted {
			libc::close(src);
		}
		libc::umask(launch.umask as libc::mode_t);
		libc::chdir(cwd.as_ptr());
		for &(res, soft, hard) in &launch.rlimits {
			if let Some(res) = crate::sys::rlimit::resource(res) {
				let lim = libc::rlimit {
					rlim_cur: crate::sys::rlimit::to_raw(soft),
					rlim_max: crate::sys::rlimit::to_raw(hard),
				};
				libc::setrlimit(res, &raw const lim);
			}
		}
		for sig in 1..=31 {
			if sig == libc::SIGKILL || sig == libc::SIGSTOP {
				continue;
			}
			let ign = Signal::from_number(sig as u8, Platform::current())
				.is_some_and(|s| launch.ign.contains(s));
			libc::signal(sig, if ign { libc::SIG_IGN } else { libc::SIG_DFL });
		}
		if let Group::Job { join, terminal } = launch.group {
			let pgid = join.map_or(0, |p| p as libc::pid_t);
			if libc::setpgid(0, pgid) != 0 && pgid != 0 {
				libc::setpgid(0, 0);
			}
			if let Some(tty) = terminal
				.and_then(|n| fds.get(n as usize))
				.map(AsRawFd::as_raw_fd)
			{
				let mut set: libc::sigset_t = std::mem::zeroed();
				libc::sigemptyset(&raw mut set);
				libc::sigaddset(&raw mut set, libc::SIGTTOU);
				libc::pthread_sigmask(libc::SIG_BLOCK, &raw const set, std::ptr::null_mut());
				libc::tcsetpgrp(tty, libc::getpgrp());
			}
		}
		let _ = relaunch::set_signal_mask(0);
	}
	Ok(())
}

// ---------------------------------------------------------------- the engine's
// side

/// Whether this binary's `main` serves helpers ([`enter`]).
static SERVES: std::sync::atomic::AtomicBool = std::sync::atomic::AtomicBool::new(false);

/// Whether this binary's `main` serves helpers ([`enter`]): only then does
/// a process host start them (a test binary would run its own suite).
pub(super) fn serves() -> bool {
	SERVES.load(Ordering::Relaxed)
}

/// A handoff images the shell ([`Helpers::freeze`]): the helpers' links
/// and waiters are still, and each program the engine holds gives its
/// checkpoint ([`ExtProc::checkpoint`]).
static HANDING: std::sync::atomic::AtomicBool = std::sync::atomic::AtomicBool::new(false);

/// Another process runs the work now ([`Helpers::handed`]): this one tells
/// the helpers nothing more (no `Bye`, no `Drop`) as its engine ends.
static HANDED: std::sync::atomic::AtomicBool = std::sync::atomic::AtomicBool::new(false);

/// This process restores work a handoff imaged and has not taken it over
/// yet (before `COMMIT`, [`staged`]): the old process may still go on with
/// it. So this one tells the helpers nothing, and a restored program it
/// drops (as it rejects the restore) runs on, the old process's still.
static STAGED: std::sync::atomic::AtomicBool = std::sync::atomic::AtomicBool::new(false);

/// Mark this process as restoring a handoff it has not taken over
/// ([`STAGED`]), or, with `false`, as having taken the work over.
pub(super) fn staged(on: bool) {
	STAGED.store(on, Ordering::SeqCst);
}

/// The readers and the adopted-process watcher a restore started before
/// `READY` wait ([`Helpers::resume`]): until this process takes the work
/// over, what the helpers report is the old process's to read.
static HELD: parking_lot::Mutex<bool> = parking_lot::Mutex::new(false);
/// Wakes the held readers and watcher as [`HELD`] changes.
static RELEASED: parking_lot::Condvar = parking_lot::Condvar::new();

/// Hold the readers and the watcher started from now on ([`HELD`]), or,
/// with `false`, let them go on.
fn hold(on: bool) {
	*HELD.lock() = on;
	RELEASED.notify_all();
}

/// Wait while [`HELD`].
fn await_release() {
	let mut held = HELD.lock();
	while *held {
		RELEASED.wait(&mut held);
	}
}

/// Changes of this process's own child helpers a waiter took and has not
/// given to the engine yet: a freeze waits for none ([`Helpers::freeze`]).
static ROUTING: std::sync::atomic::AtomicUsize = std::sync::atomic::AtomicUsize::new(0);

/// How long the engine waits for a helper to answer a start.
const ANSWER_WAIT: std::time::Duration = std::time::Duration::from_secs(30);

/// What the reports of one token go to.
enum Sink {
	/// A program: its lifecycle here, the last event seen and its usage.
	Program(Arc<Program>),
	/// A helper the helper started: the changes of that fork's process.
	Fork(Arc<Watch>),
}

/// This process's record of a program a helper runs.
struct Program {
	reporter: crate::sys::RemoteReporter,
	/// The last event received.
	seq:      std::sync::atomic::AtomicU64,
	/// Its resource usage, with its exit.
	usage:    parking_lot::Mutex<Option<ProcUsage>>,
	/// Its lifecycle, which the engine's handle gave at a handoff
	/// ([`Proxy`]'s checkpoint) for the registry's image.
	handed:   parking_lot::Mutex<Option<crate::sys::LifecycleImage>>,
}

impl Program {
	fn report(&self, seq: u64, event: ProcEvent, usage: Option<ProcUsage>) {
		if usage.is_some() {
			*self.usage.lock() = usage;
		}
		self.seq.fetch_max(seq, Ordering::SeqCst);
		self.reporter.report(event);
	}
}

/// The changes of a fork's own process: the vproc's while it is the
/// helper, the program's once the helper became one ([`Down::Exec`]).
struct Watch {
	vpid:    Vpid,
	/// Its pid, once its start was answered.
	pid:     std::sync::atomic::AtomicU32,
	state:   parking_lot::Mutex<WatchState>,
	ctl:     Ctl,
	/// This process reaped it (its waiter, under `state`'s lock): its pid
	/// may name another process now.
	reaped:  std::sync::atomic::AtomicBool,
	/// A handoff images the shell: its waiter takes no change ([`wait_fork`]).
	frozen:  std::sync::atomic::AtomicBool,
	/// Its waiter runs.
	waiting: std::sync::atomic::AtomicBool,
	/// The process another process of the shell started, when this one
	/// goes on with the work: it is no child of this one ([`adopted`]).
	adopted: Option<Adopted>,
	/// [`adopted`]: it read stopped, and no continue came since.
	stopped: std::sync::atomic::AtomicBool,
}

enum WatchState {
	/// The helper: its stops, continues and end are the vproc's.
	Fork,
	/// The helper is becoming, or became, this program.
	Program(Arc<Program>),
	/// The vproc ended and told its helper to exit.
	Gone,
}

impl Watch {
	/// The fork's process changed (`seq`th change, 0 when counted here).
	fn changed(&self, seq: u64, event: ProcEvent) {
		let state = self.state.lock();
		match &*state {
			WatchState::Program(program) => program.report(seq, event, None),
			WatchState::Gone => {},
			WatchState::Fork => {
				let ctl = self.ctl.lock().clone();
				drop(state);
				let Some(ctl) = ctl else {
					return;
				};
				let target = crate::bash::SigTarget::Alone(self.vpid);
				match event {
					ProcEvent::Stopped(_) => ctl.signal(target, Signal::Stop),
					ProcEvent::Continued => ctl.signal(target, Signal::Cont),
					ProcEvent::Exited(ExitStatus::Signaled(sig)) => ctl.signal(target, sig),
					ProcEvent::Exited(status) => {
						eprintln!(
							"obash: the process of a subshell ({}) ended on its own ({}); the subshell \
							 ends",
							self.pid.load(Ordering::SeqCst),
							match status {
								ExitStatus::Exited(code) => format!("status {code}"),
								ExitStatus::SignaledRaw(n) => format!("signal {n}"),
								ExitStatus::Signaled(sig) =>
									format!("signal {}", sig.number(Platform::current())),
							}
						);
						ctl.signal(target, Signal::Kill);
					},
				}
			},
		}
	}
}

/// The shell the helpers' reports go to, once bound.
type Ctl = Arc<parking_lot::Mutex<Option<crate::bash::ControlHandle>>>;

/// One socket to one helper, read by a thread of its own.
pub(super) struct Link {
	sock:  OwnedFd,
	/// The fork whose helper it reaches.
	owner: Vpid,
	/// The shell the signals it relays wake.
	ctl:   Ctl,
	/// A byte here stops the reader ([`Self::freeze`]): read end, write end.
	stop:  (OwnedFd, OwnedFd),
	/// Whole frames: one sender at a time.
	send:  parking_lot::Mutex<()>,
	inner: parking_lot::Mutex<LinkInner>,
	cv:    parking_lot::Condvar,
}

struct LinkInner {
	sinks:   HashMap<u64, Sink>,
	/// Answers to starts, by token, with the waker of the start waiting.
	answers: HashMap<u64, Up>,
	wakers:  HashMap<u64, Waker>,
	/// Starts whose [`Starting`] was dropped before their answer: the helper
	/// was told ([`Down::Drop`]), and the answer is dropped as it comes.
	dropped: HashSet<u64>,
	refused: Option<i32>,
	open:    bool,
	/// Its reader runs.
	reading: bool,
	/// A handoff images the shell: the reader stops, leaving what it has
	/// not read in the socket.
	frozen:  bool,
	/// Bytes read past the last whole frame when the reader stopped.
	rest:    Vec<u8>,
}

impl Link {
	fn new(sock: OwnedFd, owner: Vpid, ctl: Ctl) -> io::Result<Arc<Self>> {
		Ok(Arc::new(Self {
			sock,
			owner,
			ctl,
			stop: wake_pipe()?,
			send: parking_lot::Mutex::new(()),
			inner: parking_lot::Mutex::new(LinkInner {
				sinks:   HashMap::new(),
				answers: HashMap::new(),
				wakers:  HashMap::new(),
				dropped: HashSet::new(),
				refused: None,
				open:    true,
				reading: false,
				frozen:  false,
				rest:    Vec::new(),
			}),
			cv: parking_lot::Condvar::new(),
		}))
	}

	fn down(&self, msg: &Down, fds: &[RawFd]) -> io::Result<()> {
		// Another process tells the helper from now on, or still does
		// until this one takes the work over.
		if HANDED.load(Ordering::SeqCst) || STAGED.load(Ordering::SeqCst) {
			return Ok(());
		}
		let _one = self.send.lock();
		send(self.sock.as_fd(), msg, fds)
	}

	/// Stop the reader where it is: what it read past the last whole frame
	/// stays in [`LinkInner::rest`], the rest in the socket.
	fn freeze(&self) {
		let mut inner = self.inner.lock();
		if !inner.reading {
			return;
		}
		inner.frozen = true;
		drop(inner);
		let byte = 0u8;
		// SAFETY: a one-byte write to the link's own stop pipe.
		unsafe { libc::write(self.stop.1.as_raw_fd(), (&raw const byte).cast(), 1) };
		let mut inner = self.inner.lock();
		while inner.reading {
			self.cv.wait(&mut inner);
		}
	}

	/// Start the reader again ([`Self::freeze`]), or first (`rest` the bytes
	/// another process's reader left), for the fork `vpid` it stands for.
	fn start_reading(self: &Arc<Self>, vpid: Vpid) -> io::Result<()> {
		drain(self.stop.0.as_raw_fd());
		let bytes = {
			let mut inner = self.inner.lock();
			inner.frozen = false;
			if !inner.open || inner.reading {
				return Ok(());
			}
			inner.reading = true;
			// A copy: the bytes stay with the link until a reader has them,
			// so a reader that fails to start loses none of them.
			inner.rest.clone()
		};
		let started = read_link(self, vpid, Inbox { bytes, fds: VecDeque::new() });
		let mut inner = self.inner.lock();
		if started.is_err() {
			inner.reading = false;
		} else {
			inner.rest.clear();
		}
		started
	}

	/// Read the helper's reports until its socket closes or a freeze stops
	/// it, the fork `vpid` it stands for taking the signals it relays;
	/// `inbox` holds what was read before.
	fn read(self: &Arc<Self>, vpid: Vpid, mut inbox: Inbox) {
		loop {
			loop {
				match inbox.next::<Up>() {
					Ok(Some(msg)) => self.take(vpid, msg),
					Ok(None) => break,
					Err(_) => return self.close(),
				}
			}
			let mut fds = [
				libc::pollfd { fd: self.sock.as_raw_fd(), events: libc::POLLIN, revents: 0 },
				libc::pollfd { fd: self.stop.0.as_raw_fd(), events: libc::POLLIN, revents: 0 },
			];
			// SAFETY: two valid pollfds.
			if unsafe { libc::poll(fds.as_mut_ptr(), 2, -1) } < 0 {
				if io::Error::last_os_error().kind() == io::ErrorKind::Interrupted {
					continue;
				}
				return self.close();
			}
			if fds[1].revents != 0 {
				drain(self.stop.0.as_raw_fd());
				let mut inner = self.inner.lock();
				if inner.frozen {
					inner.rest = std::mem::take(&mut inbox.bytes);
					inner.reading = false;
					drop(inner);
					self.cv.notify_all();
					return;
				}
				continue;
			}
			if !inbox.fill(self.sock.as_raw_fd()).unwrap_or(false) {
				return self.close();
			}
		}
	}

	fn close(&self) {
		let mut inner = self.inner.lock();
		inner.open = false;
		inner.reading = false;
		for waker in inner.wakers.drain().map(|(_, w)| w) {
			waker.wake();
		}
		// No answer comes any more.
		inner.dropped.clear();
		drop(inner);
		self.cv.notify_all();
	}

	fn take(&self, vpid: Vpid, msg: Up) {
		match msg {
			Up::Event { token, seq, event, usage } => {
				let inner = self.inner.lock();
				match inner.sinks.get(&token) {
					Some(Sink::Program(program)) => program.report(seq, event, usage),
					Some(Sink::Fork(watch)) => {
						let watch = Arc::clone(watch);
						drop(inner);
						watch.changed(seq, event);
						// The parent helper keeps it until the engine took it.
						let _ = self.down(&Down::Ack { token, seq }, &[]);
					},
					None => {},
				}
			},
			Up::Signal { sig } => {
				arrived(vpid, sig);
				// As a handler's mark does: the host forwards it at once.
				if let Some(ctl) = self.ctl.lock().as_ref() {
					ctl.0.request(crate::bash::ControlHandle::OS_SIGNAL, 0);
				}
			},
			Up::Refused { errno } => {
				self.inner.lock().refused = Some(errno);
				self.cv.notify_all();
			},
			Up::Started { token, .. } | Up::Failed { token, .. } => {
				let mut inner = self.inner.lock();
				if let Some(waker) = inner.wakers.remove(&token) {
					waker.wake();
				}
				if !inner.dropped.remove(&token) {
					inner.answers.insert(token, msg);
				}
				drop(inner);
				self.cv.notify_all();
			},
		}
	}

	/// Wait for the answer to start `token`.
	fn answer(&self, token: u64) -> Option<Up> {
		let deadline = Instant::now() + ANSWER_WAIT;
		let mut inner = self.inner.lock();
		loop {
			if let Some(up) = inner.answers.remove(&token) {
				return Some(up);
			}
			if !inner.open || self.cv.wait_until(&mut inner, deadline).timed_out() {
				return inner.answers.remove(&token);
			}
		}
	}
}

/// Start the thread that reads `link` for the fork `vpid`, from `inbox`
/// on ([`Link::read`]).
fn read_link(link: &Arc<Link>, vpid: Vpid, inbox: Inbox) -> io::Result<()> {
	let link = Arc::clone(link);
	crate::sys::thread::spawn_helper(
		std::thread::Builder::new()
			.name("obash-helper".into())
			.stack_size(64 * 1024),
		// Held while a restore has not taken the work over ([`HELD`]).
		move || {
			await_release();
			link.read(vpid, inbox);
		},
	)
	.map(drop)
}

/// Signals helpers relayed, not yet given to their vprocs, and per signal
/// number how many group deliveries the shell made ([`group_delivered`]).
struct Arrivals {
	queue:   Vec<(Vpid, i32)>,
	groups:  [u64; 65],
	matched: std::collections::BTreeMap<(Vpid, i32), u64>,
}

static ARRIVALS: parking_lot::Mutex<Arrivals> = parking_lot::Mutex::new(Arrivals {
	queue:   Vec::new(),
	groups:  [0; 65],
	matched: std::collections::BTreeMap::new(),
});

/// OS signal `sig` reached the helper of fork `vpid`: the shell takes it
/// at its next dispatch ([`super::signals`]).
fn arrived(vpid: Vpid, sig: i32) {
	ARRIVALS.lock().queue.push((vpid, sig));
}

/// The signals helpers relayed since the last call. Before the shell's own
/// are read: once this returns, a `kill` of the process group that reached
/// a helper has reached this process too (its `kill` loop holds the
/// process table's lock, which `setpgid` takes for writing).
pub(super) fn take_arrivals() -> Vec<(Vpid, i32)> {
	let queue = std::mem::take(&mut ARRIVALS.lock().queue);
	if !queue.is_empty() {
		// SAFETY: setpgid of this process to its own group: no change, but
		// it waits for every reader of the process table.
		unsafe { libc::setpgid(0, libc::getpgrp()) };
	}
	queue
}

/// The shell gave OS signal `sig` to its process group's vprocs: the
/// helper of each of them had its own instance, which is this one.
pub(super) fn group_delivered(sig: i32) {
	if let Some(n) = ARRIVALS.lock().groups.get_mut(sig as usize) {
		*n += 1;
	}
}

/// The helper of fork `vpid` starts, or its vproc ended: the group
/// deliveries made before it are none of its own.
fn arrivals_from_now(vpid: Vpid, started: bool) {
	let mut all = ARRIVALS.lock();
	all.matched.retain(|&(v, _), _| v != vpid);
	if started {
		let counts: Vec<(i32, u64)> = (0..all.groups.len())
			.filter(|&n| all.groups[n] > 0)
			.map(|n| (n as i32, all.groups[n]))
			.collect();
		for (sig, n) in counts {
			all.matched.insert((vpid, sig), n);
		}
	}
}

/// Give each relayed signal of `arrivals` to its vproc, but one a group
/// delivery already gave it ([`group_delivered`]).
pub(super) fn deliver_arrivals(ctl: &crate::bash::ControlHandle, arrivals: Vec<(Vpid, i32)>) {
	for (vpid, sig) in arrivals {
		let mut all = ARRIVALS.lock();
		let groups = all.groups.get(sig as usize).copied().unwrap_or(0);
		let matched = all.matched.entry((vpid, sig)).or_insert(0);
		// One instance of each group delivery is the helper's own.
		if groups > *matched {
			*matched += 1;
			continue;
		}
		drop(all);
		if let Some(signal) = Signal::from_number(sig as u8, Platform::current()) {
			ctl.signal(crate::bash::SigTarget::Alone(vpid), signal);
		}
	}
}

/// A fork with a process: its helper, and who reports that process.
struct Fork {
	pid:    u32,
	/// Its socket; `None` once it became a program.
	link:   Option<Arc<Link>>,
	/// Its parent helper's socket and its token there; `None`: this process
	/// is its parent, and a thread of its own waits for it.
	parent: Option<(Arc<Link>, u64)>,
	watch:  Arc<Watch>,
	/// The fork ended ([`Helpers::ended`]) while forks of its own still
	/// run: it stays in the registry for their reports, which come by its
	/// link, here and in the process a handoff goes to.
	ended:  bool,
}

/// The helpers of a process host's forks.
pub(super) struct Helpers {
	forks:    HashMap<Vpid, Fork>,
	next:     u64,
	ignored:  u64,
	comm:     u128,
	ctl:      Ctl,
	/// Restored programs by the id their image gave them, until the
	/// engine's handles took them ([`Self::restore_proxy`]).
	programs: HashMap<u64, Arc<Program>>,
	/// Changes of adopted helpers the image held, for [`Self::resume`].
	pending:  Vec<(Vpid, ProcEvent)>,
}

impl Helpers {
	/// Helpers that keep the signals `ignored` (bits n - 1) ignored.
	pub(super) fn new(ignored: u64) -> Self {
		Self {
			forks: HashMap::new(),
			next: 1,
			ignored,
			comm: super::handoff::own_comm(),
			ctl: Arc::new(parking_lot::Mutex::new(None)),
			programs: HashMap::new(),
			pending: Vec::new(),
		}
	}

	/// The shell the reports go to.
	pub(super) fn bind(&mut self, ctl: crate::bash::ControlHandle) {
		*self.ctl.lock() = Some(ctl);
	}

	fn token(&mut self) -> u64 {
		let t = self.next;
		self.next += 1;
		t
	}

	/// The OS pid of fork `chain[0]`, whose forked ancestors up to the
	/// root's child follow in `chain`: its helper, started now (and its
	/// ancestors' before it) if it has none.
	pub(super) fn process(&mut self, chain: &[Vpid]) -> io::Result<u32> {
		let Some((&vpid, rest)) = chain.split_first() else {
			return Err(io::ErrorKind::InvalidInput.into());
		};
		if let Some(fork) = self.forks.get(&vpid) {
			return Ok(fork.pid);
		}
		let parent = match rest.first() {
			Some(up) => {
				self.process(rest)?;
				Some(
					self.forks[up]
						.link
						.clone()
						.ok_or(io::ErrorKind::Unsupported)?,
				)
			},
			None => None,
		};
		let (ours, theirs) = socket_pair()?;
		let watch = Arc::new(Watch {
			vpid,
			pid: std::sync::atomic::AtomicU32::new(0),
			state: parking_lot::Mutex::new(WatchState::Fork),
			ctl: Arc::clone(&self.ctl),
			reaped: std::sync::atomic::AtomicBool::new(false),
			frozen: std::sync::atomic::AtomicBool::new(false),
			waiting: std::sync::atomic::AtomicBool::new(false),
			adopted: None,
			stopped: std::sync::atomic::AtomicBool::new(false),
		});
		let (pid, parent) = match parent {
			None => {
				let pid = start_helper(theirs.as_raw_fd(), self.ignored, self.comm)?;
				drop(theirs);
				watch.pid.store(pid, Ordering::SeqCst);
				watch.waiting.store(true, Ordering::SeqCst);
				wait_fork(Arc::clone(&watch))?;
				(pid, None)
			},
			Some(plink) => {
				let token = self.token();
				// Routed before the start is asked: its first change may
				// follow the answer at once.
				plink
					.inner
					.lock()
					.sinks
					.insert(token, Sink::Fork(Arc::clone(&watch)));
				let sent = plink
					.down(&Down::Helper { token, ignored: self.ignored, comm: self.comm }, &[
						theirs.as_raw_fd()
					]);
				drop(theirs);
				let answer = sent.map(|()| plink.answer(token));
				match answer {
					Ok(Some(Up::Started { pid, .. })) => {
						watch.pid.store(pid, Ordering::SeqCst);
						(pid, Some((plink, token)))
					},
					other => {
						plink.inner.lock().sinks.remove(&token);
						return Err(match other {
							Err(err) => err,
							Ok(Some(Up::Failed { errno, text, .. })) if errno == 0 => {
								io::Error::other(text)
							},
							Ok(Some(Up::Failed { errno, .. })) => io::Error::from_raw_os_error(errno),
							_ => io::Error::new(io::ErrorKind::TimedOut, "the helper did not answer"),
						});
					},
				}
			},
		};
		let link = Link::new(ours, vpid, Arc::clone(&self.ctl))?;
		link.start_reading(vpid)?;
		arrivals_from_now(vpid, true);
		self
			.forks
			.insert(vpid, Fork { pid, link: Some(link), parent, watch, ended: false });
		Ok(pid)
	}

	/// Fork `vpid` ended. It leaves the registry, and its helper exits, once
	/// no fork of its own is left there ([`Self::forget`]).
	pub(super) fn ended(&mut self, vpid: Vpid) {
		if HANDED.load(Ordering::SeqCst) {
			return;
		}
		let Some(fork) = self.forks.get_mut(&vpid) else {
			return;
		};
		if !std::mem::replace(&mut fork.ended, true) {
			arrivals_from_now(vpid, false);
			let mut state = fork.watch.state.lock();
			if matches!(*state, WatchState::Fork) {
				*state = WatchState::Gone;
			}
		}
		self.forget(vpid);
	}

	/// Remove ended fork `vpid` from the registry when no fork of its own
	/// is left there, and so each ended fork above it that this leaves
	/// without forks.
	fn forget(&mut self, mut vpid: Vpid) {
		loop {
			let has_forks = self.forks.values().any(|f| {
				f.parent
					.as_ref()
					.is_some_and(|(link, _)| link.owner == vpid)
			});
			if has_forks || !self.forks.get(&vpid).is_some_and(|f| f.ended) {
				return;
			}
			let Some(fork) = self.forks.remove(&vpid) else {
				return;
			};
			Self::leave(&fork);
			match fork.parent.as_ref().map(|(link, _)| link.owner) {
				Some(up) => vpid = up,
				None => return,
			}
		}
	}

	/// Ended fork `fork` leaves the registry: its helper exits, and its
	/// parent's forgets it. Not before: its helper is the parent of its
	/// forks' processes, and reports them ([`Self::forget`]).
	fn leave(fork: &Fork) {
		if let Some(link) = &fork.link {
			let _ = link.down(&Down::Bye, &[]);
		}
		if let Some((plink, token)) = &fork.parent
			&& matches!(*fork.watch.state.lock(), WatchState::Gone)
		{
			let _ = plink.down(&Down::Drop { token: *token }, &[]);
		}
	}

	/// Start `spec` by the process of fork `chain[0]` ([`crate::bash::ForkAt`]).
	/// A program that replaces a fork no one saw a pid of starts from the
	/// fork's parent, unless a pump of this process feeds it ([`pumped`]).
	pub(super) fn spawn<'a>(
		&mut self,
		spawner: &NativeSpawner,
		spec: SpawnSpec<'a>,
		chain: &[Vpid],
		exec: bool,
	) -> io::Result<HelperSpawn<'a>> {
		let vpid = chain[0];
		// A program a pump of this process feeds goes by the fork's process
		// even so: a helper's program can go on with its pipe in the process
		// the work goes to ([`Proxy::checkpoint`]); a child of this process
		// cannot, and the work would stay here.
		if exec && !self.forks.contains_key(&vpid) && !pumped(&spec) {
			// It replaces a fork no one saw a pid of: its parent starts it.
			return match chain.get(1..).filter(|rest| !rest.is_empty()) {
				Some(rest) => self.spawn(spawner, spec, rest, false),
				None => Ok(HelperSpawn::Here(spec)),
			};
		}
		self.process(chain)?;
		let token = self.token();
		let (launch, mut io) = launch_of(spawner, spec)?;
		let fds = io.fds();
		let program = Arc::new(Program {
			reporter: io.life.reporter(),
			seq:      std::sync::atomic::AtomicU64::new(0),
			usage:    parking_lot::Mutex::new(None),
			handed:   parking_lot::Mutex::new(None),
		});
		let fork = &self.forks[&vpid];
		let link = fork.link.clone().ok_or(io::ErrorKind::Unsupported)?;
		if exec {
			*fork.watch.state.lock() = WatchState::Program(Arc::clone(&program));
			let sent = link.down(&Down::Exec { launch: launch.clone(), fds: fds.len() as u32 }, &fds);
			let refused = sent
				.err()
				.map(|e| e.raw_os_error().unwrap_or(libc::EIO))
				.or_else(|| {
					let mut inner = link.inner.lock();
					loop {
						if let Some(errno) = inner.refused.take() {
							return Some(errno);
						}
						if !inner.open {
							return None;
						}
						link.cv.wait(&mut inner);
					}
				});
			match refused {
				None => {
					io.sent();
					let pid = fork.pid;
					let reports = fork.parent.clone();
					let watch = Arc::clone(&fork.watch);
					if let Some(fork) = self.forks.get_mut(&vpid) {
						fork.link = None;
					}
					return Ok(HelperSpawn::Done(Box::new(Proxy {
						pid,
						pgid: None,
						to: match reports {
							Some((plink, token)) => To::Helper(plink, token),
							None => To::Pid(watch),
						},
						program,
						life: io.life,
						acked: 0,
						released: launch.detached,
						ended: false,
					})));
				},
				Some(_) => {
					// Not become: a child of the helper, as any other.
					*self.forks[&vpid].watch.state.lock() = WatchState::Fork;
					// An adopted helper's stops are read again.
					wake_adopted();
				},
			}
		}
		link
			.inner
			.lock()
			.sinks
			.insert(token, Sink::Program(Arc::clone(&program)));
		let sent =
			link.down(&Down::Spawn { token, launch: launch.clone(), fds: fds.len() as u32 }, &fds);
		io.sent();
		if let Err(err) = sent {
			link.inner.lock().sinks.remove(&token);
			return Err(err);
		}
		Ok(HelperSpawn::Pending(Starting {
			link,
			token,
			program,
			life: Some(io.life),
			detached: launch.detached,
			answered: false,
		}))
	}
}

/// The registry of the helpers, as a handoff passes it to the process that
/// goes on with the work ([`Helpers::image`], [`Helpers::restore`]).
#[derive(Debug, Serialize, Deserialize)]
struct HelpersImage {
	next:     u64,
	forks:    Vec<ForkImage>,
	programs: Vec<ProgramImage>,
	/// Signals helpers relayed that the engine has not taken yet, and the
	/// group deliveries they are matched with ([`Arrivals`]).
	arrivals: Vec<(Vpid, i32)>,
	groups:   Vec<u64>,
	matched:  Vec<((Vpid, i32), u64)>,
}

/// One fork with a helper ([`Fork`]).
#[derive(Debug, Serialize, Deserialize)]
struct ForkImage {
	vpid:   Vpid,
	pid:    u32,
	link:   Option<LinkImage>,
	/// Its parent fork and its token there.
	parent: Option<(Vpid, u64)>,
	/// The old process's own child, still unreaped.
	own:    Option<OwnImage>,
	state:  WatchImage,
	reaped: bool,
	/// It ended while forks of its own still run ([`Fork::ended`]).
	ended:  bool,
}

/// A link's socket (by its index among the passed descriptors), the bytes
/// its reader read past the last whole frame, and where its reports go.
#[derive(Debug, Serialize, Deserialize)]
struct LinkImage {
	fd:    u32,
	rest:  Vec<u8>,
	open:  bool,
	sinks: Vec<(u64, SinkImage)>,
}

#[derive(Debug, Serialize, Deserialize)]
enum SinkImage {
	/// A program, by its id ([`ProgramImage::id`]).
	Program(u64),
	/// A child helper, by its fork.
	Fork(Vpid),
}

#[derive(Debug, Serialize, Deserialize)]
enum WatchImage {
	Fork,
	Program(u64),
	Gone,
}

/// A program the engine holds a handle to ([`Program`]).
#[derive(Debug, Serialize, Deserialize)]
struct ProgramImage {
	id:    u64,
	seq:   u64,
	usage: Option<ProcUsage>,
	/// The lifecycle its handle gave ([`Proxy`]'s checkpoint); `None`: no
	/// handle goes on with it.
	life:  Option<crate::sys::LifecycleImage>,
}

/// How the process that goes on knows an adopted helper ([`Adopted`]), and
/// a change the old process saw and did not take.
#[derive(Debug, Serialize, Deserialize)]
struct OwnImage {
	/// Linux: its pidfd, by its index among the passed descriptors.
	pidfd:  Option<u32>,
	/// macOS: its start time (seconds, microseconds).
	start:  Option<(u64, u64)>,
	change: Option<ProcEvent>,
}

/// A program's handle, as [`Proxy`]'s checkpoint gives it.
#[derive(Debug, Serialize, Deserialize)]
struct ProxyImage {
	pid:      u32,
	pgid:     Option<u32>,
	to:       ToImage,
	program:  u64,
	acked:    u64,
	released: bool,
	ended:    bool,
}

#[derive(Debug, Serialize, Deserialize)]
enum ToImage {
	/// The helper of this fork, under this token there.
	Helper { link: Vpid, token: u64 },
	/// This fork's own helper, which became the program.
	Pid { fork: Vpid },
}

/// The id of `program` in an image: its address, unique while it lives.
fn program_id(program: &Arc<Program>) -> u64 {
	Arc::as_ptr(program) as usize as u64
}

/// A helper another process of the shell started, which the process that
/// went on with the work watches, as it is no child of it: its end through
/// a pidfd (Linux) or a process event (macOS), its stops by reading its run
/// state ([`watch_adopted`]).
#[derive(Debug)]
struct Adopted {
	#[cfg(target_os = "linux")]
	pidfd: OwnedFd,
	#[cfg(target_os = "macos")]
	start: (u64, u64),
}

impl Adopted {
	/// The adopted helper `own` describes (pid `pid`), its descriptor taken
	/// by `take`.
	fn of(
		own: &OwnImage,
		pid: u32,
		take: &mut impl FnMut(u32) -> io::Result<OwnedFd>,
	) -> io::Result<Self> {
		#[cfg(target_os = "linux")]
		{
			let _ = pid;
			let fd = own
				.pidfd
				.ok_or_else(|| io::Error::new(io::ErrorKind::InvalidData, "no pidfd"))?;
			Ok(Self { pidfd: take(fd)? })
		}
		#[cfg(target_os = "macos")]
		{
			let _ = take;
			let start = own
				.start
				.ok_or_else(|| io::Error::new(io::ErrorKind::InvalidData, "no start time"))?;
			// The pid is still that helper's.
			if start_time(pid) != Some(start) {
				return Err(io::ErrorKind::NotFound.into());
			}
			Ok(Self { start })
		}
		#[cfg(not(any(target_os = "linux", target_os = "macos")))]
		{
			let _ = (own, pid, take);
			Err(io::ErrorKind::Unsupported.into())
		}
	}

	/// Send OS signal `sig` to it (pid `pid`), never to a process that
	/// reused its pid.
	fn kill(&self, pid: u32, sig: i32) -> io::Result<()> {
		#[cfg(target_os = "linux")]
		{
			let _ = pid;
			// SAFETY: pidfd_send_signal with our pidfd and no siginfo.
			let rc = unsafe {
				libc::syscall(
					libc::SYS_pidfd_send_signal,
					self.pidfd.as_raw_fd(),
					sig,
					std::ptr::null::<libc::siginfo_t>(),
					0,
				)
			};
			if rc == 0 {
				Ok(())
			} else {
				Err(io::Error::last_os_error())
			}
		}
		#[cfg(target_os = "macos")]
		{
			if start_time(pid) != Some(self.start) {
				return Err(io::Error::from_raw_os_error(libc::ESRCH));
			}
			// SAFETY: plain kill of the pid whose start time is the helper's.
			if unsafe { libc::kill(pid as libc::pid_t, sig) } == 0 {
				Ok(())
			} else {
				Err(io::Error::last_os_error())
			}
		}
		#[cfg(not(any(target_os = "linux", target_os = "macos")))]
		{
			let _ = (pid, sig);
			Err(io::ErrorKind::Unsupported.into())
		}
	}
}

/// macOS: when process `pid` started (seconds, microseconds), if it lives.
#[cfg(target_os = "macos")]
fn start_time(pid: u32) -> Option<(u64, u64)> {
	bsd_info(pid).map(|info| (info.pbi_start_tvsec, info.pbi_start_tvusec))
}

/// macOS: `proc_pidinfo(PROC_PIDTBSDINFO)` of `pid`.
#[cfg(target_os = "macos")]
fn bsd_info(pid: u32) -> Option<libc::proc_bsdinfo> {
	// SAFETY: plain data, valid zeroed; proc_pidinfo fills it.
	let mut info: libc::proc_bsdinfo = unsafe { std::mem::zeroed() };
	let size = size_of::<libc::proc_bsdinfo>() as libc::c_int;
	// SAFETY: the buffer is `size` bytes.
	let n = unsafe {
		libc::proc_pidinfo(
			pid as libc::c_int,
			libc::PROC_PIDTBSDINFO,
			0,
			(&raw mut info).cast(),
			size,
		)
	};
	(n == size).then_some(info)
}

/// How often the process that went on with the work reads the run state of
/// each adopted helper that stands for a running fork: a `STOP` sent to one
/// stops the fork's shell code within this time ([`watch_adopted`]).
const STOP_POLL: std::time::Duration = std::time::Duration::from_millis(20);

/// Whether adopted helper `watch` (pid `pid`) is stopped now; `None` when
/// that cannot be read, or it ended.
fn adopted_stopped(watch: &Watch, pid: u32) -> Option<bool> {
	#[cfg(target_os = "linux")]
	{
		let stat = std::fs::read(format!("/proc/{pid}/stat")).ok()?;
		// The state follows the command name, which may hold `)`.
		let at = stat.iter().rposition(|&b| b == b')')?;
		let state = *stat.get(at + 2)?;
		// Read while its pidfd is not readable: the pid was still its.
		let adopted = watch.adopted.as_ref()?;
		let mut fd =
			libc::pollfd { fd: adopted.pidfd.as_raw_fd(), events: libc::POLLIN, revents: 0 };
		// SAFETY: one valid pollfd, no wait.
		if unsafe { libc::poll(&raw mut fd, 1, 0) } != 0 {
			return None;
		}
		Some(matches!(state, b'T' | b't'))
	}
	#[cfg(target_os = "macos")]
	{
		let adopted = watch.adopted.as_ref()?;
		let info = bsd_info(pid)?;
		if (info.pbi_start_tvsec, info.pbi_start_tvusec) != adopted.start {
			return None;
		}
		Some(info.pbi_status == libc::SSTOP)
	}
	#[cfg(not(any(target_os = "linux", target_os = "macos")))]
	{
		let _ = (watch, pid);
		None
	}
}

/// The write end of the pipe that wakes [`watch_adopted`] when a helper
/// stands for its fork again (an `exec` it refused); -1 before it runs.
static ADOPTED_WAKE: std::sync::atomic::AtomicI32 = std::sync::atomic::AtomicI32::new(-1);

/// Wake [`watch_adopted`]: it reads the run state of one more helper.
fn wake_adopted() {
	let fd = ADOPTED_WAKE.load(Ordering::SeqCst);
	if fd >= 0 {
		let byte = 0u8;
		// SAFETY: a one-byte write to the watcher's own wake pipe.
		unsafe { libc::write(fd, (&raw const byte).cast(), 1) };
	}
}

/// Watch the adopted helpers `watches` on a thread of their own until each
/// ended: an end gives its vproc `KILL` (what ends a helper but a fault: it
/// relays every other signal) or ends the program it became, whose status
/// no shell code left reads; a stop read stops its vproc, and the `CONT`
/// the helper relays continues it.
fn watch_adopted(watches: Vec<Arc<Watch>>) -> io::Result<()> {
	let (wake, woken) = wake_pipe()?;
	// Made before the release: a failure leaves the work in the old process.
	#[cfg(target_os = "macos")]
	let (queue, gone) = ProcQueue::new(&watches, wake.as_raw_fd())?;
	// The pipe lives as long as the process: a wake never meets a closed
	// or reused descriptor.
	ADOPTED_WAKE.store(woken.into_raw_fd(), Ordering::SeqCst);
	crate::sys::thread::spawn_helper(
		std::thread::Builder::new()
			.name("obash-adopted".into())
			.stack_size(64 * 1024),
		move || {
			await_release();
			#[cfg(target_os = "macos")]
			for w in gone {
				{
					let _state = w.state.lock();
					w.reaped.store(true, Ordering::SeqCst);
				}
				w.changed(0, ProcEvent::Exited(ExitStatus::Signaled(Signal::Kill)));
			}
			let mut live = watches;
			loop {
				live.retain(|w| {
					!w.reaped.load(Ordering::SeqCst) && !matches!(*w.state.lock(), WatchState::Gone)
				});
				if live.is_empty() {
					return;
				}
				let forks = live
					.iter()
					.any(|w| matches!(*w.state.lock(), WatchState::Fork));
				#[cfg(target_os = "linux")]
				let ended: Vec<bool> = {
					let mut fds: Vec<libc::pollfd> = std::iter::once(wake.as_raw_fd())
						.chain(
							live
								.iter()
								.filter_map(|w| w.adopted.as_ref())
								.map(|a| a.pidfd.as_raw_fd()),
						)
						.map(|fd| libc::pollfd { fd, events: libc::POLLIN, revents: 0 })
						.collect();
					let timeout = if forks {
						STOP_POLL.as_millis() as libc::c_int
					} else {
						-1
					};
					// SAFETY: valid pollfds, as many as passed.
					let n = unsafe { libc::poll(fds.as_mut_ptr(), fds.len() as libc::nfds_t, timeout) };
					if n < 0 && io::Error::last_os_error().kind() != io::ErrorKind::Interrupted {
						return;
					}
					if n > 0 && fds[0].revents != 0 {
						drain(wake.as_raw_fd());
					}
					fds[1..].iter().map(|fd| n > 0 && fd.revents != 0).collect()
				};
				#[cfg(target_os = "macos")]
				let ended: Vec<bool> = {
					let gone = queue.wait(if forks { Some(STOP_POLL) } else { None });
					live
						.iter()
						.map(|w| gone.contains(&w.pid.load(Ordering::SeqCst)))
						.collect()
				};
				#[cfg(not(any(target_os = "linux", target_os = "macos")))]
				let ended: Vec<bool> = return;
				for (watch, ended) in live.iter().zip(ended) {
					let pid = watch.pid.load(Ordering::SeqCst);
					if ended {
						{
							let _state = watch.state.lock();
							watch.reaped.store(true, Ordering::SeqCst);
						}
						watch.changed(0, ProcEvent::Exited(ExitStatus::Signaled(Signal::Kill)));
						continue;
					}
					if !matches!(*watch.state.lock(), WatchState::Fork) {
						continue;
					}
					match adopted_stopped(watch, pid) {
						Some(true) => {
							if !watch.stopped.swap(true, Ordering::SeqCst) {
								watch.changed(0, ProcEvent::Stopped(Signal::Stop));
							}
						},
						Some(false) => watch.stopped.store(false, Ordering::SeqCst),
						None => {},
					}
				}
			}
		},
	)
	.map(drop)
}

/// macOS: a kqueue with each adopted helper's exit and the reads of the
/// watcher's wake pipe.
#[cfg(target_os = "macos")]
struct ProcQueue {
	kq:   OwnedFd,
	wake: RawFd,
}

#[cfg(target_os = "macos")]
impl ProcQueue {
	/// The queue of `watches`' exits and of reads of wake pipe `wake`, and
	/// the helpers already gone, whose vprocs end once the watch begins.
	fn new(watches: &[Arc<Watch>], wake: RawFd) -> io::Result<(Self, Vec<Arc<Watch>>)> {
		// SAFETY: plain kqueue(2).
		let kq = unsafe { libc::kqueue() };
		if kq < 0 {
			return Err(io::Error::last_os_error());
		}
		// SAFETY: we own the new descriptor.
		let queue = Self { kq: unsafe { OwnedFd::from_raw_fd(kq) }, wake };
		queue.add(wake as libc::uintptr_t, libc::EVFILT_READ, 0)?;
		let mut gone = Vec::new();
		for w in watches {
			let pid = w.pid.load(Ordering::SeqCst);
			match queue.add(pid as libc::uintptr_t, libc::EVFILT_PROC, libc::NOTE_EXIT) {
				Ok(()) => {},
				Err(e) if e.raw_os_error() == Some(libc::ESRCH) => gone.push(Arc::clone(w)),
				Err(e) => return Err(e),
			}
		}
		Ok((queue, gone))
	}

	fn add(&self, ident: libc::uintptr_t, filter: i16, fflags: u32) -> io::Result<()> {
		// SAFETY: kevent is plain data, valid zeroed.
		let mut ev: libc::kevent = unsafe { std::mem::zeroed() };
		ev.ident = ident;
		ev.filter = filter;
		ev.flags = libc::EV_ADD;
		ev.fflags = fflags;
		// SAFETY: one change, no events out.
		let rc = unsafe {
			libc::kevent(
				self.kq.as_raw_fd(),
				&raw const ev,
				1,
				std::ptr::null_mut(),
				0,
				std::ptr::null(),
			)
		};
		if rc < 0 {
			Err(io::Error::last_os_error())
		} else {
			Ok(())
		}
	}

	/// The pids that exited, waiting at most `limit` (`None`: until one, or
	/// a wake).
	fn wait(&self, limit: Option<std::time::Duration>) -> Vec<u32> {
		// SAFETY: plain data, valid zeroed.
		let mut events: [libc::kevent; 16] = unsafe { std::mem::zeroed() };
		let ts = limit.map(|d| libc::timespec {
			tv_sec:  d.as_secs() as libc::time_t,
			tv_nsec: d.subsec_nanos() as libc::c_long,
		});
		let tp = ts.as_ref().map_or(std::ptr::null(), std::ptr::from_ref);
		// SAFETY: room for 16 events.
		let n = unsafe {
			libc::kevent(self.kq.as_raw_fd(), std::ptr::null(), 0, events.as_mut_ptr(), 16, tp)
		};
		let mut gone = Vec::new();
		for e in events.iter().take(usize::try_from(n).unwrap_or(0)) {
			if e.filter == libc::EVFILT_PROC {
				gone.push(e.ident as u32);
			} else {
				drain(self.wake);
			}
		}
		gone
	}
}

impl Helpers {
	/// Still every link and waiter, for a handoff's image: from now on this
	/// process reads nothing of the helpers until [`Self::thaw`], and each
	/// program handle gives its checkpoint. An error (a start in flight)
	/// leaves the work here, thawed.
	pub(super) fn freeze(&mut self) -> io::Result<()> {
		HANDING.store(true, Ordering::SeqCst);
		for fork in self.forks.values() {
			if let Some(link) = &fork.link {
				link.freeze();
			}
			if fork.parent.is_none() {
				let _state = fork.watch.state.lock();
				fork.watch.frozen.store(true, Ordering::SeqCst);
			}
		}
		// A change a waiter took before the mark reaches the engine first.
		while ROUTING.load(Ordering::SeqCst) != 0 {
			std::thread::yield_now();
		}
		if self.starting() {
			self.thaw();
			return Err(io::Error::new(io::ErrorKind::WouldBlock, "a program is starting"));
		}
		Ok(())
	}

	/// Whether a link has a start outstanding: one waiting for its answer,
	/// an answer not taken yet, a dropped one whose answer is still to come
	/// ([`LinkInner::dropped`]), or a refusal not read.
	pub(super) fn starting(&self) -> bool {
		self
			.forks
			.values()
			.filter_map(|f| f.link.as_ref())
			.any(|link| {
				let inner = link.inner.lock();
				!inner.answers.is_empty()
					|| !inner.wakers.is_empty()
					|| !inner.dropped.is_empty()
					|| inner.refused.is_some()
			})
	}

	/// Read and wait again after [`Self::freeze`]: the work stays here.
	pub(super) fn thaw(&mut self) {
		HANDING.store(false, Ordering::SeqCst);
		for (&vpid, fork) in &self.forks {
			if let Some(link) = &fork.link {
				let _ = link.start_reading(vpid);
			}
			let watch = &fork.watch;
			if fork.parent.is_none() && watch.adopted.is_none() {
				let restart = {
					let _state = watch.state.lock();
					watch.frozen.store(false, Ordering::SeqCst);
					!watch.waiting.load(Ordering::SeqCst) && !watch.reaped.load(Ordering::SeqCst)
				};
				if restart {
					watch.waiting.store(true, Ordering::SeqCst);
					if wait_fork(Arc::clone(watch)).is_err() {
						watch.waiting.store(false, Ordering::SeqCst);
					}
				}
			}
		}
	}

	/// Another process goes on with the work: this one tells the helpers
	/// nothing more as its engine ends ([`HANDED`]), and what the programs
	/// did not read stays in their pipes ([`crate::sys::keep_fed`]).
	pub(super) fn handed(&self) {
		HANDED.store(true, Ordering::SeqCst);
		crate::sys::keep_fed();
	}

	/// The registry's image after [`Self::freeze`] and the engine's image,
	/// and the descriptors that go with it: each link's socket and, on
	/// Linux, a pidfd of each helper that is this process's own child.
	pub(super) fn image(&self) -> io::Result<(Vec<u8>, Vec<OwnedFd>)> {
		let mut fds: Vec<OwnedFd> = Vec::new();
		let mut programs: HashMap<u64, ProgramImage> = HashMap::new();
		let mut note = |program: &Arc<Program>| {
			let id = program_id(program);
			programs.entry(id).or_insert_with(|| ProgramImage {
				id,
				seq: program.seq.load(Ordering::SeqCst),
				usage: *program.usage.lock(),
				life: program.handed.lock().clone(),
			});
			id
		};
		let mut forks = Vec::with_capacity(self.forks.len());
		for (&vpid, fork) in &self.forks {
			let link = match &fork.link {
				Some(link) => {
					let inner = link.inner.lock();
					let sinks = inner
						.sinks
						.iter()
						.map(|(&token, sink)| {
							(token, match sink {
								Sink::Program(program) => SinkImage::Program(note(program)),
								Sink::Fork(watch) => SinkImage::Fork(watch.vpid),
							})
						})
						.collect();
					fds.push(link.sock.try_clone()?);
					Some(LinkImage {
						fd: (fds.len() - 1) as u32,
						rest: inner.rest.clone(),
						open: inner.open,
						sinks,
					})
				},
				None => None,
			};
			let state = match &*fork.watch.state.lock() {
				WatchState::Fork => WatchImage::Fork,
				WatchState::Program(program) => WatchImage::Program(note(program)),
				WatchState::Gone => WatchImage::Gone,
			};
			let reaped = fork.watch.reaped.load(Ordering::SeqCst);
			let own = if fork.parent.is_none() && !reaped {
				Some(own_image(&fork.watch, fork.pid, &mut fds)?)
			} else {
				None
			};
			forks.push(ForkImage {
				vpid,
				pid: fork.pid,
				link,
				parent: fork
					.parent
					.as_ref()
					.map(|(link, token)| (link.owner, *token)),
				own,
				state,
				reaped,
				ended: fork.ended,
			});
		}
		let all = ARRIVALS.lock();
		let image = HelpersImage {
			next: self.next,
			forks,
			programs: programs.into_values().collect(),
			arrivals: all.queue.clone(),
			groups: all.groups.to_vec(),
			matched: all.matched.iter().map(|(&k, &n)| (k, n)).collect(),
		};
		drop(all);
		Ok((postcard::to_stdvec(&image).map_err(io::Error::other)?, fds))
	}

	/// The registry another process imaged ([`Self::image`]), `fds` as it
	/// passed them, for helpers that keep the signals `ignored` ignored; the
	/// links are read and the adopted helpers watched from [`Self::resume`].
	pub(super) fn restore(bytes: &[u8], fds: Vec<OwnedFd>, ignored: u64) -> io::Result<Self> {
		let bad = |what: &str| {
			io::Error::new(io::ErrorKind::InvalidData, format!("the helpers' image: {what}"))
		};
		let image: HelpersImage = postcard::from_bytes(bytes).map_err(io::Error::other)?;
		let mut fds: Vec<Option<OwnedFd>> = fds.into_iter().map(Some).collect();
		let mut take = |i: u32| {
			fds.get_mut(i as usize)
				.and_then(Option::take)
				.ok_or_else(|| bad("a descriptor is missing"))
		};
		let now = Instant::now();
		let mut helpers = Self::new(ignored);
		helpers.next = image.next;
		for p in &image.programs {
			helpers.programs.insert(
				p.id,
				Arc::new(Program {
					reporter: crate::sys::RemoteReporter::from_image(p.life.as_ref(), now),
					seq:      std::sync::atomic::AtomicU64::new(p.seq),
					usage:    parking_lot::Mutex::new(p.usage),
					handed:   parking_lot::Mutex::new(None),
				}),
			);
		}
		let program = |programs: &HashMap<u64, Arc<Program>>, id: u64| {
			programs
				.get(&id)
				.cloned()
				.ok_or_else(|| bad("no such program"))
		};
		let mut watches = HashMap::new();
		for f in &image.forks {
			let adopted = match &f.own {
				Some(own) => Some(Adopted::of(own, f.pid, &mut take)?),
				None => None,
			};
			if let Some(change) = f.own.as_ref().and_then(|own| own.change) {
				helpers.pending.push((f.vpid, change));
			}
			let state = match f.state {
				WatchImage::Fork => WatchState::Fork,
				WatchImage::Program(id) => WatchState::Program(program(&helpers.programs, id)?),
				WatchImage::Gone => WatchState::Gone,
			};
			watches.insert(
				f.vpid,
				Arc::new(Watch {
					vpid: f.vpid,
					pid: std::sync::atomic::AtomicU32::new(f.pid),
					state: parking_lot::Mutex::new(state),
					ctl: Arc::clone(&helpers.ctl),
					reaped: std::sync::atomic::AtomicBool::new(f.reaped),
					frozen: std::sync::atomic::AtomicBool::new(false),
					waiting: std::sync::atomic::AtomicBool::new(false),
					adopted,
					stopped: std::sync::atomic::AtomicBool::new(false),
				}),
			);
		}
		let mut links = HashMap::new();
		for f in &image.forks {
			let Some(li) = &f.link else {
				continue;
			};
			let link = Link::new(take(li.fd)?, f.vpid, Arc::clone(&helpers.ctl))?;
			{
				let mut inner = link.inner.lock();
				inner.rest.clone_from(&li.rest);
				inner.open = li.open;
				for (token, sink) in &li.sinks {
					let sink = match sink {
						SinkImage::Program(id) => Sink::Program(program(&helpers.programs, *id)?),
						SinkImage::Fork(vpid) => Sink::Fork(
							watches
								.get(vpid)
								.cloned()
								.ok_or_else(|| bad("no such fork"))?,
						),
					};
					inner.sinks.insert(*token, sink);
				}
			}
			links.insert(f.vpid, link);
		}
		for f in image.forks {
			let parent = match f.parent {
				Some((up, token)) => Some((
					links
						.get(&up)
						.cloned()
						.ok_or_else(|| bad("no such parent"))?,
					token,
				)),
				None => None,
			};
			let watch = watches
				.get(&f.vpid)
				.cloned()
				.ok_or_else(|| bad("no such fork"))?;
			helpers.forks.insert(f.vpid, Fork {
				pid: f.pid,
				link: links.get(&f.vpid).cloned(),
				parent,
				ended: f.ended,
				watch,
			});
		}
		let mut all = ARRIVALS.lock();
		all.queue.extend(image.arrivals);
		for (n, count) in all.groups.iter_mut().zip(image.groups) {
			*n = count;
		}
		all.matched.extend(image.matched);
		drop(all);
		Ok(helpers)
	}

	/// The engine's handle of program `pid` another process handed on, from
	/// its checkpoint ([`Proxy`]), after [`Self::restore`].
	pub(super) fn restore_proxy(&mut self, pid: u32, bytes: &[u8]) -> io::Result<Box<dyn ExtProc>> {
		let bad = |what: &str| {
			io::Error::new(io::ErrorKind::InvalidData, format!("a program's handle: {what}"))
		};
		let image: ProxyImage = postcard::from_bytes(bytes).map_err(io::Error::other)?;
		if image.pid != pid {
			return Err(bad("another pid"));
		}
		let program = self
			.programs
			.get(&image.program)
			.cloned()
			.ok_or_else(|| bad("no such program"))?;
		let to = match image.to {
			ToImage::Helper { link, token } => To::Helper(
				self
					.forks
					.get(&link)
					.and_then(|f| f.link.clone())
					.ok_or_else(|| bad("no such helper"))?,
				token,
			),
			ToImage::Pid { fork } => To::Pid(
				self
					.forks
					.get(&fork)
					.map(|f| Arc::clone(&f.watch))
					.ok_or_else(|| bad("no such fork"))?,
			),
		};
		Ok(Box::new(Proxy {
			pid,
			pgid: image.pgid,
			to,
			life: program.reporter.life(),
			program,
			acked: image.acked,
			released: image.released,
			ended: image.ended,
		}))
	}

	/// After the engine's restore ([`Self::restore`]): read every link again,
	/// give the changes the image held, and watch the adopted helpers.
	/// Called first while [`STAGED`], before `READY`: it only starts the
	/// readers and the watcher, held ([`hold`]), so that a failure to start
	/// one still leaves the work to the old process. Called again once this
	/// process took the work over, it gives the changes and lets them go on.
	pub(super) fn resume(&mut self) -> io::Result<()> {
		let staged = STAGED.load(Ordering::SeqCst);
		if staged {
			hold(true);
		}
		self.programs.clear();
		let started = self.start_watching();
		if staged {
			return started;
		}
		for (vpid, change) in std::mem::take(&mut self.pending) {
			let Some(fork) = self.forks.get(&vpid) else {
				continue;
			};
			if let ProcEvent::Exited(_) = change {
				let _state = fork.watch.state.lock();
				fork.watch.reaped.store(true, Ordering::SeqCst);
			}
			fork.watch.changed(0, change);
		}
		// Whatever failed to start, the readers that did go on.
		hold(false);
		started
	}

	/// Start each link's reader and the adopted-process watcher not running
	/// yet ([`Self::resume`]).
	fn start_watching(&self) -> io::Result<()> {
		for (&vpid, fork) in &self.forks {
			if let Some(link) = &fork.link {
				link.start_reading(vpid)?;
			}
		}
		let adopted: Vec<Arc<Watch>> = self
			.forks
			.values()
			.filter(|f| f.watch.adopted.is_some())
			.map(|f| Arc::clone(&f.watch))
			.collect();
		// Once only: the watcher runs from its wake pipe on.
		if !adopted.is_empty() && ADOPTED_WAKE.load(Ordering::SeqCst) < 0 {
			watch_adopted(adopted)?;
		}
		Ok(())
	}
}

/// How the process that goes on knows own child helper `watch` (pid `pid`,
/// frozen): a pidfd (Linux, pushed to `fds`) or its start time (macOS), and
/// a change it had that no one took.
fn own_image(watch: &Watch, pid: u32, fds: &mut Vec<OwnedFd>) -> io::Result<OwnImage> {
	let _state = watch.state.lock();
	// SAFETY: siginfo_t is plain data, valid zeroed; waitid writes it.
	let mut info: libc::siginfo_t = unsafe { std::mem::zeroed() };
	// SAFETY: a look at our own child's next change, leaving it.
	let rc = unsafe {
		libc::waitid(
			libc::P_PID,
			pid as libc::id_t,
			&raw mut info,
			libc::WEXITED | libc::WSTOPPED | libc::WCONTINUED | libc::WNOHANG | libc::WNOWAIT,
		)
	};
	if rc != 0 {
		return Err(io::Error::last_os_error());
	}
	#[cfg(any(target_os = "linux", target_os = "android"))]
	// SAFETY: `waitid` filled the child fields (zero when none changed).
	let changed = unsafe { info.si_pid() } != 0;
	#[cfg(not(any(target_os = "linux", target_os = "android")))]
	let changed = info.si_pid != 0;
	let change = if changed { child_event(&info) } else { None };
	#[cfg(target_os = "linux")]
	{
		// SAFETY: pidfd_open of our own unreaped child.
		let fd = unsafe { libc::syscall(libc::SYS_pidfd_open, pid as libc::pid_t, 0) };
		if fd < 0 {
			return Err(io::Error::last_os_error());
		}
		// SAFETY: the new descriptor is ours.
		fds.push(unsafe { OwnedFd::from_raw_fd(fd as RawFd) });
		Ok(OwnImage { pidfd: Some((fds.len() - 1) as u32), start: None, change })
	}
	#[cfg(target_os = "macos")]
	{
		let _ = fds;
		let start = start_time(pid).ok_or_else(|| io::Error::from_raw_os_error(libc::ESRCH))?;
		Ok(OwnImage { pidfd: None, start: Some(start), change })
	}
	#[cfg(not(any(target_os = "linux", target_os = "macos")))]
	{
		let _ = (fds, change);
		Err(io::ErrorKind::Unsupported.into())
	}
}

/// What [`Helpers::spawn`] did.
pub(super) enum HelperSpawn<'a> {
	/// Not a helper's: this process starts it.
	Here(SpawnSpec<'a>),
	/// Started.
	Done(Box<dyn ExtProc>),
	/// Asked of a helper: the answer comes.
	Pending(Starting),
}

/// A start a helper was asked for.
pub(super) struct Starting {
	link:     Arc<Link>,
	token:    u64,
	program:  Arc<Program>,
	life:     Option<crate::sys::RemoteLife>,
	detached: bool,
	/// It gave its answer ([`Future::poll`] was ready).
	answered: bool,
}

impl Future for Starting {
	type Output = io::Result<Box<dyn ExtProc>>;

	fn poll(mut self: Pin<&mut Self>, cx: &mut Context<'_>) -> Poll<Self::Output> {
		let link = Arc::clone(&self.link);
		let mut inner = link.inner.lock();
		let answer = inner.answers.remove(&self.token);
		self.answered = answer.is_some() || !inner.open;
		match answer {
			Some(Up::Started { pid, pgid, .. }) => {
				drop(inner);
				let Some(life) = self.life.take() else {
					return Poll::Ready(Err(io::ErrorKind::Other.into()));
				};
				Poll::Ready(Ok(Box::new(Proxy {
					pid,
					pgid,
					to: To::Helper(Arc::clone(&self.link), self.token),
					program: Arc::clone(&self.program),
					life,
					acked: 0,
					released: self.detached,
					ended: false,
				})))
			},
			Some(Up::Failed { errno, text, .. }) => {
				inner.sinks.remove(&self.token);
				Poll::Ready(Err(if errno != 0 {
					io::Error::from_raw_os_error(errno)
				} else {
					io::Error::other(text)
				}))
			},
			_ if !inner.open => Poll::Ready(Err(io::Error::new(
				io::ErrorKind::BrokenPipe,
				"the process of the subshell is gone",
			))),
			_ => {
				inner.wakers.insert(self.token, cx.waker().clone());
				Poll::Pending
			},
		}
	}
}

impl Drop for Starting {
	/// Dropped before its answer (the command was cancelled): the program
	/// may run already, so the helper ends it as it ends a dropped
	/// program's ([`Down::Drop`]), and its answer is dropped as it comes
	/// ([`LinkInner::dropped`]).
	fn drop(&mut self) {
		// Another process holds the helpers now.
		if self.answered || HANDED.load(Ordering::SeqCst) {
			return;
		}
		let mut inner = self.link.inner.lock();
		inner.wakers.remove(&self.token);
		inner.sinks.remove(&self.token);
		if inner.answers.remove(&self.token).is_none() && inner.open {
			inner.dropped.insert(self.token);
		}
		drop(inner);
		let _ = self.link.down(&Down::Drop { token: self.token }, &[]);
	}
}

/// The [`Launch`] of `spec`, with this process's side of its descriptors.
fn launch_of(
	spawner: &NativeSpawner,
	spec: SpawnSpec<'_>,
) -> io::Result<(Launch, crate::sys::RemoteIo)> {
	let SpawnSpec {
		path,
		argv,
		env,
		cwd,
		stdio,
		extra_fds,
		pgroup,
		tag,
		vpid,
		umask,
		sigmask_ign,
		rlimits,
		lineage,
		redirs,
		ctty,
		on_busy,
		..
	} = spec;
	let extra_targets: Vec<i32> = extra_fds.iter().map(|(fd, _)| *fd).collect();
	let io = spawner.remote_io(stdio, extra_fds)?;
	let slot = |s: crate::sys::RemoteSlot| match s {
		crate::sys::RemoteSlot::Fd(n) => Slot::Fd(n as u32),
		crate::sys::RemoteSlot::Null => Slot::Null,
		crate::sys::RemoteSlot::Closed => Slot::Closed,
	};
	let mut stdio_slots = [Slot::Null; 3];
	let mut extra = Vec::new();
	for &(target, s) in &io.slots {
		match target {
			0..=2 => stdio_slots[target as usize] = slot(s),
			_ => extra.push((target, slot(s))),
		}
	}
	debug_assert!(extra.iter().all(|(t, _)| extra_targets.contains(t)));
	// The terminal and controlling tty travel as further descriptors.
	let mut more: Vec<RawFd> = Vec::new();
	let base = io.fds().len() as u32;
	let mut extra_fd = |h: OsHandle| {
		more.push(h.0 as RawFd);
		base + more.len() as u32 - 1
	};
	let group = match pgroup {
		PgroupSpec::New(job) => Group::New(job),
		PgroupSpec::Join(pgid) => Group::Join(pgid),
		PgroupSpec::Job { join, terminal } => {
			Group::Job { join, terminal: terminal.map(&mut extra_fd) }
		},
	};
	let ctty = ctty.map(&mut extra_fd);
	let launch = Launch {
		path: path.to_owned(),
		argv: argv.to_vec(),
		env: env
			.iter()
			.map(|(k, v)| (BString::from(k), BString::from(v)))
			.collect(),
		cwd: cwd.to_owned(),
		stdio: stdio_slots,
		extra,
		group,
		tag,
		vpid,
		umask,
		ign: sigmask_ign,
		rlimits: rlimits.to_vec(),
		label: lineage.label,
		detached: lineage.detached,
		redirs,
		ctty,
		busy: match on_busy {
			OnBusy::Retry => Busy::Retry,
			OnBusy::Fail => Busy::Fail,
			OnBusy::Child { report, status, exec_diag } => Busy::Child { report, status, exec_diag },
		},
	};
	Ok((launch, io.with_more(more)))
}

/// Wait for fork `watch`'s helper, this process's child, on a thread of its
/// own: its stops, continues and end. The end is reaped under the watch's
/// lock, so that a signal sent under it never reaches a recycled pid.
fn wait_fork(watch: Arc<Watch>) -> io::Result<()> {
	crate::sys::thread::spawn_helper(
		std::thread::Builder::new()
			.name("obash-fork".into())
			.stack_size(64 * 1024),
		move || {
			let pid = watch.pid.load(Ordering::SeqCst) as libc::pid_t;
			loop {
				let Some((event, left)) = next_change(pid, &watch) else {
					watch.waiting.store(false, Ordering::SeqCst);
					return;
				};
				if left == Left::Ended {
					let state = watch.state.lock();
					if watch.frozen.load(Ordering::SeqCst) {
						// The image has the end ([`Helpers::image`]).
						watch.waiting.store(false, Ordering::SeqCst);
						drop(state);
						ROUTING.fetch_sub(1, Ordering::SeqCst);
						return;
					}
					let mut status = 0;
					// SAFETY: reaps our own child, whose end `waitid` left.
					unsafe { libc::waitpid(pid, &raw mut status, 0) };
					watch.reaped.store(true, Ordering::SeqCst);
					drop(state);
				}
				watch.changed(0, event);
				ROUTING.fetch_sub(1, Ordering::SeqCst);
				if left != Left::Live {
					watch.waiting.store(false, Ordering::SeqCst);
					return;
				}
			}
		},
	)
	.map(drop)
}

/// What a change [`next_change`] took leaves of the child.
#[derive(Clone, Copy, PartialEq, Eq)]
enum Left {
	/// It runs, or is stopped.
	Live,
	/// It ended, left unreaped: its waiter reaps it.
	Ended,
	/// It ended and is reaped already: its exit raced the stop or continue
	/// that was taken.
	Reaped,
}

/// The next change of our child `pid`, and what it leaves; `None` when it
/// cannot be waited for, or once a handoff froze `watch` (the change stays
/// for [`Helpers::image`]).
fn next_change(pid: libc::pid_t, watch: &Watch) -> Option<(ProcEvent, Left)> {
	loop {
		// SAFETY: siginfo_t is plain data, valid zeroed; waitid writes it.
		let mut info: libc::siginfo_t = unsafe { std::mem::zeroed() };
		// SAFETY: waits for our own child, writing into `info`.
		let rc = unsafe {
			libc::waitid(
				libc::P_PID,
				pid as libc::id_t,
				&raw mut info,
				libc::WEXITED | libc::WSTOPPED | libc::WCONTINUED | libc::WNOWAIT,
			)
		};
		if rc != 0 {
			if io::Error::last_os_error().kind() == io::ErrorKind::Interrupted {
				continue;
			}
			return None;
		}
		// Under the state lock, as the freeze sets the mark: a change seen
		// after it is the image's.
		let _state = watch.state.lock();
		if watch.frozen.load(Ordering::SeqCst) {
			watch.waiting.store(false, Ordering::SeqCst);
			return None;
		}
		let Some(event) = child_event(&info) else {
			continue;
		};
		// Given to the engine before a freeze completes ([`ROUTING`]).
		ROUTING.fetch_add(1, Ordering::SeqCst);
		if let ProcEvent::Exited(_) = event {
			return Some((event, Left::Ended));
		}
		// Take the stop or continue, which `WNOWAIT` left.
		let mut status = 0;
		// SAFETY: waits for our own child's stop or continue.
		let got = unsafe {
			libc::waitpid(pid, &raw mut status, libc::WNOHANG | libc::WUNTRACED | libc::WCONTINUED)
		};
		if got != pid {
			return Some((event, Left::Live));
		}
		// What this took is the change: the child may have exited since
		// `waitid` looked, and then the exit is reaped here, under the
		// state lock as the waiter's own reap is, so that no signal goes to
		// the pid from now on.
		let event = wait_event(status);
		if let ProcEvent::Exited(_) = event {
			watch.reaped.store(true, Ordering::SeqCst);
			return Some((event, Left::Reaped));
		}
		return Some((event, Left::Live));
	}
}

/// The change a `waitid` report of a child gives.
fn child_event(info: &libc::siginfo_t) -> Option<ProcEvent> {
	{
		let (code, status) = child_info(info);
		let event = match code {
			libc::CLD_EXITED => ProcEvent::Exited(ExitStatus::Exited(status)),
			libc::CLD_KILLED | libc::CLD_DUMPED => {
				ProcEvent::Exited(match Signal::from_number(status as u8, Platform::current()) {
					Some(sig) => ExitStatus::Signaled(sig),
					None => ExitStatus::SignaledRaw(status),
				})
			},
			libc::CLD_STOPPED | libc::CLD_TRAPPED => ProcEvent::Stopped(
				Signal::from_number(status as u8, Platform::current()).unwrap_or(Signal::Stop),
			),
			libc::CLD_CONTINUED => ProcEvent::Continued,
			_ => return None,
		};
		Some(event)
	}
}

/// `si_code` and `si_status` of a `waitid` report.
fn child_info(info: &libc::siginfo_t) -> (libc::c_int, libc::c_int) {
	#[cfg(any(target_os = "linux", target_os = "android"))]
	// SAFETY: `waitid` filled the child fields.
	let status = unsafe { info.si_status() };
	#[cfg(not(any(target_os = "linux", target_os = "android")))]
	let status = info.si_status;
	(info.si_code, status)
}

/// Where the engine's requests for a program go.
enum To {
	/// The helper that started it, under its token there.
	Helper(Arc<Link>, u64),
	/// This process's own child: a fork's helper that became the program.
	Pid(Arc<Watch>),
}

/// A program a helper runs, as the engine holds it.
struct Proxy {
	pid:      u32,
	pgid:     Option<u32>,
	to:       To,
	program:  Arc<Program>,
	life:     crate::sys::RemoteLife,
	acked:    u64,
	released: bool,
	ended:    bool,
}

impl Proxy {
	/// The engine took what was reported up to now.
	fn ack(&mut self) {
		let seq = self.program.seq.load(Ordering::SeqCst);
		if seq > self.acked {
			self.acked = seq;
			if let To::Helper(link, token) = &self.to {
				let _ = link.down(&Down::Ack { token: *token, seq }, &[]);
			}
		}
	}

	fn kill(&self, sig: i32) -> io::Result<()> {
		match &self.to {
			To::Helper(link, token) => link.down(&Down::Signal { token: *token, sig }, &[]),
			To::Pid(watch) => {
				// Under the watch's lock: its waiter reaps only after it saw
				// the end, so the pid is still this program's.
				let _state = watch.state.lock();
				if watch.reaped.load(Ordering::SeqCst) {
					return Ok(());
				}
				if let Some(adopted) = &watch.adopted {
					return adopted.kill(self.pid, sig);
				}
				// SAFETY: a signal to our own unreaped child.
				if unsafe { libc::kill(self.pid as libc::pid_t, sig) } == 0 {
					Ok(())
				} else {
					Err(io::Error::last_os_error())
				}
			},
		}
	}
}

impl ExtProc for Proxy {
	fn pid(&self) -> u32 {
		self.pid
	}

	fn poll_wait(&mut self, cx: &mut Context<'_>) -> Poll<ExitStatus> {
		let status = self.life.poll_wait(cx);
		if status.is_ready() {
			self.ended = true;
		}
		self.ack();
		status
	}

	fn poll_event(&mut self, cx: &mut Context<'_>) -> Poll<ProcEvent> {
		let event = self.life.poll_event(cx);
		if matches!(event, Poll::Ready(ProcEvent::Exited(_))) {
			self.ended = true;
		}
		self.ack();
		event
	}

	fn pgid(&self) -> Option<u32> {
		self.pgid
	}

	fn take_custody(&mut self) {
		self.released = false;
		if let To::Helper(link, token) = &self.to {
			let _ = link.down(&Down::Custody { token: *token }, &[]);
		}
	}

	fn signal(&mut self, sig: Signal) -> io::Result<()> {
		self.life.signalled(sig);
		self.kill(i32::from(sig.number(Platform::current())))
	}

	fn stop(&mut self) -> io::Result<()> {
		self.kill(libc::SIGSTOP)
	}

	fn cont(&mut self) -> io::Result<()> {
		self.kill(libc::SIGCONT)
	}

	fn usage(&mut self) -> Option<ProcUsage> {
		self.program.usage.lock().take()
	}

	fn release(&mut self) {
		self.released = true;
		if let To::Helper(link, token) = &self.to {
			let _ = link.down(&Down::Release { token: *token }, &[]);
		}
	}

	/// While a handoff images the shell ([`HANDING`]), once no pump of the
	/// engine's objects has bytes to move here: its lifecycle goes to the
	/// registry's image ([`Helpers::image`]), the rest to these bytes.
	fn checkpoint(&mut self) -> Option<Vec<u8>> {
		if !HANDING.load(Ordering::SeqCst) {
			return None;
		}
		let life = self.life.image(Instant::now())?;
		*self.program.handed.lock() = Some(life);
		let to = match &self.to {
			To::Helper(link, token) => ToImage::Helper { link: link.owner, token: *token },
			To::Pid(watch) => ToImage::Pid { fork: watch.vpid },
		};
		postcard::to_stdvec(&ProxyImage {
			pid: self.pid,
			pgid: self.pgid,
			to,
			program: program_id(&self.program),
			acked: self.acked,
			released: self.released,
			ended: self.ended,
		})
		.ok()
	}
}

impl Drop for Proxy {
	fn drop(&mut self) {
		// Another process holds the program now, or still does until this
		// one takes the work over ([`STAGED`]).
		if HANDED.load(Ordering::SeqCst) || STAGED.load(Ordering::SeqCst) {
			return;
		}
		match &self.to {
			To::Helper(link, token) => {
				let _ = link.down(&Down::Drop { token: *token }, &[]);
				link.inner.lock().sinks.remove(token);
			},
			To::Pid(watch) => {
				if self.released || self.life.exited() {
					return;
				}
				// Abandoned while it runs: TERM (continued, as a stopped one
				// acts on it only then), KILL after the grace.
				let _ = self.kill(libc::SIGTERM);
				let _ = self.kill(libc::SIGCONT);
				let watch = Arc::clone(watch);
				let pid = self.pid as libc::pid_t;
				let _ = crate::sys::thread::spawn_helper(
					std::thread::Builder::new()
						.name("obash-kill".into())
						.stack_size(64 * 1024),
					move || {
						std::thread::sleep(crate::sys::SpawnConfig::default().grace);
						let _state = watch.state.lock();
						if !watch.reaped.load(Ordering::SeqCst) {
							// SAFETY: as in `kill`: unreaped while the lock is held.
							unsafe { libc::kill(pid, libc::SIGKILL) };
						}
					},
				);
			},
		}
	}
}

#[cfg(test)]
mod tests {
	use super::*;

	/// A start dropped before its answer (its command cancelled) tells the
	/// helper, which ends the program, and its answer is dropped as it
	/// comes: nothing is left outstanding, so a handoff can still the
	/// helpers ([`Helpers::starting`]).
	#[test]
	fn a_start_dropped_before_its_answer_leaves_nothing_outstanding() {
		let (ours, theirs) = socket_pair().expect("a socket pair");
		let link = Link::new(ours, Vpid(Vpid::BASE + 1), Arc::new(parking_lot::Mutex::new(None)))
			.expect("a link");
		let io = NativeSpawner::default()
			.remote_io([StdioSpec::Null, StdioSpec::Null, StdioSpec::Null], Vec::new())
			.expect("the program's descriptors");
		let program = Arc::new(Program {
			reporter: io.life.reporter(),
			seq:      std::sync::atomic::AtomicU64::new(0),
			usage:    parking_lot::Mutex::new(None),
			handed:   parking_lot::Mutex::new(None),
		});
		let mut start = Starting {
			link: Arc::clone(&link),
			token: 7,
			program,
			life: Some(io.life),
			detached: false,
			answered: false,
		};
		let mut cx = Context::from_waker(Waker::noop());
		assert!(Pin::new(&mut start).poll(&mut cx).is_pending(), "asked, not answered");
		drop(start);
		link.take(Vpid(Vpid::BASE + 1), Up::Started { token: 7, pid: 1, pgid: None });
		{
			let inner = link.inner.lock();
			assert!(
				inner.answers.is_empty() && inner.wakers.is_empty() && inner.dropped.is_empty(),
				"a start is left outstanding"
			);
		}
		// SAFETY: fcntl on a descriptor this test owns.
		unsafe { libc::fcntl(theirs.as_raw_fd(), libc::F_SETFL, libc::O_NONBLOCK) };
		let mut inbox = Inbox::default();
		let _ = inbox.fill(theirs.as_raw_fd());
		let told = inbox.next::<Down>().expect("a frame the helper reads");
		assert!(matches!(told, Some(Down::Drop { token: 7 })), "the helper is not told");
	}
}
