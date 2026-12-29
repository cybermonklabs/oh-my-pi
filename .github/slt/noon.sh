#!/usr/bin/env bash
# noon.sh <tree>: 1c208cc984e3 (the model-switch case starts at noon). The case file of the tree (new) and the same
# file with the commit taken out (old), each run with the clock at 23:53 local time and at 12:00, by two instruments:
# libfaketime (the process clock starts at that time and runs on), and a bun preload that sets the clock with
# setSystemTime (only the one case runs then). Logs and $RUNS/noon-summary.txt.
set -uo pipefail
tree=$1
c=1c208cc984e3b5d3625f774fe55219c590555b43
case_name='a fallback run on gpt-5.4 that returns to Claude in a new run'
file=test/session/model-switch-no-resend.test.ts
mkdir -p "$RUNS"
sum=$RUNS/noon-summary.txt
cd "$tree/packages/coding-agent"
git fetch -q --depth 2 origin "$c"
cp "$file" "$RUNS/new.test.ts"
git diff "$c^" "$c" -- "$file" | git apply -R
cp "$file" "$RUNS/old.test.ts"
git checkout -q -- "$file"
cp "$RUNS/old.test.ts" test/session/model-switch-no-resend-old.test.ts
diff "$RUNS/old.test.ts" "$RUNS/new.test.ts" | tee -a "$sum"
lib=$(dpkg -L libfaketime | grep -m1 'libfaketime.so.1$')
echo "libfaketime: $lib" | tee -a "$sum"
for at in "2026-12-29 23:53:00" "2026-12-29 12:00:00"; do
	echo "clock check at $at: $(DONT_FAKE_MONOTONIC=1 FAKETIME="@$at" LD_PRELOAD="$lib" bun -e 'console.log(new Date().toString())')" | tee -a "$sum"
done
for i in 1 2 3; do
	for at in "2026-12-29 23:53:00" "2026-12-29 12:00:00"; do
		for v in new old; do
			f=$file; [ "$v" = old ] && f=test/session/model-switch-no-resend-old.test.ts
			log=$RUNS/noon-faketime-$v-${at##* }-$i.log
			DONT_FAKE_MONOTONIC=1 FAKETIME="@$at" LD_PRELOAD="$lib" timeout 600 bun test "$f" > "$log" 2>&1
			echo "faketime $at $v round $i: exit $?; $(grep -E '^ *[0-9]+ (pass|fail)' "$log" | tr '\n' ' ')" | tee -a "$sum"
			grep -E '^\(fail\)' "$log" | sed 's/^/    /' | tee -a "$sum"
		done
	done
done
for hm in "23, 53" "12, 0"; do
	printf 'import { setSystemTime } from "bun:test";\nsetSystemTime(new Date(2026, 11, 29, %s, 0, 0));\n' "$hm" > test/late-preload.ts
	for v in new old; do
		f=$file; [ "$v" = old ] && f=test/session/model-switch-no-resend-old.test.ts
		log=$RUNS/noon-preload-$v-${hm/, /-}.log
		timeout 600 bun test --preload ./test/late-preload.ts -t "$case_name" "$f" > "$log" 2>&1
		echo "preload $hm $v: exit $?; $(grep -E '^ *[0-9]+ (pass|fail)' "$log" | tr '\n' ' ')" | tee -a "$sum"
		grep -E '^\(fail\)' "$log" | sed 's/^/    /' | tee -a "$sum"
	done
done
rm -f test/late-preload.ts test/session/model-switch-no-resend-old.test.ts
