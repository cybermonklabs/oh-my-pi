/**
 * `streamProxy`, the Agent's documented stream function behind a proxy server, POSTs the context to
 * `<proxyUrl>/api/stream` without passing through `stream` or `streamSimple`. These rows read that POST: it carries the
 * conversation, and no local message field and no key outside the provider allowlist. The proxy server is another
 * process with credentials of its own, so this process's credential row ids stay out too.
 */
import { describe, expect, it } from "bun:test";
import { Agent } from "@oh-my-pi/pi-agent-core";
import { type ProxyAssistantMessageEvent, streamProxy } from "@oh-my-pi/pi-agent-core/proxy";
import {
	type AssistantMessage,
	type Context,
	type FetchImpl,
	type Message,
	type ToolResultMessage,
	toProviderContext,
	type UserMessage,
} from "@oh-my-pi/pi-ai";
import { createMockModel } from "@oh-my-pi/pi-ai/providers/mock";

const PROXY_URL = "http://proxy-boundary.test";
const { model } = createMockModel();
const UUID = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i;

/** The allowlist per role, copied from the contract (not computed from the source list the boundary uses). */
const CONTRACT_FIELDS = {
	user: ["role", "content", "timestamp", "attribution", "synthetic", "historyRewriteAt", "providerPayload"],
	developer: [
		"role",
		"content",
		"timestamp",
		"promptChange",
		"additionalTools",
		"attribution",
		"synthetic",
		"providerPayload",
	],
	assistant: [
		"role",
		"content",
		"api",
		"provider",
		"model",
		"usage",
		"stopReason",
		"timestamp",
		"responseId",
		"upstreamModel",
		"requestControls",
		"providerPayload",
		"responsesReasoningEpoch",
	],
	toolResult: [
		"role",
		"toolCallId",
		"toolName",
		"content",
		"isError",
		"timestamp",
		"attribution",
		"prunedAt",
		"providerMetadata",
	],
} as const;
type Role = keyof typeof CONTRACT_FIELDS;

/** Every field the contract names as local: no provider and no proxy server gets any of them. */
const LOCAL_FIELDS = [
	"turnId",
	"heldByModelCallGuard",
	"completedAt",
	"tag",
	"liveSteered",
	"parentIrc",
	"steering",
	"errorDisplayMessage",
	"errorMessage",
	"promptCacheModelKey",
	"requestCapture",
	"contextSnapshot",
	"retryRecovery",
	"continued",
	"serviceTier",
	"stopDetails",
	"upstreamProvider",
	"disabledFeatures",
	"inputTransformations",
	"fallbackCreditHandle",
	"duration",
	"ttft",
	"useless",
	"userInitiated",
	"runId",
	"outsideRuns",
	"servingRouteKey",
] as const;

const CREDENTIAL_ID = 987654321;
const DETAILS_VALUE = "DETAILS_VALUE_ui";

const ZERO_USAGE: AssistantMessage["usage"] = {
	input: 0,
	output: 0,
	cacheRead: 0,
	cacheWrite: 0,
	totalTokens: 0,
	cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
};

function localValue(field: string): string {
	return `LOCAL_VALUE_${field}`;
}

/** `message` with every local field (each with a value no request may carry), one key no list names, and `extra`. */
function withLocalFields<M extends Message>(message: M, extra: Record<string, unknown> = {}): M {
	const fields: Record<string, unknown> = { unknownLocalKey: localValue("unknownKey") };
	for (const field of LOCAL_FIELDS) fields[field] = localValue(field);
	return Object.assign({ ...message }, fields, extra);
}

function assistantTurn(text: string, timestamp: number): AssistantMessage {
	return {
		role: "assistant",
		content: [{ type: "text", text }],
		api: model.api,
		provider: model.provider,
		model: model.id,
		usage: ZERO_USAGE,
		stopReason: "stop",
		timestamp,
	};
}

/** The texts the conversation below carries: a POST without one of them did not send the conversation. */
const VISIBLE_TEXTS = [
	"System prompt visible",
	"First question visible",
	"Earlier answer visible",
	"Result text visible",
	"Next question visible",
] as const;

/** A replayed conversation with a tool call and its result. Every message has every local field; the assistant turn
 * also has a credential row id, and the tool result non-synthetic details. */
function localContext(): Context {
	const first: UserMessage = { role: "user", content: "First question visible", timestamp: 1 };
	const call: AssistantMessage = {
		...assistantTurn("Earlier answer visible", 2),
		content: [
			{ type: "text", text: "Earlier answer visible" },
			{ type: "toolCall", id: "call_proxy_1", name: "lookup_note", arguments: { key: "alpha" } },
		],
		stopReason: "toolUse",
	};
	const result: ToolResultMessage = {
		role: "toolResult",
		toolCallId: "call_proxy_1",
		toolName: "lookup_note",
		content: [{ type: "text", text: "Result text visible" }],
		isError: false,
		timestamp: 3,
	};
	const next: UserMessage = { role: "user", content: "Next question visible", timestamp: 4 };
	return {
		systemPrompt: ["System prompt visible"],
		messages: [
			withLocalFields(first),
			withLocalFields(call, { credentialId: CREDENTIAL_ID }),
			withLocalFields(result, { details: { ui: DETAILS_VALUE } }),
			withLocalFields(next),
		],
	};
}

/** The local values in `text`; the credential row id counts as one. */
function localLeaks(text: string): string[] {
	const leaks = new Set(text.match(/(?:LOCAL_VALUE|DETAILS_VALUE)_\w+/g) ?? []);
	if (text.includes(String(CREDENTIAL_ID))) leaks.add("credentialId");
	return [...leaks].sort();
}

