import { beforeAll, describe, expect, it, vi } from "bun:test";
import type { AgentMessage } from "@oh-my-pi/pi-agent-core";
import { SelectorController } from "@oh-my-pi/pi-coding-agent/modes/controllers/selector-controller";
import type { InteractiveModeContext, ShowStatusOptions } from "@oh-my-pi/pi-coding-agent/modes/types";
import type { SessionEntry } from "@oh-my-pi/pi-coding-agent/session/session-entries";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import { FileSessionStorage } from "@oh-my-pi/pi-coding-agent/session/session-storage";
import { initTheme } from "@oh-my-pi/pi-tui/theme";
import { TempDir } from "@oh-my-pi/pi-utils";
import {
	deterministic,
	FIXED_NOW,
	FullReadStorage,
	generateEveryKindSession,
	REOPEN_IDS,
	user,
} from "../../session/resume-tail-fixture";

beforeAll(() => {
	initTheme();
});

function entry(id: string, parentId: string | null, message: AgentMessage): SessionEntry {
	return { type: "message", id, parentId, timestamp: "2026-01-01T00:00:00Z", message } as SessionEntry;
}

const prompt = (text: string, timestamp: number) => ({ role: "user", content: text, timestamp }) as AgentMessage;
const answer = (timestamp: number) =>
	({ role: "assistant", content: [{ type: "text", text: "ok" }], timestamp }) as unknown as AgentMessage;

/** u1 (t=10) → a1 (t=11) → u2 (t=20) → a2 (t=21), the leaf at a2; each rewind lands where omp's navigateTree would. */
function harness(draft = "") {
	const branch = [
		entry("u1", null, prompt("first prompt", 10)),
		entry("a1", "u1", answer(11)),
		entry("u2", "a1", prompt("second prompt", 20)),
		entry("a2", "u2", answer(21)),
	];
	const prompts: Record<string, string> = { u1: "first prompt", u2: "second prompt" };
	const editor = { text: draft, submitted: [] as string[] };
	const statuses: [string, ShowStatusOptions | undefined][] = [];
	const undone = Promise.withResolvers<void>();
	const navigateTree = vi.fn(async (id: string) => ({ cancelled: false, editorText: prompts[id] }));
	const ctx = {
		sessionManager: {
			getBranch: () => branch,
			getEntry: (id: string) => branch.find(e => e.id === id),
			getLeafId: () => "a2",
		},
		session: { navigateTree },
		editor: {
			getText: () => editor.text,
			get pendingImages() {
				return [];
			},
			setDraft: (text: string) => {
				editor.text = text;
			},
			submit: () => {
				editor.submitted.push(editor.text);
				editor.text = "";
			},
		},
		ui: { requestRender: vi.fn() },
		truncateTranscriptFromMessage: () => false,
		renderInitialMessages: vi.fn(async () => {}),
		reloadTodos: vi.fn(async () => {}),
		showStatus: (message: string, options?: ShowStatusOptions) => {
			statuses.push([message, options]);
			if (message === "Rewind undone") undone.resolve();
		},
		showError: vi.fn(),
	} as unknown as InteractiveModeContext;
	return { controller: new SelectorController(ctx), navigateTree, editor, statuses, undone: undone.promise };
}

/** What a turn action did: each `navigateTree` call it made and each status it showed. */
interface TurnActionOutcome {
	navigated: [string, { summarize: boolean }][];
	statuses: string[];
}

