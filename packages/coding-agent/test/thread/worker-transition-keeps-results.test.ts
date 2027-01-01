/**
 * A subagent worker's transitions keep the completed background results still queued for their turn where they belong,
 * and ask main about them by awaited calls. A queued result goes into a transcript only once main has answered its
 * claim, so `/new` and `/clear` claim the ones no take has claimed before they keep them in the conversation they
 * leave, and a rewind's move claims them before it sorts them; a result the move carries keeps main's answer. A switch,
 * and the notice of a result that missed its conversation, read this session's artifacts directory from main by an
 * awaited call where it is main's.
 * Each row holds main inside the call the transition makes, or answers it late.
 */
import { afterEach, expect, it } from "bun:test";
import * as fs from "node:fs";
import type { LocalProtocolOptions } from "../../src/internal-urls/local-root";
import { TempDir } from "@oh-my-pi/pi-utils";
import { waitFor } from "../helpers/t-coding-agen-34";
import {
	FUNCTION_CALL,
	HOLD_MS,
	measured,
	ownedJob,
	queuedCount,
	ROW_TIMEOUT_MS,
	useOffMainWorker,
	WAITED_MS,
} from "../helpers/worker-off-main";

const { start } = useOffMainWorker();

/** How long a dispose waits for main's answer about the results it keeps (`RESULT_DELAY_BOUND_MS`, agent-session.ts). */
const DISPOSE_BOUND_MS = 10_000;

const temps: TempDir[] = [];

afterEach(() => {
	for (const temp of temps.splice(0)) temp.removeSync();
});

function tempDir(): string {
	const temp = TempDir.createSync("worker-transition-");
	temps.push(temp);
	return temp.path();
}

/** How many times `text` is in the session file `file`. */
function copies(file: string, text: string): number {
	if (!fs.existsSync(file)) return 0;
	return fs.readFileSync(file, "utf8").split(text).length - 1;
}

it(
	"control: a `/clear` with no result queued asks main about nothing",
	async () => {
		const { probe, gate } = await start();
		const before = gate.count("claimQueuedDeliveries");
		expect(await probe("clear")).toBe(true);
		expect(gate.count("claimQueuedDeliveries")).toBe(before);
	},
	ROW_TIMEOUT_MS,
);

it(
	"keeps in the session a `/new` leaves a queued result no take claimed, reading main without holding the worker",
	async () => {
		const marker = "KEPT-AT-NEW";
		const { manager, probe, gate } = await start({ sessionDir: tempDir() });
		// A turn first: the session is saved to its file, and the result has a conversation to stay in.
		await probe("prompt", "hello");
		const job = ownedJob(manager, "result");
		job.finish(marker);
		await waitFor(async () => (await queuedCount(probe, "async-result", job.id)) === 1);
		const left = await probe("sessionFile");
		if (typeof left !== "string") throw new Error("the worker session has no file");
		const before = gate.count("claimQueuedDeliveries");
		gate.hold("claimQueuedDeliveries");
		// The count of this agent's running jobs `/new` reads: awaited it is `getAllJobs`, blocking `getRunningJobs`.
		gate.hold("getAllJobs");
		gate.hold("getRunningJobs");
		const started = await measured(probe, () => probe("newSession"));
		expect(started.value).toBe(true);
		expect(gate.count("claimQueuedDeliveries")).toBe(before + 1);
		await waitFor(() => copies(left, marker) === 1);
		expect(await probe("sessionFile")).not.toBe(left);
		expect(started.longestGapMs).toBeLessThan(WAITED_MS);
	},
	ROW_TIMEOUT_MS,
);

it(
	"keeps before the reset boundary of a `/clear` a queued result, once main answers its claim late",
	async () => {
		const marker = "KEPT-AT-CLEAR";
		const { manager, probe, gate } = await start();
		const job = ownedJob(manager, "result");
		job.finish(marker);
		await waitFor(async () => (await queuedCount(probe, "async-result", job.id)) === 1);
		const before = gate.count("claimQueuedDeliveries");
		// Main answers the claim after the clear's other calls, its loop free: only a clear that waits keeps it.
		gate.deferNext("claimQueuedDeliveries", HOLD_MS);
		expect(await probe("clear")).toBe(true);
		expect(gate.count("claimQueuedDeliveries")).toBe(before + 1);
		await waitFor(async () => (await probe("entriesWith", marker)) === 1);
		expect(manager.isJobResultConsumed(job.id)).toBe(true);
	},
	ROW_TIMEOUT_MS,
);

