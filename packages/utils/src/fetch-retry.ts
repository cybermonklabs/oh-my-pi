import { scheduler } from "node:timers/promises";
import type { FetchImpl } from "./tls-fetch";

// "reset after 1h2m3s" / "10m15s" / "39s"
const QUOTA_RESET_PATTERN = /reset after (?:(\d+)h)?(?:(\d+)m)?(\d+(?:\.\d+)?)s/i;
// "Please retry in 250ms" / "Please retry in 12s"
const PLEASE_RETRY_PATTERN = /Please retry in ([0-9.]+)(ms|s)/i;
// JSON field: "retryDelay": "34.074824224s"
const RETRY_DELAY_FIELD_PATTERN = /"retryDelay":\s*"([0-9.]+)(ms|s)"/i;
// One number and unit of a stated wait: "250ms" / "12sec" / "45 secs" / "90 seconds" /
// "5 min" / "2h" / "3 days".
const WAIT_PART_PATTERN = /([0-9.]+)\s*(ms|seconds?|secs?|s|minutes?|mins?|m|hours?|hrs?|h|days?|d)/gi;
// A stated wait of one or more parts, which add up: a Go duration such as
// "6m0s" or "1h2m3.5s" is one wait, read with `waitPartsMs`.
const WAIT_SOURCE = `((?:${WAIT_PART_PATTERN.source})+)\\b`;
// "try again in 250ms" / "try again in 12s" / "try again in 12sec" /
// "try again in 45 secs" / "Try again in 90 seconds." /
// "try again in 5 min" / "try again in ~158 min." / "try again in 2h" /
// "try again in 90 minutes" / "try again in 1 hour" / "try again in 6m0s"
const TRY_AGAIN_PATTERN = new RegExp(`try again in\\s+~?\\s*${WAIT_SOURCE}`, "i");
// Azure OpenAI: "Please retry after 20 seconds."
const RETRY_AFTER_WAIT_PATTERN = new RegExp(`retry after\\s+~?\\s*${WAIT_SOURCE}`, "i");
// "Your limit will reset in 13 minutes" / "reset in 13 minutes" / "will reset in 2h" /
// "will reset in 6m0s" / "resets in 1h30m"
// OpenCode Go quota errors use "Resets in …" with day units and compound
// remainders ("Resets in 3 days", "Resets in 2hr 15min", "Resets in 45min").
const WILL_RESET_IN_PATTERN = new RegExp(`(?:will\\s+)?resets?\\s+in\\s+~?\\s*${WAIT_SOURCE}`, "i");
// OpenCode Go compound remainder: "Resets in 2hr 15min".
const RESET_IN_HR_MIN_PATTERN = /resets?\s+in\s+~?\s*(\d+(?:\.\d+)?)\s*hr\s*(\d+(?:\.\d+)?)\s*min\b/i;
// "Your limit will reset at 2026-09-01 09:44:51" / "reset at 2026-09-01T09:44:51Z"
const WILL_RESET_AT_PATTERN =
	/(?:will\s+)?reset at\s+([0-9]{4}-[0-9]{2}-[0-9]{2}[ T][0-9]{2}:[0-9]{2}:[0-9]{2}(?:\.[0-9]+)?(?:Z|[+-][0-9]{2}:?[0-9]{2})?)/i;
// Both grammars carry a timezone-naive wall clock. The default reading is UTC;
// a provider-specific offset (Z.AI/Zhipu Beijing time) is applied only through
// `RetryHintOptions.naiveResetTimezoneOffset`, never inferred from the language.
const CN_RESET_AT_PATTERN = /将在\s*([0-9]{4}-[0-9]{2}-[0-9]{2}\s+[0-9]{2}:[0-9]{2}:[0-9]{2})\s*重置/;
const RESET_AT_PATTERNS: readonly RegExp[] = [WILL_RESET_AT_PATTERN, CN_RESET_AT_PATTERN];
// "retry-after-ms=98497000" / "retry-after-ms: 7200000" / "retry-after-ms = 7200000"
const RETRY_AFTER_MS_BODY_PATTERN = /\bretry-after-ms\s*[:=]\s*([0-9]+)\b/i;

// A timezone-naive `reset at` stamp (no `Z`/offset) is the provider's
// wall clock in an unknown zone: it cannot be converted to a delay without
// guessing the zone, so it resolves only as a fallback when the body
// carries no unambiguous relative signal.

// A conflict probe needs no new signal: when a naive `reset at` wall stamp
// disagrees with the merged relative wait, the merged wait (which already
// ignores the naive stamp) sleeps first, and the retry after it is the
// probe — success proves skew, a fresh 429 re-anchors with live timing.

