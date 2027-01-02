import { afterEach, describe, expect, it, vi } from "bun:test";
import * as fs from "node:fs";
import type { ImageContent, Message, Model } from "@oh-my-pi/pi-ai";
import { getBundledModel } from "@oh-my-pi/pi-catalog/models";
import { LocalBlobBackend } from "@oh-my-pi/pi-coding-agent/blob-broker/broker";
import { BLOB_CALL_CHUNK_CHARS, BLOB_MODULE_VERSION } from "@oh-my-pi/pi-coding-agent/blob-broker/protocol";
import * as credentialModule from "@oh-my-pi/pi-coding-agent/blob-broker/provider-file-credential";
import {
	cfgImagesUrlsBackends,
	cfgImagesUrlsCommand,
	cfgImagesUrlsEnabled,
} from "@oh-my-pi/pi-coding-agent/blob-broker/settings";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import * as daemonClientModule from "@oh-my-pi/pi-coding-agent/daemon/client";
import type { DaemonClient } from "@oh-my-pi/pi-coding-agent/daemon/protocol";
import { initializeExtensions } from "@oh-my-pi/pi-coding-agent/modes/runtime-init";
import type { CreateAgentSessionOptions } from "@oh-my-pi/pi-coding-agent/sdk";
import type { AgentSession } from "@oh-my-pi/pi-coding-agent/session/agent-session";
import * as providerMediaModule from "@oh-my-pi/pi-coding-agent/session/provider-media";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import { encodeRawPng } from "@oh-my-pi/pi-coding-agent/utils/png-encode";
import { createAssistantMessage } from "./helpers/agent-session-setup";
import { asGlobalFetch } from "./helpers/fetch-mock";
import {
	CONTEXT_MARKER,
	commandUploader,
	contextImageHook,
	FILLER,
	png,
	REMOTE_THEN_SOFT,
	seededExchanges,
	watchAttempts,
} from "./helpers/remote-compaction-rig";
import { LeanSessionKit } from "./helpers/sdk-lean-session";
import { assistantMsg, userMsg } from "./utilities";

const gpt52 = getBundledModel("openai", "gpt-5.2") as Model;
/** OpenAI V1 native compaction (`/responses/compact`) on the live model, whose Responses API takes image URLs. */
const MODEL: Model = {
	...gpt52,
	remoteCompaction: { ...gpt52.remoteCompaction, enabled: true, v2StreamingEnabled: false },
};
/** The fresh image of every row, in the seeded prefix. */
const IMAGE = png(11);
const UPLOADED_URL = "https://uploads.example.test/a5.png";
const OPENAI_FILES = "https://api.openai.com/v1/files";

/** A stored (uncompressed) PNG of noise whose base64 form spans two daemon call chunks. */
function largePng(): ImageContent {
	const side = 1_200;
	const pixels = new Uint8Array(side * side * 3);
	let state = 0x9e3779b9;
	for (let index = 0; index < pixels.length; index++) {
		state = (Math.imul(state, 1_664_525) + 1_013_904_223) >>> 0;
		pixels[index] = state >>> 24;
	}
	const data = Buffer.from(encodeRawPng(pixels, side, side, 3, 0)).toString("base64");
	if (data.length <= BLOB_CALL_CHUNK_CHARS || data.length > 2 * BLOB_CALL_CHUNK_CHARS) {
		throw new Error(`large PNG is ${data.length} base64 characters`);
	}
	return { type: "image", data, mimeType: "image/png" };
}

afterEach(() => {
	vi.restoreAllMocks();
});

/**
 * A backend primitive call, and whether a remote attempt's compact() ran as it was made. `url`: for an in-process
 * backend call, the URL of the publication it returned, once it settled with one.
 */
interface Call {
	what: string;
	attempt: boolean;
	url?: string;
	/** The expiry of the publication the call returned, if it has one. */
	expiresAt?: number;
}

