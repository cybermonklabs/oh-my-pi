//! zsh's module system (`module.c`): `zmodload` in all its forms,
//! autoloading on first use, feature enables and `$modules`. Expected
//! output comes from `/bin/zsh -f -c` 5.9.

use super::{zsh, zsh_mem};

#[test]
fn zmodload_lists_loaded_modules() {
	assert_eq!(
		zsh("zmodload; zmodload -L"),
		("zsh/main\nzmodload zsh/main\n".into(), String::new(), 0)
	);
	let (out, err, st) = zsh(
		"zmodload zsh/datetime zsh/regex; zmodload; zmodload -e zsh/datetime; echo $?; zmodload -e \
		 zsh/datetime zsh/pcre; echo $?",
	);
	assert_eq!(out, "zsh/datetime\nzsh/main\nzsh/regex\n0\n1\n");
	assert_eq!((err.as_str(), st), ("", 0));
}

#[test]
fn zmodload_unload_errors() {
	assert_eq!(
		zsh("zmodload -u zsh/datetime"),
		(String::new(), "zsh:zmodload:1: no such module zsh/datetime\n".into(), 1)
	);
	assert_eq!(zsh("zmodload -iu zsh/datetime; echo $?"), ("0\n".into(), String::new(), 0));
	assert_eq!(
		zsh("zmodload -u"),
		(String::new(), "zsh:zmodload:1: what do you want to unload?\n".into(), 1)
	);
	assert_eq!(
		zsh("zmodload zsh/zutil; zmodload; zmodload -u zsh/zle"),
		(
			"zsh/complete\nzsh/main\nzsh/zle\nzsh/zutil\n".into(),
			"zsh:zmodload:1: module zsh/zle is in use by another module and cannot be unloaded\n"
				.into(),
			1
		)
	);
	assert_eq!(
		zsh("zmodload -u zsh/zutil; echo $?; zmodload"),
		("0\nzsh/main\n".into(), String::new(), 0)
	);
}

#[test]
fn zmodload_option_errors() {
	let cases = [
		("zmodload -b", "zsh:zmodload:1: -b, -c, -f, and -p must be combined with -a or -u\n"),
		("zmodload -e -L", "zsh:zmodload:1: -e cannot be combined with other options\n"),
		("zmodload -l", "zsh:zmodload:1: -l is only allowed with -F\n"),
		("zmodload -A zsh/a=zsh/a", "zsh:zmodload:1: module alias would refer to itself: zsh/a\n"),
		("zmodload -R zsh/nope", "zsh:zmodload:1: no such module alias: zsh/nope\n"),
		("zmodload zsh/x-y", "zsh:1: invalid module name `zsh/x-y'\n"),
		(
			"zmodload -F zsh/datetime b:nope",
			"zsh:1: module `zsh/datetime' has no such feature: `b:nope'\n",
		),
		("zmodload -F zsh/datetime -u", "zsh:1: module `zsh/datetime' has no such feature: `u'\n"),
		("zmodload -lF zsh/datetime", "zsh:zmodload:1: module `zsh/datetime' is not yet loaded\n"),
	];
	for (src, err) in cases {
		assert_eq!(zsh(src), (String::new(), err.into(), 1), "{src}");
	}
}

