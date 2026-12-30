"""How one outcome element of a nextest JUnit report reads. One definition for every consumer of a
test result: .github/platform-checks/pc.py and .github/sami-checks/sc.py load this file (each by
path, beside their own), and a row of each one's selftest reads `SHAPES` and proves that all three
readings a result has — the platform row's status, the unit's case kind, and the attempt's own
outcome in a retry record — follow `reads()` for every shape in it.

The rule the table holds: an outcome that names anything beyond the test's own non-zero exit — a
timeout, a leak, an abort, a process that could not run — is a failure, whatever the test's panic
says. Only an attempt that names nothing else can say, in its panic payload's first line, that it
checked nothing. A panic from another thread is not the test saying it, either.

`TYPES` is every `type` cargo-nextest writes for a result that is not a success
(nextest-runner/src/reporter/aggregator/junit.rs, `non_success_kind_and_type`, read at tag
cargo-nextest-0.9.151, the version pinned in .github/workflows), with the forms older versions
write. A type no row describes, on an attempt of the test itself, is an UnknownShape: the consumer
that met it says UNKNOWN and names the shape, never passes over it. On an <error> element the tag
already names a failure nextest could not run to its end, so an unknown type there refines nothing
and the element reads as an execution failure.
A flaky case (<flakyFailure>/<flakyError>, an attempt of a test that passed in the end) is not in
this table: how it reads follows from the attempt that passed, not from the type.
"""

import os
import re

# What an outcome names beyond the test's own non-zero exit. "" is the plain shape: the test ran,
# its process ended non-zero, and nothing else happened.
PLAIN = ""
TIMEOUT = "a timeout"
ABORT = "an abort"
ABORT_LEAK = "an abort with leaked handles"
EXIT_LEAK = "a non-zero exit with leaked handles"
LEAK_FAIL = "leaked handles, so the test was marked failed"
LEAK_PASS = "leaked handles after the test passed"
EXEC_FAIL = "a process that could not run"
# A type no row of this table names. The table is closed, so this is not PLAIN: an attempt with it
# is a failure, never a skip and never a pass, and the consumer says UNKNOWN and names the shape
# (shape_problem).
UNNAMED = "a shape no row of this table names"

# The kind of unit nextest writes before most of these, and nothing else: `test`, `benchmark` (a
# benchmark run) or `script` (nextest-runner reporter/displayer/formatters.rs, DisplayUnitKind).
# A type that holds any other word is a shape this table does not name.
UNIT = r"(?:(?:test|benchmark|script) )?"
TYPES = (
    # No type at all: bun's reports, and hand-made ones. The element names nothing of its own.
    (re.compile(r"^$"), PLAIN),
    (re.compile(UNIT + r"failure$"), PLAIN),
    (re.compile(UNIT + r"failure with exit code -?\d+$"), PLAIN),
    (re.compile(UNIT + r"failure with exit code -?\d+ \(leaked handles\)$"), EXIT_LEAK),
    (re.compile(UNIT + r"failure with signal \d+.*$"), ABORT),
    (re.compile(UNIT + r"abort$"), ABORT),
    (re.compile(UNIT + r"abort \(leaked handles\)$"), ABORT_LEAK),
    (re.compile(UNIT + r"timeout$"), TIMEOUT),
    (re.compile(r"^execution failure$"), EXEC_FAIL),
    (re.compile(UNIT + r"passed but leaked handles$"), LEAK_PASS),
    (re.compile(UNIT + r"exited with code 0, but leaked handles so was marked failed$"), LEAK_FAIL),
)

# One element per shape, as a consumer meets it: (element tag, the type nextest writes, what it
# names). A selftest row of each consumer reads this and proves the three readings agree.
SHAPES = (
    ("failure", "test failure with exit code 101", PLAIN),
    ("failure", "", PLAIN),
    ("failure", "test failure with exit code 101 (leaked handles)", EXIT_LEAK),
    ("failure", "test abort", ABORT),
    ("failure", "test abort (leaked handles)", ABORT_LEAK),
    ("failure", "test timeout", TIMEOUT),
    ("error", "execution failure", EXEC_FAIL),
    ("error", "test passed but leaked handles", LEAK_PASS),
    ("error", "test exited with code 0, but leaked handles so was marked failed", LEAK_FAIL),
    ("rerunFailure", "test failure with exit code 101", PLAIN),
    ("rerunFailure", "test timeout", TIMEOUT),
    ("rerunError", "execution failure", EXEC_FAIL),
)

# A test's own attempts: its process ran and ended. An <error> or <rerunError> is nextest's own
# word that it could not run the attempt to its end, so it names a failure of its own.
ATTEMPT_TAGS = ("failure", "rerunFailure", "flakyFailure")
OUTCOME_TAGS = ("failure", "error", "rerunFailure", "rerunError", "flakyFailure", "flakyError")
# A panic is its header line (`thread '<test>' (<pid>) panicked at <file>:<l>:<c>:`) and the payload
# after it; nextest's element text holds both, and may hold the test's own lines before them.
PANIC_HEAD = re.compile(r"^thread '(?P<thread>.*)' (?:\(\d+\) )?panicked at .*:$")


def names(tag, type_):
    """What this outcome element names beyond the test's own non-zero exit, PLAIN ("") when it
    names nothing. An <error> element names a failure by its tag alone: nextest could not run that
    attempt to its end, so a type no row names refines nothing there and reads as an execution
    failure. For the test's own attempt the type decides whether its panic may say it checked
    nothing, and the table is closed: a type no row names reads UNNAMED, which is not PLAIN, so
    such an attempt is a failure — never a skip, never a pass — and shape_problem() gives the
    consumer the words to say UNKNOWN and name the shape."""
    for pattern, what in TYPES:
        if pattern.match(type_ or ""):
            return what
    return EXEC_FAIL if tag not in ATTEMPT_TAGS else UNNAMED


