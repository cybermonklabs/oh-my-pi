/**
 * Runs a subagent whose result carries a guard failure of the kind argv names, while the answer to whether anyone takes
 * that result rejects, as a worker's link call does once the link closes: a speculative first run (`first`), whose
 * disposal meets the failure, or a follow-up turn (`follow-up`), whose prompt meets it. Prints as JSON whether the
 * result carried that failure, whether the process sink took it, and which rejections the process saw unhandled. It
 * runs in a process of its own: Bun's test runner fails a test on any unhandled rejection, so in a test a rejected
 * answer the run drops would hide whether the failure was lost.
 */
import { spyOn } from "bun:test";
import type { ModelRegistry } from "@oh-my-pi/pi-coding-agent/config/model-registry";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import type { LoadExtensionsResult } from "@oh-my-pi/pi-coding-agent/extensibility/extensions/types";
import { AgentRegistry } from "@oh-my-pi/pi-coding-agent/registry/agent-registry";
import * as sdkModule from "@oh-my-pi/pi-coding-agent/sdk";
import type { AgentSession } from "@oh-my-pi/pi-coding-agent/session/agent-session";
import {
	HistoryGuardRevokedError,
	SessionHistoryNotLoadedError,
} from "@oh-my-pi/pi-coding-agent/session/session-history-error";
import { runSubagentFollowUpTurn, runSubprocess } from "@oh-my-pi/pi-coding-agent/task/executor";
import type { AgentDefinition } from "@oh-my-pi/pi-coding-agent/task/types";
import { EventBus } from "@oh-my-pi/pi-coding-agent/utils/event-bus";
import { captureHistoryFailureSink, type HistoryFailureKind, macrotask } from "../helpers/history-failure";
import { createSessionDefaults } from "../helpers/session-defaults";

const FAILURES = { fence: SessionHistoryNotLoadedError, revoked: HistoryGuardRevokedError } as const;
const [run, kind] = process.argv.slice(2) as [string, HistoryFailureKind];
if ((run !== "first" && run !== "follow-up") || !(kind in FAILURES)) {
	throw new Error("usage: taken-answer-rejection-probe <first|follow-up> <fence|revoked>");
}

const unhandled: string[] = [];
process.on("unhandledRejection", reason => {
	unhandled.push(reason instanceof Error ? reason.message : String(reason));
});

const agent: AgentDefinition = { name: "task", description: "test", systemPrompt: "test", source: "bundled" };
const failure = new FAILURES[kind](run === "first" ? "dispose the speculative task" : "prompt the follow-up turn");
const session = {
	...createSessionDefaults(),
	state: { messages: [] },
	agent: { state: { systemPrompt: ["test"] } },
	model: undefined,
	extensionRunner: undefined,
	sessionManager: { appendSessionInit: () => {} },
	getActiveToolNames: () => ["read", "yield"],
	getEnabledToolNames: () => ["read", "yield"],
	subscribe: () => () => {},
	setWorkPoolYieldItems: async () => {},
	prompt: async () => {
		if (run === "follow-up") throw failure;
		return true;
	},
	getAsyncJobSnapshot: () => ({ running: [], recent: [] }),
	settleAsyncWork: async () => {},
	dispose: async () => {
		if (run === "first") throw failure;
	},
} as unknown as AgentSession;
const sink = captureHistoryFailureSink();
try {
	const resultTaken = Promise.reject(new Error("the worker link closed"));
	let error: string | undefined;
	if (run === "first") {
		spyOn(sdkModule, "createAgentSession").mockResolvedValue({
			session,
			extensionsResult: {} as unknown as LoadExtensionsResult,
			setToolUIContext: () => {},
			eventBus: new EventBus(),
		});
		const result = await runSubprocess({
			cwd: "/tmp",
			agent,
			task: "do the work",
			index: 0,
			id: `SpeculativeRejected${kind}`,
			keepAlive: false,
			settings: Settings.isolated(),
			modelRegistry: { refresh: async () => {} } as unknown as ModelRegistry,
			enableLsp: false,
			resultTaken,
		});
		error = result.error;
	} else {
		const id = `FollowUpRejected${kind}`;
		AgentRegistry.global().register({ id, displayName: id, kind: "sub", status: "idle", session });
		const result = await runSubagentFollowUpTurn({
			id,
			agent,
			message: "go on with the work",
			storeMaskCwd: "/tmp",
			resultTaken,
		});
		error = result.error;
	}
	await macrotask();
	console.log(
		JSON.stringify({
			carried: error?.includes(failure.message) ?? false,
			sunk: sink.reports.map(report => report.error === failure),
			unhandled,
		}),
	);
} finally {
	sink.restore();
}
