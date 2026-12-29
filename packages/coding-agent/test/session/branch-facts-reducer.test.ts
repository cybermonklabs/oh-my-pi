/**
 * `core.branch-facts` over the entries of a long recorded session: what its step makes of each `bash` result, and
 * the checkpoint it restores from the tool commands a `bash` run dispatched.
 */
import { describe, expect, it } from "bun:test";
import { heapStats } from "bun:jsc";
import * as path from "node:path";
import { type SemanticToolResult, semanticToolResult } from "@oh-my-pi/pi-coding-agent/session/checkpoint-entries";
import { branchFactsReducer } from "@oh-my-pi/pi-coding-agent/session/open-facts";
import type { SessionEntry } from "@oh-my-pi/pi-coding-agent/session/session-entries";
import { parseSessionEntries } from "@oh-my-pi/pi-coding-agent/session/session-loader";
import { migrateSessionEntries } from "@oh-my-pi/pi-coding-agent/session/session-migrations";
import { toolCommandDispatches } from "@oh-my-pi/pi-coding-agent/tools/tool-commands";

const ON_PATH = { onPath: true };
const STARTED_AT = "2026-12-01T00:00:00.000Z";

/** The 1,019 entries of a long recorded session: 192 `bash` results, none of which dispatched a tool command. */
async function largeSessionEntries(): Promise<SessionEntry[]> {
	const content = await Bun.file(path.join(import.meta.dir, "../fixtures/large-session.jsonl")).text();
	const entries = parseSessionEntries(content);
	migrateSessionEntries(entries);
	return entries.filter((entry): entry is SessionEntry => entry.type !== "session");
}

/** The array cells made while `run` runs: heapStats counts each cell made since the last collection, garbage too. */
function arraysMadeBy(run: () => void): number {
	Bun.gc(true);
	const before = heapStats().objectTypeCounts.Array ?? 0;
	run();
	return (heapStats().objectTypeCounts.Array ?? 0) - before;
}

function isBashResult(entry: SessionEntry): boolean {
	return entry.type === "message" && entry.message.role === "toolResult" && entry.message.toolName === "bash";
}

function bashResult(id: string, details: unknown): SessionEntry {
	return {
		type: "message",
		id,
		parentId: null,
		timestamp: STARTED_AT,
		message: {
			role: "toolResult",
			toolCallId: `call-${id}`,
			toolName: "bash",
			content: [{ type: "text", text: "ran" }],
			isError: false,
			details,
			timestamp: 0,
		},
	};
}

/**
 * The checkpoint or rewind a run's dispatches name, found by walking a reversed copy of the list: a search independent
 * of the predicate and the backward search {@link semanticToolResult} uses, so the two can disagree only by a fault.
 */
function referenceSemanticToolResult(toolName: string | undefined, result: unknown): SemanticToolResult | undefined {
	if (toolName === "checkpoint" || toolName === "rewind") {
		if (!result || typeof result !== "object") return undefined;
		if ("isError" in result && result.isError === true) return undefined;
		return { toolName, details: "details" in result ? result.details : undefined };
	}
	if (toolName === undefined) return undefined;
	for (const dispatch of toolCommandDispatches(toolName, result).toReversed()) {
		if (dispatch.mode !== "execute" || dispatch.exitCode !== 0) continue;
		if (dispatch.tool === "checkpoint" || dispatch.tool === "rewind") {
			return { toolName: dispatch.tool, details: dispatch.inner };
		}
	}
	return undefined;
}

const checkpointRun = (exitCode: number, inner: unknown) => ({ tool: "checkpoint", mode: "execute", exitCode, inner });
const rewindRun = (exitCode: number, inner: unknown) => ({ tool: "rewind", mode: "execute", exitCode, inner });

