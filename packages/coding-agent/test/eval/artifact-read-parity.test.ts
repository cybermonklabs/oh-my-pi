import { expect, it, spyOn } from "bun:test";
import * as fs from "node:fs/promises";
import * as path from "node:path";
import { $which, TempDir } from "@oh-my-pi/pi-utils";
import { createHelpers } from "../../src/eval/js/shared/helpers";
import { ArtifactProtocolHandler } from "../../src/internal-urls/artifact-protocol";
import { parseInternalUrl } from "../../src/internal-urls/parse";

const cases = [
	{ id: "7", names: ["7.Alpha.jsonl.gz", "7.json", "7.zzz.log"], expected: "7.zzz.log" },
	{ id: "7", names: ["7.Alpha.jsonl.gz", "7.json"], expected: "7.json" },
	{ id: "7", names: ["7.Alpha.jsonl.gz", "7.Beta.json", "70.zzz.log"], expected: null },
	{ id: "007", names: ["7.zzz.log", "007.json", "007.zzz.log"], expected: "007.zzz.log" },
	{ id: "7", names: ["٧.zzz.log", "7.zzz.log\n", "7.zzz.log.bak", "7.zzz.log"], expected: "7.zzz.log" },
	{ id: "7", names: ["7.zzz.log\n"], expected: null },
	{ id: "7", names: ["7.line\u2028break.log", "7.json"], expected: "7.json" },
	{ id: "٧", names: ["٧.zzz.log", "٧.json"], expected: null, invalid: true },
	{ id: "7\n", names: ["7\n.json"], expected: null, invalid: true },
];

const pythonProbe = `
import json, os, pathlib, sys

reads = []
real_listdir = os.listdir
prelude = pathlib.Path(sys.argv[1])
namespace = {
    "__omp_emit_status": lambda op, **fields: reads.append(pathlib.Path(fields["path"]).name) if op == "read" else None,
    "__omp_emit_image": lambda *args: None,
}
exec(compile(prelude.read_bytes(), str(prelude), "exec"), namespace)
namespace["_bridge_call"] = lambda *args: {"text": None}
answers = []
for row in json.loads(sys.argv[2]):
    root, names = row["root"], row["names"]
    os.environ["PI_EVAL_LOCAL_ROOTS"] = json.dumps({"artifact": root})
    os.listdir = lambda directory: names if os.fspath(directory) == root else real_listdir(directory)
    reads.clear()
    try:
        content = namespace["read"]("artifact://" + row["id"])
        answers.append({"basename": reads[0] if reads else None, "content": content})
    except (OSError, UnicodeError) as error:
        answers.append({"error": str(error)})
print(json.dumps(answers))
`;

it("uses the same ordered artifact filenames in the host, JavaScript and Python readers", async () => {
	using dir = TempDir.createSync("@omp-artifact-reader-parity-");
	const rows = cases.map((row, index) => ({ ...row, root: dir.join(String(index)) }));
	for (const row of rows) {
		for (const name of row.names) {
			// Windows disallows newline in a real filename. The synthetic listing still checks its rejection.
			if (process.platform === "win32" && name.includes("\n")) continue;
			const content = `bytes for ${name}`;
			await Bun.write(path.join(row.root, name), name.endsWith(".gz") ? Bun.gzipSync(content) : content);
		}
	}
	const expected = rows.map(row => ({
		basename: row.expected,
		content: row.expected === null ? null : `bytes for ${row.expected}`,
	}));
	const listings = new Map(rows.map(row => [row.root, row.names]));
	const readdir = fs.readdir.bind(fs);
	const listing = async (directory: Parameters<typeof fs.readdir>[0]) =>
		listings.get(directory.toString()) ?? readdir(directory);
	const spy = spyOn(fs, "readdir").mockImplementation(listing as typeof fs.readdir);
	const host: typeof expected = [];
	const js: typeof expected = [];
	try {
		const handler = new ArtifactProtocolHandler();
		for (const row of rows) {
			const rawUrl = `artifact://${row.id}`;
			const url = parseInternalUrl(rawUrl);
			const context = { localProtocolOptions: { getArtifactsDir: () => row.root } };
			let basename: string | null = null;
			const helpers = createHelpers({
				cwd: () => row.root,
				env: new Map(),
				localRoots: () => ({ artifact: row.root }),
				emitStatus(event) {
					if (event.op === "read" && typeof event.path === "string") basename = path.basename(event.path);
				},
			});
			if (row.invalid) {
				await expect(handler.locate(url, context)).rejects.toThrow(/ID must be numeric/);
				expect(helpers.hasRoot(rawUrl)).toBe(false);
				host.push({ basename: null, content: null });
				js.push({ basename: null, content: null });
				continue;
			}
			const located = await handler.locate(url, context);
			const resource = located && (await handler.resolve(url, context));
			host.push({ basename: located ? path.basename(located) : null, content: resource ? resource.content : null });
			const content = await helpers.read(rawUrl).catch(error => `read error: ${error}`);
			js.push({ basename, content: content ?? null });
		}
	} finally {
		spy.mockRestore();
	}

	const python = Bun.env.PYTHON ?? ($which("python3") ? "python3" : "python");
	const prelude = path.resolve(import.meta.dir, "../../src/eval/py/prelude.py");
	const child = Bun.spawnSync([python, "-c", pythonProbe, prelude, JSON.stringify(rows)]);
	expect(child.stderr.toString()).toBe("");
	expect(child.exitCode).toBe(0);
	expect({ host, js, python: JSON.parse(child.stdout.toString()) }).toEqual({
		host: expected,
		js: expected,
		python: expected,
	});
});
