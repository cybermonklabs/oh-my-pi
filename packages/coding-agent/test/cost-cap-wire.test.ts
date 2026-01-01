/**
 * The cost cap's last read, on sessions startup builds (`createAgentSession`) over loopback servers: spend that crosses
 * the cap while a request is between its last send-time check and the wire sends nothing.
 *
 * - Every API whose provider client retries a failed send on its own (the census row keeps the list whole): the cap is
 *   crossed inside the extensions' payload hook (`before_provider_request`), and while the request waits on `/pause`
 *   after its transport's first read of the model-call guards, with the session's retry off and on. No HTTP request
 *   goes out, the call ends held with the cap's message, and the refusal is final: the cap is read with a refusal
 *   once after it is crossed, so neither the provider client nor the session sent it again.
 * - With a fallback route: a request the cap held starts no retry, no fallback and no cooldown, also when another call
 *   of the session's scope reads the cap with a larger spend before turn recovery reads the held reply; a request the
 *   cooldown guard held still falls back.
 * - A chat call whose caller's transport wrapper (`wrapTransport`) waits while the cap is crossed sends nothing: the
 *   transport fetch reads the guards in the step of every POST.
 * - An embedding an extension sends from the payload hook, whose key lookup outlasts the crossing, sends nothing.
 * - The cap holds only its own session's calls: a standalone call of the process, or one in another scope, goes out
 *   and does not read the cap.
 */
import { expect, it, vi } from "bun:test";
import * as fs from "node:fs";
import * as path from "node:path";
import { agentPauseGate } from "@oh-my-pi/pi-agent-core";
import { type Api, completeSimple, type Model, runInModelCallScope } from "@oh-my-pi/pi-ai";
import { embed } from "@oh-my-pi/pi-ai/embeddings";
import { buildModel } from "@oh-my-pi/pi-catalog/build";
import { ModelRegistry } from "@oh-my-pi/pi-coding-agent/config/model-registry";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { createAgentSession, initializeExtensions } from "@oh-my-pi/pi-coding-agent/sdk";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import { TempDir } from "@oh-my-pi/pi-utils";
import { createInMemoryAuthStorage } from "./helpers/agent-session-setup";

type SessionOptions = NonNullable<Parameters<typeof createAgentSession>[0]>;

const PHASES = [
	"control: no spend crosses the cap",
	"inside the extensions' payload hook",
	"while the request waits on /pause after its transport read the guards",
] as const;

/** The APIs the wire rows run, each over its own loopback server. */
const APIS = [
	"openai-completions",
	"anthropic-messages",
	"openai-responses",
	"azure-openai-responses",
	"openai-codex-responses",
	"ollama-chat",
] as const;
type WireApi = (typeof APIS)[number];

/**
 * Each module of pi-ai whose client retries a failed send on its own (it calls `isProviderRetryableError` or the
 * replay-safe stream retry), with the API the wire rows run for it, or why none runs here.
 */
const RETRYING_CLIENTS: Record<string, WireApi | { notRun: string }> = {
	"providers/anthropic.ts": "anthropic-messages",
	"providers/azure-openai-responses.ts": "azure-openai-responses",
	"providers/cursor.ts": {
		notRun: "Cursor's transport is HTTP/2 with protobuf frames, which no loopback server here answers",
	},
	"providers/ollama.ts": "ollama-chat",
	"providers/openai-codex-responses.ts": "openai-codex-responses",
	"providers/openai-completions.ts": "openai-completions",
	"providers/openai-responses.ts": "openai-responses",
	"utils/empty-completion-retry.ts": {
		notRun: "the replay-safe stream retry itself: each module above that calls it runs its own rows",
	},
};

it("census: every pi-ai client that retries a failed send on its own has wire rows here", () => {
	const src = path.resolve(import.meta.dir, "../../ai/src");
	const found: string[] = [];
	for (const relative of fs.readdirSync(src, { recursive: true }) as string[]) {
		if (!relative.endsWith(".ts")) continue;
		const lines = fs.readFileSync(path.join(src, relative), "utf8").split("\n");
		const calls = lines.filter(
			line =>
				!/^\s*(\*|\/\/|\/\*)/.test(line) &&
				!/^\s*export (async )?function /.test(line) &&
				/\b(isProviderRetryableError|withReplaySafeStreamRetry)\(/.test(line),
		);
		if (calls.length > 0) found.push(relative.split(path.sep).join("/"));
	}
	// A census that found nothing read nothing: the file this test is known to cover must be in it.
	expect(found).toContain("providers/openai-completions.ts");
	expect(found.sort()).toEqual(Object.keys(RETRYING_CLIENTS).sort());
	const run = Object.values(RETRYING_CLIENTS).filter((api): api is WireApi => typeof api === "string");
	expect([...new Set(run)].sort()).toEqual([...APIS].sort());
});

const ZERO_COST = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 };

