import type { Api, KnownApi, RUNNER_APIS } from "@oh-my-pi/pi-catalog/types";

/**
 * Whether each built-in API's transport serves a model whose `baseUrl` is empty: `true` where it
 * falls back to a default endpoint of its own or never reads `baseUrl`, `false` where every request
 * would be built on a relative root or fails for lack of one. Each entry names the code that decides.
 * Adding an API to the catalog requires an entry here.
 */
const SERVES_EMPTY_BASE_URL = {
	// openai-completions.ts:1961: throws "OpenAI request setup did not resolve a base URL".
	"openai-completions": false,
	// openai-responses.ts:804: `baseUrl ?? default` keeps "", so the request goes to `/responses`.
	"openai-responses": false,
	// stream.ts:928/945: dispatched to the two transports above.
	openrouter: false,
	// openai-codex-responses.ts:1263: `model.baseUrl || CODEX_BASE_URL`.
	"openai-codex-responses": true,
	// azure-openai-responses.ts:285-296: `azureBaseUrl`, AZURE_OPENAI_BASE_URL or
	// AZURE_OPENAI_RESOURCE_NAME come first; without them :298 throws a configuration error naming them.
	"azure-openai-responses": true,
	// anthropic-http-options.ts:52 and anthropic-state.ts:14-16 turn "" into no URL, and
	// anthropic-client.ts:227 then uses https://api.anthropic.com.
	"anthropic-messages": true,
	// amazon-bedrock.ts:176: the region's `bedrock-runtime` host.
	"bedrock-converse-stream": true,
	// google.ts:38: https://generativelanguage.googleapis.com/v1beta.
	"google-generative-ai": true,
	// google-gemini-cli.ts:573-584: the Antigravity fallbacks or DEFAULT_ENDPOINT.
	"google-gemini-cli": true,
	// google-vertex.ts:70-91: the host comes from the location; `baseUrl` is never read.
	"google-vertex": true,
	// ollama.ts:97-100: https://ollama.com.
	"ollama-chat": true,
	// cursor.ts:1470: CURSOR_API_URL.
	"cursor-agent": true,
	// factory-droid.ts:143 and :147-151: Factory's host for the account's region.
	"factory-droid-agent": true,
	// gitlab-duo-workflow.ts:1043: https://gitlab.com.
	"gitlab-duo-agent": true,
	// devin.ts:242: DEVIN_API_URL.
	"devin-agent": true,
	// apple-foundation-models.ts runs on the device and never reads `baseUrl`.
	"apple-foundation-models": true,
	// coding-agent's tiny/local-inference-api.ts runs on the device and never reads `baseUrl`.
	"local-inference": true,
	// coding-agent's web/search/index.ts picks a search provider and never reads `baseUrl`.
	"web-search": true,
	// judgment/native.ts:346 keeps "" (`options.baseUrl ?? typesafeBaseUrl()`), and the wires
	// build `${baseUrl}/v1/systemone`, `/decisions` or `/{model}` (systemone.ts:116, :198;
	// openai-decisions.ts:109).
	typesafe: false,
	"openrouter-decisions": false,
	"openai-decisions": false,
	"workers-ai-systemone": false,
	// images/shared.ts:36 throws "has no base URL" (openai-images.ts:55, openrouter-images.ts:26).
	"openai-images": false,
	"openrouter-images": false,
	// speech/transport.ts:29: `${model.baseUrl}/tts` or `/audio/speech`.
	"xai-tts": false,
	"openai-speech": false,
	// embeddings/openai-embeddings.ts:116: `${model.baseUrl}/embeddings`.
	"openai-embeddings": false,
	// rerank/openrouter-rerank.ts:103: `${model.baseUrl}/rerank`.
	"openrouter-rerank": false,
	// video/openrouter-video.ts:38: every video request starts at `model.baseUrl`.
	"openrouter-video": false,
	// transcription/openai-transcriptions.ts:103: `${model.baseUrl}/audio/transcriptions`.
	"openai-transcriptions": false,
} as const satisfies Record<KnownApi | (typeof RUNNER_APIS)[number], boolean>;

/**
 * Whether `api`'s transport serves a model whose `baseUrl` is empty (`SERVES_EMPTY_BASE_URL`). An
 * API the catalog does not know (an extension's own transport) decides its endpoint itself, so it
 * counts as serving one.
 */
export function apiServesEmptyBaseUrl(api: Api): boolean {
	const known: Readonly<Record<string, boolean>> = SERVES_EMPTY_BASE_URL;
	return Object.hasOwn(known, api) ? known[api] === true : true;
}
