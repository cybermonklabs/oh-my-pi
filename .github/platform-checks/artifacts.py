#!/usr/bin/env python3
"""This run's artifacts as a re-run leaves them: each read from the latest run of the step that
uploads it, by id, its digest checked, and unpacked whole or not at all.

A re-run of failed jobs runs them again in a new attempt of the same run, and the run keeps every
attempt's artifacts under the same names. actions/download-artifact (v8.0.2) takes, for each name,
the artifact with the highest id, and ids do not follow time: in run 50396815102 the re-run's
Windows plant leg (17273049678) has a lower id than the first attempt's empty one (17273980897).
The newest of a name is no answer either: a job that ran again and uploaded nothing leaves the
earlier attempt's artifact the newest, though the job that made it was run again.

The rule. Each step that uploads an artifact read here is named `Upload <artifact name>`. The jobs
of this attempt (the REST API's runs/<id>/attempts/<n>/jobs) are each job's latest run: a job the
re-run ran again with its new steps, and a job it did not run with the steps, names and times of the
attempt that ran it. An artifact is read when exactly one step of this attempt uploads its name, that
step succeeded, and exactly one artifact of that name was created while it ran (UPLOAD_SLACK seconds
either side, for the two clocks). So an earlier attempt's artifact is read only when its job did not
run again, and a step that ran again and uploaded nothing leaves its name not uploaded.

Reading one artifact: its zip is downloaded by id (TRIES tries), its sha256 must be the digest the
API gives, every member must pass the zip's own CRC check and name a path inside the folder, and it
is unpacked into a staging folder that is moved into place only when all of that held. A reader
never sees part of an artifact.

  artifacts.py list OUT     this run's jobs (attempt GITHUB_RUN_ATTEMPT) and artifacts, from `gh api`
                            (GH_TOKEN with actions: read), to OUT/jobs.json and OUT/artifacts.json;
                            exit 1 when a listing fails or holds fewer entries than its total_count
  artifacts.py fetch LIST DEST STATUS [--merge] PATTERN...
                            each artifact name a PATTERN matches, by the rule, read into DEST/<name>/,
                            or with --merge each top-level entry of it into DEST (download-artifact's
                            merge-multiple; a name already there is refused). STATUS gets a TSV line
                            per name: name, id, digest, status (read, unread or not uploaded), why.
                            With no listing (or no TSV for fetch-ids) it reads nothing, writes no
                            STATUS, and exits 1: a reader of STATUS then says it could not read it
  artifacts.py fetch-ids LIST DEST STATUS TSV [--merge]
                            the same for each artifact TSV (a pc-report's artifacts.tsv) marks read,
                            by the id and digest TSV names, which this run must list under that name
  artifacts.py selftest     the rule and the reading on hand-made jobs, artifacts and zips, and run
                            50396815102's own listings; exit 1 on a miss
"""

import fnmatch
import hashlib
import json
import os
import shutil
import subprocess
import sys
import tempfile
import zipfile
import zlib
from datetime import datetime
from pathlib import Path, PurePosixPath

UPLOAD = "Upload "
UPLOAD_SLACK = 10
TRIES = 3
STATUS_HEAD = "name\tid\tdigest\tstatus\twhy\n"


def stamp(text):
    """Seconds since the epoch of the API's `2026-12-18T22:57:32Z`; None for none."""
    return datetime.fromisoformat(text.replace("Z", "+00:00")).timestamp() if text else None


# ---------------------------------------------------------------- the rule


def select(jobs, artifacts, patterns):
    """{name: (artifact or None, status, why)} for each artifact name a PATTERN matches that a step
    of JOBS (this attempt's jobs, with their steps) is named to upload. status is `read` (the
    artifact to read), `unread` (the rule cannot name one artifact) or `not uploaded`."""
    ups = {}
    for job in jobs:
        for step in job.get("steps") or ():
            name = (step.get("name") or "")
            if name.startswith(UPLOAD):
                art = name[len(UPLOAD):]
                if any(fnmatch.fnmatchcase(art, p) for p in patterns):
                    ups.setdefault(art, []).append((job, step))
    out = {}
    for art, found in sorted(ups.items()):
        if len(found) != 1:
            out[art] = (None, "unread", f"{len(found)} steps of this attempt upload it: "
                        + ", ".join(sorted(j.get("name", "?") for j, _ in found)))
            continue
        job, step = found[0]
        where = f"job `{job.get('name', '?')}`'s upload step"
        if step.get("conclusion") != "success":
            out[art] = (None, "not uploaded", f"{where} ended {step.get('conclusion') or step.get('status') or 'unknown'}")
            continue
        out[art] = made_while(artifacts, art, step, where)
    return out


