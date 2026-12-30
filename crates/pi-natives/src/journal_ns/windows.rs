use std::{
	ffi::c_void,
	fs::{self, File, OpenOptions},
	io,
	os::windows::{ffi::OsStrExt, fs::OpenOptionsExt, io::AsRawHandle},
	path::{Path, PathBuf},
	ptr,
};

use windows::{
	Win32::{
		Foundation::HANDLE,
		Storage::FileSystem::{
			BY_HANDLE_FILE_INFORMATION, GetFileInformationByHandle, MOVE_FILE_FLAGS, MoveFileExW,
		},
		System::Com::CoTaskMemFree,
	},
	core::PCWSTR,
};
use windows_sys::Win32::{
	Foundation::{CloseHandle, ERROR_INSUFFICIENT_BUFFER, ERROR_SUCCESS, LocalFree},
	Security::{
		ACCESS_ALLOWED_ACE, ACE_HEADER, ACL,
		Authorization::{ConvertSidToStringSidW, GetNamedSecurityInfoW, SE_FILE_OBJECT},
		DACL_SECURITY_INFORMATION, GetAce, GetTokenInformation, OWNER_SECURITY_INFORMATION,
		TOKEN_QUERY, TOKEN_USER, TokenUser,
	},
	System::Threading::{GetCurrentProcess, OpenProcessToken},
	UI::Shell::{FOLDERID_ProgramData, SHGetKnownFolderPath},
};

use super::{AnchorState, EntryKind, Identity, Probe};
use crate::file_lock::windows::{PlatformFileLock, is_name_held, try_acquire_name};

const FILE_FLAG_BACKUP_SEMANTICS: u32 = 0x0200_0000;
const FILE_FLAG_OPEN_REPARSE_POINT: u32 = 0x0020_0000;
const FILE_READ_ATTRIBUTES: u32 = 0x0080;
const FILE_SHARE_ALL: u32 = 0x0000_0007;
const FILE_ATTRIBUTE_DIRECTORY: u32 = 0x0000_0010;
const FILE_ATTRIBUTE_REPARSE_POINT: u32 = 0x0000_0400;
const ERROR_DIRECTORY: i32 = 267;
const ERROR_STOPPED_ON_SYMLINK: i32 = 681;
/// `ACCESS_ALLOWED_ACE_TYPE` (winnt.h); defined here to avoid the
/// `Win32_System_SystemServices` feature for one constant.
const ACCESS_ALLOWED_ACE_TYPE: u8 = 0;
/// Rights that let another account change the anchor or its entries.
const WRITE_RIGHTS: u32 = 0x0000_0002 // FILE_WRITE_DATA / FILE_ADD_FILE
	| 0x0000_0004 // FILE_APPEND_DATA / FILE_ADD_SUBDIRECTORY
	| 0x0000_0010 // FILE_WRITE_EA
	| 0x0000_0040 // FILE_DELETE_CHILD
	| 0x0000_0100 // FILE_WRITE_ATTRIBUTES
	| 0x0001_0000 // DELETE
	| 0x0004_0000 // WRITE_DAC
	| 0x0008_0000 // WRITE_OWNER
	| 0x1000_0000 // GENERIC_ALL
	| 0x4000_0000; // GENERIC_WRITE
/// Accounts besides the anchor's own that may hold write rights: LocalSystem,
/// BUILTIN\Administrators, CREATOR OWNER.
const TRUSTED_SIDS: [&str; 3] = ["S-1-5-18", "S-1-5-32-544", "S-1-3-0"];

/// Errno-style name for a raw Win32 error.
pub const fn os_error_code(code: i32) -> Option<&'static str> {
	Some(match code {
		2 | 3 => "ENOENT",
		5 => "EACCES",
		17 => "EXDEV",
		32 | 33 => "EBUSY",
		50 => "ENOTSUP",
		80 | 183 => "EEXIST",
		ERROR_DIRECTORY => "ENOTDIR",
		ERROR_STOPPED_ON_SYMLINK | 1921 => "ELOOP",
		_ => return None,
	})
}

fn win_error(error: &windows::core::Error) -> io::Error {
	io::Error::from_raw_os_error(error.code().0 & 0xffff)
}

fn wide(path: &Path) -> Vec<u16> {
	path
		.as_os_str()
		.encode_wide()
		.chain(std::iter::once(0))
		.collect()
}

/// Opens a handle that only reads attributes, never blocks others (all share
/// modes), opens directories, and with `follow = false` opens a final
/// reparse point itself.
fn open_handle(path: &Path, follow: bool) -> io::Result<File> {
	let mut flags = FILE_FLAG_BACKUP_SEMANTICS;
	if !follow {
		flags |= FILE_FLAG_OPEN_REPARSE_POINT;
	}
	OpenOptions::new()
		.access_mode(FILE_READ_ATTRIBUTES)
		.share_mode(FILE_SHARE_ALL)
		.custom_flags(flags)
		.open(path)
}

