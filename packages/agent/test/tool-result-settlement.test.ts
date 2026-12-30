import { expect, it, spyOn } from "bun:test";
import { scheduler } from "node:timers/promises";
import { type } from "@oh-my-pi/omptype";
import { agentLoop } from "@oh-my-pi/pi-agent-core/agent-loop";
import { onToolExecutionEnd } from "@oh-my-pi/pi-agent-core/tool-context";
import type { AgentEvent, AgentLoopConfig, AgentTool } from "@oh-my-pi/pi-agent-core/types";
import type { Message } from "@oh-my-pi/pi-ai";
import { createMockModel, type MockModel } from "@oh-my-pi/pi-ai/providers/mock";
import { logger } from "@oh-my-pi/pi-utils";
import { createUserMessage } from "./helpers";

const payload = "result held until the loop can take it";
const originalDetails = { payload, duration: 12 };

function tool(name: string, execute: AgentTool["execute"]): AgentTool {
	return { name, label: name, description: name, parameters: type({}), execute };
}

function result(text = payload, details: unknown = originalDetails) {
	return { content: [{ type: "text" as const, text }], details };
}

function observeClaim(jobId: string, presented = payload, canConfirm = () => true) {
	const resultId = `finished-${jobId}`;
	const transitions: string[] = [];
	let pending = true;
	const claim = {
		resultId,
		jobId,
		token: Symbol(resultId),
		confirm() {
			if (!pending || !canConfirm()) return false;
			pending = false;
			transitions.push("delivered");
			return true;
		},
		abandon() {
			if (!pending) return false;
			pending = false;
			transitions.push("scheduled");
			return true;
		},
		stripDetails: () => ({ duration: originalDetails.duration }),
	};
	return {
		transitions,
		register(context: Parameters<AgentTool["execute"]>[4]) {
			// Optional access lets the identical tool run against the immutable plain base.
			const receipt = context?.toolCallReceipt;
			if (!receipt) return undefined;
			if (!receipt.register(claim)) {
				claim.abandon();
				return false;
			}
			receipt.present(resultId, presented);
			return true;
		},
	};
}

function mockCall(name: string, id = name) {
	return { type: "toolCall" as const, name, id, arguments: {} };
}

function run(mock: MockModel, tools: AgentTool[], hooks: Partial<AgentLoopConfig> = {}) {
	const events: AgentEvent[] = [];
	const stream = agentLoop(
		[createUserMessage("take the pending result")],
		{ systemPrompt: [""], messages: [], tools },
		{
			model: mock.model,
			convertToLlm: messages => messages as Message[],
			getToolContext: toolCall => ({ addAdditionalContext: toolCall?.addAdditionalContext }),
			...hooks,
		},
		undefined,
		mock.stream,
	);
	const finished = (async () => {
		for await (const event of stream) events.push(event);
		return stream.result();
	})();
	return { events, finished };
}

function toolEnds(events: AgentEvent[], id: string) {
	return events.filter(event => event.type === "tool_execution_end" && event.toolCallId === id);
}

it.each(["accept", "revoke"])("holds the later claim through ordered flush (%s)", async mode => {
	const earlier = Promise.withResolvers<void>();
	const laterReturned = Promise.withResolvers<void>();
	let authority = true;
	let atNextRequest: string[] = [];
	const handover = observeClaim("later-job", payload, () => authority);
	const mock = createMockModel({
		responses: [
			{ content: [mockCall("gate", "earlier"), mockCall("read_result", "later"), mockCall("ordinary")] },
			() => {
				atNextRequest = [...handover.transitions];
				return { content: ["finished"] };
			},
		],
	});
	const { events, finished } = run(
		mock,
		[
			tool("gate", async () => {
				await earlier.promise;
				return result("earlier result", {});
			}),
			tool("read_result", async (_id, _args, _signal, update, context) => {
				handover.register(context);
				context?.addAdditionalContext?.("staged tool notice");
				update?.(result("unaccepted progress"));
				return result();
			}),
			tool("ordinary", async () => result("ordinary result", {})),
		],
		{
			afterToolCall: ({ toolCall }) => {
				if (toolCall.id !== "later") return;
				laterReturned.resolve();
				if (mode === "revoke") {
					return { ...result("unaccepted replacement"), additionalContext: `hook context: ${payload}` };
				}
			},
		},
	);
	await laterReturned.promise;
	await scheduler.yield();
	const beforeFlush = [...handover.transitions];
	const endsBeforeFlush = toolEnds(events, "later").length;
	const ordinaryEndsBeforeFlush = toolEnds(events, "ordinary").length;
	authority = mode === "accept";
	earlier.resolve();
	const messages = await finished;
	const toolMessages = messages.filter(message => message.role === "toolResult");
	const nextRequest = JSON.stringify(mock.calls[1]?.context.messages);
	const eventOutput = JSON.stringify(events);

	expect(beforeFlush).toEqual([]);
	expect(endsBeforeFlush).toBe(0);
	expect(ordinaryEndsBeforeFlush).toBe(1);
	expect(toolMessages.map(message => message.toolCallId)).toEqual(["earlier", "later", "ordinary"]);
	expect(toolEnds(events, "later")).toHaveLength(1);
	if (mode === "accept") {
		expect(atNextRequest).toEqual(["delivered"]);
		expect(toolMessages[1]).toMatchObject(result());
		expect(nextRequest).toContain("staged tool notice");
	} else {
		expect(toolMessages[1]?.details).toBeUndefined();
		expect(atNextRequest).toEqual(["scheduled"]);
		expect(handover.transitions).toEqual(["scheduled"]);
		const provisionalUpdates = events.filter(
			event => event.type === "tool_execution_update" && event.toolCallId === "later",
		);
		expect(provisionalUpdates).toHaveLength(0);
		for (const text of [payload, "unaccepted replacement", "unaccepted progress", "staged tool notice"]) {
			expect(nextRequest).not.toContain(text);
			expect(eventOutput).not.toContain(text);
		}
	}
});