/** Keys of the posted messages that their role's allowlist does not name, as `index:role.key`. */
function disallowedKeys(messages: readonly Record<string, unknown>[]): string[] {
	return messages.flatMap((message, index) => {
		const role = String(message.role);
		const allowed = new Set<string>(role in CONTRACT_FIELDS ? CONTRACT_FIELDS[role as Role] : []);
		return Object.keys(message)
			.filter(key => !allowed.has(key))
			.map(key => `${index}:${role}.${key}`);
	});
}

/** A proxy server stand-in: it records each POST body and answers with one text reply that counts the requests. */
function proxyServer() {
	const bodies: string[] = [];
	const fetch: FetchImpl = async (target, init) => {
		expect(String(target)).toBe(`${PROXY_URL}/api/stream`);
		if (typeof init?.body !== "string") throw new Error("expected a JSON POST body");
		bodies.push(init.body);
		const events: ProxyAssistantMessageEvent[] = [
			{ type: "start" },
			{
				type: "done",
				reason: "stop",
				usage: ZERO_USAGE,
				content: [{ type: "text", text: `Proxy reply ${bodies.length}` }],
			},
		];
		return new Response(events.map(event => `data: ${JSON.stringify(event)}\n\n`).join(""), { status: 200 });
	};
	return { bodies, options: { authToken: "not-a-secret", proxyUrl: PROXY_URL, fetch } };
}

/** The one POST the proxy got: it has every visible text, then no local value and no key outside the allowlist. */
function expectProviderOnlyPost(bodies: readonly string[]): void {
	expect(bodies).toHaveLength(1);
	const body = bodies[0]!;
	expect(VISIBLE_TEXTS.filter(text => !body.includes(text))).toEqual([]);
	expect(localLeaks(body)).toEqual([]);
	const posted = JSON.parse(body) as { context: { messages: Record<string, unknown>[] } };
	expect(disallowedKeys(posted.context.messages)).toEqual([]);
}

describe("streamProxy posts the provider-only shape", () => {
	it("an Agent behind streamProxy replays its earlier answer on the next POST without the answer's turn id", async () => {
		const server = proxyServer();
		const agent = new Agent({
			initialState: { model },
			streamFn: (requested, context, options) => streamProxy(requested, context, { ...options, ...server.options }),
		});

		await agent.prompt("First proxy question");
		await agent.prompt("Second proxy question");

		// Preconditions: two POSTs; the agent loop gave the first answer a turn id; the second POST replays that answer.
		expect(server.bodies).toHaveLength(2);
		const first = agent.state.messages.find(message => message.role === "assistant") as AssistantMessage | undefined;
		expect(first?.turnId).toMatch(UUID);
		const second = server.bodies[1]!;
		expect(second).toContain("Proxy reply 1");
		expect({ turnIdValue: second.includes(String(first?.turnId)), turnIdKey: second.includes('"turnId"') }).toEqual({
			turnIdValue: false,
			turnIdKey: false,
		});
		const posted = JSON.parse(second) as { context: { messages: Record<string, unknown>[] } };
		expect(disallowedKeys(posted.context.messages)).toEqual([]);
	});

	it("streamProxy called with a plain Context posts every role without its local fields", async () => {
		const server = proxyServer();
		const context = localContext();
		// The control: the context the caller holds has the local values.
		expect(localLeaks(JSON.stringify(context))).toContain(localValue("heldByModelCallGuard"));
		await streamProxy(model, context, server.options).result();
		expectProviderOnlyPost(server.bodies);
	});

	it("streamProxy given a context already projected posts no credential row id", async () => {
		const server = proxyServer();
		// The projection keeps the credential id beside each projected turn, never on it.
		const projected = toProviderContext(localContext(), model);
		await streamProxy(model, projected, server.options).result();
		expectProviderOnlyPost(server.bodies);
	});

	it("streamProxy posts each content block and the context with only their allowlisted fields", async () => {
		const server = proxyServer();
		const first: UserMessage = {
			role: "user",
			content: [
				Object.assign(
					{ type: "text" as const, text: "First question visible" },
					{ localBlockKey: localValue("userBlock") },
				),
			],
			timestamp: 1,
		};
		const call: AssistantMessage = {
			...assistantTurn("Earlier answer visible", 2),
			content: [
				Object.assign(
					{ type: "text" as const, text: "Earlier answer visible" },
					{ localBlockKey: localValue("textBlock") },
				),
				{
					type: "toolCall",
					id: "call_proxy_2",
					name: "lookup_note",
					arguments: { key: "alpha" },
					intent: localValue("intent"),
				},
			],
			stopReason: "toolUse",
		};
		const result: ToolResultMessage = {
			role: "toolResult",
			toolCallId: "call_proxy_2",
			toolName: "lookup_note",
			content: [
				Object.assign(
					{ type: "text" as const, text: "Result text visible" },
					{ localBlockKey: localValue("resultBlock") },
				),
			],
			isError: false,
			timestamp: 3,
		};
		const context: Context = Object.assign(
			{
				systemPrompt: ["System prompt visible"],
				messages: [first, call, result, { role: "user" as const, content: "Next question visible", timestamp: 4 }],
			},
			{ localContextKey: localValue("contextKey") },
		);
		// The control: the caller's blocks and context hold the local values.
		expect(localLeaks(JSON.stringify(context))).toEqual(
			["contextKey", "intent", "resultBlock", "textBlock", "userBlock"].map(localValue).sort(),
		);
		await streamProxy(model, context, server.options).result();
		expectProviderOnlyPost(server.bodies);
		const posted = JSON.parse(server.bodies[0]!) as { context: Record<string, unknown> };
		expect(Object.keys(posted.context).sort()).toEqual(["messages", "systemPrompt"]);
		expect(server.bodies[0]).toContain("call_proxy_2");
	});
});
