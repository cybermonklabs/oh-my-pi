//! The [`Fs`] (async) and [`BlockingFs`] (sync) facades.
//!
//! Every operation routes its path first: descriptor overlays
//! ([`Fs::mount_file`]) win, then host paths go straight to `std`/libc
//! (no futures, no boxing) when there is no provider or the provider declares
//! them [`FileSystem::is_native_local`], and everything else is awaited on
//! the provider. A URL reaching a facade without a provider is `NotFound`;
//! it is never resolved against the process working directory.

use std::{
	borrow::Cow,
	ffi::{OsStr, OsString},
	fmt,
	hash::{BuildHasher, Hasher, RandomState},
	io::{self, Seek, SeekFrom},
	path::{Path, PathBuf},
	sync::{
		Arc,
		atomic::{AtomicU64, Ordering},
	},
	time::{SystemTime, UNIX_EPOCH},
};

use tokio::runtime::Handle;
use tokio_util::sync::CancellationToken;

use crate::{
	changes::{ChangeCollector, ChangeGuard, ChangeSink, Changes, FileAccess},
	dir::{EntryBinding, ReadDir},
	dir_handle::DirHandle,
	error::{
		already_exists, invalid_argument, no_provider, not_a_directory, not_permitted,
		permission_denied, unsupported,
	},
	file::{COPY_CHUNK, File},
	metadata::Metadata,
	mutation::NativeMutations,
	native,
	options::{CanonicalizeOptions, DirOptions, OpenOptions, TempOptions},
	path::{is_virtual_path, join_path},
	pool::{Access, Pool},
	provider::FileSystem,
	read_policy::NativeReads,
	runtime::{CloseTracker, Scope, block_on, offload},
	types::{FileId, FileTime, NodeKind, Permissions, StatFs, SymlinkKind},
};
#[cfg(unix)]
use crate::{
	fifo::{FifoName, FifoOpen, FifoPin},
	file::POLL_SLICE,
};

/// A path pinned to an already-open file (`/dev/stdin`, `/dev/fd/N`, ...).
struct Mount {
	path: PathBuf,
	file: File,
}

enum Route<'a> {
	Native,
	Provider(&'a Arc<dyn FileSystem>),
	Mounted(&'a File),
}

enum PairRoute<'a> {
	Native,
	Provider(&'a Arc<dyn FileSystem>),
}

/// Cloneable asynchronous filesystem; the default is the host filesystem.
///
/// Clones, [`Fs::blocking`] views, [`Fs::with_cancellation`] views, and
/// [`Fs::mount_file`] overlays share one provider and one close tracker.
#[derive(Clone, Default)]
pub struct Fs {
	provider: Option<Arc<dyn FileSystem>>,
	mounts:   Option<Arc<Vec<Arc<Mount>>>>,
	scope:    Scope,
}

impl fmt::Debug for Fs {
	fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
		let mounts: Vec<&Path> = self
			.mounts
			.iter()
			.flat_map(|mounts| mounts.iter())
			.map(|m| m.path.as_path())
			.collect();
		f.debug_struct("Fs")
			.field("provider", &self.provider)
			.field("mounts", &mounts)
			.field("cancellable", &self.scope.cancel.is_some())
			.finish()
	}
}

/// Synchronous twin of [`Fs`] for blocking workers and foreign threads.
///
/// Host operations are direct syscalls; provider operations are driven to
/// completion on the calling thread (see the crate docs for the threading
/// contract). Never call provider-backed operations from a current-thread
/// runtime's own thread.
#[derive(Clone, Default)]
pub struct BlockingFs {
	fs:      Fs,
	runtime: Option<Handle>,
}

impl fmt::Debug for BlockingFs {
	fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
		f.debug_tuple("BlockingFs").field(&self.fs).finish()
	}
}

const TEMP_ATTEMPTS: u32 = 1 << 16;

fn random_name(len: usize) -> String {
	const ALPHABET: &[u8; 62] = b"ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789";
	static COUNTER: AtomicU64 = AtomicU64::new(0);
	let state = RandomState::new();
	let mut out = String::with_capacity(len);
	let (mut word, mut left) = (0u64, 0u32);
	while out.len() < len {
		if left == 0 {
			let mut hasher = state.build_hasher();
			hasher.write_u64(COUNTER.fetch_add(1, Ordering::Relaxed));
			hasher.write_u128(
				SystemTime::now()
					.duration_since(UNIX_EPOCH)
					.map_or(0, |d| d.as_nanos()),
			);
			hasher.write_u32(std::process::id());
			word = hasher.finish();
			left = 10;
		}
		out.push(ALPHABET[(word % 62) as usize] as char);
		word /= 62;
		left -= 1;
	}
	out
}

fn temp_file_options(options: &TempOptions) -> OpenOptions {
	let mut open = OpenOptions::new();
	open
		.read(true)
		.write(true)
		.create_new(true)
		.mode(options.get_mode().unwrap_or(0o600));
	open
}

fn temp_dir_options(options: &TempOptions) -> DirOptions {
	DirOptions::new().mode(options.get_mode().unwrap_or(0o700))
}

/// The facade's creation mask where it applies: Unix host creations. Windows
/// creation modes merely toggle the read-only attribute, which a umask must
/// never reach.
fn host_mask(scope: &Scope) -> Option<u32> {
	scope.creation_mask.filter(|_| cfg!(unix))
}

/// What opening a file with `options` does to it.
const fn open_access(options: &OpenOptions) -> FileAccess {
	#[cfg(unix)]
	let custom_truncates = options.get_custom_flags() & libc::O_TRUNC != 0;
	#[cfg(not(unix))]
	let custom_truncates = false;
	if options.is_writable() || creates(options) || options.is_truncate() || custom_truncates {
		FileAccess::Write
	} else {
		FileAccess::Read
	}
}

/// Tells `scope`'s sink of `access` to `path` where `route` reaches a file
/// system (a host path or a provider's); a descriptor overlay is the
/// caller's own stream, not a file it touched.
fn note_routed(scope: &Scope, route: &Route<'_>, access: FileAccess, path: &Path) {
	if !matches!(route, Route::Mounted(_)) {
		scope.changes.accessed(access, Some(path));
	}
}

/// Whether an open creates a missing file: through `create` or
/// `create_new`, and on Unix through `O_CREAT` among its custom flags, which
/// the kernel honours alike. The kernel checks such an open of an existing
/// FIFO against the directory its name is in (`fs.protected_fifos` in a
/// sticky directory, which `may_create_in_sticky` reads only under
/// `O_CREAT`); a walk through `/proc/self/fd/N` ends in `/proc/self/fd`,
/// which is never sticky. So a pinned FIFO's helper runs such an open by
/// name with the caller's own options, but for a write's `O_TRUNC`, which it
/// applies itself ([`by_name_options`], [`FifoOpen`]). The checks of other
/// flags hold through the magic link (the write permission `O_TRUNC` asks,
/// from the flags alone; `EEXIST` needs `O_CREAT`), so every other open
/// reopens the pin.
pub(crate) const fn creates(options: &OpenOptions) -> bool {
	#[cfg(unix)]
	let custom = options.get_custom_flags() & libc::O_CREAT != 0;
	#[cfg(not(unix))]
	let custom = false;
	options.is_create() || options.is_create_new() || custom
}

/// Opens a host path under the facade's creation mask: a file the open
/// creates gets exactly its requested mode (`0o666` by default) less the
/// mask. The mask replaces the process umask, which the kernel still applies
/// on creation, so the new file's mode is set again afterwards: a looser mask
/// (`umask 000`) must keep the bits the process umask clears.
fn native_open(scope: &Scope, path: &Path, options: &OpenOptions) -> io::Result<File> {
	native_open_target(scope, &NativeTarget::Path(Cow::Borrowed(path)), options)
}

fn native_open_target(
	scope: &Scope,
	target: &NativeTarget<'_>,
	options: &OpenOptions,
) -> io::Result<File> {
	let path = target.display();
	if open_access(options) == FileAccess::Write {
		scope.touch(path);
	}
	let Some(mask) = host_mask(scope) else {
		return target.open(options);
	};
	if !creates(options) {
		return target.open(options);
	}
	let mode = options.get_mode().unwrap_or(0o666) & !mask;
	let mut masked = options.clone();
	masked.mode(mode);
	// Only an exclusive create proves the file is new; an existing file keeps
	// its mode. On Unix it is asked for as `O_CREAT | O_EXCL`, which a
	// read-only open may carry too (`create_new` needs write access).
	let mut exclusive = masked.clone();
	#[cfg(unix)]
	exclusive.custom_flags(exclusive.get_custom_flags() | libc::O_CREAT | libc::O_EXCL);
	#[cfg(not(unix))]
	exclusive.create_new(true);
	match target.open(&exclusive) {
		Ok(file) => {
			// Best effort: without it the file keeps the stricter mode the
			// process umask left.
			let _ = file.set_permissions(Permissions::from_mode(mode));
			Ok(file)
		},
		// An exclusive open (`create_new`, `O_EXCL`) is refused again here.
		Err(err) if err.kind() == io::ErrorKind::AlreadyExists => target.open(&masked),
		Err(err) => Err(err),
	}
}

/// A native lookup and its diagnostic spelling. An fd-relative lookup never
/// treats the diagnostic path as authority, including after a parent rename.
#[derive(Clone)]
enum NativeTarget<'a> {
	Path(Cow<'a, Path>),
	#[cfg(unix)]
	At {
		location: native::AtPath,
		display:  Cow<'a, Path>,
	},
}

impl NativeTarget<'_> {
	fn display(&self) -> &Path {
		match self {
			Self::Path(path) => path,
			#[cfg(unix)]
			Self::At { display, .. } => display,
		}
	}

	fn open(&self, options: &OpenOptions) -> io::Result<File> {
		match self {
			Self::Path(path) => native::open(path, options),
			#[cfg(unix)]
			Self::At { location, .. } => location.open(options).map(File::from),
		}
	}

	fn find(&self, pool: &Pool) -> Option<Arc<crate::pool::Description>> {
		match self {
			Self::Path(path) => pool.find(path),
			#[cfg(unix)]
			Self::At { location, display } => pool.find_at(display, location),
		}
	}

	#[cfg(unix)]
	fn owned(&self) -> NativeTarget<'static> {
		match self {
			Self::Path(path) => NativeTarget::Path(Cow::Owned(path.to_path_buf())),
			Self::At { location, display } => NativeTarget::At {
				location: location.clone(),
				display:  Cow::Owned(display.to_path_buf()),
			},
		}
	}

	#[cfg(unix)]
	fn fifo_and_poll(&self) -> Option<(bool, Option<bool>)> {
		use std::os::unix::fs::FileTypeExt as _;
		match self {
			Self::Path(path) => {
				let metadata = std::fs::metadata(path).ok()?;
				Some((metadata.file_type().is_fifo(), Some(crate::reads_can_block(&metadata))))
			},
			Self::At { location, .. } => Some((location.stamp()?.is_fifo(), None)),
		}
	}

	/// Pins the FIFO the target names ([`FifoPin`]), following a final
	/// symlink only with `follow`; `None` when it is gone, or no FIFO, by
	/// then.
	#[cfg(unix)]
	fn pin_fifo(&self, follow: bool) -> Option<FifoPin> {
		use std::os::{fd::AsRawFd as _, unix::ffi::OsStrExt as _};
		match self {
			Self::Path(path) => std::ffi::CString::new(path.as_os_str().as_bytes())
				.ok()
				.and_then(|path| FifoPin::at(libc::AT_FDCWD, &path, follow).ok().flatten()),
			Self::At { location, .. } => FifoPin::at(location.dir.as_raw_fd(), &location.name, follow)
				.ok()
				.flatten(),
		}
	}

	/// The name a FIFO open of the target goes by ([`FifoName`]): its path, or
	/// its entry of the retained directory, through a duplicate of the
	/// directory's descriptor that the open keeps until it and its helper
	/// end.
	#[cfg(unix)]
	fn fifo_name(&self, follow: bool) -> io::Result<FifoName> {
		match self {
			Self::Path(path) => Ok(FifoName::Path { path: path.to_path_buf(), follow }),
			Self::At { location, .. } => {
				Ok(FifoName::At { dir: location.dir.try_clone()?, name: location.name.clone(), follow })
			},
		}
	}
}

