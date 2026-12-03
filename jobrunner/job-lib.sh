# shellcheck shell=bash
# job-lib.sh: what run-omp-tests.sh and run-legion-tests.sh share. Sourced, never run.
#
# One Job in `builds-linux` on the MultiKueue manager, never work in this pod: build the manifest,
# dry-run it on the server, create it, follow its pod's log on the worker while the pod runs, fall
# back to Cloud Logging when the pod is gone, and delete the Job on exit, also when interrupted.
#
# Sources: agent-infra legion/references/heavy-work.md ("Run a Job in `builds`", "Read the log from
# Cloud Logging"), legion/references/reads.md ("The MultiKueue manager, for build Jobs"), and the
# skill running-heavy-jobs with its references images.md, sizing.md, failures.md, job-where.md,
# admission.md, storage.md.
#
# A runner sets RESULT_RE, the line its pod prints last, with one group per exit code it reports,
# then calls job_init, job_setup, job_manifest and job_run, and writes its log with job_report.
#
# The pod exits 0 once it has printed its result line, also when the work failed: a failure is a
# result, and a nonzero exit would run the work again up to backoffLimit. Read the exit codes in
# the log, never in the Job's `Complete`.

DIR=$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)
NS=builds-linux
MK=$DIR/multikueue-kubeconfig        # the manager: create, read and delete the Job
CENTRAL=$DIR/central-kubeconfig      # the worker theorem-us-central1; the worker `dispatch` is this pod's own cluster

# The mirror copy of google-cloud-cli (git, curl, python3, bash), by its index digest, which resolves
# per node; its linux/amd64 manifest is sha256:2c210c8e7f1163cecb4e0d1ca255fd1399330fb317af3babd33f3e3cab3158a4.
# The grade mirror holds no bun or Go image of the versions the repositories pin
# (agent-infra bootstrap/grade-mirror/mirror.txt), so the pod installs each from its release archive.
IMAGE=us-west1-docker.pkg.dev/theorem-agent-infra/grade-mirror/google-cloud-cli@sha256:98c1ee595323614b2047419ac313080c65c033d166eca1f8d642ea6925d47a25
BUN_VERSION=1.4.4
BUN_SHA256=bf8ccbfb2b0b80159e0f9a6d15c55317add8077534dbc6130a3edb52fccb395c   # bun-linux-x64.zip, from the release's SHASUMS256.txt

# The start of every pod script: the work tree on the pod's disk, a step marker, and bun.
POD_PRELUDE=$(cat <<'POD'
set -euo pipefail
exec 2>&1
W=/work
step() { printf '=== JOB STEP %s (t+%ss) ===\n' "$1" "$SECONDS"; }
export HOME=$W/home TMPDIR=$W/tmp BUN_INSTALL_CACHE_DIR=$W/bun-cache PATH=$W/bin:$PATH
mkdir -p "$HOME" "$TMPDIR" "$W/bin"
cd "$W"
# Python, not GNU tar: under gVisor a tar that calls openat2 fails with `Function not implemented` (images.md).
untar() {
  python3 -c '
import sys, tarfile
t = tarfile.open(sys.argv[1])
try:
    t.extractall(sys.argv[2], filter="tar")
except TypeError:
    t.extractall(sys.argv[2])
' "$1" "$2"
}

step "bun $BUN_VERSION"
curl -fsSL --retry 3 -o bun.zip "https://github.com/oven-sh/bun/releases/download/bun-v$BUN_VERSION/bun-linux-x64.zip"
echo "$BUN_SHA256  bun.zip" | sha256sum -c -
python3 -c 'import sys, zipfile; zipfile.ZipFile(sys.argv[1]).extract("bun-linux-x64/bun", sys.argv[2])' bun.zip "$W"
install -m 0755 bun-linux-x64/bun bin/bun
ln -sf bun bin/bunx                  # as Bun's own installer does: package scripts call `bunx`
rm -rf bun.zip bun-linux-x64
bun --version
POD
)

say() { printf '%s %s: %s\n' "$(date -u +%H:%M:%SZ)" "${0##*/}" "$*" >&2; }
die() { say "$*"; exit "${code:-70}"; }

