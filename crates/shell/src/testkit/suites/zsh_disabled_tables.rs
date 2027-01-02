//! zsh/parameter tables that `disable` changes (`$builtins`, `$dis_builtins`,
//! `$aliases`, `$dis_aliases`, `$functions`, `$dis_functions`, `$reswords`,
//! `$dis_reswords`, `$patchars`, `$dis_patchars`, …), the `builtin` precommand,
//! and `unset` of their elements. Expected output comes from `zsh -f -c` 5.9
//! (`zshusers/zsh:5.9`).

use super::zsh;

/// zsh/parameter `getpmbuiltin`, `scanpmbuiltins` and their `dis_` forms: a
/// builtin `disable` turned off is only in `$dis_builtins`, the others only in
/// `$builtins`.
#[test]
fn the_builtins_tables_follow_disable() {
	for (src, out, err, st) in [
		(
			"disable echo true; print -r -- ${builtins[echo]-u} ${dis_builtins[echo]-u} \
			 ${(ko)dis_builtins}; print -r -- ${+builtins[true]} ${+dis_builtins[true]}",
			"u defined echo true\n0 1\n",
			"",
			0,
		),
		(
			"disable echo; enable echo; print -r -- ${builtins[echo]-u} ${dis_builtins[echo]-u} \
			 ${#dis_builtins}",
			"defined u 0\n",
			"",
			0,
		),
		(
			"print -r -- ${#dis_builtins} ${(t)dis_builtins} ${(t)builtins}",
			"0 association-readonly-hide-hideval-special association-readonly-hide-hideval-special\n",
			"",
			0,
		),
		(
			"disable echo; print -r -- ${(k)builtins[(I)echo]}x ${(kv)dis_builtins}",
			"x echo defined\n",
			"",
			0,
		),
		(
			"print -r -- ${(t)builtins}; disable echo; print -r -- ${dis_builtins[(I)e*]}",
			"association-readonly-hide-hideval-special\necho\n",
			"",
			0,
		),
	] {
		assert_eq!(zsh(src), (out.to_owned(), err.to_owned(), st), "{src}");
	}
}

/// zsh/parameter `getalias` and `setaliases` for `aliases`, `galiases`,
/// `saliases` and their `dis_` forms; a new alias of a name `disable -a` turned
/// off is on again. An empty value changes nothing; `+=` sets each pair, then
/// the aliases of the table's kind and state go, the new ones too.
#[test]
fn the_alias_tables_follow_disable() {
	for (src, out, err, st) in [
		(
			"alias a=b c=d; disable -a a; print -r -- ${(ko)aliases} / ${(ko)dis_aliases}; enable -a \
			 a; print -r -- ${(ko)aliases} / ${(ko)dis_aliases}",
			"c run-help which-command / a\na c run-help which-command /\n",
			"",
			0,
		),
		(
			"print -r -- ${(t)dis_aliases} ${(t)dis_galiases} ${(t)dis_saliases} ${#dis_aliases}",
			"association-hide-hideval-special association-hide-hideval-special \
			 association-hide-hideval-special 0\n",
			"",
			0,
		),
		(
			"alias -g G=g; disable -a G; print -r -- ${(k)galiases} / ${(k)dis_galiases} / \
			 ${(k)dis_aliases}",
			"/ G /\n",
			"",
			0,
		),
		(
			"alias a=b; disable -a a; unset 'dis_aliases[a]'; print -r -- ${+aliases[a]} \
			 ${+dis_aliases[a]}",
			"0 1\n",
			"zsh:1: dis_aliases: assignment to invalid subscript range\n",
			0,
		),
		(
			"dis_aliases[x]=y; print -r -- ${(kv)dis_aliases} / ${+aliases[x]}; enable -a x; print \
			 -r -- ${aliases[x]}",
			"x y / 0\ny\n",
			"",
			0,
		),
		(
			"alias a=b; disable -a a; alias a=c; print -r -- ${aliases[a]-u} ${dis_aliases[a]-u}",
			"c u\n",
			"",
			0,
		),
		(
			"alias a=b; disable -a a; aliases[a]=z; print -r -- ${aliases[a]-u} ${dis_aliases[a]-u}",
			"z u\n",
			"",
			0,
		),
		(
			"alias a=1 b=2; alias -g G=g; aliases=(c 3); print -r -- ${(ko)aliases} / ${(k)galiases}",
			"c / G\n",
			"",
			0,
		),
		(
			"alias a=1 b=2; disable -a a; dis_aliases=(c 3); print -r -- ${(ko)aliases} / \
			 ${(ko)dis_aliases}",
			"b run-help which-command / c\n",
			"",
			0,
		),
		(
			"zmodload zsh/parameter; alias a=1; disable -a a; dis_aliases=(); print \
			 ${+dis_aliases[a]}",
			"1\n",
			"",
			0,
		),
		("zmodload zsh/parameter; alias a=1; aliases=(); print ${+aliases[a]}", "1\n", "", 0),
		(
			"zmodload zsh/parameter; alias -s txt=cat; saliases=(); print ${+saliases[txt]}",
			"1\n",
			"",
			0,
		),
		("zmodload zsh/parameter; alias a=1; aliases+=(); print ${+aliases[a]}", "0\n", "", 0),
		(
			"zmodload zsh/parameter; alias a=1; alias -g G=2; aliases+=(b 2 G 3); print -r -- \
			 ${(k)aliases} / ${(k)galiases}",
			"/\n",
			"",
			0,
		),
		(
			"zmodload zsh/parameter; alias a=1; disable -a a; alias c=3; dis_aliases+=(b 2); print \
			 -r -- ${(ko)aliases} / ${(k)dis_aliases}",
			"c run-help which-command /\n",
			"",
			0,
		),
		(
			"zmodload zsh/parameter; alias a=1; aliases[b]=2; print -r -- ${(ko)aliases}",
			"a b run-help which-command\n",
			"",
			0,
		),
		("zmodload zsh/parameter; alias -g G=x; galiases=(); print ${+galiases[G]}", "1\n", "", 0),
	] {
		assert_eq!(zsh(src), (out.to_owned(), err.to_owned(), st), "{src}");
	}
}

/// zsh/parameter `getfunction` and `setfunction` for `functions`,
/// `functions_source` and their `dis_` forms (an autoload stub shows `builtin
/// autoload -X`); a new definition of a function `disable -f` turned off is on
/// again. An element assignment defines the function from the value, on or
/// turned off, also when it is the function's own text.
#[test]
fn the_function_tables_follow_disable() {
	for (src, out, err, st) in [
		(
			"f() { echo hi }; g() { :; }; disable -f f; print -r -- ${+functions[f]} \
			 ${+dis_functions[f]} ${(k)dis_functions}; print -r -- $dis_functions[f]",
			"0 1 f\n\techo hi\n",
			"",
			0,
		),
		(
			"f() { echo hi }; disable -f f; enable -f f; print -r -- ${+functions[f]} \
			 ${+dis_functions[f]}",
			"1 0\n",
			"",
			0,
		),
		(
			"f() { echo hi }; disable -f f; print -r -- ${(k)functions_source[(I)f]}x \
			 ${(k)dis_functions_source}",
			"x f\n",
			"",
			0,
		),
		(
			"print -r -- ${(t)dis_functions} ${(t)dis_functions_source} ${#dis_functions}",
			"association-hide-hideval-special association-readonly-hide-hideval-special 0\n",
			"",
			0,
		),
		("f() { echo hi }; disable -f f; print -r -- ${(k)functions}", "\n", "", 0),
		(
			"f() { echo hi }; disable -f f; dis_functions[g]='echo G'; print -r -- \
			 ${(k)dis_functions}; g; print st=$?",
			"f g\nst=127\n",
			"zsh:1: command not found: g\n",
			0,
		),
		(
			"f() { echo 1 }; disable -f f; f() { echo 2 }; f; print -r -- ${+functions[f]} \
			 ${+dis_functions[f]}",
			"2\n1 0\n",
			"",
			0,
		),
		(
			"f() { echo 1 }; disable -f f; functions[f]=$'\\techo 1'; print -r -- ${+functions[f]} \
			 ${+dis_functions[f]}; f",
			"1 0\n1\n",
			"",
			0,
		),
		(
			"f() { :; }; g() { :; }; functions=(h 'echo h'); print -r -- ${(ko)functions}",
			"f g h\n",
			"",
			0,
		),
		(
			"f() { :; }; unset 'functions[f]'; print -r -- ${+functions[f]}; whence -w f",
			"1\nf: function\n",
			"zsh:1: functions: assignment to invalid subscript range\n",
			0,
		),
		(
			"f() { :; }; disable -f f; unset 'dis_functions[f]'; print -r -- ${+dis_functions[f]}; \
			 enable -f f; whence -w f",
			"1\nf: function\n",
			"zsh:1: dis_functions: assignment to invalid subscript range\n",
			0,
		),
		(
			"disable -f -m '*'; print -r -- ${#dis_functions}; f() { :; }; disable -f f; print -r -- \
			 ${(k)dis_functions}",
			"0\nf\n",
			"",
			0,
		),
		(
			"autoload -U foo; disable -f foo; print -r -- $dis_functions[foo] / ${+functions[foo]}",
			"builtin autoload -XU / 0\n",
			"",
			0,
		),
		("autoload -U foo; print -r -- \"[$functions[foo]]\"", "[builtin autoload -XU]\n", "", 0),
		("autoload foo; print -r -- \"[$functions[foo]]\"", "[builtin autoload -X]\n", "", 0),
		("autoload -Ut foo; print -r -- \"[$functions[foo]]\"", "[builtin autoload -XUt]\n", "", 0),
		(
			"autoload -t foo; print -r -- \"[${(kv)functions}]\"",
			"[foo builtin autoload -Xt]\n",
			"",
			0,
		),
		(
			"autoload -U foo; disable -f foo; print -r -- \"[${(kv)dis_functions}]\"",
			"[foo builtin autoload -XU]\n",
			"",
			0,
		),
		("autoload -Uz foo; print -r -- \"[$functions[foo]]\"", "[builtin autoload -XU]\n", "", 0),
		("autoload -Uk foo; print -r -- \"[$functions[foo]]\"", "[builtin autoload -XU]\n", "", 0),
		("autoload -UT foo; print -r -- \"[$functions[foo]]\"", "[builtin autoload -XU]\n", "", 0),
		(
			"autoload -U foo; g() { :; }; functions[g]='echo g'; print -r -- \"[$functions[foo]]\" \
			 ${+functions[foo]}; g",
			"[builtin autoload -XU] 1\ng\n",
			"",
			0,
		),
		("autoload -U foo; functions[foo]='echo hi'; foo", "hi\n", "", 0),
		(
			"zmodload zsh/parameter; f() { print old; }; disable -f f; dis_functions[f]='print new'; \
			 print ${+functions[f]}:${+dis_functions[f]}",
			"0:1\n",
			"",
			0,
		),
		(
			"zmodload zsh/parameter; f() { print old; }; disable -f f; dis_functions[f]='print new'; \
			 print -r -- $dis_functions[f]; enable -f f; f",
			"\tprint new\nnew\n",
			"",
			0,
		),
		(
			"zmodload zsh/parameter; f() { print old; }; g() { print g; }; disable -f f g; \
			 dis_functions=(f 'print new'); print \
			 ${+functions[f]}:${+dis_functions[f]}:${+dis_functions[g]}",
			"0:1:1\n",
			"",
			0,
		),
		(
			"zmodload zsh/parameter; f() { print old; }; disable -f f; dis_functions+=(f 'print \
			 new'); print ${+functions[f]}:${+dis_functions[f]}",
			"0:1\n",
			"",
			0,
		),
		(
			"zmodload zsh/parameter; f() { print old; }; dis_functions[f]=$functions[f]; print \
			 ${+functions[f]}:${+dis_functions[f]}",
			"0:1\n",
			"",
			0,
		),
		(
			"zmodload zsh/parameter; umask 0; print 'f() { print hi; }' > def; source def; print -r \
			 -- $functions_source[f]; functions[f]=$functions[f]; print after:$functions_source[f]",
			"def\nafter:\n",
			"",
			0,
		),
		(
			"zmodload zsh/parameter; autoload -U g; functions[g]=$functions[g]; print -r -- \
			 $functions[g]; whence -v g",
			"\tbuiltin autoload -XU\ng is a shell function\n",
			"",
			0,
		),
		(
			"zmodload zsh/parameter; umask 0; print 'f() { print hi; }' > def; source def; \
			 functions=(f \"$functions[f]\"); print after:$functions_source[f]",
			"after:\n",
			"",
			0,
		),
		(
			"zmodload zsh/parameter; umask 0; print 'f() { print hi; }' > def; source def; \
			 functions+=(x 'print x'); print after:$functions_source[f] ${+functions[x]}; x",
			"after:def 1\nx\n",
			"",
			0,
		),
		(
			"zmodload zsh/parameter; umask 0; print 'f() { print hi; }' > def; source def; disable \
			 -f f; dis_functions[f]=$dis_functions[f]; print after:$dis_functions_source[f]",
			"after:\n",
			"",
			0,
		),
		("zmodload zsh/parameter; f() { print a; }; functions[f]+=' b'; f", "a b\n", "", 0),
		(
			"zmodload zsh/parameter; autoload -U g; functions+=(x 'print x'); print -r -- \
			 $functions[g]; whence -v g",
			"builtin autoload -XU\ng is an autoload shell function\n",
			"",
			0,
		),
		("zmodload zsh/parameter; f() { :; }; functions=(); print ${+functions[f]}", "1\n", "", 0),
		("zmodload zsh/parameter; f() { print a; }; functions+=([f]+=' b'); f", "a b\n", "", 0),
		(
			"zmodload zsh/parameter; umask 0; print 'functions[g]=\"print g\"' > d2; source d2; \
			 print -r -- \"[$functions_source[g]]\"",
			"[]\n",
			"",
			0,
		),
		(
			"zmodload zsh/parameter; f(){ :; }; print -r -- \"[$functions_source[f]]\"",
			"[zsh]\n",
			"",
			0,
		),
	] {
		assert_eq!(zsh(src), (out.to_owned(), err.to_owned(), st), "{src}");
	}
}

