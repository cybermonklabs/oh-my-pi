/**
 * A failure to prepare a call's credential from a resolved key carries the
 * `CredentialPreparation` bit from the marked error to the message the call
 * finalizes, so no provider-layer retry resends it; an unmarked failure keeps
 * today's outcome.
 */
import { describe, expect, it } from "bun:test";
import * as AIError from "@oh-my-pi/pi-ai/error";
import { createProviderErrorMessage } from "@oh-my-pi/pi-ai/providers/error-message";
import type { AssistantMessage, Context, Model } from "@oh-my-pi/pi-ai/types";
import { withReplaySafeStreamRetry } from "@oh-my-pi/pi-ai/utils/empty-completion-retry";
import { AssistantMessageEventStream } from "@oh-my-pi/pi-ai/utils/event-stream";
import { buildModel } from "@oh-my-pi/pi-catalog/build";
import { bindSendCredential, createSendCredentialSource, type FetchImpl } from "@oh-my-pi/pi-utils";

const SERVICE_UNAVAILABLE = "503 Service Unavailable: upstream overloaded";
const COMMAND_FAILED = "key command exited with status 1";

const MODEL: Model = buildModel({
	id: "carrier-model",
	name: "Carrier Model",
	api: "openai-completions",
	provider: "carrier-provider",
	baseUrl: "https://provider.test/v1",
	reasoning: false,
	input: ["text"],
	cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
	contextWindow: 4096,
	maxTokens: 1024,
});

const xApiKey = (apiKey: string) => ({ headers: { set: { "x-api-key": apiKey } } });

async function rejectionOf(request: Promise<Response>): Promise<unknown> {
	return request.then(
		() => {
			throw new Error("the send resolved");
		},
		(error: unknown) => error,
	);
}

/** The rejection of a call's later send whose key resolution fails with `text`: the final step marks it. */
async function markedFailure(text: string): Promise<unknown> {
	const source = createSendCredentialSource({
		admitted: "admitted-key",
		reread: async () => {
			throw new Error(text);
		},
	});
	const send = bindSendCredential(async () => new Response("ok"), source, xApiKey);
	await send("https://provider.test/v1/chat/completions", { method: "POST" });
	return rejectionOf(send("https://provider.test/v1/chat/completions", { method: "POST" }));
}

/** The rejection of the call's physical send itself, which carries no mark. */
async function unmarkedFailure(text: string): Promise<unknown> {
	const source = createSendCredentialSource({ admitted: "admitted-key", reread: async () => ({ apiKey: "new-key" }) });
	const failing: FetchImpl = async () => {
		throw new Error(text);
	};
	return rejectionOf(bindSendCredential(failing, source, xApiKey)("https://provider.test/v1/chat/completions"));
}

function message(fields: Partial<AssistantMessage>): AssistantMessage {
	return {
		role: "assistant",
		content: [],
		api: MODEL.api,
		provider: MODEL.provider,
		model: MODEL.id,
		usage: {
			input: 0,
			output: 0,
			cacheRead: 0,
			cacheWrite: 0,
			totalTokens: 0,
			cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
		},
		stopReason: "stop",
		timestamp: 1,
		...fields,
	};
}

function failedMessage(errorMessage: string, errorId: number): AssistantMessage {
	return message({ stopReason: "error", errorMessage, errorId });
}

function failedAttempt(failed: AssistantMessage): AssistantMessageEventStream {
	const stream = new AssistantMessageEventStream();
	stream.push({ type: "error", reason: "error", error: failed });
	return stream;
}

function answeredAttempt(): AssistantMessageEventStream {
	const stream = new AssistantMessageEventStream();
	const answer = message({ content: [{ type: "text", text: "ok" }] });
	stream.push({ type: "text_delta", contentIndex: 0, delta: "ok", partial: answer });
	stream.push({ type: "done", reason: "stop", message: answer });
	return stream;
}

/** Attempts the replay-safe retry makes for `first` failing, with one provider-error retry of budget left. */
async function attemptsAfter(first: AssistantMessage): Promise<number> {
	let attempts = 0;
	const stream = withReplaySafeStreamRetry(
		MODEL,
		{ messages: [] } as Context,
		{ providerRetryWait: async () => {} },
		() => (++attempts === 1 ? failedAttempt(structuredClone(first)) : answeredAttempt()),
		{ retryProviderErrors: true, maxProviderErrorRetries: 1 },
	);
	await stream.result();
	return attempts;
}

