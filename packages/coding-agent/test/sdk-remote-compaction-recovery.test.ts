import { afterEach, describe, expect, it, vi } from "bun:test";
import * as fs from "node:fs";
import { agentPauseGate, type StreamFn, ThinkingLevel } from "@oh-my-pi/pi-agent-core";
import type { AssistantMessage, Context, Message, Model } from "@oh-my-pi/pi-ai";
import { streamSimpleWithPolicy } from "@oh-my-pi/pi-ai/stream";
import type { ModelSpec } from "@oh-my-pi/pi-ai/types";
import { refusedSendMessages } from "@oh-my-pi/pi-ai/utils/empty-completion-retry";
import { AssistantMessageEventStream } from "@oh-my-pi/pi-ai/utils/event-stream";
import { type SendPolicy, SendRefusedError } from "@oh-my-pi/pi-ai/utils/send-policy";
import { buildModel } from "@oh-my-pi/pi-catalog/build";
import { getBundledModel } from "@oh-my-pi/pi-catalog/models";
import { type ImagePublisher, ImageUrlService } from "@oh-my-pi/pi-coding-agent/blob-broker/service";
import * as streamFallback from "@oh-my-pi/pi-coding-agent/blob-broker/stream-fallback";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import * as daemonClientModule from "@oh-my-pi/pi-coding-agent/daemon/client";
import type { ExtensionFactory } from "@oh-my-pi/pi-coding-agent/extensibility/extensions/types";
import { initializeExtensions } from "@oh-my-pi/pi-coding-agent/modes/runtime-init";
import type { CreateAgentSessionOptions } from "@oh-my-pi/pi-coding-agent/sdk";
import type { AgentSession } from "@oh-my-pi/pi-coding-agent/session/agent-session";
import { cfgProvidersCacheWarming } from "@oh-my-pi/pi-coding-agent/session/settings";
import { createAssistantMessage } from "./helpers/agent-session-setup";
import { asGlobalFetch } from "./helpers/fetch-mock";
import {
	anthropicWire,
	commandUploader,
	compactionMethods,
	pauseUntilAWait,
	png,
	REMOTE_THEN_SOFT,
	replyStream,
	seededExchanges,
	watchAttempts,
	type WireReply,
	type WireRequest,
} from "./helpers/remote-compaction-rig";
import { LeanSessionKit } from "./helpers/sdk-lean-session";

const SONNET = getBundledModel("anthropic", "claude-sonnet-4-6") as Model;
const ANTHROPIC_FILES = "https://api.anthropic.com/v1/files";
/** The image every row sends: the seeded prefix holds it. */
const IMAGE = png(23);
const FIRST_URL = "https://uploads.example.test/first.png";
const SECOND_URL = "https://uploads.example.test/second.png";
const SIDE_QUESTION = "SIDE-QUESTION";

afterEach(() => {
	if (agentPauseGate.userPaused) agentPauseGate.resume();
	vi.restoreAllMocks();
});

const carriesFile = (body: string) => body.includes('"file_id":"file-anthropic-');
const carriesInline = (body: string) => body.includes('"type":"base64"');

/** Polls `done` every 10 ms, for at most 3 s. */
async function until(done: () => boolean): Promise<void> {
	for (let waited = 0; waited < 3_000 && !done(); waited += 10) await Bun.sleep(10);
}

/** One base call the image-source fallback made: what it sent and how its reply ended. */
interface WrappedSend {
	context: Context;
	ended: Promise<{ stopReason: string; refused: boolean }>;
}

/** One request through the image-source fallback: each base call it made, and its end. */
interface WrappedRequest {
	attempt: boolean;
	sends: WrappedSend[];
	done: Promise<unknown>;
}

/**
 * Records each request the session's image-source fallback (`wrapStreamFnWithBlobUrlFallback`) takes, with every call
 * it makes to the stream below it: a second call is a replay. `attempt` says whether a remote attempt's compact() ran
 * as the request started.
 */