/** Tool results whose dispatches, or whose own name, can make a checkpoint or a rewind, or cannot. */
const DISPATCH_CASES: [name: string, toolName: string | undefined, result: unknown][] = [
	["a bash result without details", "bash", { content: [] }],
	["a bash result without tool commands", "bash", { content: [], details: { exitCode: 0 } }],
	["a checkpoint's help", "bash", { details: { toolCommands: [{ tool: "checkpoint", mode: "help", exitCode: 0 }] } }],
	["a checkpoint", "bash", { details: { toolCommands: [checkpointRun(0, { startedAt: STARTED_AT })] } }],
	["a failed checkpoint", "bash", { details: { toolCommands: [checkpointRun(1, { startedAt: STARTED_AT })] } }],
	["a checkpoint then a rewind", "bash", { details: { toolCommands: [checkpointRun(0, "c"), rewindRun(0, "r")] } }],
	["a rewind then a checkpoint", "bash", { details: { toolCommands: [rewindRun(0, "r"), checkpointRun(0, "c")] } }],
	[
		"a checkpoint then a failed one",
		"bash",
		{ details: { toolCommands: [checkpointRun(0, "a"), checkpointRun(2, "b")] } },
	],
	[
		"another tool command after a checkpoint",
		"bash",
		{ details: { toolCommands: [checkpointRun(0, "c"), { tool: "github", mode: "execute", exitCode: 0 }] } },
	],
	[
		"malformed records around a checkpoint",
		"bash",
		{
			details: {
				toolCommands: [null, { tool: "checkpoint" }, checkpointRun(0, "c"), { tool: "rewind", mode: "run" }],
			},
		},
	],
	["tool commands on a tool that carries none", "write", { details: { toolCommands: [checkpointRun(0, "c")] } }],
	["a direct checkpoint", "checkpoint", { details: { startedAt: STARTED_AT } }],
	["a direct checkpoint that failed", "checkpoint", { isError: true, details: { startedAt: STARTED_AT } }],
	["a direct rewind", "rewind", { details: { report: "r" } }],
	["a result without a tool name", undefined, { details: { toolCommands: [checkpointRun(0, "c")] } }],
];

describe("core.branch-facts over a long session", () => {
	it("steps every bash result that dispatched no tool command without making an array", async () => {
		const entries = await largeSessionEntries();
		const bashResults = entries.filter(isBashResult).length;
		expect(entries.length).toBeGreaterThanOrEqual(1_000);
		expect(bashResults).toBeGreaterThan(100);
		const state = branchFactsReducer.init();
		const arrays = arraysMadeBy(() => {
			for (const entry of entries) branchFactsReducer.step(state, entry, ON_PATH);
		});
		expect(
			arrays,
			`${arrays} arrays over ${entries.length} entries, ${bashResults} of them bash results`,
		).toBeLessThan(bashResults / 4);
	});

	it("reads the checkpoint or rewind each tool result names as the newest committed command of its run", async () => {
		for (const [name, toolName, result] of DISPATCH_CASES) {
			expect(semanticToolResult(toolName, result), name).toEqual(referenceSemanticToolResult(toolName, result));
		}
		for (const entry of await largeSessionEntries()) {
			if (entry.type !== "message" || entry.message.role !== "toolResult") continue;
			const { toolName } = entry.message;
			expect(semanticToolResult(toolName, entry.message), entry.id).toEqual(
				referenceSemanticToolResult(toolName, entry.message),
			);
		}
	});

	it("restores the newest checkpoint a bash run committed among the entries of a long session", async () => {
		const entries = await largeSessionEntries();
		const startedOn = (day: number) => ({ startedAt: `2026-12-0${day}T00:00:00.000Z` });
		const runs = [
			bashResult("checkpoint-kept", { toolCommands: [checkpointRun(0, startedOn(1))] }),
			bashResult("checkpoint-failed", { toolCommands: [checkpointRun(1, startedOn(2))] }),
			bashResult("checkpoint-help", { toolCommands: [{ tool: "checkpoint", mode: "help", exitCode: 0 }] }),
			bashResult("checkpoint-then-rewind", {
				toolCommands: [checkpointRun(0, startedOn(3)), rewindRun(0, { report: "r" })],
			}),
		];
		const mixed = [...entries];
		for (let n = runs.length - 1; n >= 0; n--) {
			mixed.splice(Math.floor(((n + 1) * entries.length) / (runs.length + 1)), 0, runs[n]!);
		}
		const state = branchFactsReducer.init();
		for (const entry of mixed) branchFactsReducer.step(state, entry, ON_PATH);
		const kept = mixed.findIndex(entry => entry.id === "checkpoint-kept");
		expect(state.checkpoint).toEqual({
			pending: {
				entryId: "checkpoint-kept",
				startedAt: STARTED_AT,
				messageCount: mixed.slice(0, kept + 1).filter(entry => entry.type === "message").length,
			},
		});
		expect(state.messages).toBe(mixed.filter(entry => entry.type === "message").length);
	});
});
