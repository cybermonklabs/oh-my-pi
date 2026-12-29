#!/usr/bin/env python3
"""Case B2 (scratch branch infra-8609/two-ports-tester, INFRA-8609): which snapcompact archive a compaction summary is
sent with, and whether a reader that must not get reasoning (Claude) gets any.

A real omp in RPC mode. Models: `fake/v` (OpenAI chat completions, text and image input, reasoning; it compacts, since
snapcompact needs a model that takes images), `fake/t` (text only, reasoning), and the built-in `anthropic` provider
sent to a scripted Anthropic Messages server: `anthropic/claude-sonnet-4-5` (text and image) and
`anthropic/claude-opus-4-5` (patched to text only). Claude's catalog class refuses quoted reasoning, so it reads an
archive without reasoning.

Phase 1: N turns; each answer holds QANSnnnZ and its reasoning QRSNnnnZ. An RPC `compact` (methodOrder
[snapcompact]) archives the older turns (compaction C0). Then one read per model (`set_model`, a prompt).
Phase 2: the session resumed by a new omp (`--session <file>`), the same reads.
Phase 3: the hard case. With no omp running, the probe appends to the file a user message U2 and a compaction C1
with the same summary text and the same time as C0, no archive (no preserveData) and no method, that keeps from U2 on.
C1 replaces all older history, so a read after it may carry no QANS/QRSN marker beyond those in its own summary text:
any other is C0's archive read for C1's summary. Reads after a resume (3a), then after an RPC get_entries that reads
the whole history (3b: a session of 1 MiB or more opens from its newest compaction's cut, without C0).

Per read: the marker numbers of archived turns (before C0's first kept entry) and kept turns, in answers and in
reasoning; the snapcompact `¶think` legend; images and their hashes. Rows go to $TP_RES/b2-<variant>.json.
"""
import hashlib
import importlib.util
import json
import os
import re
import secrets
import sys
import time
from datetime import datetime, timezone
from pathlib import Path

HERE = Path(__file__).resolve().parent
_spec = importlib.util.spec_from_file_location("b12lib", HERE / "b12lib.py")
lib = importlib.util.module_from_spec(_spec)
_spec.loader.exec_module(lib)
tp, say = lib.tp, lib.say
rows = tp.Rows("b2")
N = int(os.environ.get("B2_TURNS", "24"))


def words(seed, n):
    """`n` words that never repeat (a repeated run trips the session's loop guard, which cuts the answer)."""
    return " ".join(hashlib.sha256(f"{seed}-{k}".encode()).hexdigest()[:7] for k in range(n))


ASK, ANS, RSN = re.compile(r"QASK(\d{3})Z"), re.compile(r"QANS(\d{3})Z"), re.compile(r"QRSN(\d{3})Z")
READERS = [("fake-t", "fake", "t"), ("fake-v", "fake", "v"),
           ("claude-text", "anthropic", "claude-opus-4-5"), ("claude-image", "anthropic", "claude-sonnet-4-5")]
reads = []  # requests of the fake models that carry a read prompt: (label, text, images)


def script(req):
    last = req["last"]
    m = ASK.search(last)
    if m:
        i = int(m.group(1))
        return tp.Reply(f"QANS{i:03d}Z " + words(f"a{i}", 140), reasoning=f"QRSN{i:03d}Z " + words(f"r{i}", 50))
    if "17 times 23" in last:
        return tp.Reply("391")
    if "B2READ-" in last:
        text, images = lib.blocks_text_and_images(req["body"].get("messages"))
        reads.append({"label": re.search(r"B2READ-[\w-]+", last).group(0), "text": text, "images": images,
                      "model": req["body"].get("model")})
        return tp.Reply(f"OK-READ-{req['n']}")
    return tp.Reply("B2 summary text from the scripted model")


model = tp.Model(script, name="b2-model")
claude = lib.Anthropic(["claude-sonnet-4-5", "claude-opus-4-5"], name="b2-claude")


