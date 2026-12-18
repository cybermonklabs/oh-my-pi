#!/usr/bin/env bash
# rust-toolchain.sh <channel> [<component>...]: installs the Rust toolchain <channel> with rustup's
# minimal profile and the named components (clippy, rustfmt), and sets RUSTUP_TOOLCHAIN to it for
# the job's later steps (GITHUB_ENV).
#
# A channel pinned below on this runner's target comes from no outside host alone: its manifest
# and each archive the install needs are fetched by .github/sami/fetch-verified.sh (the fork's
# copy first, then static.rust-lang.org), laid out as static.rust-lang.org lays them out under
# $RUNNER_TEMP/rust-dist, and rustup installs from that directory as its dist server
# (RUSTUP_DIST_SERVER=file://...). fetch-verified.sh checks the manifest against the sha256 pinned
# here, and rustup checks each archive against the manifest. RUSTUP_DIST_SERVER stays set for the
# job's later steps, so a later `rustup toolchain install` of the channel (rust-test.sh) syncs
# against the same files and reaches no host. A pinned file that no source gives fails the step.
#
# A channel or a target with no pin here (a tree whose toolchain is not this repository's, say)
# installs from static.rust-lang.org, as rustup does, with a warning that names it. The tests'
# case RT3 fails when the repository's own channel has no pin on a runner the gate uses (ubuntu
# x86_64, macOS arm64, Windows x86_64), so a toolchain bump brings its pins with it: take each
# archive's xz_hash from the channel's manifest, and the manifest's own sha256 from the .sha256
# file beside it on static.rust-lang.org.
#
# With no rustup on the runner, rustup-init 1.29.3 for its target is fetched the same way first.
# FETCH_VERIFIED_DIR names the directory of fetch-verified.sh and RUST_TOOLCHAIN_TARGET the target
# in place of this runner's (the regression harness in .github/sami/tests runs this with stubs).
set -euo pipefail
if [ "$#" -lt 1 ]; then
	echo "usage: rust-toolchain.sh <channel> [<component>...]" >&2
	exit 2
fi
channel="$1"
shift
here="$(cd "$(dirname "$0")" && pwd)"
fv="${FETCH_VERIFIED_DIR:-$here}"
tmp="${RUNNER_TEMP:?RUNNER_TEMP names the scratch directory of the job}"
if command -v cygpath >/dev/null; then tmp="$(cygpath -u "$tmp")"; fi
dist="$tmp/rust-dist"
init_dir="$tmp/rustup-init"
target="${RUST_TOOLCHAIN_TARGET:-}"
if [ -z "$target" ]; then
	case "$(uname -s)/$(uname -m)" in
	Linux/x86_64) target=x86_64-unknown-linux-gnu ;;
	Darwin/arm64) target=aarch64-apple-darwin ;;
	MINGW*/x86_64 | MSYS*/x86_64 | CYGWIN*/x86_64) target=x86_64-pc-windows-msvc ;;
	*) target="$(uname -s)-$(uname -m)" ;;
	esac
fi

