import type { Api } from "../types";
import { callerAbortReason } from "./abort";
import type { AbortSourceTracker } from "../utils/abort";
import {
	type CapturedHttpErrorResponse,
	formatProviderErrorText,
	type RawHttpRequestDump,
} from "../utils/http-inspector";
import { getHeadersFromError, getRetryAfterMsFromHeaders, getShouldRetryFromHeaders } from "../utils/retry-after";
import { addFlag, classify, classifyMessage, Flag, is, isCyberPolicyRefusal, isHeldModelCall, status } from "./flags";
import { formatDisplayMessage } from "./format";
import { isModelScopedLimit, isUsageLimitOutcome } from "./rate-limit";

/** Context a provider catch block hands to {@link finalize}. */
export interface FinalizeOptions {
	/** Wire API, for api-specific text classification (e.g. stale-responses items). */
	api?: Api;
	/** Provider id; forwarded to the display formatter for copilot rewrites. */
	provider?: string;
	/** Requested model id; paired with provider for model-entitlement classification. */
	model?: string;
	/** Caller signal, for providers that don't run an abort tracker. */
	signal?: AbortSignal;
	/** Abort tracker, preferred over `signal`: distinguishes caller vs. local aborts. */
	abortTracker?: AbortSourceTracker;
	/** Raw request, dumped and named in the display text for 400-class failures. */
	rawRequestDump?: RawHttpRequestDump;
	/** Captured non-2xx response body, used for status fallback and message detail. */
	capturedErrorResponse?: CapturedHttpErrorResponse;
	/** A wait the response stated outside the retry headers read here, in ms; the longer of the two stands. */
	statedRetryAfterMs?: number;
}

/** The full bundle a provider assigns onto its `AssistantMessage` error fields with {@link applyFinalizeResult}. */
export interface FinalizeResult {
	/** Structured flag id from {@link classify}. */
	id: number;
	/** HTTP status, from the error or the captured response. */
	status: number | undefined;
	/** `"aborted"` when the caller cancelled, otherwise `"error"`. */
	stopReason: "aborted" | "error";
	/**
	 * The failure's own text, which decisions read: a local abort reason, else
	 * the caller's abort reason, else the provider's error text. Stored as
	 * `errorMessage`. Blank failures are described by {@link describeBlankError}.
	 */
	message: string;
	/** The error is a usage limit for the requested model alone ({@link isModelScopedLimit}). */
	modelScoped: boolean;
	/** `message` as omp shows it, when that differs. Display only. */
	displayMessage?: string;
	/** Delay the error response asked for, in ms. */
	retryAfterMs?: number;
	/** The failure is a model call a guard held: no request went out. Marks the output ({@link isHeldModelCall}). */
	held?: true;
}

/**
 * Build the complete error bundle for a provider catch block; store it with
 * {@link applyFinalizeResult}.
 *
 * `stopReason` comes from the abort tracker (caller intent dominates) or, when
 * no tracker is supplied, the raw `signal.aborted`. The message is, in order, a
 * local abort reason (e.g. a first-event timeout), the reason the caller passed
 * to `abort()` (e.g. "Interrupted by user"), or the provider's error text.
 * Message formatting is wrapped so a formatter throw can never skip the
 * caller's `stream.end()`.
 */
