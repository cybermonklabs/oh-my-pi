/**
 * A configuration sync turns a tool gate off (`todo.enabled: false`) in the same batch as other settings (a model-role
 * edit that drops a per-call entry, a new `personality`) under a Claude session whose prompt is bound, behind a
 * gateway that cannot carry tool changes mid-conversation. The batch is held: `todo` stays declared until the rebuild,
 * so a call to it does not run and is refused with the reason, which names the setting that turned the tool off. That
 * holds when the sync lands between two prompts and when it lands while a reply streams (the request's tool snapshot
 * still holds `todo` then), and the reason names only the change that took the tool out (`think`, which
 * `externalThinking` takes out, is not blamed on `todo.enabled`, and a host tool taken back in the same window is
 * blamed on no setting). Behind a gateway that carries tool changes, a call from the request sent before the removal
 * is refused too, though the committed head no longer lists `todo`, and so is a call from the request sent after it,
 * which still declares `todo` beside the removal it carries. A call refused when prepared hears that its tool is back
 * only once a presentation enables it. A call to a tool the prompt never declared is still not found.
 * Cursor's exec bridge refuses the same tools: its frames run them outside the agent loop, a native todo update it
 * completes is not mirrored, a native edit neither reads nor writes while `edit` is refused, a read frame opens no
 * file while `read` is refused, and a native delete or resource download answers with the refusal once the tools that
 * granted it are out. A Cursor request declares the tool commands Cursor merges in, so a frame for one deselected
 * while its reply streams is refused and does not run, and Cursor's hosted fetch is rejected once the tool that
 * granted it is out.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "bun:test";
import { promises as fsPromises } from "node:fs";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { type } from "@oh-my-pi/omptype";
import type { AgentEvent, AgentTool } from "@oh-my-pi/pi-agent-core";
import type { ToolResultMessage } from "@oh-my-pi/pi-ai";
import { handleServerMessage } from "@oh-my-pi/pi-ai/providers/cursor";
import { createMockModel } from "@oh-my-pi/pi-ai/providers/mock";
import { AssistantMessageEventStream } from "@oh-my-pi/pi-ai/utils/event-stream";
import { requestBodyText } from "@oh-my-pi/pi-ai/utils/request-body";
import {
	AgentClientMessageSchema,
	AgentServerMessageSchema,
	DeleteArgsSchema,
	FetchArgsSchema,
	InteractionQuerySchema,
	type InteractionResponse,
	PiReadExecArgsSchema,
	ReadArgsSchema,
	ShellArgsSchema,
	WebFetchRequestQuerySchema,
	WriteArgsSchema,
} from "@oh-my-pi/pi-catalog/discovery/cursor-proto";
import { create, fromBinary } from "@oh-my-pi/pi-catalog/discovery/protobuf";
import { getBundledModel } from "@oh-my-pi/pi-catalog/models";
import { ModelRegistry } from "@oh-my-pi/pi-coding-agent/config/model-registry";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { CursorExecHandlers } from "@oh-my-pi/pi-coding-agent/cursor";
import { createAgentSession } from "@oh-my-pi/pi-coding-agent/sdk";
import type { AgentSession } from "@oh-my-pi/pi-coding-agent/session/agent-session";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import { SessionTools } from "@oh-my-pi/pi-coding-agent/session/session-tools";
import type { TodoPhase } from "@oh-my-pi/pi-coding-agent/tools/details/todo";
import { createInMemoryAuthStorage } from "./helpers/agent-session-setup";

const GATEWAY = "http://gateway.test.local:4000";
const MINUTE_MS = 60_000;

/** The gateway's models; `carries`: whether it takes tool changes mid-conversation (Anthropic tool controls). */
function modelsYml(carries: boolean): string {
	return `providers:
  anthropic:
    baseUrl: ${GATEWAY}
    api: anthropic-messages
    auth: apiKey
    apiKey: not-a-secret
    compat:
      replayUnsignedThinking: false
      supportsLongCacheRetention: true
      supportsMidConversationToolChanges: ${carries}
    models:
      - {id: claude-opus-5-5, name: Claude Opus 5.5, reasoning: true, input: [text, image], contextWindow: 1000000, maxTokens: 128000, cost: {input: 4, output: 20, cacheRead: 0.2, cacheWrite: 5}}
      - {id: claude-sonnet-5-5, name: Claude Sonnet 5.5, reasoning: true, input: [text, image], contextWindow: 1000000, maxTokens: 128000, cost: {input: 4, output: 20, cacheRead: 0.2, cacheWrite: 5}}
`;
}

/** The overlay a sync rewrites: one-hour cache entries, the tool gates, and the batch's other settings as given. */
function overlay(todoEnabled: boolean, personality: string, perCall: boolean, externalThinking = false): string {
	return [
		"providers:\n  cacheRetention: long",
		"modelRoles:",
		"  default: anthropic/claude-opus-5-5",
		...(perCall ? ["  per-call-claude-sonnet-5-5: anthropic/claude-sonnet-5-5"] : []),
		"compaction:\n  enabled: false",
		"retry:\n  enabled: false",
		`todo:\n  enabled: ${todoEnabled}`,
		`personality: ${personality}`,
		`externalThinking: ${externalThinking}`,
		"",
	].join("\n");
}

