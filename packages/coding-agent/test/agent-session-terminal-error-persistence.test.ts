import { expect, it } from "bun:test";
import { type } from "@oh-my-pi/omptype";
import type { AgentTool, StreamFn } from "@oh-my-pi/pi-agent-core";
import type { AssistantMessage } from "@oh-my-pi/pi-ai";
import { createMockModel, type MockResponse } from "@oh-my-pi/pi-ai/providers/mock";
import type { AgentSession } from "@oh-my-pi/pi-coding-agent/session/agent-session";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import { useSessionHarness } from "./helpers/agent-session-9";

const h = useSessionHarness({ mock: "test-key" });
const failingTool: AgentTool = {
	name: "boom",
	label: "Boom",
	description: "Always fails",
	parameters: type({ value: type("string") }),
	execute: async () => ({ content: [{ type: "text", text: "invalid javascript" }], isError: true }),
};

/** Run one prompt against scripted `responses`; returns the persisted error turns and any retry events. */
async function run(responses: MockResponse[]) {
	const model = createMockModel({ responses });
	const sessionManager = SessionManager.create(h.dir.path(), h.dir.path());
	const { session } = h.create({
		model,
		streamFn: model.stream,
		tools: [failingTool],
		toolRegistry: new Map([[failingTool.name, failingTool]]),
		settings: { "compaction.enabled": false, "retry.enabled": false, "todo.enabled": false, "todo.reminders": false },
		defaultRole: true,
		sessionManager,
	});
	const retryEvents: string[] = [];
	session.subscribe(event => {
		if (event.type === "auto_retry_start" || event.type === "auto_retry_end") retryEvents.push(event.type);
	});
	await session.prompt("go");
	await session.waitForIdle();
	const errorTurns = sessionManager
		.getEntries()
		.flatMap(entry =>
			entry.type === "message" && entry.message.role === "assistant" && entry.message.stopReason === "error"
				? [(entry.message as AssistantMessage).errorMessage]
				: [],
		);
	return { errorTurns, retryEvents };
}

it.each([
	// #6249: a non-retriable error on the continuation after a failed tool result used to drop
	// the empty error turn, so the JSONL stopped at the tool result with no record of why.
	{
		label: "an empty error turn ending the run after a failed tool result",
		responses: [
			{
				content: [{ type: "toolCall", id: "call-1", name: "boom", arguments: { value: "x" } }],
				stopReason: "toolUse",
			},
			{ content: [], stopReason: "error", errorMessage: "provider rejected the continuation" },
		],
		error: "provider rejected the continuation",
	},
	{
		label: "an immediate empty error turn, without a phantom retry",
		responses: [{ content: [], stopReason: "error", errorMessage: "hard provider failure" }],
		error: "hard provider failure",
	},
	// Substantive text keeps the turn via the normal path: one persisted copy, not two.
	{
		label: "an error turn that carried real text exactly once",
		responses: [
			{ content: [{ type: "text", text: "partial answer" }], stopReason: "error", errorMessage: "stream cut" },
		],
		error: "stream cut",
	},
] satisfies Array<{ label: string; responses: MockResponse[]; error: string }>)(
	"persists $label",
	async ({ responses, error }) => {
		const { errorTurns, retryEvents } = await run(responses);
		expect(errorTurns).toEqual([error]);
		expect(retryEvents).toEqual([]);
	},
);

const runFailure = "400 Bad Request: invalid_request_error (the run's own failure)";

/** A reply from outside the agent's runs, made from one of the run's turns. */
function outsideReply(base: AssistantMessage, text: string, timestamp: number): AssistantMessage {
	return {
		...structuredClone(base),
		content: [{ type: "text", text }],
		stopReason: "stop",
		errorMessage: undefined,
		timestamp,
	};
}

/** Each assistant turn on the stored branch, by its failure or its text, sorted: these rows check what is stored. */
function storedAssistantTurns(sessionManager: SessionManager): string[] {
	return sessionManager
		.getBranch()
		.flatMap(entry => {
			if (entry.type !== "message") return [];
			const { message } = entry;
			if (message.role !== "assistant") return [];
			const text = message.content.flatMap(block => (block.type === "text" ? [block.text] : [])).join("");
			return [message.errorMessage ?? text];
		})
		.toSorted();
}

/**
 * Runs one prompt whose run fails with nothing streamed, so the run's end writes the failed turn; `outside` is called
 * with each assistant event the session sees and may emit replies from outside the run meanwhile. With "reply" the
 * only reply fails with no content. With "throw" a tool turn comes first and the next request throws, so the agent
 * makes the failed turn itself: one object from its `message_start` to its `message_end`.
 */