/** An unsigned token with the account claim the Codex client reads. */
function codexToken(): string {
	const part = (value: object) => Buffer.from(JSON.stringify(value)).toString("base64url");
	return `${part({ alg: "none" })}.${part({ "https://api.openai.com/auth": { chatgpt_account_id: "acct-cost-cap-wire" }, exp: 4_102_444_800 })}.x`;
}

function wireModel(api: WireApi, origin: string): { model: Model<Api>; key: string } {
	const common = { name: "Cost cap wire", input: ["text"] as ["text"], contextWindow: 4096, maxTokens: 1024 };
	const base = { ...common, cost: ZERO_COST, reasoning: false };
	switch (api) {
		case "openai-completions":
			return {
				model: buildModel({ ...base, api, provider: "openai", id: "local-cost-cap-wire", baseUrl: `${origin}/v1` }),
				key: "loopback-test-key",
			};
		case "anthropic-messages":
			return {
				model: buildModel({ ...base, api, provider: "loopback-anthropic", id: "claude-loopback", baseUrl: origin }),
				key: "loopback-test-key",
			};
		case "openai-responses":
			return {
				model: buildModel({
					...base,
					api,
					provider: "loopback-responses",
					id: "gpt-loopback",
					baseUrl: `${origin}/v1`,
				}),
				key: "loopback-test-key",
			};
		case "azure-openai-responses":
			return {
				model: buildModel({
					...base,
					api,
					provider: "loopback-azure",
					id: "gpt-azure-loopback",
					baseUrl: `${origin}/openai/v1`,
				}),
				key: "loopback-test-key",
			};
		case "openai-codex-responses":
			return {
				model: buildModel({
					...base,
					api,
					provider: "openai-codex",
					id: "gpt-codex-loopback",
					baseUrl: `${origin}/backend-api`,
					preferWebsockets: false,
				} as Parameters<typeof buildModel>[0]),
				key: codexToken(),
			};
		case "ollama-chat":
			return {
				model: buildModel({ ...base, api, provider: "loopback-ollama", id: "llama-loopback", baseUrl: origin }),
				key: "loopback-test-key",
			};
	}
}

/** A reply for a request that did go out: a short stream where this file builds one, else a terminal 400. */
function wireReply(api: WireApi, body: { model?: string }): Response {
	if (api === "openai-completions") {
		const chunk = JSON.stringify({
			id: "cost-cap-wire",
			object: "chat.completion.chunk",
			created: 0,
			model: body.model ?? "m",
			choices: [{ index: 0, delta: { role: "assistant", content: "Loopback response" }, finish_reason: "stop" }],
			usage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 },
		});
		return new Response(`data: ${chunk}\n\ndata: [DONE]\n\n`, { headers: { "content-type": "text/event-stream" } });
	}
	if (api === "anthropic-messages") {
		const usage = { input_tokens: 1, output_tokens: 1 };
		const events = [
			{
				type: "message_start",
				message: {
					id: "msg_cost_cap_wire",
					type: "message",
					role: "assistant",
					model: body.model ?? "claude-loopback",
					content: [],
					stop_reason: null,
					stop_sequence: null,
					usage,
				},
			},
			{ type: "content_block_start", index: 0, content_block: { type: "text", text: "" } },
			{ type: "content_block_delta", index: 0, delta: { type: "text_delta", text: "Loopback response" } },
			{ type: "content_block_stop", index: 0 },
			{
				type: "message_delta",
				delta: { stop_reason: "end_turn", stop_sequence: null },
				usage: { output_tokens: 1 },
			},
			{ type: "message_stop" },
		];
		return new Response(events.map(event => `event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`).join(""), {
			headers: { "content-type": "text/event-stream" },
		});
	}
	return new Response(
		JSON.stringify({ error: { message: "cost-cap-wire loopback", type: "invalid_request_error" } }),
		{
			status: 400,
			headers: { "content-type": "application/json", "x-should-retry": "false" },
		},
	);
}

