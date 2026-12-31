import { expect, test } from "bun:test";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import { renameSync, statSync } from "node:fs";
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

test("FileLock.isHeld with removeOnRelease sees a lease taken with it, as the probe without options does", () => {
	const lockPath = path.join(tempDir("pi-native-lock-"), "resource.lock");
	const free = FileLock.isHeld(lockPath, { removeOnRelease: true });
	const owner = FileLock.tryAcquire(lockPath, { removeOnRelease: true });
	const acquired = owner.acquired;
	const held = {
		withTheOption: FileLock.isHeld(lockPath, { removeOnRelease: true }),
		withoutOptions: FileLock.isHeld(lockPath),
	};
	owner.release();
	const released = FileLock.isHeld(lockPath, { removeOnRelease: true });

	expect({ free, acquired, held, released }).toEqual({
		free: false,
		acquired: true,
		held: { withTheOption: true, withoutOptions: true },
		released: false,
	});
});

// If this regresses, a release whose lock file the filesystem refuses to remove says nothing, and the file stays
// with no error naming it; or the release keeps the lock, so the path stays held.
test.skipIf(process.platform === "win32")(
	"FileLock taken with removeOnRelease lets go of its lock and throws, naming the file and the errno, when it cannot remove its file",
	async () => {
		const root = await fs.mkdtemp(path.join(os.tmpdir(), "pi-native-lock-"));
		const lockPath = path.join(root, "resource.lock");
		try {
			const owner = FileLock.tryAcquire(lockPath, { removeOnRelease: true });
			const ownerAcquired = owner.acquired;
			// The dir cannot be written, so its files cannot be removed.
			await fs.chmod(root, 0o500);
			const probe = path.join(root, "probe");
			const writable = await Bun.write(probe, "").then(
				() => true,
				() => false,
			);
			if (writable)
				throw new Error(`UNKNOWN: this user may write in ${root} at mode 0500, so no removal is refused`);

			const released = (() => {
				try {
					owner.release();
					return "released";
				} catch (err) {
					return err instanceof Error ? err.message : String(err);
				}
			})();

			const afterRelease = {
				fileKept: await Bun.file(lockPath).exists(),
				held: FileLock.isHeld(lockPath),
			};
			// The file that stayed reads as not held, and the next holder takes it.
			const next = FileLock.tryAcquire(lockPath);
			const nextAcquired = next.acquired;
			next.release();
			expect({
				ownerAcquired,
				namesFileAndErrno: released.includes(`the lock file ${lockPath} could not be removed (EACCES: `),
				saysReleased: released.includes("the lock is released"),
				afterRelease,
				nextAcquired,
			}).toEqual({
				ownerAcquired: true,
				namesFileAndErrno: true,
				saysReleased: true,
				afterRelease: { fileKept: true, held: false },
				nextAcquired: true,
			});
		} finally {
			await fs.chmod(root, 0o700);
			await fs.rm(root, { recursive: true, force: true });
		}
	},
);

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
	const locked = statSync(filePath, { bigint: true });
	if (process.platform === "win32") {
		expect(lock.lockedFile()).toBeNull();
	} else {
		expect(lock.lockedFile()).toEqual({ dev: locked.dev, ino: locked.ino });
		renameSync(filePath, `${filePath}.moved`);
		await Bun.write(filePath, "another\n");
		const other = statSync(filePath, { bigint: true });
		expect(other.ino).not.toBe(locked.ino);
		expect(lock.lockedFile()).toEqual({ dev: locked.dev, ino: locked.ino });
	}
	lock.release();
	expect(lock.lockedFile()).toBeNull();
});
