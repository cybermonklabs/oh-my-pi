#!/bin/sh
# Usage: sh chain.sh <expected fork commit>
# Runs, one step at a time, the negative controls of c-legion-readers (v30) on real stops of s5 and s1, then the final
# s5 and s1 runs, on the fork tree $FORK at <expected fork commit> and the Legion tree $LEGION (an absolute path) at
# $LEGION_COMMIT, or, where that is unset, at the commit it is on when the chain first starts. It refuses to start
# unless both trees are clean at those commits and the Legion tree has its dependencies installed.
# Each step appends one line to $CHAIN_OUT/results.txt; a step that misses its expectation appends a FAIL line, prints
# `STOP <label>: <why>` and ends the chain. A later start skips each step whose last line is ok, so the chain goes on
# from the step that stopped; CHAIN_FROM=<label> runs every step from that label again.
# Before each s1 step that peaks near 6 GiB it prints `ANNOUNCE s1 build <label>: ...` and waits until
# $CHAIN_OUT/go-s1-<label> is touched after that line. With CHAIN_S1_GO=<absolute file>, an s1 step also goes on as soon
# as that file was touched after this start of the chain, its ANNOUNCE line then also in results.txt: the parent
# announces the whole s1 sequence once, then touches the file.
# CHAIN_DRY=1 prints each step's commands and runs nothing. CHAIN_SESSIONS=s5 runs only s5's steps and leaves each s1
# step, and the evidence over both sessions' builds, unrecorded: a later start in the same CHAIN_OUT without it skips
# what this one recorded and runs the rest.
# Optional: FORK, LEGION, LEGION_COMMIT, CHAIN_OUT (default: this directory), CHAIN_FROM, CHAIN_SESSIONS, and the
# prepare-control.sh copy numbers COPY_PHASE (31), COPY_ANSWERS (32), COPY_FORK (33), all fixed at the first start.
set -f
umask 077
expected=${1:-}
case "$expected" in
'' | *[!0-9a-f]*) printf '%s\n' 'usage: sh chain.sh <expected fork commit, 40 hex digits>' >&2; exit 2 ;;
esac
[ "${#expected}" -eq 40 ] || { printf '%s\n' 'the expected fork commit must be 40 hex digits' >&2; exit 2; }
here=$(CDPATH= cd -- "$(dirname -- "$0")" && pwd) || exit 2
fork=${FORK:-/legion/scratch/tmp/fork/oh-my-pi-fix2}
legion=${LEGION:-/legion/workspaces/cybermonklabs/legion/infra-7923}
out=${CHAIN_OUT:-$here}
dry=${CHAIN_DRY:-0}
harness=$fork/packages/coding-agent/test/session/resume-replay
results=$out/results.txt
# No pod setting reaches a step: each starts from this PATH and the chain's own home and temporary directories.
safe_path=/usr/local/bin:/usr/bin:/bin
lock=/legion/scratch/tmp/infra-7923-build.lock
runs=/legion/scratch/tmp/replay-runs
stack=/legion/scratch/tmp/replay-stack-bin
pgbin=/usr/lib/postgresql/18/bin
# The stops each control runs on. The held stop is the only stop each session's build names held-position-before-cut
# (stop-selection.ts:95-99), which hindsight-stream-from-zero, stretch-window-twice and append-stretch-undescribed need,
# and a comparison stop, which every other switch and proof control needs. Stop 2 is eligible and compares no full way,
# so the scratch-copy controls' whole read there loads only about 25 MB (s5) or 33 MB (s1); its Hindsight scope holds a
# position: at s1's stop 1 it holds none, where Hindsight reads the session whole, and verdict.ts:1709 needs a baseline
# stop that reads nothing whole.
s5_held=63
s5_elig=2
s1_held=132
s1_elig=2
# prefix-fetch-discard and prefetch-session-parts need only a comparison stop, and each makes a read of its stop's whole
# prefix: every memory read fetches it from byte 0, or the open walk reads it all at once. At s5's held stop (590.7 MB)
# the first delayed the claim's heartbeat past its validity, and the writer lease lapsed; the second passed 6000 MiB in
# 35 s. Both run at s5's smallest comparison stop (115.8 MB), which s5's baseline runs too, since a control needs a
# baseline receipt of its own stop (verdict.ts:1503).
s5_small=8
labels=' s5-build-head s1-build-head s5-baseline s1-baseline prep-c1 prep-c2 prep-c3 s5-c4 s5-c5 s5-c6 s5-c7 s5-c8 s5-c9 s5-c10 s5-proof s5-c11 s1-c11 s5-c1-build s5-c1 s1-c1-build s1-c1 s5-c2-build s5-c2 s1-c2-build s1-c2 s5-c3-build s1-c3-build c3-evidence s5-final-build s5-final s1-final-build s1-final '

