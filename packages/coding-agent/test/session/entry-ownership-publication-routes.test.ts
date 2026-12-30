import { appendFileSync } from "node:fs";
import * as fs from "node:fs/promises";
import * as path from "node:path";
import { expect, it, spyOn } from "bun:test";
import { registerMessageCacheInvalidator } from "@oh-my-pi/pi-agent-core/compaction/message-cache";
import { TempDir, withTimeout } from "@oh-my-pi/pi-utils";
import { SessionManager, SessionPersistenceIndeterminateError } from "../../src/session/session-manager";
import {
	FileSessionStorage,
	onSessionWriterRelease,
	SessionWriteConflictError,
	type WriteTextAtomicOptions,
} from "../../src/session/session-storage";

class StorageGate {
	readonly entered = Promise.withResolvers<string>();
	readonly outcome = Promise.withResolvers<Error | undefined>();

	async wait(file: string): Promise<void> {
		this.entered.resolve(file);
		const error = await this.outcome.promise;
		if (error) throw error;
	}
}

class PausedFileStorage extends FileSessionStorage {
	atomic: StorageGate | undefined;
	drop: StorageGate | undefined;
	reading: { file: string; gate: StorageGate } | undefined;
	renameGate: StorageGate | undefined;

	override async rename(from: string, to: string): Promise<void> {
		const pause = this.renameGate;
		this.renameGate = undefined;
		if (pause) await pause.wait(from);
		await super.rename(from, to);
	}
	lost: string | undefined;

	override async writeTextAtomic(file: string, text: string, options?: WriteTextAtomicOptions): Promise<void> {
		const pause = this.atomic;
		this.atomic = undefined;
		if (pause) await pause.wait(file);
		await super.writeTextAtomic(file, text, options);
	}

	override async deleteSessionWithArtifacts(file: string): Promise<void> {
		const pause = this.drop;
		this.drop = undefined;
		if (pause) await pause.wait(file);
		await super.deleteSessionWithArtifacts(file);
	}

	override async readText(file: string): Promise<string> {
		const read = this.reading;
		if (read?.file === file) {
			this.reading = undefined;
			await read.gate.wait(file);
		}
		return super.readText(file);
	}

	sessionClaimLost(id: string): boolean {
		return id === this.lost;
	}
}

const entered = (gate: StorageGate, label: string) => withTimeout(gate.entered.promise, 5_000, label);
const user = (content: string) => ({ role: "user" as const, content, timestamp: 1 });

it("A47 and A48 apply load draft prune and patch without notifying cache subscribers", async () => {
	using dir = TempDir.createSync("@omp-load-draft-observers-");
	const storage = new FileSessionStorage();
	const manager = SessionManager.create(dir.path(), dir.path(), storage);
	const source = SessionManager.create(dir.path(), dir.path(), storage);
	const old = manager.appendMessage(user("old journal"));
	const tool = source.appendMessage({
		role: "toolResult",
		toolCallId: "fixture-tool-id",
		toolName: "read",
		content: [{ type: "text", text: "before prune" }],
		isError: false,
		timestamp: 1,
	});
	const patched = source.appendMessage(user("before patch"));
	await source.ensureOnDisk();
	source.recordToolResultPrunes([{ entryId: tool, notice: "draft prune", prunedAt: 2 }]);
	await source.patchEntries([{ entryId: patched, message: { content: "draft patch" } }]);
	const targetFile = source.getSessionFile()!;
	const targetLeaf = source.getLeafId();
	await source.close();
	const seen: unknown[] = [];
	const unsubscribe = registerMessageCacheInvalidator(message => {
		if (
			(message.role === "toolResult" && message.toolCallId === "fixture-tool-id") ||
			(message.role === "user" && message.content === "draft patch")
		) {
			seen.push([message.role, manager.getLeafId()]);
		}
	});
	try {
		expect(manager.getLeafId()).toBe(old);
		await manager.setSessionFile(targetFile);
		expect(manager.getLeafId()).toBe(targetLeaf);
		const toolEntry = manager.getEntry(tool);
		if (toolEntry?.type !== "message" || toolEntry.message.role !== "toolResult")
			throw new Error("missing tool result");
		expect(toolEntry.message.content).toEqual([{ type: "text", text: "draft prune" }]);
		expect(toolEntry.message.prunedAt).toBe(2);
		const patchedEntry = manager.getEntry(patched);
		if (patchedEntry?.type !== "message" || patchedEntry.message.role !== "user") throw new Error("missing user");
		expect(patchedEntry.message.content).toBe("draft patch");
		expect(seen).toEqual([]);
	} finally {
		unsubscribe();
		await manager.close();
	}
});

