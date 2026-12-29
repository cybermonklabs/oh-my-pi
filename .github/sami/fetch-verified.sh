#!/usr/bin/env bash
# Downloads a file whose sha256 is pinned, from the first source that gives
# exactly those bytes: rust_test's reference rsync, zsh and bash, its jj and
# its bun, and the bash rust_test_macos runs its steps with
# (.github/workflows/sami-rust-test.yml); sami-build.yml's bun; and the
# reference tools, bun and gVisor of sami-checks (.github/sami-checks).
#
# Usage: fetch-verified.sh <title> <destination> <sha256> [<url>...]
#
# The first source is the fork's own copy: the asset named <sha256> on the
# release ci-sources of cybermonklabs/oh-my-pi, which .github/sami/ci-sources.sh
# uploads from these same calls. The URLs come after it, in order. So a pin
# whose upstream hosts are all down still downloads (ftpmirror.gnu.org and
# ftp.gnu.org timed out in run 50081658008). With no URL, the fork's copy is the
# only source (ci-sources.sh check); every call in .github gives at least one,
# which ci-sources.sh list checks.
#
# Each source has a budget of wall-clock time for all of its tries together:
# 90 s for the fork's copy, 60 s for each URL. Within it, curl tries up to 4
# times, 10 s apart, each try with a 20 s connect timeout and bounded by the
# budget. When the budget runs out, curl is stopped, whatever it is doing (a
# stalled body, or a wait for a long Retry-After, which curl honours), and the
# next source is tried. So a source that answers costs its one download (under
# 2 s for each pinned file in CI), and one that does not costs at most its
# budget: a call with n URLs ends within 90 + 60 n s. A source whose download
# fails, or whose bytes have another sha256 (a wrong or tampered copy among
# them), gets a warning, and the next is tried. Exits 0 once <destination>
# holds the pinned bytes; exits 1, with an error and no file at <destination>,
# when no source gave them. Told to stop (SIGTERM, SIGINT or SIGHUP, as when a
# step is cancelled), it stops curl and the watchdog, deletes the partial
# download and exits with the signal's status (143, 130, 129).
# FETCH_VERIFIED_CURL names the command used in place of curl, and
# FETCH_VERIFIED_FORK_BUDGET and FETCH_VERIFIED_BUDGET the two budgets in
# seconds (the regression harness in .github/sami/tests runs this with no
# network, and with short budgets against a local server).
# FETCH_VERIFIED_SIGNAL_SELF_AT_START=1 is for that harness alone: this script
# sends itself SIGTERM right after it starts curl and before it records curl's
# process id, the moment a signal is hardest to handle (case F14).
set -euo pipefail
if [ "$#" -lt 3 ]; then
	echo "usage: fetch-verified.sh <title> <destination> <sha256> [<url>...]" >&2
	exit 2
fi
title="$1" dest="$2" sha="$3"
shift 3
if ! [[ "$sha" =~ ^[0-9a-f]{64}$ ]]; then
	echo "::error title=$title::$sha is not a sha256"
	exit 2
fi
curl="${FETCH_VERIFIED_CURL:-curl}"
fork_budget="${FETCH_VERIFIED_FORK_BUDGET:-90}"
budget="${FETCH_VERIFIED_BUDGET:-60}"
# GNU coreutils' sha256sum, or macOS's shasum; both check `<sha>  <file>`.
sha256=(sha256sum)
command -v sha256sum >/dev/null || sha256=(shasum -a 256)

# bounded <seconds> <command>...: the command's exit status, or 143 when it was
# stopped at <seconds>. A watchdog in the background stops it with SIGTERM; the
# watchdog is stopped in turn as soon as the command ends, so a source that
# answers waits for nothing. Plain bash 3.2 (macOS's /bin/bash runs the macOS
# job's fetch): no `timeout`, no `wait -n`. The command's and the watchdog's
# process ids stay in `running` and `watchdog` while they run, for `stop`.
# bash cannot block a signal, so while the two are being started and their ids
# recorded (`starting`), a signal is only noted (`pending`), and handled as soon
# as both ids are known: no child can be started that `stop` does not know of.
running="" watchdog="" starting=0 pending=""
bounded() {
	local secs="$1" rc=0
	shift
	starting=1
	"$@" &
	[ -z "${FETCH_VERIFIED_SIGNAL_SELF_AT_START:-}" ] || kill -TERM "$$"
	running=$!
	(
		trap 'kill "$nap" 2>/dev/null; wait "$nap" 2>/dev/null; exit 0' TERM
		sleep "$secs" &
		nap=$!
		wait "$nap"
		kill -TERM "$running" 2>/dev/null
	) >/dev/null 2>&1 &
	watchdog=$!
	starting=0
	# shellcheck disable=SC2086 # "<signal> <status>", two words
	[ -z "$pending" ] || stop $pending
	wait "$running" || rc=$?
	kill -TERM "$watchdog" 2>/dev/null || true
	wait "$watchdog" 2>/dev/null || true
	running="" watchdog=""
	return "$rc"
}

# stop <signal> <status>: this shell was told to stop (a cancelled step sends
# SIGTERM): stop curl and the watchdog, wait for both, delete the partial
# download, and exit with the signal's status, so nothing is left running and
# no unchecked bytes are left at <destination>.
# shellcheck disable=SC2329 # invoked by the traps below
stop() {
	trap - TERM INT HUP
	set +e
	[ -n "$running" ] && kill -TERM "$running" 2>/dev/null
	[ -n "$watchdog" ] && kill -TERM "$watchdog" 2>/dev/null
	[ -n "$running" ] && wait "$running" 2>/dev/null
	[ -n "$watchdog" ] && wait "$watchdog" 2>/dev/null
	rm -f -- "$dest"
	echo "::error title=$title::stopped by SIG$1; curl stopped and the partial download at $dest removed"
	exit "$2"
}
# signal <signal> <status>: a trap's handler. It defers to `bounded` while a
# child is being started, and stops at once otherwise.
# shellcheck disable=SC2329 # invoked by the traps below
signal() {
	if [ "$starting" = 1 ]; then pending="$1 $2"; else stop "$1" "$2"; fi
}
trap 'signal TERM 143' TERM
trap 'signal INT 130' INT
trap 'signal HUP 129' HUP

fork="https://github.com/cybermonklabs/oh-my-pi/releases/download/ci-sources/$sha"
for url in "$fork" "$@"; do
	secs="$budget"
	[ "$url" = "$fork" ] && secs="$fork_budget"
	rm -f -- "$dest"
	rc=0
	bounded "$secs" "$curl" -fsSL --retry 3 --retry-all-errors --retry-delay 10 --connect-timeout 20 --max-time "$secs" -o "$dest" "$url" || rc=$?
	if [ "$rc" = 0 ] && echo "$sha  $dest" | "${sha256[@]}" -c -; then
		echo "$(basename -- "$dest") from $url"
		exit 0
	fi
	[ "$rc" = 143 ] && echo "::warning title=$title::gave up on $url after $secs s, its budget"
	echo "::warning title=$title::$url gave no file with sha256 $sha"
done
rm -f -- "$dest"
echo "::error title=$title::no source gave $(basename -- "$dest") with sha256 $sha"
exit 1
