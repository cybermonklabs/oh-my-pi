/**
 * A session that closes with Bash results still queued (one the store refused once, and the ones after it) writes
 * them to its journal in order, as an explicit flush does, and names each one it cannot write in an error notice
 * before the close returns. One the journal took but its storage could not hold is named once the journal's own
 * close has failed, and not when that close stored it. A command's late result in the transcript a session switch
 * left counts as not stored until that transcript's storage holds it. The session, its Bash queue and its journal
 * are real; only the store's refusal, or the storage's failed or held write, is injected.
 */
import { expect, it, vi } from "bun:test";
import * as bashExecutor from "@oh-my-pi/pi-coding-agent/exec/bash-executor";
import type { BashResult } from "@oh-my-pi/pi-coding-agent/exec/bash-executor";
import type { AgentSession } from "@oh-my-pi/pi-coding-agent/session/agent-session";
import { IndexedSessionStorage } from "@oh-my-pi/pi-coding-agent/session/indexed-session-storage";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import { FileSessionStorage } from "@oh-my-pi/pi-coding-agent/session/session-storage";
import { logger, TempDir } from "@oh-my-pi/pi-utils";
import { MemoryBackend } from "./helpers/memory-session-backend";
import { assistantMsg, createTestSession, userMsg } from "./utilities";

const FIRST = "first queued Bash command";
const SECOND = "second queued Bash command";
const REFUSAL = "Entry close-missing-entry not found";
const WRITE_ERROR = "No space left on device (injected journal write failure)";

function bashResult(text: string): BashResult {
	return {
		output: text,
		exitCode: 0,
		cancelled: false,
		truncated: false,
		totalLines: 1,
		totalBytes: text.length,
		outputLines: 1,
		outputBytes: text.length,
	};
}

/** Records `command` while the session reads as streaming, so the result is queued rather than written. */
function queueBashResult(session: AgentSession, command: string) {
	const streaming = Object.getOwnPropertyDescriptor(session, "isStreaming");
	Object.defineProperty(session, "isStreaming", { configurable: true, get: () => true });
	try {
		session.recordBashResult(command, bashResult(command));
	} finally {
		if (streaming) Object.defineProperty(session, "isStreaming", streaming);
		else Reflect.deleteProperty(session, "isStreaming");
	}
}

type Store = {
	/** Whether the store refuses an append of this command (each time it is tried). */
	refuses(command: string, tries: number): boolean;
	/** Called after each Bash result the store writes. */
	afterWrite?(command: string): void;
};

/**
 * Seeds a file-backed session, queues the two Bash results, has a navigation's flush try the first one (the store
 * refuses it, the navigation's summary is aborted, and the result stays queued), runs `beforeClose`, closes the
 * session, and reads what the journal holds and what the session's error notices named.
 */
