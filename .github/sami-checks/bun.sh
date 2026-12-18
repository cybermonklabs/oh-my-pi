#!/usr/bin/env bash
# bun.sh          bun 1.4.5, the release zip whose sha256 sami-rust-test.yml's rust_test pins, on PATH:
#                 package.json names only a floor (bun@>=1.4.4), and test code runs in these jobs.
# bun.sh addon    the natives job's addon is the only addon a workspace load reads
#                 (packages/natives/native and bun's own directory: loader-state.js), as the
#                 gate kit's place_addon checks.
# bun.sh chrome   the Chrome for Testing build the tree's puppeteer-core pins (chrome.ts), as
#                 PUPPETEER_EXECUTABLE_PATH for the later steps: the browser tests run against the
#                 Chrome the tree targets. The runner's own google-chrome launches with the tree's
#                 --enable-features=WebMCPTesting,DevToolsWebMCPSupport and still gives pages no
#                 WebMCP (9 browser-webmcp tests failed on it in runs 45231893264 and 45245119907).
#                 The tree's installer downloads the build from storage.googleapis.com alone; a build
#                 pinned here comes from fetch-verified.sh (the fork's copy first) into the
#                 installer's cache, where the installer finds it and downloads nothing. A build with
#                 no pin here (a tree whose puppeteer-core is not this repository's) is left to the
#                 installer, with a warning that names it.
# bun.sh browser-mirror
#                 the Chrome for Testing build utils/browsers.test.ts's network case downloads and
#                 installs (its BUILD_ID), served from 127.0.0.1 in Chrome for Testing's own layout,
#                 as OMP_TEST_BROWSER_BASE_URL for the later steps (ts.sh small passes it to the
#                 test, whose install() then downloads from it). The case downloaded it from
#                 storage.googleapis.com alone; a build pinned here comes from fetch-verified.sh (the
#                 fork's copy first), and the case still downloads, unzips and installs it over HTTP.
#                 The server runs on past this step, and the runner stops it when the job ends. A
#                 build with no pin here is left to the test's own host, with a warning that names it.
#                 FETCH_VERIFIED_DIR names the directory of fetch-verified.sh (the regression harness
#                 in .github/sami/tests runs this with a stub).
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
	cache="$RUNNER_TEMP/chrome"
	id=$(bun "$(dirname "$0")/chrome.ts" --build-id "$SC_TREE" | tail -n 1)
	case "$id" in
	"150.0.7871.24 linux")
		zip="$RUNNER_TEMP/chrome-linux64-150.0.7871.24.zip"
		bash "$(dirname "$0")/../sami/fetch-verified.sh" "Chrome for Testing 150.0.7871.24" "$zip" \
			e0dd5721ae87fc74322b370e74f815c146357ebe42af176f8eee3f788b2ec01d \
			https://storage.googleapis.com/chrome-for-testing-public/150.0.7871.24/linux64/chrome-linux64.zip
		mkdir -p "$cache/chrome/linux-150.0.7871.24"
		unzip -q -o -d "$cache/chrome/linux-150.0.7871.24" "$zip"
		;;
	*) echo "::warning title=Chrome::no fork copy is pinned for Chrome for Testing [$id]; the tree's installer downloads it from storage.googleapis.com" ;;
	esac
	exe=$(bun "$(dirname "$0")/chrome.ts" "$SC_TREE" "$cache" | tail -n 1)
	[ -x "$exe" ] || { echo "::error title=Chrome::chrome.ts gave no executable ($exe)"; exit 1; }
	echo "CHROME pinned: $("$exe" --version) at $exe; the runner's own: $(google-chrome --version 2> /dev/null || echo none)"
	echo "PUPPETEER_EXECUTABLE_PATH=$exe" >> "$GITHUB_ENV"
	;;
browser-mirror)
	id=$(sed -n 's/^const BUILD_ID = "\([^"]*\)";$/\1/p' "$SC_TREE/packages/utils/test/browsers.test.ts" | head -n 1)
	mirror="$RUNNER_TEMP/browser-mirror"
	fv="${FETCH_VERIFIED_DIR:-$(dirname "$0")/../sami}"
	case "$id" in
	123.0.6312.58)
		mkdir -p "$mirror/$id/linux64"
		bash "$fv/fetch-verified.sh" "Chrome for Testing 123.0.6312.58" "$mirror/$id/linux64/chrome-linux64.zip" \
			b020645b262a85d2cf9bc1e7be139afa175e6b7c18d38525cc4122d5ddf89771 \
			https://storage.googleapis.com/chrome-for-testing-public/123.0.6312.58/linux64/chrome-linux64.zip
		;;
	*)
		echo "::warning title=Chrome::no fork copy is pinned for the Chrome for Testing build [${id:-none}] that utils/browsers.test.ts downloads; the test downloads it from storage.googleapis.com"
		exit 0
		;;
	esac
	rm -f -- "$mirror/port"
	# Its own session where setsid exists (Linux), so the step's end does not signal it; macOS (the
	# regression harness runs there too) has no setsid, and nohup alone keeps it.
	detach=()
	command -v setsid >/dev/null && detach=(setsid)
	nohup ${detach[@]+"${detach[@]}"} python3 -c 'import functools, http.server, os, sys
h = functools.partial(http.server.SimpleHTTPRequestHandler, directory=sys.argv[1])
s = http.server.ThreadingHTTPServer(("127.0.0.1", 0), h)
with open(sys.argv[2] + ".tmp", "w") as f:
    f.write("%d %d\n" % (s.server_address[1], os.getpid()))
os.rename(sys.argv[2] + ".tmp", sys.argv[2])
s.serve_forever()' "$mirror" "$mirror/port" >"$mirror/server.log" 2>&1 </dev/null &
	for _ in $(seq 1 100); do [ -s "$mirror/port" ] && break; sleep 0.2; done
	read -r port pid <"$mirror/port" || { echo "::error title=Chrome::the mirror's server gave no port: $(cat "$mirror/server.log")"; exit 1; }
	url="http://127.0.0.1:$port"
	got=$(python3 -c 'import sys, urllib.request; print(len(urllib.request.urlopen(sys.argv[1], timeout=60).read()))' "$url/$id/linux64/chrome-linux64.zip") ||
		{ echo "::error title=Chrome::the mirror at $url does not serve $id"; exit 1; }
	echo "BROWSER-MIRROR Chrome for Testing $id at $url (server pid $pid, $got bytes)"
	echo "OMP_TEST_BROWSER_BASE_URL=$url" >> "$GITHUB_ENV"
	;;
esac
