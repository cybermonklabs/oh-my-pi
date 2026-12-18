//! An empty word names no file. As a redirection target (the shell's own
//! open, and a background job's process's), `.`/`source`'s file, `exec`'s
//! or a command's name, `hash -p`'s path, it fails as the kernel's
//! `open("")` does (`ENOENT`), where the engine took it for the working
//! directory: `readlink /proc/self/fd/0 < ""` printed the directory, and
//! `exec 3< ""` opened it. An empty `<&`/`>&` word is bash's bad fd number;
//! bash 5.3's `cd ""` is `null directory`, its `history -r ""` `empty
//! filename`. In zsh mode a `$PATH` candidate that is no regular file is
//! zsh's `EACCES` (`exec ""` and `""` are `permission denied`, 126), `exec`
//! of a missing command reports as zsh's `execute` does, and a `#!` line
//! that names no interpreter reports the script's `ENOEXEC`.
//!
//! Each row runs from a script file `./s.sh` in a fresh directory
//! ([`files`]) and wants bash 5.3.20's output (bash mode; 5.2.21 agrees but
//! on `cd ""`, `cd -P ""`, `pushd ""` and `history`, where 5.2 takes `""`
//! for the working directory or fails silently) or zsh 5.9's (`zsh -f`).
//!
//! The `fifo-defer` rows ([`FIFO_BASH`], [`FIFO_ZSH`]) run a job that opens
//! the FIFO `fifo` and then fails on the empty word. The test reads the FIFO
//! itself ([`fifo_support::FifoReader`]), and as a foreground `cat fifo`
//! after `job &` could, only once the launch has returned: the row runs
//! `eof` right after `&` ([`EOF_WAIT`]), which makes `go`, the reader's gate,
//! so a launch that waits for the job's FIFO open never ends. The reader's
//! blocking open returns only once a writer has opened the FIFO, so a job
//! that failed on the empty word before its FIFO open fails the row (`no
//! writer opened the FIFO`), in bash mode, where the engine leaves that open
//! and the redirections after it to the job's process, and in zsh mode,
//! where the shell makes them itself, in order. It reads the FIFO's bytes
//! exactly, up to end of file, without waiting in a read that macOS can
//! leave asleep (XNU's `soreceive` can miss the end of file of a last writer
//! that closes then; `cat fifo` beside the job hung now and then, in zsh
//! too), and `eof` then waits for that end of file (`eof`, the mark the
//! reader makes), so it must come while the shell runs, not from its exit.
//! A bash row sends the job's stderr into the FIFO before the empty word (`>
//! fifo 2>&1`), so its message comes back through it; zsh drops a failed
//! redirection's message once fd 2 has been redirected before it (zsh 5.9:
//! neither the FIFO nor stderr gets it), so a zsh row keeps its message on
//! stderr and reads nothing from the FIFO.
#![cfg(unix)]

mod fifo_support;
mod obash_support;

use std::{
	fs,
	os::unix::{fs::PermissionsExt, process::CommandExt as _},
	path::Path,
	time::{Duration, Instant},
};

use obash_support::{obash, output, output_by};

/// A row: its name, its script, and the stdout, stderr and status wanted.
type Row = (&'static str, &'static str, &'static str, &'static str, i32);

/// What `cat` says of a standard input that is a directory: GNU cat names
/// it `-`, macOS's (BSD) cat `stdin`.
const CAT_DIR: &str = if cfg!(target_os = "macos") {
	"cat: stdin: Is a directory\n"
} else {
	"cat: -: Is a directory\n"
};

/// The directory a row runs in: `in`, `sub/`, the FIFO `fifo` and `x`, an
/// executable whose `#!` line names no interpreter.
fn files(dir: &Path) {
	fs::write(dir.join("in"), "hello\n").unwrap();
	fs::create_dir(dir.join("sub")).unwrap();
	let fifo =
		std::ffi::CString::new(dir.join("fifo").into_os_string().into_encoded_bytes()).unwrap();
	// SAFETY: `fifo` is a NUL-terminated path that outlives the call.
	assert_eq!(unsafe { libc::mkfifo(fifo.as_ptr(), 0o600) }, 0, "mkfifo");
	fs::write(dir.join("x"), "#!\necho hi\n").unwrap();
	fs::set_permissions(dir.join("x"), fs::Permissions::from_mode(0o755)).unwrap();
}

/// `text` with the row's directory written `DIR`.
fn clean(text: &[u8], dir: &Path) -> String {
	let real = dir.canonicalize().unwrap();
	String::from_utf8_lossy(text)
		.replace(&*real.to_string_lossy(), "DIR")
		.replace(&*dir.to_string_lossy(), "DIR")
}

