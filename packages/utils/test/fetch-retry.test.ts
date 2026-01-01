import { describe, expect, it } from "bun:test";
import { extractRetryHint, fetchWithRetry, isUnexpectedSocketCloseMessage } from "@oh-my-pi/pi-utils/fetch-retry";

/** Await a rejection and narrow it to `Error` without asserting a shape. */
async function rejectionOf(promise: Promise<unknown>): Promise<Error> {
	const value = await promise.then(
		() => undefined,
		(err: unknown) => err,
	);
	if (!(value instanceof Error)) throw new Error(`Expected a rejected Error, got ${String(value)}`);
	return value;
}

describe("isUnexpectedSocketCloseMessage", () => {
	it.each(["Socket is closed", "Error: Socket is closed.", "The socket connection was closed unexpectedly"])(
		"recognizes %s",
		message => expect(isUnexpectedSocketCloseMessage(message)).toBe(true),
	);

	it("does not match socket wording embedded in an application error", () => {
		expect(isUnexpectedSocketCloseMessage("validation failed because socket is closed to remote control")).toBe(
			false,
		);
	});
});

describe("fetchWithRetry", () => {
	it("routes requests through the `fetch` override when provided", async () => {
		const calls: Array<{ input: string | URL | Request; init: RequestInit | undefined }> = [];
		const customFetch = async (input: string | URL | Request, init?: RequestInit) => {
			calls.push({ input, init });
			return new Response("ok", { status: 200 });
		};

		const response = await fetchWithRetry("https://example.invalid/x", {
			method: "POST",
			body: "hi",
			fetch: customFetch,
		});

		expect(response.status).toBe(200);
		expect(await response.text()).toBe("ok");
		expect(calls).toHaveLength(1);
		expect(calls[0]?.input).toBe("https://example.invalid/x");
		expect(calls[0]?.init).toMatchObject({ method: "POST", body: "hi" });
	});

	it("retries through the override on transient failures", async () => {
		let attempt = 0;
		const customFetch = async () => {
			attempt += 1;
			if (attempt === 1) return new Response("", { status: 503 });
			return new Response("done", { status: 200 });
		};

		const response = await fetchWithRetry("https://example.invalid/y", {
			fetch: customFetch,
			defaultDelayMs: 1,
			maxAttempts: 3,
		});

		expect(response.status).toBe(200);
		expect(await response.text()).toBe("done");
		expect(attempt).toBe(2);
	});

	it("lets callers stop retries for deterministic response bodies", async () => {
		let attempt = 0;
		const customFetch = async () => {
			attempt += 1;
			return new Response("deterministic provider failure", { status: 500 });
		};

		const response = await fetchWithRetry("https://example.invalid/z", {
			fetch: customFetch,
			defaultDelayMs: 1,
			maxAttempts: 3,
			shouldRetryResponse: (_response, bodyText) => !bodyText.includes("deterministic"),
		});

		expect(response.status).toBe(500);
		expect(await response.text()).toBe("deterministic provider failure");
		expect(attempt).toBe(1);
	});

	it("returns retryable responses immediately when retry hints exceed the delay cap", async () => {
		let attempt = 0;
		const customFetch = async () => {
			attempt += 1;
			return new Response("slow down", { status: 429, headers: { "Retry-After": "3600" } });
		};

		const response = await fetchWithRetry("https://example.invalid/rate-limit", {
			fetch: customFetch,
			defaultDelayMs: 1,
			maxAttempts: 3,
			maxDelayMs: 10,
		});

		expect(response.status).toBe(429);
		expect(await response.text()).toBe("slow down");
		expect(attempt).toBe(1);
	});

	it("normalizes aborts during response backoff", async () => {
		const request = fetchWithRetry("https://example.invalid/response-backoff", {
			fetch: async () => new Response("retry", { status: 503 }),
			signal: AbortSignal.timeout(10),
			defaultDelayMs: 1_000,
			maxAttempts: 2,
		});

		await expect(request).rejects.toMatchObject({
			name: "Error",
			message: "Request was aborted",
		});
	});

	it("normalizes aborts during network-error backoff", async () => {
		const request = fetchWithRetry("https://example.invalid/network-backoff", {
			fetch: async () => {
				throw new TypeError("connection reset");
			},
			signal: AbortSignal.timeout(10),
			defaultDelayMs: 1_000,
			maxAttempts: 2,
		});

		await expect(request).rejects.toMatchObject({
			name: "Error",
			message: "Request was aborted",
		});
	});

	it("keeps the rejected fetch error reachable as the wrapped error's cause", async () => {
		const errno = Object.assign(new Error("connect ECONNREFUSED 127.0.0.1:8080"), { code: "ECONNREFUSED" });
		const fetchFailed = new TypeError("fetch failed", { cause: new AggregateError([errno]) });

		const error = await rejectionOf(
			fetchWithRetry("http://127.0.0.1:8080/v1/chat/completions", {
				fetch: async () => {
					throw fetchFailed;
				},
				maxAttempts: 1,
			}),
		);

		// The AggregateError carries no message, so the flattened text alone names
		// no failure; downstream classifiers reach ECONNREFUSED only through `cause`.
		expect(error.cause).toBe(fetchFailed);
	});

	it("keeps the flattened `Network error:` wording for a direct cause", async () => {
		const dns = Object.assign(new Error("getaddrinfo ENOTFOUND api.openai.com"), { code: "ENOTFOUND" });
		const error = await rejectionOf(
			fetchWithRetry("https://api.openai.com/v1/chat/completions", {
				fetch: async () => {
					throw new TypeError("fetch failed", { cause: dns });
				},
				maxAttempts: 1,
			}),
		);

		expect(error.message).toBe("Network error: getaddrinfo ENOTFOUND api.openai.com");
	});

	it.each([
		{ label: "a model-call guard held it (its mark on the error)", held: true, wrapped: false, attempts: 1 },
		{ label: "a held error wrapped as another's cause", held: true, wrapped: true, attempts: 1 },
		{ label: "control: the same failure with no hold mark is retried", held: false, wrapped: false, attempts: 3 },
	])("a request that throws as it is sent: $label", async ({ held, wrapped, attempts }) => {
		let sent = 0;
		const failure = Object.assign(new Error("Cost cap reached (test)."), held ? { heldByModelCallGuard: true } : {});
		const error = await rejectionOf(
			fetchWithRetry("https://example.invalid/held", {
				fetch: async () => {
					sent += 1;
					throw wrapped ? new Error("send failed", { cause: failure }) : failure;
				},
				defaultDelayMs: 1,
				maxAttempts: 3,
			}),
		);

		expect(sent).toBe(attempts);
		expect(wrapped ? error.cause : error).toBe(failure);
	});
});

