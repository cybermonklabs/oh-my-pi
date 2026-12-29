import { describe, expect, it } from "bun:test";
import type { AssistantMessage, Context, Message, UserMessage } from "@oh-my-pi/pi-ai";
import { markPerCallContextMessage, setLeftOutTurns } from "@oh-my-pi/pi-ai/utils/block-symbols";
import { AssistantMessageEventStream } from "@oh-my-pi/pi-ai/utils/event-stream";
import { getBundledModel } from "@oh-my-pi/pi-catalog/models";
import { Agent } from "../src/agent";
import { normalizeTools } from "../src/agent-loop";
import { toolSpecsFingerprint } from "../src/append-only-context";
import { invalidateMessageCache } from "../src/compaction/message-cache";
import { latestToolDeclaration, ToolDeclarationScan } from "../src/sent-tool-definitions";
import { withNativeDialectEnv } from "./helpers";
import { clearDialectPerTest, okReply, okTool, recordingAgent, toLlm } from "./helpers/uagent2";

const declared = (names: string[], active: string[], deferred: string[] = []) => ({
	declared: names,
	deferred,
	active,
});

describe("Agent — inactive tool definitions", () => {
	clearDialectPerTest();

	it("re-supplies a withdrawn tool the latest request declared, as the main loop last sent it", async () => {
		// What the provider transform (where the request-size clamp runs) sees.
		const transformed: Context[] = [];
		const { agent, contexts } = recordingAgent(
			[okTool("read"), okTool("grep")],
			[
				okReply({ messageIndex: 1, tools: declared(["read", "grep"], ["read", "grep"]) }),
				okReply({ messageIndex: 3, tools: declared(["read", "grep"], ["read"]) }),
			],
			{
				transformProviderContext: context => {
					transformed.push(context);
					return context;
				},
			},
		);

		await agent.prompt("first");
		agent.setTools([okTool("read")]);
		await agent.prompt("second");

		const sentGrep = contexts[0]?.tools?.find(tool => tool.name === "grep");
		if (!sentGrep) throw new Error("expected grep in the first request");
		expect(contexts[0]?.inactiveTools).toBeUndefined();
		expect(contexts[1]?.tools?.map(tool => tool.name)).toEqual(["read"]);
		expect(contexts[1]?.inactiveTools).toEqual([sentGrep]);
		expect(transformed[1]?.inactiveTools).toEqual([sentGrep]);

		const side = await agent.buildSideRequestContext(toLlm(agent.state.messages));
		expect(side.inactiveTools).toEqual([sentGrep]);
		expect(transformed[2]?.inactiveTools).toEqual([sentGrep]);
	});

	it("re-declares a standby tool a resumed transcript declared, though this Agent never sent it", async () => {
		const { agent, contexts } = recordingAgent([okTool("read")], [], {
			initialState: {
				messages: [
					{ role: "user", content: "earlier", timestamp: 1 },
					okReply({ messageIndex: 1, tools: declared(["read", "goal"], ["read"], ["goal"]) }),
				],
			},
		});
		agent.setStandbyTools([okTool("goal")]);

		await agent.prompt("resumed");

		expect(contexts[0]?.inactiveTools?.map(tool => tool.name)).toEqual(["goal"]);
	});

	it("remembers the standby definition an accepted queued request sent, after standby drops it", async () => {
		const tools = declared(["read", "goal"], ["read"], ["goal"]);
		const { agent, contexts } = recordingAgent([okTool("read")], [okReply({ messageIndex: 3, tools })], {
			initialState: {
				messages: [{ role: "user", content: "earlier", timestamp: 1 }, okReply({ messageIndex: 1, tools })],
			},
		});
		agent.setStandbyTools([okTool("goal", "goal as the queued request sent it")]);
		// A staged queued input defers recording its request's definitions until the input is accepted.
		let accepted = 0;
		const preview = {
			systemPrompt: ["system"],
			baseSystemPrompt: ["system"],
			claimsRecall: false,
			messages: [],
			isCurrent: () => true,
			commit: () => {
				accepted++;
				return true;
			},
		};
		agent.prepareQueuedMessages = owners => ({
			commit: () => [],
			inputContext: { owners, initial: preview, isOwned: () => true, prepare: () => preview },
		});
		agent.followUp({ role: "user", content: "queued", timestamp: 2 });

		await agent.continue();
		agent.setStandbyTools([]);
		await agent.prompt("next");

		const sent = contexts[0]?.inactiveTools;
		expect(accepted).toBe(1);
		expect(sent?.map(tool => tool.name)).toEqual(["goal"]);
		expect(sent?.[0]?.description).toBe("goal as the queued request sent it");
		expect(contexts[1]?.tools?.map(tool => tool.name)).toEqual(["read"]);
		// Only the accepted request's record supplies it: the standby roster no longer holds it.
		expect(contexts[1]?.inactiveTools).toEqual(sent);
		expect(JSON.stringify(contexts[1]?.inactiveTools)).toBe(JSON.stringify(sent));
	});

	it("supplies a standby tool before the first declaration, then sends it once active as it was declared", async () => {
		const tools = declared(["read", "goal"], ["read"], ["goal"]);
		const { agent, contexts } = recordingAgent(
			[okTool("read")],
			[okReply({ messageIndex: 1, tools }), okReply({ messageIndex: 3, tools })],
		);
		const goal = okTool("goal");
		agent.setStandbyTools([goal]);

		await agent.prompt("first");
		await agent.prompt("second");
		agent.setTools([okTool("read"), goal]);
		agent.setStandbyTools([]);
		await agent.prompt("third");

		const standby = contexts[0]?.inactiveTools?.[0];
		expect(contexts[0]?.inactiveTools?.map(tool => tool.name)).toEqual(["goal"]);
		// Declared by the first request: the definition comes from what it sent.
		expect(contexts[1]?.inactiveTools).toEqual(standby ? [standby] : []);
		expect(contexts[2]?.tools?.find(tool => tool.name === "goal")).toEqual(standby);
		expect(contexts[2]?.inactiveTools).toBeUndefined();
	});

	it("restores the exact sent definition for a withdrawn tool without a live standby definition", async () => {
		const original = recordingAgent(
			[okTool("read"), okTool("goal", "original wire definition")],
			[okReply({ messageIndex: 1, tools: declared(["read", "goal"], ["read", "goal"]) })],
		);
		await original.agent.prompt("first");
		const sent = original.agent.sentToolDefinition("goal");
		if (!sent) throw new Error("Expected the goal definition sent by the first request");
		const restored = recordingAgent([okTool("read")], [], {
			initialState: { messages: original.agent.state.messages.slice() },
		});
		restored.agent.restoreSentToolDefinitions([sent]);
		await restored.agent.prompt("resumed");
		expect(restored.contexts[0]?.inactiveTools).toEqual([sent]);
		expect(restored.contexts[0]?.inactiveTools?.[0]?.description).toBe("original wire definition");
	});
});

