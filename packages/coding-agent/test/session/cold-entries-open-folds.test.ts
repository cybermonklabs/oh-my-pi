import { describe, expect, it, vi } from "bun:test";
import * as path from "node:path";
import type { AssistantMessage } from "@oh-my-pi/pi-ai";
import { findConversationRecall } from "@oh-my-pi/pi-coding-agent/memory-backend/recall-entry";
import { hasEvalActivity, readCheckpointState } from "@oh-my-pi/pi-coding-agent/session/agent-session";
import { reasoningBoundaries } from "@oh-my-pi/pi-coding-agent/session/append-only-system-prompt";
import { isColdEntry } from "@oh-my-pi/pi-coding-agent/session/cold-entries";
import { coldToolStartMark } from "@oh-my-pi/pi-coding-agent/session/cold-message";
import {
	createInterruptedToolResults,
	createInterruptedTurnAbortMessage,
	describePendingToolCalls,
	hasRestorableTurn,
	TOOL_EXECUTION_START_CUSTOM_TYPE,
} from "@oh-my-pi/pi-coding-agent/session/exit-diagnostics";
import { CURRENT_SESSION_VERSION, type SessionHeader } from "@oh-my-pi/pi-coding-agent/session/session-entries";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import { FileSessionStorage } from "@oh-my-pi/pi-coding-agent/session/session-storage";
import { isRecord, TempDir } from "@oh-my-pi/pi-utils";

/** Larger than any value a cold entry keeps in memory. */
const BODY = "x".repeat(4096);
const TIMESTAMP = "2026-01-01T00:00:00.000Z";
const NOW = Date.parse(TIMESTAMP) + 60_000;

function assistant(id: string, callId: string, command: string): AssistantMessage {
	return {
		role: "assistant",
		content: [
			{ type: "text", text: `${id} ${BODY}` },
			{ type: "toolCall", id: callId, name: "bash", arguments: { command } },
		],
		api: "anthropic-messages",
		provider: "anthropic",
		model: "claude-sonnet-4-5",
		usage: {
			input: 1,
			output: 1,
			cacheRead: 0,
			cacheWrite: 0,
			totalTokens: 2,
			cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
		},
		stopReason: "toolUse",
		timestamp: 2,
	};
}

/**
 * A session whose entries before the cut of `c1` are a finished `bash` turn, a job card, and the newest turn, whose
 * call `call_new` started and got no result: every one of them is cold, the newest turn's call is the one an
 * interrupted turn leaves pending.
 */
async function sessionWithColdTurns(dir: string, newestCommand: string, newestIntent?: string): Promise<string> {
	const file = path.join(dir, "session.jsonl");
	const header: SessionHeader = {
		type: "session",
		version: CURRENT_SESSION_VERSION,
		id: path.basename(dir),
		timestamp: TIMESTAMP,
		cwd: dir,
	};
	let parentId: string | null = null;
	const entry = (id: string, fields: object) => {
		const line = { ...fields, id, parentId, timestamp: TIMESTAMP };
		parentId = id;
		return line;
	};
	const start = (id: string, toolCallId: string, command: string, intent?: string) =>
		entry(id, {
			type: "custom",
			customType: TOOL_EXECUTION_START_CUSTOM_TYPE,
			data: { toolCallId, toolName: "bash", args: { command }, intent, startedAt: TIMESTAMP },
		});
	const entries = [
		entry("u1", { type: "message", message: { role: "user", content: `u1 ${BODY}`, timestamp: 1 } }),
		entry("a1", { type: "message", message: assistant("a1", "call_old", "ls") }),
		start("x1", "call_old", "ls"),
		entry("r1", {
			type: "message",
			message: {
				role: "toolResult",
				toolCallId: "call_old",
				toolName: "bash",
				content: [{ type: "text", text: `r1 ${BODY}` }],
				details: { exitCode: 0 },
				isError: false,
				timestamp: 3,
			},
		}),
		entry("card", {
			type: "custom_message",
			customType: "async-result",
			content: `card ${BODY}`,
			details: { jobs: [{ id: "bg_1", type: "bash", status: "completed", label: "ls" }], output: BODY },
			display: true,
		}),
		entry("a2", { type: "message", message: assistant("a2", "call_new", newestCommand) }),
		start("x2", "call_new", newestCommand, newestIntent),
		entry("u2", { type: "message", message: { role: "user", content: "go on", timestamp: 4 } }),
		entry("c1", { type: "compaction", summary: `c1 ${BODY}`, firstKeptEntryId: "u2", tokensBefore: 1000 }),
	];
	await Bun.write(file, [header, ...entries].map(line => `${JSON.stringify(line)}\n`).join(""));
	return file;
}

