/**
 * A per-call message rebuilt equal to the one the previous request sent at the same position goes out as history.
 * "Previous" must mean a request that reached the provider. The loop once recorded a request's per-call messages as it
 * called the stream function, before the stream function's own work: a refusal there (a spend cap checked again as the
 * request goes out) kept the request from going out, yet its per-call messages became the record. The next request
 * sent the new note as history although no request carried it. The record is now taken from the provider's response,
 * including equivalent evidence from legacy streams. The pre-dispatch abort case below keeps its guard coverage;
 * per-call-messages-abort-before-wire.test.ts covers the real provider abort during awaited payload preparation.
 */
import { describe, expect, it } from "bun:test";
import { Agent, type AgentMessage } from "@oh-my-pi/pi-agent-core";
import type { Context, DispatchHold, FetchImpl } from "@oh-my-pi/pi-ai";
import { createMockModel } from "@oh-my-pi/pi-ai/providers/mock";
import { isPerCallContextMessage, markPerCallContextMessage } from "@oh-my-pi/pi-ai/utils/block-symbols";
import { AssistantMessageEventStream } from "@oh-my-pi/pi-ai/utils/event-stream";
import { transportFetch } from "@oh-my-pi/pi-ai/utils/transport-fetch";
import { createAssistantMessage } from "./helpers";

type Unsent = "abort" | "refuse";

/** Three prompts; the second request is kept from going out by `unsent`. Returns the contexts the provider received. */
async function runWithUnsentSecondRequest(unsent: Unsent): Promise<Context[]> {
	const sent: Context[] = [];
	// Report the provider's response, rather than treating an answered dispatch hold as proof of a request.
	const mock = createMockModel({
		responses: [
			context => {
				sent.push(context);
				return { content: ["first"], responseHeaders: {} };
			},
			context => {
				sent.push(context);
				return { content: ["third"], responseHeaders: {} };
			},
		],
	});
	// A context hook's note ahead of the history, rebuilt for every request.
	let note = "status: idle";
	let keepFromGoingOut = false;
	const agent: Agent = new Agent({
		initialState: { model: mock.model },
		streamFn: async (model, context, options) => {
			if (keepFromGoingOut) {
				// A spend cap checked again as the request goes out refuses it: nothing is sent.
				if (unsent === "refuse") throw new Error("Session cost cap reached");
				// The user stops the run while the transport prepares the request.
				agent.abort();
			}
			// As a transport does: the dispatch hold runs before anything is sent and throws on an aborted signal.
			await options?.dispatchHold?.();
			return mock.stream(model, context, options);
		},
		transformContext: async messages => {
			const status: AgentMessage = { role: "user", content: note, timestamp: 0 };
			markPerCallContextMessage(status);
			return [status, ...messages];
		},
	});

	await agent.prompt("first");
	note = "status: busy";
	keepFromGoingOut = true;
	await agent.prompt("second");
	keepFromGoingOut = false;
	await agent.prompt("third");
	return sent;
}

describe("a per-call message of a request kept from going out inside the stream function", () => {
	for (const unsent of ["abort", "refuse"] as const) {
		it(`stays per-call in the next request sent (${unsent})`, async () => {
			const sent = await runWithUnsentSecondRequest(unsent);
			// Precondition: the second request never reached the provider.
			expect(sent).toHaveLength(2);
			const [first, third] = sent;
			expect(first?.messages[0]?.content).toBe("status: idle");
			expect(third?.messages[0]?.content).toBe("status: busy");
			// The note changed since the last request sent: no request carried it, so it stays per-call.
			expect(isPerCallContextMessage(third?.messages[0])).toBe(true);
		});
	}
});

async function runAfterAnsweredHold(stop: "abort" | "re-pause"): Promise<Context[]> {
	const sent: Context[] = [];
	const parked = Promise.withResolvers<void>();
	const reopened = Promise.withResolvers<void>();
	const mock = createMockModel({ handler: { content: ["ok"] } });
	let note = "status: idle";
	let stopNext = false;
	let closed = false;
	let armed = false;
	const agent: Agent = new Agent({
		initialState: { model: mock.model },
		streamFn: async (model, context, options) => {
			const original = options?.dispatchHold;
			const hold: DispatchHold = async () => {
				if (closed) {
					parked.resolve();
					await reopened.promise;
				}
				await original?.();
				if (!stopNext || armed) return;
				armed = true;
				queueMicrotask(() => {
					if (stop === "abort") agent.abort();
					else closed = true;
				});
			};
			hold.isClosed = () => closed || original?.isClosed?.() === true;
			hold.onDispatch = original?.onDispatch;
			const wire: FetchImpl = async () => {
				sent.push(context);
				return new Response();
			};
			await transportFetch(
				model,
				wire,
				undefined,
				hold,
			)("https://example.invalid/inference", {
				method: "POST",
				signal: options?.signal,
			});
			// The HTTP stand-in above is this request's send. The mock supplies only its response.
			return mock.stream(model, context, { ...options, dispatchHold: undefined });
		},
		transformContext: async messages => {
			const status: AgentMessage = { role: "user", content: note, timestamp: 0 };
			markPerCallContextMessage(status);
			return [status, ...messages];
		},
	});

	await agent.prompt("first");
	note = "status: busy";
	stopNext = true;
	const second = agent.prompt("second");
	if (stop === "re-pause") {
		await parked.promise;
		try {
			expect(sent).toHaveLength(1);
		} finally {
			agent.abort();
			reopened.resolve();
		}
	}
	await second;
	stopNext = false;
	closed = false;
	await agent.prompt("third");
	return sent;
}