export async function finalize(error: unknown, opts: FinalizeOptions = {}): Promise<FinalizeResult> {
	const aborted = opts.abortTracker ? opts.abortTracker.wasCallerAbort() : opts.signal?.aborted === true;
	const errorStatus = status(error);
	const currentStatus = errorStatus ?? opts.capturedErrorResponse?.status;

	let message: string;
	let displayMessage: string | undefined;
	try {
		const localReason = opts.abortTracker?.getLocalAbortReason();
		const callerReason = opts.abortTracker
			? opts.abortTracker.getCallerAbortReason()
			: callerAbortReason(opts.signal);
		const abortMessage = localReason?.message ?? callerReason ?? undefined;
		if (abortMessage !== undefined) {
			message = abortMessage;
		} else {
			message = formatProviderErrorText(error, opts.capturedErrorResponse);
			const shown = await formatDisplayMessage(error, opts);
			if (shown !== message) displayMessage = shown;
		}
	} catch {
		message = error instanceof Error ? error.message : String(error);
	}
	const headerRetryAfterMs = getRetryAfterMsFromHeaders(
		opts.capturedErrorResponse?.headers ?? getHeadersFromError(error),
	);
	const retryAfterMs =
		opts.statedRetryAfterMs === undefined
			? headerRetryAfterMs
			: Math.max(opts.statedRetryAfterMs, headerRetryAfterMs ?? 0);
	let blankUsageLimit = false;
	if (!message.trim()) {
		// A blank 429/402 without header timing is a usage limit; a timed response is a throttle.
		blankUsageLimit = retryAfterMs === undefined && isUsageLimitOutcome(currentStatus, message);
		const description = describeBlankError(error, opts.provider, currentStatus, blankUsageLimit);
		if (displayMessage !== undefined) displayMessage = `${description}${displayMessage.slice(message.length)}`;
		message = description;
	}
	// The stream driver and the session's recovery read the refusal from this text alone, and a
	// provider's own wording (Codex, Azure) can leave the `cyber_policy` code out of it.
	if (!isCyberPolicyRefusal(message) && isCyberPolicyRefusal(error)) {
		message = `${message} (code=cyber_policy)`;
	}
	// The stream driver and the session's recovery read the refusal from this text alone, and a
	// provider's own wording (Codex, Azure) can leave the `cyber_policy` code out of it.
	if (!isCyberPolicyRefusal(message) && isCyberPolicyRefusal(error)) {
		message = `${message} (code=cyber_policy)`;
	}

	// A captured status is transport context for the original error. Put it at
	// the root of the classification cause chain so terminal 4xx policy governs
	// nested diagnostics before they can contribute transient flags.
	const classificationError =
		errorStatus === undefined && currentStatus !== undefined ? { status: currentStatus, cause: error } : error;

	const held = isHeldModelCall(error);
	let id = classifyMessage({
		api: opts.api,
		provider: opts.provider,
		model: opts.model,
		errorId: classify(classificationError, opts.api),
		errorMessage: message,
		errorStatus: currentStatus,
		errorRetryAfterMs: retryAfterMs,
	});
	// A held call sent nothing, so no provider judged its content, whatever its reason's text reads as.
	if (held) id &= ~Flag.ContentBlocked;
	let finalId = blankUsageLimit ? addFlag(id, Flag.UsageLimit) : id;
	// A server or gateway that answered `x-should-retry: false` already ruled out
	// replaying this transient failure: spend the model's retry budget so turn
	// recovery walks the fallback chain instead (#22735). Usage limits stay with
	// credential rotation, which sends a different request.
	if (
		is(finalId, Flag.Transient) &&
		!is(finalId, Flag.UsageLimit) &&
		getShouldRetryFromHeaders(getHeadersFromError(error) ?? opts.capturedErrorResponse?.headers) === false
	) {
		finalId = addFlag(finalId, Flag.RetriesExhausted);
	}

	return {
		id: finalId,
		status: currentStatus,
		stopReason: aborted ? "aborted" : "error",
		message,
		modelScoped: isModelScopedLimit(error),
		...(displayMessage === undefined ? {} : { displayMessage }),
		...(retryAfterMs === undefined ? {} : { retryAfterMs }),
		...(held ? { held: true as const } : {}),
	};
}

/**
 * Cause text for a failure that formats to nothing: an `Error` with an empty
 * message, an error frame without a payload, or a thrown `undefined`. Names the
 * provider and whatever the error still carries (HTTP status, error code or
 * type, its cause's message), else the kind of value thrown. A blank usage-limit
 * status names only the status, in a form `isOpaqueStatusBody` still reads as
 * opaque, so text-based usage and billing checks keep their verdict.
 */
function describeBlankError(
	error: unknown,
	provider: string | undefined,
	httpStatus: number | undefined,
	usageLimit: boolean,
): string {
	const prefix = `${provider ?? "Provider"} request failed:`;
	if (usageLimit) return `${prefix} HTTP ${httpStatus} (no body)`;
	const details: string[] = [];
	if (httpStatus !== undefined) details.push(`HTTP ${httpStatus}`);
	if (typeof error === "object" && error !== null && "code" in error && typeof error.code === "string" && error.code) {
		details.push(error.code);
	}
	const cause = error instanceof Error && error.cause instanceof Error ? error.cause.message.trim() : "";
	if (cause) details.push(cause);
	if (details.length === 0) {
		details.push(error instanceof Error ? `${error.name} without a message` : `${String(error)} thrown`);
	}
	return `${prefix} ${details.join(", ")}`;
}
