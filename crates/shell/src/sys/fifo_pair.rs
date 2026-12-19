//! macOS: a pipe with private open file descriptions, made as a FIFO.
//!
//! On macOS `/dev/fd/N` duplicates the descriptor and shares its
//! description, so a second description of an anonymous pipe's end cannot be
//! opened. A FIFO can be opened as often as one likes: [`fifo_descriptions`]
//! makes one in a private directory and opens it four times. Its name stays
//! there while the [`FifoName`] it returns lives, so the feed can open it for
//! writing again ([`FifoName::kick`]); dropping that removes the FIFO and
//! the directory, and the pipe lives on only in its open file descriptions.
//! A process that dies before then leaves the empty FIFO in its directory
//! under the temporary directory.
//!
//! After `mkdtemp`, the directory is opened without following a symbolic
//! link and checked to be ours with no access for anyone else, and each end
//! is opened through that descriptor, without following a symbolic link, and
//! checked to be the FIFO made there. Where another user can rename entries
//! of the temporary directory, a directory or a `pipe` they put in place of
//! ours is refused, not opened.

use std::{
	ffi::{CStr, CString, OsString},
	fs, io,
	mem::MaybeUninit,
	os::{
		fd::{AsRawFd, FromRawFd, OwnedFd, RawFd},
		unix::ffi::{OsStrExt, OsStringExt},
	},
	path::{Path, PathBuf},
};

/// The FIFO's name in its directory.
const NAME: &CStr = c"pipe";

/// Four open file descriptions of a new FIFO: the shell's non-blocking
/// read and write ones, then the externals' blocking read and write ones,
/// all close-on-exec; and the FIFO's name in its directory (mode 0700,
/// under `tmp`), which the [`FifoName`] removes, with the directory, when
/// it is dropped. On a failure nothing stays behind.
pub(crate) fn fifo_descriptions(tmp: &Path) -> io::Result<([fs::File; 4], FifoName)> {
	let template = CString::new(tmp.join("obash-pipe.XXXXXX").as_os_str().as_bytes())?;
	let mut name = template.into_bytes_with_nul();
	// SAFETY: `name` is a NUL-terminated template that `mkdtemp` fills in
	// place.
	if unsafe { libc::mkdtemp(name.as_mut_ptr().cast()) }.is_null() {
		return Err(io::Error::last_os_error());
	}
	name.pop();
	let dir_path = PathBuf::from(OsString::from_vec(name));
	let dir = match private_dir(&dir_path) {
		Ok(dir) => dir,
		Err(e) => {
			let _ = fs::remove_dir(&dir_path);
			return Err(e);
		},
	};
	match fifo_ends(&dir, &dir_path.join("pipe")) {
		Ok((ends, made)) => Ok((ends, FifoName { dir, dir_path, made })),
		Err(e) => {
			remove(&dir, &dir_path);
			Err(e)
		},
	}
}

/// The name of a FIFO [`fifo_descriptions`] made, in its private directory.
/// Dropped, it removes the FIFO and the directory.
pub(crate) struct FifoName {
	/// The private directory, held open.
	dir:      OwnedFd,
	/// Its path, for its removal.
	dir_path: PathBuf,
	/// The FIFO made there (device and inode), which [`Self::kick`] checks.
	made:     libc::stat,
}

impl FifoName {
	/// Open the FIFO for writing and close it at once. With no other writer
	/// left, XNU's `fifo_close` marks its read socket at end of file again
	/// and wakes every reader asleep in it (`socantrcvmore`,
	/// `bsd/miscfs/fifofs/fifo_vnops.c` 511-518 in xnu-12377.121.6); the
	/// first of them to return takes the end of file, which `fifo_read` then
	/// clears (359-366). The open takes the mark away first (`fifo_open`,
	/// 242-253) and does not block; it would fail with `ENXIO` with no read
	/// description left (268-273), which cannot be while the feed's drain
	/// holds one.
	///
	/// # Errors
	///
	/// When the FIFO cannot be opened, or what opens is not the FIFO made.
	pub(crate) fn kick(&self) -> io::Result<()> {
		open_end(&self.dir, &self.made, libc::O_WRONLY).map(drop)
	}
}

