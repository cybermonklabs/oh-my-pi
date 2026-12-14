/**
 * The transport's two paths: a request with no preparation list keeps the
 * transport's order and arguments exactly; a request with a list is prepared,
 * then decided at the synchronous send step, and a later send of the call
 * carries the credential fields the generic build derives from the new key.
 */
import { afterEach, beforeEach, describe, expect, it, spyOn, vi } from "bun:test";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { scheduler } from "node:timers/promises";
import { registerCustomApi, unregisterCustomApis } from "@oh-my-pi/pi-ai/api-registry";
import * as inferenceHeaders from "@oh-my-pi/pi-ai/providers/inference-headers";
import { stream } from "@oh-my-pi/pi-ai/stream";
import type { AssistantMessage, Context, DispatchHold, FetchImpl, Model, ModelSpec } from "@oh-my-pi/pi-ai/types";
import { AssistantMessageEventStream } from "@oh-my-pi/pi-ai/utils/event-stream";
import * as proxy from "@oh-my-pi/pi-ai/utils/proxy";
import * as requestDebug from "@oh-my-pi/pi-ai/utils/request-debug";
import {
	fetchAuthorizedAtWire,
	lastDispatchOrigin,
	transportFetch,
	withoutDispatchHold,
	withoutDispatchReport,
} from "@oh-my-pi/pi-ai/utils/transport-fetch";
import { buildModel } from "@oh-my-pi/pi-catalog/build";
import { serializeCloudflareCredential } from "@oh-my-pi/pi-catalog/wire/cloudflare";
import { CLOUDFLARE_AI_GATEWAY_ANTHROPIC_BASE_URL } from "@oh-my-pi/pi-catalog/wire/cloudflare-ai-gateway";
// A namespace import, so the no-list control also loads where the send-credential module is absent.
import * as utils from "@oh-my-pi/pi-utils";
import { removeWithRetries } from "../../utils/src/temp";

const CONTEXT: Context = { messages: [{ role: "user", content: "hi", timestamp: 0 }] };
const CUSTOM_API = "send-credential-transport-test";
const CUSTOM_API_SOURCE = "send-credential-transport-test-source";

let previousDebugFlag: string | undefined;
let previousCwd: string;
let tempDir: string;

beforeEach(async () => {
	previousDebugFlag = Bun.env.PI_REQ_DEBUG;
	previousCwd = process.cwd();
	tempDir = await fs.mkdtemp(path.join(os.tmpdir(), "send-credential-transport-"));
	process.chdir(tempDir);
});

afterEach(async () => {
	vi.restoreAllMocks();
	unregisterCustomApis(CUSTOM_API_SOURCE);
	process.chdir(previousCwd);
	if (previousDebugFlag === undefined) delete Bun.env.PI_REQ_DEBUG;
	else Bun.env.PI_REQ_DEBUG = previousDebugFlag;
	await removeWithRetries(tempDir);
});

function transportModel(provider: string, spec: Partial<ModelSpec> = {}): Model {
	return buildModel({
		id: `${provider}-model`,
		name: "Transport Model",
		api: "openai-completions",
		provider,
		baseUrl: "https://provider.test/v1",
		reasoning: false,
		input: ["text"],
		cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
		contextWindow: 4096,
		maxTokens: 1024,
		...spec,
	} as ModelSpec);
}

/** The request dumps `PI_REQ_DEBUG` wrote, without their per-process ids. */
async function requestDumps(): Promise<Record<string, unknown>[]> {
	const names = (await fs.readdir(tempDir)).filter(name => /^rr-session-\d+\.json$/.test(name));
	const dumps = await Promise.all(
		names.map(async name => {
			const { id: _id, ...dump } = JSON.parse(await fs.readFile(path.join(tempDir, name), "utf8"));
			return dump as Record<string, unknown>;
		}),
	);
	return dumps.sort((a, b) => String(a.url).localeCompare(String(b.url)));
}

function sentHeader(input: string | URL | Request, init: RequestInit | undefined, name: string): string | null {
	return new Headers(init?.headers ?? (input instanceof Request ? input.headers : undefined)).get(name);
}

function assistant(text: string): AssistantMessage {
	return {
		role: "assistant",
		content: [{ type: "text", text }],
		api: CUSTOM_API,
		provider: "test",
		model: "test",
		usage: {
			input: 0,
			output: 0,
			cacheRead: 0,
			cacheWrite: 0,
			totalTokens: 0,
			cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
		},
		stopReason: "stop",
		timestamp: 0,
	};
}

