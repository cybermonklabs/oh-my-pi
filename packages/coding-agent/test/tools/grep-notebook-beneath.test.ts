import { afterEach, beforeEach, describe, expect, it, vi } from "bun:test";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { removeSyncWithRetries } from "@oh-my-pi/pi-utils";
import { GrepTool } from "../../src/tools/grep";
import { swapAfterGrep } from "../helpers/swap-after-listing";
import { toolSession } from "../helpers/ucodingagen7";

/** A one-cell notebook, one JSON value per line, whose cell is the line `source`. */
function notebook(source: string): string {
	return JSON.stringify(
		{
			cells: [{ cell_type: "code", execution_count: null, metadata: {}, outputs: [], source: [source] }],
			metadata: {},
			nbformat: 4,
			nbformat_minor: 5,
		},
		null,
		1,
	);
}

describe("grep reads a matched notebook below the searched directory", () => {
	let tempDir!: string;
	let root!: string;
	let tool!: GrepTool;

	beforeEach(() => {
		tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "pi-grep-notebook-beneath-"));
		root = path.join(tempDir, "root");
		for (const base of [root, path.join(root, "a")]) {
			fs.mkdirSync(path.join(base, "sub"), { recursive: true });
			fs.writeFileSync(path.join(base, "sub", "nb.ipynb"), notebook("needle inside"));
		}
		fs.mkdirSync(path.join(root, "b"));
		fs.mkdirSync(path.join(tempDir, "outside", "sub"), { recursive: true });
		fs.writeFileSync(path.join(tempDir, "outside", "sub", "nb.ipynb"), notebook("needle OUTSIDE"));
		tool = new GrepTool(toolSession(root));
	});

	afterEach(() => {
		vi.restoreAllMocks();
		removeSyncWithRetries(tempDir);
	});

	const search = async (searchPath: string) => {
		const result = await tool.execute("notebook", { pattern: "needle", path: searchPath });
		return result.content.map(part => (part.type === "text" ? part.text : "")).join("\n");
	};

	/** Swaps `<base>/sub` for a symlink to `outside/sub` once grep has searched `base`. */
	const swapSubAfterSearching = (base: string) =>
		swapAfterGrep(
			() => {
				fs.renameSync(path.join(base, "sub"), path.join(base, "sub.moved"));
				fs.symlinkSync(path.join(tempDir, "outside", "sub"), path.join(base, "sub"));
			},
			options => options.path === base,
		);

	it("searches the notebook's cells, not its JSON", async () => {
		const text = await search(root);
		expect(text).toContain("needle inside");
		expect(text).not.toContain('"needle inside"');
	});

	it("refuses a directory swapped for a symlink after the search", async () => {
		const swap = swapSubAfterSearching(root);
		const text = await search(root);
		expect(swap.ran).toBe(true);
		expect(text).not.toContain("OUTSIDE");
		// The notebook keeps the matches grep read below the directory, unprojected.
		expect(text).toContain('"needle inside"');
	});

	it("refuses a directory swapped for a symlink after the search of one of several directories", async () => {
		const a = path.join(root, "a");
		const swap = swapSubAfterSearching(a);
		const text = await search(`${a};${path.join(root, "b")}`);
		expect(swap.ran).toBe(true);
		expect(text).not.toContain("OUTSIDE");
		expect(text).toContain('"needle inside"');
	});
});
