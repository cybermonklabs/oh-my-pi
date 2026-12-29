"""
Change tracking and the started program's surroundings in a real omp program (INFRA-8609, scratch).

usage: python3 -I track.py <omp> <label> <mode cases|nice|many> <out.jsonl> [--omp-nice N] [--fill GiB]

A scripted model (stub.py, mode script) has the agent call the bash tool; an extension (track-ext.ts) records each
result. Every case has a directory of its own in a Git worktree. What a case reports in details.changes is compared
with what is on the disk (the case's files before the session, and at its end), so a report is judged against the
disk and not only against another program's report. One JSON object per line goes to <out.jsonl>:
  case   {id, exit, text, changes, truth, ok, wrong, command, ms}
  probe  {id, ...}    what a started program saw (cases whose id starts with "see-")
  state  {at, ...}    omp's own threads, descriptors, seccomp fields and children
  nice / round / rpc / error
"""
import collections
import json
import os
import re
import resource
import shutil
import signal
import socket
import stat
import subprocess
import sys
import threading
import time

here = os.path.dirname(os.path.abspath(__file__))
omp, label, mode, out_path = sys.argv[1:5]
opt = {sys.argv[i]: sys.argv[i + 1] for i in range(5, len(sys.argv) - 1) if sys.argv[i].startswith("--")}
param = opt.get("--omp-nice", "0")
omp_nice = 0 if mode == "limit" else int(param)
base = os.path.realpath(os.path.join(os.environ["TRACK_BASE"], f"{label}-{mode}-{param}"))
os.makedirs(base)
home, proj, tmp = (os.path.join(base, d) for d in ("home", "proj", "tmp"))
agent_dir = os.path.join(home, ".omp", "agent")
for d in (home, proj, tmp, agent_dir):
    os.makedirs(d)
subprocess.run(["git", "init", "-q", proj], check=True)
rec_file = os.path.join(base, "records.jsonl")
sees = os.path.join(tmp, "sees")
os.makedirs(sees)
early = os.environ.get("EARLY", "")
out_f = open(out_path, "w")


def out(kind, **data):
    out_f.write(json.dumps({"kind": kind, "label": label, "mode": mode, **data}) + "\n")
    out_f.flush()


cmd_flags = ["--mode", "rpc", "--no-extensions", "--no-skills", "--no-lsp", "--model", "forkstub/fork-stub"]
if not label.startswith("published"):
    cmd_flags.append("--offline")

# ---------------------------------------------------------------- cases

cases: dict[str, dict] = {}
groups: dict[str, list] = collections.defaultdict(list)


def add(id, command, files=None, group="main", timeout=None, truth=True, expect=None, where=None):
    """A case: `files` {name: text or (text, mode)} exist before; `expect` {file: text} replaces the comparison with the disk."""
    assert id not in cases, id
    root = os.path.join(proj, where or id)
    os.makedirs(root, exist_ok=True)
    before = {}
    for name, text in (files or {}).items():
        text, perm = text if isinstance(text, tuple) else (text, 0o644)
        path = os.path.join(root, name)
        os.makedirs(os.path.dirname(path), exist_ok=True)
        with open(path, "w") as f:
            f.write(text)
        os.chmod(path, perm)
        before[name] = text
    args = {"command": f": case {id}\ncd {root}\n{command}"}
    if timeout:
        args["timeout"] = timeout
    cases[id] = {"root": root, "before": before, "truth": truth, "expect": expect, "command": command, "args": args, "group": group}
    groups[group].append([{"name": "bash", "args": args}])


FILES = {"kept": "kept\n", "old": "old\n", "gone": "gone\n", "grown": "grown\n"}
# No quote and no dollar: it goes inside any quoting. By programs, not by omp's builtins.
COMBO = (
    "echo new > made; echo edited > kept; /bin/mv old moved; /bin/ln kept linked; /bin/ln -s kept sym; /bin/rm gone; "
    "/bin/mkdir dir; echo in > dir/in; echo more >> grown; :"
)
SEE = (
    "echo ==status; /bin/cat /proc/self/status; echo ==stat; /bin/cat /proc/self/stat; echo ==ownstat; /bin/cat /proc/$$/stat; "
    "echo ==fd; /bin/ls -l /proc/self/fd; echo ==ownfd; /bin/ls -l /proc/$$/fd; echo ==ulimit; ulimit -a; echo ==ulimith; ulimit -Ha; "
    "echo ==umask; umask; echo ==oom; /bin/cat /proc/self/oom_score_adj; echo ==cwd; /bin/pwd -P; echo ==env; /usr/bin/env; "
    "echo ==nice; /usr/bin/nice; echo ==more; /bin/cat /proc/self/timerslack_ns /proc/self/coredump_filter /proc/self/cgroup"
)


def py(code):
    return f"/usr/bin/python3 -I -c '{code}'"


