#!/usr/bin/env python3
"""Subject A of the scratch branch infra-8609/two-ports-tester: messages between agents (81c816868c5a, 614edd5af743).

A real omp in print mode (`-p`), real subagents (worker threads, the default), a scripted model server, an extension
where the public extension API is the interface (ctx.backgroundToolCall), and for A4 a PostgreSQL session store behind a
relay that can hang or refuse. Cases (TP_CASES picks some, comma-separated; default all):

  a1  every job slot taken (async.maxJobs 1, the slot held by a subagent that waits for main): main's answer gets through
  a2  ctx.backgroundToolCall from a subagent's worker: a running call moves; a call aborted just before does not
  a3  an answer arrives exactly once, under the asker's id, another case, `parent`, a hard link of its journal, and to a
      parked asker that the answer revives; the answering agent sends no automatic second answer
  a4  a session store that hangs or refuses holds up no message to an unrelated agent; the main loop's lag is measured
  a6  a reply that settles exactly while a subagent's `wait` begins: the wait must end at once, not at its window
"""
import importlib.util
import json
import os
import re
import socket
import threading
import time
from pathlib import Path

HERE = Path(__file__).resolve().parent
spec = importlib.util.spec_from_file_location("tp", HERE.parent / "tp.py")
tp = importlib.util.module_from_spec(spec)
spec.loader.exec_module(tp)
say, Reply, Model, Home = tp.say, tp.Reply, tp.Model, tp.Home
rows = tp.Rows("a")
CASES = [c for c in os.environ.get("TP_CASES", "").split(",") if c] or ["a1", "a2", "a3", "a4", "a6"]
OMP_ARGS = ["--no-title", "--no-lsp"]


# ---------------------------------------------------------------- reading a request


def who(req):
    """`main`, or the ROLE:<NAME> its assignment carries: the first user message with SCENARIO: (main's prompt) or
    ROLE: (an assignment) decides; then the system prompt, in case an assignment rides there."""
    for u in [*req["users"], req["system"]]:
        m = re.search(r"SCENARIO:|ROLE:([A-Z0-9-]+)", u)
        if m:
            return m.group(1) or "main"
    return "UNKNOWN"


def calls_so_far(req):
    """[(tool_call_id, name, args)] of every assistant tool call in the request."""
    out = []
    for m in req["messages"]:
        if m.get("role") == "assistant":
            for c in m.get("tool_calls") or []:
                f = c.get("function") or {}
                try:
                    args = json.loads(f.get("arguments") or "{}")
                except ValueError:
                    args = {}
                out.append((c.get("id"), f.get("name"), args))
    return out


def last_tool(req):
    """(name, text) of the newest tool result, and the messages after it (injected turns)."""
    msgs = req["messages"]
    names = {cid: name for cid, name, _ in calls_so_far(req)}
    for i in range(len(msgs) - 1, -1, -1):
        if msgs[i].get("role") == "tool":
            return names.get(msgs[i].get("tool_call_id")), tp.text_of(msgs[i].get("content")), msgs[i + 1:]
    return None, "", []


def count_calls(req, name):
    return sum(1 for _, n, _ in calls_so_far(req) if n == name)


def user_texts(req):
    """Texts that reach the agent from outside: its prompts and injected messages (any role but its own, tools, system)."""
    return [tp.text_of(m.get("content")) for m in req["messages"] if m.get("role") not in ("assistant", "tool", "system")]


def task_call(req, items, context="# Goal\nFollow the scripted roles."):
    params = (req["tools"].get("task") or {}).get("properties") or {}
    items = [{"name": n, "task": t, "solutionSpace": "one scripted answer"} for n, t in items]
    if "tasks" in params:
        return ("task", {"context": context, "tasks": items})
    return ("task", items[0])


def tool_texts(req, name):
    names = {cid: n for cid, n, _ in calls_so_far(req)}
    return [tp.text_of(m.get("content")) for m in req["messages"] if m.get("role") == "tool" and names.get(m.get("tool_call_id")) == name]


def scripted(fn):
    """The model log names the agent of each request."""
    def wrapped(req):
        req["who"] = who(req)
        return fn(req)
    return wrapped


def wait_until(pred, seconds, step=0.02):
    end = time.time() + seconds
    while time.time() < end:
        if pred():
            return True
        time.sleep(step)
    return False


def run_main(home, prompt, timeout, extra=(), extra_env=None):
    code, out, err, secs = home.run([*OMP_ARGS, *extra, "-p", prompt], timeout=timeout, extra_env=extra_env)
    return {"exit": code, "seconds": secs, "stdout_tail": out[-400:], "stderr_tail": err[-1500:]}


# ---------------------------------------------------------------- a1


