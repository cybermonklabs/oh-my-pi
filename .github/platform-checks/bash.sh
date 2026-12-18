#!/usr/bin/env bash
# bash.sh <prefix>: bash 5.3.20, built from GNU's bash-5.3 tarball and its 20 official patches, at
# <prefix>/bin/bash: the bash 5 the macOS legs compare against (macOS's /bin/bash is 3.2). Each file
# comes from .github/sami/fetch-verified.sh (the fork's copy first, then gnu.org and two mirrors of
# the GNU network). It replaces the bash 5.3.20 `brew install bash` installed there before: a
# Homebrew bottle (arm64_sequoia) poured from ghcr.io, one host, built from the same tarball and
# patches (the formula's sha256s are these). The configuration differs: Homebrew's formula
# configures --with-curses --with-installed-readline against its own readline, ncurses and gettext,
# and defines SSH_SOURCE_BASHRC and DEFAULT_LOADABLE_BUILTINS_PATH; this build links only macOS's
# ncurses, with bash's bundled readline (8.3, as Homebrew's) and bash's own gettext. A probe on
# macos-15 (run 50251523823) found the two the same in version, shopt, set -o, every locale
# behaviour it tried (multibyte length, case mapping, matching, %q, collation, time formats in C,
# en_US, de_DE, ja_JP and fr_FR.ISO8859-1) and readline on a terminal (bind, history, recall,
# completion, read -e, editing), and different in three: `enable -f NAME` finds Homebrew's
# loadables by name and not this build's; this build prints bash's own messages translated in
# de_DE, ja_JP and fr_FR, where the bottle prints them in English; and an interactive shell on a
# terminal starts with COLUMNS and LINES set here, unset there. An ssh shell reads ~/.bashrc with
# Homebrew's define alone. Run 50247429789 ran every pi-shell test that runs the real bash
# (PI_TEST_REAL_BASH: deferred_spawn_fds, feed_reads, forked_child_fds, process_shell,
# process_signals and the two session tests) with each: the same verdict for each of the 70 (67
# pass, the same 3 fail), so no test the legs run reads a difference.
# Like Homebrew on macOS 15 and older, the build sets bash_cv_func_strchrnul_works=no (macOS 15's
# strchrnul crashes bash). A pinned file that no source gives fails the step; the leg's bash check
# then stops it with the reason.
set -euo pipefail
if [ "$#" != 1 ]; then
	echo "usage: bash.sh <prefix>" >&2
	exit 2
fi
prefix="$1"
sami="$(cd "$(dirname "$0")/../sami" && pwd)"
src="${RUNNER_TEMP:?RUNNER_TEMP names the scratch directory of the job}/bash-5.3-src"
mkdir -p "$src"
bash "$sami/fetch-verified.sh" "bash 5.3" "$src/bash-5.3.tar.gz" 0d5cd86965f869a26cf64f4b71be7b96f90a3ba8b3d74e27e8e9d9d5550f31ba \
	https://ftpmirror.gnu.org/gnu/bash/bash-5.3.tar.gz \
	https://ftp.gnu.org/gnu/bash/bash-5.3.tar.gz \
	https://mirrors.ocf.berkeley.edu/gnu/bash/bash-5.3.tar.gz \
	https://mirror.csclub.uwaterloo.ca/gnu/bash/bash-5.3.tar.gz
bash "$sami/fetch-verified.sh" "bash 5.3 patch 001" "$src/bash53-001" 1f608434364af86b9b45c8b0ea3fb3b165fb830d27697e6cdfc7ac17dee3287f \
	https://ftpmirror.gnu.org/gnu/bash/bash-5.3-patches/bash53-001 \
	https://ftp.gnu.org/gnu/bash/bash-5.3-patches/bash53-001 \
	https://mirrors.ocf.berkeley.edu/gnu/bash/bash-5.3-patches/bash53-001 \
	https://mirror.csclub.uwaterloo.ca/gnu/bash/bash-5.3-patches/bash53-001
bash "$sami/fetch-verified.sh" "bash 5.3 patch 002" "$src/bash53-002" e385548a00130765ec7938a56fbdca52447ab41fabc95a25f19ade527e282001 \
	https://ftpmirror.gnu.org/gnu/bash/bash-5.3-patches/bash53-002 \
	https://ftp.gnu.org/gnu/bash/bash-5.3-patches/bash53-002 \
	https://mirrors.ocf.berkeley.edu/gnu/bash/bash-5.3-patches/bash53-002 \
	https://mirror.csclub.uwaterloo.ca/gnu/bash/bash-5.3-patches/bash53-002