async function failBeside(
	outside: (
		session: AgentSession,
		event: { type: "message_start" | "message_end"; message: AssistantMessage },
	) => void,
	failure: "reply" | "throw" = "reply",
): Promise<string[]> {
	const model = createMockModel({
		responses: [
			failure === "reply"
				? { content: [], stopReason: "error", errorMessage: runFailure }
				: {
						content: [
							"Trying the tool.",
							{ type: "toolCall", id: "call-1", name: "boom", arguments: { value: "x" } },
						],
						stopReason: "toolUse",
					},
		],
	});
	let requests = 0;
	const throwing: StreamFn = (...args) => {
		if (++requests === 2) throw new Error(runFailure);
		return model.stream(...args);
	};
	const sessionManager = SessionManager.create(h.dir.path(), h.dir.path());
	const { session } = h.create({
		model,
		...(failure === "reply"
			? { streamFn: model.stream }
			: { streamFn: throwing, tools: [failingTool], toolRegistry: new Map([[failingTool.name, failingTool]]) }),
		settings: { "compaction.enabled": false, "retry.enabled": false, "todo.enabled": false, "todo.reminders": false },
		defaultRole: true,
		sessionManager,
	});
	const release = session.agent.subscribe(event => {
		if (event.type !== "message_start" && event.type !== "message_end") return;
		if (event.message.role !== "assistant") return;
		outside(session, { type: event.type, message: event.message });
	});
	try {
		await session.prompt("Fail beside replies from outside the run");
		await session.waitForIdle();
		await sessionManager.flush();
	} finally {
		release();
	}
	return storedAssistantTurns(sessionManager);
}

// A content-less failed turn is not written at its message_end: the run's end writes it. A reply from outside the
// run that ends after it is the session's last assistant message when the end runs, and the end read that reply as
// the run's: the failed turn was never written, and the provider's error was lost. The control has no outside reply.
it.each([false, true])(
	"stores the run's failed turn when a reply from outside the run ends after it (outside reply: %p)",
	async withOutside => {
		let sent = false;
		const stored = await failBeside((session, event) => {
			if (!withOutside || sent || event.type !== "message_end") return;
			sent = true;
			session.agent.emitExternalEvent({
				type: "message_end",
				message: outsideReply(event.message, "Outside note.", event.message.timestamp + 7),
			});
		});
		expect(stored).toEqual(withOutside ? ["Outside note.", runFailure].toSorted() : [runFailure]);
	},
);

// An empty failed turn from outside the run, made from the run's turn as it started, may share the run's failed turn's
// persistence key. The run's end writes the run's own failure all the same.
it.each([false, true])(
	"stores the run's failed turn beside an empty failed turn from outside the run (same key: %p)",
	async sameKey => {
		let earlier = false;
		let later = false;
		const stored = await failBeside((session, event) => {
			if (event.type === "message_start" && !earlier) {
				earlier = true;
				session.agent.emitExternalEvent({
					type: "message_end",
					message: {
						...structuredClone(event.message),
						stopReason: "error",
						content: [],
						errorMessage: "Earlier failure from outside the run",
						timestamp: event.message.timestamp - (sameKey ? 0 : 1),
					},
				});
				session.agent.emitExternalEvent({
					type: "message_end",
					message: outsideReply(event.message, "Outside earlier", event.message.timestamp + 10),
				});
			}
			if (event.type === "message_end" && event.message.errorMessage === runFailure && !later) {
				later = true;
				session.agent.emitExternalEvent({
					type: "message_end",
					message: outsideReply(event.message, "Outside later", event.message.timestamp + 20),
				});
			}
		});
		expect(stored).toEqual(["Outside earlier", "Outside later", runFailure].toSorted());
	},
);

// Empty failed turns from outside the run that end after the run's failure are no failure of the run: the end writes
// the run's own, not the last of them.
it("stores the run's failed turn, not an empty failed turn from outside the run that ended after it", async () => {
	let sent = false;
	const stored = await failBeside((session, event) => {
		if (sent || event.type !== "message_end" || event.message.errorMessage !== runFailure) return;
		sent = true;
		const base = event.message;
		session.agent.emitExternalEvent({
			type: "message_end",
			message: outsideReply(base, "Outside later", base.timestamp + 10),
		});
		for (let index = 1; index <= 3; index++) {
			session.agent.emitExternalEvent({
				type: "message_end",
				message: {
					...structuredClone(base),
					errorMessage: `Other unfinished error ${index}`,
					timestamp: base.timestamp + 10 + index,
				},
			});
		}
	});
	expect(stored).toEqual(["Outside later", runFailure].toSorted());
});

// A listener may end the run's own failed turn from outside the run while it hears the turn start, and the run ends
// the same object after it. The run's end is the run's: its end reads that failure as the run's last turn and writes
// it, not the tool turn before it. The control ends nothing from outside.
it.each([false, true])(
	"stores the run's failed turn that a listener also ended from outside the run (ended from outside: %p)",
	async endedOutside => {
		let sent = false;
		const stored = await failBeside((session, event) => {
			if (!endedOutside || sent || event.type !== "message_start" || event.message.stopReason !== "error") return;
			sent = true;
			session.agent.emitExternalEvent({ type: "message_end", message: event.message });
		}, "throw");
		expect(stored).toEqual(["Trying the tool.", runFailure].toSorted());
	},
);
