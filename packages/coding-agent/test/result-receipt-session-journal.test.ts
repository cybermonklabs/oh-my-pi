import { describe, expect, it, spyOn } from "bun:test";
import * as fs from "node:fs";
import * as path from "node:path";
import type {
	PendingResultTransfer,
	ResultOwnerBinding,
	ResultOwnerIdentity,
} from "@oh-my-pi/pi-coding-agent/async/result-custody";
import type { AgentSession } from "@oh-my-pi/pi-coding-agent/session/agent-session";
import {
	IndexedSessionStorage,
	type SessionStorageIndexEntry,
} from "@oh-my-pi/pi-coding-agent/session/indexed-session-storage";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import { FileSessionStorage } from "@oh-my-pi/pi-coding-agent/session/session-storage";
import { MemoryBackend } from "./helpers/memory-session-backend";
import {
	diskResultCount,
	journalPath,
	queueCompletedResult,
	resultCount,
	resultSessionFixture,
	seedJournal,
} from "./helpers/result-receipt-session";
import { assistantMsg, userMsg } from "./utilities";

const LATE_RESULT = "JOURNAL_PAYLOAD_ACCEPTED_WHILE_COPY_IS_UNCONFIRMED";

const RESULT = "JOURNAL_CUSTODY_PAYLOAD";

async function readSession(file: string) {
	return SessionManager.open(file, path.dirname(file), undefined, { suppressBreadcrumb: true, throwIfMissing: true });
}

describe("independent journal authority", () => {
	for (const invalid of [
		"same header and witness at an untransferred path",
		"right path and header with witness off branch",
	] as const) {
		it(`refuses ${invalid} and still delivers after the authorized branch is reopened`, async () => {
			await using f = await resultSessionFixture();
			const store = f.persistent();
			const { user } = await seedJournal(store);
			const witness = store.appendMessage(assistantMsg("Verified launch witness"));
			await store.flush();
			const file = journalPath(store);
			const header = store.getSessionId();
			const liveJournal = store.getJournal();
			const authorized = f.attach(store);
			const ownerBinding = authorized.captureResultOwnerBinding?.();
			await authorized.dispose();
			const originalBytes = await Bun.file(file).text();
			let impostorPath = file;
			if (invalid === "same header and witness at an untransferred path") {
				impostorPath = f.temp.join("untransferred-copy.jsonl");
				await Bun.write(impostorPath, originalBytes);
			} else {
				const editor = await readSession(file);
				editor.branch(user);
				editor.appendMessage(assistantMsg("Unrelated branch without the launch witness"));
				await editor.close();
			}
			const wrongStore = await readSession(impostorPath);
			const wrong = f.attach(wrongStore);
			expect(wrongStore.getJournal()).not.toBe(liveJournal);
			expect(wrongStore.getSessionId()).toBe(header);
			expect(wrongStore.getBranch().some(entry => entry.id === witness)).toBe(impostorPath !== file);
			f.jobs.publishCompleted("task", RESULT, { text: RESULT }, { id: RESULT, ownerId: f.ownerId, ownerBinding });
			await f.pump(wrong);
			expect(resultCount(wrongStore, RESULT)).toBe(0);
			await wrong.dispose();
			if (impostorPath === file) await Bun.write(file, originalBytes);
			const reopened = await readSession(file);
			expect(reopened.getJournal()).not.toBe(liveJournal);
			expect(reopened.getSessionId()).toBe(header);
			expect(reopened.getBranch().some(entry => entry.id === witness)).toBe(true);
			await f.pump(f.attach(reopened));
			expect(resultCount(reopened, RESULT)).toBe(1);
		});
	}
});

it("holds a result on a same-reset sibling until its launch branch is selected", async () => {
	await using f = await resultSessionFixture();
	const store = f.persistent();
	const { user, leaf: launch } = await seedJournal(store);
	store.branch(user);
	const sibling = store.appendMessage(assistantMsg("A separate answer to the same request"));
	await store.flush();
	store.branch(launch);
	const session = f.attach(store);
	const binding = session.captureResultOwnerBinding();
	expect(binding?.witness).toEqual({ kind: "entry", entryId: launch });
	const producer = f.producer(RESULT);
	expect(producer.job.ownerBinding?.witness).toEqual(binding?.witness);

	await session.navigateTree(sibling, { summarize: false });
	expect(store.getLeafId()).toBe(sibling);
	expect(session.captureResultOwnerBinding()?.owner.conversation).toEqual(binding?.owner.conversation);
	await producer.complete();
	await f.pump(session);
	expect(resultCount(store, RESULT), "result reached the sibling without its launch entry").toBe(0);

	await session.navigateTree(launch, { summarize: false });
	await f.pump(session);
	expect(resultCount(store, RESULT, true)).toBe(1);
	expect(resultCount(store, RESULT)).toBe(1);
});

