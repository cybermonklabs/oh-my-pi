#!/usr/bin/env bash
# run-legion-tests.sh <commit-sha> <label> <shell command...>
#
# Runs a shell command at <commit-sha> of cybermonklabs/legion in a Job of `builds-linux` on the
# MultiKueue manager, never in this pod (job-lib.sh). The Job fetches the commit and installs what the
# commit's CI pins: the Go its go.work names (its `toolchain` line, else its `go` line), bun 1.4.4,
# Node, jj (.github/ci-tools.yaml) and omp (.omp-pin, held to worker.Dockerfile's OMP_SHA256), and
# nats-server 2.10, the server CI's pi-legion job runs as a service. Beside it runs a sidecar of CI's
# Postgres service: the same pgvector image by digest, with the same settings. It runs `bun install
# --frozen-lockfile` at the root, starts nats-server on 127.0.0.1:4222, waits for Postgres on
# 127.0.0.1:5432, then runs the command with `bash -c` from the root, with LEGION_TEST_OMP,
# LEGION_TEST_NATS_URL, LEGION_TEST_PG_DSN, BROKER_TEST_DATABASE_URL and LEGION_E2E_PG_DSN set as in CI.
# The words of the command are joined with spaces, so quote it as one word or as several:
#
#   run-legion-tests.sh <sha> go-supervise 'cd packages/daemon && go test ./internal/supervise/ -count=1'
#   run-legion-tests.sh <sha> pi-shared bun test packages/pi-shared/src/provider-refusal.test.ts
#
# It prints the pod's whole log and the command's exit code to stdout, and keeps the same text in
# <label>.log beside this script. Progress goes to stderr. The pod has gcc but no make, no tmux, no
# Docker and no en_US.UTF-8 locale: a test that needs one skips or fails as it would on a bare box.
#
# Exit status: the command's exit code; 70 when the Job gave no result; 64 on a usage error.
set -euo pipefail
. "$(dirname "${BASH_SOURCE[0]}")/job-lib.sh"

REPO=cybermonklabs/legion
# Node beside bun, as on CI's runners: better-sqlite3's install script runs prebuild-install under the
# `node` on PATH, which refuses Bun's own node and then tries a node-gyp build the image has no `make`
# for. The version this pod's node carries; the digest from nodejs.org's SHASUMS256.txt.
NODE_VERSION=24.22.1
NODE_SHA256=eb6728e77c576a35162c122c45ccadf224d89ff00abc8dae46cc2897c6002d7c   # node-v24.22.1-linux-x64.tar.gz
# The newest 2.10 release, for CI's `nats:2.10` service (.github/ci-images.yaml); from its SHA256SUMS.
NATS_VERSION=2.10.29
NATS_SHA256=e314da74a83a1d3876db8814c27eb990fe729640fd6452025b441bcede8390da   # nats-server-v2.10.29-linux-amd64.tar.gz
# jq, which CI's runners carry and the image does not: scripts/e2e/lib/github-apps.sh quotes with it,
# and internal/api's TestLiveProofAppsReadTheLib fails without it. From the release's sha256sum.txt.
JQ_VERSION=1.8.2
JQ_SHA256=b1c22172dd303f3be49e935aa56aa48a8b7a46e0bc838b4997d3bb451495870f   # jq-linux-amd64

# CI's `services: postgres` of daemon-go: docker.io/pgvector/pgvector by the digest of
# .github/ci-images.yaml's pgvector-2358fcba row, through mirror.gcr.io (images.md); the index digest,
# which resolves per node. Its command line and its 1g /dev/shm are CI's.
PG_IMAGE=mirror.gcr.io/pgvector/pgvector@sha256:2358fcba361ed2233a5ed81b5fe4ca779ccb304120ce531a3bf51c0ed7e2bc11
PG_DSN='postgres://postgres:ci@127.0.0.1:5432/postgres?sslmode=disable'
SIDECARS=$(jq -n -c --arg image "$PG_IMAGE" '[{
  name: "postgres",
  image: $image,
  restartPolicy: "Always",
  env: [{name: "POSTGRES_PASSWORD", value: "ci"}],
  args: ["postgres", "-c", "fsync=off", "-c", "full_page_writes=off", "-c", "synchronous_commit=off",
         "-c", "max_connections=1000", "-c", "max_prepared_transactions=10"],
  volumeMounts: [{name: "shm", mountPath: "/dev/shm"}],
  resources: {
    requests: {cpu: "2", memory: "4Gi", "ephemeral-storage": "5Gi"},
    limits: {cpu: "3", memory: "4Gi", "ephemeral-storage": "5Gi"}
  }
}]')
SIDECAR_VOLUMES='[{"name": "shm", "emptyDir": {"medium": "Memory", "sizeLimit": "1Gi"}}]'