def made_while(artifacts, name, span, where):
    """(artifact or None, status, why): the one artifact NAME created while SPAN (a step or a job,
    with started_at and completed_at) ran, UPLOAD_SLACK seconds either side."""
    lo, hi = stamp(span.get("started_at")), stamp(span.get("completed_at"))
    if lo is None or hi is None:
        return None, "unread", f"{where} has no start or end time"
    hits = [a for a in artifacts if a.get("name") == name and lo - UPLOAD_SLACK <= (stamp(a.get("created_at")) or 0) <= hi + UPLOAD_SLACK]
    when = f"{span['started_at']} to {span['completed_at']}"
    if not hits:
        return None, "not uploaded", f"{where} ran {when} and no artifact of this name was created then"
    if len(hits) > 1:
        return None, "unread", (f"{len(hits)} artifacts of this name were created while {where} ran ({when}): "
                                + ", ".join(str(a.get("id")) for a in hits))
    if hits[0].get("expired"):
        return None, "unread", f"artifact {hits[0].get('id')}, from {where}, has expired"
    return hits[0], "read", f"from {where} ({when})"


def select_upload(jobs, artifacts, name, job_name):
    """select()'s answer for the artifact NAME that the one job named JOB_NAME uploads, in a run
    whose workflow may predate the `Upload <artifact name>` step names (an earlier cut's run). JOBS:
    the run's latest attempt's jobs, each with its steps. The upload step is that job's step named
    `Upload NAME`, else its one step that runs actions/upload-artifact (the name GitHub gives an
    unnamed step, `Run actions/upload-artifact@<sha>`). It must have succeeded, and the artifact is
    the one of that name made while that step ran: a re-run whose upload failed, or uploaded
    nothing, leaves the name not uploaded, never the earlier attempt's artifact."""
    found = [j for j in jobs if j.get("name") == job_name]
    if len(found) != 1:
        return None, "unread", f"its latest attempt has {len(found)} jobs named {job_name}"
    steps = found[0].get("steps") or []
    ups = [s for s in steps if s.get("name") == UPLOAD + name] or [
        s for s in steps if (s.get("name") or "").startswith("Run actions/upload-artifact@")]
    where = f"job `{job_name}`'s upload step"
    if len(ups) != 1:
        return None, "unread", f"job `{job_name}` has {len(ups)} steps that upload {name}, not 1"
    if ups[0].get("conclusion") != "success":
        return None, "not uploaded", f"{where} ended {ups[0].get('conclusion') or ups[0].get('status') or 'unknown'}"
    return made_while(artifacts, name, ups[0], where)


def by_ids(artifacts, rows):
    """select()'s shape for the artifacts a reader's artifacts.tsv ROWS mark read: each must be an
    artifact of this run under the same name and digest, not expired."""
    have = {str(a.get("id")): a for a in artifacts}
    out = {}
    for r in rows:
        if r.get("read") != "yes":
            continue
        name, aid, digest = r.get("name", ""), r.get("id", ""), r.get("digest", "")
        a = have.get(aid)
        if a is None or a.get("name") != name:
            out[name] = (None, "unread", f"the report read artifact {aid or '(none)'}, which this run does not list under this name")
        elif not digest or a.get("digest") != digest:
            out[name] = (None, "unread", f"artifact {aid} has digest {a.get('digest')}, and the report read {digest or '(none)'}")
        elif a.get("expired"):
            out[name] = (None, "unread", f"artifact {aid} has expired")
        else:
            out[name] = (a, "read", "the artifact the report read")
    return out


# ---------------------------------------------------------------- reading


