//! Unix domain socket transport.

use std::{
	ffi::OsStr,
	fs::{self, DirBuilder, OpenOptions, Permissions},
	io::{self, IoSlice},
	mem,
	os::{
		fd::{AsRawFd, FromRawFd, OwnedFd},
		unix::{
			ffi::OsStrExt,
			fs::{DirBuilderExt, FileTypeExt, MetadataExt, OpenOptionsExt, PermissionsExt},
			net::UnixStream as StdUnixStream,
		},
	},
	path::{Path, PathBuf},
	time::Duration,
};

use tokio::net::{UnixListener, UnixStream};

use super::{IpcError, endpoint};

/// `listen()` backlog.
const BACKLOG: libc::c_int = 512;

/// Effective uid of this process.
pub fn euid() -> u32 {
	// SAFETY: `geteuid` has no preconditions and cannot fail.
	unsafe { libc::geteuid() }
}

/// Errno-style name for a raw OS error.
pub const fn os_error_code(errno: i32) -> Option<&'static str> {
	Some(match errno {
		libc::ENOENT => "ENOENT",
		libc::EACCES => "EACCES",
		libc::EPERM => "EPERM",
		libc::ECONNREFUSED => "ECONNREFUSED",
		libc::ECONNRESET => "ECONNRESET",
		libc::ECONNABORTED => "ECONNABORTED",
		libc::ENOTCONN => "ENOTCONN",
		libc::EADDRINUSE => "EADDRINUSE",
		libc::EADDRNOTAVAIL => "EADDRNOTAVAIL",
		libc::EPIPE => "EPIPE",
		libc::ETIMEDOUT => "ETIMEDOUT",
		libc::EAGAIN => "EAGAIN",
		libc::EINTR => "EINTR",
		libc::EINVAL => "EINVAL",
		libc::EEXIST => "EEXIST",
		libc::ENOTDIR => "ENOTDIR",
		libc::EISDIR => "EISDIR",
		libc::ELOOP => "ELOOP",
		libc::ENAMETOOLONG => "ENAMETOOLONG",
		libc::EMFILE => "EMFILE",
		libc::ENFILE => "ENFILE",
		libc::ENOMEM => "ENOMEM",
		libc::ENOSPC => "ENOSPC",
		libc::EROFS => "EROFS",
		libc::ENOTSOCK => "ENOTSOCK",
		libc::EPROTOTYPE => "EPROTOTYPE",
		libc::EMSGSIZE => "EMSGSIZE",
		libc::ENOBUFS => "ENOBUFS",
		libc::EBADF => "EBADF",
		libc::EIO => "EIO",
		_ => return None,
	})
}

/// Unix reports a vanished peer as EOF or an explicit error; neither is an
/// orderly close beyond `read() == 0`.
pub const fn is_orderly_eof(_error: &io::Error) -> bool {
	false
}

/// Socket file this server bound, identified by inode so close never unlinks a
/// successor's socket.
pub struct Bound {
	path: PathBuf,
	dev:  u64,
	ino:  u64,
}

/// Unlink the socket file if it is still the one this server bound.
pub fn release(bound: Bound) {
	if let Ok(meta) = fs::symlink_metadata(&bound.path)
		&& meta.dev() == bound.dev
		&& meta.ino() == bound.ino
	{
		let _ = fs::remove_file(&bound.path);
	}
}

/// Accepting side of a bound socket.
pub struct Listener(UnixListener);

impl Listener {
	/// Next connection whose peer runs as our effective uid.
	#[allow(
		clippy::needless_pass_by_ref_mut,
		reason = "shared shape: Windows swaps in its next pending pipe instance"
	)]
	pub async fn accept(&mut self) -> io::Result<Stream> {
		let euid = euid();
		loop {
			let (stream, _) = self.0.accept().await?;
			// Foreign peers are dropped silently; the 0600 socket already keeps
			// them out on any filesystem honoring permissions.
			if stream.peer_cred().is_ok_and(|cred| cred.uid() == euid) {
				return Ok(Stream(stream));
			}
		}
	}
}