/** Provider-specific interpretation for timezone-naive retry timestamps. */
export interface RetryHintOptions {
	/** UTC offset appended to an absolute reset stamp that omits its timezone. */
	naiveResetTimezoneOffset?: string;
	/**
	 * Delay the error response's headers asked for, already parsed (the max
	 * across them — see getRetryAfterMsFromHeaders in pi-ai). It competes with
	 * the body's signals like a `retry-after-ms` in the body.
	 */
	headerRetryAfterMs?: number;
}

/**
 * Server-suggested retry delay extraction. Merges the patterns historically used
 *
 * Header sources (checked in order):
 *  - `retry-after-ms` (milliseconds)
 *  - `Retry-After` (numeric seconds, or HTTP date)
 *  - `x-ratelimit-reset-ms` (delta ms, or Unix epoch ms/s for large values)
 *  - `x-ratelimit-reset` (Unix epoch seconds)
 *  - `x-ratelimit-reset-after` (seconds)
 *
 * Body patterns:
 *  - `Your quota will reset after 18h31m10s` / `10m15s` / `39s`
 *  - `Please retry in 250ms` / `Please retry in 12s`
 *  - `"retryDelay": "34.074824224s"` (JSON error detail field)
 *  - `try again in 250ms` / `try again in 12s` / `try again in 45 secs` / `try again in 90 seconds` /
 *    `try again in 5 min` / `try again in ~158 min` / `try again in 6m0s` (a Go duration's parts add up)
 *  - `Please retry after 20 seconds`
 *  - `Your limit will reset in 13 minutes` / `Resets in 3 days` / `Resets in 2hr 15min` /
 *    `resets in 1h30m` (a Go duration's parts add up)
 *  - `retry-after-ms=98497000` / `retry-after-ms: 7200000` / `retry-after-ms = 7200000`
 *  - `Your limit will reset at 2026-09-01 09:44:51` / `将在 2026-09-01 09:44:51 重置`
 *    (a provider offset makes a naive wall clock authoritative; otherwise it
 *    resolves only when no relative signal is present)
 *
 * Returns `undefined` if no signal is found, or `0` when the provider
 * explicitly asks for an immediate retry (`retry-after…=0`, or an absolute
 * reset timestamp that has already elapsed).
 */
