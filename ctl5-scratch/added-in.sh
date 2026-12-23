#!/bin/sh
# usage: added-in.sh <path> <start> <end>  -> prints r54 line numbers in [start,end] that the member added/changed vs base
cd /legion/scratch/tmp/fork/oh-my-pi-r54 || exit 1
git diff -U0 ecd0e6103bd76d2b817c9241a34673c9f2a6592b 190151626f0cfd3760bf5d7982716429cd44d200 -- "$1" | awk -v s="$2" -v e="$3" '
/^@@/ { split($3, a, ","); start = substr(a[1], 2) + 0; n = (a[2] == "" ? 1 : a[2] + 0); for (i = start; i < start + n; i++) if (i >= s && i <= e) printf "%d ", i }
END { print "" }'
