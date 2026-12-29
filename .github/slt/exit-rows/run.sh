#!/usr/bin/env bash
# run.sh <variant> <group> <cases>: probe.py for one build. green and red: omp from the source of $GITHUB_WORKSPACE/tree
# (bun cli.ts); published: $OMP_PUBLISHED (published.sh). Results: $GITHUB_WORKSPACE/runs/<variant>-<group>/.
# Scratch branch of tester SmallLossesTester (INFRA-8609), lane exit-rows.
set -euo pipefail
variant=$1 group=$2 cases=$3
here=$(cd "$(dirname "$0")" && pwd)
res=$GITHUB_WORKSPACE/runs/$variant-$group
mkdir -p "$res"
base=$(mktemp -d "$RUNNER_TEMP/xr.XXXXXX")
if [ "$variant" = published ]; then
	omp=$(python3 -I -c 'import json, os; print(json.dumps([os.environ["OMP_PUBLISHED"]]))')
	"$OMP_PUBLISHED" --version | tee "$res/version.txt"
else
	omp=$(python3 -I -c 'import json, os, shutil; print(json.dumps([shutil.which("bun"), os.environ["GITHUB_WORKSPACE"] + "/tree/packages/coding-agent/src/cli.ts"]))')
	git -C "$GITHUB_WORKSPACE/tree" log --format='TREE %H %s' -n 1 | tee "$res/version.txt"
	git -C "$GITHUB_WORKSPACE/tree" diff HEAD --stat | tee -a "$res/version.txt"
fi
tmux -V | tee -a "$res/version.txt"
XR_VARIANT=$variant XR_OMP=$omp XR_RES=$res XR_BASE=$base XR_CASES=$cases python3 -I "$here/probe.py"
