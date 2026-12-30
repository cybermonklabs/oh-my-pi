#!/usr/bin/env bash
# Builds the tests of one tree once and archives them (`cargo nextest archive`), then lints the
# tree with clippy for the read-limit gate (below). In the head job, then applies the plant to
# the same tree and archives again: cargo rebuilds only the crates the plant changed. Writes the
# archives to $PC/up and the build record, which the report reads, to $PC/logs/build.env.
set -uo pipefail
cd "$PC/tree" || exit 1
rec=$PC/logs/build.env
args=()
IFS=, read -ra crates <<< "$PC_CRATES"
for c in "${crates[@]}"; do args+=(-p "$c"); done

# Dependency files rust-cache put back: 0 is a cold build.
restored=$(find "$CARGO_TARGET_DIR/debug/deps" -maxdepth 1 -type f 2> /dev/null | wc -l | tr -d ' ')
{
	echo "sha=$(git rev-parse HEAD)"
	echo "image=${ImageOS:-?}/${ImageVersion:-?}"
	echo "rustc=$(rustc -V | cut -d' ' -f2-)"
	echo "nextest=$(cargo nextest --version | head -n 1)"
	echo "cache_hit=${PC_CACHE_HIT:-}"
	echo "restored_deps=$restored"
} > "$rec"

archive() { # LABEL: build and archive the tree as it stands into $PC/up/LABEL.tar.zst
	local s rc
	s=$(date +%s)
	cargo nextest archive "${args[@]}" --archive-file "$PC/up/$1.tar.zst" > "$PC/logs/build-$1.log" 2>&1
	rc=$?
	echo "BUILD $1 exit=$rc in $(($(date +%s) - s)) s, $(grep -c '^ *Compiling ' "$PC/logs/build-$1.log") crates compiled" >&2
	echo "$rc $(($(date +%s) - s))"
}

read -r rc secs < <(archive "$PC_TREE")
{
	echo "exit=$rc"
	echo "seconds=$secs"
} >> "$rec"
status=$rc

# The read-limit gate (INFRA-3570) on this platform's own code: pi-builtins and pi-shell list in
# their clippy.toml the readers that hold input with no limit, and no Linux row lints code built
# only for macOS or Windows. clippy of those crates at their own lint levels (--no-deps: the
# crates only), what ships and its tests (--lib --bins --tests), every lint capped at warn so a
# finding stops no unit; pc.py clippy reads the gate's lint and the units linted into the record
# (clippy_*) and each finding into clippy-<tree>.txt, and the report judges them. On the tree as
# built, before any plant.
tool=$GITHUB_WORKSPACE/.github/platform-checks
clippy_crates=$("$PY" -c 'import sys; sys.path.insert(0, sys.argv[1]); import pc; print(",".join(pc.CLIPPY_CRATES))' "$tool")
lint_args=()
IFS=, read -ra lint_crates <<< "$clippy_crates"
for c in "${lint_crates[@]}"; do lint_args+=(-p "$c"); done
s=$(date +%s) crc=-
if [ "${#lint_args[@]}" = 0 ]; then
	# No crate list: no lint at all, which the report reads as UNKNOWN (no findings line).
	echo "clippy_exit=- (pc.py CLIPPY_CRATES could not be read)" >> "$rec"
else
	cargo clippy "${lint_args[@]}" --lib --bins --tests --no-deps --keep-going --message-format=json -- --cap-lints warn \
		> "$PC/logs/clippy-$PC_TREE.log" 2> "$PC/logs/clippy-$PC_TREE.err"
	crc=$?
	{
		echo "clippy_exit=$crc"
		echo "clippy_seconds=$(($(date +%s) - s))"
		"$PY" "$tool/pc.py" clippy "$PC/logs/clippy-$PC_TREE.log" "$clippy_crates" "$PC/logs/clippy-$PC_TREE.txt"
	} >> "$rec"
fi
echo "CLIPPY $PC_TREE exit=$crc in $(($(date +%s) - s)) s: $(grep -E '^clippy_(findings|unlinted)=' "$rec" | tr '\n' ' ')" >&2

if [ "$PC_TREE" = head ] && [ -n "${PC_PLANT:-}" ]; then
	if [ "$rc" != 0 ]; then
		echo "plant_exit=not built: the head did not build" >> "$rec"
	else
		planted=$(bash "$GITHUB_WORKSPACE/.github/platform-checks/tree.sh" plant "$PC_PLANT")
		prc=$?
		case "$prc" in
		0) ;;
		4) echo "plant_exit=changes nothing" >> "$rec" ;;
		5) echo "plant_exit=cannot be fetched" >> "$rec" ;;
		*) echo "plant_exit=does not apply" >> "$rec" ;;
		esac
		if [ "$prc" != 0 ]; then
			status=1
		else
			echo "plant_tree=$planted" >> "$rec"
			if [ "$planted" != "$PC_PLANT_TREE" ]; then
				echo "::error::the planted tree is $planted here and $PC_PLANT_TREE in the plan"
				status=1
			fi
			read -r prc psecs < <(archive plant)
			{
				echo "plant_exit=$prc"
				echo "plant_seconds=$psecs"
			} >> "$rec"
			[ "$prc" = 0 ] || status=$prc
		fi
	fi
fi
du -k "$PC"/up/*.tar.zst 2> /dev/null | sed 's/^/ARCHIVE KiB /' >&2
exit "$status"
