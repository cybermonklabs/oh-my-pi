//! pi's extra commands for an embedding shell.
//!
//! The extras are the in-process utilities (`cat`, `sort`, `grep`, `sed`, …)
//! and the process builtins (`ps`, `top`, `sleep`, `pgrep`, `pkill`,
//! `pidwait`). A host fills an [`Invocation`] and awaits [`run`]; one table,
//! [`extras`], names every extra this build compiled.
//!
//! [`run`] must be awaited on a tokio runtime: synchronous utilities run on its
//! blocking pool, and process builtins use its timers.

use std::sync::LazyLock;

use futures::future::BoxFuture;

#[allow(unused_imports, reason = "the table names whichever modules the enabled features compile")]
use super::*;
pub use crate::{
	host::{CommandRunner, CommandStatus, EnvChange, Invocation, ShellCommand},
	locale::{ctype_is_utf8_in, gnu_quote, gnu_quote_shell},
	openfile::Fd,
};
#[allow(unused_imports, reason = "used by whichever table entries the enabled features compile")]
use crate::host::{AsyncUtility, Process, Utility, run_async_utility, run_process, run_utility};

/// Invokes `$callback!` with one line per extra:
/// `kind [cfg predicate] "name" type;`.
///
/// Kinds:
/// - `utility` / `async_utility`: a [`Utility`] / [`AsyncUtility`].
/// - `process`: a [`Process`] builtin.
///
/// The predicate is the cargo feature (and platform) gate the module itself
/// is compiled under.
macro_rules! for_each_extra {
	($callback:ident) => {
		$callback! {
			async_utility [feature = "util.ast-grep"] "ast-grep" ast_grep::AstGrep;
			async_utility [feature = "util.ast-grep"] "sg" ast_grep::AstGrep;
			utility [feature = "util.b2sum"] "b2sum" b2sum::B2sum;
			utility [feature = "util.base32"] "base32" base32::Base32;
			utility [feature = "util.base64"] "base64" base64::Base64;
			utility [feature = "util.basename"] "basename" basename::Basename;
			utility [feature = "util.cat"] "cat" cat::Cat;
			utility [all(feature = "util.chmod", unix)] "chmod" chmod::Chmod;
			utility [feature = "util.cksum"] "cksum" cksum::Cksum;
			utility [feature = "util.cmp"] "cmp" cmp::Cmp;
			utility [feature = "util.comm"] "comm" comm::Comm;
			utility [feature = "util.cp"] "cp" cp::Cp;
			utility [feature = "util.combine"] "combine" combine::Combine;
			utility [feature = "util.cut"] "cut" cut::Cut;
			utility [feature = "util.date"] "date" date::Date;
			utility [feature = "util.dd"] "dd" dd::Dd;
			utility [feature = "util.df"] "df" df::Df;
			utility [feature = "util.diff"] "diff" diff::Diff;
			utility [feature = "util.dirname"] "dirname" dirname::Dirname;
			utility [feature = "util.du"] "du" du::Du;
			utility [feature = "util.env"] "env" env::Env;
			utility [all(feature = "util.errno", unix)] "errno" errno::Errno;
			async_utility [feature = "util.fd"] "fd" fd::FdCli;
			async_utility [feature = "util.find"] "find" find::Find;
			utility [feature = "util.fold"] "fold" fold::Fold;
			async_utility [feature = "util.grep"] "grep" grep::Grep;
			async_utility [feature = "util.rg"] "rg" rg::Rg;
			utility [feature = "util.head"] "head" head::Head;
			utility [feature = "util.hostname"] "hostname" hostname::Hostname;
			utility [all(feature = "util.id", unix)] "id" id::Id;
			utility [feature = "util.ifne"] "ifne" ifne::Ifne;
			utility [feature = "util.isutf8"] "isutf8" isutf8::Isutf8;
			utility [feature = "util.jq"] "jq" jq::Jq;
			utility [feature = "util.ln"] "ln" ln::Ln;
			utility [feature = "util.ls"] "ls" ls::Ls;
			utility [feature = "util.md5sum"] "md5sum" md5sum::Md5sum;
			utility [feature = "util.mkdir"] "mkdir" mkdir::Mkdir;
			utility [feature = "util.mktemp"] "mktemp" mktemp::Mktemp;
			utility [feature = "util.mv"] "mv" mv::Mv;
			utility [feature = "util.nl"] "nl" nl::Nl;
			utility [feature = "util.nproc"] "nproc" nproc::Nproc;
			utility [feature = "util.od"] "od" od::Od;
			utility [feature = "util.paste"] "paste" paste::Paste;
			utility [feature = "util.printenv"] "printenv" printenv::Printenv;
			utility [feature = "util.readlink"] "readlink" readlink::Readlink;
			utility [feature = "util.realpath"] "realpath" realpath::Realpath;
			utility [feature = "util.rm"] "rm" rm::Rm;
			utility [feature = "util.rmdir"] "rmdir" rmdir::Rmdir;
			utility [all(feature = "util.rsync", any(unix, windows))] "rsync" rsync::Rsync;
			utility [feature = "util.sd"] "sd" sd::Sd;
			utility [feature = "util.sed"] "sed" sed::Sed;
			utility [feature = "util.seq"] "seq" seq::Seq;
			utility [feature = "util.sha1sum"] "sha1sum" sha1sum::Sha1sum;
			utility [feature = "util.sha224sum"] "sha224sum" sha224sum::Sha224sum;
			utility [feature = "util.sha256sum"] "sha256sum" sha256sum::Sha256sum;
			utility [feature = "util.sha384sum"] "sha384sum" sha384sum::Sha384sum;
			utility [feature = "util.sha512sum"] "sha512sum" sha512sum::Sha512sum;
			utility [feature = "util.sort"] "sort" sort::Sort;
			utility [feature = "util.sponge"] "sponge" sponge::Sponge;
			utility [feature = "util.stat"] "stat" stat::Stat;
			utility [feature = "util.tac"] "tac" tac::Tac;
			utility [feature = "util.tail"] "tail" tail::Tail;
			utility [feature = "util.tee"] "tee" tee::Tee;
			utility [feature = "util.touch"] "touch" touch::Touch;
			utility [feature = "util.tr"] "tr" tr::Tr;
			utility [feature = "util.truncate"] "truncate" truncate::Truncate;
			utility [feature = "util.ts"] "ts" ts::Ts;
			utility [feature = "util.uname"] "uname" uname::Uname;
			utility [feature = "util.uniq"] "uniq" uniq::Uniq;
			utility [feature = "util.uptime"] "uptime" uptime::Uptime;
			utility [feature = "util.wc"] "wc" wc::Wc;
			utility [feature = "util.which"] "which" which::WhichCli;
			utility [feature = "util.whoami"] "whoami" whoami::Whoami;
			utility [feature = "util.xargs"] "xargs" xargs::Xargs;
			utility [feature = "util.yes"] "yes" yes::Yes;
			process [feature = "util.pgrep"] "pgrep" pgrep::PgrepCommand;
			process [feature = "util.pidwait"] "pidwait" pidwait::PidwaitCommand;
			process [feature = "util.pkill"] "pkill" pkill::PkillCommand;
			process [feature = "util.ps"] "ps" ps::PsCommand;
			process [feature = "util.sleep"] "sleep" sleep::SleepCommand;
			process [feature = "util.top"] "top" top::TopCommand;
		}
	};
}

