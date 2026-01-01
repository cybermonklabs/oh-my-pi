/**
 * Mnemopi's fact extraction posts each conversation to a chat-completions endpoint (`ExtractionClient.chat`). A
 * session's cost cap reaches it as a model-call guard registered for the session's scope, read right before each
 * attempt leaves: a held call sends nothing and ends the request with the guard's reason, with no 429 backoff, no
 * retry and no walk to a fallback model (the cap refuses them all). Another session's cap does not hold it.
 */
import { afterEach, describe, expect, it } from "bun:test";
import type { FetchImpl } from "@oh-my-pi/pi-ai";
import * as AIError from "@oh-my-pi/pi-ai/error";
import { addModelCallGuard, ModelCallRefusedError, runInModelCallScope } from "@oh-my-pi/pi-ai/model-call-guard";
import { ExtractionClient } from "@oh-my-pi/pi-mnemopi/core/extraction/client";
import { resetExtractionStats } from "@oh-my-pi/pi-mnemopi/core/extraction/diagnostics";

const CAP_MESSAGE =
	"Cost cap reached: this session spent $1.20 of its $1.00 cap (--max-cost / session.maxCost), so the next model request was not sent.";

const removals: Array<() => void> = [];

afterEach(() => {
	for (const remove of removals.splice(0)) remove();
	resetExtractionStats();
});

/** The session's cap as a guard of `scope`; counts every read of it. */
function capGuard(scope: object, capped: boolean): { reads: () => number } {
	let reads = 0;
	removals.push(
		addModelCallGuard(
			{
				refuse: () => {
					reads += 1;
					return capped ? CAP_MESSAGE : undefined;
				},
			},
			scope,
		),
	);
	return { reads: () => reads };
}

/** An OpenAI-compatible endpoint answering every request with `content`; counts the requests it got. */
function countingEndpoint(content: string): { fetch: FetchImpl; calls: () => number } {
	let calls = 0;
	const fetch: FetchImpl = async () => {
		calls += 1;
		return Response.json({ choices: [{ message: { content } }] });
	};
	return { fetch, calls: () => calls };
}

function client(fetch: FetchImpl): ExtractionClient {
	const extraction = new ExtractionClient({
		model: "google/gemini-2.5-flash",
		apiKey: "sk-test",
		baseUrl: "http://openrouter.test/api/v1",
		fetch,
	});
	// A fallback model the walk would try next, so a held call that walks on is seen.
	extraction.fallbackModels = ["google/gemini-flash-latest"];
	return extraction;
}

const messages = [{ role: "user", content: "I prefer deterministic tests." }];

describe("ExtractionClient and the session's cost cap", () => {
	it("a capped session's extraction sends nothing and rejects with the cap's reason, with no retry or fallback", async () => {
		const session = {};
		const guard = capGuard(session, true);
		const endpoint = countingEndpoint("[]");

		const error = await runInModelCallScope(session, () => client(endpoint.fetch).chat(messages)).then(
			() => undefined,
			(cause: unknown) => cause,
		);

		expect(error).toBeInstanceOf(ModelCallRefusedError);
		expect(error instanceof Error && error.message).toBe(CAP_MESSAGE);
		expect(AIError.isHeldModelCall(error)).toBe(true);
		expect(endpoint.calls()).toBe(0);
		expect(guard.reads()).toBe(1);
	});

	it("below the cap the request is sent and its content returned", async () => {
		const session = {};
		capGuard(session, false);
		const endpoint = countingEndpoint('[{"subject":"Ada"}]');

		const content = await runInModelCallScope(session, () => client(endpoint.fetch).chat(messages));

		expect(content).toBe('[{"subject":"Ada"}]');
		expect(endpoint.calls()).toBe(1);
	});

	it("another session's cap does not hold this session's extraction", async () => {
		const other = capGuard({}, true);
		const endpoint = countingEndpoint("[]");

		const content = await runInModelCallScope({}, () => client(endpoint.fetch).chat(messages));

		expect(content).toBe("[]");
		expect(endpoint.calls()).toBe(1);
		expect(other.reads()).toBe(0);
	});
});
