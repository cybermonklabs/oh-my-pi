#!/bin/sh
# Usage: report.sh <results dir>
#
# Prints, from a saved run (build.log, rows.jsonl and summary.json, as run.sh final saves them), one JSON line per
# figure of the replay's report. Every figure is a count, a size, a time, a digest or an id the replay wrote; no
# session text is printed.
d=$1
builds() { grep -o '^{"mode":"build",.*' "$d/build.log"; }
summary=$d/summary.json
buildsum=$(grep -o '^{"mode":"build-summary",.*' "$d/build.log")

echo "== records: size, or the cause of the compaction's mark"
builds | jq -sc '{compactions: length, maxBytes: (map(.recordBytes // 0) | max), over256KiB: map(select((.recordBytes // 0) > 262144) | {k, recordBytes}), leftOut: map(select(.outcome != "record") | {k, outcome, cause}), byK: map([.k, .recordBytes])}'
echo "== each reducer's stored state bytes per compaction"
builds | jq -c '{k, stateBytes}'
echo "== each reducer's largest stored state, with its compaction"
echo "$buildsum" | jq -c '.maxStateBytes'
echo "== exact refusals"
echo "$buildsum" | jq -c '{exactRefusals, refusedAt}'
echo "== record and card-times state bytes at every compaction: [k, record, card-times stored, card-times decoded]"
echo "$buildsum" | jq -c '{recordAndCardTimes, maxCardTimesBytes}'
echo "== record builds by cause, rebuilds from every entry, repeated rebuilds, records passed over"
echo "$buildsum" | jq -c '{buildCauses, rebuilds, repeatedRebuilds, passedOver}'
echo "== append documents with refusedUnsure or a pending unsure claim, by compaction"
echo "$buildsum" | jq -c '{memoryUnsureAt}'
echo "== memory transcript text reads (bodies, bytes, ms): build, then resumes"
echo "$buildsum" | jq -c '.textReads'
jq -c '.textReads' "$summary"
jq -c 'select(.mode == "resume" and .way == "partial" and .textReads.bodies > 0) | {k, textReads}' "$d/rows.jsonl"
echo "== reads past a bound by dropped-key class | reducer | what (partial run only)"
jq -c '.pastBound' "$summary"
echo "== loads from keys that stay dropped, against one in twenty resumes"
jq -c '.droppedKeyLoads' "$summary"
echo "== reads past a bound per stop"
jq -c 'select(.mode == "resume" and .way == "partial" and ((.pastBound // []) | length) > 0) | {k, reads: [.pastBound[] | {class, kind, phase, reducer, what: .what[0:200], bytes, ms, rssMiB, newPeakMiB}]}' "$d/rows.jsonl"
echo "== whole reads by kind | reducer | operation | cause (partial run only)"
jq -c '.wholeReads' "$summary"
echo "== whole reads per stop"
jq -c 'select(.mode == "resume" and .way == "partial" and ((.wholeReads // []) | length) > 0) | {k, reads: [.wholeReads[] | {kind, phase, reducer, operation: .operation[0:120], cause: .cause[0:200], bytes, ms, rssMiB, newPeakMiB}]}' "$d/rows.jsonl"
echo "== the partial open's walk back from the end (excepted), per stop"
jq -c 'select(.mode == "resume" and .way == "partial" and .openWalk != null) | {k, tail: .record.tailBytes, walkBytes: .openWalk.bytes, openMs: .openWalk.ms}' "$d/rows.jsonl"
echo "== excepted pre-cut reads, range reads, the open's walk (totals)"
jq -c '{exceptedReads, rangeReads, openWalk}' "$summary"
echo "== isolation: requests past the stand-ins, subprocesses, capability probes"
jq -c '{netViolations, subprocesses, capabilityProbes, stubbedNetwork}' "$summary"
echo "== the first append after each resume: what it paid once (claim stream or whole read), bytes, time, memory"
jq -c 'select(.mode == "resume" and .way == "partial") | {k, firstAppend: .hindsight.firstAppend}' "$d/rows.jsonl"
jq -c '.firstAppends' "$summary"
echo "== streams per append (partial run)"
jq -c 'select(.mode == "resume" and .way == "partial") | {k, open, bytes: .hindsight.appendStreamedBytes, streamReads: (.streams.reads // 0), reuses: (.streams.reuses // 0), windows: (.streams.windows // 0), streamMs: (.streams.milliseconds // 0), appendMs: .hindsight.appendMs, wholeReads: .hindsight.appendWholeReads, mismatches: .hindsight.mismatches, rssBeforeMiB: .hindsight.appendRssBeforeMiB, rssPeakMiB: .hindsight.appendRssPeakMiB, updateModes: .hindsight.updateModes}' "$d/rows.jsonl"
echo "== each append operation that streamed: its stream reads, reuses, windows and bytes"
jq -c 'select(.mode == "resume" and .way == "partial") | .k as $k | .windows[] | select(.phase == "append" and ((.streams // {}) | length) > 0) | {k: $k, query, reads: .streams.reads, reuses: (.streams.reuses // 0), windows: .streams.windows, bytes: .streams.bytes, ms}' "$d/rows.jsonl"
echo "== streams and append totals"
jq -c '{streams, hindsightAppend}' "$summary"
echo "== markers"
echo "$buildsum" | jq -c '{markers, sourceSize, percentOfSession: (.markers | map_values((.totalBytes / $size * 10000 | round) / 100))}' --argjson size "$(echo "$buildsum" | jq '.sourceSize')"
echo "== getEntry fences: counts by caller | place and by what each led to, then each fence"
jq -c '.getEntryFences | {byCallerAndPlace, byLed}' "$summary"
jq -c '.getEntryFences.fences[] | {k, way, phase, caller, via, id, place, entry, cutStart, led}' "$summary"
echo "== reducer fences, probe past bound"
jq -c '{fences, probePastBound}' "$summary"
echo "== the turn's retain per stop: its requests and how they settled, the bank's other retains (resends of older"
echo "   claims, other documents), and each logged retain failure"
jq -c 'select(.mode == "resume") | {k, way, turnRetain: .hindsight.turnRetain, otherRetains: .hindsight.otherRetains, retainFailures}' "$d/rows.jsonl"
echo "== answers state per compaction"
builds | jq -sc 'map({k, withdrawn: .answersState.withdrawn, targeted: .answersState.targeted, distinctTargetedIds: .answersState.distinctTargetedIds, withdrawalsDropped: .answersState.withdrawalsDropped, targetsDropped: .answersState.targetsDropped})'
echo "$buildsum" | jq -c '{answersFlags}'
echo "== cooldown clock moves"
jq -c 'select(.mode == "resume" and .clockMoveMs > 0) | {k, way, cooldownWaitMs, clockMoveMs}' "$d/rows.jsonl"
echo "== comparison stops: partial resume against the full one, which folds every entry; the readers that need a query"
echo "   are not compared by the no-query sweep, only where their real reads reach the compared output"
jq -c 'select(.mode == "compare") | {k, compared: (.readers | length), counts, differ, notCompared}' "$d/rows.jsonl"
echo "== conditional readers and Dispatch stand-in input at the comparison stops"
jq -c 'select(.mode == "resume" and (.readerAssertions | type) == "object") | {k, way, cards, dispatchAnswers, readerAssertions}' "$d/rows.jsonl"
jq -c '{gateFailures, notCompared}' "$summary"
jq -c '{compared, differingReaders, exactAtStops, readersMissing, scopeMismatches}' "$summary"
echo "== run"
jq -c '{resumed, records, opens, failures, netViolations, errors, maxResumeMs, maxRssMiB, reducersChanged}' "$summary"