/// How a host runs an extra, and what it must supply.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum ExtraKind {
	/// An in-process utility (`cat`, `sort`, `grep`, …), run by [`run`].
	Utility {
		/// The utility runs command lines (`env`, `ifne`, `xargs`, `find
		/// -exec`): give its [`Invocation::commands`] a [`CommandRunner`], or
		/// it reports that it cannot run commands.
		runs_commands: bool,
	},
	/// A process builtin (`ps`, `top`, `sleep`, `pgrep`, `pkill`,
	/// `pidwait`), run by [`run`].
	Process,
}

type RunFn = fn(Invocation) -> BoxFuture<'static, i32>;

/// One row of the table.
struct Extra {
	name: &'static str,
	kind: ExtraKind,
	run:  RunFn,
}

fn utility<U: Utility>(invocation: Invocation) -> BoxFuture<'static, i32> {
	Box::pin(run_utility::<U>(invocation))
}

fn async_utility<U: AsyncUtility>(invocation: Invocation) -> BoxFuture<'static, i32> {
	Box::pin(run_async_utility::<U>(invocation))
}

fn process<P: Process>(invocation: Invocation) -> BoxFuture<'static, i32> {
	Box::pin(run_process::<P>(invocation))
}

macro_rules! extra_row {
	(utility, $name:literal, $ty:path) => {
		Extra {
			name: $name,
			kind: ExtraKind::Utility { runs_commands: <$ty as Utility>::RUNS_COMMANDS },
			run:  utility::<$ty>,
		}
	};
	(async_utility, $name:literal, $ty:path) => {
		Extra {
			name: $name,
			kind: ExtraKind::Utility { runs_commands: <$ty as AsyncUtility>::RUNS_COMMANDS },
			run:  async_utility::<$ty>,
		}
	};
	(process, $name:literal, $ty:path) => {
		Extra { name: $name, kind: ExtraKind::Process, run: process::<$ty> }
	};
}