/// Bind `endpoint` (see `IpcServer.listen`).
pub async fn listen(endpoint: &str) -> Result<(Listener, Bound), IpcError> {
	let path = PathBuf::from(endpoint);
	let (std_listener, bound) = napi::bindgen_prelude::spawn_blocking(move || bind_locked(path))
		.await
		.map_err(|error| IpcError::new("EIO", format!("bind task failed: {error}")))??;
	let listener = UnixListener::from_std(std_listener)
		.map_err(|error| IpcError::io(&error, "register listener"))?;
	Ok((Listener(listener), bound))
}

fn bind_locked(path: PathBuf) -> Result<(std::os::unix::net::UnixListener, Bound), IpcError> {
	bind_locked_in(path, Path::new(&endpoint::relocation_dir(euid())))
}

/// [`bind_locked`] with `relocation` as the shared relocation directory, so a
/// test can give a directory of its own.
fn bind_locked_in(
	path: PathBuf,
	relocation: &Path,
) -> Result<(std::os::unix::net::UnixListener, Bound), IpcError> {
	let display = path.display().to_string();
	prepare_parent(&path, relocation)?;

	// Held until this returns; dropping it removes the sidecar, on success and
	// on failure.
	let lock = BindLock::acquire(bind_lock_path(&path))?;

	match fs::symlink_metadata(&path) {
		Ok(meta) if !meta.file_type().is_socket() => {
			return Err(IpcError::new("EADDRINUSE", format!("{display} exists and is not a socket")));
		},
		Ok(_) => match StdUnixStream::connect(&path) {
			Ok(_) => {
				return Err(IpcError::new(
					"EADDRINUSE",
					format!("{display} already has a live listener"),
				));
			},
			Err(error)
				if matches!(
					error.kind(),
					io::ErrorKind::ConnectionRefused | io::ErrorKind::NotFound
				) =>
			{
				match fs::remove_file(&path) {
					Ok(()) => {},
					Err(error) if error.kind() == io::ErrorKind::NotFound => {},
					Err(error) => return Err(IpcError::io(&error, &format!("remove stale {display}"))),
				}
			},
			Err(error) => return Err(IpcError::io(&error, &format!("probe {display}"))),
		},
		Err(error) if error.kind() == io::ErrorKind::NotFound => {},
		Err(error) => return Err(IpcError::io(&error, &format!("stat {display}"))),
	}

	let socket =
		bind_private(&path).map_err(|error| IpcError::io(&error, &format!("bind {display}")))?;
	let meta = fs::symlink_metadata(&path)
		.map_err(|error| IpcError::io(&error, &format!("stat {display}")))?;
	let bound = Bound { path, dev: meta.dev(), ino: meta.ino() };
	// SAFETY: `socket` is a bound AF_UNIX stream socket owned by this frame.
	if unsafe { libc::listen(socket.as_raw_fd(), BACKLOG) } != 0 {
		let error = io::Error::last_os_error();
		release(bound);
		return Err(IpcError::io(&error, &format!("listen {display}")));
	}
	let listener = std::os::unix::net::UnixListener::from(socket);
	if let Err(error) = listener.set_nonblocking(true) {
		release(bound);
		return Err(IpcError::io(&error, "set listener nonblocking"));
	}
	drop(lock);
	Ok((listener, bound))
}

/// `<socket>.bind.lock`, the bind sidecar of the socket at `socket`.
fn bind_lock_path(socket: &Path) -> PathBuf {
	let mut lock_path = socket.as_os_str().to_owned();
	lock_path.push(".bind.lock");
	PathBuf::from(lock_path)
}

/// Most times one acquire opens the bind sidecar. Each open after the first
/// follows a lock taken on a file that the path no longer names: a holder
/// finished its bind and removed the file while this binder waited. That is
/// about one open for each other binder of the same path, so a real wait stays
/// far below this; past it the bind fails with an error instead of looping.
const MAX_LOCK_OPENS: u32 = 100;

