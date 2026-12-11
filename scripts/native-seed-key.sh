#!/usr/bin/env bash
# Hash the native build inputs in an exported Docker context, before a build
# creates outputs. Keep the input order aligned with natives_cache.CACHE_KEY_PATHS.
context=$1
trees=$2
git_dir=$(mktemp -d) || exit
trap 'rm -rf "$git_dir"' EXIT

git_context() {
	git --git-dir="$git_dir" --work-tree="$context" -C "$context" "$@"
}

# Never borrow the caller's repository, index or object database.
unset GIT_DIR GIT_WORK_TREE GIT_INDEX_FILE GIT_COMMON_DIR GIT_OBJECT_DIRECTORY GIT_ALTERNATE_OBJECT_DIRECTORIES
git init --bare "$git_dir" >/dev/null || exit
inputs=()
for input in crates Cargo.lock Cargo.toml rust-toolchain.toml .cargo packages/natives; do
	if [[ -e "$context/$input" ]]; then inputs+=("$input"); fi
done
git_context add -f -- "${inputs[@]}" \
	':(exclude)**/node_modules/**' ':(exclude)packages/natives/native/.build/**' || exit
tree=$(git_context write-tree) || exit
mkdir -p "$(dirname "$trees")" || exit
(set -o pipefail; printf '%s\n' "$tree:crates" "$tree:Cargo.lock" "$tree:Cargo.toml" \
	"$tree:rust-toolchain.toml" "$tree:.cargo" "$tree:packages/natives" \
	| git_context cat-file --batch-check >"$trees")