impl Drop for FifoName {
	fn drop(&mut self) {
		remove(&self.dir, &self.dir_path);
	}
}

/// Remove the FIFO from the directory `dir` and the directory at `dir_path`.
fn remove(dir: &OwnedFd, dir_path: &Path) {
	// SAFETY: a descriptor we own and a NUL-terminated name.
	unsafe { libc::unlinkat(dir.as_raw_fd(), NAME.as_ptr(), 0) };
	let _ = fs::remove_dir(dir_path);
}

/// The directory at `path`, opened without following a symbolic link and
/// checked to be a directory of ours that no one else can enter.
fn private_dir(path: &Path) -> io::Result<OwnedFd> {
	let c = CString::new(path.as_os_str().as_bytes())?;
	// SAFETY: a NUL-terminated path; the new descriptor is owned below.
	let fd = unsafe {
		libc::open(
			c.as_ptr(),
			libc::O_RDONLY | libc::O_DIRECTORY | libc::O_NOFOLLOW | libc::O_CLOEXEC,
		)
	};
	if fd < 0 {
		return Err(io::Error::last_os_error());
	}
	// SAFETY: `open` returned a new descriptor that nothing else owns.
	let dir = unsafe { OwnedFd::from_raw_fd(fd) };
	let st = fstat(dir.as_raw_fd())?;
	// SAFETY: geteuid cannot fail.
	let me = unsafe { libc::geteuid() };
	if st.st_mode & libc::S_IFMT != libc::S_IFDIR || st.st_uid != me || st.st_mode & 0o077 != 0 {
		return Err(io::Error::new(
			io::ErrorKind::PermissionDenied,
			format!("{}: not a private directory of ours", path.display()),
		));
	}
	Ok(dir)
}

/// The four ends of a FIFO made at `path`, whose directory is `dir`: each
/// opened through `dir` and checked to be that FIFO ([`open_end`]); and
/// the FIFO's status as made.
fn fifo_ends(dir: &OwnedFd, path: &Path) -> io::Result<([fs::File; 4], libc::stat)> {
	let c = CString::new(path.as_os_str().as_bytes())?;
	// SAFETY: a NUL-terminated path.
	if unsafe { libc::mkfifo(c.as_ptr(), 0o600) } < 0 {
		return Err(io::Error::last_os_error());
	}
	let made = stat_at(dir)?;
	// The shell's read end first: a FIFO's non-blocking read open needs no
	// writer, and every write open after it finds a reader (one with none
	// fails with `ENXIO`).
	let ours_read = open_end(dir, &made, libc::O_RDONLY)?;
	let ours_write = open_end(dir, &made, libc::O_WRONLY)?;
	let theirs_read = blocking(open_end(dir, &made, libc::O_RDONLY)?)?;
	let theirs_write = blocking(open_end(dir, &made, libc::O_WRONLY)?)?;
	Ok(([ours_read, ours_write, theirs_read, theirs_write], made))
}