/// How long a `fifo-defer` row may take, the shell and the test's reader of
/// its FIFO together: one deadline, set once before both start and given to
/// both (the obash tests' own bound).
const FIFO_BOUND: Duration = obash_support::LIMIT;

/// The function a `fifo-defer` row runs right after its job's `&`, defined
/// on the row's own line (so a message keeps its `line 1`): it opens the
/// reader's gate (`go`), then waits for the reader's end-of-file mark
/// (`eof`).
const EOF_WAIT: &str = "eof() { : > go; until [ -e eof ]; do sleep 0.01; done; };";

/// How row `row` differs from what it wants, run by obash (in zsh mode
/// for `zsh`, with `-c` for `c`), if it does; and for a `fifo-defer` row
/// (`fifo` names what the FIFO must carry) what the test read from the FIFO
/// ([`fifo_support::FifoReader`]).
fn differs_reading(
	zsh: bool,
	c: bool,
	(id, script, out, err, status): &Row,
	fifo: Option<&str>,
) -> Option<String> {
	let dir = tempfile::tempdir().unwrap();
	files(dir.path());
	let deadline = Instant::now() + FIFO_BOUND;
	let reader = fifo.map(|_| {
		fifo_support::FifoReader::start(&dir.path().join("fifo"), fifo_support::Signals {
			gate: Some(dir.path().join("go")),
			eof_mark: Some(dir.path().join("eof")),
			..fifo_support::Signals::default()
		})
	});
	let script = if fifo.is_some() {
		format!("{EOF_WAIT} {script}")
	} else {
		(*script).to_owned()
	};
	let mut cmd = obash();
	if zsh {
		cmd.arg0("zsh");
		cmd.arg("-f");
	} else {
		cmd.arg0("bash");
	}
	if c {
		cmd.arg("-c").arg(&script);
	} else {
		fs::write(dir.path().join("s.sh"), format!("{script}\n")).unwrap();
		cmd.arg("./s.sh");
	}
	cmd.current_dir(dir.path())
		.env_clear()
		.env("PATH", "/usr/bin:/bin")
		.env("HOME", dir.path())
		.env("LC_ALL", "C");
	// A `fifo-defer` row's shell is killed at the row's deadline, the
	// reader's too; another row's at the obash tests' bound. `output` and
	// `output_by` panic on a process past it: the row hung, and is reported
	// with the others, with what the reader had.
	let run = std::panic::catch_unwind(std::panic::AssertUnwindSafe(|| {
		if fifo.is_some() {
			output_by(&mut cmd, deadline)
		} else {
			output(&mut cmd)
		}
	}));
	let read = reader.map(|r| match r.finish_by(deadline) {
		Ok(bytes) => Ok(clean(&bytes, dir.path())),
		Err(e) => Err(e.to_string()),
	});
	let Ok(got) = run else {
		return Some(format!(
			"{id}: `{script}`\n  want: {status} {out:?} {err:?}\n  got:  no end within the bound; \
			 the test's reader: {read:?}"
		));
	};
	let got = (got.status.code(), clean(&got.stdout, dir.path()), clean(&got.stderr, dir.path()));
	let want_fifo = fifo.map(|f| Ok(f.to_owned()));
	(got != (Some(*status), (*out).to_owned(), (*err).to_owned()) || read != want_fifo).then(|| {
		format!(
			"{id}: `{script}`\n  want: {status} {out:?} {err:?} fifo {want_fifo:?}\n  got:  {:?} \
			 {:?} {:?} fifo {read:?}",
			got.0, got.1, got.2
		)
	})
}

/// Runs each row and reports every one that differs. The rows are
/// independent (a directory each), so a few run at once.
fn check(zsh: bool, c: bool, rows: &[Row]) {
	let rows: Vec<(Row, Option<&str>)> = rows.iter().map(|row| (*row, None)).collect();
	check_reading(zsh, c, &rows);
}

/// [`check`] of rows each with what its FIFO must carry, if the test reads
/// it ([`differs_reading`]).
fn check_reading(zsh: bool, c: bool, rows: &[(Row, Option<&str>)]) {
	let threads = std::thread::available_parallelism().map_or(1, |n| n.get().min(8));
	let failures = std::thread::scope(|scope| {
		// Every worker starts before the first is joined.
		let mut workers = Vec::with_capacity(threads);
		for chunk in rows.chunks(rows.len().div_ceil(threads).max(1)) {
			workers.push(scope.spawn(move || {
				chunk
					.iter()
					.filter_map(|(row, fifo)| differs_reading(zsh, c, row, *fifo))
					.collect::<Vec<_>>()
			}));
		}
		let mut failures = Vec::new();
		for worker in workers {
			failures.extend(worker.join().unwrap());
		}
		failures
	});
	assert!(
		failures.is_empty(),
		"{} of {} rows differ:\n{}",
		failures.len(),
		rows.len(),
		failures.join("\n")
	);
}