const BEFORE = overlay(true, "default", true);
const SYNCED = overlay(false, "pragmatic", false);

/** The real clock, read before a test moves it. */
const realNow = Date.now.bind(Date);

function setClock(offsetMs: number): void {
	vi.spyOn(Date, "now").mockImplementation(() => realNow() + offsetMs);
}

/** A tool call the second reply makes. */
interface Call {
	id: string;
	name: string;
	input: Record<string, unknown>;
}

/** A streamed reply: each content block started, given its one delta, and stopped, in order. */
function reply(
	turn: number,
	blocks: Array<{ block: Record<string, unknown>; delta: Record<string, unknown> }>,
	stop: string,
): Response {
	const events = [
		{
			type: "message_start",
			message: {
				id: `msg_${turn}`,
				type: "message",
				role: "assistant",
				content: [],
				model: "claude-opus-5-5",
				stop_reason: null,
				stop_sequence: null,
				usage: { input_tokens: 10, output_tokens: 0, cache_read_input_tokens: 0, cache_creation_input_tokens: 100 },
			},
		},
		...blocks.flatMap(({ block, delta }, index) => [
			{ type: "content_block_start", index, content_block: block },
			{ type: "content_block_delta", index, delta },
			{ type: "content_block_stop", index },
		]),
		{ type: "message_delta", delta: { stop_reason: stop, stop_sequence: null }, usage: { output_tokens: 3 } },
		{ type: "message_stop" },
	];
	const body = events.map(event => `event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`).join("");
	return new Response(body, { status: 200, headers: { "content-type": "text/event-stream" } });
}

interface WireRequest {
	system?: unknown;
	messages: Array<{ role: string; content: unknown }>;
	tools?: Array<{ name?: string }>;
}

/** Every text a wire value carries. */
function textOf(value: unknown): string {
	if (typeof value === "string") return value;
	if (Array.isArray(value)) return value.map(textOf).filter(Boolean).join("\n");
	if (typeof value !== "object" || value === null) return "";
	const record = value as Record<string, unknown>;
	return [record.text, record.content].map(textOf).filter(Boolean).join("\n");
}

/** The tool names a request declares. */
function declared(request: WireRequest | undefined): string[] {
	return (request?.tools ?? []).flatMap(tool => (tool.name ? [tool.name] : []));
}

/** The tool names a request's tool controls take out (Anthropic `tool_removal` blocks). */
function removals(request: WireRequest | undefined): string[] {
	const names: string[] = [];
	for (const message of request?.messages ?? []) {
		if (!Array.isArray(message.content)) continue;
		for (const block of message.content) {
			if (block?.type === "tool_removal" && typeof block.tool?.name === "string") names.push(block.tool.name);
		}
	}
	return names;
}

let root: string;

beforeEach(async () => {
	root = await fs.mkdtemp(path.join(os.tmpdir(), "omp-held-tool-refusal-"));
});

afterEach(async () => {
	vi.restoreAllMocks();
	await fs.rm(root, { recursive: true, force: true });
});

interface Scenario {
	/** The overlay the session starts on; {@link BEFORE} by default. */
	before?: string;
	/** The overlay the sync writes; {@link SYNCED} by default. */
	synced?: string;
	/** The second reply's tool calls. */
	calls: Call[];
	/** When the sync lands: between the two prompts ("hold"), or while the second reply streams ("reply"). */
	syncDuring: "hold" | "reply";
	/** The tool the sync takes out that this scenario must see gone before the second reply's calls run. */
	removed: string;
	/** A host tool given before the first prompt and taken back, not by a setting, just before a "hold" sync. */
	host?: AgentTool;
	/** The session's tool names; `read` and `todo` by default. An explicit list activates `think` only when it names it. */
	toolNames?: string[];
	/**
	 * Whether the gateway takes tool changes mid-conversation: a tool the sync takes out then leaves the committed
	 * head at once, and the next request carries its removal.
	 */
	carries?: boolean;
	/** Reads the session after the second prompt, before it is disposed; `reload` syncs another overlay. */
	inspect?: (session: AgentSession, reload: (content: string) => Promise<void>) => Promise<void>;
}

interface Outcome {
	requests: WireRequest[];
	results: Map<string, ToolResultMessage>;
	todoBefore: TodoPhase[];
	todoAfter: TodoPhase[];
}

/**
 * Runs the session: a first answer binds the prompt, the sync applies the batch, and the second prompt's reply makes
 * `calls` inside the hold. Gives the gateway's requests, the calls' results, and the todo state around the second prompt.
 */