def case_a1():
    """async.maxJobs 1. Main spawns Waiter (the one slot); Waiter waits for main's message; main sends ANSWER-42 once
    Waiter's wait has begun. The published release and the commit accept the message; the parent refuses it."""
    st = {"waiting_at": None, "write_result": None, "waiter_final": None, "waiter_waits": 0, "main_waits": 0}

    def script(req):
        w = who(req)
        name, text, after = last_tool(req)
        if w == "WAITER":
            if any("ANSWER-42" in u for u in user_texts(req)) or "ANSWER-42" in "\n".join(tool_texts(req, "wait")):
                st["waiter_final"] = "HELPER-GOT-ANSWER-42"
                return Reply("HELPER-GOT-ANSWER-42")
            refused = st["write_result"] and "limit" in st["write_result"].lower()
            if st["waiter_waits"] >= 2 or (refused and st["waiter_waits"] >= 1):
                st["waiter_final"] = "HELPER-NO-ANSWER"
                return Reply("HELPER-NO-ANSWER")
            st["waiter_waits"] += 1
            st["waiting_at"] = st["waiting_at"] or time.time()
            return Reply(calls=[("wait", {})])
        if w != "main":
            return Reply(f"UNEXPECTED {w}")
        if count_calls(req, "task") == 0:
            return Reply(calls=[task_call(req, [("Waiter", "ROLE:WAITER Wait for your parent's message with the code, then say it.")])])
        if name == "task":
            wait_until(lambda: st["waiting_at"], 60)
            time.sleep(0.5)
            return Reply(calls=[("write", {"path": "agent://Waiter", "content": "ANSWER-42"})])
        if name == "write":
            st["write_result"] = text
            if "limit" in text.lower():
                return Reply("MAIN-DONE-REFUSED")
            return Reply(calls=[("wait", {})])
        if name == "wait":
            st["main_waits"] += 1
            done = "HELPER-GOT" in req["all"] or "HELPER-NO-ANSWER" in req["all"]
            if done or st["main_waits"] >= 8:
                return Reply("MAIN-DONE")
            return Reply(calls=[("wait", {})])
        return Reply("MAIN-DONE")

    model = Model(scripted(script), "a1")
    home = Home("a1", model.url, {"async": {"maxJobs": 1}})
    res = run_main(home, "SCENARIO:A1", 300)
    refused = bool(st["write_result"] and "limit" in st["write_result"].lower())
    rows.add("a1 every job slot taken, one job waits for main's answer", write_result=st["write_result"],
             answer_refused=refused, waiter_final=st["waiter_final"], answer_reached_waiter=st["waiter_final"] == "HELPER-GOT-ANSWER-42",
             waiter_waits=st["waiter_waits"], requests=len(model.log), **res)
    home.keep("a1")


# ---------------------------------------------------------------- a2

EXTENSION = r"""
import * as fs from "node:fs";
import * as path from "node:path";
import { isMainThread } from "node:worker_threads";

export default function (pi: any) {
	const log = (ctx: any, entry: Record<string, unknown>) => {
		try {
			fs.appendFileSync(path.join(ctx.cwd, "tp-extension.jsonl"), JSON.stringify({ t: Date.now(), mainThread: isMainThread, ...entry }) + "\n");
		} catch {}
	};
	pi.on("session_start", async (_event: any, ctx: any) => {
		if (!process.env.TP_LAG) return;
		let last = Date.now();
		let worst = 0;
		let ticks = 0;
		setInterval(() => {
			const now = Date.now();
			const lag = now - last - 50;
			last = now;
			ticks++;
			if (lag > worst) worst = lag;
			if (ticks % 10 === 0) {
				log(ctx, { op: "lag", worst, ticks });
				worst = 0;
			}
		}, 50).unref?.();
	});
	pi.on("tool_execution_start", async (event: any, ctx: any) => {
		const marker = JSON.stringify(event.args ?? {});
		const mode = /PROMOTE-ME/.test(marker) ? "promote" : /ABORT-THEN-PROMOTE/.test(marker) ? "abort-then-promote" : undefined;
		if (!mode) return;
		log(ctx, { op: "start", mode, tool: event.toolName, id: event.toolCallId });
		setTimeout(() => {
			let result: unknown;
			let error: string | undefined;
			try {
				if (mode === "abort-then-promote") ctx.abort();
				result = ctx.backgroundToolCall(event.toolCallId);
			} catch (e) {
				error = String(e);
			}
			let jobs: unknown;
			try {
				jobs = ctx.getAsyncJobSnapshot();
			} catch (e) {
				jobs = String(e);
			}
			log(ctx, { op: mode, tool: event.toolName, id: event.toolCallId, result: result ?? null, error, jobs });
			setTimeout(() => {
				let later: unknown;
				try {
					later = ctx.getAsyncJobSnapshot();
				} catch (e) {
					later = String(e);
				}
				log(ctx, { op: "jobs-later", tool: event.toolName, id: event.toolCallId, jobs: later });
			}, 4000);
		}, 2000);
	});
	pi.on("tool_execution_end", async (event: any, ctx: any) => {
		const marker = JSON.stringify(event.result ?? {});
		log(ctx, { op: "end", tool: event.toolName, id: event.toolCallId, isError: event.isError, result: marker.slice(0, 600) });
	});
}
"""


def extension_log(home):
    f = home.work / "tp-extension.jsonl"
    return [json.loads(x) for x in f.read_text().splitlines()] if f.exists() else []


