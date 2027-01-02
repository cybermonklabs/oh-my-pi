/**
 * The agent loop prepares a streamed reply's tool calls (validation and `beforeToolCall`) before `message_end`, and
 * hands the result (one Map per reply) to the code that runs the calls. A session keeps every reply for its life, so
 * a Map still held for a reply stays as long. Each row runs one kind of turn many times, keeps every reply as a
 * session does, and counts the Maps on the heap after full collections.
 */
import { describe, expect, it } from "bun:test";
import { heapStats } from "bun:jsc";
import { type } from "@oh-my-pi/omptype";
import { agentLoop } from "@oh-my-pi/pi-agent-core/agent-loop";
import type {
	AgentLoopConfig,
	AgentMessage,
	AgentTool,
	SoftToolRequirement,
	ToolSpeculationStreamSession,
} from "@oh-my-pi/pi-agent-core/types";
import type { AssistantMessage, Message, ToolResultMessage } from "@oh-my-pi/pi-ai";
import { createMockModel, type MockResponse } from "@oh-my-pi/pi-ai/providers/mock";
import { createUserMessage } from "./helpers";

const schema = type({ value: "string" });
/**
 * Turns measured per row, after turns of the same kind that let the heap settle. A reply that keeps its prepared calls
 * leaves two Maps; with nothing kept, the count moves by up to about 25 between readings, however many turns run
 * between them.
 */
const TURNS = 320;
const WARMUP = 40;
/** The loop's limit of forced turns for one soft tool requirement. */
const SOFT_ESCALATION_LIMIT = 3;

type Kind =
	| "executed"
	| "rule-aborted"
	| "soft-skipped"
	| "soft-escalation"
	| "deadline-skipped"
	| "length-skipped"
	| "speculation-throw";

interface Turn {
	/** The reply the stream produced: the object a session keeps. */
	reply: AssistantMessage;
	results: ToolResultMessage[];
	hookCalls: number;
	executions: number;
	streamSessions: number;
	error?: unknown;
}

function resultText(result: ToolResultMessage | undefined): string {
	return result?.content.map(block => (block.type === "text" ? block.text : "")).join("") ?? "";
}

async function runTurn(kind: Kind, index: number): Promise<Turn> {
	let executions = 0;
	let hookCalls = 0;
	let streamSessions = 0;
	let hooked: AssistantMessage | undefined;
	const tool: AgentTool<typeof schema, Record<string, never>> = {
		name: "echo",
		label: "Echo",
		description: "Echo the value",
		parameters: schema,
		async execute(_id, params) {
			executions++;
			return { content: [{ type: "text", text: `echoed ${params.value}` }], details: {} };
		},
	};
	if (kind === "speculation-throw") {
		tool.speculation = {
			stream: {
				open: (): ToolSpeculationStreamSession => {
					streamSessions++;
					return {
						update() {},
						finalize() {},
						commit() {},
						discard() {},
						matchesFinalArgs() {
							throw new Error("plan check failed");
						},
					};
				},
			},
		};
	}
	const call = { type: "toolCall" as const, id: `call-${index}`, name: "echo", arguments: { value: "v" } };
	const responses: MockResponse[] =
		kind === "length-skipped"
			? [{ content: [call], stopReason: "length" }, { content: ["done"] }]
			: [{ content: [call] }, { content: ["done"] }];
	const mock = createMockModel({ responses });
	const requirement: SoftToolRequirement = {
		soft: true,
		id: `requirement-${index}`,
		toolName: "echo",
		satisfies: toolCall => toolCall.arguments?.value === "v",
		reminder: [],
	};
	let requirementAsked = false;
	const config: AgentLoopConfig = {
		model: mock.model,
		convertToLlm: messages =>
			messages.filter(m => m.role === "user" || m.role === "assistant" || m.role === "toolResult") as Message[],
		beforeToolCall: async ({ assistantMessage }) => {
			hookCalls++;
			hooked = assistantMessage;
			switch (kind) {
				case "rule-aborted":
					// A rule that stops the turn, as the TTSR coordinator does.
					assistantMessage.stopReason = "aborted";
					assistantMessage.errorMessage = "rule stopped the call";
					return { block: true, reason: "rule stopped the call" };
				case "soft-skipped":
				case "soft-escalation":
					// The call met the requirement when its stream ended; the hook's revision no longer does.
					return { args: { value: "revised" } };
				case "deadline-skipped":
					// The deadline passes while the hook runs (an approval prompt, say). It had not when the stream ended.
					config.deadline = Date.now() - 1;
					return undefined;
				default:
					return undefined;
			}
		},
	};
	if (kind === "soft-skipped") {
		config.getToolChoice = () => {
			if (requirementAsked) return undefined;
			requirementAsked = true;
			return requirement;
		};
	} else if (kind === "soft-escalation") {
		config.getToolChoice = () => requirement;
		config.softToolRequirementState = { id: requirement.id, escalations: SOFT_ESCALATION_LIMIT };
	} else if (kind === "speculation-throw") {
		config.speculativeToolExecution = { enabled: true };
	}
	const events = agentLoop(
		[createUserMessage("call echo")],
		{ systemPrompt: ["test"], messages: [], tools: [tool] },
		config,
		undefined,
		mock.stream,
	);
	let messages: AgentMessage[] = [];
	let error: unknown;
	try {
		for await (const _ of events) {
			// drain
		}
		messages = await events.result();
	} catch (caught) {
		error = caught;
	}
	const reply = hooked ?? messages.find((m): m is AssistantMessage => m.role === "assistant");
	if (!reply) throw new Error(`${kind}: no reply (${String(error)})`);
	if (messages.length > 0) expect(messages).toContain(reply);
	return {
		reply,
		results: messages.filter((m): m is ToolResultMessage => m.role === "toolResult"),
		hookCalls,
		executions,
		streamSessions,
		error,
	};
}

