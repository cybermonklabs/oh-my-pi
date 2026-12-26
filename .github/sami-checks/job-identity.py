#!/usr/bin/env python3
"""job-identity: every job of the sami workflows states who it is, as its first step.

The jobs API names a job only by its display name, which two jobs may share, which a name made of an
expression does not fix, and which a reusable workflow's job keeps whoever calls it. A reader of the jobs
of a run (main's .github/sami-runner-retry/runner_retry.py) therefore cannot tell from it which job ran.
So each job of these files prints, as its first step (identity_step), one notice titled TITLE: its full
call path, the caller jobs' `file:job` from the top-level workflow down, joined by `>`, then its own
`file:job` (file: the workflow file's name; every file a job can call is in .github/workflows, as GitHub
requires of a reusable workflow), its matrix values (`toJSON(matrix)`, null for a job with no matrix), and its
`strategy.job-index` and `strategy.job-total` (0 and 1 for a job with no matrix, so a reader can tell whether
every entry of a job ran), as one line of JSON. A job that calls a workflow has no strategy, so a call path
names one call. The step names no shell where the job's own default shell (its `defaults.run.shell`, else its
file's) is bash or unset: every runner these jobs use is Linux or macOS, whose default shell is bash, or Windows
under a file whose defaults say bash; under any other default shell it says `shell: bash`. It sets
working-directory only where the job's or its file's defaults set one, which may not exist yet at the first step.
A job holds exactly one identity step (a step named "Job identity", or one that prints TITLE): a reader takes
two notices as no identity.

One job states nothing (NO_STEP): sami-build.yml's attest holds id-token: write, and the gate harness
(.github/sami/tests/run.sh, its cache_lint) refuses any run step in it, so that it can run no member
code. A reader of its jobs reads it as a job that stated no identity.

The call path is passed down by each caller, as the input `sc_call` of the workflow it calls: no context
of a run names the job that called a reusable workflow (`github.job` is the called job's own id, and
`github.workflow_ref` and the OIDC claim `job_workflow_ref` name files and refs, which two calls of one
file share). The value is checked here, not trusted: a call job must pass exactly its own call path, and
a job must state exactly its file and id under the path it was called with. A file that can be called
(it has `on.workflow_call`) prefixes the path it was given; when it runs on its own trigger (a dispatch or a
push) its jobs state the fixed root path `file:job`, since `sc_call` is an input of `workflow_call` only, never of
`workflow_dispatch` (a dispatch cannot supply a caller; GitHub refuses a dispatch input the file does not declare).

sami-checks.yml's plan job runs this check (PLAN_GATE), so the check cannot be dropped from the run without
failing here. And in each plan job (PLANS), every step that reads `steps.plan.outputs` carries the `if:` of the step
with id `plan`: a step that reads a plan that did not run reads nothing (platform-checks.yml's push trigger with no
head runs no Inputs step, and its notice of the legs the report reads would fail the job on an empty list).

  job-identity.py check ROOT      each job of FILES under ROOT/.github/workflows: exit 1 naming each fault
  job-identity.py selftest        the check against itself, with each fault planted
"""
import copy
import json
import os
import subprocess
import sys

TITLE = "sami job identity"
FILES = ("sami-checks.yml", "sami-build.yml", "sami-rust-test.yml", "sami-checks-gvisor.yml", "platform-checks.yml",
         "platform-checks-platform.yml")
WORKFLOWS = ".github/workflows"
CALLED_PREFIX = "${{ inputs.sc_call && format('{0}>', inputs.sc_call) || '' }}"
# The plan jobs, each with a step of id `plan` whose outputs later steps read.
PLANS = ("sami-checks.yml", "platform-checks.yml")
# The step of sami-checks.yml's plan job that runs this file's selftest and check on the tree under test.
PLAN_GATE = ("python3 tool/.github/sami-checks/job-identity.py selftest tool", "python3 tool/.github/sami-checks/job-identity.py check tool")
NO_STEP = {"sami-build.yml:attest": "it holds id-token: write, and run.sh's cache_lint refuses any run step in it"}
RUN = ("printf '::notice title=" + TITLE + "::{\"job\":\"%s\",\"matrix\":%s,\"index\":%s,\"total\":%s}\\n' "
       "\"$SC_JOB\" \"$(printf '%s' \"$SC_MATRIX\" | tr -d '\\r\\n')\" \"$SC_INDEX\" \"$SC_TOTAL\"")


