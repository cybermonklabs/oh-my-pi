#!/usr/bin/env bash
# The one cargo build of the run: every test target of the root workspace, archived by
# `cargo nextest archive` for the test jobs, which build nothing. Writes the archive to $SC/up and
# the build record, the binary list (the archive's binaries-metadata.json) and the build log to
# $SC/build, which the summary reads.
set -uo pipefail
mkdir -p "$SC/up" "$SC/build"
rec=$SC/build/build.env
cd "$SC_TREE" || exit 1
{
	echo "sha=$(git rev-parse HEAD)"
	echo "image=${ImageOS:-?}/${ImageVersion:-?}"
	echo "rustc=$(rustc -V)"
	echo "nextest=$(cargo nextest --version | head -n 1)"
} > "$rec"
s=$(date +%s)
cargo nextest archive --workspace --locked --archive-file "$SC/up/tests.tar.zst" > "$SC/build/build.log" 2>&1
rc=$?
secs=$(($(date +%s) - s))
{
	echo "exit=$rc"
	echo "seconds=$secs"
	echo "compiled=$(grep -c '^ *Compiling ' "$SC/build/build.log")"
} >> "$rec"
cat "$rec"
if [ "$rc" != 0 ]; then
	grep -h -A 12 -E '^error(\[|:)' "$SC/build/build.log" | head -n 150
	exit "$rc"
fi
tar --zstd -xOf "$SC/up/tests.tar.zst" target/nextest/binaries-metadata.json > "$SC/build/binaries-metadata.json" ||
	{ echo "::error::the archive holds no target/nextest/binaries-metadata.json"; exit 1; }
python3 -c 'import json,sys; m=json.load(open(sys.argv[1])); print("BINARIES", len(m["rust-binaries"]))' "$SC/build/binaries-metadata.json"
du -k "$SC/up/tests.tar.zst" | sed 's/^/ARCHIVE KiB /'
# obash's digest, taken here where the binary is built, and carried to the test legs beside the
# archive (sc/up is the artifact): a leg that hashed the path it is about to probe would compare
# the file with itself. A digest that is not 64 hex digits is left empty, and a leg with no
# digest reads UNKNOWN rather than certifying the file at that path.
obash=$CARGO_TARGET_DIR/debug/obash
built=
if [ -f "$obash" ] && [ ! -L "$obash" ]; then
	built=$(sha256sum "$obash" 2> /dev/null | cut -d' ' -f1) || built=
	case $built in *[!0-9a-f]* | "") built= ;; esac
	[ "${#built}" -eq 64 ] || built=
fi
echo "obash_sha256=$built" > "$SC/up/build.env"
echo "OBASH sha256 [${built:-none}]"
