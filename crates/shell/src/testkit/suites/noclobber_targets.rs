//! `set -o noclobber` (bash) and `setopt noclobber` (zsh) on a target that
//! is no regular file. bash 5.3's `noclobber_open` looks with `stat`
//! first: a regular file is refused, any other existing target (a
//! directory, a FIFO) opens without `O_EXCL`, and a name that leads
//! nowhere opens exclusively, so a symbolic link there is refused too; `>`
//! and `&>` (`>&file`) both clobber. zsh 5.9's `clobber_open` opens
//! exclusively first and then accepts only a target that is no regular
//! file, so a directory and a link at the name are refused.
//!
//! The expected output is bash 5.3.0's (`bash --norc --noprofile -c`; 5.3.15
//! gives the same) and zsh 5.9's (`zsh -f -c`) in a real directory after the
//! same setup. The rows on the testkit's file system run in `/tmp/wd`; the rows
//! on the operating system's run through [`crate::Shell`] (bash) in a fresh
//! directory. Each test has a control without `noclobber`.

use super::memfs_paths::{
	Item::{Dir, File, Link},
	bash, zsh,
};

/// `set -C; echo x > dl` with `dl` a link to nothing: the exclusive open
/// refuses the link, and its target is not made.
#[test]
fn bash_refuses_a_link_at_the_name() {
	let setup = [Link("dl", "nowhere")];
	assert_eq!(
		bash(&setup, "set -C; echo x > dl; echo $?; [[ -e nowhere ]] || echo none"),
		("1\nnone\n".into(), "bash: line 1: dl: cannot overwrite existing file\n".into(), 0)
	);
	// Control: without `set -C` the write goes through the link.
	assert_eq!(
		bash(&setup, "echo x > dl; echo $?; echo $(< nowhere)"),
		("0\nx\n".into(), String::new(), 0)
	);
}

/// `&>` and `>&file` clobber as `>` does: a regular file is refused, and
/// `>|` still writes it.
#[test]
fn bash_refuses_a_file_to_both_streams() {
	let setup = [File("f", "F\n")];
	assert_eq!(
		bash(
			&setup,
			"set -C; echo y &> f; echo $?; echo z >& f; echo $?; echo $(< f); echo w >| f; echo $(< \
			 f)"
		),
		(
			"1\n1\nF\nw\n".into(),
			"bash: line 1: f: cannot overwrite existing file\nbash: line 1: f: cannot overwrite \
			 existing file\n"
				.into(),
			0
		)
	);
	// Control: without `set -C`.
	assert_eq!(
		bash(&setup, "echo y &> f; echo $?; echo z >& f; echo $?; echo $(< f)"),
		("0\n0\nz\n".into(), String::new(), 0)
	);
}

/// A regular file under `/dev` is refused too: on Linux bash 5.3.0 keeps
/// only `/dev/tcp/…` and `/dev/udp/…` as its own names, and `/dev/null` is
/// no regular file (measured as root in a container, which can make
/// `/dev/f`).
#[test]
fn bash_refuses_a_regular_file_under_dev() {
	let script = "echo F > /dev/f; set -C; echo x > /dev/f; echo $?; echo x &> /dev/f; echo $?; \
	              echo $(< /dev/f); echo x > /dev/null; echo $?";
	assert_eq!(
		bash(&[], script),
		(
			"1\n1\nF\n0\n".into(),
			"bash: line 1: /dev/f: cannot overwrite existing file\nbash: line 1: /dev/f: cannot \
			 overwrite existing file\n"
				.into(),
			0
		)
	);
	// Control: without `set -C`.
	assert_eq!(
		bash(&[], &script.replace("set -C; ", "")),
		("0\n0\nx\n0\n".into(), String::new(), 0)
	);
}

/// Both shells write a FIFO under `noclobber`, and a background reader
/// gets the line: bash opens it without `O_EXCL`, zsh's second open takes
/// it. bash 5.3.0 and zsh 5.9 on a real FIFO give the same output (the
/// testkit's FIFO never makes an open wait).
#[test]
fn both_shells_write_a_fifo_under_noclobber() {
	let setup = [super::memfs_paths::Item::Fifo("ff")];
	let read_ff =
		"{ read -r l < ff; echo \"got $l\" > got; } & echo x > ff; echo $?; wait; echo $(< got)";
	let wrote = ("0\ngot x\n".to_owned(), String::new(), 0);
	assert_eq!(bash(&setup, &format!("set -C; {read_ff}")), wrote);
	assert_eq!(zsh(&setup, &format!("setopt noclobber; {read_ff}")), wrote);
	// Control: without `noclobber`.
	assert_eq!(bash(&setup, read_ff), wrote);
	assert_eq!(zsh(&setup, read_ff), wrote);
}

