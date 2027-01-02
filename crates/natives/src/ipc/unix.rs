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
			if peer_uid(&stream).is_ok_and(|uid| uid == euid) {
				return Ok(Stream(stream));
			}
		}
	}
}

/// Effective uid of `stream`'s peer, as the kernel recorded it at connect.
///
/// macOS and iOS: `LOCAL_PEERCRED`, the `xucred` captured at connect, which
/// stays readable after the peer has closed. tokio's `peer_cred` first asks
/// `LOCAL_PEEREPID` for the peer's pid, which XNU refuses with ENOTCONN once
/// the peer is gone, so a peer that wrote and closed before its accept would
/// be dropped with its bytes unread. The pid is not needed here.
#[cfg(any(target_os = "macos", target_os = "ios"))]
fn peer_uid(stream: &UnixStream) -> io::Result<u32> {
	// SAFETY: xucred is plain old data; all-zero is a valid value.
	let mut cred: libc::xucred = unsafe { mem::zeroed() };
	let mut len = mem::size_of::<libc::xucred>() as libc::socklen_t;
	// SAFETY: `cred` is a writable xucred and `len` holds its exact size, as
	// getsockopt(2) reads and writes them; the descriptor is live for the call.
	let status = unsafe {
		libc::getsockopt(
			stream.as_raw_fd(),
			libc::SOL_LOCAL,
			libc::LOCAL_PEERCRED,
			(&raw mut cred).cast::<libc::c_void>(),
			&raw mut len,
		)
	};
	if status != 0 {
		return Err(io::Error::last_os_error());
	}
	if len as usize != mem::size_of::<libc::xucred>() || cred.cr_version != libc::XUCRED_VERSION {
		return Err(io::Error::new(
			io::ErrorKind::InvalidData,
			"unexpected xucred from LOCAL_PEERCRED",
		));
	}
	Ok(cred.cr_uid)
}

/// Effective uid of `stream`'s peer, as the kernel recorded it at connect
/// (Linux: `SO_PEERCRED`, readable after the peer has closed).
#[cfg(not(any(target_os = "macos", target_os = "ios")))]
fn peer_uid(stream: &UnixStream) -> io::Result<u32> {
	stream.peer_cred().map(|cred| cred.uid())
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
	bind_locked_with(path, relocation, || {})
}