describe("SelectorController turn actions", () => {
	it("retries an answer's turn: rewinds past its prompt and sends that prompt again", async () => {
		const h = harness();

		await h.controller.runTurnAction("retry", { role: "assistant", at: 21 });

		expect(h.navigateTree).toHaveBeenCalledWith("u2", { summarize: false });
		expect(h.editor.submitted).toEqual(["second prompt"]);
		expect(h.statuses.map(([message]) => message)).toEqual(["Retrying the turn"]);
	});

	it("keeps an unsent draft: retry refuses instead of sending over it", async () => {
		const h = harness("half-typed");

		await h.controller.runTurnAction("retry", { role: "user", at: 10 });

		expect(h.navigateTree).not.toHaveBeenCalled();
		expect(h.editor).toMatchObject({ text: "half-typed", submitted: [] });
	});

	it("edits a prompt into the editor, and the toast's Undo restores the turns and the draft", async () => {
		const h = harness("half-typed");

		await h.controller.runTurnAction("edit", { role: "user", at: 10 });

		expect(h.navigateTree).toHaveBeenCalledWith("u1", { summarize: false });
		expect(h.editor).toMatchObject({ text: "first prompt", submitted: [] });
		const [message, options] = h.statuses.at(-1)!;
		expect(message).toBe("Rewound 2 turns");
		expect(options?.action).toMatchObject({ act: "undo", label: "Undo" });

		options!.action!.run();
		await h.undone;
		expect(h.navigateTree).toHaveBeenLastCalledWith("a2", { summarize: false });
		expect(h.editor.text).toBe("half-typed");
	});

	it("edits a prompt before the newest compaction's cut of a session opened from that compaction as a full open does", async () => {
		using dir = TempDir.createSync("@omp-turn-action-partial-");
		const undo = deterministic();
		const fixture = await generateEveryKindSession(dir.path(), { newest: "keeps-none-ended" });
		const bytes = await Bun.file(fixture.file).bytes();
		undo();
		const editLastPrompt = async (sessionManager: SessionManager): Promise<TurnActionOutcome> => {
			const navigateTree = vi.fn(async (_id: string, _options: { summarize: boolean }) => ({ cancelled: false }));
			const statuses: string[] = [];
			const showError = vi.fn();
			const ctx = {
				sessionManager,
				session: { navigateTree },
				editor: { getText: () => "", pendingImages: [], setDraft: vi.fn(), submit: vi.fn() },
				ui: { requestRender: vi.fn() },
				truncateTranscriptFromMessage: () => false,
				renderInitialMessages: vi.fn(async () => {}),
				reloadTodos: vi.fn(async () => {}),
				showStatus: (message: string) => statuses.push(message),
				showError,
			} as unknown as InteractiveModeContext;
			// Every message of the fixture has the fixed clock's time, so the turn found is the branch's last prompt.
			await new SelectorController(ctx).runTurnAction("edit", { role: "user", at: FIXED_NOW });
			expect(showError).not.toHaveBeenCalled();
			return { navigated: navigateTree.mock.calls, statuses };
		};
		const full = await SessionManager.open(fixture.file, dir.path(), new FullReadStorage(), {
			suppressBreadcrumb: true,
		});
		let expected: TurnActionOutcome;
		try {
			expected = await editLastPrompt(full);
			expect(full.getEntry(expected.navigated[0]![0])).toMatchObject({
				type: "message",
				message: { role: "user", content: "the last request" },
			});
		} finally {
			await full.close();
		}
		expect(expected.statuses).toEqual(["Rewound 1 turn"]);

		await Bun.write(fixture.file, bytes);
		const partial = await SessionManager.open(fixture.file, dir.path(), new FileSessionStorage(), {
			suppressBreadcrumb: true,
		});
		try {
			expect(partial.isHistoryLoaded()).toBe(false);
			// The compaction keeps no entry: the prompt lies before the cut.
			expect(partial.getLoadedBranch().some(entry => entry.id === expected.navigated[0]![0])).toBe(false);
			const fences = SessionManager.historyFenceHits.total;
			expect(await editLastPrompt(partial)).toEqual(expected);
			expect(SessionManager.historyFenceHits.total - fences).toBe(0);
		} finally {
			await partial.close();
		}
	}, 120_000);

	it("does nothing when the session changes while the older entries of a session opened from its newest compaction are read", async () => {
		using dir = TempDir.createSync("@omp-turn-action-switch-");
		const undo = deterministic();
		const fixture = await generateEveryKindSession(dir.path(), { newest: "keeps-none-ended" });
		undo();
		// Another session whose last prompt has the same time: an action that went on after the switch would rewind it.
		const reset = deterministic(REOPEN_IDS);
		const other = SessionManager.create(dir.path(), dir.path(), new FileSessionStorage(), {
			suppressBreadcrumb: true,
		});
		other.appendMessage(user("a prompt of another session"));
		await other.ensureOnDisk();
		const otherFile = other.getSessionFile()!;
		await other.close();
		reset();
		const partial = await SessionManager.open(fixture.file, dir.path(), new FileSessionStorage(), {
			suppressBreadcrumb: true,
		});
		try {
			const read = Promise.withResolvers<void>();
			const readStarted = Promise.withResolvers<void>();
			vi.spyOn(partial, "loadHistory").mockImplementation(() => {
				readStarted.resolve();
				return read.promise;
			});
			const navigateTree = vi.fn(async () => ({ cancelled: false }));
			const showWarning = vi.fn();
			const showError = vi.fn();
			const ctx = {
				sessionManager: partial,
				session: { navigateTree },
				editor: { getText: () => "", pendingImages: [], setDraft: vi.fn(), submit: vi.fn() },
				ui: { requestRender: vi.fn() },
				truncateTranscriptFromMessage: () => false,
				renderInitialMessages: vi.fn(async () => {}),
				reloadTodos: vi.fn(async () => {}),
				showStatus: vi.fn(),
				showWarning,
				showError,
			} as unknown as InteractiveModeContext;

			const running = new SelectorController(ctx).runTurnAction("edit", { role: "user", at: FIXED_NOW });
			await readStarted.promise;
			await partial.setSessionFile(otherFile);
			read.resolve();
			await running;

			expect(navigateTree).not.toHaveBeenCalled();
			expect(showError).not.toHaveBeenCalled();
			expect(showWarning).toHaveBeenCalledWith(
				"The session changed while its older entries were read; the turn action did nothing.",
			);
		} finally {
			await partial.close();
		}
	}, 120_000);
});