def gh_api_file(path, dest):
    """`gh api PATH` into the file DEST; None, or why it failed."""
    try:
        with open(dest, "wb") as f, tempfile.TemporaryFile() as err:
            p = subprocess.run(["gh", "api", path], stdout=f, stderr=err, timeout=600)
            err.seek(0)
            said = err.read(2000).decode("utf-8", "replace")
    except (OSError, subprocess.TimeoutExpired) as e:
        return f"gh api did not run ({e})"
    return None if p.returncode == 0 else f"gh api exited {p.returncode}: {' / '.join(said.split(chr(10))).strip(' /')[:300]}"


def zip_url(artifact_id):
    return f"repos/{os.environ.get('GITHUB_REPOSITORY', '')}/actions/artifacts/{artifact_id}/zip"


def sha256(path):
    h = hashlib.sha256()
    with open(path, "rb") as f:
        for chunk in iter(lambda: f.read(1 << 20), b""):
            h.update(chunk)
    return "sha256:" + h.hexdigest()


def unpack(zpath, stage):
    """The zip ZPATH unpacked into the new folder STAGE; None, or why it was not."""
    try:
        with zipfile.ZipFile(zpath) as z:
            for info in z.infolist():
                p = PurePosixPath(info.filename.replace("\\", "/"))
                if p.is_absolute() or ".." in p.parts or not p.parts:
                    return f"its zip names a path outside the folder: {info.filename!r}"
            bad = z.testzip()
            if bad is not None:
                return f"its zip fails its own check at {bad}"
            z.extractall(stage)
    except (OSError, zipfile.BadZipFile, zlib.error, ValueError, RuntimeError, EOFError) as e:
        return f"its zip could not be unpacked ({type(e).__name__}: {e})"[:300]
    return None


def read_one(artifact, dest, merge, download, scratch):
    """Reads one ARTIFACT into DEST (see fetch); None, or why it was not read. Nothing reaches DEST
    unless every check held."""
    aid, name = artifact["id"], artifact["name"]
    zpath = scratch / f"{aid}.zip"
    why = None
    for _ in range(TRIES):
        why = download(aid, zpath)
        if why is None:
            got = sha256(zpath)
            if got == artifact.get("digest"):
                break
            why = f"its zip's digest is {got}, not {artifact.get('digest') or '(none given)'}"
    if why is not None:
        return f"{why} (after {TRIES} tries)"
    stage = scratch / f"{aid}.d"
    why = unpack(zpath, stage)
    zpath.unlink()
    if why is not None:
        return why
    if merge:
        tops = sorted(os.listdir(stage))
        taken = [t for t in tops if (dest / t).exists()]
        if taken:
            return "its entries are already in the folder: " + ", ".join(taken)
        for t in tops:
            os.replace(stage / t, dest / t)
        stage.rmdir()
    else:
        if (dest / name).exists():
            return f"{dest / name} is already there"
        os.replace(stage, dest / name)
    return None


def fetch(picks, dest, status_path, merge, download=None):
    """Reads each artifact PICKS (select's or by_ids' shape) names to read into DEST, and writes
    STATUS_PATH. Returns the status rows."""
    download = download or (lambda aid, path: gh_api_file(zip_url(aid), path))
    dest = Path(dest)
    dest.mkdir(parents=True, exist_ok=True)
    rows = []
    # The staging folder is on DEST's own file system, so each move into place is one rename.
    with tempfile.TemporaryDirectory(prefix=".staging-", dir=dest) as scratch:
        for name, (art, status, why) in sorted(picks.items()):
            if art is not None:
                failed = read_one(art, dest, merge, download, Path(scratch))
                if failed:
                    status, why = "unread", failed
            if status != "read":
                print(f"::warning title=artifact {name}::{status}: {why}")
            print(f"ARTIFACT {name} {art['id'] if art else '-'} {status}: {why}")
            rows.append((name, str(art["id"]) if art else "", art.get("digest", "") if art else "", status, why))
    with open(status_path, "w", encoding="utf-8") as f:
        f.write(STATUS_HEAD)
        for r in rows:
            f.write("\t".join(x.replace("\t", " ").replace("\n", " ") for x in r) + "\n")
    return rows


def read_tsv(path):
    """A TSV file with a header as dicts; None when it cannot be read."""
    try:
        lines = Path(path).read_text(encoding="utf-8").splitlines()
    except (OSError, UnicodeDecodeError):
        return None
    if not lines:
        return None
    head = lines[0].split("\t")
    return [dict(zip(head, l.split("\t"))) for l in lines[1:] if l]