/// The bind sidecar `<socket>.bind.lock`, locked: it keeps two binders of one
/// path from both clearing a stale socket and binding. Only a bind needs it, so
/// it does not outlive the bind: dropping it removes the file while the lock is
/// still held, then closes it, which releases the lock. A binder that was
/// waiting gets its lock on the removed file, sees that the path no longer
/// names that file, and opens the path again, so every binder that proceeds
/// holds the lock of the one file the path names. The sidecar is opened with
/// `O_NOFOLLOW`: a symbolic link at its path fails the bind, and is neither
/// followed nor removed. `src/tiny/mlx-server.py` follows the same steps.
struct BindLock {
	path:    PathBuf,
	/// Set by [`BindLock::remove`], which removed the file itself.
	removed: bool,
	/// Holds the lock until it closes, after `drop` has removed the file.
	_file:   std::fs::File,
}

/// How [`BindLock::acquire_with`] takes the sidecar's lock.
#[derive(Clone, Copy)]
enum LockWait {
	/// Wait while another process holds it: a bind.
	Block,
	/// Fail with EBUSY while another process holds it: a cleanup, which must not
	/// stall on a lock a live process holds.
	Try,
}

/// Device and inode of the file a path names, not following a symbolic link.
fn named_identity(path: &Path) -> io::Result<(u64, u64)> {
	fs::symlink_metadata(path).map(|meta| (meta.dev(), meta.ino()))
}

impl BindLock {
	/// Open (creating it if absent) and lock the sidecar at `path`.
	fn acquire(path: PathBuf) -> Result<Self, IpcError> {
		Self::acquire_with(path, true, LockWait::Block, named_identity)?.ok_or_else(|| {
			IpcError::new("EIO", "bind sidecar vanished although it is created when absent")
		})
	}

	/// Lock the sidecar at `path`. With `create` false an absent sidecar is not
	/// made, and this returns `None`. `wait` says what a lock another process
	/// holds does. `named` reads the identity of the file the path names now;
	/// the lock counts only when that is the file locked.
	fn acquire_with(
		path: PathBuf,
		create: bool,
		wait: LockWait,
		named: impl Fn(&Path) -> io::Result<(u64, u64)>,
	) -> Result<Option<Self>, IpcError> {
		for _ in 0..MAX_LOCK_OPENS {
			let Some(file) = open_sidecar(&path, create)? else {
				return Ok(None);
			};
			match wait {
				LockWait::Block => loop {
					match file.lock() {
						Ok(()) => break,
						Err(error) if error.kind() == io::ErrorKind::Interrupted => {},
						Err(error) => return Err(IpcError::io(&error, "lock bind sidecar")),
					}
				},
				LockWait::Try => match file.try_lock() {
					Ok(()) => {},
					Err(std::fs::TryLockError::WouldBlock) => {
						return Err(IpcError::new(
							"EBUSY",
							format!("{} is locked by another process", path.display()),
						));
					},
					Err(std::fs::TryLockError::Error(error)) => {
						return Err(IpcError::io(&error, "lock bind sidecar"));
					},
				},
			}
			let held = file
				.metadata()
				.map_err(|error| IpcError::io(&error, "stat locked bind sidecar"))?;
			match named(&path) {
				Ok(identity) if identity == (held.dev(), held.ino()) => {
					return Ok(Some(Self { path, removed: false, _file: file }));
				},
				// The holder before us removed it: the lock guards nothing, open
				// the path again.
				Ok(_) => {},
				Err(error) if error.kind() == io::ErrorKind::NotFound => {},
				Err(error) => return Err(IpcError::io(&error, "stat bind sidecar")),
			}
		}
		Err(IpcError::new(
			"EAGAIN",
			format!(
				"{} was replaced {MAX_LOCK_OPENS} times while this bind waited for its lock",
				path.display()
			),
		))
	}
}

/// Open the sidecar without following a symbolic link at its path. `None`
/// when `create` is false and nothing is there.
fn open_sidecar(path: &Path, create: bool) -> Result<Option<std::fs::File>, IpcError> {
	let opened = OpenOptions::new()
		.read(true)
		.write(true)
		.create(create)
		.truncate(false)
		.mode(0o600)
		.custom_flags(libc::O_NOFOLLOW)
		.open(path);
	match opened {
		Ok(file) => Ok(Some(file)),
		Err(error) if !create && error.kind() == io::ErrorKind::NotFound => Ok(None),
		Err(error) => {
			if fs::symlink_metadata(path).is_ok_and(|meta| meta.file_type().is_symlink()) {
				return Err(IpcError::new(
					"ELOOP",
					format!("{} is a symbolic link; the bind lock is not followed", path.display()),
				));
			}
			Err(IpcError::io(&error, &format!("open {}", path.display())))
		},
	}
}

