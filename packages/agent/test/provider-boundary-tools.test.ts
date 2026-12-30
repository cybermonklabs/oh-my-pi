/**
 * The provider boundary for tools: `normalizeTools` builds each provider-bound spec from pi-ai's `Tool` fields, and
 * `toProviderContext` builds each tool new from `PROVIDER_TOOL_FIELDS`, so an agent tool's own fields (its label, load
 * mode, summary, session, an instance's own state, `lenientArgValidation`, which the loop reads itself) reach no POST.
 * Each wire row first checks that the POST carried the tool (the control), then that the posted tool has only the
 * allowlisted fields and no local value.
 */
import { expect, it } from "bun:test";
import { type } from "@oh-my-pi/omptype";
import { agentLoop, normalizeTools } from "@oh-my-pi/pi-agent-core/agent-loop";
import { streamProxy } from "@oh-my-pi/pi-agent-core/proxy";
import type { AgentContext, AgentLoopConfig, AgentMessage, AgentTool } from "@oh-my-pi/pi-agent-core/types";
import {
	type AssistantMessage,
	type Context,
	type FetchImpl,
	type Message,
	type Model,
	streamSimple,
	type ToolCall,
} from "@oh-my-pi/pi-ai";
import { createMockModel } from "@oh-my-pi/pi-ai/providers/mock";
import { getBundledModel } from "@oh-my-pi/pi-catalog/models";
import { withNativeDialectEnv } from "./helpers";

/** The fields a provider reads of a tool, copied from the contract (not computed from the list it checks). */
const WIRE_TOOL_FIELDS = new Set([
	"name",
	"description",
	"parameters",
	"strict",
	"deferLoading",
	"customFormat",
	"customWireName",
	"native",
	"examples",
]);

const bundled = getBundledModel<"anthropic-messages">("anthropic", "claude-sonnet-4-5");
if (!bundled) throw new Error("Missing bundled model");
const piNative: Model<"anthropic-messages"> = {
	...bundled,
	baseUrl: "http://boundary-tools.test",
	transport: "pi-native",
};

const ZERO = {
	input: 0,
	output: 0,
	cacheRead: 0,
	cacheWrite: 0,
	totalTokens: 0,
	cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
};

function reply(content: AssistantMessage["content"], stopReason: "toolUse" | "stop"): AssistantMessage {
	return {
		role: "assistant",
		content,
		api: piNative.api,
		provider: piNative.provider,
		model: piNative.id,
		usage: ZERO,
		stopReason,
		timestamp: 1,
	};
}

const schema = type({ key: "string" });

/** An AgentTool as the coding agent writes them: a class whose instance carries omp's own fields. */
class LocalTool implements AgentTool<typeof schema, undefined> {
	readonly name = "lookup_note";
	readonly label = "LOCAL_TOOL_label";
	readonly loadMode = "essential" as const;
	readonly summary = "LOCAL_TOOL_summary";
	readonly lenientArgValidation = true;
	readonly description = "Look up a note by key";
	readonly parameters = schema;
	readonly executed: unknown[] = [];
	constructor(private readonly session: { cwd: string }) {}
	/** A wire field the class answers from its prototype, as the edit tool answers its grammar. */
	get customWireName(): string {
		return "lookup_note_wire";
	}
	async execute(_id: string, params: { key: string }) {
		this.executed.push(params);
		return { content: [{ type: "text" as const, text: `note text in ${this.session.cwd.length}` }] };
	}
}

/** The tool declarations a POST body's context holds under `key`; none when it holds no list there. */
function postedTools(body: string, key: "tools" | "inactiveTools" = "tools"): Record<string, unknown>[] {
	const parsed: unknown = JSON.parse(body);
	if (typeof parsed !== "object" || parsed === null || !("context" in parsed)) return [];
	const context: unknown = parsed.context;
	if (typeof context !== "object" || context === null) return [];
	const list: unknown = Reflect.get(context, key);
	return Array.isArray(list) ? list : [];
}

