#!/bin/bash
# usage: build.sh UPSTREAM OUT
#
# Compiles libpcre2-8 from UPSTREAM (laid out like crates/vendor/pcre2-sys/upstream:
# src/, deps/, include/{pcre2.h,config.h}) the way crates/vendor/pcre2-sys/build.rs
# does, without autotools: every src/*.c except pcre2_jit_match.c,
# pcre2_jit_misc.c and pcre2_ucptables.c (those are #included by other files),
# the same defines with SUPPORT_JIT on (as build.rs sets it on macOS and Linux),
# and the include directories src, deps, include. Then links fuzzdrv.c (next to
# this script) against it. Writes OUT/libpcre2-8.a, OUT/fuzzdrv and
# OUT/version.txt (PCRE2_MAJOR.PCRE2_MINOR from include/pcre2.h).
#
# Env: CC (default cc), CFLAGS (default -O2, the flags of the x86 builds that
# made expected/), JOBS (parallel compiles, default 3).
# Runs with the bash 3.2 and BSD tools of macOS as well as on Linux.
set -euo pipefail
if [ $# -ne 2 ]; then echo "usage: build.sh UPSTREAM OUT" >&2; exit 2; fi
here=$(cd "$(dirname "$0")" && pwd)
up=$(cd "$1" && pwd)
mkdir -p "$2"
out=$(cd "$2" && pwd)
CC=${CC:-cc}
CFLAGS=${CFLAGS:--O2}
JOBS=${JOBS:-3}
for d in src deps include; do
  if [ ! -d "$up/$d" ]; then echo "build.sh: $up/$d is missing" >&2; exit 2; fi
done
DEFS="-DPCRE2_CODE_UNIT_WIDTH=8 -DHAVE_STDLIB_H=1 -DHAVE_MEMMOVE=1 -DHAVE_CONFIG_H=1"
DEFS="$DEFS -DPCRE2_STATIC=1 -DSTDC_HEADERS=1 -DSUPPORT_PCRE2_8=1 -DSUPPORT_UNICODE=1"
DEFS="$DEFS -DSUPPORT_JIT=1"

rm -rf "$out/obj"
mkdir -p "$out/obj"
list=$out/obj/sources.txt
: > "$list"
for f in "$up"/src/*.c; do
  case $(basename "$f") in
    pcre2_jit_match.c|pcre2_jit_misc.c|pcre2_ucptables.c) continue ;;
  esac
  echo "$f" >> "$list"
done
n=$(wc -l < "$list" | tr -d ' ')
if [ "$n" -eq 0 ]; then echo "build.sh: no .c files in $up/src" >&2; exit 2; fi

maj=$(awk '$1 == "#define" && $2 == "PCRE2_MAJOR" {print $3}' "$up/include/pcre2.h")
min=$(awk '$1 == "#define" && $2 == "PCRE2_MINOR" {print $3}' "$up/include/pcre2.h")
echo "build.sh: PCRE2 $maj.$min from $up: $n sources, CC=$CC CFLAGS=$CFLAGS JOBS=$JOBS"
$CC --version 2>&1 | awk 'NR == 1 {print "build.sh: compiler: " $0}'

# cc -c writes <basename>.o into the current directory.
# shellcheck disable=SC2086
(cd "$out/obj" && xargs -P "$JOBS" -n 1 $CC $CFLAGS $DEFS -I"$up/src" -I"$up/deps" -I"$up/include" -c < "$list")
nobj=$(ls "$out"/obj/*.o | wc -l | tr -d ' ')
if [ "$nobj" -ne "$n" ]; then echo "build.sh: $nobj objects for $n sources" >&2; exit 1; fi
rm -f "$out/libpcre2-8.a"
ar rc "$out/libpcre2-8.a" "$out"/obj/*.o
ranlib "$out/libpcre2-8.a"
# shellcheck disable=SC2086
$CC $CFLAGS -DPCRE2_STATIC=1 -I"$up/include" "$here/fuzzdrv.c" "$out/libpcre2-8.a" -o "$out/fuzzdrv"
echo "$maj.$min" > "$out/version.txt"
echo "build.sh: built $out/fuzzdrv against PCRE2 $maj.$min"
