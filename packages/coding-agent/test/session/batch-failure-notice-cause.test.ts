/**
 * Observers of `SessionManager.onPersistenceError` hear about an atomic batch's failure only when the store gave it,
 * and once. The rows are controls: they pass before and after the batch tells observers its record, and guard that
 * change. A batch whose own callback throws, with the store healthy, fails to its caller alone, and the repair keeps
 * the store as memory is; a batch whose write the store refuses is told once; a batch whose callback throws and whose
 * repair's outcome is unknown is told once, by the repair's failure.
 *
 * The observer records each call as it comes, not a notice formatted from it: the count must not depend on what a
 * formatter accepts (an observer that throws is swallowed, and would read as no call).
 */
import { expect, it, spyOn } from "bun:test";
import * as fs from "node:fs";
import { TempDir } from "@oh-my-pi/pi-utils";
import { SessionManager, SessionPersistenceIndeterminateError } from "../../src/session/session-manager";
import { SessionWriteOutcomeUnknownError } from "../../src/session/session-storage";

for (const fault of ["callback", "store"] as const) {
	it(`${fault === "store" ? "control: a batch whose write the store refuses is told to observers once" : "control: a batch whose callback throws, with the store healthy, is told to no observer"}`, async () => {
		// If this regresses, a caller's own failure reaches observers as a persistence failure: print sets its
		// failure exit, and the agent is warned that a batch was not kept by the store.
		const temp = TempDir.createSync("@omp-batch-notice-cause-");
		const manager = SessionManager.create(temp.path(), temp.join("sessions"));
		try {
			await manager.ensureOnDisk();
			manager.appendCustomEntry("before-batch", {});
			await manager.flush();
			const path = manager.getSessionFile();
			if (!path || !fs.readFileSync(path, "utf8").includes("before-batch")) {
				throw new Error("UNKNOWN: the healthy file was not initialized");
			}
			const heard: string[] = [];
			manager.onPersistenceError(error => heard.push(error.message));
			const store = manager.getStorage();
			const original = store.writeLinesAtomic?.bind(store);
			if (!original) throw new Error("UNKNOWN: the store has no writeLinesAtomic");
			const failure = new Error(
				fault === "store" ? "injected storage write failure" : "caller cancelled its callback",
			);
			let refusedWrites = 0;
			const publish = spyOn(store, "writeLinesAtomic").mockImplementation(async (file, lines, options) => {
				if (fault === "store" && refusedWrites === 0) {
					refusedWrites++;
					throw failure;
				}
				await original(file, lines, options);
			});
			try {
				const result = await manager
					.appendEntriesAtomically(() => {
						manager.appendCustomEntry("tentative-entry", {});
						if (fault === "callback") throw failure;
					})
					.catch((error: unknown) => error);
				expect(result).toBe(failure);
				await manager.flush();
				const stored = fs.readFileSync(path, "utf8");
				expect(stored.includes("before-batch")).toBe(true);
				expect(stored.includes("tentative-entry")).toBe(false);
				expect(refusedWrites).toBe(fault === "store" ? 1 : 0);
				expect(heard).toEqual(fault === "store" ? ["injected storage write failure"] : []);
			} finally {
				publish.mockRestore();
			}
		} finally {
			await manager.close().catch(() => undefined);
			await temp.remove();
		}
	});
}

it("control: a batch whose callback throws and whose repair's outcome is unknown is told to observers once", async () => {
	// If this regresses, observers hear the repair's failure twice: once as the repair latches it, and again from the
	// batch it failed. Print and RPC then write two notices for one failure.
	const temp = TempDir.createSync("@omp-batch-notice-cause-");
	const manager = SessionManager.create(temp.path(), temp.join("sessions"));
	try {
		await manager.ensureOnDisk();
		manager.appendCustomEntry("before-batch", {});
		await manager.flush();
		const path = manager.getSessionFile();
		if (!path || !fs.readFileSync(path, "utf8").includes("before-batch")) {
			throw new Error("UNKNOWN: the healthy file was not initialized");
		}
		const heard: Error[] = [];
		manager.onPersistenceError(error => heard.push(error));
		const callbackFailure = new Error("caller cancelled its callback");
		let writes = 0;
		// The callback's throw means the batch writes nothing: the only write is the repair's, whose answer is lost.
		const publish = spyOn(manager.getStorage(), "writeLinesAtomic").mockImplementation(async file => {
			writes++;
			throw new SessionWriteOutcomeUnknownError(file, new Error("Connection closed"));
		});
		try {
			const result = await manager
				.appendEntriesAtomically(() => {
					manager.appendCustomEntry("tentative-entry", {});
					throw callbackFailure;
				})
				.catch((error: unknown) => error);
			if (writes !== 1) throw new Error(`UNKNOWN: ${writes} writes, not the repair's one`);
			expect({
				result: result instanceof SessionPersistenceIndeterminateError,
				heard: heard.map(error => error instanceof SessionPersistenceIndeterminateError),
			}).toEqual({ result: true, heard: [true] });
		} finally {
			publish.mockRestore();
		}
		await manager.recoverPersistenceFromCurrentState();
	} finally {
		await manager.close().catch(() => undefined);
		await temp.remove();
	}
});