async function closeWithQueuedBashResults(store: Store, beforeClose?: (session: AgentSession) => Promise<void>) {
	const fixture = await createTestSession();
	const { session, sessionManager } = fixture;
	try {
		sessionManager.appendMessage(userMsg("seed"));
		const target = sessionManager.appendMessage(assistantMsg("target"));
		const leaf = sessionManager.appendMessage(userMsg("the branch being left"));
		await session.flushToDisk();
		const file = sessionManager.getSessionFile();
		if (!file || !(await Bun.file(file).exists())) throw new Error("UNKNOWN: the session has no journal file");
		for (const command of [FIRST, SECOND]) queueBashResult(session, command);
		expect(session.hasPendingBashMessages, "UNKNOWN: no Bash result was queued").toBe(true);
		const warnings = vi.spyOn(logger, "warn");
		const tries = new Map<string, number>();
		const recorded: string[] = [FIRST, SECOND];
		const append = sessionManager.appendMessage.bind(sessionManager);
		vi.spyOn(sessionManager, "appendMessage").mockImplementation(message => {
			if (message.role !== "bashExecution") return append(message);
			const tried = (tries.get(message.command) ?? 0) + 1;
			tries.set(message.command, tried);
			if (tried === 1 && message.command === FIRST) session.abortBranchSummary();
			if (store.refuses(message.command, tried)) {
				return sessionManager.appendMessageToBranch(message, "close-missing-entry");
			}
			const id = append(message);
			store.afterWrite?.(message.command);
			return id;
		});
		expect(await session.navigateTree(target, { summarize: true })).toEqual({ cancelled: true, aborted: true });
		expect(sessionManager.getLeafId()).toBe(leaf);
		expect([...tries.keys()], "UNKNOWN: the navigation's flush did not try the first result").toEqual([FIRST]);
		expect(session.hasPendingBashMessages, "UNKNOWN: the refused result was not kept").toBe(true);
		expect(
			warnings.mock.calls.some(([message]) => message.includes("stays queued for the next flush")),
			"UNKNOWN: the store's refusal was not the one the flush keeps",
		).toBe(true);
		await beforeClose?.(session);
		const named: string[] = [];
		session.subscribe(event => {
			if (event.type === "notice" && event.level === "error" && event.source === "bash") named.push(event.message);
		});
		const close = await session.dispose().then(
			() => "closed",
			(error: unknown) => String(error),
		);
		const journal = (await Bun.file(file).text())
			.trim()
			.split("\n")
			.map(line => JSON.parse(line));
		expect(
			journal.some(entry => entry.type === "message" && entry.id === leaf),
			"UNKNOWN: the journal read holds no seeded entry",
		).toBe(true);
		const saved = journal.flatMap(entry =>
			entry.type === "message" && entry.message?.role === "bashExecution" ? [entry.message.command] : [],
		);
		return { close, saved, named, recorded };
	} finally {
		vi.restoreAllMocks();
		await fixture.cleanup();
	}
}

/** A store that refuses only the first result's first append. */
const refusesOnce: Store = { refuses: (command, tries) => command === FIRST && tries === 1 };

it("control: a flush before the close writes both queued Bash results, in order", async () => {
	const row = await closeWithQueuedBashResults(refusesOnce, session => session.flushToDisk());
	expect(row).toMatchObject({ close: "closed", saved: [FIRST, SECOND], named: [] });
});

it("a close after one refusal writes both queued Bash results, in order", async () => {
	const row = await closeWithQueuedBashResults(refusesOnce);
	expect(row).toMatchObject({ close: "closed", saved: [FIRST, SECOND], named: [] });
});

it("a close names, before it returns, a queued Bash result the store refuses again, and writes the next one", async () => {
	const row = await closeWithQueuedBashResults({ refuses: command => command === FIRST });
	expect(row).toMatchObject({ close: "closed", saved: [SECOND] });
	expect(row.named).toEqual([expect.stringContaining(FIRST)]);
	expect(row.named[0]).toContain(REFUSAL);
});

it("a close names the Bash results still queued when its flushes run out", async () => {
	// Each result the store writes queues one more (at most 50), so the close's flushes cannot empty the queue.
	let session: AgentSession | undefined;
	let arrivals = 0;
	const recorded: string[] = [];
	const row = await closeWithQueuedBashResults(
		{
			refuses: (command, tries) => command === FIRST && tries === 1,
			afterWrite: () => {
				if (!session || arrivals >= 50) return;
				const command = `Bash command ${++arrivals} that arrived during the close`;
				recorded.push(command);
				queueBashResult(session, command);
			},
		},
		async opened => {
			session = opened;
		},
	);
	expect(row.close).toBe("closed");
	const named = recorded.filter(command => row.named.some(message => message.includes(command)));
	expect(named.length, "the close named no result it left queued").toBeGreaterThan(0);
	expect(arrivals, "UNKNOWN: the arrivals ran out before the close's flushes did").toBeLessThan(50);
	expect([...row.saved, ...named]).toEqual([...row.recorded, ...recorded]);
	expect(row.named).toHaveLength(named.length);
});

/**
 * Seeds a session whose journal is a real file under a real file storage, queues the two Bash results, has the
 * storage fail each write that holds a result `fails` picks (an append or a whole-file rewrite, each time it is
 * tried), closes the session, and reads what the journal holds and what the session's error notices named. With
 * `recoverAtClose`, that runs as the journal's close starts.
 */
