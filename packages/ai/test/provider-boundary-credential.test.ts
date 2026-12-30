/**
 * The credential serving a request stays this process's own record, and its check still holds past the projection:
 * - the foreign-credential thinking check through the builtin Anthropic entries, also when the glyph codec copies the
 *   projected turn to encode its text (the projection keeps the turn's credential id beside it, and the copy keeps it
 *   beside itself);
 * - the check still holds past every copy `transformMessages` makes of an assistant turn before it reads the id;
 * - the pi-native client posts no option that records this process's credential (`credentialId`, `oauthIdentity`).
 */
import { describe, expect, it } from "bun:test";
import { stream, streamSimple, toProviderContext } from "@oh-my-pi/pi-ai";
import { providerRequestContext } from "@oh-my-pi/pi-ai/provider-context";
import { convertAnthropicMessages } from "@oh-my-pi/pi-ai/providers/anthropic";
import { streamPiNative } from "@oh-my-pi/pi-ai/providers/pi-native-client";
import { streamAnthropic } from "@oh-my-pi/pi-ai/providers/register-builtins";
import { withCredentialRedaction } from "@oh-my-pi/pi-ai/providers/transform-messages";
import type { AssistantMessage, Context, FetchImpl, Message, Model, SimpleStreamOptions } from "@oh-my-pi/pi-ai/types";
import { applyGlyphCodec } from "@oh-my-pi/pi-ai/utils/glyph-codec";
import { requestBodyText } from "@oh-my-pi/pi-ai/utils/request-body";
import { getBundledModel } from "@oh-my-pi/pi-catalog/models";
import { withOfficialVendorEndpoints } from "./helpers";
import { anthropicChunks } from "./helpers/factory-droid";

withOfficialVendorEndpoints();

const ZERO = {
	input: 0,
	output: 0,
	cacheRead: 0,
	cacheWrite: 0,
	totalTokens: 0,
	cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
};

const anthropic = getBundledModel<"anthropic-messages">("anthropic", "claude-sonnet-4-5");
if (!anthropic) throw new Error("Missing bundled model");
const official: Model<"anthropic-messages"> = anthropic;
/** A private-use character, which the glyph codec encodes for a model that requires it. */
const GLYPH = "\ue0a0";
/** The token the glyph codec writes for {@link GLYPH}. */
const GLYPH_TOKEN = "\u27e6Ue0a0\u27e7";

/** A context whose earlier turn carries thinking signed while credential 1 served the request. */
function signedContext(answer: string, badToolName?: string): Context {
	const content: AssistantMessage["content"] = [
		{ type: "thinking", thinking: "SIGNED_THINKING_TEXT", thinkingSignature: "SIG_BY_CREDENTIAL_ONE" },
		{ type: "text", text: answer },
	];
	if (badToolName) content.push({ type: "toolCall", id: "toolu_bad_name_1", name: badToolName, arguments: {} });
	const earlier: AssistantMessage = {
		role: "assistant",
		content,
		api: official.api,
		provider: official.provider,
		model: official.id,
		usage: ZERO,
		stopReason: badToolName ? "toolUse" : "stop",
		timestamp: 2,
		credentialId: 1,
	};
	const messages: Message[] = [{ role: "user", content: "First question visible", timestamp: 1 }, earlier];
	if (badToolName) {
		messages.push({
			role: "toolResult",
			toolCallId: "toolu_bad_name_1",
			toolName: badToolName,
			content: [{ type: "text", text: "tool output visible" }],
			isError: false,
			timestamp: 3,
		});
	}
	messages.push({ role: "user", content: "Next question visible", timestamp: 4 });
	return { systemPrompt: ["System prompt visible"], messages };
}

function recording() {
	const bodies: string[] = [];
	const fetch: FetchImpl = async (_input, init) => {
		bodies.push(requestBodyText(init) ?? "");
		const frames = anthropicChunks("ok").map(
			chunk => `event: ${(JSON.parse(chunk) as { type: string }).type}\ndata: ${chunk}`,
		);
		return new Response(`${frames.join("\n\n")}\n\n`, { headers: { "content-type": "text/event-stream" } });
	};
	return { bodies, fetch };
}

