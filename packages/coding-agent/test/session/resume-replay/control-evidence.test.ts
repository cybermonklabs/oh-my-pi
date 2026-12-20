import { afterEach, expect, it } from "bun:test";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { leftOutRecords } from "./control-evidence";

const scratch: string[] = [];
afterEach(async () => {
	for (const dir of scratch.splice(0)) await fs.rm(dir, { recursive: true, force: true });
});

it("counts a working copy's compactions by record and by the cause each left its record out for", async () => {
	const dir = await fs.mkdtemp(path.join(os.tmpdir(), "replay-control-evidence-"));
	scratch.push(dir);
	const leftOut = (cause: string) => ({ reason: "size", cause, sessionId: "s", rules: "r", reducers: "d", host: "h" });
	const lines = [
		{ type: "session", id: "s" },
		{ type: "compaction", id: "c1", resume: { version: 3 } },
		{ type: "message", id: "m", details: { type: "compaction" } },
		{ type: "compaction", id: "c2", resumeLeftOut: leftOut("states") },
		{ type: "compaction", id: "c3", resumeLeftOut: leftOut("selection") },
		{ type: "compaction", id: "c4", resumeLeftOut: leftOut("states") },
	];
	const work = path.join(dir, "session.jsonl");
	await Bun.write(work, `${lines.map(line => JSON.stringify(line)).join("\n")}\n`);
	expect(await leftOutRecords(work)).toEqual({
		compactions: 4,
		records: 1,
		leftOut: { states: 2, selection: 1 },
		firstLeftOut: 2,
	});
});
