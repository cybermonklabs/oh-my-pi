#!/usr/bin/env bash
# Fail when a new fork release does not carry the previous release's commits.
#
# Member branches can be rebased onto a new upstream base, and publication
# can retain the previous release's ancestry. This check compares commit
# content through stable patch ids of zero-context diffs
# (`git log --no-prefix -p -U0 | git patch-id --stable`, which survive
# rebasing onto a moved base):
#
#   missing   a commit of the previous release that is not in the new
#             release's history and whose patch id no commit the new release
#             adds (fork or upstream) has;
#   reverted  a fork commit of the previous release, carried or not, whose
#             inverse patch id a fork commit the new release adds has, or
#             that such a commit names in "This reverts commit <sha>". A
#             member that grows by reverting part of itself still contains
#             the original commit, so ancestry alone would call it carried.
#
# Each finding must be named in the allow-list with a reason, one per line:
#   <commit sha, 12+ hex chars>  <reason>
# Blank lines and lines starting with '#' are ignored. An entry with no reason
# is an error. A squashed or reworded rebuild changes every patch id, so it is
# a finding for every commit it rewrote: name them, or keep the originals.
#
# These findings do not detect partial content loss from an ancestral commit.
# Disclose approved hunk changes in optional .github/sami/content-drops.md,
# read from --new's committed tree, never from the working copy. Its first
# line is exactly
#   Previous release commit: <full 40-character lowercase hex commit id>
# and must name resolved --prev. The rest is reviewed Markdown, appended
# byte for byte by --notes, with at least one non-blank line. A blob identical
# at --prev was already published and is not repeated or validated again.
# New or changed input is validated even without --notes. It never allows a
# finding; the check does not judge its prose. Missing input adds nothing.
# The generated notes are the complete attested release body. Their first
# line is "Previous release: ..." for release-candidate.sh's binding check,
# followed by the Automated build and Commit information, then carry
# findings and disclosures. Commit names resolved --new, not the working
# copy's HEAD. See sami-build.yml's publish comment for automatic publication
# limits and the manual publication procedure.
#
# Usage: carry-check.sh [--prev REV] [--new REV] [--upstream REV] [--allow FILE]
#                       [--notes FILE]
#   --prev      previous release (default: newest v*-sami.* tag not on --new)
#   --new       candidate release (default: HEAD)
#   --upstream  upstream trunk (default: upstream/main)
#   --allow     allow-list (default: .github/sami/carried-drops.txt in the
#               current checkout)
#   --notes     write the complete release body: the previous release,
#               automated-build information and candidate commit, each
#               allow-listed drop with its reason, and new content-drops.md
# Exit: 0 carried or allowed, 1 unallowed findings, 2 usage or git error, a
#       malformed allow-list or content-drops.md, or notes that are not UTF-8
#       or are over GitHub's 125000-character limit for a release body.
set -euo pipefail

prev="" new="HEAD" upstream="upstream/main" allow="" notes=""
while (($#)); do
	case "$1" in
	--prev) prev="$2"; shift 2 ;;
	--new) new="$2"; shift 2 ;;
	--upstream) upstream="$2"; shift 2 ;;
	--allow) allow="$2"; shift 2 ;;
	--notes) notes="$2"; shift 2 ;;
	-h | --help) sed -n '2,/^set -euo/p' "$0" | sed '$d; s/^# \{0,1\}//'; exit 0 ;;
	*) echo "carry-check: unknown argument: $1" >&2; exit 2 ;;
	esac
done

die() { echo "carry-check: $*" >&2; exit 2; }

new=$(git rev-parse --verify --quiet "$new^{commit}") || die "cannot resolve --new"
upstream=$(git rev-parse --verify --quiet "$upstream^{commit}") || die "cannot resolve --upstream (fetch upstream trunk first)"
if [[ -z $prev ]]; then
	while read -r tag; do
		c=$(git rev-parse "$tag^{commit}")
		if [[ $c != "$new" ]]; then prev=$tag; break; fi
	done < <(git tag -l 'v*-sami.*' --sort=-creatordate)
	[[ -n $prev ]] || die "no previous v*-sami.* tag; pass --prev"
