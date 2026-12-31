/**
 * An ACP client hears what the session's journal could not store, also outside a prompt turn: a write its storage
 * failed under an aborted navigation's Bash append (the journal's persistence-failure observer, as the terminal and
 * an RPC client hear it), and a queued Bash result an explicit `session/close` could not store (the session's error
 * notice, sent before the close answers). A `session/close` or `session/cancel` of a session whose close (a first
 * `session/close`, or the ACP agent's dispose) is still writing answers only when that close has ended, as it does: a
 * client may drop the connection on the first answer; the agent's dispose settles only after every close in flight;
 * a `session/load`, `session/resume` or `session/fork` of a closing session answers only once that close has ended,
 * also when two loads of the session ran at once (they open one session) and when the closing session is a handle an
 * extension moved to the same journal. A load sent during the dispose, or still opening when it began (also one past
 * its factory call), is refused, and the dispose settles only once it disposed what it opened, so no session outlives
 * it. A store that could not be listed, or a session file the listing could not read, is named as such, not as a
 * session never stored. A notice the client can no longer get (its connection dropped, its transport refused the
 * send, during a prompt turn or outside one, or the dispose ended while the notice waited for the bootstrap guard)
 * goes to standard error, and so do, at the process's teardown, a Bash result a close still holds unstored, a Bash
 * result appended that its storage has not confirmed, and a notice still in a send the client does not read. The ACP
 * agent, the session, its Bash queue and its journal are real; only the storage's failed or held write (or an
 * unreadable session directory or file) is injected, and the client is a recorder (or the product's own transport).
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
import {
	defaultSessionStorage,
	FileSessionStorage,
	setDefaultSessionStorage,
} from "@oh-my-pi/pi-coding-agent/session/session-storage";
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
	/**
	 * When the agent's report at the process's teardown runs (`reportUnstoredResults`, which `runAcpMode` calls
	 * shortly before the exit deadline): while the write is held, or once every end answered.
	 */
	report?: "held" | "after";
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
		if (ending.report === "held") acp.reportUnstoredResults();
		const beforeTheWriteEnded = [...traffic];
		held.resolve();
		await Promise.race([delivering.promise, Promise.all(sent)]);
		await settle();
		const beforeTheNoticeWasDelivered = [...traffic];
		delivery.resolve();
		const answers = await Promise.all(sent);
		if (ending.report === "after") acp.reportUnstoredResults();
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

it("control: once an ACP close stored the queued Bash result, the agent's report at the process's teardown names nothing on standard error", async () => {
	const row = await endWhileTheWriteIsHeld(false, { first: "close", report: "after" });
	expect(row, JSON.stringify(row)).toMatchObject({ saved: true, answers: [{}], notices: [], stderr: [] });
});

for (const first of ["close", "dispose"] as const) {
	it(`names on standard error, at the process's teardown, a Bash result whose journal write the ${first === "close" ? "ACP close" : "agent's dispose"} still holds`, async () => {
		const row = await endWhileTheWriteIsHeld(false, { first, report: "held" });
		expect(row.saved, `UNKNOWN: the released write did not store the result ${JSON.stringify(row)}`).toBe(true);
		expect(row.notices, JSON.stringify(row)).toEqual([]);
		expect(row.stderr, JSON.stringify(row)).toHaveLength(1);
		expect(row.stderr[0]).toContain("is not saved to session");
	});
}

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
	/** How the session/load, session/resume or session/fork answered: `answered`, `failed: <error>`, or `not sent`. */
	reopened: string;
	beforeTheCloseEnded: string[];
	traffic: string[];
	/** Whether the journal held the result when `second` settled. */
	storedWhenSecondSettled: boolean | undefined;
	saved: boolean;
	/** For a fork: whether the forked session's transcript holds the result. */
	forkHolds: boolean | undefined;
}

/**
 * Queues a Bash result on a file-backed ACP session, sends session/close and holds that close inside the session's
 * disposal, before it writes the result (the file store writes it synchronously, so the hold sits one step before the
 * write: the close is in flight and the result not stored). While it is held, sends `reopen` (a session/load,
 * session/resume or session/fork of the same id) and gives it {@link REOPEN_WINDOW_MS} to answer, then sends `second`:
 * the agent's dispose, or another session/close. Reads what settled before the hold was let go, the whole traffic,
 * whether the journal held the result when `second` settled and at the end, and whether a fork's transcript holds it.
 */
