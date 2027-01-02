import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import * as fs from "node:fs/promises";
import * as path from "node:path";
import { NativeJudge } from "@oh-my-pi/pi-ai";
import { clearCustomApis, registerCustomApi } from "@oh-my-pi/pi-ai/api-registry";
import { resolveAuthBrokerConfig } from "@oh-my-pi/pi-ai/auth-broker";
import { embed, embedOpenAI } from "@oh-my-pi/pi-ai/embeddings";
import {
	generateGoogleImage,
	generateImage,
	generateOpenAIImage,
	generateOpenRouterImage,
} from "@oh-my-pi/pi-ai/images";
import { configureCredentialRedaction, transformMessages } from "@oh-my-pi/pi-ai/providers/transform-messages";
import { rerank, rerankOpenRouter } from "@oh-my-pi/pi-ai/rerank";
import { synthesizeOpenAiSpeech, synthesizeSpeech } from "@oh-my-pi/pi-ai/speech";
import { streamSimple } from "@oh-my-pi/pi-ai/stream";
import type { Api, AssistantMessage, Context, Message, Model, Tool } from "@oh-my-pi/pi-ai/types";
import { createOpenAIResponsesHistoryPayload, normalizeSystemPrompts } from "@oh-my-pi/pi-ai/utils";
import { AssistantMessageEventStream } from "@oh-my-pi/pi-ai/utils/event-stream";
import { isJsonSchemaValueValid } from "@oh-my-pi/pi-ai/utils/schema/json-schema-validator";
import { submitVideo } from "@oh-my-pi/pi-ai/video";
import { getBundledModel } from "@oh-my-pi/pi-catalog/models";
import { TempDir } from "@oh-my-pi/pi-utils";
import { withEnv } from "./helpers";
import { DEEP_LEVELS, nestedChain, nestingOf } from "./helpers/deep-nesting";
import { assistantMessage, testModel, toolResultMessage } from "./helpers/uai2";

const BROKER_URL = "https://fixture-broker.example";
const BEARER = "fixtureAcceptedFileBearer2718";
const ROTATED = "fixtureRotatedFileBearer31415";
const MASKED = "«auth broker token masked»";
/** The alias of the second bearer one walk masks, in the order the bearers are held in. */
const MASKED_2 = "«auth broker token masked 2»";
/** Credential-pattern redaction stays the host's choice: off, this passes as written. Built here, so no token-shaped literal is committed. */
const PATTERN_TOKEN = ["ghp", "AbCd1234EfGh5678IjKl9012MnOp3456QrSt"].join("_");
const CAPTURE_API = "file-bearer-capture";
/** No request in this file reaches a provider; the fake fetch or an aborted signal stops each one. */
const PLACEHOLDER_CREDENTIAL = "placeholder";

const model = testModel("openai-responses", "openai", "gpt-test", {
	baseUrl: "https://api.openai.com/v1",
	reasoning: false,
});
const user = (content: string): Message => ({ role: "user", content, timestamp: 0 });
const turn = (content: AssistantMessage["content"]) =>
	assistantMessage(content, { api: "openai-responses", provider: "openai", model: "gpt-test" });

let temp: TempDir;
let file = "";

beforeEach(async () => {
	temp = await TempDir.create("@pi-ai-file-bearer-");
	file = path.join(temp.path(), "broker.json");
	await fs.writeFile(file, JSON.stringify({ url: BROKER_URL, token: BEARER }), { mode: 0o600 });
	configureCredentialRedaction(false);
});

afterEach(async () => {
	clearCustomApis();
	await temp.remove();
});

/** Discovery accepts the file's bearer, as a client that connects to the broker does. */
async function acceptFileBearer(): Promise<void> {
	await withEnv({ OMP_AUTH_BROKER_TOKEN_FILE: file }, async () => {
		expect(await resolveAuthBrokerConfig({ agentDir: temp.path() })).toEqual({
			url: BROKER_URL,
			token: BEARER,
			credentialFile: file,
		});
	});
}