macro_rules! extra_table {
	($($kind:ident [$cfg:meta] $name:literal $ty:path;)*) => {{
		#[allow(unused_mut, reason = "empty when no extra features are enabled")]
		let mut table = Vec::new();
		$(
			#[cfg($cfg)]
			table.push(extra_row!($kind, $name, $ty));
		)*
		table
	}};
}

/// Every extra compiled into this build.
static EXTRAS: LazyLock<Vec<Extra>> = LazyLock::new(|| for_each_extra!(extra_table));

fn find(name: &str) -> Option<&'static Extra> {
	EXTRAS.iter().find(|extra| extra.name == name)
}

/// Every extra a host must expose for pi's command set, by name, under the
/// cargo features this build enabled.
pub fn extras() -> impl Iterator<Item = (&'static str, ExtraKind)> {
	EXTRAS.iter().map(|extra| (extra.name, extra.kind))
}

/// The kind of the extra named `name`, or `None` when no extra has that name.
#[must_use]
pub fn kind(name: &str) -> Option<ExtraKind> {
	find(name).map(|extra| extra.kind)
}

/// Runs the extra named [`Invocation::name`] to completion, returning its
/// exit status: 130 once [`Invocation::cancel`] fires (unless the utility
/// reports its own end, as `rsync` does).
///
/// An unknown name reports `<name>: not a pi extra` on stderr with status
/// 127.
pub async fn run(invocation: Invocation) -> i32 {
	if let Some(extra) = find(&invocation.name) {
		return (extra.run)(invocation).await;
	}
	let Invocation { name, stdio: [_, _, stderr], cancel, .. } = invocation;
	crate::host::report_async(
		crate::openfile::OpenFile::from_fd(stderr),
		format!("{name}: not a pi extra\n"),
		cancel,
	)
	.await;
	127
}

#[cfg(test)]
#[allow(
	clippy::disallowed_methods,
	reason = "test code reads its own fixtures and child output, no command input"
)]
mod tests {
	use std::{
		io::{PipeReader, PipeWriter, Read as _, Write as _},
		time::Duration,
	};

	use tokio_util::sync::CancellationToken;

	use super::{ExtraKind, Fd, Invocation, extras, kind, run};

	/// An invocation of `argv` with pipes on fds 0, 1, and 2 and no shell.
	/// Returns it with the write end of stdin and the read ends of stdout
	/// and stderr.
	fn piped(argv: &[&str]) -> (Invocation, PipeWriter, PipeReader, PipeReader) {
		let (stdin_reader, stdin_writer) = std::io::pipe().expect("stdin pipe");
		let (stdout_reader, stdout_writer) = std::io::pipe().expect("stdout pipe");
		let (stderr_reader, stderr_writer) = std::io::pipe().expect("stderr pipe");
		let mut invocation = Invocation::new(
			argv.iter().map(ToString::to_string).collect(),
			std::env::current_dir().expect("current dir"),
			pi_vfs::Fs::native(),
		);
		invocation.stdio = [Fd::from(stdin_reader), Fd::from(stdout_writer), Fd::from(stderr_writer)];
		(invocation, stdin_writer, stdout_reader, stderr_reader)
	}