describe("result witnesses before the resume cut", () => {
	for (const navigation of ["stay", "switch to sibling"] as const) {
		it(`verifies the original launch branch when the receiver will ${navigation}`, async () => {
			await using f = await resultSessionFixture();
			const original = f.persistent();
			await seedJournal(original);
			const reset = original.appendResetBoundary();
			const user = original.appendMessage(userMsg("A request after the reset"));
			const launch = original.appendMessage(assistantMsg("Launch from this branch"));
			original.branch(user);
			const sibling = original.appendMessage(assistantMsg("A sibling that did not launch the job"));
			original.branch(launch);
			await original.flush();
			const source = f.attach(original);
			const binding = source.captureResultOwnerBinding();
			expect(binding?.witness).toEqual({ kind: "entry", entryId: launch });
			expect(binding?.owner.conversation).toMatchObject({ resetEntryId: reset });

			// Place the launch and reset outside the reader's 512 KiB suffix window.
			for (let i = 0; i < 150; i++) {
				original.appendMessage(userMsg(`Archived request ${i} ${"word ".repeat(750)}`));
				original.appendMessage(assistantMsg(`Archived answer ${i} ${"word ".repeat(750)}`));
			}
			const cut = original.appendMessage(userMsg("The kept request"));
			original.appendMessage(assistantMsg("The kept answer"));
			const compaction = original.getEntry(
				original.appendCompaction("A summary of the old conversation", undefined, cut, 1000),
			);
			expect(Boolean(compaction?.type === "compaction" && compaction.resume?.ids)).toBe(true);
			const file = journalPath(original);
			await f.close(source);
			expect(Bun.file(file).size).toBeGreaterThan(1024 * 1024);

			const store = await SessionManager.open(file, path.dirname(file), new FileSessionStorage(), {
				suppressBreadcrumb: true,
				throwIfMissing: true,
			});
			const readStarted = Promise.withResolvers<void>();
			const allowRead = Promise.withResolvers<void>();
			const inspect = store.inspectResultJournal.bind(store);
			const watch = spyOn(store, "inspectResultJournal").mockImplementation(async (...args) => {
				const proof = await inspect(...args).catch(error => {
					readStarted.reject(error);
					throw error;
				});
				readStarted.resolve();
				await allowRead.promise;
				return proof;
			});
			try {
				expect(store.isHistoryLoaded(), "the fixture did not open through its compaction tail").toBe(false);
				const receiver = f.attach(store);
				expect(store.isHistoryLoaded()).toBe(false);
				expect(store.getLoadedBranch().some(entry => entry.id === launch || entry.id === reset)).toBe(false);
				expect(receiver.captureResultOwnerBinding()?.owner.conversation).toEqual(binding?.owner.conversation);
				expect(watch).toHaveBeenCalledTimes(0);
				const jobId = f.jobs.publishCompleted(
					"task",
					RESULT,
					{ text: RESULT },
					{ id: RESULT, ownerId: f.ownerId, ownerBinding: binding },
				);
				await readStarted.promise;
				expect(f.jobs.getResultCustodyState(f.jobs.getJob(jobId)!)).toEqual({ kind: "held" });
				if (navigation === "switch to sibling") {
					await receiver.navigateTree(sibling, { summarize: false });
					expect(store.getLeafId()).toBe(sibling);
				}
				allowRead.resolve();
				await f.pump(receiver);
				if (navigation === "switch to sibling") {
					expect(resultCount(store, RESULT)).toBe(0);
					await receiver.navigateTree(launch, { summarize: false });
					await f.pump(receiver);
				} else {
					expect(store.isHistoryLoaded()).toBe(false);
					await store.loadHistory();
				}
				expect(resultCount(store, RESULT, true)).toBe(1);
				expect(resultCount(store, RESULT)).toBe(1);
			} finally {
				allowRead.resolve();
				watch.mockRestore();
			}
		});
	}
});

