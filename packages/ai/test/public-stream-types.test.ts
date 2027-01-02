/**
 * The public stream entries keep the parameters and return types they had before guarded requests existed. A guarded
 * request uses a `*WithPolicy` twin; the public entry takes no policy. The type check of this file is the row: each
 * `holds<Same<…>>()` compiles only when the export's tuple is the literal one, length and optionality included.
 */
import { describe, expect, it } from "bun:test";
import { streamGitLabDuo } from "@oh-my-pi/pi-ai/providers/gitlab-duo";
import {
	type OpenAICodexCompactionBody,
	type OpenAICodexCompactionStreamOptions,
	openCodexCompactionEventStream,
	streamOpenAICodexResponses as directCodex,
} from "@oh-my-pi/pi-ai/providers/openai-codex-responses";
import {
	type OpenAIResponsesCompactionStreamOptions,
	streamOpenAIResponses as directResponses,
	openOpenAIResponsesCompactionEventStream,
} from "@oh-my-pi/pi-ai/providers/openai-responses";
import * as lazy from "@oh-my-pi/pi-ai/providers/register-builtins";
import type { Api, Context, Model, OptionsForApi, SimpleStreamOptions } from "@oh-my-pi/pi-ai/types";
import type { AssistantMessageEventStream } from "@oh-my-pi/pi-ai/utils/event-stream";
import type { SendPolicy } from "@oh-my-pi/pi-ai/utils/send-policy";

/** `true` only when X and Y are one type: a tuple's length and each element's optionality count. */
type Same<X, Y> = (<T>() => T extends X ? 1 : 2) extends <T>() => T extends Y ? 1 : 2 ? true : false;
/** Compiles only when its type argument is `true`. */
function holds<_T extends true>(): void {}

/** The parent's stream tuple: three parameters, options required. */
type StreamTuple<A extends Api> = [Model<A>, Context, OptionsForApi<A>];

// Each lazy export, with the API its factory was made for.
holds<Same<Parameters<typeof lazy.streamAnthropic>, StreamTuple<"anthropic-messages">>>();
holds<Same<Parameters<typeof lazy.streamAzureOpenAIResponses>, StreamTuple<"azure-openai-responses">>>();
holds<Same<Parameters<typeof lazy.streamGoogle>, StreamTuple<"google-generative-ai">>>();
holds<Same<Parameters<typeof lazy.streamGoogleInteractions>, StreamTuple<"google-interactions">>>();
holds<Same<Parameters<typeof lazy.streamGoogleVertex>, StreamTuple<"google-vertex">>>();
holds<Same<Parameters<typeof lazy.streamKiro>, StreamTuple<"kiro-api">>>();
holds<Same<Parameters<typeof lazy.streamOpenAICodexResponses>, StreamTuple<"openai-codex-responses">>>();
holds<Same<Parameters<typeof lazy.streamOpenAICompletions>, StreamTuple<"openai-completions">>>();
holds<Same<Parameters<typeof lazy.streamOpenAIResponses>, StreamTuple<"openai-responses">>>();
holds<Same<Parameters<typeof lazy.streamCursor>, StreamTuple<"cursor-agent">>>();
holds<Same<Parameters<typeof lazy.streamDevin>, StreamTuple<"devin-agent">>>();
holds<Same<Parameters<typeof lazy.streamAntigravityCli>, StreamTuple<"antigravity-acp">>>();
holds<Same<Parameters<typeof lazy.streamAppleFoundationModels>, StreamTuple<"apple-foundation-models">>>();
holds<Same<Parameters<typeof lazy.streamOllama>, StreamTuple<"ollama-chat">>>();
holds<Same<Parameters<typeof lazy.streamBedrock>, StreamTuple<"bedrock-converse-stream">>>();