/// zsh/parameter `reswords`, `patchars` and their `dis_` forms, in zsh's hash
/// order.
#[test]
fn the_reserved_word_and_pattern_tables_follow_disable() {
	for (src, out, err, st) in [
		(
			"print -r -- ${(t)reswords} ${(t)dis_reswords} ${#reswords} ${#dis_reswords}",
			"array-readonly-hide-hideval-special array-readonly-hide-hideval-special 31 0\n",
			"",
			0,
		),
		(
			"print -r -- $reswords",
			"if export declare function else float end do typeset then integer { select readonly \
			 coproc } ! case [[ repeat done for while time esac until local fi nocorrect foreach \
			 elif\n",
			"",
			0,
		),
		(
			"disable -r if then; print -r -- ${reswords[(I)if]} ${reswords[(I)then]} $dis_reswords",
			"0 0 if then\n",
			"",
			0,
		),
		(
			"disable -r if; enable -r if; print -r -- ${reswords[(I)if]} ${#dis_reswords}",
			"1 0\n",
			"",
			0,
		),
		(
			"print -r -- ${(t)patchars} ${(t)dis_patchars} $patchars / $dis_patchars",
			"array-readonly-hide-hideval-special array-readonly-hide-hideval-special | ~ ( ? * [ < ^ \
			 # ?( *( +( !( \\!( @( /\n",
			"",
			0,
		),
		(
			"disable -p '#' '?'; print -r -- $patchars / $dis_patchars",
			"| ~ ( * [ < ^ ?( *( +( !( \\!( @( / ? #\n",
			"",
			0,
		),
		(
			"disable -r if; print -r -- ${(k)reswords} / ${(k)dis_reswords}",
			"export declare function else float end do typeset then integer { select readonly coproc \
			 } ! case [[ repeat done for while time esac until local fi nocorrect foreach elif / if\n",
			"",
			0,
		),
	] {
		assert_eq!(zsh(src), (out.to_owned(), err.to_owned(), st), "{src}");
	}
}

/// zsh `execcmd`: `builtin NAME` for a name not in `builtintab` or one
/// `disable` turned off is `no such builtin: NAME`, status 1, before the
/// redirections are made; `builtin` reads no options.
#[test]
fn the_builtin_precommand_names_no_such_builtin() {
	for (src, out, err, st) in [
		("disable echo; builtin echo hi; print st=$?", "st=1\n", "zsh:1: no such builtin: echo\n", 0),
		("builtin nosuch; print st=$?", "st=1\n", "zsh:1: no such builtin: nosuch\n", 0),
		(
			"disable echo; builtin echo hi || print failed:$?; print after",
			"failed:1\nafter\n",
			"zsh:1: no such builtin: echo\n",
			0,
		),
		("disable echo; enable echo; builtin echo hi", "hi\n", "", 0),
		("disable -r if; if true; then echo y; fi", "y\n", "", 0),
		("disable echo; builtin -- echo x; print st=$?", "st=1\n", "zsh:1: no such builtin: --\n", 0),
		("f() { builtin nosuch }; f; print st=$?", "st=1\n", "f: no such builtin: nosuch\n", 0),
		(
			"disable echo; builtin echo nope > out; print st=$? exists=$([[ -f out ]] && print yes \
			 || print no)",
			"st=1 exists=no\n",
			"zsh:1: no such builtin: echo\n",
			0,
		),
		(
			"disable echo; builtin echo nope 2>/dev/null; print st=$?",
			"st=1\n",
			"zsh:1: no such builtin: echo\n",
			0,
		),
		(
			"builtin zz_nosuch > out; print st=$? exists=$([[ -f out ]] && print yes || print no)",
			"st=1 exists=no\n",
			"zsh:1: no such builtin: zz_nosuch\n",
			0,
		),
		(
			"builtin builtin zz_nosuch 2>/dev/null; print st=$?",
			"st=1\n",
			"zsh:1: no such builtin: zz_nosuch\n",
			0,
		),
		(
			"disable echo; X=1 builtin echo nope > out; print st=$? exists=$([[ -f out ]] && print \
			 yes || print no)",
			"st=1 exists=no\n",
			"zsh:1: no such builtin: echo\n",
			0,
		),
		(
			"f() { print fn; }; builtin f > out; print st=$? exists=$([[ -f out ]] && print yes || \
			 print no)",
			"st=1 exists=no\n",
			"zsh:1: no such builtin: f\n",
			0,
		),
		("umask 0; builtin print ok > outg; print st=$? $(<outg)", "st=0 ok\n", "", 0),
		(
			"disable echo; builtin echo nope 2>/dev/null || print failed; print end",
			"failed\nend\n",
			"zsh:1: no such builtin: echo\n",
			0,
		),
		(
			"disable echo; builtin echo $(print sub >&2) > out; print st=$? exists=$([[ -f out ]] && \
			 print yes || print no)",
			"st=1 exists=no\n",
			"sub\nzsh:1: no such builtin: echo\n",
			0,
		),
		(
			"noglob builtin zz_nosuch > out; print st=$? exists=$([[ -f out ]] && print yes || print \
			 no)",
			"st=1 exists=no\n",
			"zsh:1: no such builtin: zz_nosuch\n",
			0,
		),
		(
			"umask 0; builtin() { print fn-builtin; }; builtin zz_nosuch > outk; print st=$?",
			"st=0\n",
			"",
			0,
		),
	] {
		assert_eq!(zsh(src), (out.to_owned(), err.to_owned(), st), "{src}");
	}
}

/// `dis_builtins` is read-only; the tables are still there after `zmodload -u
/// zsh/parameter`; `unset` of an alias table element before the module loads is
/// the range error of its stub (a scalar) and leaves the alias. An empty value
/// changes no zsh/parameter table, and `+=` sets each pair through the
/// element's setter.
#[test]
fn the_tables_are_zsh_parameter_specials() {
	for (src, out, err, st) in [
		("dis_builtins[foo]=1; print st=$?", "", "zsh:1: read-only variable: dis_builtins\n", 1),
		("zmodload -u zsh/parameter; print -r -- ${+dis_builtins} ${+reswords}", "1 1\n", "", 0),
		(
			"alias a=b; unset 'aliases[a]'; print -r -- ${+aliases[a]}; alias a",
			"1\na=b\n",
			"zsh:1: aliases: assignment to invalid subscript range\n",
			0,
		),
		(
			"zmodload zsh/parameter; hash -d zz=/tmp; nameddirs=(); print ${+nameddirs[zz]}",
			"1\n",
			"",
			0,
		),
		(
			"zmodload zsh/parameter; hash -d zz=/tmp; nameddirs+=(yy /tmp); print -r -- \
			 ${(k)nameddirs}x",
			"x\n",
			"",
			0,
		),
		(
			"zmodload zsh/parameter; options+=(extendedglob on); print $options[extendedglob]",
			"on\n",
			"",
			0,
		),
		("zmodload zsh/parameter; commands=(); print st=$?", "st=0\n", "", 0),
	] {
		assert_eq!(zsh(src), (out.to_owned(), err.to_owned(), st), "{src}");
	}
}

/// zsh `bin_unset` for `NAME[SUB]`: an association unsets the element's own
/// node (read-only under its own name in a read-only special table), its key
/// the text between the brackets as it stands; `options`, `commands` and
/// `nameddirs` run the element's unset function. A scalar or an array empties
/// the range `getindex` picks, an empty range is `assignment to invalid
/// subscript range`, and an error of one operand leaves the others unset.
/// Under `restricted` a restricted parameter is `unset: NAME: restricted`.
#[test]
fn unset_of_an_element_follows_bin_unset() {
	for (src, out, err, st) in [
		(
			"alias a=b; unset 'aliases[a]'; print st=$?",
			"st=1\n",
			"zsh:1: aliases: assignment to invalid subscript range\n",
			0,
		),
		(
			"alias a=b; unset 'aliases[a]' && print ok; print after",
			"after\n",
			"zsh:1: aliases: assignment to invalid subscript range\n",
			0,
		),
		(
			"alias a=b; { unset 'aliases[a]'; print in:$? }; print after:$?",
			"in:1\nafter:0\n",
			"zsh:1: aliases: assignment to invalid subscript range\n",
			0,
		),
		(
			"hash -d nd=/tmp; unset 'nameddirs[nd]'; print st=$? ${+nameddirs[nd]}",
			"st=1 1\n",
			"zsh:1: nameddirs: assignment to invalid subscript range\n",
			0,
		),
		(
			"unset 'options[xtrace]'; print st=$? $options[xtrace]",
			"st=1 off\n",
			"zsh:1: options: assignment to invalid subscript range\n",
			0,
		),
		(
			"alias -g G=g; unset 'galiases[G]'; print st=$? ${+galiases[G]}",
			"st=1 1\n",
			"zsh:1: galiases: assignment to invalid subscript range\n",
			0,
		),
		(
			"unset 'builtins[echo]'; print st=$? ${+builtins[echo]}",
			"st=1 1\n",
			"zsh:1: builtins: assignment to invalid subscript range\n",
			0,
		),
		(
			"unset 'dis_builtins[echo]'; print st=$?",
			"st=1\n",
			"zsh:1: dis_builtins: assignment to invalid subscript range\n",
			0,
		),
		(
			"f() { :; }; unset 'functions_source[f]'; print st=$?",
			"st=1\n",
			"zsh:1: functions_source: assignment to invalid subscript range\n",
			0,
		),
		(
			"alias a=b; unset 'aliases[nosuch]'; print st=$?",
			"st=1\n",
			"zsh:1: aliases: assignment to invalid subscript range\n",
			0,
		),
		(
			": $aliases; alias a=b; unset 'aliases[a]'; print st=$? ${+aliases[a]}; alias",
			"st=0 0\nrun-help=man\nwhich-command=whence\n",
			"",
			0,
		),
		(
			": $galiases; alias -g G=g; unset 'galiases[G]'; print st=$? ${+galiases[G]}",
			"st=0 0\n",
			"",
			0,
		),
		(
			": $builtins; unset 'builtins[echo]'; print st=$? ${+builtins[echo]}",
			"",
			"zsh:1: read-only variable: echo\n",
			0,
		),
		(
			": $dis_builtins; unset 'dis_builtins[echo]'; print st=$?",
			"",
			"zsh:1: read-only variable: echo\n",
			0,
		),
		(
			": $functions; f() { :; }; unset 'functions[f]'; print st=$? ${+functions[f]}",
			"st=0 0\n",
			"",
			0,
		),
		(": $aliases; alias a=b; unset 'aliases[nosuch]'; print st=$?", "st=0\n", "", 0),
		(": $options; unset 'options[xtrace]'; print st=$? $options[xtrace]", "st=0 off\n", "", 0),
		(
			": $functions_source; f() { :; }; unset 'functions_source[f]'; print st=$?",
			"",
			"zsh:1: read-only variable: f\n",
			0,
		),
		(
			": $aliases; alias a=b; disable -a a; unset 'dis_aliases[a]'; print st=$? \
			 ${+dis_aliases[a]}",
			"st=1 1\n",
			"zsh:1: dis_aliases: assignment to invalid subscript range\n",
			0,
		),
		(
			"zmodload zsh/parameter; alias a=b; unset 'aliases[a]'; print st=$? ${+aliases[a]}",
			"st=0 0\n",
			"",
			0,
		),
		("unset 'aliases[2,3]'; print st=$?", "st=0\n", "", 0),
		("x=1; unset 'aliases[x]'; print st=$?", "st=0\n", "", 0),
		("unset 'aliases[-1]'; print st=$?", "st=0\n", "", 0),
		(
			"unset 'aliases[a]' 'galiases[b]'; print st=$?",
			"st=1\n",
			"zsh:1: aliases: assignment to invalid subscript range\nzsh:1: galiases: assignment to \
			 invalid subscript range\n",
			0,
		),
		("setopt ksharrays; unset 'aliases[a]'; print st=$?", "st=0\n", "", 0),
		("unset 'dirstack[1]'; print st=$?", "st=0\n", "", 0),
		(
			"readonly -a arr=(1 2); unset 'arr[1]'; print st=$?",
			"st=1\n",
			"zsh:1: read-only variable: arr\n",
			0,
		),
		(
			"typeset -r x=abc; unset 'x[1]'; print st=$?",
			"st=1\n",
			"zsh:1: read-only variable: x\n",
			0,
		),
		("x=abc; unset 'x[2]'; print st=$? $x", "st=0 ac\n", "", 0),
		("readonly y=1; unset y; print st=$?", "", "zsh:1: read-only variable: y\n", 1),
		("typeset -rA h=(a 1); unset 'h[a]'; print st=$?", "st=0\n", "", 0),
		("readonly y=1; unset y z; print st=$?", "", "zsh:1: read-only variable: y\n", 1),
		(
			"x=abc; unset 'x[0]'; print st=$? $x",
			"st=1 abc\n",
			"zsh:1: x: assignment to invalid subscript range\n",
			0,
		),
		(
			"arr=(1 2); unset 'arr[0]'; print st=$? $arr",
			"st=1 1 2\n",
			"zsh:1: arr: assignment to invalid subscript range\n",
			0,
		),
		(
			"readonly -a arr=(1 2); unset 'arr[1]' q; print st=$?",
			"st=1\n",
			"zsh:1: read-only variable: arr\n",
			0,
		),
		(
			": $builtins; unset 'builtins[echo]' 'aliases[a]'; print st=$?",
			"st=1\n",
			"zsh:1: read-only variable: echo\nzsh:1: aliases: assignment to invalid subscript range\n",
			0,
		),
		(
			": $builtins; { unset 'builtins[echo]' } always { print st=$? }",
			"st=0\n",
			"zsh:1: read-only variable: echo\n",
			1,
		),
		("typeset -rA h=(a 1 b 2); unset 'h[a]'; print st=$? ${(k)h}", "st=0 b\n", "", 0),
		(
			"integer i=3; unset 'i[1]'; print st=$?",
			"",
			"zsh:unset:1: i: invalid element for unset\n",
			1,
		),
		("arr=(1 2); unset 'arr[5]'; print st=$? ${#arr}", "st=0 2\n", "", 0),
		("typeset -A h=('a*' 1 ab 2); unset 'h[a*]'; print ${(ko)h}", "ab\n", "", 0),
		("unset 'nosuch[1]'; print st=$?", "st=0\n", "", 0),
		("x=abc; unset 'x[-1]'; print st=$? $x", "st=0 ab\n", "", 0),
		("arr=(a b c); unset 'arr[-1]'; print $arr ${#arr}", "a b 3\n", "", 0),
		("arr=(a b c); unset 'arr[2,3]'; print $arr ${#arr}", "a 2\n", "", 0),
		("x=abc; unset 'x[1,2]'; print $x", "c\n", "", 0),
		(
			"zmodload zsh/parameter; f() { :; }; disable -f f; unset 'functions[f]'; print \
			 ${+dis_functions[f]} ${+functions[f]}",
			"1 0\n",
			"",
			0,
		),
		(
			"zmodload zsh/parameter; f() { :; }; disable -f f; unset 'dis_functions[f]'; print st=$? \
			 ${+dis_functions[f]}; enable -f f; print en=$?",
			"st=0 0\nen=1\n",
			"zsh:enable:1: no such hash table element: f\n",
			0,
		),
		(
			"zmodload zsh/parameter; alias -g G=g; unset 'aliases[G]'; print ${+galiases[G]}",
			"1\n",
			"",
			0,
		),
		(
			"zmodload zsh/parameter; alias a=b; disable -a a; unset 'dis_aliases[a]'; print st=$? \
			 ${+dis_aliases[a]} ${+aliases[a]}; alias",
			"st=0 0 0\nrun-help=man\nwhich-command=whence\n",
			"",
			0,
		),
		(
			"zmodload zsh/parameter; unset 'builtins[echo]'; print after",
			"",
			"zsh:1: read-only variable: echo\n",
			0,
		),
		(
			"zmodload zsh/parameter; unset 'userdirs[root]'; print after",
			"",
			"zsh:1: read-only variable: root\n",
			0,
		),
		(
			"zmodload zsh/parameter; unset 'modules[zsh/parameter]'; print after",
			"",
			"zsh:1: read-only variable: zsh/parameter\n",
			0,
		),
		(
			"zmodload zsh/parameter; unset 'parameters[PATH]'; print after",
			"",
			"zsh:1: read-only variable: PATH\n",
			0,
		),
		(
			"zmodload zsh/parameter; f() { :; }; unset 'functions[f]'; print st=$? ${+functions[f]}",
			"st=0 0\n",
			"",
			0,
		),
		(
			"zmodload zsh/parameter; alias a=b; unset 'galiases[a]'; print st=$? ${+aliases[a]}",
			"st=0 1\n",
			"",
			0,
		),
		(
			"zmodload zsh/parameter; f() { :; }; unset 'functions_source[f]' 'x[1]'; print after $?",
			"",
			"zsh:1: read-only variable: f\n",
			0,
		),
		("x=abc; unset 'x[5]'; print st=$? $x", "st=0 abc\n", "", 0),
		("readonly -A h=(a 1); h[b]=2; print st=$?", "", "zsh:1: read-only variable: h\n", 1),
		("unset 'a-b'; print st=$?", "", "zsh:unset:1: a-b: invalid parameter name\n", 1),
		("unset 'a[1'; print st=$?", "", "zsh:unset:1: a[1: invalid parameter name\n", 1),
		("unset 'a-b' 'x[1]'; print st=$?", "", "zsh:unset:1: a-b: invalid parameter name\n", 1),
		("unset 'a-b' 'c-d'; print st=$?", "", "zsh:unset:1: a-b: invalid parameter name\n", 1),
		("unset 'a-b' 'c-d' 'e[1'; print st=$?", "", "zsh:unset:1: a-b: invalid parameter name\n", 1),
		(
			"integer i; unset 'a-b' 'i[1]'; print st=$?",
			"",
			"zsh:unset:1: a-b: invalid parameter name\n",
			1,
		),
		(
			"integer i; unset 'i[1]' 'a-b'; print st=$?",
			"",
			"zsh:unset:1: i: invalid element for unset\n",
			1,
		),
		(
			"x=abc; unset 'a-b' 'x[1]' 'x[1]'; print st=$? $x",
			"st=0 c\n",
			"zsh:unset:1: a-b: invalid parameter name\n",
			0,
		),
		(
			"integer i; x=abc; unset 'i[1]' 'x[1]'; print st=$? $x",
			"st=0 bc\n",
			"zsh:unset:1: i: invalid element for unset\n",
			0,
		),
		(
			"zmodload zsh/parameter; setopt extendedglob; unset 'options[extendedglob]'; print \
			 ${options[extendedglob]}",
			"off\n",
			"",
			0,
		),
		(
			"zmodload zsh/parameter; setopt noglob; unset 'options[noglob]'; print $options[glob]",
			"on\n",
			"",
			0,
		),
		("zmodload zsh/parameter; unset 'options[nosuch]'; print st=$?", "st=0\n", "", 0),
		(
			"zmodload zsh/parameter; hash zz_review=/bin/true; unset 'commands[zz_review]'; print \
			 after:$? ${+commands[zz_review]}",
			"after:0 0\n",
			"",
			0,
		),
		(
			"zmodload zsh/parameter; hash -d zz=/tmp; unset 'nameddirs[zz]'; print ${+nameddirs[zz]}",
			"0\n",
			"",
			0,
		),
		(
			"zmodload zsh/parameter; setopt extendedglob; unset 'options[EXTENDED_GLOB]'; print \
			 $options[extendedglob]",
			"off\n",
			"",
			0,
		),
		(
			"zmodload zsh/parameter; setopt restricted; unset 'options[restricted]'; print st=$? \
			 $options[restricted]",
			"st=0 on\n",
			"zsh:1: can't change option: restricted\n",
			0,
		),
		(
			"zmodload zsh/parameter; setopt extendedglob; unset 'options[extendedglob]' \
			 'options[nosuch]'; print st=$? $options[extendedglob]",
			"st=0 off\n",
			"",
			0,
		),
		(
			"setopt extendedglob; unset 'options[extendedglob]'; print st=$? ${options[extendedglob]}",
			"st=1 on\n",
			"zsh:1: options: assignment to invalid subscript range\n",
			0,
		),
		(
			"typeset -A h=(a A 'a][2' B); unset 'h[a][2]'; print ${+h[a]}:${+h[a\\]\\[2]}",
			"1:0\n",
			"",
			0,
		),
		("typeset -A h=('a\\]' X 'a]' Y); unset 'h[a\\]]'; print -r -- ${(kqq)h}", "'a]'\n", "", 0),
		("typeset -A h=('*' 1 a 2); unset 'h[*]'; print -r -- ${(k)h}", "a\n", "", 0),
		("typeset -A h=('(a)' 1 a 2); unset 'h[(a)]'; print -r -- ${(k)h}", "a\n", "", 0),
		("typeset -A h=('$x' 1 a 2); x=a; unset 'h[$x]'; print -r -- ${(k)h}", "a\n", "", 0),
		("typeset -A h=('@' 1 a 2); unset 'h[@]'; print -r -- ${(k)h}", "a\n", "", 0),
		("typeset -A h=('a b' 1 a 2); unset 'h[a b]'; print -r -- ${(k)h}", "a\n", "", 0),
		(
			"zmodload zsh/parameter; alias 'a][2=x' a=y; unset 'aliases[a][2]'; print ${+aliases[a]}",
			"1\n",
			"",
			0,
		),
		("setopt restricted; unset 'PATH[1]'; print after", "", "zsh:unset:1: PATH: restricted\n", 1),
		("setopt restricted; unset PATH; print after", "", "zsh:unset:1: PATH: restricted\n", 1),
		("setopt restricted; unset 'path[1]'; print after", "", "zsh:unset:1: path: restricted\n", 1),
		(
			"x=1 y=2; setopt restricted; { unset x PATH y } always { print x=${+x} y=${+y} }",
			"x=0 y=0\n",
			"zsh:unset:1: PATH: restricted\n",
			1,
		),
		("setopt restricted; unset -m 'PAT*'; print st=$? ${+PATH}", "st=1 1\n", "", 0),
		(
			"setopt restricted; unset HISTFILE; print after",
			"",
			"zsh:unset:1: HISTFILE: restricted\n",
			1,
		),
		(
			"setopt restricted; unset LD_PRELOAD; print after",
			"",
			"zsh:unset:1: LD_PRELOAD: restricted\n",
			1,
		),
		(
			"setopt restricted; unset 'x-y' PATH; print after",
			"",
			"zsh:unset:1: x-y: invalid parameter name\n",
			1,
		),
		(
			"setopt restricted; unset 'PATH[1]' 'a-b'; print after",
			"",
			"zsh:unset:1: PATH: restricted\n",
			1,
		),
	] {
		assert_eq!(zsh(src), (out.to_owned(), err.to_owned(), st), "{src}");
	}
}