def identity_step(path, workflow, job):
    """The first step every job of FILES carries, stating `path`, in the parsed `workflow` and `job` it is in: under
    their defaults (the job's `defaults.run` keys over the file's)."""
    run = {**((workflow.get("defaults") or {}).get("run") or {}), **((job.get("defaults") or {}).get("run") or {})}
    step = {"name": "Job identity"}
    if run.get("shell") not in (None, "bash"):
        step["shell"] = "bash"
    if run.get("working-directory") is not None:
        step["working-directory"] = "${{ github.workspace }}"
    step.update(env={"SC_JOB": path, "SC_MATRIX": "${{ toJSON(matrix) }}", "SC_INDEX": "${{ strategy.job-index }}",
                     "SC_TOTAL": "${{ strategy.job-total }}"}, run=RUN)
    return step


def read(root, name):
    try:
        out = subprocess.run(["yq", "-o=json", ".", os.path.join(root, WORKFLOWS, name)], capture_output=True, text=True,
                             check=True).stdout
        return json.loads(out)
    except (OSError, subprocess.CalledProcessError, ValueError) as e:
        raise SystemExit(f"job-identity: {name} could not be read with yq: {e}")


def faults(workflows):
    """[fault] of {file name: parsed workflow}: each job's first step, each call's sc_call, each called file's input."""
    out = []
    for name in FILES:
        wf = workflows.get(name)
        if not isinstance(wf, dict):
            out.append(f"{name}: missing")
            continue
        on = wf.get("on") or {}
        called = isinstance(on, dict) and "workflow_call" in on
        prefix = CALLED_PREFIX if called else ""
        if called:
            inputs = (on.get("workflow_call") or {}).get("inputs") or {}
            if (inputs.get("sc_call") or {}).get("type") != "string":
                out.append(f"{name}: on.workflow_call has no string input sc_call")
        if isinstance(on, dict) and "sc_call" in (((on.get("workflow_dispatch") or {}).get("inputs")) or {}):
            out.append(f"{name}: sc_call is an input of workflow_dispatch, so a dispatch could state a caller that does not exist")
        for jid, job in (wf.get("jobs") or {}).items():
            path = f"{prefix}{name}:{jid}"
            if not isinstance(job, dict):
                out.append(f"{name}:{jid}: not a mapping")
                continue
            uses = job.get("uses")
            if uses is not None:
                callee = str(uses)[len("./" + WORKFLOWS) + 1:].split("@", 1)[0] if str(uses).startswith("./") else None
                if callee not in FILES:  # every call is checked against this file's own sc_call path
                    out.append(f"{name}:{jid}: calls {uses}, which is not one of {', '.join(FILES)}")
                if ((job.get("with") or {}).get("sc_call")) != path:
                    out.append(f"{name}:{jid}: its with.sc_call is not {path!r}")
                if "strategy" in job:
                    out.append(f"{name}:{jid}: a call with a strategy, whose entries would state one call path")
                continue
            steps = job.get("steps") or []
            if f"{name}:{jid}" in NO_STEP:
                if any(isinstance(s, dict) and s.get("name") == "Job identity" for s in steps):
                    out.append(f"{name}:{jid}: has an identity step, but NO_STEP says it can hold none")
                continue
            if not steps or steps[0] != identity_step(path, wf, job):
                out.append(f"{name}:{jid}: its first step is not the identity step stating {path!r}")
            n = sum(isinstance(s, dict) and (s.get("name") == "Job identity" or TITLE in str(s.get("run", ""))) for s in steps)
            if n != 1:
                out.append(f"{name}:{jid}: {n} identity steps, not 1")
    for name in PLANS:
        steps = ((((workflows.get(name) or {}).get("jobs") or {}).get("plan") or {}).get("steps")) or []
        planner = [s for s in steps if isinstance(s, dict) and s.get("id") == "plan"]
        if len(planner) != 1:
            out.append(f"{name}:plan: {len(planner)} steps of id plan, not 1")
            continue
        for s in steps:
            reads = isinstance(s, dict) and s is not planner[0] and "steps.plan.outputs" in json.dumps(s)
            if reads and s.get("if") != planner[0].get("if"):
                out.append(f"{name}:plan: its step {s.get('name')!r} reads steps.plan.outputs without the plan step's if: "
                           f"{planner[0].get('if')!r}")
    plan = (((workflows.get("sami-checks.yml") or {}).get("jobs") or {}).get("plan") or {})
    gates = [s for s in plan.get("steps") or [] if isinstance(s, dict) and all(c in str(s.get("run", "")) for c in PLAN_GATE)
             and "if" not in s and "continue-on-error" not in s]
    if len(gates) != 1:
        out.append(f"sami-checks.yml:plan: {len(gates)} steps run this check ({' and '.join(PLAN_GATE)}) with no if: or "
                   "continue-on-error, not 1")
    return out


def check(root):
    found = faults({n: read(root, n) for n in FILES})
    for f in found:
        print(f"::error title=job identity::{f}")
    print(f"job-identity: {len(found)} fault(s) in {len(FILES)} files")
    return 1 if found else 0


