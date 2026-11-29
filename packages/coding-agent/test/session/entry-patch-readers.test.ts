import { describe, expect, it } from "bun:test";
import * as fs from "node:fs/promises";
import * as path from "node:path";
import type { AgentMessage } from "@oh-my-pi/pi-agent-core";
import type { AssistantMessage, AssistantRetryRecovery } from "@oh-my-pi/pi-ai";
import { TRANSCRIPT_READ_CAP } from "@oh-my-pi/pi-coding-agent/collab/protocol";
import { agentTranscriptSource } from "@oh-my-pi/pi-coding-agent/modes/agent-hub-runtime";
import { readRpcSubagentTranscript } from "@oh-my-pi/pi-coding-agent/modes/rpc/rpc-subagents";
import { convertToLlm } from "@oh-my-pi/pi-coding-agent/session/messages";
import { CURRENT_SESSION_VERSION, type SessionHeader } from "@oh-my-pi/pi-coding-agent/session/session-entries";
import { loadSessionFile } from "@oh-my-pi/pi-coding-agent/session/session-loader";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import { FileSessionStorage } from "@oh-my-pi/pi-coding-agent/session/session-storage";
import { TempDir } from "@oh-my-pi/pi-utils";

const TIMESTAMP = "2026-01-01T00:00:00.000Z";
const SERVER_ERROR = "503 service unavailable: overloaded_error";
/** What an elide pass leaves in place of a heavy tool result. */
const PLACEHOLDER = "[elided: see artifact://1]";
/** One line, so a failure prints a short diff. */
const HEAVY_RESULT = "heavy tool output ".repeat(16);

/** How a retry saga marks the attempt its retry recovered. */
const RECOVERED: AssistantRetryRecovery = {
	kind: "auto-retry",
	status: "recovered",
	attempt: 1,
	recoveredAt: TIMESTAMP,
	recovery: "plain",
	note: "error; retried",
	supersededBy: { timestamp: 3, provider: "anthropic", model: "claude-sonnet-4-5" },
};

function assistant(text: string, overrides: Partial<AssistantMessage> = {}): AssistantMessage {
	return {
		role: "assistant",
		content: [{ type: "text", text }],
		api: "anthropic-messages",
		provider: "anthropic",
		model: "claude-sonnet-4-5",
		usage: {
			input: 1,
			output: 1,
			cacheRead: 0,
			cacheWrite: 0,
			totalTokens: 2,
			cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
		},
		stopReason: "stop",
		timestamp: 2,
		...overrides,
	};
}

/** An attempt that failed with partial output, which a retry then recovered. */
function failedAttempt(): AssistantMessage {
	return assistant("partial answer", { stopReason: "error", errorMessage: SERVER_ERROR });
}

function toolCall(id: string, command: string): AssistantMessage {
	return assistant("", {
		content: [{ type: "toolCall", id, name: "bash", arguments: { command } }],
		stopReason: "toolUse",
	});
}

function toolResult(toolCallId: string, text: string) {
	return {
		role: "toolResult" as const,
		toolCallId,
		toolName: "bash",
		content: [{ type: "text" as const, text }],
		isError: false,
		timestamp: 3,
	};
}

function user(text: string) {
	return { role: "user" as const, content: text, timestamp: 1 };
}

function sessionFileOf(manager: SessionManager): string {
	const file = manager.getSessionFile();
	if (!file) throw new Error("Expected a persisted session file");
	return file;
}

function messagesOf(manager: SessionManager): AgentMessage[] {
	return manager.getEntries().flatMap(entry => (entry.type === "message" ? [entry.message] : []));
}

/** The marker on the failed attempt and the content of the tool result among `messages`. */
function patchedFields(messages: readonly AgentMessage[]): { retryRecovery: unknown; result: unknown } {
	const failed = messages.find(message => message.role === "assistant" && message.stopReason === "error");
	const result = messages.find(message => message.role === "toolResult");
	return {
		retryRecovery: failed?.role === "assistant" ? failed.retryRecovery : undefined,
		result: result?.role === "toolResult" ? result.content : undefined,
	};
}

