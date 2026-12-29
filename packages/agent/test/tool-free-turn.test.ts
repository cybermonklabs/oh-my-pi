import { describe, expect, it } from "bun:test";
import { type } from "@oh-my-pi/omptype";
import { Agent, type AgentEvent, type AgentTool } from "@oh-my-pi/pi-agent-core";
import type { Context, SimpleStreamOptions } from "@oh-my-pi/pi-ai";
import { AssistantMessageEventStream } from "@oh-my-pi/pi-ai/utils/event-stream";
import { getBundledModel } from "@oh-my-pi/pi-catalog/models";
import { createAssistantMessage } from "./helpers";
import { clearDialectPerTest } from "./helpers/uagent2";

function toolFreeProbe(stopReason: "toolUse" | "stop" | "length", tailCall = true, repeatCall = false) {
	const seen = {
		execute: 0,
		open: 0,
		push: 0,
		end: 0,
		cancel: 0,
		speculate: 0,
		authorize: 0,
		update: 0,
		finalize: 0,
		commit: 0,
		discard: 0,
	};
	const tool: AgentTool = {
		name: "probe",
		label: "Probe",
		description: "Records execution",
		parameters: type({ value: "string" }),
		intent: "omit",
		openArgStream: init => {
			seen.open++;
			return {
				push: delta => {
					seen.push++;
					init.emit({ delta });
				},
				end: () => {
					seen.end++;
				},
				cancel: () => {
					seen.cancel++;
				},
			};
		},
		speculation: {
			stream: {
				open: async context => {
					seen.speculate++;
					await context.coordinator.authorizeLaunch({
						tool,
						toolCall: {
							type: "toolCall",
							id: context.parentToolCallId,
							name: tool.name,
							arguments: { value: "work" },
						},
						args: { value: "work" },
					});
					return {
						update: () => {
							seen.update++;
						},
						finalize: () => {
							seen.finalize++;
						},
						commit: () => {
							seen.commit++;
						},
						discard: () => {
							seen.discard++;
						},
					};
				},
			},
		},
		execute: async () => {
			seen.execute++;
			return { content: [{ type: "text", text: "ran" }], details: {} };
		},
	};
	const requests: Array<{ context: Context; options: SimpleStreamOptions; toolFree: boolean }> = [];
	const events: AgentEvent[] = [];
	const agent = new Agent({
		initialState: { model: getBundledModel("anthropic", "claude-opus-5-5"), tools: [tool] },
		speculativeToolExecution: {
			enabled: true,
			host: {
				authorizeLaunch: () => {
					seen.authorize++;
					return { allowed: true };
				},
			},
		},
		streamFn: (_model, context, options) => {
			requests.push({
				context: { ...context, messages: context.messages.slice() },
				options: { ...options },
				toolFree: agent.toolFreeTurn,
			});
			const stream = new AssistantMessageEventStream();
			if (requests.length > 1 && !repeatCall) {
				const message = createAssistantMessage([{ type: "text", text: "finished" }]);
				stream.push({ type: "done", reason: "stop", message });
				return stream;
			}
			const call = {
				type: "toolCall" as const,
				id: `call-${requests.length}`,
				name: tool.name,
				arguments: { value: "work" },
			};
			const message = createAssistantMessage(
				tailCall ? [call] : [call, { type: "text", text: "finished" }],
				stopReason,
			);
			stream.push({ type: "start", partial: message });
			stream.push({ type: "toolcall_start", contentIndex: 0, partial: message });
			stream.push({ type: "toolcall_delta", contentIndex: 0, delta: '{"value":"work"}', partial: message });
			stream.push({ type: "toolcall_end", contentIndex: 0, toolCall: call, partial: message });
			stream.push({ type: "done", reason: stopReason, message });
			return stream;
		},
	});
	agent.subscribe(event => events.push(event));
	return { agent, requests, seen, events };
}

