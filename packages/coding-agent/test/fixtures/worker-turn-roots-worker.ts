/**
 * Subagent worker entry for `worker-turn-roots.test.ts`: the link wiring of `subagent-worker-entry` with the identity
 * service, plus a probe service through which the test opens a real session here (`createAgentSession`, with the task
 * tool) whose extension roots come from the provider the test chooses, reads them, reads the task tool's roster key,
 * refreshes the session's head, and runs turns against a scripted model: the mock provider's, or an append-only
 * Responses model (`isAppendOnlyModel`) whose requests a fetch mock in this worker answers.
 */
import * as fs from "node:fs";
import * as path from "node:path";
import { MessagePort, parentPort } from "node:worker_threads";
import type { Model } from "@oh-my-pi/pi-ai";
import { createMockModel } from "@oh-my-pi/pi-ai/providers/mock";
import { isAppendOnlyModel } from "@oh-my-pi/pi-ai/providers/openai-shared";
// The SDK first, as the session runtime loads it: the thread services below import it back.
import { createAgentSession } from "../../src/sdk";
import type { EffectiveExtensionRoots } from "../../src/capability/types";
import { ModelRegistry } from "../../src/config/model-registry";
import { Settings } from "../../src/config/settings";
import type { AgentSession } from "../../src/session/agent-session";
import { AuthStorage } from "../../src/session/auth-storage";
import { SessionManager } from "../../src/session/session-manager";
import { isThreadId, setCurrentThreadId } from "../../src/thread/identity";
import type { SubagentWorkerInit, SubagentWorkerReady, WorkerThreadLink } from "../../src/thread/protocol";
import { type RpcFrame, RpcLink } from "../../src/thread/rpc";
import type { ThreadService } from "../../src/thread/services";
import { identityThreadService } from "../../src/thread/services/identity";
import { asGlobalFetch } from "../helpers/fetch-mock";

/** Operations the test drives on the worker. */
export interface TurnRootsProbe {
	/**
	 * Open the session here in `cwd`, its roots read from `extensionRoots` (main's own function, as a worker-hosted
	 * run's are), or from a provider of this worker's own when there is none. With `appendOnly`, its model is an
	 * append-only Responses model; the answer is whether the session's model is append-only.
	 */
	open(cwd: string, extensionRoots?: () => EffectiveExtensionRoots, appendOnly?: boolean): Promise<boolean>;
	/** A full read of the session's roots (`AgentSession.effectiveExtensionRoots`), as a discovery makes. */
	readRoots(): Promise<EffectiveExtensionRoots>;
	/** Read the task tool's description `times` times; each read takes the roster key from the session's roots. */
	readRoster(times: number): Promise<number>;
	/** One turn of the session against the scripted model, whose request lists every tool's description. */
	turn(text: string): Promise<void>;
	/** A refresh of the session's head (`AgentSession.proposeHeadRefresh`), as a tool or settings change makes. */
	refreshHead(): Promise<void>;
	/** How many requests the append-only model's fetch mock answered. */
	responses(): Promise<number>;
	/** How many times this worker's own provider (an `open` without one) was called. */
	ownCalls(): Promise<number>;
	/** Dispose the session. */
	close(): Promise<void>;
}

/** Test-only boot globals of the probe service. */
export interface TurnRootsProbeGlobals {
	ready(probe: TurnRootsProbe): void;
}

const port = parentPort;
if (!port) throw new Error("fixture must run in a worker");

let session: AgentSession | undefined;
let ownCalls = 0;
let responses = 0;

const RESPONSES_BASE_URL = "http://turn-roots-responses.test.local/v1";

/**
 * `models.yml` with an append-only Responses model (as test/helpers/openai-gateway.ts declares one): a reasoning
 * model on `openai-responses` that takes the system prompt as `developer` items.
 */
const APPEND_ONLY_MODELS_YML = `providers:
  openai:
    baseUrl: ${RESPONSES_BASE_URL}
    api: openai-responses
    auth: apiKey
    apiKey: turn-roots-test-key
    compat:
      statefulResponses: false
    models:
      - id: gpt-6.2-sol
        name: GPT-6.2 Sol
        reasoning: true
        input: [text]
        contextWindow: 922000
        maxTokens: 128000
        cost: {input: 2, output: 10, cacheRead: 0.1, cacheWrite: 2.5}
        compat: {supportsDeveloperRole: true}
`;

/** A Responses event stream with one text answer (the shape of test/helpers/openai-gateway.ts's). */
function responsesTextAnswer(turn: number, text: string): Response {
	const message = { type: "message", id: `msg_${turn}`, role: "assistant" };
	const events = [
		{ type: "response.output_item.added", output_index: 0, item: { ...message, status: "in_progress", content: [] } },
		{ type: "response.output_text.delta", item_id: message.id, output_index: 0, content_index: 0, delta: text },
		{
			type: "response.output_item.done",
			output_index: 0,
			item: { ...message, status: "completed", content: [{ type: "output_text", text }] },
		},
		{
			type: "response.completed",
			response: {
				id: `resp_${turn}`,
				status: "completed",
				usage: {
					input_tokens: 110,
					output_tokens: 3,
					total_tokens: 113,
					input_tokens_details: { cached_tokens: 0 },
				},
			},
		},
	];
	const body = events.map(event => `data: ${JSON.stringify(event)}\n\n`).join("");
	return new Response(body, { status: 200, headers: { "content-type": "text/event-stream" } });
}