# ---------------------------------------------------------------- listing


def gh_pages(path, key):
    """Every entry of KEY over the pages of `gh api --paginate PATH`; raises when a page fails or
    the entries are fewer than the total_count the API gives."""
    with tempfile.TemporaryFile() as out, tempfile.TemporaryFile() as err:
        p = subprocess.run(["gh", "api", "--paginate", path, "--jq", f"{{total_count, {key}}} | tojson"],
                           stdout=out, stderr=err, timeout=600)
        out.seek(0)
        err.seek(0)
        text, said = out.read().decode("utf-8"), err.read(2000).decode("utf-8", "replace")
    if p.returncode != 0:
        raise RuntimeError(f"gh api {path} exited {p.returncode}: {said.strip()[:300]}")
    pages = [json.loads(l) for l in text.splitlines() if l.strip()]
    entries = [e for page in pages for e in page.get(key) or ()]
    total = pages[0].get("total_count") if pages else None
    if total is None or len(entries) != total:
        raise RuntimeError(f"gh api {path} gave {len(entries)} {key} of total_count {total}")
    return entries


def cmd_list(out):
    repo, run, attempt = (os.environ.get(k, "") for k in ("GITHUB_REPOSITORY", "GITHUB_RUN_ID", "GITHUB_RUN_ATTEMPT"))
    if not repo or not run.isdigit() or not attempt.isdigit():
        print("::error::no GITHUB_REPOSITORY, GITHUB_RUN_ID or GITHUB_RUN_ATTEMPT: this run's artifacts were not listed")
        return 1
    try:
        jobs = gh_pages(f"repos/{repo}/actions/runs/{run}/attempts/{attempt}/jobs?per_page=100", "jobs")
        arts = gh_pages(f"repos/{repo}/actions/runs/{run}/artifacts?per_page=100", "artifacts")
    except (RuntimeError, ValueError, OSError, subprocess.TimeoutExpired) as e:
        print(f"::error::this run's jobs and artifacts were not listed: {e}")
        return 1
    out = Path(out)
    out.mkdir(parents=True, exist_ok=True)
    (out / "jobs.json").write_text(json.dumps(jobs), encoding="utf-8")
    (out / "artifacts.json").write_text(json.dumps(arts), encoding="utf-8")
    print(f"LISTED attempt {attempt}: {len(jobs)} jobs, {len(arts)} artifacts")
    return 0


def load_listing(listing):
    """(jobs, artifacts) from cmd_list's folder; None when either is missing or unreadable."""
    try:
        return (json.loads((Path(listing) / "jobs.json").read_text(encoding="utf-8")),
                json.loads((Path(listing) / "artifacts.json").read_text(encoding="utf-8")))
    except (OSError, ValueError):
        return None


def cmd_fetch(listing, dest, status_path, args, by_id=False):
    merge = "--merge" in args
    args = [a for a in args if a != "--merge"]
    got = load_listing(listing)
    if got is None:
        print(f"::error::no listing of this run's jobs and artifacts in {listing}: nothing was read")
        return 1
    jobs, arts = got
    if by_id:
        rows = read_tsv(args[0])
        if rows is None:
            print(f"::error::{args[0]} could not be read: nothing was read")
            return 1
        picks = by_ids(arts, rows)
    else:
        picks = select(jobs, arts, args)
    fetch(picks, dest, status_path, merge)
    return 0


# ---------------------------------------------------------------- controls


def _job(name, steps, started="2026-12-18T22:00:00Z", completed="2026-12-18T22:10:00Z"):
    return {"name": name, "started_at": started, "completed_at": completed,
            "steps": [{"name": n, "conclusion": c, "started_at": s, "completed_at": e} for n, c, s, e in steps]}


def _art(aid, name, created, digest="sha256:x", expired=False):
    return {"id": aid, "name": name, "created_at": created, "digest": digest, "expired": expired}


