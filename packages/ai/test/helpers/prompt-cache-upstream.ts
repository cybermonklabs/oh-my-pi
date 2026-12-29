/**
 * A stand-in for the two upstreams the auth-gateway's prompt-caching suites reach, Anthropic's Messages API and
 * the ChatGPT Codex Responses backend, and the gateway in this process in front of it. The stand-in answers each
 * request with the cache usage its provider reports for the wire it receives, so a suite's two-turn assertions
 * run against the gateway's own parse, provider and encode path with no account.
 *
 * The cache is the documented one, read from the request alone:
 * - Anthropic (`POST /v1/messages`): the prompt is tools, then system, then messages, one block at a time, a
 *   string content being the one text block it stands for and a `cache_control` marker no part of the block.
 *   Each breakpoint (a block with `cache_control`) writes the prefix through it once that prefix holds 1024
 *   tokens. A request reads the longest written prefix that ends at most 20 blocks before one of its
 *   breakpoints, and writes from there through its last breakpoint.
 * - Codex (`POST .../codex/responses`): a request without a `prompt_cache_key` reads nothing. One with a key
 *   reads the longest prefix of its tools, instructions and input that an earlier request for the same model
 *   and key sent, once that is 1024 tokens, in steps of 128 tokens.
 * A token is four characters of a block's JSON. So a gateway that drops a breakpoint, a cache key or a usage
 * field, or changes a prefix byte between turns, finds the cache as cold as the real upstream would leave it.
 */
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { startAuthGateway } from "@oh-my-pi/pi-ai/auth-gateway";
import { AuthStorage } from "@oh-my-pi/pi-ai/auth-storage";
import type { Api, Model } from "@oh-my-pi/pi-ai/types";
import { buildModel } from "@oh-my-pi/pi-catalog/build";
import { isRecord } from "@oh-my-pi/pi-utils";
import { createCodexModel } from "./index";

/** The fewest tokens either upstream caches. */
const MIN_CACHED_TOKENS = 1024;
/** How many block boundaries before a breakpoint Anthropic checks for an earlier write. */
const ANTHROPIC_LOOKBACK_BLOCKS = 20;
/** The step a Codex cache read grows in past its minimum. */
const CODEX_CACHE_STEP_TOKENS = 128;

type JsonObject = Record<string, unknown>;

function tokenCount(text: string): number {
	return Math.ceil(text.length / 4);
}

/** The words the suites ask for ("Respond with the single word: alpha"), else `ok`. */
function requestedWord(text: string): string {
	return /single word: (\w+)/.exec(text)?.[1] ?? "ok";
}

/** A block as a prefix compares it: without its breakpoint marker. */
function withoutCacheControl(block: unknown): unknown {
	if (!isRecord(block) || !("cache_control" in block)) return block;
	const { cache_control: _marker, ...rest } = block;
	return rest;
}

function blocksOf(content: unknown): unknown[] {
	if (typeof content === "string") return [{ type: "text", text: content }];
	return Array.isArray(content) ? content : [];
}

interface AnthropicBlock {
	key: string;
	tokens: number;
	breakpoint: boolean;
}

/** A Messages request's prompt in Anthropic's cache order: tools, system, messages, one entry per block. */
function anthropicBlocks(body: JsonObject): AnthropicBlock[] {
	const blocks: AnthropicBlock[] = [];
	const add = (part: string, block: unknown) => {
		const key = JSON.stringify([part, withoutCacheControl(block)]);
		blocks.push({ key, tokens: tokenCount(key), breakpoint: isRecord(block) && block.cache_control != null });
	};
	for (const tool of Array.isArray(body.tools) ? body.tools : []) add("tool", tool);
	for (const block of blocksOf(body.system)) add("system", block);
	for (const message of Array.isArray(body.messages) ? body.messages : []) {
		if (!isRecord(message)) continue;
		for (const block of blocksOf(message.content)) add(String(message.role), block);
	}
	return blocks;
}

