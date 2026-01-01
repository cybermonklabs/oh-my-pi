/**
 * A real file-backed session for the rows that check how a host reports a step that failed after a session
 * transition committed, and the fault that makes such a step fail.
 */
import * as path from "node:path";
import { spyOn } from "bun:test";
import { Agent } from "@oh-my-pi/pi-agent-core";
import { createMockModel } from "@oh-my-pi/pi-ai/providers/mock";
import { getBundledModel } from "@oh-my-pi/pi-catalog/models";
import { ModelRegistry } from "@oh-my-pi/pi-coding-agent/config/model-registry";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { ExtensionRuntime } from "@oh-my-pi/pi-coding-agent/extensibility/extensions/loader";
import { ExtensionRunner } from "@oh-my-pi/pi-coding-agent/extensibility/extensions/runner";
import { AgentSession } from "@oh-my-pi/pi-coding-agent/session/agent-session";
import { BashRunner, type BashSessionTransition } from "@oh-my-pi/pi-coding-agent/session/bash-runner";
import type { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import { createInMemoryAuthStorage } from "./agent-session-setup";

/** The cause of the step the fault below fails. */
export const COMMITTED_STEP_FAILURE = "COMMITTED-STEP-FAILURE";

/**
 * Fails one step after every transition's commit: Bash's hand-over of its writers to the session the transition
 * committed to (`finishSessionTransition` with `success`), which runs once the session is there and cannot move it
 * back. The hand-over itself completes first, so the session is as a real failure there leaves it. Undone by
 * `vi.restoreAllMocks()`.
 */
export function failStepAfterCommit(): void {
	const finish = BashRunner.prototype.finishSessionTransition;
	spyOn(BashRunner.prototype, "finishSessionTransition").mockImplementation(function (
		this: BashRunner,
		transition: BashSessionTransition,
		success: boolean,
	) {
		finish.call(this, transition, success);
		if (success) throw new Error(COMMITTED_STEP_FAILURE);
	});
}

/**
 * A session on `sessionManager` whose model answers every turn at once, with an extension runner that holds no
 * extension: a host initializes it and gives extensions its command context.
 */
export function createFileSession(sessionManager: SessionManager, scratchDir: string): AgentSession {
	const authStorage = createInMemoryAuthStorage();
	authStorage.keys.setRuntime("anthropic", "test-key");
	const modelRegistry = new ModelRegistry(authStorage, path.join(scratchDir, "models.yml"));
	const model = getBundledModel("anthropic", "claude-sonnet-4-5");
	if (!model) throw new Error("Expected the bundled claude-sonnet-4-5 model");
	const mock = createMockModel({ handler: () => ({ content: ["Done"] }) });
	const agent = new Agent({
		getApiKey: () => "test-key",
		initialState: { model, systemPrompt: ["Test"], tools: [] },
		streamFn: mock.stream,
	});
	const extensionRunner = new ExtensionRunner(
		[],
		new ExtensionRuntime(),
		sessionManager.getCwd(),
		sessionManager,
		modelRegistry,
	);
	return new AgentSession({
		agent,
		sessionManager,
		settings: Settings.isolated({ "compaction.enabled": false }),
		modelRegistry,
		extensionRunner,
	});
}
