import { afterEach, expect, it } from "bun:test";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import type { OperationEvent, ReplayEvent, ReplayManifest, ReplayProcessInput } from "./contracts";
import { ReplayObserver } from "./process-observer";

const scratch: string[] = [];
afterEach(async () => {
	for (const dir of scratch.splice(0)) await fs.rm(dir, { recursive: true, force: true });
});

// The accounting fails an operation whose parent no event began (`storage-operation-missing`), so a fence's load,
// which a reader's typed error starts where no operation runs, must begin with no parent.
it("begins a load a typed error causes outside every operation with no parent, and inside one within it", async () => {
	const dir = await fs.mkdtemp(path.join(os.tmpdir(), "replay-observer-"));
	scratch.push(dir);
	const processDir = path.join(dir, "partial");
	await fs.mkdir(processDir);
	const linesFile = path.join(dir, "lines.jsonl");
	await Bun.write(linesFile, "");
	const eventsFile = path.join(processDir, "events.jsonl");
	const input = {
		process: 1,
		stop: 1,
		way: "partial",
		runDir: dir,
		processDir,
		eventsFile,
		writesFile: path.join(processDir, "writes.jsonl"),
		partLayoutFile: null,
	} as unknown as ReplayProcessInput;
	const manifest = { linesFile, stops: [{ k: 1, end: 0, entryIndex: 0 }] } as unknown as ReplayManifest;
	const observer = new ReplayObserver(input, manifest);
	class Fence extends Error {}
	observer.setErrorType(Fence);
	const manager = {};
	const load = (message: string) => {
		const error = observer.thrown(new Fence(message), "test");
		return observer.caused(error, () =>
			observer.call(manager, "SessionManager.loadHistory", [error], () => undefined),
		);
	};
	observer.context.exit(() => load("outside"));
	observer.call(manager, "SessionManager.withHistory", [], () => load("inside"));
	const events = Bun.JSONL.parse(await Bun.file(eventsFile).text()) as ReplayEvent[];
	const begun = (name: string) =>
		events.filter(
			(event): event is OperationEvent =>
				event.kind === "operation" && event.point === "begin" && event.name === name,
		);
	const within = begun("SessionManager.withHistory")[0]!.operation;
	expect(begun("SessionManager.loadHistory").map(event => [event.parentOperation, event.causeErrorId])).toEqual([
		[undefined, 1],
		[within, 2],
	]);
});