/// zsh `restrictparam`: `setopt restricted` gives the binding of each
/// restricted parameter it finds the `PM_RESTRICTED` flag (and
/// `PM_SPECIAL`), so an outer binding a local hid stays free once the local
/// goes, and a name with no binding gets one that is unset. A prefix
/// assignment to a restricted parameter before an external command is
/// refused (`zsh_restricted_external`).
#[test]
fn restricted_marks_the_binding_it_finds() {
	for (src, out, err, st) in [
		(
			"typeset HISTFILE=outer; f() { local HISTFILE=inner; setopt restricted; }; f; \
			 HISTFILE=new; print st=$? $HISTFILE",
			"st=0 new\n",
			"",
			0,
		),
		(
			"setopt restricted; unset HISTFILE; print st=$?",
			"",
			"zsh:unset:1: HISTFILE: restricted\n",
			1,
		),
		("setopt restricted; unset SHELL; print st=$?", "", "zsh:unset:1: SHELL: restricted\n", 1),
		(
			"typeset SHELL=outer; f() { local SHELL=inner; setopt restricted; }; f; unset SHELL; \
			 print st=$? ${+SHELL}",
			"st=0 0\n",
			"",
			0,
		),
		(
			"f() { local PATH=/bin; setopt restricted; }; f; unset PATH; print st=$?",
			"",
			"zsh:unset:1: PATH: restricted\n",
			1,
		),
		(
			"f() { setopt restricted; }; f; unset HISTFILE; print st=$?",
			"",
			"zsh:unset:1: HISTFILE: restricted\n",
			1,
		),
		(
			"typeset HISTFILE=outer; f() { local HISTFILE=inner; setopt restricted; }; f; unset \
			 HISTFILE; print st=$? ${+HISTFILE}",
			"st=0 0\n",
			"",
			0,
		),
		(
			"typeset HISTFILE=outer; f() { local HISTFILE=inner; setopt restricted; }; f; unset -m \
			 HISTFILE; print st=$? ${+HISTFILE}",
			"st=0 0\n",
			"",
			0,
		),
		("setopt restricted; print ${(t)SHELL}:${(t)HISTFILE}:${+HISTFILE}", "::0\n", "", 0),
		(
			"export SHELL=/bin/sh; setopt restricted; typeset -p SHELL; print ${(t)SHELL}",
			"export SHELL=/bin/sh\nscalar-export-special\n",
			"",
			0,
		),
		(
			"setopt restricted; f() { local -h PATH=/x; print $PATH; }; f; print st=$?",
			"/x\nst=0\n",
			"",
			0,
		),
		(
			"setopt restricted; HISTFILE=x /bin/true; print st=$?",
			"st=1\n",
			"zsh:1: HISTFILE: restricted\n",
			0,
		),
		(
			"HISTFILE=out; f() { local HISTFILE=in; setopt restricted; }; f; HISTFILE=x /bin/true; \
			 print st=$? $HISTFILE",
			"st=1 out\n",
			"zsh:1: /bin/true: restricted\n",
			0,
		),
		("setopt restricted; typeset -m HISTFILE; print st=$?", "st=0\n", "", 0),
		(
			"setopt restricted; (unset HISTFILE; print st=$?); print out=$?",
			"out=1\n",
			"zsh:unset:1: HISTFILE: restricted\n",
			0,
		),
		("setopt restricted; HISTFILE=x; print st=$?", "", "zsh:1: HISTFILE: restricted\n", 1),
		("setopt restricted; print ${+SHELL} ${+LD_PRELOAD} ${+HISTFILE}", "0 0 0\n", "", 0),
		(
			"zmodload zsh/parameter; options[restricted]=on; unset HISTFILE; print st=$?",
			"",
			"zsh:unset:1: HISTFILE: restricted\n",
			1,
		),
		(
			"zmodload zsh/parameter; options=(restricted on); unset HISTFILE; print st=$?",
			"",
			"zsh:unset:1: HISTFILE: restricted\n",
			1,
		),
	] {
		assert_eq!(zsh(src), (out.to_owned(), err.to_owned(), st), "{src}");
	}
}

/// zsh `typeset_single` under `restricted`: a restricted parameter is
/// `NAME: restricted` and the rest of the command is dropped, the status
/// as it was; `local -h` makes a new, free parameter. `typeset -m` passes
/// over a restricted parameter.
#[test]
fn typeset_of_a_restricted_parameter_is_refused() {
	for (src, out, err, st) in [
		(
			"setopt restricted; f() { local HISTFILE=x; print in; }; f; print st=$?",
			"",
			"f:local: HISTFILE: restricted\n",
			0,
		),
		(
			"setopt restricted; typeset HISTFILE=x; print st=$?",
			"",
			"zsh:typeset:1: HISTFILE: restricted\n",
			0,
		),
		(
			"setopt restricted; typeset PATH=/x; print st=$?",
			"",
			"zsh:typeset:1: PATH: restricted\n",
			0,
		),
		(
			"setopt restricted; f() { local PATH; print in; }; f; print st=$?",
			"",
			"f:local: PATH: restricted\n",
			0,
		),
		(
			"setopt restricted; typeset -i HISTFILE; print st=$?",
			"",
			"zsh:typeset:1: HISTFILE: can't change type of a special parameter\n",
			1,
		),
		(
			"setopt restricted; f() { local HISTFILE; print in; }; f; print st=$?",
			"",
			"f:local: HISTFILE: restricted\n",
			0,
		),
		(
			"setopt restricted; typeset -h HISTFILE=x; print st=$?",
			"",
			"zsh:typeset:1: HISTFILE: restricted\n",
			0,
		),
		(
			"setopt restricted; readonly HISTFILE; print st=$?",
			"",
			"zsh:readonly:1: HISTFILE: restricted\n",
			0,
		),
		(
			"setopt restricted; export LD_PRELOAD=x; print st=$?",
			"",
			"zsh:export:1: LD_PRELOAD: restricted\n",
			0,
		),
		("HISTFILE=x; setopt restricted; typeset -m HISTFILE; print st=$?", "st=0\n", "", 0),
		(
			"HISTFILE=x; setopt restricted; typeset -r -m HISTFILE; print st=$? ${(t)HISTFILE}",
			"st=0 scalar-special\n",
			"",
			0,
		),
		("HISTFILE=x; setopt restricted; typeset -m 'HISTF*'; print st=$?", "st=0\n", "", 0),
	] {
		assert_eq!(zsh(src), (out.to_owned(), err.to_owned(), st), "{src}");
	}
}

/// zsh `emulate` sets each option as it reads it (`dosetopt`):
/// `restricted` cannot go off (`can't change option`), and coming on it
/// restricts the parameters at once, with `-L` too; `-c` restores the
/// options after the command.
#[test]
fn emulate_cannot_turn_restricted_off() {
	for (src, out, err, st) in [
		(
			"setopt restricted; emulate zsh +o restricted; print $options[restricted]",
			"on\n",
			"zsh:emulate:1: can't change option: restricted\n",
			0,
		),
		(
			"emulate zsh -o restricted; unset HISTFILE; print st=$?",
			"",
			"zsh:unset:1: HISTFILE: restricted\n",
			1,
		),
		("setopt restricted; emulate -R zsh; print $options[restricted]", "on\n", "", 0),
		(
			"setopt restricted; emulate zsh +o restricted -c 'print in $options[restricted]'; print \
			 $options[restricted]",
			"in on\non\n",
			"zsh:emulate:1: can't change option: restricted\n",
			0,
		),
		(
			"setopt restricted; emulate -L zsh +o restricted; print $options[restricted]",
			"on\n",
			"zsh:emulate:1: can't change option: restricted\n",
			0,
		),
		(
			"f() { emulate -L zsh -o restricted; }; f; print $options[restricted]; unset HISTFILE; \
			 print st=$?",
			"on\n",
			"zsh:unset:1: HISTFILE: restricted\n",
			1,
		),
		(
			"emulate zsh -o restricted -c 'print in'; print $options[restricted]; unset SHELL; print \
			 st=$?",
			"in\noff\nst=0\n",
			"",
			0,
		),
	] {
		assert_eq!(zsh(src), (out.to_owned(), err.to_owned(), st), "{src}");
	}
}