enum Reused {
	Ready(File),
	Reopened { file: File, held: Access },
}

impl Reused {
	fn finish(
		self,
		scope: &Scope,
		pool: &Arc<Pool>,
		target: NativeTarget<'_>,
		access: Access,
	) -> File {
		match self {
			Self::Ready(file) => file,
			Self::Reopened { file, held } => share_native(scope, file, pool, target, held, access),
		}
	}
}

fn share_native(
	scope: &Scope,
	file: File,
	pool: &Arc<Pool>,
	target: NativeTarget<'_>,
	held: Access,
	access: Access,
) -> File {
	match target {
		NativeTarget::Path(path) => {
			let _ = scope;
			file.share(pool, &path, held, access)
		},
		#[cfg(unix)]
		NativeTarget::At { location, display } => match file.into_native() {
			Ok(file) => match pool.adopt_at(file, &display, held, location) {
				Ok(pooled) => File::pooled(pooled, access, scope.cancel.clone()),
				Err(file) => File::from(file).bind(scope),
			},
			Err(file) => file,
		},
	}
}

#[cfg(unix)]
fn bind_typed(file: File, token: CancellationToken, poll: Option<bool>) -> File {
	use std::os::fd::AsFd as _;
	let poll = poll.unwrap_or_else(|| {
		file
			.native()
			.is_none_or(|file| crate::fd_reads_can_block(file.as_fd()))
	});
	file.bind_host(token, poll)
}

/// What a host open under a facade does, decided by [`plan_scoped_open`].
enum ScopedOpen {
	/// Open, then bind the file to the scope (see [`File::bind`]).
	Plain,
	/// Open a file whose type is known: `poll` when its reads can block (see
	/// [`crate::reads_can_block`]), so binding it takes no `fstat`.
	#[cfg(unix)]
	Typed { token: CancellationToken, poll: Option<bool> },
	/// Open one end of a FIFO, which waits until the other end connects, so
	/// the wait goes through [`FifoOpen`], which the token can interrupt.
	/// `pin` is the FIFO at the path when the pin was taken, just after the
	/// `stat` ([`FifoPin`]; a FIFO put there in between is the one pinned);
	/// `None` when it was gone by then, and the open then has no release.
	#[cfg(unix)]
	Fifo { token: CancellationToken, pin: Option<FifoPin> },
}

/// Under a cancellable scope on Unix, a read-only or write-only open takes
/// one `stat` first. It says whether the file's reads must poll (see
/// [`crate::reads_can_block`]) and whether the open itself can block: a
/// FIFO's open waits for the other end, unless the open never waits on a
/// FIFO it finds ([`fifo_open_waits`]). Without a token, for any other open,
/// or when the `stat` fails, the open is [`ScopedOpen::Plain`]. If the path
/// changes between the `stat` and the open, the file is opened as the `stat`
/// described it.
#[cfg_attr(not(unix), allow(clippy::missing_const_for_fn, reason = "const only off Unix"))]
fn plan_scoped_open(scope: &Scope, path: &Path, options: &OpenOptions) -> ScopedOpen {
	plan_scoped_target(scope, &NativeTarget::Path(Cow::Borrowed(path)), options)
}

#[cfg_attr(not(unix), allow(clippy::missing_const_for_fn, reason = "const only off Unix"))]
fn plan_scoped_target(
	scope: &Scope,
	target: &NativeTarget<'_>,
	options: &OpenOptions,
) -> ScopedOpen {
	#[cfg(unix)]
	if let Some(token) = &scope.cancel
		&& !options.is_create_new()
	{
		match (options.is_read(), options.is_writable()) {
			(true, false) if !options.is_create() => {},
			(false, true) => {},
			_ => return ScopedOpen::Plain,
		}
		let Some((fifo, poll)) = target.fifo_and_poll() else {
			return ScopedOpen::Plain;
		};
		if fifo && fifo_open_waits(options) {
			let follow = options.get_custom_flags() & libc::O_NOFOLLOW == 0;
			return ScopedOpen::Fifo { token: token.clone(), pin: target.pin_fifo(follow) };
		}
		return ScopedOpen::Typed { token: token.clone(), poll };
	}
	#[cfg(not(unix))]
	let _ = (scope, target, options);
	ScopedOpen::Plain
}

/// Serves an open from `pool` when the file it holds for `path` still stands
/// ([`Pool::find`]): as it is when it allows `access`, else opened again for
/// both accesses, which replaces it. `None` on a miss, and for an exclusive
/// create, which must reach the filesystem.
fn reuse(
	scope: &Scope,
	pool: &Arc<Pool>,
	target: &NativeTarget<'_>,
	options: &OpenOptions,
	access: Access,
) -> io::Result<Option<Reused>> {
	if options.is_create_new() {
		return Ok(None);
	}
	let Some(pooled) = target.find(pool) else {
		return Ok(None);
	};
	if pooled.access().covers(access) {
		if options.is_truncate() {
			pooled.truncate()?;
		}
		return Ok(Some(Reused::Ready(File::pooled(pooled, access, scope.cancel.clone()))));
	}
	let held = pooled.access().union(access);
	let (file, held) = match native_open_target(scope, target, &held.options(options)) {
		Ok(file) => (file, held),
		// A file this process may write but not read, say.
		Err(error) if error.kind() == io::ErrorKind::PermissionDenied => {
			(native_open_target(scope, target, options)?, access)
		},
		Err(error) => return Err(error),
	};
	Ok(Some(Reused::Reopened { file: file.bind(scope), held }))
}

/// Opens a host path for a facade and binds the file to the facade's scope,
/// so its reads observe the scope's cancellation (see [`File`]); in a unit of
/// work, through its pool. For blocking callers; async callers use
/// [`native_open_scoped_async`].
fn native_open_scoped(scope: &Scope, path: &Path, options: &OpenOptions) -> io::Result<File> {
	native_open_scoped_target(scope, NativeTarget::Path(Cow::Borrowed(path)), options, || Ok(()))
}

fn native_open_scoped_target(
	scope: &Scope,
	target: NativeTarget<'_>,
	options: &OpenOptions,
	before_fifo: impl FnOnce() -> io::Result<()>,
) -> io::Result<File> {
	let pooled = scope.pool.as_ref().zip(Access::of(options));
	if let Some((pool, access)) = pooled
		&& let Some(reused) = reuse(scope, pool, &target, options, access)?
	{
		return Ok(reused.finish(scope, pool, target, access));
	}
	let file = match plan_scoped_target(scope, &target, options) {
		#[cfg(unix)]
		ScopedOpen::Typed { token, poll } => {
			bind_typed(native_open_target(scope, &target, options)?, token, poll)
		},
		#[cfg(unix)]
		ScopedOpen::Fifo { token, pin } => {
			before_fifo()?;
			wait_fifo(start_fifo(scope, &target, options, pin, &token)?, &token)?
				.bind_host(token, true)
		},
		ScopedOpen::Plain => native_open_target(scope, &target, options)?.bind(scope),
	};
	#[cfg(not(unix))]
	let _ = before_fifo;
	Ok(match pooled {
		Some((pool, access)) => share_native(scope, file, pool, target, access, access),
		None => file,
	})
}

/// [`native_open_scoped`] for async callers: a FIFO's wait for its other end
/// is awaited, so it never holds the runtime worker that end may need (a
/// background job queued on the same worker, as in `echo hi > f & cat < f`).
#[cfg_attr(
	not(unix),
	allow(clippy::unused_async, reason = "the FIFO wait is awaited only on Unix")
)]
async fn native_open_scoped_async(
	scope: &Scope,
	path: &Path,
	options: &OpenOptions,
	before_fifo: impl FnOnce() -> io::Result<()>,
) -> io::Result<File> {
	let target = NativeTarget::Path(Cow::Borrowed(path));
	let pooled = scope.pool.as_ref().zip(Access::of(options));
	if let Some((pool, access)) = pooled
		&& let Some(reused) = reuse(scope, pool, &target, options, access)?
	{
		return Ok(reused.finish(scope, pool, target, access));
	}
	let file = match plan_scoped_open(scope, path, options) {
		#[cfg(unix)]
		ScopedOpen::Typed { token, poll } => bind_typed(native_open(scope, path, options)?, token, poll),
		#[cfg(unix)]
		ScopedOpen::Fifo { token, pin } => {
			before_fifo()?;
			wait_fifo_async(start_fifo(scope, &target, options, pin, &token)?, &token)
				.await?
				.bind_host(token, true)
		},
		ScopedOpen::Plain => native_open(scope, path, options)?.bind(scope),
	};
	#[cfg(not(unix))]
	let _ = before_fifo;
	Ok(match pooled {
		Some((pool, access)) => file.share(pool, path, access, access),
		None => file,
	})
}

/// Whether an open with `options` waits on a FIFO it finds: a read-only open
/// that creates nothing, or a write-only one, without `O_NONBLOCK`. Not one
/// that never waits on a FIFO: one the plain open refuses before it looks at
/// the entry (`EINVAL`: truncating or creating without write access, or
/// appending with truncation, the combinations `std` refuses), and an
/// exclusive create (`create_new`, or a custom `O_EXCL` with `create` or a
/// custom `O_CREAT`), which fails with `EEXIST` on any entry. Those take the
/// plain open, which gives their error.
#[cfg(unix)]
pub(crate) const fn fifo_open_waits(options: &OpenOptions) -> bool {
	let custom = options.get_custom_flags();
	let creates = options.is_create() || custom & libc::O_CREAT != 0;
	if options.is_create_new()
		|| (creates && custom & libc::O_EXCL != 0)
		|| custom & libc::O_NONBLOCK != 0
	{
		return false;
	}
	let (write, append, truncate) = (options.is_write(), options.is_append(), options.is_truncate());
	if (!write && !append && (truncate || options.is_create())) || (append && truncate) {
		return false;
	}
	options.is_read() != (write || append)
}

/// `options`, which have no `O_CREAT` ([`creates`]), for an open of a pinned
/// FIFO through `/proc/self/fd/N`: without `O_NOFOLLOW`, which would refuse
/// the magic link itself. `O_TRUNC` stays, so the kernel asks the write
/// permission it asks of the plain open.
#[cfg(unix)]
pub(crate) fn reopen_options(options: &OpenOptions) -> OpenOptions {
	debug_assert!(!creates(options), "a creating open goes by name");
	let mut reopen = options.clone();
	reopen.custom_flags(options.get_custom_flags() & !libc::O_NOFOLLOW);
	reopen
}

/// Whether a FIFO's helper applies `O_TRUNC` itself: a write (`write` or
/// `append`) with `truncate` or a custom `O_TRUNC`. Its open of the name
/// leaves `O_TRUNC` out ([`by_name_options`]) and asks the write permission
/// `O_TRUNC` asks anyway; a read-only open keeps `O_TRUNC`, so the kernel
/// still asks that permission of it ([`FifoOpen`]).
#[cfg(unix)]
pub(crate) const fn truncates(options: &OpenOptions) -> bool {
	options.is_writable()
		&& (options.is_truncate() || options.get_custom_flags() & libc::O_TRUNC != 0)
}

/// Whether a FIFO open can be read through the gVisor look helper.
#[cfg(unix)]
pub(crate) const fn reads_only(options: &OpenOptions) -> bool {
	options.is_read() && !options.is_writable()
}

/// `options` for a pinned FIFO's helper's open of the name: without
/// `O_TRUNC` for an open whose helper applies it itself ([`truncates`]).
#[cfg(unix)]
pub(crate) fn by_name_options(options: &OpenOptions) -> OpenOptions {
	let mut by_name = options.clone();
	if truncates(options) {
		by_name
			.truncate(false)
			.custom_flags(options.get_custom_flags() & !libc::O_TRUNC);
	}
	by_name
}

