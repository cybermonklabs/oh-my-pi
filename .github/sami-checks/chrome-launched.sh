#!/usr/bin/env bash
# chrome-launched.sh <tree> <bun> <OMP_TEST_TIMEOUT>: one CHROME line naming the Chrome the resolver selects for a
# coding-agent test: launch.ts's own choice (ensureChromiumExecutable) under the tree's test preload, in the
# environment ts.sh bunrun gives `bun test`, with PUPPETEER_EXECUTABLE_PATH (the pin, bun.sh chrome) when set. The
# preload removes the names a developer's machine sets, so the pinned build counts only when it is the one named
# here. It names a selection and that file's answer to `--version`; that a browser starts is the tests' own check
# (test/tools/chromium-probe.ts). Each outcome reads apart:
#   CHROME the resolver selects <path> (<its --version>)
#   CHROME the resolver selects <path>, which gave no answer to --version in <bound> s
#   CHROME the resolver selects <path>, whose --version exited <status>: <its output>
#   CHROME the resolver selects <path>, whose --version gave no version: <its output>
#   CHROME the resolver named no browser
#   CHROME the resolver failed: exit <status>: <its error>       (or: gave no answer in <bound> s)
# A version is a line, on stdout or stderr, that names a browser and its version (Google Chrome for Testing
# 150.0.7871.24); a wrapper's diagnostic or a blank line is none (bun.sh chrome reads it the same way). A pin the
# resolver does not select, a pin that gives no version, and a selection that is not known are a ::warning too.
# With no pin, the resolver may download a browser: this probe runs in a home of its own, before the tests stage
# or make any download, so its failure or "no browser" says so and is no verdict on the tests' browser.
# Each command's output and error go to files, so a child left behind cannot hold a read open. The
# command runs under `bash -c 'exec ... 2> <file>'`, so its stderr is a file of its own: timeout(1)'s report (-v,
# in the C locale) is read from timeout's stderr alone, and a program that prints the same words, or exits 124 or
# 137 by itself, is no time-out. SC_CHROME_RESOLVER_BOUND (300) and SC_CHROME_VERSION_BOUND (10) are the bounds in
# seconds.
set -uo pipefail
tree=$1 bun=$2 omp_timeout=$3
resolver_bound=${SC_CHROME_RESOLVER_BOUND:-300}
version_bound=${SC_CHROME_VERSION_BOUND:-10}
pin=${PUPPETEER_EXECUTABLE_PATH:-}
home=$(mktemp -d)
out=$(mktemp)
err=$(mktemp)
watchdog=$(mktemp)
trap 'rm -rf "$home" "$out" "$err" "$watchdog"' EXIT
pin_env=()
[ -n "$pin" ] && pin_env=(PUPPETEER_EXECUTABLE_PATH="$pin")

# bounded <seconds> <kill after> <cmd...>: cmd with stdout in $out, its stderr in $err, and timeout's own report in
# $watchdog; returns cmd's exit (timeout's 124, or 137 after its kill, when it stopped cmd).
bounded() {
	local bound=$1 kill_after=$2
	shift 2
	# shellcheck disable=SC2016 # the inner bash expands "$@" and "$0", not this one
	LC_ALL=C timeout -v -k "$kill_after" "$bound" bash -c 'exec "$@" 2> "$0"' "$err" "$@" < /dev/null > "$out" 2> "$watchdog"
}
timed_out() { grep -q '^timeout: sending signal' "$watchdog"; }
# The first version line of the files given, trimmed; nothing when none has one.
version_line() {
	cat "$@" | grep -m 1 -E '^[[:space:]]*[A-Za-z][A-Za-z ._()-]* [0-9]+\.[0-9]+\.[0-9]+\.[0-9]+([[:space:]]|$)' |
		sed 's/^[[:space:]]*//; s/[[:space:]]*$//' | cut -c1-200
}
# What a program said, on one line, cut short: its error lines when it printed any (bun prints source lines before
# the error), else its first lines; the files given, together.
said() {
	local text
	text=$(cat "$@" | grep -m 3 -i 'error')
	[ -n "$text" ] || text=$(cat "$@" | head -n 5)
	text=$(printf '%s' "$text" | tr '\n' ' ' | sed 's/ *$//' | cut -c1-400)
	printf '%s' "${text:-no output}"
}

problem=""
# With no pin, a failure here is a probe's before the tests' downloads, not the tests' own (see above).
before=""
[ -n "$pin" ] || before=", probed in a home of its own, before the tests stage or make any download"
(cd "$tree/packages/coding-agent" && bounded "$resolver_bound" 10 env -i PATH="$(dirname "$bun"):/usr/bin:/bin" \
	HOME="$home" OMP_TEST_TIMEOUT="$omp_timeout" ${pin_env[@]+"${pin_env[@]}"} "$bun" --preload ../../scripts/test-preload.ts \
	-e 'const { ensureChromiumExecutable } = await import("./src/tools/browser/launch.ts"); console.log(await ensureChromiumExecutable() ?? "")')
rc=$?
exe=$(tail -n 1 "$out")
selected=""
if timed_out; then
	problem="the resolver gave no answer in $resolver_bound s"
	echo "CHROME $problem$before"
elif [ "$rc" != 0 ]; then
	problem="the resolver failed: exit $rc: $(said "$err")"
	echo "CHROME the resolver failed$before: exit $rc: $(said "$err")"
elif [ -z "$exe" ]; then
	problem="the resolver named no browser"
	echo "CHROME $problem$before"
else
	selected=$exe
	bounded "$version_bound" 2 "$exe" --version
	rc=$?
	version=$(version_line "$out" "$err")
	if timed_out; then
		problem="$exe gave no answer to --version in $version_bound s"
		echo "CHROME the resolver selects $exe, which gave no answer to --version in $version_bound s"
	elif [ "$rc" != 0 ]; then
		problem="$exe exited $rc on --version"
		echo "CHROME the resolver selects $exe, whose --version exited $rc: $(said "$out" "$err")"
	elif [ -z "$version" ]; then
		problem="$exe gave no version on --version"
		echo "CHROME the resolver selects $exe, whose --version gave no version: $(said "$out" "$err")"
	else
		echo "CHROME the resolver selects $exe ($version)"
	fi
fi
if [ -n "$pin" ]; then
	if [ -z "$selected" ]; then
		echo "::warning title=Chrome::which Chrome the tests launch is not known, and the pin is $pin: $problem"
	elif [ "$selected" != "$pin" ]; then
		echo "::warning title=Chrome::the tests do not launch the pinned $pin: the resolver selects $selected"
	elif [ -n "$problem" ]; then
		echo "::warning title=Chrome::the pinned $pin does not answer: $problem"
	fi
fi
exit 0
