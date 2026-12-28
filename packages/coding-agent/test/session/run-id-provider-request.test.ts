/**
 * A run's id (`runId`) is omp's own record of which run wrote an assistant turn or a tool result. Every copy of a
 * run's message keeps it, the session file included, and no provider request carries it: a provider gets each message
 * built new from the fields providers read (`toProviderContext` over `PROVIDER_MESSAGE_FIELDS`, which do not name it),
 * and a message that records one does not type-check as a provider message (only that projection makes one). The
 * gateway case drives a real `AgentSession` through `streamSimple` over the pi-native transport, which serializes its
 * whole context into the POST, against a fake gateway.
 */
import { expect, test } from "bun:test";
import * as path from "node:path";
import { Agent, type AgentMessage } from "@oh-my-pi/pi-agent-core";
import {
	type AssistantMessage,
	type Context,
	type FetchImpl,
	type Message,
	type ProviderMessage,
	streamSimple,
	toProviderContext,
} from "@oh-my-pi/pi-ai";
import { parseRequest } from "@oh-my-pi/pi-ai/providers/pi-native-server";
import { getBundledModel } from "@oh-my-pi/pi-catalog/models";
import { ModelRegistry } from "@oh-my-pi/pi-coding-agent/config/model-registry";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { AgentSession } from "@oh-my-pi/pi-coding-agent/session/agent-session";
import { AuthStorage } from "@oh-my-pi/pi-coding-agent/session/auth-storage";
import { convertToLlm, type RunMessage } from "@oh-my-pi/pi-coding-agent/session/messages";
import { SessionAnonymizer } from "@oh-my-pi/pi-coding-agent/session/session-anonymizer";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import { TempDir } from "@oh-my-pi/pi-utils";

const UUID = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i;

/** The run id `message` records, read as plain data. */
function runId(message: unknown): unknown {
	return message !== null && typeof message === "object" && "runId" in message ? message.runId : undefined;
}

/**
 * Two prompts on a session whose model is reached over the pi-native transport, against a fake gateway that answers
 * each POST with one reply. Returns each POST's context as the gateway parses it, the assistant copies the agent's
 * events hand out (`message_end`, `turn_end`, `agent_end`) and the assistant messages the session stored.
 */
async function exercise() {
	using dir = TempDir.createSync("@pi-run-id-provider-request-");
	const auth = await AuthStorage.create(path.join(dir.path(), "auth.db"));
	const modelRegistry = new ModelRegistry(auth, path.join(dir.path(), "models.yml"));
	const bundled = getBundledModel("anthropic", "claude-sonnet-4-5");
	if (!bundled) throw new Error("Missing bundled model");
	const model = { ...bundled, baseUrl: "http://run-id-gateway.test", transport: "pi-native" as const };
	auth.keys.setRuntime("anthropic", "fake-gateway-key");
	const posted: Array<{ url: string; method: string | undefined; context: Context }> = [];
	const fetch = (async (target: string | URL | Request, init?: RequestInit) => {
		if (typeof init?.body !== "string") throw new Error("Expected a JSON POST body");
		const { context } = parseRequest(JSON.parse(init.body));
		posted.push({ url: String(target), method: init.method, context });
		const message: AssistantMessage = {
			role: "assistant",
			content: [{ type: "text", text: `reply from call ${posted.length}` }],
			api: model.api,
			provider: model.provider,
			model: model.id,
			usage: {
				input: 0,
				output: 0,
				cacheRead: 0,
				cacheWrite: 0,
				totalTokens: 0,
				cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
			},
			stopReason: "stop",
			timestamp: posted.length,
		};
		return new Response(`data: ${JSON.stringify({ type: "done", reason: "stop", message })}\n\ndata: [DONE]\n\n`, {
			headers: { "content-type": "text/event-stream" },
		});
	}) as FetchImpl;
	const agent = new Agent({
		initialState: { model, messages: [], systemPrompt: ["Test"], tools: [] },
		getApiKey: async () => "fake-gateway-key",
		convertToLlm,
		streamFn: (requestedModel, context, options) => streamSimple(requestedModel, context, { ...options, fetch }),
	});
	const manager = SessionManager.create(dir.path(), path.join(dir.path(), "sessions"));
	const session = new AgentSession({
		agent,
		sessionManager: manager,
		modelRegistry,
		settings: Settings.isolated({
			"compaction.enabled": false,
			"retry.enabled": false,
			"features.unexpectedStopDetection": "none",
		}),
	});
	const snapshots: AgentMessage[] = [];
	const turns: AgentMessage[] = [];
	const ends: AgentMessage[] = [];
	agent.subscribe(event => {
		if (event.type === "message_end" && event.message.role === "assistant") snapshots.push(event.message);
		if (event.type === "turn_end" && event.message.role === "assistant") turns.push(event.message);
		if (event.type === "agent_end") ends.push(...event.messages.filter(message => message.role === "assistant"));
	});
	try {
		await session.prompt("First prompt.");
		await session.waitForIdle();
		await session.prompt("Second prompt.");
		await session.waitForIdle();
		await manager.flush();
		const stored: Message[] = manager
			.getEntries()
			.flatMap(entry => (entry.type === "message" && entry.message.role === "assistant" ? [entry.message] : []));
		expect([posted.length, snapshots.length, turns.length, ends.length, stored.length]).toEqual([2, 2, 2, 2, 2]);
		return { posted, snapshots, turns, ends, stored };
	} finally {
		await session.dispose();
		auth.close();
	}
}

