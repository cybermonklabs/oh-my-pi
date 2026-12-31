import { expect, test } from "bun:test";
import * as fs from "node:fs";
import * as path from "node:path";
import { FileLock } from "../native/index.js";
import { useTempDirs } from "./helpers/tnatives1";

const tempDir = useTempDirs();

test("FileLock binds release to one native owner", async () => {
	const lockPath = path.join(tempDir("pi-native-lock-"), "resource.lock");
	const first = FileLock.tryAcquire(lockPath);
	expect(first.acquired).toBe(true);
	const blocked = FileLock.tryAcquire(lockPath);
	expect(blocked.acquired).toBe(false);
	blocked.release();

	first.release();
	const successor = FileLock.tryAcquire(lockPath);
	expect(successor.acquired).toBe(true);

	// A stale owner's second release must not free the successor's lock.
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
});

test("FileLock.tryAcquireExisting locks a path that exists and creates none", async () => {
	const filePath = path.join(tempDir("pi-native-lock-"), "journal.jsonl");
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
});

test("FileLock.lockedFile names the file its lock is on, also after another file takes the name", async () => {
	const filePath = path.join(tempDir("pi-native-lock-"), "journal.jsonl");
	await Bun.write(filePath, "journal\n");
	const lock = FileLock.tryAcquireExisting(filePath);
	expect(lock.acquired).toBe(true);
	const locked = fs.statSync(filePath, { bigint: true });
	if (process.platform === "win32") {
		expect(lock.lockedFile()).toBeNull();
	} else {
		expect(lock.lockedFile()).toEqual({ dev: locked.dev, ino: locked.ino });
		fs.renameSync(filePath, `${filePath}.moved`);
		await Bun.write(filePath, "another\n");
		const other = fs.statSync(filePath, { bigint: true });
		expect(other.ino).not.toBe(locked.ino);
		expect(lock.lockedFile()).toEqual({ dev: locked.dev, ino: locked.ino });
	}
	lock.release();
	expect(lock.lockedFile()).toBeNull();
});