function watchFallbackWrapper(attempt: () => boolean): WrappedRequest[] {
	const requests: WrappedRequest[] = [];
	const real = streamFallback.wrapStreamFnWithBlobUrlFallback;
	vi.spyOn(streamFallback, "wrapStreamFnWithBlobUrlFallback").mockImplementation((base, resolveBroker, step) => {
		const owners = new WeakMap<object, WrappedRequest>();
		const counted: StreamFn = async (model, context, options) => {
			const stream = await base(model, context, options);
			const owner = options ? owners.get(options) : undefined;
			owner?.sends.push({
				context,
				ended: stream.result().then(
					message => ({ stopReason: message.stopReason, refused: refusedSendMessages.has(message) }),
					(error: unknown) => ({
						stopReason: `thrown: ${error instanceof Error ? error.message : String(error)}`,
						refused: false,
					}),
				),
			});
			return stream;
		};
		const wrapped = real(counted, resolveBroker, step);
		return async (model, context, options) => {
			const keyed = { ...options };
			const request: WrappedRequest = { attempt: attempt(), sends: [], done: Promise.resolve() };
			owners.set(keyed, request);
			requests.push(request);
			const stream = await wrapped(model, context, keyed);
			request.done = stream.result().catch(() => undefined);
			return stream;
		};
	});
	return requests;
}

/**
 * Each fallback context of the session's image broker, as whether a remote attempt ran then: the ordinary recovery,
 * and a guarded request's, which goes through the broker's guarded publisher.
 */
function watchFallbacks(attempt: () => boolean): boolean[] {
	const calls: boolean[] = [];
	const real = ImageUrlService.prototype.fallbackContext;
	vi.spyOn(ImageUrlService.prototype, "fallbackContext").mockImplementation(function (this: ImageUrlService, ...args) {
		calls.push(attempt());
		return Reflect.apply(real, this, args);
	});
	// The base has no guarded publisher; its guarded requests recover through `fallbackContext` above.
	if ("guarded" in ImageUrlService.prototype) {
		const guarded = ImageUrlService.prototype.guarded;
		vi.spyOn(ImageUrlService.prototype, "guarded").mockImplementation(function (this: ImageUrlService, ...args) {
			const publisher: ImagePublisher = Reflect.apply(guarded, this, args);
			return {
				...publisher,
				fallbackContext: (context, model) => {
					calls.push(attempt());
					return publisher.fallbackContext(context, model);
				},
			};
		});
	}
	return calls;
}

const lines = (log: string) => (fs.existsSync(log) ? fs.readFileSync(log, "utf8").trim().split("\n").length : 0);

interface RecoveryRig {
	kit: LeanSessionKit;
	session: AgentSession;
	watch: ReturnType<typeof watchAttempts>;
	wire: WireRequest[];
	wrapped: WrappedRequest[];
	fallbacks: boolean[];
	/** The Anthropic Files uploads, in order. */
	uploads: string[];
}

/**
 * An SDK session on Claude whose seeded prefix holds {@link IMAGE}, with image URLs on through `settings` and the
 * daemon unreachable. Its requests go through the real Anthropic provider to the local Messages API (`wire`); Files
 * uploads and loopback servers are answered locally.
 */
async function recoveryRig(
	kit: LeanSessionKit,
	settings: Settings,
	wire: Parameters<typeof anthropicWire>[0] = {},
	start: Partial<CreateAgentSessionOptions> = {},
): Promise<RecoveryRig> {
	const watch = watchAttempts();
	const attempt = () => watch.current() !== undefined;
	const requests = anthropicWire(wire);
	const wrapped = watchFallbackWrapper(attempt);
	const fallbacks = watchFallbacks(attempt);
	vi.spyOn(daemonClientModule, "daemonClient").mockRejectedValue(new Error("no daemon in this test"));
	const uploads: string[] = [];
	const realFetch = globalThis.fetch;
	vi.spyOn(globalThis, "fetch").mockImplementation(
		asGlobalFetch(async (input, init) => {
			const url = input instanceof Request ? input.url : String(input);
			if (url === ANTHROPIC_FILES) {
				uploads.push(url);
				return Response.json({ id: `file-anthropic-${uploads.length}`, mime_type: "image/png", size_bytes: 100 });
			}
			if (url.startsWith("http://127.0.0.1")) return realFetch(input, init);
			throw new Error(`Unexpected request to ${url}`);
		}),
	);
	const session = await kit.start({
		model: SONNET,
		sessionManager: seededExchanges(kit.dir.path(), SONNET, { image: IMAGE }),
		settings,
		...start,
	});
	return { kit, session, watch, wire: requests, wrapped, fallbacks, uploads };
}

