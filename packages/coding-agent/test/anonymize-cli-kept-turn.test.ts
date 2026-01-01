/**
 * `omp anonymize` on a session whose failed turn was kept and continued from,
 * or replaced by a retry, or beside a failed reply from outside the agent's
 * runs. The session writes the marks of such a turn (`continued`,
 * `retryRecovery`) after the turn's own line, and stamps the outside reply and
 * its result (`outsideRuns`); the anonymized export must still carry them, so a
 * reload of the export rebuilds the context the live session had and draws a
 * recovered error as recovered. The kept-turn sessions are written by the real
 * write path: the primary's requests run the real `anthropic-messages`
 * provider, and only its HTTP client is replaced.
 */
import { describe, expect, it, vi } from "bun:test";
import * as path from "node:path";
import { Agent, type AgentMessage } from "@oh-my-pi/pi-agent-core";
import type { AssistantMessage, DispatchHold, SimpleStreamOptions } from "@oh-my-pi/pi-ai";
import * as envApiKey from "@oh-my-pi/pi-ai/env-api-key";
import { createMockModel } from "@oh-my-pi/pi-ai/providers/mock";
import { getLeftOutTurns } from "@oh-my-pi/pi-ai/utils/block-symbols";
import { getBundledModel } from "@oh-my-pi/pi-catalog/models";
import { TempDir } from "@oh-my-pi/pi-utils";
import { runAnonymizeCommand } from "../src/cli/anonymize-cli";
import { ModelRegistry } from "../src/config/model-registry";
import { Settings } from "../src/config/settings";
import { AgentSession } from "../src/session/agent-session";
import { AuthStorage } from "../src/session/auth-storage";
import { convertToLlm, isFromOutsideRuns, restoreLeftOutTurns, runIdOf } from "../src/session/messages";
import { CONTINUE_REMINDER_MESSAGE_TYPE } from "../src/session/session-context";
import type { SessionEntry } from "../src/session/session-entries";
import { SessionManager } from "../src/session/session-manager";
import {
	COMPLETE_TOOL_CALL_FRAMES,
	CONTINUED_ANSWER,
	MESSAGE_START_FRAME,
	RATE_LIMIT_FRAME,
	TEXT_FRAMES,
	useKeptTurnSessions,
} from "./helpers/kept-turn-session";
import { mockSchedulerWaitWithClock } from "./helpers/mock-scheduler-clock";

/**
 * The roles and block kinds of a model context, without the text, which the
 * export redacts: `assistant[text call]`, `result`, `user`, and each custom
 * message as `custom:` and its type, so a comparison holds the hidden continue
 * reminder a kept turn's continuation sent.
 */
function contextShape(messages: readonly AgentMessage[]): string[] {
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

describe("omp anonymize on a session with a kept or retried failed turn", () => {
	const sessions = useKeptTurnSessions();

	/** Runs `omp anonymize` on `sessionFile` and opens the anonymized transcript as a resume opens it. */
	async function anonymizeAndOpen(sessionFile: string, name: string): Promise<SessionManager> {
		const out = path.join(sessions.tempDir.path(), `${name}.anon`);
		await runAnonymizeCommand({ session: sessionFile, out });
		return SessionManager.open(path.join(out, "session.jsonl"), out, undefined, { suppressBreadcrumb: true });
	}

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
		const live = contextShape(result.session.agent.state.messages);
		expect(live).toEqual(["user", "assistant[text]", `custom:${CONTINUE_REMINDER_MESSAGE_TYPE}`, "assistant[text]"]);

		const anonymized = await anonymizeAndOpen(sessionFile, "text-cut");
		try {
			expect(failedMessage(anonymized.getEntries())).toMatchObject({
				continued: true,
				retryRecovery: { status: "recovered" },
			});
			expect(contextShape(anonymized.buildSessionContext().messages)).toEqual(live);
		} finally {
			await anonymized.close();
		}
	});

	// Regression: a user exports a session with `omp anonymize` in which a rate
	// limit ended a turn after a complete tool call and a retry recovered it;
	// the export, reopened, draws that recovered turn as a plain failure.
	it("keeps the marks of a turn a rate limit ended after a complete tool call", async () => {
		const result = await sessions.runAndReopen([
			{ stream: MESSAGE_START_FRAME + COMPLETE_TOOL_CALL_FRAMES + RATE_LIMIT_FRAME },
			{ stream: CONTINUED_ANSWER },
		]);
		const sessionFile = result.session.sessionManager.getSessionFile();
		if (!sessionFile) throw new Error("Expected the session to persist a file");
		const original = failedMessage(result.reopened.getEntries());
		expect(original?.retryRecovery?.status).toBe("recovered");

		const anonymized = await anonymizeAndOpen(sessionFile, "tool-call-cut");
		try {
			const marked = failedMessage(anonymized.getEntries());
			expect(marked?.retryRecovery?.status).toBe("recovered");
			expect(marked?.continued).toBe(original?.continued);
			expect(contextShape(anonymized.buildSessionContext().messages)).toEqual(
				contextShape(result.session.agent.state.messages),
			);
		} finally {
			await anonymized.close();
		}
	});
});

