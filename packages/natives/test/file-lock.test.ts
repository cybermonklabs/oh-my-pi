import { expect, test } from "bun:test";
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

test.skipIf(process.platform === "win32")("FileLock.isHeld does not wait on a pipe at the lock path", async () => {
	const dir = tempDir("pi-native-lock-pipe-");
	const lockPath = path.join(dir, "resource.lock");
	expect(Bun.spawnSync(["mkfifo", lockPath]).exitCode).toBe(0);
	// A blocked open stops the whole process, so the probe runs in a child with a deadline.
	const probe = path.join(dir, "probe.ts");
	await Bun.write(
		probe,
		`import { FileLock } from ${JSON.stringify(new URL("../native/index.js", import.meta.url).href)};
console.log(JSON.stringify(FileLock.isHeld(process.argv[2])));`,
	);
	const result = Bun.spawnSync([process.execPath, probe, lockPath], { timeout: 20_000 });
	expect(result.exitCode, result.stderr.toString()).toBe(0);
	expect(JSON.parse(result.stdout.toString())).toBe(false);

	const held = FileLock.tryAcquire(path.join(dir, "regular.lock"));
	try {
		expect(held.acquired).toBe(true);
		expect(FileLock.isHeld(path.join(dir, "regular.lock"))).toBe(true);
	} finally {
		held.release();
	}
	expect(FileLock.isHeld(path.join(dir, "regular.lock"))).toBe(false);
});
