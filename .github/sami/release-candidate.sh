#!/usr/bin/env bash
# release-candidate.sh find|exists|verify: the checks of sami-build.yml's
# candidate and publish jobs, which run on a push to sami. publish publishes
# the archives and the release notes of the green sami-build run of
# $CANDIDATE_BRANCH at the same commit, and never builds them again;
# candidate runs first and tells publish whether that branch has any
# sami-build run at the commit.
#
#   find    Finds that green run with one REST call, checks each of the
#           query's filters again on the answer, and writes the highest such
#           run id to $GITHUB_OUTPUT as run_id. No such run: it fails.
#   exists  Lists the sami-build runs of a push to $CANDIDATE_BRANCH at the
#           commit with one REST call, of any status and conclusion, and
#           checks each of the query's filters again on the answer. With one
#           or more it writes exists=true to $GITHUB_OUTPUT and names them;
#           when none of them is green, find then fails. With none it writes
#           exists=false and the notice "no candidate at <commit>: nothing to
#           publish": a push to sami that no candidate run built is no
#           release, and publish does not run.
#   verify  Checks run $RUN_ID's artifacts, downloaded under
#           $RUNNER_TEMP/candidate. For each target of $RELEASE_TARGETS,
#           mise-<target>/ holds exactly one omp-<tag>-<target>.tar.gz and its
#           sidecar <archive>.sha256, and nothing else; no other mise-*
#           artifact exists. The sidecar, the archive and
#           release-notes/carry-notes.md each have an attestation that run
#           made on a push, signed by sami-build.yml at
#           refs/heads/$CANDIDATE_BRANCH (attested, below); each archive's
#           sha256 is the one its sidecar gives, and a mismatch is named with
#           both digests; every archive names the same tag. The notes' first
#           line, which carry-check.sh writes, names the newest v*-sami.* tag
#           not on this commit: a release published after the candidate's
#           carry check was not compared with it. Then it copies the archives
#           and their sidecars and the notes to $RUNNER_TEMP/candidate/publish/,
#           checks each copy's sha256, and writes tag, files (the archives and
#           their sidecars) and notes_path (the copied notes) to
#           $GITHUB_OUTPUT. No step output carries body text. See
#           sami-build.yml's publish comment for automatic publication limits
#           and the manual procedure. It reads the tags of the checkout it
#           runs in.
# Each failure writes ::error lines and a step summary and exits 1, so
# nothing is published.
set -euo pipefail

workflow=.github/workflows/sami-build.yml
summary="${GITHUB_STEP_SUMMARY:-/dev/null}"

fail() { # <message>...: each one as an ::error line and in the summary; exit 1
	local m
	for m in "$@"; do
		m="${m//'%'/%25}"
		m="${m//$'\r'/%0D}"
		printf '::error title=Release candidate::%s\n' "${m//$'\n'/%0A}"
	done
	{
		echo "### Nothing is published"
		echo
		for m in "$@"; do printf -- '- %s\n' "$m"; done
	} >>"$summary"
	exit 1
}

need() { # <variable>...: each one must be set and not empty
	local v
	for v in "$@"; do
		[ -n "${!v:-}" ] || fail "$v is not set"
	done
}

# list_runs <what> [<filter>]: sets runs to the answer of one REST call for
# the sami-build runs of a push to $CANDIDATE_BRANCH at $GITHUB_SHA, with
# <filter> (status=success) added to the query, or of any status without
# one. <what> names those runs in a failure.
list_runs() {
	local what="$1" filter="${2:-}"
	runs="$(gh api "repos/$GITHUB_REPOSITORY/actions/workflows/sami-build.yml/runs?branch=$CANDIDATE_BRANCH&event=push&head_sha=$GITHUB_SHA${filter:+&$filter}&per_page=100")" ||
		fail "the query for $what of $CANDIDATE_BRANCH at $GITHUB_SHA failed; nothing is published"
	# One page holds every run of one commit; if it did not, a run could be
	# on a page this call did not read.
	jq -e '(.workflow_runs | length) == .total_count' <<<"$runs" >/dev/null ||
		fail "UNKNOWN: the query for $what of $CANDIDATE_BRANCH at $GITHUB_SHA returned $(jq '.workflow_runs | length' <<<"$runs") of $(jq .total_count <<<"$runs") runs; nothing is published"
}

# pushed: the runs of the answer whose head_sha, event, head_branch and path
# are the query's, as one JSON array. The query's filters are not trusted:
# each one is checked again here.
pushed() {
	jq -c --arg sha "$GITHUB_SHA" --arg branch "$CANDIDATE_BRANCH" --arg path "$workflow" '
		[.workflow_runs[]
		 | select(.head_sha == $sha and .event == "push" and .head_branch == $branch
		          and .path == $path)]' <<<"$runs"
}

