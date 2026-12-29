#!/usr/bin/env python3
"""Real `bun test` runs of the repository's own suites, ended in the ways a user or a machine ends them: what the test
preload leaves in the temp dir, and what the next run takes away. Each case runs with scripts/test-env.ts of three
commits: before the change, the change, and its correction. It judges nothing; the reader compares the rows.
"""
import hashlib
import json
import os
import re
import signal
import subprocess
import tempfile
import time
from pathlib import Path

SC, TREE = Path(os.environ["SC"]), Path(os.environ["SC_TREE"])
RES = SC / "res"
(RES / "logs").mkdir(parents=True, exist_ok=True)
BUN = subprocess.run(["bash", "-c", "command -v bun"], capture_output=True, text=True, check=True).stdout.strip()
ME = subprocess.run(["id", "-un"], capture_output=True, text=True, check=True).stdout.strip()
CODE = "scripts/test-env.ts"
VERSIONS = [("before", "281feb6b037b40e980b6a35a60d5ccbc1e79298c"), ("change", "7cdc7cddd44a7993fcc57b0c0d1f60fb8a8a6ce0"),
            ("corrected", "2fadce3765b93756f5ae4ffeca0caaaf7f469a09")]
HOLD = TREE / "packages/utils/test/lt-hold.test.ts"
HOLD_TEXT = """import { test } from "bun:test";
import * as fs from "node:fs";
test("holds", async () => {
	fs.writeFileSync(process.env.PI_TEST_LT_MARK!, JSON.stringify({ pid: process.pid, root: process.env.OMP_CONFIG_ROOT }));
	if (process.env.PI_TEST_LT_HOLD) await Bun.sleep(900_000);
}, 1_000_000);
"""
rows, serial = [], 0


def say(*a):
    print(*a, flush=True)


def new_tmp(mode=0o700):
    d = tempfile.mkdtemp(prefix="lt", dir="/tmp")
    os.chmod(d, mode)
    return Path(d)


def left(tmp):
    # The preload's own, with or without an owner in the name. `omp-test-logs-<uid>` is omp's shared log directory.
    return sorted(n for n in os.listdir(tmp) if re.fullmatch(r"omp-test-(root|bin|home)-.+", n))


def start(tmp, pkg, files, hold=False, prefix=()):
    """One `bun test`, in a session of its own as a terminal's job is: (process, mark file, log file)."""
    global serial
    serial += 1
    home = SC / f"home2-{serial}"
    home.mkdir()
    mark, log = SC / f"mark-{serial}", RES / "logs" / f"run-{serial:03d}.log"
    env = {"HOME": str(home), "PATH": f"{os.path.dirname(BUN)}:/usr/bin:/bin", "TMPDIR": str(tmp), "OMP_TEST_TIMEOUT": "120",
           "PI_TEST_LT_MARK": str(mark), **({"PI_TEST_LT_HOLD": "1"} if hold else {})}
    argv = [*prefix, "env", "-i", *[f"{k}={v}" for k, v in env.items()], BUN, "test", "--timeout=120000", *files]
    with open(log, "wb") as f:
        p = subprocess.Popen(argv, cwd=TREE / "packages" / pkg, stdin=subprocess.DEVNULL, stdout=f, stderr=f, start_new_session=True)
    return p, mark, log


def wait(what, fn, seconds=60):
    end = time.time() + seconds
    while time.time() < end:
        v = fn()
        if v:
            return v
        time.sleep(0.1)
    raise RuntimeError(f"UNKNOWN: {what} did not happen in {seconds} s")


def held(tmp, **k):
    p, mark, log = start(tmp, "utils", ["./test/lt-hold.test.ts"], hold=True, **k)
    wait(f"a held run ({log.name})", lambda: mark.exists() and mark.read_text())
    return p, json.loads(mark.read_text())


def quick(tmp, **k):
    """The next run a user starts: one test that passes at once. Its exit status."""
    p, mark, log = start(tmp, "utils", ["./test/lt-hold.test.ts"], **k)
    rc = p.wait(120)
    if not mark.exists():
        raise RuntimeError(f"UNKNOWN: the next run ran no test (exit {rc}): {log.read_text()[-400:]}")
    return rc


def kill(p):
    try:
        os.killpg(p.pid, signal.SIGKILL)
    except ProcessLookupError:
        pass
    p.wait(20)


def sudo(*a):
    return subprocess.run(["sudo", "-n", *a], capture_output=True, text=True)


def users(text, part="environ"):
    """The live processes, this script aside, whose environment (or arguments) holds `text`."""
    found = []
    for d in Path("/proc").iterdir():
        if d.name.isdigit() and int(d.name) != os.getpid():
            r = sudo("cat", str(d / part))
            if r.returncode == 0 and text in r.stdout:
                found.append(d.name)
    return found


