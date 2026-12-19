/**
 * Contract: after an accepted refusal (the run's dispatch hold refused its request, which ends it in an error turn; a usage
 * preflight denial included) a model call starts only on explicit authority. Whatever an extension or the session's own
 * code asks for on its own starts no request and what it queued rides the person's next prompt exactly once; every
 * person entry, explicit host request, outside caller, running user command, host turn, peer IRC message and job result
 * still starts a fresh request. Requests are counted where they reach the provider: the agent's stream function and the
 * session's side stream function are the same scripted provider.
 */
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "bun:test";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { scheduler } from "node:timers/promises";
import { type } from "@oh-my-pi/omptype";
import { Agent, type AgentTool } from "@oh-my-pi/pi-agent-core";
import type { AssistantMessage, Context, ImageContent, SimpleStreamOptions, ToolCall } from "@oh-my-pi/pi-ai";
import { AssistantMessageEventStream } from "@oh-my-pi/pi-ai/utils/event-stream";
import { getBundledModel } from "@oh-my-pi/pi-catalog/models";
import { AsyncJobManager } from "@oh-my-pi/pi-coding-agent/async";
import { ModelRegistry } from "@oh-my-pi/pi-coding-agent/config/model-registry";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { ExtensionRuntime, loadExtensionFromFactory } from "@oh-my-pi/pi-coding-agent/extensibility/extensions/loader";
import { ExtensionRunner } from "@oh-my-pi/pi-coding-agent/extensibility/extensions/runner";
import type {
	ExtensionAPI,
	ExtensionCommandContext,
	ExtensionContext,
	ExtensionFactory,
} from "@oh-my-pi/pi-coding-agent/extensibility/extensions/types";
import { GoalRuntime } from "@oh-my-pi/pi-coding-agent/goals/runtime";
import { createAcpConnection } from "@oh-my-pi/pi-coding-agent/modes/acp/acp-mode";
import { runPrintMode } from "@oh-my-pi/pi-coding-agent/modes/print-mode";
import { RpcClient } from "@oh-my-pi/pi-coding-agent/modes/rpc/rpc-client";
import { initializeExtensions } from "@oh-my-pi/pi-coding-agent/modes/runtime-init";
import { MAIN_AGENT_ID } from "@oh-my-pi/pi-coding-agent/registry/agent-registry";
import { AgentSession } from "@oh-my-pi/pi-coding-agent/session/agent-session";
import type { AgentSessionConfig } from "@oh-my-pi/pi-coding-agent/session/agent-session-types";
import { AuthStorage } from "@oh-my-pi/pi-coding-agent/session/auth-storage";
import { runBtwTurn } from "@oh-my-pi/pi-coding-agent/session/btw-turn";
import { CacheWarmer } from "@oh-my-pi/pi-coding-agent/session/cache-warmer";
import { convertToLlm } from "@oh-my-pi/pi-coding-agent/session/messages";
import { SessionMaintenance } from "@oh-my-pi/pi-coding-agent/session/session-maintenance";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import { SessionMemory } from "@oh-my-pi/pi-coding-agent/session/session-memory";
import { TurnRecovery } from "@oh-my-pi/pi-coding-agent/session/turn-recovery";
import { executeAcpBuiltinSlashCommand } from "@oh-my-pi/pi-coding-agent/slash-commands/acp-builtins";
import { EventBus } from "@oh-my-pi/pi-coding-agent/utils/event-bus";
import * as imageLoading from "@oh-my-pi/pi-coding-agent/utils/image-loading";
import { removeSyncWithRetries, removeWithRetries, Snowflake } from "@oh-my-pi/pi-utils";
import { ClientSideConnection, ndJsonStream } from "@oh-my-pi/pi-utils/acp";

const MODEL = getBundledModel("anthropic", "claude-sonnet-4-5")!;
const REFUSAL = new RangeError("memory withdrawn before the request");
const DENIAL = new Error("usage limit reached for every candidate model");
const ZERO_USAGE = {
	input: 0,
	output: 0,
	cacheRead: 0,
	cacheWrite: 0,
	totalTokens: 0,
	cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
};

const EARLIER = "Earlier request";
const REFUSED = "Request the refusal ends";
const PERSON = "Next request the person typed";
const AUTOMATIC = "Automatic input after the refusal";
const HELD_TEXT = "User text an extension sent after the refusal";
const HELD_TURN = "Turn an extension asked for after the refusal";
const ENTRY = "Input of the entry under test";
const SIDE_REPLY = "## Goal\nok";
/** Compaction summarizes through the side stream function, keeps only the newest turn, and continues no run. */
const SESSION_SETTINGS = {
	"compaction.methodOrder": ["soft"],
	"compaction.keepRecentTokens": 1,
	"compaction.autoContinue": false,
};

// Scheduled continuations wait out 50-100ms settle delays through `scheduler.wait`; one macrotask hop keeps their order.
const originalSchedulerWait = scheduler.wait.bind(scheduler);

let sharedDir: string;
let sharedAuthStorage: AuthStorage;
let sharedModelRegistry: ModelRegistry;
let session: AgentSession | undefined;
let tempDir: string;

beforeAll(async () => {
	sharedDir = path.join(os.tmpdir(), `pi-refusal-authority-shared-${Snowflake.next()}`);
	fs.mkdirSync(sharedDir, { recursive: true });
	sharedAuthStorage = await AuthStorage.create(path.join(sharedDir, "auth.db"));
	sharedAuthStorage.keys.setRuntime("anthropic", "test-key");
	sharedModelRegistry = new ModelRegistry(sharedAuthStorage, path.join(sharedDir, "models.yml"));
});

afterAll(() => {
	sharedAuthStorage.close();
	removeSyncWithRetries(sharedDir);
});

beforeEach(() => {
	vi.spyOn(scheduler, "wait").mockImplementation((_delayMs, options) => originalSchedulerWait(0, options));
	tempDir = path.join(os.tmpdir(), `pi-refusal-authority-${Snowflake.next()}`);
	fs.mkdirSync(tempDir, { recursive: true });
});

afterEach(async () => {
	await session?.dispose();
	session = undefined;
	removeSyncWithRetries(tempDir);
	vi.restoreAllMocks();
	AsyncJobManager.resetForTests();
});

function assistant(content: AssistantMessage["content"], stopReason: AssistantMessage["stopReason"]): AssistantMessage {
	return {
		role: "assistant",
		content,
		api: "anthropic-messages",
		provider: "anthropic",
		model: "mock",
		usage: ZERO_USAGE,
		stopReason,
		timestamp: Date.now(),
	};
}

/** One model request as the provider received it: which stream function, and its messages serialized. */
interface ProviderRequest {
	kind: "primary" | "side";
	messages: string;
}

/**
 * The only provider of the session: the agent's stream function (`primary`) and the session's side stream function
 * (`side`, used by compaction, branch summaries and ephemeral turns). Every request it receives is recorded. A primary
 * request answers "ok"; a side request answers with a document every side caller accepts (a handoff needs its `## Goal`
 * heading). `refuseNext` makes the next primary request's dispatch hold refuse it on `owner`'s live run, as a hold's
 * refusal reaches it; `probeNext` makes it call `probe`; `serveNext` answers the next primary request itself, with the
 * options the agent gave it.
 */
class Provider {
	readonly requests: ProviderRequest[] = [];
	owner?: AgentSession;
	refuseNext = false;
	probeNext = false;
	serveNext?: (options: SimpleStreamOptions | undefined) => AssistantMessageEventStream;
	readonly primary = (_model: unknown, context: Context, options?: SimpleStreamOptions) => {
		const serve = this.serveNext;
		if (!serve) return this.#serve("primary", context);
		this.serveNext = undefined;
		this.requests.push({ kind: "primary", messages: JSON.stringify(context.messages) });
		return serve(options);
	};
	readonly side = (_model: unknown, context: Context) => this.#serve("side", context);

	sent(kind: ProviderRequest["kind"] = "primary"): string[] {
		return this.requests.filter(request => request.kind === kind).map(request => request.messages);
	}

	#serve(kind: ProviderRequest["kind"], context: Context): AssistantMessageEventStream {
		this.requests.push({ kind, messages: JSON.stringify(context.messages) });
		const stream = new AssistantMessageEventStream();
		const refuse = kind === "primary" && this.refuseNext;
		const probe = kind === "primary" && !refuse && this.probeNext;
		if (refuse) this.refuseNext = false;
		if (probe) this.probeNext = false;
		if (refuse) this.owner?.primaryRunRefusalRecorder()(REFUSAL);
		queueMicrotask(() => {
			if (refuse) {
				stream.fail(REFUSAL);
				return;
			}
			if (probe) {
				const toolCall: ToolCall = {
					type: "toolCall",
					id: `probe-${this.requests.length}`,
					name: "probe",
					arguments: {},
				};
				const partial = assistant([toolCall], "toolUse");
				stream.push({ type: "start", partial });
				stream.push({ type: "toolcall_start", contentIndex: 0, partial });
				stream.push({ type: "toolcall_end", contentIndex: 0, toolCall, partial });
				stream.push({ type: "done", reason: "toolUse", message: partial });
				return;
			}
			const message = assistant([{ type: "text", text: kind === "side" ? SIDE_REPLY : "ok" }], "stop");
			stream.push({ type: "start", partial: message });
			stream.push({ type: "done", reason: "stop", message });
		});
		return stream;
	}
}

/** How the run ends refused: its request's admission refuses it, or the usage preflight before its next request denies it. */
type Refusal = "admission" | "usage preflight";

interface Harness {
	s: AgentSession;
	provider: Provider;
	/** Every send an extension made has settled and the session is idle. */
	settle(): Promise<void>;
	/** Runs started so far (`agent_start`). */
	runs(): number;
}

async function realRunner(sessionManager: SessionManager, factory: ExtensionFactory): Promise<ExtensionRunner> {
	const runtime = new ExtensionRuntime();
	const extension = await loadExtensionFromFactory(factory, tempDir, new EventBus(), runtime, "test-extension");
	return new ExtensionRunner([extension], runtime, tempDir, sessionManager, sharedModelRegistry);
}

async function startSession(
	options: { refusal?: Refusal; extension?: ExtensionFactory; config?: Partial<AgentSessionConfig> } = {},
): Promise<Harness> {
	const refusal = options.refusal ?? "admission";
	const provider = new Provider();
	let deny = false;
	const tools: AgentTool[] = [];
	if (refusal === "usage preflight") {
		tools.push({
			name: "probe",
			label: "probe",
			description: "probe",
			parameters: type({}),
			execute: async () => {
				deny = true;
				return { content: [{ type: "text", text: "probed" }] };
			},
		});
		vi.spyOn(TurnRecovery.prototype, "maybeApplyUsageAwareFallback").mockImplementation(
			async (_signal, _confirmer, onDenial) => {
				if (!deny) return false;
				deny = false;
				onDenial?.(DENIAL);
				throw DENIAL;
			},
		);
	}
	const sessionManager = SessionManager.inMemory(tempDir);
	const extensionRunner = options.extension ? await realRunner(sessionManager, options.extension) : undefined;
	const s = new AgentSession({
		agent: new Agent({
			getApiKey: () => "test-key",
			initialState: { model: MODEL, systemPrompt: ["Test"], tools },
			streamFn: provider.primary,
			convertToLlm,
		}),
		sessionManager,
		settings: Settings.isolated({
			...SESSION_SETTINGS,
			"retry.usageAwareFallback": refusal === "usage preflight",
		}),
		modelRegistry: sharedModelRegistry,
		sideStreamFn: provider.side,
		extensionRunner,
		...options.config,
	});
	session = s;
	provider.owner = s;
	const sends: Promise<unknown>[] = [];
	if (extensionRunner) {
		await initializeExtensions(s, {
			reportSendError: () => {},
			reportRuntimeError: () => {},
			trackExtensionSend: task => sends.push(task),
		});
	}
	let runs = 0;
	s.subscribe(event => {
		if (event.type === "agent_start") runs++;
	});
	return {
		s,
		provider,
		settle: async () => {
			await Promise.allSettled(sends);
			await s.waitForIdle();
		},
		runs: () => runs,
	};
}

