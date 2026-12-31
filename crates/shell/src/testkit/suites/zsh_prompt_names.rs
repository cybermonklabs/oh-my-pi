//! zsh named directories (`hash -d`, `unhash -d`, `~name`, `$nameddirs`,
//! `$userdirs`, `${(D)…}`, `cd`/`dirs` output), prompt expansion
//! (`print -P`, `${(%)…}`, attributes for `TERM=xterm-256color` and
//! `TERM=dumb`), startup parameters and `disable`/`enable` of module
//! builtins. Expected output from `/bin/zsh -f -c` 5.9 run with
//! `env -i HOME=/tmp/pn/h PATH=/usr/bin:/bin TERM=…` over the same
//! directories.

use crate::{
	bash::{ModeId, Script, ShellInit},
	testkit::{FakeHost, Fault, Rig, fault::skeleton_init},
};

/// The user's directory bookmarks file (`~/.dotfiles/zsh/22-bookmarks.zsh`).
const BOOKMARKS: &str = r#"# Usage: cd ~w, cd ~dot, bml, bmj
[[ -n "$_BOOKMARKS_LOADED" ]] && return
_BOOKMARKS_LOADED=1

typeset -A BOOKMARKS=(
   dot     ~/.dotfiles
   dl      ~/Downloads
   cfg     ~/.config
)

# Register as named directories
for name loc in ${(kv)BOOKMARKS}; do
   hash -d $name=${~loc}
done

# List bookmarks
bml() {
   for name loc in ${(kv)BOOKMARKS}; do
      printf "~%-6s -> %s\n" "$name" "${~loc}"
   done | sort
}
"#;

/// Run `src` as `zsh -c src` with `TERM=term`, `HOME=/tmp/pn/h` and the
/// oracle's directories: stdout, stderr, status.
fn zsh_term(src: &str, term: &str) -> (String, String, i32) {
	let host = FakeHost::new();
	for d in [
		"/tmp/pn/h/proj/sub",
		"/tmp/pn/h/.dotfiles/zsh",
		"/tmp/pn/h/Downloads",
		"/tmp/pn/h/.config",
		"/tmp/pn/w",
	] {
		host.fs.add_dir(d);
	}
	host
		.fs
		.add_file("/tmp/pn/h/.dotfiles/zsh/22-bookmarks.zsh", BOOKMARKS.as_bytes(), 0o644);
	let mut init = ShellInit { mode: ModeId::Zsh, argv0: "zsh".into(), ..skeleton_init(&[]) };
	init.env.push(("HOME".into(), "/tmp/pn/h".into()));
	init.env.push(("TERM".into(), term.into()));
	let mut rig = Rig::new(host, init);
	let status = rig.run(Script::command(src.as_bytes().to_vec()), Fault::None);
	(
		String::from_utf8_lossy(&rig.host.stdout.bytes()).into_owned(),
		String::from_utf8_lossy(&rig.host.stderr.bytes()).into_owned(),
		status,
	)
}

/// [`zsh_term`] with `TERM=dumb`.
fn zsh(src: &str) -> (String, String, i32) {
	zsh_term(src, "dumb")
}

#[test]
fn hash_d_lists_adds_and_removes() {
	let (out, err, st) = zsh(
		r#"hash -d foo=/tmp/pn/w bar=/tmp/pn/h/proj; hash -d; hash -dL; hash -dm "f*"; unhash -d foo; hash -d; echo $?"#,
	);
	assert_eq!(
		out,
		"bar=/tmp/pn/h/proj\nfoo=/tmp/pn/w\nhash -d bar=/tmp/pn/h/proj\nhash -d \
		 foo=/tmp/pn/w\nfoo=/tmp/pn/w\nbar=/tmp/pn/h/proj\n0\n"
	);
	assert_eq!(err, "");
	assert_eq!(st, 0);
}

#[test]
fn hash_d_errors() {
	let (out, err, st) = zsh(
		r#"hash -d "a b=/x"; echo $?; unhash -d nope; echo $?; hash -d nope; echo $?; hash -dv k=/l"#,
	);
	assert_eq!(out, "1\n1\n1\nk=/l\n");
	assert_eq!(
		err,
		"zsh:hash:1: invalid character in directory name: a b\nzsh:unhash:1: no such hash table \
		 element: nope\nzsh:hash:1: no such directory name: nope\n"
	);
	assert_eq!(st, 0);
}

