/**
 * The speech rewrite of a block a worker-homed session spoke: main's mirror of the session
 * (`RemoteAgentSession.requestSend`) carries the request to the worker's publisher
 * (`SESSION_HOST_SERVE.sideRequestComplete`) over a pair of RPC links on this thread, so every value crosses as it
 * does between threads (structured clone, a mirrored abort signal). The worker session's request builder takes one
 * ticket for every attempt of a rewrite, a stale refusal there reaches main as a `StaleRequestError`, and `release`
 * drops the worker's request.
 */
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { MessageChannel, type MessagePort } from "node:worker_threads";
import { afterEach, describe, expect, it, vi } from "bun:test";
import type { AssistantMessage, Context, Model, SimpleStreamOptions } from "@oh-my-pi/pi-ai";
import { getBundledModel } from "@oh-my-pi/pi-catalog/models";
import { ModelRegistry } from "@oh-my-pi/pi-coding-agent/config/model-registry";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { AuthStorage } from "@oh-my-pi/pi-coding-agent/session/auth-storage";
import type { SessionSend } from "@oh-my-pi/pi-coding-agent/session/provider-send";
import { StaleRequestError } from "@oh-my-pi/pi-coding-agent/session/session-request-census";
import {
	emptyMirrorState,
	RemoteAgentSession,
	SessionHostClient,
} from "@oh-my-pi/pi-coding-agent/thread/remote-agent-session";
import {
	type RpcApi,
	type RpcEndpoint,
	type RpcFrame,
	RpcLink,
	type RpcMethod,
} from "@oh-my-pi/pi-coding-agent/thread/rpc";
import type { SessionHostProtocol } from "@oh-my-pi/pi-coding-agent/thread/session-mirror";
import { SESSION_HOST_SERVE, type SessionPublisher } from "@oh-my-pi/pi-coding-agent/thread/session-publisher";
import { SpeechEnhancer, type SpeechSendRequest } from "@oh-my-pi/pi-coding-agent/tts/speech-enhancer";

const authStorages: AuthStorage[] = [];
const modelConfigDirs: string[] = [];
const cleanups: (() => void)[] = [];

afterEach(() => {
	vi.restoreAllMocks();
	for (const cleanup of cleanups.splice(0)) cleanup();
	for (const authStorage of authStorages.splice(0)) authStorage.close();
	for (const configDir of modelConfigDirs.splice(0)) fs.rmSync(configDir, { recursive: true, force: true });
});

function tinyModel(): Model {
	const model = getBundledModel("anthropic", "claude-haiku-4-5");
	if (!model) throw new Error("Expected bundled Claude Haiku 4.5 model");
	return model;
}

/** Main's speech enhancer, resolving the tiny role to {@link tinyModel} with a key main holds. */
async function tinyEnhancer(): Promise<SpeechEnhancer> {
	const model = tinyModel();
	const settings = Settings.isolated({ modelRoles: { tiny: `${model.provider}/${model.id}` } });
	const authStorage = await AuthStorage.create(":memory:");
	authStorages.push(authStorage);
	authStorage.keys.setRuntime(model.provider, "test-key");
	const configDir = fs.mkdtempSync(path.join(os.tmpdir(), "omp-speech-bridge-"));
	modelConfigDirs.push(configDir);
	const registry = new ModelRegistry(authStorage, path.join(configDir, "models.yml"), { settings });
	vi.spyOn(registry, "getAvailable").mockReturnValue([model]);
	return new SpeechEnhancer({ settings, registry, sessionId: "session-main" });
}

function textReply(text: string): AssistantMessage {
	return { stopReason: "stop", content: text ? [{ type: "text", text }] : [] } as unknown as AssistantMessage;
}

interface WorkerSend {
	model: Model;
	context: Context;
	options: SimpleStreamOptions;
}

