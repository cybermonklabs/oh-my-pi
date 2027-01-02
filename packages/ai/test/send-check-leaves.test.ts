import { afterEach, describe, expect, it, vi } from "bun:test";
import * as fs from "node:fs/promises";
import * as https from "node:https";
import type * as net from "node:net";
import * as os from "node:os";
import * as path from "node:path";
import { registerCustomApi, unregisterCustomApis } from "@oh-my-pi/pi-ai/api-registry";
import { setProviderHooks } from "@oh-my-pi/pi-ai/provider-hooks";
import { AnthropicMessagesClient } from "@oh-my-pi/pi-ai/providers/anthropic-client";
import type { MessageCreateParamsStreaming } from "@oh-my-pi/pi-ai/providers/anthropic-wire";
import { clearAwsCredentialCache } from "@oh-my-pi/pi-ai/providers/aws-credentials";
import { __resetVertexTokenCache } from "@oh-my-pi/pi-ai/providers/google-auth";
import { createAwsAuthenticatedFetch } from "@oh-my-pi/pi-ai/providers/aws-fetch";
import { coworkFetch } from "@oh-my-pi/pi-ai/providers/cowork-fetch";
import { clearGitLabDuoDirectAccessCache, getGitLabDuoModels } from "@oh-my-pi/pi-ai/providers/gitlab-duo";
import {
	observeSocketOpensForTesting,
	ResponsesWebSocketConnection,
} from "@oh-my-pi/pi-ai/providers/responses-websocket-connection";
import { stream, streamSimple, streamSimpleWithPolicy } from "@oh-my-pi/pi-ai/stream";
import type { Api, AssistantMessage, Context, FetchImpl, Model, SimpleStreamOptions } from "@oh-my-pi/pi-ai/types";
import { AssistantMessageEventStream } from "@oh-my-pi/pi-ai/utils/event-stream";
import { type SendPolicy, SendRefusedError, UnownedTransportError } from "@oh-my-pi/pi-ai/utils/send-policy";
import { credentialFetch, fetchOwnedBy, ownedFetch, transportFetch } from "@oh-my-pi/pi-ai/utils/transport-fetch";
import * as TransportFetchModule from "@oh-my-pi/pi-ai/utils/transport-fetch";
import { buildModel } from "@oh-my-pi/pi-catalog/build";
import { GetUserJwtResponseSchema } from "@oh-my-pi/pi-catalog/discovery/devin-proto";
import { create, toBinary } from "@oh-my-pi/pi-catalog/discovery/protobuf";
import { getBundledModel } from "@oh-my-pi/pi-catalog/models";
import { FetchRefusedError, fetchWithRetry } from "@oh-my-pi/pi-utils";
import { sse, textEvents } from "./fixtures/openai-responses-server";
import { withEnv } from "./helpers";
import { BEDROCK_TEST_CONTEXT, bedrockTestModel } from "./helpers/bedrock-stream";
import { testModel } from "./helpers/uai7";

// Self-signed for `localhost` and 127.0.0.1, as in cowork-fetch-upload-error.test.ts. The Cowork transport sends the
// URL host as TLS SNI, so requests name `localhost` as the server.
const LOCALHOST_CERT = `-----BEGIN CERTIFICATE-----
MIIBeDCCAR6gAwIBAgIUUwabqd3Od7EpG/ATV629mXWtBsQwCgYIKoZIzj0EAwIw
FDESMBAGA1UEAwwJbG9jYWxob3N0MB4XDTI2MTEwOTE1NTk1NFoXDTM2MTEwNjE1
NTk1NFowFDESMBAGA1UEAwwJbG9jYWxob3N0MFkwEwYHKoZIzj0CAQYIKoZIzj0D
AQcDQgAEjvF5z4aomNL5GdUqnM1yLEgQiM8Sb/rJibj0fLBNbmM5oDcTdGJUntrZ
v9WW+eG3c+/Lq/igRBtMkdavU/07mqNOMEwwHQYDVR0OBBYEFHDpHVV9wIE8Gl5X
+mockv/85YhmMA8GA1UdEwEB/wQFMAMBAf8wGgYDVR0RBBMwEYIJbG9jYWxob3N0
hwR/AAABMAoGCCqGSM49BAMCA0gAMEUCIQCmy4ctVfbwjBvnX4Gugym8ufhGvFcs
3sWcUOIn65HLZwIgVJ2ME54BhenZsJFj3IrVgK0VIzlc56Vu4sMYxrf5Mak=
-----END CERTIFICATE-----`;
const LOCALHOST_KEY = `-----BEGIN PRIVATE KEY-----
MIGHAgEAMBMGByqGSM49AgEGCCqGSM49AwEHBG0wawIBAQQgoH/zLt4tzIx+JpyO
SjEUvLUB4G73eBx89eXc4f103WmhRANCAASO8XnPhqiY0vkZ1SqczXIsSBCIzxJv
+smJuPR8sE1uYzmgNxN0YlSe2tm/1Zb54bdz78ur+KBEG0yR1q9T/Tua
-----END PRIVATE KEY-----`;
const TLS = { ca: LOCALHOST_CERT, serverName: "localhost" };

const cleanups: (() => unknown)[] = [];
afterEach(async () => {
	vi.restoreAllMocks();
	observeSocketOpensForTesting(undefined);
	for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});

/**
 * The token sentinel. `check` is a request's send check: each call that lets the request go mints one token, which
 * lapses at the next microtask. `spend(kind)` is a primitive (a fetch call, `https.request`, a socket's construction,
 * a frame's send): it spends a live token, or counts a send that no check let go in its own step. A check with any
 * await between it and the primitive leaves the primitive no token.
 */
function sentinel(refuse: () => boolean = () => false) {
	const counts = { checks: 0, refused: 0, sent: {} as Record<string, number>, unchecked: 0 };
	let tokens = 0;
	return {
		counts,
		check: (): void => {
			counts.checks++;
			if (refuse()) {
				counts.refused++;
				throw new FetchRefusedError("refused by the test's send check");
			}
			tokens++;
			queueMicrotask(() => {
				tokens = 0;
			});
		},
		spend: (kind: string): void => {
			counts.sent[kind] = (counts.sent[kind] ?? 0) + 1;
			if (tokens > 0) tokens--;
			else counts.unchecked++;
		},
	};
}
type Sentinel = ReturnType<typeof sentinel>;

/**
 * A send policy whose `admit` asks `check` (a sentinel's, say) and whose `admitCredential` asks `credential`; a refusal
 * `check` throws is recorded, so every later `admit` throws it.
 */
function testPolicy(check: () => void, credential: () => void = () => {}): SendPolicy {
	let refusal: SendRefusedError | undefined;
	const policy: SendPolicy = {
		admit: () => {
			if (refusal) throw refusal;
			try {
				check();
			} catch (error) {
				policy.refuse(new SendRefusedError(error instanceof Error ? error.message : String(error)));
			}
		},
		admitCredential: credential,
		refuse: error => {
			refusal ??= error;
			throw refusal;
		},
		refusal: () => refusal,
	};
	return policy;
}

/** The global fetch as the primitive: each call spends a token, then goes to the loopback server. */
function spyGlobalFetch(s: Sentinel): void {
	const real = globalThis.fetch;
	vi.spyOn(globalThis, "fetch").mockImplementation(((input: string | URL | Request, init?: RequestInit) => {
		s.spend("fetch");
		return real(input, init);
	}) as unknown as typeof fetch);
}