function sessionOptions(dir: TempDir, more: Partial<SessionOptions>): SessionOptions {
	return {
		cwd: dir.path(),
		agentDir: dir.path(),
		sessionManager: SessionManager.inMemory(dir.path()),
		disableExtensionDiscovery: true,
		skills: [],
		contextFiles: [],
		promptTemplates: [],
		slashCommands: [],
		enableMCP: false,
		enableLsp: false,
		skipPythonPreflight: true,
		cacheWarming: false,
		toolNames: [],
		...more,
	};
}

const WIRE_CASES = APIS.flatMap(api => [false, true].flatMap(retry => PHASES.map(phase => ({ api, retry, phase }))));

it.each(WIRE_CASES)("$api, retry $retry: a request whose cap is crossed $phase", async ({ api, retry, phase }) => {
	using dir = TempDir.createSync("@pi-cost-cap-wire-");
	const trace: string[] = [];
	const gotHttp: string[] = [];
	const server = Bun.serve({
		hostname: "127.0.0.1",
		port: 0,
		async fetch(request) {
			gotHttp.push(`${request.method} ${new URL(request.url).pathname}`);
			trace.push("HTTP");
			const body = (await request.json().catch(() => ({}))) as { model?: string };
			return wireReply(api, body);
		},
	});
	const authStorage = createInMemoryAuthStorage();
	const hold = Promise.withResolvers<void>();
	const entered = Promise.withResolvers<string>();
	try {
		const { model, key } = wireModel(api, server.url.origin);
		authStorage.keys.setRuntime(model.provider, key);
		const settings = Settings.isolated({
			"session.maxCost": 1,
			"compaction.enabled": false,
			"providers.cacheWarming": "off",
			"retry.enabled": retry,
			"retry.baseDelayMs": 1,
		});
		const { session } = await createAgentSession(
			sessionOptions(dir, {
				authStorage,
				modelRegistry: new ModelRegistry(authStorage, dir.join("models.yml"), { settings }),
				settings,
				model,
				extensions: [
					pi => {
						pi.on("before_provider_request", async () => {
							trace.push("payload hook");
							if (phase === PHASES[2]) {
								// Engaged here, after the gates and the stream function's own check: the request parks on
								// the pause in its transport's dispatch hold, after the transport's first read of the guards.
								agentPauseGate.pause();
								entered.resolve("paused");
								return;
							}
							entered.resolve("payload hook");
							await hold.promise;
						});
					},
				],
			}),
		);
		// Every read of the cap from the first entry above on, the refusals among them, and the cap's notices.
		const reads: Array<{ after: string; refused: boolean }> = [];
		const check = session.costGate.check.bind(session.costGate);
		session.costGate.check = () => {
			const answer = check();
			reads.push({ after: trace.at(-1) ?? "start", refused: answer !== undefined });
			return answer;
		};
		let capNotices = 0;
		session.subscribe(event => {
			if (event.type === "notice" && event.source === "cost-gate" && event.level === "error") capNotices++;
		});
		try {
			await initializeExtensions(session, { reportSendError: () => {}, reportRuntimeError: () => {} });
			session.agent.addBeforeModelCall(() => {
				trace.push("later gate");
				return undefined;
			});
			// The request parks on the pause: the loop's dispatch hold waits for the gate to resume.
			const parked = Promise.withResolvers<string>();
			const waitUntilResumed = agentPauseGate.waitUntilResumed.bind(agentPauseGate);
			vi.spyOn(agentPauseGate, "waitUntilResumed").mockImplementation(signal => {
				parked.resolve("parked");
				return waitUntilResumed(signal);
			});
			const prompt = session.prompt("One short response").then(
				() => "prompt completed",
				error => String(error),
			);
			let capMessage: string | undefined;
			try {
				const first = phase === PHASES[2] ? "paused" : "payload hook";
				const raced = await Promise.race([entered.promise, prompt]);
				// A prompt that ends before its payload hook names why: the reply's error and what the request did.
				const last = session.agent.state.messages.at(-1);
				const lastError = last?.role === "assistant" ? last.errorMessage : undefined;
				const early = raced === first ? undefined : { trace, http: gotHttp, error: lastError };
				expect({ raced, early }).toEqual({ raced: first, early: undefined });
				if (phase === PHASES[2]) {
					// After the hook the request read the guards again (its transport's read, which passed), then
					// parked on the pause; it has not gone out.
					expect(await Promise.race([parked.promise, prompt])).toBe("parked");
					expect(agentPauseGate.paused).toBe(true);
				}
				expect(reads.filter(read => read.refused)).toEqual([]);
				expect(gotHttp).toEqual([]);
				expect(check()).toBeUndefined();
				if (phase !== PHASES[0]) {
					session.costGate.record(2);
					capMessage = check()?.message;
					expect(capMessage).toContain("Cost cap reached");
					trace.push("cap reached");
				}
			} finally {
				agentPauseGate.resume();
				hold.resolve();
				await prompt;
				await session.waitForIdle();
			}
			if (phase === PHASES[0]) {
				expect(trace.slice(0, 2)).toEqual(["later gate", "payload hook"]);
				expect(gotHttp.filter(line => line.startsWith("POST"))).toHaveLength(1);
				expect(session.costCapRefusal).toBeUndefined();
				return;
			}
			const last = [...session.agent.state.messages].reverse().find(message => message.role === "assistant") as
				| { errorMessage?: string; heldByModelCallGuard?: true; stopReason?: string }
				| undefined;
			expect({
				http: gotHttp,
				spent: session.costCapRefusal?.spent,
				stop: last?.stopReason,
				error: last?.errorMessage,
				held: last?.heldByModelCallGuard === true,
				capNotices,
				// One read refused the request, and nothing read the cap again to send it once more.
				refusedReadsAfterCap: reads.filter(read => read.after === "cap reached" && read.refused).length,
			}).toEqual({
				http: [],
				spent: 2,
				stop: "error",
				error: capMessage,
				held: true,
				capNotices: 1,
				refusedReadsAfterCap: 1,
			});
		} finally {
			agentPauseGate.resume();
			vi.restoreAllMocks();
			await session.dispose();
		}
	} finally {
		authStorage.close();
		await server.stop(true);
	}
});

