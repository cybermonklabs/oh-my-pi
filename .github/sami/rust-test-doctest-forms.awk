# The doctests of a crate, read from its source with no build (rust-test.sh,
# the Linux job, where the doctests run only in Bazel's rust_doc_test
# targets: beside their run's output, the source shows a print or a skip on
# a line the run does not reach). Run with
# LC_ALL=C, -v words='<the skip scan's marker words, an ERE alternation>',
# -v pre2024=1 when the crate's doctested library states no edition 2024 or
# later (below), and the crate's .rs files as arguments. It prints,
# tab-separated:
#   test <file> <line>            each code block rustdoc lists as a doctest
#                                 it runs or compiles, by the line of its
#                                 opening fence (of its first line, for an
#                                 indented block): rustdoc names a doctest
#                                 `<file> - <item> (line <line>)`
#   print <file> <line> <text>    a line of a doctest rustdoc runs that holds
#                                 the word print, println, eprint, eprintln,
#                                 dbg, stdout or stderr
#   skip <file> <line> <text>     a line of a doctest rustdoc runs that holds
#                                 one of the skip scan's words
#   unread <file> <line> <what>   doc text whose doctests it does not read
#
# The doc text of an item (or, for //! and /*!, of a module) is every doc
# comment and doc attribute before it: /// lines, /** */ comments and
# #[doc = ...], or //! lines, /*! */ comments and #![doc = ...], with blank
# lines, other attributes and plain comments between them, as rustdoc joins
# them. A block doc comment's nested /* */ are its text. Its lines are read
# twice, with their leading `*` (rustdoc keeps it unless every line has it)
# and without it, and either reading's finding counts. A doc attribute's
# one-line string literal is doc text (\n, \t, \\, \" and \' decoded), and so
# is a concat! on its line whose arguments are only such literals and macro
# metavariables ($name). Any other value (include_str!, a concat! with
# anything else in it, a lone $variable, a literal over lines or with
# another escape), or a second doc attribute on its line, is `unread`. What
# a metavariable expands to is the macro caller's, which this reader does
# not see, and it may open, close or fill a code block anywhere in the doc
# text, one that this reader's Markdown reading places elsewhere included:
# it does not track HTML blocks, so a `<!--` that hides a fence from rustdoc
# leaves the two readings out of phase. Where rustdoc reports a doctest of
# macro-made doc text depends on the edition of the crate that defines the
# macro (visit_testable, https://github.com/rust-lang/rust/blob/f5cedb83a788ea9581097abc36a2a8503a7f541c/src/librustdoc/doctest/rust.rs):
# before 2024, at the macro's call site, in whatever file invokes it, which
# this reader does not follow; from 2024 on, where the item's first and last
# doc fragments are written, which is the macro's own file unless those
# fragments come from its caller. So a metavariable is read as the word it
# is written as only in prose of a file where this reader finds no doctest
# at all, in a crate whose doctested library states edition 2024 or later:
# a doctest its expansion makes is then at a line where this reader found
# none, which rust-test.sh, matching the doctests Bazel ran to this reader's
# by file and line, fails, unless rustdoc places it at the line of one this
# reader found (rust-test.sh states that limit). Anywhere else it is
# `unread`: in a code block of any kind, on its opening fence, anywhere in a
# file where this reader finds a doctest, and anywhere in a crate whose
# library states an older edition or none (the toolchain's default then
# decides).
# In the doc text, a fenced block (``` or ~~~, after any indent, `>` or list
# marker) is a doctest unless its info string names only plain lowercase
# words none of which is a Rust one (text, sh, toml: not Rust to rustdoc),
# or has a bare `ignore` (rustdoc lists it as ignored and runs nothing).
# no_run and compile_fail make a doctest that is compiled and never run, so
# its lines are not read for prints or skips; one in an info string of other
# words (a comment, a class) may not be one rustdoc reads as such, and that
# block is read as one it runs. A Rust block ends only at a closing fence
# CommonMark takes (at its own block quote depth, at most 3 spaces in, no
# list marker); any other block, at any fence-like line. An
# indented code block (4 columns past
# the text's least indent, after a blank line, a heading or a fence) is a
# doctest too. Hidden lines (`# ...`) are code, and are read. A runnable
# block still open where the item's doc text ends is `unread`: the reader
# may have split one item's text.
# Where it is unsure, it reads more: a word, not a macro call, is a print
# (so `println` split from its `!` by a comment or a line counts), and an
# over-read can only fail the job, where an under-read would hide a doctest;
# rust-test.sh checks that every doctest Bazel ran is a `test` here.