/// zsh `disable -f TRAPNAL` drops the trap (`removetrapnode` via
/// `disablehashnode`); `enable -f` sets the function again as the trap.
/// A function `dis_functions` defines is no trap; `enable -f` of it then
/// leaves the signal caught with nothing to run. `unfunction` of a trap name
/// with no live function unsets the trap and reports it missing.
#[test]
fn a_disabled_trap_function_is_no_trap() {
	for (src, out, err, st) in [
		("TRAPUSR1() { print got }; disable -f TRAPUSR1; kill -USR1 $$; print after", "", "", 138),
		(
			"zmodload zsh/parameter; dis_functions[TRAPUSR1]='print got'; kill -USR1 $$; print after",
			"after\n",
			"",
			0,
		),
		(
			"TRAPUSR1() { print got }; disable -f TRAPUSR1; enable -f TRAPUSR1; kill -USR1 $$; print \
			 after",
			"got\nafter\n",
			"",
			0,
		),
		(
			"zmodload zsh/parameter; dis_functions[TRAPUSR1]='print got'; enable -f TRAPUSR1; kill \
			 -USR1 $$; print after ${+functions[TRAPUSR1]}",
			"after 0\n",
			"",
			0,
		),
		("TRAPEXIT() { print got }; disable -f TRAPEXIT; print after", "after\n", "", 0),
		(
			"zmodload zsh/parameter; trap 'print old' USR1; dis_functions[TRAPUSR1]='print new'; \
			 kill -USR1 $$; print after",
			"after\n",
			"",
			0,
		),
		(
			"zmodload zsh/parameter; dis_functions[TRAPEXIT]='print new'; print \
			 ${+dis_functions[TRAPEXIT]}; trap",
			"1\n",
			"",
			0,
		),
		(
			"TRAPUSR1() { print got }; enable -f TRAPUSR1; kill -USR1 $$; print after \
			 ${+functions[TRAPUSR1]}",
			"after 0\n",
			"",
			0,
		),
		(
			"TRAPUSR1() { print got }; disable -f TRAPUSR1; trap; print ${+dis_functions[TRAPUSR1]}",
			"1\n",
			"",
			0,
		),
		(
			"TRAPUSR1() { print got }; disable -f TRAPUSR1; trap 'print txt' USR1; enable -f \
			 TRAPUSR1; kill -USR1 $$; print after",
			"got\nafter\n",
			"",
			0,
		),
		(
			"TRAPUSR1() { print got }; disable -f TRAPUSR1; disable -f TRAPUSR1; enable -f TRAPUSR1; \
			 kill -USR1 $$; print after",
			"got\nafter\n",
			"",
			0,
		),
		(
			"TRAPUSR1() { print got }; f() { setopt localtraps; disable -f TRAPUSR1; }; f; kill \
			 -USR1 $$; print after ${+dis_functions[TRAPUSR1]}",
			"",
			"",
			138,
		),
		(
			"TRAPUSR1() { print got }; disable -m -f 'TRAPUSR*'; kill -USR1 $$; print after",
			"",
			"",
			138,
		),
		(
			"TRAPEXIT() { print got }; enable -f TRAPEXIT; print after ${+functions[TRAPEXIT]}",
			"after 0\n",
			"",
			0,
		),
		(
			"zmodload zsh/parameter; dis_functions[TRAPUSR1]='print new'; enable -f TRAPUSR1; trap \
			 'print x' USR1; kill -USR1 $$; print after",
			"x\nafter\n",
			"",
			0,
		),
		(
			"TRAPUSR1() { print got }; disable -f TRAPUSR1; functions -t; print ${(k)dis_functions}; \
			 TRAPUSR1() { print again }; kill -USR1 $$; print after",
			"TRAPUSR1\n",
			"",
			138,
		),
		("TRAPZERR() { print zerr }; disable -f TRAPZERR; false; print after", "after\n", "", 0),
		(
			"TRAPUSR1() { print got }; disable -f TRAPUSR1; enable -f TRAPUSR1; kill -USR1 $$; print \
			 after; trap",
			"got\nafter\nTRAPUSR1 () {\n\tprint got\n}\n",
			"",
			0,
		),
		(
			"zmodload zsh/parameter; dis_functions[TRAPUSR1]='print new'; enable -f TRAPUSR1; (kill \
			 -USR1 $$; print sub); print st=$?",
			"sub\nst=0\n",
			"",
			0,
		),
		(
			"TRAPUSR1() { print got }; disable -f TRAPUSR1; unfunction TRAPUSR1; print st=$? \
			 ${+dis_functions[TRAPUSR1]} ${+functions[TRAPUSR1]}",
			"st=1 1 0\n",
			"zsh:unfunction:1: no such hash table element: TRAPUSR1\n",
			0,
		),
		(
			"TRAPUSR1() { print got }; disable -f TRAPUSR1; functions[TRAPUSR1]='print new'; kill \
			 -USR1 $$; print after",
			"new\nafter\n",
			"",
			0,
		),
		(
			"TRAPUSR1() { print got }; disable -f TRAPUSR1; TRAPUSR1() { print again }; enable -f \
			 TRAPUSR1; kill -USR1 $$; print after",
			"again\nafter\n",
			"",
			0,
		),
		(
			"TRAPUSR1() { print got }; disable -f TRAPUSR1; TRAPUSR1() { print again }; print \
			 ${+functions[TRAPUSR1]} ${+dis_functions[TRAPUSR1]}; trap",
			"1 0\n",
			"",
			0,
		),
		(
			"TRAPUSR1() { print got }; disable -f TRAPUSR1; trap - USR1; print \
			 ${+dis_functions[TRAPUSR1]}",
			"1\n",
			"",
			0,
		),
		(
			"TRAPUSR1() { print got }; disable -f TRAPUSR1; trap 'print t' USR1; print \
			 ${+dis_functions[TRAPUSR1]}; kill -USR1 $$; print after",
			"1\nt\nafter\n",
			"",
			0,
		),
		(
			"zmodload zsh/parameter; dis_functions[TRAPUSR1]='print new'; enable -f TRAPUSR1; \
			 TRAPUSR1() { print again }; kill -USR1 $$; print after",
			"again\nafter\n",
			"",
			0,
		),
		(
			"zmodload zsh/parameter; dis_functions[TRAPUSR1]='print new'; enable -f TRAPUSR1; trap - \
			 USR1; kill -USR1 $$; print after",
			"",
			"",
			138,
		),
		(
			"TRAPUSR1() { print got }; disable -f TRAPUSR1; unfunction TRAPUSR1; TRAPUSR1() { print \
			 again }; kill -USR1 $$; print after",
			"",
			"zsh:unfunction:1: no such hash table element: TRAPUSR1\n",
			138,
		),
		(
			"TRAPUSR1() { print got }; disable -f TRAPUSR1; dis_functions[TRAPUSR1]='print d'; kill \
			 -USR1 $$; print after ${+dis_functions[TRAPUSR1]}",
			"after 1\n",
			"",
			0,
		),
		(
			"TRAPUSR1() { print got }; enable -f TRAPUSR1; TRAPUSR1() { print again }; kill -USR1 \
			 $$; print after",
			"again\nafter\n",
			"",
			0,
		),
		(
			"TRAPEXIT() { print got }; disable -f TRAPEXIT; TRAPEXIT() { print again }; print after",
			"after\n",
			"",
			0,
		),
		(
			"trap 'print t' USR1; unfunction TRAPUSR1; print st=$?; kill -USR1 $$; print after",
			"st=1\n",
			"zsh:unfunction:1: no such hash table element: TRAPUSR1\n",
			138,
		),
		(
			"trap 'print t' USR1; unset -f TRAPUSR1; print st=$?; kill -USR1 $$; print after",
			"st=1\n",
			"zsh:unset:1: no such hash table element: TRAPUSR1\n",
			138,
		),
		(
			"zmodload zsh/parameter; dis_functions[TRAPUSR1]='print new'; enable -f TRAPUSR1; \
			 unfunction TRAPUSR1; print st=$?; kill -USR1 $$; print after",
			"st=1\n",
			"zsh:unfunction:1: no such hash table element: TRAPUSR1\n",
			138,
		),
		(
			"TRAPUSR1() { print got }; disable -f TRAPUSR1; enable -m -f 'TRAPUSR*'; kill -USR1 $$; \
			 print after",
			"got\nafter\n",
			"",
			0,
		),
		(
			"TRAPUSR1() { print got }; f() { setopt localtraps; enable -f TRAPUSR1; }; f; kill -USR1 \
			 $$; print after ${+functions[TRAPUSR1]}",
			"got\nafter 1\n",
			"",
			0,
		),
		(
			"zmodload zsh/parameter; trap 'print old' EXIT; functions[TRAPEXIT]='print new'; :",
			"new\n",
			"",
			0,
		),
		("zmodload zsh/parameter; dis_functions[TRAPEXIT]='print new'; print body", "body\n", "", 0),
		(
			"zmodload zsh/parameter; trap 'print old' EXIT; dis_functions[TRAPEXIT]='print new'; \
			 print body",
			"body\n",
			"",
			0,
		),
		(
			"zmodload zsh/parameter; dis_functions[TRAPEXIT]='print new'; enable -f TRAPEXIT; print \
			 body",
			"body\n",
			"",
			0,
		),
		(
			"zmodload zsh/parameter; trap 'print old' INT; functions[TRAPINT]='print new'; trap",
			"TRAPINT () {\n\tprint new\n}\n",
			"",
			0,
		),
		(
			"zmodload zsh/parameter; f() { dis_functions[TRAPEXIT]='print new'; print in; }; f; \
			 print out",
			"in\nnew\nout\n",
			"",
			0,
		),
		(
			"f() { TRAPEXIT() { print new }; disable -f TRAPEXIT; print in; }; f; print out",
			"in\nout\n",
			"",
			0,
		),
		(
			"zmodload zsh/parameter; f() { dis_functions[TRAPEXIT]='print new'; print in; }; f; \
			 print out ${+dis_functions[TRAPEXIT]}",
			"in\nnew\nout 0\n",
			"",
			0,
		),
	] {
		assert_eq!(zsh(src), (out.to_owned(), err.to_owned(), st), "{src}");
	}
}

/// zsh/parameter `setfunction`: the value is parsed on its own with the
/// live aliases (`parse_string`), a parse error keeps the old function,
/// and the key is the function's name as it stands. `+=` assigns each
/// pair before the next one reads the table.
#[test]
fn a_function_table_value_is_parsed_as_zsh_does() {
	for (src, out, err, st) in [
		(
			"zmodload zsh/parameter; f() { print old; }; dis_functions[f]='if'; print \
			 ${+functions[f]}:${+dis_functions[f]}",
			"1:0\n",
			"zsh:1: parse error near `if'\nzsh:1: invalid function definition\n",
			0,
		),
		("zmodload zsh/parameter; functions+=([f]='print a # comment' [f]+=' b'); f", "a b\n", "", 0),
		(
			"zmodload zsh/parameter; options+=([nObeep]=on [beep]+=X); print st=$? $options[beep]",
			"st=0 off\n",
			"zsh:1: invalid value: offX\n",
			0,
		),
		("zmodload zsh/parameter; k='a b'; functions[$k]='print works'; \"$k\"", "works\n", "", 0),
		(
			"alias p='print expanded'\nzmodload zsh/parameter; functions[f]='p'; f",
			"expanded\n",
			"",
			0,
		),
		("zmodload zsh/parameter; functions[f]='print $LINENO'; f", "1\n", "", 0),
		("zmodload zsh/parameter; functions[f]=$'print a\\nprint $LINENO'; f", "a\n2\n", "", 0),
		(
			"zmodload zsh/parameter; functions[a\\$b]='print x'; 'a$b'; print st=$?",
			"x\nst=0\n",
			"",
			0,
		),
		("alias f='print ALIAS'\nzmodload zsh/parameter; functions[g]='f'; g", "ALIAS\n", "", 0),
		(
			"zmodload zsh/parameter; aliases+=([a]='print x' [a]+=' y'); a",
			"",
			"zsh:1: command not found: a\n",
			127,
		),
		(
			"zmodload zsh/parameter; hash -d d=/tmp; nameddirs+=([d]+=/x); print ${nameddirs[d]}",
			"\n",
			"",
			0,
		),
		(
			"zmodload zsh/parameter; functions[a\\$b]='print x'; 'a$b'; print st=$?",
			"x\nst=0\n",
			"",
			0,
		),
		(
			"zmodload zsh/parameter; functions[\"a'b\"]='print y'; \"a'b\"; print st=$?",
			"st=127\n",
			"zsh:1: command not found: a'b\n",
			0,
		),
		(
			"zmodload zsh/parameter\n\n\nfunctions[f]='}'\nprint st=$?",
			"st=0\n",
			"zsh:1: parse error near `}'\nzsh:4: invalid function definition\n",
			0,
		),
		(
			"zmodload zsh/parameter\n\nfunctions[f]=$'print a\\n\\n}'\nprint st=$?",
			"st=0\n",
			"zsh:3: parse error near `}'\nzsh:3: invalid function definition\n",
			0,
		),
		(
			"zmodload zsh/parameter\nf() {\n\nfunctions[g]='}'\n}\nf",
			"",
			"f:1: parse error near `}'\nf:2: invalid function definition\n",
			0,
		),
		(
			"zmodload zsh/parameter; functions[f]=$'print a\\nif'; print st=$?",
			"st=0\n",
			"zsh:2: parse error near `if'\nzsh:1: invalid function definition\n",
			0,
		),
		(
			"zmodload zsh/parameter; functions[f]='print a }'; f; print st=$?",
			"st=127\n",
			"zsh:1: parse error near `}'\nzsh:1: invalid function definition\nzsh:1: command not \
			 found: f\n",
			0,
		),
		(
			"zmodload zsh/parameter; functions[f]='}'; print st=$? ${+functions[f]}",
			"st=0 0\n",
			"zsh:1: parse error near `}'\nzsh:1: invalid function definition\n",
			0,
		),
		("zmodload zsh/parameter; functions[f]=''; print st=$? ${+functions[f]}", "st=0 1\n", "", 0),
		("zmodload zsh/parameter; functions[f]=' '; print st=$? ${+functions[f]}", "st=0 1\n", "", 0),
		(
			"zmodload zsh/parameter; functions[f]='# c'; print st=$? ${+functions[f]}; print -r -- \
			 \"[$functions[f]]\"",
			"st=0 1\n[\t]\n",
			"",
			0,
		),
		(
			"zmodload zsh/parameter; functions[f]='print a; }; print b'; print st=$? ${+functions[f]}",
			"st=0 0\n",
			"zsh:1: parse error near `}'\nzsh:1: invalid function definition\n",
			0,
		),
		(
			"zmodload zsh/parameter; functions[f]='print $1 $#'; f x y; print -r -- \"$functions[f]\"",
			"x 2\n\tprint $1 $#\n",
			"",
			0,
		),
		(
			"zmodload zsh/parameter; f() { print old; }; functions[f]='if'; print st=$? \
			 ${+functions[f]}; f",
			"st=0 1\nold\n",
			"zsh:1: parse error near `if'\nzsh:1: invalid function definition\n",
			0,
		),
		(
			"zmodload zsh/parameter; f() { print old; }; functions[f]='if true; then'; print st=$?; f",
			"st=0\nold\n",
			"zsh:1: parse error near `then'\nzsh:1: invalid function definition\n",
			0,
		),
		(
			"zmodload zsh/parameter; functions[f]='print a'$'\n''print b'; f; print -r -- \
			 \"$functions[f]\"",
			"a\nb\n\tprint a\n\tprint b\n",
			"",
			0,
		),
		(
			"zmodload zsh/parameter; k=';'; functions[$k]='print semi'; \\; ; print st=$?",
			"semi\nst=0\n",
			"",
			0,
		),
		(
			"zmodload zsh/parameter; functions[if]='print kw'; print ${+functions[if]}; \\if",
			"1\nkw\n",
			"",
			0,
		),
		(
			"alias p='print expanded'; zmodload zsh/parameter; functions[f]='p'; print -r -- \
			 \"$functions[f]\"",
			"\tprint expanded\n",
			"",
			0,
		),
		(
			"zmodload zsh/parameter; functions[f]='{ print a }'; f; print -r -- \"$functions[f]\"",
			"a\n\t{\n\t\tprint a\n\t}\n",
			"",
			0,
		),
	] {
		assert_eq!(zsh(src), (out.to_owned(), err.to_owned(), st), "{src}");
	}
}

