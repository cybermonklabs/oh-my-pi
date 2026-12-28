/**
 * RPC `switch_session` when a step after the switch's commit fails. RPC passes no FailuresAfterCommit, so the session
 * is the one party that reports the failure: an `error` notice, which `RpcClient.onSessionEvent` delivers once while
 * the response reports the switch as done. `onEvent` carries the agent events only, no session event of any kind, so
 * it gets no notice: a client that shows notices listens with `onSessionEvent`.
 */
import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { parseSessionEntries, type SessionHeader } from "@oh-my-pi/pi-coding-agent";
import { RpcClient } from "@oh-my-pi/pi-coding-agent/modes/rpc/rpc-client";
import { failureAfterCommitMessage } from "@oh-my-pi/pi-coding-agent/session/failures-after-commit";
import { removeWithRetries } from "@oh-my-pi/pi-utils";
import { B_TEXT, writeJournal } from "./helpers/transition-journals";

const COMMITTED_STEP_FAILURE = "COMMITTED-STEP-FAILURE";

describe("RPC switch_session with a step that fails after the commit", () => {
	let directory: string;
	let client: RpcClient;

	beforeEach(async () => {
		directory = await fs.mkdtemp(path.join(os.tmpdir(), "omp-rpc-commit-failure-"));
		client = new RpcClient({
			command: [
				process.execPath,
				path.join(import.meta.dir, "fixtures", "committed-failure-rpc-agent.ts"),
				directory,
				COMMITTED_STEP_FAILURE,
			],
			cwd: directory,
			env: { PI_CODING_AGENT_DIR: directory, PI_NO_TITLE: "1" },
		});
	});

	afterEach(async () => {
		const ownClient = client;
		const ownDirectory = directory;
		await ownClient.stop();
		await removeWithRetries(ownDirectory);
	});

	it("answers success, and onSessionEvent gets one error notice while onEvent gets none", async () => {
		const target = await writeJournal(path.join(directory, "target"), directory, [B_TEXT]);
		const header = parseSessionEntries(await Bun.file(target).text())[0] as SessionHeader;
		const sessionNotices: string[] = [];
		const agentEventTypes: string[] = [];
		client.onSessionEvent(event => {
			if (event.type === "notice") sessionNotices.push(`${event.level}: ${event.message}`);
		});
		client.onEvent(event => {
			agentEventTypes.push(event.type);
		});
		await client.start();

		expect(await client.switchSession(target)).toEqual({ cancelled: false });
		// Every frame the agent wrote before this answer has reached the listeners.
		const state = await client.getState();

		expect(state.sessionFile).toBe(target);
		expect(state.sessionId).toBe(header.id);
		const failure = failureAfterCommitMessage(
			`Switched to session ${header.id}`,
			"switch",
			new Error(COMMITTED_STEP_FAILURE),
		);
		expect(sessionNotices).toEqual([`error: ${failure}`]);
		expect(agentEventTypes).not.toContain("notice");
	}, 30_000);
});