test("distinct settled assistant objects keep the same persisted run id as message_end", async () => {
	const { snapshots, turns, ends, stored } = await exercise();
	for (let i = 0; i < stored.length; i++) {
		expect(snapshots[i]).not.toBe(turns[i]);
		const id = runId(snapshots[i]);
		expect(id).toMatch(UUID);
		expect(runId(turns[i])).toBe(id);
		expect(runId(ends[i])).toBe(id);
		expect(runId(JSON.parse(JSON.stringify(stored[i])))).toBe(id);
	}
	expect(runId(stored[0])).not.toBe(runId(stored[1]));
});

// Regression: the pi-native client serialized the whole context into its POST, so the second prompt's request sent
// the first reply's run id to the gateway.
test("gateway request replays the real previous answer without exposing its persisted run id", async () => {
	const { posted, stored } = await exercise();
	const second = posted[1]!;
	expect(second.url).toBe("http://run-id-gateway.test/v1/pi/stream");
	expect(second.method).toBe("POST");
	const replayed = second.context.messages.filter(message => message.role === "assistant");
	expect(replayed).toHaveLength(1);
	expect(replayed[0]?.content).toEqual([{ type: "text", text: "reply from call 1" }]);
	// The control: the replayed answer records a run id in the session.
	expect(runId(stored[0])).toMatch(UUID);
	expect(runId(replayed[0])).toBeUndefined();
});

test("a message that records a run id does not type-check as a provider message", () => {
	const result: RunMessage = {
		role: "toolResult",
		toolCallId: "call-1",
		toolName: "read",
		content: [{ type: "text", text: "The value is 47." }],
		isError: false,
		timestamp: 1,
		runId: "21a753c9-75a2-47ec-aa11-98d1d72103df",
	};
	// A run message is no provider message: only the projection (`toProviderContext`) makes one, from the fields
	// `PROVIDER_MESSAGE_FIELDS` lists for its role, and `runId` is not one of them.
	// @ts-expect-error The run message does not carry the projection's brand.
	const direct: ProviderMessage = result;
	expect(runId(direct)).toBe("21a753c9-75a2-47ec-aa11-98d1d72103df");
	// The one way to a provider message: the projection, which builds a new message and leaves the caller's as it is.
	const model = getBundledModel("anthropic", "claude-sonnet-4-5");
	if (!model) throw new Error("Missing bundled model");
	const [sent] = toProviderContext({ messages: [result] }, model).messages;
	// Read as plain data: typed as a provider message, `{ ...result, runId: undefined }` does not type-check either.
	expect(sent as unknown).toEqual({ ...result, runId: undefined });
	expect(sent && "runId" in sent).toBe(false);
	expect(runId(result)).toBe("21a753c9-75a2-47ec-aa11-98d1d72103df");
});

test("the anonymizer treats runId as a joinable machine identifier", () => {
	const id = "21a753c9-75a2-47ec-aa11-98d1d72103df";
	const anonymizer = new SessionAnonymizer();
	const anonymize = (role: string) => {
		const out = anonymizer.entry({ type: "message", message: { role, runId: id, content: [], timestamp: 1 } });
		if (out === null || typeof out !== "object" || !("message" in out))
			throw new Error("Expected an anonymized message");
		return runId(out.message);
	};
	expect(anonymize("assistant")).toBe(id);
	expect(anonymize("toolResult")).toBe(id);
});