/// zsh/parameter `setpmcommand` and `setpmcommands`: an element or the
/// whole table hashes commands, `restricted` refuses a path with a slash.
#[test]
fn the_commands_table_takes_assignments() {
	for (src, out, err, st) in [
		(
			"zmodload zsh/parameter; commands+=(zz /bin/true); print st=$? $commands[zz]",
			"st=0 /bin/true\n",
			"",
			0,
		),
		("zmodload zsh/parameter; commands+=(); print st=$?", "st=0\n", "", 0),
		(
			"zmodload zsh/parameter; setopt restricted; commands[zz]=/bin/true; print st=$? \
			 ${+commands[zz]}",
			"st=0 0\n",
			"zsh:1: restricted: /bin/true\n",
			0,
		),
		(
			"zmodload zsh/parameter; commands=(zz /bin/true); print st=$? $commands[zz]",
			"st=0 /bin/true\n",
			"",
			0,
		),
		(
			"zmodload zsh/parameter; hash yy=/bin/echo; commands=(zz /bin/true); print st=$? \
			 $commands[yy] $commands[zz]",
			"st=0 /bin/echo /bin/true\n",
			"",
			0,
		),
		(
			"zmodload zsh/parameter; setopt restricted; commands=(zz /bin/true); print st=$? \
			 $commands[zz]",
			"st=0 /bin/true\n",
			"",
			0,
		),
		(
			"zmodload zsh/parameter; commands[zz]=/bin/true; commands+=([zz]+=x); print $commands[zz]",
			"/bin/truex\n",
			"",
			0,
		),
	] {
		assert_eq!(zsh(src), (out.to_owned(), err.to_owned(), st), "{src}");
	}
}

/// zsh `execcmd_exec`: the precommand modifiers are read word by word,
/// a function shadows a leading one, and `builtin NAME` with no builtin
/// `NAME` fails before globbing, prefix assignments and redirections.
#[test]
fn the_builtin_precommand_is_looked_up_before_the_rest() {
	for (src, out, err, st) in [
		(
			"builtin noglob print QQQ* > out; print st=$? exists=$([[ -f out ]] && print yes || \
			 print no)",
			"st=0 exists=yes\n",
			"",
			0,
		),
		(
			"noglob() { print shadow; }; noglob builtin nosuch > out; print st=$? exists=$([[ -f out \
			 ]] && print yes || print no)",
			"st=0 exists=yes\n",
			"",
			0,
		),
		(
			"exec builtin zz_nosuch > out; print st=$? exists=$([[ -f out ]] && print yes || print \
			 no)",
			"st=1 exists=no\n",
			"zsh:1: no such builtin: zz_nosuch\n",
			0,
		),
		(
			"builtin > out; print st=$? exists=$([[ -f out ]] && print yes || print no)",
			"",
			"zsh:1: redirection with no command\n",
			1,
		),
		(
			"builtin zz_nosuch qq* > out; print st=$? exists=$([[ -f out ]] && print yes || print no)",
			"st=1 exists=no\n",
			"zsh:1: no such builtin: zz_nosuch\n",
			0,
		),
		(
			"ZZ=$(print assign >&2) builtin zz_nosuch > out; print st=$? exists=$([[ -f out ]] && \
			 print yes || print no)",
			"st=1 exists=no\n",
			"zsh:1: no such builtin: zz_nosuch\n",
			0,
		),
		("builtin - print hi; print st=$?", "hi\nst=0\n", "", 0),
		("builtin exec print hi; print not", "hi\n", "", 0),
		("builtin builtin print hi", "hi\n", "", 0),
		("builtin command print hi; print st=$?", "st=127\n", "zsh:1: command not found: print\n", 0),
		("noglob > out; print st=$?", "", "zsh:1: redirection with no command\n", 1),
		(
			"builtin noglob nosuch_zz; print st=$?",
			"st=127\n",
			"zsh:1: command not found: nosuch_zz\n",
			0,
		),
		("exec - builtin nosuch_zz; print st=$?", "st=1\n", "zsh:1: no such builtin: nosuch_zz\n", 0),
		(
			"builtin nosuch_zz $(print sub >&2); print st=$?",
			"st=1\n",
			"sub\nzsh:1: no such builtin: nosuch_zz\n",
			0,
		),
		("f() { print fn }; builtin f; print st=$?", "st=1\n", "zsh:1: no such builtin: f\n", 0),
		(
			"setopt noexec; builtin nosuch_zz; print st=$?",
			"",
			"zsh:1: no such builtin: nosuch_zz\n",
			1,
		),
		(
			"builtin nosuch_zz 2>/dev/null; print st=$?",
			"st=1\n",
			"zsh:1: no such builtin: nosuch_zz\n",
			0,
		),
		("exec builtin; print st=$?", "st=0\n", "", 0),
		(
			"nocorrect builtin nosuch_zz; print st=$?",
			"st=1\n",
			"zsh:1: no such builtin: nosuch_zz\n",
			0,
		),
		(
			"command builtin nosuch_zz; print st=$?",
			"st=127\n",
			"zsh:1: command not found: builtin\n",
			0,
		),
		("builtin nosuch_zz | true; print st=$?", "st=0\n", "zsh:1: no such builtin: nosuch_zz\n", 0),
		("X=1 builtin nosuch_zz; print st=$?", "st=1\n", "zsh:1: no such builtin: nosuch_zz\n", 0),
		("x=(a b); builtin $x; print st=$?", "st=1\n", "zsh:1: no such builtin: a\n", 0),
		("builtin '' ; print st=$?", "st=1\n", "zsh:1: no such builtin: \n", 0),
		("builtin noglob > out; print st=$?", "", "zsh:1: redirection with no command\n", 1),
		(
			"builtin nocorrect print x; print st=$?",
			"st=1\n",
			"zsh:1: no such builtin: nocorrect\n",
			0,
		),
		("command > out; print st=$?", "", "zsh:1: redirection with no command\n", 1),
		("builtin noglob; print st=$?", "st=0\n", "", 0),
		("X=1 builtin > out; print st=$? $X", "st=0 1\n", "", 0),
		("X=1 builtin; print st=$? $X", "st=0 1\n", "", 0),
		(
			"exec -c builtin nosuch_zz; print st=$?",
			"st=1\n",
			"zsh:1: no such builtin: nosuch_zz\n",
			0,
		),
		("builtin $(exit 3); print st=$?", "st=3\n", "", 0),
		(
			"noglob() { print fn $* }; noglob ech*; print st=$?",
			"",
			"zsh:1: no matches found: ech*\n",
			1,
		),
		("command noglob print x*; print st=$?", "st=1\n", "zsh:1: no matches found: x*\n", 0),
		(
			"print > zzq; builtin zz* > out; print st=$? exists=$([[ -f out ]] && print yes || print \
			 no)",
			"st=1 exists=no\n",
			"zsh:1: no such builtin: zzq\n",
			0,
		),
	] {
		assert_eq!(zsh(src), (out.to_owned(), err.to_owned(), st), "{src}");
	}
}

/// zsh `bin_unset` on zsh/parameter tables: no node is no error, a
/// warning while the error flag is set is not printed, `-m` counts a
/// read-only match, and the whole `options` table's setter reports an
/// unknown name as `can't change option`. A table whose module is not
/// loaded is a scalar stub: an element is the range error.
#[test]
fn unset_of_table_elements_keeps_zsh_errors() {
	for (src, out, err, st) in [
		(
			"zmodload zsh/parameter; unset 'modules[zz_no_such_module]'; print after:$?",
			"after:0\n",
			"",
			0,
		),
		(
			"zmodload zsh/parameter; setopt restricted; unset BAD-NAME 'options[restricted]'; print \
			 after",
			"",
			"zsh:unset:1: BAD-NAME: invalid parameter name\n",
			1,
		),
		(
			"setopt restricted; typeset -r abc=1; x=3; { unset -m 'abc' 'x' PATH } always { print \
			 st=$? ${+abc}:${+x}:${+PATH} }",
			"st=0 1:0:1\n",
			"zsh:1: read-only variable: abc\n",
			1,
		),
		(
			"zmodload zsh/parameter; options=(zzzz on extendedglob on); print st=$? \
			 $options[extendedglob]",
			"st=0 on\n",
			"zsh:1: can't change option: zzzz\n",
			0,
		),
		(
			"zmodload zsh/parameter; unset 'modules[zsh/parameter]'; print st=$?",
			"",
			"zsh:1: read-only variable: zsh/parameter\n",
			0,
		),
		(
			"zmodload zsh/parameter; options=(beep maybe); print st=$?",
			"st=0\n",
			"zsh:1: invalid value: maybe\n",
			0,
		),
		(
			"zmodload zsh/parameter; setopt restricted; options=(restricted off); print st=$?",
			"st=0\n",
			"zsh:1: can't change option: restricted\n",
			0,
		),
		(
			"zmodload zsh/parameter; options[zzzz]=on; print st=$?",
			"st=0\n",
			"zsh:1: no such option: zzzz\n",
			0,
		),
		("zmodload zsh/parameter; options=(nobeep on); print $options[beep]", "off\n", "", 0),
		("unset -m '[' ; print st=$?", "st=1\n", "zsh:unset:1: bad pattern : [\n", 0),
		("x=1; unset -m '[' 'x'; print st=$? ${+x}", "st=1 0\n", "zsh:unset:1: bad pattern : [\n", 0),
		(
			"typeset -r abc=1; unset -m abc '['; print st=$?",
			"",
			"zsh:1: read-only variable: abc\n",
			1,
		),
		(
			"unset 'functions[nosuch]'; print st=$?",
			"st=1\n",
			"zsh:1: functions: assignment to invalid subscript range\n",
			0,
		),
		("zmodload zsh/parameter; unset 'dis_functions[nosuch]'; print st=$?", "st=0\n", "", 0),
		(
			"f() { :; }; unset 'dis_functions[f]'; print st=$? ${+functions[f]}",
			"st=1 1\n",
			"zsh:1: dis_functions: assignment to invalid subscript range\n",
			0,
		),
		(
			"alias a=b; disable -a a; unset 'aliases[a]'; print st=$? ${+dis_aliases[a]}",
			"st=1 1\n",
			"zsh:1: aliases: assignment to invalid subscript range\n",
			0,
		),
		("typeset -A h; unset 'h[nosuch]'; print st=$?", "st=0\n", "", 0),
		(
			"TRAPUSR1() { print got }; disable -f TRAPUSR1; TRAPUSR1() { print again }; unset \
			 'functions[TRAPUSR1]'; print st=$? ${+functions[TRAPUSR1]}",
			"st=1 1\n",
			"zsh:1: functions: assignment to invalid subscript range\n",
			0,
		),
		(
			"unset 'commands[nosuch]'; print st=$?",
			"st=1\n",
			"zsh:1: commands: assignment to invalid subscript range\n",
			0,
		),
		(
			"TRAPUSR1() { print got }; disable -f TRAPUSR1; unset 'functions[TRAPUSR1]'; print st=$? \
			 ${+dis_functions[TRAPUSR1]}",
			"st=1 1\n",
			"zsh:1: functions: assignment to invalid subscript range\n",
			0,
		),
		(
			"f() { :; }; disable -f f; unset 'functions[f]'; print st=$? ${+dis_functions[f]}",
			"st=1 1\n",
			"zsh:1: functions: assignment to invalid subscript range\n",
			0,
		),
		(
			"trap 'print t' USR1; unset 'functions[TRAPUSR1]'; print st=$?; kill -USR1 $$; print \
			 after",
			"st=1\nt\nafter\n",
			"zsh:1: functions: assignment to invalid subscript range\n",
			0,
		),
	] {
		assert_eq!(zsh(src), (out.to_owned(), err.to_owned(), st), "{src}");
	}
}

/// `zsh -r`: a shell that starts `restricted` restricts its parameters
/// before the first command (`restrictparam` as the option comes on), so a
/// name with no binding is restricted too.
#[test]
fn a_shell_started_restricted_restricts_its_parameters() {
	use crate::{
		bash::{ModeId, Script, ShellInit},
		testkit::{FakeHost, Fault, Rig, fault::skeleton_init},
	};
	let run = |src: &str| {
		let init = ShellInit {
			mode: ModeId::Zsh,
			argv0: "zsh".into(),
			options: vec![("restricted".into(), true)],
			..skeleton_init(&[])
		};
		let mut rig = Rig::new(FakeHost::new(), init);
		let status = rig.run(Script::command(src.as_bytes().to_vec()), Fault::None);
		(
			String::from_utf8_lossy(&rig.host.stdout.bytes()).into_owned(),
			String::from_utf8_lossy(&rig.host.stderr.bytes()).into_owned(),
			status,
		)
	};
	for (src, out, err, st) in [
		("unset HISTFILE; print st=$?", "", "zsh:unset:1: HISTFILE: restricted\n", 1),
		("unset SHELL; print st=$?", "", "zsh:unset:1: SHELL: restricted\n", 1),
		("print ${+HISTFILE}; typeset -p HISTFILE; print st=$?", "0\nst=0\n", "", 0),
	] {
		assert_eq!(run(src), (out.to_owned(), err.to_owned(), st), "{src}");
	}
}

