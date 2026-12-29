import type { StreamOptions } from "../types";

/**
 * Whether a response with `status` goes back to the caller after one request instead of the provider
 * resending it ({@link StreamOptions.retryRateLimits}). Only an HTTP 429 can; a function-valued option is
 * called then, and not before, so a caller that decides from its own state pays for that decision only
 * when a rate limit actually arrives.
 */
export function rateLimitForCaller(option: StreamOptions["retryRateLimits"], status: number | undefined): boolean {
	if (status !== 429) return false;
	if (option === false) return true;
	if (typeof option !== "function") return false;
	return option() === false;
}

/** The option's value for a request that leaves the process, which can carry a boolean only. */
export function resolveRetryRateLimits(option: StreamOptions["retryRateLimits"]): boolean | undefined {
	return typeof option === "function" ? option() : option;
}
