#!/usr/bin/env bash
# The changelog row: `bun scripts/fix-changelogs.ts --check` in the tree after `bun install`, with the
# tree's full history and tags (the workflow's checkout), since the tool reads its changelog
# baseline or latest v* tag and the archive links from `git rev-list`. It runs as ts.sh runs bun: env -i with bun
# on PATH and a fresh HOME, so an archive link names the tool's own default repository, as a run outside
# Actions does, not this runner's GITHUB_REPOSITORY. When the check says it would rewrite a CHANGELOG,
# the tool's write mode runs once in the same tree, and a `diff -u` of each CHANGELOG against its
# state before gives the first lines the rewrite changes. sc.py changelog reads both, and then
# measures that copy of each CHANGELOG against the tool's own ceiling, its export MAX_CHANGELOG_BYTES
# as bun reads it: the tool keeps [Unreleased] and the newest release whatever their size, so its
# --check passes a file they alone put over its ceiling. The files are the tool's own list, which
# bun reads from the tool as it reads the ceiling (its changelogPaths, the list runChangelogFixer
# reads); each copy is listed with cp's exit and its source's bytes, so that sc.py measures only a
# copy that is whole. SC_PLANT=changelog first adds sc.py's planted empty heading (the row's
# control). The verdict is the summary's: this script ends 0 once sc.py wrote its result, and 1 with
# no result (which the summary reads UNKNOWN) when sc.py stopped.
set -uo pipefail
tool=$GITHUB_WORKSPACE/tool/.github/sami-checks
logs=$SC/res/logs
bun=$(command -v bun)
mkdir -p "$logs"
if [ "${SC_PLANT:-}" = changelog ]; then
	python3 "$tool/sc.py" plant changelog "$SC_TREE" || exit 1
fi
# The tool's baseline is refs/clog, the release owner's last authoritative rewrite
# (`fix-changelogs.ts --pin`, as at the merge a compose on a new upstream base starts from), unless
# the latest v* tag descends from it; else that tag. The checkout fetches branches and tags only, so
# refs/clog comes from origin here, and a repository without one leaves the tag. A remote that does
# not answer leaves the baseline unknown, and so the row has no result.
(cd "$SC_TREE" && GIT_TERMINAL_PROMPT=0 timeout -k 10 120 git ls-remote --exit-code origin refs/clog) > "$logs/changelog-clog.txt"
lrc=$?
if [ "$lrc" = 0 ]; then
	(cd "$SC_TREE" && GIT_TERMINAL_PROMPT=0 timeout -k 10 300 git fetch --no-tags origin +refs/clog:refs/clog) || {
		echo "::error title=changelog::origin has refs/clog ($(cut -f1 "$logs/changelog-clog.txt")) but the fetch of it failed: the row has no result"
		exit 1
	}
elif [ "$lrc" != 2 ]; then
	echo "::error title=changelog::git ls-remote origin refs/clog exited $lrc, so the tool's baseline is not known: the row has no result"
	exit 1
fi
run() { # <stdout file> <stderr file, or - for the stdout file> <bun args...>: one bun run in the tree; returns its exit
	local out=$1 err=$2 home rc
	shift 2
	home=$(mktemp -d)
	(cd "$SC_TREE" && if [ "$err" = - ]; then exec 2>&1; else exec 2> "$err"; fi &&
		timeout -k 10 600 env -i PATH="$(dirname "$bun"):/usr/bin:/bin" HOME="$home" "$bun" "$@" < /dev/null) > "$out"
	rc=$?
	rm -rf "${home:?}"
	return "$rc"
}
# The ceiling and the files as the tool sees them: importing the tool runs none of it (its CLI runs
# only under import.meta.main), and runChangelogFixer reads the files that
# changelogPaths(resolveRepoRoot()) lists. bun's stdout alone (its stderr goes to its own log), each
# value ended by a NUL: the ceiling, then each file.
run "$logs/changelog-tool.out" "$logs/changelog-tool.err" -e '
	const m = await import(process.argv[1]);
	const files = await m.changelogPaths(await m.resolveRepoRoot(undefined));
	await Bun.write(Bun.stdout, [String(m.MAX_CHANGELOG_BYTES), ...files].map(s => `${s}\0`).join(""));
' "$SC_TREE/scripts/fix-changelogs.ts"
crc=$?
mapfile -d '' -t listed < "$logs/changelog-tool.out"
ceiling=${listed[0]:-}
files=("${listed[@]:1}")
if [ "$crc" != 0 ]; then
	ceiling="bun exit $crc: $(tr '\0\n' '//' < "$logs/changelog-tool.err")"
	files=()
fi
before=$(mktemp -d)
copies=$logs/changelog-copies.tsv
: > "$copies"
for f in "${files[@]}"; do
	mkdir -p "$before/$(dirname "$f")" && cp "$SC_TREE/$f" "$before/$f"
	printf '%s\t%s\t%s\n' "$?" "$(stat -L -c %s -- "$SC_TREE/$f" 2> /dev/null)" "$f" >> "$copies"
done
s=$(date +%s)
run "$logs/changelog.log" - scripts/fix-changelogs.ts --check
rc=$?
secs=$(($(date +%s) - s))
: > "$logs/changelog.diff"
wrc=-
if [ "$rc" = 1 ]; then
	run "$logs/changelog-write.log" - scripts/fix-changelogs.ts
	wrc=$?
	echo "the write run: exit $wrc / $(tr '\n' '/' < "$logs/changelog-write.log")"
	for f in "${files[@]}"; do
		diff -u --label "a/$f" --label "b/$f" "$before/$f" "$SC_TREE/$f" >> "$logs/changelog.diff"
	done
fi
python3 "$tool/sc.py" changelog "$logs/changelog.log" "$rc" "$secs" "${#files[@]}" "$logs/changelog.diff" "$wrc" \
	"$before" "$copies" "$ceiling" > "$SC/res/changelog.json"
prc=$?
rm -rf "${before:?}"
echo "CHANGELOG --check exit=$rc ${secs}s over the ${#files[@]} files the tool listed; MAX_CHANGELOG_BYTES read: $ceiling"
[ -s "$logs/changelog-tool.err" ] && echo "bun's stderr while it read the tool: $(tr '\n' '/' < "$logs/changelog-tool.err")"
cat "$logs/changelog.log"
if [ "$prc" != 0 ]; then
	rm -f "$SC/res/changelog.json"
	echo "sc.py changelog exit $prc: the row has no result"
	exit 1
fi
python3 -c 'import json,sys; r=json.load(open(sys.argv[1])); print(r["status"], r["note"]); [print(" ", f) for f in r["failures"]]' "$SC/res/changelog.json"
head -n 200 "$logs/changelog.diff"
exit 0
