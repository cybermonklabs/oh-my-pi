import {
	type CapturedHttpErrorResponse,
	finalizeErrorDisplayMessage,
	type RawHttpRequestDump,
	rewriteClinePassError,
	rewriteCopilotError,
} from "../utils/http-inspector";
import { isOpenCodeFreeTierGateMessage, LLAMA_CPP_TOOL_CALL_PARSE_PATTERN } from "./flags";

function rewriteOllamaToolCallJsonError(message: string): string {
	if (!LLAMA_CPP_TOOL_CALL_PARSE_PATTERN.test(message)) return message;
	return `Local Ollama model emitted malformed tool-call JSON and llama.cpp rejected it (HTTP 500). This is usually a deterministic model-output failure after context degradation, not a transient server outage; reload the model or reduce context, then retry.\n${message}`;
}

/** Matched on the provider's text, not the provider id, so custom providers fronting Zen get it too. */
function rewriteOpenCodeFreeTierError(message: string): string {
	if (!isOpenCodeFreeTierGateMessage(message)) return message;
	return `OpenCode Console only serves its free models to the OpenCode app, so omp cannot use this one; your key still works for paid Console models. Pick another model with /model, or run this one in OpenCode.\n${message}`;
}

/** Inputs that steer {@link formatDisplayMessage}. */
export interface FormatDisplayMessageOptions {
	/** When present, the raw request is dumped and its path named for 400-class failures. */
	rawRequestDump?: RawHttpRequestDump;
	/** Captured non-2xx response body, folded into the message when available. */
	capturedErrorResponse?: CapturedHttpErrorResponse;
	/** Provider id; gates provider-specific user-facing rewrites. */
	provider?: string;
}

/**
 * Format a provider error the way omp shows it: the provider's text with the
 * response's retry hint, the rejected request's dump path and any
 * provider-specific rewrite. Display only: the dump path is local text, so
 * no decision may read the result. Providers store it as `errorDisplayMessage`.
 */
export async function formatDisplayMessage(error: unknown, opts: FormatDisplayMessageOptions = {}): Promise<string> {
	let message = await finalizeErrorDisplayMessage(error, opts.rawRequestDump, opts.capturedErrorResponse);
	if (opts.provider === "github-copilot") {
		message = rewriteCopilotError(message, error, opts.provider);
	}
	if (opts.provider === "cline-pass") {
		message = rewriteClinePassError(message, opts.provider);
	}
	if (opts.provider === "ollama") {
		message = rewriteOllamaToolCallJsonError(message);
	}
	message = rewriteOpenCodeFreeTierError(message);
	return message;
}