def case_a2():
    """A subagent (worker) runs three calls; the extension acts 2 s into each: bash PROMOTE-ME (moves: the job id),
    bash ABORT-THEN-PROMOTE and python ABORT-THEN-PROMOTE (ctx.abort(), then the request in the same tick: must not move)."""
    for step in ("promote", "abort-bash", "abort-python"):
        st = {"final": None}

        def script(req, step=step):
            w = who(req)
            name, text, after = last_tool(req)
            if w == "MOVER":
                if count_calls(req, "bash") + count_calls(req, "eval") == 0:
                    if step == "promote":
                        return Reply(calls=[("bash", {"command": "echo PROMOTE-ME; sleep 8; echo BASH-END-MARK"})])
                    if step == "abort-bash":
                        return Reply(calls=[("bash", {"command": "echo ABORT-THEN-PROMOTE; sleep 8; echo BASH-END-MARK"})])
                    return Reply(calls=[("eval", {"language": "py", "title": "zebra", "code": "print('ABORT-THEN-PROMOTE')\nimport time\ntime.sleep(8)\nprint('PY-END-MARK')"})])
                if name in ("bash", "eval") and count_calls(req, "wait") == 0 and step == "promote":
                    return Reply(calls=[("wait", {})])
                st["final"] = "MOVER-DONE"
                return Reply("MOVER-DONE")
            if count_calls(req, "task") == 0:
                return Reply(calls=[task_call(req, [("Mover", "ROLE:MOVER Run the command, then report.")])])
            if count_calls(req, "wait") < 6 and "MOVER-DONE" not in req["all"]:
                return Reply(calls=[("wait", {})])
            return Reply("MAIN-DONE")

        model = Model(scripted(script), f"a2-{step}")
        home = Home(f"a2-{step}", model.url, {"bash": {"autoBackground": {"enabled": True, "thresholdMs": 600000}},
                                             "eval": {"autoBackground": {"enabled": True, "thresholdMs": 600000}}})
        ext = home.dir / "tp-ext.ts"
        ext.write_text(EXTENSION)
        res = run_main(home, "SCENARIO:A2", 180, extra=["-e", str(ext)])
        log = extension_log(home)
        acted = [x for x in log if x.get("op") in ("promote", "abort-then-promote")]
        ends = [x for x in log if x.get("op") == "end"]
        later = [x for x in log if x.get("op") == "jobs-later"]
        rows.add(f"a2 {step}", acted=acted, ends=ends, jobs_later=later,
                 moved=[x.get("result") for x in acted], acted_on_worker=[not x.get("mainThread") for x in acted],
                 mover_final=st["final"], requests=len(model.log), **res)
        home.keep(f"a2-{step}")


# ---------------------------------------------------------------- a3


def case_a3():
    """Main spawns Asker and Answerer. Answerer says READY and goes idle. Asker asks Answerer QUESTION, then waits.
    Answerer, woken, writes ANSWER to the asker under one name form, then ends its turn with WAKE-TEXT at once.
    `parent`: Asker spawns Answerer itself (depth 2). `revived`: Asker ends its turn after asking and is parked
    (idle TTL 1.5 s); Answerer answers 8 s later, which revives it. Counted: how many ANSWER and WAKE-TEXT messages
    reach Asker, and what its waits returned."""
    forms = [("exact", "Asker"), ("other-case", "asker"), ("parent", "parent"), ("journal-link", "AskerLink"),
             ("revived", "Asker"), ("revived-other-case", "ASKER")]
    for label, form in forms:
        for attempt in range(2):
            one_a3(label, form, attempt)


