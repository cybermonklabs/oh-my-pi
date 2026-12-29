"""run.py <group>: run the group's test files of plan.json, each with the change to the code that its entry names.

An entry: old {file: commit} puts back an older file, put {file: name here} puts a file from this directory, mutate breaks
one place of a source. Expected failures: only = exactly these (each a part of a case's name), expect = at least these,
count = this many, report = print the matching lines and judge nothing. The tree is put back after each entry.
"""
import json
import os
import pathlib
import re
import shutil
import subprocess
import sys
import tempfile
import time

HERE = pathlib.Path(__file__).resolve().parent
TREE = HERE.parent.parent
OUT = pathlib.Path(os.environ["LP_OUT"])
OUT.mkdir(parents=True, exist_ok=True)
git = lambda *args: subprocess.run(["git", "-C", str(TREE), *args], check=True, capture_output=True).stdout
bad, lines = 0, []
for entry in json.loads((HERE / "plan.json").read_text()):
    if entry["group"] != sys.argv[1]:
        continue
    name, test, problem = entry["name"], entry["test"], ""
    for file, commit in entry.get("old", {}).items():
        (TREE / file).write_bytes(git("show", f"{commit}:{file}"))
    for file, source in entry.get("put", {}).items():
        shutil.copyfile(HERE / source, TREE / file)
    if change := entry.get("mutate"):
        source = TREE / change["source"]
        text = source.read_text()
        if text.count(change["old"]) == 1:
            source.write_text(text.replace(change["old"], change["new"]))
        else:
            problem = f"{text.count(change['old'])} places match the code to break"
    log, started = "", time.monotonic()
    if not problem:
        home = tempfile.mkdtemp(prefix="lp-", dir="/tmp")
        os.chmod(home, 0o755)
        os.mkdir(f"{home}/tmp", 0o755)
        env = [f"PATH={os.environ['PATH']}", f"HOME={home}", f"TMPDIR={home}/tmp", "LANG=C.UTF-8", "TERM=xterm-256color"]
        if chrome := os.environ.get("PUPPETEER_EXECUTABLE_PATH"):
            env.append(f"PUPPETEER_EXECUTABLE_PATH={chrome}")
        package, file = (".", f"./{test}") if test.startswith("scripts/") else ("/".join(test.split("/")[:2]), "/".join(test.split("/")[2:]))
        command = [*(["sudo"] if entry.get("root") else []), "env", "-i", *env, "bun", "test", "--isolate", file]
        if entry.get("filter"):
            command += ["-t", entry["filter"]]
        try:
            run = subprocess.run(command, cwd=TREE / package, stdout=subprocess.PIPE, stderr=subprocess.STDOUT, timeout=900)
            log = run.stdout.decode(errors="replace") + f"\nexit {run.returncode}\n"
        except subprocess.TimeoutExpired as error:
            log = (error.stdout or b"").decode(errors="replace")
            problem = "ran for more than 900 s"
        subprocess.run(["sudo", "rm", "-rf", home], check=False)
    (OUT / (re.sub(r"[^\w.-]+", "-", name) + ".log")).write_text(log)
    for file in {*entry.get("old", {}), *entry.get("put", {}), *([change["source"]] if change else [])}:
        if git("ls-files", "--", file):
            git("checkout", "--", file)
        else:
            (TREE / file).unlink()
    failed = sorted({re.sub(r" \[[\d.]+ms\]$", "", line[7:]) for line in log.splitlines() if line.startswith("(fail) ")})
    passed = sum(line.startswith("(pass) ") for line in log.splitlines())
    skipped = sum(line.startswith("(skip) ") for line in log.splitlines())
    if not problem and not re.search(r"^Ran \d+ tests? across", log, re.M):
        problem = "no summary of a finished run"
    elif not problem and "report" not in entry and passed + len(failed) == 0:
        problem = "no case ran"
    parts = entry.get("only", entry.get("expect", []))
    missing = [part for part in parts if not any(part in case for case in failed)]
    more = [case for case in failed if "only" in entry and not any(part in case for part in parts)]
    if problem:
        verdict = f"UNKNOWN ({problem})"
    elif "report" in entry:
        verdict = "REPORT"
    elif "count" in entry:
        verdict = "as expected" if len(failed) == entry["count"] else f"NOT AS EXPECTED: {entry['count']} should fail"
    else:
        verdict = "as expected" if not missing and not more else f"NOT AS EXPECTED: not failed {missing}, failed too {more}"
    bad += verdict not in ("as expected", "REPORT")
    lines.append(f"{name}: {verdict}; {passed} pass, {len(failed)} fail, {skipped} skip, {time.monotonic() - started:.0f} s")
    lines += [f"    fail: {case}" for case in failed]
    if "report" in entry:
        lines += [f"    {line}" for line in log.splitlines() if re.search(entry["report"], line)][:60]
    print("\n".join(lines[-1 - len(failed):]) if "report" not in entry else "\n".join(lines), flush=True)
text = "\n".join(lines) + f"\n\n{bad} not as expected\n"
(OUT / f"summary-{sys.argv[1]}.txt").write_text(text)
with open(os.environ["GITHUB_STEP_SUMMARY"], "a") as summary:
    summary.write(f"```\n{text}```\n")
raise SystemExit(1 if bad or not lines else 0)
