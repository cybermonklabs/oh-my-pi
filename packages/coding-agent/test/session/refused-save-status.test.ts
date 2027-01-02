/**
 * What a person or a monitor can read about entries the store refused: a closed session's held transcript says when
 * its hold opens, while nothing wakes it, and how it ended, under an id of its own; a live session the store refused
 * is named on a timer with a reason code, its age and how many entries it lacks, and says when they land; a session
 * released with entries the store never took says how many went. Every case opens while the store accepts writes, so
 * each fails before the change at the line it names, not at the open.
 */
import { afterEach, describe, expect, it, spyOn, vi } from "bun:test";
import * as fs from "node:fs";
import * as path from "node:path";
import {
	SessionManager,
	SessionPersistenceIndeterminateError,
	sessionRefusalReason,
} from "@oh-my-pi/pi-coding-agent/session/session-manager";
import {
	FileSessionStorage,
	SessionLeaseFenceTimeoutError,
	SessionLeaseLostError,
	SessionLockError,
	SessionWriteConflictError,
} from "@oh-my-pi/pi-coding-agent/session/session-storage";
import { logger, TempDir } from "@oh-my-pi/pi-utils";
import { drive, elapse, flush, until } from "../helpers/fake-clock";
import { assistant, type FullDisk, fsError, installFullDisk, nextTurn } from "../helpers/refusing-session-stores";

const HELD_OPEN = "Holding a session transcript a refused close could not save";
const HELD_UNSENT = "A held session transcript has not reached the store";
const HOLD_RESOLVED = "Held session transcript resolved";
const DROPPED = "Dropped a held session transcript";
const UNSENT = "Sessions have entries the store has not accepted";
const UNSENT_SESSION = "A session's entries have not reached the store";
const LANDED = "Session entries reached the store";
const DROPPED_UNSAVED = "Dropped unsaved session entries";
const PERSISTENCE_ERROR = "Session persistence error.";

const tempDirs: TempDir[] = [];
const escalateMs = SessionManager.heldTranscriptEscalateMs;
const reportMs = SessionManager.unsentEntriesReportMs;

afterEach(async () => {
	SessionManager.heldTranscriptEscalateMs = escalateMs;
	SessionManager.unsentEntriesReportMs = reportMs;
	vi.useRealTimers();
	vi.restoreAllMocks();
	await Promise.all(tempDirs.splice(0).map(dir => dir.remove()));
});

function tempDir(): TempDir {
	const dir = TempDir.createSync("@pi-refused-save-status-");
	tempDirs.push(dir);
	return dir;
}

/**
 * Wait, at most `ms` of real time, for `done()`. A file store's write runs off the event loop and takes as many of its
 * turns as the machine's load makes it, so a count of turns is no bound for it.
 */
async function settles(done: () => boolean, what: string, ms = 10_000): Promise<void> {
	const deadline = Date.now() + ms;
	while (!done()) {
		if (Date.now() > deadline) throw new Error(`never happened within ${ms} ms: ${what}`);
		await nextTurn();
	}
}

type Warn = { mock: { calls: unknown[][] } };

/** The contexts `spy` saw logged with `message`, in order. */
function logged(spy: Warn, message: string): Array<Record<string, unknown>> {
	return spy.mock.calls
		.filter(([text]) => text === message)
		.map(([, context]) => (context ?? {}) as Record<string, unknown>);
}

/**
 * A session opened while the store accepts writes, with one answer stored, and the disk that refuses its writes
 * once `disk.full` is set. The disk is in place before the session opens its writer, which it wraps.
 */
async function storedSession(
	dir: TempDir,
	name: string,
): Promise<{ manager: SessionManager; file: string; disk: FullDisk; storage: FileSessionStorage }> {
	const sessionDir = dir.join(name);
	const disk = installFullDisk(target => target.startsWith(sessionDir + path.sep), false);
	const storage = new FileSessionStorage();
	const manager = SessionManager.create(dir.path(), sessionDir, storage, {
		suppressBreadcrumb: true,
	});
	manager.appendMessage(assistant(`${name}: first answer`));
	await manager.ensureOnDisk();
	await manager.flush();
	return { manager, file: manager.getSessionFile() as string, disk, storage };
}

/** Land one write on the file store, which sends the sessions it refused, and close it. */
async function landAWrite(dir: TempDir): Promise<void> {
	const other = SessionManager.create(dir.path(), dir.join("other"), new FileSessionStorage(), {
		suppressBreadcrumb: true,
	});
	other.appendMessage(assistant("a write on the same store"));
	await other.close();
}