fn handle_info(file: &File) -> io::Result<BY_HANDLE_FILE_INFORMATION> {
	let mut info = BY_HANDLE_FILE_INFORMATION::default();
	// SAFETY: `file` owns a live handle and `info` is a valid out-parameter for
	// the duration of the call.
	unsafe { GetFileInformationByHandle(HANDLE(file.as_raw_handle()), &raw mut info) }
		.map_err(|error| win_error(&error))?;
	Ok(info)
}

/// Volume serial number and file index: the values libuv reports as `dev`
/// and `ino`.
fn identity_of(info: &BY_HANDLE_FILE_INFORMATION) -> (u64, u64) {
	(
		u64::from(info.dwVolumeSerialNumber),
		(u64::from(info.nFileIndexHigh) << 32) | u64::from(info.nFileIndexLow),
	)
}

/// A directory opened by handle; its gate is the `Global\` name of its
/// identity.
pub struct Directory {
	_file:   File,
	volume:  u64,
	file_id: u64,
	gate:    Option<PlatformFileLock>,
}

impl Directory {
	pub fn open(path: &Path) -> io::Result<Self> {
		let file = open_handle(path, true)?;
		let info = handle_info(&file)?;
		if info.dwFileAttributes & FILE_ATTRIBUTE_DIRECTORY == 0 {
			return Err(io::Error::from_raw_os_error(ERROR_DIRECTORY));
		}
		let (volume, file_id) = identity_of(&info);
		Ok(Self { _file: file, volume, file_id, gate: None })
	}

	pub const fn identity(&self) -> (u64, u64) {
		(self.volume, self.file_id)
	}

	pub fn try_lock(&mut self) -> io::Result<bool> {
		if self.gate.is_some() {
			return Ok(true);
		}
		self.gate = try_acquire_name(&format!("omp-ns-dir-{}-{}", self.volume, self.file_id))?;
		Ok(self.gate.is_some())
	}

	pub fn unlock(&mut self) -> io::Result<()> {
		if let Some(mut gate) = self.gate.take() {
			gate.release()?;
		}
		Ok(())
	}
}

/// A lease on an existing record file, held by the `Global\<windowsKey>` name.
pub struct Lease {
	_file:   File,
	volume:  u64,
	file_id: u64,
	key:     String,
	held:    Option<PlatformFileLock>,
}

impl Lease {
	pub fn open_existing(path: &Path, windows_key: &str) -> io::Result<Self> {
		let file = open_handle(path, false)?;
		let info = handle_info(&file)?;
		if info.dwFileAttributes & FILE_ATTRIBUTE_REPARSE_POINT != 0 {
			return Err(io::Error::from_raw_os_error(ERROR_STOPPED_ON_SYMLINK));
		}
		if info.dwFileAttributes & FILE_ATTRIBUTE_DIRECTORY != 0 {
			return Err(io::Error::new(io::ErrorKind::IsADirectory, "lease target is a directory"));
		}
		let (volume, file_id) = identity_of(&info);
		Ok(Self { _file: file, volume, file_id, key: windows_key.to_owned(), held: None })
	}

	pub const fn identity(&self) -> (u64, u64) {
		(self.volume, self.file_id)
	}

	pub fn try_lock(&mut self) -> io::Result<bool> {
		if self.held.is_some() {
			return Ok(true);
		}
		self.held = try_acquire_name(&self.key)?;
		Ok(self.held.is_some())
	}

	pub fn unlock(&mut self) -> io::Result<()> {
		if let Some(mut held) = self.held.take() {
			held.release()?;
		}
		Ok(())
	}
}

pub fn probe(path: &Path, windows_key: &str) -> io::Result<Probe> {
	match fs::symlink_metadata(path) {
		Ok(_) => {},
		Err(error) if error.kind() == io::ErrorKind::NotFound => return Ok(Probe::Absent),
		Err(error) => return Err(error),
	}
	Ok(if is_name_held(windows_key)? {
		Probe::Held
	} else {
		Probe::Free
	})
}

