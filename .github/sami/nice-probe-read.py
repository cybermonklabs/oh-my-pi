#!/usr/bin/env python3
"""Probe scratch only, not for merge: reads each run of //crates/shell:shell_test
that a `bazel test --runs_per_test` invocation made (its build event log), and
prints per run: the status, how many probe control lines (`=== FDPROBE close fd
100000 EBADF`) the log holds, the result of each *_tool_nice row, and every other
probe event in full. Each run's test.log and fdprobe.log are saved gzipped in the
output directory, which the job uploads with the per-test results.

Usage: nice-probe-read.py <build event log> <output directory>
"""

import gzip
import json
import os
import sys
import zipfile

LABEL = "//crates/shell:shell_test"
CONTROL = "=== FDPROBE close fd 100000 EBADF"
ROWS = (
	"sys::spawn::unix::tests::measured_spawn_sets_tool_nice",
	"sys::spawn::unix::tests::measured_tracked_spawn_sets_tool_nice",
	"sys::spawn::unix::tests::fdprobe_sees_an_ebadf_close",
)
BLOCK_LINES = 150
BLOCKS_PER_RUN = 12


def runs_of(bep):
	"""(run, attempt, status, seconds, test.log path, outputs.zip path) per test attempt."""
	found = []
	with open(bep, encoding="utf-8", errors="replace") as f:
		for line in f:
			try:
				ev = json.loads(line)
			except ValueError:
				continue
			tid = ev.get("id", {}).get("testResult")
			if not tid or tid.get("label") != LABEL:
				continue
			res = ev.get("testResult", {})
			outs = {o.get("name"): o.get("uri", "") for o in res.get("testActionOutput", [])}
			log = outs.get("test.log", "").removeprefix("file://")
			zipped = ""
			for name, uri in outs.items():
				if name and "outputs.zip" in name:
					zipped = uri.removeprefix("file://")
			if not zipped and log:
				zipped = os.path.join(os.path.dirname(log), "test.outputs", "outputs.zip")
			ms = res.get("testAttemptDurationMillis") or res.get("testAttemptDuration", "")
			try:
				secs = f"{int(ms) / 1000:.1f}"
			except (TypeError, ValueError):
				secs = str(ms)
			found.append((int(tid.get("run", 1)), int(tid.get("attempt", 1)), res.get("status", "NO_STATUS"), secs, log, zipped))
	return sorted(found)


def rows_in(text):
	"""Each watched row's last libtest event, and the stdout of a failed one."""
	got = {}
	for line in text.splitlines():
		at = line.find('{"type"')
		if at < 0:
			at = line.find('{ "type"')
		if at < 0:
			continue
		try:
			ev = json.loads(line[at:])
		except ValueError:
			continue
		if ev.get("type") == "test" and ev.get("name") in ROWS and ev.get("event") in ("ok", "failed", "ignored"):
			got[ev["name"]] = (ev["event"], ev.get("stdout", ""))
	return got


def blocks(text):
	"""Each probe event but the control: from its `=== FDPROBE` to its `=== end`."""
	out = []
	lines = text.splitlines()
	i = 0
	while i < len(lines):
		at = lines[i].find("=== FDPROBE")
		if at >= 0 and CONTROL not in lines[i]:
			block = [lines[i][at:]]
			j = i + 1
			while j < len(lines) and "=== end" not in lines[j] and len(block) < BLOCK_LINES:
				block.append(lines[j])
				j += 1
			out.append(block)
			i = j
		i += 1
	return out


