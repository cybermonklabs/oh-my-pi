import { afterEach, describe, expect, test, vi } from "bun:test";
import type { SessionEntry } from "@oh-my-pi/pi-coding-agent/session/session-entries";
import {
	SessionManager,
	type SessionEntryWrite,
	type SessionEntryWritten,
} from "@oh-my-pi/pi-coding-agent/session/session-manager";
import { FileSessionStorage } from "@oh-my-pi/pi-coding-agent/session/session-storage";
import { parseJsonlLenient, TempDir } from "@oh-my-pi/pi-utils";
import { indexedStartupManager } from "./helpers/startup-write-backend";

function observeWrite(write: SessionEntryWrite) {
	const written = Promise.withResolvers<SessionEntryWritten>();
	const failed = Promise.withResolvers<Error>();
	const confirmations: SessionEntryWritten[] = [];
	write.subscribe(state => {
		if (state.status === "written") {
			confirmations.push({ sessionId: state.sessionId, sessionFile: state.sessionFile });
			written.resolve(state);
		} else if (state.status === "failed") {
			failed.resolve(state.error);
		}
	});
	return { written: written.promise, failed: failed.promise, confirmations };
}

function copies(text: string, id: string): SessionEntry[] {
	return parseJsonlLenient<SessionEntry>(text).filter(entry => entry.type === "custom_message" && entry.id === id);
}

afterEach(() => vi.restoreAllMocks());

