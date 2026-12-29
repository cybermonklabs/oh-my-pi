/**
 * A legacy extension's request through the pi-ai shim (`extensibility/legacy-pi-ai-shim.ts`, built on
 * `legacyPiAiSends` in `session/provider-send.ts`) waits out `/pause`, as every model call through the send point
 * does: nothing reaches the fetch while the gate is engaged, and the request goes out once on resume. Controls: the
 * send point's own `sendTranscription`, and the shim's `completeSimple` (`sendComplete`), each held until resume.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "bun:test";
import { agentPauseGate } from "@oh-my-pi/pi-agent-core";
import { __resetProxyCache } from "@oh-my-pi/pi-ai/utils/proxy";
import { getBundledModel } from "@oh-my-pi/pi-catalog/models";
import * as legacy from "@oh-my-pi/pi-coding-agent/extensibility/legacy-pi-ai-shim";
import { noConversation, sendTranscription } from "@oh-my-pi/pi-coding-agent/session/provider-send";
import { streamedAnswer } from "./helpers/anthropic-gateway";

function tick(): Promise<void> {
	const { promise, resolve } = Promise.withResolvers<void>();
	setImmediate(resolve);
	return promise;
}

async function untilSentOrIdle(sent: readonly unknown[], turns = 50): Promise<void> {
	for (let i = 0; i < turns && sent.length === 0; i++) await tick();
}

const previousProxy = Bun.env.PI_PROXY_ANTHROPIC;

beforeEach(() => {
	Bun.env.PI_PROXY_ANTHROPIC = "http://proxy.example.test:8080";
	__resetProxyCache();
});

afterEach(() => {
	agentPauseGate.resume();
	vi.restoreAllMocks();
	if (previousProxy === undefined) delete Bun.env.PI_PROXY_ANTHROPIC;
	else Bun.env.PI_PROXY_ANTHROPIC = previousProxy;
	__resetProxyCache();
});

const whisper = getBundledModel("openai", "whisper-1")!;
const embedding = getBundledModel("openai", "text-embedding-3-small")!;
const sonnet = getBundledModel("anthropic", "claude-sonnet-4-5")!;
const audio = { audio: new Uint8Array([1, 2, 3]), mimeType: "audio/wav", responseFormat: "json" } as const;

type Case = { name: string; send: (fetch: typeof globalThis.fetch, sent: boolean[]) => Promise<unknown> };

const CASES: Case[] = [
	{
		name: "control: sendTranscription (the send point)",
		send: fetch => sendTranscription(whisper, audio, { apiKey: "key", fetch }, noConversation("stt-dictation")),
	},
	{
		name: "legacy shim transcribeAudio",
		send: fetch => legacy.transcribeAudio(whisper, audio, { apiKey: "key", fetch }),
	},
	{
		name: "legacy shim embed",
		send: fetch => legacy.embed(embedding, { input: "hello", encodingFormat: "float" }, { apiKey: "key", fetch }),
	},
	{
		name: "control: legacy shim completeSimple (sendComplete)",
		send: async (_fetch, sent) => {
			vi.spyOn(globalThis, "fetch").mockImplementation((async () => {
				sent.push(agentPauseGate.paused);
				return streamedAnswer(1, { type: "text", text: "" }, [{ type: "text_delta", text: "hi" }], "end_turn");
			}) as unknown as typeof fetch);
			return legacy.completeSimple(
				sonnet,
				{ messages: [{ role: "user", content: "hello", timestamp: Date.now() }] },
				{ apiKey: "sk-ant-test" },
			);
		},
	},
	{
		name: "legacy shim complete",
		send: async (_fetch, sent) => {
			vi.spyOn(globalThis, "fetch").mockImplementation((async () => {
				sent.push(agentPauseGate.paused);
				return streamedAnswer(1, { type: "text", text: "" }, [{ type: "text_delta", text: "hi" }], "end_turn");
			}) as unknown as typeof fetch);
			return legacy.complete(
				sonnet,
				{ messages: [{ role: "user", content: "hello", timestamp: Date.now() }] },
				{ apiKey: "sk-ant-test" },
			);
		},
	},
];

describe("model calls through the send point under /pause", () => {
	it.each(CASES)("$name is held while /pause is engaged", async ({ send }) => {
		const sent: boolean[] = [];
		const fetch = (async () => {
			sent.push(agentPauseGate.paused);
			return Response.json({
				text: "dictated",
				object: "list",
				data: [{ object: "embedding", index: 0, embedding: [0.125, -0.25] }],
				model: "text-embedding-3-small",
				usage: { prompt_tokens: 1, total_tokens: 1 },
			});
		}) as unknown as typeof globalThis.fetch;
		agentPauseGate.pause();
		const pending = send(fetch, sent).then(
			() => "done",
			(error: unknown) => `failed: ${error instanceof Error ? error.message : String(error)}`,
		);
		await untilSentOrIdle(sent);
		const whilePaused = [...sent];
		agentPauseGate.resume();
		const outcome = await pending;
		expect({ whilePaused, sent, outcome }).toEqual({ whilePaused: [], sent: [false], outcome: "done" });
	});
});

describe("transcription through the legacy shim under /pause", () => {
	const request = {
		audio: new Uint8Array([0, 1, 2, 3]),
		mimeType: "audio/wav",
		fileName: "dictation.wav",
		responseFormat: "json" as const,
	};

	it.each([false, true])("holds transcription until resume (legacy shim: %p)", async viaShim => {
		const sent: boolean[] = [];
		const options = {
			apiKey: "fake",
			fetch: async () => {
				sent.push(agentPauseGate.paused);
				return Response.json({ text: "a dictated phrase" });
			},
		};
		agentPauseGate.pause();
		try {
			const pending = viaShim
				? legacy.transcribeAudio(whisper, request, options)
				: sendTranscription(whisper, request, options, noConversation("stt-dictation"));
			for (let i = 0; i < 40 && !sent.length; i++) await tick();
			const beforeResume = [...sent];
			agentPauseGate.resume();
			const result = await pending;
			expect({ beforeResume, sent, transcript: result.text }).toEqual({
				beforeResume: [],
				sent: [false],
				transcript: "a dictated phrase",
			});
		} finally {
			agentPauseGate.resume();
		}
	});
});
