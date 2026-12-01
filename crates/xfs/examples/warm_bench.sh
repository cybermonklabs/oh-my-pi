#!/usr/bin/env bash
# WIP measurement for can1357/oh-my-pi#21249, not part of the pull request: builds
# examples/warm_bench.rs (profile local) and times warm-cache walks of three trees: this
# checkout (node_modules ignored, as natives' glob() ignores it), its node_modules, and a
# generated tree of 111,110 entries (10^4 leaf directories four levels deep, 10 files
# each). Three processes of RUNS walks each, then the syscalls of 3 warm walks under strace.
set -uo pipefail
cd "$(dirname "$0")/../../.." || exit 1
runs=${RUNS:-20}
say() { echo "bench: $*"; }
say "commit $(git rev-parse HEAD); kernel $(uname -r); nproc $(nproc); fs $(stat -f -c %T .) at $(pwd)"
if apt-get -qq install -y --no-install-recommends strace >/dev/null 2>&1; then
  say "strace $(strace -V | head -n 1)"
else
  say "strace not installed"
fi
cargo build -q --profile local -p omp-xfs --example warm_bench || exit 1
bin=$(pwd)/target/local/examples/warm_bench
gen=$(dirname "$(pwd)")/xfs-bench-tree
rm -rf -- "$gen"
mkdir -p "$gen"/d{0..9}/d{0..9}/d{0..9}/d{0..9} || exit 1
for a in {0..9}; do touch "$gen/d$a"/d{0..9}/d{0..9}/d{0..9}/f{0..9} || exit 1; done
sleep 1
trace=$(mktemp)
for tree in . node_modules "$gen"; do
  root=$(realpath "$tree")
  flag=""
  [ "$tree" = node_modules ] && flag=--node-modules
  say "tree $root: $(find "$root" -mindepth 1 | wc -l) entries on disk, $(find "$root" -mindepth 1 -type d | wc -l) directories"
  for i in 1 2 3; do
    "$bin" "$root" "$runs" $flag || exit 1
  done
  if command -v strace >/dev/null; then
    strace -f -qq -o "$trace" "$bin" "$root" 3 $flag >/dev/null || { say "strace run failed"; continue; }
    awk -v tree="$root" '
      /xfs-bench-mark-begin/ { on = 1; next }
      /xfs-bench-mark-end/ { on = 0 }
      on && $2 ~ /^[a-z0-9_]+\(/ { n = $2; sub(/\(.*/, "", n); c[n]++; total++ }
      END {
        line = ""
        for (n in c) line = line sprintf(" %s=%.0f", n, c[n] / 3)
        printf "bench: syscalls per warm walk of %s: total=%.0f;%s\n", tree, total / 3, line
      }' "$trace"
  fi
done
rm -f -- "$trace"
rm -rf -- "$gen"