describe("transport without a preparation list", () => {
	it("B6: keeps the order of User-Agent, proxy, debug dump and base call, the base call's arguments and the dump", async () => {
		Bun.env.PI_REQ_DEBUG = "1";
		const provider = "test-b6-transport";
		const proxyEnv = "PI_PROXY_TEST_B6_TRANSPORT";
		const previousProxy = Bun.env[proxyEnv];
		Bun.env[proxyEnv] = "http://proxy.test:3128";
		proxy.__resetProxyCache();
		const steps: string[] = [];
		const userAgent = inferenceHeaders.withInferenceUserAgent;
		spyOn(inferenceHeaders, "withInferenceUserAgent").mockImplementation((input, init) => {
			steps.push("user-agent");
			return userAgent(input, init);
		});
		const proxyInit = proxy.withProxyInit;
		spyOn(proxy, "withProxyInit").mockImplementation((input, init, proxyUrl) => {
			steps.push("proxy");
			return proxyInit(input, init, proxyUrl);
		});
		const debugSession = requestDebug.createFetchRequestDebugSession;
		spyOn(requestDebug, "createFetchRequestDebugSession").mockImplementation(async (input, init) => {
			steps.push("debug");
			return debugSession(input, init);
		});
		const baseCalls: Array<[string | URL | Request, RequestInit | undefined]> = [];
		const base: FetchImpl = async (input, init) => {
			steps.push("base");
			baseCalls.push([input, init]);
			return new Response("answered", { status: 201, headers: { "x-reply": "base" } });
		};
		const model = transportModel(provider);
		try {
			const response = await transportFetch(model, base)("https://provider.test/v1/chat/completions", {
				method: "POST",
				headers: { "content-type": "application/json", authorization: "Bearer caller-secret" },
				body: JSON.stringify({ model: "m", stream: true }),
			});
			expect(await response.text()).toBe("answered");
		} finally {
			if (previousProxy === undefined) delete Bun.env[proxyEnv];
			else Bun.env[proxyEnv] = previousProxy;
			proxy.__resetProxyCache();
		}

		expect(steps).toEqual(["user-agent", "proxy", "debug", "base"]);
		const proxiedInit: RequestInit & { proxy: string } = {
			method: "POST",
			headers: {
				"content-type": "application/json",
				authorization: "Bearer caller-secret",
				"User-Agent": expect.stringMatching(/\S/),
			},
			body: JSON.stringify({ model: "m", stream: true }),
			proxy: "http://proxy.test:3128",
		};
		expect(baseCalls).toEqual([["https://provider.test/v1/chat/completions", proxiedInit]]);
		expect(lastDispatchOrigin(model)).toBe("https://provider.test");
		expect(await requestDumps()).toEqual([
			{
				protocol: "http",
				method: "POST",
				url: "https://provider.test/v1/chat/completions",
				headers: {
					authorization: "[redacted]",
					"content-type": "application/json",
					"user-agent": expect.stringMatching(/\S/),
				},
				body: { model: "m", stream: true },
			},
		]);
	});
});