def tracking_cases():
    f = dict(FILES)
    # One change each, by a program.
    add("create", py('open("made","w").write("new\\n")'), f)
    add("overwrite", py('open("kept","w").write("edited\\n")'), f)
    add("append", py('open("grown","a").write("more\\n")'), f)
    add("truncate", py('import os; os.truncate("kept", 2)'), f)
    add("rename", "/bin/mv old moved", f)
    add("rename-over", "/bin/mv old kept", f)
    add("rename-dir", "/bin/mv d e", {**f, "d/one": "1\n", "d/two": "2\n"})
    add("hard-link", "/bin/ln kept linked", f)
    add("symlink", "/bin/ln -s kept sym", f)
    add("through-symlink", "/bin/ln -s kept sym; /bin/sh -c 'echo edited > sym'", f)
    add("remove", "/bin/rm gone", f)
    add("mkdir", "/bin/mkdir -p a/b; /bin/sh -c 'echo x > a/b/c'; /bin/rmdir --ignore-fail-on-non-empty a/b", f)
    add("copy", "/bin/cp kept copy; /bin/cp old kept", f)
    add("touch-empty", "/usr/bin/touch empty", f)
    add("sed-in-place", "/bin/sed -i s/kept/edited/ kept", f)
    add("dd", "/bin/dd if=kept of=made status=none", f)
    add("temp-replace", py('import os; open("t","w").write("edited\\n"); os.replace("t","kept")'), f)
    add("back-again", "/bin/sh -c 'echo x > kept; echo kept > kept'", f)
    add("threads", py('import threading as t; w=lambda i: open(f"t{i}","w").write(f"{i}\\n"); l=[t.Thread(target=w,args=(i,)) for i in range(16)]; [x.start() for x in l]; [x.join() for x in l]'), f)
    add("git", "/usr/bin/git init -q .; /usr/bin/git -c user.name=t -c user.email=t@t add kept; /usr/bin/git -c user.name=t -c user.email=t@t commit -qm m; echo changed > kept; /usr/bin/git checkout -q -- kept; echo $?", f, truth=False)
    add("node", "node -e 'require(\"fs\").writeFileSync(\"made\",\"new\\n\")'", f)
    # The same set of changes, by ways of starting a program.
    ways = {
        "sh": "/bin/sh -c 'X'",
        "script-args": "/bin/sh -c 'eval \"$1\"' sh 'X'",
        "grandchild": "/bin/sh -c '/bin/sh -c \"X\"; :'",
        "great-grandchild": "/bin/sh -c '/bin/sh -c \"/bin/sh -c \\\"X\\\"; :\"; :'",
        "env-i": "/usr/bin/env -i /bin/sh -c 'X'",
        "env-i-grandchild": "/usr/bin/env -i /bin/sh -c '/bin/sh -c \"X\"; :'",
        "python-child": "/usr/bin/python3 -I -c 'import subprocess; subprocess.run([\"/bin/sh\",\"-c\",\"X\"])'",
        "python-fork": "/usr/bin/python3 -I -c 'import subprocess; subprocess.run([\"/bin/sh\",\"-c\",\"X\"],preexec_fn=lambda:None)'",
        "setsid": "/usr/bin/setsid -w /bin/sh -c 'X'",
        "subshell": "(/bin/sh -c 'X')",
        "exec": "(exec /bin/sh -c 'X')",
        "substitution": "v=$(/bin/sh -c 'X'); echo \"[$v]\"",
        "background-wait": "/bin/sh -c '/bin/sleep 0.2; X' & wait",
        "background-fifo": "/bin/mkfifo p; (/bin/sleep 0.1; /bin/cat p) & /bin/sh -c 'X' > p & wait; /bin/rm p",
        "time": "time /bin/sh -c 'X'",
        "time-l": "time -l /bin/sh -c 'X'",
        "pipe-in": "echo in | /bin/sh -c '/bin/cat; X'",
        "xargs": "echo made2 | /usr/bin/xargs -n1 /usr/bin/touch; /bin/sh -c 'X'",
        "stopped": "/bin/sh -c 'kill -STOP $$; X' & /bin/sleep 0.3; kill -CONT $!; wait",
        "killed-by-itself": "/bin/sh -c 'X; kill -9 $$'; echo $?",
        "env-prefix": "A=1 B=2 /bin/sh -c 'X'",
    }
    for name, command in ways.items():
        add(f"way-{name}", command.replace("X", COMBO), f)
    # The parent exits before its child writes; the call goes on until after the write.
    add("orphan", "/bin/sh -c '(/bin/sh -c \"/bin/sleep 0.3; " + COMBO + "\") & exit 0'; /bin/sleep 0.8", f)
    add("orphan-setsid", "/bin/sh -c '/usr/bin/setsid /bin/sh -c \"/bin/sleep 0.3; " + COMBO + "\" & exit 0'; /bin/sleep 0.8", f)
    # Scripts.
    add("script-without-shebang", "./s; echo $?", {**f, "s": (COMBO + "\necho by-$0 > zero\n", 0o755)})
    add("script-shebang-sh", "./s one two; echo $?", {**f, "s": ("#!/bin/sh\n" + COMBO + "\necho $# $2 > count\n", 0o755)})
    add("script-shebang-python", "./s; echo $?", {**f, "s": ('#!/usr/bin/python3 -I\nopen("made","w").write("new\\n")\n', 0o755)})
    add("script-shebang-env", "./s; echo $?", {**f, "s": ('#!/usr/bin/env python3\nopen("made","w").write("new\\n")\n', 0o755)})
    add("script-in-path", "PATH=$PWD:$PATH; s; echo $?", {**f, "s": ("#!/bin/sh\n" + COMBO + "\n", 0o755)})
    # Pipelines and jobs.
    add("pipe-both", "/bin/sh -c 'echo x > a; echo through' | /bin/sh -c '/bin/cat > b'", f)
    add("pipe-three", "/bin/sh -c 'echo 1 > a; echo t' | /usr/bin/tee b | /bin/sh -c '/bin/cat > c; echo 3 >> c'", f)
    add("job-wait", "/bin/sh -c '/bin/sleep 0.2; echo x > made' & wait; echo $?", f)
    add("job-no-wait", "/bin/sh -c '/bin/sleep 0.4; echo x > late' & echo started", f, truth=False)
    add("job-no-wait-next", "/bin/sleep 0.8; /bin/sh -c 'echo y > next'; echo done", f, truth=False)
    add("coproc-many", "for i in 1 2 3 4 5 6 7 8; do /bin/sh -c \"echo $i > j$i\" & done; wait", f)
    # Descriptors.
    add("process-substitution", "/bin/sh -c '/bin/cat \"$1\" > made' sh <(echo x); echo $?", f)
    add("process-substitution-two", "/bin/sh -c '/bin/cat \"$1\" \"$2\" > made' sh <(echo x) <(/bin/echo y); echo $?", f)
    add("process-substitution-out", "/bin/sh -c 'echo x > made; echo y > \"$1\"' sh >(/bin/cat > other); echo $?; /bin/sleep 0.2", f)
    for n in [*range(5, 31), 63]:
        add(f"fd-{n}", f"/bin/sh -c 'echo x > made' {n}>log; echo $?", f)
    loop = "for n in $(seq 3 200); do eval \"WAY 'echo x > made$n' $n>log\" WAIT; s=$?; [ $s = 0 ] || echo \"fd $n: status $s\"; done; echo end"
    add("fds-3-200", loop.replace("WAY", "/bin/sh -c").replace("WAIT", ""), f)
    add("fds-3-200-time", loop.replace("WAY", "time -l /bin/sh -c").replace("WAIT", "2>/dev/null"), f)
    add("fds-3-200-job", "for n in $(seq 3 200); do eval \"/bin/sh -c 'echo x > made$n' $n>log &\"; wait $!; s=$?; [ $s = 0 ] || echo \"fd $n: status $s\"; done; echo end", f)
    add("fds-close", "for n in $(seq 3 200); do eval \"/bin/sh -c 'echo x > made$n' $n>&-\"; s=$?; [ $s = 0 ] || echo \"fd $n: status $s\"; done; echo end", f)
    # The same numbers for a FIFO that only the child may open: the child that opens its redirections itself.
    add("fds-3-200-fifo", "/bin/mkfifo p; for n in $(seq 3 200); do /bin/cat p > /dev/null & eval \"/bin/sh -c 'echo x > made$n' $n>p &\"; wait $!; s=$?; [ $s = 0 ] || echo \"fd $n: status $s\"; wait; done; echo end; /bin/rm p", f, timeout=120)
    add("fds-twelve", "/bin/sh -c 'echo x > made; echo a >&14' 3>l3 4>l4 5>l5 6>l6 7>l7 8>l8 9>l9 10>l10 11>l11 12>l12 13>l13 14>l14; echo $?", f)
    for n in [3, 4, 5, 6, 7, 8, 10, 12, 16, 20, 32, 64, 256]:
        add(f"nofile-{n}", f"(ulimit -n {n}; /bin/sh -c 'echo x > made'; echo $?)", f)
    add("nofile-soft-8", "(ulimit -Sn 8; /bin/sh -c 'echo x > made'; echo $?)", f)
    add("nofile-8-fd-7", "(ulimit -n 8; /bin/sh -c 'echo x > made' 7>log; echo $?)", f)
    add("nproc-1", "(ulimit -u 1; /bin/sh -c 'echo x > made'; echo $?)", f)
    add("as-200m", "(ulimit -v 200000; /bin/sh -c 'echo x > made'; echo $?)", f)
    add("fsize-0", "(ulimit -f 0; /bin/sh -c 'echo x > made'; echo $?)", f)
    # Programs that do not start.
    add("missing", "./nope; echo $?; nope-nope; echo $?", f)
    add("not-executable", "./kept; echo $?", f)
    add("a-directory", "./d; echo $?", {**f, "d/x": "x\n"})
    add("missing-interpreter", "./s; echo $?", {**f, "s": ("#!/nope/nope\necho x > made\n", 0o755)})
    add("garbage-elf", "./s; echo $?", {**f, "s": ("\x7fELF garbage\n", 0o755)})
    add("argument-too-long", "/bin/true \"$(printf '%0200000d' 1)\"; echo $?", f)
    add("busy", py('import time; f=open("s","r+"); open("ready","w").close(); time.sleep(0.3)') + " & while [ ! -e ready ]; do /bin/sleep 0.01; done; ./s; echo $?; wait", {**f, "s": ("#!/bin/sh\necho x > made\n", 0o755)})
    add("busy-job", py('import time; f=open("s","r+"); open("ready","w").close(); time.sleep(0.3)') + " & while [ ! -e ready ]; do /bin/sleep 0.01; done; ./s & wait; echo $?", {**f, "s": ("#!/bin/sh\necho x > made\n", 0o755)})
    # A set-user-ID program is not tracked, and must keep its privileges; under a tracked program it cannot have them.
    add("sudo", "/usr/bin/sudo -n /bin/sh -c 'id -u; echo x > made; chmod 666 made'; echo $?", f, truth=False)
    add("sudo-under-tracked", "/bin/sh -c '/usr/bin/sudo -n id -u'; echo $?", f, truth=False)
    # Killed calls and the call after each.
    add("timeout", "/bin/sh -c 'echo x > before; /bin/sleep 31; echo y > after'", f, timeout=2)
    add("timeout-next", "/bin/sh -c 'X'".replace("X", COMBO), f)
    add("timeout-ignores-term", "/bin/sh -c 'trap \"\" TERM INT HUP; echo x > before; /bin/sleep 32; echo y > after'", f, timeout=2)
    add("timeout-ignores-term-next", "/bin/sh -c 'X'".replace("X", COMBO), f)
    add("timeout-mid-write", py('import itertools\nfor i in itertools.count():\n  open("w","w").write(f"{i}\\n")'), f, timeout=2, truth=False)
    add("timeout-mid-write-next", "/bin/sh -c 'X'".replace("X", COMBO), f)
    # An abort from outside, then the next call.
    add("abort", "/bin/sh -c 'echo x > before; echo > started; /bin/sleep 33; echo y > after'", f, group="abort", truth=False)
    add("abort-next", "/bin/sh -c 'X'".replace("X", COMBO), f, group="abort-next")
    # omp under omp: a tree has one listener, so the inner omp's programs are tracked by the outer one alone.
    groups["nested-inner"] = [[{"name": "bash", "args": {"command": f"cd {proj}/nested\n/bin/sh -c 'echo x > made'; echo status $?"}}]]
    inner = " ".join([omp, *cmd_flags])
    show = py('import json,os,sys\nfor l in open(os.environ["TMPDIR"]+"/nested.out"):\n  e=json.loads(l)\n  if e.get("type")=="tool_execution_end":\n    r=e["result"]; print("inner:", r["content"][0]["text"].split("[")[0].strip(), [os.path.basename(c["args"]["path"]) for c in (r.get("details") or {}).get("changes") or []])')
    add("nested", "(echo '{\"id\":\"r1\",\"type\":\"prompt\",\"message\":\"RUN-GROUP-MAIN:nested-inner\"}'; /bin/sleep 15) | " + inner + " --no-session > $TMPDIR/nested.out 2> $TMPDIR/nested.err; echo end $?; " + show + "; /usr/bin/tail -c 300 $TMPDIR/nested.err", group="nested", timeout=90)
    # Four subagents at once in one directory: each call reports its own files.
    for s in range(4):
        for k in range(6):
            id = f"sub{s}-{k}"
            add(id, f"/bin/sh -c 'echo {id} > {id}; /bin/sleep 0.0{s + 2}; echo two > {id}-b; /bin/mv {id}-b {id}-c' | /bin/sh -c '/bin/cat; echo p > {id}-p'",
                group=f"sub{s}", where="subs", expect={id: f"{id}\n", f"{id}-c": "two\n", f"{id}-p": "p\n"})
    groups["subs"] = [{"task": [f"sub{s}" for s in range(4)]}]