async function reopenWhileACloseIsInFlight(
	reopen: "load" | "resume" | "fork" | undefined,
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
					const sent: Promise<unknown> =
						reopen === "load"
							? acp.loadSession(params)
							: reopen === "resume"
								? acp.resumeSession(params)
								: acp.unstable_forkSession(params);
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
				// The fork's session is the one made after the first: its own entries, whatever its storage wrote yet.
				const forked = reopen === "fork" ? sessions[1] : undefined;
				const forkHolds = forked ? JSON.stringify(forked.sessionManager.getEntries()).includes(COMMAND) : undefined;
				return { reopened, beforeTheCloseEnded, traffic, storedWhenSecondSettled, saved: stored(), forkHolds };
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

it("answers a session/fork of a session whose close is in flight only once that close has stored the result, and the fork holds it", async () => {
	const row = await reopenWhileACloseIsInFlight("fork", undefined);
	expect(row.saved, `UNKNOWN: the healthy close did not store the result ${JSON.stringify(row)}`).toBe(true);
	expect(row.beforeTheCloseEnded, JSON.stringify(row)).toEqual([]);
	expect(row.traffic, JSON.stringify(row)).toEqual(["first close answered", "fork answered"]);
	expect(row.forkHolds, JSON.stringify(row)).toBe(true);
});

/** A request {@link twoLoadsThenAThirdRequest} sends while the first close is held. */
type ThirdRequest = "load" | "resume" | "fork" | "close" | "dispose";

/**
 * Two session/loads of one stored session run at once (a session made for the second waits until the close below is
 * held). A Bash result is queued on the first load's session, and session/close of it is held inside that session's
 * disposal before it writes the result. Then, with `closeSecond`, the client closes the session again, and sends
 * `third` with {@link REOPEN_WINDOW_MS} to answer (with `thirdAfterRelease`, only once the first close ended). Reads
 * how many sessions the loads made, the traffic before the first close's hold was let go and after, and whether the
 * journal held the result when each answer came.
 */
async function twoLoadsThenAThirdRequest(options: {
	closeSecond: boolean;
	third?: ThirdRequest;
	thirdAfterRelease?: boolean;
}) {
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
			const track = (name: string, request: Promise<unknown>) =>
				request.then(
					() => {
						traffic.push(`${name} answered (stored=${stored()})`);
					},
					(error: unknown) => {
						const code = typeof error === "object" && error !== null && "code" in error ? error.code : "-";
						traffic.push(`${name} failed ${code} (stored=${stored()})`);
					},
				);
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
				const closing = track("first close", acp.closeSession({ sessionId }));
				const reached = await Promise.race([holding.promise.then(() => true), Bun.sleep(5000).then(() => false)]);
				if (!reached) throw new Error("UNKNOWN: the close never reached the session's disposal");
				opening.resolve();
				const loaded = await Promise.all(loads);
				if (loaded.some(load => load !== "loaded")) throw new Error(`UNKNOWN: a load did not succeed: ${loaded}`);
				const sessionsTheLoadsMade = sessions.length - 1;
				let second: Promise<unknown> = Promise.resolve();
				if (options.closeSecond) {
					second = track("second close", acp.closeSession({ sessionId }));
					await settle();
				}
				const send = (third: ThirdRequest): Promise<unknown> =>
					track(
						`third ${third}`,
						third === "load"
							? acp.loadSession(params)
							: third === "resume"
								? acp.resumeSession(params)
								: third === "fork"
									? acp.unstable_forkSession(params)
									: third === "close"
										? acp.closeSession({ sessionId })
										: acp.dispose(),
					);
				let thirdRequest: Promise<unknown> = Promise.resolve();
				if (options.third && !options.thirdAfterRelease) {
					thirdRequest = send(options.third);
					await Promise.race([thirdRequest, Bun.sleep(REOPEN_WINDOW_MS)]);
				}
				await settle();
				const beforeTheFirstCloseEnded = [...traffic];
				held.resolve();
				await Promise.all([closing, second, thirdRequest]);
				if (options.third && options.thirdAfterRelease) await send(options.third);
				return { sessionsTheLoadsMade, beforeTheFirstCloseEnded, traffic, saved: stored() };
			} finally {
				held.resolve();
				opening.resolve();
				await acp.dispose();
			}
		},
		async (session, index) => {
			// Session 0 is the stored one's own; 1 is the first load's; a session made for the other load waits.
			if (index === 1) holdTheDisposal(session, held.promise, holding);
			if (index === 2) await opening.promise;
		},
	);
}

it("control: two session/loads of a session at once, then a session/close held while it writes: the close stores the result, and nothing else answers before it ends", async () => {
	const row = await twoLoadsThenAThirdRequest({ closeSecond: false });
	expect(row.saved, `UNKNOWN: the close did not store the result ${JSON.stringify(row)}`).toBe(true);
	expect(row.beforeTheFirstCloseEnded, JSON.stringify(row)).toEqual([]);
	expect(row.traffic, JSON.stringify(row)).toEqual(["first close answered (stored=true)"]);
});

it("control: once the close of a session two loads opened at once has ended, a session/load of it answers and reads the stored result", async () => {
	const row = await twoLoadsThenAThirdRequest({ closeSecond: true, third: "load", thirdAfterRelease: true });
	expect(row.saved, `UNKNOWN: the close did not store the result ${JSON.stringify(row)}`).toBe(true);
	expect(
		row.traffic.filter(line => line.startsWith("third load")),
		JSON.stringify(row),
	).toEqual(["third load answered (stored=true)"]);
});

for (const third of ["load", "resume", "fork", "close"] as const) {
	it(`answers a session/${third} of a session two loads opened at once only after its close in flight has stored the result, also after a second session/close of it`, async () => {
		const row = await twoLoadsThenAThirdRequest({ closeSecond: true, third });
		expect(row.saved, `UNKNOWN: the close did not store the result ${JSON.stringify(row)}`).toBe(true);
		expect(row.beforeTheFirstCloseEnded, JSON.stringify(row)).toEqual([]);
		expect(
			row.traffic.filter(line => line.startsWith("third")),
			JSON.stringify(row),
		).toEqual([`third ${third} answered (stored=true)`]);
	});
}

it("settles the agent's dispose only after the close in flight of a session two loads opened at once has stored the result, also after a second session/close of it", async () => {
	const row = await twoLoadsThenAThirdRequest({ closeSecond: true, third: "dispose" });
	expect(row.saved, `UNKNOWN: the close did not store the result ${JSON.stringify(row)}`).toBe(true);
	expect(row.beforeTheFirstCloseEnded, JSON.stringify(row)).toEqual([]);
	expect(
		row.traffic.filter(line => line.startsWith("third")),
		JSON.stringify(row),
	).toEqual(["third dispose answered (stored=true)"]);
});

/**
 * `loads` session/loads of one stored session at once (with two, a session made for the second waits until the first
 * load answered and a Bash result is queued on its session), then the agent's dispose. Reads how many sessions the
 * loads made, how many of them the dispose left undisposed, and whether the journal held the result after it.
 */
async function loadsThenTheDispose(loads: 1 | 2) {
	const opening = Promise.withResolvers<void>();
	return inAnAgentDir(
		async ({ cwd, factory, sessions }) => {
			const storing = new AcpAgent(client(), factory);
			const { sessionId } = await storing.newSession({ cwd, mcpServers: [] });
			const file = await storeJournal(sessions[0]!);
			await storing.closeSession({ sessionId });
			await storing.dispose();
			const stored = () => fs.readFileSync(file, "utf8").includes(COMMAND);
			const acp = new AcpAgent(client(), factory);
			try {
				const params = { sessionId, cwd, mcpServers: [] };
				const sent = Array.from({ length: loads }, () =>
					acp.loadSession(params).then(
						() => "loaded",
						(error: unknown) => `refused: ${String(error)}`,
					),
				);
				const firstLoad = await Promise.race(sent);
				if (firstLoad !== "loaded") throw new Error(`UNKNOWN: the first load did not succeed: ${firstLoad}`);
				queueBashResult(sessions[1]!);
				opening.resolve();
				const loaded = await Promise.all(sent);
				if (loaded.some(load => load !== "loaded")) throw new Error(`UNKNOWN: a load did not succeed: ${loaded}`);
				await acp.dispose();
				const opened = sessions.slice(1);
				return {
					sessionsTheLoadsMade: opened.length,
					undisposed: opened.filter(session => !session.isDisposed).length,
					storedAfterDispose: stored(),
				};
			} finally {
				opening.resolve();
				await acp.dispose();
			}
		},
		async (_session, index) => {
			if (index === 2) await opening.promise;
		},
	);
}