/// A directory opens without `O_EXCL`, so the error is the open's
/// `EISDIR`, not the refusal; so is a name ending in `/`, a file's too.
/// (The testkit's file system at the join gave `EISDIR` to an exclusive
/// open of a directory too; the row that fails there is
/// [`os_noclobber_opens_a_directory_or_a_fifo_without_o_excl`].)
#[test]
fn bash_opens_a_directory_without_o_excl() {
	let setup = [Dir("dd")];
	let eisdir = "bash: line 1: dd: Is a directory\nbash: line 1: dd: Is a directory\n";
	assert_eq!(
		bash(&setup, "set -C; echo x > dd; echo $?; echo x &> dd; echo $?"),
		("1\n1\n".into(), eisdir.into(), 0)
	);
	// A name ending in `/`: the open's `EISDIR`, for a file too.
	let slashed = [Dir("dd"), Link("ld", "dd"), Link("dl", "nowhere"), File("f", "F")];
	assert_eq!(
		bash(
			&slashed,
			"set -C; echo x > dd/; echo $?; echo x > ld/; echo $?; echo x > dl/; echo $?; echo x > \
			 f/; echo $?; [[ -e nowhere ]] || echo none"
		),
		(
			"1\n1\n1\n1\nnone\n".into(),
			"bash: line 1: dd/: Is a directory\nbash: line 1: ld/: Is a directory\nbash: line 1: \
			 dl/: Is a directory\nbash: line 1: f/: Is a directory\n"
				.into(),
			0
		)
	);
	// Control: without `set -C`.
	assert_eq!(
		bash(&setup, "echo x > dd; echo $?; echo x &> dd; echo $?"),
		("1\n1\n".into(), eisdir.into(), 0)
	);
}

/// zsh refuses a link to nothing, a link to a directory, a link into a
/// missing directory and a directory (`file exists`), and makes no target.
/// A name ending in `/` gets the exclusive open's `is a directory`.
#[test]
fn zsh_refuses_a_link_or_a_directory_at_the_name() {
	let setup = [Link("dl", "nowhere"), Dir("dd"), Link("ld", "dd"), Link("l3", "sub/none")];
	assert_eq!(
		zsh(
			&setup,
			"setopt noclobber; echo x > dl; echo $?; echo x > ld; echo $?; echo x > l3; echo $?; \
			 echo x > dd; echo $?; [[ -e nowhere ]] || echo none"
		),
		(
			"1\n1\n1\n1\nnone\n".into(),
			"zsh:1: file exists: dl\nzsh:1: file exists: ld\nzsh:1: file exists: l3\nzsh:1: file \
			 exists: dd\n"
				.into(),
			0
		)
	);
	// A name ending in `/`: the exclusive open's `EISDIR`, for a file too.
	let slashed = [Dir("dd"), Link("ld", "dd"), Link("dl", "nowhere"), File("f", "F")];
	assert_eq!(
		zsh(
			&slashed,
			"setopt noclobber; echo x > dd/; echo $?; echo x > ld/; echo $?; echo x > dl/; echo $?; \
			 echo x > f/; echo $?; [[ -e nowhere ]] || echo none"
		),
		(
			"1\n1\n1\n1\nnone\n".into(),
			"zsh:1: is a directory: dd/\nzsh:1: is a directory: ld/\nzsh:1: is a directory: \
			 dl/\nzsh:1: is a directory: f/\n"
				.into(),
			0
		)
	);
	// Control: `>|` writes through the link, and a new name is made.
	assert_eq!(
		zsh(
			&setup,
			"setopt noclobber; echo x >| dl; echo $?; echo y > new; echo $?; echo $(< nowhere) $(< \
			 new)"
		),
		("0\n0\nx y\n".into(), String::new(), 0)
	);
}

