#!/usr/bin/env python3
"""The PostgreSQL row's file list and its guards (ts.sh pg, sami-checks.yml's ts-pg job).

The session store of the product runs on PostgreSQL (`agents-postgres`, POSTGRES_16), and until this
row no check ran one: ts.sh sql gives two files a MariaDB service, and every other file that needs a
server skips its server cases in ts-ca, which has none. On 2026-12-29, in run 52495798230 of the
closing head, 1,476 PostgreSQL cases skipped and 20 ran.

  pg.py files <tree> [<shard> <shards>]   the row's files, one per line, under packages/coding-agent
  pg.py check <tree> <res dir> <shard> <shards>   the guards, after the shard's `bun test` runs
  pg.py names                             every variable this row sets, one per line; ts.sh builds
                                          the environment of `bun test` from it

The list is found in the tree, not written here: a file is in the row when it names one of the
variables this row sets (PROVIDED), or when it imports, at any depth, a file under test/ that names
one. So a new test file joins the row by itself. `files` without a shard prints the whole list.

The guards, each able to fail (see `pg.py selftest`):
  A. a skip line of the output names a variable this row sets: the case found no server;
  B. a file of this shard's list has no case that ran: it was not run, or every case of it skipped;
  C. a skipped case whose name holds `postgres` (or `pg`), where ALLOWED does not say why.
A run that reports no case at all is UNKNOWN, not a pass: the guards say so and fail.
"""
import os
import re
import sys
import xml.etree.ElementTree as ET

# The variables sami-checks.yml's ts-pg job sets for its test step. A case that skips for one of
# these found no server where this row gives one, which is guard A.
PROVIDED = (
    "OMP_TEST_SQL_POSTGRES_URL",
    "OMP_TEST_SQL_POSTGRES_ADMIN_URL",
    "OMP_TEST_SQL_POSTGRES_C_URL",
    "OMP_TEST_SQL_POSTGRES_ASCII_URL",
    "OMP_TEST_SQL_POSTGRES_LATIN1_URL",
    "OMP_TEST_SQL_POSTGRES_NO_PLPGSQL_URL",
)
# The PostgreSQL-named cases this row may leave skipped, each with the reason it cannot run here.
# A skipped case whose name holds postgres and matches none of these turns the row red (guard C),
# so a case that stops running because its server went missing is seen the day it happens.
ALLOWED = (
    (re.compile(r"transaction_timeout", re.I),
     "transaction_timeout: PostgreSQL 17 and later, and this row's server is 16"),
    (re.compile(r"pgbouncer", re.I), "OMP_TEST_PGBOUNCER_DSN: no PgBouncer in this job"),
    (re.compile(r"\bstandby\b|\breplica\b", re.I), "OMP_TEST_SQL_POSTGRES_STANDBY_URL: no standby in this job"),
    (re.compile(r"pool(ed|er|4)?\b.*\b(limit|four|pooler)|pgbouncer", re.I),
     "OMP_TEST_SQL_POSTGRES_POOL4_URL / _POOLER: no pooler in this job"),
    (re.compile(r"mysql|maria", re.I), "the MySQL half of a pair: this job has no MySQL server"),
    (re.compile(r"\bredis\b", re.I), "OMP_TEST_REDIS_URL: no Redis in this job"),
)
TEST_FILE = re.compile(r"\.test\.tsx?$")
IMPORT = re.compile(r"""(?:from|import|require|import\s*\()\s*["'](\.[^"']+)["']""")
SKIP_LINE = re.compile(r"\(skip\)|skipped:")
PKG = "packages/coding-agent"


# A skipped case is read in the test's own source: the condition of the nearest `skipIf` above its
# name decides, so no pattern of names can silence a file by mistake.
CONDITIONS = (
    (re.compile(r'adapter\s*!==\s*"mysql"'),
     'skipIf(adapter !== "mysql"): a MySQL case of a loop whose describe carries the adapter into the name'),
    (re.compile(r'adapter\s*!==\s*"sqlite"'),
     'skipIf(adapter !== "sqlite"): a SQLite case of a loop whose describe carries the adapter into the name'),
    (re.compile(r"OWN_PROCESS_PROBE"),
     "skipIf(OWN_PROCESS_PROBE ...): an own-process probe, which runs in the child process the test starts"),
)


