# Independent harness for .github/sami/release-candidate.sh (the PR #232 reviewer's), with a stub gh. run.sh runs it.
# shellcheck shell=bash
set -u
# The script's path, made absolute before any cd, so a relative one works.
[ -f "${1:-}" ] || { echo "release-candidate.sh harness: no script at [${1:-}]"; echo "release-candidate.sh harness: 0 passed, 1 failed"; exit 2; }
RC="$(cd "$(dirname -- "$1")" && pwd)/$(basename -- "$1")"; pass=0; failn=0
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
  # Mutate after reporting success, before verify resumes.
  case " ${STUB_MUTATE:-} " in *" $b "*) printf 'changed after verification\n' >> "$f";; esac
  exit 0
fi
# The run search: its arguments go to the log, and STUB_API_FAIL fails it.
if [ "$1" = api ]; then
  printf '%s\n' "$*" >> "$STUB_LOG"
  if [ -n "${STUB_API_FAIL:-}" ]; then echo "gh: HTTP 502 (stub)" >&2; exit 1; fi
  cat "$STUB_RUNS"; exit 0
fi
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
  unset STUB_REFUSE STUB_OTHER STUB_PLANT STUB_RUN STUB_FOREIGN STUB_DISPATCH STUB_SIGNER_REF STUB_EMPTY STUB_GARBLED STUB_TWO STUB_SPLIT STUB_SPLIT2 STUB_SPLIT3 STUB_MUTATE STUB_SWAP STUB_SWAP_WHEN STUB_API_FAIL; rm -f "$STUB_SWAP_DONE"
  export RUNNER_TEMP="$W/rt"; rm -rf "$RUNNER_TEMP"; mkdir -p "$RUNNER_TEMP/candidate/release-notes"
  for t in linux-x64 darwin-arm64; do d="$RUNNER_TEMP/candidate/mise-$t"; mkdir -p "$d"; a="omp-$TAG-$t.tar.gz"
    head -c 4096 /dev/urandom > "$d/$a"; (cd "$d" && sha256sum "$a" > "$a.sha256"); done
  printf 'Previous release: v18.18.6-sami.20261123-024918 (%s).\n\nnotes body\n' "${PREVC:0:12}" > "$RUNNER_TEMP/candidate/release-notes/carry-notes.md"
  export GITHUB_OUTPUT="$W/out"; : > "$GITHUB_OUTPUT"; export GITHUB_STEP_SUMMARY="$W/sum"; : > "$GITHUB_STEP_SUMMARY"
  export GITHUB_REPOSITORY=o/r GITHUB_SHA="$SHA" CANDIDATE_BRANCH=release-candidate RUN_ID=4242 RELEASE_TARGETS="linux-x64 darwin-arm64"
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
if grep -q "^tag=$TAG$" "$GITHUB_OUTPUT"; then
  echo "PASS V0-output-tag"
else
  echo "FAIL V0-output-tag"; failn=$((failn+1))
fi
# The publisher gets each archive and its sidecar, byte for byte, by name, and
# nothing else; publish/ holds them and the notes' copy, which body_path names.
pub_ok() {
  local d="$RUNNER_TEMP/candidate/publish" t f got want=""
  for t in linux-x64 darwin-arm64; do want+="$d/omp-$TAG-$t.tar.gz"$'\n'"$d/omp-$TAG-$t.tar.gz.sha256"$'\n'; done
  got="$(sed -n '/^files<<CANDIDATE_FILES_[0-9a-f]*$/,/^CANDIDATE_FILES_[0-9a-f]*$/p' "$GITHUB_OUTPUT" | sed '1d;$d')"
  [ "$got" = "${want%$'\n'}" ] || return 1
  got="$(cd "$d" && find . -mindepth 1 -printf '%P\n' | LC_ALL=C sort | paste -sd ' ' -)" || return 1
  [ "$got" = "carry-notes.md omp-$TAG-darwin-arm64.tar.gz omp-$TAG-darwin-arm64.tar.gz.sha256 omp-$TAG-linux-x64.tar.gz omp-$TAG-linux-x64.tar.gz.sha256" ] || return 1
  for t in linux-x64 darwin-arm64; do for f in "omp-$TAG-$t.tar.gz" "omp-$TAG-$t.tar.gz.sha256"; do cmp -s -- "$RUNNER_TEMP/candidate/mise-$t/$f" "$d/$f" || return 1; done; done
}
pub_ok && echo "PASS V0-publishes-archives-and-sidecars" || { echo "FAIL V0-publishes-archives-and-sidecars"; failn=$((failn+1)); }
grep -c -- '--source-ref refs/heads/release-candidate' "$STUB_LOG" | sed 's/^/INFO verify calls with source-ref: /'
grep -c -- '--deny-self-hosted-runners' "$STUB_LOG" | sed 's/^/INFO verify calls with deny-self-hosted: /'
if [ "$(grep -c -- '--cert-identity https://github.com/o/r/.github/workflows/sami-build.yml@refs/heads/release-candidate ' "$STUB_LOG")" = 5 ]; then
  echo "PASS V0-cert-identity"
