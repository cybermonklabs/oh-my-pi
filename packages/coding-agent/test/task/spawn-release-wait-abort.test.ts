/**
 * A fresh spawn of an id whose earlier generation is still being released waits for that release before it takes the
 * id. Cancelling the spawn, or its runtime limit, ends that wait: the spawn reports the abort and gives the id's launch
 * reservation back while the old release is still pending.
 */
import { afterEach, expect, it, vi } from "bun:test";
import { AgentLifecycleManager } from "@oh-my-pi/pi-coding-agent/registry/agent-lifecycle";
import { AgentRegistry } from "@oh-my-pi/pi-coding-agent/registry/agent-registry";
import { runSubprocess } from "@oh-my-pi/pi-coding-agent/task/executor";

const id = "ReleaseWaitAbort";

afterEach(() => {
	vi.restoreAllMocks();
	AgentLifecycleManager.resetGlobalForTests();
	AgentRegistry.resetGlobalForTests();
});

it("lets the executor report timeout and caller cancellation while the old release is pending", async () => {
	// If this regresses, the cancelled spawn holds the id's launch reservation, and reports nothing, until the old
	// release ends, however long its hook takes.
	const registry = AgentRegistry.global();
	const lifecycle = AgentLifecycleManager.global();
	const ref = registry.register({
		id,
		kind: "sub",
		displayName: id,
		session: null,
		sessionFile: null,
		status: "parked",
	});
	const releaseStarted = Promise.withResolvers<void>();
	const allowRelease = Promise.withResolvers<void>();
	lifecycle.adopt(
		id,
		{
			idleTtlMs: 0,
			onRelease: async () => {
				releaseStarted.resolve();
				await allowRelease.promise;
			},
		},
		ref,
	);
	const release = lifecycle.release(id, ref);
	await releaseStarted.promise;
	const controller = new AbortController();
	const run = runSubprocess({
		cwd: import.meta.dir,
		id,
		index: 0,
		task: "probe",
		agent: { name: "task", description: "probe", systemPrompt: "probe", source: "bundled" },
		signal: controller.signal,
		maxRuntimeMs: 50,
		structured: false,
	});
	let resultBeforeRelease: string;
	let reservationHeld: boolean;
	try {
		controller.abort("cancelled by the caller");
		resultBeforeRelease = await Promise.race([
			run.then(() => "returned"),
			Bun.sleep(650).then(() => "still pending"),
		]);
		const token = registry.reserveLaunch(id);
		reservationHeld = token === undefined;
		if (token !== undefined) registry.releaseLaunch(id, token);
	} finally {
		allowRelease.resolve();
		await release;
	}
	const result = await run;
	expect({ resultBeforeRelease, reservationHeld, aborted: result.aborted }).toEqual({
		resultBeforeRelease: "returned",
		reservationHeld: false,
		aborted: true,
	});
});