/// zsh looks at a target again for each redirection: an empty file that a
/// command substitution in a later target fills is no longer empty
/// (`clobberempty`), so the second `> n` is refused.
#[test]
fn zsh_looks_again_for_each_redirection() {
	let script = "setopt noclobber clobberempty nomultios; : >| n; echo changed > n > \"$(print \
	              seed >| n; print n)\"; echo $?; print -r -- \"$(<n)\"";
	assert_eq!(zsh(&[], script), ("1\nseed\n".into(), "zsh:1: file exists: n\n".into(), 0));
	// Control: the substitution leaves `n` empty.
	assert_eq!(
		zsh(&[], &script.replace("print seed >| n; ", "")),
		("0\nchanged\n".into(), String::new(), 0)
	);
}

/// zsh looks again at a name an earlier redirection of the command made:
/// the second `> n` finds the empty file the first one made, which
/// `clobberempty` lets it write (zsh 5.9). Control: without
/// `clobberempty` the second is refused.
#[test]
fn zsh_sees_the_file_an_earlier_redirection_made() {
	assert_eq!(
		zsh(&[], "setopt noclobber clobberempty; echo a > n > n; echo $?; print -r -- \"$(<n)\""),
		("0\na\n".into(), String::new(), 0)
	);
	assert_eq!(
		zsh(&[], "setopt noclobber; echo a > n > n; echo $?"),
		("1\n".into(), "zsh:1: file exists: n\n".into(), 0)
	);
}

/// zsh's second open (no `O_CREAT`) of a FIFO no one may write fails; zsh
/// 5.9 then gives the error of its first, exclusive open, `file exists`,
/// and the FIFO stays. Control: `>|` gives the open's own error. (zsh 5.9
/// as a user who is not root, with `mkfifo -m 444 ff`; the testkit's file
/// system answers as for such a user.)
#[test]
fn zsh_gives_file_exists_when_its_second_open_fails() {
	let setup = [super::memfs_paths::Item::ReadOnlyFifo("ff")];
	assert_eq!(
		zsh(&setup, "setopt noclobber; echo x > ff; echo $?; [[ -p ff ]] && echo fifo"),
		("1\nfifo\n".into(), "zsh:1: file exists: ff\n".into(), 0)
	);
	assert_eq!(
		zsh(&setup, "echo x >| ff; echo $?; [[ -p ff ]] && echo fifo"),
		("1\nfifo\n".into(), "zsh:1: permission denied: ff\n".into(), 0)
	);
}

/// `script` run by [`crate::Shell`] in a fresh directory of the operating
/// system's file system after `setup`: what it writes (both streams, in
/// order), each `NAME: line N: ` prefix removed (the shell's name is not
/// bash's), and its status (`None`: it ran out of time).
#[cfg(unix)]
async fn os_bash(setup: &[OsItem], script: &str) -> (String, Option<i32>) {
	let dir = tempfile::tempdir().expect("temp dir");
	for item in setup {
		match *item {
			OsItem::Dir(name) => std::fs::create_dir(dir.path().join(name)).expect("mkdir"),
			OsItem::File(name, text) => std::fs::write(dir.path().join(name), text).expect("write"),
			OsItem::Fifo(name) => {
				let path =
					std::ffi::CString::new(dir.path().join(name).into_os_string().into_encoded_bytes())
						.expect("path");
				// SAFETY: `path` is a NUL-terminated string that outlives the call.
				assert_eq!(unsafe { libc::mkfifo(path.as_ptr(), 0o600) }, 0, "mkfifo {name}");
			},
			OsItem::Link(name, target) => {
				std::os::unix::fs::symlink(target, dir.path().join(name)).expect("symlink");
			},
		}
	}
	let (tx, rx) = flume::unbounded::<String>();
	let result = crate::Shell::new(None)
		.run(
			crate::ShellRunOptions {
				command: script.to_owned(),
				cwd: Some(dir.path().to_string_lossy().into_owned()),
				..Default::default()
			},
			Some(tx),
			crate::cancel::CancelToken::new(Some(10_000)),
		)
		.await
		.expect("run");
	let text: String = rx.drain().collect();
	(
		strip_prefixes(&text),
		if result.timed_out {
			None
		} else {
			result.exit_code
		},
	)
}