holds<Same<ReturnType<typeof lazy.streamAnthropic>, AssistantMessageEventStream>>();
holds<Same<ReturnType<typeof lazy.streamAzureOpenAIResponses>, AssistantMessageEventStream>>();
holds<Same<ReturnType<typeof lazy.streamGoogle>, AssistantMessageEventStream>>();
holds<Same<ReturnType<typeof lazy.streamGoogleInteractions>, AssistantMessageEventStream>>();
holds<Same<ReturnType<typeof lazy.streamGoogleVertex>, AssistantMessageEventStream>>();
holds<Same<ReturnType<typeof lazy.streamKiro>, AssistantMessageEventStream>>();
holds<Same<ReturnType<typeof lazy.streamOpenAICodexResponses>, AssistantMessageEventStream>>();
holds<Same<ReturnType<typeof lazy.streamOpenAICompletions>, AssistantMessageEventStream>>();
holds<Same<ReturnType<typeof lazy.streamOpenAIResponses>, AssistantMessageEventStream>>();
holds<Same<ReturnType<typeof lazy.streamCursor>, AssistantMessageEventStream>>();
holds<Same<ReturnType<typeof lazy.streamDevin>, AssistantMessageEventStream>>();
holds<Same<ReturnType<typeof lazy.streamAntigravityCli>, AssistantMessageEventStream>>();
holds<Same<ReturnType<typeof lazy.streamAppleFoundationModels>, AssistantMessageEventStream>>();
holds<Same<ReturnType<typeof lazy.streamOllama>, AssistantMessageEventStream>>();
holds<Same<ReturnType<typeof lazy.streamBedrock>, AssistantMessageEventStream>>();

// The direct provider entries.
holds<Same<Parameters<typeof directCodex>, StreamTuple<"openai-codex-responses">>>();
holds<Same<ReturnType<typeof directCodex>, AssistantMessageEventStream>>();
holds<Same<Parameters<typeof directResponses>, StreamTuple<"openai-responses">>>();
holds<Same<ReturnType<typeof directResponses>, AssistantMessageEventStream>>();
holds<Same<Parameters<typeof streamGitLabDuo>, [Model<Api>, Context, SimpleStreamOptions?]>>();
holds<Same<ReturnType<typeof streamGitLabDuo>, AssistantMessageEventStream>>();

// The compaction openers.
holds<
	Same<
		Parameters<typeof openCodexCompactionEventStream>,
		[Model<"openai-codex-responses">, OpenAICodexCompactionBody, OpenAICodexCompactionStreamOptions]
	>
>();
holds<Same<ReturnType<typeof openCodexCompactionEventStream>, Promise<AsyncGenerator<Record<string, unknown>>>>>();
holds<
	Same<
		Parameters<typeof openOpenAIResponsesCompactionEventStream>,
		[Model<"openai-responses">, Record<string, unknown>, OpenAIResponsesCompactionStreamOptions]
	>
>();
holds<
	Same<
		ReturnType<typeof openOpenAIResponsesCompactionEventStream>,
		Promise<AsyncGenerator<Record<string, unknown>> | undefined>
	>
>();

// Controls: `Same` tells apart the two shapes a regression would take.
type WithPolicy = [...StreamTuple<"anthropic-messages">, SendPolicy?];
type OptionalOptions = [Model<"openai-codex-responses">, Context, OptionsForApi<"openai-codex-responses">?];
// @ts-expect-error A fourth optional parameter makes another tuple.
holds<Same<StreamTuple<"anthropic-messages">, WithPolicy>>();
// @ts-expect-error Optional options make another tuple.
holds<Same<StreamTuple<"openai-codex-responses">, OptionalOptions>>();

describe("public stream entries", () => {
	it("take three parameters at run time", () => {
		const entries = {
			streamAnthropic: lazy.streamAnthropic,
			streamAzureOpenAIResponses: lazy.streamAzureOpenAIResponses,
			streamGoogle: lazy.streamGoogle,
			streamGoogleInteractions: lazy.streamGoogleInteractions,
			streamGoogleVertex: lazy.streamGoogleVertex,
			streamKiro: lazy.streamKiro,
			streamOpenAICodexResponses: lazy.streamOpenAICodexResponses,
			streamOpenAICompletions: lazy.streamOpenAICompletions,
			streamOpenAIResponses: lazy.streamOpenAIResponses,
			streamCursor: lazy.streamCursor,
			streamDevin: lazy.streamDevin,
			streamAntigravityCli: lazy.streamAntigravityCli,
			streamAppleFoundationModels: lazy.streamAppleFoundationModels,
			streamOllama: lazy.streamOllama,
			streamBedrock: lazy.streamBedrock,
			directCodex,
			directResponses,
			streamGitLabDuo,
			openCodexCompactionEventStream,
			openOpenAIResponsesCompactionEventStream,
		};
		const arities = Object.fromEntries(Object.entries(entries).map(([name, entry]) => [name, entry.length]));
		expect(arities).toEqual(Object.fromEntries(Object.keys(entries).map(name => [name, 3])));
	});
});
