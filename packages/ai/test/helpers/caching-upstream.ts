/**
 * A local stand-in for what the auth-gateway prompt-caching files need: an auth-gateway, and the
 * Anthropic and Codex services behind it.
 *
 * `startLocalCachingGateway()` starts the real gateway in process. Its `claude-sonnet-4-5` and
 * `gpt-5.3-codex` are the bundled models with their base URL moved to a fake upstream on
 * 127.0.0.1, so a request goes through the gateway's own parsers, the pi-ai Anthropic and Codex
 * providers and the gateway's encoders, as with the live gateway. Only the upstream is fake. It
 * answers the Anthropic Messages wire (`POST …/v1/messages`) and the Codex Responses wire
 * (`POST …/backend-api/codex/responses`, SSE), and keeps a prompt cache by each service's rules:
 *
 * - Anthropic: at most 4 blocks may carry `cache_control` (more is a 400, as the API answers). A
 *   breakpoint writes the prefix that ends with its block (tools, then system, then messages) when
 *   that prefix has at least 1024 tokens. A read is the longest cached prefix that ends at the
 *   breakpoint's block or at one of the 20 blocks before it. `cache_control` is not part of the
 *   prefix, and a string `content` is one text block.
 * - Codex: the prefix is `instructions`, `tools` and the `input` items, in that order. The cache is
 *   kept per `prompt_cache_key`, and a request without one reads nothing (the subscription backend
 *   coalesces prefixes only under a key). `cached_tokens` is the longest prefix shared with an
 *   earlier request of the same key, in steps of 128 tokens, and 0 under 1024.
 *
 * A token is 4 characters. A reply is the word after "single word:" in the last user text.
 */
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { startAuthGateway } from "@oh-my-pi/pi-ai/auth-gateway";
import { AuthStorage } from "@oh-my-pi/pi-ai/auth-storage";
import type { Api, Model } from "@oh-my-pi/pi-ai/types";
import { getBundledModel } from "@oh-my-pi/pi-catalog/models";
import { isRecord } from "@oh-my-pi/pi-utils";

const CHARS_PER_TOKEN = 4;
const ANTHROPIC_MIN_CACHE_TOKENS = 1024;
const ANTHROPIC_MAX_BREAKPOINTS = 4;
const ANTHROPIC_LOOKBACK_BLOCKS = 20;
const OPENAI_MIN_CACHE_TOKENS = 1024;
const OPENAI_CACHE_STEP_TOKENS = 128;

function tokens(chars: number): number {
	return Math.ceil(chars / CHARS_PER_TOKEN);
}

type JsonRecord = Record<string, unknown>;

/** One request the fake upstream answered, as it read it. */
export interface UpstreamRequest {
	wire: "anthropic" | "codex";
	path: string;
	body: JsonRecord;
	usage: { input: number; cacheRead: number; cacheWrite: number };
}

export interface CachingUpstream {
	url: string;
	/** The chat requests it answered, oldest first. */
	requests: UpstreamRequest[];
	/** Requests to a path it does not serve, as `METHOD path`. */
	unknown: string[];
	stop(): void;
}

/** The word after "single word:" in `text`, else "ok". */
function replyFor(text: string): string {
	return /single word:\s*(\S+)/i.exec(text)?.[1] ?? "ok";
}

function sse(events: Array<{ event?: string; data: unknown }>): Response {
	const body = events
		.map(({ event, data }) => `${event ? `event: ${event}\n` : ""}data: ${JSON.stringify(data)}\n\n`)
		.join("");
	return new Response(body, { status: 200, headers: { "content-type": "text/event-stream" } });
}

// ── Anthropic Messages ────────────────────────────────────────────────────

interface AnthropicBlock {
	key: string;
	cacheControl: boolean;
}

