//! Builtins that make, read, write or pass on a file name holding a byte
//! that is not UTF-8 agree on its bytes. Each row is a script the shell runs
//! in a fresh directory with every builtin in-process, and the exit status
//! and stdout that GNU's tool gives for it, or, for a tool GNU has none of,
//! the program the builtin follows: ripgrep 14.1.1, fd 10.2.0, sd 1.0.0,
//! perl 5.40.1, moreutils 0.69 (`isutf8` and `ts`), debianutils 5.23.2
//! (`which`), file 5.46, watchexec 2.8.0, fswatch 1.14.0, procps 4.0.4
//! (`pgrep`), ast-grep 0.39.6, rsync, direnv 2.32.1 and git 2.47.3. Each was
//! measured from a script run by bash as uid 1000 in the C.UTF-8 locale, or
//! in the C locale where the row sets it. Failure mode: one builtin names the
//! file by its bytes and the other by a copy with U+FFFD in place of the
//! byte, so the pipeline opens, prints or matches another name.
//!
//! Linux only: a name that is not UTF-8 is a Linux file system's.
#![cfg(target_os = "linux")]

use std::collections::HashMap;

use super::*;

/// A script, and the exit status and stdout it gives.
struct Row {
	script: &'static str,
	status: i32,
	stdout: &'static [u8],
}

/// What the direnv rows run first: direnv's state under the directory, and
/// an `.envrc` in `e\377`.
const DIRENV_PRELUDE: &str = "export HOME=$PWD/h XDG_DATA_HOME=$PWD/h/data \
                              XDG_CONFIG_HOME=$PWD/h/config XDG_CACHE_HOME=$PWD/h/cache \
                              TERM=dumb; unset DIRENV_DIR DIRENV_FILE DIRENV_DIFF DIRENV_WATCHES \
                              DIRENV_LOG_FORMAT DIRENV_CONFIG; mkdir -p h $'e\\xff'; echo 'export \
                              A=1' > $'e\\xff'/.envrc; ";

/// Runs each of `rows` after `prelude` in a fresh directory, every builtin
/// in-process, and panics naming each row whose status or stdout differs.
async fn check(prelude: &str, rows: &[Row]) {
	check_in(&[], prelude, rows).await;
}

/// [`check`] in a session whose starting environment also holds `session`.
async fn check_in(session: &[(&str, &str)], prelude: &str, rows: &[Row]) {
	let mut failed = Vec::new();
	for row in rows {
		let dir = tempfile::tempdir().expect("scratch directory");
		let work = dir.path().join("d");
		std::fs::create_dir(&work).expect("working directory");
		let out = dir.path().join("out");
		let command = format!(
			"export LC_ALL=C.UTF-8\ncd {} || exit 99\n{{\n{prelude}{}\n}} >{} 2>/dev/null",
			quote_arg(work.to_str().expect("utf-8 path")),
			row.script,
			quote_arg(out.to_str().expect("utf-8 path")),
		);
		let mut session_env =
			HashMap::from([("PI_DISABLE_UUTILS_BUILTINS".to_owned(), "0".to_owned())]);
		session_env.extend(
			session
				.iter()
				.map(|&(name, value)| (name.to_owned(), value.to_owned())),
		);
		let result = execute_shell(
			ShellExecuteOptions { command, session_env: Some(session_env), ..Default::default() },
			None,
			CancelToken::default(),
		)
		.await
		.expect("shell execution");
		let stdout = std::fs::read(&out).unwrap_or_default();
		if result.exit_code != Some(row.status) || stdout != row.stdout {
			failed.push(format!(
				"{}\n  want {} {:?}\n  got  {:?} {:?}",
				row.script,
				row.status,
				row.stdout.escape_ascii().to_string(),
				result.exit_code,
				stdout.escape_ascii().to_string(),
			));
		}
	}
	assert!(failed.is_empty(), "{}", failed.join("\n"));
}

/// `date -r` and `date -f` read the file a name that is not UTF-8 names.
#[tokio::test(flavor = "multi_thread")]
async fn date_reads_the_file_it_is_given_by_its_bytes() {
	check("", DATE).await;
}

/// `xargs` hands its input words, and `-I`'s replacements, to the command as
/// bytes.
#[tokio::test(flavor = "multi_thread")]
async fn xargs_passes_on_the_bytes_of_its_input() {
	check("", XARGS).await;
}

/// `find` starts at, tests, prints, writes to and runs commands with the bytes
/// of the names it is given and finds.
#[tokio::test(flavor = "multi_thread")]
async fn find_reads_and_writes_names_by_their_bytes() {
	check("", FIND).await;
}

/// A checksum line names its file by its bytes, a backslash, newline and
/// carriage return escaped, and `-c` reads that name back.
#[tokio::test(flavor = "multi_thread")]
async fn checksum_lines_name_the_file_by_its_bytes() {
	check("", CHECKSUMS).await;
}

/// `sed` names its backup, matches its patterns and writes its replacements and
/// text with the bytes of its arguments.
#[tokio::test(flavor = "multi_thread")]
async fn sed_takes_the_bytes_of_its_script() {
	check("", SED).await;
}

/// `grep` matches the bytes of its patterns, and selects files by the bytes of
/// its globs.
#[tokio::test(flavor = "multi_thread")]
async fn grep_takes_the_bytes_of_its_patterns_and_globs() {
	check("", GREP).await;
}

/// `TMPDIR`, `SIMPLE_BACKUP_SUFFIX`, `PATH`, `HOME`, `BROWSER` and the other
/// values builtins read from the environment keep their bytes, and `printenv`,
/// awk's `ENVIRON`, perl's `%ENV`, `env -S` and entr's message hand them on.
#[tokio::test(flavor = "multi_thread")]
async fn builtins_read_the_bytes_of_environment_values() {
	check("", ENVIRONMENT).await;
}

/// `open` runs the executable named by `TERMINAL` for a `Terminal=true`
/// desktop entry when neither preferred launcher is on `PATH`.
#[tokio::test(flavor = "multi_thread")]
async fn open_runs_the_terminal_fallback_by_its_bytes() {
	check("", &[Row {
		script: r#"printf '[Desktop Entry]\nType=Application\nName=Fixture\nExec=fixture %%u\nTerminal=true\n' > terminal.desktop
printf '#!/bin/sh\nprintf "%%s\\n" "$@" > got\n' > $'term\xff'
/bin/chmod +x $'term\xff' || exit 99
DISPLAY=:0 PATH=$PWD TERMINAL=$'term\xff' open -W -a ./terminal.desktop http://example.invalid/ && cat got"#,
		status: 0,
		stdout: b"-e\nfixture\nhttp://example.invalid/\n",
	}])
	.await;
}

/// An option value that names a file or a suffix keeps its bytes, and so do the
/// other arguments beside a text option given bytes that are not UTF-8, and
/// a word that only begins like `tail`'s obsolete `+N`.
#[tokio::test(flavor = "multi_thread")]
async fn option_values_name_files_by_their_bytes() {
	check("", OPTIONS).await;
}

