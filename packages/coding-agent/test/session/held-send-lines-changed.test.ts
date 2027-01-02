/**
 * A closed session whose close the store refused holds its transcript, and sends it once another session's write
 * lands (the held send). When the store's spool file cannot be used (a read-only or full temporary directory), the
 * store measures one pass of the lines and streams a second, and fails the write when the two differ, replacing
 * nothing. That failure says nothing about the stored transcript or the store, so the hold stays, and the next
 * landed write sends the transcript as it stands then; a close whose own write fails that way holds the transcript
 * the same way. Every case runs the store's own fallback on a SQL store.
 */
import { afterEach, describe, expect, it, spyOn, vi } from "bun:test";
import * as os from "node:os";
import * as path from "node:path";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import type { SessionLine } from "@oh-my-pi/pi-coding-agent/session/session-storage";
import { SqlSessionStorage } from "@oh-my-pi/pi-coding-agent/session/sql-session-storage";
import { logger, TempDir } from "@oh-my-pi/pi-utils";
import { SQL } from "bun";
import { assistant, nextTurn, RefusingSqlClient, storedSqlContent, until } from "../helpers/refusing-session-stores";
import { pathUnderRegularFile } from "../helpers/spool-unusable";

/** What a store warns, once, when its spool cannot be used and its full writes stream straight to the store. */
const SPOOL_FELL_BACK = "Session rewrites stream straight to the store: their spool file cannot be used";
const DROPPED = "Dropped a held session transcript";
const FIRST = "first answer";
const REFUSED = "the answer the close could not save";
const OUTAGE_REFUSED = "an answer an outage refused";

const clients: RefusingSqlClient[] = [];
const tempDirs: TempDir[] = [];

afterEach(async () => {
	vi.restoreAllMocks();
	await Promise.all(clients.splice(0).map(client => client.end()));
	await Promise.all(tempDirs.splice(0).map(dir => dir.remove()));
});

type Warn = { mock: { calls: unknown[][] } };

/** Why each held transcript `warn` saw dropped was dropped. */
function dropped(warn: Warn): unknown[] {
	return warn.mock.calls
		.filter(([message]) => message === DROPPED)
		.map(([, context]) => (context as { detail?: unknown } | undefined)?.detail ?? "(no detail)");
}

/** The assistant answers a stored transcript holds, in order, and the first one's `continued` mark. */
function answers(content: string): { texts: string[]; continued: unknown } {
	const messages = content
		.split("\n")
		.filter(line => line.trim().length > 0)
		.map(
			line =>
				JSON.parse(line) as { type: string; message?: { role?: string; continued?: unknown; content?: unknown } },
		)
		.filter(record => record.type === "message" && record.message?.role === "assistant")
		.map(record => record.message as { continued?: unknown; content: Array<{ text: string }> });
	return { texts: messages.map(message => message.content[0]?.text ?? ""), continued: messages[0]?.continued };
}

/** Mark the session's first answer continued, as a later turn that continues it does: an in-place patch. */
function continueFirstAnswer(manager: SessionManager): Promise<void> {
	const entry = manager.getEntries().find(item => item.type === "message" && item.message.role === "assistant");
	if (!entry) throw new Error("Expected the first answer in the held body");
	return manager.patchEntries([{ entryId: entry.id, message: { continued: true } }]);
}

/**
 * A session with one answer stored, whose close the store refused (every statement fails, as behind a pooler that
 * is down), so it holds its transcript. On return the store accepts writes again, and no spool directory can be made
 * under the temporary directory, so a full write takes the store's streamed fallback.
 */
async function heldSession(name: string) {
	const tmp = TempDir.createSync("@pi-held-lines-changed-");
	tempDirs.push(tmp);
	const client = new RefusingSqlClient(new SQL("sqlite::memory:"));
	clients.push(client);
	const storage = await SqlSessionStorage.create({ client });
	const manager = SessionManager.create("/cwd", path.resolve(`/sessions/${name}`), storage, {
		suppressBreadcrumb: true,
	});
	manager.appendMessage(assistant(FIRST));
	await manager.ensureOnDisk();
	await manager.flush();
	const file = manager.getSessionFile();
	if (!file) throw new Error("Expected a session path");

	client.refusal = "connection";
	manager.appendMessage(assistant(REFUSED));
	manager.seal();
	await expect(manager.close()).rejects.toThrow();
	expect(manager.holdsTranscript()).toBe(true);

	vi.spyOn(os, "tmpdir").mockReturnValue(pathUnderRegularFile(tmp));
	client.refusal = undefined;
	return { client, storage, manager, file };
}