describe("an accepted credential-file bearer in a provider request, with credential redaction off", () => {
	test("is masked in messages and system prompts; other text passes as written", async () => {
		await acceptFileBearer();
		const sent = transformMessages(
			[
				user(`use ${BEARER} and ${PATTERN_TOKEN}`),
				turn([{ type: "toolCall", id: "call_x", name: "bash", arguments: { command: `echo ${BEARER}` } }]),
				toolResultMessage("call_x", `file holds ${BEARER}`, { toolName: "bash" }),
			],
			model,
		);
		expect(sent).toMatchObject([
			{ role: "user", content: `use ${MASKED} and ${PATTERN_TOKEN}` },
			{ role: "assistant", content: [{ type: "toolCall", arguments: { command: `echo ${MASKED}` } }] },
			{ role: "toolResult", content: [{ type: "text", text: `file holds ${MASKED}` }] },
		]);
		expect(normalizeSystemPrompts([`prompt ${BEARER}`, "a plain prompt"])).toEqual([
			`prompt ${MASKED}`,
			"a plain prompt",
		]);
	});

	test("is masked at the bottom of tool arguments nested deeper than a recursive walk reaches", async () => {
		await acceptFileBearer();
		const args = nestedChain({ leaf: `echo ${BEARER}` });
		const [sent] = transformMessages(
			[turn([{ type: "toolCall", id: "call_deep", name: "bash", arguments: args }])],
			model,
		) as AssistantMessage[];
		const block = sent.content[0];
		expect(block.type).toBe("toolCall");
		const { levels, bottom } = nestingOf(block.type === "toolCall" ? block.arguments : undefined);
		expect(levels).toBe(DEEP_LEVELS);
		expect(bottom).toEqual({ leaf: `echo ${MASKED}` });
	});

	test("keeps sparse tool arguments sparse while masking the bearer beside the hole", async () => {
		await acceptFileBearer();
		const list: unknown[] = [];
		list[0] = `echo ${BEARER}`;
		list[2] = "after";
		const [sent] = transformMessages(
			[turn([{ type: "toolCall", id: "call_sparse", name: "bash", arguments: { list } }])],
			model,
		) as AssistantMessage[];
		const block = sent.content[0];
		const sentList = block.type === "toolCall" ? (block.arguments?.list as unknown[]) : [];
		expect(sentList).toHaveLength(3);
		expect(1 in sentList).toBe(false);
		expect([sentList[0], sentList[2]]).toEqual([`echo ${MASKED}`, "after"]);
	});

	test("is masked in the active and inactive tool declarations a request carries; a clean tool is sent as it is", async () => {
		await acceptFileBearer();
		let dispatched = Promise.withResolvers<Context>();
		registerCustomApi(CAPTURE_API, (_model, context) => {
			dispatched.resolve(context);
			return new AssistantMessageEventStream();
		});
		const capture: Model<Api> = { ...model, api: CAPTURE_API, compat: undefined };
		const tainted = {
			name: "deploy",
			description: `Deploys with ${BEARER}`,
			parameters: { type: "object", properties: { token: { type: "string", description: `default ${BEARER}` } } },
		} as unknown as Tool;
		const clean = { name: "read", description: "Reads a file", parameters: { type: "object" } } as unknown as Tool;
		await withEnv({ OMP_AUTH_BROKER_TOKEN_FILE: file }, async () => {
			void streamSimple(capture, { messages: [user("go")], tools: [tainted, clean], inactiveTools: [tainted] });
			const sent = await dispatched.promise;
			dispatched = Promise.withResolvers<Context>();
			expect(JSON.stringify([sent.tools, sent.inactiveTools])).not.toContain(BEARER);
			expect(sent.tools?.[0]?.description).toBe(`Deploys with ${MASKED}`);
			expect(sent.tools?.[1]).toBe(clean);
		});
	});

	test("is masked in the context a custom API receives, also once the file holds a rotated bearer", async () => {
		await acceptFileBearer();
		let dispatched = Promise.withResolvers<Context>();
		registerCustomApi(CAPTURE_API, (_model, context) => {
			dispatched.resolve(context);
			return new AssistantMessageEventStream();
		});
		const capture: Model<Api> = { ...model, api: CAPTURE_API, compat: undefined };
		const received: Context[] = [];
		await withEnv({ OMP_AUTH_BROKER_TOKEN_FILE: file }, async () => {
			void streamSimple(capture, { systemPrompt: [`prompt ${BEARER}`], messages: [user(`hello ${BEARER} world`)] });
			received.push(await dispatched.promise);
			dispatched = Promise.withResolvers<Context>();
			await fs.writeFile(file, JSON.stringify({ url: BROKER_URL, token: ROTATED }), { mode: 0o600 });
			void streamSimple(capture, { messages: [user(`next ${ROTATED} after ${BEARER}`)] });
			received.push(await dispatched.promise);
		});
		expect(received.map(context => [context.systemPrompt, context.messages])).toEqual([
			[[`prompt ${MASKED}`], [user(`hello ${MASKED} world`)]],
			[undefined, [user(`next ${MASKED} after ${MASKED}`)]],
		]);
	});

	test("is masked in the state a native judgment sends, before anything else read the rotated file", async () => {
		const unread = "fixtureJudgmentOnlyBearer577";
		await fs.writeFile(file, JSON.stringify({ url: BROKER_URL, token: unread }), { mode: 0o600 });
		const bodies: string[] = [];
		const judge = new NativeJudge({
			apiKey: "ts-key",
			fetch: async (_url: string | URL | Request, init?: RequestInit) => {
				bodies.push(String(init?.body));
				return Response.json({
					model: "jev-latest",
					answers: { urgent: { type: "noul", noul: 0.5 } },
					usage: { input_tokens: 1, output_tokens: 1 },
				});
			},
		});
		await withEnv({ OMP_AUTH_BROKER_TOKEN_FILE: file }, async () => {
			await judge.judge({
				state: { recent: [{ role: "tool", text: `the file holds ${unread}` }] },
				questions: { urgent: { type: "noul", instructions: `Is ${unread} urgent?` } },
			});
		});
		expect(bodies).toHaveLength(1);
		expect(bodies[0]).not.toContain(unread);
		expect(bodies[0]).toContain(`the file holds ${MASKED}`);
	});

	test("is masked in a native judgment's extra body fields, which overlay the encoded request", async () => {
		await acceptFileBearer();
		const bodies: string[] = [];
		const judge = new NativeJudge({
			apiKey: PLACEHOLDER_CREDENTIAL,
			extraBody: { metadata: { note: `routed for ${BEARER}` } },
			fetch: async (_url: string | URL | Request, init?: RequestInit) => {
				bodies.push(String(init?.body));
				return Response.json({
					model: "jev-latest",
					answers: { urgent: { type: "noul", noul: 0.5 } },
					usage: { input_tokens: 1, output_tokens: 1 },
				});
			},
		});
		await withEnv({ OMP_AUTH_BROKER_TOKEN_FILE: file }, async () => {
			await judge.judge({ state: "plain state", questions: { urgent: { type: "noul", instructions: "Urgent?" } } });
		});
		expect(bodies).toHaveLength(1);
		expect(bodies[0]).not.toContain(BEARER);
		expect(bodies[0]).toContain(`routed for ${MASKED}`);
	});

	test("is masked in a video generation request, read from the file at each request", async () => {
		const unread = "fixtureVideoRequestBearer8832";
		await fs.writeFile(file, JSON.stringify({ url: BROKER_URL, token: unread }), { mode: 0o600 });
		const bodies: string[] = [];
		const fetch = async (_url: string | URL | Request, init?: RequestInit) => {
			bodies.push(String(init?.body));
			return new Response("{}", { status: 500 });
		};
		const video = testModel("openrouter-video", "openrouter", "fixture/video-model", {
			baseUrl: "https://openrouter.ai/api/v1",
		});
		await withEnv({ OMP_AUTH_BROKER_TOKEN_FILE: file }, async () => {
			await submitVideo(video, { prompt: `show ${unread}` }, { apiKey: PLACEHOLDER_CREDENTIAL, fetch }).catch(
				() => undefined,
			);
		});
		expect(bodies).toHaveLength(1);
		expect(bodies[0]).not.toContain(unread);
		expect(bodies[0]).toContain(`show ${MASKED}`);
	});

	test("is masked in embedding, rerank, speech and image requests, read from the file at each request", async () => {
		const unread = "fixtureSideRequestBearer9431";
		await fs.writeFile(file, JSON.stringify({ url: BROKER_URL, token: unread }), { mode: 0o600 });
		const bodies: string[] = [];
		const fetch = async (_url: string | URL | Request, init?: RequestInit) => {
			bodies.push(String(init?.body));
			return new Response("{}", { status: 500 });
		};
		const options = { apiKey: PLACEHOLDER_CREDENTIAL, fetch };
		const text = `the file holds ${unread}`;
		await withEnv({ OMP_AUTH_BROKER_TOKEN_FILE: file }, async () => {
			const calls: Array<() => Promise<unknown>> = [
				() =>
					embed(
						testModel("openai-embeddings", "openai", "text-embedding-3-small", {
							baseUrl: "https://api.openai.com/v1",
						}),
						{ input: [text], encodingFormat: "float" },
						options,
					),
				() =>
					rerank(
						testModel("openrouter-rerank", "openrouter", "cohere/rerank-v3.5", {
							baseUrl: "https://openrouter.ai/api/v1",
						}),
						{ query: text, documents: [text] },
						options,
					),
				() =>
					synthesizeSpeech(
						testModel("openai-speech", "openai", "gpt-4o-mini-tts", { baseUrl: "https://api.openai.com/v1" }),
						{ text, format: "mp3" },
						options,
					),
				() =>
					generateImage(
						testModel("openai-images", "openai", "gpt-image-1", { baseUrl: "https://api.openai.com/v1" }),
						{ prompt: text },
						options,
					),
			];
			for (const call of calls) await call().catch(() => undefined);
		});
		expect(bodies).toHaveLength(4);
		for (const body of bodies) {
			expect(body).not.toContain(unread);
			expect(body).toContain(MASKED);
		}
	});

	test("is not resent from a Responses turn's provider-native replay copy; a clean copy still replays", async () => {
		await acceptFileBearer();
		const responses = getBundledModel<"openai-responses">("openai", "gpt-5-mini");
		const snapshot = (text: string) =>
			createOpenAIResponsesHistoryPayload(
				"openai",
				[
					{ type: "message", role: "user", content: [{ type: "input_text", text }] },
					{ type: "message", role: "assistant", content: [{ type: "output_text", text: "Read it." }] },
				],
				false,
			);
		const payloadFor = async (text: string): Promise<string> => {
			const sent = Promise.withResolvers<unknown>();
			const replayed = assistantMessage([{ type: "text", text: "Read it." }], {
				api: "openai-responses",
				provider: "openai",
				model: responses.id,
				providerPayload: snapshot(text),
			});
			await withEnv({ OMP_AUTH_BROKER_TOKEN_FILE: file }, async () => {
				void streamSimple(
					responses,
					{ messages: [user("read the file"), replayed, user("next")] },
					{
						apiKey: PLACEHOLDER_CREDENTIAL,
						signal: AbortSignal.abort(),
						onPayload: payload => {
							sent.resolve(payload);
							return undefined;
						},
					},
				);
				await sent.promise;
			});
			return JSON.stringify(await sent.promise);
		};
		const tainted = await payloadFor(`cat printed ${BEARER}`);
		expect(tainted).not.toContain(BEARER);
		expect(await payloadFor("cat printed nothing secret")).toContain("cat printed nothing secret");
	});

	test("reaches the provider from a tool result with cyclic details, each cycle masked once and kept cyclic, by an alias the masked content does not hold", async () => {
		await acceptFileBearer();
		const dispatched = Promise.withResolvers<Context>();
		registerCustomApi(CAPTURE_API, (_model, context) => {
			dispatched.resolve(context);
			return new AssistantMessageEventStream();
		});
		const capture: Model<Api> = { ...model, api: CAPTURE_API, compat: undefined };
		const ring: unknown[] = [`note ${BEARER}`];
		ring.push(ring);
		const plain: unknown[] = ["plain note"];
		plain.push(plain);
		const result = toolResultMessage("call_ring", `file holds ${BEARER}`, {
			toolName: "bash",
			details: { ring, plain },
		});
		await withEnv({ OMP_AUTH_BROKER_TOKEN_FILE: file }, async () => {
			void streamSimple(capture, { messages: [user("go"), result] });
			const sent = await dispatched.promise;
			const sentResult = sent.messages[1] as typeof result;
			expect(sentResult.content).toEqual([{ type: "text", text: `file holds ${MASKED}` }]);
			const details = sentResult.details as { ring: unknown[]; plain: unknown[] };
			expect(details.ring[0]).toBe(`note ${MASKED_2}`);
			expect(details.ring[1]).toBe(details.ring);
			expect(details.plain).toBe(plain);
			expect(ring[0]).toBe(`note ${BEARER}`);
		});
	});

	test("is masked in the field names of tool schemas and tool-call arguments after a rotation; names that mask alike stay apart", async () => {
		await acceptFileBearer();
		const dispatched = Promise.withResolvers<Context>();
		registerCustomApi(CAPTURE_API, (_model, context) => {
			dispatched.resolve(context);
			return new AssistantMessageEventStream();
		});
		const capture: Model<Api> = { ...model, api: CAPTURE_API, compat: undefined };
		const marker = Symbol("schema-marker");
		const properties = {
			[BEARER]: { type: "string" },
			[ROTATED]: { type: "number" },
			plain: { type: "boolean" },
			[marker]: "kept",
		};
		const tool = {
			name: "deploy",
			description: "Deploys",
			parameters: { type: "object", properties },
		} as unknown as Tool;
		const call = turn([{ type: "toolCall", id: "call_keys", name: "deploy", arguments: { [ROTATED]: "value" } }]);
		await fs.writeFile(file, JSON.stringify({ url: BROKER_URL, token: ROTATED }), { mode: 0o600 });
		await withEnv({ OMP_AUTH_BROKER_TOKEN_FILE: file }, async () => {
			void streamSimple(capture, { messages: [user("go"), call], tools: [tool] });
			await dispatched.promise;
		});
		const sent = await dispatched.promise;
		const sentSchema = sent.tools?.[0]?.parameters as { properties?: Record<PropertyKey, unknown> } | undefined;
		const sentProperties = sentSchema?.properties ?? {};
		expect(Object.keys(sentProperties)).toEqual([MASKED, MASKED_2, "plain"]);
		expect([sentProperties[MASKED], sentProperties[MASKED_2]]).toEqual([{ type: "string" }, { type: "number" }]);
		expect(sentProperties[marker]).toBe("kept");
		const sentCall = (sent.messages[1] as AssistantMessage).content[0];
		expect(sentCall.type === "toolCall" ? sentCall.arguments : undefined).toEqual({ [MASKED]: "value" });
		const wire = JSON.stringify([sent.tools, sent.messages]);
		expect(wire).not.toContain(BEARER);
		expect(wire).not.toContain(ROTATED);
	});

	test("keeps a tool schema valid after a rotation: its required list names the masked property names, each once", async () => {
		await acceptFileBearer();
		const dispatched = Promise.withResolvers<Context>();
		registerCustomApi(CAPTURE_API, (_model, context) => {
			dispatched.resolve(context);
			return new AssistantMessageEventStream();
		});
		const capture: Model<Api> = { ...model, api: CAPTURE_API, compat: undefined };
		const tool = {
			name: "deploy",
			description: "Deploys",
			parameters: {
				type: "object",
				properties: {
					[BEARER]: { type: "string" },
					[ROTATED]: { type: "number" },
					plain: { type: "boolean" },
				},
				required: [BEARER, ROTATED, "plain"],
			},
		} as unknown as Tool;
		await fs.writeFile(file, JSON.stringify({ url: BROKER_URL, token: ROTATED }), { mode: 0o600 });
		await withEnv({ OMP_AUTH_BROKER_TOKEN_FILE: file }, async () => {
			void streamSimple(capture, { messages: [user("go")], tools: [tool] });
			await dispatched.promise;
		});
		const sent = (await dispatched.promise).tools?.[0]?.parameters as
			| { properties?: Record<string, unknown>; required?: string[] }
			| undefined;
		const names = Object.keys(sent?.properties ?? {});
		expect(names).toEqual([MASKED, MASKED_2, "plain"]);
		expect(sent?.required).toEqual([MASKED, MASKED_2, "plain"]);
		expect((sent?.required ?? []).filter(name => !names.includes(name))).toEqual([]);
		expect(JSON.stringify(sent)).not.toContain(BEARER);
		expect(JSON.stringify(sent)).not.toContain(ROTATED);
	});

	test.each([
		["allOf", { allOf: [{ required: [BEARER, ROTATED] }] }, [false, false, false, true]],
		["dependentRequired", { dependentRequired: { [BEARER]: [ROTATED] } }, [true, false, true, true]],
	] as const)(
		"keeps what a tool schema's %s requires after a rotation, as the JSON Schema validator checks it",
		async (_keyword, requirement, expected) => {
			await acceptFileBearer();
			const dispatched = Promise.withResolvers<Context>();
			registerCustomApi(CAPTURE_API, (_model, context) => {
				dispatched.resolve(context);
				return new AssistantMessageEventStream();
			});
			const capture: Model<Api> = { ...model, api: CAPTURE_API, compat: undefined };
			const schema = {
				type: "object",
				properties: { [BEARER]: { type: "string" }, [ROTATED]: { type: "string" }, plain: { type: "string" } },
				...requirement,
			};
			const tool = { name: "deploy", description: "Deploys", parameters: schema } as unknown as Tool;
			await fs.writeFile(file, JSON.stringify({ url: BROKER_URL, token: ROTATED }), { mode: 0o600 });
			await withEnv({ OMP_AUTH_BROKER_TOKEN_FILE: file }, async () => {
				void streamSimple(capture, { messages: [user("go")], tools: [tool] });
				await dispatched.promise;
			});
			const sent = (await dispatched.promise).tools?.[0]?.parameters as
				| { properties?: Record<string, unknown> }
				| undefined;
			const [bearerName, rotatedName] = Object.keys(sent?.properties ?? {});
			expect([bearerName, rotatedName]).toEqual([MASKED, MASKED_2]);
			const instances: Array<Record<string, string>> = [
				{ plain: "c" },
				{ [BEARER]: "a", plain: "c" },
				{ [ROTATED]: "b" },
				{ [BEARER]: "a", [ROTATED]: "b" },
			];
			const renamed = (instance: Record<string, string>) =>
				Object.fromEntries(
					Object.entries(instance).map(([key, value]) => [
						key === BEARER ? bearerName : key === ROTATED ? rotatedName : key,
						value,
					]),
				);
			expect(instances.map(instance => isJsonSchemaValueValid(schema, instance))).toEqual([...expected]);
			expect(instances.map(instance => isJsonSchemaValueValid(sent, renamed(instance)))).toEqual([...expected]);
			expect(JSON.stringify(sent)).not.toContain(BEARER);
			expect(JSON.stringify(sent)).not.toContain(ROTATED);
		},
	);

	test("keeps each local $ref pointing at its own definition after a rotation, as the JSON Schema validator checks it", async () => {
		await acceptFileBearer();
		const dispatched = Promise.withResolvers<Context>();
		registerCustomApi(CAPTURE_API, (_model, context) => {
			dispatched.resolve(context);
			return new AssistantMessageEventStream();
		});
		const capture: Model<Api> = { ...model, api: CAPTURE_API, compat: undefined };
		const schema = {
			type: "object",
			$defs: { [BEARER]: { type: "string" }, [ROTATED]: { type: "number" } },
			properties: {
				needsNumber: { $ref: `#/$defs/${ROTATED}` },
				needsString: { $ref: `#/$defs/${BEARER}` },
			},
		};
		const tool = { name: "deploy", description: "Deploys", parameters: schema } as unknown as Tool;
		await fs.writeFile(file, JSON.stringify({ url: BROKER_URL, token: ROTATED }), { mode: 0o600 });
		await withEnv({ OMP_AUTH_BROKER_TOKEN_FILE: file }, async () => {
			void streamSimple(capture, { messages: [user("go")], tools: [tool] });
			await dispatched.promise;
		});
		const sent = (await dispatched.promise).tools?.[0]?.parameters;
		const instances = [
			{ needsNumber: 4, needsString: "a" },
			{ needsNumber: "a", needsString: 4 },
			{ needsNumber: 4 },
			{ needsString: 4 },
			{ needsNumber: "a" },
		];
		expect(instances.map(instance => isJsonSchemaValueValid(schema, instance))).toEqual([
			true,
			false,
			true,
			false,
			false,
		]);
		expect(instances.map(instance => isJsonSchemaValueValid(sent, instance))).toEqual([
			true,
			false,
			true,
			false,
			false,
		]);
		expect(JSON.stringify(sent)).not.toContain(BEARER);
		expect(JSON.stringify(sent)).not.toContain(ROTATED);
	});

	test("is masked in requests sent by the embedding, rerank, speech and image transports called directly", async () => {
		const unread = "fixtureDirectTransportBearer6607";
		await fs.writeFile(file, JSON.stringify({ url: BROKER_URL, token: unread }), { mode: 0o600 });
		const bodies: string[] = [];
		const fetch = async (_url: string | URL | Request, init?: RequestInit) => {
			bodies.push(String(init?.body));
			return new Response("{}", { status: 500 });
		};
		const options = { apiKey: PLACEHOLDER_CREDENTIAL, fetch };
		const text = `the file holds ${unread}`;
		const image = (api: Api, provider: string, id: string, baseUrl: string) =>
			testModel(api, provider, id, { baseUrl }) as Model<Api>;
		await withEnv({ OMP_AUTH_BROKER_TOKEN_FILE: file }, async () => {
			const calls: Array<() => Promise<unknown>> = [
				() =>
					embedOpenAI(
						testModel("openai-embeddings", "openai", "text-embedding-3-small", {
							baseUrl: "https://api.openai.com/v1",
						}),
						{ input: [text], encodingFormat: "float" },
						options,
					),
				() =>
					rerankOpenRouter(
						testModel("openrouter-rerank", "openrouter", "cohere/rerank-v3.5", {
							baseUrl: "https://openrouter.ai/api/v1",
						}),
						{ query: text, documents: [text] },
						options,
					),
				() =>
					synthesizeOpenAiSpeech(
						testModel("openai-speech", "openai", "gpt-4o-mini-tts", { baseUrl: "https://api.openai.com/v1" }),
						{ text, format: "mp3" },
						options,
					),
				() =>
					generateOpenAIImage(
						image("openai-images", "openai", "gpt-image-1", "https://api.openai.com/v1"),
						{ prompt: text },
						options,
					),
				() =>
					generateOpenRouterImage(
						image("openrouter-images", "openrouter", "fixture/image-model", "https://openrouter.ai/api/v1"),
						{ prompt: text },
						options,
					),
				() =>
					generateGoogleImage(
						image(
							"google-generative-ai",
							"google",
							"gemini-2.5-flash-image",
							"https://generativelanguage.googleapis.com/v1beta",
						),
						{ prompt: text },
						options,
					),
			];
			for (const call of calls) await call().catch(() => undefined);
		});
		expect(bodies).toHaveLength(6);
		for (const body of bodies) {
			expect(body).not.toContain(unread);
			expect(body).toContain(MASKED);
		}
	});
});
