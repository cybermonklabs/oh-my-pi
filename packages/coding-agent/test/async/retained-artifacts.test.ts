/**
 * A job's retained artifacts are bound to its row when it registers: its work deposits each cleanup in the row's own
 * slot, and the manager that holds the row releases the slot once. No step looks the row up by id.
 */
import { describe, expect, test } from "bun:test";
import { AsyncJobManager } from "@oh-my-pi/pi-coding-agent/async/job-manager";
import { RetainedArtifactsSlot } from "@oh-my-pi/pi-coding-agent/async/retained-artifacts";

describe("a job's retained-artifacts slot", () => {
	test("removes each deposit once, though one removal fails, and a deposit after the release at once", async () => {
		const slot = new RetainedArtifactsSlot();
		const removed: string[] = [];
		let notices = 0;
		slot.watchHeld(() => {
			notices++;
			throw new Error("notice failed");
		});
		expect(slot.held).toBe(false);
		slot.deposit(async () => {
			removed.push("first");
			throw new Error("first removal failed");
		});
		slot.deposit(async () => {
			removed.push("second");
		});
		expect(slot.held).toBe(true);
		expect(notices).toBe(1);
		await expect(slot.release()).rejects.toThrow("first removal failed");
		expect(removed).toEqual(["first", "second"]);
		expect(slot.held).toBe(false);
		slot.deposit(async () => {
			removed.push("late");
		});
		await Bun.sleep(0);
		expect(removed).toEqual(["first", "second", "late"]);
		expect(slot.held).toBe(false);
		await slot.release();
		expect(removed).toHaveLength(3);
	});
});

describe("a manager's release of a row's retained artifacts", () => {
	test("removes what the row's slot holds once, when the manager lets the row go", async () => {
		const manager = new AsyncJobManager({ onJobComplete: async () => {} });
		const slot = new RetainedArtifactsSlot();
		let removed = 0;
		const id = manager.register("task", "keeper", async () => "done", { retainedArtifacts: slot });
		slot.deposit(async () => {
			removed++;
		});
		await manager.getJob(id)!.promise;
		expect(manager.getJob(id)!.retainedArtifacts).toBe(slot);
		expect(removed).toBe(0);
		await manager.dispose({ timeoutMs: 1_000 });
		for (let tries = 0; removed === 0 && tries < 200; tries++) await Bun.sleep(10);
		expect(removed).toBe(1);
	});

	test("releases at once a row whose work holds nothing yet, so a later deposit goes as it arrives", async () => {
		const manager = new AsyncJobManager({ onJobComplete: async () => {} });
		const slot = new RetainedArtifactsSlot();
		const id = manager.register("task", "late keeper", async () => "done", { retainedArtifacts: slot });
		await manager.getJob(id)!.promise;
		await manager.dispose({ timeoutMs: 1_000 });
		let removed = 0;
		// The work kept a directory only after the row was gone: nothing holds it any more, so it goes now.
		slot.deposit(async () => {
			removed++;
		});
		await Bun.sleep(0);
		expect(removed).toBe(1);
		expect(slot.held).toBe(false);
	});
});