/** An ordinary side request that sends {@link IMAGE}, through the session's provider transform. */
const ordinaryRequest = (session: AgentSession) =>
	session.agent.buildSideRequestContext([
		{ role: "user", content: [{ type: "text", text: "ORDINARY" }, IMAGE], timestamp: 1 } satisfies Message,
	]);

/** A reply that ends, before any content, in an error; `marked` puts it among the refused sends. */
function errorStream(model: Model, marked: boolean): AssistantMessageEventStream {
	const message: AssistantMessage = {
		...createAssistantMessage(""),
		api: model.api,
		provider: model.provider,
		model: model.id,
		stopReason: "error",
		errorMessage: "the request was not sent",
	};
	if (marked) refusedSendMessages.add(message);
	const stream = new AssistantMessageEventStream();
	queueMicrotask(() => stream.push({ type: "error", reason: "error", error: message }));
	return stream;
}

describe("a refused send at the image-source fallback", () => {
	/** Drives the real fallback with a real broker over a provider-file context whose first reply is an error. */
	async function throughTheWrapper(marked: boolean) {
		const dir = fs.mkdtempSync(`${process.env.TMPDIR ?? "/tmp"}/pi-p11u-`);
		try {
			const broker = new ImageUrlService(dir, [], { daemon: false });
			const fallback = vi.spyOn(broker, "fallbackContext");
			const contexts: Context[] = [];
			const base: StreamFn = (model, context) => {
				contexts.push(context);
				return contexts.length === 1 ? errorStream(model, marked) : replyStream(model);
			};
			const context: Context = {
				messages: [
					{
						role: "user",
						content: [{ ...IMAGE, providerFile: { provider: "anthropic", id: "file-anthropic-1" } }],
						timestamp: 0,
					},
				],
			};
			const events: string[] = [];
			const wrapped = streamFallback.wrapStreamFnWithBlobUrlFallback(base, () => broker);
			for await (const event of await wrapped(SONNET, context)) events.push(event.type);
			return {
				fallbacks: fallback.mock.calls.length,
				calls: contexts.length,
				replay: contexts[1] && JSON.stringify(contexts[1].messages),
				events,
			};
		} finally {
			fs.rmSync(dir, { recursive: true, force: true });
		}
	}

	it("(P11u) an error marked as a refused send gets no fallback context and no replay (injected event)", async () => {
		const result = await throughTheWrapper(true);
		expect({ fallbacks: result.fallbacks, calls: result.calls }).toEqual({ fallbacks: 0, calls: 1 });
		expect(result.events).toEqual(["error"]);
	});

	it("(P11u) control: the same error unmarked takes one fallback context and one inline replay", async () => {
		const result = await throughTheWrapper(false);
		expect({ fallbacks: result.fallbacks, calls: result.calls }).toEqual({ fallbacks: 1, calls: 2 });
		expect(result.replay).not.toContain("providerFile");
	});

	/**
	 * A remote compaction on Claude whose native request carries the file of a completed ordinary upload. With
	 * `pause`, the user pause falls on that request after its hold, so its send policy refuses it in the fetch.
	 */
	async function compactAfterAnUpload(pause: boolean) {
		await using kit = new LeanSessionKit("pi-remote-compaction-recovery-", { keys: ["anthropic"] });
		let paused = false;
		const settings = Settings.isolated({
			...REMOTE_THEN_SOFT,
			"images.urls.enabled": true,
			"images.urls.backends": ["provider-files"],
		});
		const h = await recoveryRig(kit, settings, {
			beforeAdmit: policy => {
				if (!pause || paused || !h.watch.policies.has(policy)) return;
				paused = true;
				pauseUntilAWait();
			},
			answer: request => (request.policy && h.watch.policies.has(request.policy) ? "compaction" : "ok"),
		});
		await ordinaryRequest(h.session);
		await h.session.compact().catch(() => undefined);
		const first = h.wrapped.find(request => request.attempt);
		return {
			paused,
			uploads: h.uploads.length,
			ended: await first?.sends[0]?.ended,
			calls: first?.sends.length,
			fallbacks: h.fallbacks.filter(Boolean).length,
			sent: h.wire.filter(request => request.policy && h.watch.policies.has(request.policy)).map(r => r.body),
			methods: compactionMethods(h.session.sessionManager),
		};
	}

	it("(P11) a guarded Claude send refused by a pause after its hold reaches the fallback marked, and is not replayed", async () => {
		const result = await compactAfterAnUpload(true);
		expect(result.paused).toBe(true);
		// The real event: the provider's error for the request its send policy refused, marked as a refused send.
		expect(result.ended).toEqual({ stopReason: "error", refused: true });
		expect({ calls: result.calls, fallbacks: result.fallbacks, sent: result.sent.length }).toEqual({
			calls: 1,
			fallbacks: 0,
			sent: 0,
		});
	});

	it("(P11) control: with no pause the guarded send goes out once, carrying the uploaded file", async () => {
		const result = await compactAfterAnUpload(false);
		expect(result.uploads).toBe(1);
		expect({ calls: result.calls, fallbacks: result.fallbacks, sent: result.sent.length }).toEqual({
			calls: 1,
			fallbacks: 0,
			sent: 1,
		});
		expect(carriesFile(result.sent[0]!)).toBe(true);
	});
});

