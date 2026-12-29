/**
 * The to-do HUD's reading (`SessionManager.getTodoHud`) is what the whole-branch helpers read, with the snapshot's
 * identity, when the HUD choice for the newest snapshot is followed by a newer choice naming another snapshot: with the
 * matching choice before the newest compaction's cut (a resume from the cut serves it from the record's stored state of
 * `core.todo`, and the entry itself cannot be read), and after the cut (the tail a resume holds).
 */
import { describe, expect, it } from "bun:test";
import type { AssistantMessage } from "@oh-my-pi/pi-ai";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import { FileSessionStorage } from "@oh-my-pi/pi-coding-agent/session/session-storage";
import { createTodoHudStateData, todoHudReadingOf } from "@oh-my-pi/pi-coding-agent/tools/todo";
import type { TodoPhase } from "@oh-my-pi/pi-tui/tools/todo";
import { TempDir } from "@oh-my-pi/pi-utils";

const KiB = 1024;
const OLDER: TodoPhase[] = [{ name: "Older", tasks: [{ content: "older task", status: "pending" }] }];
const NEWEST: TodoPhase[] = [
	{
		name: "Newest",
		tasks: [
			{ content: "first task", status: "completed" },
			{ content: "second task", status: "in_progress" },
		],
	},
];

function reply(text: string): AssistantMessage {
	return {
		role: "assistant",
		content: [{ type: "text", text }],
		api: "openai-completions",
		provider: "fixture",
		model: "fresh",
		usage: {
			input: 1,
			output: 1,
			cacheRead: 0,
			cacheWrite: 0,
			totalTokens: 2,
			cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
		},
		stopReason: "stop",
		timestamp: Date.now(),
	};
}

type Where = "before the cut" | "after the cut";

describe("the to-do HUD's reading", () => {
	for (const where of ["before the cut", "after the cut"] as Where[]) {
		it(`finds the matching choice ${where}, behind a newer choice for another snapshot`, async () => {
			using dir = TempDir.createSync("@omp-todo-hud-from-cut-");
			const storage = new FileSessionStorage();
			const sessionDir = dir.join("sessions");
			const writer = SessionManager.create(dir.path(), sessionDir, storage, { suppressBreadcrumb: true });
			writer.appendModelChange("fixture/fresh");
			await writer.ensureOnDisk();
			writer.appendCustomEntry("user_todo_edit", { phases: OLDER });
			const olderChoice = createTodoHudStateData(writer.getBranch(), OLDER, "revealed")!;
			writer.appendCustomEntry("user_todo_edit", { phases: NEWEST });
			const choose = () =>
				writer.appendCustomEntry("todo_hud_state", createTodoHudStateData(writer.getBranch(), NEWEST, "dismissed"));
			let matching = where === "before the cut" ? choose() : undefined;
			const padded: string[] = [];
			for (let n = 0; n < 420; n++) {
				const text = `p${n} `.repeat(KiB).slice(0, 3 * KiB);
				padded.push(
					writer.appendMessage(n % 2 === 0 ? { role: "user", content: text, timestamp: Date.now() } : reply(text)),
				);
			}
			writer.appendCompaction("summary", undefined, padded.at(-24)!, 1000);
			matching ??= choose();
			writer.appendCustomEntry("todo_hud_state", olderChoice);
			writer.appendMessage({ role: "user", content: "last", timestamp: Date.now() });
			const file = writer.getSessionFile()!;
			const expected = {
				newest: todoHudReadingOf(writer.getBranch(), NEWEST),
				older: todoHudReadingOf(writer.getBranch(), OLDER),
			};
			await writer.close();
			// Not a comparison of empty readings.
			expect(expected.newest.hud).toBe("dismissed");
			expect(expected.newest.snapshot?.sourceEntryId).toBeDefined();
			expect(expected.older).toEqual({ snapshot: undefined, hud: undefined });

			const resumed = await SessionManager.open(file, sessionDir, storage, { suppressBreadcrumb: true });
			try {
				// The controls: the resume read the session from its cut, and the matching choice lies where the case says.
				expect(resumed.isHistoryLoaded()).toBe(false);
				if (where === "before the cut")
					expect(() => resumed.getEntry(matching!)).toThrow("before the newest compaction's cut");
				else expect(resumed.getEntry(matching!)?.id).toBe(matching);
				expect({ newest: resumed.getTodoHud(NEWEST), older: resumed.getTodoHud(OLDER) }).toEqual(expected);
				expect(resumed.isHistoryLoaded()).toBe(false);
			} finally {
				await resumed.close();
			}
		}, 60_000);
	}
});