/** A loopback HTTP server; `hits` has the path of each request it got. */
function httpServer(respond: (request: Request, hit: number) => Response = () => new Response("ok")) {
	const hits: string[] = [];
	const server = Bun.serve({
		hostname: "127.0.0.1",
		port: 0,
		fetch: request => {
			hits.push(new URL(request.url).pathname);
			return respond(request, hits.length);
		},
	});
	cleanups.push(() => server.stop(true));
	return { url: `http://127.0.0.1:${server.port}`, hits };
}

/** A fetch whose call is the primitive: it spends a token, then goes to the loopback server. */
function primitiveFetch(s: Sentinel, kind = "fetch"): FetchImpl {
	return (input, init) => {
		s.spend(kind);
		return fetch(input, init);
	};
}

const anthropic = {
	api: "anthropic-messages",
	provider: "anthropic",
	baseUrl: "https://anthropic.invalid",
} as unknown as Model<Api>;
const openai = { api: "openai-responses", provider: "openai", baseUrl: "http://127.0.0.1" } as unknown as Model<Api>;

describe("the Cowork transport under transportFetch's send check", () => {
	/** A loopback TLS server that answers each request with `ok`; `hits` counts the requests it got. */
	async function tlsServer() {
		const counts = { hits: 0 };
		const server = https.createServer({ cert: LOCALHOST_CERT, key: LOCALHOST_KEY }, (request, response) => {
			counts.hits++;
			request.resume();
			request.on("end", () => response.end("ok"));
		});
		const listening = Promise.withResolvers<void>();
		server.once("error", listening.reject);
		server.listen(0, "127.0.0.1", () => listening.resolve());
		await listening.promise;
		cleanups.push(() => server.close());
		return { url: `https://127.0.0.1:${(server.address() as net.AddressInfo).port}/v1/messages`, counts };
	}

	/** `https.request` as the primitive: each call spends a token, then opens the real request. */
	function spyHttpsRequest(s: Sentinel): void {
		const real = https.request.bind(https) as (...args: unknown[]) => unknown;
		vi.spyOn(https, "request").mockImplementation(((...args: unknown[]) => {
			s.spend("https.request");
			return real(...args);
		}) as unknown as typeof https.request);
	}

	const post = (fetchImpl: FetchImpl, url: string) =>
		fetchImpl(url, {
			method: "POST",
			headers: { "content-type": "application/json" },
			body: "{}",
			tls: TLS,
		} as RequestInit);

	it("opens a loaded transport's request in the step the check lets it go; a refusal opens none", async () => {
		await withEnv({ PI_REQ_DEBUG: undefined }, async () => {
			const server = await tlsServer();
			let refuse = false;
			const s = sentinel(() => refuse);
			spyHttpsRequest(s);
			const fetchImpl = transportFetch(anthropic, undefined, s.check);
			// The first request may load the transport; the second finds it loaded.
			for (let turn = 0; turn < 2; turn++) expect(await (await post(fetchImpl, server.url)).text()).toBe("ok");
			refuse = true;
			await expect(post(fetchImpl, server.url)).rejects.toBeInstanceOf(FetchRefusedError);
			expect({ ...s.counts, hits: server.counts.hits }).toEqual({
				checks: 3,
				refused: 1,
				sent: { "https.request": 2 },
				unchecked: 0,
				hits: 2,
			});
		});
	});

	it("opens a cold transport's request after its import, in the step the check lets it go", async () => {
		await withEnv({ PI_REQ_DEBUG: undefined }, async () => {
			const server = await tlsServer();
			const s = sentinel();
			spyHttpsRequest(s);
			// A module instance of its own, so its Cowork transport is not loaded yet: a static import shares the loaded
			// instance. The specifier is a variable so the type checker does not resolve the query.
			const specifier = "../src/utils/transport-fetch.ts?cold-cowork";
			const cold = (await import(specifier)) as typeof TransportFetchModule;
			expect(await (await post(cold.transportFetch(anthropic, undefined, s.check), server.url)).text()).toBe("ok");
			expect({ ...s.counts, hits: server.counts.hits }).toEqual({
				checks: 1,
				refused: 0,
				sent: { "https.request": 1 },
				unchecked: 0,
				hits: 1,
			});
		});
	});

	it("control: the sentinel counts a request opened after a yield, or with no check, as unchecked", async () => {
		await withEnv({ PI_REQ_DEBUG: undefined }, async () => {
			const server = await tlsServer();
			const s = sentinel();
			spyHttpsRequest(s);
			const yielding: FetchImpl = async (input, init) => {
				await Promise.resolve();
				return coworkFetch(input, init);
			};
			expect(await (await post(transportFetch(anthropic, yielding, s.check), server.url)).text()).toBe("ok");
			expect(await (await post(transportFetch(anthropic, undefined), server.url)).text()).toBe("ok");
			expect({ ...s.counts, hits: server.counts.hits }).toEqual({
				checks: 1,
				refused: 0,
				sent: { "https.request": 2 },
				unchecked: 2,
				hits: 2,
			});
		});
	});

	it.each([
		{ branch: "a request with a proxy", init: { proxy: "http://127.0.0.1:9" } },
		{ branch: "a body it cannot send", init: { body: new Blob(["{}"]) } },
	])("hands $branch to the global fetch in the step the check lets it go", async ({ init }) => {
		await withEnv({ PI_REQ_DEBUG: undefined }, async () => {
			let refuse = false;
			const s = sentinel(() => refuse);
			// The global fetch is the primitive here; it answers without the network, as the proxy is not real.
			vi.spyOn(globalThis, "fetch").mockImplementation((async () => {
				s.spend("fetch");
				return new Response("ok");
			}) as unknown as typeof fetch);
			const fetchImpl = transportFetch(anthropic, undefined, s.check);
			const send = () =>
				fetchImpl("https://127.0.0.1:9/v1/messages", {
					method: "POST",
					headers: { "content-type": "application/json" },
					body: "{}",
					...init,
				} as RequestInit);
			expect(await (await send()).text()).toBe("ok");
			refuse = true;
			await expect(send()).rejects.toBeInstanceOf(FetchRefusedError);
			expect(s.counts).toEqual({ checks: 2, refused: 1, sent: { fetch: 1 }, unchecked: 0 });
		});
	});
});

