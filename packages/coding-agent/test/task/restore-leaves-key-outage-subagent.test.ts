/**
 * `omp --restore` does not revive a subagent whose last turn failed because no credential gave a key
 * (`credentialUnavailable`): that run may have handed its parent the failure, and a revive would do the work twice.
 * The session's own turn of that kind is restored (`hasRestorableTurn` without `keyOutage: false`).
 */
import { afterEach, describe, expect, it, setSystemTime, vi } from "bun:test";
import * as path from "node:path";
import type { AssistantMessage, Message } from "@oh-my-pi/pi-ai";
import * as AIError from "@oh-my-pi/pi-ai/error";
import { AsyncJobManager } from "@oh-my-pi/pi-coding-agent/async";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { AgentRegistry } from "@oh-my-pi/pi-coding-agent/registry/agent-registry";
import type { AgentSession } from "@oh-my-pi/pi-coding-agent/session/agent-session";
import { recordSessionActivation } from "@oh-my-pi/pi-coding-agent/session/exit-diagnostics";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import * as executorModule from "@oh-my-pi/pi-coding-agent/task/executor";
import { restoreSession } from "@oh-my-pi/pi-coding-agent/task/restore";
import { TempDir } from "@oh-my-pi/pi-utils";
import { createAssistantMessage } from "../helpers/agent-session-setup";
import { taskResult } from "../helpers/Ucodingagen10";

function assistant(fields: Partial<AssistantMessage>): AssistantMessage {
	return { ...createAssistantMessage(""), model: "claude-sonnet-4-5", ...fields };
}

/** A turn the process died in, mid tool call (no result). */
const cutOff: Message[] = [
	{ role: "user", content: "work", timestamp: Date.now() },
	assistant({
		content: [{ type: "toolCall", id: "call_1", name: "read", arguments: { path: "a.ts" } }],
		stopReason: "toolUse",
	}),
];

/** A turn that ended, after its retries, because no credential gave a key. */
const keyOutage: Message[] = [
	{ role: "user", content: "work", timestamp: Date.now() },
	assistant({
		stopReason: "error",
		errorMessage: "OAuth token refresh failed for provider anthropic: ETIMEDOUT",
		errorId: AIError.create(AIError.Flag.Transient),
		credentialUnavailable: true,
	}),
];

/** Writes subagent `id`'s transcript under the main session `mainFile`, with its spawn contract. */
async function writeSubagent(mainFile: string, cwd: string, id: string, messages: Message[]): Promise<void> {
	const manager = await SessionManager.open(path.join(mainFile.slice(0, -6), `${id}.jsonl`), undefined, undefined, {
		initialCwd: cwd,
		parentSession: mainFile,
		suppressBreadcrumb: true,
	});
	manager.appendSessionInit({ systemPrompt: ["sub prompt"], task: `${id} task`, tools: ["read", "yield"] });
	for (const message of messages) manager.appendMessage(message);
	await manager.close();
}

const at = (iso: string) => setSystemTime(new Date(iso));

describe("omp --restore after a run whose subagent's key could not be read", () => {
	let tempDir: TempDir | undefined;
	let manager: AsyncJobManager | undefined;

	afterEach(async () => {
		setSystemTime();
		vi.restoreAllMocks();
		for (const id of ["Outage", "Current"]) AgentRegistry.global().unregister(id);
		await manager?.dispose({ timeoutMs: 1000 });
		manager = undefined;
		tempDir?.removeSync();
		tempDir = undefined;
	});

	it("revives the subagent that was cut off and leaves the one whose turn failed on its key", async () => {
		tempDir = TempDir.createSync("pi-restore-key-outage-");
		const cwd = tempDir.path();

		// The run: the parent starts, Outage fails on its key, and the process dies while Current is mid tool call.
		at("2026-12-24T15:00:00.000Z");
		const main = SessionManager.create(cwd, path.join(cwd, "sessions"));
		recordSessionActivation(main);
		main.appendMessage({ role: "user", content: "fan out", timestamp: Date.now() });
		const mainFile = main.getSessionFile();
		if (!mainFile) throw new Error("setup: expected a persisted parent session file");
		at("2026-12-24T15:01:00.000Z");
		await writeSubagent(mainFile, cwd, "Outage", keyOutage);
		at("2026-12-24T15:02:00.000Z");
		await writeSubagent(mainFile, cwd, "Current", cutOff);

		// The restoring process records its own activation as it starts (`main.ts`), then restores.
		at("2026-12-24T16:00:00.000Z");
		recordSessionActivation(main);
		await main.ensureOnDisk();
		await main.close();
		const active = await SessionManager.open(mainFile);
		setSystemTime();
		manager = new AsyncJobManager({});
		vi.spyOn(executorModule, "runSubagentFollowUpTurn").mockImplementation(async ({ id }) =>
			taskResult(id, id, { agentSource: "user", task: `${id} task` }),
		);
		const session = {
			sessionManager: active,
			asyncJobManager: manager,
			settings: Settings.isolated(),
			restoreInterruptedTurn: async () => false,
		} as unknown as AgentSession;
		try {
			const outcome = await restoreSession(session);
			for (const id of outcome.subagents) await manager.getJob(id)?.promise;
			expect([...outcome.subagents].sort()).toEqual(["Current"]);
		} finally {
			await active.close();
		}
	}, 60_000);
});