/// `pipe` in `dir`, opened non-blocking with `access`, without following a
/// symbolic link, and checked to be the FIFO `made` describes (same device
/// and inode) twice: by its name before the open, so a name already put in
/// the FIFO's place is not opened (an open of a device or another FIFO has
/// effects of its own); and by the open descriptor after it, which decides,
/// as the name can change between the look and the open. The first look
/// narrows that window; it does not close it.
fn open_end(dir: &OwnedFd, made: &libc::stat, access: libc::c_int) -> io::Result<fs::File> {
	let same = |st: &libc::stat| {
		st.st_mode & libc::S_IFMT == libc::S_IFIFO
			&& st.st_dev == made.st_dev
			&& st.st_ino == made.st_ino
	};
	let refused =
		|| io::Error::new(io::ErrorKind::PermissionDenied, "pipe: not the FIFO made for the pipe");
	if !same(&stat_at(dir)?) {
		return Err(refused());
	}
	let flags = access | libc::O_NONBLOCK | libc::O_NOFOLLOW | libc::O_CLOEXEC;
	// SAFETY: a descriptor we own and a NUL-terminated name; the new
	// descriptor is owned below.
	let fd = unsafe { libc::openat(dir.as_raw_fd(), NAME.as_ptr(), flags) };
	if fd < 0 {
		return Err(io::Error::last_os_error());
	}
	// SAFETY: `openat` returned a new descriptor that nothing else owns.
	let file = unsafe { fs::File::from_raw_fd(fd) };
	if !same(&fstat(file.as_raw_fd())?) {
		return Err(refused());
	}
	Ok(file)
}

/// The status of `pipe` in `dir`, not following a symbolic link.
fn stat_at(dir: &OwnedFd) -> io::Result<libc::stat> {
	let mut st = MaybeUninit::<libc::stat>::uninit();
	// SAFETY: fstatat fills `st` for a name in a directory we hold open.
	if unsafe {
		libc::fstatat(dir.as_raw_fd(), NAME.as_ptr(), st.as_mut_ptr(), libc::AT_SYMLINK_NOFOLLOW)
	} < 0
	{
		return Err(io::Error::last_os_error());
	}
	// SAFETY: filled by the successful call.
	Ok(unsafe { st.assume_init() })
}

/// The status of the open descriptor `fd`.
fn fstat(fd: RawFd) -> io::Result<libc::stat> {
	let mut st = MaybeUninit::<libc::stat>::uninit();
	// SAFETY: fstat fills `st` for an open descriptor.
	if unsafe { libc::fstat(fd, st.as_mut_ptr()) } < 0 {
		return Err(io::Error::last_os_error());
	}
	// SAFETY: filled by the successful call.
	Ok(unsafe { st.assume_init() })
}

/// `file` with `O_NONBLOCK` cleared on its description.
fn blocking(file: fs::File) -> io::Result<fs::File> {
	let fd = file.as_raw_fd();
	// SAFETY: fcntl on a descriptor we own, of a description only it has.
	let flags = unsafe { libc::fcntl(fd, libc::F_GETFL) };
	// SAFETY: as above.
	if flags < 0 || unsafe { libc::fcntl(fd, libc::F_SETFL, flags & !libc::O_NONBLOCK) } < 0 {
		return Err(io::Error::last_os_error());
	}
	Ok(file)
}

#[cfg(test)]
mod tests {
	use std::{
		io::{Read, Write},
		os::unix::fs::{OpenOptionsExt, PermissionsExt},
	};

	use super::*;

	fn status(file: &fs::File) -> i32 {
		// SAFETY: F_GETFL only reads the flags of a descriptor the file owns.
		unsafe { libc::fcntl(file.as_raw_fd(), libc::F_GETFL) }
	}

	fn cloexec(file: &fs::File) -> bool {
		// SAFETY: F_GETFD only reads the flags of a descriptor the file owns.
		unsafe { libc::fcntl(file.as_raw_fd(), libc::F_GETFD) & libc::FD_CLOEXEC != 0 }
	}

	fn mkfifo(path: &Path) {
		let c = CString::new(path.as_os_str().as_bytes()).unwrap();
		// SAFETY: a NUL-terminated path.
		assert_eq!(unsafe { libc::mkfifo(c.as_ptr(), 0o600) }, 0, "mkfifo {}", path.display());
	}

