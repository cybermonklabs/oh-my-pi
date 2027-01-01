import { describe, expect, test } from "bun:test";
import * as fs from "node:fs/promises";
import * as path from "node:path";
import { renameExchange, renameNoReplace } from "../native/fs-publication.js";
import { evalScript, failureOf, useTempDirs } from "./helpers/tnatives1";

const tempDir = useTempDirs();

// Restoring an archived session publishes its staged artifact directory with this. An ordinary
// rename replaces an empty directory another process created at that name in the meantime.
describe("renameNoReplace", () => {
	test("importing the lazy subpath does not load an addon", async () => {
		const wrapper = new URL("../native/fs-publication.js", import.meta.url).href;
		const loader = new URL("../native/loader-state.js", import.meta.url).href;
		const result = await evalScript(`
			import { renameNoReplace } from ${JSON.stringify(wrapper)};
			import { nativeAddonStatus } from ${JSON.stringify(loader)};
			console.log(JSON.stringify({ callable: typeof renameNoReplace, addon: nativeAddonStatus() }));
		`);

		expect(result.exitCode).toBe(0);
		expect(result.stderr).toBe("");
		expect(JSON.parse(result.stdout)).toEqual({ callable: "function", addon: null });
	});

	test("reports moved once the staged directory lives at the free name", async () => {
		const dir = tempDir("pi-rename-no-replace-");
		const stage = path.join(dir, "stage");
		await Bun.write(path.join(stage, "nested", "file.txt"), "staged");
		const before = await fs.stat(stage);
		const live = path.join(dir, "live");

		expect((await renameNoReplace(stage, live)).outcome).toBe("moved");

		expect(await fs.lstat(stage).catch(() => undefined)).toBeUndefined();
		const after = await fs.stat(live);
		expect([after.dev, after.ino]).toEqual([before.dev, before.ino]);
		expect(await Bun.file(path.join(live, "nested", "file.txt")).text()).toBe("staged");
	});

	test("reports occupied and keeps both directories when an empty one already holds the name", async () => {
		const dir = tempDir("pi-rename-no-replace-");
		const stage = path.join(dir, "stage");
		await Bun.write(path.join(stage, "file.txt"), "staged");
		const live = path.join(dir, "live");
		await fs.mkdir(live);
		const occupant = await fs.stat(live);

		expect((await renameNoReplace(stage, live)).outcome).toBe("occupied");

		const after = await fs.stat(live);
		expect([after.dev, after.ino]).toEqual([occupant.dev, occupant.ino]);
		expect(await fs.readdir(live)).toEqual([]);
		expect(await Bun.file(path.join(stage, "file.txt")).text()).toBe("staged");
	});

	test("moves a regular file, then refuses to replace it with a second file", async () => {
		const dir = tempDir("pi-rename-no-replace-");
		const first = path.join(dir, "first.txt");
		const second = path.join(dir, "second.txt");
		const live = path.join(dir, "live.txt");
		await Bun.write(first, "first");
		await Bun.write(second, "second");

		expect((await renameNoReplace(first, live)).outcome).toBe("moved");
		expect((await renameNoReplace(second, live)).outcome).toBe("occupied");

		expect(await fs.lstat(first).catch(() => undefined)).toBeUndefined();
		expect(await Bun.file(live).text()).toBe("first");
		expect(await Bun.file(second).text()).toBe("second");
	});

	// Windows needs Developer Mode or symlink privilege. Do not skip a privilege failure: the
	// platform acceptance run must exercise the reparse-point collision, not silently omit it.
	test.each(["file", "dir"] as const)("refuses a dangling %s symlink without changing either entry", async kind => {
		const dir = tempDir("pi-rename-no-replace-");
		const stage = path.join(dir, "stage");
		if (kind === "dir") {
			await fs.mkdir(stage);
		} else {
			await Bun.write(stage, "staged");
		}
		const target = path.join(dir, "missing");
		const live = path.join(dir, "link");
		await fs.symlink(target, live, kind);
		const occupant = await fs.lstat(live);
		const link = await fs.readlink(live);

		expect((await renameNoReplace(stage, live)).outcome).toBe("occupied");

		const after = await fs.lstat(live);
		expect(after.isSymbolicLink()).toBe(true);
		expect([after.dev, after.ino]).toEqual([occupant.dev, occupant.ino]);
		expect(await fs.readlink(live)).toBe(link);
		expect(await fs.lstat(target).catch(() => undefined)).toBeUndefined();
		if (kind === "dir") {
			expect(await fs.readdir(stage)).toEqual([]);
		} else {
			expect(await Bun.file(stage).text()).toBe("staged");
		}
	});

	test("rejects a missing destination parent without creating it or consuming the source", async () => {
		const dir = tempDir("pi-rename-no-replace-");
		const stage = path.join(dir, "stage.txt");
		await Bun.write(stage, "staged");
		const parent = path.join(dir, "missing");
		const live = path.join(parent, "live.txt");

		const error = await failureOf(renameNoReplace(stage, live));

		expect(error).toBeInstanceOf(Error);
		expect((error as Error).message).toContain(stage);
		expect(await fs.lstat(parent).catch(() => undefined)).toBeUndefined();
		expect(await Bun.file(stage).text()).toBe("staged");
	});
});

