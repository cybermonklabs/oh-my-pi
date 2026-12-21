#!/usr/bin/env bash
# Row 681 on the Mac, run at the root of a checkout of its commit: the repaired test three times, then the
# old one three times. The old one is 255e0972's own zle_pty.rs, as a second test file beside the
# repaired one; it is not part of the commit. Each run prints one EVIDENCE line, and a failure does not
# end the series. Exit 0: the repaired test passed three times and the old one failed three times as
# on macos-15, so the test's line can leave known-failures.txt. Exit 1: the line stays.
set -uo pipefail
base=255e09720ea776185e7d81b2b2fe6852586b8f90 one='test(=vared_in_a_zpty_command_edits_on_the_pty)'
known='timed out waiting for the shell to read the keys'
git fetch --quiet --no-tags --depth=1 origin "$base" || exit 1
git show "$base:crates/shell/tests/zle_pty.rs" > crates/shell/tests/zle_pty_old.rs || exit 1
echo "EVIDENCE r681 host: macOS $(sw_vers -productVersion), $(uname -m), $(/bin/zsh --version)"
cargo nextest run -p omp-shell --test zle_pty --test zle_pty_old --no-run || exit 1
passed=0 failed=0 log=$(mktemp)
for n in 1 2 3; do
	rc=0
	cargo nextest run -p omp-shell --test zle_pty -E "$one" --retries 0 --success-output final > "$log" 2>&1 || rc=$?
	cat "$log"
	why=$(grep -m 1 -o 'timed out waiting for .*' "$log")
	echo "EVIDENCE r681 repaired $n/3: exit=$rc $why"
	[ "$rc" = 0 ] && ! grep -q UNCOMPARED "$log" && passed=$((passed + 1))
done
for n in 1 2 3; do
	rc=0
	cargo nextest run -p omp-shell --test zle_pty_old -E "$one" --retries 0 --success-output final > "$log" 2>&1 || rc=$?
	cat "$log"
	why=$(grep -m 1 -o 'timed out waiting for .*' "$log")
	echo "EVIDENCE r681 old $n/3: exit=$rc $why"
	[ "$rc" = 100 ] && [ "$why" = "$known" ] && failed=$((failed + 1))
done
rm -f "$log" crates/shell/tests/zle_pty_old.rs
echo "EVIDENCE r681: repaired passed $passed of 3 beside zsh, old failed $failed of 3 as on macos-15"
[ "$passed" = 3 ] && [ "$failed" = 3 ]
