#!/usr/bin/env bash
# make-ctl.sh <base> <head> [repo-dir]: prints the sha of a new commit whose tree is <base>'s tree plus <head>'s copy
# of every row file (packages/coding-agent/test/model-route-rows*.test.ts) and row helper
# (packages/coding-agent/test/helpers/model-route-rows*.ts), parented on <base>. Built with a temporary index, so
# the work tree is untouched. Push it to legion/LINUX-2309-v6-ctl-<base>[-<suffix>] and run the rows there.
# repo-dir defaults to the current directory (any worktree of the clone that has both commits).
set -euo pipefail
base=$1 head=$2
cd "${3:-$PWD}"
idx=$(mktemp "${TMPDIR:?}/r6-ctl-idx.XXXXXX")
trap 'rm -f "$idx"' EXIT
export GIT_INDEX_FILE=$idx
git read-tree "$base"
while IFS= read -r path; do
	blob=$(git rev-parse "$head:$path")
	git update-index --add --cacheinfo "100644,$blob,$path"
done < <(git ls-tree -r --name-only "$head" packages/coding-agent/test | grep -E 'test/model-route-rows[^/]*\.test\.ts$|test/helpers/model-route-rows[^/]*\.ts$')
tree=$(git write-tree)
git commit-tree "$tree" -p "$base" \
	-m "test: c-member-tests rows of $(git rev-parse --short "$head") on $(git rev-parse --short "$base") (control)" \
	-m "Dispatch: LINUX-2309"