def shape_problem(tag, type_):
    """Why this outcome element cannot be read, with this file and the line of the table, or ""
    when the table names it. The consumer prefixes its own file name and the test's name."""
    if names(tag, type_) != UNNAMED:
        return ""
    return (f"{os.path.basename(__file__)}:{TYPES_AT}: no row names a <{tag}> of type "
            f"{type_!r}; add one to TYPES")


TYPES_AT = next(i for i, line in enumerate(open(__file__, encoding="utf-8"), 1) if line.startswith("TYPES = ("))

RERUN_TAGS = ("rerunFailure", "rerunError")


def case_problem(tags):
    """Why the outcome elements of one case cannot be read together, with this file, or "". nextest
    writes a <rerunFailure>/<rerunError> only for a test that failed every attempt, beside that
    test's <failure> or <error> (quick-junit's NonSuccess); a test that passed in the end has only
    <flakyFailure>/<flakyError>. A retry element with neither beside it is a shape no row of this
    table reads, whatever its type: the test is not a pass, no known-failure entry answers for it,
    and the consumer says UNKNOWN and names it, as it does for a type no row names."""
    tags = list(tags)
    alone = [t for t in dict.fromkeys(tags) if t in RERUN_TAGS]
    if not alone or "failure" in tags or "error" in tags:
        return ""
    return (f"{os.path.basename(__file__)}: {' and '.join(f'<{t}>' for t in alone)} with no <failure> or "
            "<error> on its case; nextest writes a retry only beside the failure it retried, and no row "
            "reads one alone")


def own_panic_payloads(text, test_names=()):
    """The first payload line of each panic in TEXT whose header names the test's own thread (any
    thread when `test_names` is empty), in order: ("", ...) for a panic with no payload line."""
    lines = (text or "").splitlines()
    out = []
    for i, line in enumerate(lines):
        m = PANIC_HEAD.match(line.strip())
        if m and (not test_names or m.group("thread") in test_names):
            out.append(next((l for l in lines[i + 1:] if l.strip()), ""))
    return out


def unchecked_payload(tag, type_, text, test_names=(), output=""):
    """The payload line by which an attempt says it checked nothing, else "". An attempt says it
    only when it names nothing else (names() is PLAIN), it is the test's own attempt (not an
    <error>, which is nextest's word that it could not run the test to its end), and the first
    panic in its text is the test's own thread's and starts `UNKNOWN:` in its first payload line.
    `test_names` is what the test's thread may be called (the case name, and binary::name); an
    empty `test_names` takes any thread, which only a caller with no name to give should do.
    OUTPUT is the test's own captured output (the case's <system-out> and <system-err>), where the
    caller has it: then every panic of the test's own thread in it must start `UNKNOWN:` as well.
    nextest's element text is its guess at the panic, and it takes the last header it finds: a test
    that runs itself again in a child process (pi-vfs dir_handle::alone) and fails holds the
    child's panic in its own payload, and that guess can be the child's `UNKNOWN:` though the test
    itself failed for another reason. Such an attempt is a failure."""
    if tag not in ATTEMPT_TAGS or names(tag, type_) != PLAIN:
        return ""
    lines = (text or "").splitlines()
    for i, line in enumerate(lines):
        m = PANIC_HEAD.match(line.strip())
        if not m:
            continue
        if test_names and m.group("thread") not in test_names:
            return ""
        payload = next((l for l in lines[i + 1:] if l.strip()), "")
        if not payload.startswith("UNKNOWN:"):
            return ""
        if any(not p.startswith("UNKNOWN:") for p in own_panic_payloads(output, test_names)):
            return ""
        return payload
    return ""


# The retry elements: each holds the output of its own attempt.
RETRY_TAGS = ("rerunFailure", "rerunError", "flakyFailure", "flakyError")


def attempt_output(case, element):
    """The captured output of the attempt that the outcome ELEMENT of the <testcase> CASE stands for
    (both are ElementTree elements), for unchecked_payload's OUTPUT. nextest writes the case's own
    <system-out> and <system-err> for one attempt: the first one of a test that failed every
    attempt, beside its <failure> or <error>, and the last one, which passed, of a flaky test. It
    writes the output of each retry in that retry's element, as its own <system-out> and
    <system-err> (as in the Windows leg's reports of sami-checks run 52716146905). A retry
    element with no stream of its own is read with the case's streams."""
    def streams(e):
        return [s.text or "" for s in e if s.tag in ("system-out", "system-err")]
    own = streams(element) if element.tag in RETRY_TAGS else []
    return "\n".join(own or streams(case))


def reads(tag, type_, unchecked=False):
    """How a case whose outcome is this one element reads, for every consumer: `timeout` (the test
    ran past its time bound), `fail`, `error` (nextest could not run it) or `unchecked` (it ran,
    checked nothing, and said so). `unchecked` is what unchecked_payload() gave for the element."""
    what = names(tag, type_)
    if what == TIMEOUT and tag in ("failure", "rerunFailure"):
        return "timeout"
    if tag == "error":
        return "fail" if what == LEAK_FAIL else "error"
    if what != PLAIN:
        return "fail"
    return "unchecked" if unchecked else "fail"


def load(path):
    """This module, loaded from `path` by a consumer that cannot import it by name."""
    import importlib.util

    spec = importlib.util.spec_from_file_location("nextest_outcomes", path)
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)
    return module