/** The prompt a person submits: the SDK's explicit entry. */
async function personPrompt(h: Harness, text = PERSON): Promise<void> {
	await h.s.prompt(text, { origin: "outside" });
	await h.settle();
}

/**
 * An answered request, then one the refusal ends. Returns how many requests the provider has received once that run
 * ended: whatever starts a request after it shows above this count.
 */
async function refuseRun(h: Harness, refusal: Refusal = "admission", beforeRefusal?: () => void): Promise<number> {
	await personPrompt(h, EARLIER);
	beforeRefusal?.();
	const before = h.provider.requests.length;
	if (refusal === "admission") h.provider.refuseNext = true;
	else h.provider.probeNext = true;
	await h.s.prompt(REFUSED, { origin: "outside" });
	await h.settle();
	return before + 1;
}

/** The refused run ended in an error turn, the run's record of the refusal or denial. */
function expectRefused(h: Harness): void {
	expect(
		h.s.agent.state.messages.some(message => message.role === "assistant" && message.stopReason === "error"),
	).toBe(true);
}

/** How often each text occurs in the last of `sent`. */
function lastRequestCounts(sent: readonly string[], texts: string[]): number[] {
	const last = sent.at(-1) ?? "";
	return texts.map(text => last.split(text).length - 1);
}

const mentions = (sent: readonly string[], text: string): boolean => sent.some(messages => messages.includes(text));

/** The first user message the branch holds: a branch-summary target behind the refused run. */
function earlierEntryId(s: AgentSession): string {
	const entry = s.sessionManager
		.getBranch()
		.find(candidate => candidate.type === "message" && candidate.message.role === "user");
	if (!entry) throw new Error("Expected a user entry on the branch");
	return entry.id;
}

/** What a row of the automatic-source table can reach when it fires. */
interface Reach {
	pi: ExtensionAPI;
	/** The `agent_end` listener's context. */
	ctx: ExtensionContext;
	/** A command context the extension kept from a command the person ran before the refusal. */
	command: ExtensionCommandContext;
	s: AgentSession;
}

interface AutomaticRow {
	name: string;
	call: (reach: Reach) => unknown;
	/** The input it queued or appended, which the person's next prompt carries once. */
	carries?: string;
	/** What its call settles with once held. */
	settles?: (outcome: PromiseSettledResult<unknown>) => void;
}

const custom = { customType: "automatic-input", content: AUTOMATIC, display: false };
const visibleUserCustom = {
	customType: "automatic-input",
	content: AUTOMATIC,
	display: true,
	attribution: "user" as const,
};

/** A held side call rejects with the hold's reason. */
const heldSideCall = (outcome: PromiseSettledResult<unknown>) => {
	expect(outcome.status).toBe("rejected");
	if (outcome.status === "rejected") expect(String(outcome.reason)).toContain("waits for your next request");
};
const rejects = (outcome: PromiseSettledResult<unknown>) => expect(outcome.status).toBe("rejected");
/** A held prompt is kept queued for the next explicit request: the call settles, and no run starts. */
const keepsPrompt = (outcome: PromiseSettledResult<unknown>) => expect(outcome.status).toBe("fulfilled");

const SEND_MESSAGE_DELIVERIES = [undefined, "steer", "followUp", "nextTurn"] as const;

/** Every extension and session API that can start a model call, called when nothing gave it authority. */
const AUTOMATIC_ROWS: AutomaticRow[] = [
	{ name: "pi.sendUserMessage", call: ({ pi }) => pi.sendUserMessage(AUTOMATIC), carries: AUTOMATIC },
	...(["followUp", "steer", "aside"] as const).map((deliverAs): AutomaticRow => ({
		name: `pi.sendUserMessage deliverAs ${deliverAs}`,
		call: ({ pi }) => pi.sendUserMessage(AUTOMATIC, { deliverAs }),
		carries: AUTOMATIC,
	})),
	...SEND_MESSAGE_DELIVERIES.flatMap(deliverAs =>
		[false, true].map((triggerTurn): AutomaticRow => ({
			name: `pi.sendMessage deliverAs ${deliverAs ?? "default"}${triggerTurn ? " with triggerTurn" : ""}`,
			call: ({ pi }) => pi.sendMessage(custom, { deliverAs, triggerTurn }),
			carries: AUTOMATIC,
		})),
	),
	{
		name: "pi.sendMessage deliverAs aside",
		call: ({ pi }) => pi.sendMessage(custom, { deliverAs: "aside" }),
		carries: AUTOMATIC,
	},
	...(
		[
			{ deliverAs: undefined, triggerTurn: true },
			{ deliverAs: "steer", triggerTurn: false },
			{ deliverAs: "followUp", triggerTurn: false },
			{ deliverAs: "nextTurn", triggerTurn: true },
			{ deliverAs: "aside", triggerTurn: false },
		] as const
	).map(({ deliverAs, triggerTurn }): AutomaticRow => ({
		name: `pi.sendMessage visible and user-attributed, deliverAs ${deliverAs ?? "default"}${triggerTurn ? " with triggerTurn" : ""}`,
		call: ({ pi }) => pi.sendMessage(visibleUserCustom, { deliverAs, triggerTurn }),
		carries: AUTOMATIC,
	})),
	{
		name: "pi.sendMessage with origin inside and triggerTurn",
		call: ({ pi }) => pi.sendMessage(custom, { triggerTurn: true, origin: "inside" }),
		carries: AUTOMATIC,
	},
	{ name: "ctx.compact", call: ({ ctx }) => ctx.compact(), settles: heldSideCall },
	{
		name: "ctx.runEphemeralTurn",
		call: ({ ctx }) => ctx.runEphemeralTurn?.({ promptText: AUTOMATIC }),
		settles: rejects,
	},
	{
		name: "a kept command context's compact",
		call: ({ command }) => command.compact(),
		settles: heldSideCall,
	},
	{
		name: "a kept command context's navigateTree with summarize",
		call: ({ command, s }) => command.navigateTree(earlierEntryId(s), { summarize: true }),
		settles: heldSideCall,
	},
	{
		name: "session.prompt with origin inside",
		call: ({ s }) => s.prompt(AUTOMATIC, { origin: "inside" }),
		carries: AUTOMATIC,
		settles: keepsPrompt,
	},
	{
		name: "session.prompt with no marking",
		call: ({ s }) => s.prompt(AUTOMATIC),
		carries: AUTOMATIC,
		settles: keepsPrompt,
	},
	{
		name: "session.prompt synthetic",
		call: ({ s }) => s.prompt(AUTOMATIC, { synthetic: true }),
		carries: AUTOMATIC,
		settles: keepsPrompt,
	},
	{ name: "session.steer with no marking", call: ({ s }) => s.steer(AUTOMATIC), carries: AUTOMATIC },
	{
		name: "session.steer with origin inside",
		call: ({ s }) => s.steer(AUTOMATIC, undefined, { origin: "inside" }),
		carries: AUTOMATIC,
	},
	{ name: "session.followUp with no marking", call: ({ s }) => s.followUp(AUTOMATIC), carries: AUTOMATIC },
	{
		name: "session.followUp synthetic",
		call: ({ s }) => s.followUp(AUTOMATIC, undefined, { synthetic: true }),
		carries: AUTOMATIC,
	},
	{
		// A custom prompt without authority is not dispatched: its caller (a goal continuation, a skill) sends it again.
		name: "session.promptCustomMessage with no marking",
		call: ({ s }) => s.promptCustomMessage(custom),
		settles: outcome => expect(outcome).toEqual({ status: "fulfilled", value: false }),
	},
	{
		name: "session.queueDeferredMessage",
		call: ({ s }) =>
			s.queueDeferredMessage({ role: "custom", ...custom, attribution: "agent", timestamp: Date.now() }),
		carries: AUTOMATIC,
	},
	{ name: "session.compact with no marking", call: ({ s }) => s.compact(), settles: heldSideCall },
	{
		name: "session.navigateTree with summarize and no marking",
		call: ({ s }) => s.navigateTree(earlierEntryId(s), { summarize: true }),
		settles: heldSideCall,
	},
	{
		name: "session.runEphemeralTurn with no marking",
		call: ({ s }) => s.runEphemeralTurn({ promptText: AUTOMATIC }),
		settles: rejects,
	},
];

/**
 * A session whose extension keeps the context of `/keep-context` and, on the `agent_end` of the run `arm()` marks next,
 * calls `fire` from the listener or from a timer it sets there. `fired` settles with what that call returned.
 */
async function startWithListener(
	via: "listener" | "timer",
	fire: (reach: Reach) => unknown,
	refusal: Refusal = "admission",
) {
	const fired = Promise.withResolvers<{ result: unknown }>();
	const live: { session?: AgentSession; command?: ExtensionCommandContext; armed: boolean } = { armed: false };
	const h = await startSession({
		refusal,
		extension: pi => {
			pi.registerCommand("keep-context", {
				handler: async (_args, ctx) => {
					live.command = ctx;
				},
			});
			pi.on("agent_end", (_event, ctx) => {
				if (!live.armed) return;
				live.armed = false;
				const call = () => {
					try {
						fired.resolve({ result: fire({ pi, ctx, command: live.command!, s: live.session! }) });
					} catch (error) {
						fired.resolve({ result: Promise.reject(error) });
					}
				};
				// A real timer: what differs is the async context and the idle state it fires in, not the delay.
				if (via === "timer") setTimeout(call, 0);
				else call();
			});
		},
	});
	live.session = h.s;
	await h.s.prompt("/keep-context", { origin: "outside" });
	return { h, fired: fired.promise, arm: () => (live.armed = true) };
}