/// Starts opening one end of the FIFO `target` names, pinned as `pin`, on a
/// helper thread (see [`FifoOpen`]), so that the wait for the other end
/// observes `token` and, for async callers, holds no runtime worker. The
/// helper runs the ordinary blocking open, so the open returns exactly when
/// it would without a token: once the other end connects. It opens the pin's
/// `/proc/self/fd/N` with [`reopen_options`], or the target (its path, or its
/// entry of the retained directory) with [`by_name_options`] when the open
/// has `O_CREAT` ([`creates`]) or no `/proc/self/fd/N` reaches the pin. Under
/// gVisor a read-only open ([`reads_only`]) also looks for a writer its helper
/// missed ([`FifoOpen::start_reading`]).
///
/// Once the token fires, the open fails with [`crate::cancelled`], and
/// dropping it releases the helper, so it leaves no end of the FIFO behind
/// (see [`FifoOpen`] for when it cannot). An open that is dropped before it
/// finishes (the job that made it was aborted, its run task was dropped) is
/// released the same way, before what follows the drop (the next command)
/// opens this FIFO.
#[cfg(unix)]
fn start_fifo(
	scope: &Scope,
	target: &NativeTarget<'_>,
	options: &OpenOptions,
	pin: Option<FifoPin>,
	token: &CancellationToken,
) -> io::Result<FifoOpen<File>> {
	if token.is_cancelled() {
		return Err(crate::cancelled());
	}
	let follow = options.get_custom_flags() & libc::O_NOFOLLOW == 0;
	let name = target.fifo_name(follow)?;
	// The helper's open takes its own share of a retained directory, which
	// ends with that open, before its result is delivered: the caller may
	// close the directory for its next open.
	let read_only = reads_only(options);
	let (o_creat, o_trunc) = (creates(options), truncates(options));
	let flags = options.get_custom_flags();
	let (scope, target, options) = (scope.clone(), target.owned(), options.clone());
	let open = move |path: &Path, pinned: bool| {
		if pinned {
			native_open(&scope, path, &reopen_options(&options))
		} else {
			native_open_target(&scope, &target, &by_name_options(&options))
		}
	};
	Ok(if read_only {
		FifoOpen::start_pinned_reading(pin, name, o_creat, flags, open, |end| Ok(File::from(end)))
	} else {
		FifoOpen::start_pinned(pin, name, o_creat, o_trunc, open)
	})
}

/// Waits for a FIFO open on this thread, checking `token` every poll slice.
#[cfg(unix)]
pub(crate) fn wait_fifo(mut open: FifoOpen<File>, token: &CancellationToken) -> io::Result<File> {
	loop {
		if let Some(result) = open.wait_for(POLL_SLICE) {
			return result;
		}
		if token.is_cancelled() {
			return Err(crate::cancelled());
		}
	}
}

/// Awaits a FIFO open or `token`, whichever comes first.
#[cfg(unix)]
pub(crate) async fn wait_fifo_async(
	mut open: FifoOpen<File>,
	token: &CancellationToken,
) -> io::Result<File> {
	tokio::select! {
		biased;
		result = std::future::poll_fn(|cx| open.poll(cx)) => result,
		() = token.cancelled() => Err(crate::cancelled()),
	}
}

/// The FIFO test seams ([`crate::fifo::seam`]), where the facade's tests and
/// the directory handles' tests reach them.
#[cfg(all(test, unix))]
pub(crate) use crate::fifo::seam as fifo_seam;

/// Reads a whole host file. Under a cancellable scope the read goes through
/// [`File`], so it stops when the token fires instead of draining the file
/// (`/dev/zero`, a large sparse file), and in a unit of work through its
/// pool; otherwise it is `std::fs::read`.
fn native_read(scope: &Scope, path: &Path) -> io::Result<Vec<u8>> {
	if scope.cancel.is_none() && scope.pool.is_none() {
		return std::fs::read(path);
	}
	let mut file = native_open_scoped(scope, path, &read_options())?;
	let mut contents = Vec::new();
	io::Read::read_to_end(&mut file, &mut contents)?;
	Ok(contents)
}

/// [`native_read`] for async callers. Under a cancellable scope the read runs
/// off the runtime worker (see [`offload`]): it never yields while it reads
/// (`/dev/zero` never ends) or waits (a FIFO's writer), so on the worker it
/// would hold the very task that cancels it.
async fn native_read_async(scope: &Scope, path: &Path) -> io::Result<Vec<u8>> {
	if scope.cancel.is_none() {
		return native_read(scope, path);
	}
	let (scope, path) = (scope.clone(), path.to_path_buf());
	offload(move || native_read(&scope, &path)).await
}

/// Creates a host directory under the facade's creation mask: each directory
/// it creates gets exactly its requested mode (`0o777` by default) less the
/// mask, set again after creation as in [`native_open`]. Existing ones keep
/// their modes.
fn native_create_dir(
	scope: &Scope,
	path: &Path,
	mode: Option<u32>,
	recursive: bool,
) -> io::Result<()> {
	let Some(mask) = host_mask(scope) else {
		return native::create_dir(path, mode, recursive);
	};
	let mode = mode.unwrap_or(0o777) & !mask;
	if recursive {
		create_dir_all_exact(path, mode)
	} else {
		create_dir_exact(path, mode)
	}
}

/// Creates one directory with exactly `mode`.
fn create_dir_exact(path: &Path, mode: u32) -> io::Result<()> {
	native::create_dir(path, Some(mode), false)?;
	// Best effort, as for files.
	let _ = native::set_permissions(path, Permissions::from_mode(mode));
	Ok(())
}

/// [`create_dir_exact`] for each missing directory up to `path`, walked as
/// `std::fs::create_dir_all` walks them.
fn create_dir_all_exact(path: &Path, mode: u32) -> io::Result<()> {
	if path.is_empty() {
		return Ok(());
	}
	match create_dir_exact(path, mode) {
		Ok(()) => return Ok(()),
		Err(err) if err.kind() == io::ErrorKind::NotFound => {},
		Err(_) if path.is_dir() => return Ok(()),
		Err(err) => return Err(err),
	}
	match path.parent() {
		Some(parent) => create_dir_all_exact(parent, mode)?,
		None => return Err(io::Error::other("failed to create whole tree")),
	}
	match create_dir_exact(path, mode) {
		Ok(()) => Ok(()),
		Err(_) if path.is_dir() => Ok(()),
		Err(err) => Err(err),
	}
}

/// Creates a host node under the facade's creation mask, with exactly its
/// requested mode less the mask, as in [`native_open`].
fn native_make_node(scope: &Scope, path: &Path, kind: NodeKind, mode: u32) -> io::Result<()> {
	let Some(mask) = host_mask(scope) else {
		return native::make_node(path, kind, mode);
	};
	let mode = mode & !mask;
	native::make_node(path, kind, mode)?;
	// Best effort, as for files.
	let _ = native::set_permissions(path, Permissions::from_mode(mode));
	Ok(())
}

fn too_many_temps() -> io::Error {
	io::Error::new(io::ErrorKind::AlreadyExists, "too many temporary files exist")
}

fn into_utf8(bytes: Vec<u8>) -> io::Result<String> {
	String::from_utf8(bytes)
		.map_err(|_| io::Error::new(io::ErrorKind::InvalidData, "stream did not contain valid UTF-8"))
}

fn identity_result(a: io::Result<FileId>, b: io::Result<FileId>) -> io::Result<bool> {
	match (a, b) {
		(Ok(a), Ok(b)) => Ok(a == b),
		(Err(err), _) | (_, Err(err)) if err.kind() == io::ErrorKind::Unsupported => Ok(false),
		(Err(err), _) | (_, Err(err)) => Err(err),
	}
}

fn not_found_is_false(result: io::Result<Metadata>) -> io::Result<bool> {
	match result {
		Ok(_) => Ok(true),
		Err(err) if err.kind() == io::ErrorKind::NotFound => Ok(false),
		Err(err) => Err(err),
	}
}

fn blocks_to_bytes(metadata: &Metadata) -> io::Result<u64> {
	metadata
		.blocks()
		.map(|blocks| blocks * 512)
		.ok_or_else(|| unsupported("allocated size"))
}

// Descriptor overlay semantics: opening re-uses the pinned file (shared
// offset, like `dup`), truncation/append apply to regular files, and
// namespace mutations are refused.

fn mount_open(file: &File, options: &OpenOptions) -> io::Result<File> {
	if options.is_create_new() {
		return Err(already_exists());
	}
	let clone = file.try_clone()?;
	if (options.is_truncate() || options.is_append()) && clone.metadata()?.is_file() {
		if options.is_truncate() && options.is_writable() {
			clone.set_len(0)?;
			(&clone).seek(SeekFrom::Start(0))?;
		}
		if options.is_append() {
			(&clone).seek(SeekFrom::End(0))?;
		}
	}
	Ok(clone)
}

async fn mount_open_async(file: &File, options: &OpenOptions) -> io::Result<File> {
	if options.is_create_new() {
		return Err(already_exists());
	}
	let clone = file.try_clone()?;
	if (options.is_truncate() || options.is_append()) && clone.metadata_async().await?.is_file() {
		if options.is_truncate() && options.is_writable() {
			clone.set_len_async(0).await?;
			clone.seek_async(SeekFrom::Start(0)).await?;
		}
		if options.is_append() {
			clone.seek_async(SeekFrom::End(0)).await?;
		}
	}
	Ok(clone)
}

fn mount_access(execute: bool) -> io::Result<()> {
	if execute {
		Err(permission_denied())
	} else {
		Ok(())
	}
}

fn mount_stat_fs(file: &File) -> io::Result<StatFs> {
	match file.native() {
		Some(native) => native::fstat_fs(native),
		None => Err(unsupported("statfs")),
	}
}

fn read_options() -> OpenOptions {
	let mut options = OpenOptions::new();
	options.read(true);
	options
}

fn create_options() -> OpenOptions {
	let mut options = OpenOptions::new();
	options.write(true).create(true).truncate(true);
	options
}

impl Fs {
	/// Whether a change sink is installed on this facade.
	pub fn has_change_sink(&self) -> bool {
		self.scope.changes.has_sink()
	}

	/// A [`ChangeCollector`] reporting to this facade's sink, for tracers that
	/// observe writes outside the facade; `None` without a sink.
	pub fn change_collector(&self) -> Option<ChangeCollector> {
		self.scope.changes.collector(self.scope.reads)
	}

	/// The host filesystem.
	pub fn native() -> Self {
		Self::default()
	}

	/// A filesystem backed by `provider`.
	pub fn new(provider: Arc<dyn FileSystem>) -> Self {
		Self {
			provider: Some(provider),
			mounts:   None,
			scope:    Scope { closes: Some(Arc::new(CloseTracker::default())), ..Scope::default() },
		}
	}

	/// The same view (cancellation, creation mask, descriptor overlays) over
	/// `provider` in place of this filesystem's own: how a provider layers
	/// over the one it wraps ([`Fs::provider`]).
	pub fn with_provider(&self, provider: Arc<dyn FileSystem>) -> Self {
		let mut fs = self.clone();
		fs.provider = Some(provider);
		// A provider's files close in the background: the view tracks them.
		if fs.scope.closes.is_none() {
			fs.scope.closes = Some(Arc::new(CloseTracker::default()));
		}
		fs
	}

	/// Synchronous view; captures the current tokio runtime (if any) to drive
	/// provider calls from threads outside it.
	pub fn blocking(&self) -> BlockingFs {
		BlockingFs { fs: self.clone(), runtime: Handle::try_current().ok() }
	}

	/// Install a synchronous host-file mutation check. Clones and blocking
	/// views retain it; provider-owned operations do not call it.
	pub fn with_native_mutation_guard(mut self, check: fn(&Path) -> io::Result<()>) -> Self {
		self.scope.mutations.0 = Some(check);
		self
	}

	/// Set the host opener used in the forked child for deferred redirections.
	pub fn with_native_child_open(mut self, open: crate::NativeChildOpen) -> Self {
		self.scope.mutations.1 = Some(open);
		self
	}

