// The provider boundary: every provider request is built from a provider-only message shape. `toProviderContext`
// builds each message new from its role's allowlist, and the `ProviderContext` type keeps a plain `Context` (whose
// messages may hold local fields) out of every provider entry. The type rows below are read by `check:types`; the
// wire rows send each escape that still compiles through the pi-native client and read the POST body.
import { describe, expect, it } from "bun:test";
import * as path from "node:path";
import { streamSimple, toProviderContext } from "@oh-my-pi/pi-ai";
import { registerCustomApi, unregisterCustomApis } from "@oh-my-pi/pi-ai/api-registry";
import type { streamBedrockAnthropicCompaction } from "@oh-my-pi/pi-ai/providers/anthropic";
import type { streamFactoryDroidGemini } from "@oh-my-pi/pi-ai/providers/factory-droid/gemini";
import { buildTransformedCodexRequestBody } from "@oh-my-pi/pi-ai/providers/openai-codex-responses";
import { streamOpenAICompletions } from "@oh-my-pi/pi-ai/providers/openai-completions";
import { streamOpenAIResponses } from "@oh-my-pi/pi-ai/providers/openai-responses";
import { buildResponsesInput } from "@oh-my-pi/pi-ai/providers/openai-shared";
import { streamPiNative } from "@oh-my-pi/pi-ai/providers/pi-native-client";
import { streamAnthropic } from "@oh-my-pi/pi-ai/providers/register-builtins";
import type {
	Api,
	AssistantMessage,
	Context,
	FetchImpl,
	Message,
	Model,
	ModelSpec,
	ProviderContext,
	ProviderMessage,
	Tool,
	ToolResultMessage,
	Usage,
	UserMessage,
} from "@oh-my-pi/pi-ai/types";
import {
	getLeftOutTurns,
	isPerCallContextMessage,
	isReplyLeftOut,
	kPerCallContextMessage,
	kReplyLeftOut,
	type LeftOutTurnsCarrier,
	markPerCallContextMessage,
	markReplyLeftOut,
	setLeftOutTurns,
} from "@oh-my-pi/pi-ai/utils/block-symbols";
import { AssistantMessageEventStream } from "@oh-my-pi/pi-ai/utils/event-stream";
import { buildModel } from "@oh-my-pi/pi-catalog/build";
import { getBundledModel } from "@oh-my-pi/pi-catalog/models";

// ---- Fixtures ----

/** The allowlist per role, copied from the contract (not computed from the source list it checks). */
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
const ROLES = Object.keys(CONTRACT_FIELDS) as Role[];

/** Every field the contract names as local: no provider gets any of them. */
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
const LEFT_OUT_TURN_TEXT = "LEFT_OUT_TURN_TEXT";
const GATEWAY_URL = "http://provider-boundary-gateway.test";

function localValue(field: string): string {
	return `LOCAL_VALUE_${field}`;
}

/** Every local field with a value no request may carry, and one key no list names. */
function localFields(): Record<string, unknown> {
	const fields: Record<string, unknown> = { unknownLocalKey: localValue("unknownKey") };
	for (const field of LOCAL_FIELDS) fields[field] = localValue(field);
	return fields;
}

const ZERO_USAGE: Usage = {
	input: 0,
	output: 0,
	cacheRead: 0,
	cacheWrite: 0,
	totalTokens: 0,
	cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
};

const anthropicModel = getBundledModel<"anthropic-messages">("anthropic", "claude-sonnet-4-5");
if (!anthropicModel) throw new Error("Missing bundled model anthropic/claude-sonnet-4-5");
/** An in-process model: its provider runs in this process. */
const inProcessModel: Model<"anthropic-messages"> = anthropicModel;
/** The same model sent through an auth gateway over the pi-native transport. */
const piNativeModel: Model<"anthropic-messages"> = {
	...anthropicModel,
	baseUrl: GATEWAY_URL,
	transport: "pi-native" as const,
};
const cursorModel = buildModel({
	id: "composer-1",
	name: "Cursor boundary model",
	api: "cursor-agent",
	provider: "cursor",
	baseUrl: "https://cursor.boundary.test",
	reasoning: false,
	input: ["text"],
	cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
	contextWindow: 200_000,
	maxTokens: 64_000,
} as ModelSpec<"cursor-agent">);

const MODEL_KINDS: readonly { name: string; model: Model<Api> }[] = [
	{ name: "an in-process model", model: inProcessModel },
	{ name: "a pi-native model", model: piNativeModel },
	{ name: "a cursor-agent model", model: cursorModel },
];

/** A failed turn a session rebuild left out, held on a symbol key of the message after which it came. */
function leftOutTurn(): AssistantMessage {
	return {
		role: "assistant",
		content: [{ type: "text", text: LEFT_OUT_TURN_TEXT }],
		api: piNativeModel.api,
		provider: piNativeModel.provider,
		model: piNativeModel.id,
		usage: ZERO_USAGE,
		stopReason: "error",
		timestamp: 1,
		turnId: localValue("leftOutTurnId"),
	};
}

