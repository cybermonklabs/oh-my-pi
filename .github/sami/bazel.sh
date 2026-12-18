#!/usr/bin/env bash
# bazel.sh <tree>: the Bazel the tree's .bazelversion names, for bazelisk to run in the job's later
# steps, and the rules_rust toolchain archives of the tree's MODULE.bazel in a distdir every Bazel
# of the job reads.
#
# bazelisk would download Bazel from releases.bazel.build alone; here a pinned version comes from
# .github/sami/fetch-verified.sh (the fork's copy first, then releases.bazel.build, then Bazel's
# GitHub release), and USE_BAZEL_VERSION names the file (GITHUB_ENV): bazelisk runs a Bazel given
# by an absolute path as it is and downloads nothing.
#
# rules_rust downloads its toolchain from static.rust-lang.org alone: for this platform's own
# builds, rustc, cargo, clippy, rustfmt, llvm-tools and rust-std (its toolchain repository with the
# host as exec and target, rust/private/repositories.bzl, and the same six for rust_host_tools,
# which crate_universe runs cargo with). Each archive pinned below whose sha256 the tree's
# MODULE.bazel pins too (its RUST_SHA256S) comes from fetch-verified.sh into
# $RUNNER_TEMP/bazel-distdir, which `common --distdir` in $HOME/.bazelrc names: Bazel takes a
# distdir file by its URL's name and that sha256 before it goes to the network. BAZEL_DISTDIR
# names it too (GITHUB_ENV), for a Bazel that runs with a HOME of its own (.github/sami/bazel-lock.sh).
# A tree that pins none of them (another toolchain) is left to Bazel, with a warning that names it.
#
# A pinned file that no source gives fails the step. A Bazel version or platform with no pin here
# (a tree whose Bazel is not this repository's) is left to bazelisk, with a warning that names it.
# The tests' case BZ3 fails when the repository's own .bazelversion, or one of the 6 archives its
# MODULE.bazel pins for ubuntu x86_64 or macOS arm64, has no pin here, so a bump brings its pins
# with it: take Bazel's sha256 from the .sha256 file beside the binary on releases.bazel.build, and
# each archive's from MODULE.bazel.
# FETCH_VERIFIED_DIR names the directory of fetch-verified.sh and BAZEL_PLATFORM the platform in
# place of this runner's (the regression harness in .github/sami/tests runs this with stubs).
set -euo pipefail
if [ "$#" != 1 ]; then
	echo "usage: bazel.sh <tree>" >&2
	exit 2
fi
tree="$1"
here="$(cd "$(dirname "$0")" && pwd)"
fv="${FETCH_VERIFIED_DIR:-$here}"
if [ ! -f "$tree/.bazelversion" ]; then
	echo "::error title=Bazel::$tree has no .bazelversion, so the Bazel bazelisk would run is unknown"
	exit 1
fi
version="$(tr -d ' \t\r\n' <"$tree/.bazelversion")"
platform="${BAZEL_PLATFORM:-}"
if [ -z "$platform" ]; then
	case "$(uname -s)/$(uname -m)" in
	Linux/x86_64) platform=linux-x86_64 ;;
	Darwin/arm64) platform=darwin-arm64 ;;
	*) platform="$(uname -s)-$(uname -m)" ;;
	esac
fi
tmp="${RUNNER_TEMP:?RUNNER_TEMP names the scratch directory of the job}"
dir="$tmp/bazel-$version"
bin="$dir/bazel-$version-$platform"
mkdir -p "$dir"
pinned=1
case "$version/$platform" in
9.2.0/linux-x86_64)
	bash "$fv/fetch-verified.sh" "Bazel 9.2.0" "$bin" \
		7668a95db1250f12c40407251e4e203b4ec8bf39bc495d2f485b2d8c99048694 \
		https://releases.bazel.build/9.2.0/release/bazel-9.2.0-linux-x86_64 \
		https://github.com/bazelbuild/bazel/releases/download/9.2.0/bazel-9.2.0-linux-x86_64
	;;
9.2.0/darwin-arm64)
	bash "$fv/fetch-verified.sh" "Bazel 9.2.0" "$bin" \
		dd466352a3e4d3581b8898740ee1ff208866ccbe25f8d367c5dcb950219587e6 \
		https://releases.bazel.build/9.2.0/release/bazel-9.2.0-darwin-arm64 \
		https://github.com/bazelbuild/bazel/releases/download/9.2.0/bazel-9.2.0-darwin-arm64
	;;