/// `ls -l`, `ls -C`, `ls --color`, `stat`, `tail`, `diff`, `du`, `realpath`
/// and `readlink` print a name by its bytes, quoted where GNU quotes it.
#[tokio::test(flavor = "multi_thread")]
async fn builtins_print_names_by_their_bytes() {
	check("", OUTPUT).await;
}

/// A format or delimiter a builtin writes keeps its bytes (`date`, `seq`,
/// `stat`, `comm`, `find -printf`, the time styles of `ls` and `du`, `grep
/// --group-separator`, `column -o`), and so do the values and names `env` and
/// `diff` write.
#[tokio::test(flavor = "multi_thread")]
async fn builtins_write_their_text_arguments_as_given() {
	check("", TEXT).await;
}

/// `column -s` refuses a separator its locale cannot decode, as util-linux
/// does, instead of reading the bytes as U+FFFD.
#[tokio::test(flavor = "multi_thread")]
async fn column_refuses_an_input_separator_its_locale_cannot_decode() {
	check("", COLUMN).await;
}

/// `ls --ignore` and `--hide`, `du --exclude` and `diff -x` match a glob that
/// is not UTF-8 against each name by their bytes.
#[tokio::test(flavor = "multi_thread")]
async fn builtins_match_globs_by_their_bytes() {
	check("", GLOBS).await;
}

/// What the watch rows run first: `poke` touches its arguments every 0.2 s
/// until it is killed, so a watcher sees an event however late it starts to
/// watch, and the row ends on that event, not on a clock.
const WATCH_PRELUDE: &str = "poke() { while :; do sleep 0.2; touch \"$@\"; done; }; ";

/// `rg`, `fd`, `sd`, `perl`, `isutf8`, `which`, `file`, `watchexec`,
/// `fswatch`, `pgrep`, `ts` and `sg` read and print names and text as the
/// programs they follow do.
#[tokio::test(flavor = "multi_thread")]
async fn tools_without_gnu_take_names_as_their_programs_do() {
	check(WATCH_PRELUDE, NO_GNU).await;
}

/// `direnv` allows, loads, exports and reports an `.envrc` by the bytes of its
/// path, as direnv 2.32.1 does.
#[tokio::test(flavor = "multi_thread")]
async fn direnv_loads_an_envrc_by_the_bytes_of_its_path() {
	check(DIRENV_PRELUDE, DIRENV).await;
}

/// `${x,,}` and `${x^^}` change the case of a value's characters and keep each
/// byte that is not UTF-8, as bash 5.2 does.
#[tokio::test(flavor = "multi_thread")]
async fn case_expansion_keeps_the_bytes_of_a_value() {
	check("", EXPANSION).await;
}

/// With pi's git layers on, git runs with the bytes of its words, as git 2.47.3
/// runs without them.
#[tokio::test(flavor = "multi_thread")]
async fn git_runs_with_the_bytes_of_its_words() {
	check_in(&[("PI_SMART_GIT", "1")], "", GIT).await;
}

/// `lsof` takes the file a name that is not UTF-8 names for that file alone,
/// not for the file system it is on.
#[tokio::test(flavor = "multi_thread")]
async fn lsof_selects_a_file_by_the_bytes_of_its_name() {
	check("", LSOF).await;
}

const DATE: &[Row] = &[
	Row {
		script: r"touch $'x\xff'; date -r $'x\xff' +%Y >/dev/null && echo ok",
		status: 0,
		stdout: b"ok\n",
	},
	Row {
		script: r"printf '2020-01-02\n' | tee $'x\xff' >/dev/null; date -f $'x\xff' +%Y",
		status: 0,
		stdout: b"2020\n",
	},
];

const XARGS: &[Row] = &[
	Row { script: r"touch $'x\xff'; printf 'x\377\n' | xargs ls", status: 0, stdout: b"x\xff\n" },
	Row { script: r"touch $'x\xff'; printf 'x\377\0' | xargs -0 ls", status: 0, stdout: b"x\xff\n" },
	Row {
		script: r"touch $'x\xff'; printf 'x\377:' | xargs -d : ls",
		status: 0,
		stdout: b"x\xff\n",
	},
	Row {
		script: r"touch $'x\xff'; echo x | xargs -I{} ls $'x\xff'",
		status: 0,
		stdout: b"x\xff\n",
	},
	Row {
		script: r"touch $'x\xff'; printf 'x\377\n' | xargs -I{} ls {}",
		status: 0,
		stdout: b"x\xff\n",
	},
	Row { script: r"echo hi | xargs -I $'\xff' echo $'a\xffb'", status: 0, stdout: b"ahib\n" },
];

