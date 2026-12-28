// The provider boundary over the pi-native transport. The pi-native client serializes the whole context into its POST,
// and the auth gateway hands its own provider what that POST carried, so a field the projection keeps reaches a
// provider. No field omp keeps for itself may: a session's stamps, an extension's tag, a tool's local details, a run's
// id, a turn carried under a symbol key. Each row drives a real session, a real subagent, pi-ai's entries or the auth
// gateway with such fields, then reads what the provider side received: first that it got the visible conversation,
// then that it got no local value and no message key outside its role's allowlist.
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "bun:test";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { Agent, type AgentTool } from "@oh-my-pi/pi-agent-core";
import { streamSimple, toProviderContext, type } from "@oh-my-pi/pi-ai";
import { registerCustomApi, unregisterCustomApis } from "@oh-my-pi/pi-ai/api-registry";
import { startAuthGateway } from "@oh-my-pi/pi-ai/auth-gateway";
import { createMockModel, registerMockApi } from "@oh-my-pi/pi-ai/providers/mock";
import { parseRequest } from "@oh-my-pi/pi-ai/providers/pi-native-server";
import type { Api, AssistantMessage, Context, FetchImpl, Model, Usage, UserMessage } from "@oh-my-pi/pi-ai/types";
import {
	getLeftOutTurns,
	isPerCallContextMessage,
	isReplyLeftOut,
	markPerCallContextMessage,
	markReplyLeftOut,
	setLeftOutTurns,
} from "@oh-my-pi/pi-ai/utils/block-symbols";
import { AssistantMessageEventStream } from "@oh-my-pi/pi-ai/utils/event-stream";
import { requestBodyText } from "@oh-my-pi/pi-ai/utils/request-body";
import { closeModelCache } from "@oh-my-pi/pi-catalog/model-cache";
import { getBundledModel } from "@oh-my-pi/pi-catalog/models";
import { ModelRegistry } from "@oh-my-pi/pi-coding-agent/config/model-registry";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { AgentLifecycleManager } from "@oh-my-pi/pi-coding-agent/registry/agent-lifecycle";
import { AgentRegistry, MAIN_AGENT_ID } from "@oh-my-pi/pi-coding-agent/registry/agent-registry";
import { AgentSession } from "@oh-my-pi/pi-coding-agent/session/agent-session";
import { AgentStorage } from "@oh-my-pi/pi-coding-agent/session/agent-storage";
import { AuthStorage } from "@oh-my-pi/pi-coding-agent/session/auth-storage";
import { convertToLlm } from "@oh-my-pi/pi-coding-agent/session/messages";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import { runSubprocess } from "@oh-my-pi/pi-coding-agent/task/executor";
import { __resetDirsFromEnvForTests, removeWithRetries, setAgentDir, TempDir } from "@oh-my-pi/pi-utils";
import { createInMemoryAuthStorage } from "./helpers/agent-session-setup";
import { withOfficialAnthropicEndpoint } from "./helpers/anthropic-endpoint";
import { asGlobalFetch } from "./helpers/fetch-mock";

// A base URL in the environment would replace the gateway's.
withOfficialAnthropicEndpoint();

// ---- Fixtures ----

const GATEWAY_URL = "http://provider-boundary-local-fields.test:4000";
const PI_STREAM_URL = `${GATEWAY_URL}/v1/pi/stream`;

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

/** A value no request may carry: each one names the field that holds it. */
function localValue(field: string): string {
	return `LOCAL_VALUE_${field}`;
}

/** The local values in `text`, by name. */
function localLeaks(text: string): string[] {
	return [...new Set(text.match(/LOCAL_VALUE_\w+/g) ?? [])].sort();
}

/** True for the one `details` a non-Cursor provider may get: a synthetic result's `{ __synthetic: true, executed }`. */
function isSyntheticMarker(details: unknown): boolean {
	if (typeof details !== "object" || details === null) return false;
	if (Reflect.get(details, "__synthetic") !== true) return false;
	return Object.keys(details).every(key => key === "__synthetic" || key === "executed");
}