describe("automatic sources after an accepted refusal", () => {
	describe.each(["listener", "timer"] as const)("called from an agent_end %s", via => {
		// Failure mode: an extension or the session's own code starts a model call after the refusal, or the input it
		// queued is lost or delivered twice instead of riding the person's next prompt once.
		it.each(AUTOMATIC_ROWS)("$name starts no model call", async row => {
			const { h, fired, arm } = await startWithListener(via, row.call);
			const afterRefusal = await refuseRun(h, "admission", arm);
			const [outcome] = await Promise.allSettled([(await fired).result]);
			await h.settle();

			expect(h.provider.requests.length).toBe(afterRefusal);
			expectRefused(h);
			row.settles?.(outcome!);
			if (!row.carries) return;

			const runs = h.runs();
			await personPrompt(h);
			expect(h.runs() - runs).toBe(1);
			expect(lastRequestCounts(h.provider.sent(), [row.carries])).toEqual([1]);
		});
	});

	// Failure mode: a usage preflight denial ends the run with the same refusal, but the hold reads only admission
	// refusals, so automatic input after it still starts a model call.
	it.each(
		AUTOMATIC_ROWS.filter(row =>
			[
				"pi.sendUserMessage",
				"pi.sendMessage deliverAs default with triggerTurn",
				"ctx.compact",
				"ctx.runEphemeralTurn",
				"session.prompt with origin inside",
			].includes(row.name),
		),
	)("$name starts no model call after a usage preflight denial", async row => {
		const { h, fired, arm } = await startWithListener("listener", row.call, "usage preflight");
		const afterRefusal = await refuseRun(h, "usage preflight", arm);
		const [outcome] = await Promise.allSettled([(await fired).result]);
		await h.settle();

		expect(h.provider.requests.length).toBe(afterRefusal);
		expectRefused(h);
		row.settles?.(outcome!);
		if (!row.carries) return;

		await personPrompt(h);
		expect(lastRequestCounts(h.provider.sent(), [row.carries])).toEqual([1]);
	});
});

/** Held input of both carriers: user text kept as a withheld follow-up, and a turn kept as a pending next-turn message. */
async function seedHeld(h: Harness): Promise<number> {
	await h.s.sendUserMessage(HELD_TEXT);
	await h.s.sendCustomMessage({ customType: "held-turn", content: HELD_TURN, display: false }, { triggerTurn: true });
	await h.settle();
	return h.provider.requests.length;
}

/**
 * How an entry's run treats the held input: `explicit` starts a run that carries it once, `own` starts a run with its
 * own input only, `side` starts a side request (compaction, branch summary, ephemeral turn) and no run.
 */
type EntryClass = "explicit" | "own" | "side";

interface EntryRow {
	name: string;
	kind: EntryClass;
	/** Runs the entry once the refusal is accepted and the held input waits. */
	enter: (h: Harness) => Promise<unknown>;
	/** Whether the entry's own input text is {@link ENTRY}. */
	sendsEntry?: boolean;
	extension?: ExtensionFactory;
	config?: () => Partial<AgentSessionConfig>;
}

/** What the requests an entry started (`fresh`) must show for its class. */
function expectFreshRequests(kind: EntryClass, fresh: readonly ProviderRequest[], sendsEntry: boolean): void {
	const primary = fresh.filter(request => request.kind === "primary").map(request => request.messages);
	if (kind === "side") {
		expect(fresh.filter(request => request.kind === "side").length).toBeGreaterThan(0);
		expect(primary).toHaveLength(0);
		return;
	}
	expect(primary.length).toBeGreaterThan(0);
	if (sendsEntry) expect(mentions(primary, ENTRY)).toBe(true);
	if (kind === "own") expect([mentions(primary, HELD_TEXT), mentions(primary, HELD_TURN)]).toEqual([false, false]);
}

async function expectEntryAuthority(h: Harness, row: EntryRow, afterSeed: number): Promise<void> {
	const runs = h.runs();
	await row.enter(h);
	await h.settle();
	expectFreshRequests(row.kind, h.provider.requests.slice(afterSeed), row.sendsEntry ?? false);
	if (row.kind !== "side") expect(h.runs() - runs).toBe(1);
	if (row.kind !== "explicit") await personPrompt(h);
	expect(lastRequestCounts(h.provider.sent(), [HELD_TEXT, HELD_TURN])).toEqual([1, 1]);
}

/** A client of the session over an in-process ACP connection, as the ACP mode serves it. */
async function acpPrompt(s: AgentSession, text: string): Promise<void> {
	const clientToAgent = new TransformStream<Uint8Array>();
	const agentToClient = new TransformStream<Uint8Array>();
	const client = new ClientSideConnection(
		() => ({
			requestPermission: async () => ({ outcome: { outcome: "selected", optionId: "allow_once" } }),
			sessionUpdate: async () => {},
		}),
		ndJsonStream(clientToAgent.writable, agentToClient.readable),
	);
	const server = createAcpConnection(ndJsonStream(agentToClient.writable, clientToAgent.readable), async () => s);
	try {
		await client.initialize({ protocolVersion: 1, clientCapabilities: {} });
		const { sessionId } = await client.newSession({ cwd: s.sessionManager.getCwd(), mcpServers: [] });
		await client.prompt({ sessionId, prompt: [{ type: "text", text }] });
		await s.waitForIdle();
	} finally {
		await clientToAgent.writable.close();
		await server.closed;
		await agentToClient.writable.close();
		await client.closed;
	}
}

/** The runtime the ACP and print modes hand a builtin slash command. */
function slashRuntime(s: AgentSession) {
	return {
		session: s,
		sessionManager: s.sessionManager,
		settings: s.settings,
		cwd: s.sessionManager.getCwd(),
		output: () => {},
		// The ACP and print modes hand their builtin commands the client's origin.
		origin: "outside" as const,
		refreshCommands: () => {},
		reloadPlugins: async () => {},
	};
}

const entryTurn = { customType: "entry-turn", content: ENTRY, display: false };

/** A user command whose handler runs `act` with the extension API and its own context. */
const commandExtension =
	(act: (pi: ExtensionAPI, ctx: ExtensionCommandContext, s: () => AgentSession) => unknown): ExtensionFactory =>
	pi => {
		pi.registerCommand("act", {
			handler: async (_args, ctx) => {
				await act(pi, ctx, () => session!);
			},
		});
	};

const ENTRY_ROWS: EntryRow[] = [
	{
		name: "an SDK prompt",
		kind: "explicit",
		sendsEntry: true,
		enter: h => h.s.prompt(ENTRY, { origin: "outside" }),
	},
	{
		name: "an SDK steer",
		kind: "explicit",
		sendsEntry: true,
		enter: h => h.s.steer(ENTRY, undefined, { origin: "outside" }),
	},
	{
		name: "an SDK follow-up",
		kind: "explicit",
		sendsEntry: true,
		enter: h => h.s.followUp(ENTRY, undefined, { origin: "outside" }),
	},
	{
		name: "an SDK custom prompt (skills, collab prompts)",
		kind: "explicit",
		sendsEntry: true,
		enter: h =>
			h.s.promptCustomMessage(
				{ customType: "entry-prompt", content: ENTRY, display: true, attribution: "user" },
				{ origin: "outside" },
			),
	},
	{
		name: "a print-mode prompt",
		kind: "explicit",
		sendsEntry: true,
		enter: h => runPrintMode(h.s, { mode: "text", initialMessage: ENTRY }),
	},
	{
		name: "an ACP prompt",
		kind: "explicit",
		sendsEntry: true,
		enter: h => acpPrompt(h.s, ENTRY),
	},
	{ name: "the operator's continue", kind: "explicit", enter: h => h.s.resume() },
	{ name: "a retry", kind: "explicit", enter: h => h.s.retry() },
	{
		name: "an outside custom message with triggerTurn",
		kind: "own",
		sendsEntry: true,
		enter: h => h.s.sendCustomMessage(entryTurn, { triggerTurn: true, origin: "outside" }),
	},
	{
		name: "an outside next-turn message with triggerTurn",
		kind: "own",
		sendsEntry: true,
		enter: h => h.s.sendCustomMessage(entryTurn, { deliverAs: "nextTurn", triggerTurn: true, origin: "outside" }),
	},
	{
		name: "outside user text",
		kind: "own",
		sendsEntry: true,
		enter: h => h.s.sendUserMessage(ENTRY, { origin: "outside" }),
	},
	{
		name: "a turn a typed slash command asks for while it runs",
		kind: "own",
		sendsEntry: true,
		extension: commandExtension(pi => pi.sendMessage(entryTurn, { triggerTurn: true })),
		enter: h => h.s.prompt("/act", { origin: "outside" }),
	},
	{
		name: "user text a typed slash command sends while it runs",
		kind: "own",
		sendsEntry: true,
		extension: commandExtension(pi => pi.sendUserMessage(ENTRY)),
		enter: h => h.s.prompt("/act", { origin: "outside" }),
	},
	{
		name: "a next-turn turn a typed slash command asks for while it runs",
		kind: "own",
		sendsEntry: true,
		extension: commandExtension(pi => pi.sendMessage(entryTurn, { deliverAs: "nextTurn", triggerTurn: true })),
		enter: h => h.s.prompt("/act", { origin: "outside" }),
	},
	{
		name: "agent-attributed user text a typed slash command sends while it runs",
		kind: "own",
		sendsEntry: true,
		extension: commandExtension((_pi, _ctx, s) => s().sendUserMessage(ENTRY, { attribution: "agent" })),
		enter: h => h.s.prompt("/act", { origin: "outside" }),
	},
	{
		name: "a custom follow-up prompt a typed slash command queues while it runs",
		kind: "own",
		sendsEntry: true,
		extension: commandExtension((_pi, _ctx, s) =>
			s().promptCustomMessage(
				{ customType: "entry-prompt", content: ENTRY, display: true, attribution: "user" },
				{ streamingBehavior: "followUp" },
			),
		),
		enter: h => h.s.prompt("/act", { origin: "outside" }),
	},
	{
		name: "an outside agent-attributed custom follow-up with triggerTurn",
		kind: "own",
		sendsEntry: true,
		enter: h =>
			h.s.sendCustomMessage(
				{ ...entryTurn, attribution: "agent" },
				{ deliverAs: "followUp", triggerTurn: true, origin: "outside" },
			),
	},
	{
		name: "a host turn (subagent assignment, /compress round)",
		kind: "own",
		sendsEntry: true,
		enter: h =>
			h.s.prompt(ENTRY, {
				attribution: "agent",
				origin: "inside",
				hostTurn: true,
				runCommands: false,
				throwOnDrop: true,
			}),
	},
	{
		name: "a peer IRC message",
		kind: "own",
		sendsEntry: true,
		enter: h => h.s.deliverIrcMessage({ id: "peer-entry", from: "peer", to: "main", body: ENTRY, ts: Date.now() }),
	},
	{
		name: "a job result",
		kind: "own",
		sendsEntry: true,
		config: () => {
			const manager = new AsyncJobManager({});
			AsyncJobManager.setInstance(manager);
			return { agentId: MAIN_AGENT_ID, asyncJobManager: manager };
		},
		enter: async h => {
			const manager = AsyncJobManager.instance();
			if (!manager) throw new Error("Expected a job manager");
			const ended = Promise.withResolvers<void>();
			const unsubscribe = h.s.subscribe(event => {
				if (event.type === "agent_end") ended.resolve();
			});
			try {
				manager.register("bash", "entry job", async () => ENTRY, { id: "entry-job", ownerId: MAIN_AGENT_ID });
				await manager.waitForOwnerJobs(MAIN_AGENT_ID);
				await manager.drainDeliveries({ filter: { ownerId: MAIN_AGENT_ID } });
				await ended.promise;
			} finally {
				unsubscribe();
			}
		},
	},
	{
		name: "/compact",
		kind: "side",
		enter: h => executeAcpBuiltinSlashCommand("/compact", slashRuntime(h.s)),
	},
	{
		name: "/handoff",
		kind: "side",
		enter: h => executeAcpBuiltinSlashCommand("/handoff", slashRuntime(h.s)),
	},
	{
		name: "an SDK compaction with origin outside",
		kind: "side",
		enter: h => h.s.compact(undefined, { origin: "outside" }),
	},
	{
		name: "an SDK handoff with origin outside",
		kind: "side",
		enter: h => h.s.handoff(undefined, { origin: "outside" }),
	},
	{
		name: "an SDK branch summary with origin outside",
		kind: "side",
		enter: h => h.s.navigateTree(earlierEntryId(h.s), { summarize: true, origin: "outside" }),
	},
	{
		name: "/btw",
		kind: "side",
		enter: h =>
			runBtwTurn(h.s, {
				question: ENTRY,
				conversationKey: "btw:entry",
				onTextDelta: () => {},
				signal: new AbortController().signal,
			}),
	},
	{
		name: "a compaction a typed slash command asks for while it runs",
		kind: "side",
		extension: commandExtension((_pi, ctx) => ctx.compact()),
		enter: h => h.s.prompt("/act", { origin: "outside" }),
	},
	{
		name: "a branch summary a typed slash command asks for while it runs",
		kind: "side",
		extension: commandExtension((_pi, ctx, s) => ctx.navigateTree(earlierEntryId(s()), { summarize: true })),
		enter: h => h.s.prompt("/act", { origin: "outside" }),
	},
	{
		name: "an ephemeral turn a typed slash command runs while it runs",
		kind: "side",
		extension: commandExtension((_pi, ctx) => ctx.runEphemeralTurn?.({ promptText: ENTRY })),
		enter: h => h.s.prompt("/act", { origin: "outside" }),
	},
];

