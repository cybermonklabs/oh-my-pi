import { afterEach, describe, expect, it, vi } from "bun:test";
import { scheduler } from "node:timers/promises";
import type { Model } from "@oh-my-pi/pi-ai";
import { getBundledModel } from "@oh-my-pi/pi-catalog/models";
import type { ApiKeyResolverModel, ApiKeyResolverOptions } from "@oh-my-pi/pi-coding-agent/config/api-key-resolver";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { initializeExtensions } from "@oh-my-pi/pi-coding-agent/modes/runtime-init";
import { SessionMaintenance } from "@oh-my-pi/pi-coding-agent/session/session-maintenance";
import { ImageDescriptions } from "@oh-my-pi/pi-coding-agent/utils/image-vision-fallback";
import { asGlobalFetch } from "./helpers/fetch-mock";
import {
	compactionMethods,
	contextImageHook,
	fakeTransports,
	png,
	type RecordedSend,
	REMOTE_THEN_SOFT,
	seededExchanges,
	watchAttempts,
} from "./helpers/remote-compaction-rig";
import { LeanSessionKit } from "./helpers/sdk-lean-session";

const gpt52 = getBundledModel("openai", "gpt-5.2") as Model;
/** A text-only model on OpenAI's native `/responses/compact` lane (V1): its images go out as vision descriptions. */
const TEXT_ONLY: Model = {
	...gpt52,
	input: ["text"],
	remoteCompaction: { ...gpt52.remoteCompaction, enabled: true, v2StreamingEnabled: false },
};
const VISION_URL = "https://api.openai.com/v1/responses";
const ENDPOINT = "https://summaries.example.test/v1/compact";
const IMAGE = png(31);
/** How long a request's context build waits for its image descriptions: one request's timeout and a grace. */
const DESCRIPTION_WAIT_MS = 21_000;
/** The threshold pass's backoff before its retry, a value no other wait in these rows uses. */
const RETRY_DELAY_MS = 7;

afterEach(() => {
	vi.restoreAllMocks();
});

/** A Responses API event stream that describes the image. */
function description(): Response {
	const text = "A small square.";
	const events = [
		{ type: "response.created", response: { id: "resp_1" } },
		{
			type: "response.output_item.added",
			item: { type: "message", id: "msg_1", role: "assistant", status: "in_progress", content: [] },
		},
		{ type: "response.content_part.added", part: { type: "output_text", text: "" } },
		{ type: "response.output_text.delta", delta: text },
		{
			type: "response.output_item.done",
			item: {
				type: "message",
				id: "msg_1",
				role: "assistant",
				status: "completed",
				content: [{ type: "output_text", text }],
			},
		},
		{
			type: "response.completed",
			response: {
				id: "resp_1",
				status: "completed",
				usage: { input_tokens: 1, output_tokens: 1, total_tokens: 2, input_tokens_details: { cached_tokens: 0 } },
			},
		},
	];
	return new Response(events.map(event => `data: ${JSON.stringify(event)}\n\n`).join(""), {
		headers: { "content-type": "text/event-stream" },
	});
}

/**
 * A remote compaction on {@link TEXT_ONLY}, whose fallback chain names Claude (no key yet), with {@link IMAGE} in the
 * summarized prefix or the retained tail. With `join`, Claude's key is added when the vision request's key resolver is
 * made inside compact(): in the live context build, before the vision request. With `park`, the attempt's first
 * guarded description request (preparation's) waits until compact() ends, and a context build's wait for descriptions
 * ends at once. Returns
 * the vision requests each primitive received inside the attempt, the native requests and the committed methods.
 */
