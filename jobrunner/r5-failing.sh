set -u
step() { echo "=== RUN $*"; "$@"; echo "=== END $* : exit $?"; }
(cd packages/pi-envoy && step bun test extensions/card-delivery-omp.test.ts extensions/dispatch-first-omp.test.ts extensions/nats-broker-trade.test.ts extensions/session-answers-omp.test.ts extensions/session-surface-omp.test.ts extensions/askgate/askgate-omp.test.ts)
(cd packages/pi-envoy && step bun test extensions/envoy.test.ts -t AskGate)
(cd packages/pi-legion && step bun test extensions/capability-host-omp.test.ts extensions/legion-role-tools-omp.test.ts extensions/legion-stall-watchdog-omp.test.ts)
echo "=== WHOAMI $(id -u)"
