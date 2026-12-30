import { describe, expect, it } from "bun:test";
import * as fs from "node:fs";
import * as path from "node:path";
import { TempDir } from "@oh-my-pi/pi-utils";
import { CENSUS_FILE, CensusUnknownError, lineDiff, takeCensus } from "../../../scripts/test-temp-census";

// scripts/test-temp-census.ts writes scripts/test-temp-census.txt, the census of what the tests and the product
// source name under the system's temporary directory or the home directory. The first case holds the committed
// file to the census of this tree. The others run the script on small git trees of their own: it must count what
// a test file adds, and fail rather than write a census when oxlint read nothing or could not parse a file.
const script = path.join(import.meta.dir, "../../../scripts/test-temp-census.ts");

function runScript(args: string[]): { exitCode: number; stderr: string } {
	const result = Bun.spawnSync([process.execPath, script, ...args], { stdout: "pipe", stderr: "pipe" });
	return { exitCode: result.exitCode, stderr: result.stderr.toString() };
}

function git(root: string, ...args: string[]): void {
	const result = Bun.spawnSync(["git", ...args], { cwd: root, stdout: "pipe", stderr: "pipe" });
	if (result.exitCode !== 0) throw new Error(`git ${args.join(" ")} failed: ${result.stderr.toString()}`);
}

/** Writes `files` (path from `root`, and text) in `root` and adds them to its git index. */
function addFiles(root: string, files: Record<string, string>): void {
	for (const [file, text] of Object.entries(files)) {
		fs.mkdirSync(path.dirname(path.join(root, file)), { recursive: true });
		fs.writeFileSync(path.join(root, file), text);
	}
	git(root, "add", "-A");
}

describe("test-temp census", () => {
	it("scripts/test-temp-census.txt is the census of this tree", () => {
		expect(runScript([])).toEqual({ exitCode: 0, stderr: "" });
	}, 300_000);

	it("counts each site of every test file it is given, and changes when a test file adds one", () => {
		using dir = TempDir.createSync("@omp-census-");
		const root = dir.path();
		git(root, "init", "-q");
		addFiles(root, {
			// An .eslintignore entry and an eslint-disable comment hide nothing from the census.
			".eslintignore": "packages/demo/test/a.test.ts\n",
			"packages/demo/test/a.test.ts": [
				'const planted = "/tmp/planted";',
				"// eslint-disable-next-line no-unused-vars",
				'const hidden = "/tmp/hidden";',
				"",
			].join("\n"),
			"packages/demo/src/b.ts": 'import * as os from "node:os";\nexport const where = os.tmpdir();\n',
		});
		const before = takeCensus(root);
		expect(before).toContain("\nfiles read: 1\nsites: 2 in 1 files\n");
		expect(before).toContain("\npackages/demo/test/a.test.ts  literal-temp=2\n");
		expect(before).toContain("\npackages/demo/src/b.ts  bare-temp=1\n");

		addFiles(root, { "packages/demo/test/c.test.ts": 'const added = "/tmp/added";\n' });
		const diff = lineDiff(before, takeCensus(root));
		expect(diff).toContain("\n-files read: 1\n-sites: 2 in 1 files\n+files read: 2\n+sites: 3 in 2 files\n");
		expect(diff).toContain("\n+packages/demo/test/c.test.ts  literal-temp=1");
	}, 60_000);

	it("reads all of an oxlint report larger than a pipe holds", () => {
		using dir = TempDir.createSync("@omp-census-");
		const root = dir.path();
		git(root, "init", "-q");
		// 6000 sites make a report of about 1.3 MB; written to a pipe, bun's oxlint run loses all past ~210 KB.
		const sites = Array.from({ length: 6000 }, (_, index) => `export const s${index} = "/tmp/site-${index}";`);
		addFiles(root, {
			"packages/demo/test/many.test.ts": `${sites.join("\n")}\n`,
			"packages/demo/src/b.ts": "export const b = 1;\n",
		});
		expect(takeCensus(root)).toContain("\nfiles read: 1\nsites: 6000 in 1 files\n");
	}, 60_000);

	it("reports UNKNOWN and writes nothing when oxlint read no file", () => {
		using dir = TempDir.createSync("@omp-census-");
		const root = dir.path();
		git(root, "init", "-q");
		addFiles(root, { "scripts/README.md": "no test, bench or source file here\n" });

		const written = runScript(["--root", root, "--write"]);
		expect({ exitCode: written.exitCode, wrote: fs.existsSync(path.join(root, CENSUS_FILE)) }).toEqual({
			exitCode: 2,
			wrote: false,
		});
		expect(written.stderr).toContain("UNKNOWN: oxlint read 0 files");
		const checked = runScript(["--root", root]);
		expect(checked.exitCode).toBe(2);
		expect(checked.stderr).toContain("UNKNOWN: oxlint read 0 files");
	}, 60_000);

	it("reports UNKNOWN when oxlint cannot parse a file it was given", () => {
		using dir = TempDir.createSync("@omp-census-");
		const root = dir.path();
		git(root, "init", "-q");
		addFiles(root, {
			"packages/demo/test/broken.test.ts": 'const broken = "/tmp/broken" +;\n',
			"packages/demo/src/b.ts": "export const b = 1;\n",
		});
		let error: unknown;
		try {
			takeCensus(root);
		} catch (caught) {
			error = caught;
		}
		expect(error).toBeInstanceOf(CensusUnknownError);
		expect(String(error)).toContain("\npackages/demo/test/broken.test.ts: ");
	}, 60_000);

	it("reports UNKNOWN when oxlint cannot be started", () => {
		using dir = TempDir.createSync("@omp-census-");
		const root = dir.path();
		git(root, "init", "-q");
		addFiles(root, { "packages/demo/test/a.test.ts": 'const a = "/tmp/a";\n' });
		const missing = path.join(root, "no-such-oxlint");
		let error: unknown;
		try {
			takeCensus(root, [missing]);
		} catch (caught) {
			error = caught;
		}
		expect(error).toBeInstanceOf(CensusUnknownError);
		expect(String(error)).toContain(`UNKNOWN: ${missing} could not be started: `);
	}, 60_000);

	it("exits 2 (UNKNOWN), not 1 (stale), when a program it runs cannot be started", () => {
		using dir = TempDir.createSync("@omp-census-");
		// git cannot start in a directory that does not exist.
		const checked = runScript(["--root", path.join(dir.path(), "gone")]);
		expect(checked.exitCode).toBe(2);
		expect(checked.stderr).toContain("UNKNOWN: git could not be started: ");
	}, 60_000);
});
