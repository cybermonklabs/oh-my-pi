import { afterEach, beforeEach, describe, expect, test, vi } from "bun:test";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { clearCache } from "@oh-my-pi/pi-coding-agent/capability/fs";
import type { LoadContext } from "@oh-my-pi/pi-coding-agent/capability/types";
import { loadFilesFromDir } from "@oh-my-pi/pi-coding-agent/discovery/helpers";
import { parseFrontmatter, removeSyncWithRetries, TempDir } from "@oh-my-pi/pi-utils";
import { swapAfterListing } from "../helpers/swap-after-listing";
import { writeFiles } from "../helpers/tcodingagen30-discovery-context";

describe("parseFrontmatter", () => {
	test.each([
		{
			name: "parses mixed complex YAML and normalizes kebab-case keys to camelCase",
			content: `---
name: complex-test
version: 1.0.0
tags:
  - prod
  - critical
thinking-level: medium
nested-field:
  inner-key: value
  created: 2024-01-01
description: |
  Multi-line description
  with formatting
---
Body content`,
			frontmatter: {
				name: "complex-test",
				version: "1.0.0",
				tags: ["prod", "critical"],
				thinkingLevel: "medium",
				nestedField: { innerKey: "value", created: "2024-01-01" },
				description: "Multi-line description\nwith formatting\n",
			},
		},
		{ name: "handles missing frontmatter", content: "Body content", frontmatter: {} },
		{ name: "handles empty frontmatter", content: "---\n---\nBody content", frontmatter: {} },
	])("$name", ({ content, frontmatter }) => {
		expect(parseFrontmatter(content, { source: "tests:frontmatter", level: "off" })).toEqual({
			frontmatter,
			body: "Body content",
		});
	});
});

// Regression for #8552: the native glob defaults to recursive, so the non-recursive default used to
// rewrite `*.{ts,js}` to `**/*.{ts,js}` and import frontend assets from a Python venv below a tool.
describe("loadFilesFromDir recursion", () => {
	const asset = path.join("mineru", "Lib", "site-packages", "gradio", "assets", "svelte", "media-query-D37ajmZt.js");
	let tmp: TempDir;

	beforeEach(async () => {
		clearCache();
		tmp = TempDir.createSync("@pi-loadfiles-recursion-");
		await writeFiles(tmp.path(), { "my-tool.ts": "export default () => ({});\n", [asset]: "window.matchMedia;\n" });
	});

	afterEach(() => {
		clearCache();
		tmp.removeSync();
	});

	test.each<{ recursive?: boolean; expected: string[] }>([
		{ recursive: undefined, expected: ["my-tool.ts"] },
		{ recursive: true, expected: [asset, "my-tool.ts"] },
	])("recursive=$recursive", async ({ recursive, expected }) => {
		const dir = tmp.path();
		const result = await loadFilesFromDir({ cwd: dir, home: dir, repoRoot: dir }, dir, "test", "user", {
			extensions: ["ts", "js"],
			recursive,
			transform: (_name, _content, filePath) => ({ name: path.relative(dir, filePath) }),
		});
		expect(result.items.map(item => item.name).sort()).toEqual(expected);
	});
});

describe("loadFilesFromDir reads below the walked directory", () => {
	let tempDir!: string;
	let dir!: string;
	let ctx!: LoadContext;

	beforeEach(() => {
		clearCache();
		tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "pi-loadfiles-beneath-"));
		dir = path.join(tempDir, "commands");
		ctx = { cwd: tempDir, home: tempDir, repoRoot: tempDir };
		fs.mkdirSync(path.join(dir, "sub"), { recursive: true });
		fs.mkdirSync(path.join(tempDir, "outside", "sub"), { recursive: true });
		fs.writeFileSync(path.join(dir, "top.md"), "inside top\n");
		fs.writeFileSync(path.join(dir, "sub", "nested.md"), "inside nested\n");
		fs.writeFileSync(path.join(tempDir, "outside", "top.md"), "OUTSIDE top\n");
		fs.writeFileSync(path.join(tempDir, "outside", "sub", "nested.md"), "OUTSIDE nested\n");
	});

	afterEach(() => {
		vi.restoreAllMocks();
		clearCache();
		removeSyncWithRetries(tempDir);
	});

	const load = () =>
		loadFilesFromDir<{ name: string; content: string }>(ctx, dir, "test", "user", {
			extensions: ["md"],
			recursive: true,
			transform: (_name, content, filePath) => ({ name: path.relative(dir, filePath), content }),
		});

	test("refuses a directory swapped for a symlink after the listing", async () => {
		const swap = swapAfterListing(() => {
			fs.renameSync(path.join(dir, "sub"), path.join(dir, "sub.moved"));
			fs.symlinkSync(path.join(tempDir, "outside", "sub"), path.join(dir, "sub"));
		});
		const result = await load();
		expect(swap.ran).toBe(true);
		expect(result.items.map(item => item.content).join("")).not.toContain("OUTSIDE");
		expect(result.items).toEqual([{ name: "top.md", content: "inside top\n" }]);
		expect(result.warnings).toEqual([`Failed to read file: ${path.join(dir, "sub", "nested.md")}`]);
	});

	test("refuses a file swapped for a symlink after the listing", async () => {
		const swap = swapAfterListing(() => {
			fs.rmSync(path.join(dir, "top.md"));
			fs.symlinkSync(path.join(tempDir, "outside", "top.md"), path.join(dir, "top.md"));
		});
		const result = await load();
		expect(swap.ran).toBe(true);
		expect(result.items.map(item => item.content).join("")).not.toContain("OUTSIDE");
		expect(result.items).toEqual([{ name: path.join("sub", "nested.md"), content: "inside nested\n" }]);
		expect(result.warnings).toEqual([`Failed to read file: ${path.join(dir, "top.md")}`]);
	});
});