/** A daemon with the `blob` module that answers every call locally; `calls` names each call with its method. */
function fakeDaemon(calls: Call[], attempt: () => boolean) {
	const published = new Set<string>();
	const publication = (key: string) => ({
		url: `http://127.0.0.1:9/blob/${key}.png`,
		destination: "direct",
		bytes: 1,
	});
	const fake = {
		welcome: { v: 1, daemon: { pid: 1, build: "0.0.0", startedAt: 0 }, caps: { blob: BLOB_MODULE_VERSION } },
		async open() {
			calls.push({ what: "open", attempt: attempt() });
			return { unit: { id: "a5-blob-unit" }, lease: "a5-lease", created: false };
		},
		async release() {},
		async request() {
			return { unit: { state: "running" } };
		},
		async call(_module: string, method: string, params?: unknown) {
			const record = typeof params === "object" && params !== null ? params : {};
			const key = "key" in record && typeof record.key === "string" ? record.key : "";
			const bytes = "data" in record || "upload" in record;
			calls.push({ what: method === "blob" ? (bytes ? "blob:bytes" : "blob:probe") : method, attempt: attempt() });
			if (method === "blob") {
				if (bytes) published.add(key);
				return published.has(key) ? { publication: publication(key) } : {};
			}
			if (method === "lazy") return { publication: publication(key) };
			return {};
		},
		async attach() {
			calls.push({ what: "attach", attempt: attempt() });
			return {
				unit: { id: "a5-blob-unit" },
				send: () => true,
				drained: async () => {},
				start: () => {},
				close: () => {},
				ref: () => {},
				unref: () => {},
			};
		},
		onCompletion: () => () => {},
		onNotify: () => () => {},
		onUnit: () => () => {},
		onReconnect: () => () => {},
		close: () => {},
	};
	// A test double: it answers only the calls the blob backend makes, with the fields it reads.
	const client = fake as unknown as DaemonClient;
	return client;
}

interface PublicationRig {
	session: AgentSession;
	watch: ReturnType<typeof watchAttempts>;
	calls: Call[];
	/** Each native compaction request the attempt sent. */
	native: string[];
	/** Each OpenAI Files POST, and whether a remote attempt's compact() ran as it was sent. */
	files: Call[];
}

/**
 * An SDK session whose seeded prefix holds {@link IMAGE}, with image URLs on through `settings`. With `daemon`, the
 * session reaches a fake daemon; without it the daemon is unreachable and the in-process backend serves. Counts the
 * backend's primitive calls: `ensureBlob`, `lookupBlob` and `ensureLazy` of the in-process backend, and every daemon
 * call.
 */
async function publicationRig(
	kit: LeanSessionKit,
	settings: Record<string, unknown>,
	options: {
		daemon?: boolean;
		image?: ImageContent;
		seed?: (dir: string) => SessionManager;
		start?: Partial<CreateAgentSessionOptions>;
	} = {},
): Promise<PublicationRig> {
	const watch = watchAttempts();
	const attempt = () => watch.current() !== undefined;
	const calls: Call[] = [];
	if (options.daemon) {
		vi.spyOn(daemonClientModule, "daemonClient").mockResolvedValue(fakeDaemon(calls, attempt));
	} else {
		vi.spyOn(daemonClientModule, "daemonClient").mockRejectedValue(new Error("no daemon in this test"));
	}
	for (const method of ["ensureBlob", "lookupBlob", "ensureLazy"] as const) {
		const real = LocalBlobBackend.prototype[method];
		vi.spyOn(LocalBlobBackend.prototype, method).mockImplementation(function (
			this: LocalBlobBackend,
			...args: unknown[]
		) {
			const call: Call = { what: method, attempt: attempt() };
			calls.push(call);
			const result: ReturnType<typeof real> = Reflect.apply(real, this, args);
			void result.then(
				publication => {
					if (publication) {
						call.url = publication.url;
						call.expiresAt = publication.expiresAt;
					}
				},
				() => {},
			);
			return result;
		});
	}
	const native: string[] = [];
	const files: Call[] = [];
	const realFetch = globalThis.fetch;
	vi.spyOn(globalThis, "fetch").mockImplementation(
		asGlobalFetch(async (input, init) => {
			const url = input instanceof Request ? input.url : String(input);
			if (url.endsWith("/responses/compact")) {
				if (attempt()) native.push(typeof init?.body === "string" ? init.body : "");
				return Response.json({ output: [{ type: "compaction", encrypted_content: "opaque-state" }] });
			}
			if (url === OPENAI_FILES) {
				files.push({ what: "files", attempt: attempt() });
				return Response.json({ id: `file-openai-${files.length}`, bytes: 100, status: "processed" });
			}
			// The in-process server and loopback uploaders.
			if (url.startsWith("http://127.0.0.1")) return realFetch(input, init);
			throw new Error(`Unexpected request to ${url}`);
		}),
	);
	const session = await kit.start({
		model: MODEL,
		sessionManager:
			options.seed?.(kit.dir.path()) ?? seededExchanges(kit.dir.path(), MODEL, { image: options.image ?? IMAGE }),
		settings: Settings.isolated({ ...REMOTE_THEN_SOFT, "images.urls.enabled": true, ...settings }),
		...options.start,
	});
	if (options.daemon) {
		// The service opens its daemon unit in the background as it is built (its prewarm). Wait for that open, so a
		// daemon call counted in an attempt is one the attempt made.
		for (let tries = 0; tries < 200 && !calls.some(call => call.what === "open"); tries++) await Bun.sleep(5);
		expect(calls.filter(call => call.what === "open").map(call => call.attempt)).toEqual([false]);
	}
	return { session, watch, calls, native, files };
}

