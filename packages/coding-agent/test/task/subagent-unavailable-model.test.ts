import { afterEach, describe, expect, it, vi } from "bun:test";
import type { Api, Model } from "@oh-my-pi/pi-ai";
import { buildModel } from "@oh-my-pi/pi-catalog/build";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import * as sdkModule from "@oh-my-pi/pi-coding-agent/sdk";
import type { AgentSession } from "@oh-my-pi/pi-coding-agent/session/agent-session";
import type { ServingModel } from "@oh-my-pi/pi-coding-agent/session/retry-fallback-chains";
import { runSubprocess } from "@oh-my-pi/pi-coding-agent/task/executor";
import type { AgentDefinition } from "@oh-my-pi/pi-coding-agent/task/types";
import { assistantText, fakeModelRegistry, fakeSession, sessionResult } from "../helpers/ucodingagen9";

function model(provider: string, id: string): Model<Api> {
	return buildModel({
		provider,
		id,
		name: id,
		api: "openai-completions",
		baseUrl: `https://${provider}.example.test`,
		reasoning: false,
		input: ["text"],
		cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
		contextWindow: 128000,
		maxTokens: 8192,
	});
}

const agent: AgentDefinition = { name: "astra-api", description: "test", systemPrompt: "test", source: "bundled" };

/** A plain-text subagent reply, optionally served after a runtime model hop. */
function createReplyingSession(servingModel: ServingModel, runtimeHop?: ServingModel): AgentSession {
	let serving = servingModel;
	const fake = fakeSession({
		tools: ["read"],
		extra: {
			model: model("primary", "declared-model"),
			setWorkPoolYieldItems: async () => {},
		},
		onPrompt: run => {
			serving = runtimeHop ?? serving;
			run.say(assistantText("done"));
		},
	});
	Object.defineProperty(fake.session, "servingModel", { get: () => serving });
	return fake.session;
}

describe("subagent whose declared model cannot serve", () => {
	afterEach(() => {
		vi.restoreAllMocks();
	});

	it("records the model a deferred spawn settled on in session_init", async () => {
		const declared = model("primary", "declared-model");
		const parent = model("parent", "session-model");
		const session = createReplyingSession({ selector: "parent/session-model", isFallback: true });
		const appendSessionInit = vi.spyOn(session.sessionManager, "appendSessionInit");
		vi.spyOn(sdkModule, "createAgentSession").mockResolvedValue(sessionResult(session));

		const result = await runSubprocess({
			cwd: "/tmp",
			agent,
			task: "work",
			index: 0,
			id: "no-credentials",
			modelOverride: ["primary/declared-model"],
			modelRole: "smol",
			parentActiveModelPattern: "parent/session-model",
			settings: Settings.isolated(),
			modelRegistry: fakeModelRegistry([declared, parent], async requested =>
				requested.provider === "primary" ? undefined : "parent-key",
			),
			enableLsp: false,
		});

		expect(result.exitCode).toBe(0);
		expect(appendSessionInit.mock.calls[0]?.[0]).toMatchObject({ resolvedModel: "parent/session-model" });
	});

	const parentFallback: ServingModel = {
		selector: "parent/session-model",
		modelIdentity: "parent/session-model",
		isFallback: false,
	};
	const unauthenticatedRegistry = fakeModelRegistry(model("primary", "declared-model"), async () => undefined);

	it("reports the route a runtime hop moved the run to as a fallback", async () => {
		const session = createReplyingSession(parentFallback, {
			selector: "fallback/working-model",
			modelIdentity: "fallback/working-model",
			isFallback: true,
		});
		vi.spyOn(sdkModule, "createAgentSession").mockResolvedValue(sessionResult(session));

		const result = await runSubprocess({
			cwd: "/tmp",
			agent,
			task: "work",
			index: 0,
			id: "runtime-hop",
			modelOverride: ["primary/declared-model"],
			settings: Settings.isolated(),
			modelRegistry: unauthenticatedRegistry,
			enableLsp: false,
		});

		expect(result.exitCode).toBe(0);
		expect(result.resolvedModel).toBe("fallback/working-model");
		expect(result.resolvedModelIsFallback).toBe(true);
	});
});
