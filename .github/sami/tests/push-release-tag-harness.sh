#!/usr/bin/env bash
# Usage: bash push-release-tag-harness.sh [script] [case]
# The script is real; only its Git, GitHub CLI, and SSH transport is offline.
set -euo pipefail

here="$(cd "$(dirname -- "$0")" && pwd)"
script="${1:-$here/../push-release-tag.sh}"
only="${2:-}"
if [ "$#" -gt 2 ] || [ ! -f "$script" ]; then
	printf 'push-release-tag harness: expected a readable script, got %s\n' "$script" >&2
	exit 2
fi
script="$(cd "$(dirname -- "$script")" && pwd)/$(basename -- "$script")"
work="$(mktemp -d)"
trap 'rm -rf -- "$work"' EXIT
mkdir -p "$work/bin"

cat >"$work/bin/transport" <<'STUB'
#!/usr/bin/env bash
set -euo pipefail

repo_url="https://github.com/cybermonklabs/oh-my-pi"
ssh_url="ssh://git@github.com/cybermonklabs/oh-my-pi.git"
ref="refs/tags/$TAG"
source="$GITHUB_SHA"
fingerprint='SHA256:xbH/5G+4+FxhTVd4JDvR1d/bUM8QXa6NmyBRKpdDaUc'
host_pin='github.com ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIOMqqnkVzrm0SdG6UOoqKLsabgH5C9okWi0dh2l9GKJl'
public='ssh-ed25519 offline-public-fixture'