/// [`bind_locked_in`] that runs `after_bind` right after the bind, before this
/// binder reads the socket's identity and listens, so a test can act in the
/// window where a connect is refused.
fn bind_locked_with(
	path: PathBuf,
	relocation: &Path,
	after_bind: impl FnOnce(),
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
	after_bind();
	let meta = fs::symlink_metadata(&path)
		.map_err(|error| IpcError::io(&error, &format!("stat {display}")))?;
	let bound = Bound { path, dev: meta.dev(), ino: meta.ino() };
	// The lock kept other binders out only while the path named the locked
	// file. A rename or removal of the sidecar since `acquire` let another
	// binder lock a new file, find this socket not yet listening, remove it
	// and bind its own, maybe before `bound` was read, so `bound` can name that
	// binder's socket. A bind that ends here therefore unlinks its socket only
	// while the path still names the locked file, and otherwise leaves the
	// path as it is: a socket of this bind left there is stale, and the next
	// bind of the path, or a listing that prunes, removes it.
	let undo = |bound: Bound| {
		if matches!(lock.names_held(), Ok(true)) {
			release(bound);
		}
	};
	// SAFETY: `socket` is a bound AF_UNIX stream socket owned by this frame.
	if unsafe { libc::listen(socket.as_raw_fd(), BACKLOG) } != 0 {
		let error = io::Error::last_os_error();
		undo(bound);
		return Err(IpcError::io(&error, &format!("listen {display}")));
	}
	let listener = std::os::unix::net::UnixListener::from(socket);
	if let Err(error) = listener.set_nonblocking(true) {
		undo(bound);
		return Err(IpcError::io(&error, "set listener nonblocking"));
	}
	// With the sidecar renamed or removed, this listener may answer on nothing:
	// the bind is undone, and the listener closes as this returns.
	match lock.names_held() {
		Ok(true) => {},
		Ok(false) => {
			return Err(IpcError::new(
				"EAGAIN",
				format!(
					"{} was renamed or removed while this bind held its lock; the bind is undone",
					lock.path.display()
				),
			));
		},
		Err(error) => return Err(IpcError::io(&error, "stat bind sidecar")),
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
/// followed nor removed. A removal first checks that the path still names the
/// locked file, and leaves the file the path names otherwise; between that
/// check and the unlink a rename can still swap the file (no call unlinks by
/// inode).
struct BindLock {
	path:    PathBuf,
	/// Device and inode of the locked file.
	held:    (u64, u64),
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
					return Ok(Some(Self { path, held: identity, removed: false, _file: file }));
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
	/// Whether the path still names the locked file.
	fn names_held(&self) -> io::Result<bool> {
		match named_identity(&self.path) {
			Ok(identity) => Ok(identity == self.held),
			Err(error) if error.kind() == io::ErrorKind::NotFound => Ok(false),
			Err(error) => Err(error),
		}
	}

	/// Remove the sidecar while the lock is still held, then release the lock.
	/// Unlike `drop`, which a bind uses and which ignores the outcome, this
	/// reports a removal that failed. False, and nothing removed, when the path
	/// no longer names the locked file.
	fn remove(mut self) -> io::Result<bool> {
		self.removed = true;
		if !self.names_held()? {
			return Ok(false);
		}
		fs::remove_file(&self.path).map(|()| true)
	}
}

impl Drop for BindLock {
	fn drop(&mut self) {
		// Runs before `_file` closes: the file goes while this binder still holds
		// its lock, so a binder that locks it later sees it removed and opens the
		// path again. A file the path names that is not the locked one belongs to
		// another binder and stays. A failed unlink leaves the file; the next
		// bind of the path locks and reuses it, and `remove_bind_lock` removes
		// it.
		if !self.removed && self.names_held().unwrap_or(false) {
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
/// (a bind of that path in progress) or when the path came to name another
/// file while this held the lock; with the error of the unlink when the file
/// stays; and, as `listen` does, with EACCES when the socket is in the shared
/// relocation directory, by any spelling of its path ([`names_relocation`]),
/// and that is not a directory this user owns ([`open_private_dir`]).
pub fn remove_bind_lock(socket: &Path) -> Result<bool, IpcError> {
	remove_bind_lock_in(socket, Path::new(&endpoint::relocation_dir(euid())))
}

/// [`remove_bind_lock`] with `relocation` as the shared relocation directory,
/// so a test can give a directory of its own.
fn remove_bind_lock_in(socket: &Path, relocation: &Path) -> Result<bool, IpcError> {
	if socket_parent(socket).is_some_and(|parent| names_relocation(parent, relocation))
		&& open_private_dir(relocation, euid(), false)?.is_none()
	{
		return Ok(false);
	}
	let path = bind_lock_path(socket);
	let Some(lock) = BindLock::acquire_with(path.clone(), false, LockWait::Try, named_identity)?
	else {
		return Ok(false);
	};
	let removed = lock
		.remove()
		.map_err(|error| IpcError::io(&error, &format!("remove {}", path.display())))?;
	if !removed {
		return Err(IpcError::new(
			"EBUSY",
			format!("{} was renamed or replaced while this held its lock", path.display()),
		));
	}
	Ok(true)
}

/// Whether `parent`, as the kernel resolves it, is the shared relocation
/// directory `relocation`, so that the checks of [`open_private_dir`] apply to
/// every spelling of it, such as `/tmp/x/../omp-<euid>` or `.`: the same
/// spelling; or the same last name in a directory that resolves to the
/// relocation directory's parent, which holds when the relocation directory is
/// absent or a link; or a directory with the same device and inode.
fn names_relocation(parent: &Path, relocation: &Path) -> bool {
	if parent == relocation {
		return true;
	}
	let same_entry =
		match (parent.file_name(), parent.parent(), relocation.file_name(), relocation.parent()) {
			(Some(name), Some(dir), Some(want), Some(want_dir)) if name == want => {
				let dir = if dir.as_os_str().is_empty() {
					Path::new(".")
				} else {
					dir
				};
				matches!((fs::canonicalize(dir), fs::canonicalize(want_dir)), (Ok(a), Ok(b)) if a == b)
			},
			_ => false,
		};
	same_entry
		|| matches!(
			(fs::metadata(parent), fs::metadata(relocation)),
			(Ok(a), Ok(b)) if a.dev() == b.dev() && a.ino() == b.ino()
		)
}

#[cfg(test)]
#[path = "unix_bind_lock_tests.rs"]
mod bind_lock_tests;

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

/// The directory that holds the socket at `path`, as [`names_relocation`]
/// takes it: `.` for a bare name such as `s.sock`, which the kernel binds in
/// the working directory.
fn socket_parent(path: &Path) -> Option<&Path> {
	path.parent().map(|parent| {
		if parent.as_os_str().is_empty() {
			Path::new(".")
		} else {
			parent
		}
	})
}

/// Make sure the socket's parent directory exists (0700 when created). The
/// shared relocation directory `relocation`, by any spelling of the parent
/// ([`names_relocation`]), the working directory of a bare name included,
/// must pass [`open_private_dir`].
fn prepare_parent(path: &Path, relocation: &Path) -> Result<(), IpcError> {
	let Some(parent) = socket_parent(path) else {
		return Ok(());
	};
	if names_relocation(parent, relocation) {
		open_private_dir(relocation, euid(), true)?;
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
	let uid = peer_uid(&stream).map_err(|error| IpcError::io(&error, "read peer credentials"))?;
	let euid = euid();
	if uid != euid {
		return Err(IpcError::new(
			"EACCES",
			format!("{endpoint} is served by uid {uid}, expected {euid}"),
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

	/// Read no further than the end of one length-prefixed frame.
	pub fn try_read(&self, buf: &mut [u8]) -> io::Result<usize> {
		self.0.try_read(buf)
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
	use std::{io::Write as _, os::unix::net::UnixListener as StdUnixListener};

	use super::*;

	/// A [`Listener`] on a new socket named for `name`, and the socket's path.
	fn listener(name: &str) -> (Listener, PathBuf) {
		let path = std::env::temp_dir().join(format!("omp-ipc-{name}-{}.sock", std::process::id()));
		let _ = fs::remove_file(&path);
		let std_listener = StdUnixListener::bind(&path).expect("bind");
		std_listener.set_nonblocking(true).expect("nonblocking");
		let listener = UnixListener::from_std(std_listener).expect("register with tokio");
		(Listener(listener), path)
	}

	/// The control: a peer of this user that keeps its connection open is
	/// accepted.
	#[tokio::test]
	async fn accepts_a_peer_that_stays_connected() {
		let (mut listener, path) = listener("open-peer");
		let mut peer = StdUnixStream::connect(&path).expect("connect");
		peer.write_all(b"line\n").expect("write");
		let accepted = tokio::time::timeout(Duration::from_secs(2), listener.accept()).await;
		let _ = fs::remove_file(&path);
		assert!(matches!(accepted, Ok(Ok(_))), "the peer was not accepted within 2 s");
		drop(peer);
	}

	/// A peer of this user that wrote and closed before its accept is accepted,
	/// not dropped. On macOS tokio's `peer_cred` asks `LOCAL_PEEREPID` first,
	/// which XNU refuses with ENOTCONN once the peer has closed.
	#[tokio::test]
	async fn accepts_a_peer_that_wrote_and_closed_before_its_accept() {
		let (mut listener, path) = listener("closed-peer");
		let mut peer = StdUnixStream::connect(&path).expect("connect");
		peer.write_all(b"line\n").expect("write");
		drop(peer);
		let accepted = tokio::time::timeout(Duration::from_secs(2), listener.accept()).await;
		let _ = fs::remove_file(&path);
		assert!(
			matches!(accepted, Ok(Ok(_))),
			"the peer that wrote and closed was not accepted within 2 s"
		);
	}
}