async function runScenario(scenario: Scenario): Promise<Outcome> {
	const overlayPath = path.join(root, "overlay.yml");
	await Bun.write(overlayPath, scenario.before ?? BEFORE);
	await Bun.write(path.join(root, "models.yml"), modelsYml(scenario.carries === true));
	await Bun.write(path.join(root, "notes.txt"), "the notes file\n");
	const settings = await Settings.loadIsolated({ cwd: root, agentDir: root, configFiles: [overlayPath] });
	const synced = scenario.synced ?? SYNCED;
	const requests: WireRequest[] = [];
	// The session the gateway's second reply reloads the overlay under; set once it exists.
	const live: { session?: AgentSession } = {};
	vi.spyOn(globalThis, "fetch").mockImplementation((async (input: string | URL | Request, init?: RequestInit) => {
		if (String(input) !== `${GATEWAY}/v1/messages`) throw new Error(`Unexpected request to ${String(input)}`);
		requests.push(JSON.parse(requestBodyText(init) ?? "{}"));
		const turn = requests.length;
		if (turn === 2) {
			// The request is out with the tool enabled; the sync lands before its reply's calls run.
			if (scenario.syncDuring === "reply" && live.session) {
				await reloadOverlay(live.session, settings, overlayPath, synced, scenario.removed);
			}
			return reply(
				turn,
				scenario.calls.map(call => ({
					block: { type: "tool_use", id: call.id, name: call.name, input: {} },
					delta: { type: "input_json_delta", partial_json: JSON.stringify(call.input) },
				})),
				"tool_use",
			);
		}
		return reply(
			turn,
			[{ block: { type: "text", text: "" }, delta: { type: "text_delta", text: `seen ${turn}` } }],
			"end_turn",
		);
	}) as unknown as typeof fetch);
	const authStorage = createInMemoryAuthStorage();
	const modelRegistry = new ModelRegistry(authStorage, path.join(root, "models.yml"));
	const model = modelRegistry.find("anthropic", "claude-opus-5-5");
	if (!model) throw new Error("Expected the gateway's claude-opus-5-5");
	const { session } = await createAgentSession({
		cwd: root,
		agentDir: root,
		authStorage,
		modelRegistry,
		model,
		settings,
		sessionManager: SessionManager.create(root, path.join(root, "sessions")),
		disableExtensionDiscovery: true,
		promptTemplates: [],
		slashCommands: [],
		enableMCP: false,
		enableLsp: false,
		skipPythonPreflight: true,
		toolNames: scenario.toolNames ?? ["read", "todo"],
		contextFiles: [],
		skills: [],
	});
	live.session = session;
	try {
		if (scenario.host) await session.refreshRpcHostTools([scenario.host]);
		setClock(0);
		await session.prompt("first");
		if (scenario.syncDuring === "hold") {
			if (scenario.host) await session.refreshRpcHostTools([]);
			await reloadOverlay(session, settings, overlayPath, synced, scenario.removed);
		}
		setClock(MINUTE_MS);
		const todoBefore = structuredClone(session.getTodoPhases());
		await session.prompt("add a todo");
		const results = new Map<string, ToolResultMessage>();
		for (const message of session.messages) {
			if (message.role === "toolResult") results.set(message.toolCallId, message);
		}
		const outcome = { requests, results, todoBefore, todoAfter: structuredClone(session.getTodoPhases()) };
		await scenario.inspect?.(session, content => reloadOverlay(session, settings, overlayPath, content));
		return outcome;
	} finally {
		await session.dispose();
		authStorage.close();
	}
}

/**
 * Rewrites the overlay and reloads it as the config watcher does, then waits for the rebuilds and holds it starts
 * (the `externalThinking` listener's `think` reconcile included), and checks that `removed`, when given, left the
 * live tools.
 */
async function reloadOverlay(
	session: AgentSession,
	settings: Settings,
	overlayPath: string,
	content: string,
	removed?: string,
) {
	const calls = ["refreshBaseSystemPrompt", "reconcileBuiltinTools", "holdToolDeclarationChange"] as const;
	const spies = calls
		.filter(call => typeof (session as unknown as Record<string, unknown>)[call] === "function")
		.map(call => vi.spyOn(session as unknown as Record<string, () => Promise<void>>, call));
	const thinkReconcile = vi.spyOn(SessionTools.prototype, "reconcileThinkTool");
	await Bun.write(overlayPath, content);
	await settings.reloadFromDisk();
	// One event-loop turn, no delay: the settings listeners start their rebuilds in it.
	await Bun.sleep(0);
	const started = [...spies, thinkReconcile].flatMap(spy => spy.mock.results.map(result => result.value));
	await Promise.all(started);
	for (const spy of spies) spy.mockRestore();
	thinkReconcile.mockRestore();
	if (removed && session.getActiveToolNames().includes(removed)) {
		throw new Error(`Expected the sync to take out ${removed}`);
	}
}

const TODO_CALL: Call = { id: "toolu_held", name: "todo", input: { op: "append", items: ["check"] } };

