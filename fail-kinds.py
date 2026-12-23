#!/usr/bin/env python3
"""Usage: fail-kinds.py <bun test log>

Prints, separated by ';', how each failing test of the log failed, in log order:
  expect                     an expect() matcher failed
  expect-input               an expect() matcher refused its received value (its source line is an expect call)
  timeout                    the test or one of its hooks ran past its bound ("timed out" after its (fail) line)
  thrown:<Type>@<frame>      an error of <Type> was thrown; <frame> is its top stack frame, path from packages/
  unknown                    none of these could be read from the log
run-controls.sh records it beside the row's result, so a reader can tell a control that fails at its assertion from
one that fails by an error or a timeout.
"""
import re
import sys

HEADER = re.compile(r"^(error|[A-Za-z_$][\w$]*(?:Error|Exception)): ")
FRAME = re.compile(r"^\s+at (?:.*?\()?(/[^)\s]+?:\d+):\d+\)?$")
TIMEOUT = re.compile(r"^\s*\^ (this test timed out after|a beforeEach/afterEach hook timed out)")
CARET = re.compile(r"^\s*\^\s*$")
EXPECT_LINE = re.compile(r"^\s*\d+ \| .*\bexpect\(.*\)\.(?:not\.)?(?:to|resolves|rejects)")


def frame(path: str) -> str:
    return path.split("/packages/", 1)[-1]


def kind(lines: list[str], start: int, index: int) -> str:
    if any(TIMEOUT.match(line) for line in lines[index + 1 : index + 4]):
        return "timeout"
    headers = [at for at in range(start, index) if HEADER.match(lines[at])]
    if not headers:
        return "unknown"
    # An expect failure prints its received value after its own header, and that value can be an error with a header
    # and frames of its own, so an expect header anywhere in the test's block decides.
    if any(lines[at].startswith("error: expect(") for at in headers):
        return "expect"
    header = headers[-1]
    if header >= 2 and CARET.match(lines[header - 1]) and EXPECT_LINE.match(lines[header - 2]):
        return "expect-input"
    name = HEADER.match(lines[header]).group(1)
    thrown = "Error" if name == "error" else name
    top = next((m.group(1) for m in map(FRAME.match, lines[header + 1 : index]) if m), "")
    return f"thrown:{thrown}@{frame(top)}" if top else f"thrown:{thrown}"


def kinds(lines: list[str]) -> list[str]:
    found = []
    start = 0
    for index, line in enumerate(lines):
        if line.startswith("(fail) "):
            found.append(kind(lines, start, index))
            start = index + 1
    return found


if __name__ == "__main__":
    with open(sys.argv[1], errors="replace") as log:
        print(";".join(kinds(log.read().splitlines())))
