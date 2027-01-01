/**
 * The media tools and voices: their clients take a `fetch` but no `beforeDispatch`. `/pause` holds each paid request
 * before its own time limit starts, and one whose tool call ends while it is held is never sent.
 */
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from "bun:test";
import * as path from "node:path";
import { agentPauseGate } from "@oh-my-pi/pi-agent-core";
import type { Api, FetchImpl, Model } from "@oh-my-pi/pi-ai";
import { addModelCallGuard, ModelCallRefusedError } from "@oh-my-pi/pi-ai/model-call-guard";
import { buildModel } from "@oh-my-pi/pi-catalog/build";
import { getBundledModel } from "@oh-my-pi/pi-catalog/models";
import { modelKind } from "@oh-my-pi/pi-catalog/types";
import { ModelRegistry } from "@oh-my-pi/pi-coding-agent/config/model-registry";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import { MediaClient } from "@oh-my-pi/pi-coding-agent/stencil/media-client";
import { runHostedJob } from "@oh-my-pi/pi-coding-agent/tools/media/job-runner";
import { runMediaSpeechAction } from "@oh-my-pi/pi-coding-agent/tools/media/speech";
import type { MediaAvailability } from "@oh-my-pi/pi-coding-agent/tools/media/types";
import { runMediaVideoAction } from "@oh-my-pi/pi-coding-agent/tools/media/video";
import type { MediaContext } from "@oh-my-pi/pi-coding-agent/tools/media-context";
import { generateImageMedia } from "@oh-my-pi/pi-coding-agent/tools/media-image";
import { createCloudSpeechStream } from "@oh-my-pi/pi-coding-agent/tts/cloud-stream";
import { ShellSpeechHost } from "@oh-my-pi/pi-coding-agent/tts/shell-speech";
import { encodeWav } from "@oh-my-pi/pi-coding-agent/tts/wav";
import { ShellSpeechOp } from "@oh-my-pi/pi-natives";
import { removeWithRetries, TempDir } from "@oh-my-pi/pi-utils";
import { createInMemoryAuthStorage } from "./helpers/agent-session-setup";
import { asGlobalFetch } from "./helpers/fetch-mock";
import { acrossPause, observeGateWait } from "./helpers/pause-gate";

/** Deep enough to reach past every microtask between the gate's answer and the send. */
const MAX_DEPTH = 24;
const WAV = encodeWav(new Float32Array(240).fill(0.1), 24_000);
const AVAILABLE: MediaAvailability = {
	image: undefined,
	speechTts: ["openai-speech"],
	speechStt: ["openai-transcriptions"],
	openrouterVideo: true,
	kinds: [],
};

let dir: TempDir;
const generatedImages: string[] = [];

beforeEach(() => {
	dir = TempDir.createSync("@pause-held-tools-");
});

afterEach(async () => {
	agentPauseGate.resume();
	vi.restoreAllMocks();
	await dir.remove();
});

afterAll(async () => {
	await Promise.all(generatedImages.map(image => removeWithRetries(image)));
});

function mediaModel(api: Api, provider: string, id: string, kind: "image" | "video" | "stt"): Model<Api> {
	return buildModel({
		id,
		name: `${provider}/${id}`,
		api,
		provider,
		baseUrl: `https://${provider}.example/v1`,
		kind,
		reasoning: false,
		input: ["text", "image"],
		cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
		contextWindow: 128_000,
		maxTokens: 8_192,
	});
}

const kokoro = getBundledModel("deepinfra", "hexgrad/Kokoro-82M");
if (!kokoro) throw new Error("Missing bundled test model: deepinfra/hexgrad/Kokoro-82M");
const speech: Model<Api> = kokoro;
const image = mediaModel("openai-images", "deepinfra", "held-image", "image");
const video = mediaModel("openrouter-video", "openrouter", "google/veo-3.1", "video");
const transcription = getBundledModel("openai", "gpt-transcribe") as Model<Api> | undefined;
if (!transcription) throw new Error("Missing bundled test model: openai/gpt-transcribe");

function registryOf(model: Model<Api>): ModelRegistry {
	const auth = createInMemoryAuthStorage();
	auth.keys.setRuntime(model.provider, `key-${model.provider}`);
	auth.keys.setRuntime("stencil", "sk-omp-test");
	const registry = new ModelRegistry(auth);
	registry.getAvailable = (kind = "chat") => (kind === "all" || modelKind(model) === kind ? [model] : []);
	registry.getAll = () => [model];
	registry.find = (provider, id) => (model.provider === provider && model.id === id ? model : undefined);
	return registry;
}

