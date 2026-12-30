import { expect, it } from "bun:test";
import { Agent } from "@oh-my-pi/pi-agent-core";
import type { AgentMessage } from "@oh-my-pi/pi-agent-core/types";
import { streamOpenAICodexResponses } from "@oh-my-pi/pi-ai/providers/openai-codex-responses";
import { buildModel } from "@oh-my-pi/pi-catalog/build";
import { withTimeout } from "@oh-my-pi/pi-utils";

it.each([
	{ name: "refuses the old journal's steering", selected: false, expected: 0 },
	{ name: "sends the selected journal's steering", selected: true, expected: 1 },
])(
	"$name at the Codex socket",
	async ({ selected, expected }) => {
		const opened = Promise.withResolvers<void>();
		const prepared = Promise.withResolvers<void>();
		const releaseClaim = Promise.withResolvers<void>();
		const inspectingPayload = Promise.withResolvers<void>();
		const receivedSteer = Promise.withResolvers<void>();
		const frames: { type: string; input?: unknown }[] = [];
		const server = Bun.serve<undefined>({
			hostname: "127.0.0.1",
			port: 0,
			fetch(request, peer) {
				if (peer.upgrade(request, { data: undefined })) return;
				return new Response("Expected a WebSocket request", { status: 426 });
			},
			websocket: {
				message(socket, data) {
					const frame = JSON.parse(String(data)) as (typeof frames)[number];
					frames.push(frame);
					if (frame.type === "response.steer") {
						receivedSteer.resolve();
						return;
					}
					if (frame.type !== "response.create") return;
					socket.send(JSON.stringify({ type: "response.created", response: { id: "response_test" } }));
					opened.resolve();
				},
			},
		});
		const model = buildModel({
			id: "gpt-6-sol",
			name: "GPT-6 Sol",
			provider: "openai-codex",
			api: "openai-codex-responses",
			baseUrl: server.url.href,
			reasoning: true,
			preferWebsockets: true,
			input: ["text"],
			contextWindow: 272000,
			maxTokens: 128000,
			cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
		});
		// The loopback Codex transport reads the account routing field from this fixture token.
		const account = { "https://api.openai.com/auth": { chatgpt_account_id: crypto.randomUUID() } };
		const key = `aaa.${Buffer.from(JSON.stringify(account)).toBase64()}.bbb`;
		const original: AgentMessage = {
			role: "user",
			content: "Use tabs for this report",
			tag: "codex-steer",
			timestamp: 2,
		};
		let journalSelected = true;
		let dispatched = false;
		let outbound = 0;
		const agent = new Agent({
			initialState: { model, systemPrompt: ["Test prompt"] },
			sessionId: crypto.randomUUID(),
			providerSessionState: new Map(),
			getApiKey: () => key,
			onSseEvent: event => {
				if (event.event === "response.steer") outbound++;
			},
			streamFn: (_model, context, options) => {
				const live = options?.liveSteering;
				return streamOpenAICodexResponses(model, context, {
					...options,
					apiKey: key,
					liveSteering: live && {
						wait: signal => live.wait(signal),
						async claim(signal) {
							const claim = await live.claim(signal);
							if (!claim) return;
							prepared.resolve();
							await releaseClaim.promise;
							const messages = claim.messages;
							return {
								...claim,
								get messages() {
									inspectingPayload.resolve();
									return messages;
								},
							};
						},
					},
				});
			},
		});
		agent.getInputOwnership = message =>
			message === original
				? {
						get dispatched() {
							return dispatched;
						},
						selectionPending: undefined,
						isCurrent: () => journalSelected,
						ownsJournal: () => journalSelected,
						markDispatched: () => {
							dispatched = true;
						},
					}
				: undefined;
		const running = agent.prompt("Open an active Codex response");
		const endedEarly = running.then(() => {
			throw new Error(agent.state.error ?? "Native response ended early");
		});
		const reach = (progress: Promise<void>, step: string) =>
			withTimeout(Promise.race([progress, endedEarly]), 5_000, step);
		try {
			await reach(opened.promise, "No response.create reached the peer");
			agent.steer(original);
			await reach(prepared.promise, "The provider did not claim the steering input");
			expect(agent.peekLiveSteeredMessages()).toEqual([original]);
			journalSelected = selected;
			releaseClaim.resolve();
			await reach(inspectingPayload.promise, "The provider did not inspect the converted claim");
			expect(outbound).toBe(expected);
			if (expected) await reach(receivedSteer.promise, "The peer did not receive current steering");
			agent.withdrawUndeliveredQueuedMessages();
			agent.abort();
			await running;
			const steering = frames.filter(frame => frame.type === "response.steer");
			expect(steering).toHaveLength(expected);
			if (expected) expect(JSON.stringify(steering[0].input)).toContain("Use tabs for this report");
		} finally {
			releaseClaim.resolve();
			agent.abort();
			server.stop(true);
			await running;
		}
	},
	15_000,
);