/** Keys of the messages that their role's allowlist does not name, as `index:role.key`. */
function disallowedKeys(messages: readonly Record<string, unknown>[]): string[] {
	return messages.flatMap((message, index) => {
		const role = String(message.role);
		const allowed = new Set<string>(role in CONTRACT_FIELDS ? CONTRACT_FIELDS[role as Role] : []);
		if (role === "toolResult" && isSyntheticMarker(message.details)) allowed.add("details");
		return Object.keys(message)
			.filter(key => !allowed.has(key))
			.map(key => `${index}:${role}.${key}`);
	});
}

/** Each message as a record of its own string keys. */
function messageRecords(messages: readonly object[]): Record<string, unknown>[] {
	return messages.map(message => Object.fromEntries(Object.entries(message)));
}

/** The messages of a pi-native POST body, as the gateway's own parser reads them. */
function postedMessages(body: string): Record<string, unknown>[] {
	return messageRecords(parseRequest(JSON.parse(body)).context.messages);
}

/** What a provider side got (`text`, holding `messages`): every `visible` text, no local value, no key outside the
 * allowlist. */
function expectProviderOnly(text: string, messages: readonly Record<string, unknown>[], visible: readonly string[]) {
	expect(visible.filter(part => !text.includes(part))).toEqual([]);
	expect(localLeaks(text)).toEqual([]);
	expect(disallowedKeys(messages)).toEqual([]);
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

/** The pi-native gateway's answer to one POST: `message`, streamed as the gateway frames it. */
function gatewayReply(message: AssistantMessage): Response {
	const call = message.content[0];
	const events: unknown[] =
		call?.type === "toolCall"
			? [
					{ type: "start", partial: { ...message, content: [] } },
					{ type: "toolcall_start", contentIndex: 0, partial: message },
					{ type: "toolcall_end", contentIndex: 0, toolCall: call, partial: message },
				]
			: [];
	events.push({ type: "done", reason: message.stopReason, message });
	const frames = events.map(event => `data: ${JSON.stringify(event)}\n\n`).join("");
	return new Response(`${frames}data: [DONE]\n\n`, { headers: { "content-type": "text/event-stream" } });
}

/** A fake auth gateway: it records each pi-native POST body and answers with one finished reply. */
function fakeGateway() {
	const bodies: string[] = [];
	const fetch: FetchImpl = async (target, init) => {
		expect(String(target)).toBe(PI_STREAM_URL);
		if (typeof init?.body !== "string") throw new Error("expected a JSON POST body");
		bodies.push(init.body);
		return gatewayReply(assistantTurn("Gateway reply", 9));
	};
	return { bodies, options: { apiKey: "test-key", fetch } };
}

// ---- A real session over the pi-native transport ----

const TOOL_OUTPUT = "MODEL_VISIBLE_TOOL_OUTPUT";
const TOOL_DETAILS_PATH = `/home/probe-user/project/${localValue("toolDetailsPath")}.txt`;

interface GatewayPost {
	body: string;
	context: Context;
}

/**
 * A real `AgentSession` whose agent streams through `streamSimple` to a fake gateway. The first prompt carries an
 * extension's correlation tag. Without `withTool` the session sends two prompts, so the second POST replays the first
 * answer; with it, the first answer calls a tool whose result has local details, and the second POST replays it.
 */
async function gatewaySession(withTool: boolean) {
	using dir = TempDir.createSync("@pi-boundary-local-fields-");
	const auth = await AuthStorage.create(path.join(dir.path(), "auth.db"));
	const modelRegistry = new ModelRegistry(auth, path.join(dir.path(), "models.yml"));
	auth.keys.setRuntime("anthropic", "fake-gateway-key");
	const posts: GatewayPost[] = [];
	let toolRuns = 0;
	const tool: AgentTool = {
		name: "reader_tool",
		label: "Reader tool",
		description: "A fixture tool",
		parameters: type({}),
		intent: "omit",
		execute: async () => {
			toolRuns++;
			return { content: [{ type: "text", text: TOOL_OUTPUT }], details: { source: TOOL_DETAILS_PATH } };
		},
	};
	const fetch: FetchImpl = async (target, init) => {
		expect(String(target)).toBe(PI_STREAM_URL);
		if (typeof init?.body !== "string") throw new Error("expected a JSON POST body");
		posts.push({ body: init.body, context: parseRequest(JSON.parse(init.body)).context });
		const message = assistantTurn(`reply from call ${posts.length}`, posts.length);
		if (withTool && posts.length === 1) {
			message.content = [{ type: "toolCall", id: "toolu_reader", name: tool.name, arguments: {} }];
			message.stopReason = "toolUse";
		}
		return gatewayReply(message);
	};
	const agent = new Agent({
		initialState: { model: piNativeModel, messages: [], systemPrompt: ["Test"], tools: withTool ? [tool] : [] },
		getApiKey: async () => "fake-gateway-key",
		convertToLlm,
		streamFn: (requestedModel, context, options) => streamSimple(requestedModel, context, { ...options, fetch }),
	});
	const manager = SessionManager.create(dir.path(), path.join(dir.path(), "sessions"));
	const session = new AgentSession({
		agent,
		sessionManager: manager,
		modelRegistry,
		settings: Settings.isolated({
			"compaction.enabled": false,
			"retry.enabled": false,
			"features.unexpectedStopDetection": "none",
		}),
	});
	try {
		await session.prompt("First prompt visible", { tag: localValue("tag") });
		await session.waitForIdle();
		if (!withTool) {
			await session.prompt("Second prompt visible");
			await session.waitForIdle();
		}
		await manager.flush();
		const stored: AssistantMessage[] = [];
		for (const entry of manager.getEntries()) {
			if (entry.type === "message" && entry.message.role === "assistant") stored.push(entry.message);
		}
		expect({ posts: posts.length, stored: stored.length }).toEqual({ posts: 2, stored: 2 });
		return { posts, stored, toolRuns };
	} finally {
		await session.dispose();
		auth.close();
	}
}

describe("a real session's pi-native POST", () => {
	it("carries a tagged prompt without the extension's correlation tag", async () => {
		const { posts } = await gatewaySession(false);
		const first = posts[0]!;
		expect(first.context.messages.map(message => message.role)).toContain("user");
		expectProviderOnly(first.body, postedMessages(first.body), ["First prompt visible"]);
	});

	it("replays the first answer without the completion time the session stamped on it", async () => {
		const { posts, stored } = await gatewaySession(false);
		// The control: the session stamped the answer it stored.
		expect(typeof stored[0]?.completedAt).toBe("number");
		const second = posts[1]!;
		const replayed = postedMessages(second.body).filter(message => message.role === "assistant");
		expect(replayed.map(message => message.content)).toEqual([[{ type: "text", text: "reply from call 1" }]]);
		expect(replayed.map(message => "completedAt" in message)).toEqual([false]);
		expectProviderOnly(second.body, postedMessages(second.body), [
			"First prompt visible",
			"reply from call 1",
			"Second prompt visible",
		]);
	});

	it("replays a tool's output without the tool result's local details", async () => {
		const { posts, toolRuns } = await gatewaySession(true);
		expect(toolRuns).toBe(1);
		expect(posts[0]!.context.tools?.some(tool => tool.name.includes("reader_tool"))).toBe(true);
		const second = posts[1]!;
		const results = postedMessages(second.body).filter(message => message.role === "toolResult");
		expect(results.map(message => message.content)).toEqual([[{ type: "text", text: TOOL_OUTPUT }]]);
		expect(results.map(message => "details" in message)).toEqual([false]);
		expectProviderOnly(second.body, postedMessages(second.body), ["First prompt visible", TOOL_OUTPUT]);
	});
});

// ---- A real subagent over the pi-native transport ----

describe("a real subagent's pi-native POST", () => {
	const ENV_KEYS = ["HOME", "PI_CODING_AGENT_DIR", "OMP_PROFILE", "PI_PROFILE"] as const;
	let savedEnv: Record<string, string | undefined> = {};
	let root: string;

	function restoreEnvValue(key: string, value: string | undefined): void {
		for (const env of [process.env, Bun.env]) {
			if (value === undefined) delete env[key];
			else env[key] = value;
		}
	}

	beforeEach(async () => {
		savedEnv = Object.fromEntries(ENV_KEYS.map(key => [key, process.env[key]]));
		root = await fs.mkdtemp(path.join(os.tmpdir(), "omp-provider-boundary-subagent-"));
		const home = path.join(root, "home");
		await fs.mkdir(home, { recursive: true });
		restoreEnvValue("HOME", home);
		vi.spyOn(os, "homedir").mockReturnValue(home);
		setAgentDir(path.join(home, ".omp", "agent"));
		AgentRegistry.resetGlobalForTests();
		AgentLifecycleManager.resetGlobalForTests();
	});

	afterEach(async () => {
		await AgentLifecycleManager.global().dispose();
		AgentLifecycleManager.resetGlobalForTests();
		AgentRegistry.resetGlobalForTests();
		vi.restoreAllMocks();
		for (const key of ENV_KEYS) restoreEnvValue(key, savedEnv[key]);
		__resetDirsFromEnvForTests();
		AgentStorage.close();
		closeModelCache();
		await removeWithRetries(root);
	});

	it("replays its read result without the local details that name the file's path", async () => {
		const cwd = path.join(root, "home", "work");
		await fs.mkdir(cwd, { recursive: true });
		await Bun.write(path.join(cwd, "notes.txt"), "SUBAGENT_VISIBLE_FILE\n");
		const modelsFile = path.join(root, "models.yml");
		await Bun.write(modelsFile, `providers:\n  anthropic:\n    baseUrl: ${GATEWAY_URL}\n    transport: pi-native\n`);
		const settings = Settings.isolated({
			"task.agentIdleTtlMs": 0,
			"async.enabled": false,
			"compaction.enabled": false,
			"retry.enabled": false,
			"todo.enabled": false,
			"todo.reminders": false,
			"advisor.enabled": false,
			modelRoles: { default: "anthropic/claude-opus-5-5" },
		});
		const authStorage = createInMemoryAuthStorage();
		authStorage.keys.setRuntime("anthropic", "fixture-key");
		const modelRegistry = new ModelRegistry(authStorage, modelsFile);
		const requests: string[] = [];
		vi.spyOn(globalThis, "fetch").mockImplementation(
			asGlobalFetch(async (input, init) => {
				const url = input instanceof Request ? input.url : String(input);
				if (url !== PI_STREAM_URL) throw new Error(`Unexpected request to ${url}`);
				const body = requestBodyText(init);
				if (body == null) throw new Error("Missing pi-native POST body");
				requests.push(body);
				const message: AssistantMessage = {
					...assistantTurn("reader report", Date.now()),
					provider: "anthropic",
					model: "claude-opus-5-5",
				};
				if (requests.length === 1) {
					message.content = [
						{ type: "toolCall", id: "toolu_reader", name: "read", arguments: { path: "notes.txt", i: "read" } },
					];
					message.stopReason = "toolUse";
				}
				return gatewayReply(message);
			}),
		);
		try {
			const result = await runSubprocess({
				cwd,
				agent: { name: "task", description: "test", systemPrompt: "test", source: "bundled", tools: ["read"] },
				task: "Read notes.txt and report.",
				index: 0,
				id: "ReaderWire",
				modelOverride: "anthropic/claude-opus-5-5",
				structured: false,
				parentAgentId: MAIN_AGENT_ID,
				authStorage,
				modelRegistry,
				settings,
				enableLsp: false,
				enableMCP: false,
				enableIrc: false,
			});
			expect({ exitCode: result.exitCode, aborted: result.aborted, error: result.error }).toMatchObject({
				exitCode: 0,
				aborted: false,
			});
			expect(result.output).toContain("reader report");
			expect(requests).toHaveLength(2);
			const second = requests[1]!;
			const results = postedMessages(second).filter(message => message.role === "toolResult");
			expect(results).toHaveLength(1);
			expect(JSON.stringify(results[0]!.content)).toContain("SUBAGENT_VISIBLE_FILE");
			expect(second).not.toMatch(/"turnId"|"heldByModelCallGuard"/);
			expect(results[0]!.details).toBeUndefined();
			expectProviderOnly(second, postedMessages(second), ["Read notes.txt and report.", "SUBAGENT_VISIBLE_FILE"]);
		} finally {
			authStorage.close();
		}
	}, 30_000);
});

// ---- Each documented local field, through streamSimple to the pi-native gateway ----

/** Fields whose own documentation calls them local: display only, never sent, or a session's record. */
const DOCUMENTED_LOCAL_FIELDS = [
	["user", "tag", localValue("tag")],
	["user", "liveSteered", true],
	["user", "parentIrc", { from: localValue("parentIrc"), body: "steer body" }],
	[
		"assistant",
		"errorDisplayMessage",
		`dump at /home/probe-user/.omp/dumps/${localValue("errorDisplayMessage")}.json`,
	],
	["assistant", "completedAt", 123456789],
	["assistant", "promptCacheModelKey", localValue("promptCacheModelKey")],
	["assistant", "credentialId", 424242],
	[
		"assistant",
		"requestCapture",
		{ status: "CAPTURED", turnId: localValue("requestCapture"), manifest: "bucket/prefix/manifest.json" },
	],
	["assistant", "servingRouteKey", localValue("servingRouteKey")],
] as const;

const REPLAY_TEXTS = [
	"System prompt visible",
	"First question visible",
	"Earlier answer visible",
	"Next question visible",
];

describe("streamSimple to a pi-native model", () => {
	for (const [role, field, value] of DOCUMENTED_LOCAL_FIELDS) {
		it(`sends a replayed conversation without the ${role} message's ${field}`, async () => {
			const turn: Record<string, unknown> = { ...assistantTurn("Earlier answer visible") };
			const question: Record<string, unknown> = { ...user("Next question visible", 3) };
			const holder = role === "user" ? question : turn;
			holder[field] = value;
			// The control: the message the client reads holds the field.
			expect(field in holder).toBe(true);
			const context = {
				systemPrompt: ["System prompt visible"],
				messages: [user("First question visible", 1), turn, question],
			} as unknown as Context;
			const { bodies, options } = fakeGateway();
			await streamSimple(piNativeModel, context, options).result();
			expect(bodies).toHaveLength(1);
			const body = bodies[0]!;
			expect(REPLAY_TEXTS.filter(text => !body.includes(text))).toEqual([]);
			const messages = postedMessages(body);
			expect(messages.flatMap((message, index) => (field in message ? [`${index}:${field}`] : []))).toEqual([]);
			expectProviderOnly(body, messages, REPLAY_TEXTS);
		});
	}
});

// ---- A run's fields (the members branch) ----

const RUN_FIELDS = ["runId", "outsideRuns"] as const;

/** A replayed run: a turn and its tool result hold the run's id, and an outside reply holds the outside-runs mark. */
function runContext(): Context {
	const runId = localValue("runId");
	const turn = Object.assign(assistantTurn("Earlier answer visible"), { runId, stopReason: "toolUse" as const });
	turn.content = [
		{ type: "text", text: "Earlier answer visible" },
		{ type: "toolCall", id: "call_run_1", name: "read", arguments: { path: "a" } },
	];
	const result = Object.assign(
		{
			role: "toolResult" as const,
			toolCallId: "call_run_1",
			toolName: "read",
			content: [{ type: "text" as const, text: "Result text visible" }],
			isError: false,
			timestamp: 3,
		},
		{ runId, outsideRuns: true },
	);
	const outside = Object.assign(assistantTurn("Outside reply visible", 4), { outsideRuns: true });
	return {
		systemPrompt: ["System prompt visible"],
		messages: [user("First question visible", 1), turn, result, outside, user("Next question visible", 5)],
	};
}

describe("a run's id and the outside-runs mark", () => {
	it("are on no message toProviderContext builds", () => {
		const context = runContext();
		// The control: the input holds both fields.
		expect(context.messages.map(message => RUN_FIELDS.filter(field => field in message))).toEqual([
			[],
			["runId"],
			["runId", "outsideRuns"],
			["outsideRuns"],
			[],
		]);
		for (const model of [inProcessModel, piNativeModel]) {
			const sent = toProviderContext(context, model);
			expect({
				transport: model.transport,
				roles: sent.messages.map(message => message.role),
				left: sent.messages.map(message => RUN_FIELDS.filter(field => field in message)),
			}).toEqual({
				transport: model.transport,
				roles: ["user", "assistant", "toolResult", "assistant", "user"],
				left: [[], [], [], [], []],
			});
		}
	});

	it("are not in the pi-native POST, which replays the tool result and the outside reply", async () => {
		const { bodies, options } = fakeGateway();
		await streamSimple(piNativeModel, runContext(), options).result();
		expect(bodies).toHaveLength(1);
		const body = bodies[0]!;
		const visible = [
			"First question visible",
			"Result text visible",
			"Outside reply visible",
			"Next question visible",
		];
		expect(visible.filter(text => !body.includes(text))).toEqual([]);
		const messages = postedMessages(body);
		expect(messages.map(message => RUN_FIELDS.filter(field => field in message))).toEqual([[], [], [], [], []]);
		expectProviderOnly(body, messages, visible);
	});
});

// ---- A turn carried under the left-out-turns symbol key ----

const LEFT_OUT_VISIBLE = ["First question visible", "Earlier answer visible", "Next question visible"];

/**
 * A conversation whose earlier answer carries, under its symbol key, a failed turn a session rebuild left out after it.
 * The first question has the per-call context mark and the earlier answer the reply-left-out mark: the projection keeps
 * those two marks, which JSON drops anyway.
 */
function leftOutContext(): Context {
	const first = user("First question visible", 1);
	markPerCallContextMessage(first);
	const carrier: AssistantMessage = { ...assistantTurn("Earlier answer visible"), turnId: localValue("outerTurnId") };
	markReplyLeftOut(carrier);
	const leftOut: AssistantMessage = {
		...assistantTurn(localValue("leftOutTurnText")),
		stopReason: "error",
		errorMessage: "boom",
		turnId: localValue("leftOutTurnId"),
	};
	setLeftOutTurns(carrier, [leftOut]);
	return { systemPrompt: ["System prompt visible"], messages: [first, carrier, user("Next question visible", 3)] };
}

/** The Anthropic Messages request body `streamSimple` builds for `context`; the request is aborted before it is sent. */
async function anthropicPayload(context: Context): Promise<string> {
	const controller = new AbortController();
	const payload = Promise.withResolvers<unknown>();
	const events = streamSimple(inProcessModel, context, {
		apiKey: "test-key",
		signal: controller.signal,
		onPayload: body => {
			payload.resolve(body);
			controller.abort();
		},
	});
	void events.result().then(
		message => payload.reject(new Error(`no request body was built (${message.errorMessage})`)),
		error => payload.reject(error),
	);
	return JSON.stringify(await payload.promise);
}

describe("a turn carried under the left-out-turns key", () => {
	it("is dropped by toProviderContext, which keeps the per-call context and reply-left-out marks", () => {
		const context = leftOutContext();
		// The control: the source messages hold both marks and the carried turn.
		expect({
			perCall: isPerCallContextMessage(context.messages[0]),
			replyLeftOut: isReplyLeftOut(context.messages[1]),
			leftOutTurns: context.messages.map(message => getLeftOutTurns(message)?.length ?? 0),
		}).toEqual({ perCall: true, replyLeftOut: true, leftOutTurns: [0, 1, 0] });
		for (const model of [inProcessModel, piNativeModel]) {
			const sent = toProviderContext(context, model);
			expect({
				transport: model.transport,
				content: sent.messages.map(message => message.content),
				leftOutTurns: sent.messages.map(message => getLeftOutTurns(message)?.length ?? 0),
				perCall: isPerCallContextMessage(sent.messages[0]),
				replyLeftOut: isReplyLeftOut(sent.messages[1]),
				turnId: "turnId" in sent.messages[1]!,
			}).toEqual({
				transport: model.transport,
				content: context.messages.map(message => message.content),
				leftOutTurns: [0, 0, 0],
				perCall: true,
				replyLeftOut: true,
				turnId: false,
			});
		}
	});

	it("reaches no registered provider, no pi-native POST and no Anthropic request body", async () => {
		const api = "provider-boundary-left-out-turns";
		const received: number[][] = [];
		const seen: string[] = [];
		registerCustomApi(
			api,
			(_model, context) => {
				received.push(context.messages.map(message => getLeftOutTurns(message)?.length ?? 0));
				seen.push(JSON.stringify(context));
				const events = new AssistantMessageEventStream();
				const message = assistantTurn("Registered reply", 9);
				queueMicrotask(() => events.push({ type: "done", reason: "stop", message }));
				return events;
			},
			api,
		);
		try {
			const customModel: Model<Api> = { ...inProcessModel, api, transport: undefined };
			await streamSimple(customModel, leftOutContext(), { apiKey: "test-key" }).result();
		} finally {
			unregisterCustomApis(api);
		}
		expect(seen).toHaveLength(1);
		expect(LEFT_OUT_VISIBLE.filter(text => !seen[0]!.includes(text))).toEqual([]);
		expect(received).toEqual([[0, 0, 0]]);

		const { bodies, options } = fakeGateway();
		await streamSimple(piNativeModel, leftOutContext(), options).result();
		expect(bodies).toHaveLength(1);
		expectProviderOnly(bodies[0]!, postedMessages(bodies[0]!), LEFT_OUT_VISIBLE);

		const anthropicBody = await anthropicPayload(leftOutContext());
		expect(LEFT_OUT_VISIBLE.filter(text => !anthropicBody.includes(text))).toEqual([]);
		expect(localLeaks(anthropicBody)).toEqual([]);
	});
});

// ---- The auth gateway's re-entry ----

describe("the auth gateway", () => {
	const MOCK_API_SOURCE = "test/provider-boundary-local-fields";
	const TOKEN = "test-token";
	let dir: string;
	let storage: AuthStorage;

	beforeAll(async () => {
		registerMockApi(MOCK_API_SOURCE);
		dir = await fs.mkdtemp(path.join(os.tmpdir(), "provider-boundary-gateway-"));
		storage = await AuthStorage.create(path.join(dir, "auth.db"));
		storage.keys.setRuntime("openrouter", "test-key");
	});

	afterAll(async () => {
		storage.close();
		unregisterCustomApis(MOCK_API_SOURCE);
		await fs.rm(dir, { recursive: true, force: true });
	});

	it("hands its provider the conversation of a pi-native POST without the local fields the POST carried", async () => {
		const mock = createMockModel({
			provider: "openrouter",
			id: "boundary-gateway-model",
			handler: { content: ["ok"] },
		});
		const handle = startAuthGateway({
			bind: "127.0.0.1:0",
			bearerTokens: [TOKEN],
			storage,
			resolveModel: () => mock,
			version: "test",
		});
		try {
			const first = {
				...user("First question visible", 1),
				tag: localValue("tag"),
				liveSteered: true,
				parentIrc: { from: localValue("parentIrc"), body: "steer body" },
			};
			const earlier = {
				...assistantTurn("Earlier answer visible"),
				api: mock.api,
				provider: mock.provider,
				model: mock.id,
				turnId: localValue("turnId"),
				heldByModelCallGuard: true,
				completedAt: 123456789,
				errorDisplayMessage: `dump at /home/probe-user/.omp/dumps/${localValue("errorDisplayMessage")}.json`,
				promptCacheModelKey: localValue("promptCacheModelKey"),
				requestCapture: { status: "CAPTURED", turnId: localValue("requestCapture") },
				servingRouteKey: localValue("servingRouteKey"),
			};
			const raw = JSON.stringify({
				modelId: mock.id,
				context: { messages: [first, earlier, user("Next question visible", 3)] },
				stream: true,
			});
			// The control: the POST the gateway reads carries each field.
			const sentFields = [
				"tag",
				"liveSteered",
				"parentIrc",
				"turnId",
				"heldByModelCallGuard",
				"completedAt",
				"errorDisplayMessage",
				"promptCacheModelKey",
				"requestCapture",
				"servingRouteKey",
			];
			expect(sentFields.filter(field => !raw.includes(`"${field}"`))).toEqual([]);
			const response = await fetch(`${handle.url}/v1/pi/stream`, {
				method: "POST",
				headers: { Authorization: `Bearer ${TOKEN}`, "Content-Type": "application/json" },
				body: raw,
			});
			await response.text();
			expect(mock.calls).toHaveLength(1);
			const received = mock.calls[0]!.context;
			const seen = JSON.stringify(received);
			const messages = messageRecords(received.messages);
			expectProviderOnly(seen, messages, [
				"First question visible",
				"Earlier answer visible",
				"Next question visible",
			]);
		} finally {
			await handle.close();
		}
	});
});