it("control: the agent's dispose closes a session one session/load opened and stores the Bash result queued on it", async () => {
	const row = await loadsThenTheDispose(1);
	expect(row, JSON.stringify(row)).toEqual({ sessionsTheLoadsMade: 1, undisposed: 0, storedAfterDispose: true });
});

it("leaves no session of two session/loads of one id at once undisposed by the agent's dispose, which stores the Bash result queued on the first", async () => {
	const row = await loadsThenTheDispose(2);
	expect(row, JSON.stringify(row)).toMatchObject({ undisposed: 0, storedAfterDispose: true });
});

/**
 * A stored session, and a handle an extension moved to it (`acp-session-handles.json`, as the agent writes it). The
 * client loads the handle, a Bash result is queued on its session, and session/close of the handle is held inside the
 * session's disposal before it writes the result to the stored session's journal. Then sends `reopen` of the stored
 * session's own id with {@link REOPEN_WINDOW_MS} to answer. Reads the traffic before the hold was let go and after,
 * and whether the journal held the result when the reopen answered.
 */
async function reopenTheJournalOfAHandleWhoseCloseIsInFlight(reopen: "load" | "fork" | undefined) {
	const held = Promise.withResolvers<void>();
	const holding = Promise.withResolvers<void>();
	return inAnAgentDir(
		async ({ cwd, factory, sessions }) => {
			const storing = new AcpAgent(client(), factory);
			const { sessionId } = await storing.newSession({ cwd, mcpServers: [] });
			const file = await storeJournal(sessions[0]!);
			await storing.closeSession({ sessionId });
			await storing.dispose();
			const handle = "acp-handle-an-extension-moved";
			await Bun.write(path.join(getAgentDir(), "acp-session-handles.json"), JSON.stringify({ [handle]: sessionId }));
			const stored = () => fs.readFileSync(file, "utf8").includes(COMMAND);
			const acp = new AcpAgent(client(), factory);
			const traffic: string[] = [];
			try {
				await acp.loadSession({ sessionId: handle, cwd, mcpServers: [] });
				const journal = sessions[1]?.sessionManager.getSessionFile();
				if (!journal || path.resolve(journal) !== path.resolve(file))
					throw new Error(`UNKNOWN: the handle did not load the stored session's journal: ${journal}`);
				queueBashResult(sessions[1]!);
				const closing = acp.closeSession({ sessionId: handle }).then(
					() => traffic.push("close of the handle answered"),
					(error: unknown) => traffic.push(`close of the handle failed: ${String(error)}`),
				);
				const reached = await Promise.race([holding.promise.then(() => true), Bun.sleep(5000).then(() => false)]);
				if (!reached) throw new Error("UNKNOWN: the close never reached the session's disposal");
				let reopening: Promise<unknown> = Promise.resolve();
				if (reopen) {
					const params = { sessionId, cwd, mcpServers: [] };
					const sent: Promise<unknown> =
						reopen === "load" ? acp.loadSession(params) : acp.unstable_forkSession(params);
					reopening = sent.then(
						() => traffic.push(`${reopen} answered (stored=${stored()})`),
						(error: unknown) => traffic.push(`${reopen} failed: ${String(error)}`),
					);
					await Promise.race([reopening, Bun.sleep(REOPEN_WINDOW_MS)]);
				}
				await settle();
				const beforeTheCloseEnded = [...traffic];
				held.resolve();
				await Promise.all([closing, reopening]);
				return { beforeTheCloseEnded, traffic, saved: stored() };
			} finally {
				held.resolve();
				await acp.dispose();
			}
		},
		(session, index) => {
			// Session 0 is the stored one's own; 1 is the handle's.
			if (index === 1) holdTheDisposal(session, held.promise, holding);
		},
	);
}

it("control: a session/close of a handle an extension moved to a stored session stores the Bash result queued on it in that session's journal", async () => {
	const row = await reopenTheJournalOfAHandleWhoseCloseIsInFlight(undefined);
	expect(row, JSON.stringify(row)).toEqual({
		beforeTheCloseEnded: [],
		traffic: ["close of the handle answered"],
		saved: true,
	});
});

for (const reopen of ["load", "fork"] as const) {
	it(`answers a session/${reopen} of a stored session only once a close in flight of a handle moved to it has stored the result in its journal`, async () => {
		const row = await reopenTheJournalOfAHandleWhoseCloseIsInFlight(reopen);
		expect(row.saved, `UNKNOWN: the close did not store the result ${JSON.stringify(row)}`).toBe(true);
		expect(row.beforeTheCloseEnded, JSON.stringify(row)).toEqual([]);
		expect(row.traffic, JSON.stringify(row)).toEqual([
			"close of the handle answered",
			`${reopen} answered (stored=true)`,
		]);
	});
}

/**
 * A stored, file-backed session the agent holds, whose first disposal is held. The client sends a session/load of it
 * `before` the agent's dispose, or `during` it (once the dispose's close of the session is held). Reads how the load
 * and the dispose settled, and how many of the sessions the agent made it left undisposed.
 */
