/**
 * Runs a subagent whose disposal, deferred past the cleanup deadline, fails with an ordinary error while the run's
 * teardown still runs, before the run collects its late cleanups. Prints as JSON the run's exit code and which
 * rejections the process saw unhandled. It runs in a process of its own: Bun's test runner fails a test on any
 * unhandled rejection, so in a test that rejection would end the case before the case could check it.
 */
import { spyOn } from "bun:test";
import type { ModelRegistry } from "@oh-my-pi/pi-coding-agent/config/model-registry";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import type { LoadExtensionsResult } from "@oh-my-pi/pi-coding-agent/extensibility/extensions/types";
import * as sdkModule from "@oh-my-pi/pi-coding-agent/sdk";
import type { AgentSession, AgentSessionEvent } from "@oh-my-pi/pi-coding-agent/session/agent-session";
import { runSubprocess } from "@oh-my-pi/pi-coding-agent/task/executor";
import type { AgentDefinition } from "@oh-my-pi/pi-coding-agent/task/types";
import { EventBus } from "@oh-my-pi/pi-coding-agent/utils/event-bus";
import { createSessionDefaults } from "../helpers/session-defaults";

const unhandled: string[] = [];
process.on("unhandledRejection", reason => {
	unhandled.push(reason instanceof Error ? reason.message : String(reason));
});

/** Lets the microtasks queued so far run: the observers of a promise that just settled. */
function settleObservers(): Promise<void> {
	const { promise, resolve } = Promise.withResolvers<void>();
	setImmediate(resolve);
	return promise;
}

const agent: AgentDefinition = { name: "task", description: "test", systemPrompt: "test", source: "bundled" };
const listeners = new Set<(event: AgentSessionEvent) => void>();
const disposal = Promise.withResolvers<void>();
const session = {
	...createSessionDefaults(),
	state: { messages: [] },
	agent: { state: { systemPrompt: ["test"] } },
	model: undefined,
	extensionRunner: undefined,
	sessionManager: { appendSessionInit: () => {} },
	getActiveToolNames: () => ["read", "yield"],
	getEnabledToolNames: () => ["read", "yield"],
	subscribe: (listener: (event: AgentSessionEvent) => void) => {
		listeners.add(listener);
		return () => listeners.delete(listener);
	},
	// The turn ends on a successful terminal `yield`.
	prompt: async () => {
		for (const listener of listeners) {
			listener({
				type: "tool_execution_end",
				toolCallId: "tool-yield",
				toolName: "yield",
				result: { content: [], details: { status: "success", data: "done" } },
				isError: false,
			} as AgentSessionEvent);
		}
		return true;
	},
	getAsyncJobSnapshot: () => ({ running: [], recent: [] }),
	settleAsyncWork: async () => {},
	dispose: () => disposal.promise,
} as unknown as AgentSession;
spyOn(sdkModule, "createAgentSession").mockResolvedValue({
	session,
	extensionsResult: {} as unknown as LoadExtensionsResult,
	setToolUIContext: () => {},
	eventBus: new EventBus(),
});

let lateCleanups: Promise<void> | undefined;
const result = await runSubprocess({
	cwd: "/tmp",
	agent,
	task: "do the work",
	index: 0,
	id: "late-ordinary-disposal",
	keepAlive: false,
	settings: Settings.isolated(),
	modelRegistry: { refresh: async () => {} } as unknown as ModelRegistry,
	enableLsp: false,
	cleanupGraceMs: 0,
	onRelease: async () => {
		disposal.reject(new Error("the session store went away"));
		await settleObservers();
	},
	onCleanupDeferred: completion => {
		lateCleanups = completion;
	},
});
await lateCleanups;
await settleObservers();
console.log(JSON.stringify({ exitCode: result.exitCode, unhandled }));