bash "$sami/fetch-verified.sh" "bash 5.3 patch 003" "$src/bash53-003" f245d9c7dc3f5a20d84b53d249334747940936f09dc97e1dcb89fc3ab37d60ed \
	https://ftpmirror.gnu.org/gnu/bash/bash-5.3-patches/bash53-003 \
	https://ftp.gnu.org/gnu/bash/bash-5.3-patches/bash53-003 \
	https://mirrors.ocf.berkeley.edu/gnu/bash/bash-5.3-patches/bash53-003 \
	https://mirror.csclub.uwaterloo.ca/gnu/bash/bash-5.3-patches/bash53-003
bash "$sami/fetch-verified.sh" "bash 5.3 patch 004" "$src/bash53-004" 9591d245045529f32f0812f94180b9d9ce9023f5a765c039b852e5dfc99747d0 \
	https://ftpmirror.gnu.org/gnu/bash/bash-5.3-patches/bash53-004 \
	https://ftp.gnu.org/gnu/bash/bash-5.3-patches/bash53-004 \
	https://mirrors.ocf.berkeley.edu/gnu/bash/bash-5.3-patches/bash53-004 \
	https://mirror.csclub.uwaterloo.ca/gnu/bash/bash-5.3-patches/bash53-004
bash "$sami/fetch-verified.sh" "bash 5.3 patch 005" "$src/bash53-005" cca1ef52dbbf433bc98e33269b64b2c814028efe2538be1e2c9a377da90bc99d \
	https://ftpmirror.gnu.org/gnu/bash/bash-5.3-patches/bash53-005 \
	https://ftp.gnu.org/gnu/bash/bash-5.3-patches/bash53-005 \
	https://mirrors.ocf.berkeley.edu/gnu/bash/bash-5.3-patches/bash53-005 \
	https://mirror.csclub.uwaterloo.ca/gnu/bash/bash-5.3-patches/bash53-005
bash "$sami/fetch-verified.sh" "bash 5.3 patch 006" "$src/bash53-006" 29119addefed8eff91ae37fd51822c31780ee30d4a28376e96002706c995ff10 \
	https://ftpmirror.gnu.org/gnu/bash/bash-5.3-patches/bash53-006 \
	https://ftp.gnu.org/gnu/bash/bash-5.3-patches/bash53-006 \
	https://mirrors.ocf.berkeley.edu/gnu/bash/bash-5.3-patches/bash53-006 \
	https://mirror.csclub.uwaterloo.ca/gnu/bash/bash-5.3-patches/bash53-006
bash "$sami/fetch-verified.sh" "bash 5.3 patch 007" "$src/bash53-007" c0976bbfffa1453c7cfdd62058f206a318568ff2d690f5d4fa048793fa3eb299 \
	https://ftpmirror.gnu.org/gnu/bash/bash-5.3-patches/bash53-007 \
	https://ftp.gnu.org/gnu/bash/bash-5.3-patches/bash53-007 \
	https://mirrors.ocf.berkeley.edu/gnu/bash/bash-5.3-patches/bash53-007 \
	https://mirror.csclub.uwaterloo.ca/gnu/bash/bash-5.3-patches/bash53-007
bash "$sami/fetch-verified.sh" "bash 5.3 patch 008" "$src/bash53-008" 097cd723cbfb8907674ac32214063a3fd85282657ec5b4e544d2c0f719653fb4 \
	https://ftpmirror.gnu.org/gnu/bash/bash-5.3-patches/bash53-008 \
	https://ftp.gnu.org/gnu/bash/bash-5.3-patches/bash53-008 \
	https://mirrors.ocf.berkeley.edu/gnu/bash/bash-5.3-patches/bash53-008 \
	https://mirror.csclub.uwaterloo.ca/gnu/bash/bash-5.3-patches/bash53-008