const FALLBACK_PHASES = [
	"control: no cap crossed",
	"control: a 503 from the primary",
	"the cap crossed in the payload hook",
	"the primary cooled in the payload hook",
	"the cap crossed in the payload hook, and a second refusal before turn recovery",
] as const;

it.each([...FALLBACK_PHASES])("a session with a fallback route: %s", async phase => {
	using dir = TempDir.createSync("@pi-cost-cap-fallback-");
	const gotHttp: string[] = [];
	const hold = Promise.withResolvers<void>();
	const entered = Promise.withResolvers<string>();
	const server = Bun.serve({
		hostname: "127.0.0.1",
		port: 0,
		async fetch(request) {
			const body = (await request.json()) as { model: string };
			gotHttp.push(`${request.method} ${body.model}`);
			if (phase === FALLBACK_PHASES[1] && body.model === "primary") {
				return new Response(JSON.stringify({ error: { message: "Service Unavailable", type: "server_error" } }), {
					status: 503,
					headers: { "content-type": "application/json", "x-should-retry": "false" },
				});
			}
			return wireReply("openai-completions", body);
		},
	});
	const authStorage = createInMemoryAuthStorage();
	try {
		const row = (id: string) =>
			`      - {id: ${id}, name: ${id}, reasoning: false, input: [text], contextWindow: 4096, maxTokens: 1024, cost: {input: 0, output: 0, cacheRead: 0, cacheWrite: 0}}\n`;
		fs.writeFileSync(
			dir.join("models.yml"),
			`providers:\n  loopback:\n    baseUrl: ${new URL("/v1", server.url).href}\n    api: openai-completions\n    apiKey: loopback-test-key\n    models:\n${row("primary")}${row("fallback")}`,
		);
		const settings = Settings.isolated({
			"session.maxCost": 1,
			"compaction.enabled": false,
			"providers.cacheWarming": "off",
			"retry.enabled": true,
			"retry.baseDelayMs": 1,
			"retry.modelFallback": true,
			"retry.fallbackChains": { "loopback/primary": ["loopback/fallback"] },
		});
		const registry = new ModelRegistry(authStorage, dir.join("models.yml"), { settings });
		const primary = registry.find("loopback", "primary");
		expect(primary?.id).toBe("primary");
		const { session } = await createAgentSession(
			sessionOptions(dir, {
				authStorage,
				modelRegistry: registry,
				settings,
				model: primary!,
				extensions: [
					pi => {
						pi.on("before_provider_request", async () => {
							entered.resolve("payload hook");
							if (gotHttp.length > 0) return;
							if (phase === FALLBACK_PHASES[2] || phase === FALLBACK_PHASES[4]) await hold.promise;
							if (phase === FALLBACK_PHASES[3])
								registry.suppressSelector("loopback/primary", Date.now() + 3_600_000, "test");
						});
					},
				],
			}),
		);
		const events: string[] = [];
		let capNotices = 0;
		let second: ReturnType<typeof completeSimple> | undefined;
		session.subscribe(event => {
			if (event.type === "auto_retry_start" || event.type === "retry_fallback_applied") events.push(event.type);
			if (event.type === "notice" && event.source === "cost-gate" && event.level === "error") {
				capNotices++;
				// Before turn recovery reads the held reply, the tree's spend grows and another call in the session's
				// scope reads the cap: the session's latest refusal names another spend than the held reply's.
				if (phase === FALLBACK_PHASES[4] && capNotices === 1) {
					session.costGate.record(1);
					second = runInModelCallScope(session.agent.modelCallScope, () =>
						completeSimple(
							primary!,
							{ messages: [{ role: "user", content: "A second call", timestamp: Date.now() }] },
							{ apiKey: "loopback-test-key" },
						),
					);
				}
			}
		});
		let refusedReads = 0;
		const check = session.costGate.check.bind(session.costGate);
		session.costGate.check = () => {
			const answer = check();
			if (answer) refusedReads++;
			return answer;
		};
		try {
			await initializeExtensions(session, { reportSendError: () => {}, reportRuntimeError: () => {} });
			const prompt = session.prompt("One short response").then(
				() => "prompt completed",
				error => String(error),
			);
			try {
				expect(await Promise.race([entered.promise, prompt])).toBe("payload hook");
				if (phase === FALLBACK_PHASES[2] || phase === FALLBACK_PHASES[4]) {
					expect(gotHttp).toEqual([]);
					session.costGate.record(2);
				}
			} finally {
				hold.resolve();
				await prompt;
				await session.waitForIdle();
			}
			const observed = {
				http: gotHttp,
				model: session.model?.id,
				primaryCooling: registry.isSelectorSuppressed("loopback/primary"),
				fellBack: events.includes("retry_fallback_applied"),
				refusedReads,
				capNotices,
				refused: session.costCapRefusal?.spent,
			};
			if (phase === FALLBACK_PHASES[0]) {
				expect({ http: observed.http, events }).toEqual({ http: ["POST primary"], events: [] });
				return;
			}
			if (phase === FALLBACK_PHASES[1]) {
				// The row sees a fallback when one happens.
				expect({ http: observed.http.at(-1), fellBack: observed.fellBack }).toEqual({
					http: "POST fallback",
					fellBack: true,
				});
				return;
			}
			if (phase === FALLBACK_PHASES[3]) {
				// The cooldown guard held the request to the cooling primary: the turn goes on on the fallback.
				expect({
					http: observed.http,
					fellBack: observed.fellBack,
					refusedReads: observed.refusedReads,
					refused: observed.refused,
				}).toEqual({ http: ["POST fallback"], fellBack: true, refusedReads: 0, refused: undefined });
				return;
			}
			if (phase === FALLBACK_PHASES[4]) {
				const other = await second;
				expect({ held: other?.heldByModelCallGuard, error: other?.errorMessage }).toEqual({
					held: true,
					error: expect.stringContaining("spent $3.00"),
				});
				expect(session.costCapRefusal?.spent).toBe(3);
				expect({
					http: observed.http,
					model: observed.model,
					primaryCooling: observed.primaryCooling,
					events,
				}).toEqual({ http: [], model: "primary", primaryCooling: false, events: [] });
				return;
			}
			expect({ ...observed, events }).toEqual({
				http: [],
				model: "primary",
				primaryCooling: false,
				fellBack: false,
				refusedReads: 1,
				capNotices: 1,
				refused: 2,
				events: [],
			});
		} finally {
			await session.dispose();
		}
	} finally {
		authStorage.close();
		await server.stop(true);
	}
});