describe("logical tool-free turn", () => {
	clearDialectPerTest();

	it.each([
		["toolUse", true, 2],
		["stop", true, 2],
		["length", true, 2],
		["stop", false, 1],
	] as const)("declines a %s tool call (last block %s) and sends %s requests", async (reason, tail, count) => {
		const { agent, requests, seen, events } = toolFreeProbe(reason, tail);
		await agent.prompt("wrap up", { toolChoice: "none" });
		expect(
			requests.map(request => [request.options.toolChoice, request.options.toolFreeTurn, request.toolFree]),
		).toEqual(
			count === 2
				? [
						["none", true, true],
						["none", false, true],
					]
				: [["none", true, true]],
		);
		expect(seen).toEqual({
			execute: 0,
			open: 0,
			push: 0,
			end: 0,
			cancel: 0,
			speculate: 0,
			authorize: 0,
			update: 0,
			finalize: 0,
			commit: 0,
			discard: 0,
		});
		expect(events.filter(event => event.type === "tool_stream_update")).toEqual([]);
		expect(agent.state.messages.filter(message => message.role === "toolResult")).toMatchObject([
			{ toolCallId: "call-1", isError: true },
		]);
		expect(agent.lastTurnToolChoice).toBe("none");
		expect(agent.toolFreeTurn).toBe(false);
	});

	it("declines a second call and never starts a second hard-none continuation", async () => {
		const { agent, requests, seen } = toolFreeProbe("toolUse", true, true);
		await agent.prompt("wrap up", { toolChoice: "none" });
		expect(requests).toHaveLength(2);
		expect(seen.execute).toBe(0);
		expect(
			agent.state.messages.filter(message => message.role === "toolResult").map(message => message.toolCallId),
		).toEqual(["call-1", "call-2"]);
	});

	it("the same stream executes and starts previews/speculation on an ordinary turn", async () => {
		const { agent, seen } = toolFreeProbe("toolUse");
		await agent.prompt("use the probe");
		expect(seen.execute).toBe(1);
		expect(seen.open).toBe(1);
		expect(seen.push).toBe(1);
		expect(seen.end).toBe(1);
		expect(seen.speculate).toBe(1);
		expect(seen.authorize).toBe(1);
		expect(agent.toolFreeTurn).toBe(false);
	});

	it("retries an empty length stop with the original choice ahead of queued directives and without duplicate reminders", async () => {
		let directives = 0;
		const requests: Array<{ context: Context; options: SimpleStreamOptions }> = [];
		const agent = new Agent({
			initialState: { model: getBundledModel("anthropic", "claude-opus-5-5") },
			getToolChoice: () => (directives++ === 0 ? undefined : "auto"),
			streamFn: (_model, context, options) => {
				requests.push({ context: { ...context, messages: context.messages.slice() }, options: { ...options } });
				const stream = new AssistantMessageEventStream();
				const first = requests.length === 1;
				const message = first
					? createAssistantMessage([], "length")
					: createAssistantMessage([{ type: "text", text: "finished" }]);
				stream.push({ type: "done", reason: first ? "length" : "stop", message });
				return stream;
			},
		});
		await agent.prompt("wrap up", { toolChoice: "none" });
		expect(agent.lastTurnToolChoice).toBe("none");
		agent.replaceMessages(agent.state.messages.slice(0, -1));
		await agent.continue(undefined, { toolChoice: agent.lastTurnToolChoice });
		expect(requests.map(request => request.options.toolChoice)).toEqual(["none", "none"]);
		expect(requests[1]!.context.messages).toEqual(requests[0]!.context.messages);
		expect(directives).toBe(1);
		await agent.prompt("next turn");
		expect(requests[2]!.options.toolChoice).toBe("auto");
		expect(requests[2]!.options.toolFreeTurn).toBe(false);
		expect(agent.toolFreeTurn).toBe(false);
	});

	it.each([false, true])(
		"stages its hidden reminder with prepared input and removes it on gate stop=%s",
		async refused => {
			const { agent, requests, seen } = toolFreeProbe("stop", false);
			let committed = 0;
			const preview = {
				systemPrompt: ["system"],
				baseSystemPrompt: ["system"],
				claimsRecall: false,
				messages: [],
				isCurrent: () => true,
				commit: () => {
					committed++;
					return true;
				},
			};
			agent.prepareQueuedMessages = owners => ({
				commit: () => [],
				inputContext: { owners, initial: preview, isOwned: () => true, prepare: () => preview },
			});
			agent.setBeforeModelCall(() => (refused ? { stop: true, reason: "gate" } : undefined));
			agent.followUp({ role: "user", content: "wrap up", timestamp: 1 });
			await agent.continue(undefined, { toolChoice: "none" });
			expect(seen.execute).toBe(0);
			expect(requests).toHaveLength(refused ? 0 : 1);
			expect(committed).toBe(1);
			const reminders = agent.state.messages.filter(message => message.role === "developer");
			expect(reminders).toHaveLength(refused ? 0 : 1);
			if (!refused)
				expect(requests[0]!.context.messages.filter(message => message.role === "developer")).toEqual(reminders);
		},
	);
});
