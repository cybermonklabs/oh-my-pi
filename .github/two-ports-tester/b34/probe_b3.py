#!/usr/bin/env python3
"""B3 (scratch branch infra-8609/two-ports-tester, INFRA-8609): the model list of a provider whose owner changes
while the list is being written to the model cache.

A real omp in RPC mode loads ext_b3.ts with `-e`. The extension registers provider `tpgw`; its fetchDynamicModels
lists this probe's gateway (list A: tp-a-1..N). X ms after the gateway's answer the probe creates the trigger file;
the extension then replaces the provider (`replace`: v2, same address and key, so the same cache row, listing B),
removes it (`remove`), or does nothing (`keep`). It writes an ack with the time it saw the trigger and the time it was
done. In the run of the change v2's list is held back 60 s, so no v2 write can supersede v1's in that run.

A poller reads the omp's models.db (read only, WAL) every ~2 ms and records the last poll that saw no tpgw row and
the first that saw one. The order is then read from clocks, not inferred:
  landed_after_change: list A is stored, and a poll that began 1 ms or more after the extension's `at` (whole ms)
                       still saw no row.
                       This is the fault: the old list landed although its owner had changed.
  landed_before_change: the first poll that saw the row ended before the extension saw the trigger.
  not_stored:          no row with list A.
Two routes to the window between the owner check and the row's landing:
  lock: another connection holds models.db's write lock from the gateway's answer, as a second omp would; it is
        released 0.45 s after the trigger (0.05 s after the ack if the ack came first). List A has 3 models.
  long: no lock; list A has many models, so the row is built in many event-loop slices. A keep run with no trigger
        measures W, from the answer to the row; the change is triggered at fractions of W.
The next start of `replace` runs: the extension registers v2 (state file); the gateway answers 500; RPC
get_available_models is the list the picker offers. The normal case: no lock, no change; the row is stored, and the
second start (gateway down) offers list A.
TP_B3_SQLTRACE=1 in the first run: the extension logs every bun:sqlite statement of 40 ms or more with its stack.
"""
import http.server
import importlib.util
import json
import os
import signal
import sqlite3
import subprocess
import threading
import time
from pathlib import Path

HERE = Path(__file__).resolve().parent
_spec = importlib.util.spec_from_file_location("tp", HERE / "tp.py")
tp = importlib.util.module_from_spec(_spec)
_spec.loader.exec_module(tp)

rows = tp.Rows("b3")
V2_DELAY_MS = 60000


class Gateway:
    """The list endpoint of provider tpgw. A request the extension tags (`x-tp-fetch`) is the list request."""

    def __init__(self):
        self.mode = {"lock_home": None, "down": False, "n": 3}
        self.conn = None
        self.tagged = 0
        self.answered = threading.Event()
        self.t_answer = None
        self.t_lock = None
        self.lock_note = None
        self.log = []
        outer = self

        class Handler(http.server.BaseHTTPRequestHandler):
            protocol_version = "HTTP/1.1"

            def log_message(self, *a):
                pass

            def reply(self, status, body):
                data = json.dumps(body).encode()
                self.send_response(status)
                self.send_header("content-type", "application/json")
                self.send_header("content-length", str(len(data)))
                self.end_headers()
                self.wfile.write(data)

            def do_GET(self):
                tag = self.headers.get("x-tp-fetch")
                outer.log.append([round(time.time(), 3), self.path, tag])
                if not tag:
                    return self.reply(404, {"error": "not here"})
                outer.tagged += 1
                if outer.mode["down"]:
                    return self.reply(500, {"error": "down"})
                if outer.mode["lock_home"] is not None and outer.conn is None:
                    outer.take_lock(outer.mode["lock_home"])
                n = outer.mode["n"]
                self.reply(200, {"object": "list", "data": [{"id": f"tp-a-{i}", "object": "model"} for i in range(1, n + 1)]})
                outer.t_answer = time.time()
                outer.answered.set()

        self.server = http.server.ThreadingHTTPServer(("127.0.0.1", 0), Handler)
        self.server.daemon_threads = True
        self.url = f"http://127.0.0.1:{self.server.server_address[1]}/v1"
        threading.Thread(target=self.server.serve_forever, daemon=True).start()

    def reset(self, lock_home=None, down=False, n=3):
        self.release()
        self.mode = {"lock_home": lock_home, "down": down, "n": n}
        self.answered.clear()
        self.t_answer = self.t_lock = self.lock_note = None
        self.log = []

    def take_lock(self, home):
        deadline = time.time() + 8
        db = None
        while time.time() < deadline:
            db = find_db(home)
            if db and has_table(db, "model_cache"):
                break
            time.sleep(0.02)
        if not db:
            self.lock_note = "no models.db"
            return
        while time.time() < deadline:
            try:
                conn = sqlite3.connect(str(db), timeout=0.2, isolation_level=None, check_same_thread=False)
                mode = conn.execute("PRAGMA journal_mode").fetchone()[0]
                conn.execute("BEGIN IMMEDIATE")
                self.conn, self.t_lock = conn, time.time()
                self.lock_note = f"held {db.name} journal_mode={mode}"
                return
            except sqlite3.OperationalError as e:
                self.lock_note = f"retry: {e}"
                time.sleep(0.01)

    def release(self):
        if self.conn is not None:
            try:
                self.conn.execute("ROLLBACK")
            except sqlite3.Error:
                pass
            self.conn.close()
            self.conn = None
            return time.time()
        return None


