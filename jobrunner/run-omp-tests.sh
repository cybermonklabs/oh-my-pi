#!/usr/bin/env bash
# run-omp-tests.sh [--check] <commit-sha> <label> <test-file>...
#
# Runs `bun test <test-file>...` at <commit-sha> of cybermonklabs/oh-my-pi in a Job of `builds-linux`
# on the MultiKueue manager, never in this pod (job-lib.sh). With --check it also runs
# `bun run check:types` in packages/coding-agent. It prints the pod's whole log and the exit codes to
# stdout, and keeps the same text in <label>.log beside this script. Progress goes to stderr.
#
# Exit status: 0 when every command it ran in the Job exited 0; else the first nonzero exit code of
# `bun test`, then of check:types; 70 when the Job gave no result; 64 on a usage error.
set -euo pipefail
. "$(dirname "${BASH_SOURCE[0]}")/job-lib.sh"

REPO=cybermonklabs/oh-my-pi
# The release whose native addon matches the tree under test: omp-<tag>-linux-x64.tar.gz, by the
# digest GitHub gives the asset. The default is the release of sami 3c770bea, whose pi-builtins (jq)
# differ from 7d9fff6d's; for a run at 7d9fff6d, 7f9a840a or d7d62f1e set
# NATIVES_TAG=v18.18.6-sami.20261202-115805 NATIVES_SHA256=2587e755c68988546a3f6d06faece34f444f270c12b3a6991f985c25d8522cd3
NATIVES_TAG=${NATIVES_TAG:-v18.18.6-sami.20261203-063141}
NATIVES_SHA256=${NATIVES_SHA256:-8413dab9cc24a16764502b46382d79e6b6acee865efd0464b8333428fe7ec861}

# Sizes: [placeholder], from the first runs, which took under a minute of work and 1.4G of disk
# (sizing.md). CPU limit is the request + 1 or more, so build-cpu-burst leaves the request alone.
CPU_REQUEST=4
CPU_LIMIT=6
MEMORY=12Gi
DISK=10Gi                            # the work tree, node_modules, bun's cache and the release archive
DEADLINE=2700                        # seconds; counts each rerun

RESULT_RE='^=== JOB RESULT bun_test_exit=([0-9]+) check_types_exit=([0-9]+|skipped) ===$'

check=0
args=()
for a in "$@"; do
  case $a in
    --check) check=1 ;;
    *) args+=("$a") ;;
  esac
done
if [ "${#args[@]}" -lt 3 ]; then
  printf 'usage: %s [--check] <commit-sha> <label> <test-file>...\n' "$(basename "$0")" >&2
  exit 64
