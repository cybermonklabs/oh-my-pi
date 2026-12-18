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
# Time. The pin's byte count comes from .github/sami/pin-sizes.txt (a pin with
# no count there fails by name before any download), never from what a response
# says. Each source has a limit for all of its tries together: its floor (90 s
# for the fork's copy, 60 s for each URL) plus the pinned size at 1 MiB/s, never
# more than 600 s (187 MB, the largest pin, gets 90 + 179 s from the fork). Past
# its floor a source keeps its turn only while it brings at least 1 MiB in each
# 30 s. A source gets up to 4 tries, 10 s apart, within its limit, each try one
# curl with a 20 s connect timeout, watched from its own start: a try that starts
# again rewrites the file from nothing, and only its own bytes count (so a retry
# that is back at the first try's size when the watchdog looks is not read as no
# progress), and each try is judged on a full window of its own (at its floor,
# or one window in when that comes later). A try is started only while the
# source's limit has time left (checked again after the wait, so a runner that
# wakes late starts nothing past it), and only before its floor until the source
# has brought a byte. When a source breaks either rule, curl is stopped, whatever
# it is doing (a stalled body or a trickle), and the next source is tried; a try
# that fails (an HTTP error, such as 503 or 404, or a connection lost) is tried
# again after the delay, under those rules. curl's own bound is the time left
# (`--max-time`), so a late watchdog cannot let a try run past its limit, and a
# try that curl ends there is reported as stopped at its limit. So a source that
# answers costs its one download (a few seconds for each pinned file in CI: a
# fixed 90 s failed the 60 MB macOS Bazel in run 50216433698); one that never
# brings a byte, or trickles below 1 MiB in 30 s, costs at most its floor (and
# the watchdog's second); one that stalls mid-body is dropped at the first
# window that holds no byte, within two windows of the stall; and one between
# those rates holds at most its limit.
#
# The job's download budget. Every call of a job shares one budget of
# FETCH_VERIFIED_JOB_SECONDS (600 in GitHub Actions; none elsewhere, or 0): the
# seconds its calls have spent are written, one line a call, to
# $RUNNER_TEMP/fetch-verified.spent (FETCH_VERIFIED_SPENT_FILE), whatever the
# call's outcome, each rounded up to the next whole second (bash counts whole
# seconds), so the file never under-counts. A source's limit is cut so that the
# budget left still holds the floor of each later source of the same call, but
# never below its own floor while the budget lasts: when the budget left is less
# than the floors still to come, the earlier source keeps its floor and the
# later ones share what is left, if anything. A call that finds the budget spent
# fails by name at once. So in the worst case a job's downloads end, in a
# fallback that gave the bytes or in a named failure, within its budget and the
# watchdog's polling (a second or two for the source a cut ends), and the rest
# of the job keeps its time. Every job that downloads sets a budget at least
# the sum of its pins' start allowances (each source's floor), so a source that
# never answers cannot cost a later source its turn (the commit's table of
# jobs); a job that sets none gets 600 s, which holds the allowances of the
# jobs that set none (one or two pins, as ci.yml's).
#
# A source whose download fails, or whose bytes have another sha256 (a wrong
# or tampered copy among them), gets a warning, and the next is tried. Exits 0
# once <destination> holds the pinned bytes, with a line that says how long the
# call took and the job's download time so far and then `<file> from <url>`;
# exits 1, with an error and no file at <destination>, when no source gave them,
# when the job's budget is spent, or when they are not the
# pinned size. Told to stop (SIGTERM, SIGINT or SIGHUP, as when a step is
# cancelled), it stops curl and the watchdog, deletes the partial download and
# exits with the signal's status (143, 130, 129).
#
# FETCH_VERIFIED_PLAN=1 prints each source's limit, as if each earlier source
# used all of its own, and downloads nothing: the commit's table comes from it.
# For the regression harness in .github/sami/tests, which runs this with no
# network and with short limits against a local server: FETCH_VERIFIED_CURL
# names the command used in place of curl; FETCH_VERIFIED_SIZES the sizes file;
# FETCH_VERIFIED_FORK_BUDGET and FETCH_VERIFIED_BUDGET the two floors,
# FETCH_VERIFIED_BOUND the bound, FETCH_VERIFIED_WINDOW the window and
# FETCH_VERIFIED_RETRY_DELAY the delay between tries, in seconds;
# FETCH_VERIFIED_TRIES the tries a source gets; FETCH_VERIFIED_MIN_BYTES the bytes
# each window must bring and FETCH_VERIFIED_MIN_RATE the rate, in bytes a second,
# the size is granted at; FETCH_VERIFIED_TRACE a file the watchdog appends each
# window's sample to (`<seconds> <bytes> <bytes in the window>`).
# FETCH_VERIFIED_SIGNAL_SELF_AT_START=1 makes this script send itself SIGTERM
# right after it starts curl and before it records curl's process id, the
# moment a signal is hardest to handle (F14).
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
here="$(cd "$(dirname "$0")" && pwd)"
curl="${FETCH_VERIFIED_CURL:-curl}"
fork_budget="${FETCH_VERIFIED_FORK_BUDGET:-90}"
budget="${FETCH_VERIFIED_BUDGET:-60}"
bound="${FETCH_VERIFIED_BOUND:-600}"
window="${FETCH_VERIFIED_WINDOW:-30}"
retry_delay="${FETCH_VERIFIED_RETRY_DELAY:-10}"
tries="${FETCH_VERIFIED_TRIES:-4}"
min_bytes="${FETCH_VERIFIED_MIN_BYTES:-1048576}"
min_rate="${FETCH_VERIFIED_MIN_RATE:-1048576}"
trace="${FETCH_VERIFIED_TRACE:-}"
sizes="${FETCH_VERIFIED_SIZES:-$here/pin-sizes.txt}"
job_seconds="${FETCH_VERIFIED_JOB_SECONDS:-}"
if [ -z "$job_seconds" ]; then
	job_seconds=0
	[ "${GITHUB_ACTIONS:-}" != true ] || job_seconds=600