pub fn identity(path: &Path, follow: bool) -> io::Result<Option<Identity>> {
	let metadata = if follow {
		fs::metadata(path)
	} else {
		fs::symlink_metadata(path)
	};
	let metadata = match metadata {
		Ok(metadata) => metadata,
		Err(error)
			if error.kind() == io::ErrorKind::NotFound
				|| error.raw_os_error() == Some(ERROR_DIRECTORY) =>
		{
			return Ok(None);
		},
		Err(error) => return Err(error),
	};
	let file = match open_handle(path, follow) {
		Ok(file) => file,
		Err(error) if error.kind() == io::ErrorKind::NotFound => return Ok(None),
		Err(error) => return Err(error),
	};
	let info = handle_info(&file)?;
	let (volume, file_id) = identity_of(&info);
	let file_type = metadata.file_type();
	let kind = if file_type.is_symlink() {
		EntryKind::Symlink
	} else if file_type.is_dir() {
		EntryKind::Directory
	} else if file_type.is_file() {
		EntryKind::File
	} else {
		EntryKind::Other
	};
	Ok(Some(Identity {
		volume,
		file_id,
		kind,
		nlink: u64::from(info.nNumberOfLinks),
		size: metadata.len(),
	}))
}

/// `MoveFileExW` without `MOVEFILE_REPLACE_EXISTING` or
/// `MOVEFILE_COPY_ALLOWED`: never replaces, never copies across volumes.
pub fn rename_no_replace(from: &Path, to: &Path) -> io::Result<()> {
	let from = wide(from);
	let to = wide(to);
	// SAFETY: both strings are live and NUL-terminated for the duration of the
	// call.
	unsafe { MoveFileExW(PCWSTR(from.as_ptr()), PCWSTR(to.as_ptr()), MOVE_FILE_FLAGS(0)) }
		.map_err(|error| win_error(&error))
}

/// The current account's SID string.
fn current_user_sid() -> io::Result<String> {
	let mut token = ptr::null_mut();
	// SAFETY: the pseudo handle needs no closing; `token` receives an owned
	// handle.
	if unsafe { OpenProcessToken(GetCurrentProcess(), TOKEN_QUERY, &raw mut token) } == 0 {
		return Err(io::Error::last_os_error());
	}
	let result = token_user_sid(token);
	// SAFETY: `token` is the handle opened above, closed exactly once.
	unsafe { CloseHandle(token) };
	result
}

fn token_user_sid(token: *mut c_void) -> io::Result<String> {
	let mut needed = 0_u32;
	// SAFETY: a size query with a null buffer of length zero.
	if unsafe { GetTokenInformation(token, TokenUser, ptr::null_mut(), 0, &raw mut needed) } == 0 {
		let error = io::Error::last_os_error();
		if error.raw_os_error() != Some(ERROR_INSUFFICIENT_BUFFER.cast_signed()) {
			return Err(error);
		}
	}
	// u64 elements keep the buffer aligned for the pointer-bearing TOKEN_USER.
	let mut buffer = vec![0_u64; (needed as usize).div_ceil(size_of::<u64>())];
	let length = u32::try_from(buffer.len() * size_of::<u64>()).expect("token buffer size");
	// SAFETY: `buffer` is writable for `length` bytes and outlives the call.
	if unsafe {
		GetTokenInformation(token, TokenUser, buffer.as_mut_ptr().cast(), length, &raw mut needed)
	} == 0
	{
		return Err(io::Error::last_os_error());
	}
	// SAFETY: the call filled `buffer` with a TOKEN_USER whose SID points into
	// it.
	let user = unsafe { &*buffer.as_ptr().cast::<TOKEN_USER>() };
	sid_string(user.User.Sid)
}

fn sid_string(sid: *mut c_void) -> io::Result<String> {
	let mut text = ptr::null_mut::<u16>();
	// SAFETY: `sid` points to a valid SID; `text` receives a LocalAlloc'd
	// string.
	if unsafe { ConvertSidToStringSidW(sid, &raw mut text) } == 0 {
		return Err(io::Error::last_os_error());
	}
	let mut length = 0;
	// SAFETY: `text` is NUL-terminated; reading stops at the terminator.
	while unsafe { *text.add(length) } != 0 {
		length += 1;
	}
	// SAFETY: `length` UTF-16 units precede the terminator.
	let value = String::from_utf16_lossy(unsafe { std::slice::from_raw_parts(text, length) });
	// SAFETY: `text` was allocated by ConvertSidToStringSidW and is freed once.
	unsafe { LocalFree(text.cast()) };
	Ok(value)
}

/// `%ProgramData%`, or the folder the shell names where the environment does
/// not: a process started with a cleared environment block has no
/// `ProgramData` variable, and the anchor is a real directory all the same.
pub fn program_data() -> Option<PathBuf> {
	match std::env::var_os("ProgramData") {
		Some(base) if !base.is_empty() => Some(PathBuf::from(base)),
		_ => known_program_data(),
	}
}

