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
# value, or prints why not and returns 1: no yq v4; anything yq prints on
# stderr; a YAML merge key (<<) anywhere in the workflow, named by its path
# (what it merges depends on yq's merge precedence, which yq warns about); any
# node under jobs.publish, keys included, that is not in default style with a
# standard tag (!!map, !!seq, !!str, !!int, !!float, !!bool, !!null): quoted,
# a block scalar, folded, flow, an explicit or custom tag, an alias (the
# release owner's rule); no publish job; no env mapping; the document or jobs
# in flow style; no declaration there; a step's env that sets RELEASE_TARGETS
# or is not a mapping (a step's env overrides the job's); a value that is not
# a string, or not target names. One node is exempt, as today's workflow has
# it: the body input of the sami-release step, a literal block (the release
# notes), and only as a literal !!str there. yq collects whole step objects
# and jq names them: yq 4.44.3 turns an empty selection into ["a step"] when
# a name fallback is applied inside it.
yq_read() { # <expression> <file>: yq's JSON answer; a failure or any stderr is printed and returns 1
  local err out rc
  err="$(mktemp)"
  out="$(yq -o=json -I=0 "$1" "$2" 2>"$err")"; rc=$?
  if [ "$rc" != 0 ]; then echo "yq cannot read it: $(tr -s '\n' ' ' <"$err")"; rm -f -- "$err"; return 1; fi
  if [ -s "$err" ]; then echo "yq warned while reading it: $(tr -s '\n' ' ' <"$err")"; rm -f -- "$err"; return 1; fi
  rm -f -- "$err"; printf '%s\n' "$out"
}
publish_targets() {
  local ver out
  [ -f "$1" ] || { echo "no workflow at [$1]"; return 1; }
  ver="$(yq --version 2>&1)" || { echo "this check reads the workflow with yq (mikefarah's yq v4), and there is none on PATH"; return 1; }
  case "$ver" in *mikefarah*" version v4."*) ;; *) echo "the yq on PATH is not mikefarah's yq v4: [$ver]"; return 1 ;; esac
  out="$(yq_read '[.. | select(key == "<<") | path | join(".")]' "$1")" || { printf '%s\n' "$out"; return 1; }
  [ "$out" = '[]' ] || { echo "the workflow has a YAML merge key (<<) at $(jq -r 'join(", ")' <<<"$out" 2>&1), which this check refuses: what it merges depends on yq's merge precedence"; return 1; }
  out="$(yq_read '{
      "exempt": [(.jobs.publish.steps // [])[] | select(.uses != null) | select(.uses | test("^sjawhar/\\.github/\\.github/actions/sami-release@")) | .with.body | path | join(".")],
      "nodes": [.jobs.publish | ... | {"at": (path | join(".")), "style": style, "tag": tag, "kind": kind}]
    }' "$1")" || { printf '%s\n' "$out"; return 1; }
  out="$(jq -r '
    .exempt as $ex |
    [.nodes[] | select(.style != "" or (.tag | test("^!!(map|seq|str|int|float|bool|null)$") | not))
     | select((.at as $at | ($ex | index($at)) != null and .kind == "scalar" and .style == "literal" and .tag == "!!str") | not)
     | "\(.at) (\(.kind), style \(if .style == "" then "default" else .style end), tag \(if .tag == "" then "none" else .tag end))"]
    | join("; ")' <<<"$out" 2>&1)" || { echo "jq cannot read what yq printed: $out"; return 1; }
  [ -z "$out" ] || { echo "the publish job has nodes not in default style with a standard tag, which this check refuses: $out"; return 1; }
  out="$(yq_read 'explode(.) | .jobs.publish as $p | {
      "job": ($p | tag), "env": ($p.env | tag),
      "flow": [{"at": "the document", "style": (. | style)}, {"at": "jobs", "style": (.jobs | style)}],
      "tag": ($p.env.RELEASE_TARGETS | tag), "value": $p.env.RELEASE_TARGETS,
      "sets": [($p.steps // [])[] | select((.env | tag) == "!!map") | select(.env | has("RELEASE_TARGETS"))],
      "opaque": [($p.steps // [])[] | select(has("env")) | select((.env | tag) != "!!map")]
    }' "$1")" || { printf '%s\n' "$out"; return 1; }
  out="$(jq -r '
    def names: map(.name // .id // .uses // "a step") | join("; ");
    [.flow[] | select(.style == "flow") | .at] as $flow |
    if .job != "!!map" then "the workflow has no publish job"
    elif .env != "!!map" then "the publish job has no env mapping (its env is \(.env))"
    elif ($flow | length) > 0 then "flow style at \($flow | join(", ")): this check takes the workflow down to the publish env only as block mappings"
    elif .tag == "!!null" then "the publish job env mapping does not declare RELEASE_TARGETS, or declares it empty"
    elif (.sets | length) > 0 then "a step of the publish job sets RELEASE_TARGETS in its own env, which overrides the job env: \(.sets | names)"
    elif (.opaque | length) > 0 then "a step of the publish job has an env that is not a mapping, so it could set RELEASE_TARGETS: \(.opaque | names)"
    elif .tag != "!!str" then "the publish job RELEASE_TARGETS is not a string (tag \(.tag))"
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
# it is (it passes, its release body exempt); moved to the job's outputs (T1)
# or to the verify step's env (T2), where the verify step does not get it from
# the job's env; a second declaration in a step's env (T3); none (T4); a step
# env from an expression (T8); a merge key (T11); a warning on yq's stderr
# (T12). The release owner's rule, every node under jobs.publish in default
# style with a standard tag, refuses each non-default form: a double-quoted
# value (T5), the line inside another variable's multi-line quoted value (T6)
# or literal block (T7), the publish env (T9) or job (T10) in flow style, a
# single-quoted value (T13), a folded value (T14), an explicit !!str tag
# (T15), a custom tag (T16), an alias (T17), a quoted key (T18); and its one
# exemption is that node alone: the release body folded (T19), another input
# of that step as a literal block (T20), and the literal body under a step
# that is not sami-release (T21) are refused.
# Each mutation is checked to have made the change it names before its
# verdict counts: the mutated file differs from the workflow, a yq expression
# about it is true, and (for T6, T7, T9) a line of it reads as the text the
# case is about. A mutation that matched nothing fails its case as UNKNOWN,
# so a workflow written another way cannot turn a case into a pass by
# accident. Structural mutations are made with yq, so they hold whatever the
# workflow's layout; the text ones (T6, T7, T11, T14 to T18) with sed that
# takes the declaration at any indentation.
tcase() { # name want(0|1) msg-regex none|yq|sed [script yq-check [text-ERE]]
  local name="$1" want="$2" msg="$3" kind="$4" script="${5:-}" check="${6:-}" text="${7:-}" out rc ok=1 why=""
  case "$kind" in
  none) cp -- "$WF" "$W/wf.yml" ;;
  yq) yq "$script" "$WF" > "$W/wf.yml" 2>"$W/wf.err" || why="UNKNOWN: the yq mutation failed: $(cat "$W/wf.err")" ;;
  sed) sed -e "$script" "$WF" > "$W/wf.yml" || why="UNKNOWN: the sed mutation failed" ;;
  esac
  if [ -z "$why" ] && [ "$kind" != none ]; then
    if cmp -s -- "$WF" "$W/wf.yml"; then why="UNKNOWN: the mutation changed nothing"
    elif ! yq -e "$check" "$W/wf.yml" >/dev/null 2>&1; then why="UNKNOWN: the mutation did not make [$check] true"
    elif [ -n "$text" ] && ! grep -Eq -- "$text" "$W/wf.yml"; then why="UNKNOWN: the mutated workflow has no line /$text/"
    fi
  fi
  if [ -n "$why" ]; then failn=$((failn+1)); echo "FAIL $name $why"; return; fi
  out="$(publish_targets "$W/wf.yml")"; rc=$?
  if [ "$want" = 0 ] && [ "$rc" != 0 ]; then ok=0; fi; if [ "$want" != 0 ] && [ "$rc" = 0 ]; then ok=0; fi
  if [ -n "$msg" ] && ! printf '%s\n' "$out" | grep -Eq -- "$msg"; then ok=0; fi
  if [ "$ok" = 1 ]; then pass=$((pass+1)); echo "PASS $name rc=$rc"; else failn=$((failn+1)); echo "FAIL $name rc=$rc want=$want msg=/$msg/"; printf '%s\n' "$out" | sed 's/^/    | /'; fi
}
P='/^  publish:$/,/^  [A-Za-z_][A-Za-z0-9_-]*:$/'
V='"linux-x64 darwin-arm64 linux-arm64"'
NOENV='(.jobs.publish.env | has("RELEASE_TARGETS") | not)'
VSTEP='.jobs.publish.steps[] | select(.id == "verify")'
tcase T0-publish-env-declaration 0 '^linux-x64 darwin-arm64 linux-arm64$' none
tcase T1-declaration-moved-to-outputs 1 'does not declare RELEASE_TARGETS' yq \
  ".jobs.publish.outputs.RELEASE_TARGETS = $V | del(.jobs.publish.env.RELEASE_TARGETS)" \
  "$NOENV and .jobs.publish.outputs.RELEASE_TARGETS == $V"
tcase T2-declaration-moved-to-a-step-env 1 'does not declare RELEASE_TARGETS' yq \
  "($VSTEP | .env.RELEASE_TARGETS) = $V | del(.jobs.publish.env.RELEASE_TARGETS)" \
  "$NOENV and ([$VSTEP | .env.RELEASE_TARGETS] | length) == 1 and ([$VSTEP | .env.RELEASE_TARGETS] | .[0]) == $V"
tcase T3-second-declaration-in-a-step-env 1 "a step of the publish job sets RELEASE_TARGETS in its own env, which overrides the job env: Check the archives and notes against the candidate run's attestations" yq \
  "($VSTEP | .env.RELEASE_TARGETS) = \"linux-x64\"" \
  ".jobs.publish.env.RELEASE_TARGETS == $V and ([$VSTEP | .env.RELEASE_TARGETS] | length) == 1 and ([$VSTEP | .env.RELEASE_TARGETS] | .[0]) == \"linux-x64\""
tcase T4-declaration-missing 1 'does not declare RELEASE_TARGETS' yq \
  'del(.jobs.publish.env.RELEASE_TARGETS)' "$NOENV and (.jobs.publish.env | length) > 0"
tcase T5-quoted-value 1 'not in default style with a standard tag, which this check refuses: jobs\.publish\.env\.RELEASE_TARGETS \(scalar, style double, tag !!str\)$' yq \
  '.jobs.publish.env.RELEASE_TARGETS style="double"' "(.jobs.publish.env.RELEASE_TARGETS | style) == \"double\" and .jobs.publish.env.RELEASE_TARGETS == $V"
tcase T6-declaration-inside-another-quoted-value 1 'refuses: jobs\.publish\.env\.PUBLISH_DESCRIPTION \(scalar, style double, tag !!str\)$' sed \
  "$P"'{s/^\( *\)RELEASE_TARGETS: \(.*\)$/\1PUBLISH_DESCRIPTION: "the release\n\1RELEASE_TARGETS: \2\n\1  is described here"/;}' \
  "$NOENV and (.jobs.publish.env.PUBLISH_DESCRIPTION | style) == \"double\" and (.jobs.publish.env.PUBLISH_DESCRIPTION | test(\"RELEASE_TARGETS: linux-x64 darwin-arm64 linux-arm64\"))" \
  '^ +RELEASE_TARGETS: linux-x64 darwin-arm64 linux-arm64$'
tcase T7-declaration-inside-a-literal-block 1 'refuses: jobs\.publish\.env\.PUBLISH_DESCRIPTION \(scalar, style literal, tag !!str\)$' sed \
  "$P"'{s/^\( *\)RELEASE_TARGETS: \(.*\)$/\1PUBLISH_DESCRIPTION: |\n\1  RELEASE_TARGETS: \2/;}' \
  "$NOENV and (.jobs.publish.env.PUBLISH_DESCRIPTION | style) == \"literal\" and (.jobs.publish.env.PUBLISH_DESCRIPTION | test(\"^RELEASE_TARGETS: linux-x64 darwin-arm64 linux-arm64\"))" \
  '^ +RELEASE_TARGETS: linux-x64 darwin-arm64 linux-arm64$'
tcase T8-a-step-env-from-an-expression 1 'has an env that is not a mapping, so it could set RELEASE_TARGETS: Find the candidate run' yq \
  '(.jobs.publish.steps[] | select(.id == "candidate") | .env) = "${{ fromJSON(vars.PUBLISH_ENV) }}"' \
  '([.jobs.publish.steps[] | select(.id == "candidate") | .env] | length) == 1 and ([.jobs.publish.steps[] | select(.id == "candidate") | .env | tag] | .[0]) == "!!str"'
tcase T9-publish-env-in-flow-style 1 'refuses: jobs\.publish\.env \(map, style flow, tag !!map\)' yq \
  '.jobs.publish.env style="flow"' "(.jobs.publish.env | style) == \"flow\" and .jobs.publish.env.RELEASE_TARGETS == $V" \
  '^    env: \{'
tcase T10-publish-job-in-flow-style 1 'refuses: jobs\.publish \(map, style flow, tag !!map\);.* jobs\.publish\.env \(map, style flow, tag !!map\)' yq \
  '.jobs.publish style="flow"' "(.jobs.publish | style) == \"flow\" and .jobs.publish.env.RELEASE_TARGETS == $V"
tcase T11-merge-key 1 'has a YAML merge key \(<<\) at jobs\.publish\.env\.<<, which this check refuses' sed \
  '1s/^name: .*$/x-publish-env: \&publish_env\n  RELEASE_TARGETS: linux-x64 darwin-arm64 linux-arm64\n&/;'"$P"'{s/^\( *\)RELEASE_TARGETS: .*$/\1<<: *publish_env/;}' \
  '[.. | select(key == "<<")] | length == 1'
RS='.jobs.publish.steps[] | select(.uses != null) | select(.uses | test("^sjawhar/\\.github/\\.github/actions/sami-release@"))'
tcase T13-single-quoted-value 1 'refuses: jobs\.publish\.env\.RELEASE_TARGETS \(scalar, style single, tag !!str\)$' yq \
  '.jobs.publish.env.RELEASE_TARGETS style="single"' "(.jobs.publish.env.RELEASE_TARGETS | style) == \"single\" and .jobs.publish.env.RELEASE_TARGETS == $V"
tcase T14-folded-value 1 'refuses: jobs\.publish\.env\.PUBLISH_NOTE \(scalar, style folded, tag !!str\)$' sed \
  "$P"'{s/^\( *\)RELEASE_TARGETS: \(.*\)$/&\n\1PUBLISH_NOTE: >\n\1  a folded note/;}' \
  "(.jobs.publish.env.PUBLISH_NOTE | style) == \"folded\" and .jobs.publish.env.RELEASE_TARGETS == $V"
tcase T15-explicit-str-tag 1 'refuses: jobs\.publish\.env\.RELEASE_TARGETS \(scalar, style tagged, tag !!str\)$' sed \
  "$P"'{s/^\( *\)RELEASE_TARGETS: \(.*\)$/\1RELEASE_TARGETS: !!str \2/;}' \
  "(.jobs.publish.env.RELEASE_TARGETS | style) == \"tagged\" and .jobs.publish.env.RELEASE_TARGETS == $V"
tcase T16-custom-tag 1 'refuses: jobs\.publish\.env\.PUBLISH_NOTE \(scalar, style tagged, tag !note\)$' sed \
  "$P"'{s/^\( *\)RELEASE_TARGETS: \(.*\)$/&\n\1PUBLISH_NOTE: !note a note/;}' \
  "(.jobs.publish.env.PUBLISH_NOTE | tag) == \"!note\" and .jobs.publish.env.RELEASE_TARGETS == $V"
tcase T17-alias 1 'refuses: jobs\.publish\.env\.RELEASE_TARGETS \(alias, style default, tag none\)$' sed \
  '1s/^name: .*$/x-targets: \&targets linux-x64 darwin-arm64 linux-arm64\n&/;'"$P"'{s/^\( *\)RELEASE_TARGETS: .*$/\1RELEASE_TARGETS: *targets/;}' \
  '[.jobs.publish.env | ... | select(kind == "alias")] | length == 1'
tcase T18-quoted-key 1 'refuses: jobs\.publish\.env\.GH_TOKEN \(scalar, style double, tag !!str\)$' sed \
  "$P"'{s/^\( *\)GH_TOKEN: /\1"GH_TOKEN": /;}' \
  '([.jobs.publish | ... | select(style == "double")] | length) == 1 and (.jobs.publish.env | has("GH_TOKEN"))'
tcase T19-release-body-folded 1 'refuses: jobs\.publish\.steps\.[0-9]+\.with\.body \(scalar, style folded, tag !!str\)$' yq \
  "($RS | .with.body) style=\"folded\"" "([$RS | .with.body | style] | .[0]) == \"folded\""
tcase T20-literal-in-another-input 1 'refuses: jobs\.publish\.steps\.[0-9]+\.with\.files \(scalar, style literal, tag !!str\)$' yq \
  "($RS | .with.files) style=\"literal\"" "([$RS | .with.files | style] | .[0]) == \"literal\" and ([$RS | .with.body | style] | .[0]) == \"literal\""
tcase T21-literal-body-of-another-action 1 'refuses: jobs\.publish\.steps\.[0-9]+\.with\.body \(scalar, style literal, tag !!str\)$' yq \
  "($RS | .uses) = \"example/release-action@v1\"" \
  "([$RS] | length) == 0 and ([.jobs.publish.steps[] | select(.uses == \"example/release-action@v1\") | .with.body | style] | .[0]) == \"literal\""
# T12: a yq that prints a warning on stderr beside a good answer is refused,
# with the warning, not read as the answer.
REAL_YQ="$(command -v yq)"; mkdir -p "$W/warnbin"
printf '#!/usr/bin/env bash\n"%s" "$@"; rc=$?\n[ "$1" = --version ] || echo "level=WARN msg=a stand-in warning" >&2\nexit "$rc"\n' "$REAL_YQ" > "$W/warnbin/yq"; chmod +x "$W/warnbin/yq"
out="$(PATH="$W/warnbin:$PATH" publish_targets "$WF")"; rc=$?
if [ "$rc" != 0 ] && printf '%s\n' "$out" | grep -q '^yq warned while reading it: level=WARN msg=a stand-in warning'; then pass=$((pass+1)); echo "PASS T12-yq-warning-refused"; else failn=$((failn+1)); echo "FAIL T12-yq-warning-refused rc=$rc"; printf '%s\n' "$out" | sed 's/^/    | /'; fi
echo "release-candidate.sh harness: $pass passed, $failn failed"
