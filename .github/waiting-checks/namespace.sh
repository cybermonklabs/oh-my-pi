#!/bin/bash
# A live run outside, then a run that starts in a pid namespace of its own on the same temp dir: there the live
# run's pid names no process and /proc does not show it. Exit 1 when the live run lost a directory.
set -eu
T=$(mktemp -d)
mkdir "$T/project" "$T/tmp" "$T/home"
printf '[test]\npreload = ["%s/scripts/test-preload.ts"]\n' "$PWD" >"$T/project/bunfig.toml"
cat >"$T/project/hang.test.ts" <<'TS'
import { it } from "bun:test";
import * as fs from "node:fs";
it("hangs", async () => {
	fs.writeFileSync(process.env.REC + ".part", process.env.OMP_CONFIG_ROOT!);
	fs.renameSync(process.env.REC + ".part", process.env.REC!);
	await new Promise(() => {});
}, 600_000);
TS
printf 'import { it } from "bun:test"; import * as fs from "node:fs";\nit("ends", () => { console.log("INSIDE pid", process.pid, "sees", fs.readdirSync("/proc").filter(n => /^[0-9]+$/.test(n)).length, "processes"); });\n' >"$T/project/ends.test.ts"
BUN=$(command -v bun)
run=(env -i PATH="$PATH" HOME="$T/home" TMPDIR="$T/tmp" REC="$T/rec" "$BUN" --no-env-file test)
cd "$T/project"
"${run[@]}" ./hang.test.ts >"$T/live.log" 2>&1 &
live=$!
for _ in $(seq 200); do [ -e "$T/rec" ] && break; sleep 0.05; done
root=$(cat "$T/rec")
[ -d "$root" ] || { echo "UNKNOWN: the live run has no directory"; exit 2; }
echo "outside: live pid $live has $(basename "$root")"
sudo unshare --pid --fork --mount-proc setpriv --reuid="$(id -u)" --regid="$(id -g)" --init-groups "${run[@]}" ./ends.test.ts
rc=0
if [ -d "$root" ]; then echo "NAMESPACE kept"; else echo "NAMESPACE lost"; rc=1; fi
kill -KILL "$live"
exit $rc