def find_db(home):
    first = Path(home) / ".omp" / "agent" / "models.db"
    if first.exists():
        return first
    found = sorted(Path(home).rglob("models.db"))
    return found[0] if found else None


def has_table(db, name):
    try:
        conn = sqlite3.connect(f"file:{db}?mode=ro", uri=True, timeout=0.2)
        try:
            return conn.execute("SELECT 1 FROM sqlite_master WHERE name = ?", (name,)).fetchone() is not None
        finally:
            conn.close()
    except sqlite3.Error:
        return False


class Poller:
    """Polls the tpgw rows of models.db (columns before the payload only) every ~2 ms, read only."""

    def __init__(self, home):
        self.home = home
        self.stop = False
        self.events = []
        self.first_row = None
        self.last_empty = None
        self.polls = 0
        self.errors = []
        self.prev = None
        self.t = threading.Thread(target=self.run, daemon=True)
        self.t.start()

    def run(self):
        conn = None
        while not self.stop:
            if conn is None:
                db = find_db(self.home)
                if db and has_table(db, "model_cache"):
                    try:
                        conn = sqlite3.connect(f"file:{db}?mode=ro", uri=True, timeout=0.05, isolation_level=None,
                                               check_same_thread=False)
                    except sqlite3.Error as e:
                        self.errors.append(str(e))
                        conn = None
                if conn is None:
                    time.sleep(0.005)
                    continue
            t0 = time.time()
            try:
                state = tuple(sorted(conn.execute(
                    "SELECT provider_id, updated_at, models_hash FROM model_cache WHERE provider_id LIKE 'tpgw%'").fetchall()))
            except sqlite3.Error as e:
                if len(self.errors) < 20:
                    self.errors.append(f"{round(t0, 3)} {e}")
                time.sleep(0.002)
                continue
            t1 = time.time()
            self.polls += 1
            if not state and self.first_row is None:
                self.last_empty = t0
            if state and self.first_row is None:
                self.first_row = (t0, t1)
            if state != self.prev:
                if len(self.events) < 30:
                    self.events.append([round(t0, 4), round(t1, 4), [list(r) for r in state]])
                self.prev = state
            time.sleep(0.002)
        if conn is not None:
            conn.close()

    def halt(self):
        self.stop = True
        self.t.join(2)


