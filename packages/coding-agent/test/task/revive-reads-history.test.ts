/** A parked subagent whose transcript ends in a compaction takes a message again, warm and then cold. */
import { afterAll, beforeAll, describe, expect, it } from "bun:test";
import { IrcBus } from "@oh-my-pi/pi-coding-agent/irc/bus";
import { AgentRegistry, MAIN_AGENT_ID } from "@oh-my-pi/pi-coding-agent/registry/agent-registry";
import { localSession } from "../helpers/local-session";
import { userMsg } from "../utilities";
import { openReviveEnv, type ReviveEnv, taskSpawn, WAKE_BODY } from "./revive-harness";

function wake(id: string) {
	return IrcBus.global().send({ from: MAIN_AGENT_ID, to: id, body: WAKE_BODY });
}

describe("a subagent whose transcript ends in a compaction", () => {
	let env: ReviveEnv | undefined;
	const id = "LongCompacted";

	beforeAll(async () => {
		env = await openReviveEnv();
	}, 60_000);

	afterAll(async () => {
		await env?.close();
	}, 30_000);

	it("revives warm, then cold", async () => {
		if (!env) throw new Error("The test process did not start");
		const root = env.createLiveParent();
		env.installColdReviver(root);
		await env.spawn(taskSpawn(env, root.toolSession, id));
		const manager = localSession(AgentRegistry.global().get(id)?.session).sessionManager;
		manager.appendMessage(userMsg("before the compaction"));
		const kept = manager.appendMessage(userMsg("kept"));
		manager.appendCompaction("The rows were read.", undefined, kept, 1000);
		manager.appendMessage(userMsg("after the compaction"));
		await env.park(id);

		const warm = await wake(id);
		expect(warm).toEqual({ to: id, outcome: "revived" });
		await localSession(AgentRegistry.global().get(id)?.session).agent.waitForIdle();
		await env.park(id);
		env.dropWarmReviver(id);
		const cold = await wake(id);
		expect(cold).toEqual({ to: id, outcome: "revived" });
	}, 60_000);
});
