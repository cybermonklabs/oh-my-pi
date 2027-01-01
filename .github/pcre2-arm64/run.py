#!/usr/bin/env python3
"""Run the PCRE2 routing corpus through fuzzdrv and check the results.

usage:
  run.py check   BUILD [--jobs N] [--modes JIV]   J, I and V; diff against expected/
  run.py control BUILD [--jobs N]                 V only; it must find faults (10.46)
  run.py record  BUILD [--jobs N]                 write expected/ from BUILD (x86 10.50)

BUILD is a build.sh output directory (BUILD/fuzzdrv, BUILD/version.txt).
Files next to this script:
  corpus/<set>.txt.gz   cases: OPTS EXTRA NEWLINE PATTERN_HEX SUBJECT_HEX [tags...]
  expected/<set>.<M>.gz fuzzdrv output of mode M (J, I, V) on x86 with plain -O2 10.50
  expected/manifest.json  corpus hashes and the case counts of the recorded run
Each mode runs where omp's routing runs it: J (JIT) and I (interpreter) on cases
whose subject is valid UTF-8, V (MATCH_INVALID_UTF interpreter) on the others.
fuzzdrv gets FUZZ_FORK=1 FUZZ_PAD=1 FUZZ_GUARD=1 FUZZ_CATCH=1 FUZZ_ALARM=20:
each case in a child; the I and V subjects start right after an unmapped page,
so a read before the subject faults; a child that faults exits (128 + signal)
instead of dying, so no crash reporter runs (macOS ReportCrash takes about a
second per crash); a child still running after 20 s is killed (signal 14).

A FAULT is a child that died or exited non-zero. A WILD result has rc >= 0 and a
set ovector pair with start > length, end > length or start > end.

check exits 1 on any FAULT or WILD result, on lost output (a case that printed
nothing), on a driver error, or when a mode ran zero cases (printed as
UNKNOWN). Differences from the x86 results are reported, not failed on: a J
difference is an arm64 JIT result bug; I and V differences are interpreter
differences; differences where either side hit a resource limit (rc -46 JIT
stack, -47 match limit, -48 no memory, -53 depth limit, -63 heap limit) are
counted apart.
control exits 1 when V found no FAULT or ran zero cases.
"""
import argparse
import collections
import concurrent.futures
import datetime
import gzip
import hashlib
import json
import os
import subprocess
import sys
import time

HERE = os.path.dirname(os.path.abspath(__file__))
CORPUS = os.path.join(HERE, "corpus")
EXPECTED = os.path.join(HERE, "expected")
LIMITS = {"-46", "-47", "-48", "-53", "-63"}
SHARD = 1000
NEX = 20


def now():
    return datetime.datetime.now(datetime.timezone.utc).strftime("%Y-%m-%dT%H:%M:%SZ")


def driver_env():
    env = dict(os.environ, FUZZ_FORK="1", FUZZ_PAD="1", FUZZ_GUARD="1", FUZZ_CATCH="1",
               FUZZ_ALARM="20")
    env.pop("FUZZ_OFFSETS", None)
    return env


def valid_utf8(b):
    try:
        b.decode("utf-8", "strict")
        return True
    except UnicodeDecodeError:
        return False


def load_corpus():
    sets = {}
    if os.path.isdir(CORPUS):
        for f in sorted(os.listdir(CORPUS)):
            if f.endswith(".txt.gz"):
                with gzip.open(os.path.join(CORPUS, f), "rt", encoding="ascii") as fh:
                    sets[f[:-7]] = fh.read().splitlines()
    return sets


def corpus_hashes():
    h = {}
    for f in sorted(os.listdir(CORPUS)):
        if f.endswith(".txt.gz"):
            with gzip.open(os.path.join(CORPUS, f), "rb") as fh:
                h[f[:-7]] = hashlib.sha256(fh.read()).hexdigest()
    return h


def subject(line):
    f = line.split()
    if len(f) < 5:
        return None
    return b"" if f[4] == "-" else bytes.fromhex(f[4])


def wanted(mode, valid):
    return valid if mode in "JI" else not valid


