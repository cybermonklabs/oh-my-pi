/**
 * A subagent whose spawn named a model absent from the catalog: the session requests the first entry of that
 * model's own `retry.fallbackChains` entry that names a model, and its spawn spec stores that requested model.
 * Revived warm and revived cold, it runs on that model. The named model becomes available before the revives, and
 * neither revive moves to it: it was never the session's requested model.
 */
import { afterAll, beforeAll, describe, expect, it } from "bun:test";
import * as path from "node:path";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import { type ExecutorOptions, runSubagentFollowUpTurn, runSubprocess } from "@oh-my-pi/pi-coding-agent/task/executor";
import { readSpawnSpec } from "@oh-my-pi/pi-coding-agent/task/spawn-spec";
import type { SingleResult } from "@oh-my-pi/pi-tui/tools/task";
import { fixtureAgent, openReviveEnv, type ReviveEnv, SPAWN_MODEL, spawnerOptions } from "./revive-harness";

/** The model the spawn names: no model at spawn, a scripted model from the revives on. */
const NAMED_MODEL = "mock/mock-requested";
const ID = "StartupFallback";

/** A run after a revive, and the models its requests went to. */
interface RevivedRun {
	result: SingleResult;
	requestModels: string[];
}

/** One more monitored turn of `ID`, which revives it through the lifecycle (warm while its reviver is adopted). */
async function runAfterRevive(env: ReviveEnv): Promise<RevivedRun> {
	const first = env.requests.length;
	const result = await runSubagentFollowUpTurn({
		id: ID,
		agent: fixtureAgent(),
		message: "Report one more row.",
		structured: false,
		storeMaskCwd: env.cwd,
	});
	return { result, requestModels: env.requests.slice(first).map(request => request.model) };
}

describe("a subagent spawned on a model absent from the catalog", () => {
	let env: ReviveEnv | undefined;
	let spawn: SingleResult | undefined;
	let stored: string | null | undefined;
	let warm: RevivedRun | undefined;
	let cold: RevivedRun | undefined;

	beforeAll(async () => {
		env = await openReviveEnv({ "retry.fallbackChains": { [NAMED_MODEL]: [SPAWN_MODEL] } });
		const root = env.createLiveParent();
		env.installColdReviver(root);
		const options: ExecutorOptions = {
			...spawnerOptions(root.toolSession),
			...env.subagentInputs(ID),
			modelOverride: NAMED_MODEL,
		};
		spawn = await runSubprocess(options);
		if (spawn.exitCode !== 0) throw new Error(`Spawn of ${ID} failed: ${spawn.error ?? spawn.stderr}`);
		const init = (await SessionManager.peekSessionInit(path.join(env.artifactsDir, `${ID}.jsonl`)))?.init;
		if (!init) throw new Error(`${ID} stored no session_init`);
		stored = readSpawnSpec(init).model?.model;
		// The named model can serve from now on; a revive starts on the session's requested model.
		env.addModel("mock-requested");
		await env.park(ID);
		warm = await runAfterRevive(env);
		await env.park(ID);
		env.dropWarmReviver(ID);
		cold = await runAfterRevive(env);
	}, 60_000);

	afterAll(async () => {
		await env?.close();
	}, 30_000);

	it("the spawn's run is served by the chain entry it requested, and its spawn spec stores that model", () => {
		if (!spawn) throw new Error("The test process did not start");
		expect(spawn.resolvedModel).toBe(SPAWN_MODEL);
		expect(stored).toBe(SPAWN_MODEL);
	}, 30_000);

	it("warm revive: the run stays on the requested chain entry, not the named model that became available", () => {
		if (!spawn || !warm) throw new Error("The test process did not start");
		expect(warm.result.exitCode).toBe(0);
		expect(warm.requestModels.length).toBeGreaterThan(0);
		expect(new Set(warm.requestModels)).toEqual(new Set([SPAWN_MODEL]));
		expect(warm.result.resolvedModel).toBe(spawn.resolvedModel);
	}, 30_000);

	it("cold revive: the run stays on the requested chain entry, not the named model that became available", () => {
		if (!spawn || !cold) throw new Error("The test process did not start");
		expect(cold.result.exitCode).toBe(0);
		expect(cold.requestModels.length).toBeGreaterThan(0);
		expect(new Set(cold.requestModels)).toEqual(new Set([SPAWN_MODEL]));
		expect(cold.result.resolvedModel).toBe(spawn.resolvedModel);
	}, 30_000);
});