for (const failedLoad of [false, true]) {
	it(`A65 releases the old claim on schedule and observes ${failedLoad ? "failed" : "successful"} switch settlement`, async () => {
		using dir = TempDir.createSync("@omp-switch-writer-observer-");
		const storage = new PausedFileStorage();
		const manager = SessionManager.create(dir.path(), dir.path(), storage);
		const source = SessionManager.create(dir.path(), dir.path(), storage);
		const oldLeaf = manager.appendMessage(user("old"));
		const nextLeaf = source.appendMessage(user("next"));
		await manager.ensureOnDisk();
		await source.ensureOnDisk();
		const oldFile = manager.getSessionFile()!;
		const newFile = source.getSessionFile()!;
		const oldId = manager.getSessionId();
		expect(storage.claimSession(oldId, oldFile, { writer: true })).toBeNull();
		await source.close();
		const observed: unknown[][] = [];
		const unsubscribe = onSessionWriterRelease(before => {
			if (before === oldFile) observed.push([manager.getSessionFile(), manager.getLeafId()]);
		});
		const pause = new StorageGate();
		storage.reading = { file: newFile, gate: pause };
		const switching = manager.setSessionFile(newFile).catch(error => error);
		try {
			expect(await entered(pause, "read new file")).toBe(newFile);
			expect(manager.getSessionFile()).toBe(oldFile);
			expect(manager.getLeafId()).toBe(oldLeaf);
			const competing = storage.claimSession(oldId, oldFile, { writer: true });
			expect(competing).toBeFunction();
			expect(observed).toEqual([]);
			pause.outcome.resolve(failedLoad ? new Error("refused switch fixture") : undefined);
			const result = await switching;
			expect(result).toEqual(failedLoad ? expect.any(Error) : undefined);
			expect(observed).toEqual([failedLoad ? [oldFile, oldLeaf] : [newFile, nextLeaf]]);
			unsubscribe();
			competing?.();
		} finally {
			pause.outcome.resolve();
			unsubscribe();
			await switching;
			await manager.close();
		}
	});
}

it("A59 and A60 deliver the relinked retained row before skipped repair and never replay it", async () => {
	using dir = TempDir.createSync("@omp-retained-hook-skip-");
	const storage = new PausedFileStorage();
	const manager = SessionManager.create(dir.path(), dir.path(), storage);
	const parent = manager.appendMessage(user("durable parent"));
	await manager.ensureOnDisk();
	const file = manager.getSessionFile()!;
	const stagedWrite = new StorageGate();
	const heldDrop = new StorageGate();
	const rejectedDropRewrite = new StorageGate();
	storage.atomic = stagedWrite;
	storage.drop = heldDrop;
	const delivered: unknown[][] = [];
	manager.onEntryAppended = entry =>
		delivered.push([entry.id, entry.parentId, manager.getLeafId(), manager.getEntry(staged!)]);
	let staged: string | undefined;
	const batch = manager
		.appendEntriesAtomically(() => {
			staged = manager.appendCustomEntry("staged");
		})
		.catch(error => error);
	let drop: Promise<unknown> | undefined;
	try {
		expect(await entered(stagedWrite, "staged replacement")).toBe(file);
		const retained = manager.appendCustomEntry("retained");
		drop = manager.dropSession(file).catch(error => error);
		stagedWrite.outcome.resolve(new Error("refused staged replacement"));
		expect(await batch).toMatchObject({ message: "refused staged replacement" });
		expect(await entered(heldDrop, "drop held after rollback")).toBe(file);
		expect(manager.getEntry(staged!)).toBeUndefined();
		expect(manager.getEntry(retained)?.parentId).toBe(parent);
		expect((await storage.readText(file)).includes(retained)).toBe(false);
		expect(delivered).toEqual([[retained, parent, retained, undefined]]);
		await manager.recoverPersistenceFromCurrentState();
		expect(delivered).toHaveLength(1);
		storage.atomic = rejectedDropRewrite;
		heldDrop.outcome.resolve(new Error("refused drop fixture"));
		expect(await entered(rejectedDropRewrite, "failed-drop replacement")).toBe(file);
		rejectedDropRewrite.outcome.resolve(new Error("refused failed-drop replacement"));
		expect(await drop).toMatchObject({ message: "refused drop fixture" });
		expect(delivered).toHaveLength(1);
		await manager.recoverPersistenceFromCurrentState();
		expect(delivered).toEqual([[retained, parent, retained, undefined]]);
		expect(await storage.readText(file)).toContain(retained);
		await manager.recoverPersistenceFromCurrentState();
		expect(delivered).toHaveLength(1);
	} finally {
		stagedWrite.outcome.resolve();
		heldDrop.outcome.resolve();
		rejectedDropRewrite.outcome.resolve();
		await batch;
		await drop;
		await manager.close();
	}
});

