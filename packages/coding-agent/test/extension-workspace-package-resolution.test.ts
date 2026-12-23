import { afterEach, expect, mock, spyOn, test } from "bun:test";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import * as url from "node:url";
import { loadLegacyPiModule } from "@oh-my-pi/pi-coding-agent/extensibility/plugins/legacy-pi-compat";
import { isRecord, removeWithRetries } from "@oh-my-pi/pi-utils";
import { loadRank } from "./fixtures/legacy-pi-seam-native-twin";

const tempRoots: string[] = [];

afterEach(async () => {
	mock.restore();
	for (const root of tempRoots.splice(0)) {
		await removeWithRetries(root);
	}
});

async function writeJson(filePath: string, value: unknown): Promise<void> {
	await Bun.write(filePath, `${JSON.stringify(value)}\n`);
}

/**
 * Regression: an extension inside an installed git-dep monorepo (full
 * workspace tree, no node_modules links for `workspace:*` siblings) must
 * resolve bare imports of workspace members through the workspace root's
 * `workspaces` globs, honoring the member's exports conditions.
 */
test("bare workspace-member imports resolve through the workspace root manifest", async () => {
	const root = await fs.mkdtemp(path.join(os.tmpdir(), "omp-workspace-resolve-"));
	tempRoots.push(root);
	const repoRoot = path.join(root, "plugins", "node_modules", "monorepo-plugin");
	const importer = path.join(repoRoot, "packages", "extension", "extensions", "entry.ts");
	const memberRoot = path.join(repoRoot, "packages", "contracts");
	await fs.mkdir(path.dirname(importer), { recursive: true });
	await fs.mkdir(path.join(memberRoot, "src"), { recursive: true });
	await Bun.write(
		importer,
		[
			'import { marker } from "@monorepo/contracts";',
			'export { url as memberUrl } from "@monorepo/contracts";',
			"export const entryUrl = import.meta.url;",
			"export { marker };",
			"",
		].join("\n"),
	);
	await writeJson(path.join(repoRoot, "package.json"), {
		name: "monorepo-plugin",
		version: "1.0.0",
		workspaces: ["packages/*"],
	});
	await writeJson(path.join(memberRoot, "package.json"), {
		name: "@monorepo/contracts",
		version: "1.0.0",
		main: "dist/index.js",
		exports: { ".": { bun: "./src/index.ts", default: "./dist/index.js" } },
	});
	await Bun.write(
		path.join(memberRoot, "src", "index.ts"),
		"export const marker = 1;\nexport const url = import.meta.url;\n",
	);
	await Bun.write(
		path.join(memberRoot, "dist", "index.js"),
		"export const marker = 2;\nexport const url = import.meta.url;\n",
	);

	// Bun's own resolution finds no `node_modules` link to the member, so only the loader's
	// resolution through the workspace root can load it.
	spyOn(Bun, "resolveSync").mockImplementation(() => {
		throw new Error("compiled fallback");
	});

	const loaded = await loadLegacyPiModule(importer);

	if (!isRecord(loaded)) throw new Error("the extension loaded no module namespace");
	// The member's `bun` condition, `src/index.ts`, is the load's own record.
	expect(loaded.marker).toBe(1);
	expect(url.fileURLToPath(String(loaded.memberUrl))).toBe(
		await fs.realpath(path.join(memberRoot, "src", "index.ts")),
	);
	expect(loadRank(loaded.entryUrl)).not.toBeNull();
	expect(loadRank(loaded.memberUrl)).toBe(loadRank(loaded.entryUrl));
});

test("installed node_modules copies shadow workspace members at the same level", async () => {
	const root = await fs.mkdtemp(path.join(os.tmpdir(), "omp-workspace-shadow-"));
	tempRoots.push(root);
	const repoRoot = path.join(root, "monorepo-plugin");
	const importer = path.join(repoRoot, "packages", "extension", "entry.ts");
	const memberRoot = path.join(repoRoot, "packages", "dep");
	const installedRoot = path.join(repoRoot, "node_modules", "@monorepo", "dep");
	await fs.mkdir(path.dirname(importer), { recursive: true });
	await fs.mkdir(memberRoot, { recursive: true });
	await fs.mkdir(installedRoot, { recursive: true });
	await Bun.write(
		importer,
		[
			'import dep from "@monorepo/dep";',
			'export { url as depUrl } from "@monorepo/dep";',
			"export const entryUrl = import.meta.url;",
			"export { dep };",
			"",
		].join("\n"),
	);
	await writeJson(path.join(repoRoot, "package.json"), {
		name: "monorepo-plugin",
		version: "1.0.0",
		workspaces: ["packages/*"],
	});
	await writeJson(path.join(memberRoot, "package.json"), {
		name: "@monorepo/dep",
		version: "1.0.0",
		main: "member.js",
	});
	await Bun.write(path.join(memberRoot, "member.js"), "export default 1;\nexport const url = import.meta.url;\n");
	await writeJson(path.join(installedRoot, "package.json"), {
		name: "@monorepo/dep",
		version: "2.0.0",
		main: "installed.js",
	});
	await Bun.write(
		path.join(installedRoot, "installed.js"),
		"export default 2;\nexport const url = import.meta.url;\n",
	);

	spyOn(Bun, "resolveSync").mockImplementation(() => {
		throw new Error("compiled fallback");
	});

	const loaded = await loadLegacyPiModule(importer);

	if (!isRecord(loaded)) throw new Error("the extension loaded no module namespace");
	// The installed copy, not the workspace member, is the load's own record.
	expect(loaded.dep).toBe(2);
	expect(url.fileURLToPath(String(loaded.depUrl))).toBe(await fs.realpath(path.join(installedRoot, "installed.js")));
	expect(loadRank(loaded.entryUrl)).not.toBeNull();
	expect(loadRank(loaded.depUrl)).toBe(loadRank(loaded.entryUrl));
});
