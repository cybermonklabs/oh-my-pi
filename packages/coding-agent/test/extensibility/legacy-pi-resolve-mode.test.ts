import { afterEach, describe, expect, it } from "bun:test";
import * as path from "node:path";
import { TempDir } from "@oh-my-pi/pi-utils";

const COMPAT_PATH = path.join(import.meta.dir, "../../src/extensibility/plugins/legacy-pi-compat.ts");
const CHILD_PATH = path.join(import.meta.dir, "../fixtures/legacy-pi-resolve-mode/child.ts");
const PACKAGE_DIR = path.join(import.meta.dir, "../..");

/**
 * Each alias maps `import` and `require` to a file that names its branch. `owner.cjs` requires both aliases by
 * computed names, which the loader leaves as written, and keeps literal requires that never run so that the walk
 * adds each require target to the load's graph: a request resolved in the wrong mode then gets a graph key, not
 * Bun's own fallback.
 */
const FILES: Record<string, string> = {
	"package.json": JSON.stringify({
		name: "resolve-mode",
		type: "commonjs",
		imports: {
			"#cond.js": { import: "./cond-import.cjs", require: "./cond-require.cjs" },
			"#inner.js": { import: "./inner-import.cjs", require: "./inner-require.cjs" },
		},
	}),
	"cond-import.cjs": 'module.exports = { from: "cond-import" };\n',
	"cond-require.cjs": 'module.exports = { from: "cond-require" };\n',
	"inner-import.cjs": 'module.exports = { from: "inner-import" };\n',
	"inner-require.cjs": 'module.exports = { from: "inner-require" };\n',
	"owner.cjs": [
		'const cond = ["#cond", "js"].join(".");',
		'const inner = ["#inner", "js"].join(".");',
		"exports.requireCond = () => require(cond).from;",
		"exports.requireInner = () => require(inner).from;",
		'exports.discover = () => [require("#cond.js"), require("#inner.js")];',
		"",
	].join("\n"),
	"late.mjs": 'import cond from "#cond.js";\nexport const late = cond.from;\n',
	"entry.mjs": [
		'import cond from "#cond.js";',
		'import inner from "#inner.js";',
		'import owner from "./owner.cjs";',
		"export const imported = [cond.from, inner.from];",
		"export const owned = owner;",
		'export const lazy = () => import("./late.mjs");',
		"",
	].join("\n"),
};

interface Outcome {
	imported: string[];
	late: string;
	inner: string;
	outer: string;
}

/** One child: `Bun.plugin()` hooks are process-global, so each run is a fresh process of the Bun running the test. */
async function runChild(mode: "native" | "loader", dir: string): Promise<Outcome> {
	const proc = Bun.spawn([process.execPath, CHILD_PATH, mode, dir, COMPAT_PATH], {
		cwd: PACKAGE_DIR,
		stdout: "pipe",
		stderr: "pipe",
	});
	const [out, err, exitCode] = await Promise.all([
		new Response(proc.stdout).text(),
		new Response(proc.stderr).text(),
		proc.exited,
	]);
	const line = out.split("\n").find(entry => entry.startsWith("OK "));
	if (!line) throw new Error(`${mode} child exited ${exitCode} with no outcome:\n${out}\n${err.slice(0, 2000)}`);
	return JSON.parse(line.slice("OK ".length));
}

describe("legacy-pi resolve mode", () => {
	let tempDir: TempDir | undefined;

	afterEach(async () => {
		await tempDir?.remove();
		tempDir = undefined;
	});

	it("keeps each request's own resolution mode when a user hook resolves during an owned require", async () => {
		// The hook runs during the outer owned require, before Bun resolves it: a keyed import that host code reaches
		// first, then a nested owned require. A loader that carries the mode outside the request resolves the keyed
		// import as a require, or the outer require as an import.
		tempDir = TempDir.createSync("@pi-legacy-resolve-mode-");
		for (const [name, text] of Object.entries(FILES)) await Bun.write(tempDir.join(name), text);
		const native = await runChild("native", tempDir.path());
		expect(native).toEqual({
			imported: ["cond-import", "inner-import"],
			late: "cond-import",
			inner: "inner-require",
			outer: "cond-require",
		});
		expect(await runChild("loader", tempDir.path())).toEqual(native);
	}, 120_000);
});