# job_init <commit> <label>: checks both, and sets base, the path every file of this run starts with.
job_init() {
  [[ $1 =~ ^[0-9a-f]{7,40}$ ]] || code=64 die "the commit must be 7 to 40 hex digits: $1"
  [[ $2 =~ ^[A-Za-z0-9][A-Za-z0-9._-]*$ ]] || code=64 die "the label names files, so it takes letters, digits, '.', '_' and '-': $2"
  base=$DIR/$2
  rm -f "$base".attempt-*.log "$base.follow" "$base.follow.err" "$base.cloud"   # left by an earlier run of the same label
}

# job_commit <owner/repo> <commit>: prints the commit's full id, or stops when GitHub has no such commit.
job_commit() {
  local full
  full=$(gh api "repos/$1/commits/$2" -q .sha 2>&1) && [[ $full =~ ^[0-9a-f]{40}$ ]] ||
    code=64 die "GitHub has no commit $2 in $1: $full"
  printf '%s\n' "$full"
}

# job_file <owner/repo> <commit> <path>: prints the file at the commit, or nothing when it has none.
job_file() { gh api "repos/$1/contents/$3?ref=$2" -H 'Accept: application/vnd.github.raw' 2>/dev/null || true; }

# job_setup: the two kubeconfigs and job_where, as reads.md and the skill's job-where.md give them.
job_setup() {
  command -v gke-gcloud-auth-plugin >/dev/null || die "gke-gcloud-auth-plugin is not on PATH: install it as reads.md, 'Installing the plugin', says"
  [ -s "$MK" ] || KUBECONFIG=$MK gcloud container clusters get-credentials theorem-multikueue --region us-central1 --project theorem-agent-infra >&2
  [ -s "$CENTRAL" ] || KUBECONFIG=$CENTRAL gcloud container clusters get-credentials theorem-us-central1 --region us-central1 --project theorem-agent-infra >&2
  [ -s "$DIR/job_where.sh" ] || die "$DIR/job_where.sh is missing: it is the bash block of the skill's references/job-where.md"
  # shellcheck source=/dev/null
  . "$DIR/job_where.sh"
}

mk() { KUBECONFIG=$MK kubectl -n "$NS" "$@"; }

# job_env <name> <value> ...: prints the pairs as a container's env list.
job_env() { jq -n -c '[$ARGS.positional as $a | range(0; $a | length; 2) | {name: $a[.], value: $a[. + 1]}]' --args "$@"; }