#[test]
fn tilde_names_expand_and_unknown_ones_fail() {
	let (out, err, st) = zsh("hash -d w=/tmp/pn/w; echo ~w ~w/x; echo ~nosuch; echo after");
	assert_eq!(out, "/tmp/pn/w /tmp/pn/w/x\n");
	assert_eq!(err, "zsh:1: no such user or named directory: nosuch\n");
	assert_eq!(st, 1);
}

#[test]
fn prompt_paths_use_the_longest_named_directory() {
	let (out, _, st) = zsh(
		r#"hash -d p=/tmp/pn/h/proj; cd /tmp/pn/h/proj/sub; print -P "%~ %/ %c %2~ %(2~.deep.shallow)"; cd /tmp/pn/h; print -P %~; x=/tmp/pn/h/proj/a\ b; echo ${(D)x} ${(D)HOME}; print -D /tmp/pn/h/proj/sub /tmp/pn/w"#,
	);
	assert_eq!(out, "~p/sub /tmp/pn/h/proj/sub sub ~p/sub deep\n~\n~p/a\\ b ~\n~p/sub /tmp/pn/w\n");
	assert_eq!(st, 0);
}

#[test]
fn dirs_abbreviates_named_directories() {
	let (out, _, st) = zsh(
		"cd /tmp/pn/h/proj; hash -d p=/tmp/pn/h/proj; dirs; pushd /tmp/pn/w; dirs; dirs -l; dirs -v",
	);
	assert_eq!(out, "~p\n/tmp/pn/w ~p\n/tmp/pn/w /tmp/pn/h/proj\n0\t/tmp/pn/w\n1\t~p\n");
	assert_eq!(st, 0);
}

#[test]
fn nameddirs_parameter_is_the_table() {
	let (out, err, st) = zsh(
		r#"nameddirs[b]=/var; nameddirs[a]=/usr; nameddirs[zz]=/opt; hash -d; echo ${(k)nameddirs}; unset "nameddirs[a]"; echo ${(kv)nameddirs}; userdirs[x]=1; echo no"#,
	);
	assert_eq!(out, "a=/usr\nb=/var\nzz=/opt\na b zz\nb /var zz /opt\n");
	assert_eq!(err, "zsh:1: read-only variable: userdirs\n");
	assert_eq!(st, 1);
}

#[test]
fn parameters_name_directories_only_interactively() {
	let (out, _, st) = zsh(
		"hash -d x=/tmp/pn/h/proj; foo=/tmp/pn/w; echo ~foo; hash -d; setopt autonamedirs; \
		 bar=/tmp/pn/w; hash -d",
	);
	assert_eq!(out, "/tmp/pn/w\nx=/tmp/pn/h/proj\nx=/tmp/pn/h/proj\n");
	assert_eq!(st, 0);
}

#[test]
fn percent_flag_expands_prompt_escapes() {
	let (out, _, st) = zsh(
		r#"cd /tmp/pn/h/proj; echo ${(%):-%~} "${(%):-%%x}" ${(%%):-a%#}; x="%F{red}r%f"; print -rn -- ${(%)x}"#,
	);
	assert_eq!(out, "~/proj %x a%\n\x1b[31mr\x1b[39m");
	assert_eq!(st, 0);
}

#[test]
fn attributes_for_xterm_256color() {
	let (out, _, st) = zsh_term(
		r#"print -P "%Bb%bx%Uu%us%Ss%sk%F{red}r%f%K{blue}b%k%F{123}n%f%F{#ff0000}t%f%F{#f00}t%E%{\e[1m%}%G"; print -P "%B%F{green}x%b%f"; print -P "%U"; print -P "%by""#,
		"xterm-256color",
	);
	assert_eq!(
		out,
		concat!(
			"\x1b[1mb\x1b[0mx\x1b[4mu\x1b[24ms\x1b[7ms\x1b[27mk\x1b[31mr\x1b[39m\x1b[44mb\x1b[49m",
			"\x1b[38;5;123mn\x1b[39m\x1b[38;2;255;0;0mt\x1b[39m\x1b[38;2;255;0;0mt\x1b[K\x1b[1m\n",
			"\x1b[1m\x1b[38;2;255;0;0m\x1b[32mx\x1b[0m\x1b[38;2;0;0;2m\x1b[39m\n",
			"\x1b[4m\n",
			"\x1b[0m\x1b[4my\n",
		)
	);
	assert_eq!(st, 0);
}

