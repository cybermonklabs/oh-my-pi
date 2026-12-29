#!/usr/bin/env bash
# What every job here needs: bun, the tree's packages, the addon of another run (in the tree already), and LT_OMP, the
# argv of the omp under test: the tree's own command line, or with LT_VARIANT=published the newest published build.
set -euo pipefail
here=$(cd "$(dirname "$0")/.." && pwd)
bash "$here/sami-checks/bun.sh"
export PATH="$HOME/.bun/bin:$PATH"
(cd "$SC_TREE" && bun install --frozen-lockfile)
bash "$here/sami-checks/bun.sh" addon
if [[ "${LT_VARIANT:-}" == published* ]]; then
	mkdir -p "$RUNNER_TEMP/pub"
	gh release download v18.18.6-sami.20261226-171551 --repo cybermonklabs/oh-my-pi --pattern '*linux-x64.tar.gz' --output - | tar -xz -C "$RUNNER_TEMP/pub"
	exe=$(find "$RUNNER_TEMP/pub" -type f -name omp -perm -u+x | head -n 1)
	[ -n "$exe" ] || { find "$RUNNER_TEMP/pub" -maxdepth 3 | head -n 40; exit 1; }
	chmod -R a+rX "$RUNNER_TEMP/pub"
	printf 'LT_OMP=["%s"]\n' "$exe" >> "$GITHUB_ENV"
else
	printf 'LT_OMP=["%s","%s"]\n' "$HOME/.bun/bin/bun" "$SC_TREE/packages/coding-agent/src/cli.ts" >> "$GITHUB_ENV"
fi
