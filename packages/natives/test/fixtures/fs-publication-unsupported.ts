import assert from "node:assert/strict";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { renameNoReplace } from "../../native/fs-publication.js";

// Explicit acceptance fixture for a Linux filesystem that rejects RENAME_NOREPLACE.
// A supporting filesystem must fail this fixture, not silently skip its assertions.
assert.equal(process.platform, "linux");
const root = await fs.mkdtemp(path.join(os.tmpdir(), "pi-publication-unsupported-"));
try {
	for (const kind of ["free", "empty directory", "file", "dangling symlink"] as const) {
		const directory = path.join(root, kind);
		await fs.mkdir(directory);
		const stage = path.join(directory, "stage");
		await Bun.write(path.join(stage, "file.txt"), "STAGED\n");
		const before = await fs.lstat(stage);
		const destination = path.join(directory, "live");
		const missing = path.join(directory, "missing");
		if (kind === "empty directory") await fs.mkdir(destination);
		if (kind === "file") await Bun.write(destination, "NEWER\n");
		if (kind === "dangling symlink") await fs.symlink(missing, destination);
		const occupant = await fs.lstat(destination).catch(error => {
			if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined;
			throw error;
		});

		const result = await renameNoReplace(stage, destination);

		assert.equal(result.outcome, "unsupported", kind);
		assert.equal(typeof result.filesystem, "string", "the warning must identify the real filesystem");
		assert.notEqual(result.filesystem, "");
		const after = await fs.lstat(stage);
		assert.deepEqual([after.dev, after.ino], [before.dev, before.ino]);
		assert.equal(await Bun.file(path.join(stage, "file.txt")).text(), "STAGED\n");
		if (occupant) {
			const current = await fs.lstat(destination);
			assert.deepEqual([current.dev, current.ino], [occupant.dev, occupant.ino]);
		} else {
			await assert.rejects(fs.lstat(destination), { code: "ENOENT" });
		}
		if (kind === "empty directory") assert.deepEqual(await fs.readdir(destination), []);
		if (kind === "file") assert.equal(await Bun.file(destination).text(), "NEWER\n");
		if (kind === "dangling symlink") assert.equal(await fs.readlink(destination), missing);
		console.log(JSON.stringify({ kind, ...result }));
	}

	// Archive records and complete-file publication also require real exclusive links.
	const complete = path.join(root, "complete.txt");
	const published = path.join(root, "published.txt");
	await Bun.write(complete, "COMPLETE\n");
	await fs.link(complete, published);
	assert.equal(await Bun.file(published).text(), "COMPLETE\n");
	await assert.rejects(fs.link(complete, published), { code: "EEXIST" });
	const first = await fs.lstat(complete);
	const second = await fs.lstat(published);
	assert.deepEqual([second.dev, second.ino], [first.dev, first.ino]);
	await fs.unlink(complete);
	assert.equal(await Bun.file(published).text(), "COMPLETE\n");
	console.log(JSON.stringify({ exclusiveFileLink: "passed" }));
} finally {
	await fs.rm(root, { recursive: true, force: true });
}