describe("credential preparation failure carrier", () => {
	it("classify sets CredentialPreparation for a key resolution's failure without clearing its other kinds, and a send's own failure stays without it", async () => {
		const marked = AIError.classify(await markedFailure(SERVICE_UNAVAILABLE));
		expect(AIError.is(marked, AIError.Flag.CredentialPreparation)).toBe(true);
		expect(AIError.is(marked, AIError.Flag.Transient)).toBe(true);

		const unmarked = AIError.classify(await unmarkedFailure(SERVICE_UNAVAILABLE));
		expect(AIError.is(unmarked, AIError.Flag.CredentialPreparation)).toBe(false);
		expect(AIError.is(unmarked, AIError.Flag.Transient)).toBe(true);

		// Session-level recovery decides by the other kinds alone.
		expect(AIError.retriable(AIError.classify(await markedFailure(COMMAND_FAILED)))).toBe(false);
	});

	it("finalize keeps the bit in the message's errorId, and a later 503 text adds Transient without removing it", async () => {
		const finalized = await AIError.finalize(await markedFailure(COMMAND_FAILED), { api: MODEL.api });
		expect(AIError.is(finalized.id, AIError.Flag.CredentialPreparation)).toBe(true);
		expect(AIError.is(finalized.id, AIError.Flag.Transient)).toBe(false);

		const stream = failedAttempt(failedMessage(SERVICE_UNAVAILABLE, finalized.id));
		const { errorId } = await stream.result();
		expect(AIError.is(errorId, AIError.Flag.Transient)).toBe(true);
		expect(AIError.is(errorId, AIError.Flag.CredentialPreparation)).toBe(true);
	});

	it("the replay-safe retry does not replay a marked 503 although its budget remains", async () => {
		const finalized = await AIError.finalize(await markedFailure(SERVICE_UNAVAILABLE), { api: MODEL.api });
		expect(await attemptsAfter(failedMessage(SERVICE_UNAVAILABLE, finalized.id))).toBe(1);
	});

	it("the replay-safe retry still replays an unmarked 503 whose message id carries other kinds", async () => {
		const id = AIError.create(AIError.Flag.UsageLimit);
		expect(await attemptsAfter(failedMessage(SERVICE_UNAVAILABLE, id))).toBe(2);
	});

	it("createProviderErrorMessage records the bit for a marked failure and keeps today's message for an unmarked one", async () => {
		const marked = createProviderErrorMessage(MODEL, await markedFailure(COMMAND_FAILED));
		expect(marked.errorMessage).toBe(COMMAND_FAILED);
		expect(AIError.is(marked.errorId, AIError.Flag.CredentialPreparation)).toBe(true);

		const unmarked = createProviderErrorMessage(MODEL, await unmarkedFailure(COMMAND_FAILED));
		expect(unmarked.errorMessage).toBe(COMMAND_FAILED);
		expect("errorId" in unmarked).toBe(false);
	});

	it("isProviderRetryableError refuses a marked 503 and keeps retrying an unmarked one", async () => {
		expect(AIError.isProviderRetryableError(await markedFailure(SERVICE_UNAVAILABLE))).toBe(false);
		expect(AIError.isProviderRetryableError(await unmarkedFailure(SERVICE_UNAVAILABLE))).toBe(true);
	});

	it("a raw status id whose value holds the bit (520, 522, 524, 529) never reads as CredentialPreparation, and its failure is still replayed", async () => {
		for (const status of [520, 522, 524, 529]) {
			expect(status & AIError.Flag.CredentialPreparation).not.toBe(0);
			expect(AIError.is(status, AIError.Flag.CredentialPreparation)).toBe(false);

			const text = `${status} Service Unavailable: upstream overloaded`;
			const { errorId } = await failedAttempt(failedMessage(text, status)).result();
			expect(AIError.is(errorId, AIError.Flag.CredentialPreparation)).toBe(false);

			const attached = AIError.attach(new Error(text), status);
			expect(AIError.is(AIError.classify(attached), AIError.Flag.CredentialPreparation)).toBe(false);

			expect(await attemptsAfter(failedMessage(text, status))).toBe(2);
		}
	});
});