def selftest(root):
    base = {n: read(root, n) for n in FILES}
    ok = faults(base) == []
    results = [("the files as they are", ok)]

    def planted(label, edit):
        w = copy.deepcopy(base)
        edit(w)
        results.append((label, faults(w) != []))

    def first_job(name, calls):
        return next(j for j, b in base[name]["jobs"].items() if ("uses" in b) == calls)
    planted("a job without its identity step", lambda w: w["sami-checks.yml"]["jobs"][first_job("sami-checks.yml", False)]["steps"].pop(0))
    planted("a job stating another job", lambda w: w["sami-build.yml"]["jobs"][first_job("sami-build.yml", False)]["steps"][0]["env"].update(
        SC_JOB="sami-build.yml:another"))
    planted("a called job stating no caller", lambda w: w["sami-rust-test.yml"]["jobs"][first_job("sami-rust-test.yml", False)]["steps"][0]["env"].update(
        SC_JOB=f"sami-rust-test.yml:{first_job('sami-rust-test.yml', False)}"))
    planted("a new job without the step", lambda w: w["platform-checks-platform.yml"]["jobs"].update(
        doctest={"needs": "build", "runs-on": "ubuntu-24.04", "steps": [{"run": "true"}]}))
    planted("a call passing another call's path", lambda w: w["sami-checks.yml"]["jobs"][first_job("sami-checks.yml", True)]["with"].update(
        sc_call="sami-checks.yml:another"))
    planted("a call without sc_call", lambda w: w["platform-checks.yml"]["jobs"][first_job("platform-checks.yml", True)]["with"].pop("sc_call"))
    planted("a called file without the sc_call input", lambda w: w["sami-checks-gvisor.yml"]["on"]["workflow_call"]["inputs"].pop("sc_call"))
    planted("an identity step in attest", lambda w: w["sami-build.yml"]["jobs"]["attest"]["steps"].insert(0, {"name": "Job identity", "run": "true"}))
    planted("a call with a matrix", lambda w: w["sami-checks.yml"]["jobs"][first_job("sami-checks.yml", True)].update(
        strategy={"matrix": {"x": [1, 2]}}))
    planted("a call to a file outside FILES", lambda w: w["sami-checks.yml"]["jobs"][first_job("sami-checks.yml", True)].update(
        uses="./.github/workflows/ci.yml"))
    # Round 1 of review: a dispatch input sc_call (a standalone dispatch could state any caller); two identity steps in one
    # job (the reader reads two notices as none); a job-level default shell or working directory the step would run under;
    # the plan step that runs this check, deleted.
    planted("sc_call as a dispatch input of a called file", lambda w: w["platform-checks.yml"]["on"]["workflow_dispatch"]["inputs"].update(
        sc_call={"description": "a caller", "required": False, "default": "", "type": "string"}))
    planted("two identity steps in one job", lambda w: w["sami-checks.yml"]["jobs"][first_job("sami-checks.yml", False)]["steps"].insert(
        1, copy.deepcopy(w["sami-checks.yml"]["jobs"][first_job("sami-checks.yml", False)]["steps"][0])))
    planted("a job-level default shell pwsh", lambda w: w["platform-checks-platform.yml"]["jobs"]["legs"].update(
        defaults={"run": {"shell": "pwsh"}}))
    planted("a job-level default working directory", lambda w: w["sami-checks.yml"]["jobs"][first_job("sami-checks.yml", False)].update(
        defaults={"run": {"working-directory": "tree"}}))
    planted("the platform plan's notice of its legs without the Inputs step's if:", lambda w: next(
        s for s in w["platform-checks.yml"]["jobs"]["plan"]["steps"] if s.get("name") == "The legs the report reads").pop("if"))
    planted("sami's plan notice of its jobs under an if: the Plan step does not have", lambda w: next(
        s for s in w["sami-checks.yml"]["jobs"]["plan"]["steps"] if s.get("name") == "The jobs the plan scheduled").update(
        {"if": "inputs.rows != ''"}))
    planted("the plan's step that runs this check, deleted", lambda w: w["sami-checks.yml"]["jobs"]["plan"].update(
        steps=[s for s in w["sami-checks.yml"]["jobs"]["plan"]["steps"] if "job-identity.py" not in str(s.get("run", ""))]))
    bad = [label for label, good in results if not good]
    for label, good in results:
        print(f"{'ok' if good else 'FAILED'}: {label}")
    print(f"job-identity selftest: {len(results) - len(bad)} of {len(results)} ok")
    return 1 if bad else 0


def main(argv):
    if len(argv) == 2 and argv[0] in ("check", "selftest"):
        return check(argv[1]) if argv[0] == "check" else selftest(argv[1])
    raise SystemExit(__doc__)


if __name__ == "__main__":
    sys.exit(main(sys.argv[1:]))