describe("a held transcript says how it stands", () => {
	it("opens with a line and an id, and the landed send ends it with the same id and the outcome published", async () => {
		const dir = tempDir();
		const { manager, file, disk } = await storedSession(dir, "held");
		using warn = spyOn(logger, "warn").mockImplementation(() => {});
		disk.full = true;
		manager.appendMessage(assistant("held: refused answer"));
		manager.seal();
		await expect(manager.close()).rejects.toThrow();
		expect(manager.holdsTranscript()).toBe(true);
		const [opened, ...reopened] = logged(warn, HELD_OPEN);
		expect(reopened).toEqual([]);
		expect(opened).toMatchObject({ reason: "held-open", sessionFile: file, checks: 0 });
		expect(typeof opened?.holdId).toBe("string");

		disk.full = false;
		await landAWrite(dir);
		await settles(() => !manager.holdsTranscript(), "the held send");
		expect(fs.readFileSync(file, "utf8")).toContain("held: refused answer");
		const resolved = logged(warn, HOLD_RESOLVED);
		expect(resolved).toHaveLength(1);
		expect(resolved[0]).toMatchObject({ outcome: "published", reason: "published", holdId: opened?.holdId });
		expect(Number(resolved[0]?.checks)).toBeGreaterThanOrEqual(1);
		expect(String(resolved[0]?.action)).not.toContain("in memory");
	});

	it("says it is still held on its own timer while no write lands, and its release ends it", async () => {
		vi.useFakeTimers();
		// A period far longer than the 1 ms nudges `drive` gives the clock while the close runs, however many it takes.
		SessionManager.heldTranscriptEscalateMs = 60_000;
		const dir = tempDir();
		const { manager, file, disk } = await drive(storedSession(dir, "quiet"));
		using warn = spyOn(logger, "warn").mockImplementation(() => {});
		disk.full = true;
		manager.appendMessage(assistant("quiet: refused answer"));
		manager.seal();
		await expect(drive(manager.close())).rejects.toThrow();
		expect(manager.holdsTranscript()).toBe(true);
		expect(logged(warn, HELD_UNSENT)).toEqual([]);

		// Nothing is written to the store from here on.
		await elapse(60_000);
		const [still] = logged(warn, HELD_UNSENT);
		expect(still).toMatchObject({ reason: "held-unsent", sessionFile: file });
		expect(Number(still?.heldMs)).toBeGreaterThanOrEqual(60_000);

		manager.releaseRetainedEntries();
		expect(logged(warn, HOLD_RESOLVED).at(-1)).toMatchObject({ outcome: "released", sessionFile: file });
		// The timer ended with the hold.
		await elapse(300_000);
		expect(logged(warn, HELD_UNSENT)).toHaveLength(1);
		disk.full = false;
	});

	it("sends itself on its own tick when no write woke it, and lands once the store takes writes again", async () => {
		vi.useFakeTimers();
		// A period far longer than the 1 ms nudges `drive` gives the clock while a write runs, however many it takes.
		SessionManager.heldTranscriptEscalateMs = 60_000;
		const dir = tempDir();
		const { manager, file, disk } = await drive(storedSession(dir, "tick"));
		using warn = spyOn(logger, "warn").mockImplementation(() => {});
		spyOn(logger, "error").mockImplementation(() => {});
		disk.full = true;
		manager.appendMessage(assistant("tick: refused answer"));
		manager.seal();
		await expect(drive(manager.close())).rejects.toThrow();
		expect(manager.holdsTranscript()).toBe(true);

		// The store takes writes again, and nothing else writes to it: no landed write wakes the hold.
		disk.full = false;
		await elapse(60_000);
		const [still] = logged(warn, HELD_UNSENT);
		expect(still).toMatchObject({ reason: "held-unsent", sessionFile: file });
		// Under a frozen clock no wait can be bounded by time: this one fails on the runner's timeout.
		await drive(until(() => !manager.holdsTranscript(), "the send of the hold's own tick"));
		expect(fs.readFileSync(file, "utf8")).toContain("tick: refused answer");
		expect(logged(warn, HOLD_RESOLVED).at(-1)).toMatchObject({
			outcome: "published",
			holdId: still?.holdId,
			checks: Number(still?.checks) + 1,
		});
		// The first tick sent it: a later one, which `drive`'s nudges could reach, would say the hold again.
		expect(logged(warn, HELD_UNSENT)).toHaveLength(1);
	});

	it("sends nothing on a tick that a landed write came before, and sends on the next quiet tick", async () => {
		vi.useFakeTimers();
		// Far beyond `drive`'s nudges, as in the previous row.
		SessionManager.heldTranscriptEscalateMs = 60_000;
		const dir = tempDir();
		const { manager, file, disk } = await drive(storedSession(dir, "woken"));
		using warn = spyOn(logger, "warn").mockImplementation(() => {});
		spyOn(logger, "error").mockImplementation(() => {});
		disk.full = true;
		manager.appendMessage(assistant("woken: refused answer"));
		manager.seal();
		await expect(drive(manager.close())).rejects.toThrow();
		const refusedAtClose = disk.refused;

		// Another session's write lands while the disk still refuses this one: it wakes the hold, and the store refuses
		// that send too. The other session's close waits for it.
		await drive(landAWrite(dir));
		expect(disk.refused).toBeGreaterThan(refusedAtClose);
		expect(manager.holdsTranscript()).toBe(true);

		await elapse(60_000);
		const [first] = logged(warn, HELD_UNSENT);
		expect(Number(first?.checks)).toBeGreaterThanOrEqual(1);
		// The store takes writes again before the next tick. The tick above had a wake since the one before, so it sent
		// nothing: the next tick finds the checks it found.
		disk.full = false;
		await elapse(60_000);
		const [, second] = logged(warn, HELD_UNSENT);
		expect(second).toMatchObject({ holdId: first?.holdId, checks: first?.checks });
		// That one had no wake since, so it sends.
		await drive(until(() => !manager.holdsTranscript(), "the send of the second tick"));
		expect(fs.readFileSync(file, "utf8")).toContain("woken: refused answer");
		expect(logged(warn, HOLD_RESOLVED).at(-1)).toMatchObject({
			outcome: "published",
			holdId: first?.holdId,
			checks: Number(first?.checks) + 1,
		});
		// No later tick was needed: `drive`'s nudges could reach one, and it would say the hold again before it sent.
		expect(logged(warn, HELD_UNSENT)).toHaveLength(2);
	});

	it("counts no send of the live session before its close as a wake of the hold", async () => {
		vi.useFakeTimers();
		// Far beyond `drive`'s nudges, as in the rows above.
		SessionManager.heldTranscriptEscalateMs = 60_000;
		const dir = tempDir();
		const { manager, file, disk } = await drive(storedSession(dir, "before"));
		using warn = spyOn(logger, "warn").mockImplementation(() => {});
		spyOn(logger, "error").mockImplementation(() => {});
		disk.full = true;
		manager.appendMessage(assistant("before: refused answer"));
		await drive(manager.flush().catch(() => undefined));
		// The store refused the live session for an outage: a landed write sends it again, and the store refuses that.
		const refusedLive = disk.refused;
		await drive(landAWrite(dir));
		expect(disk.refused).toBeGreaterThan(refusedLive);
		manager.seal();
		await expect(drive(manager.close())).rejects.toThrow();
		expect(manager.holdsTranscript()).toBe(true);

		// The hold began after that send: its first tick had no wake, and sends.
		disk.full = false;
		await elapse(60_000);
		await drive(until(() => !manager.holdsTranscript(), "the send of the hold's first tick"));
		expect(fs.readFileSync(file, "utf8")).toContain("before: refused answer");
		expect(logged(warn, HOLD_RESOLVED).at(-1)).toMatchObject({ outcome: "published", sessionFile: file });
		expect(logged(warn, HELD_UNSENT)).toHaveLength(1);
	});

	it("leaves a tick's send to a close that still runs, which sends the hold when it ends", async () => {
		vi.useFakeTimers();
		// Far beyond `drive`'s nudges, as in the rows above.
		SessionManager.heldTranscriptEscalateMs = 60_000;
		const dir = tempDir();
		const { manager, file, disk, storage } = await drive(storedSession(dir, "closing"));
		using warn = spyOn(logger, "warn").mockImplementation(() => {});
		spyOn(logger, "error").mockImplementation(() => {});
		// The close's teardown waits on the store's drain. Once the hold has begun, that wait lasts until the gate opens.
		const gate = Promise.withResolvers<void>();
		const drain = storage.drain.bind(storage);
		storage.drain = () => (manager.holdsTranscript() ? gate.promise.then(drain) : drain());
		disk.full = true;
		manager.appendMessage(assistant("closing: refused answer"));
		manager.seal();
		const closing = manager.close();
		closing.catch(() => {});
		await drive(until(() => manager.holdsTranscript(), "the refused close's hold"));

		// Two ticks while the close runs: a send the first started would have looked at the store before the second.
		disk.full = false;
		await elapse(60_000);
		await elapse(60_000);
		const [first, second] = logged(warn, HELD_UNSENT);
		expect(first).toMatchObject({ checks: 0 });
		expect(second).toMatchObject({ holdId: first?.holdId, checks: 0 });

		// The close ends, and sends the hold the first tick left to it.
		gate.resolve();
		await expect(drive(closing)).rejects.toThrow();
		await drive(until(() => !manager.holdsTranscript(), "the send the close's end took from the tick"));
		expect(fs.readFileSync(file, "utf8")).toContain("closing: refused answer");
		expect(logged(warn, HOLD_RESOLVED).at(-1)).toMatchObject({
			outcome: "published",
			holdId: first?.holdId,
			checks: 1,
		});
	});

	for (const owner of [
		{ name: "an owner that keeps its entries", seal: { keepEntries: true }, kept: true },
		{ name: "a session that was never sealed", seal: undefined, kept: true },
		{ name: "a sealed session whose owner keeps nothing", seal: {}, kept: false },
	] as const) {
		it(`a drop keeps the code in reason, says why in detail, and tells ${owner.name} what is left`, async () => {
			const dir = tempDir();
			const { manager, file, disk } = await storedSession(dir, "dropped");
			const seeded = fs.readFileSync(file, "utf8");
			manager.appendMessage(assistant("dropped: second answer"));
			await manager.flush();
			using warn = spyOn(logger, "warn").mockImplementation(() => {});
			disk.full = true;
			manager.appendMessage(assistant("dropped: refused answer"));
			if (owner.seal) manager.seal(owner.seal);
			await expect(manager.close()).rejects.toThrow();
			expect(manager.holdsTranscript()).toBe(true);
			disk.full = false;
			// Another writer cuts the stored transcript back, so the send drops the hold rather than replace it.
			fs.writeFileSync(file, seeded);
			await landAWrite(dir);
			await settles(() => !manager.holdsTranscript(), "the held send");

			const drops = logged(warn, DROPPED);
			expect(drops.map(drop => drop.detail ?? `no detail; reason: ${String(drop.reason)}`)).toEqual([
				"another writer changed the file",
			]);
			expect(drops[0]).toMatchObject({ reason: "dropped", sessionFile: file });
			expect(logged(warn, HOLD_RESOLVED).at(-1)).toMatchObject({ outcome: "dropped" });
			expect(manager.getEntries().length > 0).toBe(owner.kept);
			const action = String(drops[0]?.action);
			if (owner.kept) {
				expect(action).toContain("exportToHtml");
				expect(action).not.toContain("nothing left to export");
			} else {
				expect(action).toContain("nothing left to export");
			}
		});
	}

	it("a journal released while the close reads the store holds nothing and takes no send a landed append drives", async () => {
		const dir = tempDir();
		const storage = new FileSessionStorage();
		const create = (name: string) =>
			SessionManager.create(dir.path(), dir.join(name), storage, { suppressBreadcrumb: true });
		const first = create("first");
		const second = create("second");
		const waker = create("waker");
		const entered = Promise.withResolvers<void>();
		const resume = Promise.withResolvers<void>();
		let firstClose: Promise<unknown> | undefined;
		try {
			for (const manager of [first, second, waker]) {
				manager.appendMessage(assistant("seed"));
				await manager.ensureOnDisk();
				await manager.flush();
			}
			const firstFile = first.getSessionFile() as string;
			const secondFile = second.getSessionFile() as string;
			const disk = installFullDisk(target => target === firstFile || target === secondFile, false);
			const read = storage.readChunks.bind(storage);
			let pause = true;
			let secondSends = 0;
			let counting = false;
			spyOn(storage, "readChunks").mockImplementation(async function* (
				target: string,
				fromByte = 0,
				view?: "stored",
				maxBytes?: number,
			) {
				if (view === "stored") {
					if (pause && target === firstFile) {
						pause = false;
						entered.resolve();
						await resume.promise;
					}
					if (counting && target === secondFile) secondSends++;
				}
				yield* view === "stored" ? read(target, fromByte, view, maxBytes) : read(target, fromByte);
			} as typeof read);
			disk.full = true;
			first.appendMessage(assistant("not yet stored"));
			firstClose = first.close().then(
				() => undefined,
				error => error,
			);
			expect(await Promise.race([entered.promise.then(() => "snapshot"), firstClose.then(() => "settled")])).toBe(
				"snapshot",
			);
			// The first manager's journal is released while its own close is still inside that read: a hold that
			// began after the read returned would requeue a manager with nothing to send.
			disk.full = false;
			await first.rewriteEntries();
			await first.close();
			first.releaseRetainedEntries();
			resume.resolve();
			expect(await firstClose).toMatchObject({ code: "ENOSPC" });
			expect(first.holdsTranscript()).toBe(false);
			disk.full = true;
			second.appendMessage(assistant("reply waiting for the next write"));
			await expect(second.close()).rejects.toMatchObject({ code: "ENOSPC" });
			expect(second.holdsTranscript()).toBe(true);
			disk.full = false;
			counting = true;
			waker.appendMessage(assistant("one landed append"));
			await waker.flush();
			expect(fs.readFileSync(waker.getSessionFile() as string, "utf8")).toContain("one landed append");
			const settled = Promise.withResolvers<void>();
			setImmediate(() => settled.resolve());
			await settled.promise;
			// One landed append drives one send, and it must be the transcript that is actually held.
			expect(secondSends).toBe(1);
			await settles(() => !second.holdsTranscript(), "the second session's held send");
			expect(fs.readFileSync(secondFile, "utf8")).toContain("reply waiting for the next write");
		} finally {
			resume.resolve();
			await firstClose;
			for (const manager of [first, second, waker]) manager.releaseRetainedEntries();
		}
	});

	it("a write a synchronous log sink lands on the hold's own announcement wakes that hold", async () => {
		const dir = tempDir();
		const storage = new FileSessionStorage();
		const manager = SessionManager.create(dir.path(), dir.join("session"), storage, { suppressBreadcrumb: true });
		const readStarted = Promise.withResolvers<void>();
		const returnRead = Promise.withResolvers<void>();
		let close: Promise<unknown> | undefined;
		let waker: SessionManager | undefined;
		let unsubscribe: (() => void) | undefined;
		try {
			manager.appendMessage(assistant("seeded reply"));
			await manager.ensureOnDisk();
			await manager.flush();
			waker = SessionManager.create(dir.path(), dir.join("waker"), storage, { suppressBreadcrumb: true });
			waker.appendMessage(assistant("wake seed"));
			await waker.ensureOnDisk();
			await waker.flush();
			const file = manager.getSessionFile() as string;
			const recovered = "reply refused before close";
			const disk = installFullDisk(target => target === file, false);
			let pause = true;
			const read = storage.readChunks.bind(storage);
			spyOn(storage, "readChunks").mockImplementation(async function* (
				target: string,
				fromByte = 0,
				view?: "stored",
				maxBytes?: number,
			) {
				// The close's own read of the stored transcript, held open while the entries reach the file.
				if (pause && target === file && view === "stored") {
					pause = false;
					readStarted.resolve();
					await returnRead.promise;
				}
				yield* view === "stored" ? read(target, fromByte, view, maxBytes) : read(target, fromByte);
			} as typeof read);

			disk.full = true;
			manager.appendMessage(assistant(recovered));
			close = manager.close().then(
				() => undefined,
				error => error,
			);
			expect(
				await Promise.race([readStarted.promise.then(() => "stored read"), close.then(() => "close settled")]),
			).toBe("stored read");
			expect(disk.refused).toBeGreaterThan(0);
			disk.full = false;
			await manager.rewriteEntries();
			expect(fs.readFileSync(file, "utf8")).toContain(recovered);
			expect(manager.holdsTranscript()).toBe(false);
			// The only write that would drive this hold lands while the hold is being announced: a hold that joined
			// the resend queue after that announcement never sees it.
			let wakes = 0;
			const wake = waker;
			unsubscribe = logger.registerLogSink(event => {
				if (event.message !== HELD_OPEN || event.context?.sessionFile !== file) return;
				wakes++;
				wake.appendMessage(assistant("wake from the hold announcement"));
			});
			returnRead.resolve();
			expect(await close).toMatchObject({ code: "ENOSPC" });
			expect(wakes).toBe(1);
			await waker.flush();
			await settles(() => !manager.holdsTranscript(), "the wake sent by the synchronous log sink");
			expect(fs.readFileSync(file, "utf8")).toContain(recovered);
		} finally {
			unsubscribe?.();
			returnRead.resolve();
			await close;
			waker?.releaseRetainedEntries();
			manager.releaseRetainedEntries();
		}
	});

	for (const [seal, during] of [
		[false, "read"],
		[true, "read"],
		[false, "write"],
	] as const) {
		it(`entries released as a refused close rejects keep the stored transcript, though a write landed during that close (seal: ${seal}, released during the send's ${during})`, async () => {
			const dir = tempDir();
			const storage = new FileSessionStorage();
			const sessionDir = dir.join("session");
			const disk = installFullDisk(target => target.startsWith(sessionDir + path.sep), false);
			const manager = SessionManager.create(dir.path(), sessionDir, storage, { suppressBreadcrumb: true });
			const waker = SessionManager.create(dir.path(), dir.join("waker"), storage, { suppressBreadcrumb: true });
			const resume = Promise.withResolvers<void>();
			const writeOn = Promise.withResolvers<void>();
			let close: Promise<string> | undefined;
			try {
				manager.appendMessage(assistant("stored answer one"));
				manager.appendMessage(assistant("stored answer two"));
				await manager.ensureOnDisk();
				await manager.flush();
				waker.appendMessage(assistant("wake seed"));
				await waker.ensureOnDisk();
				await waker.flush();
				const file = manager.getSessionFile() as string;
				const stored = fs.readFileSync(file, "utf8");
				// The close's read of the stored transcript waits for the test; the send after it reads it once more.
				const paused = Promise.withResolvers<void>();
				let storedReads = 0;
				let sendReadDone = false;
				const read = storage.readChunks.bind(storage);
				spyOn(storage, "readChunks").mockImplementation(async function* (
					target: string,
					fromByte = 0,
					view?: "stored",
					maxBytes?: number,
				) {
					const nth = target === file && view === "stored" ? ++storedReads : 0;
					if (nth === 1) {
						paused.resolve();
						await resume.promise;
					}
					yield* view === "stored" ? read(target, fromByte, view, maxBytes) : read(target, fromByte);
					if (nth === 2) sendReadDone = true;
				} as typeof read);
				let released = false;
				let writesAfterRelease = 0;
				// The send's full write of the file, the first after its read, waits for the test where the release comes
				// during it. An own method of this store, not a spy: the full disk spies the method on the prototype, and
				// a spy of the instance would take that spy over.
				const sendWrite = Promise.withResolvers<void>();
				let sendWriteSettled = false;
				const writeLines = storage.writeLinesAtomic;
				storage.writeLinesAtomic = async (target, lines, options) => {
					if (released && target === file) writesAfterRelease++;
					if (during !== "write" || target !== file || !sendReadDone)
						return writeLines.call(storage, target, lines, options);
					sendWrite.resolve();
					await writeOn.promise;
					try {
						return await writeLines.call(storage, target, lines, options);
					} finally {
						sendWriteSettled = true;
					}
				};
				using warn = spyOn(logger, "warn").mockImplementation(() => {});
				disk.full = true;
				manager.appendMessage(assistant("refused answer"));
				if (seal) manager.seal();
				const giveUp = (): void => {
					// As a caller that gives the session up once its final close failed does.
					manager.releaseRetainedEntries();
					released = true;
				};
				close = manager.close().then(
					() => "landed",
					error => {
						if (during === "read") giveUp();
						return String(error);
					},
				);
				expect(await Promise.race([paused.promise.then(() => "paused"), close])).toBe("paused");
				disk.full = false;
				waker.appendMessage(assistant("a write that lands during the close"));
				await waker.flush();
				resume.resolve();
				expect(await close).toContain("ENOSPC");
				if (during === "read") {
					// The send that write left for the close's end reads the store, and then must write nothing: its
					// journal is empty now, and a full write of it replaces the stored transcript with its header.
					await settles(() => sendReadDone, "the held send's read of the store");
				} else {
					// The send has called the store's write. After a release nothing of this session is sent: the store
					// asks the send before it stages and before it publishes, and publishes nothing.
					await sendWrite.promise;
					giveUp();
					writeOn.resolve();
					await settles(() => sendWriteSettled, "the held send's write");
				}
				for (let turn = 0; turn < 20; turn++) await nextTurn();
				expect({
					writesAfterRelease,
					stored: fs.readFileSync(file, "utf8") === stored,
					dropped: logged(warn, DROPPED),
				}).toEqual({ writesAfterRelease: 0, stored: true, dropped: [] });
			} finally {
				resume.resolve();
				writeOn.resolve();
				await close;
				disk.full = false;
				waker.releaseRetainedEntries();
				manager.releaseRetainedEntries();
			}
		});
	}
});