def seeing_cases():
    p = f"/bin/sh -c '{SEE}'"
    ways = {
        "plain": "@P@ > @O@",
        "nofile-256": "(ulimit -n 256; @P@) > @O@",
        "limits": "(ulimit -c 0; ulimit -s 4096; ulimit -t 100; ulimit -f 100000; @P@) > @O@",
        "umask-027": "(umask 027; @P@) > @O@",
        "ignored": "(trap \"\" INT TERM HUP USR1; @P@) > @O@",
        "job": "@P@ > @O@ & wait",
        "pipe": "@P@ | /bin/cat > @O@",
        "nice-15": "/usr/bin/nice -n 15 @P@ > @O@",
        "subdirectory": "/bin/mkdir sub; (cd sub; @P@) > @O@",
        "descriptors": "@P@ > @O@ 5>log 7<kept",
        "stdin-closed": "@P@ > @O@ <&-",
        "stderr-closed": "@P@ > @O@ 2>&-",
        "exported": "(export FOO=bar; @P@) > @O@",
        "time": "time @P@ > @O@",
        "fifo": "/bin/mkfifo p; /bin/cat p > @O@ & @P@ > p & wait",
        "grandchild": "/bin/sh -c 'eval \"$1\"; :' sh '" + SEE + "' > @O@",
    }
    for name, command in ways.items():
        id = f"see-{name}"
        add(id, command.replace("@P@", p).replace("@O@", os.path.join(sees, id)), {"kept": "kept\n"}, group="see", truth=False)
    code = (
        'import os,json,resource,signal; r={"nice":os.getpriority(0,0),"oom":open("/proc/self/oom_score_adj").read().strip(),'
        '"umask":oct(os.umask(0)),"limits":{n:resource.getrlimit(getattr(resource,n)) for n in dir(resource) if n.startswith("RLIMIT")},'
        '"blocked":sorted(map(int,signal.pthread_sigmask(signal.SIG_BLOCK,[]))),"fds":sorted(os.listdir("/proc/self/fd")),'
        '"leads_group":os.getpgrp()==os.getpid(),"leads_session":os.getsid(0)==os.getpid(),"cwd":os.path.basename(os.getcwd())}; print(json.dumps(r))'
    )
    add("see-python", f"{py(code)} > {os.path.join(sees, 'see-python')}", group="see", truth=False)