const FIND: &[Row] = &[
	Row { script: r"touch $'x\U10FF80'; find . -name $'x\x80' | wc -l", status: 0, stdout: b"0\n" },
	Row {
		script: r"touch $'x\U10FF80' $'x\x80'; find . -name $'x\U10FF80' | od -An -tx1",
		status: 0,
		stdout: b" 2e 2f 78 f4 8f be 80 0a\n",
	},
	Row {
		script: r"touch $'x\U10FFFF'; find . -path $'./x\xff' | wc -l",
		status: 0,
		stdout: b"0\n",
	},
	Row {
		script: r"echo hi | tee $'x\xff' >/dev/null; find . -name 'x*' | xargs cat",
		status: 0,
		stdout: b"hi\n",
	},
	Row { script: r"find . -maxdepth 0 -fprint $'x\xff'; cat $'x\xff'", status: 0, stdout: b".\n" },
	Row {
		script: r"find . -maxdepth 0 -fprint0 $'x\xff'; cat $'x\xff' | tr '\0' N",
		status: 0,
		stdout: b".N",
	},
	Row {
		script: r"find . -maxdepth 0 -fprintf $'x\xff' '%p\n'; cat $'x\xff'",
		status: 0,
		stdout: b".\n",
	},
	Row {
		script: r"find . -maxdepth 0 -fls $'x\xff'; cat $'x\xff' | wc -l",
		status: 0,
		stdout: b"1\n",
	},
	Row {
		script: r"touch -d 2099-01-01 $'x\xff'; find . -maxdepth 0 -newer $'x\xff'; echo $?",
		status: 0,
		stdout: b"0\n",
	},
	Row {
		script: r"touch -d 2099-01-01 $'x\xff'; find . -maxdepth 0 -anewer $'x\xff'; echo $?",
		status: 0,
		stdout: b"0\n",
	},
	Row { script: r"touch $'x\xff'; find . -samefile $'x\xff'", status: 0, stdout: b"./x\xff\n" },
	Row {
		script: r"echo hi | tee $'x\xff' >/dev/null; find . -maxdepth 0 -exec cat $'x\xff' ';'",
		status: 0,
		stdout: b"hi\n",
	},
	Row {
		script: r"echo hi | tee $'x\xff' >/dev/null; find . -maxdepth 0 -exec cat $'x\xff' {} + 2>/dev/null; echo $?",
		status: 0,
		stdout: b"hi\n1\n",
	},
	Row {
		script: r"touch $'x\xff'; printf 'x\377\0' > list; find -files0-from list -maxdepth 0",
		status: 0,
		stdout: b"x\xff\n",
	},
	Row {
		script: r"printf '.\0' | tee $'x\xff' >/dev/null; find -files0-from $'x\xff' -maxdepth 0",
		status: 0,
		stdout: b".\n",
	},
	Row { script: r"mkdir $'d\xff'; find $'d\xff'", status: 0, stdout: b"d\xff\n" },
	Row {
		script: r"mkdir $'\xef\xbf\xbd'; find $'\xef\xbf\xbd' -maxdepth 0 -print -o -name $'\xff'",
		status: 0,
		stdout: b"\xef\xbf\xbd\n",
	},
	Row {
		script: r"touch $'x\xff'; find . -name 'x*' -printf '%p|%f|%h|%P\n'",
		status: 0,
		stdout: b"./x\xff|x\xff|.|x\xff\n",
	},
	Row {
		script: r"mkdir $'d\xff'; ln -s $'x\xff' $'d\xff'/l; find $'d\xff' -name l -printf '%H|%l\n'",
		status: 0,
		stdout: b"d\xff|x\xff\n",
	},
	Row {
		script: r"touch $'x\xff' 'a b' $'c\td' $'\xc3\xa9' 'b\s'; find . -name '[xacb\303]*' -ls | sed 's/.* \.\//.\//' | sort",
		status: 0,
		stdout: b"./a\\ b\n./b\\\\s\n./c\\td\n./x\\377\n",
	},
	Row {
		script: r"touch $'x\xff'; find . -name 'x*' -print0 | xargs -0 ls",
		status: 0,
		stdout: b"./x\xff\n",
	},
	Row { script: r"touch $'x\xff'; find . -path ./$'x\xff'", status: 0, stdout: b"./x\xff\n" },
	Row { script: r"touch $'x\xff'; find . -name $'*\xff'", status: 0, stdout: b"./x\xff\n" },
	Row {
		script: r"touch $'x\xff' $'x\xfe'; find . -name $'x\xff'",
		status: 0,
		stdout: b"./x\xff\n",
	},
];

const CHECKSUMS: &[Row] = &[
	Row {
		script: r"echo hi | tee $'x\xff' >/dev/null; sha256sum $'x\xff'",
		status: 0,
		stdout: b"98ea6e4f216f2fb4b69fff9b3a44842c38686ca685f3f55dc48c5d3fb1107be4  x\xff\n",
	},
	Row {
		script: r"echo hi | tee $'x\xff' >/dev/null; sha256sum --tag $'x\xff'",
		status: 0,
		stdout:
			b"SHA256 (x\xff) = 98ea6e4f216f2fb4b69fff9b3a44842c38686ca685f3f55dc48c5d3fb1107be4\n",
	},
	Row {
		script: r"echo hi | tee $'x\xff' >/dev/null; sha256sum -z $'x\xff' | tr '\0' N",
		status: 0,
		stdout: b"98ea6e4f216f2fb4b69fff9b3a44842c38686ca685f3f55dc48c5d3fb1107be4  x\xffN",
	},
	Row {
		script: r"echo hi | tee $'a\\\xff' >/dev/null; sha256sum $'a\\\xff'",
		status: 0,
		stdout: b"\\98ea6e4f216f2fb4b69fff9b3a44842c38686ca685f3f55dc48c5d3fb1107be4  a\\\\\xff\n",
	},
	Row {
		script: r"echo hi | tee $'x\xff' >/dev/null; cksum $'x\xff'",
		status: 0,
		stdout: b"1479881546 3 x\xff\n",
	},
	Row {
		script: r"echo hi | tee $'x\xff' >/dev/null; md5sum $'x\xff' > s; md5sum -c s",
		status: 0,
		stdout: b"x\xff: OK\n",
	},
];

const SED: &[Row] = &[
	Row {
		script: r"echo a > f; sed -i$'\xff' s/a/b/ f; cat f$'\xff' f",
		status: 0,
		stdout: b"a\nb\n",
	},
	Row { script: r"touch $'x\xff'; ls | sed -n $'/\xff/p'", status: 0, stdout: b"x\xff\n" },
	Row { script: r"touch $'x\xff'; ls | sed $'s/\xff/y/'", status: 0, stdout: b"xy\n" },
	Row { script: r"printf 'x\377\n' | sed $'y/\xff/z/'", status: 0, stdout: b"xz\n" },
	Row { script: r"echo q | sed $'a x\xff'", status: 0, stdout: b"q\nx\xff\n" },
	Row { script: r"echo q | sed $'s/q/\xff/'", status: 0, stdout: b"\xff\n" },
	Row { script: r"printf 'x\377\nq\n' | sed -n $'/x\xff$/p'", status: 0, stdout: b"x\xff\n" },
	Row { script: r"echo x41 | sed 's/\x5cx41/Y/'", status: 0, stdout: b"Y\n" },
	Row { script: r"echo A | sed 's/\x5cx41/Y/'", status: 0, stdout: b"A\n" },
	Row { script: r"echo xyz | sed 's/\x5cxyz/Q/'", status: 0, stdout: b"Q\n" },
	Row { script: r"echo q | sed $'s/\\q\xff/Y/'", status: 0, stdout: b"q\n" },
	Row {
		script: r"printf '\357\200\200\n' | sed -n $'/\xef/p'",
		status: 0,
		stdout: b"\xef\x80\x80\n",
	},
	Row { script: r"printf '\302\277\n' | sed $'s/\xbf/Y/'", status: 0, stdout: b"\xc2Y\n" },
	Row { script: r"echo q | sed $'s/q/\\\xff/'", status: 0, stdout: b"\xff\n" },
	Row { script: r"echo q | sed $'s/q/\\u\\\xffb/'", status: 0, stdout: b"\xffb\n" },
	Row { script: r"echo q | sed $'s/q/\\U\\\xffb/'", status: 0, stdout: b"\xffB\n" },
	Row {
		script: r#"printf ' \n\200\n\351\n\303\251\n\303\211\n' > t; p=$(printf '[\x7f-\x80]'); sed -n "s/$p/<&>/p" t | od -An -tx1"#,
		status: 0,
		stdout: b"",
	},
	Row {
		script: r#"p=$(printf '\x80'); printf '\200\n' | sed -n "s/$p/<&>/p" | od -An -tx1"#,
		status: 0,
		stdout: b" 3c 80 3e 0a\n",
	},
];

