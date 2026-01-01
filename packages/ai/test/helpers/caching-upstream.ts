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
 * - Anthropic: a request the Messages API refuses is a 400 with its error body, for the fields the
 *   caching rows depend on ({@link anthropicRequestError}, {@link answerAnthropic}): an invalid
 *   `cache_control` (its `type` must be `ephemeral`, its `ttl` `5m` or `1h`), more than 4
 *   breakpoints, a malformed `model`, `max_tokens`, `messages`, `system` or `tools`, an empty user
 *   turn, a content block of a type the API lacks, and a custom tool without a valid `name` or an
 *   `input_schema`. The error texts are the live API's, read through the model gateway on
 *   2026-12-29. A breakpoint writes the prefix that ends with its block (tools, then system, then
 *   messages) when that prefix has at least 1024 tokens. The top-level `cache_control` sets one on
 *   the last block that can hold one and takes one of the 4 slots. A read is the longest cached
 *   prefix that ends at the breakpoint's block or at one of the 20 blocks before it.
 *   `cache_control` is not part of the prefix, a string `content` is one text block, and an empty
 *   text block in a turn is dropped, as the API drops it.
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
	/** The ttl of the block's breakpoint, or undefined when it has none. */
	ttl: string | undefined;
	/** Whether the top-level `cache_control` can set its breakpoint here (a thinking block cannot hold one). */
	eligible: boolean;
}

/** An empty text block, which the API drops from a turn. */
function isEmptyText(value: unknown): boolean {
	return isRecord(value) && value.type === "text" && value.text === "";
}

/**
 * The request's blocks in cache order, each as the text the prefix hashes (without `cache_control`).
 * An empty text block in a turn is not one of them.
 */
function anthropicBlocks(body: JsonRecord): AnthropicBlock[] {
	const blocks: AnthropicBlock[] = [];
	const push = (kind: string, value: unknown) => {
		const record: JsonRecord = isRecord(value) ? value : { value };
		const { cache_control, ...rest } = record;
		// The schema's `cache_control` is optional or null; null sets no breakpoint.
		const ttl = isRecord(cache_control)
			? typeof cache_control.ttl === "string"
				? cache_control.ttl
				: "5m"
			: undefined;
		const eligible = record.type !== "thinking" && record.type !== "redacted_thinking";
		blocks.push({ key: `${kind}:${JSON.stringify(rest)}`, ttl, eligible });
	};
	for (const tool of Array.isArray(body.tools) ? body.tools : []) push("tool", tool);
	if (typeof body.system === "string") push("system", { type: "text", text: body.system });
	else for (const block of Array.isArray(body.system) ? body.system : []) push("system", block);
	for (const message of Array.isArray(body.messages) ? body.messages : []) {
		if (!isRecord(message)) continue;
		const role = String(message.role);
		const content = message.content;
		if (typeof content === "string") {
			if (content !== "") push(role, { type: "text", text: content });
		} else {
			for (const block of Array.isArray(content) ? content : []) if (!isEmptyText(block)) push(role, block);
		}
	}
	return blocks;
}

/**
 * Set the top-level `cache_control`'s breakpoint on the last block that can hold one, which takes
 * one of the 4 slots. On a block that already has a breakpoint of the same ttl it is a no-op; of
 * another ttl the API refuses the request, with the text this returns. With no such block it sets
 * none.
 */