	/// Check a leaf relative to the directory that the native syscall uses.
	#[cfg(target_os = "linux")]
	pub fn with_native_at_guard(mut self, check: crate::NativeAtGuard) -> Self {
		self.scope.mutations.2 = Some(check);
		self.scope.reads.check_at = Some(check);
		self
	}

	/// Admission checks for callers performing native filesystem fast paths.
	pub const fn native_mutations(&self) -> NativeMutations {
		self.scope.mutations
	}

	/// Install the host read admission policy. `needed` lets descriptor-relative
	/// callers avoid constructing a path when the policy would allow every read.
	/// Neither callback is invoked for provider-owned operations.
	pub fn with_native_read_guard(
		mut self,
		check: fn(&Path) -> io::Result<()>,
		needed: fn() -> bool,
	) -> Self {
		self.scope.reads.check = Some(check);
		self.scope.reads.needed = Some(needed);
		self
	}

	/// Host read admission for callers that bypass the facade's own opens.
	pub const fn native_reads(&self) -> NativeReads {
		self.scope.reads
	}

	/// No provider is installed.
	pub const fn is_native(&self) -> bool {
		self.provider.is_none()
	}

	pub const fn provider(&self) -> Option<&Arc<dyn FileSystem>> {
		self.provider.as_ref()
	}

	/// Same provider and overlays (cancellation scope is not compared).
	pub fn ptr_eq(&self, other: &Self) -> bool {
		let providers = match (&self.provider, &other.provider) {
			(None, None) => true,
			(Some(a), Some(b)) => std::ptr::addr_eq(Arc::as_ptr(a), Arc::as_ptr(b)),
			_ => false,
		};
		let mounts = match (&self.mounts, &other.mounts) {
			(None, None) => true,
			(Some(a), Some(b)) => Arc::ptr_eq(a, b),
			_ => false,
		};
		providers && mounts
	}

	/// `path` and everything below it are plain host filesystem objects, so
	/// host fast paths (fd traversal, native walkers, mmap) may bypass this
	/// facade. Always `false` for URLs and for descriptor overlays or their
	/// ancestors.
	pub fn is_native_local(&self, path: impl AsRef<Path>) -> bool {
		let path = path.as_ref();
		if self
			.mounts
			.as_ref()
			.is_some_and(|mounts| mounts.iter().any(|mount| mount.path.starts_with(path)))
		{
			return false;
		}
		match &self.provider {
			None => !is_virtual_path(path),
			Some(provider) => provider.is_native_local(path),
		}
	}

	/// A view whose provider operations, data operations on provider files
	/// opened through it, and reads of host files opened through it fail with
	/// [`crate::cancelled`] once `token` is cancelled. Closes are never
	/// cancelled; other host operations are unaffected.
	pub fn with_cancellation(&self, token: CancellationToken) -> Self {
		let mut fs = self.clone();
		fs.scope.cancel = Some(token);
		fs
	}

	/// A view whose host file, directory, and node creations get exactly
	/// their requested mode less `mask`, as if `mask` were the process umask,
	/// so a shell can scope its `umask` to itself; `None` leaves creations to
	/// the process umask. The kernel still applies the process umask, so each
	/// new entry's mode is set again after it is created. Unix only; providers
	/// and other platforms ignore it.
	pub fn with_creation_mask(&self, mask: Option<u32>) -> Self {
		let mut fs = self.clone();
		fs.scope.creation_mask = mask;
		fs
	}

	/// The mask set by [`Fs::with_creation_mask`].
	pub const fn creation_mask(&self) -> Option<u32> {
		self.scope.creation_mask
	}

	/// A view whose [`Fs::begin_changes`] views report the host files they
	/// change to `sink`; see [`ChangeSink`]. Provider paths and descriptor
	/// overlays are never reported.
	pub fn with_change_sink(&self, sink: Arc<dyn ChangeSink>) -> Self {
		let mut fs = self.clone();
		fs.scope.changes = Changes::to(sink);
		fs
	}

	/// A view for one unit of work (a command): the host files created,
	/// written, renamed or removed through it and its clones are compared
	/// with what they held before, and the ones that differ are reported to
	/// the installed [`ChangeSink`] once the last clone is dropped.
	///
	/// On Unix the regular host files opened through the view stay open
	/// while it lives (the latest 32), and opening one again reuses it for
	/// the cost of a `stat`. Each open still keeps its own position and
	/// access; see [`File::native`] for the descriptor of such a file. A
	/// file removed or renamed over through the view (or declared with
	/// [`Fs::note_change`]) is let go of at once.
	pub fn begin_changes(&self) -> Self {
		let mut fs = self.clone();
		fs.scope.changes = self.scope.changes.begin(self.scope.reads);
		fs.scope.pool = cfg!(unix).then(Arc::default);
		fs
	}

	/// Declares that the caller is about to change host `path` without this
	/// facade (a descriptor-relative unlink, a clone by path, an open of its
	/// own), so the change is reported like one made through it. A directory
	/// stands for every file below it.
	pub fn note_change(&self, path: impl AsRef<Path>) {
		let path = path.as_ref();
		if matches!(self.route(path), Ok(Route::Native)) {
			self.scope.touch(path);
		}
	}

	/// [`Fs::note_change`] as a unit of work of its own, for a change that
	/// outlives the caller's view (a file the caller opens itself and hands
	/// on): what host `path` holds now is compared with what it holds once
	/// the guard and its clones are dropped. `None` when nothing would be
	/// reported: no sink is installed, it refuses the path, or the path is
	/// not a host path.
	pub fn changing(&self, path: impl AsRef<Path>) -> Option<ChangeGuard> {
		let path = path.as_ref();
		matches!(self.route(path), Ok(Route::Native))
			.then(|| {
				self.scope.release(path);
				self.scope.changes.guard(path, self.scope.reads)
			})
			.flatten()
	}

	/// Declares `access` the caller makes without this facade (a host fast
	/// path reading files itself, a program launch: `path` `None`), so the
	/// installed [`ChangeSink`] hears of it as of one made through it
	/// ([`ChangeSink::accessed`]). Nothing without a sink.
	pub fn note_access(&self, access: FileAccess, path: Option<&Path>) {
		self.scope.changes.accessed(access, path);
	}

	/// The same filesystem without cancellation, for deleting the caller's
	/// own temporary artifacts in `Drop`/error paths after a cancelled run.
	/// Providers may substitute a cleanup view ([`FileSystem::for_cleanup`]).
	pub fn for_cleanup(&self) -> Self {
		let mut fs = self.clone();
		fs.scope.cancel = None;
		if let Some(cleanup) = self
			.provider
			.as_ref()
			.and_then(|provider| provider.for_cleanup())
		{
			fs.provider = Some(cleanup);
		}
		fs
	}

	/// A view in which `path` names `file` itself (descriptor overlay), e.g.
	/// `/dev/stdin` for a provider-backed stdin. Opening the path re-uses the
	/// file (shared offset), metadata comes from the file, timestamps and
	/// permissions apply to it, and namespace mutations fail with `EPERM`.
	pub fn mount_file(&self, path: impl Into<PathBuf>, file: File) -> Self {
		let path = path.into();
		let mut mounts: Vec<Arc<Mount>> = self
			.mounts
			.iter()
			.flat_map(|mounts| mounts.iter())
			.filter(|mount| mount.path != path)
			.cloned()
			.collect();
		mounts.push(Arc::new(Mount { path, file }));
		let mut fs = self.clone();
		fs.mounts = Some(Arc::new(mounts));
		fs
	}

	/// Waits for background closes of provider files that were dropped
	/// without [`File::close`], returning the first close error.
	pub async fn drain_closes(&self) -> io::Result<()> {
		match &self.scope.closes {
			Some(closes) => closes.drain().await,
			None => Ok(()),
		}
	}

	fn mounted(&self, path: &Path) -> Option<&File> {
		self
			.mounts
			.as_ref()?
			.iter()
			.find(|mount| mount.path == path)
			.map(|mount| &mount.file)
	}

	/// Whether a descriptor overlay is mounted below `path`, which a host
	/// directory handle would reach past.
	fn mounts_below(&self, path: &Path) -> bool {
		self
			.mounts
			.as_ref()
			.is_some_and(|mounts| mounts.iter().any(|mount| mount.path.starts_with(path)))
	}