else
  echo "FAIL V0-cert-identity"; failn=$((failn+1))
fi
setup; touch "$RUNNER_TEMP/candidate/mise-linux-x64/extra"; case_ V1-extra-file 1 'mise-linux-x64 must hold exactly one'
setup; mkdir -p "$RUNNER_TEMP/candidate/mise-linux-arm64"; case_ V2-extra-artifact 1 'artifact mise-linux-arm64'
setup; head -c 10 /dev/urandom >> "$RUNNER_TEMP/candidate/mise-linux-x64/omp-$TAG-linux-x64.tar.gz"; case_ V3-swapped-archive 1 'sha256 [0-9a-f]{64}; the candidate run attested [0-9a-f]{64}'
setup; export STUB_OTHER="omp-$TAG-linux-x64.tar.gz"; case_ V4-archive-attested-by-another-run 1 'has no attestation that run 4242 made'
setup; export STUB_OTHER="carry-notes.md"; case_ V4b-notes-attested-by-another-run 1 'carry-notes.md: it has no attestation that run 4242 made'
setup; export STUB_REFUSE="omp-$TAG-darwin-arm64.tar.gz.sha256"; case_ V5-sidecar-refused 1 'sha256: gh attestation verify refused it'
setup; printf 'Previous release: v18.18.6-sami.20261122-091943 (abc).\n' > "$RUNNER_TEMP/candidate/release-notes/carry-notes.md"; case_ V6-stale-notes 1 'compared it with the release in'
setup; d="$RUNNER_TEMP/candidate/mise-darwin-arm64"; rm "${d:?}"/*; a="omp-v18.18.7-sami.20261123-090001-darwin-arm64.tar.gz"; head -c 99 /dev/urandom > "$d/$a"; (cd "$d" && sha256sum "$a" > "$a.sha256"); case_ V7-tags-differ 1 'name different tags'
setup; d="$RUNNER_TEMP/candidate/mise-linux-x64"; a="omp-$TAG-linux-x64.tar.gz"; mv "$d/$a" "$W/real.tgz"; ln -s "$W/real.tgz" "$d/$a"; case_ V8-symlinked-archive 1 'must hold exactly one'
setup
# body_path must name the verified copy, with the entire Markdown unchanged:
# multiline text, shell characters, non-ASCII and trailing blank lines.
# shellcheck disable=SC2016 # literal shell metacharacters in the notes fixture
printf 'Previous release: v18.18.6-sami.20261123-024918 (%s).\n\n| x | $(id) `id` "q" \\ $HOME |\n\ncafé — ü\n\n' "${PREVC:0:12}" > "$W/want-notes"
cp "$W/want-notes" "$RUNNER_TEMP/candidate/release-notes/carry-notes.md"
case_ V9-notes-with-shell-characters 0 'Verified'
p="$(sed -n 's/^notes_path=//p' "$GITHUB_OUTPUT")"
if [ "$p" = "$RUNNER_TEMP/candidate/publish/carry-notes.md" ] && cmp -s "$W/want-notes" "$p" && [ "$(grep -c '^notes' "$GITHUB_OUTPUT")" = 1 ]; then echo "PASS V9-notes-path-exact-bytes"; else echo "FAIL V9-notes-path-exact-bytes"; failn=$((failn+1)); fi
setup; d="$RUNNER_TEMP/candidate/mise-linux-x64"; a="omp-$TAG-linux-x64.tar.gz"; echo "extra line" >> "$d/$a.sha256"; case_ V10-sidecar-two-lines 1 'is not exactly one line'
setup; rm -r "$RUNNER_TEMP/candidate/mise-darwin-arm64"; case_ V11-missing-target 1 'has no mise-darwin-arm64 artifact'
setup; d="$RUNNER_TEMP/candidate/mise-linux-x64"; for f in "$d"/*; do mv "$f" "${f/$TAG/v18.18.7-bad}"; done; d="$RUNNER_TEMP/candidate/mise-darwin-arm64"; for f in "$d"/*; do mv "$f" "${f/$TAG/v18.18.7-bad}"; done; (cd "$RUNNER_TEMP/candidate/mise-linux-x64" && sha256sum -- *.tar.gz > "$(ls -- *.tar.gz).sha256"); (cd "$RUNNER_TEMP/candidate/mise-darwin-arm64" && sha256sum -- *.tar.gz > "$(ls -- *.tar.gz).sha256"); case_ V12-bad-tag-shape 1 'is not v<version>-sami'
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
# The notes change after gh verify accepted them: the copy that would be the
# release body no longer has the digest of the verified bytes.
setup; export STUB_MUTATE="carry-notes.md"; case_ V22-notes-changed-after-attestation 1 'the copy of carry-notes.md has sha256 [0-9a-f]{64}, not [0-9a-f]{64}'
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
fcase F0-one-green 0 '^run_id=7$' "{\"total_count\":1,\"workflow_runs\":[$(run 7 "$SHA" push release-candidate success)]}"
fcase F1-two-green-takes-max 0 '^run_id=9$' "{\"total_count\":2,\"workflow_runs\":[$(run 9 "$SHA" push release-candidate success),$(run 7 "$SHA" push release-candidate success)]}"
fcase F2-page-short 1 'UNKNOWN' "{\"total_count\":3,\"workflow_runs\":[$(run 7 "$SHA" push release-candidate success)]}"
fcase F3-wrong-branch 1 'no green sami-build run' "{\"total_count\":1,\"workflow_runs\":[$(run 7 "$SHA" push sami success)]}"
fcase F4-dispatch 1 'no green sami-build run' "{\"total_count\":1,\"workflow_runs\":[$(run 7 "$SHA" workflow_dispatch release-candidate success)]}"
fcase F5-red 1 'no green sami-build run' "{\"total_count\":1,\"workflow_runs\":[$(run 7 "$SHA" push release-candidate failure)]}"
fcase F6-other-sha 1 'no green sami-build run' "{\"total_count\":1,\"workflow_runs\":[$(run 7 0000000000000000000000000000000000000000 push release-candidate success)]}"
# A red run with a higher id beside the green one: find takes the green one,
# and asks the search for green runs only.
: > "$STUB_LOG"; fcase F7-green-beside-a-later-red 0 '^run_id=7$' "{\"total_count\":2,\"workflow_runs\":[$(run 9 "$SHA" push release-candidate failure),$(run 7 "$SHA" push release-candidate success)]}"
if [ "$(cat "$STUB_LOG")" = "api repos/$GITHUB_REPOSITORY/actions/workflows/sami-build.yml/runs?branch=$CANDIDATE_BRANCH&event=push&head_sha=$SHA&status=success&per_page=100" ]; then
  echo "PASS F8-query-asks-for-green-runs-only"
else
  echo "FAIL F8-query-asks-for-green-runs-only"; failn=$((failn+1)); sed 's/^/    | /' "$STUB_LOG"
fi
STUB_API_FAIL=1 fcase F9-query-fails 1 "^::error title=Release candidate::the query for green sami-build runs of $CANDIDATE_BRANCH at $SHA failed" '{}'
# exists: candidate's question, whether release-candidate has a sami-build run
# of a push at the commit, of any status. ecase <name> <want exit> <want
# exists: true, false, or none for no output> <message regex> <json>: the
# message is looked for in what the script printed, its output and its step
# summary. Each case also holds the query to exactly the run search with no
# status filter (a red, cancelled or running candidate would be missing from
# a status=success answer, and the push would end green), and the notice to
# exactly its text, once, when exists is false and to nothing otherwise.
ecase() {
  local name="$1" want="$2" ex="$3" msg="$4" out rc ok=1 got why="" n
  local note="::notice::no candidate at $SHA: nothing to publish"
  local query="api repos/$GITHUB_REPOSITORY/actions/workflows/sami-build.yml/runs?branch=$CANDIDATE_BRANCH&event=push&head_sha=$SHA&per_page=100"
  printf '%s' "$5" > "$W/runs.json"; export STUB_RUNS="$W/runs.json"; : > "$W/fout"; : > "$W/esum"; : > "$STUB_LOG"
  out="$(cd "$W/repo" && GITHUB_OUTPUT="$W/fout" GITHUB_STEP_SUMMARY="$W/esum" bash "$RC" exists 2>&1)"; rc=$?
  if [ "$want" = 0 ] && [ "$rc" != 0 ]; then ok=0; why+=" exit"; fi; if [ "$want" != 0 ] && [ "$rc" = 0 ]; then ok=0; why+=" exit"; fi
  got="$(sed -n 's/^exists=//p' "$W/fout" | paste -sd ' ' -)"
  [ "$got" = "${ex/none/}" ] || { ok=0; why+=" exists"; }
  n="$(printf '%s\n' "$out" | grep -c 'no candidate')"
  if [ "$ex" = false ]; then
    { [ "$n" = 1 ] && printf '%s\n' "$out" | grep -qxF -- "$note"; } || { ok=0; why+=" notice"; }
    grep -qF "No candidate at $SHA: " "$W/esum" || { ok=0; why+=" summary"; }
  elif [ "$n" != 0 ]; then ok=0; why+=" notice"; fi
  [ "$(cat "$STUB_LOG")" = "$query" ] || { ok=0; why+=" query"; }
  if [ -n "$msg" ] && ! { printf '%s\n' "$out"; cat "$W/fout" "$W/esum"; } | grep -Eq -- "$msg"; then ok=0; why+=" message"; fi
  if [ "$ok" = 1 ]; then pass=$((pass+1)); echo "PASS $name rc=$rc exists=${got:-none}"; else failn=$((failn+1)); echo "FAIL $name rc=$rc exists=${got:-none}, wrong:$why"; printf '%s\n' "$out" | head -4 | sed 's/^/    | /'; sed 's/^/    | query: /' "$STUB_LOG"; fi
}
# erun <id> <sha> <event> <branch> <status> <conclusion, or null> [<path>]; page <total_count> <run>...
erun() { local c=null; [ "$6" = null ] || c="\"$6\""; printf '{"id":%s,"head_sha":"%s","event":"%s","head_branch":"%s","status":"%s","conclusion":%s,"path":"%s","html_url":"u%s"}' "$1" "$2" "$3" "$4" "$5" "$c" "${7:-.github/workflows/sami-build.yml}" "$1"; }
page() { local n="$1" IFS=,; shift; printf '{"total_count":%s,"workflow_runs":[%s]}' "$n" "$*"; }
ZERO=0000000000000000000000000000000000000000
ecase E0-no-run-nothing-to-publish 0 false "^::notice::no candidate at $SHA: nothing to publish\$" "$(page 0)"
ecase E1-red-run 0 true '^  u7: completed, failure$' "$(page 1 "$(erun 7 "$SHA" push release-candidate completed failure)")"
ecase E2-cancelled-run 0 true '^  u7: completed, cancelled$' "$(page 1 "$(erun 7 "$SHA" push release-candidate completed cancelled)")"
ecase E3-in-progress-run 0 true '^  u7: in_progress, no conclusion yet$' "$(page 1 "$(erun 7 "$SHA" push release-candidate in_progress null)")"
ecase E4-queued-run 0 true '^  u7: queued, no conclusion yet$' "$(page 1 "$(erun 7 "$SHA" push release-candidate queued null)")"
ecase E5-green-run 0 true '^- \[7\]\(u7\): completed, success$' "$(page 1 "$(erun 7 "$SHA" push release-candidate completed success)")"
ecase E6-runs-only-on-another-branch 0 false '' "$(page 2 "$(erun 7 "$SHA" push sami completed success)" "$(erun 8 "$SHA" push main in_progress null)")"
ecase E7-only-a-dispatch 0 false '' "$(page 1 "$(erun 7 "$SHA" workflow_dispatch release-candidate completed success)")"
ecase E8-only-another-commit 0 false '' "$(page 1 "$(erun 7 "$ZERO" push release-candidate completed failure)")"
ecase E9-only-another-workflow 0 false '' "$(page 1 "$(erun 7 "$SHA" push release-candidate completed failure .github/workflows/sami-checks.yml)")"
ecase E10-red-run-beside-runs-elsewhere 0 true 'at [0-9a-f]{40}: 1; publish takes only a green one$' "$(page 3 "$(erun 6 "$SHA" push sami completed success)" "$(erun 7 "$SHA" push release-candidate completed failure)" "$(erun 8 "$SHA" workflow_dispatch release-candidate completed success)")"
ecase E11-page-short 1 none "^::error title=Release candidate::UNKNOWN: the query for sami-build runs of $CANDIDATE_BRANCH at $SHA returned 1 of 3 runs" "$(page 3 "$(erun 7 "$SHA" push release-candidate completed failure)")"
STUB_API_FAIL=1 ecase E12-query-fails 1 none "^::error title=Release candidate::the query for sami-build runs of $CANDIDATE_BRANCH at $SHA failed" '{}'
echo "release-candidate.sh harness: $pass passed, $failn failed"