function applyTopLevelBreakpoint(body: JsonRecord, blocks: AnthropicBlock[]): string | undefined {
	const control = body.cache_control;
	if (!isRecord(control)) return undefined;
	const ttl = typeof control.ttl === "string" ? control.ttl : "5m";
	const target = blocks.findLast(block => block.eligible);
	if (!target) return undefined;
	if (target.ttl === undefined) target.ttl = ttl;
	else if (target.ttl !== ttl) {
		return `Top-level cache_control has ttl='${ttl}' but the target block already has cache_control with ttl='${target.ttl}'. When both are specified on the same block, they must have matching TTLs.`;
	}
	return undefined;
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

const ANTHROPIC_CACHE_TTLS = ["5m", "1h"];

/** A custom tool's `name`, as the API's 400 states it. */
const ANTHROPIC_TOOL_NAME = /^[a-zA-Z0-9_-]{1,128}$/;

/** The content block types a turn may hold, in the order the API's 400 for any other lists them. */
const ANTHROPIC_CONTENT_TYPES = [
	"bash_code_execution_tool_result",
	"code_execution_tool_result",
	"connector_text",
	"container_upload",
	"document",
	"image",
	"mid_conv_system",
	"redacted_thinking",
	"search_result",
	"server_tool_use",
	"text",
	"text_editor_code_execution_tool_result",
	"thinking",
	"tool_result",
	"tool_search_tool_result",
	"tool_use",
	"web_fetch_tool_result",
	"web_search_tool_result",
];

/**
 * Why the Messages API would refuse `body` with a 400, for the fields the caching rows depend on, or
 * undefined when it would not. The schema (https://platform.claude.com/docs/en/api/messages/create):
 * `model` a string; `max_tokens` a whole number from 0; `messages` a non-empty array of `user` and
 * `assistant` turns, each `content` a string or an array of blocks of the types the API knows; a
 * user turn is not empty (an assistant turn may be), and an empty text block in a turn is dropped,
 * so a request whose turns hold nothing else has no message; `system` a string or an array of
 * non-empty text blocks; `tools` an array, a custom tool (no `type`, or `custom`) with a `name` that
 * matches `^[a-zA-Z0-9_-]{1,128}$` and an `input_schema`. Every `cache_control` (on a tool, a system
 * block, a content block, or the top-level one) is absent, null, or `{ type: "ephemeral", ttl?:
 * "5m" | "1h" }` and nothing more. The texts are the live API's (`cache_control` without a `type`
 * and a text block without `text` were not measured), and name the field as the API does.
 */
function anthropicRequestError(body: JsonRecord): string | undefined {
	const cacheControl = (where: string, holder: JsonRecord): string | undefined => {
		const at = where === "" ? "cache_control" : `${where}.cache_control`;
		const control = holder.cache_control;
		if (control === undefined || control === null) return undefined;
		if (!isRecord(control)) return `${at}: Input should be an object`;
		if (control.type === undefined) return `${at}: Unable to extract tag using discriminator 'type'`;
		if (control.type !== "ephemeral") {
			return `${at}: Input tag '${String(control.type)}' found using 'type' does not match any of the expected tags: 'ephemeral'`;
		}
		if (control.ttl !== undefined && !ANTHROPIC_CACHE_TTLS.includes(control.ttl as string)) {
			return `${at}.ephemeral.ttl: Input should be '5m' or '1h'`;
		}
		const extra = Object.keys(control).find(key => key !== "type" && key !== "ttl");
		if (extra !== undefined) return `${at}.ephemeral.${extra}: Extra inputs are not permitted`;
		return undefined;
	};
	const contentBlock = (where: string, value: unknown): string | undefined => {
		if (!isRecord(value) || value.type === undefined) return `${where}.type: Field required`;
		if (!ANTHROPIC_CONTENT_TYPES.includes(value.type as string)) {
			const expected = ANTHROPIC_CONTENT_TYPES.map(type => `'${type}'`).join(", ");
			return `${where}: Input tag '${String(value.type)}' found using 'type' does not match any of the expected tags: ${expected}`;
		}
		if (value.type === "text" && typeof value.text !== "string") return `${where}.text: Field required`;
		return cacheControl(where, value);
	};

	if (typeof body.model !== "string" || body.model === "") return "model: Field required";
	const maxTokens = body.max_tokens;
	if (typeof maxTokens !== "number" || !Number.isInteger(maxTokens))
		return "max_tokens: Input should be a valid integer";
	if (maxTokens < 0) return "max_tokens: must be greater than or equal to 0";
	if (body.tools !== undefined) {
		if (!Array.isArray(body.tools)) return "tools: Input should be a valid list";
		for (const [i, tool] of body.tools.entries()) {
			if (!isRecord(tool)) return `tools.${i}: Input should be a valid dictionary or object`;
			// A server tool (web search, code execution) has a `type` of its own, and neither rule below.
			const custom = tool.type === undefined || tool.type === "custom";
			const where = custom ? `tools.${i}.custom` : `tools.${i}`;
			const name = tool.name;
			if (typeof name !== "string") return `${where}.name: Field required`;
			if (custom) {
				if (name.length === 0) return `${where}.name: String should have at least 1 character`;
				if (name.length > 128) return `${where}.name: String should have at most 128 characters`;
				if (!ANTHROPIC_TOOL_NAME.test(name)) {
					return `${where}.name: String should match pattern '${ANTHROPIC_TOOL_NAME.source}'`;
				}
				if (tool.input_schema === undefined) return `${where}.input_schema: Field required`;
			}
			const refused = cacheControl(where, tool);
			if (refused) return refused;
		}
	}
	if (Array.isArray(body.system)) {
		for (const [i, value] of body.system.entries()) {
			if (!isRecord(value) || value.type === undefined) return `system.${i}.type: Field required`;
			if (value.type !== "text") return `system.${i}.type: Input should be 'text'`;
			if (typeof value.text !== "string" || value.text === "")
				return "system: text content blocks must be non-empty";
			const refused = cacheControl(`system.${i}`, value);
			if (refused) return refused;
		}
	} else if (body.system !== undefined && typeof body.system !== "string") {
		return "system: Input should be a valid string or a list of text blocks";
	}
	if (!Array.isArray(body.messages) || body.messages.length === 0) return "messages: at least one message is required";
	let kept = 0;
	for (const [i, message] of body.messages.entries()) {
		if (!isRecord(message) || (message.role !== "user" && message.role !== "assistant")) {
			return `messages.${i}.role: Input should be 'user' or 'assistant'`;
		}
		const content = message.content;
		if (typeof content !== "string" && !Array.isArray(content)) {
			return `messages.${i}.content: Input should be a valid string or list`;
		}
		if (message.role === "user" && content.length === 0)
			return `messages.${i}: user messages must have non-empty content`;
		if (typeof content === "string") {
			if (content !== "") kept++;
			continue;
		}
		for (const [j, value] of content.entries()) {
			const refused = contentBlock(`messages.${i}.content.${j}`, value);
			if (refused) return refused;
		}
		if (content.some(value => !isEmptyText(value))) kept++;
	}
	if (kept === 0) return "messages: at least one message is required";
	return cacheControl("", body);
}

function anthropicError(status: number, message: string): Response {
	return Response.json({ type: "error", error: { type: "invalid_request_error", message } }, { status });
}

/**
 * The answer to a Messages request: a 400 for what the API refuses ({@link anthropicRequestError},
 * then the top-level breakpoint's ttl, more than 4 breakpoints, and a `1h` breakpoint after a `5m`
 * one, the default `ttl` being `5m`), else the streamed reply with the cache usage of
 * {@link anthropicBlocks}' prefix.
 */
function answerAnthropic(body: JsonRecord, cache: Set<string>, requests: UpstreamRequest[], url: string): Response {
	const refused = anthropicRequestError(body);
	if (refused !== undefined) return anthropicError(400, refused);
	const blocks = anthropicBlocks(body);
	const conflict = applyTopLevelBreakpoint(body, blocks);
	if (conflict !== undefined) return anthropicError(400, conflict);
	const breakpoints = blocks.flatMap((block, index) => (block.ttl !== undefined ? [index] : []));
	if (breakpoints.length > ANTHROPIC_MAX_BREAKPOINTS) {
		return anthropicError(
			400,
			`A maximum of ${ANTHROPIC_MAX_BREAKPOINTS} blocks with cache_control may be provided. Found ${breakpoints.length}.`,
		);
	}
	const ttls = breakpoints.map(index => blocks[index]?.ttl);
	const firstShort = ttls.indexOf("5m");
	if (firstShort !== -1 && ttls.indexOf("1h", firstShort) !== -1) {
		return anthropicError(400, "a ttl='1h' cache_control block must not come after a ttl='5m' cache_control block");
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