it("delivers retained and later live rows while a failed drop's replacement is paused", async () => {
	using dir = TempDir.createSync("@omp-retained-hook-rewrite-");
	const storage = new (class extends PausedFileStorage {
		readonly defersSyncPublish = true;
	})();
	const manager = SessionManager.create(dir.path(), dir.path(), storage);
	const parent = manager.appendMessage(user("durable parent"));
	await manager.ensureOnDisk();
	const file = manager.getSessionFile()!;
	const stagedWrite = new StorageGate();
	const heldDrop = new StorageGate();
	const replacement = new StorageGate();
	storage.atomic = stagedWrite;
	storage.drop = heldDrop;
	const delivered: string[] = [];
	manager.onEntryAppended = entry => delivered.push(entry.id);
	const batch = manager.appendEntriesAtomically(() => manager.appendCustomEntry("staged")).catch(error => error);
	let drop: Promise<unknown> | undefined;
	try {
		expect(await entered(stagedWrite, "staged replacement")).toBe(file);
		const retained = manager.appendMessage(user("retained"));
		drop = manager.dropSession(file).catch(error => error);
		stagedWrite.outcome.resolve(new Error("staged replacement refused"));
		expect(await batch).toMatchObject({ message: "staged replacement refused" });
		expect(await entered(heldDrop, "drop held after rollback")).toBe(file);
		expect(manager.getEntry(retained)?.parentId).toBe(parent);
		expect(await storage.readText(file)).not.toContain(retained);
		const beforeRepair = delivered.slice();
		storage.atomic = replacement;
		heldDrop.outcome.resolve(new Error("drop refused"));
		expect(await entered(replacement, "automatic replacement")).toBe(file);
		expect(await storage.readText(file)).not.toContain(retained);
		const duringRepair = delivered.slice();
		const later = manager.appendMessage(user("later"));
		expect(storage.readTextSync(file)).not.toContain(retained);
		expect(delivered).toEqual([retained, later]);
		replacement.outcome.resolve();
		expect(await drop).toMatchObject({ message: "drop refused" });
		await manager.flush();
		const body = await storage.readText(file);
		expect(body).toContain(retained);
		expect(body).toContain(later);
		expect(beforeRepair).toEqual([retained]);
		expect(duringRepair).toEqual([retained]);
		expect(delivered).toEqual([retained, later]);
		await manager.recoverPersistenceFromCurrentState();
		expect(delivered).toEqual([retained, later]);
	} finally {
		for (const gate of [stagedWrite, heldDrop, replacement]) gate.outcome.resolve();
		await batch;
		await drop;
		await manager.close();
	}
});

for (const repairRefused of [false, true]) {
	it(`A69 and A70 withhold the moved destination until ${repairRefused ? "refused" : "successful"} repair settles`, async () => {
		using dir = TempDir.createSync("@omp-repair-notice-");
		const storage = new PausedFileStorage();
		const manager = SessionManager.create(dir.path(), dir.path(), storage);
		const root = manager.appendMessage(user("root"));
		await manager.ensureOnDisk();
		const source = manager.getSessionFile()!;
		const sourceId = manager.getSessionId();
		const initial = new StorageGate();
		const repair = new StorageGate();
		storage.atomic = initial;
		const seenNotices: unknown[][] = [];
		const seenPaths: unknown[][] = [];
		const lateNotices: unknown[][] = [];
		const errors: unknown[] = [];
		const stopNotice = manager.onPersistenceNotice(notice =>
			seenNotices.push([notice.from, notice.to, manager.getLeafId()]),
		);
		const stopPath = manager.onSessionFileChanged(() =>
			seenPaths.push([manager.getSessionFile(), manager.getLeafId()]),
		);
		const stopError = manager.onPersistenceError(error => errors.push(error));
		let stopLate: (() => void) | undefined;
		let staged: string | undefined;
		const batch = manager
			.appendEntriesAtomically(() => {
				staged = manager.appendCustomEntry("staged");
			})
			.catch(error => error);
		try {
			expect(await entered(initial, "staged source write")).toBe(source);
			const retained = manager.appendCustomEntry("retained");
			storage.lost = sourceId;
			storage.atomic = repair;
			initial.outcome.resolve(new Error("refused provisional batch"));
			const destination = await entered(repair, "authoritative sibling body");
			expect(destination).not.toBe(source);
			expect(manager.getSessionFile()).toBe(destination);
			expect(manager.getEntry(staged!)).toBeUndefined();
			expect(manager.getEntry(retained)?.parentId).toBe(root);
			stopLate = manager.onPersistenceNotice(notice =>
				lateNotices.push([notice.from, notice.to, manager.getLeafId()]),
			);
			expect(seenNotices).toEqual([]);
			expect(seenPaths).toEqual([]);
			expect(lateNotices).toEqual([]);
			expect(errors).toEqual([]);
			repair.outcome.resolve(repairRefused ? new Error("refused sibling repair") : undefined);
			await batch;
			expect(seenNotices).toEqual([[source, destination, retained]]);
			expect(lateNotices).toEqual(seenNotices);
			expect(seenPaths).toEqual([[destination, retained]]);
			if (repairRefused) {
				expect(manager.getPersistenceFailure()).toBeInstanceOf(Error);
				expect(errors).toHaveLength(1);
				await manager.recoverPersistenceFromCurrentState();
			}
			expect(await storage.readText(destination)).toContain(retained);
		} finally {
			initial.outcome.resolve();
			repair.outcome.resolve();
			stopLate?.();
			stopNotice();
			stopPath();
			stopError();
			await batch;
			await manager.close();
		}
	});
}