impl BindLock {
	/// Remove the sidecar while the lock is still held, then release the lock.
	/// Unlike `drop`, which a bind uses and which ignores the outcome, this
	/// reports a removal that failed.
	fn remove(mut self) -> io::Result<()> {
		self.removed = true;
		fs::remove_file(&self.path)
	}
}

impl Drop for BindLock {
	fn drop(&mut self) {
		// Runs before `_file` closes: the file goes while this binder still holds
		// its lock, so a binder that locks it later sees it removed and opens the
		// path again.
		if !self.removed {
			let _ = fs::remove_file(&self.path);
		}
	}
}

/// Remove the bind sidecar of the socket at `socket` that a listener left
/// (builds before the listener removed it kept it after every bind). It takes
/// the steps a bind takes: lock the sidecar, check that the path still names
/// the locked file, and remove it while it holds the lock. It never makes the
/// file, and it never waits for the lock: one sidecar a live process holds
/// must not stall a caller that cleans many entries.
///
/// Returns true when it removed the sidecar and false when there was none.
/// Fails with EBUSY, and leaves the file, while another process holds its lock
/// (a bind of that path in progress, or a listener of an older build that still
/// runs); with the error of the unlink when the file stays; and, as `listen`
/// does, with EACCES when the socket is in the shared relocation directory and
/// that is not a directory this user owns ([`open_private_dir`]).
pub fn remove_bind_lock(socket: &Path) -> Result<bool, IpcError> {
	remove_bind_lock_in(socket, Path::new(&endpoint::relocation_dir(euid())))
}

/// [`remove_bind_lock`] with `relocation` as the shared relocation directory,
/// so a test can give a directory of its own.
fn remove_bind_lock_in(socket: &Path, relocation: &Path) -> Result<bool, IpcError> {
	if socket.parent() == Some(relocation) && open_private_dir(relocation, euid(), false)?.is_none()
	{
		return Ok(false);
	}
	let path = bind_lock_path(socket);
	let Some(lock) = BindLock::acquire_with(path.clone(), false, LockWait::Try, named_identity)?
	else {
		return Ok(false);
	};
	lock
		.remove()
		.map_err(|error| IpcError::io(&error, &format!("remove {}", path.display())))?;
	Ok(true)
}

/// Create an `AF_UNIX` stream socket bound at `path` with mode 0600.
///
/// The mode is applied between `bind()` and `listen()`: until `listen()` every
/// connect is refused, so there is no window in which a wider mode is usable.
fn bind_private(path: &Path) -> io::Result<OwnedFd> {
	let address = socket_address(path.as_os_str())?;
	// SAFETY: plain socket(2) call; the result is checked before use.
	let raw = unsafe { libc::socket(libc::AF_UNIX, libc::SOCK_STREAM, 0) };
	if raw < 0 {
		return Err(io::Error::last_os_error());
	}
	// SAFETY: `raw` is a fresh descriptor owned by nothing else.
	let socket = unsafe { OwnedFd::from_raw_fd(raw) };
	// SAFETY: `socket` is live; FD_CLOEXEC only affects exec inheritance.
	if unsafe { libc::fcntl(socket.as_raw_fd(), libc::F_SETFD, libc::FD_CLOEXEC) } != 0 {
		return Err(io::Error::last_os_error());
	}
	// SAFETY: `address.0` is a fully initialized sockaddr_un and `address.1`
	// is the exact length bind(2) must read from it.
	let status = unsafe {
		libc::bind(socket.as_raw_fd(), (&raw const address.0).cast::<libc::sockaddr>(), address.1)
	};
	if status != 0 {
		return Err(io::Error::last_os_error());
	}
	if let Err(error) = fs::set_permissions(path, Permissions::from_mode(0o600)) {
		let _ = fs::remove_file(path);
		return Err(error);
	}
	Ok(socket)
}

