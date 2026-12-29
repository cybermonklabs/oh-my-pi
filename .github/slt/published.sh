#!/usr/bin/env bash
# published.sh: the published release v18.18.6-sami.20261226-233647 (linux-x64) unpacked under $RUNNER_TEMP/pub;
# its program is written to $GITHUB_ENV as OMP_PUBLISHED. Needs GH_TOKEN.
set -euo pipefail
tag=v18.18.6-sami.20261226-233647
mkdir -p "$RUNNER_TEMP/pub"
gh release download "$tag" --repo cybermonklabs/oh-my-pi --pattern '*linux-x64.tar.gz' --output - | tar -xz -C "$RUNNER_TEMP/pub"
exe=$(find "$RUNNER_TEMP/pub" -type f -name omp -perm -u+x | head -n 1)
[ -n "$exe" ] || { find "$RUNNER_TEMP/pub" -maxdepth 3 | head -n 40; exit 1; }
"$exe" --version
echo "OMP_PUBLISHED=$exe" >> "$GITHUB_ENV"