# Sizes: [placeholder], no run of this kind was measured before the first one (sizing.md). A cold Go
# test compile of packages/daemon is the large part; Postgres has its own above. CPU limit is the
# request + 1 or more, so build-cpu-burst leaves the request alone; memory request = limit.
CPU_REQUEST=8
CPU_LIMIT=10
MEMORY=16Gi
DISK=20Gi                            # the work tree, node_modules, bun's and Go's caches, the Go tree
DEADLINE=3600                        # seconds; counts each rerun

RESULT_RE='^=== JOB RESULT exit=([0-9]+) ===$'

if [ "$#" -lt 3 ]; then
  printf 'usage: %s <commit-sha> <label> <shell command...>\n' "$(basename "$0")" >&2
  exit 64
fi
label=$2
cmd=${*:3}
job_init "$1" "$label"
sha=$(job_commit "$REPO" "$1")

# The toolchains the commit names, read through GitHub before any Job exists.
bunpin=$(job_file "$REPO" "$sha" .bun-version | tr -d '[:space:]')
[ -z "$bunpin" ] || [ "$bunpin" = "$BUN_VERSION" ] ||
  code=64 die "$REPO at $sha pins bun $bunpin in .bun-version; job-lib.sh installs $BUN_VERSION: add that version's BUN_VERSION and BUN_SHA256 there"
gomod=$(job_file "$REPO" "$sha" go.work)
[ -n "$gomod" ] || gomod=$(job_file "$REPO" "$sha" packages/daemon/go.mod)
go_version=$(awk '$1 == "toolchain" { sub(/^go/, "", $2); print $2; exit }' <<<"$gomod")
[ -n "$go_version" ] || go_version=$(awk '$1 == "go" { print $2; exit }' <<<"$gomod")
[[ $go_version =~ ^[0-9]+\.[0-9]+(\.[0-9]+)?$ ]] || code=64 die "no Go version in go.work or packages/daemon/go.mod of $REPO at $sha: '$go_version'"
# The digest of the archive, from Go's own list of its downloads.
go_sha256=$(curl -fsS 'https://go.dev/dl/?mode=json&include=all' |
  jq -r --arg v "go$go_version" '.[] | select(.version == $v) | .files[] | select(.os == "linux" and .arch == "amd64" and .kind == "archive") | .sha256') || go_sha256=''
[[ $go_sha256 =~ ^[0-9a-f]{64}$ ]] || die "go.dev lists no linux-amd64 archive of go$go_version: '$go_sha256'"
# jj as CI's install-jj takes it: the x64 row of .github/ci-tools.yaml, whose digest is of the binary.
read -r jj_version jj_sha256 jj_url jj_member < <(job_file "$REPO" "$sha" .github/ci-tools.yaml |
  yq -r '.tools[] | select(.name == "jj") | [.version, .digest, .mirror_from, .mirror_member] | join(" ")' 2>/dev/null) || true
