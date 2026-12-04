import { describe, expect, it, vi } from "bun:test";
import * as fs from "node:fs";
import * as path from "node:path";
import { CompactionCancelledError } from "@oh-my-pi/pi-agent-core";
import type { Context } from "@oh-my-pi/pi-ai";
import type { AgentSessionEvent } from "../src/session/agent-session-events";
import { convertToLlm } from "../src/session/messages";
import { SessionManager } from "../src/session/session-manager";
import {
	assistantMessage,
	compactionResult,
	inlineExtensionRunner,
	useSessionHarness,
	userMessage,
} from "./helpers/agent-session-8";

/** The user texts this file sends; other user-role context (notices, reminders) is left out of the records. */
const PROBE_TEXTS: Record<string, true> = {
	"first turn": true,
	"second turn": true,
	"queued during compaction": true,
	"next prompt": true,
};
const AGENT_EVENT_TYPES: Record<string, true> = {
	agent_start: true,
	agent_end: true,
	turn_start: true,
	turn_end: true,
	message_start: true,
	message_end: true,
	tool_execution_start: true,
	tool_execution_end: true,
};

interface FileEntry {
	type: string;
	message?: { role: string; content?: unknown };
	summary?: string;
}

function textOf(message: { content?: unknown }): string {
	const content = message.content;
	if (typeof content === "string") return content;
	if (!Array.isArray(content)) return "";
	return content
		.filter((part): part is { type: "text"; text: string } => part?.type === "text")
		.map(part => part.text)
		.join("");
}

/** The probe's own user texts in a model call's context, in order. */
function userTexts(context: Context): string[] {
	return context.messages
		.filter(message => message.role === "user")
		.map(textOf)
		.filter(text => PROBE_TEXTS[text] === true);
}

function describeMessage(message: { role: string; content?: unknown }): string {
	return `${message.role}: ${textOf(message)}`;
}

/** The user and assistant messages and the compaction summaries a session file holds on disk. */
function readSessionFile(file: string | undefined): { messages: string[]; compactions: string[] } {
	if (!file || !fs.existsSync(file)) return { messages: [], compactions: [] };
	const entries: FileEntry[] = fs
		.readFileSync(file, "utf8")
		.split("\n")
		.filter(Boolean)
		.map(line => JSON.parse(line));
	return {
		messages: entries
			.flatMap(entry => (entry.type === "message" && entry.message ? [entry.message] : []))
			.filter(
				message =>
					message.role === "assistant" || (message.role === "user" && PROBE_TEXTS[textOf(message)] === true),
			)
			.map(describeMessage),
		compactions: entries.flatMap(entry => (entry.type === "compaction" ? [entry.summary ?? ""] : [])),
	};
}

function describeEvent(event: AgentSessionEvent): string {
	if (event.type === "message_start" || event.type === "message_end") {
		return `${event.type} ${describeMessage(event.message as { role: string; content?: unknown })}`;
	}
	return event.type;
}