it("A77 through A80 prepare branch and uncaptured restore data before nested notice catch-up", async () => {
	using dir = TempDir.createSync("@omp-caller-preparation-observer-");
	const storage = new PausedFileStorage();
	const manager = SessionManager.create(dir.path(), dir.path(), storage);
	const root = manager.appendMessage(user("root"));
	await manager.ensureOnDisk();
	const beforeMove = manager.getSessionFile();
	storage.lost = manager.getSessionId();
	await manager.recoverPersistenceFromCurrentState();
	const prior = manager.appendCustomEntry("move marker");
	const afterMove = manager.getSessionFile();
	expect(afterMove).not.toBe(beforeMove);
	storage.lost = undefined;
	const caller: unknown[][] = [];
	const catches: unknown[][] = [];
	const probe = (label: string) => {
		caller.push([label, manager.getLeafId(), manager.getSessionFile()]);
		const stop = manager.onPersistenceNotice(notice => {
			catches.push([label, manager.getLeafId(), manager.getSessionFile(), notice.to]);
		});
		stop();
	};
	class Report {
		constructor(readonly label: string) {}
		toJSON(key: string) {
			probe(this.label);
			return { key };
		}
	}
	try {
		const branch = manager.branchWithSummary(root, "summary", {
			get read() {
				probe("branch getter");
				return new Report("branch serializer");
			},
		});
		expect(manager.getLeafId()).toBe(branch);
		expect(manager.getEntry(branch)?.parentId).toBe(root);
		const other = SessionManager.inMemory();
		const restoredLeaf = other.appendCustomEntry("restore target");
		const state = other.captureState();
		manager.restoreState({
			...state,
			get entries() {
				probe("restore spread");
				return [
					{
						type: "custom" as const,
						id: restoredLeaf,
						parentId: null,
						timestamp: new Date(0).toISOString(),
						customType: "restore target",
						get data() {
							probe("restore entry spread");
							return {
								get nested() {
									probe("restore nested getter");
									return new Report("restore serializer");
								},
							};
						},
					},
				];
			},
		});
		expect(manager.getLeafId()).toBe(restoredLeaf);
		expect(JSON.parse(JSON.stringify(manager.getEntry(restoredLeaf)))).toMatchObject({
			data: { nested: { key: "nested" } },
		});
		expect(caller).toEqual([
			["branch getter", prior, afterMove],
			["branch serializer", prior, afterMove],
			["restore spread", branch, afterMove],
			["restore entry spread", branch, afterMove],
			["restore nested getter", branch, afterMove],
			["restore serializer", branch, afterMove],
		]);
		expect(catches).toEqual(caller.map(row => [...row, afterMove]));
		manager.restoreState(state);
		expect(caller).toHaveLength(6);
	} finally {
		await manager.close();
	}
});

it("A34 and A75 deliver an indeterminate repair and its catch-up only after rollback settles", async () => {
	using dir = TempDir.createSync("@omp-repair-error-observer-");
	const storage = new PausedFileStorage();
	const manager = SessionManager.create(dir.path(), dir.path(), storage);
	const root = manager.appendMessage(user("root"));
	await manager.ensureOnDisk();
	const expected = new Error("refused batch producer");
	const repair = new StorageGate();
	storage.atomic = repair;
	const early: unknown[][] = [];
	const late: unknown[][] = [];
	let staged: string | undefined;
	let retained: string | undefined;
	const stopEarly = manager.onPersistenceError(error => {
		early.push([error, manager.getLeafId(), manager.getEntry(staged!)]);
	});
	let stopLate: (() => void) | undefined;
	const batch = manager
		.appendEntriesAtomically(() => {
			staged = manager.appendCustomEntry("discard staged");
			queueMicrotask(() => {
				retained = manager.appendCustomEntry("retained after rollback");
			});
			throw expected;
		})
		.catch(error => error);
	try {
		expect(await entered(repair, "authoritative repair after a throwing producer")).toBe(manager.getSessionFile()!);
		expect(manager.getEntry(staged!)).toBeUndefined();
		expect(manager.getPersistenceFailure()).toBe(expected);
		stopLate = manager.onPersistenceError(error => {
			late.push([error, manager.getLeafId(), manager.getEntry(staged!)]);
		});
		expect(late).toEqual([]);
		expect(early).toEqual([]);
		expect(manager.getEntry(retained!)?.parentId).toBe(root);
		repair.outcome.resolve(new Error("refused authoritative repair"));
		const failed = await batch;
		expect(failed).toBeInstanceOf(Error);
		expect(failed).not.toBe(expected);
		expect(manager.getPersistenceFailure()).toBe(failed);
		expect(early).toEqual([[failed, retained, undefined]]);
		expect(late).toEqual([[failed, retained, undefined]]);
		await manager.recoverPersistenceFromCurrentState();
	} finally {
		repair.outcome.resolve();
		stopLate?.();
		stopEarly();
		await batch;
		await manager.close();
	}
});

it("A76 replays an existing persistence notice only when the pending batch is settled", async () => {
	using dir = TempDir.createSync("@omp-notice-catch-up-batch-");
	const storage = new PausedFileStorage();
	const manager = SessionManager.create(dir.path(), dir.path(), storage);
	manager.appendMessage(user("before move"));
	await manager.ensureOnDisk();
	const source = manager.getSessionFile()!;
	storage.lost = manager.getSessionId();
	await manager.recoverPersistenceFromCurrentState();
	storage.lost = undefined;
	await manager.flush();
	const destination = manager.getSessionFile()!;
	expect(destination).not.toBe(source);
	const pause = new StorageGate();
	storage.atomic = pause;
	const seen: unknown[][] = [];
	const batch = manager.appendEntriesAtomically(() => manager.appendCustomEntry("batch title availability"));
	let unsubscribe: (() => void) | undefined;
	try {
		expect(await entered(pause, "atomic replacement on destination")).toBe(destination);
		unsubscribe = manager.onPersistenceNotice(notice => {
			seen.push([notice.from, notice.to, manager.getLeafId(), manager.captureState().durable?.count]);
		});
		expect(seen).toEqual([]);
		pause.outcome.resolve();
		const committed = await batch;
		expect(seen).toEqual([[source, destination, committed, manager.getEntries().length]]);
	} finally {
		pause.outcome.resolve();
		unsubscribe?.();
		await batch;
		await manager.close();
	}
});

