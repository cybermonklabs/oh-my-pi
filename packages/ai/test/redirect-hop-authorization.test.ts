/**
 * A redirect hop to another origin carries none of the first origin's authorization. `fetchWithRetry` and the
 * transport fetch follow a model POST's redirect themselves (each hop is a send of its own, so the guards and the cost
 * cap read it), and a hop that came back through a signer was signed again: a 307 from the Bedrock endpoint to another
 * host got a fresh SigV4 `Authorization` for that host. Native fetch drops `Authorization`, `Cookie` and
 * `Proxy-Authorization` on a hop to another origin; a signer or a wire authorization must add nothing there.
 *
 * Every row runs against real loopback servers: the first origin on 127.0.0.1, the other origin on 127.0.0.2.
 */
import { afterEach, describe, expect, it } from "bun:test";
import { buildModel } from "@oh-my-pi/pi-catalog/build";
import { fetchWithRetry } from "@oh-my-pi/pi-utils";
import { streamBedrock } from "../src/providers/amazon-bedrock";
import { clearAwsCredentialCache } from "../src/providers/aws-credentials";
import { fetchAuthorizedAtWire, transportFetch, type WireAuthorization } from "../src/utils/transport-fetch";
import { withEnv } from "./helpers";

/** Where a request arrived: the first request, its same-origin hop, or the hop to the other origin. */
type Endpoint = "first request" | "same origin" | "other origin";

const servers: Bun.Server<undefined>[] = [];

afterEach(() => {
	for (const server of servers.splice(0)) server.stop(true);
	clearAwsCredentialCache();
});

/**
 * The first origin (127.0.0.1) answers `/same-origin` with `answer`, and every other path with an HTTP 307 to the
 * other origin (127.0.0.2), or to its own `/same-origin`. The other origin answers with `answer`. Each request is
 * handed to `record` with where it arrived.
 */
function redirectingOrigins(
	crossOrigin: boolean,
	record: (request: Request, endpoint: Endpoint) => Promise<void>,
	answer: () => Response,
) {
	const other = Bun.serve({
		hostname: "127.0.0.2",
		port: 0,
		async fetch(request) {
			await record(request, "other origin");
			return answer();
		},
	});
	const first = Bun.serve({
		hostname: "127.0.0.1",
		port: 0,
		async fetch(request) {
			if (new URL(request.url).pathname === "/same-origin") {
				await record(request, "same origin");
				return answer();
			}
			await record(request, "first request");
			return new Response(null, {
				status: 307,
				headers: { location: crossOrigin ? new URL("/inference", other.url).href : "/same-origin" },
			});
		},
	});
	servers.push(first, other);
	return { first: first.url, other: other.url };
}

/** The headers SigV4 adds to a request it signs, with `authorization`. */
const SIGNER_HEADERS = ["authorization", "x-amz-content-sha256", "x-amz-date", "x-amz-security-token"];

const CLEAN_AWS_ENV: Record<string, string | undefined> = {
	AWS_ACCESS_KEY_ID: undefined,
	AWS_SECRET_ACCESS_KEY: undefined,
	AWS_SESSION_TOKEN: undefined,
	AWS_PROFILE: undefined,
	AWS_BEARER_TOKEN_BEDROCK: undefined,
	AWS_BEDROCK_SKIP_AUTH: undefined,
	AWS_WEB_IDENTITY_TOKEN_FILE: undefined,
	AWS_ROLE_ARN: undefined,
	AWS_CONTAINER_CREDENTIALS_RELATIVE_URI: undefined,
	AWS_CONTAINER_CREDENTIALS_FULL_URI: undefined,
	AWS_CONTAINER_AUTHORIZATION_TOKEN: undefined,
	AWS_CONTAINER_AUTHORIZATION_TOKEN_FILE: undefined,
	AWS_SHARED_CREDENTIALS_FILE: "/nonexistent/redirect-hop-authorization/credentials",
	AWS_CONFIG_FILE: "/nonexistent/redirect-hop-authorization/config",
	AWS_EC2_METADATA_DISABLED: "true",
	AWS_REGION: "us-east-1",
	AWS_DEFAULT_REGION: undefined,
};