/// bash mode: an empty word names no file, as bash 5.3.20 says.
#[test]
fn an_empty_word_names_no_file_in_bash() {
	check(false, false, BASH);
	check_reading(false, false, FIFO_BASH);
}

/// zsh mode: an empty word names no file, as zsh 5.9 says.
#[test]
fn an_empty_word_names_no_file_in_zsh() {
	check(true, false, ZSH);
	check_reading(true, false, FIFO_ZSH);
	check(true, true, ZSH_C);
}

/// Rows: bash 5.3.20's (5.2.21 agrees but where [`BASH`]'s notes say).
const BASH: &[Row] = &[
	(
		"in-ext",
		"cat < \"\"; echo \"s=$?\"",
		"s=1\n",
		"./s.sh: line 1: : No such file or directory\n",
		0,
	),
	(
		"in-sq",
		"cat < ''; echo \"s=$?\"",
		"s=1\n",
		"./s.sh: line 1: : No such file or directory\n",
		0,
	),
	(
		"in-var",
		"e=; cat < \"$e\"; echo \"s=$?\"",
		"s=1\n",
		"./s.sh: line 1: : No such file or directory\n",
		0,
	),
	(
		"readlink",
		"readlink /proc/self/fd/0 < \"\"; echo \"s=$?\"",
		"s=1\n",
		"./s.sh: line 1: : No such file or directory\n",
		0,
	),
	(
		"in-builtin",
		"read x < \"\"; echo \"s=$? x=$x\"",
		"s=1 x=\n",
		"./s.sh: line 1: : No such file or directory\n",
		0,
	),
	(
		"out-ext",
		"echo x > \"\"; echo \"s=$?\"; ls",
		"s=1\nfifo\nin\ns.sh\nsub\nx\n",
		"./s.sh: line 1: : No such file or directory\n",
		0,
	),
	(
		"append",
		"echo x >> \"\"; echo \"s=$?\"; ls",
		"s=1\nfifo\nin\ns.sh\nsub\nx\n",
		"./s.sh: line 1: : No such file or directory\n",
		0,
	),
	(
		"clobber",
		"echo x >| \"\"; echo \"s=$?\"; ls",
		"s=1\nfifo\nin\ns.sh\nsub\nx\n",
		"./s.sh: line 1: : No such file or directory\n",
		0,
	),
	(
		"noclobber",
		"set -C; echo x > \"\"; echo \"s=$?\"; ls",
		"s=1\nfifo\nin\ns.sh\nsub\nx\n",
		"./s.sh: line 1: : No such file or directory\n",
		0,
	),
	(
		"rw",
		"cat <> \"\"; echo \"s=$?\"",
		"s=1\n",
		"./s.sh: line 1: : No such file or directory\n",
		0,
	),
	(
		"both",
		"echo x &> \"\"; echo \"s=$?\"; ls",
		"s=1\nfifo\nin\ns.sh\nsub\nx\n",
		"./s.sh: line 1: : No such file or directory\n",
		0,
	),
	(
		"both-append",
		"echo x &>> \"\"; echo \"s=$?\"; ls",
		"s=1\nfifo\nin\ns.sh\nsub\nx\n",
		"./s.sh: line 1: : No such file or directory\n",
		0,
	),
	(
		"err",
		"ls nosuch 2> \"\"; echo \"s=$?\"",
		"s=1\n",
		"./s.sh: line 1: : No such file or directory\n",
		0,
	),
	(
		"null-out",
		": > \"\"; echo \"s=$?\"; ls",
		"s=1\nfifo\nin\ns.sh\nsub\nx\n",
		"./s.sh: line 1: : No such file or directory\n",
		0,
	),
	("null-in", ": < \"\"", "", "./s.sh: line 1: : No such file or directory\n", 1),
	(
		"exec-fd",
		"exec 3< \"\"; echo \"s=$?\"",
		"s=1\n",
		"./s.sh: line 1: : No such file or directory\n",
		0,
	),
	(
		"exec-fd-out",
		"exec 3> \"\"; echo \"s=$?\"; ls",
		"s=1\nfifo\nin\ns.sh\nsub\nx\n",
		"./s.sh: line 1: : No such file or directory\n",
		0,
	),
	(
		"exec-var",
		"exec {fd}< \"\"; echo \"s=$? fd=$fd\"",
		"s=1 fd=\n",
		"./s.sh: line 1: : No such file or directory\n",
		0,
	),
	(
		"group",
		"{ echo in; } < \"\"; echo \"s=$?\"",
		"s=1\n",
		"./s.sh: line 1: : No such file or directory\n",
		0,
	),
	(
		"subshell",
		"( echo in ) < \"\"; echo \"s=$?\"",
		"s=1\n",
		"./s.sh: line 1: : No such file or directory\n",
		0,
	),
	(
		"while",
		"while read -r l; do echo \"$l\"; done < \"\"; echo \"s=$?\"",
		"s=1\n",
		"./s.sh: line 1: : No such file or directory\n",
		0,
	),
	(
		"fn",
		"f() { echo in; }; f < \"\"; echo \"s=$?\"",
		"s=1\n",
		"./s.sh: line 1: : No such file or directory\n",
		0,
	),
	(
		"bg",
		"cat < \"\" & wait $!; echo \"s=$?\"",
		"s=1\n",
		"./s.sh: line 1: : No such file or directory\n",
		0,
	),
	(
		"pipe",
		"cat < \"\" | cat; echo \"s=$?\"",
		"s=0\n",
		"./s.sh: line 1: : No such file or directory\n",
		0,
	),
	(
		"later",
		"cat < in > \"\"; echo \"s=$?\"; ls",
		"s=1\nfifo\nin\ns.sh\nsub\nx\n",
		"./s.sh: line 1: : No such file or directory\n",
		0,
	),
	(
		"comsub-file",
		"x=$(< \"\"); echo \"st=$? [$x]\"",
		"st=1 []\n",
		"./s.sh: line 1: : No such file or directory\n",
		0,
	),
	(
		"comsub-cat",
		"x=$(cat < \"\"); echo \"s=$? x=$x\"",
		"s=1 x=\n",
		"./s.sh: line 1: : No such file or directory\n",
		0,
	),
	(
		"mapfile",
		"mapfile a < \"\"; echo \"s=$? n=${#a[@]}\"",
		"s=1 n=0\n",
		"./s.sh: line 1: : No such file or directory\n",
		0,
	),
	(
		"dup-in",
		"cat <& \"\"; echo \"s=$?\"",
		"s=1\n",
		"./s.sh: line 1: \"\": Bad file descriptor\n",
		0,
	),
	(
		"dup-out",
		"echo x >& \"\"; echo \"s=$?\"; ls",
		"s=1\nfifo\nin\ns.sh\nsub\nx\n",
		"./s.sh: line 1: \"\": Bad file descriptor\n",
		0,
	),
	(
		"dup-var",
		"e=; echo x >& \"$e\"; echo \"s=$?\"; ls",
		"s=1\nfifo\nin\ns.sh\nsub\nx\n",
		"./s.sh: line 1: \"$e\": Bad file descriptor\n",
		0,
	),
	(
		"dup-out-ext",
		"ls >& \"\"; echo \"s=$?\"; ls",
		"s=1\nfifo\nin\ns.sh\nsub\nx\n",
		"./s.sh: line 1: \"\": Bad file descriptor\n",
		0,
	),
	("dot", ". \"\"; echo \"s=$?\"", "s=1\n", "./s.sh: line 1: : No such file or directory\n", 0),
	(
		"source",
		"source \"\"; echo \"s=$?\"",
		"s=1\n",
		"./s.sh: line 1: : No such file or directory\n",
		0,
	),
	("exec", "exec \"\"; echo \"s=$?\"", "", "./s.sh: line 1: exec: : not found\n", 127),
	("hash-p", "hash -p \"\" x; echo \"s=$?\"; hash -t x; echo \"t=$?\"", "s=0\n\nt=0\n", "", 0),
	(
		"hash-run",
		"hash -p \"\" x; x; echo \"s=$?\"",
		"s=127\n",
		"./s.sh: line 1: : No such file or directory\n",
		0,
	),
	(
		"cd",
		"cd \"\"; echo \"s=$?\"; [ \"$PWD\" -ef ~ ] && echo here",
		"s=1\nhere\n",
		"./s.sh: line 1: cd: null directory\n",
		0,
	),
	(
		"cd-P",
		"cd -P \"\"; echo \"s=$?\"; [ \"$PWD\" -ef ~ ] && echo here",
		"s=1\nhere\n",
		"./s.sh: line 1: cd: null directory\n",
		0,
	),
	(
		"pushd",
		"pushd \"\" > /dev/null; echo \"s=$?\"; [ \"$PWD\" -ef ~ ] && echo here",
		"s=1\nhere\n",
		"./s.sh: line 1: pushd: null directory\n",
		0,
	),
	(
		"history-r",
		"set -o history; history -r \"\"; echo \"s=$?\"",
		"s=1\n",
		"./s.sh: line 1: history: empty filename\n",
		0,
	),
	(
		"history-w",
		"set -o history; history -w \"\"; echo \"s=$?\"; ls",
		"s=1\nfifo\nin\ns.sh\nsub\nx\n",
		"./s.sh: line 1: history: empty filename\n",
		0,
	),
	(
		"histfile-empty",
		"set -o history; HISTFILE=; history -w; echo \"s=$?\"",
		"s=1\n",
		"./s.sh: line 1: history: HISTFILE: parameter null or not set\n",
		0,
	),
	("command", "\"\"; echo \"s=$?\"", "s=127\n", "./s.sh: line 1: : command not found\n", 0),
	(
		"command-path-dot",
		"PATH=.; \"\"; echo \"s=$?\"",
		"s=127\n",
		"./s.sh: line 1: : command not found\n",
		0,
	),
	("command-v", "command -v \"\"; echo \"s=$?\"", "s=1\n", "", 0),
	("type", "type \"\"; echo \"s=$?\"", "s=1\n", "./s.sh: line 1: type: : not found\n", 0),
	(
		"test",
		"[ -e \"\" ]; echo \"e=$?\"; [ -d \"\" ]; echo \"d=$?\"; [ -f \"\" ]; echo \"f=$?\"; [ -r \
		 \"\" ]; echo \"r=$?\"; [ -x \"\" ]; echo \"x=$?\"; [ -L \"\" ]; echo \"L=$?\"",
		"e=1\nd=1\nf=1\nr=1\nx=1\nL=1\n",
		"",
		0,
	),
	(
		"cond",
		"[[ -e \"\" ]]; echo \"e=$?\"; [[ -d \"\" ]]; echo \"d=$?\"; [[ -r \"\" ]]; echo \"r=$?\"",
		"e=1\nd=1\nr=1\n",
		"",
		0,
	),
	(
		"exec-sub",
		"exec sub; echo \"s=$?\"",
		"",
		"./s.sh: line 1: exec: sub: cannot execute: Is a directory\n",
		126,
	),
	(
		"exec-nosuch",
		"exec nosuch; echo \"s=$?\"",
		"",
		"./s.sh: line 1: exec: nosuch: not found\n",
		127,
	),
	(
		"path-dir",
		"mkdir -p p/foo; PATH=$PWD/p:$PATH; foo; echo \"s=$?\"",
		"s=127\n",
		"./s.sh: line 1: foo: command not found\n",
		0,
	),
	(
		"path-noexec",
		"mkdir p; echo : > p/foo; PATH=$PWD/p:$PATH; foo; echo \"s=$?\"; hash -t foo | sed \
		 \"s#.*/##\"",
		"s=126\nfoo\n",
		"./s.sh: line 1: DIR/p/foo: Permission denied\n",
		0,
	),
	("shebang", "./x; echo \"s=$?\"", "hi\ns=0\n", "", 0),
	("glob", "echo *", "fifo in s.sh sub x\n", "", 0),
	("glob-dir", "echo s*", "s.sh sub\n", "", 0),
	(
		"missing",
		"cat < nosuch; echo \"s=$?\"",
		"s=1\n",
		"./s.sh: line 1: nosuch: No such file or directory\n",
		0,
	),
	("dir", "cat < sub; echo \"s=$?\"", "s=1\n", CAT_DIR, 0),
];

