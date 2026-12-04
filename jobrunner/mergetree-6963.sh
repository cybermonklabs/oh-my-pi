set -u
rc=0
step_rc() { echo "=== END $1 : exit $2"; [ "$2" -eq 0 ] || rc=1; }
echo "=== MERGE TREE: head $HEAD_SHA onto $(git rev-parse HEAD)"
git fetch -q --filter=blob:none origin "$HEAD_SHA"
git -c user.name=job -c user.email=job@localhost merge -q --no-ff --no-edit "$HEAD_SHA"; step_rc "merge" $?
git log -1 --format='MERGED %H tree %T parents %P'
bun install --frozen-lockfile >/dev/null 2>&1; step_rc "bun install --frozen-lockfile (merge tree)" $?
(cd packages/contracts && bun run build >/dev/null); step_rc "bun run build packages/contracts" $?
(cd packages/contracts && bun run typecheck); step_rc "bun run typecheck packages/contracts" $?
for p in pi-shared pi-legion pi-envoy; do (cd packages/$p && bunx tsc --noEmit); step_rc "tsc --noEmit packages/$p" $?; done
PKGS="./internal/api/ ./internal/claim/ ./internal/daemon/ ./internal/ompsessions/ ./internal/supervise/ ./internal/testbin/"
(cd packages/daemon && go build ./...); step_rc "go build ./... (packages/daemon)" $?
(cd packages/daemon && go vet $PKGS); step_rc "go vet $PKGS" $?
(cd packages/daemon && go test -count=1 -run '^$' $PKGS); step_rc "go test -run ^\$ $PKGS" $?
echo "=== MERGE TREE rc=$rc"
exit $rc
