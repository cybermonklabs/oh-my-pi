/**
 * The turns of a long session resumed as the SDK resumes it: once the first turn has read what the readers of every
 * request keep, a turn reads no body of an entry before the newest compaction's cut back from the cold store, whatever
 * those entries hold: tool calls and their start markers, an `eval` call, to-do lists, mode changes, custom messages,
 * failed turns, model and tier changes, warm refreshes and older compactions.
 */
import { describe, expect, it, vi } from "bun:test";
import * as path from "node:path";
import { isColdEntry } from "@oh-my-pi/pi-coding-agent/session/cold-entries";
import { ColdEntryStore } from "@oh-my-pi/pi-coding-agent/session/cold-entry-store";
import { TOOL_EXECUTION_START_CUSTOM_TYPE } from "@oh-my-pi/pi-coding-agent/session/exit-diagnostics";
import { CURRENT_SESSION_VERSION } from "@oh-my-pi/pi-coding-agent/session/session-entries";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import { SHAKE_DELTA_TYPE } from "@oh-my-pi/pi-coding-agent/session/shake-delta";
import { FileSessionStorage } from "@oh-my-pi/pi-coding-agent/session/session-storage";
import { TempDir } from "@oh-my-pi/pi-utils";
import * as snapcompact from "@oh-my-pi/snapcompact";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { answer, toolCallAnswer } from "../helpers/anthropic-gateway";
import { openAgentSession } from "./resume-tail-fixture";

const TIMESTAMP = "2026-12-01T00:00:00.000Z";
const AT = Date.parse(TIMESTAMP);
/** Rounds before the newest cut, of at least five entries each. */
const OLDER_ROUNDS = 600;
/** The round before the cut that calls `eval`. */
const EVAL_ROUND = OLDER_ROUNDS - 5;
/** Longer than any value a cold entry keeps in memory. */
const BODY = "body ".repeat(400);
const USAGE = {
	input: 10,
	output: 10,
	cacheRead: 5,
	cacheWrite: 0,
	totalTokens: 25,
	cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
};
const MODEL = { api: "anthropic-messages", provider: "anthropic", model: "claude-sonnet-4-6" };

/**
 * A session of {@link OLDER_ROUNDS} rounds, a compaction that keeps the last two, and one round after it.
 * `preserveData` is what that compaction preserves.
 */
