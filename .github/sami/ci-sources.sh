#!/usr/bin/env bash
# The release ci-sources of cybermonklabs/oh-my-pi: the fork's own copy of each file the fork's CI
# downloads by a pinned sha256, which .github/sami/fetch-verified.sh tries before the upstream URLs.
# Each asset is named by its sha256 and labelled with its upstream file name.
#
#   ci-sources.sh list [ROOT]     One line per sha256 of the fetch-verified.sh calls under
#                                 ROOT/.github (ROOT defaults to the repository this script is in):
#                                 `<sha256> TAB <first URL's file name> TAB <every URL, space-separated>`.
#                                 Every file there is read but fetch-verified.sh, this script and
#                                 .github/sami/tests. Each line that names fetch-verified.sh, other
#                                 than a comment, must be one call (its continued lines joined) of
#                                 the form
#                                   bash <path>/fetch-verified.sh "<title>" <destination> <sha256> <url>...
#                                 with <sha256> 64 lowercase hex digits and each <url> a literal
#                                 https URL (no quotes, no $). Any other such line prints an UNKNOWN
#                                 line with its file and line number, and list exits 1, as it does
#                                 when there is no call at all: a list that misses a call would let
#                                 upload and check pass over a pin they never saw.
#   ci-sources.sh upload [ROOT]   Each listed sha256 needs its byte count in .github/sami/pin-sizes.txt
#                                 (FETCH_VERIFIED_SIZES), or it fails by name, whatever the release
#                                 holds. Each, judged on a fresh read of the release: an
#                                 asset whose GitHub digest is sha256:<sha256> stays (HAVE). An
#                                 asset changed within the last 30 minutes (the upload job's own
#                                 time limit, so no uploader of it can still be running) can still
#                                 be in flight and is left alone, with a warning (LEFT). An older
#                                 asset with another digest, or none (an upload that failed, which
#                                 GitHub leaves as a `starter` asset, among them), is replaced
#                                 (REPLACED): the new bytes are fetched and checked first, the
#                                 release is read again, and the asset is deleted only if it is
#                                 still the same broken one; a delete another run made first
#                                 (HTTP 404) is read as such. Every consumer checks the sha256, so
#                                 replacing a wrong copy is safe. A missing one is downloaded by
#                                 fetch-verified.sh from its URLs, checked, and uploaded (UPLOADED).
#                                 When the upload fails, the release is read again: another run's
#                                 copy is accepted if its digest is right, and left if it is young;
#                                 with no copy at all (an upload that failed after the delete), the
#                                 pin fails by name and the next run uploads it. gh, with GH_TOKEN
#                                 and GH_REPO; it makes the release when there is none. It writes
#                                 the step output changed=true when it uploaded, replaced or left an
#                                 asset, else changed=false (GITHUB_OUTPUT, when set).
#   ci-sources.sh check [ROOT]    Each listed sha256, downloaded by fetch-verified.sh from the fork's
#                                 copy alone and checked: the copies the gate reads first are there
#                                 and right.
set -euo pipefail
here="$(cd "$(dirname "$0")" && pwd)"
tag=ci-sources