export function extractRetryHint(
	source: Response | Headers | null | undefined,
	body?: string,
	options?: RetryHintOptions,
): number | undefined {
	const headers = source instanceof Headers ? source : (source?.headers ?? undefined);
	if (headers) {
		const retryAfterMs = headers.get("retry-after-ms");
		if (retryAfterMs) {
			const ms = Number(retryAfterMs);
			if (Number.isFinite(ms) && ms >= 0) return ms;
		}
		const retryAfter = headers.get("retry-after");
		if (retryAfter) {
			const seconds = Number(retryAfter);
			if (Number.isFinite(seconds)) return Math.max(0, seconds * 1000);
			const parsedDate = Date.parse(retryAfter);
			if (!Number.isNaN(parsedDate)) return Math.max(0, parsedDate - Date.now());
		}
		const rateLimitResetMs = headers.get("x-ratelimit-reset-ms");
		if (rateLimitResetMs) {
			const value = Number(rateLimitResetMs);
			if (Number.isFinite(value) && value > 0) {
				// > 1e12 → epoch ms; > 1e9 → epoch s; otherwise a delta in ms.
				const targetMs = value > 1e12 ? value : value > 1e9 ? value * 1000 : undefined;
				if (targetMs === undefined) return value;
				const delta = targetMs - Date.now();
				if (delta > 0) return delta;
			}
		}
		const rateLimitReset = headers.get("x-ratelimit-reset");
		if (rateLimitReset) {
			const resetSeconds = Number.parseInt(rateLimitReset, 10);
			if (!Number.isNaN(resetSeconds)) {
				const delta = resetSeconds * 1000 - Date.now();
				if (delta > 0) return delta;
			}
		}
		const rateLimitResetAfter = headers.get("x-ratelimit-reset-after");
		if (rateLimitResetAfter) {
			const seconds = Number(rateLimitResetAfter);
			if (Number.isFinite(seconds) && seconds > 0) return seconds * 1000;
		}
	}

	const headerRetryAfterMs = options?.headerRetryAfterMs;
	if (!body) return headerRetryAfterMs;

	// A body can carry several timing signals at once, and the response
	// headers add another: an account-reset window plus header timing.
	// Honor the longest: retrying before either window clears re-hits a
	// still-blocked credential and burns the retry budget.
	let longestMs: number | undefined;
	// A parsed-but-non-positive signal is a provider "retry now": an explicit
	// `retry-after…=0` or an absolute reset that already elapsed. It must
	// survive as 0 rather than collapse into "no hint found" — consumers
	// substitute a heuristic wait (30-minute quota guess, default backoff)
	// when the parse returns undefined, which would sleep a session the
	// provider told to retry immediately.
	let retryNow = false;

	// Timezone-naive `reset at` stamps (no `Z`/offset) are the provider's
	// wall clock in an unknown zone — converting them to a delay requires
	// guessing the zone. They resolve AFTER every unambiguous signal below,
	// and only as a fallback when none was found.
	let longestNaiveMs: number | undefined;
	const considerNaive = (ms: number | undefined): void => {
		if (ms !== undefined && ms > 0 && (longestNaiveMs === undefined || ms > longestNaiveMs)) longestNaiveMs = ms;
	};
	const consider = (ms: number | undefined): void => {
		if (ms !== undefined && ms > 0 && (longestMs === undefined || ms > longestMs)) longestMs = ms;
	};
	const considerClamped = (ms: number | undefined): void => {
		if (ms === undefined) return;
		if (ms > 0) consider(ms);
		else retryNow = true;
	};
	considerClamped(headerRetryAfterMs);

	const quotaMatch = QUOTA_RESET_PATTERN.exec(body);
	if (quotaMatch) {
		const hours = quotaMatch[1] ? Number.parseInt(quotaMatch[1], 10) : 0;
		const minutes = quotaMatch[2] ? Number.parseInt(quotaMatch[2], 10) : 0;
		const seconds = Number.parseFloat(quotaMatch[3]!);
		if (!Number.isNaN(seconds)) {
			const totalMs = ((hours * 60 + minutes) * 60 + seconds) * 1000;
			consider(totalMs > 0 ? totalMs : undefined);
		}
	}
	for (const pattern of RESET_AT_PATTERNS) {
		const match = pattern.exec(body);
		if (!match?.[1]) continue;
		// Offset-bearing stamps are unambiguous and compete by longest-wins.
		// A configured provider offset makes an otherwise naive wall clock
		// unambiguous too. Without one, preserve the relative-signal-first
		// fallback and interpret the wall clock as UTC only when it stands alone.
		const normalized = match[1].replace(" ", "T");
		const hasOffset = /(?:Z|[+-][0-9]{2}:?[0-9]{2})$/i.test(normalized);
		const configuredOffset = options?.naiveResetTimezoneOffset;
		const parsed = Date.parse(hasOffset ? normalized : `${normalized}${configuredOffset ?? "Z"}`);
		if (!Number.isNaN(parsed) && parsed > Date.now()) {
			if (hasOffset || configuredOffset !== undefined) consider(parsed - Date.now());
			else considerNaive(parsed - Date.now());
		}
	}
	// OpenCode Go compound remainder ("Resets in 2hr 15min"): the generic
	// pattern only captures the leading "2hr", so add the trailing minutes.
	const compoundResetMatch = RESET_IN_HR_MIN_PATTERN.exec(body);
	if (compoundResetMatch?.[1] && compoundResetMatch[2]) {
		const hours = Number.parseFloat(compoundResetMatch[1]);
		const minutes = Number.parseFloat(compoundResetMatch[2]);
		if (Number.isFinite(hours) && Number.isFinite(minutes) && hours >= 0 && minutes > 0) {
			consider(hours * 60 * 60_000 + minutes * 60_000);
		}
	}
	const accountResetMatch = WILL_RESET_IN_PATTERN.exec(body);
	if (accountResetMatch?.[1]) consider(waitPartsMs(accountResetMatch[1]));

	const retryAfterMsMatch = RETRY_AFTER_MS_BODY_PATTERN.exec(body);
	if (retryAfterMsMatch?.[1]) {
		const ms = Number(retryAfterMsMatch[1]);
		if (Number.isFinite(ms)) considerClamped(ms);
	}

	for (const pattern of [PLEASE_RETRY_PATTERN, RETRY_DELAY_FIELD_PATTERN]) {
		const match = pattern.exec(body);
		if (match?.[1]) consider(waitPartsMs(`${match[1]}${match[2]}`));
	}
	for (const pattern of [TRY_AGAIN_PATTERN, RETRY_AFTER_WAIT_PATTERN]) {
		const match = pattern.exec(body);
		if (match?.[1]) consider(waitPartsMs(match[1]));
	}

	// Legacy text forms (also honored by older local parsers): a plain
	// `retry-after` delta in seconds or as an HTTP date, and
	// `x-ratelimit-reset[-ms]` counters. They compete in the same maximum —
	// a longer legacy hint must not lose to a shorter reset phrase. Their
	// non-positive readings (explicit zero, elapsed epoch/date) are the
	// clamped retry-now signals above.
	const retryAfterMatch = /retry-after\s*[:=]\s*([^\s,;]+)/i.exec(body);
	if (retryAfterMatch) {
		const value = retryAfterMatch[1]!;
		const seconds = Number(value);
		if (Number.isFinite(seconds)) {
			considerClamped(seconds * 1000);
		} else {
			const dateMs = Date.parse(value);
			if (!Number.isNaN(dateMs)) considerClamped(dateMs - Date.now());
		}
	}

	const resetMsMatch = /x-ratelimit-reset-ms\s*[:=]\s*(\d+)/i.exec(body);
	if (resetMsMatch) {
		const resetMs = Number(resetMsMatch[1]);
		if (!Number.isNaN(resetMs)) {
			considerClamped(resetMs > 1_000_000_000_000 ? resetMs - Date.now() : resetMs);
		}
	}

	const resetMatch = /x-ratelimit-reset\s*[:=]\s*(\d+)/i.exec(body);
	if (resetMatch) {
		const resetSeconds = Number(resetMatch[1]);
		if (!Number.isNaN(resetSeconds)) {
			considerClamped(resetSeconds > 1_000_000_000 ? resetSeconds * 1000 - Date.now() : resetSeconds * 1000);
		}
	}
	// Elapsed naive stamps were ignored before this change and stay ignored:
	// only an explicit zero/expired relative signal is authoritative retry-now.
	return longestMs ?? longestNaiveMs ?? (retryNow ? 0 : undefined);
}