def nice_cases():
    o = lambda n: os.path.join(sees, n)
    for load in ("idle", "loaded"):
        g = f"nice-{load}"
        add(f"early-{load}", f"for i in $(seq 200); do {early}; done > {o('early-' + load)}", group=g, truth=False, timeout=280)
        add(f"early-orphan-{load}", f"for i in $(seq 100); do {early} orphan; done > {o('early-orphan-' + load)}; /bin/sleep 1", group=g, truth=False, timeout=280)
        add(f"early-job-{load}", f"for i in $(seq 40); do {early} & {early} & {early} & {early} & {early} & wait; done > {o('early-job-' + load)}", group=g, truth=False, timeout=280)


ROUNDS = 3


def many_cases():
    add("warm-up", "/bin/sh -c 'echo x > made'", group="warm-up")
    for r in range(ROUNDS):
        g = f"many-{r}"
        add(g, f"for i in $(seq 200); do /bin/sh -c \"echo {r}-$i > m$i\" & done; wait; echo ended", group=g, timeout=280)
        add(f"{g}-pipes", f"for i in $(seq 100); do /bin/sh -c \"echo {r}-$i > a$i; echo t\" | /bin/sh -c \"/bin/cat > b$i\" & done; wait; echo ended", group=g, timeout=280)
        for s in range(4):
            id = f"many-sub-{r}-{s}"
            files = {f"{id}-{i}": f"{i}\n" for i in range(1, 51)}
            add(id, f"for i in $(seq 50); do /bin/sh -c \"echo $i > {id}-$i\" & done; wait; echo ended", group=f"many-subs-{r}-{s}", where="many-subs", expect=files, timeout=280)
            add(f"{id}-again", f"for i in $(seq 50); do /bin/sh -c \"echo $i > {id}-again-$i\" & done; wait; echo ended", group=f"many-subs-{r}-{s}", where="many-subs",
                expect={f"{id}-again-{i}": f"{i}\n" for i in range(1, 51)}, timeout=280)
        groups[f"many-subs-{r}"] = [{"task": [f"many-subs-{r}-{s}" for s in range(4)]}]
    add("soak-true", "for i in $(seq 2000); do /bin/true; done; echo ended", group="soak", timeout=280)
    add("soak-write", "for i in $(seq 500); do /bin/sh -c \"echo $i > w$((i % 50))\"; done; echo ended", group="soak", timeout=280)