fi
prev_label=$prev
prev=$(git rev-parse --verify --quiet "$prev^{commit}") || die "cannot resolve --prev"
[[ -n $allow ]] || allow="$(git rev-parse --show-toplevel)/.github/sami/carried-drops.txt"

tmp=$(mktemp -d)
trap 'rm -rf "$tmp"' EXIT

# patch_ids OUT [-R] REV-LIST-ARGS...: "<patch-id> <commit>" per non-merge
# commit. A commit with an empty diff has no patch id; it carries nothing.
# -R swaps a/ and b/ in file headers, which patch-id hashes. Omit prefixes
# in every input so an actual inverse commit and the reversed old patch use
# identical file headers and produce the same id.
patch_ids() {
	local out=$1; shift
	local reverse=()
	if [[ ${1:-} == -R ]]; then reverse=(-R); shift; fi
	git log --no-merges --no-renames --no-color --no-prefix -p -U0 "${reverse[@]}" --format='commit %H' "$@" |
		git patch-id --stable | sort >"$out"
}

# The previous release's commits that the new release's history lacks.
git rev-list --no-merges "$new..$prev" >"$tmp/prev-only"
# Everything the new release adds over the previous one (fork and upstream),
# and the fork part alone.
patch_ids "$tmp/new-all" "$prev..$new"
patch_ids "$tmp/new-fork" "$prev..$new" "^$upstream"
# The previous release's fork commits, as inverse patches.
git rev-list --no-merges "$prev" "^$upstream" >"$tmp/prev-fork"
patch_ids "$tmp/prev-fork-inv" -R "$prev" "^$upstream"

declare -A finding=()
cut -d' ' -f1 "$tmp/new-all" | sort -u >"$tmp/new-all-ids"
if [[ -s $tmp/prev-only ]]; then
	patch_ids "$tmp/prev-only-ids" --no-walk=unsorted --stdin <"$tmp/prev-only"
	while read -r pid c; do
		grep -qxF "$pid" "$tmp/new-all-ids" || finding[$c]=missing
	done <"$tmp/prev-only-ids"
fi
cut -d' ' -f1 "$tmp/new-fork" | sort -u >"$tmp/new-fork-ids"
while read -r pid c; do
	if grep -qxF "$pid" "$tmp/new-fork-ids"; then finding[$c]=reverted; fi
done <"$tmp/prev-fork-inv"
{ git log --no-merges --format=%B "$prev..$new" "^$upstream" | grep -oE 'This reverts commit [0-9a-f]{7,40}' || true; } |
	awk '{print $4}' | sort -u >"$tmp/revert-named"
while read -r short; do
	c=$(grep -m1 "^$short" "$tmp/prev-fork" || true)
	if [[ -n $c ]]; then finding[$c]=reverted; fi
done <"$tmp/revert-named"

