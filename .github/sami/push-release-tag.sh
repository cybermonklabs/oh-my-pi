#!/usr/bin/env bash
set +x
set -euo pipefail

fail() {
	printf '::error::%s\n' "$1" >&2
	exit 1
}

ssh_key="${SAMI_RELEASE_TAG_SSH_KEY:-}"
export -n ssh_key
unset SAMI_RELEASE_TAG_SSH_KEY GITHUB_TOKEN GH_TOKEN
unset GIT_CONFIG GIT_CONFIG_PARAMETERS GIT_DIR GIT_WORK_TREE GIT_COMMON_DIR
export GIT_CONFIG_COUNT=0 GIT_CONFIG_GLOBAL=/dev/null GIT_CONFIG_NOSYSTEM=1 GIT_TERMINAL_PROMPT=0

repo=cybermonklabs/oh-my-pi
https="https://github.com/$repo"
ssh="ssh://git@github.com/$repo.git"
sha="${GITHUB_SHA:-}"
tag="${TAG:-}"
ref="refs/tags/$tag"
[[ "${GITHUB_REPOSITORY:-}" == "$repo" && "${GITHUB_SERVER_URL:-}" == https://github.com ]] \
	|| fail 'Wrong repository for sami tag publication'
[[ "$sha" =~ ^[0-9a-f]{40}$ && -n "$tag" ]] || fail 'Expected a verified release tag and full workflow SHA'
git check-ref-format "$ref" || fail 'Invalid verified release tag'

umask 077
scratch="$(mktemp -d "${RUNNER_TEMP:-${TMPDIR:-/tmp}}/omp-release-tag.XXXXXXXX")"
trap 'rm -rf -- "$scratch"' EXIT
trap 'exit 129' HUP
trap 'exit 130' INT
trap 'exit 143' TERM
bare="$scratch/git"
git init -q --bare "$bare"

read_tag() {
	local result rc
	if result="$(git -C "$bare" -c http.followRedirects=false ls-remote --exit-code --refs "$https" "$ref" 2>/dev/null)"; then
		remote_sha="${result%%$'\t'*}"
		[[ "$remote_sha" =~ ^[0-9a-f]{40}$ && "$result" == "$remote_sha"$'\t'"$ref" ]] \
			|| fail 'GitHub did not return one exact release tag ref'
	else
		rc=$?
		[[ "$rc" == 2 && -z "$result" ]] || fail "Cannot read release tag $tag (Git exit $rc)"
		remote_sha=''
	fi
}

read_tag
if [[ -n "$remote_sha" ]]; then
	[[ "$remote_sha" == "$sha" ]] || fail "Tag $tag already names $remote_sha, not $sha; no release made"
	printf '::notice::Tag %s already names %s\n' "$tag" "$sha"
	exit 0
fi
[[ "$ssh_key" =~ [^[:space:]] ]] || fail 'SAMI_RELEASE_TAG_SSH_KEY is missing or blank'
git -C "$bare" -c http.followRedirects=false fetch -q --no-tags --depth=1 "$https" "$sha" \
	|| fail "Cannot fetch the attested workflow commit $sha"
fetched="$(git -C "$bare" rev-parse 'FETCH_HEAD^{commit}')" || fail 'Cannot verify the fetched workflow commit'
[[ "$fetched" == "$sha" ]] || fail "Fetched commit does not match the attested workflow commit $sha"

identity="$scratch/identity"
known_hosts="$scratch/known_hosts"
printf '%s' "$ssh_key" >"$identity"
[[ "$ssh_key" == *$'\n' ]] || printf '\n' >>"$identity"
unset ssh_key

public="$(ssh-keygen -y -P '' -f "$identity" </dev/null 2>/dev/null)" \
	|| fail 'Cannot read the release SSH identity'
[[ "$public" == 'ssh-ed25519 '* ]] || fail 'The release SSH identity is not Ed25519'
info="$(printf '%s\n' "$public" | ssh-keygen -l -E sha256 -f /dev/stdin 2>/dev/null)" \
	|| fail 'Cannot fingerprint the release SSH identity'
read -r _ fingerprint _ <<< "$info"
expected_fingerprint='SHA256:xbH/5G+4+FxhTVd4JDvR1d/bUM8QXa6NmyBRKpdDaUc'
[[ "$fingerprint" == "$expected_fingerprint" ]] || fail 'The release SSH deploy-key fingerprint does not match'

# GitHub's published Ed25519 server key, not the deploy key above.
printf '%s\n' 'github.com ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIOMqqnkVzrm0SdG6UOoqKLsabgH5C9okWi0dh2l9GKJl' >"$known_hosts"
ssh_command='ssh -F /dev/null -i "$SAMI_TAG_IDENTITY" -o IdentitiesOnly=yes -o IdentityAgent=none -o BatchMode=yes -o PreferredAuthentications=publickey -o ForwardAgent=no -o ConnectTimeout=8 -o StrictHostKeyChecking=yes -o HostKeyAlgorithms=ssh-ed25519 -o UpdateHostKeys=no -o "UserKnownHostsFile=$SAMI_TAG_KNOWN_HOSTS" -o GlobalKnownHostsFile=/dev/null'

# A normal tag push cannot replace an existing tag, even after a competing write.
if SAMI_TAG_IDENTITY="$identity" SAMI_TAG_KNOWN_HOSTS="$known_hosts" GIT_SSH_COMMAND="$ssh_command" GIT_SSH_VARIANT=ssh \
	git -C "$bare" push --porcelain "$ssh" "$sha:$ref" >/dev/null; then
	read_tag
	[[ "$remote_sha" == "$sha" ]] || fail "Cannot confirm tag $tag at $sha after SSH push"
	printf '::notice::Tag %s names %s\n' "$tag" "$sha"
else
	rc=$?
	fail "SSH push of tag $tag at $sha failed (Git exit $rc); no release made"
fi