find_run() {
	need GITHUB_REPOSITORY GITHUB_SHA CANDIDATE_BRANCH GITHUB_OUTPUT
	local runs id url
	list_runs "green sami-build runs" "status=success"
	id="$(pushed | jq -r 'map(select(.conclusion == "success") | .id) | max // empty')"
	[ -n "$id" ] || fail "no green sami-build run of $CANDIDATE_BRANCH at $GITHUB_SHA; nothing is published"
	url="$(jq -r --argjson id "$id" '.workflow_runs[] | select(.id == $id) | .html_url' <<<"$runs")"
	echo "run_id=$id" >>"$GITHUB_OUTPUT"
	echo "The candidate run: $url ($CANDIDATE_BRANCH at $GITHUB_SHA)"
	printf 'Candidate run: [%s](%s), %s at %s\n\n' "$id" "$url" "$CANDIDATE_BRANCH" "$GITHUB_SHA" >>"$summary"
}

# any_run: exists, above. A run of any status counts: a commit whose only
# candidate runs are red, cancelled, queued or running must fail publish,
# not end the run green.
any_run() {
	need GITHUB_REPOSITORY GITHUB_SHA CANDIDATE_BRANCH GITHUB_OUTPUT
	local runs found n
	list_runs "sami-build runs"
	found="$(pushed)"
	n="$(jq length <<<"$found")"
	if [ "$n" = 0 ]; then
		echo "exists=false" >>"$GITHUB_OUTPUT"
		echo "::notice::no candidate at $GITHUB_SHA: nothing to publish"
		printf 'No candidate at %s: no sami-build run of a push to %s at this commit, so nothing is published.\n\n' "$GITHUB_SHA" "$CANDIDATE_BRANCH" >>"$summary"
		return 0
	fi
	echo "exists=true" >>"$GITHUB_OUTPUT"
	echo "sami-build runs of a push to $CANDIDATE_BRANCH at $GITHUB_SHA: $n; publish takes only a green one"
	jq -r '.[] | "  \(.html_url): \(.status), \(.conclusion // "no conclusion yet")"' <<<"$found"
	{
		printf 'sami-build runs of a push to %s at %s; publish takes only a green one:\n\n' "$CANDIDATE_BRANCH" "$GITHUB_SHA"
		jq -r '.[] | "- [\(.id)](\(.html_url)): \(.status), \(.conclusion // "no conclusion yet")"' <<<"$found"
		echo
	} >>"$summary"
}