/// What [`os_bash`] puts in its directory first.
#[cfg(unix)]
enum OsItem {
	Dir(&'static str),
	Fifo(&'static str),
	/// A regular file and its text.
	File(&'static str, &'static str),
	/// A symbolic link and its target.
	Link(&'static str, &'static str),
}

/// `text` without the `NAME: line N: ` prefix of each line that has one.
#[cfg(unix)]
fn strip_prefixes(text: &str) -> String {
	text
		.split_inclusive('\n')
		.map(|line| {
			let Some(at) = line.find(": line ") else {
				return line;
			};
			let rest = &line[at + ": line ".len()..];
			let digits = rest.bytes().take_while(u8::is_ascii_digit).count();
			match rest[digits..].strip_prefix(": ") {
				Some(body) if digits > 0 && !line[..at].contains(' ') => body,
				_ => line,
			}
		})
		.collect()
}

/// On the operating system's file system a directory gives the open's
/// `EISDIR`, and a FIFO opens and meets its reader (without `O_EXCL`; an
/// exclusive open refused it, and the reader waited for ever).
#[cfg(unix)]
#[tokio::test(flavor = "multi_thread")]
async fn os_noclobber_opens_a_directory_or_a_fifo_without_o_excl() {
	use OsItem::{Dir, Fifo};
	assert_eq!(
		os_bash(&[Dir("dd")], "set -C; echo x > dd; echo $?; echo x &> dd; echo $?").await,
		("dd: Is a directory\n1\ndd: Is a directory\n1\n".into(), Some(0))
	);
	let read_ff =
		"{ read -r l < ff; echo \"got $l\" > got; } & echo x > ff; echo $?; wait; echo $(< got)";
	assert_eq!(
		os_bash(&[Fifo("ff")], &format!("set -C; {read_ff}")).await,
		("0\ngot x\n".into(), Some(0))
	);
	// Control: without `set -C`.
	assert_eq!(
		os_bash(&[Fifo("ff"), Dir("dd")], &format!("{read_ff}; echo x > dd; echo $?")).await,
		("0\ngot x\ndd: Is a directory\n1\n".into(), Some(0))
	);
}

/// A background job's lone external whose FIFO open would wait makes its
/// redirections itself ([`crate::bash::ChildRedirs`]): under `set -C` it
/// opens the FIFO without `O_EXCL`, and refuses a link or a regular file at
/// a later name with bash's words (`2> err` before the FIFO holds its
/// message).
#[cfg(unix)]
#[tokio::test(flavor = "multi_thread")]
async fn os_noclobber_in_the_process_that_makes_its_redirections() {
	use OsItem::{Fifo, File, Link};
	let echo_ff = "/bin/echo y > ff & read -r l < ff; echo \"got $l\"; wait $!; echo $?";
	assert_eq!(
		os_bash(&[Fifo("ff")], &format!("set -C; {echo_ff}")).await,
		("got y\n0\n".into(), Some(0))
	);
	let setup = [Fifo("ff"), Link("dl", "nowhere")];
	let echo_dl = "/bin/echo y 2> err > ff 2> dl & read -r l < ff; echo \"got [$l]\"; wait $!; \
	               echo $?; echo $(< err); [[ -e nowhere ]] || echo none";
	assert_eq!(
		os_bash(&setup, &format!("set -C; {echo_dl}")).await,
		("got []\n1\ndl: cannot overwrite existing file\nnone\n".into(), Some(0))
	);
	let setup_f = [Fifo("ff"), File("f", "F")];
	let echo_f = "/bin/echo y 2> err > ff 2> f & read -r l < ff; echo \"got [$l]\"; wait $!; echo \
	              $?; echo $(< err); echo $(< f)";
	assert_eq!(
		os_bash(&setup_f, &format!("set -C; {echo_f}")).await,
		("got []\n1\nf: cannot overwrite existing file\nF\n".into(), Some(0))
	);
	// Control: without `set -C` the FIFO opens, and the write to `dl` goes
	// through the link.
	assert_eq!(os_bash(&[Fifo("ff")], echo_ff).await, ("got y\n0\n".into(), Some(0)));
	assert_eq!(os_bash(&setup, echo_dl).await, ("got [y]\n0\n\n".into(), Some(0)));
}