describe("person and host entries after an accepted refusal", () => {
	// Failure mode: the hold also stops an entry that carries authority (a person, an explicit host request, outside
	// input, a running user command, a host turn, a peer IRC message, a job result), or that entry's run takes along
	// held input it has no authority over, or a side call carries it, or the held input is lost or delivered twice.
	it.each(ENTRY_ROWS)("$name starts a fresh model request ($kind)", async row => {
		const h = await startSession({ extension: row.extension, config: row.config?.() });
		const afterRefusal = await refuseRun(h);
		expectRefused(h);
		const afterSeed = await seedHeld(h);
		expect(afterSeed).toBe(afterRefusal);

		await expectEntryAuthority(h, row, afterSeed);
	});
});

/**
 * The RPC agent `runRpcMode` serves over stdio, with the provider of {@link Provider} logging each request to
 * `requests.jsonl` under `REFUSAL_RPC_DIR`: its second primary request is refused. Once that refused run ends it holds
 * input of both carriers, as {@link seedHeld} does: the turn first, then the user text, whose `queue_update` tells the
 * client both are in place. `runRpcMode` owns stdout and exits the process, so it runs as a child, evaluated from the
 * package directory so its imports resolve.
 */
const RPC_AGENT = `
import * as fs from "node:fs";
import * as path from "node:path";
import { Agent } from "@oh-my-pi/pi-agent-core";
import { AssistantMessageEventStream } from "@oh-my-pi/pi-ai/utils/event-stream";
import { getBundledModel } from "@oh-my-pi/pi-catalog/models";
import { ModelRegistry } from "@oh-my-pi/pi-coding-agent/config/model-registry";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { runRpcMode } from "@oh-my-pi/pi-coding-agent/modes/rpc/rpc-mode";
import { AgentSession } from "@oh-my-pi/pi-coding-agent/session/agent-session";
import { AuthStorage } from "@oh-my-pi/pi-coding-agent/session/auth-storage";
import { convertToLlm } from "@oh-my-pi/pi-coding-agent/session/messages";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";

const dir = process.env.REFUSAL_RPC_DIR;
const record = request => fs.appendFileSync(path.join(dir, "requests.jsonl"), JSON.stringify(request) + "\\n");
const refusal = new RangeError("memory withdrawn before the request");
const authStorage = await AuthStorage.create(":memory:");
authStorage.keys.setRuntime("anthropic", "test-key");
const modelRegistry = new ModelRegistry(authStorage, path.join(dir, "models.yml"));
let primaryRequests = 0;
const serve = kind => (_model, context, options) => {
	const refuse = kind === "primary" && primaryRequests++ === 1;
	record({ kind, messages: JSON.stringify(context.messages) });
	const stream = new AssistantMessageEventStream();
	if (refuse) session.primaryRunRefusalRecorder()(refusal);
	queueMicrotask(() => {
		if (refuse) {
			stream.fail(refusal);
			return;
		}
		const message = {
			role: "assistant",
			content: [{ type: "text", text: kind === "side" ? ${JSON.stringify(SIDE_REPLY)} : "ok" }],
			api: "anthropic-messages",
			provider: "anthropic",
			model: "mock",
			usage: ${JSON.stringify(ZERO_USAGE)},
			stopReason: "stop",
			timestamp: Date.now(),
		};
		stream.push({ type: "start", partial: message });
		stream.push({ type: "done", reason: "stop", message });
	});
	return stream;
};
const session = new AgentSession({
	agent: new Agent({
		getApiKey: () => "test-key",
		initialState: { model: getBundledModel("anthropic", "claude-sonnet-4-5"), systemPrompt: ["Test"], tools: [] },
		streamFn: serve("primary"),
		convertToLlm,
	}),
	sessionManager: SessionManager.inMemory(dir),
	settings: Settings.isolated(${JSON.stringify(SESSION_SETTINGS)}),
	modelRegistry,
	sideStreamFn: serve("side"),
});
let seeded = false;
session.subscribe(event => {
	if (seeded || event.type !== "agent_end") return;
	const last = session.agent.state.messages.at(-1);
	if (last?.role !== "assistant" || last.stopReason !== "error") return;
	seeded = true;
	void (async () => {
		await session.waitForIdle();
		await session.sendCustomMessage(
			{ customType: "held-turn", content: ${JSON.stringify(HELD_TURN)}, display: false },
			{ triggerTurn: true },
		);
		await session.sendUserMessage(${JSON.stringify(HELD_TEXT)});
	})();
});
await runRpcMode(session);
`;

interface RpcRow {
	name: string;
	kind: EntryClass;
	sendsEntry?: boolean;
	enter: (rpc: RpcClient) => Promise<unknown>;
}

/** Sends a command that starts a run without a `prompt_result` of its own, and waits for that run to end. */
async function rpcRun(rpc: RpcClient, send: () => Promise<unknown>): Promise<void> {
	const ended = rpc.waitForIdle();
	await send();
	await ended;
}

const RPC_ROWS: RpcRow[] = [
	{ name: "prompt", kind: "explicit", sendsEntry: true, enter: rpc => rpc.promptAndWait(ENTRY) },
	{ name: "steer", kind: "explicit", sendsEntry: true, enter: rpc => rpcRun(rpc, () => rpc.steer(ENTRY)) },
	{ name: "follow_up", kind: "explicit", sendsEntry: true, enter: rpc => rpcRun(rpc, () => rpc.followUp(ENTRY)) },
	{ name: "compact", kind: "side", enter: rpc => rpc.compact() },
	{ name: "handoff", kind: "side", enter: rpc => rpc.handoff() },
	{
		name: "navigate_tree with summarize",
		kind: "side",
		enter: async rpc => {
			const { entries } = await rpc.getEntries();
			const earlier = entries.find(entry => entry.type === "message" && entry.message.role === "user");
			if (!earlier) throw new Error("Expected a user entry");
			return rpc.navigateTree(earlier.id, { summarize: true });
		},
	},
	{
		name: "btw",
		kind: "side",
		enter: async rpc => {
			const answered = Promise.withResolvers<void>();
			const unsubscribe = rpc.onBtwRecord(record => {
				if (record.status !== "running") answered.resolve();
			});
			try {
				await rpc.btw(ENTRY);
				await answered.promise;
			} finally {
				unsubscribe();
			}
		},
	},
];

describe("RPC entries after an accepted refusal", () => {
	let client: RpcClient | undefined;
	let rpcDir: string | undefined;

	afterEach(async () => {
		await client?.stop();
		client = undefined;
		if (rpcDir) await removeWithRetries(rpcDir);
		rpcDir = undefined;
	});

	// Failure mode: the RPC handler of a person's prompt, steer, follow-up or continue, or of an explicit compaction,
	// handoff, branch summary or /btw, passes no authority, so the hold stops it, or its run leaves the held input behind.
	it.each(RPC_ROWS)(
		"RPC $name starts a fresh model request ($kind)",
		async row => {
			const dir = fs.mkdtempSync(path.join(os.tmpdir(), "omp-refusal-rpc-"));
			rpcDir = dir;
			const log = path.join(dir, "requests.jsonl");
			fs.writeFileSync(log, "");
			const rpc = new RpcClient({
				command: () => [process.execPath, "-e", RPC_AGENT],
				cwd: path.join(import.meta.dir, ".."),
				env: { REFUSAL_RPC_DIR: dir, PI_CODING_AGENT_DIR: dir, PI_NO_TITLE: "1" },
			});
			client = rpc;
			const requests = () =>
				fs
					.readFileSync(log, "utf8")
					.split("\n")
					.filter(Boolean)
					.map(line => JSON.parse(line) as ProviderRequest);
			const held = Promise.withResolvers<void>();
			rpc.onSessionEvent(event => {
				if (
					event.type === "queue_update" &&
					[...event.steering, ...event.followUp].some(text => text.includes(HELD_TEXT))
				)
					held.resolve();
			});
			await rpc.start();
			await rpc.promptAndWait(EARLIER);
			await expect(rpc.promptAndWait(REFUSED)).rejects.toThrow(REFUSAL.message);
			await held.promise;
			const afterSeed = requests().length;
			expect(afterSeed).toBe(2);

			await row.enter(rpc);
			expectFreshRequests(row.kind, requests().slice(afterSeed), row.sendsEntry ?? false);
			if (row.kind !== "explicit") await rpc.promptAndWait(PERSON);
			const primary = requests()
				.filter(request => request.kind === "primary")
				.map(request => request.messages);
			expect(lastRequestCounts(primary, [HELD_TEXT, HELD_TURN])).toEqual([1, 1]);
		},
		60_000,
	);
});