def read_rows(home):
    db = find_db(home)
    if not db:
        return {"db": None, "rows": []}
    out = []
    try:
        conn = sqlite3.connect(f"file:{db}?mode=ro", uri=True, timeout=5)
        for r in conn.execute("SELECT provider_id, updated_at, authoritative, length(models), instr(models, 'tp-a-1') > 0,"
                              " instr(models, 'tp-b-1') > 0 FROM model_cache WHERE provider_id LIKE 'tpgw%'"):
            out.append({"provider_id": r[0], "updated_at": r[1], "authoritative": r[2], "bytes": r[3],
                        "has_a": bool(r[4]), "has_b": bool(r[5])})
        conn.close()
    except sqlite3.Error as e:
        return {"db": str(db), "rows": out, "error": str(e)}
    return {"db": str(db), "rows": out}


class Rpc:
    """omp --mode rpc: one JSON command per line on stdin, responses and events on stdout."""

    def __init__(self, home, env, label):
        self.err = tp.RES / "logs" / f"b3-{label}-{tp.VARIANT}.err"
        self.out = (tp.RES / "logs" / f"b3-{label}-{tp.VARIANT}.out").open("w")
        self.p = subprocess.Popen([*tp.OMP, "--mode", "rpc", "-e", str(home.dir / "ext_b3.ts")], env=env,
                                  cwd=home.work, stdin=subprocess.PIPE, stdout=subprocess.PIPE,
                                  stderr=self.err.open("w"), start_new_session=True)
        self.lines, self.cv, self.n = [], threading.Condition(), 0
        threading.Thread(target=self.pump, daemon=True).start()

    def pump(self):
        for raw in self.p.stdout:
            text = raw.decode("utf-8", "replace")
            self.out.write(text[:2000] + ("\n" if not text.endswith("\n") else ""))
            self.out.flush()
            try:
                msg = json.loads(text)
            except ValueError:
                continue
            with self.cv:
                self.lines.append(msg)
                self.cv.notify_all()

    def call(self, kind, timeout=90):
        self.n += 1
        cid = f"tp{self.n}"
        try:
            self.p.stdin.write((json.dumps({"id": cid, "type": kind}) + "\n").encode())
            self.p.stdin.flush()
        except OSError as e:
            return {"error": f"stdin: {e}"}
        end = time.time() + timeout
        with self.cv:
            while time.time() < end:
                for m in self.lines:
                    if isinstance(m, dict) and m.get("type") == "response" and m.get("id") == cid:
                        return m
                self.cv.wait(0.2)
        return {"error": "timeout", "exit": self.p.poll()}

    def close(self):
        try:
            self.p.stdin.close()
        except OSError:
            pass
        try:
            self.p.wait(20)
        except subprocess.TimeoutExpired:
            os.killpg(self.p.pid, signal.SIGKILL)
            self.p.wait()
        self.out.close()
        return self.p.returncode


def picker(resp):
    """The tpgw models RPC get_available_models offers, counted: all, list A, list B."""
    data = resp.get("data") if isinstance(resp, dict) else None
    models = data.get("models") if isinstance(data, dict) else None
    if not isinstance(models, list):
        return None
    ids = [m.get("id") for m in models if isinstance(m, dict) and m.get("provider") == "tpgw"]
    return {"n": len(ids), "a": sum(1 for i in ids if str(i).startswith("tp-a-")),
            "b": sum(1 for i in ids if str(i).startswith("tp-b-"))}


model = tp.Model(lambda req: tp.Reply("OK"), name="b3-model")
gw = Gateway()


def make_home(label):
    home = tp.Home(f"b3-{label}", model.url)
    # A provider with static models and no discovery or endpoint detection (api openai-responses), so the only
    # list request and the only model cache row of the run are tpgw's.
    (home.agent / "models.yml").write_text(json.dumps({"providers": {"fake": {
        "baseUrl": model.url, "api": "openai-responses", "auth": "none",
        "models": [{"id": "m", "name": "M", "reasoning": False, "input": ["text"], "contextWindow": 200000,
                    "maxTokens": 4096}]}}}))
    (home.dir / "ext_b3.ts").write_text((HERE / "ext_b3.ts").read_text())
    files = {k: home.dir / k for k in ("trigger", "ack.json", "state", "ext.log")}
    env = {**home.env, "TP_GW_URL": gw.url, "TP_GW_KEY": "sk-tp-b3", "TP_B3_TRIGGER": str(files["trigger"]),
           "TP_B3_ACK": str(files["ack.json"]), "TP_B3_STATE": str(files["state"]), "TP_B3_LOG": str(files["ext.log"])}
    return home, files, env


