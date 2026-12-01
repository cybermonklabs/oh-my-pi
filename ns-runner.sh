#!/usr/bin/env bash
# Evidence only, never part of the change: cargo runs each test binary through this script in a
# build Job, as `target.x86_64-unknown-linux-gnu.runner=["bash","/work/src/ns-runner.sh"]`.
# It runs the test binary as pid 1 of a new pid namespace with its own /proc
# (`unshare --pid --fork --mount-proc`), where no process but the test binary and its own
# children is in view: as the Job's root when the kernel allows it, else as root of a new user
# namespace (`--user --map-root-user`). Before the test binary starts, it prints from inside the
# namespace each pid that /proc lists there, with its command name.
set -u
mode=
if err_root=$(unshare --pid --fork --mount-proc true 2>&1); then
  mode=(unshare --pid --fork --mount-proc)
elif err_user=$(unshare --user --map-root-user --pid --fork --mount-proc true 2>&1); then
  mode=(unshare --user --map-root-user --pid --fork --mount-proc)
else
  echo "ns-runner: unshare refused as root: ${err_root}" >&2
  echo "ns-runner: unshare refused with --user --map-root-user: ${err_user}" >&2
  echo "ns-runner: uid $(id -u); $(grep -E '^(CapEff|Seccomp):' /proc/self/status | tr '\n\t' '; ')" \
    "apparmor $(cat /proc/self/attr/current 2>/dev/null || echo none)" >&2
  exit 1
fi
echo "ns-runner: $(basename "$1") under: ${mode[*]}" >&2
# Builtins only between the namespace's start and the exec, so no other process is in view.
exec "${mode[@]}" bash -c '
  view=
  for dir in /proc/[0-9]*; do
    comm=?
    read -r comm 2>/dev/null <"$dir/comm"
    view="$view ${dir#/proc/}:$comm"
  done
  echo "ns-runner: in view in the namespace before the exec (pid:comm):$view" >&2
  exec "$@"
' ns-runner "$@"