const GREP: &[Row] = &[
	Row {
		script: r"echo hi | tee $'x\U10FF80' $'x\x80' >/dev/null; grep -r --include=$'x\x80' hi . | wc -l",
		status: 0,
		stdout: b"1\n",
	},
	Row { script: r"printf '\303\251\n' | grep -c $'\xc3'", status: 0, stdout: b"1\n" },
	Row { script: r"printf 'x\377\n' | grep -a -i $'X\xff'", status: 0, stdout: b"x\xff\n" },
	Row { script: r"printf 'x\377\n' | grep -a -F $'x\xff'", status: 0, stdout: b"x\xff\n" },
	Row {
		script: r"printf 'x\377\n' > p; printf 'x\377\n' | grep -a -f p",
		status: 0,
		stdout: b"x\xff\n",
	},
	Row { script: r"touch $'x\xff'; ls | grep -a $'\xff'", status: 0, stdout: b"x\xff\n" },
	Row {
		script: r"echo hi | tee $'x\xff' >/dev/null; grep -r --include=$'x\xff' hi .",
		status: 0,
		stdout: b"./x\xff:hi\n",
	},
	Row {
		script: r"echo hi | tee $'x\xff' >/dev/null; grep -r --exclude=$'x\xff' hi . | wc -l",
		status: 0,
		stdout: b"0\n",
	},
	Row { script: r"touch $'x\xff'; ls | grep -c -w $'x\xff'", status: 0, stdout: b"1\n" },
	Row { script: r"touch $'x\xff'; ls | grep -c $'\\<x\xff'", status: 0, stdout: b"1\n" },
	Row { script: r"touch $'x\xff'; ls | grep -c $'\\bx\xff'", status: 0, stdout: b"1\n" },
	Row { script: r"printf 'a \342\202\n' | grep -cw $'\xe2\x82'", status: 0, stdout: b"1\n" },
	Row { script: r"printf '\303\251\n' | grep -ci $'\xa9'", status: 1, stdout: b"0\n" },
	Row { script: r"printf '\303\277\n' | grep -ci $'\xc3'", status: 1, stdout: b"0\n" },
	Row {
		script: r"printf '\303\251\n' | grep -c -e $'\xa9' -e '[0-9]'",
		status: 1,
		stdout: b"0\n",
	},
	Row { script: r"printf 'x\377\n' | grep -ci $'\xff'", status: 0, stdout: b"1\n" },
	Row { script: r"printf '\303\251\n' | grep -ci $'\xc3'", status: 0, stdout: b"1\n" },
	Row {
		script: r"printf '\342\202\254\n' | grep -c -e $'\xe2\x82' -e '[0-9]'",
		status: 0,
		stdout: b"1\n",
	},
	Row { script: r"printf 'x\251\n' | grep -c -e $'x\xa9' -e '[0-9]'", status: 0, stdout: b"1\n" },
	Row {
		script: r"printf 'hi\n' > $'x\xfe'; grep -r --include=$'x\xff' hi .",
		status: 1,
		stdout: b"",
	},
	Row {
		script: r"printf 'hi\n' > $'x\xfe'; grep -r --exclude=$'x\xff' hi .",
		status: 0,
		stdout: b"./x\xfe:hi\n",
	},
	Row {
		script: r"export LC_ALL=C; touch $'x\xff'; ls | grep -c '^x.$'",
		status: 0,
		stdout: b"1\n",
	},
	Row {
		script: r"export LC_ALL=C; printf 'a\357b\n' | grep -c $'[\xef]'",
		status: 0,
		stdout: b"1\n",
	},
	Row {
		script: r"export LC_ALL=C; printf 'a\357b\n' | grep -cP $'\xef'",
		status: 0,
		stdout: b"1\n",
	},
	Row {
		script: r"export LC_ALL=C; printf 'x\377\n' | grep -c $'x\xff'",
		status: 0,
		stdout: b"1\n",
	},
	Row {
		script: r"export LC_ALL=C; printf 'abc\n' | grep -c $'ab\xef\xbf\xbd*c'",
		status: 1,
		stdout: b"0\n",
	},
	Row {
		script: r"export LC_ALL=C; touch $'\xc3\xa9\xff'; ls | grep -cP $'^\\Q\xc3\xa9\\E.$'",
		status: 0,
		stdout: b"1\n",
	},
	Row {
		script: r"export LC_ALL=C; printf '\377\n' | grep -cP $'\\Q\xff\\E'",
		status: 0,
		stdout: b"1\n",
	},
	Row {
		script: r"export LC_ALL=C; printf 'a\377\n' | grep -cP $'a\\Q\xff'",
		status: 0,
		stdout: b"1\n",
	},
	Row {
		script: r"export LC_ALL=C; printf 'a\n' | grep -cP $'(?#\\Q)\xff|a'",
		status: 0,
		stdout: b"1\n",
	},
	Row {
		script: r"export LC_ALL=C; printf '\303\251\n' | grep -c '^.$'",
		status: 1,
		stdout: b"0\n",
	},
	Row {
		script: r"echo x | grep -P $'\xff' 2>&1; echo $?",
		status: 0,
		stdout: b"grep: UTF-8 error: illegal byte (0xfe or 0xff)\n2\n",
	},
];