describe("transportFetch and ownedFetch as guarded leaves", () => {
	it("a checked request does not follow a redirect: the 3xx is its response, and no request reaches the target", async () => {
		const target = httpServer();
		const origin = httpServer(() => new Response(null, { status: 307, headers: { location: `${target.url}/v1/x` } }));
		const s = sentinel();
		const fetchImpl = transportFetch(openai, primitiveFetch(s), s.check);
		const response = await fetchImpl(`${origin.url}/v1/responses`, { method: "POST", body: "{}" });
		// The global fetch is the primitive of a policy's own builds; it is read when they are built.
		spyGlobalFetch(s);
		const policy = testPolicy(s.check);
		const owned = transportFetch(openai, undefined, undefined, undefined, undefined, undefined, undefined, policy);
		const ownedResponse = await owned(`${origin.url}/v1/responses`, { method: "POST", body: "{}" });
		const direct = await ownedFetch(policy)(`${origin.url}/summarize`, { method: "POST", body: "{}" });
		expect([response.status, ownedResponse.status, direct.status]).toEqual([307, 307, 307]);
		expect([origin.hits.length, target.hits.length]).toEqual([3, 0]);
		expect(s.counts).toEqual({ checks: 3, refused: 0, sent: { fetch: 3 }, unchecked: 0 });
	});

	it("control: a request without a check follows the redirect to the target", async () => {
		const target = httpServer();
		const origin = httpServer(() => new Response(null, { status: 307, headers: { location: `${target.url}/v1/x` } }));
		const unchecked = transportFetch(openai, fetch);
		const response = await unchecked(`${origin.url}/v1/responses`, { method: "POST", body: "{}" });
		expect([response.status, origin.hits.length, target.hits.length]).toEqual([200, 1, 1]);
	});

	it("checks after the hold releases: a route that cannot read joins while held, and nothing is sent", async () => {
		const server = httpServer();
		let refuse = false;
		const s = sentinel(() => refuse);
		const held = Promise.withResolvers<void>();
		const reached = Promise.withResolvers<void>();
		let asks = 0;
		const hold = () => {
			if (asks++ > 0) return undefined;
			reached.resolve();
			return held.promise;
		};
		const fetchImpl = transportFetch(openai, primitiveFetch(s), s.check, undefined, hold);
		const refused = fetchImpl(`${server.url}/v1/responses`, { method: "POST", body: "{}" });
		await reached.promise;
		refuse = true;
		held.resolve();
		await expect(refused).rejects.toBeInstanceOf(FetchRefusedError);
		refuse = false;
		expect(await (await fetchImpl(`${server.url}/v1/responses`, { method: "POST", body: "{}" })).text()).toBe("ok");
		expect({ ...s.counts, hits: server.hits.length }).toEqual({
			checks: 2,
			refused: 1,
			sent: { fetch: 1 },
			unchecked: 0,
			hits: 1,
		});
	});

	it("checks each retry of fetchWithRetry in its own step, and a refused retry is not sent or tried again", async () => {
		const server = httpServer((_request, hit) => new Response("busy", { status: hit === 1 ? 503 : 200 }));
		const failing = httpServer(() => new Response("busy", { status: 503 }));
		// The first three checks let the request go: both attempts to `server`, then the first to `failing`.
		let asked = 0;
		const s = sentinel(() => asked++ >= 3);
		const fetchImpl = transportFetch(openai, primitiveFetch(s), s.check);
		const send = (url: string) =>
			fetchWithRetry(`${url}/v1/responses`, {
				method: "POST",
				body: "{}",
				maxAttempts: 3,
				defaultDelayMs: 0,
				fetch: fetchImpl,
			});
		expect((await send(server.url)).status).toBe(200);
		await expect(send(failing.url)).rejects.toBeInstanceOf(FetchRefusedError);
		expect({ ...s.counts, hits: [server.hits.length, failing.hits.length] }).toEqual({
			checks: 4,
			refused: 1,
			sent: { fetch: 3 },
			unchecked: 0,
			hits: [2, 1],
		});
	});

	it("credential requests skip the inference check; the signed request takes it after signing", async () => {
		const server = httpServer(request =>
			new URL(request.url).pathname === "/creds"
				? Response.json({
						AccessKeyId: "AKID",
						SecretAccessKey: "secret",
						Token: "token",
						Expiration: "2099-01-01T00:00:00Z",
					})
				: new Response("ok"),
		);
		const tmp = await fs.mkdtemp(path.join(os.tmpdir(), "send-check-aws-"));
		cleanups.push(() => fs.rm(tmp, { recursive: true, force: true }));
		await Bun.write(`${tmp}/config`, "");
		await Bun.write(`${tmp}/credentials`, "");
		await withEnv(
			{
				AWS_ACCESS_KEY_ID: undefined,
				AWS_SECRET_ACCESS_KEY: undefined,
				AWS_SESSION_TOKEN: undefined,
				AWS_PROFILE: undefined,
				AWS_WEB_IDENTITY_TOKEN_FILE: undefined,
				AWS_ROLE_ARN: undefined,
				AWS_CONTAINER_CREDENTIALS_RELATIVE_URI: undefined,
				AWS_CONTAINER_AUTHORIZATION_TOKEN_FILE: undefined,
				AWS_CONTAINER_CREDENTIALS_FULL_URI: `${server.url}/creds`,
				AWS_CONTAINER_AUTHORIZATION_TOKEN: "container-token",
				AWS_EC2_METADATA_DISABLED: "true",
				AWS_CONFIG_FILE: `${tmp}/config`,
				AWS_SHARED_CREDENTIALS_FILE: `${tmp}/credentials`,
			},
			async () => {
				clearAwsCredentialCache();
				let refuse = false;
				const s = sentinel(() => refuse);
				const signed = createAwsAuthenticatedFetch({
					service: "bedrock-mantle",
					region: "us-east-1",
					fetch: transportFetch(openai, primitiveFetch(s), s.check),
				});
				const send = () => signed(`${server.url}/v1/responses`, { method: "POST", body: "{}" });
				expect(await (await send()).text()).toBe("ok");
				clearAwsCredentialCache();
				refuse = true;
				await expect(send()).rejects.toBeInstanceOf(FetchRefusedError);
				clearAwsCredentialCache();
				// The credential lookups went out unchecked (spent no token); one inference request went, checked.
				expect(server.hits).toEqual(["/creds", "/v1/responses", "/creds"]);
				expect(s.counts).toEqual({ checks: 2, refused: 1, sent: { fetch: 3 }, unchecked: 2 });
			},
		);
	});

	it("credentialFetch builds the same transport without its checks; any other fetch is returned as it is", async () => {
		const server = httpServer();
		const s = sentinel(() => true);
		const raw = primitiveFetch(s);
		const credentials = credentialFetch(transportFetch(openai, raw, s.check));
		expect(await (await credentials(`${server.url}/creds`)).text()).toBe("ok");
		expect(credentialFetch(raw)).toBe(raw);
		expect({ ...s.counts, hits: server.hits.length }).toEqual({
			checks: 0,
			refused: 0,
			sent: { fetch: 1 },
			unchecked: 1,
			hits: 1,
		});
	});

	it("ownedFetch asks the policy in the step it calls fetch; a refusal sends nothing, is recorded and ends the rest", async () => {
		const server = httpServer();
		let refuse = false;
		const s = sentinel(() => refuse);
		spyGlobalFetch(s);
		const policy = testPolicy(s.check);
		const direct = ownedFetch(policy);
		expect(await (await direct(`${server.url}/summarize`, { method: "POST", body: "{}" })).text()).toBe("ok");
		refuse = true;
		await expect(direct(`${server.url}/summarize`, { method: "POST", body: "{}" })).rejects.toBeInstanceOf(
			SendRefusedError,
		);
		refuse = false;
		// The recorded refusal: the policy is not asked again, and nothing goes.
		const refusal = policy.refusal();
		expect(refusal).toBeInstanceOf(SendRefusedError);
		await expect(direct(`${server.url}/summarize`, { method: "POST", body: "{}" })).rejects.toBe(refusal);
		expect({ ...s.counts, hits: server.hits.length }).toEqual({
			checks: 2,
			refused: 1,
			sent: { fetch: 1 },
			unchecked: 0,
			hits: 1,
		});
	});

	it("under a policy a fetch it does not own is refused and never called; control: without a policy it is called", async () => {
		const server = httpServer();
		let calls = 0;
		const raw: FetchImpl = (input, init) => {
			calls++;
			return fetch(input, init);
		};
		const send = (fetchImpl: FetchImpl) => fetchImpl(`${server.url}/v1/responses`, { method: "POST", body: "{}" });
		const other = testPolicy(() => {});
		const foreign = transportFetch(openai, undefined, undefined, undefined, undefined, undefined, undefined, other);
		for (const fetchImpl of [raw, foreign]) {
			const policy = testPolicy(() => {});
			await expect(
				send(transportFetch(openai, fetchImpl, undefined, undefined, undefined, undefined, undefined, policy)),
			).rejects.toBeInstanceOf(UnownedTransportError);
			await expect(send(ownedFetch(policy, fetchImpl))).rejects.toBeInstanceOf(UnownedTransportError);
			expect(policy.refusal()).toBeInstanceOf(UnownedTransportError);
		}
		expect([calls, server.hits.length]).toEqual([0, 0]);
		expect(await (await send(transportFetch(openai, raw))).text()).toBe("ok");
		expect([calls, server.hits.length]).toEqual([1, 1]);
	});

	it("a policy's credential view asks admitCredential, not admit, and the build's own requests ask admit", async () => {
		const server = httpServer();
		const asked: string[] = [];
		const s = sentinel();
		spyGlobalFetch(s);
		const policy = testPolicy(
			() => {
				asked.push("admit");
				s.check();
			},
			() => asked.push("credential"),
		);
		const owned = transportFetch(openai, undefined, undefined, undefined, undefined, undefined, undefined, policy);
		expect(await (await credentialFetch(owned)(`${server.url}/creds`)).text()).toBe("ok");
		expect(await (await owned(`${server.url}/v1/responses`, { method: "POST", body: "{}" })).text()).toBe("ok");
		expect(asked).toEqual(["credential", "admit"]);
		expect(server.hits).toEqual(["/creds", "/v1/responses"]);
		// The credential lookup spent no token: it is not an inference send.
		expect(s.counts).toEqual({ checks: 1, refused: 0, sent: { fetch: 2 }, unchecked: 1 });
	});

	it("fetchOwnedBy: a build with the policy, its extension and ownedFetch are owned; a build without it, another policy's, its credential view and a raw fetch are not", () => {
		const raw: FetchImpl = async () => new Response("ok");
		const policy = testPolicy(() => {});
		const owned = transportFetch(openai, undefined, undefined, undefined, undefined, undefined, undefined, policy);
		const owns = [
			owned,
			transportFetch(openai, owned, () => {}),
			transportFetch(openai, owned, undefined, undefined, undefined, undefined, undefined, policy),
			ownedFetch(policy),
			transportFetch(openai, raw, () => {}),
			transportFetch(
				openai,
				undefined,
				undefined,
				undefined,
				undefined,
				undefined,
				undefined,
				testPolicy(() => {}),
			),
			credentialFetch(owned),
			raw,
			undefined,
		].map(fetchImpl => fetchOwnedBy(fetchImpl, policy));
		expect(owns).toEqual([true, true, true, true, false, false, false, false, false]);
	});
});