list() {
	local root="$1" files=() f
	while IFS= read -r f; do
		files+=("$f")
	done < <(find "$root/.github" -type f \
		! -path "$root/.github/sami/fetch-verified.sh" ! -path "$root/.github/sami/ci-sources.sh" \
		! -path "$root/.github/sami/tests/*" -print 2>/dev/null | LC_ALL=C sort)
	if [ "${#files[@]}" = 0 ]; then
		echo "UNKNOWN: no file under $root/.github"
		return 1
	fi
	# Each logical line that names fetch-verified.sh and is no comment: `<file> TAB <its first
	# line's number> TAB <the line>`, its lines joined exactly as bash joins them. A backslash
	# at the end of a line, outside a comment and outside single quotes, is removed with its
	# newline, and nothing is put in their place (`fetch-\` and `verified.sh` on the next line are
	# one word). An unquoted `#` that begins a word starts a comment, which runs to the end of the
	# line and continues nothing, even when it ends in a backslash: the command ends there, and the
	# next line is a command of its own. Then each is split into shell words (quotes kept) and held
	# to the one grammar above.
	awk -v sq="'" '
		function emit() { if (call != "" && index(call, "fetch-verified.sh")) printf "%s\t%d\t%s\n", file, start, call; call = "" }
		FNR == 1 { emit(); file = FILENAME }
		{
			line = $0; gsub(/\t/, " ", line)
			if (call == "") { start = FNR; quote = "" }
			# The code of this line, up to a comment, with the quote state carried from the line before.
			code = ""; comment = 0; n = length(line)
			for (i = 1; i <= n; i++) {
				c = substr(line, i, 1)
				if (quote == sq) { code = code c; if (c == sq) quote = ""; continue }
				if (c == "\\") { code = code c substr(line, i + 1, 1); i++; continue }
				if (quote == "\"") { code = code c; if (c == "\"") quote = ""; continue }
				if (c == "\"" || c == sq) { quote = c; code = code c; continue }
				if (c == "#") { sofar = call code; if (sofar == "" || substr(sofar, length(sofar), 1) == " ") { comment = 1; break } }
				code = code c
			}
			# An odd run of backslashes at the end of the code continues the line (an even one is
			# escaped backslashes); inside single quotes it is literal.
			trail = code; sub(/\\*$/, "", trail)
			if (!comment && quote != sq && (length(code) - length(trail)) % 2 == 1) { call = call substr(code, 1, length(code) - 1); next }
			call = call code
			emit()
		}
		END { emit() }
	' "${files[@]}" | awk -F'\t' -v root="$root/" -v q="'" '
		function words(s,   i, c, quote, cur, inword, n) {
			n = 0; cur = ""; quote = ""; inword = 0
			for (i = 1; i <= length(s); i++) {
				c = substr(s, i, 1)
				if (quote != "") { cur = cur c; if (c == quote) quote = ""; continue }
				if (c == "\"" || c == q) { quote = c; cur = cur c; inword = 1; continue }
				if (c == " ") { if (inword) { W[++n] = cur; cur = ""; inword = 0 }; continue }
				cur = cur c; inword = 1
			}
			if (inword) W[++n] = cur
			return n
		}
		function unknown(why) { printf "UNKNOWN: %s:%d: %s\n", file, $2, why; bad = 1 }
		BEGIN { calls = 0; bad = 0 }
		{
			file = $1; if (index(file, root) == 1) file = substr(file, length(root) + 1)
			text = $3; sub(/^ +/, "", text); sub(/ +$/, "", text)
			n = words(text)
			if (n < 5 || W[1] != "bash" || W[2] !~ /fetch-verified\.sh"?$/ || W[3] !~ /^".*"$/) {
				unknown("names fetch-verified.sh but is no call `bash <path>/fetch-verified.sh \"<title>\" <destination> <sha256> <url>...`: " text)
				next
			}
			if (length(W[5]) != 64 || W[5] !~ /^[0-9a-f]+$/) { unknown("argument " W[5] " is no literal sha256"); next }
			if (n < 6) { unknown("a call with no URL: " text); next }
			ok = 1
			for (i = 6; i <= n; i++) if (W[i] !~ /^https:\/\/[^ "$`\\;|&<>(){}]+$/ || index(W[i], q)) { unknown("argument " W[i] " is no literal https URL"); ok = 0; break }
			if (!ok) next
			calls++
			sha = W[5]
			if (!(sha in seen)) { seen[sha] = 1; order[++m] = sha; name[sha] = W[6]; sub(/.*\//, "", name[sha]) }
			for (i = 6; i <= n; i++) if (!((sha, W[i]) in had)) { had[sha, W[i]] = 1; all[sha] = all[sha] (all[sha] == "" ? "" : " ") W[i] }
		}
		END {
			if (bad) exit 1
			if (calls == 0) { print "UNKNOWN: no fetch-verified.sh call in " root ".github"; exit 1 }
			for (j = 1; j <= m; j++) printf "%s\t%s\t%s\n", order[j], name[order[j]], all[order[j]]
		}
	'
}

pins() { # <root>: its list, or a failure that names what it could not read
	local out
	out="$(list "$1")" || { printf '%s\n' "$out"; echo "::error title=ci-sources::the pinned downloads could not be listed"; exit 1; }
	printf '%s\n' "$out"
}

# assets: `<id> TAB <name> TAB <digest or nothing> TAB <state> TAB <seconds since updated_at>` for
# each asset of the release; fails when the release cannot be read (none yet, among other reasons).
assets() {
	gh api "repos/$GH_REPO/releases/tags/$tag" \
		--jq '.assets[] | [.id, .name, (.digest // ""), .state, ((now - (.updated_at | fromdateiso8601)) | floor)] | @tsv'
}
# asset_row <sha256>: the asset named <sha256>, read now (`<id> TAB <digest> TAB <state> TAB
# <age>`, the digest `-` when it has none), or nothing.
asset_row() { assets | awk -F'\t' -v n="$1" -v OFS='\t' '$2 == n { print $1, ($3 == "" ? "-" : $3), $4, $5; exit }'; }
# An asset changed within this many seconds can still be in flight: 30 minutes, the upload job's
# timeout-minutes, so no run of it that touched the asset can still be running after that. Its
# state does not decide: GitHub leaves a failed upload as a `starter` asset for good, so an old
# starter is a broken copy, not an upload under way.
inflight=1800
# left <sha256> <name> <why>: an asset this run leaves alone because it can still be in flight.
# A warning, and changed=true, so the copy check runs and names it if it stays broken; a run
# after 30 minutes replaces it.
left() {
	echo "::warning title=ci-sources::LEFT $1 $2: $3; not touched now: a run after $((inflight / 60)) minutes replaces it if it is still broken"
	changed=true
}

root="${2:-$(cd "$here/../.." && pwd)}"
case "${1:-}" in
list)
	list "$root"
	;;
upload)
	: "${GH_REPO:?GH_REPO names the repository}" "${GH_TOKEN:?GH_TOKEN is needed}"
	table="$(pins "$root")"
	if ! assets >/dev/null 2>&1; then
		gh release create "$tag" --prerelease --latest=false --title "$tag: pinned CI downloads" \
			--notes "The fork's own copy of each file its CI downloads by a pinned sha256, named by that sha256 (.github/sami/ci-sources.sh, .github/sami/fetch-verified.sh)." ||
			echo "the release could not be made; reading it again (another run may have made it)"
		assets >/dev/null
	fi
	d="$(mktemp -d)"
	rc=0 changed=false
	sizes="${FETCH_VERIFIED_SIZES:-$here/pin-sizes.txt}"
	while IFS=$'\t' read -r sha name urls; do
		# Every fetch of a pin with no byte count fails before it asks any source (fetch-verified.sh
		# times each source from it), so a pin's push that left its count out fails here, by name,
		# even when the release already holds its copy.
		if ! awk -v s="$sha" '$1 == s && $2 ~ /^[0-9]+$/ && $2 > 0 { f = 1 } END { exit !f }' "$sizes" 2>/dev/null; then
			echo "::error title=ci-sources::$name ($sha): no byte count in $sizes, so every fetch of it fails before asking a source; add its line there"
			rc=1
			continue
		fi
		# Judged on a read made now, not on one made before the other pins: another run's upload may
		# have completed since.
		id="" digest="" state="" age="" broken=""
		IFS=$'\t' read -r id digest state age <<<"$(asset_row "$sha")" || true
		if [ -n "$id" ]; then
			if [ "$digest" = "sha256:$sha" ]; then
				echo "HAVE $sha $name"
				continue
			fi
			if [ "$age" -lt "$inflight" ]; then
				left "$sha" "$name" "asset $id can still be in flight (state $state, changed $age s ago)"
				continue
			fi
			broken="$id"
		fi
		# The bytes are fetched and checked before anything is deleted, so a broken copy is never
		# traded for none.
		# shellcheck disable=SC2086 # the URLs are one word each
		if ! bash "$here/fetch-verified.sh" "ci-sources $name" "$d/$sha" "$sha" $urls; then
			echo "::error title=ci-sources::$name ($sha): no source gave the pinned bytes, so the release still lacks it"
			rc=1
			continue
		fi
		if [ -n "$broken" ]; then
			id2="" digest2="" state2="" age2=""
			IFS=$'\t' read -r id2 digest2 state2 age2 <<<"$(asset_row "$sha")" || true
			if [ "$id2" = "$broken" ] && [ "$digest2" = "sha256:$sha" ]; then
				echo "HAVE $sha $name: asset $id2 gained its digest while this run fetched the bytes"
				rm -f -- "$d/$sha"
				continue
			fi
			if [ -n "$id2" ] && { [ "$id2" != "$broken" ] || [ "$age2" -lt "$inflight" ]; }; then
				left "$sha" "$name" "asset $id2 changed while this run fetched the bytes (state $state2, digest ${digest2/#-/none}, changed $age2 s ago)"
				rm -f -- "$d/$sha"
				continue
			fi
			if [ -n "$id2" ]; then
				echo "REPLACED $sha $name: the release held it as asset $broken with digest ${digest/#-/none}, state $state, changed $age s ago; the new bytes are checked, so asset $broken is deleted and they are uploaded"
				changed=true
				if ! gh api -X DELETE "repos/$GH_REPO/releases/assets/$broken" 2>"$d/err"; then
					# Another run may have deleted it first (HTTP 404): read the release again. Gone:
					# upload. Still there: leave it, and fail by name; the next run tries again.
					id3="$(asset_row "$sha" | cut -f1)" || true
					if [ "$id3" = "$broken" ]; then
						echo "::error title=ci-sources::$name ($sha): asset $broken could not be deleted, so it was not replaced: $(tr '\n' ' ' <"$d/err")"
						rc=1
						rm -f -- "$d/$sha" "$d/err"
						continue
					fi
					echo "REPLACED $sha $name: asset $broken was already deleted by another run; uploading the checked bytes"
				fi
			fi
		fi
		if gh release upload "$tag" "$d/$sha#$name" 2>"$d/err"; then
			echo "UPLOADED $sha $name"
			changed=true
		else
			id2="" digest2="" state2="" age2=""
			IFS=$'\t' read -r id2 digest2 state2 age2 <<<"$(asset_row "$sha")" || true
			if [ -z "$id2" ]; then
				# HTTP 502 and the like. The release holds no copy now; the next run finds it missing and
				# uploads it, as the first run did.
				echo "::error title=ci-sources::$name ($sha): the upload failed, and the release does not hold it; the next run uploads it: $(tr '\n' ' ' <"$d/err")"
				rc=1
			elif [ "$digest2" = "sha256:$sha" ]; then
				echo "HAVE $sha $name: another run uploaded it first, with the right digest"
			elif [ "$age2" -lt "$inflight" ]; then
				left "$sha" "$name" "another run uploaded it first (asset $id2, state $state2, digest ${digest2/#-/none}, changed $age2 s ago)"
			else
				echo "::error title=ci-sources::$name ($sha): the upload failed, and the release holds asset $id2 with digest ${digest2/#-/none}, changed $age2 s ago; the next run replaces it: $(tr '\n' ' ' <"$d/err")"
				rc=1
			fi
		fi
		rm -f -- "$d/$sha" "$d/err"
	done <<<"$table"
	rm -f -- "$d/err"
	rmdir -- "$d"
	echo "changed=$changed"
	[ -z "${GITHUB_OUTPUT:-}" ] || echo "changed=$changed" >>"$GITHUB_OUTPUT"
	exit "$rc"
	;;
check)
	table="$(pins "$root")"
	d="$(mktemp -d)"
	n=0 rc=0
	while IFS=$'\t' read -r sha name _; do
		if bash "$here/fetch-verified.sh" "ci-sources check $name" "$d/$sha" "$sha" >"$d/log" 2>&1; then
			echo "OK $sha $name $(wc -c <"$d/$sha" | tr -d ' ') bytes, $(tail -n 1 "$d/log")"
		else
			cat "$d/log"
			echo "::error title=ci-sources::$name ($sha): the fork's copy is missing or wrong"
			rc=1
		fi
		n=$((n + 1))
		rm -f -- "$d/$sha" "$d/log"
	done <<<"$table"
	rmdir -- "$d"
	echo "CHECKED $n pinned downloads from the release $tag of cybermonklabs/oh-my-pi; $([ "$rc" = 0 ] && echo "all present and right" || echo "some missing or wrong")"
	exit "$rc"
	;;
*)
	echo "usage: ci-sources.sh list [ROOT] | upload [ROOT] | check [ROOT]" >&2
	exit 2
	;;
esac
