#!/usr/bin/env bash
# The clippy row: `cargo clippy` of each crate in SC_CLIPPY_CRATES, one unit per crate, with the
# targets of the fork's hand-run clippy gate (kit-clippy driver.sh): --tests --no-deps --keep-going
# -- --cap-lints warn, at the tree's pinned toolchain, with --message-format=json so each finding
# carries its lint code. Every lint is capped at warn, not denied (-D warnings, the kit's deny
# pass): a denied lint stops its unit's compile, and cargo builds no unit that needs it, so one
# finding in a crate's lib hid every test and bin of the crate (pi-shell at Cut15, Cut16 and Cut17:
# its 71 tests and obash). A lint at warn reports the same finding, by the same code and message,
# and stops nothing; only a compile error still does. The verdict reads findings, not the exit: 0,
# or 101 when a unit did not compile. One crate a run, so each crate has its own exit; with
# --no-deps a crate's run never reports another workspace crate's findings. Before its run each
# crate's sources are touched, so cargo lints all its targets then and never takes them as fresh
# from a run that built the crate only as another crate's dependency (and so did not lint it).
#
# The verdict is the cut's rule against clippy-baseline.txt (sc.py parse_clippy): FAIL on findings
# beyond the baseline, KNOWN within it. The control, as the kit's control tree: an unused import
# under #[cfg(test)] is planted in each crate's library root, and each crate is linted again; the
# plant must read as a finding beyond the baseline. Writes $SC/res/clippy-<crate>.json, the logs in
# $SC/res/logs, and every crate's findings as baseline lines in $SC/res/clippy-findings.txt (the
# input to regenerate the baseline from a release's run).
#
# A crate's verdict covers only what clippy linted. cargo builds no unit whose dependency did not
# compile (at Cut15, Cut16 and Cut17 pi-shell's lib did not, and none of its 71 tests nor obash
# was linted), so sc.py compares the units its log shows linted (an artifact, or a unit that
# stopped on lint errors only) with the crate's units in `cargo metadata`, and names each other
# one UNKNOWN. A finding it read still fails the crate; it cannot read PASS or KNOWN; and it lists
# no baseline line as fallen, nor regenerates the crate's lines, since a unit not linted may hold
# them.
set -uo pipefail
tool=$GITHUB_WORKSPACE/tool/.github/sami-checks
res=$SC/res
mkdir -p "$res/logs"
cd "$SC_TREE" || exit 1
read -ra crates <<< "$SC_CLIPPY_CRATES"
echo "TOOLCHAIN $(rustc -V) | $(cargo clippy -V)"

cargo metadata --no-deps --format-version 1 > "$SC/metadata.json" || exit 1
declare -A dir lib rc secs
while IFS=$'\t' read -r c d l; do
	dir[$c]=$d
	lib[$c]=$l
done < <(python3 "$tool/sc.py" clippy-crates "$SC/metadata.json" "${crates[@]}")

lint() { # <crate> <log>: prints "<exit> <seconds>"
	local s r
	if [ "${dir[$1]}" != - ]; then find "${dir[$1]}" -type f -name '*.rs' -exec touch {} +; fi
	s=$(date +%s)
	timeout -k 30 2700 cargo clippy -p "$1" --tests --no-deps --keep-going --message-format=json -- --cap-lints warn > "$2" 2>&1
	r=$?
	echo "$r $(($(date +%s) - s))"
}

for c in "${crates[@]}"; do
	read -r "rc[$c]" "secs[$c]" < <(lint "$c" "$res/logs/clippy-$c.log")
	echo "CLIPPY $c exit=${rc[$c]} ${secs[$c]}s; compiler messages: $(grep -c '"reason":"compiler-message"' "$res/logs/clippy-$c.log")"
	# The tested commit's clippy-baseline.txt: a crate that was not linted whole gives its lines
	# from it. A read that fails leaves no finding of this crate, so the step stops here.
	if [ "${dir[$c]}" != - ]; then python3 "$tool/sc.py" clippy-baseline "$res/logs/clippy-$c.log" "$c" "${dir[$c]}" "$SC/metadata.json" >> "$res/clippy-findings.txt" || { echo "::error title=clippy::sc.py clippy-baseline could not read the tested commit's clippy baseline (above), so $c has no findings line"; exit 1; }; fi
done

name=$(python3 -c 'import sys; sys.path.insert(0, sys.argv[1]); import sc; print(sc.CLIPPY_CONTROL)' "$tool")
for c in "${crates[@]}"; do
	if [ "${lib[$c]}" != - ]; then printf '\n#[cfg(test)]\nuse std::collections::BTreeMap as %s;\n' "$name" >> "${lib[$c]}"; fi
done
echo "PLANTED $(git diff --stat | tail -n 1)"
for c in "${crates[@]}"; do
	read -r crc csecs < <(lint "$c" "$res/logs/clippy-$c.control.log")
	echo "CONTROL $c exit=$crc ${csecs}s; lines naming the plant: $(grep -cF "BTreeMap as $name" "$res/logs/clippy-$c.control.log")"
	# A verdict the reader could not reach (a baseline that is missing or reached through a link)
	# leaves no result for the crate, and the row would read UNKNOWN with nothing named: stop here.
	python3 "$tool/sc.py" clippy "$res/logs/clippy-$c.log" "${rc[$c]}" "${secs[$c]}" "$c" "${dir[$c]}" \
		"$res/logs/clippy-$c.control.log" "${lib[$c]}" "$SC/metadata.json" > "$res/clippy-$c.json" ||
		{ echo "::error title=clippy::sc.py clippy could not judge $c against the tested commit's clippy baseline (above), so the crate has no result"; exit 1; }
	python3 -c 'import json, sys; r = json.load(open(sys.argv[1])); print("UNIT", r["unit"], r["status"], r["failed"], "findings", r["note"])' "$res/clippy-$c.json"
done
df -h "$CARGO_TARGET_DIR" | tail -n 1
