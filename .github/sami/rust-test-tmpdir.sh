#!/bin/sh
# Runs one test binary with a temporary directory of its own. The rust_test
# job (.github/sami/rust-test.sh) gives it to `bazel test` as --run_under, so
# each test action gets a new TMPDIR under <parent>, on the reflink
# filesystem. Bazel gives every action the one TMPDIR of the bazel command,
# and linux-sandbox starts each action in a PID namespace of its own, so two
# tests that name a path by their process id would otherwise meet in one
# directory.
# A rust_test target runs all its tests in one libtest process, and Bazel's
# timeout bounds only the whole target: a test that never ends holds it to
# that timeout, and its TIMEOUT names no test. So the binary runs under
# libtest-bound.py, which gives each test the bound the tree's
# .config/nextest.toml gives it under nextest, and fails by name, in libtest's
# own record, the tests the binary was running when it stopped making
# progress. A doctest target (its name ends in _doc_test) is a rust_doc_test:
# its executable is the bash script rules_rust's rustdoc_test_writer writes,
# whose last line runs `rustdoc --test` (under `env -`, through rules_rust's
# process_wrapper) and which takes no arguments. rustdoc runs each doctest in
# a process of its own and drops a passing one's output, so this runs that
# script with rustdoc's own options added to that line, as the macOS job's
# cargo doctest run has them: --no-capture (each doctest writes to the log
# as it runs, and rustdoc merges no doctests into one binary), libtest's JSON
# record and one thread (a doctest's output is then the lines between its
# `started` event and its result, which rust-test.sh gives it), and each
# doctest's stderr joined to its stdout (--test-runtool: process_wrapper
# relays rustdoc's stderr through a pipe, so a line that went that way could
# reach the log after its doctest's result). The runtool also writes a line
# before and after the doctest's program runs, naming a number drawn here
# (announced on the log's first line), so rust-test.sh tells the program's
# own output from rustdoc's: its compile messages (rustc's warning that gold
# linked the doctest, on every Bazel doctest) reach the log through that
# pipe, at no fixed place. The script's `env -` would also
# drop the test's environment, which every other test gets: each --test_env
# rust-test.sh gives (PATH with the reference rsync first,
# RSYNC_REFERENCE_REQUIRED=1, ...) and the TMPDIR set here (rules_rust issue
# #4209), so a doctest could skip, or pass, for want of it. So the script runs
# with `env` keeping that environment; the variables the script names still
# win. The test arguments every target gets (libtest's, for one libtest
# binary) are not rustdoc's: they are dropped, as the script always dropped
# them. A runner of another shape (another rules_rust's script, or its
# compiled doctests' runner) stops here: its log would show no doctest's
# output.
# Usage: rust-test-tmpdir.sh <parent> <test binary> [<argument>...]
set -eu
parent="$1"
shift
TMPDIR="$(mktemp -d "$parent/test.XXXXXXXX")"
export TMPDIR
case "${TEST_TARGET:-}" in
*_doc_test)
	runner="$1"
	shape=no
	if [ -f "$runner" ] && [ "$(sed -n 1p "$runner")" = '#!/usr/bin/env bash' ] && grep -qxF "exec env - \\" "$runner"; then
		case "$(sed -n '$p' "$runner")" in "'"*"'") shape=yes ;; esac
	fi
	if [ "$shape" != yes ]; then
		echo "rust-test-tmpdir.sh: $runner is not the rustdoc --test script rules_rust's rustdoc_test_writer writes, so its doctests' output cannot be read" >&2
		exit 1
	fi
	# The mark: 16 hex digits drawn for this run.
	mark="$(od -An -N8 -tx1 /dev/urandom | tr -d ' \n')"
	echo "rust-test-tmpdir.sh: each doctest's own output is between the lines $mark-begins and $mark-ends"
	rustdoc_flags="'-Zunstable-options' '--no-capture' '--test-args=-Zunstable-options --format=json --show-output --test-threads=1' '--test-runtool=/bin/sh' '--test-runtool-arg=-c' '--test-runtool-arg=echo $mark-begins; \"\$0\" 2>&1; s=\$?; echo $mark-ends; exit \$s'"
	# The script, its `env -` line keeping the environment; $(sed) drops its
	# last newline, so the options end its last line.
	script="$(sed 's/^exec env - \\$/exec env \\/' "$runner")"
	exec bash -c "$script $rustdoc_flags" "$runner"
	;;
esac
here="$(cd "$(dirname "$0")" && pwd)"
# The first-party crate directories omit the Cargo package's omp- prefix.
# Vendored crates keep their directory's package name.
package="${TEST_TARGET:-}"
package="${package#//}"
package="${package%%:*}"
case "$package" in
crates/vendor/*) package="${package##*/}" ;;
crates/*) package="omp-${package##*/}" ;;
*) package="${package##*/}" ;;
esac
exec python3 "$here/libtest-bound.py" --nextest-config "$here/../../.config/nextest.toml" \
	--package "$package" -- "$@"
