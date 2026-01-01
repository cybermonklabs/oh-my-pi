/**
 * A worker's `proc://<id>/kill` cancels only the job it selected. The worker reads the row on main and then sends the
 * cancel; main holds that cancel frame until the selected job settled, its row was evicted and a later job took the
 * same id. The cancel names the selected registration, so main, which checks it in the step that cancels, leaves the
 * later job running and the kill does not report a cancel. The steady case, with no later job, cancels the selected
 * one.
 */
import { expect, test } from "bun:test";
import { withTimeout } from "@oh-my-pi/pi-utils";
import type { RpcFrame } from "../../src/thread/rpc";
import { ResultFrames, RuntimeWorkers } from "../helpers/runtime-service-workers";

/** Holds the worker's first `cancel` call on main's manager until the test lets it through. */
class HeldCancel extends ResultFrames {
	readonly arrived = Promise.withResolvers<() => void>();
	#held = false;

	override inbound(frame: RpcFrame, deliver: () => void): void {
		if (!this.#held && frame.t === "sync" && frame.m === "\u0000obj" && frame.a[1] === "cancel") {
			this.#held = true;
			this.arrived.resolve(deliver);
			return;
		}
		super.inbound(frame, deliver);
	}
}

test.each(["steady", "replacement"] as const)(
	"a worker's kill cancels only the job it selected (%s)",
	async mode => {
		const workers = new RuntimeWorkers();
		const manager = workers.newManager();
		const held = new HeldCancel();
		const ownerId = "Worker";
		const id = "same-id";
		const first = Promise.withResolvers<string>();
		const later = Promise.withResolvers<string>();
		let release: (() => void) | undefined;
		let laterSignal: AbortSignal | undefined;
		try {
			const call = await workers.start({ frames: held });
			expect(manager.register("bash", "selected", () => first.promise, { id, ownerId })).toBe(id);
			const selected = manager.getJob(id)!;
			expect(selected.status).toBe("running");
			const killing = call("procKill", manager, ownerId, id);
			void killing.catch(() => undefined);
			release = await withTimeout(held.arrived.promise, 5_000, "the worker never sent its cancel");
			if (mode === "replacement") {
				first.resolve("the selected job completed on main");
				await selected.promise;
				expect(manager.evictCompletedJobs({ ownerId })).toBe(1);
				expect(manager.getJob(id)).toBeUndefined();
				expect(
					manager.register(
						"bash",
						"later",
						context => {
							laterSignal = context.signal;
							return later.promise;
						},
						{ id, ownerId },
					),
				).toBe(id);
				expect(manager.getJob(id)?.registration).not.toBe(selected.registration);
			}
			release();
			release = undefined;
			const answer = await withTimeout(killing, 5_000, "the worker never returned from the kill");
			expect({
				status: manager.getJob(id)?.status,
				laterAborted: laterSignal?.aborted,
				reportedCancelled: JSON.stringify(answer).includes("Cancelled background job"),
			}).toEqual(
				mode === "steady"
					? { status: "cancelled", laterAborted: undefined, reportedCancelled: true }
					: { status: "running", laterAborted: false, reportedCancelled: false },
			);
		} finally {
			release?.();
			first.resolve("cleanup");
			later.resolve("cleanup");
			await workers.stop();
		}
	},
	40_000,
);