async function compactWithAnImage(where: "prefix" | "tail", options: { join?: boolean; park?: boolean } = {}) {
	await using kit = new LeanSessionKit("pi-remote-compaction-vision-", { keys: ["openai"] });
	const watch = watchAttempts();
	const parked = Promise.withResolvers<void>();
	let parks = 0;
	const sends = fakeTransports(undefined, send => {
		if (!options.park || parks > 0 || send.transport !== "guarded" || !send.text.includes(IMAGE.data))
			return undefined;
		parks++;
		return parked.promise;
	});
	if (options.park) {
		const realSetTimeout = globalThis.setTimeout;
		vi.spyOn(globalThis, "setTimeout").mockImplementation(((handler: () => void, delay?: number) =>
			realSetTimeout(handler, delay === DESCRIPTION_WAIT_MS ? 0 : delay)) as typeof setTimeout);
	}
	const fetched: string[] = [];
	const native: string[] = [];
	vi.spyOn(globalThis, "fetch").mockImplementation(
		asGlobalFetch(async input => {
			const url = input instanceof Request ? input.url : String(input);
			if (url.endsWith("/responses/compact")) {
				if (watch.current()) native.push(url);
				return Response.json({ output: [{ type: "compaction", encrypted_content: "opaque-state" }] });
			}
			if (url === VISION_URL) {
				if (watch.current()) fetched.push(url);
				return description();
			}
			throw new Error(`Unexpected request to ${url}`);
		}),
	);
	let joined = false;
	// Every key resolver made once the compaction starts, with the model it is for and whether compact() ran.
	const resolved: string[] = [];
	let compacting = false;
	const resolver = kit.modelRegistry.resolver.bind(kit.modelRegistry);
	vi.spyOn(kit.modelRegistry, "resolver").mockImplementation(
		(target: string | ApiKeyResolverModel, rest?: ApiKeyResolverOptions | string) => {
			if (typeof target === "string") return resolver(target, typeof rest === "string" ? undefined : rest);
			// The vision request's lookup is given the whole model, so its input kinds are there to read.
			const input = "input" in target && Array.isArray(target.input) ? target.input : [];
			if (compacting) resolved.push(`${target.id}:${input.join("+")}:${watch.current() ? "in" : "out"}`);
			if (options.join && !joined && watch.current() && input.includes("image")) {
				joined = true;
				kit.authStorage.keys.setRuntime("anthropic", "anthropic-runtime-key");
			}
			return resolver(target, typeof rest === "string" ? rest : undefined);
		},
	);
	const settings = Settings.isolated({
		...REMOTE_THEN_SOFT,
		"retry.fallbackChains": { "openai/gpt-5.2": ["anthropic/claude-opus-5-5"] },
	});
	settings.setModelRole("vision", "openai/gpt-5.2");
	// In the tail, the image is one a `context` callback adds to the live build's history after the kept turns:
	// preparation, which describes the summarized range before compact(), never sees it.
	const session = await kit.start({
		model: TEXT_ONLY,
		sessionManager: seededExchanges(kit.dir.path(), TEXT_ONLY, where === "prefix" ? { image: IMAGE } : {}),
		settings,
		extensions: where === "tail" ? [contextImageHook(IMAGE, () => watch.current() !== undefined)] : [],
	});
	await initializeExtensions(session, { reportSendError: () => {}, reportRuntimeError: () => {} });
	compacting = true;
	try {
		await session.compact().catch(() => undefined);
	} finally {
		parked.resolve();
	}
	const guardedVision = sends.filter(send => send.transport === "guarded" && send.text.includes(IMAGE.data));
	return {
		resolved,
		joined,
		parks,
		vision: { fetch: fetched.length, guarded: guardedVision.length },
		native: native.length,
		methods: compactionMethods(session.sessionManager),
	};
}

