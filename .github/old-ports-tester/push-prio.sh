#!/bin/bash
# usage: push-prio.sh [--dry] <program>=<run id>:<artifact> ...
# Writes the programs into the matrix of tester/ci/old-ports-tester.yml (beside "published"), builds a new commit
# on the current tip of infra-8609/old-ports-tester with the workflow and tester/prio/check.py, and pushes it as a
# fast-forward. No checkout: the clone is bare and partial.
set -euo pipefail
cd /work/old-line-ports
dry=0; [ "${1:-}" = --dry ] && { dry=1; shift; }
work=$(mktemp -d /work/old-line-ports/tester/ci/push.XXXXXX)
python3 -I - "$work/wf.yml" "$@" <<'PY'
import sys
out, specs = sys.argv[1], sys.argv[2:]
lines = []
for spec in specs:
    name, rest = spec.split("=", 1)
    run, artifact = rest.split(":", 1)
    assert run.isdigit() and name.replace("-", "").isalnum() and not name.startswith("published"), spec
    lines.append(f'          - {{ program: {name}, run: "{run}", artifact: {artifact}, release: "" }}')
s = open("tester/ci/old-ports-tester.yml").read()
mark = "          # PROGRAMS\n"
assert s.count(mark) == 1
s = s.replace(mark, mark + "".join(l + "\n" for l in lines))
open(out, "w").write(s)
PY
export GIT_DIR=/work/old-line-ports/scratch.git
tip=$(git ls-remote origin refs/heads/infra-8609/old-ports-tester | cut -f1)
[ -n "$tip" ] || { echo "UNKNOWN: no tip read for infra-8609/old-ports-tester"; exit 2; }
git fetch -q --filter=blob:none origin "$tip"
export GIT_INDEX_FILE=$work/index
git read-tree "$tip"
W=$(git hash-object -w "$work/wf.yml")
C=$(git hash-object -w tester/prio/check.py)
git update-index --add --cacheinfo "100644,$W,.github/workflows/old-ports-tester.yml" --cacheinfo "100644,$C,.github/old-ports-tester/check.py"
T=$(git write-tree)
N=$(git -c user.name=OldPortsTester -c user.email=sjawhar-agent@users.noreply.github.com commit-tree "$T" -p "$tip" \
  -m "test(infra-8609): priority rows with load that omp starts (scratch branch)" \
  -m "Programs: $* and the published v18.18.6-sami.20261226-233647. Rows: nice; /bin/true, the builtin colon, the time to the tool's first instruction and from its fork, beside 4 and 8 loops at nice 0 and beside 4 and 8 loops started through omp's RPC bash; 30 calls each. Scratch branch only; gates nothing.")
git diff --stat "$tip" "$N"
echo "tip=$tip new=$N"
[ "$dry" = 1 ] && { echo "dry run: not pushed"; exit 0; }
git push origin "$N:refs/heads/infra-8609/old-ports-tester"
date -u
