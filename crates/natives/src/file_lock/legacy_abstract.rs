use std::{
	io,
	os::{
		linux::net::SocketAddrExt,
		unix::net::{SocketAddr, UnixDatagram},
	},
};

/// Whether an older omp build holds `path` by binding its abstract-socket
<<<<<<< HEAD
/// name. `connect(2)` resolves the name without binding it. An LSM or seccomp
/// policy can refuse the socket or that connect (`EACCES`/`EPERM`); the probe
/// then cannot tell, and reads the name as not bound so a sandboxed process can
/// still take leases (accepting that it may miss an older build outside the
/// sandbox).
||||||| 571236a1085b
/// name. `connect(2)` resolves the name without binding it. An LSM or seccomp
/// policy can refuse that connect (`EACCES`/`EPERM`); the probe then cannot
/// tell, and reads the name as not bound so a sandboxed process can still take
/// leases (accepting that it may miss an older build outside the sandbox).
=======
/// name. `connect(2)` resolves the name without binding it.
///
/// A policy can keep this process from Unix sockets: seccomp cannot read the
/// address `connect(2)` is given, so such a filter refuses `socket(2)` itself
/// (`EPERM`, or `EAFNOSUPPORT` from systemd's `RestrictAddressFamilies=`),
/// and an LSM can refuse the connect (`EACCES`/`EPERM`). The probe then
/// cannot tell, and reads the name as not bound so a sandboxed process can
/// still take leases. The limit: such a process does not see a lease an older
/// build holds outside the sandbox. An older build inside the same sandbox
/// could not have bound the name either.
>>>>>>> 899836acd5f0
pub fn is_bound(path: &str) -> io::Result<bool> {
	let address = SocketAddr::from_abstract_name(super::memory_lock_name(path).as_bytes())?;
<<<<<<< HEAD
	match UnixDatagram::unbound().and_then(|socket| socket.connect_addr(&address)) {
||||||| 571236a1085b
	match UnixDatagram::unbound()?.connect_addr(&address) {
=======
	let socket = match UnixDatagram::unbound() {
		Ok(socket) => socket,
		Err(error) if refused_by_policy(&error) => return Ok(false),
		Err(error) => return Err(error),
	};
	match socket.connect_addr(&address) {
>>>>>>> 899836acd5f0
		Ok(()) => Ok(true),
		Err(error)
			if error.kind() == io::ErrorKind::ConnectionRefused || refused_by_policy(&error) =>
		{
			Ok(false)
		},
		Err(error) => Err(error),
	}
}

fn refused_by_policy(error: &io::Error) -> bool {
	matches!(error.raw_os_error(), Some(libc::EPERM | libc::EACCES | libc::EAFNOSUPPORT))
}