/** A tool's context whose provider answers with `respond`, and the gate's state as each paid request went out. */
function mediaContext(model: Model<Api>, respond: (url: URL) => Response): { ctx: MediaContext; sent: boolean[] } {
	const sent: boolean[] = [];
	const fetch: FetchImpl = async (input, init) => {
		if (init?.method === "POST") sent.push(agentPauseGate.paused);
		return respond(new URL(String(input)));
	};
	const ref = `${model.provider}/${model.id}`;
	const ctx: MediaContext = {
		fetch,
		sessionManager: SessionManager.inMemory(dir.path()),
		modelRegistry: registryOf(model),
		model: undefined,
		settings: Settings.isolated({
			modelRoles: { image: ref, speech: ref, video: ref },
			"retry.fallbackChains": { image: [], speech: [] },
		}),
	};
	return { ctx, sent };
}

interface HeldTool {
	name: string;
	/** Builds the tool call: what sends its paid request, and what the wire saw of it. */
	prepare(): { sent: boolean[]; run(signal?: AbortSignal): Promise<unknown> };
}

const imageTool = () => {
	const { ctx, sent } = mediaContext(image, () =>
		Response.json({ data: [{ b64_json: Buffer.from("image").toString("base64"), media_type: "image/png" }] }),
	);
	return {
		sent,
		run: async (signal?: AbortSignal) => {
			const outcome = await generateImageMedia({ subject: "a held request" }, ctx, signal);
			generatedImages.push(...outcome.details.imagePaths);
			return outcome;
		},
	};
};
const speechTool = () => {
	const { ctx, sent } = mediaContext(speech, () => new Response(new Uint8Array([1, 2, 3])));
	return {
		sent,
		run: (signal?: AbortSignal) =>
			runMediaSpeechAction(
				"speak",
				{ text: "Hello", model: `${speech.provider}/${speech.id}`, outputPath: "voice.mp3" },
				AVAILABLE,
				"held",
				ctx,
				signal,
			),
	};
};

const TOOLS: HeldTool[] = [
	{ name: "an image generation", prepare: imageTool },
	{ name: "a speech synthesis", prepare: speechTool },
	{
		name: "a transcription",
		prepare: () => {
			const { ctx, sent } = mediaContext(transcription, () => Response.json({ text: "Hello" }));
			return {
				sent,
				run: async signal => {
					await Bun.write(dir.join("clip.wav"), WAV);
					return runMediaSpeechAction(
						"transcribe",
						{ model: "openai/gpt-transcribe", audio: "clip.wav" },
						AVAILABLE,
						"held",
						ctx,
						signal,
					);
				},
			};
		},
	},
	{
		name: "a video generation",
		prepare: () => {
			const { ctx, sent } = mediaContext(video, url =>
				url.pathname.endsWith("/content")
					? new Response("video-bytes", { headers: { "content-type": "video/mp4" } })
					: Response.json({ id: "vid_1", status: "completed" }),
			);
			return {
				sent,
				run: signal =>
					runMediaVideoAction(
						"gen",
						{ prompt: "drift over fjords", outputPath: "clip.mp4" },
						AVAILABLE,
						"held",
						ctx,
						signal,
					),
			};
		},
	},
	{
		name: "a hosted media job",
		prepare: () => {
			const { ctx, sent } = mediaContext(image, () =>
				Response.json({ id: "job_1", model: "fal/held", status: "succeeded", outputs: [] }),
			);
			const client = new MediaClient({
				authStorage: ctx.modelRegistry.authStorage,
				sessionId: undefined,
				fetch: ctx.fetch,
			});
			return { sent, run: signal => runHostedJob(client, "fal/held", { prompt: "a held request" }, signal) };
		},
	},
	{
		name: "the voice that reads an answer aloud",
		prepare: () => {
			const sent: boolean[] = [];
			vi.spyOn(globalThis, "fetch").mockImplementation(
				asGlobalFetch(async () => {
					sent.push(agentPauseGate.paused);
					return new Response(WAV);
				}),
			);
			return {
				sent,
				run: async (signal = new AbortController().signal) => {
					const stream = createCloudSpeechStream({
						chain: [speech],
						resolveApiKey: () => async () => "test-key",
						localVoice: "harper",
						localSpeed: 1,
						onPermanentFailure: () => {},
						signal,
					});
					stream.push("Done.");
					stream.end();
					for await (const _chunk of stream.chunks);
				},
			};
		},
	},
	{
		name: "a shell command's say",
		prepare: () => {
			const { ctx, sent } = mediaContext(speech, () => new Response(WAV));
			const host = new ShellSpeechHost({
				settings: ctx.settings ?? Settings.isolated(),
				modelRegistry: ctx.modelRegistry,
				fetch: ctx.fetch,
			});
			return {
				sent,
				run: async signal => {
					signal?.addEventListener("abort", () => void host.handle({ op: ShellSpeechOp.Cancel, id: 1 }));
					return host.handle({ op: ShellSpeechOp.Speak, id: 1, text: "Done.", capture: true, required: true });
				},
			};
		},
	},
];
const rows = TOOLS.map(tool => [tool.name, tool] as const);