def limit_cases():
    """omp with few descriptors (`limit:256`: its hard and soft open-files limit) or few threads (`limit:u20`: 20 more than at its start)."""
    add("low-before", "/bin/sh -c 'echo x > made'; echo status $?", group="low-before", truth=False)
    for r in range(ROUNDS):
        g = f"low-{r}"
        loop = lambda n, body: f"for i in $(seq {n}); do {body} & done; wait; echo ended"
        add(f"{g}-many", loop(200, '/bin/sh -c "echo $i > m$i"'), group=g, truth=False, timeout=40)
        add(f"{g}-held", loop(200, '/bin/sh -c "/bin/sleep 0.5; echo $i > m$i"'), group=g, truth=False, timeout=40)
        add(f"{g}-pipes", loop(80, '/bin/sh -c "echo $i > m$i; echo t" | /bin/sh -c "/bin/cat > b$i"'), group=g, truth=False, timeout=40)
        add(f"{g}-python", loop(60, '/usr/bin/python3 -I -c "open(\'m$i\',\'w\').write(\'x\')"'), group=g, truth=False, timeout=40)
        for s in range(4):
            add(f"low-sub-{r}-{s}", loop(100, '/bin/sh -c "/bin/sleep 0.3; echo $i > m$i"'), group=f"low-subs-{r}-{s}", truth=False, timeout=40)
        groups[f"low-subs-{r}"] = [{"task": [f"low-subs-{r}-{s}" for s in range(4)]}]
    add("low-after", "/bin/sh -c 'echo x > made'; echo status $?", {}, group="low-after")


def limited(id, end):
    """How the programs of one call of `limit` ended: by the errors they wrote and the files they left."""
    root = cases[id]["root"]
    disk = {n: open(os.path.join(root, n)).read() for n in os.listdir(root)}
    got = reported(end.get("details"), root)
    lines = [re.sub(r"\d+", "N", line) for line in end["text"].splitlines()]
    lines = [line for line in lines if line.strip() and not re.match(r"ended|\[took|\[next call|status N", line)]
    full = {n for n, text in disk.items() if text}
    count = re.search(r"seq (\d+)", cases[id]["command"])
    programs = int(count.group(1)) * (2 if "pipes" in id else 1) if count else 1
    out("limited", id=id, ms=round(end["ms"]), programs=programs, passing_failed=sum("cannot pass the seccomp listener" in line for line in lines), ended="ended" in end["text"] or "status 0" in end["text"], enosys=sum("not implemented" in line for line in lines),
        timed_out="timed out after" in end["text"], no_descriptor=sum("Too many open files" in line for line in lines), files=len(disk), empty_files=len(disk) - len(full), full_files=len(full),
        full_files_reported=len(full & set(got)), errors=collections.Counter(line[:160] for line in lines).most_common(8))


# ---------------------------------------------------------------- the program

def free_port():
    s = socket.socket()
    s.bind(("127.0.0.1", 0))
    port = s.getsockname()[1]
    s.close()
    return port


{"cases": lambda: (tracking_cases(), seeing_cases()), "nice": lambda: (seeing_cases(), nice_cases()), "many": many_cases, "limit": limit_cases}[mode]()
script_file = os.path.join(base, "script.json")
with open(script_file, "w") as f:
    json.dump(groups, f)
port = free_port()
# Off: a call that its time-out ends is ended inside the call, and a long call stays one. On is omp's default.
auto_background = os.environ.get("TRACK_AUTO_BACKGROUND") == "1"
if not auto_background:
    with open(os.path.join(agent_dir, "config.yml"), "w") as f:
        f.write("bash:\n  autoBackground:\n    enabled: false\n")
with open(os.path.join(agent_dir, "models.yml"), "w") as f:
    f.write(
        "providers:\n  forkstub:\n"
        f"    baseUrl: http://127.0.0.1:{port}/v1\n"
        "    apiKey: FORK_STUB_KEY\n    api: openai-completions\n    auth: apiKey\n    models:\n"
        "      - id: fork-stub\n        name: fork stub\n        api: openai-completions\n        reasoning: false\n"
        "        input: [text]\n        contextWindow: 2000000\n        maxTokens: 8000\n"
    )
stub_err = open(os.path.join(base, "stub.err"), "w")
stub = subprocess.Popen(
    [sys.executable, "-I", os.path.join(here, "stub.py"), str(port), "script", "0", os.path.join(base, "tools.json"), os.path.join(base, "stub.jsonl")],
    env={**os.environ, "STUB_SCRIPT": script_file}, stderr=stub_err,
)
env = {
    "PATH": os.environ["PATH"], "HOME": home, "TMPDIR": tmp, "LANG": "C.UTF-8", "TERM": "dumb",
    "USER": os.environ.get("USER", "runner"), "FORK_STUB_KEY": "fork-stub-key", "TRACK_OUT": rec_file,
}
cmd = [omp, *cmd_flags, "-e", os.path.join(here, "track-ext.ts")]
if omp_nice:
    cmd = ["/usr/bin/nice", "-n", str(omp_nice), *cmd]
files_limit = int(param) if mode == "limit" and param.isdigit() else None
few_files = (lambda: resource.setrlimit(resource.RLIMIT_NOFILE, (files_limit, files_limit))) if files_limit else None
proc = subprocess.Popen(cmd, preexec_fn=few_files, cwd=proj, env=env, stdin=subprocess.PIPE, stdout=subprocess.PIPE, stderr=subprocess.PIPE, text=True)
events: list[dict] = []
cond = threading.Condition()
errlines: list[str] = []


def reader():
    for line in proc.stdout:
        try:
            msg = json.loads(line)
        except ValueError:
            continue
        if msg.get("type") in ("message_update", "tool_execution_update"):
            continue
        with cond:
            events.append(msg)
            cond.notify_all()


threading.Thread(target=reader, daemon=True).start()
threading.Thread(target=lambda: errlines.extend(proc.stderr), daemon=True).start()


def records():
    if not os.path.exists(rec_file):
        return []
    return [json.loads(line) for line in open(rec_file) if line.endswith("\n")]