describe("a live session the store refused says how it stands", () => {
	it("is named on a timer with its reason, age and missing entries, and says when they land", async () => {
		vi.useFakeTimers();
		// A period far longer than the 1 ms nudges `drive` gives the clock while the flush runs, however many it takes.
		// It differs from the default and from the next row's: the process has one report timer, kept while it is armed
		// at the same period, and an earlier test file in this process may have armed it on the real clock.
		SessionManager.unsentEntriesReportMs = 61_234;
		const dir = tempDir();
		const { manager, file, disk } = await drive(storedSession(dir, "live"));
		using warn = spyOn(logger, "warn").mockImplementation(() => {});
		using error = spyOn(logger, "error").mockImplementation(() => {});
		disk.full = true;
		manager.appendMessage(assistant("live: refused answer"));
		await drive(manager.flush().catch(() => undefined));
		expect(logged(error, PERSISTENCE_ERROR).at(-1)).toMatchObject({ sessionFile: file, reason: "store-full" });
		// Other files in this process can leave sessions the store refused, so this session is read from its own line.
		const named = () => logged(warn, UNSENT_SESSION).filter(item => item.sessionFile === file);
		expect(named()).toEqual([]);

		await elapse(61_234);
		const [line] = logged(warn, UNSENT);
		expect(Number(line?.sessions)).toBeGreaterThanOrEqual(1);
		expect((line?.reasons as Record<string, number> | undefined)?.["store-full"]).toBeGreaterThanOrEqual(1);
		const [status, ...again] = named();
		expect(again).toEqual([]);
		expect(status).toMatchObject({ reason: "store-full", sessionId: manager.getSessionId() });
		// A store-full refusal is an outage, and the session is not sealed: a landed write, its own next write and the
		// store queue's timer each send it again.
		expect(String(status?.action)).toContain(
			"when a write to this store lands, when the session writes again, or when the timer that sends one waiting session of this store each minute takes it",
		);
		expect(Number(status?.unconfirmedEntries)).toBeGreaterThanOrEqual(1);
		expect(Number(status?.refusals)).toBeGreaterThanOrEqual(1);
		expect(Number(status?.unsentMs)).toBeGreaterThanOrEqual(61_234);
		// Named once an episode: a later tick repeats only the line for all of them.
		await elapse(61_234);
		expect(named()).toHaveLength(1);

		disk.full = false;
		await drive(landAWrite(dir));
		await drive(manager.flush());
		expect(fs.readFileSync(file, "utf8")).toContain("live: refused answer");
		expect(logged(warn, LANDED).filter(item => item.sessionFile === file)).toHaveLength(1);
		manager.releaseRetainedEntries();
	});

	it("a closed session that nothing sends again is not counted, and a sealed live one says that nothing sends it", async () => {
		vi.useFakeTimers();
		// Far beyond `drive`'s nudges, and unlike the default and the previous row's period (see there).
		SessionManager.unsentEntriesReportMs = 61_000;
		const dir = tempDir();
		using warn = spyOn(logger, "warn").mockImplementation(() => {});
		spyOn(logger, "error").mockImplementation(() => {});
		// One disk for both sessions: a permission refusal, which no other session's write ends.
		const disk = installFullDisk(target => target.startsWith(dir.join("refused")), false);
		disk.error = () => fsError("EACCES", "EACCES: permission denied, write");
		const open = async (name: string) => {
			const manager = SessionManager.create(dir.path(), dir.join(`refused-${name}`), new FileSessionStorage(), {
				suppressBreadcrumb: true,
			});
			manager.appendMessage(assistant(`${name}: first answer`));
			await manager.ensureOnDisk();
			await manager.flush();
			return { manager, file: manager.getSessionFile() as string };
		};
		const closed = await drive(open("closed"));
		const sealed = await drive(open("sealed"));
		disk.full = true;
		closed.manager.appendMessage(assistant("closed: refused answer"));
		await expect(drive(closed.manager.close())).rejects.toThrow();
		expect(closed.manager.holdsTranscript()).toBe(false);
		sealed.manager.appendMessage(assistant("sealed: refused answer"));
		await drive(sealed.manager.flush().catch(() => undefined));
		sealed.manager.seal();

		await elapse(61_000);
		const named = (file: string) => logged(warn, UNSENT_SESSION).filter(item => item.sessionFile === file);
		// The owner let the closed manager go without a release: nothing sends its entries, so nothing keeps or counts it.
		expect(named(closed.file)).toEqual([]);
		const [line, ...again] = named(sealed.file);
		expect(again).toEqual([]);
		expect(line).toMatchObject({ reason: "store-read-only" });
		expect(String(line?.action)).toContain("nothing sends them again");
		disk.full = false;
		closed.manager.releaseRetainedEntries();
		sealed.manager.releaseRetainedEntries();
	});

	it("a closed session whose later write the store refuses again is not counted either", async () => {
		vi.useFakeTimers();
		// Far beyond `drive`'s nudges, and unlike the default and the other rows' periods (see the first row).
		SessionManager.unsentEntriesReportMs = 61_543;
		const dir = tempDir();
		using warn = spyOn(logger, "warn").mockImplementation(() => {});
		spyOn(logger, "error").mockImplementation(() => {});
		// A permission refusal, which no other session's write ends, so nothing queues the session for the store.
		const disk = installFullDisk(target => target.startsWith(dir.join("refused")), false);
		disk.error = () => fsError("EACCES", "EACCES: permission denied, write");
		const manager = SessionManager.create(dir.path(), dir.join("refused-later"), new FileSessionStorage(), {
			suppressBreadcrumb: true,
		});
		manager.appendMessage(assistant("later: first answer"));
		await drive(manager.ensureOnDisk());
		await drive(manager.flush());
		const file = manager.getSessionFile() as string;
		disk.full = true;
		manager.appendMessage(assistant("later: refused answer"));
		await expect(drive(manager.close())).rejects.toThrow();
		expect(manager.holdsTranscript()).toBe(false);
		// A write the closed manager makes after its close, refused as well: nothing sends it again either.
		manager.appendMessage(assistant("later: answer after the close"));
		await drive(manager.flush().catch(() => undefined));

		await elapse(61_543);
		expect(logged(warn, UNSENT_SESSION).filter(item => item.sessionFile === file)).toEqual([]);
		disk.full = false;
		manager.releaseRetainedEntries();
	});

	it("a session released with entries the store never took says how many went, and why", async () => {
		const dir = tempDir();
		const { manager, file, disk } = await storedSession(dir, "released");
		disk.error = () => fsError("EACCES", "EACCES: permission denied, write");
		using warn = spyOn(logger, "warn").mockImplementation(() => {});
		spyOn(logger, "error").mockImplementation(() => {});
		disk.full = true;
		manager.appendMessage(assistant("released: refused answer"));
		manager.appendMessage(assistant("released: second refused answer"));
		manager.seal();
		// A permission refusal is not held: nothing later sends these entries.
		await expect(manager.close()).rejects.toThrow();
		expect(manager.holdsTranscript()).toBe(false);
		manager.releaseRetainedEntries();
		const [dropped, ...again] = logged(warn, DROPPED_UNSAVED);
		expect(again).toEqual([]);
		expect(dropped).toMatchObject({ sessionFile: file, reason: "store-read-only" });
		expect(Number(dropped?.unconfirmedEntries)).toBeGreaterThanOrEqual(2);
		disk.full = false;
	});

	it("a session whose close landed says nothing when it is released (control)", async () => {
		const dir = tempDir();
		const { manager } = await storedSession(dir, "landed");
		using warn = spyOn(logger, "warn").mockImplementation(() => {});
		manager.appendMessage(assistant("landed: answer"));
		manager.seal();
		await manager.close();
		manager.releaseRetainedEntries();
		expect(logged(warn, DROPPED_UNSAVED)).toEqual([]);
		expect(logged(warn, LANDED)).toEqual([]);
	});
});

