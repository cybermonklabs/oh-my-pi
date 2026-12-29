import { describe, expect, it } from "bun:test";
import * as fs from "node:fs/promises";
import * as path from "node:path";
import { ArtifactManager, SPILL_ID_CEILING, spillIdSource } from "@oh-my-pi/pi-coding-agent/session/artifacts";
import { TempDir } from "@oh-my-pi/pi-utils";

describe("spill id source", () => {
	it("starts at the clock in microseconds plus a random part drawn once, and only grows", () => {
		let clock = 1_798_414_502_811;
		const next = spillIdSource(
			() => clock,
			() => 0.4567,
		);
		expect(next()).toBe(1_798_414_502_811_456);
		// The clock stalls: one higher each time.
		expect(next()).toBe(1_798_414_502_811_457);
		expect(next()).toBe(1_798_414_502_811_458);
		// The clock moves on: the id follows it, with the same random part.
		clock += 5;
		expect(next()).toBe(1_798_414_502_816_456);
		// The clock goes back: the id still grows.
		clock -= 1_000;
		expect(next()).toBe(1_798_414_502_816_457);
	});

	it("gives a floor ahead of its run an id at or above it, off the run, and the run passes over that id", () => {
		let clock = 1_000;
		const next = spillIdSource(
			() => clock,
			() => 0,
		);
		expect(next(1_000_002)).toBe(1_000_002);
		expect(next(1_000_002)).toBe(1_000_003);
		// Other callers' ids stay with the clock.
		expect(next()).toBe(1_000_000);
		expect(next(7)).toBe(1_000_001);
		// The run reaches the ids given off it and passes over them.
		expect(next()).toBe(1_000_004);
		clock = 1_001;
		expect(next()).toBe(1_001_000);
	});

	it("refuses an id at or above the ceiling and gives the ids below it once", () => {
		const next = spillIdSource(
			() => 1_000,
			() => 0,
		);
		const refusal = `No spill id below ${SPILL_ID_CEILING} is left`;
		for (let i = 0; i < 3; i++) expect(() => next(SPILL_ID_CEILING)).toThrow(refusal);
		expect(next(SPILL_ID_CEILING - 1)).toBe(SPILL_ID_CEILING - 1);
		expect(() => next(SPILL_ID_CEILING - 1)).toThrow(refusal);
		expect(next()).toBe(1_000_000);
	});

	it("keeps the ids given off its run when it refuses a run id at the ceiling", () => {
		let clock = 1_000;
		const next = spillIdSource(
			() => clock,
			() => 0,
		);
		expect(next(1_000_002)).toBe(1_000_002);
		// The clock jumps to the ceiling and back.
		clock = Math.ceil(SPILL_ID_CEILING / 1000);
		expect(() => next()).toThrow(`No spill id below ${SPILL_ID_CEILING} is left`);
		clock = 1_000;
		expect([next(), next(), next()]).toEqual([1_000_000, 1_000_001, 1_000_003]);
	});

	it("stays a safe integer for clocks up to the year 2255", () => {
		const next = spillIdSource(
			() => Date.UTC(2255, 0, 1),
			() => 0.999,
		);
		expect(Number.isSafeInteger(next())).toBe(true);
	});

	it("passes over an id whose file appeared after the first spill for the next one", async () => {
		using tempDir = TempDir.createSync("@omp-spill-id-source-");
		const root = path.join(tempDir.path(), "local");
		const manager = new ArtifactManager(
			root,
			null,
			undefined,
			spillIdSource(
				() => 1_798_414_502_811,
				() => 0.456,
			),
		);
		expect(await manager.save("first")).toBe("1798414502811456");
		await Bun.write(path.join(root, "1798414502811457.log"), "a file the agent wrote");
		expect(await manager.save("second")).toBe("1798414502811458");
		expect(await Bun.file(path.join(root, "1798414502811457.log")).text()).toBe("a file the agent wrote");
	});

	it("starts above every spill id its folder holds at the first spill", async () => {
		using tempDir = TempDir.createSync("@omp-spill-id-source-");
		const root = path.join(tempDir.path(), "local");
		await fs.mkdir(root, { recursive: true });
		await Bun.write(path.join(root, "1798414502811458.log"), "a later spill");
		await Bun.write(path.join(root, "7.log"), "an older omp's spill");
		// A name too close to 2^53 would leave no safe ids after it, so it sets no floor.
		await Bun.write(path.join(root, `${Number.MAX_SAFE_INTEGER - 1}.log`), "a file the agent wrote");
		const manager = new ArtifactManager(
			root,
			null,
			undefined,
			spillIdSource(
				() => 1_798_414_502_811,
				() => 0.456,
			),
		);
		expect(await manager.save("output")).toBe("1798414502811459");
	});

	it("keeps a folder's floor to its own session: another session's ids stay with the clock", async () => {
		using tempDir = TempDir.createSync("@omp-spill-id-source-");
		let clock = 1_798_414_502_811;
		const source = spillIdSource(
			() => clock,
			() => 0.456,
		);
		// An unrelated session's folder holds a spill named ten minutes ahead of the clock.
		const ahead = 1_798_414_502_811_456 + 600_000_000;
		const unrelatedRoot = path.join(tempDir.path(), "unrelated", "local");
		await fs.mkdir(unrelatedRoot, { recursive: true });
		await Bun.write(path.join(unrelatedRoot, `${ahead}.log`), "a spill written under a clock ahead");
		const unrelated = new ArtifactManager(unrelatedRoot, null, undefined, source);
		expect(await unrelated.save("unrelated output")).toBe(String(ahead + 1));

		const root = path.join(tempDir.path(), "session", "local");
		const session = new ArtifactManager(root, null, undefined, source);
		expect(await session.save("output")).toBe("1798414502811456");
		// Ten minutes on, the run reaches the id given off it and passes over it: no id repeats in the process.
		clock += 600_000;
		const later = new ArtifactManager(path.join(tempDir.path(), "later", "local"), null, undefined, source);
		expect(await later.save("later output")).toBe(String(ahead));
		expect(await later.save("more output")).toBe(String(ahead + 2));
	});

	it("fails a spill rather than give an id at or above the ceiling", async () => {
		using tempDir = TempDir.createSync("@omp-spill-id-source-");
		const root = path.join(tempDir.path(), "local");
		await fs.mkdir(root, { recursive: true });
		await Bun.write(path.join(root, `${SPILL_ID_CEILING - 1}.log`), "a file named at the last id");
		const manager = new ArtifactManager(
			root,
			null,
			undefined,
			spillIdSource(
				() => 1_798_414_502_811,
				() => 0.456,
			),
		);
		await expect(manager.save("output")).rejects.toThrow(`No spill id below ${SPILL_ID_CEILING}`);
	});

	it("gives a second source in the same millisecond no id of a spill gone from the folder below one it keeps", async () => {
		using tempDir = TempDir.createSync("@omp-spill-id-source-");
		const root = path.join(tempDir.path(), "local");
		const clock = () => 1_798_414_502_811;
		const first = new ArtifactManager(
			root,
			null,
			undefined,
			spillIdSource(clock, () => 0.456),
		);
		const ids = [await first.save("a"), await first.save("b"), await first.save("c")];
		expect(ids).toEqual(["1798414502811456", "1798414502811457", "1798414502811458"]);
		// The session goes on without the middle spill's file; its transcript still links to it.
		await fs.rm(path.join(root, "1798414502811457.log"));
		const second = new ArtifactManager(
			root,
			null,
			undefined,
			spillIdSource(clock, () => 0.457),
		);
		const id = await second.save("unrelated output");
		expect(ids).not.toContain(id);
		expect(await second.getPath("1798414502811457")).toBeNull();
	});
});
