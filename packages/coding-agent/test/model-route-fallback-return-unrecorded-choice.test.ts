/**
 * `retry.fallbackReturn: compaction` holds a session on a fallback only after something moved it there: a cooldown of
 * its model, or the router's move to the fallback other than the hold's own. A reply from another model of the chain on
 * a branch that records no choice of the session's model is not such a move: the session was on that model before it
 * chose this one. Nor is a failed request that left the session where it was.
 */
import { describe, expect, it } from "bun:test";
import { type } from "@oh-my-pi/omptype";
import type { AgentTool } from "@oh-my-pi/pi-agent-core";
import type { Api, AssistantMessage, Model, ToolCall } from "@oh-my-pi/pi-ai";
import { AssistantMessageEventStream } from "@oh-my-pi/pi-ai/utils/event-stream";
import type { AgentSession } from "@oh-my-pi/pi-coding-agent/session/agent-session";
import {
	EPHEMERAL_MODEL_CHANGE_ROLE,
	PREWALK_MODEL_CHANGE_ROLE,
} from "@oh-my-pi/pi-coding-agent/session/session-entries";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import {
	bundled,
	emptyUsage,
	HAIKU,
	type Responder,
	SONNET,
	textStream,
	thinkingLoopErrorStream,
	turn,
	useRetryFallbackHarness,
} from "./helpers/retry-fallback-harness";

const h = useRetryFallbackHarness();

const HOLD = {
	"retry.modelFallback": true,
	"retry.fallbackReturn": "compaction",
	"retry.fallbackReturnMaxTokens": 20000,
	"compaction.enabled": true,
};

const goalSchema = type({ goal: type("string") });
const reportSchema = type({ report: type("string") });

function stub(name: string, text: string, run?: () => Promise<void>): AgentTool {
	const tool: AgentTool<typeof goalSchema> = {
		name,
		label: name,
		description: name,
		parameters: goalSchema,
		async execute() {
			await run?.();
			return { content: [{ type: "text", text }] };
		},
	};
	return tool as AgentTool;
}

/** The rewind tool's result, as the session reads it to close the checkpoint. */
const rewindTool: AgentTool<typeof reportSchema, { report: string; rewound: boolean }> = {
	name: "rewind",
	label: "rewind",
	description: "rewind",
	parameters: reportSchema,
	async execute(_toolCallId, params) {
		return {
			content: [{ type: "text", text: "rewind requested" }],
			details: { report: params.report, rewound: true },
		};
	},
};

/** A completed reply of `model` that calls `name`, named for the model that answered, as a provider's reply is. */
function toolCallStream(model: Model<Api>, name: string, args: Record<string, string>): AssistantMessageEventStream {
	const stream = new AssistantMessageEventStream();
	queueMicrotask(() => {
		const toolCall: ToolCall = { type: "toolCall", id: `call_${name}`, name, arguments: args };
		const message: AssistantMessage = {
			role: "assistant",
			content: [toolCall],
			api: model.api,
			provider: model.provider,
			model: model.id,
			usage: emptyUsage(),
			stopReason: "toolUse",
			timestamp: Date.now(),
		};
		stream.push({ type: "start", partial: message });
		stream.push({ type: "toolcall_start", contentIndex: 0, partial: message });
		stream.push({ type: "toolcall_delta", contentIndex: 0, delta: JSON.stringify(args), partial: message });
		stream.push({ type: "toolcall_end", contentIndex: 0, toolCall, partial: message });
		stream.push({ type: "done", reason: "toolUse", message });
	});
	return stream;
}

type Call = [name: string, args: Record<string, string>];

/** Each model makes its calls in order from its list; a model past its list answers `ok`. */
function script(table: Record<string, Call[]>): Responder {
	return (model, { attempt }) => {
		const call = table[`${model.provider}/${model.id}`]?.[attempt];
		return call ? toolCallStream(model, ...call) : textStream(model, "ok");
	};
}

/** `provider/model` of each reply on the session's branch, in order: what the hold reads. */
function replyModels(session: AgentSession): string[] {
	return session.sessionManager
		.getBranch()
		.flatMap(entry =>
			entry.type === "message" && entry.message.role === "assistant"
				? [`${entry.message.provider}/${entry.message.model}`]
				: [],
		);
}

/** A session `/new` opened on Sonnet, armed to prewalk to Haiku, whose chain holds Sonnet. Haiku answers through `haiku`. */
function prewalkAfterNew(haiku: Responder = model => textStream(model, "ok")) {
	const tools = [stub("todo", "listed"), stub("write", "wrote")];
	const planner = script({
		[SONNET]: [
			["todo", { goal: "plan" }],
			["write", { goal: "edit" }],
		],
	});
	const run = h.fallback({
		model: SONNET,
		chains: { [HAIKU]: [SONNET] },
		settings: { ...HOLD, "retry.maxRetries": 1 },
		respond: (model, call) => (`${model.provider}/${model.id}` === HAIKU ? haiku(model, call) : planner(model, call)),
		agent: { state: { tools } },
		session: { toolRegistry: new Map(tools.map(tool => [tool.name, tool])) },
	});
	return run;
}

/** A completed reply of `selector`. */
function replyOf(selector: string): AssistantMessage {
	const model = bundled(selector);
	return {
		role: "assistant",
		content: [{ type: "text", text: "ok" }],
		api: model.api,
		provider: model.provider,
		model: model.id,
		usage: emptyUsage(),
		stopReason: "stop",
		timestamp: Date.now(),
	};
}

