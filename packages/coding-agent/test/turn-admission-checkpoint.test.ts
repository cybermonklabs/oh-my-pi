import { expect, it, spyOn } from "bun:test";
import { renameSync, unlinkSync } from "node:fs";
import type { UserMessage } from "@oh-my-pi/pi-ai";
import { IndexedSessionStorage } from "@oh-my-pi/pi-coding-agent/session/indexed-session-storage";
import type { CustomMessage } from "@oh-my-pi/pi-coding-agent/session/messages";
import {
	SessionManager,
	SessionPersistenceIndeterminateError,
} from "@oh-my-pi/pi-coding-agent/session/session-manager";
import {
	FileSessionStorage,
	MemorySessionStorage,
	SessionWriteConflictError,
} from "@oh-my-pi/pi-coding-agent/session/session-storage";
import { checkpointTurnWake, restoreTurnWakes } from "@oh-my-pi/pi-coding-agent/session/turn-admission";
import { sessionMessagePersistenceKey } from "@oh-my-pi/pi-coding-agent/session/turn-persistence";
import { TempDir } from "@oh-my-pi/pi-utils";

it.each(["flush", "publish"] as const)("restores one parked wake after a failed checkpoint %s", async fault => {
	await using dir = await TempDir.create("@omp-turn-admission-checkpoint-");
	const storage = new FileSessionStorage();
	const store = SessionManager.create(dir.path(), dir.path(), storage);
	const file = store.getSessionFile();
	if (!file) throw new Error("Expected a session file");
	const reopen = () => SessionManager.open(file, dir.path(), undefined, { throwIfMissing: true });
	const unrelated = store.appendCustomEntry("unrelated", { value: "keep me" });
	const result = {
		role: "custom",
		customType: "job-result",
		content: "Completed background job",
		display: true,
		timestamp: 1,
		attribution: "agent",
		details: { jobId: "build" },
	} satisfies CustomMessage;
	const wake: CustomMessage = { ...result };
	const failure = new Error("injected checkpoint write failure");
	if (fault === "flush") {
		spyOn(store, "flush").mockRejectedValueOnce(failure);
	} else {
		// Fail the write containing the wake, not the initial file creation.
		const write = storage.writeTextAtomic.bind(storage);
		let armed = true;
		spyOn(storage, "writeTextAtomic").mockImplementation(async (path, body, options) => {
			if (armed && body.includes(result.content)) {
				armed = false;
				throw failure;
			}
			await write(path, body, options);
		});
	}

	let detailsAfterFailure: unknown;
	try {
		await expect(checkpointTurnWake(store, [wake])).rejects.toThrow(failure.message);
		detailsAfterFailure = structuredClone(wake.details);
		await checkpointTurnWake(store, [wake]);
	} finally {
		await store.close();
	}

	const reopened = await reopen();
	try {
		const parked = restoreTurnWakes(reopened);
		expect(parked).toHaveLength(1);
		expect(parked[0]).toMatchObject({
			...result,
			details: { jobId: "build", turnAdmissionWake: expect.any(String) },
		});
		expect(detailsAfterFailure).toEqual({ jobId: "build" });
		expect(reopened.getEntry(unrelated)).toMatchObject({ customType: "unrelated", data: { value: "keep me" } });
		reopened.appendCustomMessageEntry(wake.customType, wake.content, wake.display, {
			turnAdmissionWake: "other-wake",
		});
		expect(restoreTurnWakes(reopened)).toEqual(parked);
		reopened.appendCustomMessageEntry(wake.customType, wake.content, wake.display, wake.details);
	} finally {
		await reopened.close();
	}

	const consumed = await reopen();
	try {
		expect(restoreTurnWakes(consumed)).toEqual([]);
	} finally {
		await consumed.close();
	}
});

