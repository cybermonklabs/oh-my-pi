//! The omp log file the addon writes its own records to.
//!
//! The JS logger names the part it is writing each time it opens one
//! (`setNativeLogFile`): its first part, and the part after each size or
//! local-day rotation, in the logs directory it resolved for the profile and
//! config root in use. A record goes to the part named last, so it is in the
//! file the logger writes now. A process that names no part has no omp log
//! file, and the addon writes none.

use std::path::PathBuf;

use napi_derive::napi;
use parking_lot::Mutex;

/// The part the JS logger named last.
static LOG_FILE: Mutex<Option<PathBuf>> = Mutex::new(None);

/// Name the omp log file this process's logger is writing.
///
/// The addon writes its own records there (the PTY descriptor warning); none
/// when `path` is absent. The JS logger calls it each time it opens a part.
#[napi]
pub fn set_native_log_file(path: Option<String>) {
	*LOG_FILE.lock() = path.map(PathBuf::from);
}

/// Append a `warn` record of `message` to the part named last, in the form
/// of the JS logger's records: one JSON line. `Ok(false)` when no part is
/// named; the file and the error when it could not take the record.
#[cfg(unix)]
pub(crate) fn warn(message: &str) -> Result<bool, String> {
	use std::{
		fs::OpenOptions,
		io::Write as _,
		os::unix::fs::OpenOptionsExt,
		time::{SystemTime, UNIX_EPOCH},
	};

	let Some(path) = LOG_FILE.lock().clone() else {
		return Ok(false);
	};
	let now = SystemTime::now()
		.duration_since(UNIX_EPOCH)
		.unwrap_or_default();
	let secs = libc::time_t::try_from(now.as_secs()).unwrap_or(0);
	// SAFETY: an all-zero tm is a valid value for gmtime_r to fill.
	let mut utc: libc::tm = unsafe { std::mem::zeroed() };
	// SAFETY: reads one live time_t and fills one live tm.
	unsafe { libc::gmtime_r(&raw const secs, &raw mut utc) };
	let timestamp = format!(
		"{:04}-{:02}-{:02}T{:02}:{:02}:{:02}.{:03}Z",
		utc.tm_year + 1900,
		utc.tm_mon + 1,
		utc.tm_mday,
		utc.tm_hour,
		utc.tm_min,
		utc.tm_sec,
		now.subsec_millis()
	);
	let record = format!(
		"{{\"timestamp\":\"{timestamp}\",\"level\":\"warn\",\"pid\":{},\"message\":{}}}\n",
		std::process::id(),
		json_string(message)
	);
	let failed = |err: std::io::Error| format!("{}: {err}", path.display());
	// Not blocking on the open, and only a regular file, as the logger opens
	// its parts: a FIFO put under the name would hold the PTY call.
	let mut file = OpenOptions::new()
		.create(true)
		.append(true)
		.custom_flags(libc::O_NONBLOCK)
		.open(&path)
		.map_err(failed)?;
	if !file.metadata().map_err(failed)?.is_file() {
		return Err(format!("{}: not a regular file", path.display()));
	}
	file.write_all(record.as_bytes()).map_err(failed)?;
	Ok(true)
}

/// `text` as a JSON string.
#[cfg(unix)]
fn json_string(text: &str) -> String {
	use std::fmt::Write as _;

	let mut out = String::with_capacity(text.len() + 2);
	out.push('"');
	for c in text.chars() {
		match c {
			'"' => out.push_str("\\\""),
			'\\' => out.push_str("\\\\"),
			c if u32::from(c) < 0x20 => {
				let _ = write!(out, "\\u{:04x}", u32::from(c));
			},
			c => out.push(c),
		}
	}
	out.push('"');
	out
}