# job_manifest <name prefix> <kind> <title> <env list> <script> [arg...]: prints the Job. The script runs
# as `bash -c`, with the args as its $1...; beside the env list from job_env it gets BUN_VERSION and
# BUN_SHA256 for POD_PRELUDE, and JOBS, the CPU limit. Reads CPU_REQUEST, CPU_LIMIT, MEMORY, DISK and DEADLINE,
# and SIDECARS and SIDECAR_VOLUMES, JSON lists that are empty unless the runner sets them: each sidecar
# is an init container with restartPolicy Always, which runs beside `build` and stops when it ends.
job_manifest() {
  local prefix=$1 kind=$2 title=$3 env=$4 script=$5
  shift 5
  jq -n \
    --arg ns "$NS" --arg image "$IMAGE" --arg prefix "$prefix" --arg kind "$kind" --arg title "$title" \
    --argjson env "$env" --arg script "$script" --arg bunVersion "$BUN_VERSION" --arg bunSha "$BUN_SHA256" \
    --arg session "${OMP_SESSION_ID:-${DISPATCH_SESSION_ID:-${PI_SESSION_ID:-}}}" \
    --arg cpuRequest "$CPU_REQUEST" --arg cpuLimit "$CPU_LIMIT" --arg memory "$MEMORY" --arg disk "$DISK" \
    --argjson deadline "$DEADLINE" \
    --argjson sidecars "${SIDECARS:-[]}" --argjson sidecarVolumes "${SIDECAR_VOLUMES:-[]}" \
    --args '
{
  apiVersion: "batch/v1",
  kind: "Job",
  metadata: {
    generateName: $prefix,
    namespace: $ns,
    labels: {owner: "linux-2309", "theorem.dev/omp-session": $session},
    annotations: {"theorem.dev/omp-session-title": $title}
  },
  spec: {
    backoffLimit: 1,                 # one rerun, for a Spot reclaim or a fetch that failed
    podReplacementPolicy: "Failed",
    ttlSecondsAfterFinished: 3600,   # the runner deletes the Job itself; this covers a runner that died
    activeDeadlineSeconds: $deadline,
    template: {
      metadata: {
        labels: {"theorem.dev/kind": $kind, "theorem.dev/omp-session": $session},
        annotations: {"theorem.dev/omp-session-title": $title, "size.theorem.dev/source": "placeholder"}
      },
      spec: {
        restartPolicy: "Never",
        automountServiceAccountToken: false,
        runtimeClassName: "gvisor",
        activeDeadlineSeconds: $deadline,
        terminationGracePeriodSeconds: 30,
        nodeSelector: {"cloud.google.com/compute-class": "spot"},   # short, and a rerun starts it again from nothing
        volumes: ([{name: "work", emptyDir: {}}] + $sidecarVolumes),   # work: a disk emptyDir, never a tmpfs (storage.md)
        initContainers: $sidecars,
        containers: [{
          name: "build",
          image: $image,
          env: ($env + [
            {name: "BUN_VERSION", value: $bunVersion}, {name: "BUN_SHA256", value: $bunSha},
            {name: "JOBS", valueFrom: {resourceFieldRef: {resource: "limits.cpu"}}}
          ]),
          command: (["/bin/bash", "-c", $script, $prefix] + $ARGS.positional),
          volumeMounts: [{name: "work", mountPath: "/work"}],
          resources: {
            requests: {cpu: $cpuRequest, memory: $memory, "ephemeral-storage": $disk},
            limits: {cpu: $cpuLimit, memory: $memory, "ephemeral-storage": $disk}
          }
        }]
      }
    }
  }
}' "$@"
}

job='' watch='' follow=''
job_cleanup() {
  [ -z "$follow" ] || kill "$follow" 2>/dev/null || true
  [ -z "$watch" ] || kill "$watch" 2>/dev/null || true
  [ -z "$job" ] || mk delete "job/$job" --ignore-not-found >&2 || say "the delete failed: delete job/$job in $NS on the manager by hand"
}

pod_fields='{.metadata.name}{" "}{.status.phase}{" "}{.status.containerStatuses[*].state}{"\n"}'
pods_of() {
  "${wk[@]}" get pods -l "batch.kubernetes.io/job-name=$job" --sort-by=.metadata.creationTimestamp -o jsonpath="{range .items[*]}$pod_fields{end}"
}

# Sets wk, the worker's kubectl, and worker from the line job_where prints once a worker runs the Job.
wk=() worker='' note=''
locate() {
  local out line
  out=$(KUBECONFIG=$MK:$CENTRAL job_where "$job" "$NS" --tail=0 2>&1) || true
  if ! line=$(grep -m1 '^== ' <<<"$out"); then
    note=$(grep -m1 -E '^(queued:|no Workload yet)' <<<"$out") || note=$(tail -n 2 <<<"$out")
    return 1
  fi
  worker=$(sed -n 's/^== worker \([^,]*\), read with: .*/\1/p' <<<"$line")
  read -r -a wk <<<"${line#*read with: }"
}

# Sets result to the groups of RESULT_RE in the result line of a log file.
result=()
parse_result() {
  local l
  l=$(grep -E -m1 "$RESULT_RE" "$1") || return 1
  [[ $l =~ $RESULT_RE ]] || return 1
  result=("${BASH_REMATCH[@]:1}")
}

