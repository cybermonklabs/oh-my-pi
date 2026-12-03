#!/usr/bin/env bash
# The full test list at the v6 head: each test file the member adds or changes against ba438879, plus the
# existing test files of the walk, retry, fallback, compaction, advisor, startup and cyber_policy areas.
set -euo pipefail
cd "${1:-/legion/scratch/tmp/r6/m}"
{
  git diff --name-only --diff-filter=AM ba438879 HEAD -- 'packages/coding-agent/test' 'packages/agent/test' | grep -E '\.test\.ts$' || true
  git ls-files 'packages/coding-agent/test' 'packages/agent/test' | grep -E '\.test\.ts$' | grep -Ei 'walk|retry|fallback|compact|advisor|startup|cyber|model-route|model-router|cooldown' || true
} | sort -u | while read -r f; do [ -f "$f" ] && echo "$f"; done