/// `FOLDERID_ProgramData` from the shell, for a process whose environment does
/// not name it.
fn known_program_data() -> Option<PathBuf> {
	let folder = FOLDERID_ProgramData;
	let mut text = ptr::null_mut::<u16>();
	// SAFETY: `folder` outlives the call; a null token means this process's
	// user; `text` receives a CoTaskMemAlloc'd string, freed below.
	let status =
		unsafe { SHGetKnownFolderPath(&raw const folder, 0, ptr::null_mut(), &raw mut text) };
	if status < 0 || text.is_null() {
		return None;
	}
	let mut length = 0;
	// SAFETY: `text` is NUL-terminated; reading stops at the terminator.
	while unsafe { *text.add(length) } != 0 {
		length += 1;
	}
	// SAFETY: `length` UTF-16 units precede the terminator.
	let value = String::from_utf16_lossy(unsafe { std::slice::from_raw_parts(text, length) });
	// SAFETY: `text` was allocated by SHGetKnownFolderPath and is freed once.
	unsafe { CoTaskMemFree(Some(text.cast::<c_void>().cast_const())) };
	if value.is_empty() {
		return None;
	}
	Some(PathBuf::from(value))
}

/// `%ProgramData%\omp\session-locks\<SID>` and the SID.
pub fn anchor_location() -> io::Result<(Option<PathBuf>, String)> {
	let sid = current_user_sid()?;
	let path = program_data().map(|base| base.join("omp").join("session-locks").join(&sid));
	Ok((path, sid))
}

/// State of the anchor at `path` for the account `account` (a SID string).
/// Never creates it. Insecure: not a plain directory, no DACL, or an allow
/// entry granting write rights to an account other than the owner,
/// LocalSystem, Administrators or CREATOR OWNER.
pub fn anchor_state(path: &Path, account: &str) -> io::Result<AnchorState> {
	let metadata = match fs::symlink_metadata(path) {
		Ok(metadata) => metadata,
		Err(error) if error.kind() == io::ErrorKind::NotFound => return Ok(AnchorState::Missing),
		Err(error) => return Err(error),
	};
	if !metadata.file_type().is_dir() {
		return Ok(AnchorState::InsecureMode);
	}
	let name = wide(path);
	let mut owner = ptr::null_mut();
	let mut dacl = ptr::null_mut::<ACL>();
	let mut descriptor = ptr::null_mut();
	// SAFETY: `name` is NUL-terminated; every out-parameter is valid; the
	// descriptor that owns `owner` and `dacl` is freed below.
	let status = unsafe {
		GetNamedSecurityInfoW(
			name.as_ptr(),
			SE_FILE_OBJECT,
			OWNER_SECURITY_INFORMATION | DACL_SECURITY_INFORMATION,
			&raw mut owner,
			ptr::null_mut(),
			&raw mut dacl,
			ptr::null_mut(),
			&raw mut descriptor,
		)
	};
	if status != ERROR_SUCCESS {
		return Err(io::Error::from_raw_os_error(status.cast_signed()));
	}
	let state = dacl_state(owner, dacl, account);
	// SAFETY: `descriptor` was allocated by GetNamedSecurityInfoW and is freed
	// once.
	unsafe { LocalFree(descriptor) };
	state
}

fn dacl_state(owner: *mut c_void, dacl: *mut ACL, account: &str) -> io::Result<AnchorState> {
	if sid_string(owner)? != account {
		return Ok(AnchorState::WrongOwner);
	}
	if dacl.is_null() {
		return Ok(AnchorState::InsecureMode);
	}
	// SAFETY: `dacl` points into the live security descriptor.
	let count = unsafe { (*dacl).AceCount };
	for index in 0..u32::from(count) {
		let mut ace = ptr::null_mut();
		// SAFETY: `index` is below the ACL's entry count.
		if unsafe { GetAce(dacl, index, &raw mut ace) } == 0 {
			return Err(io::Error::last_os_error());
		}
		// SAFETY: every ACE starts with an ACE_HEADER.
		let header = unsafe { &*ace.cast::<ACE_HEADER>() };
		if header.AceType != ACCESS_ALLOWED_ACE_TYPE {
			continue;
		}
		// SAFETY: an ACCESS_ALLOWED_ACE_TYPE entry has the ACCESS_ALLOWED_ACE
		// layout.
		let allowed = unsafe { &*ace.cast::<ACCESS_ALLOWED_ACE>() };
		if allowed.Mask & WRITE_RIGHTS == 0 {
			continue;
		}
		let sid = sid_string((&raw const allowed.SidStart).cast_mut().cast())?;
		if sid != account && !TRUSTED_SIDS.contains(&sid.as_str()) {
			return Ok(AnchorState::InsecureMode);
		}
	}
	Ok(AnchorState::Ok)
}