# Cloud Logging keeps a build Job's log after Kueue deleted the pod (heavy-work.md, "Read the log
# from Cloud Logging"). The token goes to curl on fd 3, so no argument holds it.
logs() {
  bash -s -- "$@" <<'LOGS_PAGE_READ'
set -o pipefail
tok=$(curl -s -H 'Metadata-Flavor: Google' http://metadata.google.internal/computeMetadata/v1/instance/service-accounts/default/token | jq -r .access_token)
jq -n --arg f "$1" --arg o "$2" --argjson n "$3" --arg p "$4" '{resourceNames: ["projects/theorem-agent-infra"], filter: $f, orderBy: $o, pageSize: $n} + if $p == "" then {} else {pageToken: $p} end' | curl -sS -H @/dev/fd/3 -H 'Content-Type: application/json' -d @- https://logging.googleapis.com/v2/entries:list 3<<EOF
Authorization: Bearer $tok
EOF
LOGS_PAGE_READ
}
# Writes to $1 the log of the newest pod of the Job that wrote a line, and names that pod in cl_pod.
cl_pod=''
cloud_log() {
  local q r n='' p=''
  q='resource.type="k8s_container" resource.labels.namespace_name="'"$NS"'" resource.labels.container_name="build" labels."k8s-pod/job-name"="'"$job"'" timestamp>="'"$(date -u -d '2 days ago' +%FT%TZ)"'"'
  while r=$(logs "$q" 'timestamp desc' 1 "$p"); do
    n=$(jq -r '.entries[0].resource.labels.pod_name // empty' <<<"$r") || return 1
    p=$(jq -r '.nextPageToken // empty' <<<"$r")
    [ -z "$n" ] && [ -n "$p" ] || break
  done
  [ -n "$n" ] || return 1
  cl_pod=$n
  : > "$1"
  p=''
  while r=$(logs "$q resource.labels.pod_name=\"$n\"" 'timestamp asc' 1000 "$p") && jq -e 'has("error") | not' >/dev/null <<<"$r"; do
    jq -r '.entries[]? | .textPayload // (.jsonPayload | tojson) | sub("\n$"; "")' <<<"$r" >> "$1"
    p=$(jq -r '.nextPageToken // empty' <<<"$r")
    [ -n "$p" ] || return 0
  done
  return 1
}

# job_run <manifest file> <what, for the progress line>: runs the Job to its result. Sets job, worker,
# pod, conds, admitted, source (empty when no pod printed a result line) and result, and leaves the
# log of the pod it judged in $base.follow.
declare -A ended=()                  # pods that ended with no result line
pod='' conds='' source='' admitted=''
job_run() {
  local managed watched='' last='' line p phase state
  managed=$(mk create --dry-run=server -f "$1" -o jsonpath='{.spec.managedBy}') || die "the manager's server dry run refused $1"
  [ "$managed" = kueue.x-k8s.io/multikueue ] || die "the server dry run printed spec.managedBy '$managed', not kueue.x-k8s.io/multikueue: nothing created"

  trap job_cleanup EXIT
  trap 'exit 130' INT
  trap 'exit 143' TERM
  job=$(mk create -f "$1" -o jsonpath='{.metadata.name}')
  say "created job/$job in $NS on the manager ($2)"

  : > "$base.pods"
  while :; do
    if ! conds=$(mk get "job/$job" -o jsonpath='{.status.conditions[?(@.status=="True")].type}' 2>&1); then
      case $conds in
        *NotFound*) say "job/$job is gone from the manager: $conds"; break ;;
        *) say "the read of job/$job failed, reading again: $conds"; sleep 10; continue ;;
      esac
    fi
    case " $conds " in
      *" Complete "* | *" Failed "*) say "job/$job ended on the manager with no result line followed: $conds"; break ;;
    esac
    if ! locate; then
      say "no worker runs job/$job yet: $note"
      sleep 10
      continue
    fi
    if [ "$watched" != "$worker" ]; then
      [ -z "$watch" ] || kill "$watch" 2>/dev/null || true
      "${wk[@]}" get pods -l "batch.kubernetes.io/job-name=$job" --watch -o jsonpath="$pod_fields" >> "$base.pods" 2>/dev/null &
      watch=$!
      watched=$worker
      [ -n "$admitted" ] || admitted=$SECONDS
      say "worker ${worker:-of this context} runs it; read with: ${wk[*]}"
    fi
    line=$(pods_of | awk 'NF { l = $0 } END { print l }') || line=''
    read -r p phase state <<<"$line" || true
    if [ -z "${p:-}" ] || [ -n "${ended[$p]:-}" ]; then
      sleep 5
      continue
    fi
    case $state in
      *'"running"'* | *'"terminated"'*) ;;
      *)
        [ "$line" = "$last" ] || say "pod/$p: $phase ${state:-with no container state yet}"
        last=$line
        sleep 5
        continue
        ;;
    esac
    pod=$p
    say "following the log of pod/$pod"
    "${wk[@]}" logs -f -c build "pod/$pod" > "$base.follow" 2> "$base.follow.err" &
    follow=$!
    wait "$follow" || true
    follow=''
    if parse_result "$base.follow"; then
      source="the follow of pod/$pod"
      break
    fi
    # No result line. A follow of a running container can return early, and a container can end
    # between two reads, so read the state, and a pod that ended once more without -f.
    state=$(pods_of | awk -v p="$pod" '$1 == p { print $3 }') || state=''
    case $state in
      *'"terminated"'*)
        "${wk[@]}" logs -c build "pod/$pod" > "$base.follow" 2> "$base.follow.err" || true
        if parse_result "$base.follow"; then
          source="the log of pod/$pod, read after its container ended"
          break
        fi
        ended[$pod]=1
        cp "$base.follow" "$base.attempt-$pod.log"
        say "pod/$pod ended with no result line: $state"
        say "its log is $base.attempt-$pod.log; waiting for the Job's next pod or its end"
        ;;
      *) say "the follow of pod/$pod returned with no result line; reading the pods again" ;;
    esac
    sleep 3
  done

  # Only for a pod whose whole log no read above took: one that Kueue deleted before or during its follow.
  if [ -z "$source" ] && [ -z "${ended[${pod:-none}]:-}" ]; then
    say "reading the log of job/$job from Cloud Logging, which can trail the pod by a minute"
    for _ in 1 2 3 4 5 6; do
      if cloud_log "$base.cloud"; then
        if [ -n "${ended[$cl_pod]:-}" ]; then
          say "Cloud Logging names pod/$cl_pod, whose whole log is read already"
          break
        fi
        if parse_result "$base.cloud"; then
          pod=$cl_pod
          source="Cloud Logging, pod $pod"
          break
        fi
      fi
      sleep 20
    done
    # With or without a result line, Cloud Logging's copy is the longer one of a pod that was not read to its end.
    [ ! -s "$base.cloud" ] || [ -n "${ended[${cl_pod:-none}]:-}" ] || mv "$base.cloud" "$base.follow"
  fi

  # The Job's end on the manager: `Complete` shows 1 to 5 s after the last pod ends (failures.md).
  if [ -n "$source" ]; then
    for _ in 1 2 3 4 5 6 7 8 9 10 11 12 13 14 15 16 17 18 19 20; do
      conds=$(mk get "job/$job" -o jsonpath='{.status.conditions[?(@.status=="True")].type}' 2>&1) || true
      case " $conds " in *" Complete "* | *" Failed "*) break ;; esac
      sleep 3
    done
  fi
}

# job_report <commit>: prints the log of the pod judged and where it came from. The runner prints
# its exit codes after it when source is set.
job_report() {
  [ ! -s "$base.follow" ] || cat "$base.follow"
  printf -- '\n--- %s: commit=%s job=%s worker=%s pod=%s\n' "${0##*/}" "$1" "$job" "${worker:-none}" "${pod:-none}"
  printf -- '--- %s: job conditions on the manager: %s\n' "${0##*/}" "${conds:-none}"
  printf -- '--- %s: read from %s; %ss from the create to a worker, %ss in all\n' "${0##*/}" "${source:-no log with a result line}" "${admitted:-?}" "$SECONDS"
  if [ -z "$source" ]; then
    printf 'NO RESULT: the Job printed no result line. Above is the log of its last pod that was read.\n'
    printf 'Each pod state is in %s, and the log of each pod that ended with no result line in %s\n' "$base.pods" "$base.attempt-<pod>.log"
  fi
}

# job_finish: removes the run's scratch files and prints its log.
job_finish() {
  rm -f "$base.follow" "$base.follow.err" "$base.cloud"
  cat "$base.log"
}
