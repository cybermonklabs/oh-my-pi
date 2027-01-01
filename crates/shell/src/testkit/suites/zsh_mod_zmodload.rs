//! zsh's module system (`module.c`): `zmodload` in all its forms,
//! autoloading on first use, feature enables and `$modules`. Expected
//! output comes from `/bin/zsh -f -c` 5.9.

use super::zsh;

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