/**
 * The worker session behind the mirror: each `requestSend` of its request builder hands out a fresh request, whose
 * `completeImpl` records what it sends, then answers with `reply`. `reply`'s `refuse` sets the stale refusal the
 * request reports, as the session's sender does when it refuses the ticket at the send.
 */
function workerSession(reply: (refuse: (error: StaleRequestError) => void) => Promise<AssistantMessage>) {
	const sent: WorkerSend[] = [];
	const requestSend = vi.fn((_path: "speech-enhance"): SessionSend => {
		let refusal: StaleRequestError | undefined;
		const completeImpl = async (model: Model, context: Context, options: SimpleStreamOptions) => {
			sent.push({ model, context, options });
			return reply(error => {
				refusal = error;
			});
		};
		return { completeImpl, refusal: () => refusal } as unknown as SessionSend;
	});
	// The worker's own credential: main sends none.
	const resolver = vi.fn((_model: Model, _sessionId?: string) => "worker-credential");
	const session = { sessionId: "worker-session", requestSend, modelRegistry: { find: () => undefined, resolver } };
	return { session, requestSend, resolver, sent };
}

function portEndpoint(port: MessagePort): RpcEndpoint {
	return {
		send: frame => port.postMessage(frame),
		listen: handler => {
			const listener = (frame: RpcFrame): void => handler(frame);
			port.on("message", listener);
			return () => port.off("message", listener);
		},
	};
}

type WorkerApi = { host: RpcMethod<[], object> };

/**
 * The publisher of the worker session `session`, and main's mirror of the session holding it as its host, as the
 * worker's link exports it (kind `"agent-session-host"`, served by {@link SESSION_HOST_SERVE}).
 */
async function mirrorOf(session: object): Promise<{ mirror: RemoteAgentSession; publisher: SessionPublisher }> {
	const channel = new MessageChannel();
	const worker = new RpcLink<WorkerApi, RpcApi>(portEndpoint(channel.port1), { name: "w1↔main" });
	const main = new RpcLink<RpcApi, WorkerApi>(portEndpoint(channel.port2), { name: "main↔w1" });
	cleanups.push(() => {
		main.close();
		worker.close();
		channel.port1.close();
	});
	const publisher = { session, sideRequests: new Map<number, SessionSend>() } as unknown as SessionPublisher;
	worker.exportClass<SessionPublisher, SessionHostProtocol>(
		"agent-session-host",
		(value): value is SessionPublisher => value === publisher,
		SESSION_HOST_SERVE,
	);
	main.importClass<SessionHostClient, SessionHostProtocol>(
		"agent-session-host",
		remote => new SessionHostClient(remote),
	);
	worker.handle("host", () => publisher);
	const host = await main.call("host");
	if (!(host instanceof SessionHostClient)) throw new Error("the worker's publisher did not reach main as a host");
	const mirror = new RemoteAgentSession({
		key: "w1:speaker",
		home: "w1",
		agentId: "Speaker",
		host,
		state: emptyMirrorState(),
		messages: [],
	});
	return { mirror, publisher };
}

