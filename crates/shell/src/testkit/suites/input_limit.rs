//! The bound on what one read keeps (`EngineConfig::input_limit`), on
//! engines configured with a small one so the inputs stay small.

use crate::{
	bash::{EngineConfig, ModeId, Script, ShellInit},
	testkit::{FakeHost, Fault, MemFs, Rig, fault::skeleton_init},
};

/// Run `src` as bash on `fs`, keeping at most `input_limit` bytes in one
/// read: stdout, stderr, status.
fn bash_with_limit(fs: MemFs, input_limit: usize, src: &str) -> (String, String, i32) {
	run_with_limit(skeleton_init(&[]), fs, input_limit, src)
}

/// As [`bash_with_limit`], under `init`'s mode.
fn run_with_limit(
	init: ShellInit,
	fs: MemFs,
	input_limit: usize,
	src: &str,
) -> (String, String, i32) {
	let cfg = EngineConfig { input_limit, ..EngineConfig::default() };
	let mut rig = Rig::with_config(FakeHost::new().with_fs(fs), init, cfg);
	let status = rig.run(Script::command(src.as_bytes().to_vec()), Fault::None);
	(
		String::from_utf8_lossy(&rig.host.stdout.bytes()).into_owned(),
		String::from_utf8_lossy(&rig.host.stderr.bytes()).into_owned(),
		status,
	)
}

/// zsh `read` and a script read from standard input report a line past the
/// bound instead of ending as if their input had: `read` sets nothing and
/// returns 1, and the script stops there with status 1.
#[test]
fn zsh_read_and_a_stdin_script_report_the_input_limit() {
	const LIMIT: usize = 4096;
	let fs = MemFs::new();
	fs.add_file("/tmp/text", &vec![b'a'; LIMIT + 1], 0o644);
	fs.add_file(
		"/tmp/script",
		format!("echo {}\necho after\n", "a".repeat(LIMIT)).as_bytes(),
		0o644,
	);
	let zsh = ShellInit { mode: ModeId::Zsh, argv0: "zsh".into(), ..skeleton_init(&[]) };
	for (init, src, out) in [
		(zsh, "read -r x < /tmp/text; echo \"st=$? len=${#x}\"", "st=1 len=0\n"),
		(skeleton_init(&[]), "bash < /tmp/script; echo \"st=$?\"", "st=1\n"),
	] {
		let (stdout, stderr, status) = run_with_limit(init, fs.clone(), LIMIT, src);
		assert_eq!((stdout.as_str(), status), (out, 0), "{src}: {stderr}");
		assert!(
			stderr.contains("input exceeds 4096 bytes, the most a read keeps"),
			"{src}: {stderr}"
		);
	}
}

#[test]
fn overlong_stdin_discards_pending_script_commands_but_eof_does_not() {
	const LIMIT: usize = 4096;
	let fs = MemFs::new();
	let heredoc = "echo before\necho pending <<EOF\npartial body\n";
	let continued = "echo before\necho pending \\\n";
	let long = "x".repeat(LIMIT + 1);
	for prefix in [heredoc, continued] {
		fs.add_file("/tmp/script", format!("{prefix}{long}\nEOF\necho after\n").as_bytes(), 0o644);
		let src = "bash < /tmp/script; echo \"st=$?\"";
		let (out, err, status) = bash_with_limit(fs.clone(), LIMIT, src);
		assert_eq!((out.as_str(), status), ("before\nst=1\n", 0), "{err}");
		assert!(err.contains("input exceeds 4096 bytes"), "{err}");
	}

	fs.add_file("/tmp/script", format!("{heredoc}EOF\necho last").as_bytes(), 0o644);
	let (out, err, status) = bash_with_limit(fs, LIMIT, "bash < /tmp/script");
	assert_eq!((out.as_str(), err.as_str(), status), ("before\npending\nlast\n", "", 0));
}

/// `$(<file)`, `mapfile` and `read` of one byte past the bound fail there
/// with a message and status 1, and keep nothing. They kept all of it, so
/// `x=$(</dev/zero)` filled memory until the run was cancelled. `read`
/// drops NUL bytes, so its input is text with no newline.
#[test]
fn a_read_keeps_at_most_the_input_limit() {
	const LIMIT: usize = 1 << 20;
	let fs = MemFs::new();
	fs.add_file("/tmp/zeros", &vec![0; LIMIT + 1], 0o644);
	fs.add_file("/tmp/text", &vec![b'a'; LIMIT + 1], 0o644);
	for (src, out) in [
		("x=$(< /tmp/zeros); echo \"st=$? len=${#x}\"", "st=1 len=0\n"),
		("mapfile -t a < /tmp/zeros; echo \"st=$? n=${#a[@]}\"", "st=1 n=0\n"),
		("read -r x < /tmp/text; echo \"st=$? len=${#x}\"", "st=1 len=0\n"),
	] {
		let (stdout, stderr, status) = bash_with_limit(fs.clone(), LIMIT, src);
		assert_eq!((stdout.as_str(), status), (out, 0), "{src}: {stderr}");
		assert!(stderr.contains("input exceeds 1 MiB, the most a read keeps"), "{src}: {stderr}");
	}
}