describe("side calls while a run that accepted its refusal unwinds", () => {
	/**
	 * A run whose usage check denies its second request (after its tool call) and records the denial on the live run,
	 * then holds the run open (unwinding) until `unwind` resolves. Resolves once the denial is recorded.
	 */
	async function startUnwindingRefusedRun(
		options: { config?: Partial<AgentSessionConfig>; beforeDenial?: () => void } = {},
	) {
		const h = await startSession({ refusal: "usage preflight", config: options.config });
		const denied = Promise.withResolvers<void>();
		const unwind = Promise.withResolvers<void>();
		let denyNext = false;
		h.s.subscribe(event => {
			if (event.type === "tool_execution_end") denyNext = true;
		});
		vi.spyOn(TurnRecovery.prototype, "maybeApplyUsageAwareFallback").mockImplementation(
			async (_signal, _confirmer, onDenial) => {
				if (!denyNext) return false;
				denyNext = false;
				options.beforeDenial?.();
				onDenial?.(DENIAL);
				denied.resolve();
				await unwind.promise;
				throw DENIAL;
			},
		);
		await personPrompt(h, EARLIER);
		h.provider.probeNext = true;
		const running = h.s.prompt(REFUSED, { origin: "outside" }).catch(() => {});
		await denied.promise;
		return { h, running, unwind };
	}

	// Failure mode: the side-call hold reads only the ended run's refusal, which is not in force while the refused run
	// still unwinds, so an unmarked side turn reaches the side stream.
	it("sends no unmarked ephemeral turn while the refused run unwinds", async () => {
		const { h, running, unwind } = await startUnwindingRefusedRun();
		const sideBefore = h.provider.sent("side").length;
		const [outcome] = await Promise.allSettled([h.s.runEphemeralTurn({ promptText: AUTOMATIC, tools: false })]);
		unwind.resolve();
		await running;
		await h.settle();

		expect(h.provider.sent("side").length - sideBefore).toBe(0);
		expect(outcome).toMatchObject({ status: "rejected" });
	});

	// The same for an unmarked compaction, which aborts the run it interrupts. Failure mode: it passes its entry while
	// the refused run unwinds, and the abort drops that run's refusal before the compaction sends.
	it("sends no unmarked compaction while the refused run unwinds", async () => {
		const { h, running, unwind } = await startUnwindingRefusedRun();
		const sideBefore = h.provider.sent("side").length;
		const compacting = h.s.compact().then(
			() => ({ status: "fulfilled" as const }),
			(reason: unknown) => ({ status: "rejected" as const, reason }),
		);
		await scheduler.yield();
		unwind.resolve();
		const outcome = await compacting;
		await running;
		await h.settle();

		expect(h.provider.sent("side").length - sideBefore).toBe(0);
		expect(outcome.status).toBe("rejected");
	});

	// An abort of the run that accepted its refusal, while it unwinds, keeps that refusal in force: what the session
	// would start on its own afterwards waits, and the next explicit input carries it once. Failure mode: the abort
	// replaces the live run's state without its refusal, and the automatic calls after it start model calls.
	it("keeps the refusal of a run aborted while it unwinds in force for automatic calls after the abort", async () => {
		const { h, running, unwind } = await startUnwindingRefusedRun();
		const aborting = h.s.abort();
		await scheduler.yield();
		unwind.resolve();
		await aborting;
		await running;
		await h.settle();
		const afterAbort = h.provider.requests.length;

		const [ephemeral] = await Promise.allSettled([h.s.runEphemeralTurn({ promptText: AUTOMATIC, tools: false })]);
		await h.s.prompt(AUTOMATIC);
		await h.s.sendCustomMessage(
			{ customType: "held-turn", content: HELD_TURN, display: false },
			{ triggerTurn: true },
		);
		await h.settle();
		expect(h.provider.requests.length).toBe(afterAbort);
		expect(ephemeral).toMatchObject({ status: "rejected" });

		await personPrompt(h);
		expect(h.provider.requests.length).toBe(afterAbort + 1);
		expect(lastRequestCounts(h.provider.sent(), [AUTOMATIC, HELD_TURN])).toEqual([1, 1]);
	});

	// Failure mode: a person's continue while the refused run unwinds, with only held input queued, ties its release to
	// that input, which nothing takes while it is held: the interrupt starts no run, and the held input waits.
	it("lets a person's resume while the refused run unwinds start a run that carries the held input once", async () => {
		const { h, running, unwind } = await startUnwindingRefusedRun();
		await h.s.sendUserMessage(HELD_TEXT);
		const afterDenial = h.provider.requests.length;
		const resuming = h.s.resume({ origin: "outside" });
		await scheduler.yield();
		unwind.resolve();
		await resuming;
		await running;
		await h.settle();
		const fresh = h.provider.requests.slice(afterDenial).map(request => request.messages);
		expect({
			resumed: fresh.length > 0,
			carried: lastRequestCounts(fresh, [HELD_TEXT]),
		}).toEqual({ resumed: true, carried: [1] });
	});

	// Failure mode: a cache-warming replay scheduled before the run accepted its refusal is a model call no request
	// asked for; its timer fires while the refused run unwinds and the replay goes out.
	it("sends no cache-warming replay scheduled before the refusal while the refused run unwinds", async () => {
		const replays: SimpleStreamOptions[] = [];
		const warmer = new CacheWarmer({
			stream: (_model, _context, options) => {
				replays.push(options ?? {});
				throw new Error("the replay is not answered");
			},
			getPromptTokens: () => 100_000,
			getMode: () => "streaming",
		});
		let scheduled: string | undefined;
		const { running, unwind } = await startUnwindingRefusedRun({
			config: { cacheWarmer: warmer },
			beforeDenial: () => {
				// Fake timers only from here: the replay's timer is scheduled now and fired below.
				vi.useFakeTimers();
				warmer.start(
					{ model: { ...MODEL, promptCache: { short: 300 } }, context: { messages: [] }, options: {} },
					() => undefined,
				);
				scheduled = warmer.status.state;
			},
		});
		try {
			vi.advanceTimersByTime(5 * 60_000);
			for (let i = 0; i < 100; i++) await Promise.resolve();
		} finally {
			vi.useRealTimers();
		}
		unwind.resolve();
		await running;

		expect(scheduled).toBe("scheduled");
		expect(replays).toHaveLength(0);
	});
});

describe("an explicit prompt the usage check blocks at its setup", () => {
	// Failure mode: the explicit release runs at the prompt's entry, so a prompt the setup's usage check blocks releases
	// the held input although no run follows, and the next run with its own input (a peer's message) carries it.
	it("releases nothing: a peer's run leaves the held input for the next explicit prompt that runs", async () => {
		const h = await startSession({ refusal: "usage preflight" });
		let blockNext = false;
		vi.spyOn(TurnRecovery.prototype, "maybeApplyUsageAwareFallback").mockImplementation(async () => {
			if (!blockNext) return false;
			blockNext = false;
			throw DENIAL;
		});
		const afterRefusal = await refuseRun(h);
		expectRefused(h);
		const afterSeed = await seedHeld(h);
		expect(afterSeed).toBe(afterRefusal);

		blockNext = true;
		await h.s.prompt(ENTRY, { origin: "outside" }).catch(() => {});
		await h.settle();
		expect(h.provider.requests.length).toBe(afterSeed);

		await h.s.deliverIrcMessage({
			id: "peer-after-block",
			from: "peer",
			to: "main",
			body: "Peer message",
			ts: Date.now(),
		});
		await h.settle();
		const peerRun = h.provider.requests.slice(afterSeed).map(request => request.messages);
		expect({
			requests: peerRun.length,
			heldText: mentions(peerRun, HELD_TEXT),
			heldTurn: mentions(peerRun, HELD_TURN),
		}).toEqual({ requests: 1, heldText: false, heldTurn: false });

		await personPrompt(h);
		expect(lastRequestCounts(h.provider.sent(), [HELD_TEXT, HELD_TURN])).toEqual([1, 1]);
	});
});

describe("an explicit request whose run fails to start after its release", () => {
	// Failure mode: the request released the held input, then stopped (an abort, a failed setup compaction, a retry
	// whose continuation fails to start) before a run took the queue; nothing put the hold back, so the next run with its
	// own input (a peer's message) carries the input and an unmarked prompt starts a model call.
	it.each(["an abort", "a failed setup compaction", "a failed retry start"] as const)(
		"holds the released input again after %s: no automatic call takes it, the next explicit prompt carries it once",
		async exit => {
			const h = await startSession();
			const afterRefusal = await refuseRun(h);
			expectRefused(h);
			const afterSeed = await seedHeld(h);
			expect(afterSeed).toBe(afterRefusal);

			if (exit === "a failed retry start") {
				vi.spyOn(h.s.agent, "continue").mockRejectedValueOnce(new Error("continuation start failed"));
				expect(await h.s.retry()).toBe(true);
			} else {
				let aborting: Promise<void> | undefined;
				vi.spyOn(SessionMaintenance.prototype, "runPrePromptCompactionIfNeeded").mockImplementationOnce(
					async () => {
						if (exit === "an abort") aborting = h.s.abort();
						else throw new Error("setup compaction failed");
					},
				);
				await h.s.prompt(ENTRY, { origin: "outside" }).catch(() => {});
				await aborting;
			}
			await h.settle();
			expect(h.provider.requests.length).toBe(afterSeed);

			await h.s.deliverIrcMessage({
				id: "peer-after-exit",
				from: "peer",
				to: "main",
				body: "Peer message",
				ts: Date.now(),
			});
			await h.s.prompt(AUTOMATIC);
			await h.settle();
			const automatic = h.provider.requests.slice(afterSeed).map(request => request.messages);
			expect({
				requests: automatic.length,
				heldText: mentions(automatic, HELD_TEXT),
				heldTurn: mentions(automatic, HELD_TURN),
				automaticPrompt: mentions(automatic, AUTOMATIC),
			}).toEqual({ requests: 1, heldText: false, heldTurn: false, automaticPrompt: false });

			await personPrompt(h);
			expect(lastRequestCounts(h.provider.sent(), [HELD_TEXT, HELD_TURN])).toEqual([1, 1]);
		},
	);
});

describe("outside input that arrives while an explicit prompt's setup holds its release", () => {
	const ARRIVAL = "Outside input that arrived during the prompt's setup";

	// Failure mode: the prompt released the held input, then awaits in its setup before its run starts; a peer's message
	// or a job's result arriving then starts a run of its own first, and that run carries the released input.
	it.each(["a peer's IRC message", "a job's result"] as const)(
		"starts no run for %s before the prompt's run, which carries the held input once",
		async source => {
			const h = await startSession();
			await refuseRun(h);
			const afterSeed = await seedHeld(h);
			const runsBefore = h.runs();
			const reached = Promise.withResolvers<void>();
			const gate = Promise.withResolvers<void>();
			vi.spyOn(SessionMaintenance.prototype, "runPrePromptCompactionIfNeeded").mockImplementationOnce(async () => {
				reached.resolve();
				await gate.promise;
			});
			const person = h.s.prompt(PERSON, { origin: "outside" });
			await reached.promise;

			let delivered: Promise<unknown>;
			if (source === "a peer's IRC message") {
				delivered = h.s.deliverIrcMessage({
					id: "peer-in-setup",
					from: "peer",
					to: "main",
					body: ARRIVAL,
					ts: Date.now(),
				});
			} else {
				h.s.yieldQueue.register<string>("job-result", {
					build: entries => ({
						role: "custom",
						customType: "job-result",
						content: entries.join("\n"),
						display: false,
						attribution: "agent",
						timestamp: Date.now(),
					}),
					outside: true,
				});
				delivered = h.s.yieldQueue.enqueueWithReceipt("job-result", ARRIVAL);
			}
			// Room for a run the arrival could start: a job result's idle flush waits a millisecond first.
			await scheduler.wait(20);
			expect({ requests: h.provider.requests.length, runs: h.runs() }).toEqual({
				requests: afterSeed,
				runs: runsBefore,
			});
			if (source === "a peer's IRC message") expect(await delivered).toBe("injected");

			gate.resolve();
			await person;
			await delivered;
			await h.settle();
			const fresh = h.provider.requests.slice(afterSeed).map(request => request.messages);
			expect({
				first: [PERSON, HELD_TEXT, HELD_TURN].map(text => (fresh[0] ?? "").split(text).length - 1),
				arrived: mentions(fresh, ARRIVAL),
			}).toEqual({ first: [1, 1, 1], arrived: true });
		},
	);
});