describe("the store queue's timer sends a live session the store refused", () => {
	/** The refusal a live session met after its wait for the lease ended: a claim that lapsed past its retry deadline. */
	const lapsedClaim = () =>
		new SessionLeaseFenceTimeoutError(
			"/elsewhere/session.jsonl",
			"00000000-0000-7000-8000-000000000001",
			new Error("the claim lapsed before its lease check was answered"),
			performance.now() - 1,
		);

	/**
	 * Live sessions `names` on the file store, each with one stored answer, then one answer the store refused as a
	 * lapsed claim, and none writes again. The disk refuses every session's writes while `disk.full` is set.
	 */
	async function waitingSessions(dir: TempDir, names: string[]) {
		const disk = installFullDisk(target => target.startsWith(dir.join("timed")), false);
		disk.error = lapsedClaim;
		// The store refuses the writes alone, each of which `disk.attempts` records, and not the directories.
		disk.dirs = false;
		const sessions: Array<{
			name: string;
			manager: SessionManager;
			storage: FileSessionStorage;
			sessionDir: string;
			file: string;
		}> = [];
		for (const name of names) {
			const sessionDir = dir.join(`timed-${name}`);
			const storage = new FileSessionStorage();
			const manager = SessionManager.create(dir.path(), sessionDir, storage, { suppressBreadcrumb: true });
			manager.appendMessage(assistant(`${name}: first answer`));
			await manager.ensureOnDisk();
			await manager.flush();
			sessions.push({ name, manager, storage, sessionDir, file: manager.getSessionFile() as string });
		}
		disk.full = true;
		for (const { name, manager } of sessions) {
			manager.appendMessage(assistant(`${name}: refused answer`));
			await manager.flush().catch(() => undefined);
		}
		const stored = (name: string) => {
			const session = sessions.find(item => item.name === name)!;
			return fs.readFileSync(session.file, "utf8").includes(`${name}: refused answer`);
		};
		return { sessions, disk, stored };
	}

	it("sends one on its tick when nothing else writes, and that landing sends the others", async () => {
		vi.useFakeTimers();
		// Far beyond `drive`'s nudges, and unlike every other row's period: the process has one report timer.
		SessionManager.unsentEntriesReportMs = 62_111;
		const dir = tempDir();
		spyOn(logger, "warn").mockImplementation(() => {});
		using error = spyOn(logger, "error").mockImplementation(() => {});
		const { sessions, disk, stored } = await drive(waitingSessions(dir, ["a", "b", "c"]));
		const files = sessions.map(session => session.file);
		const refusals = logged(error, PERSISTENCE_ERROR).filter(item => files.includes(String(item.sessionFile)));
		expect(refusals.map(item => item.reason)).toEqual([
			"lock-wait-or-lapsed-claim",
			"lock-wait-or-lapsed-claim",
			"lock-wait-or-lapsed-claim",
		]);
		expect(sessions.some(({ name }) => stored(name))).toBe(false);

		// The store takes writes again, and nothing else writes to it: no landed write and no own write wakes them.
		disk.full = false;
		await elapse(62_111);
		// Under a frozen clock no wait can be bounded by time: without the timer's send this fails on the runner's timeout.
		await drive(until(() => ["a", "b", "c"].every(stored), "the timer's send and the sends its landing starts"));
		for (const { manager } of sessions) manager.releaseRetainedEntries();
	});

	it("while the store keeps refusing, tries one waiting session a tick, each in turn, and loses none", async () => {
		vi.useFakeTimers();
		// Far beyond `drive`'s nudges, and unlike every other row's period (see the first row).
		SessionManager.unsentEntriesReportMs = 62_222;
		const dir = tempDir();
		spyOn(logger, "warn").mockImplementation(() => {});
		spyOn(logger, "error").mockImplementation(() => {});
		const { sessions, disk, stored } = await drive(waitingSessions(dir, ["a", "b", "c"]));
		const triedOn = (from: number) =>
			new Set(
				disk.attempts
					.slice(from)
					.map(target => sessions.find(session => target.startsWith(session.sessionDir))?.name)
					.filter(name => name !== undefined),
			);
		const tried: string[][] = [];
		for (let tick = 0; tick < 4; tick++) {
			const from = disk.attempts.length;
			await elapse(62_222);
			// Under a frozen clock no wait can be bounded by time: a tick that tries none fails on the runner's timeout.
			await drive(until(() => triedOn(from).size > 0, "this tick's try"));
			await flush(200);
			tried.push([...triedOn(from)]);
		}
		// One session a tick, and each goes to the back of the queue after its try, so the next tick takes another.
		expect(tried).toEqual([["a"], ["b"], ["c"], ["a"]]);
		expect(sessions.some(({ name }) => stored(name))).toBe(false);

		// Every refused entry stayed in memory: once the store takes writes, a tick and the landings it starts store all.
		disk.full = false;
		await elapse(62_222);
		await drive(until(() => ["a", "b", "c"].every(stored), "the sends after the store took writes again"));
		for (const { manager } of sessions) manager.releaseRetainedEntries();
	});

	it("sends no session whose lease another process took and no sealed one, and still sends the others", async () => {
		vi.useFakeTimers();
		// Far beyond `drive`'s nudges, and unlike every other row's period (see the first row).
		SessionManager.unsentEntriesReportMs = 62_333;
		const dir = tempDir();
		spyOn(logger, "warn").mockImplementation(() => {});
		spyOn(logger, "error").mockImplementation(() => {});
		const { sessions, disk, stored } = await drive(waitingSessions(dir, ["lost", "sealed", "open"]));
		const [lost, sealed] = sessions;
		// Another process took the lost session's lease: its store says so, as a SQL store's claim does.
		Object.assign(lost!.storage, { sessionClaimLost: () => true });
		sealed!.manager.seal();
		disk.full = false;
		const from = disk.attempts.length;
		await elapse(62_333);
		await drive(until(() => stored("open"), "the open session's send"));
		await elapse(62_333);
		await flush(200);
		const tried = disk.attempts.slice(from);
		expect(tried.filter(target => target.startsWith(lost!.sessionDir))).toEqual([]);
		expect(tried.filter(target => target.startsWith(sealed!.sessionDir))).toEqual([]);
		expect(stored("lost")).toBe(false);
		expect(stored("sealed")).toBe(false);
		for (const { manager } of sessions) manager.releaseRetainedEntries();
	});
});

