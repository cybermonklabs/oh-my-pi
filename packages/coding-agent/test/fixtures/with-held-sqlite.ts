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
		const original = await fs.readFile(db);
		await run();
		expect(await fs.readFile(db)).toEqual(original);
		expect(await observeLinuxRecordLocks(db, `${db}-shm`)).toEqual(locks);
	} finally {
		reader.releaseLock();
		child.stdin.end();
		await child.exited;
	}
}