def rule_selftest():
    rows = []
    t = "2026-12-18T22:{:02d}:{:02d}Z".format
    leg = "pc-results-windows-head-user-1"
    # Attempt 1: the leg ran 22:01-22:02 and its report 22:05-22:06; attempt 2 ran the leg 22:31-22:32.
    a1_leg, a2_leg, a1_rep = _art(11, leg, t(2, 0)), _art(5, leg, t(32, 0)), _art(12, "pc-report", t(6, 0))
    arts = [a1_leg, a2_leg, a1_rep]
    rerun_leg = _job(f"windows / test head user 1", [(f"Upload {leg}", "success", t(31, 58), t(32, 0))])
    rows.append(("a leg that ran again: its own artifact, not the higher id", (5, "read"),
                 select([rerun_leg], arts, ["pc-results-*"])[leg]))
    kept_leg = _job(f"windows / test head user 1", [(f"Upload {leg}", "success", t(1, 58), t(2, 0))])
    rows.append(("a leg the re-run did not run: the earlier attempt's", (11, "read"),
                 select([kept_leg], arts, ["pc-results-*"])[leg]))
    failed_up = _job(f"windows / test head user 1", [(f"Upload {leg}", "failure", t(31, 58), t(32, 0))])
    rows.append(("a leg that ran again and failed to upload: no fallback", (None, "not uploaded"),
                 select([failed_up], [a1_leg], ["pc-results-*"])[leg]))
    nothing = _job(f"windows / test head user 1", [(f"Upload {leg}", "success", t(31, 58), t(32, 0))])
    rows.append(("a leg that ran again and uploaded nothing: no fallback", (None, "not uploaded"),
                 select([nothing], [a1_leg], ["pc-results-*"])[leg]))
    skipped = _job(f"windows / test head user 1", [(f"Upload {leg}", "skipped", t(31, 58), t(31, 58))])
    rows.append(("an upload step skipped in the re-run: no fallback", (None, "not uploaded"),
                 select([skipped], [a1_leg], ["pc-results-*"])[leg]))
    rerun_rep = _job("report", [("Upload pc-report", "failure", t(40, 0), t(40, 2))])
    rows.append(("a report that ran again and failed to upload: not the earlier report", (None, "not uploaded"),
                 select([rerun_rep], arts, ["pc-report"])["pc-report"]))
    forged = _art(13, leg, t(32, 1))
    rows.append(("two artifacts of one name while its step ran: none", (None, "unread"),
                 select([rerun_leg], arts + [forged], ["pc-results-*"])[leg]))
    rows.append(("an expired artifact: unread", (None, "unread"),
                 select([rerun_leg], [_art(5, leg, t(32, 0), expired=True)], ["pc-results-*"])[leg]))
    twice = [rerun_leg, _job("other / test head user 1", [(f"Upload {leg}", "success", t(31, 58), t(32, 0))])]
    rows.append(("two steps of the attempt upload one name: none", (None, "unread"),
                 select(twice, arts, ["pc-results-*"])[leg]))
    rows.append(("a name no pattern matches is not selected", None, select([rerun_leg], arts, ["pc-build-*"]).get(leg)))
    # by_ids: the report's own artifacts.tsv decides, never the newest.
    tsv = [{"name": leg, "id": "11", "digest": "sha256:x", "read": "yes"}]
    rows.append(("by id: the id the report read", (11, "read"), by_ids(arts, tsv)[leg]))
    rows.append(("by id: another digest", (None, "unread"), by_ids(arts, [dict(tsv[0], digest="sha256:y")])[leg]))
    rows.append(("by id: an id this run lacks", (None, "unread"), by_ids(arts, [dict(tsv[0], id="99")])[leg]))
    rows.append(("by id: a leg the report did not read is not read", None,
                 by_ids(arts, [dict(tsv[0], read="no")]).get(leg)))
    # select_upload: an earlier run's sc-report, by its summary job's upload step in that job's
    # latest run: the step must have succeeded, and the report is the one made while it ran.
    reps = [_art(40, "sc-report", t(6, 0)), _art(30, "sc-report", t(41, 0))]
    up = "Upload sc-report"
    rows.append(("by step: the summary that ran again uploaded its own report, its id lower", (30, "read"),
                 select_upload([_job("summary", [(up, "success", t(40, 58), t(41, 2))], t(40, 0), t(42, 0))], reps, "sc-report", "summary")))
    rows.append(("by step: the summary that ran again uploaded none: not the earlier attempt's", (None, "not uploaded"),
                 select_upload([_job("summary", [(up, "success", t(41, 58), t(42, 0))], t(40, 0), t(42, 0))], reps[:1], "sc-report", "summary")))
    rows.append(("by step: a summary the re-run did not run: the earlier attempt's", (40, "read"),
                 select_upload([_job("summary", [(up, "success", t(5, 58), t(6, 2))], t(5, 0), t(7, 0))], reps, "sc-report", "summary")))
    # GPT's case: the earlier report made 9 s before the re-run's summary started, and the re-run's
    # upload failed. A job-wide window (plus the slack) holds the earlier report; the step decides.
    early = [_art(40, "sc-report", t(39, 51))]
    rows.append(("by step: the re-run's upload failed, the earlier report 9 s before the job: none", (None, "not uploaded"),
                 select_upload([_job("summary", [(up, "failure", t(40, 1), t(40, 3))], t(40, 0), t(40, 5))], early, "sc-report", "summary")))
    old = "Run actions/upload-artifact@cf430e030ddbb5b0abf93d22962f4752f3646cd9"
    rows.append(("by step: a run from before the step names, its one upload-artifact step", (40, "read"),
                 select_upload([_job("summary", [("Summary", "failure", t(5, 50), t(5, 58)), (old, "success", t(5, 58), t(6, 2))],
                                     t(5, 0), t(7, 0))], reps, "sc-report", "summary")))
    rows.append(("by step: two upload steps in the summary job: none", (None, "unread"),
                 select_upload([_job("summary", [(old, "success", t(5, 58), t(6, 2)), (old, "success", t(6, 3), t(6, 4))],
                                     t(5, 0), t(7, 0))], reps, "sc-report", "summary")))
    # The window is the upload step's, not the job's: the re-run's upload succeeded and uploaded
    # nothing, and the earlier report was made 9 s before the job started, 29 s before the step.
    rows.append(("by step: a successful upload of nothing, the earlier report 9 s before the job: none", (None, "not uploaded"),
                 select_upload([_job("summary", [(up, "success", t(40, 20), t(40, 22))], t(40, 0), t(40, 30))], early, "sc-report", "summary")))
    bad = 0
    for name, want, got in rows:
        g = None if got is None else ((got[0] or {}).get("id"), got[1])
        ok = g == want
        bad |= not ok
        print(f"{'OK      ' if ok else 'MISMATCH'} artifact rule: {name}: {g} {got[2] if got else ''}")
    return bad


