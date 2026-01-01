import { expect, test } from "bun:test";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { FileLock } from "../native/index.js";

test("FileLock binds release to one native owner", async () => {
	const root = await fs.mkdtemp(path.join(os.tmpdir(), "pi-native-lock-"));
	const lockPath = path.join(root, "resource.lock");
	try {
		const first = FileLock.tryAcquire(lockPath);
		expect(first.acquired).toBe(true);

		const blocked = FileLock.tryAcquire(lockPath);
		expect(blocked.acquired).toBe(false);
		blocked.release();

		first.release();
		const successor = FileLock.tryAcquire(lockPath);
		expect(successor.acquired).toBe(true);

		first.release();
		const third = FileLock.tryAcquire(lockPath);
		expect(third.acquired).toBe(false);
		third.release();
		expect(successor.acquired).toBe(true);

		expect(await Bun.file(lockPath).exists()).toBe(process.platform !== "win32");

		successor.release();
		const finalOwner = FileLock.tryAcquire(lockPath);
		expect(finalOwner.acquired).toBe(true);
		finalOwner.release();
	} finally {
		await fs.rm(root, { recursive: true, force: true });
	}
});

test("FileLock.tryAcquireExisting locks a path that exists and creates none", async () => {
	const root = await fs.mkdtemp(path.join(os.tmpdir(), "pi-native-lock-"));
	const filePath = path.join(root, "journal.jsonl");
	try {
		expect(() => FileLock.tryAcquireExisting(filePath)).toThrow("Failed to acquire native file lock");
		expect(await Bun.file(filePath).exists()).toBe(false);

		await Bun.write(filePath, "journal\n");
		const first = FileLock.tryAcquireExisting(filePath);
		expect(first.acquired).toBe(true);
		const blocked = FileLock.tryAcquire(filePath);
		expect(blocked.acquired).toBe(false);
		blocked.release();
		first.release();
		expect(await Bun.file(filePath).text()).toBe("journal\n");
	} finally {
		await fs.rm(root, { recursive: true, force: true });
	}
});