refuse() {
	printf 'chain refused: %s\n' "$1" >&2
	exit 2
}
now() {
	date -u +%Y-%m-%dT%H:%M:%SZ
}

if [ -n "${CHAIN_FROM:-}" ]; then
	case "$labels" in *" $CHAIN_FROM "*) ;; *) refuse "CHAIN_FROM names no step: $CHAIN_FROM" ;; esac
fi
case "${CHAIN_SESSIONS:-}" in '' | s5) ;; *) refuse "CHAIN_SESSIONS must be empty or s5: $CHAIN_SESSIONS" ;; esac
s1_go=${CHAIN_S1_GO:-}
case "$s1_go" in '' | /*) ;; *) refuse "CHAIN_S1_GO must be an absolute path: $s1_go" ;; esac
case "$legion" in /*) ;; *) refuse "LEGION must be an absolute path: $legion" ;; esac
legion_expected=${LEGION_COMMIT:-}
case "$legion_expected" in *[!0-9a-f]*) refuse "LEGION_COMMIT must be 40 hex digits: $legion_expected" ;; esac
[ -z "$legion_expected" ] || [ "${#legion_expected}" -eq 40 ] || refuse "LEGION_COMMIT must be 40 hex digits: $legion_expected"
fork_head=$(git -C "$fork" rev-parse HEAD 2>/dev/null) || refuse "no Git tree at $fork"
[ "$fork_head" = "$expected" ] || refuse "fork HEAD is $fork_head, not $expected"
[ -z "$(git -C "$fork" status --porcelain)" ] || refuse "the fork tree $fork has changes"
legion_head=$(git -C "$legion" rev-parse HEAD 2>/dev/null) || refuse "no Git tree at $legion"
[ -z "$legion_expected" ] || [ "$legion_head" = "$legion_expected" ] ||
	refuse "Legion HEAD is $legion_head, not $legion_expected"
[ -z "$(git -C "$legion" status --porcelain)" ] || refuse "the Legion tree $legion has changes"
# The plugins load their packages from the checkout's own install, which a new worktree has only after `bun install`;
# prepare-control.sh links and copies those same directories into each scratch copy.
for modules in node_modules packages/pi-envoy/node_modules packages/pi-legion/node_modules; do
	[ -d "$legion/$modules" ] || refuse "the Legion tree $legion has no $modules: install its dependencies first"
done
# prepare-control.sh applies these patches only after the builds and baselines, hours in, and the replay's check
# (controls.ts controlPatchCheck) takes a hunk only at its own line numbers, where `git apply --check` also takes it at
# an offset: a Legion head they no longer fit exactly is refused here instead, with the replay's own apply.
for control in legion-phase-stall-removed envoy-answers-removed; do
	(cd "$harness" && bun -e '
const fs = await import("node:fs/promises"); const os = await import("node:os"); const path = await import("node:path");
const vcs = await import("@oh-my-pi/pi-natives/vcs");
const [dir, base, patch] = process.argv.slice(1);
const scratch = await fs.mkdtemp(path.join(os.tmpdir(), "chain-patch-"));
try {
	const repo = vcs.git(dir);
	const index = path.join(scratch, "index");
	await repo.readTree(base, index);
	await repo.applyPatch(await Bun.file(patch).text(), { cached: true, indexPath: index });
} finally {
	await fs.rm(scratch, { recursive: true, force: true });
}' "$legion" "$legion_head" "$harness/controls/$control.patch") >/dev/null 2>&1 ||
		refuse "controls/$control.patch does not apply to the Legion tree $legion at $legion_head at its own line numbers"
done

# A later start must run the same trees and copies as the steps already recorded.
recall() {
	if [ -e "$out/state/$1" ]; then
		recorded=$(cat "$out/state/$1")
		[ -z "$2" ] || [ "$2" = "$recorded" ] || return 1
		printf '%s' "$recorded"
	else
		[ "$dry" = 1 ] || printf '%s\n' "${2:-$3}" >"$out/state/$1"
		printf '%s' "${2:-$3}"
	fi
}
[ "$dry" = 1 ] || mkdir -p "$out/state" "$out/steps" "$out/logs" "$out/stamps" "$out/home" "$out/tmp" || exit 2
# A go file touched before this start does not count: it may be an earlier start's.
[ "$dry" = 1 ] || : >"$out/stamps/chain-start" || exit 2
fork_commit=$(recall fork-commit "$expected" '') || refuse "$out holds steps of another fork commit; use another CHAIN_OUT"
recall fork-tree "$fork" '' >/dev/null || refuse "$out holds steps of another fork tree"
legion_commit=$(recall legion-commit "$legion_head" '') || refuse "$out holds steps of Legion commit $(cat "$out/state/legion-commit"), not $legion_head"
recall legion-tree "$legion" '' >/dev/null || refuse "$out holds steps of another Legion tree"
copy_phase=$(recall copy-phase "${COPY_PHASE:-}" 31) || refuse "COPY_PHASE differs from the recorded copy"
copy_answers=$(recall copy-answers "${COPY_ANSWERS:-}" 32) || refuse "COPY_ANSWERS differs from the recorded copy"
copy_fork=$(recall copy-fork "${COPY_FORK:-}" 33) || refuse "COPY_FORK differs from the recorded copy"
copy1=/legion/scratch/tmp/controls-legion-$copy_phase
copy2=/legion/scratch/tmp/controls-legion-$copy_answers
copy3=/legion/scratch/tmp/controls-fork-$copy_fork
rerun="sh $here/chain.sh $fork_commit"
[ -z "$s1_go" ] || rerun="CHAIN_S1_GO=$s1_go $rerun"
[ -z "$legion_expected" ] || rerun="LEGION_COMMIT=$legion_expected $rerun"
[ -z "${LEGION:-}" ] || rerun="LEGION=$legion $rerun"
[ -z "${FORK:-}" ] || rerun="FORK=$fork $rerun"
[ "$out" = "$here" ] || rerun="CHAIN_OUT=$out $rerun"

use_session() {
	session=$1
	case "$1" in
	s5 | s1)
		input=$runs/$1-dev/inputs/input.json
		export_file=$runs/$1-dev/inputs/session.jsonl
		root=$(jq -r '.runDir' "$input") || refuse "cannot read $input"
		manifest=$root/work/session.jsonl.manifest.json
		# s1's build peaked at 5503 and 5507 MiB in two measured runs and passed 6000 in a third, so it gets more room.
		if [ "$1" = s1 ]; then rss_limit=7000; else rss_limit=6000; fi
		;;
	*)
		input=
		export_file=
		root=-
		manifest=
		rss_limit=-
		;;
	esac
}

fail() {
	if [ "$status" = ok ]; then
		status=FAIL
		why=$1
	fi
}

fresh() {
	[ -e "$1" ] && [ -n "$(find "$1" -prune -newer "$stamp")" ]
}

last_ok() {
	case "$(grep "^$1 result=" "$results" 2>/dev/null | tail -n 1)" in
	*" result=ok "*) return 0 ;;
	esac
	return 1
}

trees_ok() {
	[ "$(git -C "$fork" rev-parse HEAD 2>/dev/null)" = "$fork_commit" ] && [ -z "$(git -C "$fork" status --porcelain)" ] ||
		{ fail "the fork tree is no longer clean at $fork_commit"; return 1; }
	[ "$(git -C "$legion" rev-parse HEAD 2>/dev/null)" = "$legion_commit" ] && [ -z "$(git -C "$legion" status --porcelain)" ] ||
		{ fail "the Legion tree is no longer clean at $legion_commit"; return 1; }
}

# invoke <stdout file> <stderr file> <command...>
invoke() {
	o=$1
	e=$2
	shift 2
	if [ "$dry" = 1 ]; then
		printf '    %s\n' "$*"
		return 0
	fi
	if [ "$o" = "$e" ]; then "$@" >"$o" 2>&1; else "$@" >"$o" 2>"$e"; fi
}

# replay <run.sh> <build|resume> <legion root> <control> <baseline file> <stops>
replay() {
	invoke "$out/logs/$label.log" "$out/logs/$label.log" env -i PATH="$safe_path" HOME="$out/home" TMPDIR="$out/tmp" LANG=C.UTF-8 \
		OMP_TEST_REPLAY_LOCK="$lock" OMP_TEST_REPLAY_RUNS="$runs" OMP_TEST_REPLAY_INPUT="$input" \
		OMP_TEST_RESUME_EXTENSIONS="$3/packages/pi-envoy/extensions/envoy.ts:$3/packages/pi-legion/extensions/legion.ts" \
		OMP_TEST_REPLAY_LEGION_ROOT="$3" OMP_TEST_REPLAY_STACK_BIN="$stack" OMP_TEST_REPLAY_PG_BIN="$pgbin" \
		OMP_TEST_REPLAY_TIMEOUT_S=14400 OMP_TEST_REPLAY_RSS_LIMIT_MIB="$rss_limit" \
		OMP_TEST_REPLAY_CONTROL="$4" OMP_TEST_REPLAY_CONTROL_BASELINE="$5" OMP_TEST_REPLAY_ONLY_STOPS="$6" \
		sh "$1" "$export_file" "$2"
}

# The run directory's working copy is the one build `$1` wrote: a later build overwrites it, and a build stopped at a
# left-out record rewrites the copy but leaves the earlier manifest in place.
dep_ok() {
	want=$(jq -r '.manifestDigest // empty' "$out/steps/$1/build-receipt.json" 2>/dev/null)
	have=$(sha256sum <"$manifest" 2>/dev/null | cut -d ' ' -f 1)
	[ -n "$want" ] && [ "$want" = "$have" ] &&
		[ "$(stat -c '%s %y' "$root/work/session.jsonl" 2>/dev/null)" = "$(cat "$out/steps/$1/work-stat" 2>/dev/null)" ] ||
		{ fail "the working copy in $root is not the one $1 built; rerun with CHAIN_FROM=$1"; return 1; }
}

# keep_run <stop>...: this run's verdict, its saved input (report.sh works the verdict out again from it), generated
# receipt and stop receipts, which the next run overwrites.
keep_run() {
	cp -- "$root/verdict.json" "$stepdir/verdict.json"
	for kept in "$root/replay-input.json" "$root/generated-receipt.json"; do
		if fresh "$kept"; then cp -- "$kept" "$stepdir/"; fi
	done
	for k; do
		for kept in "$root/receipt-$k.json" "$root/compaction-proofs-$k.json"; do
			if fresh "$kept"; then cp -- "$kept" "$stepdir/"; fi
		done
	done
}

# summarize <stop>...: the verdict's codes and control fields, and each stop receipt's codes, digests and counts only.
summarize() {
	verdict_summary=$(jq -c '{status, subset: .developmentSubset, eligible: .eligibleCompactions,
		wholeRead: .wholeReadCompactions,
		codes: ([.failures[].code] | group_by(.) | map({key: .[0], value: length}) | from_entries),
		control: (if .control then {name: .control.name, predicted: .control.predicted,
			predictedCount: .control.predictedCount, consequent: .control.consequent,
			other: [.control.other[].code], counted: .control.counted} else null end)}' "$root/verdict.json")
	receipt_summary=
	for k; do
		if fresh "$root/receipt-$k.json"; then
			receipt_summary="$receipt_summary${receipt_summary:+,}$(jq -c '{stop, failures: [.failures[].code],
				whole: .wholeSessionRead, compared, verified: .compactionVerified, streamed: .append.streamed,
				peakMiB: ([.report[]? | select(.kind == "append-reads")
					| {key: .way, value: (if .peakRssBytes then (.peakRssBytes / 1048576 | floor) else null end)}]
					| from_entries)}' "$root/receipt-$k.json")"
		fi
	done
	printf 'verdict=%s receipts=[%s]' "$verdict_summary" "$receipt_summary"
}

# do_build <run.sh> <legion root> <control> <head|copy|left-out> [<stop>:<held|eligible>]...
do_build() {
	runsh=$1
	lroot=$2
	control=$3
	expect=$4
	shift 4
	replay "$runsh" build "$lroot" "$control" "" ""
	code=$?
	[ "$dry" = 1 ] && return
	stat -c '%s %y' "$root/work/session.jsonl" >"$stepdir/work-stat" 2>/dev/null
	receipt=$root/build-receipt.json
	fresh "$receipt" || { fail "the build wrote no build-receipt.json (exit $code, $out/logs/$label.log)"; return; }
	cp -- "$receipt" "$stepdir/build-receipt.json"
	summary="receipt=$(jq -c '{control, writersGate, failure, records, readLimitDrops, manifestDigest, work: .work.sha256,
		trees: (.trees | map_values({commit, clean, control: (.control | if . then {name, patch, base} else null end)}))}' "$receipt")"
	if [ "$expect" = left-out ]; then
		jq -e --arg c "$control" --arg f "$fork_commit" --arg l "$legion_commit" '.control == $c and .writersGate == "skipped"
			and .failure == "record-left-out-states" and .manifestDigest == null and .records != null
			and .records.firstLeftOut == .records.compactions and (.records.leftOut | keys) == ["states"]
			and .trees.fork.clean and .trees.fork.control.name == $c and .trees.fork.control.patch == "verified"
			and .trees.fork.control.base == $f
			and .trees.legion.commit == $l and .trees.legion.clean and .trees.legion.control == null' "$receipt" >/dev/null ||
			fail "the control build did not skip the writers gate and stop at its first left-out record for states alone, on its verified commit (control-evidence.ts forkControlVerdict)"
		[ "$code" -ne 0 ] || fail "the control build finished; it must stop at its first left-out record"
		return
	fi
	[ "$code" -eq 0 ] || { fail "run.sh build exited $code ($out/logs/$label.log)"; return; }
	fresh "$manifest" || { fail "the build wrote no manifest"; return; }
	digest=$(sha256sum <"$manifest" | cut -d ' ' -f 1)
	jq -e --arg c "$control" --arg e "$expect" --arg m "$digest" --arg f "$fork_commit" --arg l "$legion_commit" '
		.failure == null and .manifestDigest == $m and .writersGate == "passed"
		and .records.records == .records.compactions and .records.idsDropped == 0 and (.records.leftOut | length) == 0
		and .records.unmarked == [] and .readLimitDrops == []
		and .trees.fork.commit == $f and .trees.fork.clean and .trees.fork.control == null and .trees.legion.clean
		and (if $e == "head" then .control == "" and .trees.legion.commit == $l and .trees.legion.control == null
			else .control == $c and .trees.legion.control.name == $c and .trees.legion.control.patch == "verified"
				and .trees.legion.control.base == $l end)' "$receipt" >/dev/null ||
		fail "the build receipt is not of a whole build on the expected trees"
	for need; do
		k=${need%%:*}
		jq -e --argjson k "$k" --arg w "${need#*:}" 'any(.stops[]; .k == $k and .eligible
			and ($w == "eligible" or (.comparison and (.selectionReasons | index("held-position-before-cut")) != null)))' \
			"$manifest" >/dev/null ||
			fail "stop $k is not ${need#*:} in this build's manifest $(jq -c '{comparison: .comparisonStops,
				held: [.stops[] | select(.selectionReasons | index("held-position-before-cut")) | .k]}' "$manifest"); set the stop in chain.sh (controls.ts stops; verdict.ts:1446-1456)"
	done
}

# do_prepare <control> <copy number> <legion|fork>
do_prepare() {
	if [ "$3" = fork ]; then want_root=/legion/scratch/tmp/controls-fork-$2; want_base=$fork_commit
	else want_root=/legion/scratch/tmp/controls-legion-$2; want_base=$legion_commit; fi
	invoke "$stepdir/prepare.txt" "$out/logs/$label.log" env -i PATH="$safe_path" HOME="$out/home" TMPDIR="$out/tmp" \
		LANG=C.UTF-8 OMP_TEST_REPLAY_LEGION_ROOT="$legion" sh "$harness/prepare-control.sh" "$1" "$2"
	code=$?
	[ "$dry" = 1 ] && return
	[ "$code" -eq 0 ] || { fail "prepare-control.sh exited $code: $(head -n 1 "$out/logs/$label.log")"; return; }
	field() { sed -n "s/^$1=//p" "$stepdir/prepare.txt"; }
	summary="copy=$(jq -n -c --arg c "$(field control)" --arg r "$(field root)" --arg b "$(field base)" \
		--arg k "$(field commit)" --arg p "$(field patch_sha256)" '{control: $c, root: $r, base: $b, commit: $k, patchSha256: $p}')"
	[ "$(field root)" = "$want_root" ] && [ "$(field base)" = "$want_base" ] ||
		fail "the copy is not $want_root on $want_base"
}

# do_baseline <build label>: the held and eligible stops with no control, kept as every control's switch-off run.
do_baseline() {
	[ "$dry" = 1 ] || dep_ok "$1" || return
	stops="$held,$elig${small:+,$small}"
	replay "$harness/run.sh" resume "$legion" "" "" "$stops"
	code=$?
	[ "$dry" = 1 ] && return
	fresh "$root/verdict.json" && fresh "$root/replay-input.json" ||
		{ fail "the run wrote no verdict.json and replay-input.json (exit $code, $out/logs/$label.log)"; return; }
	keep_run "$held" "$elig" $small
	summary=$(summarize "$held" "$elig" $small)
	# A development subset leaves every other eligible stop without a receipt, so its run exits 1 by design.
	jq -e --argjson s "[$stops]" '.developmentSubset == $s and .control == null
		and all(.failures[]; .code == "stop-receipt-missing")
		and (.failures | length) == .eligibleCompactions - ($s | length)' "$root/verdict.json" >/dev/null ||
		fail "the baseline's verdict holds a code other than stop-receipt-missing for the stops it left out"
	jq -e --argjson s "[$stops]" --argjson e "$elig" '([.receipts[].stop] | sort) == ($s | sort)
		and all(.receipts[]; .failures == [] and .run.control == "")
		and [.receipts[] | select(.stop == $e) | .wholeSessionRead] == [false]' "$root/replay-input.json" >/dev/null ||
		fail "a baseline stop failed a gate, or stop $elig read the session whole (verdict.ts:1492-1500, 1709)"
}

# do_control <control> <predicted code> <stop> <legion root> <build label> <baseline label>
do_control() {
	[ "$dry" = 1 ] || dep_ok "$5" || return
	baseline=$out/steps/$6/replay-input.json
	[ "$dry" = 1 ] || [ -s "$baseline" ] || { fail "no baseline at $baseline; rerun with CHAIN_FROM=$6"; return; }
	replay "$harness/run.sh" resume "$4" "$1" "$baseline" "$3"
	code=$?
	[ "$dry" = 1 ] && return
	fresh "$root/verdict.json" || { fail "the run wrote no verdict.json (exit $code, $out/logs/$label.log)"; return; }
	keep_run "$3"
	summary=$(summarize "$3")
	jq -e --arg c "$1" --arg p "$2" --argjson s "[$3]" '.developmentSubset == $s and .control.name == $c
		and .control.predicted == $p and .control.predictedCount > 0 and .control.other == []
		and .control.counted == true' "$root/verdict.json" >/dev/null ||
		fail "the control did not count: its predicted code is missing or another code fired (verdict.ts:1505-1506)"
	# A counted control's codes stay among its verdict's failures, so the verdict fails and run.sh's last step, report.sh,
	# exits 1. It prints its verdict row only after it worked the saved verdict out again (verdict.ts:1996-2008).
	[ "$code" -eq 1 ] && grep -q '"kind":"verdict","status":"fail"' "$out/logs/$label.log" ||
		fail "run.sh resume exited $code without report.sh's verdict row ($out/logs/$label.log)"
}

# do_final <build label>: every eligible stop with no control.
do_final() {
	[ "$dry" = 1 ] || dep_ok "$1" || return
	replay "$harness/run.sh" resume "$legion" "" "" ""
	code=$?
	[ "$dry" = 1 ] && return
	fresh "$root/verdict.json" || { fail "the run wrote no verdict.json (exit $code, $out/logs/$label.log)"; return; }
	keep_run
	summary=$(summarize)
	jq -e '.status == "pass" and .failures == [] and (has("developmentSubset") | not) and .control == null' \
		"$root/verdict.json" >/dev/null || fail "the final verdict did not pass"
	[ "$code" -eq 0 ] || fail "run.sh resume exited $code ($out/logs/$label.log)"
}

# do_evidence: the fork-commit control's verdict over its two builds and the two head builds it was made on.
do_evidence() {
	invoke "$stepdir/verdict.json" "$out/logs/$label.log" env -i PATH="$safe_path" HOME="$out/home" TMPDIR="$out/tmp" \
		LANG=C.UTF-8 OMP_TEST_REPLAY_CONTROL=memory-transcript-17195b0b \
		sh -c 'cd "$1" && shift && exec bun --no-env-file test/session/resume-replay/control-evidence.ts "$@"' sh \
		"$fork/packages/coding-agent" \
		--input "$runs/s5-dev/inputs/input.json" --input "$runs/s1-dev/inputs/input.json" \
		--receipt "$out/steps/s5-c3-build/build-receipt.json" --receipt "$out/steps/s1-c3-build/build-receipt.json" \
		--receipt "$out/steps/s5-build-head/build-receipt.json" --receipt "$out/steps/s1-build-head/build-receipt.json"
	code=$?
	[ "$dry" = 1 ] && return
	summary="verdict=$(jq -c '{name, predicted, predictedCount, consequent, firstIdsDropped, firstReadLimitDropped,
		other: [.other[] | "\(.code)\(.path // "")"], counted}' "$stepdir/verdict.json" 2>/dev/null)"
	jq -e '.name == "memory-transcript-17195b0b" and .predictedCount == 2 and .other == [] and .counted == true' \
		"$stepdir/verdict.json" >/dev/null 2>&1 || fail "the fork-commit control did not count over both sessions' builds"
	[ "$code" -eq 0 ] || fail "control-evidence.ts exited $code ($out/logs/$label.log)"
}

announce() {
	note=$out/stamps/announce-$label
	line="ANNOUNCE s1 build $label: $1; touch $out/go-s1-$label to start it"
	printf '%s\n' "$line"
	[ "$dry" = 1 ] && return
	: >"$note"
	printf '%s %s\n' "$(now)" "$line" >>"$out/chain.log"
	until [ -n "$(find "$out/go-s1-$label" -prune -newer "$note" 2>/dev/null)" ] ||
		{ [ -n "$s1_go" ] && [ -n "$(find "$s1_go" -prune -newer "$out/stamps/chain-start" 2>/dev/null)" ]; }; do
		sleep 20
	done
	if [ -n "$s1_go" ]; then
		printf '%s %s; went on at %s\n' "$label" "$line" "$(now)" >>"$results"
	fi
}

forcing=0
# run_step <label> <s5|s1|-> <announcement or -> <kind> <argument>...
run_step() {
	label=$1
	shift
	[ "$label" = "${CHAIN_FROM:-}" ] && forcing=1
	if [ "$dry" != 1 ] && [ "$forcing" = 0 ] && last_ok "$label"; then
		printf 'skip %s: recorded ok\n' "$label"
		return 0
	fi
	if [ "${CHAIN_SESSIONS:-}" = s5 ] && { [ "$1" = s1 ] || [ "$label" = c3-evidence ]; }; then
		printf 'leave %s: CHAIN_SESSIONS=s5\n' "$label"
		return 0
	fi
	use_session "$1"
	case "$1" in s5) held=$s5_held elig=$s5_elig small=$s5_small ;; s1) held=$s1_held elig=$s1_elig small= ;; esac
	[ "$2" = - ] || announce "$2"
	kind=$3
	shift 3
	printf '%s %s (%s)\n' "$(now)" "$label" "$kind"
	stepdir=$out/steps/$label
	stamp=$out/stamps/$label
	status=ok
	why=
	summary=-
	code=-
	start=$(now)
	if [ "$dry" = 1 ]; then
		"do_$kind" "$@"
		return 0
	fi
	mkdir -p "$stepdir"
	: >"$stamp"
	if trees_ok; then "do_$kind" "$@"; fi
	printf '%s result=%s exit=%s start=%s end=%s session=%s rss_limit_mib=%s run_dir=%s fork=%s legion=%s %s%s\n' \
		"$label" "$status" "$code" "$start" "$(now)" "$session" "$rss_limit" "$root" "$fork_commit" "$legion_commit" \
		"$summary" "${why:+ why=\"$why\"}" >>"$results"
	if [ "$status" != ok ]; then
		printf 'STOP %s: %s\nFix the cause, then run again: %s\n' "$label" "$why" "$rerun"
		exit 1
	fi
}

run=$harness/run.sh
run3=$copy3/packages/coding-agent/test/session/resume-replay/run.sh
heavy='(peak near 6 GiB)'

# The working copies at the head, and the switch-off runs every control's verdict compares with.
run_step s5-build-head s5 - build "$run" "$legion" '' head "$s5_held:held" "$s5_elig:eligible" "$s5_small:eligible"
run_step s1-build-head s1 "s1 build at the head $heavy" build "$run" "$legion" '' head "$s1_held:held" "$s1_elig:eligible"
run_step s5-baseline s5 - baseline s5-build-head
run_step s1-baseline s1 "s1 baseline of stops $s1_held and $s1_elig, with $s1_held's full way $heavy" baseline s1-build-head
run_step prep-c1 - - prepare legion-phase-stall-removed "$copy_phase" legion
run_step prep-c2 - - prepare envoy-answers-removed "$copy_answers" legion
run_step prep-c3 - - prepare memory-transcript-17195b0b "$copy_fork" fork

# The switch and proof controls run on the head's working copy, before a control build replaces it.
run_step s5-c4 s5 - control hindsight-stream-from-zero yielded-range-outside-permission "$s5_held" "$legion" s5-build-head s5-baseline
run_step s5-c5 s5 - control prefix-fetch-discard database-part-outside-permission "$s5_small" "$legion" s5-build-head s5-baseline
run_step s5-c6 s5 - control page-repeat database-part-repeated-in-call "$s5_held" "$legion" s5-build-head s5-baseline
run_step s5-c7 s5 - control range-from-zero database-part-outside-permission "$s5_held" "$legion" s5-build-head s5-baseline
run_step s5-c8 s5 - control stretch-window-twice database-stretch-part-repeated "$s5_held" "$legion" s5-build-head s5-baseline
run_step s5-c9 s5 - control walk-window-repeat open-walk-outside-terminal-window "$s5_held" "$legion" s5-build-head s5-baseline
run_step s5-c10 s5 - control prefetch-session-parts database-read-join-missing "$s5_small" "$legion" s5-build-head s5-baseline
run_step s5-proof s5 - control proof-stored-byte compaction-proof-recompute-mismatch "$s5_held" "$legion" s5-build-head s5-baseline
run_step s5-c11 s5 - control append-stretch-undescribed append-stretch-not-streamed "$s5_held" "$legion" s5-build-head s5-baseline
run_step s1-c11 s1 "s1 append-stretch-undescribed at stop $s1_held, its full way $heavy" control append-stretch-undescribed append-stretch-not-streamed "$s1_held" "$legion" s1-build-head s1-baseline

# A scratch-copy control's records are built under its own reducers, so each runs right after its own build.
run_step s5-c1-build s5 - build "$run" "$copy1" legion-phase-stall-removed copy "$s5_elig:eligible"
run_step s5-c1 s5 - control legion-phase-stall-removed whole-read-rate "$s5_elig" "$copy1" s5-c1-build s5-baseline
run_step s1-c1-build s1 "s1 build under legion-phase-stall-removed $heavy" build "$run" "$copy1" legion-phase-stall-removed copy "$s1_elig:eligible"
run_step s1-c1 s1 - control legion-phase-stall-removed whole-read-rate "$s1_elig" "$copy1" s1-c1-build s1-baseline
run_step s5-c2-build s5 - build "$run" "$copy2" envoy-answers-removed copy "$s5_elig:eligible"
run_step s5-c2 s5 - control envoy-answers-removed whole-read-rate "$s5_elig" "$copy2" s5-c2-build s5-baseline
run_step s1-c2-build s1 "s1 build under envoy-answers-removed $heavy" build "$run" "$copy2" envoy-answers-removed copy "$s1_elig:eligible"
run_step s1-c2 s1 - control envoy-answers-removed whole-read-rate "$s1_elig" "$copy2" s1-c2-build s1-baseline
run_step s5-c3-build s5 - build "$run3" "$legion" memory-transcript-17195b0b left-out
run_step s1-c3-build s1 "s1 build under memory-transcript-17195b0b $heavy" build "$run3" "$legion" memory-transcript-17195b0b left-out
run_step c3-evidence - - evidence

# The final runs: a fresh build and every eligible stop, no control, no subset, no diagnose switch.
run_step s5-final-build s5 - build "$run" "$legion" '' head
run_step s5-final s5 - final s5-final-build
run_step s1-final-build s1 "s1 final build $heavy" build "$run" "$legion" '' head
run_step s1-final s1 "s1 final run of every stop, full ways at its ten comparison stops $heavy" final s1-final-build
if [ "$dry" = 1 ]; then printf '%s\n' 'dry run: nothing ran'; else printf 'chain complete: %s\n' "$results"; fi