it("refuses a todo call inside the hold, naming `todo.enabled`, and keeps declaring todo", async () => {
	const { requests, results, todoBefore, todoAfter } = await runScenario({
		calls: [TODO_CALL],
		syncDuring: "hold",
		removed: "todo",
	});
	const [first, held] = requests;
	const result = results.get("toolu_held");
	if (!first || !held || !result) throw new Error("Expected two requests and the todo call's result");
	// Precondition: the batch is held (the request after it keeps the first prompt).
	expect(textOf(held.system)).toBe(textOf(first.system));
	// The held request still declares the tool it refuses.
	expect(declared(held)).toContain("todo");
	expect(result.isError).toBe(true);
	expect(textOf(result.content)).toContain("`todo` is disabled by a settings change");
	expect(textOf(result.content)).toContain("`todo.enabled`: `true` → `false`");
	expect(textOf(result.content)).toContain("stays in your tool list until the prompt is rebuilt");
	// The call did not run.
	expect(todoAfter).toEqual(todoBefore);
}, 60_000);

it("refuses a todo call whose reply streamed while the sync took todo out, and runs the rest of the batch", async () => {
	const { requests, results, todoBefore, todoAfter } = await runScenario({
		calls: [{ id: "toolu_read", name: "read", input: { path: "notes.txt" } }, TODO_CALL],
		syncDuring: "reply",
		removed: "todo",
	});
	const [first, streamed, after] = requests;
	const read = results.get("toolu_read");
	const todo = results.get("toolu_held");
	if (!first || !streamed || !after || !read || !todo) throw new Error("Expected three requests and both results");
	// The request whose reply made the calls went out with todo enabled; the one after it is still held.
	expect(declared(streamed)).toContain("todo");
	expect(textOf(after.system)).toBe(textOf(first.system));
	expect(declared(after)).toContain("todo");
	expect(read.isError).toBe(false);
	expect(textOf(read.content)).toContain("the notes file");
	expect(todo.isError).toBe(true);
	expect(textOf(todo.content)).toContain("`todo` is disabled by a settings change");
	expect(textOf(todo.content)).toContain("`todo.enabled`: `true` → `false`");
	expect(todoAfter).toEqual(todoBefore);
}, 60_000);

it("refuses a todo call from a request sent before a carried removal, though the head no longer lists todo", async () => {
	let afterCarry: string | undefined = "not asked";
	const { requests, results, todoBefore, todoAfter } = await runScenario({
		carries: true,
		synced: overlay(false, "default", true),
		calls: [{ id: "toolu_read", name: "read", input: { path: "notes.txt" } }, TODO_CALL],
		syncDuring: "reply",
		removed: "todo",
		inspect: async session => {
			// A later call refused at preparation: todo is still off, and the request since re-declares it.
			afterCarry = session.heldToolRefusal("todo", true);
		},
	});
	const [, streamed, after] = requests;
	const read = results.get("toolu_read");
	const todo = results.get("toolu_held");
	if (!streamed || !after || !read || !todo) throw new Error("Expected three requests and both results");
	// Precondition: the request whose reply made the calls declared todo, and the next one carries its removal.
	expect(declared(streamed)).toContain("todo");
	expect(removals(after)).toContain("todo");
	expect(read.isError).toBe(false);
	expect(todo.isError).toBe(true);
	expect(textOf(todo.content)).toContain("`todo` is disabled by a settings change");
	expect(textOf(todo.content)).toContain("`todo.enabled`: `true` → `false`");
	// The committed head no longer lists todo: the refusal does not say it stays listed.
	expect(textOf(todo.content)).not.toContain("stays in your tool list");
	expect(todoAfter).toEqual(todoBefore);
	// The request after the carry still declares todo (its provider keeps a withdrawn tool declared): a later call
	// refused at preparation hears the refusal, never that todo is back while it is off.
	expect(declared(after)).toContain("todo");
	expect(afterCarry).toContain("`todo.enabled`: `true` → `false`");
	expect(afterCarry).not.toContain("is back");
}, 60_000);

it("refuses a todo call from the request sent after a carried removal, which still declares todo", async () => {
	const { requests, results, todoBefore, todoAfter } = await runScenario({
		carries: true,
		synced: overlay(false, "default", true),
		calls: [TODO_CALL],
		syncDuring: "hold",
		removed: "todo",
	});
	const [first, carried] = requests;
	const todo = results.get("toolu_held");
	if (!first || !carried || !todo) throw new Error("Expected two requests and the todo call's result");
	// Precondition: the request whose reply made the call carries todo's removal, and its provider still declares todo.
	expect(declared(first)).toContain("todo");
	expect(removals(carried)).toContain("todo");
	expect(declared(carried)).toContain("todo");
	expect(todo.isError).toBe(true);
	expect(textOf(todo.content)).toContain("`todo` is disabled by a settings change");
	expect(textOf(todo.content)).toContain("`todo.enabled`: `true` → `false`");
	// The committed head no longer lists todo: the refusal does not say it stays listed.
	expect(textOf(todo.content)).not.toContain("stays in your tool list");
	expect(todoAfter).toEqual(todoBefore);
}, 60_000);