function kind(info,    n, i, t, tok, ign, igt, nr, rust, plain, words, braced) {
	braced = gsub(/[{}]/, " ", info)
	n = split(info, tok, /[ \t,]+/)
	ign = 0; igt = 0; nr = 0; rust = 0; plain = 1; words = 0
	for (i = 1; i <= n; i++) {
		t = tok[i]
		if (t == "") continue
		words++
		if (t == "ignore") { ign = 1; rust = 1 }
		else if (t ~ /^ignore-/) { igt = 1; rust = 1 }
		else if (t == "no_run" || t == "compile_fail") { nr = 1; rust = 1 }
		else if (t ~ /^(rust|should_panic|test_harness|standalone_crate)$/ || t ~ /^edition[0-9]+$/ || t ~ /^E[0-9][0-9][0-9][0-9]$/) rust = 1
		else if (t !~ /^[a-z][a-z0-9_+-]*$/) plain = 0
	}
	# Only a no_run in a plain info string, out of braces (rustdoc's classes
	# and attributes), is sure to be one rustdoc reads.
	if (!plain || (nr && braced)) return "run"
	if (igt) return nr ? "build" : "run"
	if (words && !rust) return "none"
	if (ign) return "ignore"
	if (nr) return "build"
	return "run"
}

# lead(s): the leading spaces of s (tabs to the next multiple of 4), or -1
# for a blank line.
function lead(s,    i, c, k) {
	k = 0
	for (i = 1; i <= length(s); i++) {
		c = substr(s, i, 1)
		if (c == " ") k++
		else if (c == "\t") k += 4 - k % 4
		else return k
	}
	return -1
}

# forms(file, line, s): one code line of a doctest rustdoc runs.
function forms(file, line, s,    t, w) {
	t = s
	gsub(/\034/, "", t)
	sub(/^[ \t]+/, "", t)
	t = substr(t, 1, 120)
	w = " " s " "
	if (w ~ /[^A-Za-z0-9_](print|println|eprint|eprintln|dbg|stdout|stderr)[^A-Za-z0-9_]/) out("print", file, line, t)
	if (w ~ ("[^A-Za-z0-9_](" words ")[^A-Za-z0-9_]")) out("skip", file, line, t)
}

# out(...): one finding, once; a `test` also marks its file as one with a
# doctest (filedone()).
function out(what, file, line, t,    key) {
	key = what SUBSEP file SUBSEP line
	if (key in said) return
	said[key] = 1
	if (what == "test") { hasdoctest[file] = 1; printf "test\t%s\t%d\n", file, line }
	else printf "%s\t%s\t%d\t%s\n", what, file, line, t
}

# hold(s, k, star): one line of doc text of kind k (outer, inner); star is 1
# for a block doc comment's line, whose leading `*` the second reading takes
# off. Text of the other kind ends the text held.
function hold(s, k, star) {
	if (k != dockind) flush()
	dockind = k
	ndoc++
	doc[ndoc] = s; docstar[ndoc] = star; docline[ndoc] = FNR; docfile[ndoc] = FILENAME
}

# flush(): read the doc text held, as written and with block lines' stars
# off. A metavariable either reading finds in prose waits for filedone().
function flush(    i) {
	if (ndoc == 0) { dockind = ""; return }
	for (i = 1; i <= ndoc; i++) text[i] = doc[i]
	readtext(1)
	for (i = 1; i <= ndoc; i++) {
		text[i] = doc[i]
		if (docstar[i]) sub(/^[ \t]*\*/, "", text[i])
	}
	readtext(0)
	ndoc = 0; dockind = ""
}

# filedone(): the reading of a file is done (its last text flushed): each
# metavariable found in its prose is unread when the file has a doctest.
function filedone(    j) {
	for (j = 1; j <= nprose; j++) if (prosefile[j] in hasdoctest) mvunread(prosefile[j], proseline[j])
	nprose = 0
}

# quotes(r): the number of `>` block quote markers before r's text.
function quotes(r,    pre) {
	match(r, /^[ \t>]*/)
	pre = substr(r, 1, RLENGTH)
	return gsub(/>/, ">", pre)
}

