set -u
step() { echo "=== RUN $*"; "$@"; echo "=== END $* : exit $?"; }
if [ -n "${PATCH_B64:-}" ]; then
  printf '%s' "$PATCH_B64" | base64 -d > "$PWD/fix.patch"
  git apply --index "$PWD/fix.patch" && echo "=== PATCHED tree $(git write-tree)"
  rm -f "$PWD/fix.patch"
fi
case "${MODE:-full}" in
  full)
    (cd packages/pi-shared && step bun test src/provider-refusal.test.ts src/stall-watchdog.test.ts)
    (cd packages/pi-legion && step bun test src/model-fallback.test.ts extensions/legion.test.ts src/turn-outcome.test.ts src/stall-abort.test.ts src/stall-evidence.test.ts src/stall-exits.test.ts)
    (cd packages/pi-legion && step bun test extensions/legion-model-fallback-omp.test.ts)
    for p in pi-shared pi-legion pi-envoy; do (cd packages/$p && step bunx tsc --noEmit); done
    step bunx biome check $CHANGED
    ;;
  omp)
    (cd packages/pi-legion && step bun test extensions/legion-model-fallback-omp.test.ts)
    ;;
  unit)
    (cd packages/pi-legion && step bun test src/model-fallback.test.ts)
    ;;
  watch)
    (cd packages/pi-shared && step bun test src/stall-watchdog.test.ts)
    ;;
esac