/** The request's blocks in cache order, each as the text the prefix hashes (without `cache_control`). */
function anthropicBlocks(body: JsonRecord): AnthropicBlock[] {
	const blocks: AnthropicBlock[] = [];
	const push = (kind: string, value: unknown) => {
		const record: JsonRecord = isRecord(value) ? value : { value };
		const { cache_control, ...rest } = record;
		blocks.push({ key: `${kind}:${JSON.stringify(rest)}`, cacheControl: cache_control !== undefined });
	};
	for (const tool of Array.isArray(body.tools) ? body.tools : []) push("tool", tool);
	if (typeof body.system === "string") push("system", { type: "text", text: body.system });
	else for (const block of Array.isArray(body.system) ? body.system : []) push("system", block);
	for (const message of Array.isArray(body.messages) ? body.messages : []) {
		if (!isRecord(message)) continue;
		const role = String(message.role);
		const content = message.content;
		if (typeof content === "string") push(role, { type: "text", text: content });
		else for (const block of Array.isArray(content) ? content : []) push(role, block);
	}
	return blocks;
}

function lastUserText(messages: unknown): string {
	if (!Array.isArray(messages)) return "";
	for (let i = messages.length - 1; i >= 0; i--) {
		const message = messages[i];
		if (!isRecord(message) || message.role !== "user") continue;
		if (typeof message.content === "string") return message.content;
		if (Array.isArray(message.content)) {
			const texts = message.content
				.filter(isRecord)
				.map(block => (typeof block.text === "string" ? block.text : ""));
			return texts.join("\n");
		}
	}
	return "";
}

function anthropicError(status: number, message: string): Response {
	return Response.json({ type: "error", error: { type: "invalid_request_error", message } }, { status });
}

function answerAnthropic(body: JsonRecord, cache: Set<string>, requests: UpstreamRequest[], url: string): Response {
	const blocks = anthropicBlocks(body);
	const breakpoints = blocks.flatMap((block, index) => (block.cacheControl ? [index] : []));
	if (breakpoints.length > ANTHROPIC_MAX_BREAKPOINTS) {
		return anthropicError(
			400,
			`A maximum of ${ANTHROPIC_MAX_BREAKPOINTS} blocks with cache_control may be provided. Found ${breakpoints.length}.`,
		);
	}
	const model = String(body.model);
	const prefixKeys: string[] = [];
	const prefixChars: number[] = [];
	let joined = "";
	for (const block of blocks) {
		joined += `${block.key}\u0000`;
		prefixKeys.push(String(Bun.hash(`${model}\u0000${joined}`)));
		prefixChars.push(joined.length);
	}
	const total = tokens(joined.length);
	let read = 0;
	for (const breakpoint of breakpoints) {
		for (let i = breakpoint; i >= Math.max(0, breakpoint - ANTHROPIC_LOOKBACK_BLOCKS); i--) {
			if (cache.has(prefixKeys[i])) {
				read = Math.max(read, tokens(prefixChars[i]));
				break;
			}
		}
	}
	let written = 0;
	for (const breakpoint of breakpoints) {
		const size = tokens(prefixChars[breakpoint]);
		if (size < ANTHROPIC_MIN_CACHE_TOKENS) continue;
		cache.add(prefixKeys[breakpoint]);
		written = Math.max(written, size);
	}
	const cacheWrite = Math.max(0, written - read);
	const input = Math.max(0, total - read - cacheWrite);
	requests.push({ wire: "anthropic", path: url, body, usage: { input, cacheRead: read, cacheWrite } });

	const text = replyFor(lastUserText(body.messages));
	const usage = { input_tokens: input, cache_creation_input_tokens: cacheWrite, cache_read_input_tokens: read };
	const id = `msg_local_${requests.length}`;
	return sse([
		{
			event: "message_start",
			data: {
				type: "message_start",
				message: {
					id,
					type: "message",
					role: "assistant",
					model,
					content: [],
					stop_reason: null,
					stop_sequence: null,
					usage: { ...usage, output_tokens: 1 },
				},
			},
		},
		{
			event: "content_block_start",
			data: { type: "content_block_start", index: 0, content_block: { type: "text", text: "" } },
		},
		{
			event: "content_block_delta",
			data: { type: "content_block_delta", index: 0, delta: { type: "text_delta", text } },
		},
		{ event: "content_block_stop", data: { type: "content_block_stop", index: 0 } },
		{
			event: "message_delta",
			data: {
				type: "message_delta",
				delta: { stop_reason: "end_turn", stop_sequence: null },
				usage: { ...usage, output_tokens: 1 },
			},
		},
		{ event: "message_stop", data: { type: "message_stop" } },
	]);
}

