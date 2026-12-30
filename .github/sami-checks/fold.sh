#!/usr/bin/env bash
# A directory where names fold, for the coding-agent shards: casefold.test.ts (the journal-name
# protocol's case-alias rows) runs there, and skips itself when OMP_TEST_CASEFOLD_DIR is unset. As
# host.sh makes /mnt/sc-fold for the Rust jobs: a loop-mounted ext4 made with casefold, and
# `chattr +F` on an empty directory of it, so what is made in it folds too. A runner where names
# do not fold there fails this step by name, so the row cannot skip and pass having compared nothing.
#   fold.sh    (exports OMP_TEST_CASEFOLD_DIR through GITHUB_ENV)
set -euo pipefail
fail() { echo "::error title=Folding directory::$*"; exit 1; }
img=$RUNNER_TEMP/sc-fold.img
dir=/mnt/sc-fold/tmp-runner
truncate -s 256M "$img"
mkfs.ext4 -F -q -O casefold -E encoding=utf8 "$img"
sudo mkdir -p /mnt/sc-fold
sudo mount -o loop "$img" /mnt/sc-fold
sudo install -d -o "$(id -u)" -g "$(id -g)" -m 0755 "$dir"
sudo chattr +F "$dir"
: > "$dir/fold-probe"
[ -e "$dir/FOLD-PROBE" ] || fail "names do not fold in $dir (kernel $(uname -r))"
rm -f "$dir/fold-probe"
echo "OMP_TEST_CASEFOLD_DIR=$dir" >> "$GITHUB_ENV"
echo "FOLD $dir: ext4 casefold, names fold (kernel $(uname -r))"