	fn route(&self, path: &Path) -> io::Result<Route<'_>> {
		if let Some(file) = self.mounted(path) {
			return Ok(Route::Mounted(file));
		}
		match &self.provider {
			None if is_virtual_path(path) => Err(no_provider(path)),
			None => Ok(Route::Native),
			Some(provider) if provider.is_native_local(path) => Ok(Route::Native),
			Some(provider) => Ok(Route::Provider(provider)),
		}
	}

	fn route_pair(&self, a: &Path, b: &Path) -> io::Result<PairRoute<'_>> {
		match (self.route(a)?, self.route(b)?) {
			(Route::Mounted(_), _) | (_, Route::Mounted(_)) => Err(not_permitted()),
			(Route::Native, Route::Native) => Ok(PairRoute::Native),
			(Route::Provider(provider), _) | (_, Route::Provider(provider)) => {
				Ok(PairRoute::Provider(provider))
			},
		}
	}

	async fn guard<T>(&self, fut: impl Future<Output = io::Result<T>>) -> io::Result<T> {
		Scope::guard(self.scope.cancel.as_ref(), fut).await
	}

	fn entry_binding(
		&self,
		provider: &Arc<dyn FileSystem>,
		runtime: Option<Handle>,
	) -> EntryBinding {
		EntryBinding { provider: Arc::clone(provider), runtime, cancel: self.scope.cancel.clone() }
	}

	pub async fn open(&self, path: impl AsRef<Path>) -> io::Result<File> {
		self.open_with(path, &read_options()).await
	}

	/// Opens for writing, creating or truncating.
	pub async fn create(&self, path: impl AsRef<Path>) -> io::Result<File> {
		self.open_with(path, &create_options()).await
	}

	pub async fn open_with(
		&self,
		path: impl AsRef<Path>,
		options: &OpenOptions,
	) -> io::Result<File> {
		self.open_with_before_fifo(path, options, || Ok(())).await
	}

	/// Opens as [`Self::open_with`], running `before_fifo` only before a
	/// native cancellable FIFO wait starts. A bounded traversal can retire
	/// directory cursors before the helper and cancellation release need
	/// their descriptors; ordinary opens do not call it.
	///
	/// # Errors
	///
	/// Returns the open or cancellation error, or a `before_fifo` error.
	pub async fn open_with_before_fifo(
		&self,
		path: impl AsRef<Path>,
		options: &OpenOptions,
		before_fifo: impl FnOnce() -> io::Result<()>,
	) -> io::Result<File> {
		let path = path.as_ref();
		let route = self.route(path)?;
		note_routed(&self.scope, &route, open_access(options), path);
		match route {
			Route::Native => {
				self.scope.mutations.check_open(path, options)?;
				self.scope.reads.check_open(path, options)?;
				native_open_scoped_async(&self.scope, path, options, before_fifo).await
			},
			Route::Provider(provider) => Ok(self
				.guard(provider.open(path, options))
				.await?
				.bind(&self.scope)),
			Route::Mounted(file) => mount_open_async(file, options).await,
		}
	}

	/// Creates a uniquely named file in `dir` (`create_new`, retried on
	/// collisions) and returns its path and read/write handle.
	pub async fn create_temp(
		&self,
		dir: impl AsRef<Path>,
		options: &TempOptions,
	) -> io::Result<(PathBuf, File)> {
		let dir = dir.as_ref();
		let open = temp_file_options(options);
		let attempts = if options.get_random_len() == 0 {
			1
		} else {
			TEMP_ATTEMPTS
		};
		for _ in 0..attempts {
			let path =
				join_path(dir, Path::new(&options.name(&random_name(options.get_random_len()))));
			match self.open_with(&path, &open).await {
				Ok(file) => return Ok((path, file)),
				Err(err) if err.kind() == io::ErrorKind::AlreadyExists && attempts > 1 => {},
				Err(err) => return Err(err),
			}
		}
		Err(too_many_temps())
	}

	/// Creates a uniquely named directory in `dir`.
	pub async fn create_temp_dir(
		&self,
		dir: impl AsRef<Path>,
		options: &TempOptions,
	) -> io::Result<PathBuf> {
		let dir = dir.as_ref();
		let create = temp_dir_options(options);
		let attempts = if options.get_random_len() == 0 {
			1
		} else {
			TEMP_ATTEMPTS
		};
		for _ in 0..attempts {
			let path =
				join_path(dir, Path::new(&options.name(&random_name(options.get_random_len()))));
			match self.create_dir_with(&path, &create).await {
				Ok(()) => return Ok(path),
				Err(err) if err.kind() == io::ErrorKind::AlreadyExists && attempts > 1 => {},
				Err(err) => return Err(err),
			}
		}
		Err(too_many_temps())
	}

	pub async fn read(&self, path: impl AsRef<Path>) -> io::Result<Vec<u8>> {
		let path = path.as_ref();
		let route = self.route(path)?;
		note_routed(&self.scope, &route, FileAccess::Read, path);
		match route {
			Route::Native => {
				self.scope.reads.check(path)?;
				native_read_async(&self.scope, path).await
			},
			Route::Provider(provider) => self.guard(provider.read(path)).await,
			Route::Mounted(file) => {
				let file = mount_open_async(file, &read_options()).await?;
				let mut contents = Vec::new();
				file.read_to_end_async(&mut contents).await?;
				Ok(contents)
			},
		}
	}

	pub async fn read_to_string(&self, path: impl AsRef<Path>) -> io::Result<String> {
		into_utf8(self.read(path).await?)
	}

	/// Replaces the contents of `path`, creating it if needed.
	pub async fn write(&self, path: impl AsRef<Path>, contents: impl AsRef<[u8]>) -> io::Result<()> {
		let (path, contents) = (path.as_ref(), contents.as_ref());
		let route = self.route(path)?;
		note_routed(&self.scope, &route, FileAccess::Write, path);
		match route {
			Route::Native => {
				self.scope.mutations.check(path)?;
				self.scope.touch(path);
				let (path, contents) = (path.to_path_buf(), contents.to_vec());
				offload(move || std::fs::write(path, contents)).await
			},
			Route::Provider(provider) => self.guard(provider.write(path, contents)).await,
			Route::Mounted(file) => {
				mount_open_async(file, &create_options())
					.await?
					.write_all_async(contents)
					.await
			},
		}
	}

	pub async fn metadata(&self, path: impl AsRef<Path>) -> io::Result<Metadata> {
		let path = path.as_ref();
		match self.route(path)? {
			Route::Native => native::metadata(path),
			Route::Provider(provider) => self.guard(provider.metadata(path)).await,
			Route::Mounted(file) => file.metadata_async().await,
		}
	}

	pub async fn symlink_metadata(&self, path: impl AsRef<Path>) -> io::Result<Metadata> {
		let path = path.as_ref();
		match self.route(path)? {
			Route::Native => native::symlink_metadata(path),
			Route::Provider(provider) => self.guard(provider.symlink_metadata(path)).await,
			Route::Mounted(file) => file.metadata_async().await,
		}
	}

	async fn metadata_follow(&self, path: &Path, follow: bool) -> io::Result<Metadata> {
		if follow {
			self.metadata(path).await
		} else {
			self.symlink_metadata(path).await
		}
	}

	/// Opens the directory at `path` as a [`DirHandle`], below which every
	/// call names one entry: a descriptor on the host, the path on a provider.
	/// Earlier components are followed; with `follow` the last is too.
	/// Without, a symlink that is the last component is refused (`ENOTDIR` on
	/// Unix, also on a kernel that follows one despite `O_NOFOLLOW`;
	/// `ERROR_STOPPED_ON_SYMLINK` on Windows; [`not_a_directory`] on a
	/// provider). A host handle keeps this facade's creation mask and
	/// cancellation for the files and directories it creates and opens. A
	/// host directory with a descriptor overlay mounted below it opens as a
	/// path handle on this facade ([`Self::open_dir_by_path`]), so its calls
	/// reach the overlay, as this facade's own calls do.
	///
	/// # Errors
	///
	/// The open's errors; [`not_a_directory`] for anything else, a descriptor
	/// overlay included.
	pub async fn open_dir(&self, path: impl AsRef<Path>, follow: bool) -> io::Result<DirHandle> {
		let path = path.as_ref();
		match self.route(path)? {
			Route::Native if !self.mounts_below(path) => {
				DirHandle::open_host(path, follow, &self.scope)
			},
			Route::Native | Route::Provider(_) => {
				DirHandle::open_provider(self, Handle::try_current().ok(), path, follow).await
			},
			Route::Mounted(_) => Err(not_a_directory()),
		}
	}

	/// Opens the directory at `path` as a handle that names its entries by
	/// path on this facade, whatever serves them: each call joins the entry's
	/// name to `path` and makes this facade's path call, which routes it as
	/// the facade routes any path. Where this facade serves `path` from the
	/// host, [`Self::open_dir`] opens a host handle instead; a walk that
	/// started below a provider's root keeps to paths with this call. The
	/// directory is checked to be one, a final symlink followed only with
	/// `follow`.
	///
	/// # Errors
	///
	/// The facade's metadata errors; [`not_a_directory`] for anything else, a
	/// descriptor overlay included.
	pub async fn open_dir_by_path(
		&self,
		path: impl AsRef<Path>,
		follow: bool,
	) -> io::Result<DirHandle> {
		DirHandle::open_provider(self, Handle::try_current().ok(), path.as_ref(), follow).await
	}

	pub async fn read_dir(&self, path: impl AsRef<Path>) -> io::Result<ReadDir> {
		let path = path.as_ref();
		let route = self.route(path)?;
		note_routed(&self.scope, &route, FileAccess::Read, path);
		match route {
			Route::Native => native::read_dir(path),
			Route::Provider(provider) => {
				let read_dir = self.guard(provider.read_dir(path)).await?;
				Ok(read_dir.bind(self.entry_binding(provider, Handle::try_current().ok())))
			},
			Route::Mounted(_) => Err(not_a_directory()),
		}
	}

	/// `std::fs::canonicalize` semantics (every component must exist).
	pub async fn canonicalize(&self, path: impl AsRef<Path>) -> io::Result<PathBuf> {
		let path = path.as_ref();
		match self.route(path)? {
			Route::Native => std::fs::canonicalize(path),
			Route::Provider(provider) => {
				self
					.guard(provider.canonicalize(path, &CanonicalizeOptions::default()))
					.await
			},
			Route::Mounted(_) => Ok(path.to_path_buf()),
		}
	}

	/// uucore `canonicalize` semantics, URL-aware.
	pub async fn canonicalize_with(
		&self,
		path: impl AsRef<Path>,
		options: &CanonicalizeOptions,
	) -> io::Result<PathBuf> {
		let path = path.as_ref();
		match self.route(path)? {
			Route::Native => native::canonicalize_with(path, *options),
			Route::Provider(provider) => self.guard(provider.canonicalize(path, options)).await,
			Route::Mounted(_) => Ok(path.to_path_buf()),
		}
	}

	/// The absolute host path a provider path aliases, if any (see
	/// [`FileSystem::backing_path`]); `None` for host paths.
	pub async fn backing_path(&self, path: impl AsRef<Path>) -> io::Result<Option<PathBuf>> {
		let path = path.as_ref();
		match self.route(path)? {
			Route::Native | Route::Mounted(_) => Ok(None),
			Route::Provider(provider) => self.guard(provider.backing_path(path)).await,
		}
	}

	pub async fn read_link(&self, path: impl AsRef<Path>) -> io::Result<PathBuf> {
		let path = path.as_ref();
		match self.route(path)? {
			Route::Native => std::fs::read_link(path),
			Route::Provider(provider) => self.guard(provider.read_link(path)).await,
			Route::Mounted(_) => Err(invalid_argument()),
		}
	}

	pub async fn create_dir(&self, path: impl AsRef<Path>) -> io::Result<()> {
		self.create_dir_with(path, &DirOptions::new()).await
	}

	pub async fn create_dir_all(&self, path: impl AsRef<Path>) -> io::Result<()> {
		self
			.create_dir_with(path, &DirOptions::new().recursive(true))
			.await
	}

	pub async fn create_dir_with(
		&self,
		path: impl AsRef<Path>,
		options: &DirOptions,
	) -> io::Result<()> {
		let path = path.as_ref();
		let (mode, recursive) = (options.get_mode(), options.is_recursive());
		let route = self.route(path)?;
		note_routed(&self.scope, &route, FileAccess::Write, path);
		match route {
			Route::Native => native_create_dir(&self.scope, path, mode, recursive),
			Route::Provider(provider) if recursive => {
				self.guard(provider.create_dir_all(path, mode)).await
			},
			Route::Provider(provider) => self.guard(provider.create_dir(path, mode)).await,
			Route::Mounted(_) => Err(already_exists()),
		}
	}

	pub async fn remove_file(&self, path: impl AsRef<Path>) -> io::Result<()> {
		let path = path.as_ref();
		let route = self.route(path)?;
		note_routed(&self.scope, &route, FileAccess::Write, path);
		match route {
			Route::Native => {
				self.scope.mutations.check_entry(path)?;
				self.scope.touch(path);
				std::fs::remove_file(path)
			},
			Route::Provider(provider) => self.guard(provider.remove_file(path)).await,
			Route::Mounted(_) => Err(not_permitted()),
		}
	}

	pub async fn remove_dir(&self, path: impl AsRef<Path>) -> io::Result<()> {
		let path = path.as_ref();
		let route = self.route(path)?;
		note_routed(&self.scope, &route, FileAccess::Write, path);
		match route {
			Route::Native => std::fs::remove_dir(path),
			Route::Provider(provider) => self.guard(provider.remove_dir(path)).await,
			Route::Mounted(_) => Err(not_permitted()),
		}
	}

	pub async fn remove_dir_all(&self, path: impl AsRef<Path>) -> io::Result<()> {
		let path = path.as_ref();
		let route = self.route(path)?;
		note_routed(&self.scope, &route, FileAccess::Write, path);
		match route {
			Route::Native => {
				self.scope.mutations.check_remove_dir_all(path)?;
				self.scope.touch(path);
				native::remove_dir_all(path)
			},
			Route::Provider(provider) => self.guard(provider.remove_dir_all(path)).await,
			Route::Mounted(_) => Err(not_permitted()),
		}
	}

	/// Renames within one backend; across backends the provider reports
	/// `EXDEV` and nothing is copied.
	pub async fn rename(&self, from: impl AsRef<Path>, to: impl AsRef<Path>) -> io::Result<()> {
		let (from, to) = (from.as_ref(), to.as_ref());
		self.scope.changes.accessed(FileAccess::Write, Some(to));
		match self.route_pair(from, to)? {
			PairRoute::Native => {
				self.scope.mutations.check_entry(from)?;
				self.scope.mutations.check_entry(to)?;
				self.scope.touch(from);
				self.scope.touch(to);
				std::fs::rename(from, to)
			},
			PairRoute::Provider(provider) => self.guard(provider.rename(from, to)).await,
		}
	}

	/// Copies contents and permission bits; returns the byte count.
	pub async fn copy(&self, from: impl AsRef<Path>, to: impl AsRef<Path>) -> io::Result<u64> {
		let (from, to) = (from.as_ref(), to.as_ref());
		self.scope.changes.accessed(FileAccess::Read, Some(from));
		self.scope.changes.accessed(FileAccess::Write, Some(to));
		match (self.route(from)?, self.route(to)?) {
			(Route::Native, Route::Native) => {
				self.scope.mutations.check(to)?;
				self.scope.reads.check(from)?;
				self.scope.touch(to);
				std::fs::copy(from, to)
			},
			(Route::Mounted(_), _) | (_, Route::Mounted(_)) => {
				let source = self.open(from).await?;
				let target = self.create(to).await?;
				let mut chunk = vec![0; COPY_CHUNK];
				let mut copied = 0u64;
				loop {
					let n = source.read_async(&mut chunk).await?;
					if n == 0 {
						break;
					}
					target.write_all_async(&chunk[..n]).await?;
					copied += n as u64;
				}
				target.close_async().await?;
				Ok(copied)
			},
			(Route::Provider(provider), _) | (_, Route::Provider(provider)) => {
				self.guard(provider.copy(from, to)).await
			},
		}
	}

	pub async fn hard_link(
		&self,
		original: impl AsRef<Path>,
		link: impl AsRef<Path>,
	) -> io::Result<()> {
		let (original, link) = (original.as_ref(), link.as_ref());
		self.scope.changes.accessed(FileAccess::Write, Some(link));
		match self.route_pair(original, link)? {
			PairRoute::Native => {
				self.scope.touch(link);
				std::fs::hard_link(original, link)
			},
			PairRoute::Provider(provider) => self.guard(provider.hard_link(original, link)).await,
		}
	}

	/// Creates `link` pointing at `target` (stored verbatim). Windows picks a
	/// file or directory link from the target.
	pub async fn symlink(&self, target: impl AsRef<Path>, link: impl AsRef<Path>) -> io::Result<()> {
		self.symlink_with(target, link, SymlinkKind::Auto).await
	}

	pub async fn symlink_with(
		&self,
		target: impl AsRef<Path>,
		link: impl AsRef<Path>,
		kind: SymlinkKind,
	) -> io::Result<()> {
		let (target, link) = (target.as_ref(), link.as_ref());
		let route = self.route(link)?;
		note_routed(&self.scope, &route, FileAccess::Write, link);
		match route {
			Route::Native => native::symlink(target, link, kind),
			Route::Provider(provider) => self.guard(provider.symlink(target, link, kind)).await,
			Route::Mounted(_) => Err(already_exists()),
		}
	}

	/// Follows symlinks.
	pub async fn set_permissions(
		&self,
		path: impl AsRef<Path>,
		permissions: Permissions,
	) -> io::Result<()> {
		let path = path.as_ref();
		let route = self.route(path)?;
		note_routed(&self.scope, &route, FileAccess::Write, path);
		match route {
			Route::Native => native::set_permissions(path, permissions),
			Route::Provider(provider) => {
				self
					.guard(provider.set_permissions(path, permissions))
					.await
			},
			Route::Mounted(file) => file.set_permissions_async(permissions).await,
		}
	}

	/// `utimensat`: [`FileTime::Omit`] keeps a timestamp, [`FileTime::Now`]
	/// uses the filesystem clock; `follow = false` updates a symlink itself.
	pub async fn set_times(
		&self,
		path: impl AsRef<Path>,
		accessed: impl Into<FileTime>,
		modified: impl Into<FileTime>,
		follow: bool,
	) -> io::Result<()> {
		let path = path.as_ref();
		let (accessed, modified) = (accessed.into(), modified.into());
		let route = self.route(path)?;
		note_routed(&self.scope, &route, FileAccess::Write, path);
		match route {
			Route::Native => native::set_times(path, accessed, modified, follow),
			Route::Provider(provider) => {
				self
					.guard(provider.set_times(path, accessed, modified, follow))
					.await
			},
			Route::Mounted(file) => file.set_times_async(accessed, modified).await,
		}
	}

	pub async fn chown(
		&self,
		path: impl AsRef<Path>,
		uid: Option<u32>,
		gid: Option<u32>,
		follow: bool,
	) -> io::Result<()> {
		let path = path.as_ref();
		let route = self.route(path)?;
		note_routed(&self.scope, &route, FileAccess::Write, path);
		match route {
			Route::Native => native::chown(path, uid, gid, follow),
			Route::Provider(provider) => self.guard(provider.chown(path, uid, gid, follow)).await,
			Route::Mounted(_) => Err(not_permitted()),
		}
	}

	/// `access(2)`; with every flag `false` it checks existence.
	pub async fn access(
		&self,
		path: impl AsRef<Path>,
		read: bool,
		write: bool,
		execute: bool,
	) -> io::Result<()> {
		let path = path.as_ref();
		match self.route(path)? {
			Route::Native => native::access(path, read, write, execute),
			Route::Provider(provider) => {
				self
					.guard(provider.access(path, read, write, execute))
					.await
			},
			Route::Mounted(_) => mount_access(execute),
		}
	}

	/// `Ok(false)` only for `NotFound`; other errors propagate.
	pub async fn try_exists(&self, path: impl AsRef<Path>) -> io::Result<bool> {
		not_found_is_false(self.metadata(path).await)
	}

	/// Follows symlinks; any error is `false`.
	pub async fn exists(&self, path: impl AsRef<Path>) -> bool {
		self.metadata(path).await.is_ok()
	}

	pub async fn is_file(&self, path: impl AsRef<Path>) -> bool {
		self
			.metadata(path)
			.await
			.is_ok_and(|metadata| metadata.is_file())
	}

	pub async fn is_dir(&self, path: impl AsRef<Path>) -> bool {
		self
			.metadata(path)
			.await
			.is_ok_and(|metadata| metadata.is_dir())
	}

	pub async fn is_symlink(&self, path: impl AsRef<Path>) -> bool {
		self
			.symlink_metadata(path)
			.await
			.is_ok_and(|metadata| metadata.is_symlink())
	}

	/// Identity of the object at `path`; `Unsupported` when the backend has
	/// none.
	pub async fn file_id(&self, path: impl AsRef<Path>, follow: bool) -> io::Result<FileId> {
		let path = path.as_ref();
		match self.route(path)? {
			Route::Native => native::file_id(path, follow),
			Route::Provider(_) => self
				.metadata_follow(path, follow)
				.await?
				.file_id()
				.ok_or_else(|| unsupported("file identity")),
			Route::Mounted(file) => file
				.metadata_async()
				.await?
				.file_id()
				.ok_or_else(|| unsupported("file identity")),
		}
	}

	/// Both paths name the same object (following symlinks); `false` when
	/// either backend has no identity to compare.
	pub async fn same_file(&self, a: impl AsRef<Path>, b: impl AsRef<Path>) -> io::Result<bool> {
		identity_result(self.file_id(a, true).await, self.file_id(b, true).await)
	}

	pub async fn link_count(&self, path: impl AsRef<Path>, follow: bool) -> io::Result<u64> {
		let path = path.as_ref();
		match self.route(path)? {
			Route::Native => native::link_count(path, follow),
			Route::Provider(_) => self
				.metadata_follow(path, follow)
				.await?
				.nlink()
				.ok_or_else(|| unsupported("link count")),
			Route::Mounted(file) => file
				.metadata_async()
				.await?
				.nlink()
				.ok_or_else(|| unsupported("link count")),
		}
	}

	/// Bytes allocated on disk (following symlinks).
	pub async fn allocated_size(&self, path: impl AsRef<Path>) -> io::Result<u64> {
		let path = path.as_ref();
		match self.route(path)? {
			Route::Native => native::allocated_size(path),
			Route::Provider(_) => blocks_to_bytes(&self.metadata(path).await?),
			Route::Mounted(file) => blocks_to_bytes(&file.metadata_async().await?),
		}
	}

	pub async fn stat_fs(&self, path: impl AsRef<Path>) -> io::Result<StatFs> {
		let path = path.as_ref();
		match self.route(path)? {
			Route::Native => native::stat_fs(path),
			Route::Provider(provider) => self.guard(provider.stat_fs(path)).await,
			Route::Mounted(file) => mount_stat_fs(file),
		}
	}

	pub async fn list_xattr(
		&self,
		path: impl AsRef<Path>,
		follow: bool,
	) -> io::Result<Vec<OsString>> {
		let path = path.as_ref();
		match self.route(path)? {
			Route::Native => native::list_xattr(path, follow),
			Route::Provider(provider) => self.guard(provider.list_xattr(path, follow)).await,
			Route::Mounted(_) => Err(unsupported("listxattr")),
		}
	}

	/// `Ok(None)` when the attribute is absent.
	pub async fn get_xattr(
		&self,
		path: impl AsRef<Path>,
		name: impl AsRef<OsStr>,
		follow: bool,
	) -> io::Result<Option<Vec<u8>>> {
		let (path, name) = (path.as_ref(), name.as_ref());
		match self.route(path)? {
			Route::Native => native::get_xattr(path, name, follow),
			Route::Provider(provider) => self.guard(provider.get_xattr(path, name, follow)).await,
			Route::Mounted(_) => Err(unsupported("getxattr")),
		}
	}

	pub async fn set_xattr(
		&self,
		path: impl AsRef<Path>,
		name: impl AsRef<OsStr>,
		value: &[u8],
		follow: bool,
	) -> io::Result<()> {
		let (path, name) = (path.as_ref(), name.as_ref());
		let route = self.route(path)?;
		note_routed(&self.scope, &route, FileAccess::Write, path);
		match route {
			Route::Native => native::set_xattr(path, name, value, follow),
			Route::Provider(provider) => {
				self
					.guard(provider.set_xattr(path, name, value, follow))
					.await
			},
			Route::Mounted(_) => Err(not_permitted()),
		}
	}

	pub async fn remove_xattr(
		&self,
		path: impl AsRef<Path>,
		name: impl AsRef<OsStr>,
		follow: bool,
	) -> io::Result<()> {
		let (path, name) = (path.as_ref(), name.as_ref());
		let route = self.route(path)?;
		note_routed(&self.scope, &route, FileAccess::Write, path);
		match route {
			Route::Native => native::remove_xattr(path, name, follow),
			Route::Provider(provider) => self.guard(provider.remove_xattr(path, name, follow)).await,
			Route::Mounted(_) => Err(not_permitted()),
		}
	}

	/// `mkfifo(path, mode)` (umask applies).
	pub async fn make_fifo(&self, path: impl AsRef<Path>, mode: u32) -> io::Result<()> {
		self.make_node(path, NodeKind::Fifo, mode).await
	}

	/// `mknod(path, kind | mode, dev)` (umask applies).
	pub async fn make_node(
		&self,
		path: impl AsRef<Path>,
		kind: NodeKind,
		mode: u32,
	) -> io::Result<()> {
		let path = path.as_ref();
		let route = self.route(path)?;
		note_routed(&self.scope, &route, FileAccess::Write, path);
		match route {
			Route::Native => native_make_node(&self.scope, path, kind, mode),
			Route::Provider(provider) => self.guard(provider.make_node(path, kind, mode)).await,
			Route::Mounted(_) => Err(already_exists()),
		}
	}
}