describe("a refused send through an OpenAI-compatible proxy (round 15)", () => {
	/** An image with inline bytes and a URL: the request goes through the image-source fallback. */
	const urlImage = { ...IMAGE, url: FIRST_URL };
	/** A Responses turn that says "ok". */
	const completedTurn = () => {
		const events = [
			{ type: "response.created", response: { id: "resp_proxy", status: "in_progress" } },
			{
				type: "response.output_item.done",
				output_index: 0,
				item: {
					type: "message",
					role: "assistant",
					status: "completed",
					content: [{ type: "output_text", text: "ok" }],
				},
			},
			{
				type: "response.completed",
				response: { id: "resp_proxy", status: "completed", usage: { total_tokens: 2 } },
			},
		];
		return new Response(events.map(event => `data: ${JSON.stringify(event)}\n\n`).join(""), {
			headers: { "content-type": "text/event-stream" },
		});
	};

	/**
	 * A guarded request on a Responses model behind a loopback proxy (not an official endpoint, so the leaked-thinking
	 * wrapper runs), through the real image-source fallback and a real broker. With `refuseFirst`, the policy refuses
	 * the first send at its admission without recording it (a pause after the hold); else the proxy answers the first
	 * POST with a 400.
	 */
	async function throughTheProxy(refuseFirst: boolean) {
		const posts: string[] = [];
		using server = Bun.serve({
			hostname: "127.0.0.1",
			port: 0,
			fetch: async request => {
				posts.push(await request.text());
				if (!refuseFirst && posts.length === 1) {
					return Response.json({ error: { message: "the image could not be fetched" } }, { status: 400 });
				}
				return completedTurn();
			},
		});
		const model = buildModel({
			api: "openai-responses",
			provider: "openai",
			id: "proxy-responses-test",
			name: "Proxy Responses Test",
			baseUrl: `http://127.0.0.1:${server.port}/v1`,
			contextWindow: 200_000,
			maxTokens: 8192,
			input: ["text", "image"],
			reasoning: false,
			cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
		} satisfies ModelSpec<"openai-responses">);
		let admits = 0;
		const policy: SendPolicy = {
			admit: () => {
				admits++;
				if (refuseFirst && admits === 1) throw new SendRefusedError("paused after the request's hold");
			},
			admitCredential: () => {},
			refuse: error => {
				throw error;
			},
			refusal: () => undefined,
		};
		const dir = fs.mkdtempSync(`${process.env.TMPDIR ?? "/tmp"}/pi-p12h-`);
		try {
			const broker = new ImageUrlService(dir, [], { daemon: false });
			const fallback = vi.spyOn(broker, "fallbackContext");
			let invocations = 0;
			const base: StreamFn = (baseModel, context, options) => {
				invocations++;
				return streamSimpleWithPolicy(policy, baseModel, context, { ...options, apiKey: "test" });
			};
			const context: Context = {
				messages: [{ role: "user", content: [{ type: "text", text: "describe" }, urlImage], timestamp: 0 }],
			};
			const stream = await streamFallback.wrapStreamFnWithBlobUrlFallback(base, () => broker)(model, context);
			const message = await stream.result();
			return {
				admits,
				invocations,
				fallbacks: fallback.mock.calls.length,
				posts: posts.length,
				refused: refusedSendMessages.has(message),
				stop: message.stopReason,
				latched: policy.refusal() !== undefined,
			};
		} finally {
			fs.rmSync(dir, { recursive: true, force: true });
		}
	}

	it("(P12h) a send refused at admission keeps its marker through the leaked-thinking wrapper: no fallback, no replay", async () => {
		expect(await throughTheProxy(true)).toEqual({
			admits: 1,
			invocations: 1,
			fallbacks: 0,
			posts: 0,
			refused: true,
			stop: "error",
			latched: false,
		});
	});

	it("(P12h) control: a genuine provider error through the same proxy takes one fallback and one inline replay", async () => {
		expect(await throughTheProxy(false)).toEqual({
			admits: 2,
			invocations: 2,
			fallbacks: 1,
			posts: 2,
			refused: false,
			stop: "stop",
			latched: false,
		});
	});
});

