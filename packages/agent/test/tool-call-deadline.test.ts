// The deadline under test is a platform timer that the loop arms, and the loop runs its own
// timers too, so these cases use real time. Each real wait is the shortest that still puts a
// call on the far side of its deadline; a body that only has to settle later waits on a promise
// the case resolves.
import { describe, expect, it } from "bun:test";
import { type } from "@oh-my-pi/omptype";
import { agentLoop } from "@oh-my-pi/pi-agent-core/agent-loop";
import { currentToolExecution, type ToolExecution } from "@oh-my-pi/pi-agent-core/tool-context";
import type {
	AgentContext,
	AgentEvent,
	AgentLoopConfig,
	AgentMessage,
	AgentTool,
	AgentToolContext,
	ToolCallContext,
} from "@oh-my-pi/pi-agent-core/types";
import { effectWaitsFor, type Message, type ToolResultMessage } from "@oh-my-pi/pi-ai";
import { createMockModel } from "@oh-my-pi/pi-ai/providers/mock";
import { untilAborted } from "@oh-my-pi/pi-utils";
import { createUserMessage, earlierSettledOf } from "./helpers";

/** What a model request carries, passive tool context (a `developer` message) included. */
function identityConverter(messages: AgentMessage[]): Message[] {
	return messages.filter(
		m => m.role === "user" || m.role === "developer" || m.role === "assistant" || m.role === "toolResult",
	) as Message[];
}

const schema = type({ value: "string" });

/** Context a tool sees under these tests: the loop's per-call context, passed through untouched. */
type DeadlineTestContext = AgentToolContext & { toolCall?: ToolCallContext };

function passToolCall(toolCall?: ToolCallContext): AgentToolContext {
	return { toolCall } as DeadlineTestContext;
}

function textOf(result: { content: Array<{ type: string; text?: string }> }): string {
	return result.content.map(block => (block.type === "text" ? (block.text ?? "") : "")).join("");
}

async function run(context: AgentContext, config: AgentLoopConfig, streamFn: Parameters<typeof agentLoop>[4]) {
	const loop = agentLoop([createUserMessage("go")], context, config, undefined, streamFn);
	const events: AgentEvent[] = [];
	for await (const event of loop) events.push(event);
	return { events, messages: await loop.result() };
}

function toolEnds(events: AgentEvent[], id: string) {
	return events.filter(
		(e): e is Extract<AgentEvent, { type: "tool_execution_end" }> =>
			e.type === "tool_execution_end" && e.toolCallId === id,
	);
}

function resultMessages(messages: AgentMessage[], id: string): ToolResultMessage[] {
	return messages.filter((m): m is ToolResultMessage => m.role === "toolResult" && m.toolCallId === id);
}