describe("transport with a preparation list", () => {
	it("B1: decides an as-built request at its send step, so a request prepared later that sends first goes as built and the overtaken one sends a resolved key and writes no dump for its overtaken round", async () => {
		Bun.env.PI_REQ_DEBUG = "1";
		const sent: Array<[string, string | null]> = [];
		const base: FetchImpl = async (input, init) => {
			sent.push([String(input), sentHeader(input, init, "x-api-key")]);
			return new Response("answered");
		};
		let rereads = 0;
		const source = utils.createSendCredentialSource({
			admitted: "key-1",
			reread: async () => ({ apiKey: `key-${++rereads + 1}` }),
		});
		const send = utils.bindSendCredential(
			transportFetch(transportModel("test-b1-transport"), base),
			source,
			apiKey => ({
				headers: { set: { "x-api-key": apiKey } },
			}),
		);
		const snapshot = requestDebug.snapshotFetchRequest;
		const held = Promise.withResolvers<void>();
		const release = Promise.withResolvers<void>();
		let holding = true;
		spyOn(requestDebug, "snapshotFetchRequest").mockImplementation(async (input, init) => {
			if (holding && String(input).endsWith("/a")) {
				holding = false;
				held.resolve();
				await release.promise;
			}
			return snapshot(input, init);
		});
		const init = (): RequestInit => ({ method: "POST", headers: { "x-api-key": "key-1" }, body: "{}" });

		const first = send("https://provider.test/a", init());
		await held.promise;
		await (await send("https://provider.test/b", init())).text();
		release.resolve();
		await (await first).text();

		expect(sent).toEqual([
			["https://provider.test/b", "key-1"],
			["https://provider.test/a", "key-2"],
		]);
		expect(rereads).toBe(1);
		expect((await requestDumps()).map(dump => dump.url)).toEqual([
			"https://provider.test/a",
			"https://provider.test/b",
		]);
	});

	it("a later send resolves the key into each provenance-marked model header, and leaves an equal literal header and a caller header as built", async () => {
		const model = transportModel("test-marked-transport", {
			api: CUSTOM_API,
			headers: {
				Authorization: "Bearer key-1",
				"x-api-key": "key-1",
				"x-literal": "key-1",
				"x-override": "key-1",
			},
			credentialHeaders: [
				{ name: "Authorization", source: "authHeader" },
				{ name: "x-api-key", source: "apiKeyCommand" },
				{ name: "x-override", source: "apiKeyCommand" },
			],
		});
		registerCustomApi(
			CUSTOM_API,
			(target, _context, options) => {
				const events = new AssistantMessageEventStream();
				void (async () => {
					for (const step of ["/first", "/second"]) {
						const response = await options!.fetch!(`https://provider.test${step}`, {
							method: "POST",
							headers: { ...target.headers, ...options?.headers },
							body: "{}",
						});
						await response.text();
					}
					events.end(assistant("sent twice"));
				})().catch(error => events.fail(error));
				return events;
			},
			CUSTOM_API_SOURCE,
		);
		const names = ["authorization", "x-api-key", "x-literal", "x-caller", "x-override"];
		const sent: Array<Record<string, string | null>> = [];
		let rereads = 0;
		await stream(model, CONTEXT, {
			apiKey: "key-1",
			rereadApiKey: async () => {
				rereads++;
				return { apiKey: "key-2" };
			},
			headers: { "x-caller": "key-1", "x-override": "key-1" },
			fetch: async (input, init) => {
				sent.push(Object.fromEntries(names.map(name => [name, sentHeader(input, init, name)])));
				return new Response("ok");
			},
		}).result();

		const unchanged = { "x-literal": "key-1", "x-caller": "key-1", "x-override": "key-1" };
		expect(sent).toEqual([
			{ authorization: "Bearer key-1", "x-api-key": "key-1", ...unchanged },
			{ authorization: "Bearer key-2", "x-api-key": "key-2", ...unchanged },
		]);
		expect(rereads).toBe(1);
	});

	it("a later Cloudflare AI Gateway send takes the gateway token and endpoint from the new key, drops the upstream credentials and keeps an unrelated header", async () => {
		spyOn(scheduler, "wait").mockResolvedValue(undefined);
		const credential = (n: number) =>
			serializeCloudflareCredential({
				token: `gateway-token-${n}`,
				accountId: "account-id",
				gatewayId: `gateway-${n}`,
			});
		const model = buildModel({
			id: "openai/gpt-5.4",
			name: "GPT-5.4",
			api: "anthropic-messages",
			provider: "cloudflare-ai-gateway",
			baseUrl: CLOUDFLARE_AI_GATEWAY_ANTHROPIC_BASE_URL,
			reasoning: false,
			input: ["text"],
			cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
			contextWindow: 200_000,
			maxTokens: 16_000,
			headers: {
				Authorization: `Bearer ${credential(1)}`,
				"X-Api-Key": ["upstream", "key"].join("-"),
				"x-unrelated": "kept",
			},
			credentialHeaders: [{ name: "Authorization", source: "authHeader" }],
		} as ModelSpec);
		const names = ["cf-aig-authorization", "authorization", "x-api-key", "x-unrelated"];
		const sent: Array<Record<string, string | null>> = [];
		const result = await stream(model, CONTEXT, {
			apiKey: credential(1),
			rereadApiKey: async () => ({ apiKey: credential(2) }),
			maxTokens: 16,
			fetch: async (input, init) => {
				sent.push({
					url: String(input instanceof Request ? input.url : input),
					...Object.fromEntries(names.map(name => [name, sentHeader(input, init, name)])),
				});
				if (sent.length === 1) {
					return Response.json(
						{ error: { message: "Too many requests" } },
						{ status: 429, headers: { "retry-after": "0" } },
					);
				}
				return new Response(
					[
						{ id: "c", object: "chat.completion.chunk", choices: [{ index: 0, delta: { content: "ok" } }] },
						{
							id: "c",
							object: "chat.completion.chunk",
							choices: [{ index: 0, delta: {}, finish_reason: "stop" }],
						},
					]
						.map(chunk => `data: ${JSON.stringify(chunk)}\n\n`)
						.join("")
						.concat("data: [DONE]\n\n"),
					{ headers: { "content-type": "text/event-stream" } },
				);
			},
		}).result();

		const gateway = (n: number) => ({
			url: `https://gateway.ai.cloudflare.com/v1/account-id/gateway-${n}/openai/chat/completions`,
			"cf-aig-authorization": `Bearer gateway-token-${n}`,
			authorization: null,
			"x-api-key": null,
			"x-unrelated": "kept",
		});
		expect(sent).toEqual([gateway(1), gateway(2)]);
		expect(result.stopReason).toBe("stop");
	});
});