def replay_selftest():
    """Run 50396815102 (replay/run-50396815102.json): in each attempt every name reads the artifact
    its latest upload step made: attempt 2 the re-run Windows build and legs and the macOS jobs it
    kept from attempt 1, attempt 1 its own (the Windows build that failed uploaded no archive)."""
    path = Path(__file__).resolve().parent / "replay" / "run-50396815102.json"
    fx = json.loads(path.read_text(encoding="utf-8"))
    macos = {"pc-archive-macos-head": 17271702784, "pc-build-macos-head": 17271802840,
             "pc-results-macos-head-user-1": 17273410215, "pc-results-macos-plant-user-1": 17272149093}
    want = {
        "2": {**macos, "pc-archive-windows-head": 17274127820, "pc-build-windows-head": 17275141185,
              "pc-results-windows-head-user-1": 17274754107, "pc-results-windows-plant-user-1": 17273049678,
              "pc-report": 17273554474},
        "1": {**macos, "pc-archive-windows-head": None, "pc-build-windows-head": 17273282728,
              "pc-results-windows-head-user-1": 17274106081, "pc-results-windows-plant-user-1": 17273980897,
              "pc-report": 17273648213},
    }
    bad = 0
    for attempt, w in want.items():
        got = {n: (a or {}).get("id") for n, (a, _, _) in select(fx["attempts"][attempt], fx["artifacts"], ["pc-*"]).items()}
        ok = got == w
        bad |= not ok
        print(f"{'OK      ' if ok else 'MISMATCH'} artifact rule: run 50396815102 attempt {attempt} reads each name's "
              "artifact from its latest upload step" + ("" if ok else f": got {got}"))
    return bad