/// zsh `execcmd_exec` under `noexec` turned on while the shell runs: a
/// simple command is expanded and looked up, not run. A command with words,
/// or redirections alone, keeps `$?`; assignments alone or precommand
/// modifiers alone give 0. A compound command is not entered: it keeps `$?`
/// where the parser marked it complex (`execpline`), else 0 (`execsimple`:
/// `[[ ]]`, `(( ))`, an empty `case`, an anonymous function without
/// arguments, a function definition). A skipped command's redirections
/// open no file, and `time` prints no report.
#[test]
fn noexec_reads_commands_without_running_them() {
	for (src, out, err, st) in [
		(
			"setopt noexec; builtin nosuch_zz; print st=$?",
			"",
			"zsh:1: no such builtin: nosuch_zz\n",
			1,
		),
		("setopt noexec; builtin nosuch_zz; x=1", "", "zsh:1: no such builtin: nosuch_zz\n", 0),
		(
			"setopt noexec; builtin nosuch_zz; { print a }",
			"",
			"zsh:1: no such builtin: nosuch_zz\n",
			1,
		),
		(
			"setopt noexec; builtin nosuch_zz; print a | print b",
			"",
			"zsh:1: no such builtin: nosuch_zz\n",
			1,
		),
		("setopt noexec; builtin nosuch_zz; ! print a", "", "zsh:1: no such builtin: nosuch_zz\n", 0),
		(
			"setopt noexec; builtin nosuch_zz; nosuch_cmd_zz",
			"",
			"zsh:1: no such builtin: nosuch_zz\n",
			1,
		),
		("setopt noexec; builtin nosuch_zz && print y", "", "zsh:1: no such builtin: nosuch_zz\n", 1),
		(
			"setopt noexec; builtin nosuch_zz\nprint a\nprint b",
			"",
			"zsh:1: no such builtin: nosuch_zz\n",
			1,
		),
		(
			"setopt noexec; builtin nosuch_zz; if true; then print a; fi",
			"",
			"zsh:1: no such builtin: nosuch_zz\n",
			1,
		),
		(
			"setopt noexec; builtin nosuch_zz; f() { print a }",
			"",
			"zsh:1: no such builtin: nosuch_zz\n",
			0,
		),
		(
			"setopt noexec; builtin nosuch_zz; print $((1/0))",
			"",
			"zsh:1: no such builtin: nosuch_zz\n",
			1,
		),
		("setopt noexec; builtin nosuch_zz; (print a)", "", "zsh:1: no such builtin: nosuch_zz\n", 1),
		(
			"setopt noexec; builtin nosuch_zz; print a; builtin",
			"",
			"zsh:1: no such builtin: nosuch_zz\n",
			0,
		),
		(
			"setopt noexec; builtin nosuch_zz; x=1 print a",
			"",
			"zsh:1: no such builtin: nosuch_zz\n",
			1,
		),
		(
			"setopt noexec; builtin nosuch_zz; [[ -n x ]]",
			"",
			"zsh:1: no such builtin: nosuch_zz\n",
			0,
		),
		("setopt noexec; builtin nosuch_zz; ((1))", "", "zsh:1: no such builtin: nosuch_zz\n", 0),
		(
			"setopt noexec; builtin nosuch_zz; for i in 1; do :; done",
			"",
			"zsh:1: no such builtin: nosuch_zz\n",
			1,
		),
		(
			"setopt noexec; builtin nosuch_zz; case x in x) ;; esac",
			"",
			"zsh:1: no such builtin: nosuch_zz\n",
			0,
		),
		(
			"setopt noexec; builtin nosuch_zz; repeat 1 :",
			"",
			"zsh:1: no such builtin: nosuch_zz\n",
			1,
		),
		(
			"setopt noexec; builtin nosuch_zz; { :; } always { :; }",
			"",
			"zsh:1: no such builtin: nosuch_zz\n",
			1,
		),
		("setopt noexec; builtin nosuch_zz; () { :; }", "", "zsh:1: no such builtin: nosuch_zz\n", 0),
		(
			"setopt noexec; builtin nosuch_zz; x=$(false)",
			"",
			"zsh:1: no such builtin: nosuch_zz\n",
			0,
		),
		(
			"(setopt noexec; builtin nosuch_zz; x=1 >out1); print st=$?; [[ -f out1 ]] && print yes \
			 || print no",
			"st=0\nno\n",
			"zsh:1: no such builtin: nosuch_zz\n",
			0,
		),
		(
			"(setopt noexec; builtin nosuch_zz; { :; } >out2); print st=$?; [[ -f out2 ]] && print \
			 yes || print no",
			"st=1\nno\n",
			"zsh:1: no such builtin: nosuch_zz\n",
			0,
		),
		(
			"(setopt noexec; builtin nosuch_zz; print a >out3); print st=$?; [[ -f out3 ]] && print \
			 yes || print no",
			"st=1\nno\n",
			"zsh:1: no such builtin: nosuch_zz\n",
			0,
		),
		(
			"(setopt noexec; builtin nosuch_zz; >out4); print st=$?; [[ -f out4 ]] && print yes || \
			 print no",
			"st=1\nno\n",
			"zsh:1: no such builtin: nosuch_zz\n",
			0,
		),
		(
			"(setopt noexec; builtin nosuch_zz; x=1); print st=$?",
			"st=0\n",
			"zsh:1: no such builtin: nosuch_zz\n",
			0,
		),
		("(setopt noexec; print $(print hi >&2; exit 3)); print st=$?", "st=0\n", "", 0),
		(
			"(setopt noexec; builtin nosuch_zz; f() { }); print st=$?",
			"st=0\n",
			"zsh:1: no such builtin: nosuch_zz\n",
			0,
		),
		(
			"(setopt noexec; builtin nosuch_zz; print a); print st=$?",
			"st=1\n",
			"zsh:1: no such builtin: nosuch_zz\n",
			0,
		),
		(
			"(setopt noexec; builtin nosuch_zz; print a &); print st=$?",
			"st=0\n",
			"zsh:1: no such builtin: nosuch_zz\n",
			0,
		),
		(
			"(setopt noexec; builtin nosuch_zz; x=1; print a); print st=$?",
			"st=0\n",
			"zsh:1: no such builtin: nosuch_zz\n",
			0,
		),
		(
			"(setopt noexec; builtin nosuch_zz; typeset x=1); print st=$?",
			"st=1\n",
			"zsh:1: no such builtin: nosuch_zz\n",
			0,
		),
		(
			"(setopt noexec; builtin nosuch_zz; if true; then print a; fi); print st=$?",
			"st=1\n",
			"zsh:1: no such builtin: nosuch_zz\n",
			0,
		),
		("(setopt noexec; print ${x?oops}); print st=$?", "st=0\n", "", 0),
		("(setopt noexec; print x*); print st=$?", "st=0\n", "", 0),
		(
			"(setopt noexec; builtin nosuch_zz; time print a); print st=$?",
			"st=1\n",
			"zsh:1: no such builtin: nosuch_zz\n",
			0,
		),
		(
			"(setopt noexec; builtin nosuch_zz; x=$(print hi >&2)); print st=$?",
			"st=0\n",
			"zsh:1: no such builtin: nosuch_zz\n",
			0,
		),
		(
			"(setopt noexec; builtin nosuch_zz; x=1 y=2); print st=$?",
			"st=0\n",
			"zsh:1: no such builtin: nosuch_zz\n",
			0,
		),
		(
			"(setopt noexec; builtin nosuch_zz; ! x=1); print st=$?",
			"st=1\n",
			"zsh:1: no such builtin: nosuch_zz\n",
			0,
		),
		(
			"(setopt noexec; builtin nosuch_zz; x=1 && print a); print st=$?",
			"st=0\n",
			"zsh:1: no such builtin: nosuch_zz\n",
			0,
		),
		(
			"(setopt noexec; builtin nosuch_zz; x=1 &); print st=$?",
			"",
			"zsh:1: parse error near `&'\n",
			1,
		),
		(
			"(setopt noexec; builtin nosuch_zz; [[ -n x ]] && print a); print st=$?",
			"st=0\n",
			"zsh:1: no such builtin: nosuch_zz\n",
			0,
		),
		(
			"(setopt noexec; builtin nosuch_zz; print a; :); print st=$?",
			"st=1\n",
			"zsh:1: no such builtin: nosuch_zz\n",
			0,
		),
		(
			"(setopt noexec; builtin nosuch_zz; x+=(1)); print st=$?",
			"st=0\n",
			"zsh:1: no such builtin: nosuch_zz\n",
			0,
		),
		(
			"(setopt noexec; builtin nosuch_zz; function g { }); print st=$?",
			"st=0\n",
			"zsh:1: no such builtin: nosuch_zz\n",
			0,
		),
		(
			"(setopt noexec; builtin nosuch_zz; print ${y::=3}); print st=$? ${y-unset}",
			"st=1 unset\n",
			"zsh:1: no such builtin: nosuch_zz\n",
			0,
		),
		(
			"(setopt noexec; builtin nosuch_zz; x=1 print a >out5); print st=$?; [[ -f out5 ]] && \
			 print yes || print no",
			"st=1\nno\n",
			"zsh:1: no such builtin: nosuch_zz\n",
			0,
		),
		(
			"(setopt noexec; builtin nosuch_zz; select i in a; do :; done); print st=$?",
			"st=1\n",
			"zsh:1: no such builtin: nosuch_zz\n",
			0,
		),
		(
			"(setopt noexec; builtin nosuch_zz; {print a} | print b); print st=$?",
			"st=1\n",
			"zsh:1: no such builtin: nosuch_zz\n",
			0,
		),
		(
			"setopt noexec; builtin nosuch_zz; () { :; } a",
			"",
			"zsh:1: no such builtin: nosuch_zz\n",
			1,
		),
		(
			"(setopt noexec; builtin nosuch_zz; () { print in } a); print st=$?",
			"st=1\n",
			"zsh:1: no such builtin: nosuch_zz\n",
			0,
		),
		(
			"(setopt noexec; builtin nosuch_zz; () { print in }); print st=$?",
			"st=0\n",
			"zsh:1: no such builtin: nosuch_zz\n",
			0,
		),
		(
			"setopt noexec; builtin nosuch_zz; print st=$?",
			"",
			"zsh:1: no such builtin: nosuch_zz\n",
			1,
		),
	] {
		assert_eq!(zsh(src), (out.to_owned(), err.to_owned(), st), "{src}");
	}
}

/// zsh `execcmd_exec` forks for an external command before it generates
/// file names, so a glob error there ends the child only: the message,
/// status 1, and the list goes on without the command's redirections or
/// prefix assignments. `command NAME` runs an external NAME unless
/// `posixbuiltins`, under which `-` and `noglob` after `command` are
/// precommand modifiers; `command -` and `command -x` run `-` and `-x`.
/// A builtin, a function, `exec`'s command and a command word that is
/// itself a pattern glob in the shell.
#[test]
fn filename_generation_fails_in_the_child_of_an_external_command() {
	for (src, out, err, st) in [
		("command noglob print x*; print st=$?", "st=1\n", "zsh:1: no matches found: x*\n", 0),
		("print x*; print st=$?", "", "zsh:1: no matches found: x*\n", 1),
		("command print x*; print st=$?", "st=1\n", "zsh:1: no matches found: x*\n", 0),
		("command nosuch_zz x*; print st=$?", "st=1\n", "zsh:1: no matches found: x*\n", 0),
		("command -p noglob print x*; print st=$?", "st=1\n", "zsh:1: no matches found: x*\n", 0),
		("setopt posixbuiltins; command noglob print x*; print st=$?", "x*\nst=0\n", "", 0),
		("command noglob print hi; print st=$?", "st=127\n", "zsh:1: command not found: noglob\n", 0),
		("command exec print hi; print st=$?", "st=127\n", "zsh:1: command not found: exec\n", 0),
		(
			"command builtin print hi; print st=$?",
			"st=127\n",
			"zsh:1: command not found: builtin\n",
			0,
		),
		("command - print hi; print st=$?", "st=127\n", "zsh:1: command not found: -\n", 0),
		("f() { print x*; print in }; f; print st=$?", "", "f: no matches found: x*\n", 1),
		("builtin print x*; print st=$?", "", "zsh:1: no matches found: x*\n", 1),
		("command echo x*; print st=$?", "st=1\n", "zsh:1: no matches found: x*\n", 0),
		(
			"command nocorrect print hi; print st=$?",
			"st=127\n",
			"zsh:1: command not found: nocorrect\n",
			0,
		),
		("command noglob print x*; print st=$?", "st=1\n", "zsh:1: no matches found: x*\n", 0),
		("ls x*; print st=$?", "st=1\n", "zsh:1: no matches found: x*\n", 0),
		("nosuch_zz x*; print st=$?", "st=1\n", "zsh:1: no matches found: x*\n", 0),
		("/bin/echo x*; print st=$?", "st=1\n", "zsh:1: no matches found: x*\n", 0),
		("f() { ls x*; print in }; f; print st=$?", "in\nst=0\n", "f: no matches found: x*\n", 0),
		("x=1 ls x*; print st=$?", "st=1\n", "zsh:1: no matches found: x*\n", 0),
		(
			"ls x* > out; print st=$?; [[ -f out ]] && print yes || print no",
			"st=1\nno\n",
			"zsh:1: no matches found: x*\n",
			0,
		),
		("exec ls x*; print st=$?", "", "zsh:1: no matches found: x*\n", 1),
		("{ ls x*; print in; }; print st=$?", "in\nst=0\n", "zsh:1: no matches found: x*\n", 0),
		(
			"TRAPZERR() { print zerr }; ls x*; print st=$?",
			"zerr\nst=1\n",
			"zsh:1: no matches found: x*\n",
			0,
		),
		("setopt errexit; ls x*; print st=$?", "", "zsh:1: no matches found: x*\n", 1),
		("command -v x*; print st=$?", "", "zsh:1: no matches found: x*\n", 1),
		("builtin ls x*; print st=$?", "st=1\n", "zsh:1: no such builtin: ls\n", 0),
		("ls x*", "", "zsh:1: no matches found: x*\n", 1),
		("ls ${x?oops}; print st=$?", "", "zsh:1: x: oops\n", 1),
		("zz=(x*); print st=$?", "", "zsh:1: no matches found: x*\n", 1),
		("hash zz=/bin/echo; zz x*; print st=$?", "st=1\n", "zsh:1: no matches found: x*\n", 0),
		("command - x*; print st=$?", "st=1\n", "zsh:1: no matches found: x*\n", 0),
		("ls x* y; print st=$?", "st=1\n", "zsh:1: no matches found: x*\n", 0),
		("setopt cshnullglob; ls x* y*; print st=$?", "st=1\n", "zsh:1: no match\n", 0),
		("ls x* &\nwait; print st=$?", "st=0\n", "zsh:1: no matches found: x*\n", 0),
		("l* x*; print st=$?", "", "zsh:1: no matches found: l*\n", 1),
		(
			"x=1 command ls x*; print st=$? ${x-unset}",
			"st=1 unset\n",
			"zsh:1: no matches found: x*\n",
			0,
		),
		("nocorrect ls x*; print st=$?", "st=1\n", "zsh:1: no matches found: x*\n", 0),
		("command -p ls x*; print st=$?", "st=1\n", "zsh:1: no matches found: x*\n", 0),
		("command -- ls x*; print st=$?", "st=1\n", "zsh:1: no matches found: x*\n", 0),
		("command -x ls; print st=$?", "st=127\n", "zsh:1: command not found: -x\n", 0),
		("setopt posixbuiltins; command - print hi; print st=$?", "hi\nst=0\n", "", 0),
		(
			"setopt posixbuiltins; command ls x*; print st=$?",
			"st=1\n",
			"zsh:1: no matches found: x*\n",
			0,
		),
		(
			"setopt posixbuiltins; command print x*; print st=$?",
			"",
			"zsh:1: no matches found: x*\n",
			1,
		),
		(
			"setopt posixbuiltins; command builtin print x*; print st=$?",
			"",
			"zsh:1: no matches found: x*\n",
			1,
		),
		("setopt posixbuiltins; command noglob command print x*; print st=$?", "x*\nst=0\n", "", 0),
		(
			"setopt posixbuiltins; f() { print func }; command f; print st=$?",
			"st=127\n",
			"zsh:1: command not found: f\n",
			0,
		),
		("ls x* 2>/dev/null; print st=$?", "st=1\n", "zsh:1: no matches found: x*\n", 0),
		("- ls x*; print st=$?", "st=1\n", "zsh:1: no matches found: x*\n", 0),
		(
			"- builtin nosuch_zz > out; print st=$? exists=$([[ -f out ]] && print yes || print no)",
			"st=1 exists=no\n",
			"zsh:1: no such builtin: nosuch_zz\n",
			0,
		),
	] {
		assert_eq!(zsh(src), (out.to_owned(), err.to_owned(), st), "{src}");
	}
}