	fn read_all(mut reader: PipeReader) -> String {
		let mut text = String::new();
		reader.read_to_string(&mut text).expect("read pipe");
		text
	}

	/// Runs `argv` with `input` on stdin, returning status, stdout, stderr.
	async fn run_piped(argv: &[&str], input: &str) -> (i32, String, String) {
		let (invocation, mut stdin, stdout, stderr) = piped(argv);
		stdin.write_all(input.as_bytes()).expect("write stdin");
		drop(stdin);
		let code = run(invocation).await;
		(code, read_all(stdout), read_all(stderr))
	}

	#[cfg(feature = "util.sort")]
	#[tokio::test]
	async fn sort_runs_from_stdin_pipe_to_stdout_pipe() {
		let (code, out, err) = run_piped(&["sort"], "pear\napple\nfig\n").await;
		assert_eq!((code, out.as_str(), err.as_str()), (0, "apple\nfig\npear\n", ""));
	}

	#[cfg(feature = "util.head")]
	#[tokio::test]
	async fn head_takes_its_arguments() {
		let (code, out, _) = run_piped(&["head", "-n", "1"], "first\nsecond\n").await;
		assert_eq!((code, out.as_str()), (0, "first\n"));
	}

	#[cfg(feature = "util.cat")]
	#[tokio::test]
	async fn cat_reports_a_missing_file_with_its_own_status() {
		let (code, out, err) = run_piped(&["cat", "/definitely/not/here"], "").await;
		assert_eq!((code, out.as_str()), (1, ""));
		assert!(err.starts_with("cat: /definitely/not/here:"), "stderr: {err:?}");
	}

	/// The scheduler state of thread `tid` of this process (`S` while it
	/// sleeps in a blocking call), from `/proc/self/task/<tid>/stat`.
	#[cfg(all(feature = "util.cat", target_os = "linux"))]
	fn thread_state(tid: i32) -> Option<char> {
		let stat = std::fs::read_to_string(format!("/proc/self/task/{tid}/stat")).ok()?;
		// The state follows the command name in parentheses, which may itself
		// hold spaces and parentheses.
		stat.rsplit_once(')')?.1.trim_start().chars().next()
	}

	#[cfg(feature = "util.cat")]
	#[test]
	fn cancelling_a_blocked_read_returns_130() {
		let mut builder = tokio::runtime::Builder::new_current_thread();
		builder.enable_all();
		// cat runs on the runtime's blocking pool, whose threads report their
		// thread ids as they start.
		#[cfg(target_os = "linux")]
		let mut pool_threads = {
			let (started, pool_threads) = tokio::sync::mpsc::unbounded_channel();
			builder.on_thread_start(move || {
				let _ = started.send(nix::unistd::gettid().as_raw());
			});
			pool_threads
		};
		builder.build().expect("test runtime").block_on(async {
			let (mut invocation, stdin, _stdout, _stderr) = piped(&["cat"]);
			let cancel = CancellationToken::new();
			invocation.cancel = Some(cancel.clone());
			let running = tokio::spawn(run(invocation));
			// Cancel only once cat's thread sleeps in its read of the empty
			// stdin pipe: a cancel that comes before the read stops cat there
			// and proves nothing about a blocked read.
			#[cfg(target_os = "linux")]
			{
				let tid = tokio::time::timeout(Duration::from_secs(10), pool_threads.recv())
					.await
					.ok()
					.flatten()
					.expect("cat's blocking-pool thread never started");
				let mut backoff = crate::host::Backoff::new();
				tokio::time::timeout(Duration::from_secs(10), async {
					while thread_state(tid) != Some('S') {
						tokio::time::sleep(backoff.pause()).await;
					}
				})
				.await
				.expect("cat's thread never blocked in its stdin read");
			}
			// Without `/proc`, give cat time to reach the read.
			#[cfg(not(target_os = "linux"))]
			tokio::time::sleep(Duration::from_millis(100)).await;
			assert!(!running.is_finished(), "cat must block on its open stdin pipe");
			cancel.cancel();
			let code = tokio::time::timeout(Duration::from_secs(10), running)
				.await
				.expect("cancelled cat should end promptly")
				.expect("cat task");
			assert_eq!(code, 130);
			drop(stdin);
		});
	}

