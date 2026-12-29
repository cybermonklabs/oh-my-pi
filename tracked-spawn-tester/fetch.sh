#!/bin/bash
# usage: fetch.sh <program name of plan.json> : downloads and unpacks it once, prints the path of its omp binary.
set -euo pipefail
here=$(cd "$(dirname "$0")" && pwd)
p=$1
d=$RUNNER_TEMP/programs/$p
if [ ! -d "$d/x" ]; then
	mkdir -p "$d/dl" "$d/x"
	run=$(jq -r --arg p "$p" '.programs[$p].run // ""' "$here/plan.json")
	release=$(jq -r --arg p "$p" '.programs[$p].release // ""' "$here/plan.json")
	if [ -n "$run" ]; then
		gh run download "$run" -R "$GITHUB_REPOSITORY" -n mise-linux-x64 -D "$d/dl" >&2
	else
		gh release download "$release" -R "$GITHUB_REPOSITORY" -p '*-linux-x64.tar.gz' -D "$d/dl" >&2
	fi
	tar -xzf "$d"/dl/*-linux-x64.tar.gz -C "$d/x"
	sha256sum "$d"/x/*/bin/omp >&2
fi
ls "$d"/x/*/bin/omp
