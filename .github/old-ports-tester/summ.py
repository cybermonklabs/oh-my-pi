"""usage: python3 -I summ.py <dir with opt-priority-*/prio.txt>... : one compact table per program."""
import json
import os
import sys

KINDS = [
    ("true_whole_call_ms", "/bin/true call"),
    ("colon_whole_call_ms", ": call"),
    ("tool_begins_ms", "to date's start"),
    ("fork_to_first_command_ms", "fork->1st cmd"),
    ("time_true_whole_call_ms", "time /bin/true"),
    ("time_tool_begins_ms", "to timed date"),
    ("cancel_ms", "cancel"),
]
for d in sys.argv[1:]:
    for sub in sorted(os.listdir(d)):
        path = os.path.join(d, sub, "prio.txt")
        if not os.path.exists(path):
            continue
        rows = {}
        print(f"=== {sub}")
        for line in open(path):
            if not line.startswith("[prio] "):
                if line.strip():
                    print("  " + line.rstrip()[:200])
                continue
            r = json.loads(line[7:])
            k = r["kind"]
            if k in ("tool_probe",):
                print(f"  {r['label']}: tool_probe {r['probe']}")
            elif k == "time_peak_memory":
                print(f"  {r['label']}: time -l: exit {r['exit']} lines {r['lines']}")
            elif k == "reference_peak_memory_bytes":
                print(f"  {r['label']}: dd reference {r['dd']}")
            elif k in ("loops", "loops_end", "loops_error"):
                print(f"  {r['label']}: {k} " + json.dumps({x: r[x] for x in r if x not in ('label', 'kind')}))
            elif k in ("omp_before", "omp_after"):
                pass
            elif k == "exit":
                if r["code"] != 0:
                    print(f"  {r['label']}: exit {r['code']}")
            else:
                rows.setdefault(r["label"], {})[k] = r
        for label, kinds in rows.items():
            cells = []
            for k, name in KINDS:
                r = kinds.get(k)
                if r:
                    cells.append(f"{name} {r['median']}/{r['p90']}/{r['max']} (n={r['n']})")
            print(f"  {label}: " + "; ".join(cells))