	/// What a thread has drained from a pipe so far.
	#[cfg(any(feature = "util.cat", feature = "util.grep"))]
	#[derive(Clone, Default)]
	struct Drained(std::sync::Arc<(std::sync::Mutex<Vec<u8>>, std::sync::Condvar)>);

	#[cfg(any(feature = "util.cat", feature = "util.grep"))]
	impl Drained {
		fn start(mut reader: PipeReader) -> Self {
			let drained = Self::default();
			let shared = drained.clone();
			std::thread::spawn(move || {
				let mut buf = vec![0u8; 1 << 16];
				while let Ok(n @ 1..) = reader.read(&mut buf) {
					let (bytes, arrived) = &*shared.0;
					bytes.lock().unwrap().extend_from_slice(&buf[..n]);
					arrived.notify_all();
				}
			});
			drained
		}

		/// Whether at least `len` bytes arrived within `timeout`.
		fn wait_len(&self, len: usize, timeout: Duration) -> bool {
			let (bytes, arrived) = &*self.0;
			let bytes = bytes.lock().unwrap();
			let (bytes, _) = arrived
				.wait_timeout_while(bytes, timeout, |bytes| bytes.len() < len)
				.unwrap();
			bytes.len() >= len
		}
	}

	/// Runs `body` on a runtime of its own, whose workers run the utility,
	/// then drops the runtime without waiting for its threads: a utility that
	/// blocks a worker or its blocking pool in a read fails the row by its
	/// timeouts instead of hanging it.
	#[cfg(any(feature = "util.cat", feature = "util.grep"))]
	fn on_runtime<T>(body: impl Future<Output = T>) -> T {
		let runtime = tokio::runtime::Builder::new_multi_thread()
			.worker_threads(2)
			.enable_all()
			.build()
			.expect("test runtime");
		let result = runtime.block_on(body);
		runtime.shutdown_background();
		result
	}

	/// `argv` echoes `line`, queued on its stdin pipe, before end of input,
	/// and a cancel while it waits on the then-empty pipe (writer open) ends
	/// it with 130.
	#[cfg(any(feature = "util.cat", feature = "util.grep"))]
	fn echo_then_cancel(argv: &[&str], line: &'static [u8]) -> Result<i32, String> {
		let what = argv.join(" ");
		on_runtime(async move {
			let (mut invocation, mut stdin, stdout, _stderr) = piped(argv);
			let cancel = CancellationToken::new();
			invocation.cancel = Some(cancel.clone());
			stdin.write_all(line).expect("write stdin");
			let out = Drained::start(stdout);
			let running = tokio::spawn(run(invocation));
			let echoed =
				tokio::task::spawn_blocking(move || out.wait_len(line.len(), Duration::from_secs(10)))
					.await
					.expect("wait task");
			if !echoed {
				return Err(format!("{what} did not echo its queued line within 10 s"));
			}
			tokio::time::sleep(Duration::from_millis(100)).await;
			if running.is_finished() {
				return Err(format!("{what} ended while its stdin pipe was still open"));
			}
			cancel.cancel();
			let code = tokio::time::timeout(Duration::from_secs(10), running)
				.await
				.map_err(|_| format!("{what} still ran 10 s after the cancel"))?
				.expect("utility task");
			drop(stdin);
			Ok(code)
		})
	}

