#!/usr/bin/env bash
# make-control.sh <base-sha> <head-sha> <files-list>: prints a commit of <base>'s tree plus <head>'s copy of
# each test file in <files-list> and of packages/coding-agent/test/helpers, built without touching the work tree.
set -euo pipefail
base=$1 head=$2 list=$3
cd /legion/scratch/tmp/r2309w/MemberRouter2/omp
idx=$(mktemp /legion/scratch/tmp/r2309w/MemberRouter2/tmp/index.XXXXXX)
trap 'rm -f "$idx"' EXIT
export GIT_INDEX_FILE=$idx
git read-tree "$base"
{
	cat "$list"
	git ls-tree -r --name-only "$head" -- packages/coding-agent/test/helpers
} | sort -u | while read -r path; do
	blob=$(git rev-parse "$head:$path")
	git update-index --add --cacheinfo "100644,$blob,$path"
done
tree=$(git write-tree)
git -c user.name=MemberRouter2 -c user.email=legion@theorem.dev commit-tree "$tree" -p "$base" \
	-m "test: c-member-tests control: $base with the test files of $head" -m "Dispatch: LINUX-2309"
