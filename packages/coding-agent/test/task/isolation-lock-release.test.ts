import { describe, expect, it } from "bun:test";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { FileLock } from "@oh-my-pi/pi-natives";

/** Release `lock`: "released", or the message of the error the release threw. */
function release(lock: FileLock): string {
	try {
		lock.release();
		return "released";
	} catch (err) {
		return err instanceof Error ? err.message : String(err);
	}
}

// The lock a slot's lease takes (`removeOnRelease`), released where its file cannot go.
describe.skipIf(process.platform === "win32")("a slot lease's release that cannot remove its lock file", () => {
	// If this regresses, a release whose stat of its lock file fails keeps the file and says nothing.
	it("lets go and throws with the file and the errno when the stat of its lock file fails (dir not searchable)", async () => {
		const root = await fs.mkdtemp(path.join(os.tmpdir(), "omp-lock-release-"));
		const lockPath = path.join(root, "slot.lock");
		try {
			const owner = FileLock.tryAcquire(lockPath, { removeOnRelease: true });
			const acquired = owner.acquired;
			// Read and write, no search: stat(2) of a name in it fails with EACCES.
			await fs.chmod(root, 0o600);
			const statRefused = await fs.stat(lockPath).then(
				() => false,
				(err: NodeJS.ErrnoException) => err.code === "EACCES",
			);
			const released = release(owner);
			await fs.chmod(root, 0o700);
			if (!statRefused)
				throw new Error(`UNKNOWN: this user may stat in ${root} at mode 0600, so no fault was planted`);
			const after = { fileKept: await Bun.file(lockPath).exists(), held: FileLock.isHeld(lockPath) };
			const next = FileLock.tryAcquire(lockPath);
			const nextAcquired = next.acquired;
			next.release();
			expect({
				acquired,
				namesFileAndErrno: released.includes(`the lock file ${lockPath} could not be removed (EACCES: `),
				saysReleased: released.includes("the lock is released"),
				after,
				nextAcquired,
			}).toEqual({
				acquired: true,
				namesFileAndErrno: true,
				saysReleased: true,
				after: { fileKept: true, held: false },
				nextAcquired: true,
			});
		} finally {
			await fs.chmod(root, 0o700).catch(() => {});
			await fs.rm(root, { recursive: true, force: true });
		}
	});

	it("removes its file in a writable dir, says nothing and leaves the path free", async () => {
		const root = await fs.mkdtemp(path.join(os.tmpdir(), "omp-lock-release-"));
		const lockPath = path.join(root, "slot.lock");
		try {
			const owner = FileLock.tryAcquire(lockPath, { removeOnRelease: true });
			const released = release(owner);
			expect({
				released,
				fileKept: await Bun.file(lockPath).exists(),
				held: FileLock.isHeld(lockPath),
			}).toEqual({ released: "released", fileKept: false, held: false });
		} finally {
			await fs.rm(root, { recursive: true, force: true });
		}
	});

	// If this regresses, a lock file a release could not remove stops working as a lock for the next takers.
	it("leaves a lock file that works as a lock for the next takers", async () => {
		const root = await fs.mkdtemp(path.join(os.tmpdir(), "omp-lock-release-"));
		const lockPath = path.join(root, "slot.lock");
		try {
			const first = FileLock.tryAcquire(lockPath, { removeOnRelease: true });
			// A contender opens and is refused while the first holds; it keeps nothing.
			const early = FileLock.tryAcquire(lockPath, { removeOnRelease: true });
			const earlyAcquired = early.acquired;
			early.release();
			await fs.chmod(root, 0o500);
			const writable = await Bun.write(path.join(root, "probe"), "").then(
				() => true,
				() => false,
			);
			// The release throws, as the first row shows; the file stays.
			release(first);
			await fs.chmod(root, 0o700);
			if (writable) throw new Error(`UNKNOWN: this user may write in ${root} at mode 0500`);
			const keptAfterFirst = await Bun.file(lockPath).exists();
			const second = FileLock.tryAcquire(lockPath, { removeOnRelease: true });
			const third = FileLock.tryAcquire(lockPath, { removeOnRelease: true });
			const state = {
				keptAfterFirst,
				secondAcquired: second.acquired,
				thirdAcquired: third.acquired,
				heldWhileSecond: FileLock.isHeld(lockPath),
			};
			third.release();
			const secondReleased = release(second);
			expect({
				earlyAcquired,
				...state,
				secondReleased,
				fileAfterSecond: await Bun.file(lockPath).exists(),
			}).toEqual({
				earlyAcquired: false,
				keptAfterFirst: true,
				secondAcquired: true,
				thirdAcquired: false,
				heldWhileSecond: true,
				secondReleased: "released",
				fileAfterSecond: false,
			});
		} finally {
			await fs.chmod(root, 0o700).catch(() => {});
			await fs.rm(root, { recursive: true, force: true });
		}
	});
});
