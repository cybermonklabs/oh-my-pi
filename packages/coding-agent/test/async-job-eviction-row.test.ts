/**
 * A settled row's eviction must leave the row collectable. The eviction timer hands callbacks to array searches; a
 * callback that closes over the row puts the row in the timer callback's scope, and any pointer to that scope that
 * outlives the call (a pending reaction, a stale stack slot the collector still scans) then keeps the evicted row.
 * A task row's widget inputs reach its batch's subagent runs and their tool-output taps, so one such row kept a
 * finished batch of 20 subagents (about 8 MB of JS heap) for seconds after its rows were gone.
 *
 * Each case keeps every callback given to an array search while the eviction runs, standing in for such a pointer,
 * and then asks whether the evicted row can still be collected.
 */
import { afterEach, describe, expect, test } from "bun:test";
import { scheduler } from "node:timers/promises";
import { AsyncJobManager } from "../src/async/job-manager";

const OWNER = "Main";
const ARRAY_SEARCHES = ["find", "findIndex", "findLast", "findLastIndex", "some", "every", "filter", "forEach", "map"];

const managers: AsyncJobManager[] = [];

afterEach(async () => {
	for (const manager of managers.splice(0)) await manager.dispose({ timeoutMs: 200 });
});

async function waitForCondition(predicate: () => boolean, timeoutMs = 3_000): Promise<void> {
	const deadline = Date.now() + timeoutMs;
	while (!predicate()) {
		if (Date.now() >= deadline) throw new Error("Timed out waiting for condition");
		await scheduler.yield();
	}
}

/** Runs `run` while every callback given to an array search is pushed to `kept`; the searches are restored after. */
async function keepingSearchCallbacks(kept: unknown[], run: () => Promise<void>): Promise<void> {
	const originals = new Map<string, unknown>();
	for (const name of ARRAY_SEARCHES) {
		const original = Reflect.get(Array.prototype, name) as (this: unknown[], ...args: unknown[]) => unknown;
		originals.set(name, original);
		Object.defineProperty(Array.prototype, name, {
			configurable: true,
			writable: true,
			value(this: unknown[], callback: unknown, ...rest: unknown[]) {
				kept.push(callback);
				return original.call(this, callback, ...rest);
			},
		});
	}
	try {
		await run();
	} finally {
		for (const [name, original] of originals) {
			Object.defineProperty(Array.prototype, name, { configurable: true, writable: true, value: original });
		}
	}
}

/** A weak reference to the row under `id`, made here so that no frame of the caller holds the row. */
function rowRef(manager: AsyncJobManager, id: string): WeakRef<object> {
	const row = manager.getJob(id);
	if (!row) throw new Error(`no row ${id}`);
	return new WeakRef(row);
}

/** Whether `ref`'s target is collected within a few full collections, each in its own turn (a deref keeps it to then). */
async function collected(ref: WeakRef<object>): Promise<boolean> {
	for (let round = 0; round < 20; round++) {
		await scheduler.yield();
		Bun.gc(true);
		if (ref.deref() === undefined) return true;
	}
	return false;
}

/** A settled row with no delivery sink: its result is dead-lettered and the row goes at the retention timer. */
async function settledRow(manager: AsyncJobManager, label: string): Promise<string> {
	const id = manager.register("bash", label, async () => "done", { ownerId: OWNER });
	await waitForCondition(() => manager.getJob(id)?.status === "completed");
	return id;
}

describe("async job eviction", () => {
	test("leaves the evicted row collectable while everything the eviction handed to a search is kept", async () => {
		// Fails when the eviction timer's search closes over the row it evicts (`find(delivery => ... row)`).
		const manager = new AsyncJobManager({ retentionMs: 20 });
		managers.push(manager);
		const id = await settledRow(manager, "evicted");
		const ref = rowRef(manager, id);
		const kept: unknown[] = [];
		await keepingSearchCallbacks(kept, () => waitForCondition(() => manager.getJob(id) === undefined));

		expect(manager.getJob(id)).toBeUndefined();
		expect(await collected(ref)).toBe(true);
	});

	test("control: a kept callback that closes over an evicted row keeps it", async () => {
		// The check above can fail: here a callback over the row is kept on purpose, as the timer's search kept one.
		const manager = new AsyncJobManager({ retentionMs: 20 });
		managers.push(manager);
		const id = await settledRow(manager, "held");
		const ref = rowRef(manager, id);
		const kept: unknown[] = [];
		const hold = (row: object | undefined): void => {
			kept.push(() => row);
		};
		hold(manager.getJob(id));
		await waitForCondition(() => manager.getJob(id) === undefined);

		expect(manager.getJob(id)).toBeUndefined();
		expect(await collected(ref)).toBe(false);
		expect(kept).toHaveLength(1);
	});
});
