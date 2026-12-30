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

test("FileLock taken with removeOnRelease removes its lock file as it is released, and only then", async () => {
	const root = await fs.mkdtemp(path.join(os.tmpdir(), "pi-native-lock-"));
	const lockPath = path.join(root, "resource.lock");
	const heldHasFile = process.platform !== "win32";
	try {
		const owner = FileLock.tryAcquire(lockPath, { removeOnRelease: true });
		const ownerAcquired = owner.acquired;
		const refused = FileLock.tryAcquire(lockPath, { removeOnRelease: true });
		const refusedAcquired = refused.acquired;
		refused.release();
		const afterRefusal = await Bun.file(lockPath).exists();
		owner.release();
		const afterRelease = await Bun.file(lockPath).exists();
		const kept = FileLock.tryAcquire(lockPath);
		const keptAcquired = kept.acquired;
		kept.release();

		expect({
			ownerAcquired,
			refusedAcquired,
			afterRefusal,
			afterRelease,
			keptAcquired,
			withoutTheOption: await Bun.file(lockPath).exists(),
		}).toEqual({
			ownerAcquired: true,
			refusedAcquired: false,
			afterRefusal: heldHasFile,
			afterRelease: false,
			keptAcquired: true,
			withoutTheOption: heldHasFile,
		});
	} finally {
		await fs.rm(root, { recursive: true, force: true });
	}
});