/** Adds the parts of a stated wait ("6m0s" is 360 s); `undefined` when a part has no number. */
function waitPartsMs(wait: string): number | undefined {
	let totalMs = 0;
	for (const part of wait.matchAll(WAIT_PART_PATTERN)) {
		const value = Number.parseFloat(part[1]!);
		const unitMs = unitToMs(part[2]!);
		if (!Number.isFinite(value) || unitMs === undefined) return undefined;
		totalMs += value * unitMs;
	}
	return totalMs;
}

function unitToMs(unit: string): number | undefined {
	switch (unit.toLowerCase()) {
		case "ms":
			return 1;
		case "s":
		case "sec":
		case "secs":
		case "second":
		case "seconds":
			return 1000;
		case "m":
		case "min":
		case "mins":
		case "minute":
		case "minutes":
			return 60_000;
		case "h":
		case "hr":
		case "hrs":
		case "hour":
		case "hours":
			return 60 * 60_000;
		case "d":
		case "day":
		case "days":
			return 24 * 60 * 60_000;
		default:
			return undefined;
	}
}

export interface FetchWithRetryOptions extends RequestInit {
	/** Total fetch attempts (initial + retries). Default `5`. */
	maxAttempts?: number;
	/**
	 * Per-delay cap. Server-provided `Retry-After` hints exceeding this return
	 * the current response immediately — caller deals with the `!response.ok`.
	 * Default `60_000`.
	 */
	maxDelayMs?: number;
	/**
	 * Fallback delay schedule when no server hint is present. Number, array
	 * (indexed by attempt, clamped to last), or function. Default exponential
	 * `500ms * 2 ** attempt` capped at `maxDelayMs`.
	 */
	defaultDelayMs?: number | readonly number[] | ((attempt: number) => number);
	/**
	 * Optional per-attempt overlay merged into the base `RequestInit` each try.
	 * Headers from the overlay shallow-merge over the base. Useful for auth
	 * token refresh or user-agent rotation.
	 */
	prepareInit?: (attempt: number) => RequestInit | Promise<RequestInit>;
	/**
	 * Optional `fetch` implementation override. Defaults to `globalThis.fetch`.
	 * Useful for routing requests through a proxy, instrumented transport, or
	 * mock during tests.
	 */
	fetch?: (input: string | URL | Request, init?: RequestInit) => Promise<Response>;
	/**
	 * Optional retry gate for HTTP responses whose status is retryable. Receives a
	 * cloned body string so callers can fail fast on deterministic provider
	 * failures that happen to use a 5xx status.
	 */
	shouldRetryResponse?: (response: Response, bodyText: string, attempt: number) => boolean | Promise<boolean>;
	/**
	 * Bun extension forwarded verbatim to the underlying `fetch` call. `false`
	 * disables Bun's native ~300s pre-response timeout (callers that own a
	 * configurable first-event/idle watchdog or an external `AbortSignal`
	 * supply this so the runtime ceiling cannot pre-empt them); a positive
	 * number sets a custom ceiling in ms. Bare browser/Node fetch ignores it.
	 */
	timeout?: number | false;
}

const DEFAULT_MAX_DELAY_MS = 60_000;
const DEFAULT_MAX_ATTEMPTS = 5;

/**
 * Whether `error`, or a cause it wraps, is a request a check before its send held: pi-ai's model-call guards mark
 * their refusal with the field `heldByModelCallGuard` (`markHeldModelCall`). Nothing went out, and the check that held
 * it holds a resend too, so the refusal is final and is not retried.
 */
