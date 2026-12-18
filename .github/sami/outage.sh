#!/usr/bin/env bash
# outage.sh upstream|all: the outage control of sami-checks.yml (its input outage), run at the start
# of each job that downloads. It sends each outside host the gate's pinned downloads come from to
# 0.0.0.0 and :: in the hosts file, so no program on the runner reaches it, and then proves it: a
# host that answered an HTTPS request before must not answer one after, or the step fails, since a
# row that stays green through an outage that did not happen proves nothing.
#   upstream  every host of a pinned download but GitHub. The fork's copies (the release
#             ci-sources) and the pins whose upstream is a GitHub release share GitHub's hosts, so
#             they stay reachable: each pinned download must still come through, from the fork's
#             copy. One of those copies (bash53-001, a few kB) must still download, through
#             GitHub's redirect to the host that serves release assets, with the bytes its name
#             (their sha256) names (REACHABLE), or the step fails: an answer from github.com alone
#             (the redirect) is not a copy that came through.
#   all       those, and the two hosts GitHub serves a release download from, so the fork's copies
#             are unreachable too: each pinned download must fail, by name. That copy must then not
#             download (BLOCKED), or the step fails.
# When the step fails, the hosts file is put back as it was (RESTORED), so a later step that runs
# after a failure (an upload of results, say) is not cut off by an outage that was never proven.
# The tests' case OT5 fails when a pinned download's host is not in this list. registry.npmjs.org
# is not in it: every job's `bun install` reads the tree's packages from it, and its one pin is
# ci.yml's addon tarball, which no sami checks row fetches.
# OUTAGE_HOSTS_FILE names the hosts file, OUTAGE_CURL the curl, OUTAGE_CP the copy that puts the
# hosts file back, OUTAGE_FLUSH a command run in place of the resolver flush, and OUTAGE_ASSET the
# sha256 of the fork's copy to check (the regression harness in .github/sami/tests runs this on a
# file of its own, with stubs). The flush's own failure fails the step, by name: an outage control
# whose resolver cache still holds the blocked hosts' real addresses simulates no outage (the
# Linux flush, `resolvectl flush-caches`, now fails the step when resolvectl is there and fails;
# a runner with no resolvectl has no cache to flush; macOS's and Windows' flushes always failed it).
set -euo pipefail
hosts=(
	static.rust-lang.org
	ftp.gnu.org ftpmirror.gnu.org mirrors.ocf.berkeley.edu mirror.csclub.uwaterloo.ca
	www.mirrorservice.org download.samba.org downloads.sourceforge.net deb.debian.org www.zsh.org
	releases.bazel.build storage.googleapis.com
)
case "${1:-}" in
upstream) ;;
all) hosts+=(release-assets.githubusercontent.com objects.githubusercontent.com) ;;
*)
	echo "usage: outage.sh upstream|all" >&2
	exit 2
	;;
esac
mode="$1"
curl="${OUTAGE_CURL:-curl}"
cp="${OUTAGE_CP:-cp}"
file="${OUTAGE_HOSTS_FILE:-}"
if [ -z "$file" ]; then
	file=/etc/hosts
	[ -d /c/Windows/System32/drivers/etc ] && file=/c/Windows/System32/drivers/etc/hosts
fi
asset="${OUTAGE_ASSET:-1f608434364af86b9b45c8b0ea3fb3b165fb830d27697e6cdfc7ac17dee3287f}"
asset_url="https://github.com/cybermonklabs/oh-my-pi/releases/download/ci-sources/$asset"
tmp="$(mktemp -d "${TMPDIR:-/tmp}/outage.XXXXXX")"
cp "$file" "$tmp/hosts"
modified=0
# flush: the resolver's cache, so the hosts file as it now is decides; its exit status is the
# flush's. With a hosts file of the caller's own (OUTAGE_HOSTS_FILE) there is no cache to flush
# but OUTAGE_FLUSH's.
flush() {
	if [ -n "${OUTAGE_FLUSH:-}" ]; then
		$OUTAGE_FLUSH
		return
	fi
	[ -z "${OUTAGE_HOSTS_FILE:-}" ] || return 0
	case "$(uname -s)" in
	Darwin) sudo dscacheutil -flushcache && sudo killall -HUP mDNSResponder ;;
	MINGW* | MSYS* | CYGWIN*) MSYS_NO_PATHCONV=1 ipconfig /flushdns >/dev/null ;;
	*) if command -v resolvectl >/dev/null; then sudo resolvectl flush-caches; fi ;;
	esac
}
# restore: the hosts file as it was before this step. It prints RESTORED only once the file holds
# the saved copy's bytes again and the resolver's cache was flushed; otherwise an error that says
# which, and it returns 1.
# shellcheck disable=SC2329 # invoked by finish, the EXIT trap
restore() {
	local rc=0
	if [ -w "$file" ]; then "$cp" "$tmp/hosts" "$file" || rc=$?; else sudo "$cp" "$tmp/hosts" "$file" || rc=$?; fi
	if [ "$rc" != 0 ] || ! cmp -s "$tmp/hosts" "$file"; then
		echo "::error title=Outage control::could not restore $file (the copy exited $rc, and the file does not hold the bytes saved before the step): later steps run with the outage's lines still in it"
		return 1
	fi
	if ! flush; then
		echo "::error title=Outage control::restored $file, but the resolver's cache was not flushed: later steps may still resolve the blocked hosts to 0.0.0.0"
		return 1
	fi
	echo "RESTORED $file as it was before the outage step"
}
# shellcheck disable=SC2329 # invoked by the trap below
finish() {
	local rc=$?
	if [ "$rc" != 0 ] && [ "$modified" = 1 ]; then restore || true; fi
	rm -rf -- "$tmp"
	exit "$rc"
}
trap finish EXIT

