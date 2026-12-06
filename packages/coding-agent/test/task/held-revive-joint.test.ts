/**
 * A spawn held to its named model (`task.namedModelFallback: false`) writes `session_init.retryFallback.exclusive`,
 * and a revive from the stored session reads it: once the named model is gone, the revive refuses the parent's
 * model. At the default, the spawn writes no exclusive role and the revive resumes on the parent's model.
 */
import { afterEach, expect, it } from "bun:test";
import { formatModelStringWithRouting } from "@oh-my-pi/pi-coding-agent/config/model-resolver";
import { isRecord } from "@oh-my-pi/pi-utils";
import { openReviveEnv, type ReviveEnv, SPAWN_MODEL, sessionInitRecords } from "./revive-harness";

/** The model the subagent's spawn names; the root session runs on {@link SPAWN_MODEL}. */
const NAMED_MODEL = "mock/mock-named";

let env: ReviveEnv | undefined;

afterEach(async () => {
	await env?.close();
	env = undefined;
});

/**
 * Spawns `id` on {@link NAMED_MODEL} under a root on {@link SPAWN_MODEL} with `task.namedModelFallback` set to
 * `namedModelFallback`, parks it, reads its `session_init` records, then withdraws the named model and drops the
 * warm reviver, so the next revive builds from the stored session.
 */
async function spawnNamedAndWithdraw(id: string, namedModelFallback: boolean) {
	const opened = await openReviveEnv({ "task.namedModelFallback": namedModelFallback });
	env = opened;
	opened.addModel("mock-named");
	const root = opened.createLiveParent();
	opened.installColdReviver(root);
	const spawned = await opened.spawn(opened.taskSpawn(root, id, { model: NAMED_MODEL }));
	const spawnBuild = opened.builds.find(build => build.options.agentId === id);
	await opened.park(id);
	const records = await sessionInitRecords(spawned.sessionFile);
	opened.removeModel(NAMED_MODEL);
	opened.dropWarmReviver(id);
	return { env: opened, spawnBuild, records };
}

it("refuses the parent's model to a subagent held to its named model once that model is gone", async () => {
	const id = "HeldNamedJoint";
	const { env, spawnBuild, records } = await spawnNamedAndWithdraw(id, false);
	// The spawn ran held to its own list and stored the hold in every session_init.
	expect(spawnBuild?.options.exclusiveRetryFallbackRole).toBe(`subagent:${id}`);
	expect(records.length).toBeGreaterThan(0);
	for (const record of records) {
		expect(record.retryFallback).toEqual({ primary: NAMED_MODEL, chain: [], exclusive: true });
	}

	const builds = env.builds.length;
	await expect(env.revive(id)).rejects.toThrow("its spawn holds it to that model");
	expect(env.builds.slice(builds).filter(build => build.options.agentId === id)).toEqual([]);
});

it("revives a subagent on the parent's model once its named model is gone, at the default task.namedModelFallback", async () => {
	const id = "FreeNamedJoint";
	const { env, spawnBuild, records } = await spawnNamedAndWithdraw(id, true);
	expect(spawnBuild?.options.exclusiveRetryFallbackRole).toBeUndefined();
	expect(records.length).toBeGreaterThan(0);
	// No session_init holds an exclusive role.
	expect(records.filter(record => isRecord(record.retryFallback) && "exclusive" in record.retryFallback)).toEqual([]);

	const cold = await env.revive(id);
	expect(cold.build.options.exclusiveRetryFallbackRole).toBeUndefined();
	expect(cold.session.model ? formatModelStringWithRouting(cold.session.model) : undefined).toBe(SPAWN_MODEL);
});
