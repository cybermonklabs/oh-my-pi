/**
 * A local model provider for the harness's starts: an OpenAI-compatible chat
 * completions server (`api: openai-completions`, configured through a custom
 * provider in the harness HOME's `models.yml`).
 *
 * The parent's first request (its user message carries {@link PARENT_MARK})
 * is answered with one call of the `task` tool, so exactly one subagent runs;
 * the subagent's requests (its assignment carries {@link CHILD_MARK}) are
 * answered with a `yield` call when it has that tool, then with "done"; every
 * other request, the parent's turn after the tool result included, gets
 * "done". The tool arguments are built from the JSON schema the request
 * declares, so the same server works for builds whose `task` schema differs.
 */
import * as fs from "node:fs";
import * as path from "node:path";

export const PARENT_MARK = "HARNESS-PARENT-TURN";
export const CHILD_MARK = "HARNESS-CHILD-TASK";
export const MOCK_PROVIDER = "harness";
export const MOCK_MODEL = "harness-model";

/** The prompt the driver sends over RPC. */
export const PARENT_PROMPT = `${PARENT_MARK}: run one subagent with the task tool, then answer done.`;

interface ChatMessage {
	role?: string;
	content?: unknown;
	tool_calls?: unknown[];
}

interface ChatTool {
	type?: string;
	function?: { name?: string; parameters?: JsonSchema };
}

interface JsonSchema {
	type?: string | string[];
	properties?: Record<string, JsonSchema>;
	required?: string[];
	items?: JsonSchema;
	enum?: unknown[];
	const?: unknown;
	default?: unknown;
	anyOf?: JsonSchema[];
	oneOf?: JsonSchema[];
	allOf?: JsonSchema[];
}

/** What one request asked and how the server answered it. */
export interface MockRequestRecord {
	role: "parent" | "child" | "other";
	answer: "task" | "yield" | "text";
	tools: number;
	messages: number;
}

export interface MockProvider {
	readonly port: number;
	readonly requests: MockRequestRecord[];
	stop(): void;
}

function messageText(content: unknown): string {
	if (typeof content === "string") return content;
	if (!Array.isArray(content)) return "";
	return content
		.map(part => (typeof part === "object" && part !== null && "text" in part ? String(part.text) : ""))
		.join("");
}

/** A value that satisfies `schema`, with `hints` naming the strings to put in properties by name. */
function sampleFor(schema: JsonSchema | undefined, name: string, hints: Record<string, unknown>): unknown {
	if (name in hints) return hints[name];
	if (!schema) return "done";
	if (schema.const !== undefined) return schema.const;
	if (schema.enum && schema.enum.length > 0) return schema.enum[0];
	const variant = schema.anyOf?.[0] ?? schema.oneOf?.[0] ?? schema.allOf?.[0];
	if (variant) return sampleFor(variant, name, hints);
	const type = Array.isArray(schema.type) ? (schema.type.find(t => t !== "null") ?? schema.type[0]) : schema.type;
	switch (type) {
		case "object": {
			const out: Record<string, unknown> = {};
			const properties = schema.properties ?? {};
			for (const key of schema.required ?? []) out[key] = sampleFor(properties[key], key, hints);
			for (const key of Object.keys(hints)) if (key in properties && !(key in out)) out[key] = hints[key];
			return out;
		}
		case "array":
			return [sampleFor(schema.items, `${name}[]`, hints)];
		case "boolean":
			return false;
		case "integer":
		case "number":
			return 1;
		case "null":
			return null;
		default:
			return schema.default ?? "done";
	}
}

/** Arguments for one call of `tool` that runs a single subagent with {@link CHILD_MARK} as its assignment. */
function taskArguments(tool: ChatTool): Record<string, unknown> {
	const assignment = `${CHILD_MARK}: answer done and stop.`;
	const hints = {
		agent: "task",
		task: assignment,
		assignment,
		solutionSpace: "Answer done.",
		context: "Harness measurement turn.",
		name: "HarnessChild",
		description: "harness subagent",
	};
	return sampleFor(tool.function?.parameters ?? { type: "object" }, "", hints) as Record<string, unknown>;
}

