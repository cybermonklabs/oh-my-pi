# Independent harness for .github/sami/release-candidate.sh (the PR #232 reviewer's), with a stub gh. run.sh runs it.
set -u
# The script's path, made absolute before any cd, so a relative one works.
[ -f "${1:-}" ] || { echo "release-candidate.sh harness: no script at [${1:-}]"; echo "release-candidate.sh harness: 0 passed, 1 failed"; exit 2; }
RC="$(cd "$(dirname -- "$1")" && pwd)/$(basename -- "$1")"; pass=0; failn=0
# publish's RELEASE_TARGETS, read from the workflow beside the script (RC_WORKFLOW
# names another copy). The fixture holds the release's three targets, so a
# workflow that does not publish all three fails V0 and V25 to V28.
FIXTURE_TARGETS="linux-x64 darwin-arm64 linux-arm64"
WF="${RC_WORKFLOW:-$(dirname -- "$RC")/../workflows/sami-build.yml}"
# publish_targets <workflow>: jobs.publish.env.RELEASE_TARGETS, the value the
# verify step runs with, read with yq (mikefarah's yq v4, as sc.py reads the
# workflows; the ubuntu-22.04 and macos-15 runner images and mise carry it),
# not by matching lines: text inside another value is not a key. It prints the
# value, or prints why not and returns 1: no yq v4, no publish job, no env
# mapping, no declaration there, a step's env that sets RELEASE_TARGETS or is
# not a mapping (a step's env overrides the job's), a value that is not a
# plain-style string (quoted, a block scalar, a number, empty), or one that is
# not target names.
publish_targets() {
  local ver tag out
  [ -f "$1" ] || { echo "no workflow at [$1]"; return 1; }
  ver="$(yq --version 2>&1)" || { echo "this check reads the workflow with yq (mikefarah's yq v4), and there is none on PATH"; return 1; }
  case "$ver" in *mikefarah*" version v4."*) ;; *) echo "the yq on PATH is not mikefarah's yq v4: [$ver]"; return 1 ;; esac
  tag="$(yq 'explode(.) | .jobs.publish | tag' "$1" 2>&1)" || { echo "yq cannot read it: $tag"; return 1; }
  [ "$tag" = '!!map' ] || { echo "the workflow has no publish job"; return 1; }
  tag="$(yq 'explode(.) | .jobs.publish.env | tag' "$1" 2>&1)" || { echo "yq cannot read it: $tag"; return 1; }
  [ "$tag" = '!!map' ] || { echo "the publish job has no env mapping"; return 1; }
  out="$(yq -o=json -I=0 'explode(.) | .jobs.publish as $p | {
      "tag": ($p.env.RELEASE_TARGETS | tag), "style": ($p.env.RELEASE_TARGETS | style), "value": $p.env.RELEASE_TARGETS,
      "sets": [($p.steps // [])[] | select((.env | tag) == "!!map") | select(.env | has("RELEASE_TARGETS")) | (.name // .id // .uses // "a step")],
      "opaque": [($p.steps // [])[] | select(has("env")) | select((.env | tag) != "!!map") | (.name // .id // .uses // "a step")]
    }' "$1" 2>&1)" || { echo "yq cannot read it: $out"; return 1; }
  out="$(jq -r '
    if .tag == "!!null" then "the publish job env mapping does not declare RELEASE_TARGETS, or declares it empty"
    elif (.sets | length) > 0 then "a step of the publish job sets RELEASE_TARGETS in its own env, which overrides the job env: \(.sets | join("; "))"
    elif (.opaque | length) > 0 then "a step of the publish job has an env that is not a mapping, so it could set RELEASE_TARGETS: \(.opaque | join("; "))"
    elif .tag != "!!str" or .style != "" then "the publish job RELEASE_TARGETS is not a plain-style string (tag \(.tag), style [\(.style)])"
    elif (.value | test("^[a-z0-9-]+( [a-z0-9-]+)*$") | not) then "the publish job RELEASE_TARGETS is not target names: [\(.value)]"
    else "OK \(.value)" end' <<<"$out" 2>&1)" || { echo "jq cannot read what yq printed: $out"; return 1; }
  case "$out" in "OK "*) printf '%s\n' "${out#OK }" ;; *) printf '%s\n' "$out"; return 1 ;; esac
}
TARGETS="$(publish_targets "$WF")" || { echo "release-candidate.sh harness: UNKNOWN: $WF: $TARGETS"; echo "release-candidate.sh harness: 0 passed, 1 failed"; exit 2; }
echo "INFO publish RELEASE_TARGETS ($WF): $TARGETS"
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
# sha256sum is the real one, except that with STUB_SWAP=<basename> the first
# call that names that file replaces its bytes, before it hashes them
# (STUB_SWAP_WHEN=before) or after (after): as another process could while
# verify checks the file.
REAL_SHA256SUM="$(command -v sha256sum)"; export REAL_SHA256SUM STUB_SWAP_DONE="$W/swapped"
cat > "$W/bin/sha256sum" <<'SHA'
#!/usr/bin/env bash
hit=""
for a in "$@"; do [ -n "${STUB_SWAP:-}" ] && [ "${a##*/}" = "$STUB_SWAP" ] && [ ! -e "$STUB_SWAP_DONE" ] && hit="$a"; done
if [ -n "$hit" ] && [ "${STUB_SWAP_WHEN:-before}" = before ]; then : > "$STUB_SWAP_DONE"; printf 'replaced\n' > "$hit"; fi
"$REAL_SHA256SUM" "$@"; rc=$?
if [ -n "$hit" ] && [ "${STUB_SWAP_WHEN:-before}" = after ]; then : > "$STUB_SWAP_DONE"; printf 'replaced\n' > "$hit"; fi
exit "$rc"
SHA
chmod +x "$W/bin/sha256sum"
# The fixture repository reads no user or system git config: tag.gpgsign or
# commit.gpgsign there would refuse or sign its tags and commits.
export PATH="$W/bin:$PATH" STUB_LOG="$W/ghlog" GIT_CONFIG_GLOBAL=/dev/null GIT_CONFIG_NOSYSTEM=1
cd "$W/repo" && git init -q && git config user.email r@x && git config user.name r
git commit -q --allow-empty -m old && git tag v18.18.6-sami.20261122-091943 && sleep 1.1
git commit -q --allow-empty -m prev && git tag v18.18.6-sami.20261123-024918 && PREVC=$(git rev-parse HEAD)
git commit -q --allow-empty -m cand && SHA=$(git rev-parse HEAD)
TAG=v18.18.7-sami.20261123-090000
setup() { # fresh candidate dir
  unset STUB_REFUSE STUB_OTHER STUB_PLANT STUB_RUN STUB_FOREIGN STUB_DISPATCH STUB_SIGNER_REF STUB_EMPTY STUB_GARBLED STUB_TWO STUB_SPLIT STUB_SPLIT2 STUB_SPLIT3 STUB_SWAP STUB_SWAP_WHEN; rm -f "$STUB_SWAP_DONE"
  export RUNNER_TEMP="$W/rt"; rm -rf "$RUNNER_TEMP"; mkdir -p "$RUNNER_TEMP/candidate/release-notes"
  for t in $FIXTURE_TARGETS; do d="$RUNNER_TEMP/candidate/mise-$t"; mkdir -p "$d"; a="omp-$TAG-$t.tar.gz"
    head -c 4096 /dev/urandom > "$d/$a"; (cd "$d" && sha256sum "$a" > "$a.sha256"); done
  printf 'Previous release: v18.18.6-sami.20261123-024918 (%s).\n\nnotes body\n' "${PREVC:0:12}" > "$RUNNER_TEMP/candidate/release-notes/carry-notes.md"
  export GITHUB_OUTPUT="$W/out"; : > "$GITHUB_OUTPUT"; export GITHUB_STEP_SUMMARY="$W/sum"; : > "$GITHUB_STEP_SUMMARY"
  export GITHUB_REPOSITORY=o/r GITHUB_SHA="$SHA" CANDIDATE_BRANCH=release-candidate RUN_ID=4242 RELEASE_TARGETS="$TARGETS"
  : > "$STUB_LOG"
}
case_() { # name want(0|1) msg-regex  -- runs verify in the repo
  local name="$1" want="$2" msg="$3" out rc ok=1
  out="$(cd "$W/repo" && bash "$RC" verify 2>&1)"; rc=$?
  if [ "$want" = 0 ] && [ "$rc" != 0 ]; then ok=0; fi
  if [ "$want" != 0 ] && [ "$rc" = 0 ]; then ok=0; fi
  if [ -n "$msg" ] && ! printf '%s\n' "$out" | grep -Eq -- "$msg"; then ok=0; fi
  if [ "$ok" = 1 ]; then pass=$((pass+1)); echo "PASS $name rc=$rc"; else failn=$((failn+1)); echo "FAIL $name rc=$rc want=$want msg=/$msg/"; printf '%s\n' "$out" | grep -E '::error|Verified' | head -4 | sed 's/^/    | /'; fi
}
setup; case_ V0-good 0 "Verified against run 4242, tag $TAG"
grep -q "^tag=$TAG$" "$GITHUB_OUTPUT" && echo "PASS V0-output-tag" || { echo "FAIL V0-output-tag"; failn=$((failn+1)); }
# The publisher gets each target's archive and sidecar, six files, byte for
# byte, by name, and nothing else.
pub_ok() {
  local d="$RUNNER_TEMP/candidate/publish" t f got want=""
  for t in $FIXTURE_TARGETS; do want+="$d/omp-$TAG-$t.tar.gz"$'\n'"$d/omp-$TAG-$t.tar.gz.sha256"$'\n'; done
  want="$(printf '%s' "$want" | LC_ALL=C sort)"
  got="$(sed -n '/^files<<CANDIDATE_FILES_[0-9a-f]*$/,/^CANDIDATE_FILES_[0-9a-f]*$/p' "$GITHUB_OUTPUT" | sed '1d;$d' | LC_ALL=C sort)"
  [ "$got" = "$want" ] && [ "$(printf '%s\n' "$got" | wc -l)" = 6 ] || return 1
  got="$(cd "$d" && find . -mindepth 1 -printf '%P\n' | LC_ALL=C sort)" || return 1
  [ "$got" = "$(printf '%s\n' "$want" | sed 's|.*/||')" ] || return 1
  for t in $FIXTURE_TARGETS; do for f in "omp-$TAG-$t.tar.gz" "omp-$TAG-$t.tar.gz.sha256"; do cmp -s -- "$RUNNER_TEMP/candidate/mise-$t/$f" "$d/$f" || return 1; done; done
}
pub_ok && echo "PASS V0-publishes-archives-and-sidecars" || { echo "FAIL V0-publishes-archives-and-sidecars"; failn=$((failn+1)); }
grep -c -- '--source-ref refs/heads/release-candidate' "$STUB_LOG" | sed 's/^/INFO verify calls with source-ref: /'
grep -c -- '--deny-self-hosted-runners' "$STUB_LOG" | sed 's/^/INFO verify calls with deny-self-hosted: /'
[ "$(grep -c -- '--cert-identity https://github.com/o/r/.github/workflows/sami-build.yml@refs/heads/release-candidate ' "$STUB_LOG")" = 7 ] && echo "PASS V0-cert-identity" || { echo "FAIL V0-cert-identity"; failn=$((failn+1)); }
setup; touch "$RUNNER_TEMP/candidate/mise-linux-x64/extra"; case_ V1-extra-file 1 'mise-linux-x64 must hold exactly one'
setup; mkdir -p "$RUNNER_TEMP/candidate/mise-linux-musl-x64"; case_ V2-extra-artifact 1 'artifact mise-linux-musl-x64'
setup; head -c 10 /dev/urandom >> "$RUNNER_TEMP/candidate/mise-linux-x64/omp-$TAG-linux-x64.tar.gz"; case_ V3-swapped-archive 1 'sha256 [0-9a-f]{64}; the candidate run attested [0-9a-f]{64}'
setup; export STUB_OTHER="omp-$TAG-linux-x64.tar.gz"; case_ V4-archive-attested-by-another-run 1 'has no attestation that run 4242 made'
setup; export STUB_OTHER="carry-notes.md"; case_ V4b-notes-attested-by-another-run 1 'carry-notes.md: it has no attestation that run 4242 made'
setup; export STUB_REFUSE="omp-$TAG-darwin-arm64.tar.gz.sha256"; case_ V5-sidecar-refused 1 'sha256: gh attestation verify refused it'
setup; printf 'Previous release: v18.18.6-sami.20261122-091943 (abc).\n' > "$RUNNER_TEMP/candidate/release-notes/carry-notes.md"; case_ V6-stale-notes 1 'compared it with the release in'
setup; d="$RUNNER_TEMP/candidate/mise-darwin-arm64"; rm "$d"/*; a="omp-v18.18.7-sami.20261123-090001-darwin-arm64.tar.gz"; head -c 99 /dev/urandom > "$d/$a"; (cd "$d" && sha256sum "$a" > "$a.sha256"); case_ V7-tags-differ 1 'name different tags'
setup; d="$RUNNER_TEMP/candidate/mise-linux-x64"; a="omp-$TAG-linux-x64.tar.gz"; mv "$d/$a" "$W/real.tgz"; ln -s "$W/real.tgz" "$d/$a"; case_ V8-symlinked-archive 1 'must hold exactly one'
setup; printf 'Previous release: v18.18.6-sami.20261123-024918 (%s).\nx $(id) `id` "q" \\\\ end\n' "${PREVC:0:12}" > "$RUNNER_TEMP/candidate/release-notes/carry-notes.md"; case_ V9-notes-shell-chars-stripped 0 'Verified'
if grep -q '[$`"\\]' <(sed -n '/^notes<</,/^CARRY_NOTES/p' "$GITHUB_OUTPUT" | sed '1d;$d'); then echo "FAIL V9-notes-output-clean"; failn=$((failn+1)); else echo "PASS V9-notes-output-clean"; fi
setup; d="$RUNNER_TEMP/candidate/mise-linux-x64"; a="omp-$TAG-linux-x64.tar.gz"; echo "extra line" >> "$d/$a.sha256"; case_ V10-sidecar-two-lines 1 'is not exactly one line'
setup; rm -r "$RUNNER_TEMP/candidate/mise-darwin-arm64"; case_ V11-missing-target 1 'has no mise-darwin-arm64 artifact'
# linux-arm64 is a release target: without its archive, its sidecar or its
# archive's attestation, verify fails and writes no publish output.
setup; rm "$RUNNER_TEMP/candidate/mise-linux-arm64/omp-$TAG-linux-arm64.tar.gz"; case_ V25-linux-arm64-archive-missing 1 'mise-linux-arm64 must hold exactly one omp-<tag>-linux-arm64\.tar\.gz'
[ -s "$GITHUB_OUTPUT" ] && { echo "FAIL V25-nothing-published"; failn=$((failn+1)); } || echo "PASS V25-nothing-published"
setup; rm "$RUNNER_TEMP/candidate/mise-linux-arm64/omp-$TAG-linux-arm64.tar.gz.sha256"; case_ V26-linux-arm64-sidecar-missing 1 'mise-linux-arm64 must hold exactly one omp-<tag>-linux-arm64\.tar\.gz'
[ -s "$GITHUB_OUTPUT" ] && { echo "FAIL V26-nothing-published"; failn=$((failn+1)); } || echo "PASS V26-nothing-published"
setup; export STUB_REFUSE="omp-$TAG-linux-arm64.tar.gz"; case_ V27-linux-arm64-attestation-missing 1 'linux-arm64\.tar\.gz: gh attestation verify refused it'
[ -s "$GITHUB_OUTPUT" ] && { echo "FAIL V27-nothing-published"; failn=$((failn+1)); } || echo "PASS V27-nothing-published"
setup; export STUB_REFUSE="omp-$TAG-linux-arm64.tar.gz.sha256"; case_ V28-linux-arm64-sidecar-attestation-missing 1 'linux-arm64\.tar\.gz\.sha256: gh attestation verify refused it'
[ -s "$GITHUB_OUTPUT" ] && { echo "FAIL V28-nothing-published"; failn=$((failn+1)); } || echo "PASS V28-nothing-published"
setup; for t in $FIXTURE_TARGETS; do d="$RUNNER_TEMP/candidate/mise-$t"; for f in "$d"/*; do mv "$f" "${f/$TAG/v18.18.7-bad}"; done; (cd "$d" && sha256sum *.tar.gz > "$(ls *.tar.gz).sha256"); done; case_ V12-bad-tag-shape 1 'is not v<version>-sami'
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
# A NUL in the sidecar's name field: bash drops it when it reads the line, so
# the bytes, not the line bash reads, must be the checksum line.
setup; d="$RUNNER_TEMP/candidate/mise-linux-x64"; a="omp-$TAG-linux-x64.tar.gz"; h="$(sha256sum "$d/$a" | cut -d ' ' -f 1)"; printf '%s  omp-%s\0-linux-x64.tar.gz\n' "$h" "$TAG" > "$d/$a.sha256"; case_ V24-sidecar-with-a-nul 1 'linux-x64\.tar\.gz\.sha256 is not exactly one line'
# A sidecar replaced at the first point verify hashes it, before or after that
# hash, is refused and nothing is handed to the publisher (the bytes it
# publishes are the bytes it checked).
setup; export STUB_SWAP="omp-$TAG-linux-x64.tar.gz.sha256" STUB_SWAP_WHEN=before; case_ V22-sidecar-replaced-before-its-checks 1 'linux-x64\.tar\.gz\.sha256 is not exactly one line'
grep -q '^files' "$GITHUB_OUTPUT" && { echo "FAIL V22-nothing-published"; failn=$((failn+1)); } || echo "PASS V22-nothing-published"
setup; export STUB_SWAP="omp-$TAG-darwin-arm64.tar.gz.sha256" STUB_SWAP_WHEN=after; case_ V23-sidecar-replaced-while-checked 1 'darwin-arm64\.tar\.gz\.sha256 changed while it was checked'
grep -q '^files' "$GITHUB_OUTPUT" && { echo "FAIL V23-nothing-published"; failn=$((failn+1)); } || echo "PASS V23-nothing-published"
# find
fcase() { # name want msg json
  local name="$1" want="$2" msg="$3" out rc ok=1; printf '%s' "$4" > "$W/runs.json"; export STUB_RUNS="$W/runs.json"
  out="$(cd "$W/repo" && GITHUB_OUTPUT="$W/fout" bash "$RC" find 2>&1)"; rc=$?
  if [ "$want" = 0 ] && [ "$rc" != 0 ]; then ok=0; fi; if [ "$want" != 0 ] && [ "$rc" = 0 ]; then ok=0; fi
  if [ -n "$msg" ] && ! { printf '%s\n' "$out"; cat "$W/fout" 2>/dev/null; } | grep -Eq -- "$msg"; then ok=0; fi
  if [ "$ok" = 1 ]; then pass=$((pass+1)); echo "PASS $name rc=$rc"; else failn=$((failn+1)); echo "FAIL $name rc=$rc"; printf '%s\n' "$out" | head -3 | sed 's/^/    | /'; fi; : > "$W/fout"
}
run() { printf '{"id":%s,"head_sha":"%s","event":"%s","head_branch":"%s","conclusion":"%s","path":".github/workflows/sami-build.yml","html_url":"u%s"}' "$1" "$2" "$3" "$4" "$5" "$1"; }
fcase F0-one-green 0 '^run_id=7$' "{\"total_count\":1,\"workflow_runs\":[$(run 7 $SHA push release-candidate success)]}"
fcase F1-two-green-takes-max 0 '^run_id=9$' "{\"total_count\":2,\"workflow_runs\":[$(run 9 $SHA push release-candidate success),$(run 7 $SHA push release-candidate success)]}"
fcase F2-page-short 1 'UNKNOWN' "{\"total_count\":3,\"workflow_runs\":[$(run 7 $SHA push release-candidate success)]}"
fcase F3-wrong-branch 1 'no green sami-build run' "{\"total_count\":1,\"workflow_runs\":[$(run 7 $SHA push sami success)]}"
fcase F4-dispatch 1 'no green sami-build run' "{\"total_count\":1,\"workflow_runs\":[$(run 7 $SHA workflow_dispatch release-candidate success)]}"
fcase F5-red 1 'no green sami-build run' "{\"total_count\":1,\"workflow_runs\":[$(run 7 $SHA push release-candidate failure)]}"
fcase F6-other-sha 1 'no green sami-build run' "{\"total_count\":1,\"workflow_runs\":[$(run 7 0000000000000000000000000000000000000000 push release-candidate success)]}"
# publish_targets reads jobs.publish.env.RELEASE_TARGETS: T0 the workflow as
# it is; moved to the job's outputs (T1) or to the verify step's env (T2),
# where the verify step does not get it from the job's env; a second
# declaration in a step's env (T3); none (T4); a quoted value (T5); the line
# inside another variable's multi-line quoted value (T6) or literal block
# (T7), where it is text, not a key; a step env from an expression (T8).
tcase() { # name want(0|1) msg-regex sed-script-for-the-workflow
  local name="$1" want="$2" msg="$3" out rc ok=1
  sed -e "${4:-p;d}" "$WF" > "$W/wf.yml"
  out="$(publish_targets "$W/wf.yml")"; rc=$?
  if [ "$want" = 0 ] && [ "$rc" != 0 ]; then ok=0; fi; if [ "$want" != 0 ] && [ "$rc" = 0 ]; then ok=0; fi
  if [ -n "$msg" ] && ! printf '%s\n' "$out" | grep -Eq -- "$msg"; then ok=0; fi
  if [ "$ok" = 1 ]; then pass=$((pass+1)); echo "PASS $name rc=$rc"; else failn=$((failn+1)); echo "FAIL $name rc=$rc want=$want msg=/$msg/"; printf '%s\n' "$out" | sed 's/^/    | /'; fi
}
P='/^  publish:$/,/^  [A-Za-z_][A-Za-z0-9_-]*:$/'
tcase T0-publish-env-declaration 0 '^linux-x64 darwin-arm64 linux-arm64$' ''
tcase T1-declaration-moved-to-outputs 1 'does not declare RELEASE_TARGETS' "$P"'{/^      RELEASE_TARGETS: /d;s/^    steps:$/    outputs:\n      RELEASE_TARGETS: linux-x64 darwin-arm64 linux-arm64\n    steps:/;}'
tcase T2-declaration-moved-to-a-step-env 1 'does not declare RELEASE_TARGETS' "$P"'{/^      RELEASE_TARGETS: /d;s/^          RUN_ID: .*$/&\n          RELEASE_TARGETS: linux-x64 darwin-arm64 linux-arm64/;}'
tcase T3-second-declaration-in-a-step-env 1 "a step of the publish job sets RELEASE_TARGETS in its own env, which overrides the job env: Check the archives and notes against the candidate run's attestations" "$P"'{s/^          RUN_ID: .*$/&\n          RELEASE_TARGETS: linux-x64/;}'
tcase T4-declaration-missing 1 'does not declare RELEASE_TARGETS' "$P"'{/^      RELEASE_TARGETS: /d;}'
tcase T5-quoted-value 1 'is not a plain-style string \(tag !!str, style \[double\]\)' "$P"'{s/^      RELEASE_TARGETS: \(.*\)$/      RELEASE_TARGETS: "\1"/;}'
tcase T6-declaration-inside-another-quoted-value 1 'does not declare RELEASE_TARGETS' "$P"'{s/^      RELEASE_TARGETS: \(.*\)$/      PUBLISH_DESCRIPTION: "the release\n      RELEASE_TARGETS: \1\n        is described here"/;}'
tcase T7-declaration-inside-a-literal-block 1 'does not declare RELEASE_TARGETS' "$P"'{s/^      RELEASE_TARGETS: \(.*\)$/      PUBLISH_DESCRIPTION: |\n        RELEASE_TARGETS: \1/;}'
tcase T8-a-step-env-from-an-expression 1 'has an env that is not a mapping, so it could set RELEASE_TARGETS: Find the candidate run' "$P"'{s/^        id: candidate$/&\n        env: ${{ fromJSON(vars.PUBLISH_ENV) }}/;}'
echo "release-candidate.sh harness: $pass passed, $failn failed"