function wakeBatch() {
	const notification = {
		role: "user",
		attribution: "agent",
		content: [{ type: "text", text: "[MCP notification] server reports a changed resource" }],
		timestamp: 2,
	} satisfies UserMessage;
	return [
		{
			role: "custom",
			customType: "job-result",
			content: "first result",
			display: true,
			timestamp: 1,
			attribution: "agent",
			details: { jobId: "first" },
		},
		notification,
		{
			role: "custom",
			customType: "job-result",
			content: "last result",
			display: false,
			timestamp: 3,
			attribution: "user",
			details: { jobId: "last" },
		},
	] satisfies [CustomMessage, UserMessage, CustomMessage];
}

it("appends one hot checkpoint record and restores and consumes mixed wake roles in order", async () => {
	await using dir = await TempDir.create("@omp-turn-admission-checkpoint-");
	const storage = new FileSessionStorage();
	const store = SessionManager.create(dir.path(), dir.path(), storage);
	const file = store.getSessionFile();
	if (!file) throw new Error("Expected a session file");
	const messages = wakeBatch();
	const expected = structuredClone(messages);
	try {
		store.appendCustomEntry("independent", { text: "before checkpoint" });
		await store.ensureOnDisk();
		const before = await storage.readText(file);
		const atomicRewrite = spyOn(storage, "writeTextAtomic");
		const syncRewrite = spyOn(storage, "writeTextSync");
		const append = spyOn(storage, "appendChecked");
		await checkpointTurnWake(store, messages);
		expect(append).toHaveBeenCalledTimes(1);
		expect(append).toHaveBeenCalledWith(file, expect.any(String), Buffer.byteLength(before));
		expect(atomicRewrite).not.toHaveBeenCalled();
		expect(syncRewrite).not.toHaveBeenCalled();
		const bytes = await storage.readText(file);
		expect(bytes.startsWith(before)).toBe(true);
		expect(bytes.slice(before.length).trimEnd().split("\n")).toHaveLength(1);
	} finally {
		await store.close();
	}

	const reopen = () => SessionManager.open(file, dir.path(), undefined, { throwIfMissing: true });
	const reopened = await reopen();
	try {
		const parked = restoreTurnWakes(reopened);
		expect(parked).toMatchObject(expected);
		expect(parked).toHaveLength(3);
		reopened.appendMessage(expected[1]); // An unmarked user message with the same payload consumes nothing.
		expect(restoreTurnWakes(reopened)).toEqual(parked);
		for (const message of parked) {
			if (message.role === "custom") {
				reopened.appendCustomMessageEntry(message.customType, message.content, message.display, message.details);
			} else if (message.role === "user") {
				reopened.appendMessage(message);
			}
		}
	} finally {
		await reopened.close();
	}
	const consumed = await reopen();
	try {
		expect(restoreTurnWakes(consumed)).toEqual([]);
	} finally {
		await consumed.close();
	}
});

it.each(["deleted", "replaced"] as const)(
	"refuses a checkpoint when the hot journal is %s before append",
	async fault => {
		await using dir = await TempDir.create("@omp-turn-admission-checkpoint-");
		const storage = new FileSessionStorage();
		const store = SessionManager.create(dir.path(), dir.path(), storage);
		const file = store.getSessionFile();
		if (!file) throw new Error("Expected a session file");
		const messages = wakeBatch();
		const expected = structuredClone(messages);
		const replacementStore = SessionManager.create(dir.path(), dir.path(), storage);
		const replacement = replacementStore.getSessionFile();
		if (!replacement) throw new Error("Expected a replacement session file");
		replacementStore.appendCustomEntry("replacement", "Another session owns these bytes");
		await replacementStore.ensureOnDisk();
		await replacementStore.close();
		const replacementText = await storage.readText(replacement);
		let rejection: unknown;
		try {
			store.appendCustomEntry("independent", "keep this");
			await store.ensureOnDisk();
			const before = await storage.readText(file);
			expect(Buffer.byteLength(replacementText)).not.toBe(Buffer.byteLength(before));
			const append = storage.appendChecked.bind(storage);
			spyOn(storage, "appendChecked").mockImplementationOnce((path, line, expectedSize) => {
				if (fault === "deleted") unlinkSync(file);
				else renameSync(replacement, file);
				return append(path, line, expectedSize);
			});
			rejection = await checkpointTurnWake(store, messages).catch(error => error);
			expect(rejection).toBeInstanceOf(
				fault === "deleted" ? SessionWriteConflictError : SessionPersistenceIndeterminateError,
			);
			expect(messages).toEqual(expected);
			expect(restoreTurnWakes(store)).toEqual([]);
			if (fault === "replaced") {
				expect(await storage.readText(file)).toBe(replacementText);
			} else {
				expect(await storage.readText(file)).toBe(before);
				await checkpointTurnWake(store, messages);
				const reopened = await SessionManager.open(file, dir.path(), undefined, { throwIfMissing: true });
				try {
					expect(restoreTurnWakes(reopened)).toHaveLength(3);
				} finally {
					await reopened.close();
				}
			}
		} finally {
			await store.close().catch(error => {
				if (error !== rejection || fault !== "replaced") throw error;
			});
		}
	},
);

