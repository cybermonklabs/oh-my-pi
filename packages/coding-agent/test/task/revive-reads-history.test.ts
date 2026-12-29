/**
 * A revive of a parked subagent reads the history it needs. A transcript of a MiB or more reopens from its newest
 * compaction's cut, with the entries before it unread, so a revive that asked for every entry failed with "Cannot
 * list every entry" and the subagent was not revived.
 */
import { afterAll, beforeAll, describe, expect, it } from "bun:test";
import { IrcBus } from "@oh-my-pi/pi-coding-agent/irc/bus";
import { AgentRegistry, MAIN_AGENT_ID } from "@oh-my-pi/pi-coding-agent/registry/agent-registry";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import { localSession } from "../helpers/local-session";
import { user } from "../session/resume-tail-fixture";
import { openReviveEnv, type ReviveEnv, taskSpawn, WAKE_BODY } from "./revive-harness";
import { readFromCutInThisCase } from "../helpers/read-from-cut";

function wake(id: string) {
	return IrcBus.global().send({ from: MAIN_AGENT_ID, to: id, body: WAKE_BODY });
}

/** Lines of 64 KiB each: 18 of them put the transcript past the 1 MiB from which a reopen reads from the cut. */
const BULK_LINE = "x".repeat(64 * 1024);

describe("a subagent whose transcript of a MiB or more ends in a compaction with its resume record", () => {
	let env: ReviveEnv | undefined;
	const id = "LongCompacted";

	beforeAll(async () => {
		env = await openReviveEnv();
	}, 60_000);

	afterAll(async () => {
		await env?.close();
	}, 30_000);

	it("revives warm, then cold, from the transcript reopened at the cut", async () => {
		// Pinned (INFRA-9191): the subject is a revive of a transcript read from its newest compaction's cut, which no
		// open makes in production; the entries before the cut are unread, and the revive must not ask for them.
		using _cut = readFromCutInThisCase();
		if (!env) throw new Error("The test process did not start");
		const root = env.createLiveParent();
		env.installColdReviver(root);
		const spawned = await env.spawn(taskSpawn(env, root.toolSession, id));
		const manager = localSession(AgentRegistry.global().get(id)?.session).sessionManager;
		let kept = "";
		for (let line = 0; line < 18; line++) kept = manager.appendMessage(user(`${line} ${BULK_LINE}`));
		manager.appendCompaction("The bulk rows were read.", undefined, kept, 1000);
		manager.appendMessage(user("after the compaction"));
		await env.park(id);

		// The control: the transcript reopens from its cut, the entries before it unread.
		const reopened = await SessionManager.open(spawned.sessionFile, undefined, undefined, {
			suppressBreadcrumb: true,
		});
		expect(reopened.isHistoryLoaded()).toBe(false);
		await reopened.close();

		const warm = await wake(id);
		expect(warm).toEqual({ to: id, outcome: "revived" });
		await localSession(AgentRegistry.global().get(id)?.session).agent.waitForIdle();
		await env.park(id);
		env.dropWarmReviver(id);
		const cold = await wake(id);
		expect(cold).toEqual({ to: id, outcome: "revived" });
	}, 60_000);
});