/** `message` with every local field, `extra`, and a left-out turn on its symbol key. */
function withLocalFields<M extends Message>(message: M, extra: Record<string, unknown> = {}): M {
	const local: M = Object.assign({ ...message }, localFields(), extra);
	setLeftOutTurns(local, [leftOutTurn()]);
	return local;
}

/** A message of `role` that has every allowlisted field, every local field, both request-dependent fields, a symbol
 * carrier and an unknown key. */
function fullMessage(role: Role): Message {
	const message: Record<string, unknown> = {
		...localFields(),
		credentialId: CREDENTIAL_ID,
		details: { ui: DETAILS_VALUE },
	};
	for (const field of CONTRACT_FIELDS[role]) {
		if (field === "role") message.role = role;
		else if (field === "content") message.content = [{ type: "text", text: `Visible ${role} content` }];
		else message[field] = `ALLOWED_${role}_${field}`;
	}
	setLeftOutTurns(message, [leftOutTurn()]);
	return message as unknown as Message;
}

/** The keys the projection of a full `role` message for `model` must have, sorted. */
function expectedKeys(role: Role, model: Model<Api>): string[] {
	const keys: string[] = [...CONTRACT_FIELDS[role]];
	if (role === "toolResult" && model.api === "cursor-agent") keys.push("details");
	return keys.sort();
}

function toolResult(details: unknown): ToolResultMessage {
	return {
		role: "toolResult",
		toolCallId: "call_boundary_1",
		toolName: "lookup_note",
		content: [{ type: "text", text: "Result text visible" }],
		isError: false,
		timestamp: 3,
		details,
	};
}

function assistantTurn(text: string, timestamp = 2): AssistantMessage {
	return {
		role: "assistant",
		content: [{ type: "text", text }],
		api: piNativeModel.api,
		provider: piNativeModel.provider,
		model: piNativeModel.id,
		usage: ZERO_USAGE,
		stopReason: "stop",
		timestamp,
	};
}

function user(text: string, timestamp: number): UserMessage {
	return { role: "user", content: text, timestamp };
}

const LOOKUP_TOOL: Tool = {
	name: "lookup_note",
	description: "Look up a note by key",
	parameters: { type: "object", properties: { key: { type: "string" } }, required: ["key"] },
};

/** The texts every wire context carries: a request without one of them did not send the conversation. */
const VISIBLE_TEXTS = [
	"System prompt visible",
	"First question visible",
	"Earlier answer visible",
	"Result text visible",
	"Next question visible",
] as const;

/** A replayed conversation with a system prompt, a tool call and its result; with `local`, every message also has
 * every local field, the credential id, non-synthetic tool details and a symbol-carried left-out turn. */
function wireContext(local = true): Context {
	const mark = <M extends Message>(message: M, extra: Record<string, unknown> = {}): M =>
		local ? withLocalFields(message, extra) : message;
	return {
		systemPrompt: ["System prompt visible"],
		messages: [
			mark(user("First question visible", 1)),
			mark(
				{
					...assistantTurn("Earlier answer visible"),
					content: [
						{ type: "text", text: "Earlier answer visible" },
						{ type: "toolCall", id: "call_boundary_1", name: "lookup_note", arguments: { key: "alpha" } },
					],
					stopReason: "toolUse",
				},
				{ credentialId: CREDENTIAL_ID },
			),
			mark(toolResult(undefined), { details: { ui: DETAILS_VALUE } }),
			mark(user("Next question visible", 4)),
		],
		tools: [LOOKUP_TOOL],
	};
}

