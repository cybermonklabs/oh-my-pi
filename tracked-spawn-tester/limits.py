"""usage: python3 -I limits.py <dir with opt-fork-*/fork.txt> [program, default branch] [beside, default published]   (INFRA-8609, scratch)

Part 1's table (median / p90 / max) and its limits: a program's calls beside the published release's at 4 GiB,
less than 10 ms more in the median and in the 90th percentile, and no growth from 0.5 to 10 GiB.
"""
import json
import os
import sys

who = sys.argv[2] if len(sys.argv) > 2 else "branch"
ref = sys.argv[3] if len(sys.argv) > 3 else "published"
got: dict[tuple, dict] = {}
strace, by_command = {}, {}
for sub in sorted(os.listdir(sys.argv[1])):
    path = os.path.join(sys.argv[1], sub, "fork.txt")
    if not os.path.exists(path):
        continue
    for line in open(path):
        if line.startswith("[fork] "):
            r = json.loads(line[7:])
            if r["kind"] == "calls":
                got.setdefault((r["label"], float(r["fill_gib"]), r["mode"]), []).append(r)
            elif r["kind"] == "strace_omp":
                strace[sub, r["label"]] = r
            elif r["kind"] == "by_command":
                by_command[sub, r["label"]] = r

f = lambda s: f"{s['median']} / {s['p90']} / {s['max']}"
print("| program | GiB | mode | call ms (median / p90 / max) | timer gap in a call ms (median / p90 / max) | calls |")
print("| --- | --- | --- | --- | --- | --- |")
for (label, gib, mode), rs in sorted(got.items(), key=lambda x: (x[0][2], x[0][1], x[0][0])):
    for r in rs:
        print(f"| {label} | {gib:g} | {mode} | {f(r['call_ms'])} | {f(r['timer_gap_in_call_ms'])} | {r['call_ms']['n']} |")

print()
for mode in ("serial", "sub4"):
    for r, p in zip(got.get((who, 4.0, mode), []), got.get((ref, 4.0, mode), [])):
        for what in ("call_ms", "timer_gap_in_call_ms"):
            for q in ("median", "p90"):
                more = round(r[what][q] - p[what][q], 1)
                print(f"{mode} 4 GiB {what} {q}: {who} - {ref} = {more:+} ms: {'within' if more < 10 else 'OVER'} 10 ms{' (within 3 ms of the limit)' if abs(more - 10) <= 3 else ''}")
for mode in ("serial", "sub4"):
    for what in ("call_ms", "timer_gap_in_call_ms"):
        for label in (who, ref):
            row = [f"{gib:g} GiB {f(r[what])}" for gib in (0.5, 4.0, 10.0) for r in got.get((label, gib, mode), [])]
            print(f"growth, {label} {mode} {what}: " + "; ".join(row))
print()
for name, group in (("clones of omp (strace)", strace), ("by command", by_command)):
    for (sub, label), r in group.items():
        if not (group is by_command and label.endswith("-strace")):
            print(f"{name}, {sub} {label}: " + json.dumps({k: v for k, v in r.items() if k not in ("kind", "label", "fill_gib", "mode", "commands", "values_ms")})[:1800])