def ended_ids():
    """{case id: its end record, with the start's time}"""
    starts, ends = {}, {}
    for r in records():
        if r["kind"] == "start" and r["tool"] == "bash":
            m = re.match(r": case ([\w.-]+)\n", (r["args"] or {}).get("command", ""))
            if m:
                starts[r["pid"], r["id"]] = (m.group(1), r["at"])
        elif r["kind"] == "end" and (r["pid"], r["id"]) in starts:
            id, at = starts[r["pid"], r["id"]]
            ends[id] = {**r, "ms": round(r["at"] - at, 1)}
    return ends


def wait_until(pred, timeout, what):
    end = time.monotonic() + timeout
    while time.monotonic() < end:
        if proc.poll() is not None:
            raise RuntimeError(f"omp ended ({proc.returncode}) while waiting for {what}; stderr: {''.join(errlines)[-2000:]}")
        r = pred()
        if r:
            return r
        time.sleep(0.05)
    raise TimeoutError(f"no {what} in {timeout} s; stderr: {''.join(errlines)[-1500:]}")


sent = [0]


def send(**msg):
    sent[0] += 1
    msg["id"] = f"r{sent[0]}"
    proc.stdin.write(json.dumps(msg) + "\n")
    proc.stdin.flush()
    return msg["id"]


def prompt(group, timeout=600, during=None, need_results=True):
    """Run a group of steps, and wait until the agent ends and (`need_results`) every case of the group has a result."""
    with cond:
        n0 = len(events)
    rid = send(type="prompt", message=f"RUN-GROUP-MAIN:{group}")
    if during:
        during()

    began = time.monotonic()

    def done():
        nonlocal rid, n0
        with cond:
            for e in events[n0:]:
                if e.get("type") == "response" and e.get("id") == rid and e.get("success") is False:
                    if e.get("code") == "session_busy" and time.monotonic() - began < 60:
                        time.sleep(0.5)  # the turn before still ends
                        n0 = len(events)
                        rid = send(type="prompt", message=f"RUN-GROUP-MAIN:{group}")
                        return False
                    raise RuntimeError(f"prompt refused: {e}")
            return any(e.get("type") == "agent_end" for e in events[n0:])

    wait_until(done, timeout, f"agent_end of {group}")
    mine = [id for id, c in cases.items() if c["group"] == group]
    for step in groups[group]:
        if isinstance(step, dict):
            mine += [id for id, c in cases.items() if c["group"] in step["task"]]
    if need_results:
        wait_until(lambda: set(mine) <= set(ended_ids()), timeout, f"results of {group}")
    time.sleep(0.3)


# ---------------------------------------------------------------- what is seen from outside

def children(pid):
    got = []
    for name in os.listdir("/proc"):
        if name.isdigit():
            try:
                rest = open(f"/proc/{name}/stat").read().rsplit(")", 1)[1].split()
                if int(rest[1]) == pid:
                    args = open(f"/proc/{name}/cmdline").read().replace("\0", " ").strip()[:100]
                    got.append(f"{rest[0]} {args or 'no command line'}")
            except (OSError, IndexError):
                pass
    return sorted(got)


def left_in_base():
    """Processes outside omp whose working directory is a case's, and stopped or dead ones of this user."""
    got = []
    for name in os.listdir("/proc"):
        if name.isdigit() and int(name) not in (proc.pid, os.getpid(), stub.pid):
            try:
                rest = open(f"/proc/{name}/stat").read().rsplit(")", 1)[1].split()
                cwd = ""
                try:
                    cwd = os.readlink(f"/proc/{name}/cwd")
                except OSError:
                    pass
                if (cwd.startswith(proj + "/") or rest[0] in "ZT") and os.stat(f"/proc/{name}").st_uid == os.getuid():
                    got.append(f"{rest[0]} {open(f'/proc/{name}/cmdline').read().replace(chr(0), ' ').strip()[:100]}")
            except (OSError, IndexError):
                pass
    return sorted(got)


lasting: set[str] = set()  # omp's children before the first call: its own helpers


def state(at, settle=0.0):
    """omp's own state; with `settle`, once its children are gone and two looks agree, at most that many seconds later."""
    def look():
        s = {"threads": 0, "names": collections.Counter(), "seccomp": set(), "no_new_privs": set(), "nice": set(), "blocked": set()}
        for tid in os.listdir(f"/proc/{proc.pid}/task"):
            try:
                text = open(f"/proc/{proc.pid}/task/{tid}/status").read()
                fields = dict(line.split(":\t", 1) for line in text.splitlines() if ":\t" in line)
                nice = open(f"/proc/{proc.pid}/task/{tid}/stat").read().rsplit(")", 1)[1].split()[16]
            except OSError:
                continue
            s["threads"] += 1
            s["names"][re.sub(r"\d+", "N", fields["Name"])] += 1
            s["seccomp"].add(fields.get("Seccomp"))
            s["no_new_privs"].add(fields.get("NoNewPrivs"))
            s["blocked"].add(fields.get("SigBlk"))
            s["nice"].add(nice)
        own = dict(line.split(":\t", 1) for line in open(f"/proc/{proc.pid}/status").read().splitlines() if ":\t" in line)
        limits = open(f"/proc/{proc.pid}/limits").read().splitlines()[1:]
        s["process"] = {
            "oom": open(f"/proc/{proc.pid}/oom_score_adj").read().strip(), "umask": own.get("Umask"), "ignored": own.get("SigIgn"), "caught": own.get("SigCgt"),
            "cwd": os.readlink(f"/proc/{proc.pid}/cwd").replace(base, "B"), "session": os.getsid(proc.pid) == os.getsid(0), "group": os.getpgid(proc.pid) == os.getpgid(0),
            "limits": " ".join(" ".join(line[26:].split()[:2]) for line in limits),
        }
        fds = collections.Counter()
        for fd in os.listdir(f"/proc/{proc.pid}/fd"):
            try:
                link = os.readlink(f"/proc/{proc.pid}/fd/{fd}")
            except OSError:
                continue
            fds[re.sub(r"\[?\d+\]?", "N", os.path.basename(link))] += 1
        return {**{k: (sorted(v) if isinstance(v, set) else v) for k, v in s.items()}, "fds": sum(fds.values()), "fd_kinds": dict(fds), "children": children(proc.pid)}

    t0 = time.monotonic()
    s = look()
    while time.monotonic() - t0 < settle:
        time.sleep(0.5)
        n = look()
        if not set(n["children"]) - lasting and (n["threads"], n["fds"]) == (s["threads"], s["fds"]) and time.monotonic() - t0 > settle / 2:
            s = n
            break
        s = n
    out("state", at=at, settled_s=round(time.monotonic() - t0, 1), left=left_in_base(), **s)
    return s


