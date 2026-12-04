#!/usr/bin/env bash
# readlogs.sh <job-suffix>...: writes the Cloud Logging log of each job linux-2309-omp-test-<suffix> to cl-<suffix>.log
set -uo pipefail
. "$(dirname "$0")/job-lib.sh"
for s in "$@"; do
  job=linux-2309-omp-test-$s
  if cloud_log "$DIR/cl-$s.log"; then echo "$s: pod $cl_pod, $(wc -l < "$DIR/cl-$s.log") lines"; else echo "$s: no log ($(wc -l < "$DIR/cl-$s.log" 2>/dev/null) lines)"; fi
  job=''
done