# closes(r, base, oq, fch, run): r closes a Rust block opened at block quote
# depth oq with the fence run: past the text's indent (base) and oq quote
# markers, at most 3 spaces, then a fence of the same character at least as
# long, and nothing else. A line with a list marker, 4 or more spaces, a tab
# or another depth is the block's code.
function closes(r, base, oq, fch, run,    rr, k, q) {
	rr = r
	k = 0
	while (k < base && substr(rr, 1, 1) == " ") { rr = substr(rr, 2); k++ }
	q = 0
	while (match(rr, /^ ? ? ?>/)) {
		rr = substr(rr, RLENGTH + 1)
		if (substr(rr, 1, 1) == " ") rr = substr(rr, 2)
		q++
	}
	if (q != oq || rr ~ /^ ? ? ?\t/) return 0
	k = lead(rr)
	if (k < 0 || k > 3) return 0
	rr = substr(rr, k + 1)
	return substr(rr, 1, length(run)) == run && rr ~ ("^" (fch == "`" ? "`" : "~") "+[ \t]*$")
}

# readtext(first): read text[1..ndoc] as one Markdown text. A Rust block
# (one rustdoc runs or compiles) ends only at a line closes() takes as its
# closing fence, so a fence-like line in it (in a string, say) is read as
# its code; any other block ends at any fence-like line, so what follows is
# read as text. Both read more where they guess. Only the lines of a block
# rustdoc runs are read for prints and skips; one it only compiles (kind()'s
# `build`) still ends only at its closing fence.
function readtext(first,    i, r, t, k, base, infence, fch, flen, run, info, kd, prevopen, code, blank, open, oq) {
	base = -1
	for (i = 1; i <= ndoc; i++) {
		k = lead(text[i])
		if (k >= 0 && (base < 0 || k < base)) base = k
	}
	if (base < 0) base = 0
	infence = 0; prevopen = 1; code = 0
	for (i = 1; i <= ndoc; i++) {
		r = text[i]
		t = r
		sub(/^[ \t>]*/, "", t)
		while (match(t " ", /^([-*+]|[0-9]+[.)])[ \t]+/)) { t = substr(t, RLENGTH + 1); sub(/^[ \t]+/, "", t) }
		if (infence) {
			if ((kd == "run" || kd == "build") ? closes(r, base, oq, fch, run) : (substr(t, 1, flen) == run && t ~ ("^" (fch == "`" ? "`" : "~") "+[ \t]*$"))) { infence = 0; prevopen = 1; continue }
			if (kd == "run") forms(docfile[i], docline[i], r)
			metavar(i)
			continue
		}
		if (t ~ /^(```|~~~)/) {
			fch = substr(t, 1, 1)
			flen = match(t, fch == "`" ? "[^`]" : "[^~]")
			flen = flen ? flen - 1 : length(t)
			run = substr(t, 1, flen)
			info = substr(t, flen + 1)
			if (!(fch == "`" && index(info, "`"))) {
				infence = 1; code = 0; open = i; oq = quotes(r)
				kd = kind(info)
				if (kd == "run" || kd == "build") out("test", docfile[i], docline[i])
				metavar(i)
				continue
			}
		}
		k = lead(r)
		blank = (k < 0)
		if (!blank && k >= base + 4 && (prevopen || code)) {
			if (!code) out("test", docfile[i], docline[i])
			code = 1
			forms(docfile[i], docline[i], r)
			metavar(i)
			continue
		}
		if (index(r, "\034")) {
			if (pre2024) mvunread(docfile[i], docline[i])
			else { nprose++; prosefile[nprose] = docfile[i]; proseline[nprose] = docline[i] }
		}
		if (!blank) code = 0
		# Indented code starts after a blank line or a heading, never inside
		# a paragraph.
		prevopen = blank || t ~ /^#/
	}
	if (infence && (kd == "run" || kd == "build") && first) out("unread", docfile[open], docline[open], "a doctest still open where the doc text the reader joined ends, so it may have split an item's doc text")
}

# metavar(i): text[i], in a code block of any kind or on its opening fence,
# holds a macro metavariable, which concatenated() marks with \034: it is
# unread there in any file. One in prose waits for filedone(), except in a
# crate older than 2024 (pre2024), where it is unread at once.
function metavar(i) {
	if (index(text[i], "\034")) mvunread(docfile[i], docline[i])
}

function mvunread(file, line) {
	if (pre2024) out("unread", file, line, "a macro metavariable in a crate whose doctested library states no edition 2024 or later: rustdoc then reports a doctest of macro-made doc text at the macro's call site, which this reader does not follow")
	else out("unread", file, line, "a macro metavariable in a code block, or in a file where this reader finds a doctest: this reader does not see what it expands to, which may open, close or fill a doctest")
}

# literal(s): the decoded text of the string literal at the start of s (its
# opening quote included), with litend the position of its closing quote in
# s, or the empty string with bad set when it does not end on this line or
# holds an escape not decoded here.
function literal(s,    i, c, v, n) {
	bad = 1
	if (substr(s, 1, 1) != "\"") return ""
	v = ""
	n = length(s)
	for (i = 2; i <= n; i++) {
		c = substr(s, i, 1)
		if (c == "\"") { bad = 0; litend = i; return v }
		if (c == "\\") {
			c = substr(s, i + 1, 1)
			i++
			if (c == "n") v = v "\n"
			else if (c == "t") v = v "\t"
			else if (c == "\\" || c == "\"" || c == "'") v = v c
			else return ""
		} else v = v c
	}
	return ""
}

# concatenated(s): the text of the concat!(...) at the start of s, or the
# empty string with bad set unless its arguments are only string literals
# literal() decodes and macro metavariables ($name), ending on this line.
# A metavariable is its word, marked with \034 for readtext(): the word
# stands as the reader's guess at text that only the macro's caller gives,
# a guess filedone() keeps only in prose of a file with no doctest, in a
# crate of edition 2024 or later. A \034 the source itself holds reads as a
# metavariable too, which can only fail the job.
function concatenated(s,    v, t) {
	bad = 1
	if (!match(s, /^concat![ \t]*\([ \t]*/)) return ""
	s = substr(s, RLENGTH + 1)
	v = ""
	while (1) {
		if (substr(s, 1, 1) == "\"") {
			t = literal(s)
			if (bad) return ""
			v = v t
			s = substr(s, litend + 1)
		} else if (match(s, /^\$[A-Za-z_][A-Za-z0-9_]*/)) {
			v = v "\034" substr(s, 1, RLENGTH)
			s = substr(s, RLENGTH + 1)
		} else { bad = 1; return "" }
		match(s, /^[ \t]*,?[ \t]*/)
		t = substr(s, 1, RLENGTH)
		s = substr(s, RLENGTH + 1)
		if (substr(s, 1, 1) == ")") { bad = 0; return v }
		if (!index(t, ",")) { bad = 1; return "" }
	}
}

# brackets(s): the `[` less the `]` of s, outside its string and char
# literals.
function brackets(s,    t, a, b) {
	t = s
	gsub(/"([^"\\]|\\.)*"/, "", t)
	gsub(/'([^'\\]|\\.)'/, "", t)
	a = gsub(/\[/, "", t)
	b = gsub(/\]/, "", t)
	return a - b
}

# attrdocword(s): s holds the word doc not followed by `(`, `)`, `]` or `,`
# (doc =, r#doc, a doc whose `=` is on another line), or a doc comment.
function attrdocword(s) {
	return (" " s " ") ~ /[^A-Za-z0-9_]doc([ \t]*[^]()A-Za-z0-9_, \t]|[ \t]*$)/ || s ~ /^[ \t]*\/(\/\/|\/!|\*\*|\*!)/
}

# attrend(): an attribute over more than one line has ended (or its file
# has): one that holds the word doc is unread.
function attrend() {
	if (inattr && attrdoc) {
		flush()
		out("unread", attrfile, attrline, "a doc attribute over more than one line, which this reader does not read")
	}
	inattr = 0; attrdoc = 0
}

FNR == 1 { attrend(); flush(); filedone(); inblock = 0; plain = 0; pendattr = 0 }

# Inside a /** or /*! comment (depth counts nested /* */).
inblock {
	s = $0; rest = s; pos = 0; cut = 0
	while (match(rest, /\/\*|\*\//)) {
		pos += RSTART
		if (substr(rest, RSTART, 2) == "/*") depth++
		else if (--depth == 0) { cut = pos; break }
		pos += 1
		rest = substr(rest, RSTART + 2)
	}
	if (cut) s = substr(s, 1, cut - 1)
	hold(s, blockkind, 1)
	if (cut) inblock = 0
	next
}

# Inside a plain /* comment: no text, and no end of the doc text.
plain {
	rest = $0
	while (match(rest, /\/\*|\*\//)) {
		if (substr(rest, RSTART, 2) == "/*") plain++
		else if (--plain == 0) break
		rest = substr(rest, RSTART + 2)
	}
	next
}

# An attribute over more than one line: its `[` and `]` are counted until
# they balance (or the file ends), and one that holds the word doc (other
# than doc( ), doc), doc], doc,) or a doc comment is unread: this reader reads
# a doc attribute only on one line. A `#` alone on its line starts one whose
# `[` is on the next.
inattr {
	if (attrdocword($0)) attrdoc = 1
	attrdepth += brackets($0)
	if (attrdepth <= 0) attrend()
	next
}
pendattr && !/^[ \t]*$/ {
	pendattr = 0
	if ($0 ~ /^[ \t]*\[/) {
		inattr = 1; attrfile = FILENAME; attrline = FNR; attrdepth = brackets($0); attrdoc = attrdocword($0)
		# A `[` line after a lone `#` is read only as an attribute that is
		# unread when it holds the word doc, closed on this line or not.
		if (attrdepth <= 0) attrend()
		next
	}
}
/^[ \t]*#!?[ \t]*$/ { pendattr = 1; next }
/^[ \t]*#!?[ \t]*\[/ && brackets($0) > 0 {
	inattr = 1; attrfile = FILENAME; attrline = FNR; attrdepth = brackets($0); attrdoc = attrdocword($0)
	next
}

/^[ \t]*\/\/\/([^\/]|$)/ || /^[ \t]*\/\/!/ {
	s = $0
	k = (s ~ /^[ \t]*\/\/!/) ? "inner" : "outer"
	sub(/^[ \t]*\/\/[\/!]/, "", s)
	hold(s, k, 0)
	next
}

/^[ \t]*\/\*[*!]/ && !/^[ \t]*\/\*\*\*/ && !/^[ \t]*\/\*\*\// {
	blockkind = ($0 ~ /^[ \t]*\/\*!/) ? "inner" : "outer"
	s = $0
	sub(/^[ \t]*\/\*[*!]/, "", s)
	rest = s; pos = 0; cut = 0; depth = 1
	while (match(rest, /\/\*|\*\//)) {
		pos += RSTART
		if (substr(rest, RSTART, 2) == "/*") depth++
		else if (--depth == 0) { cut = pos; break }
		pos += 1
		rest = substr(rest, RSTART + 2)
	}
	if (cut) s = substr(s, 1, cut - 1)
	hold(s, blockkind, 1)
	if (!cut) inblock = 1
	next
}

# A doc attribute: a line with `#` and the word doc. A line with /* or */ on
# it (a comment between tokens, or one in a string: this reader does not
# tell them apart), with the word doc more than once (another attribute,
# split or not, may be beside it), or with a doc at its end or before a //
# comment (its `=` may follow on the next line), is unread; one `doc =` with
# a one-line string literal, or a concat! concatenated() reads, is doc text;
# any other value is unread. Only a
# lone doc followed by `(`, `)`, `]` or `,` (#[doc(hidden)], #[cfg(doc)])
# carries no doc text; any other use of the word (r#doc =, say) is unread.
$0 ~ /#[ \t]*!?[ \t]*\[/ && (" " $0 " ") ~ /[^A-Za-z0-9_]doc[^A-Za-z0-9_]/ {
	s = $0
	nd = 0
	m = split(s, tok, /[^A-Za-z0-9_]+/)
	for (j = 1; j <= m; j++) if (tok[j] == "doc") nd++
	t = " " s
	n = gsub(/[\[(,][ \t]*doc[ \t]*=/, "&", t)
	if (nd == 1 && n == 0 && (" " s) ~ /[^A-Za-z0-9_#]doc[ \t]*[](),]/ && !index(s, "/*") && !index(s, "*/")) {
		# No doc text here; an attribute or code line as any other.
		if ($0 ~ /^[ \t]*#!?[ \t]*\[/) next
		flush()
		next
	}
	if (nd != 1 || n != 1 || index(s, "/*") || index(s, "*/")) {
		flush()
		out("unread", FILENAME, FNR, "a doc attribute this reader does not read (a /* or */ on its line, the word doc more than once, or `doc` and `=` apart)")
		next
	}
	sub(/.*[\[(,][ \t]*doc[ \t]*=[ \t]*/, "", s)
	k = (" " $0) ~ /#![ \t]*\[/ ? "inner" : "outer"
	v = literal(s)
	if (bad) v = concatenated(s)
	if (!bad) {
		n = split(v, part, /\n/)
		for (j = 1; j <= n; j++) hold(part[j], k, 0)
		next
	}
	flush()
	out("unread", FILENAME, FNR, "a doc attribute whose value is not a one-line string literal with only \\n, \\t, \\\\, \\\" or \\' escapes, nor a concat! of only such literals and macro metavariables")
	next
}

# What does not end an item's doc text: a blank line, an attribute, a plain
# comment (a /* one runs to its end).
/^[ \t]*$/ || /^[ \t]*#!?[ \t]*\[/ || /^[ \t]*\/\/([^\/!]|\/\/|$)/ { next }
/^[ \t]*\/\*/ {
	rest = $0; plain = 0
	while (match(rest, /\/\*|\*\//)) {
		if (substr(rest, RSTART, 2) == "/*") plain++
		else if (--plain == 0) break
		rest = substr(rest, RSTART + 2)
	}
	next
}

{ flush() }

END { attrend(); flush(); filedone() }