#[test]
fn attributes_for_dumb() {
	let (out, _, st) = zsh(
		r#"print -P "%Bb%bx%Uu%us%Ss%sk%F{red}r%f%K{blue}b%k%F{123}n%f%F{#ff0000}t%f%F{#f00}t%E%{\e[1m%}%G"; print -P "%B%F{green}x%b%f"; print -P "%U"; print -P "%by""#,
	);
	assert_eq!(
		out,
		concat!(
			"bxussk\x1b[31mr\x1b[39m\x1b[44mb\x1b[49m\x1b[3123mn\x1b[39m\x1b[38;2;255;0;",
			"0mt\x1b[39m\x1b[38;2;255;0;0mt\x1b[1m\n",
			"\x1b[32mx\x1b[39m\n",
			"\ny\n",
		)
	);
	assert_eq!(st, 0);
}

#[test]
fn bookmarks_file_registers_named_directories() {
	let (out, err, st) = zsh(
		"source ~/.dotfiles/zsh/22-bookmarks.zsh; echo st=$?; hash -d; cd ~/.dotfiles/zsh; print -P \
		 %~; cd ~dl; print -P '%~ %d'",
	);
	assert_eq!(
		out,
		concat!(
			"st=0\n",
			"cfg=/tmp/pn/h/.config\n",
			"dl=/tmp/pn/h/Downloads\n",
			"dot=/tmp/pn/h/.dotfiles\n",
			"~dot/zsh\n",
			"~dl /tmp/pn/h/Downloads\n",
		)
	);
	assert_eq!(err, "");
	assert_eq!(st, 0);
}

#[test]
fn zsh_directory_name_hook_names_and_finds_directories() {
	let (out, err, st) = zsh(
		"zsh_directory_name() { if [[ $1 = n && $2 = foo ]]; then reply=(/tmp/pn/w); return 0; fi; \
		 if [[ $1 = d && $2 = /tmp/pn/w* ]]; then reply=(ww 9); return 0; fi; return 1; }; echo \
		 ~[foo]/x; cd /tmp/pn/w; print -P %~; echo ${(D)PWD}; echo ~[bar]; echo after",
	);
	assert_eq!(out, "/tmp/pn/w/x\n~[ww]\n~[ww]\n");
	assert_eq!(err, "zsh:1: no directory expansion: ~[bar]\n");
	assert_eq!(st, 1);
}

#[test]
fn bash_prompt_escapes() {
	// bash 5.3: `x='\u \h \l \# \D{%%} \08 \101 \q'; echo "${x@P}"` with
	// this host's user and name and no terminal on standard input.
	let init = ShellInit { mode: ModeId::Bash, ..skeleton_init(&[]) };
	let mut rig = Rig::new(FakeHost::new(), init);
	let src = r"x='\u \h \l \# \D{%%} \08 \101 \q'; echo ${x@P}";
	let status = rig.run(Script::command(src.as_bytes().to_vec()), Fault::None);
	let out = String::from_utf8_lossy(&rig.host.stdout.bytes()).into_owned();
	assert_eq!(out, "tester testhost tty 1 % \\08 A \\q\n");
	assert_eq!(status, 0);
}

#[test]
fn startup_parameters() {
	let (out, _, st) = zsh(
		"typeset -p TIMEFMT MAILCHECK; echo ${signals[1]} ${signals[-2]} ${signals[-1]} $+HOST \
		 $+MACHTYPE $+VENDOR $+OSTYPE $+CPUTYPE $+TTY",
	);
	assert_eq!(
		out,
		"typeset TIMEFMT='%J  %U user %S system %P cpu %*E total'\ntypeset -i MAILCHECK=60\nEXIT \
		 ZERR DEBUG 1 1 1 1 1 1\n"
	);
	assert_eq!(st, 0);
}

