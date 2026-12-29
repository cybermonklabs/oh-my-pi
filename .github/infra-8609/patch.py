"""Makes entry-index-lists.test.ts print what it measured. Usage: patch.py <test file> <release|keep>

release: the test as it is; its bounds still decide. keep: the indexes stay held between the two counts, with the same
collections, so a difference can only come from something else in the process.
"""
import sys

path, mode = sys.argv[1:3]
text = open(path).read()


def put(old, new):
    global text
    assert text.count(old) == 1, (text.count(old), old)
    text = text.replace(old, new)


put(
    "	await collectGarbage();\n	return heapStats().heapSize;\n",
    "	await collectGarbage();\n	lastStats = heapStats();\n	return lastStats.heapSize;\n",
)
put("async function settledBytes()", "let lastStats: ReturnType<typeof heapStats> | undefined;\nasync function settledBytes()")
put(
    "		const holding = await settledBytes();\n		held.indexes = undefined;\n		expect(await collected(indexes)).toBe(true);\n		const released = await settledBytes();\n",
    "		const holding = await settledBytes();\n		const before = lastStats!;\n"
    + (
        "		held.indexes = undefined;\n		expect(await collected(indexes)).toBe(true);\n"
        if mode == "release"
        else "		await collectGarbage(1);\n		expect(indexes.every(ref => ref.deref() !== undefined)).toBe(true);\n"
    )
    + "		const released = await settledBytes();\n"
    "		const after = lastStats!;\n"
    "		const gone = Object.entries(before.objectTypeCounts)\n"
    "			.map(([type, count]) => [type, count - (after.objectTypeCounts[type] ?? 0)] as const)\n"
    "			.filter(([, count]) => Math.abs(count) > 20)\n"
    "			.sort((a, b) => Math.abs(b[1]) - Math.abs(a[1]))\n"
    "			.slice(0, 14);\n"
    "		const later = [await settledBytes(), await settledBytes()];\n"
    "		console.log(\n"
    "			`ENTRY_INDEX ${JSON.stringify({\n"
    "				control: (withCopy - withoutCopy) / LONG,\n"
    "				perEntry: (holding - released) / LONG,\n"
    "				counts: [withCopy, withoutCopy, holding, released, ...later],\n"
    "				globals: [before.globalObjectCount, after.globalObjectCount],\n"
    "				objects: [before.objectCount, after.objectCount],\n"
    "				extra: [before.extraMemorySize, after.extraMemorySize],\n"
    "				gone,\n"
    "			})}`,\n"
    "		);\n",
)
open(path, "w").write(text)