const CREDENTIAL_SOURCES = [
	{
		credentials: "AWS_BEDROCK_SKIP_AUTH=1 (keys with no session token)",
		env: { ...CLEAN_AWS_ENV, AWS_BEDROCK_SKIP_AUTH: "1" },
		signed: ["authorization", "x-amz-content-sha256", "x-amz-date"],
	},
	{
		credentials: "keys and a session token in the environment",
		env: {
			...CLEAN_AWS_ENV,
			AWS_ACCESS_KEY_ID: "AKIDREDIRECT",
			AWS_SECRET_ACCESS_KEY: "redirect-secret",
			AWS_SESSION_TOKEN: "redirect-session-token",
		},
		signed: ["authorization", "x-amz-content-sha256", "x-amz-date", "x-amz-security-token"],
	},
] as const;

const common = {
	name: "redirect hop fixture",
	reasoning: false,
	input: ["text"] as ("text" | "image")[],
	cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
	contextWindow: 128_000,
	maxTokens: 8192,
};

describe("Bedrock: a signed POST redirected by its endpoint", () => {
	/** Sends one Bedrock Converse request whose endpoint answers with a 307; the hop's target answers 418. */
	async function sendRedirected(crossOrigin: boolean, env: Record<string, string | undefined>) {
		const received: Array<{ endpoint: Endpoint; method: string; signed: string[] }> = [];
		const origins = redirectingOrigins(
			crossOrigin,
			async (request, endpoint) => {
				received.push({
					endpoint,
					method: request.method,
					signed: SIGNER_HEADERS.filter(name => request.headers.has(name)),
				});
			},
			() => new Response("loopback witness complete", { status: 418 }),
		);
		let reply: { stopReason: string; errorMessage?: string } = { stopReason: "unset" };
		await withEnv(env, async () => {
			clearAwsCredentialCache();
			const model = buildModel({
				...common,
				id: "openai.gpt-oss-120b-1:0",
				api: "bedrock-converse-stream",
				provider: "amazon-bedrock",
				baseUrl: origins.first.origin,
			});
			const result = await streamBedrock(
				model,
				{ messages: [{ role: "user", content: "fixture", timestamp: 1 }] },
				{ region: "us-east-1" },
			).result();
			reply = { stopReason: result.stopReason, errorMessage: result.errorMessage };
		});
		return { received, reply };
	}

	it.each(CREDENTIAL_SOURCES)(
		"the hop to another origin carries no Authorization and none of SigV4's headers ($credentials)",
		async ({ env, signed }) => {
			const { received, reply } = await sendRedirected(true, env);
			expect({ received, reply }).toEqual({
				received: [
					{ endpoint: "first request", method: "POST", signed: [...signed] },
					{ endpoint: "other origin", method: "POST", signed: [] },
				],
				reply: { stopReason: "error", errorMessage: expect.stringContaining("418") },
			});
		},
	);

	it.each(CREDENTIAL_SOURCES)(
		"control: the hop to its own origin is signed as the first request was ($credentials)",
		async ({ env, signed }) => {
			const { received, reply } = await sendRedirected(false, env);
			expect({ received, reply }).toEqual({
				received: [
					{ endpoint: "first request", method: "POST", signed: [...signed] },
					{ endpoint: "same origin", method: "POST", signed: [...signed] },
				],
				reply: { stopReason: "error", errorMessage: expect.stringContaining("418") },
			});
		},
	);
});