impl BlockingFs {
	/// The host filesystem.
	pub fn native() -> Self {
		Self::default()
	}

	/// The async facade this view wraps.
	pub const fn as_async(&self) -> &Fs {
		&self.fs
	}

	pub fn to_async(&self) -> Fs {
		self.fs.clone()
	}

	pub const fn is_native(&self) -> bool {
		self.fs.is_native()
	}

	pub const fn provider(&self) -> Option<&Arc<dyn FileSystem>> {
		self.fs.provider()
	}

	pub fn ptr_eq(&self, other: &Self) -> bool {
		self.fs.ptr_eq(&other.fs)
	}

	/// See [`Fs::is_native_local`].
	pub fn is_native_local(&self, path: impl AsRef<Path>) -> bool {
		self.fs.is_native_local(path)
	}

	/// See [`Fs::with_cancellation`].
	pub fn with_cancellation(&self, token: CancellationToken) -> Self {
		Self { fs: self.fs.with_cancellation(token), runtime: self.runtime.clone() }
	}

	/// See [`Fs::creation_mask`].
	pub const fn creation_mask(&self) -> Option<u32> {
		self.fs.scope.creation_mask
	}

	/// See [`Fs::begin_changes`].
	pub fn begin_changes(&self) -> Self {
		Self { fs: self.fs.begin_changes(), runtime: self.runtime.clone() }
	}

	/// See [`Fs::note_change`].
	pub fn note_change(&self, path: impl AsRef<Path>) {
		self.fs.note_change(path);
	}

