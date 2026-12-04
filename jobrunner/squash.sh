#!/usr/bin/env bash
# squash.sh <green-sha> : the member's history on the spike commit 1c5d4f73 (on ba438879), one commit per part,
# each holding its files' state at <green-sha>; prints the last commit. Fails when the result's tree is not <green-sha>'s.
set -euo pipefail
green=$1
spike=1c5d4f73aaeb0ee407a6803e307efeebc53ba2de
repo=${SQUASH_REPO:-/legion/scratch/tmp/r6/m}
wt=${SQUASH_WT:-/legion/scratch/tmp/r6/squash-wt}
cd "$repo"
git worktree remove --force "$wt" 2>/dev/null || true
git worktree add -q --detach "$wt" "$spike"
cd "$wt"
changed=$(git diff --name-only "$spike" "$green")
taken=""
part() {
	local msg=$1
	shift
	local files=() f
	while IFS= read -r f; do
		[ -n "$f" ] || continue
		case " $taken " in *" $f "*) continue ;; esac
		[[ -n ${EXCLUDE:-} && $f == $EXCLUDE ]] && continue
		local pat
		for pat in "$@"; do
			# shellcheck disable=SC2053
			if [[ $f == $pat ]]; then
				files+=("$f")
				taken="$taken $f"
				break
			fi
		done
	done <<<"$changed"
	[ "${#files[@]}" -gt 0 ] || return 0
	for f in "${files[@]}"; do
		if git cat-file -e "$green:$f" 2>/dev/null; then
			git checkout -q "$green" -- "$f"
		else
			git rm -q --cached "$f" && rm -f "$f"
		fi
	done
	git commit -q -m "$msg

Dispatch: LINUX-2309"
}
part "feat(agent): a route hook at the run boundary chooses each run's route once, and a blocked choice stops the run

The loop asks the agent's route hook before its first steering poll; a route change rebuilds the run's history
and re-reads every model run option; a wait observes the run's abort signal; a blocked choice ends the run with
a retryable stop (AgentRouteStop) and sends nothing." \
	'packages/agent/src/agent-loop.ts' 'packages/agent/src/agent.ts' 'packages/agent/src/types.ts'
part "feat(router): one router chooses the serving route, one record site cools a failed route, one guard refuses a cooling route

ModelRouter chooses over the requested model's candidates, its cooldowns and the cyber_policy hold; the error
handler applies sami's same-model retry rule, then records the cooldown (the later deadline stands) and drops the
failed reply; pi-ai's call guard refuses a cooling route for every caller in the session tree. The cyber_policy
hold cools every OpenAI route for retry.cyberPolicyCooldownMs and no input ends it. retry.fallbackRevertPolicy goes." \
	'packages/coding-agent/src/session/model-router.ts' 'packages/coding-agent/src/session/model-cooldown-guard.ts' \
	'packages/coding-agent/src/session/turn-recovery.ts' 'packages/coding-agent/src/session/cyber-policy-closure.ts' \
	'packages/coding-agent/src/config/model-registry.ts' 'packages/coding-agent/src/session/retry-fallback-chains.ts' \
	'packages/coding-agent/src/session/settings.ts' 'packages/coding-agent/src/thread/services/*'
part "feat(session): the requested model apart from the serving route; startup, resume and subagents write only the requested model

recordFallback and the startup chain walk go: a list [A, B] makes A the requested model and the list its
candidates; subagents inherit the parent's requested model; cooldowns are written to the transcript and read on
resume." \
	'packages/coding-agent/src/session/agent-session.ts' 'packages/coding-agent/src/session/agent-session-types.ts' \
	'packages/coding-agent/src/session/agent-session-handle.ts' 'packages/coding-agent/src/sdk.ts' \
	'packages/coding-agent/src/session/session-manager.ts' 'packages/coding-agent/src/session/session-tools.ts' 'packages/coding-agent/src/session/model-controls.ts' \
	'packages/coding-agent/src/session/prewalk.ts' 'packages/coding-agent/src/session/session-entries.ts' \
	'packages/coding-agent/src/session/session-provider-boundary.ts' 'packages/coding-agent/src/tools/index.ts' \
	'packages/coding-agent/src/cleanse/agent.ts' 'packages/coding-agent/src/vibe/runtime.ts' \
	'packages/coding-agent/src/config/model-resolver.ts' 'packages/coding-agent/src/task/*' \
	'packages/coding-agent/src/thread/*' 'packages/coding-agent/src/prompts/tools/task-summary.md' \
	'packages/tui/src/tools/task.ts'
part "feat(advisor): advisors and side requests choose their route by the same rule

The advisor's own fallback, return and pre-batch check go; its Agent takes the route hook. Side requests
(compaction summaries, handoff, branch summaries, /btw) choose a route before they send." \
	'packages/coding-agent/src/advisor/*' 'packages/coding-agent/src/session/session-advisors.ts' \
	'packages/coding-agent/src/session/session-handoff.ts'
part "feat(compaction): compaction the whole chain reads, and a context fitted to the run's route

The compaction method is one every model of the chain reads and the threshold one every model fits; a run whose
route cannot read the context, or that the context does not fit, is rebuilt or compacted before its first
request. Every remote compaction POST passes pi-ai's call guard." \
	'packages/coding-agent/src/session/session-maintenance.ts' 'packages/agent/src/compaction/*'
part "feat(rpc): RPC, resume and triggerTurn report a route stop as retryable, with its route and deadline" \
	'packages/coding-agent/src/modes/rpc/rpc-prompt-results.ts' 'packages/coding-agent/src/modes/rpc/rpc-types.ts' \
	'packages/coding-agent/src/modes/rpc/wire/*' 'sdk/*' 'packages/coding-agent/src/modes/runtime-init.ts'
part "feat(extensions): ctx.models.recordFailure and cooldownUntil replace recordFallback

An extension records a failure Oh My Pi did not classify, and reads a route's cooldown; it makes no switch." \
	'packages/coding-agent/src/extensibility/*'
part "refactor(modes): readers that choose a model read the requested model; readers that show what serves read the route" \
	'packages/coding-agent/src/modes/*'
part "docs: the one fallback rule, route stops, recordFailure and compaction the chain reads" \
	'docs/*' 'packages/coding-agent/CHANGELOG.md'
EXCLUDE='packages/coding-agent/test/*model-route-rows*' part "test: existing tests follow the requested model and the run's route" \
	'packages/agent/test/*' 'packages/coding-agent/test/*'
part "test(router): c-member-tests rows (a)-(g), (i), (j), the spike's open items, review rounds 3 to 7, and the round-7 rows outside R3" \
	'packages/coding-agent/test/*'
left=$(git diff --name-only HEAD "$green")
if [ -n "$left" ]; then
	printf 'not in any part:\n%s\n' "$left" >&2
	exit 1
fi
[ "$(git rev-parse HEAD^{tree})" = "$(git rev-parse "$green^{tree}")" ] || { echo "tree differs from $green" >&2; exit 1; }
git rev-parse HEAD
