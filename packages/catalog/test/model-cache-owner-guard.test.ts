import { afterEach, expect, test, vi } from "bun:test";
import * as path from "node:path";
import { readModelCache, writeModelCacheInSlices } from "@oh-my-pi/pi-catalog/model-cache";
import { getBundledModel } from "@oh-my-pi/pi-catalog/models";
import { TempDir } from "@oh-my-pi/pi-utils";

afterEach(() => vi.restoreAllMocks());

test("a sliced cache write cannot commit after its discovery owner changes", async () => {
	const dir = TempDir.createSync("@model-cache-owner-");
	try {
		const db = path.join(dir.path(), "models.db");
		const model = getBundledModel("anthropic", "claude-sonnet-4-5")!;
		let now = 0;
		vi.spyOn(performance, "now").mockImplementation(() => (now += 11));
		let owns = true;
		const writing = writeModelCacheInSlices("guarded", Date.now(), [model], true, "", db, [], undefined, () => owns);
		// The advancing clock forces a slice before the transaction; the owner moves while it is suspended.
		owns = false;
		await writing;
		expect(readModelCache("guarded", 60_000, Date.now, db)).toBeNull();
		await writeModelCacheInSlices("control", Date.now(), [model], true, "", db, [], undefined, () => true);
		expect(readModelCache("control", 60_000, Date.now, db)?.models.map(row => row.id)).toEqual([model.id]);
	} finally {
		await dir.remove();
	}
});