def second_start(home, env, label):
    """The next start, with the gateway refusing the list: what the picker offers comes from the cache."""
    gw.reset(down=True)
    before = gw.tagged
    rpc = Rpc(home, {**env, "TP_B3_ACTION": "none", "TP_B3_TRIGGER": ""}, f"{label}-2")
    resp = rpc.call("get_available_models", timeout=180)
    code = rpc.close()
    return {"picker_tpgw": picker(resp), "list_requests": gw.tagged - before, "exit": code,
            "error": resp.get("error") if isinstance(resp, dict) else None}


def read_ack(path):
    try:
        return json.loads(path.read_text())
    except (OSError, ValueError):
        return None


def trial(label, action, x_ms=None, lock=False, n=3, next_start=False):
    home, files, env = make_home(label)
    gw.reset(lock_home=home.home if lock else None, n=n)
    poller = Poller(home.home)
    env1 = {**env, "TP_B3_ACTION": action, "TP_B3_SQLTRACE": "1", "TP_B3_V2_DELAY_MS": str(V2_DELAY_MS)}
    if x_ms is None:
        env1["TP_B3_TRIGGER"] = ""
    rpc = Rpc(home, env1, f"{label}-1")
    row = {"route": "lock" if lock else ("long" if n > 3 else "plain"), "action": action, "x_ms": x_ms, "n": n}
    if not gw.answered.wait(150):
        poller.halt()
        row.update(error="no list request within 150 s", exit=rpc.p.poll(), gateway_log=gw.log[-10:])
        rpc.close()
        rows.add(label, **row)
        return row
    t_answer = gw.t_answer
    t_trigger = t_release = None
    ack = None
    if x_ms is not None:
        time.sleep(max(0.0, t_answer + x_ms / 1000 - time.time()))
        t_trigger = time.time()
        files["trigger"].write_text("go")
        end = t_trigger + (0.45 if lock else 30.0)
        while time.time() < end and ack is None:
            ack = read_ack(files["ack.json"]) if files["ack.json"].exists() else None
            time.sleep(0.002)
        if lock:
            if ack:
                time.sleep(0.05)
            t_release = gw.release()
        end = time.time() + 10
        while ack is None and time.time() < end:
            ack = read_ack(files["ack.json"]) if files["ack.json"].exists() else None
            time.sleep(0.01)
    # Settle: the row's state unchanged for 2 s (at most 30 s).
    end, last, stable_since = time.time() + 30, None, time.time()
    while time.time() < end:
        if poller.prev != last:
            last, stable_since = poller.prev, time.time()
        if time.time() - stable_since >= 2 and time.time() - t_answer >= 3:
            break
        time.sleep(0.05)
    poller.halt()
    stored = read_rows(home.home)
    # The list in the run itself, for the controls only: in a change run the call could wait for v2's held-back list.
    resp = rpc.call("get_available_models", timeout=180) if action == "none" else None
    code = rpc.close()
    ms = lambda t: None if t is None or t_answer is None else round((t - t_answer) * 1000, 1)
    stored_a = any(r["has_a"] for r in stored["rows"])
    first, last_empty = poller.first_row, poller.last_empty
    if not stored_a:
        order = "not_stored"
    elif ack is None:
        order = "no_ack"
    # `at` is Date.now() (whole ms, cut down), so the change may have ended up to 1 ms after it.
    elif last_empty is not None and last_empty >= ack["at"] + 0.001:
        order = "landed_after_change"
    elif first is not None and first[1] < ack["started"]:
        order = "landed_before_change"
    else:
        order = "overlap"
    ext_lines = files["ext.log"].read_text().splitlines() if files["ext.log"].exists() else []
    row.update(
        lock_note=gw.lock_note, lock_ms=ms(gw.t_lock), trigger_ms=ms(t_trigger),
        ack_started_ms=ms(ack["started"]) if ack else None, ack_ms=ms(ack["at"]) if ack else None,
        release_ms=ms(t_release), ack=ack,
        row_last_empty_ms=ms(last_empty), row_first_seen_ms=[ms(first[0]), ms(first[1])] if first else None,
        polls=poller.polls, poll_errors=poller.errors[:5], row_events=[[ms(a), ms(b), s] for a, b, s in poller.events],
        stored=stored, stored_a=stored_a, stored_b=any(r["has_b"] for r in stored["rows"]), order=order,
        session_tpgw=picker(resp), exit1=code,
        slow_sql=[l for l in ext_lines if "slow-sql" in l][:12],
        sqltrace=[l for l in ext_lines if "sqltrace" in l][:2],
        ext_log=[l for l in ext_lines if "slow-sql" not in l][-12:],
    )
    if action != "none" and x_ms is not None:
        row["fault"] = order == "landed_after_change"
    if next_start:
        row["next_start"] = second_start(home, env, label)
    home.keep(label)
    rows.add(label, **row)
    return row


