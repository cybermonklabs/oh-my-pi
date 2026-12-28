//! Native primitives of the session journal namespace.
//!
//! - A gate per physical directory. A directory opened by handle carries its
//!   own identity (volume and file ID), and its gate is a lock on that handle
//!   (Unix `flock`) or a `Global\` name keyed by that identity (Windows). Two
//!   spellings of one directory therefore take one gate.
//! - A rename that never replaces its target.
//! - A long lease on an existing record file, with a probe that never takes it.
//! - The provisioning state of the per-account reservation anchor.
//!
//! The TypeScript module `session/journal-ns` builds the publication protocol
//! on these; nothing here decides policy.

use std::{io, path::Path};

use napi::{Env, Error, JsError, Result};
use napi_derive::napi;

#[cfg(unix)]
mod unix;
#[cfg(target_os = "windows")]
mod windows;

#[cfg(unix)]
use unix as platform;
#[cfg(target_os = "windows")]
use windows as platform;

#[cfg(test)]
mod tests;

/// Errno-style name for `error`.
fn error_code(error: &io::Error) -> &'static str {
	if let Some(code) = error.raw_os_error().and_then(platform::os_error_code) {
		return code;
	}
	match error.kind() {
		io::ErrorKind::NotFound => "ENOENT",
		io::ErrorKind::PermissionDenied => "EACCES",
		io::ErrorKind::AlreadyExists => "EEXIST",
		io::ErrorKind::Unsupported => "ENOTSUP",
		io::ErrorKind::InvalidInput => "EINVAL",
		io::ErrorKind::NotADirectory => "ENOTDIR",
		io::ErrorKind::IsADirectory => "EISDIR",
		io::ErrorKind::CrossesDevices => "EXDEV",
		_ => "EIO",
	}
}

/// JS `Error` whose `code` property is the errno-style name of `error`.
fn js_error(env: &Env, error: &io::Error, context: &str) -> Error {
	Error::from(
		JsError::from(Error::new(error_code(error), format!("{context}: {error}")))
			.into_unknown(*env),
	)
}

/// What a path names, as `nsIdentity` reports it.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(crate) enum EntryKind {
	File,
	Directory,
	Symlink,
	Other,
}

impl EntryKind {
	const fn as_str(self) -> &'static str {
		match self {
			Self::File => "file",
			Self::Directory => "directory",
			Self::Symlink => "symlink",
			Self::Other => "other",
		}
	}
}

/// Identity of one filesystem entry.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(crate) struct Identity {
	pub volume:  u64,
	pub file_id: u64,
	pub kind:    EntryKind,
	pub nlink:   u64,
	pub size:    u64,
}

/// Lease probe result.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(crate) enum Probe {
	Held,
	Free,
	Absent,
}

/// Reservation anchor state.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(crate) enum AnchorState {
	Ok,
	Missing,
	WrongOwner,
	InsecureMode,
	Unsupported,
}

impl AnchorState {
	const fn as_str(self) -> &'static str {
		match self {
			Self::Ok => "ok",
			Self::Missing => "missing",
			Self::WrongOwner => "wrong-owner",
			Self::InsecureMode => "insecure-mode",
			Self::Unsupported => "unsupported",
		}
	}
}

/// A directory opened by handle.
///
/// Identity comes from the handle, so every spelling of one physical directory
/// (a link, a relative path, another case on a folding volume) reports the
/// same identity and contends for one gate.
#[napi(js_name = "NsDirectory")]
pub struct NsDirectory {
	inner:   Option<platform::Directory>,
	volume:  String,
	file_id: String,
}

#[napi]
impl NsDirectory {
	/// Open `path`, following symlinks in every component. Throws an Error
	/// with `code` ENOTDIR, ENOENT, EACCES, ….
	#[napi(factory)]
	pub fn open(env: &Env, path: String) -> Result<Self> {
		let inner = platform::Directory::open(Path::new(&path))
			.map_err(|error| js_error(env, &error, &format!("open directory {path}")))?;
		let (volume, file_id) = inner.identity();
		Ok(Self { inner: Some(inner), volume: volume.to_string(), file_id: file_id.to_string() })
	}