const CHAT = "POST /v1/chat/completions";
const EMBED = "POST /v1/embeddings";
const KEY = "loopback-key";

/** A capped session over a loopback server that answers chat and embeddings, with an embedding model beside it. */
async function scopeFixture(extensions?: SessionOptions["extensions"]) {
	const dir = TempDir.createSync("@pi-cost-cap-scope-");
	const authStorage = createInMemoryAuthStorage();
	const received: string[] = [];
	const server = Bun.serve({
		hostname: "127.0.0.1",
		port: 0,
		async fetch(request) {
			const line = `${request.method} ${new URL(request.url).pathname}`;
			received.push(line);
			const body = (await request.json()) as { model: string };
			if (line === EMBED) return Response.json({ model: body.model, data: [{ index: 0, embedding: [1] }] });
			return wireReply("openai-completions", body);
		},
	});
	const common = {
		provider: "openai",
		baseUrl: new URL("/v1", server.url).href,
		input: ["text"] as ["text"],
		contextWindow: 4096,
		cost: ZERO_COST,
		reasoning: false,
	};
	const model = buildModel({
		...common,
		api: "openai-completions",
		name: "Loopback",
		id: "loopback-chat",
		maxTokens: 1024,
	});
	const embedding = buildModel({
		...common,
		api: "openai-embeddings",
		name: "Loopback vector",
		id: "loopback-embed",
		kind: "embedding",
		maxTokens: null,
	});
	const settings = Settings.isolated({
		"session.maxCost": 1,
		"compaction.enabled": false,
		"providers.cacheWarming": "off",
		"retry.enabled": false,
	});
	authStorage.keys.setRuntime("openai", KEY);
	const close = async () => {
		authStorage.close();
		await server.stop(true);
		dir[Symbol.dispose]();
	};
	try {
		const { session } = await createAgentSession(
			sessionOptions(dir, {
				authStorage,
				modelRegistry: new ModelRegistry(authStorage, dir.join("models.yml"), { settings }),
				settings,
				model,
				extensions,
			}),
		);
		if (extensions) await initializeExtensions(session, { reportSendError: () => {}, reportRuntimeError: () => {} });
		return {
			session,
			model,
			embedding,
			received,
			async [Symbol.asyncDispose]() {
				try {
					await session.dispose();
				} finally {
					await close();
				}
			},
		};
	} catch (error) {
		await close();
		throw error;
	}
}