describe("a provider's credential lookups beside its checked request", () => {
	/** The metadata server's token path; google-auth.ts takes its host from the environment. */
	const METADATA_TOKEN_PATH = "/computeMetadata/v1/instance/service-accounts/default/token";
	const hello: Context = { messages: [{ role: "user", content: "Hello", timestamp: 0 }] };
	const GITLAB_DIRECT_ACCESS_URL = "https://gitlab.com/api/v4/ai/third_party_agents/direct_access";
	const DEVIN_USER_JWT_URL = "https://server.codeium.com/exa.auth_pb.AuthService/GetUserJwt";
	const gitLabDuoCodex = getGitLabDuoModels().find(model => model.id === "duo-chat-gpt-5-codex") as Model<Api>;
	/** A Devin model; with `modelRouter`, its request first asks AssignModel, which carries the router prompt. */
	const devin = (modelRouter: boolean) =>
		buildModel({
			id: "devin-test",
			name: "Devin Test",
			api: "devin-agent",
			provider: "devin",
			baseUrl: "https://server.codeium.com",
			requestModelId: modelRouter ? "adaptive" : "claude-sonnet-4-5",
			reasoning: false,
			input: ["text"],
			cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
			contextWindow: 200_000,
			maxTokens: 64_000,
			compat: { modelRouter },
		}) as Model<Api>;
	const vertexClaude = buildModel({
		id: "claude-sonnet-4@20250514",
		name: "Claude Sonnet 4",
		api: "anthropic-messages",
		provider: "google-vertex",
		baseUrl:
			"https://{location}-aiplatform.googleapis.com/v1/projects/{project}/locations/{location}/publishers/anthropic/models/claude-sonnet-4@20250514:streamRawPredict",
		reasoning: true,
		input: ["text", "image"],
		cost: { input: 3, output: 15, cacheRead: 0.3, cacheWrite: 3.75 },
		contextWindow: 200_000,
		maxTokens: 64_000,
	});
	/** Vertex with no explicit token, no key and no ADC file: the token comes from the metadata server. */
	const vertexEnv = {
		GOOGLE_CLOUD_PROJECT: "test-project",
		GOOGLE_CLOUD_LOCATION: "us-central1",
		GCP_PROJECT: undefined,
		GCLOUD_PROJECT: undefined,
		GOOGLE_VERTEX_LOCATION: undefined,
		VERTEX_LOCATION: undefined,
		GOOGLE_CLOUD_API_KEY: undefined,
		GOOGLE_APPLICATION_CREDENTIALS: undefined,
		GOOGLE_CLOUD_ACCESS_TOKEN: undefined,
		CLOUDSDK_AUTH_ACCESS_TOKEN: undefined,
	};
	/** Bedrock with SigV4 credentials from the container endpoint. */
	const bedrockEnv = {
		AWS_REGION: "us-east-1",
		AWS_BEARER_TOKEN_BEDROCK: undefined,
		AWS_BEDROCK_SKIP_AUTH: undefined,
		AWS_ACCESS_KEY_ID: undefined,
		AWS_SECRET_ACCESS_KEY: undefined,
		AWS_SESSION_TOKEN: undefined,
		AWS_PROFILE: undefined,
		AWS_WEB_IDENTITY_TOKEN_FILE: undefined,
		AWS_ROLE_ARN: undefined,
		AWS_CONTAINER_CREDENTIALS_RELATIVE_URI: undefined,
		AWS_CONTAINER_AUTHORIZATION_TOKEN_FILE: undefined,
		AWS_CONTAINER_CREDENTIALS_FULL_URI: "http://127.0.0.1:9/creds",
		AWS_CONTAINER_AUTHORIZATION_TOKEN: "container-token",
		AWS_EC2_METADATA_DISABLED: "true",
	};
	const credentialAnswers: Record<string, () => Response> = {
		[METADATA_TOKEN_PATH]: () => Response.json({ access_token: "vertex-token", expires_in: 3600 }),
		"http://127.0.0.1:9/creds": () =>
			Response.json({
				AccessKeyId: "AKID",
				SecretAccessKey: "secret",
				Token: "token",
				Expiration: "2099-01-01T00:00:00Z",
			}),
		[GITLAB_DIRECT_ACCESS_URL]: () => Response.json({ token: "direct-access-token", headers: {} }),
		[DEVIN_USER_JWT_URL]: () =>
			new Response(toBinary(GetUserJwtResponseSchema, create(GetUserJwtResponseSchema, { userJwt: "user-jwt" }))),
	};

	const LOOKUPS = [
		{ lookup: "Bedrock's SigV4 credentials", model: bedrockTestModel() as Model<Api>, context: BEDROCK_TEST_CONTEXT },
		{
			lookup: "the Vertex token of a Gemini request",
			model: getBundledModel("google-vertex", "gemini-3-flash-preview") as Model<Api>,
			context: hello,
		},
		{ lookup: "the Vertex token of a Claude request", model: vertexClaude as Model<Api>, context: hello },
		{ lookup: "GitLab Duo's direct-access token requests", model: gitLabDuoCodex, context: hello },
		{ lookup: "Devin's user JWT requests", model: devin(false), context: hello },
		// AssignModel carries the router prompt: it is the request that takes the check.
		{ lookup: "Devin's user JWT requests before a router's AssignModel", model: devin(true), context: hello },
	];

	/**
	 * Runs `send` with no host credentials (Vertex's token from the metadata server, Bedrock's from the container
	 * endpoint) and fresh credential caches. `answer` is the primitive: it spends a token of `s`, gives a credential
	 * lookup its answer, and fails anything else. Returns the request's result and the URL of each request `answer` got.
	 */
	async function withCredentialLookups(
		s: Sentinel,
		send: (answer: FetchImpl) => Promise<{ stopReason: string }>,
	): Promise<{ stopReason: string; hits: string[] }> {
		const tmp = await fs.mkdtemp(path.join(os.tmpdir(), "send-check-credentials-"));
		cleanups.push(() => fs.rm(tmp, { recursive: true, force: true }));
		await Bun.write(`${tmp}/config`, "");
		await Bun.write(`${tmp}/credentials`, "");
		// No host ADC file: the Vertex token falls through to the metadata server.
		vi.spyOn(os, "homedir").mockReturnValue(tmp);
		const env = {
			...vertexEnv,
			...bedrockEnv,
			APPDATA: tmp,
			AWS_CONFIG_FILE: `${tmp}/config`,
			AWS_SHARED_CREDENTIALS_FILE: `${tmp}/credentials`,
		};
		const clearCaches = () => {
			clearAwsCredentialCache();
			__resetVertexTokenCache();
			clearGitLabDuoDirectAccessCache();
		};
		const hits: string[] = [];
		let stopReason = "not run";
		await withEnv(env, async () => {
			clearCaches();
			// The primitive answers in this process: a credential lookup gets its answer; nothing else is sent.
			const answer: FetchImpl = async input => {
				s.spend("fetch");
				const sent = input instanceof Request ? input.url : input.toString();
				// The metadata token lookup is told by its path, whatever the metadata host.
				const url = URL.parse(sent)?.pathname === METADATA_TOKEN_PATH ? METADATA_TOKEN_PATH : sent;
				hits.push(url);
				return credentialAnswers[url]?.() ?? new Response("unexpected", { status: 500 });
			};
			try {
				({ stopReason } = await send(answer));
			} finally {
				clearCaches();
			}
		});
		return { stopReason, hits };
	}

	it.each(LOOKUPS)(
		"$lookup skip the check; the request takes it, is refused, and is not sent",
		async ({ model, context }) => {
			const s = sentinel(() => true);
			const run = await withCredentialLookups(s, fetch =>
				stream(model, context, { apiKey: "<authenticated>", fetch, beforeHttpAttempt: s.check }).result(),
			);
			expect(run.stopReason).toBe("error");
			expect(run.hits.filter(url => !(url in credentialAnswers))).toEqual([]);
			expect(run.hits).toHaveLength(1);
			// The lookup spent no token: it went out unchecked, and the refused request never reached the primitive.
			expect(s.counts).toEqual({ checks: 1, refused: 1, sent: { fetch: 1 }, unchecked: 1 });
		},
	);

	// The same requests guarded: the owned transport calls the global fetch, a lookup goes through its credential view
	// and asks the policy's pause-only admitCredential, and the request asks admit, which refuses it.
	it.each(LOOKUPS)(
		"under a send policy, $lookup ask admitCredential; the request asks admit, is refused, and is not sent",
		async ({ model, context }) => {
			const s = sentinel(() => true);
			let credentialAsks = 0;
			const policy = testPolicy(s.check, () => {
				credentialAsks++;
			});
			const run = await withCredentialLookups(s, async answer => {
				vi.spyOn(globalThis, "fetch").mockImplementation(answer as unknown as typeof fetch);
				return streamSimpleWithPolicy(policy, model, context, { apiKey: "<authenticated>" }).result();
			});
			expect(run.stopReason).toBe("error");
			expect(run.hits.filter(url => !(url in credentialAnswers))).toEqual([]);
			expect({ hits: run.hits.length, credentialAsks, ...s.counts }).toEqual({
				hits: 1,
				credentialAsks: 1,
				checks: 1,
				refused: 1,
				sent: { fetch: 1 },
				unchecked: 1,
			});
			expect(policy.refusal()).toBeInstanceOf(SendRefusedError);
		},
	);

	/**
	 * The guarded request of `model` with its lookups answered. A lookup's answer lets a route that cannot read the
	 * result join when `joins` (the policy then refuses): the entry was set up before it. The request itself gets a 400,
	 * which no provider tries again. Returns the lookups and requests that reached the primitive, the sentinel's counts
	 * and the policy's recorded refusal.
	 */
	async function guardedAfterLookups(model: Model<Api>, context: Context, joins: boolean) {
		let joined = false;
		const s = sentinel(() => joined);
		const policy = testPolicy(s.check);
		const requests: string[] = [];
		const run = await withCredentialLookups(s, async answer => {
			vi.spyOn(globalThis, "fetch").mockImplementation((async (
				input: string | URL | Request,
				init?: RequestInit,
			) => {
				const sent = input instanceof Request ? input.url : input.toString();
				if (URL.parse(sent)?.pathname !== METADATA_TOKEN_PATH && !(sent in credentialAnswers)) {
					s.spend("fetch");
					requests.push(sent);
					return new Response("bad request", { status: 400 });
				}
				const response = await answer(input, init);
				if (joins) joined = true;
				return response;
			}) as unknown as typeof fetch);
			return streamSimpleWithPolicy(policy, model, context, { apiKey: "<authenticated>" }).result();
		});
		return { lookups: run.hits.length, requests: requests.length, counts: s.counts, refusal: policy.refusal() };
	}

	it.each(LOOKUPS)(
		"under a send policy, a route that cannot read joins as $lookup answer: the request after them is refused",
		async ({ model, context }) => {
			const run = await guardedAfterLookups(model, context, true);
			expect(run.refusal).toBeInstanceOf(SendRefusedError);
			expect({ ...run, refusal: undefined }).toEqual({
				lookups: 1,
				requests: 0,
				counts: { checks: 1, refused: 1, sent: { fetch: 1 }, unchecked: 1 },
				refusal: undefined,
			});
		},
	);

	it.each(LOOKUPS)(
		"control: under a send policy with no route joining, $lookup come first, and the request is admitted once and sent",
		async ({ model, context }) => {
			expect(await guardedAfterLookups(model, context, false)).toEqual({
				lookups: 1,
				requests: 1,
				counts: { checks: 1, refused: 0, sent: { fetch: 2 }, unchecked: 1 },
				refusal: undefined,
			});
		},
	);

	it("OpenRouter's read of a sent request's generation metadata skips the check: it carries no history", async () => {
		const openrouter = testModel({
			id: "google/gemini-4-argon",
			api: "openai-responses",
			reasoning: true,
			contextWindow: 1_048_576,
			maxTokens: 65_536,
			provider: "openrouter",
			baseUrl: "https://openrouter.example/api/v1",
		});
		const responseId = "gen-empty-output";
		// The request takes the check; any later checked request would be refused.
		let checks = 0;
		const s = sentinel(() => ++checks > 1);
		const hits: string[] = [];
		const fetch: FetchImpl = async (input, init) => {
			s.spend("fetch");
			const url = input instanceof Request ? input.url : input.toString();
			hits.push(`${init?.method ?? "GET"} ${url}`);
			if (!url.endsWith("/responses")) {
				return Response.json({ data: { id: responseId, native_finish_reason: "MALFORMED_RESPONSE" } });
			}
			// A completed response with no output: the provider reads the generation's native finish reason.
			const usage = { input_tokens: 100, output_tokens: 604, output_tokens_details: { reasoning_tokens: 590 } };
			const completed = { id: responseId, status: "completed", usage, output: [] };
			const body = `data: ${JSON.stringify({ type: "response.completed", response: completed })}\n\n`;
			return new Response(body, { headers: { "content-type": "text/event-stream" } });
		};
		const result = await stream(openrouter, hello, {
			apiKey: "<authenticated>",
			fetch,
			beforeHttpAttempt: s.check,
		}).result();
		expect(result.errorMessage).toContain("MALFORMED_RESPONSE");
		expect(hits).toEqual([
			`POST ${openrouter.baseUrl}/responses`,
			`GET ${openrouter.baseUrl}/generation?id=${responseId}`,
		]);
		// The request spent the check's token; the metadata read went out unchecked.
		expect(s.counts).toEqual({ checks: 1, refused: 0, sent: { fetch: 2 }, unchecked: 1 });
	});

	it("under a send policy, OpenRouter's metadata read after the POST asks admitCredential, and admit only once", async () => {
		const openrouter = testModel({
			id: "google/gemini-4-argon",
			api: "openai-responses",
			reasoning: true,
			contextWindow: 1_048_576,
			maxTokens: 65_536,
			provider: "openrouter",
			baseUrl: "https://openrouter.example/api/v1",
		});
		const responseId = "gen-empty-output";
		// The request's admission lets it go; a second one would be refused.
		let admits = 0;
		const s = sentinel(() => ++admits > 1);
		const order: string[] = [];
		const policy = testPolicy(
			() => {
				order.push("admit");
				s.check();
			},
			() => {
				order.push("admitCredential");
			},
		);
		vi.spyOn(globalThis, "fetch").mockImplementation((async (input: string | URL | Request, init?: RequestInit) => {
			s.spend("fetch");
			const url = input instanceof Request ? input.url : input.toString();
			order.push(`${init?.method ?? "GET"} ${url}`);
			if (!url.endsWith("/responses")) {
				return Response.json({ data: { id: responseId, native_finish_reason: "MALFORMED_RESPONSE" } });
			}
			const usage = { input_tokens: 100, output_tokens: 604, output_tokens_details: { reasoning_tokens: 590 } };
			const completed = { id: responseId, status: "completed", usage, output: [] };
			const body = `data: ${JSON.stringify({ type: "response.completed", response: completed })}\n\n`;
			return new Response(body, { headers: { "content-type": "text/event-stream" } });
		}) as unknown as typeof fetch);
		const result = await streamSimpleWithPolicy(policy, openrouter, hello, { apiKey: "<authenticated>" }).result();
		expect(result.errorMessage).toContain("MALFORMED_RESPONSE");
		expect(order).toEqual([
			"admit",
			`POST ${openrouter.baseUrl}/responses`,
			"admitCredential",
			`GET ${openrouter.baseUrl}/generation?id=${responseId}`,
		]);
		expect(s.counts).toEqual({ checks: 1, refused: 0, sent: { fetch: 2 }, unchecked: 1 });
	});
});

