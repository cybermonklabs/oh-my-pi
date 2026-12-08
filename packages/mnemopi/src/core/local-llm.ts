import {
	type Api,
	type ApiKey,
	type AssistantMessage,
	completeSimple,
	type FetchImpl,
	type Model,
	retryTransientCompletion,
	withAuth,
} from "@oh-my-pi/pi-ai";
import { ProviderHttpError } from "@oh-my-pi/pi-ai/error";
import { guardedRequestUrl, guardModelRequest } from "@oh-my-pi/pi-ai/model-call-guard";
import { holdBeforeDispatch } from "@oh-my-pi/pi-ai/utils/dispatch-hold";
import { fetchWithRetry } from "@oh-my-pi/pi-utils";
import { configuredModel, configuredRequestError, retryUnlessCyberPolicy } from "./guard-model";
import { callHostLlm, getHostLlmBackend } from "./llm-backends";
import { envFlag, envInt, envString } from "../util/env";
import { fetchBehindHold } from "./remote-dispatch";
import {
	activeDispatchHold,
	getMnemopiRuntimeOptions,
	isPiAiModel,
	type MnemopiLlmCompleteOptions,
	type MnemopiLlmCompletion,
} from "./runtime-options";

export interface RemoteLlmOptions {
	fetch?: FetchImpl;
}

function activeLlmOptions() {
	return getMnemopiRuntimeOptions()?.llm;
}

function activeCustomCompletion(): MnemopiLlmCompletion | undefined {
	return activeLlmOptions()?.complete;
}

function activePiAiModel(): Model<Api> | undefined {
	const model = activeLlmOptions()?.model;
	return isPiAiModel(model) ? model : undefined;
}

function stripTrailingSlash(value: string): string {
	let end = value.length;
	while (end > 0 && value.charCodeAt(end - 1) === 47) {
		end -= 1;
	}
	return end === value.length ? value : value.slice(0, end);
}

function llmEnabled(): boolean {
	const active = activeLlmOptions();
	if (active?.enabled !== undefined) {
		return active.enabled;
	}
	if (activeCustomCompletion() !== undefined || activePiAiModel() !== undefined) {
		return true;
	}
	return envFlag("MNEMOPI_LLM_ENABLED", true);
}

function llmMaxTokens(): number {
	const active = activeLlmOptions();
	if (active?.maxTokens !== undefined) {
		return active.maxTokens;
	}
	return envInt("MNEMOPI_LLM_MAX_TOKENS", 2048);
}

function hostLlmEnabled(): boolean {
	if (activeCustomCompletion() !== undefined || activePiAiModel() !== undefined) {
		return false;
	}
	const active = activeLlmOptions();
	if (active?.baseUrl !== undefined || (typeof active?.model === "string" && active.model !== "")) {
		return false;
	}
	return envFlag("MNEMOPI_HOST_LLM_ENABLED", false);
}

function llmBaseUrl(): string {
	const active = activeLlmOptions();
	if (active?.baseUrl !== undefined) {
		return stripTrailingSlash(active.baseUrl);
	}
	return stripTrailingSlash(envString("MNEMOPI_LLM_BASE_URL"));
}

function llmModelName(): string {
	const model = activeLlmOptions()?.model;
	if (typeof model === "string") {
		return model;
	}
	return envString("MNEMOPI_LLM_MODEL") || "local";
}

function llmApiKey(): ApiKey {
	const active = activeLlmOptions();
	if (active?.apiKey !== undefined) {
		return active.apiKey;
	}
	return envString("MNEMOPI_LLM_API_KEY");
}

export async function callConfiguredCompletion(
	prompt: string,
	temperature: number,
	opts: MnemopiLlmCompleteOptions = {},
): Promise<string | null> {
	const completion = activeCustomCompletion();
	if (completion !== undefined) {
		const raw = await completion(prompt, {
			maxTokens: opts.maxTokens ?? llmMaxTokens(),
			temperature,
			timeout: opts.timeout,
			provider: opts.provider,
			model: opts.model,
			task: opts.task,
			beforeDispatch: activeDispatchHold(),
		});
		return typeof raw === "string" ? raw : null;
	}
	const model = activePiAiModel();
	if (model === undefined) {
		return null;
	}
	try {
		const message = await retryTransientCompletion(
			() =>
				completeSimple(
					model,
					{
						messages: [{ role: "user", content: prompt, timestamp: Date.now() }],
					},
					{
						apiKey: llmApiKey() || undefined,
						maxTokens: opts.maxTokens ?? llmMaxTokens(),
						temperature,
						beforeDispatch: activeDispatchHold(),
					},
				),
			{ provider: model.provider },
		);
		return assistantText(message).trim() || null;
	} catch {
		return null;
	}
}

function assistantText(message: AssistantMessage): string {
	return message.content
		.filter((block): block is Extract<AssistantMessage["content"][number], { type: "text" }> => block.type === "text")
		.map(block => block.text)
		.join("\n");
}

function hostBackendWillHandleCall(): boolean {
	return llmEnabled() && hostLlmEnabled() && getHostLlmBackend() !== null;
}