describe("an abort while an explicit prompt's release is outstanding", () => {
	const JOB_RESULT = "Job result that arrived after the abort";

	/** Holds the next setup at its pre-prompt compaction, after its release, by a wait that ignores the abort. */
	function holdSetupAfterRelease(): { reached: Promise<void>; open: () => void } {
		const reached = Promise.withResolvers<void>();
		const gate = Promise.withResolvers<void>();
		vi.spyOn(SessionMaintenance.prototype, "runPrePromptCompactionIfNeeded").mockImplementationOnce(async () => {
			reached.resolve();
			await gate.promise;
		});
		return { reached: reached.promise, open: () => gate.resolve() };
	}

	// Failure mode: the abort clears the in-flight count while the stuck setup still holds its release, so a job
	// result's run starts and carries the released input.
	it("keeps the released input out of a job result's run, and the next explicit prompt carries it once", async () => {
		const h = await startSession();
		await refuseRun(h);
		const afterSeed = await seedHeld(h);
		h.s.yieldQueue.register<string>("job-result", {
			build: entries => ({
				role: "custom",
				customType: "job-result",
				content: entries.join("\n"),
				display: false,
				attribution: "agent",
				timestamp: Date.now(),
			}),
			outside: true,
		});
		const setup = holdSetupAfterRelease();
		const stuck = h.s.prompt(ENTRY, { origin: "outside" }).catch(() => false);
		await setup.reached;
		await h.s.abort();

		const jobRunEnded = Promise.withResolvers<void>();
		const unsubscribe = h.s.subscribe(event => {
			if (event.type === "agent_end") jobRunEnded.resolve();
		});
		await h.s.yieldQueue.enqueueWithReceipt("job-result", JOB_RESULT);
		await jobRunEnded.promise;
		unsubscribe();
		const jobRun = h.provider.requests.slice(afterSeed).map(request => request.messages);
		expect({
			requests: jobRun.length,
			job: mentions(jobRun, JOB_RESULT),
			heldText: mentions(jobRun, HELD_TEXT),
			heldTurn: mentions(jobRun, HELD_TURN),
		}).toEqual({ requests: 1, job: true, heldText: false, heldTurn: false });

		setup.open();
		await stuck;
		await h.settle();
		expect(h.provider.requests.length).toBe(afterSeed + 1);
		await personPrompt(h);
		expect(lastRequestCounts(h.provider.sent(), [HELD_TEXT, HELD_TURN])).toEqual([1, 1]);
	});

	// Failure mode: a prompt that begins while the abort finishes has its release put back by the abort's reset too,
	// and its run then carries none of the held input.
	it("lets a prompt begun while the abort finishes carry the held input once", async () => {
		const h = await startSession();
		await refuseRun(h);
		const afterSeed = await seedHeld(h);
		const abortReached = Promise.withResolvers<void>();
		const abortGate = Promise.withResolvers<void>();
		vi.spyOn(GoalRuntime.prototype, "onTaskAborted").mockImplementationOnce(async () => {
			abortReached.resolve();
			await abortGate.promise;
		});
		const aborting = h.s.abort();
		await abortReached.promise;
		const setup = holdSetupAfterRelease();
		const person = h.s.prompt(PERSON, { origin: "outside" });
		await setup.reached;
		abortGate.resolve();
		await aborting;
		setup.open();
		await person;
		await h.settle();
		const fresh = h.provider.requests.slice(afterSeed).map(request => request.messages);
		expect({
			requests: fresh.length,
			first: [PERSON, HELD_TEXT, HELD_TURN].map(text => (fresh[0] ?? "").split(text).length - 1),
		}).toEqual({ requests: 1, first: [1, 1, 1] });
	});
});

describe("an abort while an explicit continuation waits before its run starts", () => {
	const JOB_RESULT = "Job result that arrived after the abort";

	// Failure mode: the retry's continuation released the held input, then waited on an await that ignores the abort (a
	// stored prompt's apply) before it claimed the agent; once that await ends it still starts its run on the aborted
	// signal, whose start ends the refusal, so a model call goes out after the abort and the runs after it (the queued
	// drain, a job's result) carry the released input.
	it("starts no run after the abort: a job's result carries none of the held input, the next explicit prompt carries it once", async () => {
		const h = await startSession();
		await refuseRun(h);
		const afterSeed = await seedHeld(h);
		h.s.yieldQueue.register<string>("job-result", {
			build: entries => ({
				role: "custom",
				customType: "job-result",
				content: entries.join("\n"),
				display: false,
				attribution: "agent",
				timestamp: Date.now(),
			}),
			outside: true,
		});
		const reached = Promise.withResolvers<void>();
		const gate = Promise.withResolvers<void>();
		const applyPendingPrompt = h.s.applyPendingPrompt.bind(h.s);
		let held = false;
		vi.spyOn(h.s, "applyPendingPrompt").mockImplementation(async reason => {
			if (reason === "stored prompt first request" && !held) {
				held = true;
				reached.resolve();
				await gate.promise;
			}
			return applyPendingPrompt(reason);
		});
		expect(await h.s.retry()).toBe(true);
		await reached.promise;
		const aborting = h.s.abort();
		gate.resolve();
		await aborting;
		await h.settle();
		const afterAbort = h.provider.requests.slice(afterSeed).map(request => request.messages);
		expect({
			requests: afterAbort.length,
			heldText: mentions(afterAbort, HELD_TEXT),
			heldTurn: mentions(afterAbort, HELD_TURN),
		}).toEqual({ requests: 0, heldText: false, heldTurn: false });

		const jobRunEnded = Promise.withResolvers<void>();
		const unsubscribe = h.s.subscribe(event => {
			if (event.type === "agent_end") jobRunEnded.resolve();
		});
		await h.s.yieldQueue.enqueueWithReceipt("job-result", JOB_RESULT);
		await jobRunEnded.promise;
		unsubscribe();
		await h.settle();
		const jobRun = h.provider.requests.slice(afterSeed).map(request => request.messages);
		expect({
			requests: jobRun.length,
			job: mentions(jobRun, JOB_RESULT),
			heldText: mentions(jobRun, HELD_TEXT),
			heldTurn: mentions(jobRun, HELD_TURN),
		}).toEqual({ requests: 1, job: true, heldText: false, heldTurn: false });

		await personPrompt(h);
		expect(lastRequestCounts(h.provider.sent(), [HELD_TEXT, HELD_TURN])).toEqual([1, 1]);
	});
});

describe("an abort right after a retry drops the refused reply", () => {
	// Guard: the retry drops the refused reply before it schedules its continuation, and the drop stays. The hold rides
	// the refused run's record, not the reply: if it read the reply, the abort would leave the held input free for an
	// unmarked prompt's model call.
	it("starts no run: an unmarked prompt sends nothing, the next explicit prompt carries the held input once", async () => {
		const h = await startSession();
		await refuseRun(h);
		const afterSeed = await seedHeld(h);
		const replaceMessages = h.s.agent.replaceMessages.bind(h.s.agent);
		let aborting: Promise<void> | undefined;
		vi.spyOn(h.s.agent, "replaceMessages").mockImplementationOnce(messages => {
			replaceMessages(messages);
			aborting = h.s.abort();
		});
		expect(await h.s.retry()).toBe(true);
		expect(aborting).toBeDefined();
		await aborting;
		await h.settle();
		expect(h.provider.requests.length).toBe(afterSeed);

		await h.s.prompt(AUTOMATIC);
		await h.settle();
		expect(h.provider.requests.length).toBe(afterSeed);

		await personPrompt(h);
		expect(lastRequestCounts(h.provider.sent(), [HELD_TEXT, HELD_TURN])).toEqual([1, 1]);
	});
});

