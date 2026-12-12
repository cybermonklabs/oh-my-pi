/**
 * Worker half of `test/thread/command-key-worker.test.ts`: request paths a subagent worker runs
 * against main's age-limited `!command` keys, each returning the credentials its requests carried.
 * Real clocks: the "slow step" of a row makes the key command print `key-2` and waits 3 s, past the
 * 2 s limit.
 */
import * as fs from "node:fs";
import { type MessagePort, parentPort } from "node:worker_threads";
import { compact, DEFAULT_COMPACTION_SETTINGS } from "@oh-my-pi/pi-agent-core/compaction/compaction";
import { type Api, type ApiKey, type Context, type FetchImpl, type Model, streamSimple } from "@oh-my-pi/pi-ai";
import { spyOn } from "bun:test";
import * as snapcompact from "@oh-my-pi/snapcompact";
import type { ModelRegistry } from "../../src/config/model-registry";
import type { CommandOutputAnswer, CommandOutputOwner } from "../../src/config/resolve-config-value";
import type { WorkerThreadLink } from "../../src/thread/protocol";
import { type RpcFrame, RpcLink } from "../../src/thread/rpc";
import { authService } from "../../src/thread/services/auth";
import { resetExaSearchThrottleForTest, searchExa } from "../../src/web/search/providers/exa";
import { searchTinyFish } from "../../src/web/search/providers/tinyfish";
import { searchZai } from "../../src/web/search/providers/zai";
import { cfgExaSearchDelayMs } from "../../src/web/settings";
import { sentCredential, sentCredentialCopies } from "../helpers/command-key";

/** Worker-side request paths; each crosses to main as an async function and returns what its requests carried. */
export interface CommandKeyProbe {
	/** Build the worker's mirror of `registry` (its first use decodes it); true once built. */
	mirror(registry: ModelRegistry): Promise<boolean>;
	/** `searchTinyFish` on the mirror's AuthStorage: the first page's answer takes the slow step, then the second page goes out. */
	tinyFish(registry: ModelRegistry, tokenFile: string): Promise<string[]>;
	/** Two `searchExa` calls on the mirror's AuthStorage, 3 s apart by Exa's pacing; the first one's answer makes the command print `key-2`. */
	exa(registry: ModelRegistry, tokenFile: string): Promise<string[]>;
	/** `searchZai` on the mirror's AuthStorage: the MCP initialize answer takes the slow step, then the later requests go out. */
	zai(registry: ModelRegistry, tokenFile: string): Promise<string[]>;
	/**
	 * Freeze `provider/id`'s resolved headers into `model.headers`, take the slow step, then stream it with
	 * `registry.resolver(model)`; every copy of the key recorded.
	 */
	frozenStream(registry: ModelRegistry, provider: string, id: string, tokenFile: string): Promise<string[]>;
	/** Read the key with `keys.get` or `keys.peek`, take the slow step, then stream `provider/id` with that string; every copy recorded. */
	readKeyThenStream(
		registry: ModelRegistry,
		provider: string,
		id: string,
		read: "get" | "peek",
		tokenFile: string,
	): Promise<string[]>;
	/**
	 * Freeze `provider/id`'s resolved headers, then run V2 compaction on it with
	 * `authStorage.keys.resolver(provider)`: the first request is answered 401 after the command
	 * starts printing `key-2`, and the retry goes out.
	 */
	frozenCompactionAfter401(
		registry: ModelRegistry,
		provider: string,
		id: string,
		tokenFile: string,
	): Promise<string[]>;
	/** Main's answer to this worker's read of `command` (the auth service's `commandOutputs.current`). */
	ownerCurrent(command: string): Promise<CommandOutputAnswer | undefined>;
	/** Read the key with `keys.get`, then stream `provider/id` with that string `sends` times at once; every copy recorded. */
	sendWithKey(registry: ModelRegistry, provider: string, id: string, sends: number): Promise<string[]>;
}

const CONTEXT: Context = { systemPrompt: ["s"], messages: [{ role: "user", content: "hi", timestamp: 0 }] };

/** Make the key command print `key-2` from its next run on, then wait past the 2 s limit. */
async function slowStep(tokenFile: string): Promise<void> {
	fs.writeFileSync(tokenFile, "key-2");
	await Bun.sleep(3_000);
}