describe("a hold that answers before an abort or re-pause prevents the actual send", () => {
	it.each(["abort", "re-pause"] as const)("keeps the unsent note per-call after %s", async stop => {
		const sent = await runAfterAnsweredHold(stop);
		expect(sent).toHaveLength(2);
		expect(sent[0]?.messages[0]?.content).toBe("status: idle");
		expect(sent[1]?.messages[0]?.content).toBe("status: busy");
		expect(isPerCallContextMessage(sent[1]?.messages[0])).toBe(true);
	});
});

type LegacyReply =
	| "done"
	| "result"
	| "content-error"
	| "headers-error"
	| "handshake-error"
	| "start-error"
	| "empty-delta-error";

/** A custom provider which awaits the hold but has no mandatory physical-send observer. */
function legacyProvider(second: LegacyReply) {
	const contexts: Context[] = [];
	const dispatches: Array<() => void> = [];
	let physicalNotifications = 0;
	let note = "status: idle";
	const agent = new Agent({
		initialState: { model: createMockModel({}).model },
		streamFn: async (model, context, options) => {
			contexts.push(context);
			if (options?.dispatchHold) {
				const physical = options.dispatchHold.onDispatch;
				const notify = () => {
					physicalNotifications++;
					physical?.();
				};
				options.dispatchHold.onDispatch = notify;
				dispatches.push(notify);
			}
			const kind = contexts.length === 2 ? second : "done";
			const localFailure = kind === "start-error" || kind === "handshake-error" || kind === "empty-delta-error";
			if (!localFailure) await options?.dispatchHold?.();
			const stream = new AssistantMessageEventStream();
			if (kind === "result") {
				stream.end(createAssistantMessage([]));
				return stream;
			}
			const partial = createAssistantMessage([]);
			stream.push({ type: "start", partial });
			if (kind === "headers-error" || kind === "handshake-error") {
				await options?.onResponse?.(
					{
						status: kind === "headers-error" ? 500 : 101,
						headers: { "x-request-id": "legacy-request" },
						...(kind === "handshake-error" ? { metadata: { transport: "websocket", phase: "handshake" } } : {}),
					},
					model,
				);
			}
			if (kind === "content-error" || kind === "empty-delta-error") {
				const delta = kind === "content-error" ? "provider response" : "";
				partial.content.push({ type: "text", text: delta });
				stream.push({ type: "text_delta", contentIndex: 0, delta, partial });
			}
			if (kind === "done") {
				stream.push({ type: "done", reason: "stop", message: partial });
			} else {
				const error = {
					...createAssistantMessage(partial.content, "error"),
					errorMessage: localFailure ? "Local preparation failed" : "Provider response failed",
				};
				stream.push({ type: "error", reason: "error", error });
			}
			return stream;
		},
		transformContext: async messages => {
			const status: AgentMessage = { role: "user", content: note, timestamp: 0 };
			markPerCallContextMessage(status);
			return [status, ...messages];
		},
	});
	return {
		agent,
		contexts,
		dispatches,
		physicalNotifications: () => physicalNotifications,
		setNote(value: string) {
			note = value;
		},
	};
}

describe("legacy custom provider response evidence", () => {
	it.each([
		["done", false],
		["result", false],
		["content-error", false],
		["headers-error", false],
		["handshake-error", true],
		["start-error", true],
		["empty-delta-error", true],
	] as const)("settles only a proven request (%s)", async (kind, remainsPerCall) => {
		const fixture = legacyProvider(kind);
		await fixture.agent.prompt("first");
		fixture.setNote("status: busy");
		await fixture.agent.prompt("second");
		await fixture.agent.prompt("third");
		expect(fixture.contexts).toHaveLength(3);
		expect(fixture.contexts[2]?.messages[0]?.content).toBe("status: busy");
		expect(isPerCallContextMessage(fixture.contexts[2]?.messages[0])).toBe(remainsPerCall);
		// Response evidence settles context; it must never impersonate a physical transport notification.
		expect(fixture.physicalNotifications()).toBe(0);
	});

	it("a late explicit send notification cannot replace a newer response-backed request record", async () => {
		const fixture = legacyProvider("done");
		await fixture.agent.prompt("first");
		fixture.setNote("status: busy");
		await fixture.agent.prompt("second");
		expect(fixture.physicalNotifications()).toBe(0);
		fixture.dispatches[0]?.();
		expect(fixture.physicalNotifications()).toBe(1);
		await fixture.agent.prompt("third");
		expect(isPerCallContextMessage(fixture.contexts[2]?.messages[0])).toBe(false);
		expect(fixture.physicalNotifications()).toBe(1);
	});
});
