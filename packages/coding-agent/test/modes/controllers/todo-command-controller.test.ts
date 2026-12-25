import { afterEach, describe, expect, it, type Mock, setSystemTime, vi } from "bun:test";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { TodoCommandController } from "@oh-my-pi/pi-coding-agent/modes/controllers/todo-command-controller";
import type { InteractiveModeContext } from "@oh-my-pi/pi-coding-agent/modes/types";
import {
	type CompactionEntry,
	type SessionEntry,
	USER_TODO_EDIT_CUSTOM_TYPE,
} from "@oh-my-pi/pi-coding-agent/session/session-entries";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import { FileSessionStorage } from "@oh-my-pi/pi-coding-agent/session/session-storage";
import { TODO_SESSION_CHANGED } from "@oh-my-pi/pi-coding-agent/slash-commands/helpers/todo";
import { todoReducer } from "@oh-my-pi/pi-coding-agent/tools/todo";
import { type TodoPhase } from "@oh-my-pi/pi-tui/tools/todo";
import { removeWithRetries, TempDir } from "@oh-my-pi/pi-utils";
import { captureHistoryFailureSink } from "../../helpers/history-failure";
import {
	deterministic,
	type EveryKindSession,
	FullReadStorage,
	generateEveryKindSession,
	openAgentSession,
	openFullReference,
	REOPEN_IDS,
} from "../../session/resume-tail-fixture";

function createContext(cwd: string, phases: TodoPhase[]): InteractiveModeContext {
	return {
		agent: {
			appendMessage: vi.fn(),
		},
		session: {
			getTodoPhases: () => phases,
			commitTodoPhases: vi.fn(),
		},
		sessionManager: {
			appendMessage: vi.fn(),
			getBranch: () => [],
			getCwd: () => cwd,
			getSessionId: () => "session-1",
		},
		setTodos: vi.fn(),
		showError: vi.fn(),
		showStatus: vi.fn(),
		showWarning: vi.fn(),
	} as unknown as InteractiveModeContext;
}

/** The to-do writes among `entries`: a user's edit of the list, and the reminder that tells the model of it. */
function todoWrites(entries: readonly SessionEntry[]): SessionEntry[] {
	return entries.filter(
		entry =>
			(entry.type === "custom" && entry.customType === USER_TODO_EDIT_CUSTOM_TYPE) ||
			(entry.type === "message" && entry.message.role === "developer"),
	);
}

/** How many to-do writes the session file at `file` holds. */
async function fileTodoWrites(file: string): Promise<number> {
	const lines = (await Bun.file(file).text()).split("\n").filter(line => line.startsWith("{"));
	return todoWrites(lines.map(line => JSON.parse(line) as SessionEntry)).length;
}

