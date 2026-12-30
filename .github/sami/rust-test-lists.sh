# shellcheck shell=bash
# The one reader of the rust_test jobs' lists (.github/sami/rust-test-*.txt),
# sourced by rust-test.sh, rust-test-parity.sh and
# rust-test-macos-inventory.sh, so each script reads a line the same way, and
# a malformed line fails each of them with the same message.
#
# list_file <list file>: the list, read only as the regular file the tested commit holds. A list
# that is not there, or that is reached through a link, is named on stderr and the function
# returns 1: the lists are the tested commit's, so a step that judged the commit by a list it
# could not read judged it by nothing, and must say which list it is.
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
# list_marked <list file> <marker>: the entries whose why starts with <marker>
# (`flaky: `, `opt: `). The gate (rust-test.sh) and the comparison
# (rust-test-results-compare.sh) both read their `flaky: ` lines with it, so
# the gate retries a target exactly when the comparison lets its attempts
# differ.
list_file() {
	if [ -L "$1" ]; then
		echo "$1 is a link, so it is not the list the tested commit holds" >&2
		return 1
	fi
	if [ ! -f "$1" ]; then
		echo "$1 is not there, so the tested commit has no such list" >&2
		return 1
	fi
}
list_entries() {
	list_file "$1" || return 1
	awk -v fields="$2" '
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
			print first "\t" second
		}
		END { exit bad }' "$1"
}

list_marked() {
	list_file "$1" || return 1
	awk -v m="$2" '
		/^[[:space:]]*(#|$)/ { next }
		{
			line = $0
			sub(/[[:space:]]+$/, "", line)
			i = index(line, " ")
			if (!i) next
			rest = substr(line, i + 1)
			j = index(rest, "  ")
			if (!j) next
			why = substr(rest, j + 2)
			sub(/^[[:space:]]+/, "", why)
			if (index(why, m) == 1) print substr(line, 1, i - 1) "\t" substr(rest, 1, j - 1)
		}' "$1"
}
