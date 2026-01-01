/**
 * The `tts` and `generate_image` tools send paid provider requests through
 * clients that take a `fetch` but no `beforeDispatch`, so `/pause` holds each
 * of those requests in `ticketedFetch` (session/provider-send.ts). Resuming answers the parked hold, and
 * the request used to reach the wire some microtasks later: a pause that
 * returned in between went unseen, and the tool's request went out while the
 * gate was engaged. These tests run each tool through that window at every
 * depth and check that no request reaches the wire while `/pause` is engaged.
 */
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { afterAll, afterEach, beforeEach, describe, expect, spyOn, test } from "bun:test";
import { agentPauseGate } from "@oh-my-pi/pi-agent-core";
import type { Api, FetchImpl, Model } from "@oh-my-pi/pi-ai";
import { addModelCallGuard, ModelCallRefusedError } from "@oh-my-pi/pi-ai/model-call-guard";
import { buildModel } from "@oh-my-pi/pi-catalog/build";
import { getBundledModel } from "@oh-my-pi/pi-catalog/models";
import { modelKind } from "@oh-my-pi/pi-catalog/types";
import { ModelRegistry } from "@oh-my-pi/pi-coding-agent/config/model-registry";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import type { CustomToolContext } from "@oh-my-pi/pi-coding-agent/extensibility/custom-tools/types";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import { imageGenTool } from "@oh-my-pi/pi-coding-agent/tools/image-gen";
import { ttsTool } from "@oh-my-pi/pi-coding-agent/tools/tts";
import { removeWithRetries } from "@oh-my-pi/pi-utils";
import { createInMemoryAuthStorage } from "./helpers/agent-session-setup";

/** Deep enough to reach past every microtask between the gate's hold answering and the send. */
const MAX_DEPTH = 24;

const generatedImagePaths: string[] = [];
let tempDir: string;

beforeEach(() => {
	tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "omp-pause-held-tools-"));
});

afterEach(() => {
	agentPauseGate.resume();
	fs.rmSync(tempDir, { recursive: true, force: true });
});

afterAll(async () => {
	await Promise.all(generatedImagePaths.map(imagePath => removeWithRetries(imagePath)));
});

function tick(): Promise<void> {
	const { promise, resolve } = Promise.withResolvers<void>();
	setImmediate(resolve);
	return promise;
}

/** Runs `fn` `depth` microtasks from now. */
function afterMicrotasks(depth: number, fn: () => void): void {
	queueMicrotask(() => (depth <= 1 ? fn() : afterMicrotasks(depth - 1, fn)));
}

function toolContext(models: Model<Api>[], settings: Settings, fetch: FetchImpl): CustomToolContext {
	const authStorage = createInMemoryAuthStorage();
	for (const model of models) authStorage.keys.setRuntime(model.provider, `key-${model.provider}`);
	const modelRegistry = new ModelRegistry(authStorage);
	modelRegistry.getAvailable = (kind = "chat") =>
		kind === "all" ? [...models] : models.filter(model => modelKind(model) === kind);
	modelRegistry.getAll = () => [...models];
	modelRegistry.find = (provider, modelId) =>
		models.find(model => model.provider === provider && model.id === modelId);
	return {
		fetch,
		sessionManager: SessionManager.inMemory(tempDir),
		modelRegistry,
		model: undefined,
		settings,
		isIdle: () => true,
		hasQueuedMessages: () => false,
		abort: () => {},
	};
}

/**
 * Starts `run` with the gate open — a tool call already running when `/pause`
 * lands — and closes the gate in the same step, so the tool's request parks in
 * its held fetch; `sent` (what the wire saw) stays empty while it does. Then
 * resumes, closes the gate again `depth` microtasks later, and resumes once
 * more on the next turn so the tool can finish.
 */
async function resumeIntoReturningPause<T>(run: () => Promise<T>, sent: readonly boolean[], depth: number): Promise<T> {
	const pending = run();
	agentPauseGate.pause();
	for (let i = 0; i < 50 && sent.length === 0; i++) await tick();
	expect(sent).toEqual([]);
	agentPauseGate.resume();
	afterMicrotasks(depth, () => agentPauseGate.pause());
	await tick();
	agentPauseGate.resume();
	return pending;
}

