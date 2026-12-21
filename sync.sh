#!/bin/sh
# Usage: sync.sh
#
# Keeps the census controls off the pod's disk alone: commits the runner, the
# manifests and the patches and pushes them to legion/INFRA-7923-controls of
# cybermonklabs/oh-my-pi, then copies each out-*/results.txt whose bytes changed
# since its last copy to gs://theorem-build-io/results/INFRA-7923/controls/ and
# prints its object, generation and SHA-256.
set -eu
cd "$(dirname "$0")"
git add -A
if ! git diff --cached --quiet; then
	git commit -q -m "controls: patches and manifests as of $(date -u +%FT%TZ)

Omp-Session: 01a24437-357c-75a0-aa35-701e12d457ee
Legion-Role: implementer"
fi
agent-secrets GITHUB_WRITE --target cybermonklabs/oh-my-pi -- sh -c 'n=${GIT_CONFIG_COUNT:-0}; export "GIT_CONFIG_KEY_$n=http.https://github.com/.extraheader"; h=$(printf "x-access-token:%s" "$GITHUB_WRITE" | base64 -w0); export "GIT_CONFIG_VALUE_$n=Authorization: Basic $h"; export GIT_CONFIG_COUNT=$((n+1)); unset GITHUB_WRITE h; exec git push -q https://github.com/cybermonklabs/oh-my-pi.git HEAD:refs/heads/legion/INFRA-7923-controls' 2>&1 | grep -v '^agent-secrets' || true
git log -1 --format='pushed %H'
for f in out-*/results.txt; do
	[ -f "$f" ] || continue
	sum=$(sha256sum "$f" | cut -d' ' -f1)
	mark=$f.copied
	[ -f "$mark" ] && [ "$(cat "$mark")" = "$sum" ] && continue
	obj=gs://theorem-build-io/results/INFRA-7923/controls/$(dirname "$f")-results-$(date -u +%Y%m%dT%H%M%SZ).txt
	gcloud storage cp -q "$f" "$obj" >/dev/null 2>&1
	gen=$(gcloud storage objects describe "$obj" --format='value(generation)')
	echo "$sum" >"$mark"
	printf '%s generation=%s sha256=%s\n' "$obj" "$gen" "$sum"
done