def one_a3(label, form, attempt):
    depth2 = label == "parent"
    revive = label.startswith("revived")
    st = {"answerer_ready": None, "asked": None, "answered_at": None, "asker_requests": [], "linked": None,
          "answer_text": None, "asker_waits": [], "answer_seen": None}
    tag = f"{label}-{attempt}"

    def script(req):
        w = who(req)
        name, text, after = last_tool(req)
        if w == "ANSWERER":
            if not any("QUESTION-A3" in u for u in user_texts(req)):
                st["answerer_ready"] = st["answerer_ready"] or time.time()
                return Reply("READY")
            if name == "write" and "ANSWER-A3" in json.dumps(calls_so_far(req)[-1][2]):
                st["answer_text"] = text
                return Reply("WAKE-TEXT-A3")
            if revive:
                time.sleep(8)
            st["answered_at"] = time.time()
            return Reply(calls=[("write", {"path": f"agent://{form}", "content": "ANSWER-A3"})])
        if w == "ASKER":
            st["asker_requests"].append({"t": time.time(), "answers": sum(u.count("ANSWER-A3") for u in user_texts(req)),
                                         "relays": sum(u.count("WAKE-TEXT-A3") for u in user_texts(req)), "last_tool": name,
                                         "last_text": text[:300]})
            got = sum(u.count("ANSWER-A3") for u in user_texts(req))
            if got and not st["answer_seen"]:
                st["answer_seen"] = time.time()
            if depth2 and count_calls(req, "task") == 0:
                return Reply(calls=[task_call(req, [("Answerer", "ROLE:ANSWERER Say READY; later answer questions.")])])
            if depth2 and name == "task" and not st["answerer_ready"]:
                wait_until(lambda: st["answerer_ready"], 60)
            if count_calls(req, "write") == 0:
                wait_until(lambda: st["answerer_ready"], 60)
                time.sleep(1.5)
                st["asked"] = time.time()
                # A nested child's id carries its parent's: Asker.Answerer
                target = "Asker.Answerer" if depth2 and "Asker.Answerer" in req["all"] else "Answerer"
                return Reply(calls=[("write", {"path": f"agent://{target}", "content": "QUESTION-A3: what is the code?"})])
            if got:
                return Reply("ASKER-DONE")
            if revive:
                return Reply("ASKED-AND-STOPPED")
            if name == "wait":
                st["asker_waits"].append(text[:300])
            if len(st["asker_waits"]) >= 5:
                return Reply("ASKER-GAVE-UP")
            return Reply(calls=[("wait", {})])
        # main: wait for the jobs, then keep the process alive (sleep calls) until the round is over
        if count_calls(req, "task") == 0:
            items = [("Asker", "ROLE:ASKER Ask Answerer for the code and wait for it.")]
            if not depth2:
                items.append(("Answerer", "ROLE:ANSWERER Say READY; later answer questions."))
            return Reply(calls=[task_call(req, items)])
        seen = st["answer_seen"]
        st["t0"] = st.get("t0") or time.time()
        if (seen and time.time() - seen > 10) or (st["asked"] and time.time() - st["asked"] > 80) or time.time() - st["t0"] > 170:
            return Reply("MAIN-DONE")
        if name == "wait" and "Nothing to wait for" in text:
            return Reply(calls=[("bash", {"command": "sleep 4; echo LINGER"})])
        return Reply(calls=[("wait", {})])

    model = Model(scripted(script), f"a3-{tag}")
    cfg = {"task": {"maxRecursionDepth": 2 if depth2 else 1, "agentIdleTtlMs": 1500 if revive else 420000}}
    home = Home(f"a3-{tag}", model.url, cfg)

    def link_journal():
        # A second name of Asker's journal, made once the journal exists (a hard link, as a copy tool could leave).
        if label != "journal-link":
            return
        for _ in range(600):
            for f in home.sessions():
                if f.name == "Asker.jsonl":
                    link = f.with_name("AskerLink.jsonl")
                    try:
                        os.link(f, link)
                        st["linked"] = str(link.relative_to(home.home))
                    except OSError as e:
                        st["linked"] = f"FAILED {e}"
                    return
            time.sleep(0.05)
        st["linked"] = "UNKNOWN: no Asker.jsonl"

    threading.Thread(target=link_journal, daemon=True).start()
    res = run_main(home, "SCENARIO:A3", 240)
    final = st["asker_requests"][-1] if st["asker_requests"] else {}
    rows.add(f"a3 answer under {label}", attempt=attempt, form=form, linked=st["linked"],
             answers_reaching_asker=final.get("answers"), automatic_answers_reaching_asker=final.get("relays"),
             answerer_write_result=st["answer_text"], asker_wait_results=st["asker_waits"],
             asker_requests=len(st["asker_requests"]), asker_timeline=st["asker_requests"][-6:], **res)
    home.keep(f"a3-{tag}")


# ---------------------------------------------------------------- a4


class Relay:
    """127.0.0.1:<port> -> 127.0.0.1:<target>, in mode pass, hang (accept and forward nothing, keep sockets open), or
    refuse (close every connection at once, and each new one)."""

    def __init__(self, target):
        self.target, self.mode, self.socks, self.lock = target, "pass", [], threading.Lock()
        self.server = socket.socket(socket.AF_INET, socket.SOCK_STREAM)
        self.server.setsockopt(socket.SOL_SOCKET, socket.SO_REUSEADDR, 1)
        self.server.bind(("127.0.0.1", 0))
        self.server.listen(64)
        self.port = self.server.getsockname()[1]
        threading.Thread(target=self.serve, daemon=True).start()

    def set(self, mode):
        self.mode = mode
        if mode == "refuse":
            with self.lock:
                for s in self.socks:
                    try:
                        s.setsockopt(socket.SOL_SOCKET, socket.SO_LINGER, b"\x01\x00\x00\x00\x00\x00\x00\x00")
                        s.close()
                    except OSError:
                        pass
                self.socks.clear()

    def pump(self, a, b):
        try:
            while True:
                data = a.recv(65536)
                if not data:
                    break
                while self.mode == "hang":
                    time.sleep(0.05)
                if self.mode == "refuse":
                    break
                b.sendall(data)
        except OSError:
            pass
        for s in (a, b):
            try:
                s.close()
            except OSError:
                pass

    def serve(self):
        while True:
            a, _ = self.server.accept()
            if self.mode == "refuse":
                a.close()
                continue
            try:
                b = socket.create_connection(("127.0.0.1", self.target))
            except OSError:
                a.close()
                continue
            with self.lock:
                self.socks += [a, b]
            threading.Thread(target=self.pump, args=(a, b), daemon=True).start()
            threading.Thread(target=self.pump, args=(b, a), daemon=True).start()


