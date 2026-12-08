/**
 * `AIError.Flag.Connection` marks a failure that died on the wire with no HTTP
 * status and no capacity signal. Turn recovery reads exactly this bit to decide
 * whether to keep a session on its model for a couple of retries before
 * `retry.fallbackChains` advances, so a wrong answer either strands a session on
 * a dead route or sends a throttled one back at the same cap.
 *
 * The session-level consequences live in
 * `packages/coding-agent/test/agent-session-retry-recovery.test.ts`; this file
 * pins the classifier boundary itself, including the shapes that reach it as a
 * wrapped `Error` rather than as a persisted message.
 */
import { describe, expect, it } from "bun:test";
import * as AIError from "@oh-my-pi/pi-ai/error";

function flagsOfMessage(errorMessage: string, errorStatus?: number): { connection: boolean; retriable: boolean } {
	const id = AIError.classifyMessage({ errorMessage, errorStatus });
	return { connection: AIError.is(id, AIError.Flag.Connection), retriable: AIError.retriable(id) };
}

describe("connection-failure classification", () => {
	it("keeps raw HTTP status bits out of the connection flag during classification", () => {
		for (let status = 100; status <= 599; status++) {
			expect(AIError.is(status, AIError.Flag.Connection)).toBe(false);
			const message = { errorId: status, errorMessage: "unclassified failure" };
			expect(AIError.is(AIError.classifyMessage(message), AIError.Flag.Connection)).toBe(false);
			expect(AIError.is(AIError.classify(message), AIError.Flag.Connection)).toBe(false);
		}
	});

	it("keeps upstream's exhausted-transport bit distinct and refuses another replay", () => {
		const exhausted = AIError.create(AIError.Flag.Transient, AIError.Flag.RetriesExhausted);
		expect(AIError.is(exhausted, AIError.Flag.Connection)).toBe(false);
		const combined = AIError.addFlag(exhausted, AIError.Flag.Connection);
		expect(AIError.is(combined, AIError.Flag.Connection)).toBe(true);
		expect(AIError.is(AIError.classify({ errorId: combined }), AIError.Flag.RetriesExhausted)).toBe(true);
		expect(AIError.retriable(combined)).toBe(false);
	});

	it.each([
		[
			"a runtime socket close mid-body",
			"ECONNRESET: The socket connection was closed unexpectedly. For more information, pass `verbose: true` in the second argument to fetch()",
		],
		[
			"a gateway's own chunked-transfer diagnostic",
			"TransferEncodingError: the chunked response body ended before its terminating chunk",
		],
		["an SSE stream that ended before its terminal event", "stream disconnected before completion"],
		["an upstream that closed the connection", "upstream closed the connection"],
	])("flags %s as connection-level and retriable", (_label, errorMessage) => {
		expect(flagsOfMessage(errorMessage)).toEqual({ connection: true, retriable: true });
	});

	it.each([
		["a gateway 5xx before any model answered", "500 Internal Server Error: key lookup did not answer within 10s"],
		["a rate limit", "429 Too Many Requests: rate limit exceeded"],
		["an overload", "529 Overloaded"],
		["a service-unavailable overload", "503 service unavailable: overloaded_error"],
	])("keeps %s off the connection lane while staying retriable", (_label, errorMessage) => {
		expect(flagsOfMessage(errorMessage)).toEqual({ connection: false, retriable: true });
	});

	it.each([
		["a throttle named beside a wire death", "TooManyRequests: upstream closed the connection"],
		["an exhausted resource named beside a wire death", "RESOURCE_EXHAUSTED: connection reset by peer"],
		["a provider asking the client to back off", "Provider returned error: slow down, connection reset"],
		["a host reporting itself busy as the wire died", "model is busy, connection reset"],
		[
			"a usage limit reported as the stream died",
			'{"type":"error","error":{"type":"rate_limit_error","message":"This request would exceed your account\'s rate limit."}} socket is closed',
		],
	])("keeps %s off the connection lane, because the replay re-hits the cap", (_label, errorMessage) => {
		expect(flagsOfMessage(errorMessage).connection).toBe(false);
	});

	it.each([
		["a killed process", "Process terminated by signal SIGKILL"],
		["a policy stop", "terminated: content policy"],
	])("does not read %s as a cut body", (_label, errorMessage) => {
		// undici's whole diagnostic for a body that ended early is the bare word
		// `terminated`; the word inside a sentence means something a replay does
		// not recover.
		expect(flagsOfMessage(errorMessage).connection).toBe(false);
	});

	it.each([["terminated"], ["TypeError: terminated"]])("reads undici's %p as a cut body", errorMessage => {
		expect(flagsOfMessage(errorMessage)).toEqual({ connection: true, retriable: true });
	});

	it("reads a wire errno carried only on the error code", () => {
		// A runtime that reports the failure as an errno leaves the message
		// generic, so the text predicates never see it.
		const error = Object.assign(new Error("fetch failed"), { code: "UND_ERR_SOCKET" });

		expect(AIError.is(AIError.classify(error), AIError.Flag.Connection)).toBe(true);
	});

	it.each(["ECONNRESET", "EPIPE", "ECONNABORTED", "UND_ERR_SOCKET"])(
		"keeps statusless %s failures on the retriable connection lane",
		code => {
			const cause = Object.assign(new Error("generic failure"), { code });
			for (const error of [cause, new Error("request failed", { cause })]) {
				const id = AIError.classify(error);
				expect(AIError.is(id, AIError.Flag.Connection)).toBe(true);
				expect(AIError.is(id, AIError.Flag.Transient)).toBe(true);
				expect(AIError.retriable(id)).toBe(true);
			}
		},
	);

	it.each(["ECONNRESET", "EPIPE", "ECONNABORTED", "UND_ERR_SOCKET"])(
		"keeps %s wire failures governed by HTTP 400 non-retriable",
		code => {
			const cause = Object.assign(new Error("generic failure"), { code });
			for (const error of [
				Object.assign(new Error("generic failure"), { code, status: 400 }),
				Object.assign(new Error("request failed", { cause }), { status: 400 }),
				new Error("request failed", {
					cause: Object.assign(new Error("generic failure"), { code, status: 400 }),
				}),
			]) {
				const id = AIError.classify(error);
				expect(AIError.is(id, AIError.Flag.Connection)).toBe(false);
				expect(AIError.is(id, AIError.Flag.Transient)).toBe(false);
				expect(AIError.retriable(id)).toBe(false);
			}
		},
	);

	it.each([
		[407, false],
		[408, true],
		[409, false],
		[428, false],
		[429, true],
		[430, false],
		[499, false],
		[500, true],
	] as const)("classifies direct and wrapped wire errors at HTTP %d as retriable=%s", (status, retriable) => {
		const cause = Object.assign(new Error("generic failure"), { code: "EPIPE" });
		for (const error of [
			Object.assign(new Error("generic failure"), { code: "EPIPE", status }),
			Object.assign(new Error("request failed", { cause }), { status }),
		]) {
			const id = AIError.classify(error);
			expect(AIError.is(id, AIError.Flag.Connection)).toBe(false);
			expect(AIError.is(id, AIError.Flag.Transient)).toBe(retriable);
			expect(AIError.retriable(id)).toBe(retriable);
		}
	});

	it("lets an explicit retryable wire-cause status override an outer terminal status", () => {
		const cause = Object.assign(new Error("generic failure"), { code: "EPIPE", status: 503 });
		const error = Object.assign(new Error("request failed", { cause }), { status: 400 });
		const id = AIError.classify(error);

		expect(AIError.is(id, AIError.Flag.Connection)).toBe(false);
		expect(AIError.is(id, AIError.Flag.Transient)).toBe(true);
		expect(AIError.retriable(id)).toBe(true);
	});

	it("does not fabricate the connection lane from a status carried on the message", () => {
		// `errorStatus` is authoritative even when the text names only the wire:
		// a status means a status line arrived, which the transport retry covers.
		expect(flagsOfMessage("The socket connection was closed unexpectedly", 502).connection).toBe(false);
	});

	it("drops the connection lane when a throttled wrapper carries a wire-worded cause", () => {
		// `classify` ORs the kinds of every link in the cause chain, so a 429
		// whose cause is a bare socket death would otherwise hold the fallback
		// chain against a model that is genuinely capped.
		const cause = new Error("The socket connection was closed unexpectedly");
		const wrapper = Object.assign(new Error("429 Too Many Requests"), { status: 429, cause });
		const id = AIError.classify(wrapper);

		expect(AIError.is(id, AIError.Flag.Connection)).toBe(false);
		expect(AIError.retriable(id)).toBe(true);
	});

	it("keeps the connection lane for a statusless wrapper over a wire-worded cause", () => {
		// The same shape without a status is the ordinary mid-stream cut: the
		// bit must survive the cause walk, or nothing holds the chain.
		const cause = new Error("socket hang up");
		const wrapper = Object.assign(new Error("stream failed"), { cause });

		expect(AIError.is(AIError.classify(wrapper), AIError.Flag.Connection)).toBe(true);
	});
});
