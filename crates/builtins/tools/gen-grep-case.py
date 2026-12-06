#!/usr/bin/env python3
r"""Writes the case tables of src/grep.rs: `UPPER_RUNS`, `LOWER_RUNS` and
`UNPAIRED_LOWER`. They give `grep -i` in a UTF-8 locale the upper and lower
case of each character that glibc 2.41 gives there (Unicode 16.0's simple
case mappings), and the lower-case letters GNU grep 3.11 matches from an
upper case that does not lower to them.

Usage:
  python3 tools/gen-grep-case.py UnicodeData.txt
      prints the three tables; they replace the ones in src/grep.rs.
  python3 tools/gen-grep-case.py --pairs UnicodeData.txt CaseFolding.txt
      prints the candidate pairs to check against GNU grep, one per line:
      `<pattern>\t<line>\t<expected>`, two hex code points and whether
      `printf '<line>\n' | LC_ALL=C.UTF-8 grep -ic '<pattern>'` counts 1.

Both files are from https://www.unicode.org/Public/16.0.0/ucd/.

grep -i matches a pattern character with itself, with its upper case U, with
the lower case of U where U is the upper case of that one too, and with each
unpaired lower-case letter (one whose upper case lowers to another letter)
whose upper case is U, except the nine of U+1C80..U+1C88: GNU grep 3.11
matches each of those with its upper case and that one's lower case, but
matches neither of them with it (`printf 'ᲀ\n' | grep -ic 'в'` counts 0).
A candidate pair is two characters that the simple mappings or the simple
case folding join, directly or through others (`k`, `K` and the Kelvin sign).
"""

import sys
from collections import defaultdict

# Unpaired lower-case letters GNU grep 3.11 does not match from their upper
# case, as measured over every candidate pair.
NOT_FROM_UPPER = range(0x1C80, 0x1C89)
ENTRIES_PER_LINE = 4
RUN_TYPE = "(u32, u32, u32, i32)"


def mappings(unicode_data):
    """The simple upper-case and lower-case mappings: {code: code}."""
    upper, lower = {}, {}
    with open(unicode_data, encoding="utf-8") as rows:
        for row in rows:
            fields = row.split(";")
            code = int(fields[0], 16)
            if fields[12]:
                upper[code] = int(fields[12], 16)
            if fields[13]:
                lower[code] = int(fields[13], 16)
    return upper, lower


def unpaired(upper, lower):
    """The unpaired lower-case letters grep matches from their upper case."""
    return sorted(
        code for code, up in upper.items() if lower.get(up, up) != code and code not in NOT_FROM_UPPER
    )


def matched(upper, lower, letters, pattern):
    """The characters `grep -i` matches with `pattern`, as src/grep.rs's
    `counterparts` gives them, and `pattern` itself."""
    up = upper.get(pattern, pattern)
    low = lower.get(up, up)
    found = {pattern, up} | {code for code in letters if upper[code] == up}
    if upper.get(low, low) == up:
        found.add(low)
    return found


def runs(mapping):
    """`mapping` as runs (first, last, step, delta): each of first,
    first + step, ... last maps to itself plus delta, and no other code
    point in first..=last has a mapping."""
    found = []
    for code in sorted(mapping):
        delta = mapping[code] - code
        if found:
            first, last, step, run_delta = found[-1]
            gap = code - last
            if run_delta == delta and (gap == step or (first == last and gap in (1, 2))):
                found[-1] = (first, code, gap, delta)
                continue
        found.append((code, code, 1, delta))
    return found


def check(upper, lower):
    # grep.rs takes the upper case of a character as the upper case of its
    # own upper case too.
    for code, up in upper.items():
        assert upper.get(up, up) == up, f"{code:04X}: the upper case {up:04X} has an upper case"
    # The runs give back each mapping, and nothing else.
    for table in (upper, lower):
        for first, last, step, delta in runs(table):
            for code in range(first, last + 1):
                assert (code in table) == ((code - first) % step == 0)
                assert code not in table or table[code] == code + delta