it("a capped session's cap holds its own scope's calls only: a standalone call and another scope's call go out unread", async () => {
	await using f = await scopeFixture();
	const send = () =>
		completeSimple(
			f.model,
			{ messages: [{ role: "user", content: "Outside the session", timestamp: Date.now() }] },
			{
				apiKey: KEY,
			},
		);
	expect(await send()).toMatchObject({ stopReason: "stop" });
	expect(f.received.splice(0)).toEqual([CHAT]);
	f.session.costGate.record(2);
	let reads = 0;
	const check = f.session.costGate.check.bind(f.session.costGate);
	f.session.costGate.check = () => {
		reads++;
		return check();
	};
	let capNotices = 0;
	f.session.subscribe(event => {
		if (event.type === "notice" && event.source === "cost-gate") capNotices++;
	});

	const foreign = await runInModelCallScope({}, send);
	const outside = await send();
	expect({
		foreign: foreign.stopReason,
		outside: outside.stopReason,
		error: outside.errorMessage,
		received: f.received.splice(0),
		reads,
		capNotices,
		refusal: f.session.costCapRefusal,
	}).toEqual({
		foreign: "stop",
		outside: "stop",
		error: undefined,
		received: [CHAT, CHAT],
		reads: 0,
		capNotices: 0,
		refusal: undefined,
	});

	// Control: the same call in the session's own scope is the session's, and its cap holds it.
	const own = await runInModelCallScope(f.session.agent.modelCallScope, send);
	expect({
		stop: own.stopReason,
		held: own.heldByModelCallGuard === true,
		received: f.received,
		refusal: f.session.costCapRefusal?.spent,
	}).toEqual({ stop: "error", held: true, received: [], refusal: 2 });
});

