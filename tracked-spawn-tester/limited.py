"""usage: python3 -I limited.py <limit-*.jsonl>...   (INFRA-8609, scratch): sums of track.py's mode limit, one row per file and kind of call."""
import collections
import json
import os
import re
import sys

print("| file | calls | programs | wrote their file | of these reported | ENOSYS lines | 126, listener not passed | too many open files | other error lines | without file and error | calls not ended | timed out | slowest ms |")
print("| --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- |")
for path in sys.argv[1:]:
    kinds = collections.defaultdict(collections.Counter)
    other = collections.Counter()
    for line in open(path):
        r = json.loads(line)
        if r["kind"] == "error":
            print(f"ERROR {os.path.basename(path)}: {r['error'][:300]}")
        if r["kind"] == "no_call":
            print(f"calls never made, {os.path.basename(path)}: {r['ids']}; omp's own words: {r['why'][:4]}")
        if r["kind"] != "limited" or r["id"] in ("low-before", "low-after"):
            continue
        k = kinds[re.sub(r"-\d", "", r["id"])]
        lines = sum(n for _, n in r["errors"])
        k["calls"] += 1
        k["programs"] += r.get("programs", 0)
        k["files"] += r["full_files"]
        k["reported"] += r["full_files_reported"]
        k["enosys"] += r["enosys"]
        k["passing"] += r.get("passing_failed", 0)
        k["emfile"] += r["no_descriptor"]
        k["other"] += lines - r["enosys"] - r.get("passing_failed", 0) - r["no_descriptor"]
        k["silent"] += max(0, r.get("programs", 0) - r["full_files"] - lines)
        k["hung"] += not r["ended"]
        k["timed_out"] += r.get("timed_out", False)
        k["ms"] = max(k["ms"], r["ms"])
        for text, n in r["errors"]:
            other[text] += n
    for name, k in kinds.items():
        print(f"| {os.path.basename(path)[:-6]} {name} | " + " | ".join(str(k[c]) for c in ("calls", "programs", "files", "reported", "enosys", "passing", "emfile", "other", "silent", "hung", "timed_out", "ms")) + " |")
    print(f"errors, {os.path.basename(path)}: {other.most_common(8)}")
