import { afterEach, expect, test } from "bun:test";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { renameNoReplace } from "../native/index.js";

const roots: string[] = [];

afterEach(() => {
	for (const root of roots.splice(0)) fs.rmSync(root, { recursive: true, force: true });
});

function scratch(): string {
	const root = fs.mkdtempSync(path.join(os.tmpdir(), "pi-native-rename-"));
	roots.push(root);
	return root;
}

/** The outcome where the platform renames without replacing: Linux (renameat2) and macOS (renamex_np). */
const ATOMIC = process.platform === "linux" || process.platform === "darwin";

test("renameNoReplace renames a file and a directory to a free name", () => {
	if (!ATOMIC) {
		expect(renameNoReplace(path.join(scratch(), "a"), path.join(scratch(), "b"))).toBe("unsupported");
		return;
	}
	const root = scratch();
	fs.writeFileSync(path.join(root, "file"), "bytes");
	fs.mkdirSync(path.join(root, "dir"));
	fs.writeFileSync(path.join(root, "dir", "inside"), "inside");
	expect([
		renameNoReplace(path.join(root, "file"), path.join(root, "file2")),
		renameNoReplace(path.join(root, "dir"), path.join(root, "dir2")),
	]).toEqual(["renamed", "renamed"]);
	expect({
		file: fs.readFileSync(path.join(root, "file2"), "utf8"),
		inside: fs.readFileSync(path.join(root, "dir2", "inside"), "utf8"),
		old: [fs.existsSync(path.join(root, "file")), fs.existsSync(path.join(root, "dir"))],
	}).toEqual({ file: "bytes", inside: "inside", old: [false, false] });
});

test("renameNoReplace leaves both names when the destination is taken, an empty directory included", () => {
	if (!ATOMIC) return;
	const root = scratch();
	fs.writeFileSync(path.join(root, "source"), "source");
	fs.writeFileSync(path.join(root, "taken"), "taken");
	fs.mkdirSync(path.join(root, "dir"));
	fs.writeFileSync(path.join(root, "dir", "inside"), "inside");
	fs.mkdirSync(path.join(root, "empty"));
	expect([
		renameNoReplace(path.join(root, "source"), path.join(root, "taken")),
		renameNoReplace(path.join(root, "dir"), path.join(root, "empty")),
	]).toEqual(["exists", "exists"]);
	expect({
		source: fs.readFileSync(path.join(root, "source"), "utf8"),
		taken: fs.readFileSync(path.join(root, "taken"), "utf8"),
		inside: fs.readFileSync(path.join(root, "dir", "inside"), "utf8"),
		empty: fs.readdirSync(path.join(root, "empty")),
	}).toEqual({ source: "source", taken: "taken", inside: "inside", empty: [] });
});

test("renameNoReplace throws for a missing source, naming both paths", () => {
	if (!ATOMIC) return;
	const root = scratch();
	const from = path.join(root, "missing");
	const to = path.join(root, "to");
	expect(() => renameNoReplace(from, to)).toThrow(`${from} -> ${to}`);
});