describe("speech and image tools under a pause that returns during the resume", () => {
	test("the tts tool's speech request never reaches the wire while paused", async () => {
		const speechModel = getBundledModel("deepinfra", "hexgrad/Kokoro-82M");
		if (!speechModel) throw new Error("Missing bundled test model: deepinfra/hexgrad/Kokoro-82M");
		const settings = Settings.isolated({
			modelRoles: { speech: `${speechModel.provider}/${speechModel.id}` },
			"retry.fallbackChains": { speech: [] },
		});
		let sent: boolean[] = [];
		const ctx = toolContext([speechModel], settings, async () => {
			sent.push(agentPauseGate.paused);
			return new Response(new Uint8Array([1, 2, 3]), { status: 200 });
		});

		const sentWhilePaused: number[] = [];
		for (let depth = 1; depth <= MAX_DEPTH; depth++) {
			sent = [];
			const result = await resumeIntoReturningPause(
				() =>
					ttsTool.execute(
						`tts-${depth}`,
						{ text: "Hello", language: "en", output_path: `voice-${depth}.mp3` },
						undefined,
						ctx,
					),
				sent,
				depth,
			);
			if (sent.includes(true)) sentWhilePaused.push(depth);
			expect(sent).toHaveLength(1);
			expect(result.details).toMatchObject({ backend: "openai-speech", bytes: 3 });
		}
		expect(sentWhilePaused).toEqual([]);
	});

	test("the generate_image tool's generation request never reaches the wire while paused", async () => {
		const imageModel = buildModel({
			id: "pause-image",
			name: "deepinfra/pause-image",
			api: "openai-images",
			provider: "deepinfra",
			baseUrl: "https://deepinfra.example/v1",
			kind: "image",
			reasoning: false,
			input: ["text", "image"],
			cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
			contextWindow: 128_000,
			maxTokens: 8_192,
		});
		const settings = Settings.isolated({
			modelRoles: { image: `${imageModel.provider}/${imageModel.id}` },
			"retry.fallbackChains": { image: [] },
		});
		let sent: boolean[] = [];
		const ctx = toolContext([imageModel], settings, async () => {
			sent.push(agentPauseGate.paused);
			return new Response(
				JSON.stringify({ data: [{ b64_json: Buffer.from("image").toString("base64"), media_type: "image/png" }] }),
				{ status: 200, headers: { "content-type": "application/json" } },
			);
		});

		const sentWhilePaused: number[] = [];
		for (let depth = 1; depth <= MAX_DEPTH; depth++) {
			sent = [];
			const result = await resumeIntoReturningPause(
				() => imageGenTool.execute(`image-${depth}`, { subject: "a held request" }, undefined, ctx),
				sent,
				depth,
			);
			generatedImagePaths.push(...(result.details?.imagePaths ?? []));
			if (sent.includes(true)) sentWhilePaused.push(depth);
			expect(sent).toHaveLength(1);
			expect(result.details?.imageCount).toBe(1);
		}
		expect(sentWhilePaused).toEqual([]);
	});
});

const ONE_PIXEL_PNG =
	"iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg==";

/**
 * Speech synthesis and image generation read the model-call guards once, when the call starts; the tool's request
 * then parks in its held fetch while `/pause` is engaged. A `cyber_policy` refusal another call of the session tree
 * records during that wait holds the parked request: the held fetch reads the guards again in the same step as the
 * send, after the gate's hold, so the resume sends nothing and the tool call ends on the hold's error. Each control
 * resumes with no refusal, and the request goes out. Synthetic requests only.
 */