	/// Decimal volume identity; equals `String(fs.statSync(path, {bigint:
	/// true}).dev)`.
	#[napi(getter)]
	pub fn volume(&self) -> String {
		self.volume.clone()
	}

	/// Decimal file identity; equals `String(fs.statSync(path, {bigint:
	/// true}).ino)`.
	#[napi(getter)]
	pub fn file_id(&self) -> String {
		self.file_id.clone()
	}

	/// Take the directory's gate without waiting. `true` = acquired, `false` =
	/// contention. Throws with `code` ENOLCK, EOPNOTSUPP or EACCES when the
	/// primitive is unavailable, EBADF after `close()`.
	#[napi]
	pub fn try_lock_gate(&mut self, env: &Env) -> Result<bool> {
		let inner = self.live(env)?;
		inner
			.try_lock()
			.map_err(|error| js_error(env, &error, "take directory gate"))
	}

	/// Release the gate this handle holds; a handle that holds none is a no-op.
	#[napi]
	pub fn unlock_gate(&mut self, env: &Env) -> Result<()> {
		let inner = self.live(env)?;
		inner
			.unlock()
			.map_err(|error| js_error(env, &error, "release directory gate"))
	}

	/// Release the gate (if held) and the handle. Idempotent.
	#[napi]
	pub fn close(&mut self) {
		self.inner = None;
	}
}

impl NsDirectory {
	fn live(&mut self, env: &Env) -> Result<&mut platform::Directory> {
		self.inner.as_mut().ok_or_else(|| closed_error(env))
	}
}

fn closed_error(env: &Env) -> Error {
	Error::from(JsError::from(Error::new("EBADF", "handle is closed")).into_unknown(*env))
}

/// Identity of a path, as `nsIdentity` returns it.
#[napi(object)]
pub struct NsIdentity {
	pub volume:  String,
	pub file_id: String,
	#[napi(ts_type = "\"file\" | \"directory\" | \"symlink\" | \"other\"")]
	pub kind:    String,
	pub nlink:   f64,
	pub size:    f64,
}

/// Identity of `path`; `follow = false` reports a final symlink itself.
/// `null` when nothing is there (including a path through a non-directory).
#[napi(js_name = "nsIdentity")]
#[allow(clippy::cast_precision_loss, reason = "link counts and sizes fit a JS number")]
pub fn ns_identity(env: &Env, path: String, follow: bool) -> Result<Option<NsIdentity>> {
	let identity = platform::identity(Path::new(&path), follow)
		.map_err(|error| js_error(env, &error, &format!("identify {path}")))?;
	Ok(identity.map(|identity| NsIdentity {
		volume:  identity.volume.to_string(),
		file_id: identity.file_id.to_string(),
		kind:    identity.kind.as_str().to_owned(),
		nlink:   identity.nlink as f64,
		size:    identity.size as f64,
	}))
}

/// Rename `from` to `to` without ever replacing `to`.
///
/// Linux `renameat2(RENAME_NOREPLACE)`, macOS `renamex_np(RENAME_EXCL)`,
/// Windows `MoveFileExW` without `MOVEFILE_REPLACE_EXISTING`. Throws with
/// `code` EEXIST when `to` exists (a dangling symlink included), EXDEV across
/// volumes, ENOTSUP when the filesystem lacks the flag.
#[napi(js_name = "nsRenameNoReplace")]
pub fn ns_rename_no_replace(env: &Env, from: String, to: String) -> Result<()> {
	platform::rename_no_replace(Path::new(&from), Path::new(&to))
		.map_err(|error| js_error(env, &error, &format!("rename {from} to {to} without replacing")))
}