describe("/pause holds what a media tool or voice sends", () => {
	it.each(rows)("%s waits for the resume, its time limit with it", async (_name, { prepare }) => {
		const { sent, run } = prepare();
		const counts = await acrossPause(sent, run);
		expect(counts).toEqual({ paused: 0, resumed: 1, budgets: 0 });
		expect(sent).toEqual([false]);
	});

	it.each(rows)("%s is never sent when its call is cancelled while it is held", async (_name, { prepare }) => {
		const { sent, run } = prepare();
		const call = new AbortController();
		const wait = observeGateWait();
		try {
			agentPauseGate.pause();
			const running = run(call.signal).then(
				() => undefined,
				() => undefined,
			);
			await Promise.race([wait.parked, running]);
			call.abort(new Error("tool cancelled"));
			await running;
			agentPauseGate.resume();
			expect(sent).toEqual([]);
		} finally {
			wait.restore();
		}
	});
});

/** One turn of the event loop: every microtask queued before it has run. */
function nextTurn(): Promise<void> {
	const { promise, resolve } = Promise.withResolvers<void>();
	setImmediate(resolve);
	return promise;
}

function afterMicrotasks(depth: number, fn: () => void): void {
	queueMicrotask(() => (depth <= 1 ? fn() : afterMicrotasks(depth - 1, fn)));
}

// The tool call has passed its first wait when the pause lands: the held fetch is what stops the request.
describe("/pause and a tool call that already runs", () => {
	it.each([
		["an image generation", imageTool],
		["a speech synthesis", speechTool],
	] as const)("%s never goes out while a pause that returned during the resume is engaged", async (_name, prepare) => {
		const { sent, run } = prepare();
		for (let depth = 1; depth <= MAX_DEPTH; depth++) {
			const wait = observeGateWait();
			try {
				const running = run();
				agentPauseGate.pause();
				await Promise.race([wait.parked, running]);
				agentPauseGate.resume();
				afterMicrotasks(depth, () => agentPauseGate.pause());
				await nextTurn();
				agentPauseGate.resume();
				await running;
			} finally {
				wait.restore();
			}
		}
		expect(sent).toEqual(Array.from({ length: MAX_DEPTH }, () => false));
	});

	it.each([
		["an image generation", imageTool, image],
		["a speech synthesis", speechTool, speech],
	] as const)("%s is not sent to a model that a guard holds by the resume", async (_name, prepare, model) => {
		const { sent, run } = prepare();
		let held = false;
		const removeGuard = addModelCallGuard({
			refuse: candidate => (held && candidate.id === model.id ? "held: cooling down" : undefined),
		});
		const wait = observeGateWait();
		try {
			const running = run();
			agentPauseGate.pause();
			await Promise.race([wait.parked, running]);
			held = true;
			agentPauseGate.resume();
			await expect(running).rejects.toBeInstanceOf(ModelCallRefusedError);
			expect(sent).toEqual([]);
		} finally {
			wait.restore();
			removeGuard();
		}
	});
});

describe("/pause and a paid media job that already runs", () => {
	it("polls it and fetches its output, so a long pause loses neither", async () => {
		const reads: boolean[] = [];
		const { ctx, sent } = mediaContext(video, url => {
			if (!url.pathname.endsWith("/videos")) reads.push(agentPauseGate.paused);
			if (url.pathname.endsWith("/content")) {
				return new Response("video-bytes", { headers: { "content-type": "video/mp4" } });
			}
			// The submission's answer: the pause lands while the job runs.
			if (url.pathname.endsWith("/videos")) agentPauseGate.pause();
			return Response.json({
				id: "vid_1",
				status: url.pathname.endsWith("/videos") ? "processing" : "completed",
			});
		});
		await runMediaVideoAction(
			"gen",
			{ prompt: "drift over fjords", outputPath: "clip.mp4" },
			AVAILABLE,
			"held",
			ctx,
			undefined,
		);
		expect(sent).toEqual([false]);
		expect(reads).toEqual([true, true]);
		expect(await Bun.file(path.join(dir.path(), "clip.mp4")).text()).toBe("video-bytes");
	});
});