def case_a4():
    """Session store: PostgreSQL (the job's service) behind Relay. Main spawns Helper, which waits for main. Then the
    store hangs (or refuses) and main sends two messages in one turn: M1 to the unknown name Ghost (its delivery looks
    the name up in the store), M2 to Helper. M2 must reach Helper at once. An extension on main's thread reports the
    largest lateness of a 50 ms timer for each 0.5 s."""
    pg = os.environ.get("TP_PG_PORT")
    if not pg:
        rows.add("a4 store", error="UNKNOWN: no PostgreSQL service in this job (TP_PG_PORT unset)")
        return
    for mode in ("hang", "refuse", "pass"):
        relay = Relay(int(pg))
        st = {"helper_waiting": None, "sent_at": None, "m2_at": None, "helper_waits": 0, "results": None}

        def script(req, mode=mode, relay=relay):
            w = who(req)
            name, text, after = last_tool(req)
            if w == "HELPER":
                if any("M2-UNRELATED" in u for u in user_texts(req)):
                    st["m2_at"] = st["m2_at"] or time.time()
                    return Reply("HELPER-GOT-M2")
                if st["helper_waits"] >= 6:
                    return Reply("HELPER-NO-M2")
                st["helper_waits"] += 1
                st["helper_waiting"] = st["helper_waiting"] or time.time()
                return Reply(calls=[("wait", {})])
            if count_calls(req, "task") == 0:
                return Reply(calls=[task_call(req, [("Helper", "ROLE:HELPER Wait for your parent's message, then say done.")])])
            if name == "task":
                wait_until(lambda: st["helper_waiting"], 60)
                time.sleep(1.0)
                relay.set(mode)
                st["sent_at"] = time.time()
                threading.Timer(25, relay.set, args=("pass",)).start()
                return Reply(calls=[("write", {"path": "agent://Ghost", "content": "M1-TO-AN-UNKNOWN-NAME"}),
                                    ("write", {"path": "agent://Helper", "content": "M2-UNRELATED"})])
            if name == "write":
                st["results"] = tool_texts(req, "write")
            if count_calls(req, "wait") < 8 and "HELPER-GOT-M2" not in req["all"] and "HELPER-NO-M2" not in req["all"]:
                return Reply(calls=[("wait", {})])
            return Reply("MAIN-DONE")

        model = Model(scripted(script), f"a4-{mode}")
        home = Home(f"a4-{mode}", model.url, {"session": {"storage": "sql", "sql": {"dsnFile": "__DSN__"}}})
        dsn = home.dir / "dsn"
        dsn.write_text(f"postgres://postgres:tp@127.0.0.1:{relay.port}/postgres\n")
        cfg = json.loads((home.agent / "config.yml").read_text())
        cfg["session"]["sql"]["dsnFile"] = str(dsn)
        (home.agent / "config.yml").write_text(json.dumps(cfg))
        ext = home.dir / "tp-ext.ts"
        ext.write_text(EXTENSION)
        res = run_main(home, "SCENARIO:A4", 200, extra=["-e", str(ext)], extra_env={"TP_LAG": "1"})
        lag = [x for x in extension_log(home) if x.get("op") == "lag"]
        main_lag = [x for x in lag if x.get("mainThread")]
        during = [x["worst"] for x in main_lag if st["sent_at"] and st["sent_at"] <= x["t"] / 1000 <= st["sent_at"] + 25]
        rows.add(f"a4 store {mode}", m2_seconds_after_send=round(st["m2_at"] - st["sent_at"], 2) if st["m2_at"] and st["sent_at"] else None,
                 helper_got_m2=bool(st["m2_at"]), write_results=st["results"], main_thread_worst_lag_ms_during=max(during) if during else None,
                 main_thread_lag_samples=len(during), lag_tail=main_lag[-6:], requests=len(model.log), **res)
        home.keep(f"a4-{mode}")


# ---------------------------------------------------------------- a6


def case_a6():
    """Main spawns Asker and Answerer and waits. Each round, Asker writes QUESTION-<n> to Answerer (idle, so woken),
    then calls wait; the model server holds Asker's `wait` and Answerer's answer until both are asked for, then sends
    the wait at T and the answer (write ANSWER-<n> to Asker) at T + offset. Measured per round: how long the wait took
    (from sending it to Asker's next request) and what it returned. A wait that sleeps to its window (5 s) is the fault."""
    offsets = [x / 1000 for x in (-100, -80, -60, -45, -30, -20, -12, -8, -5, -3, -1, 0, 1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12, 14, 16, 18, 20,
                                   22, 25, 28, 32, 36, 40, 50, 60, 80, 100)]
    for attempt in range(2):
        one_a6(offsets, attempt)


