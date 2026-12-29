import { afterEach, beforeEach, describe, expect, it, vi } from "bun:test";
import * as fs from "node:fs/promises";
import * as path from "node:path";
import type { AssistantMessage, AssistantRetryRecovery } from "@oh-my-pi/pi-ai";
import { convertAnthropicMessages } from "@oh-my-pi/pi-ai/providers/anthropic";
import { getBundledModel } from "@oh-my-pi/pi-catalog/models";
import { logger, TempDir } from "@oh-my-pi/pi-utils";
import { createAssistantMessage } from "./helpers/agent-session-setup";
import { runAnonymizeCommand } from "../src/cli/anonymize-cli";
import { CliUsageError } from "../src/cli/usage-error";
import { collectPendingToolCalls } from "../src/session/exit-diagnostics";
import { convertToLlm } from "../src/session/messages";
import { SessionManager } from "../src/session/session-manager";
import { FileSessionStorage } from "../src/session/session-storage";
import { TOOL_RESULT_PRUNE_CUSTOM_TYPE, toToolResultPruneData } from "../src/session/tool-result-prunes";

const SESSION = `${JSON.stringify({ type: "session", version: 3, id: "01a0c9ac", timestamp: "2026-10-01T00:00:00.000Z", cwd: "/tmp" })}
${JSON.stringify({ type: "message", id: "a1b2c3d4", parentId: null, timestamp: "2026-10-01T00:00:01.000Z", message: { role: "user", content: "keep me", timestamp: 1 } })}
`;

/** Role and content-block kinds of each message in a session's rebuilt model context. */
type ContextShape = Array<{ role: string; blocks: string | string[] }>;

function contextShape(session: SessionManager): ContextShape {
	return session.buildSessionContext().messages.map(message => ({
		role: message.role,
		blocks: !("content" in message)
			? []
			: typeof message.content === "string"
				? "string"
				: message.content.map(block => block.type),
	}));
}