it.each(["refused", "written", "indeterminate"] as const)(
	"does not issue a receipt for a %s hot append and keeps concurrent entries on retry",
	async fault => {
		await using dir = await TempDir.create("@omp-turn-admission-checkpoint-");
		const storage = new FileSessionStorage();
		const store = SessionManager.create(dir.path(), dir.path(), storage);
		const file = store.getSessionFile();
		if (!file) throw new Error("Expected a session file");
		const root = store.appendCustomEntry("independent", { text: "before checkpoint" });
		const messages = wakeBatch();
		const expected = structuredClone(messages);
		const writing = Promise.withResolvers<void>();
		const release = Promise.withResolvers<void>();
		const failure = new Error("injected tail refusal");
		try {
			await store.ensureOnDisk();
			const append = storage.appendChecked.bind(storage);
			spyOn(storage, "appendChecked").mockImplementationOnce(async (path, line, expectedSize) => {
				if (fault !== "refused") await append(path, line, expectedSize);
				writing.resolve();
				await release.promise;
				throw failure;
			});
			const write = storage.writeTextAtomic.bind(storage);
			const repair =
				fault === "indeterminate"
					? spyOn(storage, "writeTextAtomic").mockImplementation(async (path, body, options) => {
							if (!body.includes("first result")) throw new Error("injected repair refusal");
							await write(path, body, options);
						})
					: undefined;
			const checkpoint = checkpointTurnWake(store, messages);
			expect(await Promise.race([writing.promise.then(() => "append"), checkpoint.then(() => "receipt")])).toBe(
				"append",
			);
			expect(messages).toEqual(expected);
			const retained = store.appendCustomEntry("independent", { text: "during checkpoint" });
			release.resolve();
			if (fault === "indeterminate") {
				await expect(checkpoint).rejects.toBeInstanceOf(SessionPersistenceIndeterminateError);
				await expect(store.flush()).rejects.toBeInstanceOf(SessionPersistenceIndeterminateError);
				expect(await storage.readText(file)).toContain("first result");
				repair?.mockRestore();
				await store.recoverPersistenceFromCurrentState();
			} else {
				await expect(checkpoint).rejects.toThrow(failure.message);
			}
			expect(messages).toEqual(expected);
			expect(await storage.readText(file)).not.toContain("first result");
			expect(store.getEntry(retained)?.parentId).toBe(root);
			await checkpointTurnWake(store, messages);
			const reopened = await SessionManager.open(file, dir.path(), undefined, { throwIfMissing: true });
			try {
				expect(reopened.getEntry(retained)).toMatchObject({ data: { text: "during checkpoint" }, parentId: root });
				expect(restoreTurnWakes(reopened)).toMatchObject(expected);
				expect(restoreTurnWakes(reopened)).toHaveLength(3);
			} finally {
				await reopened.close();
			}
		} finally {
			release.resolve();
			await store.close();
		}
	},
);