fn socket_address(path: &OsStr) -> io::Result<(libc::sockaddr_un, libc::socklen_t)> {
	// SAFETY: sockaddr_un is plain old data; all-zero is a valid value.
	let mut address: libc::sockaddr_un = unsafe { mem::zeroed() };
	let bytes = path.as_bytes();
	if bytes.len() >= address.sun_path.len() || bytes.contains(&0) {
		return Err(io::Error::new(
			io::ErrorKind::InvalidInput,
			"socket path does not fit sockaddr_un (use ipcEndpoint)",
		));
	}
	address.sun_family = libc::AF_UNIX as libc::sa_family_t;
	for (slot, byte) in address.sun_path.iter_mut().zip(bytes) {
		*slot = *byte as libc::c_char;
	}
	let len = mem::offset_of!(libc::sockaddr_un, sun_path) + bytes.len() + 1;
	#[cfg(any(
		target_os = "macos",
		target_os = "ios",
		target_os = "freebsd",
		target_os = "openbsd",
		target_os = "netbsd",
		target_os = "dragonfly"
	))]
	{
		address.sun_len = len as u8;
	}
	Ok((address, len as libc::socklen_t))
}

/// Make sure the socket's parent directory exists (0700 when created). The
/// shared relocation directory `relocation` must pass [`open_private_dir`].
fn prepare_parent(path: &Path, relocation: &Path) -> Result<(), IpcError> {
	let Some(parent) = path.parent().filter(|parent| !parent.is_empty()) else {
		return Ok(());
	};
	if parent == relocation {
		open_private_dir(parent, euid(), true)?;
		return Ok(());
	}
	DirBuilder::new()
		.recursive(true)
		.mode(0o700)
		.create(parent)
		.map_err(|error| IpcError::io(&error, &format!("create {}", parent.display())))
}

/// The one check of the shared relocation directory (`/tmp/omp-<euid>`, see
/// `endpoint::relocation_dir`), which every user's processes can name: each
/// path that binds in it or removes from it runs this first. The directory is
/// opened without following a symbolic link (`O_NOFOLLOW` with `O_DIRECTORY`),
/// and the opened descriptor is checked: a directory owned by `euid`. Group and
/// other access is taken away through the same descriptor. A symbolic link,
/// another kind of file, or a directory another user owns fails with EACCES.
/// With `create` the directory is made (0700) when absent; without, an absent
/// directory returns `None`.
///
/// Only the last component is not followed. The paths below it are opened by
/// name after this check: the system's `/tmp` is sticky, so no other user can
/// rename or replace a directory this user owns there.
fn open_private_dir(
	dir: &Path,
	euid: u32,
	create: bool,
) -> Result<Option<std::fs::File>, IpcError> {
	if create {
		match DirBuilder::new().mode(0o700).create(dir) {
			Ok(()) => {},
			Err(error) if error.kind() == io::ErrorKind::AlreadyExists => {},
			Err(error) => return Err(IpcError::io(&error, &format!("create {}", dir.display()))),
		}
	}
	let refused = || {
		IpcError::new("EACCES", format!("{} is not a directory owned by uid {euid}", dir.display()))
	};
	let opened = OpenOptions::new()
		.read(true)
		.custom_flags(libc::O_DIRECTORY | libc::O_NOFOLLOW)
		.open(dir);
	let directory = match opened {
		Ok(directory) => directory,
		Err(error) if !create && error.kind() == io::ErrorKind::NotFound => return Ok(None),
		// A symbolic link (ELOOP; EMLINK on FreeBSD) or not a directory
		// (ENOTDIR).
		Err(error)
			if matches!(error.raw_os_error(), Some(libc::ELOOP | libc::EMLINK | libc::ENOTDIR)) =>
		{
			return Err(refused());
		},
		Err(error) => return Err(IpcError::io(&error, &format!("open {}", dir.display()))),
	};
	let meta = directory
		.metadata()
		.map_err(|error| IpcError::io(&error, &format!("stat {}", dir.display())))?;
	if !meta.file_type().is_dir() || meta.uid() != euid {
		return Err(refused());
	}
	if meta.mode() & 0o077 != 0 {
		directory
			.set_permissions(Permissions::from_mode(0o700))
			.map_err(|error| IpcError::io(&error, &format!("chmod {}", dir.display())))?;
	}
	Ok(Some(directory))
}