# Variables the row also sets, and which no test file's membership of the row depends on: PROVIDED
# chooses the files, so a name added there would move files between the shards.
ALSO_SET = (
    "OMP_TEST_POSTGRES_DSN",  # session-storage-postgres-pool.test.ts; the server writes it
    "OMP_TEST_SQL_SOAK_MS",  # sql-session-storage-deadlock-soak.test.ts; the row gives it 20 s
)


def env_names(source):
    """Each identifier of the file that holds an environment variable, with that variable's name."""
    out = {}
    for m in re.finditer(r"\bconst\s+(\w+)\s*=[^;\n]*process\.env\.(\w+)", source):
        out[m.group(1)] = m.group(2)
    for m in re.finditer(r"\bconst\s+(\w+)\s*=[^;\n]*process\.env\[\"(\w+)\"\]", source):
        out[m.group(1)] = m.group(2)
    return out


def _condition_at(source, at):
    """The text in the `skipIf` closest above a place in the source."""
    head = source.rfind("skipIf(", max(0, at - 2600), at)
    if head < 0:
        return None
    depth, i = 0, head + len("skipIf(") - 1
    while i < len(source):
        if source[i] == "(":
            depth += 1
        elif source[i] == ")":
            depth -= 1
            if depth == 0:
                return source[head + len("skipIf(") : i]
        i += 1
    return None


def case_conditions(source, case):
    """Each `skipIf` that can hold this case: the name is found in the source, and a name that a
    variable holds is followed to the places that variable is used as a case's name."""
    title = case.split(" > ")[-1].strip()
    for piece in (title, title.split(" (")[0], title[:60], title[:40], title[:24]):
        piece = piece.strip()
        if len(piece) < 12:
            continue
        found = False
        at = source.find(piece)
        while at >= 0:
            found = True
            line = source[source.rfind("\n", 0, at) + 1 : source.find("\n", at)]
            named = re.match(r"\s*(?:const|let|var)\s+(\w+)\s*=", line)
            if named:
                for use in re.finditer(r"\b%s\b\s*," % re.escape(named.group(1)), source):
                    yield _condition_at(source, use.start())
            else:
                yield _condition_at(source, at)
            at = source.find(piece, at + 1)
        if found:
            return


def condition_for(tree, path, case, provided=None):
    """The reason the test itself gives for skipping this case, or None when it gives none."""
    provided = tuple(PROVIDED) + ALSO_SET if provided is None else provided
    try:
        with open(os.path.join(tree, PKG, path), encoding="utf-8") as fh:
            source = fh.read()
    except OSError:
        return None
    names = env_names(source)
    for condition in case_conditions(source, case):
        if condition is None:
            continue
        for pattern, why in CONDITIONS:
            if pattern.search(condition):
                return why
        # A condition that reads an environment variable this job does not set: name the variable,
        # and say in the open that the case did not run on PostgreSQL.
        wanted = [names[i] for i in set(re.findall(r"\b\w+\b", condition)) if i in names]
        wanted += re.findall(r"process\.env\.(\w+)", condition)
        missing = sorted({v for v in wanted if v not in provided})
        if missing:
            return ("skipIf(%s): %s is not set in this job, so this case did not run on PostgreSQL"
                    % (" ".join(condition.split())[:80], ", ".join(missing)))
    return None


def sources(tree):
    out = {}
    for dirpath, _, names in os.walk(os.path.join(tree, PKG, "test")):
        for name in names:
            if name.endswith((".ts", ".tsx")):
                path = os.path.join(dirpath, name)
                rel = os.path.relpath(path, os.path.join(tree, PKG))
                try:
                    out[rel] = open(path, encoding="utf-8", errors="replace").read()
                except OSError as e:
                    print(f"::error::{rel}: {e}")
    return out


