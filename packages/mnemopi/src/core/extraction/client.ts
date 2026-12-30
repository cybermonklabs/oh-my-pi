import { type ApiKey, type FetchImpl, withAuth } from "@oh-my-pi/pi-ai";
import * as AIError from "@oh-my-pi/pi-ai/error";
import { assertModelCallAllowed } from "@oh-my-pi/pi-ai/model-call-guard";
import { RefusalWalk } from "@oh-my-pi/pi-ai/refusal-walk";
import { sendFollowingRedirects } from "@oh-my-pi/pi-utils";

import { configuredModel } from "../guard-model";
import { getDiagnostics } from "./diagnostics";
import { EXTRACTION_SYSTEM_PROMPT, EXTRACTION_USER_TEMPLATE } from "./prompts";

export const DEFAULT_EXTRACTION_MODEL = process.env.MNEMOPI_EXTRACTION_MODEL || "google/gemini-2.5-flash";
export const OPENROUTER_BASE_URL = (process.env.OPENROUTER_BASE_URL || "https://openrouter.ai/api/v1").replace(
	/\/+$/,
	"",
);
export const FALLBACK_MODELS = ["google/gemini-flash-latest"] as const;
const RATE_LIMIT_BACKOFF_BASE_MS = 1_000;
const RATE_LIMIT_BACKOFF_MAX_MS = 30_000;
const FALLBACK_MODEL_DELAY_MS = 1_000;

export interface ChatMessage {
	role: string;
	content: string;
}

export interface ExtractedFact {
	subject?: string;
	predicate?: string;
	object?: string;
	timestamp?: string;
	source?: number;
	confidence?: number;
	[key: string]: unknown;
}

export interface ExtractionClientOptions {
	model?: string | null;
	apiKey?: ApiKey | null;
	baseUrl?: string | null;
	fetch?: FetchImpl;
}

function sleep(ms: number): Promise<void> {
	const { promise, resolve } = Promise.withResolvers<void>();
	setTimeout(resolve, ms);
	return promise;
}

function authHeader(apiKey: string): Record<string, string> {
	const headers: Record<string, string> = { "Content-Type": "application/json" };
	if (apiKey !== "") {
		headers.Authorization = `Bearer ${apiKey}`;
	}
	return headers;
}

export class ExtractionClient {
	model: string;
	apiKey: ApiKey;
	baseUrl: string;
	/** The models tried after {@link model} fails, in order. */
	fallbackModels: readonly string[] = FALLBACK_MODELS;
	callCount = 0;
	private readonly fetchImpl: FetchImpl;

	constructor(opts: ExtractionClientOptions = {}) {
		this.model = opts.model || DEFAULT_EXTRACTION_MODEL;
		this.apiKey = opts.apiKey ?? process.env.OPENROUTER_API_KEY ?? "";
		this.baseUrl = (opts.baseUrl || OPENROUTER_BASE_URL).replace(/\/+$/, "");
		this.fetchImpl = opts.fetch ?? fetch;
	}

	async chat(messages: readonly ChatMessage[], temperature = 0, maxTokens = 4096): Promise<string> {
		const diag = getDiagnostics();
		diag.recordAttempt("cloud");
		const models = [this.model, ...this.fallbackModels.filter(m => m !== this.model)];
		let lastError: unknown = null;
		// After OpenAI refuses the request with `cyber_policy`, this request's walk skips its other OpenAI and
		// unknown-family models (`refusal-walk.ts`, families read from each configured name); a model of another
		// family still gets it, and with none left the refusal is the request's error.
		const walk = new RefusalWalk();
		let refusal: unknown;
		for (const model of walk.candidates(models, name => configuredModel(name, this.baseUrl))) {
			try {
				// withAuth re-resolves the key on 401/usage-limit (force-refresh,
				// then sibling rotation) when `apiKey` is a resolver; the 429
				// backoff loop stays inside the attempt so rate-limit retries
				// reuse the already-resolved key.
				const result = await withAuth(this.apiKey, async key => {
					let rateLimitError: unknown = null;
					for (let attempt = 0; attempt < 3; attempt += 1) {
						try {
							return await this.callApi(model, messages, temperature, maxTokens, key);
						} catch (exc) {
							// A call a guard held sent nothing, and the guard holds the next attempt and every other
							// model too (a session's cost cap refuses them all): no backoff, no retry, no walk.
							if (AIError.isHeldModelCall(exc)) throw exc;
							// OpenAI's refusal judges the content: no wait, model or credential cures it.
							if (AIError.isCyberPolicyRefusal(exc)) throw exc;
							const flags = AIError.classify(exc);
							if (AIError.is(flags, AIError.Flag.UsageLimit) || AIError.is(flags, AIError.Flag.Transient)) {
								rateLimitError = exc;
								await sleep(Math.min(RATE_LIMIT_BACKOFF_MAX_MS, RATE_LIMIT_BACKOFF_BASE_MS * 2 ** attempt));
								continue;
							}
							throw exc;
						}
					}
					throw rateLimitError;
				});
				if (result === "") {
					diag.recordNoOutput("cloud");
				}
				return result;
			} catch (exc) {
				if (AIError.isHeldModelCall(exc)) {
					diag.recordFailure("cloud", exc, "held");
					throw exc;
				}
				lastError = exc;
				if (walk.note(configuredModel(model, this.baseUrl), exc)) refusal ??= exc;
			}
			await sleep(FALLBACK_MODEL_DELAY_MS);
		}

		diag.recordFailure("cloud", refusal ?? lastError, "all_models_failed");
		return "";
	}