def shards(sets, mode):
    """(set, base, input bytes, relevant case indices) per shard of SHARD lines.
    Lines fuzzdrv should skip become "-" (it counts but skips unparsable lines)."""
    out = []
    for s, lines in sets.items():
        for base in range(0, len(lines), SHARD):
            chunk, rel = [], []
            for i, line in enumerate(lines[base:base + SHARD]):
                subj = subject(line)
                if subj is not None and wanted(mode, valid_utf8(subj)):
                    chunk.append(" ".join(line.split()[:5]))
                    rel.append(base + i)
                else:
                    chunk.append("-")
            if rel:
                out.append((s, base, ("\n".join(chunk) + "\n").encode("ascii"), rel))
    return out


def run_shard(drv, mode, shard):
    s, base, data, rel = shard
    p = subprocess.run([drv, mode], input=data, stdout=subprocess.PIPE,
                       stderr=subprocess.PIPE, env=driver_env())
    return s, base, rel, p.returncode, p.stdout, p.stderr


def parse(text, base=0):
    """{case: [lines]} and {case: fault text}; markers (@J/@I/@V) are dropped."""
    res, faults, cur = {}, {}, None
    for line in text.splitlines():
        if line.startswith("#"):
            cur = base + int(line[1:])
            res[cur] = []
        elif line.startswith("FAULT "):
            p = line.split()
            faults[base + int(p[1])] = " ".join(p[2:4])
        elif line.startswith("@") or cur is None:
            continue
        else:
            res[cur].append(line)
    return res, faults


def result_line(line):
    t = line.split()
    if len(t) >= 3 and len(t[0]) == 2 and t[0][0] in "JIV" and t[0][1] in "es-":
        return t[0], int(t[1]), t[2], t[3:]
    return None


def is_wild(rc, pairs, slen):
    if not (rc.lstrip("-").isdigit() and int(rc) >= 0):
        return False
    for pr in pairs:
        if pr == "-":
            continue
        try:
            s, e = (int(x) for x in pr.split(","))
        except ValueError:
            return True
        if s > slen or e > slen or s > e:
            return True
    return False


def classify(mode, got, exp):
    if any(l.startswith("u") for l in got + exp) and \
            [l for l in got if l.startswith("u")] != [l for l in exp if l.startswith("u")]:
        return "validity", None
    if [l for l in got if l.startswith("C")] != [l for l in exp if l.startswith("C")]:
        return "compile", None
    if [l for l in got if "!" in l] != [l for l in exp if "!" in l]:
        return "jit-compile", None
    dg = {(r[0], r[1]): (r[2], r[3]) for r in map(result_line, got) if r}
    de = {(r[0], r[1]): (r[2], r[3]) for r in map(result_line, exp) if r}
    diffs = sorted(k for k in set(dg) | set(de) if dg.get(k) != de.get(k))
    if not diffs:
        return "order", None
    first = diffs[0]
    if all((dg.get(k, ("",))[0] in LIMITS) or (de.get(k, ("",))[0] in LIMITS) for k in diffs):
        return "limit", first
    return mode + "-result", first


def fmt_case(line, off=None, got=None, exp=None):
    f = line.split()
    pat = bytes.fromhex(f[3]).decode("utf-8", "backslashreplace")
    msg = "opts=%s extra=%s nl=%s pat=%r subj=%s" % (f[0], f[1], f[2], pat, f[4])
    if off is not None:
        msg += " at %s off %d: x86=%s arm=%s" % (off[0], off[1], exp, got)
    return msg


def run_mode(drv, mode, sets, jobs):
    t0 = time.time()
    sh = shards(sets, mode)
    res, faults, rel, errors = {}, {}, {}, []
    with concurrent.futures.ThreadPoolExecutor(max_workers=jobs) as ex:
        for s, base, r, rc, out, err in ex.map(lambda x: run_shard(drv, mode, x), sh):
            a, f = parse(out.decode("latin-1"), base)
            res.setdefault(s, {}).update(a)
            faults.setdefault(s, {}).update(f)
            rel.setdefault(s, []).extend(r)
            if rc != 0:
                errors.append("%s shard at %d: fuzzdrv exit %d: %s" % (
                    s, base, rc, err.decode("latin-1")[-300:].strip()))
    return res, faults, rel, errors, time.time() - t0


def summary_out(lines):
    path = os.environ.get("GITHUB_STEP_SUMMARY")
    if path:
        with open(path, "a") as fh:
            fh.write("\n".join(lines) + "\n")