it("delivers batch hooks in row order when the first hook appends a child", async () => {
	using dir = TempDir.createSync("@omp-batch-hook-append-");
	const manager = SessionManager.create(dir.path(), dir.path(), new FileSessionStorage());
	manager.appendMessage(user("root"));
	await manager.ensureOnDisk();
	const seen: string[] = [];
	let a!: string;
	let b!: string;
	let c: string | undefined;
	manager.onEntryAppended = entry => {
		seen.push(entry.id);
		if (entry.id === a) c = manager.appendCustomEntry("observer child");
	};
	try {
		await manager.appendEntriesAtomically(() => {
			a = manager.appendCustomEntry("first row");
			b = manager.appendCustomEntry("second row");
		});
		expect(seen).toEqual([a, b, c!]);
		expect(manager.getEntry(c!)?.parentId).toBe(b);
		expect(manager.getLeafId()).toBe(c!);
	} finally {
		await manager.close();
	}
});

for (const change of ["replace", "clear", "reassign"] as const) {
	it(`retires pending append calls when the first live callback changes the slot (${change})`, async () => {
		using dir = TempDir.createSync("@omp-live-append-slot-");
		const manager = SessionManager.create(dir.path(), dir.path(), new FileSessionStorage());
		const root = manager.appendMessage(user("root"));
		await manager.ensureOnDisk();
		const old: string[] = [];
		const next: string[] = [];
		let a!: string;
		let b!: string;
		let c!: string;
		const callback = (entry: { id: string }) => {
			old.push(entry.id);
			if (entry.id !== a) return;
			manager.onEntryAppended = undefined;
			if (change === "replace") manager.onEntryAppended = nextEntry => next.push(nextEntry.id);
			if (change === "reassign") manager.onEntryAppended = callback;
			c = manager.appendCustomEntry("callback successor");
		};
		manager.onEntryAppended = callback;
		try {
			await manager.appendEntriesAtomically(() => {
				a = manager.appendCustomEntry("first");
				b = manager.appendCustomEntry("second");
			});
			expect(old).toEqual(change === "reassign" ? [a, c] : [a]);
			expect(next).toEqual(change === "replace" ? [c] : []);
			expect(manager.getEntries().map(entry => [entry.id, entry.parentId])).toEqual([
				[root, null],
				[a, root],
				[b, a],
				[c, b],
			]);
		} finally {
			await manager.close();
		}
	});
}

it("admits a title slot update before a title hook starts a later rename", async () => {
	using dir = TempDir.createSync("@omp-nested-title-hook-");
	const storage = new FileSessionStorage();
	const manager = SessionManager.create(dir.path(), dir.path(), storage);
	manager.appendMessage(user("root"));
	await manager.ensureOnDisk();
	let nested: Promise<boolean> | undefined;
	const titles: string[] = [];
	manager.onEntryAppended = entry => {
		if (entry.type !== "title_change") return;
		titles.push(entry.title);
		if (entry.title === "outer title") nested = manager.setSessionName("inner title", "user");
	};
	try {
		await manager.setSessionName("outer title", "user");
		expect(await nested).toBe(true);
		await manager.flush();
		const reopened = await SessionManager.open(manager.getSessionFile()!, dir.path(), storage, {
			suppressBreadcrumb: true,
		});
		try {
			expect(reopened.getSessionName()).toBe("inner title");
			expect(reopened.getEntries().flatMap(entry => (entry.type === "title_change" ? [entry.title] : []))).toEqual(
				titles,
			);
			expect(titles).toEqual(["outer title", "inner title"]);
		} finally {
			await reopened.close();
		}
	} finally {
		await manager.close();
	}
});