	// Failure mode: an end with the wrong blocking mode (the shell's would
	// block the engine, an external's would see `EAGAIN`), or one a child
	// inherits.
	#[test]
	fn the_shells_descriptions_are_nonblocking_the_externals_blocking_all_close_on_exec() {
		let tmp = tempfile::tempdir().unwrap();
		let (ends, _name) = fifo_descriptions(tmp.path()).unwrap();
		let nonblocking: Vec<bool> = ends
			.iter()
			.map(|f| status(f) & libc::O_NONBLOCK != 0)
			.collect();
		assert_eq!(nonblocking, [true, true, false, false]);
		assert!(ends.iter().all(cloexec), "every description is close-on-exec");
		let access: Vec<i32> = ends.iter().map(|f| status(f) & libc::O_ACCMODE).collect();
		assert_eq!(access, [libc::O_RDONLY, libc::O_WRONLY, libc::O_RDONLY, libc::O_WRONLY]);
	}

	// Failure mode: the four descriptions are not one pipe. Each side's bytes
	// are counted in the other side's read description (`FIONREAD`) before
	// they are read, so descriptions of another pipe fail here at once, not in
	// a blocking read that no byte reaches.
	#[test]
	fn the_four_descriptions_are_one_pipe() {
		let tmp = tempfile::tempdir().unwrap();
		let ([mut ours_read, mut ours_write, mut theirs_read, mut theirs_write], _name) =
			fifo_descriptions(tmp.path()).unwrap();
		// The bytes waiting in the pipe of `file`, a read description.
		let waiting = |file: &fs::File| {
			let mut n: libc::c_int = 0;
			// SAFETY: FIONREAD stores one int through the pointer.
			let r = unsafe { libc::ioctl(file.as_raw_fd(), libc::FIONREAD, &raw mut n) };
			assert_eq!(r, 0, "FIONREAD: {}", io::Error::last_os_error());
			usize::try_from(n).unwrap()
		};
		ours_write.write_all(b"to the externals").unwrap();
		let n = waiting(&theirs_read);
		assert_eq!(n, 16, "the shell's bytes wait in the externals' read description");
		let mut got = vec![0u8; n];
		theirs_read.read_exact(&mut got).unwrap();
		assert_eq!(got, b"to the externals");
		theirs_write.write_all(b"to the shell").unwrap();
		let n = waiting(&ours_read);
		assert_eq!(n, 12, "the externals' bytes wait in the shell's read description");
		let mut got = vec![0u8; n];
		ours_read.read_exact(&mut got).unwrap();
		assert_eq!(got, b"to the shell");
	}

	// Failure mode: the FIFO or its directory stays behind once its name is
	// dropped, or after a failure; or the name goes while the feed may still
	// need to open the FIFO again (`FifoName::kick`).
	#[test]
	fn nothing_stays_behind_once_the_name_is_dropped() {
		let tmp = tempfile::tempdir().unwrap();
		let left = || fs::read_dir(tmp.path()).unwrap().count();
		let ([_, mut ours_write, mut theirs_read, ..], name) = fifo_descriptions(tmp.path()).unwrap();
		assert_eq!(left(), 1, "the directory, with the FIFO, stays while the name lives");
		name.kick().expect("the FIFO opens for writing again");
		drop(name);
		assert_eq!(left(), 0, "the FIFO and its directory go with the name");
		ours_write.write_all(b"still one pipe").unwrap();
		let mut got = [0u8; 14];
		theirs_read.read_exact(&mut got).unwrap();
		assert_eq!(&got, b"still one pipe", "the open descriptions outlive the name");
		assert!(fifo_descriptions(&tmp.path().join("missing")).is_err());
		assert_eq!(left(), 0, "a failure leaves nothing");
	}