/** An ordinary side request that sends `image` ({@link IMAGE} by default), through the same provider transform. */
const ordinaryRequest = (session: AgentSession, image: ImageContent = IMAGE) =>
	session.agent.buildSideRequestContext([
		{ role: "user", content: [{ type: "text", text: "ORDINARY" }, image], timestamp: 1 } satisfies Message,
	]);

const inAttempt = (calls: Call[]) => calls.filter(call => call.attempt).map(call => call.what);
const carriesInline = (body: string) => body.includes("data:image/png;base64,");
/** A frame or image carried as a URL the session serves (the in-process server, or the fake daemon's). */
const carriesServed = (text: string) => text.includes("http://127.0.0.1");

const TOOL_CALL_ID = "call_a5_log";
/** About 8,000 tokens of distinct log lines: a tool result snapcompact sends as frames. */
const TOOL_OUTPUT = Array.from(
	{ length: 700 },
	(_, line) => `${String(line).padStart(4, "0")} worker=${line % 7} status=ok latency=${(line * 37) % 1000}ms`,
).join("\n");
/**
 * About 8,000 tokens of distinct lines in the shape of {@link TOOL_OUTPUT}, which clears the frame savings gate: a system
 * prompt snapcompact sends as frames.
 */
const SYSTEM_TEXT = Array.from(
	{ length: 700 },
	(_, line) => `${String(line).padStart(4, "0")} policy=${line % 7} status=ok timeout=${(line * 53) % 1000}ms`,
).join("\n");

const toolCall = () => ({
	...createAssistantMessage(""),
	api: MODEL.api,
	provider: MODEL.provider,
	model: MODEL.id,
	content: [{ type: "toolCall" as const, id: TOOL_CALL_ID, name: "bash", arguments: { command: "cat worker.log" } }],
	stopReason: "toolUse" as const,
});
const toolResult = (): Message => ({
	role: "toolResult",
	toolCallId: TOOL_CALL_ID,
	toolName: "bash",
	content: [{ type: "text", text: TOOL_OUTPUT }],
	isError: false,
	timestamp: 2,
});

/** A history whose first exchange reads a long tool result; the rest is text. */
function toolExchange(dir: string): SessionManager {
	const manager = SessionManager.inMemory(dir);
	const meta = { api: MODEL.api, provider: MODEL.provider, model: MODEL.id };
	manager.appendMessage(userMsg(`check the log${FILLER}`));
	manager.appendMessage(toolCall());
	manager.appendMessage(toolResult());
	manager.appendMessage({ ...assistantMsg(`the log is clean${FILLER}`), ...meta });
	manager.appendMessage(userMsg(`second question${FILLER}`));
	manager.appendMessage({ ...assistantMsg(`second answer${FILLER}`), ...meta });
	return manager;
}

/** An ordinary side request that carries the long tool result, through the same provider transform. */
const ordinaryToolRequest = (session: AgentSession) =>
	session.agent.buildSideRequestContext([
		userMsg("check the log"),
		toolCall(),
		toolResult(),
		{ role: "user", content: [{ type: "text", text: "ORDINARY" }], timestamp: 3 },
	]);

/** An ordinary side request, whose context carries the session's system prompt. */
const ordinaryTextRequest = (session: AgentSession) =>
	session.agent.buildSideRequestContext([
		{ role: "user", content: [{ type: "text", text: "ORDINARY" }], timestamp: 3 },
	]);

const sentText = (context: { systemPrompt?: readonly string[]; messages: readonly unknown[] }) =>
	JSON.stringify([context.systemPrompt, context.messages]);

