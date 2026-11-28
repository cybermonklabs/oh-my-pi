#!/usr/bin/env python3
r"""Writes `UNPAIRED_LOWER` of src/grep.rs: the characters whose upper case
lowers to another character, which GNU grep 3.11 in a UTF-8 locale matches
with that upper case (`ſ` with `S`, which lowers to `s`). A range read
without case holds such a character where it holds its upper case.

Usage:
  python3 tools/gen-grep-case.py UnicodeData.txt
      prints the table; it replaces the one in src/grep.rs.

UnicodeData.txt is from https://www.unicode.org/Public/16.0.0/ucd/, the
version of glibc 2.41's case mappings.

GNU grep 3.11 leaves out nine such letters, the Cyrillic ones of
U+1C80..U+1C88: each of them matches its upper case, but its upper case does
not match it (`printf 'ᲀ\n' | grep -ic 'в'` counts 0).
"""

import sys

# Unpaired lower-case letters GNU grep 3.11 does not match from their upper
# case, as measured.
NOT_FROM_UPPER = range(0x1C80, 0x1C89)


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


def table(name, doc, kind, entries, per_line):
    lines = [f"/// {line}" if line else "///" for line in doc]
    lines.append(f"const {name}: [{kind}; {len(entries)}] = [")
    for start in range(0, len(entries), per_line):
        lines.append("\t" + " ".join(entry + "," for entry in entries[start : start + per_line]))
    lines.append("];")
    return "\n".join(lines)


def main(argv):
    if len(argv) != 1:
        sys.exit(__doc__)
    upper, lower = mappings(argv[0])
    print(
        table(
            "UNPAIRED_LOWER",
            [
                "The characters whose upper case ([`upper`]) lowers to another one and",
                "that GNU grep matches with that upper case: `ſ` (`S` lowers to `s`),",
                "`ı`, `ς`, `µ`, the title-case digraphs (`ǅ`) and the like. A range read",
                "without case holds each where it holds its upper case",
                "([`upper_case_range`]): `[a-\\351]` holds `ı` and `ſ`. GNU grep 3.11",
                "leaves out nine such letters, the Cyrillic ones from U+1C80 to U+1C88:",
                "`ᲀ` matches `В` and `в`, but neither of them matches `ᲀ`.",
                "Written by `tools/gen-grep-case.py` from Unicode 16.0's `UnicodeData.txt`.",
            ],
            "char",
            [f"'\\u{{{code:x}}}'" for code in unpaired(upper, lower)],
            8,
        )
    )


if __name__ == "__main__":
    main(sys.argv[1:])