/**
 * A session whose `turns` finished `bash` turns lie before the cut of `c1`, each a prompt, a reply with one call, the
 * call's start marker and its result: every one of them goes cold as the open reads it. With `promptRecord`, a
 * `system-prompt` record `sp` holding it comes first, before the cut too.
 */
async function sessionWithFinishedTurns(dir: string, turns: number, promptRecord?: object): Promise<string> {
	const file = path.join(dir, "session.jsonl");
	const header: SessionHeader = {
		type: "session",
		version: CURRENT_SESSION_VERSION,
		id: path.basename(dir),
		timestamp: TIMESTAMP,
		cwd: dir,
	};
	let parentId: string | null = null;
	const entry = (id: string, fields: object) => {
		const line = { ...fields, id, parentId, timestamp: TIMESTAMP };
		parentId = id;
		return line;
	};
	const entries: object[] = [];
	if (promptRecord) entries.push(entry("sp", { type: "custom", customType: "system-prompt", data: promptRecord }));
	for (let turn = 1; turn <= turns; turn++) {
		const callId = `call_${turn}`;
		const command = `ls ${turn}`;
		entries.push(
			entry(`u${turn}`, { type: "message", message: { role: "user", content: `u${turn} ${BODY}`, timestamp: 1 } }),
			entry(`a${turn}`, { type: "message", message: assistant(`a${turn}`, callId, command) }),
			entry(`x${turn}`, {
				type: "custom",
				customType: TOOL_EXECUTION_START_CUSTOM_TYPE,
				data: { toolCallId: callId, toolName: "bash", args: { command }, startedAt: TIMESTAMP },
			}),
			entry(`r${turn}`, {
				type: "message",
				message: {
					role: "toolResult",
					toolCallId: callId,
					toolName: "bash",
					content: [{ type: "text", text: `r${turn} ${BODY}` }],
					details: { exitCode: 0 },
					isError: false,
					timestamp: 3,
				},
			}),
		);
	}
	entries.push(
		entry("u_last", { type: "message", message: { role: "user", content: "go on", timestamp: 4 } }),
		entry("c1", { type: "compaction", summary: `c1 ${BODY}`, firstKeptEntryId: "u_last", tokensBefore: 1000 }),
	);
	await Bun.write(file, [header, ...entries].map(line => `${JSON.stringify(line)}\n`).join(""));
	return file;
}

function open(file: string, coldStore: boolean): Promise<SessionManager> {
	return SessionManager.open(file, undefined, new FileSessionStorage(), { suppressBreadcrumb: true, coldStore });
}

/** The answers the readers a resume runs give, each read at {@link NOW}. */
function openAnswers(manager: SessionManager) {
	const branch = manager.getBranchView();
	return {
		restorable: hasRestorableTurn(branch),
		abort: createInterruptedTurnAbortMessage(branch, undefined, { now: NOW, assumeExit: true }),
		pendingWarning: describePendingToolCalls(branch),
		interruptedResults: createInterruptedToolResults(branch, "process-exit", NOW),
		forkedResults: createInterruptedToolResults(branch, "fork", NOW),
		checkpoint: readCheckpointState(branch),
		evalActivity: hasEvalActivity(manager),
		boundaries: Object.fromEntries(reasoningBoundaries(manager)),
		recall: findConversationRecall(branch, () => "scope"),
	};
}

/** Whether `value`, or an object or array it holds at any depth, is a tool call block. */
function holdsToolCall(value: unknown): boolean {
	const met = new Set<object>();
	const pending: unknown[] = [value];
	while (pending.length > 0) {
		const item = pending.pop();
		if (typeof item !== "object" || item === null || met.has(item)) continue;
		met.add(item);
		if (isRecord(item) && item.type === "toolCall") return true;
		pending.push(...Object.values(item));
	}
	return false;
}

/** `run`'s result, and the `structuredClone` calls it made of a value that holds a tool call. */
async function toolCallClonesOf<T>(run: () => Promise<T>): Promise<{ result: T; clones: number }> {
	const clone = vi.spyOn(globalThis, "structuredClone");
	try {
		const result = await run();
		return { result, clones: clone.mock.calls.filter(([value]) => holdsToolCall(value)).length };
	} finally {
		clone.mockRestore();
	}
}

