#!/usr/bin/env bash
# cl.sh <name> <omp argv...>: real `omp cleanse --all` started in a subdirectory of a repository, and at its root as
# the control. Each start gets a fresh copy of its repository (a new git repository with one commit) and a new HOME
# with no model, so a run with diagnostics stops when it tries to start a repair agent: what it found is in its
# lines "Checkers done: …" or "Clean: …". After each run, `git status --porcelain` names the files the run changed.
#
# Needs: RUNS, TOOLS (a directory holding ruff and node only), CARGO_HOME, RUSTUP_HOME, TEMPLATES (made by
# `cl.sh --templates`).
set -uo pipefail

templates() {
	local t=$TEMPLATES
	rm -rf "$t" && mkdir -p "$t"

	# ruff configured at the root; an error in sub/ and one at the root.
	mkdir -p "$t/ruff-root/sub"
	printf 'line-length = 100\n' > "$t/ruff-root/ruff.toml"
	printf 'import os\n' > "$t/ruff-root/top.py"
	printf 'import sys\n' > "$t/ruff-root/sub/bad.py"

	# ruff configured in sub/ only; an error in sub/ and an unconfigured file at the root.
	mkdir -p "$t/ruff-sub/sub"
	printf 'readme\n' > "$t/ruff-sub/README"
	printf 'line-length = 100\n' > "$t/ruff-sub/sub/ruff.toml"
	printf 'import os\n' > "$t/ruff-sub/top.py"
	printf 'import sys\n' > "$t/ruff-sub/sub/bad.py"

	# A cargo workspace of two packages; each has a deny-level lint clippy cannot fix (approx_constant) and a warning
	# clippy --fix rewrites (needless_return).
	mkdir -p "$t/cargo/crates/a/src" "$t/cargo/crates/b/src"
	printf '[workspace]\nmembers = ["crates/a", "crates/b"]\nresolver = "2"\n' > "$t/cargo/Cargo.toml"
	printf '/target\n' > "$t/cargo/.gitignore"
	for p in a b; do
		printf '[package]\nname = "%s"\nversion = "0.1.0"\nedition = "2021"\n' "$p" > "$t/cargo/crates/$p/Cargo.toml"
		printf 'pub fn pi() -> f64 {\n    3.14159\n}\n\npub fn one() -> i32 {\n    return 1;\n}\n' > "$t/cargo/crates/$p/src/lib.rs"
	done
	(cd "$t/cargo" && "$CARGO_HOME/bin/cargo" generate-lockfile -q)

	# biome installed and configured at the root only; an error in web/.
	mkdir -p "$t/biome/web"
	printf 'node_modules\n' > "$t/biome/.gitignore"
	printf '{"name":"ort-biome","private":true,"devDependencies":{"@biomejs/biome":"1.9.4"}}\n' > "$t/biome/package.json"
	printf '{"linter":{"enabled":true,"rules":{"recommended":true}}}\n' > "$t/biome/biome.json"
	printf 'export function f(): number {\n\tdebugger;\n\treturn 1;\n}\n' > "$t/biome/web/x.ts"
	printf 'export const top = 1;\n' > "$t/biome/top.ts"
	(cd "$t/biome" && bun install --silent) || exit 1
	ls -l "$t/biome/node_modules/.bin/"
	echo "templates ready"
}

if [ "${1:-}" = --templates ]; then
	templates
	exit 0
fi

name=$1
shift
OMP=("$@")
out=$RUNS/cl-$name
mkdir -p "$out"
PATHX="$TOOLS:$CARGO_HOME/bin:/usr/bin:/bin"
echo "PATH for omp: $PATHX"
echo "biome on that PATH: $(PATH=$PATHX command -v biome || echo none)"
echo "ruff on that PATH: $(PATH=$PATHX command -v ruff || echo none) $(PATH=$PATHX ruff --version 2>&1)"
echo "cargo on that PATH: $(PATH=$PATHX RUSTUP_HOME=$RUSTUP_HOME CARGO_HOME=$CARGO_HOME cargo clippy --version 2>&1)"
printf 'tree\tscenario\tstart\trun\texit\tsecs\tresult\tskipped\tchanged\n' > "$out/summary.tsv"

for i in 1 2; do
	for case in ruff-root:. ruff-root:sub ruff-sub:. ruff-sub:sub cargo:. cargo:crates/a cargo:crates/a/src biome:. biome:web; do
		scenario=${case%%:*}
		start=${case#*:}
		tag="$scenario-$(printf '%s' "$start" | tr '/.' '_d')-$i"
		w=$(mktemp -d "$out/w-$tag-XXXX")
		repo=$w/repo
		cp -a "$TEMPLATES/$scenario" "$repo"
		git -C "$repo" init -q -b main
		git -C "$repo" add -A
		git -C "$repo" -c user.name=ort -c user.email=ort@example.invalid commit -qm init
		h=$w/home
		mkdir -p "$h/agent" "$h/tmp"
		log=$out/$tag.txt
		{
			echo "TREE $name SCENARIO $scenario START $start RUN $i"
			echo "REPO $repo"
		} > "$log"
		t0=$(date +%s)
		(cd "$repo/$start" && env -i HOME="$h" PATH="$PATHX" TMPDIR="$h/tmp" TERM=dumb \
			PI_CODING_AGENT_DIR="$h/agent" CARGO_HOME="$CARGO_HOME" RUSTUP_HOME="$RUSTUP_HOME" \
			CARGO_TARGET_DIR="$w/target" \
			timeout 600 "${OMP[@]}" cleanse --all -n 1 -m ort/none < /dev/null) >> "$log" 2>&1
		code=$?
		secs=$(($(date +%s) - t0))
		changed=$(git -C "$repo" status --porcelain | tr '\n' ';')
		{
			echo "EXIT $code"
			echo "SECS $secs"
			echo "CHANGED $changed"
			git -C "$repo" diff
		} >> "$log"
		result=$(grep -aoE 'Checkers done: [^.]*\.|Clean: [^.]*\.|No supported checker[^.]*\.|did not start[^"]*|Verification: [^.]*\.' "$log" | sort -u | tr '\n' ';')
		skipped=$(grep -aE '^- .*: skipped \(' "$log" | tr '\n' ';')
		printf '%s\t%s\t%s\t%s\t%s\t%s\t%s\t%s\t%s\n' "$name" "$scenario" "$start" "$i" "$code" "$secs" "$result" "$skipped" "$changed" >> "$out/summary.tsv"
		echo "== $tag: exit $code in ${secs}s; $result; skipped: $skipped; changed: $changed"
	done
done
cat "$out/summary.tsv"
