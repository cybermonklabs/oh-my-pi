import { afterEach, describe, expect, it, vi } from "bun:test";
import type { Api, Model } from "@oh-my-pi/pi-ai";
import { buildModel } from "@oh-my-pi/pi-catalog/build";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { AgentRegistry } from "@oh-my-pi/pi-coding-agent/registry/agent-registry";
import * as sdkModule from "@oh-my-pi/pi-coding-agent/sdk";
import type { AgentSession } from "@oh-my-pi/pi-coding-agent/session/agent-session";
import type { ServingModel } from "@oh-my-pi/pi-coding-agent/session/retry-fallback-chains";
import { runSubagentFollowUpTurn, runSubprocess } from "@oh-my-pi/pi-coding-agent/task/executor";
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
	const startupModelFallback = {
		model: "parent/session-model",
		reason:
			"Fallback: primary/declared-model -> parent/session-model\nprimary/declared-model has no working credentials",
	};
	const unauthenticatedRegistry = fakeModelRegistry(model("primary", "declared-model"), async () => undefined);

	it("reports the startup fallback on a follow-up turn of the same live session", async () => {
		const session = createReplyingSession(parentFallback);
		vi.spyOn(sdkModule, "createAgentSession").mockResolvedValue({ ...sessionResult(session), startupModelFallback });
		await runSubprocess({
			cwd: "/tmp",
			agent,
			task: "work",
			index: 0,
			id: "startup-follow-up",
			modelOverride: ["primary/declared-model"],
			settings: Settings.isolated(),
			modelRegistry: unauthenticatedRegistry,
			enableLsp: false,
		});
		AgentRegistry.global().unregister("startup-follow-up");
		AgentRegistry.global().register({
			id: "startup-follow-up",
			displayName: "startup-follow-up",
			kind: "sub",
			status: "idle",
			session,
		});

		try {
			const followUp = await runSubagentFollowUpTurn({
				agent,
				index: 0,
				id: "startup-follow-up",
				message: "continue",
				storeMaskCwd: "/tmp",
			});

			expect(followUp.exitCode).toBe(0);
			expect(followUp.resolvedModel).toBe("parent/session-model");
			expect(followUp.resolvedModelIsFallback).toBe(true);
			expect(followUp.resolvedModelFallbackReason).toBe(startupModelFallback.reason);
		} finally {
			AgentRegistry.global().unregister("startup-follow-up");
		}
	});

	it("stops giving the startup reason once a runtime hop moves the run to another model", async () => {
		const session = createReplyingSession(parentFallback, {
			selector: "fallback/working-model",
			modelIdentity: "fallback/working-model",
			isFallback: true,
		});
		vi.spyOn(sdkModule, "createAgentSession").mockResolvedValue({ ...sessionResult(session), startupModelFallback });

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
		expect(result.resolvedModelFallbackReason).toBeUndefined();
	});
});