it("says todo is back to a call refused at preparation only once a presentation enables it again", async () => {
	const answers: Array<string | undefined> = [];
	let enabledAgain = false;
	await runScenario({
		calls: [TODO_CALL],
		syncDuring: "hold",
		removed: "todo",
		inspect: async (session, reload) => {
			answers.push(session.heldToolRefusal("todo", true));
			await reload(BEFORE);
			enabledAgain = session.getEnabledToolNames().includes("todo");
			answers.push(session.heldToolRefusal("todo", true), session.heldToolRefusal("todo"));
		},
	});
	const [off, back, fresh] = answers;
	expect(off).toContain("`todo.enabled`: `true` → `false`");
	expect(off).not.toContain("is back");
	expect(enabledAgain).toBe(true);
	expect(back).toBe(
		"`todo` was switched off when this call arrived and is back now; the call did not run. Call it again to run it.",
	);
	// A fresh call to the enabled tool is not refused.
	expect(fresh).toBeUndefined();
}, 60_000);

it("names `externalThinking` for think, not the `todo.enabled` change made with it", async () => {
	const { requests, results } = await runScenario({
		before: overlay(true, "default", true, true),
		synced: overlay(false, "default", true, false),
		calls: [{ id: "toolu_think", name: "think", input: { thought: "plan" } }],
		toolNames: ["read", "todo", "think"],
		syncDuring: "hold",
		removed: "think",
	});
	const [first, held] = requests;
	const result = results.get("toolu_think");
	if (!first || !held || !result) throw new Error("Expected two requests and the think call's result");
	// Precondition: think was declared and the sync is held.
	expect(declared(first)).toContain("think");
	expect(declared(held)).toContain("think");
	expect(result.isError).toBe(true);
	expect(textOf(result.content)).toContain("`think` is disabled by a settings change");
	expect(textOf(result.content)).toContain("`externalThinking`: `true` → `false`");
	expect(textOf(result.content)).not.toContain("todo.enabled");
}, 60_000);

it("blames no setting for a host tool taken back beside the `todo.enabled` change", async () => {
	const ran: string[] = [];
	const { requests, results } = await runScenario({
		host: {
			name: "lookup_record",
			label: "Look up record",
			description: "Find a record by its key.",
			parameters: type({ key: "string" }),
			async execute() {
				ran.push("lookup_record");
				return { content: [{ type: "text", text: "lookup completed" }] };
			},
		},
		calls: [{ id: "toolu_lookup", name: "lookup_record", input: { key: "A" } }, TODO_CALL],
		syncDuring: "hold",
		removed: "todo",
	});
	const [first, held] = requests;
	const lookup = results.get("toolu_lookup");
	const todo = results.get("toolu_held");
	if (!first || !held || !lookup || !todo) throw new Error("Expected two requests and both results");
	// Precondition: the host tool was declared and stays declared through the hold.
	expect(declared(first)).toContain("lookup_record");
	expect(declared(held)).toContain("lookup_record");
	expect(lookup.isError).toBe(true);
	// The generic refusal: no setting took the host tool out.
	expect(textOf(lookup.content)).toContain("`lookup_record` is disabled. Its definition stays");
	expect(textOf(lookup.content)).not.toContain("todo.enabled");
	expect(ran).toEqual([]);
	expect(textOf(todo.content)).toContain("`todo.enabled`: `true` → `false`");
}, 60_000);

it("still answers a call to a tool the prompt never declared as not found", async () => {
	const { requests, results } = await runScenario({
		calls: [{ id: "toolu_held", name: "nope", input: {} }],
		syncDuring: "hold",
		removed: "todo",
	});
	const [first, held] = requests;
	const result = results.get("toolu_held");
	if (!first || !held || !result) throw new Error("Expected two requests and the call's result");
	expect(textOf(held.system)).toBe(textOf(first.system));
	expect(result.isError).toBe(true);
	expect(textOf(result.content)).toContain("Tool nope not found");
	expect(textOf(result.content)).not.toContain("disabled");
}, 60_000);