describe("vision descriptions a remote compaction attempt makes", () => {
	it("(P1) a reader that joins in the live build before its vision request leaves the tail image undescribed: no vision or native send", async () => {
		const result = await compactWithAnImage("tail", { join: true });
		expect({ joined: result.joined, resolved: result.resolved }).toEqual({ joined: true, resolved: result.resolved });
		expect({ vision: result.vision, native: result.native }).toEqual({ vision: { fetch: 0, guarded: 0 }, native: 0 });
		expect(result.methods).toEqual(["soft"]);
	});

	it("(P1) control: with no join the tail image is described once, and the candidate sends natively and commits", async () => {
		const result = await compactWithAnImage("tail");
		expect({ described: result.vision.fetch + result.vision.guarded, resolved: result.resolved }).toEqual({
			described: 1,
			resolved: result.resolved,
		});
		expect({ native: result.native, methods: result.methods }).toEqual({ native: 1, methods: ["remote"] });
	});

	it("(P2) a prefix description still pending after preparation's wait is shared by the native transform: one request", async () => {
		const result = await compactWithAnImage("prefix", { park: true });
		expect(result.parks).toBe(1);
		expect(result.vision.fetch + result.vision.guarded).toBe(1);
	});

	it("(P2) control: a description preparation finished is reused by the native transform: one request", async () => {
		const result = await compactWithAnImage("prefix");
		expect(result.vision.fetch + result.vision.guarded).toBe(1);
		expect(result.methods).toEqual(["remote"]);
	});

	it("(P2b) a description job parked before its deadline, released after the move to the endpoint, sends nothing", async () => {
		const result = await releaseAParkedJob(true);
		expect({ parks: result.parks, native: result.native }).toEqual({ parks: 1, native: 1 });
		// The endpoint started: a compaction sends it the summary and its short form.
		expect(result.endpoint).toBeGreaterThan(0);
		expect({ retired: result.retired, stale: result.stale }).toEqual({ retired: true, stale: 0 });
	});

	it("(P2b) control: with no move, the same job released while the native request is open sends its request once", async () => {
		const result = await releaseAParkedJob(false);
		expect({ parks: result.parks, native: result.native, endpoint: result.endpoint }).toEqual({
			parks: 1,
			native: 1,
			endpoint: 0,
		});
		expect({ retired: result.retired, stale: result.stale, methods: result.methods }).toEqual({
			retired: false,
			stale: 1,
			methods: ["remote"],
		});
	});

	it("(P2w) a threshold pass ends the failed attempt before its retry wait: the parked job released then sends nothing", async () => {
		const result = await retryAfterAParkedJob("wait");
		expect({ parks: result.parks, native: result.native, attempts: result.attempts }).toEqual({
			parks: 1,
			native: 2,
			attempts: 2,
		});
		expect({ closed: result.closed, stale: result.stale, old: result.old }).toEqual({
			closed: true,
			stale: 0,
			old: 0,
		});
		// The retry runs on a fresh attempt, whose own description sends once.
		expect({ retry: result.retry, methods: result.methods }).toEqual({ retry: 1, methods: ["remote"] });
	});

	it("(P2w) control: with the key released after the retry starts, the new attempt's description sends once", async () => {
		const result = await retryAfterAParkedJob("retry");
		expect({ parks: result.parks, native: result.native, attempts: result.attempts }).toEqual({
			parks: 1,
			native: 2,
			attempts: 2,
		});
		expect({ old: result.old, retry: result.retry, methods: result.methods }).toEqual({
			old: 0,
			retry: 1,
			methods: ["remote"],
		});
	});
});

/**
 * A remote compaction on {@link TEXT_ONLY} with {@link IMAGE} in the summarized prefix and a configured summary
 * endpoint. Preparation's description job for the image is parked where it resolves the vision model's key, before its
 * request's deadline exists, and preparation's wait for it ends at once. With `transition`, the native request fails
 * with a plain 400, so compact() moves to the endpoint, whose request releases the job; without it the native request
 * releases the job. Either holds its reply until the job sends or 3 s pass. Returns whether the job's signal (the
 * guard's signal as preparation got it) had aborted at the release, the guarded description requests sent after it,
 * the native and endpoint requests and the committed methods.
 */