describe("Agent — a refused request's tool declaration", () => {
	it("is not read: the declared tools follow the request before it, as the replay sends no refusal", async () => {
		await withNativeDialectEnv(async () => {
			// A model whose requests keep their tool declaration across the conversation.
			const model = getBundledModel("anthropic", "claude-opus-5-5");
			if (!model) throw new Error("expected the bundled claude-opus-5-5");
			const contexts: Context[] = [];
			const refusal: AssistantMessage = {
				...okReply({
					messageIndex: 3,
					tools: { declared: ["read", "grep"], deferred: ["grep"], active: ["read", "grep"] },
				}),
				stopReason: "error",
				stopDetails: { type: "refusal" },
			};
			const responses = [
				okReply({ messageIndex: 1, tools: { declared: ["read"], deferred: [], active: ["read"] } }),
				refusal,
			];
			const read = okTool("read");
			const agent = new Agent({
				initialState: { model, systemPrompt: ["system"], tools: [read] },
				streamFn: (_model, context) => {
					contexts.push(context);
					const message = responses[contexts.length - 1] ?? okReply();
					const stream = new AssistantMessageEventStream();
					queueMicrotask(() =>
						stream.push(
							message.stopReason === "error"
								? { type: "error", reason: "error", error: message }
								: { type: "done", reason: "stop", message },
						),
					);
					return stream;
				},
			});

			await agent.prompt("first");
			// The refused request adds grep; grep is withdrawn before the next request.
			agent.setTools([read, okTool("grep")]);
			await agent.prompt("second");
			agent.setTools([read]);
			// Precondition: the transcript keeps the refusal, with the declaration its request recorded.
			expect(agent.state.messages.at(-1)).toMatchObject({ stopDetails: { type: "refusal" } });

			expect(agent.declaredTools(model).map(tool => tool.name)).toEqual(["read"]);
			expect(agent.declaredToolsFingerprint(model)).toBe(
				toolSpecsFingerprint(normalizeTools([read], { injectIntent: false }) ?? []),
			);
		});
	});
});