def main():
	bep, outdir = sys.argv[1], sys.argv[2]
	os.makedirs(outdir, exist_ok=True)
	runs = runs_of(bep)
	if not runs:
		print(f"Nice probe: UNKNOWN: the build event log names no test attempt of {LABEL}")
		return 1
	table = []
	for run, attempt, status, secs, log, zipped in runs:
		tag = f"run{run:02d}-a{attempt}"
		try:
			with open(log, encoding="utf-8", errors="replace") as f:
				text = f.read()
		except OSError as e:
			print(f"Nice probe {tag}: UNKNOWN: its test.log could not be read: {e}")
			table.append((tag, status, secs, "-", "UNREADABLE", "UNREADABLE", "UNREADABLE", "-", "-"))
			continue
		with gzip.open(os.path.join(outdir, f"{tag}.test.log.gz"), "wt", encoding="utf-8") as g:
			g.write(text)
		probe_log = ""
		try:
			with zipfile.ZipFile(zipped) as z:
				for name in z.namelist():
					if name.endswith("fdprobe.log"):
						probe_log = z.read(name).decode("utf-8", "replace")
		except (OSError, zipfile.BadZipFile) as e:
			probe_log = f"(no fdprobe.log: {e})\n"
		with gzip.open(os.path.join(outdir, f"{tag}.fdprobe.log.gz"), "wt", encoding="utf-8") as g:
			g.write(probe_log)
		controls = text.count(CONTROL)
		rows = rows_in(text)
		evs = blocks(text)
		reads = sum(1 for line in probe_log.splitlines() if line.startswith("--- read"))
		nice_reads = sum(1 for line in probe_log.splitlines() if line.startswith("--- read") and "tool_nice" in line)
		table.append((
			tag, status, secs, str(controls),
			rows.get(ROWS[0], ("NOT RUN", ""))[0],
			rows.get(ROWS[1], ("NOT RUN", ""))[0],
			rows.get(ROWS[2], ("NOT RUN", ""))[0],
			str(len(evs)), f"{nice_reads}/{reads}",
		))
		failed = [(n, out) for n, (ev, out) in rows.items() if ev == "failed"]
		if failed or evs:
			print(f"::group::Nice probe {tag}: {status}; {len(failed)} watched row(s) failed; {len(evs)} probe event(s)")
			for name, out in failed:
				print(f"--- FAILED {name}; its stdout:")
				print(out.rstrip())
			for block in evs[:BLOCKS_PER_RUN]:
				print("\n".join(block))
				print("=== end")
			if len(evs) > BLOCKS_PER_RUN:
				print(f"... {len(evs) - BLOCKS_PER_RUN} more probe events in {tag}.test.log.gz")
			nice_lines = [line for line in probe_log.splitlines() if "tool_nice" in line]
			print(f"--- fdprobe.log lines of the *_tool_nice threads ({len(nice_lines)}):")
			print("\n".join(nice_lines[:60]))
			print("::endgroup::")
	head = ("run", "status", "seconds", "control lines", "measured nice", "measured tracked nice", "probe control row", "probe events", "nice reads/all reads")
	with open(os.path.join(outdir, "summary.tsv"), "w", encoding="utf-8") as f:
		f.write("\t".join(head) + "\n")
		for row in table:
			f.write("\t".join(row) + "\n")
	print("Nice probe table: " + " | ".join(head))
	for row in table:
		print("Nice probe row: " + " | ".join(row))
	valid = [r for r in table if r[3] == "1" and r[4] in ("ok", "failed") and r[5] in ("ok", "failed")]
	fails = sum((r[4] == "failed") + (r[5] == "failed") for r in table)
	print(f"Nice probe totals: {len(table)} attempts; {len(valid)} valid (one control line, both measured nice rows ended); {fails} measured nice row failure(s); {sum(int(r[7]) for r in table if r[7].isdigit())} probe events")
	summary = os.environ.get("GITHUB_STEP_SUMMARY")
	if summary:
		with open(summary, "a", encoding="utf-8") as f:
			f.write("\n### Nice probe\n\n| " + " | ".join(head) + " |\n|" + " --- |" * len(head) + "\n")
			for row in table:
				f.write("| " + " | ".join(row) + " |\n")
	return 0


if __name__ == "__main__":
	sys.exit(main())