interface AnthropicUsage {
	input_tokens: number;
	cache_creation_input_tokens: number;
	cache_read_input_tokens: number;
}

/** The usage Anthropic reports for `body`, reading and writing `written` (prefix digests per model). */
function anthropicUsage(written: Set<string>, body: JsonObject): AnthropicUsage {
	const blocks = anthropicBlocks(body);
	const digests: string[] = [];
	const through: number[] = [];
	let digest = String(body.model);
	let total = 0;
	for (const block of blocks) {
		digest = Bun.hash(`${digest}\u0000${block.key}`).toString(36);
		total += block.tokens;
		digests.push(digest);
		through.push(total);
	}
	const breakpoints = blocks.flatMap((block, index) => (block.breakpoint ? [index] : []));
	const last = breakpoints.at(-1);
	if (last === undefined) return { input_tokens: total, cache_creation_input_tokens: 0, cache_read_input_tokens: 0 };
	let readEnd = -1;
	for (const breakpoint of breakpoints) {
		for (let end = breakpoint; end >= Math.max(0, breakpoint - ANTHROPIC_LOOKBACK_BLOCKS); end--) {
			if (end <= readEnd) break;
			if (written.has(digests[end]!)) {
				readEnd = end;
				break;
			}
		}
	}
	const read = readEnd >= 0 ? through[readEnd]! : 0;
	const cachedThrough = through[last]!;
	const creation = readEnd < last && cachedThrough >= MIN_CACHED_TOKENS ? cachedThrough - read : 0;
	for (const breakpoint of breakpoints) {
		if (through[breakpoint]! >= MIN_CACHED_TOKENS) written.add(digests[breakpoint]!);
	}
	return {
		input_tokens: total - read - creation,
		cache_creation_input_tokens: creation,
		cache_read_input_tokens: read,
	};
}

/** The text of the last user message, whatever its blocks are called on this wire (`text`, `input_text`). */
function lastUserText(messages: unknown): string {
	const list = Array.isArray(messages) ? messages : [];
	for (let index = list.length - 1; index >= 0; index--) {
		const message = list[index];
		if (!isRecord(message) || message.role !== "user") continue;
		return blocksOf(message.content)
			.map(block => (isRecord(block) && typeof block.text === "string" ? block.text : ""))
			.join("");
	}
	return "";
}

function anthropicStream(body: JsonObject, usage: AnthropicUsage): Response {
	const text = requestedWord(lastUserText(body.messages));
	const events: JsonObject[] = [
		{
			type: "message_start",
			message: {
				id: `msg_${crypto.randomUUID()}`,
				type: "message",
				role: "assistant",
				model: body.model,
				content: [],
				stop_reason: null,
				usage: { ...usage, output_tokens: 0 },
			},
		},
		{ type: "content_block_start", index: 0, content_block: { type: "text", text: "" } },
		{ type: "content_block_delta", index: 0, delta: { type: "text_delta", text } },
		{ type: "content_block_stop", index: 0 },
		{ type: "message_delta", delta: { stop_reason: "end_turn", stop_sequence: null }, usage: { output_tokens: 1 } },
		{ type: "message_stop" },
	];
	const frames = events.map(event => `event: ${String(event.type)}\ndata: ${JSON.stringify(event)}`);
	return new Response(`${frames.join("\n\n")}\n\n`, { status: 200, headers: { "Content-Type": "text/event-stream" } });
}

/** A Responses request's prompt in OpenAI's cache order: tools, instructions, input. */
function codexPrompt(body: JsonObject): string {
	const parts: string[] = [];
	for (const tool of Array.isArray(body.tools) ? body.tools : []) parts.push(JSON.stringify(["tool", tool]));
	parts.push(JSON.stringify(["instructions", body.instructions ?? null]));
	for (const item of Array.isArray(body.input) ? body.input : []) parts.push(JSON.stringify(["input", item]));
	return parts.join("\n");
}

