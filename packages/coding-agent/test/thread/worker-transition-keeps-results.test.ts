/**
 * A subagent worker's transitions keep the completed background results still queued for their turn where they belong,
 * and ask main about them by awaited calls. A queued result goes into a transcript only once main has answered its
 * claim, so `/new` and `/clear` claim the ones no take has claimed before they keep them in the conversation they
 * leave, and a rewind's move claims them before it sorts them; a result the move carries keeps main's answer. A switch
 * and the notice of a result that missed its conversation read this session's artifacts directory, which can be main's:
 * the adoption reads it once by an awaited call and main's manager keeps that answer, so neither sends main a blocking
 * call. Each row holds main inside the call the transition makes, or answers it late.
 */
import { afterEach, expect, it } from "bun:test";
import * as fs from "node:fs";
import type { LocalProtocolOptions } from "../../src/internal-urls/local-root";
import { TempDir } from "@oh-my-pi/pi-utils";
import { waitFor } from "../helpers/t-coding-agen-34";
import {
	deliveriesSettled,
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
		expect(await probe("keepRealResultReceipts")).toBe(true);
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
		expect(await probe("keepRealResultReceipts")).toBe(true);
		const job = ownedJob(manager, "result");
		job.finish(marker);
		await waitFor(async () => (await queuedCount(probe, "async-result", job.id)) === 1);
		const before = gate.count("claimQueuedDeliveries");
		// Main answers the claim after the clear's other calls, its loop free: only a clear that waits keeps it.
		gate.deferNext("claimQueuedDeliveries", HOLD_MS);
		expect(await probe("clear")).toBe(true);
		expect(gate.count("claimQueuedDeliveries")).toBe(before + 1);
		await waitFor(async () => (await probe("entriesWith", marker)) === 1);
		// The kept entry's receipt commits once storage takes it, after the entry is in the session.
		await deliveriesSettled(manager, [job.id]);
		// The clear evicts its agent's finished rows from main; the evicted record keeps whether main delivered it.
		const evicted = manager.getEvictedJob(job.id);
		expect(evicted ? evicted.delivered : manager.isJobResultConsumed(job.id)).toBe(true);
	},
	ROW_TIMEOUT_MS,
);

it(
	"gives a result a rewind's move carries its turn after the move, with main's one answer to its claim",
	async () => {
		const marker = "CARRIED-BY-MOVE";
		const call = "call-launch";
		const { manager, probe, gate } = await start();
		expect(await probe("keepRealResultReceipts")).toBe(true);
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
	"switches sessions with no blocking call to main from the adoption of main's artifact manager through the switch",
	async () => {
		const { probe, gate } = await start({ sessionDir: tempDir() });
		await probe("prompt", "first session");
		const first = await probe("sessionFile");
		if (typeof first !== "string") throw new Error("the worker session has no file");
		expect(await probe("newSession")).toBe(true);
		await probe("prompt", "second session");
		const artifactsDir = tempDir();
		const options: LocalProtocolOptions = { getArtifactsDir: () => artifactsDir, getSessionId: () => "main" };
		const blocking = gate.blocking.length;
		const reads = gate.count(FUNCTION_CALL);
		// Main is held in the adoption's read of the directory; the switch's leave reads the answer main's manager kept.
		gate.hold(FUNCTION_CALL);
		const adopted = await measured(probe, () => probe("adoptMainArtifacts", options));
		expect(adopted.value).toBe(true);
		expect(gate.count(FUNCTION_CALL)).toBe(reads + 1);
		const switched = await measured(probe, () => probe("switchTo", first));
		expect(switched.value).toBe(true);
		expect(await probe("sessionFile")).toBe(first);
		expect(gate.blocking.slice(blocking)).toEqual([]);
		expect(Math.max(adopted.longestGapMs, switched.longestGapMs)).toBeLessThan(WAITED_MS);
	},
	ROW_TIMEOUT_MS,
);

it(
	"tells of a result that missed its conversation with no blocking call to main from the adoption through the notice",
	async () => {
		const marker = "MISSED-ITS-CONVERSATION";
		const { manager, probe, gate } = await start({ sessionDir: tempDir() });
		expect(await probe("keepRealResultReceipts")).toBe(true);
		await probe("prompt", "first session");
		const first = await probe("sessionFile");
		if (typeof first !== "string") throw new Error("the worker session has no file");
		expect(await probe("newSession")).toBe(true);
		await probe("prompt", "second session");
		expect(await probe("watchNotices")).toBe(true);
		const artifactsDir = tempDir();
		const options: LocalProtocolOptions = { getArtifactsDir: () => artifactsDir, getSessionId: () => "main" };
		const blocking = gate.blocking.length;
		gate.hold(FUNCTION_CALL);
		const adopted = await measured(probe, () => probe("adoptMainArtifacts", options));
		expect(adopted.value).toBe(true);
		// The job ends once the switch has loaded the file it goes to, after it kept the results queued then: the
		// switch claims this one from main and tells of it instead, reading where the session left keeps its files.
		expect(await probe("pauseAfterLoad")).toBe(true);
		const switching = measured(probe, () => probe("switchTo", first));
		expect(await probe("loadReached")).toBe(true);
		const job = ownedJob(manager, "result");
		job.finish(marker);
		await waitFor(async () => (await queuedCount(probe, "async-result", job.id)) === 1);
		expect(await probe("resumeLoad")).toBe(true);
		const switched = await switching;
		expect(switched.value).toBe(true);
		expect(await probe("notices")).toEqual([
			expect.stringContaining(`${job.id} finished, but its result did not reach the conversation it belongs to.`),
		]);
		await deliveriesSettled(manager, [job.id]);
		// In no transcript, and main does not count it delivered: a `wait` or a snapshot can still hand it over.
		expect(await probe("entriesWith", marker)).toBe(0);
		const evicted = manager.getEvictedJob(job.id);
		expect(evicted ? evicted.delivered : manager.isJobResultConsumed(job.id)).toBe(false);
		expect(gate.blocking.slice(blocking)).toEqual([]);
		expect(Math.max(adopted.longestGapMs, switched.longestGapMs)).toBeLessThan(WAITED_MS);
	},
	ROW_TIMEOUT_MS,
);
