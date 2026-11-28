#!/usr/bin/env bash
# rust-test-doctest-base.sh OUT: what the Linux Rust gate's check of each
# crate's doctests with the crate's own features (rust-test.sh,
# doctest_own_features) compares this commit with. Run from the tree under
# test, before the test step, with GH_TOKEN (actions: read) and
# GITHUB_REPOSITORY set. It writes into the directory OUT:
#   head     this commit;
#   release  the parent release: the newest v*-sami.* tag whose commit is not
#            this one, chosen as carry-check.sh chooses its --prev;
#   commit   that release's commit;
#   changed  each path that differs between that commit and this one, one a
#            line, as git names it, never quoted (git diff --no-renames
#            --name-only -z: a quoted name would match no crate's directory);
#   record   the record that the parent release's run of this check left: the
#            artifact RECORD_NAME (or RECORD_NAME-cold, the cold control's) of
#            the newest completed push run of sami-checks.yml on
#            CANDIDATE_BRANCH at that commit;
#   why      when one of these could not be had, why (one line): the test
#            step then builds every crate's doctests.
# It prints one line `DOCTESTBASE ...` saying what it found, and exits 0
# whatever it found: what it could not find makes the check build more, never
# less. The tags and the two commits are fetched into scratch repositories of
# their own (commits and trees, no file contents), so the checkout under test
# is left as it is.
# .github/sami/tests/run.sh runs this against a stub of gh and a local
# repository in place of the fork (cases DB*).
set -uo pipefail

out="${1:-}"
[ -n "$out" ] || {
	echo "usage: rust-test-doctest-base.sh OUT" >&2
	exit 2
}
mkdir -p "$out"
rm -f -- "$out/head" "$out/release" "$out/commit" "$out/changed" "$out/record" "$out/why"
repo="${GITHUB_REPOSITORY:-}"
branch="${CANDIDATE_BRANCH:-release-candidate}"
name="${RECORD_NAME:-rust-test-doctest-features-linux}"
tmp="$(mktemp -d)"
trap 'rm -rf -- "$tmp"' EXIT
found="" release="" parent="" run="" artifact=""

# give_up <why>: record why, say what was found, and stop.
give_up() {
	printf '%s\n' "$1" >"$out/why"
	echo "DOCTESTBASE release=${release:-none} commit=${parent:-none} run=${run:-none} record=no why=$1"
	exit 0
}

head="$(git rev-parse --verify -q HEAD)" || give_up "git rev-parse HEAD failed in $PWD"
printf '%s\n' "$head" >"$out/head"
url="$(git remote get-url origin 2>/dev/null)" || give_up "the checkout under test has no origin remote"

# fetch_into <dir> <filter> <refspec>...: a fetch from the fork into a scratch
# repository of its own, one commit deep.
fetch_into() {
	local dir="$1" filter="$2"
	shift 2
	[ -d "$dir" ] || { git -c init.defaultBranch=main init -q --bare "$dir" && git -C "$dir" remote add origin "$url"; } || return 1
	git -C "$dir" fetch -q --no-tags --depth=1 --filter="$filter" origin "$@" 2>"$tmp/fetch.err"
}

# A refspec holds one `*`, so every v* tag comes (commits only), and the
# v*-sami.* ones are chosen below.
if ! fetch_into "$tmp/tags.git" tree:0 '+refs/tags/v*:refs/tags/v*'; then
	give_up "fetching the v* tags from $url failed: $(tail -n 1 "$tmp/fetch.err")"
fi
while read -r tag; do
	c="$(git -C "$tmp/tags.git" rev-parse -q --verify "$tag^{commit}")" || continue
	if [ "$c" != "$head" ]; then
		release="$tag"
		parent="$c"
		break
	fi
done < <(git -C "$tmp/tags.git" tag -l 'v*-sami.*' --sort=-creatordate)
[ -n "$parent" ] || give_up "the fork has no v*-sami.* tag but on this commit"
printf '%s\n' "$release" >"$out/release"
printf '%s\n' "$parent" >"$out/commit"

if ! fetch_into "$tmp/diff.git" blob:none "$parent" "$head"; then
	give_up "fetching $release ($parent) and this commit from $url failed: $(tail -n 1 "$tmp/fetch.err")"
fi
if ! git -C "$tmp/diff.git" diff --no-renames --name-only -z "$parent" "$head" >"$tmp/changed.z" 2>"$tmp/diff.err"; then
	give_up "git diff of $release and this commit failed: $(tail -n 1 "$tmp/diff.err")"
fi
tr '\0' '\n' <"$tmp/changed.z" >"$out/changed"

[ -n "$repo" ] || give_up "GITHUB_REPOSITORY is not set, so no run of $release can be looked up"
if ! gh api -X GET "repos/$repo/actions/workflows/sami-checks.yml/runs" \
	-f head_sha="$parent" -f branch="$branch" -f event=push -f status=completed -F per_page=10 \
	-q '.workflow_runs[].id' >"$tmp/runs.txt" 2>"$tmp/gh.err"; then
	give_up "the search for $release's runs failed: $(tail -n 1 "$tmp/gh.err")"
fi
[ -s "$tmp/runs.txt" ] || give_up "no completed push run of sami-checks.yml on $branch at $release ($parent)"
while read -r candidate; do
	for n in "$name" "$name-cold"; do
		id="$(gh api -X GET "repos/$repo/actions/runs/$candidate/artifacts" -F per_page=100 \
			-q ".artifacts[] | select(.name == \"$n\" and .expired == false) | .id" 2>/dev/null | sed -n 1p)"
		[ -n "$id" ] || continue
		if gh api "repos/$repo/actions/artifacts/$id/zip" >"$tmp/record.zip" 2>"$tmp/gh.err" &&
			unzip -p "$tmp/record.zip" record >"$tmp/record" 2>/dev/null && [ -s "$tmp/record" ]; then
			run="$candidate"
			artifact="$n"
			found=1
			break 2
		fi
		echo "DOCTESTBASE run $candidate: artifact $n ($id) holds no record: $(tail -n 1 "$tmp/gh.err")"
	done
done < <(sed -n 1,5p "$tmp/runs.txt")
[ -n "$found" ] || give_up "no run of $release ($parent) has an unexpired $name artifact holding a record"
mv -- "$tmp/record" "$out/record"
echo "DOCTESTBASE release=$release commit=$parent run=$run artifact=$artifact record=yes changed=$(grep -c . "$out/changed")"