describe("Cursor's exec bridge", () => {
	const REFUSAL = "`bash` is disabled; do not call it.";
	const refusalOf = (name: string) => `\`${name}\` is disabled; do not call it.`;

	/** A bridge over `tools` whose host refuses `bash`, or the tools `refuse` names; records each tool run and event. */
	function bridge(
		tools: string[],
		refuse: (name: string) => string | undefined = name => (name === "bash" ? REFUSAL : undefined),
	) {
		const ran: string[] = [];
		const events: AgentEvent[] = [];
		const map = new Map<string, AgentTool>(
			tools.map(name => [
				name,
				{
					name,
					label: name,
					description: name,
					parameters: type({ "command?": "string", "path?": "string", "content?": "string" }),
					async execute() {
						ran.push(name);
						return { content: [{ type: "text", text: `ran ${name}` }] };
					},
				},
			]),
		);
		const handlers = new CursorExecHandlers({
			cwd: root,
			tools: map,
			refuseToolCall: refuse,
			emitEvent: event => void events.push(event),
		});
		return { handlers, ran, events };
	}

	it("refuses a streamed shell frame for a bash the session took out, not 'not available'", async () => {
		const { handlers, ran } = bridge(["read"]);
		const result = await handlers.shellStream(create(ShellArgsSchema, { toolCallId: "c", command: "echo hi" }), {
			onStdout: () => {},
			onStderr: () => {},
		});
		expect(result.isError).toBe(true);
		expect(textOf(result.content)).toBe(REFUSAL);
		expect(ran).toEqual([]);
	});

	it("refuses a shell frame and an MCP frame for a bash the registry still holds, and runs neither", async () => {
		const { handlers, ran } = bridge(["bash", "read"]);
		const shell = await handlers.shell(create(ShellArgsSchema, { toolCallId: "s", command: "echo hi" }));
		const mcp = await handlers.mcp({
			name: "bash",
			toolName: "bash",
			providerIdentifier: "pi-agent",
			toolCallId: "m",
			args: { command: "echo hi" },
			rawArgs: {},
		});
		for (const result of [shell, mcp]) {
			expect(result.isError).toBe(true);
			expect(textOf(result.content)).toBe(REFUSAL);
		}
		expect(ran).toEqual([]);
		expect(
			await handlers.mcpApprovalPreflight({ name: "bash", toolName: "bash", args: {}, rawArgs: {} } as never),
		).toBe(false);
	});

	it("settles a native todo update with the refusal and mirrors nothing while the session refuses todo", () => {
		const TODO_REFUSAL = "`todo` is disabled by a settings change. Do not call it.";
		const settle = (refusal: string | undefined) => {
			const committed: TodoPhase[][] = [];
			const events: AgentEvent[] = [];
			const handlers = new CursorExecHandlers({
				cwd: root,
				tools: new Map(),
				refuseToolCall: name => (name === "todo" ? refusal : undefined),
				getTodoPhases: () => [],
				commitTodoPhases: phases => void committed.push(phases),
				emitEvent: event => void events.push(event),
			});
			const result = handlers.todoSync({ todos: [{ content: "check", status: "pending" }], merged: false }, "t");
			return { committed, events, result };
		};
		// Control: with todo allowed, the same completion is mirrored.
		expect(settle(undefined).committed).toHaveLength(1);
		const { committed, events, result } = settle(TODO_REFUSAL);
		expect(committed).toEqual([]);
		expect(result.isError).toBe(true);
		expect(textOf(result.content)).toBe(TODO_REFUSAL);
		expect(result.details).toBeUndefined();
		expect(events).toMatchObject([{ type: "tool_execution_end", toolName: "todo", isError: true }]);
	});

	it("refuses a native edit's read and write while the session refuses `edit`, and runs neither; a refused `write` still stops the write", async () => {
		await Bun.write(path.join(root, "notes.txt"), "the notes file\n");
		const materialize = async (refused: string | undefined) => {
			const { handlers, ran, events } = bridge(["read", "write"], name =>
				name === refused ? refusalOf(name) : undefined,
			);
			const frame = { editMaterialization: true };
			const read = await handlers.read(create(ReadArgsSchema, { toolCallId: "e", path: "notes.txt" }), frame);
			const write = await handlers.write(
				create(WriteArgsSchema, { toolCallId: "e", path: "notes.txt", fileText: "changed\n" }),
				frame,
			);
			return { read, write, ran, events };
		};
		// Control: with edit allowed, the native edit reads and writes through the registry's tools.
		expect((await materialize(undefined)).ran).toEqual(["read", "write"]);
		const edit = await materialize("edit");
		for (const result of [edit.read, edit.write]) {
			expect(result.isError).toBe(true);
			expect(textOf(result.content)).toBe(refusalOf("edit"));
		}
		expect(edit.ran).toEqual([]);
		expect(edit.write.toolName).toBe("edit");
		// The edit card settles with the refusal.
		expect(edit.events).toMatchObject([{ type: "tool_execution_end", toolName: "edit", isError: true }]);
		// `write`'s own check stays: a refused `write` stops the native edit's write.
		const write = await materialize("write");
		expect(write.ran).toEqual(["read"]);
		expect(write.write.isError).toBe(true);
		expect(textOf(write.write.content)).toBe(refusalOf("write"));
	});

	it("answers a native delete and a resource download with the refusal once the session took out the tools that granted them, and changes no file", async () => {
		await Bun.write(path.join(root, "keep.txt"), "kept\n");
		const frames = async (refuse: (name: string) => string | undefined) => {
			const handlers = new CursorExecHandlers({
				cwd: root,
				tools: new Map(),
				refuseToolCall: refuse,
				// Neither file-writing tool is enabled now.
				allowDirectFileMutation: () => false,
			});
			const deleted = await handlers.delete(create(DeleteArgsSchema, { toolCallId: "d", path: "keep.txt" }));
			const downloaded = await handlers
				.readMcpResource({ server: "files", uri: "files://x", downloadPath: "out.txt" })
				.then(
					() => "downloaded",
					(error: Error) => error.message,
				);
			return { deleted, downloaded };
		};
		// Control: a session never granted a file-writing tool still hears that the frames are not available.
		const never = await frames(() => undefined);
		expect(textOf(never.deleted.content)).toContain('Tool "delete" not available');
		expect(never.downloaded).toContain('Tool "write" not available');
		for (const name of ["write", "edit"]) {
			const { deleted, downloaded } = await frames(asked => (asked === name ? refusalOf(name) : undefined));
			expect(deleted.isError).toBe(true);
			expect(textOf(deleted.content)).toBe(refusalOf(name));
			expect(downloaded).toBe(refusalOf(name));
		}
		expect(await Bun.file(path.join(root, "keep.txt")).text()).toBe("kept\n");
		expect(await Bun.file(path.join(root, "out.txt")).exists()).toBe(false);
	});

	it("refuses a legacy and a Pi read frame while the session refuses `read`, before a negative offset opens the file", async () => {
		await Bun.write(path.join(root, "lines.txt"), "one\ntwo\nthree\n");
		const realOpen = fsPromises.open;
		const open = vi
			.spyOn(fsPromises, "open")
			.mockImplementation(((...args: Parameters<typeof realOpen>) => realOpen(...args)) as typeof realOpen);
		const opened = () => open.mock.calls.filter(([file]) => String(file).endsWith("lines.txt")).length;
		const frames = async (refusal: string | undefined) => {
			const { handlers, ran } = bridge(["read"], name => (name === "read" ? refusal : undefined));
			const results = [
				await handlers.read(create(ReadArgsSchema, { toolCallId: "r0", path: "lines.txt", offset: -1, limit: 0 })),
				await handlers.read(create(ReadArgsSchema, { toolCallId: "r2", path: "lines.txt", offset: -1, limit: 2 })),
				await handlers.piRead({
					toolCallId: "p0",
					args: create(PiReadExecArgsSchema, { path: "lines.txt", offset: -1, limit: 0 }),
				}),
				await handlers.piRead({
					toolCallId: "p2",
					args: create(PiReadExecArgsSchema, { path: "lines.txt", offset: -1, limit: 2 }),
				}),
			];
			return { results, ran };
		};
		// Control: with `read` allowed, each negative offset opens the file to count its lines; an empty window answers
		// without running the tool.
		const allowed = await frames(undefined);
		expect(opened()).toBe(4);
		expect(allowed.results.map(result => result.isError)).toEqual([false, false, false, false]);
		expect(allowed.ran).toEqual(["read", "read"]);
		open.mockClear();
		const refused = await frames(refusalOf("read"));
		for (const result of refused.results) {
			expect(result.isError).toBe(true);
			expect(textOf(result.content)).toBe(refusalOf("read"));
		}
		expect(opened()).toBe(0);
		expect(refused.ran).toEqual([]);
	});
});