	/// Fifty one-line round trips through `argv`: write `x\n`, wait for its
	/// echo. Each echo comes before the next line is written, so no line
	/// waits for later input or for the end of input.
	#[cfg(any(feature = "util.cat", feature = "util.grep"))]
	fn round_trips(argv: &[&str]) -> Result<i32, String> {
		const ROUNDS: usize = 50;
		let what = argv.join(" ");
		on_runtime(async move {
			let (invocation, mut stdin, stdout, _stderr) = piped(argv);
			let out = Drained::start(stdout);
			let running = tokio::spawn(run(invocation));
			let rounds = tokio::task::spawn_blocking(move || {
				for round in 1..=ROUNDS {
					stdin.write_all(b"x\n").expect("write stdin");
					if !out.wait_len(2 * round, Duration::from_secs(10)) {
						return Err(round);
					}
				}
				Ok(())
			});
			if let Err(round) = rounds.await.expect("round-trip task") {
				return Err(format!("{what}: no echo of round {round} within 10 s"));
			}
			tokio::time::timeout(Duration::from_secs(10), running)
				.await
				.map_err(|_| format!("{what} still ran 10 s after its stdin closed"))
				.map(|code| code.expect("utility task"))
		})
	}

	/// On Windows a pipe's metadata reads as a regular file's, which made
	/// cat's stdout to a pipe block-buffered: the echo came only at end of
	/// input.
	#[cfg(feature = "util.cat")]
	#[test]
	fn cat_echoes_queued_input_then_a_cancel_ends_it() {
		assert_eq!(echo_then_cancel(&["cat"], b"hello\n"), Ok(130));
	}

	#[cfg(feature = "util.cat")]
	#[test]
	fn cat_echoes_each_line_before_the_next() {
		assert_eq!(round_trips(&["cat"]), Ok(0));
	}

	/// grep reads stdin through the async reader, which on Windows read a
	/// pipe inline, on the runtime's thread, where no cancel reached it.
	#[cfg(feature = "util.grep")]
	#[test]
	fn line_buffered_grep_echoes_queued_input_then_a_cancel_ends_it() {
		assert_eq!(echo_then_cancel(&["grep", "--line-buffered", "x"], b"hello x\n"), Ok(130));
	}

	/// grep held back a first line shorter than three bytes (`x\n`) until
	/// more input came, looking for a byte-order mark it cannot begin.
	#[cfg(feature = "util.grep")]
	#[test]
	fn line_buffered_grep_echoes_each_line_before_the_next() {
		assert_eq!(round_trips(&["grep", "--line-buffered", "x"]), Ok(0));
	}

	/// cat reading the console's input, as in an interactive shell with no
	/// redirect: a cancel while no key is pressed ends it with 130. The read
	/// blocked in the console until a line ended, where no cancel reached it.
	#[cfg(all(windows, feature = "util.cat"))]
	#[test]
	fn a_cancel_ends_a_read_of_the_console() {
		let console = match std::fs::OpenOptions::new()
			.read(true)
			.write(true)
			.open("CONIN$")
		{
			Ok(console) if std::io::IsTerminal::is_terminal(&console) => console,
			Ok(_) => panic!("UNKNOWN: CONIN$ is not a console here"),
			Err(error) => panic!("UNKNOWN: no console to read here: {error}"),
		};
		let ended = on_runtime(async move {
			let (mut invocation, _stdin, _stdout, _stderr) = piped(&["cat"]);
			invocation.stdio[0] = Fd::from(console);
			let cancel = CancellationToken::new();
			invocation.cancel = Some(cancel.clone());
			let running = tokio::spawn(run(invocation));
			tokio::time::sleep(Duration::from_millis(300)).await;
			if running.is_finished() {
				return Err(format!("UNKNOWN: cat ended before the cancel, with {:?}", running.await));
			}
			cancel.cancel();
			tokio::time::timeout(Duration::from_secs(10), running)
				.await
				.map_err(|_| "cat still ran 10 s after the cancel".to_owned())
				.map(|code| code.expect("cat task"))
		});
		assert_eq!(ended, Ok(130));
	}

	#[cfg(feature = "util.sleep")]
	#[tokio::test]
	async fn sleep_runs_as_a_process_builtin() {
		let (code, out, err) = run_piped(&["sleep", "0"], "").await;
		assert_eq!((code, out.as_str(), err.as_str()), (0, "", ""));
		let (code, _, err) = run_piped(&["sleep", "soon"], "").await;
		assert_eq!((code, err.as_str()), (1, "sleep: invalid time interval 'soon'\n"));
	}