it("A60 pre-batch recovery never replays a live row after repair and a later drop fail", async () => {
	using dir = TempDir.createSync("@omp-prebatch-repair-hook-");
	const storage = new PausedFileStorage();
	const manager = SessionManager.create(dir.path(), dir.path(), storage);
	const parent = manager.appendMessage(user("durable parent"));
	await manager.ensureOnDisk();
	const file = manager.getSessionFile()!;
	const stagedWrite = new StorageGate();
	const rollbackRepair = new StorageGate();
	const preflight = new StorageGate();
	const dropWrite = new StorageGate();
	const afterDrop = new StorageGate();
	storage.atomic = stagedWrite;
	const delivered: string[] = [];
	let retained!: string;
	let nested!: string;
	const stagedRefusal = new Error("staged publish refused");
	const repairRefusal = new Error("first rollback repair refused");
	manager.onEntryAppended = entry => {
		delivered.push(entry.id);
		if (entry.id === retained) nested = manager.appendCustomEntry("retained callback successor");
	};
	const batch = manager.appendEntriesAtomically(() => manager.appendCustomEntry("staged")).catch(error => error);
	let later: Promise<unknown> | undefined;
	let drop: Promise<unknown> | undefined;
	try {
		expect(await entered(stagedWrite, "first batch publish")).toBe(file);
		retained = manager.appendCustomEntry("retained");
		storage.atomic = rollbackRepair;
		stagedWrite.outcome.resolve(stagedRefusal);
		expect(await entered(rollbackRepair, "first repair")).toBe(file);
		expect(delivered).toEqual([retained, nested]);
		expect(manager.getEntry(nested)?.parentId).toBe(retained);
		expect(manager.getLeafId()).toBe(nested);
		expect(await storage.readText(file)).not.toContain(nested);
		rollbackRepair.outcome.resolve(repairRefusal);
		const latched = await batch;
		expect(latched).toBeInstanceOf(SessionPersistenceIndeterminateError);
		expect(latched.operationError).toBe(stagedRefusal);
		expect(latched.recoveryErrors).toContain(repairRefusal);
		expect(delivered).toEqual([retained, nested]);
		expect((await storage.readText(file)).includes(retained)).toBe(false);
		storage.atomic = preflight;
		let producerCalled = false;
		later = manager
			.appendEntriesAtomically(() => {
				producerCalled = true;
			})
			.catch(error => error);
		expect(await entered(preflight, "second pre-batch ensureOnDisk entered the write")).toBe(file);
		storage.drop = dropWrite;
		drop = manager.dropSession(file).catch(error => error);
		preflight.outcome.resolve(new Error("refused pre-batch ensureOnDisk"));
		expect(await later).toBe(latched);
		expect(producerCalled).toBe(false);
		expect(await entered(dropWrite, "drop holds repair")).toBe(file);
		expect(delivered).toEqual([retained, nested]);
		expect(manager.getEntry(retained)?.parentId).toBe(parent);
		storage.atomic = afterDrop;
		dropWrite.outcome.resolve(new Error("refused pending drop"));
		expect(await entered(afterDrop, "failed drop tries a rewrite")).toBe(file);
		afterDrop.outcome.resolve(new Error("refused automatic failed-drop body"));
		expect(await drop).toMatchObject({ message: "refused pending drop" });
		expect(delivered).toEqual([retained, nested]);
		expect((await storage.readText(file)).includes(retained)).toBe(false);
		await manager.recoverPersistenceFromCurrentState();
		expect(delivered).toEqual([retained, nested]);
		const body: { id: string; parentId?: string | null }[] = (await storage.readText(file))
			.trim()
			.split("\n")
			.map(line => JSON.parse(line));
		expect(body.filter(row => row.id === retained || row.id === nested).map(row => [row.id, row.parentId])).toEqual([
			[retained, parent],
			[nested, retained],
		]);
	} finally {
		for (const gate of [stagedWrite, rollbackRepair, preflight, dropWrite, afterDrop]) gate.outcome.resolve();
		await batch;
		await later;
		await drop;
		await manager.close();
	}
});

function addForeignPatch(file: string, entryId: string, content: string): string {
	const id = "abc12def";
	appendFileSync(
		file,
		`${JSON.stringify({
			type: "custom",
			customType: "entry_patch",
			id,
			parentId: entryId,
			timestamp: new Date(0).toISOString(),
			data: { patches: [{ entryId, message: { content } }] },
		})}\n`,
	);
	return id;
}

it("A74 delays asynchronous foreign cache delivery while a replacement batch is still active", async () => {
	using dir = TempDir.createSync("@omp-async-batch-replay-");
	const storage = new PausedFileStorage();
	const manager = SessionManager.create(dir.path(), dir.path(), storage);
	const root = manager.appendMessage(user("before foreign patch"));
	await manager.ensureOnDisk();
	const file = manager.getSessionFile()!;
	const held = manager.getEntry(root);
	if (held?.type !== "message" || held.message.role !== "user") throw new Error("missing user");
	const first = new StorageGate();
	const retry = new StorageGate();
	storage.atomic = first;
	const seen: unknown[][] = [];
	const stop = registerMessageCacheInvalidator(message => {
		if (message === held.message && message.role === "user") seen.push([message.content, manager.getLeafId()]);
	});
	let staged!: string;
	const batch = manager.appendEntriesAtomically(() => {
		staged = manager.appendCustomEntry("staged batch");
	});
	void batch.catch(() => undefined);
	try {
		expect(await entered(first, "first asynchronous replacement")).toBe(file);
		const foreign = addForeignPatch(file, root, "asynchronous foreign patch");
		storage.atomic = retry;
		first.outcome.resolve();
		expect(await entered(retry, "retry after asynchronous foreign read")).toBe(file);
		expect(held.message.content).toBe("asynchronous foreign patch");
		expect(manager.getEntry(foreign)).toBeDefined();
		expect(manager.getEntry(staged)).toBeDefined();
		expect(seen).toEqual([]);
		retry.outcome.resolve();
		await batch;
		expect(seen).toEqual([["asynchronous foreign patch", staged]]);
	} finally {
		first.outcome.resolve();
		retry.outcome.resolve();
		stop();
		await batch.catch(() => undefined);
		await manager.close();
	}
});