def row_files(tree):
    """The row's test files: those that name a PROVIDED variable, and those that reach one through
    helper files they import, at any depth. Sorted, as the shards split them by index."""
    src = sources(tree)
    reach = {p for p, s in src.items() if any(v in s for v in PROVIDED)}
    helpers = {p for p in reach if not TEST_FILE.search(p)}
    while True:
        grown = set()
        for p, s in src.items():
            if p in reach:
                continue
            base = os.path.dirname(p)
            for m in IMPORT.finditer(s):
                target = os.path.normpath(os.path.join(base, m.group(1)))
                if any(c in helpers for c in (target, target + ".ts", target + ".tsx", target + "/index.ts")):
                    grown.add(p)
                    break
        if not grown:
            break
        reach |= grown
        helpers |= {p for p in grown if not TEST_FILE.search(p)}
    return sorted(p for p in reach if TEST_FILE.search(p))


def shard_of(files, shard, shards):
    return [f for i, f in enumerate(files) if i % shards + 1 == shard]


def cases(res_dir, shard, shards):
    """Every case of this shard's reports: (file, full name, kind). A retry's report is left out:
    the first attempt holds what ran."""
    logs = os.path.join(res_dir, "logs")
    mark = f"ts-pg-shard_{shard}_{shards}"
    out, reports, unreadable = [], 0, []
    for name in sorted(os.listdir(logs)) if os.path.isdir(logs) else []:
        if not name.startswith(mark) or not name.endswith(".xml") or ".retry" in name:
            continue
        try:
            root = ET.parse(os.path.join(logs, name)).getroot()
        except ET.ParseError as e:
            unreadable.append(f"{name}: {e}")
            continue
        reports += 1

        def walk(node, parents):
            for child in node:
                if child.tag == "testsuite":
                    yield from walk(child, parents + [child.get("name") or ""])
                elif child.tag == "testcase":
                    kind = ("skipped" if child.find("skipped") is not None else
                            "failed" if child.find("failure") is not None else "ok")
                    yield (child.get("file") or "", " > ".join(parents + [child.get("name") or ""]), kind)
        out += list(walk(root, []))
    return out, reports, unreadable


def skip_lines(res_dir, shard, shards):
    """The skip prints of this shard's `bun test` output: a case that found no server says so there."""
    logs = os.path.join(res_dir, "logs")
    mark = f"ts-pg-shard_{shard}_{shards}"
    out = []
    for name in sorted(os.listdir(logs)) if os.path.isdir(logs) else []:
        if name.startswith(mark) and name.endswith(".log"):
            for line in open(os.path.join(logs, name), encoding="utf-8", errors="replace"):
                if SKIP_LINE.search(line):
                    out.append(line.rstrip())
    return out


def allowed_for(name):
    for pattern, why in ALLOWED:
        if pattern.search(name):
            return why
    return None