	/// See [`Fs::note_access`].
	pub fn note_access(&self, access: FileAccess, path: Option<&Path>) {
		self.fs.note_access(access, path);
	}

	/// See [`Fs::mount_file`].
	pub fn mount_file(&self, path: impl Into<PathBuf>, file: File) -> Self {
		Self { fs: self.fs.mount_file(path, file), runtime: self.runtime.clone() }
	}

	/// See [`Fs::for_cleanup`].
	pub fn for_cleanup(&self) -> Self {
		Self { fs: self.fs.for_cleanup(), runtime: self.runtime.clone() }
	}

	/// See [`Fs::drain_closes`].
	pub fn drain_closes(&self) -> io::Result<()> {
		match &self.fs.scope.closes {
			Some(closes) => closes.drain_blocking(self.runtime.as_ref()),
			None => Ok(()),
		}
	}

	fn run<T>(&self, fut: impl Future<Output = io::Result<T>>) -> io::Result<T> {
		block_on(self.runtime.as_ref(), Scope::guard(self.fs.scope.cancel.as_ref(), fut))
	}

	pub fn open(&self, path: impl AsRef<Path>) -> io::Result<File> {
		self.open_with(path, &read_options())
	}

	/// Opens for writing, creating or truncating.
	pub fn create(&self, path: impl AsRef<Path>) -> io::Result<File> {
		self.open_with(path, &create_options())
	}

	pub fn open_with(&self, path: impl AsRef<Path>, options: &OpenOptions) -> io::Result<File> {
		let path = path.as_ref();
		let route = self.fs.route(path)?;
		note_routed(&self.fs.scope, &route, open_access(options), path);
		match route {
			Route::Native => {
				self.fs.scope.mutations.check_open(path, options)?;
				self.fs.scope.reads.check_open(path, options)?;
				native_open_scoped(&self.fs.scope, path, options)
			},
			Route::Provider(provider) => {
				Ok(self.run(provider.open(path, options))?.bind(&self.fs.scope))
			},
			Route::Mounted(file) => mount_open(file, options),
		}
	}

	/// Opens a native leaf relative to a directory without resolving its
	/// accumulated display path. Shared parent ownership also keeps detached
	/// FIFO helpers safe from descriptor reuse.
	///
	/// `before_fifo` runs immediately before a cancellable FIFO wait, so a
	/// bounded traversal can release its other directory before the wait's
	/// opposite-end open and concurrent result become live.
	///
	/// # Errors
	///
	/// Returns the native open or cancellation error, a `before_fifo` error,
	/// or `Unsupported` when `display` is not in this facade's native view.
	#[cfg(unix)]
	pub fn open_native_at(
		&self,
		dir: Arc<std::os::fd::OwnedFd>,
		name: std::ffi::CString,
		display: &Path,
		options: &OpenOptions,
		before_fifo: impl FnOnce() -> io::Result<()>,
	) -> io::Result<File> {
		if !self.is_native_local(display) {
			return Err(unsupported("native descriptor-relative open"));
		}
		self
			.fs
			.scope
			.changes
			.accessed(open_access(options), Some(display));
		native_open_scoped_target(
			&self.fs.scope,
			NativeTarget::At {
				location: native::AtPath { dir, name },
				display:  Cow::Borrowed(display),
			},
			options,
			before_fifo,
		)
	}

	/// See [`Fs::create_temp`].
	pub fn create_temp(
		&self,
		dir: impl AsRef<Path>,
		options: &TempOptions,
	) -> io::Result<(PathBuf, File)> {
		let dir = dir.as_ref();
		let open = temp_file_options(options);
		let attempts = if options.get_random_len() == 0 {
			1
		} else {
			TEMP_ATTEMPTS
		};
		for _ in 0..attempts {
			let path =
				join_path(dir, Path::new(&options.name(&random_name(options.get_random_len()))));
			match self.open_with(&path, &open) {
				Ok(file) => return Ok((path, file)),
				Err(err) if err.kind() == io::ErrorKind::AlreadyExists && attempts > 1 => {},
				Err(err) => return Err(err),
			}
		}
		Err(too_many_temps())
	}

	/// See [`Fs::create_temp_dir`].
	pub fn create_temp_dir(
		&self,
		dir: impl AsRef<Path>,
		options: &TempOptions,
	) -> io::Result<PathBuf> {
		let dir = dir.as_ref();
		let create = temp_dir_options(options);
		let attempts = if options.get_random_len() == 0 {
			1
		} else {
			TEMP_ATTEMPTS
		};
		for _ in 0..attempts {
			let path =
				join_path(dir, Path::new(&options.name(&random_name(options.get_random_len()))));
			match self.create_dir_with(&path, &create) {
				Ok(()) => return Ok(path),
				Err(err) if err.kind() == io::ErrorKind::AlreadyExists && attempts > 1 => {},
				Err(err) => return Err(err),
			}
		}
		Err(too_many_temps())
	}

	pub fn read(&self, path: impl AsRef<Path>) -> io::Result<Vec<u8>> {
		let path = path.as_ref();
		let route = self.fs.route(path)?;
		note_routed(&self.fs.scope, &route, FileAccess::Read, path);
		match route {
			Route::Native => {
				self.fs.scope.reads.check(path)?;
				native_read(&self.fs.scope, path)
			},
			Route::Provider(provider) => self.run(provider.read(path)),
			Route::Mounted(file) => {
				let mut contents = Vec::new();
				io::Read::read_to_end(&mut mount_open(file, &read_options())?, &mut contents)?;
				Ok(contents)
			},
		}
	}

	pub fn read_to_string(&self, path: impl AsRef<Path>) -> io::Result<String> {
		into_utf8(self.read(path)?)
	}

	/// Replaces the contents of `path`, creating it if needed.
	pub fn write(&self, path: impl AsRef<Path>, contents: impl AsRef<[u8]>) -> io::Result<()> {
		let (path, contents) = (path.as_ref(), contents.as_ref());
		let route = self.fs.route(path)?;
		note_routed(&self.fs.scope, &route, FileAccess::Write, path);
		match route {
			Route::Native => {
				self.fs.scope.mutations.check(path)?;
				self.fs.scope.touch(path);
				std::fs::write(path, contents)
			},
			Route::Provider(provider) => self.run(provider.write(path, contents)),
			Route::Mounted(file) => {
				io::Write::write_all(&mut mount_open(file, &create_options())?, contents)
			},
		}
	}

	pub fn metadata(&self, path: impl AsRef<Path>) -> io::Result<Metadata> {
		let path = path.as_ref();
		match self.fs.route(path)? {
			Route::Native => native::metadata(path),
			Route::Provider(provider) => self.run(provider.metadata(path)),
			Route::Mounted(file) => file.metadata(),
		}
	}

	pub fn symlink_metadata(&self, path: impl AsRef<Path>) -> io::Result<Metadata> {
		let path = path.as_ref();
		match self.fs.route(path)? {
			Route::Native => native::symlink_metadata(path),
			Route::Provider(provider) => self.run(provider.symlink_metadata(path)),
			Route::Mounted(file) => file.metadata(),
		}
	}

	fn metadata_follow(&self, path: &Path, follow: bool) -> io::Result<Metadata> {
		if follow {
			self.metadata(path)
		} else {
			self.symlink_metadata(path)
		}
	}

	pub fn read_dir(&self, path: impl AsRef<Path>) -> io::Result<ReadDir> {
		let path = path.as_ref();
		let route = self.fs.route(path)?;
		note_routed(&self.fs.scope, &route, FileAccess::Read, path);
		match route {
			Route::Native => native::read_dir(path),
			Route::Provider(provider) => {
				let read_dir = self.run(provider.read_dir(path))?;
				let runtime = self.runtime.clone().or_else(|| Handle::try_current().ok());
				Ok(read_dir.bind(self.fs.entry_binding(provider, runtime)))
			},
			Route::Mounted(_) => Err(not_a_directory()),
		}
	}

	/// See [`Fs::open_dir`]. The handle's synchronous provider calls are
	/// driven as this facade drives its own.
	///
	/// # Errors
	///
	/// As for [`Fs::open_dir`].
	pub fn open_dir(&self, path: impl AsRef<Path>, follow: bool) -> io::Result<DirHandle> {
		let path = path.as_ref();
		match self.fs.route(path)? {
			Route::Native if !self.fs.mounts_below(path) => {
				DirHandle::open_host(path, follow, &self.fs.scope)
			},
			Route::Native | Route::Provider(_) => {
				let runtime = self.runtime.clone().or_else(|| Handle::try_current().ok());
				block_on(
					self.runtime.as_ref(),
					DirHandle::open_provider(&self.fs, runtime, path, follow),
				)
			},
			Route::Mounted(_) => Err(not_a_directory()),
		}
	}

	/// See [`Fs::canonicalize`].
	pub fn canonicalize(&self, path: impl AsRef<Path>) -> io::Result<PathBuf> {
		let path = path.as_ref();
		match self.fs.route(path)? {
			Route::Native => std::fs::canonicalize(path),
			Route::Provider(provider) => {
				self.run(provider.canonicalize(path, &CanonicalizeOptions::default()))
			},
			Route::Mounted(_) => Ok(path.to_path_buf()),
		}
	}

	/// See [`Fs::canonicalize_with`].
	pub fn canonicalize_with(
		&self,
		path: impl AsRef<Path>,
		options: &CanonicalizeOptions,
	) -> io::Result<PathBuf> {
		let path = path.as_ref();
		match self.fs.route(path)? {
			Route::Native => native::canonicalize_with(path, *options),
			Route::Provider(provider) => self.run(provider.canonicalize(path, options)),
			Route::Mounted(_) => Ok(path.to_path_buf()),
		}
	}

	/// See [`Fs::backing_path`].
	pub fn backing_path(&self, path: impl AsRef<Path>) -> io::Result<Option<PathBuf>> {
		let path = path.as_ref();
		match self.fs.route(path)? {
			Route::Native | Route::Mounted(_) => Ok(None),
			Route::Provider(provider) => self.run(provider.backing_path(path)),
		}
	}

	pub fn read_link(&self, path: impl AsRef<Path>) -> io::Result<PathBuf> {
		let path = path.as_ref();
		match self.fs.route(path)? {
			Route::Native => std::fs::read_link(path),
			Route::Provider(provider) => self.run(provider.read_link(path)),
			Route::Mounted(_) => Err(invalid_argument()),
		}
	}

	pub fn create_dir(&self, path: impl AsRef<Path>) -> io::Result<()> {
		self.create_dir_with(path, &DirOptions::new())
	}

	pub fn create_dir_all(&self, path: impl AsRef<Path>) -> io::Result<()> {
		self.create_dir_with(path, &DirOptions::new().recursive(true))
	}

	pub fn create_dir_with(&self, path: impl AsRef<Path>, options: &DirOptions) -> io::Result<()> {
		let path = path.as_ref();
		let (mode, recursive) = (options.get_mode(), options.is_recursive());
		let route = self.fs.route(path)?;
		note_routed(&self.fs.scope, &route, FileAccess::Write, path);
		match route {
			Route::Native => native_create_dir(&self.fs.scope, path, mode, recursive),
			Route::Provider(provider) if recursive => self.run(provider.create_dir_all(path, mode)),
			Route::Provider(provider) => self.run(provider.create_dir(path, mode)),
			Route::Mounted(_) => Err(already_exists()),
		}
	}

	pub fn remove_file(&self, path: impl AsRef<Path>) -> io::Result<()> {
		let path = path.as_ref();
		let route = self.fs.route(path)?;
		note_routed(&self.fs.scope, &route, FileAccess::Write, path);
		match route {
			Route::Native => {
				self.fs.scope.mutations.check_entry(path)?;
				self.fs.scope.touch(path);
				std::fs::remove_file(path)
			},
			Route::Provider(provider) => self.run(provider.remove_file(path)),
			Route::Mounted(_) => Err(not_permitted()),
		}
	}