describe("a rejected image on a guarded request", () => {
	/**
	 * A remote compaction on Claude whose native request carries the file of a completed ordinary upload, with a URL
	 * destination configured after the Files backend. The local API rejects that request's image; with `pause`, the user
	 * pause falls on the next request of the attempt after its hold.
	 */
	async function compactThroughARejection(pause: boolean) {
		await using kit = new LeanSessionKit("pi-remote-compaction-recovery-", { keys: ["anthropic"] });
		const log = kit.dir.join("uploads.log");
		let attemptSends = 0;
		let paused = false;
		const h = await recoveryRig(
			kit,
			Settings.isolated({
				...REMOTE_THEN_SOFT,
				"images.urls.enabled": true,
				"images.urls.backends": ["provider-files", "command"],
				"images.urls.command": commandUploader(kit.dir.path(), log, FIRST_URL),
			}),
			{
				beforeAdmit: policy => {
					if (!h.watch.policies.has(policy)) return;
					attemptSends++;
					if (pause && attemptSends === 2) {
						paused = true;
						pauseUntilAWait();
					}
				},
				answer: request => {
					if (!request.policy || !h.watch.policies.has(request.policy)) return "ok";
					return carriesFile(request.body) ? "reject" : "compaction";
				},
			},
		);
		await ordinaryRequest(h.session);
		const published = lines(log);
		await h.session.compact().catch(() => undefined);
		return {
			paused,
			published: lines(log) - published,
			sent: h.wire.filter(request => request.policy && h.watch.policies.has(request.policy)).map(r => r.body),
			methods: compactionMethods(h.session.sessionManager),
		};
	}

	it("(P13) a rejected file reference publishes nothing, and a pause after the replay's hold sends no replay", async () => {
		const result = await compactThroughARejection(true);
		expect(result.paused).toBe(true);
		expect(carriesFile(result.sent[0] ?? "")).toBe(true);
		expect({ published: result.published, replays: result.sent.length - 1 }).toEqual({ published: 0, replays: 0 });
	});

	it("(P13) with no pause the rejected file reference is replayed once inline, publishing nothing, and commits", async () => {
		const result = await compactThroughARejection(false);
		expect(result.published).toBe(0);
		expect(result.sent).toHaveLength(2);
		expect(carriesInline(result.sent[1]!)).toBe(true);
		expect(result.sent[1]).not.toContain(FIRST_URL);
		expect(result.methods).toEqual(["remote"]);
	});
});