def measure(text, images, archived, kept, summary_idx):
    ans = {int(x) for x in ANS.findall(text)}
    rsn = {int(x) for x in RSN.findall(text)}
    return {
        "archivedAnswers": len(ans & archived), "archivedReasoning": len(rsn & archived),
        "keptAnswers": len(ans & kept), "keptReasoning": len(rsn & kept),
        "answersBeyondSummary": len(ans - summary_idx), "reasoningBeyondSummary": len(rsn - summary_idx),
        "thinkLegend": "¶think" in text, "images": len(images), "imageHashes": sorted(set(images))[:12],
        "chars": len(text),
    }


def do_reads(rpc, phase, archived, kept, summary_idx, out):
    for label, provider, mid in READERS:
        r = rpc.send(type="set_model", provider=provider, modelId=mid)
        tag = f"B2READ-{phase}-{label}"
        start_fake, start_claude = len(reads), len(claude.requests)
        try:
            rpc.turn(f"{tag} please read the summary", seconds=180)
            err = None
        except Exception as e:
            err = f"{type(e).__name__}: {e}"
        if provider == "fake":
            got = [x for x in reads[start_fake:] if x["label"] == tag]
            reqs = [(x["text"], x["images"], x["model"]) for x in got]
        else:
            reqs = [(x["text"], x["images"], x["model"]) for x in claude.requests[start_claude:] if tag in x["text"]]
        row = {"phase": phase, "reader": label, "setModel": {k: r.get(k) for k in ("success", "error")}, "error": err,
               "requests": len(reqs)}
        if reqs:
            text, images, wire_model = reqs[-1]
            row.update(measure(text, images, archived, kept, summary_idx), wireModel=wire_model)
        out[f"{phase}/{label}"] = row
        rows.add(f"{phase}-{label}", **row)


def compaction_facts(entries, by_id, c):
    path = lib.path_to(by_id, c["id"])
    first = c.get("firstKeptEntryId")
    archived, kept = set(), set()
    seen_first = False
    for i in path:
        if i == first:
            seen_first = True
        for x in ASK.findall(lib.text_of_entry(by_id[i])):
            (kept if seen_first else archived).add(int(x))
    pd = c.get("preserveData") or {}
    summary = c.get("summary") or ""
    return {
        "id": c["id"], "method": c.get("method"), "timestamp": c.get("timestamp"), "firstKeptEntryId": first,
        "preserveKeys": sorted(pd.keys()) if isinstance(pd, dict) else str(type(pd)),
        "preserveBytes": len(json.dumps(pd)), "summaryChars": len(summary), "summaryHead": summary[:300],
        "summaryThink": "¶think" in summary, "summaryAnswerIdx": sorted({int(x) for x in ANS.findall(summary)}),
        "archived": sorted(archived), "kept": sorted(kept),
    }