bash "$sami/fetch-verified.sh" "bash 5.3 patch 009" "$src/bash53-009" eee30fe78a4b0cb2fe20e010e00308899cfc613e0774ebb3c8557a1552f24f8c \
	https://ftpmirror.gnu.org/gnu/bash/bash-5.3-patches/bash53-009 \
	https://ftp.gnu.org/gnu/bash/bash-5.3-patches/bash53-009 \
	https://mirrors.ocf.berkeley.edu/gnu/bash/bash-5.3-patches/bash53-009 \
	https://mirror.csclub.uwaterloo.ca/gnu/bash/bash-5.3-patches/bash53-009
bash "$sami/fetch-verified.sh" "bash 5.3 patch 010" "$src/bash53-010" cf76f1cce2ea300c18bff9f002d21f280cc931acd17c28518110b93fe6e72569 \
	https://ftpmirror.gnu.org/gnu/bash/bash-5.3-patches/bash53-010 \
	https://ftp.gnu.org/gnu/bash/bash-5.3-patches/bash53-010 \
	https://mirrors.ocf.berkeley.edu/gnu/bash/bash-5.3-patches/bash53-010 \
	https://mirror.csclub.uwaterloo.ca/gnu/bash/bash-5.3-patches/bash53-010
bash "$sami/fetch-verified.sh" "bash 5.3 patch 011" "$src/bash53-011" 0298df8f5ea2a31d3be43ed7d269c5b3c7c342dd5b570bea7f64d66dcbbe7531 \
	https://ftpmirror.gnu.org/gnu/bash/bash-5.3-patches/bash53-011 \
	https://ftp.gnu.org/gnu/bash/bash-5.3-patches/bash53-011 \
	https://mirrors.ocf.berkeley.edu/gnu/bash/bash-5.3-patches/bash53-011 \
	https://mirror.csclub.uwaterloo.ca/gnu/bash/bash-5.3-patches/bash53-011
bash "$sami/fetch-verified.sh" "bash 5.3 patch 012" "$src/bash53-012" d71379b39bebaedaf123414414e77fb458a0a43b9ad3116594c6df7ca6754573 \
	https://ftpmirror.gnu.org/gnu/bash/bash-5.3-patches/bash53-012 \
	https://ftp.gnu.org/gnu/bash/bash-5.3-patches/bash53-012 \
	https://mirrors.ocf.berkeley.edu/gnu/bash/bash-5.3-patches/bash53-012 \
	https://mirror.csclub.uwaterloo.ca/gnu/bash/bash-5.3-patches/bash53-012
bash "$sami/fetch-verified.sh" "bash 5.3 patch 013" "$src/bash53-013" 042f9cda967e24bf4211944697441e93d06ff42b4b998629a98a1b249279f200 \
	https://ftpmirror.gnu.org/gnu/bash/bash-5.3-patches/bash53-013 \
	https://ftp.gnu.org/gnu/bash/bash-5.3-patches/bash53-013 \
	https://mirrors.ocf.berkeley.edu/gnu/bash/bash-5.3-patches/bash53-013 \
	https://mirror.csclub.uwaterloo.ca/gnu/bash/bash-5.3-patches/bash53-013
bash "$sami/fetch-verified.sh" "bash 5.3 patch 014" "$src/bash53-014" bd4360b401d38507e358783dcad8536a99c6789f0d3a5bd0cfb8c4a34144696c \
	https://ftpmirror.gnu.org/gnu/bash/bash-5.3-patches/bash53-014 \
	https://ftp.gnu.org/gnu/bash/bash-5.3-patches/bash53-014 \
	https://mirrors.ocf.berkeley.edu/gnu/bash/bash-5.3-patches/bash53-014 \
	https://mirror.csclub.uwaterloo.ca/gnu/bash/bash-5.3-patches/bash53-014
bash "$sami/fetch-verified.sh" "bash 5.3 patch 015" "$src/bash53-015" 55b79ceee2fc27f6767eed697e939a7eb2fe2a28c01556bd75f18d581014f46e \
	https://ftpmirror.gnu.org/gnu/bash/bash-5.3-patches/bash53-015 \
	https://ftp.gnu.org/gnu/bash/bash-5.3-patches/bash53-015 \
	https://mirrors.ocf.berkeley.edu/gnu/bash/bash-5.3-patches/bash53-015 \
	https://mirror.csclub.uwaterloo.ca/gnu/bash/bash-5.3-patches/bash53-015
