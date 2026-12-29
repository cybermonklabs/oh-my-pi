import { describe, expect, it, vi } from "bun:test";
import { Agent } from "@oh-my-pi/pi-agent-core";
import { createMockModel } from "@oh-my-pi/pi-ai/providers/mock";
import { getBundledModel } from "@oh-my-pi/pi-catalog/models";
import { ModelRegistry } from "@oh-my-pi/pi-coding-agent/config/model-registry";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { GoalRuntime } from "@oh-my-pi/pi-coding-agent/goals/runtime";
import { AgentSession } from "@oh-my-pi/pi-coding-agent/session/agent-session";
import { AuthStorage } from "@oh-my-pi/pi-coding-agent/session/auth-storage";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import { TempDir, withTimeout } from "@oh-my-pi/pi-utils";

const BOUND_MS = 10_000;
const ASK_CALL_ID = "ask-deploy-target";
const ORIGINAL_HTML = `<form>
  <fieldset>
    <legend>Which deploy target?</legend>
    <label><input type="radio" name="deploy_target" value="staging" checked> staging</label>
    <label><input type="radio" name="deploy_target" value="production"> production</label>
  </fieldset>
</form>`;

function answer(value: "production" | "staging") {
	return {
		content: [{ type: "text" as const, text: `User answers:\n{"deploy_target":"${value}"}` }],
		details: { answers: [{ name: "deploy_target", question: "Which deploy target?", answer: value }] },
	};
}

function seedAsk(manager: SessionManager, prompt: string): string {
	manager.appendMessage({ role: "user", content: prompt, timestamp: Date.now() });
	manager.appendMessage({
		role: "assistant",
		content: [{ type: "toolCall", id: ASK_CALL_ID, name: "ask", arguments: { html: ORIGINAL_HTML } }],
		api: "anthropic-messages",
		provider: "anthropic",
		model: "claude-sonnet-4-5",
		usage: {
			input: 1,
			output: 1,
			cacheRead: 0,
			cacheWrite: 0,
			totalTokens: 2,
			cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
		},
		stopReason: "toolUse",
		timestamp: Date.now(),
	});
	return manager.appendMessage({
		role: "toolResult",
		toolCallId: ASK_CALL_ID,
		toolName: "ask",
		...answer("staging"),
		isError: false,
		timestamp: Date.now(),
	});
}