	#[cfg(feature = "util.sleep")]
	#[tokio::test]
	async fn cancelling_sleep_returns_130() {
		let (mut invocation, _stdin, _stdout, _stderr) = piped(&["sleep", "100"]);
		let cancel = CancellationToken::new();
		invocation.cancel = Some(cancel.clone());
		let mut running = std::pin::pin!(run(invocation));
		// Pending: sleep is past its start-up cancellation check and waits on
		// its timer, which the cancel must cut short.
		assert!(futures::poll!(running.as_mut()).is_pending(), "sleep 100 must wait");
		cancel.cancel();
		let code = tokio::time::timeout(Duration::from_secs(10), running)
			.await
			.expect("cancelled sleep should end promptly");
		assert_eq!(code, 130);
	}

	#[cfg(feature = "util.env")]
	#[tokio::test]
	async fn command_running_utility_without_a_runner_says_so() {
		let (code, _, err) = run_piped(&["env", "true"], "").await;
		assert_eq!(code, 126);
		assert!(err.contains("cannot run commands"), "stderr: {err:?}");
	}

	#[cfg(feature = "util.env")]
	#[tokio::test]
	async fn command_running_utility_uses_the_injected_runner() {
		use std::ffi::OsString;

		use futures::future::BoxFuture;
		use parking_lot::Mutex;

		use super::{CommandRunner, CommandStatus, EnvChange, ShellCommand};

		type Seen = std::sync::Arc<Mutex<Vec<(Vec<OsString>, Vec<EnvChange>)>>>;
		struct Recorder(Seen);
		impl CommandRunner for Recorder {
			fn start(&mut self, command: ShellCommand) -> BoxFuture<'static, std::io::Result<CommandStatus>> {
				self.0.lock().push((command.args().to_vec(), command.env_changes().to_vec()));
				Box::pin(async { Ok(CommandStatus::Exited(3)) })
			}
		}

		let seen = Seen::default();
		let (mut invocation, stdin, stdout, stderr) = piped(&["env", "A=1", "prog", "arg"]);
		invocation.commands = Some(Box::new(Recorder(std::sync::Arc::clone(&seen))));
		drop(stdin);
		let code = run(invocation).await;
		assert_eq!((code, read_all(stdout), read_all(stderr)), (3, String::new(), String::new()));
		let seen = seen.lock();
		assert_eq!(seen.len(), 1);
		assert_eq!(seen[0].0, vec![OsString::from("prog"), OsString::from("arg")]);
		assert!(seen[0].1.contains(&EnvChange::Set("A".into(), "1".into())), "env: {:?}", seen[0].1);
	}

	#[tokio::test]
	async fn unknown_names_are_refused() {
		let (code, _, err) = run_piped(&["no-such-extra"], "").await;
		assert_eq!((code, err.as_str()), (127, "no-such-extra: not a pi extra\n"));
	}

	/// Contract: closed descriptors read as end of input and swallow output.
	#[cfg(feature = "util.cat")]
	#[tokio::test]
	async fn closed_stdio_reads_empty_and_discards() {
		let invocation = Invocation::new(
			vec!["cat".into()],
			std::env::current_dir().expect("current dir"),
			pi_vfs::Fs::native(),
		);
		assert_eq!(run(invocation).await, 0);
	}

	#[test]
	fn table_kinds() {
		let names: Vec<_> = extras().map(|(name, _)| name).collect();
		let mut unique = names.clone();
		unique.sort_unstable();
		unique.dedup();
		assert_eq!(unique.len(), names.len(), "duplicate extra names");
		assert_eq!(kind("no-such-extra"), None);

		#[cfg(feature = "util.xargs")]
		assert_eq!(kind("xargs"), Some(ExtraKind::Utility { runs_commands: true }));
		#[cfg(feature = "util.cat")]
		assert_eq!(kind("cat"), Some(ExtraKind::Utility { runs_commands: false }));
		#[cfg(feature = "util.ps")]
		assert_eq!(kind("ps"), Some(ExtraKind::Process));
		for removed in ["kill", "timeout", "nohup", "echo", "cd"] {
			assert_eq!(kind(removed), None, "{removed}");
		}
	}
}