// ── Codex Responses ───────────────────────────────────────────────────────

function codexPrefix(body: JsonRecord): string {
	const parts = [
		JSON.stringify(body.instructions ?? null),
		JSON.stringify(body.tools ?? null),
		...(Array.isArray(body.input) ? body.input : []).map(item => JSON.stringify(item)),
	];
	return parts.join("\u0000");
}

function commonPrefixLength(a: string, b: string): number {
	const max = Math.min(a.length, b.length);
	let i = 0;
	while (i < max && a.charCodeAt(i) === b.charCodeAt(i)) i++;
	return i;
}

function codexLastUserText(input: unknown): string {
	if (!Array.isArray(input)) return "";
	for (let i = input.length - 1; i >= 0; i--) {
		const item = input[i];
		if (!isRecord(item) || item.role !== "user") continue;
		if (typeof item.content === "string") return item.content;
		if (Array.isArray(item.content)) {
			return item.content
				.filter(isRecord)
				.map(part => (typeof part.text === "string" ? part.text : ""))
				.join("\n");
		}
	}
	return "";
}

function answerCodex(
	body: JsonRecord,
	cache: Map<string, string[]>,
	requests: UpstreamRequest[],
	url: string,
): Response {
	const prefix = codexPrefix(body);
	const total = tokens(prefix.length);
	const rawKey = body.prompt_cache_key;
	const key = typeof rawKey === "string" && rawKey.length > 0 ? rawKey : undefined;
	let cached = 0;
	if (key !== undefined) {
		const seen = cache.get(key) ?? [];
		const shared = Math.max(0, ...seen.map(earlier => commonPrefixLength(prefix, earlier)));
		const sharedTokens = Math.min(total, Math.floor(shared / CHARS_PER_TOKEN));
		cached =
			sharedTokens < OPENAI_MIN_CACHE_TOKENS
				? 0
				: Math.floor(sharedTokens / OPENAI_CACHE_STEP_TOKENS) * OPENAI_CACHE_STEP_TOKENS;
		if (total >= OPENAI_MIN_CACHE_TOKENS) cache.set(key, [...seen, prefix]);
	}
	requests.push({
		wire: "codex",
		path: url,
		body,
		usage: { input: total - cached, cacheRead: cached, cacheWrite: 0 },
	});

	const text = replyFor(codexLastUserText(body.input));
	const id = `resp_local_${requests.length}`;
	const item = {
		type: "message",
		id: `msg_local_${requests.length}`,
		role: "assistant",
		status: "completed",
		content: [{ type: "output_text", text, annotations: [] }],
	};
	return sse([
		{ data: { type: "response.created", response: { id, status: "in_progress", model: body.model } } },
		{
			data: {
				type: "response.output_item.added",
				output_index: 0,
				item: { ...item, status: "in_progress", content: [] },
			},
		},
		{
			data: {
				type: "response.content_part.added",
				item_id: item.id,
				output_index: 0,
				content_index: 0,
				part: { type: "output_text", text: "", annotations: [] },
			},
		},
		{
			data: { type: "response.output_text.delta", item_id: item.id, output_index: 0, content_index: 0, delta: text },
		},
		{ data: { type: "response.output_item.done", output_index: 0, item } },
		{
			data: {
				type: "response.completed",
				response: {
					id,
					status: "completed",
					model: body.model,
					output: [item],
					usage: {
						input_tokens: total,
						input_tokens_details: { cached_tokens: cached },
						output_tokens: 1,
						output_tokens_details: { reasoning_tokens: 0 },
						total_tokens: total + 1,
					},
				},
			},
		},
	]);
}

async function readJsonBody(req: Request): Promise<JsonRecord> {
	const raw = new Uint8Array(await req.arrayBuffer());
	const encoding = req.headers.get("content-encoding")?.toLowerCase();
	const bytes = encoding === "zstd" ? Bun.zstdDecompressSync(raw) : raw;
	const parsed: unknown = JSON.parse(new TextDecoder().decode(bytes));
	if (!isRecord(parsed)) throw new Error("request body is not a JSON object");
	return parsed;
}