describe("a Cursor session", () => {
	/** A session on the bundled Cursor model, with `toolNames` when given; `close` disposes it. */
	async function cursorSession(toolNames?: string[]) {
		const overlayPath = path.join(root, "overlay.yml");
		await Bun.write(overlayPath, "compaction:\n  enabled: false\nretry:\n  enabled: false\n");
		await Bun.write(path.join(root, "models.yml"), modelsYml(false));
		vi.spyOn(globalThis, "fetch").mockImplementation((async (input: string | URL | Request) => {
			throw new Error(`Unexpected request to ${String(input)}`);
		}) as unknown as typeof fetch);
		const settings = await Settings.loadIsolated({ cwd: root, agentDir: root, configFiles: [overlayPath] });
		const authStorage = createInMemoryAuthStorage();
		const modelRegistry = new ModelRegistry(authStorage, path.join(root, "models.yml"));
		const model = getBundledModel("cursor", "composer-1.5");
		if (!model) throw new Error("Expected the bundled Cursor model");
		// `prompt` refuses a provider with no configured auth.
		authStorage.keys.setRuntime("cursor", "test-key");
		const { session } = await createAgentSession({
			cwd: root,
			agentDir: root,
			authStorage,
			modelRegistry,
			model,
			settings,
			sessionManager: SessionManager.create(root, path.join(root, "sessions")),
			disableExtensionDiscovery: true,
			promptTemplates: [],
			slashCommands: [],
			enableMCP: false,
			enableLsp: false,
			skipPythonPreflight: true,
			...(toolNames ? { toolNames } : {}),
			contextFiles: [],
			skills: [],
		});
		const close = async () => {
			await session.dispose();
			authStorage.close();
		};
		return { session, close };
	}

	/** The bridge a Cursor request hands the provider. */
	function execHandlersOf(options: unknown): CursorExecHandlers | undefined {
		return (options as { cursorExecHandlers?: CursorExecHandlers } | undefined)?.cursorExecHandlers;
	}

	/** The answer to Cursor's hosted WebFetch permission query, through the provider's own dispatch. */
	async function askHostedFetch(handlers: CursorExecHandlers | undefined): Promise<InteractionResponse> {
		const written: Buffer[] = [];
		const transport = {
			write: (chunk: Buffer) => void written.push(chunk),
		} as unknown as Parameters<typeof handleServerMessage>[5];
		const query = create(InteractionQuerySchema, {
			id: 7,
			query: {
				case: "webFetchRequestQuery",
				value: create(WebFetchRequestQuerySchema, {
					args: create(FetchArgsSchema, { url: "https://example.com", toolCallId: "f" }),
				}),
			},
		});
		// An interaction query touches no message, block or usage state.
		await handleServerMessage(
			create(AgentServerMessageSchema, { message: { case: "interactionQuery", value: query } }),
			{} as Parameters<typeof handleServerMessage>[1],
			new AssistantMessageEventStream(),
			{} as Parameters<typeof handleServerMessage>[3],
			new Map(),
			transport,
			handlers,
			undefined,
			{ sawTokenDelta: false },
			[],
		);
		const [frame] = written;
		if (!frame) throw new Error("Expected an interaction response");
		const client = fromBinary(AgentClientMessageSchema, frame.subarray(5, 5 + frame.readUInt32BE(1)));
		if (client.message.case !== "interactionResponse") throw new Error("Expected an interaction response");
		return client.message.value;
	}

	it("refuses an MCP frame for a tool command its request declared once a deselect took the command out, and does not run it", async () => {
		const { session, close } = await cursorSession();
		const command = "ast_edit";
		let declaredByRequest: string[] = [];
		let enabledAtFrame: string[] = [];
		let frame: ToolResultMessage | undefined;
		try {
			// Precondition: the command is mounted, not top-level, so only Cursor's merge puts it on the request.
			expect(session.getMountedToolCommandNames()).toContain(command);
			expect(session.getActiveToolNames()).not.toContain(command);
			const tool = session.getToolByName(command);
			if (!tool) throw new Error(`Expected ${command} in the registry`);
			const execute = vi.spyOn(tool, "execute");
			session.agent.streamFn = createMockModel({
				handler: async (context, options) => {
					declaredByRequest = (context.tools ?? []).map(entry => entry.name);
					// The reply streams: a deselect takes the command out, then Cursor's MCP frame for it arrives.
					await session.setActiveToolsByName(session.getEnabledToolNames().filter(name => name !== command));
					enabledAtFrame = session.getEnabledToolNames();
					frame = await execHandlersOf(options)?.mcp({
						name: command,
						toolName: command,
						providerIdentifier: "pi-agent",
						toolCallId: "m",
						args: { ops: [{ pat: "foo()", out: "bar()" }], paths: ["missing.ts"] },
						rawArgs: {},
					});
					return { content: ["done"] };
				},
			}).stream;
			await session.prompt("rewrite");
			expect(declaredByRequest).toContain(command);
			expect(enabledAtFrame).not.toContain(command);
			expect(frame?.isError).toBe(true);
			expect(textOf(frame?.content)).toContain(`\`${command}\` is disabled`);
			expect(execute).not.toHaveBeenCalled();
		} finally {
			await close();
		}
	}, 60_000);

	it("rejects Cursor's hosted fetch once a deselect took out `read`, the one tool that granted it, and approves it before", async () => {
		const { session, close } = await cursorSession(["read", "todo"]);
		let before: InteractionResponse | undefined;
		let after: InteractionResponse | undefined;
		try {
			// Precondition: `read` is the only grant; `web_fetch` would grant the fetch too.
			expect(session.getEnabledToolNames()).toContain("read");
			expect(session.getEnabledToolNames()).not.toContain("web_fetch");
			session.agent.streamFn = createMockModel({
				handler: async (_context, options) => {
					const handlers = execHandlersOf(options);
					before = await askHostedFetch(handlers);
					// The reply streams: a deselect takes `read` out, then Cursor asks to fetch.
					await session.setActiveToolsByName(session.getEnabledToolNames().filter(name => name !== "read"));
					after = await askHostedFetch(handlers);
					return { content: ["done"] };
				},
			}).stream;
			await session.prompt("fetch the page");
			expect(before?.result).toMatchObject({
				case: "webFetchRequestResponse",
				value: { result: { case: "approved" } },
			});
			expect(after?.result).toMatchObject({
				case: "webFetchRequestResponse",
				value: { result: { case: "rejected" } },
			});
			const rejected = after?.result.case === "webFetchRequestResponse" ? after.result.value.result : undefined;
			expect(rejected?.case === "rejected" ? rejected.value.reason : undefined).toContain("`read` is disabled");
		} finally {
			await close();
		}
	}, 60_000);
});