async function closeWithAJournalThatCannotStore(fails: (command: string) => boolean, recoverAtClose?: () => void) {
	const dir = TempDir.createSync("@pi-bash-close-journal-");
	const storage = new FileSessionStorage();
	const sessionManager = SessionManager.create(dir.path(), dir.path(), storage);
	if (recoverAtClose) {
		const close = sessionManager.close.bind(sessionManager);
		vi.spyOn(sessionManager, "close").mockImplementation(async () => {
			recoverAtClose();
			await close();
		});
	}
	const fixture = await createTestSession({ sessionManager });
	const { session } = fixture;
	const tried = new Set<string>();
	const write = (text: string) => {
		const commands = [FIRST, SECOND].filter(command => text.includes(command));
		for (const command of commands) tried.add(command);
		if (commands.some(fails)) throw Object.assign(new Error(WRITE_ERROR), { code: "ENOSPC" });
	};
	try {
		const openWriter = storage.openWriter.bind(storage);
		vi.spyOn(storage, "openWriter").mockImplementation((...args) => {
			const writer = openWriter(...args);
			const append = writer.append.bind(writer);
			writer.append = async line => {
				write(line);
				await append(line);
			};
			const appendSync = writer.appendSync?.bind(writer);
			if (appendSync) {
				writer.appendSync = line => {
					write(line);
					appendSync(line);
				};
			}
			return writer;
		});
		const writeTextAtomic = storage.writeTextAtomic.bind(storage);
		vi.spyOn(storage, "writeTextAtomic").mockImplementation(async (file, content, options) => {
			write(content);
			await writeTextAtomic(file, content, options);
		});
		const writeTextSync = storage.writeTextSync.bind(storage);
		vi.spyOn(storage, "writeTextSync").mockImplementation((file, content, options) => {
			write(content);
			writeTextSync(file, content, options);
		});
		sessionManager.appendMessage(userMsg("seed"));
		const seeded = sessionManager.appendMessage(assistantMsg("seed answer"));
		await session.flushToDisk();
		const file = sessionManager.getSessionFile();
		if (!file || !(await Bun.file(file).exists())) throw new Error("UNKNOWN: the session has no journal file");
		for (const command of [FIRST, SECOND]) queueBashResult(session, command);
		expect(session.hasPendingBashMessages, "UNKNOWN: no Bash result was queued").toBe(true);
		const named: string[] = [];
		session.subscribe(event => {
			if (event.type === "notice" && event.level === "error" && event.source === "bash") named.push(event.message);
		});
		const close = await session.dispose().then(
			() => "closed",
			(error: unknown) => String(error),
		);
		expect([...tried], "UNKNOWN: the storage was not asked to write both Bash results").toEqual([FIRST, SECOND]);
		const journal = (await Bun.file(file).text())
			.trim()
			.split("\n")
			.map(line => JSON.parse(line));
		expect(
			journal.some(entry => entry.type === "message" && entry.id === seeded),
			"UNKNOWN: the journal read holds no seeded entry",
		).toBe(true);
		const saved = journal.flatMap(entry =>
			entry.type === "message" && entry.message?.role === "bashExecution" ? [entry.message.command] : [],
		);
		return { close, saved, named };
	} finally {
		vi.restoreAllMocks();
		await fixture.cleanup().catch(() => {});
		dir.removeSync();
	}
}

it("control: a journal whose storage holds both queued Bash results saves them in order and names none", async () => {
	const row = await closeWithAJournalThatCannotStore(() => false);
	expect(row).toMatchObject({ close: "closed", saved: [FIRST, SECOND], named: [] });
});

it("a close names each queued Bash result its journal's storage could not hold", async () => {
	const row = await closeWithAJournalThatCannotStore(() => true);
	expect(row.saved).toEqual([]);
	expect(row.named).toEqual([expect.stringContaining(FIRST), expect.stringContaining(SECOND)]);
	for (const message of row.named) expect(message).toContain(WRITE_ERROR);
});

it("a close names only the queued Bash result its journal's storage could not hold, not the one it holds", async () => {
	const row = await closeWithAJournalThatCannotStore(command => command === SECOND);
	expect(row.saved).toEqual([FIRST]);
	expect(row.named).toEqual([expect.stringContaining(SECOND)]);
	expect(row.named[0]).toContain(WRITE_ERROR);
});

