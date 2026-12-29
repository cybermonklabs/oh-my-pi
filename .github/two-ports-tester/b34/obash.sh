#!/usr/bin/env bash
# obash for probe_b4.py: a dev-profile cargo build of the tree's shell crate (omp-shell in crates/shell, or pi-shell
# in crates/pi-shell at the published commit) with the channel of the tree's rust-toolchain.toml; TP_OBASH names it.
set -euo pipefail
ch=$(sed -n 's/^channel *= *"\(.*\)"/\1/p' "$SC_TREE/rust-toolchain.toml" | head -n 1)
[ -n "$ch" ] || { echo "::error::no channel in the tree's rust-toolchain.toml"; exit 1; }
rustup toolchain install "$ch" --profile minimal --no-self-update
export RUSTUP_TOOLCHAIN=$ch
if [ -d "$SC_TREE/crates/shell" ]; then pkg=omp-shell; else pkg=pi-shell; fi
cd "$SC_TREE"
start=$(date +%s)
cargo build --locked -p "$pkg" --bin obash > "$RUNNER_TEMP/obash-build.log" 2>&1 || { tail -n 60 "$RUNNER_TEMP/obash-build.log"; exit 1; }
echo "OBASH built ($pkg, $ch) in $(( $(date +%s) - start )) s"
mkdir -p "$RUNNER_TEMP/obash"
cp "$SC_TREE/target/debug/obash" "$RUNNER_TEMP/obash/obash"
echo "TP_OBASH=$RUNNER_TEMP/obash/obash" >> "$GITHUB_ENV"
command -v strace || { sudo apt-get -q -o Acquire::Retries=5 update > /dev/null && sudo apt-get -q -o Acquire::Retries=5 install -y --no-install-recommends strace > /dev/null; }
strace -V | head -n 1
