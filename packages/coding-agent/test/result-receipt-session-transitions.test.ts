import { describe, expect, it } from "bun:test";
import * as fs from "node:fs/promises";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import {
	diskResultCount,
	journalPath,
	queueCompletedResult,
	resultCount,
	resultSessionFixture,
	seedJournal,
} from "./helpers/result-receipt-session";
import { assistantMsg, userMsg } from "./utilities";

const OUTGOING = "OUTGOING_RECEIPT_PAYLOAD";
const INCOMING = "INCOMING_RECEIPT_PAYLOAD";

describe("result custody across conversation transitions", () => {
	it("reattaches after /new and /resume and writes only to the original journal", async () => {
		await using f = await resultSessionFixture();
		const store = f.persistent();
		await seedJournal(store);
		const session = f.attach(store);
		const originalFile = journalPath(store);
		const originalJournal = store.getJournal();
		const queued = await queueCompletedResult(f, session, OUTGOING);
		try {
			expect(await session.newSession()).toBe(true);
			await seedJournal(store);
			const newFile = journalPath(store);
			expect(newFile).not.toBe(originalFile);
			queued.release();
			await f.pump(session);
			expect(resultCount(store, OUTGOING)).toBe(0);
			expect(await session.switchSession(originalFile)).toBe(true);
			expect(store.getJournal()).not.toBe(originalJournal);
			await f.pump(session);
			expect(await diskResultCount(newFile, f.temp.path(), OUTGOING)).toBe(0);
			expect(await diskResultCount(originalFile, f.temp.path(), OUTGOING)).toBe(1);
		} finally {
			queued.release();
		}
	});

	for (const action of [
		"/new without /resume",
		"persistent /clear",
		"in-memory /clear",
		"two in-memory /new calls",
	] as const) {
		it(`${action} leaves the outgoing result held and outside the new conversation`, async () => {
			await using f = await resultSessionFixture();
			const memory = action === "in-memory /clear" || action === "two in-memory /new calls";
			const store = memory ? SessionManager.inMemory(f.temp.path()) : f.persistent();
			await seedJournal(store);
			const session = f.attach(store);
			const queued = await queueCompletedResult(f, session, OUTGOING);
			try {
				if (action === "persistent /clear" || action === "in-memory /clear") {
					expect(await session.resetSessionContext()).toBeDefined();
				} else {
					expect(await session.newSession()).toBe(true);
				}
				queued.release();
				await f.pump(session);
				expect(resultCount(store, OUTGOING)).toBe(0);
				if (action === "two in-memory /new calls") {
					expect(await session.newSession()).toBe(true);
					await f.pump(session);
					expect(resultCount(store, OUTGOING)).toBe(0);
				}
				expect(f.jobs.getResultCustodyState(queued.job)).toEqual({ kind: "held" });
			} finally {
				queued.release();
			}
		});
	}

	it("control: /new still cancels an unfinished owner job", async () => {
		await using f = await resultSessionFixture();
		const session = f.attach(SessionManager.inMemory(f.temp.path()));
		const running = Promise.withResolvers<AbortSignal>();
		const cancelled = Promise.withResolvers<void>();
		f.jobs.register(
			"task",
			"unfinished across new",
			async ({ signal }) => {
				signal.addEventListener("abort", () => cancelled.resolve(), { once: true });
				running.resolve(signal);
				await cancelled.promise;
				return "CANCELLED_JOB_MUST_NOT_PUBLISH";
			},
			{ ownerId: f.ownerId },
		);
		const signal = await running.promise;
		try {
			expect(signal.aborted).toBe(false);
			expect(await session.newSession()).toBe(true);
			expect(signal.aborted).toBe(true);
			await f.jobs.waitForAll();
			await f.pump(session);
			expect(resultCount(session.sessionManager, "CANCELLED_JOB_MUST_NOT_PUBLISH")).toBe(0);
		} finally {
			cancelled.resolve();
		}
	});

	it("switch commit waits to deliver each result in its own loaded journal", async () => {
		await using f = await resultSessionFixture();
		const original = f.persistent();
		await seedJournal(original);
		const originalPath = journalPath(original);
		const session = f.attach(original);
		const outgoing = await queueCompletedResult(f, session, OUTGOING);
		try {
			const target = f.persistent();
			await seedJournal(target);
			const targetPath = journalPath(target);
			await target.close();
			expect(await session.switchSession(targetPath)).toBe(true);
			outgoing.release();
			await f.producer(INCOMING).complete();
			await f.pump(session);
			expect(await diskResultCount(targetPath, f.temp.path(), INCOMING)).toBe(1);
			expect(await diskResultCount(targetPath, f.temp.path(), OUTGOING)).toBe(0);
			expect(await session.switchSession(originalPath)).toBe(true);
			await f.pump(session);
			expect(await diskResultCount(originalPath, f.temp.path(), INCOMING)).toBe(0);
			expect(await diskResultCount(originalPath, f.temp.path(), OUTGOING)).toBe(1);
		} finally {
			outgoing.release();
		}
	});

	it("switch rollback freezes both grants during cwd admission and restores the original one", async () => {
		await using f = await resultSessionFixture();
		const store = f.persistent();
		await seedJournal(store);
		const originalPath = journalPath(store);
		const session = f.attach(store);
		const otherCwd = f.temp.join("other-cwd");
		await fs.mkdir(otherCwd);
		const target = SessionManager.create(otherCwd, f.temp.join("other-journal"));
		await seedJournal(target);
		const targetPath = journalPath(target);
		await target.close();
		const producer = f.producer(OUTGOING);
		const entered = Promise.withResolvers<void>();
		const release = Promise.withResolvers<boolean>();
		const switching = session.switchSession(targetPath, {
			onCwdChange: async () => {
				entered.resolve();
				return release.promise;
			},
		});
		try {
			await Promise.race([entered.promise, switching]);
			expect(journalPath(store)).toBe(targetPath);
			await producer.complete();
			expect(session.yieldQueue.has("async-result")).toBe(false);
		} finally {
			release.resolve(false);
			await expect(switching).resolves.toBe(false);
		}
		expect(journalPath(store)).toBe(originalPath);
		await f.pump(session);
		expect(await diskResultCount(targetPath, otherCwd, OUTGOING)).toBe(0);
		expect(await diskResultCount(originalPath, f.temp.path(), OUTGOING)).toBe(1);
	});

	it("holds results during tree navigation across a reset in both directions", async () => {
		await using f = await resultSessionFixture();
		const store = f.persistent();
		const { leaf: before } = await seedJournal(store);
		const session = f.attach(store);
		expect(await session.resetSessionContext()).toBeDefined();
		const { leaf: after } = await seedJournal(store);
		expect((await session.navigateTree(before)).cancelled).toBe(false);
		const outgoing = await queueCompletedResult(f, session, OUTGOING);
		try {
			expect((await session.navigateTree(after)).cancelled).toBe(false);
			outgoing.release();
			await f.pump(session);
			expect(resultCount(store, OUTGOING, true)).toBe(0);
			const incoming = await queueCompletedResult(f, session, INCOMING);
			try {
				expect((await session.navigateTree(before)).cancelled).toBe(false);
				incoming.release();
				await f.pump(session);
				expect(resultCount(store, INCOMING, true)).toBe(0);
				expect(resultCount(store, OUTGOING, true)).toBe(1);
				expect((await session.navigateTree(after)).cancelled).toBe(false);
				await f.pump(session);
				expect(resultCount(store, OUTGOING, true)).toBe(0);
				expect(resultCount(store, INCOMING, true)).toBe(1);
			} finally {
				incoming.release();
			}
		} finally {
			outgoing.release();
		}
	});

	for (const copy of ["whole-session fork", "entry fork", "/btw promotion"] as const) {
		it(`${copy} transfers the pending result once to the copy`, async () => {
			await using f = await resultSessionFixture();
			const store = f.persistent();
			const { leaf } = await seedJournal(store);
			const sourceFile = journalPath(store);
			const session = f.attach(store);
			const queued = await queueCompletedResult(f, session, OUTGOING);
			try {
				if (copy === "whole-session fork") expect(await session.fork()).toBe(true);
				if (copy === "entry fork") expect(await session.fork(leaf)).toBe(true);
				if (copy === "/btw promotion") {
					expect(
						(
							await session.branchFromBtw(
								"side question",
								assistantMsg("side answer"),
								leaf,
								store.getSessionId(),
							)
						).cancelled,
					).toBe(false);
				}
				const copyFile = journalPath(store);
				expect(copyFile).not.toBe(sourceFile);
				if (copy === "whole-session fork") {
					await session.dispose();
					queued.release();
					const reopened = await SessionManager.open(copyFile, f.temp.path(), undefined, {
						suppressBreadcrumb: true,
						throwIfMissing: true,
					});
					expect(reopened.getBranch().some(entry => entry.id === leaf)).toBe(true);
					await f.pump(f.attach(reopened));
				} else {
					queued.release();
					await f.pump(session);
				}
				expect(await diskResultCount(sourceFile, f.temp.path(), OUTGOING)).toBe(0);
				expect(await diskResultCount(copyFile, f.temp.path(), OUTGOING)).toBe(1);
			} finally {
				queued.release();
			}
		});
	}

	for (const copy of ["whole-session fork", "entry fork"] as const) {
		it(`a result launched after resuming the original of a ${copy} lands in the original`, async () => {
			await using f = await resultSessionFixture();
			const store = f.persistent();
			const { leaf } = await seedJournal(store);
			const sourceFile = journalPath(store);
			const session = f.attach(store);
			if (copy === "whole-session fork") expect(await session.fork()).toBe(true);
			else expect(await session.fork(leaf)).toBe(true);
			const copyFile = journalPath(store);
			expect(copyFile).not.toBe(sourceFile);
			await f.pump(session);
			expect(await session.switchSession(sourceFile)).toBe(true);
			expect(journalPath(store)).toBe(sourceFile);
			const producer = f.producer(INCOMING);
			await producer.complete();
			await f.pump(session);
			expect(resultCount(store, INCOMING), "result launched in the resumed original").toBe(1);
			expect(await diskResultCount(copyFile, f.temp.path(), INCOMING)).toBe(0);
			expect(await diskResultCount(sourceFile, f.temp.path(), INCOMING)).toBe(1);
		});
	}

	for (const selection of ["confirmed earlier leaf", "empty first-user selection"] as const) {
		it(`independent reopen verifies a branch copy through its ${selection}`, async () => {
			await using f = await resultSessionFixture();
			const store = f.persistent();
			const { leaf, user } = await seedJournal(store);
			const session = f.attach(store);
			const sourceFile = journalPath(store);
			const launch = store.appendMessage(userMsg("Original launch after the selected branch point"));
			await store.flush();
			const queued = await queueCompletedResult(f, session, OUTGOING);
			try {
				if (selection === "confirmed earlier leaf") expect(await session.fork(leaf)).toBe(true);
				else expect((await session.branch(user)).cancelled).toBe(false);
				const copyFile = journalPath(store);
				const copyJournal = store.getJournal();
				const copyHeaderId = store.getSessionId();
				await store.ensureOnDisk();
				await store.flush();
				await session.dispose();
				queued.release();
				const reopened = await SessionManager.open(copyFile, f.temp.path(), undefined, {
					suppressBreadcrumb: true,
				});
				const revived = f.attach(reopened);
				expect(reopened.getJournal()).not.toBe(copyJournal);
				expect(reopened.getSessionId()).toBe(copyHeaderId);
				expect(reopened.getEntry(launch)).toBeUndefined();
				if (selection === "confirmed earlier leaf")
					expect(reopened.getBranch().some(entry => entry.id === leaf)).toBe(true);
				else expect(reopened.getBranch().some(entry => entry.type === "message")).toBe(false);
				await f.pump(revived);
				expect(await diskResultCount(sourceFile, f.temp.path(), OUTGOING)).toBe(0);
				expect(await diskResultCount(copyFile, f.temp.path(), OUTGOING)).toBe(1);
			} finally {
				queued.release();
			}
		});
	}
});