it("moves custody to the sibling when the session loses its writer claim", async () => {
	await using f = await resultSessionFixture();
	const storage = new FileSessionStorage();
	const subscribed = Promise.withResolvers<() => void>();
	const claim = storage.claimSession.bind(storage);
	const claimWatch = spyOn(storage, "claimSession").mockImplementation((id, file, options) => {
		const release = claim(id, file, options);
		if (release && options?.onLost) subscribed.resolve(options.onLost);
		return release;
	});
	try {
		const store = SessionManager.create(f.temp.path(), f.temp.join("move-off"), storage);
		const { leaf } = await seedJournal(store);
		const source = journalPath(store);
		const session = f.attach(store);
		const queued = await queueCompletedResult(f, session, RESULT);
		try {
			const loseWriterClaim = await subscribed.promise;
			loseWriterClaim();
			const movedTo = journalPath(store);
			expect(movedTo).not.toBe(source);
			await store.flush();
			await session.dispose();
			queued.release();
			const reopened = await readSession(movedTo);
			expect(reopened.getBranch().some(entry => entry.id === leaf)).toBe(true);
			await f.pump(f.attach(reopened));
			expect(await diskResultCount(source, f.temp.path(), RESULT)).toBe(0);
			expect(await diskResultCount(movedTo, f.temp.path(), RESULT)).toBe(1);
		} finally {
			queued.release();
		}
	} finally {
		claimWatch.mockRestore();
	}
});

describe("ordinary result-key relocation", () => {
	for (const outcome of [
		"success",
		"refused forward rename",
		"artifact failure and occupied inverse destination",
		"unproved relocation",
	] as const) {
		it(`${outcome} delivers only at the proved location`, async () => {
			await using f = await resultSessionFixture();
			const storage = new FileSessionStorage();
			const store = SessionManager.create(f.temp.path(), f.temp.join("journal"), storage);
			const { leaf } = await seedJournal(store);
			const header = store.getSessionId();
			const source = journalPath(store);
			const originalBytes = await Bun.file(source).text();
			const targetDir = f.temp.join("target-journal");
			const target = path.join(targetDir, path.basename(source));
			const other = SessionManager.create(f.temp.path(), f.temp.join("unrelated"));
			const otherWitness = other.appendMessage(userMsg("Other writer at the reused location"));
			await other.ensureOnDisk();
			const otherId = other.getSessionId();
			const otherBytes = await Bun.file(journalPath(other)).text();
			await other.close();
			const originalJournal = store.getJournal();
			const session = f.attach(store);
			const queued = await queueCompletedResult(f, session, RESULT);
			const failedInverse =
				outcome === "artifact failure and occupied inverse destination" || outcome === "unproved relocation";
			try {
				const artifactDirectory = source.slice(0, -".jsonl".length);
				const renameJournal = storage.rename.bind(storage);
				const rename = fs.promises.rename.bind(fs.promises);
				let refusedRename: { from: string; to: string; code: string } | undefined;
				const renameFault = spyOn(storage, "rename").mockImplementation(async (from, to) => {
					const forward = outcome === "refused forward rename" && from === source && to === target;
					const inverse = failedInverse && from === target && to === source;
					if (forward || inverse) {
						expect(await Bun.file(to).text()).toBe(otherBytes);
						const code = forward ? "EACCES" : "EEXIST";
						refusedRename = { from, to, code };
						throw Object.assign(new Error(`journal relocation refused: ${code}`), { code });
					}
					await renameJournal(from, to);
				});
				const artifactFault = spyOn(fs.promises, "rename").mockImplementation(async (from, to) => {
					if (!failedInverse || from !== artifactDirectory) {
						return rename(from, to);
					}
					expect(await Bun.file(source).exists()).toBe(false);
					expect(await Bun.file(target).exists()).toBe(true);
					await Bun.write(source, otherBytes);
					if (outcome === "unproved relocation") await Bun.write(target, otherBytes);
					throw Object.assign(new Error("artifact relocation denied"), { code: "EACCES" });
				});
				try {
					if (outcome === "refused forward rename") {
						await Bun.write(target, otherBytes);
						await expect(session.moveSession(f.temp.path(), targetDir)).rejects.toThrow(/EACCES/);
						expect(refusedRename).toEqual({ from: source, to: target, code: "EACCES" });
					} else if (failedInverse) {
						await Bun.write(path.join(artifactDirectory, "artifact.txt"), "owned artifact");
						await expect(session.moveSession(f.temp.path(), targetDir)).rejects.toThrow(/EEXIST/);
						expect(refusedRename).toEqual({ from: target, to: source, code: "EEXIST" });
					} else {
						await session.moveSession(f.temp.path(), targetDir);
						await Bun.write(source, otherBytes);
					}
				} finally {
					artifactFault.mockRestore();
					renameFault.mockRestore();
				}
				const confirmed = outcome === "refused forward rename" ? source : target;
				const unrelated = confirmed === source ? target : source;
				expect(store.getJournal()).toBe(originalJournal);
				expect(await Bun.file(unrelated).text()).toBe(otherBytes);
				const liveFileAfterMove = journalPath(store);
				await session.dispose();
				queued.release();
				if (outcome === "unproved relocation") {
					expect(await Bun.file(source).text()).toBe(otherBytes);
					expect(await Bun.file(target).text()).toBe(otherBytes);
					await Bun.write(source, originalBytes);
					const sourceReopened = await readSession(source);
					const receiver = f.attach(sourceReopened);
					await f.pump(receiver);
					expect(resultCount(sourceReopened, RESULT)).toBe(0);
					await receiver.dispose();
					await Bun.write(target, originalBytes);
					const targetReopened = await readSession(target);
					await f.pump(f.attach(targetReopened));
					expect(await diskResultCount(source, f.temp.path(), RESULT)).toBe(0);
					expect(await diskResultCount(target, f.temp.path(), RESULT)).toBe(1);
					return;
				}
				const atWrongLocation = await readSession(unrelated);
				expect(atWrongLocation.getSessionId()).toBe(otherId);
				expect(atWrongLocation.getEntry(otherWitness)).toBeDefined();
				const wrong = f.attach(atWrongLocation);
				await f.pump(wrong);
				expect(resultCount(atWrongLocation, RESULT)).toBe(0);
				await wrong.dispose();
				const atConfirmedLocation = await readSession(confirmed);
				expect(atConfirmedLocation.getSessionId()).toBe(header);
				expect(atConfirmedLocation.getBranch().some(entry => entry.id === leaf)).toBe(true);
				expect(liveFileAfterMove).toBe(confirmed);
				await f.pump(f.attach(atConfirmedLocation));
				expect(await diskResultCount(unrelated, f.temp.path(), RESULT)).toBe(0);
				expect(await diskResultCount(confirmed, f.temp.path(), RESULT)).toBe(1);
			} finally {
				queued.release();
			}
		});
	}
});