[[ ${jj_sha256:-} =~ ^[0-9a-f]{64}$ && ${jj_url:-} == https://* ]] || { say "the commit's .github/ci-tools.yaml names no jj: the Job installs none"; jj_version='' jj_sha256='' jj_url='' jj_member=''; }
# omp as CI's install-omp takes it: the release .omp-pin names, held to worker.Dockerfile's ARG OMP_SHA256.
omp_pin=$(job_file "$REPO" "$sha" .omp-pin | tr -d '[:space:]')
omp_sha256=$(job_file "$REPO" "$sha" packages/daemon/docker/worker.Dockerfile | sed -n 's/^ARG OMP_SHA256=//p' | head -n 1)
omp_url=''
# The pin's match comes last, so BASH_REMATCH holds its groups.
if [[ $omp_sha256 =~ ^[0-9a-f]{64}$ && $omp_pin =~ ^github:([A-Za-z0-9._-]+)/([A-Za-z0-9._-]+)@([A-Za-z0-9._-]+)$ ]]; then
  omp_url=https://github.com/${BASH_REMATCH[1]}/${BASH_REMATCH[2]}/releases/download/v${BASH_REMATCH[3]}/omp-v${BASH_REMATCH[3]}-linux-x64.tar.gz
else
  say "the commit pins no omp release with a digest (.omp-pin '$omp_pin', OMP_SHA256 '$omp_sha256'): the Job installs none"
  omp_sha256=''
fi

# The Job's script, after POD_PRELUDE. It reads its values from the environment.
POD_SCRIPT=$POD_PRELUDE$'\n'$(cat <<'POD'
step "go $GO_VERSION"
curl -fsSL --retry 3 -o go.tgz "https://go.dev/dl/go$GO_VERSION.linux-amd64.tar.gz"
echo "$GO_SHA256  go.tgz" | sha256sum -c -
untar go.tgz "$W"
rm -f go.tgz
export PATH=$W/go/bin:$PATH GOPATH=$W/gopath GOCACHE=$W/gocache GOTOOLCHAIN=local GOMAXPROCS=$JOBS
go version
echo "CGO_ENABLED=$(go env CGO_ENABLED) CC=$(go env CC) ($(command -v "$(go env CC)" || echo 'no C compiler on PATH'))"

step "node $NODE_VERSION"
curl -fsSL --retry 3 -o node.tgz "https://nodejs.org/dist/v$NODE_VERSION/node-v$NODE_VERSION-linux-x64.tar.gz"
echo "$NODE_SHA256  node.tgz" | sha256sum -c -
untar node.tgz "$W"
rm -f node.tgz
export PATH=$W/node-v$NODE_VERSION-linux-x64/bin:$PATH
node --version

if [ -n "$JJ_URL" ]; then
  step "jj $JJ_VERSION"
  curl -fsSL --retry 3 -o jj.tgz "$JJ_URL"
  untar jj.tgz "$W/jj-x"
  echo "$JJ_SHA256  $W/jj-x/${JJ_MEMBER#./}" | sha256sum -c -
  install -m 0755 "$W/jj-x/${JJ_MEMBER#./}" bin/jj
  rm -rf jj.tgz jj-x
  jj --version
fi

if [ -n "$OMP_URL" ]; then
  step "omp $OMP_PIN"
  curl -fsSL --retry 3 -o omp.tgz "$OMP_URL"
  echo "$OMP_SHA256  omp.tgz" | sha256sum -c -
  untar omp.tgz "$W/omp"
  rm -f omp.tgz
  LEGION_TEST_OMP=$(find "$W/omp" -type f -path '*/bin/omp' -print -quit)
  [ -n "$LEGION_TEST_OMP" ] || { echo "the omp archive holds no bin/omp"; exit 1; }
  chmod +x "$LEGION_TEST_OMP"
  export LEGION_TEST_OMP
  "$LEGION_TEST_OMP" --version
fi

step "nats-server $NATS_VERSION"
curl -fsSL --retry 3 -o nats.tgz "https://github.com/nats-io/nats-server/releases/download/v$NATS_VERSION/nats-server-v$NATS_VERSION-linux-amd64.tar.gz"
echo "$NATS_SHA256  nats.tgz" | sha256sum -c -
untar nats.tgz "$W/nats-x"
install -m 0755 "$W/nats-x/nats-server-v$NATS_VERSION-linux-amd64/nats-server" bin/nats-server
rm -rf nats.tgz nats-x
nats-server --version

step "jq $JQ_VERSION"
curl -fsSL --retry 3 -o bin/jq "https://github.com/jqlang/jq/releases/download/jq-$JQ_VERSION/jq-linux-amd64"
echo "$JQ_SHA256  bin/jq" | sha256sum -c -
chmod 0755 bin/jq
jq --version

# The commit and its history alone, with no blob before checkout: the repository's other branches
# and tags are most of what a full clone would fetch.
step "fetch $REPO_URL at $SHA"
git init -q legion
git -C legion remote add origin "$REPO_URL"
git -C legion fetch -q --filter=blob:none origin "$SHA"
git -C legion checkout -q --detach FETCH_HEAD
git -C legion log -1 --format='HEAD %H %cI %s'

cd "$W/legion"
step "bun install --frozen-lockfile"
bun install --frozen-lockfile

step "nats-server on 127.0.0.1:4222"
nats-server -a 127.0.0.1 -p 4222 > "$W/nats.log" 2>&1 &
for _ in $(seq 50); do (exec 3<>/dev/tcp/127.0.0.1/4222) 2>/dev/null && break; sleep 0.2; done
(exec 3<>/dev/tcp/127.0.0.1/4222) 2>/dev/null || { echo "nats-server is not listening on 127.0.0.1:4222:"; cat "$W/nats.log"; exit 1; }
export LEGION_TEST_NATS_URL=nats://127.0.0.1:4222

# The sidecar's server listens on TCP only once its first start's initdb is done.
step "postgres on 127.0.0.1:5432"
for _ in $(seq 120); do (exec 3<>/dev/tcp/127.0.0.1/5432) 2>/dev/null && break; sleep 1; done
if (exec 3<>/dev/tcp/127.0.0.1/5432) 2>/dev/null; then
  export LEGION_TEST_PG_DSN=$PG_DSN BROKER_TEST_DATABASE_URL=$PG_DSN LEGION_E2E_PG_DSN=$PG_DSN
else
  echo "POSTGRES IS NOT LISTENING on 127.0.0.1:5432 after 120 s: LEGION_TEST_PG_DSN stays unset"
fi
echo "LEGION_TEST_NATS_URL=$LEGION_TEST_NATS_URL LEGION_TEST_OMP=${LEGION_TEST_OMP:-unset} LEGION_TEST_PG_DSN=${LEGION_TEST_PG_DSN:-unset}"

step "$LEGION_CMD"
echo "=== JOB BEGIN command ==="
rc=0
bash -c "$LEGION_CMD" || rc=$?
echo "=== JOB END command: exit $rc ==="

step "what the run used"
du -sh "$W" 2>/dev/null | sed 's/^/disk under \/work: /' || true
echo "=== JOB RESULT exit=$rc ==="
POD
)

job_setup
env=$(job_env REPO_URL "https://github.com/$REPO" SHA "$sha" LEGION_CMD "$cmd" \
  GO_VERSION "$go_version" GO_SHA256 "$go_sha256" NODE_VERSION "$NODE_VERSION" NODE_SHA256 "$NODE_SHA256" \
  JJ_VERSION "$jj_version" JJ_SHA256 "$jj_sha256" JJ_URL "$jj_url" JJ_MEMBER "$jj_member" \
  OMP_PIN "$omp_pin" OMP_SHA256 "$omp_sha256" OMP_URL "$omp_url" \
  NATS_VERSION "$NATS_VERSION" NATS_SHA256 "$NATS_SHA256" JQ_VERSION "$JQ_VERSION" JQ_SHA256 "$JQ_SHA256" \
  PG_DSN "$PG_DSN")
job_manifest linux-2309-legion-test- legion-test "LINUX-2309 legion tests: $label" "$env" "$POD_SCRIPT" > "$base.job.json"
job_run "$base.job.json" "commit $sha, label $label, go $go_version"

{
  job_report "$sha"
  [ -z "$source" ] || printf 'command exit code: %s\n' "${result[0]}"
} > "$base.log"
job_finish

[ -n "$source" ] || exit 70
exit "${result[0]}"
