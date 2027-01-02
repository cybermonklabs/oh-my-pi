import { afterEach, beforeEach, describe, expect, it, vi } from "bun:test";
import { NO_AUTH_SENTINEL } from "@oh-my-pi/pi-ai/auth-retry";
import { clearAwsCredentialCache } from "@oh-my-pi/pi-ai/providers/aws-credentials";
import {
	clearGitLabDuoDirectAccessCache,
	getGitLabDuoModels,
	streamGitLabDuoWithPolicy,
} from "@oh-my-pi/pi-ai/providers/gitlab-duo";
import {
	openCodexCompactionEventStreamWithPolicy,
	streamOpenAICodexResponsesWithPolicy,
} from "@oh-my-pi/pi-ai/providers/openai-codex-responses";
import { streamOpenAIResponsesWithPolicy } from "@oh-my-pi/pi-ai/providers/openai-responses";
import { streamSimpleWithPolicy } from "@oh-my-pi/pi-ai/stream";
import type { AssistantMessage, Context, FetchImpl, Model } from "@oh-my-pi/pi-ai/types";
import { type SendPolicy, SendRefusedError } from "@oh-my-pi/pi-ai/utils/send-policy";
import { ownedFetch } from "@oh-my-pi/pi-ai/utils/transport-fetch";
import { getBundledModel } from "@oh-my-pi/pi-catalog/models";
import * as piUtils from "@oh-my-pi/pi-utils";
import { sse, textEvents } from "./fixtures/openai-responses-server";
import { createCodexModel, withEnv } from "./helpers";
import { mockFetch } from "./helpers/fetch-mock";
import { testModel } from "./helpers/uai7";

const cleanups: (() => void)[] = [];
beforeEach(() => {
	vi.spyOn(piUtils, "getInstallId").mockReturnValue("policy-entry-install");
});
afterEach(() => {
	for (const cleanup of cleanups.splice(0)) cleanup();
	clearGitLabDuoDirectAccessCache();
	vi.restoreAllMocks();
});

/** A loopback Responses server; `posts` counts the requests it got. */
function responsesServer(): { baseUrl: string; posts: () => number } {
	let posts = 0;
	const server = Bun.serve({
		hostname: "127.0.0.1",
		port: 0,
		fetch: () => {
			posts++;
			return sse(textEvents("ok", "resp_policy_entry"));
		},
	});
	cleanups.push(() => server.stop(true));
	return { baseUrl: `http://127.0.0.1:${server.port}/v1`, posts: () => posts };
}

/** A policy that refuses every send (`refuses`) or admits every send; `asked` counts its admissions. */
function policyOf(refuses: boolean): SendPolicy & { asked: () => number } {
	let refusal: SendRefusedError | undefined;
	let asked = 0;
	const policy: SendPolicy & { asked: () => number } = {
		admit: () => {
			asked++;
			if (refuses) policy.refuse(new SendRefusedError("policy-entry row: refused"));
		},
		admitCredential: () => {},
		refuse: error => {
			refusal ??= error;
			throw refusal;
		},
		refusal: () => refusal,
		asked: () => asked,
	};
	return policy;
}

/** A caller's own fetch, which no policy built: it counts its calls and sends them on. */
function rawFetch(): { fetch: FetchImpl; calls: () => number } {
	let calls = 0;
	const fetch: FetchImpl = (input, init) => {
		calls++;
		return globalThis.fetch(input, init);
	};
	return { fetch, calls: () => calls };
}

const hello: Context = { messages: [{ role: "user", content: "hello", timestamp: 0 }] };

function responsesModel(baseUrl: string): Model<"openai-responses"> {
	// A named-const double: the bundled entry is a Model<Api>; this row needs its Responses form at a loopback URL.
	const model = { ...getBundledModel("openai", "gpt-5")!, baseUrl } as unknown as Model<"openai-responses">;
	return model;
}

/** What a finished request shows: the wire posts, how it stopped and the refusal the policy recorded, by name. */
function outcome(posts: number, message: AssistantMessage, policy: SendPolicy) {
	return { posts, stop: message.stopReason, refusal: policy.refusal()?.name };
}