it("A73 delays synchronous foreign cache delivery on a refused relocation during a batch", async () => {
	using dir = TempDir.createSync("@omp-sync-batch-replay-");
	const storage = new PausedFileStorage();
	const workspace = dir.join("new-workspace");
	await fs.mkdir(workspace);
	const manager = SessionManager.create(dir.path(), dir.path(), storage);
	const root = manager.appendMessage(user("before foreign patch"));
	await manager.ensureOnDisk();
	const file = manager.getSessionFile()!;
	const held = manager.getEntry(root);
	if (held?.type !== "message" || held.message.role !== "user") throw new Error("missing user");
	const rename = new StorageGate();
	const write = new StorageGate();
	storage.renameGate = rename;
	const seen: unknown[][] = [];
	const stop = registerMessageCacheInvalidator(message => {
		if (message === held.message && message.role === "user") seen.push([message.content, manager.getLeafId()]);
	});
	const sync = storage.writeTextSync.bind(storage);
	const conflict = Promise.withResolvers<{ file: string; expected: number | null | undefined }>();
	const spy = spyOn(storage, "writeTextSync").mockImplementation((file, content, options) => {
		try {
			sync(file, content, options);
		} catch (error) {
			if (error instanceof SessionWriteConflictError) conflict.resolve({ file, expected: options?.expectedSize });
			throw error;
		}
	});
	const moving = manager.moveTo(workspace, path.join(workspace, "sessions")).catch(error => error);
	let batch: Promise<unknown> | undefined;
	try {
		expect(await entered(rename, "relocation rename did not pause")).toBe(file);
		storage.atomic = write;
		let staged!: string;
		batch = manager
			.appendEntriesAtomically(() => {
				staged = manager.appendCustomEntry("staged batch");
			})
			.catch(error => error);
		expect(await entered(write, "atomic replacement during relocation")).toBe(file);
		const foreign = addForeignPatch(file, root, "synchronous foreign patch");
		rename.outcome.resolve(new Error("fixture refused rename"));
		const refusal = await withTimeout(
			conflict.promise,
			5_000,
			"relocation retry did not hit the synchronous write conflict",
		);
		expect(refusal).toEqual({ file, expected: expect.any(Number) });
		expect(held.message.content).toBe("synchronous foreign patch");
		expect(manager.getEntry(foreign)).toBeDefined();
		expect(manager.getEntry(staged)).toBeDefined();
		expect(seen).toEqual([]);
		write.outcome.resolve();
		await batch;
		await moving;
		expect(seen).toHaveLength(1);
		expect(seen[0]?.[0]).toBe("synchronous foreign patch");
	} finally {
		rename.outcome.resolve();
		write.outcome.resolve();
		stop();
		spy.mockRestore();
		await moving;
		await batch;
		await manager.close();
	}
});

it("preserves the original cause of an uncoercible failure during authoritative repair", async () => {
	using dir = TempDir.createSync("@omp-repair-uncoercible-failure-");
	const cause = Object.create(null);
	const storage = new (class extends PausedFileStorage {
		refuseOwnershipProbe = false;
		override sessionClaimLost(id: string): boolean {
			if (this.refuseOwnershipProbe) {
				this.refuseOwnershipProbe = false;
				throw cause;
			}
			return super.sessionClaimLost(id);
		}
	})();
	const manager = SessionManager.create(dir.path(), dir.path(), storage);
	const originalLeaf = manager.appendMessage(user("durable parent"));
	await manager.ensureOnDisk();
	const errors: Error[] = [];
	const stop = manager.onPersistenceError(error => errors.push(error));
	const operationError = new Error("atomic producer refused");
	try {
		let caught: unknown;
		try {
			await manager.appendEntriesAtomically(() => {
				manager.appendCustomEntry("staged");
				storage.refuseOwnershipProbe = true;
				throw operationError;
			});
		} catch (error) {
			caught = error;
		}
		expect(storage.refuseOwnershipProbe).toBe(false);
		expect(caught).toBeInstanceOf(SessionPersistenceIndeterminateError);
		const failure = caught as SessionPersistenceIndeterminateError;
		expect(failure.operationError).toBe(operationError);
		expect(failure.recoveryErrors).toHaveLength(1);
		expect(failure.recoveryErrors[0]?.cause).toBe(cause);
		expect(errors).toEqual([failure]);
		expect(manager.getLeafId()).toBe(originalLeaf);
		await manager.recoverPersistenceFromCurrentState();
	} finally {
		stop();
		await manager.close().catch(() => undefined);
	}
});

it("finishes a live view's retained appends while deleting its old journal", async () => {
	using dir = TempDir.createSync("@omp-live-view-drop-");
	const storage = new PausedFileStorage();
	const manager = SessionManager.create(dir.path(), dir.path(), storage);
	const root = manager.appendMessage(user("root"));
	await manager.ensureOnDisk();
	const file = manager.getSessionFile()!;
	const session = manager.getSessionId();
	const stagedWrite = new StorageGate();
	const deleting = new StorageGate();
	storage.atomic = stagedWrite;
	storage.drop = deleting;
	const calls: [string, string | null][] = [];
	manager.onEntryAppended = entry => calls.push([entry.id, entry.parentId]);
	let staged!: string;
	const batch = manager
		.appendEntriesAtomically(() => {
			staged = manager.appendMessage(user("discarded"));
		})
		.catch(error => error);
	let drop: Promise<void> | undefined;
	try {
		await entered(stagedWrite, "staged replacement");
		const retained = manager.appendMessage(user("retained"));
		drop = manager.dropSession(file);
		stagedWrite.outcome.resolve(new Error("refused replacement fixture"));
		await entered(deleting, "pending deletion after rollback");
		const later = manager.appendMessage(user("later"));
		const last = manager.appendMessage(user("last"));
		expect(await batch).toMatchObject({ message: "refused replacement fixture" });
		expect(manager.getEntry(staged)).toBeUndefined();
		expect(calls).toEqual([
			[retained, root],
			[later, retained],
			[last, later],
		]);
		expect(storage.readTextSync(file)).not.toContain(retained);
		deleting.outcome.resolve();
		await drop;
		expect(manager.getSessionFile()).toBeUndefined();
		expect(manager.getSessionId()).toBe(session);
		expect(manager.getEntries().map(entry => entry.id)).toEqual([root, retained, later, last]);
		expect(calls).toHaveLength(3);
		expect(() => storage.statSync(file)).toThrow();
		manager.releaseRetainedEntries();
		expect(() => manager.snapshotForReplication()).toThrow("Session view has ended");
	} finally {
		stagedWrite.outcome.resolve();
		deleting.outcome.resolve();
		await batch;
		await drop;
		await manager.close();
	}
});

