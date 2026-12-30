#!/usr/bin/env bash
# bun.sh          bun 1.4.5, the release zip whose sha256 sami-rust-test.yml's rust_test pins, on PATH:
#                 the same bun package.json's packageManager pins exactly (bun@1.4.5); test code runs in these jobs.
# bun.sh addon    the natives job's addon is the only addon a workspace load reads
#                 (packages/natives/native and bun's own directory: loader-state.js), as the
#                 gate kit's place_addon checks.
# bun.sh chrome   the Chrome for Testing build the tree's puppeteer-core pins (chrome.ts), for the
#                 later steps as OMP_TEST_PUPPETEER_EXECUTABLE_PATH, which a tree's test preload hands
#                 each test process as PUPPETEER_EXECUTABLE_PATH (scripts/test-env.ts testChromeEnv),
#                 and as PUPPETEER_EXECUTABLE_PATH itself, which reaches the tests only where the
#                 tree's preload keeps that name (upstream's does; a fork tree without the control strips it):
#                 the browser tests run against the Chrome the tree targets. The runner's own
#                 google-chrome gave pages no WebMCP when
#                 the tree's flags were --enable-features=WebMCPTesting,DevToolsWebMCPSupport (9
#                 browser-webmcp tests failed on it in runs 45231893264 and 45245119907); launch.ts
#                 now adds WebMCP, which Chrome 157 no longer implies from WebMCPTesting.
set -euo pipefail
case "${1:-install}" in
install)
	# The fork's own copy first, then the release (.github/sami/fetch-verified.sh).
	zip=$RUNNER_TEMP/bun-linux-x64.zip
	bash "$(dirname "$0")/../sami/fetch-verified.sh" "bun 1.4.5" "$zip" 94559b3b528995a49452f9f2404cec74f2efd7d06e0a000a8cd214b02c3666eb \
		https://github.com/oven-sh/bun/releases/download/bun-v1.4.5/bun-linux-x64.zip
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
	sha256sum "$found"
	;;
chrome)
	exe=$(bun "$(dirname "$0")/chrome.ts" "$SC_TREE" "$RUNNER_TEMP/chrome" | tail -n 1)
	[ -x "$exe" ] || { echo "::error title=Chrome::chrome.ts gave no executable ($exe)"; exit 1; }
	echo "CHROME pinned: $("$exe" --version) at $exe; the runner's own: $(google-chrome --version 2> /dev/null || echo none)"
	echo "OMP_TEST_PUPPETEER_EXECUTABLE_PATH=$exe" >> "$GITHUB_ENV"
	echo "PUPPETEER_EXECUTABLE_PATH=$exe" >> "$GITHUB_ENV"
	;;
esac
