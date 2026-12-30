/**
 * An ACP client hears what the session's journal could not store, also outside a prompt turn: a write its storage
 * failed under an aborted navigation's Bash append (the journal's persistence-failure observer, as the terminal and
 * an RPC client hear it), and a queued Bash result an explicit `session/close` could not store (the session's error
 * notice, sent before the close answers). A `session/close` or `session/cancel` of a session whose close (a first
 * `session/close`, or the ACP agent's dispose) is still writing answers only when that close has ended, as it does: a
 * client may drop the connection on the first answer; the agent's dispose settles only after every close in flight,
 * also two closes of one session id; a `session/load` or `session/resume` of a closing session answers only once that
 * close has ended. A close, a `_session/steering` of a session the agent no longer holds, and a load, resume or fork
 * of an id never stored are a named not-found error (-32002), not an empty answer. A notice the client can no longer
 * get (its connection dropped, its transport refused the send, or the dispose ended while the notice waited for the
 * bootstrap guard) goes to standard error. The ACP agent, the session, its Bash queue and its journal are real; only
 * the storage's failed or held write is injected, and the client is a recorder (or the product's own transport).
 */
import { expect, it, vi } from "bun:test";
import * as fs from "node:fs";
import * as path from "node:path";
import { Agent } from "@oh-my-pi/pi-agent-core";
import { getBundledModel } from "@oh-my-pi/pi-catalog/models";
import { ModelRegistry } from "@oh-my-pi/pi-coding-agent/config/model-registry";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { ExtensionRuntime, loadExtensionFromFactory } from "@oh-my-pi/pi-coding-agent/extensibility/extensions/loader";
import { ExtensionRunner } from "@oh-my-pi/pi-coding-agent/extensibility/extensions/runner";
import { AcpAgent } from "@oh-my-pi/pi-coding-agent/modes/acp/acp-agent";
import { createAcpConnection } from "@oh-my-pi/pi-coding-agent/modes/acp/acp-mode";
import { AgentSession } from "@oh-my-pi/pi-coding-agent/session/agent-session";
import { AuthStorage } from "@oh-my-pi/pi-coding-agent/session/auth-storage";
import { IndexedSessionStorage } from "@oh-my-pi/pi-coding-agent/session/indexed-session-storage";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import { FileSessionStorage } from "@oh-my-pi/pi-coding-agent/session/session-storage";
import { EventBus } from "@oh-my-pi/pi-coding-agent/utils/event-bus";
import type { AgentSideConnection, AnyMessage } from "@oh-my-pi/pi-utils/acp";
import { getAgentDir, setAgentDir, TempDir } from "@oh-my-pi/pi-utils";
import { MemoryBackend } from "./helpers/memory-session-backend";
import { assistantMsg, createTestSession, userMsg } from "./utilities";

const COMMAND = "queued Bash command of the ACP session";
const WRITE_ERROR = "No space left on device (injected ACP journal write failure)";

/**
 * Registers a file-backed session with an ACP agent, queues one Bash result, and ends with `end`: an extension
 * command whose navigation is aborted while it writes the result (`navigate`), or the client's `session/close`
 * (`close`). With `failing`, the storage fails each write that holds the result. Reads the client's record (each
 * session update's text, and `answer` where the close answered), the close's answer, and the journal.
 */