describe("policy-first provider entries build their fetch with the policy", () => {
	it("(P14d-r) streamOpenAIResponsesWithPolicy with a refusing policy and no fetch sends nothing", async () => {
		const server = responsesServer();
		const policy = policyOf(true);
		const message = await streamOpenAIResponsesWithPolicy(policy, responsesModel(server.baseUrl), hello, {
			apiKey: "test",
		}).result();
		expect(outcome(server.posts(), message, policy)).toEqual({
			posts: 0,
			stop: "error",
			refusal: "SendRefusedError",
		});
	});

	it("(P14d-r) control: an admitting policy with no fetch sends once", async () => {
		const server = responsesServer();
		const policy = policyOf(false);
		const message = await streamOpenAIResponsesWithPolicy(policy, responsesModel(server.baseUrl), hello, {
			apiKey: "test",
		}).result();
		expect({ posts: server.posts(), stop: message.stopReason }).toEqual({ posts: 1, stop: "stop" });
	});

	it("(P14d-r) an admitting policy with no fetch is asked before the send", async () => {
		const server = responsesServer();
		const policy = policyOf(false);
		await streamOpenAIResponsesWithPolicy(policy, responsesModel(server.baseUrl), hello, { apiKey: "test" }).result();
		expect({ posts: server.posts(), asked: policy.asked() }).toEqual({ posts: 1, asked: 1 });
	});

	it("(P14d-r raw) a caller's raw fetch under an admitting policy is refused as unowned, and is never called", async () => {
		const server = responsesServer();
		const policy = policyOf(false);
		const raw = rawFetch();
		const message = await streamOpenAIResponsesWithPolicy(policy, responsesModel(server.baseUrl), hello, {
			apiKey: "test",
			fetch: raw.fetch,
		}).result();
		expect({ ...outcome(server.posts(), message, policy), calls: raw.calls() }).toEqual({
			posts: 0,
			stop: "error",
			refusal: "UnownedTransportError",
			calls: 0,
		});
	});

	it("(P14d-r raw) control: a fetch built with the policy is kept, asks the policy and sends once", async () => {
		const server = responsesServer();
		const policy = policyOf(false);
		const message = await streamOpenAIResponsesWithPolicy(policy, responsesModel(server.baseUrl), hello, {
			apiKey: "test",
			fetch: ownedFetch(policy),
		}).result();
		expect({ posts: server.posts(), stop: message.stopReason, asked: policy.asked() }).toEqual({
			posts: 1,
			stop: "stop",
			asked: 1,
		});
	});
});

/** The AWS variables a row sets: static SigV4 keys for `region`, and nothing else that could name a credential. */
function sigV4Env(region: string): Record<string, string | undefined> {
	return {
		AWS_ACCESS_KEY_ID: "AKIDEXAMPLE",
		AWS_SECRET_ACCESS_KEY: "example-secret",
		AWS_REGION: region,
		AWS_BEARER_TOKEN_BEDROCK: undefined,
		AWS_SESSION_TOKEN: undefined,
		AWS_PROFILE: undefined,
		AWS_CONFIG_FILE: undefined,
		AWS_SHARED_CREDENTIALS_FILE: undefined,
		AWS_DEFAULT_REGION: undefined,
		AWS_EC2_METADATA_DISABLED: "true",
	};
}

describe("a guarded request through a provider's signing fetch", () => {
	it("(P14d-m) a Bedrock Mantle request signed with SigV4 under an admitting policy is signed, asks once and sends once", async () => {
		const authorizations: (string | null)[] = [];
		const server = Bun.serve({
			hostname: "127.0.0.1",
			port: 0,
			fetch: request => {
				authorizations.push(request.headers.get("authorization"));
				return sse(textEvents("ok", "resp_mantle_entry"));
			},
		});
		cleanups.push(() => server.stop(true));
		const model = testModel({
			id: "openai.gpt-5.6-sol",
			api: "openai-responses",
			provider: "bedrock-mantle",
			baseUrl: `http://127.0.0.1:${server.port}/openai/v1`,
		});
		const policy = policyOf(false);
		await withEnv(sigV4Env("us-east-1"), async () => {
			clearAwsCredentialCache();
			try {
				const message = await streamSimpleWithPolicy(policy, model, hello, { apiKey: NO_AUTH_SENTINEL }).result();
				expect({
					signed: authorizations.map(value => value?.startsWith("AWS4-HMAC-SHA256") === true),
					stop: message.stopReason,
					refusal: policy.refusal()?.name,
					asked: policy.asked(),
				}).toEqual({ signed: [true], stop: "stop", refusal: undefined, asked: 1 });
			} finally {
				clearAwsCredentialCache();
			}
		});
	});
});