/// Dial `endpoint` and verify the server runs as our effective uid.
pub async fn connect(endpoint: &str, _timeout: Duration) -> Result<Stream, IpcError> {
	let stream = UnixStream::connect(endpoint)
		.await
		.map_err(|error| IpcError::io(&error, &format!("connect {endpoint}")))?;
	let cred = stream
		.peer_cred()
		.map_err(|error| IpcError::io(&error, "read peer credentials"))?;
	let euid = euid();
	if cred.uid() != euid {
		return Err(IpcError::new(
			"EACCES",
			format!("{endpoint} is served by uid {}, expected {euid}", cred.uid()),
		));
	}
	Ok(Stream(stream))
}

/// How [`Stream::finish_write`] left the stream.
pub enum WriteFinish {
	/// Write side shut; reading continues until EOF.
	HalfClosed,
	/// The whole stream must be dropped now.
	#[allow(dead_code, reason = "Windows-only outcome kept in the shared shape")]
	Closed,
}

/// Connected socket.
pub struct Stream(UnixStream);

impl Stream {
	pub async fn readable(&self) -> io::Result<()> {
		self.0.readable().await
	}

	/// Read into `buf`'s spare capacity without initializing it first.
	pub fn try_read_buf(&self, buf: &mut Vec<u8>) -> io::Result<usize> {
		self.0.try_read_buf(buf)
	}

	pub async fn writable(&self) -> io::Result<()> {
		self.0.writable().await
	}

	pub fn try_write_vectored(&self, bufs: &[IoSlice<'_>]) -> io::Result<usize> {
		self.0.try_write_vectored(bufs)
	}

	/// Shut the write half; the peer reads EOF after the queued bytes.
	pub fn finish_write(&self) -> io::Result<WriteFinish> {
		// SAFETY: the descriptor is owned by `self.0` and live for this call.
		if unsafe { libc::shutdown(self.0.as_raw_fd(), libc::SHUT_WR) } != 0 {
			return Err(io::Error::last_os_error());
		}
		Ok(WriteFinish::HalfClosed)
	}
}

#[cfg(test)]
mod tests {
	use std::{
		cell::Cell,
		os::unix::fs::symlink,
		sync::atomic::{AtomicU32, Ordering},
	};

	use super::*;

	/// A new directory of the test's own in the system's temporary directory.
	fn scratch(name: &str) -> PathBuf {
		static NEXT: AtomicU32 = AtomicU32::new(0);
		let dir = std::env::temp_dir().join(format!(
			"pi-bind-lock-{}-{}-{name}",
			std::process::id(),
			NEXT.fetch_add(1, Ordering::Relaxed)
		));
		DirBuilder::new().mode(0o700).create(&dir).unwrap();
		dir
	}

	/// `remove_bind_lock` on `socket`; an error fails the test with its code and
	/// message.
	fn removed(socket: &Path) -> bool {
		remove_bind_lock(socket).unwrap_or_else(|error| panic!("{}: {}", error.code, error.message))
	}

	#[test]
	fn a_symbolic_link_at_the_sidecar_fails_the_bind_and_stays() {
		let dir = scratch("link");
		let target = dir.join("real.lock");
		fs::write(&target, b"kept").unwrap();
		let socket = dir.join("s.sock");
		let lock = bind_lock_path(&socket);
		symlink(&target, &lock).unwrap();
		let error = bind_locked(socket.clone())
			.err()
			.expect("a bind whose sidecar is a symbolic link must fail");
		assert_eq!(error.code, "ELOOP", "{}", error.message);
		assert!(error.message.contains(&lock.display().to_string()), "{}", error.message);
		assert!(
			fs::symlink_metadata(&lock)
				.unwrap()
				.file_type()
				.is_symlink()
		);
		assert_eq!(fs::read(&target).unwrap(), b"kept");
		assert!(fs::symlink_metadata(&socket).is_err(), "the failed bind made a socket");
		fs::remove_dir_all(&dir).unwrap();
	}

