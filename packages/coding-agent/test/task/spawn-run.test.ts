/**
 * What an adopted SpawnRun must not hold or deliver once it settles. An owner binds its abort signal
 * and its progress and artifact sinks. Owners pass long-lived signals (session- or job-scoped, often
 * never aborted) and sinks that close over the owner's job and its row, so a settled run must keep
 * none of them: otherwise every subagent run, its last progress update and the owner's closures live
 * as long as the owner does. Nor may a settled run send its owner an update or an artifact the run
 * body reports after the run returned, threw or was aborted.
 */
import { expect, it } from "bun:test";
import type { AgentToolResult } from "@oh-my-pi/pi-agent-core";
import { SpawnRun, type SpawnRunBody } from "@oh-my-pi/pi-coding-agent/task/spawn-run";
import type { TaskToolDetails } from "@oh-my-pi/pi-coding-agent/task/task-details";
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

/** A permit that is never granted: its acquire rejects once the run's signal aborts. */
const neverGranted = {
	acquire: (signal: AbortSignal) => {
		const { promise, reject } = Promise.withResolvers<void>();
		signal.addEventListener("abort", () => reject(signal.reason), { once: true });
		return promise;
	},
	release: () => {},
};

/** How an adopted run settles in a sink row: run to its end, adopted only after that, or cancelled before a permit. */
type SettleWay = "ran" | "adopted after it settled" | "cancelled before a permit";

/**
 * Settles a run the way `way` names and weakly references the two sinks its owner gave it, each kind on its own;
 * the run itself stays reachable.
 */
async function settledRunHoldingSinks(
	way: SettleWay,
): Promise<{ run: SpawnRun; onUpdate: WeakRef<object>; onArtifactsRetained: WeakRef<object> }> {
	const onUpdate = () => {};
	const onArtifactsRetained = () => {};
	let run: SpawnRun;
	if (way === "cancelled before a permit") {
		const owner = new AbortController();
		run = new SpawnRun(neverGranted, async () => done, { detached: false });
		run.attach({ signal: owner.signal, onUpdate, onArtifactsRetained });
		owner.abort(new Error("owner cancelled"));
		await run.result.catch(() => {});
	} else {
		run = new SpawnRun(permit, async () => done, { detached: false });
		if (way === "ran") run.attach({ onUpdate, onArtifactsRetained });
		await run.result;
		if (way === "adopted after it settled") run.attach({ onUpdate, onArtifactsRetained });
	}
	return { run, onUpdate: new WeakRef(onUpdate), onArtifactsRetained: new WeakRef(onArtifactsRetained) };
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

const sinkRows: Array<[name: string, way: SettleWay]> = [
	["releases the owner's progress and artifact sinks once it settles", "ran"],
	["binds no sink of an owner that adopts it after it settled", "adopted after it settled"],
	["releases the owner's sinks once it is cancelled before it holds a permit", "cancelled before a permit"],
];
for (const [name, way] of sinkRows) {
	it(name, async () => {
		const runs: SpawnRun[] = [];
		const updateSinks: WeakRef<object>[] = [];
		const artifactSinks: WeakRef<object>[] = [];
		// The runs stay held: a run that keeps its owner's sinks pins every one of them, not just a
		// stale-slot survivor, so a collected sink was dropped rather than collected with its run.
		for (let i = 0; i < 8; i++) {
			const settled = await settledRunHoldingSinks(way);
			runs.push(settled.run);
			updateSinks.push(settled.onUpdate);
			artifactSinks.push(settled.onArtifactsRetained);
		}
		expect(await liveAfterGc(updateSinks)).toBeLessThanOrEqual(1);
		expect(await liveAfterGc(artifactSinks)).toBeLessThanOrEqual(1);
		expect(runs).toHaveLength(8);
	});
}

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
		// Read in the same continuation as the owner's own await of `result`, before anything else runs.
		let outcome = "returned";
		try {
			await run.result;
		} catch {
			outcome = "rejected";
		}
		body.onUpdate(progress);
		expect(seen).toHaveLength(1);
		expect(outcome).toBe(ending === "returns" ? "returned" : "rejected");
	});
}

it("replays only the update it sent while it ran to an owner that adopts it once settled", async () => {
	const late = { content: [{ type: "text", text: "late" }] } as AgentToolResult<TaskToolDetails>;
	const seen: AgentToolResult<TaskToolDetails>[] = [];
	const running = Promise.withResolvers<SpawnRunBody>();
	const run = new SpawnRun(
		permit,
		async body => {
			body.onUpdate(progress);
			running.resolve(body);
			return done;
		},
		{ detached: false },
	);
	const body = await running.promise;
	expect(await run.result).toBe(done);
	body.onUpdate(late);
	run.attach({
		onUpdate: update => {
			seen.push(update);
		},
	});
	body.onUpdate(late);
	expect(seen).toEqual([progress]);
});

it("sends no progress update after it settles to an owner whose replay threw", async () => {
	const seen: AgentToolResult<TaskToolDetails>[] = [];
	const running = Promise.withResolvers<SpawnRunBody>();
	const release = Promise.withResolvers<void>();
	const run = new SpawnRun(
		permit,
		async body => {
			body.onUpdate(progress);
			running.resolve(body);
			await release.promise;
			return done;
		},
		{ detached: false },
	);
	const body = await running.promise;
	expect(() =>
		run.attach({
			onUpdate: update => {
				seen.push(update);
				if (seen.length === 1) throw new Error("the replay failed");
			},
		}),
	).toThrow("the replay failed");
	release.resolve();
	expect(await run.result).toBe(done);
	body.onUpdate(progress);
	expect(seen).toHaveLength(1);
});

it("releases at once an artifact it retains after it settled, and gives the owner none", async () => {
	let released = 0;
	let handedOver = 0;
	const running = Promise.withResolvers<SpawnRunBody>();
	const run = new SpawnRun(
		permit,
		async body => {
			running.resolve(body);
			return done;
		},
		{ detached: false },
	);
	run.attach({
		onArtifactsRetained: () => {
			handedOver += 1;
		},
	});
	const body = await running.promise;
	expect(await run.result).toBe(done);
	body.onArtifactsRetained(async () => {
		released += 1;
	});
	expect(released).toBe(1);
	expect(handedOver).toBe(0);
});