function sharedPrefixLength(a: string, b: string): number {
	const end = Math.min(a.length, b.length);
	let index = 0;
	while (index < end && a.charCodeAt(index) === b.charCodeAt(index)) index++;
	return index;
}

interface CodexUsage {
	input_tokens: number;
	output_tokens: number;
	total_tokens: number;
	input_tokens_details: { cached_tokens: number };
}

/** The usage Codex reports for `body`, reading and writing `prompts` (earlier prompts per model and key). */
function codexUsage(prompts: Map<string, string[]>, body: JsonObject): CodexUsage {
	const prompt = codexPrompt(body);
	const total = tokenCount(prompt);
	let cached = 0;
	const key = typeof body.prompt_cache_key === "string" ? body.prompt_cache_key : "";
	if (key) {
		const bucket = `${String(body.model)}\u0000${key}`;
		const earlier = prompts.get(bucket) ?? [];
		const shared = Math.floor(Math.max(0, ...earlier.map(seen => sharedPrefixLength(seen, prompt))) / 4);
		const steps = Math.floor((shared - MIN_CACHED_TOKENS) / CODEX_CACHE_STEP_TOKENS);
		if (shared >= MIN_CACHED_TOKENS) cached = MIN_CACHED_TOKENS + steps * CODEX_CACHE_STEP_TOKENS;
		earlier.push(prompt);
		prompts.set(bucket, earlier);
	}
	return {
		input_tokens: total,
		output_tokens: 1,
		total_tokens: total + 1,
		input_tokens_details: { cached_tokens: cached },
	};
}

/** What Codex streams for a one-message answer: the item opens, its text part fills, the item and response close. */
function codexStream(body: JsonObject, usage: CodexUsage): Response {
	const text = requestedWord(lastUserText(body.input));
	const responseId = `resp_${crypto.randomUUID()}`;
	const item = { type: "message", id: `msg_${crypto.randomUUID()}`, role: "assistant" };
	const at = { output_index: 0, item_id: item.id, content_index: 0 };
	const events: JsonObject[] = [
		{ type: "response.created", response: { id: responseId, status: "in_progress" } },
		{ type: "response.output_item.added", output_index: 0, item: { ...item, status: "in_progress", content: [] } },
		{ type: "response.content_part.added", ...at, part: { type: "output_text", text: "" } },
		{ type: "response.output_text.delta", ...at, delta: text },
		{ type: "response.output_text.done", ...at, text },
		{
			type: "response.output_item.done",
			output_index: 0,
			item: { ...item, status: "completed", content: [{ type: "output_text", text }] },
		},
		{ type: "response.completed", response: { id: responseId, status: "completed", usage } },
	];
	const frames = events.map(event => `data: ${JSON.stringify(event)}`);
	return new Response(`${frames.join("\n\n")}\n\n`, { status: 200, headers: { "Content-Type": "text/event-stream" } });
}

function standInError(status: number, message: string): Response {
	return Response.json({ type: "error", error: { type: "invalid_request_error", message } }, { status });
}

async function readJsonBody(req: Request): Promise<unknown> {
	const encoding = req.headers.get("content-encoding") ?? "identity";
	if (encoding !== "zstd" && encoding !== "gzip" && encoding !== "identity") {
		throw new Error(`the prompt-cache stand-in reads no ${encoding} body`);
	}
	const raw = new Uint8Array(await req.arrayBuffer());
	const bytes = encoding === "zstd" ? Bun.zstdDecompressSync(raw) : encoding === "gzip" ? Bun.gunzipSync(raw) : raw;
	return JSON.parse(new TextDecoder().decode(bytes));
}

/** One request the stand-in received: its path and decoded body. */
export interface PromptCacheUpstreamRequest {
	path: string;
	body: JsonObject;
}

export interface PromptCacheUpstream {
	/** The base URL an `anthropic-messages` or `openai-codex-responses` model is pointed at. */
	readonly url: string;
	/** Every request, in arrival order. */
	readonly requests: readonly PromptCacheUpstreamRequest[];
	stop(): void;
}

