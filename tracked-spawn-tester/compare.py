"""
usage: python3 -I compare.py <one.jsonl> <other.jsonl>   (INFRA-8609, scratch; the files are track.py's)

Prints what differs between two programs' runs of the same cases, and each program's own faults.
"""
import json
import re
import sys


def load(path):
    rows = [json.loads(line) for line in open(path)]
    return rows[0]["label"] if rows else path, rows


def plain(text):
    """Text of a result without what differs from run to run: times, process ids, the program's own directory."""
    text = re.sub(r"\S*/(?=proj/|tmp/)", "", text)
    text = re.sub(r"(?i)wall time:? *[\d.]+ *m?s\w*|\d+(\.\d+)? *(ms|s|sec|seconds)\b", "T", text)
    text = re.sub(r"\d+(\.\d+)? +(real|user|sys|maximum|average|page|voluntary|involuntary|messages|signals|swaps|block)[^\n]*", r"N \2", text)
    return re.sub(r"\b\d{3,}\b", "N", text).strip()


(la, a), (lb, b) = load(sys.argv[1]), load(sys.argv[2])
by = lambda rows, kind, key: {r[key]: r for r in rows if r["kind"] == kind}
ca, cb = by(a, "case", "id"), by(b, "case", "id")
for name, cases in ((la, ca), (lb, cb)):
    judged = [c for c in cases.values() if c.get("judged")]
    bad = [c for c in cases.values() if not c["ok"]]
    print(f"## {name}: {len(cases)} cases, {len(judged)} judged against the disk, {len(bad)} wrong")
    for c in bad:
        print(f"- {c['id']}: {c['wrong_count']} wrong: {'; '.join(c['wrong'][:3])[:700]}")
        if c.get("text"):
            print(f"  - text: {c['text'][:500]!r}")
print(f"## cases that differ between {la} and {lb}")
same = 0
for id in [*ca, *(i for i in cb if i not in ca)]:
    x, y = ca.get(id), cb.get(id)
    if not x or not y or x.get("missing") or y.get("missing"):
        print(f"- {id}: missing in {la if not x or x.get('missing') else lb}")
        continue
    diffs = []
    if x["changes"] != y["changes"]:
        names = sorted({n for n in {*x["changes"], *y["changes"]} if x["changes"].get(n) != y["changes"].get(n)})
        diffs.append(f"changes differ in {len(names)}: " + "; ".join(f"{n}: {x['changes'].get(n)} | {y['changes'].get(n)}" for n in names[:4])[:900])
    if plain(x["text"]) != plain(y["text"]):
        diffs.append(f"text: {plain(x['text'])[:700]!r} | {plain(y['text'])[:700]!r}")
    if x["isError"] != y["isError"]:
        diffs.append(f"isError {x['isError']} | {y['isError']}")
    if x["details"].get("exitCode") != y["details"].get("exitCode") or x["details"].get("timedOut") != y["details"].get("timedOut"):
        diffs.append(f"exit {x['details'].get('exitCode')} {x['details'].get('timedOut')} | {y['details'].get('exitCode')} {y['details'].get('timedOut')}")
    if diffs:
        print(f"- {id}: " + "\n  - ".join(diffs))
    else:
        same += 1
print(f"{same} cases the same in changes, text, error mark and exit code")
print("## what started programs saw")
pa, pb = by(a, "probe", "id"), by(b, "probe", "id")
for id in {**pa, **pb}:
    x, y = pa.get(id, {}), pb.get(id, {})
    diffs = []
    for key in sorted({*x, *y} - {"label", "mode", "kind", "id"}):
        u, v = x.get(key), y.get(key)
        if u == v:
            continue
        if isinstance(u, dict) and isinstance(v, dict):
            diffs += [f"{key}.{k}: {u.get(k)!r} | {v.get(k)!r}" for k in sorted({*u, *v}) if u.get(k) != v.get(k)]
        else:
            diffs.append(f"{key}: {u!r} | {v!r}")
    print(f"- {id}: " + ("the same" if not diffs else "\n  - ".join(["differs", *diffs])))
for name, probes in ((la, pa), (lb, pb)):
    p = probes.get("see-plain")
    if p and not p.get("missing"):
        print(f"- {name} see-plain: nice {p['nice']}, oom {p['oom']}, umask {p['umask']}, " + ", ".join(f"{k} {p['status'].get(k)}" for k in ("SigBlk", "SigIgn", "SigCgt", "Seccomp", "Seccomp_filters", "NoNewPrivs"))
              + f", own descriptors {p['ownfd']}, {p['ownstat']}, cwd {p['cwd']}")
    p = probes.get("see-nofile-256")
    if p and not p.get("missing"):
        print(f"- {name} see-nofile-256: {[l for l in p['ulimit'] if 'file' in l]} hard {[l for l in p['ulimith'] if 'file' in l]}")
    for id in ("see-ignored", "see-nice-15", "see-umask-027"):
        p = probes.get(id)
        if p and not p.get("missing"):
            print(f"- {name} {id}: nice {p['nice']}, SigIgn {p['status'].get('SigIgn')}, umask {p['umask']}")
for kind, title in (("state", "omp's own state"), ("nice", "nice values at the start"), ("round", "rounds"), ("rpc", "results by RPC"), ("error", "errors"), ("exit", "end")):
    rows = [(n, r) for n, rs in ((la, a), (lb, b)) for r in rs if r["kind"] == kind]
    if rows:
        print(f"## {title}")
    for n, r in rows:
        print(f"- {n}: " + json.dumps({k: v for k, v in r.items() if k not in ("kind", "label", "mode")})[:1500])
print("## times of the long calls (ms)")
for id in ca:
    if re.match(r"many|soak|early", id) and id in cb and not ca[id].get("missing") and not cb[id].get("missing"):
        print(f"- {id}: {la} {ca[id]['ms']} | {lb} {cb[id]['ms']}")
