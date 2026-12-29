/**
 * What an adopted SpawnRun must not hold once it settles. An owner binds its abort signal and its
 * progress and artifact sinks. Owners pass long-lived signals (session- or job-scoped, often never
 * aborted) and sinks that close over the owner's job and its row, so a settled run must keep none
 * of them: otherwise every subagent run, its last progress update and the owner's closures live as
 * long as the owner does.
 */
import { expect, it } from "bun:test";
import type { AgentToolResult } from "@oh-my-pi/pi-agent-core";
import { SpawnRun, type SpawnRunBody } from "@oh-my-pi/pi-coding-agent/task/spawn-run";
import type { TaskToolDetails } from "@oh-my-pi/pi-tui/tools/task";
import { liveAfterGc } from "../helpers/gc";

const permit = { acquire: async () => {}, release: () => {} };
const done = { content: [{ type: "text", text: "done" }] } as AgentToolResult<TaskToolDetails>;
const progress = { content: [{ type: "text", text: "working" }] } as AgentToolResult<TaskToolDetails>;

/** Runs an adopted SpawnRun to completion; kept out of the test body so no strong local binding survives. */
async function settledRunRef(signal: AbortSignal): Promise<WeakRef<SpawnRun>> {
	const run = new SpawnRun(permit, async () => done, { detached: false });
	run.attach({ signal, onUpdate: () => {} });
	await run.result;
	return new WeakRef(run);
}

/** Settles an adopted run and weakly references the sinks it was given; the run itself stays reachable. */
async function settledRunHoldingSinks(): Promise<{ run: SpawnRun; sinks: WeakRef<object>[] }> {
	const run = new SpawnRun(permit, async () => done, { detached: false });
	const onUpdate = () => {};
	const onArtifactsRetained = () => {};
	run.attach({ onUpdate, onArtifactsRetained });
	await run.result;
	return { run, sinks: [new WeakRef(onUpdate), new WeakRef(onArtifactsRetained)] };
}

it("does not stay reachable from a long-lived owner signal once it settles", async () => {
	const owner = new AbortController();
	const refs: WeakRef<SpawnRun>[] = [];
	// A signal that retained settled runs would pin every one of them, not just a stale-slot survivor.
	for (let i = 0; i < 8; i++) refs.push(await settledRunRef(owner.signal));
	expect(await liveAfterGc(refs)).toBeLessThanOrEqual(1);
	// The owner signal is still live and unaborted; only the runs were released.
	expect(owner.signal.aborted).toBe(false);
});

it("still aborts an unsettled run when the owner signal aborts", async () => {
	const owner = new AbortController();
	const run = new SpawnRun(
		permit,
		({ signal }) => {
			const { promise, resolve } = Promise.withResolvers<AgentToolResult<TaskToolDetails>>();
			signal.addEventListener("abort", () => resolve(done), { once: true });
			return promise;
		},
		{ detached: false },
	);
	run.attach({ signal: owner.signal });
	await run.started;
	owner.abort(new Error("owner cancelled"));
	expect(await run.result).toBe(done);
});

it("releases the owner's progress and artifact sinks once it settles", async () => {
	const runs: SpawnRun[] = [];
	const sinks: WeakRef<object>[] = [];
	// The runs stay held: a run that keeps its owner's sinks pins every one of them, not just a
	// stale-slot survivor, so a collected sink was dropped rather than collected with its run.
	for (let i = 0; i < 8; i++) {
		const settled = await settledRunHoldingSinks();
		runs.push(settled.run);
		sinks.push(...settled.sinks);
	}
	expect(await liveAfterGc(sinks)).toBeLessThanOrEqual(1);
	expect(runs).toHaveLength(8);
});

// The three ways a started run settles: the body returns, the body throws, and the owner aborts it.
for (const ending of ["returns", "throws", "is aborted"] as const) {
	it(`sends the owner no progress update once the run ${ending}`, async () => {
		const seen: AgentToolResult<TaskToolDetails>[] = [];
		const owner = new AbortController();
		const running = Promise.withResolvers<SpawnRunBody>();
		const run = new SpawnRun(
			permit,
			async body => {
				// One update while the run still holds the sink: the control for the reading below.
				body.onUpdate(progress);
				running.resolve(body);
				if (ending === "throws") throw new Error("the run failed");
				if (ending === "is aborted") {
					const aborted = Promise.withResolvers<void>();
					if (body.signal.aborted) aborted.resolve();
					else body.signal.addEventListener("abort", () => aborted.resolve(), { once: true });
					await aborted.promise;
					throw new Error("the run was cut off");
				}
				return done;
			},
			{ detached: false },
		);
		run.attach({
			signal: owner.signal,
			onUpdate: update => {
				seen.push(update);
			},
		});
		const body = await running.promise;
		if (ending === "is aborted") owner.abort(new Error("owner cancelled"));
		if (ending === "returns") expect(await run.result).toBe(done);
		else await expect(run.result).rejects.toThrow();
		const delivered = seen.length;
		expect(delivered).toBeGreaterThan(0);
		// A settled run's own sink must reach the owner no more: its row is gone with its job.
		body.onUpdate(progress);
		expect(seen).toHaveLength(delivered);
	});
}
