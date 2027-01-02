import { describe, expect, it } from "bun:test";
import * as fs from "node:fs/promises";
import * as path from "node:path";
import { ArtifactManager } from "@oh-my-pi/pi-coding-agent/session/artifacts";
import { ARTIFACT_ID_TIME_RANGE, newArtifactId, spillFileName, TempDir } from "@oh-my-pi/pi-utils";

const WHEN = Date.UTC(2026, 11, 25);

function idAt(now: number, byte: number): string {
	return newArtifactId({ now, random: bytes => bytes.fill(byte) });
}

describe("spill id source", () => {
	it("preserves earlier spill contents after a clock stall and a clock rollback", async () => {
		using tempDir = TempDir.createSync("@omp-spill-id-source-");
		const clock = [WHEN, WHEN, WHEN - 1];
		let byte = 0;
		const manager = new ArtifactManager(tempDir.join("local"), null, undefined, () => idAt(clock.shift()!, byte++));
		const first = await manager.save("first");
		const second = await manager.save("second");
		const third = await manager.save("third");
		expect(new Set([first, second, third]).size).toBe(3);
		expect(await Bun.file((await manager.getPath(first))!).text()).toBe("first");
		expect(await Bun.file((await manager.getPath(second))!).text()).toBe("second");
		expect(await Bun.file((await manager.getPath(third))!).text()).toBe("third");
	});

	it("refuses an out-of-range clock and resumes allocation when the clock is corrected", async () => {
		using tempDir = TempDir.createSync("@omp-spill-id-source-");
		const [start, end] = ARTIFACT_ID_TIME_RANGE;
		const clock = [start, end, end - 1];
		const root = tempDir.join("local");
		const manager = new ArtifactManager(root, null, undefined, () => idAt(clock.shift()!, 0));
		const first = await manager.save("first");
		await expect(manager.save("refused")).rejects.toThrow("clock must read");
		const last = await manager.save("last");
		expect(first).not.toBe(last);
		expect((await fs.readdir(root)).sort()).toEqual([spillFileName(first), spillFileName(last)].sort());
	});

	it("gives ids from the same clock to separate managers even if one folder has far-ahead numbered files", async () => {
		using tempDir = TempDir.createSync("@omp-spill-id-source-");
		const root = tempDir.join("local");
		const legacy = ["7", "1798414502811458", String(Number.MAX_SAFE_INTEGER - 1)];
		for (const id of legacy) await Bun.write(path.join(root, spillFileName(id)), `old ${id}`);
		const first = new ArtifactManager(root, null, undefined, () => idAt(WHEN, 0));
		const second = new ArtifactManager(tempDir.join("other"), null, undefined, () => idAt(WHEN, 1));
		expect(await first.save("first")).toBe(idAt(WHEN, 0));
		expect(await second.save("second")).toBe(idAt(WHEN, 1));
		for (const id of legacy) expect(await Bun.file((await first.getPath(id))!).text()).toBe(`old ${id}`);
	});

	it("keeps a missing spill unresolved when the same millisecond is seen by another manager", async () => {
		using tempDir = TempDir.createSync("@omp-spill-id-source-");
		const root = tempDir.join("local");
		let byte = 0;
		const first = new ArtifactManager(root, null, undefined, () => idAt(WHEN, byte++));
		const ids = [await first.save("a"), await first.save("b"), await first.save("c")];
		await fs.unlink(path.join(root, spillFileName(ids[1]!)));
		const second = new ArtifactManager(root, null, undefined, () => idAt(WHEN, 3));
		expect(ids).not.toContain(await second.save("new output"));
		expect(await second.getPath(ids[1]!)).toBeNull();
	});
});