it("reschedules the held claim before the model proceeds past a real tool deadline", async () => {
	const release = Promise.withResolvers<void>();
	const bodyFinished = Promise.withResolvers<void>();
	const handover = observeClaim("deadline-job");
	let atExecutionEnd: string[] = [];
	let atNextRequest: string[] = [];
	const mock = createMockModel({
		responses: [
			{ content: [mockCall("late")] },
			() => {
				atNextRequest = [...handover.transitions];
				return { content: ["finished"] };
			},
		],
	});
	const { events, finished } = run(
		mock,
		[
			tool("late", async (_id, _args, _signal, _update, context) => {
				handover.register(context);
				context?.addAdditionalContext?.(`before deadline: ${payload}`);
				await release.promise;
				bodyFinished.resolve();
				return result();
			}),
		],
		{
			owner: {},
			beforeToolCall: () => ({ deadlineMs: 25 }),
			getToolContext: toolCall => {
				if (toolCall?.execution) {
					onToolExecutionEnd(toolCall.execution, () => {
						atExecutionEnd = [...handover.transitions];
					});
				}
				return { addAdditionalContext: toolCall?.addAdditionalContext };
			},
		},
	);
	const messages = await finished.finally(release.resolve);
	await bodyFinished.promise;
	await scheduler.yield();

	expect(atNextRequest).toEqual(["scheduled"]);
	expect(atExecutionEnd).toEqual(["scheduled"]);
	expect(handover.transitions).toEqual(["scheduled"]);
	expect(messages.filter(message => message.role === "toolResult")).toMatchObject([
		{ toolCallId: "late", isError: true },
	]);
	expect(toolEnds(events, "late")).toHaveLength(1);
	expect(JSON.stringify(events)).not.toContain(payload);
	expect(JSON.stringify(mock.calls[1]?.context.messages)).not.toContain(payload);
});

it("refuses a new registration after the deadline while the agent is still running", async () => {
	const tryLateClaim = Promise.withResolvers<void>();
	const lateClaimMade = Promise.withResolvers<void>();
	const handover = observeClaim("arrived-late");
	let registration: boolean | undefined;
	const mock = createMockModel({
		responses: [
			{ content: [mockCall("late")] },
			() => {
				tryLateClaim.resolve();
				return { content: [mockCall("checkpoint")] };
			},
			{ content: ["finished"] },
		],
	});
	const { events, finished } = run(
		mock,
		[
			tool("late", async (_id, _args, _signal, _update, context) => {
				await tryLateClaim.promise;
				registration = handover.register(context);
				lateClaimMade.resolve();
				return registration ? result() : result("no foreground result", {});
			}),
			tool("checkpoint", async () => {
				await lateClaimMade.promise;
				return result("checkpoint", {});
			}),
		],
		{
			getToolContext: undefined,
			beforeToolCall: ({ toolCall }) => (toolCall.id === "late" ? { deadlineMs: 25 } : undefined),
		},
	);
	await finished;

	expect(registration).toBe(false);
	expect(handover.transitions).toEqual(["scheduled"]);
	expect(toolEnds(events, "late")).toHaveLength(1);
	expect(JSON.stringify(events)).not.toContain(payload);
});