#[test]
fn module_builtins_can_be_disabled() {
	let (out, err, st) =
		zsh("disable log; echo $?; enable log; whence -w log; disable nosuch; echo $?");
	assert_eq!(out, "0\nlog: builtin\n1\n");
	assert_eq!(err, "zsh:disable:1: no such hash table element: nosuch\n");
	assert_eq!(st, 0);
}

/// [`zsh`] as bytes: stdout, stderr, status.
fn zsh_bytes(src: &str) -> (Vec<u8>, Vec<u8>, i32) {
	let host = FakeHost::new();
	host.fs.add_dir("/tmp/pn/h");
	let mut init = ShellInit { mode: ModeId::Zsh, argv0: "zsh".into(), ..skeleton_init(&[]) };
	init.env.push(("HOME".into(), "/tmp/pn/h".into()));
	init.env.push(("TERM".into(), "dumb".into()));
	let mut rig = Rig::new(host, init);
	let status = rig.run(Script::command(src.as_bytes().to_vec()), Fault::None);
	(rig.host.stdout.bytes().to_vec(), rig.host.stderr.bytes().to_vec(), status)
}

/// zsh 5.9's `hash -d` takes a name of `IUSER` characters
/// (`itype_end(name, IUSER, 0)`): under `MULTIBYTE` in a UTF-8 locale a
/// non-ASCII letter or decimal digit is one (`é`, `٣`,
/// `Ⅻ`, `ª`), where `²`, `½`, `①`, a symbol, a
/// mark or an arrow is not; in the C locale, or without `MULTIBYTE`, no
/// byte above ASCII is, and neither is any byte in `~name`. `-`, `.` and
/// `_` are. The join took only ASCII characters, so `hash -d pe=/tmp`
/// with a letter `e` with an acute accent failed in a UTF-8 locale. The
/// cases that refuse or take an ASCII name are controls.
#[test]
fn hash_d_takes_a_multibyte_letter_in_a_utf8_locale() {
	let cases: &[(&str, &[u8], &[u8], i32)] = &[
		(r#"LC_ALL=C.UTF-8; hash -d p$'\xc3\xa9'=/tmp; print st=$?; hash -dL; hash -d"#, b"st=0\nhash -d p\xc3\xa9=/tmp\np\xc3\xa9=/tmp\n", b"", 0),
		(r#"LC_ALL=C.UTF-8; hash -dv p$'\xc3\xa9'=/tmp; print st=$?"#, b"p\xc3\xa9=/tmp\nst=0\n", b"", 0),
		(r#"LC_ALL=C.UTF-8; hash -d a=/tmp p$'\xc3\xa9'=/ b=/usr; print st=$?; hash -dL"#, b"st=0\nhash -d a=/tmp\nhash -d b=/usr\nhash -d p\xc3\xa9=/\n", b"", 0),
		(r#"LC_ALL=C.UTF-8; hash -d p$'\u00b2'=/tmp; print st=$?; hash -d $'\u00c9'a1=/tmp; print st=$?; hash -dL"#, b"st=1\nst=0\nhash -d \xc3\x89a1=/tmp\n", b"zsh:hash:1: invalid character in directory name: p\xc2\xb2\n", 0),
		(r#"LC_ALL=C.UTF-8; hash -d p$'\xc3\xa9'=/tmp; print -r -- ~p$'\xc3\xa9' st=$?"#, b"/tmp st=0\n", b"", 0),
		(r#"LC_ALL=C.UTF-8; setopt posixidentifiers; hash -d p$'\xc3\xa9'=/tmp; print st=$?"#, b"st=0\n", b"", 0),
		(r#"LC_ALL=C.UTF-8; hash -d p$'\xc3\xa9'=/tmp; unhash -d p$'\xc3\xa9'; print st=$?; hash -d"#, b"st=0\n", b"", 0),
		(r#"LC_ALL=C.UTF-8; print -r -- ~p$'\xc3\xa9'; print st=$?"#, b"", b"zsh:1: no such user or named directory: p\xc3\xa9\n", 1),
		(r#"LC_ALL=C.UTF-8; hash -d p$'\u0663'=/tmp 2>/dev/null; print nd_arabic3 $?; hash -d p$'\u216b'=/tmp 2>/dev/null; print nl_roman12 $?; hash -d p$'\u00bd'=/tmp 2>/dev/null; print no_half $?; hash -d p$'\u00aa'=/tmp 2>/dev/null; print lo_ordf $?; hash -d p$'\u00b7'=/tmp 2>/dev/null; print po_middot $?; hash -d p$'\u01c5'=/tmp 2>/dev/null; print lt_dz $?; hash -d p$'\u0967'=/tmp 2>/dev/null; print nd_devanagari1 $?; hash -d p$'\u0301'=/tmp 2>/dev/null; print mn_acute $?; hash -d p$'\u2460'=/tmp 2>/dev/null; print no_circled1 $?; hash -d p$'\u02b0'=/tmp 2>/dev/null; print lm_modh $?; hash -d p$'\uff11'=/tmp 2>/dev/null; print nd_fullwidth1 $?; hash -d p$'\u00a9'=/tmp 2>/dev/null; print so_copy $?;"#, b"nd_arabic3 0\nnl_roman12 0\nno_half 1\nlo_ordf 0\npo_middot 1\nlt_dz 0\nnd_devanagari1 0\nmn_acute 1\nno_circled1 1\nlm_modh 0\nnd_fullwidth1 0\nso_copy 1\n", b"", 0),
		("LC_ALL=C.UTF-8; hash -d pp=/tmp p-x.y_z=/tmp; print st=$?; hash -dL", b"st=0\nhash -d p-x.y_z=/tmp\nhash -d pp=/tmp\n", b"", 0),
		(r#"LC_ALL=C.UTF-8; unsetopt multibyte; hash -d p$'\xc3\xa9'=/tmp; print st=$?; hash -dL; hash -d"#, b"st=1\n", b"zsh:hash:1: invalid character in directory name: p\xc3\xa9\n", 0),
		(r#"LC_ALL=C.UTF-8; hash -d p$'\u2192'=/tmp; print st=$?"#, b"st=1\n", b"zsh:hash:1: invalid character in directory name: p\xe2\x86\x92\n", 0),
		(r#"LC_ALL=C.UTF-8; hash -d $'\U1F600'=/tmp; print st=$?"#, b"st=1\n", b"zsh:hash:1: invalid character in directory name: \xf0\x9f\x98\x80\n", 0),
		(r#"LC_ALL=C; hash -d p$'\xc3\xa9'=/tmp; print -r -- ~p$'\xc3\xa9' st=$?"#, b"~p\xc3\xa9 st=1\n", b"zsh:hash:1: invalid character in directory name: p\\M-C\\M-)\n", 0),
		(r#"LC_ALL=C; print -r -- ~p$'\xc3\xa9'; print st=$?"#, b"~p\xc3\xa9\nst=0\n", b"", 0),
		(r#"LC_ALL=C.UTF-8; unsetopt multibyte; print -r -- ~p$'\xc3\xa9'; print st=$?"#, b"~p\xc3\xa9\nst=0\n", b"", 0),
	];
	for &(src, out, err, st) in cases {
		assert_eq!(zsh_bytes(src), (out.to_vec(), err.to_vec(), st), "{src}");
	}
}

/// zsh 5.9 shows a name `hash -d` refuses as its `%s` does (`nicezputs`,
/// here zsh_quote::niceformat): a byte the locale cannot decode as
/// `\M-` with its low seven bits, a control character as `^A` or `\t`,
/// the locale decoding the name whatever `MULTIBYTE` says, and
/// `PRINT_EIGHT_BIT` passing every byte above ASCII through. `unhash -d`
/// shows a name it cannot find the same way. The join wrote the name's
/// bytes as they are.
#[test]
fn hash_d_shows_a_refused_name_as_zsh_does() {
	let cases: &[(&str, &[u8], &[u8], i32)] = &[
		(r#"LC_ALL=C; hash -d p$'\xc3\xa9'=/tmp; print st=$?; hash -dL; hash -d"#, b"st=1\n", b"zsh:hash:1: invalid character in directory name: p\\M-C\\M-)\n", 0),
		(r#"LC_ALL=C; hash -d $'\xc3\xa9\x01'=/tmp; print st=$?"#, b"st=1\n", b"zsh:hash:1: invalid character in directory name: \\M-C\\M-)^A\n", 0),
		(r#"LC_ALL=C.UTF-8; hash -d $'\xc3\xa9\x01'=/tmp; print st=$?"#, b"st=1\n", b"zsh:hash:1: invalid character in directory name: \xc3\xa9^A\n", 0),
		(r#"LC_ALL=C.UTF-8; unsetopt multibyte; hash -d $'\xc3\xa9\x01'=/tmp; print st=$?"#, b"st=1\n", b"zsh:hash:1: invalid character in directory name: \xc3\xa9^A\n", 0),
		(r#"LC_ALL=C; hash -d p$'\xff'=/tmp; print st=$?"#, b"st=1\n", b"zsh:hash:1: invalid character in directory name: p\\M-^?\n", 0),
		(r#"LC_ALL=C.UTF-8; hash -d p$'\xff'=/tmp; print st=$?"#, b"st=1\n", b"zsh:hash:1: invalid character in directory name: p\\M-^?\n", 0),
		(r#"LC_ALL=C.UTF-8; unsetopt multibyte; hash -d p$'\xff'=/tmp; print st=$?"#, b"st=1\n", b"zsh:hash:1: invalid character in directory name: p\\M-^?\n", 0),
		(r#"LC_ALL=C; hash -d p$'\t'x=/tmp; print st=$?"#, b"st=1\n", b"zsh:hash:1: invalid character in directory name: p\\tx\n", 0),
		(r#"LC_ALL=C.UTF-8; hash -d p$'\t'x=/tmp; print st=$?"#, b"st=1\n", b"zsh:hash:1: invalid character in directory name: p\\tx\n", 0),
		(r#"LC_ALL=C; setopt printeightbit; hash -d p$'\xc3\xa9'$'\x01'=/tmp; print st=$?"#, b"st=1\n", b"zsh:hash:1: invalid character in directory name: p\xc3\xa9^A\n", 0),
		(r#"LC_ALL=C.UTF-8; setopt printeightbit; hash -d p$'\xc3\xa9'$'\x01'=/tmp; print st=$?"#, b"st=1\n", b"zsh:hash:1: invalid character in directory name: p\xc3\xa9^A\n", 0),
		(r#"LC_ALL=C.UTF-8; unsetopt multibyte; setopt printeightbit; hash -d p$'\xc3\xa9'$'\x01'=/tmp; print st=$?"#, b"st=1\n", b"zsh:hash:1: invalid character in directory name: p\xc3\xa9^A\n", 0),
		(r#"LC_ALL=C; setopt printeightbit; hash -d p$'\xff'x=/tmp; print st=$?"#, b"st=1\n", b"zsh:hash:1: invalid character in directory name: p\xffx\n", 0),
		(r#"LC_ALL=C.UTF-8; setopt printeightbit; hash -d p$'\xff'x=/tmp; print st=$?"#, b"st=1\n", b"zsh:hash:1: invalid character in directory name: p\xffx\n", 0),
		(r#"LC_ALL=C; hash -d p$'\xc3\xa9'=/tmp; unhash -d p$'\xc3\xa9'; print st=$?; hash -d"#, b"st=1\n", b"zsh:hash:1: invalid character in directory name: p\\M-C\\M-)\nzsh:unhash:1: no such hash table element: p\\M-C\\M-)\n", 0),
		(r#"LC_ALL=C.UTF-8; unsetopt multibyte; hash -d p$'\u2192'=/tmp; print st=$?"#, b"st=1\n", b"zsh:hash:1: invalid character in directory name: p\xe2\x86\x92\n", 0),
		(r#"LC_ALL=C.UTF-8; unsetopt multibyte; hash -d $'\U1F600'=/tmp; print st=$?"#, b"st=1\n", b"zsh:hash:1: invalid character in directory name: \xf0\x9f\x98\x80\n", 0),
	];
	for &(src, out, err, st) in cases {
		assert_eq!(zsh_bytes(src), (out.to_vec(), err.to_vec(), st), "{src}");
	}
}
