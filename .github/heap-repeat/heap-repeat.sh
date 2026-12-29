#!/usr/bin/env bash
# heap-repeat.sh <tree> <n>: compaction-live-context-release.test.ts n times, each in a process of its own.
# Prints one line per run and a count. Exit 0 when n runs gave a reading, whatever they read.
set -uo pipefail
tree=$1 n=$2 logs=${HEAP_LOGS:-$(mktemp -d)}
file=test/session/compaction-live-context-release.test.ts
mkdir -p "$logs"
git -C "$tree" log --format='TREE %H %s' -n 1
pass=0 fail=0 unknown=0
for i in $(seq 1 "$n"); do
	log=$logs/run-$i.log
	(cd "$tree/packages/coding-agent" && timeout -k 5 240 bun test "$file") > "$log" 2>&1
	code=$?
	ok=$(awk '/^ *[0-9]+ pass$/{print $1}' "$log") bad=$(awk '/^ *[0-9]+ fail$/{print $1}' "$log")
	kept=$(sed -n 's/.*"heapStringsAtCompaction":\(\[[^]]*\]\).*/\1/p' "$log" | sort -u | tr '\n' ' ')
	if [ "$code" = 0 ] && [ "${bad:-x}" = 0 ] && [ "${ok:-0}" -gt 0 ]; then pass=$((pass + 1)); word=pass
	elif [ "${bad:-0}" != 0 ] && [ -n "${bad:-}" ]; then fail=$((fail + 1)); word=fail
	else unknown=$((unknown + 1)); word=UNKNOWN; fi
	echo "run $i: $word (exit $code, ${ok:-?} pass, ${bad:-?} fail) kept at the compaction: ${kept:-not printed}"
done
echo "COUNT pass $pass, fail $fail, UNKNOWN $unknown, of $n"
[ $((pass + fail)) = "$n" ]