describe("Anthropic's client under a refusing fetch", () => {
	const params: MessageCreateParamsStreaming = {
		model: "claude-sonnet-4-5",
		messages: [{ role: "user", content: "hi" }],
		max_tokens: 16,
		stream: true,
	};
	const client = (fetchImpl: FetchImpl) =>
		new AnthropicMessagesClient({
			apiKey: "sk-test",
			baseURL: "https://anthropic.invalid",
			maxRetries: 1,
			fetch: fetchImpl,
		});

	it("ends the request at a refusal: no retry and no backoff", async () => {
		let calls = 0;
		const refusing: FetchImpl = async () => {
			calls++;
			throw new FetchRefusedError("refused");
		};
		const outcome = await client(refusing)
			.messages.create(params)
			.asResponse()
			.catch((error: unknown) => error);
		expect([outcome instanceof FetchRefusedError, calls]).toEqual([true, 1]);
	});

	it("control: a connection failure is tried again", async () => {
		let calls = 0;
		const failing: FetchImpl = async () => {
			calls++;
			throw new TypeError("fetch failed");
		};
		const outcome = await client(failing)
			.messages.create(params)
			.asResponse()
			.catch((error: unknown) => error);
		expect([outcome instanceof FetchRefusedError, calls]).toEqual([false, 2]);
	});
});