/// Long lease on an existing record file.
#[napi(js_name = "NsLease")]
pub struct NsLease {
	inner:   Option<platform::Lease>,
	volume:  String,
	file_id: String,
}

#[napi]
impl NsLease {
	/// Open `path` without creating it and without following a final symlink.
	/// `windowsKey` names the `Global\` mutex on Windows. Throws with `code`
	/// ENOENT, ELOOP, EISDIR, ….
	#[napi(factory)]
	pub fn open_existing(env: &Env, path: String, windows_key: String) -> Result<Self> {
		let inner = platform::Lease::open_existing(Path::new(&path), &windows_key)
			.map_err(|error| js_error(env, &error, &format!("open lease file {path}")))?;
		let (volume, file_id) = inner.identity();
		Ok(Self { inner: Some(inner), volume: volume.to_string(), file_id: file_id.to_string() })
	}

	#[napi(getter)]
	pub fn volume(&self) -> String {
		self.volume.clone()
	}

	#[napi(getter)]
	pub fn file_id(&self) -> String {
		self.file_id.clone()
	}

	/// Linux `F_OFD_SETLK` write lock; other Unix `flock(LOCK_EX|LOCK_NB)`;
	/// Windows `Global\<windowsKey>`. `true` = acquired, `false` = contention.
	#[napi]
	pub fn try_lock(&mut self, env: &Env) -> Result<bool> {
		let inner = self.inner.as_mut().ok_or_else(|| closed_error(env))?;
		inner
			.try_lock()
			.map_err(|error| js_error(env, &error, "take lease"))
	}

	/// Release the lease this handle holds; a handle that holds none is a no-op.
	#[napi]
	pub fn unlock(&mut self, env: &Env) -> Result<()> {
		let inner = self.inner.as_mut().ok_or_else(|| closed_error(env))?;
		inner
			.unlock()
			.map_err(|error| js_error(env, &error, "release lease"))
	}

	/// Release the lease (if held) and the handle. Idempotent.
	#[napi]
	pub fn close(&mut self) {
		self.inner = None;
	}

	/// Observe without taking the lock: Linux `F_OFD_GETLK`, other Unix
	/// `F_GETLK`, Windows a `\BaseNamedObjects` listing. `absent` when no file
	/// is at `path`.
	#[napi(ts_return_type = "\"held\" | \"free\" | \"absent\"")]
	pub fn probe(env: &Env, path: String, windows_key: String) -> Result<String> {
		let probe = platform::probe(Path::new(&path), &windows_key)
			.map_err(|error| js_error(env, &error, &format!("probe lease file {path}")))?;
		Ok(match probe {
			Probe::Held => "held",
			Probe::Free => "free",
			Probe::Absent => "absent",
		}
		.to_owned())
	}
}

/// The reservation anchor and whether it is usable as provisioned.
#[napi(object)]
pub struct NsReservationAnchor {
	pub path:    String,
	pub account: String,
	#[napi(ts_type = "\"ok\" | \"missing\" | \"wrong-owner\" | \"insecure-mode\" | \"unsupported\"")]
	pub state:   String,
}

/// The platform anchor (Linux `/var/lib/omp/session-locks/<uid>`, macOS
/// `/var/db/omp/session-locks/<uid>`, Windows
/// `%ProgramData%\omp\session-locks\<SID>`) and its state. Never creates it.
#[napi(js_name = "nsReservationAnchor")]
pub fn ns_reservation_anchor(env: &Env) -> Result<NsReservationAnchor> {
	let (path, account) = platform::anchor_location()
		.map_err(|error| js_error(env, &error, "locate reservation anchor"))?;
	let state = match &path {
		Some(path) => platform::anchor_state(path, &account)
			.map_err(|error| js_error(env, &error, "inspect reservation anchor"))?,
		None => AnchorState::Unsupported,
	};
	Ok(NsReservationAnchor {
		path: path.map_or_else(String::new, |path| path.to_string_lossy().into_owned()),
		account,
		state: state.as_str().to_owned(),
	})
}
