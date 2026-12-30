import { Database } from "bun:sqlite";
import { afterEach, describe, expect, it, vi } from "bun:test";
import { readModelCache, writeModelCache, writeModelCacheAsync } from "@oh-my-pi/pi-catalog/model-cache";
import { getBundledModel } from "@oh-my-pi/pi-catalog/models";
import { TempDir } from "@oh-my-pi/pi-utils";

const model = getBundledModel("anthropic", "claude-sonnet-4-5")!;

// A provider registration that an extension removed or replaced, or a gateway that moved, no longer owns the row its
// refresh would store, whatever that refresh's write was waiting for when the owner changed.
describe("a model cache write whose owner changes before it lands", () => {
	afterEach(() => {
		vi.restoreAllMocks();
	});

	const storedIds = (provider: string, db: string) =>
		readModelCache(provider, 60_000, Date.now, db)?.models.map(row => row.id);

	it("stores nothing when the owner changes while the write gives way to other work", async () => {
		await using dir = await TempDir.create("@model-cache-owner-");
		const db = dir.join("models.db");
		let now = 0;
		vi.spyOn(performance, "now").mockImplementation(() => (now += 11));
		let owns = true;
		const write = (provider: string, shouldWrite: () => boolean) =>
			writeModelCacheAsync(provider, Date.now(), [model], true, "", db, [], undefined, undefined, shouldWrite);

		const writing = write("guarded", () => owns);
		// The advancing clock ends a slice before the row is stored; the owner changes while the write is suspended.
		owns = false;
		expect(await writing).toEqual({ outcome: "aborted" });
		expect(storedIds("guarded", db)).toBeUndefined();

		expect((await write("control", () => true)).outcome).toBe("written");
		expect(storedIds("control", db)).toEqual([model.id]);
	});

	it("stores nothing when the owner changes while the write waits for another connection's lock", async () => {
		await using dir = await TempDir.create("@model-cache-owner-");
		const db = dir.join("models.db");
		// Creates the tables the held transaction locks.
		writeModelCache("seed", Date.now(), [model], true, "", db);
		using holder = new Database(db);
		holder.run("BEGIN IMMEDIATE");
		let owns = true;
		let asked = 0;
		const write = (provider: string, shouldWrite: () => boolean) =>
			writeModelCacheAsync(provider, Date.now(), [model], true, "", db, [], undefined, undefined, shouldWrite);

		const guarded = write("guarded", () => {
			asked++;
			return owns;
		});
		const control = write("control", () => true);
		// Asked once and still the owner, the write joins the queue in the same step and waits for the lock.
		for (let tries = 0; asked === 0 && tries < 200; tries++) await Bun.sleep(5);
		owns = false;
		holder.run("ROLLBACK");

		expect(await guarded).toEqual({ outcome: "aborted" });
		expect((await control).outcome).toBe("written");
		expect(storedIds("guarded", db)).toBeUndefined();
		expect(storedIds("control", db)).toEqual([model.id]);
	});
});