export function configuredLlmWillHandleCall(): boolean {
	return llmEnabled() && (activeCustomCompletion() !== undefined || activePiAiModel() !== undefined);
}

/** The host LLM's trimmed answer (provider/model from the environment), or null when empty; shared by host-first callers. */
export async function callHostLlmText(prompt: string, maxTokens: number, temperature: number): Promise<string | null> {
	const raw = await callHostLlm(prompt, {
		maxTokens,
		temperature,
		timeout: 15,
		provider: envString("MNEMOPI_HOST_LLM_PROVIDER").trim() || null,
		model: envString("MNEMOPI_HOST_LLM_MODEL").trim() || null,
		beforeDispatch: activeDispatchHold(),
	});
	const text = typeof raw === "string" ? raw.trim() : "";
	return text === "" ? null : text;
}

export function cleanOutput(text: string): string {
	return text
		.replaceAll("<|assistant|>", "")
		.replaceAll("<|user|>", "")
		.replaceAll("</s>", "")
		.trim()
		.replace(/^(?:\s*<think>[\s\S]*?<\/think>)+\s*/i, "")
		.replace(/^(Summarize the following memories.*?[.!?:]\s*)/is, "")
		.replace(/^(Preserve facts.*?[.!?:]\s*)/is, "")
		.replace(/^Source:.*?\n/im, "")
		.replace(/^\s*[-*]\s.*\n/gm, "")
		.trim();
}

export function llmAvailable(): boolean {
	if (configuredLlmWillHandleCall()) {
		return true;
	}
	if (hostBackendWillHandleCall()) {
		return true;
	}
	return llmEnabled() && llmBaseUrl() !== "";
}

export async function callRemoteLlm(
	prompt: string,
	temperature = 0.3,
	options: RemoteLlmOptions = {},
): Promise<string | null> {
	if (activeLlmOptions()?.allowRemote?.() === false) return null;
	const baseUrl = llmBaseUrl();
	if (baseUrl === "") {
		return null;
	}

	const modelName = llmModelName();
	const body = JSON.stringify({
		model: modelName,
		messages: [{ role: "user", content: prompt }],
		max_tokens: llmMaxTokens(),
		temperature,
		stop: ["</s>", "<|user|>"],
	});
	// The request goes out by raw fetch, past pi-ai's dispatch functions, so it meets the model-call guards
	// itself. `guardModelRequest` holds it before it starts and reports an error it meets (a `cyber_policy`
	// refusal included) to the guards before the catch below sees it; the URL reads them again before each
	// attempt, and `fetchBehindHold` once more in the step of each send after the dispatch hold, so a held
	// attempt sends nothing, unretried. A `cyber_policy` refusal is never retried. Every failure still ends
	// the call with no summary (null).
	const model = configuredModel(modelName, baseUrl);
	const url = guardedRequestUrl(model, `${baseUrl}/chat/completions`);
	const hold = activeDispatchHold();
	const send = options.fetch ?? fetch;
	// A refusal is the host's policy, not a network failure: aborting the
	// request ends fetchWithRetry at once instead of retrying it with backoff.
	const refused = new AbortController();
	const fetchImpl = fetchBehindHold(
		(input, init) => {
			if (activeLlmOptions()?.allowRemote?.() === false) {
				const error = new Error("Remote LLM is not allowed");
				refused.abort(error);
				throw error;
			}
			return send(input, init);
		},
		hold,
		model,
	);
	try {
		return await guardModelRequest(model, async () => {
			// withAuth re-resolves the key on 401 (force-refresh, then sibling
			// rotation) when the configured key is a resolver. An empty static key
			// attempts without an Authorization header (local/proxy setups).
			const response = await withAuth(llmApiKey(), async key => {
				// The deadline bounds the endpoint, not a wait the host imposes, so
				// wait the hold out before arming it. This wait does not gate the
				// send: `fetchImpl` does, reading the hold in the same step as each
				// attempt's fetch. A hold that closes between retries still parks
				// the next attempt there, and can expire the deadline.
				await holdBeforeDispatch(hold);
				const headers: Record<string, string> = { "Content-Type": "application/json" };
				if (key !== "") {
					headers.Authorization = `Bearer ${key}`;
				}
				const res = await fetchWithRetry(url, {
					method: "POST",
					headers,
					body,
					signal: AbortSignal.any([refused.signal, AbortSignal.timeout(60000)]),
					fetch: fetchImpl,
					shouldRetryResponse: retryUnlessCyberPolicy,
				});
				if (res.status === 401) {
					throw new ProviderHttpError("mnemopi remote LLM request unauthorized (401)", 401, {
						headers: res.headers,
					});
				}
				return res;
			});
			if (!response.ok) {
				throw await configuredRequestError("mnemopi remote LLM request failed", response);
			}
			const data = (await response.json()) as {
				choices?: Array<{ message?: { content?: unknown } }>;
			};
			const content = data.choices?.[0]?.message?.content;
			return typeof content === "string" ? content : null;
		});
	} catch {
		return null;
	}
}

export async function callLocalLlm(_prompt: string): Promise<string | null> {
	return null;
}