def main():
    tp.say("B3 gateway", gw.url)
    # The normal case first: the list is stored, and the next start offers it without the gateway.
    trial("normal", "none", None, False, 3, True)
    # Route lock.
    for x in (40, 150, 400):
        trial(f"lock-replace-x{x}", "replace", x, True, 3, True)
    for x in (40, 400):
        trial(f"lock-keep-x{x}", "none", x, True, 3, False)
    for x in (150, 400):
        trial(f"lock-remove-x{x}", "remove", x, True, 3, False)
    # Route long: measure W with no trigger, grow the list once if W is short, then sweep the trigger over W.
    n = int(os.environ.get("TP_B3_LONG_N", "20000"))
    calib = trial(f"long-keep-n{n}", "none", None, False, n, True)
    w = (calib.get("row_first_seen_ms") or [None, None])[1]
    if w is not None and w < 200 and n < 80000:
        n = min(80000, int(n * 300 / max(w, 10)))
        calib = trial(f"long-keep-n{n}", "none", None, False, n, False)
        w = (calib.get("row_first_seen_ms") or [None, None])[1]
    if w is None:
        rows.add("long-skipped", reason="the keep run stored no row", n=n)
    else:
        for f in (0.05, 0.2, 0.35, 0.5, 0.6, 0.7, 0.78, 0.85, 0.9, 0.94, 0.97, 1.0, 1.05):
            x = max(1, round(w * f))
            trial(f"long-replace-f{int(f * 100)}", "replace", x, False, n, True)
        for f in (0.5, 0.8, 0.95):
            trial(f"long-remove-f{int(f * 100)}", "remove", max(1, round(w * f)), False, n, False)
        trial("long-keep-f90", "none", max(1, round(w * 0.9)), False, n, False)
    changed = [r for r in rows.rows if r.get("action") in ("replace", "remove") and r.get("x_ms") is not None]
    by_route = {}
    for r in changed:
        k = f"{r['route']}-{r['action']}"
        by_route.setdefault(k, {}).setdefault(r["order"], []).append(r["case"])
    rows.add("summary", long_n=n, long_w_ms=w, orders=by_route,
             faults=[r["case"] for r in changed if r.get("fault")],
             replace_next_start={r["case"]: (r.get("next_start") or {}).get("picker_tpgw") for r in changed
                                 if r["action"] == "replace"},
             normal_next_start=next((r.get("next_start") for r in rows.rows if r["case"] == "normal"), None),
             slow_sql_lock=sorted({l.split(" @ ")[0].split(" ", 5)[-1] for r in rows.rows if r.get("route") == "lock"
                                   for l in r.get("slow_sql", [])})[:10])


if __name__ == "__main__":
    main()