/** Land one write of another session on `storage`, which sends the transcripts it holds, and close that session. */
async function landAWrite(storage: SqlSessionStorage, name: string): Promise<void> {
	const other = SessionManager.create("/cwd", path.resolve(`/sessions/${name}`), storage, {
		suppressBreadcrumb: true,
	});
	other.appendMessage(assistant("a write on the same store"));
	await other.close();
}

/**
 * A copy of a stored session (the handed copy a command that outlives its session writes into), whose close the store
 * refused, so it holds what the file lacks. On return the store accepts writes again, and no spool directory can be
 * made under the temporary directory. `replace()` writes another session's transcript over the file. The next landed
 * write sends the hold, which finds no entry of its own in the file, moves the copy to a sibling file, and writes its
 * whole body there.
 */
async function heldCopyOverAnotherSession(name: string) {
	const tmp = TempDir.createSync("@pi-held-copy-lines-changed-");
	tempDirs.push(tmp);
	const client = new RefusingSqlClient(new SQL("sqlite::memory:"));
	clients.push(client);
	const storage = await SqlSessionStorage.create({ client });
	// The other session is stored first: its own writes land before anything is held.
	const other = SessionManager.create("/cwd", path.resolve(`/sessions/${name}-other`), storage, {
		suppressBreadcrumb: true,
	});
	other.appendMessage(assistant("another session's answer"));
	await other.ensureOnDisk();
	await other.flush();
	const otherContent = await storedSqlContent(client, other.getSessionFile() as string);
	await other.close();

	const host = SessionManager.create("/cwd", path.resolve(`/sessions/${name}`), storage, { suppressBreadcrumb: true });
	host.appendMessage(assistant(FIRST));
	await host.ensureOnDisk();
	await host.flush();
	const file = host.getSessionFile();
	if (!file) throw new Error("Expected a session path");
	const copy = host.cloneCurrentSession();
	await host.close();

	client.refusal = "connection";
	copy.appendMessage(assistant(REFUSED));
	copy.seal();
	await expect(copy.close()).rejects.toThrow();
	expect(copy.holdsTranscript()).toBe(true);

	vi.spyOn(os, "tmpdir").mockReturnValue(pathUnderRegularFile(tmp));
	client.refusal = undefined;
	const replace = async (): Promise<void> => {
		await storage.writeTextAtomic(file, otherContent);
		await storage.drain(file);
	};
	return { client, storage, copy, file, otherContent, replace };
}

