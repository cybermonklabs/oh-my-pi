#!/bin/sh
# Usage: prepare-control.sh <control> <n>
# Makes the scratch copy a scratch-copy control runs on, its change one local commit (never pushed) whose message
# carries `Replay-Control: <control>` and `Replay-Control-Patch: <sha256 of controls/<control>.patch>`, which the replay
# records in every receipt, checks against the commit's tree (controls.ts `replayTreeIdentity`) and refuses in a final
# run (verdict.ts).
#   legion-phase-stall-removed, legion-trial-journal-removed: a copy of OMP_TEST_REPLAY_LEGION_ROOT's HEAD at
#     /legion/scratch/tmp/controls-legion-<n>, with that reducer's registration removed (controls/<control>.patch).
#   memory-transcript-17195b0b: a copy of this fork's HEAD at /legion/scratch/tmp/controls-fork-<n>, with
#     core.memory-transcript restored whole to fork commit 17195b0b (controls.ts `restored`), and with the two imports
#     of what that commit lacks removed (controls/memory-transcript-17195b0b.patch): the harness's, and core's
#     registration of the reducer's bound steps, so the restored reducer bounds its state with its own `bound`.
# Each copy shares its source's Git objects and dependencies; its source is only read.
here=$(CDPATH= cd -- "$(dirname -- "$0")" && pwd) || exit 2
control=${1:?control name required}
n=${2:?copy number required}
case "$n" in ''|*[!0-9]*) printf '%s\n' 'copy number must be a whole number' >&2; exit 2 ;; esac
case "$control" in
legion-phase-stall-removed|legion-trial-journal-removed)
 : "${OMP_TEST_REPLAY_LEGION_ROOT:?the Legion tree to copy is required}"
 source=$(git -C "$OMP_TEST_REPLAY_LEGION_ROOT" rev-parse --show-toplevel) || exit 2
 dest=/legion/scratch/tmp/controls-legion-$n
 ;;
memory-transcript-17195b0b)
 source=$(git -C "$here" rev-parse --show-toplevel) || exit 2
 dest=/legion/scratch/tmp/controls-fork-$n
 ;;
*) printf '%s\n' "unknown scratch-copy control: $control" >&2; exit 2 ;;
esac
[ -e "$dest" ] && { printf '%s\n' "scratch copy exists: $dest" >&2; exit 2; }
base=$(git -C "$source" rev-parse HEAD) || exit 2
git -c init.defaultBranch=replay-control clone --quiet --shared --no-checkout -- "$source" "$dest" || exit 2
git -C "$dest" checkout --quiet --detach "$base" || exit 2
# Dependencies stay the source's: the copy's root node_modules is a link (listed in the copy's own exclude file),
# except the fork's workspace links, which must name the copy's own packages.
printf '%s\n' '/node_modules' >>"$dest/.git/info/exclude"
case "$control" in
memory-transcript-17195b0b)
 mkdir "$dest/node_modules" || exit 2
 for entry in "$source"/node_modules/* "$source"/node_modules/.[!.]*; do
  [ -e "$entry" ] || continue
  if [ "$(basename -- "$entry")" = @oh-my-pi ]; then cp -a -- "$entry" "$dest/node_modules/" || exit 2
  else ln -s -- "$entry" "$dest/node_modules/" || exit 2
  fi
 done
 for native in "$source"/packages/natives/native/*.node; do
  [ -e "$native" ] && { cp -- "$native" "$dest/packages/natives/native/" || exit 2; }
 done
 git -C "$dest" checkout --quiet 17195b0b8bac5724fb184e7c42121cb143d4532b -- \
  packages/coding-agent/src/hindsight/memory-transcript.ts || exit 2
 ;;
*)
 ln -s -- "$source/node_modules" "$dest/node_modules" || exit 2
 # Each package's own node_modules holds relative links: copied, they resolve inside the copy.
 (cd "$source" && find packages -name node_modules -prune -type d) | while IFS= read -r modules; do
  mkdir -p -- "$dest/$(dirname -- "$modules")" && cp -a -- "$source/$modules" "$dest/$modules" || exit 2
 done || exit 2
 ;;
esac
git -C "$dest" apply -- "$here/controls/$control.patch" || exit 2
git -C "$dest" add -A || exit 2
patch=$(sha256sum -- "$here/controls/$control.patch") || exit 2
patch=${patch%% *}
# No hook adds to the control commit's message: its trailers are what the replay reads.
git -C "$dest" -c core.hooksPath=/dev/null -c user.name=replay-control -c user.email=replay-control@invalid \
 commit --quiet --no-verify -m "replay control $control" -m "Replay-Control: $control
Replay-Control-Patch: $patch" || exit 2
commit=$(git -C "$dest" rev-parse HEAD) || exit 2
[ -z "$(git -C "$dest" status --porcelain)" ] || { printf '%s\n' "scratch copy is not clean: $dest" >&2; exit 2; }
# The replay checks this commit with its own apply (controls.ts `controlPatchCheck`), which takes a hunk only at its own
# line numbers, where `git apply` above also takes it at an offset: a patch that no longer fits its base exactly is
# refused here, not when the control runs.
check=$(cd "$here" && bun -e 'const { replayTreeIdentity } = await import("./controls.ts");
process.stdout.write((await replayTreeIdentity(process.argv[1])).control?.patch ?? "no-control");' "$dest") || exit 2
[ "$check" = verified ] ||
 { printf '%s\n' "control commit does not verify ($check): controls/$control.patch must apply to $base at its own line numbers" >&2; exit 2; }
# The bundler resolves every static import against its module's exports without running either, so a copy whose change
# takes away a name another module imports is refused here, not when its build loads it. Left external is what the
# process that loads an entry supplies: native add-ons, Bun's modules, the CLI's legacy modules, and a plugin's host.
case "$control" in
memory-transcript-17195b0b)
 set -- packages/coding-agent/test/session/resume-replay/build.test.ts --external omp-legacy-pi-modules
 ;;
*)
 set -- packages/pi-envoy/extensions/envoy.ts packages/pi-legion/extensions/legion.ts --external '@oh-my-pi/*'
 ;;
esac
linked=$(mktemp -d) || exit 2
(cd "$dest" && bun build "$@" --target=bun --outdir="$linked/out" --external '*.node' --external 'bun:*') \
 >"$linked/log" 2>&1
code=$?
[ "$code" -eq 0 ] || printf 'the copy does not link (bun build exited %s): %s\n' "$code" \
 "$(grep -m 1 -i 'error' "$linked/log")" >&2
rm -rf -- "$linked"
[ "$code" -eq 0 ] || exit 2
printf 'control=%s\nroot=%s\nbase=%s\ncommit=%s\npatch_sha256=%s\n' "$control" "$dest" "$base" "$commit" "$patch"
case "$control" in
memory-transcript-17195b0b)
 printf 'run=%s\n' "$dest/packages/coding-agent/test/session/resume-replay/run.sh"
 ;;
*)
 printf 'OMP_TEST_REPLAY_LEGION_ROOT=%s\n' "$dest"
 printf 'OMP_TEST_RESUME_EXTENSIONS=%s\n' "$dest/packages/pi-envoy/extensions/envoy.ts:$dest/packages/pi-legion/extensions/legion.ts"
 ;;
esac