function okChatCompletionStream(): Response {
	const chunks = [
		JSON.stringify({
			id: "cmpl",
			object: "chat.completion.chunk",
			choices: [{ index: 0, delta: { role: "assistant", content: "ok" }, finish_reason: null }],
		}),
		JSON.stringify({
			id: "cmpl",
			object: "chat.completion.chunk",
			choices: [{ index: 0, delta: {}, finish_reason: "stop" }],
		}),
		"[DONE]",
	];
	return new Response(chunks.map(chunk => `data: ${chunk}\n\n`).join(""), {
		status: 200,
		headers: { "Content-Type": "text/event-stream" },
	});
}

function compactionV2Stream(): Response {
	const events = [
		{ type: "response.output_item.done", output_index: 0, item: { type: "compaction", encrypted_content: "enc" } },
		{ type: "response.completed", response: { usage: { input_tokens: 1, output_tokens: 1, total_tokens: 2 } } },
	];
	return new Response(events.map(event => `event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`).join(""), {
		status: 200,
		headers: { "Content-Type": "text/event-stream" },
	});
}

function requireModel(registry: ModelRegistry, provider: string, id: string): Model<Api> {
	const model = registry.find(provider, id);
	if (!model) throw new Error(`mirror has no ${provider}/${id}`);
	return model;
}

async function drainStream(model: Model<Api>, apiKey: ApiKey | undefined, fetch: FetchImpl): Promise<void> {
	const stream = streamSimple(model, CONTEXT, { apiKey, fetch, maxTokens: 16 });
	for await (const _event of stream) {
		// drain
	}
	await stream.result();
}

async function frozen(registry: ModelRegistry, provider: string, id: string): Promise<[Model<Api>, Model<Api>]> {
	const model = requireModel(registry, provider, id);
	return [model, { ...model, resolveHeaders: undefined, headers: await registry.resolveModelHeaders(model) }];
}

