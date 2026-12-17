# shellcheck shell=bash
# Independent harness for .github/sami/release-candidate.sh (the PR #232 reviewer's), with a stub gh. run.sh runs it.
# Each case prints `CASE <name>` as it starts (begin), then exactly one `PASS <name>` or `FAIL <name>` line, and no skip word
# (rust-test.sh's skip_words); no case is named harness-summary. run.sh requires the cases started here to be the ones its rc_names lists.
set -u
# A runner with shasum and no sha256sum (BSD's userland): both print `<sha256>  <file>`.
command -v sha256sum >/dev/null 2>&1 || sha256sum() { shasum -a 256 "$@"; }
# The script's path, made absolute before any cd, so a relative one works.
[ -f "${1:-}" ] || { echo "release-candidate.sh harness: no script at [${1:-}]"; echo "release-candidate.sh harness: 0 passed, 1 failed"; exit 2; }
RC="$(cd "$(dirname -- "$1")" && pwd)/$(basename -- "$1")"; pass=0; failn=0
begin() { echo "CASE $1"; }
W=$(mktemp -d); mkdir -p "$W/bin" "$W/repo"
cat > "$W/bin/gh" <<'GH'
#!/usr/bin/env bash
if [ "$1" = "--version" ]; then echo "gh version 2.104.0 (stub)"; exit 0; fi
if [ "$1" = attestation ] && [ "$2" = verify ] && [ "${3:-}" = --help ]; then echo "stub help"; exit 0; fi
if [ "$1" = attestation ] && [ "$2" = verify ]; then
  f="$3"; b="${f##*/}"
  printf '%s\n' "$*" >> "$STUB_LOG"
  case " ${STUB_REFUSE:-} " in *" $b "*) echo "Error: HTTP 404 stub refuses $b" >&2; exit 1;; esac
  run="${STUB_RUN:-4242}"; case " ${STUB_OTHER:-} " in *" $b "*) run=999;; esac
  repo=o/r; case " ${STUB_FOREIGN:-} " in *" $b "*) repo=x/r;; esac
  trigger=push; case " ${STUB_DISPATCH:-} " in *" $b "*) trigger=workflow_dispatch;; esac
  ref=release-candidate; case " ${STUB_SIGNER_REF:-} " in *" $b "*) ref=other;; esac
  att() { printf '{"verificationResult":{"signature":{"certificate":{"runInvocationURI":"https://github.com/%s/actions/runs/%s/attempts/1","buildTrigger":"%s","buildSignerURI":"https://github.com/o/r/.github/workflows/sami-build.yml@refs/heads/%s"}}},"attestation":{"bundle":{"x":"%s"}}}' "$1" "$2" "$3" "$4" "${STUB_PLANT:-}"; }
  # An empty answer; two JSON documents, the one that does not match first;
  # the three certificate fields split over two attestations of one answer,
  # each of the three ways (run alone, trigger alone, signer alone).
  case " ${STUB_EMPTY:-} " in *" $b "*) exit 0;; esac
  case " ${STUB_GARBLED:-} " in *" $b "*) printf '[%s]\n[\n' "$(att o/r "$run" push release-candidate)"; exit 0;; esac
  case " ${STUB_TWO:-} " in *" $b "*) printf '[%s]\n[%s]\n' "$(att o/r 999 push release-candidate)" "$(att o/r "$run" push release-candidate)"; exit 0;; esac
  case " ${STUB_SPLIT:-} " in *" $b "*) printf '[%s,%s]\n' "$(att o/r "$run" workflow_dispatch other)" "$(att o/r 999 push release-candidate)"; exit 0;; esac
  case " ${STUB_SPLIT2:-} " in *" $b "*) printf '[%s,%s]\n' "$(att o/r "$run" workflow_dispatch release-candidate)" "$(att o/r 999 push other)"; exit 0;; esac
  case " ${STUB_SPLIT3:-} " in *" $b "*) printf '[%s,%s]\n' "$(att o/r "$run" push other)" "$(att o/r 999 workflow_dispatch release-candidate)"; exit 0;; esac
  printf '[%s]\n' "$(att "$repo" "$run" "$trigger" "$ref")"
  exit 0
