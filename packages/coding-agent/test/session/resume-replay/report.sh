#!/bin/sh
# Usage: report.sh <results directory>
if [ "$#" -ne 1 ]; then
	printf '%s\n' '{"code":"report-arguments-invalid"}' >&2
	exit 1
fi
script_dir=$(CDPATH= cd -- "$(dirname -- "$0")" && pwd) || exit 1
exec bun "$script_dir/verdict.ts" --report "$1/replay-input.json" "$1/verdict.json"
