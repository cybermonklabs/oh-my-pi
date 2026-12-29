#!/usr/bin/env bash
# The coding-agent row's test servers, started for this job and named to the steps after it.
#
# It runs the tool half's .github/actions/test-servers/start.sh, the same action ci.yml runs from the
# tree it tests. The tool copy, not the tree's: this workflow tests any commit a dispatch names, so a
# commit from before the action existed still gets its servers, and an older commit and a candidate
# meet one fixture rather than two. ci.yml has no such job and keeps the tree's own copy.
#
# start.sh writes the variables to $GITHUB_ENV and ends non-zero when a server is missing or answers
# with a setting other than the one the tests read it for. The measurement half stays in ts.sh: it
# forwards these variables through its `env -i` scrub and fails the row when one did not reach the
# test process. The names it forwards come from the file this script writes, so the two halves cannot
# drift apart.
set -euo pipefail

script=$GITHUB_WORKSPACE/tool/.github/actions/test-servers/start.sh
[ -f "$script" ] ||
	{ echo "::error::$script is not in the tool checkout, so this row's server cases would all skip"; exit 1; }

# $SC is the row's own directory, which ts.sh makes in the step after this one, so this step makes it
# itself: a fresh runner reaches here first, and start.sh would end on "No such file or directory".
mkdir -p "$SC"
vars=$SC/test-servers.vars
# The same bound start.sh holds itself to, around it: an outer timeout stops a hang the script
# cannot see at all, and start.sh runs its own calls with --foreground so this one reaches them.
OMP_TEST_SERVERS_ENV_FILE=$SC/test-servers.env timeout --signal=KILL "${OMP_TEST_SERVERS_DEADLINE:-900}" bash "$script"
LC_ALL=C sed -n 's/^\([A-Za-z_][A-Za-z_0-9]*\)=.*/\1/p' "$SC/test-servers.env" > "$vars"
[ -s "$vars" ] || { echo "::error::$script wrote no variable, so the tests would see no server"; exit 1; }
echo "the servers named to this row: $(tr '\n' ' ' < "$vars")"