/** A loopback Codex backend: `posts` counts its `/codex/responses` requests. */
function codexServer(): { baseUrl: string; posts: () => number } {
	let posts = 0;
	const server = Bun.serve({
		hostname: "127.0.0.1",
		port: 0,
		fetch: request => {
			if (!new URL(request.url).pathname.endsWith("/codex/responses"))
				return new Response("not found", { status: 404 });
			posts++;
			return sse(textEvents("ok", "resp_codex_entry"));
		},
	});
	cleanups.push(() => server.stop(true));
	return { baseUrl: `http://127.0.0.1:${server.port}/backend-api`, posts: () => posts };
}

function codexToken(accountId: string): string {
	const encode = (value: unknown) => Buffer.from(JSON.stringify(value)).toString("base64url");
	return `${encode({ alg: "none", typ: "JWT" })}.${encode({ "https://api.openai.com/auth": { chatgpt_account_id: accountId } })}.signature`;
}

/** A Codex model at `baseUrl` with sockets off: every request goes over HTTP. */
const codexModel = (baseUrl: string) => createCodexModel("gpt-6-sol", { baseUrl, preferWebsockets: false });

/** Opens the Codex compaction stream and reads it to the end; returns the error it ended with, if any. */
async function codexCompaction(policy: SendPolicy, baseUrl: string, fetch?: FetchImpl): Promise<unknown> {
	const model = codexModel(baseUrl);
	try {
		const events = await openCodexCompactionEventStreamWithPolicy(
			policy,
			model,
			{ model: model.id, input: [{ type: "compaction_trigger" }] },
			{
				apiKey: codexToken("acct-policy-entry"),
				isolateCompactionTransport: false,
				responsesLite: false,
				preferWebsockets: false,
				...(fetch ? { fetch } : {}),
			},
		);
		for await (const _event of events) {
			// Drain: the rows count what reached the wire.
		}
		return undefined;
	} catch (error) {
		return error;
	}
}

describe("the Codex policy-first entries build their fetch with the policy", () => {
	it("(P14d-c) streamOpenAICodexResponsesWithPolicy with a refusing policy and no fetch sends nothing", async () => {
		const server = codexServer();
		const policy = policyOf(true);
		const message = await streamOpenAICodexResponsesWithPolicy(policy, codexModel(server.baseUrl), hello, {
			apiKey: codexToken("acct-policy-entry"),
		}).result();
		expect(outcome(server.posts(), message, policy)).toEqual({
			posts: 0,
			stop: "error",
			refusal: "SendRefusedError",
		});
	});

	it("(P14d-c) control: an admitting policy with no fetch sends once", async () => {
		const server = codexServer();
		const policy = policyOf(false);
		const message = await streamOpenAICodexResponsesWithPolicy(policy, codexModel(server.baseUrl), hello, {
			apiKey: codexToken("acct-policy-entry"),
		}).result();
		expect({ posts: server.posts(), stop: message.stopReason }).toEqual({ posts: 1, stop: "stop" });
	});

	it("(P14d-c raw) a caller's raw fetch under an admitting policy is refused as unowned, and is never called", async () => {
		const server = codexServer();
		const policy = policyOf(false);
		const raw = rawFetch();
		const message = await streamOpenAICodexResponsesWithPolicy(policy, codexModel(server.baseUrl), hello, {
			apiKey: codexToken("acct-policy-entry"),
			fetch: raw.fetch,
		}).result();
		expect({ ...outcome(server.posts(), message, policy), calls: raw.calls() }).toEqual({
			posts: 0,
			stop: "error",
			refusal: "UnownedTransportError",
			calls: 0,
		});
	});

	it("(P14d-co) openCodexCompactionEventStreamWithPolicy with a refusing policy and no fetch sends nothing", async () => {
		const server = codexServer();
		const policy = policyOf(true);
		const error = await codexCompaction(policy, server.baseUrl);
		expect({ posts: server.posts(), refused: error instanceof SendRefusedError }).toEqual({
			posts: 0,
			refused: true,
		});
	});

	it("(P14d-co) control: an admitting policy with no fetch sends once", async () => {
		const server = codexServer();
		const policy = policyOf(false);
		await codexCompaction(policy, server.baseUrl);
		expect(server.posts()).toBe(1);
	});

	it("(P14d-co raw) a caller's raw fetch under an admitting policy is refused as unowned, and is never called", async () => {
		const server = codexServer();
		const policy = policyOf(false);
		const raw = rawFetch();
		const error = await codexCompaction(policy, server.baseUrl, raw.fetch);
		expect({
			posts: server.posts(),
			calls: raw.calls(),
			refusal: error instanceof SendRefusedError ? error.name : String(error),
		}).toEqual({ posts: 0, calls: 0, refusal: "UnownedTransportError" });
	});
});