	pub fn remove_dir(&self, path: impl AsRef<Path>) -> io::Result<()> {
		let path = path.as_ref();
		let route = self.fs.route(path)?;
		note_routed(&self.fs.scope, &route, FileAccess::Write, path);
		match route {
			Route::Native => std::fs::remove_dir(path),
			Route::Provider(provider) => self.run(provider.remove_dir(path)),
			Route::Mounted(_) => Err(not_permitted()),
		}
	}

	pub fn remove_dir_all(&self, path: impl AsRef<Path>) -> io::Result<()> {
		let path = path.as_ref();
		let route = self.fs.route(path)?;
		note_routed(&self.fs.scope, &route, FileAccess::Write, path);
		match route {
			Route::Native => {
				self.fs.scope.mutations.check_remove_dir_all(path)?;
				self.fs.scope.touch(path);
				native::remove_dir_all(path)
			},
			Route::Provider(provider) => self.run(provider.remove_dir_all(path)),
			Route::Mounted(_) => Err(not_permitted()),
		}
	}

	/// See [`Fs::rename`].
	pub fn rename(&self, from: impl AsRef<Path>, to: impl AsRef<Path>) -> io::Result<()> {
		let (from, to) = (from.as_ref(), to.as_ref());
		self.fs.scope.changes.accessed(FileAccess::Write, Some(to));
		match self.fs.route_pair(from, to)? {
			PairRoute::Native => {
				self.fs.scope.mutations.check_entry(from)?;
				self.fs.scope.mutations.check_entry(to)?;
				self.fs.scope.touch(from);
				self.fs.scope.touch(to);
				std::fs::rename(from, to)
			},
			PairRoute::Provider(provider) => self.run(provider.rename(from, to)),
		}
	}

	/// See [`Fs::copy`].
	pub fn copy(&self, from: impl AsRef<Path>, to: impl AsRef<Path>) -> io::Result<u64> {
		let (from, to) = (from.as_ref(), to.as_ref());
		self.fs.scope.changes.accessed(FileAccess::Read, Some(from));
		self.fs.scope.changes.accessed(FileAccess::Write, Some(to));
		match (self.fs.route(from)?, self.fs.route(to)?) {
			(Route::Native, Route::Native) => {
				self.fs.scope.mutations.check(to)?;
				self.fs.scope.reads.check(from)?;
				self.fs.scope.touch(to);
				std::fs::copy(from, to)
			},
			(Route::Mounted(_), _) | (_, Route::Mounted(_)) => {
				let source = self.open(from)?;
				let target = self.create(to)?;
				let copied = io::copy(&mut &source, &mut &target)?;
				target.close()?;
				Ok(copied)
			},
			(Route::Provider(provider), _) | (_, Route::Provider(provider)) => {
				self.run(provider.copy(from, to))
			},
		}
	}

	pub fn hard_link(&self, original: impl AsRef<Path>, link: impl AsRef<Path>) -> io::Result<()> {
		let (original, link) = (original.as_ref(), link.as_ref());
		self
			.fs
			.scope
			.changes
			.accessed(FileAccess::Write, Some(link));
		match self.fs.route_pair(original, link)? {
			PairRoute::Native => {
				self.fs.scope.touch(link);
				std::fs::hard_link(original, link)
			},
			PairRoute::Provider(provider) => self.run(provider.hard_link(original, link)),
		}
	}

	/// See [`Fs::symlink`].
	pub fn symlink(&self, target: impl AsRef<Path>, link: impl AsRef<Path>) -> io::Result<()> {
		self.symlink_with(target, link, SymlinkKind::Auto)
	}

	pub fn symlink_with(
		&self,
		target: impl AsRef<Path>,
		link: impl AsRef<Path>,
		kind: SymlinkKind,
	) -> io::Result<()> {
		let (target, link) = (target.as_ref(), link.as_ref());
		let route = self.fs.route(link)?;
		note_routed(&self.fs.scope, &route, FileAccess::Write, link);
		match route {
			Route::Native => native::symlink(target, link, kind),
			Route::Provider(provider) => self.run(provider.symlink(target, link, kind)),
			Route::Mounted(_) => Err(already_exists()),
		}
	}

	/// Follows symlinks.
	pub fn set_permissions(
		&self,
		path: impl AsRef<Path>,
		permissions: Permissions,
	) -> io::Result<()> {
		let path = path.as_ref();
		let route = self.fs.route(path)?;
		note_routed(&self.fs.scope, &route, FileAccess::Write, path);
		match route {
			Route::Native => native::set_permissions(path, permissions),
			Route::Provider(provider) => self.run(provider.set_permissions(path, permissions)),
			Route::Mounted(file) => file.set_permissions(permissions),
		}
	}

	/// See [`Fs::set_times`].
	pub fn set_times(
		&self,
		path: impl AsRef<Path>,
		accessed: impl Into<FileTime>,
		modified: impl Into<FileTime>,
		follow: bool,
	) -> io::Result<()> {
		let path = path.as_ref();
		let (accessed, modified) = (accessed.into(), modified.into());
		let route = self.fs.route(path)?;
		note_routed(&self.fs.scope, &route, FileAccess::Write, path);
		match route {
			Route::Native => native::set_times(path, accessed, modified, follow),
			Route::Provider(provider) => {
				self.run(provider.set_times(path, accessed, modified, follow))
			},
			Route::Mounted(file) => file.set_times(accessed, modified),
		}
	}

	pub fn chown(
		&self,
		path: impl AsRef<Path>,
		uid: Option<u32>,
		gid: Option<u32>,
		follow: bool,
	) -> io::Result<()> {
		let path = path.as_ref();
		let route = self.fs.route(path)?;
		note_routed(&self.fs.scope, &route, FileAccess::Write, path);
		match route {
			Route::Native => native::chown(path, uid, gid, follow),
			Route::Provider(provider) => self.run(provider.chown(path, uid, gid, follow)),
			Route::Mounted(_) => Err(not_permitted()),
		}
	}

	/// See [`Fs::access`].
	pub fn access(
		&self,
		path: impl AsRef<Path>,
		read: bool,
		write: bool,
		execute: bool,
	) -> io::Result<()> {
		let path = path.as_ref();
		match self.fs.route(path)? {
			Route::Native => native::access(path, read, write, execute),
			Route::Provider(provider) => self.run(provider.access(path, read, write, execute)),
			Route::Mounted(_) => mount_access(execute),
		}
	}

	/// `Ok(false)` only for `NotFound`; other errors propagate.
	pub fn try_exists(&self, path: impl AsRef<Path>) -> io::Result<bool> {
		not_found_is_false(self.metadata(path))
	}

	/// Follows symlinks; any error is `false`.
	pub fn exists(&self, path: impl AsRef<Path>) -> bool {
		self.metadata(path).is_ok()
	}

	pub fn is_file(&self, path: impl AsRef<Path>) -> bool {
		self.metadata(path).is_ok_and(|metadata| metadata.is_file())
	}

	pub fn is_dir(&self, path: impl AsRef<Path>) -> bool {
		self.metadata(path).is_ok_and(|metadata| metadata.is_dir())
	}

	pub fn is_symlink(&self, path: impl AsRef<Path>) -> bool {
		self
			.symlink_metadata(path)
			.is_ok_and(|metadata| metadata.is_symlink())
	}

	/// See [`Fs::file_id`].
	pub fn file_id(&self, path: impl AsRef<Path>, follow: bool) -> io::Result<FileId> {
		let path = path.as_ref();
		match self.fs.route(path)? {
			Route::Native => native::file_id(path, follow),
			Route::Provider(_) => self
				.metadata_follow(path, follow)?
				.file_id()
				.ok_or_else(|| unsupported("file identity")),
			Route::Mounted(file) => file
				.metadata()?
				.file_id()
				.ok_or_else(|| unsupported("file identity")),
		}
	}

	/// See [`Fs::same_file`].
	pub fn same_file(&self, a: impl AsRef<Path>, b: impl AsRef<Path>) -> io::Result<bool> {
		identity_result(self.file_id(a, true), self.file_id(b, true))
	}

	pub fn link_count(&self, path: impl AsRef<Path>, follow: bool) -> io::Result<u64> {
		let path = path.as_ref();
		match self.fs.route(path)? {
			Route::Native => native::link_count(path, follow),
			Route::Provider(_) => self
				.metadata_follow(path, follow)?
				.nlink()
				.ok_or_else(|| unsupported("link count")),
			Route::Mounted(file) => file
				.metadata()?
				.nlink()
				.ok_or_else(|| unsupported("link count")),
		}
	}

	/// See [`Fs::allocated_size`].
	pub fn allocated_size(&self, path: impl AsRef<Path>) -> io::Result<u64> {
		let path = path.as_ref();
		match self.fs.route(path)? {
			Route::Native => native::allocated_size(path),
			Route::Provider(_) => blocks_to_bytes(&self.metadata(path)?),
			Route::Mounted(file) => blocks_to_bytes(&file.metadata()?),
		}
	}

	pub fn stat_fs(&self, path: impl AsRef<Path>) -> io::Result<StatFs> {
		let path = path.as_ref();
		match self.fs.route(path)? {
			Route::Native => native::stat_fs(path),
			Route::Provider(provider) => self.run(provider.stat_fs(path)),
			Route::Mounted(file) => mount_stat_fs(file),
		}
	}

	pub fn list_xattr(&self, path: impl AsRef<Path>, follow: bool) -> io::Result<Vec<OsString>> {
		let path = path.as_ref();
		match self.fs.route(path)? {
			Route::Native => native::list_xattr(path, follow),
			Route::Provider(provider) => self.run(provider.list_xattr(path, follow)),
			Route::Mounted(_) => Err(unsupported("listxattr")),
		}
	}

	/// `Ok(None)` when the attribute is absent.
	pub fn get_xattr(
		&self,
		path: impl AsRef<Path>,
		name: impl AsRef<OsStr>,
		follow: bool,
	) -> io::Result<Option<Vec<u8>>> {
		let (path, name) = (path.as_ref(), name.as_ref());
		match self.fs.route(path)? {
			Route::Native => native::get_xattr(path, name, follow),
			Route::Provider(provider) => self.run(provider.get_xattr(path, name, follow)),
			Route::Mounted(_) => Err(unsupported("getxattr")),
		}
	}

	pub fn set_xattr(
		&self,
		path: impl AsRef<Path>,
		name: impl AsRef<OsStr>,
		value: &[u8],
		follow: bool,
	) -> io::Result<()> {
		let (path, name) = (path.as_ref(), name.as_ref());
		let route = self.fs.route(path)?;
		note_routed(&self.fs.scope, &route, FileAccess::Write, path);
		match route {
			Route::Native => native::set_xattr(path, name, value, follow),
			Route::Provider(provider) => self.run(provider.set_xattr(path, name, value, follow)),
			Route::Mounted(_) => Err(not_permitted()),
		}
	}

	pub fn remove_xattr(
		&self,
		path: impl AsRef<Path>,
		name: impl AsRef<OsStr>,
		follow: bool,
	) -> io::Result<()> {
		let (path, name) = (path.as_ref(), name.as_ref());
		let route = self.fs.route(path)?;
		note_routed(&self.fs.scope, &route, FileAccess::Write, path);
		match route {
			Route::Native => native::remove_xattr(path, name, follow),
			Route::Provider(provider) => self.run(provider.remove_xattr(path, name, follow)),
			Route::Mounted(_) => Err(not_permitted()),
		}
	}

	/// See [`Fs::make_fifo`].
	pub fn make_fifo(&self, path: impl AsRef<Path>, mode: u32) -> io::Result<()> {
		self.make_node(path, NodeKind::Fifo, mode)
	}

	/// See [`Fs::make_node`].
	pub fn make_node(&self, path: impl AsRef<Path>, kind: NodeKind, mode: u32) -> io::Result<()> {
		let path = path.as_ref();
		let route = self.fs.route(path)?;
		note_routed(&self.fs.scope, &route, FileAccess::Write, path);
		match route {
			Route::Native => native_make_node(&self.fs.scope, path, kind, mode),
			Route::Provider(provider) => self.run(provider.make_node(path, kind, mode)),
			Route::Mounted(_) => Err(already_exists()),
		}
	}
}