describe("per-call tool deadline (BeforeToolCallResult.deadlineMs)", () => {
	it("ends a call that never settles and ignores its signal, with one error result, and asks the model again", async () => {
		let seenSignal: AbortSignal | undefined;
		const tool: AgentTool<typeof schema> = {
			name: "hang",
			label: "Hang",
			description: "Never returns",
			parameters: schema,
			execute(_id, _params, signal) {
				seenSignal = signal;
				// Ignores the signal and never settles.
				return Promise.withResolvers<never>().promise;
			},
		};
		const mock = createMockModel({
			responses: [
				{ content: [{ type: "toolCall", id: "call-hang", name: "hang", arguments: { value: "x" } }] },
				{ content: ["moved on"] },
			],
		});

		const { events, messages } = await run(
			{ systemPrompt: [""], messages: [], tools: [tool] },
			{
				model: mock.model,
				convertToLlm: identityConverter,
				getToolContext: passToolCall,
				beforeToolCall: () => ({ deadlineMs: 60 }),
			},
			mock.stream,
		);

		const ends = toolEnds(events, "call-hang");
		expect(ends).toHaveLength(1);
		expect(ends[0].isError).toBe(true);
		const results = resultMessages(messages, "call-hang");
		expect(results).toHaveLength(1);
		expect(results[0].isError).toBe(true);
		expect(textOf(results[0])).toContain("60 ms");
		// The call's own signal was aborted at the deadline.
		expect(seenSignal?.aborted).toBe(true);
		// The loop went on to the next model request, which carried the one error result.
		expect(mock.calls).toHaveLength(2);
		const replayed = mock.calls[1].context.messages.filter(
			m => m.role === "toolResult" && m.toolCallId === "call-hang",
		);
		expect(replayed).toHaveLength(1);
		expect(messages.at(-1)?.role).toBe("assistant");
	});

	it("retires a call at its deadline, so its body's later work answers for no live call", async () => {
		const owner = {};
		const release = Promise.withResolvers<void>();
		let body: Promise<unknown> | undefined;
		let liveBeforeDeadline: ToolExecution | undefined;
		let liveAfterDeadline: ToolExecution | undefined;
		const tool: AgentTool<typeof schema> = {
			name: "late",
			label: "Late",
			description: "Keeps working after its deadline",
			parameters: schema,
			execute() {
				liveBeforeDeadline = currentToolExecution(owner);
				body = (async () => {
					await release.promise;
					liveAfterDeadline = currentToolExecution(owner);
					return { content: [{ type: "text", text: "late" }], details: {} };
				})();
				return body as never;
			},
		};
		const mock = createMockModel({
			responses: [
				{ content: [{ type: "toolCall", id: "call-late", name: "late", arguments: { value: "x" } }] },
				{ content: ["moved on"] },
			],
		});

		await run(
			{ systemPrompt: [""], messages: [], tools: [tool] },
			{
				model: mock.model,
				convertToLlm: identityConverter,
				owner,
				beforeToolCall: () => ({ deadlineMs: 60 }),
			},
			mock.stream,
		);
		expect(mock.calls).toHaveLength(2);
		release.resolve();
		await body;

		expect(liveBeforeDeadline?.toolCallId).toBe("call-late");
		expect(liveAfterDeadline).toBeUndefined();
	});

	it("drops the result and partial updates of a call that settles after its deadline", async () => {
		const release = Promise.withResolvers<void>();
		let body: Promise<unknown> | undefined;
		const tool: AgentTool<typeof schema> = {
			name: "slow",
			label: "Slow",
			description: "Returns after its deadline",
			parameters: schema,
			execute(_id, params, _signal, onUpdate) {
				body = (async () => {
					onUpdate?.({ content: [{ type: "text", text: "early update" }], details: {} });
					await release.promise;
					onUpdate?.({ content: [{ type: "text", text: "late update" }], details: {} });
					return { content: [{ type: "text", text: `late result ${params.value}` }], details: {} };
				})();
				return body as never;
			},
		};
		const detached: unknown[] = [];
		const mock = createMockModel({
			responses: [
				{ content: [{ type: "toolCall", id: "call-slow", name: "slow", arguments: { value: "x" } }] },
				{ content: ["moved on"] },
			],
		});

		const { events, messages } = await run(
			{ systemPrompt: [""], messages: [], tools: [tool] },
			{
				model: mock.model,
				convertToLlm: identityConverter,
				beforeToolCall: () => ({ deadlineMs: 60 }),
				onDetachedToolUpdate: event => detached.push(event),
			},
			mock.stream,
		);
		// The run is over; now the body updates and settles.
		release.resolve();
		await body;

		const ends = toolEnds(events, "call-slow");
		expect(ends).toHaveLength(1);
		expect(ends[0].isError).toBe(true);
		const results = resultMessages(messages, "call-slow");
		expect(results).toHaveLength(1);
		expect(textOf(results[0])).not.toContain("late result");
		const updates = events
			.filter(e => e.type === "tool_execution_update" && e.toolCallId === "call-slow")
			.map(e => (e.type === "tool_execution_update" ? textOf(e.partialResult) : ""));
		expect(updates).toEqual(["early update"]);
		expect(detached).toEqual([]);
		expect(mock.calls).toHaveLength(2);
	});

	it("leaves a call unchanged when no valid deadline is set", async () => {
		const tool: AgentTool<typeof schema> = {
			name: "slow",
			label: "Slow",
			description: "Returns after a while",
			parameters: schema,
			async execute(_id, params) {
				// Longer than any deadline a misread value would arm: 0, a negative, NaN, and an
				// Infinity that setTimeout turns into 1 ms.
				await Bun.sleep(30);
				return { content: [{ type: "text", text: `result ${params.value}` }], details: {} };
			},
		};
		for (const deadlineMs of [undefined, 0, -5, Number.NaN, Number.POSITIVE_INFINITY]) {
			const mock = createMockModel({
				responses: [
					{ content: [{ type: "toolCall", id: "call-plain", name: "slow", arguments: { value: "x" } }] },
					{ content: ["done"] },
				],
			});
			const { events, messages } = await run(
				{ systemPrompt: [""], messages: [], tools: [tool] },
				{
					model: mock.model,
					convertToLlm: identityConverter,
					beforeToolCall: () => (deadlineMs === undefined ? undefined : { deadlineMs }),
				},
				mock.stream,
			);
			const ends = toolEnds(events, "call-plain");
			expect(ends).toHaveLength(1);
			expect(ends[0].isError).toBe(false);
			expect(textOf(resultMessages(messages, "call-plain")[0])).toBe("result x");
		}
	});

	it("keeps each call's deadline independent when another call runs longer", async () => {
		const tool: AgentTool<typeof schema> = {
			name: "step",
			label: "Step",
			description: "Parallel step",
			parameters: schema,
			async execute(_id, params) {
				// A long sibling must not spend the second call's execution allowance.
				if (params.value === "first") await Bun.sleep(150);
				return { content: [{ type: "text", text: `ran ${params.value}` }], details: {} };
			},
		};
		const mock = createMockModel({
			responses: [
				{
					content: [
						{ type: "toolCall", id: "call-first", name: "step", arguments: { value: "first" } },
						{ type: "toolCall", id: "call-second", name: "step", arguments: { value: "second" } },
					],
				},
				{ content: ["done"] },
			],
		});
		const { messages } = await run(
			{ systemPrompt: [""], messages: [], tools: [tool] },
			{
				model: mock.model,
				convertToLlm: identityConverter,
				beforeToolCall: ({ toolCall }) => (toolCall.id === "call-second" ? { deadlineMs: 80 } : undefined),
			},
			mock.stream,
		);
		const second = resultMessages(messages, "call-second");
		expect(second).toHaveLength(1);
		expect(second[0].isError).toBe(false);
		expect(textOf(second[0])).toBe("ran second");
	});

	it.each([
		{ outcome: "finishes", hangs: false },
		{ outcome: "hangs", hangs: true },
	])("excludes effect-order queueing from a dependent read's deadline when it $outcome", async ({ hangs }) => {
		const readQueued = Promise.withResolvers<void>();
		const phases: string[] = [];
		let value = "before";
		let readSignal: AbortSignal | undefined;
		const exec: AgentTool<typeof schema> = {
			name: "exec",
			label: "Exec",
			description: "Changes the value after a slow effect",
			parameters: schema,
			effect: "exec",
			async execute() {
				await readQueued.promise;
				// Keep the dependent read queued for longer than its own deadline.
				await Bun.sleep(150);
				value = "after";
				phases.push("effect finished");
				return { content: [{ type: "text", text: "changed" }], details: {} };
			},
		};
		const read: AgentTool<typeof schema> = {
			name: "read",
			label: "Read",
			description: "Reads the preceding effect's value, then optionally hangs",
			parameters: schema,
			effect: "read",
			async execute(_id, _params, signal, _onUpdate, context) {
				const earlier = earlierSettledOf(context)(call => effectWaitsFor("read", call.effect));
				readQueued.resolve();
				if (earlier) await untilAborted(signal, earlier);
				signal?.throwIfAborted();
				readSignal = signal;
				phases.push("read started");
				await Bun.sleep(40);
				if (hangs) return Promise.withResolvers<never>().promise;
				return { content: [{ type: "text", text: value }], details: {} };
			},
		};
		const mock = createMockModel({
			responses: [
				{
					content: [
						{ type: "toolCall", id: "call-exec", name: "exec", arguments: { value: "x" } },
						{ type: "toolCall", id: "call-read", name: "read", arguments: { value: "x" } },
					],
				},
				{ content: ["done"] },
			],
		});
		const { events, messages } = await run(
			{ systemPrompt: [""], messages: [], tools: [exec, read] },
			{
				model: mock.model,
				convertToLlm: identityConverter,
				getToolContext: passToolCall,
				beforeToolCall: ({ toolCall }) => (toolCall.id === "call-read" ? { deadlineMs: 80 } : undefined),
			},
			mock.stream,
		);

		expect(phases).toEqual(["effect finished", "read started"]);
		expect(readSignal?.aborted).toBe(hangs);
		const ends = toolEnds(events, "call-read");
		expect(ends).toHaveLength(1);
		expect(ends[0].isError).toBe(hangs);
		const results = resultMessages(messages, "call-read");
		expect(results).toHaveLength(1);
		expect(results[0].isError).toBe(hangs);
		if (hangs) expect(textOf(results[0])).toContain("80 ms");
		else expect(textOf(results[0])).toBe("after");
		expect(mock.calls).toHaveLength(2);
	});

	it("aborts a dependent read's queue wait without waiting for the earlier effect", async () => {
		const releaseEffect = Promise.withResolvers<void>();
		const readQueued = Promise.withResolvers<void>();
		const readEnded = Promise.withResolvers<void>();
		const cancellation = new AbortController();
		let readStarted = false;
		const exec: AgentTool<typeof schema> = {
			name: "exec",
			label: "Exec",
			description: "Keeps its effect pending despite cancellation",
			parameters: schema,
			effect: "exec",
			async execute() {
				await releaseEffect.promise;
				return { content: [{ type: "text", text: "changed" }], details: {} };
			},
		};
		const read: AgentTool<typeof schema> = {
			name: "read",
			label: "Read",
			description: "Waits for the earlier effect before reading",
			parameters: schema,
			effect: "read",
			async execute(_id, _params, signal, _onUpdate, context) {
				const earlier = earlierSettledOf(context)(call => effectWaitsFor("read", call.effect));
				readQueued.resolve();
				if (earlier) await untilAborted(signal, earlier);
				signal?.throwIfAborted();
				readStarted = true;
				return { content: [{ type: "text", text: "read" }], details: {} };
			},
		};
		const mock = createMockModel({
			responses: [
				{
					content: [
						{ type: "toolCall", id: "call-exec", name: "exec", arguments: { value: "x" } },
						{ type: "toolCall", id: "call-read", name: "read", arguments: { value: "x" } },
					],
				},
			],
		});
		const loop = agentLoop(
			[createUserMessage("go")],
			{ systemPrompt: [""], messages: [], tools: [exec, read] },
			{
				model: mock.model,
				convertToLlm: identityConverter,
				getToolContext: passToolCall,
				beforeToolCall: ({ toolCall }) => (toolCall.id === "call-read" ? { deadlineMs: 80 } : undefined),
			},
			cancellation.signal,
			mock.stream,
		);
		const events: AgentEvent[] = [];
		const finished = (async () => {
			for await (const event of loop) {
				events.push(event);
				if (event.type === "tool_execution_end" && event.toolCallId === "call-read") readEnded.resolve();
			}
			return loop.result();
		})();
		try {
			await readQueued.promise;
			cancellation.abort(new Error("cancel effect-order wait"));
			// The predecessor still cannot finish: the read must end independently.
			await readEnded.promise;
			const ends = toolEnds(events, "call-read");
			expect(ends).toHaveLength(1);
			expect(ends[0].isError).toBe(true);
			expect(textOf(ends[0].result)).toContain("cancel effect-order wait");
			expect(readStarted).toBe(false);
		} finally {
			releaseEffect.resolve();
			await finished;
		}
	});

	it("does not count a wait the tool holds the deadline over, such as an approval prompt", async () => {
		const tool: AgentTool<typeof schema> = {
			name: "gated",
			label: "Gated",
			description: "Waits for approval, then works",
			parameters: schema,
			async execute(_id, params, _signal, _onUpdate, context) {
				const resume = (context as DeadlineTestContext | undefined)?.toolCall?.holdDeadline?.();
				// A person deciding, for longer than the deadline.
				await Bun.sleep(150);
				resume?.();
				return { content: [{ type: "text", text: `ran ${params.value}` }], details: {} };
			},
		};
		const mock = createMockModel({
			responses: [
				{ content: [{ type: "toolCall", id: "call-gated", name: "gated", arguments: { value: "x" } }] },
				{ content: ["done"] },
			],
		});
		const { messages } = await run(
			{ systemPrompt: [""], messages: [], tools: [tool] },
			{
				model: mock.model,
				convertToLlm: identityConverter,
				getToolContext: passToolCall,
				beforeToolCall: () => ({ deadlineMs: 80 }),
			},
			mock.stream,
		);
		const results = resultMessages(messages, "call-gated");
		expect(results).toHaveLength(1);
		expect(results[0].isError).toBe(false);
		expect(textOf(results[0])).toBe("ran x");
	});

	it("still ends a call that hangs once the held wait is over", async () => {
		const tool: AgentTool<typeof schema> = {
			name: "gated",
			label: "Gated",
			description: "Waits for approval, then hangs",
			parameters: schema,
			async execute(_id, _params, _signal, _onUpdate, context) {
				const resume = (context as DeadlineTestContext | undefined)?.toolCall?.holdDeadline?.();
				await Promise.resolve();
				resume?.();
				return Promise.withResolvers<never>().promise;
			},
		};
		const mock = createMockModel({
			responses: [
				{ content: [{ type: "toolCall", id: "call-gated", name: "gated", arguments: { value: "x" } }] },
				{ content: ["done"] },
			],
		});
		const { messages } = await run(
			{ systemPrompt: [""], messages: [], tools: [tool] },
			{
				model: mock.model,
				convertToLlm: identityConverter,
				getToolContext: passToolCall,
				beforeToolCall: () => ({ deadlineMs: 60 }),
			},
			mock.stream,
		);
		const results = resultMessages(messages, "call-gated");
		expect(results).toHaveLength(1);
		expect(results[0].isError).toBe(true);
		expect(mock.calls).toHaveLength(2);
	});

	it("keeps the passive context a call reported before its deadline and drops what it reports after", async () => {
		const lateReported = Promise.withResolvers<void>();
		const hang: AgentTool<typeof schema> = {
			name: "hang",
			label: "Hang",
			description: "Reports context, then never returns",
			parameters: schema,
			execute(_id, _params, signal, _onUpdate, context) {
				const toolCall = (context as DeadlineTestContext | undefined)?.toolCall;
				toolCall?.addAdditionalContext?.("context before the deadline");
				// Still running once its deadline passed, the body reports again.
				signal?.addEventListener(
					"abort",
					() => {
						toolCall?.addAdditionalContext?.("context after the deadline");
						lateReported.resolve();
					},
					{ once: true },
				);
				return Promise.withResolvers<never>().promise;
			},
		};
		// The other call of the batch runs on past the late report, so the batch gathers its
		// context after it.
		const other: AgentTool<typeof schema> = {
			name: "other",
			label: "Other",
			description: "Returns after the other call's late report",
			parameters: schema,
			async execute(_id, params) {
				await lateReported.promise;
				return { content: [{ type: "text", text: `ran ${params.value}` }], details: {} };
			},
		};
		const mock = createMockModel({
			responses: [
				{
					content: [
						{ type: "toolCall", id: "call-hang", name: "hang", arguments: { value: "x" } },
						{ type: "toolCall", id: "call-other", name: "other", arguments: { value: "y" } },
					],
				},
				{ content: ["moved on"] },
			],
		});

		const { messages } = await run(
			{ systemPrompt: [""], messages: [], tools: [hang, other] },
			{
				model: mock.model,
				convertToLlm: identityConverter,
				getToolContext: passToolCall,
				beforeToolCall: ({ toolCall }) => (toolCall.id === "call-hang" ? { deadlineMs: 60 } : undefined),
			},
			mock.stream,
		);

		expect(resultMessages(messages, "call-hang")[0]?.isError).toBe(true);
		expect(textOf(resultMessages(messages, "call-other")[0])).toBe("ran y");
		// The next model request carries the context reported in time, and none reported late.
		expect(mock.calls).toHaveLength(2);
		const developer = mock.calls[1].context.messages.filter(m => m.role === "developer");
		expect(developer.map(m => m.content)).toEqual([[{ type: "text", text: "context before the deadline" }]]);
	});
});
