import { expect, it } from "bun:test";
import { Agent } from "@oh-my-pi/pi-agent-core";
import { createAssistantMessageEventStream } from "@oh-my-pi/pi-ai";
import { getBundledModel } from "@oh-my-pi/pi-catalog/models";
import { withTimeout } from "@oh-my-pi/pi-utils";
import { createAssistantMessage } from "./helpers";

it.each([false, true])("keeps checking ownership after a provider start (stale: %s)", async stale => {
	const startConsumed = Promise.withResolvers<void>();
	const releaseWire = Promise.withResolvers<void>();
	const reply = createAssistantMessage([{ type: "text", text: "Delivered" }]);
	const prompt = { role: "user", content: "Check the journal", timestamp: 1 } as const;
	let selected = true;
	let dispatched = false;
	let sent = 0;
	const agent = new Agent({
		initialState: { model: getBundledModel("anthropic", "claude-sonnet-4-5") },
		getApiKey: () => "test-key",
		streamFn: (_model, _context, options) => {
			const stream = createAssistantMessageEventStream();
			const original = stream[Symbol.asyncIterator].bind(stream);
			stream[Symbol.asyncIterator] = async function* () {
				for await (const event of { [Symbol.asyncIterator]: original }) {
					yield event;
					if (event.type === "start") startConsumed.resolve();
				}
			};
			stream.push({ type: "start", partial: { ...reply, content: [] } });
			void releaseWire.promise.then(() => {
				try {
					options?.beforeWireDispatch?.();
					sent++;
					stream.push({ type: "done", reason: "stop", message: reply });
				} catch {
					stream.push({
						type: "error",
						reason: "aborted",
						error: { ...reply, content: [], stopReason: "aborted" },
					});
				}
			});
			return stream;
		},
	});
	const owner = {
		get dispatched() {
			return dispatched;
		},
		selectionPending: undefined,
		isCurrent: () => selected,
		ownsJournal: () => selected,
		markDispatched: () => {
			dispatched = true;
		},
	};
	agent.getInputOwnership = message => (message === undefined || message === prompt ? owner : undefined);
	const run = agent.prompt(prompt);
	try {
		await withTimeout(startConsumed.promise, 3_000, "The agent did not consume the provider start");
		selected = !stale;
		releaseWire.resolve();
		await run;
		expect(sent).toBe(stale ? 0 : 1);
		expect(dispatched).toBe(!stale);
	} finally {
		releaseWire.resolve();
		agent.abort();
		await run;
	}
});

it.each([false, true])("streams updates after physical send with an early start: %s", async early => {
	const startConsumed = Promise.withResolvers<void>();
	const accepted = Promise.withResolvers<void>();
	const releaseWire = Promise.withResolvers<void>();
	const updated = Promise.withResolvers<string>();
	const releaseFinal = Promise.withResolvers<void>();
	const empty = createAssistantMessage([]);
	const reply = createAssistantMessage([{ type: "text", text: "Incremental reply" }]);
	let dispatched = false;
	let wireSends = 0;
	const agent = new Agent({
		initialState: { model: getBundledModel("anthropic", "claude-sonnet-4-5") },
		getApiKey: () => "test-key",
		streamFn: (_model, _context, options) => {
			const response = createAssistantMessageEventStream();
			const iterator = response[Symbol.asyncIterator].bind(response);
			response[Symbol.asyncIterator] = async function* () {
				for await (const event of { [Symbol.asyncIterator]: iterator }) {
					yield event;
					if (event.type === "start") startConsumed.resolve();
				}
			};
			if (early) response.push({ type: "start", partial: empty });
			void releaseWire.promise.then(async () => {
				options?.beforeWireDispatch?.();
				wireSends++;
				if (!early) response.push({ type: "start", partial: empty });
				response.push({ type: "text_delta", contentIndex: 0, delta: "Incremental reply", partial: reply });
				accepted.resolve();
				await releaseFinal.promise;
				response.push({ type: "done", reason: "stop", message: reply });
			});
			return response;
		},
	});
	const owner = {
		get dispatched() {
			return dispatched;
		},
		selectionPending: undefined,
		isCurrent: () => true,
		ownsJournal: () => true,
		markDispatched: () => {
			dispatched = true;
		},
	};
	agent.getInputOwnership = () => owner;
	const dispose = agent.subscribe(event => {
		if (event.type === "message_update" && event.assistantMessageEvent.type === "text_delta") {
			updated.resolve(event.assistantMessageEvent.delta);
		}
	});
	const run = agent.prompt("Show the live reply");
	try {
		if (early) await withTimeout(startConsumed.promise, 3_000, "No early start was read");
		expect(wireSends).toBe(0);
		releaseWire.resolve();
		await withTimeout(accepted.promise, 3_000, "No wire send");
		expect(wireSends).toBe(1);
		expect(await withTimeout(updated.promise, 3_000, "No streamed update before completion")).toBe(
			"Incremental reply",
		);
	} finally {
		releaseWire.resolve();
		releaseFinal.resolve();
		await run;
		dispose();
	}
});

it.each([false, true])("keeps the turn's tool choice after an input is dropped: %s", async stale => {
	const beforeRequest = Promise.withResolvers<void>();
	const releaseRequest = Promise.withResolvers<void>();
	const reply = createAssistantMessage([{ type: "text", text: "Finished" }]);
	const prompt = { role: "user", content: "Review the ledger", timestamp: 1 } as const;
	const companion = { role: "user", content: "Check the audit note", timestamp: 2 } as const;
	let selected = true;
	let choiceReads = 0;
	const sent: { choice: unknown; companion: boolean }[] = [];
	const agent = new Agent({
		initialState: { model: getBundledModel("anthropic", "claude-sonnet-4-5") },
		getApiKey: () => "test-key",
		getToolChoice: () => (choiceReads++ === 0 ? "any" : "none"),
		streamFn: (_model, context, options) => {
			const response = createAssistantMessageEventStream();
			beforeRequest.resolve();
			void releaseRequest.promise.then(() => {
				try {
					options?.beforeWireDispatch?.();
					sent.push({
						choice: options?.toolChoice,
						companion: context.messages.some(
							message => message.role === "user" && message.content === companion.content,
						),
					});
					response.push({ type: "done", reason: "stop", message: reply });
				} catch {
					response.push({ type: "error", reason: "aborted", error: { ...reply, stopReason: "aborted" } });
				}
			});
			return response;
		},
	});
	const owner = {
		dispatched: false,
		selectionPending: undefined,
		isCurrent: () => selected,
		ownsJournal: () => selected,
		markDispatched() {
			this.dispatched = true;
		},
	};
	agent.getInputOwnership = message => (message === companion ? owner : undefined);
	const run = agent.prompt([prompt, companion]);
	try {
		await withTimeout(beforeRequest.promise, 3_000, "The first request did not reach transport");
		selected = !stale;
		releaseRequest.resolve();
		await run;
		expect(sent).toEqual([{ choice: "any", companion: !stale }]);
		expect(choiceReads).toBe(1);
	} finally {
		releaseRequest.resolve();
		agent.abort();
		await run;
	}
});