describe("sessionRefusalReason reads a code from what the error shows", () => {
	const file = path.resolve("/sessions/2026-12-16T01-25-50-589Z_00000000-0000-7000-8000-000000000002.jsonl");
	const id = "00000000-0000-7000-8000-000000000002";

	it("tells a lock wait from a wait that outlasted the claim's expiry", () => {
		const lockTimeout = Object.assign(new Error("canceling statement due to lock timeout"), { errno: "55P03" });
		expect(sessionRefusalReason(new SessionLeaseFenceTimeoutError(file, id, lockTimeout, 2_000), 1_999)).toBe(
			"lock-wait",
		);
		expect(sessionRefusalReason(new SessionLeaseFenceTimeoutError(file, id, lockTimeout, 2_000), 2_000)).toBe(
			"lock-wait-or-lapsed-claim",
		);
		// With no claim there is none to lapse.
		expect(sessionRefusalReason(new SessionLeaseFenceTimeoutError(file, id, lockTimeout), 1e12)).toBe("lock-wait");
	});

	it("names the writer faults, the outcome nobody knows, and the store's own refusals", () => {
		const postgres = (errno: string) =>
			Object.assign(new Error(`SQLSTATE ${errno}`), { code: "ERR_POSTGRES_SERVER_ERROR", errno });
		expect(sessionRefusalReason(new SessionLeaseLostError(file, id))).toBe("lease-lost");
		expect(sessionRefusalReason(new SessionWriteConflictError(file, 10, 20))).toBe("write-conflict");
		expect(sessionRefusalReason(new SessionLockError(file, "held"))).toBe("publish-lock");
		expect(sessionRefusalReason(new SessionPersistenceIndeterminateError(fsError("ENOSPC"), [new Error("x")]))).toBe(
			"unknown-outcome",
		);
		expect(sessionRefusalReason(fsError("ENOSPC"))).toBe("store-full");
		expect(sessionRefusalReason(postgres("53100"))).toBe("store-full");
		expect(sessionRefusalReason(postgres("25P03"))).toBe("idle-transaction-timeout");
		expect(sessionRefusalReason(Object.assign(new Error("closed"), { code: "ERR_POSTGRES_CONNECTION_CLOSED" }))).toBe(
			"store-unreachable",
		);
		expect(sessionRefusalReason(new Error("wrapped", { cause: postgres("57P01") }))).toBe("store-unreachable");
		expect(sessionRefusalReason(fsError("EACCES"))).toBe("store-read-only");
		expect(sessionRefusalReason(new Error("anything else"))).toBe("other");
	});
});