describe("the foreign-credential thinking check through the builtin Anthropic entry", () => {
	it("is a signing endpoint that requires glyph encoding (setup)", () => {
		expect([official.compat.signingEndpoint, official.requiresGlyphTokenization]).toEqual([true, true]);
	});

	for (const answer of ["Earlier answer visible", `Earlier answer visible ${GLYPH}`]) {
		const encoded = answer.includes(GLYPH);
		for (const entry of ["stream", "streamAnthropic"] as const) {
			for (const credentialId of [1, 2] as const) {
				const verb = credentialId === 1 ? "replays" : "drops";
				it(`${entry} with credential ${credentialId} ${verb} credential 1's thinking${encoded ? " the glyph codec encoded" : ""}`, async () => {
					const { bodies, fetch } = recording();
					const options = { apiKey: "test-key", credentialId, fetch };
					const result =
						entry === "stream"
							? await stream(official, signedContext(answer), options as never).result()
							: await streamAnthropic(
									official,
									toProviderContext(signedContext(answer), official),
									options as never,
								).result();
					expect(result.errorMessage).toBeUndefined();
					expect(bodies).toHaveLength(1);
					const body = bodies[0]!;
					// The control: the earlier turn went out; `stream` encoded its glyph, the provider's own entry did not.
					expect(body).toContain("Earlier answer visible");
					expect({ glyph: body.includes(GLYPH), token: body.includes(GLYPH_TOKEN) }).toEqual({
						glyph: encoded && entry === "streamAnthropic",
						token: encoded && entry === "stream",
					});
					expect(body.includes("SIG_BY_CREDENTIAL_ONE")).toBe(credentialId === 1);
				});
			}
		}
	}

	const scenarios = [
		{ label: "ordinary history from another credential", glyph: false, credentialId: 2, keepsThinking: false },
		{ label: "encoded history from the same credential", glyph: true, credentialId: 1, keepsThinking: true },
		{ label: "encoded history from another credential", glyph: true, credentialId: 2, keepsThinking: false },
	];
	for (const { label, glyph, credentialId, keepsThinking } of scenarios) {
		it(`Anthropic conversion after the projection and the glyph codec replays ${label}`, () => {
			const context = toProviderContext(
				signedContext(glyph ? `earlier answer ${GLYPH}` : "earlier answer"),
				official,
			);
			const codec = applyGlyphCodec(context);
			// The control: the codec copied the turn when it encoded a glyph, and left it as it was otherwise.
			expect(codec.context.messages[1] !== context.messages[1]).toBe(glyph);
			const reread = providerRequestContext(codec.context, official);
			const body = JSON.stringify(
				convertAnthropicMessages(reread.messages, official, false, { credentialId, thinkingEnabled: true }),
			);
			expect(body).toContain("earlier answer");
			expect(body).not.toContain('"credentialId"');
			expect(body.includes("SIG_BY_CREDENTIAL_ONE")).toBe(keepsThinking);
		});
	}
});

describe("the pi-native client posts no option that records this process's credential", () => {
	const direct: Model<"anthropic-messages"> = {
		...official,
		baseUrl: "http://local-options.test",
		transport: undefined,
	};
	const native: Model<"anthropic-messages"> = { ...direct, transport: "pi-native" };
	const HISTORY_CREDENTIAL = 814728467;
	const REQUEST_CREDENTIAL = 637594816;
	const reply: AssistantMessage = {
		role: "assistant",
		api: official.api,
		provider: official.provider,
		model: official.id,
		usage: ZERO,
		content: [{ type: "text", text: "fixture answer" }],
		stopReason: "stop",
		timestamp: 2,
	};
	const context: Context = {
		messages: [
			{ role: "user", content: "fixture question", timestamp: 1 },
			{ ...reply, credentialId: HISTORY_CREDENTIAL },
			{ role: "user", content: "fixture follow-up", timestamp: 3 },
		],
	};
	const requestOptions = {
		credentialId: REQUEST_CREDENTIAL,
		oauthIdentity: { accountId: "LOCAL_OAUTH_ACCOUNT" },
	} as unknown as Partial<SimpleStreamOptions>;
	const calls = {
		"a direct streamPiNative call": (fetch: FetchImpl, local: Partial<SimpleStreamOptions>) =>
			streamPiNative(direct, toProviderContext(context, direct), { ...local, fetch, maxTokens: 64, apiKey: "fake" }),
		"streamSimple over pi-native": (fetch: FetchImpl, local: Partial<SimpleStreamOptions>) =>
			streamSimple(native, context, { ...local, fetch, maxTokens: 64, apiKey: "fake" }),
	};
	for (const [name, call] of Object.entries(calls)) {
		for (const populated of [false, true]) {
			it(`${name} sends no credential record of this process (${populated ? "populated" : "absent control"})`, async () => {
				const posted: string[] = [];
				const fetch: FetchImpl = async (url, init) => {
					expect(String(url)).toEndWith("/v1/pi/stream");
					if (typeof init?.body !== "string") throw new Error("Expected JSON POST body");
					posted.push(init.body);
					const done = JSON.stringify({ type: "done", reason: "stop", message: reply });
					return new Response(`data: ${done}\n\ndata: [DONE]\n\n`, {
						headers: { "content-type": "text/event-stream" },
					});
				};
				expect((await call(fetch, populated ? requestOptions : {}).result()).stopReason).toBe("stop");
				expect(posted).toHaveLength(1);
				const body = posted[0]!;
				// The control: the request went out with its options.
				expect(body).toContain("fixture answer");
				const options: unknown = Reflect.get(JSON.parse(body), "options");
				expect(typeof options === "object" && options !== null && Reflect.get(options, "maxTokens")).toBe(64);
				expect({
					historyCredential: body.includes(String(HISTORY_CREDENTIAL)),
					requestCredential: body.includes(String(REQUEST_CREDENTIAL)),
					oauthIdentity: body.includes("LOCAL_OAUTH_ACCOUNT"),
				}).toEqual({ historyCredential: false, requestCredential: false, oauthIdentity: false });
			});
		}
	}
});

