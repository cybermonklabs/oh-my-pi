import { expect, it, spyOn } from "bun:test";
import * as fs from "node:fs";
import {
	SessionManager,
	SessionPersistenceIndeterminateError,
} from "@oh-my-pi/pi-coding-agent/session/session-manager";
import {
	SessionWriteOutcomeUnknownError,
	setReadBackDeadline,
	withinReadBackDeadline,
} from "@oh-my-pi/pi-coding-agent/session/session-storage";
import { useAgentDir } from "../helpers/settings-test-state";
import { openLeaseDb } from "./sql-session-lease-fixture";

for (const late of [false, true]) {
	it(`${late ? "late" : "prompt"} read-back refusal keeps the right write outcome`, async () => {
		const writeFailure = new Error("lost COMMIT reply");
		const readFailure = new Error("verification query disconnected");
		const deadline = performance.now() + 50;
		let now = deadline - 50;
		let readStarted = false;
		const clock = spyOn(performance, "now").mockImplementation(() => now);
		try {
			setReadBackDeadline(writeFailure, deadline);
			const result = await withinReadBackDeadline("/probe/session.jsonl", writeFailure, async () => {
				readStarted = true;
				// Deliver the driver error in this turn before the timer callback can run.
				now = deadline + (late ? 1 : -1);
				throw readFailure;
			}).catch((error: unknown) => error);
			if (!readStarted) throw new Error("UNKNOWN: the verification query never ran");
			if (late) expect(result).toBeInstanceOf(SessionWriteOutcomeUnknownError);
			else expect(result).toBe(readFailure);
		} finally {
			clock.mockRestore();
		}
	});
}

for (const late of [false, true]) {
	it(`a committed batch whose read-back refuses ${late ? "after" : "before"} the deadline`, async () => {
		await using cleanup = new AsyncDisposableStack();
		const db = cleanup.use(await openLeaseDb("sqlite", "sqlite"));
		useAgentDir(cleanup, db.dir.join("agent"));
		const cwd = db.dir.join("project");
		fs.mkdirSync(cwd);
		const store = await db.open({ claims: false });
		const manager = SessionManager.create(cwd, SessionManager.getDefaultSessionDir(cwd, undefined, store), store, {
			suppressBreadcrumb: true,
		});
		cleanup.defer(() => manager.close().catch(() => undefined));
		await manager.ensureOnDisk();
		manager.appendCustomEntry("before-the-batch", {});
		await manager.flush();
		await store.drain();
		const file = manager.getSessionFile();
		if (!file || !(await db.row(file))) throw new Error("UNKNOWN: the journal was never created");
		const originalWrite = store.writeLinesAtomic?.bind(store);
		const originalRead = store.readChunks?.bind(store);
		if (!originalWrite || !originalRead)
			throw new Error("UNKNOWN: the store did not expose the write and read seams");
		const marker = "committed before its reply was lost";
		const writeFailure = new Error("lost COMMIT reply");
		let deadline: number | undefined;
		let now = performance.now();
		let committed = false;
		let readRefused = false;
		let repairWrites = 0;
		const clock = spyOn(performance, "now").mockImplementation(() => now);
		const write = spyOn(store, "writeLinesAtomic").mockImplementation(async (...args) => {
			if (committed) {
				repairWrites++;
				throw new Error("probe stopped the attempted repair write");
			}
			await originalWrite(...args);
			await store.confirmWrites?.(file);
			committed = (await db.row(file))?.content.includes(marker) ?? false;
			deadline = now + 50;
			setReadBackDeadline(writeFailure, deadline);
			throw writeFailure;
		});
		const read = spyOn(store, "readChunks").mockImplementation(async function* (
			path: string,
			fromByte?: number,
			view?: "stored",
			maxBytes?: number,
		) {
			if (deadline !== undefined && !readRefused) {
				readRefused = true;
				now = deadline + (late ? 1 : -1);
				throw new Error("verification query disconnected");
			}
			yield* (originalRead as (p: string, f?: number, v?: "stored", m?: number) => AsyncIterable<Uint8Array>)(
				path,
				fromByte,
				view,
				maxBytes,
			);
		} as NonNullable<typeof store.readChunks>);
		try {
			const result = await manager
				.appendEntriesAtomically(() => manager.appendCustomEntry(marker, {}))
				.catch((error: unknown) => error);
			if (!committed || !readRefused) {
				throw new Error(`UNKNOWN: COMMIT observed=${committed}, verification refusal observed=${readRefused}`);
			}
			const reportedRepair = result instanceof SessionPersistenceIndeterminateError ? result.repairAttempted : null;
			expect({ repairSent: repairWrites > 0, reportedRepair }).toEqual({
				repairSent: !late,
				reportedRepair: !late,
			});
		} finally {
			read.mockRestore();
			write.mockRestore();
			clock.mockRestore();
		}
	});
}