	#[test]
	fn a_dangling_symbolic_link_at_the_sidecar_fails_the_bind_and_makes_nothing() {
		let dir = scratch("dangling");
		let target = dir.join("missing.lock");
		let socket = dir.join("s.sock");
		let lock = bind_lock_path(&socket);
		symlink(&target, &lock).unwrap();
		let error = bind_locked(socket.clone())
			.err()
			.expect("a bind whose sidecar is a dangling symbolic link must fail");
		assert_eq!(error.code, "ELOOP", "{}", error.message);
		assert!(error.message.contains(&lock.display().to_string()), "{}", error.message);
		assert!(
			fs::symlink_metadata(&lock)
				.unwrap()
				.file_type()
				.is_symlink()
		);
		assert!(fs::symlink_metadata(&target).is_err(), "the bind made the link's target");
		assert!(fs::symlink_metadata(&socket).is_err(), "the failed bind made a socket");
		fs::remove_dir_all(&dir).unwrap();
	}

	#[test]
	fn a_sidecar_the_path_never_names_again_ends_the_acquire_with_an_error() {
		let dir = scratch("bound");
		let lock = dir.join("s.sock.bind.lock");
		let looks = Cell::new(0_u32);
		let error = BindLock::acquire_with(lock.clone(), true, LockWait::Block, |_| {
			looks.set(looks.get() + 1);
			Ok((u64::MAX, u64::MAX))
		})
		.err()
		.expect("an acquire whose identity never matches must fail");
		assert_eq!(error.code, "EAGAIN", "{}", error.message);
		assert!(
			error
				.message
				.contains(&format!("{} was replaced {MAX_LOCK_OPENS} times", lock.display())),
			"{}",
			error.message
		);
		assert_eq!(looks.get(), MAX_LOCK_OPENS);
		fs::remove_dir_all(&dir).unwrap();
	}

	#[test]
	fn remove_bind_lock_removes_a_left_sidecar_and_makes_none() {
		let dir = scratch("remove");
		let socket = dir.join("s.sock");
		let lock = bind_lock_path(&socket);
		fs::write(&lock, b"").unwrap();
		assert!(removed(&socket));
		assert!(fs::symlink_metadata(&lock).is_err(), "the left sidecar is still there");
		assert!(!removed(&socket));
		assert!(fs::symlink_metadata(&lock).is_err(), "removing an absent sidecar made one");
		fs::remove_dir_all(&dir).unwrap();
	}

	#[test]
	fn remove_bind_lock_leaves_a_symbolic_link() {
		let dir = scratch("remove-link");
		let target = dir.join("real.lock");
		fs::write(&target, b"kept").unwrap();
		let socket = dir.join("s.sock");
		let lock = bind_lock_path(&socket);
		symlink(&target, &lock).unwrap();
		let error = remove_bind_lock(&socket)
			.expect_err("removing a sidecar that is a symbolic link must fail");
		assert_eq!(error.code, "ELOOP", "{}", error.message);
		assert!(
			fs::symlink_metadata(&lock)
				.unwrap()
				.file_type()
				.is_symlink()
		);
		assert_eq!(fs::read(&target).unwrap(), b"kept");
		fs::remove_dir_all(&dir).unwrap();
	}

	#[test]
	fn remove_bind_lock_leaves_a_sidecar_another_process_holds() {
		let dir = scratch("remove-held");
		let socket = dir.join("s.sock");
		let lock = bind_lock_path(&socket);
		fs::write(&lock, b"held").unwrap();
		// A lock on another open file description conflicts as another process's
		// would.
		let holder = OpenOptions::new()
			.read(true)
			.write(true)
			.open(&lock)
			.unwrap();
		holder.lock().unwrap();
		let error = remove_bind_lock(&socket)
			.expect_err("removing a sidecar whose lock is held must not wait for it");
		assert_eq!(error.code, "EBUSY", "{}", error.message);
		assert_eq!(fs::read(&lock).unwrap(), b"held");
		drop(holder);
		assert!(removed(&socket));
		assert!(fs::symlink_metadata(&lock).is_err(), "the released sidecar is still there");
		fs::remove_dir_all(&dir).unwrap();
	}