it("publishes each append through the memory-only batch fast path", async () => {
	const manager = SessionManager.inMemory();
	const seen: [string, string | null][] = [];
	manager.onEntryAppended = entry => seen.push([entry.id, manager.getLeafId()]);
	try {
		const [first, second] = await manager.appendEntriesAtomically(() => {
			const first = manager.appendMessage(user("first"));
			expect(seen).toEqual([[first, first]]);
			return [first, manager.appendMessage(user("second"))];
		});
		expect(seen).toEqual([
			[first, first],
			[second, second],
		]);
		expect(manager.getEntry(second)?.parentId).toBe(first);
	} finally {
		await manager.close();
	}
});

it("keeps a write rejection with a throwing prototype trap as the original repair cause", async () => {
	using dir = TempDir.createSync("@omp-repair-proxy-cause-");
	const trap = new Error("classification tried to inspect the thrown value");
	const rejection = new Proxy(
		{},
		{
			getPrototypeOf() {
				throw trap;
			},
		},
	);
	let rejectWrite = false;
	const storage = new (class extends FileSessionStorage {
		override async writeTextAtomic(file: string, text: string, options?: WriteTextAtomicOptions): Promise<void> {
			if (rejectWrite) throw rejection;
			await super.writeTextAtomic(file, text, options);
		}
	})();
	const manager = SessionManager.create(dir.path(), dir.path(), storage);
	manager.appendMessage(user("root"));
	await manager.ensureOnDisk();
	try {
		const file = manager.getSessionFile()!;
		const originalBody = storage.readTextSync(file);
		const differentBody = originalBody.replace('"content":"root"', '"content":"r00t"');
		expect(differentBody).not.toBe(originalBody);
		await Bun.write(file, differentBody);
		rejectWrite = true;
		const result = await manager.recoverPersistenceFromCurrentState().catch(error => error);
		expect(result).toBeInstanceOf(SessionPersistenceIndeterminateError);
		expect(result.recoveryErrors.some((error: Error) => error.cause === rejection)).toBe(true);
		expect(result.recoveryErrors).not.toContain(trap);
		rejectWrite = false;
		await manager.recoverPersistenceFromCurrentState();
		expect(storage.readTextSync(file)).toBe(originalBody);
	} finally {
		rejectWrite = false;
		await manager.close();
	}
});

for (const duplicate of [false, true]) {
	it(`rollback retains a replica with a ${duplicate ? "duplicate" : "distinct"} staged ID`, async () => {
		using dir = TempDir.createSync("@sol-live-retained-duplicate-");
		const storage = new PausedFileStorage();
		const manager = SessionManager.create(dir.path(), dir.path(), storage);
		const root = manager.appendMessage(user("persisted root"));
		await manager.ensureOnDisk();
		const gate = new StorageGate();
		storage.atomic = gate;
		const seen: string[] = [];
		manager.onEntryAppended = entry => {
			if (entry.type === "custom") seen.push(entry.customType);
		};
		let id = "";
		const refused = new Error("duplicate control batch refused");
		const batch = manager
			.appendEntriesAtomically(() => {
				id = manager.appendCustomEntry("staged");
			})
			.catch(error => error);
		try {
			const file = await entered(gate, "staged whole rewrite");
			const retainedId = duplicate ? id : "deca0001";
			manager.ingestReplicatedEntry({
				type: "custom",
				id: retainedId,
				parentId: root,
				timestamp: new Date(0).toISOString(),
				customType: "retained replica",
			});
			expect(
				manager
					.getEntries()
					.filter(entry => entry.id === id)
					.map(entry => entry.type === "custom" && entry.customType),
			).toEqual(duplicate ? ["staged", "retained replica"] : ["staged"]);
			const child = manager.appendMessage(user("successor of retained replica"));
			expect(manager.getEntry(child)?.parentId).toBe(retainedId);
			expect(seen).toEqual([]);
			gate.outcome.resolve(refused);
			expect(await batch).toBe(refused);
			const memory = manager
				.getEntries()
				.filter(entry => entry.id === retainedId)
				.map(entry => entry.type === "custom" && entry.customType);
			const stored = (await storage.readText(file))
				.split("\n")
				.filter(Boolean)
				.map(line => JSON.parse(line))
				.filter(entry => entry.id === retainedId)
				.map(entry => entry.customType);
			expect(memory).toEqual(["retained replica"]);
			expect(stored).toEqual(["retained replica"]);
			expect(seen).toEqual(["retained replica"]);
			expect(manager.getLeafId()).toBe(child);
			expect(manager.getBranch().map(entry => [entry.id, entry.parentId])).toEqual([
				[root, null],
				[retainedId, root],
				[child, retainedId],
			]);
		} finally {
			gate.outcome.resolve(undefined);
			await batch;
			await manager.close();
		}
	});
}
