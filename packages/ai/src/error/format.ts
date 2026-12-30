import {
	appendRawHttpRequestDumpFor400,
	type CapturedHttpErrorResponse,
	formatErrorTextWithRetryHint,
	type RawHttpRequestDump,
	rewriteClinePassError,
	rewriteCopilotError,
} from "../utils/http-inspector";
import { formatErrorMessageWithRetryAfter } from "../utils/retry-after";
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

/** Inputs that steer {@link formatErrorText}'s formatter selection. */
export interface FormatMessageOptions {
	/** When present, the raw request is dumped and its path named in the display text for 400-class failures. */
	rawRequestDump?: RawHttpRequestDump;
	/** Captured non-2xx response body, folded into the message when a `rawRequestDump` is present. */
	capturedErrorResponse?: CapturedHttpErrorResponse;
	/** Provider id; gates provider-specific user-facing rewrites. */
	provider?: string;
}

/** A provider error's two texts. */
export interface FormattedErrorText {
	/** The provider's text with the response's retry hint. Decisions read it; stored as `errorMessage`. */
	message: string;
	/**
	 * `message` as omp shows it: with the rejected request's dump path and any provider-specific rewrite.
	 * Display only; stored as `errorDisplayMessage` when it differs from `message`.
	 */
	display: string;
}

/**
 * Format a provider error into the text decisions read and the text omp shows.
 *
 * Selection is driven by inputs, not a mode flag: a `rawRequestDump` folds in
 * the captured body and names the dumped request in the display text,
 * otherwise the lightweight {@link formatErrorMessageWithRetryAfter} is used.
 * Copilot, ClinePass, Ollama and OpenCode rewrites change only the display text.
 */
export async function formatErrorText(error: unknown, opts: FormatMessageOptions = {}): Promise<FormattedErrorText> {
	const message = opts.rawRequestDump
		? formatErrorTextWithRetryHint(error, opts.capturedErrorResponse)
		: formatErrorMessageWithRetryAfter(error);
	let display = opts.rawRequestDump
		? await appendRawHttpRequestDumpFor400(message, error, opts.rawRequestDump)
		: message;
	if (opts.provider === "github-copilot") {
		display = rewriteCopilotError(display, error, opts.provider);
	}
	if (opts.provider === "cline-pass") {
		display = rewriteClinePassError(display, opts.provider);
	}
	if (opts.provider === "ollama") {
		display = rewriteOllamaToolCallJsonError(display);
	}
	display = rewriteOpenCodeFreeTierError(display);
	return { message, display };
}

/** A provider error as omp shows it: the display text of {@link formatErrorText}. */
export async function formatMessage(error: unknown, opts: FormatMessageOptions = {}): Promise<string> {
	return (await formatErrorText(error, opts)).display;
}