it.each(["omitted", "original", "null", "hook-owned"])(
	"publishes an afterToolCall replacement with the selected details (%s)",
	async detailsMode => {
		const handover = observeClaim("replaced-job");
		const mock = createMockModel({
			responses: [{ content: [mockCall("read_result")] }, { content: ["finished"] }],
		});
		const info = spyOn(logger, "info");
		const { events, finished } = run(
			mock,
			[
				tool("read_result", async (_id, _args, _signal, _update, context) => {
					handover.register(context);
					context?.addAdditionalContext?.("staged tool notice");
					return result();
				}),
			],
			{
				afterToolCall: ({ result: executed }) => ({
					content: result("replacement").content,
					...(detailsMode === "original" ? { details: executed.details } : {}),
					...(detailsMode === "null" ? { details: null } : {}),
					...(detailsMode === "hook-owned" ? { details: { nested: { copied: payload } } } : {}),
					additionalContext:
						detailsMode === "hook-owned" ? `staged hook notice: ${payload}` : "staged hook notice",
				}),
			},
		);
		const { messages, replacementLogs } = await finished
			.then(messages => ({
				messages,
				replacementLogs: info.mock.calls.filter(([, context]) => context?.resultId === "finished-replaced-job"),
			}))
			.finally(() => info.mockRestore());
		const published = messages.find(message => message.role === "toolResult");
		const toolEnd = toolEnds(events, "read_result");
		const expectedDetails =
			detailsMode === "original"
				? originalDetails
				: detailsMode === "hook-owned"
					? { nested: { copied: payload } }
					: { duration: 12 };
		expect(published?.content).toEqual(result("replacement").content);
		expect(published?.details).toEqual(expectedDetails);
		expect(toolEnd).toMatchObject([{ result: result("replacement", expectedDetails), isError: false }]);
		expect(handover.transitions).toEqual(["delivered"]);
		expect(replacementLogs).toHaveLength(1);
		expect(replacementLogs[0]?.[1]).toMatchObject({ toolCallId: "read_result", hook: "afterToolCall" });
		expect(JSON.stringify(replacementLogs)).not.toContain(payload);
		const request = JSON.stringify(mock.calls[1]?.context.messages);
		expect(request).toContain("staged tool notice");
		expect(request).toContain("staged hook notice");
		if (detailsMode === "hook-owned") expect(request).toContain(`staged hook notice: ${payload}`);
		expect(request.indexOf("staged tool notice")).toBeLessThan(request.indexOf("staged hook notice"));
	},
);

it("publishes the original as a successful result when afterToolCall changes only details", async () => {
	const handover = observeClaim("details-job");
	const mock = createMockModel({ responses: [{ content: [mockCall("read_result")] }, { content: ["finished"] }] });
	const { events, finished } = run(
		mock,
		[
			tool("read_result", async (_id, _args, _signal, _update, context) => {
				handover.register(context);
				return result();
			}),
		],
		{ afterToolCall: () => ({ details: { isError: true, duration: 1 } }) },
	);
	const messages = await finished;
	expect(messages.filter(message => message.role === "toolResult")).toMatchObject([
		{ ...result(payload, { isError: true, duration: 1 }), isError: false },
	]);
	expect(toolEnds(events, "read_result")).toMatchObject([{ isError: false }]);
});

it.each(["kept", "hook-decided"])("withholds both claims when one was clipped (%s)", async mode => {
	const anotherPayload = "another job's unique fragment followed by its full suffix";
	const fragment = "another job's unique fragment";
	const keptAtHookInput = observeClaim("replaced-job");
	const clippedBeforeHook = observeClaim("clipped-job", anotherPayload);
	const transitionsAtNextRequest: string[][] = [];
	const mock = createMockModel({
		responses: [
			{ content: [mockCall("read_result")] },
			() => {
				transitionsAtNextRequest.push([...keptAtHookInput.transitions], [...clippedBeforeHook.transitions]);
				return { content: ["finished"] };
			},
		],
	});
	const { events, finished } = run(
		mock,
		[
			tool("read_result", async (_id, _args, _signal, _update, context) => {
				keptAtHookInput.register(context);
				clippedBeforeHook.register(context);
				context?.addAdditionalContext?.("mixed tool context");
				const layered = result(`${payload}\n${anotherPayload}`);
				layered.content[0].text = `${payload}\n${fragment}`;
				return layered;
			}),
		],
		{
			beforeToolCall: () => ({ additionalContext: "mixed prepared context" }),
			afterToolCall:
				mode === "hook-decided"
					? () => ({
							...result(fragment, { unreleased: payload }),
							additionalContext: `mixed hook context: ${payload}`,
						})
					: undefined,
		},
	);
	const messages = await finished;
	const published = messages.find(message => message.role === "toolResult");
	expect(published?.isError).toBe(false);
	expect(published?.details).toBeUndefined();
	expect(published?.content).toHaveLength(1);
	expect(JSON.stringify(published?.content)).toContain("replaced-job");
	expect(JSON.stringify(published?.content)).toContain("clipped-job");
	expect(transitionsAtNextRequest).toEqual([["scheduled"], ["scheduled"]]);
	expect(toolEnds(events, "read_result")).toMatchObject([{ result: { content: published?.content }, isError: false }]);
	for (const text of [payload, fragment, "mixed tool context", "mixed hook context", "mixed prepared context"]) {
		expect(JSON.stringify(events)).not.toContain(text);
		expect(JSON.stringify(mock.calls[1]?.context.messages)).not.toContain(text);
	}
});
