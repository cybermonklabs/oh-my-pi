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

Not actions/download-artifact, by name or by id: v8.0.2 lists a run's artifacts keeping only the
highest id of each name (listArtifacts latest: true, download-artifact.ts:126-136), so a download
by name takes an earlier attempt's artifact whenever its id is the higher, and a download by the
re-run's own id fails, "None of the provided artifact IDs were found" (probe run 50464366051: 4 of
16 re-run builds).

  artifacts.py list OUT [RUN ATTEMPT]
                            this run's jobs (attempt GITHUB_RUN_ATTEMPT) and artifacts, or attempt
                            ATTEMPT of run RUN's, only while ATTEMPT is that run's latest and it
                            completed with success, from `gh api` (GH_TOKEN with actions: read), to
                            OUT/jobs.json and OUT/artifacts.json; exit 1 when a listing fails or holds
                            fewer entries than its total_count, or RUN's attempt is another by now
  artifacts.py fetch LIST DEST STATUS [--merge [--own-folder]] PATTERN...
                            each artifact name a PATTERN matches, by the rule, read into DEST/<name>/,
                            or with --merge each top-level entry of it into DEST (download-artifact's
                            merge-multiple; a name already there is refused), with --own-folder only
                            when that entry is one folder, the artifact's name without its -<attempt>
                            (sami-build.yml's publish: no artifact puts another's folder in place).
                            STATUS gets a TSV line
                            per name: name, id, digest, status (read, unread or not uploaded), why.
                            With no listing (or no TSV for fetch-ids) it reads nothing, writes no
                            STATUS, and exits 1: a reader of STATUS then says it could not read it
  artifacts.py fetch-ids LIST DEST STATUS TSV [--merge]
                            the same for each artifact TSV (a pc-report's artifacts.tsv) marks read,
                            by the id and digest TSV names, which this run must list under that name
  artifacts.py get NAME ID DEST [RUN]
                            the one artifact ID, which must be named NAME, belong to run RUN (this
                            run by default) and not have expired, read as above with each top-level
                            entry of it landing in DEST (download-artifact's single-artifact path).
                            ID is the producing job's own upload step's id, given as a job output,
                            so it is that job's latest run's. A DEST that is not there yet appears
                            only whole. Exit 1, with an error naming why, when any of it fails
  artifacts.py selftest     the rule and the reading on hand-made jobs, artifacts and zips, and run
                            50396815102's own listings; exit 1 on a miss
"""

import fnmatch
import hashlib
import json
import os
import re
import shutil
import subprocess
import sys
import tempfile
import time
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


def download_timeout(size):
    """The seconds one try of a download of SIZE bytes may take: 600, plus the time SIZE takes at
    4 MiB/s, so a large artifact (a 2.3 GB build seed: 1,148 s) is not cut off where a small one
    would be done many times over."""
    return 600 + max(0, int(size or 0)) // (4 << 20)


def gh_api_file(path, dest, timeout=600):
    """`gh api PATH` into the file DEST, within TIMEOUT seconds; None, or why it failed."""
    try:
        with open(dest, "wb") as f, tempfile.TemporaryFile() as err:
            p = subprocess.run(["gh", "api", path], stdout=f, stderr=err, timeout=timeout)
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


def read_one(artifact, dest, merge, download, scratch, own_folder=False):
    """Reads one ARTIFACT into DEST (see fetch); None, or why it was not read. Nothing reaches DEST
    unless every check held. OWN_FOLDER (with MERGE): its zip must hold only its own folder, the
    artifact's name without the attempt (-<n>)."""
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
        own = re.sub(r"-[0-9]+$", "", name)
        if own_folder and tops != [own]:
            return f"its zip holds {', '.join(tops) or 'nothing'}, not its own folder {own} alone"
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


def fetch(picks, dest, status_path, merge, download=None, own_folder=False):
    """Reads each artifact PICKS (select's or by_ids' shape) names to read into DEST, and writes
    STATUS_PATH (None: none). Returns the status rows. OWN_FOLDER: as read_one's."""
    download = download or (lambda aid, path: gh_api_file(zip_url(aid), path))
    dest = Path(dest)
    dest.mkdir(parents=True, exist_ok=True)
    rows = []
    # The staging folder is on DEST's own file system, so each move into place is one rename.
    with tempfile.TemporaryDirectory(prefix=".staging-", dir=dest) as scratch:
        for name, (art, status, why) in sorted(picks.items()):
            if art is not None:
                failed = read_one(art, dest, merge, download, Path(scratch), own_folder)
                if failed:
                    status, why = "unread", failed
            if status != "read":
                print(f"::warning title=artifact {name}::{status}: {why}")
            print(f"ARTIFACT {name} {art['id'] if art else '-'} {status}: {why}")
            rows.append((name, str(art["id"]) if art else "", art.get("digest", "") if art else "", status, why))
    if status_path is not None:
        with open(status_path, "w", encoding="utf-8") as f:
            f.write(STATUS_HEAD)
            for r in rows:
                f.write("\t".join(x.replace("\t", " ").replace("\n", " ") for x in r) + "\n")
    return rows


def gh_api_json(path):
    """`gh api PATH` as JSON; raises RuntimeError naming why it could not be read."""
    with tempfile.TemporaryDirectory() as d:
        f = Path(d) / "out.json"
        why = gh_api_file(path, f)
        if why:
            raise RuntimeError(why)
        try:
            return json.loads(f.read_text(encoding="utf-8"))
        except (OSError, ValueError) as e:
            raise RuntimeError(f"gh api {path} gave no JSON ({e})") from e


def get(name, aid, dest, run, api=None, download=None):
    """Reads the one artifact AID into DEST (cmd_get); None, or why it was not read. API: path ->
    JSON (gh api), DOWNLOAD as fetch's."""
    api = api or gh_api_json
    if not re.fullmatch(r"[1-9][0-9]*", aid or ""):
        return f"its producing job's latest run gave no artifact id ([{aid}]): its upload failed or did not run"
    try:
        meta = api(f"repos/{os.environ.get('GITHUB_REPOSITORY', '')}/actions/artifacts/{aid}")
    except RuntimeError as e:
        return f"artifact {aid} could not be looked up: {e}"
    owner = str((meta.get("workflow_run") or {}).get("id", ""))
    if meta.get("name") != name:
        return f"artifact {aid} is named {meta.get('name')!r}, not {name!r}"
    if not run or owner != str(run):
        return f"artifact {aid} belongs to run {owner or '(none)'}, not run {run or '(none)'}"
    if meta.get("expired"):
        return f"artifact {aid} expired at {meta.get('expires_at')}"
    if not meta.get("digest"):
        return f"the API gives no digest for artifact {aid}, so its zip cannot be checked"
    limit = download_timeout(meta.get("size_in_bytes"))
    download = download or (lambda i, path: gh_api_file(zip_url(i), path, limit))
    dest = Path(dest)
    dest.parent.mkdir(parents=True, exist_ok=True)
    recover(dest)
    stage = Path(tempfile.mkdtemp(prefix=f".{dest.name}.get-", dir=dest.parent))
    try:
        row = fetch({name: ({"id": int(aid), "name": name, "digest": meta["digest"]}, "read", "")}, stage, None, True, download)[0]
        if row[3] != "read":
            return row[4]
        if not dest.exists():
            os.replace(stage, dest)
            return None
        tops = sorted(os.listdir(stage))
        taken = [t for t in tops if (dest / t).exists()]
        if taken:
            return f"its entries are already in {dest}: " + ", ".join(taken)
        return swap_in(dest, stage, tops)
    except OSError as e:
        return f"it could not be put in place in {dest}: {e}"
    finally:
        shutil.rmtree(stage, ignore_errors=True)


# The names a get leaves beside DEST while it works, each `.<DEST's name>.<kind>-<token>`: get (the
# zip being read and unpacked), new (a copy of DEST being built), ready (that copy, complete), old
# (DEST moved aside while ready takes its place). A swap's ready and old share a token.
SWAP_KINDS = ("get", "new", "ready", "old")


def swap_in(dest, stage, tops):
    """DEST, a folder already there, with the entries TOPS of STAGE added, whole or not at all: a full
    copy of DEST with them added is built beside it (new, then ready once complete) and swapped in by
    two renames (DEST to old, ready to DEST), DEST put back when the second fails. Staging beside
    DEST keeps every rename on its file system. An abrupt exit at any point leaves names recover()
    reads on the next get. None, or why not; DEST's old copy is deleted only once the new one is in
    place."""
    new = Path(tempfile.mkdtemp(prefix=f".{dest.name}.new-", dir=dest.parent))
    token = new.name[len(f".{dest.name}.new-"):]
    ready, old = dest.parent / f".{dest.name}.ready-{token}", dest.parent / f".{dest.name}.old-{token}"
    try:
        shutil.copytree(dest, new, symlinks=True, dirs_exist_ok=True, copy_function=shutil.copy2)
        for t in tops:
            os.replace(stage / t, new / t)
        os.replace(new, ready)
        os.replace(dest, old)
        try:
            os.replace(ready, dest)
        except OSError:
            os.replace(old, dest)
            raise
        shutil.rmtree(old, ignore_errors=True)
        return None
    except OSError as e:
        if not dest.exists() and old.exists():
            return f"it could not be put in place in {dest}, and the folder that was there is left at {old}: {e}"
        return f"it could not be put in place in {dest}: {e}"
    finally:
        shutil.rmtree(new, ignore_errors=True)
        shutil.rmtree(ready, ignore_errors=True)


def recover(dest):
    """Finishes or undoes what an earlier get beside DEST left when it stopped abruptly, from the names
    alone (SWAP_KINDS), so no state needs a person: a get or new folder was never complete (deleted);
    a ready folder whose swap did not begin is deleted; a swap stopped between its renames (old there,
    DEST not) is undone, old back to DEST; an old folder beside a DEST in place is the swap's last
    step (deleted). Returns what it did. One get at a time per DEST, as each job runs its own."""
    prefix, done = f".{dest.name}.", []
    found = {}
    for entry in sorted(os.listdir(dest.parent)) if dest.parent.is_dir() else ():
        m = re.fullmatch(re.escape(prefix) + r"(get|new|ready|old)-(.+)", entry)
        if m:
            found.setdefault(m.group(2), {})[m.group(1)] = dest.parent / entry
    for token, kinds in sorted(found.items()):
        if "old" in kinds and not dest.exists():
            os.replace(kinds["old"], dest)
            done.append(f"undid a swap: put {kinds['old'].name} back as {dest.name}")
        elif "old" in kinds:
            shutil.rmtree(kinds["old"], ignore_errors=True)
            done.append(f"finished a swap: deleted {kinds['old'].name}")
        for kind in ("get", "new", "ready"):
            if kind in kinds:
                shutil.rmtree(kinds[kind], ignore_errors=True)
                done.append(f"deleted {kinds[kind].name}, which was never put in place")
    for line in done:
        print(f"RECOVERED {dest}: {line}")
    return done


def cmd_get(name, aid, dest, run=None):
    run = run or os.environ.get("GITHUB_RUN_ID", "")
    began = time.monotonic()
    why = get(name, aid, dest, run)
    took = f"{time.monotonic() - began:.0f} s"
    if why:
        print(f"::error title=artifact {name}::{name} (id {aid or 'none'}, run {run or 'none'}) was not read after {took}: {why}. "
              "No other artifact stands in")
        return 1
    print(f"ARTIFACT {name}: id {aid} of run {run}, its digest checked, in {dest}, in {took}")
    return 0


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


def cmd_list(out, run=None, attempt=None, pages=None, api=None):
    """This run's jobs (attempt GITHUB_RUN_ATTEMPT) and artifacts, or with RUN and ATTEMPT that
    attempt's: sami-build.yml's publish reads its candidate run so, ATTEMPT the attempt that
    release-candidate.sh find qualified. The run's latest attempt must still be ATTEMPT and have
    completed with success: a re-run after find (running, or ended otherwise) is another candidate,
    and nothing is listed."""
    pages, api = pages or gh_pages, api or gh_api_json
    repo = os.environ.get("GITHUB_REPOSITORY", "")
    try:
        if run is not None:
            now = api(f"repos/{repo}/actions/runs/{run}") if repo and run.isdigit() and (attempt or "").isdigit() else {}
            if (str(now.get("run_attempt", "")), now.get("status"), now.get("conclusion")) != (attempt, "completed", "success"):
                print(f"::error::run {run}'s attempt {attempt or '(none named)'} was qualified, and its latest attempt is "
                      f"{now.get('run_attempt', '(unknown)')}, {now.get('status', 'unknown')}/{now.get('conclusion') or 'none'}: "
                      "no artifacts were listed")
                return 1
        else:
            run, attempt = os.environ.get("GITHUB_RUN_ID", ""), os.environ.get("GITHUB_RUN_ATTEMPT", "")
        if not repo or not run.isdigit() or not attempt.isdigit():
            print(f"::error::no repository, run ({run or 'none'}) or attempt ({attempt or 'none'}): no artifacts were listed")
            return 1
        jobs = pages(f"repos/{repo}/actions/runs/{run}/attempts/{attempt}/jobs?per_page=100", "jobs")
        arts = pages(f"repos/{repo}/actions/runs/{run}/artifacts?per_page=100", "artifacts")
    except (RuntimeError, ValueError, OSError, subprocess.TimeoutExpired) as e:
        print(f"::error::the jobs and artifacts of run {run or 'none'} were not listed: {e}")
        return 1
    out = Path(out)
    out.mkdir(parents=True, exist_ok=True)
    (out / "jobs.json").write_text(json.dumps(jobs), encoding="utf-8")
    (out / "artifacts.json").write_text(json.dumps(arts), encoding="utf-8")
    print(f"LISTED run {run} attempt {attempt}: {len(jobs)} jobs, {len(arts)} artifacts")
    return 0


def load_listing(listing):
    """(jobs, artifacts) from cmd_list's folder; None when either is missing or unreadable."""
    try:
        return (json.loads((Path(listing) / "jobs.json").read_text(encoding="utf-8")),
                json.loads((Path(listing) / "artifacts.json").read_text(encoding="utf-8")))
    except (OSError, ValueError):
        return None


def cmd_fetch(listing, dest, status_path, args, by_id=False):
    merge, own_folder = "--merge" in args, "--own-folder" in args
    args = [a for a in args if a not in ("--merge", "--own-folder")]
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
    fetch(picks, dest, status_path, merge, own_folder=own_folder)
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
    import contextlib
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
        # get: one artifact by id, through the API's own record of it, never another of its name.
        meta = {"7": {"name": "sc-archive", "workflow_run": {"id": 100}, "expired": False, "digest": digest(good)},
                "8": {"name": "sc-archive", "workflow_run": {"id": 99}, "expired": False, "digest": digest(good)},
                "9": {"name": "sc-archive", "workflow_run": {"id": 100}, "expired": True, "expires_at": "2026-12-01T00:00:00Z",
                      "digest": digest(good)},
                "10": {"name": "sc-archive", "workflow_run": {"id": 100}, "expired": False, "digest": digest(corrupt)},
                "11": {"name": "sc-archive", "workflow_run": {"id": 100}, "expired": False}}
        zips = {7: good, 8: good, 9: good, 10: corrupt, 11: good}

        def api(path):
            got = meta.get(path.rsplit("/", 1)[1])
            if got is None:
                raise RuntimeError("HTTP 404: Not Found")
            return got

        def zipdown(aid, path):
            Path(path).write_bytes(zips[aid])
            return None

        gets = [
            ("get: the artifact by its id lands whole", "7", "sc-archive", None),
            ("get: no id (the upload failed or did not run)", "", "sc-archive", "gave no artifact id ([])"),
            ("get: an id that is no number", "${{ x }}", "sc-archive", "gave no artifact id"),
            ("get: an id under another name", "7", "sc-tools", "is named 'sc-archive', not 'sc-tools'"),
            ("get: another run's artifact", "8", "sc-archive", "belongs to run 99, not run 100"),
            ("get: an expired artifact", "9", "sc-archive", "expired at 2026-12-01T00:00:00Z"),
            ("get: a zip that does not inflate, its digest matching", "10", "sc-archive", "its zip could not be unpacked"),
            ("get: no digest from the API", "11", "sc-archive", "gives no digest"),
            ("get: an id the API does not know", "12", "sc-archive", "could not be looked up: HTTP 404"),
        ]
        for label, aid, want_name, want in gets:
            dest = d / f"get{len(rows)}" / "archive"
            why = get(want_name, aid, dest, "100", api, zipdown)
            left = sorted(str(p.relative_to(dest.parent)) for p in dest.parent.rglob("*")) if dest.parent.exists() else []
            if want is None:
                ok = why is None and f"archive/{name}/meta.env" in left and not any(".get-" in x for x in left)
            else:
                ok = why is not None and want in why and left == []
            rows.append((label, ok, f"{why}; left {left}"))
        # Into a folder already there: its entries join it, and one already there is refused.
        dest = d / "getinto"
        (dest / "other").mkdir(parents=True)
        why = get("sc-archive", "7", dest, "100", api, zipdown)
        again = get("sc-archive", "7", dest, "100", api, zipdown)
        rows.append(("get: into a folder already there, and again onto its own entries",
                     why is None and (dest / name / "meta.env").exists() and again is not None and "already in" in again, f"{why}; {again}"))
        # GPT's case: a two-entry zip into a folder already there, with the install's Nth move made to
        # fail, for every N. The folder must be as it was (no entry of the artifact in it), nothing
        # left beside it, and get must say why, not raise.
        two = make({"a": "1", "b": "2"})
        meta["13"] = {"name": "sc-natives", "workflow_run": {"id": 100}, "expired": False, "digest": digest(two)}
        zips[13] = two
        real_replace = os.replace
        calls = []

        def counting(src, dst):
            calls.append((src, dst))
            return real_replace(src, dst)

        def listing(p):
            return sorted(str(x.relative_to(p)) for x in p.rglob("*"))

        probe = d / "count" / "native"
        (probe / "index.js").parent.mkdir(parents=True)
        (probe / "index.js").write_text("x")
        globals()["os"].replace = counting
        try:
            get("sc-natives", "13", probe, "100", api, zipdown)
        finally:
            globals()["os"].replace = real_replace
        moves = len(calls)
        for k in range(1, moves + 1):
            dest = d / f"inject{k}" / "native"
            dest.mkdir(parents=True)
            (dest / "index.js").write_text("x")
            before = listing(dest.parent)
            seen = []

            def failing(src, dst, k=k, seen=seen):
                seen.append(src)
                if len(seen) == k:
                    raise OSError(f"injected failure on move {k}")
                return real_replace(src, dst)

            globals()["os"].replace = failing
            try:
                why = get("sc-natives", "13", dest, "100", api, zipdown)
            except OSError as e:
                why = f"raised {e}"
            finally:
                globals()["os"].replace = real_replace
            after = listing(dest.parent)
            rows.append((f"get: into a folder already there, move {k} of {moves} fails: the folder as it was",
                         why is not None and not why.startswith("raised") and after == before, f"{why}; before {before}, after {after}"))
        rows.append(("get: into a folder already there, the injection reached at least one move", moves >= 1, f"{moves} moves"))
        # GPT's round-2 case: an abrupt exit (no finally runs: os._exit in a forked child) at each point
        # of an install into a folder already there, at each move, in the middle of the copy, and before
        # the old folder is deleted. A second get (the step run again) must find the names the first
        # left, finish or undo that swap, and leave the folder whole: its own entries and the
        # artifact's, nothing beside it.
        if hasattr(os, "fork"):
            installed = ["native", "native/a", "native/b", "native/index.js", "native/lib", "native/lib/x.js"]
            real_copy2, real_rmtree = shutil.copy2, shutil.rmtree
            points = [("move", k) for k in range(1, moves + 1)] + [("copy", 2), ("drop-old", 1)]
            for kind, k in points:
                dest = d / f"crash-{kind}-{k}" / "native"
                (dest / "lib").mkdir(parents=True)
                (dest / "index.js").write_text("x")
                (dest / "lib" / "x.js").write_text("y")
                pid = os.fork()
                if pid == 0:
                    hits = [0]

                    def at(fn, match):
                        def wrapped(*a, **kw):
                            if match(a):
                                hits[0] += 1
                                if hits[0] == k:
                                    os._exit(9)
                            return fn(*a, **kw)
                        return wrapped

                    if kind == "move":
                        os.replace = at(real_replace, lambda a: True)
                    elif kind == "copy":
                        shutil.copy2 = at(real_copy2, lambda a: True)
                    else:
                        shutil.rmtree = at(real_rmtree, lambda a: ".old-" in str(a[0]))
                    with contextlib.redirect_stdout(io.StringIO()):
                        get("sc-natives", "13", dest, "100", api, zipdown)
                    os._exit(0)
                _, status = os.waitpid(pid, 0)
                crashed = os.WIFEXITED(status) and os.WEXITSTATUS(status) == 9
                left = listing(dest.parent)
                with contextlib.redirect_stdout(io.StringIO()):
                    why = get("sc-natives", "13", dest, "100", api, zipdown)
                after = listing(dest.parent)
                rows.append((f"get: an abrupt exit at {kind} {k}, then get again: the folder whole, nothing beside it",
                             crashed and after == installed and (why is None or "already in" in why),
                             f"crashed {crashed}; left {left}; second get: {why}; after {after}"))
        # --own-folder (publish): with --merge, each artifact's zip holds only its own folder, its name
        # without the attempt (-<n>), so one release leg cannot put another's folder in place.
        planted = make({"mise-darwin-arm64/omp.tar.gz": "d", "mise-linux-x64/omp.tar.gz": "planted"})
        notes = make({"release-notes/carry-notes.md": "n"})
        zips[21], zips[22] = planted, notes
        own = {"mise-darwin-arm64-1": (_art(21, "mise-darwin-arm64-1", "", digest(planted)), "read", ""),
               "release-notes-2": (_art(22, "release-notes-2", "", digest(notes)), "read", "")}
        dest = d / "candidate"
        with contextlib.redirect_stdout(io.StringIO()):
            got = {r[0]: (r[3], r[4]) for r in fetch(own, dest, None, True, zipdown, own_folder=True)}
        rows.append(("--own-folder: a zip that also holds another artifact's folder is not read, and leaves nothing",
                     got["mise-darwin-arm64-1"][0] == "unread" and "mise-linux-x64" in got["mise-darwin-arm64-1"][1]
                     and not (dest / "mise-linux-x64").exists() and not (dest / "mise-darwin-arm64").exists(), str(got)))
        rows.append(("--own-folder: a zip that holds its own folder alone is read",
                     got["release-notes-2"][0] == "read" and (dest / "release-notes" / "carry-notes.md").exists(), str(got)))
        # The download's time limit grows with the artifact's size (the API's size_in_bytes): a 2.3 GB
        # seed gets more than the 600 s a small artifact gets, and get's own download uses it.
        rows.append(("the download's time limit: 600 s for a small artifact", download_timeout(1000) == 600, str(download_timeout(1000))))
        rows.append(("the download's time limit: a 2.3 GB seed at 4 MiB/s more",
                     download_timeout(2_300_000_000) == 600 + 2_300_000_000 // (4 << 20), str(download_timeout(2_300_000_000))))
        seen_limits = []
        real_file = gh_api_file

        def recording(path, dest, timeout=600):
            seen_limits.append(timeout)
            Path(dest).write_bytes(zips[13])
            return None

        meta["14"] = dict(meta["13"], size_in_bytes=2_300_000_000)
        globals()["gh_api_file"] = recording
        try:
            why = get("sc-natives", "14", d / "limit" / "native", "100", api)
        finally:
            globals()["gh_api_file"] = real_file
        rows.append(("get's own download takes the size's time limit", (why, seen_limits) == (None, [download_timeout(2_300_000_000)]),
                     f"{why}; {seen_limits}"))
    bad = 0
    for label, ok, detail in rows:
        bad |= not ok
        print(f"{'OK      ' if ok else 'MISMATCH'} artifact reading: {label}: {detail}")
    return bad


def list_selftest():
    """list OUT RUN ATTEMPT: the jobs of attempt ATTEMPT of another run, and its artifacts, only while
    that attempt is the run's latest and it completed with success (publish's candidate, as find
    qualified it); anything else, and a run the API does not give, is listed as nothing, exit 1."""
    import contextlib
    import io
    asked = []
    runs = {"555": {"id": 555, "run_attempt": 3, "status": "completed", "conclusion": "success"},
            "557": {"id": 557, "run_attempt": 2, "status": "in_progress", "conclusion": None},
            "558": {"id": 558, "run_attempt": 2, "status": "completed", "conclusion": "failure"}}

    def pages(path, key):
        asked.append(path)
        return [{"name": "x"}]

    def api(path):
        got = runs.get(path.rsplit("/", 1)[1]) if path.startswith("repos/o/r/actions/runs/") else None
        if got is None:
            raise RuntimeError("HTTP 404: Not Found")
        return got

    kept = os.environ.get("GITHUB_REPOSITORY")
    os.environ["GITHUB_REPOSITORY"] = "o/r"
    rows = []
    try:
        with tempfile.TemporaryDirectory() as d, contextlib.redirect_stdout(io.StringIO()):
            cases = [("the qualified attempt, the run's latest, a success", "555", "3",
                      (0, ["repos/o/r/actions/runs/555/attempts/3/jobs?per_page=100", "repos/o/r/actions/runs/555/artifacts?per_page=100"], True)),
                     ("attempt 1 qualified, and attempt 2 is running: nothing listed", "557", "1", (1, [], False)),
                     ("attempt 1 qualified, and attempt 2 failed: nothing listed", "558", "1", (1, [], False)),
                     ("the run's latest attempt named, and it failed: nothing listed", "558", "2", (1, [], False)),
                     ("a run the API does not give: nothing listed", "556", "1", (1, [], False)),
                     ("a run and no attempt: nothing listed", "555", None, (1, [], False))]
            for i, (label, run, attempt, want) in enumerate(cases):
                asked.clear()
                rc = cmd_list(Path(d) / str(i), run, attempt, pages, api)
                rows.append((f"list OUT RUN ATTEMPT: {label}", (rc, list(asked), (Path(d) / str(i) / "jobs.json").exists()), want))
    finally:
        if kept is None:
            os.environ.pop("GITHUB_REPOSITORY", None)
        else:
            os.environ["GITHUB_REPOSITORY"] = kept
    bad = 0
    for label, got, want in rows:
        bad |= got != want
        print(f"{'OK      ' if got == want else 'MISMATCH'} artifact listing: {label}: {got}")
    return bad


def selftest():
    return 1 if rule_selftest() | replay_selftest() | read_selftest() | list_selftest() else 0


def main(argv):
    cmd, args = (argv[1] if len(argv) > 1 else ""), argv[2:]
    if cmd == "list" and len(args) in (1, 3):
        return cmd_list(*args)
    if cmd == "fetch" and len(args) >= 4:
        return cmd_fetch(args[0], args[1], args[2], args[3:])
    if cmd == "fetch-ids" and len(args) in (4, 5):
        return cmd_fetch(args[0], args[1], args[2], args[3:], by_id=True)
    if cmd == "get" and len(args) in (3, 4):
        return cmd_get(*args)
    if cmd == "selftest" and not args:
        return selftest()
    print(__doc__, file=sys.stderr)
    return 2


if __name__ == "__main__":
    sys.exit(main(sys.argv))