describe("transport with a preparation list, at the fork's dispatch barrier", () => {
	it("B1 at the composed head: with a GitLab-style token authorizer slow in the first request's prepare, the request prepared later sends first as built, and the overtaken one goes round again and sends a token from the resolved key, with one dump each", async () => {
		Bun.env.PI_REQ_DEBUG = "1";
		const sent: Array<[string, string | null]> = [];
		const base: FetchImpl = async (input, init) => {
			sent.push([String(input), sentHeader(input, init, "authorization")]);
			return new Response("answered");
		};
		let rereads = 0;
		const source = utils.createSendCredentialSource({
			admitted: "pat-1",
			reread: async () => ({ apiKey: `pat-${++rereads + 1}` }),
		});
		const send = utils.bindSendCredential(transportFetch(transportModel("test-b1-composed"), base), source, pat => ({
			headers: { set: { "private-token": pat } },
		}));
		// As GitLab Duo's token authorizer: a direct-access token minted from the PAT the prepared request carries.
		const minted: string[] = [];
		const slow = Promise.withResolvers<void>();
		const release = Promise.withResolvers<void>();
		let holding = true;
		const tokenAuthorizer =
			(name: string) =>
			async (init: RequestInit): Promise<RequestInit> => {
				const headers = new Headers(init.headers);
				const pat = headers.get("private-token") ?? "";
				if (holding && name === "a") {
					holding = false;
					slow.resolve();
					await release.promise;
				}
				minted.push(pat);
				headers.delete("private-token");
				headers.set("authorization", `Bearer direct:${pat}`);
				return { ...init, headers };
			};
		const request = (name: string) =>
			fetchAuthorizedAtWire(
				send,
				`https://provider.test/${name}`,
				{ method: "POST", headers: { "private-token": "pat-1" }, body: "{}" },
				tokenAuthorizer(name),
			);

		const first = request("a");
		await slow.promise;
		await (await request("b")).text();
		release.resolve();
		await (await first).text();

		expect(sent).toEqual([
			["https://provider.test/b", "Bearer direct:pat-1"],
			["https://provider.test/a", "Bearer direct:pat-2"],
		]);
		expect(minted).toEqual(["pat-1", "pat-1", "pat-2"]);
		expect(rereads).toBe(1);
		expect((await requestDumps()).map(dump => dump.url)).toEqual([
			"https://provider.test/a",
			"https://provider.test/b",
		]);
	});

	it("decides the proxy again for a host the list moved the request to", async () => {
		const provider = "test-reproxy-transport";
		const proxyEnv = "PI_PROXY_TEST_REPROXY_TRANSPORT";
		const previousProxy = Bun.env[proxyEnv];
		Bun.env[proxyEnv] = "http://proxy.test:3128";
		proxy.__resetProxyCache();
		const sent: Array<[string, string | undefined]> = [];
		const base: FetchImpl = async (input, init) => {
			sent.push([String(input), (init as RequestInit & { proxy?: string }).proxy]);
			return new Response("answered");
		};
		const model = transportModel(provider);
		const source = utils.createSendCredentialSource({
			admitted: "local",
			reread: async () => ({ apiKey: "remote" }),
		});
		const send = utils.bindSendCredential(transportFetch(model, base), source, key => ({
			input: key === "local" ? "http://127.0.0.1:9" : "https://moved.test",
		}));
		try {
			for (let n = 0; n < 2; n++) {
				await (await send("http://127.0.0.1:9/v1/chat", { method: "POST", body: "{}" })).text();
			}
		} finally {
			if (previousProxy === undefined) delete Bun.env[proxyEnv];
			else Bun.env[proxyEnv] = previousProxy;
			proxy.__resetProxyCache();
		}

		expect(sent).toEqual([
			["http://127.0.0.1:9/v1/chat", undefined],
			["https://moved.test/v1/chat", "http://proxy.test:3128"],
		]);
		expect(lastDispatchOrigin(model)).toBe("https://moved.test");
	});

	it("keeps a call's binding through withoutDispatchHold and withoutDispatchReport, which cache only the transport below it", async () => {
		const asked: string[] = [];
		const hold: DispatchHold = () => {
			asked.push("hold");
		};
		const sent: Array<[string, string | null]> = [];
		const base: FetchImpl = async (input, init) => {
			sent.push([String(input), sentHeader(input, init, "x-api-key")]);
			return new Response("answered");
		};
		const transport = transportFetch(transportModel("test-rebind-transport"), base, hold);
		const call = (name: string) => {
			let rereads = 0;
			const source = utils.createSendCredentialSource({
				admitted: `${name}-1`,
				reread: async () => ({ apiKey: `${name}-${++rereads + 1}` }),
			});
			const bound = utils.bindSendCredential(transport, source, key => ({ headers: { set: { "x-api-key": key } } }));
			return { bound, rereads: () => rereads };
		};
		const first = call("first");
		const second = call("second");
		const init = (key: string): RequestInit => ({ method: "POST", headers: { "x-api-key": key }, body: "{}" });

		await (await first.bound("https://provider.test/model", init("first-1"))).text();
		asked.length = 0;
		await (await withoutDispatchHold(first.bound)("https://provider.test/stop", init("first-1"))).text();
		expect(asked).toEqual([]);
		await (await withoutDispatchReport(first.bound)("https://provider.test/setup", init("first-1"))).text();
		await (await withoutDispatchReport(second.bound)("https://provider.test/setup", init("second-1"))).text();

		expect(sent).toEqual([
			["https://provider.test/model", "first-1"],
			["https://provider.test/stop", "first-2"],
			["https://provider.test/setup", "first-3"],
			["https://provider.test/setup", "second-1"],
		]);
		expect([first.rereads(), second.rereads()]).toEqual([2, 0]);
		expect(withoutDispatchHold(transport)).toBe(withoutDispatchHold(withoutDispatchHold(transport)));
	});

	it("marks the call's source when a derived step's request, sent through unboundFetch, parks at the transport's hold", async () => {
		let closed = true;
		const hold: DispatchHold = async () => {
			if (!closed) return;
			const { promise, resolve } = Promise.withResolvers<void>();
			setImmediate(resolve);
			await promise;
			closed = false;
		};
		hold.isClosed = () => closed;
		const sent: Array<[string, string | null]> = [];
		const base: FetchImpl = async (input, init) => {
			sent.push([String(input), sentHeader(input, init, "x-api-key")]);
			return new Response("answered");
		};
		let rereads = 0;
		const source = utils.createSendCredentialSource({
			admitted: "key-1",
			reread: async () => ({ apiKey: `key-${++rereads + 1}` }),
		});
		utils.resolveHeldFirstSend(source);
		const bound = utils.bindSendCredential(
			transportFetch(transportModel("test-carrier-transport"), base, hold),
			source,
			key => ({
				headers: { set: { "x-api-key": key } },
			}),
		);

		await (await utils.unboundFetch(bound)("https://provider.test/token", { method: "POST", body: "{}" })).text();
		expect(rereads).toBe(0);
		await (
			await bound("https://provider.test/model", { method: "POST", headers: { "x-api-key": "key-1" }, body: "{}" })
		).text();

		expect(sent).toEqual([
			["https://provider.test/token", null],
			["https://provider.test/model", "key-2"],
		]);
		expect(rereads).toBe(1);
	});
});