/** The local values in `text`, by name; the credential id counts as one (a pi-native POST never carries it). */
function localLeaks(text: string): string[] {
	const leaks = new Set(text.match(/(?:LOCAL_VALUE|DETAILS_VALUE)_\w+/g) ?? []);
	if (text.includes(String(CREDENTIAL_ID))) leaks.add("credentialId");
	if (text.includes(LEFT_OUT_TURN_TEXT)) leaks.add(LEFT_OUT_TURN_TEXT);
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

/** A fake auth gateway: it records each pi-native POST body and answers with one done frame. */
function fakeGateway() {
	const bodies: string[] = [];
	const fetch: FetchImpl = async (target, init) => {
		expect(String(target)).toBe(`${GATEWAY_URL}/v1/pi/stream`);
		if (typeof init?.body !== "string") throw new Error("expected a JSON POST body");
		bodies.push(init.body);
		const frame = JSON.stringify({ type: "done", reason: "stop", message: assistantTurn("Gateway reply", 9) });
		return new Response(`data: ${frame}\n\ndata: [DONE]\n\n`, { headers: { "content-type": "text/event-stream" } });
	};
	return { bodies, options: { apiKey: "test-key", fetch } };
}

/** The one body the gateway got: it has every `visible` text, then no local value and no key outside the lists. */
function expectProviderOnlyPost(bodies: readonly string[], visible: readonly string[] = VISIBLE_TEXTS): void {
	expect(bodies).toHaveLength(1);
	const body = bodies[0]!;
	expect(visible.filter(text => !body.includes(text))).toEqual([]);
	expect(localLeaks(body)).toEqual([]);
	const posted = JSON.parse(body) as { context: { messages: Record<string, unknown>[] } };
	expect(disallowedKeys(posted.context.messages)).toEqual([]);
}

/** A helper typed `Message`: a user message made from a copy of a turn that has local fields. */
function helperMessage(): Message {
	const turn = withLocalFields(assistantTurn("Helper turn"));
	return { ...turn, role: "user", content: "Helper message visible", timestamp: 5 };
}

// ---- Type rows: read by check:types, never run. Each directive marks an escape the types must reject. ----

export function providerContextTypeRows(
	plain: Context,
	stored: Message,
	providerContext: ProviderContext,
	memberResult: ToolResultMessage & { runId: string },
	codexModel: Model<"openai-codex-responses">,
	responsesModel: Model<"openai-responses">,
	completionsModel: Model<"openai-completions">,
	anthropic: Model<"anthropic-messages">,
): unknown[] {
	const turn = providerContext.messages[0]!;
	const extra: { turnId: string } = { turnId: localValue("turnId") };
	const localTurn: AssistantMessage & { turnId: string } = { ...assistantTurn("Typed turn"), ...extra };

	// T1: an object literal is not a ProviderContext.
	// @ts-expect-error T1 object literal as ProviderContext
	const literal: ProviderContext = { messages: [] };

	// T2: a plain Context does not cast to a ProviderContext.
	// @ts-expect-error T2 plain Context cast to ProviderContext
	const cast = plain as ProviderContext;

	// T3: a ProviderContext is not a writable Context.
	// @ts-expect-error T3 ProviderContext assigned to Context
	const widened: Context = providerContext;

	// T4: the provider messages take no pushed Message.
	// @ts-expect-error T4 push of a Message
	providerContext.messages.push(stored);

	// T5: nor a helper's Message narrowed to a UserMessage.
	const fromHelper = helperMessage();
	if (fromHelper.role === "user") {
		// @ts-expect-error T5 push of a helper-built Message narrowed to UserMessage
		providerContext.messages.push(fromHelper);
	}

	// T6: nor a UserMessage-typed value that holds a turn id (no excess-property check on a variable).
	const source = { role: "user" as const, content: "Hidden.", timestamp: 3, turnId: localValue("turnId") };
	const asUser: UserMessage = source;
	// @ts-expect-error T6 push of a UserMessage holding turnId
	providerContext.messages.push(asUser);

	// T7a: a spread of a value typed with a local field does not replace a provider message.
	// @ts-expect-error T7a spread with a typed local field into a provider message slot
	providerContext.messages[0] = { ...turn, ...extra };

	// T7b, a new ProviderContext built from a spread that adds a typed local field
	// (`{ ...providerContext, messages: [{ ...turn, ...extra }] }`), compiles: TypeScript checks no excess property
	// that comes from a spread. It is a limit of the brand, not a type row; the wire row of that name below shows the
	// entry's projection removes the field.

	// T8: a plain Context does not go into the pi-native client.
	// @ts-expect-error T8 plain Context into streamPiNative
	void streamPiNative(anthropic, plain, {});

	// T9: nor into a builtin StreamFunction entry.
	// @ts-expect-error T9 plain Context into streamAnthropic (register-builtins)
	void streamAnthropic(anthropic, plain, {});

	// T10: nor into the Codex request body builder that V2 compaction uses.
	// @ts-expect-error T10 plain Context into buildTransformedCodexRequestBody
	void buildTransformedCodexRequestBody(codexModel, plain, undefined);

	// T11: a registered callback cannot hand its ProviderContext on as a writable Context.
	registerCustomApi("provider-boundary-type-row", (_model, received) => {
		// @ts-expect-error T11 a registered callback's ProviderContext assigned to Context
		const writable: Context = received;
		void writable;
		return new AssistantMessageEventStream();
	});

	// T12 (members): a message holding a run's id is not a ProviderMessage.
	// @ts-expect-error T12 a tool result holding runId assigned to ProviderMessage
	const direct: ProviderMessage = memberResult;

	// Pi-native literals: a context literal with a local field, or with a stored Message.
	// @ts-expect-error PT-neg1 context literal with a turnId into streamPiNative
	void streamPiNative(anthropic, { messages: [{ ...assistantTurn("Typed"), turnId: localValue("turnId") }] });
	// @ts-expect-error PT-neg2 context literal with a Message into streamPiNative
	void streamPiNative(anthropic, { messages: [stored] });

	// PT2: a spread after ordinary structural widening.
	const view: Omit<AssistantMessage, "turnId" | "heldByModelCallGuard"> = localTurn;
	// @ts-expect-error PT2 widened spread into streamPiNative
	void streamPiNative(anthropic, { messages: [user("First", 1), { ...view }, user("Second", 3)] });

	// Members: a run's id or its outside-runs mark in a pi-native context literal.
	const run = { ...assistantTurn("Run turn"), runId: "compile-control" };
	const outside = { ...assistantTurn("Outside turn"), outsideRuns: true };
	// @ts-expect-error MB-run context literal with runId into streamPiNative
	void streamPiNative(anthropic, { messages: [run] });
	// @ts-expect-error MB-outside context literal with outsideRuns into streamPiNative
	void streamPiNative(anthropic, { messages: [outside] });

	// Direct provider entries: their context parameter is a ProviderContext.
	// @ts-expect-error D1 plain Context as streamOpenAICompletions' context
	const completions: Parameters<typeof streamOpenAICompletions>[1] = plain;
	// @ts-expect-error D2 plain Context as streamOpenAIResponses' context
	const responses: Parameters<typeof streamOpenAIResponses>[1] = plain;
	// @ts-expect-error D3 plain Context as the lazy streamAnthropic's context
	const lazyAnthropic: Parameters<typeof streamAnthropic>[1] = plain;
	// @ts-expect-error D4 plain Context as streamBedrockAnthropicCompaction's context
	const bedrockCompaction: Parameters<typeof streamBedrockAnthropicCompaction>[1] = plain;
	// @ts-expect-error D5 plain Context as streamFactoryDroidGemini's context
	const droidGemini: Parameters<typeof streamFactoryDroidGemini>[1] = plain;

	// Converters remote compaction calls, given a context literal holding a turn id.
	// @ts-expect-error L1 context literal with a turnId into buildTransformedCodexRequestBody
	void buildTransformedCodexRequestBody(codexModel, { messages: [localTurn] }, undefined);
	const l2 = buildResponsesInput({
		model: responsesModel,
		// @ts-expect-error L2 context literal with a turnId into buildResponsesInput
		context: { messages: [localTurn] },
		strictResponsesPairing: false,
		supportsImageDetailOriginal: false,
	});
	// @ts-expect-error L4 context literal with a turnId into streamAnthropic
	const l4 = streamAnthropic(anthropic, { messages: [localTurn] }, {});
	// The completions model is held for D1's StreamFunction type only.
	void completionsModel;

	return [
		literal,
		cast,
		widened,
		direct,
		completions,
		responses,
		lazyAnthropic,
		bedrockCompaction,
		droidGemini,
		l2,
		l4,
	];
}

// ---- Rows ----

// The two lists are new with the boundary: each row imports its own, so on a tree without them only that row fails.
describe("the provider allowlist", () => {
	it("PROVIDER_MESSAGE_FIELDS names exactly the contract's fields for each role", async () => {
		const { PROVIDER_MESSAGE_FIELDS } = await import("@oh-my-pi/pi-ai");
		const sorted = (lists: Record<string, readonly string[]>) =>
			Object.fromEntries(Object.entries(lists).map(([role, fields]) => [role, [...fields].sort()]));
		expect(sorted(PROVIDER_MESSAGE_FIELDS)).toEqual(sorted(CONTRACT_FIELDS));
	});

	it("PROVIDER_MESSAGE_MARKS names exactly the per-call context mark and the reply-left-out mark", async () => {
		const { PROVIDER_MESSAGE_MARKS } = await import("@oh-my-pi/pi-ai/provider-context");
		expect(PROVIDER_MESSAGE_MARKS).toHaveLength(2);
		expect(PROVIDER_MESSAGE_MARKS).toContain(kPerCallContextMessage);
		expect(PROVIDER_MESSAGE_MARKS).toContain(kReplyLeftOut);
	});

	it("the package tsconfig that check:types reads includes this test directory", async () => {
		const tsconfig = (await Bun.file(path.join(import.meta.dir, "..", "tsconfig.json")).json()) as {
			include?: string[];
		};
		const manifest = (await Bun.file(path.join(import.meta.dir, "..", "package.json")).json()) as {
			scripts?: Record<string, string>;
		};
		expect(manifest.scripts?.["check:types"]).toContain("tsconfig.json");
		expect(tsconfig.include).toContain("test");
	});
});

describe("toProviderContext builds each message from its role's allowlist", () => {
	for (const role of ROLES) {
		for (const kind of MODEL_KINDS) {
			it(`a ${role} message for ${kind.name} keeps exactly its allowlisted fields and drops the left-out-turn carrier`, () => {
				const source = fullMessage(role);
				// The control: the source has every local field and the symbol-carried turn.
				expect(LOCAL_FIELDS.filter(field => !(field in source))).toEqual([]);
				expect(getLeftOutTurns(source)).toHaveLength(1);

				const [projected] = toProviderContext({ messages: [source] }, kind.model).messages;
				expect(Object.keys(projected!).sort()).toEqual(expectedKeys(role, kind.model));
				expect(Object.getOwnPropertySymbols(projected!)).toEqual([]);
				for (const field of CONTRACT_FIELDS[role]) {
					expect(Reflect.get(projected!, field)).toEqual(Reflect.get(source, field));
				}
			});
		}
	}

	it("an allowlisted field whose value is false or 0 is kept", () => {
		const result = { ...toolResult(undefined), isError: false, timestamp: 0 };
		const [projected] = toProviderContext({ messages: [result] }, inProcessModel).messages;
		expect(Object.keys(projected!).sort()).toEqual(
			["content", "isError", "role", "timestamp", "toolCallId", "toolName"].sort(),
		);
		expect({ isError: Reflect.get(projected!, "isError"), timestamp: projected!.timestamp }).toEqual({
			isError: false,
			timestamp: 0,
		});
	});

	it("the per-call context mark and the reply-left-out mark stay on projected messages, the left-out-turn carrier drops", () => {
		const perCall = user("Per-call context visible", 1);
		markPerCallContextMessage(perCall);
		const beforeLeftOut = assistantTurn("Reply left out after this", 2);
		markReplyLeftOut(beforeLeftOut);
		const carrier = user("Carrier visible", 3);
		setLeftOutTurns(carrier, [leftOutTurn()]);
		// The control: each source message holds its mark or its carrier.
		expect([
			isPerCallContextMessage(perCall),
			isReplyLeftOut(beforeLeftOut),
			getLeftOutTurns(carrier)?.length,
		]).toEqual([true, true, 1]);

		for (const kind of MODEL_KINDS) {
			const once = toProviderContext({ messages: [perCall, beforeLeftOut, carrier] }, kind.model);
			// Builtin providers project again at their entry, so the marks must survive a second projection.
			for (const projected of [once, toProviderContext(once, kind.model)]) {
				const [marked, replied, carried] = projected.messages;
				expect({
					model: kind.name,
					perCall: isPerCallContextMessage(marked),
					replyLeftOut: isReplyLeftOut(replied),
					leftOutTurns: getLeftOutTurns(carried),
					symbols: projected.messages.map(message => Object.getOwnPropertySymbols(message)),
				}).toEqual({
					model: kind.name,
					perCall: true,
					replyLeftOut: true,
					leftOutTurns: undefined,
					symbols: [[kPerCallContextMessage], [kReplyLeftOut], []],
				});
			}
		}
	});
});

describe("the two request-dependent fields", () => {
	it("a tool result's details stay whole for a cursor-agent model", () => {
		const details = { ui: DETAILS_VALUE, nested: { key: "alpha" }, __synthetic: true, executed: false };
		const [projected] = toProviderContext({ messages: [toolResult(details)] }, cursorModel).messages;
		expect(Reflect.get(projected!, "details")).toEqual(details);
	});

	for (const kind of MODEL_KINDS.filter(kind => kind.model.api !== "cursor-agent")) {
		it(`a synthetic tool result keeps only { __synthetic: true, executed } for ${kind.name}`, () => {
			const details = { __synthetic: true, executed: false, ui: DETAILS_VALUE };
			const [projected] = toProviderContext({ messages: [toolResult(details)] }, kind.model).messages;
			expect(Reflect.get(projected!, "details")).toEqual({ __synthetic: true, executed: false });
		});

		it(`a tool result's other details are absent for ${kind.name}`, () => {
			for (const details of [{ ui: DETAILS_VALUE }, { __synthetic: "true", ui: DETAILS_VALUE }, DETAILS_VALUE]) {
				const source = toolResult(details);
				expect("details" in source).toBe(true);
				const [projected] = toProviderContext({ messages: [source] }, kind.model).messages;
				expect({ details, kept: "details" in projected! }).toEqual({ details, kept: false });
			}
		});
	}

	it("an assistant's credentialId stays beside its projected turn for an in-process model, not on it", async () => {
		const boundary: Record<string, unknown> = await import("@oh-my-pi/pi-ai/provider-context");
		const source = { ...assistantTurn("Earlier answer visible"), credentialId: CREDENTIAL_ID };
		const [projected] = toProviderContext({ messages: [source] }, inProcessModel).messages;
		expect(projected!.content).toEqual(source.content);
		expect("credentialId" in projected!).toBe(false);
		const read = boundary.providerTurnCredentialId;
		expect(typeof read).toBe("function");
		if (typeof read !== "function") return;
		const [again] = toProviderContext({ messages: [projected!] }, inProcessModel).messages;
		expect([read(projected), read(again)]).toEqual([CREDENTIAL_ID, CREDENTIAL_ID]);
	});

	it("an assistant's credentialId is absent for a pi-native model", () => {
		const source = { ...assistantTurn("Earlier answer visible"), credentialId: CREDENTIAL_ID };
		const [projected] = toProviderContext({ messages: [source] }, piNativeModel).messages;
		expect(projected!.content).toEqual(source.content);
		expect("credentialId" in projected!).toBe(false);
	});
});

/** Values omp records on content blocks and on the context; none of them may reach a provider. */
const LOCAL_BLOCK_VALUES = [
	"LOCAL_INTENT_VALUE",
	"LOCAL_TEXT_BLOCK",
	"LOCAL_USER_BLOCK",
	"LOCAL_RESULT_BLOCK",
	"LOCAL_IMAGE_BLOCK",
] as const;

/** A tool round whose blocks carry a traced intent and unknown keys beside the visible conversation. */
function blockMessages(): Message[] {
	const answer: AssistantMessage = {
		...assistantTurn("Visible block answer"),
		stopReason: "toolUse",
		content: [
			Object.assign({ type: "text" as const, text: "Visible block answer" }, { localBlockKey: "LOCAL_TEXT_BLOCK" }),
			{
				type: "toolCall",
				id: "call-block-1",
				name: "read",
				arguments: { path: "visible-block.txt" },
				intent: "LOCAL_INTENT_VALUE",
			},
		],
	};
	const result: ToolResultMessage = {
		role: "toolResult",
		toolCallId: "call-block-1",
		toolName: "read",
		content: [
			Object.assign(
				{ type: "text" as const, text: "Visible block result" },
				{ localBlockKey: "LOCAL_RESULT_BLOCK" },
			),
			Object.assign(
				{ type: "image" as const, data: "aGVsbG8=", mimeType: "image/png" },
				{ localBlockKey: "LOCAL_IMAGE_BLOCK" },
			),
		],
		isError: false,
		timestamp: 3,
	};
	const question: UserMessage = {
		role: "user",
		content: [
			Object.assign(
				{ type: "text" as const, text: "Visible block question" },
				{ localBlockKey: "LOCAL_USER_BLOCK" },
			),
		],
		timestamp: 1,
	};
	return [question, answer, result];
}

const BLOCK_VISIBLE = ["Visible block question", "Visible block answer", "visible-block.txt", "Visible block result"];

describe("content blocks and the context are built new from their allowlists", () => {
	it("each content block keeps only its type's allowlisted fields", () => {
		const projected = toProviderContext({ messages: blockMessages() }, inProcessModel);
		const text = JSON.stringify(projected.messages);
		expect(BLOCK_VISIBLE.filter(visible => !text.includes(visible))).toEqual([]);
		expect(LOCAL_BLOCK_VALUES.filter(value => text.includes(value))).toEqual([]);
	});

	it("a tool call's traced intent and an unknown block key reach no pi-native POST", async () => {
		const { bodies, options } = fakeGateway();
		const context: Context = { messages: blockMessages() };
		// The control: the caller's blocks hold the local values.
		expect(LOCAL_BLOCK_VALUES.filter(value => !JSON.stringify(context).includes(value))).toEqual([]);
		await streamSimple(piNativeModel, context, options).result();
		const posted = bodies.join("\n");
		expect(BLOCK_VISIBLE.filter(visible => !posted.includes(visible))).toEqual([]);
		expect(LOCAL_BLOCK_VALUES.filter(value => posted.includes(value))).toEqual([]);
	});

	it("a context key outside the allowlist reaches no pi-native POST", async () => {
		const { bodies, options } = fakeGateway();
		const context = Object.assign({ messages: blockMessages() }, { localContextKey: "LOCAL_CONTEXT_VALUE" });
		await streamPiNative(piNativeModel, toProviderContext(context, piNativeModel), options).result();
		const posted = bodies.join("\n");
		expect(BLOCK_VISIBLE.filter(visible => !posted.includes(visible))).toEqual([]);
		expect(posted.includes("LOCAL_CONTEXT_VALUE")).toBe(false);
	});

	it("a direct streamPiNative call to a model without a transport posts no credential id", async () => {
		const { bodies, options } = fakeGateway();
		const model: Model<"anthropic-messages"> = { ...piNativeModel, transport: undefined };
		const turn = { ...assistantTurn("Earlier answer visible"), credentialId: CREDENTIAL_ID };
		const messages: Message[] = [user("Visible question", 1), turn, user("Visible follow-up", 3)];
		await streamPiNative(model, toProviderContext({ messages }, model), options).result();
		const posted = bodies.join("\n");
		expect(posted.includes("Earlier answer visible")).toBe(true);
		expect([posted.includes("credentialId"), posted.includes(String(CREDENTIAL_ID))]).toEqual([false, false]);
	});

	it("a registered custom api gets no credential id; the projection keeps it beside the turn", async () => {
		// A dynamic import, so the file still loads at a commit without this export and the row reads red, not the file.
		const boundary: Record<string, unknown> = await import("@oh-my-pi/pi-ai/provider-context");
		const { bodies, options } = fakeGateway();
		const api = "provider-boundary-custom-credential";
		const seen: string[] = [];
		const beside: unknown[] = [];
		registerCustomApi(
			api,
			(_model, received) => {
				seen.push(JSON.stringify(received));
				const read = boundary.providerTurnCredentialId;
				if (typeof read === "function") beside.push(read(received.messages[1]));
				return streamPiNative(piNativeModel, received, options);
			},
			api,
		);
		try {
			const customModel: Model<Api> = { ...inProcessModel, api, transport: undefined };
			const turn = { ...assistantTurn("Earlier answer visible"), credentialId: CREDENTIAL_ID };
			const messages: Message[] = [user("Visible question", 1), turn, user("Visible follow-up", 3)];
			await streamSimple(customModel, { messages }, options).result();
			expect(seen).toHaveLength(1);
			const json = seen[0]!;
			expect(json.includes("Earlier answer visible")).toBe(true);
			expect([json.includes("credentialId"), json.includes(String(CREDENTIAL_ID))]).toEqual([false, false]);
			expect(bodies.join("\n").includes(String(CREDENTIAL_ID))).toBe(false);
			expect(beside).toEqual([CREDENTIAL_ID]);
		} finally {
			unregisterCustomApis(api);
		}
	});
});

describe("toProviderContext leaves the caller's context alone", () => {
	for (const kind of MODEL_KINDS) {
		it(`projecting a projected context for ${kind.name} gives the same fields in new objects`, () => {
			const once = toProviderContext(wireContext(), kind.model);
			const twice = toProviderContext(once, kind.model);
			expect(twice).toEqual(once);
			expect(twice).not.toBe(once);
			expect(twice.messages).not.toBe(once.messages);
			expect(twice.messages.filter((message, index) => message === once.messages[index])).toEqual([]);
			expect(twice.messages.map(message => Object.keys(message).sort())).toEqual(
				once.messages.map(message => Object.keys(message).sort()),
			);
		});
	}

	it("the caller's array and messages keep every field, the symbol carrier included, and content is copied", () => {
		const caller = wireContext();
		const array = caller.messages;
		const objects = [...caller.messages];
		const keysBefore = caller.messages.map(message => Reflect.ownKeys(message).map(String));

		const projected = toProviderContext(caller, inProcessModel);

		expect(caller.messages).toBe(array);
		expect(caller.messages.filter((message, index) => message !== objects[index])).toEqual([]);
		expect(caller.messages.map(message => Reflect.ownKeys(message).map(String))).toEqual(keysBefore);
		expect(caller.messages.map(message => getLeftOutTurns(message)?.length)).toEqual([1, 1, 1, 1]);
		expect(projected.messages).not.toBe(caller.messages);
		expect(projected.messages.filter((message, index) => message === caller.messages[index])).toEqual([]);
		expect(projected.messages.map(message => message.content)).toEqual(
			caller.messages.map(message => message.content),
		);
		const sharedBlocks = projected.messages.flatMap((message, index) => {
			const before = caller.messages[index]!.content;
			if (!Array.isArray(message.content) || !Array.isArray(before)) return [];
			return message.content.filter((block, at) => block === before[at]);
		});
		expect(sharedBlocks).toEqual([]);
	});

	it("a message the caller appends after the projection is not in the projected context", () => {
		const caller = wireContext();
		const projected = toProviderContext(caller, inProcessModel);
		caller.messages.push(user("Appended later", 5));
		expect(caller.messages).toHaveLength(5);
		expect(projected.messages).toHaveLength(4);
	});
});

describe("the pi-native POST carries no local field", () => {
	it("control: a context from toProviderContext sends the conversation and no local value", async () => {
		const { bodies, options } = fakeGateway();
		const local = wireContext();
		// The control: the context the caller holds has the local values.
		expect(localLeaks(JSON.stringify(local))).toContain(localValue("turnId"));
		await streamPiNative(piNativeModel, toProviderContext(local, piNativeModel), options).result();
		expectProviderOnlyPost(bodies);
	});

	it("Object.assign of local fields onto a projected message does not reach the POST", async () => {
		const { bodies, options } = fakeGateway();
		const projected = toProviderContext(wireContext(false), piNativeModel);
		for (const message of projected.messages) {
			Object.assign(message, localFields(), { credentialId: CREDENTIAL_ID });
			setLeftOutTurns(message as LeftOutTurnsCarrier, [leftOutTurn()]);
		}
		expect(Reflect.get(projected.messages[1]!, "turnId")).toBe(localValue("turnId"));
		await streamPiNative(piNativeModel, projected, options).result();
		expectProviderOnlyPost(bodies);
	});

	it("a plain Context cast through unknown to ProviderContext does not reach the POST", async () => {
		const { bodies, options } = fakeGateway();
		await streamPiNative(piNativeModel, wireContext() as unknown as ProviderContext, options).result();
		expectProviderOnlyPost(bodies);
	});

	it("a plain Context cast directly to ProviderContext (type row T2) does not reach the POST", async () => {
		const { bodies, options } = fakeGateway();
		const plain = wireContext();
		// @ts-expect-error T2 again: forced here to reach the wire
		const cast: ProviderContext = plain as ProviderContext;
		await streamPiNative(piNativeModel, cast, options).result();
		expectProviderOnlyPost(bodies);
	});

	it("a helper's Message narrowed to UserMessage and pushed (type row T5) does not reach the POST", async () => {
		const { bodies, options } = fakeGateway();
		const projected = toProviderContext(wireContext(false), piNativeModel);
		const fromHelper = helperMessage();
		if (fromHelper.role !== "user") throw new Error("setup: expected a user message");
		// @ts-expect-error T5 again: forced here to reach the wire
		projected.messages.push(fromHelper);
		await streamPiNative(piNativeModel, projected, options).result();
		expectProviderOnlyPost(bodies, [...VISIBLE_TEXTS, "Helper message visible"]);
	});

	it("a UserMessage holding turnId and pushed (type row T6) does not reach the POST", async () => {
		const { bodies, options } = fakeGateway();
		const projected = toProviderContext(wireContext(false), piNativeModel);
		const source = { ...user("Pushed user visible", 5), ...localFields() };
		const asUser: UserMessage = source;
		// @ts-expect-error T6 again: forced here to reach the wire
		projected.messages.push(asUser);
		await streamPiNative(piNativeModel, projected, options).result();
		expectProviderOnlyPost(bodies, [...VISIBLE_TEXTS, "Pushed user visible"]);
	});

	it("a Context alias of a projected context that appends a local Message (type row T3) does not reach the POST", async () => {
		const { bodies, options } = fakeGateway();
		const projected = toProviderContext(wireContext(false), piNativeModel);
		// @ts-expect-error T3 again: forced here to reach the wire
		const writable: Context = projected;
		writable.messages.push(withLocalFields(user("Alias message visible", 5)));
		await streamPiNative(piNativeModel, projected, options).result();
		expectProviderOnlyPost(bodies, [...VISIBLE_TEXTS, "Alias message visible"]);
	});

	it("a widened spread in a context literal (type row PT2) does not reach the POST", async () => {
		const { bodies, options } = fakeGateway();
		const local = withLocalFields(assistantTurn("Earlier answer visible"));
		const view: Omit<AssistantMessage, "turnId" | "heldByModelCallGuard"> = local;
		const first = user("First question visible", 1);
		const next = user("Next question visible", 3);
		// @ts-expect-error PT2 again: forced here to reach the wire
		const events = streamPiNative(piNativeModel, { messages: [first, { ...view }, next] }, options);
		await events.result();
		expectProviderOnlyPost(bodies, ["First question visible", "Earlier answer visible", "Next question visible"]);
	});

	it("a new ProviderContext spread with a typed local field (T7b, which compiles) does not reach the POST", async () => {
		const { bodies, options } = fakeGateway();
		const projected = toProviderContext(wireContext(false), piNativeModel);
		const turn = projected.messages[1]!;
		// Typed with one local field, as in T7b; at run time it holds every local field.
		const extra = localFields() as { turnId: string };
		const respread: ProviderContext = {
			...projected,
			messages: [...projected.messages, { ...turn, ...extra }],
		};
		expect(localLeaks(JSON.stringify(respread.messages))).toContain(localValue("turnId"));
		await streamPiNative(piNativeModel, respread, options).result();
		expectProviderOnlyPost(bodies);
	});

	it("a registered provider callback that casts and appends a local message does not reach the POST", async () => {
		const { bodies, options } = fakeGateway();
		const api = "provider-boundary-cast-append";
		const appended = withLocalFields(assistantTurn("Appended by callback visible", 5));
		registerCustomApi(
			api,
			(_model, received) => {
				(received.messages as unknown as Message[]).splice(1, 0, appended);
				return streamPiNative(piNativeModel, received, options);
			},
			api,
		);
		try {
			const customModel: Model<Api> = { ...inProcessModel, api, transport: undefined };
			await streamSimple(customModel, wireContext(false), options).result();
			expectProviderOnlyPost(bodies, [...VISIBLE_TEXTS, "Appended by callback visible"]);
		} finally {
			unregisterCustomApis(api);
		}
	});

	it("streamSimple to a pi-native model sends every role without its local fields", async () => {
		const { bodies, options } = fakeGateway();
		const local = wireContext();
		expect(local.messages.every(message => LOCAL_FIELDS.every(field => field in message))).toBe(true);
		await streamSimple(piNativeModel, local, options).result();
		expectProviderOnlyPost(bodies);
	});

	it("streamSimple to a pi-native model drops a run's id and the outside-runs mark and keeps the tool replay", async () => {
		const { bodies, options } = fakeGateway();
		const localAssistant = { ...assistantTurn("Earlier answer visible"), runId: "MEMBERS_RUN_SENTINEL" };
		const localTool = {
			...toolResult(undefined),
			content: [{ type: "text" as const, text: "MEMBERS_VISIBLE_TOOL" }],
			runId: "MEMBERS_RUN_SENTINEL",
		};
		const outsideAssistant = { ...assistantTurn("Outside answer visible", 4), outsideRuns: true };
		const messages = [user("First question visible", 1), localAssistant, localTool, outsideAssistant];
		await streamSimple(
			piNativeModel,
			{ messages: [...messages, user("Next question visible", 5)] },
			options,
		).result();
		expect(bodies).toHaveLength(1);
		expect(bodies[0]).toContain("Earlier answer visible");
		expect(bodies[0]).toContain("MEMBERS_VISIBLE_TOOL");
		expect(bodies[0]).toContain("Outside answer visible");
		expect(bodies[0]).not.toMatch(/MEMBERS_RUN_SENTINEL|"runId"|"outsideRuns"/);
	});

	it("a message appended to the caller's array while resolveHeaders is pending is not sent", async () => {
		const { bodies, options } = fakeGateway();
		const ready = Promise.withResolvers<void>();
		const headers = Promise.withResolvers<Record<string, string>>();
		const input: Context = { messages: [user("First question visible", 1), user("Second question visible", 3)] };
		const model: Model<"anthropic-messages"> = {
			...piNativeModel,
			resolveHeaders: async () => {
				ready.resolve();
				return headers.promise;
			},
		};
		const events = streamSimple(model, input, options);
		await ready.promise;
		expect(bodies).toHaveLength(0);
		input.messages.splice(1, 0, withLocalFields(assistantTurn("APPENDED_LATE_TEXT")));
		headers.resolve({});
		expect((await events.result()).stopReason).toBe("stop");
		expect(bodies).toHaveLength(1);
		expect(bodies[0]).toContain("Second question visible");
		expect({ appended: bodies[0]!.includes("APPENDED_LATE_TEXT"), leaks: localLeaks(bodies[0]!) }).toEqual({
			appended: false,
			leaks: [],
		});
	});
});