# answers <url>: curl's exit status for one HTTPS request to it, 0 for any HTTP answer at all.
answers() {
	local rc=0
	"$curl" -sS -o /dev/null --connect-timeout 10 --max-time 20 "$1" 2>/dev/null || rc=$?
	echo "$rc"
}
# copy: the fork's copy of $asset, followed through GitHub's redirect: `ok <bytes>` when it came
# with the bytes its sha256 names, `other <sha256>` when it came with others, `failed <curl exit>`
# when it did not come.
copy() {
	local rc=0 got
	rm -f -- "$tmp/asset"
	"$curl" -fsSL -o "$tmp/asset" --connect-timeout 10 --max-time 60 "$asset_url" 2>/dev/null || rc=$?
	if [ "$rc" != 0 ]; then
		echo "failed $rc"
		return
	fi
	if command -v sha256sum >/dev/null; then got=$(sha256sum "$tmp/asset" | cut -d' ' -f1); else got=$(shasum -a 256 "$tmp/asset" | cut -d' ' -f1); fi
	if [ "$got" = "$asset" ]; then echo "ok $(wc -c <"$tmp/asset" | tr -d ' ')"; else echo "other $got"; fi
}

before=()
for h in "${hosts[@]}"; do before+=("$(answers "https://$h/")"); done
# Each address names itself first, so a program that asks for the name of 0.0.0.0 or :: reads the
# address, as with no outage, and not the first host sent there (pi-shell's
# zsh_mod_net_tcp_loopback_round_trip read "static.rust-lang.org" for 0.0.0.0 in run 50216820682).
lines="$(printf '0.0.0.0 0.0.0.0\n:: ::\n'; for h in "${hosts[@]}"; do printf '0.0.0.0 %s\n:: %s\n' "$h" "$h"; done)"
modified=1
if [ -w "$file" ]; then
	printf '%s\n' "$lines" >>"$file"
else
	printf '%s\n' "$lines" | sudo tee -a "$file" >/dev/null
fi
if ! flush; then
	echo "::error title=Outage control::the resolver's cache was not flushed after the hosts file changed, so the blocked hosts may still resolve: no outage is simulated"
	exit 1
fi

bad=0 i=0
for h in "${hosts[@]}"; do
	after="$(answers "https://$h/")"
	if [ "$after" = 0 ]; then
		echo "::error title=Outage control::$h still answers after the hosts file sends it to 0.0.0.0 ($file), so this job would not run through an outage of it"
		bad=1
	elif [ "${before[$i]}" = 0 ]; then
		echo "BLOCKED $h: answered before, curl exit $after after"
	else
		echo "BLOCKED $h: did not answer before either (curl exit ${before[$i]}), curl exit $after after"
	fi
	i=$((i + 1))
done
read -r how what < <(copy)
if [ "$mode" = upstream ]; then
	if [ "$how" = ok ]; then
		echo "REACHABLE $asset_url: the fork's copy came through GitHub's redirect, $what bytes with the sha256 its name gives"
	else
		echo "::error title=Outage control::the fork's copy at $asset_url did not come through ($how $what), so this is not an outage of the upstream hosts alone"
		bad=1
	fi
elif [ "$how" = failed ]; then
	echo "BLOCKED the fork's copies: $asset_url gave nothing (curl exit $what)"
else
	echo "::error title=Outage control::the fork's copy at $asset_url still downloads ($how $what), so the fork's copies are not cut off"
	bad=1
fi
echo "OUTAGE $mode: ${#hosts[@]} hosts sent to 0.0.0.0 and :: in $file"
exit "$bad"