describe("confirmed startup entry writes", () => {
	test("a fresh persistent entry forces materialization and reports the actual backing path", async () => {
		await using directory = await TempDir.create("omp-startup-receipt-fresh-");
		const manager = SessionManager.create(directory.path(), directory.join("sessions"), new FileSessionStorage());
		try {
			const { id, write } = manager.appendCustomMessageEntryWithWrite("startup.fresh", "startup context", false);
			const { written } = observeWrite(write);
			const target = await written;
			expect(target).toMatchObject({ sessionId: manager.getSessionId(), sessionFile: manager.getSessionFile() });
			expect(write.state).toMatchObject({ status: "written", attempts: 1 });
			expect(copies(await Bun.file(target.sessionFile).text(), id)).toHaveLength(1);
		} finally {
			await manager.close();
		}
	});

	test("a deferred append confirms only after its backend; a rejected append reports failure", async () => {
		await using directory = await TempDir.create("omp-startup-receipt-deferred-");
		const { manager, backend, storage } = await indexedStartupManager(directory.join("success"));
		const gate = Promise.withResolvers<void>();
		backend.holdNextAppend = gate;
		const { id, write } = manager.appendCustomMessageEntryWithWrite("startup.deferred", "held context", false);
		const observed = observeWrite(write);
		try {
			await backend.appendStarted.promise;
			const file = manager.getSessionFile()!;
			// The local index already counts the appended line; the backend has not accepted it.
			expect(storage.statSync(file).size).toBeGreaterThan(Buffer.byteLength(backend.files.get(file) ?? "", "utf8"));
			expect(write.state.status).toBe("pending");
			expect(observed.confirmations).toEqual([]);
			expect(copies(backend.files.get(file) ?? "", id)).toEqual([]);
			gate.resolve();
			await observed.written;
			expect(copies(backend.files.get(file) ?? "", id)).toHaveLength(1);
		} finally {
			gate.resolve();
			await manager.close();
		}

		const rejected = await indexedStartupManager(directory.join("failure"));
		rejected.backend.failAppends = 1;
		const lost = rejected.manager.appendCustomMessageEntryWithWrite("startup.rejected", "retry me", false);
		const failure = observeWrite(lost.write);
		try {
			const error = await failure.failed;
			expect(lost.write.state).toMatchObject({ status: "failed", attempts: 1, error });
			expect(failure.confirmations).toEqual([]);
			expect(copies(rejected.backend.files.get(rejected.manager.getSessionFile()!) ?? "", lost.id)).toEqual([]);
		} finally {
			lost.write.dispose();
			// The manager latches the rejected append, so its close reports that failure.
			await expect(rejected.manager.close()).rejects.toThrow("Transient startup backing append failure");
		}
	});

	test("authoritative recovery replaces a latched writer and confirms the same entry once", async () => {
		await using directory = await TempDir.create("omp-startup-receipt-recovery-");
		const { manager, backend } = await indexedStartupManager(directory.path());
		backend.failAppends = 1;
		const { id, write } = manager.appendCustomMessageEntryWithWrite("startup.recovery", "retained context", false);
		const observed = observeWrite(write);
		try {
			await observed.failed;
			await manager.recoverPersistenceFromCurrentState();
			const target = await observed.written;
			await manager.recoverPersistenceFromCurrentState();
			expect(observed.confirmations).toHaveLength(1);
			expect(write.state).toMatchObject({ status: "written", attempts: 2 });
			expect(manager.getEntries().filter(entry => entry.id === id)).toHaveLength(1);
			expect(copies(backend.files.get(target.sessionFile) ?? "", id)).toHaveLength(1);
		} finally {
			await manager.close();
		}
	});

	test("authoritative publish confirms a committed write whose acknowledgement was lost", async () => {
		await using directory = await TempDir.create("omp-startup-receipt-readback-");
		const storage = new FileSessionStorage();
		const manager = SessionManager.create(directory.path(), directory.join("sessions"), storage);
		vi.spyOn(storage, "writeLinesSync").mockImplementationOnce(() => {
			throw new Error("Initial startup write failed");
		});
		const { id, write } = manager.appendCustomMessageEntryWithWrite("startup.ack-lost", "retained context", false);
		const observed = observeWrite(write);
		const publish = storage.writeLinesAtomic.bind(storage);
		vi.spyOn(storage, "writeLinesAtomic").mockImplementationOnce(async (...args) => {
			await publish(...args);
			throw new Error("Acknowledgement lost after commit");
		});
		try {
			await observed.failed;
			await manager.recoverPersistenceFromCurrentState();
			const target = await observed.written;
			expect(observed.confirmations).toHaveLength(1);
			expect(copies(await Bun.file(target.sessionFile).text(), id)).toHaveLength(1);
		} finally {
			await manager.close();
		}
	});

	test("a deferring store without queued-write confirmation uses its owning async atomic publication", async () => {
		await using directory = await TempDir.create("omp-startup-receipt-atomic-only-");
		const { manager, backend, storage } = await indexedStartupManager(directory.path(), false);
		Object.defineProperty(storage, "confirmWrites", { value: undefined });
		const gate = Promise.withResolvers<void>();
		backend.holdNextWrite = gate;
		const { id, write } = manager.appendCustomMessageEntryWithWrite("startup.atomic-only", "held context", false);
		const observed = observeWrite(write);
		try {
			await backend.writeStarted.promise;
			expect(write.state.status).toBe("pending");
			expect(observed.confirmations).toEqual([]);
			expect(copies(backend.files.get(manager.getSessionFile()!) ?? "", id)).toEqual([]);
			gate.resolve();
			const target = await observed.written;
			expect(write.state).toMatchObject({ status: "written", attempts: 1 });
			expect(observed.confirmations).toHaveLength(1);
			expect(copies(backend.files.get(target.sessionFile) ?? "", id)).toHaveLength(1);
		} finally {
			gate.resolve();
			write.dispose();
			await manager.close();
		}
	});

	test("recovery keeps the retained entry when ownership moves its journal to a sibling", async () => {
		await using directory = await TempDir.create("omp-startup-receipt-relocated-");
		const storage = new FileSessionStorage();
		const manager = SessionManager.create(directory.path(), directory.join("sessions"), storage);
		vi.spyOn(storage, "writeLinesSync").mockImplementationOnce(() => {
			throw new Error("Initial startup write failed");
		});
		const { id, write } = manager.appendCustomMessageEntryWithWrite("startup.relocated", "retained context", false);
		const observed = observeWrite(write);
		const originalId = manager.getSessionId();
		const originalFile = manager.getSessionFile();
		try {
			await observed.failed;
			// Closing gives up the original journal's lease without dropping its entries.
			await expect(manager.close()).rejects.toThrow("Initial startup write failed");
			const claim = storage.claimSession.bind(storage);
			vi.spyOn(storage, "claimSession").mockImplementation((sessionId, file) =>
				sessionId === originalId ? null : claim(sessionId, file),
			);
			expect(write.isRetained).toBe(true);
			await manager.recoverPersistenceFromCurrentState(write);
			const target = await observed.written;
			expect(target.sessionId).not.toBe(originalId);
			expect(target.sessionFile).not.toBe(originalFile);
			expect(manager.getEntries().filter(entry => entry.id === id)).toHaveLength(1);
			expect(copies(await Bun.file(target.sessionFile).text(), id)).toHaveLength(1);
			expect(observed.confirmations).toHaveLength(1);
		} finally {
			write.dispose();
			await manager.close();
		}
	});

	test("an entry recorded during a fenced rewrite waits for the later publication that actually contains it", async () => {
		await using directory = await TempDir.create("omp-startup-receipt-fenced-");
		const { manager, backend } = await indexedStartupManager(directory.path());
		const rewriteGate = Promise.withResolvers<void>();
		const appendGate = Promise.withResolvers<void>();
		backend.writeStarted = Promise.withResolvers<void>();
		backend.holdNextWrite = rewriteGate;
		const rewrite = manager.rewriteEntries();
		let tracked: SessionEntryWrite | undefined;
		try {
			await backend.writeStarted.promise;
			backend.writeStarted = Promise.withResolvers<void>();
			backend.holdNextWrite = appendGate;
			const { id, write } = manager.appendCustomMessageEntryWithWrite("startup.fenced", "late context", false);
			tracked = write;
			const observed = observeWrite(write);
			expect(observed.confirmations).toEqual([]);
			rewriteGate.resolve();
			await backend.writeStarted.promise;
			expect(write.state.status).toBe("pending");
			expect(observed.confirmations).toEqual([]);
			expect(copies(backend.files.get(manager.getSessionFile()!) ?? "", id)).toEqual([]);
			appendGate.resolve();
			const target = await observed.written;
			await rewrite;
			expect(copies(backend.files.get(target.sessionFile) ?? "", id)).toHaveLength(1);
		} finally {
			rewriteGate.resolve();
			appendGate.resolve();
			tracked?.dispose();
			await rewrite;
			await manager.close();
		}
	});

	test("a nonpersistent manager refuses before retaining an entry or claiming a backing write", () => {
		const manager = SessionManager.inMemory();
		expect(() => manager.appendCustomMessageEntryWithWrite("startup.memory", "context", false)).toThrow(
			"persistent session",
		);
		expect(manager.getEntries().filter(entry => entry.type === "custom_message")).toEqual([]);
	});
});
