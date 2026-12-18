#!/usr/bin/env bash
# nextest.sh: cargo-nextest 0.9.151 in ${CARGO_HOME:-$HOME/.cargo}/bin, which every runner's PATH
# holds, for this runner's platform (ubuntu x86_64, macOS, Windows x86_64). The release archive
# comes from .github/sami/fetch-verified.sh (the fork's copy first, then nextest's GitHub release):
# taiki-e/install-action, which these jobs used before, downloads it from that release alone. The
# sha256s are the ones taiki-e/install-action's manifest gives for 0.9.151. A pinned file that no
# source gives fails the step.
set -euo pipefail
here="$(cd "$(dirname "$0")" && pwd)"
d="${RUNNER_TEMP:?RUNNER_TEMP names the scratch directory of the job}/cargo-nextest"
bin="${CARGO_HOME:-$HOME/.cargo}/bin"
# Git Bash's tar reads a drive letter (D:\a\_temp) as a remote host: Windows paths go Unix-style.
if command -v cygpath >/dev/null; then
	d="$(cygpath -u "$d")"
	bin="$(cygpath -u "$bin")"
fi
mkdir -p "$d" "$bin"
case "$(uname -s)/$(uname -m)" in
Linux/x86_64)
	bash "$here/fetch-verified.sh" "cargo-nextest 0.9.151" "$d/nextest.tar.gz" \
		1d4ce302b820c41f4b89c5fb9bce45f0f0c94882c1cf08fc360caf08be6e7df4 \
		https://github.com/nextest-rs/nextest/releases/download/cargo-nextest-0.9.151/cargo-nextest-0.9.151-x86_64-unknown-linux-gnu.tar.gz
	exe=cargo-nextest
	;;
Darwin/*)
	bash "$here/fetch-verified.sh" "cargo-nextest 0.9.151" "$d/nextest.tar.gz" \
		d1d7d025d4bfc9fb154cd76aea3949bd78534829a0589abefa6e5dd4edb135dd \
		https://github.com/nextest-rs/nextest/releases/download/cargo-nextest-0.9.151/cargo-nextest-0.9.151-universal-apple-darwin.tar.gz
	exe=cargo-nextest
	;;
MINGW*/x86_64 | MSYS*/x86_64 | CYGWIN*/x86_64)
	bash "$here/fetch-verified.sh" "cargo-nextest 0.9.151" "$d/nextest.tar.gz" \
		e51bdb4b5883df48f335381b287378edb244318fac65ae0adaf6b9e69298246b \
		https://github.com/nextest-rs/nextest/releases/download/cargo-nextest-0.9.151/cargo-nextest-0.9.151-x86_64-pc-windows-msvc.tar.gz
	exe=cargo-nextest.exe
	;;
*)
	echo "::error title=cargo-nextest::no cargo-nextest 0.9.151 is pinned for $(uname -s)/$(uname -m)"
	exit 1
	;;
esac
tar -xzf "$d/nextest.tar.gz" -C "$d"
cp "$d/$exe" "$bin/$exe"
chmod +x "$bin/$exe"
"$bin/$exe" nextest --version