log() { printf '%s\n' "$*" >>"$CASE_DIR/events"; }
fixture_error() { log "fixture-error $*"; printf 'fixture error: %s\n' "$*" >&2; exit 99; }
case "${0##*/}" in
	git)
		while [ "$#" -ge 2 ]; do
			case "$1" in -C|-c) shift 2 ;; *) break ;; esac
		done
		cmd="$1"
		shift
		case "$cmd" in
			init)
				while [ "$#" -gt 0 ]; do
					case "$1" in -q|--quiet|--bare) ;; "$TMPDIR"/*) mkdir -p -- "$1" ;; *) fixture_error 'unexpected git init' ;; esac
					shift
				done
				;;
			check-ref-format)
				[[ "$#" == 1 && "$1" == "$ref" ]] || fixture_error 'wrong ref validation operand'
				;;
			ls-remote)
				exit_code=0
				while [ "$#" -gt 0 ]; do
					case "$1" in --exit-code) exit_code=2 ;; --refs|--tags) ;; *) break ;; esac
					shift
				done
				[[ "$#" == 2 && ( "$1" == "$repo_url" || "$1" == "$repo_url.git" ) && "$2" == "$ref" ]] \
					|| fixture_error 'git lookup must name the exact HTTPS repository and tag'
				log lookup
				if [ -s "$CASE_DIR/remote-ref" ]; then
					printf '%s\t%s\n' "$(<"$CASE_DIR/remote-ref")" "$ref"
				else
					exit "$exit_code"
				fi
				;;
			fetch)
				while [ "$#" -gt 0 ]; do
					case "$1" in -q|--quiet|--no-tags|--depth=1) ;; *) break ;; esac
					shift
				done
				[[ "$#" == 2 && ( "$1" == "$repo_url" || "$1" == "$repo_url.git" ) && "$2" == "$source" ]] \
					|| fixture_error 'git fetch must request the exact source over HTTPS'
				printf '%s\n' "$source" >"$CASE_DIR/fetch-head"
				log fetch
				;;
			rev-parse)
				if [ "${1:-}" = --verify ]; then shift; fi
				[[ "$#" == 1 && ( "$1" == 'FETCH_HEAD^{commit}' || "$1" == 'FETCH_HEAD' || "$1" == "$source^{commit}" ) ]] \
					|| fixture_error 'unexpected git rev-parse'
				if [ ! -s "$CASE_DIR/fetch-head" ]; then
					log 'rev-parse missing FETCH_HEAD'
					printf 'fatal: Needed a single revision\n' >&2
					exit 128
				fi
				cat "$CASE_DIR/fetch-head"
				;;
			push)
				while [ "$#" -gt 0 ]; do
					case "$1" in -q|--quiet|--porcelain|--no-follow-tags) ;; *) break ;; esac
					shift
				done
				[[ "$#" == 2 && "$2" == "$source:$ref" ]] || fixture_error 'git push must use only the exact non-force refspec'
				case "$1" in
					"$repo_url"|"$repo_url.git")
						log 'push HTTPS'
						printf '%s\n' 'HTTPS push refused by the offline fixture' >&2
						exit 1
						;;
					"$ssh_url")
						log 'push SSH'
						[[ "${GIT_SSH_COMMAND:-}" == 'ssh '* ]] || fixture_error 'git push did not supply isolated SSH'
						# Git normally invokes this configured command with the host and receive-pack arguments.
						bash -c "$GIT_SSH_COMMAND \"\$@\"" ssh-command git@github.com \
							"git-receive-pack '/cybermonklabs/oh-my-pi.git'" || exit "$?"
						[ ! -s "$CASE_DIR/remote-ref" ] || fixture_error 'git push attempted to change an existing tag'
						printf '%s\n' "$source" >"$CASE_DIR/remote-ref"
						printf '*\t%s:%s\t[new tag]\n' "$source" "$ref"
						;;
					*) fixture_error 'unexpected push destination' ;;
				esac
				;;
			*) fixture_error "unexpected git command: $cmd" ;;
		esac
		;;
	gh)
		[[ "$#" == 4 && "$1" == api && "$2" == "repos/cybermonklabs/oh-my-pi/commits/$ref" && "$3" == --jq && "$4" == .sha ]] \
			|| fixture_error 'unexpected gh call'
		log 'lookup GH'
		if [ -s "$CASE_DIR/remote-ref" ]; then
			cat "$CASE_DIR/remote-ref"
		else
			printf '%s\n' 'gh: No commit found for tag (HTTP 422)' >&2
			exit 1
		fi
		;;
	ssh-keygen)
		case "${1:-}" in
			-y)
				[[ "$#" == 5 && "$2" == -P && -z "$3" && "$4" == -f && "$5" == "$TMPDIR"/* ]] \
					|| fixture_error 'ssh-keygen did not read the isolated key noninteractively'
				[[ -f "$5" && ! -L "$5" && "$(<"$5")" == 'offline-private-fixture-not-a-key' ]] \
					|| fixture_error 'ssh-keygen did not receive the injected fixture'
				mode="$(stat -c '%a' "$5" 2>/dev/null || stat -f '%Lp' "$5")"
				[[ "$mode" == 600 ]] || fixture_error 'private identity is not mode 0600'
				printf '%s\n' "$5" >>"$CASE_DIR/temporary-files"
				log public-key
				printf '%s\n' "$public"
				;;
			-l)
				[[ "$#" == 5 && "$2" == -E && "$3" == sha256 && "$4" == -f && "$5" == /dev/stdin ]] \
					|| fixture_error 'unexpected ssh-keygen fingerprint invocation'
				IFS= read -r derived || fixture_error 'no derived public key on stdin'
				[[ "$derived" == "$public" ]] || fixture_error 'fingerprint used the wrong public identity'
				log fingerprint
				if [[ "$CASE_NAME" == mismatched-key ]]; then
					fingerprint='SHA256:+DiY3wvvV6TuJJhbpZisF/zLDA0zPMSvHdkr4UvCOqU'
				fi
				printf '256 %s fixture (ED25519)\n' "$fingerprint"
				;;
			*) fixture_error 'unexpected ssh-keygen command' ;;
		esac
		;;
	ssh)
		options=()
		config='' identity='' hosts=''
		while [ "$#" -ge 2 ]; do
			case "$1" in
				-F) [[ -z "$config" ]] || fixture_error 'multiple SSH configuration files'; config="$2" ;;
				-i) [[ -z "$identity" ]] || fixture_error 'multiple SSH identities'; identity="$2" ;;
				-o)
					case "$2" in
						UserKnownHostsFile=*) [[ -z "$hosts" ]] || fixture_error 'multiple known-host files'; hosts="${2#*=}" ;;
						*) options+=("$2") ;;
					esac
					;;
				*) break ;;
			esac
			shift 2
		done
		[[ "$#" == 2 && "$1" == git@github.com && "$2" == "git-receive-pack '/cybermonklabs/oh-my-pi.git'" ]] \
			|| fixture_error 'SSH did not target the exact fork receive-pack'
		[[ "$config" == /dev/null && "$identity" == "$TMPDIR"/* && "$hosts" == "$TMPDIR"/* ]] \
			|| fixture_error 'SSH config or identity is not isolated'
		[[ -s "$CASE_DIR/temporary-files" && "$(<"$CASE_DIR/temporary-files")" == "$identity" ]] \
			|| fixture_error 'SSH identity differs from the fingerprinted identity'
		[[ -f "$hosts" && ! -L "$hosts" && "$(<"$hosts")" == "$host_pin" ]] \
			|| fixture_error 'SSH did not receive the published GitHub Ed25519 host key'
		for wanted in StrictHostKeyChecking=yes GlobalKnownHostsFile=/dev/null HostKeyAlgorithms=ssh-ed25519 \
			IdentitiesOnly=yes IdentityAgent=none BatchMode=yes PreferredAuthentications=publickey; do
			found=0
			for option in "${options[@]}"; do
				if [[ "${option%%=*}" == "${wanted%%=*}" ]]; then
					[[ "$option" == "$wanted" && "$found" == 0 ]] || fixture_error "conflicting SSH option $wanted"
					found=1
				fi
			done
			[[ "$found" == 1 ]] || fixture_error "missing SSH option $wanted"
		done
		printf '%s\n' "$hosts" >>"$CASE_DIR/temporary-files"
		log 'ssh receive-pack'
		if [[ "$CASE_NAME" == ssh-refused ]]; then
			printf '%s\n' 'git@github.com: Permission denied (publickey).' >&2
			exit 255
		fi
		;;
	*) fixture_error 'unexpected transport' ;;
esac
STUB
chmod +x "$work/bin/transport"
for command in git gh ssh ssh-keygen sleep; do ln -s transport "$work/bin/$command"; done

source_sha=376ea378f1bf2be6558265372750f7265753ddcb
other_sha=7e7b080fdfd692e4b22d353cf1cc1a477f3b81e9
passed=0 failed=0

run_case() {
	local name="$1" expected_exit="$2" existing="$3" expected_pushes="$4" expected_fingerprints="$5" expected_tip="$6"
	local case_dir="$work/$name" key='offline-private-fixture-not-a-key' rc=0 actual_tip pushes count path problems=()
	[[ -z "$only" || "$only" == "$name" ]] || return 0
	mkdir -p "$case_dir/tmp" "$case_dir/home"
	: >"$case_dir/events"
	: >"$case_dir/temporary-files"
	printf '%s' "$existing" >"$case_dir/remote-ref"
	if [[ "$name" == blank-key ]]; then key='  '; fi

	env -i PATH="$work/bin:$PATH" HOME="$case_dir/home" TMPDIR="$case_dir/tmp" RUNNER_TEMP="$case_dir/tmp" LC_ALL=C \
		CASE_DIR="$case_dir" CASE_NAME="$name" GIT_CONFIG_NOSYSTEM=1 GIT_CONFIG_GLOBAL=/dev/null \
		GITHUB_SERVER_URL=https://github.com GITHUB_REPOSITORY=cybermonklabs/oh-my-pi GITHUB_SHA="$source_sha" \
		TAG=v0.0.0-sami.20000101-000000 GH_TOKEN= SAMI_RELEASE_TAG_SSH_KEY="$key" \
		"$BASH" "$script" >"$case_dir/output" 2>&1 || rc=$?

	actual_tip="$(<"$case_dir/remote-ref")"
	pushes="$(grep '^push ' "$case_dir/events" || true)"
	count="$(grep -c '^fingerprint$' "$case_dir/events" || true)"
	if { [[ "$expected_exit" == success && "$rc" != 0 ]] || [[ "$expected_exit" == failure && "$rc" == 0 ]]; }; then
		problems+=("expected $expected_exit, helper exited $rc")
	fi
	[[ "$pushes" == "$expected_pushes" ]] || problems+=("expected push sequence [${expected_pushes:-none}], observed [${pushes:-none}]")
	[[ "$count" == "$expected_fingerprints" ]] || problems+=("expected $expected_fingerprints fingerprint checks, observed $count")
	[[ "$actual_tip" == "$expected_tip" ]] || problems+=("expected tag at [${expected_tip:-absent}], observed [${actual_tip:-absent}]")
	if [[ -n "$expected_pushes" ]] && ! grep -qx 'ssh receive-pack' "$case_dir/events"; then
		problems+=('the pinned SSH command did not reach receive-pack')
	fi
	if [[ -n "$existing" ]] && ! grep -qx lookup "$case_dir/events"; then
		problems+=('the existing tag was not read from the exact ref')
	fi
	while IFS= read -r path; do
		if [[ -e "$path" || -L "$path" ]]; then problems+=("credential material remains at $path"); fi
	done <"$case_dir/temporary-files"
	if grep -q '^fixture-error ' "$case_dir/events"; then problems+=('the transport received an unexpected command'); fi

	if [ "${#problems[@]}" -eq 0 ]; then
		passed=$((passed + 1))
		printf 'PASS %s\n' "$name"
	else
		failed=$((failed + 1))
		printf 'FAIL %s\n' "$name"
		printf '    | %s\n' "${problems[@]}"
		while IFS= read -r line; do printf '    | %s\n' "$line"; done <"$case_dir/events"
		while IFS= read -r line; do printf '    | %s\n' "$line"; done <"$case_dir/output"
	fi
}

run_case ssh-success success '' 'push SSH' 1 "$source_sha"
run_case blank-key failure '' '' 0 ''
run_case mismatched-key failure '' '' 1 ''
run_case ssh-refused failure '' 'push SSH' 1 ''
run_case already-exact success "$source_sha" '' 0 "$source_sha"
run_case wrong-ref failure "$other_sha" '' 0 "$other_sha"
if [ "$((passed + failed))" -eq 0 ]; then
	printf 'push-release-tag harness: unknown case %s\n' "$only" >&2
	exit 2
fi
printf 'push-release-tag harness: %d passed, %d failed\n' "$passed" "$failed"
[ "$failed" -eq 0 ]
