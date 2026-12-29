#!/usr/bin/env bash
# setup.sh <tree dir>...: bun 1.4.5 (the release zip, sha256 checked) on PATH, then in each tree its packages
# (bun install --frozen-lockfile) and a check that the addon of run 52408205399 is the only one the loader can find.
set -euo pipefail
if [ ! -x "$HOME/.bun/bin/bun" ]; then
	zip=$RUNNER_TEMP/bun-linux-x64.zip
	curl -fsSL -o "$zip" https://github.com/oven-sh/bun/releases/download/bun-v1.4.5/bun-linux-x64.zip
	echo "94559b3b528995a49452f9f2404cec74f2efd7d06e0a000a8cd214b02c3666eb  $zip" | sha256sum -c -
	unzip -q -o -d "$RUNNER_TEMP/bun" "$zip"
	mkdir -p "$HOME/.bun/bin"
	install -m 0755 "$RUNNER_TEMP/bun/bun-linux-x64/bun" "$HOME/.bun/bin/bun"
	echo "$HOME/.bun/bin" >> "$GITHUB_PATH"
fi
export PATH="$HOME/.bun/bin:$PATH"
bun --version
for tree in "$@"; do
	(cd "$tree" && git log --format='TREE %H %s' -n 1 && bun install --frozen-lockfile > "$RUNNER_TEMP/install-$(basename "$tree").log" 2>&1) || { tail -n 30 "$RUNNER_TEMP/install-$(basename "$tree").log"; exit 1; }
	found=$(find "$tree/packages/natives/native" "$HOME/.bun/bin" -maxdepth 1 -name '*.node' -print | sort)
	n=$(printf '%s\n' "$found" | grep -c . || true)
	echo "ADDONS in $tree: $n: $found"
	[ "$n" = 1 ] || { echo "::error title=Addon::expected exactly one addon in $tree, found $n"; exit 1; }
done
