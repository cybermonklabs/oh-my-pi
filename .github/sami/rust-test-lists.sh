# shellcheck shell=bash
# The one reader of the rust_test jobs' lists (.github/sami/rust-test-*.txt),
# sourced by rust-test.sh, rust-test-parity.sh and
# rust-test-macos-inventory.sh, so each script reads a line the same way, and
# a malformed line fails each of them with the same message.
#
# list_entries <list file> <fields>: each entry of a list, as tab-separated
# fields. An entry line is `<first> <second>  <why>` (fields 2) or
# `<first>  <why>` (fields 1): the first field is the first word; the second
# is everything after it up to the first two spaces, so a second field with
# single spaces in it, such as a doctest's `src/lib.rs - f (line 3)`, is read
# whole; two spaces come before the why. Lines that are blank or start with
# `#` are comments. A line without its fields, or without two spaces before a
# why, is named on stderr (`<file>:<line>: <what is wrong>: <line>`), and the
# function then returns 1.
#
# list_whys <list file>: each entry of a two-field list as
# `<first>\t<second>\t<why>`, the why without the blanks (spaces or tabs)
# before it; a malformed line as for list_entries.
#
# list_marked <list file> <marker>: `<first>\t<second>` of each entry of a
# two-field list whose why, as list_whys reads it, starts with <marker>
# (`flaky: `, `opt: `); a malformed line as for list_entries. The rust_test
# job's retries (rust-test.sh) and the seed's control
# (rust-test-results-compare.sh) both read `flaky: ` lines with it, so a
# target one of them reads as flaky is one the other reads so too.
list_entries() { list_read "$1" "$2" entries ''; }
list_whys() { list_read "$1" 2 whys ''; }
list_marked() { list_read "$1" 2 marked "$2"; }
# list_read <list file> <fields> <entries|whys|marked> <marker>: the three.
list_read() {
	awk -v fields="$2" -v out="$3" -v marker="$4" '
		function malformed(what) {
			printf "%s:%d: %s: %s\n", FILENAME, FNR, what, $0 > "/dev/stderr"
			bad = 1
		}
		/^[[:space:]]*(#|$)/ { next }
		{
			line = $0
			sub(/[[:space:]]+$/, "", line)
			i = index(line, " ")
			first = (i ? substr(line, 1, i - 1) : line)
			rest = (i ? substr(line, i + 1) : "")
			if (first == "") { malformed("no first field"); next }
			if (fields == 1) {
				if (substr(rest, 1, 1) != " " || rest ~ /^ *$/) { malformed("no two spaces before its why"); next }
				print first
				next
			}
			j = index(rest, "  ")
			second = (j ? substr(rest, 1, j - 1) : rest)
			if (second == "" || second ~ /^ /) { malformed("no second field"); next }
			if (!j || substr(rest, j) ~ /^ *$/) { malformed("no two spaces before its why"); next }
			if (out == "entries") { print first "\t" second; next }
			why = substr(rest, j)
			sub(/^[[:space:]]+/, "", why)
			if (out == "whys") print first "\t" second "\t" why
			else if (index(why, marker) == 1) print first "\t" second
		}
		END { exit bad }' "$1"
}
