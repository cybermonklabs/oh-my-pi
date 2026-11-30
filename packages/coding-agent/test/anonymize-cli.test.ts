import { afterEach, beforeEach, describe, expect, it, vi } from "bun:test";
import * as fs from "node:fs/promises";
import * as path from "node:path";
import type { AgentMessage } from "@oh-my-pi/pi-agent-core";
import type { AssistantMessage, AssistantRetryRecovery } from "@oh-my-pi/pi-ai";
import { convertAnthropicMessages } from "@oh-my-pi/pi-ai/providers/anthropic";
import { getBundledModel } from "@oh-my-pi/pi-catalog/models";
import { logger, TempDir } from "@oh-my-pi/pi-utils";
import { createAssistantMessage } from "./helpers/agent-session-setup";
import {
	CONTINUED_ANSWER,
	MESSAGE_START_FRAME,
	RATE_LIMIT_FRAME,
	TEXT_FRAMES,
	useKeptTurnSessions,
} from "./helpers/kept-turn-session";
import { runAnonymizeCommand } from "../src/cli/anonymize-cli";
import { CliUsageError } from "../src/cli/usage-error";
import { collectPendingToolCalls } from "../src/session/exit-diagnostics";
import { convertToLlm } from "../src/session/messages";
import { CONTINUE_REMINDER_MESSAGE_TYPE } from "../src/session/session-context";
import type { SessionEntry } from "../src/session/session-entries";
import { SessionManager } from "../src/session/session-manager";
import { FileSessionStorage } from "../src/session/session-storage";

const SESSION = `${JSON.stringify({ type: "session", version: 3, id: "01a0c9ac", timestamp: "2026-10-01T00:00:00.000Z", cwd: "/tmp" })}
${JSON.stringify({ type: "message", id: "a1b2c3d4", parentId: null, timestamp: "2026-10-01T00:00:01.000Z", message: { role: "user", content: "keep me", timestamp: 1 } })}
`;

/** What a session reader logs for an `entry_patch` record whose payload it cannot read. */
const MALFORMED_PATCH_WARNING = "Skipping malformed entry patch record";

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

	// A session records a recovered retry (`retryRecovery`) as an appended `entry_patch` record. If this
	// regresses, a reopened export shows the recovered turn as a plain failure and logs the record as
	// malformed.
	it("keeps a recovered retry that the session recorded as an appended record", async () => {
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
			writer.appendMessage({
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
			// What the end of a retry saga appends.
			await writer.patchEntries([{ entryId: failedId, message: { retryRecovery: recovered } }]);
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
			const context = [
				{ role: "user", blocks: "string" },
				{ role: "assistant", blocks: ["toolCall"] },
				{ role: "toolResult", blocks: ["text", "text"] },
				{ role: "assistant", blocks: ["text"] },
			];
			expect({
				retryRecovery: failed?.role === "assistant" ? failed.retryRecovery : undefined,
				context: { original: originalContext, exported: contextShape(exported) },
				malformedRecordWarnings: warn.mock.calls.filter(([message]) => message === MALFORMED_PATCH_WARNING),
			}).toEqual({
				retryRecovery: expect.objectContaining({ kind: "auto-retry", status: "recovered", recovery: "plain" }),
				context: { original: context, exported: context },
				malformedRecordWarnings: [],
			});
		} finally {
			await exported.close();
		}
	});

	// A preserved retry keeps the failed turn (its text, a complete tool call and that call's result)
	// and, once its continuation succeeds, writes the saga's `retryRecovery` and the turn's `continued`
	// mark in one appended `entry_patch` record. If the export drops `continued` (the anonymizer at the
	// base did), a reopened export leaves out the kept turn and its tool result, unlike the source
	// session; if it drops `retryRecovery`, the export draws the recovered turn as a plain failure.
	it("keeps both marks a preserved retry recorded on its kept turn in one appended record", async () => {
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
			note: "overloaded; continued",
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
				errorMessage: "529 overloaded_error",
				content: [
					{ type: "text", text: "partial answer" },
					{ type: "toolCall", id: "toolu_01readabcdef", name: "read", arguments: { path: "billing.ts" } },
				],
			});
			writer.appendMessage({
				role: "toolResult",
				toolCallId: "toolu_01readabcdef",
				toolName: "read",
				content: [{ type: "text", text: "export const customer = 'alice';" }],
				isError: false,
				timestamp: 2,
			});
			writer.appendMessage({
				...assistant,
				stopReason: "stop",
				content: [{ type: "text", text: " and the rest." }],
			});
			await writer.flush();
			// What a preserved retry appends once its continuation succeeded.
			await writer.patchEntries([{ entryId: failedId, message: { retryRecovery: recovered, continued: true } }]);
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
			const context = [
				{ role: "user", blocks: "string" },
				{ role: "assistant", blocks: ["text", "toolCall"] },
				{ role: "toolResult", blocks: ["text"] },
				{ role: "assistant", blocks: ["text"] },
			];
			expect({
				continued: failed?.role === "assistant" ? failed.continued : undefined,
				retryRecovery: failed?.role === "assistant" ? failed.retryRecovery : undefined,
				context: { original: originalContext, exported: contextShape(exported) },
			}).toEqual({
				continued: true,
				retryRecovery: expect.objectContaining({ kind: "auto-retry", status: "recovered", recovery: "plain" }),
				context: { original: context, exported: context },
			});
		} finally {
			await exported.close();
		}
	});
});