// The marketplace cache converts a plain plugin directory into a link to a new copy by trading a prepared
// link with it, so a reader of the version path never finds it missing.
describe("renameExchange", () => {
	test("importing the lazy subpath does not load an addon", async () => {
		const wrapper = new URL("../native/fs-publication.js", import.meta.url).href;
		const loader = new URL("../native/loader-state.js", import.meta.url).href;
		const result = await evalScript(`
			import { renameExchange } from ${JSON.stringify(wrapper)};
			import { nativeAddonStatus } from ${JSON.stringify(loader)};
			console.log(JSON.stringify({ callable: typeof renameExchange, addon: nativeAddonStatus() }));
		`);

		expect(result.exitCode).toBe(0);
		expect(result.stderr).toBe("");
		expect(JSON.parse(result.stdout)).toEqual({ callable: "function", addon: null });
	});

	test.skipIf(process.platform !== "linux")("trades a directory with a link to another directory", async () => {
		const dir = tempDir("pi-rename-exchange-");
		const key = path.join(dir, "key");
		await Bun.write(path.join(key, "file.txt"), "old");
		const before = await fs.stat(key);
		await Bun.write(path.join(dir, "copy", "file.txt"), "new");
		const link = path.join(dir, "link");
		await fs.symlink("copy", link);

		const result = await renameExchange(link, key);

		// A filesystem without the flag reports so; this suite's temp directory must support it.
		expect(result).toEqual({ outcome: "exchanged" });
		expect(await fs.readlink(key)).toBe("copy");
		expect(await Bun.file(path.join(key, "file.txt")).text()).toBe("new");
		const moved = await fs.lstat(link);
		expect([moved.isDirectory(), moved.dev, moved.ino]).toEqual([true, before.dev, before.ino]);
		expect(await Bun.file(path.join(link, "file.txt")).text()).toBe("old");
	});

	test.skipIf(process.platform !== "linux")("rejects a missing name and leaves the other in place", async () => {
		const dir = tempDir("pi-rename-exchange-");
		const present = path.join(dir, "present");
		await Bun.write(path.join(present, "file.txt"), "kept");

		const error = await failureOf(renameExchange(present, path.join(dir, "missing")));

		expect(error).toBeInstanceOf(Error);
		expect((error as Error).message).toContain(present);
		expect(await Bun.file(path.join(present, "file.txt")).text()).toBe("kept");
	});

	test.skipIf(process.platform === "linux")("reports unsupported and moves nothing off Linux", async () => {
		const dir = tempDir("pi-rename-exchange-");
		const first = path.join(dir, "first.txt");
		const second = path.join(dir, "second.txt");
		await Bun.write(first, "first");
		await Bun.write(second, "second");

		expect((await renameExchange(first, second)).outcome).toBe("unsupported");
		expect([await Bun.file(first).text(), await Bun.file(second).text()]).toEqual(["first", "second"]);
	});
});
