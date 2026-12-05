set -u
step() { echo "=== RUN $*"; "$@"; echo "=== END $* : exit $?"; }
(cd packages/pi-envoy && step bun test)
(cd packages/pi-legion && step bun test src extensions)
(cd packages/pi-shared && step bun test src)
for p in pi-shared pi-legion pi-envoy; do (cd packages/$p && step bunx tsc --noEmit); done
step bunx biome check packages/pi-legion packages/pi-shared packages/pi-envoy