# pin <check|fetch> <key>: returns 3 when <key> has no pin here; else 0, and with fetch only after
# fetch-verified.sh has put the pinned file in place (a fetch that fails ends the script).
pin() {
	local mode="$1"
	case "$2" in
	rustup-init/x86_64-unknown-linux-gnu)
		[ "$mode" = fetch ] || return 0
		bash "$fv/fetch-verified.sh" "rustup-init 1.29.3" "$init_dir/rustup-init" \
			b1c8cb14e30889e7e2999e6b69e62d9e9b9ffc0f4df8180564d306d9680e6c55 \
			https://static.rust-lang.org/rustup/archive/1.29.3/x86_64-unknown-linux-gnu/rustup-init
		;;
	rustup-init/aarch64-apple-darwin)
		[ "$mode" = fetch ] || return 0
		bash "$fv/fetch-verified.sh" "rustup-init 1.29.3" "$init_dir/rustup-init" \
			63752a1919a3a4793173ec70f8f212621a7ce38ba6a246095984482f4de20f9f \
			https://static.rust-lang.org/rustup/archive/1.29.3/aarch64-apple-darwin/rustup-init
		;;
	rustup-init/x86_64-pc-windows-msvc)
		[ "$mode" = fetch ] || return 0
		bash "$fv/fetch-verified.sh" "rustup-init 1.29.3" "$init_dir/rustup-init.exe" \
			38027d51d69a5d05493627a0634dbea52d6cd793c8f072d2373d3f4163eec7db \
			https://static.rust-lang.org/rustup/archive/1.29.3/x86_64-pc-windows-msvc/rustup-init.exe
		;;
	nightly-2026-11-08/manifest)
		[ "$mode" = fetch ] || return 0
		bash "$fv/fetch-verified.sh" "rust nightly-2026-11-08 manifest" "$dist/dist/2026-11-08/channel-rust-nightly.toml" \
			b5b2f741fe3683794e8ddafffe0cf965c39d2e42c76465c83e01a22ee4e1035b \
			https://static.rust-lang.org/dist/2026-11-08/channel-rust-nightly.toml
		;;
	nightly-2026-11-08/x86_64-unknown-linux-gnu/rustc)
		[ "$mode" = fetch ] || return 0
		bash "$fv/fetch-verified.sh" "rustc nightly-2026-11-08" "$dist/dist/2026-11-08/rustc-nightly-x86_64-unknown-linux-gnu.tar.xz" \
			9c7cf72535dd83b68e920ff9235466dd613d844f531f41b6478175491315d4a7 \
			https://static.rust-lang.org/dist/2026-11-08/rustc-nightly-x86_64-unknown-linux-gnu.tar.xz
		;;
	nightly-2026-11-08/x86_64-unknown-linux-gnu/cargo)
		[ "$mode" = fetch ] || return 0
		bash "$fv/fetch-verified.sh" "cargo nightly-2026-11-08" "$dist/dist/2026-11-08/cargo-nightly-x86_64-unknown-linux-gnu.tar.xz" \
			933f57c1ca9ab478f29b04ed536a3c12ec500124165b2865b4de551aaa35e8a2 \
			https://static.rust-lang.org/dist/2026-11-08/cargo-nightly-x86_64-unknown-linux-gnu.tar.xz
		;;
	nightly-2026-11-08/x86_64-unknown-linux-gnu/rust-std)
		[ "$mode" = fetch ] || return 0
		bash "$fv/fetch-verified.sh" "rust-std nightly-2026-11-08" "$dist/dist/2026-11-08/rust-std-nightly-x86_64-unknown-linux-gnu.tar.xz" \
			db82d4ea1684d490eb3a49666676e9a8793d271dfeb8c2998342f4b41d16c46d \
			https://static.rust-lang.org/dist/2026-11-08/rust-std-nightly-x86_64-unknown-linux-gnu.tar.xz
		;;
	nightly-2026-11-08/x86_64-unknown-linux-gnu/clippy)
		[ "$mode" = fetch ] || return 0
		bash "$fv/fetch-verified.sh" "clippy nightly-2026-11-08" "$dist/dist/2026-11-08/clippy-nightly-x86_64-unknown-linux-gnu.tar.xz" \
			380a5f277e882e9cc095a85183f924babce167b54ad8b87f52726ce92a3bea2c \
			https://static.rust-lang.org/dist/2026-11-08/clippy-nightly-x86_64-unknown-linux-gnu.tar.xz
		;;
	nightly-2026-11-08/x86_64-unknown-linux-gnu/rustfmt)
		[ "$mode" = fetch ] || return 0
		bash "$fv/fetch-verified.sh" "rustfmt nightly-2026-11-08" "$dist/dist/2026-11-08/rustfmt-nightly-x86_64-unknown-linux-gnu.tar.xz" \
			b3bd6de853e05c30a3803e2e3b06660a3d20e2195cd419ddc7df3ef70ee99b16 \
			https://static.rust-lang.org/dist/2026-11-08/rustfmt-nightly-x86_64-unknown-linux-gnu.tar.xz
		;;
	nightly-2026-11-08/aarch64-apple-darwin/rustc)
		[ "$mode" = fetch ] || return 0
		bash "$fv/fetch-verified.sh" "rustc nightly-2026-11-08" "$dist/dist/2026-11-08/rustc-nightly-aarch64-apple-darwin.tar.xz" \
			c47e0efb800c2f19ead41dc57b4c09f3a708d9d260a7e498ef10124415cd8150 \
			https://static.rust-lang.org/dist/2026-11-08/rustc-nightly-aarch64-apple-darwin.tar.xz
		;;
	nightly-2026-11-08/aarch64-apple-darwin/cargo)
		[ "$mode" = fetch ] || return 0
		bash "$fv/fetch-verified.sh" "cargo nightly-2026-11-08" "$dist/dist/2026-11-08/cargo-nightly-aarch64-apple-darwin.tar.xz" \
			a6830e8340f7076be4f07412a4e40aa210c4226f13a89a3ebe4dc724f101f1fc \
			https://static.rust-lang.org/dist/2026-11-08/cargo-nightly-aarch64-apple-darwin.tar.xz
		;;
	nightly-2026-11-08/aarch64-apple-darwin/rust-std)
		[ "$mode" = fetch ] || return 0
		bash "$fv/fetch-verified.sh" "rust-std nightly-2026-11-08" "$dist/dist/2026-11-08/rust-std-nightly-aarch64-apple-darwin.tar.xz" \
			b281bdc8c8d0217d3d8aafbe77f763246014fd925068f41c20a6efed57e62b8c \
			https://static.rust-lang.org/dist/2026-11-08/rust-std-nightly-aarch64-apple-darwin.tar.xz
		;;
	nightly-2026-11-08/aarch64-apple-darwin/clippy)
		[ "$mode" = fetch ] || return 0
		bash "$fv/fetch-verified.sh" "clippy nightly-2026-11-08" "$dist/dist/2026-11-08/clippy-nightly-aarch64-apple-darwin.tar.xz" \
			21a27c0db5589324ee7a8d123fc628d412f000a81548fb9f74ff7f43656d7886 \
			https://static.rust-lang.org/dist/2026-11-08/clippy-nightly-aarch64-apple-darwin.tar.xz
		;;
	nightly-2026-11-08/aarch64-apple-darwin/rustfmt)
		[ "$mode" = fetch ] || return 0
		bash "$fv/fetch-verified.sh" "rustfmt nightly-2026-11-08" "$dist/dist/2026-11-08/rustfmt-nightly-aarch64-apple-darwin.tar.xz" \
			c1007e511d6c2910bd81ad0bf3fd7da5fdd1eb751f15ebaf65078c0068f09012 \
			https://static.rust-lang.org/dist/2026-11-08/rustfmt-nightly-aarch64-apple-darwin.tar.xz
		;;
	nightly-2026-11-08/x86_64-pc-windows-msvc/rustc)
		[ "$mode" = fetch ] || return 0
		bash "$fv/fetch-verified.sh" "rustc nightly-2026-11-08" "$dist/dist/2026-11-08/rustc-nightly-x86_64-pc-windows-msvc.tar.xz" \
			62bb7ab053659d5a7f86d3fedbd005402cd24515cf3481b632d3a3c64203a3ef \
			https://static.rust-lang.org/dist/2026-11-08/rustc-nightly-x86_64-pc-windows-msvc.tar.xz
		;;
	nightly-2026-11-08/x86_64-pc-windows-msvc/cargo)
		[ "$mode" = fetch ] || return 0
		bash "$fv/fetch-verified.sh" "cargo nightly-2026-11-08" "$dist/dist/2026-11-08/cargo-nightly-x86_64-pc-windows-msvc.tar.xz" \
			7d83d68acea52a9e891f312d06fab5fc1c64980a94b394c9d5ae4bc8a7bb7e01 \
			https://static.rust-lang.org/dist/2026-11-08/cargo-nightly-x86_64-pc-windows-msvc.tar.xz
		;;
	nightly-2026-11-08/x86_64-pc-windows-msvc/rust-std)
		[ "$mode" = fetch ] || return 0
		bash "$fv/fetch-verified.sh" "rust-std nightly-2026-11-08" "$dist/dist/2026-11-08/rust-std-nightly-x86_64-pc-windows-msvc.tar.xz" \
			d1d26602d89f981f07e0607be5b4f35764e0f8b2413801c294f4b682b335d314 \
			https://static.rust-lang.org/dist/2026-11-08/rust-std-nightly-x86_64-pc-windows-msvc.tar.xz
		;;
	nightly-2026-11-08/x86_64-pc-windows-msvc/clippy)
		[ "$mode" = fetch ] || return 0
		bash "$fv/fetch-verified.sh" "clippy nightly-2026-11-08" "$dist/dist/2026-11-08/clippy-nightly-x86_64-pc-windows-msvc.tar.xz" \
			978bd7c05eab90f4d47e8edb30907d551b85cf8d97b96ee22497b43aa443c82d \
			https://static.rust-lang.org/dist/2026-11-08/clippy-nightly-x86_64-pc-windows-msvc.tar.xz
		;;
	nightly-2026-11-08/x86_64-pc-windows-msvc/rustfmt)
		[ "$mode" = fetch ] || return 0
		bash "$fv/fetch-verified.sh" "rustfmt nightly-2026-11-08" "$dist/dist/2026-11-08/rustfmt-nightly-x86_64-pc-windows-msvc.tar.xz" \
			a4798bd55994cf96edcdc616dc8c7bff1880be7b29ae9fc9babf028e78136ad5 \
			https://static.rust-lang.org/dist/2026-11-08/rustfmt-nightly-x86_64-pc-windows-msvc.tar.xz
		;;
	*) return 3 ;;
	esac
}