describe("fetchWithRetry following the redirects of a URL read before each request", () => {
	const URL_READ = "https://api.example.invalid/chat";

	interface Sent {
		url: string;
		method: string;
		body: string | undefined;
		authorization: string | null;
		contentType: string | null;
		redirect: RequestInit["redirect"];
	}

	/** A wire that answers the redirects (status and location) in order, then 200 "answer". */
	function wire(redirects: ReadonlyArray<readonly [number, string]>) {
		const sent: Sent[] = [];
		const fetch = async (input: string | URL | Request, init?: RequestInit) => {
			const headers = new Headers(init?.headers);
			sent.push({
				url: String(input),
				method: init?.method ?? "GET",
				body: typeof init?.body === "string" ? init.body : undefined,
				authorization: headers.get("authorization"),
				contentType: headers.get("content-type"),
				redirect: init?.redirect,
			});
			const next = redirects[sent.length - 1];
			return next
				? new Response(null, { status: next[0], headers: { location: next[1] } })
				: new Response("answer", { status: 200 });
		};
		return { sent, fetch };
	}

	const post = {
		method: "POST",
		body: '{"model":"m"}',
		headers: { authorization: "Bearer k", "content-type": "application/json" },
	};

	it.each([307, 308])(
		"follows an HTTP %i itself with the same POST, reading the URL again before the hop",
		async status => {
			const { sent, fetch } = wire([[status, "/inference"]]);
			const reads: number[] = [];
			const response = await fetchWithRetry(
				attempt => {
					reads.push(attempt);
					return URL_READ;
				},
				{ ...post, fetch },
			);
			const request = {
				method: "POST",
				body: post.body,
				authorization: "Bearer k",
				contentType: "application/json",
			};
			expect({ status: response.status, text: await response.text(), reads, sent }).toEqual({
				status: 200,
				text: "answer",
				reads: [0, 0],
				sent: [
					{ url: URL_READ, ...request, redirect: "manual" },
					{ url: "https://api.example.invalid/inference", ...request, redirect: "manual" },
				],
			});
		},
	);

	it.each([
		[307, "a model-call guard's hold", true],
		[308, "a model-call guard's hold", true],
		[307, "a stale ticket's refusal (no hold mark)", false],
	] as const)(
		"ends on what the read throws before the hop of an HTTP %i (%s): one request, no retry",
		async (status, _label, held) => {
			const { sent, fetch } = wire([[status, "/inference"]]);
			const refusal = Object.assign(
				new Error("Cost cap reached (test)."),
				held ? { heldByModelCallGuard: true } : {},
			);
			let reads = 0;
			const error = await rejectionOf(
				fetchWithRetry(
					() => {
						reads++;
						if (reads > 1) throw refusal;
						return URL_READ;
					},
					{ ...post, fetch, maxAttempts: 3, defaultDelayMs: 1 },
				),
			);
			expect(error).toBe(refusal);
			expect({ reads, sent: sent.length }).toEqual({ reads: 2, sent: 1 });
		},
	);

	it.each([
		[303, "PUT"],
		[301, "POST"],
		[302, "POST"],
	] as const)(
		"sends the hop of an HTTP %i of a %s as a GET without the body, as native fetch does",
		async (status, method) => {
			const { sent, fetch } = wire([[status, "/inference"]]);
			await fetchWithRetry(() => URL_READ, { ...post, method, fetch });
			expect(sent.map(({ method, body, contentType }) => ({ method, body, contentType }))).toEqual([
				{ method, body: post.body, contentType: "application/json" },
				{ method: "GET", body: undefined, contentType: null },
			]);
		},
	);

	it("drops Authorization on a hop to another origin, as native fetch does", async () => {
		const { sent, fetch } = wire([[307, "https://other.example.invalid/inference"]]);
		await fetchWithRetry(() => URL_READ, { ...post, fetch });
		expect(sent.map(({ url, authorization }) => ({ url, authorization }))).toEqual([
			{ url: URL_READ, authorization: "Bearer k" },
			{ url: "https://other.example.invalid/inference", authorization: null },
		]);
	});

	it("stops after 20 redirects, as native fetch does", async () => {
		const { sent, fetch } = wire(Array.from({ length: 21 }, () => [307, "/again"] as const));
		let reads = 0;
		const error = await rejectionOf(
			fetchWithRetry(
				() => {
					reads++;
					return URL_READ;
				},
				{ ...post, fetch, maxAttempts: 1 },
			),
		);
		expect({ error: error.message, reads, sent: sent.length }).toEqual({
			error: "Redirect count exceeded: more than 20 redirects",
			reads: 21,
			sent: 21,
		});
	});

	it("leaves the redirects of a plain URL to native fetch", async () => {
		const { sent, fetch } = wire([[307, "/inference"]]);
		const response = await fetchWithRetry(URL_READ, { ...post, fetch });
		expect({ status: response.status, sent: sent.map(({ redirect }) => redirect) }).toEqual({
			status: 307,
			sent: [undefined],
		});
	});

	it("leaves a caller's own redirect mode as it is", async () => {
		const { sent, fetch } = wire([[307, "/inference"]]);
		let reads = 0;
		const response = await fetchWithRetry(
			() => {
				reads++;
				return URL_READ;
			},
			{ ...post, redirect: "manual", fetch },
		);
		expect({ status: response.status, reads, sent: sent.length }).toEqual({ status: 307, reads: 1, sent: 1 });
	});
});