const DUO_DIRECT_ACCESS = "https://gitlab.com/api/v4/ai/third_party_agents/direct_access";
const DUO_PROXY = "https://cloud.gitlab.com/ai/v1/proxy/";

/**
 * Answers GitLab Duo's two hops at the global fetch, with no network: the direct-access credential hop, and the AI
 * gateway proxy, which refuses each inference POST with a 400 so the row counts it and nothing streams.
 */
function duoHops(): { credential: () => number; inference: () => number } {
	let credential = 0;
	let inference = 0;
	const handler = mockFetch(async input => {
		const url = input instanceof Request ? input.url : String(input);
		if (url === DUO_DIRECT_ACCESS) {
			credential++;
			return Response.json({ token: "duo-direct-token", headers: { "x-gitlab-duo-row": "1" } });
		}
		if (url.startsWith(DUO_PROXY)) {
			inference++;
			return Response.json(
				{ type: "error", error: { type: "invalid_request_error", message: "policy-entry row" } },
				{ status: 400 },
			);
		}
		throw new Error(`Unexpected request to ${url}`);
	});
	// A test double: the global fetch's extra members (preconnect) are never used by the Duo hops.
	const globalFetch = handler as unknown as typeof fetch;
	vi.spyOn(globalThis, "fetch").mockImplementation(globalFetch);
	return { credential: () => credential, inference: () => inference };
}

function duoModel(alias: string): Model {
	const model = getGitLabDuoModels().find(candidate => candidate.id === alias);
	if (!model) throw new Error(`GitLab Duo model ${alias} is missing`);
	return model;
}

/** Duo aliases on the two non-Responses routes, whose inner providers take only an optional fetch. */
const DUO_ROUTES = [
	{ route: "native Messages", alias: "duo-chat-sonnet-4-5" },
	{ route: "Chat Completions", alias: "duo-chat-gpt-5-1" },
] as const;

describe("the guarded GitLab Duo entry builds its inner provider's fetch with the policy", () => {
	it.each(DUO_ROUTES)(
		"(P14d-duo) on $route, a refusing policy and no fetch send no inference POST",
		async ({ alias }) => {
			const hops = duoHops();
			const policy = policyOf(true);
			const message = await streamGitLabDuoWithPolicy(policy, duoModel(alias), hello, {
				apiKey: "gitlab-token",
			}).result();
			expect({ inference: hops.inference(), stop: message.stopReason, refusal: policy.refusal()?.name }).toEqual({
				inference: 0,
				stop: "error",
				refusal: "SendRefusedError",
			});
		},
	);

	it.each(DUO_ROUTES)(
		"(P14d-duo) control on $route: an admitting policy takes the credential hop and sends one inference POST",
		async ({ alias }) => {
			const hops = duoHops();
			const policy = policyOf(false);
			await streamGitLabDuoWithPolicy(policy, duoModel(alias), hello, { apiKey: "gitlab-token" }).result();
			expect({ credential: hops.credential(), inference: hops.inference() }).toEqual({
				credential: 1,
				inference: 1,
			});
		},
	);

	it.each(DUO_ROUTES)(
		"(P14d-duo raw) on $route, a caller's raw fetch under an admitting policy sends no inference POST through it",
		async ({ alias }) => {
			const hops = duoHops();
			const policy = policyOf(false);
			const raw = rawFetch();
			const message = await streamGitLabDuoWithPolicy(policy, duoModel(alias), hello, {
				apiKey: "gitlab-token",
				fetch: raw.fetch,
			}).result();
			expect({ inference: hops.inference(), stop: message.stopReason, refusal: policy.refusal()?.name }).toEqual({
				inference: 0,
				stop: "error",
				refusal: "UnownedTransportError",
			});
		},
	);
});