function isHeldRequest(error: unknown): boolean {
	const seen = new Set<object>();
	let link: unknown = error;
	while (link !== null && typeof link === "object" && !seen.has(link)) {
		if ("heldByModelCallGuard" in link && link.heldByModelCallGuard === true) return true;
		seen.add(link);
		link = "cause" in link ? link.cause : undefined;
	}
	return false;
}

/** The redirects {@link fetchWithRetry} follows itself for a URL read before each request. */
const REDIRECT_STATUSES: ReadonlySet<number> = new Set([301, 302, 303, 307, 308]);
/** The hops one request follows: the Fetch standard's limit (Bun's native fetch follows more). */
const MAX_REDIRECTS = 20;
/** The request headers that describe a body: a redirect that turns the request into a GET drops them. */
const BODY_HEADERS = ["content-encoding", "content-language", "content-location", "content-length", "content-type"];
/** The request headers Bun's native fetch drops on a redirect to another origin: the first origin's credentials. */
const CROSS_ORIGIN_HEADERS = ["authorization", "cookie", "proxy-authorization"];
/** Marks the init of a hop sent to another origin, and of each hop after it ({@link isCrossOriginRedirect}). */
const CROSS_ORIGIN_REDIRECT = Symbol("omp.crossOriginRedirect");

/** The init of a redirect hop: marked once a hop of its request has gone to another origin. */
type RedirectInit = RequestInit & { [CROSS_ORIGIN_REDIRECT]?: true };

/**
 * Whether `init` is that of a redirect hop sent to another origin than its request's, or of a hop after one:
 * {@link sendFollowingRedirects} marks it so. A fetch that adds credentials of its own on each call (a request signer,
 * a token it mints at the wire) must add none to it: native fetch drops the first origin's credentials there, and the
 * hop's own init has dropped them.
 */
export function isCrossOriginRedirect(init: RequestInit | undefined): boolean {
	return (init as RedirectInit | undefined)?.[CROSS_ORIGIN_REDIRECT] === true;
}

/** Carries what the read of a request's URL threw before a redirect hop: {@link fetchWithRetry} ends on it. */
class UrlReadFailure extends Error {
	constructor(readonly failure: unknown) {
		super("The read of the request's URL before a redirect hop failed");
	}
}

/** Reads a function `url` again before a redirect hop; what the read throws is carried out ({@link UrlReadFailure}). */
function readUrlBeforeHop(url: string | URL | ((attempt: number) => string | URL), attempt: number): void {
	try {
		if (typeof url === "function") url(attempt);
	} catch (error) {
		throw new UrlReadFailure(error);
	}
}

/** Where `response` redirects a request sent to `from`, or `undefined` when it is no redirect. */
function redirectTarget(response: Response, from: string | URL): URL | undefined {
	if (!REDIRECT_STATUSES.has(response.status)) return undefined;
	const location = response.headers.get("location");
	return location === null ? undefined : new URL(location, from);
}

/**
 * The request a redirect with `status` sends from `from` to `to`, as native fetch builds it: a 303, and a 301 or 302
 * of a POST, become a GET without the body; a hop to another origin drops the first origin's credentials
 * ({@link CROSS_ORIGIN_HEADERS}) and a `Host` the caller set for it (native fetch sends the target's), and is marked
 * as such ({@link isCrossOriginRedirect}), as is each hop after it.
 */
function redirectInit(init: RedirectInit, status: number, from: string | URL, to: URL): RedirectInit {
	const method = (init.method ?? "GET").toUpperCase();
	const toGet =
		(status === 303 && method !== "GET" && method !== "HEAD") ||
		((status === 301 || status === 302) && method === "POST");
	const crossOrigin = new URL(from).origin !== to.origin;
	if (!toGet && !crossOrigin) return init;
	const headers = new Headers(init.headers);
	if (toGet) for (const name of BODY_HEADERS) headers.delete(name);
	if (!crossOrigin) return { ...init, headers, method: "GET", body: undefined };
	for (const name of CROSS_ORIGIN_HEADERS) headers.delete(name);
	headers.delete("host");
	return toGet
		? { ...init, headers, method: "GET", body: undefined, [CROSS_ORIGIN_REDIRECT]: true }
		: { ...init, headers, [CROSS_ORIGIN_REDIRECT]: true };
}

/**
 * The caller's `init` with `redirect: "manual"`, read as it is when the step reads it: the first hop of
 * {@link sendFollowingRedirects} is the caller's own request. A caller may rewrite its init while the step waits (on a
 * dispatch hold, on /pause), and the step judges the request as it goes out, as it did before the redirects were
 * followed here; a write goes to the caller's init, as it did then. Not for a frozen or sealed init, or one whose own
 * `redirect` is fixed: a proxy may not report a `redirect` its target lacks or holds otherwise.
 */
