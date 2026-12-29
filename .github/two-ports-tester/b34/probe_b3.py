#!/usr/bin/env python3
"""B3 (scratch branch infra-8609/two-ports-tester, INFRA-8609): the model list of a provider whose owner changes
while the list is being written to the model cache.

A real omp in RPC mode loads ext_b3.ts with `-e`. The extension registers provider `tpgw`; its fetchDynamicModels
lists this probe's gateway (list A: tp-a-1..3). The gateway answers that list request only after it has taken the
write lock of the omp's models.db (another connection, as a second omp would), so the omp's write of list A waits.
X ms after the answer the probe creates the trigger file; the extension then replaces the provider (`replace`:
v2, same address and key, so the same cache row, listing B), removes it (`remove`), or does nothing (`keep`, the
control that shows the write was still alive at X). When the extension has acted, the probe releases the lock,
at most about 0.5 s after the trigger, inside omp's 1 s headless lock wait. Then it reads the row.

The fault: list A is stored although the replace/remove was done before the row could land (ack before release).
Next start of `replace` trials: the extension registers v2 (state file); the gateway answers 500; RPC
get_available_models is the list the picker offers. The normal case: no lock, no change; the row is stored and the
second start (gateway down) still offers list A.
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

LIST_A = ["tp-a-1", "tp-a-2", "tp-a-3"]
rows = tp.Rows("b3")


class Gateway:
    """The list endpoint of provider tpgw. A request the extension tags (`x-tp-fetch`) is the list request."""

    def __init__(self):
        self.mode = {"lock_home": None, "down": False}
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
                self.reply(200, {"object": "list", "data": [{"id": i, "object": "model"} for i in LIST_A]})
                outer.t_answer = time.time()
                outer.answered.set()

        self.server = http.server.ThreadingHTTPServer(("127.0.0.1", 0), Handler)
        self.server.daemon_threads = True
        self.url = f"http://127.0.0.1:{self.server.server_address[1]}/v1"
        threading.Thread(target=self.server.serve_forever, daemon=True).start()

    def reset(self, lock_home=None, down=False):
        self.release()
        self.mode = {"lock_home": lock_home, "down": down}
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


def read_rows(home):
    db = find_db(home)
    if not db:
        return {"db": None, "rows": []}
    out = []
    try:
        conn = sqlite3.connect(f"file:{db}?mode=ro", uri=True, timeout=5)
        cols = [c[1] for c in conn.execute("PRAGMA table_info(model_cache)")]
        for r in conn.execute("SELECT * FROM model_cache WHERE provider_id LIKE 'tpgw%'"):
            d = dict(zip(cols, r))
            text = json.dumps(d, default=lambda v: v.decode("utf-8", "replace") if isinstance(v, bytes) else str(v))
            out.append({"provider_id": d.get("provider_id"), "updated_at": d.get("updated_at"),
                        "authoritative": d.get("authoritative"), "has_a": "tp-a-1" in text, "has_b": "tp-b-1" in text,
                        "bytes": len(text)})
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


def provider_ids(resp):
    data = resp.get("data") if isinstance(resp, dict) else None
    models = data.get("models") if isinstance(data, dict) else None
    if not isinstance(models, list):
        return None
    return sorted(m.get("id") for m in models if isinstance(m, dict) and m.get("provider") == "tpgw")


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
    resp = rpc.call("get_available_models", timeout=120)
    code = rpc.close()
    return {"picker_tpgw": provider_ids(resp), "list_requests": gw.tagged - before, "exit": code,
            "error": resp.get("error") if isinstance(resp, dict) else None}


def trial(label, x_ms, action, lock, next_start):
    home, files, env = make_home(label)
    gw.reset(lock_home=home.home if lock else None)
    rpc = Rpc(home, {**env, "TP_B3_ACTION": action}, f"{label}-1")
    row = {"x_ms": x_ms, "action": action, "lock": lock}
    if not gw.answered.wait(150):
        row.update(error="no list request within 150 s", exit=rpc.p.poll(), gateway_log=gw.log[-10:])
        rpc.close()
        rows.add(label, **row)
        return row
    t_answer = gw.t_answer
    time.sleep(max(0.0, t_answer + x_ms / 1000 - time.time()))
    t_trigger = time.time()
    files["trigger"].write_text("go")
    ack, t_ack_seen = None, None
    end = t_trigger + (0.45 if lock else 5.0)
    while time.time() < end:
        if files["ack.json"].exists():
            try:
                ack = json.loads(files["ack.json"].read_text())
                t_ack_seen = time.time()
                break
            except ValueError:
                pass
        time.sleep(0.002)
    if lock:
        if ack:
            time.sleep(0.05)
        t_release = gw.release()
    else:
        t_release = None
    if ack is None:
        end = time.time() + 6
        while time.time() < end and ack is None:
            if files["ack.json"].exists():
                try:
                    ack = json.loads(files["ack.json"].read_text())
                    t_ack_seen = time.time()
                except ValueError:
                    pass
            time.sleep(0.01)
    time.sleep(3)
    stored = read_rows(home.home)
    resp = rpc.call("get_available_models", timeout=90)
    code = rpc.close()
    ms = lambda t: None if t is None or t_answer is None else round((t - t_answer) * 1000)
    row.update(
        lock_note=gw.lock_note, lock_ms=ms(gw.t_lock), trigger_ms=ms(t_trigger),
        ack_ms=ms(ack["at"]) if ack else None, ack_seen_ms=ms(t_ack_seen), release_ms=ms(t_release),
        ack_before_release=bool(ack and t_release and ack["at"] < t_release), ack=ack,
        stored=stored, stored_a=any(r["has_a"] for r in stored["rows"]), stored_b=any(r["has_b"] for r in stored["rows"]),
        session_tpgw=provider_ids(resp), exit1=code,
        ext_log=files["ext.log"].read_text().splitlines()[-12:] if files["ext.log"].exists() else [],
    )
    if lock and action != "none":
        row["fault"] = bool(row["ack_before_release"] and row["stored_a"])
    if next_start:
        row["next_start"] = second_start(home, env, label)
    home.keep(label)
    rows.add(label, **row)
    return row


def main():
    cases = os.environ.get("TP_B3_CASES", "")
    tp.say("B3 gateway", gw.url)
    # The normal case first: the list is stored, and the next start offers it without the gateway.
    trial("normal", 0, "none", False, True)
    for x in (40, 150, 400, 750):
        trial(f"replace-x{x}", x, "replace", True, True)
        trial(f"keep-x{x}", x, "none", True, False)
    for x in (150, 400):
        trial(f"remove-x{x}", x, "remove", True, False)
    faults = [r for r in rows.rows if r.get("fault")]
    alive = sorted(r["x_ms"] for r in rows.rows if r["case"].startswith("keep-") and r.get("stored_a"))
    rows.add("summary", faults=[r["case"] for r in faults], keep_stored_at_x=alive,
             replace_next_start={r["case"]: (r.get("next_start") or {}).get("picker_tpgw") for r in rows.rows
                                 if r["case"].startswith("replace-")},
             normal_next_start=next((r.get("next_start") for r in rows.rows if r["case"] == "normal"), None),
             cases=cases)


if __name__ == "__main__":
    main()
