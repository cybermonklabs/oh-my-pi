#!/usr/bin/env bash
# The gate's scripts in the tree under test, with the tree's own lists:
#   gate-in-tree.sh <gate's .github/sami> <tree's .github/sami>
#
# The Rust gate's scripts read their lists at .github/sami in the directory
# they run in, the tree under test, so the jobs of sami-rust-test.yml put the
# gate's .github/sami there. The scripts (and the gate's own tests) are the
# gate's: those of the commit the run was started from, so a dispatch of an
# older commit runs the current gate. The lists, each *.txt file directly in
# .github/sami, are the tree's: they name the tree's own tests (the known
# failures and their flaky retries, the child entry points, the tests run
# alone or as root, the known output), so a tree is judged by its own lists,
# not by the dispatched ref's. A list the tree does not have (a tree from
# before that list, or before the gate) is the gate's. It prints where each
# list came from.
#
# It runs on macOS's bash 3.2 and BSD tools as well: rust_test_macos runs it
# before it builds bash 5.
set -eu
gate="$1"
tree="$2"
fail() {
	echo "::error title=The gate's lists::$1"
	exit 1
}
[ -d "$gate" ] || fail "$gate is not a directory"
[ -f "$gate/rust-test.sh" ] || fail "$gate has no rust-test.sh, so it is not the gate's .github/sami"
keep="$(mktemp -d)"
trap 'rm -rf -- "$keep"' EXIT
if [ -d "$tree" ]; then
	for f in "$tree"/*.txt; do
		[ -f "$f" ] || continue
		cp "$f" "$keep/"
	done
fi
rm -rf -- "$tree"
mkdir -p "$(dirname "$tree")"
cp -R "$gate" "$tree"
for f in "$gate"/*.txt; do
	[ -f "$f" ] || continue
	name="${f##*/}"
	if [ -f "$keep/$name" ]; then
		cp "$keep/$name" "$tree/$name"
		echo "$name: the tree's"
	else
		echo "$name: the gate's (the tree has none)"
	fi
done
for f in "$keep"/*.txt; do
	[ -f "$f" ] || continue
	name="${f##*/}"
	if [ ! -f "$gate/$name" ]; then
		cp "$f" "$tree/$name"
		echo "$name: the tree's (the gate has none)"
	fi
done
