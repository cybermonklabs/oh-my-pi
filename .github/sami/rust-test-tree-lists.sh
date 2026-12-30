#!/usr/bin/env bash
# The gate's scripts and the tested commit's lists (sami-rust-test.yml, both jobs, before any
# other step reads .github/sami): run in tree/, the tested commit's checkout, beside tool/, the
# dispatch branch's. The gate's scripts read their lists at .github/sami in the directory they run
# in, so this makes the tree's .github/sami the dispatch branch's scripts (every file there but the
# lists) with the tested commit's own lists (.github/sami/*.txt): a run judges a commit by the
# entries that commit carries, and the seeded gate, the cold gate and sami-checks.yml's
# rust-test-compare (which reads its own checkout of the commit) read the same
# rust-test-known-failures.txt.
# A list is read only as the regular file the commit holds: a link at .github, at .github/sami or
# at a list would read a file the commit does not hold, and fails this step. A commit with no list
# fails it too, since nothing could judge it. A list only the dispatch branch has is not here
# afterwards: the step names it, and the script that reads it stops on it by name.
# Runs on macOS's /bin/bash 3.2 too (bash 5 is installed after it).
set -euo pipefail
sami=.github/sami
for p in .github "$sami"; do
	if [ -L "$p" ]; then
		echo "::error title=Rust test lists::$p in the tested commit is a link, so the lists under it are not the files the commit holds"
		exit 1
	fi
done
shopt -s nullglob
lists=("$sami"/*.txt)
if [ "${#lists[@]}" = 0 ]; then
	echo "::error title=Rust test lists::UNKNOWN: the tested commit has no list at $sami/*.txt, so the gate cannot judge it"
	exit 1
fi
kept="$(mktemp -d)"
trap 'rm -rf -- "$kept"' EXIT
for f in "${lists[@]}"; do
	if [ -L "$f" ] || [ ! -f "$f" ]; then
		echo "::error title=Rust test lists::$f in the tested commit is a link or no regular file, so its entries are not the ones the commit holds"
		exit 1
	fi
	cp -- "$f" "$kept/"
done
rm -rf "$sami"
cp -R ../tool/.github/sami "$sami"
rm -f "$sami"/*.txt
cp -- "$kept"/*.txt "$sami/"
echo "The gate's scripts are the dispatch branch's ($(git -C ../tool rev-parse HEAD 2>/dev/null || echo 'commit not read')), its ${#lists[@]} lists the tested commit's ($(git rev-parse HEAD 2>/dev/null || echo 'commit not read')). Its scripts against the tree's:"
git status --short -- "$sami" 2>/dev/null || echo "(git status could not read the tree)"
for f in ../tool/"$sami"/*.txt; do
	[ -e "$sami/${f##*/}" ] || echo "::warning title=Rust test lists::${f##*/} is a list of the dispatch branch that the tested commit does not have, so the gate reads it as missing"
done