it("keeps a requeued message on its first checkpoint even when calls overlap", async () => {
	await using dir = await TempDir.create("@omp-turn-admission-checkpoint-");
	const storage = new FileSessionStorage();
	const store = SessionManager.create(dir.path(), dir.path(), storage);
	const file = store.getSessionFile();
	if (!file) throw new Error("Expected a session file");
	const [wake] = wakeBatch();
	const rewrite = spyOn(storage, "writeTextAtomic");
	try {
		await Promise.all([checkpointTurnWake(store, [wake]), checkpointTurnWake(store, [wake])]);
		expect(rewrite).toHaveBeenCalledTimes(1); // The cold checkpoint creates the journal.
		const bytes = await storage.readText(file);
		await checkpointTurnWake(store, [wake]);
		expect(await storage.readText(file)).toBe(bytes);
		expect(restoreTurnWakes(store)).toHaveLength(1);
		store.appendCustomMessageEntry(wake.customType, wake.content, wake.display, wake.details);
		expect(restoreTurnWakes(store)).toEqual([]);
	} finally {
		await store.close();
	}
});

it("does not deduplicate identical user notifications with different wake receipts", () => {
	const [, notification] = wakeBatch();
	const first = { ...notification, turnAdmissionWake: "batch:0" };
	const second = { ...notification, turnAdmissionWake: "batch:1" };
	const firstKey = sessionMessagePersistenceKey(first);
	expect(firstKey).not.toBeUndefined();
	expect(firstKey).not.toBe(sessionMessagePersistenceKey(notification));
	expect(firstKey).not.toBe(sessionMessagePersistenceKey(second));
	expect(firstKey).toBe(sessionMessagePersistenceKey({ ...first }));
});

it("rolls back a remote checked publish that committed before its acknowledgement failed", async () => {
	await using dir = await TempDir.create("@omp-turn-admission-checkpoint-");
	const remote = new MemorySessionStorage();
	const failure = new Error("remote publish acknowledgement lost");
	let refuseReadback = false;
	let refuse = true;
	let blindAppends = 0;
	const storage = new IndexedSessionStorage({
		async init() {},
		async loadIndex() {
			return [];
		},
		async readFull(path) {
			if (refuseReadback) {
				refuseReadback = false;
				throw new Error("remote publish could not verify its acknowledgement");
			}
			return remote.existsSync(path) ? remote.readText(path) : null;
		},
		readSlices: (path, prefix, suffix) => remote.readTextSlices(path, prefix, suffix),
		async writeFull(path, body, _mtime, _title, expectedSize) {
			await remote.writeTextAtomic(path, body, { expectedSize });
			if (refuse && body.includes("first result")) {
				refuse = false;
				refuseReadback = true;
				throw failure;
			}
		},
		async append(path, line) {
			blindAppends++;
			remote.appendSync(path, line);
		},
		updateSessionTitle: (path, title) => remote.updateSessionTitle(path, title),
		truncate: path => remote.writeText(path, ""),
		async remove(paths) {
			for (const path of paths) await remote.unlink(path);
		},
		move: (from, to) => remote.rename(from, to),
	});
	await storage.initialize();
	const store = SessionManager.create(dir.path(), dir.path(), storage);
	const file = store.getSessionFile();
	if (!file) throw new Error("Expected a session file");
	try {
		store.appendCustomEntry("independent", "kept");
		await store.ensureOnDisk();
		const before = await remote.readText(file);
		const messages = wakeBatch();
		expect(await checkpointTurnWake(store, messages).catch(error => error)).toBe(failure);
		expect(blindAppends).toBe(0);
		expect(await remote.readText(file)).toBe(before);
		await checkpointTurnWake(store, messages);
		expect(blindAppends).toBe(0);
		const reopened = await SessionManager.open(file, dir.path(), storage, { throwIfMissing: true });
		try {
			expect(restoreTurnWakes(reopened)).toHaveLength(3);
		} finally {
			await reopened.close();
		}
	} finally {
		await store.close();
	}
});