/** Start the stand-in on a free loopback port, its cache empty. */
export function startPromptCacheUpstream(): PromptCacheUpstream {
	const anthropicWritten = new Set<string>();
	const codexPrompts = new Map<string, string[]>();
	const requests: PromptCacheUpstreamRequest[] = [];
	const server = Bun.serve({
		hostname: "127.0.0.1",
		port: 0,
		fetch: async (req): Promise<Response> => {
			const pathname = new URL(req.url).pathname;
			let body: unknown;
			try {
				body = await readJsonBody(req);
			} catch (error) {
				return standInError(400, `unreadable body: ${error instanceof Error ? error.message : String(error)}`);
			}
			if (!isRecord(body)) return standInError(400, "the body is not a JSON object");
			requests.push({ path: pathname, body });
			if (body.stream !== true) return standInError(400, "the prompt-cache stand-in answers streamed requests only");
			if (req.method === "POST" && pathname.endsWith("/v1/messages")) {
				return anthropicStream(body, anthropicUsage(anthropicWritten, body));
			}
			if (req.method === "POST" && pathname.endsWith("/codex/responses")) {
				return codexStream(body, codexUsage(codexPrompts, body));
			}
			return standInError(404, `the prompt-cache stand-in serves no ${req.method} ${pathname}`);
		},
	});
	return {
		url: `http://127.0.0.1:${server.port}`,
		requests,
		stop: () => {
			server.stop(true);
		},
	};
}

/** An Anthropic Messages model at the stand-in. */
export function anthropicStandInModel(id: string, baseUrl: string): Model<"anthropic-messages"> {
	return buildModel({
		id,
		name: id,
		api: "anthropic-messages",
		provider: "anthropic",
		baseUrl,
		reasoning: false,
		input: ["text"],
		cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
		contextWindow: 200_000,
		maxTokens: 8_192,
	});
}

/** A Codex model at the stand-in, over SSE (the stand-in serves no WebSocket). */
export function codexStandInModel(id: string, baseUrl: string): Model<"openai-codex-responses"> {
	return createCodexModel(id, { baseUrl, preferWebsockets: false });
}

/** An Anthropic API key: not an OAuth token, so no Claude Code request shaping. */
export const ANTHROPIC_STAND_IN_KEY = "sk-ant-api03-prompt-cache-stand-in";

/** A ChatGPT access token shape: a JWT whose claims carry the account id the Codex provider reads. */
export const CODEX_STAND_IN_TOKEN = `aaa.${Buffer.from(
	JSON.stringify({ "https://api.openai.com/auth": { chatgpt_account_id: "acc_prompt_cache_stand_in" } }),
	"utf8",
).toString("base64")}.bbb`;

export interface PromptCacheGateway {
	readonly url: string;
	readonly token: string;
	close(): Promise<void>;
}

/** The auth-gateway in this process, serving `model` alone with `apiKey` as its provider's credential. */
export async function startPromptCacheGateway(model: Model<Api>, apiKey: string): Promise<PromptCacheGateway> {
	const dir = await fs.mkdtemp(path.join(os.tmpdir(), "gw-prompt-cache-"));
	const storage = await AuthStorage.create(path.join(dir, "auth.db"));
	const token = "gw-prompt-cache-token";
	try {
		storage.keys.setRuntime(model.provider, apiKey);
		const handle = startAuthGateway({
			bind: "127.0.0.1:0",
			bearerTokens: [token],
			storage,
			resolveModel: modelId => (modelId === model.id ? model : undefined),
			version: "test",
		});
		return {
			url: handle.url,
			token,
			close: async () => {
				await handle.close();
				storage.close();
				await fs.rm(dir, { recursive: true, force: true });
			},
		};
	} catch (error) {
		storage.close();
		await fs.rm(dir, { recursive: true, force: true });
		throw error;
	}
}