function manualRedirectView(init: RequestInit): RequestInit {
	return new Proxy(init, {
		get: (target, key) => (key === "redirect" ? "manual" : Reflect.get(target, key)),
		has: (target, key) => key === "redirect" || Reflect.has(target, key),
		ownKeys: target => {
			const keys = Reflect.ownKeys(target);
			return keys.includes("redirect") ? keys : [...keys, "redirect"];
		},
		getOwnPropertyDescriptor: (target, key) =>
			key === "redirect"
				? { value: "manual", writable: true, enumerable: true, configurable: true }
				: Reflect.getOwnPropertyDescriptor(target, key),
	});
}

/**
 * Sends `init` to `request` with `redirect: "manual"` and follows each redirect here, as native fetch follows it, at
 * most {@link MAX_REDIRECTS} hops. Each hop is a call of `fetchImpl` of its own, so a fetch that checks a request in
 * the step that sends it (the model-call guards, the cost cap, a dispatch hold) checks each hop as it checked the
 * first. `beforeHop` runs before each hop (a caller whose own fetch reads no guard reads them there), and what it
 * throws ends the request as it is: a held refusal stays held, and nothing more goes out. The first hop's init is the
 * caller's, read when the step reads it ({@link manualRedirectView}), or a copy of it when no proxy can view it (a
 * frozen init); each later hop's is a copy of the hop before.
 *
 * A `Request` carries its own body, which a hop cannot send again: its redirect is returned unfollowed.
 */
export async function sendFollowingRedirects(
	fetchImpl: FetchImpl,
	request: string | URL | Request,
	init: RequestInit | undefined,
	beforeHop?: () => void,
): Promise<Response> {
	let target = request;
	const callerInit = init ?? {};
	let hopInit: RequestInit = { ...callerInit, redirect: "manual" };
	// The copy stays for an init no proxy can view (frozen, sealed, or a fixed `redirect`).
	if (
		Object.isExtensible(callerInit) &&
		Object.getOwnPropertyDescriptor(callerInit, "redirect")?.configurable !== false
	) {
		hopInit = manualRedirectView(callerInit);
	}
	for (let hop = 0; ; hop++) {
		const response = await fetchImpl(target, hopInit);
		if (target instanceof Request) return response;
		const next = redirectTarget(response, target);
		if (next === undefined) return response;
		if (!response.bodyUsed) response.body?.cancel().catch(() => {});
		if (hop === MAX_REDIRECTS) throw new TypeError(`Redirect count exceeded: more than ${MAX_REDIRECTS} redirects`);
		beforeHop?.();
		hopInit = redirectInit({ ...hopInit }, response.status, target, next);
		target = next;
	}
}

/**
 * `step`, a fetch that checks each request in the step that sends it, with the redirects of what it sends followed by
 * {@link sendFollowingRedirects}: each hop goes through `step` again. Native fetch follows a 307 or 308 inside one call
 * and sends the POST again past every check, so every send step that reads the model-call guards sends through this.
 *
 * A request whose caller chose its redirects (`redirect: "manual"` or `"error"`, or `fetchWithRetry` following them
 * itself) goes through `step` as it is, and so does a GET or HEAD `Request`: it has no body, and no model call is one.
 */
export function followingRedirects(step: FetchImpl): FetchImpl {
	const followed: FetchImpl = (input, init) => {
		const redirect = init?.redirect ?? (input instanceof Request ? input.redirect : "follow");
		const method = (init?.method ?? (input instanceof Request ? input.method : "GET")).toUpperCase();
		if (redirect !== "follow" || (input instanceof Request && (method === "GET" || method === "HEAD"))) {
			return step(input, init);
		}
		return sendFollowingRedirects(step, input, init ?? {});
	};
	if (step.preconnect) followed.preconnect = step.preconnect;
	return followed;
}

/**
 * Fetch with bounded retries and sensible defaults. Retries on any
 * `isRetryableStatus` (5xx, 408, 429) and on transient network errors. Server
 * `Retry-After`/quota hints are honoured up to `maxDelayMs`; a hint that exceeds
 * the cap returns the current response so the caller can fail fast. Aborts on
 * `init.signal` propagate as `"Request was aborted"`. A request a model-call
 * guard held as it was sent (pi-ai's transport reads the guards in the step that
 * sends) is thrown at once, unretried: nothing went out, and the hold is final.
 *
 * A `url` function is read before each request that goes out: each attempt, and
 * each hop of a redirect, which this function follows itself (`redirect:
 * "manual"`, as native fetch would follow it, up to 20 hops) unless the caller
 * set `redirect`. A guarded URL (pi-ai's `guardedRequestUrl`) thus refuses a
 * redirected POST that a hold began for while the redirect came back: what its
 * read throws ends the request, and nothing more goes out.
 *
 * The caller is responsible for inspecting `!response.ok` once the call returns.
 */
