import { expect } from "bun:test";
import * as fs from "node:fs/promises";
import * as path from "node:path";
import { observeLinuxRecordLocks } from "./linux-record-locks";

export async function withHeldSqlite(db: string, run: () => Promise<void>): Promise<void> {
	const fixture = path.join(import.meta.dir, "sqlite-peer-holder.ts");
	const child = Bun.spawn([process.execPath, fixture, db, "posix"], {
		stdin: "pipe",
		stdout: "pipe",
		stderr: "inherit",
	});
	const reader = child.stdout.getReader();
	try {
		const decoder = new TextDecoder();
		let ready = "";
		while (!ready.includes("\n")) {
			const chunk = await reader.read();
			if (chunk.done) throw new Error("SQLite holder exited before acquiring its locks");
			ready += decoder.decode(chunk.value, { stream: true });
		}
		expect(ready).toBe("ready\n");
		const locks = await observeLinuxRecordLocks(db, `${db}-shm`);
		expect(locks.map(lock => lock.file)).toEqual([db, `${db}-shm`]);
		const snapshot = () =>
			Promise.all(
				[db, `${db}-wal`, `${db}-shm`].map(async file => {
					const { dev, ino } = await fs.stat(file, { bigint: true });
					return { dev, ino, bytes: await fs.readFile(file) };
				}),
			);
		const original = await snapshot();
		await run();
		expect(await snapshot()).toEqual(original);
		expect(await observeLinuxRecordLocks(db, `${db}-shm`)).toEqual(locks);
	} finally {
		reader.releaseLock();
		child.stdin.end();
		await child.exited;
	}
}