# sha256 <file>: its sha256 (GNU coreutils' sha256sum, or macOS's shasum).
sha256() {
	if command -v sha256sum >/dev/null; then sha256sum "$1" | cut -d ' ' -f 1; else shasum -a 256 "$1" | cut -d ' ' -f 1; fi
}

if ! command -v rustup >/dev/null; then
	rc=0
	pin check "rustup-init/$target" || rc=$?
	if [ "$rc" != 0 ]; then
		echo "::error title=Rust toolchain::this runner has no rustup, and no rustup-init is pinned for $target"
		exit 1
	fi
	mkdir -p "$init_dir"
	pin fetch "rustup-init/$target"
	init="$init_dir/rustup-init"
	[ -f "$init" ] || init="$init.exe"
	chmod +x "$init"
	"$init" -y --default-toolchain none --profile minimal --no-modify-path
	bin="${CARGO_HOME:-$HOME/.cargo}/bin"
	PATH="$bin:$PATH"
	[ -z "${GITHUB_PATH:-}" ] || echo "$bin" >>"$GITHUB_PATH"
fi

comps=()
for c in "$@"; do comps+=(-c "$c"); done
keys=("$channel/manifest")
for c in rustc cargo rust-std "$@"; do keys+=("$channel/$target/$c"); done
missing=""
for k in "${keys[@]}"; do
	rc=0
	pin check "$k" || rc=$?
	[ "$rc" = 0 ] || missing="$missing $k"