# ---------------------------------------------------------------- judging

def text_files(root):
    got = {}
    for d, _, names in os.walk(root):
        if "/.git" in d[len(root):]:
            continue
        for name in names:
            path = os.path.join(d, name)
            if stat.S_ISREG(os.lstat(path).st_mode):
                try:
                    got[os.path.relpath(path, root)] = open(path, encoding="utf-8", newline="").read()
                except (UnicodeDecodeError, PermissionError):
                    pass
    return got


def reported(details, root):
    got = {}
    for c in (details or {}).get("changes") or []:
        path = os.path.relpath(c["args"]["path"], root)
        if c["tool"] == "write":
            got[path] = ["write", c["args"].get("content")]
        elif c["args"].get("op") == "delete":
            got[path] = ["delete", None]
        else:
            got[path] = ["edit", (c.get("inner") or {}).get("diff")]
    return got


def judge(id, end):
    c = cases[id]
    got = reported(end.get("details"), c["root"])
    wrong = []
    if c["expect"] is not None or c["truth"]:
        if c["expect"] is not None:
            want = {name: ["write", text] for name, text in c["expect"].items()}
        else:
            now = text_files(c["root"])
            want = {}
            for name in {*now, *c["before"]}:
                a, b = c["before"].get(name), now.get(name)
                if a != b:
                    want[name] = ["write", b] if a is None else ["delete", None] if b is None else ["edit", b]
        for name in sorted({*want, *got}):
            w, g = want.get(name), got.get(name)
            if w is None:
                wrong.append(f"reported but unchanged on disk: {name} {g}"[:200])
            elif g is None:
                wrong.append(f"not reported: {name} {w}"[:200])
            elif w[0] != g[0] or (w[0] == "write" and w[1] != g[1]):
                wrong.append(f"{name}: reported {g}, on disk {w}"[:300])
            elif w[0] == "edit" and w[1].strip() and w[1].strip().splitlines()[-1] not in (g[1] or ""):
                wrong.append(f"{name}: the diff lacks the last line on disk: {g[1]!r}"[:300])
    details = {k: v for k, v in (end.get("details") or {}).items() if k not in ("changes", "wallTimeMs", "meta")}
    out("case", id=id, ms=end["ms"], isError=end.get("isError"), text=end["text"][-3000:], details=details, changes=got, judged=c["truth"] or c["expect"] is not None,
        ok=not wrong, wrong=wrong[:12], wrong_count=len(wrong), command=c["command"][:400])


def seen(id):
    path = os.path.join(sees, id)
    if not os.path.exists(path):
        return out("probe", id=id, missing=True)
    text = open(path, errors="replace").read()
    if id == "see-python":
        return out("probe", id=id, python=json.loads(text or "{}"))
    parts, name = collections.defaultdict(list), None
    for line in text.splitlines():
        if line.startswith("=="):
            name = line[2:]
        else:
            parts[name].append(line)
    drop = ("Name", "Pid", "PPid", "Tgid", "Ngid", "TracerPid", "NStgid", "NSpid", "NSpgid", "NSsid", "State", "voluntary", "nonvoluntary", "Vm", "Rss", "Huge")
    status = {line.split(":", 1)[0]: line.split(":", 1)[1].strip() for line in parts["status"] if ":" in line and not line.startswith(drop)}

    def fields(lines):
        s = (lines or ["0 (x) " + "0 " * 50])[0]
        rest = s.rsplit(")", 1)[1].split()
        pid = int(s.split(" ", 1)[0])
        return {"child_of_omp": int(rest[1]) == proc.pid, "leads_group": int(rest[2]) == pid, "leads_session": int(rest[3]) == pid, "group_is_session": rest[2] == rest[3],
                "tty": rest[4], "nice": rest[16], "threads": rest[17], "exit_signal": rest[35], "policy": rest[38]}

    def fds(lines):
        links = [re.search(r"(\d+ -> .*)$", line).group(1) for line in lines if " -> " in line]
        return sorted(re.sub(r"\[\d+\]", "", re.sub(r"/proc/\d+/", "/proc/N/", link)).replace(base, "B") for link in links)

    env_ = {}
    for line in parts["env"]:
        k, _, v = line.partition("=")
        env_[k] = re.sub(r"[0-9a-f-]{8,}|\d+", "N", v.replace(base, "B").replace(f"-{label}-", "-L-"))[:120]
    out("probe", id=id, status=status, stat=fields(parts["stat"]), ownstat=fields(parts["ownstat"]), fd=fds(parts["fd"]), ownfd=fds(parts["ownfd"]), ulimit=parts["ulimit"], ulimith=parts["ulimith"],
        umask=parts["umask"], oom=parts["oom"], cwd=[c.replace(base, "B") for c in parts["cwd"]], env=env_, nice=parts["nice"], more=parts["more"])


def nices(id):
    path = os.path.join(sees, id)
    lines = open(path).read().splitlines() if os.path.exists(path) else []
    columns = list(zip(*(line.split() for line in lines)))
    names = ("at start", "after 100 ms") if "orphan" in id else ("own at start", "child at start", "own after 30 ms", "child after 30 ms")
    out("nice", id=id, runs=len(lines), **{n: dict(collections.Counter(c)) for n, c in zip(names, columns)})