/**
 * The roles and block kinds of a model context, without the text, which the
 * export redacts: `assistant[text call]`, `result`, `user`, and each custom
 * message as `custom:` and its type, so a comparison holds the hidden continue
 * reminder a kept turn's continuation sent.
 */
function messageShape(messages: readonly AgentMessage[]): string[] {
	return messages.flatMap(message => {
		if (message.role === "user") return ["user"];
		if (message.role === "toolResult") return ["result"];
		if (message.role === "custom") return [`custom:${message.customType}`];
		if (message.role !== "assistant") return [];
		const blocks = message.content.map(block =>
			block.type === "text" ? "text" : block.type === "toolCall" ? "call" : block.type,
		);
		return [`assistant[${blocks.join(" ")}]`];
	});
}

/** The first failed assistant message among `entries`. */
function failedMessage(entries: readonly SessionEntry[]): AssistantMessage | undefined {
	for (const entry of entries) {
		if (entry.type === "message" && entry.message.role === "assistant" && entry.message.stopReason === "error") {
			return entry.message;
		}
	}
	return undefined;
}

describe("omp anonymize on a session whose answer a rate limit cut off", () => {
	const sessions = useKeptTurnSessions();

	// Regression: a user exports a session with `omp anonymize` in which a rate
	// limit cut an answer off after its text and the session continued it; the
	// export, reopened, has lost the first half of the answer, and the cut-off
	// turn is drawn as a plain failure instead of a recovered one.
	it("keeps a turn a rate limit cut off after its text, and its marks", async () => {
		const result = await sessions.runAndReopen([
			{ stream: MESSAGE_START_FRAME + TEXT_FRAMES + RATE_LIMIT_FRAME },
			{ stream: CONTINUED_ANSWER },
		]);
		const sessionFile = result.session.sessionManager.getSessionFile();
		if (!sessionFile) throw new Error("Expected the session to persist a file");
		const live = messageShape(result.session.agent.state.messages);
		expect(live).toEqual(["user", "assistant[text]", `custom:${CONTINUE_REMINDER_MESSAGE_TYPE}`, "assistant[text]"]);

		const out = path.join(sessions.tempDir.path(), "text-cut.anon");
		await runAnonymizeCommand({ session: sessionFile, out });
		const anonymized = await SessionManager.open(path.join(out, "session.jsonl"), out, undefined, {
			suppressBreadcrumb: true,
		});
		try {
			expect(failedMessage(anonymized.getEntries())).toMatchObject({
				continued: true,
				retryRecovery: { status: "recovered" },
			});
			expect(messageShape(anonymized.buildSessionContext().messages)).toEqual(live);
		} finally {
			await anonymized.close();
		}
	});
});