it("a journal whose storage recovers before its close stores both queued Bash results and names none", async () => {
	let fail = true;
	let refused = 0;
	const row = await closeWithAJournalThatCannotStore(
		() => {
			if (fail) refused++;
			return fail;
		},
		() => {
			fail = false;
		},
	);
	expect(refused, "UNKNOWN: the storage failed no write before the close").toBeGreaterThan(0);
	expect(row).toMatchObject({ close: "closed", saved: [FIRST, SECOND], named: [] });
});

const DETACHED = "Bash command that ended after its session switched";

/**
 * A command runs while its session switches to a new one, so its result goes to the transcript the switch left (a
 * detached journal), whose storage holds the write that carries it. Reads the commands the session names as not
 * stored yet (what the process's exit names, see `AgentSession.unstoredBashCommands`) while that write is held, and
 * again once it was let go and the left transcript's close settled, and whether the storage holds the result.
 */
async function detachedResultAtTheExit() {
	const dir = TempDir.createSync("@pi-detached-unconfirmed-");
	const backend = new MemoryBackend();
	const storage = new IndexedSessionStorage(backend);
	await storage.initialize();
	const manager = SessionManager.create(dir.path(), "/detached-unconfirmed/proj", storage);
	const fixture = await createTestSession({ sessionManager: manager });
	const { session } = fixture;
	const held = Promise.withResolvers<void>();
	const writing = Promise.withResolvers<void>();
	const started = Promise.withResolvers<void>();
	const finish = Promise.withResolvers<void>();
	try {
		manager.appendMessage(userMsg("seed request"));
		manager.appendMessage(assistantMsg("seed answer"));
		await session.flushToDisk();
		const hold = async (text: string) => {
			if (!text.includes(DETACHED)) return;
			writing.resolve();
			await held.promise;
		};
		const append = backend.append.bind(backend);
		vi.spyOn(backend, "append").mockImplementation(async (path, line) => {
			await hold(line);
			await append(path, line);
		});
		const writeFull = backend.writeFull.bind(backend);
		vi.spyOn(backend, "writeFull").mockImplementation(async (path, text) => {
			await hold(text);
			await writeFull(path, text);
		});
		vi.spyOn(bashExecutor, "executeBash").mockImplementation(async () => {
			started.resolve();
			await finish.promise;
			return bashResult(DETACHED);
		});
		const running = session.executeBash(DETACHED).catch((error: unknown) => String(error));
		await started.promise;
		const leftSessionId = session.sessionId;
		await session.newSession();
		expect(session.sessionId, "UNKNOWN: the session did not switch").not.toBe(leftSessionId);
		finish.resolve();
		const wrote = await Promise.race([writing.promise.then(() => true), Bun.sleep(5000).then(() => false)]);
		if (!wrote) throw new Error("UNKNOWN: the storage was not asked to write the result to the left transcript");
		const whileHeld = session.unstoredBashCommands;
		held.resolve();
		await running;
		let afterTheClose = session.unstoredBashCommands;
		for (let waited = 0; afterTheClose.length > 0 && waited < 2000; waited += 20) {
			await Bun.sleep(20);
			afterTheClose = session.unstoredBashCommands;
		}
		const saved = [...backend.sessions.values()].some(text => text.includes(DETACHED));
		return { whileHeld, afterTheClose, saved };
	} finally {
		held.resolve();
		finish.resolve();
		vi.restoreAllMocks();
		await fixture.cleanup().catch(() => {});
		dir.removeSync();
	}
}

it("control: once the transcript a switch left stored a command's late result, the session names it as stored", async () => {
	const row = await detachedResultAtTheExit();
	expect(row.saved, `UNKNOWN: the released write did not store the result ${JSON.stringify(row)}`).toBe(true);
	expect(row.afterTheClose, JSON.stringify(row)).toEqual([]);
});

it("names as not stored yet a command's late result while the transcript a switch left still holds its write", async () => {
	const row = await detachedResultAtTheExit();
	expect(row.whileHeld, JSON.stringify(row)).toEqual([DETACHED]);
});