describe("TodoCommandController", () => {
	let tempRoot = "";

	afterEach(async () => {
		if (tempRoot) await removeWithRetries(tempRoot);
		tempRoot = "";
	});

	it("exports the default TODO.md under the active session cwd", async () => {
		tempRoot = await fs.mkdtemp(path.join(os.tmpdir(), "pi-tui-todo-export-"));
		const phases: TodoPhase[] = [{ name: "Work", tasks: [{ content: "Ship it", status: "pending" }] }];
		const ctx = createContext(tempRoot, phases);
		const controller = new TodoCommandController(ctx);

		await controller.handleTodoCommand("export");

		const target = path.join(tempRoot, "TODO.md");
		expect(await fs.readFile(target, "utf8")).toBe("# Work\n- [ ] Ship it\n");
		expect(ctx.showStatus).toHaveBeenCalledWith(`Wrote todos to ${target}`);
		expect(ctx.showError).not.toHaveBeenCalled();
	});

	it("exports a quoted path with spaces", async () => {
		tempRoot = await fs.mkdtemp(path.join(os.tmpdir(), "pi-tui-todo-export-quoted-"));
		const phases: TodoPhase[] = [{ name: "Work", tasks: [{ content: "Ship it", status: "pending" }] }];
		const target = path.join(tempRoot, "todo file.md");
		const ctx = createContext(tempRoot, phases);
		const controller = new TodoCommandController(ctx);

		await controller.handleTodoCommand(`export "${target}"`);

		expect(await fs.readFile(target, "utf8")).toBe("# Work\n- [ ] Ship it\n");
		expect(ctx.showStatus).toHaveBeenCalledWith(`Wrote todos to ${target}`);
		expect(ctx.showError).not.toHaveBeenCalled();
	});

	it("imports the default TODO.md under the active session cwd", async () => {
		tempRoot = await fs.mkdtemp(path.join(os.tmpdir(), "pi-tui-todo-import-"));
		const target = path.join(tempRoot, "TODO.md");
		await fs.writeFile(target, "# Imported\n- [ ] From cwd\n", "utf8");
		const ctx = createContext(tempRoot, []);
		const controller = new TodoCommandController(ctx);

		await controller.handleTodoCommand("import");

		const expected: TodoPhase[] = [{ name: "Imported", tasks: [{ content: "From cwd", status: "in_progress" }] }];
		expect(ctx.session.commitTodoPhases).toHaveBeenCalledWith(expected);
		expect(ctx.setTodos).toHaveBeenCalledWith(expected);
		expect(ctx.agent.appendMessage).toHaveBeenCalledWith(expect.objectContaining({ role: "developer" }));
		expect(ctx.sessionManager.appendMessage).toHaveBeenCalledWith(expect.objectContaining({ role: "developer" }));
		expect(ctx.showStatus).toHaveBeenCalledWith(`Imported 1 phase(s), 1 task(s) from ${target}.`);
		expect(ctx.showError).not.toHaveBeenCalled();
	});

	it("imports a quoted path with spaces", async () => {
		tempRoot = await fs.mkdtemp(path.join(os.tmpdir(), "pi-tui-todo-import-quoted-"));
		const target = path.join(tempRoot, "todo file.md");
		await fs.writeFile(target, "# Quoted\n- [ ] From quoted path\n", "utf8");
		const ctx = createContext(tempRoot, []);
		const controller = new TodoCommandController(ctx);

		await controller.handleTodoCommand(`import "${target}"`);

		const expected: TodoPhase[] = [
			{ name: "Quoted", tasks: [{ content: "From quoted path", status: "in_progress" }] },
		];
		expect(ctx.session.commitTodoPhases).toHaveBeenCalledWith(expected);
		expect(ctx.showStatus).toHaveBeenCalledWith(`Imported 1 phase(s), 1 task(s) from ${target}.`);
		expect(ctx.showError).not.toHaveBeenCalled();
	});

	it("reports import parse errors without committing", async () => {
		tempRoot = await fs.mkdtemp(path.join(os.tmpdir(), "pi-tui-todo-import-invalid-"));
		const target = path.join(tempRoot, "TODO.md");
		await fs.writeFile(target, "# Imported\nnot a todo\n", "utf8");
		const ctx = createContext(tempRoot, []);
		const controller = new TodoCommandController(ctx);

		await controller.handleTodoCommand("import");

		expect(ctx.showError).toHaveBeenCalledWith(expect.stringContaining(`Could not parse ${target}:`));
		expect(ctx.session.commitTodoPhases).not.toHaveBeenCalled();
		expect(ctx.setTodos).not.toHaveBeenCalled();
	});

	it("reports invalid internal-scheme import paths without committing", async () => {
		tempRoot = await fs.mkdtemp(path.join(os.tmpdir(), "pi-tui-todo-import-scheme-"));
		const ctx = createContext(tempRoot, []);
		const controller = new TodoCommandController(ctx);

		await controller.handleTodoCommand("import artifact://todo");

		expect(ctx.showError).toHaveBeenCalledWith(expect.stringContaining("Failed to read todos:"));
		expect(ctx.showError).toHaveBeenCalledWith(expect.stringContaining("internal scheme"));
		expect(ctx.session.commitTodoPhases).not.toHaveBeenCalled();
		expect(ctx.setTodos).not.toHaveBeenCalled();
	});

	it("reports invalid internal-scheme export paths", async () => {
		tempRoot = await fs.mkdtemp(path.join(os.tmpdir(), "pi-tui-todo-export-invalid-"));
		const phases: TodoPhase[] = [{ name: "Work", tasks: [{ content: "Ship it", status: "pending" }] }];
		const ctx = createContext(tempRoot, phases);
		const controller = new TodoCommandController(ctx);

		await controller.handleTodoCommand("export artifact://todo");

		expect(ctx.showError).toHaveBeenCalledWith(expect.stringContaining("Failed to write todos:"));
		expect(ctx.showError).toHaveBeenCalledWith(expect.stringContaining("internal scheme"));
	});

	function reminderTextFrom(ctx: InteractiveModeContext): string {
		const appendMessage = ctx.agent.appendMessage as unknown as Mock<(message: unknown) => void>;
		const message = appendMessage.mock.calls[0][0] as { content: Array<{ text: string }> };
		return message.content[0].text;
	}

	it("tells the model not to recreate the list after /todo rm (all)", async () => {
		tempRoot = await fs.mkdtemp(path.join(os.tmpdir(), "pi-tui-todo-rm-all-"));
		const phases: TodoPhase[] = [
			{ name: "Foundation", tasks: [{ content: "Scaffold crate", status: "in_progress" }] },
		];
		const ctx = createContext(tempRoot, phases);
		const controller = new TodoCommandController(ctx);

		await controller.handleTodoCommand("rm");

		expect(ctx.agent.appendMessage).toHaveBeenCalledTimes(1);
		const text = reminderTextFrom(ctx);
		expect(text).toContain("intentionally cleared the todo list");
		expect(text).toMatch(/Do NOT recreate/i);
	});

	it("tells the model not to re-add a removed phase after /todo rm <phase>", async () => {
		tempRoot = await fs.mkdtemp(path.join(os.tmpdir(), "pi-tui-todo-rm-phase-"));
		const phases: TodoPhase[] = [
			{ name: "Foundation", tasks: [{ content: "Scaffold crate", status: "completed" }] },
			{ name: "Auth", tasks: [{ content: "Port credential store", status: "pending" }] },
		];
		const ctx = createContext(tempRoot, phases);
		const controller = new TodoCommandController(ctx);

		await controller.handleTodoCommand("rm Auth");

		expect(reminderTextFrom(ctx)).toMatch(/Do NOT re-add them/i);
	});

	it("keeps status-mutation reminders neutral (no do-not-recreate directive)", async () => {
		tempRoot = await fs.mkdtemp(path.join(os.tmpdir(), "pi-tui-todo-done-"));
		const phases: TodoPhase[] = [
			{ name: "Foundation", tasks: [{ content: "Scaffold crate", status: "in_progress" }] },
		];
		const ctx = createContext(tempRoot, phases);
		const controller = new TodoCommandController(ctx);

		await controller.handleTodoCommand("done");

		expect(reminderTextFrom(ctx)).not.toMatch(/Do NOT/i);
	});

	/** What `/todo` shows through the controller over `sessionManager`. */
	async function showTodos(cwd: string, sessionManager: SessionManager): Promise<unknown[][]> {
		const ctx = { ...createContext(cwd, []), sessionManager } as InteractiveModeContext;
		await new TodoCommandController(ctx).handleTodoCommand("");
		expect(ctx.showError).not.toHaveBeenCalled();
		return (ctx.showStatus as unknown as Mock<(text: string) => void>).mock.calls;
	}

	/**
	 * A session whose newest compaction keeps no entry, so its newest to-do snapshot lies before the cut, and what
	 * `/todo` shows on its full open.
	 */
	async function todosBeforeCut(dir: string): Promise<{ fixture: EveryKindSession; expected: unknown[][] }> {
		const undo = deterministic();
		const fixture = await generateEveryKindSession(dir, { newest: "keeps-none-ended" });
		const bytes = await Bun.file(fixture.file).bytes();
		undo();
		const full = await openFullReference(fixture.file, dir, bytes);
		const expected = await showTodos(dir, full).finally(() => full.close());
		expect(expected).toEqual([[expect.stringContaining("phase 4")]]);
		return { fixture, expected };
	}

	function openPartial(fixture: EveryKindSession, dir: string): Promise<SessionManager> {
		return SessionManager.open(fixture.file, dir, new FileSessionStorage(), { suppressBreadcrumb: true });
	}

	it("shows the list a full open shows on a session opened from its newest compaction", async () => {
		using dir = TempDir.createSync("@omp-tui-todo-partial-");
		const { fixture, expected } = await todosBeforeCut(dir.path());
		const partial = await openPartial(fixture, dir.path());
		try {
			expect(partial.isHistoryLoaded()).toBe(false);
			const fences = SessionManager.historyFenceHits.total;
			expect(await showTodos(dir.path(), partial)).toEqual(expected);
			expect(SessionManager.historyFenceHits.total - fences).toBe(0);
			expect(partial.isHistoryLoaded()).toBe(false);
		} finally {
			await partial.close();
		}
	}, 120_000);

	it("reads the entries before the cut where the record no longer serves the to-do reducer", async () => {
		using dir = TempDir.createSync("@omp-tui-todo-fence-");
		const { fixture, expected } = await todosBeforeCut(dir.path());
		const partial = await openPartial(fixture, dir.path());
		const sink = captureHistoryFailureSink();
		try {
			expect(partial.isHistoryLoaded()).toBe(false);
			// A clock behind the record's build: no reducer read starts from its stored states.
			const record = (partial.getEntry(fixture.newest) as CompactionEntry).resume!;
			setSystemTime(new Date(record.builtAt - 60 * 60_000));
			const fences = SessionManager.historyFenceHits.total;
			expect(await showTodos(dir.path(), partial)).toEqual(expected);
			expect(SessionManager.historyFenceHits.total - fences).toBe(1);
			expect(partial.isHistoryLoaded()).toBe(true);
			partial.flushHistoryFailures();
			expect(sink.reports).toEqual([]);
		} finally {
			setSystemTime();
			sink.restore();
			await partial.close();
		}
	}, 120_000);

	it("writes no change where the session switches while the entries before the cut are read", async () => {
		using dir = TempDir.createSync("@omp-tui-todo-switch-");
		const { fixture } = await todosBeforeCut(dir.path());
		const partial = await openPartial(fixture, dir.path());
		const load = partial.loadHistory.bind(partial);
		const loading = Promise.withResolvers<void>();
		const released = Promise.withResolvers<void>();
		let held = false;
		vi.spyOn(partial, "loadHistory").mockImplementation(async reason => {
			if (!held) {
				held = true;
				loading.resolve();
				await released.promise;
			}
			return load(reason);
		});
		const sink = captureHistoryFailureSink();
		try {
			// A clock behind the record's build: the to-do reducer's read fences, so the command loads the older entries.
			const record = (partial.getEntry(fixture.newest) as CompactionEntry).resume!;
			setSystemTime(new Date(record.builtAt - 60 * 60_000));
			const oldSessionId = partial.getSessionId();
			const oldWrites = await fileTodoWrites(fixture.file);
			const ctx = { ...createContext(dir.path(), []), sessionManager: partial } as InteractiveModeContext;
			const command = new TodoCommandController(ctx).handleTodoCommand("append Ship the fix");
			await loading.promise;
			await partial.newSession();
			released.resolve();
			await command;

			expect(partial.getSessionId()).not.toBe(oldSessionId);
			expect(todoWrites(partial.getEntries())).toEqual([]);
			expect(await fileTodoWrites(fixture.file)).toBe(oldWrites);
			expect(ctx.session.commitTodoPhases).not.toHaveBeenCalled();
			expect(ctx.setTodos).not.toHaveBeenCalled();
			expect(ctx.agent.appendMessage).not.toHaveBeenCalled();
			expect(ctx.showError).toHaveBeenCalledWith(TODO_SESSION_CHANGED);
			partial.flushHistoryFailures();
			expect(sink.reports).toEqual([]);
		} finally {
			released.resolve();
			setSystemTime();
			sink.restore();
			await partial.close();
		}
	}, 120_000);

	it.each(["full", "partial"] as const)(
		"keeps both tasks of two appends sent at once on a %s open",
		async open => {
			using dir = TempDir.createSync("@omp-tui-todo-concurrent-");
			const undo = deterministic();
			const fixture = await generateEveryKindSession(dir.path(), { newest: "keeps-none-ended" });
			undo();
			const reset = deterministic(REOPEN_IDS);
			const storage = open === "full" ? new FullReadStorage() : new FileSessionStorage();
			const opened = await openAgentSession(fixture.file, dir.path(), storage);
			try {
				expect(opened.manager.isHistoryLoaded()).toBe(open === "full");
				const ctx = {
					...createContext(dir.path(), []),
					session: opened.session,
					sessionManager: opened.manager,
				} as InteractiveModeContext;
				const controller = new TodoCommandController(ctx);
				await Promise.all([
					controller.handleTodoCommand('append "Task A"'),
					controller.handleTodoCommand('append "Task B"'),
				]);

				const held = opened.session.getTodoPhases().flatMap(phase => phase.tasks.map(task => task.content));
				const recorded = opened.manager
					.readReducer(todoReducer, undefined)
					.phases.flatMap(phase => phase.tasks.map(task => task.content));
				expect(held).toEqual(["Task A", "Task B"]);
				expect(recorded).toEqual(["Task A", "Task B"]);
				expect(ctx.showError).not.toHaveBeenCalled();
				expect(opened.manager.isHistoryLoaded()).toBe(open === "full");
			} finally {
				await opened.close();
				reset();
			}
		},
		120_000,
	);
});