*)
	echo "::warning title=Bazel::no fork copy is pinned for Bazel $version on $platform; bazelisk downloads it from releases.bazel.build"
	pinned=0
	;;
esac
if [ "$pinned" = 1 ]; then
	chmod +x "$bin"
	[ -z "${GITHUB_ENV:-}" ] || echo "USE_BAZEL_VERSION=$bin" >>"$GITHUB_ENV"
	echo "Bazel $version for $platform at $bin (USE_BAZEL_VERSION)"
fi

# want <sha256>: the tree's MODULE.bazel pins an archive with this sha256.
want() { [ -f "$tree/MODULE.bazel" ] && grep -q "\"$1\"" "$tree/MODULE.bazel"; }
distdir="$tmp/bazel-distdir"
mkdir -p "$distdir"
n=0
case "$platform" in
linux-x86_64)
	if want 9c7cf72535dd83b68e920ff9235466dd613d844f531f41b6478175491315d4a7; then
		bash "$fv/fetch-verified.sh" "rustc nightly-2026-11-08" "$distdir/rustc-nightly-x86_64-unknown-linux-gnu.tar.xz" \
			9c7cf72535dd83b68e920ff9235466dd613d844f531f41b6478175491315d4a7 \
			https://static.rust-lang.org/dist/2026-11-08/rustc-nightly-x86_64-unknown-linux-gnu.tar.xz
		n=$((n + 1))
	fi
	if want 933f57c1ca9ab478f29b04ed536a3c12ec500124165b2865b4de551aaa35e8a2; then
		bash "$fv/fetch-verified.sh" "cargo nightly-2026-11-08" "$distdir/cargo-nightly-x86_64-unknown-linux-gnu.tar.xz" \
			933f57c1ca9ab478f29b04ed536a3c12ec500124165b2865b4de551aaa35e8a2 \
			https://static.rust-lang.org/dist/2026-11-08/cargo-nightly-x86_64-unknown-linux-gnu.tar.xz
		n=$((n + 1))
	fi
	if want 380a5f277e882e9cc095a85183f924babce167b54ad8b87f52726ce92a3bea2c; then
		bash "$fv/fetch-verified.sh" "clippy nightly-2026-11-08" "$distdir/clippy-nightly-x86_64-unknown-linux-gnu.tar.xz" \
			380a5f277e882e9cc095a85183f924babce167b54ad8b87f52726ce92a3bea2c \
			https://static.rust-lang.org/dist/2026-11-08/clippy-nightly-x86_64-unknown-linux-gnu.tar.xz
		n=$((n + 1))
	fi
	if want b3bd6de853e05c30a3803e2e3b06660a3d20e2195cd419ddc7df3ef70ee99b16; then
		bash "$fv/fetch-verified.sh" "rustfmt nightly-2026-11-08" "$distdir/rustfmt-nightly-x86_64-unknown-linux-gnu.tar.xz" \
			b3bd6de853e05c30a3803e2e3b06660a3d20e2195cd419ddc7df3ef70ee99b16 \
			https://static.rust-lang.org/dist/2026-11-08/rustfmt-nightly-x86_64-unknown-linux-gnu.tar.xz
		n=$((n + 1))
	fi
	if want 18f2eb0b8f48c85eb9104996f43d25ca9d632581fb9fae9d70f1d806091621ce; then
		bash "$fv/fetch-verified.sh" "llvm-tools nightly-2026-11-08" "$distdir/llvm-tools-nightly-x86_64-unknown-linux-gnu.tar.xz" \
			18f2eb0b8f48c85eb9104996f43d25ca9d632581fb9fae9d70f1d806091621ce \
			https://static.rust-lang.org/dist/2026-11-08/llvm-tools-nightly-x86_64-unknown-linux-gnu.tar.xz
		n=$((n + 1))
	fi
	if want db82d4ea1684d490eb3a49666676e9a8793d271dfeb8c2998342f4b41d16c46d; then
		bash "$fv/fetch-verified.sh" "rust-std nightly-2026-11-08" "$distdir/rust-std-nightly-x86_64-unknown-linux-gnu.tar.xz" \
			db82d4ea1684d490eb3a49666676e9a8793d271dfeb8c2998342f4b41d16c46d \
			https://static.rust-lang.org/dist/2026-11-08/rust-std-nightly-x86_64-unknown-linux-gnu.tar.xz
		n=$((n + 1))
	fi
	;;