	// Failure mode: a name put in the FIFO's place before the kick is opened
	// before it is found to be another file, so its open's own effects (a
	// writer that comes and goes for its readers, a device opened) happen.
	// Here the name is another FIFO, with no reader: an open for writing of
	// it would fail with `ENXIO`; refused before any open, the kick fails as
	// refused. (A name changed between the look and the open is opened, and
	// refused by the look at the open descriptor: `open_end`.)
	#[test]
	fn a_name_replaced_before_the_look_is_not_opened() {
		let tmp = tempfile::tempdir().unwrap();
		let (_ends, name) = fifo_descriptions(tmp.path()).unwrap();
		let pipe = name.dir_path.join("pipe");
		fs::remove_file(&pipe).unwrap();
		let c = CString::new(pipe.as_os_str().as_bytes()).unwrap();
		// SAFETY: a NUL-terminated path.
		assert_eq!(unsafe { libc::mkfifo(c.as_ptr(), 0o600) }, 0, "another FIFO in its place");
		let err = name.kick().unwrap_err();
		assert_eq!(err.kind(), io::ErrorKind::PermissionDenied, "refused before it is opened: {err}");
	}

	// Failure mode: the directory is opened through a symbolic link put in
	// its place, or is one that someone else can enter, so another user's
	// `pipe` could be opened in it.
	#[test]
	fn only_a_private_directory_of_ours_is_taken() {
		let tmp = tempfile::tempdir().unwrap();
		let dir = tmp.path().join("d");
		fs::create_dir(&dir).unwrap();
		fs::set_permissions(&dir, fs::Permissions::from_mode(0o700)).unwrap();
		assert!(private_dir(&dir).is_ok(), "ours, mode 0700");
		let link = tmp.path().join("link");
		std::os::unix::fs::symlink(&dir, &link).unwrap();
		assert!(private_dir(&link).is_err(), "a symbolic link to it is refused");
		fs::set_permissions(&dir, fs::Permissions::from_mode(0o755)).unwrap();
		let err = private_dir(&dir).unwrap_err();
		assert_eq!(err.kind(), io::ErrorKind::PermissionDenied, "others can enter: {err}");
	}

	// Failure mode: an end is opened through a symbolic link, or is a file
	// other than the FIFO made (put in its place), so the pump writes into,
	// or the shell reads from, what another user chose.
	#[test]
	fn an_end_that_is_not_the_fifo_made_is_refused() {
		let tmp = tempfile::tempdir().unwrap();
		let dir_path = tmp.path().join("d");
		fs::create_dir(&dir_path).unwrap();
		fs::set_permissions(&dir_path, fs::Permissions::from_mode(0o700)).unwrap();
		let dir = private_dir(&dir_path).unwrap();
		let other = tmp.path().join("other");
		mkfifo(&other);
		let stat_of = |path: &Path| {
			let file = fs::OpenOptions::new()
				.read(true)
				.custom_flags(libc::O_NONBLOCK)
				.open(path)
				.unwrap();
			fstat(file.as_raw_fd()).unwrap()
		};
		let made = stat_of(&other);
		let pipe = dir_path.join("pipe");
		// A symbolic link to the very FIFO `made` describes.
		std::os::unix::fs::symlink(&other, &pipe).unwrap();
		assert!(open_end(&dir, &made, libc::O_RDONLY).is_err(), "a symbolic link is not followed");
		fs::remove_file(&pipe).unwrap();
		// Another FIFO in its place.
		mkfifo(&pipe);
		let err = open_end(&dir, &made, libc::O_RDONLY).unwrap_err();
		assert_eq!(err.kind(), io::ErrorKind::PermissionDenied, "another FIFO: {err}");
		fs::remove_file(&pipe).unwrap();
		// A regular file in its place.
		fs::write(&pipe, b"x").unwrap();
		let err = open_end(&dir, &made, libc::O_RDONLY).unwrap_err();
		assert_eq!(err.kind(), io::ErrorKind::PermissionDenied, "a regular file: {err}");
		fs::remove_file(&pipe).unwrap();
		// The FIFO itself, put back under its name, opens.
		fs::rename(&other, &pipe).unwrap();
		assert!(open_end(&dir, &made, libc::O_RDONLY).is_ok(), "the FIFO made opens");
	}
}