describe("speech rewrite of a worker-homed session's block", () => {
	it("is built and sent by the worker session's request builder, and main gets the spoken text", async () => {
		const enhancer = await tinyEnhancer();
		const worker = workerSession(async () => textReply("Spoken text"));
		const { mirror } = await mirrorOf(worker.session);

		const rewritten = await enhancer.rewrite("**Spoken text**", mirror);

		expect(rewritten).toBe("Spoken text");
		expect(worker.requestSend).toHaveBeenCalledTimes(1);
		expect(worker.requestSend).toHaveBeenCalledWith("speech-enhance");
		expect(worker.sent).toHaveLength(1);
		const send = worker.sent[0];
		expect(String(send?.context.messages[0]?.content)).toBe("**Spoken text**");
		expect(send?.model.id).toBe(tinyModel().id);
		expect(send?.options).toMatchObject({
			maxTokens: 1536,
			disableReasoning: true,
			apiKey: "worker-credential",
			sessionId: "worker-session",
		});
		expect(send?.options.signal).toBeInstanceOf(AbortSignal);
		expect(worker.resolver).toHaveBeenCalledWith(expect.objectContaining({ id: tinyModel().id }), "worker-session");
	});

	it("ends at a stale refusal on the worker, which reaches main as that refusal, with no second attempt", async () => {
		const enhancer = await tinyEnhancer();
		const refusal = new StaleRequestError(
			"Cannot send until the committed session context can be rebuilt: a /tree move failed to install",
			"speech-enhance",
		);
		// The worker's sender refused the ticket at the send, and the transport answered with a transient failure:
		// unless the refusal reaches main, main's retry loop sends the block again.
		const worker = workerSession(async refuse => {
			refuse(refusal);
			return {
				stopReason: "error",
				errorMessage: "503 Service Unavailable",
				errorStatus: 503,
				content: [],
			} as unknown as AssistantMessage;
		});
		const { mirror, publisher } = await mirrorOf(worker.session);
		const requestSend = vi.spyOn(mirror, "requestSend");

		expect(await enhancer.rewrite("A block of the reply.", mirror)).toBeNull();

		const request = requestSend.mock.results[0]?.value as SpeechSendRequest | undefined;
		const refused = request?.refusal();
		expect(refused).toBeInstanceOf(StaleRequestError);
		expect({ message: refused?.message, path: refused?.path }).toEqual({
			message: refusal.message,
			path: "speech-enhance",
		});
		expect(worker.requestSend).toHaveBeenCalledTimes(1);
		expect(worker.sent).toHaveLength(1);
		expect(publisher.sideRequests.size).toBe(0);
	});

	it("falls back with nothing sent when the worker session cannot build the request", async () => {
		const enhancer = await tinyEnhancer();
		const requestSend = vi.fn((_path: "speech-enhance"): SessionSend => {
			throw new StaleRequestError(
				"Cannot send until the committed session context can be rebuilt: rebuild failed",
				"speech-enhance",
			);
		});
		const { mirror, publisher } = await mirrorOf({ sessionId: "worker-session", requestSend, modelRegistry: {} });
		const mirrorRequestSend = vi.spyOn(mirror, "requestSend");

		expect(await enhancer.rewrite("A block of the reply.", mirror)).toBeNull();

		const request = mirrorRequestSend.mock.results[0]?.value as SpeechSendRequest | undefined;
		expect(request?.refusal()?.message).toBe(
			"Cannot send until the committed session context can be rebuilt: rebuild failed",
		);
		expect(requestSend).toHaveBeenCalledTimes(1);
		expect(publisher.sideRequests.size).toBe(0);
	});

	it("drops the worker's request at release, so a later attempt of the same id opens a new one", async () => {
		const worker = workerSession(async () => textReply("Spoken text"));
		const { mirror, publisher } = await mirrorOf(worker.session);
		const model = tinyModel();
		const context: Context = {
			systemPrompt: ["Rewrite for speech."],
			messages: [{ role: "user", content: "A block of the reply.", timestamp: 0 }],
		};
		const request = mirror.requestSend("speech-enhance");

		await request.completeImpl(model, context, { maxTokens: 16 });
		await request.completeImpl(model, context, { maxTokens: 16 });
		// Every attempt of one request sends with the ticket its first attempt took.
		expect(worker.requestSend).toHaveBeenCalledTimes(1);
		expect(publisher.sideRequests.size).toBe(1);

		request.release?.();
		// The link keeps order, so this attempt reaches the worker after the release.
		await request.completeImpl(model, context, { maxTokens: 16 });

		expect(worker.requestSend).toHaveBeenCalledTimes(2);
		expect(worker.sent).toHaveLength(3);
		expect(publisher.sideRequests.size).toBe(1);
	});
});