def end_held():
    for pid in users("lt-hold.test.ts", "cmdline"):
        sudo("kill", "-KILL", pid)


def counts(log):
    t = log.read_text(errors="replace")
    return {k: int(m[-1]) if (m := re.findall(rf"^\s*(\d+) {k}$", t, re.M)) else None for k in ("pass", "fail", "skip")}


def kernel():
    ns, boot = os.readlink("/proc/self/ns/pid"), Path("/proc/sys/kernel/random/boot_id").read_text()
    return hashlib.sha256(f"{ns} {boot}".encode()).hexdigest()[:12]


def dead_pid():
    p = subprocess.Popen(["true"])
    p.wait()
    return p.pid


def suite_killed(name):
    """the real suite of packages/utils is ended while it runs; then the next run starts"""
    def fn(tmp):
        p, _, log = start(tmp, "utils", [])
        wait("the suite's first directory", lambda: left(tmp))
        time.sleep(1.5)
        if p.poll() is not None:
            raise RuntimeError(f"UNKNOWN: the suite ended by itself with {p.returncode}: {log.read_text()[-300:]}")
        sig = getattr(signal, name)
        # Ctrl-C and a closed terminal reach every process of the job.
        os.killpg(p.pid, sig) if name in ("SIGINT", "SIGHUP") else os.kill(p.pid, sig)
        try:
            rc = p.wait(20)
        except subprocess.TimeoutExpired:
            rc = "did not end in 20 s"
        time.sleep(1)
        a = left(tmp)
        kill(p)
        alive = {pid: sudo("cat", f"/proc/{pid}/cmdline").stdout.replace("\0", " ")[:160] for pid in users(str(tmp))}
        using = {n: [pid for pid in alive if pid in users(n)] for n in a}
        rc1, b = quick(tmp), left(tmp)
        for pid in alive:
            sudo("kill", "-KILL", pid)
        wait("the processes that lived on to end", lambda: not users(str(tmp)), 20)
        return {"ended": rc, "left by it": a, "processes of it that live on": alive, "which of them has which directory in its environment": using,
                "next run's exit": rc1, "left after the next run": b, "left once they ended and another run started": (quick(tmp), left(tmp))[1]}
    return fn


def real_ssh_agent(tmp):
    """a test started the real ssh-agent on a socket in its config root and is killed; the agent lives on; the next run starts"""
    p, m = held(tmp)
    sock = f"{m['root']}/agent/s"
    agent = subprocess.Popen(["ssh-agent", "-D", "-a", sock], cwd="/", env={"PATH": "/usr/bin:/bin"},
                             stdin=subprocess.DEVNULL, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL, start_new_session=True)

    def answers():
        # 1: the agent answers that it has no key; 2: no agent can be reached.
        rc = subprocess.run(["ssh-add", "-l"], env={"PATH": "/usr/bin:/bin", "SSH_AUTH_SOCK": sock}, capture_output=True).returncode
        return {0: "answers", 1: "answers", 2: "cannot be reached"}.get(rc, rc)
    try:
        wait("the agent's socket", lambda: os.path.exists(sock))
        try:
            os.readlink(f"/proc/{agent.pid}/cwd")
            hidden = "can be inspected"
        except PermissionError:
            hidden = "forbids inspection"
        first = answers()
        kill(p)
        rc = quick(tmp)
        got = {"the agent": hidden, "before": first, "after the next run": answers(), "its directory after the next run": os.path.isdir(m["root"]),
               "next run's exit": rc}
    finally:
        agent.kill()
        agent.wait()
    quick(tmp)
    return {**got, "left once the agent ended": len(left(tmp))}


def three_accounts(tmp):
    """leftovers of three accounts in one shared temp dir; root runs the tests, then this user"""
    os.chmod(tmp, 0o1777)
    names = {}
    for who in (ME, "root", "bob"):
        names[who] = f"omp-test-root-{dead_pid()}-{kernel()}-{who[:4]:x<6}"
        sudo("-u", who, "mkdir", str(tmp / names[who]))
        sudo("-u", who, "touch", str(tmp / names[who] / "keep"))
    if any(not (tmp / n).is_dir() for n in names.values()):
        raise RuntimeError(f"UNKNOWN: the leftovers were not made: {os.listdir(tmp)}")

    def there():
        return [w for w, n in names.items() if (tmp / n).exists()]
    p, m = held(tmp)
    real = f"-{kernel()}-" in m["root"]
    rc1 = quick(tmp, prefix=["sudo", "-n"])
    after_root = there()
    live = os.path.isdir(m["root"])
    rc2 = quick(tmp)
    after_me = there()
    kill(p)
    return {"the made-up names are the code's": real, "root's run": rc1, "still there after it": after_root, "this user's live run kept its directory": live,
            "this user's run": rc2, "still there after that": after_me}


