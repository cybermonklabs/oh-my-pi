/**
 * Contract: a scheduled continuation that fails with a history-guard failure reports it as an `error` notice even when
 * the continuation has its own error handler: the queued-message drain's handler blocks the drain, so without the
 * notice the queue stays stuck with no reason shown.
 */
import { afterEach, beforeAll, describe, expect, it, vi } from "bun:test";
import { Agent } from "@oh-my-pi/pi-agent-core";
import { getBundledModel } from "@oh-my-pi/pi-catalog/models";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { AgentSession } from "@oh-my-pi/pi-coding-agent/session/agent-session";
import type { HistoryGuardFailure } from "@oh-my-pi/pi-coding-agent/session/session-history-error";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import { TempDir } from "@oh-my-pi/pi-utils";
import {
	HISTORY_FAILURE_KINDS,
	meetHistoryFailure,
	type OpenedFromCut,
	openFromCut,
	writeSessionReadFromItsCut,
} from "./helpers/history-failure";

const TEST_MODEL = getBundledModel("anthropic", "claude-sonnet-4-5")!;

let fixtureDir: TempDir;
let fixtureFile: string;
let session: AgentSession | undefined;
let failing: OpenedFromCut | undefined;

beforeAll(async () => {
	fixtureDir = TempDir.createSync("@omp-continuation-guard-");
	fixtureFile = await writeSessionReadFromItsCut(fixtureDir.path());
	return () => fixtureDir.remove();
});

afterEach(async () => {
	vi.restoreAllMocks();
	await session?.dispose();
	session = undefined;
	await failing?.manager.close();
	failing = undefined;
});

function createSession(): AgentSession {
	session = new AgentSession({
		agent: new Agent({
			getApiKey: () => "test-key",
			initialState: { model: TEST_MODEL, systemPrompt: ["test"], tools: [] },
		}),
		sessionManager: SessionManager.inMemory(),
		settings: Settings.isolated(),
		modelRegistry: {} as never,
	});
	return session;
}

function errorNotices(target: AgentSession): Array<{ message: string; cause: unknown }> {
	const notices: Array<{ message: string; cause: unknown }> = [];
	target.subscribe(event => {
		if (event.type === "notice" && event.level === "error")
			notices.push({ message: event.message, cause: event.cause });
	});
	return notices;
}

describe("a continuation that fails with a history-guard failure", () => {
	// If this regresses, the drain's handler only blocks the queue: the failure reaches no one.
	it.each(HISTORY_FAILURE_KINDS)("reports a %s the queued-message drain's continuation met", async kind => {
		failing = await openFromCut(fixtureFile, fixtureDir.path());
		const target = createSession();
		const notices = errorNotices(target);
		const thrown: HistoryGuardFailure[] = [];
		let calls = 0;
		vi.spyOn(target.agent, "continue").mockImplementation(async () => {
			calls++;
			if (calls === 1) {
				// The turn ended with a steer stranded past its final queue poll: the settle drains it.
				target.agent.steer({
					role: "user",
					content: "stranded",
					steering: true,
					attribution: "user",
					timestamp: Date.now(),
				});
				return;
			}
			const error = meetHistoryFailure(kind, failing!);
			thrown.push(error);
			throw error;
		});

		target.resumeAfterAskReanswer();
		await target.waitForIdle();

		expect(calls).toBe(2);
		expect(thrown).toHaveLength(1);
		expect(notices).toEqual([{ message: `Work after the turn failed: ${thrown[0]!.message}`, cause: thrown[0] }]);
	});
});
