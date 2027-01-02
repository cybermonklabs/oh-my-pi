//! The sessions of `zpty` commands' programs. The engine starts a leader
//! for a command's pty ([`lead`]): a process that leads a session with the
//! pty as its controlling terminal, as zsh's zpty child does. A spawn whose
//! [`SpawnSpec::ctty`](crate::bash::SpawnSpec::ctty) is that pty starts its
//! program through the leader ([`find`]), in that session and the leader's
//! process group. Linux ([`super::vfork::Holder`]) and macOS
//! ([`super::leader::Leader`]) have such leaders; elsewhere [`lead`] fails
//! with `Unsupported` and such a spawn leads a session of its own, without
//! a controlling terminal.

use std::{io, os::fd::RawFd};
#[cfg(any(target_os = "linux", target_os = "macos"))]
use std::{
	mem::MaybeUninit,
	sync::{Arc, Weak},
};

#[cfg(any(target_os = "linux", target_os = "macos"))]
use parking_lot::Mutex;

/// A session's leader.
#[cfg(target_os = "linux")]
pub(super) type Leader = super::vfork::Holder;
/// A session's leader.
#[cfg(target_os = "macos")]
pub(super) type Leader = super::leader::Leader;

/// The leaders the engine holds, by their pty's device number.
#[cfg(any(target_os = "linux", target_os = "macos"))]
static LIVE: Mutex<Vec<(libc::dev_t, Weak<Leader>)>> = Mutex::new(Vec::new());

/// The engine's hold on a pty session ([`lead`]): dropped, its leader exits,
/// and the kernel sends `SIGHUP` to the pty's foreground process group.
pub(crate) struct Session {
	#[cfg(any(target_os = "linux", target_os = "macos"))]
	leader: Arc<Leader>,
}

impl Session {
	/// Send `SIGHUP` to the leader's process group (zsh's
	/// `kill(-pid, SIGHUP)` at `zpty -d`): the session's programs in it.
	/// Whether it was sent: not once the leader ended.
	pub(crate) fn hangup(&self) -> bool {
		#[cfg(any(target_os = "linux", target_os = "macos"))]
		{
			self.leader.hangup()
		}
		#[cfg(not(any(target_os = "linux", target_os = "macos")))]
		{
			false
		}
	}
}

/// Start the leader of a session on the pty whose slave is `slave`, for the
/// programs later spawned with that pty as their terminal.
pub(crate) fn lead(slave: RawFd) -> io::Result<Session> {
	#[cfg(any(target_os = "linux", target_os = "macos"))]
	{
		let device = device(slave)?;
		let leader = Arc::new(Leader::start(slave)?);
		let mut live = LIVE.lock();
		live.retain(|(_, held)| held.strong_count() > 0);
		live.push((device, Arc::downgrade(&leader)));
		drop(live);
		Ok(Session { leader })
	}
	#[cfg(not(any(target_os = "linux", target_os = "macos")))]
	{
		let _ = slave;
		Err(io::ErrorKind::Unsupported.into())
	}
}

/// The leader of the session whose terminal `ctty` is, while the engine
/// holds it.
#[cfg(any(target_os = "linux", target_os = "macos"))]
pub(super) fn find(ctty: RawFd) -> Option<Arc<Leader>> {
	let device = device(ctty).ok()?;
	LIVE
		.lock()
		.iter()
		.rev()
		.filter(|(at, _)| *at == device)
		.find_map(|(_, held)| held.upgrade())
}

/// The device number of terminal `fd`: one pty's while it is open.
#[cfg(any(target_os = "linux", target_os = "macos"))]
fn device(fd: RawFd) -> io::Result<libc::dev_t> {
	let mut st = MaybeUninit::<libc::stat>::uninit();
	// SAFETY: a valid buffer for the call.
	if unsafe { libc::fstat(fd, st.as_mut_ptr()) } != 0 {
		return Err(io::Error::last_os_error());
	}
	// SAFETY: fstat filled it.
	let st = unsafe { st.assume_init() };
	if st.st_mode & libc::S_IFMT != libc::S_IFCHR {
		return Err(io::Error::from_raw_os_error(libc::ENOTTY));
	}
	Ok(st.st_rdev)
}