fi
spent_file="${FETCH_VERIFIED_SPENT_FILE:-${RUNNER_TEMP:+$RUNNER_TEMP/fetch-verified.spent}}"
[ -n "$spent_file" ] || job_seconds=0

size=$(awk -v s="$sha" '$1 == s { print $2; exit }' "$sizes" 2>/dev/null || true)
if ! [[ "$size" =~ ^[0-9]+$ ]] || [ "$size" = 0 ]; then
	echo "::error title=$title::no byte count is pinned for sha256 $sha in $sizes, so its download cannot be timed; add its line there"
	exit 1
fi
fork="https://github.com/cybermonklabs/oh-my-pi/releases/download/ci-sources/$sha"
sources=("$fork" "$@")
floors=("$fork_budget")
for _ in "$@"; do floors+=("$budget"); done

# The job's budget left when this call started (none: a large number).
spent=0
if [ "$job_seconds" -gt 0 ] && [ -s "$spent_file" ]; then
	spent=$(awk '{ s += $1 } END { print s + 0 }' "$spent_file")
fi
left_at_start=1000000000
[ "$job_seconds" -le 0 ] || left_at_start=$((job_seconds - spent))
call_t0=$SECONDS

# limit <index> <budget left>: the seconds source <index> may take, given what is left of the job's
# budget: its floor plus the size at min_rate, at most the bound; less, when the budget left would
# not then hold the floors of the later sources, but not below its floor while the budget lasts.
limit() {
	local i="$1" left="$2" own reserve=0 j cap
	own=$((floors[i] + (size + min_rate - 1) / min_rate))
	[ "$own" -le "$bound" ] || own="$bound"
	for ((j = i + 1; j < ${#sources[@]}; j++)); do reserve=$((reserve + floors[j])); done
	cap=$((left - reserve))
	if [ "$cap" -lt "$own" ]; then
		own="$cap"
		[ "$own" -ge "${floors[i]}" ] || own="${floors[i]}"
		[ "$own" -le "$left" ] || own="$left"
	fi
	echo "$own"
}

if [ -n "${FETCH_VERIFIED_PLAN:-}" ]; then
	left="$left_at_start"
	for ((i = 0; i < ${#sources[@]}; i++)); do
		l=$(limit "$i" "$left")
		echo "PLAN $(basename -- "$dest") source $((i + 1)) of ${#sources[@]}: ${l} s (floor ${floors[i]} s, $size bytes): ${sources[i]}"
		left=$((left - l))
	done
	exit 0
fi

# Why the watchdog stopped curl, for the warning.
why="$(mktemp "${TMPDIR:-/tmp}/fetch-verified.XXXXXX")"
# GNU coreutils' sha256sum, or macOS's shasum; both check `<sha>  <file>`.
sha256=(sha256sum)
command -v sha256sum >/dev/null || sha256=(shasum -a 256)

# bounded <floor> <limit> <source floor> <source limit> <silent> <command>...: the command's exit
# status, or 143 when it was stopped at its limit or by a rule. The command is one try; <floor>
# and <limit> are the seconds left of its source's, and its clock starts with it. A watchdog in
# the background checks once a second: it stops the command with SIGTERM at its limit; with
# <silent> 1 (its source has brought no byte yet), at its floor when <destination> is still
# empty; and, from the floor on, once a window, when <destination> grew by less than min_bytes in
# the last window. The first such check is a full window into the try: at its floor, or one
# window in when the floor is nearer. It writes why to `why`, naming the source's floor and
# limit. It is stopped in turn as soon as the command ends, so a source that answers waits for
# nothing. The command is given its limit too (curl's --max-time): when it ends there first, a
# watchdog that woke late included, the try is reported as stopped at its limit. Plain bash 3.2
# (macOS's /bin/bash runs the macOS job's fetch): no `timeout`, no `wait -n`. The command's and
# the watchdog's process ids stay in `running` and `watchdog` while they run, for `stop`. bash
# cannot block a signal, so while the two are being started and their ids recorded (`starting`),
# a signal is only noted (`pending`), and handled as soon as both ids are known: no child can be
# started that `stop` does not know of.
running="" watchdog="" starting=0 pending=""
bounded() {
	local floor="$1" lim="$2" sfloor="$3" slim="$4" silent="$5" rc=0 began=$SECONDS
	shift 5
	: >"$why"
	starting=1
	"$@" &
	[ -z "${FETCH_VERIFIED_SIGNAL_SELF_AT_START:-}" ] || kill -TERM "$$"
	running=$!
	(
		trap 'kill "$nap" 2>/dev/null; wait "$nap" 2>/dev/null; exit 0' TERM
		t0=$SECONDS mark=0 next=$((floor - window))
		[ "$next" -ge 1 ] || next="$window"
		while :; do
			sleep 1 &
			nap=$!
			wait "$nap"
			t=$((SECONDS - t0))
			if [ "$t" -ge "$lim" ]; then
				echo "its limit of $slim s" >"$why"
				break
			fi
			if [ "$silent" = 1 ] && [ "$t" -ge "$floor" ]; then
				[ -s "$dest" ] || { echo "its floor of $sfloor s, and no byte from it" >"$why"; break; }
				silent=0
			fi
			[ "$t" -ge "$next" ] || continue
			now=$(wc -c <"$dest" 2>/dev/null | tr -d ' ') || now=0
			now=${now:-0}
			got=$((now - mark))
			[ -z "$trace" ] || echo "$t $now $got" >>"$trace"
			if [ "$t" -ge "$floor" ] && [ "$got" -lt "$min_bytes" ]; then
				echo "its floor of $sfloor s, then $got bytes in its last $window s, fewer than $min_bytes" >"$why"
				break
			fi
			mark=$now next=$((t + window))
		done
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
	# curl's own bound and the watchdog reach the limit in the same second: whichever ended the
	# try, a failed try is stopped at its limit, and a reason the watchdog wrote is kept.
	if [ "$rc" != 0 ] && [ ! -s "$why" ] && [ $((SECONDS - began)) -ge "$lim" ]; then echo "its limit of $slim s" >"$why"; fi
	[ "$rc" = 0 ] || [ ! -s "$why" ] || rc=143
	return "$rc"
}
# nap <seconds>: wait between tries, as a child `stop` knows of, so a signal ends the wait too.
nap() {
	starting=1
	sleep "$1" &
	running=$!
	starting=0
	# shellcheck disable=SC2086 # "<signal> <status>", two words
	[ -z "$pending" ] || stop $pending
	wait "$running" || true
	running=""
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
# shellcheck disable=SC2329 # invoked by the EXIT trap
finish() {
	rm -f -- "$why"
	[ "$job_seconds" -le 0 ] || echo "$((SECONDS - call_t0 + 1))" >>"$spent_file"
}
trap finish EXIT
trap 'signal TERM 143' TERM
trap 'signal INT 130' INT
trap 'signal HUP 129' HUP

for ((i = 0; i < ${#sources[@]}; i++)); do
	url="${sources[i]}"
	left=$((left_at_start - (SECONDS - call_t0)))
	if [ "$left" -le 0 ]; then
		rm -f -- "$dest"
		echo "::error title=$title::this job's download budget of $job_seconds s is spent ($spent s by its earlier fetches, $((SECONDS - call_t0)) s by this one), so $(basename -- "$dest") is fetched from no source from $url on"
		exit 1
	fi
	lim=$(limit "$i" "$left")
	floor="${floors[i]}"
	[ "$floor" -le "$lim" ] || floor="$lim"
	rm -f -- "$dest"
	rc=0
	t0=$SECONDS
	try=0
	brought=0
	while :; do
		try=$((try + 1))
		el=$((SECONDS - t0))
		rem=$((lim - el))
		# Checked here, after the wait too: a runner that wakes late starts no try past the
		# source's limit (which is within the job's budget left when the source began).
		if [ "$rem" -le 0 ]; then
			echo "its limit of $lim s" >"$why"
			rc=143
			break
		fi
		frem=$((floor - el))
		[ "$frem" -ge 0 ] || frem=0
		rm -f -- "$dest"
		rc=0
		# -N: curl flushes each piece it receives to <destination>, so the watchdog's size is what
		# arrived, not what left curl's stdio buffer. --max-time is the time left: the watchdog
		# names why it stops a try, and bounded() names the limit when curl got there first.
		bounded "$frem" "$rem" "$floor" "$lim" "$((1 - brought))" "$curl" -fsSLN --connect-timeout 20 --max-time "$rem" -o "$dest" "$url" || rc=$?
		[ ! -s "$dest" ] || brought=1
		# Done, stopped by the watchdog, out of tries, or no time for the delay and a try after it.
		[ "$rc" != 0 ] || break
		{ [ "$rc" = 143 ] && [ -s "$why" ]; } && break
		[ "$try" -lt "$tries" ] || break
		el=$((SECONDS - t0))
		[ $((el + retry_delay)) -lt "$lim" ] || break
		# A source that has brought no byte gets no try that would start at or past its floor, so
		# one that never answers costs at most its floor.
		if [ "$brought" = 0 ] && [ $((el + retry_delay)) -ge "$floor" ]; then
			echo "its floor of $floor s, and no byte from it" >"$why"
			rc=143
			break
		fi
		nap "$retry_delay"
	done
	if [ "$rc" = 0 ] && echo "$sha  $dest" | "${sha256[@]}" -c -; then
		got=$(wc -c <"$dest" | tr -d ' ')
		if [ "$got" != "$size" ]; then
			rm -f -- "$dest"
			echo "::error title=$title::$(basename -- "$dest") has the pinned sha256 and $got bytes, but $sizes pins $size: correct its line"
			exit 1
		fi
		took=$((SECONDS - call_t0))
		budget_note=""
		[ "$job_seconds" -le 0 ] || budget_note="; this job's downloads $((spent + took)) of $job_seconds s"
		echo "fetch-verified: $(basename -- "$dest"), $size bytes, in ${took} s$budget_note"
		echo "$(basename -- "$dest") from $url"
		exit 0
	fi
	[ "$rc" = 143 ] && [ -s "$why" ] && echo "::warning title=$title::gave up on $url after $((SECONDS - t0)) s: $(cat "$why")"
	echo "::warning title=$title::$url gave no file with sha256 $sha"
done
rm -f -- "$dest"
echo "::error title=$title::no source gave $(basename -- "$dest") with sha256 $sha"
exit 1