describe("speech and image tools held by a refusal recorded while /pause holds their request", () => {
	const HOLD = "held: cyber_policy";
	const CASES = [
		["sends nothing when a refusal is recorded while the request is parked", true],
		["sends the request when no refusal is recorded (control)", false],
	] as const;

	/**
	 * Starts `run` with the gate open, parks its request under `/pause`, records the refusal or not, then resumes.
	 * The refusal is recorded only once the tool's request has reached the gate's hold while `/pause` is engaged
	 * (each such entry is counted), so a case cannot pass on a request the refusal reached before it was parked.
	 */
	async function parkThenResume<T>(
		run: () => Promise<T>,
		sent: readonly boolean[],
		refuse: () => void,
		refused: boolean,
	): Promise<{ result?: T; error?: unknown }> {
		let parkedEntries = 0;
		const reached = Promise.withResolvers<void>();
		const dispatchHold = agentPauseGate.dispatchHold.bind(agentPauseGate);
		const spy = spyOn(agentPauseGate, "dispatchHold").mockImplementation((signal, next) => {
			const hold = dispatchHold(signal, next);
			return () => {
				if (agentPauseGate.paused) {
					parkedEntries++;
					reached.resolve();
				}
				return hold();
			};
		});
		try {
			const pending = run().then(
				result => ({ result }),
				(error: unknown) => ({ error }),
			);
			agentPauseGate.pause();
			await reached.promise;
			expect(parkedEntries).toBeGreaterThan(0);
			expect(sent).toEqual([]);
			// Another call of the session tree meets OpenAI's refusal while this request is parked.
			if (refused) refuse();
			agentPauseGate.resume();
			return await pending;
		} finally {
			spy.mockRestore();
		}
	}

	test.each(CASES)("the tts tool %s", async (_name, refused) => {
		const speechModel = getBundledModel("deepinfra", "hexgrad/Kokoro-82M");
		if (!speechModel) throw new Error("Missing bundled test model: deepinfra/hexgrad/Kokoro-82M");
		let held = false;
		const removeGuard = addModelCallGuard({
			refuse: candidate => (held && candidate.id === speechModel.id ? HOLD : undefined),
		});
		const settings = Settings.isolated({
			modelRoles: { speech: `${speechModel.provider}/${speechModel.id}` },
			"retry.fallbackChains": { speech: [] },
		});
		const sent: boolean[] = [];
		const ctx = toolContext([speechModel], settings, async () => {
			sent.push(agentPauseGate.paused);
			return new Response(new Uint8Array([1, 2, 3]), { status: 200 });
		});
		try {
			const outcome = await parkThenResume(
				() =>
					ttsTool.execute("tts-held", { text: "Hello", language: "en", output_path: "held.mp3" }, undefined, ctx),
				sent,
				() => {
					held = true;
				},
				refused,
			);
			if (refused) {
				expect(sent).toEqual([]);
				expect(outcome.error).toBeInstanceOf(ModelCallRefusedError);
				expect(String((outcome.error as Error).message)).toContain(HOLD);
			} else {
				expect(outcome.error).toBeUndefined();
				expect(sent).toEqual([false]);
				expect(outcome.result?.details).toMatchObject({ backend: "openai-speech", bytes: 3 });
			}
		} finally {
			removeGuard();
		}
	});

	test.each(CASES)("the generate_image tool %s", async (_name, refused) => {
		const imageModel = buildModel({
			id: "held-image",
			name: "deepinfra/held-image",
			api: "openai-images",
			provider: "deepinfra",
			baseUrl: "https://deepinfra.example/v1",
			kind: "image",
			reasoning: false,
			input: ["text", "image"],
			cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
			contextWindow: 128_000,
			maxTokens: 8_192,
		});
		let held = false;
		const removeGuard = addModelCallGuard({
			refuse: candidate => (held && candidate.id === imageModel.id ? HOLD : undefined),
		});
		const settings = Settings.isolated({
			modelRoles: { image: `${imageModel.provider}/${imageModel.id}` },
			"retry.fallbackChains": { image: [] },
		});
		const sent: boolean[] = [];
		const ctx = toolContext([imageModel], settings, async () => {
			sent.push(agentPauseGate.paused);
			return new Response(
				JSON.stringify({ data: [{ b64_json: Buffer.from("image").toString("base64"), media_type: "image/png" }] }),
				{ status: 200, headers: { "content-type": "application/json" } },
			);
		});
		try {
			const outcome = await parkThenResume(
				() => imageGenTool.execute("image-held", { subject: "a held request" }, undefined, ctx),
				sent,
				() => {
					held = true;
				},
				refused,
			);
			generatedImagePaths.push(...(outcome.result?.details?.imagePaths ?? []));
			if (refused) {
				expect(sent).toEqual([]);
				expect(outcome.error).toBeInstanceOf(ModelCallRefusedError);
				expect(String((outcome.error as Error).message)).toContain(HOLD);
			} else {
				expect(outcome.error).toBeUndefined();
				expect(sent).toEqual([false]);
				expect(outcome.result?.details?.imageCount).toBe(1);
			}
		} finally {
			removeGuard();
		}
	});

	// The held fetch reads the guards for the request to the model (a POST) only. A refusal recorded while the
	// generation is answered does not hold the GET of the image that generation made: that is no model call,
	// and holding it would lose the image.
	test("the generate_image tool still downloads the image it made when a refusal lands during the generation", async () => {
		const imageModel = buildModel({
			id: "downloaded-image",
			name: "deepinfra/downloaded-image",
			api: "openai-images",
			provider: "deepinfra",
			baseUrl: "https://deepinfra.example/v1",
			kind: "image",
			reasoning: false,
			input: ["text", "image"],
			cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
			contextWindow: 128_000,
			maxTokens: 8_192,
		});
		let held = false;
		const removeGuard = addModelCallGuard({
			refuse: candidate => (held && candidate.id === imageModel.id ? HOLD : undefined),
		});
		const settings = Settings.isolated({
			modelRoles: { image: `${imageModel.provider}/${imageModel.id}` },
			"retry.fallbackChains": { image: [] },
		});
		const methods: string[] = [];
		const ctx = toolContext([imageModel], settings, async (input, init) => {
			const method = init?.method ?? (input instanceof Request ? input.method : "GET");
			methods.push(method);
			if (method === "POST") {
				// Another call of the session tree meets OpenAI's refusal while the generation is answered.
				held = true;
				return new Response(JSON.stringify({ data: [{ url: "https://images.example.test/made.png" }] }), {
					status: 200,
					headers: { "content-type": "application/json" },
				});
			}
			return new Response(Buffer.from(ONE_PIXEL_PNG, "base64"), {
				status: 200,
				headers: { "content-type": "image/png" },
			});
		});
		try {
			const result = await imageGenTool.execute("image-download", { subject: "a made image" }, undefined, ctx);
			generatedImagePaths.push(...(result.details?.imagePaths ?? []));
			expect(methods).toEqual(["POST", "GET"]);
			expect(result.details?.imageCount).toBe(1);
		} finally {
			removeGuard();
		}
	});
});