describe("AgentSession.newSession while a manual compaction is pending", () => {
	const harness = useSessionHarness();

	/** A two-turn session on disk whose compaction hook parks until released, answering every call by its last user text. */
	async function createSession() {
		vi.spyOn(globalThis, "fetch").mockRejectedValue(new Error("Network access is forbidden"));
		const hookStarted = Promise.withResolvers<AbortSignal>();
		const hookGate = Promise.withResolvers<void>();
		const sessionManager = SessionManager.create(harness.cwd, fs.mkdtempSync(path.join(harness.cwd, "sessions-")));
		const usage = { ...assistantMessage().usage, input: 1_000, output: 100, totalTokens: 1_100 };
		const history = [
			userMessage("first turn"),
			assistantMessage("first answer", { usage }),
			userMessage("second turn"),
		];
		for (const message of history) sessionManager.appendMessage(message);
		const extensionRunner = await inlineExtensionRunner(harness, sessionManager, pi => {
			pi.on("session_before_compact", async event => {
				hookStarted.resolve(event.signal);
				await hookGate.promise;
				return { compaction: compactionResult(event.preparation, "PROBE SUMMARY") };
			});
		});
		const { session, mock } = harness.create({
			mock: { handler: context => ({ content: [`answer to: ${userTexts(context).at(-1)}`] }) },
			sessionManager,
			messages: history,
			settings: { "compaction.keepRecentTokens": 1 },
			agent: { convertToLlm },
			config: { extensionRunner },
		});
		return { session, mock, sessionManager, hookStarted: hookStarted.promise, release: hookGate.resolve };
	}

	/**
	 * Starts `/compact`, optionally queues a follow-up while it runs, starts `/new`, lets the compaction end once `/new`
	 * has cancelled it, then sends the next prompt; returns what the listeners, the model and the session files saw.
	 */
	async function newSessionDuringCompaction(queueFollowUp: boolean) {
		const { session, mock, sessionManager, hookStarted, release } = await createSession();
		const events: AgentSessionEvent[] = [];
		session.subscribe(event => events.push(event));
		const compaction = session.compact().then(
			() => "completed",
			(error: unknown) => (error instanceof CompactionCancelledError ? "cancelled" : `failed: ${String(error)}`),
		);
		const hookSignal = await hookStarted;
		if (queueFollowUp) await session.followUp("queued during compaction");
		const oldFile = sessionManager.getSessionFile();
		const teardownStart = { calls: mock.calls.length, events: events.length };

		// `/new` cancels the compaction before it waits for the compaction's cleanup; the hook then returns, as a
		// summarizer would once its request is aborted.
		const cancelled = Promise.withResolvers<void>();
		hookSignal.addEventListener("abort", () => cancelled.resolve(), { once: true });
		const created = session.newSession();
		if (!hookSignal.aborted) await cancelled.promise;
		release();
		const newSessionResult = await created;
		const compactionOutcome = await compaction;
		const newFile = sessionManager.getSessionFile();
		// Waits for the agent loop and every scheduled post-prompt task, so whatever the teardown started has ended.
		await session.waitForIdle();
		const teardownEvents = events
			.slice(teardownStart.events)
			.filter(event => event.type !== "message_update")
			.map(describeEvent);
		const teardownModelCalls = mock.calls.slice(teardownStart.calls).map(call => userTexts(call.context));
		const queuedAfterNew = session.agent.hasQueuedMessages();

		const promptStart = { calls: mock.calls.length, events: events.length };
		await session.prompt("next prompt");
		await session.waitForIdle();
		await sessionManager.flush();
		const promptEvents = events.slice(promptStart.events);
		const messageEndCounts = new Map<unknown, number>();
		for (const event of promptEvents) {
			if (event.type === "message_end")
				messageEndCounts.set(event.message, (messageEndCounts.get(event.message) ?? 0) + 1);
		}

		const observed = {
			newSessionResult,
			compactionOutcome,
			newFileIsNew: newFile !== undefined && newFile !== oldFile,
			teardownModelCalls,
			teardownAgentEvents: teardownEvents.filter(text => AGENT_EVENT_TYPES[text.split(" ")[0]] === true),
			queuedAfterNew,
			nextPromptModelCalls: mock.calls.slice(promptStart.calls).map(call => userTexts(call.context)),
			nextAnswerDeliveries: promptEvents.filter(
				event => describeEvent(event) === "message_end assistant: answer to: next prompt",
			).length,
			messagesDeliveredTwice: [...messageEndCounts]
				.filter(([, count]) => count > 1)
				.map(([message]) => describeMessage(message as { role: string; content?: unknown })),
			oldFile: readSessionFile(oldFile),
			newFile: readSessionFile(newFile),
		};
		console.log(`probe queueFollowUp=${queueFollowUp}: ${JSON.stringify({ ...observed, teardownEvents })}`);
		return observed;
	}

	const expected = {
		newSessionResult: true,
		compactionOutcome: "cancelled",
		newFileIsNew: true,
		teardownModelCalls: [],
		teardownAgentEvents: [],
		queuedAfterNew: false,
		nextPromptModelCalls: [["next prompt"]],
		nextAnswerDeliveries: 1,
		messagesDeliveredTwice: [],
		oldFile: { messages: ["user: first turn", "assistant: first answer", "user: second turn"], compactions: [] },
		newFile: { messages: ["user: next prompt", "assistant: answer to: next prompt"], compactions: [] },
	};

	it("leaves the new session to the next prompt when nothing was queued", async () => {
		expect(await newSessionDuringCompaction(false)).toEqual(expected);
	});

	it("leaves the new session to the next prompt when a follow-up was queued during the compaction", async () => {
		expect(await newSessionDuringCompaction(true)).toEqual(expected);
	});
});