/// The `fifo-defer` rows in bash mode (module docs): the job's message for
/// the empty word comes back through the FIFO, which the test reads.
const FIFO_BASH: &[(Row, Option<&str>)] = &[
	(
		(
			"fifo-defer-in",
			"/bin/cat > fifo 2>&1 < \"\" & eof; wait $!; echo \"s=$?\"",
			"s=1\n",
			"",
			0,
		),
		Some("./s.sh: line 1: : No such file or directory\n"),
	),
	(
		(
			"fifo-defer-err",
			"/bin/cat < in > fifo 2>&1 2> \"\" & eof; wait $!; echo \"s=$?\"",
			"s=1\n",
			"",
			0,
		),
		Some("./s.sh: line 1: : No such file or directory\n"),
	),
];

/// Rows: zsh 5.9's (`zsh -f`).
const ZSH: &[Row] = &[
	("in-ext", "cat < \"\"; echo \"s=$?\"", "s=1\n", "./s.sh:1: no such file or directory: \n", 0),
	("in-sq", "cat < ''; echo \"s=$?\"", "s=1\n", "./s.sh:1: no such file or directory: \n", 0),
	(
		"in-var",
		"e=; cat < \"$e\"; echo \"s=$?\"",
		"s=1\n",
		"./s.sh:1: no such file or directory: \n",
		0,
	),
	(
		"readlink",
		"readlink /proc/self/fd/0 < \"\"; echo \"s=$?\"",
		"s=1\n",
		"./s.sh:1: no such file or directory: \n",
		0,
	),
	(
		"in-builtin",
		"read x < \"\"; echo \"s=$? x=$x\"",
		"s=1 x=\n",
		"./s.sh:1: no such file or directory: \n",
		0,
	),
	(
		"out-ext",
		"echo x > \"\"; echo \"s=$?\"; ls",
		"s=1\nfifo\nin\ns.sh\nsub\nx\n",
		"./s.sh:1: no such file or directory: \n",
		0,
	),
	(
		"append",
		"echo x >> \"\"; echo \"s=$?\"; ls",
		"s=1\nfifo\nin\ns.sh\nsub\nx\n",
		"./s.sh:1: no such file or directory: \n",
		0,
	),
	(
		"clobber",
		"echo x >| \"\"; echo \"s=$?\"; ls",
		"s=1\nfifo\nin\ns.sh\nsub\nx\n",
		"./s.sh:1: no such file or directory: \n",
		0,
	),
	(
		"noclobber",
		"setopt noclobber; echo x > \"\"; echo \"s=$?\"; ls",
		"s=1\nfifo\nin\ns.sh\nsub\nx\n",
		"./s.sh:1: no such file or directory: \n",
		0,
	),
	(
		"noclobber-append",
		"setopt noclobber; echo x >> \"\"; echo \"s=$?\"; ls",
		"s=1\nfifo\nin\ns.sh\nsub\nx\n",
		"./s.sh:1: no such file or directory: \n",
		0,
	),
	("rw", "cat <> \"\"; echo \"s=$?\"", "s=1\n", "./s.sh:1: no such file or directory: \n", 0),
	(
		"both",
		"echo x &> \"\"; echo \"s=$?\"; ls",
		"s=1\nfifo\nin\ns.sh\nsub\nx\n",
		"./s.sh:1: no such file or directory: \n",
		0,
	),
	(
		"dup-out",
		"echo x >& \"\"; echo \"s=$?\"; ls",
		"s=1\nfifo\nin\ns.sh\nsub\nx\n",
		"./s.sh:1: no such file or directory: \n",
		0,
	),
	(
		"err",
		"ls nosuch 2> \"\"; echo \"s=$?\"",
		"s=1\n",
		"./s.sh:1: no such file or directory: \n",
		0,
	),
	(
		"null-out",
		": > \"\"; echo \"s=$?\"; ls",
		"s=1\nfifo\nin\ns.sh\nsub\nx\n",
		"./s.sh:1: no such file or directory: \n",
		0,
	),
	("null-in", ": < \"\"", "", "./s.sh:1: no such file or directory: \n", 1),
	(
		"exec-fd",
		"exec 3< \"\"; echo \"s=$?\"",
		"s=1\n",
		"./s.sh:1: no such file or directory: \n",
		0,
	),
	(
		"exec-fd-out",
		"exec 3> \"\"; echo \"s=$?\"; ls",
		"s=1\nfifo\nin\ns.sh\nsub\nx\n",
		"./s.sh:1: no such file or directory: \n",
		0,
	),
	(
		"exec-var",
		"exec {fd}< \"\"; echo \"s=$? fd=$fd\"",
		"s=1 fd=\n",
		"./s.sh:1: no such file or directory: \n",
		0,
	),
	(
		"group",
		"{ echo in; } < \"\"; echo \"s=$?\"",
		"s=1\n",
		"./s.sh:1: no such file or directory: \n",
		0,
	),
	(
		"subshell",
		"( echo in ) < \"\"; echo \"s=$?\"",
		"s=1\n",
		"./s.sh:1: no such file or directory: \n",
		0,
	),
	(
		"while",
		"while read -r l; do echo \"$l\"; done < \"\"; echo \"s=$?\"",
		"s=1\n",
		"./s.sh:1: no such file or directory: \n",
		0,
	),
	(
		"fn",
		"f() { echo in; }; f < \"\"; echo \"s=$?\"",
		"s=1\n",
		"./s.sh:1: no such file or directory: \n",
		0,
	),
	(
		"bg",
		"cat < \"\" & wait $!; echo \"s=$?\"",
		"s=1\n",
		"./s.sh:1: no such file or directory: \n",
		0,
	),
	(
		"pipe",
		"cat < \"\" | cat; echo \"s=$?\"",
		"s=0\n",
		"./s.sh:1: no such file or directory: \n",
		0,
	),
	(
		"later",
		"cat < in > \"\"; echo \"s=$?\"; ls",
		"s=1\nfifo\nin\ns.sh\nsub\nx\n",
		"./s.sh:1: no such file or directory: \n",
		0,
	),
	(
		"multios",
		"echo x > \"\" > out; echo \"s=$?\"; cat out",
		"s=1\n",
		"./s.sh:1: no such file or directory: \ncat: out: No such file or directory\n",
		1,
	),
	(
		"comsub-file",
		"x=$(< \"\"); echo \"st=$? [$x]\"",
		"st=1 []\n",
		"./s.sh:1: no such file or directory: \n",
		0,
	),
	(
		"comsub-cat",
		"x=$(cat < \"\"); echo \"s=$? x=$x\"",
		"s=1 x=\n",
		"./s.sh:1: no such file or directory: \n",
		0,
	),
	(
		"sysopen",
		"zmodload zsh/system; sysopen -r -u fd \"\"; echo \"s=$?\"",
		"s=1\n",
		"./s.sh:sysopen:1: can't open file : no such file or directory\n",
		0,
	),
	(
		"flock",
		"zmodload zsh/system; zsystem flock \"\"; echo \"s=$?\"",
		"s=1\n",
		"./s.sh:zsystem:1: failed to open  for writing: no such file or directory\n",
		0,
	),
	("exec", "exec \"\"; echo \"s=$?\"", "", "./s.sh:1: permission denied: \n", 126),
	(
		"exec-path-dir",
		"mkdir -p p/foo; PATH=$PWD/p:$PATH; exec foo; echo \"s=$?\"",
		"",
		"./s.sh:1: permission denied: foo\n",
		126,
	),
	(
		"exec-hook-empty",
		"command_not_found_handler() { echo \"cnf:[$1]\"; return 3; }; exec \"\"; echo after",
		"",
		"./s.sh:1: permission denied: \n",
		126,
	),
	("sub-exec", "( exec \"\" ); echo \"s=$?\"", "s=126\n", "./s.sh:1: permission denied: \n", 0),
	("command", "\"\"; echo \"s=$?\"", "s=126\n", "./s.sh:1: permission denied: \n", 0),
	("command-exec", "command \"\"; echo \"s=$?\"", "s=126\n", "./s.sh:1: permission denied: \n", 0),
	(
		"hook-empty",
		"command_not_found_handler() { echo \"cnf:[$1]\"; return 3; }; \"\"; echo \"s=$?\"",
		"s=126\n",
		"./s.sh:1: permission denied: \n",
		0,
	),
	(
		"hook-dir",
		"command_not_found_handler() { echo \"cnf:$1\"; return 3; }; mkdir -p p/foo; \
		 PATH=$PWD/p:$PATH; foo; echo \"s=$?\"",
		"s=126\n",
		"./s.sh:1: permission denied: foo\n",
		0,
	),
	(
		"path-dir",
		"mkdir -p p/foo; PATH=$PWD/p:$PATH; foo; echo \"s=$?\"; hash | grep -c foo",
		"s=126\n0\n",
		"./s.sh:1: permission denied: foo\n",
		1,
	),
	(
		"path-noexec",
		"mkdir p; echo : > p/foo; PATH=$PWD/p:$PATH; foo; echo \"s=$?\"; hash | grep -c foo",
		"s=126\n0\n",
		"./s.sh:1: permission denied: foo\n",
		1,
	),
	(
		"path-empty-entry",
		"PATH=:/usr/bin:/bin; \"\"; echo \"s=$?\"",
		"s=126\n",
		"./s.sh:1: permission denied: \n",
		0,
	),
	("path-dot", "PATH=.; \"\"; echo \"s=$?\"", "s=127\n", "./s.sh:1: command not found: \n", 0),
	(
		"path-only-empty",
		"PATH=; \"\"; echo \"s=$?\"",
		"s=127\n",
		"./s.sh:1: command not found: \n",
		0,
	),
	("hash-run", "hash x=; x; echo \"s=$?\"", "s=127\n", "./s.sh:1: command not found: x\n", 0),
	("shebang", "./x; echo \"s=$?\"", "s=126\n", "./s.sh:1: exec format error: ./x\n", 0),
	(
		"shebang-sp",
		"printf \"#!   \\necho hi\\n\" > z; chmod +x z; ./z; echo \"s=$?\"",
		"s=126\n",
		"./s.sh:1: exec format error: ./z\n",
		0,
	),
	(
		"shebang-path",
		"mkdir p; cp x p/y; PATH=$PWD/p:$PATH; y; echo \"s=$?\"",
		"s=126\n",
		"./s.sh:1: exec format error: y\n",
		0,
	),
	(
		"shebang-missing",
		"printf \"#!/nonexistent\\necho hi\\n\" > z; chmod +x z; ./z; echo \"s=$?\"",
		"s=127\n",
		"./s.sh:1: ./z: bad interpreter: /nonexistent: no such file or directory\n",
		0,
	),
	(
		"hook-plain",
		"command_not_found_handler() { echo \"cnf:$1\"; return 3; }; nosuch; echo \"s=$?\"",
		"cnf:nosuch\ns=3\n",
		"",
		0,
	),
	(
		"path-dir-then-exec",
		"mkdir -p p/ls; PATH=$PWD/p:$PATH; ls in; echo \"s=$?\"",
		"in\ns=0\n",
		"",
		0,
	),
	("command-v", "command -v \"\"; echo \"s=$?\"", "s=1\n", "", 0),
	("whence", "whence -p \"\"; echo \"s=$?\"", "s=1\n", "", 0),
	(
		"test",
		"[ -e \"\" ]; echo \"e=$?\"; [ -d \"\" ]; echo \"d=$?\"; [ -f \"\" ]; echo \"f=$?\"; [ -r \
		 \"\" ]; echo \"r=$?\"; [ -x \"\" ]; echo \"x=$?\"; [ -L \"\" ]; echo \"L=$?\"",
		"e=1\nd=1\nf=1\nr=1\nx=1\nL=1\n",
		"",
		0,
	),
	(
		"cond",
		"[[ -e \"\" ]]; echo \"e=$?\"; [[ -d \"\" ]]; echo \"d=$?\"; [[ -r \"\" ]]; echo \"r=$?\"",
		"e=1\nd=1\nr=1\n",
		"",
		0,
	),
	("cd", "cd \"\"; echo \"s=$?\"; [ \"$PWD\" -ef ~ ] && echo here", "s=0\nhere\n", "", 0),
	("cd-P", "cd -P \"\"; echo \"s=$?\"; [ \"$PWD\" -ef ~ ] && echo here", "s=0\nhere\n", "", 0),
	("glob", "echo *", "fifo in s.sh sub x\n", "", 0),
	("glob-dir", "echo s*", "s.sh sub\n", "", 0),
	(
		"missing",
		"cat < nosuch; echo \"s=$?\"",
		"s=1\n",
		"./s.sh:1: no such file or directory: nosuch\n",
		0,
	),
	("dir", "cat < sub; echo \"s=$?\"", "s=1\n", CAT_DIR, 0),
];

/// The `fifo-defer` rows in zsh mode (module docs): the job opens the FIFO,
/// which the test reads (nothing comes through it), and its message stays on
/// stderr.
const FIFO_ZSH: &[(Row, Option<&str>)] = &[
	(
		(
			"fifo-defer-in",
			"/bin/cat > fifo < \"\" & eof; wait $!; echo \"s=$?\"",
			"s=1\n",
			"./s.sh:1: no such file or directory: \n",
			0,
		),
		Some(""),
	),
	(
		(
			"fifo-defer-err",
			"/bin/cat < in > fifo 2> \"\" & eof; wait $!; echo \"s=$?\"",
			"s=1\n",
			"./s.sh:1: no such file or directory: \n",
			0,
		),
		Some(""),
	),
];

/// Rows: zsh 5.9's with `-c`: from a script file zsh names a failed `.` by the
/// file it sourced, a difference of its own.
const ZSH_C: &[Row] = &[
	("dot-c", ". \"\"; echo \"s=$?\"", "s=127\n", "zsh:.:1: no such file or directory: \n", 0),
	(
		"source-c",
		"source \"\"; echo \"s=$?\"",
		"s=127\n",
		"zsh:source:1: no such file or directory: \n",
		0,
	),
];