done
if [ -n "$missing" ]; then
	echo "::warning title=Rust toolchain::no fork copy is pinned for $channel on $target (none for$missing); rustup installs it from static.rust-lang.org"
	rustup toolchain install "$channel" --profile minimal ${comps[@]+"${comps[@]}"} --no-self-update
else
	date="${channel#nightly-}"
	mkdir -p "$dist/dist/$date"
	for k in "${keys[@]}"; do pin fetch "$k"; done
	# rustup reads the .sha256 beside the manifest first; the manifest is the pinned one.
	manifest="$dist/dist/$date/channel-rust-nightly.toml"
	printf '%s  channel-rust-nightly.toml\n' "$(sha256 "$manifest")" >"$manifest.sha256"
	server="file://$dist"
	if command -v cygpath >/dev/null; then server="file:///$(cygpath -m "$dist")"; fi
	RUSTUP_DIST_SERVER="$server" rustup toolchain install "$channel" --profile minimal ${comps[@]+"${comps[@]}"} --no-self-update
	[ -z "${GITHUB_ENV:-}" ] || echo "RUSTUP_DIST_SERVER=$server" >>"$GITHUB_ENV"
fi
[ -z "${GITHUB_ENV:-}" ] || echo "RUSTUP_TOOLCHAIN=$channel" >>"$GITHUB_ENV"