async function loadAroundTheDispose(when: "before" | "during") {
	const held = Promise.withResolvers<void>();
	const holding = Promise.withResolvers<void>();
	return inAnAgentDir(
		async ({ cwd, factory, sessions }) => {
			const acp = new AcpAgent(client(), factory);
			const traffic: string[] = [];
			try {
				const { sessionId } = await acp.newSession({ cwd, mcpServers: [] });
				await storeJournal(sessions[0]!);
				const load = () =>
					acp.loadSession({ sessionId, cwd, mcpServers: [] }).then(
						() => traffic.push("load answered"),
						(error: unknown) => traffic.push(`load failed: ${String(error)}`),
					);
				let loading: Promise<unknown> = Promise.resolve();
				if (when === "before") await load();
				const disposing = acp.dispose().then(() => traffic.push("dispose settled"));
				const reached = await Promise.race([holding.promise.then(() => true), Bun.sleep(5000).then(() => false)]);
				if (!reached) throw new Error("UNKNOWN: the dispose never reached the session's disposal");
				if (when === "during") loading = load();
				await settle();
				held.resolve();
				await disposing;
				await Promise.race([loading, Bun.sleep(5000)]);
				return {
					traffic: traffic.toSorted(),
					sessions: sessions.length,
					undisposed: sessions.filter(session => !session.isDisposed).length,
				};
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

it("control: a session/load sent before the agent's dispose answers, and the dispose closes the session", async () => {
	const row = await loadAroundTheDispose("before");
	expect(row, JSON.stringify(row)).toEqual({
		traffic: ["dispose settled", "load answered"],
		sessions: 1,
		undisposed: 0,
	});
});

it("refuses a session/load sent during the agent's dispose, and leaves no session it opened undisposed", async () => {
	const row = await loadAroundTheDispose("during");
	expect(row.traffic, JSON.stringify(row)).toEqual([
		"dispose settled",
		expect.stringMatching(/^load failed: .*ACP agent is shutting down/),
	]);
	expect(row.undisposed, JSON.stringify(row)).toBe(0);
});

/**
 * A stored session, closed, then a session/load of it whose session the factory holds once it made it. With
 * `disposeFirst`, the agent's dispose starts while the load is still opening (it waits for the factory call it holds,
 * and the list of sessions it closes is already taken); then the load goes on. A Bash
 * result is queued on the session if the load answered, and the agent is disposed (again). Reads how the load answered,
 * whether the journal holds the result, whether it is still queued, and how many of the sessions the agent made it
 * left undisposed.
 */
async function loadOpeningAtTheDispose(disposeFirst: boolean) {
	const entering = Promise.withResolvers<void>();
	const letOpen = Promise.withResolvers<void>();
	return inAnAgentDir(
		async ({ cwd, factory, sessions }) => {
			const acp = new AcpAgent(client(), factory);
			try {
				const { sessionId } = await acp.newSession({ cwd, mcpServers: [] });
				const file = await storeJournal(sessions[0]!);
				await acp.closeSession({ sessionId });
				const loading = acp.loadSession({ sessionId, cwd, mcpServers: [] }).then(
					() => "answered",
					(error: unknown) => `failed: ${String(error)}`,
				);
				const entered = await Promise.race([entering.promise.then(() => true), Bun.sleep(5000).then(() => false)]);
				if (!entered) throw new Error("UNKNOWN: the load never made its session");
				// The dispose waits for the factory call it holds, so it starts here and the load goes on.
				const disposing = disposeFirst ? acp.dispose() : undefined;
				letOpen.resolve();
				await disposing;
				const load = await loading;
				if (load === "answered") queueBashResult(sessions[1]!);
				await acp.dispose();
				return {
					load,
					stored: fs.readFileSync(file, "utf8").includes(COMMAND),
					pending: sessions[1]!.hasPendingBashMessages,
					undisposed: sessions.filter(session => !session.isDisposed).length,
				};
			} finally {
				letOpen.resolve();
				await acp.dispose();
			}
		},
		async (_session, index) => {
			if (index !== 1) return;
			entering.resolve();
			await letOpen.promise;
		},
	);
}

it("control: a session/load that opened before the agent's dispose answers, and the dispose stores the Bash result queued on it", async () => {
	const row = await loadOpeningAtTheDispose(false);
	expect(row, JSON.stringify(row)).toEqual({ load: "answered", stored: true, pending: false, undisposed: 0 });
});

it("refuses a session/load still opening when the agent's dispose began, and leaves no session it opened undisposed", async () => {
	const row = await loadOpeningAtTheDispose(true);
	expect(row, JSON.stringify(row)).toEqual({
		load: expect.stringMatching(/^failed: .*ACP agent is shutting down/),
		stored: false,
		pending: false,
		undisposed: 0,
	});
});

/**
 * A stored session, closed, then a session/load of it whose session the factory made, held in its switch to the
 * stored journal (after the factory call settled). With `disposeFirst`, the agent's dispose starts while the switch
 * is held. Reads how the load answered, whether the dispose settled while the switch was still held, whether the
 * load's session was disposed by the time the dispose settled, and how many sessions are left undisposed at the end.
 */
async function loadSwitchingAtTheDispose(disposeFirst: boolean) {
	const entering = Promise.withResolvers<void>();
	const letOpen = Promise.withResolvers<void>();
	return inAnAgentDir(
		async ({ cwd, factory, sessions }) => {
			const acp = new AcpAgent(client(), factory);
			try {
				const { sessionId } = await acp.newSession({ cwd, mcpServers: [] });
				await storeJournal(sessions[0]!);
				await acp.closeSession({ sessionId });
				const loading = acp.loadSession({ sessionId, cwd, mcpServers: [] }).then(
					() => "answered",
					(error: unknown) => `failed: ${String(error)}`,
				);
				const entered = await Promise.race([entering.promise.then(() => true), Bun.sleep(5000).then(() => false)]);
				if (!entered) throw new Error("UNKNOWN: the load never reached its switch");
				let disposeSettled = false;
				let loadSessionDisposedAtThatPoint: boolean | undefined;
				const disposing = disposeFirst
					? acp.dispose().then(() => {
							disposeSettled = true;
							loadSessionDisposedAtThatPoint = sessions[1]!.isDisposed;
						})
					: undefined;
				await Bun.sleep(200);
				const disposeSettledWhileHeld = disposeSettled;
				letOpen.resolve();
				await disposing;
				const load = await loading;
				await acp.dispose();
				return {
					load,
					disposeSettledWhileHeld,
					loadSessionDisposedAtThatPoint,
					undisposed: sessions.filter(session => !session.isDisposed).length,
				};
			} finally {
				letOpen.resolve();
				await acp.dispose();
			}
		},
		(session, index) => {
			if (index !== 1) return;
			const switchSession = session.switchSession.bind(session);
			vi.spyOn(session, "switchSession").mockImplementation(async (...args) => {
				entering.resolve();
				await letOpen.promise;
				return switchSession(...args);
			});
		},
	);
}

it("control: a session/load whose switch is held answers once it is let go, and the dispose after it closes the session", async () => {
	const row = await loadSwitchingAtTheDispose(false);
	expect(row, JSON.stringify(row)).toEqual({
		load: "answered",
		disposeSettledWhileHeld: false,
		loadSessionDisposedAtThatPoint: undefined,
		undisposed: 0,
	});
});

it("settles the agent's dispose only after a session/load held past its factory call has disposed the session it opened", async () => {
	const row = await loadSwitchingAtTheDispose(true);
	expect(row, JSON.stringify(row)).toEqual({
		load: expect.stringMatching(/^failed: .*ACP agent is shutting down/),
		disposeSettledWhileHeld: false,
		loadSessionDisposedAtThatPoint: true,
		undisposed: 0,
	});
});

/**
 * A stored session, closed, then a session/load of it held while it still looks its id up (the store's listing of
 * the cwd's sessions), before the factory makes its session. With `disposeFirst`, the agent's dispose starts while
 * the lookup is held. Reads how the load answered, whether the dispose settled while the lookup was still held, how
 * many sessions the factory made in all, and how many are left undisposed at the end.
 */
async function loadLookingUpAtTheDispose(disposeFirst: boolean) {
	const lookingUp = Promise.withResolvers<void>();
	const letLookUp = Promise.withResolvers<void>();
	return inAnAgentDir(async ({ cwd, factory, sessions }) => {
		const acp = new AcpAgent(client(), factory);
		try {
			const { sessionId } = await acp.newSession({ cwd, mcpServers: [] });
			await storeJournal(sessions[0]!);
			await acp.closeSession({ sessionId });
			const list = SessionManager.list.bind(SessionManager);
			vi.spyOn(SessionManager, "list").mockImplementation(async (...args) => {
				lookingUp.resolve();
				await letLookUp.promise;
				return list(...args);
			});
			const loading = acp.loadSession({ sessionId, cwd, mcpServers: [] }).then(
				() => "answered",
				(error: unknown) => `failed: ${String(error)}`,
			);
			const entered = await Promise.race([lookingUp.promise.then(() => true), Bun.sleep(5000).then(() => false)]);
			if (!entered) throw new Error("UNKNOWN: the load never looked its id up in the store's listing");
			let disposeSettled = false;
			const disposing = disposeFirst
				? acp.dispose().then(() => {
						disposeSettled = true;
					})
				: undefined;
			await Bun.sleep(200);
			const disposeSettledWhileLookingUp = disposeSettled;
			letLookUp.resolve();
			await disposing;
			const load = await loading;
			await acp.dispose();
			return {
				load,
				disposeSettledWhileLookingUp,
				sessionsMade: sessions.length,
				undisposed: sessions.filter(session => !session.isDisposed).length,
			};
		} finally {
			letLookUp.resolve();
			await acp.dispose();
		}
	});
}

it("control: a session/load whose lookup is held answers once it is let go, and the dispose after it closes the session", async () => {
	const row = await loadLookingUpAtTheDispose(false);
	expect(row, JSON.stringify(row)).toEqual({
		load: "answered",
		disposeSettledWhileLookingUp: false,
		sessionsMade: 2,
		undisposed: 0,
	});
});

it("settles the agent's dispose only after a session/load still looking its id up has ended, and that load makes no session", async () => {
	const row = await loadLookingUpAtTheDispose(true);
	expect(row, JSON.stringify(row)).toEqual({
		load: expect.stringMatching(/^failed: .*ACP agent is shutting down/),
		disposeSettledWhileLookingUp: false,
		sessionsMade: 1,
		undisposed: 0,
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

const TURN_NOTICE = "error notice the session reported around a prompt turn";

/**
 * Holds a prompt turn inside the extension command `/hold-turn`; the session reports an error notice while the turn is
 * held (`inTurn`), or once the turn ended. With `refuse`, the client's transport refuses every send that carries the
 * notice (EPIPE) while its signal stays open, as the stdio transport does while it drains its input after the client
 * process went away. Reads the texts the client took, the sends it refused, and what standard error got of the notice.
 */
async function noticeAroundATurn(inTurn: boolean, refuse: boolean) {
	const dir = TempDir.createSync("@pi-acp-turn-notice-");
	const auth = await AuthStorage.create(":memory:");
	const manager = SessionManager.create(dir.path(), dir.path(), new FileSessionStorage());
	const runtime = new ExtensionRuntime();
	const registry = new ModelRegistry(auth);
	const holding = Promise.withResolvers<void>();
	const release = Promise.withResolvers<void>();
	const extension = await loadExtensionFromFactory(
		pi => {
			pi.registerCommand("hold-turn", {
				description: "Hold the turn until the test lets it go",
				handler: async () => {
					holding.resolve();
					await release.promise;
				},
			});
		},
		dir.path(),
		new EventBus(),
		runtime,
		"holds",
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
	const taken: string[] = [];
	const refused: string[] = [];
	const stderr: string[] = [];
	const recorder = {
		signal: new AbortController().signal,
		closed: Promise.withResolvers<void>().promise,
		extNotification: async () => undefined,
		sessionUpdate: async ({ update }: { update: { content?: { text?: string } } }) => {
			const text = update.content?.text ?? "";
			if (!text.includes(TURN_NOTICE)) return;
			if (refuse) {
				refused.push(text);
				throw Object.assign(new Error("write EPIPE (the client process went away)"), { code: "EPIPE" });
			}
			taken.push(text);
		},
	} as unknown as AgentSideConnection;
	const acp = new AcpAgent(recorder, async () => session);
	try {
		vi.spyOn(process.stderr, "write").mockImplementation(((chunk: string | Uint8Array) => {
			if (String(chunk).includes(TURN_NOTICE)) stderr.push(String(chunk));
			return true;
		}) as typeof process.stderr.write);
		const { sessionId } = await acp.newSession({ cwd: dir.path(), mcpServers: [] });
		const prompting = acp.prompt({ sessionId, prompt: [{ type: "text", text: "/hold-turn" }] });
		const reached = await Promise.race([holding.promise.then(() => true), Bun.sleep(5000).then(() => false)]);
		if (!reached) throw new Error("UNKNOWN: the prompt never reached the extension command");
		if (inTurn) session.emitNotice("error", TURN_NOTICE, "bash");
		release.resolve();
		const answer = await prompting;
		// After the turn: the client named the session (its prompt), so delivery outside a turn is open.
		if (!inTurn) session.emitNotice("error", TURN_NOTICE, "bash");
		// Lets the refused send settle: neither path waits for it.
		await Bun.sleep(50);
		return { answer, taken, refused, stderr };
	} finally {
		release.resolve();
		vi.restoreAllMocks();
		await acp.dispose();
		await session.dispose().catch(() => {});
		auth.close();
		dir.removeSync();
	}
}

it("control: an error notice reported during a prompt turn reaches a client that takes it, and standard error gets none", async () => {
	const row = await noticeAroundATurn(true, false);
	expect(row.taken, JSON.stringify(row)).toEqual([`Error: ${TURN_NOTICE}`]);
	expect(row.stderr, JSON.stringify(row)).toEqual([]);
});

it("control: an error notice reported outside a prompt turn whose send the client's transport refused goes to standard error", async () => {
	const row = await noticeAroundATurn(false, true);
	expect(row.refused, `UNKNOWN: no send of the notice was refused ${JSON.stringify(row)}`).toHaveLength(1);
	expect(row.stderr, JSON.stringify(row)).toEqual([`Error: ${TURN_NOTICE}\n`]);
});

it("names on standard error an error notice reported during a prompt turn whose send the client's transport refused", async () => {
	const row = await noticeAroundATurn(true, true);
	expect(row.refused, `UNKNOWN: no send of the notice was refused ${JSON.stringify(row)}`).toHaveLength(1);
	expect(row.stderr, JSON.stringify(row)).toEqual([`Error: ${TURN_NOTICE}\n`]);
});

/**
 * A stored session, closed. Before the client sends `method` for it, a session directory or file is made unreadable
 * (the listing's read fails, as on a store that failed for a moment): with `unreadable` "own", the session's own
 * directory; with "other", another project's beside it; with "own file", the session's own file; with "other file",
 * a session file in another project's directory; with "own stat", the store's stat of the session's own file fails
 * (EIO). With "id table", the store has an id table that names the session's file and lets the lookup fall back to
 * no listing; with "own file, id table", that store and the session's own file unreadable. Reads how the request
 * answered.
 */
async function reopenWithADirUnreadable(
	unreadable: "none" | "own" | "other" | "own file" | "other file" | "own stat" | "id table" | "own file, id table",
	method: "load" | "resume" | "fork",
) {
	return inAnAgentDir(async ({ cwd, factory, sessions }) => {
		const acp = new AcpAgent(client(), factory);
		const previous = defaultSessionStorage();
		let indexed = false;
		let bucket: string | undefined;
		try {
			const { sessionId } = await acp.newSession({ cwd, mcpServers: [] });
			const file = await storeJournal(sessions[0]!);
			await acp.closeSession({ sessionId });
			if (unreadable === "own stat") {
				const statSync = FileSessionStorage.prototype.statSync;
				vi.spyOn(FileSessionStorage.prototype, "statSync").mockImplementation(function (
					this: FileSessionStorage,
					statPath: string,
				) {
					if (statPath === file)
						throw Object.assign(new Error(`EIO: i/o error, stat '${statPath}'`), { code: "EIO" });
					return statSync.call(this, statPath);
				});
			} else if (unreadable !== "none") {
				const other = path.join(path.dirname(path.dirname(file)), "-other-");
				const otherFile = path.join(other, path.basename(file).replace(sessionId, "other"));
				if (unreadable === "other" || unreadable === "other file") {
					fs.mkdirSync(other);
					fs.copyFileSync(file, otherFile);
				}
				if (unreadable === "id table" || unreadable === "own file, id table") {
					// A store with an id table whose lookup falls back to no listing (as an externally provisioned SQL
					// store sets it): its table names the session's file.
					const storage = new FileSessionStorage();
					indexed = true;
					setDefaultSessionStorage(
						new Proxy(storage, {
							get(target, prop) {
								if (prop === "idLookupFallback") return "none";
								if (prop === "findPathsById") {
									return async (id: string) => {
										if (id !== sessionId) return [];
										const stat = fs.statSync(file);
										return [{ path: file, size: stat.size, mtimeMs: stat.mtimeMs }];
									};
								}
								const value: unknown = Reflect.get(target, prop, target);
								return typeof value === "function" ? value.bind(target) : value;
							},
						}),
					);
				}
				if (unreadable !== "id table") {
					bucket =
						unreadable === "own"
							? path.dirname(file)
							: unreadable === "other"
								? other
								: unreadable === "own file" || unreadable === "own file, id table"
									? file
									: otherFile;
					fs.chmodSync(bucket, 0o000);
					let readable = true;
					try {
						if (unreadable === "own" || unreadable === "other") fs.readdirSync(bucket);
						else fs.readFileSync(bucket);
					} catch {
						readable = false;
					}
					if (readable)
						throw new Error("UNKNOWN: the session directory is still readable (the test runs as root?)");
				}
			}
			const params = { sessionId, cwd, mcpServers: [] };
			const request: Promise<unknown> =
				method === "load"
					? acp.loadSession(params)
					: method === "resume"
						? acp.resumeSession(params)
						: acp.unstable_forkSession(params);
			const answer: { answered?: true; code?: unknown; message?: string } = await request.then(
				() => ({ answered: true as const }),
				(error: unknown) => ({
					code: typeof error === "object" && error !== null && "code" in error ? error.code : undefined,
					message: String(error),
				}),
			);
			if (bucket) fs.chmodSync(bucket, 0o755);
			return { answer, fileStillThere: fs.existsSync(file) };
		} finally {
			if (bucket) fs.chmodSync(bucket, 0o755);
			if (indexed) setDefaultSessionStorage(previous);
			await acp.dispose();
		}
	});
}

for (const method of ["load", "resume", "fork"] as const) {
	it(`control: a session/${method} of a stored session the store can list answers`, async () => {
		const row = await reopenWithADirUnreadable("none", method);
		expect(row, JSON.stringify(row)).toEqual({ answer: { answered: true }, fileStillThere: true });
	});

	it(`control: a session/${method} of a stored session answers while another project's session directory is unreadable`, async () => {
		const row = await reopenWithADirUnreadable("other", method);
		expect(row, JSON.stringify(row)).toEqual({ answer: { answered: true }, fileStillThere: true });
	});

	it(`control: a session/${method} of a stored session answers while another project's session file is unreadable`, async () => {
		const row = await reopenWithADirUnreadable("other file", method);
		expect(row, JSON.stringify(row)).toEqual({ answer: { answered: true }, fileStillThere: true });
	});

	it(`control: a session/${method} of a stored session answers through a store whose id table names its file`, async () => {
		const row = await reopenWithADirUnreadable("id table", method);
		expect(row, JSON.stringify(row)).toEqual({ answer: { answered: true }, fileStillThere: true });
	});

	for (const unreadable of ["own", "own file", "own stat", "own file, id table"] as const) {
		const what =
			unreadable === "own"
				? "a store it could not list"
				: unreadable === "own file"
					? "a session file it could not read"
					: unreadable === "own stat"
						? "a session file whose stat failed"
						: "a session file it could not read where a store's id table names it";
		it(`names the failure, not a session never stored (-32002), when a session/${method} finds ${what}`, async () => {
			const row = await reopenWithADirUnreadable(unreadable, method);
			expect(row.fileStillThere, `UNKNOWN: the session file is gone ${JSON.stringify(row)}`).toBe(true);
			const answeredAnyway = `UNKNOWN: the ${method} answered although the store was unreadable ${JSON.stringify(row)}`;
			expect(row.answer.answered, answeredAnyway).toBeUndefined();
			expect(row.answer.code, JSON.stringify(row)).not.toBe(-32002);
			expect(row.answer.message, JSON.stringify(row)).toContain("could not list the stored sessions");
		});
	}
}

const STUCK_NOTICE = "error notice whose send the client does not read";

/**
 * An ACP session whose delivery outside a prompt turn is open reports an error notice. With `stuck`, the client's
 * transport does not take that send until the test lets it go (the client stopped reading, and its pipe is full);
 * else it takes it at once. The agent's report at the process's teardown (`reportUnstoredResults`) runs while the
 * send is still held. Reads what the client took, what standard error got of the notice by the report, and what it
 * got in all once the send was let go.
 */
async function noticeAtTheTeardownReport(stuck: boolean) {
	const dir = TempDir.createSync("@pi-acp-stuck-notice-");
	const manager = SessionManager.create(dir.path(), dir.path(), new FileSessionStorage());
	const fixture = await createTestSession({ sessionManager: manager });
	const { session } = fixture;
	const unstick = Promise.withResolvers<void>();
	const sending = Promise.withResolvers<void>();
	const taken: string[] = [];
	const stderr: string[] = [];
	const recorder = {
		signal: new AbortController().signal,
		closed: Promise.withResolvers<void>().promise,
		extNotification: async () => undefined,
		sessionUpdate: async ({ update }: { update: { content?: { text?: string } } }) => {
			const text = update.content?.text ?? "";
			if (!text.includes(STUCK_NOTICE)) return;
			sending.resolve();
			if (stuck) await unstick.promise;
			taken.push(text);
		},
	} as unknown as AgentSideConnection;
	const acp = new AcpAgent(recorder, async () => session);
	try {
		vi.spyOn(process.stderr, "write").mockImplementation(((chunk: string | Uint8Array) => {
			if (String(chunk).includes(STUCK_NOTICE)) stderr.push(String(chunk));
			return true;
		}) as typeof process.stderr.write);
		await acp.newSession({ cwd: dir.path(), mcpServers: [] });
		// Past the bootstrap guard (ACP_BOOTSTRAP_RACE_GUARD_MS): delivery outside a prompt turn is open.
		await Bun.sleep(200);
		session.emitNotice("error", STUCK_NOTICE, "bash");
		const sent = await Promise.race([sending.promise.then(() => true), Bun.sleep(5000).then(() => false)]);
		if (!sent) throw new Error("UNKNOWN: the notice was never sent to the client");
		await settle();
		acp.reportUnstoredResults();
		const stderrAtTheReport = [...stderr];
		unstick.resolve();
		await settle();
		return { taken, stderrAtTheReport, stderr };
	} finally {
		unstick.resolve();
		vi.restoreAllMocks();
		await acp.dispose();
		await fixture.cleanup().catch(() => {});
		dir.removeSync();
	}
}

it("control: a notice the client took is named on standard error by no report at the process's teardown", async () => {
	const row = await noticeAtTheTeardownReport(false);
	expect(row, JSON.stringify(row)).toEqual({
		taken: [`Error: ${STUCK_NOTICE}`],
		stderrAtTheReport: [],
		stderr: [],
	});
});

it("names on standard error, at the process's teardown, a notice still in a send the client does not read, once", async () => {
	const row = await noticeAtTheTeardownReport(true);
	expect(row, JSON.stringify(row)).toEqual({
		taken: [`Error: ${STUCK_NOTICE}`],
		stderrAtTheReport: [`Error: ${STUCK_NOTICE}\n`],
		stderr: [`Error: ${STUCK_NOTICE}\n`],
	});
});

/**
 * An ACP session records a Bash result outside a turn, so it is appended to the journal at once, while the storage
 * holds the write that carries it. With `confirmed`, the write is let go and the journal's flush settles before the
 * agent's report at the process's teardown (`reportUnstoredResults`); else the report runs while the write is still
 * held. Reads what standard error got that names the command, and whether the journal holds the result in the end.
 */
async function appendedResultAtTheTeardownReport(confirmed: boolean) {
	const dir = TempDir.createSync("@pi-acp-unconfirmed-result-");
	const backend = new MemoryBackend();
	const storage = new IndexedSessionStorage(backend);
	await storage.initialize();
	const manager = SessionManager.create(dir.path(), "/acp-unconfirmed-result/proj", storage);
	const fixture = await createTestSession({ sessionManager: manager });
	const { session } = fixture;
	const held = Promise.withResolvers<void>();
	const writing = Promise.withResolvers<void>();
	const stderr: string[] = [];
	const acp = new AcpAgent(client(), async () => session);
	try {
		manager.appendMessage(userMsg("seed request"));
		manager.appendMessage(assistantMsg("seed answer"));
		await session.flushToDisk();
		const file = manager.getSessionFile();
		if (!file || backend.sessions.get(file) === undefined) throw new Error("UNKNOWN: the backend has no journal");
		const hold = async (text: string) => {
			if (!text.includes(COMMAND)) return;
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
		vi.spyOn(process.stderr, "write").mockImplementation(((chunk: string | Uint8Array) => {
			if (String(chunk).includes(`\`${COMMAND}\``)) stderr.push(String(chunk));
			return true;
		}) as typeof process.stderr.write);
		await acp.newSession({ cwd: dir.path(), mcpServers: [] });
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
		expect(session.hasPendingBashMessages, "UNKNOWN: the Bash result was queued, not appended").toBe(false);
		const flushing = manager.flush().catch(() => undefined);
		const wrote = await Promise.race([writing.promise.then(() => true), Bun.sleep(5000).then(() => false)]);
		if (!wrote) throw new Error("UNKNOWN: the storage was not asked to write the Bash result");
		if (confirmed) {
			held.resolve();
			await flushing;
		}
		acp.reportUnstoredResults();
		held.resolve();
		await flushing;
		return { stderr, saved: (backend.sessions.get(file) ?? "").includes(COMMAND) };
	} finally {
		held.resolve();
		vi.restoreAllMocks();
		await acp.dispose();
		await fixture.cleanup().catch(() => {});
		dir.removeSync();
	}
}

it("control: a Bash result its storage confirmed is named on standard error by no report at the process's teardown", async () => {
	const row = await appendedResultAtTheTeardownReport(true);
	expect(row, JSON.stringify(row)).toEqual({ stderr: [], saved: true });
});

it("names on standard error, at the process's teardown, a Bash result appended to the journal that its storage has not confirmed", async () => {
	const row = await appendedResultAtTheTeardownReport(false);
	expect(row.saved, `UNKNOWN: the released write did not store the result ${JSON.stringify(row)}`).toBe(true);
	expect(row.stderr, JSON.stringify(row)).toHaveLength(1);
	expect(row.stderr[0]).toContain("is not saved to session");
});

const OPENING_NOTICE = "error notice the session reported while its session/new was still opening";

/**
 * A session/new held in its extension's `session_start` handler (the session is registered with the agent's
 * observers, not yet in its sessions); the session reports an error notice then, which waits for the bootstrap guard.
 * With `reportWhileOpening`, the agent's report at the process's teardown (`reportUnstoredResults`) runs while the
 * session/new is still held; else once it answered and delivery opened. Reads what the client took, what standard
 * error got of the notice by the report, and what it got in all.
 */
async function noticeWhileOpening(reportWhileOpening: boolean) {
	const dir = TempDir.createSync("@pi-acp-opening-notice-");
	const auth = await AuthStorage.create(":memory:");
	const manager = SessionManager.create(dir.path(), dir.path(), new FileSessionStorage());
	const runtime = new ExtensionRuntime();
	const registry = new ModelRegistry(auth);
	const holding = Promise.withResolvers<void>();
	const release = Promise.withResolvers<void>();
	const extension = await loadExtensionFromFactory(
		pi => {
			pi.on("session_start", async () => {
				holding.resolve();
				await release.promise;
			});
		},
		dir.path(),
		new EventBus(),
		runtime,
		"holds-the-start",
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
	const taken: string[] = [];
	const stderr: string[] = [];
	const recorder = {
		signal: new AbortController().signal,
		closed: Promise.withResolvers<void>().promise,
		extNotification: async () => undefined,
		sessionUpdate: async ({ update }: { update: { content?: { text?: string } } }) => {
			const text = update.content?.text ?? "";
			if (text.includes(OPENING_NOTICE)) taken.push(text);
		},
	} as unknown as AgentSideConnection;
	const acp = new AcpAgent(recorder, async () => session);
	try {
		vi.spyOn(process.stderr, "write").mockImplementation(((chunk: string | Uint8Array) => {
			if (String(chunk).includes(OPENING_NOTICE)) stderr.push(String(chunk));
			return true;
		}) as typeof process.stderr.write);
		const opening = acp.newSession({ cwd: dir.path(), mcpServers: [] });
		const reached = await Promise.race([holding.promise.then(() => true), Bun.sleep(5000).then(() => false)]);
		if (!reached) throw new Error("UNKNOWN: the session/new never reached the session_start handler");
		session.emitNotice("error", OPENING_NOTICE, "bash");
		if (reportWhileOpening) acp.reportUnstoredResults();
		const stderrAtTheReport = [...stderr];
		release.resolve();
		await opening;
		// Past the bootstrap guard (ACP_BOOTSTRAP_RACE_GUARD_MS): delivery outside a prompt turn is open.
		await Bun.sleep(200);
		if (!reportWhileOpening) acp.reportUnstoredResults();
		return { taken, stderrAtTheReport: reportWhileOpening ? stderrAtTheReport : [...stderr], stderr };
	} finally {
		release.resolve();
		vi.restoreAllMocks();
		await acp.dispose();
		await session.dispose().catch(() => {});
		auth.close();
		dir.removeSync();
	}
}

it("control: a notice reported while the session/new opened reaches the client once delivery opens, and the report names nothing", async () => {
	const row = await noticeWhileOpening(false);
	expect(row, JSON.stringify(row)).toEqual({ taken: [`Error: ${OPENING_NOTICE}`], stderrAtTheReport: [], stderr: [] });
});

it("names on standard error, at the process's teardown, a notice held for a session/new still opening, once", async () => {
	const row = await noticeWhileOpening(true);
	expect(row, JSON.stringify(row)).toEqual({
		taken: [],
		stderrAtTheReport: [`Error: ${OPENING_NOTICE}\n`],
		stderr: [`Error: ${OPENING_NOTICE}\n`],
	});
});
