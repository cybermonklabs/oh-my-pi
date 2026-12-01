#!/usr/bin/env bash
# Evidence only, never part of the change: cargo runs each test binary through this script in a
# build Job, as `target.x86_64-unknown-linux-gnu.runner=["bash","/work/src/seam-runner.sh",...]`.
# Leading NAME=VALUE arguments, then the test binary and its arguments:
#   rsync=1  builds the reference rsync 3.5.1 into /usr/local/bin once (sha256-pinned tarball,
#            without xxhash, zstd and lz4), so the rsync reference tests run instead of skipping;
#   hog=N    runs N busy loops beside the test binary, as on a busy shared host;
#   uid=N    runs the test binary as uid N and gid N (setpriv), as a CI user.
set -u
rsync=0 hog=0 uid=
while [ $# -gt 0 ]; do
  case $1 in
    rsync=*) rsync=${1#rsync=} ;;
    hog=*) hog=${1#hog=} ;;
    uid=*) uid=${1#uid=} ;;
    *) break ;;
  esac
  shift
done
want='rsync  version 3.5.1  protocol version 33'
if [ "$rsync" = 1 ] && ! /usr/local/bin/rsync --version 2>/dev/null | grep -qx "$want"; then
  (
    set -e
    d=$(mktemp -d)
    cd "$d"
    curl -fsSLo rsync.tar.gz https://download.samba.org/pub/rsync/src/rsync-3.5.1.tar.gz
    echo "c55f9c9dc10fb8bec397b399a0fdded53cc9a2d8e30891bb0d63724d25c37bef  rsync.tar.gz" | sha256sum -c - >/dev/null
    tar xzf rsync.tar.gz
    cd rsync-3.5.1
    ./configure --disable-xxhash --disable-zstd --disable-lz4 --disable-md2man --disable-idn >configure.log 2>&1 \
      || { tail -40 configure.log; exit 1; }
    make -j"$(nproc)" >make.log 2>&1 || { tail -40 make.log; exit 1; }
    make install >install.log 2>&1 || { tail -40 install.log; exit 1; }
  ) >&2 || { echo "seam-runner: the rsync 3.5.1 build failed" >&2; exit 1; }
  echo "seam-runner: built $(/usr/local/bin/rsync --version | head -n 1)" >&2
fi
pids=()
for _ in $(seq 1 "$hog"); do
  (while :; do :; done) &
  pids+=($!)
done
[ "$hog" -gt 0 ] && echo "seam-runner: $hog busy loops beside $(basename "$1")" >&2
if [ -n "$uid" ]; then
  setpriv --reuid="$uid" --regid="$uid" --clear-groups "$@"
else
  "$@"
fi
rc=$?
[ "${#pids[@]}" -gt 0 ] && kill "${pids[@]}" 2>/dev/null
exit "$rc"