async function endWithAQueuedBashResult(end: "navigate" | "close", failing: boolean) {
	const dir = TempDir.createSync("@pi-acp-session-error-notices-");
	const auth = await AuthStorage.create(":memory:");
	const storage = new FileSessionStorage();
	const manager = SessionManager.create(dir.path(), dir.path(), storage);
	const runtime = new ExtensionRuntime();
	const registry = new ModelRegistry(auth);
	let target = "";
	const navigations: unknown[] = [];
	const extension = await loadExtensionFromFactory(
		pi => {
			pi.registerCommand("navigate-to-target", {
				description: "Navigate to the test's target entry",
				handler: async (_args, ctx) => {
					navigations.push(await ctx.navigateTree(target, { summarize: true }));
				},
			});
		},
		dir.path(),
		new EventBus(),
		runtime,
		"navigates",
	);
	const model = getBundledModel("anthropic", "claude-sonnet-4-5");
	if (!model) throw new Error("UNKNOWN: no fixture model");
	const session = new AgentSession({
		agent: new Agent({
			initialState: { model, systemPrompt: ["No model call"], tools: [], messages: [] },
			streamFn: () => {
				throw new Error("UNKNOWN: the test made a model call");
			},
		}),
		sessionManager: manager,
		settings: Settings.isolated({ "compaction.enabled": false }),
		modelRegistry: registry,
		extensionRunner: new ExtensionRunner([extension], runtime, dir.path(), manager, registry),
	});
	const record: string[] = [];
	const client = {
		sessionUpdate: async (notification: { update: { content?: { text?: string } } }) => {
			record.push(notification.update.content?.text ?? JSON.stringify(notification.update));
		},
		extNotification: async (method: string) => {
			record.push(method);
		},
		signal: new AbortController().signal,
		closed: Promise.withResolvers<void>().promise,
	} as unknown as AgentSideConnection;
	const acp = new AcpAgent(client, async () => session);
	try {
		let writes = 0;
		const write = (text: string) => {
			if (!text.includes(COMMAND)) return;
			writes++;
			if (failing) throw Object.assign(new Error(WRITE_ERROR), { code: "ENOSPC" });
		};
		const openWriter = storage.openWriter.bind(storage);
		vi.spyOn(storage, "openWriter").mockImplementation((...args) => {
			const writer = openWriter(...args);
			const append = writer.append.bind(writer);
			writer.append = async (line, spend) => {
				write(line);
				await append(line, spend);
			};
			const appendSync = writer.appendSync?.bind(writer);
			if (appendSync) {
				writer.appendSync = (line, spend) => {
					write(line);
					appendSync(line, spend);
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
		manager.appendMessage(userMsg("root"));
		target = manager.appendMessage(assistantMsg("target"));
		manager.appendMessage(userMsg("the branch being left"));
		await session.flushToDisk();
		const file = manager.getSessionFile();
		if (!file) throw new Error("UNKNOWN: the session has no journal file");
		const { sessionId } = await acp.newSession({ cwd: dir.path(), mcpServers: [] });
		const prompt = (text: string) => acp.prompt({ sessionId, prompt: [{ type: "text", text }] });
		await prompt("/rename ACP record witness");
		expect(record.join("\n"), "UNKNOWN: the recorder saw no command output").toContain("ACP record witness");
		record.length = 0;
		Object.defineProperty(session, "isStreaming", { configurable: true, get: () => true });
		session.recordBashResult(COMMAND, {
			output: "done",
			exitCode: 0,
			cancelled: false,
			truncated: false,
			totalLines: 1,
			totalBytes: 4,
			outputLines: 1,
			outputBytes: 4,
		});
		Reflect.deleteProperty(session, "isStreaming");
		expect(session.hasPendingBashMessages, "UNKNOWN: the Bash result was not queued").toBe(true);
		let answer: unknown;
		if (end === "navigate") {
			const append = manager.appendMessage.bind(manager);
			vi.spyOn(manager, "appendMessage").mockImplementation(message => {
				if (message.role === "bashExecution") session.abortBranchSummary();
				return append(message);
			});
			await prompt("/navigate-to-target");
			expect(navigations, "UNKNOWN: the navigation was not aborted").toEqual([
				expect.objectContaining({ cancelled: true }),
			]);
		} else {
			answer = await acp.closeSession({ sessionId }).catch((error: unknown) => ({ error: String(error) }));
			record.push("answer");
		}
		expect(writes, "UNKNOWN: the storage was not asked to write the Bash result").toBeGreaterThan(0);
		await acp.dispose();
		const journal = await Bun.file(file).text();
		expect(journal, "UNKNOWN: the journal read holds no seeded entry").toContain("the branch being left");
		return { record, answer, saved: journal.includes(COMMAND) };
	} finally {
		vi.restoreAllMocks();
		await acp.dispose();
		await session.dispose().catch(() => {});
		auth.close();
		dir.removeSync();
	}
}

it("control: an aborted navigation whose Bash write lands tells the ACP client of no failure", async () => {
	const row = await endWithAQueuedBashResult("navigate", false);
	expect(row.saved).toBe(true);
	expect(row.record.join("\n")).not.toContain("Session persistence failed");
});

it("tells the ACP client of a storage failure under an aborted navigation's Bash write", async () => {
	const row = await endWithAQueuedBashResult("navigate", true);
	expect(row.saved).toBe(false);
	expect(
		row.record.some(text => text.startsWith("Session persistence failed") && text.includes(WRITE_ERROR)),
		JSON.stringify(row.record),
	).toBe(true);
});

it("control: an explicit ACP close that stores the queued Bash result answers with no notice", async () => {
	const row = await endWithAQueuedBashResult("close", false);
	expect(row).toMatchObject({ saved: true, answer: {} });
	expect(row.record.filter(text => text.includes(COMMAND) || text.startsWith("Session persistence failed"))).toEqual(
		[],
	);
});

it("names to the ACP client, before the close answers, a queued Bash result the close could not store", async () => {
	const row = await endWithAQueuedBashResult("close", true);
	expect(row.saved).toBe(false);
	const named = row.record.findIndex(text => text.includes(`\`${COMMAND}\``) && text.includes(WRITE_ERROR));
	expect(named, JSON.stringify(row.record)).toBeGreaterThanOrEqual(0);
	expect(named, JSON.stringify(row.record)).toBeLessThan(row.record.indexOf("answer"));
});

/** Lets every queued job run and a timer turn pass: an answer that is not waiting for anything comes by then. */
const settle = () => Bun.sleep(20);

/** How {@link endWhileTheWriteIsHeld} ends the session. */
interface HeldWriteEnding {
	/** What starts the end: a `session/close`, or the ACP agent's dispose. */
	first: "close" | "dispose";
	/** What comes while the first one's write is held, if anything: the client's request, or the agent's dispose. */
	second?: "close" | "cancel" | "dispose";
	/** The client's connection drops while the write is held, after `second` was sent. */
	disconnect?: boolean;
	/**
	 * The client's transport refuses the notice once its send began (the client process went away: the write fails
	 * with EPIPE), while the connection's signal stays open.
	 */
	refuseNotice?: boolean;
}

/** What {@link endWhileTheWriteIsHeld} read. */
interface HeldWriteRow {
	/** Each end's answer, in the order they were sent: `null` for none. */
	answers: unknown[];
	beforeTheWriteEnded: string[];
	beforeTheNoticeWasDelivered: string[];
	traffic: string[];
	/** The client's notices that name the command. */
	notices: string[];
	/** What standard error got that names the command. */
	stderr: string[];
	saved: boolean;
}

/**
 * Queues a Bash result on an ACP session whose storage holds each write of it until the test lets it go, starts the
 * session's end with `ending.first` and, while that end's write is held, sends `ending.second`. With `failing`, the
 * released write fails. The client drops its connection on the first close answer it gets, and holds the delivery of
 * a notice that names the command until the test lets it go. Reads the traffic (each answer, and the notice) before
 * the write was let go and before the notice was let go, the whole traffic, the notices that name the command, what
 * standard error got that names it, each answer (`null` for none), and whether the journal holds the result.
 */
async function endWhileTheWriteIsHeld(failing: boolean, ending: HeldWriteEnding): Promise<HeldWriteRow> {
	const dir = TempDir.createSync("@pi-acp-overlapping-close-");
	const backend = new MemoryBackend();
	const storage = new IndexedSessionStorage(backend);
	await storage.initialize();
	const manager = SessionManager.create(dir.path(), "/acp-overlapping-close/proj", storage);
	const fixture = await createTestSession({ sessionManager: manager });
	const { session } = fixture;
	const connection = new AbortController();
	const held = Promise.withResolvers<void>();
	const writing = Promise.withResolvers<void>();
	const delivery = Promise.withResolvers<void>();
	const delivering = Promise.withResolvers<void>();
	const traffic: string[] = [];
	const notices: string[] = [];
	const stderr: string[] = [];
	const client = {
		signal: connection.signal,
		closed: Promise.withResolvers<void>().promise,
		extNotification: async () => undefined,
		sessionUpdate: async ({ update }: { update: { content?: { text?: string } } }) => {
			const text = update.content?.text ?? "";
			if (!text.includes(`\`${COMMAND}\``)) return;
			notices.push(text);
			traffic.push("notice started");
			delivering.resolve();
			await delivery.promise;
			if (ending.refuseNotice) {
				traffic.push("notice refused");
				throw Object.assign(new Error("write EPIPE (the client process went away)"), { code: "EPIPE" });
			}
			traffic.push("notice delivered");
		},
	} as unknown as AgentSideConnection;
	const acp = new AcpAgent(client, async () => session);
	try {
		manager.appendMessage(userMsg("seed request"));
		manager.appendMessage(assistantMsg("seed answer"));
		await session.flushToDisk();
		const file = manager.getSessionFile();
		if (!file || backend.sessions.get(file) === undefined) throw new Error("UNKNOWN: the backend has no journal");
		let writes = 0;
		const hold = async (text: string) => {
			if (!text.includes(COMMAND)) return;
			writes++;
			writing.resolve();
			await held.promise;
			if (failing) throw Object.assign(new Error(WRITE_ERROR), { code: "ENOSPC" });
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
		vi.spyOn(process.stderr, "write").mockImplementation(((chunk: string | Uint8Array) => {
			if (String(chunk).includes(`\`${COMMAND}\``)) stderr.push(String(chunk));
			return true;
		}) as typeof process.stderr.write);
		// No await between the new session and the first end: the bootstrap guard's timer has not opened delivery.
		const { sessionId } = await acp.newSession({ cwd: dir.path(), mcpServers: [] });
		Object.defineProperty(session, "isStreaming", { configurable: true, get: () => true });
		try {
			session.recordBashResult(COMMAND, {
				output: "done",
				exitCode: 0,
				cancelled: false,
				truncated: false,
				totalLines: 1,
				totalBytes: 4,
				outputLines: 1,
				outputBytes: 4,
			});
		} finally {
			Reflect.deleteProperty(session, "isStreaming");
		}
		expect(session.hasPendingBashMessages, "UNKNOWN: the Bash result was not queued").toBe(true);
		const send = (which: "first" | "second", kind: "close" | "dispose" | "cancel"): Promise<unknown> => {
			const sent: Promise<unknown> =
				kind === "close"
					? acp.closeSession({ sessionId })
					: kind === "cancel"
						? acp.cancel({ sessionId })
						: acp.dispose();
			return sent.then(
				answer => {
					traffic.push(`${which} ${kind} answered`);
					if (kind === "close") connection.abort();
					return answer ?? null;
				},
				(error: unknown) => {
					traffic.push(`${which} ${kind} failed`);
					if (kind === "close") connection.abort();
					return { error: String(error) };
				},
			);
		};
		const sent = [send("first", ending.first)];
		await writing.promise;
		if (ending.second) sent.push(send("second", ending.second));
		if (ending.disconnect) connection.abort();
		await settle();
		const beforeTheWriteEnded = [...traffic];
		held.resolve();
		await Promise.race([delivering.promise, Promise.all(sent)]);
		await settle();
		const beforeTheNoticeWasDelivered = [...traffic];
		delivery.resolve();
		const answers = await Promise.all(sent);
		expect(writes, "UNKNOWN: the storage was not asked to write the Bash result").toBeGreaterThan(0);
		const journal = backend.sessions.get(file) ?? "";
		expect(journal, "UNKNOWN: the journal read holds no seeded entry").toContain("seed answer");
		return {
			answers,
			beforeTheWriteEnded,
			beforeTheNoticeWasDelivered,
			traffic,
			notices,
			stderr,
			saved: journal.includes(COMMAND),
		};
	} finally {
		held.resolve();
		delivery.resolve();
		connection.abort();
		await acp.dispose();
		vi.restoreAllMocks();
		await fixture.cleanup().catch(() => {});
		dir.removeSync();
	}
}

/** The ordering a failed write must show: nothing answered before the notice that names the result was delivered. */
function expectTheNoticeBeforeAnyAnswer(row: HeldWriteRow, answered: string[]) {
	expect(row.saved).toBe(false);
	expect(row.beforeTheWriteEnded, JSON.stringify(row)).toEqual([]);
	expect(row.beforeTheNoticeWasDelivered, JSON.stringify(row)).toEqual(["notice started"]);
	expect(row.traffic.slice(0, 2), JSON.stringify(row)).toEqual(["notice started", "notice delivered"]);
	expect(row.traffic.slice(2).sort(), JSON.stringify(row)).toEqual([...answered].sort());
	expect(row.notices).toHaveLength(1);
	expect(row.notices[0]).toContain(WRITE_ERROR);
	expect(row.stderr, "the client heard the notice; standard error needs none").toEqual([]);
}

it("control: two overlapping ACP closes of a session whose storage holds the result both answer, naming no loss", async () => {
	const row = await endWhileTheWriteIsHeld(false, { first: "close", second: "close" });
	expect(row).toMatchObject({ saved: true, answers: [{}, {}], notices: [], stderr: [] });
	expect([...row.traffic].sort()).toEqual(["first close answered", "second close answered"]);
});

it("answers a second ACP close of a healthy session only when the first close has stored the result", async () => {
	const row = await endWhileTheWriteIsHeld(false, { first: "close", second: "close" });
	expect(row.beforeTheWriteEnded, JSON.stringify(row)).toEqual([]);
	expect(row.saved).toBe(true);
});

it("answers no overlapping ACP close before the result the first close could not store is named", async () => {
	const row = await endWhileTheWriteIsHeld(true, { first: "close", second: "close" });
	expectTheNoticeBeforeAnyAnswer(row, ["first close answered", "second close answered"]);
	expect(row.answers).toEqual([{}, {}]);
});

it("settles the agent's dispose only after a session/close in flight has stored the result", async () => {
	const row = await endWhileTheWriteIsHeld(false, { first: "close", second: "dispose" });
	expect(row.saved, "UNKNOWN: the healthy close did not store the result").toBe(true);
	expect(row.beforeTheWriteEnded, JSON.stringify(row)).toEqual([]);
	expect(row).toMatchObject({ answers: [{}, null], notices: [], stderr: [] });
});

it("control: an ACP close during the agent's dispose of a session whose storage holds the result answers, naming no loss", async () => {
	const row = await endWhileTheWriteIsHeld(false, { first: "dispose", second: "close" });
	expect(row).toMatchObject({ saved: true, answers: [null, {}], notices: [], stderr: [] });
	expect(row.beforeTheWriteEnded, JSON.stringify(row)).toEqual([]);
});

it("answers an ACP close that arrives during the agent's dispose only after the result the dispose could not store is named", async () => {
	const row = await endWhileTheWriteIsHeld(true, { first: "dispose", second: "close" });
	expectTheNoticeBeforeAnyAnswer(row, ["first dispose answered", "second close answered"]);
	expect(row.answers).toEqual([null, {}]);
});

it("ends an ACP cancel that arrives during the agent's dispose only after the result the dispose could not store is named", async () => {
	const row = await endWhileTheWriteIsHeld(true, { first: "dispose", second: "cancel" });
	expectTheNoticeBeforeAnyAnswer(row, ["first dispose answered", "second cancel answered"]);
	expect(row.answers).toEqual([null, null]);
});

it("names on standard error a result the agent's dispose could not store before delivery to the client opened", async () => {
	const row = await endWhileTheWriteIsHeld(true, { first: "dispose" });
	expect(row.saved).toBe(false);
	expect(row.notices, "UNKNOWN: delivery to the client opened before the dispose").toEqual([]);
	expect(row.stderr, JSON.stringify(row)).toHaveLength(1);
	expect(row.stderr[0]).toContain(WRITE_ERROR);
});

it("names on standard error a result an ACP close could not store after the client's connection dropped", async () => {
	const row = await endWhileTheWriteIsHeld(true, { first: "close", disconnect: true });
	expect(row.saved).toBe(false);
	expect(row.notices).toEqual([]);
	expect(row.stderr, JSON.stringify(row)).toHaveLength(1);
	expect(row.stderr[0]).toContain(WRITE_ERROR);
	expect(row.traffic).toEqual(["first close answered"]);
});

it("names as not found an ACP close of a session the agent no longer holds: after its close, and after the agent's dispose", async () => {
	const dir = TempDir.createSync("@pi-acp-gone-session-");
	const client = {
		signal: new AbortController().signal,
		closed: Promise.withResolvers<void>().promise,
		extNotification: async () => undefined,
		sessionUpdate: async () => undefined,
	} as unknown as AgentSideConnection;
	const opened: { acp: AcpAgent; cleanup: () => Promise<void> }[] = [];
	const open = async () => {
		const storage = new IndexedSessionStorage(new MemoryBackend());
		await storage.initialize();
		const fixture = await createTestSession({
			sessionManager: SessionManager.create(dir.path(), "/acp-gone-session/proj", storage),
		});
		const acp = new AcpAgent(client, async () => fixture.session);
		opened.push({ acp, cleanup: fixture.cleanup });
		const { sessionId } = await acp.newSession({ cwd: dir.path(), mcpServers: [] });
		return { acp, sessionId };
	};
	const notFound = (sessionId: string) => ({ code: -32002, message: expect.stringContaining(sessionId) });
	try {
		const closed = await open();
		expect(await closed.acp.closeSession({ sessionId: closed.sessionId })).toEqual({});
		await expect(closed.acp.closeSession({ sessionId: closed.sessionId })).rejects.toMatchObject(
			notFound(closed.sessionId),
		);
		await expect(closed.acp.closeSession({ sessionId: "never-opened" })).rejects.toMatchObject(
			notFound("never-opened"),
		);
		const disposed = await open();
		await disposed.acp.dispose();
		await expect(disposed.acp.closeSession({ sessionId: disposed.sessionId })).rejects.toMatchObject(
			notFound(disposed.sessionId),
		);
	} finally {
		for (const { acp, cleanup } of opened) {
			await acp.dispose();
			await cleanup().catch(() => {});
		}
		dir.removeSync();
	}
});

it("names on standard error a result an ACP close could not store whose notice the client's transport refused", async () => {
	const row = await endWhileTheWriteIsHeld(true, { first: "close", refuseNotice: true });
	expect(row.saved).toBe(false);
	expect(row.notices, `UNKNOWN: no notice was sent to the client's transport ${JSON.stringify(row)}`).toHaveLength(1);
	expect(row.traffic, JSON.stringify(row)).toEqual(["notice started", "notice refused", "first close answered"]);
	expect(row.stderr, JSON.stringify(row)).toHaveLength(1);
	expect(row.stderr[0]).toContain(WRITE_ERROR);
});

/**
 * Over the product's own ACP transport (`createAcpConnection`, with its inbound drain): the client sends session/close
 * and its input ends (EOF) while the close's write of a queued Bash result is held; that write then fails. With
 * `clientReads`, the client still reads the agent's output (a half-close); else its process is gone and every later
 * write to it fails with EPIPE, while the connection's signal is still open (the transport aborts it only after its
 * inbound drain, which waits for that close). Reads whether the signal was open while the write was held, whether the
 * connection closed, the notices the client read, how many writes it refused, and what standard error got that names
 * the command.
 */
async function closeThenTheClientGoes(clientReads: boolean) {
	const dir = TempDir.createSync("@pi-acp-client-goes-");
	const backend = new MemoryBackend();
	const storage = new IndexedSessionStorage(backend);
	await storage.initialize();
	const manager = SessionManager.create(dir.path(), "/acp-client-goes/proj", storage);
	const fixture = await createTestSession({ sessionManager: manager });
	const { session } = fixture;
	const held = Promise.withResolvers<void>();
	const writing = Promise.withResolvers<void>();
	const stderr: string[] = [];
	const received: AnyMessage[] = [];
	const answers = new Map<number, PromiseWithResolvers<AnyMessage>>();
	let gone = false;
	let refusedWrites = 0;
	const inbound = new TransformStream<AnyMessage, AnyMessage>();
	const toAgent = inbound.writable.getWriter();
	const writable = new WritableStream<AnyMessage>({
		write(message) {
			if (gone) {
				refusedWrites++;
				throw Object.assign(new Error("write EPIPE (the client process is gone)"), { code: "EPIPE" });
			}
			received.push(message);
			const id = "id" in message && typeof message.id === "number" ? message.id : undefined;
			if (id !== undefined && !("method" in message)) answers.get(id)?.resolve(message);
		},
	});
	const connection = createAcpConnection({ readable: inbound.readable, writable }, async () => session);
	const request = (id: number, method: string, params: unknown) => {
		const answer = Promise.withResolvers<AnyMessage>();
		answers.set(id, answer);
		void toAgent.write({ jsonrpc: "2.0", id, method, params } as AnyMessage);
		return answer.promise;
	};
	try {
		manager.appendMessage(userMsg("seed request"));
		manager.appendMessage(assistantMsg("seed answer"));
		await session.flushToDisk();
		const file = manager.getSessionFile();
		if (!file || backend.sessions.get(file) === undefined) throw new Error("UNKNOWN: the backend has no journal");
		let writes = 0;
		const hold = async (text: string) => {
			if (!text.includes(COMMAND)) return;
			writes++;
			writing.resolve();
			await held.promise;
			throw Object.assign(new Error(WRITE_ERROR), { code: "ENOSPC" });
		};
		const append = backend.append.bind(backend);
		vi.spyOn(backend, "append").mockImplementation(async (p, line) => {
			await hold(line);
			await append(p, line);
		});
		const writeFull = backend.writeFull.bind(backend);
		vi.spyOn(backend, "writeFull").mockImplementation(async (p, text) => {
			await hold(text);
			await writeFull(p, text);
		});
		vi.spyOn(process.stderr, "write").mockImplementation(((chunk: string | Uint8Array) => {
			if (String(chunk).includes(`\`${COMMAND}\``)) stderr.push(String(chunk));
			return true;
		}) as typeof process.stderr.write);
		await request(1, "initialize", { protocolVersion: 1, clientCapabilities: {} });
		const created = await request(2, "session/new", { cwd: dir.path(), mcpServers: [] });
		const result = "result" in created ? (created.result as { sessionId?: unknown }) : undefined;
		const sessionId = typeof result?.sessionId === "string" ? result.sessionId : undefined;
		if (!sessionId) throw new Error(`UNKNOWN: session/new gave no session id: ${JSON.stringify(created)}`);
		queueBashResult(session);
		void request(3, "session/close", { sessionId });
		await writing.promise;
		if (!clientReads) gone = true;
		await toAgent.close();
		// A timer turn: the transport reads the EOF and starts its inbound drain.
		await settle();
		const signalOpenWhileTheWriteWasHeld = !connection.signal.aborted;
		held.resolve();
		const closedInTime = await Promise.race([connection.closed.then(() => true), Bun.sleep(5000).then(() => false)]);
		expect(writes, "UNKNOWN: the storage was not asked to write the Bash result").toBeGreaterThan(0);
		const journal = backend.sessions.get(file) ?? "";
		const notices = received.filter(
			message =>
				"method" in message && message.method === "session/update" && JSON.stringify(message).includes(COMMAND),
		);
		return {
			signalOpenWhileTheWriteWasHeld,
			closedInTime,
			notices: notices.length,
			refusedWrites,
			stderr,
			saved: journal.includes(COMMAND),
		};
	} finally {
		held.resolve();
		vi.restoreAllMocks();
		await toAgent.close().catch(() => {});
		await fixture.cleanup().catch(() => {});
		dir.removeSync();
	}
}

it("control: over the ACP transport, a client that still reads after its input ended gets the notice of the lost result, and standard error none", async () => {
	const row = await closeThenTheClientGoes(true);
	expect(row.saved).toBe(false);
	expect(row.closedInTime, JSON.stringify(row)).toBe(true);
	expect(row.notices, JSON.stringify(row)).toBe(1);
	expect(row.stderr, JSON.stringify(row)).toEqual([]);
});

it("names on standard error, over the ACP transport, a lost result whose notice failed with EPIPE because the client process went away", async () => {
	const row = await closeThenTheClientGoes(false);
	expect(row.saved).toBe(false);
	expect(
		row.signalOpenWhileTheWriteWasHeld,
		`UNKNOWN: the signal aborted before the write ${JSON.stringify(row)}`,
	).toBe(true);
	expect(row.closedInTime, `UNKNOWN: the connection did not close ${JSON.stringify(row)}`).toBe(true);
	expect(
		row.refusedWrites,
		`UNKNOWN: the agent wrote nothing after the client went ${JSON.stringify(row)}`,
	).toBeGreaterThan(0);
	expect(row.stderr, JSON.stringify(row)).toHaveLength(1);
	expect(row.stderr[0]).toContain(WRITE_ERROR);
});

/** Queues a Bash result on `session` as a command that ended during a turn does. */
function queueBashResult(session: AgentSession): void {
	Object.defineProperty(session, "isStreaming", { configurable: true, get: () => true });
	try {
		session.recordBashResult(COMMAND, {
			output: "done",
			exitCode: 0,
			cancelled: false,
			truncated: false,
			totalLines: 1,
			totalBytes: 4,
			outputLines: 1,
			outputBytes: 4,
		});
	} finally {
		Reflect.deleteProperty(session, "isStreaming");
	}
	expect(session.hasPendingBashMessages, "UNKNOWN: the Bash result was not queued").toBe(true);
}

/**
 * An agent dir of its own, with a cwd in it, and a factory that hands each ACP session a file-backed test session in
 * the agent dir's default place (so session/load and session/resume find what it stores). `onCreate` sees each one.
 */
async function inAnAgentDir<T>(
	run: (env: { cwd: string; factory: (dir: string) => Promise<AgentSession>; sessions: AgentSession[] }) => Promise<T>,
	onCreate: (session: AgentSession, index: number) => Promise<void> | void = () => {},
): Promise<T> {
	const root = TempDir.createSync("@pi-acp-reopen-");
	const previousAgentDir = getAgentDir();
	const agentDir = path.join(root.path(), "agent");
	const cwd = path.join(root.path(), "cwd");
	fs.mkdirSync(agentDir, { recursive: true });
	fs.mkdirSync(cwd, { recursive: true });
	setAgentDir(agentDir);
	const fixtures: Array<{ cleanup: () => Promise<void> }> = [];
	const sessions: AgentSession[] = [];
	const factory = async (dir: string) => {
		const fixture = await createTestSession({
			sessionManager: SessionManager.create(dir, undefined, new FileSessionStorage()),
		});
		fixtures.push(fixture);
		sessions.push(fixture.session);
		await onCreate(fixture.session, sessions.length - 1);
		return fixture.session;
	};
	try {
		return await run({ cwd, factory, sessions });
	} finally {
		vi.restoreAllMocks();
		for (const fixture of fixtures) await fixture.cleanup().catch(() => {});
		setAgentDir(previousAgentDir);
		root.removeSync();
	}
}

/** Stores the journal of `session` with two user entries (no model to restore), and answers its file. */
async function storeJournal(session: AgentSession): Promise<string> {
	const manager = session.sessionManager;
	manager.appendMessage(userMsg("seed request"));
	manager.appendMessage(userMsg("seed follow-up"));
	await manager.ensureOnDisk();
	await session.flushToDisk();
	const file = manager.getSessionFile();
	if (!file || !fs.existsSync(file)) throw new Error("UNKNOWN: the session has no journal file");
	return file;
}

/** Holds the first disposal of `session` until `held` settles; `holding` settles when it starts. */
function holdTheDisposal(session: AgentSession, held: Promise<void>, holding: PromiseWithResolvers<void>): void {
	const realDispose = session.dispose.bind(session);
	let heldOnce = false;
	vi.spyOn(session, "dispose").mockImplementation(async options => {
		if (!heldOnce) {
			heldOnce = true;
			holding.resolve();
			await held;
		}
		return realDispose(options);
	});
}

/**
 * How long a session/load or session/resume gets to answer before the next request. A real wait: the rows read that
 * such a request does not answer while a close of its session is in flight, and nothing signals a request that waits.
 * A reopen that waits for nothing answers well within it (it reads one small journal).
 */
const REOPEN_WINDOW_MS = 2000;

/** What {@link reopenWhileACloseIsInFlight} read. */
interface ReopenRow {
	/** How the session/load or session/resume answered: `answered`, `failed: <error>`, or `not sent`. */
	reopened: string;
	beforeTheCloseEnded: string[];
	traffic: string[];
	/** Whether the journal held the result when `second` settled. */
	storedWhenSecondSettled: boolean | undefined;
	saved: boolean;
}

/**
 * Queues a Bash result on a file-backed ACP session, sends session/close and holds that close inside the session's
 * disposal, before it writes the result (the file store writes it synchronously, so the hold sits one step before the
 * write: the close is in flight and the result not stored). While it is held, sends `reopen` (a session/load or
 * session/resume of the same id) and gives it {@link REOPEN_WINDOW_MS} to answer, then sends `second`: the agent's
 * dispose, or another session/close. Reads what settled before the hold was let go, the whole traffic, and whether
 * the journal held the result when `second` settled and at the end.
 */
async function reopenWhileACloseIsInFlight(
	reopen: "load" | "resume" | undefined,
	second: "dispose" | "close" | undefined,
): Promise<ReopenRow> {
	const held = Promise.withResolvers<void>();
	const holding = Promise.withResolvers<void>();
	return inAnAgentDir(
		async ({ cwd, factory, sessions }) => {
			const acp = new AcpAgent(client(), factory);
			const traffic: string[] = [];
			try {
				const { sessionId } = await acp.newSession({ cwd, mcpServers: [] });
				const first = sessions[0]!;
				const file = await storeJournal(first);
				queueBashResult(first);
				const stored = () => fs.readFileSync(file, "utf8").includes(COMMAND);
				const closing = acp.closeSession({ sessionId }).then(
					() => traffic.push("first close answered"),
					(error: unknown) => traffic.push(`first close failed: ${String(error)}`),
				);
				const reached = await Promise.race([holding.promise.then(() => true), Bun.sleep(5000).then(() => false)]);
				if (!reached) throw new Error("UNKNOWN: the close never reached the session's disposal");
				let reopened = "not sent";
				let reopening: Promise<unknown> = Promise.resolve();
				if (reopen) {
					const params = { sessionId, cwd, mcpServers: [] };
					const sent = reopen === "load" ? acp.loadSession(params) : acp.resumeSession(params);
					reopening = sent.then(
						() => {
							reopened = "answered";
							traffic.push(`${reopen} answered`);
						},
						(error: unknown) => {
							reopened = `failed: ${String(error)}`;
							traffic.push(`${reopen} failed`);
						},
					);
					await Promise.race([reopening, Bun.sleep(REOPEN_WINDOW_MS)]);
				}
				let storedWhenSecondSettled: boolean | undefined;
				let secondSettled: Promise<unknown> = Promise.resolve();
				if (second) {
					const sent: Promise<unknown> = second === "dispose" ? acp.dispose() : acp.closeSession({ sessionId });
					secondSettled = sent.then(
						() => {
							storedWhenSecondSettled = stored();
							traffic.push(`second ${second} settled`);
						},
						(error: unknown) => {
							storedWhenSecondSettled = stored();
							traffic.push(`second ${second} failed: ${String(error)}`);
						},
					);
				}
				await settle();
				const beforeTheCloseEnded = [...traffic];
				held.resolve();
				await Promise.all([closing, reopening, secondSettled]);
				return { reopened, beforeTheCloseEnded, traffic, storedWhenSecondSettled, saved: stored() };
			} finally {
				held.resolve();
				await acp.dispose();
			}
		},
		(session, index) => {
			if (index === 0) holdTheDisposal(session, held.promise, holding);
		},
	);
}

/** A client that takes every update and answers nothing. */
function client(): AgentSideConnection {
	return {
		signal: new AbortController().signal,
		closed: Promise.withResolvers<void>().promise,
		extNotification: async () => undefined,
		sessionUpdate: async () => undefined,
	} as unknown as AgentSideConnection;
}

it("control: the agent's dispose waits for a session/close in flight of a file-backed session", async () => {
	const row = await reopenWhileACloseIsInFlight(undefined, "dispose");
	expect(row.saved, `UNKNOWN: the healthy close did not store the result ${JSON.stringify(row)}`).toBe(true);
	expect(row.beforeTheCloseEnded, JSON.stringify(row)).toEqual([]);
	expect(row.storedWhenSecondSettled).toBe(true);
});

it("control: a second session/close waits for the session/close in flight of a file-backed session", async () => {
	const row = await reopenWhileACloseIsInFlight(undefined, "close");
	expect(row.saved, `UNKNOWN: the healthy close did not store the result ${JSON.stringify(row)}`).toBe(true);
	expect(row.beforeTheCloseEnded, JSON.stringify(row)).toEqual([]);
	expect(row.storedWhenSecondSettled).toBe(true);
});

it("answers a session/load of a session whose close is in flight only once that close has stored the result", async () => {
	const row = await reopenWhileACloseIsInFlight("load", undefined);
	expect(row.saved, `UNKNOWN: the healthy close did not store the result ${JSON.stringify(row)}`).toBe(true);
	expect(row.beforeTheCloseEnded, JSON.stringify(row)).toEqual([]);
	expect(row.traffic, JSON.stringify(row)).toEqual(["first close answered", "load answered"]);
});

it("answers a session/resume of a session whose close is in flight only once that close has stored the result", async () => {
	const row = await reopenWhileACloseIsInFlight("resume", undefined);
	expect(row.saved, `UNKNOWN: the healthy close did not store the result ${JSON.stringify(row)}`).toBe(true);
	expect(row.beforeTheCloseEnded, JSON.stringify(row)).toEqual([]);
	expect(row.traffic, JSON.stringify(row)).toEqual(["first close answered", "resume answered"]);
});

it("settles the agent's dispose only after a session/close in flight has stored the result, also when the client loads that session again during the close", async () => {
	const row = await reopenWhileACloseIsInFlight("load", "dispose");
	expect(row.saved, `UNKNOWN: the healthy close did not store the result ${JSON.stringify(row)}`).toBe(true);
	expect(row.beforeTheCloseEnded, JSON.stringify(row)).toEqual([]);
	expect(row.storedWhenSecondSettled, JSON.stringify(row)).toBe(true);
});

it("answers a second session/close only after the session/close in flight has stored the result, also when the client loads that session again during the close", async () => {
	const row = await reopenWhileACloseIsInFlight("load", "close");
	expect(row.saved, `UNKNOWN: the healthy close did not store the result ${JSON.stringify(row)}`).toBe(true);
	expect(row.beforeTheCloseEnded, JSON.stringify(row)).toEqual([]);
	expect(row.storedWhenSecondSettled, JSON.stringify(row)).toBe(true);
});

/**
 * Two session/loads of a stored session that run at once. One of them registers a record; a Bash result is queued on
 * its session and the client sends session/close, which is held inside that session's disposal before it writes the
 * result. Only then does the other load, held until now while its session was created, register a record of the same
 * id. Then sends `second`: the agent's dispose, or another session/close. Reads what settled before the first close's
 * hold was let go, and whether the journal held the result when `second` settled and at the end.
 */
async function twoLoadsThenACloseInFlight(second: "dispose" | "close") {
	const held = Promise.withResolvers<void>();
	const holding = Promise.withResolvers<void>();
	const opening = Promise.withResolvers<void>();
	return inAnAgentDir(
		async ({ cwd, factory, sessions }) => {
			// The stored session, made and closed by an agent of its own.
			const storing = new AcpAgent(client(), factory);
			const { sessionId } = await storing.newSession({ cwd, mcpServers: [] });
			const file = await storeJournal(sessions[0]!);
			await storing.closeSession({ sessionId });
			await storing.dispose();
			const stored = () => fs.readFileSync(file, "utf8").includes(COMMAND);
			const acp = new AcpAgent(client(), factory);
			const traffic: string[] = [];
			try {
				const params = { sessionId, cwd, mcpServers: [] };
				const loads = [acp.loadSession(params), acp.loadSession(params)].map(load =>
					load.then(
						() => "loaded",
						(error: unknown) => `refused: ${String(error)}`,
					),
				);
				const firstLoad = await Promise.race(loads);
				if (firstLoad !== "loaded") throw new Error(`UNKNOWN: the first load did not succeed: ${firstLoad}`);
				queueBashResult(sessions[1]!);
				const closing = acp.closeSession({ sessionId }).then(
					() => traffic.push("first close answered"),
					(error: unknown) => traffic.push(`first close failed: ${String(error)}`),
				);
				const reached = await Promise.race([holding.promise.then(() => true), Bun.sleep(5000).then(() => false)]);
				if (!reached) throw new Error("UNKNOWN: the close never reached the session's disposal");
				opening.resolve();
				const loaded = await Promise.all(loads);
				if (loaded.some(load => load !== "loaded")) throw new Error(`UNKNOWN: a load did not succeed: ${loaded}`);
				if (sessions.length !== 3)
					throw new Error(`UNKNOWN: the loads made ${sessions.length - 1} sessions, not 2`);
				let storedWhenSecondSettled: boolean | undefined;
				const sent: Promise<unknown> = second === "dispose" ? acp.dispose() : acp.closeSession({ sessionId });
				const secondSettled = sent.then(
					() => {
						storedWhenSecondSettled = stored();
						traffic.push(`second ${second} settled`);
					},
					(error: unknown) => {
						storedWhenSecondSettled = stored();
						traffic.push(`second ${second} failed: ${String(error)}`);
					},
				);
				await settle();
				const beforeTheCloseEnded = [...traffic];
				held.resolve();
				await Promise.all([closing, secondSettled]);
				return { beforeTheCloseEnded, traffic, storedWhenSecondSettled, saved: stored() };
			} finally {
				held.resolve();
				opening.resolve();
				await acp.dispose();
			}
		},
		async (session, index) => {
			// Session 0 is the stored one's own; 1 is the first load's; 2, the other load's, waits to be let go.
			if (index === 1) holdTheDisposal(session, held.promise, holding);
			if (index === 2) await opening.promise;
		},
	);
}

it("answers a second session/close only after an earlier close of the session has stored the result, also when a load already opening registered a new record during that close", async () => {
	const row = await twoLoadsThenACloseInFlight("close");
	expect(row.saved, `UNKNOWN: the healthy close did not store the result ${JSON.stringify(row)}`).toBe(true);
	expect(row.beforeTheCloseEnded, JSON.stringify(row)).toEqual([]);
	expect(row.storedWhenSecondSettled, JSON.stringify(row)).toBe(true);
});

it("settles the agent's dispose only after every close in flight has stored its result, also two closes of one session id", async () => {
	const row = await twoLoadsThenACloseInFlight("dispose");
	expect(row.saved, `UNKNOWN: the healthy close did not store the result ${JSON.stringify(row)}`).toBe(true);
	expect(row.beforeTheCloseEnded, JSON.stringify(row)).toEqual([]);
	expect(row.storedWhenSecondSettled, JSON.stringify(row)).toBe(true);
});

it("names as not found (-32002) a _session/steering of a session the agent does not hold, and a session/load, session/resume or session/fork of an id never stored", async () => {
	await inAnAgentDir(async ({ cwd, factory }) => {
		const acp = new AcpAgent(client(), factory);
		try {
			const { sessionId } = await acp.newSession({ cwd, mcpServers: [] });
			await acp.closeSession({ sessionId });
			const outcome = (request: Promise<unknown>) =>
				request.then(
					answer => ({ answered: answer ?? null }),
					(error: unknown) => ({
						code: typeof error === "object" && error !== null && "code" in error ? error.code : undefined,
						message: String(error),
					}),
				);
			const steer = (id: string) =>
				outcome(acp.extMethod("_session/steering", { sessionId: id, prompt: [{ type: "text", text: "hi" }] }));
			const never = "never-stored-session";
			const params = { sessionId: never, cwd, mcpServers: [] };
			const read = {
				steeringOfTheClosedSession: await steer(sessionId),
				steeringOfANeverOpenedSession: await steer(never),
				load: await outcome(acp.loadSession(params)),
				resume: await outcome(acp.resumeSession(params)),
				fork: await outcome(acp.unstable_forkSession(params)),
				// Control: the closed session is stored, so a load of it answers.
				loadOfTheStoredSession: await outcome(acp.loadSession({ sessionId, cwd, mcpServers: [] })),
			};
			const notFound = (id: string) => ({ code: -32002, message: expect.stringContaining(id) });
			expect(read).toMatchObject({
				steeringOfTheClosedSession: notFound(sessionId),
				steeringOfANeverOpenedSession: notFound(never),
				load: notFound(never),
				resume: notFound(never),
				fork: notFound(never),
				loadOfTheStoredSession: { answered: expect.anything() },
			});
		} finally {
			await acp.dispose();
		}
	});
});

it("tells the ACP client of a warning the session reported outside a prompt turn, by the event mapper's rule and text, and of no info notice", async () => {
	await inAnAgentDir(async ({ cwd, factory, sessions }) => {
		const texts: string[] = [];
		const recorder = {
			signal: new AbortController().signal,
			closed: Promise.withResolvers<void>().promise,
			extNotification: async () => undefined,
			sessionUpdate: async ({ update }: { update: { content?: { text?: string } } }) => {
				texts.push(update.content?.text ?? "");
			},
		} as unknown as AgentSideConnection;
		const acp = new AcpAgent(recorder, factory);
		try {
			const { sessionId } = await acp.newSession({ cwd, mcpServers: [] });
			const session = sessions[0]!;
			session.emitNotice("info", "an info notice outside a turn", "usage");
			session.emitNotice("warning", "a warning notice outside a turn", "usage");
			// The close names the session: delivery of what was held for the bootstrap guard opens, before it answers.
			await acp.closeSession({ sessionId });
			expect(texts.filter(text => text.includes("notice outside a turn"))).toEqual([
				"Warning: a warning notice outside a turn",
			]);
		} finally {
			await acp.dispose();
		}
	});
});