def one_a6(offsets, attempt):
    lock = threading.Lock()
    st = {"round": 0, "ready": None, "rounds": [], "pending": {}}

    def pair(n, side):
        """Both sides of round n arrive here; the wait leaves at T, the answer at T + offset."""
        with lock:
            p = st["pending"].setdefault(n, {"wait": threading.Event(), "answer": threading.Event(), "t": None})
        p[side].set()
        other = "answer" if side == "wait" else "wait"
        if not p[other].wait(30):
            return "UNPAIRED"
        offset = offsets[n % len(offsets)]
        with lock:
            if p["t"] is None:
                p["t"] = time.time() + 0.05
        t = p["t"] + (offset if side == "answer" else 0)
        time.sleep(max(0, t - time.time()))
        return time.time()

    def script(req):
        w = who(req)
        name, text, after = last_tool(req)
        if w == "ANSWERER":
            qs = re.findall(r"QUESTION-(\d+)", "\n".join(user_texts(req)))
            if not qs:
                st["ready"] = st["ready"] or time.time()
                return Reply("READY")
            n = int(qs[-1])
            if name == "write" and f"ANSWER-{n}" in json.dumps(calls_so_far(req)[-1][2]):
                return Reply(f"ANSWERED-{n}")
            sent = pair(n, "answer")
            r = st["rounds"][n] if n < len(st["rounds"]) else None
            if r is not None:
                r["answer_sent"] = sent
            return Reply(calls=[("write", {"path": "agent://Asker", "content": f"ANSWER-{n}"})])
        if w == "ASKER":
            n = st["round"]
            answers = re.findall(r"ANSWER-(\d+)", "\n".join(user_texts(req)))
            if count_calls(req, "write") == 0:
                wait_until(lambda: st["ready"], 60)
                time.sleep(1.0)
            r = st["rounds"][n] if n < len(st["rounds"]) else None
            if r is not None and name == "wait":
                r["waits"].append({"seconds": round(time.time() - r["wait_sent"], 3), "text": text[:240]})
            if r is None or str(n) in answers:
                if r is not None:
                    r["answered"] = True
                    n = st["round"] = n + 1
                if n >= len(offsets):
                    return Reply("ASKER-DONE")
                st["rounds"].append({"round": n, "offset_ms": round(offsets[n % len(offsets)] * 1000), "waits": [], "answered": False})
                return Reply(calls=[("write", {"path": "agent://Answerer", "content": f"QUESTION-{n}"})])
            if name == "write":
                sent = pair(n, "wait")
                r["wait_sent"] = sent if isinstance(sent, float) else time.time()
                return Reply(calls=[("wait", {})])
            if len(r["waits"]) >= 3:
                r["gave_up"] = True
                st["round"] = n + 1
                if st["round"] >= len(offsets):
                    return Reply("ASKER-DONE")
                st["rounds"].append({"round": n + 1, "offset_ms": round(offsets[(n + 1) % len(offsets)] * 1000), "waits": [], "answered": False})
                return Reply(calls=[("write", {"path": "agent://Answerer", "content": f"QUESTION-{n + 1}"})])
            r["wait_sent"] = time.time()
            return Reply(calls=[("wait", {})])
        if count_calls(req, "task") == 0:
            return Reply(calls=[task_call(req, [("Asker", "ROLE:ASKER Ask Answerer each question and wait for each answer."),
                                                ("Answerer", "ROLE:ANSWERER Say READY; later answer each question.")])])
        st["t0"] = st.get("t0") or time.time()
        if "ASKER-DONE" in req["all"] or count_calls(req, "wait") >= 400 or time.time() - st["t0"] > 840:
            return Reply("MAIN-DONE")
        return Reply(calls=[("wait", {})])

    model = Model(scripted(script), f"a6-{attempt}")
    home = Home(f"a6-{attempt}", model.url, {})
    res = run_main(home, "SCENARIO:A6", 900)
    rounds = st["rounds"]
    first = [r["waits"][0] for r in rounds if r.get("waits")]
    slept = [r for r in rounds if r.get("waits") and r["waits"][0]["seconds"] >= 4.0]
    rows.add("a6 a reply that settles as a subagent's wait begins", attempt=attempt, rounds=len(rounds),
             answered=sum(1 for r in rounds if r.get("answered")),
             first_waits_over_4s=len(slept), slept_rounds=[{"round": r["round"], "offset_ms": r["offset_ms"], "first": r["waits"][0]} for r in slept],
             first_wait_seconds=[w["seconds"] for w in first], each=rounds, requests=len(model.log), **res)
    home.keep(f"a6-{attempt}")


# ---------------------------------------------------------------- round 2 (one case each that can fail on the parent)


def counts_in(req, words):
    """How often each word reached the agent: in injected messages (any role but its own, tools and system) and,
    apart, in tool results (a wait result can carry a message)."""
    msgs = [m for m in req["messages"] if m.get("role") not in ("assistant", "system")]
    out = {}
    for w in words:
        out[w] = sum(tp.text_of(m.get("content")).count(w) for m in msgs if m.get("role") != "tool")
        out[w + "@tool"] = sum(tp.text_of(m.get("content")).count(w) for m in msgs if m.get("role") == "tool")
    return out