def check(tree, res_dir, shard, shards):
    files = shard_of(row_files(tree), shard, shards)
    found, reports, unreadable = cases(res_dir, shard, shards)
    per = {f: {"ok": 0, "failed": 0, "skipped": 0} for f in files}
    other = {}
    for path, name, kind in found:
        (per if path in per else other).setdefault(path, {"ok": 0, "failed": 0, "skipped": 0})[kind] += 1
    bad = []
    for line in unreadable:
        bad.append(f"a report of this shard could not be read, so its cases are unknown: {line}")
    # The instrument must say when it enumerated nothing, rather than read an empty set as a pass.
    if not files:
        bad.append(f"the file list of shard {shard}/{shards} is empty: the row ran nothing")
    if reports == 0:
        bad.append(f"no JUnit report of shard {shard}/{shards} is in {os.path.join(res_dir, 'logs')}: nothing was read")
    if found and not any(k == "ok" for _, _, k in found):
        bad.append(f"no case of shard {shard}/{shards} ran: {len(found)} cases, none of them a pass")
    # A. a server this row sets was missing where a case looked for it.
    for line in skip_lines(res_dir, shard, shards):
        for var in PROVIDED:
            if var in line:
                bad.append(f"a case skipped for {var}, which this job sets: {line.strip()[:200]}")
    # B. every file of the list must have run something, unless each of its cases may skip here.
    for f in files:
        counts, mine = per[f], [n for path, n, _ in found if path == f]
        if counts["ok"] + counts["failed"] == 0:
            why = {allowed_for(n) or condition_for(tree, f, n) for n in mine}
            if None in why or not mine:
                bad.append(f"{f}: {counts['skipped']} case(s), none of them ran "
                           f"(the file was not run, or every case of it skipped)")
            else:
                print(f"NOTE {f}: no case ran, each allowed: {'; '.join(sorted(why))}")
    # C. each PostgreSQL case that skipped, with no reason this row allows. Per case: a file that lost
    # some of its PostgreSQL cases and kept others must be red too.
    for path, name, kind in found:
        if (kind == "skipped" and re.search(r"postgres|\bpg\b", name.replace(path, ""), re.I)
                and allowed_for(name) is None and condition_for(tree, path, name) is None):
            bad.append(f"{path}: a PostgreSQL case skipped and nothing allows it: {name.replace(path + ' > ', '')[:300]}")
    ran = sum(c["ok"] + c["failed"] for c in per.values())
    skipped = sum(c["skipped"] for c in per.values())
    # The summary line is this check's own witness: a reader sees what it enumerated. A shard that
    # enumerated nothing must END red, not print a line that reads like a clean one.
    if ran == 0:
        bad.append(f"NOT RUN: no case of shard {shard}/{shards} ran "
                   f"({len(files)} files, {reports} reports, {skipped} skipped): this is no result")
    print(f"PG shard {shard}/{shards}: {len(files)} files, {reports} reports, {ran} case(s) ran, "
          f"{sum(c['failed'] for c in per.values())} failed, {skipped} skipped")
    with open(os.path.join(res_dir, f"pg-files-{shard}.tsv"), "w", encoding="utf-8") as out:
        out.write("file\tran\tpassed\tfailed\tskipped\n")
        for f in files:
            c = per[f]
            out.write(f"{f}\t{c['ok'] + c['failed']}\t{c['ok']}\t{c['failed']}\t{c['skipped']}\n")
    for line in bad[:60]:
        print(f"::error title=ts-pg::{line}")
    if other:
        print(f"NOTE {len(other)} file(s) of the reports are not in this shard's list (a helper's own cases, say)")
    return 1 if bad else 0