/// zsh `execute`: `exec` looks its name up on `PATH` as any command does
/// and reports one it cannot find as `command not found: NAME`, status
/// 127, the shell (or subshell) ending.
#[test]
fn exec_reports_a_command_it_cannot_find_as_zsh_does() {
	for (src, out, err, st) in [
		("exec nosuch_zz; print st=$?", "", "zsh:1: command not found: nosuch_zz\n", 127),
		(
			"setopt posixbuiltins; exec builtin nosuch_zz; print st=$?",
			"",
			"zsh:1: command not found: builtin\n",
			127,
		),
		(
			"setopt posixbuiltins; exec print hi; print st=$?",
			"",
			"zsh:1: command not found: print\n",
			127,
		),
		("exec builtin nosuch_zz; print st=$?", "st=1\n", "zsh:1: no such builtin: nosuch_zz\n", 0),
		("(exec nosuch_zz); print st=$?", "st=127\n", "zsh:1: command not found: nosuch_zz\n", 0),
		("exec -a foo nosuch_zz; print st=$?", "", "zsh:1: command not found: nosuch_zz\n", 127),
		(
			"setopt posixbuiltins; exec builtin nosuch_zz > out; print st=$?",
			"",
			"zsh:1: command not found: builtin\n",
			127,
		),
	] {
		assert_eq!(zsh(src), (out.to_owned(), err.to_owned(), st), "{src}");
	}
}

/// zsh `execfuncdef` takes any name its words expand to: a quoted `$`, a
/// space, a slash, a leading digit.
#[test]
fn a_function_name_may_be_any_word() {
	for (src, out, err, st) in [
		("'a$b' () { print hi }; 'a$b'; print ${(k)functions[(I)a*]}", "hi\na$b\n", "", 0),
		("'a b' () { print hi }; 'a b'; print st=$?", "hi\nst=0\n", "", 0),
		("function 'a$b' { print hi }; 'a$b'", "hi\n", "", 0),
		("x=zz; $x () { print hi }; zz", "hi\n", "", 0),
		("\"a-b\" () { print hi }; a-b", "hi\n", "", 0),
		("a=b () { print hi }; print st=$?", "", "zsh:1: parse error near `()'\n", 1),
		("'' () { print hi }; print st=$?", "st=0\n", "", 0),
		("a\\$b () { print hi }; 'a$b'", "hi\n", "", 0),
		("'1x' () { print hi }; 1x", "hi\n", "", 0),
		("'a/b' () { print hi }; 'a/b'; print st=$?", "hi\nst=0\n", "", 0),
		("'a$b' () { print hi }; 'a$b'; print ${(k)functions[(I)a*]}", "hi\na$b\n", "", 0),
	] {
		assert_eq!(zsh(src), (out.to_owned(), err.to_owned(), st), "{src}");
	}
}

/// zsh `enableshfuncnode` of a `TRAPNAL` function that `dis_functions`
/// made: `settrap(sig, NULL, ZSIG_FUNC)` leaves the signal caught with no
/// function to run. `trap` lists nothing, the shell lives on when the
/// signal comes, a `( … )` subshell keeps it (`entersubsh` keeps
/// `ZSIG_FUNC` traps), a child program gets the default action, and `trap -`
/// or a new function replaces it.
#[test]
fn enable_of_a_trap_function_with_none_left_keeps_the_signal_caught() {
	for (src, out, err, st) in [
		(
			"zmodload zsh/parameter; dis_functions[TRAPUSR1]='print got'; enable -f TRAPUSR1; trap; \
			 print x ${+functions[TRAPUSR1]}",
			"x 0\n",
			"",
			0,
		),
		(
			"zmodload zsh/parameter; dis_functions[TRAPUSR1]='print new'; enable -f TRAPUSR1; sh -c \
			 'kill -USR1 $$; echo child'; print st=$?",
			"st=138\n",
			"",
			0,
		),
		(
			"zmodload zsh/parameter; dis_functions[TRAPUSR1]='print new'; enable -f TRAPUSR1; kill \
			 -USR1 $$; print after $?",
			"after 0\n",
			"",
			0,
		),
		(
			"zmodload zsh/parameter; dis_functions[TRAPUSR1]='print new'; enable -f TRAPUSR1; trap - \
			 USR1; kill -USR1 $$; print after",
			"",
			"",
			138,
		),
		(
			"zmodload zsh/parameter; dis_functions[TRAPUSR1]='print new'; enable -f TRAPUSR1; \
			 TRAPUSR1() { print fn }; kill -USR1 $$; print after",
			"fn\nafter\n",
			"",
			0,
		),
		(
			"zmodload zsh/parameter; dis_functions[TRAPINT]='print new'; enable -f TRAPINT; trap; \
			 print ${(k)functions[(I)TRAP*]}; print ok",
			"\nok\n",
			"",
			0,
		),
		(
			"zmodload zsh/parameter; dis_functions[TRAPEXIT]='print new'; enable -f TRAPEXIT; trap; \
			 print ok",
			"ok\n",
			"",
			0,
		),
		(
			"zmodload zsh/parameter zsh/system; dis_functions[TRAPUSR1]='print new'; enable -f \
			 TRAPUSR1; (kill -USR1 $sysparams[pid]; print sub); print st=$?",
			"sub\nst=0\n",
			"",
			0,
		),
		(
			"zmodload zsh/parameter zsh/system; dis_functions[TRAPUSR1]='print new'; enable -f \
			 TRAPUSR1; (trap; print sub); print st=$?",
			"sub\nst=0\n",
			"",
			0,
		),
	] {
		assert_eq!(zsh(src), (out.to_owned(), err.to_owned(), st), "{src}");
	}
}

/// zsh `setfunction` via `$functions`: a text that does not parse is
/// `parse error` at the line of the assignment, counted as the running
/// function counts its lines, then `invalid function definition`.
#[test]
fn a_function_text_that_does_not_parse_reports_its_own_line() {
	for (src, out, err, st) in [
		(
			"zmodload zsh/parameter\nf() {\n\nfunctions[g]='}'\n}\nf",
			"",
			"f:1: parse error near `}'\nf:2: invalid function definition\n",
			0,
		),
		(
			"zmodload zsh/parameter; functions[g]='}'; print st=$?",
			"st=0\n",
			"zsh:1: parse error near `}'\nzsh:1: invalid function definition\n",
			0,
		),
		(
			"zmodload zsh/parameter\nprint a\nfunctions[g]='x; }'; print st=$?",
			"a\nst=0\n",
			"zsh:1: parse error near `}'\nzsh:3: invalid function definition\n",
			0,
		),
	] {
		assert_eq!(zsh(src), (out.to_owned(), err.to_owned(), st), "{src}");
	}
}

/// zsh `bin_unset`: a name that is no identifier (or an element without its
/// closing bracket) is `invalid parameter name` through `zerrnam`, which
/// sets `errflag`: the names after it are still unset, and the command
/// line ends there, `$?` 1 (a `-c` script ends).
#[test]
fn unset_of_an_invalid_name_ends_the_command_line() {
	for (src, out, err, st) in [
		("x=1; unset 'a-b' x; print st=$?", "", "zsh:unset:1: a-b: invalid parameter name\n", 1),
		("x=1; unset 'a-b' x\nprint ${x-unset}", "", "zsh:unset:1: a-b: invalid parameter name\n", 1),
		(
			"f() { unset 'a-b'; print in $? }; f; print st=$?",
			"",
			"f:unset: a-b: invalid parameter name\n",
			1,
		),
		(
			"(unset 'a-b'; print in); print st=$?",
			"st=1\n",
			"zsh:unset:1: a-b: invalid parameter name\n",
			0,
		),
		(
			"unset -f 'a-b'; print st=$?",
			"st=1\n",
			"zsh:unset:1: no such hash table element: a-b\n",
			0,
		),
		("unset -v 'a-b'; print st=$?", "", "zsh:unset:1: a-b: invalid parameter name\n", 1),
		("unset -m 'a-b'; print st=$?", "st=1\n", "", 0),
		("unset 'a-b' || print or; print st=$?", "", "zsh:unset:1: a-b: invalid parameter name\n", 1),
		("LC_ALL=C.UTF-8; unset a$'\\xc3\\xa9'; print st=$?", "st=0\n", "", 0),
		("unset 'x[1]y'; print st=$?", "", "zsh:unset:1: x[1]y: invalid parameter name\n", 1),
		("unset ''; print st=$?", "", "zsh:unset:1: : invalid parameter name\n", 1),
	] {
		assert_eq!(zsh(src), (out.to_owned(), err.to_owned(), st), "{src}");
	}
}

/// zsh under `noexec` does not enter a loop (`while`, `for ((;;))`), so the
/// list ends where a loop that ran would never end. Each run is bounded by
/// the rig's turn count: a loop that runs is `Err(Turns)`, not a hang.
#[test]
fn noexec_does_not_enter_a_loop() {
	use crate::{
		bash::{ModeId, Script, ShellInit},
		testkit::{FakeHost, Fault, Rig, fault::skeleton_init},
	};
	let run = |src: &str| {
		let init = ShellInit { mode: ModeId::Zsh, argv0: "zsh".into(), ..skeleton_init(&[]) };
		let mut rig = Rig::new(FakeHost::new(), init);
		let status = rig.run_turns(Script::command(src.as_bytes().to_vec()), Fault::None, 200);
		(
			String::from_utf8_lossy(&rig.host.stdout.bytes()).into_owned(),
			String::from_utf8_lossy(&rig.host.stderr.bytes()).into_owned(),
			status,
		)
	};
	for (src, out, err, st) in [
		(
			"setopt noexec; builtin nosuch_zz; while true; do :; done",
			"",
			"zsh:1: no such builtin: nosuch_zz\n",
			1,
		),
		("setopt noexec; while false; do :; done", "", "", 0),
		(
			"(setopt noexec; builtin nosuch_zz; while true; do :; done); print st=$?",
			"st=1\n",
			"zsh:1: no such builtin: nosuch_zz\n",
			0,
		),
		(
			"(setopt noexec; builtin nosuch_zz; for ((i=0;;)); do :; done); print st=$?",
			"st=1\n",
			"zsh:1: no such builtin: nosuch_zz\n",
			0,
		),
	] {
		assert_eq!(run(src), (out.to_owned(), err.to_owned(), Ok(st)), "{src}");
	}
}

/// Inputs zsh 5.9 does not answer as zsh: the engine's own output, pinned.
/// zsh crashes (SIGSEGV, status 139) on an element unset of `reswords`
/// after it was read, on one of an empty array, on a prefix assignment to a
/// restricted parameter a function made local (after the message), on a
/// signal after `autoload -U` of a trap function `disable -f` turned off, and
/// on `enable -f` of `TRAPEXIT` inside a function (after `in`). Before
/// zsh/parameter loads, zsh's element unset of the table's autoload stub edits
/// the stub's module name (builtin.c:3760-3774 `setstrvalue` on `pm->u.str`),
/// so the next use fails to load `sh/parameter` (params.c:523); the engine
/// keeps the stub as it is and the table loads.
#[test]
fn zsh_crashes_and_the_stub_defect_keep_the_engine_output() {
	for (src, out, err, st) in [
		(
			": $reswords; unset 'reswords[1]'; print st=$? $reswords[1]",
			"st=1 if\n",
			"zsh:1: read-only variable: reswords\n",
			0,
		),
		("typeset -a arr; unset 'arr[1]'; print st=$? ${#arr}", "st=0 0\n", "", 0),
		("alias 1=x; unset 'aliases[1]'; print st=$? ${+aliases[1]}", "st=0 1\n", "", 0),
		("unset 'reswords[1]'; print st=$? $reswords[1]", "st=0 if\n", "", 0),
		(
			"f() { local HISTFILE; setopt restricted; HISTFILE=x /bin/true; print st=$?; }; f",
			"st=1\n",
			"f: HISTFILE: restricted\n",
			0,
		),
		(
			"TRAPUSR1() { print got }; disable -f TRAPUSR1; autoload -U TRAPUSR1; print st=$?; kill \
			 -USR1 $$; print after",
			"st=0\n",
			"",
			138,
		),
		(
			"f() { TRAPEXIT() { print fx }; enable -f TRAPEXIT; print in; }; f; print out \
			 ${+functions[TRAPEXIT]}",
			"in\nout 0\n",
			"",
			0,
		),
	] {
		assert_eq!(zsh(src), (out.to_owned(), err.to_owned(), st), "{src}");
	}
}