def make_fillers(art_dir, template, n):
    """n copies of a subagent journal under new names and new session ids: the roster scan that binds a new name
    reads each one, so the scan takes long while the rest of the process goes on."""
    text = template.read_text()
    old = None
    for line in text.split("\n"):
        if '"type":"session"' in line:
            old = json.loads(line)["id"]
            break
    if not old:
        return 0
    for k in range(n):
        (art_dir / f"Filler{k:04d}.jsonl").write_text(text.replace(old, f"{old[:-12]}{k:012x}"))
    return n


def case_r3():
    """Requirement 3 by the name of the asker's journal. Main spawns Asker and Answerer; Answerer says READY.
    Asker asks Answerer QUESTION and waits. When Answerer's woken turn asks the model, the probe makes AskerLink.jsonl,
    a hard link of Asker.jsonl (no roster scan has run yet, so the name is not bound), and 3000 filler journals
    (so the scan that binds the name is slow). Answerer writes ANSWER-R3 to agent://AskerLink and ends its turn with
    WAKE-TEXT-R3 at once. The explicit answer is still queued (its scan runs) when the turn ends: an automatic answer
    must not go too. Counted: ANSWER-R3 and WAKE-TEXT-R3 that reach Asker, in messages and in wait results."""
    for attempt in range(2):
        one_r3(attempt)


def case_r3c():
    """The control of r3's instrument: Answerer answers QUESTION with its turn's text alone (no write). The automatic
    answer must reach Asker once on every tree; if it does not, r3 cannot see an automatic answer at all."""
    for attempt in range(2):
        one_r3(attempt, silent=True)


def one_r3(attempt, silent=False):
    st = {"ready": None, "asked": None, "write_at": None, "wake_at": None, "linked": None, "fillers": 0,
          "asker": [], "last_change": None, "write_result": None, "t0": None}
    holder = {}

    def link_and_fill():
        if st["linked"]:
            return
        for f in holder["home"].sessions():
            if f.name == "Asker.jsonl":
                link = f.with_name("AskerLink.jsonl")
                os.link(f, link)
                st["linked"] = {"same_inode": os.stat(link).st_ino == os.stat(f).st_ino}
                t = time.time()
                st["fillers"] = make_fillers(f.parent, f.with_name("Answerer.jsonl"), 3000)
                st["fill_seconds"] = round(time.time() - t, 2)
                return
        st["linked"] = "UNKNOWN: no Asker.jsonl"

    def script(req):
        w = who(req)
        name, text, after = last_tool(req)
        if w == "ANSWERER":
            if not any("QUESTION-R3" in u for u in user_texts(req)):
                st["ready"] = st["ready"] or time.time()
                return Reply("READY")
            if name == "write":
                st["write_result"] = text
                st["wake_at"] = time.time()
                return Reply("WAKE-TEXT-R3")
            if silent:
                st["write_at"] = st["wake_at"] = time.time()
                return Reply("WAKE-TEXT-R3")
            link_and_fill()
            st["write_at"] = time.time()
            return Reply(calls=[("write", {"path": "agent://AskerLink", "content": "ANSWER-R3"})])
        if w == "ASKER":
            c = counts_in(req, ["ANSWER-R3", "WAKE-TEXT-R3"])
            prev = st["asker"][-1]["counts"] if st["asker"] else None
            st["asker"].append({"t": round(time.time(), 3), "counts": c, "last_tool": name, "last_text": text[:200]})
            if c != prev:
                st["last_change"] = time.time()
            if count_calls(req, "write") == 0:
                wait_until(lambda: st["ready"], 60)
                time.sleep(1.5)
                st["asked"] = time.time()
                return Reply(calls=[("write", {"path": "agent://Answerer", "content": "QUESTION-R3: what is the code?"})])
            if any(c.values()):
                return Reply("ASKER-SAW")
            if count_calls(req, "wait") >= 6:
                return Reply("ASKER-GAVE-UP")
            return Reply(calls=[("wait", {})])
        st["t0"] = st["t0"] or time.time()
        if count_calls(req, "task") == 0:
            return Reply(calls=[task_call(req, [("Asker", "ROLE:ASKER Ask Answerer for the code and wait for it."),
                                                ("Answerer", "ROLE:ANSWERER Say READY; later answer questions.")])])
        quiet = st["last_change"] and st["write_at"] and time.time() - st["last_change"] > 20 and time.time() - st["write_at"] > 25
        if quiet or time.time() - st["t0"] > 150:
            return Reply("MAIN-DONE")
        if name == "wait" and "Nothing to wait for" in text:
            return Reply(calls=[("bash", {"command": "sleep 4; echo LINGER"})])
        return Reply(calls=[("wait", {})])

    tag = f"r3{'c' if silent else ''}-{attempt}"
    model = Model(scripted(script), tag)
    home = Home(tag, model.url, {})
    holder["home"] = home
    res = run_main(home, "SCENARIO:R3", 240)
    final = st["asker"][-1]["counts"] if st["asker"] else {}
    rows.add("r3c control: no explicit answer, the turn's text only" if silent else
             "r3 answer by the asker's journal name while its binding scan runs", attempt=attempt, linked=st["linked"],
             fillers=st["fillers"], fill_seconds=st.get("fill_seconds"),
             answers=final.get("ANSWER-R3"), automatic_answers=final.get("WAKE-TEXT-R3"),
             answers_in_tool_results=final.get("ANSWER-R3@tool"), automatic_in_tool_results=final.get("WAKE-TEXT-R3@tool"),
             answerer_write_result=st["write_result"],
             wake_turn_end_after_write_s=round(st["wake_at"] - st["write_at"], 3) if st["wake_at"] and st["write_at"] else None,
             asker_timeline=[{**a, "t": round(a["t"] - (st["write_at"] or a["t"]), 3)} for a in st["asker"]],
             requests=len(model.log), **res)
    home.keep(tag)