def selftest():
    """Each guard is shown failing, and shown quiet on the case it must not fail on."""
    import json
    import shutil
    import tempfile
    d = tempfile.mkdtemp(prefix="pg-selftest.")
    bad = []

    def write(rel, body):
        p = os.path.join(d, "tree", PKG, rel)
        os.makedirs(os.path.dirname(p), exist_ok=True)
        open(p, "w", encoding="utf-8").write(body)

    def report(unit, rows):
        p = os.path.join(d, "res", "logs", f"ts-pg-shard_1_1_{unit}.junit.xml")
        os.makedirs(os.path.dirname(p), exist_ok=True)
        body = "".join(
            f'<testcase name="{n}" classname="d" file="{f}" time="0.1">'
            + {"skipped": "<skipped/>", "failed": "<failure/>"}.get(k, "") + "</testcase>"
            for f, n, k in rows)
        open(p, "w", encoding="utf-8").write(f'<testsuites name="bun test"><testsuite name="t">{body}</testsuite></testsuites>')

    def run(label, want_rc, rows, log=""):
        shutil.rmtree(os.path.join(d, "res"), ignore_errors=True)
        report("part_1_1", rows)
        if log:
            open(os.path.join(d, "res", "logs", "ts-pg-shard_1_1_part_1_1.log"), "w", encoding="utf-8").write(log)
        rc = check(os.path.join(d, "tree"), os.path.join(d, "res"), 1, 1)
        if rc != want_rc:
            bad.append(f"{label}: exit {rc}, want {want_rc}")

    write("test/session/a.test.ts", 'const u = process.env.OMP_TEST_SQL_POSTGRES_URL;\n')
    write("test/session/fixture.ts", 'export const u = process.env.OMP_TEST_SQL_POSTGRES_URL;\n')
    write("test/session/b.test.ts", 'import { u } from "./fixture";\nconsole.log(u);\n')
    files = row_files(os.path.join(d, "tree"))
    if files != ["test/session/a.test.ts", "test/session/b.test.ts"]:
        bad.append(f"the list reads {files}: a file that names the variable and one that imports a helper naming it")
    green = [("test/session/a.test.ts", "the store on postgres keeps a row", "ok"),
             ("test/session/b.test.ts", "the store on postgres keeps a row", "ok"),
             ("test/session/b.test.ts", "the store on mysql keeps a row", "skipped")]
    run("the control: every file ran, the MySQL half skipped", 0, green)
    run("A: a case found no server", 1, green,
        log="(skip) the store on postgres > skipped: OMP_TEST_SQL_POSTGRES_URL is not set\n")
    run("B: a file of the list ran nothing", 1, green[:1] + [("test/session/b.test.ts", "x", "skipped")])
    run("B: a file of the list is missing from the report", 1, green[:1])
    run("C: one PostgreSQL case skipped with no reason, beside others that ran", 1,
        green[:2] + [("test/session/a.test.ts", "the store on postgres reconnects", "skipped")])
    run("B: a file whose every case may skip here (a standby)", 0,
        green[:1] + [("test/session/b.test.ts", "the store on its standby answers reads", "skipped")])
    run("C: a PgBouncer case may skip", 0, green + [("test/session/a.test.ts", "postgres through PgBouncer", "skipped")])
    shutil.rmtree(os.path.join(d, "res"), ignore_errors=True)
    os.makedirs(os.path.join(d, "res", "logs"))
    if check(os.path.join(d, "tree"), os.path.join(d, "res"), 1, 1) != 1:
        bad.append("a run with no report at all read as a pass")
    run("a shard that ran no case at all is NOT RUN, not a pass", 1,
        [("test/session/a.test.ts", "the store on postgres keeps a row", "skipped"),
         ("test/session/b.test.ts", "the store on postgres keeps a row", "skipped")])
    run("a report holding no case at all is NOT RUN", 1, [])
    shutil.rmtree(d, ignore_errors=True)
    print(json.dumps({"pg.py selftest": "FAIL" if bad else "PASS", "findings": bad}, indent=2))
    return 1 if bad else 0


def main(argv):
    if len(argv) >= 2 and argv[1] == "selftest":
        return selftest()
    if len(argv) >= 2 and argv[1] == "names":
        # One home for the names. ts.sh's bunrun runs `env -i`, so a name it does not pass on never
        # reaches `bun test` and every test reads it as unset. In run 52562891751 the job set
        # OMP_TEST_SQL_SOAK_MS and OMP_TEST_POSTGRES_DSN, ts.sh's own list held neither, and the
        # soak reported "runs 8 workers for 0 ms on postgres", 3 cases, none of them run.
        print("\n".join(tuple(PROVIDED) + ALSO_SET))
        return 0
    if len(argv) >= 3 and argv[1] == "files":
        files = row_files(argv[2])
        if len(argv) >= 5:
            files = shard_of(files, int(argv[3]), int(argv[4]))
        print("\n".join(files))
        return 0
    if len(argv) == 6 and argv[1] == "check":
        return check(argv[2], argv[3], int(argv[4]), int(argv[5]))
    print(__doc__)
    return 2


if __name__ == "__main__":
    sys.exit(main(sys.argv))