async function releaseAParkedJob(transition: boolean) {
	await using kit = new LeanSessionKit("pi-remote-compaction-vision-", { keys: ["openai"] });
	let released = false;
	const staleSent = Promise.withResolvers<void>();
	const sends = fakeTransports(undefined, send => {
		if (released && send.transport === "guarded" && send.text.includes(IMAGE.data)) staleSent.resolve();
		return undefined;
	});
	const realSetTimeout = globalThis.setTimeout;
	vi.spyOn(globalThis, "setTimeout").mockImplementation(((handler: () => void, delay?: number) =>
		realSetTimeout(handler, delay === DESCRIPTION_WAIT_MS ? 0 : delay)) as typeof setTimeout);
	let jobSignal: AbortSignal | undefined;
	const prepare = ImageDescriptions.prototype.prepare;
	vi.spyOn(ImageDescriptions.prototype, "prepare").mockImplementation(function (
		this: ImageDescriptions,
		...args: Parameters<typeof prepare>
	) {
		jobSignal ??= args[3]?.signal;
		return prepare.apply(this, args);
	});
	const gate = Promise.withResolvers<void>();
	let armed = false;
	let parks = 0;
	const getApiKey = kit.modelRegistry.getApiKey.bind(kit.modelRegistry);
	vi.spyOn(kit.modelRegistry, "getApiKey").mockImplementation(async (...args: Parameters<typeof getApiKey>) => {
		const [model] = args;
		if (armed && parks === 0 && model.input.includes("image")) {
			parks++;
			await gate.promise;
		}
		return getApiKey(...args);
	});
	let retired: boolean | undefined;
	let sentBefore = 0;
	const release = async () => {
		if (released) return;
		released = true;
		retired = jobSignal?.aborted;
		sentBefore = sends.length;
		gate.resolve();
		await Promise.race([staleSent.promise, Bun.sleep(3_000)]);
	};
	const native: string[] = [];
	const endpoint: string[] = [];
	vi.spyOn(globalThis, "fetch").mockImplementation(
		asGlobalFetch(async input => {
			const url = input instanceof Request ? input.url : String(input);
			if (url.endsWith("/responses/compact")) {
				native.push(url);
				if (transition) return Response.json({ error: { message: "bad request" } }, { status: 400 });
				await release();
				return Response.json({ output: [{ type: "compaction", encrypted_content: "opaque-state" }] });
			}
			if (url === ENDPOINT) {
				endpoint.push(url);
				await release();
				return Response.json({ summary: "portable summary" });
			}
			// A description the live build starts on its own fails, so it saves nothing the parked job could read.
			if (url === VISION_URL) return Response.json({ error: { message: "unavailable" } }, { status: 400 });
			throw new Error(`Unexpected request to ${url}`);
		}),
	);
	const settings = Settings.isolated({ ...REMOTE_THEN_SOFT, "compaction.remoteEndpoint": ENDPOINT });
	settings.setModelRole("vision", "openai/gpt-5.2");
	const session = await kit.start({
		model: TEXT_ONLY,
		sessionManager: seededExchanges(kit.dir.path(), TEXT_ONLY, { image: IMAGE }),
		settings,
	});
	armed = true;
	try {
		await session.compact().catch(() => undefined);
	} finally {
		gate.resolve();
	}
	const stale = sends.slice(sentBefore).filter(send => send.transport === "guarded" && send.text.includes(IMAGE.data));
	return {
		parks,
		retired,
		stale: released ? stale.length : undefined,
		native: native.length,
		endpoint: endpoint.length,
		methods: compactionMethods(session.sessionManager),
	};
}

/**
 * A threshold pass on {@link TEXT_ONLY} with {@link IMAGE} in the summarized prefix, retries on and no endpoint. The
 * first attempt's description job is parked where it resolves the vision model's key, before its request's deadline
 * exists, and preparation's waits end at once. The first native request fails with a 503, so the pass waits
 * {@link RETRY_DELAY_MS} and retries on a fresh attempt. With `"wait"` the job is released when that wait starts, and
 * the wait goes on until the job sends or 3 s pass; with `"retry"` it is released when the retry's preparation starts.
 * The retry's native request holds its reply until the retry's description sends or 3 s pass. Returns whether the
 * first attempt had ended when the wait started, the description requests sent during the wait after a release there
 * (`stale`), those sent under each attempt's operation (`old`, `retry`), the native requests, the attempts and the
 * committed methods.
 */
