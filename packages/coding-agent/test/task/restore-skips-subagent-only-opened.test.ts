/**
 * `omp --restore` goes on only with the subagents active in the session's last run.
 *
 * Run A cuts a subagent ("Older") off mid-turn. Run B only opens it, with no turn: the open runs exit recovery
 * (`sdk.ts`, `createInterruptedToolResults` then `createInterruptedTurnAbortMessage`), which writes the
 * interrupted results of its pending calls and the interrupted-turn record, each stamped with run B's write time.
 * Run B also starts and cuts off "Current". `omp --restore` in the next process must go on with Current only:
 * Older was not active in run B. If the repair is missing, `lastMessageTime` (`task/restore.ts`) reads the records
 * exit recovery wrote as run B's work, and the restore relaunches Older, work days old.
 */
import { afterEach, describe, expect, it, setSystemTime, vi } from "bun:test";
import * as path from "node:path";
import type { AssistantMessage, Message } from "@oh-my-pi/pi-ai";
import { AsyncJobManager } from "@oh-my-pi/pi-coding-agent/async";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { AgentRegistry } from "@oh-my-pi/pi-coding-agent/registry/agent-registry";
import type { AgentSession } from "@oh-my-pi/pi-coding-agent/session/agent-session";
import {
	createInterruptedToolResults,
	createInterruptedTurnAbortMessage,
	isInterruptedTurnAbort,
	recordSessionActivation,
	SESSION_EXIT_CUSTOM_TYPE,
} from "@oh-my-pi/pi-coding-agent/session/exit-diagnostics";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import * as executorModule from "@oh-my-pi/pi-coding-agent/task/executor";
import { restoreSession } from "@oh-my-pi/pi-coding-agent/task/restore";
import { postmortem, TempDir } from "@oh-my-pi/pi-utils";
import { createAssistantMessage } from "../helpers/agent-session-setup";
import { LeanSessionKit } from "../helpers/sdk-lean-session";
import { taskResult } from "../helpers/Ucodingagen10";

function assistant(fields: Partial<AssistantMessage>): AssistantMessage {
	return { ...createAssistantMessage("all done"), model: "claude-sonnet-4-5", ...fields };
}

/** A turn the process died in, mid tool call (no result). */
const cutOff: Message[] = [
	{ role: "user", content: "work", timestamp: Date.now() },
	assistant({
		content: [{ type: "toolCall", id: "call_1", name: "read", arguments: { path: "a.ts" } }],
		stopReason: "toolUse",
	}),
];

/** Writes subagent `id`'s transcript under the main session `mainFile`, with its spawn contract. */
async function writeSubagent(mainFile: string, cwd: string, id: string, messages: Message[]): Promise<string> {
	const file = path.join(mainFile.slice(0, -6), `${id}.jsonl`);
	const manager = await SessionManager.open(file, undefined, undefined, {
		initialCwd: cwd,
		parentSession: mainFile,
		suppressBreadcrumb: true,
	});
	manager.appendSessionInit({ systemPrompt: ["sub prompt"], task: `${id} task`, tools: ["read", "yield"] });
	for (const message of messages) manager.appendMessage(message);
	await manager.close();
	return file;
}

const at = (iso: string) => setSystemTime(new Date(iso));