function keysOutsideWire(tools: readonly Record<string, unknown>[]): string[] {
	return tools.flatMap(tool =>
		Object.keys(tool)
			.filter(key => !WIRE_TOOL_FIELDS.has(key))
			.map(key => `${String(tool.name)}.${key}`),
	);
}

it("normalizeTools builds each spec from the wire fields, a prototype's among them, and nothing else", () => {
	const tool = new LocalTool({ cwd: "/LOCAL_TOOL_session_cwd" });
	const specs = (normalizeTools([tool], { injectIntent: false }) ?? []) as unknown as Record<string, unknown>[];
	expect(specs.map(spec => spec.name)).toEqual(["lookup_note"]);
	expect({ keysOutsideWire: keysOutsideWire(specs), customWireName: specs[0]?.customWireName }).toEqual({
		keysOutsideWire: [],
		customWireName: "lookup_note_wire",
	});
	expect(JSON.stringify(specs).match(/LOCAL_TOOL_\w+/g) ?? []).toEqual([]);
});

it("a real agent loop's pi-native POST carries no AgentTool field outside the wire fields", async () => {
	const call: ToolCall = {
		type: "toolCall",
		id: "call_boundary_tools",
		name: "lookup_note",
		arguments: { key: "alpha" },
	};
	const posted: string[] = [];
	const fetch: FetchImpl = async (_target, init) => {
		if (typeof init?.body !== "string") throw new Error("Expected a JSON POST body");
		posted.push(init.body);
		const message =
			posted.length === 1 ? reply([call], "toolUse") : reply([{ type: "text", text: "done after tool" }], "stop");
		const events = [
			{ type: "start", partial: { ...message, content: [] } },
			...(message.content[0]?.type === "toolCall"
				? [
						{ type: "toolcall_start", contentIndex: 0, partial: message },
						{ type: "toolcall_end", contentIndex: 0, toolCall: call, partial: message },
					]
				: []),
			{ type: "done", reason: message.stopReason === "toolUse" ? "toolUse" : "stop", message },
		];
		const body = events.map(event => `data: ${JSON.stringify(event)}\n\n`).join("");
		return new Response(`${body}data: [DONE]\n\n`, { headers: { "content-type": "text/event-stream" } });
	};
	const tool = new LocalTool({ cwd: "/LOCAL_TOOL_session_cwd" });
	const context: AgentContext = { systemPrompt: ["Test"], messages: [], tools: [tool] };
	const config: AgentLoopConfig = {
		model: piNative,
		convertToLlm: (messages: AgentMessage[]) => messages as Message[],
		intentTracing: true,
	};
	const user: AgentMessage = { role: "user", content: "Look up alpha.", timestamp: 0 };
	await withNativeDialectEnv(async () => {
		const stream = agentLoop([user], context, config, undefined, (requested, sent, options) =>
			streamSimple(requested, sent, { ...options, apiKey: "test-key", fetch }),
		);
		for await (const _event of stream) {
			// drain
		}
		return stream.result();
	});
	// Control: the tool ran, and the first POST carried it.
	expect(tool.executed).toEqual([{ key: "alpha" }]);
	expect(posted.length).toBeGreaterThanOrEqual(1);
	const tools = postedTools(posted[0]!);
	expect(tools.map(entry => entry.name)).toEqual(["lookup_note"]);
	// The row: only the wire fields, and no value omp keeps for itself.
	expect({
		keysOutsideWire: keysOutsideWire(tools),
		localValues: [...new Set(posted[0]!.match(/LOCAL_TOOL_\w+/g) ?? [])].sort(),
	}).toEqual({ keysOutsideWire: [], localValues: [] });
});