describe("a held send whose write streams past an unusable spool", () => {
	it("keeps the hold when the two passes over its lines differ, and the next landed write sends it as it stands then", async () => {
		using warn = spyOn(logger, "warn").mockImplementation(() => {});
		const { client, storage, manager, file } = await heldSession("changing");
		let patch: Promise<void> | undefined;
		// Boxed: a resolver handed the write's promise itself would take on its rejection.
		const called = Promise.withResolvers<{ sent: Promise<unknown> }>();
		const writeLines = storage.writeLinesAtomic.bind(storage);
		const write = spyOn(storage, "writeLinesAtomic").mockImplementation((target, lines, options) => {
			if (target !== file || patch) return writeLines(target, lines, options);
			// The first answer changes as the store's first full pass over the lines ends, so its second pass reads
			// other bytes.
			const changing: Iterable<SessionLine> = {
				*[Symbol.iterator]() {
					yield* lines;
					patch ??= continueFirstAnswer(manager);
				},
			};
			const sent = writeLines(target, changing, options);
			called.resolve({ sent });
			return sent;
		});

		await landAWrite(storage, "first");
		const outcome = await (
			await called.promise
		).sent.then(
			() => "stored",
			(error: unknown) => (error instanceof Error ? error.message : String(error)),
		);
		expect(patch).toBeDefined();
		await patch;
		// The rest of the send runs on the write's rejection, within this turn.
		await nextTurn();
		expect({
			fellBack: warn.mock.calls.some(([message]) => message === SPOOL_FELL_BACK),
			write: outcome,
			held: manager.holdsTranscript(),
			dropped: dropped(warn),
		}).toEqual({
			fellBack: true,
			write: expect.stringContaining("changed after they were measured"),
			held: true,
			dropped: [],
		});
		// The write replaced nothing.
		expect(answers(await storedSqlContent(client, file)).texts).toEqual([FIRST]);

		write.mockRestore();
		await landAWrite(storage, "second");
		await until(() => !manager.holdsTranscript(), "the second held send");
		expect(dropped(warn)).toEqual([]);
		expect(answers(await storedSqlContent(client, file))).toEqual({ texts: [FIRST, REFUSED], continued: true });
	});

	it("lands the held transcript at the first landed write when the two passes agree (the control)", async () => {
		using warn = spyOn(logger, "warn").mockImplementation(() => {});
		const { client, storage, manager, file } = await heldSession("steady");
		await landAWrite(storage, "first");
		await until(() => !manager.holdsTranscript(), "the held send");
		expect({
			fellBack: warn.mock.calls.some(([message]) => message === SPOOL_FELL_BACK),
			dropped: dropped(warn),
		}).toEqual({ fellBack: true, dropped: [] });
		expect(answers(await storedSqlContent(client, file)).texts).toEqual([FIRST, REFUSED]);
	});

	it("keeps a held copy's hold when its file holds another session now and the two passes over the body it writes in a sibling differ", async () => {
		using warn = spyOn(logger, "warn").mockImplementation(() => {});
		const { client, storage, copy, file, replace } = await heldCopyOverAnotherSession("copy-changing");
		let patch: Promise<void> | undefined;
		const called = Promise.withResolvers<{ target: string; sent: Promise<unknown> }>();
		const writeLines = storage.writeLinesAtomic.bind(storage);
		const write = spyOn(storage, "writeLinesAtomic").mockImplementation((target, lines, options) => {
			if (target === file || patch) return writeLines(target, lines, options);
			const changing: Iterable<SessionLine> = {
				*[Symbol.iterator]() {
					yield* lines;
					patch ??= continueFirstAnswer(copy);
				},
			};
			const sent = writeLines(target, changing, options);
			called.resolve({ target, sent });
			return sent;
		});

		await replace();
		await landAWrite(storage, "first");
		const { target, sent } = await called.promise;
		const outcome = await sent.then(
			() => "stored",
			(error: unknown) => (error instanceof Error ? error.message : String(error)),
		);
		await patch;
		for (let turn = 0; turn < 5; turn++) await nextTurn();
		expect({
			sibling: target !== file && path.dirname(target) === path.dirname(file),
			write: outcome,
			held: copy.holdsTranscript(),
			dropped: dropped(warn),
		}).toEqual({
			sibling: true,
			write: expect.stringContaining("changed after they were measured"),
			held: true,
			dropped: [],
		});

		write.mockRestore();
		await landAWrite(storage, "second");
		await until(() => !copy.holdsTranscript(), "the second held send");
		expect(dropped(warn)).toEqual([]);
		expect(answers(await storedSqlContent(client, target))).toEqual({ texts: [FIRST, REFUSED], continued: true });
	});

	it("lands a held copy in a sibling at the first landed write when its file holds another session and the passes agree (the control)", async () => {
		using warn = spyOn(logger, "warn").mockImplementation(() => {});
		const { client, storage, copy, file, otherContent, replace } = await heldCopyOverAnotherSession("copy-steady");
		await replace();
		await landAWrite(storage, "first");
		await until(() => !copy.holdsTranscript(), "the held send");
		const sibling = copy.getSessionFile() as string;
		expect({
			moved: sibling !== file,
			dropped: dropped(warn),
			outcome: warn.mock.calls
				.filter(([message]) => message === "Held session transcript resolved")
				.map(([, context]) => (context as { outcome?: unknown } | undefined)?.outcome),
		}).toEqual({ moved: true, dropped: [], outcome: ["published"] });
		expect(answers(await storedSqlContent(client, sibling)).texts).toEqual([FIRST, REFUSED]);
		// The other session's transcript stays as it was written.
		expect(await storedSqlContent(client, file)).toBe(otherContent);
	});

	it("publishes nothing in the sibling when a held copy's entries are released while its whole body goes there", async () => {
		using warn = spyOn(logger, "warn").mockImplementation(() => {});
		const { client, storage, copy, file, otherContent, replace } = await heldCopyOverAnotherSession("copy-released");
		const paused = Promise.withResolvers<string>();
		const resume = Promise.withResolvers<void>();
		let settled = false;
		const writeLines = storage.writeLinesAtomic.bind(storage);
		spyOn(storage, "writeLinesAtomic").mockImplementation(async (target, lines, options) => {
			// Only the copy's sibling, beside its file: the other sessions' writes go on.
			if (target === file || path.dirname(target) !== path.dirname(file)) return writeLines(target, lines, options);
			paused.resolve(target);
			await resume.promise;
			try {
				return await writeLines(target, lines, options);
			} finally {
				settled = true;
			}
		});
		await replace();
		// The other session's close waits on the store's queue behind the paused write.
		const landed = landAWrite(storage, "first");
		const sibling = await paused.promise;
		// As an owner that gives the copy up while its send writes.
		copy.releaseRetainedEntries();
		resume.resolve();
		await landed;
		await until(() => settled, "the sibling write");
		for (let turn = 0; turn < 5; turn++) await nextTurn();
		expect({
			sibling: await storedSqlContent(client, sibling),
			file: (await storedSqlContent(client, file)) === otherContent,
			dropped: dropped(warn),
		}).toEqual({ sibling: "", file: true, dropped: [] });
	});

	for (const { earlier, what } of [
		{ earlier: false, what: "" },
		{ earlier: true, what: ", also after an outage put it in the store's resend queue" },
	]) {
		it(`holds a copy whose close rejects because its whole body, written in a sibling, changed between the store's passes, and the next landed write saves it${what}`, async () => {
			using warn = spyOn(logger, "warn").mockImplementation(() => {});
			spyOn(logger, "error").mockImplementation(() => {});
			const tmp = TempDir.createSync("@pi-close-lines-changed-");
			tempDirs.push(tmp);
			const client = new RefusingSqlClient(new SQL("sqlite::memory:"));
			clients.push(client);
			const storage = await SqlSessionStorage.create({ client });
			const other = SessionManager.create("/cwd", path.resolve("/sessions/close-other"), storage, {
				suppressBreadcrumb: true,
			});
			other.appendMessage(assistant("another session's answer"));
			await other.ensureOnDisk();
			await other.flush();
			const otherContent = await storedSqlContent(client, other.getSessionFile() as string);
			await other.close();
			const host = SessionManager.create("/cwd", path.resolve("/sessions/close"), storage, {
				suppressBreadcrumb: true,
			});
			host.appendMessage(assistant(FIRST));
			await host.ensureOnDisk();
			await host.flush();
			const file = host.getSessionFile() as string;
			const copy = host.cloneCurrentSession();
			await host.close();
			const texts = [FIRST];
			if (earlier) {
				// An outage refuses a write of the copy, which then waits in the store's resend queue.
				client.refusal = "connection";
				copy.appendMessage(assistant(OUTAGE_REFUSED));
				await expect(copy.flush()).rejects.toThrow();
				client.refusal = undefined;
				texts.push(OUTAGE_REFUSED);
			}
			await storage.writeTextAtomic(file, otherContent);
			await storage.drain(file);
			vi.spyOn(os, "tmpdir").mockReturnValue(pathUnderRegularFile(tmp));

			let patch: Promise<void> | undefined;
			let siblingWrites = 0;
			const writeLines = storage.writeLinesAtomic.bind(storage);
			const write = spyOn(storage, "writeLinesAtomic").mockImplementation((target, lines, options) => {
				if (target === file || path.dirname(target) !== path.dirname(file))
					return writeLines(target, lines, options);
				siblingWrites++;
				// Every whole write of the sibling reads other lines on its second pass.
				const changing: Iterable<SessionLine> = {
					*[Symbol.iterator]() {
						yield* lines;
						patch = continueFirstAnswer(copy).catch(() => undefined);
					},
				};
				return writeLines(target, changing, options);
			});
			copy.appendMessage(assistant(REFUSED));
			copy.seal();
			const closed = await copy.close().then(
				() => "landed",
				(error: unknown) => (error instanceof Error ? error.message : String(error)),
			);
			await patch;
			const sibling = copy.getSessionFile() as string;
			expect({
				siblingWrites: siblingWrites > 0,
				closed,
				held: copy.holdsTranscript(),
				sibling: answers(await storedSqlContent(client, sibling)).texts,
			}).toEqual({
				siblingWrites: true,
				closed: expect.stringContaining("changed after they were measured"),
				held: true,
				sibling: [],
			});
			expect(await storedSqlContent(client, file)).toBe(otherContent);

			write.mockRestore();
			await landAWrite(storage, "close-second");
			await until(() => !copy.holdsTranscript(), "the held send");
			expect(dropped(warn)).toEqual([]);
			expect(answers(await storedSqlContent(client, copy.getSessionFile() as string))).toEqual({
				texts: [...texts, REFUSED],
				continued: true,
			});
			expect(await storedSqlContent(client, file)).toBe(otherContent);
		});
	}
});
