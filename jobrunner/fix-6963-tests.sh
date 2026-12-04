set -u
step() { echo "=== RUN $*"; "$@"; echo "=== END $* : exit $?"; }
if [ -n "${PATCH_B64:-}" ]; then
  printf '%s' "$PATCH_B64" | base64 -d > "${W:-$PWD}/fix.patch"
  git apply --index "${W:-$PWD}/fix.patch" && echo "=== PATCHED tree $(git write-tree)"
fi
case "${MODE:-full}" in
  full)
    (cd packages/pi-shared && step bun test src/provider-refusal.test.ts)
    (cd packages/pi-legion && step bun test src/model-fallback.test.ts extensions/legion.test.ts src/turn-outcome.test.ts)
    (cd packages/pi-legion && step bun test extensions/legion-model-fallback-omp.test.ts)
    for p in pi-shared pi-legion pi-envoy; do (cd packages/$p && step bunx tsc --noEmit); done
    step bunx biome check $CHANGED
    ;;
  row)
    (cd packages/pi-legion && step bun test src/model-fallback.test.ts -t "after the next run installed STRONG")
    ;;
  omp)
    (cd packages/pi-legion && step bun test extensions/legion-model-fallback-omp.test.ts)
    ;;
esac