def links(tmp):
    """a leftover that is a link, one with a link in it, and one with a part that nobody may write"""
    precious = new_tmp()
    (precious / "file").write_text("precious")
    n = [f"omp-test-root-{dead_pid()}-{kernel()}-{x}" for x in ("alinkx", "inside", "locked")]
    (tmp / n[0]).symlink_to(precious)
    (tmp / n[1]).mkdir()
    (tmp / n[1] / "x").symlink_to(precious)
    (tmp / n[2] / "sub").mkdir(parents=True)
    (tmp / n[2] / "sub" / "f").write_text("")
    os.chmod(tmp / n[2] / "sub", 0o500)
    rc = quick(tmp)
    got = {"next run's exit": rc, "the file behind the links": (precious / "file").exists(), "the link itself": os.path.lexists(tmp / n[0]),
           "the directory with a link in it": os.path.lexists(tmp / n[1]), "the one that cannot be emptied": os.path.lexists(tmp / n[2])}
    os.chmod(tmp / n[2] / "sub", 0o700)
    return got


def two_namespaces(tmp):
    """a run outside and one in a pid namespace of its own, as in a container, share the temp dir; each lives while the other starts"""
    ns = ["sudo", "-n", "unshare", "--pid", "--fork", "--kill-child", "--mount-proc", "sudo", "-n", "-u", ME]
    p, m = held(tmp)
    rc = quick(tmp, prefix=ns)
    outside = os.path.isdir(m["root"])
    kill(p)
    p, m = held(tmp, prefix=ns)
    rc2 = quick(tmp)
    inside = os.path.isdir(m["root"])
    end_held()
    p.wait(20)
    return {"the outer run kept its directory": outside, "the inner run kept its directory": inside, "exits": [rc, rc2]}


def busy_suites(tmp):
    """two real suites at once in one temp dir, while other runs start, are killed, and the next ones sweep"""
    pkgs = ("utils", "catalog")
    solo = {}
    for pkg in pkgs:
        t = new_tmp()
        p, _, log = start(t, pkg, [])
        solo[pkg] = {"exit": p.wait(1200), **counts(log), "left": len(left(t))}
    runs = {pkg: start(tmp, pkg, []) for pkg in pkgs}
    killed = swept = 0
    while any(p.poll() is None for p, _, _ in runs.values()):
        p, m = held(tmp)
        kill(p)
        killed += 1
        quick(tmp)
        swept += not os.path.isdir(m["root"])
    busy = {pkg: {"exit": p.returncode, **counts(log)} for pkg, (p, _, log) in runs.items()}
    quick(tmp)
    return {"alone": solo, "together": busy, "runs killed meanwhile": killed, "of them swept by the next run": swept, "left at the end": len(left(tmp))}


CASES = [(f"suite ended by {s}", suite_killed(s)) for s in ("SIGKILL", "SIGTERM", "SIGINT", "SIGHUP")] + [
    ("real ssh-agent outlives the killed run", real_ssh_agent), ("three accounts, one temp dir", three_accounts), ("links and a locked part", links),
    ("two pid namespaces, one temp dir", two_namespaces)]


def main():
    sudo("useradd", "-m", "bob")
    code = TREE / CODE
    committed = code.read_text()
    HOLD.write_text(HOLD_TEXT)
    try:
        for version, commit in VERSIONS:
            code.write_text(subprocess.run(["git", "-C", str(TREE), "show", f"{commit}:{CODE}"], capture_output=True, text=True, check=True).stdout)
            only = os.environ.get("LT_CASES") or ""
            for name, fn in [*[c for c in CASES if only in c[0]], *([("two suites at once, with other runs", busy_suites)] if version == "corrected" and not only else [])]:
                tmp = new_tmp()
                try:
                    got = fn(tmp)
                except Exception as e:  # a set-up that failed says nothing about the change
                    got = {"error": f"UNKNOWN set-up: {type(e).__name__}: {e}"[:900]}
                rows.append({"version": version, "case": name, **got})
                say("ROW", json.dumps(rows[-1]))
                end_held()
    finally:
        code.write_text(committed)
        HOLD.unlink()
        sudo("chown", "-R", f"{os.getuid()}:{os.getgid()}", str(TREE))
    (RES / "probe2.json").write_text(json.dumps(rows, indent=1))
    say("\nROWS", len(rows), "UNKNOWN", sum("error" in r for r in rows))


main()
