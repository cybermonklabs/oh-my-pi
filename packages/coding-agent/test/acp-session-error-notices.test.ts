/**
 * An ACP client hears what the session's journal could not store, also outside a prompt turn: a write its storage
 * failed under an aborted navigation's Bash append (the journal's persistence-failure observer, as the terminal and
 * an RPC client hear it), and a queued Bash result an explicit `session/close` could not store (the session's error
 * notice, sent before the close answers). A second `session/close` of a session whose close is still writing answers
 * only when that close has ended, as it does: a client may drop the connection on the first answer. The ACP agent, the
 * session, its Bash queue and its journal are real; only the storage's failed or held write is injected, and the
 * client is a recorder.
 */
import { expect, it, vi } from "bun:test";
import { Agent } from "@oh-my-pi/pi-agent-core";
import { getBundledModel } from "@oh-my-pi/pi-catalog/models";
import { ModelRegistry } from "@oh-my-pi/pi-coding-agent/config/model-registry";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { ExtensionRuntime, loadExtensionFromFactory } from "@oh-my-pi/pi-coding-agent/extensibility/extensions/loader";
import { ExtensionRunner } from "@oh-my-pi/pi-coding-agent/extensibility/extensions/runner";
import { AcpAgent } from "@oh-my-pi/pi-coding-agent/modes/acp/acp-agent";
import { AgentSession } from "@oh-my-pi/pi-coding-agent/session/agent-session";
import { AuthStorage } from "@oh-my-pi/pi-coding-agent/session/auth-storage";
import { IndexedSessionStorage } from "@oh-my-pi/pi-coding-agent/session/indexed-session-storage";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import { FileSessionStorage } from "@oh-my-pi/pi-coding-agent/session/session-storage";
import { EventBus } from "@oh-my-pi/pi-coding-agent/utils/event-bus";
import type { AgentSideConnection } from "@oh-my-pi/pi-utils/acp";
import { TempDir } from "@oh-my-pi/pi-utils";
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

/**
 * Queues a Bash result on an ACP session whose storage holds each write of it until the test lets it go, sends
 * `session/close` and, while the close's write is held, a second `session/close` of the same session. With
 * `failing`, the released write fails. The client drops its connection on the first answer it gets, and holds the
 * delivery of a notice that names the command until the test lets it go. Reads the client's traffic before the
 * write was let go and before the notice was let go, the whole traffic, the notices that name the command, both
 * answers, and whether the journal holds the result.
 */
async function closeTwiceWhileTheWriteIsHeld(failing: boolean) {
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
		const close = (which: "first" | "second") =>
			acp.closeSession({ sessionId }).then(
				answer => {
					traffic.push(`${which} close answered`);
					connection.abort();
					return answer;
				},
				(error: unknown) => {
					traffic.push(`${which} close failed`);
					connection.abort();
					return { error: String(error) };
				},
			);
		const first = close("first");
		await writing.promise;
		const second = close("second");
		await settle();
		const beforeTheWriteEnded = [...traffic];
		held.resolve();
		await Promise.race([delivering.promise, Promise.all([first, second])]);
		await settle();
		const beforeTheNoticeWasDelivered = [...traffic];
		delivery.resolve();
		const answers = await Promise.all([first, second]);
		expect(writes, "UNKNOWN: the storage was not asked to write the Bash result").toBeGreaterThan(0);
		const journal = backend.sessions.get(file) ?? "";
		expect(journal, "UNKNOWN: the journal read holds no seeded entry").toContain("seed answer");
		return {
			answers,
			beforeTheWriteEnded,
			beforeTheNoticeWasDelivered,
			traffic,
			notices,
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

it("control: two overlapping ACP closes of a session whose storage holds the result both answer, naming no loss", async () => {
	const row = await closeTwiceWhileTheWriteIsHeld(false);
	expect(row).toMatchObject({ saved: true, answers: [{}, {}], notices: [] });
	expect([...row.traffic].sort()).toEqual(["first close answered", "second close answered"]);
});

it("answers a second ACP close of a healthy session only when the first close has stored the result", async () => {
	const row = await closeTwiceWhileTheWriteIsHeld(false);
	expect(row.beforeTheWriteEnded, JSON.stringify(row)).toEqual([]);
	expect(row.saved).toBe(true);
});

it("answers no overlapping ACP close before the result the first close could not store is named", async () => {
	const row = await closeTwiceWhileTheWriteIsHeld(true);
	expect(row.saved).toBe(false);
	expect(row.beforeTheWriteEnded, JSON.stringify(row)).toEqual([]);
	expect(row.beforeTheNoticeWasDelivered, JSON.stringify(row)).toEqual(["notice started"]);
	expect(row.traffic.slice(0, 2), JSON.stringify(row)).toEqual(["notice started", "notice delivered"]);
	expect(row.traffic.slice(2).sort()).toEqual(["first close answered", "second close answered"]);
	expect(row.answers).toEqual([{}, {}]);
	expect(row.notices).toHaveLength(1);
	expect(row.notices[0]).toContain(WRITE_ERROR);
});