fi
if [ "$1" = api ]; then cat "$STUB_RUNS"; exit 0; fi
echo "stub gh: unexpected $*" >&2; exit 3
GH
chmod +x "$W/bin/gh"
# The fixture repository reads no user or system git config: tag.gpgsign or
# commit.gpgsign there would refuse or sign its tags and commits.
export PATH="$W/bin:$PATH" STUB_LOG="$W/ghlog" GIT_CONFIG_GLOBAL=/dev/null GIT_CONFIG_NOSYSTEM=1
cd "$W/repo" && git init -q && git config user.email r@x && git config user.name r
git commit -q --allow-empty -m old && git tag v18.18.6-sami.20261122-091943 && sleep 1.1
git commit -q --allow-empty -m prev && git tag v18.18.6-sami.20261123-024918 && PREVC=$(git rev-parse HEAD)
git commit -q --allow-empty -m cand && SHA=$(git rev-parse HEAD)
TAG=v18.18.7-sami.20261123-090000
setup() { # fresh candidate dir
  export RUNNER_TEMP="$W/rt"; rm -rf "$RUNNER_TEMP"; mkdir -p "$RUNNER_TEMP/candidate/release-notes"
  for t in linux-x64 darwin-arm64; do d="$RUNNER_TEMP/candidate/mise-$t"; mkdir -p "$d"; a="omp-$TAG-$t.tar.gz"
    head -c 4096 /dev/urandom > "$d/$a"; (cd "$d" && sha256sum "$a" > "$a.sha256"); done
  printf 'Previous release: v18.18.6-sami.20261123-024918 (%s).\n\nnotes body\n' "${PREVC:0:12}" > "$RUNNER_TEMP/candidate/release-notes/carry-notes.md"
  export GITHUB_OUTPUT="$W/out"; : > "$GITHUB_OUTPUT"; export GITHUB_STEP_SUMMARY="$W/sum"; : > "$GITHUB_STEP_SUMMARY"
  export GITHUB_REPOSITORY=o/r GITHUB_SHA="$SHA" CANDIDATE_BRANCH=release-candidate RUN_ID=4242 RELEASE_TARGETS="linux-x64 darwin-arm64"
  unset STUB_REFUSE STUB_OTHER STUB_PLANT STUB_RUN STUB_FOREIGN STUB_DISPATCH STUB_SIGNER_REF STUB_EMPTY STUB_GARBLED STUB_TWO STUB_SPLIT STUB_SPLIT2 STUB_SPLIT3; : > "$STUB_LOG"
}
case_() { # name want(0|1) msg-regex  -- runs verify in the repo
  local name="$1" want="$2" msg="$3" out rc ok=1; begin "$name"
  out="$(cd "$W/repo" && bash "$RC" verify 2>&1)"; rc=$?
  if [ "$want" = 0 ] && [ "$rc" != 0 ]; then ok=0; fi
  if [ "$want" != 0 ] && [ "$rc" = 0 ]; then ok=0; fi
  if [ -n "$msg" ] && ! printf '%s\n' "$out" | grep -Eq -- "$msg"; then ok=0; fi
  if [ "$ok" = 1 ]; then pass=$((pass+1)); echo "PASS $name rc=$rc"; else failn=$((failn+1)); echo "FAIL $name rc=$rc want=$want msg=/$msg/"; printf '%s\n' "$out" | grep -E '::error|Verified' | head -n 4 | sed 's/^/    | /'; fi
}
setup; case_ V0-good 0 "Verified against run 4242, tag $TAG"
begin V0-output-tag; grep -q "^tag=$TAG$" "$GITHUB_OUTPUT" && echo "PASS V0-output-tag" || { echo "FAIL V0-output-tag"; failn=$((failn+1)); }
grep -c -- '--source-ref refs/heads/release-candidate' "$STUB_LOG" | sed 's/^/INFO verify calls with source-ref: /'
grep -c -- '--deny-self-hosted-runners' "$STUB_LOG" | sed 's/^/INFO verify calls with deny-self-hosted: /'
begin V0-cert-identity; [ "$(grep -c -- '--cert-identity https://github.com/o/r/.github/workflows/sami-build.yml@refs/heads/release-candidate ' "$STUB_LOG")" = 5 ] && echo "PASS V0-cert-identity" || { echo "FAIL V0-cert-identity"; failn=$((failn+1)); }
setup; touch "$RUNNER_TEMP/candidate/mise-linux-x64/extra"; case_ V1-extra-file 1 'mise-linux-x64 must hold exactly one'
setup; mkdir -p "$RUNNER_TEMP/candidate/mise-linux-arm64"; case_ V2-extra-artifact 1 'artifact mise-linux-arm64'
setup; head -c 10 /dev/urandom >> "$RUNNER_TEMP/candidate/mise-linux-x64/omp-$TAG-linux-x64.tar.gz"; case_ V3-swapped-archive 1 'sha256 [0-9a-f]{64}; the candidate run attested [0-9a-f]{64}'
setup; export STUB_OTHER="omp-$TAG-linux-x64.tar.gz"; case_ V4-archive-attested-by-another-run 1 'has no attestation that run 4242 made'
setup; export STUB_OTHER="carry-notes.md"; case_ V4b-notes-attested-by-another-run 1 'carry-notes.md: it has no attestation that run 4242 made'
setup; export STUB_REFUSE="omp-$TAG-darwin-arm64.tar.gz.sha256"; case_ V5-sidecar-refused 1 'sha256: gh attestation verify refused it'
setup; printf 'Previous release: v18.18.6-sami.20261122-091943 (abc).\n' > "$RUNNER_TEMP/candidate/release-notes/carry-notes.md"; case_ V6-stale-notes 1 'compared it with the release in'
setup; d="$RUNNER_TEMP/candidate/mise-darwin-arm64"; rm "$d"/*; a="omp-v18.18.7-sami.20261123-090001-darwin-arm64.tar.gz"; head -c 99 /dev/urandom > "$d/$a"; (cd "$d" && sha256sum "$a" > "$a.sha256"); case_ V7-tags-differ 1 'name different tags'
setup; d="$RUNNER_TEMP/candidate/mise-linux-x64"; a="omp-$TAG-linux-x64.tar.gz"; mv "$d/$a" "$W/real.tgz"; ln -s "$W/real.tgz" "$d/$a"; case_ V8-symlinked-archive 1 'must hold exactly one'
setup; printf 'Previous release: v18.18.6-sami.20261123-024918 (%s).\nx $(id) `id` "q" \\\\ end\n' "${PREVC:0:12}" > "$RUNNER_TEMP/candidate/release-notes/carry-notes.md"; case_ V9-notes-shell-chars-stripped 0 'Verified'
begin V9-notes-output-clean; if grep -q '[$`"\\]' <(sed -n '/^notes<</,/^CARRY_NOTES/p' "$GITHUB_OUTPUT" | sed '1d;$d'); then echo "FAIL V9-notes-output-clean"; failn=$((failn+1)); else echo "PASS V9-notes-output-clean"; fi
setup; d="$RUNNER_TEMP/candidate/mise-linux-x64"; a="omp-$TAG-linux-x64.tar.gz"; echo "extra line" >> "$d/$a.sha256"; case_ V10-sidecar-two-lines 1 'is not exactly one line'
setup; rm -r "$RUNNER_TEMP/candidate/mise-darwin-arm64"; case_ V11-missing-target 1 'has no mise-darwin-arm64 artifact'
setup; d="$RUNNER_TEMP/candidate/mise-linux-x64"; for f in "$d"/*; do mv "$f" "${f/$TAG/v18.18.7-bad}"; done; d="$RUNNER_TEMP/candidate/mise-darwin-arm64"; for f in "$d"/*; do mv "$f" "${f/$TAG/v18.18.7-bad}"; done; (cd "$RUNNER_TEMP/candidate/mise-linux-x64" && sha256sum *.tar.gz > "$(ls *.tar.gz).sha256"); (cd "$RUNNER_TEMP/candidate/mise-darwin-arm64" && sha256sum *.tar.gz > "$(ls *.tar.gz).sha256"); case_ V12-bad-tag-shape 1 'is not v<version>-sami'
setup; export STUB_RUN=42420 ; case_ V13-run-id-prefix-is-not-the-run 1 'has no attestation that run 4242 made'
setup; export STUB_OTHER="omp-$TAG-linux-x64.tar.gz" STUB_PLANT="https://github.com/o/r/actions/runs/4242/attempts/1"; case_ V14-run-url-planted-elsewhere-in-json 1 'has no attestation that run 4242 made'
setup; export STUB_DISPATCH="omp-$TAG-linux-x64.tar.gz"; case_ V15-dispatch-triggered-attestation 1 'linux-x64.tar.gz: it has no attestation that run 4242 made'
setup; export STUB_FOREIGN="omp-$TAG-darwin-arm64.tar.gz.sha256"; case_ V16-run-url-of-another-repository 1 'darwin-arm64.tar.gz.sha256: it has no attestation that run 4242 made'
setup; export STUB_SIGNER_REF="carry-notes.md"; case_ V17-signer-workflow-at-another-ref 1 'carry-notes.md: it has no attestation that run 4242 made'
# gh's answer: empty (gh exits 0 and prints nothing); two JSON documents, the
# matching one last, which the script refuses because it reads exactly one
# document and cannot tell which one gh meant; and the three certificate
# fields split over two attestations, so that no single one has them all
# (the run's URL alone, the trigger alone, the signer alone).
setup; export STUB_EMPTY="omp-$TAG-linux-x64.tar.gz"; case_ V18-empty-answer 1 'linux-x64.tar.gz: gh printed 0 JSON documents, not 1'
setup; export STUB_TWO="omp-$TAG-darwin-arm64.tar.gz"; case_ V19-two-json-documents 1 'darwin-arm64.tar.gz: gh printed 2 JSON documents, not 1'
setup; export STUB_SPLIT="carry-notes.md"; case_ V20-fields-split-run-alone 1 'carry-notes.md: it has no attestation that run 4242 made'
setup; export STUB_SPLIT2="omp-$TAG-linux-x64.tar.gz.sha256"; case_ V20b-fields-split-trigger-alone 1 'linux-x64.tar.gz.sha256: it has no attestation that run 4242 made'
setup; export STUB_SPLIT3="omp-$TAG-darwin-arm64.tar.gz"; case_ V20c-fields-split-signer-alone 1 'darwin-arm64.tar.gz: it has no attestation that run 4242 made'
setup; export STUB_GARBLED="carry-notes.md"; case_ V21-answer-jq-cannot-read 1 'carry-notes.md: gh printed an answer jq cannot read'
# find
fcase() { # name want msg json
  local name="$1" want="$2" msg="$3" out rc ok=1; begin "$name"; printf '%s' "$4" > "$W/runs.json"; export STUB_RUNS="$W/runs.json"
  out="$(cd "$W/repo" && GITHUB_OUTPUT="$W/fout" bash "$RC" find 2>&1)"; rc=$?
  if [ "$want" = 0 ] && [ "$rc" != 0 ]; then ok=0; fi; if [ "$want" != 0 ] && [ "$rc" = 0 ]; then ok=0; fi
  if [ -n "$msg" ] && ! { printf '%s\n' "$out"; cat "$W/fout" 2>/dev/null; } | grep -Eq -- "$msg"; then ok=0; fi
  if [ "$ok" = 1 ]; then pass=$((pass+1)); echo "PASS $name rc=$rc"; else failn=$((failn+1)); echo "FAIL $name rc=$rc"; printf '%s\n' "$out" | head -n 3 | sed 's/^/    | /'; fi; : > "$W/fout"
}
run() { printf '{"id":%s,"head_sha":"%s","event":"%s","head_branch":"%s","conclusion":"%s","path":".github/workflows/sami-build.yml","html_url":"u%s"}' "$1" "$2" "$3" "$4" "$5" "$1"; }
fcase F0-one-green 0 '^run_id=7$' "{\"total_count\":1,\"workflow_runs\":[$(run 7 $SHA push release-candidate success)]}"
fcase F1-two-green-takes-max 0 '^run_id=9$' "{\"total_count\":2,\"workflow_runs\":[$(run 9 $SHA push release-candidate success),$(run 7 $SHA push release-candidate success)]}"
fcase F2-page-short 1 'UNKNOWN' "{\"total_count\":3,\"workflow_runs\":[$(run 7 $SHA push release-candidate success)]}"
fcase F3-wrong-branch 1 'no green sami-build run' "{\"total_count\":1,\"workflow_runs\":[$(run 7 $SHA push sami success)]}"
fcase F4-dispatch 1 'no green sami-build run' "{\"total_count\":1,\"workflow_runs\":[$(run 7 $SHA workflow_dispatch release-candidate success)]}"
fcase F5-red 1 'no green sami-build run' "{\"total_count\":1,\"workflow_runs\":[$(run 7 $SHA push release-candidate failure)]}"
fcase F6-other-sha 1 'no green sami-build run' "{\"total_count\":1,\"workflow_runs\":[$(run 7 0000000000000000000000000000000000000000 push release-candidate success)]}"
echo "release-candidate.sh harness: $pass passed, $failn failed"
# Its exit says what its summary says: 0 only when a case ran and none failed.
[ "$failn" = 0 ] && [ "$pass" -gt 0 ]