describe("the readers a resume runs over cold entries", () => {
	// A resume walks the whole branch in one turn of the event loop, where each older turn's, marker's, result's or
	// card's record read back costs a parse and, every 16 MiB, a full collection. Only the arguments of the call still
	// pending at the end are read back, from the one turn that made it.
	it("answer as a manager holding every entry does, reading back only the turn whose call is pending", async () => {
		using dir = TempDir.createSync("@omp-cold-open-folds-");
		const file = await sessionWithColdTurns(dir.path(), "bun test");
		const cold = await open(file, true);
		const whole = await open(file, false);
		for (const id of ["a1", "x1", "r1", "card", "a2", "x2"]) expect(isColdEntry(cold.getEntry(id)!)).toBe(true);

		const answers = openAnswers(cold);
		expect(answers.pendingWarning).toContain("call_new command `bun test`");
		expect(answers.forkedResults.map(result => result.toolCallId)).toEqual(["call_new"]);
		expect(answers).toEqual(openAnswers(whole));
		expect(cold.coldStoreStats().materializations).toBe(1);
		await cold.close();
		await whole.close();
	});

	// A call that carries a file's text keeps its turn's mark as small as one running `ls`: its arguments stay in the
	// store, and the readers read them back whole for the call left pending alone.
	it("read back the arguments of a pending call that carries a file's text, whole", async () => {
		using dir = TempDir.createSync("@omp-cold-open-folds-");
		const command = `cat > notes.md <<'EOF'\n${BODY}\nEOF`;
		const file = await sessionWithColdTurns(dir.path(), command);
		const cold = await open(file, true);
		const whole = await open(file, false);
		expect(isColdEntry(cold.getEntry("a2")!)).toBe(true);

		const answers = openAnswers(cold);
		expect(answers.pendingWarning).toContain(command);
		expect(answers).toEqual(openAnswers(whole));
		expect(cold.coldStoreStats().materializations).toBe(1);
		await cold.close();
		await whole.close();
	});

	// A start too large to keep has no mark: the readers read the marker back and answer with all of it.
	it("read back a start too large to keep, and answer as the whole manager does", async () => {
		using dir = TempDir.createSync("@omp-cold-open-folds-");
		const file = await sessionWithColdTurns(dir.path(), "bun test", `run the tests ${BODY}`);
		const cold = await open(file, true);
		const whole = await open(file, false);
		const marker = cold.getEntry("x2")!;
		expect(isColdEntry(marker)).toBe(true);
		expect(coldToolStartMark(marker)).toBeUndefined();

		expect(openAnswers(cold)).toEqual(openAnswers(whole));
		expect(cold.coldStoreStats().materializations).toBeGreaterThan(0);
		await cold.close();
		await whole.close();
	});

	// An open converts each older turn from the entries it parsed, which nothing else holds: a copy of each turn's
	// calls for its mark would be one more object graph built per turn of the session.
	it("answer from each older turn's own calls, copying none, however many turns the session has", async () => {
		const clonesAtOpen = async (turns: number): Promise<number> => {
			using dir = TempDir.createSync("@omp-cold-open-folds-");
			const file = await sessionWithFinishedTurns(dir.path(), turns);
			const { result: cold, clones } = await toolCallClonesOf(() => open(file, true));
			const whole = await open(file, false);
			for (let turn = 1; turn <= turns; turn++) expect(isColdEntry(cold.getEntry(`a${turn}`)!)).toBe(true);
			expect(openAnswers(cold)).toEqual(openAnswers(whole));
			expect(cold.coldStoreStats().materializations).toBe(0);
			await cold.close();
			await whole.close();
			return clones;
		};
		const few = await clonesAtOpen(4);
		expect(await clonesAtOpen(40)).toBe(few);
	});

	// A journal-only prompt record keeps a prompt's blocks for the journal's readers and holds no fact of the branch.
	// Its mark says so, so the readers leave its blocks in the store. A record of an append-only model's reasoning
	// boundary is read back for that boundary, which only its body holds.
	it("leave a journal-only prompt record's blocks in the store, and read back a reasoning boundary's record", async () => {
		const readBackOf = async (record: object) => {
			using dir = TempDir.createSync("@omp-cold-open-folds-");
			const file = await sessionWithFinishedTurns(dir.path(), 2, record);
			const cold = await open(file, true);
			const whole = await open(file, false);
			try {
				expect(isColdEntry(cold.getEntry("sp")!)).toBe(true);
				const answers = openAnswers(cold);
				expect(answers).toEqual(openAnswers(whole));
				return {
					boundaries: answers.boundaries,
					reads: cold.coldStoreStats().materializations,
				};
			} finally {
				await cold.close();
				await whole.close();
			}
		};
		expect(await readBackOf({ digest: "prompt-a", blocks: [BODY], journalOnly: true })).toEqual({
			boundaries: {},
			reads: 0,
		});
		const boundary = { through: 3, epoch: "epoch-1" };
		const recorded = { modelKey: "openai/gpt-5", digest: "prompt-a", blocks: [BODY], reasoningBoundary: boundary };
		expect(await readBackOf(recorded)).toEqual({ boundaries: { "openai/gpt-5": boundary }, reads: 1 });
	});
});
