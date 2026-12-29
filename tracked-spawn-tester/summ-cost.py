"""usage: python3 -I summ-fork.py <dir with opt-fork-*/fork.txt>: one table row per program, fill and mode."""
import json
import os
import sys

def f(s):
    return f"{s['median']} / {s['p90']} / {s['max']} (n={s['n']})" if s and s.get("n") else "-"


rows = []
for sub in sorted(os.listdir(sys.argv[1])):
    path = os.path.join(sys.argv[1], sub, "fork.txt")
    if not os.path.exists(path):
        continue
    mem, notes = {}, []
    for line in open(path):
        if not line.startswith("[fork] "):
            if line.strip() and not line.startswith(("total", "Mem", "Swap", " ")):
                notes.append(line.strip()[:120])
            continue
        r = json.loads(line[7:])
        key = (r["label"], r["fill_gib"], r["mode"])
        if r["kind"] == "memory":
            mem[key] = r
        elif r["kind"] == "idle":
            mem.setdefault(key, {})["idle_max"] = r["max_gap_ms"]
        elif r["kind"] == "calls":
            m = mem.get(key, {})
            rows.append((key, r, m))
        elif r["kind"] == "by_command":
            print(f"{key} by command: " + "; ".join(f"{n}: call {f(r['call_ms'][n])}, timer gap {f(r['timer_gap_in_call_ms'][n])}" for n in r["call_ms"]))
        elif r["kind"] in ("strace_after_prompt", "strace_omp", "error"):
            print(f"{key}: {r['kind']} " + json.dumps({k: v for k, v in r.items() if k not in ('label', 'fill_gib', 'mode', 'kind')})[:2500])
    print(f"--- {sub}: " + " | ".join(notes[:8]))


print("| program | GiB | mode | call ms all | call ms without first | longest timer gap in a call ms | idle max gap ms | concurrent | RssAnon GiB | AnonHugePages kB | VmPTE kB | swap kB |")
print("| --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- |")
for (label, fill, mode), r, m in sorted(rows, key=lambda x: (x[0][1], x[0][2], x[0][0])):
    print(
        f"| {label} | {fill} | {mode} | {f(r['call_ms'])} | {f(r['call_ms_without_first'])} | {f(r['timer_gap_in_call_ms'])} | "
        f"{m.get('idle_max', '-')} | {r.get('concurrent_max')} | {round(m.get('RssAnon_kB', 0) / 1048576, 2)} | {m.get('AnonHugePages_kB', '-')} | {m.get('VmPTE_kB', '-')} | {m.get('VmSwap_kB', '-')} |"
    )
