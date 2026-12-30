import { toNumber } from "@oh-my-pi/pi-catalog/utils";
import * as AIError from "../../error";
import { ProviderHttpError } from "../../error";

export type CodexRateLimit = {
	used_percent?: number;
	window_minutes?: number;
	resets_at?: number;
};

export type CodexRateLimits = {
	primary?: CodexRateLimit;
	secondary?: CodexRateLimit;
};

export type CodexErrorInfo = {
	message: string;
	status: number;
	/** Machine-readable error code (`error.code` or `error.type` from the response body), when present. */
	code?: string;
	friendlyMessage?: string;
	rateLimits?: CodexRateLimits;
	raw?: string;
};

/** Non-2xx response from the Codex backend, with the parsed body retained. */
export class CodexApiError extends ProviderHttpError {
	readonly info: CodexErrorInfo;

	constructor(info: CodexErrorInfo, headers?: Headers) {
		super(info.friendlyMessage || info.message, info.status, { headers, code: info.code });
		this.name = "CodexApiError";
		this.info = info;
	}

	static async fromResponse(response: Response): Promise<CodexApiError> {
		return new CodexApiError(await parseCodexError(response), response.headers);
	}
}

export async function parseCodexError(response: Response): Promise<CodexErrorInfo> {
	const raw = await response.text();
	let message = raw || response.statusText || "Request failed";
	let friendlyMessage: string | undefined;
	let rateLimits: CodexRateLimits | undefined;
	let errorCode: string | undefined;
	let parsed: unknown;

	try {
		parsed = JSON.parse(raw);
		const err = (parsed as { error?: Record<string, unknown> } | null)?.error ?? {};

		const headers = response.headers;
		const primary = {
			used_percent: toNumber(headers.get("x-codex-primary-used-percent")),
			window_minutes: toInt(headers.get("x-codex-primary-window-minutes")),
			resets_at: toInt(headers.get("x-codex-primary-reset-at")),
		};
		const secondary = {
			used_percent: toNumber(headers.get("x-codex-secondary-used-percent")),
			window_minutes: toInt(headers.get("x-codex-secondary-window-minutes")),
			resets_at: toInt(headers.get("x-codex-secondary-reset-at")),
		};
		rateLimits =
			primary.used_percent !== undefined || secondary.used_percent !== undefined
				? { primary, secondary }
				: undefined;

		// The code through the shared body reader (OpenAI's refusal by its sentence too), else the error's type.
		const code = AIError.responseErrorCode(parsed) ?? String((err as { type?: string }).type ?? "");
		errorCode = code || undefined;
		const errResetsAt = typeof err.resets_at === "number" ? err.resets_at : undefined;
		const minutesUntil = (resetsAt: number | undefined): number | undefined =>
			resetsAt ? Math.max(0, Math.round((resetsAt * 1000 - Date.now()) / 60000)) : undefined;

		if (/usage_limit_reached|usage_not_included/i.test(code)) {
			const planType = (err as { plan_type?: string }).plan_type;
			const plan = planType ? ` (${String(planType).toLowerCase()} plan)` : "";
			const mins = minutesUntil(errResetsAt ?? primary.resets_at ?? secondary.resets_at);
			const when = mins !== undefined ? ` Try again in ~${mins} min.` : "";
			friendlyMessage = `You have hit your ChatGPT usage limit${plan}.${when}`.trim();
		} else if (/rate_limit_exceeded/i.test(code) || response.status === 429) {
			// A rate limit (e.g. `turn_rate_limit_exceeded`, "Codex is at capacity")
			// is not the plan window: a window with headroom would claim an
			// hours-long wait that outranks the response's real Retry-After. Only
			// the error's own `resets_at` or an exhausted window's reset applies;
			// with both windows spent, the later reset is the one that unblocks.
			let exhaustedResetsAt: number | undefined;
			for (const window of [primary, secondary]) {
				if (window.used_percent === undefined || window.used_percent < 100 || !window.resets_at) continue;
				exhaustedResetsAt = Math.max(exhaustedResetsAt ?? 0, window.resets_at);
			}
			const mins = minutesUntil(errResetsAt ?? exhaustedResetsAt);
			const when = mins !== undefined ? ` Try again in ~${mins} min.` : "";
			friendlyMessage = `ChatGPT rate limit exceeded.${when}`.trim();
		}

		const errMessage = (err as { message?: string }).message;
		// The error's own message, else the body as the shared reader reads it: never a request copy, a partial
		// output or a relay's encoded text, where the classifiers would read them.
		message = errMessage || friendlyMessage || AIError.failureBodyText(raw);
	} catch {
		// raw body not JSON
	}

	// A body the reader could not read to its end may be OpenAI's refusal: the transport sent it once, and the text
	// the session and the user read says so, so no layer sends it again.
	return {
		message: AIError.noteUnknownOutcome(message, parsed ?? raw),
		status: response.status,
		code: errorCode,
		friendlyMessage: friendlyMessage && AIError.noteUnknownOutcome(friendlyMessage, parsed ?? raw),
		rateLimits,
		raw: raw,
	};
}

function toInt(v: string | null): number | undefined {
	if (v == null) return undefined;
	const n = parseInt(v, 10);
	return Number.isFinite(n) ? n : undefined;
}
