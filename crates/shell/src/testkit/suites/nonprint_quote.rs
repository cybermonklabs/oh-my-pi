//! Quoted and visible output of unprintable and high bytes.
//!
//! zsh 5.9: the `mb_niceformat` forms (`quotedzputs`, `nicezputs`,
//! `${(V)}`, messages) decode characters by the locale alone, whatever
//! `MULTIBYTE` says, and let bytes through with `PRINT_EIGHT_BIT`;
//! `quotestring` (`(q)`, `(qqqq)`) follows `MULTIBYTE`; `trap` lists through
//! `quotedzputs`. bash 5.3: `trap -p` and `alias` write the text through
//! `sh_single_quote` (raw bytes); `declare -p`, `${x@Q}`, `@A`, `@K` and
//! `set` quote by the locale (in the C locale every byte above 0x7f is
//! octal). Both shells take printability and the pattern classes from the
//! C library (glibc), and print a message's names as bytes. Expected bytes
//! come from `zsh -f -c` 5.9 and bash 5.3.0 (`bash --norc --noprofile -c`).

use crate::{
	bash::{ModeId, Origin, Script, ShellInit},
	testkit::{FakeHost, Fault, Rig, fault::skeleton_init},
};

/// A case name, the script, its stdout, stderr and status.
type Row = (&'static str, &'static [u8], &'static [u8], &'static [u8], i32);

/// Run each row in a fresh shell of `mode`; the names of rows whose output
/// or status differ.
fn failing(mode: ModeId, argv0: &str, rows: &[Row]) -> Vec<String> {
	let mut bad = Vec::new();
	for &(name, src, out, err, status) in rows {
		let init = ShellInit { mode, argv0: argv0.into(), ..skeleton_init(&[]) };
		let mut rig = Rig::new(FakeHost::new(), init);
		let got_status = rig.run(Script::command(src.to_vec()), Fault::None);
		let got = (rig.host.stdout.bytes(), rig.host.stderr.bytes(), got_status);
		if got != (out.to_vec(), err.to_vec(), status) {
			let show = |b: &[u8]| b.escape_ascii().to_string();
			bad.push(format!(
				"{name}: out {} err {} st {} (want out {} err {} st {status})",
				show(&got.0),
				show(&got.1),
				got.2,
				show(out),
				show(err),
			));
		}
	}
	bad
}

/// [`failing`] over the rows the fix changes and the control rows it must
/// not.
fn check(mode: ModeId, argv0: &str, rows: &[Row], controls: &[Row]) {
	assert_eq!(failing(mode, argv0, controls), Vec::<String>::new(), "controls");
	assert_eq!(failing(mode, argv0, rows), Vec::<String>::new(), "rows");
}

/// A locale (`LC_ALL`), the input an interactive shell reads on standard
/// input, its stdout and stderr (prompts and job-control notices left out).
type Line = (&'static str, &'static [u8], &'static [u8], &'static [u8]);

/// Run each row's input through a fresh interactive shell of `mode`
/// (zsh: `zsh -f -i +o promptsp` with `PS1=`; bash: `history` and
/// `histexpand` on); the rows whose output differs.
fn interactive_failing(mode: ModeId, rows: &[Line]) -> Vec<String> {
	let mut bad = Vec::new();
	for &(lc, input, out, err) in rows {
		let zsh = mode == ModeId::Zsh;
		let init = ShellInit {
			mode,
			argv0: if zsh { "zsh" } else { "bash" }.into(),
			interactive: true,
			env: vec![
				("PATH".into(), "/usr/bin:/bin".into()),
				("PS1".into(), "".into()),
				("LC_ALL".into(), lc.into()),
			],
			options: if zsh {
				vec![("promptsp".into(), false), ("rcs".into(), false)]
			} else {
				vec![("history".into(), true), ("histexpand".into(), true)]
			},
			..skeleton_init(&[])
		};
		let mut rig = Rig::new(FakeHost::new().with_stdin(input), init);
		rig.run(Script { origin: Origin::Stdin, ..Script::command(Vec::new()) }, Fault::None);
		let got = (rig.host.stdout.bytes(), rig.host.stderr.bytes());
		if got != (out.to_vec(), err.to_vec()) {
			let show = |b: &[u8]| b.escape_ascii().to_string();
			bad.push(format!(
				"{lc} {}: out {} err {} (want out {} err {})",
				show(input),
				show(&got.0),
				show(&got.1),
				show(out),
				show(err),
			));
		}
	}
	bad
}

/// [`interactive_failing`] over rows and controls.
fn check_interactive(mode: ModeId, rows: &[Line], controls: &[Line]) {
	assert_eq!(interactive_failing(mode, controls), Vec::<String>::new(), "controls");
	assert_eq!(interactive_failing(mode, rows), Vec::<String>::new(), "rows");
}

/// zsh `illegal modifier: %c` (hist.c): the character the lexer read from
/// the metafied line (`Meta` for NUL and 0x83 to 0xa2) as an unsigned value
/// to `wcs_nicechar`: in a UTF-8 locale U+00A0 to U+00FF print as UTF-8, in
/// the C locale a byte above 0x7f is `\M-…`; `PRINT_EIGHT_BIT` passes
/// either through. Golden: `PS1= zsh -f -i +o promptsp` 5.9 reading a pipe.
#[test]
fn zsh_bad_history_modifier_shows_the_char_as_zsh() {
	let rows: &[Line] = &[
		("C", b"echo a\n!!:\xff\necho st=$?\n", b"a\nst=1\n", b"zsh: illegal modifier: \\M-^?\n"),
		("C", b"echo a\n!!:\xc3\necho st=$?\n", b"a\nst=1\n", b"zsh: illegal modifier: \\M-C\n"),
		("C", b"echo a\n!!:\xe9\necho st=$?\n", b"a\nst=1\n", b"zsh: illegal modifier: \\M-i\n"),
		("C", b"echo a\n!!:\xa0\necho st=$?\n", b"a\nst=1\n", b"zsh: illegal modifier: \\M-^C\n"),
		("C", b"echo a\n!!:\x85\necho st=$?\n", b"a\nst=1\n", b"zsh: illegal modifier: \\M-^C\n"),
		("C", b"echo a\n!!:\x83\necho st=$?\n", b"a\nst=1\n", b"zsh: illegal modifier: \\M-^C\n"),
		("C", b"echo a\n!!:\x01\necho st=$?\n", b"a\nst=1\n", b"zsh: illegal modifier: ^A\n"),
		("C", b"echo a\n!!:\x80\necho st=$?\n", b"a\nst=1\n", b"zsh: illegal modifier: \\M-^@\n"),
		("C", b"echo a\n!!:\xe0\necho st=$?\n", b"a\nst=1\n", b"zsh: illegal modifier: \\M-`\n"),
		(
			"C",
			b"setopt printeightbit\necho a\n!!:\xff\necho st=$?\n",
			b"a\nst=1\n",
			b"zsh: illegal modifier: \xff\n",
		),
		(
			"C",
			b"setopt printeightbit\necho a\n!!:\x85\necho st=$?\n",
			b"a\nst=1\n",
			b"zsh: illegal modifier: \x83\n",
		),
		(
			"C",
			b"setopt printeightbit\necho a\n!!:\x80\necho st=$?\n",
			b"a\nst=1\n",
			b"zsh: illegal modifier: \x80\n",
		),
		(
			"C",
			b"setopt printeightbit\necho a\n!!:\xe0\necho st=$?\n",
			b"a\nst=1\n",
			b"zsh: illegal modifier: \xe0\n",
		),
		(
			"C.UTF-8",
			b"echo a\n!!:\xff\necho st=$?\n",
			b"a\nst=1\n",
			b"zsh: illegal modifier: \xc3\xbf\n",
		),
		(
			"C.UTF-8",
			b"echo a\n!!:\xc3\necho st=$?\n",
			b"a\nst=1\n",
			b"zsh: illegal modifier: \xc3\x83\n",
		),
		(
			"C.UTF-8",
			b"echo a\n!!:\xe9\necho st=$?\n",
			b"a\nst=1\n",
			b"zsh: illegal modifier: \xc3\xa9\n",
		),
		(
			"C.UTF-8",
			b"echo a\n!!:\xa0\necho st=$?\n",
			b"a\nst=1\n",
			b"zsh: illegal modifier: \\M-^C\n",
		),
		(
			"C.UTF-8",
			b"echo a\n!!:\x85\necho st=$?\n",
			b"a\nst=1\n",
			b"zsh: illegal modifier: \\M-^C\n",
		),
		(
			"C.UTF-8",
			b"echo a\n!!:\x83\necho st=$?\n",
			b"a\nst=1\n",
			b"zsh: illegal modifier: \\M-^C\n",
		),
		("C.UTF-8", b"echo a\n!!:\x01\necho st=$?\n", b"a\nst=1\n", b"zsh: illegal modifier: ^A\n"),
		(
			"C.UTF-8",
			b"echo a\n!!:\x80\necho st=$?\n",
			b"a\nst=1\n",
			b"zsh: illegal modifier: \\M-^@\n",
		),
		(
			"C.UTF-8",
			b"echo a\n!!:\xe0\necho st=$?\n",
			b"a\nst=1\n",
			b"zsh: illegal modifier: \xc3\xa0\n",
		),
		(
			"C.UTF-8",
			b"setopt printeightbit\necho a\n!!:\xff\necho st=$?\n",
			b"a\nst=1\n",
			b"zsh: illegal modifier: \xc3\xbf\n",
		),
		(
			"C.UTF-8",
			b"setopt printeightbit\necho a\n!!:\x85\necho st=$?\n",
			b"a\nst=1\n",
			b"zsh: illegal modifier: \xc2\x83\n",
		),
		(
			"C.UTF-8",
			b"setopt printeightbit\necho a\n!!:\x80\necho st=$?\n",
			b"a\nst=1\n",
			b"zsh: illegal modifier: \xc2\x80\n",
		),
		(
			"C.UTF-8",
			b"setopt printeightbit\necho a\n!!:\xe0\necho st=$?\n",
			b"a\nst=1\n",
			b"zsh: illegal modifier: \xc3\xa0\n",
		),
	];
	let controls: &[Line] = &[
		("C", b"echo a\n!!:z\necho st=$?\n", b"a\nst=1\n", b"zsh: illegal modifier: z\n"),
		("C.UTF-8", b"echo a\n!!:z\necho st=$?\n", b"a\nst=1\n", b"zsh: illegal modifier: z\n"),
	];
	check_interactive(ModeId::Zsh, rows, controls);
}

/// bash `unrecognized history modifier`: the modifier's byte as it is.
/// Golden: `bash --norc --noediting -i` 5.3.0 reading a pipe (prompts and
/// job-control notices left out).
#[test]
fn bash_bad_history_modifier_keeps_the_byte() {
	let rows: &[Line] = &[
		(
			"C",
			b"echo a\necho !!:\xff\necho st=$?\n",
			b"a\nst=0\n",
			b"bash: \xff: unrecognized history modifier\n",
		),
		(
			"C",
			b"echo a\necho !!:\xc3\necho st=$?\n",
			b"a\nst=0\n",
			b"bash: \xc3: unrecognized history modifier\n",
		),
		(
			"C",
			b"echo a\necho !!:\xe9\necho st=$?\n",
			b"a\nst=0\n",
			b"bash: \xe9: unrecognized history modifier\n",
		),
		(
			"C",
			b"echo a\necho !!:\xa0\necho st=$?\n",
			b"a\nst=0\n",
			b"bash: \xa0: unrecognized history modifier\n",
		),
		(
			"C",
			b"echo a\necho !!:\x85\necho st=$?\n",
			b"a\nst=0\n",
			b"bash: \x85: unrecognized history modifier\n",
		),
		(
			"C",
			b"echo a\necho !!:\x01\necho st=$?\n",
			b"a\nst=0\n",
			b"bash: \x01: unrecognized history modifier\n",
		),
		(
			"C",
			b"echo a\necho !!:\x80\necho st=$?\n",
			b"a\nst=0\n",
			b"bash: \x80: unrecognized history modifier\n",
		),
		(
			"C.UTF-8",
			b"echo a\necho !!:\xff\necho st=$?\n",
			b"a\nst=0\n",
			b"bash: \xff: unrecognized history modifier\n",
		),
		(
			"C.UTF-8",
			b"echo a\necho !!:\xc3\necho st=$?\n",
			b"a\nst=0\n",
			b"bash: \xc3: unrecognized history modifier\n",
		),
		(
			"C.UTF-8",
			b"echo a\necho !!:\xe9\necho st=$?\n",
			b"a\nst=0\n",
			b"bash: \xe9: unrecognized history modifier\n",
		),
		(
			"C.UTF-8",
			b"echo a\necho !!:\xa0\necho st=$?\n",
			b"a\nst=0\n",
			b"bash: \xa0: unrecognized history modifier\n",
		),
		(
			"C.UTF-8",
			b"echo a\necho !!:\x85\necho st=$?\n",
			b"a\nst=0\n",
			b"bash: \x85: unrecognized history modifier\n",
		),
		(
			"C.UTF-8",
			b"echo a\necho !!:\x01\necho st=$?\n",
			b"a\nst=0\n",
			b"bash: \x01: unrecognized history modifier\n",
		),
		(
			"C.UTF-8",
			b"echo a\necho !!:\x80\necho st=$?\n",
			b"a\nst=0\n",
			b"bash: \x80: unrecognized history modifier\n",
		),
	];
	let controls: &[Line] = &[
		(
			"C",
			b"echo a\necho !!:z\necho st=$?\n",
			b"a\nst=0\n",
			b"bash: z: unrecognized history modifier\n",
		),
		(
			"C.UTF-8",
			b"echo a\necho !!:z\necho st=$?\n",
			b"a\nst=0\n",
			b"bash: z: unrecognized history modifier\n",
		),
	];
	check_interactive(ModeId::Bash, rows, controls);
}

/// zsh `quotedzputs` (xtrace, `${(q+)}`, `typeset -p`, `set`, `alias`,
/// `hash -L`, `functions`, `whence`): in a UTF-8 locale with `MULTIBYTE`
/// off a high byte is still part of a character (`mb_niceformat` reads
/// the locale), so `é` stays and `^A` is `\C-A`. `(q)` and `(qqqq)` follow
/// `MULTIBYTE` and are unchanged (controls).
#[test]
fn zsh_nice_forms_read_the_locale_not_multibyte() {
	let rows: &[Row] = &[
		("xtrace/u8nomb", br"LC_ALL=C.UTF-8; unsetopt multibyte; x=$'\xc3\xa9\x01'; set -x; : $x; set +x", b"", b"+zsh:1> : $'\xc3\xa9\\C-A'\n+zsh:1> set +x\n", 0),
		("xtrace-assign/u8nomb", br"LC_ALL=C.UTF-8; unsetopt multibyte; set -x; x=$'\xc3\xa9\x01'; set +x", b"", b"+zsh:1> x=$'\xc3\xa9\\C-A' \n+zsh:1> set +x\n", 0),
		("q+/u8nomb", br"LC_ALL=C.UTF-8; unsetopt multibyte; x=$'\xc3\xa9\x01'; print -r -- ${(q+)x}", b"$'\xc3\xa9\\C-A'\n", b"", 0),
		("q+e/u8nomb", br"LC_ALL=C.UTF-8; unsetopt multibyte; x=$'\xc3\xa9'; print -r -- ${(q+)x}", b"\xc3\xa9\n", b"", 0),
		("q+c1/u8nomb", br"LC_ALL=C.UTF-8; unsetopt multibyte; x=$'a\xc2\x85'; print -r -- ${(q+)x}", b"$'a\\M-\\C-E'\n", b"", 0),
		("q+euro/u8nomb", br"LC_ALL=C.UTF-8; unsetopt multibyte; x=$'\xe2\x82\xac\x01'; print -r -- ${(q+)x}", b"$'\xe2\x82\xac\\C-A'\n", b"", 0),
		("q+quote/u8nomb", br"LC_ALL=C.UTF-8; unsetopt multibyte; x=$'it\'s \xc3\xa9\x01'; print -r -- ${(q+)x}", b"$'it\\'s \xc3\xa9\\C-A'\n", b"", 0),
		("typeset-p/u8nomb", br"LC_ALL=C.UTF-8; unsetopt multibyte; x=$'\xc3\xa9\x01'; typeset -p x", b"typeset x=$'\xc3\xa9\\C-A'\n", b"", 0),
		("typeset-p-arr/u8nomb", br"LC_ALL=C.UTF-8; unsetopt multibyte; a=($'\xc3\xa9' $'\xc3\xa9\x01'); typeset -p a", b"typeset -a a=( \xc3\xa9 $'\xc3\xa9\\C-A' )\n", b"", 0),
		("typeset-p-assoc/u8nomb", br"LC_ALL=C.UTF-8; unsetopt multibyte; typeset -A h; h[$'\xc3\xa9']=$'\xc3\xa9\x01'; typeset -p h", b"typeset -A h=( ['$'\\''\\xc3\\xa9'\\']=$'\xc3\xa9\\C-A' )\n", b"", 0),
		("typeset-m/u8nomb", br"LC_ALL=C.UTF-8; unsetopt multibyte; x=$'\xc3\xa9\x01'; typeset -m x", b"x=$'\xc3\xa9\\C-A'\n", b"", 0),
		("typeset-rcq/u8nomb", br"LC_ALL=C.UTF-8; unsetopt multibyte; setopt rcquotes; x=$'it\'s \xc3\xa9\x01'; typeset -p x", b"typeset x=$'it\\'s \xc3\xa9\\C-A'\n", b"", 0),
		("set/u8nomb", br#"LC_ALL=C.UTF-8; unsetopt multibyte; x=$'\xc3\xa9\x01'; print -rl -- ${(M)${(f)"$(set)"}:#x=*}"#, b"x=$'\xc3\xa9\\C-A'\n", b"", 0),
		("alias/u8nomb", br"LC_ALL=C.UTF-8; unsetopt multibyte; alias a=$'\xc3\xa9\x01'; alias a", b"a=$'\xc3\xa9\\C-A'\n", b"", 0),
		("alias-L/u8nomb", br"LC_ALL=C.UTF-8; unsetopt multibyte; alias a=$'\xc3\xa9\x01'; alias -L a", b"alias a=$'\xc3\xa9\\C-A'\n", b"", 0),
		("alias-name/u8nomb", br"LC_ALL=C.UTF-8; unsetopt multibyte; alias p$'\xc3\xa9'=x; alias -L", b"alias p\xc3\xa9=x\nalias run-help=man\nalias which-command=whence\n", b"", 0),
		("functions/u8nomb", br"LC_ALL=C.UTF-8; unsetopt multibyte; p$'\xc3\xa9'() { :; }; functions", b"p\xc3\xa9 () {\n\t:\n}\n", b"", 0),
		("whence-v/u8nomb", br"LC_ALL=C.UTF-8; unsetopt multibyte; p$'\xc3\xa9\x01'() { :; }; whence -v p$'\xc3\xa9\x01'", b"p\xc3\xa9^A is a shell function from zsh\n", b"", 0),
		("whence-f/u8nomb", br"LC_ALL=C.UTF-8; unsetopt multibyte; p$'\xc3\xa9\x01'() { :; }; whence -f p$'\xc3\xa9\x01'", b"$'p\xc3\xa9\\C-A' () {\n\t:\n}\n", b"", 0),
		("hash-L/u8nomb", br"LC_ALL=C.UTF-8; unsetopt multibyte; hash $'p\xc3\xa9'=/bin/true; hash -L", b"hash p\xc3\xa9=/bin/true\n", b"", 0),
	];
	let controls: &[Row] = &[
		(
			"q+/C",
			br"LC_ALL=C; x=$'\xc3\xa9\x01'; print -r -- ${(q+)x}",
			b"$'\\M-C\\M-)\\C-A'\n",
			b"",
			0,
		),
		(
			"q+/u8mb",
			br"LC_ALL=C.UTF-8; x=$'\xc3\xa9\x01'; print -r -- ${(q+)x}",
			b"$'\xc3\xa9\\C-A'\n",
			b"",
			0,
		),
		(
			"qqqq/u8nomb",
			br"LC_ALL=C.UTF-8; unsetopt multibyte; x=$'\xc3\xa9\x01'; print -r -- ${(qqqq)x}",
			b"$'\\303\\251\\001'\n",
			b"",
			0,
		),
		(
			"q/u8nomb",
			br"LC_ALL=C.UTF-8; unsetopt multibyte; x=$'\xc3\xa9\x01'; print -r -- ${(q)x}",
			b"$'\\303'$'\\251'$'\\001'\n",
			b"",
			0,
		),
		(
			"qqqq/C",
			br"LC_ALL=C; x=$'\xc3\xa9\x01'; print -r -- ${(qqqq)x}",
			b"$'\\303\\251\\001'\n",
			b"",
			0,
		),
	];
	check(ModeId::Zsh, "zsh", rows, controls);
}

/// zsh `${(V)x}` (`nicedupstring`): the locale chooses, not `MULTIBYTE`;
/// with `PRINT_EIGHT_BIT` bytes and characters above 0x7f go through.
#[test]
fn zsh_visible_flag_reads_the_locale() {
	let rows: &[Row] = &[
		("V/u8nomb", br"LC_ALL=C.UTF-8; unsetopt multibyte; x=$'\xc3\xa9\x01'; print -r -- ${(V)x}", b"\xc3\xa9^A\n", b"", 0),
		("V-p8/C", br"LC_ALL=C; setopt printeightbit; x=$'\xff\x01'; print -r -- ${(V)x}", b"\xff^A\n", b"", 0),
		("V-p8/u8mb", br"LC_ALL=C.UTF-8; setopt printeightbit; x=$'\xff\x01'; print -r -- ${(V)x}", b"\xff^A\n", b"", 0),
		("V-p8/u8nomb", br"LC_ALL=C.UTF-8; unsetopt multibyte; setopt printeightbit; x=$'\xff\x01'; print -r -- ${(V)x}", b"\xff^A\n", b"", 0),
		("V-p8e/C", br"LC_ALL=C; setopt printeightbit; x=$'\xc3\xa9\x01'; print -r -- ${(V)x}", b"\xc3\xa9^A\n", b"", 0),
		("V-p8e/u8nomb", br"LC_ALL=C.UTF-8; unsetopt multibyte; setopt printeightbit; x=$'\xc3\xa9\x01'; print -r -- ${(V)x}", b"\xc3\xa9^A\n", b"", 0),
		("V-c1/u8nomb", br"LC_ALL=C.UTF-8; unsetopt multibyte; x=$'a\xc2\x85'; print -r -- ${(V)x}", b"a\\M-^E\n", b"", 0),
		("V-c1-p8/C", br"LC_ALL=C; setopt printeightbit; x=$'a\xc2\x85'; print -r -- ${(V)x}", b"a\xc2\x85\n", b"", 0),
		("V-c1-p8/u8mb", br"LC_ALL=C.UTF-8; setopt printeightbit; x=$'a\xc2\x85'; print -r -- ${(V)x}", b"a\xc2\x85\n", b"", 0),
		("V-c1-p8/u8nomb", br"LC_ALL=C.UTF-8; unsetopt multibyte; setopt printeightbit; x=$'a\xc2\x85'; print -r -- ${(V)x}", b"a\xc2\x85\n", b"", 0),
	];
	let controls: &[Row] = &[
		(
			"V/u8mb",
			br"LC_ALL=C.UTF-8; x=$'\xc3\xa9\x01'; print -r -- ${(V)x}",
			b"\xc3\xa9^A\n",
			b"",
			0,
		),
		("V/C", br"LC_ALL=C; x=$'\xc3\xa9\x01'; print -r -- ${(V)x}", b"\\M-C\\M-)^A\n", b"", 0),
		(
			"V-p8e/u8mb",
			br"LC_ALL=C.UTF-8; setopt printeightbit; x=$'\xc3\xa9\x01'; print -r -- ${(V)x}",
			b"\xc3\xa9^A\n",
			b"",
			0,
		),
		("V-c1/C", br"LC_ALL=C; x=$'a\xc2\x85'; print -r -- ${(V)x}", b"a\\M-B\\M-^E\n", b"", 0),
		("V-c1/u8mb", br"LC_ALL=C.UTF-8; x=$'a\xc2\x85'; print -r -- ${(V)x}", b"a\\M-^E\n", b"", 0),
	];
	check(ModeId::Zsh, "zsh", rows, controls);
}

/// zsh messages (`zerr` `%s` through `nicezputs`): the locale chooses,
/// not `MULTIBYTE`, and `PRINT_EIGHT_BIT` lets bytes through.
#[test]
fn zsh_messages_read_the_locale() {
	let rows: &[Row] = &[
		("cmd-nf/u8nomb", br"LC_ALL=C.UTF-8; unsetopt multibyte; x=$'\xc3\xa9\x01'; $x; print st=$?", b"st=127\n", b"zsh:1: command not found: \xc3\xa9^A\n", 0),
		("cmd-c1/u8mb", br"LC_ALL=C.UTF-8; x=$'p\xc2\x85'; $x; print st=$?", b"st=127\n", b"zsh:1: command not found: p\\M-^E\n", 0),
		("cmd-c1/u8nomb", br"LC_ALL=C.UTF-8; unsetopt multibyte; x=$'p\xc2\x85'; $x; print st=$?", b"st=127\n", b"zsh:1: command not found: p\\M-^E\n", 0),
		("cmd-c1-p8/C", br"LC_ALL=C; setopt printeightbit; x=$'p\xc2\x85'; $x; print st=$?", b"st=127\n", b"zsh:1: command not found: p\xc2\x85\n", 0),
		("cmd-c1-p8/u8mb", br"LC_ALL=C.UTF-8; setopt printeightbit; x=$'p\xc2\x85'; $x; print st=$?", b"st=127\n", b"zsh:1: command not found: p\xc2\x85\n", 0),
		("cmd-c1-p8/u8nomb", br"LC_ALL=C.UTF-8; unsetopt multibyte; setopt printeightbit; x=$'p\xc2\x85'; $x; print st=$?", b"st=127\n", b"zsh:1: command not found: p\xc2\x85\n", 0),
		("cmd-fdd0/u8mb", br"LC_ALL=C.UTF-8; x=p$'\xef\xb7\x90'; $x; print st=$?", b"st=127\n", b"zsh:1: command not found: p\\ufdd0\n", 0),
		("cmd-fdd0/u8nomb", br"LC_ALL=C.UTF-8; unsetopt multibyte; x=p$'\xef\xb7\x90'; $x; print st=$?", b"st=127\n", b"zsh:1: command not found: p\\ufdd0\n", 0),
		("cmd-p8/C", br"LC_ALL=C; setopt printeightbit; x=$'\xc3\xa9\x01'; $x; print st=$?", b"st=127\n", b"zsh:1: command not found: \xc3\xa9^A\n", 0),
		("cmd-p8/u8nomb", br"LC_ALL=C.UTF-8; unsetopt multibyte; setopt printeightbit; x=$'\xc3\xa9\x01'; $x; print st=$?", b"st=127\n", b"zsh:1: command not found: \xc3\xa9^A\n", 0),
		("cd-err/C", br"LC_ALL=C; x=$'\xc3\xa9\x01'; cd $x; print st=$?", b"st=1\n", b"zsh:cd:1: no such file or directory: \\M-C\\M-)^A\n", 0),
		("cd-err/u8mb", br"LC_ALL=C.UTF-8; x=$'\xc3\xa9\x01'; cd $x; print st=$?", b"st=1\n", b"zsh:cd:1: no such file or directory: \xc3\xa9^A\n", 0),
		("cd-err/u8nomb", br"LC_ALL=C.UTF-8; unsetopt multibyte; x=$'\xc3\xa9\x01'; cd $x; print st=$?", b"st=1\n", b"zsh:cd:1: no such file or directory: \xc3\xa9^A\n", 0),
		("cd-err-p8/C", br"LC_ALL=C; setopt printeightbit; x=$'\xc3\xa9\x01'; cd $x; print st=$?", b"st=1\n", b"zsh:cd:1: no such file or directory: \xc3\xa9^A\n", 0),
		("cd-err-p8/u8mb", br"LC_ALL=C.UTF-8; setopt printeightbit; x=$'\xc3\xa9\x01'; cd $x; print st=$?", b"st=1\n", b"zsh:cd:1: no such file or directory: \xc3\xa9^A\n", 0),
		("cd-err-p8/u8nomb", br"LC_ALL=C.UTF-8; unsetopt multibyte; setopt printeightbit; x=$'\xc3\xa9\x01'; cd $x; print st=$?", b"st=1\n", b"zsh:cd:1: no such file or directory: \xc3\xa9^A\n", 0),
		("typeset-bad/C", br"LC_ALL=C; typeset a$'\xc3\xa9\x01'=1; print st=$?", b"", b"zsh:typeset:1: not valid in this context: a\\M-C\\M-)^A\n", 1),
		("typeset-bad/u8mb", br"LC_ALL=C.UTF-8; typeset a$'\xc3\xa9\x01'=1; print st=$?", b"", b"zsh:typeset:1: not valid in this context: a\xc3\xa9^A\n", 1),
		("typeset-bad/u8nomb", br"LC_ALL=C.UTF-8; unsetopt multibyte; typeset a$'\xc3\xa9\x01'=1; print st=$?", b"", b"zsh:typeset:1: not valid in this context: a\xc3\xa9^A\n", 1),
		("hash-d-bad/C", br"LC_ALL=C; hash -d $'\xc3\xa9\x01'=/tmp; print st=$?", b"st=1\n", b"zsh:hash:1: invalid character in directory name: \\M-C\\M-)^A\n", 0),
		("hash-d-bad/u8mb", br"LC_ALL=C.UTF-8; hash -d $'\xc3\xa9\x01'=/tmp; print st=$?", b"st=1\n", b"zsh:hash:1: invalid character in directory name: \xc3\xa9^A\n", 0),
		("hash-d-bad/u8nomb", br"LC_ALL=C.UTF-8; unsetopt multibyte; hash -d $'\xc3\xa9\x01'=/tmp; print st=$?", b"st=1\n", b"zsh:hash:1: invalid character in directory name: \xc3\xa9^A\n", 0),
	];
	let controls: &[Row] = &[
		(
			"cmd-nf/C",
			br"LC_ALL=C; x=$'\xc3\xa9\x01'; $x; print st=$?",
			b"st=127\n",
			b"zsh:1: command not found: \\M-C\\M-)^A\n",
			0,
		),
		(
			"cmd-nf/u8mb",
			br"LC_ALL=C.UTF-8; x=$'\xc3\xa9\x01'; $x; print st=$?",
			b"st=127\n",
			b"zsh:1: command not found: \xc3\xa9^A\n",
			0,
		),
		(
			"cmd-c1/C",
			br"LC_ALL=C; x=$'p\xc2\x85'; $x; print st=$?",
			b"st=127\n",
			b"zsh:1: command not found: p\\M-B\\M-^E\n",
			0,
		),
		(
			"cmd-fdd0/C",
			br"LC_ALL=C; x=p$'\xef\xb7\x90'; $x; print st=$?",
			b"st=127\n",
			b"zsh:1: command not found: p\\M-o\\M-\x37\\M-^P\n",
			0,
		),
		(
			"cmd-p8/u8mb",
			br"LC_ALL=C.UTF-8; setopt printeightbit; x=$'\xc3\xa9\x01'; $x; print st=$?",
			b"st=127\n",
			b"zsh:1: command not found: \xc3\xa9^A\n",
			0,
		),
	];
	check(ModeId::Zsh, "zsh", rows, controls);
}

/// zsh messages name a path, a signal or an option by its bytes through
/// `nicezputs`, also when they are not UTF-8 (`\M-^?` for 0xff).
#[test]
fn zsh_messages_keep_the_bytes_of_names() {
	// Running a path (`/\xff`) needs the real host; this kit has no exec.
	let rows: &[Row] = &[
		(
			"cd-ff/C",
			br"LC_ALL=C; cd $'\xff'",
			b"",
			b"zsh:cd:1: no such file or directory: \\M-^?\n",
			1,
		),
		(
			"cd-ff/u8mb",
			br"LC_ALL=C.UTF-8; cd $'\xff'",
			b"",
			b"zsh:cd:1: no such file or directory: \\M-^?\n",
			1,
		),
		(
			"cd-ff/u8nomb",
			br"LC_ALL=C.UTF-8; unsetopt multibyte; cd $'\xff'",
			b"",
			b"zsh:cd:1: no such file or directory: \\M-^?\n",
			1,
		),
		(
			"cd-ff-p8/C",
			br"LC_ALL=C; setopt printeightbit; cd $'\xff'",
			b"",
			b"zsh:cd:1: no such file or directory: \xff\n",
			1,
		),
		(
			"cd-ff-p8/u8mb",
			br"LC_ALL=C.UTF-8; setopt printeightbit; cd $'\xff'",
			b"",
			b"zsh:cd:1: no such file or directory: \xff\n",
			1,
		),
		(
			"cd-ff-p8/u8nomb",
			br"LC_ALL=C.UTF-8; unsetopt multibyte; setopt printeightbit; cd $'\xff'",
			b"",
			b"zsh:cd:1: no such file or directory: \xff\n",
			1,
		),
		(
			"zd-redir/C",
			br"LC_ALL=C; : < $'/\xff'",
			b"",
			b"zsh:1: no such file or directory: /\\M-^?\n",
			1,
		),
		(
			"zd-redir/u8mb",
			br"LC_ALL=C.UTF-8; : < $'/\xff'",
			b"",
			b"zsh:1: no such file or directory: /\\M-^?\n",
			1,
		),
		(
			"zd-redir/u8nomb",
			br"LC_ALL=C.UTF-8; unsetopt multibyte; : < $'/\xff'",
			b"",
			b"zsh:1: no such file or directory: /\\M-^?\n",
			1,
		),
		(
			"zd-kill/C",
			br"LC_ALL=C; kill -s $'\xff' 1",
			b"",
			b"zsh:kill:1: unknown signal: SIG\\M-^?\nzsh:kill:1: type kill -l for a list of signals\n",
			1,
		),
		(
			"zd-kill/u8mb",
			br"LC_ALL=C.UTF-8; kill -s $'\xff' 1",
			b"",
			b"zsh:kill:1: unknown signal: SIG\\M-^?\nzsh:kill:1: type kill -l for a list of signals\n",
			1,
		),
		(
			"zd-kill/u8nomb",
			br"LC_ALL=C.UTF-8; unsetopt multibyte; kill -s $'\xff' 1",
			b"",
			b"zsh:kill:1: unknown signal: SIG\\M-^?\nzsh:kill:1: type kill -l for a list of signals\n",
			1,
		),
		("zd-cond/C", br"LC_ALL=C; [[ -o $'\xff' ]]", b"", b"zsh:1: no such option: \\M-^?\n", 3),
		(
			"zd-cond/u8mb",
			br"LC_ALL=C.UTF-8; [[ -o $'\xff' ]]",
			b"",
			b"zsh:1: no such option: \\M-^?\n",
			3,
		),
		(
			"zd-cond/u8nomb",
			br"LC_ALL=C.UTF-8; unsetopt multibyte; [[ -o $'\xff' ]]",
			b"",
			b"zsh:1: no such option: \\M-^?\n",
			3,
		),
		("zd-seto/C", br"LC_ALL=C; set -o $'\xff'", b"", b"zsh:set:1: no such option: \\M-^?\n", 1),
		(
			"zd-seto/u8mb",
			br"LC_ALL=C.UTF-8; set -o $'\xff'",
			b"",
			b"zsh:set:1: no such option: \\M-^?\n",
			1,
		),
		(
			"zd-seto/u8nomb",
			br"LC_ALL=C.UTF-8; unsetopt multibyte; set -o $'\xff'",
			b"",
			b"zsh:set:1: no such option: \\M-^?\n",
			1,
		),
		(
			"zd-typeset/C",
			br"LC_ALL=C; typeset $'a\xff'=1",
			b"",
			b"zsh:typeset:1: not valid in this context: a\\M-^?\n",
			1,
		),
		(
			"zd-typeset/u8mb",
			br"LC_ALL=C.UTF-8; typeset $'a\xff'=1",
			b"",
			b"zsh:typeset:1: not valid in this context: a\\M-^?\n",
			1,
		),
		(
			"zd-typeset/u8nomb",
			br"LC_ALL=C.UTF-8; unsetopt multibyte; typeset $'a\xff'=1",
			b"",
			b"zsh:typeset:1: not valid in this context: a\\M-^?\n",
			1,
		),
		(
			"zd-autoload/C",
			br"LC_ALL=C; autoload +X $'\xff'",
			b"",
			b"zsh:1: \\M-^?: function definition file not found\n",
			1,
		),
		(
			"zd-autoload/u8mb",
			br"LC_ALL=C.UTF-8; autoload +X $'\xff'",
			b"",
			b"zsh:1: \\M-^?: function definition file not found\n",
			1,
		),
		(
			"zd-autoload/u8nomb",
			br"LC_ALL=C.UTF-8; unsetopt multibyte; autoload +X $'\xff'",
			b"",
			b"zsh:1: \\M-^?: function definition file not found\n",
			1,
		),
	];
	let controls: &[Row] = &[
		(
			"zd-source/C",
			br"LC_ALL=C; . $'/\xff'",
			b"",
			b"zsh:.:1: no such file or directory: /\\M-^?\n",
			127,
		),
		(
			"zd-source/u8mb",
			br"LC_ALL=C.UTF-8; . $'/\xff'",
			b"",
			b"zsh:.:1: no such file or directory: /\\M-^?\n",
			127,
		),
		(
			"zd-source/u8nomb",
			br"LC_ALL=C.UTF-8; unsetopt multibyte; . $'/\xff'",
			b"",
			b"zsh:.:1: no such file or directory: /\\M-^?\n",
			127,
		),
		("zd-emulate/C", br"LC_ALL=C; emulate $'\xff'", b"", b"", 0),
		("zd-emulate/u8mb", br"LC_ALL=C.UTF-8; emulate $'\xff'", b"", b"", 0),
		("zd-emulate/u8nomb", br"LC_ALL=C.UTF-8; unsetopt multibyte; emulate $'\xff'", b"", b"", 0),
		("zd-whence/C", br"LC_ALL=C; whence -v $'\xff'", b"\xff not found\n", b"", 1),
		("zd-whence/u8mb", br"LC_ALL=C.UTF-8; whence -v $'\xff'", b"\xff not found\n", b"", 1),
		(
			"zd-whence/u8nomb",
			br"LC_ALL=C.UTF-8; unsetopt multibyte; whence -v $'\xff'",
			b"\xff not found\n",
			b"",
			1,
		),
		("zd-fn/C", br"LC_ALL=C; functions $'\xff'", b"", b"", 1),
		("zd-fn/u8mb", br"LC_ALL=C.UTF-8; functions $'\xff'", b"", b"", 1),
		("zd-fn/u8nomb", br"LC_ALL=C.UTF-8; unsetopt multibyte; functions $'\xff'", b"", b"", 1),
	];
	check(ModeId::Zsh, "zsh", rows, controls);
}

/// bash messages print a name, a path or a signal as its bytes, also when
/// they are not UTF-8.
#[test]
fn bash_messages_keep_the_bytes_of_names() {
	// Running a path (`/\xff`) needs the real host; this kit has no exec.
	let rows: &[Row] = &[
		(
			"bd-source/C",
			br"LC_ALL=C; . $'/\xff'",
			b"",
			b"bash: line 1: /\xff: No such file or directory\n",
			1,
		),
		(
			"bd-source/u8",
			br"LC_ALL=C.UTF-8; . $'/\xff'",
			b"",
			b"bash: line 1: /\xff: No such file or directory\n",
			1,
		),
		(
			"bd-redir/C",
			br"LC_ALL=C; : < $'/\xff'",
			b"",
			b"bash: line 1: /\xff: No such file or directory\n",
			1,
		),
		(
			"bd-redir/u8",
			br"LC_ALL=C.UTF-8; : < $'/\xff'",
			b"",
			b"bash: line 1: /\xff: No such file or directory\n",
			1,
		),
		("bd-type/C", br"LC_ALL=C; type $'\xff'", b"", b"bash: line 1: type: \xff: not found\n", 1),
		(
			"bd-type/u8",
			br"LC_ALL=C.UTF-8; type $'\xff'",
			b"",
			b"bash: line 1: type: \xff: not found\n",
			1,
		),
		(
			"bd-alias/C",
			br"LC_ALL=C; alias $'\xff'",
			b"",
			b"bash: line 1: alias: \xff: not found\n",
			1,
		),
		(
			"bd-alias/u8",
			br"LC_ALL=C.UTF-8; alias $'\xff'",
			b"",
			b"bash: line 1: alias: \xff: not found\n",
			1,
		),
		(
			"bd-readonly/C",
			br"LC_ALL=C; readonly $'a\xff'=1",
			b"",
			b"bash: line 1: readonly: `a\xff=1': not a valid identifier\n",
			1,
		),
		(
			"bd-readonly/u8",
			br"LC_ALL=C.UTF-8; readonly $'a\xff'=1",
			b"",
			b"bash: line 1: readonly: `a\xff=1': not a valid identifier\n",
			1,
		),
		("bd-hash/C", br"LC_ALL=C; hash $'\xff'", b"", b"bash: line 1: hash: \xff: not found\n", 1),
		(
			"bd-hash/u8",
			br"LC_ALL=C.UTF-8; hash $'\xff'",
			b"",
			b"bash: line 1: hash: \xff: not found\n",
			1,
		),
		(
			"bd-kill/C",
			br"LC_ALL=C; kill -s $'\xff' 1",
			b"",
			b"bash: line 1: kill: \xff: invalid signal specification\n",
			1,
		),
		(
			"bd-kill/u8",
			br"LC_ALL=C.UTF-8; kill -s $'\xff' 1",
			b"",
			b"bash: line 1: kill: \xff: invalid signal specification\n",
			1,
		),
		(
			"bd-shopt/C",
			br"LC_ALL=C; shopt $'\xff'",
			b"",
			b"bash: line 1: shopt: \xff: invalid shell option name\n",
			1,
		),
		(
			"bd-shopt/u8",
			br"LC_ALL=C.UTF-8; shopt $'\xff'",
			b"",
			b"bash: line 1: shopt: \xff: invalid shell option name\n",
			1,
		),
		(
			"bd-unalias/C",
			br"LC_ALL=C; unalias $'\xff'",
			b"",
			b"bash: line 1: unalias: \xff: not found\n",
			1,
		),
		(
			"bd-unalias/u8",
			br"LC_ALL=C.UTF-8; unalias $'\xff'",
			b"",
			b"bash: line 1: unalias: \xff: not found\n",
			1,
		),
		(
			"bd-trap/C",
			br"LC_ALL=C; trap : $'\xff'",
			b"",
			b"bash: line 1: trap: \xff: invalid signal specification\n",
			1,
		),
		(
			"bd-trap/u8",
			br"LC_ALL=C.UTF-8; trap : $'\xff'",
			b"",
			b"bash: line 1: trap: \xff: invalid signal specification\n",
			1,
		),
	];
	let controls: &[Row] = &[
		(
			"bd-cd/C",
			br"LC_ALL=C; cd $'\xff'",
			b"",
			b"bash: line 1: cd: $'\\377': No such file or directory\n",
			1,
		),
		(
			"bd-cd/u8",
			br"LC_ALL=C.UTF-8; cd $'\xff'",
			b"",
			b"bash: line 1: cd: $'\\377': No such file or directory\n",
			1,
		),
		("bd-unset/C", br"LC_ALL=C; unset $'a\xff'", b"", b"", 0),
		("bd-unset/u8", br"LC_ALL=C.UTF-8; unset $'a\xff'", b"", b"", 0),
	];
	check(ModeId::Bash, "bash", rows, controls);
}

/// zsh `trap` lists each trap's text through `quotedzputs`: `$'…'` when
/// a byte is not printable in the locale, `''` for a quote with
/// `RC_QUOTES`, bare text when nothing in it is special.
#[test]
fn zsh_trap_lists_through_quotedzputs() {
	let rows: &[Row] = &[
		("trap/C", br"LC_ALL=C; trap $': \xc3\xa9\x01' USR1; trap", b"trap -- $': \\M-C\\M-)\\C-A' USR1\n", b"", 0),
		("trap/u8mb", br"LC_ALL=C.UTF-8; trap $': \xc3\xa9\x01' USR1; trap", b"trap -- $': \xc3\xa9\\C-A' USR1\n", b"", 0),
		("trap-e/C", br"LC_ALL=C; trap $': \xc3\xa9' USR1; trap", b"trap -- $': \\M-C\\M-)' USR1\n", b"", 0),
		("trap-quote/C", br#"LC_ALL=C; trap $': "it\'s" \xc3\xa9' USR1; trap"#, b"trap -- $': \"it\\'s\" \\M-C\\M-)' USR1\n", b"", 0),
		("trap-quote-ctl/C", br#"LC_ALL=C; trap $': "it\'s" \x01' USR1; trap"#, b"trap -- $': \"it\\'s\" \\C-A' USR1\n", b"", 0),
		("trap-quote-ctl/u8mb", br#"LC_ALL=C.UTF-8; trap $': "it\'s" \x01' USR1; trap"#, b"trap -- $': \"it\\'s\" \\C-A' USR1\n", b"", 0),
		("trap-rcq/C", br#"LC_ALL=C; setopt rcquotes; trap $': "it\'s" \x01' USR1; trap ': "it'\''s"' USR2; trap"#, b"trap -- $': \"it\\'s\" \\C-A' USR1\ntrap -- ': \"it''s\"' USR2\n", b"", 0),
		("trap-rcq/u8mb", br#"LC_ALL=C.UTF-8; setopt rcquotes; trap $': "it\'s" \x01' USR1; trap ': "it'\''s"' USR2; trap"#, b"trap -- $': \"it\\'s\" \\C-A' USR1\ntrap -- ': \"it''s\"' USR2\n", b"", 0),
		("trap-lone/C", br"LC_ALL=C; trap $'\xa9' USR1; trap", b"trap -- $'\\M-)' USR1\n", b"", 0),
		("trap-lone/u8mb", br"LC_ALL=C.UTF-8; trap $'\xa9' USR1; trap", b"trap -- $'\\M-)' USR1\n", b"", 0),
	];
	let controls: &[Row] = &[
		(
			"trap-plain/C",
			br"LC_ALL=C; trap ': x' USR1; trap 'print ok' USR2; trap '' INT; trap",
			b"trap -- '' INT\ntrap -- ': x' USR1\ntrap -- 'print ok' USR2\n",
			b"",
			0,
		),
		(
			"trap-plain/u8mb",
			br"LC_ALL=C.UTF-8; trap ': x' USR1; trap 'print ok' USR2; trap '' INT; trap",
			b"trap -- '' INT\ntrap -- ': x' USR1\ntrap -- 'print ok' USR2\n",
			b"",
			0,
		),
		(
			"trap-quote/u8mb",
			br#"LC_ALL=C.UTF-8; trap $': "it\'s" \xc3\xa9' USR1; trap"#,
			b"trap -- ': \"it'\\''s\" \xc3\xa9' USR1\n",
			b"",
			0,
		),
		(
			"trap-e/u8mb",
			br"LC_ALL=C.UTF-8; trap $': \xc3\xa9' USR1; trap",
			b"trap -- ': \xc3\xa9' USR1\n",
			b"",
			0,
		),
	];
	check(ModeId::Zsh, "zsh", rows, controls);
}

/// bash `trap -p` and `trap` (`showtrap`): the text through
/// `sh_single_quote`, unprintable bytes as they are, a lone `'` as `\'`.
#[test]
fn bash_trap_lists_through_sh_single_quote() {
	let rows: &[Row] = &[
		(
			"trap-p/C",
			br"LC_ALL=C; trap $': \xc3\xa9\x01' USR1; trap -p USR1",
			b"trap -- ': \xc3\xa9\x01' SIGUSR1\n",
			b"",
			0,
		),
		(
			"trap-p/u8",
			br"LC_ALL=C.UTF-8; trap $': \xc3\xa9\x01' USR1; trap -p USR1",
			b"trap -- ': \xc3\xa9\x01' SIGUSR1\n",
			b"",
			0,
		),
		(
			"trap/C",
			br"LC_ALL=C; trap $': \xc3\xa9\x01' USR1; trap",
			b"trap -- ': \xc3\xa9\x01' SIGUSR1\n",
			b"",
			0,
		),
		(
			"trap/u8",
			br"LC_ALL=C.UTF-8; trap $': \xc3\xa9\x01' USR1; trap",
			b"trap -- ': \xc3\xa9\x01' SIGUSR1\n",
			b"",
			0,
		),
		(
			"trap-quote1/C",
			br#"LC_ALL=C; trap "'" USR1; trap -p USR1"#,
			b"trap -- \\' SIGUSR1\n",
			b"",
			0,
		),
		(
			"trap-quote1/u8",
			br#"LC_ALL=C.UTF-8; trap "'" USR1; trap -p USR1"#,
			b"trap -- \\' SIGUSR1\n",
			b"",
			0,
		),
	];
	let controls: &[Row] = &[
		(
			"trap-quote/C",
			br"LC_ALL=C; trap $': it\'s \xc3\xa9' USR1; trap -p USR1",
			b"trap -- ': it'\\''s \xc3\xa9' SIGUSR1\n",
			b"",
			0,
		),
		(
			"trap-quote/u8",
			br"LC_ALL=C.UTF-8; trap $': it\'s \xc3\xa9' USR1; trap -p USR1",
			b"trap -- ': it'\\''s \xc3\xa9' SIGUSR1\n",
			b"",
			0,
		),
	];
	check(ModeId::Bash, "bash", rows, controls);
}

/// bash `alias` (`print_alias`): the value through `sh_single_quote`.
#[test]
fn bash_alias_lists_through_sh_single_quote() {
	let rows: &[Row] = &[
		(
			"alias/C",
			br"LC_ALL=C; alias a=$'\xc3\xa9\x01'; alias a",
			b"alias a='\xc3\xa9\x01'\n",
			b"",
			0,
		),
		(
			"alias/u8",
			br"LC_ALL=C.UTF-8; alias a=$'\xc3\xa9\x01'; alias a",
			b"alias a='\xc3\xa9\x01'\n",
			b"",
			0,
		),
		("alias-quote/C", br#"LC_ALL=C; alias a="'"; alias a"#, b"alias a=\\'\n", b"", 0),
		("alias-quote/u8", br#"LC_ALL=C.UTF-8; alias a="'"; alias a"#, b"alias a=\\'\n", b"", 0),
	];
	let controls: &[Row] = &[
		("alias-space/C", br"LC_ALL=C; alias a='x y'; alias a", b"alias a='x y'\n", b"", 0),
		("alias-space/u8", br"LC_ALL=C.UTF-8; alias a='x y'; alias a", b"alias a='x y'\n", b"", 0),
	];
	check(ModeId::Bash, "bash", rows, controls);
}

/// bash `declare -p`, `local`, `export -p`, `${x@Q}`, `${x@A}` and
/// `${a[@]@K}` (`ansic_shouldquote`): in the C locale every byte above
/// 0x7f is unprintable, so octal.
#[test]
fn bash_declare_and_reusable_quotes_read_the_locale() {
	let rows: &[Row] = &[
		("declare-p/C", br"LC_ALL=C; x=$'\xc3\xa9\x01'; declare -p x", b"declare -- x=$'\\303\\251\\001'\n", b"", 0),
		("declare-p-arr/C", br"LC_ALL=C; a=($'\xc3\xa9\x01' $'\xc3\xa9'); declare -p a", b"declare -a a=([0]=$'\\303\\251\\001' [1]=$'\\303\\251')\n", b"", 0),
		("at-Q/C", br#"LC_ALL=C; x=$'\xc3\xa9\x01'; echo "${x@Q}""#, b"$'\\303\\251\\001'\n", b"", 0),
		("at-A/C", br#"LC_ALL=C; x=$'\xc3\xa9'; echo "${x@A}""#, b"x=$'\\303\\251'\n", b"", 0),
		("at-K/C", br#"LC_ALL=C; a=($'\xc3\xa9'); echo "${a[@]@K}""#, b"0 $'\\303\\251'\n", b"", 0),
		("declare-A/C", br"LC_ALL=C; declare -A h; h[$'\xc3\xa9']=v; declare -p h", b"declare -A h=([$'\\303\\251']=\"v\" )\n", b"", 0),
		("local/C", br"LC_ALL=C; f() { local x=$'\xc3\xa9'; local; }; f", b"declare -- x=$'\\303\\251'\n", b"", 0),
		("export-p/C", br#"LC_ALL=C; export x=$'\xc3\xa9'; export -p | while IFS= read -r l; do case $l in *' x='*) printf '%s\n' "$l";; esac; done"#, b"declare -x x=$'\\303\\251'\n", b"", 0),
	];
	let controls: &[Row] = &[
		("declare-p/u8", br"LC_ALL=C.UTF-8; x=$'\xc3\xa9\x01'; declare -p x", b"declare -- x=$'\xc3\xa9\\001'\n", b"", 0),
		("declare-p-arr/u8", br"LC_ALL=C.UTF-8; a=($'\xc3\xa9\x01' $'\xc3\xa9'); declare -p a", b"declare -a a=([0]=$'\xc3\xa9\\001' [1]=\"\xc3\xa9\")\n", b"", 0),
		("at-Q/u8", br#"LC_ALL=C.UTF-8; x=$'\xc3\xa9\x01'; echo "${x@Q}""#, b"$'\xc3\xa9\\001'\n", b"", 0),
		("at-A/u8", br#"LC_ALL=C.UTF-8; x=$'\xc3\xa9'; echo "${x@A}""#, b"x='\xc3\xa9'\n", b"", 0),
		("at-K/u8", br#"LC_ALL=C.UTF-8; a=($'\xc3\xa9'); echo "${a[@]@K}""#, b"0 \"\xc3\xa9\"\n", b"", 0),
		("declare-A/u8", br"LC_ALL=C.UTF-8; declare -A h; h[$'\xc3\xa9']=v; declare -p h", b"declare -A h=([\xc3\xa9]=\"v\" )\n", b"", 0),
		("local/u8", br"LC_ALL=C.UTF-8; f() { local x=$'\xc3\xa9'; local; }; f", b"declare -- x=\"\xc3\xa9\"\n", b"", 0),
		("export-p/u8", br#"LC_ALL=C.UTF-8; export x=$'\xc3\xa9'; export -p | while IFS= read -r l; do case $l in *' x='*) printf '%s\n' "$l";; esac; done"#, b"declare -x x=\"\xc3\xa9\"\n", b"", 0),
	];
	check(ModeId::Bash, "bash", rows, controls);
}

/// bash `${x@Q}` (`sh_quote_reusable`) of a lone `'` is `\'`.
#[test]
fn bash_reusable_quote_of_a_lone_quote() {
	let rows: &[Row] = &[
		("at-Q-quote/C", br#"LC_ALL=C; x="'"; echo "${x@Q}""#, b"\\'\n", b"", 0),
		("at-Q-quote/u8", br#"LC_ALL=C.UTF-8; x="'"; echo "${x@Q}""#, b"\\'\n", b"", 0),
	];
	let controls: &[Row] = &[(
		"at-Q/u8",
		br#"LC_ALL=C.UTF-8; x=$'\xc3\xa9\x01'; echo "${x@Q}""#,
		b"$'\xc3\xa9\\001'\n",
		b"",
		0,
	)];
	check(ModeId::Bash, "bash", rows, controls);
}

/// bash `set` (`print_var_value`): `$'…'` when a byte is unprintable in
/// the locale, not in POSIX mode, where metacharacters alone quote.
#[test]
fn bash_set_quotes_by_the_locale() {
	let rows: &[Row] = &[
		("set/C", br#"LC_ALL=C; x=$'\xc3\xa9\x01'; set | while IFS= read -r l; do case $l in x=*) printf "%s\n" "$l";; esac; done"#, b"x=$'\\303\\251\\001'\n", b"", 0),
		("set-e/C", br#"LC_ALL=C; x=$'\xc3\xa9'; set | while IFS= read -r l; do case $l in x=*) printf '%s\n' "$l";; esac; done"#, b"x=$'\\303\\251'\n", b"", 0),
		("set-ff/C", br#"LC_ALL=C; x=$'a\xff'; set | while IFS= read -r l; do case $l in x=*) printf '%s\n' "$l";; esac; done"#, b"x=$'a\\377'\n", b"", 0),
		("set-ff/u8", br#"LC_ALL=C.UTF-8; x=$'a\xff'; set | while IFS= read -r l; do case $l in x=*) printf '%s\n' "$l";; esac; done"#, b"x=$'a\\377'\n", b"", 0),
		("set-posix/C", br#"LC_ALL=C; set -o posix; x=$'\xc3\xa9\x01'; set | while IFS= read -r l; do case $l in x=*) printf "%s\n" "$l";; esac; done"#, b"x=\xc3\xa9\x01\n", b"", 0),
		("set-posix/u8", br#"LC_ALL=C.UTF-8; set -o posix; x=$'\xc3\xa9\x01'; set | while IFS= read -r l; do case $l in x=*) printf "%s\n" "$l";; esac; done"#, b"x=\xc3\xa9\x01\n", b"", 0),
	];
	let controls: &[Row] = &[
		("set/u8", br#"LC_ALL=C.UTF-8; x=$'\xc3\xa9\x01'; set | while IFS= read -r l; do case $l in x=*) printf "%s\n" "$l";; esac; done"#, b"x=$'\xc3\xa9\\001'\n", b"", 0),
		("set-e/u8", br#"LC_ALL=C.UTF-8; x=$'\xc3\xa9'; set | while IFS= read -r l; do case $l in x=*) printf '%s\n' "$l";; esac; done"#, b"x=\xc3\xa9\n", b"", 0),
	];
	check(ModeId::Bash, "bash", rows, controls);
}

/// bash `set` and bare `declare` list no functions in POSIX mode
/// (set.def, declare.def).
#[test]
fn bash_posix_set_and_declare_list_no_functions() {
	let rows: &[Row] = &[
		("set-posix-func/C", br#"LC_ALL=C; set -o posix; f() { :; }; set | while IFS= read -r l; do case $l in 'f ()'*|'    :'*) printf '%s\n' "$l";; esac; done"#, b"", b"", 0),
		("set-posix-func/u8", br#"LC_ALL=C.UTF-8; set -o posix; f() { :; }; set | while IFS= read -r l; do case $l in 'f ()'*|'    :'*) printf '%s\n' "$l";; esac; done"#, b"", b"", 0),
		("declare-posix-func/C", br#"LC_ALL=C; set -o posix; f() { :; }; x=1; declare | while IFS= read -r l; do case $l in 'f ()'*) printf '%s\n' "$l";; esac; done"#, b"", b"", 0),
		("declare-posix-func/u8", br#"LC_ALL=C.UTF-8; set -o posix; f() { :; }; x=1; declare | while IFS= read -r l; do case $l in 'f ()'*) printf '%s\n' "$l";; esac; done"#, b"", b"", 0),
	];
	let controls: &[Row] = &[
		("set-func/C", br#"LC_ALL=C; f() { :; }; set | while IFS= read -r l; do case $l in 'f ()'*|'    :'*) printf '%s\n' "$l";; esac; done"#, b"f () \n    :\n", b"", 0),
		("set-func/u8", br#"LC_ALL=C.UTF-8; f() { :; }; set | while IFS= read -r l; do case $l in 'f ()'*|'    :'*) printf '%s\n' "$l";; esac; done"#, b"f () \n    :\n", b"", 0),
		("declare-func/C", br#"LC_ALL=C; f() { :; }; x=1; declare | while IFS= read -r l; do case $l in 'f ()'*) printf '%s\n' "$l";; esac; done"#, b"f () \n", b"", 0),
		("declare-func/u8", br#"LC_ALL=C.UTF-8; f() { :; }; x=1; declare | while IFS= read -r l; do case $l in 'f ()'*) printf '%s\n' "$l";; esac; done"#, b"f () \n", b"", 0),
	];
	check(ModeId::Bash, "bash", rows, controls);
}

/// zsh prompt truncation (`%N>…>`, `%N<…<`) counts columns by the locale:
/// outside a UTF-8 locale every byte above 0x7f is one column, in one a
/// character is, whatever `MULTIBYTE` says.
#[test]
fn zsh_prompt_truncation_counts_by_the_locale() {
	let rows: &[Row] = &[
		("ptrunc-r/u8nomb", br"LC_ALL=C.UTF-8; unsetopt multibyte; psvar=($'\xc3\xa9abc'); print -Pr -- '%3>->%1v%<<'", b"\xc3\xa9a-\n", b"", 0),
		("ptrunc-l/u8nomb", br"LC_ALL=C.UTF-8; unsetopt multibyte; psvar=($'abc\xc3\xa9'); print -Pr -- '%3<-<%1v%<<'", b"-c\xc3\xa9\n", b"", 0),
		("ptrunc-r4/u8nomb", br"LC_ALL=C.UTF-8; unsetopt multibyte; psvar=($'\xc3\xa9\xc3\xa9abc'); print -Pr -- '%4>->%1v%<<'", b"\xc3\xa9\xc3\xa9a-\n", b"", 0),
		("cp-r/C", b"LC_ALL=C; print -Pr -- '%4>>\xc3\xa9abc%<<'", b"\xc3\xa9ab\n", b"", 0),
		("cp-l/C", b"LC_ALL=C; print -Pr -- '%4<<\xc3\xa9abc%<<'", b"\xa9abc\n", b"", 0),
		("cp-r-t/u8nomb", b"LC_ALL=C.UTF-8; unsetopt multibyte; print -Pr -- '%4>->\xc3\xa9abcd%<<'", b"\xc3\xa9ab-\n", b"", 0),
	];
	let controls: &[Row] = &[
		(
			"ptrunc-r/C",
			br"LC_ALL=C; psvar=($'\xc3\xa9abc'); print -Pr -- '%3>->%1v%<<'",
			b"\\M-\n",
			b"",
			0,
		),
		(
			"ptrunc-r/u8mb",
			br"LC_ALL=C.UTF-8; psvar=($'\xc3\xa9abc'); print -Pr -- '%3>->%1v%<<'",
			b"\xc3\xa9a-\n",
			b"",
			0,
		),
		(
			"ptrunc-l/C",
			br"LC_ALL=C; psvar=($'abc\xc3\xa9'); print -Pr -- '%3<-<%1v%<<'",
			b"--)\n",
			b"",
			0,
		),
		(
			"ptrunc-l/u8mb",
			br"LC_ALL=C.UTF-8; psvar=($'abc\xc3\xa9'); print -Pr -- '%3<-<%1v%<<'",
			b"-c\xc3\xa9\n",
			b"",
			0,
		),
		(
			"ptrunc-r4/C",
			br"LC_ALL=C; psvar=($'\xc3\xa9\xc3\xa9abc'); print -Pr -- '%4>->%1v%<<'",
			b"\\M--\n",
			b"",
			0,
		),
		(
			"ptrunc-r4/u8mb",
			br"LC_ALL=C.UTF-8; psvar=($'\xc3\xa9\xc3\xa9abc'); print -Pr -- '%4>->%1v%<<'",
			b"\xc3\xa9\xc3\xa9a-\n",
			b"",
			0,
		),
		("cp-r/u8mb", b"LC_ALL=C.UTF-8; print -Pr -- '%4>>\xc3\xa9abc%<<'", b"\xc3\xa9abc\n", b"", 0),
		(
			"cp-r/u8nomb",
			b"LC_ALL=C.UTF-8; unsetopt multibyte; print -Pr -- '%4>>\xc3\xa9abc%<<'",
			b"\xc3\xa9abc\n",
			b"",
			0,
		),
		("cp-l/u8mb", b"LC_ALL=C.UTF-8; print -Pr -- '%4<<\xc3\xa9abc%<<'", b"\xc3\xa9abc\n", b"", 0),
		(
			"cp-l/u8nomb",
			b"LC_ALL=C.UTF-8; unsetopt multibyte; print -Pr -- '%4<<\xc3\xa9abc%<<'",
			b"\xc3\xa9abc\n",
			b"",
			0,
		),
		("cp-r-t/C", b"LC_ALL=C; print -Pr -- '%4>->\xc3\xa9abcd%<<'", b"\xc3\xa9a-\n", b"", 0),
		(
			"cp-r-t/u8mb",
			b"LC_ALL=C.UTF-8; print -Pr -- '%4>->\xc3\xa9abcd%<<'",
			b"\xc3\xa9ab-\n",
			b"",
			0,
		),
	];
	check(ModeId::Zsh, "zsh", rows, controls);
}

/// zsh quoting and `${(V)}` show a character as an escape when glibc's
/// `iswprint` rejects it: noncharacters, unassigned code points, the line
/// and paragraph separators; private-use characters print.
#[test]
fn zsh_printability_follows_glibc() {
	let rows: &[Row] = &[
		(
			"pq-fdd0/u8mb",
			br"LC_ALL=C.UTF-8; x=$'\xef\xb7\x90'; print -r -- ${(q+)x}",
			b"$'\\ufdd0'\n",
			b"",
			0,
		),
		(
			"pq-fdd0/u8nomb",
			br"LC_ALL=C.UTF-8; unsetopt multibyte; x=$'\xef\xb7\x90'; print -r -- ${(q+)x}",
			b"$'\\ufdd0'\n",
			b"",
			0,
		),
		(
			"pq-2028/u8mb",
			br"LC_ALL=C.UTF-8; x=$'\xe2\x80\xa8'; print -r -- ${(q+)x}",
			b"$'\\u2028'\n",
			b"",
			0,
		),
		(
			"pq-2028/u8nomb",
			br"LC_ALL=C.UTF-8; unsetopt multibyte; x=$'\xe2\x80\xa8'; print -r -- ${(q+)x}",
			b"$'\\u2028'\n",
			b"",
			0,
		),
		(
			"pq-e000/u8nomb",
			br"LC_ALL=C.UTF-8; unsetopt multibyte; x=$'\xee\x80\x80'; print -r -- ${(q+)x}",
			b"\xee\x80\x80\n",
			b"",
			0,
		),
		(
			"pq-0378/u8mb",
			br"LC_ALL=C.UTF-8; x=$'\xcd\xb8'; print -r -- ${(q+)x}",
			b"$'\\u0378'\n",
			b"",
			0,
		),
		(
			"pq-0378/u8nomb",
			br"LC_ALL=C.UTF-8; unsetopt multibyte; x=$'\xcd\xb8'; print -r -- ${(q+)x}",
			b"$'\\u0378'\n",
			b"",
			0,
		),
		(
			"ptypeset-fdd0/u8mb",
			br"LC_ALL=C.UTF-8; x=$'\xef\xb7\x90'; typeset -p x",
			b"typeset x=$'\\ufdd0'\n",
			b"",
			0,
		),
		(
			"ptypeset-fdd0/u8nomb",
			br"LC_ALL=C.UTF-8; unsetopt multibyte; x=$'\xef\xb7\x90'; typeset -p x",
			b"typeset x=$'\\ufdd0'\n",
			b"",
			0,
		),
		(
			"pxtrace-fdd0/u8mb",
			br"LC_ALL=C.UTF-8; x=$'\xef\xb7\x90'; set -x; : $x; set +x",
			b"",
			b"+zsh:1> : $'\\ufdd0'\n+zsh:1> set +x\n",
			0,
		),
		(
			"pxtrace-fdd0/u8nomb",
			br"LC_ALL=C.UTF-8; unsetopt multibyte; x=$'\xef\xb7\x90'; set -x; : $x; set +x",
			b"",
			b"+zsh:1> : $'\\ufdd0'\n+zsh:1> set +x\n",
			0,
		),
		(
			"pV-fdd0/u8mb",
			br"LC_ALL=C.UTF-8; x=$'\xef\xb7\x90'; print -r -- ${(V)x}",
			b"\\ufdd0\n",
			b"",
			0,
		),
		(
			"pV-fdd0/u8nomb",
			br"LC_ALL=C.UTF-8; unsetopt multibyte; x=$'\xef\xb7\x90'; print -r -- ${(V)x}",
			b"\\ufdd0\n",
			b"",
			0,
		),
		(
			"pV-2028/u8mb",
			br"LC_ALL=C.UTF-8; x=$'\xe2\x80\xa8'; print -r -- ${(V)x}",
			b"\\u2028\n",
			b"",
			0,
		),
		(
			"pV-2028/u8nomb",
			br"LC_ALL=C.UTF-8; unsetopt multibyte; x=$'\xe2\x80\xa8'; print -r -- ${(V)x}",
			b"\\u2028\n",
			b"",
			0,
		),
		(
			"ptrap-fdd0/C",
			br"LC_ALL=C; trap $': \xef\xb7\x90' USR1; trap",
			b"trap -- $': \\M-o\\M-\x37\\M-\\C-P' USR1\n",
			b"",
			0,
		),
		(
			"ptrap-fdd0/u8mb",
			br"LC_ALL=C.UTF-8; trap $': \xef\xb7\x90' USR1; trap",
			b"trap -- $': \\ufdd0' USR1\n",
			b"",
			0,
		),
		(
			"ptrap-fdd0/u8nomb",
			br"LC_ALL=C.UTF-8; unsetopt multibyte; trap $': \xef\xb7\x90' USR1; trap",
			b"trap -- $': \\ufdd0' USR1\n",
			b"",
			0,
		),
	];
	let controls: &[Row] = &[
		(
			"pq-fdd0/C",
			br"LC_ALL=C; x=$'\xef\xb7\x90'; print -r -- ${(q+)x}",
			b"$'\\M-o\\M-\x37\\M-\\C-P'\n",
			b"",
			0,
		),
		(
			"pq-2028/C",
			br"LC_ALL=C; x=$'\xe2\x80\xa8'; print -r -- ${(q+)x}",
			b"$'\\M-b\\M-\\C-@\\M-('\n",
			b"",
			0,
		),
		(
			"pq-e000/C",
			br"LC_ALL=C; x=$'\xee\x80\x80'; print -r -- ${(q+)x}",
			b"$'\\M-n\\M-\\C-@\\M-\\C-@'\n",
			b"",
			0,
		),
		(
			"pq-e000/u8mb",
			br"LC_ALL=C.UTF-8; x=$'\xee\x80\x80'; print -r -- ${(q+)x}",
			b"\xee\x80\x80\n",
			b"",
			0,
		),
		(
			"pq-0378/C",
			br"LC_ALL=C; x=$'\xcd\xb8'; print -r -- ${(q+)x}",
			b"$'\\M-M\\M-\x38'\n",
			b"",
			0,
		),
		(
			"ptypeset-fdd0/C",
			br"LC_ALL=C; x=$'\xef\xb7\x90'; typeset -p x",
			b"typeset x=$'\\M-o\\M-\x37\\M-\\C-P'\n",
			b"",
			0,
		),
		(
			"pxtrace-fdd0/C",
			br"LC_ALL=C; x=$'\xef\xb7\x90'; set -x; : $x; set +x",
			b"",
			b"+zsh:1> : $'\\M-o\\M-\x37\\M-\\C-P'\n+zsh:1> set +x\n",
			0,
		),
		(
			"pV-fdd0/C",
			br"LC_ALL=C; x=$'\xef\xb7\x90'; print -r -- ${(V)x}",
			b"\\M-o\\M-\x37\\M-^P\n",
			b"",
			0,
		),
		(
			"pV-2028/C",
			br"LC_ALL=C; x=$'\xe2\x80\xa8'; print -r -- ${(V)x}",
			b"\\M-b\\M-^@\\M-(\n",
			b"",
			0,
		),
	];
	check(ModeId::Zsh, "zsh", rows, controls);
}

/// bash `declare -p`, `${x@Q}`, `set` and `${a[@]@K}` quote a character
/// in `$'…'` form when glibc's `iswprint` rejects it.
#[test]
fn bash_printability_follows_glibc() {
	let rows: &[Row] = &[
		("pdecl-fdd0/C", br"LC_ALL=C; x=$'\xef\xb7\x90'; declare -p x", b"declare -- x=$'\\357\\267\\220'\n", b"", 0),
		("pdecl-fdd0/u8", br"LC_ALL=C.UTF-8; x=$'\xef\xb7\x90'; declare -p x", b"declare -- x=$'\\357\\267\\220'\n", b"", 0),
		("pQ-fdd0/C", br#"LC_ALL=C; x=$'\xef\xb7\x90'; echo "${x@Q}""#, b"$'\\357\\267\\220'\n", b"", 0),
		("pQ-fdd0/u8", br#"LC_ALL=C.UTF-8; x=$'\xef\xb7\x90'; echo "${x@Q}""#, b"$'\\357\\267\\220'\n", b"", 0),
		("pQ-2028/C", br#"LC_ALL=C; x=$'\xe2\x80\xa8'; echo "${x@Q}""#, b"$'\\342\\200\\250'\n", b"", 0),
		("pQ-2028/u8", br#"LC_ALL=C.UTF-8; x=$'\xe2\x80\xa8'; echo "${x@Q}""#, b"$'\\342\\200\\250'\n", b"", 0),
		("pQ-e000/C", br#"LC_ALL=C; x=$'\xee\x80\x80'; echo "${x@Q}""#, b"$'\\356\\200\\200'\n", b"", 0),
		("pQ-0378/C", br#"LC_ALL=C; x=$'\xcd\xb8'; echo "${x@Q}""#, b"$'\\315\\270'\n", b"", 0),
		("pQ-0378/u8", br#"LC_ALL=C.UTF-8; x=$'\xcd\xb8'; echo "${x@Q}""#, b"$'\\315\\270'\n", b"", 0),
		("pset-fdd0/C", br#"LC_ALL=C; x=$'\xef\xb7\x90'; set | while IFS= read -r l; do case $l in x=*) printf '%s\n' "$l";; esac; done"#, b"x=$'\\357\\267\\220'\n", b"", 0),
		("pset-fdd0/u8", br#"LC_ALL=C.UTF-8; x=$'\xef\xb7\x90'; set | while IFS= read -r l; do case $l in x=*) printf '%s\n' "$l";; esac; done"#, b"x=$'\\357\\267\\220'\n", b"", 0),
		("pK-fdd0/C", br#"LC_ALL=C; declare -A a; a[$'\xef\xb7\x90']=$'\xef\xb7\x90'; echo "${a[@]@K}""#, b"$'\\357\\267\\220' $'\\357\\267\\220' \n", b"", 0),
		("pK-fdd0/u8", br#"LC_ALL=C.UTF-8; declare -A a; a[$'\xef\xb7\x90']=$'\xef\xb7\x90'; echo "${a[@]@K}""#, b"$'\\357\\267\\220' $'\\357\\267\\220' \n", b"", 0),
	];
	let controls: &[Row] = &[(
		"pQ-e000/u8",
		br#"LC_ALL=C.UTF-8; x=$'\xee\x80\x80'; echo "${x@Q}""#,
		b"'\xee\x80\x80'\n",
		b"",
		0,
	)];
	check(ModeId::Bash, "bash", rows, controls);
}

/// zsh `${y?word}` with `y` unset prints the word as written, unexpanded
/// (subst.c), through `nicezputs`.
#[test]
fn zsh_required_word_is_printed_unexpanded() {
	let rows: &[Row] = &[
		("yq/C", br"LC_ALL=C; x=$'\xc3\xa9\x01'; print ${y?$x}", b"", b"zsh:1: y: $x\n", 1),
		("yq-p8/C", br"LC_ALL=C; setopt printeightbit; x=$'\xc2\x85\x01'; print ${y?$x}", b"", b"zsh:1: y: $x\n", 1),
		("yq/u8mb", br"LC_ALL=C.UTF-8; x=$'\xc3\xa9\x01'; print ${y?$x}", b"", b"zsh:1: y: $x\n", 1),
		("yq-p8/u8mb", br"LC_ALL=C.UTF-8; setopt printeightbit; x=$'\xc2\x85\x01'; print ${y?$x}", b"", b"zsh:1: y: $x\n", 1),
		("yq/u8nomb", br"LC_ALL=C.UTF-8; unsetopt multibyte; x=$'\xc3\xa9\x01'; print ${y?$x}", b"", b"zsh:1: y: $x\n", 1),
		("yq-p8/u8nomb", br"LC_ALL=C.UTF-8; unsetopt multibyte; setopt printeightbit; x=$'\xc2\x85\x01'; print ${y?$x}", b"", b"zsh:1: y: $x\n", 1),
		("yq-dq/C", br#"LC_ALL=C; x=1; print ${y?"a $x"}"#, b"", b"zsh:1: y: \"a $x\"\n", 1),
		("yq-dq/u8mb", br#"LC_ALL=C.UTF-8; x=1; print ${y?"a $x"}"#, b"", b"zsh:1: y: \"a $x\"\n", 1),
		("yq-dq/u8nomb", br#"LC_ALL=C.UTF-8; unsetopt multibyte; x=1; print ${y?"a $x"}"#, b"", b"zsh:1: y: \"a $x\"\n", 1),
		("yq-lit/C", b"LC_ALL=C; print ${y?\xc3\xa9$'\\x01'}", b"", b"zsh:1: y: \\M-C\\M-)$'\\x01'\n", 1),
		("yq-lit/u8mb", b"LC_ALL=C.UTF-8; print ${y?\xc3\xa9$'\\x01'}", b"", b"zsh:1: y: \xc3\xa9$'\\x01'\n", 1),
		("yq-lit/u8nomb", b"LC_ALL=C.UTF-8; unsetopt multibyte; print ${y?\xc3\xa9$'\\x01'}", b"", b"zsh:1: y: \xc3\xa9$'\\x01'\n", 1),
	];
	let controls: &[Row] = &[
		("yq-plain/C", br"LC_ALL=C; print ${y?abc}", b"", b"zsh:1: y: abc\n", 1),
		("yq-plain/u8mb", br"LC_ALL=C.UTF-8; print ${y?abc}", b"", b"zsh:1: y: abc\n", 1),
	];
	check(ModeId::Zsh, "zsh", rows, controls);
}

/// zsh `{c1..c2}`: with `MULTIBYTE` the ends are characters of the locale
/// (none from a byte outside it); the output goes through `wcs_nicechar`.
/// With `MULTIBYTE` off a byte above 0x7f is sign-extended
/// (`mb_metacharlenconv`, utils.c:5522: 0xffffff00 plus the byte, 0xff
/// is `WEOF`), and `wcs_nicechar` of that negative value (utils.c:617-666)
/// gives `^` and the value plus 0x40, or `nicechar` of its low byte.
#[test]
fn zsh_brace_character_ranges() {
	let rows: &[Row] = &[
		("br-mb/u8mb", b"LC_ALL=C.UTF-8; print -r -- {\xc3\xa9..\xc3\xab}", b"\xc3\xa9 \xc3\xaa \xc3\xab\n", b"", 0),
		("br-hi/C", br"LC_ALL=C; x=$'\xa0'; y=$'\xa1'; print -r -- {$x..$y}", b"{\xa0..\xa1}\n", b"", 0),
		("br-hi/u8mb", br"LC_ALL=C.UTF-8; x=$'\xa0'; y=$'\xa1'; print -r -- {$x..$y}", b"{\xa0..\xa1}\n", b"", 0),
		("br-hi/u8nomb", br"LC_ALL=C.UTF-8; unsetopt multibyte; x=$'\xa0'; y=$'\xa1'; print -r -- {$x..$y}", b"\\M-` \\M-a\n", b"", 0),
		("br-hi-p8/C", br"LC_ALL=C; setopt printeightbit; x=$'\xa0'; y=$'\xa1'; print -r -- {$x..$y}", b"{\xa0..\xa1}\n", b"", 0),
		("br-hi-p8/u8mb", br"LC_ALL=C.UTF-8; setopt printeightbit; x=$'\xa0'; y=$'\xa1'; print -r -- {$x..$y}", b"{\xa0..\xa1}\n", b"", 0),
		("br-hi-p8/u8nomb", br"LC_ALL=C.UTF-8; unsetopt multibyte; setopt printeightbit; x=$'\xa0'; y=$'\xa1'; print -r -- {$x..$y}", b"\xe0 \xe1\n", b"", 0),
		("br-c1/u8mb", br"LC_ALL=C.UTF-8; print -r -- {$'\u0084'..$'\u0086'}", b"\\M-^D \\M-^E \\M-^F\n", b"", 0),
		("br-c1-p8/u8mb", br"LC_ALL=C.UTF-8; setopt printeightbit; print -r -- {$'\u0084'..$'\u0086'}", b"\xc2\x84 \xc2\x85 \xc2\x86\n", b"", 0),
		("br-fdd0/u8mb", br"LC_ALL=C.UTF-8; print -r -- {$'\ufdcf'..$'\ufdd0'}", b"\xef\xb7\x8f \\ufdd0\n", b"", 0),
		("br2-8081/Cnomb", br"LC_ALL=C; unsetopt multibyte; x=$'\x80'; y=$'\x81'; print -r -- {$x..$y}", b"\\M-@ \\M-A\n", b"", 0),
		("br2-8081/u8nomb", br"LC_ALL=C.UTF-8; unsetopt multibyte; x=$'\x80'; y=$'\x81'; print -r -- {$x..$y}", b"\\M-@ \\M-A\n", b"", 0),
		("br2-8081-p8/Cnomb", br"LC_ALL=C; unsetopt multibyte; setopt printeightbit; x=$'\x80'; y=$'\x81'; print -r -- {$x..$y}", b"\xc0 \xc1\n", b"", 0),
		("br2-8081-p8/u8nomb", br"LC_ALL=C.UTF-8; unsetopt multibyte; setopt printeightbit; x=$'\x80'; y=$'\x81'; print -r -- {$x..$y}", b"\xc0 \xc1\n", b"", 0),
		("br2-bebf/Cnomb", br"LC_ALL=C; unsetopt multibyte; x=$'\xbe'; y=$'\xbf'; print -r -- {$x..$y}", b"\\M-~ \\M-^?\n", b"", 0),
		("br2-bebf/u8nomb", br"LC_ALL=C.UTF-8; unsetopt multibyte; x=$'\xbe'; y=$'\xbf'; print -r -- {$x..$y}", b"\\M-~ \\M-^?\n", b"", 0),
		("br2-bebf-p8/Cnomb", br"LC_ALL=C; unsetopt multibyte; setopt printeightbit; x=$'\xbe'; y=$'\xbf'; print -r -- {$x..$y}", b"\xfe \xff\n", b"", 0),
		("br2-bebf-p8/u8nomb", br"LC_ALL=C.UTF-8; unsetopt multibyte; setopt printeightbit; x=$'\xbe'; y=$'\xbf'; print -r -- {$x..$y}", b"\xfe \xff\n", b"", 0),
		("br2-bfc0/Cnomb", br"LC_ALL=C; unsetopt multibyte; x=$'\xbf'; y=$'\xc0'; print -r -- {$x..$y}", b"\\M-^? ^\x00\n", b"", 0),
		("br2-bfc0/u8nomb", br"LC_ALL=C.UTF-8; unsetopt multibyte; x=$'\xbf'; y=$'\xc0'; print -r -- {$x..$y}", b"\\M-^? ^\x00\n", b"", 0),
		("br2-bfc0-p8/Cnomb", br"LC_ALL=C; unsetopt multibyte; setopt printeightbit; x=$'\xbf'; y=$'\xc0'; print -r -- {$x..$y}", b"\xff ^\x00\n", b"", 0),
		("br2-bfc0-p8/u8nomb", br"LC_ALL=C.UTF-8; unsetopt multibyte; setopt printeightbit; x=$'\xbf'; y=$'\xc0'; print -r -- {$x..$y}", b"\xff ^\x00\n", b"", 0),
		("br2-c0c1/Cnomb", br"LC_ALL=C; unsetopt multibyte; x=$'\xc0'; y=$'\xc1'; print -r -- {$x..$y}", b"^\x00 ^\x01\n", b"", 0),
		("br2-c0c1/u8nomb", br"LC_ALL=C.UTF-8; unsetopt multibyte; x=$'\xc0'; y=$'\xc1'; print -r -- {$x..$y}", b"^\x00 ^\x01\n", b"", 0),
		("br2-c0c1-p8/Cnomb", br"LC_ALL=C; unsetopt multibyte; setopt printeightbit; x=$'\xc0'; y=$'\xc1'; print -r -- {$x..$y}", b"^\x00 ^\x01\n", b"", 0),
		("br2-c0c1-p8/u8nomb", br"LC_ALL=C.UTF-8; unsetopt multibyte; setopt printeightbit; x=$'\xc0'; y=$'\xc1'; print -r -- {$x..$y}", b"^\x00 ^\x01\n", b"", 0),
		("br2-dfe0/Cnomb", br"LC_ALL=C; unsetopt multibyte; x=$'\xdf'; y=$'\xe0'; print -r -- {$x..$y}", b"^\x1f ^ \n", b"", 0),
		("br2-dfe0/u8nomb", br"LC_ALL=C.UTF-8; unsetopt multibyte; x=$'\xdf'; y=$'\xe0'; print -r -- {$x..$y}", b"^\x1f ^ \n", b"", 0),
		("br2-dfe0-p8/Cnomb", br"LC_ALL=C; unsetopt multibyte; setopt printeightbit; x=$'\xdf'; y=$'\xe0'; print -r -- {$x..$y}", b"^\x1f ^ \n", b"", 0),
		("br2-dfe0-p8/u8nomb", br"LC_ALL=C.UTF-8; unsetopt multibyte; setopt printeightbit; x=$'\xdf'; y=$'\xe0'; print -r -- {$x..$y}", b"^\x1f ^ \n", b"", 0),
		("br2-e1e2/Cnomb", br"LC_ALL=C; unsetopt multibyte; x=$'\xe1'; y=$'\xe2'; print -r -- {$x..$y}", b"^! ^\"\n", b"", 0),
		("br2-e1e2/u8nomb", br"LC_ALL=C.UTF-8; unsetopt multibyte; x=$'\xe1'; y=$'\xe2'; print -r -- {$x..$y}", b"^! ^\"\n", b"", 0),
		("br2-e1e2-p8/Cnomb", br"LC_ALL=C; unsetopt multibyte; setopt printeightbit; x=$'\xe1'; y=$'\xe2'; print -r -- {$x..$y}", b"^! ^\"\n", b"", 0),
		("br2-e1e2-p8/u8nomb", br"LC_ALL=C.UTF-8; unsetopt multibyte; setopt printeightbit; x=$'\xe1'; y=$'\xe2'; print -r -- {$x..$y}", b"^! ^\"\n", b"", 0),
		("br2-fdfe/Cnomb", br"LC_ALL=C; unsetopt multibyte; x=$'\xfd'; y=$'\xfe'; print -r -- {$x..$y}", b"^= ^>\n", b"", 0),
		("br2-fdfe/u8nomb", br"LC_ALL=C.UTF-8; unsetopt multibyte; x=$'\xfd'; y=$'\xfe'; print -r -- {$x..$y}", b"^= ^>\n", b"", 0),
		("br2-fdfe-p8/Cnomb", br"LC_ALL=C; unsetopt multibyte; setopt printeightbit; x=$'\xfd'; y=$'\xfe'; print -r -- {$x..$y}", b"^= ^>\n", b"", 0),
		("br2-fdfe-p8/u8nomb", br"LC_ALL=C.UTF-8; unsetopt multibyte; setopt printeightbit; x=$'\xfd'; y=$'\xfe'; print -r -- {$x..$y}", b"^= ^>\n", b"", 0),
		("br2-feff/Cnomb", br"LC_ALL=C; unsetopt multibyte; x=$'\xfe'; y=$'\xff'; print -r -- {$x..$y}", b"{\xfe..\xff}\n", b"", 0),
		("br2-feff/u8nomb", br"LC_ALL=C.UTF-8; unsetopt multibyte; x=$'\xfe'; y=$'\xff'; print -r -- {$x..$y}", b"{\xfe..\xff}\n", b"", 0),
		("br2-feff-p8/Cnomb", br"LC_ALL=C; unsetopt multibyte; setopt printeightbit; x=$'\xfe'; y=$'\xff'; print -r -- {$x..$y}", b"{\xfe..\xff}\n", b"", 0),
		("br2-feff-p8/u8nomb", br"LC_ALL=C.UTF-8; unsetopt multibyte; setopt printeightbit; x=$'\xfe'; y=$'\xff'; print -r -- {$x..$y}", b"{\xfe..\xff}\n", b"", 0),
		("br2-a1a0/Cnomb", br"LC_ALL=C; unsetopt multibyte; x=$'\xa1'; y=$'\xa0'; print -r -- {$x..$y}", b"\\M-a \\M-`\n", b"", 0),
		("br2-a1a0/u8nomb", br"LC_ALL=C.UTF-8; unsetopt multibyte; x=$'\xa1'; y=$'\xa0'; print -r -- {$x..$y}", b"\\M-a \\M-`\n", b"", 0),
		("br2-a1a0-p8/Cnomb", br"LC_ALL=C; unsetopt multibyte; setopt printeightbit; x=$'\xa1'; y=$'\xa0'; print -r -- {$x..$y}", b"\xe1 \xe0\n", b"", 0),
		("br2-a1a0-p8/u8nomb", br"LC_ALL=C.UTF-8; unsetopt multibyte; setopt printeightbit; x=$'\xa1'; y=$'\xa0'; print -r -- {$x..$y}", b"\xe1 \xe0\n", b"", 0),
		("br2-8384/Cnomb", br"LC_ALL=C; unsetopt multibyte; x=$'\x83'; y=$'\x84'; print -r -- {$x..$y}", b"\\M-C \\M-D\n", b"", 0),
		("br2-8384/u8nomb", br"LC_ALL=C.UTF-8; unsetopt multibyte; x=$'\x83'; y=$'\x84'; print -r -- {$x..$y}", b"\\M-C \\M-D\n", b"", 0),
		("br2-8384-p8/Cnomb", br"LC_ALL=C; unsetopt multibyte; setopt printeightbit; x=$'\x83'; y=$'\x84'; print -r -- {$x..$y}", b"\xc3 \xc4\n", b"", 0),
		("br2-8384-p8/u8nomb", br"LC_ALL=C.UTF-8; unsetopt multibyte; setopt printeightbit; x=$'\x83'; y=$'\x84'; print -r -- {$x..$y}", b"\xc3 \xc4\n", b"", 0),
	];
	let controls: &[Row] = &[
		("br-mb/C", b"LC_ALL=C; print -r -- {\xc3\xa9..\xc3\xab}", b"{\xc3\xa9..\xc3\xab}\n", b"", 0),
		("br-mb/u8nomb", b"LC_ALL=C.UTF-8; unsetopt multibyte; print -r -- {\xc3\xa9..\xc3\xab}", b"{\xc3\xa9..\xc3\xab}\n", b"", 0),
		("br-c0/C", br"LC_ALL=C; print -r -- {$'\x01'..$'\x03'}", b"^A ^B ^C\n", b"", 0),
		("br-c0/u8mb", br"LC_ALL=C.UTF-8; print -r -- {$'\x01'..$'\x03'}", b"^A ^B ^C\n", b"", 0),
		("br-c0/u8nomb", br"LC_ALL=C.UTF-8; unsetopt multibyte; print -r -- {$'\x01'..$'\x03'}", b"^A ^B ^C\n", b"", 0),
		("br-7f/C", br"LC_ALL=C; x=$'\x7e'; y=$'\x7f'; print -r -- {$x..$y}", b"~ ^?\n", b"", 0),
		("br-7f/u8mb", br"LC_ALL=C.UTF-8; x=$'\x7e'; y=$'\x7f'; print -r -- {$x..$y}", b"~ ^?\n", b"", 0),
		("br-7f/u8nomb", br"LC_ALL=C.UTF-8; unsetopt multibyte; x=$'\x7e'; y=$'\x7f'; print -r -- {$x..$y}", b"~ ^?\n", b"", 0),
		("br-c1/C", br"LC_ALL=C; print -r -- {$'\u0084'..$'\u0086'}", b"", b"zsh:1: character not in range\n", 1),
		("br-c1/u8nomb", br"LC_ALL=C.UTF-8; unsetopt multibyte; print -r -- {$'\u0084'..$'\u0086'}", b"{\xc2\x84..\xc2\x86}\n", b"", 0),
		("br-c1-p8/C", br"LC_ALL=C; setopt printeightbit; print -r -- {$'\u0084'..$'\u0086'}", b"", b"zsh:1: character not in range\n", 1),
		("br-c1-p8/u8nomb", br"LC_ALL=C.UTF-8; unsetopt multibyte; setopt printeightbit; print -r -- {$'\u0084'..$'\u0086'}", b"{\xc2\x84..\xc2\x86}\n", b"", 0),
		("br-fdd0/C", br"LC_ALL=C; print -r -- {$'\ufdcf'..$'\ufdd0'}", b"", b"zsh:1: character not in range\n", 1),
		("br-fdd0/u8nomb", br"LC_ALL=C.UTF-8; unsetopt multibyte; print -r -- {$'\ufdcf'..$'\ufdd0'}", b"{\xef\xb7\x8f..\xef\xb7\x90}\n", b"", 0),
	];
	check(ModeId::Zsh, "zsh", rows, controls);
}

/// zsh `[[:class:]]` with `MULTIBYTE` tests glibc's `isw*` classes
/// (`mb_patmatchrange`), and `(#i)` folds by `iswupper`.
#[test]
fn zsh_pattern_classes_follow_glibc() {
	let rows: &[Row] = &[
		("cls-0660/u8mb", br"LC_ALL=C.UTF-8; x=$'\u0660'; for c in alpha alnum upper lower punct graph print space blank cntrl; do [[ $x == [[:$c:]] ]] && print -n 1 || print -n 0; done; print", b"1100011000\n", b"", 0),
		("cls-01c5/u8mb", br"LC_ALL=C.UTF-8; x=$'\u01c5'; for c in alpha alnum upper lower punct graph print space blank cntrl; do [[ $x == [[:$c:]] ]] && print -n 1 || print -n 0; done; print", b"1111011000\n", b"", 0),
		("cls-00b2/u8mb", br"LC_ALL=C.UTF-8; x=$'\u00b2'; for c in alpha alnum upper lower punct graph print space blank cntrl; do [[ $x == [[:$c:]] ]] && print -n 1 || print -n 0; done; print", b"0000111000\n", b"", 0),
		("cls-00a0/u8mb", br"LC_ALL=C.UTF-8; x=$'\u00a0'; for c in alpha alnum upper lower punct graph print space blank cntrl; do [[ $x == [[:$c:]] ]] && print -n 1 || print -n 0; done; print", b"0000111000\n", b"", 0),
		("cls-2028/u8mb", br"LC_ALL=C.UTF-8; x=$'\u2028'; for c in alpha alnum upper lower punct graph print space blank cntrl; do [[ $x == [[:$c:]] ]] && print -n 1 || print -n 0; done; print", b"0000000101\n", b"", 0),
		("cls-0085/u8mb", br"LC_ALL=C.UTF-8; x=$'\u0085'; for c in alpha alnum upper lower punct graph print space blank cntrl; do [[ $x == [[:$c:]] ]] && print -n 1 || print -n 0; done; print", b"0000000001\n", b"", 0),
		("cls-2007/u8mb", br"LC_ALL=C.UTF-8; x=$'\u2007'; for c in alpha alnum upper lower punct graph print space blank cntrl; do [[ $x == [[:$c:]] ]] && print -n 1 || print -n 0; done; print", b"0000111000\n", b"", 0),
		("cls-fdd0/u8mb", br"LC_ALL=C.UTF-8; x=$'\ufdd0'; for c in alpha alnum upper lower punct graph print space blank cntrl; do [[ $x == [[:$c:]] ]] && print -n 1 || print -n 0; done; print", b"0000000000\n", b"", 0),
		("cls-word-00b2/u8mb", br"LC_ALL=C.UTF-8; [[ $'\u00b2' == [[:WORD:]] ]]; print $?", b"1\n", b"", 0),
		("fold-01c5/u8mb", br"LC_ALL=C.UTF-8; setopt extendedglob; [[ $'\u01c5' == (#i)$'\u01c6' ]]; print $?", b"0\n", b"", 0),
		("pcls-print/u8mb", br"LC_ALL=C.UTF-8; [[ $'\ufdd0' == [[:print:]] ]]; print $?", b"1\n", b"", 0),
	];
	let controls: &[Row] = &[
		("cls-1680/u8mb", br"LC_ALL=C.UTF-8; x=$'\u1680'; for c in alpha alnum upper lower punct graph print space blank cntrl; do [[ $x == [[:$c:]] ]] && print -n 1 || print -n 0; done; print", b"0000001110\n", b"", 0),
		("cls-00e9/u8mb", br"LC_ALL=C.UTF-8; x=$'\u00e9'; for c in alpha alnum upper lower punct graph print space blank cntrl; do [[ $x == [[:$c:]] ]] && print -n 1 || print -n 0; done; print", b"1101011000\n", b"", 0),
		("cls-00aa/u8mb", br"LC_ALL=C.UTF-8; x=$'\u00aa'; for c in alpha alnum upper lower punct graph print space blank cntrl; do [[ $x == [[:$c:]] ]] && print -n 1 || print -n 0; done; print", b"1101011000\n", b"", 0),
		("cls-3000/u8mb", br"LC_ALL=C.UTF-8; x=$'\u3000'; for c in alpha alnum upper lower punct graph print space blank cntrl; do [[ $x == [[:$c:]] ]] && print -n 1 || print -n 0; done; print", b"0000001110\n", b"", 0),
		("cls-0345/u8mb", br"LC_ALL=C.UTF-8; x=$'\u0345'; for c in alpha alnum upper lower punct graph print space blank cntrl; do [[ $x == [[:$c:]] ]] && print -n 1 || print -n 0; done; print", b"1101011000\n", b"", 0),
		("cls-ident-0660/u8mb", br"LC_ALL=C.UTF-8; [[ $'\u0660' == [[:IDENT:]] ]]; print $?", b"0\n", b"", 0),
		("fold-l-01c6/u8mb", br"LC_ALL=C.UTF-8; setopt extendedglob; [[ $'\u01c5' == (#l)$'\u01c6' ]]; print $?", b"1\n", b"", 0),
		("fold-e9/u8mb", br"LC_ALL=C.UTF-8; setopt extendedglob; [[ $'\u00c9' == (#i)$'\u00e9' ]]; print $?", b"0\n", b"", 0),
		("pcls-print/C", br"LC_ALL=C; [[ $'\ufdd0' == [[:print:]] ]]; print $?", b"", b"zsh:1: character not in range\n", 1),
		("pcls-print/u8nomb", br"LC_ALL=C.UTF-8; unsetopt multibyte; [[ $'\ufdd0' == [[:print:]] ]]; print $?", b"1\n", b"", 0),
		("pcls-graph/C", br"LC_ALL=C; [[ $'\u2028' == [[:graph:]] ]]; print $?", b"", b"zsh:1: character not in range\n", 1),
		("pcls-graph/u8mb", br"LC_ALL=C.UTF-8; [[ $'\u2028' == [[:graph:]] ]]; print $?", b"1\n", b"", 0),
		("pcls-graph/u8nomb", br"LC_ALL=C.UTF-8; unsetopt multibyte; [[ $'\u2028' == [[:graph:]] ]]; print $?", b"1\n", b"", 0),
		("pcls-e9/C", b"LC_ALL=C; [[ \xc3\xa9 == [[:print:]] ]]; print $?", b"1\n", b"", 0),
		("pcls-e9/u8mb", b"LC_ALL=C.UTF-8; [[ \xc3\xa9 == [[:print:]] ]]; print $?", b"0\n", b"", 0),
		("pcls-e9/u8nomb", b"LC_ALL=C.UTF-8; unsetopt multibyte; [[ \xc3\xa9 == [[:print:]] ]]; print $?", b"1\n", b"", 0),
	];
	check(ModeId::Zsh, "zsh", rows, controls);
}

/// bash `[[:class:]]` in a UTF-8 locale tests glibc's `isw*` classes
/// (smatch.c), and `nocasematch` folds by `iswupper`.
#[test]
fn bash_pattern_classes_follow_glibc() {
	let rows: &[Row] = &[
		("bcls-0660/u8", br"LC_ALL=C.UTF-8; x=$'\xd9\xa0'; for c in alpha alnum upper lower punct graph print space blank cntrl; do [[ $x == [[:$c:]] ]] && printf 1 || printf 0; done; echo", b"1100011000\n", b"", 0),
		("bcls-01c5/u8", br"LC_ALL=C.UTF-8; x=$'\xc7\x85'; for c in alpha alnum upper lower punct graph print space blank cntrl; do [[ $x == [[:$c:]] ]] && printf 1 || printf 0; done; echo", b"1111011000\n", b"", 0),
		("bcls-00b2/u8", br"LC_ALL=C.UTF-8; x=$'\xc2\xb2'; for c in alpha alnum upper lower punct graph print space blank cntrl; do [[ $x == [[:$c:]] ]] && printf 1 || printf 0; done; echo", b"0000111000\n", b"", 0),
		("bcls-00a0/u8", br"LC_ALL=C.UTF-8; x=$'\xc2\xa0'; for c in alpha alnum upper lower punct graph print space blank cntrl; do [[ $x == [[:$c:]] ]] && printf 1 || printf 0; done; echo", b"0000111000\n", b"", 0),
		("bcls-2028/u8", br"LC_ALL=C.UTF-8; x=$'\xe2\x80\xa8'; for c in alpha alnum upper lower punct graph print space blank cntrl; do [[ $x == [[:$c:]] ]] && printf 1 || printf 0; done; echo", b"0000000101\n", b"", 0),
		("bcls-0085/u8", br"LC_ALL=C.UTF-8; x=$'\xc2\x85'; for c in alpha alnum upper lower punct graph print space blank cntrl; do [[ $x == [[:$c:]] ]] && printf 1 || printf 0; done; echo", b"0000000001\n", b"", 0),
		("bcls-2007/u8", br"LC_ALL=C.UTF-8; x=$'\xe2\x80\x87'; for c in alpha alnum upper lower punct graph print space blank cntrl; do [[ $x == [[:$c:]] ]] && printf 1 || printf 0; done; echo", b"0000111000\n", b"", 0),
		("bcls-fdd0/u8", br"LC_ALL=C.UTF-8; x=$'\xef\xb7\x90'; for c in alpha alnum upper lower punct graph print space blank cntrl; do [[ $x == [[:$c:]] ]] && printf 1 || printf 0; done; echo", b"0000000000\n", b"", 0),
		("bcls-word-00b2/u8", br"LC_ALL=C.UTF-8; [[ $'\xc2\xb2' == [[:word:]] ]]; echo $?", b"1\n", b"", 0),
		("bfold-01c5/u8", br"LC_ALL=C.UTF-8; shopt -s nocasematch; [[ $'\xc7\x85' == $'\xc7\x86' ]]; echo $?", b"0\n", b"", 0),
	];
	let controls: &[Row] = &[
		("bcls-1680/u8", br"LC_ALL=C.UTF-8; x=$'\xe1\x9a\x80'; for c in alpha alnum upper lower punct graph print space blank cntrl; do [[ $x == [[:$c:]] ]] && printf 1 || printf 0; done; echo", b"0000001110\n", b"", 0),
		("bcls-00e9/u8", br"LC_ALL=C.UTF-8; x=$'\xc3\xa9'; for c in alpha alnum upper lower punct graph print space blank cntrl; do [[ $x == [[:$c:]] ]] && printf 1 || printf 0; done; echo", b"1101011000\n", b"", 0),
		("bcls-00aa/u8", br"LC_ALL=C.UTF-8; x=$'\xc2\xaa'; for c in alpha alnum upper lower punct graph print space blank cntrl; do [[ $x == [[:$c:]] ]] && printf 1 || printf 0; done; echo", b"1101011000\n", b"", 0),
		("bcls-3000/u8", br"LC_ALL=C.UTF-8; x=$'\xe3\x80\x80'; for c in alpha alnum upper lower punct graph print space blank cntrl; do [[ $x == [[:$c:]] ]] && printf 1 || printf 0; done; echo", b"0000001110\n", b"", 0),
		("bcls-0345/u8", br"LC_ALL=C.UTF-8; x=$'\xcd\x85'; for c in alpha alnum upper lower punct graph print space blank cntrl; do [[ $x == [[:$c:]] ]] && printf 1 || printf 0; done; echo", b"1101011000\n", b"", 0),
		("bfold-e9/u8", br"LC_ALL=C.UTF-8; shopt -s nocasematch; [[ $'\xc3\x89' == $'\xc3\xa9' ]]; echo $?", b"0\n", b"", 0),
	];
	check(ModeId::Bash, "bash", rows, controls);
}

/// bash xtrace of a compound assignment (`a=(…)`) shows each element as
/// `sh_single_quote` does, with the raw bytes and a CTLESC (0x01) before
/// each 0x01 and 0x7f, as the parser leaves them in the word.
#[test]
fn bash_compound_assignment_trace_escapes_ctlesc() {
	let rows: &[Row] = &[
		(
			"ct-01/C",
			br"LC_ALL=C; set -x; a=($'\x01'); set +x",
			b"",
			b"+ a=('\x01\x01')\n+ set +x\n",
			0,
		),
		(
			"ct-01/u8",
			br"LC_ALL=C.UTF-8; set -x; a=($'\x01'); set +x",
			b"",
			b"+ a=('\x01\x01')\n+ set +x\n",
			0,
		),
		(
			"ct-01-mix/C",
			br"LC_ALL=C; set -x; a=($'\xc3\xa9' $'\x01'); set +x",
			b"",
			b"+ a=('\xc3\xa9' '\x01\x01')\n+ set +x\n",
			0,
		),
		(
			"ct-01-mix/u8",
			br"LC_ALL=C.UTF-8; set -x; a=($'\xc3\xa9' $'\x01'); set +x",
			b"",
			b"+ a=('\xc3\xa9' '\x01\x01')\n+ set +x\n",
			0,
		),
		(
			"ct-7f/C",
			br"LC_ALL=C; set -x; a=($'\x7f'); set +x",
			b"",
			b"+ a=('\x01\x7f')\n+ set +x\n",
			0,
		),
		(
			"ct-7f/u8",
			br"LC_ALL=C.UTF-8; set -x; a=($'\x7f'); set +x",
			b"",
			b"+ a=('\x01\x7f')\n+ set +x\n",
			0,
		),
		(
			"ct-01-append/C",
			br"LC_ALL=C; set -x; a+=($'\x01'); set +x",
			b"",
			b"+ a+=('\x01\x01')\n+ set +x\n",
			0,
		),
		(
			"ct-01-append/u8",
			br"LC_ALL=C.UTF-8; set -x; a+=($'\x01'); set +x",
			b"",
			b"+ a+=('\x01\x01')\n+ set +x\n",
			0,
		),
		(
			"ct-01-idx/C",
			br"LC_ALL=C; set -x; a=([3]=$'\x01'); set +x",
			b"",
			b"+ a=([3]='\x01\x01')\n+ set +x\n",
			0,
		),
		(
			"ct-01-idx/u8",
			br"LC_ALL=C.UTF-8; set -x; a=([3]=$'\x01'); set +x",
			b"",
			b"+ a=([3]='\x01\x01')\n+ set +x\n",
			0,
		),
		(
			"ct-raw-sq/C",
			b"LC_ALL=C; set -x; a=('a\x01b'); set +x",
			b"",
			b"+ a=('a\x01\x01b')\n+ set +x\n",
			0,
		),
		(
			"ct-raw-dq/C",
			b"LC_ALL=C; set -x; a=(\"a\x01b\"); set +x",
			b"",
			b"+ a=(\"a\x01\x01b\")\n+ set +x\n",
			0,
		),
		(
			"ct-raw-bare/C",
			b"LC_ALL=C; set -x; a=(a\x01b); set +x",
			b"",
			b"+ a=(a\x01\x01b)\n+ set +x\n",
			0,
		),
		(
			"ct-raw-7f/C",
			b"LC_ALL=C; set -x; a=('a\x7fb' a\x7fc); set +x",
			b"",
			b"+ a=('a\x01\x7fb' a\x01\x7fc)\n+ set +x\n",
			0,
		),
		(
			"ct-oct/C",
			br"LC_ALL=C; set -x; a=($'\001' $'\cA' $'\177'); set +x",
			b"",
			b"+ a=('\x01\x01' '\x01\x01' '\x01\x7f')\n+ set +x\n",
			0,
		),
		(
			"ct-key01/C",
			br"LC_ALL=C; set -x; declare -A a; a=([$'\x01']=x); set +x",
			b"",
			b"+ declare -A a\n+ a=(['\x01\x01']=x)\n+ set +x\n",
			0,
		),
	];
	let controls: &[Row] = &[
		("ct-nl/C", br"LC_ALL=C; set -x; a=($'l\nm'); set +x", b"", b"+ a=('l\nm')\n+ set +x\n", 0),
		(
			"ct-nl/u8",
			br"LC_ALL=C.UTF-8; set -x; a=($'l\nm'); set +x",
			b"",
			b"+ a=('l\nm')\n+ set +x\n",
			0,
		),
		("ct-tab/C", br"LC_ALL=C; set -x; a=($'l\tm'); set +x", b"", b"+ a=('l\tm')\n+ set +x\n", 0),
		(
			"ct-tab/u8",
			br"LC_ALL=C.UTF-8; set -x; a=($'l\tm'); set +x",
			b"",
			b"+ a=('l\tm')\n+ set +x\n",
			0,
		),
		(
			"ct-02/C",
			br"LC_ALL=C; set -x; a=($'a\x02b'); set +x",
			b"",
			b"+ a=('a\x02b')\n+ set +x\n",
			0,
		),
		(
			"ct-02/u8",
			br"LC_ALL=C.UTF-8; set -x; a=($'a\x02b'); set +x",
			b"",
			b"+ a=('a\x02b')\n+ set +x\n",
			0,
		),
		(
			"ct-01-plain/C",
			br"LC_ALL=C; set -x; x=$'\x01'; set +x",
			b"",
			b"+ x=$'\\001'\n+ set +x\n",
			0,
		),
		(
			"ct-01-plain/u8",
			br"LC_ALL=C.UTF-8; set -x; x=$'\x01'; set +x",
			b"",
			b"+ x=$'\\001'\n+ set +x\n",
			0,
		),
		(
			"ct-01-word/C",
			br"LC_ALL=C; set -x; : $'\x01'; set +x",
			b"",
			b"+ : $'\\001'\n+ set +x\n",
			0,
		),
		(
			"ct-01-word/u8",
			br"LC_ALL=C.UTF-8; set -x; : $'\x01'; set +x",
			b"",
			b"+ : $'\\001'\n+ set +x\n",
			0,
		),
		(
			"ct-scalar-raw/C",
			b"LC_ALL=C; set -x; x='a\x01b'; set +x",
			b"",
			b"+ x=$'a\\001b'\n+ set +x\n",
			0,
		),
	];
	check(ModeId::Bash, "bash", rows, controls);
}

/// zsh start-up option errors (`parseopts`: `no such option: %s`, `bad
/// option string`) show the argument as `nicezputs` does: by the locale
/// (`é` in UTF-8, `\M-C\M-)` in C) and `PRINT_EIGHT_BIT` set earlier on the
/// command line; `^A` for a control character. The nested shell reads the
/// locale from its environment.
#[test]
fn zsh_startup_messages_show_arguments_by_the_locale() {
	let rows: &[Row] = &[
		("o-ff/C", br"LC_ALL=C zsh -o $'\xff'; echo $?", b"1\n", b"zsh: no such option: \\M-^?\n", 0),
		(
			"o-ff/C.UTF-8",
			br"LC_ALL=C.UTF-8 zsh -o $'\xff'; echo $?",
			b"1\n",
			b"zsh: no such option: \\M-^?\n",
			0,
		),
		("o-01/C", br"LC_ALL=C zsh -o $'a\x01b'; echo $?", b"1\n", b"zsh: no such option: a^Ab\n", 0),
		(
			"o-01/C.UTF-8",
			br"LC_ALL=C.UTF-8 zsh -o $'a\x01b'; echo $?",
			b"1\n",
			b"zsh: no such option: a^Ab\n",
			0,
		),
		(
			"o-u8/C",
			br"LC_ALL=C zsh -o $'\xc3\xa9'; echo $?",
			b"1\n",
			b"zsh: no such option: \\M-C\\M-)\n",
			0,
		),
		("o-e9/C", br"LC_ALL=C zsh -o $'\xe9'; echo $?", b"1\n", b"zsh: no such option: \\M-i\n", 0),
		(
			"o-e9/C.UTF-8",
			br"LC_ALL=C.UTF-8 zsh -o $'\xe9'; echo $?",
			b"1\n",
			b"zsh: no such option: \\M-i\n",
			0,
		),
		("oo-ff/C", br"LC_ALL=C zsh $'-o\xff'; echo $?", b"1\n", b"zsh: no such option: \\M-^?\n", 0),
		(
			"oo-ff/C.UTF-8",
			br"LC_ALL=C.UTF-8 zsh $'-o\xff'; echo $?",
			b"1\n",
			b"zsh: no such option: \\M-^?\n",
			0,
		),
		(
			"long-ff/C",
			br"LC_ALL=C zsh $'--\xff'; echo $?",
			b"1\n",
			b"zsh: no such option: \\M-^?\n",
			0,
		),
		(
			"long-ff/C.UTF-8",
			br"LC_ALL=C.UTF-8 zsh $'--\xff'; echo $?",
			b"1\n",
			b"zsh: no such option: \\M-^?\n",
			0,
		),
		("long-01/C", br"LC_ALL=C zsh $'--a\x01'; echo $?", b"1\n", b"zsh: no such option: a^A\n", 0),
		(
			"long-01/C.UTF-8",
			br"LC_ALL=C.UTF-8 zsh $'--a\x01'; echo $?",
			b"1\n",
			b"zsh: no such option: a^A\n",
			0,
		),
		(
			"str-ff/C",
			br"LC_ALL=C zsh $'- \xff'; echo $?",
			b"1\n",
			b"zsh: bad option string: '- \\M-^?'\n",
			0,
		),
		(
			"str-ff/C.UTF-8",
			br"LC_ALL=C.UTF-8 zsh $'- \xff'; echo $?",
			b"1\n",
			b"zsh: bad option string: '- \\M-^?'\n",
			0,
		),
		(
			"str-01/C",
			br"LC_ALL=C zsh $'- \x01'; echo $?",
			b"1\n",
			b"zsh: bad option string: '- ^A'\n",
			0,
		),
		(
			"str-01/C.UTF-8",
			br"LC_ALL=C.UTF-8 zsh $'- \x01'; echo $?",
			b"1\n",
			b"zsh: bad option string: '- ^A'\n",
			0,
		),
		(
			"p8-o-ff/C",
			br"LC_ALL=C zsh -o printeightbit -o $'\xff'; echo $?",
			b"1\n",
			b"zsh: no such option: \xff\n",
			0,
		),
		(
			"p8-o-ff/C.UTF-8",
			br"LC_ALL=C.UTF-8 zsh -o printeightbit -o $'\xff'; echo $?",
			b"1\n",
			b"zsh: no such option: \xff\n",
			0,
		),
		(
			"ctl/C",
			br"LC_ALL=C zsh -o nomultibyte -o $'\xc3\xa9'; echo $?",
			b"1\n",
			b"zsh: no such option: \\M-C\\M-)\n",
			0,
		),
	];
	let controls: &[Row] = &[
		(
			"o-u8/C.UTF-8",
			br"LC_ALL=C.UTF-8 zsh -o $'\xc3\xa9'; echo $?",
			b"1\n",
			b"zsh: no such option: \xc3\xa9\n",
			0,
		),
		(
			"ctl/C.UTF-8",
			br"LC_ALL=C.UTF-8 zsh -o nomultibyte -o $'\xc3\xa9'; echo $?",
			b"1\n",
			b"zsh: no such option: \xc3\xa9\n",
			0,
		),
		(
			"o-plain/C",
			br"LC_ALL=C zsh -o nosuchopt; echo $?",
			b"1\n",
			b"zsh: no such option: nosuchopt\n",
			0,
		),
		(
			"o-plain/C.UTF-8",
			br"LC_ALL=C.UTF-8 zsh -o nosuchopt; echo $?",
			b"1\n",
			b"zsh: no such option: nosuchopt\n",
			0,
		),
		("c-missing/C", br"LC_ALL=C zsh -c; echo $?", b"1\n", b"zsh: string expected after -c\n", 0),
		(
			"c-missing/C.UTF-8",
			br"LC_ALL=C.UTF-8 zsh -c; echo $?",
			b"1\n",
			b"zsh: string expected after -c\n",
			0,
		),
	];
	check(ModeId::Zsh, "zsh", rows, controls);
}

/// zsh `bad option: -%c`: the letter is a C `char`, so a byte above 0x7f
/// is negative to `wcs_nicechar`: `^` and the byte plus 0x40 from 0xc0
/// up, `nicechar` of that byte below (raw with `PRINT_EIGHT_BIT`); a
/// control character is `^A`. The locale does not matter.
#[test]
fn zsh_startup_bad_letter_shows_the_char_as_zsh() {
	let rows: &[Row] = &[
		("l-ff/C", br"LC_ALL=C zsh $'-\xff'; echo $?", b"1\n", b"zsh: bad option: -^?\n", 0),
		(
			"l-ff/C.UTF-8",
			br"LC_ALL=C.UTF-8 zsh $'-\xff'; echo $?",
			b"1\n",
			b"zsh: bad option: -^?\n",
			0,
		),
		("l-01/C", br"LC_ALL=C zsh $'-\x01'; echo $?", b"1\n", b"zsh: bad option: -^A\n", 0),
		(
			"l-01/C.UTF-8",
			br"LC_ALL=C.UTF-8 zsh $'-\x01'; echo $?",
			b"1\n",
			b"zsh: bad option: -^A\n",
			0,
		),
		("l-c3/C", br"LC_ALL=C zsh $'-\xc3\xa9'; echo $?", b"1\n", b"zsh: bad option: -^\x03\n", 0),
		(
			"l-c3/C.UTF-8",
			br"LC_ALL=C.UTF-8 zsh $'-\xc3\xa9'; echo $?",
			b"1\n",
			b"zsh: bad option: -^\x03\n",
			0,
		),
		("l-plus-ff/C", br"LC_ALL=C zsh $'+\xff'; echo $?", b"1\n", b"zsh: bad option: -^?\n", 0),
		(
			"l-plus-ff/C.UTF-8",
			br"LC_ALL=C.UTF-8 zsh $'+\xff'; echo $?",
			b"1\n",
			b"zsh: bad option: -^?\n",
			0,
		),
		("l-e9/C", br"LC_ALL=C zsh $'-\xe9'; echo $?", b"1\n", b"zsh: bad option: -^)\n", 0),
		(
			"l-e9/C.UTF-8",
			br"LC_ALL=C.UTF-8 zsh $'-\xe9'; echo $?",
			b"1\n",
			b"zsh: bad option: -^)\n",
			0,
		),
		("l-a0/C", br"LC_ALL=C zsh $'-\xa0'; echo $?", b"1\n", b"zsh: bad option: -\\M-C\n", 0),
		(
			"l-a0/C.UTF-8",
			br"LC_ALL=C.UTF-8 zsh $'-\xa0'; echo $?",
			b"1\n",
			b"zsh: bad option: -\\M-C\n",
			0,
		),
		(
			"p8-l-ff/C",
			br"LC_ALL=C zsh -o printeightbit $'-\xff'; echo $?",
			b"1\n",
			b"zsh: bad option: -^?\n",
			0,
		),
		(
			"p8-l-ff/C.UTF-8",
			br"LC_ALL=C.UTF-8 zsh -o printeightbit $'-\xff'; echo $?",
			b"1\n",
			b"zsh: bad option: -^?\n",
			0,
		),
		(
			"p8-l-a0/C",
			br"LC_ALL=C zsh -o printeightbit $'-\xa0'; echo $?",
			b"1\n",
			b"zsh: bad option: -\xc3\n",
			0,
		),
		(
			"p8-l-a0/C.UTF-8",
			br"LC_ALL=C.UTF-8 zsh -o printeightbit $'-\xa0'; echo $?",
			b"1\n",
			b"zsh: bad option: -\xc3\n",
			0,
		),
	];
	let controls: &[Row] = &[
		(
			"o-plain/C",
			br"LC_ALL=C zsh -o nosuchopt; echo $?",
			b"1\n",
			b"zsh: no such option: nosuchopt\n",
			0,
		),
		(
			"o-plain/C.UTF-8",
			br"LC_ALL=C.UTF-8 zsh -o nosuchopt; echo $?",
			b"1\n",
			b"zsh: no such option: nosuchopt\n",
			0,
		),
	];
	check(ModeId::Zsh, "zsh", rows, controls);
}

/// bash start-up option errors (`-X: invalid option`, `--X`, `-o X`,
/// `-O X`) write the argument's bytes as they are, in every locale.
#[test]
fn bash_startup_messages_keep_argument_bytes() {
	let rows: &[Row] = &[
		("l-ff/C", br"LC_ALL=C bash $'-\xff'; echo $?", b"2\n", b"bash: -\xff: invalid option\nUsage:\tbash [GNU long option] [option] ...\n\tbash [GNU long option] [option] script-file ...\nGNU long options:\n\t--debug\n\t--debugger\n\t--dump-po-strings\n\t--dump-strings\n\t--help\n\t--init-file\n\t--login\n\t--noediting\n\t--noprofile\n\t--norc\n\t--posix\n\t--pretty-print\n\t--rcfile\n\t--restricted\n\t--verbose\n\t--version\nShell options:\n\t-ilrsD or -c command or -O shopt_option\t\t(invocation only)\n\t-abefhkmnptuvxBCEHPT or -o option\n", 0),
		("l-ff/C.UTF-8", br"LC_ALL=C.UTF-8 bash $'-\xff'; echo $?", b"2\n", b"bash: -\xff: invalid option\nUsage:\tbash [GNU long option] [option] ...\n\tbash [GNU long option] [option] script-file ...\nGNU long options:\n\t--debug\n\t--debugger\n\t--dump-po-strings\n\t--dump-strings\n\t--help\n\t--init-file\n\t--login\n\t--noediting\n\t--noprofile\n\t--norc\n\t--posix\n\t--pretty-print\n\t--rcfile\n\t--restricted\n\t--verbose\n\t--version\nShell options:\n\t-ilrsD or -c command or -O shopt_option\t\t(invocation only)\n\t-abefhkmnptuvxBCEHPT or -o option\n", 0),
		("plus-ff/C", br"LC_ALL=C bash $'+\xff'; echo $?", b"2\n", b"bash: +\xff: invalid option\nUsage:\tbash [GNU long option] [option] ...\n\tbash [GNU long option] [option] script-file ...\nGNU long options:\n\t--debug\n\t--debugger\n\t--dump-po-strings\n\t--dump-strings\n\t--help\n\t--init-file\n\t--login\n\t--noediting\n\t--noprofile\n\t--norc\n\t--posix\n\t--pretty-print\n\t--rcfile\n\t--restricted\n\t--verbose\n\t--version\nShell options:\n\t-ilrsD or -c command or -O shopt_option\t\t(invocation only)\n\t-abefhkmnptuvxBCEHPT or -o option\n", 0),
		("plus-ff/C.UTF-8", br"LC_ALL=C.UTF-8 bash $'+\xff'; echo $?", b"2\n", b"bash: +\xff: invalid option\nUsage:\tbash [GNU long option] [option] ...\n\tbash [GNU long option] [option] script-file ...\nGNU long options:\n\t--debug\n\t--debugger\n\t--dump-po-strings\n\t--dump-strings\n\t--help\n\t--init-file\n\t--login\n\t--noediting\n\t--noprofile\n\t--norc\n\t--posix\n\t--pretty-print\n\t--rcfile\n\t--restricted\n\t--verbose\n\t--version\nShell options:\n\t-ilrsD or -c command or -O shopt_option\t\t(invocation only)\n\t-abefhkmnptuvxBCEHPT or -o option\n", 0),
		("long-ff/C", br"LC_ALL=C bash $'--\xff'; echo $?", b"2\n", b"bash: --\xff: invalid option\nUsage:\tbash [GNU long option] [option] ...\n\tbash [GNU long option] [option] script-file ...\nGNU long options:\n\t--debug\n\t--debugger\n\t--dump-po-strings\n\t--dump-strings\n\t--help\n\t--init-file\n\t--login\n\t--noediting\n\t--noprofile\n\t--norc\n\t--posix\n\t--pretty-print\n\t--rcfile\n\t--restricted\n\t--verbose\n\t--version\nShell options:\n\t-ilrsD or -c command or -O shopt_option\t\t(invocation only)\n\t-abefhkmnptuvxBCEHPT or -o option\n", 0),
		("long-ff/C.UTF-8", br"LC_ALL=C.UTF-8 bash $'--\xff'; echo $?", b"2\n", b"bash: --\xff: invalid option\nUsage:\tbash [GNU long option] [option] ...\n\tbash [GNU long option] [option] script-file ...\nGNU long options:\n\t--debug\n\t--debugger\n\t--dump-po-strings\n\t--dump-strings\n\t--help\n\t--init-file\n\t--login\n\t--noediting\n\t--noprofile\n\t--norc\n\t--posix\n\t--pretty-print\n\t--rcfile\n\t--restricted\n\t--verbose\n\t--version\nShell options:\n\t-ilrsD or -c command or -O shopt_option\t\t(invocation only)\n\t-abefhkmnptuvxBCEHPT or -o option\n", 0),
		("o-ff/C", br"LC_ALL=C bash -o $'\xff'; echo $?", b"2\n", b"bash: line 0: bash: \xff: invalid option name\n", 0),
		("o-ff/C.UTF-8", br"LC_ALL=C.UTF-8 bash -o $'\xff'; echo $?", b"2\n", b"bash: line 0: bash: \xff: invalid option name\n", 0),
		("O-ff/C", br"LC_ALL=C bash -O $'\xff'; echo $?", b"2\n", b"bash: line 0: \xff: invalid shell option name\n", 0),
		("O-ff/C.UTF-8", br"LC_ALL=C.UTF-8 bash -O $'\xff'; echo $?", b"2\n", b"bash: line 0: \xff: invalid shell option name\n", 0),
	];
	let controls: &[Row] = &[
		("l-01/C", br"LC_ALL=C bash $'-\x01'; echo $?", b"2\n", b"bash: -\x01: invalid option\nUsage:\tbash [GNU long option] [option] ...\n\tbash [GNU long option] [option] script-file ...\nGNU long options:\n\t--debug\n\t--debugger\n\t--dump-po-strings\n\t--dump-strings\n\t--help\n\t--init-file\n\t--login\n\t--noediting\n\t--noprofile\n\t--norc\n\t--posix\n\t--pretty-print\n\t--rcfile\n\t--restricted\n\t--verbose\n\t--version\nShell options:\n\t-ilrsD or -c command or -O shopt_option\t\t(invocation only)\n\t-abefhkmnptuvxBCEHPT or -o option\n", 0),
		("l-01/C.UTF-8", br"LC_ALL=C.UTF-8 bash $'-\x01'; echo $?", b"2\n", b"bash: -\x01: invalid option\nUsage:\tbash [GNU long option] [option] ...\n\tbash [GNU long option] [option] script-file ...\nGNU long options:\n\t--debug\n\t--debugger\n\t--dump-po-strings\n\t--dump-strings\n\t--help\n\t--init-file\n\t--login\n\t--noediting\n\t--noprofile\n\t--norc\n\t--posix\n\t--pretty-print\n\t--rcfile\n\t--restricted\n\t--verbose\n\t--version\nShell options:\n\t-ilrsD or -c command or -O shopt_option\t\t(invocation only)\n\t-abefhkmnptuvxBCEHPT or -o option\n", 0),
		("long-01/C", br"LC_ALL=C bash $'--a\x01'; echo $?", b"2\n", b"bash: --a\x01: invalid option\nUsage:\tbash [GNU long option] [option] ...\n\tbash [GNU long option] [option] script-file ...\nGNU long options:\n\t--debug\n\t--debugger\n\t--dump-po-strings\n\t--dump-strings\n\t--help\n\t--init-file\n\t--login\n\t--noediting\n\t--noprofile\n\t--norc\n\t--posix\n\t--pretty-print\n\t--rcfile\n\t--restricted\n\t--verbose\n\t--version\nShell options:\n\t-ilrsD or -c command or -O shopt_option\t\t(invocation only)\n\t-abefhkmnptuvxBCEHPT or -o option\n", 0),
		("long-01/C.UTF-8", br"LC_ALL=C.UTF-8 bash $'--a\x01'; echo $?", b"2\n", b"bash: --a\x01: invalid option\nUsage:\tbash [GNU long option] [option] ...\n\tbash [GNU long option] [option] script-file ...\nGNU long options:\n\t--debug\n\t--debugger\n\t--dump-po-strings\n\t--dump-strings\n\t--help\n\t--init-file\n\t--login\n\t--noediting\n\t--noprofile\n\t--norc\n\t--posix\n\t--pretty-print\n\t--rcfile\n\t--restricted\n\t--verbose\n\t--version\nShell options:\n\t-ilrsD or -c command or -O shopt_option\t\t(invocation only)\n\t-abefhkmnptuvxBCEHPT or -o option\n", 0),
		("o-01/C", br"LC_ALL=C bash -o $'a\x01b'; echo $?", b"2\n", b"bash: line 0: bash: a\x01b: invalid option name\n", 0),
		("o-01/C.UTF-8", br"LC_ALL=C.UTF-8 bash -o $'a\x01b'; echo $?", b"2\n", b"bash: line 0: bash: a\x01b: invalid option name\n", 0),
		("O-x01/C", br"LC_ALL=C bash -O $'a\x01'; echo $?", b"2\n", b"bash: line 0: a\x01: invalid shell option name\n", 0),
		("O-x01/C.UTF-8", br"LC_ALL=C.UTF-8 bash -O $'a\x01'; echo $?", b"2\n", b"bash: line 0: a\x01: invalid shell option name\n", 0),
		("c-missing/C", br"LC_ALL=C bash -c; echo $?", b"2\n", b"bash: -c: option requires an argument\n", 0),
		("c-missing/C.UTF-8", br"LC_ALL=C.UTF-8 bash -c; echo $?", b"2\n", b"bash: -c: option requires an argument\n", 0),
		("u8/C", br"LC_ALL=C bash -o $'\xc3\xa9'; echo $?", b"2\n", b"bash: line 0: bash: \xc3\xa9: invalid option name\n", 0),
		("u8/C.UTF-8", br"LC_ALL=C.UTF-8 bash -o $'\xc3\xa9'; echo $?", b"2\n", b"bash: line 0: bash: \xc3\xa9: invalid option name\n", 0),
	];
	check(ModeId::Bash, "bash", rows, controls);
}

/// zsh `bad option: -%c` and other `%c` messages of the option table and
/// of `compctl`, `getopts` and `ZFTP_PREFS`: the letter is a C `char`
/// (the byte itself, not `Meta`), so a byte above 0x7f is negative to
/// `wcs_nicechar`: `^` and the byte less 0xc0 from 0xc0 up (`^?` for
/// 0xff), `\M-` and `nicechar` of the byte plus 0x40 below, that byte raw
/// with `PRINT_EIGHT_BIT`; `^A` for a control character. The locale does
/// not matter.
#[test]
fn zsh_option_letters_show_as_signed_chars() {
	let rows: &[Row] = &[
		("zs-print-ff/C", br"LC_ALL=C; print -$'\xff'", b"", b"zsh:print:1: bad option: -^?\n", 1),
		("zs-print-c3/C", br"LC_ALL=C; print -$'\xc3'", b"", b"zsh:print:1: bad option: -^\x03\n", 1),
		("zs-print-a0/C", br"LC_ALL=C; print -$'\xa0'", b"", b"zsh:print:1: bad option: -\\M-`\n", 1),
		("zs-print-85/C", br"LC_ALL=C; print -$'\x85'", b"", b"zsh:print:1: bad option: -\\M-E\n", 1),
		("zs-print-83/C", br"LC_ALL=C; print -$'\x83'", b"", b"zsh:print:1: bad option: -\\M-C\n", 1),
		("zs-print-e9/C", br"LC_ALL=C; print -$'\xe9'", b"", b"zsh:print:1: bad option: -^)\n", 1),
		("zs-print-01/C", br"LC_ALL=C; print -$'\x01'", b"", b"zsh:print:1: bad option: -^A\n", 1),
		(
			"zs-print-ff/u8mb",
			br"LC_ALL=C.UTF-8; print -$'\xff'",
			b"",
			b"zsh:print:1: bad option: -^?\n",
			1,
		),
		(
			"zs-print-85/p8",
			br"LC_ALL=C; setopt printeightbit; print -$'\x85'",
			b"",
			b"zsh:print:1: bad option: -\xc5\n",
			1,
		),
		("zs-set-ff/C", br"LC_ALL=C; set -$'\xff'", b"", b"zsh:set:1: bad option: -^?\n", 1),
		("zs-set-c3/C", br"LC_ALL=C; set -$'\xc3'", b"", b"zsh:set:1: bad option: -^\x03\n", 1),
		("zs-set-a0/C", br"LC_ALL=C; set -$'\xa0'", b"", b"zsh:set:1: bad option: -\\M-`\n", 1),
		("zs-set-85/C", br"LC_ALL=C; set -$'\x85'", b"", b"zsh:set:1: bad option: -\\M-E\n", 1),
		("zs-set-83/C", br"LC_ALL=C; set -$'\x83'", b"", b"zsh:set:1: bad option: -\\M-C\n", 1),
		("zs-set-e9/C", br"LC_ALL=C; set -$'\xe9'", b"", b"zsh:set:1: bad option: -^)\n", 1),
		("zs-set-01/C", br"LC_ALL=C; set -$'\x01'", b"", b"zsh:set:1: bad option: -^A\n", 1),
		("zs-set-ff/u8mb", br"LC_ALL=C.UTF-8; set -$'\xff'", b"", b"zsh:set:1: bad option: -^?\n", 1),
		(
			"zs-set-85/p8",
			br"LC_ALL=C; setopt printeightbit; set -$'\x85'",
			b"",
			b"zsh:set:1: bad option: -\xc5\n",
			1,
		),
		("zs-setopt-ff/C", br"LC_ALL=C; setopt -$'\xff'", b"", b"zsh:setopt:1: bad option: -^?\n", 1),
		(
			"zs-setopt-c3/C",
			br"LC_ALL=C; setopt -$'\xc3'",
			b"",
			b"zsh:setopt:1: bad option: -^\x03\n",
			1,
		),
		(
			"zs-setopt-a0/C",
			br"LC_ALL=C; setopt -$'\xa0'",
			b"",
			b"zsh:setopt:1: bad option: -\\M-`\n",
			1,
		),
		(
			"zs-setopt-85/C",
			br"LC_ALL=C; setopt -$'\x85'",
			b"",
			b"zsh:setopt:1: bad option: -\\M-E\n",
			1,
		),
		(
			"zs-setopt-83/C",
			br"LC_ALL=C; setopt -$'\x83'",
			b"",
			b"zsh:setopt:1: bad option: -\\M-C\n",
			1,
		),
		("zs-setopt-e9/C", br"LC_ALL=C; setopt -$'\xe9'", b"", b"zsh:setopt:1: bad option: -^)\n", 1),
		("zs-setopt-01/C", br"LC_ALL=C; setopt -$'\x01'", b"", b"zsh:setopt:1: bad option: -^A\n", 1),
		(
			"zs-setopt-ff/u8mb",
			br"LC_ALL=C.UTF-8; setopt -$'\xff'",
			b"",
			b"zsh:setopt:1: bad option: -^?\n",
			1,
		),
		(
			"zs-setopt-85/p8",
			br"LC_ALL=C; setopt printeightbit; setopt -$'\x85'",
			b"",
			b"zsh:setopt:1: bad option: -\xc5\n",
			1,
		),
		(
			"zs-unsetopt-ff/C",
			br"LC_ALL=C; unsetopt -$'\xff'",
			b"",
			b"zsh:unsetopt:1: bad option: -^?\n",
			1,
		),
		(
			"zs-unsetopt-c3/C",
			br"LC_ALL=C; unsetopt -$'\xc3'",
			b"",
			b"zsh:unsetopt:1: bad option: -^\x03\n",
			1,
		),
		(
			"zs-unsetopt-a0/C",
			br"LC_ALL=C; unsetopt -$'\xa0'",
			b"",
			b"zsh:unsetopt:1: bad option: -\\M-`\n",
			1,
		),
		(
			"zs-unsetopt-85/C",
			br"LC_ALL=C; unsetopt -$'\x85'",
			b"",
			b"zsh:unsetopt:1: bad option: -\\M-E\n",
			1,
		),
		(
			"zs-unsetopt-83/C",
			br"LC_ALL=C; unsetopt -$'\x83'",
			b"",
			b"zsh:unsetopt:1: bad option: -\\M-C\n",
			1,
		),
		(
			"zs-unsetopt-e9/C",
			br"LC_ALL=C; unsetopt -$'\xe9'",
			b"",
			b"zsh:unsetopt:1: bad option: -^)\n",
			1,
		),
		(
			"zs-unsetopt-01/C",
			br"LC_ALL=C; unsetopt -$'\x01'",
			b"",
			b"zsh:unsetopt:1: bad option: -^A\n",
			1,
		),
		(
			"zs-unsetopt-ff/u8mb",
			br"LC_ALL=C.UTF-8; unsetopt -$'\xff'",
			b"",
			b"zsh:unsetopt:1: bad option: -^?\n",
			1,
		),
		(
			"zs-unsetopt-85/p8",
			br"LC_ALL=C; setopt printeightbit; unsetopt -$'\x85'",
			b"",
			b"zsh:unsetopt:1: bad option: -\xc5\n",
			1,
		),
		(
			"zs-emulate-ff/C",
			br"LC_ALL=C; emulate -$'\xff'",
			b"",
			b"zsh:emulate:1: bad option: -^?\n",
			1,
		),
		(
			"zs-emulate-c3/C",
			br"LC_ALL=C; emulate -$'\xc3'",
			b"",
			b"zsh:emulate:1: bad option: -^\x03\n",
			1,
		),
		(
			"zs-emulate-a0/C",
			br"LC_ALL=C; emulate -$'\xa0'",
			b"",
			b"zsh:emulate:1: bad option: -\\M-`\n",
			1,
		),
		(
			"zs-emulate-85/C",
			br"LC_ALL=C; emulate -$'\x85'",
			b"",
			b"zsh:emulate:1: bad option: -\\M-E\n",
			1,
		),
		(
			"zs-emulate-83/C",
			br"LC_ALL=C; emulate -$'\x83'",
			b"",
			b"zsh:emulate:1: bad option: -\\M-C\n",
			1,
		),
		(
			"zs-emulate-e9/C",
			br"LC_ALL=C; emulate -$'\xe9'",
			b"",
			b"zsh:emulate:1: bad option: -^)\n",
			1,
		),
		(
			"zs-emulate-01/C",
			br"LC_ALL=C; emulate -$'\x01'",
			b"",
			b"zsh:emulate:1: bad option: -^A\n",
			1,
		),
		(
			"zs-emulate-ff/u8mb",
			br"LC_ALL=C.UTF-8; emulate -$'\xff'",
			b"",
			b"zsh:emulate:1: bad option: -^?\n",
			1,
		),
		(
			"zs-emulate-85/p8",
			br"LC_ALL=C; setopt printeightbit; emulate -$'\x85'",
			b"",
			b"zsh:emulate:1: bad option: -\xc5\n",
			1,
		),
		("zs-getopts-ff/C", br"LC_ALL=C; getopts a o -$'\xff'", b"", b"zsh:1: bad option: -^?\n", 0),
		(
			"zs-getopts-c3/C",
			br"LC_ALL=C; getopts a o -$'\xc3'",
			b"",
			b"zsh:1: bad option: -^\x03\n",
			0,
		),
		(
			"zs-getopts-a0/C",
			br"LC_ALL=C; getopts a o -$'\xa0'",
			b"",
			b"zsh:1: bad option: -\\M-`\n",
			0,
		),
		(
			"zs-getopts-85/C",
			br"LC_ALL=C; getopts a o -$'\x85'",
			b"",
			b"zsh:1: bad option: -\\M-E\n",
			0,
		),
		(
			"zs-getopts-83/C",
			br"LC_ALL=C; getopts a o -$'\x83'",
			b"",
			b"zsh:1: bad option: -\\M-C\n",
			0,
		),
		("zs-getopts-e9/C", br"LC_ALL=C; getopts a o -$'\xe9'", b"", b"zsh:1: bad option: -^)\n", 0),
		("zs-getopts-01/C", br"LC_ALL=C; getopts a o -$'\x01'", b"", b"zsh:1: bad option: -^A\n", 0),
		(
			"zs-getopts-ff/u8mb",
			br"LC_ALL=C.UTF-8; getopts a o -$'\xff'",
			b"",
			b"zsh:1: bad option: -^?\n",
			0,
		),
		(
			"zs-getopts-85/p8",
			br"LC_ALL=C; setopt printeightbit; getopts a o -$'\x85'",
			b"",
			b"zsh:1: bad option: -\xc5\n",
			0,
		),
		(
			"zs-getopts-plus-ff/C",
			br"LC_ALL=C; getopts a o +$'\xff'",
			b"",
			b"zsh:1: bad option: +^?\n",
			0,
		),
		(
			"zs-getopts-plus-c3/C",
			br"LC_ALL=C; getopts a o +$'\xc3'",
			b"",
			b"zsh:1: bad option: +^\x03\n",
			0,
		),
		(
			"zs-getopts-plus-a0/C",
			br"LC_ALL=C; getopts a o +$'\xa0'",
			b"",
			b"zsh:1: bad option: +\\M-`\n",
			0,
		),
		(
			"zs-getopts-plus-85/C",
			br"LC_ALL=C; getopts a o +$'\x85'",
			b"",
			b"zsh:1: bad option: +\\M-E\n",
			0,
		),
		(
			"zs-getopts-plus-83/C",
			br"LC_ALL=C; getopts a o +$'\x83'",
			b"",
			b"zsh:1: bad option: +\\M-C\n",
			0,
		),
		(
			"zs-getopts-plus-e9/C",
			br"LC_ALL=C; getopts a o +$'\xe9'",
			b"",
			b"zsh:1: bad option: +^)\n",
			0,
		),
		(
			"zs-getopts-plus-01/C",
			br"LC_ALL=C; getopts a o +$'\x01'",
			b"",
			b"zsh:1: bad option: +^A\n",
			0,
		),
		(
			"zs-getopts-plus-ff/u8mb",
			br"LC_ALL=C.UTF-8; getopts a o +$'\xff'",
			b"",
			b"zsh:1: bad option: +^?\n",
			0,
		),
		(
			"zs-getopts-plus-85/p8",
			br"LC_ALL=C; setopt printeightbit; getopts a o +$'\x85'",
			b"",
			b"zsh:1: bad option: +\xc5\n",
			0,
		),
		("zs-ulimit-ff/C", br"LC_ALL=C; ulimit -$'\xff'", b"", b"zsh:ulimit:1: bad option: -^?\n", 1),
		(
			"zs-ulimit-c3/C",
			br"LC_ALL=C; ulimit -$'\xc3'",
			b"",
			b"zsh:ulimit:1: bad option: -^\x03\n",
			1,
		),
		(
			"zs-ulimit-a0/C",
			br"LC_ALL=C; ulimit -$'\xa0'",
			b"",
			b"zsh:ulimit:1: bad option: -\\M-`\n",
			1,
		),
		(
			"zs-ulimit-85/C",
			br"LC_ALL=C; ulimit -$'\x85'",
			b"",
			b"zsh:ulimit:1: bad option: -\\M-E\n",
			1,
		),
		(
			"zs-ulimit-83/C",
			br"LC_ALL=C; ulimit -$'\x83'",
			b"",
			b"zsh:ulimit:1: bad option: -\\M-C\n",
			1,
		),
		("zs-ulimit-e9/C", br"LC_ALL=C; ulimit -$'\xe9'", b"", b"zsh:ulimit:1: bad option: -^)\n", 1),
		("zs-ulimit-01/C", br"LC_ALL=C; ulimit -$'\x01'", b"", b"zsh:ulimit:1: bad option: -^A\n", 1),
		(
			"zs-ulimit-ff/u8mb",
			br"LC_ALL=C.UTF-8; ulimit -$'\xff'",
			b"",
			b"zsh:ulimit:1: bad option: -^?\n",
			1,
		),
		(
			"zs-ulimit-85/p8",
			br"LC_ALL=C; setopt printeightbit; ulimit -$'\x85'",
			b"",
			b"zsh:ulimit:1: bad option: -\xc5\n",
			1,
		),
		(
			"zs-compctl-ff/C",
			br"LC_ALL=C; zmodload zsh/compctl; compctl -$'\xff' x",
			b"",
			b"zsh:compctl:1: bad option: -^?\n",
			1,
		),
		(
			"zs-compctl-c3/C",
			br"LC_ALL=C; zmodload zsh/compctl; compctl -$'\xc3' x",
			b"",
			b"zsh:compctl:1: bad option: -^\x03\n",
			1,
		),
		(
			"zs-compctl-a0/C",
			br"LC_ALL=C; zmodload zsh/compctl; compctl -$'\xa0' x",
			b"",
			b"zsh:compctl:1: bad option: -\\M-`\n",
			1,
		),
		(
			"zs-compctl-85/C",
			br"LC_ALL=C; zmodload zsh/compctl; compctl -$'\x85' x",
			b"",
			b"zsh:compctl:1: bad option: -\\M-E\n",
			1,
		),
		(
			"zs-compctl-83/C",
			br"LC_ALL=C; zmodload zsh/compctl; compctl -$'\x83' x",
			b"",
			b"zsh:compctl:1: bad option: -\\M-C\n",
			1,
		),
		(
			"zs-compctl-e9/C",
			br"LC_ALL=C; zmodload zsh/compctl; compctl -$'\xe9' x",
			b"",
			b"zsh:compctl:1: bad option: -^)\n",
			1,
		),
		(
			"zs-compctl-01/C",
			br"LC_ALL=C; zmodload zsh/compctl; compctl -$'\x01' x",
			b"",
			b"zsh:compctl:1: bad option: -^A\n",
			1,
		),
		(
			"zs-compctl-ff/u8mb",
			br"LC_ALL=C.UTF-8; zmodload zsh/compctl; compctl -$'\xff' x",
			b"",
			b"zsh:compctl:1: bad option: -^?\n",
			1,
		),
		(
			"zs-compctl-85/p8",
			br"LC_ALL=C; setopt printeightbit; zmodload zsh/compctl; compctl -$'\x85' x",
			b"",
			b"zsh:compctl:1: bad option: -\xc5\n",
			1,
		),
		(
			"zs-zftp-prefs-ff/C",
			br"LC_ALL=C; zmodload zsh/zftp; ZFTP_PREFS=$'\xff'; zftp test",
			b"",
			b"zsh:zftp:1: preference ^? not recognized\n",
			1,
		),
		(
			"zs-zftp-prefs-c3/C",
			br"LC_ALL=C; zmodload zsh/zftp; ZFTP_PREFS=$'\xc3'; zftp test",
			b"",
			b"zsh:zftp:1: preference ^\x03 not recognized\n",
			1,
		),
		(
			"zs-zftp-prefs-a0/C",
			br"LC_ALL=C; zmodload zsh/zftp; ZFTP_PREFS=$'\xa0'; zftp test",
			b"",
			b"zsh:zftp:1: preference \\M-` not recognized\n",
			1,
		),
		(
			"zs-zftp-prefs-85/C",
			br"LC_ALL=C; zmodload zsh/zftp; ZFTP_PREFS=$'\x85'; zftp test",
			b"",
			b"zsh:zftp:1: preference \\M-E not recognized\n",
			1,
		),
		(
			"zs-zftp-prefs-83/C",
			br"LC_ALL=C; zmodload zsh/zftp; ZFTP_PREFS=$'\x83'; zftp test",
			b"",
			b"zsh:zftp:1: preference \\M-C not recognized\n",
			1,
		),
		(
			"zs-zftp-prefs-e9/C",
			br"LC_ALL=C; zmodload zsh/zftp; ZFTP_PREFS=$'\xe9'; zftp test",
			b"",
			b"zsh:zftp:1: preference ^) not recognized\n",
			1,
		),
		(
			"zs-zftp-prefs-01/C",
			br"LC_ALL=C; zmodload zsh/zftp; ZFTP_PREFS=$'\x01'; zftp test",
			b"",
			b"zsh:zftp:1: preference ^A not recognized\n",
			1,
		),
		(
			"zs-zftp-prefs-ff/u8mb",
			br"LC_ALL=C.UTF-8; zmodload zsh/zftp; ZFTP_PREFS=$'\xff'; zftp test",
			b"",
			b"zsh:zftp:1: preference ^? not recognized\n",
			1,
		),
		(
			"zs-zftp-prefs-85/p8",
			br"LC_ALL=C; setopt printeightbit; zmodload zsh/zftp; ZFTP_PREFS=$'\x85'; zftp test",
			b"",
			b"zsh:zftp:1: preference \xc5 not recognized\n",
			1,
		),
		("zs-read-ff/C", br"LC_ALL=C; read -$'\xff' x", b"", b"zsh:read:1: bad option: -^?\n", 1),
		("zs-read-c3/C", br"LC_ALL=C; read -$'\xc3' x", b"", b"zsh:read:1: bad option: -^\x03\n", 1),
		("zs-read-a0/C", br"LC_ALL=C; read -$'\xa0' x", b"", b"zsh:read:1: bad option: -\\M-`\n", 1),
		("zs-read-85/C", br"LC_ALL=C; read -$'\x85' x", b"", b"zsh:read:1: bad option: -\\M-E\n", 1),
		("zs-read-83/C", br"LC_ALL=C; read -$'\x83' x", b"", b"zsh:read:1: bad option: -\\M-C\n", 1),
		("zs-read-e9/C", br"LC_ALL=C; read -$'\xe9' x", b"", b"zsh:read:1: bad option: -^)\n", 1),
		("zs-read-01/C", br"LC_ALL=C; read -$'\x01' x", b"", b"zsh:read:1: bad option: -^A\n", 1),
		(
			"zs-read-ff/u8mb",
			br"LC_ALL=C.UTF-8; read -$'\xff' x",
			b"",
			b"zsh:read:1: bad option: -^?\n",
			1,
		),
		(
			"zs-read-85/p8",
			br"LC_ALL=C; setopt printeightbit; read -$'\x85' x",
			b"",
			b"zsh:read:1: bad option: -\xc5\n",
			1,
		),
		(
			"zs-typeset-ff/C",
			br"LC_ALL=C; typeset -$'\xff' x",
			b"",
			b"zsh:typeset:1: bad option: -^?\n",
			1,
		),
		(
			"zs-typeset-c3/C",
			br"LC_ALL=C; typeset -$'\xc3' x",
			b"",
			b"zsh:typeset:1: bad option: -^\x03\n",
			1,
		),
		(
			"zs-typeset-a0/C",
			br"LC_ALL=C; typeset -$'\xa0' x",
			b"",
			b"zsh:typeset:1: bad option: -\\M-`\n",
			1,
		),
		(
			"zs-typeset-85/C",
			br"LC_ALL=C; typeset -$'\x85' x",
			b"",
			b"zsh:typeset:1: bad option: -\\M-E\n",
			1,
		),
		(
			"zs-typeset-83/C",
			br"LC_ALL=C; typeset -$'\x83' x",
			b"",
			b"zsh:typeset:1: bad option: -\\M-C\n",
			1,
		),
		(
			"zs-typeset-e9/C",
			br"LC_ALL=C; typeset -$'\xe9' x",
			b"",
			b"zsh:typeset:1: bad option: -^)\n",
			1,
		),
		(
			"zs-typeset-01/C",
			br"LC_ALL=C; typeset -$'\x01' x",
			b"",
			b"zsh:typeset:1: bad option: -^A\n",
			1,
		),
		(
			"zs-typeset-ff/u8mb",
			br"LC_ALL=C.UTF-8; typeset -$'\xff' x",
			b"",
			b"zsh:typeset:1: bad option: -^?\n",
			1,
		),
		(
			"zs-typeset-85/p8",
			br"LC_ALL=C; setopt printeightbit; typeset -$'\x85' x",
			b"",
			b"zsh:typeset:1: bad option: -\xc5\n",
			1,
		),
		(
			"zs-bindkey-ff/C",
			br"LC_ALL=C; bindkey -$'\xff'",
			b"",
			b"zsh:bindkey:1: bad option: -^?\n",
			1,
		),
		(
			"zs-bindkey-c3/C",
			br"LC_ALL=C; bindkey -$'\xc3'",
			b"",
			b"zsh:bindkey:1: bad option: -^\x03\n",
			1,
		),
		(
			"zs-bindkey-a0/C",
			br"LC_ALL=C; bindkey -$'\xa0'",
			b"",
			b"zsh:bindkey:1: bad option: -\\M-`\n",
			1,
		),
		(
			"zs-bindkey-85/C",
			br"LC_ALL=C; bindkey -$'\x85'",
			b"",
			b"zsh:bindkey:1: bad option: -\\M-E\n",
			1,
		),
		(
			"zs-bindkey-83/C",
			br"LC_ALL=C; bindkey -$'\x83'",
			b"",
			b"zsh:bindkey:1: bad option: -\\M-C\n",
			1,
		),
		(
			"zs-bindkey-e9/C",
			br"LC_ALL=C; bindkey -$'\xe9'",
			b"",
			b"zsh:bindkey:1: bad option: -^)\n",
			1,
		),
		(
			"zs-bindkey-01/C",
			br"LC_ALL=C; bindkey -$'\x01'",
			b"",
			b"zsh:bindkey:1: bad option: -^A\n",
			1,
		),
		(
			"zs-bindkey-ff/u8mb",
			br"LC_ALL=C.UTF-8; bindkey -$'\xff'",
			b"",
			b"zsh:bindkey:1: bad option: -^?\n",
			1,
		),
		(
			"zs-bindkey-85/p8",
			br"LC_ALL=C; setopt printeightbit; bindkey -$'\x85'",
			b"",
			b"zsh:bindkey:1: bad option: -\xc5\n",
			1,
		),
		("zs-fc-ff/C", br"LC_ALL=C; fc -$'\xff'", b"", b"zsh:fc:1: bad option: -^?\n", 1),
		("zs-fc-c3/C", br"LC_ALL=C; fc -$'\xc3'", b"", b"zsh:fc:1: bad option: -^\x03\n", 1),
		("zs-fc-a0/C", br"LC_ALL=C; fc -$'\xa0'", b"", b"zsh:fc:1: bad option: -\\M-`\n", 1),
		("zs-fc-85/C", br"LC_ALL=C; fc -$'\x85'", b"", b"zsh:fc:1: bad option: -\\M-E\n", 1),
		("zs-fc-83/C", br"LC_ALL=C; fc -$'\x83'", b"", b"zsh:fc:1: bad option: -\\M-C\n", 1),
		("zs-fc-e9/C", br"LC_ALL=C; fc -$'\xe9'", b"", b"zsh:fc:1: bad option: -^)\n", 1),
		("zs-fc-01/C", br"LC_ALL=C; fc -$'\x01'", b"", b"zsh:fc:1: bad option: -^A\n", 1),
		("zs-fc-ff/u8mb", br"LC_ALL=C.UTF-8; fc -$'\xff'", b"", b"zsh:fc:1: bad option: -^?\n", 1),
		(
			"zs-fc-85/p8",
			br"LC_ALL=C; setopt printeightbit; fc -$'\x85'",
			b"",
			b"zsh:fc:1: bad option: -\xc5\n",
			1,
		),
		("zs-hash-ff/C", br"LC_ALL=C; hash -$'\xff'", b"", b"zsh:hash:1: bad option: -^?\n", 1),
		("zs-hash-c3/C", br"LC_ALL=C; hash -$'\xc3'", b"", b"zsh:hash:1: bad option: -^\x03\n", 1),
		("zs-hash-a0/C", br"LC_ALL=C; hash -$'\xa0'", b"", b"zsh:hash:1: bad option: -\\M-`\n", 1),
		("zs-hash-85/C", br"LC_ALL=C; hash -$'\x85'", b"", b"zsh:hash:1: bad option: -\\M-E\n", 1),
		("zs-hash-83/C", br"LC_ALL=C; hash -$'\x83'", b"", b"zsh:hash:1: bad option: -\\M-C\n", 1),
		("zs-hash-e9/C", br"LC_ALL=C; hash -$'\xe9'", b"", b"zsh:hash:1: bad option: -^)\n", 1),
		("zs-hash-01/C", br"LC_ALL=C; hash -$'\x01'", b"", b"zsh:hash:1: bad option: -^A\n", 1),
		(
			"zs-hash-ff/u8mb",
			br"LC_ALL=C.UTF-8; hash -$'\xff'",
			b"",
			b"zsh:hash:1: bad option: -^?\n",
			1,
		),
		(
			"zs-hash-85/p8",
			br"LC_ALL=C; setopt printeightbit; hash -$'\x85'",
			b"",
			b"zsh:hash:1: bad option: -\xc5\n",
			1,
		),
		(
			"zc-print-c3/u8mb",
			br"LC_ALL=C.UTF-8; print -$'\xc3'",
			b"",
			b"zsh:print:1: bad option: -^\x03\n",
			1,
		),
		(
			"zc-print-a0/u8mb",
			br"LC_ALL=C.UTF-8; print -$'\xa0'",
			b"",
			b"zsh:print:1: bad option: -\\M-`\n",
			1,
		),
		(
			"zc-print-85/u8mb",
			br"LC_ALL=C.UTF-8; print -$'\x85'",
			b"",
			b"zsh:print:1: bad option: -\\M-E\n",
			1,
		),
		(
			"zc-print-p8/u8mb",
			br"LC_ALL=C.UTF-8; setopt printeightbit; print -$'\x85'",
			b"",
			b"zsh:print:1: bad option: -\xc5\n",
			1,
		),
		(
			"zc-print-01/u8mb",
			br"LC_ALL=C.UTF-8; print -$'\x01'",
			b"",
			b"zsh:print:1: bad option: -^A\n",
			1,
		),
		(
			"zc-getopts/C",
			br"LC_ALL=C; getopts a o -$'\xff'; print $o",
			b"?\n",
			b"zsh:1: bad option: -^?\n",
			0,
		),
		(
			"zc-getopts/u8mb",
			br"LC_ALL=C.UTF-8; getopts a o -$'\xff'; print $o",
			b"?\n",
			b"zsh:1: bad option: -^?\n",
			0,
		),
		(
			"zu-compctl-a0/u8mb",
			br"LC_ALL=C.UTF-8; zmodload zsh/compctl; compctl -$'\xa0' x",
			b"",
			b"zsh:compctl:1: bad option: -\\M-`\n",
			1,
		),
		(
			"zu-compctl-p8-85/u8mb",
			br"LC_ALL=C.UTF-8; setopt printeightbit; zmodload zsh/compctl; compctl -$'\x85' x",
			b"",
			b"zsh:compctl:1: bad option: -\xc5\n",
			1,
		),
	];
	let controls: &[Row] = &[
		("zk-print-25/C", br"LC_ALL=C; print -$'\x25'", b"", b"zsh:print:1: bad option: -%\n", 1),
		("zk-print-5f/C", br"LC_ALL=C; print -$'\x5f'", b"", b"zsh:print:1: bad option: -_\n", 1),
		("zk-set-25/C", br"LC_ALL=C; set -$'\x25'", b"", b"zsh:set:1: bad option: -%\n", 1),
		("zk-set-5f/C", br"LC_ALL=C; set -$'\x5f'", b"", b"zsh:set:1: bad option: -_\n", 1),
		("zk-setopt-25/C", br"LC_ALL=C; setopt -$'\x25'", b"", b"zsh:setopt:1: bad option: -%\n", 1),
		("zk-setopt-5f/C", br"LC_ALL=C; setopt -$'\x5f'", b"", b"zsh:setopt:1: bad option: -_\n", 1),
		(
			"zk-unsetopt-25/C",
			br"LC_ALL=C; unsetopt -$'\x25'",
			b"",
			b"zsh:unsetopt:1: bad option: -%\n",
			1,
		),
		(
			"zk-unsetopt-5f/C",
			br"LC_ALL=C; unsetopt -$'\x5f'",
			b"",
			b"zsh:unsetopt:1: bad option: -_\n",
			1,
		),
		(
			"zk-emulate-25/C",
			br"LC_ALL=C; emulate -$'\x25'",
			b"",
			b"zsh:emulate:1: bad option: -%\n",
			1,
		),
		(
			"zk-emulate-5f/C",
			br"LC_ALL=C; emulate -$'\x5f'",
			b"",
			b"zsh:emulate:1: bad option: -_\n",
			1,
		),
		("zk-getopts-25/C", br"LC_ALL=C; getopts a o -$'\x25'", b"", b"zsh:1: bad option: -%\n", 0),
		("zk-getopts-5f/C", br"LC_ALL=C; getopts a o -$'\x5f'", b"", b"zsh:1: bad option: -_\n", 0),
		(
			"zk-getopts-plus-25/C",
			br"LC_ALL=C; getopts a o +$'\x25'",
			b"",
			b"zsh:1: bad option: +%\n",
			0,
		),
		(
			"zk-getopts-plus-5f/C",
			br"LC_ALL=C; getopts a o +$'\x5f'",
			b"",
			b"zsh:1: bad option: +_\n",
			0,
		),
		("zk-ulimit-25/C", br"LC_ALL=C; ulimit -$'\x25'", b"", b"zsh:ulimit:1: bad option: -%\n", 1),
		("zk-ulimit-5f/C", br"LC_ALL=C; ulimit -$'\x5f'", b"", b"zsh:ulimit:1: bad option: -_\n", 1),
		(
			"zk-compctl-25/C",
			br"LC_ALL=C; zmodload zsh/compctl; compctl -$'\x25' x",
			b"",
			b"zsh:compctl:1: bad option: -%\n",
			1,
		),
		(
			"zk-compctl-5f/C",
			br"LC_ALL=C; zmodload zsh/compctl; compctl -$'\x5f' x",
			b"",
			b"zsh:compctl:1: bad option: -_\n",
			1,
		),
		(
			"zk-zftp-prefs-25/C",
			br"LC_ALL=C; zmodload zsh/zftp; ZFTP_PREFS=$'\x25'; zftp test",
			b"",
			b"zsh:zftp:1: preference % not recognized\n",
			1,
		),
		(
			"zk-zftp-prefs-5f/C",
			br"LC_ALL=C; zmodload zsh/zftp; ZFTP_PREFS=$'\x5f'; zftp test",
			b"",
			b"zsh:zftp:1: preference _ not recognized\n",
			1,
		),
		("zk-read-25/C", br"LC_ALL=C; read -$'\x25' x", b"", b"", 1),
		("zk-read-5f/C", br"LC_ALL=C; read -$'\x5f' x", b"", b"zsh:read:1: bad option: -_\n", 1),
		("zk-typeset-25/C", br"LC_ALL=C; typeset -$'\x25' x", b"", b"", 0),
		(
			"zk-typeset-5f/C",
			br"LC_ALL=C; typeset -$'\x5f' x",
			b"",
			b"zsh:typeset:1: bad option: -_\n",
			1,
		),
		(
			"zk-bindkey-25/C",
			br"LC_ALL=C; bindkey -$'\x25'",
			b"",
			b"zsh:bindkey:1: bad option: -%\n",
			1,
		),
		(
			"zk-bindkey-5f/C",
			br"LC_ALL=C; bindkey -$'\x5f'",
			b"",
			b"zsh:bindkey:1: bad option: -_\n",
			1,
		),
		("zk-fc-25/C", br"LC_ALL=C; fc -$'\x25'", b"", b"zsh:fc:1: bad option: -%\n", 1),
		("zk-fc-5f/C", br"LC_ALL=C; fc -$'\x5f'", b"", b"zsh:fc:1: bad option: -_\n", 1),
		("zk-hash-25/C", br"LC_ALL=C; hash -$'\x25'", b"", b"zsh:hash:1: bad option: -%\n", 1),
		("zk-hash-5f/C", br"LC_ALL=C; hash -$'\x5f'", b"", b"zsh:hash:1: bad option: -_\n", 1),
	];
	check(ModeId::Zsh, "zsh", rows, controls);
}

/// zsh builtins that read their own words (`emulate MODE -X`, `sched`,
/// `zstat`, `zparseopts`, `zformat`, `zsystem flock`, `compctl -M`, the
/// `exec` options, `umask`) see a metafied word: for NUL and 0x83 to 0xa2
/// the letter is `Meta` (`\M-C`), `zformat` calls such a word an invalid
/// argument. Other bytes show as for the option table.
#[test]
fn zsh_self_parsed_letters_show_the_metafied_byte() {
	let rows: &[Row] = &[
		(
			"zs-emulate-z-ff/C",
			br"LC_ALL=C; emulate zsh -$'\xff'",
			b"",
			b"zsh:emulate:1: bad option: -^?\n",
			1,
		),
		(
			"zs-emulate-z-c3/C",
			br"LC_ALL=C; emulate zsh -$'\xc3'",
			b"",
			b"zsh:emulate:1: bad option: -^\x03\n",
			1,
		),
		(
			"zs-emulate-z-a0/C",
			br"LC_ALL=C; emulate zsh -$'\xa0'",
			b"",
			b"zsh:emulate:1: bad option: -\\M-C\n",
			1,
		),
		(
			"zs-emulate-z-85/C",
			br"LC_ALL=C; emulate zsh -$'\x85'",
			b"",
			b"zsh:emulate:1: bad option: -\\M-C\n",
			1,
		),
		(
			"zs-emulate-z-83/C",
			br"LC_ALL=C; emulate zsh -$'\x83'",
			b"",
			b"zsh:emulate:1: bad option: -\\M-C\n",
			1,
		),
		(
			"zs-emulate-z-e9/C",
			br"LC_ALL=C; emulate zsh -$'\xe9'",
			b"",
			b"zsh:emulate:1: bad option: -^)\n",
			1,
		),
		(
			"zs-emulate-z-01/C",
			br"LC_ALL=C; emulate zsh -$'\x01'",
			b"",
			b"zsh:emulate:1: bad option: -^A\n",
			1,
		),
		(
			"zs-emulate-z-ff/u8mb",
			br"LC_ALL=C.UTF-8; emulate zsh -$'\xff'",
			b"",
			b"zsh:emulate:1: bad option: -^?\n",
			1,
		),
		(
			"zs-emulate-z-85/p8",
			br"LC_ALL=C; setopt printeightbit; emulate zsh -$'\x85'",
			b"",
			b"zsh:emulate:1: bad option: -\xc3\n",
			1,
		),
		(
			"zs-sched-ff/C",
			br"LC_ALL=C; zmodload zsh/sched; sched -$'\xff'",
			b"",
			b"zsh:sched:1: bad option: -^?\n",
			1,
		),
		(
			"zs-sched-c3/C",
			br"LC_ALL=C; zmodload zsh/sched; sched -$'\xc3'",
			b"",
			b"zsh:sched:1: bad option: -^\x03\n",
			1,
		),
		(
			"zs-sched-a0/C",
			br"LC_ALL=C; zmodload zsh/sched; sched -$'\xa0'",
			b"",
			b"zsh:sched:1: bad option: -\\M-C\n",
			1,
		),
		(
			"zs-sched-85/C",
			br"LC_ALL=C; zmodload zsh/sched; sched -$'\x85'",
			b"",
			b"zsh:sched:1: bad option: -\\M-C\n",
			1,
		),
		(
			"zs-sched-83/C",
			br"LC_ALL=C; zmodload zsh/sched; sched -$'\x83'",
			b"",
			b"zsh:sched:1: bad option: -\\M-C\n",
			1,
		),
		(
			"zs-sched-e9/C",
			br"LC_ALL=C; zmodload zsh/sched; sched -$'\xe9'",
			b"",
			b"zsh:sched:1: bad option: -^)\n",
			1,
		),
		(
			"zs-sched-01/C",
			br"LC_ALL=C; zmodload zsh/sched; sched -$'\x01'",
			b"",
			b"zsh:sched:1: bad option: -^A\n",
			1,
		),
		(
			"zs-sched-ff/u8mb",
			br"LC_ALL=C.UTF-8; zmodload zsh/sched; sched -$'\xff'",
			b"",
			b"zsh:sched:1: bad option: -^?\n",
			1,
		),
		(
			"zs-sched-85/p8",
			br"LC_ALL=C; setopt printeightbit; zmodload zsh/sched; sched -$'\x85'",
			b"",
			b"zsh:sched:1: bad option: -\xc3\n",
			1,
		),
		(
			"zs-zstat-ff/C",
			br"LC_ALL=C; zmodload zsh/stat; zstat -$'\xff' /",
			b"",
			b"zsh:zstat:1: bad option: -^?\n",
			1,
		),
		(
			"zs-zstat-c3/C",
			br"LC_ALL=C; zmodload zsh/stat; zstat -$'\xc3' /",
			b"",
			b"zsh:zstat:1: bad option: -^\x03\n",
			1,
		),
		(
			"zs-zstat-a0/C",
			br"LC_ALL=C; zmodload zsh/stat; zstat -$'\xa0' /",
			b"",
			b"zsh:zstat:1: bad option: -\\M-C\n",
			1,
		),
		(
			"zs-zstat-85/C",
			br"LC_ALL=C; zmodload zsh/stat; zstat -$'\x85' /",
			b"",
			b"zsh:zstat:1: bad option: -\\M-C\n",
			1,
		),
		(
			"zs-zstat-83/C",
			br"LC_ALL=C; zmodload zsh/stat; zstat -$'\x83' /",
			b"",
			b"zsh:zstat:1: bad option: -\\M-C\n",
			1,
		),
		(
			"zs-zstat-e9/C",
			br"LC_ALL=C; zmodload zsh/stat; zstat -$'\xe9' /",
			b"",
			b"zsh:zstat:1: bad option: -^)\n",
			1,
		),
		(
			"zs-zstat-01/C",
			br"LC_ALL=C; zmodload zsh/stat; zstat -$'\x01' /",
			b"",
			b"zsh:zstat:1: bad option: -^A\n",
			1,
		),
		(
			"zs-zstat-ff/u8mb",
			br"LC_ALL=C.UTF-8; zmodload zsh/stat; zstat -$'\xff' /",
			b"",
			b"zsh:zstat:1: bad option: -^?\n",
			1,
		),
		(
			"zs-zstat-85/p8",
			br"LC_ALL=C; setopt printeightbit; zmodload zsh/stat; zstat -$'\x85' /",
			b"",
			b"zsh:zstat:1: bad option: -\xc3\n",
			1,
		),
		(
			"zs-zparseopts-ff/C",
			br"LC_ALL=C; zmodload zsh/zutil; set -- -$'\xff'; zparseopts -F a=x",
			b"",
			b"zsh:zparseopts:1: bad option: -^?\n",
			1,
		),
		(
			"zs-zparseopts-c3/C",
			br"LC_ALL=C; zmodload zsh/zutil; set -- -$'\xc3'; zparseopts -F a=x",
			b"",
			b"zsh:zparseopts:1: bad option: -^\x03\n",
			1,
		),
		(
			"zs-zparseopts-a0/C",
			br"LC_ALL=C; zmodload zsh/zutil; set -- -$'\xa0'; zparseopts -F a=x",
			b"",
			b"zsh:zparseopts:1: bad option: -\\M-C\n",
			1,
		),
		(
			"zs-zparseopts-85/C",
			br"LC_ALL=C; zmodload zsh/zutil; set -- -$'\x85'; zparseopts -F a=x",
			b"",
			b"zsh:zparseopts:1: bad option: -\\M-C\n",
			1,
		),
		(
			"zs-zparseopts-83/C",
			br"LC_ALL=C; zmodload zsh/zutil; set -- -$'\x83'; zparseopts -F a=x",
			b"",
			b"zsh:zparseopts:1: bad option: -\\M-C\n",
			1,
		),
		(
			"zs-zparseopts-e9/C",
			br"LC_ALL=C; zmodload zsh/zutil; set -- -$'\xe9'; zparseopts -F a=x",
			b"",
			b"zsh:zparseopts:1: bad option: -^)\n",
			1,
		),
		(
			"zs-zparseopts-01/C",
			br"LC_ALL=C; zmodload zsh/zutil; set -- -$'\x01'; zparseopts -F a=x",
			b"",
			b"zsh:zparseopts:1: bad option: -^A\n",
			1,
		),
		(
			"zs-zparseopts-ff/u8mb",
			br"LC_ALL=C.UTF-8; zmodload zsh/zutil; set -- -$'\xff'; zparseopts -F a=x",
			b"",
			b"zsh:zparseopts:1: bad option: -^?\n",
			1,
		),
		(
			"zs-zparseopts-85/p8",
			br"LC_ALL=C; setopt printeightbit; zmodload zsh/zutil; set -- -$'\x85'; zparseopts -F a=x",
			b"",
			b"zsh:zparseopts:1: bad option: -\xc3\n",
			1,
		),
		(
			"zs-compctl-M-xff/C",
			br"LC_ALL=C; zmodload zsh/compctl; compctl -M $'\xff:a=b' x",
			b"",
			b"zsh:compctl:1: unknown match specification character `^?'\n",
			1,
		),
		(
			"zs-compctl-M-xc3/C",
			br"LC_ALL=C; zmodload zsh/compctl; compctl -M $'\xc3:a=b' x",
			b"",
			b"zsh:compctl:1: unknown match specification character `^\x03'\n",
			1,
		),
		(
			"zs-compctl-M-xa0/C",
			br"LC_ALL=C; zmodload zsh/compctl; compctl -M $'\xa0:a=b' x",
			b"",
			b"zsh:compctl:1: unknown match specification character `\\M-C'\n",
			1,
		),
		(
			"zs-compctl-M-x85/C",
			br"LC_ALL=C; zmodload zsh/compctl; compctl -M $'\x85:a=b' x",
			b"",
			b"zsh:compctl:1: unknown match specification character `\\M-C'\n",
			1,
		),
		(
			"zs-compctl-M-x83/C",
			br"LC_ALL=C; zmodload zsh/compctl; compctl -M $'\x83:a=b' x",
			b"",
			b"zsh:compctl:1: unknown match specification character `\\M-C'\n",
			1,
		),
		(
			"zs-compctl-M-xe9/C",
			br"LC_ALL=C; zmodload zsh/compctl; compctl -M $'\xe9:a=b' x",
			b"",
			b"zsh:compctl:1: unknown match specification character `^)'\n",
			1,
		),
		(
			"zs-compctl-M-x01/C",
			br"LC_ALL=C; zmodload zsh/compctl; compctl -M $'\x01:a=b' x",
			b"",
			b"zsh:compctl:1: unknown match specification character `^A'\n",
			1,
		),
		(
			"zs-compctl-M-xff/u8mb",
			br"LC_ALL=C.UTF-8; zmodload zsh/compctl; compctl -M $'\xff:a=b' x",
			b"",
			b"zsh:compctl:1: unknown match specification character `^?'\n",
			1,
		),
		(
			"zs-compctl-M-x85/p8",
			br"LC_ALL=C; setopt printeightbit; zmodload zsh/compctl; compctl -M $'\x85:a=b' x",
			b"",
			b"zsh:compctl:1: unknown match specification character `\xc3'\n",
			1,
		),
		(
			"zs-umask-ff/C",
			br"LC_ALL=C; umask a+$'\xff'",
			b"",
			b"zsh:umask:1: bad symbolic mode permission: ^?\n",
			1,
		),
		(
			"zs-umask-c3/C",
			br"LC_ALL=C; umask a+$'\xc3'",
			b"",
			b"zsh:umask:1: bad symbolic mode permission: ^\x03\n",
			1,
		),
		(
			"zs-umask-a0/C",
			br"LC_ALL=C; umask a+$'\xa0'",
			b"",
			b"zsh:umask:1: bad symbolic mode permission: \\M-C\n",
			1,
		),
		(
			"zs-umask-85/C",
			br"LC_ALL=C; umask a+$'\x85'",
			b"",
			b"zsh:umask:1: bad symbolic mode permission: \\M-C\n",
			1,
		),
		(
			"zs-umask-83/C",
			br"LC_ALL=C; umask a+$'\x83'",
			b"",
			b"zsh:umask:1: bad symbolic mode permission: \\M-C\n",
			1,
		),
		(
			"zs-umask-e9/C",
			br"LC_ALL=C; umask a+$'\xe9'",
			b"",
			b"zsh:umask:1: bad symbolic mode permission: ^)\n",
			1,
		),
		(
			"zs-umask-01/C",
			br"LC_ALL=C; umask a+$'\x01'",
			b"",
			b"zsh:umask:1: bad symbolic mode permission: ^A\n",
			1,
		),
		(
			"zs-umask-ff/u8mb",
			br"LC_ALL=C.UTF-8; umask a+$'\xff'",
			b"",
			b"zsh:umask:1: bad symbolic mode permission: ^?\n",
			1,
		),
		(
			"zs-umask-85/p8",
			br"LC_ALL=C; setopt printeightbit; umask a+$'\x85'",
			b"",
			b"zsh:umask:1: bad symbolic mode permission: \xc3\n",
			1,
		),
		(
			"zs-umask-op-ff/C",
			br"LC_ALL=C; umask a$'\xff'r",
			b"",
			b"zsh:umask:1: bad symbolic mode operator: ^?\n",
			1,
		),
		(
			"zs-umask-op-c3/C",
			br"LC_ALL=C; umask a$'\xc3'r",
			b"",
			b"zsh:umask:1: bad symbolic mode operator: ^\x03\n",
			1,
		),
		(
			"zs-umask-op-a0/C",
			br"LC_ALL=C; umask a$'\xa0'r",
			b"",
			b"zsh:umask:1: bad symbolic mode operator: \\M-C\n",
			1,
		),
		(
			"zs-umask-op-85/C",
			br"LC_ALL=C; umask a$'\x85'r",
			b"",
			b"zsh:umask:1: bad symbolic mode operator: \\M-C\n",
			1,
		),
		(
			"zs-umask-op-83/C",
			br"LC_ALL=C; umask a$'\x83'r",
			b"",
			b"zsh:umask:1: bad symbolic mode operator: \\M-C\n",
			1,
		),
		(
			"zs-umask-op-e9/C",
			br"LC_ALL=C; umask a$'\xe9'r",
			b"",
			b"zsh:umask:1: bad symbolic mode operator: ^)\n",
			1,
		),
		(
			"zs-umask-op-01/C",
			br"LC_ALL=C; umask a$'\x01'r",
			b"",
			b"zsh:umask:1: bad symbolic mode operator: ^A\n",
			1,
		),
		(
			"zs-umask-op-ff/u8mb",
			br"LC_ALL=C.UTF-8; umask a$'\xff'r",
			b"",
			b"zsh:umask:1: bad symbolic mode operator: ^?\n",
			1,
		),
		(
			"zs-umask-op-85/p8",
			br"LC_ALL=C; setopt printeightbit; umask a$'\x85'r",
			b"",
			b"zsh:umask:1: bad symbolic mode operator: \xc3\n",
			1,
		),
		(
			"zs-umask-who-ff/C",
			br"LC_ALL=C; umask $'\xff'+r",
			b"",
			b"zsh:umask:1: bad symbolic mode operator: ^?\n",
			1,
		),
		(
			"zs-umask-who-c3/C",
			br"LC_ALL=C; umask $'\xc3'+r",
			b"",
			b"zsh:umask:1: bad symbolic mode operator: ^\x03\n",
			1,
		),
		(
			"zs-umask-who-a0/C",
			br"LC_ALL=C; umask $'\xa0'+r",
			b"",
			b"zsh:umask:1: bad symbolic mode operator: \\M-C\n",
			1,
		),
		(
			"zs-umask-who-85/C",
			br"LC_ALL=C; umask $'\x85'+r",
			b"",
			b"zsh:umask:1: bad symbolic mode operator: \\M-C\n",
			1,
		),
		(
			"zs-umask-who-83/C",
			br"LC_ALL=C; umask $'\x83'+r",
			b"",
			b"zsh:umask:1: bad symbolic mode operator: \\M-C\n",
			1,
		),
		(
			"zs-umask-who-e9/C",
			br"LC_ALL=C; umask $'\xe9'+r",
			b"",
			b"zsh:umask:1: bad symbolic mode operator: ^)\n",
			1,
		),
		(
			"zs-umask-who-01/C",
			br"LC_ALL=C; umask $'\x01'+r",
			b"",
			b"zsh:umask:1: bad symbolic mode operator: ^A\n",
			1,
		),
		(
			"zs-umask-who-ff/u8mb",
			br"LC_ALL=C.UTF-8; umask $'\xff'+r",
			b"",
			b"zsh:umask:1: bad symbolic mode operator: ^?\n",
			1,
		),
		(
			"zs-umask-who-85/p8",
			br"LC_ALL=C; setopt printeightbit; umask $'\x85'+r",
			b"",
			b"zsh:umask:1: bad symbolic mode operator: \xc3\n",
			1,
		),
		("zs-exec-ff/C", br"LC_ALL=C; exec -$'\xff' true", b"", b"zsh:1: unknown exec flag -^?\n", 1),
		(
			"zs-exec-c3/C",
			br"LC_ALL=C; exec -$'\xc3' true",
			b"",
			b"zsh:1: unknown exec flag -^\x03\n",
			1,
		),
		(
			"zs-exec-a0/C",
			br"LC_ALL=C; exec -$'\xa0' true",
			b"",
			b"zsh:1: unknown exec flag -\\M-C\n",
			1,
		),
		(
			"zs-exec-85/C",
			br"LC_ALL=C; exec -$'\x85' true",
			b"",
			b"zsh:1: unknown exec flag -\\M-C\n",
			1,
		),
		(
			"zs-exec-83/C",
			br"LC_ALL=C; exec -$'\x83' true",
			b"",
			b"zsh:1: unknown exec flag -\\M-C\n",
			1,
		),
		("zs-exec-e9/C", br"LC_ALL=C; exec -$'\xe9' true", b"", b"zsh:1: unknown exec flag -^)\n", 1),
		("zs-exec-01/C", br"LC_ALL=C; exec -$'\x01' true", b"", b"zsh:1: unknown exec flag -^A\n", 1),
		(
			"zs-exec-ff/u8mb",
			br"LC_ALL=C.UTF-8; exec -$'\xff' true",
			b"",
			b"zsh:1: unknown exec flag -^?\n",
			1,
		),
		(
			"zs-exec-85/p8",
			br"LC_ALL=C; setopt printeightbit; exec -$'\x85' true",
			b"",
			b"zsh:1: unknown exec flag -\xc3\n",
			1,
		),
		(
			"zs-flock-ff/C",
			br"LC_ALL=C; zmodload zsh/system; zsystem flock -$'\xff' /",
			b"",
			b"zsh:zsystem:1: flock: unknown option: ^?\n",
			1,
		),
		(
			"zs-flock-c3/C",
			br"LC_ALL=C; zmodload zsh/system; zsystem flock -$'\xc3' /",
			b"",
			b"zsh:zsystem:1: flock: unknown option: ^\x03\n",
			1,
		),
		(
			"zs-flock-a0/C",
			br"LC_ALL=C; zmodload zsh/system; zsystem flock -$'\xa0' /",
			b"",
			b"zsh:zsystem:1: flock: unknown option: \\M-C\n",
			1,
		),
		(
			"zs-flock-85/C",
			br"LC_ALL=C; zmodload zsh/system; zsystem flock -$'\x85' /",
			b"",
			b"zsh:zsystem:1: flock: unknown option: \\M-C\n",
			1,
		),
		(
			"zs-flock-83/C",
			br"LC_ALL=C; zmodload zsh/system; zsystem flock -$'\x83' /",
			b"",
			b"zsh:zsystem:1: flock: unknown option: \\M-C\n",
			1,
		),
		(
			"zs-flock-e9/C",
			br"LC_ALL=C; zmodload zsh/system; zsystem flock -$'\xe9' /",
			b"",
			b"zsh:zsystem:1: flock: unknown option: ^)\n",
			1,
		),
		(
			"zs-flock-01/C",
			br"LC_ALL=C; zmodload zsh/system; zsystem flock -$'\x01' /",
			b"",
			b"zsh:zsystem:1: flock: unknown option: ^A\n",
			1,
		),
		(
			"zs-flock-ff/u8mb",
			br"LC_ALL=C.UTF-8; zmodload zsh/system; zsystem flock -$'\xff' /",
			b"",
			b"zsh:zsystem:1: flock: unknown option: ^?\n",
			1,
		),
		(
			"zs-flock-85/p8",
			br"LC_ALL=C; setopt printeightbit; zmodload zsh/system; zsystem flock -$'\x85' /",
			b"",
			b"zsh:zsystem:1: flock: unknown option: \xc3\n",
			1,
		),
		(
			"zk-umask-25/C",
			br"LC_ALL=C; umask a+$'\x25'",
			b"",
			b"zsh:umask:1: bad symbolic mode permission: %\n",
			1,
		),
		(
			"zk-umask-5f/C",
			br"LC_ALL=C; umask a+$'\x5f'",
			b"",
			b"zsh:umask:1: bad symbolic mode permission: _\n",
			1,
		),
		(
			"zk-umask-op-25/C",
			br"LC_ALL=C; umask a$'\x25'r",
			b"",
			b"zsh:umask:1: bad symbolic mode operator: %\n",
			1,
		),
		(
			"zk-umask-op-5f/C",
			br"LC_ALL=C; umask a$'\x5f'r",
			b"",
			b"zsh:umask:1: bad symbolic mode operator: _\n",
			1,
		),
		(
			"zk-umask-who-25/C",
			br"LC_ALL=C; umask $'\x25'+r",
			b"",
			b"zsh:umask:1: bad symbolic mode operator: %\n",
			1,
		),
		(
			"zk-umask-who-5f/C",
			br"LC_ALL=C; umask $'\x5f'+r",
			b"",
			b"zsh:umask:1: bad symbolic mode operator: _\n",
			1,
		),
		("zk-exec-25/C", br"LC_ALL=C; exec -$'\x25' true", b"", b"zsh:1: unknown exec flag -%\n", 1),
		("zk-exec-5f/C", br"LC_ALL=C; exec -$'\x5f' true", b"", b"zsh:1: unknown exec flag -_\n", 1),
		(
			"zc-zstyle/C",
			br"LC_ALL=C; zstyle -$'\xff'",
			b"",
			b"zsh:zstyle:1: invalid option: -\\M-^?\n",
			1,
		),
		(
			"zc-zstyle/u8mb",
			br"LC_ALL=C.UTF-8; zstyle -$'\xff'",
			b"",
			b"zsh:zstyle:1: invalid option: -\\M-^?\n",
			1,
		),
		(
			"zu-zformat-ff/C",
			br"LC_ALL=C; zmodload zsh/zutil; zformat -$'\xff' x y",
			b"",
			b"zsh:zformat:1: invalid option: -^?\n",
			1,
		),
		(
			"zu-zformat-ff/u8mb",
			br"LC_ALL=C.UTF-8; zmodload zsh/zutil; zformat -$'\xff' x y",
			b"",
			b"zsh:zformat:1: invalid option: -^?\n",
			1,
		),
		(
			"zu-zformat-a0/C",
			br"LC_ALL=C; zmodload zsh/zutil; zformat -$'\xa0' x y",
			b"",
			b"zsh:zformat:1: invalid argument: -\\M- \n",
			1,
		),
		(
			"zu-zformat-a0/u8mb",
			br"LC_ALL=C.UTF-8; zmodload zsh/zutil; zformat -$'\xa0' x y",
			b"",
			b"zsh:zformat:1: invalid argument: -\\M- \n",
			1,
		),
		(
			"zu-zformat-85/C",
			br"LC_ALL=C; zmodload zsh/zutil; zformat -$'\x85' x y",
			b"",
			b"zsh:zformat:1: invalid argument: -\\M-^E\n",
			1,
		),
		(
			"zu-zformat-85/u8mb",
			br"LC_ALL=C.UTF-8; zmodload zsh/zutil; zformat -$'\x85' x y",
			b"",
			b"zsh:zformat:1: invalid argument: -\\M-^E\n",
			1,
		),
		(
			"zu-emulate-z-00/C",
			br"LC_ALL=C; emulate zsh -$'\x00'",
			b"",
			b"zsh:emulate:1: bad option: -\\M-C\n",
			1,
		),
		(
			"zu-sched-00/C",
			br"LC_ALL=C; zmodload zsh/sched; sched -$'\x00'",
			b"",
			b"zsh:sched:1: bad option: -\\M-C\n",
			1,
		),
	];
	let controls: &[Row] = &[
		(
			"zk-emulate-z-25/C",
			br"LC_ALL=C; emulate zsh -$'\x25'",
			b"",
			b"zsh:emulate:1: bad option: -%\n",
			1,
		),
		(
			"zk-emulate-z-5f/C",
			br"LC_ALL=C; emulate zsh -$'\x5f'",
			b"",
			b"zsh:emulate:1: bad option: -_\n",
			1,
		),
		(
			"zk-sched-25/C",
			br"LC_ALL=C; zmodload zsh/sched; sched -$'\x25'",
			b"",
			b"zsh:sched:1: bad option: -%\n",
			1,
		),
		(
			"zk-sched-5f/C",
			br"LC_ALL=C; zmodload zsh/sched; sched -$'\x5f'",
			b"",
			b"zsh:sched:1: bad option: -_\n",
			1,
		),
		(
			"zk-zstat-25/C",
			br"LC_ALL=C; zmodload zsh/stat; zstat -$'\x25' /",
			b"",
			b"zsh:zstat:1: bad option: -%\n",
			1,
		),
		(
			"zk-zstat-5f/C",
			br"LC_ALL=C; zmodload zsh/stat; zstat -$'\x5f' /",
			b"",
			b"zsh:zstat:1: bad option: -_\n",
			1,
		),
		(
			"zk-zparseopts-25/C",
			br"LC_ALL=C; zmodload zsh/zutil; set -- -$'\x25'; zparseopts -F a=x",
			b"",
			b"zsh:zparseopts:1: bad option: -%\n",
			1,
		),
		(
			"zk-zparseopts-5f/C",
			br"LC_ALL=C; zmodload zsh/zutil; set -- -$'\x5f'; zparseopts -F a=x",
			b"",
			b"zsh:zparseopts:1: bad option: -_\n",
			1,
		),
		(
			"zk-compctl-M-x25/C",
			br"LC_ALL=C; zmodload zsh/compctl; compctl -M $'\x25:a=b' x",
			b"",
			b"zsh:compctl:1: unknown match specification character `%'\n",
			1,
		),
		(
			"zk-compctl-M-x5f/C",
			br"LC_ALL=C; zmodload zsh/compctl; compctl -M $'\x5f:a=b' x",
			b"",
			b"zsh:compctl:1: unknown match specification character `_'\n",
			1,
		),
		(
			"zk-flock-25/C",
			br"LC_ALL=C; zmodload zsh/system; zsystem flock -$'\x25' /",
			b"",
			b"zsh:zsystem:1: flock: unknown option: %\n",
			1,
		),
		(
			"zk-flock-5f/C",
			br"LC_ALL=C; zmodload zsh/system; zsystem flock -$'\x5f' /",
			b"",
			b"zsh:zsystem:1: flock: unknown option: _\n",
			1,
		),
		(
			"zu-zformat-Z/C",
			br"LC_ALL=C; zmodload zsh/zutil; zformat -Z x y",
			b"",
			b"zsh:zformat:1: invalid option: -Z\n",
			1,
		),
		(
			"zu-zformat-Z/u8mb",
			br"LC_ALL=C.UTF-8; zmodload zsh/zutil; zformat -Z x y",
			b"",
			b"zsh:zformat:1: invalid option: -Z\n",
			1,
		),
	];
	check(ModeId::Zsh, "zsh", rows, controls);
}

/// zsh `unknown file attribute: %c`, the unrecognized-modifier message and
/// `bad math expression: illegal character: %c` show the character of the
/// metafied text as a C `char`; an arithmetic operator error shows its
/// text through `nicezputs`.
#[test]
fn zsh_expansion_errors_show_the_char_as_zsh() {
	let rows: &[Row] = &[
		(
			"zs-glob-attr-ff/C",
			br"LC_ALL=C; eval $'print /(\xff)'",
			b"",
			b"(eval):1: unknown file attribute: ^?\n",
			1,
		),
		(
			"zs-glob-attr-c3/C",
			br"LC_ALL=C; eval $'print /(\xc3)'",
			b"",
			b"(eval):1: unknown file attribute: ^\x03\n",
			1,
		),
		(
			"zs-glob-attr-a0/C",
			br"LC_ALL=C; eval $'print /(\xa0)'",
			b"",
			b"(eval):1: unknown file attribute: \\M-C\n",
			1,
		),
		(
			"zs-glob-attr-85/C",
			br"LC_ALL=C; eval $'print /(\x85)'",
			b"",
			b"(eval):1: unknown file attribute: \\M-C\n",
			1,
		),
		(
			"zs-glob-attr-83/C",
			br"LC_ALL=C; eval $'print /(\x83)'",
			b"",
			b"(eval):1: unknown file attribute: \\M-C\n",
			1,
		),
		(
			"zs-glob-attr-e9/C",
			br"LC_ALL=C; eval $'print /(\xe9)'",
			b"",
			b"(eval):1: unknown file attribute: ^)\n",
			1,
		),
		(
			"zs-glob-attr-01/C",
			br"LC_ALL=C; eval $'print /(\x01)'",
			b"",
			b"(eval):1: unknown file attribute: ^A\n",
			1,
		),
		(
			"zs-glob-attr-ff/u8mb",
			br"LC_ALL=C.UTF-8; eval $'print /(\xff)'",
			b"",
			b"(eval):1: unknown file attribute: ^?\n",
			1,
		),
		(
			"zs-glob-attr-85/p8",
			br"LC_ALL=C; setopt printeightbit; eval $'print /(\x85)'",
			b"",
			b"(eval):1: unknown file attribute: \xc3\n",
			1,
		),
		(
			"zs-subst-mod-ff/C",
			br"LC_ALL=C; x=a; eval $'print ${x:a:\xff}'",
			b"",
			b"(eval):1: unrecognized modifier `^?'\n",
			1,
		),
		(
			"zs-subst-mod-c3/C",
			br"LC_ALL=C; x=a; eval $'print ${x:a:\xc3}'",
			b"",
			b"(eval):1: unrecognized modifier `^\x03'\n",
			1,
		),
		(
			"zs-subst-mod-e9/C",
			br"LC_ALL=C; x=a; eval $'print ${x:a:\xe9}'",
			b"",
			b"(eval):1: unrecognized modifier `^)'\n",
			1,
		),
		(
			"zs-subst-mod-01/C",
			br"LC_ALL=C; x=a; eval $'print ${x:a:\x01}'",
			b"",
			b"(eval):1: unrecognized modifier `^A'\n",
			1,
		),
		(
			"zs-subst-mod-ff/u8mb",
			br"LC_ALL=C.UTF-8; x=a; eval $'print ${x:a:\xff}'",
			b"",
			b"(eval):1: unrecognized modifier `^?'\n",
			1,
		),
		(
			"zs-subst-mod2-ff/C",
			br"LC_ALL=C; x=a; eval $'print ${x:\xff}'",
			b"",
			b"(eval):1: bad math expression: illegal character: ^?\n",
			1,
		),
		(
			"zs-subst-mod2-c3/C",
			br"LC_ALL=C; x=a; eval $'print ${x:\xc3}'",
			b"",
			b"(eval):1: bad math expression: illegal character: ^\x03\n",
			1,
		),
		(
			"zs-subst-mod2-a0/C",
			br"LC_ALL=C; x=a; eval $'print ${x:\xa0}'",
			b"",
			b"(eval):1: bad math expression: illegal character: \\M-C\n",
			1,
		),
		(
			"zs-subst-mod2-85/C",
			br"LC_ALL=C; x=a; eval $'print ${x:\x85}'",
			b"",
			b"(eval):1: bad math expression: illegal character: \\M-C\n",
			1,
		),
		(
			"zs-subst-mod2-83/C",
			br"LC_ALL=C; x=a; eval $'print ${x:\x83}'",
			b"",
			b"(eval):1: bad math expression: illegal character: \\M-C\n",
			1,
		),
		(
			"zs-subst-mod2-e9/C",
			br"LC_ALL=C; x=a; eval $'print ${x:\xe9}'",
			b"",
			b"(eval):1: bad math expression: illegal character: ^)\n",
			1,
		),
		(
			"zs-subst-mod2-ff/u8mb",
			br"LC_ALL=C.UTF-8; x=a; eval $'print ${x:\xff}'",
			b"",
			b"(eval):1: bad math expression: illegal character: ^?\n",
			1,
		),
		(
			"zs-subst-mod2-85/p8",
			br"LC_ALL=C; setopt printeightbit; x=a; eval $'print ${x:\x85}'",
			b"",
			b"(eval):1: bad math expression: illegal character: \xc3\n",
			1,
		),
		(
			"zs-math-ff/C",
			br"LC_ALL=C; x=abc; eval $'print ${x:1\xff}'",
			b"",
			b"(eval):1: bad math expression: illegal character: ^?\n",
			1,
		),
		(
			"zs-math-c3/C",
			br"LC_ALL=C; x=abc; eval $'print ${x:1\xc3}'",
			b"",
			b"(eval):1: bad math expression: illegal character: ^\x03\n",
			1,
		),
		(
			"zs-math-a0/C",
			br"LC_ALL=C; x=abc; eval $'print ${x:1\xa0}'",
			b"",
			b"(eval):1: bad math expression: illegal character: \\M-C\n",
			1,
		),
		(
			"zs-math-85/C",
			br"LC_ALL=C; x=abc; eval $'print ${x:1\x85}'",
			b"",
			b"(eval):1: bad math expression: illegal character: \\M-C\n",
			1,
		),
		(
			"zs-math-83/C",
			br"LC_ALL=C; x=abc; eval $'print ${x:1\x83}'",
			b"",
			b"(eval):1: bad math expression: illegal character: \\M-C\n",
			1,
		),
		(
			"zs-math-e9/C",
			br"LC_ALL=C; x=abc; eval $'print ${x:1\xe9}'",
			b"",
			b"(eval):1: bad math expression: illegal character: ^)\n",
			1,
		),
		(
			"zs-math-ff/u8mb",
			br"LC_ALL=C.UTF-8; x=abc; eval $'print ${x:1\xff}'",
			b"",
			b"(eval):1: bad math expression: illegal character: ^?\n",
			1,
		),
		(
			"zs-math-85/p8",
			br"LC_ALL=C; setopt printeightbit; x=abc; eval $'print ${x:1\x85}'",
			b"",
			b"(eval):1: bad math expression: illegal character: \xc3\n",
			1,
		),
		(
			"zc-math-c3/C",
			br"LC_ALL=C; x=abc; eval $'print ${x:\xc3}'",
			b"",
			b"(eval):1: bad math expression: illegal character: ^\x03\n",
			1,
		),
		(
			"zc-math-c3/u8mb",
			br"LC_ALL=C.UTF-8; x=abc; eval $'print ${x:\xc3}'",
			b"",
			b"(eval):1: bad math expression: illegal character: ^\x03\n",
			1,
		),
		(
			"zc-math-85/C",
			br"LC_ALL=C; x=abc; eval $'print ${x:\x85}'",
			b"",
			b"(eval):1: bad math expression: illegal character: \\M-C\n",
			1,
		),
		(
			"zc-math-85/u8mb",
			br"LC_ALL=C.UTF-8; x=abc; eval $'print ${x:\x85}'",
			b"",
			b"(eval):1: bad math expression: illegal character: \\M-C\n",
			1,
		),
		(
			"zc-math-a0/C",
			br"LC_ALL=C; x=abc; eval $'print ${x:\xa0}'",
			b"",
			b"(eval):1: bad math expression: illegal character: \\M-C\n",
			1,
		),
		(
			"zc-math-a0/u8mb",
			br"LC_ALL=C.UTF-8; x=abc; eval $'print ${x:\xa0}'",
			b"",
			b"(eval):1: bad math expression: illegal character: \\M-C\n",
			1,
		),
		(
			"zc-math-p8/C",
			br"LC_ALL=C; setopt printeightbit; x=abc; eval $'print ${x:\x85}'",
			b"",
			b"(eval):1: bad math expression: illegal character: \xc3\n",
			1,
		),
		(
			"zc-math-p8/u8mb",
			br"LC_ALL=C.UTF-8; setopt printeightbit; x=abc; eval $'print ${x:\x85}'",
			b"",
			b"(eval):1: bad math expression: illegal character: \xc3\n",
			1,
		),
	];
	let controls: &[Row] = &[
		(
			"zs-subst-mod-a0/C",
			br"LC_ALL=C; x=a; eval $'print ${x:a:\xa0}'",
			b"",
			b"(eval):1: unrecognized modifier\n",
			1,
		),
		(
			"zs-subst-mod-85/C",
			br"LC_ALL=C; x=a; eval $'print ${x:a:\x85}'",
			b"",
			b"(eval):1: unrecognized modifier\n",
			1,
		),
		(
			"zs-subst-mod-83/C",
			br"LC_ALL=C; x=a; eval $'print ${x:a:\x83}'",
			b"",
			b"(eval):1: unrecognized modifier\n",
			1,
		),
		(
			"zs-subst-mod-85/p8",
			br"LC_ALL=C; setopt printeightbit; x=a; eval $'print ${x:a:\x85}'",
			b"",
			b"(eval):1: unrecognized modifier\n",
			1,
		),
		(
			"zs-subst-mod2-01/C",
			br"LC_ALL=C; x=a; eval $'print ${x:\x01}'",
			b"",
			b"(eval):1: bad math expression: illegal character: ^A\n",
			1,
		),
		(
			"zs-math-01/C",
			br"LC_ALL=C; x=abc; eval $'print ${x:1\x01}'",
			b"",
			b"(eval):1: bad math expression: illegal character: ^A\n",
			1,
		),
		(
			"zs-math2-ff/C",
			br"LC_ALL=C; (( 1 $'\xff' ))",
			b"",
			b"zsh:1: bad math expression: operator expected at `$'\\xff' '\n",
			2,
		),
		(
			"zs-math2-c3/C",
			br"LC_ALL=C; (( 1 $'\xc3' ))",
			b"",
			b"zsh:1: bad math expression: operator expected at `$'\\xc3' '\n",
			2,
		),
		(
			"zs-math2-a0/C",
			br"LC_ALL=C; (( 1 $'\xa0' ))",
			b"",
			b"zsh:1: bad math expression: operator expected at `$'\\xa0' '\n",
			2,
		),
		(
			"zs-math2-85/C",
			br"LC_ALL=C; (( 1 $'\x85' ))",
			b"",
			b"zsh:1: bad math expression: operator expected at `$'\\x85' '\n",
			2,
		),
		(
			"zs-math2-83/C",
			br"LC_ALL=C; (( 1 $'\x83' ))",
			b"",
			b"zsh:1: bad math expression: operator expected at `$'\\x83' '\n",
			2,
		),
		(
			"zs-math2-e9/C",
			br"LC_ALL=C; (( 1 $'\xe9' ))",
			b"",
			b"zsh:1: bad math expression: operator expected at `$'\\xe9' '\n",
			2,
		),
		(
			"zs-math2-01/C",
			br"LC_ALL=C; (( 1 $'\x01' ))",
			b"",
			b"zsh:1: bad math expression: operator expected at `$'\\x01' '\n",
			2,
		),
		(
			"zs-math2-ff/u8mb",
			br"LC_ALL=C.UTF-8; (( 1 $'\xff' ))",
			b"",
			b"zsh:1: bad math expression: operator expected at `$'\\xff' '\n",
			2,
		),
		(
			"zs-math2-85/p8",
			br"LC_ALL=C; setopt printeightbit; (( 1 $'\x85' ))",
			b"",
			b"zsh:1: bad math expression: operator expected at `$'\\x85' '\n",
			2,
		),
		(
			"zk-glob-attr-25/C",
			br"LC_ALL=C; eval $'print /(\x25)'",
			b"",
			b"(eval):1: no matches found: /(%)\n",
			1,
		),
		(
			"zk-glob-attr-5f/C",
			br"LC_ALL=C; eval $'print /(\x5f)'",
			b"",
			b"(eval):1: unknown file attribute: _\n",
			1,
		),
		(
			"zk-subst-mod-25/C",
			br"LC_ALL=C; x=a; eval $'print ${x:a:\x25}'",
			b"",
			b"(eval):1: unrecognized modifier `%'\n",
			1,
		),
		(
			"zk-subst-mod-5f/C",
			br"LC_ALL=C; x=a; eval $'print ${x:a:\x5f}'",
			b"",
			b"(eval):1: unrecognized modifier `_'\n",
			1,
		),
		("zk-subst-mod2-25/C", br"LC_ALL=C; x=a; eval $'print ${x:\x25}'", b"a\n", b"", 0),
		(
			"zk-subst-mod2-5f/C",
			br"LC_ALL=C; x=a; eval $'print ${x:\x5f}'",
			b"",
			b"(eval):1: bad math expression: operator expected at `${x:_}'\n",
			1,
		),
		(
			"zk-math-25/C",
			br"LC_ALL=C; x=abc; eval $'print ${x:1\x25}'",
			b"",
			b"(eval):1: bad math expression: operand expected at end of string\n",
			1,
		),
		("zk-math-5f/C", br"LC_ALL=C; x=abc; eval $'print ${x:1\x5f}'", b"bc\n", b"", 0),
		("zc-glob-mod/C", br"LC_ALL=C; eval $'print /(:\xff)'", b"/\n", b"", 0),
		("zc-glob-mod/u8mb", br"LC_ALL=C.UTF-8; eval $'print /(:\xff)'", b"/\n", b"", 0),
	];
	check(ModeId::Zsh, "zsh", rows, controls);
}

/// zsh `bad option: -%c` of `print` and `getopts` over all 256 bytes, in
/// the C and a UTF-8 locale, with `PRINT_EIGHT_BIT` off and on.
#[test]
fn zsh_option_letters_over_every_byte() {
	let rows: &[Row] = &[
		("zf-getopts-00/C", br"LC_ALL=C; for c in $'\x00' $'\x01' $'\x02' $'\x03' $'\x04' $'\x05' $'\x06' $'\x07' $'\x08' $'\x09' $'\x0a' $'\x0b' $'\x0c' $'\x0d' $'\x0e' $'\x0f' $'\x10' $'\x11' $'\x12' $'\x13' $'\x14' $'\x15' $'\x16' $'\x17' $'\x18' $'\x19' $'\x1a' $'\x1b' $'\x1c' $'\x1d' $'\x1e' $'\x1f' $'\x20' $'\x21' $'\x22' $'\x23' $'\x24' $'\x25' $'\x26' $'\x27' $'\x28' $'\x29' $'\x2a' $'\x2b' $'\x2c' $'\x2d' $'\x2e' $'\x2f' $'\x30' $'\x31' $'\x32' $'\x33' $'\x34' $'\x35' $'\x36' $'\x37' $'\x38' $'\x39' $'\x3a' $'\x3b' $'\x3c' $'\x3d' $'\x3e' $'\x3f'; do OPTIND=1; getopts a o -$c; done 2>&1", b"zsh:1: bad option: -^@\nzsh:1: bad option: -^B\nzsh:1: bad option: -^D\nzsh:1: bad option: -^F\nzsh:1: bad option: -^H\nzsh:1: bad option: -\\n\nzsh:1: bad option: -^L\nzsh:1: bad option: -^N\nzsh:1: bad option: -^P\nzsh:1: bad option: -^R\nzsh:1: bad option: -^T\nzsh:1: bad option: -^V\nzsh:1: bad option: -^X\nzsh:1: bad option: -^Z\nzsh:1: bad option: -^\\\nzsh:1: bad option: -^^\nzsh:1: bad option: - \nzsh:1: bad option: -\"\nzsh:1: bad option: -$\nzsh:1: bad option: -&\nzsh:1: bad option: -(\nzsh:1: bad option: -*\nzsh:1: bad option: -,\nzsh:1: bad option: -.\nzsh:1: bad option: -0\nzsh:1: bad option: -2\nzsh:1: bad option: -4\nzsh:1: bad option: -6\nzsh:1: bad option: -8\nzsh:1: bad option: -:\nzsh:1: bad option: -<\nzsh:1: bad option: ->\n", b"", 1),
		("zf-getopts-00/u8", br"LC_ALL=C.UTF-8; for c in $'\x00' $'\x01' $'\x02' $'\x03' $'\x04' $'\x05' $'\x06' $'\x07' $'\x08' $'\x09' $'\x0a' $'\x0b' $'\x0c' $'\x0d' $'\x0e' $'\x0f' $'\x10' $'\x11' $'\x12' $'\x13' $'\x14' $'\x15' $'\x16' $'\x17' $'\x18' $'\x19' $'\x1a' $'\x1b' $'\x1c' $'\x1d' $'\x1e' $'\x1f' $'\x20' $'\x21' $'\x22' $'\x23' $'\x24' $'\x25' $'\x26' $'\x27' $'\x28' $'\x29' $'\x2a' $'\x2b' $'\x2c' $'\x2d' $'\x2e' $'\x2f' $'\x30' $'\x31' $'\x32' $'\x33' $'\x34' $'\x35' $'\x36' $'\x37' $'\x38' $'\x39' $'\x3a' $'\x3b' $'\x3c' $'\x3d' $'\x3e' $'\x3f'; do OPTIND=1; getopts a o -$c; done 2>&1", b"zsh:1: bad option: -^@\nzsh:1: bad option: -^B\nzsh:1: bad option: -^D\nzsh:1: bad option: -^F\nzsh:1: bad option: -^H\nzsh:1: bad option: -\\n\nzsh:1: bad option: -^L\nzsh:1: bad option: -^N\nzsh:1: bad option: -^P\nzsh:1: bad option: -^R\nzsh:1: bad option: -^T\nzsh:1: bad option: -^V\nzsh:1: bad option: -^X\nzsh:1: bad option: -^Z\nzsh:1: bad option: -^\\\nzsh:1: bad option: -^^\nzsh:1: bad option: - \nzsh:1: bad option: -\"\nzsh:1: bad option: -$\nzsh:1: bad option: -&\nzsh:1: bad option: -(\nzsh:1: bad option: -*\nzsh:1: bad option: -,\nzsh:1: bad option: -.\nzsh:1: bad option: -0\nzsh:1: bad option: -2\nzsh:1: bad option: -4\nzsh:1: bad option: -6\nzsh:1: bad option: -8\nzsh:1: bad option: -:\nzsh:1: bad option: -<\nzsh:1: bad option: ->\n", b"", 1),
		("zf-getopts-00/C-p8", br"LC_ALL=C; setopt printeightbit; for c in $'\x00' $'\x01' $'\x02' $'\x03' $'\x04' $'\x05' $'\x06' $'\x07' $'\x08' $'\x09' $'\x0a' $'\x0b' $'\x0c' $'\x0d' $'\x0e' $'\x0f' $'\x10' $'\x11' $'\x12' $'\x13' $'\x14' $'\x15' $'\x16' $'\x17' $'\x18' $'\x19' $'\x1a' $'\x1b' $'\x1c' $'\x1d' $'\x1e' $'\x1f' $'\x20' $'\x21' $'\x22' $'\x23' $'\x24' $'\x25' $'\x26' $'\x27' $'\x28' $'\x29' $'\x2a' $'\x2b' $'\x2c' $'\x2d' $'\x2e' $'\x2f' $'\x30' $'\x31' $'\x32' $'\x33' $'\x34' $'\x35' $'\x36' $'\x37' $'\x38' $'\x39' $'\x3a' $'\x3b' $'\x3c' $'\x3d' $'\x3e' $'\x3f'; do OPTIND=1; getopts a o -$c; done 2>&1", b"zsh:1: bad option: -^@\nzsh:1: bad option: -^B\nzsh:1: bad option: -^D\nzsh:1: bad option: -^F\nzsh:1: bad option: -^H\nzsh:1: bad option: -\\n\nzsh:1: bad option: -^L\nzsh:1: bad option: -^N\nzsh:1: bad option: -^P\nzsh:1: bad option: -^R\nzsh:1: bad option: -^T\nzsh:1: bad option: -^V\nzsh:1: bad option: -^X\nzsh:1: bad option: -^Z\nzsh:1: bad option: -^\\\nzsh:1: bad option: -^^\nzsh:1: bad option: - \nzsh:1: bad option: -\"\nzsh:1: bad option: -$\nzsh:1: bad option: -&\nzsh:1: bad option: -(\nzsh:1: bad option: -*\nzsh:1: bad option: -,\nzsh:1: bad option: -.\nzsh:1: bad option: -0\nzsh:1: bad option: -2\nzsh:1: bad option: -4\nzsh:1: bad option: -6\nzsh:1: bad option: -8\nzsh:1: bad option: -:\nzsh:1: bad option: -<\nzsh:1: bad option: ->\n", b"", 1),
		("zf-getopts-00/u8-p8", br"LC_ALL=C.UTF-8; setopt printeightbit; for c in $'\x00' $'\x01' $'\x02' $'\x03' $'\x04' $'\x05' $'\x06' $'\x07' $'\x08' $'\x09' $'\x0a' $'\x0b' $'\x0c' $'\x0d' $'\x0e' $'\x0f' $'\x10' $'\x11' $'\x12' $'\x13' $'\x14' $'\x15' $'\x16' $'\x17' $'\x18' $'\x19' $'\x1a' $'\x1b' $'\x1c' $'\x1d' $'\x1e' $'\x1f' $'\x20' $'\x21' $'\x22' $'\x23' $'\x24' $'\x25' $'\x26' $'\x27' $'\x28' $'\x29' $'\x2a' $'\x2b' $'\x2c' $'\x2d' $'\x2e' $'\x2f' $'\x30' $'\x31' $'\x32' $'\x33' $'\x34' $'\x35' $'\x36' $'\x37' $'\x38' $'\x39' $'\x3a' $'\x3b' $'\x3c' $'\x3d' $'\x3e' $'\x3f'; do OPTIND=1; getopts a o -$c; done 2>&1", b"zsh:1: bad option: -^@\nzsh:1: bad option: -^B\nzsh:1: bad option: -^D\nzsh:1: bad option: -^F\nzsh:1: bad option: -^H\nzsh:1: bad option: -\\n\nzsh:1: bad option: -^L\nzsh:1: bad option: -^N\nzsh:1: bad option: -^P\nzsh:1: bad option: -^R\nzsh:1: bad option: -^T\nzsh:1: bad option: -^V\nzsh:1: bad option: -^X\nzsh:1: bad option: -^Z\nzsh:1: bad option: -^\\\nzsh:1: bad option: -^^\nzsh:1: bad option: - \nzsh:1: bad option: -\"\nzsh:1: bad option: -$\nzsh:1: bad option: -&\nzsh:1: bad option: -(\nzsh:1: bad option: -*\nzsh:1: bad option: -,\nzsh:1: bad option: -.\nzsh:1: bad option: -0\nzsh:1: bad option: -2\nzsh:1: bad option: -4\nzsh:1: bad option: -6\nzsh:1: bad option: -8\nzsh:1: bad option: -:\nzsh:1: bad option: -<\nzsh:1: bad option: ->\n", b"", 1),
		("zf-getopts-80/C", br"LC_ALL=C; for c in $'\x80' $'\x81' $'\x82' $'\x83' $'\x84' $'\x85' $'\x86' $'\x87' $'\x88' $'\x89' $'\x8a' $'\x8b' $'\x8c' $'\x8d' $'\x8e' $'\x8f' $'\x90' $'\x91' $'\x92' $'\x93' $'\x94' $'\x95' $'\x96' $'\x97' $'\x98' $'\x99' $'\x9a' $'\x9b' $'\x9c' $'\x9d' $'\x9e' $'\x9f' $'\xa0' $'\xa1' $'\xa2' $'\xa3' $'\xa4' $'\xa5' $'\xa6' $'\xa7' $'\xa8' $'\xa9' $'\xaa' $'\xab' $'\xac' $'\xad' $'\xae' $'\xaf' $'\xb0' $'\xb1' $'\xb2' $'\xb3' $'\xb4' $'\xb5' $'\xb6' $'\xb7' $'\xb8' $'\xb9' $'\xba' $'\xbb' $'\xbc' $'\xbd' $'\xbe' $'\xbf'; do OPTIND=1; getopts a o -$c; done 2>&1", b"zsh:1: bad option: -\\M-@\nzsh:1: bad option: -\\M-B\nzsh:1: bad option: -\\M-D\nzsh:1: bad option: -\\M-F\nzsh:1: bad option: -\\M-H\nzsh:1: bad option: -\\M-J\nzsh:1: bad option: -\\M-L\nzsh:1: bad option: -\\M-N\nzsh:1: bad option: -\\M-P\nzsh:1: bad option: -\\M-R\nzsh:1: bad option: -\\M-T\nzsh:1: bad option: -\\M-V\nzsh:1: bad option: -\\M-X\nzsh:1: bad option: -\\M-Z\nzsh:1: bad option: -\\M-\\\nzsh:1: bad option: -\\M-^\nzsh:1: bad option: -\\M-`\nzsh:1: bad option: -\\M-b\nzsh:1: bad option: -\\M-d\nzsh:1: bad option: -\\M-f\nzsh:1: bad option: -\\M-h\nzsh:1: bad option: -\\M-j\nzsh:1: bad option: -\\M-l\nzsh:1: bad option: -\\M-n\nzsh:1: bad option: -\\M-p\nzsh:1: bad option: -\\M-r\nzsh:1: bad option: -\\M-t\nzsh:1: bad option: -\\M-v\nzsh:1: bad option: -\\M-x\nzsh:1: bad option: -\\M-z\nzsh:1: bad option: -\\M-|\nzsh:1: bad option: -\\M-~\n", b"", 1),
		("zf-getopts-80/u8", br"LC_ALL=C.UTF-8; for c in $'\x80' $'\x81' $'\x82' $'\x83' $'\x84' $'\x85' $'\x86' $'\x87' $'\x88' $'\x89' $'\x8a' $'\x8b' $'\x8c' $'\x8d' $'\x8e' $'\x8f' $'\x90' $'\x91' $'\x92' $'\x93' $'\x94' $'\x95' $'\x96' $'\x97' $'\x98' $'\x99' $'\x9a' $'\x9b' $'\x9c' $'\x9d' $'\x9e' $'\x9f' $'\xa0' $'\xa1' $'\xa2' $'\xa3' $'\xa4' $'\xa5' $'\xa6' $'\xa7' $'\xa8' $'\xa9' $'\xaa' $'\xab' $'\xac' $'\xad' $'\xae' $'\xaf' $'\xb0' $'\xb1' $'\xb2' $'\xb3' $'\xb4' $'\xb5' $'\xb6' $'\xb7' $'\xb8' $'\xb9' $'\xba' $'\xbb' $'\xbc' $'\xbd' $'\xbe' $'\xbf'; do OPTIND=1; getopts a o -$c; done 2>&1", b"zsh:1: bad option: -\\M-@\nzsh:1: bad option: -\\M-B\nzsh:1: bad option: -\\M-D\nzsh:1: bad option: -\\M-F\nzsh:1: bad option: -\\M-H\nzsh:1: bad option: -\\M-J\nzsh:1: bad option: -\\M-L\nzsh:1: bad option: -\\M-N\nzsh:1: bad option: -\\M-P\nzsh:1: bad option: -\\M-R\nzsh:1: bad option: -\\M-T\nzsh:1: bad option: -\\M-V\nzsh:1: bad option: -\\M-X\nzsh:1: bad option: -\\M-Z\nzsh:1: bad option: -\\M-\\\nzsh:1: bad option: -\\M-^\nzsh:1: bad option: -\\M-`\nzsh:1: bad option: -\\M-b\nzsh:1: bad option: -\\M-d\nzsh:1: bad option: -\\M-f\nzsh:1: bad option: -\\M-h\nzsh:1: bad option: -\\M-j\nzsh:1: bad option: -\\M-l\nzsh:1: bad option: -\\M-n\nzsh:1: bad option: -\\M-p\nzsh:1: bad option: -\\M-r\nzsh:1: bad option: -\\M-t\nzsh:1: bad option: -\\M-v\nzsh:1: bad option: -\\M-x\nzsh:1: bad option: -\\M-z\nzsh:1: bad option: -\\M-|\nzsh:1: bad option: -\\M-~\n", b"", 1),
		("zf-getopts-80/C-p8", br"LC_ALL=C; setopt printeightbit; for c in $'\x80' $'\x81' $'\x82' $'\x83' $'\x84' $'\x85' $'\x86' $'\x87' $'\x88' $'\x89' $'\x8a' $'\x8b' $'\x8c' $'\x8d' $'\x8e' $'\x8f' $'\x90' $'\x91' $'\x92' $'\x93' $'\x94' $'\x95' $'\x96' $'\x97' $'\x98' $'\x99' $'\x9a' $'\x9b' $'\x9c' $'\x9d' $'\x9e' $'\x9f' $'\xa0' $'\xa1' $'\xa2' $'\xa3' $'\xa4' $'\xa5' $'\xa6' $'\xa7' $'\xa8' $'\xa9' $'\xaa' $'\xab' $'\xac' $'\xad' $'\xae' $'\xaf' $'\xb0' $'\xb1' $'\xb2' $'\xb3' $'\xb4' $'\xb5' $'\xb6' $'\xb7' $'\xb8' $'\xb9' $'\xba' $'\xbb' $'\xbc' $'\xbd' $'\xbe' $'\xbf'; do OPTIND=1; getopts a o -$c; done 2>&1", b"zsh:1: bad option: -\xc0\nzsh:1: bad option: -\xc2\nzsh:1: bad option: -\xc4\nzsh:1: bad option: -\xc6\nzsh:1: bad option: -\xc8\nzsh:1: bad option: -\xca\nzsh:1: bad option: -\xcc\nzsh:1: bad option: -\xce\nzsh:1: bad option: -\xd0\nzsh:1: bad option: -\xd2\nzsh:1: bad option: -\xd4\nzsh:1: bad option: -\xd6\nzsh:1: bad option: -\xd8\nzsh:1: bad option: -\xda\nzsh:1: bad option: -\xdc\nzsh:1: bad option: -\xde\nzsh:1: bad option: -\xe0\nzsh:1: bad option: -\xe2\nzsh:1: bad option: -\xe4\nzsh:1: bad option: -\xe6\nzsh:1: bad option: -\xe8\nzsh:1: bad option: -\xea\nzsh:1: bad option: -\xec\nzsh:1: bad option: -\xee\nzsh:1: bad option: -\xf0\nzsh:1: bad option: -\xf2\nzsh:1: bad option: -\xf4\nzsh:1: bad option: -\xf6\nzsh:1: bad option: -\xf8\nzsh:1: bad option: -\xfa\nzsh:1: bad option: -\xfc\nzsh:1: bad option: -\xfe\n", b"", 1),
		("zf-getopts-80/u8-p8", br"LC_ALL=C.UTF-8; setopt printeightbit; for c in $'\x80' $'\x81' $'\x82' $'\x83' $'\x84' $'\x85' $'\x86' $'\x87' $'\x88' $'\x89' $'\x8a' $'\x8b' $'\x8c' $'\x8d' $'\x8e' $'\x8f' $'\x90' $'\x91' $'\x92' $'\x93' $'\x94' $'\x95' $'\x96' $'\x97' $'\x98' $'\x99' $'\x9a' $'\x9b' $'\x9c' $'\x9d' $'\x9e' $'\x9f' $'\xa0' $'\xa1' $'\xa2' $'\xa3' $'\xa4' $'\xa5' $'\xa6' $'\xa7' $'\xa8' $'\xa9' $'\xaa' $'\xab' $'\xac' $'\xad' $'\xae' $'\xaf' $'\xb0' $'\xb1' $'\xb2' $'\xb3' $'\xb4' $'\xb5' $'\xb6' $'\xb7' $'\xb8' $'\xb9' $'\xba' $'\xbb' $'\xbc' $'\xbd' $'\xbe' $'\xbf'; do OPTIND=1; getopts a o -$c; done 2>&1", b"zsh:1: bad option: -\xc0\nzsh:1: bad option: -\xc2\nzsh:1: bad option: -\xc4\nzsh:1: bad option: -\xc6\nzsh:1: bad option: -\xc8\nzsh:1: bad option: -\xca\nzsh:1: bad option: -\xcc\nzsh:1: bad option: -\xce\nzsh:1: bad option: -\xd0\nzsh:1: bad option: -\xd2\nzsh:1: bad option: -\xd4\nzsh:1: bad option: -\xd6\nzsh:1: bad option: -\xd8\nzsh:1: bad option: -\xda\nzsh:1: bad option: -\xdc\nzsh:1: bad option: -\xde\nzsh:1: bad option: -\xe0\nzsh:1: bad option: -\xe2\nzsh:1: bad option: -\xe4\nzsh:1: bad option: -\xe6\nzsh:1: bad option: -\xe8\nzsh:1: bad option: -\xea\nzsh:1: bad option: -\xec\nzsh:1: bad option: -\xee\nzsh:1: bad option: -\xf0\nzsh:1: bad option: -\xf2\nzsh:1: bad option: -\xf4\nzsh:1: bad option: -\xf6\nzsh:1: bad option: -\xf8\nzsh:1: bad option: -\xfa\nzsh:1: bad option: -\xfc\nzsh:1: bad option: -\xfe\n", b"", 1),
		("zf-getopts-c0/C", br"LC_ALL=C; for c in $'\xc0' $'\xc1' $'\xc2' $'\xc3' $'\xc4' $'\xc5' $'\xc6' $'\xc7' $'\xc8' $'\xc9' $'\xca' $'\xcb' $'\xcc' $'\xcd' $'\xce' $'\xcf' $'\xd0' $'\xd1' $'\xd2' $'\xd3' $'\xd4' $'\xd5' $'\xd6' $'\xd7' $'\xd8' $'\xd9' $'\xda' $'\xdb' $'\xdc' $'\xdd' $'\xde' $'\xdf' $'\xe0' $'\xe1' $'\xe2' $'\xe3' $'\xe4' $'\xe5' $'\xe6' $'\xe7' $'\xe8' $'\xe9' $'\xea' $'\xeb' $'\xec' $'\xed' $'\xee' $'\xef' $'\xf0' $'\xf1' $'\xf2' $'\xf3' $'\xf4' $'\xf5' $'\xf6' $'\xf7' $'\xf8' $'\xf9' $'\xfa' $'\xfb' $'\xfc' $'\xfd' $'\xfe' $'\xff'; do OPTIND=1; getopts a o -$c; done 2>&1", b"zsh:1: bad option: -^\x00\nzsh:1: bad option: -^\x02\nzsh:1: bad option: -^\x04\nzsh:1: bad option: -^\x06\nzsh:1: bad option: -^\x08\nzsh:1: bad option: -^\n\nzsh:1: bad option: -^\x0c\nzsh:1: bad option: -^\x0e\nzsh:1: bad option: -^\x10\nzsh:1: bad option: -^\x12\nzsh:1: bad option: -^\x14\nzsh:1: bad option: -^\x16\nzsh:1: bad option: -^\x18\nzsh:1: bad option: -^\x1a\nzsh:1: bad option: -^\x1c\nzsh:1: bad option: -^\x1e\nzsh:1: bad option: -^ \nzsh:1: bad option: -^\"\nzsh:1: bad option: -^$\nzsh:1: bad option: -^&\nzsh:1: bad option: -^(\nzsh:1: bad option: -^*\nzsh:1: bad option: -^,\nzsh:1: bad option: -^.\nzsh:1: bad option: -^0\nzsh:1: bad option: -^2\nzsh:1: bad option: -^4\nzsh:1: bad option: -^6\nzsh:1: bad option: -^8\nzsh:1: bad option: -^:\nzsh:1: bad option: -^<\nzsh:1: bad option: -^>\n", b"", 1),
		("zf-getopts-c0/u8", br"LC_ALL=C.UTF-8; for c in $'\xc0' $'\xc1' $'\xc2' $'\xc3' $'\xc4' $'\xc5' $'\xc6' $'\xc7' $'\xc8' $'\xc9' $'\xca' $'\xcb' $'\xcc' $'\xcd' $'\xce' $'\xcf' $'\xd0' $'\xd1' $'\xd2' $'\xd3' $'\xd4' $'\xd5' $'\xd6' $'\xd7' $'\xd8' $'\xd9' $'\xda' $'\xdb' $'\xdc' $'\xdd' $'\xde' $'\xdf' $'\xe0' $'\xe1' $'\xe2' $'\xe3' $'\xe4' $'\xe5' $'\xe6' $'\xe7' $'\xe8' $'\xe9' $'\xea' $'\xeb' $'\xec' $'\xed' $'\xee' $'\xef' $'\xf0' $'\xf1' $'\xf2' $'\xf3' $'\xf4' $'\xf5' $'\xf6' $'\xf7' $'\xf8' $'\xf9' $'\xfa' $'\xfb' $'\xfc' $'\xfd' $'\xfe' $'\xff'; do OPTIND=1; getopts a o -$c; done 2>&1", b"zsh:1: bad option: -^\x00\nzsh:1: bad option: -^\x02\nzsh:1: bad option: -^\x04\nzsh:1: bad option: -^\x06\nzsh:1: bad option: -^\x08\nzsh:1: bad option: -^\n\nzsh:1: bad option: -^\x0c\nzsh:1: bad option: -^\x0e\nzsh:1: bad option: -^\x10\nzsh:1: bad option: -^\x12\nzsh:1: bad option: -^\x14\nzsh:1: bad option: -^\x16\nzsh:1: bad option: -^\x18\nzsh:1: bad option: -^\x1a\nzsh:1: bad option: -^\x1c\nzsh:1: bad option: -^\x1e\nzsh:1: bad option: -^ \nzsh:1: bad option: -^\"\nzsh:1: bad option: -^$\nzsh:1: bad option: -^&\nzsh:1: bad option: -^(\nzsh:1: bad option: -^*\nzsh:1: bad option: -^,\nzsh:1: bad option: -^.\nzsh:1: bad option: -^0\nzsh:1: bad option: -^2\nzsh:1: bad option: -^4\nzsh:1: bad option: -^6\nzsh:1: bad option: -^8\nzsh:1: bad option: -^:\nzsh:1: bad option: -^<\nzsh:1: bad option: -^>\n", b"", 1),
		("zf-getopts-c0/C-p8", br"LC_ALL=C; setopt printeightbit; for c in $'\xc0' $'\xc1' $'\xc2' $'\xc3' $'\xc4' $'\xc5' $'\xc6' $'\xc7' $'\xc8' $'\xc9' $'\xca' $'\xcb' $'\xcc' $'\xcd' $'\xce' $'\xcf' $'\xd0' $'\xd1' $'\xd2' $'\xd3' $'\xd4' $'\xd5' $'\xd6' $'\xd7' $'\xd8' $'\xd9' $'\xda' $'\xdb' $'\xdc' $'\xdd' $'\xde' $'\xdf' $'\xe0' $'\xe1' $'\xe2' $'\xe3' $'\xe4' $'\xe5' $'\xe6' $'\xe7' $'\xe8' $'\xe9' $'\xea' $'\xeb' $'\xec' $'\xed' $'\xee' $'\xef' $'\xf0' $'\xf1' $'\xf2' $'\xf3' $'\xf4' $'\xf5' $'\xf6' $'\xf7' $'\xf8' $'\xf9' $'\xfa' $'\xfb' $'\xfc' $'\xfd' $'\xfe' $'\xff'; do OPTIND=1; getopts a o -$c; done 2>&1", b"zsh:1: bad option: -^\x00\nzsh:1: bad option: -^\x02\nzsh:1: bad option: -^\x04\nzsh:1: bad option: -^\x06\nzsh:1: bad option: -^\x08\nzsh:1: bad option: -^\n\nzsh:1: bad option: -^\x0c\nzsh:1: bad option: -^\x0e\nzsh:1: bad option: -^\x10\nzsh:1: bad option: -^\x12\nzsh:1: bad option: -^\x14\nzsh:1: bad option: -^\x16\nzsh:1: bad option: -^\x18\nzsh:1: bad option: -^\x1a\nzsh:1: bad option: -^\x1c\nzsh:1: bad option: -^\x1e\nzsh:1: bad option: -^ \nzsh:1: bad option: -^\"\nzsh:1: bad option: -^$\nzsh:1: bad option: -^&\nzsh:1: bad option: -^(\nzsh:1: bad option: -^*\nzsh:1: bad option: -^,\nzsh:1: bad option: -^.\nzsh:1: bad option: -^0\nzsh:1: bad option: -^2\nzsh:1: bad option: -^4\nzsh:1: bad option: -^6\nzsh:1: bad option: -^8\nzsh:1: bad option: -^:\nzsh:1: bad option: -^<\nzsh:1: bad option: -^>\n", b"", 1),
		("zf-getopts-c0/u8-p8", br"LC_ALL=C.UTF-8; setopt printeightbit; for c in $'\xc0' $'\xc1' $'\xc2' $'\xc3' $'\xc4' $'\xc5' $'\xc6' $'\xc7' $'\xc8' $'\xc9' $'\xca' $'\xcb' $'\xcc' $'\xcd' $'\xce' $'\xcf' $'\xd0' $'\xd1' $'\xd2' $'\xd3' $'\xd4' $'\xd5' $'\xd6' $'\xd7' $'\xd8' $'\xd9' $'\xda' $'\xdb' $'\xdc' $'\xdd' $'\xde' $'\xdf' $'\xe0' $'\xe1' $'\xe2' $'\xe3' $'\xe4' $'\xe5' $'\xe6' $'\xe7' $'\xe8' $'\xe9' $'\xea' $'\xeb' $'\xec' $'\xed' $'\xee' $'\xef' $'\xf0' $'\xf1' $'\xf2' $'\xf3' $'\xf4' $'\xf5' $'\xf6' $'\xf7' $'\xf8' $'\xf9' $'\xfa' $'\xfb' $'\xfc' $'\xfd' $'\xfe' $'\xff'; do OPTIND=1; getopts a o -$c; done 2>&1", b"zsh:1: bad option: -^\x00\nzsh:1: bad option: -^\x02\nzsh:1: bad option: -^\x04\nzsh:1: bad option: -^\x06\nzsh:1: bad option: -^\x08\nzsh:1: bad option: -^\n\nzsh:1: bad option: -^\x0c\nzsh:1: bad option: -^\x0e\nzsh:1: bad option: -^\x10\nzsh:1: bad option: -^\x12\nzsh:1: bad option: -^\x14\nzsh:1: bad option: -^\x16\nzsh:1: bad option: -^\x18\nzsh:1: bad option: -^\x1a\nzsh:1: bad option: -^\x1c\nzsh:1: bad option: -^\x1e\nzsh:1: bad option: -^ \nzsh:1: bad option: -^\"\nzsh:1: bad option: -^$\nzsh:1: bad option: -^&\nzsh:1: bad option: -^(\nzsh:1: bad option: -^*\nzsh:1: bad option: -^,\nzsh:1: bad option: -^.\nzsh:1: bad option: -^0\nzsh:1: bad option: -^2\nzsh:1: bad option: -^4\nzsh:1: bad option: -^6\nzsh:1: bad option: -^8\nzsh:1: bad option: -^:\nzsh:1: bad option: -^<\nzsh:1: bad option: -^>\n", b"", 1),
		("zf-print-00/C", br"LC_ALL=C; for c in $'\x00' $'\x01' $'\x02' $'\x03' $'\x04' $'\x05' $'\x06' $'\x07' $'\x08' $'\x09' $'\x0a' $'\x0b' $'\x0c' $'\x0d' $'\x0e' $'\x0f' $'\x10' $'\x11' $'\x12' $'\x13' $'\x14' $'\x15' $'\x16' $'\x17' $'\x18' $'\x19' $'\x1a' $'\x1b' $'\x1c' $'\x1d' $'\x1e' $'\x1f' $'\x20' $'\x21' $'\x22' $'\x23' $'\x24' $'\x25' $'\x26' $'\x27' $'\x28' $'\x29' $'\x2a' $'\x2b' $'\x2c' $'\x2d' $'\x2e' $'\x2f' $'\x30' $'\x31' $'\x32' $'\x33' $'\x34' $'\x35' $'\x36' $'\x37' $'\x38' $'\x39' $'\x3a' $'\x3b' $'\x3c' $'\x3d' $'\x3e' $'\x3f'; do print -$c; done 2>&1", b"zsh:print:1: bad option: -^@\nzsh:print:1: bad option: -^A\nzsh:print:1: bad option: -^B\nzsh:print:1: bad option: -^C\nzsh:print:1: bad option: -^D\nzsh:print:1: bad option: -^E\nzsh:print:1: bad option: -^F\nzsh:print:1: bad option: -^G\nzsh:print:1: bad option: -^H\nzsh:print:1: bad option: -\\t\nzsh:print:1: bad option: -\\n\nzsh:print:1: bad option: -^K\nzsh:print:1: bad option: -^L\nzsh:print:1: bad option: -^M\nzsh:print:1: bad option: -^N\nzsh:print:1: bad option: -^O\nzsh:print:1: bad option: -^P\nzsh:print:1: bad option: -^Q\nzsh:print:1: bad option: -^R\nzsh:print:1: bad option: -^S\nzsh:print:1: bad option: -^T\nzsh:print:1: bad option: -^U\nzsh:print:1: bad option: -^V\nzsh:print:1: bad option: -^W\nzsh:print:1: bad option: -^X\nzsh:print:1: bad option: -^Y\nzsh:print:1: bad option: -^Z\nzsh:print:1: bad option: -^[\nzsh:print:1: bad option: -^\\\nzsh:print:1: bad option: -^]\nzsh:print:1: bad option: -^^\nzsh:print:1: bad option: -^_\nzsh:print:1: bad option: - \nzsh:print:1: bad option: -!\nzsh:print:1: bad option: -\"\nzsh:print:1: bad option: -#\nzsh:print:1: bad option: -$\nzsh:print:1: bad option: -%\nzsh:print:1: bad option: -&\nzsh:print:1: bad option: -'\nzsh:print:1: bad option: -(\nzsh:print:1: bad option: -)\nzsh:print:1: bad option: -*\nzsh:print:1: bad option: -+\nzsh:print:1: bad option: -,\n\nzsh:print:1: bad option: -.\nzsh:print:1: bad option: -/\n-0\n-1\n-2\n-3\n-4\n-5\n-6\n-7\n-8\n-9\n\nzsh:print:1: bad option: -;\nzsh:print:1: bad option: -<\nzsh:print:1: bad option: -=\nzsh:print:1: bad option: ->\nzsh:print:1: bad option: -?\n", b"", 1),
		("zf-print-00/u8", br"LC_ALL=C.UTF-8; for c in $'\x00' $'\x01' $'\x02' $'\x03' $'\x04' $'\x05' $'\x06' $'\x07' $'\x08' $'\x09' $'\x0a' $'\x0b' $'\x0c' $'\x0d' $'\x0e' $'\x0f' $'\x10' $'\x11' $'\x12' $'\x13' $'\x14' $'\x15' $'\x16' $'\x17' $'\x18' $'\x19' $'\x1a' $'\x1b' $'\x1c' $'\x1d' $'\x1e' $'\x1f' $'\x20' $'\x21' $'\x22' $'\x23' $'\x24' $'\x25' $'\x26' $'\x27' $'\x28' $'\x29' $'\x2a' $'\x2b' $'\x2c' $'\x2d' $'\x2e' $'\x2f' $'\x30' $'\x31' $'\x32' $'\x33' $'\x34' $'\x35' $'\x36' $'\x37' $'\x38' $'\x39' $'\x3a' $'\x3b' $'\x3c' $'\x3d' $'\x3e' $'\x3f'; do print -$c; done 2>&1", b"zsh:print:1: bad option: -^@\nzsh:print:1: bad option: -^A\nzsh:print:1: bad option: -^B\nzsh:print:1: bad option: -^C\nzsh:print:1: bad option: -^D\nzsh:print:1: bad option: -^E\nzsh:print:1: bad option: -^F\nzsh:print:1: bad option: -^G\nzsh:print:1: bad option: -^H\nzsh:print:1: bad option: -\\t\nzsh:print:1: bad option: -\\n\nzsh:print:1: bad option: -^K\nzsh:print:1: bad option: -^L\nzsh:print:1: bad option: -^M\nzsh:print:1: bad option: -^N\nzsh:print:1: bad option: -^O\nzsh:print:1: bad option: -^P\nzsh:print:1: bad option: -^Q\nzsh:print:1: bad option: -^R\nzsh:print:1: bad option: -^S\nzsh:print:1: bad option: -^T\nzsh:print:1: bad option: -^U\nzsh:print:1: bad option: -^V\nzsh:print:1: bad option: -^W\nzsh:print:1: bad option: -^X\nzsh:print:1: bad option: -^Y\nzsh:print:1: bad option: -^Z\nzsh:print:1: bad option: -^[\nzsh:print:1: bad option: -^\\\nzsh:print:1: bad option: -^]\nzsh:print:1: bad option: -^^\nzsh:print:1: bad option: -^_\nzsh:print:1: bad option: - \nzsh:print:1: bad option: -!\nzsh:print:1: bad option: -\"\nzsh:print:1: bad option: -#\nzsh:print:1: bad option: -$\nzsh:print:1: bad option: -%\nzsh:print:1: bad option: -&\nzsh:print:1: bad option: -'\nzsh:print:1: bad option: -(\nzsh:print:1: bad option: -)\nzsh:print:1: bad option: -*\nzsh:print:1: bad option: -+\nzsh:print:1: bad option: -,\n\nzsh:print:1: bad option: -.\nzsh:print:1: bad option: -/\n-0\n-1\n-2\n-3\n-4\n-5\n-6\n-7\n-8\n-9\n\nzsh:print:1: bad option: -;\nzsh:print:1: bad option: -<\nzsh:print:1: bad option: -=\nzsh:print:1: bad option: ->\nzsh:print:1: bad option: -?\n", b"", 1),
		("zf-print-00/C-p8", br"LC_ALL=C; setopt printeightbit; for c in $'\x00' $'\x01' $'\x02' $'\x03' $'\x04' $'\x05' $'\x06' $'\x07' $'\x08' $'\x09' $'\x0a' $'\x0b' $'\x0c' $'\x0d' $'\x0e' $'\x0f' $'\x10' $'\x11' $'\x12' $'\x13' $'\x14' $'\x15' $'\x16' $'\x17' $'\x18' $'\x19' $'\x1a' $'\x1b' $'\x1c' $'\x1d' $'\x1e' $'\x1f' $'\x20' $'\x21' $'\x22' $'\x23' $'\x24' $'\x25' $'\x26' $'\x27' $'\x28' $'\x29' $'\x2a' $'\x2b' $'\x2c' $'\x2d' $'\x2e' $'\x2f' $'\x30' $'\x31' $'\x32' $'\x33' $'\x34' $'\x35' $'\x36' $'\x37' $'\x38' $'\x39' $'\x3a' $'\x3b' $'\x3c' $'\x3d' $'\x3e' $'\x3f'; do print -$c; done 2>&1", b"zsh:print:1: bad option: -^@\nzsh:print:1: bad option: -^A\nzsh:print:1: bad option: -^B\nzsh:print:1: bad option: -^C\nzsh:print:1: bad option: -^D\nzsh:print:1: bad option: -^E\nzsh:print:1: bad option: -^F\nzsh:print:1: bad option: -^G\nzsh:print:1: bad option: -^H\nzsh:print:1: bad option: -\\t\nzsh:print:1: bad option: -\\n\nzsh:print:1: bad option: -^K\nzsh:print:1: bad option: -^L\nzsh:print:1: bad option: -^M\nzsh:print:1: bad option: -^N\nzsh:print:1: bad option: -^O\nzsh:print:1: bad option: -^P\nzsh:print:1: bad option: -^Q\nzsh:print:1: bad option: -^R\nzsh:print:1: bad option: -^S\nzsh:print:1: bad option: -^T\nzsh:print:1: bad option: -^U\nzsh:print:1: bad option: -^V\nzsh:print:1: bad option: -^W\nzsh:print:1: bad option: -^X\nzsh:print:1: bad option: -^Y\nzsh:print:1: bad option: -^Z\nzsh:print:1: bad option: -^[\nzsh:print:1: bad option: -^\\\nzsh:print:1: bad option: -^]\nzsh:print:1: bad option: -^^\nzsh:print:1: bad option: -^_\nzsh:print:1: bad option: - \nzsh:print:1: bad option: -!\nzsh:print:1: bad option: -\"\nzsh:print:1: bad option: -#\nzsh:print:1: bad option: -$\nzsh:print:1: bad option: -%\nzsh:print:1: bad option: -&\nzsh:print:1: bad option: -'\nzsh:print:1: bad option: -(\nzsh:print:1: bad option: -)\nzsh:print:1: bad option: -*\nzsh:print:1: bad option: -+\nzsh:print:1: bad option: -,\n\nzsh:print:1: bad option: -.\nzsh:print:1: bad option: -/\n-0\n-1\n-2\n-3\n-4\n-5\n-6\n-7\n-8\n-9\n\nzsh:print:1: bad option: -;\nzsh:print:1: bad option: -<\nzsh:print:1: bad option: -=\nzsh:print:1: bad option: ->\nzsh:print:1: bad option: -?\n", b"", 1),
		("zf-print-00/u8-p8", br"LC_ALL=C.UTF-8; setopt printeightbit; for c in $'\x00' $'\x01' $'\x02' $'\x03' $'\x04' $'\x05' $'\x06' $'\x07' $'\x08' $'\x09' $'\x0a' $'\x0b' $'\x0c' $'\x0d' $'\x0e' $'\x0f' $'\x10' $'\x11' $'\x12' $'\x13' $'\x14' $'\x15' $'\x16' $'\x17' $'\x18' $'\x19' $'\x1a' $'\x1b' $'\x1c' $'\x1d' $'\x1e' $'\x1f' $'\x20' $'\x21' $'\x22' $'\x23' $'\x24' $'\x25' $'\x26' $'\x27' $'\x28' $'\x29' $'\x2a' $'\x2b' $'\x2c' $'\x2d' $'\x2e' $'\x2f' $'\x30' $'\x31' $'\x32' $'\x33' $'\x34' $'\x35' $'\x36' $'\x37' $'\x38' $'\x39' $'\x3a' $'\x3b' $'\x3c' $'\x3d' $'\x3e' $'\x3f'; do print -$c; done 2>&1", b"zsh:print:1: bad option: -^@\nzsh:print:1: bad option: -^A\nzsh:print:1: bad option: -^B\nzsh:print:1: bad option: -^C\nzsh:print:1: bad option: -^D\nzsh:print:1: bad option: -^E\nzsh:print:1: bad option: -^F\nzsh:print:1: bad option: -^G\nzsh:print:1: bad option: -^H\nzsh:print:1: bad option: -\\t\nzsh:print:1: bad option: -\\n\nzsh:print:1: bad option: -^K\nzsh:print:1: bad option: -^L\nzsh:print:1: bad option: -^M\nzsh:print:1: bad option: -^N\nzsh:print:1: bad option: -^O\nzsh:print:1: bad option: -^P\nzsh:print:1: bad option: -^Q\nzsh:print:1: bad option: -^R\nzsh:print:1: bad option: -^S\nzsh:print:1: bad option: -^T\nzsh:print:1: bad option: -^U\nzsh:print:1: bad option: -^V\nzsh:print:1: bad option: -^W\nzsh:print:1: bad option: -^X\nzsh:print:1: bad option: -^Y\nzsh:print:1: bad option: -^Z\nzsh:print:1: bad option: -^[\nzsh:print:1: bad option: -^\\\nzsh:print:1: bad option: -^]\nzsh:print:1: bad option: -^^\nzsh:print:1: bad option: -^_\nzsh:print:1: bad option: - \nzsh:print:1: bad option: -!\nzsh:print:1: bad option: -\"\nzsh:print:1: bad option: -#\nzsh:print:1: bad option: -$\nzsh:print:1: bad option: -%\nzsh:print:1: bad option: -&\nzsh:print:1: bad option: -'\nzsh:print:1: bad option: -(\nzsh:print:1: bad option: -)\nzsh:print:1: bad option: -*\nzsh:print:1: bad option: -+\nzsh:print:1: bad option: -,\n\nzsh:print:1: bad option: -.\nzsh:print:1: bad option: -/\n-0\n-1\n-2\n-3\n-4\n-5\n-6\n-7\n-8\n-9\n\nzsh:print:1: bad option: -;\nzsh:print:1: bad option: -<\nzsh:print:1: bad option: -=\nzsh:print:1: bad option: ->\nzsh:print:1: bad option: -?\n", b"", 1),
		("zf-print-40/C", br"LC_ALL=C; for c in $'\x40' $'\x41' $'\x42' $'\x43' $'\x44' $'\x45' $'\x46' $'\x47' $'\x48' $'\x49' $'\x4a' $'\x4b' $'\x4c' $'\x4d' $'\x4e' $'\x4f' $'\x50' $'\x51' $'\x52' $'\x53' $'\x54' $'\x55' $'\x56' $'\x57' $'\x58' $'\x59' $'\x5a' $'\x5b' $'\x5c' $'\x5d' $'\x5e' $'\x5f' $'\x60' $'\x61' $'\x62' $'\x63' $'\x64' $'\x65' $'\x66' $'\x67' $'\x68' $'\x69' $'\x6a' $'\x6b' $'\x6c' $'\x6d' $'\x6e' $'\x6f' $'\x70' $'\x71' $'\x72' $'\x73' $'\x74' $'\x75' $'\x76' $'\x77' $'\x78' $'\x79' $'\x7a' $'\x7b' $'\x7c' $'\x7d' $'\x7e' $'\x7f'; do print -$c; done 2>&1", b"zsh:print:1: bad option: -@\nzsh:print:1: bad option: -A\nzsh:print:1: bad option: -B\nzsh:print:1: argument expected: -C\n\nzsh:print:1: bad option: -E\nzsh:print:1: bad option: -F\nzsh:print:1: bad option: -G\nzsh:print:1: bad option: -H\nzsh:print:1: bad option: -I\nzsh:print:1: bad option: -J\nzsh:print:1: bad option: -K\nzsh:print:1: bad option: -L\nzsh:print:1: bad option: -M\n\x00\n\nzsh:print:1: bad option: -Q\n\nzsh:print:1: bad option: -T\nzsh:print:1: bad option: -U\nzsh:print:1: bad option: -V\nzsh:print:1: bad option: -W\nzsh:print:1: argument expected: -X\nzsh:print:1: bad option: -Y\nzsh:print:1: bad option: -Z\nzsh:print:1: bad option: -[\nzsh:print:1: bad option: -\\\nzsh:print:1: bad option: -]\nzsh:print:1: bad option: -^\nzsh:print:1: bad option: -_\nzsh:print:1: bad option: -`\n\n\nzsh:print:1: bad option: -d\nzsh:print:1: bad option: -e\nzsh:print:1: argument expected: -f\nzsh:print:1: bad option: -g\nzsh:print:1: bad option: -h\n\nzsh:print:1: bad option: -j\nzsh:print:1: bad option: -k\n\nzsh:print:1: no pattern specified\n\nzsh:print:1: -p: no coprocess\nzsh:print:1: bad option: -q\n\nzsh:print:1: bad option: -t\nzsh:print:1: argument expected: -u\nzsh:print:1: argument expected: -v\nzsh:print:1: bad option: -w\nzsh:print:1: argument expected: -x\nzsh:print:1: bad option: -y\nzsh:print:1: bad option: -{\nzsh:print:1: bad option: -|\nzsh:print:1: bad option: -}\nzsh:print:1: bad option: -~\nzsh:print:1: bad option: -^?\n", b"", 1),
		("zf-print-40/u8", br"LC_ALL=C.UTF-8; for c in $'\x40' $'\x41' $'\x42' $'\x43' $'\x44' $'\x45' $'\x46' $'\x47' $'\x48' $'\x49' $'\x4a' $'\x4b' $'\x4c' $'\x4d' $'\x4e' $'\x4f' $'\x50' $'\x51' $'\x52' $'\x53' $'\x54' $'\x55' $'\x56' $'\x57' $'\x58' $'\x59' $'\x5a' $'\x5b' $'\x5c' $'\x5d' $'\x5e' $'\x5f' $'\x60' $'\x61' $'\x62' $'\x63' $'\x64' $'\x65' $'\x66' $'\x67' $'\x68' $'\x69' $'\x6a' $'\x6b' $'\x6c' $'\x6d' $'\x6e' $'\x6f' $'\x70' $'\x71' $'\x72' $'\x73' $'\x74' $'\x75' $'\x76' $'\x77' $'\x78' $'\x79' $'\x7a' $'\x7b' $'\x7c' $'\x7d' $'\x7e' $'\x7f'; do print -$c; done 2>&1", b"zsh:print:1: bad option: -@\nzsh:print:1: bad option: -A\nzsh:print:1: bad option: -B\nzsh:print:1: argument expected: -C\n\nzsh:print:1: bad option: -E\nzsh:print:1: bad option: -F\nzsh:print:1: bad option: -G\nzsh:print:1: bad option: -H\nzsh:print:1: bad option: -I\nzsh:print:1: bad option: -J\nzsh:print:1: bad option: -K\nzsh:print:1: bad option: -L\nzsh:print:1: bad option: -M\n\x00\n\nzsh:print:1: bad option: -Q\n\nzsh:print:1: bad option: -T\nzsh:print:1: bad option: -U\nzsh:print:1: bad option: -V\nzsh:print:1: bad option: -W\nzsh:print:1: argument expected: -X\nzsh:print:1: bad option: -Y\nzsh:print:1: bad option: -Z\nzsh:print:1: bad option: -[\nzsh:print:1: bad option: -\\\nzsh:print:1: bad option: -]\nzsh:print:1: bad option: -^\nzsh:print:1: bad option: -_\nzsh:print:1: bad option: -`\n\n\nzsh:print:1: bad option: -d\nzsh:print:1: bad option: -e\nzsh:print:1: argument expected: -f\nzsh:print:1: bad option: -g\nzsh:print:1: bad option: -h\n\nzsh:print:1: bad option: -j\nzsh:print:1: bad option: -k\n\nzsh:print:1: no pattern specified\n\nzsh:print:1: -p: no coprocess\nzsh:print:1: bad option: -q\n\nzsh:print:1: bad option: -t\nzsh:print:1: argument expected: -u\nzsh:print:1: argument expected: -v\nzsh:print:1: bad option: -w\nzsh:print:1: argument expected: -x\nzsh:print:1: bad option: -y\nzsh:print:1: bad option: -{\nzsh:print:1: bad option: -|\nzsh:print:1: bad option: -}\nzsh:print:1: bad option: -~\nzsh:print:1: bad option: -^?\n", b"", 1),
		("zf-print-40/C-p8", br"LC_ALL=C; setopt printeightbit; for c in $'\x40' $'\x41' $'\x42' $'\x43' $'\x44' $'\x45' $'\x46' $'\x47' $'\x48' $'\x49' $'\x4a' $'\x4b' $'\x4c' $'\x4d' $'\x4e' $'\x4f' $'\x50' $'\x51' $'\x52' $'\x53' $'\x54' $'\x55' $'\x56' $'\x57' $'\x58' $'\x59' $'\x5a' $'\x5b' $'\x5c' $'\x5d' $'\x5e' $'\x5f' $'\x60' $'\x61' $'\x62' $'\x63' $'\x64' $'\x65' $'\x66' $'\x67' $'\x68' $'\x69' $'\x6a' $'\x6b' $'\x6c' $'\x6d' $'\x6e' $'\x6f' $'\x70' $'\x71' $'\x72' $'\x73' $'\x74' $'\x75' $'\x76' $'\x77' $'\x78' $'\x79' $'\x7a' $'\x7b' $'\x7c' $'\x7d' $'\x7e' $'\x7f'; do print -$c; done 2>&1", b"zsh:print:1: bad option: -@\nzsh:print:1: bad option: -A\nzsh:print:1: bad option: -B\nzsh:print:1: argument expected: -C\n\nzsh:print:1: bad option: -E\nzsh:print:1: bad option: -F\nzsh:print:1: bad option: -G\nzsh:print:1: bad option: -H\nzsh:print:1: bad option: -I\nzsh:print:1: bad option: -J\nzsh:print:1: bad option: -K\nzsh:print:1: bad option: -L\nzsh:print:1: bad option: -M\n\x00\n\nzsh:print:1: bad option: -Q\n\nzsh:print:1: bad option: -T\nzsh:print:1: bad option: -U\nzsh:print:1: bad option: -V\nzsh:print:1: bad option: -W\nzsh:print:1: argument expected: -X\nzsh:print:1: bad option: -Y\nzsh:print:1: bad option: -Z\nzsh:print:1: bad option: -[\nzsh:print:1: bad option: -\\\nzsh:print:1: bad option: -]\nzsh:print:1: bad option: -^\nzsh:print:1: bad option: -_\nzsh:print:1: bad option: -`\n\n\nzsh:print:1: bad option: -d\nzsh:print:1: bad option: -e\nzsh:print:1: argument expected: -f\nzsh:print:1: bad option: -g\nzsh:print:1: bad option: -h\n\nzsh:print:1: bad option: -j\nzsh:print:1: bad option: -k\n\nzsh:print:1: no pattern specified\n\nzsh:print:1: -p: no coprocess\nzsh:print:1: bad option: -q\n\nzsh:print:1: bad option: -t\nzsh:print:1: argument expected: -u\nzsh:print:1: argument expected: -v\nzsh:print:1: bad option: -w\nzsh:print:1: argument expected: -x\nzsh:print:1: bad option: -y\nzsh:print:1: bad option: -{\nzsh:print:1: bad option: -|\nzsh:print:1: bad option: -}\nzsh:print:1: bad option: -~\nzsh:print:1: bad option: -^?\n", b"", 1),
		("zf-print-40/u8-p8", br"LC_ALL=C.UTF-8; setopt printeightbit; for c in $'\x40' $'\x41' $'\x42' $'\x43' $'\x44' $'\x45' $'\x46' $'\x47' $'\x48' $'\x49' $'\x4a' $'\x4b' $'\x4c' $'\x4d' $'\x4e' $'\x4f' $'\x50' $'\x51' $'\x52' $'\x53' $'\x54' $'\x55' $'\x56' $'\x57' $'\x58' $'\x59' $'\x5a' $'\x5b' $'\x5c' $'\x5d' $'\x5e' $'\x5f' $'\x60' $'\x61' $'\x62' $'\x63' $'\x64' $'\x65' $'\x66' $'\x67' $'\x68' $'\x69' $'\x6a' $'\x6b' $'\x6c' $'\x6d' $'\x6e' $'\x6f' $'\x70' $'\x71' $'\x72' $'\x73' $'\x74' $'\x75' $'\x76' $'\x77' $'\x78' $'\x79' $'\x7a' $'\x7b' $'\x7c' $'\x7d' $'\x7e' $'\x7f'; do print -$c; done 2>&1", b"zsh:print:1: bad option: -@\nzsh:print:1: bad option: -A\nzsh:print:1: bad option: -B\nzsh:print:1: argument expected: -C\n\nzsh:print:1: bad option: -E\nzsh:print:1: bad option: -F\nzsh:print:1: bad option: -G\nzsh:print:1: bad option: -H\nzsh:print:1: bad option: -I\nzsh:print:1: bad option: -J\nzsh:print:1: bad option: -K\nzsh:print:1: bad option: -L\nzsh:print:1: bad option: -M\n\x00\n\nzsh:print:1: bad option: -Q\n\nzsh:print:1: bad option: -T\nzsh:print:1: bad option: -U\nzsh:print:1: bad option: -V\nzsh:print:1: bad option: -W\nzsh:print:1: argument expected: -X\nzsh:print:1: bad option: -Y\nzsh:print:1: bad option: -Z\nzsh:print:1: bad option: -[\nzsh:print:1: bad option: -\\\nzsh:print:1: bad option: -]\nzsh:print:1: bad option: -^\nzsh:print:1: bad option: -_\nzsh:print:1: bad option: -`\n\n\nzsh:print:1: bad option: -d\nzsh:print:1: bad option: -e\nzsh:print:1: argument expected: -f\nzsh:print:1: bad option: -g\nzsh:print:1: bad option: -h\n\nzsh:print:1: bad option: -j\nzsh:print:1: bad option: -k\n\nzsh:print:1: no pattern specified\n\nzsh:print:1: -p: no coprocess\nzsh:print:1: bad option: -q\n\nzsh:print:1: bad option: -t\nzsh:print:1: argument expected: -u\nzsh:print:1: argument expected: -v\nzsh:print:1: bad option: -w\nzsh:print:1: argument expected: -x\nzsh:print:1: bad option: -y\nzsh:print:1: bad option: -{\nzsh:print:1: bad option: -|\nzsh:print:1: bad option: -}\nzsh:print:1: bad option: -~\nzsh:print:1: bad option: -^?\n", b"", 1),
		("zf-print-80/C", br"LC_ALL=C; for c in $'\x80' $'\x81' $'\x82' $'\x83' $'\x84' $'\x85' $'\x86' $'\x87' $'\x88' $'\x89' $'\x8a' $'\x8b' $'\x8c' $'\x8d' $'\x8e' $'\x8f' $'\x90' $'\x91' $'\x92' $'\x93' $'\x94' $'\x95' $'\x96' $'\x97' $'\x98' $'\x99' $'\x9a' $'\x9b' $'\x9c' $'\x9d' $'\x9e' $'\x9f' $'\xa0' $'\xa1' $'\xa2' $'\xa3' $'\xa4' $'\xa5' $'\xa6' $'\xa7' $'\xa8' $'\xa9' $'\xaa' $'\xab' $'\xac' $'\xad' $'\xae' $'\xaf' $'\xb0' $'\xb1' $'\xb2' $'\xb3' $'\xb4' $'\xb5' $'\xb6' $'\xb7' $'\xb8' $'\xb9' $'\xba' $'\xbb' $'\xbc' $'\xbd' $'\xbe' $'\xbf'; do print -$c; done 2>&1", b"zsh:print:1: bad option: -\\M-@\nzsh:print:1: bad option: -\\M-A\nzsh:print:1: bad option: -\\M-B\nzsh:print:1: bad option: -\\M-C\nzsh:print:1: bad option: -\\M-D\nzsh:print:1: bad option: -\\M-E\nzsh:print:1: bad option: -\\M-F\nzsh:print:1: bad option: -\\M-G\nzsh:print:1: bad option: -\\M-H\nzsh:print:1: bad option: -\\M-I\nzsh:print:1: bad option: -\\M-J\nzsh:print:1: bad option: -\\M-K\nzsh:print:1: bad option: -\\M-L\nzsh:print:1: bad option: -\\M-M\nzsh:print:1: bad option: -\\M-N\nzsh:print:1: bad option: -\\M-O\nzsh:print:1: bad option: -\\M-P\nzsh:print:1: bad option: -\\M-Q\nzsh:print:1: bad option: -\\M-R\nzsh:print:1: bad option: -\\M-S\nzsh:print:1: bad option: -\\M-T\nzsh:print:1: bad option: -\\M-U\nzsh:print:1: bad option: -\\M-V\nzsh:print:1: bad option: -\\M-W\nzsh:print:1: bad option: -\\M-X\nzsh:print:1: bad option: -\\M-Y\nzsh:print:1: bad option: -\\M-Z\nzsh:print:1: bad option: -\\M-[\nzsh:print:1: bad option: -\\M-\\\nzsh:print:1: bad option: -\\M-]\nzsh:print:1: bad option: -\\M-^\nzsh:print:1: bad option: -\\M-_\nzsh:print:1: bad option: -\\M-`\nzsh:print:1: bad option: -\\M-a\nzsh:print:1: bad option: -\\M-b\nzsh:print:1: bad option: -\\M-c\nzsh:print:1: bad option: -\\M-d\nzsh:print:1: bad option: -\\M-e\nzsh:print:1: bad option: -\\M-f\nzsh:print:1: bad option: -\\M-g\nzsh:print:1: bad option: -\\M-h\nzsh:print:1: bad option: -\\M-i\nzsh:print:1: bad option: -\\M-j\nzsh:print:1: bad option: -\\M-k\nzsh:print:1: bad option: -\\M-l\nzsh:print:1: bad option: -\\M-m\nzsh:print:1: bad option: -\\M-n\nzsh:print:1: bad option: -\\M-o\nzsh:print:1: bad option: -\\M-p\nzsh:print:1: bad option: -\\M-q\nzsh:print:1: bad option: -\\M-r\nzsh:print:1: bad option: -\\M-s\nzsh:print:1: bad option: -\\M-t\nzsh:print:1: bad option: -\\M-u\nzsh:print:1: bad option: -\\M-v\nzsh:print:1: bad option: -\\M-w\nzsh:print:1: bad option: -\\M-x\nzsh:print:1: bad option: -\\M-y\nzsh:print:1: bad option: -\\M-z\nzsh:print:1: bad option: -\\M-{\nzsh:print:1: bad option: -\\M-|\nzsh:print:1: bad option: -\\M-}\nzsh:print:1: bad option: -\\M-~\nzsh:print:1: bad option: -\\M-^?\n", b"", 1),
		("zf-print-80/u8", br"LC_ALL=C.UTF-8; for c in $'\x80' $'\x81' $'\x82' $'\x83' $'\x84' $'\x85' $'\x86' $'\x87' $'\x88' $'\x89' $'\x8a' $'\x8b' $'\x8c' $'\x8d' $'\x8e' $'\x8f' $'\x90' $'\x91' $'\x92' $'\x93' $'\x94' $'\x95' $'\x96' $'\x97' $'\x98' $'\x99' $'\x9a' $'\x9b' $'\x9c' $'\x9d' $'\x9e' $'\x9f' $'\xa0' $'\xa1' $'\xa2' $'\xa3' $'\xa4' $'\xa5' $'\xa6' $'\xa7' $'\xa8' $'\xa9' $'\xaa' $'\xab' $'\xac' $'\xad' $'\xae' $'\xaf' $'\xb0' $'\xb1' $'\xb2' $'\xb3' $'\xb4' $'\xb5' $'\xb6' $'\xb7' $'\xb8' $'\xb9' $'\xba' $'\xbb' $'\xbc' $'\xbd' $'\xbe' $'\xbf'; do print -$c; done 2>&1", b"zsh:print:1: bad option: -\\M-@\nzsh:print:1: bad option: -\\M-A\nzsh:print:1: bad option: -\\M-B\nzsh:print:1: bad option: -\\M-C\nzsh:print:1: bad option: -\\M-D\nzsh:print:1: bad option: -\\M-E\nzsh:print:1: bad option: -\\M-F\nzsh:print:1: bad option: -\\M-G\nzsh:print:1: bad option: -\\M-H\nzsh:print:1: bad option: -\\M-I\nzsh:print:1: bad option: -\\M-J\nzsh:print:1: bad option: -\\M-K\nzsh:print:1: bad option: -\\M-L\nzsh:print:1: bad option: -\\M-M\nzsh:print:1: bad option: -\\M-N\nzsh:print:1: bad option: -\\M-O\nzsh:print:1: bad option: -\\M-P\nzsh:print:1: bad option: -\\M-Q\nzsh:print:1: bad option: -\\M-R\nzsh:print:1: bad option: -\\M-S\nzsh:print:1: bad option: -\\M-T\nzsh:print:1: bad option: -\\M-U\nzsh:print:1: bad option: -\\M-V\nzsh:print:1: bad option: -\\M-W\nzsh:print:1: bad option: -\\M-X\nzsh:print:1: bad option: -\\M-Y\nzsh:print:1: bad option: -\\M-Z\nzsh:print:1: bad option: -\\M-[\nzsh:print:1: bad option: -\\M-\\\nzsh:print:1: bad option: -\\M-]\nzsh:print:1: bad option: -\\M-^\nzsh:print:1: bad option: -\\M-_\nzsh:print:1: bad option: -\\M-`\nzsh:print:1: bad option: -\\M-a\nzsh:print:1: bad option: -\\M-b\nzsh:print:1: bad option: -\\M-c\nzsh:print:1: bad option: -\\M-d\nzsh:print:1: bad option: -\\M-e\nzsh:print:1: bad option: -\\M-f\nzsh:print:1: bad option: -\\M-g\nzsh:print:1: bad option: -\\M-h\nzsh:print:1: bad option: -\\M-i\nzsh:print:1: bad option: -\\M-j\nzsh:print:1: bad option: -\\M-k\nzsh:print:1: bad option: -\\M-l\nzsh:print:1: bad option: -\\M-m\nzsh:print:1: bad option: -\\M-n\nzsh:print:1: bad option: -\\M-o\nzsh:print:1: bad option: -\\M-p\nzsh:print:1: bad option: -\\M-q\nzsh:print:1: bad option: -\\M-r\nzsh:print:1: bad option: -\\M-s\nzsh:print:1: bad option: -\\M-t\nzsh:print:1: bad option: -\\M-u\nzsh:print:1: bad option: -\\M-v\nzsh:print:1: bad option: -\\M-w\nzsh:print:1: bad option: -\\M-x\nzsh:print:1: bad option: -\\M-y\nzsh:print:1: bad option: -\\M-z\nzsh:print:1: bad option: -\\M-{\nzsh:print:1: bad option: -\\M-|\nzsh:print:1: bad option: -\\M-}\nzsh:print:1: bad option: -\\M-~\nzsh:print:1: bad option: -\\M-^?\n", b"", 1),
		("zf-print-80/C-p8", br"LC_ALL=C; setopt printeightbit; for c in $'\x80' $'\x81' $'\x82' $'\x83' $'\x84' $'\x85' $'\x86' $'\x87' $'\x88' $'\x89' $'\x8a' $'\x8b' $'\x8c' $'\x8d' $'\x8e' $'\x8f' $'\x90' $'\x91' $'\x92' $'\x93' $'\x94' $'\x95' $'\x96' $'\x97' $'\x98' $'\x99' $'\x9a' $'\x9b' $'\x9c' $'\x9d' $'\x9e' $'\x9f' $'\xa0' $'\xa1' $'\xa2' $'\xa3' $'\xa4' $'\xa5' $'\xa6' $'\xa7' $'\xa8' $'\xa9' $'\xaa' $'\xab' $'\xac' $'\xad' $'\xae' $'\xaf' $'\xb0' $'\xb1' $'\xb2' $'\xb3' $'\xb4' $'\xb5' $'\xb6' $'\xb7' $'\xb8' $'\xb9' $'\xba' $'\xbb' $'\xbc' $'\xbd' $'\xbe' $'\xbf'; do print -$c; done 2>&1", b"zsh:print:1: bad option: -\xc0\nzsh:print:1: bad option: -\xc1\nzsh:print:1: bad option: -\xc2\nzsh:print:1: bad option: -\xc3\nzsh:print:1: bad option: -\xc4\nzsh:print:1: bad option: -\xc5\nzsh:print:1: bad option: -\xc6\nzsh:print:1: bad option: -\xc7\nzsh:print:1: bad option: -\xc8\nzsh:print:1: bad option: -\xc9\nzsh:print:1: bad option: -\xca\nzsh:print:1: bad option: -\xcb\nzsh:print:1: bad option: -\xcc\nzsh:print:1: bad option: -\xcd\nzsh:print:1: bad option: -\xce\nzsh:print:1: bad option: -\xcf\nzsh:print:1: bad option: -\xd0\nzsh:print:1: bad option: -\xd1\nzsh:print:1: bad option: -\xd2\nzsh:print:1: bad option: -\xd3\nzsh:print:1: bad option: -\xd4\nzsh:print:1: bad option: -\xd5\nzsh:print:1: bad option: -\xd6\nzsh:print:1: bad option: -\xd7\nzsh:print:1: bad option: -\xd8\nzsh:print:1: bad option: -\xd9\nzsh:print:1: bad option: -\xda\nzsh:print:1: bad option: -\xdb\nzsh:print:1: bad option: -\xdc\nzsh:print:1: bad option: -\xdd\nzsh:print:1: bad option: -\xde\nzsh:print:1: bad option: -\xdf\nzsh:print:1: bad option: -\xe0\nzsh:print:1: bad option: -\xe1\nzsh:print:1: bad option: -\xe2\nzsh:print:1: bad option: -\xe3\nzsh:print:1: bad option: -\xe4\nzsh:print:1: bad option: -\xe5\nzsh:print:1: bad option: -\xe6\nzsh:print:1: bad option: -\xe7\nzsh:print:1: bad option: -\xe8\nzsh:print:1: bad option: -\xe9\nzsh:print:1: bad option: -\xea\nzsh:print:1: bad option: -\xeb\nzsh:print:1: bad option: -\xec\nzsh:print:1: bad option: -\xed\nzsh:print:1: bad option: -\xee\nzsh:print:1: bad option: -\xef\nzsh:print:1: bad option: -\xf0\nzsh:print:1: bad option: -\xf1\nzsh:print:1: bad option: -\xf2\nzsh:print:1: bad option: -\xf3\nzsh:print:1: bad option: -\xf4\nzsh:print:1: bad option: -\xf5\nzsh:print:1: bad option: -\xf6\nzsh:print:1: bad option: -\xf7\nzsh:print:1: bad option: -\xf8\nzsh:print:1: bad option: -\xf9\nzsh:print:1: bad option: -\xfa\nzsh:print:1: bad option: -\xfb\nzsh:print:1: bad option: -\xfc\nzsh:print:1: bad option: -\xfd\nzsh:print:1: bad option: -\xfe\nzsh:print:1: bad option: -\xff\n", b"", 1),
		("zf-print-80/u8-p8", br"LC_ALL=C.UTF-8; setopt printeightbit; for c in $'\x80' $'\x81' $'\x82' $'\x83' $'\x84' $'\x85' $'\x86' $'\x87' $'\x88' $'\x89' $'\x8a' $'\x8b' $'\x8c' $'\x8d' $'\x8e' $'\x8f' $'\x90' $'\x91' $'\x92' $'\x93' $'\x94' $'\x95' $'\x96' $'\x97' $'\x98' $'\x99' $'\x9a' $'\x9b' $'\x9c' $'\x9d' $'\x9e' $'\x9f' $'\xa0' $'\xa1' $'\xa2' $'\xa3' $'\xa4' $'\xa5' $'\xa6' $'\xa7' $'\xa8' $'\xa9' $'\xaa' $'\xab' $'\xac' $'\xad' $'\xae' $'\xaf' $'\xb0' $'\xb1' $'\xb2' $'\xb3' $'\xb4' $'\xb5' $'\xb6' $'\xb7' $'\xb8' $'\xb9' $'\xba' $'\xbb' $'\xbc' $'\xbd' $'\xbe' $'\xbf'; do print -$c; done 2>&1", b"zsh:print:1: bad option: -\xc0\nzsh:print:1: bad option: -\xc1\nzsh:print:1: bad option: -\xc2\nzsh:print:1: bad option: -\xc3\nzsh:print:1: bad option: -\xc4\nzsh:print:1: bad option: -\xc5\nzsh:print:1: bad option: -\xc6\nzsh:print:1: bad option: -\xc7\nzsh:print:1: bad option: -\xc8\nzsh:print:1: bad option: -\xc9\nzsh:print:1: bad option: -\xca\nzsh:print:1: bad option: -\xcb\nzsh:print:1: bad option: -\xcc\nzsh:print:1: bad option: -\xcd\nzsh:print:1: bad option: -\xce\nzsh:print:1: bad option: -\xcf\nzsh:print:1: bad option: -\xd0\nzsh:print:1: bad option: -\xd1\nzsh:print:1: bad option: -\xd2\nzsh:print:1: bad option: -\xd3\nzsh:print:1: bad option: -\xd4\nzsh:print:1: bad option: -\xd5\nzsh:print:1: bad option: -\xd6\nzsh:print:1: bad option: -\xd7\nzsh:print:1: bad option: -\xd8\nzsh:print:1: bad option: -\xd9\nzsh:print:1: bad option: -\xda\nzsh:print:1: bad option: -\xdb\nzsh:print:1: bad option: -\xdc\nzsh:print:1: bad option: -\xdd\nzsh:print:1: bad option: -\xde\nzsh:print:1: bad option: -\xdf\nzsh:print:1: bad option: -\xe0\nzsh:print:1: bad option: -\xe1\nzsh:print:1: bad option: -\xe2\nzsh:print:1: bad option: -\xe3\nzsh:print:1: bad option: -\xe4\nzsh:print:1: bad option: -\xe5\nzsh:print:1: bad option: -\xe6\nzsh:print:1: bad option: -\xe7\nzsh:print:1: bad option: -\xe8\nzsh:print:1: bad option: -\xe9\nzsh:print:1: bad option: -\xea\nzsh:print:1: bad option: -\xeb\nzsh:print:1: bad option: -\xec\nzsh:print:1: bad option: -\xed\nzsh:print:1: bad option: -\xee\nzsh:print:1: bad option: -\xef\nzsh:print:1: bad option: -\xf0\nzsh:print:1: bad option: -\xf1\nzsh:print:1: bad option: -\xf2\nzsh:print:1: bad option: -\xf3\nzsh:print:1: bad option: -\xf4\nzsh:print:1: bad option: -\xf5\nzsh:print:1: bad option: -\xf6\nzsh:print:1: bad option: -\xf7\nzsh:print:1: bad option: -\xf8\nzsh:print:1: bad option: -\xf9\nzsh:print:1: bad option: -\xfa\nzsh:print:1: bad option: -\xfb\nzsh:print:1: bad option: -\xfc\nzsh:print:1: bad option: -\xfd\nzsh:print:1: bad option: -\xfe\nzsh:print:1: bad option: -\xff\n", b"", 1),
		("zf-print-c0/C", br"LC_ALL=C; for c in $'\xc0' $'\xc1' $'\xc2' $'\xc3' $'\xc4' $'\xc5' $'\xc6' $'\xc7' $'\xc8' $'\xc9' $'\xca' $'\xcb' $'\xcc' $'\xcd' $'\xce' $'\xcf' $'\xd0' $'\xd1' $'\xd2' $'\xd3' $'\xd4' $'\xd5' $'\xd6' $'\xd7' $'\xd8' $'\xd9' $'\xda' $'\xdb' $'\xdc' $'\xdd' $'\xde' $'\xdf' $'\xe0' $'\xe1' $'\xe2' $'\xe3' $'\xe4' $'\xe5' $'\xe6' $'\xe7' $'\xe8' $'\xe9' $'\xea' $'\xeb' $'\xec' $'\xed' $'\xee' $'\xef' $'\xf0' $'\xf1' $'\xf2' $'\xf3' $'\xf4' $'\xf5' $'\xf6' $'\xf7' $'\xf8' $'\xf9' $'\xfa' $'\xfb' $'\xfc' $'\xfd' $'\xfe' $'\xff'; do print -$c; done 2>&1", b"zsh:print:1: bad option: -^\x00\nzsh:print:1: bad option: -^\x01\nzsh:print:1: bad option: -^\x02\nzsh:print:1: bad option: -^\x03\nzsh:print:1: bad option: -^\x04\nzsh:print:1: bad option: -^\x05\nzsh:print:1: bad option: -^\x06\nzsh:print:1: bad option: -^\x07\nzsh:print:1: bad option: -^\x08\nzsh:print:1: bad option: -^\t\nzsh:print:1: bad option: -^\n\nzsh:print:1: bad option: -^\x0b\nzsh:print:1: bad option: -^\x0c\nzsh:print:1: bad option: -^\x0d\nzsh:print:1: bad option: -^\x0e\nzsh:print:1: bad option: -^\x0f\nzsh:print:1: bad option: -^\x10\nzsh:print:1: bad option: -^\x11\nzsh:print:1: bad option: -^\x12\nzsh:print:1: bad option: -^\x13\nzsh:print:1: bad option: -^\x14\nzsh:print:1: bad option: -^\x15\nzsh:print:1: bad option: -^\x16\nzsh:print:1: bad option: -^\x17\nzsh:print:1: bad option: -^\x18\nzsh:print:1: bad option: -^\x19\nzsh:print:1: bad option: -^\x1a\nzsh:print:1: bad option: -^\x1b\nzsh:print:1: bad option: -^\x1c\nzsh:print:1: bad option: -^\x1d\nzsh:print:1: bad option: -^\x1e\nzsh:print:1: bad option: -^\x1f\nzsh:print:1: bad option: -^ \nzsh:print:1: bad option: -^!\nzsh:print:1: bad option: -^\"\nzsh:print:1: bad option: -^#\nzsh:print:1: bad option: -^$\nzsh:print:1: bad option: -^%\nzsh:print:1: bad option: -^&\nzsh:print:1: bad option: -^'\nzsh:print:1: bad option: -^(\nzsh:print:1: bad option: -^)\nzsh:print:1: bad option: -^*\nzsh:print:1: bad option: -^+\nzsh:print:1: bad option: -^,\nzsh:print:1: bad option: -^-\nzsh:print:1: bad option: -^.\nzsh:print:1: bad option: -^/\nzsh:print:1: bad option: -^0\nzsh:print:1: bad option: -^1\nzsh:print:1: bad option: -^2\nzsh:print:1: bad option: -^3\nzsh:print:1: bad option: -^4\nzsh:print:1: bad option: -^5\nzsh:print:1: bad option: -^6\nzsh:print:1: bad option: -^7\nzsh:print:1: bad option: -^8\nzsh:print:1: bad option: -^9\nzsh:print:1: bad option: -^:\nzsh:print:1: bad option: -^;\nzsh:print:1: bad option: -^<\nzsh:print:1: bad option: -^=\nzsh:print:1: bad option: -^>\nzsh:print:1: bad option: -^?\n", b"", 1),
		("zf-print-c0/u8", br"LC_ALL=C.UTF-8; for c in $'\xc0' $'\xc1' $'\xc2' $'\xc3' $'\xc4' $'\xc5' $'\xc6' $'\xc7' $'\xc8' $'\xc9' $'\xca' $'\xcb' $'\xcc' $'\xcd' $'\xce' $'\xcf' $'\xd0' $'\xd1' $'\xd2' $'\xd3' $'\xd4' $'\xd5' $'\xd6' $'\xd7' $'\xd8' $'\xd9' $'\xda' $'\xdb' $'\xdc' $'\xdd' $'\xde' $'\xdf' $'\xe0' $'\xe1' $'\xe2' $'\xe3' $'\xe4' $'\xe5' $'\xe6' $'\xe7' $'\xe8' $'\xe9' $'\xea' $'\xeb' $'\xec' $'\xed' $'\xee' $'\xef' $'\xf0' $'\xf1' $'\xf2' $'\xf3' $'\xf4' $'\xf5' $'\xf6' $'\xf7' $'\xf8' $'\xf9' $'\xfa' $'\xfb' $'\xfc' $'\xfd' $'\xfe' $'\xff'; do print -$c; done 2>&1", b"zsh:print:1: bad option: -^\x00\nzsh:print:1: bad option: -^\x01\nzsh:print:1: bad option: -^\x02\nzsh:print:1: bad option: -^\x03\nzsh:print:1: bad option: -^\x04\nzsh:print:1: bad option: -^\x05\nzsh:print:1: bad option: -^\x06\nzsh:print:1: bad option: -^\x07\nzsh:print:1: bad option: -^\x08\nzsh:print:1: bad option: -^\t\nzsh:print:1: bad option: -^\n\nzsh:print:1: bad option: -^\x0b\nzsh:print:1: bad option: -^\x0c\nzsh:print:1: bad option: -^\x0d\nzsh:print:1: bad option: -^\x0e\nzsh:print:1: bad option: -^\x0f\nzsh:print:1: bad option: -^\x10\nzsh:print:1: bad option: -^\x11\nzsh:print:1: bad option: -^\x12\nzsh:print:1: bad option: -^\x13\nzsh:print:1: bad option: -^\x14\nzsh:print:1: bad option: -^\x15\nzsh:print:1: bad option: -^\x16\nzsh:print:1: bad option: -^\x17\nzsh:print:1: bad option: -^\x18\nzsh:print:1: bad option: -^\x19\nzsh:print:1: bad option: -^\x1a\nzsh:print:1: bad option: -^\x1b\nzsh:print:1: bad option: -^\x1c\nzsh:print:1: bad option: -^\x1d\nzsh:print:1: bad option: -^\x1e\nzsh:print:1: bad option: -^\x1f\nzsh:print:1: bad option: -^ \nzsh:print:1: bad option: -^!\nzsh:print:1: bad option: -^\"\nzsh:print:1: bad option: -^#\nzsh:print:1: bad option: -^$\nzsh:print:1: bad option: -^%\nzsh:print:1: bad option: -^&\nzsh:print:1: bad option: -^'\nzsh:print:1: bad option: -^(\nzsh:print:1: bad option: -^)\nzsh:print:1: bad option: -^*\nzsh:print:1: bad option: -^+\nzsh:print:1: bad option: -^,\nzsh:print:1: bad option: -^-\nzsh:print:1: bad option: -^.\nzsh:print:1: bad option: -^/\nzsh:print:1: bad option: -^0\nzsh:print:1: bad option: -^1\nzsh:print:1: bad option: -^2\nzsh:print:1: bad option: -^3\nzsh:print:1: bad option: -^4\nzsh:print:1: bad option: -^5\nzsh:print:1: bad option: -^6\nzsh:print:1: bad option: -^7\nzsh:print:1: bad option: -^8\nzsh:print:1: bad option: -^9\nzsh:print:1: bad option: -^:\nzsh:print:1: bad option: -^;\nzsh:print:1: bad option: -^<\nzsh:print:1: bad option: -^=\nzsh:print:1: bad option: -^>\nzsh:print:1: bad option: -^?\n", b"", 1),
		("zf-print-c0/C-p8", br"LC_ALL=C; setopt printeightbit; for c in $'\xc0' $'\xc1' $'\xc2' $'\xc3' $'\xc4' $'\xc5' $'\xc6' $'\xc7' $'\xc8' $'\xc9' $'\xca' $'\xcb' $'\xcc' $'\xcd' $'\xce' $'\xcf' $'\xd0' $'\xd1' $'\xd2' $'\xd3' $'\xd4' $'\xd5' $'\xd6' $'\xd7' $'\xd8' $'\xd9' $'\xda' $'\xdb' $'\xdc' $'\xdd' $'\xde' $'\xdf' $'\xe0' $'\xe1' $'\xe2' $'\xe3' $'\xe4' $'\xe5' $'\xe6' $'\xe7' $'\xe8' $'\xe9' $'\xea' $'\xeb' $'\xec' $'\xed' $'\xee' $'\xef' $'\xf0' $'\xf1' $'\xf2' $'\xf3' $'\xf4' $'\xf5' $'\xf6' $'\xf7' $'\xf8' $'\xf9' $'\xfa' $'\xfb' $'\xfc' $'\xfd' $'\xfe' $'\xff'; do print -$c; done 2>&1", b"zsh:print:1: bad option: -^\x00\nzsh:print:1: bad option: -^\x01\nzsh:print:1: bad option: -^\x02\nzsh:print:1: bad option: -^\x03\nzsh:print:1: bad option: -^\x04\nzsh:print:1: bad option: -^\x05\nzsh:print:1: bad option: -^\x06\nzsh:print:1: bad option: -^\x07\nzsh:print:1: bad option: -^\x08\nzsh:print:1: bad option: -^\t\nzsh:print:1: bad option: -^\n\nzsh:print:1: bad option: -^\x0b\nzsh:print:1: bad option: -^\x0c\nzsh:print:1: bad option: -^\x0d\nzsh:print:1: bad option: -^\x0e\nzsh:print:1: bad option: -^\x0f\nzsh:print:1: bad option: -^\x10\nzsh:print:1: bad option: -^\x11\nzsh:print:1: bad option: -^\x12\nzsh:print:1: bad option: -^\x13\nzsh:print:1: bad option: -^\x14\nzsh:print:1: bad option: -^\x15\nzsh:print:1: bad option: -^\x16\nzsh:print:1: bad option: -^\x17\nzsh:print:1: bad option: -^\x18\nzsh:print:1: bad option: -^\x19\nzsh:print:1: bad option: -^\x1a\nzsh:print:1: bad option: -^\x1b\nzsh:print:1: bad option: -^\x1c\nzsh:print:1: bad option: -^\x1d\nzsh:print:1: bad option: -^\x1e\nzsh:print:1: bad option: -^\x1f\nzsh:print:1: bad option: -^ \nzsh:print:1: bad option: -^!\nzsh:print:1: bad option: -^\"\nzsh:print:1: bad option: -^#\nzsh:print:1: bad option: -^$\nzsh:print:1: bad option: -^%\nzsh:print:1: bad option: -^&\nzsh:print:1: bad option: -^'\nzsh:print:1: bad option: -^(\nzsh:print:1: bad option: -^)\nzsh:print:1: bad option: -^*\nzsh:print:1: bad option: -^+\nzsh:print:1: bad option: -^,\nzsh:print:1: bad option: -^-\nzsh:print:1: bad option: -^.\nzsh:print:1: bad option: -^/\nzsh:print:1: bad option: -^0\nzsh:print:1: bad option: -^1\nzsh:print:1: bad option: -^2\nzsh:print:1: bad option: -^3\nzsh:print:1: bad option: -^4\nzsh:print:1: bad option: -^5\nzsh:print:1: bad option: -^6\nzsh:print:1: bad option: -^7\nzsh:print:1: bad option: -^8\nzsh:print:1: bad option: -^9\nzsh:print:1: bad option: -^:\nzsh:print:1: bad option: -^;\nzsh:print:1: bad option: -^<\nzsh:print:1: bad option: -^=\nzsh:print:1: bad option: -^>\nzsh:print:1: bad option: -^?\n", b"", 1),
		("zf-print-c0/u8-p8", br"LC_ALL=C.UTF-8; setopt printeightbit; for c in $'\xc0' $'\xc1' $'\xc2' $'\xc3' $'\xc4' $'\xc5' $'\xc6' $'\xc7' $'\xc8' $'\xc9' $'\xca' $'\xcb' $'\xcc' $'\xcd' $'\xce' $'\xcf' $'\xd0' $'\xd1' $'\xd2' $'\xd3' $'\xd4' $'\xd5' $'\xd6' $'\xd7' $'\xd8' $'\xd9' $'\xda' $'\xdb' $'\xdc' $'\xdd' $'\xde' $'\xdf' $'\xe0' $'\xe1' $'\xe2' $'\xe3' $'\xe4' $'\xe5' $'\xe6' $'\xe7' $'\xe8' $'\xe9' $'\xea' $'\xeb' $'\xec' $'\xed' $'\xee' $'\xef' $'\xf0' $'\xf1' $'\xf2' $'\xf3' $'\xf4' $'\xf5' $'\xf6' $'\xf7' $'\xf8' $'\xf9' $'\xfa' $'\xfb' $'\xfc' $'\xfd' $'\xfe' $'\xff'; do print -$c; done 2>&1", b"zsh:print:1: bad option: -^\x00\nzsh:print:1: bad option: -^\x01\nzsh:print:1: bad option: -^\x02\nzsh:print:1: bad option: -^\x03\nzsh:print:1: bad option: -^\x04\nzsh:print:1: bad option: -^\x05\nzsh:print:1: bad option: -^\x06\nzsh:print:1: bad option: -^\x07\nzsh:print:1: bad option: -^\x08\nzsh:print:1: bad option: -^\t\nzsh:print:1: bad option: -^\n\nzsh:print:1: bad option: -^\x0b\nzsh:print:1: bad option: -^\x0c\nzsh:print:1: bad option: -^\x0d\nzsh:print:1: bad option: -^\x0e\nzsh:print:1: bad option: -^\x0f\nzsh:print:1: bad option: -^\x10\nzsh:print:1: bad option: -^\x11\nzsh:print:1: bad option: -^\x12\nzsh:print:1: bad option: -^\x13\nzsh:print:1: bad option: -^\x14\nzsh:print:1: bad option: -^\x15\nzsh:print:1: bad option: -^\x16\nzsh:print:1: bad option: -^\x17\nzsh:print:1: bad option: -^\x18\nzsh:print:1: bad option: -^\x19\nzsh:print:1: bad option: -^\x1a\nzsh:print:1: bad option: -^\x1b\nzsh:print:1: bad option: -^\x1c\nzsh:print:1: bad option: -^\x1d\nzsh:print:1: bad option: -^\x1e\nzsh:print:1: bad option: -^\x1f\nzsh:print:1: bad option: -^ \nzsh:print:1: bad option: -^!\nzsh:print:1: bad option: -^\"\nzsh:print:1: bad option: -^#\nzsh:print:1: bad option: -^$\nzsh:print:1: bad option: -^%\nzsh:print:1: bad option: -^&\nzsh:print:1: bad option: -^'\nzsh:print:1: bad option: -^(\nzsh:print:1: bad option: -^)\nzsh:print:1: bad option: -^*\nzsh:print:1: bad option: -^+\nzsh:print:1: bad option: -^,\nzsh:print:1: bad option: -^-\nzsh:print:1: bad option: -^.\nzsh:print:1: bad option: -^/\nzsh:print:1: bad option: -^0\nzsh:print:1: bad option: -^1\nzsh:print:1: bad option: -^2\nzsh:print:1: bad option: -^3\nzsh:print:1: bad option: -^4\nzsh:print:1: bad option: -^5\nzsh:print:1: bad option: -^6\nzsh:print:1: bad option: -^7\nzsh:print:1: bad option: -^8\nzsh:print:1: bad option: -^9\nzsh:print:1: bad option: -^:\nzsh:print:1: bad option: -^;\nzsh:print:1: bad option: -^<\nzsh:print:1: bad option: -^=\nzsh:print:1: bad option: -^>\nzsh:print:1: bad option: -^?\n", b"", 1),
	];
	let controls: &[Row] = &[
		("zf-getopts-40/C", br"LC_ALL=C; for c in $'\x40' $'\x41' $'\x42' $'\x43' $'\x44' $'\x45' $'\x46' $'\x47' $'\x48' $'\x49' $'\x4a' $'\x4b' $'\x4c' $'\x4d' $'\x4e' $'\x4f' $'\x50' $'\x51' $'\x52' $'\x53' $'\x54' $'\x55' $'\x56' $'\x57' $'\x58' $'\x59' $'\x5a' $'\x5b' $'\x5c' $'\x5d' $'\x5e' $'\x5f' $'\x60' $'\x61' $'\x62' $'\x63' $'\x64' $'\x65' $'\x66' $'\x67' $'\x68' $'\x69' $'\x6a' $'\x6b' $'\x6c' $'\x6d' $'\x6e' $'\x6f' $'\x70' $'\x71' $'\x72' $'\x73' $'\x74' $'\x75' $'\x76' $'\x77' $'\x78' $'\x79' $'\x7a' $'\x7b' $'\x7c' $'\x7d' $'\x7e' $'\x7f'; do OPTIND=1; getopts a o -$c; done 2>&1", b"zsh:1: bad option: -@\nzsh:1: bad option: -B\nzsh:1: bad option: -D\nzsh:1: bad option: -F\nzsh:1: bad option: -H\nzsh:1: bad option: -J\nzsh:1: bad option: -L\nzsh:1: bad option: -N\nzsh:1: bad option: -P\nzsh:1: bad option: -R\nzsh:1: bad option: -T\nzsh:1: bad option: -V\nzsh:1: bad option: -X\nzsh:1: bad option: -Z\nzsh:1: bad option: -\\\nzsh:1: bad option: -^\nzsh:1: bad option: -`\nzsh:1: bad option: -b\nzsh:1: bad option: -d\nzsh:1: bad option: -f\nzsh:1: bad option: -h\nzsh:1: bad option: -j\nzsh:1: bad option: -l\nzsh:1: bad option: -n\nzsh:1: bad option: -p\nzsh:1: bad option: -r\nzsh:1: bad option: -t\nzsh:1: bad option: -v\nzsh:1: bad option: -x\nzsh:1: bad option: -z\nzsh:1: bad option: -|\nzsh:1: bad option: -~\n", b"", 1),
		("zf-getopts-40/u8", br"LC_ALL=C.UTF-8; for c in $'\x40' $'\x41' $'\x42' $'\x43' $'\x44' $'\x45' $'\x46' $'\x47' $'\x48' $'\x49' $'\x4a' $'\x4b' $'\x4c' $'\x4d' $'\x4e' $'\x4f' $'\x50' $'\x51' $'\x52' $'\x53' $'\x54' $'\x55' $'\x56' $'\x57' $'\x58' $'\x59' $'\x5a' $'\x5b' $'\x5c' $'\x5d' $'\x5e' $'\x5f' $'\x60' $'\x61' $'\x62' $'\x63' $'\x64' $'\x65' $'\x66' $'\x67' $'\x68' $'\x69' $'\x6a' $'\x6b' $'\x6c' $'\x6d' $'\x6e' $'\x6f' $'\x70' $'\x71' $'\x72' $'\x73' $'\x74' $'\x75' $'\x76' $'\x77' $'\x78' $'\x79' $'\x7a' $'\x7b' $'\x7c' $'\x7d' $'\x7e' $'\x7f'; do OPTIND=1; getopts a o -$c; done 2>&1", b"zsh:1: bad option: -@\nzsh:1: bad option: -B\nzsh:1: bad option: -D\nzsh:1: bad option: -F\nzsh:1: bad option: -H\nzsh:1: bad option: -J\nzsh:1: bad option: -L\nzsh:1: bad option: -N\nzsh:1: bad option: -P\nzsh:1: bad option: -R\nzsh:1: bad option: -T\nzsh:1: bad option: -V\nzsh:1: bad option: -X\nzsh:1: bad option: -Z\nzsh:1: bad option: -\\\nzsh:1: bad option: -^\nzsh:1: bad option: -`\nzsh:1: bad option: -b\nzsh:1: bad option: -d\nzsh:1: bad option: -f\nzsh:1: bad option: -h\nzsh:1: bad option: -j\nzsh:1: bad option: -l\nzsh:1: bad option: -n\nzsh:1: bad option: -p\nzsh:1: bad option: -r\nzsh:1: bad option: -t\nzsh:1: bad option: -v\nzsh:1: bad option: -x\nzsh:1: bad option: -z\nzsh:1: bad option: -|\nzsh:1: bad option: -~\n", b"", 1),
		("zf-getopts-40/C-p8", br"LC_ALL=C; setopt printeightbit; for c in $'\x40' $'\x41' $'\x42' $'\x43' $'\x44' $'\x45' $'\x46' $'\x47' $'\x48' $'\x49' $'\x4a' $'\x4b' $'\x4c' $'\x4d' $'\x4e' $'\x4f' $'\x50' $'\x51' $'\x52' $'\x53' $'\x54' $'\x55' $'\x56' $'\x57' $'\x58' $'\x59' $'\x5a' $'\x5b' $'\x5c' $'\x5d' $'\x5e' $'\x5f' $'\x60' $'\x61' $'\x62' $'\x63' $'\x64' $'\x65' $'\x66' $'\x67' $'\x68' $'\x69' $'\x6a' $'\x6b' $'\x6c' $'\x6d' $'\x6e' $'\x6f' $'\x70' $'\x71' $'\x72' $'\x73' $'\x74' $'\x75' $'\x76' $'\x77' $'\x78' $'\x79' $'\x7a' $'\x7b' $'\x7c' $'\x7d' $'\x7e' $'\x7f'; do OPTIND=1; getopts a o -$c; done 2>&1", b"zsh:1: bad option: -@\nzsh:1: bad option: -B\nzsh:1: bad option: -D\nzsh:1: bad option: -F\nzsh:1: bad option: -H\nzsh:1: bad option: -J\nzsh:1: bad option: -L\nzsh:1: bad option: -N\nzsh:1: bad option: -P\nzsh:1: bad option: -R\nzsh:1: bad option: -T\nzsh:1: bad option: -V\nzsh:1: bad option: -X\nzsh:1: bad option: -Z\nzsh:1: bad option: -\\\nzsh:1: bad option: -^\nzsh:1: bad option: -`\nzsh:1: bad option: -b\nzsh:1: bad option: -d\nzsh:1: bad option: -f\nzsh:1: bad option: -h\nzsh:1: bad option: -j\nzsh:1: bad option: -l\nzsh:1: bad option: -n\nzsh:1: bad option: -p\nzsh:1: bad option: -r\nzsh:1: bad option: -t\nzsh:1: bad option: -v\nzsh:1: bad option: -x\nzsh:1: bad option: -z\nzsh:1: bad option: -|\nzsh:1: bad option: -~\n", b"", 1),
		("zf-getopts-40/u8-p8", br"LC_ALL=C.UTF-8; setopt printeightbit; for c in $'\x40' $'\x41' $'\x42' $'\x43' $'\x44' $'\x45' $'\x46' $'\x47' $'\x48' $'\x49' $'\x4a' $'\x4b' $'\x4c' $'\x4d' $'\x4e' $'\x4f' $'\x50' $'\x51' $'\x52' $'\x53' $'\x54' $'\x55' $'\x56' $'\x57' $'\x58' $'\x59' $'\x5a' $'\x5b' $'\x5c' $'\x5d' $'\x5e' $'\x5f' $'\x60' $'\x61' $'\x62' $'\x63' $'\x64' $'\x65' $'\x66' $'\x67' $'\x68' $'\x69' $'\x6a' $'\x6b' $'\x6c' $'\x6d' $'\x6e' $'\x6f' $'\x70' $'\x71' $'\x72' $'\x73' $'\x74' $'\x75' $'\x76' $'\x77' $'\x78' $'\x79' $'\x7a' $'\x7b' $'\x7c' $'\x7d' $'\x7e' $'\x7f'; do OPTIND=1; getopts a o -$c; done 2>&1", b"zsh:1: bad option: -@\nzsh:1: bad option: -B\nzsh:1: bad option: -D\nzsh:1: bad option: -F\nzsh:1: bad option: -H\nzsh:1: bad option: -J\nzsh:1: bad option: -L\nzsh:1: bad option: -N\nzsh:1: bad option: -P\nzsh:1: bad option: -R\nzsh:1: bad option: -T\nzsh:1: bad option: -V\nzsh:1: bad option: -X\nzsh:1: bad option: -Z\nzsh:1: bad option: -\\\nzsh:1: bad option: -^\nzsh:1: bad option: -`\nzsh:1: bad option: -b\nzsh:1: bad option: -d\nzsh:1: bad option: -f\nzsh:1: bad option: -h\nzsh:1: bad option: -j\nzsh:1: bad option: -l\nzsh:1: bad option: -n\nzsh:1: bad option: -p\nzsh:1: bad option: -r\nzsh:1: bad option: -t\nzsh:1: bad option: -v\nzsh:1: bad option: -x\nzsh:1: bad option: -z\nzsh:1: bad option: -|\nzsh:1: bad option: -~\n", b"", 1),
	];
	check(ModeId::Zsh, "zsh", rows, controls);
}

/// zsh `umask` (`bin_umask`): the mask as `%03o` with a leading 0 only when
/// the owner bits are set, `-S` symbolic, `bad umask`, `bad option: -p`,
/// and `bad symbolic mode operator`/`permission: %c`.
#[test]
fn zsh_umask_lists_and_errors_as_zsh() {
	let rows: &[Row] = &[
		("zu-umask-022/C", br"LC_ALL=C; umask 022; umask", b"022\n", b"", 0),
		("zu-umask-7/C", br"LC_ALL=C; umask 7; umask", b"007\n", b"", 0),
		(
			"zu-umask-08/C",
			br"LC_ALL=C; umask 08; echo st=$?",
			b"st=1\n",
			b"zsh:umask:1: bad umask\n",
			0,
		),
		(
			"zu-umask-p/C",
			br"LC_ALL=C; umask -p; echo st=$?",
			b"st=1\n",
			b"zsh:umask:1: bad option: -p\n",
			0,
		),
		("zu-umask-sym/C", br"LC_ALL=C; umask u=rwx,g=rx,o=; umask", b"027\n", b"", 0),
		("zu-umask-sym2/C", br"LC_ALL=C; umask 077; umask g+r,o+rx; umask", b"032\n", b"", 0),
		(
			"zu-umask-x/C",
			br"LC_ALL=C; umask x; echo st=$?",
			b"st=1\n",
			b"zsh:umask:1: bad symbolic mode operator: x\n",
			0,
		),
		(
			"zu-umask-az/C",
			br"LC_ALL=C; umask a+z; echo st=$?",
			b"st=1\n",
			b"zsh:umask:1: bad symbolic mode permission: z\n",
			0,
		),
		("zu-umask-S-set/C", br"LC_ALL=C; umask -S 027; umask", b"027\n", b"", 0),
		(
			"zu-umask-args/C",
			br"LC_ALL=C; umask 022 033; echo st=$?",
			b"st=1\n",
			b"zsh:umask:1: too many arguments\n",
			0,
		),
		(
			"zu-umask-nul-op/C",
			br"LC_ALL=C; umask $'\0'; echo st=$?",
			b"st=1\n",
			b"zsh:umask:1: bad symbolic mode operator: \\M-C\n",
			0,
		),
		(
			"zu-umask-nul-perm/C",
			br"LC_ALL=C; umask $'u+\0'; echo st=$?",
			b"st=1\n",
			b"zsh:umask:1: bad symbolic mode permission: \\M-C\n",
			0,
		),
		(
			"zu-umask-nul-op/u8",
			br"LC_ALL=C.UTF-8; umask $'g\0'; echo st=$?",
			b"st=1\n",
			b"zsh:umask:1: bad symbolic mode operator: \\M-C\n",
			0,
		),
	];
	let controls: &[Row] = &[
		("zu-umask-0222/C", br"LC_ALL=C; umask 0222; umask", b"0222\n", b"", 0),
		("zu-umask-0777/C", br"LC_ALL=C; umask 0777; umask", b"0777\n", b"", 0),
		("zu-umask-S/C", br"LC_ALL=C; umask 077; umask -S", b"u=rwx,g=,o=\n", b"", 0),
		("zu-umask-S2/C", br"LC_ALL=C; umask 022; umask -S", b"u=rwx,g=rx,o=rx\n", b"", 0),
	];
	check(ModeId::Zsh, "zsh", rows, controls);
}

/// zsh `exec` options (`execcmd_exec`, `BINF_EXEC`): `-a NAME`, `-c`, `-l`;
/// an option word needs a word after it (`exec requires a command to
/// execute`, `exec flag -a requires a parameter`) and an unknown letter is
/// `unknown exec flag -%c`. Each is an error: the rest of the input is
/// abandoned, status 1.
#[test]
fn zsh_exec_options_as_zsh() {
	let rows: &[Row] = &[
		(
			"zu-exec-a/C",
			br"LC_ALL=C; exec -a; echo after",
			b"",
			b"zsh:1: exec requires a command to execute\n",
			1,
		),
		(
			"zu-exec-l/C",
			br"LC_ALL=C; exec -l; echo after",
			b"",
			b"zsh:1: exec requires a command to execute\n",
			1,
		),
		(
			"zu-exec-dd/C",
			br"LC_ALL=C; exec --; echo after",
			b"",
			b"zsh:1: exec requires a command to execute\n",
			1,
		),
		(
			"zu-exec-a-foo/C",
			br"LC_ALL=C; exec -a foo; echo after",
			b"",
			b"zsh:1: exec flag -a requires a parameter\n",
			1,
		),
		(
			"zu-exec-Z/C",
			br"LC_ALL=C; exec -Z true; echo after",
			b"",
			b"zsh:1: unknown exec flag -Z\n",
			1,
		),
		(
			"zu-exec-lZ/C",
			br"LC_ALL=C; exec -lZ true; echo after",
			b"",
			b"zsh:1: unknown exec flag -Z\n",
			1,
		),
		(
			"zu-exec-ff-after/C",
			br"LC_ALL=C; exec -$'\xff' true; echo after",
			b"",
			b"zsh:1: unknown exec flag -^?\n",
			1,
		),
		(
			"zu-exec-st/C",
			br"LC_ALL=C; f() { exec -Z true; }; f; echo st=$?",
			b"",
			b"f: unknown exec flag -Z\n",
			1,
		),
	];
	let controls: &[Row] = &[
		("zu-exec-c-true/C", br"LC_ALL=C; exec -c true; echo no", b"", b"", 0),
		("zu-exec-a-true/C", br"LC_ALL=C; exec -a x true; echo no", b"", b"", 0),
	];
	check(ModeId::Zsh, "zsh", rows, controls);
}

/// zsh `typeset -T` declares each name through `typeset_single`, which
/// rejects a name that is not an identifier (`not valid in this context`,
/// the name through `nicezputs`) or starts with a digit (`not an
/// identifier`); the error abandons the input.
#[test]
fn zsh_typeset_tie_checks_both_names() {
	let rows: &[Row] = &[
		(
			"zu-tie-ff/C",
			br"LC_ALL=C; typeset -T $'\xff' b; echo st=$?",
			b"",
			b"zsh:typeset:1: not valid in this context: \\M-^?\n",
			1,
		),
		(
			"zu-tie-ff/u8mb",
			br"LC_ALL=C.UTF-8; typeset -T $'\xff' b; echo st=$?",
			b"",
			b"zsh:typeset:1: not valid in this context: \\M-^?\n",
			1,
		),
		(
			"zu-tie-arr-ff/C",
			br"LC_ALL=C; typeset -T a $'\xff'; echo st=$?",
			b"",
			b"zsh:typeset:1: not valid in this context: \\M-^?\n",
			1,
		),
		(
			"zu-tie-1a/C",
			br"LC_ALL=C; typeset -T 1a b; echo st=$?",
			b"",
			b"zsh:typeset:1: not an identifier: 1a\n",
			1,
		),
		(
			"zu-tie-2b/C",
			br"LC_ALL=C; typeset -T a 2b; echo st=$?",
			b"",
			b"zsh:typeset:1: not an identifier: 2b\n",
			1,
		),
		(
			"zu-tie-dash/C",
			br"LC_ALL=C; typeset -T a-b c; echo st=$?",
			b"",
			b"zsh:typeset:1: not valid in this context: a-b\n",
			1,
		),
		(
			"zu-tie-arr-dash/C",
			br"LC_ALL=C; typeset -T a c-d; echo st=$?",
			b"",
			b"zsh:typeset:1: not valid in this context: c-d\n",
			1,
		),
		(
			"zu-tie-func/C",
			br"LC_ALL=C; f() { typeset -T $'\xa0' b; echo st=$?; }; f; echo after",
			b"",
			b"f:typeset: not valid in this context: \\M- \n",
			1,
		),
		(
			"zm-ts-tie/C",
			br"LC_ALL=C; typeset -T $'\xff' b",
			b"",
			b"zsh:typeset:1: not valid in this context: \\M-^?\n",
			1,
		),
		(
			"zm-ts-tie/u8mb",
			br"LC_ALL=C.UTF-8; typeset -T $'\xff' b",
			b"",
			b"zsh:typeset:1: not valid in this context: \\M-^?\n",
			1,
		),
	];
	let controls: &[Row] =
		&[("zu-tie-ok/C", br"LC_ALL=C; typeset -T A a; A=x:y; print -r -- $a", b"x y\n", b"", 0)];
	check(ModeId::Zsh, "zsh", rows, controls);
}

/// zsh messages that name an argument (`%s`) print it through `nicezputs`,
/// also when it is not UTF-8.
#[test]
fn zsh_messages_show_argument_bytes_by_the_locale() {
	let rows: &[Row] = &[
		(
			"zm-ts-ident-ro/C",
			br"LC_ALL=C; readonly $'a\xff'",
			b"",
			b"zsh:readonly:1: not valid in this context: a\\M-^?\n",
			1,
		),
		(
			"zm-ts-ident-ro/u8mb",
			br"LC_ALL=C.UTF-8; readonly $'a\xff'",
			b"",
			b"zsh:readonly:1: not valid in this context: a\\M-^?\n",
			1,
		),
		(
			"zm-test-cond/C",
			br"LC_ALL=C; [ $'\xff' $'\xfe' ]",
			b"",
			b"zsh:1: parse error: condition expected: \\M-^?\n",
			2,
		),
		(
			"zm-test-cond/u8mb",
			br"LC_ALL=C.UTF-8; [ $'\xff' $'\xfe' ]",
			b"",
			b"zsh:1: parse error: condition expected: \\M-^?\n",
			2,
		),
		(
			"zm-test-cond3/C",
			br"LC_ALL=C; test $'\xff' $'\xfe' x",
			b"",
			b"zsh:1: condition expected: \\M-~\n",
			2,
		),
		(
			"zm-test-cond3/u8mb",
			br"LC_ALL=C.UTF-8; test $'\xff' $'\xfe' x",
			b"",
			b"zsh:1: condition expected: \\M-~\n",
			2,
		),
		("zm-redir-fdnum/C", br"LC_ALL=C; : <& $'\xff'", b"", b"zsh:1: file number expected\n", 1),
		(
			"zm-redir-fdnum/u8mb",
			br"LC_ALL=C.UTF-8; : <& $'\xff'",
			b"",
			b"zsh:1: file number expected\n",
			1,
		),
		(
			"zm-flags/C",
			br"LC_ALL=C; eval $'print ${(\xff)x}'",
			b"",
			b"(eval):1: error in flags near position 4 in '${(\\M-^?)x}'\n",
			1,
		),
		(
			"zm-flags/u8mb",
			br"LC_ALL=C.UTF-8; eval $'print ${(\xff)x}'",
			b"",
			b"(eval):1: error in flags near position 4 in '${(\\M-^?)x}'\n",
			1,
		),
		(
			"zm-subscr/C",
			br"LC_ALL=C; x=abc; eval $'print ${x:\xff}'",
			b"",
			b"(eval):1: bad math expression: illegal character: ^?\n",
			1,
		),
		(
			"zm-subscr/u8mb",
			br"LC_ALL=C.UTF-8; x=abc; eval $'print ${x:\xff}'",
			b"",
			b"(eval):1: bad math expression: illegal character: ^?\n",
			1,
		),
		(
			"zm-unset-el/C",
			br"LC_ALL=C; typeset -A h; unset $'h[\xff'",
			b"",
			b"zsh:unset:1: h[\\M-^?: invalid parameter name\n",
			1,
		),
		(
			"zm-unset-el/u8mb",
			br"LC_ALL=C.UTF-8; typeset -A h; unset $'h[\xff'",
			b"",
			b"zsh:unset:1: h[\\M-^?: invalid parameter name\n",
			1,
		),
		(
			"zm-glob-user/C",
			br"LC_ALL=C; eval $'print /(u:\xff:)'",
			b"",
			b"(eval):1: unknown username '\\M-^?'\n",
			1,
		),
		(
			"zm-glob-user/u8mb",
			br"LC_ALL=C.UTF-8; eval $'print /(u:\xff:)'",
			b"",
			b"(eval):1: unknown username '\\M-^?'\n",
			1,
		),
		("zm-fc-ev/C", br"LC_ALL=C; fc -l $'\xff'", b"", b"zsh:fc:1: event not found: \\M-^?\n", 1),
		(
			"zm-fc-ev/u8mb",
			br"LC_ALL=C.UTF-8; fc -l $'\xff'",
			b"",
			b"zsh:fc:1: event not found: \\M-^?\n",
			1,
		),
		(
			"zm-fc-rep/C",
			br"LC_ALL=C; fc -e - $'=\xff'",
			b"",
			b"zsh:fc:1: invalid replacement pattern: =\\M-^?\n",
			1,
		),
		(
			"zm-fc-rep/u8mb",
			br"LC_ALL=C.UTF-8; fc -e - $'=\xff'",
			b"",
			b"zsh:fc:1: invalid replacement pattern: =\\M-^?\n",
			1,
		),
		(
			"zm-zftp-sub/C",
			br"LC_ALL=C; zmodload zsh/zftp; zftp $'\xff'",
			b"",
			b"zsh:zftp:1: no such subcommand: \\M-^?\n",
			1,
		),
		(
			"zm-zftp-sub/u8mb",
			br"LC_ALL=C.UTF-8; zmodload zsh/zftp; zftp $'\xff'",
			b"",
			b"zsh:zftp:1: no such subcommand: \\M-^?\n",
			1,
		),
		(
			"zm-options/C",
			br"LC_ALL=C; zmodload zsh/parameter; options[ksharrays]=$'\xff'",
			b"",
			b"zsh:1: invalid value: \\M-^?\n",
			0,
		),
		(
			"zm-options/u8mb",
			br"LC_ALL=C.UTF-8; zmodload zsh/parameter; options[ksharrays]=$'\xff'",
			b"",
			b"zsh:1: invalid value: \\M-^?\n",
			0,
		),
		(
			"zm-read-fd/C",
			br"LC_ALL=C; read -u $'\xff' x",
			b"",
			b"zsh:read:1: number expected after -u: \\M-^?\n",
			1,
		),
		(
			"zm-read-fd/u8mb",
			br"LC_ALL=C.UTF-8; read -u $'\xff' x",
			b"",
			b"zsh:read:1: number expected after -u: \\M-^?\n",
			1,
		),
		(
			"zm-kill-job/C",
			br"LC_ALL=C; kill %$'\xff'",
			b"",
			b"zsh:kill:1: job not found: \\M-^?\n",
			1,
		),
		(
			"zm-kill-job/u8mb",
			br"LC_ALL=C.UTF-8; kill %$'\xff'",
			b"",
			b"zsh:kill:1: job not found: \\M-^?\n",
			1,
		),
	];
	let controls: &[Row] = &[
		("zm-test-cond1/C", br"LC_ALL=C; [ -z $'\xff' -a ]", b"", b"", 1),
		("zm-test-cond1/u8mb", br"LC_ALL=C.UTF-8; [ -z $'\xff' -a ]", b"", b"", 1),
		(
			"zm-zftp-type/C",
			br"LC_ALL=C; zmodload zsh/zftp; zftp type $'\xff'",
			b"",
			b"zsh:zftp type:1: not connected.\n",
			1,
		),
		(
			"zm-zftp-type/u8mb",
			br"LC_ALL=C.UTF-8; zmodload zsh/zftp; zftp type $'\xff'",
			b"",
			b"zsh:zftp type:1: not connected.\n",
			1,
		),
		(
			"zm-zftp-mode/C",
			br"LC_ALL=C; zmodload zsh/zftp; zftp mode $'\xff'",
			b"",
			b"zsh:zftp mode:1: not connected.\n",
			1,
		),
		(
			"zm-zftp-mode/u8mb",
			br"LC_ALL=C.UTF-8; zmodload zsh/zftp; zftp mode $'\xff'",
			b"",
			b"zsh:zftp mode:1: not connected.\n",
			1,
		),
		(
			"zm-math/C",
			br"LC_ALL=C; (( $'\xff' ))",
			b"",
			b"zsh:1: bad math expression: illegal character: '\n",
			2,
		),
		(
			"zm-math/u8mb",
			br"LC_ALL=C.UTF-8; (( $'\xff' ))",
			b"",
			b"zsh:1: bad math expression: illegal character: '\n",
			2,
		),
	];
	check(ModeId::Zsh, "zsh", rows, controls);
}

/// bash messages write the argument's bytes as they are, in every locale.
#[test]
fn bash_messages_write_argument_bytes() {
	// `ulimit -n` needs the real host; this kit has no file limit.
	let rows: &[Row] = &[
		(
			"bm-test-int/C",
			br"LC_ALL=C; test $'\xff' -eq 1",
			b"",
			b"bash: line 1: test: \xff: integer expected\n",
			2,
		),
		(
			"bm-test-int/u8",
			br"LC_ALL=C.UTF-8; test $'\xff' -eq 1",
			b"",
			b"bash: line 1: test: \xff: integer expected\n",
			2,
		),
		(
			"bm-test-bin/C",
			br"LC_ALL=C; test a $'\xff' b",
			b"",
			b"bash: line 1: test: \xff: binary operator expected\n",
			2,
		),
		(
			"bm-test-bin/u8",
			br"LC_ALL=C.UTF-8; test a $'\xff' b",
			b"",
			b"bash: line 1: test: \xff: binary operator expected\n",
			2,
		),
		(
			"bm-test-un/C",
			br"LC_ALL=C; test $'\xff' x",
			b"",
			b"bash: line 1: test: \xff: unary operator expected\n",
			2,
		),
		(
			"bm-test-un/u8",
			br"LC_ALL=C.UTF-8; test $'\xff' x",
			b"",
			b"bash: line 1: test: \xff: unary operator expected\n",
			2,
		),
		(
			"bm-kill-arg/C",
			br"LC_ALL=C; kill $'\xff'",
			b"",
			b"bash: line 1: kill: `\xff': not a pid or valid job spec\n",
			1,
		),
		(
			"bm-kill-arg/u8",
			br"LC_ALL=C.UTF-8; kill $'\xff'",
			b"",
			b"bash: line 1: kill: `\xff': not a pid or valid job spec\n",
			1,
		),
		(
			"bm-kill-s/C",
			br"LC_ALL=C; kill -s TERM $'9\xff'",
			b"",
			b"bash: line 1: kill: `9\xff': not a pid or valid job spec\n",
			1,
		),
		(
			"bm-kill-s/u8",
			br"LC_ALL=C.UTF-8; kill -s TERM $'9\xff'",
			b"",
			b"bash: line 1: kill: `9\xff': not a pid or valid job spec\n",
			1,
		),
		(
			"bm-read-n/C",
			br"LC_ALL=C; read -n $'\xff' x < /dev/null",
			b"",
			b"bash: line 1: read: \xff: invalid number\n",
			1,
		),
		(
			"bm-read-n/u8",
			br"LC_ALL=C.UTF-8; read -n $'\xff' x < /dev/null",
			b"",
			b"bash: line 1: read: \xff: invalid number\n",
			1,
		),
		(
			"bm-read-t/C",
			br"LC_ALL=C; read -t $'\xff' x < /dev/null",
			b"",
			b"bash: line 1: read: \xff: invalid timeout specification\n",
			1,
		),
		(
			"bm-read-t/u8",
			br"LC_ALL=C.UTF-8; read -t $'\xff' x < /dev/null",
			b"",
			b"bash: line 1: read: \xff: invalid timeout specification\n",
			1,
		),
		(
			"bm-printf/C",
			br"LC_ALL=C; printf $'%\xff'",
			b"",
			b"bash: line 1: printf: `\xff': invalid format character\n",
			1,
		),
		(
			"bm-printf/u8",
			br"LC_ALL=C.UTF-8; printf $'%\xff'",
			b"",
			b"bash: line 1: printf: `\xff': invalid format character\n",
			1,
		),
		(
			"bm-printf-arg/C",
			br"LC_ALL=C; printf %d $'\xff'",
			b"0",
			b"bash: line 1: printf: \xff: invalid number\n",
			1,
		),
		(
			"bm-printf-arg/u8",
			br"LC_ALL=C.UTF-8; printf %d $'\xff'",
			b"0",
			b"bash: line 1: printf: \xff: invalid number\n",
			1,
		),
		(
			"bm-shift/C",
			br"LC_ALL=C; shift $'\xff'",
			b"",
			b"bash: line 1: shift: \xff: numeric argument required\n",
			2,
		),
		(
			"bm-shift/u8",
			br"LC_ALL=C.UTF-8; shift $'\xff'",
			b"",
			b"bash: line 1: shift: \xff: numeric argument required\n",
			2,
		),
		(
			"bm-exit/C",
			br"LC_ALL=C; exit $'\xff'",
			b"",
			b"bash: line 1: exit: \xff: numeric argument required\n",
			2,
		),
		(
			"bm-exit/u8",
			br"LC_ALL=C.UTF-8; exit $'\xff'",
			b"",
			b"bash: line 1: exit: \xff: numeric argument required\n",
			2,
		),
		(
			"bm-return/C",
			br"LC_ALL=C; f() { return $'\xff'; }; f",
			b"",
			b"bash: line 1: return: \xff: numeric argument required\n",
			2,
		),
		(
			"bm-return/u8",
			br"LC_ALL=C.UTF-8; f() { return $'\xff'; }; f",
			b"",
			b"bash: line 1: return: \xff: numeric argument required\n",
			2,
		),
		(
			"bm-break/C",
			br"LC_ALL=C; for i in 1; do break $'\xff'; done",
			b"",
			b"bash: line 1: break: \xff: numeric argument required\n",
			2,
		),
		(
			"bm-break/u8",
			br"LC_ALL=C.UTF-8; for i in 1; do break $'\xff'; done",
			b"",
			b"bash: line 1: break: \xff: numeric argument required\n",
			2,
		),
		(
			"bm-wait/C",
			br"LC_ALL=C; wait $'\xff'",
			b"",
			b"bash: line 1: wait: `\xff': not a pid or valid job spec\n",
			1,
		),
		(
			"bm-wait/u8",
			br"LC_ALL=C.UTF-8; wait $'\xff'",
			b"",
			b"bash: line 1: wait: `\xff': not a pid or valid job spec\n",
			1,
		),
		(
			"bm-declare-n/C",
			br"LC_ALL=C; declare -n $'r\xff'=x",
			b"",
			b"bash: line 1: declare: `r\xff=x': not a valid identifier\n",
			1,
		),
		(
			"bm-declare-n/u8",
			br"LC_ALL=C.UTF-8; declare -n $'r\xff'=x",
			b"",
			b"bash: line 1: declare: `r\xff=x': not a valid identifier\n",
			1,
		),
	];
	let controls: &[Row] = &[
		(
			"bm-test-paren/C",
			br"LC_ALL=C; test '(' a b",
			b"",
			b"bash: line 1: test: a: binary operator expected\n",
			2,
		),
		(
			"bm-test-paren/u8",
			br"LC_ALL=C.UTF-8; test '(' a b",
			b"",
			b"bash: line 1: test: a: binary operator expected\n",
			2,
		),
		("bm-test-brk/C", br"LC_ALL=C; [ $'\xff' = x", b"", b"bash: line 1: [: missing `]'\n", 2),
		(
			"bm-test-brk/u8",
			br"LC_ALL=C.UTF-8; [ $'\xff' = x",
			b"",
			b"bash: line 1: [: missing `]'\n",
			2,
		),
		(
			"bm-test-4/C",
			br"LC_ALL=C; test a b $'\xff' d",
			b"",
			b"bash: line 1: test: too many arguments\n",
			2,
		),
		(
			"bm-test-4/u8",
			br"LC_ALL=C.UTF-8; test a b $'\xff' d",
			b"",
			b"bash: line 1: test: too many arguments\n",
			2,
		),
		("bm-fc/C", br"LC_ALL=C; set -o history; fc -l $'\xff'", b"", b"", 0),
		("bm-fc/u8", br"LC_ALL=C.UTF-8; set -o history; fc -l $'\xff'", b"", b"", 0),
		("bm-getopts/C", br"LC_ALL=C; getopts $'\xff' o -x", b"", b"bash: illegal option -- x\n", 0),
		(
			"bm-getopts/u8",
			br"LC_ALL=C.UTF-8; getopts $'\xff' o -x",
			b"",
			b"bash: illegal option -- x\n",
			0,
		),
	];
	check(ModeId::Bash, "bash", rows, controls);
}

/// zsh `quotedzputs` (`trap`, `alias`, `typeset -p`) ends a word that ends
/// in a quote with `\'`, no empty `''` after it; with `RC_QUOTES` the
/// word is one quoted string with `''` for each quote.
#[test]
fn zsh_listings_quote_without_a_trailing_empty_string() {
	let rows: &[Row] = &[
		(
			"zt-trap-tail/C",
			br#"LC_ALL=C; trap "echo 'a b'" USR1; trap"#,
			b"trap -- 'echo '\\''a b'\\' USR1\n",
			b"",
			0,
		),
		(
			"zt-trap-tail/u8mb",
			br#"LC_ALL=C.UTF-8; trap "echo 'a b'" USR1; trap"#,
			b"trap -- 'echo '\\''a b'\\' USR1\n",
			b"",
			0,
		),
		("zt-trap-two-q/C", br#"LC_ALL=C; trap "''" USR2; trap"#, b"trap -- \\'\\' USR2\n", b"", 0),
		(
			"zt-trap-two-q/u8mb",
			br#"LC_ALL=C.UTF-8; trap "''" USR2; trap"#,
			b"trap -- \\'\\' USR2\n",
			b"",
			0,
		),
		(
			"zt-trap-tail-rcq/C",
			br#"LC_ALL=C; setopt rcquotes; trap "echo 'a b'" USR1; trap"#,
			b"trap -- 'echo ''a b''' USR1\n",
			b"",
			0,
		),
		(
			"zt-trap-tail-rcq/u8mb",
			br#"LC_ALL=C.UTF-8; setopt rcquotes; trap "echo 'a b'" USR1; trap"#,
			b"trap -- 'echo ''a b''' USR1\n",
			b"",
			0,
		),
	];
	let controls: &[Row] = &[
		("zt-trap-tail-p/C", br#"LC_ALL=C; trap "echo 'a b'" USR1; trap -p USR1"#, b"", b"", 0),
		(
			"zt-trap-tail-p/u8mb",
			br#"LC_ALL=C.UTF-8; trap "echo 'a b'" USR1; trap -p USR1"#,
			b"",
			b"",
			0,
		),
		(
			"zt-alias-tail/C",
			br#"LC_ALL=C; alias x="echo 'a b'"; alias x"#,
			b"x='echo '\\''a b'\\'\n",
			b"",
			0,
		),
		(
			"zt-alias-tail/u8mb",
			br#"LC_ALL=C.UTF-8; alias x="echo 'a b'"; alias x"#,
			b"x='echo '\\''a b'\\'\n",
			b"",
			0,
		),
		("zt-alias-lone-q/C", br#"LC_ALL=C; alias x="'"; alias x"#, b"x=\\'\n", b"", 0),
		("zt-alias-lone-q/u8mb", br#"LC_ALL=C.UTF-8; alias x="'"; alias x"#, b"x=\\'\n", b"", 0),
		(
			"zt-alias-L-tail/C",
			br#"LC_ALL=C; alias x="echo 'a b'"; alias -L x"#,
			b"alias x='echo '\\''a b'\\'\n",
			b"",
			0,
		),
		(
			"zt-alias-L-tail/u8mb",
			br#"LC_ALL=C.UTF-8; alias x="echo 'a b'"; alias -L x"#,
			b"alias x='echo '\\''a b'\\'\n",
			b"",
			0,
		),
		(
			"zt-typeset-tail/C",
			br#"LC_ALL=C; y="echo 'a b'"; typeset -p y"#,
			b"typeset y='echo '\\''a b'\\'\n",
			b"",
			0,
		),
		(
			"zt-typeset-tail/u8mb",
			br#"LC_ALL=C.UTF-8; y="echo 'a b'"; typeset -p y"#,
			b"typeset y='echo '\\''a b'\\'\n",
			b"",
			0,
		),
		("zt-typeset-lone-q/C", br#"LC_ALL=C; y="'"; typeset -p y"#, b"typeset y=\\'\n", b"", 0),
		(
			"zt-typeset-lone-q/u8mb",
			br#"LC_ALL=C.UTF-8; y="'"; typeset -p y"#,
			b"typeset y=\\'\n",
			b"",
			0,
		),
		(
			"zt-typeset-arr-tail/C",
			br#"LC_ALL=C; a=("x'" "'"); typeset -p a"#,
			b"typeset -a a=( 'x'\\' \\' )\n",
			b"",
			0,
		),
		(
			"zt-typeset-arr-tail/u8mb",
			br#"LC_ALL=C.UTF-8; a=("x'" "'"); typeset -p a"#,
			b"typeset -a a=( 'x'\\' \\' )\n",
			b"",
			0,
		),
	];
	check(ModeId::Zsh, "zsh", rows, controls);
}