bash "$sami/fetch-verified.sh" "bash 5.3 patch 016" "$src/bash53-016" 9ea29b266b7d24cb34d0ff3f1c4631e4d527bfe2d1ef15d17cdb924bf31ef767 \
	https://ftpmirror.gnu.org/gnu/bash/bash-5.3-patches/bash53-016 \
	https://ftp.gnu.org/gnu/bash/bash-5.3-patches/bash53-016 \
	https://mirrors.ocf.berkeley.edu/gnu/bash/bash-5.3-patches/bash53-016 \
	https://mirror.csclub.uwaterloo.ca/gnu/bash/bash-5.3-patches/bash53-016
bash "$sami/fetch-verified.sh" "bash 5.3 patch 017" "$src/bash53-017" 443b927b45c1558ca72052410f8b8f6e5152b617ed707061a2781d4375b0d1c3 \
	https://ftpmirror.gnu.org/gnu/bash/bash-5.3-patches/bash53-017 \
	https://ftp.gnu.org/gnu/bash/bash-5.3-patches/bash53-017 \
	https://mirrors.ocf.berkeley.edu/gnu/bash/bash-5.3-patches/bash53-017 \
	https://mirror.csclub.uwaterloo.ca/gnu/bash/bash-5.3-patches/bash53-017
bash "$sami/fetch-verified.sh" "bash 5.3 patch 018" "$src/bash53-018" ae715d76c50341d7d7095e9a8d2eeed1ca9546152c2ac7289206f90cf30ac697 \
	https://ftpmirror.gnu.org/gnu/bash/bash-5.3-patches/bash53-018 \
	https://ftp.gnu.org/gnu/bash/bash-5.3-patches/bash53-018 \
	https://mirrors.ocf.berkeley.edu/gnu/bash/bash-5.3-patches/bash53-018 \
	https://mirror.csclub.uwaterloo.ca/gnu/bash/bash-5.3-patches/bash53-018
bash "$sami/fetch-verified.sh" "bash 5.3 patch 019" "$src/bash53-019" a25c581e4d0057dea3833918438a930e2e86ee4c6dc17fe15267b7f04cbc4e3d \
	https://ftpmirror.gnu.org/gnu/bash/bash-5.3-patches/bash53-019 \
	https://ftp.gnu.org/gnu/bash/bash-5.3-patches/bash53-019 \
	https://mirrors.ocf.berkeley.edu/gnu/bash/bash-5.3-patches/bash53-019 \
	https://mirror.csclub.uwaterloo.ca/gnu/bash/bash-5.3-patches/bash53-019
bash "$sami/fetch-verified.sh" "bash 5.3 patch 020" "$src/bash53-020" df217ed3a9122aa2286d9b67bbe348661b6a9db262b580c29150dae55d532896 \
	https://ftpmirror.gnu.org/gnu/bash/bash-5.3-patches/bash53-020 \
	https://ftp.gnu.org/gnu/bash/bash-5.3-patches/bash53-020 \
	https://mirrors.ocf.berkeley.edu/gnu/bash/bash-5.3-patches/bash53-020 \
	https://mirror.csclub.uwaterloo.ca/gnu/bash/bash-5.3-patches/bash53-020
tar -xzf "$src/bash-5.3.tar.gz" -C "$src"
for n in 001 002 003 004 005 006 007 008 009 010 011 012 013 014 015 016 017 018 019 020; do
	patch -s -p0 -d "$src/bash-5.3" <"$src/bash53-$n"
done
cd "$src/bash-5.3"
bash_cv_func_strchrnul_works=no ./configure --prefix="$prefix" >"$src/configure.log" 2>&1 || {
	tail -n 30 "$src/configure.log"
	exit 1
}
make -j "$(getconf _NPROCESSORS_ONLN)" >"$src/make.log" 2>&1 || {
	tail -n 30 "$src/make.log"
	exit 1
}
make install >>"$src/make.log" 2>&1 || {
	tail -n 30 "$src/make.log"
	exit 1
}
# shellcheck disable=SC2016 # the built bash expands BASH_VERSINFO, not this shell
got="$("$prefix/bin/bash" -c 'echo "${BASH_VERSINFO[0]}.${BASH_VERSINFO[1]}.${BASH_VERSINFO[2]}"')"
if [ "$got" != 5.3.20 ]; then
	echo "::error title=bash 5.3.20::the build at $prefix/bin/bash reports bash $got"
	exit 1
fi
echo "bash $got at $prefix/bin/bash"