it(
	"gives a result a rewind's move carries its turn after the move, with main's one answer to its claim",
	async () => {
		const marker = "CARRIED-BY-MOVE";
		const call = "call-launch";
		const { manager, probe, gate } = await start();
		const second = await probe("seedLaunch", call);
		const job = ownedJob(manager, "result", { toolCallId: call });
		job.finish(marker);
		await waitFor(async () => (await queuedCount(probe, "async-result", job.id)) === 1);
		const before = gate.count("claimQueuedDeliveries");
		// The branch the move leads to holds the launch: the result goes with the move and gets its turn there.
		expect(await probe("rewindTo", second)).toBe(true);
		expect(gate.count("claimQueuedDeliveries")).toBe(before + 1);
		await probe("prompt", "go on");
		expect(await probe("deliveredResults")).toEqual([expect.stringContaining(marker)]);
		// Main gave it at the move's claim; a second claim would find it taken and drop it.
		expect(gate.count("claimQueuedDeliveries")).toBe(before + 1);
	},
	ROW_TIMEOUT_MS,
);

it(
	"reads the artifacts directory of the session a switch leaves from main by an awaited call",
	async () => {
		const { probe, gate } = await start({ sessionDir: tempDir() });
		await probe("prompt", "first session");
		const first = await probe("sessionFile");
		if (typeof first !== "string") throw new Error("the worker session has no file");
		expect(await probe("newSession")).toBe(true);
		await probe("prompt", "second session");
		const artifactsDir = tempDir();
		const options: LocalProtocolOptions = { getArtifactsDir: () => artifactsDir, getSessionId: () => "main" };
		expect(await probe("adoptMainArtifacts", options)).toBe(true);
		const reads = gate.count(FUNCTION_CALL);
		gate.hold(FUNCTION_CALL);
		const switched = await measured(probe, () => probe("switchTo", first));
		expect(switched.value).toBe(true);
		expect(gate.count(FUNCTION_CALL)).toBe(reads + 1);
		expect(await probe("sessionFile")).toBe(first);
		expect(switched.longestGapMs).toBeLessThan(WAITED_MS);
	},
	ROW_TIMEOUT_MS,
);

it(
	"tells of a result that missed its conversation reading this session's artifacts directory from main by an awaited call",
	async () => {
		const { manager, probe, gate } = await start();
		const artifactsDir = tempDir();
		// Main's `local://` options, as the artifact manager a subagent adopts from its parent reads them.
		const options: LocalProtocolOptions = { getArtifactsDir: () => artifactsDir, getSessionId: () => "main" };
		expect(await probe("adoptMainArtifacts", options)).toBe(true);
		const job = ownedJob(manager, "result");
		job.finish("missed its conversation");
		await waitFor(async () => (await queuedCount(probe, "async-result", job.id)) === 1);
		// Main answers the dispose's claim after the dispose stopped waiting for it and detached: the result then goes
		// to no transcript, and the user is told of it.
		gate.deferNext("claimQueuedDeliveries", DISPOSE_BOUND_MS + 500);
		const reads = gate.count(FUNCTION_CALL);
		gate.hold(FUNCTION_CALL);
		const told = await measured(probe, async () => {
			expect(await probe("disposeKeeping")).toEqual([]);
			await waitFor(() => gate.count(FUNCTION_CALL) > reads, HOLD_MS * 2);
			// Past main's hold of that read: a worker that waited for it has stopped its ticks as long.
			await Bun.sleep(HOLD_MS + 200);
		});
		expect(gate.count(FUNCTION_CALL)).toBe(reads + 1);
		expect(told.longestGapMs).toBeLessThan(WAITED_MS);
	},
	DISPOSE_BOUND_MS + ROW_TIMEOUT_MS,
);