describe("omp anonymize output", () => {
	let tempDir: TempDir;
	beforeEach(() => {
		tempDir = TempDir.createSync("@omp-anonymize-");
	});
	afterEach(async () => {
		vi.restoreAllMocks();
		await tempDir.remove();
	});

	it("resumes an anonymized session with a completed read and pending edit without treating text as an image", async () => {
		const seed = SessionManager.inMemory(tempDir.path());
		const toolUse = (content: AssistantMessage["content"]): AssistantMessage => ({
			...createAssistantMessage(""),
			stopReason: "toolUse",
			content,
		});
		seed.appendMessage({ role: "user", content: "Update the invoice parser", timestamp: 1 });
		seed.appendMessage(
			toolUse([{ type: "toolCall", id: "toolu_01read", name: "read", arguments: { path: "a.ts" } }]),
		);
		seed.appendMessage({
			role: "toolResult",
			toolCallId: "toolu_01read",
			toolName: "read",
			content: [{ type: "text", text: "export const customer = 'alice';" }],
			isError: false,
			timestamp: 2,
		});
		seed.appendMessage(
			toolUse([
				{ type: "toolCall", id: "toolu_02edit", name: "edit", arguments: { path: "a.ts", old_string: "a" } },
			]),
		);
		const source = tempDir.join("main.jsonl");
		await Bun.write(source, `${[seed.getHeader(), ...seed.getEntries()].map(e => JSON.stringify(e)).join("\n")}\n`);
		const out = path.join(tempDir.path(), "out");
		await runAnonymizeCommand({ session: source, out });
		const resumed = await SessionManager.open(path.join(out, "session.jsonl"), tempDir.path(), undefined, {
			initialCwd: tempDir.path(),
			suppressBreadcrumb: true,
		});
		try {
			expect(collectPendingToolCalls(resumed.getBranch())).toContainEqual(
				expect.objectContaining({ toolName: "edit", toolCallId: "toolu_02edit" }),
			);
			const model = getBundledModel<"anthropic-messages">("anthropic", "claude-sonnet-4-5");
			if (!model) throw new Error("Expected bundled model");
			const wire = convertAnthropicMessages(convertToLlm(resumed.buildSessionContext().messages), model, false);
			const result = wire
				.flatMap(message => (typeof message.content === "string" ? [] : message.content))
				.find(block => block.type === "tool_result");
			expect(result?.content).toEqual([{ type: "text", text: expect.stringMatching(/^\[redacted #\d+:/) }]);
		} finally {
			await resumed.close();
			await seed.close();
		}
	});

	// A session records a recovered retry (`retryRecovery`) as an appended `entry_patch` record and a
	// pruned tool result as an appended `tool_result_prune` record. If this regresses, a reopened
	// export shows the recovered turn as a plain failure, sends the pruned result in full in its model
	// context, and logs both records as malformed.
	it("keeps a recovered retry and a pruned tool result that the session recorded as appended records", async () => {
		const assistant: Omit<AssistantMessage, "content" | "stopReason"> = {
			role: "assistant",
			api: "anthropic-messages",
			provider: "anthropic",
			model: "claude-sonnet-4-5",
			timestamp: 1,
			usage: {
				input: 120,
				output: 30,
				cacheRead: 0,
				cacheWrite: 0,
				totalTokens: 150,
				cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
			},
		};
		const recovered: AssistantRetryRecovery = {
			kind: "auto-retry",
			status: "recovered",
			attempt: 1,
			recoveredAt: "2026-10-01T00:00:03.000Z",
			recovery: "plain",
			note: "error; retried",
			supersededBy: { timestamp: 3, provider: "anthropic", model: "claude-sonnet-4-5" },
		};
		const writer = SessionManager.create(
			tempDir.path(),
			path.join(tempDir.path(), "sessions"),
			new FileSessionStorage(),
		);
		let source: string | undefined;
		try {
			writer.appendMessage({ role: "user", content: "Update the invoice parser", timestamp: 1 });
			const failedId = writer.appendMessage({
				...assistant,
				stopReason: "error",
				errorMessage: "503 service unavailable: overloaded_error",
				content: [{ type: "text", text: "partial answer" }],
			});
			writer.appendMessage({
				...assistant,
				stopReason: "toolUse",
				content: [{ type: "toolCall", id: "toolu_01readabcdef", name: "read", arguments: { path: "billing.ts" } }],
			});
			const resultId = writer.appendMessage({
				role: "toolResult",
				toolCallId: "toolu_01readabcdef",
				toolName: "read",
				content: [
					{ type: "text", text: "export const customer = 'alice';" },
					{ type: "text", text: "export const plan = 'gold';" },
				],
				isError: false,
				timestamp: 2,
			});
			writer.appendMessage({ ...assistant, stopReason: "stop", content: [{ type: "text", text: "Updated." }] });
			await writer.flush();
			// What the end of a retry saga and a prune pass append.
			await writer.patchEntries([{ entryId: failedId, message: { retryRecovery: recovered } }]);
			writer.appendCustomEntry(
				TOOL_RESULT_PRUNE_CUSTOM_TYPE,
				toToolResultPruneData([{ entryId: resultId, notice: "[pruned: superseded read]", prunedAt: 5 }]),
			);
			await writer.flush();
			source = writer.getSessionFile();
		} finally {
			await writer.close();
		}
		if (!source) throw new Error("Expected a persisted session file");
		const out = path.join(tempDir.path(), "out");
		await runAnonymizeCommand({ session: source, out });

		const original = await SessionManager.open(source, tempDir.path(), undefined, { suppressBreadcrumb: true });
		let originalContext: ContextShape;
		try {
			originalContext = contextShape(original);
		} finally {
			await original.close();
		}
		const warn = vi.spyOn(logger, "warn");
		const exported = await SessionManager.open(path.join(out, "session.jsonl"), tempDir.path(), undefined, {
			initialCwd: tempDir.path(),
			suppressBreadcrumb: true,
		});
		try {
			const messages = exported.getEntries().flatMap(entry => (entry.type === "message" ? [entry.message] : []));
			const failed = messages.find(message => message.role === "assistant" && message.stopReason === "error");
			const result = messages.find(message => message.role === "toolResult");
			const context = [
				{ role: "user", blocks: "string" },
				{ role: "assistant", blocks: ["toolCall"] },
				{ role: "toolResult", blocks: ["text"] },
				{ role: "assistant", blocks: ["text"] },
			];
			expect({
				retryRecovery: failed?.role === "assistant" ? failed.retryRecovery : undefined,
				prunedAt: result?.role === "toolResult" ? result.prunedAt : undefined,
				context: { original: originalContext, exported: contextShape(exported) },
				malformedWarnings: warn.mock.calls
					.map(call => String(call[0]))
					.filter(message => /malformed/i.test(message)),
			}).toEqual({
				retryRecovery: expect.objectContaining({ kind: "auto-retry", status: "recovered", recovery: "plain" }),
				prunedAt: 5,
				context: { original: context, exported: context },
				malformedWarnings: [],
			});
		} finally {
			await exported.close();
		}
	});

	// A continuation marks the failed turn it continued from (`continued`) with an appended
	// `entry_patch` record. If this regresses, the export writes the marker under a tokenized key,
	// and a reopened export rebuilds a model context other than the source session's: it leaves
	// out the failed turn the continuation picked up from.
	it("keeps the continued marker that the session recorded on a failed turn as an appended record", async () => {
		const assistant: Omit<AssistantMessage, "content" | "stopReason"> = {
			role: "assistant",
			api: "anthropic-messages",
			provider: "anthropic",
			model: "claude-sonnet-4-5",
			timestamp: 1,
			usage: {
				input: 120,
				output: 30,
				cacheRead: 0,
				cacheWrite: 0,
				totalTokens: 150,
				cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
			},
		};
		const writer = SessionManager.create(
			tempDir.path(),
			path.join(tempDir.path(), "sessions"),
			new FileSessionStorage(),
		);
		let source: string | undefined;
		try {
			writer.appendMessage({ role: "user", content: "Update the invoice parser", timestamp: 1 });
			const failedId = writer.appendMessage({
				...assistant,
				stopReason: "error",
				errorMessage: "429 rate limit exceeded",
				content: [{ type: "text", text: "partial answer" }],
			});
			writer.appendMessage({
				...assistant,
				stopReason: "stop",
				content: [{ type: "text", text: " and the rest." }],
			});
			await writer.flush();
			// What a continuation appends once it succeeded.
			await writer.patchEntries([{ entryId: failedId, message: { continued: true } }]);
			await writer.flush();
			source = writer.getSessionFile();
		} finally {
			await writer.close();
		}
		if (!source) throw new Error("Expected a persisted session file");
		const out = path.join(tempDir.path(), "out");
		await runAnonymizeCommand({ session: source, out });

		const original = await SessionManager.open(source, tempDir.path(), undefined, { suppressBreadcrumb: true });
		let originalContext: ContextShape;
		try {
			originalContext = contextShape(original);
		} finally {
			await original.close();
		}
		const exported = await SessionManager.open(path.join(out, "session.jsonl"), tempDir.path(), undefined, {
			initialCwd: tempDir.path(),
			suppressBreadcrumb: true,
		});
		try {
			const failed = exported
				.getEntries()
				.flatMap(entry => (entry.type === "message" ? [entry.message] : []))
				.find(message => message.role === "assistant" && message.stopReason === "error");
			expect({
				continued: failed?.role === "assistant" ? failed.continued : undefined,
				exportedContext: contextShape(exported),
			}).toEqual({ continued: true, exportedContext: originalContext });
		} finally {
			await exported.close();
		}
	});

	it.each<[string, Record<string, string>, string, string, string | typeof CliUsageError]>([
		["an --out dir holding the source", { "session.jsonl": SESSION }, "session.jsonl", ".", "would mix the export"],
		[
			"an --out dir inside the raw subagent dir",
			{ "main.jsonl": SESSION, "main/Scout.jsonl": SESSION },
			"main.jsonl",
			"main",
			"would mix the export",
		],
		[
			"a non-empty --out dir",
			{ "main.jsonl": SESSION, "report/raw.txt": "x" },
			"main.jsonl",
			"report",
			"is not empty",
		],
		[
			"a headerless session file",
			{ "notes.jsonl": '{"hello":"world"}\n' },
			"notes.jsonl",
			"out",
			"is not a valid session file",
		],
		[
			"an --out path that is a file",
			{ "main.jsonl": SESSION, "report.zip": "zip" },
			"main.jsonl",
			"report.zip",
			"is not a directory",
		],
		["a directory session argument", {}, path.sep, "out", CliUsageError],
		["an unknown session path", {}, "missing.jsonl", "out", CliUsageError],
	])("refuses %s without writing an export", async (_label, files, session, out, error) => {
		const before = new Map<string, string>();
		for (const [name, text] of Object.entries(files)) {
			await Bun.write(tempDir.join(name), text);
			before.set(name, text);
		}
		const run = runAnonymizeCommand({ session: tempDir.join(session), out: tempDir.join(out) });
		await (typeof error === "string"
			? expect(run).rejects.toThrow(error)
			: expect(run).rejects.toBeInstanceOf(error));
		for (const [name, text] of before) expect(await Bun.file(tempDir.join(name)).text()).toBe(text);
		if (out !== "report.zip") expect(await Bun.file(tempDir.join(out, "session.jsonl")).exists()).toBe(out === ".");
	});

	it("finds subagents next to the real file when the session argument is a symlink", async () => {
		const real = path.join(tempDir.path(), "real", "main.jsonl");
		await Bun.write(real, SESSION);
		await Bun.write(path.join(tempDir.path(), "real", "main", "Scout.jsonl"), SESSION);
		const link = path.join(tempDir.path(), "link.jsonl");
		try {
			await fs.symlink(real, link, "file");
		} catch {
			return; // Symlink creation needs developer mode on Windows; nothing to verify without one.
		}
		const out = path.join(tempDir.path(), "out");
		await runAnonymizeCommand({ session: link, out });
		expect(await Array.fromAsync(new Bun.Glob("subagents/*.jsonl").scan(out))).toHaveLength(1);
	});
});