describe("extractRetryHint", () => {
	// Devin returns HTTP 403 with "Your limit will reset in 13 minutes" for an
	// account-scoped message rate cap. Without recognizing "will reset in", the
	// credential is blocked for the 1-minute default instead of 13 minutes and
	// can be reselected and hammered while the cap remains active.
	it("parses Devin 'Your limit will reset in 13 minutes' as 13 minutes", () => {
		expect(extractRetryHint(undefined, "Your limit will reset in 13 minutes")).toBe(13 * 60_000);
	});

	it("parses 'will reset in 2h' phrasing", () => {
		expect(extractRetryHint(undefined, "will reset in 2h")).toBe(2 * 60 * 60_000);
	});
	// OpenCode Go quota errors use "Resets in …" with day units and compound
	// remainders (upstream `formatRetryTime`: "2hr 15min", "3 days", "45min").
	// Without these the exhausted credential falls back to the 60s heuristic
	// and is reselected while the cap is still active.
	it("parses OpenCode Go 'Resets in 45min' as 45 minutes", () => {
		expect(
			extractRetryHint(
				undefined,
				"429 5-hour usage limit reached. Resets in 45min. To continue using this model now, enable usage from your available balance: https://opencode.ai/workspace/wrk_1/go",
			),
		).toBe(45 * 60_000);
	});

	it("parses OpenCode Go compound 'Resets in 2hr 15min' as 2h15m", () => {
		expect(
			extractRetryHint(
				undefined,
				"429 5-hour usage limit reached. Resets in 2hr 15min. To continue using this model now, enable usage from your available balance: https://opencode.ai/workspace/wrk_1/go",
			),
		).toBe((2 * 60 + 15) * 60_000);
	});

	it("parses OpenCode Go day-unit resets", () => {
		expect(extractRetryHint(undefined, "429 Weekly usage limit reached. Resets in 3 days.")).toBe(
			3 * 24 * 60 * 60_000,
		);
		expect(extractRetryHint(undefined, "429 Monthly usage limit reached. Resets in 1 day.")).toBe(24 * 60 * 60_000);
	});

	// A reset window stated as a Go duration was read as nothing, so the
	// exhausted credential was blocked for the heuristic guess instead of the
	// stated window and was picked again while still capped.
	it.each([
		["Your limit will reset in 6m0s", 6 * 60_000],
		["429 usage limit reached. resets in 1h30m.", 90 * 60_000],
		["429 5-hour usage limit reached. Resets in 2h15m.", (2 * 60 + 15) * 60_000],
	])("adds the parts of the compound reset window in '%s'", (body, expectedMs) => {
		expect(extractRetryHint(undefined, body)).toBe(expectedMs);
	});

	// A quota body can carry both a generic retry hint and the account reset
	// window ("Please retry in 5s. Your limit will reset in 13 minutes"). The
	// account-reset hint must take precedence so the exhausted credential stays
	// blocked for the full stated window instead of the short generic retry.
	it("prefers the account reset window over a shorter retry hint", () => {
		expect(extractRetryHint(undefined, "Please retry in 5s. Your limit will reset in 13 minutes")).toBe(13 * 60_000);
	});
	// The appended header hint is already the max across response headers
	// (getRetryAfterMsFromHeaders in pi-ai). When it outlasts the textual
	// account reset, it must win so the retry honors the provider's retry
	// window instead of re-hitting a blocked credential.
	it("prefers a longer appended retry hint over a shorter account reset", () => {
		expect(
			extractRetryHint(undefined, "429 quota exceeded. Your limit will reset in 5 minutes. retry-after-ms=3600000"),
		).toBe(3600000);
	});

	it("prefers a longer legacy retry-after over a shorter reset phrase", () => {
		expect(extractRetryHint(undefined, "429 quota exceeded. reset in 5 minutes; retry-after=3600")).toBe(3_600_000);
	});

	it("parses x-ratelimit-reset epoch seconds in the body", () => {
		const hint = extractRetryHint(undefined, "rate limited, x-ratelimit-reset=9999999999");
		expect(hint).toBeDefined();
		expect(hint!).toBeGreaterThan(8_000_000_000_000);
	});

	it("parses retry-after-ms in error body", () => {
		expect(
			extractRetryHint(
				undefined,
				'429 {"type":"error","error":{"type":"rate_limit_error","code":"1310"}} retry-after-ms=98497000',
			),
		).toBe(98_497_000);
	});

	it("parses colon-delimited and spaced retry-after-ms forms", () => {
		expect(extractRetryHint(undefined, "429 quota exceeded. retry-after-ms: 7200000")).toBe(7_200_000);
		expect(extractRetryHint(undefined, "429 quota exceeded. retry-after-ms = 7200000")).toBe(7_200_000);
	});

	it("keeps a longer colon-delimited retry-after-ms over a shorter reset phrase", () => {
		expect(extractRetryHint(undefined, "429 quota exceeded. reset in 5 minutes. retry-after-ms: 3600000")).toBe(
			3_600_000,
		);
	});

	it.each([
		["space-separated UTC", "2099-09-01 09:44:51", Date.UTC(2099, 8, 1, 9, 44, 51)],
		["ISO-separated UTC", "2099-09-01T09:44:51", Date.UTC(2099, 8, 1, 9, 44, 51)],
		["explicit offset", "2099-09-01 09:44:51+08:00", Date.parse("2099-09-01T09:44:51+08:00")],
	])("parses %s absolute reset timestamp", (_label, timestamp, targetMs) => {
		const expected = targetMs - Date.now();
		const hint = extractRetryHint(undefined, `Your limit will reset at ${timestamp}`);
		expect(hint).toBeDefined();
		expect(Math.abs(hint! - expected)).toBeLessThan(100);
	});

	it("prefers an absolute account reset over retry-after-ms", () => {
		const future = new Date(Date.now() + 3_600_000).toISOString();
		const hint = extractRetryHint(undefined, `Your limit will reset at ${future} retry-after-ms=5000`);
		expect(hint).toBeGreaterThan(3_500_000);
		expect(hint).toBeLessThanOrEqual(3_600_000);
	});

	it("yields to the relative retry hint over a longer naive reset-at stamp", () => {
		// A naive stamp is the provider's wall clock in an unknown zone: it
		// cannot disambiguate against a conflicting relative signal without
		// guessing the zone, so the unambiguous signal wins regardless of
		// which is longer.
		const naiveWall = new Date(Date.now() + 3_600_000).toISOString().slice(0, 19).replace("T", " ");
		expect(extractRetryHint(undefined, `Your limit will reset at ${naiveWall} retry-after-ms=5000`)).toBe(5000);
	});

	it("reads a naive Chinese reset stamp as UTC without a provider offset", () => {
		const targetMs = Date.parse("2099-09-01T09:44:51Z");
		const expected = targetMs - Date.now();
		const hint = extractRetryHint(undefined, "已达到使用上限。您的限额将在 2099-09-01 09:44:51 重置。");
		expect(hint).toBeDefined();
		expect(Math.abs(hint! - expected)).toBeLessThan(100);
	});

	it("applies naiveResetTimezoneOffset to a naive Chinese reset stamp", () => {
		const targetMs = Date.parse("2099-09-01T09:44:51+08:00");
		const expected = targetMs - Date.now();
		const hint = extractRetryHint(undefined, "已达到使用上限。您的限额将在 2099-09-01 09:44:51 重置。", {
			naiveResetTimezoneOffset: "+08:00",
		});
		expect(hint).toBeDefined();
		expect(Math.abs(hint! - expected)).toBeLessThan(100);
	});

	it("keeps a configured reset over a shorter retry-after-ms", () => {
		const future = new Date(Date.now() + 3_600_000 + 8 * 60 * 60_000).toISOString().slice(0, 19).replace("T", " ");
		const hint = extractRetryHint(undefined, `Your limit will reset at ${future} retry-after-ms=5000`, {
			naiveResetTimezoneOffset: "+08:00",
		});
		expect(hint).toBeGreaterThan(3_500_000);
		expect(hint).toBeLessThanOrEqual(3_600_000);
	});

	// Zero-valued and elapsed signals are authoritative "retry now" replies:
	// collapsing them into `undefined` lets callers substitute a heuristic
	// wait (30-minute quota guess) for a provider that said retry immediately.
	it("preserves an explicit zero retry-after-ms as retry-now", () => {
		expect(extractRetryHint(undefined, "429 quota exceeded. retry-after-ms=0")).toBe(0);
	});

	it("preserves an explicit zero legacy retry-after as retry-now", () => {
		expect(extractRetryHint(undefined, "rate limited; retry-after=0")).toBe(0);
	});

	it("treats elapsed x-ratelimit-reset epochs as retry-now", () => {
		expect(extractRetryHint(undefined, `rate limited, x-ratelimit-reset-ms=${Date.now() - 60_000}`)).toBe(0);
		expect(extractRetryHint(undefined, `rate limited, x-ratelimit-reset=${Math.floor(Date.now() / 1000) - 60}`)).toBe(
			0,
		);
	});

	it("lets a longer reset phrase win over a zero retry hint", () => {
		expect(extractRetryHint(undefined, "429 quota exceeded. reset in 5 minutes. retry-after-ms=0")).toBe(5 * 60_000);
	});

	it("still returns undefined when only elapsed account resets are present", () => {
		const past = new Date(Date.now() - 60_000).toISOString();
		expect(extractRetryHint(undefined, `Your limit will reset at ${past}`)).toBeUndefined();
	});

	// OpenAI states a rate-limit wait as a Go duration ("Please try again in
	// 6m0s."). Read as one number and unit, the wait was lost: a 90-second wait
	// was retried after the short backoff and re-hit the limit, and a six-minute
	// wait past the caller's cap was retried instead of failing fast.
	it.each([
		["6m0s", 6 * 60_000],
		["1m30s", 90_000],
		["1m30.5s", 90_500],
		["1h2m3.5s", (62 * 60 + 3.5) * 1000],
		["500ms", 500],
	])("adds the parts of the compound wait 'try again in %s'", (wait, expectedMs) => {
		expect(
			extractRetryHint(
				undefined,
				`429 Rate limit reached for gpt-5.2 in organization org-test on requests per min (RPM): Limit 500. Please try again in ${wait}. Visit https://platform.openai.com/account/rate-limits to learn more.`,
			),
		).toBe(expectedMs);
	});

	// Each single-unit form a provider sends reads as it did before compound
	// waits were read; a misread unit sleeps the wrong wait.
	it.each([
		["250ms", 250],
		["12s", 12_000],
		["12sec", 12_000],
		["5 min", 5 * 60_000],
		["~158 min.", 158 * 60_000],
		["2h", 2 * 60 * 60_000],
		["90 minutes", 90 * 60_000],
		["1 hour", 60 * 60_000],
	])("reads the single-unit wait 'try again in %s'", (wait, expectedMs) => {
		expect(extractRetryHint(undefined, `Rate limited. Try again in ${wait}`)).toBe(expectedMs);
	});
});
