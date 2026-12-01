#!/usr/bin/env bash
# Evidence only, never part of the change: cargo runs each test binary through this script in a
# build Job, as `target.x86_64-unknown-linux-gnu.runner=["bash","/work/src/ref-runner.sh",...]`.
# Leading NAME=VALUE arguments, then the test binary and its arguments:
#   rsync=full  builds the reference rsync 3.5.1 into /usr/local/bin once, from samba.org's
#               sha256-pinned tarball, with xxhash, lz4 and zstd (Debian's -dev packages; configure
#               fails when one is missing), checks that `rsync --version` lists xxh128, lz4 and
#               zstd, and exports RSYNC_REFERENCE_REQUIRED=1 to the test binary;
#   rsync=bare  builds it without xxhash, lz4 and zstd instead (and exports nothing);
#   uid=N       runs the test binary as uid N and gid N (setpriv), as a CI user does.
set -u
rsync= uid=
while [ $# -gt 0 ]; do
  case $1 in
    rsync=*) rsync=${1#rsync=} ;;
    uid=*) uid=${1#uid=} ;;
    *) break ;;
  esac
  shift
done
want='rsync  version 3.5.1  protocol version 33'
have_all() { local v; v=$(/usr/local/bin/rsync --version 2>/dev/null) || return 1; for n in xxh128 lz4 zstd; do grep -qw "$n" <<<"$v" || return 1; done; }
built() { /usr/local/bin/rsync --version 2>/dev/null | grep -qx "$want"; }
case $rsync in
  '') ;;
  full | bare)
    if ! built || { [ "$rsync" = full ] && ! have_all; } || { [ "$rsync" = bare ] && have_all; }; then
      (
        set -e
        d=$(mktemp -d)
        cd "$d"
        flags=(--disable-md2man --disable-idn)
        if [ "$rsync" = full ]; then
          export DEBIAN_FRONTEND=noninteractive
          apt-get update -qq >apt.log 2>&1 || { tail -20 apt.log; exit 1; }
          apt-get install -y -qq --no-install-recommends libxxhash-dev liblz4-dev libzstd-dev libssl-dev >>apt.log 2>&1 \
            || { tail -20 apt.log; exit 1; }
          flags+=(--enable-xxhash --enable-zstd --enable-lz4)
        else
          flags+=(--disable-xxhash --disable-zstd --disable-lz4)
        fi
        curl -fsSLo rsync.tar.gz https://download.samba.org/pub/rsync/src/rsync-3.5.1.tar.gz
        echo "c55f9c9dc10fb8bec397b399a0fdded53cc9a2d8e30891bb0d63724d25c37bef  rsync.tar.gz" | sha256sum -c - >/dev/null
        tar xzf rsync.tar.gz
        cd rsync-3.5.1
        ./configure "${flags[@]}" >configure.log 2>&1 || { tail -40 configure.log; exit 1; }
        make -j"$(nproc)" >make.log 2>&1 || { tail -40 make.log; exit 1; }
        make install >install.log 2>&1 || { tail -40 install.log; exit 1; }
      ) >&2 || { echo "ref-runner: the rsync 3.5.1 build failed" >&2; exit 1; }
      built || { echo "ref-runner: /usr/local/bin/rsync is not 3.5.1" >&2; exit 1; }
      if [ "$rsync" = full ] && ! have_all; then echo "ref-runner: the build lacks xxh128, lz4 or zstd" >&2; exit 1; fi
      echo "ref-runner: built ($rsync) $(/usr/local/bin/rsync --version | sed -n '1p;/^Checksum list:/{n;p};/^Compress list:/{n;p}' | tr -s ' ' | paste -sd ';')" >&2
    fi
    [ "$rsync" = full ] && export RSYNC_REFERENCE_REQUIRED=1
    ;;
  *) echo "ref-runner: rsync=full or rsync=bare, not '$rsync'" >&2; exit 2 ;;
esac
echo "ref-runner: $(basename "$1") as uid ${uid:-$(id -u)}, RSYNC_REFERENCE_REQUIRED=${RSYNC_REFERENCE_REQUIRED-unset}, rsync on PATH: $(command -v rsync || echo none)" >&2
if [ -n "$uid" ]; then
  exec setpriv --reuid="$uid" --regid="$uid" --clear-groups "$@"
fi
exec "$@"