for (const crossCap of [false, true]) {
	it(
		crossCap
			? "an extension's embedding sends nothing when the cap is crossed while its key lookup waits"
			: "control: an extension's embedding and the chat request both send when the key lookup ends under the cap",
		async () => {
			const enteredKeyLookup = Promise.withResolvers<"key lookup">();
			const releaseKey = Promise.withResolvers<string>();
			// The embedding model, known once the fixture is built: the hook reads it only after the prompt starts.
			const side: { model?: Model<Api> } = {};
			let embeddingOutcome = "not started";
			await using f = await scopeFixture([
				pi => {
					pi.on("before_provider_request", async () => {
						try {
							await embed(
								side.model!,
								{ input: "side request from the payload hook", encodingFormat: "float" },
								{
									apiKey: () => {
										enteredKeyLookup.resolve("key lookup");
										return releaseKey.promise;
									},
								},
							);
							embeddingOutcome = "sent";
						} catch (error) {
							embeddingOutcome = String(error);
						}
					});
				},
			]);
			side.model = f.embedding;
			const prompt = f.session.prompt("Run the payload hook").then(
				() => "prompt finished",
				error => String(error),
			);
			try {
				expect(await Promise.race([enteredKeyLookup.promise, prompt])).toBe("key lookup");
				expect(f.received).toEqual([]);
				if (crossCap) {
					f.session.costGate.record(2);
					expect(f.session.costGate.check()?.spent).toBe(2);
				}
			} finally {
				releaseKey.resolve(KEY);
				await prompt;
				await f.session.waitForIdle();
			}
			if (!crossCap) {
				expect({ embeddingOutcome, received: f.received }).toEqual({
					embeddingOutcome: "sent",
					received: [EMBED, CHAT],
				});
				return;
			}
			expect({ embeddingOutcome, received: f.received, spent: f.session.costCapRefusal?.spent }).toEqual({
				embeddingOutcome: expect.stringContaining("Cost cap reached"),
				received: [],
				spent: 2,
			});
		},
	);
}

for (const crossCap of [false, true]) {
	it(
		crossCap
			? "a chat call whose transport wrapper waits while the cap is crossed sends nothing"
			: "control: a chat call whose transport wrapper waits under the cap sends",
		async () => {
			await using f = await scopeFixture();
			let wrappers = 0;
			const reply = await runInModelCallScope(f.session.agent.modelCallScope, () =>
				completeSimple(
					f.model,
					{ messages: [{ role: "user", content: "Hello", timestamp: Date.now() }] },
					{
						apiKey: KEY,
						// The caller's wrapper runs after the provider's own read of the guards, and before the transport's
						// send step.
						wrapTransport: next => async (input, init) => {
							wrappers++;
							await Promise.resolve();
							if (crossCap) f.session.costGate.record(2);
							return next(input, init);
						},
					},
				),
			);
			expect(wrappers).toBe(1);
			expect({
				posted: f.received,
				outcome: reply.stopReason,
				held: reply.heldByModelCallGuard === true,
				spent: f.session.costCapRefusal?.spent,
			}).toEqual(
				crossCap
					? { posted: [], outcome: "error", held: true, spent: 2 }
					: { posted: [CHAT], outcome: "stop", held: false, spent: undefined },
			);
		},
	);
}

// A caller's wrapper may rewrite the method, and `fetch` sends a `post` as a POST. The guard read it as supplied, so
// the request went out past a crossed cap with no refusal recorded.
for (const crossCap of [false, true]) {
	it(
		crossCap
			? "a chat call whose transport wrapper forwards a lowercase post sends nothing once the cap is crossed"
			: "control: a chat call whose transport wrapper forwards a lowercase post sends under the cap",
		async () => {
			await using f = await scopeFixture();
			let wrappers = 0;
			const reply = await runInModelCallScope(f.session.agent.modelCallScope, () =>
				completeSimple(
					f.model,
					{ messages: [{ role: "user", content: "Hello", timestamp: Date.now() }] },
					{
						apiKey: KEY,
						wrapTransport: next => async (input, init) => {
							wrappers++;
							await Promise.resolve();
							if (crossCap) f.session.costGate.record(2);
							return next(input, { ...init, method: "post" });
						},
					},
				),
			);
			expect(wrappers).toBe(1);
			expect({
				posted: f.received,
				outcome: reply.stopReason,
				held: reply.heldByModelCallGuard === true,
				spent: f.session.costCapRefusal?.spent,
			}).toEqual(
				crossCap
					? { posted: [], outcome: "error", held: true, spent: 2 }
					: { posted: [CHAT], outcome: "stop", held: false, spent: undefined },
			);
		},
	);
}
