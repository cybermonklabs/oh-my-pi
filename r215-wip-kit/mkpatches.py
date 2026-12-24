#!/usr/bin/env python3
"""Writes row 215's control edits into the scratch repo's work tree: `pb`, `ph`, `mguard` or `mprod`.

    mkpatches.py EDIT

Each replacement must match exactly the number of times it says, or the script stops.
"""
import sys

SHELL_TESTS = "crates/shell/src/sys/spawn/unix/tests.rs"
OOM = "crates/shell/src/testkit/oom.rs"
HOST = "crates/builtins/src/host.rs"

PLANT_READ = """\tlet plant = std::env::var("R215_PLANT").ok();
\tlet read = || match plant.as_deref() {
\t\tSome("stuck") => Ok("1000\\n".to_owned()),
\t\tSome("unreadable") => Err(std::io::Error::from(std::io::ErrorKind::PermissionDenied)),
\t\t_ => std::fs::read_to_string(score),
\t};
"""
PLANT_WRITE = """\tlet write = |value: &str| {
\t\tif !matches!(plant.as_deref(), Some("stuck" | "unreadable")) {
\t\t\tlet _ = std::fs::write(score, value);
\t\t}
\t};
"""
REAL_CLOSURES = """\tlet read = || std::fs::read_to_string(score);
\tlet write = |value: &str| {
\t\tlet _ = std::fs::write(score, value);
\t};
"""
H_REAL_CLOSURES = """\tlet read = || std::fs::read_to_string(score);
\t// Only the read after the write says whether the write took.
\tlet write = |value: &str| {
\t\tlet _ = std::fs::write(score, value);
\t};
"""
B_HOST_IO = """\tlet score = "/proc/self/oom_score_adj";
\tif std::fs::read_to_string(score).ok()?.trim() == "1000" {
\t\tlet _ = std::fs::write(score, "999");
\t}
\tlet baseline = std::fs::read_to_string(score).ok()?;
"""
B_HOST_PLANT = """\tlet score = "/proc/self/oom_score_adj";
""" + PLANT_READ + """\tif read().ok()?.trim() == "1000" && !matches!(plant.as_deref(), Some("stuck" | "unreadable")) {
\t\tlet _ = std::fs::write(score, "999");
\t}
\tlet baseline = read().ok()?;
"""
H_MATCH = """\tmatch lowered_score(read, write) {
\t\tOk(Some(baseline)) => baseline,
\t\tOk(None) => panic!(
\t\t\t"the OOM adjustment in {score:?} stays at 1000: a writer that held CAP_SYS_RESOURCE set \\
\t\t\t 1000 as its minimum, and this process does not hold CAP_SYS_RESOURCE, so a child \\
\t\t\t reading 1000 would not show that its spawn set it; run the test where the process \\
\t\t\t starts below 1000 or holds CAP_SYS_RESOURCE"
\t\t),
\t\tErr(err) => panic!("reading {score:?}: {err}"),
\t}
"""
G_MATCH = """\tmatch lowered_score(read, write) {
\t\tOk(Some(baseline)) => Some(baseline),
\t\tOk(None) | Err(_) => None,
\t}
"""


def edit(path, pairs):
    text = open(path, encoding="utf-8").read()
    for old, new, count in pairs:
        got = text.count(old)
        if got != count:
            sys.exit(f"{path}: {count} expected, {got} found: {old[:80]!r}")
        text = text.replace(old, new)
    open(path, "w", encoding="utf-8").write(text)


def guard_let(indent, path):
    return (f"{indent}let before = {path}::below_tool_score();\n",
            f"{indent}let Some(before) = {path}::below_tool_score() else {{\n{indent}\treturn;\n{indent}}};\n")


def guard_stmt(indent, path):
    return (f"{indent}{path}::below_tool_score();\n",
            f"{indent}if {path}::below_tool_score().is_none() {{\n{indent}\treturn;\n{indent}}}\n")


which = sys.argv[1]
if which == "pb":
    edit(SHELL_TESTS, [(REAL_CLOSURES, PLANT_READ + PLANT_WRITE, 1)])
    edit(HOST, [(B_HOST_IO, B_HOST_PLANT, 1)])
elif which == "ph":
    edit(OOM, [(H_REAL_CLOSURES, PLANT_READ + "\t// Only the read after the write says whether the write took.\n" + PLANT_WRITE, 1)])
elif which == "mguard":
    edit(OOM, [("pub fn below_tool_score() -> String {\n", "pub fn below_tool_score() -> Option<String> {\n", 1),
               (H_MATCH, G_MATCH, 1)])
    shell = "crate::testkit::oom"
    edit(SHELL_TESTS, [(*guard_let("\t", shell), 1), (*guard_stmt("\t", shell), 1)])
    ext = "omp_shell::testkit::oom"
    edit(HOST, [(*guard_let("\t\t", ext), 2), (*guard_stmt("\t\t", ext), 2)])
    edit("crates/builtins/src/locale/tests.rs", [(*guard_let("\t", ext), 1)])
    edit("crates/builtins/src/rg.rs", [(*guard_let("\t\t", ext), 1)])
    edit("crates/builtins/src/sed.rs", [(*guard_let("\t\t", ext), 1)])
    edit("crates/builtins/src/watchexec/tests.rs", [(*guard_let("\t", ext), 1)])
elif which == "mprod":
    edit(HOST, [("\t\t\tlibc::syscall(libc::SYS_write, fd, VALUE.as_ptr(), VALUE.len());\n", "\t\t\tlet _ = VALUE;\n", 1)])
else:
    sys.exit(f"unknown edit {which}")