describe("a Responses socket's open and frames under the send check", () => {
	/**
	 * A loopback WebSocket server that answers each frame with a terminal event; counts upgrades and frames.
	 * `framesReceived(n)` resolves once it has read `n` frames.
	 */
	function socketServer() {
		const counts = { upgrades: 0, frames: 0 };
		const waiting: { n: number; resolve: () => void }[] = [];
		const framesReceived = (n: number): Promise<void> => {
			if (counts.frames >= n) return Promise.resolve();
			const received = Promise.withResolvers<void>();
			waiting.push({ n, resolve: received.resolve });
			return received.promise;
		};
		const server = Bun.serve({
			hostname: "127.0.0.1",
			port: 0,
			fetch(request, srv) {
				counts.upgrades++;
				return srv.upgrade(request) ? undefined : new Response("no upgrade", { status: 400 });
			},
			websocket: {
				message(socket) {
					counts.frames++;
					for (const waiter of waiting) if (counts.frames >= waiter.n) waiter.resolve();
					socket.send(JSON.stringify({ type: "response.completed", response: { id: `resp_${counts.frames}` } }));
				},
			},
		});
		cleanups.push(() => server.stop(true));
		const connection = new ResponsesWebSocketConnection({
			url: `ws://127.0.0.1:${server.port}/responses`,
			headers: {},
			connectTimeoutMs: 2_000,
			maxIdleReuseMs: 30_000,
			messageQueueCapacity: 4096,
		});
		cleanups.push(() => connection.close());
		return { counts, connection, framesReceived };
	}

	/** Socket construction and each frame's `send` as primitives. */
	function observeSockets(s: Sentinel): void {
		observeSocketOpensForTesting(socket => {
			s.spend("open");
			const target = socket as unknown as { send: (data: unknown) => unknown };
			const send = target.send.bind(socket);
			target.send = data => {
				s.spend("frame");
				return send(data);
			};
		});
	}

	async function exchange(
		connection: ResponsesWebSocketConnection,
		check?: () => void,
		hold?: () => void | Promise<void>,
	) {
		const events = connection.streamRequest(
			{ send: { type: "response.create" }, more: [{ type: "response.append" }], check, hold },
			{},
		);
		for await (const _ of events) {
			// The terminal event ends the stream.
		}
	}

	it("constructs a socket in the step the check lets it go; a refusal constructs none and keeps the connection", async () => {
		let refuse = true;
		const s = sentinel(() => refuse);
		observeSockets(s);
		const { counts, connection } = socketServer();
		await expect(connection.connect(undefined, s.check)).rejects.toBeInstanceOf(FetchRefusedError);
		expect([connection.isOpen(), connection.isConnecting(), counts.upgrades]).toEqual([false, false, 0]);
		refuse = false;
		await connection.connect(undefined, s.check);
		// Joining the open socket constructs nothing and asks nothing.
		await connection.connect(undefined, s.check);
		expect({ ...s.counts, upgrades: counts.upgrades }).toEqual({
			checks: 2,
			refused: 1,
			sent: { open: 1 },
			unchecked: 0,
			upgrades: 1,
		});
	});

	it("sends each frame in the step the check lets it go; a refusal sends none", async () => {
		let refuse = false;
		const s = sentinel(() => refuse);
		observeSockets(s);
		const { counts, connection } = socketServer();
		await connection.connect();
		await exchange(connection, s.check);
		refuse = true;
		await expect(exchange(connection, s.check)).rejects.toBeInstanceOf(FetchRefusedError);
		// The socket opened without a check here: one unchecked open.
		expect({ ...s.counts, frames: counts.frames }).toEqual({
			checks: 3,
			refused: 1,
			sent: { open: 1, frame: 2 },
			unchecked: 1,
			frames: 2,
		});
	});

	it("asks the check after the hold releases: a refusal while held sends no frame", async () => {
		let refuse = false;
		const s = sentinel(() => refuse);
		observeSockets(s);
		const { counts, connection } = socketServer();
		await connection.connect(undefined, s.check);
		const held = Promise.withResolvers<void>();
		const reached = Promise.withResolvers<void>();
		let asks = 0;
		const refused = exchange(connection, s.check, () => {
			if (asks++ > 0) return undefined;
			reached.resolve();
			return held.promise;
		});
		await reached.promise;
		refuse = true;
		held.resolve();
		await expect(refused).rejects.toBeInstanceOf(FetchRefusedError);
		expect({ ...s.counts, frames: counts.frames }).toEqual({
			checks: 2,
			refused: 1,
			sent: { open: 1 },
			unchecked: 0,
			frames: 0,
		});
	});

	// A socket outlives its requests: each request's frames go out under that request's check, never under the check
	// of the request that opened or last used the socket.
	it("two requests on one reused socket: each frame is let go by its own request's check; a refusal sends none", async () => {
		const s = sentinel();
		observeSockets(s);
		const { counts, connection, framesReceived } = socketServer();
		const asked: string[] = [];
		const checkOf =
			(name: string, refuse = false) =>
			(): void => {
				asked.push(name);
				if (refuse) throw new FetchRefusedError(`refused by ${name}`);
				s.check();
			};
		await connection.connect(undefined, checkOf("A"));
		await exchange(connection, checkOf("A"));
		// C joins the open socket: it constructs nothing, and its two frames ask C.
		await connection.connect(undefined, checkOf("C"));
		await exchange(connection, checkOf("C"));
		await expect(exchange(connection, checkOf("B", true))).rejects.toBeInstanceOf(FetchRefusedError);
		// Each frame gets a terminal answer, so C's stream can end on the answer to A's second frame before the server
		// reads C's frames: the count is read once they arrived.
		await framesReceived(4);
		expect({ asked, ...s.counts, upgrades: counts.upgrades, frames: counts.frames }).toEqual({
			asked: ["A", "A", "A", "C", "C", "B"],
			checks: 5,
			refused: 0,
			sent: { open: 1, frame: 4 },
			unchecked: 0,
			upgrades: 1,
			frames: 4,
		});
	});

	it("control: the sentinel counts an open and frames after a yield as unchecked", async () => {
		const s = sentinel();
		observeSockets(s);
		const { connection } = socketServer();
		s.check();
		await Promise.resolve();
		await connection.connect();
		s.check();
		await Promise.resolve();
		await exchange(connection);
		expect(s.counts).toEqual({ checks: 2, refused: 0, sent: { open: 1, frame: 2 }, unchecked: 3 });
	});
});