/** The append-only model in `cwd`'s `models.yml`, its thinking bound to the prompt prefix; fetch answers its requests. */
function appendOnlyModel(registry: ModelRegistry): Model {
	const model = registry.find("openai", "gpt-6.2-sol");
	if (!model?.thinking) throw new Error("models.yml declared no gpt-6.2-sol with thinking");
	globalThis.fetch = asGlobalFetch(async input => {
		if (String(input) !== `${RESPONSES_BASE_URL}/responses`)
			throw new Error(`Unexpected request to ${String(input)}`);
		responses++;
		return responsesTextAnswer(responses, "done");
	});
	return { ...model, thinking: { ...model.thinking, prefixBinding: true } };
}

/** This worker's own provider: a plain function, never a proxy of main's. */
function ownRoots(): EffectiveExtensionRoots {
	ownCalls++;
	return { explicit: [], mode: "explicit-only", configured: [], configuredLevel: "user" };
}

function opened(): AgentSession {
	if (!session) throw new Error("no session opened");
	return session;
}

const probe: TurnRootsProbe = {
	open: async (cwd, extensionRoots, appendOnly) => {
		const authStorage = await AuthStorage.create(":memory:");
		authStorage.keys.setRuntime("mock", "test-key");
		let modelRegistry = new ModelRegistry(authStorage);
		let model: Model = createMockModel({ handler: () => ({ content: ["done"] }) });
		if (appendOnly) {
			const modelsPath = path.join(cwd, "models.yml");
			fs.writeFileSync(modelsPath, APPEND_ONLY_MODELS_YML);
			modelRegistry = new ModelRegistry(authStorage, modelsPath);
			model = appendOnlyModel(modelRegistry);
		}
		({ session } = await createAgentSession({
			cwd,
			authStorage,
			modelRegistry,
			model,
			settings: Settings.isolated({
				"task.workerThreads": 0,
				"task.isolation.enabled": false,
				"todo.enabled": false,
				"compaction.enabled": false,
				"retry.enabled": false,
			}),
			sessionManager: SessionManager.inMemory(),
			extensionRoots: extensionRoots ?? ownRoots,
			toolNames: ["task"],
			skills: [],
			contextFiles: [],
			promptTemplates: [],
			rules: [],
			preloadedPreparedExtensions: [],
			preloadedCustomToolPaths: [],
			disableExtensionDiscovery: true,
			enableMCP: false,
			enableLsp: false,
			enableIrc: false,
			skipPythonPreflight: true,
		}));
		return isAppendOnlyModel(opened().model);
	},
	readRoots: async () => opened().effectiveExtensionRoots,
	readRoster: async times => {
		const task = opened().getToolByName("task");
		if (!task) throw new Error("the session has no task tool");
		let length = 0;
		for (let read = 0; read < times; read++) length += task.description.length;
		return length;
	},
	turn: async text => {
		await opened().prompt(text);
	},
	refreshHead: async () => {
		await opened().proposeHeadRefresh();
	},
	responses: async () => responses,
	ownCalls: async () => ownCalls,
	close: async () => {
		await session?.dispose();
		session = undefined;
	},
};

function isProbeGlobals(value: unknown): value is TurnRootsProbeGlobals {
	return typeof value === "object" && value !== null && typeof Reflect.get(value, "ready") === "function";
}

const probeService: ThreadService = {
	name: "turn-roots-probe",
	boot(globals) {
		if (!isProbeGlobals(globals)) throw new Error("probe globals missing");
		globals.ready(probe);
	},
};

const services: readonly ThreadService[] = [identityThreadService, probeService];

function isInit(value: unknown): value is SubagentWorkerInit {
	return (
		typeof value === "object" &&
		value !== null &&
		Reflect.get(value, "type") === "subagent-worker-init" &&
		isThreadId(Reflect.get(value, "threadId")) &&
		Reflect.get(value, "replyPort") instanceof MessagePort &&
		Reflect.get(value, "counter") instanceof SharedArrayBuffer
	);
}

function isFrame(value: unknown): value is RpcFrame {
	return typeof value === "object" && value !== null && typeof Reflect.get(value, "t") === "string";
}

let frameHandler: ((frame: RpcFrame) => void) | undefined;

port.on("message", (message: unknown) => {
	if (message === "subagent-worker-retire") process.exit(0);
	if (!frameHandler) {
		if (!isInit(message)) return;
		setCurrentThreadId(message.threadId);
		const link: WorkerThreadLink = new RpcLink(
			{
				send: frame => port.postMessage(frame),
				listen: handler => {
					frameHandler = handler;
					return () => {
						frameHandler = undefined;
					};
				},
			},
			{
				name: `${message.threadId}↔main`,
				sync: { port: message.replyPort, counter: new Int32Array(message.counter) },
			},
		);
		for (const service of services) service.installWorker?.(link);
		link.handle("boot", async globals => {
			for (const service of services) await service.boot?.(globals[service.name], link);
		});
		link.handle("ping", nonce => nonce);
		const ready: SubagentWorkerReady = { type: "subagent-worker-ready" };
		port.postMessage(ready);
		return;
	}
	if (isFrame(message)) frameHandler(message);
});