export async function fetchWithRetry(
	url: string | URL | ((attempt: number) => string | URL),
	options: FetchWithRetryOptions = {},
): Promise<Response> {
	const {
		maxAttempts = DEFAULT_MAX_ATTEMPTS,
		maxDelayMs = DEFAULT_MAX_DELAY_MS,
		defaultDelayMs,
		prepareInit,
		shouldRetryResponse,
		fetch: fetchImpl = fetch,
		timeout = false,
		...baseInit
	} = options;
	const signal = baseInit.signal as AbortSignal | undefined;
	const readsUrl = typeof url === "function" && (baseInit.redirect === undefined || baseInit.redirect === "follow");

	for (let attempt = 0; ; attempt++) {
		if (signal?.aborted) throw new Error("Request was aborted");
		const requestUrl = typeof url === "function" ? url(attempt) : url;
		// `timeout` is destructured out of `baseInit`, so forward it to the underlying
		// fetch on the no-`prepareInit` path too. Without this, callers that pass
		// `timeout: false` (every streaming provider, to disable Bun's native ~300s
		// fetch ceiling in favor of their own first-event/idle watchdog) had it
		// silently dropped, so long-running streams were killed at ~300s (issue #602).
		// Only forward when the caller actually set `timeout`, so callers that never
		// set it keep Bun's default ceiling.
		const init = prepareInit
			? mergeInit(baseInit, await prepareInit(attempt), timeout)
			: "timeout" in options
				? ({ ...baseInit, timeout } as unknown as RequestInit)
				: baseInit;

		let response: Response;
		try {
			response = readsUrl
				? await sendFollowingRedirects(fetchImpl, requestUrl, init, () => readUrlBeforeHop(url, attempt))
				: await fetchImpl(requestUrl, init);
		} catch (error) {
			if (error instanceof UrlReadFailure) throw error.failure;
			if (signal?.aborted) throw new Error("Request was aborted");
			const wrapped = wrapNetworkError(error);
			if (attempt + 1 >= maxAttempts || isHeldRequest(error)) throw wrapped;
			await waitForRetry(resolveDefaultDelay(defaultDelayMs, attempt, maxDelayMs), signal);
			continue;
		}

		if (!isRetryableStatus(response.status)) return response;
		if (attempt + 1 >= maxAttempts) return response;

		const retryBody = await response.clone().text();
		if (shouldRetryResponse && !(await shouldRetryResponse(response, retryBody, attempt))) return response;

		const hint = extractRetryHint(response, retryBody);
		if (hint !== undefined && hint > maxDelayMs) return response;

		const delayMs = Math.min(hint ?? resolveDefaultDelay(defaultDelayMs, attempt, maxDelayMs), maxDelayMs);
		// The retried response is discarded; release its unread tee branch.
		if (!response.bodyUsed) response.body?.cancel().catch(() => {});
		await waitForRetry(delayMs, signal);
	}
}

function mergeInit(base: RequestInit, overlay: RequestInit, timeout: number | false): RequestInit {
	const merged = { ...base, ...overlay, timeout } as unknown as RequestInit;
	if (base.headers || overlay.headers) {
		const baseHeaders = new Headers(base.headers ?? undefined);
		const overlayHeaders = new Headers(overlay.headers ?? undefined);
		overlayHeaders.forEach((value, key) => {
			baseHeaders.set(key, value);
		});
		merged.headers = baseHeaders;
	}
	return merged;
}

async function waitForRetry(delayMs: number, signal: AbortSignal | undefined): Promise<void> {
	try {
		await scheduler.wait(delayMs, { signal });
	} catch (error) {
		if (signal?.aborted) throw new Error("Request was aborted");
		throw error;
	}
}

function wrapNetworkError(error: unknown): Error {
	if (error instanceof Error) {
		if (error.name === "AbortError" || error.message === "Request was aborted") {
			return new Error("Request was aborted");
		}
		if (error.message === "fetch failed" && error.cause instanceof Error) {
			// Keep the original rejection as `cause`: undici nests the errno under
			// `fetch failed` (often through an AggregateError), and
			// classifyNetworkCause (packages/ai/src/error/network-cause.ts) walks
			// `cause`/`errors` off this error. Flattening to text alone loses it.
			return new Error(`Network error: ${error.cause.message}`, { cause: error });
		}
		return error;
	}
	return new Error(String(error));
}