describe("AgentSession /tree ask re-answer", () => {
	it.each([
		{ action: "finish", name: "the prior request finishes normally" },
		{ action: "escape", name: "Escape stops the in-flight request" },
		{ action: "unwinding", name: "an older Escape is still unwinding at goal cleanup" },
		{ action: "switch", name: "switchSession stops the outgoing request" },
	] as const)("sends the new answer to the model after $name", async ({ action }) => {
		using dir = TempDir.createSync("@pi-ask-reanswer-resume-");
		const model = getBundledModel("anthropic", "claude-sonnet-4-5");
		if (!model) throw new Error("Expected the bundled Anthropic test model");
		const sessionsDir = dir.join("sessions");
		const manager = SessionManager.create(dir.path(), sessionsDir);
		const sourcePrompt = "Prepare the deploy from the source session.";
		let askEntryId = seedAsk(manager, sourcePrompt);
		let askPrompt = sourcePrompt;
		let targetFile: string | undefined;
		if (action === "switch") {
			const target = SessionManager.create(dir.path(), sessionsDir);
			askPrompt = "Prepare the deploy from the target session.";
			askEntryId = seedAsk(target, askPrompt);
			await withTimeout(target.close(), BOUND_MS, "The target session did not finish saving");
			targetFile = target.getSessionFile();
			if (!targetFile) throw new Error("Expected a persisted switch target");
		}

		const firstRequest = Promise.withResolvers<AbortSignal>();
		const releaseFirst = Promise.withResolvers<void>();
		const reanswerRequested = Promise.withResolvers<void>();
		const mock = createMockModel({
			id: model.id,
			provider: model.provider,
			responses: [
				async (_context, options) => {
					const signal = options?.signal;
					if (!signal) throw new Error("Expected the provider request to carry an abort signal");
					const onAbort = (): void => releaseFirst.resolve();
					signal.addEventListener("abort", onAbort, { once: true });
					firstRequest.resolve(signal);
					try {
						await releaseFirst.promise;
						return signal.aborted ? { stopReason: "aborted" } : { content: ["Completed the first request."] };
					} finally {
						signal.removeEventListener("abort", onAbort);
					}
				},
			],
			handler: () => {
				reanswerRequested.resolve();
				return { content: ["Continuing with the new deploy target."] };
			},
		});
		const authStorage = await withTimeout(AuthStorage.create(dir.join("auth.db")), BOUND_MS, "Opening test auth");
		authStorage.keys.setRuntime("anthropic", "test-key");
		const modelRegistry = new ModelRegistry(authStorage, dir.join("models.yml"));
		const agent = new Agent({
			getApiKey: requestedModel => modelRegistry.resolver(requestedModel, agent.sessionId),
			initialState: {
				model,
				systemPrompt: ["Test"],
				tools: [],
				messages: manager.buildSessionContext().messages,
			},
			streamFn: (requestModel, context, options) => {
				options?.beforeDispatch?.onDispatch?.();
				return mock.stream(requestModel, context, options);
			},
		});
		const session = new AgentSession({
			agent,
			sessionManager: manager,
			settings: Settings.isolated({
				"compaction.enabled": false,
				"retry.enabled": false,
				"features.unexpectedStopDetection": "none",
			}),
			modelRegistry,
		});
		const stopHeld = Promise.withResolvers<void>();
		const releaseStop = Promise.withResolvers<void>();
		let oldStop: Promise<unknown> | undefined;
		if (action === "unwinding") {
			const original = GoalRuntime.prototype.onTaskAborted;
			vi.spyOn(GoalRuntime.prototype, "onTaskAborted").mockImplementation(async function (
				this: GoalRuntime,
				...args
			) {
				stopHeld.resolve();
				await withTimeout(releaseStop.promise, BOUND_MS, "Escape stayed held");
				return original.apply(this, args);
			});
		}
		try {
			const prompt = session.prompt("Continue preparing the deploy.");
			void prompt.catch(() => {});
			const signal = await withTimeout(firstRequest.promise, BOUND_MS, "The first request did not reach the model");
			if (targetFile) {
				const switched = await withTimeout(
					session.switchSession(targetFile),
					BOUND_MS,
					"Session switch did not finish",
				);
				expect(switched).toBe(true);
				expect(session.sessionFile).toBe(targetFile);
			} else if (action === "unwinding") {
				oldStop = session.abort({ reason: "Interrupted by user" });
				void oldStop.catch(() => {});
				await withTimeout(stopHeld.promise, BOUND_MS, "Escape did not reach its final cleanup");
			} else if (action === "escape") {
				await withTimeout(session.abort({ reason: "Interrupted by user" }), BOUND_MS, "Escape did not finish");
			} else {
				releaseFirst.resolve();
			}
			await withTimeout(prompt, BOUND_MS, "The first prompt did not finish");
			if (action !== "unwinding") await withTimeout(session.waitForIdle(), BOUND_MS, "The first run did not settle");
			expect(signal.aborted).toBe(action !== "finish");

			const probe = await withTimeout(
				session.navigateTree(askEntryId, { allowAskReopen: true, origin: "outside" }),
				BOUND_MS,
				"The stored ask did not reopen",
			);
			expect(probe.reopenAsk).toMatchObject({ toolCallId: ASK_CALL_ID, html: ORIGINAL_HTML });
			expect(probe.askReanswerCommitted).toBeFalsy();
			const reanswer = answer("production");
			const commit = await withTimeout(
				session.navigateTree(askEntryId, { allowAskReopen: true, reanswerAskResult: reanswer, origin: "outside" }),
				BOUND_MS,
				"The new ask answer did not commit",
			);
			expect(commit.askReanswerCommitted).toBe(true);
			if (action !== "unwinding")
				await withTimeout(session.waitForIdle(), BOUND_MS, "The tree navigation did not settle");
			expect(mock.calls.length).toBe(1);

			session.resumeAfterAskReanswer();
			await withTimeout(reanswerRequested.promise, 2_000, "Committed new answer never reached the provider");
			releaseStop.resolve();
			await withTimeout(session.waitForIdle(), BOUND_MS, "The ask re-answer continuation did not settle");
			expect(mock.calls.length).toBe(2);
			const messages = mock.calls[1]?.context.messages;
			expect(messages).toContainEqual(expect.objectContaining({ role: "user", content: askPrompt }));
			expect(messages?.at(-1)).toMatchObject({ role: "toolResult", toolCallId: ASK_CALL_ID, ...reanswer });
		} finally {
			releaseFirst.resolve();
			releaseStop.resolve();
			await oldStop?.catch(() => {});
			vi.restoreAllMocks();
			try {
				await withTimeout(session.dispose(), BOUND_MS, "The session did not dispose");
			} finally {
				authStorage.close();
			}
		}
	});
});