def main():
    home = tp.Home("b2", model.url, config={
        "modelRoles": {"default": "fake/v"},
        "compaction": {"enabled": False, "methodOrder": ["snapcompact"], "keepRecentTokens": 1500},
    })
    (home.agent / "models.yml").write_text(json.dumps({"providers": {
        "fake": {"baseUrl": model.url, "api": "openai-completions", "auth": "none", "models": [
            {"id": "v", "name": "V", "reasoning": True, "input": ["text", "image"], "contextWindow": 200000, "maxTokens": 4096},
            {"id": "t", "name": "T", "reasoning": True, "input": ["text"], "contextWindow": 200000, "maxTokens": 4096}]},
        "anthropic": {"baseUrl": claude.url, "api": "anthropic-messages", "auth": "apiKey", "apiKey": "scripted-test-key",
                      "modelOverrides": {"claude-opus-4-5": {"input": ["text"]}}},
    }}))
    out = {}
    rpc = lib.Rpc(home, "b2-p1")
    try:
        for i in range(1, N + 1):
            rpc.turn(f"QASK{i:03d}Z answer this turn")
        compact = rpc.send(type="compact", seconds=600)
        out["compact"] = {k: compact.get(k) for k in ("success", "error")}
        out["compactData"] = json.dumps(compact.get("data"))[:600]
        state = rpc.send(type="get_state")
        file = (state.get("data") or {}).get("sessionFile")
        _, entries, by_id = lib.read_session(file)
        comps = [e for e in entries if e.get("type") == "compaction"]
        if not comps:
            rows.add("setup", error="no compaction stored", compact=out["compact"], compactData=out["compactData"], file=file)
            return
        c0 = comps[-1]
        f0 = compaction_facts(entries, by_id, c0)
        thought = sum(1 for e in entries if e.get("type") == "message" and any(
            isinstance(b, dict) and b.get("type") == "thinking" for b in ((e.get("message") or {}).get("content") or [])))
        rows.add("setup", file=file, fileBytes=Path(file).stat().st_size, compact=out["compact"],
                 compactData=out["compactData"], c0=f0, turnsWithThinkingStored=thought)
        archived, kept = set(f0["archived"]), set(f0["kept"])
        do_reads(rpc, "p1", archived, kept, set(), out)
    finally:
        rpc.close()
    rpc = lib.Rpc(home, "b2-p2", ["--session", file])
    try:
        do_reads(rpc, "p2", archived, kept, set(), out)
    finally:
        rpc.close()
    # Phase 3: U2 and C1 (same summary and time as C0, no archive, no method), appended with no omp running.
    _, entries, by_id = lib.read_session(file)
    leaf = lib.file_leaf(entries)
    user = next(e for e in entries if e.get("type") == "message" and (e.get("message") or {}).get("role") == "user")
    u2 = json.loads(json.dumps(user))
    u2.update(id=secrets.token_hex(4), parentId=leaf, timestamp=datetime.now(timezone.utc).isoformat(timespec="milliseconds").replace("+00:00", "Z"))
    u2["message"] = {**u2["message"], "content": [{"type": "text", "text": "B2-U2 a request after the second compaction"}],
                     "timestamp": int(time.time() * 1000)}
    c1 = {k: v for k, v in c0.items() if k not in ("preserveData", "method", "details")}
    c1.update(id=secrets.token_hex(4), parentId=u2["id"], firstKeptEntryId=u2["id"])
    with open(file, "a") as f:
        f.write(json.dumps(u2) + "\n")
        f.write(json.dumps(c1) + "\n")
    summary_idx = set(f0["summaryAnswerIdx"])
    everything = set(range(1, N + 1))
    rows.add("setup-p3", u2=u2["id"], c1=c1["id"], c1Keys=sorted(c1.keys()), fileBytes=Path(file).stat().st_size,
             sameTimestamp=c1["timestamp"] == c0["timestamp"], sameSummary=c1.get("summary") == c0.get("summary"))
    rpc = lib.Rpc(home, "b2-p3", ["--session", file])
    try:
        do_reads(rpc, "p3a", everything, set(), summary_idx, out)
        loaded = rpc.send(type="get_entries", seconds=120)
        rows.add("p3-get-entries", success=loaded.get("success"), entries=len((loaded.get("data") or {}).get("entries") or []))
        do_reads(rpc, "p3b", everything, set(), summary_idx, out)
    finally:
        rpc.close()
    home.keep("b2")
    with open(os.environ.get("GITHUB_STEP_SUMMARY", "/dev/null"), "a") as f:
        f.write(f"### B2 ({tp.VARIANT})\n\n")
        for r in rows.rows:
            f.write(f"- **{r['case']}**: `{json.dumps({k: v for k, v in r.items() if k not in ('variant', 'case', 'at', 'imageHashes')})[:700]}`\n")


try:
    main()
except Exception as e:
    rows.add("fatal", error=f"{type(e).__name__}: {e}")
sys.exit(0)
