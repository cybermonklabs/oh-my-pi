#!/usr/bin/env bash
# make-ctl.sh <base> <head> : a commit of <base>'s tree plus the row files and their helper at <head>,
# built with a temporary index; prints its sha. Push it to legion/LINUX-2309-v6-ctl-<base>.
set -euo pipefail
base=$1 head=$2
cd /legion/scratch/tmp/r2309w/v6-rows
idx=$(mktemp "$TMPDIR/rowsv6-idx.XXXXXX")
trap 'rm -f "$idx"' EXIT
export GIT_INDEX_FILE=$idx
git read-tree "$base"
while IFS= read -r path; do
	blob=$(git rev-parse "$head:$path")
	git update-index --add --cacheinfo "100644,$blob,$path"
done < <(git ls-tree -r --name-only "$head" packages/coding-agent/test | grep -E 'test/model-route-rows[^/]*\.test\.ts$|test/helpers/model-route-rows[^/]*\.ts$')
tree=$(git write-tree)
git commit-tree "$tree" -p "$base" -m "test: c-member-tests rows of $(git rev-parse --short "$head") on $(git rev-parse --short "$base") (control)

Dispatch: LINUX-2309"