describe("a guarded cache refresh whose image is refused or rejected", () => {
	/**
	 * An SDK session on Claude that warms its prompt cache, with `backends` for images and `hooks` as extensions. The
	 * first ordinary turn sends the seeded history, so its image takes the first destination; `refresh` then runs the
	 * refresh armed for it.
	 */
	async function warmed(
		kit: LeanSessionKit,
		backends: Record<string, unknown>,
		wire: Parameters<typeof anthropicWire>[0] = {},
		hooks: ExtensionFactory[] = [],
	) {
		const setTimer = vi.spyOn(globalThis, "setTimeout");
		const settings = Settings.isolated({
			"compaction.enabled": false,
			"retry.enabled": false,
			"images.urls.enabled": true,
			...backends,
		});
		cfgProvidersCacheWarming.set(settings, "idle");
		const h = await recoveryRig(kit, settings, wire, {
			// With a thinking budget, a refresh would change the cached request.
			thinkingLevel: ThinkingLevel.Off,
			extensions: [pi => pi.on("cache_warming_decision", () => ({ action: "warm" })), ...hooks],
		});
		if (hooks.length > 0) {
			await initializeExtensions(h.session, { reportSendError: () => {}, reportRuntimeError: () => {} });
		}
		await h.session.sendUserMessage("continue");
		const turn = h.wire.at(-1);
		// Only the refresh of that request waits past four minutes and short of five: its cache entry's lifetime.
		const armed = setTimer.mock.calls.findLast(([, delay]) => delay! > 240_000 && delay! < 300_000);
		const refresh = async () => {
			const before = h.wrapped.length;
			(armed![0] as () => void)();
			await until(() => h.wrapped.length > before);
			await Promise.all(h.wrapped.slice(before).map(request => request.done));
		};
		return { ...h, turn, armed: armed !== undefined, refresh };
	}

	/** Refreshes a warmed request that carries an uploaded file; `reply` answers the refresh's first guarded send. */
	async function refreshAFile(reply: "marked" | "unmarked" | "expired") {
		await using kit = new LeanSessionKit("pi-remote-compaction-refresh-", { keys: ["anthropic"] });
		const scripted: Context[] = [];
		let clock: { mockRestore(): void } | undefined;
		const h = await warmed(
			kit,
			{ "images.urls.backends": ["provider-files"] },
			{
				guarded: (_policy, model, context) => {
					scripted.push(context);
					if (scripted.length > 1 || reply === "expired") return undefined;
					return errorStream(model, reply === "marked");
				},
				answer: request => {
					if (reply !== "expired" || request.transport !== "guarded" || !request.policy || clock) return "ok";
					// The entry passes its expiry floor while the refresh is on the wire. The next admission the request
					// asks, as a provider resend does, stops the warmer, and the stop aborts the refresh's controller; the
					// fetch then fails as an aborted fetch does.
					const now = Date.now() + 10 * 60_000;
					clock = vi.spyOn(Date, "now").mockReturnValue(now);
					try {
						request.policy.admit();
					} catch {
						// The warmer refuses the resend after its stop.
					}
					return "aborted";
				},
			},
		);
		const plainBefore = h.wire.filter(request => request.transport === "plain").length;
		await h.refresh();
		clock?.mockRestore();
		const wrapped = h.wrapped.at(-1);
		return {
			armed: h.armed,
			turnCarriesFile: carriesFile(h.turn?.body ?? ""),
			guardedCalls: scripted.length,
			firstGuarded: scripted[0] && JSON.stringify(scripted[0].messages),
			ended: await wrapped?.sends[0]?.ended,
			fallbacks: h.fallbacks.length,
			sent: h.wire.filter(request => request.transport === "guarded").map(request => request.body),
			plainDuringRefresh: h.wire.filter(request => request.transport === "plain").length - plainBefore,
		};
	}

	it("(P12) the refresh's guarded send gets a marked error: no fallback context and no replay (injected event)", async () => {
		const result = await refreshAFile("marked");
		expect({ armed: result.armed, turnCarriesFile: result.turnCarriesFile }).toEqual({
			armed: true,
			turnCarriesFile: true,
		});
		// The refresh took the guarded stream, with the file-bearing request; the plain stream sent nothing for it.
		expect(result.firstGuarded).toContain("providerFile");
		expect(result.plainDuringRefresh).toBe(0);
		expect({ guardedCalls: result.guardedCalls, fallbacks: result.fallbacks, sent: result.sent }).toEqual({
			guardedCalls: 1,
			fallbacks: 0,
			sent: [],
		});
	});

	it("(P12) control: the same error unmarked is replayed once inline through the guarded stream", async () => {
		const result = await refreshAFile("unmarked");
		expect(result.turnCarriesFile).toBe(true);
		expect({ guardedCalls: result.guardedCalls, fallbacks: result.fallbacks }).toEqual({
			guardedCalls: 2,
			fallbacks: 1,
		});
		expect(result.sent).toHaveLength(1);
		expect(carriesInline(result.sent[0]!)).toBe(true);
		expect(carriesFile(result.sent[0]!)).toBe(false);
	});

	it("(P12e) a refresh that passes its expiry floor on the wire is aborted, and the aborted error gets no fallback", async () => {
		const result = await refreshAFile("expired");
		expect(result.ended?.stopReason).toBe("aborted");
		expect({ guardedCalls: result.guardedCalls, fallbacks: result.fallbacks, sent: result.sent.length }).toEqual({
			guardedCalls: 1,
			fallbacks: 0,
			sent: 1,
		});
	});

	/**
	 * Two URL destinations, a command uploader then a loopback HTTP uploader, configured before the session starts.
	 * The refresh's guarded send is rejected by the local API while it carries the first destination's URL.
	 */
	async function refreshAUrl() {
		await using kit = new LeanSessionKit("pi-remote-compaction-refresh-", { keys: ["anthropic"] });
		const log = kit.dir.join("uploads.log");
		let second = 0;
		using server = Bun.serve({
			hostname: "127.0.0.1",
			port: 0,
			fetch: async request => {
				await request.arrayBuffer();
				second++;
				return Response.json({ image: { url: SECOND_URL, id: `a5-${second}` } });
			},
		});
		const answer = (request: WireRequest): WireReply =>
			request.transport === "guarded" && request.body.includes(FIRST_URL) ? "reject" : "ok";
		const h = await warmed(
			kit,
			{
				"images.urls.backends": ["command", "chevereto"],
				"images.urls.command": commandUploader(kit.dir.path(), log, FIRST_URL),
				"images.urls.options": { chevereto: { endpoint: `http://127.0.0.1:${server.port}/api/1/upload` } },
				"images.urls.credentials": { chevereto: { apiKey: "a5-key" } },
			},
			{ answer },
		);
		const firstPublished = lines(log);
		await h.refresh();
		return {
			armed: h.armed,
			turnCarriesFirst: (h.turn?.body ?? "").includes(FIRST_URL),
			firstPublished,
			second,
			sent: h.wire.filter(request => request.transport === "guarded").map(request => request.body),
		};
	}

	it("(P14) a refresh rejected with the first destination's URL publishes nothing to the second", async () => {
		const result = await refreshAUrl();
		const { armed, turnCarriesFirst, firstPublished } = result;
		expect({ armed, turnCarriesFirst, firstPublished }).toEqual({
			armed: true,
			turnCarriesFirst: true,
			firstPublished: 1,
		});
		expect(result.second).toBe(0);
	});

	it("(P14c) the rejected refresh is replayed once inline through the guarded stream", async () => {
		const result = await refreshAUrl();
		expect(result.sent).toHaveLength(2);
		expect(result.sent[0]).toContain(FIRST_URL);
		expect(carriesInline(result.sent[1]!)).toBe(true);
		expect(result.sent[1]).not.toContain(SECOND_URL);
	});

	/**
	 * A warmed request whose `before_provider_request` hook, once armed, asks for an ephemeral turn: in the refresh of
	 * that request (`during: "refresh"`) or in a later ordinary turn. The first turn runs the hook unarmed.
	 */
	async function hookAsksForASideTurn(during: "refresh" | "turn") {
		await using kit = new LeanSessionKit("pi-remote-compaction-refresh-", { keys: ["anthropic"] });
		let armed = false;
		let outcome: string | undefined;
		let guardedCalls = 0;
		const hook: ExtensionFactory = pi =>
			pi.on("before_provider_request", async (_event, ctx) => {
				if (!armed) return;
				armed = false;
				try {
					await ctx.runEphemeralTurn!({ promptText: SIDE_QUESTION });
					outcome = "sent";
				} catch (error) {
					outcome = String(error);
				}
			});
		const counted = () => {
			guardedCalls++;
			return undefined;
		};
		const h = await warmed(kit, { "images.urls.enabled": false }, { guarded: counted }, [hook]);
		armed = true;
		if (during === "refresh") await h.refresh();
		else await h.session.sendUserMessage("ORDINARY-TURN");
		await until(() => outcome !== undefined);
		return {
			armed: h.armed,
			outcome,
			guardedCalls,
			side: h.wire.filter(request => request.body.includes(SIDE_QUESTION)).map(request => request.transport),
		};
	}

	it("(P27) a payload hook the guarded refresh reaches cannot start an ephemeral turn", async () => {
		const result = await hookAsksForASideTurn("refresh");
		// The refresh took the guarded stream, and the hook ran in it.
		expect({ armed: result.armed, guardedCalls: result.guardedCalls }).toEqual({ armed: true, guardedCalls: 1 });
		expect({ side: result.side, outcome: result.outcome }).toEqual({
			side: [],
			outcome: expect.stringContaining("GuardedEphemeralTurnError"),
		});
	});

	it("(P27) control: the same hook in an ordinary turn sends its side turn once", async () => {
		const result = await hookAsksForASideTurn("turn");
		expect(result.outcome).toBe("sent");
		expect(result.side).toEqual(["plain"]);
	});
});