describe("the transport fetch's deferred wire authorization on a redirect hop", () => {
	const BODY = '{"model":"loopback-transport"}';

	/** Adds an Authorization and an x-amz-date to the request as it leaves, as a request signer does. */
	const authorize: WireAuthorization = async init => {
		const headers = new Headers(init.headers);
		headers.set("authorization", "AWS4-HMAC-SHA256 Credential=AKIDWIRE/fixture");
		headers.set("x-amz-date", "20261230T000000Z");
		return { ...init, headers };
	};

	/** Sends one POST through `fetchAuthorizedAtWire` over a transport fetch on native fetch; its URL answers a 307. */
	async function sendRedirected(crossOrigin: boolean) {
		const received: Array<{
			endpoint: Endpoint;
			method: string;
			body: string;
			authorization: string | null;
			amzDate: string | null;
		}> = [];
		const origins = redirectingOrigins(
			crossOrigin,
			async (request, endpoint) => {
				received.push({
					endpoint,
					method: request.method,
					body: await request.text(),
					authorization: request.headers.get("authorization"),
					amzDate: request.headers.get("x-amz-date"),
				});
			},
			() => new Response("target"),
		);
		const model = buildModel({
			...common,
			id: "loopback-transport",
			api: "openai-responses",
			provider: "openai",
			baseUrl: origins.first.origin,
		});
		const response = await fetchAuthorizedAtWire(
			transportFetch(model, fetch),
			new URL("/v1/responses", origins.first).href,
			{ method: "POST", body: BODY, headers: { "content-type": "application/json" } },
			authorize,
		);
		return { status: response.status, text: await response.text(), received };
	}

	it("the hop to another origin carries neither the Authorization nor the x-amz-date it added", async () => {
		expect(await sendRedirected(true)).toEqual({
			status: 200,
			text: "target",
			received: [
				{
					endpoint: "first request",
					method: "POST",
					body: BODY,
					authorization: "AWS4-HMAC-SHA256 Credential=AKIDWIRE/fixture",
					amzDate: "20261230T000000Z",
				},
				{ endpoint: "other origin", method: "POST", body: BODY, authorization: null, amzDate: null },
			],
		});
	});

	it("control: the hop to its own origin carries both, as the first request did", async () => {
		const sent = {
			method: "POST",
			body: BODY,
			authorization: "AWS4-HMAC-SHA256 Credential=AKIDWIRE/fixture",
			amzDate: "20261230T000000Z",
		};
		expect(await sendRedirected(false)).toEqual({
			status: 200,
			text: "target",
			received: [
				{ endpoint: "first request", ...sent },
				{ endpoint: "same origin", ...sent },
			],
		});
	});
});

describe("fetchWithRetry following the redirect of a URL read before each request", () => {
	const BODY = '{"model":"m"}';
	const CREDENTIALS = ["authorization", "cookie", "proxy-authorization"];
	const headers = {
		authorization: "Bearer first-origin-key",
		cookie: "session=first-origin",
		"proxy-authorization": "Basic Zmlyc3Q6b3JpZ2lu",
		"content-type": "application/json",
		"x-api-key": "first-origin-api-key",
	};

	/**
	 * Sends the same POST through Bun's native fetch (redirect follow) and through `fetchWithRetry` with a function
	 * URL, on the same two servers. Answers, per sender, every header each request arrived with.
	 */
	async function sendBoth(crossOrigin: boolean) {
		type Arrival = { endpoint: Endpoint; method: string; body: string; headers: Record<string, string> };
		let arrivals: Arrival[] = [];
		const origins = redirectingOrigins(
			crossOrigin,
			async (request, endpoint) => {
				arrivals.push({
					endpoint,
					method: request.method,
					body: await request.text(),
					headers: Object.fromEntries(request.headers),
				});
			},
			() => new Response("target"),
		);
		const url = new URL("/v1/chat", origins.first);
		const nativeResponse = await fetch(url, { method: "POST", body: BODY, headers });
		const native = { status: nativeResponse.status, text: await nativeResponse.text(), arrivals };
		arrivals = [];
		const retryResponse = await fetchWithRetry(() => url, { method: "POST", body: BODY, headers });
		const retry = { status: retryResponse.status, text: await retryResponse.text(), arrivals };
		return { native, retry };
	}

	function credentialsOf(arrival: { headers: Record<string, string> } | undefined) {
		return CREDENTIALS.filter(name => arrival?.headers[name] !== undefined);
	}

	it("the hop to another origin gets exactly what native fetch forwards there, and none of the first origin's credentials", async () => {
		const { native, retry } = await sendBoth(true);
		expect({
			native: native.arrivals.map(arrival => [arrival.endpoint, credentialsOf(arrival)]),
			retry: retry.arrivals.map(arrival => [arrival.endpoint, credentialsOf(arrival)]),
		}).toEqual({
			native: [
				["first request", CREDENTIALS],
				["other origin", []],
			],
			retry: [
				["first request", CREDENTIALS],
				["other origin", []],
			],
		});
		expect(retry).toEqual(native);
	});

	it("control: the hop to its own origin keeps all three, as native fetch keeps them", async () => {
		const { native, retry } = await sendBoth(false);
		expect({
			native: native.arrivals.map(arrival => [arrival.endpoint, credentialsOf(arrival)]),
			retry: retry.arrivals.map(arrival => [arrival.endpoint, credentialsOf(arrival)]),
		}).toEqual({
			native: [
				["first request", CREDENTIALS],
				["same origin", CREDENTIALS],
			],
			retry: [
				["first request", CREDENTIALS],
				["same origin", CREDENTIALS],
			],
		});
		expect(retry).toEqual(native);
	});
});