/** Fails unless the turn took the path its row names. */
function checkPath(kind: Kind, turn: Turn): Turn {
	const [result] = turn.results;
	switch (kind) {
		case "executed":
			expect(turn.error).toBeUndefined();
			expect([turn.hookCalls, turn.executions, turn.results.length]).toEqual([1, 1, 1]);
			expect(resultText(result)).toBe("echoed v");
			break;
		case "rule-aborted":
			expect(turn.error).toBeUndefined();
			expect([turn.hookCalls, turn.executions, turn.results.length]).toEqual([1, 0, 1]);
			expect(turn.reply.stopReason).toBe("aborted");
			expect(result?.details).toMatchObject({ source: "assistant_stop_aborted" });
			break;
		case "soft-skipped":
			expect(turn.error).toBeUndefined();
			expect([turn.hookCalls, turn.executions, turn.results.length]).toEqual([1, 0, 1]);
			expect(resultText(result)).toContain("Not executed: call the `echo` tool");
			break;
		case "soft-escalation":
			expect([turn.hookCalls, turn.executions]).toEqual([1, 0]);
			expect(String(turn.error)).toContain("Soft tool requirement 'echo' was not satisfied");
			break;
		case "deadline-skipped":
			expect(turn.error).toBeUndefined();
			expect([turn.hookCalls, turn.executions, turn.results.length]).toEqual([1, 0, 1]);
			expect(resultText(result)).toBe("Tool execution was aborted: Deadline exceeded");
			break;
		case "length-skipped":
			// A reply cut at its output limit is never prepared: its hook does not run.
			expect(turn.error).toBeUndefined();
			expect([turn.hookCalls, turn.executions, turn.results.length]).toEqual([0, 0, 1]);
			expect(result?.details).toMatchObject({ source: "assistant_stop_length" });
			break;
		case "speculation-throw":
			// The stream prepared the call, then failed: a step after the prepare threw.
			expect([turn.hookCalls, turn.executions, turn.streamSessions]).toEqual([1, 0, 1]);
			expect(String(turn.error)).toContain("plan check failed");
			break;
	}
	return turn;
}

async function heapMaps(): Promise<number> {
	for (let i = 0; i < 4; i++) {
		// A turn of the event loop, no wait: what the last collection freed is let go before the next one.
		await Bun.sleep(0);
		Bun.gc(true);
	}
	return heapStats().objectTypeCounts.Map ?? 0;
}

async function expectNoMapKept(kind: Kind): Promise<void> {
	const kept: Turn[] = [];
	for (let i = 0; i < WARMUP; i++) kept.push(checkPath(kind, await runTurn(kind, i)));
	const before = await heapMaps();
	for (let i = 0; i < TURNS; i++) kept.push(checkPath(kind, await runTurn(kind, WARMUP + i)));
	const after = await heapMaps();
	console.log(`PREPARED-DISPATCH ${JSON.stringify({ kind, turns: TURNS, before, after, grown: after - before })}`);
	// Every reply stays reachable through the reading, as a session holds it.
	expect(kept.map(turn => turn.reply)).toHaveLength(WARMUP + TURNS);
	expect(after - before).toBeLessThan(TURNS / 4);
}

describe("a kept reply holds none of the calls its stream prepared", () => {
	it("after its calls ran", async () => {
		await expectNoMapKept("executed");
	});

	it("after a beforeToolCall rule aborted it", async () => {
		await expectNoMapKept("rule-aborted");
	});

	it("after its calls were skipped because the hook's revision broke a soft tool requirement", async () => {
		await expectNoMapKept("soft-skipped");
	});

	it("after the soft tool requirement's escalation limit ended the run", async () => {
		await expectNoMapKept("soft-escalation");
	});

	it("after its calls were skipped because the deadline passed while the hook ran", async () => {
		await expectNoMapKept("deadline-skipped");
	});

	it("after its calls were skipped at the output limit", async () => {
		await expectNoMapKept("length-skipped");
	});

	it("after a step that follows the prepare threw and ended the run", async () => {
		await expectNoMapKept("speculation-throw");
	});
});