class GatedCopyBackend extends MemoryBackend {
	source: string | undefined;
	readonly offeredCopy = Promise.withResolvers<{ file: string; content: string }>();
	readonly releaseCopy = Promise.withResolvers<void>();
	readonly fault: Error;
	#copyFile: string | undefined;
	constructor(readonly outcome: "lost acknowledgement" | "definite refusal") {
		super();
		this.fault = new Error(`copy publication: ${outcome}`);
	}

	override async loadIndex(): Promise<SessionStorageIndexEntry[]> {
		return [...this.sessions].map(([file, contents]) => ({
			path: file,
			size: Buffer.byteLength(contents),
			mtimeMs: 0,
		}));
	}

	override async readSlices(file = "", prefixBytes = 0, suffixBytes = 0): Promise<[string, string, undefined]> {
		const bytes = Buffer.from(this.sessions.get(file) ?? "");
		const suffix = suffixBytes > 0 ? bytes.subarray(-suffixBytes).toString("utf8") : "";
		return [bytes.subarray(0, prefixBytes).toString("utf8"), suffix, undefined];
	}

	override async writeFull(file: string, content: string): Promise<void> {
		if (this.source === undefined || file === this.source || !file.endsWith(".jsonl")) {
			return super.writeFull(file, content);
		}
		if (this.#copyFile === undefined) {
			this.#copyFile = file;
			if (this.outcome === "lost acknowledgement") await super.writeFull(file, content);
			this.offeredCopy.resolve({ file, content });
			await this.releaseCopy.promise;
		}
		if (file !== this.#copyFile) throw new Error(`Unexpected second copy publication at ${file}`);
		throw this.fault;
	}

	override async append(file: string, line: string): Promise<void> {
		if (this.source !== undefined && file === this.#copyFile) {
			await this.releaseCopy.promise;
			throw this.fault;
		}
		await super.append(file, line);
	}
}

describe("indexed continuation publication", () => {
	for (const outcome of ["lost acknowledgement", "definite refusal"] as const) {
		it(`freezes delivery across detach and resolves the selected copy after ${outcome}`, async () => {
			await using f = await resultSessionFixture();
			const backend = new GatedCopyBackend(outcome);
			const storage = new IndexedSessionStorage(backend);
			await storage.initialize();
			const original = SessionManager.create(f.temp.path(), f.temp.join("indexed"), storage);
			const { leaf } = await seedJournal(original);
			const excluded = original.appendMessage(userMsg("This later turn is excluded by the selected copy"));
			await original.flush();
			const source = journalPath(original);
			const session = f.attach(original);
			const queued = await queueCompletedResult(f, session, RESULT);
			const capture = session as AgentSession & { captureResultOwnerBinding?(): ResultOwnerBinding | undefined };
			const ownerBinding = capture.captureResultOwnerBinding?.();
			const jobs = f.jobs as typeof f.jobs & {
				getPendingResultTransfers?(owner: ResultOwnerIdentity): PendingResultTransfer[];
			};
			const publication = { id: LATE_RESULT, ownerId: f.ownerId, ownerBinding };
			const independentStore = f.persistent();
			const { leaf: impostorWitness } = await seedJournal(independentStore);
			const impostorHeader = independentStore.getSessionId();
			const impostorBytes = await Bun.file(journalPath(independentStore)).text();
			await independentStore.close();
			backend.source = source;
			const checkPublicationError = (error: unknown) => {
				if (error !== backend.fault && !(error instanceof AggregateError && error.errors.includes(backend.fault))) {
					throw error;
				}
			};
			const branch = session.fork(leaf).catch(checkPublicationError);
			const { file, content } = await Promise.race([
				backend.offeredCopy.promise,
				branch.then(() => backend.offeredCopy.promise),
			]);
			let detach: Promise<void> | undefined;
			try {
				expect(file).not.toBe(source);
				expect(content).toContain(`"id":"${leaf}"`);
				expect(content).not.toContain(`"id":"${excluded}"`);
				if (ownerBinding) {
					expect(jobs.getPendingResultTransfers?.(ownerBinding.owner)).toEqual([
						expect.objectContaining({
							target: expect.objectContaining({
								owner: expect.objectContaining({
									conversation: expect.objectContaining({ journalPath: file }),
								}),
								witness: { kind: "entry", entryId: leaf },
							}),
						}),
					]);
				}
				const jobId = f.jobs.publishCompleted("task", LATE_RESULT, { text: LATE_RESULT }, publication);
				expect(f.jobs.getJob(jobId)?.status).toBe("completed");
				await f.jobs.drainDeliveries({ timeoutMs: 500 });
				expect(session.yieldQueue.hasDeliverable("async-result")).toBe(false);
				expect(resultCount(original, RESULT)).toBe(0);
				expect(resultCount(original, LATE_RESULT)).toBe(0);
				detach = f.close(session).catch(checkPublicationError);
			} finally {
				backend.releaseCopy.resolve();
				try {
					await Promise.all([branch, detach ?? f.close(session).catch(checkPublicationError)]);
					await storage.drain().catch(checkPublicationError);
				} finally {
					queued.release();
				}
			}
			backend.source = undefined;
			const confirmed = outcome === "lost acknowledgement" ? file : source;
			const accepted = backend.sessions.get(confirmed);
			if (!accepted) throw new Error(`The backend did not persist ${confirmed}`);
			expect(backend.sessions.has(file)).toBe(outcome === "lost acknowledgement");
			await backend.writeFull(file, impostorBytes);
			const open = async (filename: string) => {
				const independentStorage = new IndexedSessionStorage(backend);
				await independentStorage.initialize();
				return SessionManager.open(filename, path.dirname(filename), independentStorage, {
					suppressBreadcrumb: true,
					throwIfMissing: true,
				});
			};
			const impostor = await open(file);
			expect(impostor.getSessionId()).toBe(impostorHeader);
			expect(impostor.getBranch().some(entry => entry.id === impostorWitness)).toBe(true);
			const wrong = f.attach(impostor);
			await f.pump(wrong);
			expect(resultCount(impostor, RESULT)).toBe(0);
			expect(resultCount(impostor, LATE_RESULT)).toBe(0);
			await wrong.dispose();
			if (confirmed === file) await backend.writeFull(file, accepted);
			const verified = await open(confirmed);
			expect(verified.getBranch().some(entry => entry.id === leaf)).toBe(true);
			expect(verified.getBranch().some(entry => entry.id === excluded)).toBe(confirmed === source);
			await f.pump(f.attach(verified));
			expect(resultCount(verified, LATE_RESULT)).toBe(1);
			expect(resultCount(verified, RESULT)).toBe(1);
			const other = await open(confirmed === file ? source : file);
			try {
				expect(resultCount(other, RESULT)).toBe(0);
				expect(resultCount(other, LATE_RESULT)).toBe(0);
			} finally {
				await other.close();
			}
		});
	}
});