/**
 * The projection keeps the turn's credential id beside the projected turn, so each copy `transformMessages` makes of
 * an assistant turn before the foreign-credential check reads it must keep it beside itself: the redaction pass
 * (`secrets.enabled` and a credential-shaped token in the turn) and the malformed-call sanitation (a tool name the
 * target cannot replay) both copy a turn with a spread before that check.
 */
describe("the foreign-credential check survives a copy of the turn inside transformMessages", () => {
	/** A credential-shaped token the redaction pass replaces with `[github_token_redacted]`; built at run time. */
	const TOKEN = ["gh", "p_", "aB3dE5fG7hI9jK1lM3nO5pQ7rS9tU1vW3xY5zQ"].join("");
	const SIG = "SIG_BY_CREDENTIAL_ONE";

	async function send(context: Context, credentialId: 1 | 2, redact: boolean): Promise<string> {
		const { bodies, fetch } = recording();
		const options = { apiKey: "test-key", credentialId, fetch };
		const result = await withCredentialRedaction(redact, () => stream(official, context, options as never).result());
		expect(result.errorMessage).toBeUndefined();
		expect(bodies).toHaveLength(1);
		return bodies[0]!;
	}

	it("control: redaction on, no token, credential 2 drops credential 1's thinking", async () => {
		const body = await send(signedContext("Earlier answer visible"), 2, true);
		expect(body).toContain("Earlier answer visible");
		expect(body.includes(SIG)).toBe(false);
	});

	it("control: redaction on, a token, credential 1 keeps its own thinking and the token is redacted", async () => {
		const body = await send(signedContext(`Earlier answer visible ${TOKEN}`), 1, true);
		expect(body).toContain("Earlier answer visible");
		expect({ raw: body.includes(TOKEN), redacted: body.includes("[github_token_redacted]") }).toEqual({
			raw: false,
			redacted: true,
		});
		expect(body.includes(SIG)).toBe(true);
	});

	it("control: redaction off, a token in the turn, credential 2 drops credential 1's thinking", async () => {
		const body = await send(signedContext(`Earlier answer visible ${TOKEN}`), 2, false);
		expect(body).toContain(TOKEN);
		expect(body.includes(SIG)).toBe(false);
	});

	it("control: a well-formed tool call, credential 2 drops credential 1's thinking", async () => {
		const body = await send(signedContext("Earlier answer visible", "good_tool_name"), 2, false);
		expect(body).toContain("good_tool_name");
		expect(body.includes(SIG)).toBe(false);
	});

	it("the redaction copy keeps the id: credential 2 drops credential 1's thinking", async () => {
		const body = await send(signedContext(`Earlier answer visible ${TOKEN}`), 2, true);
		expect(body).toContain("[github_token_redacted]");
		expect(body.includes(SIG)).toBe(false);
	});

	it("the sanitation copy keeps the id: credential 2 drops credential 1's thinking", async () => {
		const body = await send(signedContext("Earlier answer visible", "bad tool name!"), 2, false);
		// The control inside the row: the malformed call was dropped, so the sanitation copied the turn.
		expect(body).toContain("Earlier answer visible");
		expect(body.includes("bad tool name!")).toBe(false);
		expect(body.includes(SIG)).toBe(false);
	});
});