function longSession(cwd: string, preserveData?: object): string {
	const lines: object[] = [
		{ type: "session", version: CURRENT_SESSION_VERSION, id: Bun.randomUUIDv7(), timestamp: TIMESTAMP, cwd },
	];
	let parentId: string | null = null;
	const add = (id: string, type: string, fields: object) => {
		// Every entry has its own time, as the entries a session writes have.
		const timestamp = new Date(AT + lines.length * 1_000).toISOString();
		lines.push({ type, id, parentId, timestamp, ...fields });
		parentId = id;
	};
	const reply = (id: string, content: object[], fields: object = {}) =>
		add(id, "message", {
			message: { role: "assistant", content, ...MODEL, usage: USAGE, stopReason: "stop", timestamp: AT, ...fields },
		});
	const round = (n: number) => {
		const toolName = n === EVAL_ROUND ? "eval" : "read";
		const input = n === EVAL_ROUND ? { code: `1 + 1 // ${BODY}` } : { path: `src/file-${n}.ts` };
		add(`u${n}`, "message", {
			message: {
				role: "user",
				content: [{ type: "text", text: `ask ${n} ${BODY}` }],
				richText: ["ask ", { type: "paste", n: 1, wrapped: true, content: BODY }],
				attribution: "user",
				timestamp: AT,
			},
		});
		reply(
			`a${n}`,
			[
				{ type: "text", text: `look ${n} ${BODY}` },
				{ type: "toolCall", id: `call_${n}`, name: toolName, arguments: input },
			],
			{ stopReason: "toolUse" },
		);
		add(`x${n}`, "custom", {
			customType: TOOL_EXECUTION_START_CUSTOM_TYPE,
			data: { toolCallId: `call_${n}`, toolName, args: input, startedAt: TIMESTAMP },
		});
		add(`r${n}`, "message", {
			message: {
				role: "toolResult",
				toolCallId: `call_${n}`,
				toolName,
				content: [{ type: "text", text: `result ${n} ${BODY}` }],
				details: { lines: BODY },
				isError: false,
				timestamp: AT,
			},
		});
		reply(`d${n}`, [{ type: "text", text: `done ${n} ${BODY}` }]);
	};
	/** What a session records between its rounds, one kind per round in turn. */
	const between: ((n: number) => void)[] = [
		n =>
			add(`o${n}`, "custom_message", {
				customType: "note",
				content: `note ${n} ${BODY}`,
				details: { BODY },
				display: true,
			}),
		n => add(`o${n}`, "custom", { customType: "extension-record", data: { BODY } }),
		n => add(`o${n}`, "mode_change", { mode: "goal", data: { goal: { objective: BODY, status: "active" } } }),
		n =>
			add(`o${n}`, "custom", {
				customType: "user_todo_edit",
				data: { phases: [{ name: `Phase ${n}`, tasks: [{ content: BODY, status: "pending" }] }] },
			}),
		// Looks at the list after its newest edit: every reader of the list passes these on its way back to the edit.
		n =>
			add(`o${n}`, "message", {
				message: {
					role: "toolResult",
					toolCallId: `view_${n}`,
					toolName: "todo",
					content: [{ type: "text", text: BODY }],
					details: { op: "view", phases: [{ name: `Phase ${n}`, tasks: [{ content: BODY, status: "pending" }] }] },
					isError: false,
					timestamp: AT,
				},
			}),
		n => add(`o${n}`, "model_usage", { purpose: "cache-warm", ...MODEL, stopReason: "stop", usage: USAGE }),
		n => reply(`o${n}`, [{ type: "text", text: BODY }], { stopReason: "error", errorMessage: `503 ${BODY}` }),
		n => add(`o${n}`, "model_change", { model: "anthropic/claude-sonnet-4-6", role: "default" }),
		n =>
			add(`o${n}`, "message", {
				message: {
					role: "toolResult",
					toolCallId: `lost_${n}`,
					toolName: "bash",
					content: [{ type: "text", text: BODY }],
					details: { toolCommands: [], output: BODY },
					isError: false,
					timestamp: AT,
				},
			}),
	];
	for (let n = 0; n < OLDER_ROUNDS; n++) {
		round(n);
		between[n % between.length]!(n);
		if (n % 200 === 150) {
			add(`c${n}`, "compaction", { summary: `summary ${n} ${BODY}`, firstKeptEntryId: `u${n}`, tokensBefore: 1000 });
		}
	}
	round(OLDER_ROUNDS);
	// A kept result whose call lies before the cut: the passes over the kept results look the call up there.
	add("late", "message", {
		message: {
			role: "toolResult",
			toolCallId: "call_10",
			toolName: "read",
			content: [{ type: "text", text: BODY }],
			details: { lines: BODY },
			isError: false,
			timestamp: AT,
		},
	});
	round(OLDER_ROUNDS + 1);
	add("cut", "compaction", {
		summary: `summary ${BODY}`,
		firstKeptEntryId: `u${OLDER_ROUNDS}`,
		tokensBefore: 1000,
		preserveData,
	});
	round(OLDER_ROUNDS + 2);
	return lines.map(line => `${JSON.stringify(line)}\n`).join("");
}