/**
 * The branch a misread hold left: Sonnet's reply, the prewalk to Haiku, then a move of the router back to Sonnet whose
 * reason is `reason`, and Sonnet's reply. No cooldown of Haiku is recorded.
 */
function heldBranch(reason: string): SessionManager {
	const sessionManager = SessionManager.inMemory();
	sessionManager.appendMessage({ role: "user", content: "plan", timestamp: Date.now() });
	sessionManager.appendMessage(replyOf(SONNET));
	sessionManager.appendModelChange(HAIKU, PREWALK_MODEL_CHANGE_ROLE);
	sessionManager.appendModelChange(SONNET, EPHEMERAL_MODEL_CHANGE_ROLE, {
		fallback: { from: HAIKU, trigger: "request-error", reason },
	});
	sessionManager.appendMessage({ role: "user", content: "implement", timestamp: Date.now() });
	sessionManager.appendMessage(replyOf(SONNET));
	return sessionManager;
}

describe("retry.fallbackReturn: compaction with no recorded choice of the requested model", () => {
	it("after /new, a prewalk to a model whose chain holds the planner sends the next requests to the target", async () => {
		const { session, requested } = prewalkAfterNew();
		await session.newSession();
		expect(session.sessionManager.getLastModelChange()).toBeUndefined();
		expect(session.armPrewalk(bundled(HAIKU))).toBe(true);

		await turn(session, "implement the plan");

		expect(session.sessionManager.getLastModelChange()).toMatchObject({ model: HAIKU, role: "prewalk" });
		expect(replyModels(session).slice(0, 2)).toEqual([SONNET, SONNET]);
		expect(requested).toEqual([SONNET, SONNET, HAIKU]);
		const before = requested.length;
		await turn(session, "next");
		expect(requested.slice(before)).toEqual([HAIKU]);
		expect(session.requestedModel?.id).toBe(bundled(HAIKU).id);
		expect(session.model?.id).toBe(bundled(HAIKU).id);
	});

	it("after /new and a prewalk, a failed request of the target that moved nothing holds nothing", async () => {
		let failing = true;
		const { session, requested } = prewalkAfterNew(model =>
			failing ? thinkingLoopErrorStream(model) : textStream(model, "ok"),
		);
		await session.newSession();
		expect(session.armPrewalk(bundled(HAIKU))).toBe(true);

		await turn(session, "implement the plan");

		// The thinking loop kept the turn on Haiku: the branch records no move of the router and no cooldown.
		expect(requested.slice(0, 3)).toEqual([SONNET, SONNET, HAIKU]);
		expect(new Set(requested.slice(2))).toEqual(new Set([HAIKU]));
		expect(session.sessionManager.getLastModelChange()).toMatchObject({ model: HAIKU, role: "prewalk" });
		failing = false;
		const before = requested.length;
		await turn(session, "next");
		expect(requested.slice(before)).toEqual([HAIKU]);
	});

	it.each([
		{
			label: "the hold's own move",
			reason: `${HAIKU} waits for the next compaction (retry.fallbackReturn: compaction)`,
			want: HAIKU,
		},
		{ label: "control: a move past a cooling Haiku", reason: `${HAIKU} cools (rate limit)`, want: SONNET },
	])("a branch whose only move of the router is $label sends the next request to $want", async ({ reason, want }) => {
		const { session, requested } = h.fallback({
			model: HAIKU,
			chains: { [HAIKU]: [SONNET] },
			settings: HOLD,
			respond: model => textStream(model, "ok"),
			session: { sessionManager: heldBranch(reason) },
		});

		await turn(session, "next");

		expect(requested).toEqual([want]);
	});

	it("control: a checkpoint rewind past a switch sends the next requests to the chosen model", async () => {
		const target: { session?: AgentSession } = {};
		const tools = [
			stub("checkpoint", "checkpoint:inspect"),
			stub("switch", "switched", async () => {
				await target.session!.setModelTemporary(bundled(HAIKU));
			}),
			rewindTool as AgentTool,
		];
		const { session, requested } = h.fallback({
			model: SONNET,
			chains: { [HAIKU]: [SONNET] },
			settings: HOLD,
			respond: script({
				[SONNET]: [
					["checkpoint", { goal: "inspect" }],
					["switch", { goal: "haiku" }],
				],
				[HAIKU]: [["rewind", { report: "findings" }]],
			}),
			agent: { state: { tools } },
			session: { toolRegistry: new Map(tools.map(tool => [tool.name, tool])) },
		});
		target.session = session;

		await turn(session, "explore");

		const switched = session.sessionManager
			.getEntries()
			.filter(entry => entry.type === "model_change" && entry.model === HAIKU);
		expect(switched).toHaveLength(1);
		expect(session.getLastCompletedRewind()?.report).toBe("findings");
		// The branch the rewind goes on with holds Sonnet's call before the checkpoint.
		expect(replyModels(session)[0]).toBe(SONNET);
		expect(requested).toEqual([SONNET, SONNET, HAIKU, HAIKU]);
		const before = requested.length;
		await turn(session, "next");
		expect(requested.slice(before)).toEqual([HAIKU]);
		expect(session.model?.id).toBe(bundled(HAIKU).id);
	});
});