def main():
    ap = argparse.ArgumentParser(description=__doc__.split("\n")[0])
    ap.add_argument("action", choices=["check", "control", "record"])
    ap.add_argument("build")
    ap.add_argument("--jobs", type=int, default=os.cpu_count() or 2)
    ap.add_argument("--modes", default="JIV")
    ap.add_argument("--json", help="also write the totals and the verdict to this file")
    a = ap.parse_args()
    sys.stdout.reconfigure(line_buffering=True)
    drv = os.path.join(os.path.abspath(a.build), "fuzzdrv")
    ver = "?"
    if os.path.exists(os.path.join(a.build, "version.txt")):
        ver = open(os.path.join(a.build, "version.txt")).read().strip()
    modes = "V" if a.action == "control" else a.modes
    print("== run.py %s: %s (PCRE2 %s), modes %s, jobs %d, start %s" % (
        a.action, drv, ver, modes, a.jobs, now()))
    sets = load_corpus()
    if not sets or not os.path.exists(drv):
        print("UNKNOWN: %s" % ("no corpus files in " + CORPUS if not sets else drv + " missing"))
        return 1
    print("corpus: " + ", ".join("%s=%d" % (s, len(l)) for s, l in sets.items()))

    if a.action == "check":
        man = json.load(open(os.path.join(EXPECTED, "manifest.json")))
        if man.get("corpus_sha256") != corpus_hashes():
            print("UNKNOWN: corpus/ does not match expected/manifest.json; expected/ was recorded "
                  "from other cases")
            return 1

    fail, unknown, table, report = [], [], [], []
    totals = {}
    for mode in modes:
        res, faults, rel, errors, secs = run_mode(drv, mode, sets, a.jobs)
        ncase = sum(len(v) for v in rel.values())
        seen = {s: set(res.get(s, {})) | set(faults.get(s, {})) for s in rel}
        lost = sum(len(set(rel[s]) - seen[s]) for s in rel)
        nres = sum(1 for s in res for l in res[s].values() for x in l if result_line(x))
        # Cases that produced a result line (for J: the JIT compiled and matched).
        nran = sum(1 for s in res for l in res[s].values() if any(result_line(x) for x in l))
        nfault = sum(len(v) for v in faults.values())
        wild, fault_ex, wild_ex = 0, [], []
        diffs = collections.Counter()
        diff_ex = collections.defaultdict(list)
        sig = collections.Counter(v for s in faults for v in faults[s].values())
        for s in rel:
            for i, f in sorted(faults.get(s, {}).items()):
                if len(fault_ex) < NEX:
                    fault_ex.append("%s#%d %s: %s" % (s, i, f, fmt_case(sets[s][i])))
            for i, lines in res.get(s, {}).items():
                slen = len(subject(sets[s][i]))
                for x in lines:
                    r = result_line(x)
                    if r and is_wild(r[2], r[3], slen):
                        wild += 1
                        if len(wild_ex) < NEX:
                            wild_ex.append("%s#%d %s: %s" % (s, i, x, fmt_case(sets[s][i])))
                        break
        if a.action == "record":
            os.makedirs(EXPECTED, exist_ok=True)
            for s in rel:
                with gzip.open(os.path.join(EXPECTED, "%s.%s.gz" % (s, mode)), "wt",
                               encoding="latin-1", compresslevel=9) as fh:
                    for i in sorted(set(res.get(s, {})) | set(faults.get(s, {}))):
                        fh.write("#%d\n" % i)
                        for x in res.get(s, {}).get(i, []):
                            fh.write(x + "\n")
                        if i in faults.get(s, {}):
                            fh.write("FAULT %d %s\n" % (i, faults[s][i]))
        elif a.action == "check":
            for s in rel:
                path = os.path.join(EXPECTED, "%s.%s.gz" % (s, mode))
                if not os.path.exists(path):
                    unknown.append("no expected output %s" % path)
                    continue
                with gzip.open(path, "rt", encoding="latin-1") as fh:
                    exp, _ = parse(fh.read())
                for i in rel[s]:
                    if i in faults.get(s, {}) or i not in res.get(s, {}):
                        continue
                    got = res[s][i]
                    e = exp.get(i)
                    if e is None:
                        diffs["expected-missing"] += 1
                        continue
                    if got == e:
                        continue
                    kind, off = classify(mode, got, e)
                    diffs[kind] += 1
                    size = len(sets[s][i])
                    gv = ev = None
                    if off:
                        dg = {(r[0], r[1]): r for r in map(result_line, got) if r}
                        de = {(r[0], r[1]): r for r in map(result_line, e) if r}
                        gv = " ".join([dg[off][2]] + dg[off][3]) if off in dg else "none"
                        ev = " ".join([de[off][2]] + de[off][3]) if off in de else "none"
                    diff_ex[kind].append((size, "%s#%d %s" % (s, i, fmt_case(sets[s][i], off, gv, ev))))
        totals[mode] = dict(cases=ncase, ran=nran, results=nres, faults=nfault, wild=wild,
                            lost=lost, errors=len(errors), diffs=dict(diffs),
                            seconds=round(secs, 1), fault_signals=dict(sig))
        print("-- mode %s done %s: %d cases, %d with results, %d results, FAULT %d, WILD %d, "
              "lost %d, differences %d, %.0fs" % (mode, now(), ncase, nran, nres, nfault, wild,
                                                  lost, sum(diffs.values()), secs), flush=True)
        table.append("%-4s %8d %8d %9d %6d %5d %5d %7d %s   %.0fs" % (
            mode, ncase, nran, nres, nfault, wild, lost, len(errors),
            " ".join("%s=%d" % kv for kv in sorted(diffs.items())) or "-", secs))
        if fault_ex:
            report.append("-- %s FAULT (%d; by signal: %s), first %d:" % (
                mode, nfault, dict(sig), len(fault_ex)))
            report += ["   " + x for x in fault_ex]
        if wild_ex:
            report.append("-- %s WILD (%d cases), first %d:" % (mode, wild, len(wild_ex)))
            report += ["   " + x for x in wild_ex]
        for kind in sorted(diff_ex):
            ex = sorted(diff_ex[kind])[:NEX]
            what = {"J-result": "arm64 JIT result differs from x86 (JIT result bug)",
                    "limit": "a resource limit on one side"}.get(kind, "differs from x86")
            report.append("-- %s %s: %d cases (%s), smallest %d:" % (
                mode, kind, diffs[kind], what, len(ex)))
            report += ["   " + x for _, x in ex]
        for e in errors:
            report.append("-- %s driver error: %s" % (mode, e))
        if ncase == 0 or nran == 0:
            unknown.append("mode %s ran zero cases (%d cases sent, %d gave a result%s)" % (
                mode, ncase, nran, "; the JIT compiled nothing" if mode == "J" else ""))
        if lost:
            unknown.append("mode %s: %d cases printed nothing" % (mode, lost))
        if errors:
            fail.append("%s: %d driver errors" % (mode, len(errors)))
        if a.action in ("check", "record") and (nfault or wild):
            fail.append("%s: FAULT %d, WILD %d" % (mode, nfault, wild))

    head = "mode    cases      ran   results  FAULT  WILD  lost  drverr differences-from-x86   time"
    print(head)
    print("\n".join(table))
    print("\n".join(report))
    if a.action == "control":
        nf = sum(t["faults"] for t in totals.values())
        ref = os.path.join(EXPECTED, "control-x86.json")
        if os.path.exists(ref):
            print("x86 reference for this control on this corpus: %s" % json.load(open(ref)))
        if nf == 0:
            fail.append("control found no FAULT: the run cannot detect this fault class here")
    if a.action == "record":
        json.dump(dict(recorded=now(), build=drv, version=ver, modes=modes,
                       corpus_sha256=corpus_hashes(),
                       cases={s: len(l) for s, l in sets.items()}, totals=totals),
                  open(os.path.join(EXPECTED, "manifest.json"), "w"), indent=1)
    verdict = ("UNKNOWN: " + "; ".join(unknown)) if unknown else \
        ("FAIL: " + "; ".join(fail)) if fail else "PASS"
    if unknown and fail:
        verdict += "; FAIL: " + "; ".join(fail)
    print("RESULT %s %s (PCRE2 %s): %s; end %s" % (a.action, drv, ver, verdict, now()))
    summary_out(["### run.py %s, PCRE2 %s" % (a.action, ver), "```", head] + table +
                ["```", "**%s**" % verdict])
    if a.json:
        json.dump(dict(action=a.action, build=drv, version=ver, modes=modes, end=now(),
                       totals=totals, verdict=verdict), open(a.json, "w"), indent=1)
    return 1 if (unknown or fail) else 0


if __name__ == "__main__":
    sys.exit(main())