const probe: CommandKeyProbe = {
	mirror: async registry => registry.getAll("all").length > 0,
	tinyFish: async (registry, tokenFile) => {
		const sent: string[] = [];
		const firstPage = Array.from({ length: 10 }, (_, index) => ({
			title: `Result ${index}`,
			url: `https://result-${index}.example.com`,
		}));
		await searchTinyFish({
			query: "acme",
			systemPrompt: "s",
			authStorage: registry.authStorage,
			model: requireModel(registry, "acme", "acme-model"),
			modelRegistry: registry,
			numSearchResults: 20,
			fetch: async (input, init) => {
				sent.push(sentCredential(input, init));
				if (sent.length > 1) return Response.json({ results: [] });
				await slowStep(tokenFile);
				return Response.json({ results: firstPage });
			},
		});
		return sent;
	},
	exa: async (registry, tokenFile) => {
		const sent: string[] = [];
		const fetch: FetchImpl = async (input, init) => {
			sent.push(sentCredential(input, init));
			fs.writeFileSync(tokenFile, "key-2");
			return Response.json({ results: [] });
		};
		resetExaSearchThrottleForTest();
		const delay = spyOn(cfgExaSearchDelayMs, "get").mockImplementation(() => 3_000);
		try {
			await searchExa({ query: "acme", authStorage: registry.authStorage, fetch });
			await searchExa({ query: "acme", authStorage: registry.authStorage, fetch });
		} finally {
			delay.mockRestore();
			resetExaSearchThrottleForTest();
		}
		return sent;
	},
	zai: async (registry, tokenFile) => {
		const sent: string[] = [];
		await searchZai({
			query: "acme",
			authStorage: registry.authStorage,
			fetch: async (input, init) => {
				sent.push(sentCredential(input, init));
				const { method } = JSON.parse(String(init?.body)) as { method?: string };
				if (method === "initialize") {
					await slowStep(tokenFile);
					return Response.json(
						{ jsonrpc: "2.0", id: "init", result: {} },
						{ headers: { "Mcp-Session-Id": "session-1" } },
					);
				}
				if (method !== "tools/call") return new Response(null, { status: 202 });
				const results = { search_result: [{ title: "Alpha", link: "https://alpha.example.com" }] };
				return Response.json({
					jsonrpc: "2.0",
					id: "call",
					result: { content: [{ type: "text", text: JSON.stringify(results) }] },
				});
			},
		});
		return sent;
	},
	frozenStream: async (registry, provider, id, tokenFile) => {
		const sent: string[] = [];
		const [model, frozenModel] = await frozen(registry, provider, id);
		await slowStep(tokenFile);
		await drainStream(frozenModel, registry.resolver(model), async (input, init) => {
			sent.push(...sentCredentialCopies(input, init));
			return okChatCompletionStream();
		});
		return sent;
	},
	readKeyThenStream: async (registry, provider, id, read, tokenFile) => {
		const sent: string[] = [];
		const model = requireModel(registry, provider, id);
		const apiKey =
			read === "get"
				? await registry.authStorage.keys.get(provider)
				: await registry.authStorage.keys.peek(provider);
		await slowStep(tokenFile);
		await drainStream(model, apiKey, async (input, init) => {
			sent.push(...sentCredentialCopies(input, init));
			return okChatCompletionStream();
		});
		return sent;
	},
	frozenCompactionAfter401: async (registry, provider, id, tokenFile) => {
		const sent: string[] = [];
		const [, frozenModel] = await frozen(registry, provider, id);
		await compact(
			{
				firstKeptEntryId: "kept-1",
				messagesToSummarize: [{ role: "user", content: "long history", timestamp: 1 }],
				turnPrefixMessages: [],
				recentMessages: [{ role: "user", content: "recent", timestamp: 2 }],
				isSplitTurn: false,
				tokensBefore: 100_000,
				fileOps: snapcompact.createFileOps(),
				settings: { ...DEFAULT_COMPACTION_SETTINGS, remoteStreamingV2Enabled: true },
			},
			frozenModel,
			registry.authStorage.keys.resolver(provider),
			undefined,
			undefined,
			{
				fetch: async (input, init) => {
					sent.push(sentCredential(input, init));
					if (sent.length > 1) return compactionV2Stream();
					fs.writeFileSync(tokenFile, "key-2");
					return Response.json({ error: { message: "invalid token" } }, { status: 401 });
				},
			},
		);
		return sent;
	},
	ownerCurrent: async command => {
		if (!commandOutputs) throw new Error("command key fixture: boot globals carried no command outputs");
		return commandOutputs.current(command);
	},
	sendWithKey: async (registry, provider, id, sends) => {
		const sent: string[] = [];
		const model = requireModel(registry, provider, id);
		const apiKey = await registry.authStorage.keys.get(provider);
		const fetch: FetchImpl = async (input, init) => {
			sent.push(...sentCredentialCopies(input, init));
			return okChatCompletionStream();
		};
		await Promise.all(Array.from({ length: sends }, () => drainStream(model, apiKey, fetch)));
		return sent;
	},
};

/** The auth service's `commandOutputs` boot global, kept for {@link CommandKeyProbe.ownerCurrent}. */
let commandOutputs: CommandOutputOwner | undefined;

function isCommandOutputOwner(value: unknown): value is CommandOutputOwner {
	return typeof value === "object" && value !== null && typeof Reflect.get(value, "current") === "function";
}

function isTestGlobals(value: unknown): value is { ready(probe: CommandKeyProbe): void } {
	return typeof value === "object" && value !== null && typeof Reflect.get(value, "ready") === "function";
}

const port = parentPort;
if (!port) throw new Error("fixture must run in a worker");

port.once("message", (init: { sync: MessagePort; counter: SharedArrayBuffer }) => {
	const link: WorkerThreadLink = new RpcLink(
		{
			send: frame => port.postMessage(frame),
			listen: handler => {
				const listener = (frame: RpcFrame): void => handler(frame);
				port.on("message", listener);
				return () => port.off("message", listener);
			},
		},
		{ name: "command-key-fixture", sync: { port: init.sync, counter: new Int32Array(init.counter) } },
	);
	authService.installWorker?.(link);
	link.handle("ping", nonce => nonce);
	link.handle("boot", async globals => {
		const authGlobals = globals[authService.name];
		await authService.boot?.(authGlobals, link);
		const outputs =
			typeof authGlobals === "object" && authGlobals !== null
				? Reflect.get(authGlobals, "commandOutputs")
				: undefined;
		if (isCommandOutputOwner(outputs)) commandOutputs = outputs;
		const test = globals.test;
		if (!isTestGlobals(test)) throw new Error("command key fixture: missing test globals");
		await test.ready(probe);
	});
	port.postMessage({ ready: true });
});
