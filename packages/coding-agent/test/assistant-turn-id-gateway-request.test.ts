import { expect, test } from "bun:test";
import * as path from "node:path";
import { Agent, type AgentMessage } from "@oh-my-pi/pi-agent-core";
import { type AssistantMessage, type Context, type FetchImpl, streamSimple } from "@oh-my-pi/pi-ai";
import { parseRequest } from "@oh-my-pi/pi-ai/providers/pi-native-server";
import { getBundledModel } from "@oh-my-pi/pi-catalog/models";
import { ModelRegistry } from "@oh-my-pi/pi-coding-agent/config/model-registry";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { AgentSession } from "@oh-my-pi/pi-coding-agent/session/agent-session";
import { AuthStorage } from "@oh-my-pi/pi-coding-agent/session/auth-storage";
import { convertToLlm } from "@oh-my-pi/pi-coding-agent/session/messages";
import { SessionAnonymizer } from "@oh-my-pi/pi-coding-agent/session/session-anonymizer";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import { TempDir } from "@oh-my-pi/pi-utils";

// A turn's `turnId` is omp's own record: every copy of the turn keeps it, the session stores it, and no provider
// request carries it. The pi-native client serializes the whole context into its POST, so these rows drive a real
// session through `streamSimple` against a fake gateway and read the second POST, which replays the first answer.

const UUID = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i;

function turnId(message: unknown): unknown {
	return message !== null && typeof message === "object" && "turnId" in message ? message.turnId : undefined;
}

interface Posted {
	url: string;
	method: string | undefined;
	body: string;
	context: Context;
}

async function twoGatewayTurns() {
	using dir = TempDir.createSync("@pi-turn-id-gateway-");
	const auth = await AuthStorage.create(path.join(dir.path(), "auth.db"));
	const modelRegistry = new ModelRegistry(auth, path.join(dir.path(), "models.yml"));
	const bundled = getBundledModel("anthropic", "claude-sonnet-4-5");
	if (!bundled) throw new Error("Missing bundled model");
	const model = { ...bundled, baseUrl: "http://turn-id-gateway.test", transport: "pi-native" as const };
	auth.keys.setRuntime("anthropic", "fake-gateway-key");
	const posted: Posted[] = [];
	const fetch = (async (target: string | URL | Request, init?: RequestInit) => {
		if (typeof init?.body !== "string") throw new Error("Expected a JSON POST body");
		const { context } = parseRequest(JSON.parse(init.body));
		posted.push({ url: String(target), method: init.method, body: init.body, context });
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
		const frame = JSON.stringify({ type: "done", reason: "stop", message });
		return new Response(`data: ${frame}\n\ndata: [DONE]\n\n`, { headers: { "content-type": "text/event-stream" } });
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
		const stored: AssistantMessage[] = [];
		for (const entry of manager.getEntries()) {
			if (entry.type === "message" && entry.message.role === "assistant") stored.push(entry.message);
		}
		expect([posted.length, snapshots.length, turns.length, ends.length, stored.length]).toEqual([2, 2, 2, 2, 2]);
		return { posted, snapshots, turns, ends, stored };
	} finally {
		await session.dispose();
		auth.close();
	}
}

test("each copy of a gateway turn keeps the turn id the agent loop gave it, also the stored copy", async () => {
	const { snapshots, turns, ends, stored } = await twoGatewayTurns();
	for (let i = 0; i < stored.length; i++) {
		expect(snapshots[i]).not.toBe(turns[i]);
		const id = turnId(snapshots[i]);
		expect(id).toMatch(UUID);
		expect(turnId(turns[i])).toBe(id);
		expect(turnId(ends[i])).toBe(id);
		expect(turnId(JSON.parse(JSON.stringify(stored[i])))).toBe(id);
	}
	expect(turnId(stored[0])).not.toBe(turnId(stored[1]));
});

test("the gateway POST replays the earlier answer without its turn id", async () => {
	const { posted, stored } = await twoGatewayTurns();
	const second = posted[1]!;
	expect(second.url).toBe("http://turn-id-gateway.test/v1/pi/stream");
	expect(second.method).toBe("POST");
	const replayed = second.context.messages.filter(message => message.role === "assistant");
	expect(replayed).toHaveLength(1);
	expect(replayed[0]?.content).toEqual([{ type: "text", text: "reply from call 1" }]);
	const id = turnId(stored[0]);
	expect(id).toMatch(UUID);
	expect(turnId(replayed[0])).toBeUndefined();
	expect(second.body).not.toContain(String(id));
	expect(second.body).not.toContain('"turnId"');
});

test("the anonymizer keeps turnId, a joinable machine id", () => {
	const id = "21a753c9-75a2-47ec-aa11-98d1d72103df";
	const anonymizer = new SessionAnonymizer();
	const anonymize = (role: string) => {
		const out = anonymizer.entry({ type: "message", message: { role, turnId: id, content: [], timestamp: 1 } });
		if (out === null || typeof out !== "object" || !("message" in out)) {
			throw new Error("Expected an anonymized message");
		}
		return turnId(out.message);
	};
	expect(anonymize("assistant")).toBe(id);
	expect(anonymize("toolResult")).toBe(id);
});