describe("the route and transport of a guarded request", () => {
	const hello: Context = { messages: [{ role: "user", content: "Hello", timestamp: 0 }] };
	const unowned = (what: string) => `a guarded request cannot use ${what}: the dispatcher does not own its transport`;
	/** An OpenAI Responses model; the global fetch answers it in each row. */
	const responses = () =>
		({ ...getBundledModel("openai", "gpt-5")!, baseUrl: "https://responses.invalid/v1" }) as Model<Api>;
	const azure = buildModel({
		id: "gpt-5-mini",
		name: "GPT-5 Mini",
		api: "azure-openai-responses",
		provider: "azure",
		baseUrl: "https://example.openai.azure.com/openai/v1",
		reasoning: false,
		input: ["text"],
		cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
		contextWindow: 400000,
		maxTokens: 128000,
	}) as Model<Api>;

	/**
	 * Sends `model`'s request through `streamSimpleWithPolicy` under a policy that counts its asks and refuses once
	 * `refuse()` holds. The global fetch, which the owned transport calls, answers each request with a text reply.
	 * Returns the outcome (the stop reason, or the error's text), the asks, the fetch calls and the refusal's name.
	 */
	async function guarded(model: Model<Api>, options: SimpleStreamOptions = {}, refuse: () => boolean = () => false) {
		let asks = 0;
		const policy = testPolicy(() => {
			asks++;
			if (refuse()) throw new FetchRefusedError("a route that cannot read the result joined");
		});
		let fetches = 0;
		vi.spyOn(globalThis, "fetch").mockImplementation((async () => {
			fetches++;
			return sse(textEvents("sent", `resp_${fetches}`));
		}) as unknown as typeof fetch);
		const outcome = await Promise.resolve()
			.then(() => streamSimpleWithPolicy(policy, model, hello, { apiKey: "<authenticated>", ...options }).result())
			.then(
				result => (result.stopReason === "error" ? (result.errorMessage ?? "error") : result.stopReason),
				(error: unknown) => (error instanceof Error ? error.message : String(error)),
			);
		return { outcome, asks, fetches, refusal: policy.refusal()?.name };
	}

	it("refuses a provider hook before it is handed the context: nothing is sent", async () => {
		let handed = 0;
		setProviderHooks("guarded-hook-test", {
			stream: () => {
				handed++;
				return new AssistantMessageEventStream();
			},
		});
		cleanups.push(() => setProviderHooks("guarded-hook-test", undefined));
		const run = await guarded({ ...responses(), provider: "guarded-hook-test" });
		expect({ ...run, handed }).toEqual({
			outcome: expect.stringContaining(unowned("the provider hook of guarded-hook-test")),
			asks: 0,
			fetches: 0,
			refusal: "UnownedTransportError",
			handed: 0,
		});
	});

	it("refuses an extension api before it is handed the context: nothing is sent", async () => {
		let handed = 0;
		registerCustomApi(
			"guarded-extension-api",
			() => {
				handed++;
				return new AssistantMessageEventStream();
			},
			"guarded-extension-test",
		);
		cleanups.push(() => unregisterCustomApis("guarded-extension-test"));
		const run = await guarded({ ...responses(), api: "guarded-extension-api" as Api });
		expect({ ...run, handed }).toEqual({
			outcome: expect.stringContaining(unowned("the extension api guarded-extension-api")),
			asks: 0,
			fetches: 0,
			refusal: "UnownedTransportError",
			handed: 0,
		});
	});

	// A provider's own transport sends where the policy cannot follow. Each model points at a closed loopback port, so
	// a transport that did start would reach nothing outside the host.
	it.each([
		{ api: "gitlab-duo-agent", provider: "gitlab-duo-agent", what: "the GitLab Duo workflow socket" },
		{ api: "cursor-agent", provider: "cursor", what: "Cursor's own transport" },
		{ api: "antigravity-acp", provider: "antigravity", what: "the Antigravity CLI" },
	])("refuses $what before it is handed the context: nothing is sent", async ({ api, provider, what }) => {
		const run = await guarded({ ...responses(), api: api as Api, provider, baseUrl: "http://127.0.0.1:9" });
		expect(run).toEqual({
			outcome: expect.stringContaining(unowned(what)),
			asks: 0,
			fetches: 0,
			refusal: "UnownedTransportError",
		});
	});

	// A provider that allows a missing key takes its own branch ahead of the simple route's GitLab Duo Agent check:
	// the dispatch point refuses the workflow socket.
	it("refuses the GitLab Duo workflow socket of a provider that allows a missing key at dispatch: nothing is sent", async () => {
		const run = await guarded({
			...responses(),
			api: "gitlab-duo-agent" as Api,
			provider: "local",
			baseUrl: "http://127.0.0.1:9",
		});
		expect(run).toEqual({
			outcome: expect.stringContaining(unowned("the GitLab Duo workflow socket")),
			asks: 0,
			fetches: 0,
			refusal: "UnownedTransportError",
		});
	});

	/**
	 * A model of an unhooked provider whose headers resolve before dispatch. With `register`, a provider hook for it is
	 * registered while they resolve: after the route was chosen, before the dispatch point reads the hook registry.
	 */
	function lateHookModel(register: boolean, onHand: () => void): Model<Api> {
		return {
			...responses(),
			provider: "guarded-late-hook",
			resolveHeaders: async () => {
				if (register) {
					setProviderHooks("guarded-late-hook", {
						stream: () => {
							onHand();
							return new AssistantMessageEventStream();
						},
					});
				}
				return {};
			},
		} as Model<Api>;
	}

	it("refuses a provider hook registered while the request's headers resolve, at dispatch: nothing is sent", async () => {
		let handed = 0;
		cleanups.push(() => setProviderHooks("guarded-late-hook", undefined));
		const run = await guarded(lateHookModel(true, () => handed++));
		expect({ ...run, handed }).toEqual({
			outcome: expect.stringContaining(unowned("the provider hook of guarded-late-hook")),
			asks: 0,
			fetches: 0,
			refusal: "UnownedTransportError",
			handed: 0,
		});
	});

	it("control: with no hook registered as the headers resolve, the request goes over the owned transport", async () => {
		let handed = 0;
		const run = await guarded(lateHookModel(false, () => handed++));
		expect({ ...run, handed }).toEqual({ outcome: "stop", asks: 1, fetches: 1, refusal: undefined, handed: 0 });
	});

	it("refuses a caller's async fetch override before it is called: nothing is sent", async () => {
		let called = 0;
		const override: FetchImpl = async (input, init) => {
			called++;
			await Promise.resolve();
			return fetch(input, init);
		};
		const run = await guarded(responses(), { fetch: override });
		expect({ ...run, called }).toEqual({
			outcome: expect.stringContaining(unowned("a caller-supplied fetch")),
			asks: 0,
			fetches: 0,
			refusal: "UnownedTransportError",
			called: 0,
		});
	});

	it("control: a built-in provider sends over the owned transport, admitted once", async () => {
		expect(await guarded(responses())).toEqual({ outcome: "stop", asks: 1, fetches: 1, refusal: undefined });
	});

	// Apple's on-device model sends nothing over a network: the policy takes nothing to refuse, and the request ends
	// as the platform answers it (here, not macOS).
	it("control: Apple's on-device route is not refused by the policy, and sends no fetch", async () => {
		const apple = {
			...responses(),
			api: "apple-foundation-models",
			provider: "apple-foundation-models",
		} as Model<Api>;
		const run = await guarded(apple);
		expect(run).toMatchObject({ asks: 0, fetches: 0, refusal: undefined });
		expect(run.outcome).not.toContain("a guarded request cannot use");
	});

	// No ambient carrier: an ordinary request that starts while a guarded one sends is not guarded by it. It keeps
	// the transport its caller gave it, which a guarded request would refuse, and asks nothing of the policy.
	it("an ordinary request started in a guarded request's send keeps its own transport and asks nothing of it", async () => {
		const asked: string[] = [];
		const policy = testPolicy(() => {
			asked.push("guarded");
		});
		let nestedCalls = 0;
		const own: FetchImpl = async () => {
			nestedCalls++;
			return sse(textEvents("ordinary", "resp_ordinary"));
		};
		let nested: Promise<AssistantMessage> | undefined;
		vi.spyOn(globalThis, "fetch").mockImplementation((async () => {
			nested ??= streamSimple(responses(), hello, { apiKey: "<authenticated>", fetch: own }).result();
			return sse(textEvents("guarded", "resp_guarded"));
		}) as unknown as typeof fetch);
		const result = await streamSimpleWithPolicy(policy, responses(), hello, { apiKey: "<authenticated>" }).result();
		const ordinary = await nested;
		expect({ asked, nestedCalls, guarded: result.stopReason, ordinary: ordinary?.stopReason }).toEqual({
			asked: ["guarded"],
			nestedCalls: 1,
			guarded: "stop",
			ordinary: "stop",
		});
	});

	// Azure's POST goes through the fetch the dispatcher builds with the policy. A route that cannot read the result
	// joins while the request is prepared (here, as the payload is built): the POST's admission refuses it.
	it.each([
		{ name: "a route that cannot read joins as the payload is built: no POST", joins: true },
		{ name: "control: with no route joining, the POST is admitted once and sent", joins: false },
	])("Azure under a guarded side call, $name", async ({ joins }) => {
		let joined = false;
		const run = await guarded(
			azure,
			{
				onPayload: payload => {
					if (joins) joined = true;
					return payload;
				},
			},
			() => joined,
		);
		expect(run).toEqual(
			joins
				? {
						outcome: expect.stringContaining("a route that cannot read the result joined"),
						asks: 1,
						fetches: 0,
						refusal: "SendRefusedError",
					}
				: { outcome: "stop", asks: 1, fetches: 1, refusal: undefined },
		);
	});
});