	async callApi(
		model: string,
		messages: readonly ChatMessage[],
		temperature: number,
		maxTokens: number,
		apiKey = "",
	): Promise<string> {
		// The guards' read right before the request leaves, in the step that sends it: a guard of the session that
		// asked for this extraction (its cost cap, a cooling route) holds it, nothing is sent, and the attempt rejects
		// with `ModelCallRefusedError` carrying the guard's reason. Each redirect hop reads them again
		// (`sendFollowingRedirects`).
		const guardModel = configuredModel(model, this.baseUrl);
		assertModelCallAllowed(guardModel);
		const response = await sendFollowingRedirects(
			this.fetchImpl,
			`${this.baseUrl}/chat/completions`,
			{
				method: "POST",
				headers: authHeader(apiKey),
				body: JSON.stringify({ model, messages, temperature, max_tokens: maxTokens }),
				signal: AbortSignal.timeout(60000),
			},
			() => assertModelCallAllowed(guardModel),
		);
		if (!response.ok) {
			// The body's reason and code, through pi-ai's shared reader, so a refusal's code reaches the classifier.
			const { detail, code } = AIError.responseErrorDetail(await response.text());
			throw new AIError.ProviderHttpError(
				`${response.status} ${detail || response.statusText}`.trim(),
				response.status,
				{
					code,
					headers: response.headers,
				},
			);
		}
		const data = (await response.json()) as {
			choices?: Array<{ message?: { content?: unknown } }>;
		};
		this.callCount += 1;
		const content = data.choices?.[0]?.message?.content;
		return typeof content === "string" ? content : "";
	}

	async extractFacts(messages: readonly ChatMessage[]): Promise<ExtractedFact[]> {
		let conversationText = "";
		for (let i = 0; i < messages.length; i += 1) {
			const msg = messages[i];
			if (msg === undefined) continue;
			const content = msg.content.trim();
			if (content !== "") {
				conversationText += `[${i}] [${msg.role || "unknown"}]: ${content}\n`;
			}
		}
		if (conversationText.trim() === "") {
			return [];
		}

		const userPrompt = EXTRACTION_USER_TEMPLATE.replace("{conversation_text}", conversationText);
		const response = await this.chat(
			[
				{ role: "system", content: EXTRACTION_SYSTEM_PROMPT },
				{ role: "user", content: userPrompt },
			],
			0,
			4096,
		);

		const diag = getDiagnostics();
		if (response === "") {
			diag.recordCall({ succeeded: false, allEmpty: true });
			return [];
		}

		try {
			const jsonStart = response.indexOf("[");
			const jsonEnd = response.lastIndexOf("]") + 1;
			if (jsonStart >= 0 && jsonEnd > jsonStart) {
				const facts = JSON.parse(response.slice(jsonStart, jsonEnd)) as unknown;
				if (Array.isArray(facts)) {
					diag.recordSuccess("cloud", facts.length);
					diag.recordCall({ succeeded: true });
					return facts as ExtractedFact[];
				}
			}
			diag.recordFailure("cloud", undefined, "no_facts_in_response");
			diag.recordCall({ succeeded: false, allEmpty: true });
		} catch (exc) {
			diag.recordFailure("cloud", exc, "json_parse_failed");
			diag.recordCall({ succeeded: false });
		}
		return [];
	}

	xtractFacts(messages: readonly ChatMessage[]): Promise<ExtractedFact[]> {
		return this.extractFacts(messages);
	}
}