/** Counts the bodies read back from the cold store, each by the first two callers outside the cold entries' modules. */
function countColdReads() {
	const places = new Map<string, number>();
	const original = ColdEntryStore.prototype.materialize;
	const limit = Error.stackTraceLimit;
	Error.stackTraceLimit = 40;
	const spy = vi.spyOn(ColdEntryStore.prototype, "materialize").mockImplementation(function (
		this: ColdEntryStore,
		record,
	) {
		const frames = (new Error().stack ?? "")
			.split("\n")
			.slice(1)
			.filter(frame => /\/src\//.test(frame));
		const callers = frames.filter(frame => !/\/cold-[a-z-]+\.ts/.test(frame)).slice(0, 2);
		const place = callers
			.map(frame => frame.replace(/^\s*at /, "").replace(/\(?\/\S*\/packages\/(\S+?):(\d+):\d+\)?$/, "$1:$2"))
			.join(" < ");
		places.set(place, (places.get(place) ?? 0) + 1);
		return original.call(this, record);
	});
	return {
		/** The reads since the last call, by place. */
		take(): Record<string, number> {
			const taken = Object.fromEntries([...places].sort(([, left], [, right]) => right - left));
			places.clear();
			return taken;
		},
		[Symbol.dispose]() {
			spy.mockRestore();
			Error.stackTraceLimit = limit;
		},
	};
}

describe("the turns of a resumed long session", () => {
	it("read no body before the cut back from the cold store, but the reply that holds a kept result's call", async () => {
		using dir = TempDir.createSync("@omp-cold-resumed-turns-");
		const file = path.join(dir.path(), "stored.jsonl");
		await Bun.write(file, longSession(dir.path()));
		await Bun.write(path.join(dir.path(), "notes.txt"), "a line to read\n".repeat(80));
		using reads = countColdReads();
		// Every turn calls a tool, then answers.
		const opened = await openAgentSession(
			file,
			dir.path(),
			new FileSessionStorage(),
			{ toolNames: ["read", "eval"], settings: Settings.isolated({}) },
			turn => (turn % 2 === 1 ? toolCallAnswer(turn, "read", { path: "notes.txt" }) : answer(turn)),
		);
		try {
			const { session, manager } = opened;
			const { coldEntries } = manager.coldStoreStats();
			expect(coldEntries).toBeGreaterThan(OLDER_ROUNDS * 5);
			expect(isColdEntry(manager.getEntry(`a${EVAL_ROUND}`)!)).toBe(true);
			const prunes = () =>
				manager.getEntriesView().filter(entry => entry.type === "custom" && entry.customType === SHAKE_DELTA_TYPE)
					.length;
			const byTurn: Record<string, Record<string, number>> = { start: reads.take() };
			const prunesByTurn: Record<string, number> = {};
			for (const turn of ["first", "second", "third"]) {
				const before = prunes();
				await session.prompt(`the ${turn} new request`);
				await session.waitForIdle();
				byTurn[turn] = reads.take();
				prunesByTurn[turn] = prunes() - before;
			}
			if (process.env.OMP_TEST_COLD_READS_OUT) {
				await Bun.write(process.env.OMP_TEST_COLD_READS_OUT, JSON.stringify(byTurn, null, "\t"));
			}
			expect(opened.requests.length).toBeGreaterThanOrEqual(6);
			// The newer read of the file replaces the older one, so the turn's end rebuilds the context.
			expect(prunesByTurn).toEqual({ first: 0, second: 1, third: 1 });
			// The first turn looks up the call of the kept result, and reads the one reply that holds it.
			expect(
				Object.values(byTurn.first!).reduce((sum, count) => sum + count, 0),
				JSON.stringify(byTurn.first),
			).toBeLessThanOrEqual(1);
			expect({ second: byTurn.second, third: byTurn.third }).toEqual({ second: {}, third: {} });
		} finally {
			await opened.close();
		}
	}, 120_000);

	it("read the prompts kept beside an archive once, and again after one of them is edited", async () => {
		using dir = TempDir.createSync("@omp-cold-retained-prompts-");
		const file = path.join(dir.path(), "stored.jsonl");
		await Bun.write(
			file,
			longSession(dir.path(), { [snapcompact.PRESERVE_KEY]: { text: "archived text", frames: [] } }),
		);
		const manager = await SessionManager.open(file, dir.path(), undefined, { suppressBreadcrumb: true });
		try {
			/** The prompts beside the archive, and the bodies a build of the context reads back for them. */
			const build = (retainedMessageTokenBudget?: number) => {
				const before = manager.coldStoreStats().materializations;
				const [summary] = manager.buildSessionContext({ retainedMessageTokenBudget }).messages;
				if (summary?.role !== "compactionSummary") throw new Error("Expected the compaction's summary");
				const prompts = summary.retainedPrompts?.map(block => block.text).join("\n") ?? "";
				return { prompts, reads: manager.coldStoreStats().materializations - before };
			};
			const first = build();
			expect(first.prompts).toContain(`ask ${OLDER_ROUNDS - 1} `);
			expect(first.reads).toBeGreaterThan(0);
			expect(build()).toEqual({ prompts: first.prompts, reads: 0 });

			// A turn appends after the cut: the prompts before it stay as they were read.
			manager.appendMessage({ role: "user", content: "a new request", timestamp: AT });
			expect(build()).toEqual({ prompts: first.prompts, reads: 0 });

			const smaller = build(100);
			expect(smaller.prompts.length).toBeLessThan(first.prompts.length);
			expect(build().prompts).toBe(first.prompts);

			manager.updateEntryBody(`u${OLDER_ROUNDS - 1}`, entry => {
				if (entry.type === "message" && entry.message.role === "user") entry.message.content = "an edited request";
			});
			const edited = build();
			expect(edited.prompts).toContain("an edited request");
			expect(edited.prompts).not.toContain(`ask ${OLDER_ROUNDS - 1} `);
			expect(build()).toEqual({ prompts: edited.prompts, reads: 0 });
		} finally {
			await manager.close();
		}
	});
});