/// The parts of one `read` share the bound. Without `-r` each `\`-newline
/// started a new part, and the bound held for each part alone, so
/// `yes 'a\' | read x` grew until the run was cancelled. Here eight lines of
/// 512 bytes fill the bound and the ninth passes it, in bash and in zsh,
/// whose `read` kept a bound per part after bash's no longer did.
#[test]
fn continuation_lines_of_one_read_share_the_input_limit() {
	let fs = MemFs::new();
	let line = format!("{}\\\n", "a".repeat(510));
	fs.add_file("/tmp/lines", format!("{}end\n", line.repeat(16)).as_bytes(), 0o644);
	let zsh = ShellInit { mode: ModeId::Zsh, argv0: "zsh".into(), ..skeleton_init(&[]) };
	for init in [skeleton_init(&[]), zsh] {
		let src = "read x < /tmp/lines; echo \"st=$? len=${#x}\"";
		let (stdout, stderr, status) = run_with_limit(init, fs.clone(), 4096, src);
		assert_eq!((stdout.as_str(), status), ("st=1 len=0\n", 0), "{stderr}");
		assert!(stderr.contains("input exceeds 4096 bytes, the most a read keeps"), "{stderr}");
	}
}

/// zsh `read` keeps at most the bound over all its parts.
///
/// - A slow pipe whose every piece ends with a `\` does not split the read: it
///   waits after each `\` inside one part. Sixteen pieces of 512 bytes pass a
///   bound of 4 KiB and are refused; under 16 KiB they are read whole.
/// - `read -t` takes its first byte in a part of its own (the poll), and the
///   rest of the line is a second part that shares the bound with it. So a line
///   of 4,096 bytes and its newline passes a bound of 4 KiB with `-t` as
///   without it, and one byte less fits both ways. With a bound for each part,
///   the `-t` read kept the longer line.
#[test]
fn zsh_read_parts_share_the_input_limit() {
	const PIECE: usize = 512;
	let first = [vec![b'a'; PIECE - 1], b"\\".to_vec()].concat();
	let next = [b"\n".to_vec(), vec![b'a'; PIECE - 2], b"\\".to_vec()].concat();
	let pieces = [first, next.repeat(15), b"\nend\n".to_vec()].concat();
	let line = |n: usize| [vec![b'a'; n], b"\n".to_vec()].concat();
	let read = "read x; print -r -- \"st=$? len=${#x}\"";
	let read_t = "read -t 5 x; print -r -- \"st=$? len=${#x}\"";
	for (input, pause, limit, src, out) in [
		(pieces.clone(), Some(PIECE), 4096, read, "st=1 len=0\n"),
		(pieces, Some(PIECE), 16 << 10, read, "st=0 len=8164\n"),
		(line(4096), None, 4096, read, "st=1 len=0\n"),
		(line(4096), None, 4096, read_t, "st=1 len=0\n"),
		(line(4095), None, 4096, read, "st=0 len=4095\n"),
		(line(4095), None, 4096, read_t, "st=0 len=4095\n"),
	] {
		let zsh = ShellInit { mode: ModeId::Zsh, argv0: "zsh".into(), ..skeleton_init(&[]) };
		let cfg = EngineConfig { input_limit: limit, ..EngineConfig::default() };
		let mut host = FakeHost::new().with_stdin(&input);
		if let Some(every) = pause {
			host = host.with_stdin_pauses(every);
		}
		let mut rig = Rig::with_config(host, zsh, cfg);
		let status = rig.run(Script::command(src.as_bytes().to_vec()), Fault::None);
		let stdout = String::from_utf8_lossy(&rig.host.stdout.bytes()).into_owned();
		let stderr = String::from_utf8_lossy(&rig.host.stderr.bytes()).into_owned();
		let shape = format!("{src} on {} bytes, bound {limit}", input.len());
		assert_eq!((stdout.as_str(), status), (out, 0), "{shape}: {stderr}");
		assert_eq!(
			stderr.contains(&format!("input exceeds {limit} bytes, the most a read keeps")),
			out.starts_with("st=1"),
			"{shape}: {stderr}"
		);
	}
}

/// A run of `\` newlines with nothing between them keeps one: they vanish,
/// so 4,096 of them (8 KiB) and a word read under a bound of 4 KiB, in
/// bash and in zsh. The read takes them in one part; keeping each would
/// pass the bound.
#[test]
fn continuation_lines_with_nothing_between_keep_nothing() {
	let fs = MemFs::new();
	fs.add_file(
		"/tmp/lines",
		[b"\\\n".repeat(4096), b"end\n".to_vec()]
			.concat()
			.as_slice(),
		0o644,
	);
	let zsh = ShellInit { mode: ModeId::Zsh, argv0: "zsh".into(), ..skeleton_init(&[]) };
	for init in [skeleton_init(&[]), zsh] {
		let src = "read x < /tmp/lines; echo \"st=$? x=$x\"";
		let (stdout, stderr, status) = run_with_limit(init, fs.clone(), 4096, src);
		assert_eq!((stdout.as_str(), stderr.as_str(), status), ("st=0 x=end\n", "", 0));
	}
}