/// zsh `execcmd_exec` with no word after the precommand modifiers
/// (exec.c:3007-3010, 3253-3320): the command is an assignment statement,
/// so its prefix assignments stay, unless `command` was the last modifier
/// (`BINF_COMMAND`, exec.c:3285): then nothing runs, the status is 0, no
/// assignment is made and `xtrace` prints nothing. With a redirection,
/// `exec` keeps it for the shell and the assignments are undone
/// (`nullexec` 1, exec.c:3884-3890); `command` with a redirection is
/// `redirection with no command`.
#[test]
fn prefix_assignments_before_modifiers_alone() {
	for (src, out, err, st) in [
		("export B=1; B=9 exec; echo B=$B", "B=9\n", "", 0),
		("export B=1; B=9 command; echo B=$B $?", "B=1 0\n", "", 0),
		("export B=1; B=9 noglob; echo B=$B", "B=9\n", "", 0),
		("export B=1; B=9 builtin; echo B=$B", "B=9\n", "", 0),
		("export B=1; B=9 -; echo B=$B", "B=9\n", "", 0),
		("export B=1; B=9 nocorrect; echo B=$B", "B=9\n", "", 0),
		("COLUMNS=5 exec; echo C=$COLUMNS", "C=5\n", "", 0),
		("export B=1; B=9 exec 3>/dev/null; echo B=$B", "B=1\n", "", 0),
		("export B=1; B=9 command -p; echo B=$B $?", "B=1 0\n", "", 0),
		("export B=1; B=9 command --; echo B=$B $?", "B=1 0\n", "", 0),
		("export B=1; B=9 exec command; echo B=$B $?", "B=1 0\n", "", 0),
		(
			"export B=1; B=9 command exec; echo B=$B $?",
			"B=1 127\n",
			"zsh:1: command not found: exec\n",
			0,
		),
		("export B=1; setopt posixbuiltins; B=9 command; echo B=$B $?", "B=1 0\n", "", 0),
		("export B=1; setopt posixbuiltins; B=9 command builtin; echo B=$B $?", "B=9 0\n", "", 0),
		(
			"export B=1; builtin bad 2>/dev/null; B=9 command; echo B=$B $?",
			"B=1 0\n",
			"zsh:1: no such builtin: bad\n",
			0,
		),
		(
			"setopt xtrace; B=9 command; B=8 exec; echo done 2>/dev/null",
			"done\n",
			"+zsh:1> B=8 \n+zsh:1> echo done\n",
			0,
		),
		("export B=1; B=9 exec -; echo B=$B", "B=9\n", "", 0),
		("export B=1; B=9 exec noglob; echo B=$B $?", "B=9 0\n", "", 0),
		("export B=1; B=9 exec - 3>/dev/null; echo B=$B $?", "B=1 0\n", "", 0),
		("export B=1; B=9 exec noglob 3>/dev/null; echo B=$B $?", "B=1 0\n", "", 0),
		("command >out; echo st=$?", "", "zsh:1: redirection with no command\n", 1),
	] {
		assert_eq!(zsh(src), (out.to_owned(), err.to_owned(), st), "{src}");
	}
}

/// zsh reads `exec`'s options in the precommand loop (exec.c:3116-3180):
/// each needs a word after it, `-a` a name and then a word, and another
/// letter is unknown. Each error is `zerr`: status 1, and the command line
/// ends, also with a redirection. `exec -c -` has a word, the modifier
/// `-` with nothing after it. `exec` and modifiers after it with a
/// redirection keep the redirection for the shell.
#[test]
fn exec_options_need_a_command() {
	let none = "zsh:1: exec requires a command to execute\n";
	for (src, out, err, st) in [
		("exec -c; echo st=$?", "", none, 1),
		("exec --; echo st=$?", "", none, 1),
		("exec -a; echo st=$?", "", none, 1),
		("exec -ax; echo st=$?", "", none, 1),
		("exec -l; echo st=$?", "", none, 1),
		("exec -c 3>/dev/null; echo st=$?", "", none, 1),
		("exec -a x; echo st=$?", "", "zsh:1: exec flag -a requires a parameter\n", 1),
		("exec -x /bin/true; echo st=$?", "", "zsh:1: unknown exec flag -x\n", 1),
		("f() { exec -c; }; f; echo st=$?", "", "f: exec requires a command to execute\n", 1),
		("exec -c - ; echo st=$?", "st=0\n", "", 0),
		("exec command 3>/dev/null; echo st=$?", "st=0\n", "", 0),
		("exec noglob 3>/dev/null; echo st=$?", "st=0\n", "", 0),
	] {
		assert_eq!(zsh(src), (out.to_owned(), err.to_owned(), st), "{src}");
	}
}

/// `command` and its options with no word after them are no command
/// (exec.c:3253-3289): status 0. Under `posixbuiltins` the loop goes on
/// after `command`, so `-` and `noglob` after it are modifiers; without
/// it the word after `command` is the command's name, so `command -` runs
/// `-`. With a redirection it is `redirection with no command`, and the
/// file is not made.
#[test]
fn command_with_options_alone() {
	for (src, out, err, st) in [
		("setopt posixbuiltins; command -; print after=$?", "after=0\n", "", 0),
		("setopt posixbuiltins; command noglob; print after=$?", "after=0\n", "", 0),
		("command -; print after=$?", "after=127\n", "zsh:1: command not found: -\n", 0),
		(
			"command -p >out; print after=$?; [[ -e out ]] && print created; :",
			"",
			"zsh:1: redirection with no command\n",
			1,
		),
	] {
		assert_eq!(zsh(src), (out.to_owned(), err.to_owned(), st), "{src}");
	}
}

/// zsh `assignsparam` and `assignaparam` under `noexec` (params.c): the
/// parameter is created, with the type of the value, before the value is
/// set, which `noexec` skips; a `${b=x}` creates `b` the same way. An
/// assignment statement that zsh's parser made complex (it has a
/// redirection, or an array value) runs this far; a plain `a=x` does
/// nothing (`execsimple`).
#[test]
fn noexec_assignment_statements_create_the_parameter() {
	for (src, out) in [
		("f() { setopt localoptions noexec; a=(x y); }; f; print -r -- ${+a} ${(t)a}", "1 array\n"),
		(
			"a=(1 2); f() { setopt localoptions noexec; a=x >/dev/null; }; f; print -r -- ${(t)a} \
			 \"$a\"",
			"scalar \n",
		),
		(
			"f() { setopt localoptions noexec; a=x >out; }; f; print -r -- ${+a} ${(t)a}; [[ -e out \
			 ]] && print created; :",
			"1 scalar\n",
		),
		(
			"f() { setopt localoptions noexec; a=(x) >out; }; f; print -r -- ${+a} ${(t)a}",
			"1 array\n",
		),
		("f() { setopt localoptions noexec; print ${b=x}; }; f; print -r -- ${+b} \"$b\"", "1 \n"),
		(
			"f() { setopt localoptions noexec; a[2]=x >out; }; f; print -r -- ${+a} ${(t)a}",
			"1 array\n",
		),
		(
			"a=s; f() { setopt localoptions noexec; a=(x) >out; }; f; print -r -- ${(t)a} \"$a\"",
			"array \n",
		),
		(
			"f() { setopt localoptions noexec; a+=x >out; }; f; print -r -- ${+a} ${(t)a}",
			"1 scalar\n",
		),
		(
			"f() { setopt localoptions noexec; a=x >out; }; f; print -r -- ${+a} \"$a\"; [[ -e out \
			 ]] && print created; :",
			"1 \n",
		),
		("f() { setopt localoptions noexec; a=x; }; f; print -r -- ${+a}", "0\n"),
		(
			"a=(1 2); f() { setopt localoptions noexec; a=x; }; f; print -r -- ${(t)a} \"$a\"",
			"array 1 2\n",
		),
		(
			"a=old; f() { setopt localoptions noexec; a=x >out; }; f; print -r -- ${+a} \"$a\"",
			"1 old\n",
		),
	] {
		assert_eq!(zsh(src), (out.to_owned(), String::new(), 0), "{src}");
	}
}

/// zsh under `noexec` expands and checks a command's redirections before
/// it tests `EXECOPT` (exec.c:3641-3679): a writing redirection under
/// `restricted` is a warning and status 1 (`execerr`), also for a compound
/// command's; `<&` needs a file number (`zerr`: the command line ends);
/// redirections alone with no `NULLCMD` or under `cshnullcmd` are
/// `redirection with no command`. (A process substitution that runs:
/// `tests/zsh_real_programs.rs`.)
#[test]
#[expect(
	clippy::literal_string_with_formatting_args,
	reason = "A zsh brace group is intentional fixture syntax, not Rust formatting."
)]
fn noexec_checks_redirections() {
	let restricted = "f: writing redirection not allowed in restricted mode\n";
	for (src, out, err, st) in [
		(
			"setopt restricted noexec; print hi >out",
			"",
			"zsh:1: writing redirection not allowed in restricted mode\n",
			1,
		),
		("setopt cshnullcmd noexec; >out", "", "zsh:1: redirection with no command\n", 1),
		(
			"NULLCMD=; f() { setopt localoptions noexec; false; >out; }; f; print $?",
			"",
			"f: redirection with no command\n",
			1,
		),
		(
			"setopt restricted; f() { setopt localoptions noexec; a=x >out; }; f; print $? ${+a}",
			"1 0\n",
			restricted,
			0,
		),
		(
			"setopt restricted; f() { setopt localoptions noexec; { : } >out; }; f; print $?",
			"1\n",
			restricted,
			0,
		),
		(
			"setopt restricted; f() { setopt localoptions noexec; print hi >&out; }; f; print $?",
			"1\n",
			restricted,
			0,
		),
		(
			"setopt restricted; f() { setopt localoptions noexec; print hi <>out; }; f; print $?",
			"1\n",
			restricted,
			0,
		),
		(
			"setopt restricted; f() { setopt localoptions noexec; print hi &>out; }; f; print $?",
			"1\n",
			restricted,
			0,
		),
		(
			"setopt restricted; f() { setopt localoptions noexec; print hi >>out; }; f; print $?",
			"1\n",
			restricted,
			0,
		),
		("setopt noexec; print x <&foo; echo st=$?", "", "zsh:1: file number expected\n", 1),
		(
			"f() { setopt localoptions noexec; print x <&foo; }; f; echo st=$?",
			"",
			"f: file number expected\n",
			1,
		),
		("f() { setopt localoptions noexec; print x >&foo; }; f; echo st=$?", "st=0\n", "", 0),
		("print x <&foo; echo st=$?", "", "zsh:1: file number expected\n", 1),
	] {
		assert_eq!(zsh(src), (out.to_owned(), err.to_owned(), st), "{src}");
	}
}

/// `xtrace` under `noexec`: zsh traces a command only where it runs
/// `addvars` or the command itself, so a plain assignment (`execsimple`),
/// a command with words and redirections alone print nothing; an
/// assignment statement the parser made complex prints its assignments.
#[test]
fn noexec_traces_only_assignments_it_makes() {
	for (src, err) in [
		("f() { setopt localoptions xtrace noexec; a=x >out; }; f", "+f:0> a=x \n"),
		("f() { setopt localoptions xtrace noexec; a=x; }; f", ""),
		("f() { setopt localoptions xtrace noexec; a=(x); }; f", "+f:0> a=( x ) \n"),
		("f() { setopt localoptions xtrace noexec; print hi >out; }; f", ""),
		("setopt xtrace noexec; print hi", ""),
		("f() { setopt localoptions xtrace noexec; >out; }; f", ""),
		("NULLCMD=cat; f() { setopt localoptions xtrace noexec; >out; }; f", ""),
	] {
		assert_eq!(zsh(src), (String::new(), err.to_owned(), 0), "{src}");
	}
	assert_eq!(
		zsh("f() { setopt localoptions xtrace noexec; a=(x) b=y; }; f; print -r -- ${(t)a} ${(t)b}"),
		("array scalar\n".to_owned(), "+f:0> a=( x ) b=y \n".to_owned(), 0)
	);
}

/// Under `noexec` zsh still runs the checks before `EXECOPT`: `builtin
/// NAME` with no builtin is an error, status 1, at any line and in a
/// function; a function definition with a redirection is complex, so it
/// is not made and `$?` stays.
#[test]
fn noexec_errors_before_the_command_runs() {
	for (src, out, err, st) in [
		("setopt noexec\nbuiltin missing\n{ ((1)); }\n", "", "zsh:2: no such builtin: missing\n", 0),
		("setopt noexec; builtin bad; { x=(a); }", "", "zsh:1: no such builtin: bad\n", 1),
		(
			"f() { setopt localoptions noexec; builtin bad; g() { :; } >out; }; f; print $?; (( \
			 $+functions[g] )) && print exists; [[ -e out ]] && print created; :",
			"1\n",
			"f: no such builtin: bad\n",
			0,
		),
	] {
		assert_eq!(zsh(src), (out.to_owned(), err.to_owned(), st), "{src}");
	}
}

/// zsh `exec NAME` for a name not found runs `command_not_found_handler`
/// in the process `exec` replaces, whose status is the shell's
/// (exec.c:828); under `restricted`, `exec NAME` is `NAME: restricted`,
/// status 1, and the command line ends (`zerrnam`).
#[test]
fn exec_of_a_missing_name() {
	for (src, out, err, st) in [
		(
			"command_not_found_handler() { print handler=$1; return 42; }; exec zz_missing; print \
			 after=$?",
			"handler=zz_missing\n",
			"",
			42,
		),
		(
			"setopt restricted; exec zz_missing; print after=$?",
			"",
			"zsh:exec:1: zz_missing: restricted\n",
			1,
		),
	] {
		assert_eq!(zsh(src), (out.to_owned(), err.to_owned(), st), "{src}");
	}
}

/// zsh lexes a function definition's name words with braces as tokens
/// (lex.c:1137-1167), so `function n{1,2}` and `n{3,4}()` define one
/// function per word the brace expansion makes; a quoted name or
/// `ignorebraces` defines the name as written.
#[test]
fn function_names_take_brace_expansion() {
	for (src, out, err, st) in [
		("function n{1,2} { print ran; }; n1; n2", "ran\nran\n", "", 0),
		("n{3,4}() { print ran; }; n3; n4", "ran\nran\n", "", 0),
		("function n{a..c} { print ran $0; }; na; nc", "ran na\nran nc\n", "", 0),
		(
			"function 'n{1,2}' { print ran; }; 'n{1,2}'; n1",
			"ran\n",
			"zsh:1: command not found: n1\n",
			127,
		),
		(
			"setopt ignorebraces; function n{1,2} { print ran; }; 'n{1,2}'; n1",
			"ran\n",
			"zsh:1: command not found: n1\n",
			127,
		),
	] {
		assert_eq!(zsh(src), (out.to_owned(), err.to_owned(), st), "{src}");
	}
}

/// A `localtraps` function that sets a trap puts back, as it returns, the
/// trap it found: a `TRAPUSR1` that `dis_functions` defined and `enable
/// -f` turned into a caught signal with nothing to run is saved as that,
/// so the signal after the function ends the shell (zsh: 138).
#[test]
fn localtraps_restore_the_caught_signal_with_nothing_to_run() {
	assert_eq!(
		zsh(
			"zmodload zsh/parameter; dis_functions[TRAPUSR1]='print old'; enable -f TRAPUSR1; f() { \
			 setopt localtraps; trap 'print inner' USR1; kill -USR1 $$; }; f; kill -USR1 $$; print \
			 alive"
		),
		("inner\n".to_owned(), String::new(), 138)
	);
}

/// `emulate … -c`: the option errors `emulate` prints as it reads its
/// options come before what the code prints.
#[test]
fn emulate_c_option_errors_come_first() {
	assert_eq!(
		zsh(
			"f() {\n setopt restricted\n emulate zsh +o restricted -c 'print eval; builtin absent'\n \
			 print after=$?\n}; f"
		),
		(
			"eval\nafter=1\n".to_owned(),
			"f:emulate:2: can't change option: restricted\n(eval):1: no such builtin: absent\n"
				.to_owned(),
			0
		)
	);
}