/** Write `entries` under a session header as `dir`/session.jsonl. The session id is the directory's name. */
async function writeSession(dir: string, entries: readonly object[]): Promise<string> {
	const file = path.join(dir, "session.jsonl");
	const header: SessionHeader = {
		type: "session",
		version: CURRENT_SESSION_VERSION,
		id: path.basename(dir),
		timestamp: TIMESTAMP,
		cwd: dir,
	};
	await Bun.write(file, [header, ...entries].map(entry => `${JSON.stringify(entry)}\n`).join(""));
	return file;
}

describe("entry patch records and the readers of a session", () => {
	it("clears a replayed patch payload and keeps the patched field after a rewrite and reopen", async () => {
		using dir = TempDir.createSync("@omp-entry-patch-");
		const file = await writeSession(dir.path(), [
			{ type: "message", id: "u1", parentId: null, timestamp: TIMESTAMP, message: user("go") },
			{ type: "message", id: "a1", parentId: "u1", timestamp: TIMESTAMP, message: failedAttempt() },
			{
				type: "custom",
				customType: "entry_patch",
				id: "p1",
				parentId: "a1",
				timestamp: TIMESTAMP,
				data: { patches: [{ entryId: "a1", message: { retryRecovery: RECOVERED } }] },
			},
		]);
		const manager = await SessionManager.open(file, dir.path(), new FileSessionStorage(), {
			suppressBreadcrumb: true,
		});
		try {
			expect(manager.getEntry("p1")).toHaveProperty("data", { patches: [] });
			expect(patchedFields(messagesOf(manager)).retryRecovery).toEqual(RECOVERED);
			await manager.rewriteEntries();
		} finally {
			await manager.close();
		}

		const { entries } = await loadSessionFile(file);
		expect(entries.find(entry => entry.id === "p1")).toHaveProperty("data", { patches: [] });

		const reopened = await SessionManager.open(file, dir.path(), new FileSessionStorage(), {
			suppressBreadcrumb: true,
		});
		try {
			expect(reopened.getEntry("p1")).toHaveProperty("data", { patches: [] });
			expect(patchedFields(messagesOf(reopened)).retryRecovery).toEqual(RECOVERED);
		} finally {
			await reopened.close();
		}
	});

	// A session's previous process, or any other writer of the journal, can append
	// a record after this manager loaded the file; a full rewrite keeps such
	// entries. Without the patch the live session shows the recovered attempt as a
	// failure, and the rewrite writes the record with no patches, which erases the
	// marker for every later resume.
	it("applies a patch record another writer appended, and keeps the patched field through the rewrite that keeps it", async () => {
		using dir = TempDir.createSync("@omp-entry-patch-");
		const manager = SessionManager.create(dir.path(), dir.path(), new FileSessionStorage());
		try {
			manager.appendMessage(user("go"));
			const failedId = manager.appendMessage(failedAttempt());
			const leafId = manager.appendMessage(assistant("Recovered after retry."));
			await manager.flush();
			const file = sessionFileOf(manager);

			const record = {
				type: "custom",
				customType: "entry_patch",
				id: "otherwriter",
				parentId: leafId,
				timestamp: TIMESTAMP,
				data: { patches: [{ entryId: failedId, message: { retryRecovery: RECOVERED } }] },
			};
			await fs.appendFile(file, `${JSON.stringify(record)}\n`);
			// This manager's rewrite finds the record past what it wrote and keeps it.
			await manager.rewriteEntries();
			await manager.flush();
			const live = patchedFields(messagesOf(manager)).retryRecovery;

			const written = Bun.JSONL.parse(await Bun.file(file).text()) as { id?: string; message?: AgentMessage }[];
			const inline = written.find(entry => entry.id === failedId)?.message;
			const resumed = await SessionManager.open(file, dir.path(), new FileSessionStorage(), {
				suppressBreadcrumb: true,
			});
			try {
				expect({
					live,
					inline: inline?.role === "assistant" ? inline.retryRecovery : undefined,
					resumedAfterRewrite: patchedFields(messagesOf(resumed)).retryRecovery,
				}).toEqual({ live: RECOVERED, inline: RECOVERED, resumedAfterRewrite: RECOVERED });
			} finally {
				await resumed.close();
			}
		} finally {
			await manager.close();
		}
	});

	// A session's previous process, or any other writer of the journal, can append a record between two of this
	// manager's appends. Without keeping it at the next append, the live session shows the recovered attempt as a
	// failure until a full rewrite, and that rewrite moves the record past the entries this manager appended after
	// it, out of the order the file had.
	it("applies a patch record another writer appended at this session's next append, and keeps it in file order through a full rewrite", async () => {
		using dir = TempDir.createSync("@omp-entry-patch-");
		const manager = SessionManager.create(dir.path(), dir.path(), new FileSessionStorage());
		try {
			manager.appendMessage(user("go"));
			const failedId = manager.appendMessage(failedAttempt());
			const leafId = manager.appendMessage(assistant("Recovered after retry."));
			await manager.flush();
			const file = sessionFileOf(manager);

			const record = {
				type: "custom",
				customType: "entry_patch",
				id: "otherwriter",
				parentId: leafId,
				timestamp: TIMESTAMP,
				data: { patches: [{ entryId: failedId, message: { retryRecovery: RECOVERED } }] },
			};
			await fs.appendFile(file, `${JSON.stringify(record)}\n`);
			// This manager's next append finds the record past what it wrote.
			const nextId = manager.appendMessage(user("next"));
			await manager.flush();
			const live = patchedFields(messagesOf(manager)).retryRecovery;

			await manager.rewriteEntries();
			await manager.flush();
			const written = Bun.JSONL.parse(await Bun.file(file).text()) as { id?: string }[];
			const ids = written.flatMap(entry => (entry.id ? [entry.id] : []));
			const resumed = await SessionManager.open(file, dir.path(), new FileSessionStorage(), {
				suppressBreadcrumb: true,
			});
			try {
				expect({
					live,
					afterLeaf: ids.slice(ids.indexOf(leafId) + 1),
					resumedAfterRewrite: patchedFields(messagesOf(resumed)).retryRecovery,
				}).toEqual({ live: RECOVERED, afterLeaf: ["otherwriter", nextId], resumedAfterRewrite: RECOVERED });
			} finally {
				await resumed.close();
			}
		} finally {
			await manager.close();
		}
	});

	// A collab guest never reads a line of TRANSCRIPT_READ_CAP bytes or more, so a patch of an entry whose line
	// reaches it rewrites the file, which writes the line shortened. An entry another writer appended, kept at this
	// session's next append with no rewrite, must count as such a line too, by the bytes of the line as written (a
	// writer other than JSON.stringify may put whitespace between tokens), or the patch appends a record and the
	// guest still cannot read the entry.
	it.each([
		// Ten blocks of 450,000 bytes: each is under what a block persists whole, together over the cap.
		{ written: "as JSON.stringify writes it", blocks: 10, whitespace: 0 },
		// Nine blocks stay under the cap as JSON.stringify writes them; the whitespace takes the line over it.
		{ written: "with whitespace between its tokens", blocks: 9, whitespace: 300_000 },
	])(
		"rewrites the file to patch an entry of the collab fetch cap or more that another writer appended $written",
		async ({ blocks, whitespace }) => {
			using dir = TempDir.createSync("@omp-entry-patch-");
			const manager = SessionManager.create(dir.path(), dir.path(), new FileSessionStorage());
			try {
				manager.appendMessage(user("list the files"));
				manager.appendMessage(assistant("Listing them."));
				const callId = manager.appendMessage(toolCall("call_1", "ls -R"));
				await manager.flush();
				const file = sessionFileOf(manager);

				const content = Array.from({ length: blocks }, () => ({
					type: "text" as const,
					text: "X".repeat(450_000),
				}));
				const heavy = {
					type: "message",
					id: "otherwriter",
					parentId: callId,
					timestamp: TIMESTAMP,
					message: { ...toolResult("call_1", ""), content },
				};
				await fs.appendFile(file, `{${" ".repeat(whitespace)}${JSON.stringify(heavy).slice(1)}\n`);
				manager.appendMessage(assistant("Listed."));
				await manager.flush();
				// The append keeps the entry (the case above); only an entry the session holds can be patched.
				expect(manager.getEntry("otherwriter")).toBeDefined();
				await manager.patchEntries([
					{ entryId: "otherwriter", message: { content: [{ type: "text", text: PLACEHOLDER }], prunedAt: 5 } },
				]);

				const line = (await Bun.file(file).text()).split("\n").find(text => text.includes('"id":"otherwriter"'));
				if (line === undefined) throw new Error("Expected a line for entry otherwriter");
				expect(Buffer.byteLength(line, "utf8")).toBeLessThan(TRANSCRIPT_READ_CAP);
			} finally {
				await manager.close();
			}
		},
	);

	// A client that reads a subagent's transcript must see what the subagent's
	// session holds: otherwise a recovered attempt reads as a failed run and an
	// elided result comes back in full. The records are written as a file holds
	// them (no `patchEntries` call), so the case fails for the replay on a tree
	// without it.
	it("shows a recovered attempt and an elided result to the RPC subagent transcript and the agent hub transcript", async () => {
		using dir = TempDir.createSync("@omp-entry-patch-");
		const manager = SessionManager.create(dir.path(), dir.path(), new FileSessionStorage());
		try {
			manager.appendMessage(user("do the task"));
			const failedId = manager.appendMessage(failedAttempt());
			manager.appendMessage(toolCall("call_1", "ls -R"));
			const resultId = manager.appendMessage(toolResult("call_1", HEAVY_RESULT));
			manager.appendMessage(assistant("Recovered after retry."));
			// What the end of a retry saga and an elide pass record.
			manager.appendCustomEntry("entry_patch", {
				patches: [{ entryId: failedId, message: { retryRecovery: RECOVERED } }],
			});
			manager.appendCustomEntry("entry_patch", {
				patches: [{ entryId: resultId, message: { content: [{ type: "text", text: PLACEHOLDER }], prunedAt: 5 } }],
			});
			await manager.flush();
			const file = sessionFileOf(manager);

			const resumed = await SessionManager.open(file, dir.path(), new FileSessionStorage(), {
				suppressBreadcrumb: true,
			});
			try {
				const rpc = await readRpcSubagentTranscript(file, 0);
				const hub = agentTranscriptSource.parseEntries(await Bun.file(file).text());
				const held = { retryRecovery: RECOVERED, result: [{ type: "text", text: PLACEHOLDER }] };
				expect({
					session: patchedFields(messagesOf(resumed)),
					rpcTranscript: patchedFields(rpc.messages),
					agentHubTranscript: patchedFields(
						hub.flatMap(entry => (entry.type === "message" ? [entry.message] : [])),
					),
				}).toEqual({ session: held, rpcTranscript: held, agentHubTranscript: held });
			} finally {
				await resumed.close();
			}
		} finally {
			await manager.close();
		}
	});

	// A tool result's content is a list of blocks. A record that sets a string
	// there is malformed: applied, it makes every later request of the session
	// throw while the session still appears to load.
	it("skips a patch record whose content has the wrong shape for its target's role", async () => {
		using dir = TempDir.createSync("@omp-entry-patch-");
		const resultText = "files listed here";
		const file = await writeSession(dir.path(), [
			{ type: "message", id: "u1", parentId: null, timestamp: TIMESTAMP, message: user("list the files") },
			{ type: "message", id: "a1", parentId: "u1", timestamp: TIMESTAMP, message: toolCall("call_1", "ls") },
			{ type: "message", id: "t1", parentId: "a1", timestamp: TIMESTAMP, message: toolResult("call_1", resultText) },
			{
				type: "custom",
				customType: "entry_patch",
				id: "p1",
				parentId: "t1",
				timestamp: TIMESTAMP,
				data: { patches: [{ entryId: "t1", message: { content: "a string" } }] },
			},
			{ type: "message", id: "u2", parentId: "p1", timestamp: TIMESTAMP, message: user("next") },
		]);
		const manager = await SessionManager.open(file, dir.path(), new FileSessionStorage(), {
			suppressBreadcrumb: true,
		});
		try {
			let modelContext: string;
			try {
				const request = JSON.stringify(convertToLlm(manager.buildSessionContext().messages));
				modelContext = request.includes(resultText) ? "holds the result" : "lacks the result";
			} catch (error) {
				modelContext = `threw: ${error instanceof Error ? error.message : String(error)}`;
			}
			expect({
				result: patchedFields(messagesOf(manager)).result,
				modelContext,
			}).toEqual({
				result: [{ type: "text", text: resultText }],
				modelContext: "holds the result",
			});
		} finally {
			await manager.close();
		}
	});
});