fi
label=${args[1]}
files=("${args[@]:2}")
job_init "${args[0]}" "$label"
for f in "${files[@]}"; do
  [[ $f != -* && $f != /* ]] || code=64 die "a test file is a path from the repository root: $f"
done
sha=$(job_commit "$REPO" "${args[0]}")

# The Job's script, after POD_PRELUDE. It reads its values from the environment and the test files from its arguments.
POD_SCRIPT=$POD_PRELUDE$'\n'$(cat <<'POD'
step "clone $REPO_URL at $SHA"
git clone -q --filter=blob:none --no-checkout "$REPO_URL" omp
git -C omp cat-file -e "$SHA^{commit}" 2>/dev/null || git -C omp fetch -q origin "$SHA"
git -C omp checkout -q --detach "$SHA"
git -C omp log -1 --format='HEAD %H %cI %s'
# MERGE_SHA (optional): merge that pushed commit into the checkout here, so a merge is tested
# without pushing it; the log names the merged tree.
if [ -n "$MERGE_SHA" ]; then
  git -C omp cat-file -e "$MERGE_SHA^{commit}" 2>/dev/null || git -C omp fetch -q origin "$MERGE_SHA"
  git -C omp -c user.name=job -c user.email=job@localhost merge -q --no-edit "$MERGE_SHA"
  git -C omp log -1 --format='MERGED %H tree %T'
fi
# PATCH_B64 (optional): a unified diff, base64, applied to the index and tree here (a control that is
# never pushed); the log prints the diff and the tree it gives.
if [ -n "$PATCH_B64" ]; then
  printf '%s' "$PATCH_B64" | base64 -d > "$W/control.patch"
  echo "=== CONTROL PATCH ==="; cat "$W/control.patch"; echo "=== END CONTROL PATCH ==="
  git -C omp apply --index "$W/control.patch"
  echo "PATCHED tree $(git -C omp write-tree)"
fi

step "bun install --frozen-lockfile"
(cd omp && bun install --frozen-lockfile)

step "native addon of release $NATIVES_TAG"
curl -fsSL --retry 3 -o rel.tgz "$REPO_URL/releases/download/$NATIVES_TAG/omp-$NATIVES_TAG-linux-x64.tar.gz"
echo "$NATIVES_SHA256  rel.tgz" | sha256sum -c -
untar rel.tgz "$W/rel"
omp=$(find "$W/rel" -type f -path '*/bin/omp' -print -quit)
[ -n "$omp" ] || { echo "the release archive holds no bin/omp"; exit 1; }
chmod +x "$omp"
PI_NATIVES_DIR=$W/natives OMP_CONFIG_ROOT=$W/omphome "$omp" --help >/dev/null
n=0
for f in "$W"/natives/*/pi_natives.*.node; do
  [ -e "$f" ] || continue
  cp "$f" omp/packages/natives/native/
  n=$((n + 1))
done
[ "$n" -gt 0 ] || { echo "omp --help staged no pi_natives addon under $W/natives"; exit 1; }
ls -l "$W"/natives/*/pi_natives.*.node
rm -rf rel rel.tgz

cd "$W/omp"
# BUN_TEST_FILTER (optional): passed as `bun test -t`, a pattern of test names.
filter=()
[ -z "$BUN_TEST_FILTER" ] || filter=(-t "$BUN_TEST_FILTER")
step "bun test ${filter[*]+${filter[*]} }$*"
echo "=== JOB BEGIN bun test ==="
rc=0
bun test ${filter[@]+"${filter[@]}"} "$@" || rc=$?
echo "=== JOB END bun test: exit $rc ==="

crc=skipped
if [ "$OMP_CHECK" = 1 ]; then
  step "bun run check:types in packages/coding-agent"
  echo "=== JOB BEGIN check:types ==="
  crc=0
  (cd packages/coding-agent && bun run check:types) || crc=$?
  echo "=== JOB END check:types: exit $crc ==="
fi

step "what the run used"
du -sh "$W" 2>/dev/null | sed 's/^/disk under \/work: /' || true
echo "=== JOB RESULT bun_test_exit=$rc check_types_exit=$crc ==="
POD
)

job_setup
env=$(job_env REPO_URL "https://github.com/$REPO" SHA "$sha" OMP_CHECK "$check" \
  NATIVES_TAG "$NATIVES_TAG" NATIVES_SHA256 "$NATIVES_SHA256" MERGE_SHA "${MERGE_SHA:-}" \
  PATCH_B64 "${PATCH_B64:-}" BUN_TEST_FILTER "${BUN_TEST_FILTER:-}")
job_manifest linux-2309-omp-test- omp-bun-test "LINUX-2309 oh-my-pi bun tests: $label" "$env" "$POD_SCRIPT" "${files[@]}" > "$base.job.json"
job_run "$base.job.json" "commit $sha, label $label"

{
  job_report "$sha"
  if [ -n "$source" ]; then
    printf 'bun test exit code: %s\n' "${result[0]}"
    [ "$check" = 0 ] || printf 'check:types exit code: %s\n' "${result[1]}"
  fi
} > "$base.log"
job_finish

[ -n "$source" ] || exit 70
[ "${result[0]}" = 0 ] || exit "${result[0]}"
[ "${result[1]}" = skipped ] || [ "${result[1]}" = 0 ] || exit "${result[1]}"