def read_selftest():
    """The reading: a digest that differs, a zip that fails its own check, a path outside the
    folder, and a download that fails, each leave nothing in the folder; a good zip lands whole."""
    import io
    rows = []
    with tempfile.TemporaryDirectory() as d:
        d = Path(d)

        def make(files, how=zipfile.ZIP_DEFLATED):
            b = io.BytesIO()
            with zipfile.ZipFile(b, "w", how) as z:
                for n, t in files.items():
                    z.writestr(n, t)
            return b.getvalue()

        def flip(blob):
            """One byte of run.log's data changed: the zip still opens, and reading run.log fails."""
            i = blob.index(b"run.log") + len("run.log") + 8
            return blob[:i] + bytes([blob[i] ^ 0xFF]) + blob[i + 1:]

        files = {"pc-results-macos-head-user-1/meta.env": "leg=1\n", "pc-results-macos-head-user-1/run.log": "x" * 4000}
        good, stored = make(files), make(files, zipfile.ZIP_STORED)
        corrupt, crc = flip(good), flip(stored)
        outside = make({"../escape": "x"})
        blobs = {1: good, 2: corrupt, 3: outside, 4: good, 6: crc}

        def download(aid, path):
            if aid == 5:
                return "HTTP 500"
            Path(path).write_bytes(blobs[aid])
            return None

        def digest(b):
            return "sha256:" + hashlib.sha256(b).hexdigest()

        name = "pc-results-macos-head-user-1"
        cases = [
            ("a good zip, merged", _art(1, name, "", digest(good)), True, "read"),
            ("a deflated member that does not inflate, its digest matching", _art(2, name, "", digest(corrupt)), True, "unread"),
            ("a stored member whose CRC-32 differs, its digest matching", _art(6, name, "", digest(crc)), True, "unread"),
            ("a zip whose digest differs", _art(4, name, "", digest(corrupt)), True, "unread"),
            ("a zip naming a path outside", _art(3, name, "", digest(outside)), True, "unread"),
            ("a download that fails every try", _art(5, name, "", "sha256:x"), True, "unread"),
            ("a good zip, into its own folder", _art(1, name, "", digest(good)), False, "read"),
        ]
        for label, art, merge, want in cases:
            dest = d / f"case{len(rows)}"
            r = fetch({name: (art, "read", "")}, dest, d / "status.tsv", merge, download)
            left = sorted(str(p.relative_to(dest)) for p in dest.rglob("*"))
            if want == "read":
                inner = "" if merge else f"{name}/"
                ok = r[0][3] == "read" and f"{inner}{name}/meta.env" in left and f"{inner}{name}/run.log" in left
            else:
                ok = r[0][3] == "unread" and left == []
            rows.append((label, ok, f"{r[0][3]}: {r[0][4]}; left {left}"))
        # A merge never replaces what another artifact put there.
        dest = d / "taken"
        (dest / name).mkdir(parents=True)
        r = fetch({name: (_art(1, name, "", digest(good)), "read", "")}, dest, d / "status.tsv", True, download)
        rows.append(("a merge onto a folder already there", r[0][3] == "unread", r[0][4]))
        st = read_tsv(d / "status.tsv")
        rows.append(("the status file names each artifact", st is not None and st[0]["name"] == name and st[0]["status"] == "unread", str(st)))
    bad = 0
    for label, ok, detail in rows:
        bad |= not ok
        print(f"{'OK      ' if ok else 'MISMATCH'} artifact reading: {label}: {detail}")
    return bad


def selftest():
    return 1 if rule_selftest() | replay_selftest() | read_selftest() else 0


def main(argv):
    cmd, args = (argv[1] if len(argv) > 1 else ""), argv[2:]
    if cmd == "list" and len(args) == 1:
        return cmd_list(args[0])
    if cmd == "fetch" and len(args) >= 4:
        return cmd_fetch(args[0], args[1], args[2], args[3:])
    if cmd == "fetch-ids" and len(args) in (4, 5):
        return cmd_fetch(args[0], args[1], args[2], args[3:], by_id=True)
    if cmd == "selftest" and not args:
        return selftest()
    print(__doc__, file=sys.stderr)
    return 2


if __name__ == "__main__":
    sys.exit(main(sys.argv))
