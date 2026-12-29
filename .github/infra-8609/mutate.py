"""Makes one index keep a slot per entry, so the test must fail. MUTATE=tool-facts or cold-marks; run in the tree's root."""
import os

S = "packages/coding-agent/src/session/"
path = S + {"tool-facts": "exit-diagnostics.ts", "cold-marks": "cold-mark-changes.ts"}[os.environ["MUTATE"]]
text = open(path).read()
for old, new in (
    ("	#notedCount = 0;\n", "	#notedCount = 0;\n	readonly #own: SessionEntry[] = [];\n"),
    ("		this.#notedCount = position + 1;\n", "		this.#notedCount = position + 1;\n		this.#own[position] = ENTRY;\n"),
):
    assert text.count(old) == 1, (path, old, text.count(old))
    text = text.replace(old, new)
text = text.replace("ENTRY;\n", ("entry" if "exit-" in path else "_entry") + ";\n")
open(path, "w").write(text)