async function retryAfterAParkedJob(releaseAt: "wait" | "retry") {
	await using kit = new LeanSessionKit("pi-remote-compaction-vision-", { keys: ["openai"] });
	// The operation and signal of each attempt's description job, in the order the attempts ran.
	const jobs: { operation: object; signal: AbortSignal }[] = [];
	let released = false;
	const staleSent = Promise.withResolvers<void>();
	const retrySent = Promise.withResolvers<void>();
	const describes = (send: RecordedSend) => send.transport === "guarded" && send.text.includes(IMAGE.data);
	const sends = fakeTransports(undefined, send => {
		if (!describes(send)) return undefined;
		if (released && send.policy === jobs[0]?.operation) staleSent.resolve();
		if (send.policy === jobs[1]?.operation) retrySent.resolve();
		return undefined;
	});
	const realSetTimeout = globalThis.setTimeout;
	vi.spyOn(globalThis, "setTimeout").mockImplementation(((handler: () => void, delay?: number) =>
		realSetTimeout(handler, delay === DESCRIPTION_WAIT_MS ? 0 : delay)) as typeof setTimeout);
	const gate = Promise.withResolvers<void>();
	const prepare = ImageDescriptions.prototype.prepare;
	vi.spyOn(ImageDescriptions.prototype, "prepare").mockImplementation(function (
		this: ImageDescriptions,
		...args: Parameters<typeof prepare>
	) {
		const job = args[3]?.operation ?? args[3];
		if (job && !jobs.some(seen => seen.operation === job)) {
			jobs.push({ operation: job, signal: job.signal });
			if (releaseAt === "retry" && jobs.length === 2) {
				released = true;
				gate.resolve();
			}
		}
		return prepare.apply(this, args);
	});
	let armed = false;
	let parks = 0;
	const getApiKey = kit.modelRegistry.getApiKey.bind(kit.modelRegistry);
	vi.spyOn(kit.modelRegistry, "getApiKey").mockImplementation(async (...args: Parameters<typeof getApiKey>) => {
		const [model] = args;
		if (armed && parks === 0 && model.input.includes("image")) {
			parks++;
			await gate.promise;
		}
		return getApiKey(...args);
	});
	const native: string[] = [];
	vi.spyOn(globalThis, "fetch").mockImplementation(
		asGlobalFetch(async input => {
			const url = input instanceof Request ? input.url : String(input);
			if (url.endsWith("/responses/compact")) {
				native.push(url);
				if (native.length === 1) return Response.json({ error: { message: "overloaded" } }, { status: 503 });
				await Promise.race([retrySent.promise, Bun.sleep(3_000)]);
				return Response.json({ output: [{ type: "compaction", encrypted_content: "opaque-state" }] });
			}
			// A description the live build starts on its own fails, so it saves nothing the parked job could read.
			if (url === VISION_URL) return Response.json({ error: { message: "unavailable" } }, { status: 400 });
			throw new Error(`Unexpected request to ${url}`);
		}),
	);
	let closed: boolean | undefined;
	let stale: number | undefined;
	const wait = scheduler.wait;
	vi.spyOn(scheduler, "wait").mockImplementation(async (delay, options) => {
		if (armed && closed === undefined && delay === RETRY_DELAY_MS) {
			closed = jobs[0]?.signal.aborted;
			if (releaseAt === "wait") {
				released = true;
				const sentBefore = sends.length;
				gate.resolve();
				await Promise.race([staleSent.promise, Bun.sleep(3_000)]);
				stale = sends.slice(sentBefore).filter(describes).length;
			}
		}
		return await wait.call(scheduler, delay, options);
	});
	const settings = Settings.isolated({
		...REMOTE_THEN_SOFT,
		"compaction.enabled": true,
		"retry.enabled": true,
		"retry.maxRetries": 1,
		"retry.baseDelayMs": RETRY_DELAY_MS,
	});
	settings.setModelRole("vision", "openai/gpt-5.2");
	const session = await kit.start({
		model: TEXT_ONLY,
		sessionManager: seededExchanges(kit.dir.path(), TEXT_ONLY, { image: IMAGE }),
		settings,
	});
	let maintenance: SessionMaintenance | undefined;
	const pending = SessionMaintenance.prototype.getPendingColdCompaction;
	vi.spyOn(SessionMaintenance.prototype, "getPendingColdCompaction").mockImplementation(function (
		this: SessionMaintenance,
	) {
		maintenance = this;
		return pending.call(this);
	});
	session.getPendingColdCompaction();
	if (!maintenance) throw new Error("no maintenance captured");
	armed = true;
	try {
		await maintenance.runAutoCompaction("threshold", false, { triggerContextTokens: 30_000 }).catch(() => undefined);
	} finally {
		gate.resolve();
	}
	const sentUnder = (index: number) => {
		const job = jobs[index];
		return job && sends.filter(send => describes(send) && send.policy === job.operation).length;
	};
	return {
		parks,
		closed,
		stale,
		old: sentUnder(0),
		retry: sentUnder(1),
		native: native.length,
		attempts: jobs.length,
		methods: compactionMethods(session.sessionManager),
	};
}