/// A `select` reply past the bound is reported, and the loop ends with
/// status 1. Before, the loop ended as at the end of input, with status 0
/// and no message.
#[test]
fn a_select_reply_past_the_input_limit_is_reported() {
	let fs = MemFs::new();
	fs.add_file("/tmp/reply", format!("{}\n", "1".repeat(4097)).as_bytes(), 0o644);
	let src = "select x in a; do echo \"x=$x\"; done < /tmp/reply; echo \"st=$?\"";
	let (stdout, stderr, status) = bash_with_limit(fs, 4096, src);
	assert_eq!((stdout.as_str(), status), ("st=1\n", 0), "{stderr}");
	assert!(stderr.contains("input exceeds 4096 bytes, the most a read keeps"), "{stderr}");
}

/// An unfinished multibyte character at the end of the input is kept as
/// one character, with a start beside its bytes (`Line` in
/// bash/vm/builtins/io.rs). Its push comes once the input ended, so it
/// shares the bound too: here `xx` and two bytes of a three-byte character
/// take 4 bytes and 3 starts, 16 bytes past a bound of 8, and the line is
/// refused. Under a bound of 64 the same line is kept whole.
#[test]
fn an_unfinished_character_at_the_end_shares_the_input_limit() {
	let fs = MemFs::new();
	fs.add_file("/tmp/tail", b"xx\xe2\x82", 0o644);
	let src = "unset LC_ALL LC_CTYPE; LANG=en_US.UTF-8; IFS= read -r x < /tmp/tail; st=$?; [[ $x \
	           == $'xx\\xe2\\x82' ]] && kept=whole || kept=${#x}; echo \"st=$st kept=$kept\"";
	let (stdout, stderr, status) = bash_with_limit(fs.clone(), 8, src);
	assert_eq!((stdout.as_str(), status), ("st=1 kept=0\n", 0), "{stderr}");
	assert!(stderr.contains("input exceeds 8 bytes, the most a read keeps"), "{stderr}");
	let (stdout, stderr, status) = bash_with_limit(fs, 64, src);
	assert_eq!((stdout.as_str(), stderr.as_str(), status), ("st=1 kept=whole\n", "", 0));
}

/// The parts of one `mapfile` share the bound too. With a callback it reads
/// a quantum of lines per part and runs the callback between parts, so
/// `yes | mapfile -C : a` grew without end. Here each part is one line of
/// 512 bytes: lines 1 to 7 are stored, line 8 is read for its callback, and
/// line 9 passes the bound.
#[test]
fn the_parts_of_one_mapfile_share_the_input_limit() {
	let fs = MemFs::new();
	let line = format!("{}\n", "b".repeat(511));
	fs.add_file("/tmp/lines", line.repeat(16).as_bytes(), 0o644);
	let src = "mapfile -t -C : -c 1 a < /tmp/lines; echo \"st=$? n=${#a[@]}\"";
	let (stdout, stderr, status) = bash_with_limit(fs, 4096, src);
	assert_eq!((stdout.as_str(), status), ("st=1 n=7\n", 0), "{stderr}");
	assert!(stderr.contains("input exceeds 4096 bytes, the most a read keeps"), "{stderr}");
}

/// A command substitution keeps at most the bound. `${ cmd; }` captures the
/// shell's own stdout: a write past the bound fails there with `File too
/// large`, not with `EPIPE`, whose virtual SIGPIPE would end the shell, so
/// the substitution reports the bound, keeps nothing and the shell goes on.
/// `$(cmd)` stops its writer as a closed pipe does. Exactly the bound is
/// kept (the control).
#[test]
fn a_substitution_past_the_limit_fails_and_the_shell_goes_on() {
	for (src, out) in [
		("x=${ printf '%011d' 0; }; echo \"reached st=$? len=${#x}\"", "reached st=1 len=0\n"),
		("x=$(printf '%011d' 0); echo \"reached len=${#x}\"", "reached len=0\n"),
	] {
		let (stdout, stderr, status) = bash_with_limit(MemFs::new(), 10, src);
		assert_eq!((stdout.as_str(), status), (out, 0), "{src}: {stderr}");
		assert!(stderr.contains("input exceeds 10 bytes, the most a read keeps"), "{src}: {stderr}");
	}
	let src = "x=${ printf '%010d' 0; }; y=$(printf '%010d' 0); echo \"st=$? ${#x} ${#y}\"";
	let (stdout, stderr, status) = bash_with_limit(MemFs::new(), 10, src);
	assert_eq!((stdout.as_str(), stderr.as_str(), status), ("st=0 10 10\n", "", 0));
}