describe("omp --restore after a run that only opened a subagent an earlier run cut off", () => {
	let tempDir: TempDir | undefined;
	let manager: AsyncJobManager | undefined;

	afterEach(async () => {
		setSystemTime();
		vi.restoreAllMocks();
		for (const id of ["Older", "Current"]) AgentRegistry.global().unregister(id);
		await manager?.dispose({ timeoutMs: 1000 });
		manager = undefined;
		tempDir?.removeSync();
		tempDir = undefined;
	});

	/**
	 * Runs A and B, then restores in a third process. `openInRunB` is what run B does to Older: it must leave
	 * exit recovery's records of the cut in Older's transcript, written at run B's clock, and start no turn.
	 */
	async function restoreAfter(openInRunB: (olderFile: string, cwd: string) => Promise<void>): Promise<string[]> {
		tempDir = TempDir.createSync("pi-restore-opened-");
		const cwd = tempDir.path();

		// Run A: the parent starts, Older runs, and a SIGTERM cuts Older off mid tool call.
		at("2026-12-18T10:00:00.000Z");
		const main = SessionManager.create(cwd, path.join(cwd, "sessions"));
		recordSessionActivation(main);
		main.appendMessage({ role: "user", content: "fan out", timestamp: Date.now() });
		const mainFile = main.getSessionFile();
		if (!mainFile) throw new Error("setup: expected a persisted parent session file");
		at("2026-12-18T10:01:00.000Z");
		const olderFile = await writeSubagent(mainFile, cwd, "Older", cutOff);
		at("2026-12-18T10:02:00.000Z");
		const cut = await SessionManager.open(olderFile, undefined, undefined, { suppressBreadcrumb: true });
		cut.appendCustomEntry(SESSION_EXIT_CUSTOM_TYPE, {
			reason: "sigterm",
			kind: "signal",
			recordedAt: new Date().toISOString(),
		});
		await cut.close();

		// Run B: the parent starts again, opens Older without a turn, and starts Current, which a SIGHUP cuts off.
		at("2026-12-24T15:00:00.000Z");
		recordSessionActivation(main);
		main.appendMessage({ role: "user", content: "go on", timestamp: Date.now() });
		at("2026-12-24T15:01:00.000Z");
		await openInRunB(olderFile, cwd);
		const opened = await SessionManager.open(olderFile, undefined, undefined, { suppressBreadcrumb: true });
		const branch = opened.getBranch();
		await opened.close();
		const recovered = branch.filter(
			entry => entry.type === "message" && Date.parse(entry.timestamp) >= Date.parse("2026-12-24T15:00:00.000Z"),
		);
		if (recovered.length === 0) throw new Error("setup: run B wrote no exit-recovery record in Older");
		if (
			branch.some(
				entry =>
					entry.type === "message" &&
					entry.message.role === "assistant" &&
					!isInterruptedTurnAbort(entry.message) &&
					Date.parse(entry.timestamp) >= Date.parse("2026-12-24T15:00:00.000Z"),
			)
		) {
			throw new Error("setup: run B took a turn in Older");
		}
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
			return [...outcome.subagents].sort();
		} finally {
			await active.close();
		}
	}

	it("leaves Older when run B opened it through createAgentSession (a cold revive or a focus) and then ended on a signal", async () => {
		const subagents = await restoreAfter(async (olderFile, cwd) => {
			// The open runs the real exit recovery in `createAgentSession`: interrupted results, then the interrupted-turn record.
			await using kit = new LeanSessionKit("pi-restore-opened-kit-", { keys: ["openai"] });
			const { session } = await kit.create({
				cwd,
				sessionManager: await SessionManager.open(olderFile, undefined, undefined, { suppressBreadcrumb: true }),
			});
			// Run B then ends on a signal, as the process a later `omp --restore` follows does.
			await session.dispose({ reason: postmortem.Reason.SIGTERM });
		});

		expect(subagents).toEqual(["Current"]);
	}, 60_000);

	it("leaves Older when run B's exit recovery wrote only the interrupted results before the process died", async () => {
		const subagents = await restoreAfter(async olderFile => {
			// What `createAgentSession` writes first (`sdk.ts`); the process dies before the interrupted-turn record.
			const opened = await SessionManager.open(olderFile, undefined, undefined, { suppressBreadcrumb: true });
			const branch = opened.getBranch();
			if (!createInterruptedTurnAbortMessage(branch)) throw new Error("setup: exit recovery would not act on Older");
			const results = createInterruptedToolResults(branch);
			if (results.length === 0) throw new Error("setup: Older has no pending call to recover");
			for (const result of results) opened.appendMessage(result);
			await opened.close();
		});

		expect(subagents).toEqual(["Current"]);
	}, 60_000);
});
