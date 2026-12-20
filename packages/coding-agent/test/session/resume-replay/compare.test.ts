import { afterEach, expect, it } from "bun:test";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { rerunReaders } from "./compare";
import type { ReplayEvent, ReplayProcessResult } from "./contracts";

const scratch: string[] = [];
afterEach(async () => {
	for (const dir of scratch.splice(0)) await fs.rm(dir, { recursive: true, force: true });
});

const base = { process: 1, stop: 1, way: "partial" as const, phase: "turn" as const, elapsedMs: 1, rssBytes: 1 };

/**
 * The left-out reader calls of a run that loaded its history (load 1, orders 10-20), answered pi-envoy's fenced read
 * by its retry (op 5), and ran its readers again in a rerun (op 30) naming `rerunLoads`: `calls` are the readers'
 * answers after that, each `[operation, query, answer, within the rerun]`.
 */
async function leftOut(
	calls: [number, string, string, boolean][],
	{ rerunLoads = [1], loadEnd = 20 }: { rerunLoads?: number[]; loadEnd?: number } = {},
) {
	const dir = await fs.mkdtemp(path.join(os.tmpdir(), "replay-compare-"));
	scratch.push(dir);
	const file = async (name: string) => {
		const at = path.join(dir, `${name}.json`);
		await Bun.write(at, JSON.stringify({ name }));
		return at;
	};
	const answer = async (operation: number, order: number, query: string, answered: string, within: boolean) => ({
		...base,
		operation,
		order,
		...(within && { parentOperation: 30 }),
		kind: "reader" as const,
		reader: "pi-envoy.answers",
		point: "end" as const,
		queryFile: await file(query),
		answerFile: await file(answered),
	});
	const events: ReplayEvent[] = [
		{ ...base, operation: 4, order: 10, kind: "load", point: "begin", loadId: 1, reason: null, causeErrorId: 1 },
		{ ...base, operation: 4, order: loadEnd, kind: "load", point: "end", loadId: 1, reason: null, causeErrorId: 1 },
		await answer(5, 25, "q1", "a1", false),
		{ ...base, operation: 30, order: 30, kind: "operation", point: "begin", name: "pi-envoy.rerun", rerunLoads },
	];
	for (const [index, [operation, query, answered, within]] of calls.entries())
		events.push(await answer(operation, 31 + index, query, answered, within));
	return rerunReaders({ result: { way: "partial" } as ReplayProcessResult, events }, dir);
}

it("leaves out the call pi-envoy's rerun after a completed load repeats byte for byte, and pairs the rest", async () => {
	expect(
		await leftOut([
			[31, "q1", "a1", true],
			[32, "q2", "a1", true],
		]),
	).toEqual([{ way: "partial", operation: 31, loadId: 1 }]);
});

it.each([
	["its answer differs from the reader's previous call", [[31, "q1", "a2", true]], {}],
	["it runs within no rerun of a load", [[31, "q1", "a1", false]], {}],
	["the rerun names no load", [[31, "q1", "a1", true]], { rerunLoads: [] }],
	["the load it names ended only after the rerun began", [[31, "q1", "a1", true]], { loadEnd: 40 }],
] satisfies [string, [number, string, string, boolean][], { rerunLoads?: number[]; loadEnd?: number }][])(
	"pairs a repeated call where %s",
	async (_name, calls, options) => {
		expect(await leftOut(calls, options)).toEqual([]);
	},
);

it("leaves out one repeat of a reader for each load, and pairs a second one", async () => {
	expect(
		await leftOut([
			[31, "q1", "a1", true],
			[32, "q1", "a1", true],
		]),
	).toEqual([{ way: "partial", operation: 31, loadId: 1 }]);
});