declare -A allowed=()
if [[ -f $allow ]]; then
	lineno=0
	while IFS= read -r line || [[ -n $line ]]; do
		lineno=$((lineno + 1))
		[[ $line =~ ^[[:space:]]*(#|$) ]] && continue
		[[ $line =~ ^([0-9a-f]{12,40})[[:space:]]+([^[:space:]].*)$ ]] ||
			die "$allow:$lineno: expected '<sha, 12+ hex chars> <reason>'"
		allowed[${BASH_REMATCH[1]}]=${BASH_REMATCH[2]}
	done <"$allow"
fi
reason_for() {
	local k
	for k in "${!allowed[@]}"; do
		if [[ $1 == "$k"* ]]; then printf '%s' "${allowed[$k]}"; return 0; fi
	done
	return 1
}

echo "carry-check: previous $prev_label (${prev:0:12}) -> new ${new:0:12}, upstream ${upstream:0:12}"
echo "carry-check: $(wc -l <"$tmp/prev-only") previous-release commit(s) outside the new history; ${#finding[@]} finding(s)"

# Disclosures are separate from the legacy finding/allow-list gate.
content_drops=.github/sami/content-drops.md
# blob_at REV: the blob id of $content_drops in REV, or nothing.
blob_at() { git rev-parse --verify --quiet "$1:$content_drops" || true; }
content_blob=$(blob_at "$new")
if [[ -n $content_blob && $content_blob == "$(blob_at "$prev")" ]]; then
	echo "carry-check: $content_drops is the previous release's, published with it: not repeated"
elif [[ -n $content_blob ]]; then
	content_at="${new:0:12}:$content_drops"
	git cat-file blob "$content_blob" >"$tmp/content-drops" || die "cannot read $content_at"
	[[ $(head -n 1 "$tmp/content-drops") =~ ^Previous\ release\ commit:\ ([0-9a-f]{40})$ ]] ||
		die "$content_at:1: expected 'Previous release commit: <the previous release's full 40-hex commit id>'"
	[[ ${BASH_REMATCH[1]} == "$prev" ]] ||
		die "$content_at:1: names ${BASH_REMATCH[1]}, but the previous release is $prev_label ($prev); a changed file must name it and give the drops since it"
	tail -n +2 "$tmp/content-drops" >"$tmp/content-body"
	grep -q '[^[:space:]]' "$tmp/content-body" || die "$content_at: no disposition after its first line"
	echo "carry-check: $content_drops gives dispositions since ${prev:0:12} for the notes; it allows no finding"
fi

: >"$tmp/allowed"
: >"$tmp/failed"
for c in "${!finding[@]}"; do
	subject=$(git log -1 --format=%s "$c")
	if reason=$(reason_for "$c"); then
		printf '%s\t%s\t%s\t%s\n' "${finding[$c]}" "${c:0:12}" "$subject" "$reason" >>"$tmp/allowed"
	else
		printf '%s\t%s\t%s\n' "${finding[$c]}" "${c:0:12}" "$subject" >>"$tmp/failed"
	fi
done
sort -o "$tmp/allowed" "$tmp/allowed"
sort -o "$tmp/failed" "$tmp/failed"
awk -F'\t' '{printf "  allowed  %s  %s  %s  -- %s\n", $1, $2, $3, $4}' "$tmp/allowed"
awk -F'\t' '{printf "  FAIL     %s  %s  %s\n", $1, $2, $3}' "$tmp/failed"
if [[ -n $notes ]]; then
	{
		echo "Previous release: $prev_label (${prev:0:12})."
		echo
		echo "Automated build from the sami branch."
		echo
		echo "Commit: $new"
		echo
		if [[ -s $tmp/allowed ]]; then
			echo "Deliberately not carried from it (.github/sami/carried-drops.txt):"
			awk -F'\t' '{printf "- %s %s (%s): %s\n", $2, $3, $1, $4}' "$tmp/allowed"
		elif [[ -s $tmp/content-body ]] && git merge-base --is-ancestor "$prev" "$new"; then
			# The body below lists content that is not carried, so say
			# where the commits are, not that they are carried.
			echo "Every commit of it is in this release's history."
		elif [[ -s $tmp/content-body ]]; then
			echo "Every commit of it is in this release's history or has the same patch in it."
		else
			echo "Every commit of it is carried."
		fi
		if [[ -s $tmp/content-body ]]; then
			echo
			echo "Content of it deliberately not carried ($content_drops):"
			echo
			cat "$tmp/content-body"
		fi
	} >"$notes"
	# GitHub refuses a release body over 125000 characters, and publish
	# pushes the tag before it creates the release, so fail here, before any
	# tag exists. Count characters (code points), not bytes: UTF-32 has four
	# bytes per character in every locale. Notes that are not UTF-8 fail too:
	# the release step reads body_path as UTF-8 and turns each bad byte into
	# U+FFFD, so the release body would not be the attested file.
	chars=$(iconv -f UTF-8 -t UTF-32LE <"$notes" | wc -c) ||
		die "iconv could not read the notes ($notes) as UTF-8, so the release body would not be the attested file"
	chars=$((chars / 4))
	((chars <= 125000)) ||
		die "the notes ($notes) are $chars characters, and GitHub takes a release body of at most 125000 characters: shorten $content_drops or the allow-list reasons"
fi
bad=$(wc -l <"$tmp/failed")
if ((bad)); then
	echo "carry-check: $bad finding(s) not in $allow. Carry them, or add '<sha> <reason>' lines for deliberate drops." >&2
	exit 1
fi
echo "carry-check: every previous-release commit is carried or allowed"