it("streamProxy's POST carries no tool field outside the wire fields", async () => {
	const { model } = createMockModel();
	const bodies: string[] = [];
	const fetch: FetchImpl = async (_target, init) => {
		if (typeof init?.body !== "string") throw new Error("expected a JSON POST body");
		bodies.push(init.body);
		const events = [
			{ type: "start" },
			{ type: "done", reason: "stop", usage: ZERO, content: [{ type: "text", text: "Proxy reply" }] },
		];
		return new Response(events.map(event => `data: ${JSON.stringify(event)}\n\n`).join(""), { status: 200 });
	};
	const tool = Object.assign(
		{ name: "lookup_note", description: "Look up a note by key", parameters: schema },
		{ label: "LOCAL_TOOL_label", loadMode: "essential", hidden: false, lenientArgValidation: true },
	);
	const context: Context = {
		systemPrompt: ["System prompt visible"],
		messages: [{ role: "user", content: "Question visible", timestamp: 1 }],
		tools: [tool],
		inactiveTools: [{ ...tool, name: "withdrawn_note" }],
	};
	await streamProxy(model, context, {
		authToken: "not-a-secret",
		proxyUrl: "http://boundary-proxy.test",
		fetch,
	}).result();
	expect(bodies).toHaveLength(1);
	const tools = postedTools(bodies[0]!);
	const inactive = postedTools(bodies[0]!, "inactiveTools");
	// Control: the POST carried both declarations.
	expect([tools.map(entry => entry.name), inactive.map(entry => entry.name)]).toEqual([
		["lookup_note"],
		["withdrawn_note"],
	]);
	expect({
		keysOutsideWire: keysOutsideWire([...tools, ...inactive]),
		localValues: [...new Set(bodies[0]!.match(/LOCAL_TOOL_\w+/g) ?? [])].sort(),
	}).toEqual({ keysOutsideWire: [], localValues: [] });
});

const wireTool = { name: "lookup_note", description: "Fixture description", parameters: schema };
const localTool: AgentTool<typeof schema, undefined> = {
	...wireTool,
	label: "fixture local UI label",
	lenientArgValidation: true,
	async execute() {
		return { content: [{ type: "text", text: "fixture result" }] };
	},
};
const plainReply = reply([{ type: "text", text: "fixture reply" }], "stop");
for (const transport of ["pi-native", "streamProxy"] as const) {
	for (const normalized of [false, true]) {
		it(`${transport} sends only the wire fields of ${normalized ? "a normalized AgentTool" : "a plain Tool (control)"}`, async () => {
			const posts: string[] = [];
			const url = "http://tool-declaration.test";
			const model = { ...piNative, baseUrl: url };
			const fetch: FetchImpl = async (target, init) => {
				expect(String(target)).toBe(`${url}${transport === "pi-native" ? "/v1/pi/stream" : "/api/stream"}`);
				if (typeof init?.body !== "string") throw new Error("Expected JSON POST body");
				posts.push(init.body);
				const done = {
					type: "done",
					reason: "stop",
					message: plainReply,
					usage: plainReply.usage,
					content: plainReply.content,
				};
				return new Response(`data: ${JSON.stringify(done)}\n\n`, {
					headers: { "content-type": "text/event-stream" },
				});
			};
			const context: Context = {
				messages: [{ role: "user", content: "fixture question", timestamp: 1 }],
				tools: normalized ? normalizeTools([localTool], { injectIntent: false }) : [wireTool],
			};
			const stream =
				transport === "pi-native"
					? streamSimple(model, context, { apiKey: "fake", fetch })
					: streamProxy(model, context, { authToken: "fake", proxyUrl: url, fetch });
			expect((await stream.result()).stopReason).toBe("stop");
			expect(posts).toHaveLength(1);
			const tools = postedTools(posts[0]!);
			expect(tools.map(tool => [tool.name, tool.description])).toEqual([[wireTool.name, wireTool.description]]);
			expect({ label: tools[0]!.label, lenientArgValidation: tools[0]!.lenientArgValidation }).toEqual({
				label: undefined,
				lenientArgValidation: undefined,
			});
		});
	}
}