describe("latestToolDeclaration — the failed turns a session rebuild left out", () => {
	const declaring = (names: string[], messageIndex: number) => ({
		messageIndex,
		tools: { declared: names, deferred: [], active: names },
	});
	const user = (text: string): UserMessage => ({ role: "user", content: text, timestamp: 0 });

	it("reads the declaration only a left-out failed turn holds, unless a retry's answer follows it", () => {
		const failed: AssistantMessage = {
			...okReply(declaring(["probe", "read"], 2)),
			content: [],
			stopReason: "error",
		};
		const prompt = user("prompt whose request failed");
		setLeftOutTurns(prompt, [failed]);
		const history: Message[] = [user("first prompt"), okReply(declaring(["probe"], 1)), prompt];

		expect(latestToolDeclaration(history)?.declared).toEqual(["probe", "read"]);
		expect(latestToolDeclaration([...history, user("next prompt")])?.declared).toEqual(["probe", "read"]);
		expect(latestToolDeclaration([...history, okReply()])?.declared).toEqual(["probe"]);

		const perCall = user("transient context");
		markPerCallContextMessage(perCall);
		expect(latestToolDeclaration([...history, perCall, okReply()])?.declared).toEqual(["probe"]);
	});

	it("gives latestToolDeclaration's answer at each step of one growing transcript", () => {
		const scan = new ToolDeclarationScan();
		const live: Message[] = [];
		const step = (message: Message | undefined, names: string[] | undefined) => {
			if (message) live.push(message);
			expect(scan.latest(live)).toEqual(latestToolDeclaration(live));
			expect(scan.latest(live)?.declared).toEqual(names);
		};
		const failedTurn = (names: string[], messageIndex: number): AssistantMessage => ({
			...okReply(declaring(names, messageIndex)),
			content: [],
			stopReason: "error",
		});
		const prompt = user("prompt whose request failed");
		setLeftOutTurns(prompt, [failedTurn(["probe", "read"], 2)]);
		const perCall = user("transient context");
		markPerCallContextMessage(perCall);
		const retried = user("second prompt whose request failed");
		setLeftOutTurns(retried, [failedTurn(["grep"], 5)]);

		step(user("first prompt"), undefined);
		step(okReply(declaring(["probe"], 1)), ["probe"]);
		step(prompt, ["probe", "read"]);
		step(perCall, ["probe", "read"]);
		// The retry's answer drops the failed turn a message before it left out.
		step(okReply(), ["probe"]);
		step(retried, ["grep"]);
		step(user("next prompt"), ["grep"]);
		live.pop();
		const answered = okReply();
		step(answered, ["probe"]);
		// An in-place rewrite that hides the answer puts the left-out turn back.
		Object.assign(answered, { excludeFromContext: true });
		invalidateMessageCache(answered);
		step(undefined, ["grep"]);
	});
});