const ENVIRONMENT: &[Row] = &[
	Row {
		script: r"mkdir $'d\xff'; TMPDIR=$'d\xff' mktemp | grep -c '^d'",
		status: 0,
		stdout: b"1\n",
	},
	Row {
		script: r"mkdir $'d\xff'; seq 30000 > y; TMPDIR=$'d\xff' sort -S 64K -n y | tail -n1",
		status: 0,
		stdout: b"30000\n",
	},
	Row {
		script: r"echo a > y; echo b > z; SIMPLE_BACKUP_SUFFIX=$'\xff' cp -b y z; cat z$'\xff'",
		status: 0,
		stdout: b"b\n",
	},
	Row {
		script: r#"echo hi | tee $'x\xff' >/dev/null; env X=$'x\xff' sh -c 'cat "$X"'"#,
		status: 0,
		stdout: b"hi\n",
	},
	Row { script: r#"X=$'x\xff' awk 'BEGIN{print ENVIRON["X"]}'"#, status: 0, stdout: b"x\xff\n" },
	Row { script: r"X=$'x\xff' printenv X", status: 0, stdout: b"x\xff\n" },
	Row {
		script: r"mkdir $'d\xff'; printf '#!/bin/sh\necho ok\n' | tee $'d\xff'/y >/dev/null; chmod +x $'d\xff'/y; PATH=$PATH:$PWD/$'d\xff' env y",
		status: 0,
		stdout: b"ok\n",
	},
	Row {
		script: r#"export F=$'x\xff'; touch "$F"; perl -e 'print -e $ENV{F} ? "yes\n" : "no\n"'"#,
		status: 0,
		stdout: b"yes\n",
	},
	Row {
		script: r#"mkdir $'d\xff'; echo 'print "ok\n";' | tee $'d\xff'/s.pl >/dev/null; chmod +x $'d\xff'/s.pl; PATH=$PATH:$PWD/$'d\xff' perl -S s.pl"#,
		status: 0,
		stdout: b"ok\n",
	},
	Row {
		script: r#"echo hi | tee $'x\xff' >/dev/null; X=$'x\xff' perl -e 'open F, $ENV{X} or die "cannot open\n"; print <F>'"#,
		status: 0,
		stdout: b"hi\n",
	},
	Row {
		script: r#"echo hi | tee $'x\xff' >/dev/null; X=$'x\xff' perl -e 'system(q{cat "$X"})'"#,
		status: 0,
		stdout: b"hi\n",
	},
	Row {
		script: r"mkdir $'h\xff' s; echo 'x*' > $'h\xff'/.cvsignore; touch s/x1 s/y1; HOME=$PWD/$'h\xff' rsync -rC s/ t/; ls t",
		status: 0,
		stdout: b"y1\n",
	},
	Row {
		script: r"X=$'x\xff' env -S 'printf %s ${X}' | od -An -tx1",
		status: 0,
		stdout: b" 78 ff\n",
	},
	Row {
		script: r#"printf '#!/bin/sh\necho "$1" > t; mv t got\n' > $'b\xff'; chmod +x $'b\xff'; BROWSER=$PWD/$'b\xff' DISPLAY= WAYLAND_DISPLAY= xdg-open http://x; echo $?; for i in $(seq 1 200); do [ -e got ] && break; sleep 0.1; done; cat got"#,
		status: 0,
		stdout: b"0\nhttp://x\n",
	},
	Row {
		script: r"echo x > w; echo w | ENTR_STATUS_SCRIPT=$PWD/$'s\xff.awk' timeout 20 entr -n -z -x true 2>/dev/null | grep -a created | od -An -c | grep -c 377",
		status: 0,
		stdout: b"1\n",
	},
];

const OPTIONS: &[Row] = &[
	Row {
		script: r"mkdir $'d\xff'; seq 30000 > y; sort -T $'d\xff' -S 64K -n y | tail -n1",
		status: 0,
		stdout: b"30000\n",
	},
	Row {
		script: r"echo a > y; echo b > z; cp -b --suffix=$'\xff' y z; cat z$'\xff'",
		status: 0,
		stdout: b"b\n",
	},
	Row {
		script: r"echo a > y; echo b > z; mv -b -S $'\xff' y z; cat z$'\xff'",
		status: 0,
		stdout: b"b\n",
	},
	Row {
		script: r"echo a > y; echo b > z; ln -b -S $'\xff' y z; cat z$'\xff'",
		status: 0,
		stdout: b"b\n",
	},
	Row {
		script: r"mkdir $'d\xff'; touch $'d\xff'/$'x\xff'; du -a --exclude=$'x\xff' $'d\xff' | wc -l",
		status: 0,
		stdout: b"1\n",
	},
	Row {
		script: r"echo a | tee $'x\xff' >/dev/null; : > y; comm --output-delimiter=$'\xff' $'x\xff' y",
		status: 0,
		stdout: b"a\n",
	},
	Row { script: r"echo hi > $'+\xff'; tail $'+\xff'", status: 0, stdout: b"hi\n" },
];

const OUTPUT: &[Row] = &[
	Row { script: r"touch $'x\xff'; ls -l $'x\xff' | grep -c x$'\xff'", status: 0, stdout: b"1\n" },
	Row { script: r"touch $'x\xff'; ls -C | od -An -tx1", status: 0, stdout: b" 78 ff 0a\n" },
	Row {
		script: r"touch $'x\xff.tar'; LS_COLORS='*.tar=01;31' ls --color=always | grep -c $'31mx\xff.tar'",
		status: 0,
		stdout: b"1\n",
	},
	Row {
		script: r": > $'x.\xff'; : > $'x.\xef\xbf\xbd'; LS_COLORS=$'*.\xef\xbf\xbd=01;31' ls -1 --color=always | LC_ALL=C grep -ac '01;31m'",
		status: 0,
		stdout: b"1\n",
	},
	Row {
		script: r#": > $'x.\xff'; : > $'x.\xef\xbf\xbd'
colored=$(LS_COLORS=$'*.\xff=01;31' ls -1 --color=always)
printf '%s\n' "$colored" | LC_ALL=C grep -ac '01;31m'
printf '%s\n' "$colored" | LC_ALL=C grep -acF $'31mx.\xff'"#,
		status: 0,
		stdout: b"1\n1\n",
	},
	Row { script: r"touch $'x\xff'; stat -c %n $'x\xff'", status: 0, stdout: b"x\xff\n" },
	Row {
		script: r"touch $'x\xff'; stat $'x\xff' | head -n1",
		status: 0,
		stdout: b"  File: x\xff\n",
	},
	Row {
		script: r"ln -s $'x\xff' l; stat l | head -n1",
		status: 0,
		stdout: b"  File: l -> x\xff\n",
	},
	Row {
		script: r"echo a | tee $'x\xff' >/dev/null; tail -v $'x\xff'",
		status: 0,
		stdout: b"==> x\xff <==\na\n",
	},
	Row {
		script: r"mkdir $'d\xff' e; touch $'d\xff'/$'x\xff'; diff $'d\xff' e",
		status: 1,
		stdout: b"Only in d\xff: x\xff\n",
	},
	Row {
		script: r"mkdir $'d\xff' e; echo a | tee $'d\xff'/y >/dev/null; echo b > e/y; diff -r $'d\xff' e",
		status: 1,
		stdout: b"diff -r \"d\\377/y\" e/y\n1c1\n< a\n---\n> b\n",
	},
	Row {
		script: r"echo a | tee $'x\xff' >/dev/null; echo b > y; diff -u $'x\xff' y | head -n1 | cut -f1",
		status: 0,
		stdout: b"--- \"x\\377\"\n",
	},
	Row {
		script: r"echo a > y; echo b > z; diff -u --label $'x\xff' --label z y z | head -n1",
		status: 0,
		stdout: b"--- x\xff\n",
	},
	Row {
		script: r"echo a | tee $'x\xff' >/dev/null; echo b > y; diff -q $'x\xff' y",
		status: 1,
		stdout: b"Files x\xff and y differ\n",
	},
	Row {
		script: r"echo a > 'a b'; echo b > c; diff -u 'a b' c | head -n1 | cut -f1",
		status: 0,
		stdout: b"--- \"a b\"\n",
	},
	Row {
		script: r"mkdir 'd 1' e; echo a > 'd 1/y'; echo b > e/y; diff -r 'd 1' e | head -n1",
		status: 0,
		stdout: b"diff -r \"d 1/y\" e/y\n",
	},
	Row { script: r"touch $'x\xff'; du -a . | grep -c x$'\xff'", status: 0, stdout: b"1\n" },
	Row {
		script: r"touch $'x\xff'; realpath -s $'x\xff' | grep -c x$'\xff'",
		status: 0,
		stdout: b"1\n",
	},
	Row {
		script: r"touch $'x\xff'; readlink -f $'x\xff' | grep -c x$'\xff'",
		status: 0,
		stdout: b"1\n",
	},
];

const TEXT: &[Row] = &[
	Row {
		script: r"date -u -d @0 +$'\U10FF80%Y\U10FFFF' | od -An -tx1",
		status: 0,
		stdout: b" f4 8f be 80 31 39 37 30 f4 8f bf bf 0a\n",
	},
	Row {
		script: r"touch -d @0 x; TZ=UTC ls -l --time-style=+$'\U10FF80%Y\U10FFFF' x | od -An -tx1 | tr -d ' \n' | grep -o 'f48fbe80[0-9a-f]*f48fbfbf' | head -c 8",
		status: 0,
		stdout: b"f48fbe80",
	},
	Row {
		script: r"touch -d @0 x; TZ=UTC du --time --time-style=+$'\U10FF80%Y\U10FFFF' x | od -An -tx1 | tr -d ' \n' | grep -o 'f48fbe80[0-9a-f]*f48fbfbf' | head -c 8",
		status: 0,
		stdout: b"f48fbe80",
	},
	Row {
		script: r"touch x; find x -printf $'\U10FF80\xff%p\n' | od -An -tx1",
		status: 0,
		stdout: b" f4 8f be 80 ff 78 0a\n",
	},
	Row {
		script: r"touch x; stat -c $'\U10FF80\xff%n' x | od -An -tx1",
		status: 0,
		stdout: b" f4 8f be 80 ff 78 0a\n",
	},
	Row { script: r"date +$'\xff' | grep -c $'\xff'", status: 0, stdout: b"1\n" },
	Row { script: r"seq -f $'\xff%g' 1 | grep -c $'\xff'", status: 0, stdout: b"1\n" },
	Row { script: r"stat -c $'\xff%n' . | grep -c $'\xff'", status: 0, stdout: b"1\n" },
	Row {
		script: r"printf 'a\n' > p; printf 'b\n' > q; comm --output-delimiter=$'\xff' p q | grep -c $'\xff'",
		status: 0,
		stdout: b"1\n",
	},
	Row {
		script: r"find . -maxdepth 0 -printf $'\xff\n' | grep -c $'\xff'",
		status: 0,
		stdout: b"1\n",
	},
	Row { script: r"date +$'x\xff' | sed $'s/\xff/Y/'", status: 0, stdout: b"xY\n" },
	Row { script: r"X=$'x\xff' env | grep -c $'\xff'", status: 0, stdout: b"1\n" },
	Row {
		script: r"echo a > $'k\x7f'; echo b > y; diff -u $'k\x7f' y | head -n1 | cut -f1",
		status: 0,
		stdout: b"--- k\x7f\n",
	},
	Row {
		script: r"mkdir $'e\x7f' f; echo a > $'e\x7f'/y; echo b > f/y; diff -r $'e\x7f' f | head -n1",
		status: 0,
		stdout: b"diff -r e\x7f/y f/y\n",
	},
	Row {
		script: r"touch x; ls -l --time-style=+$'\xff%Y' x | grep -c $'\xff'",
		status: 0,
		stdout: b"1\n",
	},
	Row {
		script: r"touch x; du --time --time-style=+$'\xff%Y' x | grep -c $'\xff'",
		status: 0,
		stdout: b"1\n",
	},
	Row {
		script: r"printf 'a\nb\nc\n' | grep -A0 --group-separator=$'\xff' -e a -e c | grep -c $'\xff'",
		status: 0,
		stdout: b"1\n",
	},
	Row {
		script: r"printf 'a b\n' | column -t -o $'\xff' | grep -c $'\xff'",
		status: 0,
		stdout: b"1\n",
	},
];

/// What `column -s` does with its separator. util-linux reads it as characters
/// of the locale and refuses one the locale cannot decode (in C any byte above
/// 0x7f, in a UTF-8 locale a byte sequence that is not UTF-8) with status 1
/// and nothing on stdout, whether or not the input holds it.
const COLUMN: &[Row] = &[
	Row { script: r"printf 'a\377b\n' | column -t -s $'\xff'; echo $?", status: 0, stdout: b"1\n" },
	Row { script: r"printf 'a,b\n' | column -t -s $'\xff'; echo $?", status: 0, stdout: b"1\n" },
	Row { script: r": | column -t -s $'\xff'; echo $?", status: 0, stdout: b"1\n" },
	Row { script: r"printf 'a\377b\n' | column -s $'\xff'; echo $?", status: 0, stdout: b"1\n" },
	Row {
		script: r"printf 'a\377b\n' | column -t --separator=$'\xff'; echo $?",
		status: 0,
		stdout: b"1\n",
	},
	Row {
		script: r"printf 'a\303\251b\n' | column -t -s $'\303'; echo $?",
		status: 0,
		stdout: b"1\n",
	},
	Row {
		script: r"printf 'a\303\251b\n' | column -t -s $'\251'; echo $?",
		status: 0,
		stdout: b"1\n",
	},
	Row {
		script: r"printf 'a,b\377c\n' | column -t -s $',\xff'; echo $?",
		status: 0,
		stdout: b"1\n",
	},
	Row {
		script: r"printf 'a\303\251b\n' | column -t -s $'\303\251'",
		status: 0,
		stdout: b"a  b\n",
	},
	Row { script: r"printf 'a,b\n' | column -t -s ,", status: 0, stdout: b"a  b\n" },
	Row { script: r"printf 'a\377b c\n' | column -t", status: 0, stdout: b"a\\xffb  c\n" },
	Row {
		script: r"export LC_ALL=C; printf 'a\377b\n' | column -t -s $'\xff'; echo $?",
		status: 0,
		stdout: b"1\n",
	},
	Row {
		script: r"export LC_ALL=C; printf 'a\303\251b\n' | column -t -s $'\303\251'; echo $?",
		status: 0,
		stdout: b"1\n",
	},
	Row {
		script: r"export LC_ALL=C; printf 'a,b\n' | column -t -s ,",
		status: 0,
		stdout: b"a  b\n",
	},
];

const GLOBS: &[Row] = &[
	Row {
		script: r"touch $'x\U10FF80' $'x\x80'; ls --ignore=$'x\x80' | od -An -tx1",
		status: 0,
		stdout: b" 78 f4 8f be 80 0a\n",
	},
	Row {
		script: r"touch $'x\U10FF80' $'x\x80'; du -a --exclude=$'x\x80' . | wc -l",
		status: 0,
		stdout: b"2\n",
	},
	Row {
		script: r"mkdir a b; touch a/$'x\U10FF80' a/$'x\x80'; diff -r -x $'x\x80' a b | wc -l",
		status: 0,
		stdout: b"1\n",
	},
	Row {
		script: r"touch $'x\xff' $'x\xfe'; ls --ignore=$'x\xff' | wc -l",
		status: 0,
		stdout: b"1\n",
	},
	Row {
		script: r"touch $'x\xff' $'x\xfe'; ls --hide=$'x\xff' | wc -l",
		status: 0,
		stdout: b"1\n",
	},
	Row {
		script: r"touch $'x\xff' $'x\xfe'; du -a --exclude=$'x\xff' . | wc -l",
		status: 0,
		stdout: b"2\n",
	},
	Row {
		script: r"mkdir a b; touch a/$'x\xff' a/$'x\xfe'; diff -r -x $'x\xff' a b | wc -l",
		status: 0,
		stdout: b"1\n",
	},
];

const NO_GNU: &[Row] = &[
	Row { script: r"echo a | ts $'\U10FF80\U10FFFF' | od -An -tx1 | head -1", status: 0, stdout: b" f4 8f be 80 f4 8f bf bf 20 61 0a\n" },
	Row { script: r"poke f & timeout 20 fswatch -1 -t -f $'\U10FF80\xff%%\U10FFFF' . | head -1 | cut -d ' ' -f1 | od -An -tx1; kill $!", status: 0, stdout: b" f4 8f be 80 ff 25 f4 8f bf bf 0a\n" },
	Row { script: r": > $'x\U10FF80'; : > $'x\x80'; poke $'x\U10FF80' $'x\x80' & timeout 20 fswatch -1 -e $'x\U10FF80' . > o; kill $!; grep -q $'x\x80' o && echo seen; grep -c $'x\U10FF80' o", status: 1, stdout: b"seen\n0\n" },
	Row { script: r"echo a | ts $'\xff%Y' | grep -c $'\xff'", status: 0, stdout: b"1\n" },
	Row { script: r"poke f & timeout 20 fswatch -1 --batch-marker=$'\xff' . | grep -c $'\xff'; kill $!", status: 0, stdout: b"1\n" },
	Row { script: r"poke f & timeout 20 fswatch -1 --format=$'%p\xff' . | head -1 | od -An -c | grep -c 377; kill $!", status: 0, stdout: b"1\n" },
	Row { script: r"poke f & timeout 20 fswatch -1 -t -f $'\xff%Y' . | head -1 | od -An -c | grep -c 377; kill $!", status: 0, stdout: b"1\n" },
	Row { script: r": > $'x\xff'; : > $'x\xfe'; poke $'x\xff' $'x\xfe' & timeout 20 fswatch -1 -e $'x\xff' . > o; kill $!; grep -q $'\xfe' o && echo seen; grep -c $'\xff' o", status: 1, stdout: b"seen\n0\n" },
	Row { script: r": > $'x\xff'; : > $'x\xfe'; poke $'x\xff' $'x\xfe' & timeout 20 fswatch -1 -E -e $'x\xff$' . > o; kill $!; grep -q $'\xfe' o && echo seen; grep -c $'\xff' o", status: 1, stdout: b"seen\n0\n" },
	Row { script: r": > $'x\xff'; : > $'x\xfe'; poke $'x\xff' $'x\xfe' & timeout 20 fswatch -1 -E -e $'x[\xff]' . > o; kill $!; grep -q $'\xfe' o && echo seen; grep -c $'\xff' o", status: 1, stdout: b"seen\n0\n" },
	Row { script: r": > $'x\xff'; : > $'x\xfe'; printf -- '- x\377\n' > rules; poke $'x\xff' $'x\xfe' & timeout 20 fswatch -1 --filter-from=rules . > o; kill $!; grep -q $'\xfe' o && echo seen; grep -c $'\xff' o", status: 1, stdout: b"seen\n0\n" },
	Row { script: r"/bin/sleep 30 & a=$!; /bin/sleep 30 & b=$!; n=$(pgrep -d $'\xff' -P $$ | grep -c $'\xff'); kill $a $b; echo $n", status: 0, stdout: b"1\n" },
	Row { script: r"echo hi | tee $'x\xff' >/dev/null; rg -l -g $'x\xff' hi", status: 2, stdout: b"" },
	Row { script: r"touch $'x\xff'; fd", status: 0, stdout: b"x\xff\n" },
	Row { script: r"mkdir $'d\xff'; touch $'d\xff'/y; fd . $'d\xff'", status: 0, stdout: b"d\xff/y\n" },
	Row { script: r"touch $'x\xff'; fd -0 | xargs -0 ls", status: 0, stdout: b"./x\xff\n" },
	Row { script: r"mkdir $'d\xff'; touch $'d\xff'/y; fd --search-path $'d\xff'", status: 0, stdout: b"d\xff/y\n" },
	Row { script: r#"echo 'print "ok\n"' | tee $'x\xff' >/dev/null; perl -e 'do "./x\xff"'"#, status: 0, stdout: b"ok\n" },
	Row { script: r"printf 'a\377\n' | tee $'x\xff' >/dev/null; isutf8 -l $'x\xff'", status: 1, stdout: b"x\xff\n" },
	Row { script: r"mkdir $'d\xff'; printf '#!/bin/sh\n' > $'d\xff'/y; chmod +x $'d\xff'/y; PATH=$PATH:$PWD/$'d\xff' which y | od -An -c | grep -c 377", status: 0, stdout: b"1\n" },
	Row { script: r"mkdir e; printf '#!/bin/sh\n' | tee e/$'x\xff' >/dev/null; chmod +x e/$'x\xff'; PATH=$PATH:$PWD/e which $'x\xff' | od -An -c | grep -c 377", status: 0, stdout: b"1\n" },
	Row { script: r"echo hi | tee $'x\xff' yy >/dev/null; file $'x\xff' yy", status: 0, stdout: b"x\\377: ASCII text\nyy:    ASCII text\n" },
	Row { script: r"echo hi | tee $'x\xff' >/dev/null; printf 'x\377\n' > list; file -f list", status: 0, stdout: b"x\\377: ASCII text\n" },
	Row { script: r"file -m $'m\xff' -v 2>/dev/null | od -An -c | grep -c 377", status: 0, stdout: b"1\n" },
	Row { script: r"echo hi > $'a\tb'; file $'a\tb'", status: 0, stdout: b"a\\011b: ASCII text\n" },
	Row { script: r"echo hi | tee $'x\xff' >/dev/null; timeout 20 watchexec -n --postpone -w . -- cat $'x\xff'; echo $?", status: 0, stdout: b"2\n" },
	Row { script: r"touch $'x\xff'; fd $'\xff'; echo $?", status: 0, stdout: b"2\n" },
	Row { script: r"echo hi > f; rg $'\xff' f; echo $?", status: 0, stdout: b"2\n" },
	Row { script: r"echo hi > f; rg -e $'\xff' f; echo $?", status: 0, stdout: b"2\n" },
	Row { script: r"echo 'a b' > s; sd $'\xff' y s; echo $?", status: 0, stdout: b"2\n" },
	Row { script: r#"mkdir $'l\xff'; echo 'package Foo; print "ok\n"; 1;' | tee $'l\xff'/Foo.pm >/dev/null; PERL5LIB=$PWD/$'l\xff' perl -e 'require Foo'"#, status: 0, stdout: b"ok\n" },
	Row { script: r#"mkdir $'L\xff'; printf 'package M; print "M ok\\n"; 1;\n' | tee $'L\xff'/M.pm >/dev/null; PERLLIB=$PWD/$'L\xff' perl -e 'require M'"#, status: 0, stdout: b"M ok\n" },
	Row { script: r#"mkdir $'l\xff'; echo 'package Foo; print "ok\n"; 1;' | tee $'l\xff'/Foo.pm >/dev/null; PERL5OPT=-I$PWD/$'l\xff' perl -e 'require Foo'"#, status: 0, stdout: b"ok\n" },
	Row { script: r#"printf 'print "a\\n"; 1;\n' > $'x\xff'; printf 'print "b\\n"; 1;\n' > $'x\xfe'; perl -e 'require "./x\xff"; require "./x\xfe"; print exists $INC{"./x\xff"} ? "yes\n" : "no\n"'"#, status: 0, stdout: b"a\nb\nyes\n" },
	Row { script: r"mkdir w; printf '*.x\n' > $'f\xff'; WATCHEXEC_FILTER_FILES=$PWD/$'f\xff' timeout 20 watchexec -n -w w -- echo ran; echo $?", status: 0, stdout: b"ran\n124\n" },
	Row { script: r"printf '+ .*\n' | tee $'f\xff' >/dev/null; timeout 2 fswatch -1 --filter-from $'f\xff' .; echo $?", status: 0, stdout: b"124\n" },
	Row { script: r"echo 1 | tee $'p\xff' >/dev/null; pgrep -F $'p\xff'", status: 0, stdout: b"1\n" },
	Row { script: r#"echo hi | tee $'x\xff' >/dev/null; rg --json hi | grep -o '"path":{[^}]*}' | sort -u"#, status: 0, stdout: b"\"path\":{\"bytes\":\"eP8=\"}\n" },
	Row { script: r"printf 'id: r\nlanguage: JavaScript\nrule:\n  pattern: foo()\n' | tee $'r\xff.yml' >/dev/null; echo 'foo()' > a.js; sg scan -r $'r\xff.yml' a.js", status: 0, stdout: b"help[r]: \n  \xe2\x94\x8c\xe2\x94\x80 a.js:1:1\n  \xe2\x94\x82\n1 \xe2\x94\x82 foo()\n  \xe2\x94\x82 ^^^^^\n\n" },
];

const DIRENV: &[Row] = &[
	Row {
		script: r"direnv allow $'e\xff'; direnv exec $'e\xff' printenv A 2>/dev/null",
		status: 0,
		stdout: b"1\n",
	},
	Row {
		script: r#"direnv allow $'e\xff'; [ "$(cat h/data/direnv/allow/*)" = "$PWD/e"$'\xff'/.envrc ] && echo same"#,
		status: 0,
		stdout: b"same\n",
	},
	Row {
		script: r#"direnv allow $'e\xff'; h=$( { printf '%s\n' "$PWD/e"$'\xff'/.envrc; cat $'e\xff'/.envrc; } | sha256sum | cut -c1-64); ls h/data/direnv/allow/ | grep -c "^$h$""#,
		status: 0,
		stdout: b"1\n",
	},
	Row {
		script: r#"direnv allow $'e\xff'; [ "$(direnv exec $'e\xff' printenv DIRENV_FILE 2>/dev/null)" = "$PWD/e"$'\xff'/.envrc ] && echo same"#,
		status: 0,
		stdout: b"same\n",
	},
	Row {
		script: r#"direnv allow $'e\xff'; [ "$(direnv exec $'e\xff' printenv DIRENV_DIR 2>/dev/null)" = "-$PWD/e"$'\xff' ] && echo same"#,
		status: 0,
		stdout: b"same\n",
	},
	Row {
		script: r#"direnv allow $'e\xff'; direnv exec $'e\xff' true 2>&1 | grep -c "loading $PWD/e"$'\xff'/.envrc"#,
		status: 0,
		stdout: b"1\n",
	},
	Row {
		script: r#"direnv allow $'e\xff'; cd $'e\xff' && eval "$(direnv export bash 2>/dev/null)"; [ "$DIRENV_FILE" = "$PWD"/.envrc ] && [ "$DIRENV_DIR" = "-$PWD" ] && echo same $A"#,
		status: 0,
		stdout: b"same 1\n",
	},
	Row {
		script: r#"direnv allow $'e\xff'; cd $'e\xff' && direnv status | grep -c "^Found RC path $PWD/.envrc$""#,
		status: 0,
		stdout: b"1\n",
	},
	Row {
		script: r#"direnv exec $'e\xff' true 2>&1 | grep -c "$PWD/e"$'\xff'"/.envrc is blocked""#,
		status: 0,
		stdout: b"1\n",
	},
	Row {
		script: r"echo hi > $'x\xff'; direnv allow $'e\xff'; direnv exec $'e\xff' cat $'x\xff' 2>/dev/null",
		status: 0,
		stdout: b"hi\n",
	},
	Row {
		script: r#"mkdir $'f\xfe'; echo 'export B=2' > $'f\xfe'/.envrc; printf 'source_env %s\n' "$PWD/f"$'\xfe' > $'e\xff'/.envrc; direnv allow $'e\xff'; direnv allow $'f\xfe'; direnv exec $'e\xff' printenv B 2>/dev/null"#,
		status: 0,
		stdout: b"2\n",
	},
];

const EXPANSION: &[Row] = &[
	Row { script: r"f=$'X\xff'; : > $'x\xff'; cat ${f,,} && echo ok", status: 0, stdout: b"ok\n" },
	Row {
		script: r#"f=$'x\xff'; printf %s "${f^^}" | od -An -c"#,
		status: 0,
		stdout: b"   X 377\n",
	},
];

const GIT: &[Row] = &[
	Row {
		script: r"git init -q . && touch $'x\xff' && PI_SMART_GIT=1 git add $'x\xff' && git ls-files -z | tr '\0' N",
		status: 0,
		stdout: b"x\xffN",
	},
	Row {
		script: r"git init -q . && git -c user.name=a -c user.email=b commit -q --allow-empty -m i && PI_SMART_GIT=1 git worktree add -q $'w\xff' 2>/dev/null; ls -d w* | od -An -c | grep -c 377",
		status: 0,
		stdout: b"1\n",
	},
];

/// `lsof` selects what a file names by the file's own device and inode: a
/// file nothing holds selects no process, and one a descriptor holds selects
/// the process that holds it. Neither is a whole file system.
const LSOF: &[Row] =
	&[Row { script: r"touch $'x\xff'; lsof $'x\xff'; echo $?", status: 0, stdout: b"1\n" }, Row {
		script: r"touch $'x\xff'; exec 3<$'x\xff'; lsof -t $'x\xff' >/dev/null; echo $?",
		status: 0,
		stdout: b"0\n",
	}];