describe("image publication during a remote compaction attempt", () => {
	const SERVE = { "images.urls.backends": ["direct"] };

	it("(P6) a guarded request's fresh image starts no serve-backend registration and stays inline", async () => {
		await using kit = new LeanSessionKit("pi-remote-compaction-publication-", { keys: ["openai"] });
		const h = await publicationRig(kit, SERVE);
		await h.session.compact();
		expect(inAttempt(h.calls)).toEqual([]);
		expect(h.native).toHaveLength(1);
		expect(carriesInline(h.native[0]!)).toBe(true);
	});

	it("(P6) control: an ordinary request registers the image and carries its URL", async () => {
		await using kit = new LeanSessionKit("pi-remote-compaction-publication-", { keys: ["openai"] });
		const h = await publicationRig(kit, SERVE);
		const context = await ordinaryRequest(h.session);
		expect(h.calls.map(call => call.what)).toContain("ensureBlob");
		expect(JSON.stringify(context.messages)).toContain('"url":"http://127.0.0.1');
	});

	it("(P6c) a guarded request reuses a completed live publication without a backend call", async () => {
		await using kit = new LeanSessionKit("pi-remote-compaction-publication-", { keys: ["openai"] });
		const h = await publicationRig(kit, SERVE);
		const context = await ordinaryRequest(h.session);
		const url = JSON.stringify(context.messages).match(/http:\/\/127\.0\.0\.1[^"]+/)?.[0];
		expect(url).toBeDefined();
		await h.session.compact();
		expect(inAttempt(h.calls)).toEqual([]);
		expect(h.native[0]).toContain(url!);
	});

	it("(P6c) a guarded request keeps an expired publication's image inline", async () => {
		await using kit = new LeanSessionKit("pi-remote-compaction-publication-", { keys: ["openai"] });
		// A serving window of 3.6 ms (0 would mean no expiry): the ordinary publication has expired when compaction runs.
		const h = await publicationRig(kit, { ...SERVE, "images.urls.ttlHours": 0.000001 });
		await ordinaryRequest(h.session);
		await Bun.sleep(20);
		expect(h.calls.find(call => call.url !== undefined)?.expiresAt).toBeLessThan(Date.now());
		await h.session.compact();
		expect(inAttempt(h.calls)).toEqual([]);
		expect(carriesInline(h.native[0]!)).toBe(true);
	});

	it("(P7) a guarded request starts no command uploader", async () => {
		await using kit = new LeanSessionKit("pi-remote-compaction-publication-", { keys: ["openai"] });
		const log = kit.dir.join("uploads.log");
		const command = commandUploader(kit.dir.path(), log, UPLOADED_URL);
		const h = await publicationRig(kit, {
			"images.urls.backends": ["command"],
			"images.urls.command": command,
		});
		await h.session.compact();
		expect(fs.existsSync(log)).toBe(false);
		expect(inAttempt(h.calls)).toEqual([]);
		expect(carriesInline(h.native[0]!)).toBe(true);
		// Control, the same session: an ordinary request runs the uploader once and carries its URL.
		const context = await ordinaryRequest(h.session);
		expect(fs.readFileSync(log, "utf8").trim().split("\n")).toHaveLength(1);
		expect(JSON.stringify(context.messages)).toContain(UPLOADED_URL);
	});

	it("(P7h) a guarded request sends no bytes to an HTTP uploader", async () => {
		await using kit = new LeanSessionKit("pi-remote-compaction-publication-", { keys: ["openai"] });
		let uploads = 0;
		using server = Bun.serve({
			hostname: "127.0.0.1",
			port: 0,
			fetch: async request => {
				await request.arrayBuffer();
				uploads++;
				return Response.json({ image: { url: UPLOADED_URL, id: `a5-${uploads}` } });
			},
		});
		const h = await publicationRig(kit, {
			"images.urls.backends": ["chevereto"],
			"images.urls.options": { chevereto: { endpoint: `http://127.0.0.1:${server.port}/api/1/upload` } },
			"images.urls.credentials": { chevereto: { apiKey: "a5-key" } },
		});
		await h.session.compact();
		expect(uploads).toBe(0);
		expect(carriesInline(h.native[0]!)).toBe(true);
		// Control, the same session: an ordinary request uploads once and carries the URL.
		const context = await ordinaryRequest(h.session);
		expect(uploads).toBe(1);
		expect(JSON.stringify(context.messages)).toContain(UPLOADED_URL);
	});

	// Unresized, so the image keeps its size through the transform and the daemon would stage it in two chunks.
	const LARGE_SERVE = { ...SERVE, "images.noAutoResize": true };

	it("(P8) a guarded request stages no bytes in the daemon, and opens or probes nothing there", async () => {
		await using kit = new LeanSessionKit("pi-remote-compaction-publication-", { keys: ["openai"] });
		const h = await publicationRig(kit, LARGE_SERVE, { daemon: true, image: largePng() });
		await h.session.compact();
		expect(inAttempt(h.calls)).toEqual([]);
		expect(carriesInline(h.native[0]!)).toBe(true);
	});

	it("(P8) control: an ordinary request probes, then stages a large image in chunks", async () => {
		await using kit = new LeanSessionKit("pi-remote-compaction-publication-", { keys: ["openai"] });
		const h = await publicationRig(kit, LARGE_SERVE, { daemon: true });
		await ordinaryRequest(h.session, largePng());
		const calls = h.calls.map(call => call.what);
		expect(calls).toContain("blob:probe");
		expect(calls.filter(call => call === "append")).toHaveLength(2);
		expect(calls).toContain("blob:bytes");
	});
});

describe("snapcompact frames during a remote compaction attempt", () => {
	const SERVE = { "images.urls.backends": ["direct"] };
	const kinds = [
		{
			kind: "tool-result",
			settings: { ...SERVE, "snapcompact.toolResults": true },
			options: { seed: toolExchange },
			ordinary: ordinaryToolRequest,
		},
		{
			kind: "system-prompt",
			settings: { ...SERVE, "snapcompact.systemPrompt": "all" },
			// A text-only history, so each registration counted is a frame's.
			options: { seed: (dir: string) => seededExchanges(dir, MODEL), start: { systemPrompt: SYSTEM_TEXT } },
			ordinary: ordinaryTextRequest,
		},
	] as const;

	it.each(kinds)(
		"(P9/P10) a guarded request renders a fresh $kind frame inline: no local lazy registration",
		async kind => {
			await using kit = new LeanSessionKit("pi-remote-compaction-frames-", { keys: ["openai"] });
			const h = await publicationRig(kit, kind.settings, kind.options);
			await h.session.compact();
			expect(inAttempt(h.calls)).toEqual([]);
			expect(h.native).toHaveLength(1);
			expect({ inline: h.native[0]!.includes("data:image/"), served: carriesServed(h.native[0]!) }).toEqual({
				inline: true,
				served: false,
			});
			// Control, the same session: an ordinary request registers the frame lazily and carries its URL.
			const context = await kind.ordinary(h.session);
			expect(h.calls.map(call => call.what)).toContain("ensureLazy");
			expect(carriesServed(sentText(context))).toBe(true);
		},
	);

	it.each(kinds)(
		"(P9/P10) with the daemon, a guarded request registers no $kind frame there and attaches no render tunnel",
		async kind => {
			await using kit = new LeanSessionKit("pi-remote-compaction-frames-", { keys: ["openai"] });
			const h = await publicationRig(kit, kind.settings, { ...kind.options, daemon: true });
			await h.session.compact();
			expect(inAttempt(h.calls)).toEqual([]);
			expect(h.native[0]!.includes("data:image/")).toBe(true);
			// Control, the same session: an ordinary request registers the frame in the daemon and attaches its renderer.
			await kind.ordinary(h.session);
			const calls = h.calls.map(call => call.what);
			expect({ lazy: calls.includes("lazy"), attach: calls.includes("attach") }).toEqual({
				lazy: true,
				attach: true,
			});
		},
	);

	it.each(kinds)(
		"(P9/P10) a $kind frame an ordinary request cached first does not serve the guarded request",
		async kind => {
			await using kit = new LeanSessionKit("pi-remote-compaction-frames-", { keys: ["openai"] });
			const h = await publicationRig(kit, kind.settings, kind.options);
			const context = await kind.ordinary(h.session);
			expect(carriesServed(sentText(context))).toBe(true);
			await h.session.compact();
			expect(inAttempt(h.calls)).toEqual([]);
			expect({ inline: h.native[0]!.includes("data:image/"), served: carriesServed(h.native[0]!) }).toEqual({
				inline: true,
				served: false,
			});
		},
	);
});

describe("an ordinary transform that resumes after the image broker changed", () => {
	/** Parks the next provider-media step of a transform: it runs before decoration. */
	function parkBeforeDecoration() {
		const arrived = Promise.withResolvers<void>();
		const release = Promise.withResolvers<void>();
		const real = providerMediaModule.loadProviderMedia;
		const spy = vi.spyOn(providerMediaModule, "loadProviderMedia").mockImplementation(async (...args) => {
			spy.mockRestore();
			arrived.resolve();
			await release.promise;
			return real(...args);
		});
		return { arrived: arrived.promise, release: () => release.resolve() };
	}

	it("(P6s) registers nothing through a broker disabled while it waited, and keeps the image inline", async () => {
		await using kit = new LeanSessionKit("pi-remote-compaction-publication-", { keys: ["openai"] });
		const h = await publicationRig(kit, { "images.urls.backends": ["direct"] });
		const park = parkBeforeDecoration();
		const request = ordinaryRequest(h.session);
		await park.arrived;
		const before = h.calls.length;
		// The rig's settings hold image URLs as runtime overrides, which only a runtime override replaces.
		cfgImagesUrlsEnabled.override(h.session.settings, false);
		park.release();
		const context = await request;
		expect(h.calls.slice(before)).toEqual([]);
		expect(carriesServed(sentText(context))).toBe(false);
	});

	it("(P6s) control: a replacement broker enabled while it waited publishes the image, and the retired one registers nothing", async () => {
		await using kit = new LeanSessionKit("pi-remote-compaction-publication-", { keys: ["openai"] });
		const log = kit.dir.join("uploads.log");
		const command = commandUploader(kit.dir.path(), log, UPLOADED_URL);
		const h = await publicationRig(kit, { "images.urls.backends": ["direct"] });
		const park = parkBeforeDecoration();
		const request = ordinaryRequest(h.session);
		await park.arrived;
		const before = h.calls.length;
		cfgImagesUrlsCommand.override(h.session.settings, command);
		cfgImagesUrlsBackends.override(h.session.settings, ["command"]);
		park.release();
		const context = await request;
		// The replacement is an uploader on the same backend class: a registration through the retired service is one
		// that returned a URL the retired server serves.
		const retired = h.calls.slice(before).filter(call => call.url !== undefined && carriesServed(call.url));
		expect(retired).toEqual([]);
		expect(fs.readFileSync(log, "utf8").trim().split("\n")).toHaveLength(1);
		expect(sentText(context)).toContain(UPLOADED_URL);
	});
});

describe("an image a context callback adds to a guarded request", () => {
	const SERVE = { "images.urls.backends": ["direct"] };
	/** The compactor's chain: Claude, which cannot read the OpenAI result, joins the readers once it has a key. */
	const CHAIN = { "retry.fallbackChains": { "openai/gpt-5.2": ["anthropic/claude-opus-5-5"] } };
	const EXISTING_URL = "https://uploads.example.test/existing.png";
	const reportNothing = { reportSendError: () => {}, reportRuntimeError: () => {} };

	/**
	 * A text-only history, with a `context` callback that adds `image` to each request of the attempt. With `join`, the
	 * callback first gives Claude a key: a reader that cannot read the OpenAI result joins inside the callback.
	 */
	async function contextAddsAnImage(image: ImageContent, join: boolean) {
		await using kit = new LeanSessionKit("pi-remote-compaction-publication-", { keys: ["openai"] });
		let during = () => false;
		const joinClaude = () => {
			if (join) kit.authStorage.keys.setRuntime("anthropic", "anthropic-runtime-key");
		};
		const h = await publicationRig(
			kit,
			{ ...SERVE, ...CHAIN },
			{
				seed: dir => seededExchanges(dir, MODEL),
				start: { extensions: [contextImageHook(image, () => during(), joinClaude)] },
			},
		);
		during = () => h.watch.current() !== undefined;
		await initializeExtensions(h.session, reportNothing);
		const notices: string[] = [];
		h.session.subscribe(event => {
			if (event.type === "notice") notices.push(event.message);
		});
		await h.session.compact().catch(() => undefined);
		return {
			calls: inAttempt(h.calls),
			native: h.native,
			files: h.files.filter(call => call.attempt).length,
			notices,
		};
	}

	it("(P23u) a callback's fresh image, with a reader that joins inside the callback: no registration, no refused send", async () => {
		const result = await contextAddsAnImage(png(31), true);
		expect({ calls: result.calls, native: result.native.length }).toEqual({ calls: [], native: 0 });
	});

	it("(P23u) control: with no join, the guarded request carrying the callback's image is admitted", async () => {
		const result = await contextAddsAnImage(png(31), false);
		expect(result.native).toHaveLength(1);
		expect(result.native[0]).toContain(CONTEXT_MARKER);
	});

	it("(P23c) a callback's image that already carries a URL starts no publication, and the admitted request carries it", async () => {
		const result = await contextAddsAnImage({ ...png(32), url: EXISTING_URL }, false);
		expect(result.calls).toEqual([]);
		expect(result.native).toHaveLength(1);
		expect(result.native[0]).toContain(EXISTING_URL);
	});

	it("(P23r) a callback's image that already carries a URL, with a reader that joins inside the callback: no request carries it", async () => {
		const result = await contextAddsAnImage({ ...png(33), url: EXISTING_URL }, true);
		expect({
			calls: result.calls,
			files: result.files,
			carried: result.native.filter(body => body.includes(EXISTING_URL)).length,
			native: result.native.length,
			// The attempt's refusal names the joined reader and the compactor (RemoteUnreadableError).
			named: result.notices.some(notice =>
				/claude-opus-5-5 cannot read a remote compaction made by .*gpt-5\.2/.test(notice),
			),
		}).toEqual({ calls: [], files: 0, carried: 0, native: 0, named: true });
	});
});

/** Parks the first provider-file credential lookup `when` allows; `release` answers it with no credential or the real one. */
function parkCredential(when: () => boolean = () => true) {
	const arrived = Promise.withResolvers<void>();
	const answer = Promise.withResolvers<"none" | "real">();
	const real = credentialModule.resolveProviderFileCredential;
	let parked = false;
	vi.spyOn(credentialModule, "resolveProviderFileCredential").mockImplementation(async (...args) => {
		if (parked || !when()) return real(...args);
		parked = true;
		arrived.resolve();
		return (await answer.promise) === "real" ? real(...args) : undefined;
	});
	return { arrived: arrived.promise, release: (credential: "none" | "real") => answer.resolve(credential) };
}

/** Parks the first provider-media step `when` allows: it runs after the publisher is chosen and before decoration. */
function parkMedia(when: () => boolean) {
	const arrived = Promise.withResolvers<void>();
	const release = Promise.withResolvers<void>();
	const real = providerMediaModule.loadProviderMedia;
	let parked = false;
	vi.spyOn(providerMediaModule, "loadProviderMedia").mockImplementation(async (...args) => {
		if (!parked && when()) {
			parked = true;
			arrived.resolve();
			await release.promise;
		}
		return real(...args);
	});
	return { arrived: arrived.promise, release: () => release.resolve() };
}

describe("a build that resumes in a retired image service (round 15)", () => {
	const FILES_THEN_SERVE = { "images.urls.backends": ["provider-files", "direct"] };

	it("(P7r) an ordinary build that resumes after the broker was replaced registers nothing through the retired service", async () => {
		await using kit = new LeanSessionKit("pi-remote-compaction-publication-", { keys: ["openai"] });
		const log = kit.dir.join("uploads.log");
		const command = commandUploader(kit.dir.path(), log, UPLOADED_URL);
		const h = await publicationRig(kit, FILES_THEN_SERVE);
		const park = parkCredential();
		const request = ordinaryRequest(h.session);
		await park.arrived;
		const before = h.calls.length;
		cfgImagesUrlsCommand.override(h.session.settings, command);
		cfgImagesUrlsBackends.override(h.session.settings, ["command"]);
		park.release("none");
		const context = await request;
		// A registration through the retired service returned a URL its in-process server serves.
		const retired = h.calls.slice(before).filter(call => call.url !== undefined && carriesServed(call.url));
		expect({ retired: retired.length, served: carriesServed(sentText(context)) }).toEqual({
			retired: 0,
			served: false,
		});
	});

	it("(P7r) control: with no replacement, the build resumes into the trailing URL range and registers the image once", async () => {
		await using kit = new LeanSessionKit("pi-remote-compaction-publication-", { keys: ["openai"] });
		const h = await publicationRig(kit, FILES_THEN_SERVE);
		const park = parkCredential();
		const request = ordinaryRequest(h.session);
		await park.arrived;
		const before = h.calls.length;
		park.release("none");
		const context = await request;
		expect({
			registered: h.calls.slice(before).filter(call => call.what === "ensureBlob").length,
			served: carriesServed(sentText(context)),
		}).toEqual({ registered: 1, served: true });
	});

	it("(P7f) a guarded Files upload whose credential lookup ends after image URLs were turned off is not sent", async () => {
		await using kit = new LeanSessionKit("pi-remote-compaction-publication-", { keys: ["openai"] });
		const h = await publicationRig(kit, { "images.urls.backends": ["provider-files"] });
		const park = parkCredential(() => h.watch.current() !== undefined);
		const compaction = h.session.compact().catch(() => undefined);
		await park.arrived;
		cfgImagesUrlsEnabled.override(h.session.settings, false);
		// A usable credential, and the attempt's policy still admits the upload.
		park.release("real");
		await compaction;
		expect({ files: h.files.filter(call => call.attempt).length, native: h.native.length }).toEqual({
			files: 0,
			native: 1,
		});
		expect(carriesInline(h.native[0]!)).toBe(true);
	});

	it("(P7f) control: with image URLs on, the guarded upload goes out once after the credential lookup", async () => {
		await using kit = new LeanSessionKit("pi-remote-compaction-publication-", { keys: ["openai"] });
		const h = await publicationRig(kit, { "images.urls.backends": ["provider-files"] });
		const park = parkCredential(() => h.watch.current() !== undefined);
		const compaction = h.session.compact().catch(() => undefined);
		await park.arrived;
		park.release("real");
		await compaction;
		expect({ files: h.files.filter(call => call.attempt).length, native: h.native.length }).toEqual({
			files: 1,
			native: 1,
		});
	});

	it("(P6sg) a guarded build that resumes after the broker was replaced decorates through the current service", async () => {
		await using kit = new LeanSessionKit("pi-remote-compaction-publication-", { keys: ["openai"] });
		const h = await publicationRig(kit, { "images.urls.backends": ["direct"] });
		const park = parkMedia(() => h.watch.current() !== undefined);
		const compaction = h.session.compact().catch(() => undefined);
		await park.arrived;
		// The replacement uploads provider files; the retired service has none, and holds no publication to reuse.
		cfgImagesUrlsBackends.override(h.session.settings, ["provider-files"]);
		park.release();
		await compaction;
		expect({ files: h.files.filter(call => call.attempt).length, retired: inAttempt(h.calls) }).toEqual({
			files: 1,
			retired: [],
		});
	});
});

describe("a guarded request and a URL range that never started (round 15)", () => {
	// A Files position that splits the URL destinations: the service starts only the leading range.
	const SPLIT = { "images.urls.backends": ["direct", "provider-files", "cloudflared"], "images.noAutoResize": true };

	it("(P8c) with the daemon, a guarded image the leading range and Files cannot represent opens or probes nothing in the cold range", async () => {
		await using kit = new LeanSessionKit("pi-remote-compaction-publication-", { keys: ["openai"] });
		// No Files credential: provider files cannot take the image.
		vi.spyOn(credentialModule, "resolveProviderFileCredential").mockResolvedValue(undefined);
		const h = await publicationRig(kit, SPLIT, { daemon: true });
		// The service started one range (the leading one) as it was built.
		expect(h.calls.map(call => call.what)).toEqual(["open"]);
		await h.session.compact();
		const calls = inAttempt(h.calls);
		expect({
			opens: calls.filter(call => call === "open").length,
			probes: calls.filter(call => call === "blob:probe").length,
			bytes: calls.filter(call => call === "blob:bytes" || call === "append").length,
			native: h.native.length,
		}).toEqual({ opens: 0, probes: 0, bytes: 0, native: 1 });
		expect(carriesInline(h.native[0]!)).toBe(true);
	});
});

describe("the frame an ordinary request serves (round 15 render controls)", () => {
	const SERVE = { "images.urls.backends": ["direct"] };
	const kinds = [
		{
			kind: "tool-result",
			settings: { ...SERVE, "snapcompact.toolResults": true },
			options: { seed: toolExchange },
			ordinary: ordinaryToolRequest,
		},
		{
			kind: "system-prompt",
			settings: { ...SERVE, "snapcompact.systemPrompt": "all" },
			options: { seed: (dir: string) => seededExchanges(dir, MODEL), start: { systemPrompt: SYSTEM_TEXT } },
			ordinary: ordinaryTextRequest,
		},
	] as const;

	it.each(kinds)("(P9/P10) control: an ordinary $kind frame URL renders a PNG when fetched", async kind => {
		await using kit = new LeanSessionKit("pi-remote-compaction-frames-", { keys: ["openai"] });
		const h = await publicationRig(kit, kind.settings, kind.options);
		const context = await kind.ordinary(h.session);
		const url = sentText(context).match(/http:\/\/127\.0\.0\.1[^"\\]+/)?.[0];
		expect(url).toBeDefined();
		const response = await fetch(url!);
		const bytes = new Uint8Array(await response.arrayBuffer());
		expect({ status: response.status, type: response.headers.get("content-type"), png: bytes[1] === 0x50 }).toEqual({
			status: 200,
			type: "image/png",
			png: true,
		});
	});
});