describe("the release an explicit follow-up asks for while a refusal is in force", () => {
	const NOTE = "MCP notice queued after the refusal";
	const JOB_RESULT = "Job result that arrived after the follow-up";
	const FIRST = "First explicit follow-up";
	const SECOND = "Second explicit follow-up";

	/** Registers the MCP notice kind: a yield kind that is not outside input, which a refusal holds. */
	function registerNotes(h: Harness): void {
		h.s.yieldQueue.register<string>("note", {
			build: entries => ({
				role: "custom",
				customType: "note",
				content: entries.join("\n"),
				display: false,
				attribution: "agent",
				timestamp: Date.now(),
			}),
		});
	}

	/** {@link seedHeld}, plus an MCP notice the refusal holds. */
	async function seedHeldWithNotice(h: Harness): Promise<number> {
		registerNotes(h);
		const afterSeed = await seedHeld(h);
		h.s.yieldQueue.enqueue("note", NOTE);
		await h.settle();
		return afterSeed;
	}

	/** Delivers a job's result, which starts a run of its own; resolves with every request since `from`. */
	async function jobResultRun(h: Harness, from: number): Promise<string[]> {
		h.s.yieldQueue.register<string>("job-result", {
			build: entries => ({
				role: "custom",
				customType: "job-result",
				content: entries.join("\n"),
				display: false,
				attribution: "agent",
				timestamp: Date.now(),
			}),
			outside: true,
		});
		const ended = Promise.withResolvers<void>();
		const unsubscribe = h.s.subscribe(event => {
			if (event.type === "agent_end") ended.resolve();
		});
		await h.s.yieldQueue.enqueueWithReceipt("job-result", JOB_RESULT);
		await ended.promise;
		unsubscribe();
		await h.settle();
		return h.provider.requests.slice(from).map(request => request.messages);
	}

	/** Whether no request of `sent` carries held input before the first one that carries any of `explicit`. */
	function heldOnlyFromTheTake(sent: readonly string[], explicit: string[]): boolean {
		const take = sent.findIndex(messages => explicit.some(text => messages.includes(text)));
		const held = sent.findIndex(messages => [HELD_TEXT, HELD_TURN, NOTE].some(text => messages.includes(text)));
		return take >= 0 && held >= take;
	}

	// Failure mode: the release outlives the follow-up that asked for it: withdrawn before its run, the follow-up leaves
	// the release to whichever run takes the queue next (the drain it scheduled, a job's result), which carries the held
	// input with no explicit input in it; the drain's run also ends the refusal, so an unmarked prompt starts a model call.
	it("is spent when the follow-up is withdrawn before its run: no run carries the held input until the next explicit prompt", async () => {
		const h = await startSession();
		await refuseRun(h);
		const afterSeed = await seedHeldWithNotice(h);
		await h.s.followUp(ENTRY, undefined, { origin: "outside" });
		expect(h.s.removeQueuedMessage(ENTRY, "followUp")).toBe(true);
		await h.settle();
		expect(h.provider.requests.length).toBe(afterSeed);
		await h.s.prompt(AUTOMATIC);
		await h.settle();
		expect(h.provider.requests.length).toBe(afterSeed);

		const jobRun = await jobResultRun(h, afterSeed);
		expect({
			requests: jobRun.length,
			job: mentions(jobRun, JOB_RESULT),
			heldText: mentions(jobRun, HELD_TEXT),
			heldTurn: mentions(jobRun, HELD_TURN),
			notice: mentions(jobRun, NOTE),
		}).toEqual({ requests: 1, job: true, heldText: false, heldTurn: false, notice: false });

		await personPrompt(h);
		expect(lastRequestCounts(h.provider.sent(), [HELD_TEXT, HELD_TURN, NOTE])).toEqual([1, 1, 1]);
	});

	// Failure mode: the follow-up's drain releases at its claim instead of at its take of the follow-up, so after an abort
	// stopped the first claim, the drain that runs sends the held input in a request before the follow-up's.
	it("stays with the follow-up when an abort stops its drain at the claim: the run that takes the follow-up carries the held input once, after it", async () => {
		const h = await startSession();
		await refuseRun(h);
		const afterSeed = await seedHeldWithNotice(h);
		const runsBefore = h.runs();
		const reached = Promise.withResolvers<void>();
		const gate = Promise.withResolvers<void>();
		const applyPendingPrompt = h.s.applyPendingPrompt.bind(h.s);
		let held = false;
		vi.spyOn(h.s, "applyPendingPrompt").mockImplementation(async reason => {
			if (reason === "stored prompt first request" && !held) {
				held = true;
				reached.resolve();
				await gate.promise;
			}
			return applyPendingPrompt(reason);
		});
		await h.s.followUp(ENTRY, undefined, { origin: "outside" });
		await reached.promise;
		const aborting = h.s.abort();
		gate.resolve();
		await aborting;
		await h.settle();
		const afterAbort = h.provider.requests.slice(afterSeed).map(request => request.messages);
		expect({
			runs: h.runs() - runsBefore,
			heldOnlyFromTheTake: heldOnlyFromTheTake(afterAbort, [ENTRY]),
			carried: lastRequestCounts(afterAbort, [ENTRY, HELD_TEXT, HELD_TURN, NOTE]),
		}).toEqual({ runs: 1, heldOnlyFromTheTake: true, carried: [1, 1, 1, 1] });

		const jobRun = await jobResultRun(h, afterSeed);
		expect(lastRequestCounts(jobRun, [JOB_RESULT, ENTRY, HELD_TEXT, HELD_TURN, NOTE])).toEqual([1, 1, 1, 1, 1]);
	});

	// Failure mode: a follow-up sent while the first follow-up's claim waits on a dequeue hook that then throws joins
	// that claim's release: the drain after the failure sends the held input before it takes any explicit input, or the
	// failed claim's hold keeps the later follow-up from any run.
	it("sends a follow-up that arrived during a failed claim in the run that takes it, which carries the held input once, after it", async () => {
		const h = await startSession();
		await refuseRun(h);
		const afterSeed = await seedHeldWithNotice(h);
		const entered = Promise.withResolvers<void>();
		const gate = Promise.withResolvers<void>();
		let armed = true;
		h.s.agent.addBeforeQueuedMessageDequeueHook(async () => {
			if (!armed) return;
			armed = false;
			entered.resolve();
			await gate.promise;
			throw new Error("dequeue hook failed");
		});
		await h.s.followUp(FIRST, undefined, { origin: "outside" });
		await entered.promise;
		await h.s.followUp(SECOND, undefined, { origin: "outside" });
		gate.resolve();
		await h.settle();
		await scheduler.wait(20);
		await h.settle();
		const sent = h.provider.requests.slice(afterSeed).map(request => request.messages);
		expect({
			heldOnlyFromTheTake: heldOnlyFromTheTake(sent, [FIRST, SECOND]),
			carried: lastRequestCounts(sent, [FIRST, SECOND, HELD_TEXT, HELD_TURN, NOTE]),
		}).toEqual({ heldOnlyFromTheTake: true, carried: [1, 1, 1, 1, 1] });
	});

	// Guard: a refusal made while the first follow-up's claim dequeues goes to the session's record, the only record the
	// agent reads; it takes no authority from a follow-up sent after it, whose run still starts and carries it.
	it("keeps the authority of a follow-up sent while a dequeue hook refuses the first one's claim", async () => {
		const h = await startSession();
		await refuseRun(h);
		const afterRefusal = h.provider.requests.length;
		const refused = Promise.withResolvers<void>();
		const gate = Promise.withResolvers<void>();
		let armed = true;
		h.s.agent.addBeforeQueuedMessageDequeueHook(async () => {
			if (!armed) return;
			armed = false;
			h.s.primaryRunRefusalRecorder()(new RangeError("dequeue refused"));
			refused.resolve();
			await gate.promise;
			throw new Error("dequeue hook failed");
		});
		await h.s.followUp(FIRST, undefined, { origin: "outside" });
		await refused.promise;
		await h.s.followUp(SECOND, undefined, { origin: "outside" });
		gate.resolve();
		await h.settle();
		await scheduler.wait(20);
		await h.settle();
		const sent = h.provider.requests.slice(afterRefusal).map(request => request.messages);
		expect({ second: mentions(sent, SECOND), counts: lastRequestCounts(sent, [FIRST, SECOND]) }).toEqual({
			second: true,
			counts: [1, 1],
		});
	});

	const PEER = "Peer message whose run takes the follow-up";

	/**
	 * Starts a run with `start`, which waits before its first model call until `open`; resolves once it waits, so input
	 * sent then queues behind that run.
	 */
	async function runHeldAtItsFirstCall(
		h: Harness,
		start: () => Promise<unknown>,
	): Promise<{ open: () => void; delivered: Promise<unknown> }> {
		const reached = Promise.withResolvers<void>();
		const gate = Promise.withResolvers<void>();
		let armed = true;
		h.s.agent.addBeforeModelCallHook(async () => {
			if (!armed) return;
			armed = false;
			reached.resolve();
			await gate.promise;
		});
		const delivered = start();
		await reached.promise;
		return { open: () => gate.resolve(), delivered };
	}

	/** {@link runHeldAtItsFirstCall} for a peer's IRC message. */
	const peerRunHeldAtItsFirstCall = (h: Harness) =>
		runHeldAtItsFirstCall(h, () =>
			h.s.deliverIrcMessage({ id: "peer-run", from: "peer", to: "main", body: PEER, ts: Date.now() }),
		);

	// Failure mode: the peer's run, which takes the explicit follow-up only at its end-of-run poll, released what the
	// refusal held back when it started, so its first request carried the held input before the follow-up.
	it("lets a peer's run that takes the follow-up at its end carry the held input once, after it", async () => {
		const h = await startSession();
		await refuseRun(h);
		const afterSeed = await seedHeldWithNotice(h);
		const runsBefore = h.runs();
		const peer = await peerRunHeldAtItsFirstCall(h);
		await h.s.followUp(ENTRY, undefined, { origin: "outside" });
		peer.open();
		await peer.delivered;
		await h.settle();
		const sent = h.provider.requests.slice(afterSeed).map(request => request.messages);
		expect({
			runs: h.runs() - runsBefore,
			peerFirst: (sent[0] ?? "").includes(PEER) && !(sent[0] ?? "").includes(ENTRY),
			heldOnlyFromTheTake: heldOnlyFromTheTake(sent, [ENTRY]),
			carried: lastRequestCounts(sent, [PEER, ENTRY, HELD_TEXT, HELD_TURN, NOTE]),
		}).toEqual({ runs: 1, peerFirst: true, heldOnlyFromTheTake: true, carried: [1, 1, 1, 1, 1] });
	});

	// Failure mode: a run that ends after its first batch, before it takes the explicit follow-up (here the peer's run,
	// refused at its first request), released what the refusal held back as it started; the follow-up's own run then
	// finds nothing held to carry after it, or the held input went out without it.
	it("releases nothing in a run that ends before it takes the follow-up; the held input goes out after the follow-up", async () => {
		const h = await startSession();
		await refuseRun(h);
		const afterSeed = await seedHeldWithNotice(h);
		const peer = await peerRunHeldAtItsFirstCall(h);
		await h.s.followUp(ENTRY, undefined, { origin: "outside" });
		h.provider.refuseNext = true;
		peer.open();
		await peer.delivered;
		await h.settle();
		const sent = h.provider.requests.slice(afterSeed).map(request => request.messages);
		const peerRun = sent.slice(0, 1);
		expect({
			peerRun: {
				peer: mentions(peerRun, PEER),
				entry: mentions(peerRun, ENTRY),
				held: [HELD_TEXT, HELD_TURN, NOTE].some(text => mentions(peerRun, text)),
			},
			heldOnlyFromTheTake: heldOnlyFromTheTake(sent, [ENTRY]),
			carried: lastRequestCounts(sent, [ENTRY, HELD_TEXT, HELD_TURN, NOTE]),
		}).toEqual({
			peerRun: { peer: true, entry: false, held: false },
			heldOnlyFromTheTake: true,
			carried: [1, 1, 1, 1],
		});
	});

	const LATER_TEXT = "User text an extension sent after the peer run's refusal";
	const LATER_TURN = "Turn an extension asked for after the peer run's refusal";
	const LATER_NOTE = "MCP notice queued after the peer run's refusal";
	const LATER = [LATER_TEXT, LATER_TURN, LATER_NOTE];
	const WAKE = "Peer message after the follow-up's run";

	/**
	 * After a first refusal and {@link seedHeldWithNotice}: a peer's run waits at its first call, the explicit follow-up
	 * queues behind it, and that run is refused at its first request, a second refusal. As that run ends, an extension's
	 * `agent_end` listener sends input of each carrier the second refusal holds (user text, a turn, an MCP notice).
	 * Resolves once the run that takes the follow-up ended, with the provider's request count after the seed.
	 */
	async function followUpPastASecondRefusal(): Promise<{ h: Harness; afterSeed: number }> {
		const live: { s?: AgentSession; armed: boolean; sends: Promise<unknown>[] } = { armed: false, sends: [] };
		const h = await startSession({
			extension: pi => {
				pi.on("agent_end", () => {
					if (!live.armed) return;
					live.armed = false;
					live.sends.push(
						pi.sendUserMessage(LATER_TEXT),
						pi.sendMessage({ customType: "later-turn", content: LATER_TURN, display: false }, { triggerTurn: true }),
					);
					live.s?.yieldQueue.enqueue("note", LATER_NOTE);
				});
			},
		});
		live.s = h.s;
		await refuseRun(h);
		const afterSeed = await seedHeldWithNotice(h);
		const peer = await peerRunHeldAtItsFirstCall(h);
		await h.s.followUp(ENTRY, undefined, { origin: "outside" });
		h.provider.refuseNext = true;
		live.armed = true;
		peer.open();
		await peer.delivered;
		await Promise.allSettled(live.sends);
		await h.settle();
		return { h, afterSeed };
	}

	// Failure mode: the follow-up, entered before the peer run's refusal, released at its take what that refusal held
	// back too, so input held under the second refusal went out with no explicit input entered after it.
	it("keeps what a later refusal held from a follow-up entered before it and from a peer's run after it", async () => {
		const { h, afterSeed } = await followUpPastASecondRefusal();
		await h.s.deliverIrcMessage({ id: "peer-wake", from: "peer", to: "main", body: WAKE, ts: Date.now() });
		await h.settle();
		const sent = h.provider.requests.slice(afterSeed).map(request => request.messages);
		expect({
			entry: mentions(sent, ENTRY),
			wake: mentions(sent, WAKE),
			later: LATER.filter(text => mentions(sent, text)),
		}).toEqual({ entry: true, wake: true, later: [] });
	});

	// Failure mode: the second refusal's hold kept the first refusal's held input from the follow-up entered under the
	// first: the follow-up's run carried none of it, or it went out before the follow-up.
	it("lets a follow-up entered before a later refusal carry the first refusal's held input once, after it", async () => {
		const { h, afterSeed } = await followUpPastASecondRefusal();
		const sent = h.provider.requests.slice(afterSeed).map(request => request.messages);
		expect({
			heldOnlyFromTheTake: heldOnlyFromTheTake(sent, [ENTRY]),
			carried: lastRequestCounts(sent, [ENTRY, HELD_TEXT, HELD_TURN, NOTE]),
		}).toEqual({ heldOnlyFromTheTake: true, carried: [1, 1, 1, 1] });
	});

	// Failure mode: what the second refusal held stays held past explicit input entered after that refusal, or goes out
	// before that input.
	it("carries what a later refusal held once in the run of a follow-up entered after that refusal", async () => {
		const { h, afterSeed } = await followUpPastASecondRefusal();
		await h.s.followUp(SECOND, undefined, { origin: "outside" });
		await h.settle();
		const sent = h.provider.requests.slice(afterSeed).map(request => request.messages);
		const take = sent.findIndex(messages => messages.includes(SECOND));
		const later = sent.findIndex(messages => LATER.some(text => messages.includes(text)));
		expect({
			laterFromTheTake: take >= 0 && later >= take,
			carried: lastRequestCounts(sent, [SECOND, ...LATER]),
		}).toEqual({ laterFromTheTake: true, carried: [1, 1, 1, 1] });
	});

	const IMAGE: ImageContent = {
		type: "image",
		mimeType: "image/png",
		data: "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8DwHwAFBQIAX8jx0gAAAABJRU5ErkJggg==",
	};

	// Failure mode: the follow-up read its hold generation where it reached the queue, after its image was prepared, so
	// a refusal accepted while the image was prepared counted as held when the person entered it: the follow-up's take
	// released what that refusal held.
	it("lets a follow-up entered before a refusal, and queued after it, release nothing that refusal held", async () => {
		const h = await startSession();
		registerNotes(h);
		await personPrompt(h, EARLIER);
		const run = await runHeldAtItsFirstCall(h, () => h.s.prompt(PERSON, { origin: "outside" }));
		const preparing = Promise.withResolvers<void>();
		const prepared = Promise.withResolvers<void>();
		const normalize = imageLoading.normalizeModelContextImages;
		vi.spyOn(imageLoading, "normalizeModelContextImages").mockImplementation(async (images, options) => {
			if (images?.length) {
				preparing.resolve();
				await prepared.promise;
			}
			return normalize(images, options);
		});
		const followUp = h.s.followUp(ENTRY, [IMAGE], { origin: "outside" });
		await preparing.promise;
		h.provider.refuseNext = true;
		run.open();
		await run.delivered;
		const afterRefusal = h.provider.requests.length;
		h.s.yieldQueue.enqueue("note", LATER_NOTE);
		prepared.resolve();
		await followUp;
		await h.settle();
		const sent = h.provider.requests.slice(afterRefusal).map(request => request.messages);
		expect({ entry: mentions(sent, ENTRY), notice: mentions(sent, LATER_NOTE) }).toEqual({
			entry: true,
			notice: false,
		});
	});

	/** Delivers a peer's IRC message, whose run carries only its own input; resolves once the session is idle. */
	async function peerWake(h: Harness): Promise<void> {
		await h.s.deliverIrcMessage({ id: "peer-wake", from: "peer", to: "main", body: WAKE, ts: Date.now() });
		await h.settle();
	}

	// Failure mode: an explicit aside folded into the transcript with no run (plan mode folds stranded asides) released
	// what the refusal held back, so a peer's run after it carried that input with no explicit input sent.
	it("releases nothing for an explicit aside that folds into the transcript without a run", async () => {
		const h = await startSession();
		await refuseRun(h);
		const afterSeed = await seedHeldWithNotice(h);
		h.s.setPlanModeState({ enabled: true, planFilePath: "local://PLAN.md" });
		const queued = await h.s.promptCustomMessage(
			{ customType: "person-aside", content: ENTRY, display: true, attribution: "user" },
			{ queueOnly: true, streamingBehavior: "aside", origin: "outside" },
		);
		await h.settle();
		const folded = h.s.agent.state.messages.some(
			message => message.role === "custom" && message.customType === "person-aside",
		);
		const foldRequests = h.provider.requests.length - afterSeed;
		h.s.setPlanModeState(undefined);
		await peerWake(h);
		const sent = h.provider.requests.slice(afterSeed).map(request => request.messages);
		expect({
			queued,
			folded,
			foldRequests,
			wake: mentions(sent, WAKE),
			held: [HELD_TEXT, HELD_TURN, NOTE].filter(text => mentions(sent, text)),
		}).toEqual({ queued: true, folded: true, foldRequests: 0, wake: true, held: [] });
	});

	// Failure mode: a before-model gate stopped the run that took the explicit follow-up before any request; the follow-
	// up's record released what the refusal held back, so a peer's run after it carried that input.
	it("releases nothing when a gate stops the run that takes the follow-up before its request", async () => {
		const h = await startSession();
		await refuseRun(h);
		const afterSeed = await seedHeldWithNotice(h);
		const removeGate = h.s.agent.addBeforeModelCall(async () => ({ stop: true }));
		await h.s.followUp(ENTRY, undefined, { origin: "outside" });
		await h.settle();
		const stopped = h.provider.requests.length - afterSeed;
		removeGate();
		await peerWake(h);
		const sent = h.provider.requests.slice(afterSeed).map(request => request.messages);
		expect({
			stopped,
			wake: mentions(sent, WAKE),
			held: [HELD_TEXT, HELD_TURN, NOTE].filter(text => mentions(sent, text)),
		}).toEqual({ stopped: 0, wake: true, held: [] });
	});

	// Failure mode: a run with its own input (a peer's message, a job's result) ended the refusal as it started while
	// what the refusal held still waited, so an unmarked ephemeral turn after that run sent a side request.
	it.each(["a peer's message", "a job's result"] as const)(
		"holds an unmarked ephemeral turn after %s ran with its own input",
		async source => {
			const h = await startSession();
			await refuseRun(h);
			const afterSeed = await seedHeldWithNotice(h);
			if (source === "a peer's message") await peerWake(h);
			else await jobResultRun(h, afterSeed);
			const sent = h.provider.requests.slice(afterSeed).map(request => request.messages);
			const sideBefore = h.provider.sent("side").length;
			const [outcome] = await Promise.allSettled([h.s.runEphemeralTurn({ promptText: AUTOMATIC, tools: false })]);
			expect({
				ran: mentions(sent, source === "a peer's message" ? WAKE : JOB_RESULT),
				notice: mentions(sent, NOTE),
				side: h.provider.sent("side").length - sideBefore,
				outcome: outcome!.status,
			}).toEqual({ ran: true, notice: false, side: 0, outcome: "rejected" });
		},
	);

	const STEER = "Steer the person sent while the peer's response streamed";

	// Failure mode: the provider took the person's steer into the peer's response, which was then refused; the steer's
	// take was put off to the run's end, after that second refusal, so it released nothing (or what the second refusal
	// held too) instead of what was held when the person entered it.
	it("lets a steer the provider took before its response was refused release only what was held at its entry", async () => {
		const h = await startSession();
		await refuseRun(h);
		await seedHeldWithNotice(h);
		const serving = Promise.withResolvers<boolean>();
		const accepted = Promise.withResolvers<void>();
		h.provider.serveNext = options => {
			const stream = new AssistantMessageEventStream();
			const live = options?.liveSteering;
			serving.resolve(live !== undefined);
			const partial = assistant([], "stop");
			stream.push({ type: "start", partial });
			void (async () => {
				const signal = options?.signal ?? new AbortController().signal;
				if (live) {
					await live.wait(signal);
					const claim = await live.claim(signal);
					claim?.markSent?.();
					claim?.accept();
				}
				accepted.resolve();
				h.s.primaryRunRefusalRecorder()(REFUSAL);
				h.s.yieldQueue.enqueue("note", LATER_NOTE);
				stream.fail(REFUSAL);
			})();
			return stream;
		};
		const peer = h.s.deliverIrcMessage({ id: "peer-run", from: "peer", to: "main", body: PEER, ts: Date.now() });
		const live = await serving.promise;
		await h.s.steer(STEER, undefined, { origin: "outside" });
		await accepted.promise;
		await peer;
		await h.settle();
		const afterRefusal = h.provider.requests.length;
		await peerWake(h);
		const sent = h.provider.requests.slice(afterRefusal).map(request => request.messages);
		expect({
			live,
			wake: mentions(sent, WAKE),
			heldAtEntry: [HELD_TEXT, HELD_TURN, NOTE].filter(text => mentions(sent, text)),
			heldLater: mentions(sent, LATER_NOTE),
		}).toEqual({ live: true, wake: true, heldAtEntry: [HELD_TEXT, HELD_TURN, NOTE], heldLater: false });
	});
});