describe("omp anonymize on a session with a failed reply from outside the runs", () => {
	/**
	 * Each message of `messages`, then the turns it carries ({@link getLeftOutTurns}), as its role, whose it is (a
	 * run's, outside the runs, or neither) and, for an assistant turn, its stop and its count of tool calls.
	 */
	function ownedShape(messages: readonly AgentMessage[]): string[] {
		return messages
			.flatMap(message => [message, ...(getLeftOutTurns(message) ?? [])])
			.map(message => {
				const owner = isFromOutsideRuns(message) ? "outside" : runIdOf(message) ? "run" : "none";
				if (message.role !== "assistant") return `${message.role}:${owner}`;
				const calls = message.content.filter(block => block.type === "toolCall").length;
				return `assistant:${owner}:${message.stopReason}:calls=${calls}`;
			});
	}

	/** The request a next prompt after `messages` sends, as roles, and each assistant turn's stop and calls. */
	function nextRequest(messages: readonly AgentMessage[]): string[] {
		const prompt: AgentMessage = { role: "user", content: "Next.", timestamp: 9_999_999_999_999 };
		return convertToLlm(restoreLeftOutTurns([...messages, prompt])).map(message =>
			message.role === "assistant"
				? `assistant:${message.stopReason}:calls=${message.content.filter(block => block.type === "toolCall").length}`
				: message.role,
		);
	}

	// Regression: the anonymizer replaced the `outsideRuns` stamp of a failed reply from outside the runs, and of the
	// result the session wrote for its call, with a placeholder; the export, reloaded, held the reply as one of the
	// runs' turns, and without automatic continuation sent `user, assistant(error), user` where the session sent
	// `user, assistant(error), assistant(error), toolResult, user`.
	it.each([{ autoRetry: true }, { autoRetry: false }] as const)(
		"an export reloads the context and the next request of the session (automatic stall continuation: $autoRetry)",
		async ({ autoRetry }) => {
			using dir = TempDir.createSync("@pi-anonymize-outside-reply-");
			vi.spyOn(envApiKey, "getEnvApiKey").mockReturnValue(undefined);
			const authStorage = await AuthStorage.create(path.join(dir.path(), "auth.db"));
			const modelRegistry = new ModelRegistry(authStorage, path.join(dir.path(), "models.yml"));
			const model = getBundledModel("anthropic", "claude-sonnet-4-5");
			if (!model) throw new Error("Expected bundled Anthropic test model to exist");
			authStorage.keys.setRuntime("anthropic", "test-key");
			const mock = createMockModel({
				responses: [
					{
						content: [
							{ type: "toolCall", name: "write", arguments: { path: "draft.md", content: "unfinished" } },
						],
						stopReason: "error",
						errorMessage: "OpenAI completions stream stalled while waiting for the next event",
					},
					{ content: ["Recovered."] },
				],
			});
			const agent = new Agent({
				getApiKey: requestedModel => modelRegistry.resolver(requestedModel, agent.sessionId),
				initialState: { model, systemPrompt: ["Test"], tools: [], messages: [] },
				// As a transport does: the request goes out past the loop's hold, which hears of it.
				streamFn: (requestedModel, context, options?: SimpleStreamOptions) => {
					(options?.beforeDispatch as DispatchHold | undefined)?.onDispatch?.();
					return mock.stream(requestedModel, context, options);
				},
			});
			const sessionManager = SessionManager.create(dir.path(), path.join(dir.path(), "sessions"));
			const session = new AgentSession({
				agent,
				sessionManager,
				settings: Settings.isolated({
					"compaction.enabled": false,
					"retry.enabled": autoRetry,
					"retry.baseDelayMs": 5,
					"retry.maxDelayMs": 100,
					"retry.maxRetries": 1,
					"retry.modelFallback": false,
					"features.unexpectedStopDetection": "none",
				}),
				modelRegistry,
			});
			mockSchedulerWaitWithClock();
			// At the first reply's message_end, a copy of it from outside the runs arrives, with a note before its call.
			let first: AssistantMessage | undefined;
			session.subscribe(event => {
				if (event.type !== "message_end" || event.message.role !== "assistant" || first) return;
				first = event.message;
				const outside: AssistantMessage = {
					...structuredClone(first),
					content: [{ type: "text", text: "Outside note." }, ...first.content],
				};
				session.agent.emitExternalEvent({ type: "message_end", message: outside });
			});
			try {
				await session.prompt("Write the draft.");
				await session.waitForIdle();
				await sessionManager.flush();
				const file = sessionManager.getSessionFile();
				if (!file) throw new Error("Expected a session file");
				const out = path.join(dir.path(), "anon-export");
				await runAnonymizeCommand({ session: file, out });
				const original = await SessionManager.open(file, sessionManager.getSessionDir(), undefined, {
					suppressBreadcrumb: true,
				});
				const anonymized = await SessionManager.open(path.join(out, "session.jsonl"), out, undefined, {
					suppressBreadcrumb: true,
				});
				try {
					const before = original.buildSessionContext().messages;
					const after = anonymized.buildSessionContext().messages;
					// The control: the session holds the outside reply, and its stamp is in the file the export reads.
					expect(ownedShape(before)).toContain("assistant:outside:error:calls=1");
					expect({ context: ownedShape(after), request: nextRequest(after) }).toEqual({
						context: ownedShape(before),
						request: nextRequest(before),
					});
				} finally {
					await original.close();
					await anonymized.close();
				}
			} finally {
				await session.dispose();
				authStorage.close();
				vi.restoreAllMocks();
			}
		},
	);
});