	#[test]
	fn remove_bind_lock_fails_and_reports_no_removal_when_the_sidecar_stays() {
		// Root unlinks in a directory it cannot write, so only another user can
		// make the unlink fail. A row that checks nothing must not read PASS: it
		// ends with a panic whose first line is the UNKNOWN marker, which the
		// report's classifier (.github/platform-checks/pc.py) reads as a row that
		// could not check what it is for, so the leg reads UNKNOWN and never
		// PASS. Printing the marker and returning left the leg reading PASS:
		// nextest keeps no passing test's output in its report.
		assert!(
			euid() != 0,
			"UNKNOWN: as root the unlink of the sidecar does not fail; this row checked nothing"
		);
		let dir = scratch("remove-stays");
		let socket = dir.join("s.sock");
		let lock = bind_lock_path(&socket);
		fs::write(&lock, b"").unwrap();
		fs::set_permissions(&dir, Permissions::from_mode(0o500)).unwrap();
		let outcome = remove_bind_lock(&socket);
		fs::set_permissions(&dir, Permissions::from_mode(0o700)).unwrap();
		let error = outcome.expect_err("a removal whose unlink fails must fail");
		assert_eq!(error.code, "EACCES", "{}", error.message);
		assert!(fs::symlink_metadata(&lock).is_ok(), "the sidecar is gone");
		fs::remove_dir_all(&dir).unwrap();
	}

	#[test]
	fn a_relocation_directory_that_is_a_symbolic_link_fails_the_bind_and_the_removal() {
		let dir = scratch("reloc-link");
		let target = dir.join("target");
		DirBuilder::new().mode(0o700).create(&target).unwrap();
		let relocation = dir.join("omp-reloc");
		symlink(&target, &relocation).unwrap();
		let error = bind_locked_in(relocation.join("b.sock"), &relocation)
			.err()
			.expect("a bind in a relocation directory that is a symbolic link must fail");
		assert_eq!(error.code, "EACCES", "{}", error.message);
		let planted = target.join("r.sock.bind.lock");
		fs::write(&planted, b"kept").unwrap();
		let error = remove_bind_lock_in(&relocation.join("r.sock"), &relocation)
			.expect_err("a removal in a relocation directory that is a symbolic link must fail");
		assert_eq!(error.code, "EACCES", "{}", error.message);
		assert_eq!(fs::read(&planted).unwrap(), b"kept");
		let mut names: Vec<_> = fs::read_dir(&target)
			.unwrap()
			.map(|entry| entry.unwrap().file_name())
			.collect();
		names.sort();
		assert_eq!(names, vec![std::ffi::OsString::from("r.sock.bind.lock")]);
		fs::remove_dir_all(&dir).unwrap();
	}

	#[test]
	fn a_relocation_directory_that_is_a_file_fails_the_bind_and_the_removal() {
		let dir = scratch("reloc-file");
		let relocation = dir.join("omp-reloc");
		fs::write(&relocation, b"not a directory").unwrap();
		let error = bind_locked_in(relocation.join("b.sock"), &relocation)
			.err()
			.expect("a bind in a relocation directory that is a file must fail");
		assert_eq!(error.code, "EACCES", "{}", error.message);
		let error = remove_bind_lock_in(&relocation.join("r.sock"), &relocation)
			.expect_err("a removal in a relocation directory that is a file must fail");
		assert_eq!(error.code, "EACCES", "{}", error.message);
		fs::remove_dir_all(&dir).unwrap();
	}

	#[test]
	fn a_relocation_directory_open_to_others_is_made_private_and_an_absent_one_is_not_made() {
		let dir = scratch("reloc-mode");
		let relocation = dir.join("omp-reloc");
		DirBuilder::new().mode(0o755).create(&relocation).unwrap();
		fs::set_permissions(&relocation, Permissions::from_mode(0o755)).unwrap();
		assert!(
			open_private_dir(&relocation, euid(), false)
				.unwrap()
				.is_some()
		);
		assert_eq!(fs::symlink_metadata(&relocation).unwrap().mode() & 0o777, 0o700);
		let absent = dir.join("absent");
		assert!(
			!remove_bind_lock_in(&absent.join("r.sock"), &absent)
				.unwrap_or_else(|error| panic!("{}: {}", error.code, error.message))
		);
		assert!(fs::symlink_metadata(&absent).is_err(), "a removal made the relocation directory");
		fs::remove_dir_all(&dir).unwrap();
	}
}