function resolveDefaultDelay(
	option: FetchWithRetryOptions["defaultDelayMs"],
	attempt: number,
	maxDelayMs: number,
): number {
	if (option === undefined) return Math.min(500 * 2 ** attempt, maxDelayMs);
	if (typeof option === "number") return Math.min(option, maxDelayMs);
	if (typeof option === "function") return Math.min(option(attempt), maxDelayMs);
	return Math.min(option[Math.min(attempt, option.length - 1)] ?? 0, maxDelayMs);
}

/**
 * Inspect an arbitrary error value (or its `cause` chain, up to depth 2) for an
 * HTTP status code. Reads `status`, `statusCode`, and `response.status` fields,
 * coerces string values, and falls back to scanning the error message for
 * common patterns like `Error: 401`, `error (429)`, or `HTTP 503`.
 */
export function extractHttpStatusFromError(error: unknown): number | undefined {
	return extractHttpStatusFromErrorInternal(error, 0);
}

type HttpErrorLike = {
	message?: string;
	name?: string;
	status?: number | string;
	statusCode?: number | string;
	response?: { status?: number | string };
	cause?: unknown;
};

function extractHttpStatusFromErrorInternal(error: unknown, depth: number): number | undefined {
	if (!error || typeof error !== "object" || depth > 2) return undefined;
	const info = error as HttpErrorLike;
	const rawStatus = info.status ?? info.statusCode ?? info.response?.status;

	let status: number | undefined;
	if (typeof rawStatus === "number" && Number.isFinite(rawStatus)) {
		status = rawStatus;
	} else if (typeof rawStatus === "string") {
		const parsed = Number(rawStatus);
		if (Number.isFinite(parsed)) status = parsed;
	}
	if (status !== undefined && status >= 100 && status <= 599) return status;

	if (info.message) {
		const extracted = extractStatusFromMessage(info.message);
		if (extracted !== undefined) return extracted;
	}
	if (info.cause) return extractHttpStatusFromErrorInternal(info.cause, depth + 1);
	return undefined;
}

const STATUS_MESSAGE_PATTERNS = [
	/\berror\s*[:=]\s*(\d{3})\b/i,
	/error\s*\((\d{3})\)/i,
	/status\s*[:=]?\s*(\d{3})/i,
	/\bhttp\s*(\d{3})\b/i,
	/\b(\d{3})\s*(?:status|error)\b/i,
] as const;

function extractStatusFromMessage(message: string): number | undefined {
	for (const pattern of STATUS_MESSAGE_PATTERNS) {
		const match = pattern.exec(message);
		if (!match) continue;
		const value = Number(match[1]);
		if (Number.isFinite(value) && value >= 100 && value <= 599) return value;
	}
	return undefined;
}

/**
 * `true` if the given HTTP status code is one we treat as transient: 408
 * (Request Timeout), 429 (Too Many Requests), or any 5xx (server error).
 */
export function isRetryableStatus(status: number): boolean {
	return status >= 500 || status === 408 || status === 429;
}

/**
 * `true` if the message describes an unexpected socket closure — Bun and some
 * proxies surface these for any HTTP/2 stream reset.
 */
export function isUnexpectedSocketCloseMessage(message: string): boolean {
	return (
		/\b(?:the\s+)?socket connection (?:was )?closed unexpectedly\b/i.test(message) ||
		/^(?:error:\s*)?socket is closed\.?$/i.test(message.trim())
	);
}

const TRANSIENT_MESSAGE_PATTERN =
	/overloaded|rate.?limit|too many requests|service.?unavailable|server error|internal error|connection.?error|unable to connect|fetch failed|network error|stream stall|other side closed|HTTP2(?:StreamReset|RefusedStream|EnhanceYourCalm)/i;

const VALIDATION_MESSAGE_PATTERN =
	/invalid|validation|bad request|unsupported|schema|missing required|not found|unauthorized|forbidden/i;

/**
 * Identify errors that should be retried: aborts/timeouts in the error name or
 * message, retryable HTTP statuses (see `isRetryableStatus`), unexpected socket
 * closes, and the standard transient phrases. 4xx statuses other than 408/429
 * and validation-shaped messages short-circuit to `false`.
 */
export function isRetryableError(error: unknown): boolean {
	const info = error as { message?: string; name?: string } | null;
	const message = info?.message ?? "";
	const name = info?.name ?? "";
	if (name === "AbortError" || /timeout|timed out|aborted/i.test(message)) return true;

	const status = extractHttpStatusFromError(error);
	if (status !== undefined) {
		if (isRetryableStatus(status)) return true;
		if (status >= 400 && status < 500) return false;
	}

	if (VALIDATION_MESSAGE_PATTERN.test(message)) return false;
	return isUnexpectedSocketCloseMessage(message) || TRANSIENT_MESSAGE_PATTERN.test(message);
}