describe("a refusal accepted before any run starts", () => {
	// Failure mode: memory refused the explicit follow-up's batch while the continuation that takes it prepared it,
	// before its run started; no run recorded that refusal, so nothing held after it: an automatic prompt and a side call
	// each sent a request.
	it("holds an automatic prompt and a side call after memory refuses a queued follow-up before its run", async () => {
		const h = await startSession();
		await personPrompt(h, EARLIER);
		const refused = Promise.withResolvers<void>();
		const ensure = SessionMemory.prototype.ensurePublishedMemory;
		let armed = true;
		vi.spyOn(SessionMemory.prototype, "ensurePublishedMemory").mockImplementation(async function (
			this: SessionMemory,
			signal,
			onRefusal,
		) {
			if (!armed) return ensure.call(this, signal, onRefusal);
			armed = false;
			onRefusal?.(REFUSAL);
			refused.resolve();
			throw REFUSAL;
		});
		const runsBefore = h.runs();
		const before = h.provider.requests.length;
		await h.s.followUp(ENTRY, undefined, { origin: "outside" });
		await refused.promise;
		await h.settle();
		await h.s.prompt(AUTOMATIC);
		await h.settle();
		const [compaction] = await Promise.allSettled([h.s.compact()]);
		expect({ runs: h.runs() - runsBefore, requests: h.provider.requests.length - before }).toEqual({
			runs: 0,
			requests: 0,
		});
		heldSideCall(compaction!);

		await personPrompt(h);
		expect(lastRequestCounts(h.provider.sent(), [ENTRY, AUTOMATIC, PERSON])).toEqual([1, 1, 1]);
	});
});