code = 0
burners = []
try:
    t0 = time.monotonic()
    wait_until(lambda: any(e.get("type") == "ready" for e in events) or time.monotonic() - t0 > 4, 60, "start")
    time.sleep(1.0)
    lasting |= set(state("before the first call")["children"])
    if mode == "cases":
        prompt("main", 900)
        state("after the tracking cases", settle=3)
        prompt("see")
        started = os.path.join(proj, "abort", "started")

        def abort():
            wait_until(lambda: os.path.exists(started), 60, "the start of the call to abort")
            time.sleep(0.5)
            send(type="abort")

        prompt("abort", 120, during=abort, need_results=False)
        prompt("abort-next")
        prompt("nested")
        state("after the abort", settle=3)
        prompt("subs")
        state("at the end", settle=5)
    elif mode == "limit":
        prompt("low-before")
        if param.startswith("u"):
            threads = 0
            for name in os.listdir("/proc"):
                try:
                    if name.isdigit() and os.stat(f"/proc/{name}").st_uid == os.getuid():
                        threads += len(os.listdir(f"/proc/{name}/task"))
                except OSError:
                    pass
            most = threads + int(param[1:])
            resource.prlimit(proc.pid, resource.RLIMIT_NPROC, (most, most))
            out("round", group="threads of this user", now=threads, most=most)
        state("before the many", settle=4)
        for r in range(ROUNDS):
            for g in (f"low-{r}", f"low-subs-{r}"):
                t0 = time.monotonic()
                try:
                    # A subagent that finds no descriptor free may never make its call: the turn's end counts, then what came in 15 s.
                    prompt(g, 200, need_results=False)
                    names = {id for id, c in cases.items() if c["group"] == g or c["group"].startswith(g + "-")}
                    late = time.monotonic() + 15
                    while time.monotonic() < late and not names <= set(ended_ids()):
                        time.sleep(0.2)
                except TimeoutError as error:
                    state(f"stuck in {g}")
                    out("error", error=f"stuck in {g}: {error!r}"[:1500])
                    raise
                out("round", group=g, seconds=round(time.monotonic() - t0, 2))
        state("after the many", settle=10)
        prompt("low-after", 60)
    elif mode == "nice":
        prompt("see")
        if early:
            prompt("nice-idle")
            burners = [subprocess.Popen([sys.executable, "-I", "-c", "while True: pass"]) for _ in range(2 * (os.cpu_count() or 4))]
            time.sleep(0.5)
            prompt("nice-loaded", 900)
    else:
        prompt("warm-up")
        state("after one call", settle=4)
        for r in range(ROUNDS):
            for g in (f"many-{r}", f"many-subs-{r}"):
                peak = [0, 0]
                stop = threading.Event()

                def watch():
                    while not stop.wait(0.05):
                        try:
                            peak[0] = max(peak[0], len(os.listdir(f"/proc/{proc.pid}/task")))
                            peak[1] = max(peak[1], len(os.listdir(f"/proc/{proc.pid}/fd")))
                        except OSError:
                            pass

                t = threading.Thread(target=watch)
                t.start()
                t0 = time.monotonic()
                prompt(g, 400)
                took = time.monotonic() - t0
                stop.set()
                t.join()
                out("round", group=g, seconds=round(took, 2), peak_threads=peak[0], peak_fds=peak[1])
                state(f"after {g}", settle=8)
        prompt("soak")
        state("at the end", settle=30)
except Exception as error:
    out("error", error=repr(error)[-3000:])
    print("ERROR", repr(error)[-3000:], flush=True)
    try:
        print("children", children(proc.pid), "left", left_in_base(), flush=True)
    except OSError:
        pass
    code = 1
finally:
    for b in burners:
        b.kill()
        b.wait()
    ends = ended_ids()
    for id in cases:
        if id in ends:
            judge(id, ends[id])
            if id.startswith("low-"):
                limited(id, ends[id])
            if id.startswith("see-"):
                seen(id)
            elif id.startswith("early-"):
                nices(id)
        else:
            out("case", id=id, missing=True, ok=False, wrong=["no result"], wrong_count=1)
    if mode == "limit":
        # Calls that a subagent never made, and what omp wrote down about descriptors or threads that it could not get.
        why = collections.Counter()
        for d, _, names in os.walk(agent_dir):
            for name in names:
                if name.endswith((".jsonl", ".log")):
                    text = open(os.path.join(d, name), errors="replace").read()
                    for m in re.findall(r"[^\"\n]{0,100}(?:Too many open files|EMFILE|Resource temporarily unavailable|EAGAIN)[^\"\n]{0,60}", text):
                        if "/bin/sh: " not in m and "bin/python" not in m:
                            why[re.sub(r"[0-9a-f-]{8,}|\d+", "N", m)[:200]] += 1
        out("no_call", ids=[id for id in cases if id.startswith("low-") and id not in ends], why=why.most_common(6))
    # The main session's results as the RPC client got them: the same changes as the extension saw.
    rpc = {}
    for e in events:
        if e.get("type") == "tool_execution_end" and e.get("toolName") == "bash":
            rpc[e["toolCallId"]] = (e.get("result") or {}).get("details") or {}
    mine = {r["id"]: r for r in records() if r["kind"] == "end" and r["tool"] == "bash"}
    same = sum(1 for i, d in rpc.items() if i in mine and d.get("changes") == (mine[i].get("details") or {}).get("changes"))
    out("rpc", results=len(rpc), same_changes=same, with_changes=sum(1 for d in rpc.values() if d.get("changes")))
    try:
        proc.stdin.close()
    except OSError:
        pass
    try:
        proc.wait(timeout=30)
    except subprocess.TimeoutExpired:
        proc.send_signal(signal.SIGKILL)
        proc.wait()
    out("exit", code=proc.returncode, stderr="".join(errlines)[-1500:], left=left_in_base())
    stub.kill()
    stub.wait()
for name in ("home/.omp/agent/natives",):
    shutil.rmtree(os.path.join(base, name), ignore_errors=True)
sys.exit(code)
