//! The point in a run, after its script's last write, from which a test on
//! the paused clock counts its times.
//!
//! On macOS and Windows a thread of its own writes a run's output
//! (`sys::fs::BlockingWriter`), and tokio's paused clock does not wait for
//! that thread: while the script writes, the clock can move to any timer that
//! is set. A script that ends with its [`Checkpoint`] has all its output in
//! the run's pipe there, so the timers that start there find it written.

use std::{io, path::Path, sync::Arc, time::Duration};

use async_trait::async_trait;
use omp_vfs::{
	File, FileKind, FileSystem, FileType, Fs, Metadata, OpenOptions, Permissions, ReadDir,
	is_virtual_path, unsupported,
};
use tokio_util::sync::CancellationToken;

use crate::{
	cancel::{CancelToken, Deadline},
	commands::{
		SessionCommandFuture, SessionCommandHandler, SessionCommandRequest, SessionCommandResult,
		SessionCommands,
	},
};

/// One run's checkpoint. Its script reaches it with the command `written`
/// ([`Self::commands`]) or, in a run that takes no session commands, with
/// `test -e written://done` ([`Self::filesystem`]).
#[derive(Debug)]
pub struct Checkpoint {
	deadline: Option<Arc<Deadline>>,
	reached:  CancellationToken,
}

impl Checkpoint {
	/// A checkpoint, and the token of its run, whose `timeout` starts there.
	#[must_use]
	pub fn new(timeout: Option<Duration>) -> (Arc<Self>, CancelToken) {
		let deadline = timeout.map(|timeout| Arc::new(Deadline::new(timeout)));
		if let Some(deadline) = &deadline {
			deadline.pause();
		}
		let checkpoint =
			Arc::new(Self { deadline: deadline.clone(), reached: CancellationToken::new() });
		(checkpoint, CancelToken::with_deadline(deadline))
	}

	/// A token cancelled once the script reaches the checkpoint.
	#[must_use]
	pub fn reached(&self) -> CancellationToken {
		self.reached.clone()
	}

	/// The session command `written`.
	#[must_use]
	pub fn commands(self: Arc<Self>) -> SessionCommands {
		SessionCommands::new(["written".to_owned()], self)
	}

	/// The host's files, and `written://done`.
	#[must_use]
	pub fn filesystem(self: Arc<Self>) -> Fs {
		Fs::new(self)
	}

	fn reach(&self) {
		if let Some(deadline) = &self.deadline {
			deadline.resume();
		}
		self.reached.cancel();
	}
}

impl SessionCommandHandler for Checkpoint {
	fn call(&self, _request: SessionCommandRequest) -> SessionCommandFuture {
		self.reach();
		Box::pin(async {
			Ok(SessionCommandResult {
				stdout:    String::new(),
				stderr:    String::new(),
				exit_code: 0,
			})
		})
	}
}

#[async_trait]
impl FileSystem for Checkpoint {
	fn is_native_local(&self, path: &Path) -> bool {
		!is_virtual_path(path)
	}

	async fn open(&self, _path: &Path, _options: &OpenOptions) -> io::Result<File> {
		Err(unsupported("open"))
	}

	async fn metadata(&self, path: &Path) -> io::Result<Metadata> {
		if path != Path::new("written://done") {
			return Err(io::ErrorKind::NotFound.into());
		}
		self.reach();
		Ok(Metadata::new(FileType::from_kind(FileKind::File), 0, Permissions::from_mode(0o444)))
	}

	async fn read_dir(&self, _path: &Path) -> io::Result<ReadDir> {
		Err(unsupported("read_dir"))
	}
}