/** Start the fake upstream on 127.0.0.1 (a free port). */
export function startCachingUpstream(): CachingUpstream {
	const requests: UpstreamRequest[] = [];
	const unknown: string[] = [];
	const anthropicCache = new Set<string>();
	const codexCache = new Map<string, string[]>();
	const server = Bun.serve({
		hostname: "127.0.0.1",
		port: 0,
		fetch: async req => {
			const { pathname } = new URL(req.url);
			if (req.method === "POST" && pathname.endsWith("/v1/messages")) {
				return answerAnthropic(await readJsonBody(req), anthropicCache, requests, pathname);
			}
			if (req.method === "POST" && pathname.endsWith("/codex/responses")) {
				return answerCodex(await readJsonBody(req), codexCache, requests, pathname);
			}
			unknown.push(`${req.method} ${pathname}`);
			return Response.json({ error: { type: "not_found", message: `no route ${pathname}` } }, { status: 404 });
		},
	});
	return {
		url: `http://127.0.0.1:${server.port}`,
		requests,
		unknown,
		stop: () => server.stop(true),
	};
}

export interface LocalCachingGateway extends AsyncDisposable {
	/** The gateway's base URL. */
	url: string;
	/** The gateway's bearer token. */
	token: string;
	upstream: CachingUpstream;
}

const LOCAL_GATEWAY_TOKEN = "local-caching-gateway-token";

/** The Anthropic model the local gateway serves: the one the live caching files default to. */
export const LOCAL_ANTHROPIC_MODEL = "claude-sonnet-4-5";
/**
 * The Codex model the local gateway serves. The live files default to `gpt-5.3-codex`, which
 * the bundled catalog no longer lists for `openai-codex`; any bundled Codex model takes the same
 * provider path, and the fake upstream reads no model id.
 */
export const LOCAL_CODEX_MODEL = "gpt-5.6-sol";

function bundled(provider: "anthropic" | "openai-codex", id: string): Model<Api> {
	const model = getBundledModel(provider, id);
	if (!model) throw new Error(`the catalog has no bundled ${provider}/${id}`);
	return model;
}

/**
 * Start the in-process auth-gateway in front of {@link startCachingUpstream}. It serves
 * {@link LOCAL_ANTHROPIC_MODEL} (Anthropic, API key) and {@link LOCAL_CODEX_MODEL} (Codex over
 * SSE, an opaque key).
 */
export async function startLocalCachingGateway(): Promise<LocalCachingGateway> {
	const upstream = startCachingUpstream();
	const dir = await fs.mkdtemp(path.join(os.tmpdir(), "gw-caching-"));
	const storage = await AuthStorage.create(path.join(dir, "auth.db"));
	storage.keys.setRuntime("anthropic", "sk-ant-api03-local-caching-upstream");
	storage.keys.setRuntime("openai-codex", "local-caching-upstream-codex-key");
	const models: Record<string, Model<Api>> = {
		[LOCAL_ANTHROPIC_MODEL]: { ...bundled("anthropic", LOCAL_ANTHROPIC_MODEL), baseUrl: upstream.url },
		[LOCAL_CODEX_MODEL]: {
			...bundled("openai-codex", LOCAL_CODEX_MODEL),
			baseUrl: `${upstream.url}/backend-api/codex`,
			preferWebsockets: false,
		},
	};
	const handle = startAuthGateway({
		bind: "127.0.0.1:0",
		bearerTokens: [LOCAL_GATEWAY_TOKEN],
		storage,
		resolveModel: id => (Object.hasOwn(models, id) ? models[id] : undefined),
		version: "test",
	});
	return {
		url: handle.url,
		token: LOCAL_GATEWAY_TOKEN,
		upstream,
		async [Symbol.asyncDispose]() {
			await handle.close();
			storage.close();
			upstream.stop();
			await fs.rm(dir, { recursive: true, force: true });
		},
	};
}