#[test]
fn zmodload_features() {
	let (out, ..) = zsh(
		"zmodload -F zsh/datetime b:strftime; zmodload -lF zsh/datetime; zmodload -LF zsh/datetime; \
		 zmodload -LlF zsh/datetime",
	);
	assert_eq!(
		out,
		"+b:strftime\n-p:EPOCHSECONDS\n-p:EPOCHREALTIME\n-p:epochtime\nzmodload -F zsh/datetime \
		 b:strftime zmodload -F zsh/datetime +b:strftime -p:EPOCHSECONDS -p:EPOCHREALTIME \
		 -p:epochtime\n"
	);
	let (out, ..) = zsh(
		"zmodload zsh/datetime; zmodload -F zsh/datetime -p:epochtime; zmodload -LF; zmodload -lF \
		 zsh/datetime +b:strftime; zmodload -lF zsh/datetime b:strftime",
	);
	assert_eq!(
		out,
		"zmodload -F zsh/datetime b:strftime p:EPOCHSECONDS p:EPOCHREALTIME\n+b:strftime\n"
	);
	let (out, ..) = zsh(r#"zmodload -mF zsh/datetime "p:EPOCH*"; zmodload -lF zsh/datetime"#);
	assert_eq!(out, "-b:strftime\n+p:EPOCHSECONDS\n+p:EPOCHREALTIME\n-p:epochtime\n");
	let (out, err, _) = zsh(
		"zmodload -FlP arr zsh/datetime; print -l $arr; zmodload zsh/datetime; zmodload -FLP arr \
		 zsh/datetime; print -l $arr",
	);
	assert_eq!(out, "\nb:strftime\np:EPOCHSECONDS\np:EPOCHREALTIME\np:epochtime\n");
	assert_eq!(err, "zsh:zmodload:1: module `zsh/datetime' is not yet loaded\n");
}

#[test]
fn builtins_autoload_their_module() {
	let (out, ..) = zsh("zmodload -e zsh/zutil; echo $?; zstyle; zmodload; zmodload -lF zsh/zutil");
	assert_eq!(
		out,
		concat!(
			"1\n",
			"zsh/complete\n",
			"zsh/main\n",
			"zsh/zle\n",
			"zsh/zutil\n",
			"-b:zformat\n",
			"-b:zparseopts\n",
			"-b:zregexparse\n",
			"+b:zstyle\n",
		)
	);
	assert_eq!(
		zsh("zmodload -ub zstyle; zstyle :a b c"),
		(String::new(), "zsh:1: command not found: zstyle\n".into(), 127)
	);
	let (out, ..) = zsh(
		"zmodload -Fa zsh/datetime b:strftime; zmodload -FaL zsh/datetime; zmodload -lF \
		 zsh/datetime 2>/dev/null; echo $?; type strftime",
	);
	assert_eq!(out, "zmodload -aF zsh/datetime b:strftime\n1\nstrftime is a shell builtin\n");
}

#[test]
fn autoload_listings() {
	let (out, ..) = zsh("zmodload -a");
	assert_eq!(
		out,
		"bindkey (zsh/zle)\ncompadd (zsh/complete)\ncomparguments (zsh/computil)\ncompcall \
		 (zsh/compctl)\ncompctl (zsh/compctl)\ncompdescribe (zsh/computil)\ncompfiles \
		 (zsh/computil)\ncompgroups (zsh/computil)\ncompquote (zsh/computil)\ncompset \
		 (zsh/complete)\ncomptags (zsh/computil)\ncomptry (zsh/computil)\ncompvalues \
		 (zsh/computil)\nechotc (zsh/termcap)\nechoti (zsh/terminfo)\nlimit (zsh/rlimits)\nlog \
		 (zsh/watch)\nprivate (zsh/param/private)\nsched (zsh/sched)\nulimit (zsh/rlimits)\nunlimit \
		 (zsh/rlimits)\nvared (zsh/zle)\nzformat (zsh/zutil)\nzle (zsh/zle)\nzparseopts \
		 (zsh/zutil)\nzregexparse (zsh/zutil)\nzstyle (zsh/zutil)\n"
	);
	let (out, ..) = zsh("zmodload -ac; zmodload -Lac");
	assert_eq!(
		out,
		"post after (zsh/complete)\npost between (zsh/complete)\npost suffix (zsh/complete)\npost \
		 prefix (zsh/complete)\nzmodload -ac zsh/complete after\nzmodload -ac zsh/complete \
		 between\nzmodload -ac zsh/complete suffix\nzmodload -ac zsh/complete prefix\n"
	);
	let (out, ..) = zsh("zmodload -Ld; zmodload -d zsh/foo zsh/bar; zmodload -d zsh/foo");
	assert_eq!(
		out,
		"zmodload -d zsh/compctl zsh/complete zsh/zle\nzmodload -d zsh/complete zsh/zle\nzmodload \
		 -d zsh/complist zsh/complete zsh/zle\nzmodload -d zsh/computil zsh/complete \
		 zsh/zle\nzmodload -d zsh/zleparameter zsh/zle\nzmodload -d zsh/zutil \
		 zsh/complete\nzsh/foo: zsh/bar\n"
	);
}

#[test]
fn module_aliases() {
	let (out, ..) = zsh(
		"zmodload -A zsh/myalias=zsh/datetime; zmodload -A; zmodload -LA; zmodload zsh/myalias; \
		 zmodload; echo ${modules[zsh/myalias]}; zmodload -R zsh/myalias; zmodload -A",
	);
	assert_eq!(
		out,
		"zsh/myalias -> zsh/datetime\nzmodload -A \
		 zsh/myalias=zsh/datetime\nzsh/datetime\nzsh/main\nalias:zsh/datetime\n"
	);
}

#[test]
fn builtins_parameter_in_builtintab_order() {
	let (out, ..) = zsh(
		r#"p="(strftime|comp*|zstyle|zle|bindkey|vared)"; print -r -- ${(k)builtins[(I)$~p]}; zmodload zsh/datetime; zstyle; print -r -- ${(k)builtins[(I)$~p]}; print $builtins[zstyle] $builtins[zformat]"#,
	);
	assert_eq!(
		out,
		"compfiles zle comptags compdescribe compctl compadd comparguments zstyle comptry bindkey \
		 compset compvalues compgroups compquote vared compcall\ncompfiles zle comptags \
		 compdescribe compctl compadd comparguments zstyle comptry bindkey compset strftime \
		 compvalues compgroups compquote vared compcall\ndefined undefined\n"
	);
}

#[test]
fn modules_parameter_in_zsh_order() {
	let (out, ..) = zsh("print -r -- ${(kv)modules}");
	assert_eq!(
		out,
		"zsh/parameter loaded zsh/main loaded zsh/rlimits autoloaded zsh/computil autoloaded \
		 zsh/zle autoloaded zsh/sched autoloaded zsh/zutil autoloaded zsh/compctl autoloaded \
		 zsh/complete autoloaded zsh/termcap autoloaded zsh/terminfo autoloaded zsh/watch \
		 autoloaded zsh/param/private autoloaded zsh/zleparameter autoloaded\n"
	);
	let (out, ..) = zsh("zmodload zsh/datetime; print -r -- ${(k)modules}");
	assert_eq!(
		out,
		"zsh/parameter zsh/main zsh/datetime zsh/rlimits zsh/computil zsh/zle zsh/sched zsh/zutil \
		 zsh/compctl zsh/complete zsh/termcap zsh/terminfo zsh/watch zsh/param/private \
		 zsh/zleparameter\n"
	);
	let (out, ..) =
		zsh("print ${modules[zsh/main]} ${modules[zsh/zutil]} ${+modules[zsh/datetime]}");
	assert_eq!(out, "loaded autoloaded 0\n");
}

#[test]
fn local_hides_hidden_module_special() {
	assert_eq!(
		zsh(
			"zmodload zsh/datetime; fn() { local EPOCHSECONDS=scruts; print $EPOCHSECONDS \
			 ${(t)EPOCHSECONDS}; g; }; g() { print in g $EPOCHSECONDS; }; fn; [[ $EPOCHSECONDS = <-> \
			 ]] && print number; print ${(t)EPOCHSECONDS}"
		),
		(
			"scruts scalar-local\nin g scruts\nnumber\ninteger-readonly-hide-hideval-special\n".into(),
			String::new(),
			0
		)
	);
	assert_eq!(
		zsh("f(){ local options=x; print $options ${(t)options} }; f; print ${(t)options}"),
		("x scalar-local\nassociation-hide-hideval-special\n".into(), String::new(), 0)
	);
}

#[test]
fn typeset_h_on_module_special() {
	assert_eq!(
		zsh(
			"zmodload zsh/datetime; typeset +h EPOCHSECONDS; print ${(t)EPOCHSECONDS}; typeset -h \
			 EPOCHSECONDS; print ${(t)EPOCHSECONDS}; typeset +h EPOCHSECONDS; zmodload -u \
			 zsh/datetime; zmodload zsh/datetime; print ${(t)EPOCHSECONDS}"
		),
		(
			concat!(
				"integer-readonly-hideval-special\n",
				"integer-readonly-hide-hideval-special\n",
				"integer-readonly-hide-hideval-special\n",
			)
			.into(),
			String::new(),
			0
		)
	);
	// An un-hidden read-only special made local stays read-only (zsh's
	// exit status after the abandoned command line differs: not compared).
	let (out, err, _) = zsh(
		"zmodload zsh/datetime; () { typeset +h EPOCHSECONDS; fn() { local EPOCHSECONDS=scruts; \
		 print not here; }; fn; print after }",
	);
	assert_eq!((out.as_str(), err.as_str()), ("", "fn: read-only variable: EPOCHSECONDS\n"));
	let (out, err, _) = zsh("f(){ local PPID=3; print no; }; f; echo $?");
	assert_eq!((out.as_str(), err.as_str()), ("", "f: read-only variable: PPID\n"));
}

#[test]
fn module_param_blocked_by_existing_param() {
	assert_eq!(
		zsh(
			"fn() { local EPOCHSECONDS=scrimf; zmodload zsh/datetime; echo st=$?; }; fn; zmodload \
			 -lF zsh/datetime; zmodload -F zsh/datetime p:EPOCHSECONDS; zmodload -Fe zsh/datetime \
			 +p:EPOCHSECONDS; echo $?"
		),
		(
			"st=2\n+b:strftime\n-p:EPOCHSECONDS\n+p:EPOCHREALTIME\n+p:epochtime\n0\n".into(),
			"fn: Can't add module parameter `EPOCHSECONDS': local parameter exists\nfn:zsh/datetime: \
			 error when adding parameter `EPOCHSECONDS'\n"
				.into(),
			0
		)
	);
	assert_eq!(
		zsh(
			"zmodload zsh/datetime; fn() { local EPOCHSECONDS=scrooble; zmodload -u zsh/datetime; \
			 print $EPOCHSECONDS; }; fn; print ${+EPOCHSECONDS}; EPOCHSECONDS=(a b); print -l \
			 $EPOCHSECONDS; zmodload zsh/datetime; echo st=$?; zmodload -lF zsh/datetime; unset \
			 EPOCHSECONDS; zmodload -F zsh/datetime p:EPOCHSECONDS; echo st=$?; print \
			 ${(t)EPOCHSECONDS}"
		),
		(
			concat!(
				"scrooble\n",
				"0\n",
				"a\n",
				"b\n",
				"st=2\n",
				"+b:strftime\n",
				"-p:EPOCHSECONDS\n",
				"+p:EPOCHREALTIME\n",
				"+p:epochtime\n",
				"st=0\n",
				"integer-readonly-hide-hideval-special\n",
			)
			.into(),
			"zsh:1: Can't add module parameter `EPOCHSECONDS': parameter already \
			 exists\nzsh:zsh/datetime:1: error when adding parameter `EPOCHSECONDS'\n"
				.into(),
			0
		)
	);
	assert_eq!(
		zsh(
			"print ${builtins[strftime]:-undefined}; zmodload -F zsh/datetime b:strftime; print \
			 ${builtins[strftime]:-undefined}; zmodload -F zsh/datetime -b:strftime; print \
			 ${builtins[strftime]:-undefined}"
		),
		("undefined\ndefined\nundefined\n".into(), String::new(), 0)
	);
}

#[test]
fn failed_autoload_of_unknown_features() {
	assert_eq!(
		zsh(
			"zmodload -aF zsh/parameter b:fail; whence -v fail; whence -w fail; fail; print not here"
		),
		(
			"fail is a shell builtin\nfail: builtin\n".into(),
			"zsh:1: module `zsh/parameter' has no such feature: `b:fail': autoload cancelled\nzsh:1: \
			 autoloading module zsh/parameter failed to define builtin: fail\n"
				.into(),
			1
		)
	);
	assert_eq!(
		zsh("zmodload -aF zsh/parameter p:fail; print $fail; print not here"),
		(
			String::new(),
			"zsh:1: module `zsh/parameter' has no such feature: `p:fail': autoload cancelled\nzsh:1: \
			 autoloading module zsh/parameter failed to define parameter: fail\n"
				.into(),
			1
		)
	);
}

#[test]
fn unset_module_parameters() {
	// zsh/parameter's specials stay `PM_UNSET` until assigned or re-added.
	assert_eq!(
		zsh(
			"zmodload zsh/parameter; unset options; echo $+options \"[${(t)options}]\"; \
			 options[xtrace]=off; echo $+options; zmodload -u zsh/parameter; zmodload zsh/parameter; \
			 echo $+options"
		),
		("0 []\n1\n1\n".into(), String::new(), 0)
	);
	// An unset of an autoloadable parameter removes the stub unloaded;
	// once loaded, a read-only one refuses.
	assert_eq!(
		zsh("unset builtins; echo st=$? $+builtins; zmodload zsh/parameter; unset builtins"),
		("st=0 0\n".into(), "zsh:1: read-only variable: builtins\n".into(), 1)
	);
	assert_eq!(
		zsh(
			"zmodload zsh/parameter; zmodload -u zsh/parameter; echo ${+options}; zmodload -e \
			 zsh/parameter; echo $?"
		),
		("1\n0\n".into(), String::new(), 0)
	);
}

#[test]
fn zmodload_m_takes_a_pattern_that_does_not_compile_as_a_plain_name() {
	// zsh 5.9 compiles each `-m` pattern with no message: one that does
	// not compile is compared as a plain name. The first two cases are
	// controls with patterns that compile.
	let not_loaded = "zsh:zmodload:1: module `zsh/datetime' is not yet loaded\n";
	let cases: [(&str, &str, String, i32); 10] = [
		(
			"zmodload -F -m zsh/datetime 'b-*'; print st=$?",
			"st=1\n",
			"zsh:1: module `zsh/datetime' has no feature matching: `b-*'\n".into(),
			0,
		),
		("zmodload -F -m -l zsh/datetime 'b:*'; print st=$?", "st=1\n", not_loaded.into(), 0),
		("zmodload -F -m -l zsh/datetime '('; print st=$?", "st=1\n", not_loaded.into(), 0),
		("zmodload -F -m -L zsh/datetime '('; print st=$?", "st=1\n", not_loaded.into(), 0),
		("zmodload -F -m -e zsh/datetime '('; print st=$?", "st=1\n", String::new(), 0),
		(
			"zmodload -F -m -lP arr zsh/datetime '('; print st=$? ${#arr}",
			"st=1 0\n",
			not_loaded.into(),
			0,
		),
		(
			"zmodload -F -m zsh/datetime '('; print st=$?; zmodload -F -L zsh/datetime",
			"st=1\n",
			format!("zsh:1: module `zsh/datetime' has no such feature: `('\n{not_loaded}"),
			1,
		),
		(
			"zmodload -F -m zsh/datetime '+b:strf('; print st=$?; zmodload -F -m zsh/datetime \
			 '-p:E['; print st=$?",
			"st=1\nst=1\n",
			"zsh:1: module `zsh/datetime' has no such feature: `b:strf('\nzsh:1: module \
			 `zsh/datetime' has no such feature: `p:E['\n"
				.into(),
			0,
		),
		(
			"zmodload -F -m zsh/datetime '-p:*' '('; print st=$?; zmodload -F -L zsh/datetime",
			"st=1\n",
			format!("zsh:1: module `zsh/datetime' has no such feature: `('\n{not_loaded}"),
			1,
		),
		(
			"zmodload -F -m -a zsh/datetime '('; print st=$?; zmodload -F -m -la zsh/datetime '('; \
			 print st=$?",
			"st=1\nst=1\n",
			"zsh:zmodload:1: -m cannot be used with -a\n".into(),
			0,
		),
	];
	for (src, out, err, st) in cases {
		assert_eq!(zsh(src), (out.into(), err, st), "{src}");
	}
}

#[test]
fn zmodload_fmae_compares_the_text_a_pattern_leaves() {
	// zsh 5.9 tokenizes each `-m` argument after its sign in place, and
	// `patcompile` drops its quote tokens in place, also when it fails.
	// `-a -e` then compares that text with each autoloaded name as a
	// plain string (`linknodebystring`), never as a pattern. The last two
	// cases are controls.
	let cases: [(&str, &str); 9] = [
		(
			"zmodload -Fa zsh/datetime 'b:probe('; zmodload -Fmae zsh/datetime 'b:probe('; print \
			 st=$?",
			"st=1\n",
		),
		(
			"zmodload -Fa zsh/datetime 'b:probe('; zmodload -Fmae zsh/datetime '+b:probe('; print \
			 st=$?; zmodload -Fmae zsh/datetime '-b:probe('; print st=$?",
			"st=1\nst=0\n",
		),
		(
			r"zmodload -Fa zsh/datetime 'b:probe('; zmodload -Fmae zsh/datetime 'b:probe\('; print st=$?",
			"st=0\n",
		),
		(
			r"zmodload -Fa zsh/datetime 'b:probe\('; zmodload -Fmae zsh/datetime 'b:probe\('; print st=$?",
			"st=1\n",
		),
		(
			"zmodload -Fa zsh/datetime 'b:a=b'; zmodload -Fmae zsh/datetime 'b:a=b'; print st=$?; \
			 zmodload -Fae zsh/datetime 'b:a=b'; print st=$?",
			"st=1\nst=0\n",
		),
		(
			"zmodload -Fa zsh/datetime 'b:pro*'; zmodload -Fmae zsh/datetime 'b:pro*'; print st=$?; \
			 zmodload -Fae zsh/datetime 'b:pro*'; print st=$?",
			"st=1\nst=0\n",
		),
		(
			r"zmodload -Fa zsh/datetime 'b:x\y'; zmodload -Fmae zsh/datetime 'b:x\y'; print st=$?; zmodload -Fmae zsh/datetime 'b:x\\y'; print st=$?",
			"st=0\nst=0\n",
		),
		(
			"zmodload -Fa zsh/datetime 'b:probe('; zmodload -Fae zsh/datetime 'b:probe('; print st=$?",
			"st=0\n",
		),
		(
			"zmodload -Fa zsh/datetime b:probe; zmodload -Fmae zsh/datetime b:probe; print st=$?; \
			 zmodload -Fmae zsh/datetime 'b:pro*'; print st=$?",
			"st=0\nst=1\n",
		),
	];
	for (src, out) in cases {
		assert_eq!(zsh(src), (out.into(), String::new(), 0), "{src}");
	}
}

#[test]
fn zmodload_fm_compares_and_prints_the_text_a_pattern_leaves() {
	// An enable keeps the text `patcompile` left (tokenized, no quote
	// tokens). A cancelled autoload drops only an enable whose program
	// matches its name or whose text is its name, so a pattern that did
	// not compile stays and gets its own message. Messages print that text
	// untokenized. The last three cases are controls.
	let cancelled = |f: &str| {
		format!("zsh:1: module `zsh/datetime' has no such feature: `{f}': autoload cancelled\n")
	};
	let no_such = |f: &str| format!("zsh:1: module `zsh/datetime' has no such feature: `{f}'\n");
	let cases: [(&str, &str, String); 7] = [
		(
			"zmodload -Fa zsh/datetime 'b:probe('; zmodload -Fm zsh/datetime 'b:probe('; print \
			 st=$?; zmodload -e zsh/datetime; print loaded=$?",
			"st=1\nloaded=1\n",
			cancelled("b:probe(") + &no_such("b:probe("),
		),
		(
			"zmodload -Fa zsh/datetime 'b:probe(' b:other; zmodload -Fm zsh/datetime 'b:probe(' \
			 b:other; print st=$?",
			"st=1\n",
			cancelled("b:other") + &cancelled("b:probe(") + &no_such("b:probe("),
		),
		(
			r"zmodload -Fm zsh/datetime 'b:probe\('; print st=$?",
			"st=1\n",
			"zsh:1: module `zsh/datetime' has no feature matching: `b:probe('\n".into(),
		),
		(
			r"zmodload zsh/datetime; zmodload -Fml zsh/datetime '-b:x\*'; print st=$?",
			"st=1\n",
			"zsh:zmodload:1: module `zsh/datetime' has no feature matching: `-b:x*'\n".into(),
		),
		(
			r"zmodload -Fa zsh/datetime 'b:probe('; zmodload -Fm zsh/datetime 'b:probe\('; print st=$?; zmodload -e zsh/datetime; print loaded=$?",
			"st=1\nloaded=1\n",
			cancelled("b:probe("),
		),
		(r"zmodload -F zsh/datetime 'b:probe\('; print st=$?", "st=1\n", no_such(r"b:probe\(")),
		(
			r"zmodload -Fa zsh/datetime 'b:x\y'; zmodload -Fm zsh/datetime 'b:x\\y'; print st=$?",
			"st=1\n",
			cancelled(r"b:x\y"),
		),
	];
	for (src, out, err) in cases {
		assert_eq!(zsh(src), (out.into(), err, 0), "{src}");
	}
}

#[test]
fn zmodload_f_cancelled_autoload_drops_only_the_first_enable_naming_it() {
	// zsh 5.9 (`setfeatureenables`) removes the first enable that names a
	// cancelled autoload and stops looking: a later enable that names it
	// is not found and gets its own message. The last case is a control.
	let cancelled =
		"zsh:1: module `zsh/datetime' has no such feature: `b:probe': autoload cancelled\n";
	let cases: [(&str, &str, String); 4] = [
		(
			"zmodload -Fa zsh/datetime b:probe; zmodload -Fm zsh/datetime 'b:pro*' b:probe; print \
			 st=$?",
			"st=1\n",
			format!("{cancelled}zsh:1: module `zsh/datetime' has no feature matching: `b:probe'\n"),
		),
		(
			"zmodload -Fa zsh/datetime b:probe; zmodload -F zsh/datetime b:probe b:probe; print st=$?",
			"st=1\n",
			format!("{cancelled}zsh:1: module `zsh/datetime' has no such feature: `b:probe'\n"),
		),
		(
			"zmodload -Fa zsh/datetime b:probe; zmodload -Fm zsh/datetime b:probe 'b:pro*'; print \
			 st=$?",
			"st=1\n",
			format!("{cancelled}zsh:1: module `zsh/datetime' has no feature matching: `b:pro*'\n"),
		),
		(
			"zmodload -Fa zsh/datetime b:probe; zmodload -F zsh/datetime b:probe; print st=$?; \
			 zmodload -e zsh/datetime; print loaded=$?",
			"st=1\nloaded=1\n",
			cancelled.into(),
		),
	];
	for (src, out, err) in cases {
		assert_eq!(zsh(src), (out.into(), err, 0), "{src}");
	}
}

#[test]
fn zmodload_fe_reads_the_sign_a_pattern_leaves() {
	// zsh 5.9 tokenizes each `-m` argument in place, and `patcompile`
	// drops its quote tokens in place: `-e` (also with `-l`) then reads
	// the sign from that text, so `\-` counts as a sign while the pattern
	// keeps it as a character. The last three cases are controls.
	let cases: [(&str, &str); 6] = [
		(
			r"zmodload zsh/datetime; zmodload -Fme zsh/datetime '\-x|b:strftime'; print st=$?",
			"st=1\n",
		),
		(
			r"zmodload zsh/datetime; zmodload -Fme zsh/datetime '\+x|b:strftime'; print st=$?",
			"st=0\n",
		),
		(
			r"zmodload zsh/datetime; zmodload -Fmle zsh/datetime '\-x|b:strftime'; print st=$?; zmodload -Fmle zsh/datetime '\+x|b:strftime'; print st=$?",
			"st=1\nst=0\n",
		),
		("zmodload zsh/datetime; zmodload -Fme zsh/datetime '-x|b:strftime'; print st=$?", "st=1\n"),
		(
			r"zmodload zsh/datetime; zmodload -Fe zsh/datetime '\-b:strftime'; print st=$?; zmodload -Fe zsh/datetime '\+b:strftime'; print st=$?",
			"st=1\nst=1\n",
		),
		(
			r"zmodload zsh/datetime; zmodload -Fme zsh/datetime '\-p:EPOCH*'; print st=$?; zmodload -Fme zsh/datetime '\+p:EPOCH*'; print st=$?",
			"st=1\nst=1\n",
		),
	];
	for (src, out) in cases {
		assert_eq!(zsh(src), (out.into(), String::new(), 0), "{src}");
	}
}

#[test]
fn zmodload_messages_show_unprintable_characters_as_zsh_does() {
	// zsh 5.9 prints each name in a message with `nicezputs`: a control
	// character as `\t` or `^A`, a byte that is no character of the locale
	// as `\M-`, and a character of the locale as it is, whatever
	// `MULTIBYTE` says. The last case is a control.
	let cases: [(&str, &str, &str); 18] = [
		(
			r"zmodload -Fm zsh/datetime $'b:x\t('; print st=$?",
			"st=1\n",
			"zsh:1: module `zsh/datetime' has no such feature: `b:x\\t('\n",
		),
		(
			r"zmodload zsh/datetime; zmodload -Fml zsh/datetime $'b:x\t*'; print st=$?",
			"st=1\n",
			"zsh:zmodload:1: module `zsh/datetime' has no feature matching: `b:x\\t*'\n",
		),
		(
			r"zmodload zsh/datetime; zmodload -Fl zsh/datetime $'b:x\ty'; print st=$?",
			"st=1\n",
			"zsh:zmodload:1: module `zsh/datetime' has no such feature: `b:x\\ty'\n",
		),
		(
			r"zmodload -Fl $'zsh/x\ty' b:x; print st=$?",
			"st=1\n",
			"zsh:zmodload:1: module `zsh/x\\ty' is not yet loaded\n",
		),
		(
			r"zmodload -u $'zsh/x\ty'; print st=$?",
			"st=1\n",
			"zsh:zmodload:1: no such module zsh/x\\ty\n",
		),
		(
			r"zmodload -aF zsh/datetime $'b:x\ty'; zmodload -F zsh/datetime; print st=$?",
			"st=0\n",
			"zsh:1: module `zsh/datetime' has no such feature: `b:x\\ty': autoload cancelled\n",
		),
		(
			r"zmodload -Fm zsh/datetime $'b:x\x01('; print st=$?",
			"st=1\n",
			"zsh:1: module `zsh/datetime' has no such feature: `b:x^A('\n",
		),
		(
			r"zmodload -F zsh/datetime $'\\-b:x\ty'; print st=$?",
			"st=1\n",
			"zsh:1: module `zsh/datetime' has no such feature: `\\-b:x\\ty'\n",
		),
		(
			r"zmodload -aF zsh/datetime $'x\ty'; print st=$?",
			"st=1\n",
			"zsh:zmodload:1: bad format for autoloadable feature: `x\\ty'\n",
		),
		(
			r"zmodload -ab zsh/datetime $'x/\ty'; print st=$?",
			"st=1\n",
			"zsh:zmodload:1: x/\\ty: `/' is illegal in a builtin\n",
		),
		(
			r"zmodload -ab zsh/datetime strftime; zmodload -ab zsh/datetime strftime; zmodload -ub $'no\tx'; print st=$?",
			"st=1\n",
			"zsh:zmodload:1: no\\tx: no such builtin\n",
		),
		(
			r"zmodload -R $'x\ty'; print st=$?",
			"st=1\n",
			"zsh:zmodload:1: invalid module name `x\\ty'\n",
		),
		(
			r"zmodload -R $'x\x01\x7f'; print st=$?",
			"st=1\n",
			"zsh:zmodload:1: invalid module name `x^A^?'\n",
		),
		(
			r"LC_ALL=C.UTF-8; zmodload -u $'zsh/x\xc3\xa9\x01'; print st=$?",
			"st=1\n",
			"zsh:zmodload:1: no such module zsh/x\u{e9}^A\n",
		),
		(
			r"LC_ALL=C.UTF-8; unsetopt multibyte; zmodload -u $'zsh/x\xc3\xa9\x01'; print st=$?",
			"st=1\n",
			"zsh:zmodload:1: no such module zsh/x\u{e9}^A\n",
		),
		(
			r"LC_ALL=C; zmodload -u $'zsh/x\xc3\xa9\x01'; print st=$?",
			"st=1\n",
			"zsh:zmodload:1: no such module zsh/x\\M-C\\M-)^A\n",
		),
		(
			r"LC_ALL=C; setopt printeightbit; zmodload -u $'zsh/x\x01'; print st=$?",
			"st=1\n",
			"zsh:zmodload:1: no such module zsh/x^A\n",
		),
		(r"zmodload -u zsh/x; print st=$?", "st=1\n", "zsh:zmodload:1: no such module zsh/x\n"),
	];
	for (src, out, err) in cases {
		assert_eq!(zsh(src), (out.into(), err.into(), 0), "{src}");
	}
	// A `zerr`: the rest of the command line is abandoned, and zsh prints
	// no message after it (the autoloads' "failed to define" ones, or a
	// later module's failed load).
	let invalid = "zsh:1: invalid module name `zsh/x\\ty'\n";
	for (src, err) in [
		(r"zmodload $'zsh/x\ty'; print st=$?", invalid),
		(r"zmodload $'zsh/x\ty' zsh/nosuch; print st=$?", invalid),
		(
			r"LC_ALL=C; zmodload $'zsh/x\xc3\xa9'; print st=$?",
			"zsh:1: invalid module name `zsh/x\\M-C\\M-)'\n",
		),
		(r"zmodload -ab $'zsh/x\ty' foo; foo; print st=$?", invalid),
		(r"zmodload -af $'zsh/x\ty' f; print $(( f() )); print st=$?", invalid),
		(r"zmodload -ap $'zsh/x\ty' zqp; print $zqp; print st=$?", invalid),
	] {
		assert_eq!(zsh(src), (String::new(), err.into(), 1), "{src}");
	}
}

#[test]
fn an_autoload_whose_module_fails_to_load_acts_as_in_zsh() {
	// zsh 5.9: a failed load leaves the autoload stub. A builtin's stub
	// then goes (`execbuiltin`): status 1, no message, and the command
	// line goes on. A parameter's stub is the parameter (`loadparamnode`):
	// a scalar holding the module's name, the load tried again at each
	// use. A condition's stub goes (`getconddef`): `unknown condition`,
	// status 2. After a `zerr` of the load the command line is abandoned:
	// the builtin's stub stays, and a condition's status is still 2. The
	// math function and the two `unknown condition` cases are controls.
	let why = if cfg!(target_os = "macos") {
		"dlopen(/usr/lib/zsh/5.9/zsh/x.so, 0x0009): tried: '/usr/lib/zsh/5.9/zsh/x.so' (no such \
		 file), '/System/Volumes/Preboot/Cryptexes/OS/usr/lib/zsh/5.9/zsh/x.so' (no such file), \
		 '/usr/lib/zsh/5.9/zsh/x.so' (no such file, not in dyld cache)"
	} else {
		"/usr/lib/zsh/5.9/zsh/x.so: cannot open shared object file: No such file or directory"
	};
	let d = format!("zsh:1: failed to load module `zsh/x': {why}\n");
	let bad = |at: &str| format!("{at}:1: invalid module name `zsh/x\\ty'\n");
	let cases: [(&str, &str, String, i32); 18] = [
		(
			"zmodload -ab zsh/x foo; foo; print st=$?; whence -w foo",
			"st=1\nfoo: none\n",
			d.clone(),
			1,
		),
		(
			"zmodload -ab zsh/x foo; foo a; print st=$?; foo b; print st=$?",
			"st=1\nst=127\n",
			format!("{d}zsh:1: command not found: foo\n"),
			0,
		),
		(
			"zmodload -ab zsh/x foo; whence -w foo; foo; whence -w foo; print st=$?",
			"foo: builtin\nfoo: none\nst=1\n",
			d.clone(),
			0,
		),
		(
			"zmodload -ab zsh/x foo; builtin foo; print st=$?; builtin foo; print st=$?",
			"st=1\nst=1\n",
			format!("{d}zsh:1: no such builtin: foo\n"),
			0,
		),
		("zmodload -ab zsh/x foo; (foo; print in=$?); print st=$?", "in=1\nst=0\n", d.clone(), 0),
		("zmodload -ab zsh/x foo; foo && print yes || print no", "no\n", d.clone(), 0),
		(
			r"zmodload -ab $'zsh/x\ty' foo; eval foo; print st=$?; whence -w foo",
			"st=1\nfoo: builtin\n",
			bad("(eval)"),
			0,
		),
		(
			r"zmodload -ab $'zsh/x\ty' foo; eval foo; print st=$?; eval foo; print st=$?",
			"st=1\nst=1\n",
			bad("(eval)").repeat(2),
			0,
		),
		(
			"zmodload -ap zsh/x zqp; print x$zqp; print ${(t)zqp}; print x$zqp; print st=$?",
			"xzsh/x\nscalar\nxzsh/x\nst=0\n",
			d.repeat(3),
			0,
		),
		("zmodload -ap zsh/x zqp; print ${+zqp} ${#zqp}", "1 5\n", d.repeat(2), 0),
		(
			"zmodload -ap zsh/x zqp; print -r -- ${zqp:-'unset'} ${(P)${:-zqp}}",
			"zsh/x zsh/x\n",
			d.repeat(2),
			0,
		),
		(
			r"zmodload -ap $'zsh/x\ty' zqp; eval 'print x$zqp'; print st=$?; eval 'print y$zqp'; print st=$?",
			"st=1\nst=1\n",
			bad("(eval)").repeat(2),
			0,
		),
		(r"zmodload -ac $'zsh/x\ty' zq; [[ -zq x ]]; print st=$?", "", bad("zsh"), 2),
		(r"zmodload -ac $'zsh/x\ty' zq; test -zq x; print st=$?", "", bad("zsh"), 2),
		(r"zmodload -ac $'zsh/x\ty' zq; eval '[[ -zq x ]]'; print st=$?", "st=2\n", bad("(eval)"), 0),
		(
			"zmodload -ac zsh/x zq; [[ -zq x ]]; print st=$?",
			"",
			format!("{d}zsh:1: unknown condition: -zq\n"),
			2,
		),
		(
			"zmodload -ac zsh/x zq; test -zq x; print st=$?",
			"st=2\n",
			format!("{d}zsh:test:1: unknown condition: -zq\n"),
			0,
		),
		(
			"zmodload -af zsh/x zf; print $(( zf() )); print st=$?",
			"",
			format!("{d}zsh:1: autoloading module zsh/x failed to define math function: zf\n"),
			1,
		),
	];
	for (src, out, err, st) in cases {
		assert_eq!(zsh(src), (out.to_owned(), err, st), "{src}");
	}
}

#[test]
fn a_builtin_whose_module_fails_to_load_runs_after_its_redirections_as_in_zsh() {
	// zsh 5.9 `execbuiltin`: the load of the stub's module comes after the
	// redirections, so `> /tmp/out` makes the file, and the builtin's status is
	// 1. `exec` of it ends the shell with that status; `command` runs no
	// builtin. After a `zerr` of the load, and after a cancelled autoload,
	// the command line ends. The last case is a control: a builtin with no
	// stub.
	let dlopen = |m: &str| {
		let path = format!("/usr/lib/zsh/5.9/{m}.so");
		let why = if cfg!(target_os = "macos") {
			format!(
				"dlopen({path}, 0x0009): tried: '{path}' (no such file), \
				 '/System/Volumes/Preboot/Cryptexes/OS{path}' (no such file), '{path}' (no such file, \
				 not in dyld cache)"
			)
		} else {
			format!("{path}: cannot open shared object file: No such file or directory")
		};
		format!("zsh:1: failed to load module `{m}': {why}\n")
	};
	let made = "exists=$([[ -f /tmp/out ]] && print yes || print no)";
	let cases: [(String, &str, String, i32); 8] = [
		(
			format!("zmodload -ab zsh/does_not_exist zz; builtin zz > /tmp/out; print st=$? {made}"),
			"st=1 exists=yes\n",
			dlopen("zsh/does_not_exist"),
			0,
		),
		(
			format!("zmodload -ab zsh/nosuch foo; foo > /tmp/out; print st=$? {made}"),
			"st=1 exists=yes\n",
			dlopen("zsh/nosuch"),
			0,
		),
		(
			format!("zmodload -ab zsh/nosuch foo; (foo > /tmp/out); print st=$? {made}"),
			"st=1 exists=yes\n",
			dlopen("zsh/nosuch"),
			0,
		),
		(
			"zmodload -ab zsh/nosuch foo; command foo; print st=$?".into(),
			"st=127\n",
			"zsh:1: command not found: foo\n".into(),
			0,
		),
		("zmodload -ab zsh/nosuch foo; exec foo; print st=$?".into(), "", dlopen("zsh/nosuch"), 1),
		(
			format!(r"zmodload -ab $'zsh/x\ty' foo; builtin foo > /tmp/out; print st=$? {made}"),
			"",
			"zsh:1: invalid module name `zsh/x\\ty'\n".into(),
			1,
		),
		(
			format!(
				"zmodload -ab zsh/datetime nosuchb; builtin nosuchb > /tmp/out; print st=$? {made}"
			),
			"",
			"zsh:1: module `zsh/datetime' has no such feature: `b:nosuchb': autoload \
			 cancelled\nzsh:1: autoloading module zsh/datetime failed to define builtin: nosuchb\n"
				.into(),
			1,
		),
		(
			format!("builtin true > /tmp/out; print st=$? {made}"),
			"st=0 exists=yes\n",
			String::new(),
			0,
		),
	];
	for (src, out, err, st) in cases {
		assert_eq!(zsh_mem(&src), (out.to_owned(), err, st), "{src}");
	}
}

#[test]
fn disable_and_enable_take_a_builtin_autoload_stub_as_zsh_does() {
	// zsh 5.9: an autoload stub is a `builtintab` node, so `disable`
	// flags it (`whence -w` says `none`, `builtin` has no such builtin,
	// and the path search runs) and `enable` clears the flag; the flag is
	// on the node, so a stub made again is enabled. The shell refused the
	// name ("no such hash table element"). The first case is a control: an
	// enabled stub.
	let why = if cfg!(target_os = "macos") {
		"dlopen(/usr/lib/zsh/5.9/zsh/nosuch.so, 0x0009): tried: '/usr/lib/zsh/5.9/zsh/nosuch.so' (no \
		 such file), '/System/Volumes/Preboot/Cryptexes/OS/usr/lib/zsh/5.9/zsh/nosuch.so' (no such \
		 file), '/usr/lib/zsh/5.9/zsh/nosuch.so' (no such file, not in dyld cache)"
	} else {
		"/usr/lib/zsh/5.9/zsh/nosuch.so: cannot open shared object file: No such file or directory"
	};
	let d = format!("zsh:1: failed to load module `zsh/nosuch': {why}\n");
	let none = "zsh:1: no such builtin: foo\n";
	let cases: [(&str, &str, String, i32); 9] = [
		("builtin foo; print st=$?", "st=1\n", d.clone(), 0),
		(
			"disable foo; builtin foo; print st=$?; enable foo; builtin foo; print st=$?",
			"st=1\nst=1\n",
			format!("{none}{d}"),
			0,
		),
		("disable foo; foo; print st=$?", "st=127\n", "zsh:1: command not found: foo\n".into(), 0),
		(
			"disable foo; enable foo; foo; print st=$?; whence -w foo",
			"st=1\nfoo: none\n",
			d.clone(),
			1,
		),
		(
			"disable foo; whence -w foo; enable foo; whence -w foo",
			"foo: none\nfoo: builtin\n",
			String::new(),
			0,
		),
		(
			"disable foo; enable foo; builtin foo; print st=$?; builtin foo; print st=$?",
			"st=1\nst=1\n",
			format!("{d}{none}"),
			0,
		),
		("disable foo; disable; enable foo; disable; print end", "foo\nend\n", String::new(), 0),
		(
			"disable foo; zmodload -ub foo; zmodload -ab zsh/nosuch foo; whence -w foo; disable",
			"foo: builtin\n",
			String::new(),
			0,
		),
		(
			"disable foo; zmodload -ab zsh/nosuch foo; print st=$?; whence -w foo; disable; foo; \
			 print st=$?",
			"st=0\nfoo: builtin\nst=1\n",
			d,
			0,
		),
	];
	for (rest, out, err, st) in cases {
		let src = format!("zmodload -ab zsh/nosuch foo; {rest}");
		assert_eq!(zsh(&src), (out.to_owned(), err, st), "{src}");
	}
}

#[test]
fn zmodload_takes_non_ascii_module_names_as_zsh_identifiers() {
	// zsh 5.9 `modname_ok` (`itype_end(IIDENT)`): a non-ASCII letter or
	// digit is part of a module name only in a multibyte shell without
	// `POSIX_IDENTIFIERS`; a no-break space never is. Loading through an
	// alias checks the name the alias ends at. The `-A` listings decode
	// by the locale alone, whatever `MULTIBYTE` says. The first case is a
	// control.
	let invalid = |n: &str| format!("zsh:zmodload:1: invalid module name `{n}'\n");
	let cases: [(&str, &str, String); 9] = [
		(
			r"LC_ALL=C.UTF-8; zmodload -A $'x\xc3\xa9=zsh/datetime'; zmodload -A; zmodload -LA; print st=$?",
			"x\u{e9} -> zsh/datetime\nzmodload -A x\u{e9}=zsh/datetime\nst=0\n",
			String::new(),
		),
		(
			r"LC_ALL=C.UTF-8; unsetopt multibyte; zmodload -A $'x\xc3\xa9=zsh/datetime'; zmodload -A; zmodload -LA; print st=$?",
			"st=0\n",
			invalid("x\u{e9}"),
		),
		(
			r"LC_ALL=C; zmodload -A $'x\xc3\xa9=zsh/datetime'; zmodload -A; zmodload -LA; print st=$?",
			"st=0\n",
			invalid("x\\M-C\\M-)"),
		),
		(
			r"LC_ALL=C.UTF-8; setopt posixidentifiers; zmodload -A $'x\xc3\xa9=zsh/datetime'; zmodload -LA; print st=$?",
			"st=0\n",
			invalid("x\u{e9}"),
		),
		(
			r"LC_ALL=C.UTF-8; zmodload -A $'x\xc2\xa0=zsh/datetime'; zmodload -LA; print st=$?",
			"st=0\n",
			invalid("x\u{a0}"),
		),
		(
			r"LC_ALL=C.UTF-8; zmodload -A $'x\xc3\xa9=zsh/datetime'; zmodload $'x\xc3\xa9'; print st=$?; zmodload -e zsh/datetime; print dt=$?",
			"st=0\ndt=0\n",
			String::new(),
		),
		(
			r"LC_ALL=C.UTF-8; zmodload -A $'x\xc3\xa9=zsh/datetime'; unsetopt multibyte; zmodload $'x\xc3\xa9'; print st=$?",
			"st=0\n",
			String::new(),
		),
		(
			r"LC_ALL=C.UTF-8; zmodload -A $'x\xc3\xa9=zsh/datetime'; unsetopt multibyte; zmodload -A; zmodload -LA; print st=$?",
			"x\u{e9} -> zsh/datetime\nzmodload -A x\u{e9}=zsh/datetime\nst=0\n",
			String::new(),
		),
		(
			r"LC_ALL=C.UTF-8; zmodload -A $'x\xc3\xa9=zsh/datetime'; LC_ALL=C; zmodload -A; zmodload -LA; print st=$?",
			"x\\M-C\\M-) -> zsh/datetime\nzmodload -A $'x\\M-C\\M-)'=zsh/datetime\nst=0\n",
			String::new(),
		),
	];
	for (src, out, err) in cases {
		assert_eq!(zsh(src), (out.into(), err, 0), "{src}");
	}
}

/// zsh's `failed to load module` line for module `m`, which has no file
/// (the C library's `dlopen` error text).
fn failed_load(m: &str) -> String {
	let path = format!("/usr/lib/zsh/5.9/{m}.so");
	let why = if cfg!(target_os = "macos") {
		format!(
			"dlopen({path}, 0x0009): tried: '{path}' (no such file), \
			 '/System/Volumes/Preboot/Cryptexes/OS{path}' (no such file), '{path}' (no such file, \
			 not in dyld cache)"
		)
	} else {
		format!("{path}: cannot open shared object file: No such file or directory")
	};
	format!("zsh:1: failed to load module `{m}': {why}\n")
}

#[test]
fn zmodload_refuses_the_module_names_zsh_refuses() {
	// zsh 5.9 `modname_ok`: identifier characters, each run of them ended
	// by a slash or the end. A load (also `-F`, `-i`, `-L`, `-m`) of any
	// other name is a `zerr`: the other names of the same command still
	// load, then the rest of the command line is abandoned with the status
	// 1. `-R` and `-A` warn and go on; `-u`, `-e`, `-d` and the autoload
	// forms take the name as it is. A byte above ASCII that is no letter
	// (`\xff` in the C locale or in UTF-8) is no identifier character: the
	// join took every such byte as one and tried to load the file. The
	// message of that case is left out (`2>/dev/null`). The first cases
	// are controls: an empty name, empty runs and a slash at either end
	// pass the check and fail to load.
	let failed = failed_load;
	let invalid = |m: &str| format!("zsh:1: invalid module name `{m}'\n");
	let warned = |m: &str| format!("zsh:zmodload:1: invalid module name `{m}'\n");
	let cases: [(&str, &str, String, i32); 31] = [
		// Controls: the name passes.
		("zmodload ''; print st=$?", "st=1\n", failed(""), 0),
		("zmodload a/b; print st=$?", "st=1\n", failed("a/b"), 0),
		("zmodload /a; print st=$?", "st=1\n", failed("/a"), 0),
		("zmodload a//b; print st=$?", "st=1\n", failed("a//b"), 0),
		("zmodload zsh/; print st=$?", "st=1\n", failed("zsh/"), 0),
		("zmodload a1_b/c2; print st=$?", "st=1\n", failed("a1_b/c2"), 0),
		// Controls: no check.
		("zmodload -u .x; print st=$?", "st=1\n", "zsh:zmodload:1: no such module .x\n".into(), 0),
		("zmodload -e .x; print st=$?", "st=1\n", String::new(), 0),
		("zmodload -d .x; print st=$?", "st=0\n", String::new(), 0),
		("zmodload -a .x; print st=$?", "st=0\n", String::new(), 0),
		("zmodload -ab .x foo; print st=$?", "st=0\n", String::new(), 0),
		("zmodload -ui .x; print st=$?", "st=0\n", String::new(), 0),
		// Refused by a load.
		("zmodload .x; print st=$?", "", invalid(".x"), 1),
		("zmodload a.b; print st=$?", "", invalid("a.b"), 1),
		("zmodload a-b; print st=$?", "", invalid("a-b"), 1),
		("zmodload 'a b'; print st=$?", "", invalid("a b"), 1),
		("zmodload '$x'; print st=$?", "", invalid("$x"), 1),
		("zmodload -F .x; print st=$?", "", invalid(".x"), 1),
		("zmodload -F .x b:strftime; print st=$?", "", invalid(".x"), 1),
		("zmodload -i .x; print st=$?", "", invalid(".x"), 1),
		("zmodload -L .x; print st=$?", "", invalid(".x"), 1),
		("zmodload -m '.*'; print st=$?", "", invalid(".*"), 1),
		("zmodload .x zsh/datetime; print st=$? ${+EPOCHSECONDS}", "", invalid(".x"), 1),
		(
			"eval 'zmodload .x zsh/datetime'; print st=$?; zmodload -e zsh/datetime; print dt=$?",
			"st=1\ndt=0\n",
			"(eval):1: invalid module name `.x'\n".into(),
			0,
		),
		// A byte above ASCII that is no letter.
		(r"zmodload $'\xff' 2>/dev/null; print st=$?", "", String::new(), 1),
		(r"LC_ALL=C.UTF-8; zmodload $'\xff' 2>/dev/null; print st=$?", "", String::new(), 1),
		(r"zmodload -F $'\xff' 2>/dev/null; print st=$?", "", String::new(), 1),
		(r"zmodload $'a\xff' 2>/dev/null; print st=$?", "", String::new(), 1),
		(r"zmodload -R $'\xff' 2>/dev/null; print st=$?", "st=1\n", String::new(), 0),
		// Warned.
		("zmodload -R .x; print st=$?", "st=1\n", warned(".x"), 0),
		("zmodload -A al=.x; print st=$?", "st=1\n", warned(".x"), 0),
	];
	for (src, out, err, st) in cases {
		assert_eq!(zsh(src), (out.to_owned(), err, st), "{src}");
	}
}

#[test]
fn zmodload_fm_compares_a_bad_pattern_on_a_loaded_module_as_a_plain_name() {
	// With the module loaded, zsh 5.9 crashes (SIGSEGV, status 139) on the
	// last three: it calls `pattry` on the NULL program of the pattern
	// that did not compile. Their expected text is the shell's own: it
	// compares the argument as a plain name there too, so each gives the
	// output zsh gives without `-m`. The first three cases are those zsh
	// controls.
	let none = "zsh:zmodload:1: module `zsh/datetime' has no such feature: `('\n";
	let cases: [(&str, &str); 6] = [
		("zmodload zsh/datetime; zmodload -F -l zsh/datetime '('; print st=$?", none),
		("zmodload zsh/datetime; zmodload -F -L zsh/datetime '('; print st=$?", none),
		("zmodload zsh/datetime; zmodload -F -e zsh/datetime '('; print st=$?", ""),
		("zmodload zsh/datetime; zmodload -F -m -l zsh/datetime '('; print st=$?", none),
		("zmodload zsh/datetime; zmodload -F -m -L zsh/datetime '('; print st=$?", none),
		("zmodload zsh/datetime; zmodload -F -m -e zsh/datetime '('; print st=$?", ""),
	];
	for (src, err) in cases {
		assert_eq!(zsh(src), ("st=1\n".into(), err.into(), 0), "{src}");
	}
}

#[test]
fn a_value_for_an_autoload_stub_goes_to_the_stub() {
	// zsh 5.9: the autoload stub of a parameter (`zmodload -ap`) whose
	// module does not load is a scalar holding the module's name
	// (`loadparamnode`). An assignment to it loads (the failure is
	// reported) and then sets that scalar: the stub stays, its next use
	// loads the new name, and `zmodload -ap` lists it. A value of another
	// type replaces the stub; `unset` removes it. `typeset` looks the name
	// up without loading (`gethashnode2`): `typeset -p` prints nothing for
	// a stub, `local` makes a new parameter, and a new type is refused.
	// The shell kept the stub beside an ordinary variable, so `unset`
	// brought the stub back and `typeset -p` printed it. The first two
	// cases are controls.
	let f = failed_load;
	let stub = "zmodload -ap zsh/x zqp; ";
	let retype = |b: &str| format!("zsh:{b}:1: zqp: can't change type of autoloaded parameter\n");
	let cases: [(&str, &str, String); 12] = [
		("print $zqp; print $zqp", "zsh/x\nzsh/x\n", f("zsh/x") + &f("zsh/x")),
		("unset zqp; print ${zqp-unset}", "unset\n", String::new()),
		("zqp=own; unset zqp; print ${zqp-unset}", "unset\n", f("zsh/x")),
		(
			r#"zqp=own; print $zqp; print -rl -- ${(M)${(f)"$(zmodload -ap)"}:#zqp *}"#,
			"own\nzqp (own)\n",
			f("zsh/x") + &f("own"),
		),
		(
			"zqp+=own; print $zqp; unset zqp; print ${zqp-unset}",
			"zsh/xown\nunset\n",
			f("zsh/x") + &f("zsh/xown"),
		),
		("zqp=(a b); print $zqp; unset zqp; print ${zqp-unset}", "a b\nunset\n", f("zsh/x")),
		("typeset zqp=v; unset zqp; print ${zqp-unset}", "unset\n", f("zsh/x")),
		("typeset -p zqp; print st=$?", "st=0\n", String::new()),
		("zqp=own; typeset -p zqp", "", f("zsh/x")),
		("f() { local zqp=l; print $zqp; }; f; print ${zqp-unset}", "l\nzsh/x\n", f("zsh/x")),
		("(typeset -A zqp); print st=$?", "st=1\n", retype("typeset")),
		("(integer zqp=3); print st=$?", "st=1\n", retype("integer")),
	];
	for (rest, out, err) in cases {
		let src = format!("{stub}{rest}");
		assert_eq!(zsh(&src), (out.to_owned(), err, 0), "{src}");
	}
}

#[test]
fn typeset_looks_up_a_stub_of_a_module_special_without_loading() {
	// zsh 5.9 `typeset` looks a name up without loading (`gethashnode2`),
	// also for the autoload stub of a parameter a module of the engine
	// defines: `typeset -p EPOCHREALTIME` leaves zsh/datetime unloaded
	// and prints nothing, and a stub of a module that does not exist gives
	// no load error; a function's `local` of the name is an ordinary
	// parameter, and its reads load nothing. The shell loaded the module of
	// such a stub. The first case is a control: a use of the parameter
	// loads its module.
	let auto = "zmodload -Fa zsh/datetime p:EPOCHREALTIME; ";
	let cases: [(String, &str); 4] = [
		(
			format!("{auto}print ${{EPOCHREALTIME+set}}; zmodload -e zsh/datetime; print loaded=$?"),
			"set\nloaded=0\n",
		),
		(
			format!(
				"{auto}typeset -p EPOCHREALTIME >/dev/null; print status=$?; zmodload -e \
				 zsh/datetime; print loaded=$?"
			),
			"status=0\nloaded=1\n",
		),
		(
			"zmodload -ap zsh/x EPOCHREALTIME; typeset -p EPOCHREALTIME; print st=$?".to_owned(),
			"st=0\n",
		),
		// A function's local over the stub is an ordinary parameter: no load.
		(
			format!(
				"{auto}f() {{ local EPOCHREALTIME=x; print -r -- $EPOCHREALTIME \
				 ${{(t)EPOCHREALTIME}}; zmodload -e zsh/datetime; print loaded=$?; }}; f; zmodload -e \
				 zsh/datetime; print loaded=$?"
			),
			"x scalar-local\nloaded=1\nloaded=1\n",
		),
	];
	for (src, out) in cases {
		assert_eq!(zsh(&src), (out.to_owned(), String::new(), 0), "{src}");
	}
}

#[test]
fn typeset_r_of_an_autoload_stub_keeps_the_stub_read_only() {
	// zsh 5.9's autoload stub is the parameter: `typeset -r` (or
	// `readonly`) of it sets `PM_READONLY` on the stub. A later value, by
	// any form of assignment, first tries the load and then fails with
	// "read-only variable"; `unset` fails without a load; `typeset +r` is
	// a change of type of an autoloaded parameter. The shell dropped the
	// flag, so the value went to the stub. The first two cases are
	// controls.
	let f = failed_load;
	let ro = |load: bool| {
		let warn = if load { f("zsh/x") } else { String::new() };
		warn + "zsh:1: read-only variable: zqp\n"
	};
	let stub = "zmodload -ap zsh/x zqp; typeset -r zqp; ";
	let cases: [(&str, &str, String); 8] = [
		("print $zqp", "zsh/x\n", f("zsh/x")),
		("typeset -r zqp; print st=$?", "st=0\n", String::new()),
		("(zqp=other); print st=$?", "st=1\n", ro(true)),
		("(zqp+=x); print st=$?", "st=1\n", ro(true)),
		("(zqp=(a b)); print st=$?", "st=1\n", ro(true)),
		("(typeset zqp=w); print st=$?", "st=1\n", ro(true)),
		("(unset zqp); print st=$?", "st=1\n", ro(false)),
		(
			"(typeset +r zqp); print st=$?",
			"st=1\n",
			"zsh:typeset:1: zqp: can't change type of autoloaded parameter\n".to_owned(),
		),
	];
	for (rest, out, err) in cases {
		let src = format!("{stub}{rest}");
		assert_eq!(zsh(&src), (out.to_owned(), err, 0), "{src}");
	}
	let src = "zmodload -ap zsh/x zqp; readonly zqp; (zqp=v); print st=$?";
	assert_eq!(zsh(src), ("st=1\n".to_owned(), ro(true), 0), "{src}");
	// A new definition or `zmodload -u` of the stub is a `zerr` too: the
	// rest of the line is abandoned and the stub stays.
	for again in ["zmodload -ap zsh/y zqp", "zmodload -ua -p zqp"] {
		let src = format!("{stub}({again}; print no); print st=$? $zqp");
		assert_eq!(zsh(&src), ("st=0 zsh/x\n".to_owned(), ro(false) + &f("zsh/x"), 0), "{src}");
	}
}

#[test]
fn a_number_that_is_no_decimal_digit_is_no_identifier_character() {
	// zsh 5.9 `itype_end(IIDENT)` under `MULTIBYTE` in a UTF-8 locale is
	// glibc's `iswalnum`: true for a letter and for a decimal digit of any
	// script (`٢`), false for the other numbers (`²`, `½`). Module names
	// (`modname_ok`), parameter names in assignments and arithmetic, and
	// the words of `${(C)…}` follow it. The shell took every Unicode
	// number, so `x²` was a name. The `٢` cases are controls.
	let invalid = |m: &str| format!("zsh:zmodload:1: invalid module name `{m}'\n");
	let cases: [(&str, &str, String); 9] = [
		("zmodload -A 'x٢=zsh/datetime'; print st=$?", "st=0\n", String::new()),
		("zmodload -A 'x²=zsh/datetime'; print st=$?", "st=1\n", invalid("x²")),
		("zmodload -A 'x½=zsh/datetime'; print st=$?", "st=1\n", invalid("x½")),
		("eval 'x٢=1'; print st=$? $x٢", "st=0 1\n", String::new()),
		("eval 'x²=1'; print st=$?", "st=127\n", "(eval):1: command not found: x²=1\n".into()),
		("(( x٢ = 4 )); print st=$? $x٢", "st=0 4\n", String::new()),
		("(( x² = 4 )) 2>/dev/null; print st=$?", "st=2\n", String::new()),
		("print -r -- ${(C):-a²b x٢y ab½c}", "A²B X٢y Ab½C\n", String::new()),
		("print -r -- ${(C):-a٢b}", "A٢b\n", String::new()),
	];
	for (rest, out, err) in cases {
		let src = format!("LC_ALL=C.UTF-8; {rest}");
		assert_eq!(zsh(&src), (out.to_owned(), err, 0), "{src}");
	}
}

#[test]
fn zmodload_messages_keep_a_raw_byte_under_print_eight_bit() {
	// zsh 5.9 `zerrmsg` prints each argument through `nicezputs`: a byte
	// above ASCII that starts no character shows as `\M-^?`, or as it is
	// under `PRINT_EIGHT_BIT`. The shell's message text went through a
	// conversion that put U+FFFD (three bytes) in place of the byte. The
	// first case is a control.
	let cases: [(&str, &[u8]); 4] = [
		(r"zmodload -u $'zsh/x\xff'; print st=$?", b"zsh:zmodload:1: no such module zsh/x\\M-^?\n"),
		(
			r"setopt printeightbit; zmodload -u $'zsh/x\xff'; print st=$?",
			b"zsh:zmodload:1: no such module zsh/x\xff\n",
		),
		(
			r"setopt printeightbit; zmodload -R $'\xff'; print st=$?",
			b"zsh:zmodload:1: invalid module name `\xff'\n",
		),
		(
			r"setopt printeightbit; zmodload -A $'al=\xff'; print st=$?",
			b"zsh:zmodload:1: invalid module name `\xff'\n",
		),
	];
	for (src, err) in cases {
		assert_eq!(super::zsh_raw(src), (b"st=1\n".to_vec(), err.to_vec(), 0), "{src}");
	}
}
