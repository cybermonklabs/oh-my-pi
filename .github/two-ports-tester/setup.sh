#!/usr/bin/env bash
# What each job needs: bun, the tree's packages, the addon of another run (in the tree already), and TP_OMP, the argv
# of the omp under test as JSON: the tree's own command line, or with TP_VARIANT=published the newest published build.
set -euo pipefail
here=$(cd "$(dirname "$0")/.." && pwd)
bash "$here/sami-checks/bun.sh"
export PATH="$HOME/.bun/bin:$PATH"
if [ "${TP_VARIANT:-}" != published ]; then
	(cd "$SC_TREE" && bun install --frozen-lockfile > "$RUNNER_TEMP/bun-install.log" 2>&1) || { tail -n 40 "$RUNNER_TEMP/bun-install.log"; exit 1; }
	bash "$here/sami-checks/bun.sh" addon
fi
if [ "${TP_VARIANT:-}" = published ]; then
	mkdir -p "$RUNNER_TEMP/pub"
	gh release download "$TP_RELEASE" --repo cybermonklabs/oh-my-pi --pattern '*linux-x64.tar.gz' --output - | tar -xz -C "$RUNNER_TEMP/pub"
	exe=$(find "$RUNNER_TEMP/pub" -type f -name omp -perm -u+x | head -n 1)
	[ -n "$exe" ] || { find "$RUNNER_TEMP/pub" -maxdepth 3 | head -n 40; exit 1; }
	chmod -R a+rX "$RUNNER_TEMP/pub"
	"$exe" --version || true
	printf 'TP_OMP=["%s"]\n' "$exe" >> "$GITHUB_ENV"
else
	printf 'TP_OMP=["%s","%s"]\n' "$HOME/.bun/bin/bun" "$SC_TREE/packages/coding-agent/src/cli.ts" >> "$GITHUB_ENV"
fi
git -C "$SC_TREE" log --format='TREE %H %s' -n 1