def format_run(run):
    return f"(0x{run[0]:x}, 0x{run[1]:x}, {run[2]}, {run[3]})"


def table(name, doc, kind, entries):
    lines = [f"/// {line}" if line else "///" for line in doc]
    lines.append(f"static {name}: [{kind}; {len(entries)}] = [")
    for start in range(0, len(entries), ENTRIES_PER_LINE):
        lines.append("\t" + " ".join(entry + "," for entry in entries[start : start + ENTRIES_PER_LINE]))
    lines.append("];")
    return "\n".join(lines)


def tables(upper, lower):
    check(upper, lower)
    written = "Written by `tools/gen-grep-case.py` from Unicode 16.0's `UnicodeData.txt`."
    print(
        table(
            "UPPER_RUNS",
            [
                "Unicode 16.0's simple upper-case mappings, the upper cases glibc 2.41",
                "gives in a UTF-8 locale: each run `(first, last, step, delta)` maps",
                "`first`, `first + step`, … `last` to itself plus `delta`, and holds no",
                "other character that has an upper case.",
                written,
            ],
            RUN_TYPE,
            [format_run(r) for r in runs(upper)],
        )
    )
    print()
    print(
        table(
            "LOWER_RUNS",
            [
                "Unicode 16.0's simple lower-case mappings, the lower cases glibc 2.41",
                "gives in a UTF-8 locale, in runs as [`UPPER_RUNS`].",
                written,
            ],
            RUN_TYPE,
            [format_run(r) for r in runs(lower)],
        )
    )
    print()
    print(
        table(
            "UNPAIRED_LOWER",
            [
                "The characters whose upper case ([`upper`]) lowers to another one and",
                "that GNU grep matches with that upper case, each beside it: `ſ` (`S`",
                "lowers to `s`), `ς`, `µ`, `ı`, the title-case digraphs (`ǅ`) and the",
                "like. GNU grep 3.11 leaves out nine such letters, the Cyrillic ones",
                "from U+1C80 to U+1C88: `ᲀ` matches `В` and `в`, but neither of them",
                "matches `ᲀ`.",
                written,
            ],
            "(char, char)",
            [f"('\\u{{{code:x}}}', '\\u{{{upper[code]:x}}}')" for code in unpaired(upper, lower)],
        )
    )


def folding(case_folding):
    """The simple case folding (statuses C, S and T): {code: [code]}."""
    fold = {}
    with open(case_folding, encoding="utf-8") as rows:
        for row in rows:
            fields = [field.strip() for field in row.split("#")[0].split(";")]
            if len(fields) >= 3 and fields[1] in ("C", "S", "T"):
                fold.setdefault(int(fields[0], 16), []).append(int(fields[2], 16))
    return fold


def pairs(upper, lower, fold):
    joined = defaultdict(set)
    edges = list(upper.items()) + list(lower.items())
    edges += [(code, to) for code, targets in fold.items() for to in targets]
    for a, b in edges:
        joined[a].add(b)
        joined[b].add(a)
    letters = unpaired(upper, lower)
    seen = set()
    for start in sorted(joined):
        if start in seen:
            continue
        group, todo = set(), [start]
        while todo:
            code = todo.pop()
            if code not in group:
                group.add(code)
                todo.extend(joined[code])
        seen |= group
        for pattern in sorted(group):
            found = matched(upper, lower, letters, pattern)
            for line in sorted(group):
                if pattern != line:
                    print(f"{pattern:04X}\t{line:04X}\t{int(line in found)}")


def main(argv):
    if argv[:1] == ["--pairs"] and len(argv) == 3:
        upper, lower = mappings(argv[1])
        pairs(upper, lower, folding(argv[2]))
    elif len(argv) == 1:
        tables(*mappings(argv[0]))
    else:
        sys.exit(__doc__)


if __name__ == "__main__":
    main(sys.argv[1:])