/** One chat completion that calls `tool`, or answers "done" without one, streamed when `stream` is set. */
function answer(tool: { name: string; args: Record<string, unknown> } | undefined, stream: boolean): Response {
	const base = { id: `chatcmpl-harness-${Date.now()}`, created: Math.floor(Date.now() / 1000), model: MOCK_MODEL };
	const usage = { prompt_tokens: 10, completion_tokens: 5, total_tokens: 15 };
	const finish = tool ? "tool_calls" : "stop";
	const call = tool && {
		id: `call_${Math.random().toString(16).slice(2, 10)}`,
		type: "function",
		function: { name: tool.name, arguments: JSON.stringify(tool.args) },
	};
	const message = call
		? { role: "assistant", content: null, tool_calls: [call] }
		: { role: "assistant", content: "done" };
	if (!stream) {
		return Response.json({
			...base,
			object: "chat.completion",
			choices: [{ index: 0, message, finish_reason: finish }],
			usage,
		});
	}
	const chunk = { ...base, object: "chat.completion.chunk" };
	const delta = call ? { ...message, tool_calls: [{ index: 0, ...call }] } : message;
	const events = [
		{ ...chunk, choices: [{ index: 0, delta, finish_reason: null }] },
		{ ...chunk, choices: [{ index: 0, delta: {}, finish_reason: finish }] },
		{ ...chunk, choices: [], usage },
	];
	const body = `${events.map(event => `data: ${JSON.stringify(event)}\n\n`).join("")}data: [DONE]\n\n`;
	return new Response(body, { headers: { "content-type": "text/event-stream" } });
}

/**
 * Start the server on 127.0.0.1 with a port the system picks. `onChatRequest`
 * hears each chat-completions request as it arrives, before its body is read,
 * with its index (0 for the first): the start driver marks the turn there.
 */
export function startMockProvider(options: { onChatRequest?: (index: number) => void } = {}): MockProvider {
	const requests: MockRequestRecord[] = [];
	let chatRequests = 0;
	const server = Bun.serve({
		hostname: "127.0.0.1",
		port: 0,
		async fetch(request) {
			const url = new URL(request.url);
			if (url.pathname.endsWith("/models")) {
				return Response.json({
					object: "list",
					data: [{ id: MOCK_MODEL, object: "model", owned_by: MOCK_PROVIDER }],
				});
			}
			if (!url.pathname.endsWith("/chat/completions")) return new Response("not found", { status: 404 });
			options.onChatRequest?.(chatRequests++);
			const body = (await request.json()) as { messages?: ChatMessage[]; tools?: ChatTool[]; stream?: boolean };
			const messages = body.messages ?? [];
			const tools = body.tools ?? [];
			// A resumed session carries its earlier turns: only what follows the latest marked user message counts.
			const markedAt = (mark: string) =>
				messages.findLastIndex(message => message.role === "user" && messageText(message.content).includes(mark));
			const parentAt = markedAt(PARENT_MARK);
			const childAt = markedAt(CHILD_MARK);
			const role = childAt > parentAt ? "child" : parentAt >= 0 ? "parent" : "other";
			const since = role === "child" ? childAt : parentAt;
			const toolResults = messages.slice(since + 1).filter(message => message.role === "tool").length;
			// The parent calls `task` once; the subagent calls `yield` once when it has that tool.
			const toolName =
				toolResults > 0 ? undefined : role === "parent" ? "task" : role === "child" ? "yield" : undefined;
			const tool = toolName ? tools.find(candidate => candidate.function?.name === toolName) : undefined;
			const reply = tool && {
				name: toolName as string,
				args:
					toolName === "task"
						? taskArguments(tool)
						: (sampleFor(tool.function?.parameters ?? { type: "object" }, "", { result: "done" }) as Record<
								string,
								unknown
							>),
			};
			requests.push({
				role,
				answer: reply ? (reply.name === "task" ? "task" : "yield") : "text",
				tools: tools.length,
				messages: messages.length,
			});
			return answer(reply, body.stream === true);
		},
	});
	return {
		port: server.port ?? 0,
		requests,
		stop: () => server.stop(true),
	};
}

/** Write the `models.yml` that points the harness provider at `port`, under `agentDir`. */
export function writeModelsYml(agentDir: string, port: number): void {
	fs.mkdirSync(agentDir, { recursive: true });
	fs.writeFileSync(
		path.join(agentDir, "models.yml"),
		[
			"providers:",
			`  ${MOCK_PROVIDER}:`,
			`    baseUrl: http://127.0.0.1:${port}/v1`,
			"    auth: none",
			"    api: openai-completions",
			"    models:",
			`      - id: ${MOCK_MODEL}`,
			"        name: Harness Model",
			"        reasoning: false",
			"",
		].join("\n"),
	);
}