darwin-arm64)
	if want c47e0efb800c2f19ead41dc57b4c09f3a708d9d260a7e498ef10124415cd8150; then
		bash "$fv/fetch-verified.sh" "rustc nightly-2026-11-08" "$distdir/rustc-nightly-aarch64-apple-darwin.tar.xz" \
			c47e0efb800c2f19ead41dc57b4c09f3a708d9d260a7e498ef10124415cd8150 \
			https://static.rust-lang.org/dist/2026-11-08/rustc-nightly-aarch64-apple-darwin.tar.xz
		n=$((n + 1))
	fi
	if want a6830e8340f7076be4f07412a4e40aa210c4226f13a89a3ebe4dc724f101f1fc; then
		bash "$fv/fetch-verified.sh" "cargo nightly-2026-11-08" "$distdir/cargo-nightly-aarch64-apple-darwin.tar.xz" \
			a6830e8340f7076be4f07412a4e40aa210c4226f13a89a3ebe4dc724f101f1fc \
			https://static.rust-lang.org/dist/2026-11-08/cargo-nightly-aarch64-apple-darwin.tar.xz
		n=$((n + 1))
	fi
	if want 21a27c0db5589324ee7a8d123fc628d412f000a81548fb9f74ff7f43656d7886; then
		bash "$fv/fetch-verified.sh" "clippy nightly-2026-11-08" "$distdir/clippy-nightly-aarch64-apple-darwin.tar.xz" \
			21a27c0db5589324ee7a8d123fc628d412f000a81548fb9f74ff7f43656d7886 \
			https://static.rust-lang.org/dist/2026-11-08/clippy-nightly-aarch64-apple-darwin.tar.xz
		n=$((n + 1))
	fi
	if want c1007e511d6c2910bd81ad0bf3fd7da5fdd1eb751f15ebaf65078c0068f09012; then
		bash "$fv/fetch-verified.sh" "rustfmt nightly-2026-11-08" "$distdir/rustfmt-nightly-aarch64-apple-darwin.tar.xz" \
			c1007e511d6c2910bd81ad0bf3fd7da5fdd1eb751f15ebaf65078c0068f09012 \
			https://static.rust-lang.org/dist/2026-11-08/rustfmt-nightly-aarch64-apple-darwin.tar.xz
		n=$((n + 1))
	fi
	if want 82deac4f030550078a346d0c08e87e66130cde150275ac9548afbf0195febaa8; then
		bash "$fv/fetch-verified.sh" "llvm-tools nightly-2026-11-08" "$distdir/llvm-tools-nightly-aarch64-apple-darwin.tar.xz" \
			82deac4f030550078a346d0c08e87e66130cde150275ac9548afbf0195febaa8 \
			https://static.rust-lang.org/dist/2026-11-08/llvm-tools-nightly-aarch64-apple-darwin.tar.xz
		n=$((n + 1))
	fi
	if want b281bdc8c8d0217d3d8aafbe77f763246014fd925068f41c20a6efed57e62b8c; then
		bash "$fv/fetch-verified.sh" "rust-std nightly-2026-11-08" "$distdir/rust-std-nightly-aarch64-apple-darwin.tar.xz" \
			b281bdc8c8d0217d3d8aafbe77f763246014fd925068f41c20a6efed57e62b8c \
			https://static.rust-lang.org/dist/2026-11-08/rust-std-nightly-aarch64-apple-darwin.tar.xz
		n=$((n + 1))
	fi
	;;
esac
if [ "$n" = 0 ]; then
	echo "::warning title=Bazel::no rules_rust archive pinned here matches the sha256s that $tree/MODULE.bazel pins for $platform; Bazel downloads its Rust toolchain from static.rust-lang.org"
	exit 0
fi
echo "common --distdir=$distdir" >>"$HOME/.bazelrc"
[ -z "${GITHUB_ENV:-}" ] || echo "BAZEL_DISTDIR=$distdir" >>"$GITHUB_ENV"
echo "rules_rust's toolchain: $n archives in $distdir, which $HOME/.bazelrc and BAZEL_DISTDIR name"
