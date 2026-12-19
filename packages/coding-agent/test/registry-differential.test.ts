import { Database } from "bun:sqlite";
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { type FetchImpl, type Model, streamSimple } from "@oh-my-pi/pi-ai";
import { readModelCache } from "@oh-my-pi/pi-catalog/model-cache";
import { ModelRegistry } from "@oh-my-pi/pi-coding-agent/config/model-registry";
import { resolveConfigValue } from "@oh-my-pi/pi-coding-agent/config/resolve-config-value";
import { resetSettingsForTest, Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { createAgentSession } from "@oh-my-pi/pi-coding-agent/sdk";
import { AuthStorage } from "@oh-my-pi/pi-coding-agent/session/auth-storage";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import { removeSyncWithRetries, Snowflake } from "@oh-my-pi/pi-utils";

/**
 * Compatibility checks: the registry keeps its base's behaviour on these paths, with expected
 * values recorded from the base's run.
 *
 * A configured entry's list and chat requests carry the headers the base sends for the same
 * configuration. Each case configures one transport with one header configuration, lists, then
 * sends one chat request; the list request's and the chat request's wire headers, and the headers
 * the chat transport is handed, are compared with the recorded values.
 *
 * The second part covers three paths: a header no request can carry fails only its own provider;
 * an extension's login keeps working after a restart; and a login stored after one extension
 * replaces another is used.
 *
 * The third part covers what a provider offers at a gateway on paths where the base's rule holds:
 * an aggregator's new `<org>/<model>` ids, an extension's static model at the gateway's address, a
 * native Gemini list's MedLM row, a configured Gemini entry answered in OpenAI's shape, and a
 * declared OpenAI id that the gateway lists outside the Responses names.
 */
const ENV = ["ANTHROPIC_API_KEY", "OPENAI_API_KEY"];
const GW = "https://gw.example/v1";
const CATALOG = "https://catalog.stencil.so/models.json.zstd";
const KEY_FIELD = "api" + "Key";
/** Headers that describe the runtime (SDK and Bun versions, OS), the same for both revisions. */
const RUNTIME_HEADER = /^(x-stainless-|user-agent$)/;

interface Transport {
	provider: string;
	modelId: string;
	entry: Record<string, unknown>;
}
const TRANSPORTS: Record<string, Transport> = {
	"vendor openai-responses": {
		provider: "team-openai",
		modelId: "gpt-diff-4172",
		entry: { api: "openai-responses", baseUrl: GW, [KEY_FIELD]: "entry-key" },
	},
	"vendor anthropic-messages": {
		provider: "team-claude",
		modelId: "claude-sonnet-4-5",
		entry: { api: "anthropic-messages", baseUrl: GW, [KEY_FIELD]: "entry-key" },
	},
	// Google's chat transport sends the row's headers as a plain object (`{ ...model.headers }`), so
	// two names that differ only in case both go out, as Fetch joins them.
	"vendor google-generative-ai": {
		provider: "team-gem",
		modelId: "gemini-2.5-flash",
		entry: { api: "google-generative-ai", baseUrl: GW, [KEY_FIELD]: "entry-key" },
	},
	"discovery proxy": {
		provider: "team-proxy",
		modelId: "gpt-diff-4172",
		entry: { api: "openai-completions", baseUrl: GW, [KEY_FIELD]: "entry-key", discovery: { type: "proxy" } },
	},
	"built-in openai at a gateway": {
		provider: "openai",
		modelId: "gpt-diff-4172",
		entry: { baseUrl: GW, [KEY_FIELD]: "entry-key" },
	},
	"built-in anthropic at a gateway": {
		provider: "anthropic",
		modelId: "claude-sonnet-4-5",
		entry: { baseUrl: GW, [KEY_FIELD]: "entry-key" },
	},
};

interface HeaderConfig {
	/** The entry's `headers`, given the temp dir for a command's file. */
	headers: (dir: string) => Record<string, string> | undefined;
	/** The entry's key, when it differs from the transport's. */
	key?: string;
	/** Runs between the list and the chat request. */
	between?: (dir: string, registry: ModelRegistry, provider: string) => void;
}
const CONFIGS: Record<string, HeaderConfig> = {
	"a mixed-case tag": { headers: () => ({ "X-Litellm-Tags": "account:fleet" }) },
	"Authorization beside a key": {
		headers: () => ({ Authorization: "Bearer custom-hdr-val" }),
		key: "secret-api-key",
	},
	"a rotated command tag": {
		headers: dir => ({ "X-Spend-Tag": `!cat ${path.join(dir, "tag.txt")}` }),
		between: (dir, registry, provider) => {
			fs.writeFileSync(path.join(dir, "tag.txt"), "token-v2");
			registry.invalidateCommandConfigs(provider);
		},
	},
	"a colliding name": { headers: () => ({ "Anthropic-Beta": "context-1m-2025-08-07" }) },
	"no headers": { headers: () => undefined },
};

interface Observed {
	/** The list request's headers on the wire. */
	list: [string, string][];
	/** The chat request's headers on the wire. */
	chat: [string, string][];
	/**
	 * The headers the chat transport is handed (the row's headers, then what its resolver gives), as
	 * a record with the names as written. The SDK transports above set each name, so the last of two
	 * names that differ only in case wins on their wire; a transport that sends the record as it is
	 * (Ollama's chat, image and speech requests) puts both on the wire, joined.
	 */
	handed: [string, string][];
}

/** Recorded from the base's wire. Per-request ids read `<uuid>`. */
const FROZEN: Record<string, Observed> = {
	"vendor openai-responses, a mixed-case tag": {
		list: [
			["authorization", "Bearer entry-key"],
			["x-litellm-tags", "account:fleet"],
		],
		chat: [
			["accept", "text/event-stream"],
			["authorization", "Bearer entry-key"],
			["content-type", "application/json"],
			["x-litellm-tags", "account:fleet"],
		],
		handed: [["X-Litellm-Tags", "account:fleet"]],
	},
	"vendor openai-responses, Authorization beside a key": {
		list: [["authorization", "Bearer secret-api-key"]],
		chat: [
			["accept", "text/event-stream"],
			["authorization", "Bearer custom-hdr-val"],
			["content-type", "application/json"],
		],
		handed: [["Authorization", "Bearer custom-hdr-val"]],
	},
	"vendor openai-responses, a rotated command tag": {
		list: [
			["authorization", "Bearer entry-key"],
			["x-spend-tag", "token-v1"],
		],
		chat: [
			["accept", "text/event-stream"],
			["authorization", "Bearer entry-key"],
			["content-type", "application/json"],
			["x-spend-tag", "token-v2"],
		],
		handed: [["X-Spend-Tag", "token-v2"]],
	},
	"vendor openai-responses, a colliding name": {
		list: [
			["anthropic-beta", "context-1m-2025-08-07"],
			["authorization", "Bearer entry-key"],
		],
		chat: [
			["accept", "text/event-stream"],
			["anthropic-beta", "context-1m-2025-08-07"],
			["authorization", "Bearer entry-key"],
			["content-type", "application/json"],
		],
		handed: [["Anthropic-Beta", "context-1m-2025-08-07"]],
	},
	"vendor openai-responses, no headers": {
		list: [["authorization", "Bearer entry-key"]],
		chat: [
			["accept", "text/event-stream"],
			["authorization", "Bearer entry-key"],
			["content-type", "application/json"],
		],
		handed: [],
	},
	"vendor anthropic-messages, a mixed-case tag": {
		list: [
			[
				"anthropic-beta",
				"claude-code-20250219,oauth-2025-04-20,interleaved-thinking-2025-05-14,redact-thinking-2026-02-12,context-management-2025-06-27,prompt-caching-scope-2026-01-05,advanced-tool-use-2025-11-20,effort-2025-11-24,extended-cache-ttl-2025-04-11",
			],
			["anthropic-dangerous-direct-browser-access", "true"],
			["anthropic-version", "2023-06-01"],
			["x-api-key", "entry-key"],
			["x-litellm-tags", "account:fleet"],
		],
		chat: [
			["accept", "text/event-stream"],
			["accept-encoding", "gzip, deflate, br, zstd"],
			["anthropic-beta", "interleaved-thinking-2025-05-14"],
			["anthropic-dangerous-direct-browser-access", "true"],
			["anthropic-version", "2023-06-01"],
			["authorization", "Bearer entry-key"],
			["connection", "keep-alive"],
			["content-type", "application/json"],
			["x-app", "cli"],
			["x-claude-code-session-id", "<uuid>"],
			["x-litellm-tags", "account:fleet"],
		],
		handed: [["X-Litellm-Tags", "account:fleet"]],
	},
	"vendor anthropic-messages, Authorization beside a key": {
		list: [
			[
				"anthropic-beta",
				"claude-code-20250219,oauth-2025-04-20,interleaved-thinking-2025-05-14,redact-thinking-2026-02-12,context-management-2025-06-27,prompt-caching-scope-2026-01-05,advanced-tool-use-2025-11-20,effort-2025-11-24,extended-cache-ttl-2025-04-11",
			],
			["anthropic-dangerous-direct-browser-access", "true"],
			["anthropic-version", "2023-06-01"],
			["authorization", "Bearer custom-hdr-val"],
			["x-api-key", "secret-api-key"],
		],
		chat: [
			["accept", "text/event-stream"],
			["accept-encoding", "gzip, deflate, br, zstd"],
			["anthropic-beta", "interleaved-thinking-2025-05-14"],
			["anthropic-dangerous-direct-browser-access", "true"],
			["anthropic-version", "2023-06-01"],
			["authorization", "Bearer custom-hdr-val"],
			["connection", "keep-alive"],
			["content-type", "application/json"],
			["x-app", "cli"],
			["x-claude-code-session-id", "<uuid>"],
		],
		handed: [["Authorization", "Bearer custom-hdr-val"]],
	},
	"vendor anthropic-messages, a rotated command tag": {
		list: [
			[
				"anthropic-beta",
				"claude-code-20250219,oauth-2025-04-20,interleaved-thinking-2025-05-14,redact-thinking-2026-02-12,context-management-2025-06-27,prompt-caching-scope-2026-01-05,advanced-tool-use-2025-11-20,effort-2025-11-24,extended-cache-ttl-2025-04-11",
			],
			["anthropic-dangerous-direct-browser-access", "true"],
			["anthropic-version", "2023-06-01"],
			["x-api-key", "entry-key"],
			["x-spend-tag", "token-v1"],
		],
		chat: [
			["accept", "text/event-stream"],
			["accept-encoding", "gzip, deflate, br, zstd"],
			["anthropic-beta", "interleaved-thinking-2025-05-14"],
			["anthropic-dangerous-direct-browser-access", "true"],
			["anthropic-version", "2023-06-01"],
			["authorization", "Bearer entry-key"],
			["connection", "keep-alive"],
			["content-type", "application/json"],
			["x-app", "cli"],
			["x-claude-code-session-id", "<uuid>"],
			["x-spend-tag", "token-v2"],
		],
		handed: [["X-Spend-Tag", "token-v2"]],
	},
	"vendor anthropic-messages, a colliding name": {
		list: [
			[
				"anthropic-beta",
				"context-1m-2025-08-07, claude-code-20250219,oauth-2025-04-20,interleaved-thinking-2025-05-14,redact-thinking-2026-02-12,context-management-2025-06-27,prompt-caching-scope-2026-01-05,advanced-tool-use-2025-11-20,effort-2025-11-24,extended-cache-ttl-2025-04-11",
			],
			["anthropic-dangerous-direct-browser-access", "true"],
			["anthropic-version", "2023-06-01"],
			["x-api-key", "entry-key"],
		],
		chat: [
			["accept", "text/event-stream"],
			["accept-encoding", "gzip, deflate, br, zstd"],
			["anthropic-beta", "interleaved-thinking-2025-05-14"],
			["anthropic-dangerous-direct-browser-access", "true"],
			["anthropic-version", "2023-06-01"],
			["authorization", "Bearer entry-key"],
			["connection", "keep-alive"],
			["content-type", "application/json"],
			["x-app", "cli"],
			["x-claude-code-session-id", "<uuid>"],
		],
		handed: [["Anthropic-Beta", "context-1m-2025-08-07"]],
	},
	"vendor anthropic-messages, no headers": {
		list: [
			[
				"anthropic-beta",
				"claude-code-20250219,oauth-2025-04-20,interleaved-thinking-2025-05-14,redact-thinking-2026-02-12,context-management-2025-06-27,prompt-caching-scope-2026-01-05,advanced-tool-use-2025-11-20,effort-2025-11-24,extended-cache-ttl-2025-04-11",
			],
			["anthropic-dangerous-direct-browser-access", "true"],
			["anthropic-version", "2023-06-01"],
			["x-api-key", "entry-key"],
		],
		chat: [
			["accept", "text/event-stream"],
			["accept-encoding", "gzip, deflate, br, zstd"],
			["anthropic-beta", "interleaved-thinking-2025-05-14"],
			["anthropic-dangerous-direct-browser-access", "true"],
			["anthropic-version", "2023-06-01"],
			["authorization", "Bearer entry-key"],
			["connection", "keep-alive"],
			["content-type", "application/json"],
			["x-app", "cli"],
			["x-claude-code-session-id", "<uuid>"],
		],
		handed: [],
	},
	"vendor google-generative-ai, a mixed-case tag": {
		list: [["x-goog-api-key", "entry-key"]],
		chat: [
			["accept", "text/event-stream"],
			["content-type", "application/json"],
			["x-goog-api-key", "entry-key"],
			["x-litellm-tags", "account:fleet"],
		],
		handed: [["X-Litellm-Tags", "account:fleet"]],
	},
	"vendor google-generative-ai, Authorization beside a key": {
		list: [["x-goog-api-key", "secret-api-key"]],
		chat: [
			["accept", "text/event-stream"],
			["authorization", "Bearer custom-hdr-val"],
			["content-type", "application/json"],
			["x-goog-api-key", "secret-api-key"],
		],
		handed: [["Authorization", "Bearer custom-hdr-val"]],
	},
	"vendor google-generative-ai, a rotated command tag": {
		list: [["x-goog-api-key", "entry-key"]],
		chat: [
			["accept", "text/event-stream"],
			["content-type", "application/json"],
			["x-goog-api-key", "entry-key"],
			["x-spend-tag", "token-v2"],
		],
		handed: [["X-Spend-Tag", "token-v2"]],
	},
	"vendor google-generative-ai, a colliding name": {
		list: [["x-goog-api-key", "entry-key"]],
		chat: [
			["accept", "text/event-stream"],
			["anthropic-beta", "context-1m-2025-08-07"],
			["content-type", "application/json"],
			["x-goog-api-key", "entry-key"],
		],
		handed: [["Anthropic-Beta", "context-1m-2025-08-07"]],
	},
	"vendor google-generative-ai, no headers": {
		list: [["x-goog-api-key", "entry-key"]],
		chat: [
			["accept", "text/event-stream"],
			["content-type", "application/json"],
			["x-goog-api-key", "entry-key"],
		],
		handed: [],
	},
	"discovery proxy, a mixed-case tag": {
		list: [
			["authorization", "Bearer entry-key"],
			["x-litellm-tags", "account:fleet"],
		],
		chat: [
			["accept", "text/event-stream"],
			["authorization", "Bearer entry-key"],
			["content-type", "application/json"],
			["x-litellm-tags", "account:fleet"],
		],
		handed: [["X-Litellm-Tags", "account:fleet"]],
	},
	"discovery proxy, Authorization beside a key": {
		list: [["authorization", "Bearer secret-api-key"]],
		chat: [
			["accept", "text/event-stream"],
			["authorization", "Bearer custom-hdr-val"],
			["content-type", "application/json"],
		],
		handed: [["Authorization", "Bearer custom-hdr-val"]],
	},
	"discovery proxy, a rotated command tag": {
		list: [
			["authorization", "Bearer entry-key"],
			["x-spend-tag", "token-v1"],
		],
		chat: [
			["accept", "text/event-stream"],
			["authorization", "Bearer entry-key"],
			["content-type", "application/json"],
			["x-spend-tag", "token-v2"],
		],
		handed: [["X-Spend-Tag", "token-v2"]],
	},
	"discovery proxy, a colliding name": {
		list: [
			["anthropic-beta", "context-1m-2025-08-07"],
			["authorization", "Bearer entry-key"],
		],
		chat: [
			["accept", "text/event-stream"],
			["anthropic-beta", "context-1m-2025-08-07"],
			["authorization", "Bearer entry-key"],
			["content-type", "application/json"],
		],
		handed: [["Anthropic-Beta", "context-1m-2025-08-07"]],
	},
	"discovery proxy, no headers": {
		list: [["authorization", "Bearer entry-key"]],
		chat: [
			["accept", "text/event-stream"],
			["authorization", "Bearer entry-key"],
			["content-type", "application/json"],
		],
		handed: [],
	},
	"built-in openai at a gateway, a mixed-case tag": {
		list: [
			["accept", "application/json"],
			["authorization", "Bearer entry-key"],
		],
		chat: [
			["accept", "text/event-stream"],
			["authorization", "Bearer entry-key"],
			["content-type", "application/json"],
			["session_id", "<uuid>"],
			["x-client-request-id", "<uuid>"],
			["x-litellm-tags", "account:fleet"],
		],
		handed: [["X-Litellm-Tags", "account:fleet"]],
	},
	"built-in openai at a gateway, Authorization beside a key": {
		list: [
			["accept", "application/json"],
			["authorization", "Bearer secret-api-key"],
		],
		chat: [
			["accept", "text/event-stream"],
			["authorization", "Bearer custom-hdr-val"],
			["content-type", "application/json"],
			["session_id", "<uuid>"],
			["x-client-request-id", "<uuid>"],
		],
		handed: [["Authorization", "Bearer custom-hdr-val"]],
	},
	"built-in openai at a gateway, a rotated command tag": {
		list: [
			["accept", "application/json"],
			["authorization", "Bearer entry-key"],
		],
		chat: [
			["accept", "text/event-stream"],
			["authorization", "Bearer entry-key"],
			["content-type", "application/json"],
			["session_id", "<uuid>"],
			["x-client-request-id", "<uuid>"],
			["x-spend-tag", "token-v2"],
		],
		handed: [["X-Spend-Tag", "token-v2"]],
	},
	"built-in openai at a gateway, a colliding name": {
		list: [
			["accept", "application/json"],
			["authorization", "Bearer entry-key"],
		],
		chat: [
			["accept", "text/event-stream"],
			["anthropic-beta", "context-1m-2025-08-07"],
			["authorization", "Bearer entry-key"],
			["content-type", "application/json"],
			["session_id", "<uuid>"],
			["x-client-request-id", "<uuid>"],
		],
		handed: [["Anthropic-Beta", "context-1m-2025-08-07"]],
	},
	"built-in openai at a gateway, no headers": {
		list: [
			["accept", "application/json"],
			["authorization", "Bearer entry-key"],
		],
		chat: [
			["accept", "text/event-stream"],
			["authorization", "Bearer entry-key"],
			["content-type", "application/json"],
			["session_id", "<uuid>"],
			["x-client-request-id", "<uuid>"],
		],
		handed: [],
	},
	"built-in anthropic at a gateway, a mixed-case tag": {
		list: [
			["accept", "application/json"],
			[
				"anthropic-beta",
				"claude-code-20250219,oauth-2025-04-20,interleaved-thinking-2025-05-14,redact-thinking-2026-02-12,context-management-2025-06-27,prompt-caching-scope-2026-01-05,advanced-tool-use-2025-11-20,effort-2025-11-24,extended-cache-ttl-2025-04-11",
			],
			["anthropic-dangerous-direct-browser-access", "true"],
			["anthropic-version", "2023-06-01"],
			["x-api-key", "entry-key"],
		],
		chat: [
			["accept", "text/event-stream"],
			["accept-encoding", "gzip, deflate, br, zstd"],
			["anthropic-beta", "interleaved-thinking-2025-05-14"],
			["anthropic-dangerous-direct-browser-access", "true"],
			["anthropic-version", "2023-06-01"],
			["authorization", "Bearer entry-key"],
			["connection", "keep-alive"],
			["content-type", "application/json"],
			["x-app", "cli"],
			["x-claude-code-session-id", "<uuid>"],
			["x-litellm-tags", "account:fleet"],
		],
		handed: [["X-Litellm-Tags", "account:fleet"]],
	},
	"built-in anthropic at a gateway, Authorization beside a key": {
		list: [
			["accept", "application/json"],
			[
				"anthropic-beta",
				"claude-code-20250219,oauth-2025-04-20,interleaved-thinking-2025-05-14,redact-thinking-2026-02-12,context-management-2025-06-27,prompt-caching-scope-2026-01-05,advanced-tool-use-2025-11-20,effort-2025-11-24,extended-cache-ttl-2025-04-11",
			],
			["anthropic-dangerous-direct-browser-access", "true"],
			["anthropic-version", "2023-06-01"],
			["x-api-key", "secret-api-key"],
		],
		chat: [
			["accept", "text/event-stream"],
			["accept-encoding", "gzip, deflate, br, zstd"],
			["anthropic-beta", "interleaved-thinking-2025-05-14"],
			["anthropic-dangerous-direct-browser-access", "true"],
			["anthropic-version", "2023-06-01"],
			["authorization", "Bearer custom-hdr-val"],
			["connection", "keep-alive"],
			["content-type", "application/json"],
			["x-app", "cli"],
			["x-claude-code-session-id", "<uuid>"],
		],
		handed: [["Authorization", "Bearer custom-hdr-val"]],
	},
	"built-in anthropic at a gateway, a rotated command tag": {
		list: [
			["accept", "application/json"],
			[
				"anthropic-beta",
				"claude-code-20250219,oauth-2025-04-20,interleaved-thinking-2025-05-14,redact-thinking-2026-02-12,context-management-2025-06-27,prompt-caching-scope-2026-01-05,advanced-tool-use-2025-11-20,effort-2025-11-24,extended-cache-ttl-2025-04-11",
			],
			["anthropic-dangerous-direct-browser-access", "true"],
			["anthropic-version", "2023-06-01"],
			["x-api-key", "entry-key"],
		],
		chat: [
			["accept", "text/event-stream"],
			["accept-encoding", "gzip, deflate, br, zstd"],
			["anthropic-beta", "interleaved-thinking-2025-05-14"],
			["anthropic-dangerous-direct-browser-access", "true"],
			["anthropic-version", "2023-06-01"],
			["authorization", "Bearer entry-key"],
			["connection", "keep-alive"],
			["content-type", "application/json"],
			["x-app", "cli"],
			["x-claude-code-session-id", "<uuid>"],
			["x-spend-tag", "token-v2"],
		],
		handed: [["X-Spend-Tag", "token-v2"]],
	},
	"built-in anthropic at a gateway, a colliding name": {
		list: [
			["accept", "application/json"],
			[
				"anthropic-beta",
				"claude-code-20250219,oauth-2025-04-20,interleaved-thinking-2025-05-14,redact-thinking-2026-02-12,context-management-2025-06-27,prompt-caching-scope-2026-01-05,advanced-tool-use-2025-11-20,effort-2025-11-24,extended-cache-ttl-2025-04-11",
			],
			["anthropic-dangerous-direct-browser-access", "true"],
			["anthropic-version", "2023-06-01"],
			["x-api-key", "entry-key"],
		],
		chat: [
			["accept", "text/event-stream"],
			["accept-encoding", "gzip, deflate, br, zstd"],
			["anthropic-beta", "interleaved-thinking-2025-05-14"],
			["anthropic-dangerous-direct-browser-access", "true"],
			["anthropic-version", "2023-06-01"],
			["authorization", "Bearer entry-key"],
			["connection", "keep-alive"],
			["content-type", "application/json"],
			["x-app", "cli"],
			["x-claude-code-session-id", "<uuid>"],
		],
		handed: [["Anthropic-Beta", "context-1m-2025-08-07"]],
	},
	"built-in anthropic at a gateway, no headers": {
		list: [
			["accept", "application/json"],
			[
				"anthropic-beta",
				"claude-code-20250219,oauth-2025-04-20,interleaved-thinking-2025-05-14,redact-thinking-2026-02-12,context-management-2025-06-27,prompt-caching-scope-2026-01-05,advanced-tool-use-2025-11-20,effort-2025-11-24,extended-cache-ttl-2025-04-11",
			],
			["anthropic-dangerous-direct-browser-access", "true"],
			["anthropic-version", "2023-06-01"],
			["x-api-key", "entry-key"],
		],
		chat: [
			["accept", "text/event-stream"],
			["accept-encoding", "gzip, deflate, br, zstd"],
			["anthropic-beta", "interleaved-thinking-2025-05-14"],
			["anthropic-dangerous-direct-browser-access", "true"],
			["anthropic-version", "2023-06-01"],
			["authorization", "Bearer entry-key"],
			["connection", "keep-alive"],
			["content-type", "application/json"],
			["x-app", "cli"],
			["x-claude-code-session-id", "<uuid>"],
		],
		handed: [],
	},
};

describe("a configured entry's list and chat requests carry the headers the base sends", () => {
	let tempDir: string;
	let modelsJsonPath: string;
	let authStorage: AuthStorage;
	let saved: [string, string | undefined][];

	beforeEach(async () => {
		resetSettingsForTest();
		saved = ENV.map(name => [name, Bun.env[name]]);
		for (const name of ENV) delete Bun.env[name];
		tempDir = path.join(os.tmpdir(), `chat-headers-differential-${Snowflake.next()}`);
		fs.mkdirSync(tempDir, { recursive: true });
		fs.writeFileSync(path.join(tempDir, "tag.txt"), "token-v1");
		modelsJsonPath = path.join(tempDir, "models.json");
		authStorage = await AuthStorage.create(":memory:", { configValueResolver: resolveConfigValue });
	});

	afterEach(() => {
		resetSettingsForTest();
		for (const [name, value] of saved) {
			if (value === undefined) delete Bun.env[name];
			else Bun.env[name] = value;
		}
		authStorage.close();
		if (tempDir && fs.existsSync(tempDir)) removeSyncWithRetries(tempDir);
	});

	/** A per-request id (a session or request UUID) differs on every request, at either revision. */
	const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
	const sortedEntries = (headers: Headers): [string, string][] =>
		[...headers.entries()]
			.filter(([name]) => !RUNTIME_HEADER.test(name))
			.map(([name, value]): [string, string] => [name, UUID.test(value) ? "<uuid>" : value])
			.sort(([a], [b]) => (a < b ? -1 : 1));

	async function observe(transport: Transport, config: HeaderConfig): Promise<Observed> {
		const headers = config.headers(tempDir);
		const entry = {
			...transport.entry,
			...(config.key ? { [KEY_FIELD]: config.key } : {}),
			...(headers ? { headers } : {}),
		};
		fs.writeFileSync(modelsJsonPath, JSON.stringify({ providers: { [transport.provider]: entry } }));
		const lists: Headers[] = [];
		const chats: Headers[] = [];
		const fetch: FetchImpl = async (input, init) => {
			const url = input instanceof Request ? input.url : String(input);
			const sent = new Headers(input instanceof Request ? input.headers : init?.headers);
			if (url === CATALOG) return Response.json({});
			if (!url.startsWith(GW)) return new Response("", { status: 404 });
			const method = (input instanceof Request ? input.method : init?.method) ?? "GET";
			if (method === "GET" && url.includes("/models")) {
				lists.push(sent);
				return Response.json({
					data: [{ id: transport.modelId, type: "model" }],
					models: [{ name: `models/${transport.modelId}`, supportedGenerationMethods: ["generateContent"] }],
				});
			}
			chats.push(sent);
			return Response.json({ error: { type: "invalid_request_error", message: "recorded" } }, { status: 400 });
		};
		const registry = new ModelRegistry(authStorage, modelsJsonPath, { fetch });
		await registry.refreshProvider(transport.provider, "online");
		config.between?.(tempDir, registry, transport.provider);
		const model = registry.find(transport.provider, transport.modelId);
		if (!model) throw new Error(`no row ${transport.provider}/${transport.modelId}`);
		const apiKey = await registry.getApiKey(model);
		const handed = Object.entries({ ...model.headers, ...(await model.resolveHeaders?.()) });
		const stream = streamSimple(
			model,
			{ messages: [{ role: "user", content: "hi", timestamp: 0 }] },
			{ apiKey: typeof apiKey === "string" ? apiKey : undefined, fetch },
		);
		for await (const _event of stream) {
			// Drain: the gateway refuses the request, which ends the stream.
		}
		if (lists.length === 0) throw new Error("no list request");
		if (chats.length === 0) throw new Error("no chat request");
		return { list: sortedEntries(lists[0]), chat: sortedEntries(chats[0]), handed };
	}

	for (const [transportName, transport] of Object.entries(TRANSPORTS)) {
		for (const [configName, config] of Object.entries(CONFIGS)) {
			const name = `${transportName}, ${configName}`;
			test(name, async () => {
				expect(await observe(transport, config)).toEqual(FROZEN[name]);
			});
		}
	}
});

const MATRIX_ENV = ["ANTHROPIC_API_KEY", "OPENAI_API_KEY"];
/** Recorded from the base's run of these matrices. */
const FROZEN_MATRICES: Record<string, unknown> = {
	"refresh errors: built-in anthropic at a gateway, a command whose output has a line break": {
		refresh: "resolved",
		restart: "constructed",
		healthyListed: 1,
		healthyOffered: ["gpt-healthy-4172@https://healthy.example"],
		badListed: "n/a",
		badStatus: "n/a",
	},
	"refresh errors: built-in anthropic at a gateway, a header name with a space": {
		refresh: "resolved",
		restart: "constructed",
		healthyListed: 1,
		healthyOffered: ["gpt-healthy-4172@https://healthy.example"],
		badListed: "n/a",
		badStatus: "n/a",
	},
	"refresh errors: vendor anthropic-messages entry, a command whose output has a line break": {
		refresh: "resolved",
		restart: "constructed",
		healthyListed: 1,
		healthyOffered: ["gpt-healthy-4172@https://healthy.example"],
		badListed: 0,
		badStatus: "unavailable",
	},
	"refresh errors: vendor anthropic-messages entry, a header name with a space": {
		refresh: "resolved",
		restart: "constructed",
		healthyListed: 1,
		healthyOffered: ["gpt-healthy-4172@https://healthy.example"],
		badListed: 0,
		badStatus: "unavailable",
	},
	"refresh errors: discovery proxy entry, a command whose output has a line break": {
		refresh: "resolved",
		restart: "constructed",
		healthyListed: 1,
		healthyOffered: ["gpt-healthy-4172@https://healthy.example"],
		badListed: 0,
		badStatus: "unavailable",
	},
	"refresh errors: discovery proxy entry, a header name with a space": {
		refresh: "resolved",
		restart: "constructed",
		healthyListed: 1,
		healthyOffered: ["gpt-healthy-4172@https://healthy.example"],
		badListed: 0,
		badStatus: "unavailable",
	},
	"restart: an OAuth login, no models.yml key": {
		before: {
			sent: ["ext-login"],
			offered: ["claude-diff-4172@https://ext.example"],
			chatKey: "ext-login",
		},
		after: {
			sent: ["ext-login"],
			offered: ["claude-diff-4172@https://ext.example"],
			chatKey: "ext-login",
		},
	},
	"restart: a /login key, no models.yml key": {
		before: {
			sent: ["ext-login"],
			offered: ["claude-diff-4172@https://ext.example"],
			chatKey: "ext-login",
		},
		after: {
			sent: ["ext-login"],
			offered: ["claude-diff-4172@https://ext.example"],
			chatKey: "ext-login",
		},
	},
	"replacement: a first source with no key, then an OAuth login": {
		sent: ["ext-login"],
		offered: ["claude-diff-4172@https://ext.example"],
		chatKey: "ext-login",
	},
	"replacement: a first source with no key, then a /login key": {
		sent: ["ext-login"],
		offered: ["claude-diff-4172@https://ext.example"],
		chatKey: "ext-login",
	},
	"replacement: a first source with its own key, then an OAuth login": {
		sent: ["ext-login"],
		offered: ["claude-diff-4172@https://ext.example"],
		chatKey: "ext-login",
	},
	"replacement: a first source with its own key, then a /login key": {
		sent: ["ext-login"],
		offered: ["claude-diff-4172@https://ext.example"],
		chatKey: "ext-login",
	},
};

describe("a registry's other paths behave as the base's", () => {
	let tempDir: string;
	let saved: [string, string | undefined][];

	beforeEach(() => {
		resetSettingsForTest();
		saved = MATRIX_ENV.map(name => [name, Bun.env[name]]);
		for (const name of MATRIX_ENV) delete Bun.env[name];
		tempDir = path.join(os.tmpdir(), `registry-differential-${Snowflake.next()}`);
		fs.mkdirSync(tempDir, { recursive: true });
	});

	afterEach(() => {
		resetSettingsForTest();
		for (const [name, value] of saved) {
			if (value === undefined) delete Bun.env[name];
			else Bun.env[name] = value;
		}
		if (tempDir && fs.existsSync(tempDir)) removeSyncWithRetries(tempDir);
	});

	/**
	 * A gateway that lists `id` at every origin and records each list request's origin, key and
	 * header names. Like Fetch, it refuses a request whose headers no request can carry (`Headers`
	 * throws a `TypeError`), so such a request never reaches it.
	 */
	function gateway(id: string) {
		const lists: { origin: string; key: string | null; names: string[] }[] = [];
		const fetch: FetchImpl = async (input, init) => {
			const url = input instanceof Request ? input.url : String(input);
			if (url === CATALOG) return Response.json({});
			const headers = new Headers(input instanceof Request ? input.headers : init?.headers);
			if (url.includes("/models")) {
				lists.push({
					origin: new URL(url).origin,
					key: headers.get("x-api-key") ?? headers.get("authorization")?.replace(/^Bearer /, "") ?? null,
					names: [...headers.keys()].sort(),
				});
				return Response.json({ data: [{ id, type: "model" }] });
			}
			return new Response("", { status: 404 });
		};
		return { fetch, lists };
	}
	const offeredAt = (registry: ModelRegistry, provider: string) =>
		registry
			.getAvailable()
			.filter(model => model.provider === provider && model.id.endsWith("-4172"))
			.map(model => `${model.id}@${new URL(model.baseUrl).origin}`)
			.sort();
	const outcome = async (run: () => Promise<unknown>): Promise<string> =>
		run().then(
			() => "resolved",
			(error: unknown) => `rejected: ${error instanceof Error ? error.constructor.name : typeof error}`,
		);
	const record = (name: string, observed: unknown) => expect(observed).toEqual(FROZEN_MATRICES[name]);

	// 1. Refresh errors stay with their provider: a header no request can carry, on one provider.
	const BAD_HEADERS: Record<string, (dir: string) => Record<string, string>> = {
		"a command whose output has a line break": dir => {
			fs.writeFileSync(path.join(dir, "tag.sh"), 'printf "first\\nsecond"\n');
			return { "x-tag": `!sh ${path.join(dir, "tag.sh")}` };
		},
		"a header name with a space": () => ({ "x bad": "tag" }),
	};
	const BAD_PLACES: Record<string, { provider: string; entry: Record<string, unknown> }> = {
		"built-in anthropic at a gateway": {
			provider: "anthropic",
			entry: { baseUrl: "https://gw.example/v1", [KEY_FIELD]: "bad-key" },
		},
		"vendor anthropic-messages entry": {
			provider: "team-claude",
			entry: { api: "anthropic-messages", baseUrl: "https://gw.example/team", [KEY_FIELD]: "bad-key" },
		},
		"discovery proxy entry": {
			provider: "team-proxy",
			entry: {
				api: "openai-completions",
				baseUrl: "https://gw.example/proxy",
				[KEY_FIELD]: "bad-key",
				discovery: { type: "proxy" },
			},
		},
	};
	for (const [placeName, place] of Object.entries(BAD_PLACES)) {
		for (const [headerName, headers] of Object.entries(BAD_HEADERS)) {
			const name = `refresh errors: ${placeName}, ${headerName}`;
			test(name, async () => {
				const modelsJsonPath = path.join(tempDir, "models.json");
				fs.writeFileSync(
					modelsJsonPath,
					JSON.stringify({
						providers: {
							[place.provider]: { ...place.entry, headers: headers(tempDir) },
							openai: { baseUrl: "https://healthy.example/v1", [KEY_FIELD]: "healthy-key" },
						},
					}),
				);
				const auth = await AuthStorage.create(":memory:", { configValueResolver: resolveConfigValue });
				try {
					const net = gateway("gpt-healthy-4172");
					const first = new ModelRegistry(auth, modelsJsonPath, { fetch: net.fetch });
					const refresh = await outcome(() => first.refresh("online"));
					// A restart reads what the first process cached, with the command's output cached too.
					let restart = "constructed";
					try {
						new ModelRegistry(auth, modelsJsonPath, { fetch: net.fetch }).getAll();
					} catch (error) {
						restart = `threw: ${error instanceof Error ? error.constructor.name : typeof error}`;
					}
					const configured = place.provider !== "anthropic";
					record(name, {
						refresh,
						restart,
						healthyListed: net.lists.filter(list => list.origin === "https://healthy.example").length,
						healthyOffered: offeredAt(first, "openai"),
						// The bad provider's own outcome, for a configured entry, whose list carries its headers.
						// A built-in's list carries no configured header, so its own outcome is not recorded.
						badListed: configured ? net.lists.filter(list => list.origin === "https://gw.example").length : "n/a",
						badStatus: configured ? (first.getProviderDiscoveryState(place.provider)?.status ?? null) : "n/a",
					});
				} finally {
					auth.close();
				}
			});
		}
	}

	// 2. An extension's login after a restart: the login is stored, the extension registers again.
	const oauth = {
		name: "Matrix OAuth",
		login: async () => ({ access: "unused", refresh: "r", expires: Date.now() + 3_600_000 }),
		refreshToken: async (credentials: { access: string }) => credentials,
		getApiKey: (credentials: { access: string }) => credentials.access,
	};
	const register = (registry: ModelRegistry, source: string, config: Record<string, unknown>) =>
		registry.registerProvider("anthropic", config as Parameters<ModelRegistry["registerProvider"]>[1], source);
	const LOGINS: Record<string, Record<string, unknown>> = {
		"an OAuth login": {
			type: "oauth",
			access: "ext-login",
			refresh: "r",
			expires: Date.now() + 3_600_000,
			accountId: "acct",
		},
		"a /login key": { type: "api_key", key: "ext-login", source: "login" },
	};
	const CONFIGS: Record<string, Record<string, unknown>> = {
		"no models.yml key": { baseUrl: "https://gw.example/v1" },
	};
	for (const [loginName, login] of Object.entries(LOGINS)) {
		for (const [configName, config] of Object.entries(CONFIGS)) {
			const name = `restart: ${loginName}, ${configName}`;
			test(name, async () => {
				const modelsJsonPath = path.join(tempDir, "models.json");
				fs.writeFileSync(modelsJsonPath, JSON.stringify({ providers: { anthropic: config } }));
				const dbPath = path.join(tempDir, "agent.db");
				const observe = async (registry: ModelRegistry, net: ReturnType<typeof gateway>) => {
					await registry.refreshProvider("anthropic", "online");
					const model = registry.find("anthropic", "claude-diff-4172");
					return {
						sent: net.lists.filter(list => list.origin === "https://ext.example").map(list => list.key),
						offered: offeredAt(registry, "anthropic"),
						chatKey: model ? ((await registry.getApiKey(model)) ?? null) : "no row",
					};
				};
				const firstAuth = await AuthStorage.create(dbPath, { configValueResolver: resolveConfigValue });
				const firstNet = gateway("claude-diff-4172");
				const first = new ModelRegistry(firstAuth, modelsJsonPath, { fetch: firstNet.fetch });
				register(first, "ext://matrix", { baseUrl: "https://ext.example/v1", oauth });
				await firstAuth.credentials.upsert("anthropic", login as never);
				const before = await observe(first, firstNet);
				first.clearSourceRegistrations("ext://matrix");
				firstAuth.close();
				const auth = await AuthStorage.create(dbPath, { configValueResolver: resolveConfigValue });
				try {
					await auth.credentials.reload();
					const net = gateway("claude-diff-4172");
					const registry = new ModelRegistry(auth, modelsJsonPath, { fetch: net.fetch });
					register(registry, "ext://matrix", { baseUrl: "https://ext.example/v1", oauth });
					const after = await observe(registry, net);
					registry.clearSourceRegistrations("ext://matrix");
					record(name, { before, after });
				} finally {
					auth.close();
				}
			});
		}
	}

	// 3. One extension replaces another, and a login is stored after the replacement.
	const FIRST_SOURCES: Record<string, Record<string, unknown>> = {
		"a first source with no key": { baseUrl: "https://first.example/v1" },
		"a first source with its own key": { baseUrl: "https://first.example/v1", [KEY_FIELD]: "first-key" },
	};
	for (const [firstName, firstConfig] of Object.entries(FIRST_SOURCES)) {
		for (const [loginName, login] of Object.entries(LOGINS)) {
			const name = `replacement: ${firstName}, then ${loginName}`;
			test(name, async () => {
				const modelsJsonPath = path.join(tempDir, "models.json");
				fs.writeFileSync(
					modelsJsonPath,
					JSON.stringify({ providers: { anthropic: { baseUrl: "https://gw.example/v1" } } }),
				);
				const auth = await AuthStorage.create(":memory:", { configValueResolver: resolveConfigValue });
				try {
					const net = gateway("claude-diff-4172");
					const registry = new ModelRegistry(auth, modelsJsonPath, { fetch: net.fetch });
					register(registry, "ext://first", firstConfig);
					register(registry, "ext://second", { baseUrl: "https://ext.example/v1", oauth });
					await auth.credentials.upsert("anthropic", login as never);
					await registry.refreshProvider("anthropic", "online");
					const model = registry.find("anthropic", "claude-diff-4172");
					const observed = {
						sent: net.lists.filter(list => list.origin === "https://ext.example").map(list => list.key),
						offered: offeredAt(registry, "anthropic"),
						chatKey: model ? ((await registry.getApiKey(model)) ?? null) : "no row",
					};
					registry.clearSourceRegistrations(["ext://first", "ext://second"]);
					record(name, observed);
				} finally {
					auth.close();
				}
			});
		}
	}
});

/** Recorded from the base's run of these paths: the offered ids, sorted, and what else each path names. */
const FROZEN_GATEWAY: Record<string, unknown> = {
	"aggregator together at a gateway lists new <org>/<model> ids": {
		offered: ["Qwen/Qwen9-235B", "meta-llama/Llama-3.3-70B-Instruct-Turbo", "meta-llama/Llama-9-70B-Instruct-Turbo"],
		afterRestart: [
			"Qwen/Qwen9-235B",
			"meta-llama/Llama-3.3-70B-Instruct-Turbo",
			"meta-llama/Llama-9-70B-Instruct-Turbo",
		],
	},
	"aggregator groq at a gateway lists new <org>/<model> ids": {
		offered: [
			"llama-3.3-70b-versatile",
			"meta-llama/llama-4-scout-17b-16e-instruct",
			"meta-llama/llama-9-scout",
			"openai/gpt-oss-120b",
			"openai/gpt-oss-999b",
		],
		afterRestart: [
			"llama-3.3-70b-versatile",
			"meta-llama/llama-4-scout-17b-16e-instruct",
			"meta-llama/llama-9-scout",
			"openai/gpt-oss-120b",
			"openai/gpt-oss-999b",
		],
	},
	"extension static model at the gateway's address": { offered: ["claude-review-extension", "claude-review-listed"] },
	"native Gemini list at a gateway with a MedLM row": {
		offered: ["gemini-review-listed", "medlm-large"],
		afterRestart: ["gemini-review-listed", "medlm-large"],
	},
	"configured Gemini entry answered with OpenAI's empty list": { status: "empty", error: null, offered: [] },
	"declared OpenAI id the gateway lists outside the Responses names": {
		offered: ["codex-zz-1", "gpt-6.1-sol"],
		exact: "Codex ZZ 1",
	},
};

describe("a provider at a gateway offers what the base offers on these paths", () => {
	let tempDir: string;
	let modelsJsonPath: string;
	let authStorage: AuthStorage;
	let saved: [string, string | undefined][];
	const GATEWAY_ENV = [
		"ANTHROPIC_API_KEY",
		"OPENAI_API_KEY",
		"GEMINI_API_KEY",
		"GOOGLE_API_KEY",
		"TOGETHER_API_KEY",
		"GROQ_API_KEY",
	];
	const ORIGIN = "https://gw.example";

	beforeEach(async () => {
		resetSettingsForTest();
		saved = GATEWAY_ENV.map(name => [name, Bun.env[name]]);
		for (const name of GATEWAY_ENV) delete Bun.env[name];
		tempDir = path.join(os.tmpdir(), `registry-differential-gateway-${Snowflake.next()}`);
		fs.mkdirSync(tempDir, { recursive: true });
		modelsJsonPath = path.join(tempDir, "models.json");
		authStorage = await AuthStorage.create(path.join(tempDir, "agent.db"), {
			configValueResolver: resolveConfigValue,
		});
	});

	afterEach(() => {
		resetSettingsForTest();
		for (const [name, value] of saved) {
			if (value === undefined) delete Bun.env[name];
			else Bun.env[name] = value;
		}
		authStorage.close();
		if (tempDir && fs.existsSync(tempDir)) removeSyncWithRetries(tempDir);
	});

	const write = (providers: Record<string, unknown>) =>
		fs.writeFileSync(modelsJsonPath, JSON.stringify({ providers }));
	/** A gateway whose every list request at {@link ORIGIN} gets `body`. */
	const gateway = (body: unknown) => {
		const fetch: FetchImpl = async input => {
			const url = input instanceof Request ? input.url : String(input);
			if (url === CATALOG) return Response.json({});
			if (url.startsWith(ORIGIN) && new URL(url).pathname.endsWith("/models")) return Response.json(body);
			return new Response("", { status: 404 });
		};
		return fetch;
	};
	const openAIList = (ids: string[]) => ({
		object: "list",
		data: ids.map(id => ({ id, object: "model", owned_by: "x" })),
	});
	const offeredIds = (registry: ModelRegistry, provider: string) =>
		registry
			.getAvailableForProviders(new Set([provider]), "all")
			.map(model => model.id)
			.sort();
	const restart = () =>
		new ModelRegistry(authStorage, modelsJsonPath, {
			fetch: async () => new Response("", { status: 503 }),
		});
	const record = (name: string, observed: unknown) => expect(observed).toEqual(FROZEN_GATEWAY[name]);

	// 1. An aggregator built-in keeps the base's rule: a listed `<org>/<model>` id its catalog lacks is offered.
	const AGGREGATORS: Record<string, { baseUrl: string; ids: string[] }> = {
		together: {
			baseUrl: `${ORIGIN}/v1`,
			ids: ["meta-llama/Llama-3.3-70B-Instruct-Turbo", "meta-llama/Llama-9-70B-Instruct-Turbo", "Qwen/Qwen9-235B"],
		},
		groq: {
			baseUrl: `${ORIGIN}/openai/v1`,
			ids: [
				"llama-3.3-70b-versatile",
				"meta-llama/llama-4-scout-17b-16e-instruct",
				"meta-llama/llama-9-scout",
				"openai/gpt-oss-120b",
				"openai/gpt-oss-999b",
			],
		},
	};
	for (const [provider, { baseUrl, ids }] of Object.entries(AGGREGATORS)) {
		const name = `aggregator ${provider} at a gateway lists new <org>/<model> ids`;
		test(name, async () => {
			write({ [provider]: { baseUrl, [KEY_FIELD]: "gw-key" } });
			const registry = new ModelRegistry(authStorage, modelsJsonPath, { fetch: gateway(openAIList(ids)) });
			await registry.refreshProvider(provider, "online");
			record(name, { offered: offeredIds(registry, provider), afterRestart: offeredIds(restart(), provider) });
		});
	}

	// 2. An extension's static model at the gateway's address is offered beside the listed ones.
	test("extension static model at the gateway's address", async () => {
		write({ anthropic: { baseUrl: ORIGIN, [KEY_FIELD]: "gw-key" } });
		const registry = new ModelRegistry(authStorage, modelsJsonPath, {
			fetch: gateway({
				data: [{ type: "model", id: "claude-review-listed", display_name: "Listed" }],
				has_more: false,
			}),
		});
		registry.registerProvider(
			"anthropic",
			{
				baseUrl: ORIGIN,
				[KEY_FIELD]: "gw-key",
				api: "anthropic-messages",
				models: [
					{
						id: "claude-review-extension",
						name: "Claude Review Extension",
						reasoning: false,
						input: ["text"],
						cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
						contextWindow: 200000,
						maxTokens: 8192,
					},
				],
			} as Parameters<ModelRegistry["registerProvider"]>[1],
			"ext://review",
		);
		await registry.refreshProvider("anthropic", "online");
		const offered = offeredIds(registry, "anthropic");
		registry.clearSourceRegistrations("ext://review");
		record("extension static model at the gateway's address", { offered });
	});

	// 3. A native Gemini list at a gateway that advertises `generateContent` for MedLM offers it.
	test("native Gemini list at a gateway with a MedLM row", async () => {
		write({ google: { baseUrl: `${ORIGIN}/v1beta`, [KEY_FIELD]: "gw-key" } });
		const row = (id: string) => ({
			name: `models/${id}`,
			displayName: id,
			supportedGenerationMethods: ["generateContent"],
			inputTokenLimit: 1_000_000,
			outputTokenLimit: 65_536,
		});
		const registry = new ModelRegistry(authStorage, modelsJsonPath, {
			fetch: gateway({ models: [row("medlm-large"), row("gemini-review-listed")] }),
		});
		await registry.refreshProvider("google", "online");
		record("native Gemini list at a gateway with a MedLM row", {
			offered: offeredIds(registry, "google"),
			afterRestart: offeredIds(restart(), "google"),
		});
	});

	// 4. A configured Gemini entry whose endpoint answers OpenAI's empty list.
	test("configured Gemini entry answered with OpenAI's empty list", async () => {
		write({ "team-gem": { api: "google-generative-ai", baseUrl: `${ORIGIN}/v1beta`, [KEY_FIELD]: "gw-key" } });
		const registry = new ModelRegistry(authStorage, modelsJsonPath, { fetch: gateway({ data: [] }) });
		await registry.refreshProvider("team-gem", "online");
		const state = registry.getProviderDiscoveryState("team-gem");
		record("configured Gemini entry answered with OpenAI's empty list", {
			status: state?.status ?? null,
			error: state?.error ?? null,
			offered: offeredIds(registry, "team-gem"),
		});
	});

	// 5. A models.yml declaration of an id the gateway lists, which the Responses names leave out. The
	// offer is read for the listed and declared ids only: what the base offers beside them from its
	// catalog is not this path's.
	test("declared OpenAI id the gateway lists outside the Responses names", async () => {
		write({
			openai: {
				baseUrl: `${ORIGIN}/v1`,
				[KEY_FIELD]: "gw-key",
				models: [{ id: "codex-zz-1", api: "openai-responses", name: "Codex ZZ 1" }],
			},
		});
		const registry = new ModelRegistry(authStorage, modelsJsonPath, {
			fetch: gateway(openAIList(["gpt-6.1-sol", "codex-zz-1", "openai/codex-zz-1"])),
		});
		await registry.refreshProvider("openai", "online");
		record("declared OpenAI id the gateway lists outside the Responses names", {
			offered: offeredIds(registry, "openai").filter(id => id === "codex-zz-1" || id === "gpt-6.1-sol"),
			exact: registry.find("openai", "codex-zz-1")?.name ?? null,
		});
	});
});

/**
 * Every provider that is not built-in `anthropic`, `openai` or `google` at a gateway, and those
 * three at their own endpoints, keep the base's behaviour exactly. Each case's expected value is
 * what the base's own run gave.
 *
 * The paths are the ones an earlier, broader version of this change, or a review of this one,
 * found changed: an aggregator or a local server at a proxy whose list is empty, whose first list
 * fails, or whose models.yml declares a model the endpoint does not list; a cache an earlier build
 * wrote, read after an upgrade while the endpoint answers HTTP 503, for a native built-in and for a
 * configured entry; `chat-latest` and the realtime `gpt-live` family at OpenAI's own endpoint; a
 * provider an extension registers; built-in google at a relay that serves Gemini's native list;
 * a running session's switch into a session saved on a model only a gateway lists; and anthropic
 * at a gateway address whose Foundry mode sends the list request to Anthropic's own endpoint.
 */
const FROZEN_OTHER: Record<string, unknown> = {
	"together at a proxy lists the ids the endpoint gives": {
		asked: ["/v1/models"],
		listedOffered: ["meta-llama/Llama-9-70B-Instruct-Turbo", "Qwen/Qwen9-235B"],
		offeredCount: 2,
	},
	"together at a proxy whose list is empty, then a restart during a 503": { inProcess: 0, atStart: 42, after503: 42 },
	"together at a proxy whose first list fails": { inProcess: 42, restartOffered: 42, restartAsked: 0 },
	"together at a proxy with a models.yml declaration the endpoint does not list": {
		declaredOffered: true,
		listedOffered: ["meta-llama/Llama-9-70B-Instruct-Turbo", "Qwen/Qwen9-235B"],
		exact: true,
	},
	"groq at a proxy lists the ids the endpoint gives": {
		asked: ["/openai/v1/models"],
		listedOffered: ["meta-llama/llama-9-scout", "openai/gpt-oss-999b"],
		offeredCount: 2,
	},
	"groq at a proxy whose list is empty, then a restart during a 503": { inProcess: 0, atStart: 20, after503: 20 },
	"groq at a proxy whose first list fails": { inProcess: 20, restartOffered: 20, restartAsked: 0 },
	"groq at a proxy with a models.yml declaration the endpoint does not list": {
		declaredOffered: true,
		listedOffered: ["meta-llama/llama-9-scout", "openai/gpt-oss-999b"],
		exact: true,
	},
	"nvidia at a proxy lists the ids the endpoint gives": {
		asked: ["/v1/models"],
		listedOffered: ["meta/llama-9-nemotron-zz"],
		offeredCount: 1,
	},
	"nvidia at a proxy whose list is empty, then a restart during a 503": { inProcess: 0, atStart: 174, after503: 174 },
	"nvidia at a proxy whose first list fails": { inProcess: 174, restartOffered: 174, restartAsked: 0 },
	"nvidia at a proxy with a models.yml declaration the endpoint does not list": {
		declaredOffered: true,
		listedOffered: ["meta/llama-9-nemotron-zz"],
		exact: true,
	},
	"kilo at a proxy lists the ids the endpoint gives": {
		asked: ["/api/v1/models"],
		listedOffered: ["anthropic/claude-zz-kilo"],
		offeredCount: 1,
	},
	"kilo at a proxy whose list is empty, then a restart during a 503": { inProcess: 0, atStart: 629, after503: 629 },
	"kilo at a proxy whose first list fails": { inProcess: 629, restartOffered: 629, restartAsked: 0 },
	"kilo at a proxy with a models.yml declaration the endpoint does not list": {
		declaredOffered: true,
		listedOffered: ["anthropic/claude-zz-kilo"],
		exact: true,
	},
	"zenmux at a proxy lists the ids the endpoint gives": {
		asked: ["/api/v1/models"],
		listedOffered: ["openai/gpt-zz-zenmux"],
		offeredCount: 1,
	},
	"zenmux at a proxy whose list is empty, then a restart during a 503": { inProcess: 0, atStart: 296, after503: 296 },
	"zenmux at a proxy whose first list fails": { inProcess: 296, restartOffered: 296, restartAsked: 0 },
	"zenmux at a proxy with a models.yml declaration the endpoint does not list": {
		declaredOffered: true,
		listedOffered: ["openai/gpt-zz-zenmux"],
		exact: true,
	},
	"huggingface at a proxy lists the ids the endpoint gives": {
		asked: ["/v1/models"],
		listedOffered: ["meta-llama/Llama-9-zz-hf"],
		offeredCount: 1,
	},
	"huggingface at a proxy whose list is empty, then a restart during a 503": {
		inProcess: 0,
		atStart: 81,
		after503: 81,
	},
	"huggingface at a proxy whose first list fails": { inProcess: 81, restartOffered: 81, restartAsked: 0 },
	"huggingface at a proxy with a models.yml declaration the endpoint does not list": {
		declaredOffered: true,
		listedOffered: ["meta-llama/Llama-9-zz-hf"],
		exact: true,
	},
	"nanogpt at a proxy lists the ids the endpoint gives": {
		asked: ["/v1/models"],
		listedOffered: ["zz-org/nano-9"],
		offeredCount: 1,
	},
	"nanogpt at a proxy whose list is empty, then a restart during a 503": {
		inProcess: 0,
		atStart: 1179,
		after503: 1179,
	},
	"nanogpt at a proxy whose first list fails": { inProcess: 1179, restartOffered: 1179, restartAsked: 0 },
	"nanogpt at a proxy with a models.yml declaration the endpoint does not list": {
		declaredOffered: true,
		listedOffered: ["zz-org/nano-9"],
		exact: true,
	},
	// The gateway's list shape is not this manager's, so it offers none of these ids at the base either.
	"vercel-ai-gateway at a proxy lists the ids the endpoint gives": {
		asked: ["/v1/models"],
		listedOffered: [],
		offeredCount: 0,
	},
	"vercel-ai-gateway at a proxy whose list is empty, then a restart during a 503": {
		inProcess: 0,
		atStart: 399,
		after503: 399,
	},
	"vercel-ai-gateway at a proxy whose first list fails": { inProcess: 399, restartOffered: 399, restartAsked: 0 },
	"vercel-ai-gateway at a proxy with a models.yml declaration the endpoint does not list": {
		declaredOffered: true,
		listedOffered: [],
		exact: true,
	},
	"openrouter at a proxy lists the ids the endpoint gives": {
		asked: [
			"/api/v1/models",
			"/api/v1/images/models",
			"/api/v1/models",
			"/api/v1/models",
			"/api/v1/videos/models",
			"/api/v1/embeddings/models",
		],
		listedOffered: ["z-ai/glm-zz-9"],
		offeredCount: 1,
	},
	"openrouter at a proxy whose list is empty, then a restart during a 503": {
		inProcess: 0,
		atStart: 762,
		after503: 762,
	},
	"openrouter at a proxy whose first list fails": { inProcess: 762, restartOffered: 762, restartAsked: 0 },
	"openrouter at a proxy with a models.yml declaration the endpoint does not list": {
		declaredOffered: true,
		listedOffered: ["z-ai/glm-zz-9"],
		exact: true,
	},
	"vllm at a proxy lists the ids the endpoint gives": {
		asked: ["/v1/models"],
		listedOffered: ["zz-local-9"],
		offeredCount: 1,
	},
	"vllm at a proxy whose list is empty, then a restart during a 503": { inProcess: 0, atStart: 0, after503: 0 },
	"vllm at a proxy whose first list fails": { inProcess: 0, restartOffered: 0, restartAsked: 1 },
	"vllm at a proxy with a models.yml declaration the endpoint does not list": {
		declaredOffered: true,
		listedOffered: ["zz-local-9"],
		exact: true,
	},
	"native openai lists chat-latest and the realtime gpt-live family": {
		asked: ["/v1/models"],
		chatLatest: false,
		gptLive: true,
		control: true,
	},
	"native openai offers its cached list after an upgrade while the endpoint answers 503": {
		atStart: ["gpt-review-native-cache-only"],
		afterFailure: ["gpt-review-native-cache-only"],
	},
	"a configured entry offers the list 7cdd7604's code cached for it, after the upgrade, while the endpoint answers 503":
		{ atStart: ["review-config-cache-only"], afterFailure: ["review-config-cache-only"] },
	"a provider an extension registers at the gateway offers what the extension's manager lists": {
		offered: ["ext-static-9"],
		asked: [],
	},
	"a native Gemini relay with a declared model, and a cold resume of a model only it lists": {
		asked: ["/v1beta/models"],
		declaredOffered: true,
		listedOffered: true,
		exact: "gemini-manually-provisioned",
		resume: { resumed: null, error: "SessionModelRestoreError", asked: 0 },
	},
	"a running session switching into a session saved on a model only the gateway lists": {
		switched: "Could not restore model openai/gpt-review-switch-only. Use --model to choose a model.",
		model: "anthropic/claude-sonnet-4-5",
		askedBySwitch: 0,
	},
	"anthropic configured at a gateway address whose Foundry mode lists Anthropic's own endpoint": {
		asked: ["https://api.anthropic.com/v1/models"],
		listedOffered: ["claude-review-control", "review-unknown-native"],
	},
};

describe("nothing else changes against the base", () => {
	let tempDir: string;
	let modelsJsonPath: string;
	let authStorage: AuthStorage;
	let saved: [string, string | undefined][];
	const OTHER_ENV = [
		"ANTHROPIC_API_KEY",
		"OPENAI_API_KEY",
		"GEMINI_API_KEY",
		"GOOGLE_API_KEY",
		"TOGETHER_API_KEY",
		"GROQ_API_KEY",
		"NVIDIA_API_KEY",
		"OPENROUTER_API_KEY",
		"HF_TOKEN",
		"HUGGINGFACE_API_KEY",
		"NANOGPT_API_KEY",
		"ZENMUX_API_KEY",
		"KILO_API_KEY",
		"AI_GATEWAY_API_KEY",
		"VERCEL_AI_GATEWAY_API_KEY",
	];
	const ORIGIN = "https://gw.example";
	const NATIVE_OPENAI = "https://api.openai.com";

	beforeEach(async () => {
		resetSettingsForTest();
		saved = OTHER_ENV.map(name => [name, Bun.env[name]]);
		for (const name of OTHER_ENV) delete Bun.env[name];
		tempDir = path.join(os.tmpdir(), `registry-differential-other-${Snowflake.next()}`);
		fs.mkdirSync(tempDir, { recursive: true });
		modelsJsonPath = path.join(tempDir, "models.json");
		authStorage = await AuthStorage.create(path.join(tempDir, "agent.db"), {
			configValueResolver: resolveConfigValue,
		});
	});

	afterEach(() => {
		resetSettingsForTest();
		for (const [name, value] of saved) {
			if (value === undefined) delete Bun.env[name];
			else Bun.env[name] = value;
		}
		authStorage.close();
		if (tempDir && fs.existsSync(tempDir)) removeSyncWithRetries(tempDir);
	});

	const write = (providers: Record<string, unknown>) =>
		fs.writeFileSync(modelsJsonPath, JSON.stringify({ providers }));
	const openAIList = (ids: string[]) => ({
		object: "list",
		data: ids.map(id => ({ id, object: "model", owned_by: "x" })),
	});
	/** Answers every request under `ORIGIN` with `body`, and records the paths asked for. */
	const endpoint = (body: unknown, status = 200) => {
		const asked: string[] = [];
		const fetch: FetchImpl = async input => {
			const url = input instanceof Request ? input.url : String(input);
			if (url === CATALOG) return Response.json({});
			if (!url.startsWith(ORIGIN)) return new Response("", { status: 404 });
			asked.push(new URL(url).pathname);
			return status === 200 ? Response.json(body) : new Response("", { status });
		};
		return { fetch, asked };
	};
	const offeredIds = (registry: ModelRegistry, provider: string) =>
		registry
			.getAvailableForProviders(new Set([provider]), "all")
			.map(model => model.id)
			.sort();
	const record = (name: string, observed: unknown) => expect(observed).toEqual(FROZEN_OTHER[name]);

	/**
	 * The aggregators and local servers the fleet could point at a proxy, with an id their bundled
	 * catalog does not hold. `openrouter` and `vllm` are here for their own shapes: an aggregator
	 * with a large catalog, and a local server.
	 */
	const AT_A_PROXY: Record<string, { baseUrl: string; listed: string[] }> = {
		together: { baseUrl: `${ORIGIN}/v1`, listed: ["meta-llama/Llama-9-70B-Instruct-Turbo", "Qwen/Qwen9-235B"] },
		groq: { baseUrl: `${ORIGIN}/openai/v1`, listed: ["meta-llama/llama-9-scout", "openai/gpt-oss-999b"] },
		nvidia: { baseUrl: `${ORIGIN}/v1`, listed: ["meta/llama-9-nemotron-zz"] },
		kilo: { baseUrl: `${ORIGIN}/api/v1`, listed: ["anthropic/claude-zz-kilo"] },
		zenmux: { baseUrl: `${ORIGIN}/api/v1`, listed: ["openai/gpt-zz-zenmux"] },
		huggingface: { baseUrl: `${ORIGIN}/v1`, listed: ["meta-llama/Llama-9-zz-hf"] },
		nanogpt: { baseUrl: `${ORIGIN}/v1`, listed: ["zz-org/nano-9"] },
		"vercel-ai-gateway": { baseUrl: `${ORIGIN}/v1`, listed: ["anthropic/claude-zz-vercel"] },
		openrouter: { baseUrl: `${ORIGIN}/api/v1`, listed: ["z-ai/glm-zz-9"] },
		vllm: { baseUrl: `${ORIGIN}/v1`, listed: ["zz-local-9"] },
	};

	for (const [provider, { baseUrl, listed }] of Object.entries(AT_A_PROXY)) {
		const lists = `${provider} at a proxy lists the ids the endpoint gives`;
		test(lists, async () => {
			write({ [provider]: { baseUrl, [KEY_FIELD]: "gw-key" } });
			const net = endpoint(openAIList(listed));
			const registry = new ModelRegistry(authStorage, modelsJsonPath, { fetch: net.fetch });
			await registry.refreshProvider(provider, "online");
			const offered = offeredIds(registry, provider);
			record(lists, {
				asked: net.asked,
				listedOffered: listed.filter(id => offered.includes(id)),
				offeredCount: offered.length,
			});
		});

		const empty = `${provider} at a proxy whose list is empty, then a restart during a 503`;
		test(empty, async () => {
			write({ [provider]: { baseUrl, [KEY_FIELD]: "gw-key" } });
			const net = endpoint(openAIList([]));
			const registry = new ModelRegistry(authStorage, modelsJsonPath, { fetch: net.fetch });
			await registry.refreshProvider(provider, "online");
			const inProcess = offeredIds(registry, provider).length;
			const down = endpoint(null, 503);
			const restarted = new ModelRegistry(authStorage, modelsJsonPath, { fetch: down.fetch });
			const atStart = offeredIds(restarted, provider).length;
			await restarted.refreshProvider(provider, "online");
			record(empty, { inProcess, atStart, after503: offeredIds(restarted, provider).length });
		});

		const failed = `${provider} at a proxy whose first list fails`;
		test(failed, async () => {
			write({ [provider]: { baseUrl, [KEY_FIELD]: "gw-key" } });
			const down = endpoint(null, 503);
			const registry = new ModelRegistry(authStorage, modelsJsonPath, { fetch: down.fetch });
			await registry.refreshProvider(provider, "online");
			const inProcess = offeredIds(registry, provider).length;
			const next = endpoint(null, 503);
			const restarted = new ModelRegistry(authStorage, modelsJsonPath, { fetch: next.fetch });
			await restarted.refresh("online-if-uncached");
			record(failed, {
				inProcess,
				restartOffered: offeredIds(restarted, provider).length,
				restartAsked: next.asked.length,
			});
		});

		const declared = `${provider} at a proxy with a models.yml declaration the endpoint does not list`;
		test(declared, async () => {
			write({
				[provider]: {
					baseUrl,
					[KEY_FIELD]: "gw-key",
					models: [
						{
							id: "zz-declared-unlisted",
							api: "openai-completions",
							input: ["text"],
							contextWindow: 100_000,
							maxTokens: 8_000,
						},
					],
				},
			});
			const net = endpoint(openAIList(listed));
			const registry = new ModelRegistry(authStorage, modelsJsonPath, { fetch: net.fetch });
			await registry.refreshProvider(provider, "online");
			const offered = offeredIds(registry, provider);
			record(declared, {
				declaredOffered: offered.includes("zz-declared-unlisted"),
				listedOffered: listed.filter(id => offered.includes(id)),
				exact: registry.find(provider, "zz-declared-unlisted") !== undefined,
			});
		});
	}

	// Native OpenAI: the shared Responses names decide, as at the base.
	test("native openai lists chat-latest and the realtime gpt-live family", async () => {
		write({ openai: { [KEY_FIELD]: "native-key" } });
		const asked: string[] = [];
		const fetch: FetchImpl = async input => {
			const url = input instanceof Request ? input.url : String(input);
			if (url === CATALOG) return Response.json({});
			if (!url.startsWith(NATIVE_OPENAI)) return new Response("", { status: 404 });
			asked.push(new URL(url).pathname);
			return Response.json(openAIList(["chat-latest", "gpt-live-9.9", "gpt-review-native"]));
		};
		const registry = new ModelRegistry(authStorage, modelsJsonPath, { fetch });
		await registry.refreshProvider("openai", "online");
		const offered = offeredIds(registry, "openai");
		record("native openai lists chat-latest and the realtime gpt-live family", {
			asked,
			chatLatest: offered.includes("chat-latest"),
			gptLive: offered.includes("gpt-live-9.9"),
			control: offered.includes("gpt-review-native"),
		});
	});

	test("native openai offers its cached list after an upgrade while the endpoint answers 503", async () => {
		write({ openai: { [KEY_FIELD]: "native-key" } });
		const listing: FetchImpl = async input => {
			const url = input instanceof Request ? input.url : String(input);
			if (url === CATALOG) return Response.json({});
			return url.startsWith(NATIVE_OPENAI)
				? Response.json(openAIList(["gpt-review-native-cache-only"]))
				: new Response("", { status: 404 });
		};
		const seed = new ModelRegistry(authStorage, modelsJsonPath, { fetch: listing });
		await seed.refreshProvider("openai", "online");
		const down: FetchImpl = async input =>
			(input instanceof Request ? input.url : String(input)) === CATALOG
				? Response.json({})
				: new Response("", { status: 503 });
		const restarted = new ModelRegistry(authStorage, modelsJsonPath, { fetch: down });
		const atStart = offeredIds(restarted, "openai").filter(id => id.endsWith("-cache-only"));
		await restarted.refreshProvider("openai", "online");
		record("native openai offers its cached list after an upgrade while the endpoint answers 503", {
			atStart,
			afterFailure: offeredIds(restarted, "openai").filter(id => id.endsWith("-cache-only")),
		});
	});

	/** Inserts cache rows a base build wrote into this case's `models.db`, as that build left them. */
	const seedCacheRows = (rows: Record<string, string | number>[]) => {
		const dbPath = path.join(tempDir, "models.db");
		// A read creates the cache's tables; the rows then go in as the base build wrote them.
		readModelCache("schema", 0, Date.now, dbPath);
		const db = new Database(dbPath);
		try {
			for (const row of rows) {
				const columns = Object.keys(row);
				db.query(
					`INSERT INTO model_cache (${columns.join(", ")}) VALUES (${columns.map(() => "?").join(", ")})`,
				).run(...columns.map(column => row[column]));
			}
		} finally {
			db.close();
		}
	};
	const FIXTURES = path.join(import.meta.dir, "fixtures", "gateway-models");
	const upgradeFixture: { rows: Record<string, string | number>[] } = JSON.parse(
		fs.readFileSync(path.join(FIXTURES, "cache-upgrade-7cdd7604.json"), "utf8"),
	);

	test("a configured entry offers the list 7cdd7604's code cached for it, after the upgrade, while the endpoint answers 503", async () => {
		write({
			"team-proxy": {
				api: "openai-completions",
				baseUrl: "https://proxy.example/v1",
				[KEY_FIELD]: "proxy-key",
				discovery: { type: "proxy" },
			},
		});
		seedCacheRows(upgradeFixture.rows);
		const down: FetchImpl = async input =>
			(input instanceof Request ? input.url : String(input)) === CATALOG
				? Response.json({})
				: new Response("", { status: 503 });
		const registry = new ModelRegistry(authStorage, modelsJsonPath, { fetch: down });
		const atStart = offeredIds(registry, "team-proxy").filter(id => id.endsWith("-cache-only"));
		await registry.refreshProvider("team-proxy", "online");
		record(
			"a configured entry offers the list 7cdd7604's code cached for it, after the upgrade, while the endpoint answers 503",
			{
				atStart,
				afterFailure: offeredIds(registry, "team-proxy").filter(id => id.endsWith("-cache-only")),
			},
		);
	});

	/** Writes a transcript whose saved model is `model` and returns its path. */
	const transcript = (name: string, model: string) => {
		const file = path.join(tempDir, `${name}.jsonl`);
		const timestamp = "2026-12-19T00:00:00.000Z";
		const entries = [
			{ type: "session", version: 3, id: name, timestamp, cwd: tempDir },
			{ type: "model_change", id: `${name}-model`, parentId: null, timestamp, model, role: "default" },
		];
		fs.writeFileSync(file, `${entries.map(entry => JSON.stringify(entry)).join("\n")}\n`);
		return file;
	};
	/** Opens `sessionFile` as a session with no model fallback, on `model` when one is given. */
	const openSession = async (registry: ModelRegistry, sessionFile: string, model?: Model) =>
		createAgentSession({
			cwd: tempDir,
			agentDir: tempDir,
			authStorage,
			modelRegistry: registry,
			sessionManager: await SessionManager.open(sessionFile, path.join(tempDir, "sessions")),
			settings: Settings.isolated(),
			...(model ? { model } : {}),
			hasUI: true,
			allowSessionModelFallback: false,
			disableExtensionDiscovery: true,
			skills: [],
			contextFiles: [],
			promptTemplates: [],
			slashCommands: [],
			enableMCP: false,
			enableLsp: false,
			skipPythonPreflight: true,
			rules: [],
			preloadedCustomToolPaths: [],
			toolNames: ["read"],
		});

	// Built-in google at an address that serves Gemini's native list (a relay) is not a gateway the
	// Chat Completions list reads: its declarations, and its saved-session restore, are the base's.
	test("a native Gemini relay with a declared model, and a cold resume of a model only it lists", async () => {
		write({
			google: {
				api: "google-generative-ai",
				baseUrl: `${ORIGIN}/v1beta`,
				[KEY_FIELD]: "relay-key",
				models: [
					{
						id: "gemini-manually-provisioned",
						name: "Manually provisioned",
						input: ["text"],
						contextWindow: 1_000_000,
						maxTokens: 65_536,
					},
				],
			},
		});
		const row = (id: string) => ({
			name: `models/${id}`,
			displayName: id,
			supportedGenerationMethods: ["generateContent"],
			inputTokenLimit: 1_000_000,
			outputTokenLimit: 65_536,
		});
		const relay = () => endpoint({ models: [row("gemini-review-listed")] });
		// The resume runs first, while nothing is cached.
		const cold = relay();
		const coldRegistry = new ModelRegistry(authStorage, modelsJsonPath, { fetch: cold.fetch });
		let resumed: string | undefined;
		let error: string | undefined;
		try {
			const { session } = await openSession(coldRegistry, transcript("relay-resume", "google/gemini-review-listed"));
			resumed = session.model && `${session.model.provider}/${session.model.id}`;
			await session.dispose();
		} catch (failure) {
			error = failure instanceof Error ? failure.name : String(failure);
		}
		const listing = relay();
		const registry = new ModelRegistry(authStorage, modelsJsonPath, { fetch: listing.fetch });
		await registry.refreshProvider("google", "online");
		const offered = offeredIds(registry, "google");
		record("a native Gemini relay with a declared model, and a cold resume of a model only it lists", {
			asked: listing.asked,
			declaredOffered: offered.includes("gemini-manually-provisioned"),
			listedOffered: offered.includes("gemini-review-listed"),
			exact: registry.find("google", "gemini-manually-provisioned")?.id ?? null,
			resume: { resumed: resumed ?? null, error: error ?? null, asked: cold.asked.length },
		});
	});

	// A running session's switch into another session restores its saved model from what is loaded.
	test("a running session switching into a session saved on a model only the gateway lists", async () => {
		write({
			anthropic: { [KEY_FIELD]: "anthropic-key" },
			openai: { baseUrl: `${ORIGIN}/v1`, [KEY_FIELD]: "gw-key" },
		});
		const net = endpoint(openAIList(["gpt-review-switch-only"]));
		const registry = new ModelRegistry(authStorage, modelsJsonPath, { fetch: net.fetch });
		const initial = registry.find("anthropic", "claude-sonnet-4-5");
		if (!initial) throw new Error("Expected the bundled anthropic/claude-sonnet-4-5");
		const { session } = await openSession(
			registry,
			transcript("switch-current", "anthropic/claude-sonnet-4-5"),
			initial,
		);
		const askedBefore = net.asked.length;
		let switched: boolean | string;
		try {
			switched = await session.switchSession(transcript("switch-target", "openai/gpt-review-switch-only"));
		} catch (failure) {
			switched = failure instanceof Error ? failure.message : String(failure);
		}
		const model = session.model && `${session.model.provider}/${session.model.id}`;
		await session.dispose();
		record("a running session switching into a session saved on a model only the gateway lists", {
			switched,
			model: model ?? null,
			askedBySwitch: net.asked.length - askedBefore,
		});
	});

	test("a provider an extension registers at the gateway offers what the extension's manager lists", async () => {
		write({});
		const net = endpoint(openAIList(["ext-listed-9"]));
		const registry = new ModelRegistry(authStorage, modelsJsonPath, { fetch: net.fetch });
		registry.registerProvider(
			"team-ext",
			{
				baseUrl: `${ORIGIN}/v1`,
				[KEY_FIELD]: "ext-key",
				api: "openai-completions",
				models: [
					{
						id: "ext-static-9",
						name: "Extension Static 9",
						reasoning: false,
						input: ["text"],
						cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
						contextWindow: 128_000,
						maxTokens: 8_192,
					},
				],
			} as Parameters<ModelRegistry["registerProvider"]>[1],
			"ext://other",
		);
		await registry.refreshProvider("team-ext", "online");
		const offered = offeredIds(registry, "team-ext");
		registry.clearSourceRegistrations("ext://other");
		record("a provider an extension registers at the gateway offers what the extension's manager lists", {
			offered,
			asked: net.asked,
		});
	});

	// Anthropic's Foundry mode sends the list request to `FOUNDRY_BASE_URL`, here Anthropic's own
	// address, whatever baseUrl models config gives the provider: that answer is not a gateway's list.
	test("anthropic configured at a gateway address whose Foundry mode lists Anthropic's own endpoint", async () => {
		write({ anthropic: { baseUrl: `${ORIGIN}/v1`, [KEY_FIELD]: "gw-key" } });
		const foundry = ["CLAUDE_CODE_USE_FOUNDRY", "FOUNDRY_BASE_URL"] as const;
		const before = foundry.map(name => [name, Bun.env[name]] as const);
		Bun.env.CLAUDE_CODE_USE_FOUNDRY = "1";
		Bun.env.FOUNDRY_BASE_URL = "https://api.anthropic.com";
		try {
			const asked: string[] = [];
			const fetch: FetchImpl = async input => {
				const url = input instanceof Request ? input.url : String(input);
				if (url === CATALOG) return Response.json({});
				const parsed = new URL(url);
				if (!parsed.pathname.endsWith("/models")) return new Response("", { status: 404 });
				asked.push(`${parsed.origin}${parsed.pathname}`);
				return Response.json({
					data: [
						{ type: "model", id: "review-unknown-native", display_name: "Unknown native" },
						{ type: "model", id: "claude-review-control", display_name: "Control" },
					],
					has_more: false,
				});
			};
			const registry = new ModelRegistry(authStorage, modelsJsonPath, { fetch });
			await registry.refreshProvider("anthropic", "online");
			const offered = offeredIds(registry, "anthropic");
			record("anthropic configured at a gateway address whose Foundry mode lists Anthropic's own endpoint", {
				asked,
				listedOffered: ["claude-review-control", "review-unknown-native"].filter(id => offered.includes(id)),
			});
		} finally {
			for (const [name, value] of before) {
				if (value === undefined) delete Bun.env[name];
				else Bun.env[name] = value;
			}
		}
	});
});
