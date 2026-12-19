#!/usr/bin/env bash
# bun.sh          bun 1.4.5, the release zip whose sha256 sami-rust-test.yml's rust_test pins, on PATH:
#                 package.json names only a floor (bun@>=1.4.4), and test code runs in these jobs.
# bun.sh addon    the natives job's addon is the only addon a workspace load reads
#                 (packages/natives/native and bun's own directory: loader-state.js), as the
#                 gate kit's place_addon checks.
# bun.sh chrome   the Chrome for Testing build the tree's puppeteer-core pins (chrome.ts), as
#                 PUPPETEER_EXECUTABLE_PATH for the later steps: the browser tests run against the
#                 Chrome the tree targets, not whatever google-chrome the runner's image holds. A pin
#                 that gives no version to `--version` fails here. On the runner's google-chrome (Chromium
#                 157 and later) the tree's flags before the WebMCP backport (e60bc6f3) gave pages no
#                 WebMCP (9 browser-webmcp tests failed on it in runs 45231893264 and 45245119907).
set -euo pipefail
# bun.sh chrome runs whole under one bound (SC_CHROME_STEP_BOUND seconds, 900): the tree's installer is read
# through a pipe, which a child it leaves behind could hold open, and a step that never ends holds the job.
if [ "${1:-}" = chrome ] && [ -z "${SC_CHROME_BOUNDED:-}" ]; then
	rc=0
	SC_CHROME_BOUNDED=1 timeout -k 10 "${SC_CHROME_STEP_BOUND:-900}" bash "$0" chrome || rc=$?
	if [ "$rc" = 124 ] || [ "$rc" = 137 ]; then
		echo "::error title=Chrome::bun.sh chrome gave no answer in ${SC_CHROME_STEP_BOUND:-900} s"
		exit 1
	fi
	exit "$rc"
fi
# version_line <file>: the first line of <file> that names a browser and its version (Google Chrome for Testing
# 150.0.7871.24), trimmed; nothing when no line does. A wrapper's diagnostic or a blank line is no version.
# chrome-launched.sh reads versions the same way.
version_line() {
	grep -m 1 -E '^[[:space:]]*[A-Za-z][A-Za-z ._()-]* [0-9]+\.[0-9]+\.[0-9]+\.[0-9]+([[:space:]]|$)' "$1" |
		sed 's/^[[:space:]]*//; s/[[:space:]]*$//' | cut -c1-200 || true
}
case "${1:-install}" in
install)
	zip=$RUNNER_TEMP/bun-linux-x64.zip
	url=https://github.com/oven-sh/bun/releases/download/bun-v1.4.5/bun-linux-x64.zip
	curl -fsSL --retry 3 --retry-delay 5 -o "$zip" "$url"
	echo "94559b3b528995a49452f9f2404cec74f2efd7d06e0a000a8cd214b02c3666eb  $zip" | sha256sum -c - ||
		{ echo "::error title=bun::$url does not have the pinned sha256"; exit 1; }
	unzip -q -o -d "$RUNNER_TEMP/bun" "$zip"
	mkdir -p "$HOME/.bun/bin"
	install -m 0755 "$RUNNER_TEMP/bun/bun-linux-x64/bun" "$HOME/.bun/bin/bun"
	echo "$HOME/.bun/bin" >> "$GITHUB_PATH"
	"$HOME/.bun/bin/bun" --version
	;;
addon)
	bun=$(command -v bun)
	found=$(find "$SC_TREE/packages/natives/native" "$(dirname "$(readlink -f "$bun")")" -maxdepth 1 -name '*.node' -print | sort)
	n=$(printf '%s\n' "$found" | grep -c . || true)
	echo "ADDONS $n: $found"
	[ "$n" = 1 ] || { echo "::error title=Addon::expected exactly one addon where the loader looks, found $n"; exit 1; }
	sha256sum $found
	;;
chrome)
	exe=$(bun "$(dirname "$0")/chrome.ts" "$SC_TREE" "$RUNNER_TEMP/chrome" | tail -n 1)
	[ -x "$exe" ] || { echo "::error title=Chrome::chrome.ts gave no executable ($exe)"; exit 1; }
	# The answer goes to a file, so a child the pin leaves behind cannot hold this step open past the bound.
	out=$(mktemp)
	rc=0
	timeout -k 2 30 "$exe" --version < /dev/null > "$out" 2>&1 || rc=$?
	v=$(version_line "$out")
	if [ "$rc" != 0 ] || [ -z "$v" ]; then
		said=$(grep -m 3 '[^[:space:]]' "$out" | tr '\n' ' ' | sed 's/[[:space:]]*$//' | cut -c1-300 || true)
		echo "::error title=Chrome::the pinned $exe gave no version to --version: exit $rc: ${said:-no output}"
		exit 1
	fi
	# The runner's own google-chrome, a diagnostic only: bounded, and never a reason to hold the export.
	runner=none
	if command -v google-chrome > /dev/null; then
		timeout -k 2 "${SC_CHROME_RUNNER_BOUND:-10}" google-chrome --version < /dev/null > "$out" 2> /dev/null || true
		runner=$(version_line "$out")
		runner=${runner:-no version in ${SC_CHROME_RUNNER_BOUND:-10} s}
	fi
	rm -f -- "$out"
	echo "CHROME pinned: $v at $exe; the runner's own: $runner"
	echo "PUPPETEER_EXECUTABLE_PATH=$exe" >> "$GITHUB_ENV"
	;;
esac