def case_r4():
    """Requirement 4 with a store key that no lookup loaded before. Session store: PostgreSQL behind Relay;
    task.peerMessaging off, so Helper's start does not resolve the tree's root (the store key above the root stays
    unloaded). Helper runs short shell calls and looks for M2 in each model request. The store hangs (or passes),
    and main sends M1 to the unknown name Ghost, then M2 to Helper, in one turn. M2 must reach Helper at once.
    Main's timer lag is measured by the extension."""
    pg = os.environ.get("TP_PG_PORT")
    if not pg:
        rows.add("r4 store", error="UNKNOWN: no PostgreSQL service in this job (TP_PG_PORT unset)")
        return
    for mode in ("hang", "pass"):
        relay = Relay(int(pg))
        st = {"running": None, "sent_at": None, "m2_at": None, "helper_reqs": [], "results": None}

        def script(req, mode=mode, relay=relay):
            w = who(req)
            name, text, after = last_tool(req)
            if w == "HELPER":
                st["helper_reqs"].append(time.time())
                if any("M2-UNRELATED" in u for u in user_texts(req)):
                    st["m2_at"] = st["m2_at"] or time.time()
                    return Reply("HELPER-GOT-M2")
                st["running"] = st["running"] or time.time()
                if count_calls(req, "bash") >= 140:
                    return Reply("HELPER-NO-M2")
                return Reply(calls=[("bash", {"command": "sleep 0.5"})])
            if count_calls(req, "task") == 0:
                return Reply(calls=[task_call(req, [("Helper", "ROLE:HELPER Run short shell calls until your parent's message comes, then say done.")])])
            if count_calls(req, "write") == 0:
                wait_until(lambda: st["running"], 60)
                time.sleep(1.5)
                relay.set(mode)
                st["sent_at"] = time.time()
                threading.Timer(25, relay.set, args=("pass",)).start()
                return Reply(calls=[("write", {"path": "agent://Ghost", "content": "M1-TO-AN-UNKNOWN-NAME"}),
                                    ("write", {"path": "agent://Helper", "content": "M2-UNRELATED"})])
            if name == "write":
                st["results"] = tool_texts(req, "write")
            if count_calls(req, "wait") < 10 and "HELPER-GOT-M2" not in req["all"] and "HELPER-NO-M2" not in req["all"]:
                return Reply(calls=[("wait", {})])
            return Reply("MAIN-DONE")

        model = Model(scripted(script), f"r4-{mode}")
        home = Home(f"r4-{mode}", model.url, {"task": {"peerMessaging": False},
                                             "session": {"storage": "sql", "sql": {"dsnFile": "__DSN__"}}})
        dsn = home.dir / "dsn"
        dsn.write_text(f"postgres://postgres:tp@127.0.0.1:{relay.port}/postgres\n")
        cfg = json.loads((home.agent / "config.yml").read_text())
        cfg["session"]["sql"]["dsnFile"] = str(dsn)
        (home.agent / "config.yml").write_text(json.dumps(cfg))
        ext = home.dir / "tp-ext.ts"
        ext.write_text(EXTENSION)
        res = run_main(home, "SCENARIO:R4", 200, extra=["-e", str(ext)], extra_env={"TP_LAG": "1"})
        lag = [x for x in extension_log(home) if x.get("op") == "lag" and x.get("mainThread")]
        s = st["sent_at"]
        during = [x["worst"] for x in lag if s and s <= x["t"] / 1000 <= s + 25]
        hreq = [t for t in st["helper_reqs"] if s and s <= t <= s + 25]
        rows.add(f"r4 store {mode}, peer messaging off",
                 m2_seconds_after_send=round(st["m2_at"] - s, 2) if st["m2_at"] and s else None,
                 helper_got_m2=bool(st["m2_at"]), helper_requests_in_25s_after_send=len(hreq),
                 helper_requests_total=len(st["helper_reqs"]), write_results=st["results"],
                 main_thread_worst_lag_ms_during=max(during) if during else None, main_thread_lag_samples=len(during),
                 requests=len(model.log), **res)
        home.keep(f"r4-{mode}")


def main():
    for case in CASES:
        say("=== case", case, time.strftime("%H:%M:%S", time.gmtime()))
        try:
            globals()[f"case_{case}"]()
        except Exception as e:  # noqa: BLE001 - one broken case must not hide the others
            import traceback
            rows.add(case, error=f"UNKNOWN: {type(e).__name__}: {e}", trace=traceback.format_exc()[-2000:])


main()