# attested <file>: true when gh attestation verify accepts the file as built
# from $GITHUB_SHA on refs/heads/$CANDIDATE_BRANCH on a GitHub-hosted runner,
# signed by this repository's sami-build.yml at refs/heads/$CANDIDATE_BRANCH
# (--cert-identity: the certificate's subject, exactly), and one of the
# attestations it accepts has a certificate that names run $RUN_ID of this
# repository (runInvocationURI), a push (buildTrigger) and that signer
# (buildSignerURI). Otherwise it sets why and returns 1.
# Any run of any ref can make attestations, a dispatch included: GitHub runs
# the workflow file of the ref the run is on, whatever sami-build.yml's attest
# job says. So a dispatch run's files are kept out of a release here: find
# takes only a push run of $CANDIDATE_BRANCH, the files are that run's
# artifacts, downloaded by its id, and each one needs an attestation whose
# certificate names that run, a push, and sami-build.yml at
# refs/heads/$CANDIDATE_BRANCH.
attested() {
	local out err signer n
	signer="https://github.com/$GITHUB_REPOSITORY/$workflow@refs/heads/$CANDIDATE_BRANCH"
	err="$(mktemp)"
	if ! out="$(gh attestation verify "$1" --repo "$GITHUB_REPOSITORY" \
		--cert-identity "$signer" \
		--source-digest "$GITHUB_SHA" --source-ref "refs/heads/$CANDIDATE_BRANCH" \
		--deny-self-hosted-runners --limit 1000 --format json 2>"$err")"; then
		why="gh attestation verify refused it: $(tr -s '\n' ' ' <"$err" | cut -c 1-400)"
		rm -f -- "$err"
		return 1
	fi
	rm -f -- "$err"
	# gh prints one JSON document. -s reads all of them as one array, so an
	# empty answer counts 0 (jq 1.6's -e alone exits 0 on no input), and
	# more than one cannot be told apart: either is refused by its count.
	n="$(jq -s length <<<"$out" 2>/dev/null)" || n=""
	if [ -z "$n" ]; then
		why="gh printed an answer jq cannot read"
		return 1
	fi
	if [ "$n" != 1 ]; then
		why="gh printed $n JSON documents, not 1"
		return 1
	fi
	if ! jq -e -s --arg run "https://github.com/$GITHUB_REPOSITORY/actions/runs/$RUN_ID/attempts/" --arg signer "$signer" '
		.[0] | any(.[]; .verificationResult.signature.certificate
			| ((.runInvocationURI // "") | startswith($run))
			  and .buildTrigger == "push" and .buildSignerURI == $signer)' <<<"$out" >/dev/null; then
		why="it has no attestation that run $RUN_ID made on a push, signed by $signer"
		return 1
	fi
}

# previous_line: the first line carry-check.sh writes in its notes for the
# newest v*-sami.* tag not on $GITHUB_SHA, chosen as carry-check.sh chooses
# its --prev. No such tag: returns 1.
previous_line() {
	local tag c
	while read -r tag; do
		c="$(git rev-parse "$tag^{commit}")"
		if [ "$c" != "$GITHUB_SHA" ]; then
			printf 'Previous release: %s (%s).\n' "$tag" "${c:0:12}"
			return 0
		fi
	done < <(git tag -l 'v*-sami.*' --sort=-creatordate)
	return 1
}

verify() {
	need GITHUB_REPOSITORY GITHUB_SHA CANDIDATE_BRANCH RUN_ID RELEASE_TARGETS RUNNER_TEMP GITHUB_OUTPUT
	[[ "$RUN_ID" =~ ^[0-9]+$ ]] || fail "RUN_ID is not a run id: $RUN_ID"
	local dir="$RUNNER_TEMP/candidate" t d x known base listing archive sidecar side want got tag i notes noted prev pub notes_sum fdelim
	local -a errors=() entries=() archives=() sums=() sidesums=() tags=()
	echo "::group::$(gh --version | sed -n 1p): gh attestation verify --help"
	gh attestation verify --help
	echo "::endgroup::"

	# Exactly one archive and its sidecar per target, and nothing else.
	for t in $RELEASE_TARGETS; do
		d="$dir/mise-$t"
		if [ ! -d "$d" ] || [ -L "$d" ]; then
			errors+=("the candidate run has no mise-$t artifact")
			continue
		fi
		listing="$(cd "$d" && find . -mindepth 1 -printf '%P\n' | LC_ALL=C sort)"
		mapfile -t entries <<<"$listing"
		if [ "${#entries[@]}" = 2 ] && [[ "${entries[0]}" == omp-*-"$t".tar.gz && "${entries[0]}" != */* ]] &&
			[ "${entries[1]}" = "${entries[0]}.sha256" ] &&
			[ -f "$d/${entries[0]}" ] && [ ! -L "$d/${entries[0]}" ] &&
			[ -f "$d/${entries[1]}" ] && [ ! -L "$d/${entries[1]}" ]; then
			archives+=("$d/${entries[0]}")
		else
			errors+=("mise-$t must hold exactly one omp-<tag>-$t.tar.gz and its .sha256, and nothing else; it holds: $(printf '%s ' "${entries[@]}")")
		fi
	done
	for d in "$dir"/mise-*; do
		[ -e "$d" ] || continue
		t="${d##*/mise-}"
		known=0
		for x in $RELEASE_TARGETS; do
			if [ "$x" = "$t" ]; then known=1; fi
		done
		[ "$known" = 1 ] ||
			errors+=("the candidate run has an artifact mise-$t, and $t is not a release target ($RELEASE_TARGETS)")
	done
	[ "${#errors[@]}" = 0 ] || fail "${errors[@]}"

	# Each archive: its sidecar is attested and is one sha256sum line, the
	# archive's own sha256 is the sidecar's, and the archive is attested. The
	# sidecar's sha256 is taken before its checks and again after them, and the
	# publisher gets a copy only with those bytes: a sidecar changed while or
	# after it was checked is refused.
	for archive in "${archives[@]}"; do
		sidecar="$archive.sha256"
		base="${archive##*/}"
		want=""
		side="$(sha256sum -- "$sidecar" | cut -d ' ' -f 1)"
		if attested "$sidecar"; then
			if [ "$(wc -l <"$sidecar")" = 1 ] && [[ "$(cat -- "$sidecar")" =~ ^([0-9a-f]{64})\ \ (.+)$ ]] && [ "${BASH_REMATCH[2]}" = "$base" ] &&
				printf '%s  %s\n' "${BASH_REMATCH[1]}" "$base" | cmp -s -- - "$sidecar"; then
				want="${BASH_REMATCH[1]}"
			else
				errors+=("$base.sha256 is not exactly one line '<sha256>  $base'")
			fi
		else
			errors+=("$base.sha256: $why")
		fi
		got="$(sha256sum -- "$sidecar" | cut -d ' ' -f 1)"
		[ "$got" = "$side" ] || errors+=("$base.sha256 changed while it was checked: sha256 $side, then $got")
		sidesums+=("$side")
		got="$(sha256sum -- "$archive" | cut -d ' ' -f 1)"
		if [ -n "$want" ] && [ "$got" != "$want" ]; then
			errors+=("$base: sha256 $got; the candidate run attested $want")
		fi
		attested "$archive" || errors+=("$base: $why")
		t="${archive%/*}"
		t="${t##*/mise-}"
		tag="${base#omp-}"
		tags+=("${tag%-"$t".tar.gz}")
		sums+=("$got")
	done
	for tag in "${tags[@]}"; do
		[ "$tag" = "${tags[0]}" ] || errors+=("the archives name different tags: ${tags[*]}")
	done
	[[ "${tags[0]}" =~ ^v[0-9][0-9A-Za-z.]*-sami\.[0-9]{8}-[0-9]{6}$ ]] ||
		errors+=("the archives' tag ${tags[0]} is not v<version>-sami.<YYYYMMDD>-<HHMMSS>")

	notes="$dir/release-notes/carry-notes.md"
	if [ ! -f "$notes" ] || [ -L "$notes" ]; then
		errors+=("the candidate run's release-notes artifact holds no carry-notes.md")
	else
		# Hash before verification so the copy must match the bytes
		# presented to the attester, not bytes changed after it returns.
		notes_sum="$(sha256sum -- "$notes" | cut -d ' ' -f 1)"
		if ! attested "$notes"; then
			errors+=("release-notes/carry-notes.md: $why")
		elif ! prev="$(previous_line)"; then
			errors+=("UNKNOWN: the checkout has no v*-sami.* tag, so the release the candidate must carry is not known")
		else
			noted="$(sed -n 1p -- "$notes")"
			[ "$noted" = "$prev" ] ||
				errors+=("the candidate's carry check compared it with the release in [$noted], and the newest release is now [$prev]: push the candidate to $CANDIDATE_BRANCH again, so that carry compares it with that release")
		fi
	fi
	[ "${#errors[@]}" = 0 ] || fail "${errors[@]}"

	# Publish copies of the checked files, each checked again after the copy:
	# each archive and its sidecar, which the candidate run attested alike.
	pub="$dir/publish"
	mkdir -- "$pub"
	for i in "${!archives[@]}"; do
		cp -- "${archives[$i]}" "${archives[$i]}.sha256" "$pub/"
		got="$(sha256sum -- "$pub/${archives[$i]##*/}" | cut -d ' ' -f 1)"
		[ "$got" = "${sums[$i]}" ] || fail "the copy of ${archives[$i]##*/} has sha256 $got, not ${sums[$i]}"
		got="$(sha256sum -- "$pub/${archives[$i]##*/}.sha256" | cut -d ' ' -f 1)"
		[ "$got" = "${sidesums[$i]}" ] || fail "the copy of ${archives[$i]##*/}.sha256 has sha256 $got, not ${sidesums[$i]}"
	done
	cp -- "$notes" "$pub/carry-notes.md"
	got="$(sha256sum -- "$pub/carry-notes.md" | cut -d ' ' -f 1)"
	[ "$got" = "$notes_sum" ] || fail "the copy of carry-notes.md has sha256 $got, not $notes_sum"
	fdelim="CANDIDATE_FILES_$(od -An -N 16 -t x1 /dev/urandom | tr -d ' \n')"
	{
		echo "tag=${tags[0]}"
		# The publisher gets exactly the copies checked above, by name, one a
		# line: a file added to publish/ later is not uploaded.
		echo "files<<$fdelim"
		for i in "${!archives[@]}"; do
			printf '%s\n%s\n' "$pub/${archives[$i]##*/}" "$pub/${archives[$i]##*/}.sha256"
		done
		echo "$fdelim"
		echo "notes_path=$pub/carry-notes.md"
	} >>"$GITHUB_OUTPUT"

	{
		echo "### Verified: what run [$RUN_ID](${GITHUB_SERVER_URL:-https://github.com}/$GITHUB_REPOSITORY/actions/runs/$RUN_ID) built and attested"
		echo
		echo "Tag \`${tags[0]}\`. Each archive, its sidecar and release-notes/carry-notes.md have an attestation of that run."
		echo
		echo "| Archive | sha256 |"
		echo "| --- | --- |"
		for i in "${!archives[@]}"; do
			# shellcheck disable=SC2016 # literal Markdown backticks
			printf '| `%s` | `%s` |\n' "${archives[$i]##*/}" "${sums[$i]}"
		done
	} >>"$summary"
	echo "Verified against run $RUN_ID, tag ${tags[0]}:"
	for i in "${!archives[@]}"; do
		printf '%s  %s\n' "${sums[$i]}" "${archives[$i]##*/}"
	done
}

case "${1:-}" in
find) find_run ;;
exists) any_run ;;
verify) verify ;;
*)
	echo "usage: $0 find|exists|verify" >&2
	exit 2
	;;
esac
