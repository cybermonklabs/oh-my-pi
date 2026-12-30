"""How the known-unchecked list (.github/sami/known-unchecked.txt) reads. One definition for both of
its readers: .github/sami-checks/sc.py and .github/platform-checks/pc.py load this file by path,
beside their own, as they load nextest_outcomes.py.

A test is UNCHECKED on a leg when it ran there, checked nothing and said so: its own thread's panic
payload's first line starts `UNKNOWN:` (nextest_outcomes.unchecked_payload). That is neither a pass
nor a failure. The list names each test that is UNCHECKED on a leg for a reason the leg cannot
change (it runs as the wrong user, the kernel lacks what the test needs), and the readers apply
one rule:
- an UNCHECKED test the list names for its leg is reported with the list's reason;
- an UNCHECKED test the list does not name fails the gate: its unit reads UNKNOWN, naming it;
- a listed test that passed on its leg is reported as stale (the entry is to be removed);
- a list that cannot be read stops the reader, which names the list (Unreadable).
"""

import os

# The fields of an entry, in order, one tab between each.
FIELDS = ("row", "user", "unit", "test", "reason")


class Unreadable(Exception):
    """The list cannot be read: its message names the list and says why."""


def read(path, any_unit_rows=()):
    """{(row, user, unit, test): reason} of the list at PATH. A unit of `*` names the test in any unit
    of its row, and only on a row of ANY_UNIT_ROWS (the rows whose units are shards). Raises
    Unreadable, naming PATH, when PATH is not a regular file (missing, a directory, or a symbolic
    link, which could name a file of another tree), when it cannot be read as UTF-8, when a line
    that is not blank or a `#` comment is not five tab-separated fields with no field empty or
    padded, when a unit of `*` is on another row, or when two lines name one test of one leg. A
    file with no entry reads as an empty list: every UNCHECKED test then fails the gate."""
    if os.path.islink(path):
        raise Unreadable(f"the known-unchecked list {path} is a symbolic link, so it was not read")
    if not os.path.isfile(path):
        raise Unreadable(f"the known-unchecked list {path} is not a file, so no UNCHECKED test could be read as listed")
    try:
        with open(path, encoding="utf-8") as f:
            text = f.read()
    except (OSError, UnicodeDecodeError) as e:
        raise Unreadable(f"the known-unchecked list {path} could not be read ({e})") from e
    out = {}
    for n, line in enumerate(text.splitlines(), 1):
        if not line.strip() or line.startswith("#"):
            continue
        f = line.split("\t")
        if len(f) != len(FIELDS) or any(not x or x != x.strip() for x in f):
            raise Unreadable(f"the known-unchecked list {path}, line {n}: not {len(FIELDS)} tab-separated fields "
                             f"({', '.join(FIELDS)}), each with no space around it: {line!r}")
        if f[2] == "*" and f[0] not in any_unit_rows:
            raise Unreadable(f"the known-unchecked list {path}, line {n}: unit `*` only on the rows "
                             f"{', '.join(any_unit_rows) or '(none for this reader)'}: {line!r}")
        key = tuple(f[:4])
        if key in out:
            raise Unreadable(f"the known-unchecked list {path}, line {n}: a second entry for {' '.join(key)}")
        out[key] = f[4]
    return out


def reason(known, row, user, unit, test):
    """The list's reason for TEST being UNCHECKED on this leg: its entry for the unit, else its
    entry for any unit of the row (`*`). None when the list does not name it there."""
    why = known.get((row, user, unit, test))
    return why if why is not None else known.get((row, user, "*", test))


def load(path):
    """This module, loaded from `path` by a consumer that cannot import it by name."""
    import importlib.util

    spec = importlib.util.spec_from_file_location("known_unchecked", path)
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)
    return module
