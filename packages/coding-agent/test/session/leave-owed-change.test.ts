/**
 * A session left for another one while it owes an in-place edit whose rewrite the store refused. Nothing writes a
 * session once it is left, so each way out tries the whole write once more. When it is refused again, the session is not
 * left, and the person is told why and what to do: the same call again leaves without the edit, and the log names it. A
 * session that owes nothing, or only the rewrite its load owes, is left at once with no whole write. In plan and goal
 * mode a refused switch adds an entry to the session itself, and the second call leaves there too.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "bun:test";
import * as fs from "node:fs";
import * as path from "node:path";
import { type } from "@oh-my-pi/omptype";
import { Agent, type AgentTool } from "@oh-my-pi/pi-agent-core";
import { getBundledModel } from "@oh-my-pi/pi-catalog/models";
import { AsyncJobManager } from "@oh-my-pi/pi-coding-agent/async";
import { ModelRegistry } from "@oh-my-pi/pi-coding-agent/config/model-registry";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { cfgStartupQuiet } from "@oh-my-pi/pi-coding-agent/modes/settings";
import { AgentRegistry } from "@oh-my-pi/pi-coding-agent/registry/agent-registry";
import { AgentSession } from "@oh-my-pi/pi-coding-agent/session/agent-session";
import type { AuthStorage } from "@oh-my-pi/pi-coding-agent/session/auth-storage";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import { FileSessionStorage, type WriteTextAtomicOptions } from "@oh-my-pi/pi-coding-agent/session/session-storage";
import { logger, TempDir } from "@oh-my-pi/pi-utils";
import { createInMemoryAuthStorage } from "../helpers/agent-session-setup";
import { assistant } from "../helpers/refusing-session-stores";
import { createModeHarness } from "../helpers/tcodingagen19";

/** File storage that refuses every whole write of `full`, as a full disk does, and records the path of each. */
class FullDisk extends FileSessionStorage {
	full: string | undefined;
	readonly wholeWrites: string[] = [];

	override async writeLinesAtomic(fpath: string, lines: Iterable<string>, options?: WriteTextAtomicOptions) {
		this.wholeWrites.push(fpath);
		if (fpath === this.full) throw Object.assign(new Error("ENOSPC: the disk is full"), { code: "ENOSPC" });
		await super.writeLinesAtomic(fpath, lines, options);
	}
}

interface Left {
	session: AgentSession;
	manager: SessionManager;
	storage: FullDisk;
	/** The file of the session that is left. */
	file: string;
	/** Another session's file. */
	other: string;
	/** The entry of the first question. */
	firstQuestion: string;
	/** The entry of the second question. */
	question: string;
}

const WAYS: Array<{ way: string; leave: (left: Left) => Promise<unknown> }> = [
	{ way: "newSession()", leave: ({ session }) => session.newSession() },
	{ way: "switchSession()", leave: ({ session, other }) => session.switchSession(other) },
	{ way: "fork()", leave: ({ session }) => session.fork() },
	{ way: "branch()", leave: ({ session, question }) => session.branch(question) },
	{ way: "branch() at the first question", leave: ({ session, firstQuestion }) => session.branch(firstQuestion) },
];

/** Edit the first answer of `manager`'s session in place to `text`, its rewrite refused by the disk. */
async function refusedEdit(manager: SessionManager, text: string): Promise<void> {
	const answer = manager.getEntries().find(entry => entry.type === "message" && entry.message.role === "assistant");
	if (!answer) throw new Error("expected an answer");
	manager.updateEntryBody(answer.id, entry => {
		if (entry.type === "message" && entry.message.role === "assistant") {
			entry.message.content = [{ type: "text", text }];
		}
	});
	await expect(manager.rewriteEntries()).rejects.toThrow("ENOSPC");
}

/** How `leave` ended, and whether `manager` holds another session than that of `file` after it. */
async function outcome(manager: SessionManager, file: string, leave: Promise<unknown>): Promise<string> {
	const call = await leave.then(
		() => "resolved",
		(error: unknown) => (error instanceof Error ? error.message : String(error)),
	);
	return `${call}, ${manager.getSessionFile() === file ? "stayed" : "left"}`;
}

/** What the person reads when a way out is refused: that the session goes on, why, and what the same call again does. */
const REFUSED =
	"This session was not left, because a change to it could not be saved (ENOSPC: the disk is full). " +
	"Repeat the command: it tries to save the change once more, and then leaves either way., stayed";

describe("a session left for another one", () => {
	let dir: TempDir;
	let authStorage: AuthStorage;
	let session: AgentSession | undefined;

	beforeEach(() => {
		dir = TempDir.createSync("@omp-leave-owed-change-");
		authStorage = createInMemoryAuthStorage();
		authStorage.keys.setRuntime("anthropic", "runtime-key");
		AgentRegistry.resetGlobalForTests();
	});

	afterEach(async () => {
		vi.restoreAllMocks();
		await session?.dispose().catch(() => {});
		session = undefined;
		AgentRegistry.resetGlobalForTests();
		AsyncJobManager.resetForTests();
		authStorage.close();
		dir.removeSync();
	});

	/** A stored session of two questions and answers, reopened after `end` was added to its file. */
	async function stored(end = ""): Promise<Left> {
		const storage = new FullDisk();
		const sessions = dir.join("sessions");
		const first = SessionManager.create(dir.path(), sessions, storage, { suppressBreadcrumb: true });
		const firstQuestion = first.appendMessage({ role: "user", content: "the first question", timestamp: 1 });
		first.appendMessage(assistant("the first answer"));
		const question = first.appendMessage({ role: "user", content: "the second question", timestamp: 2 });
		first.appendMessage(assistant("the second answer"));
		await first.close();
		const file = first.getSessionFile();
		const next = SessionManager.create(dir.path(), sessions, storage, { suppressBreadcrumb: true });
		await next.ensureOnDisk();
		await next.close();
		const other = next.getSessionFile();
		if (!file || !other) throw new Error("expected two session files");
		fs.appendFileSync(file, end);
		const manager = await SessionManager.open(file, sessions, storage, { suppressBreadcrumb: true });
		const model = getBundledModel("anthropic", "claude-sonnet-4-5");
		if (!model) throw new Error("expected the bundled model");
		session = new AgentSession({
			agent: new Agent({ initialState: { model, systemPrompt: ["test"], tools: [] } }),
			sessionManager: manager,
			settings: Settings.isolated(),
			modelRegistry: new ModelRegistry(authStorage, path.join(dir.path(), "models.yml")),
			agentId: "Main",
		});
		storage.wholeWrites.length = 0;
		return { session, manager, storage, file, other, firstQuestion, question };
	}

	/** Edit the first answer in place to `text`, its rewrite refused by the full disk. */
	async function edit({ manager, storage, file }: Left, text: string): Promise<void> {
		storage.full = file;
		await refusedEdit(manager, text);
	}

	/** Leave by `leave`: how the call ended, and whether the manager holds another session after it. */
	function tryToLeave(left: Left, leave: (left: Left) => Promise<unknown>): Promise<string> {
		return outcome(left.manager, left.file, leave(left));
	}

	for (const { way, leave } of WAYS) {
		for (const { load, end } of [
			{ load: "", end: "" },
			{ load: ", also when its load owes a rewrite", end: '{"type":"message","id":"torn"' },
		]) {
			it(`is not left by ${way} while the disk refuses the edit it owes, and is by a second call, which logs the loss once${load}`, async () => {
				const left = await stored(end);
				await edit(left, "edited in place");
				const warned = vi.spyOn(logger, "warn");
				const calls = [await tryToLeave(left, leave), await tryToLeave(left, leave)];
				const losses = warned.mock.calls.filter(([message]) => message.startsWith("Left a session without"));
				expect({ calls, losses: losses.map(([, context]) => context) }).toEqual({
					calls: [REFUSED, "resolved, left"],
					losses: [expect.objectContaining({ sessionFile: left.file })],
				});
			});
		}

		it(`stores the edit it owes when ${way} leaves it and the disk takes the write`, async () => {
			const left = await stored();
			await edit(left, "edited in place");
			left.storage.full = undefined;
			expect({
				outcome: await tryToLeave(left, leave),
				edited: fs.readFileSync(left.file, "utf8").includes("edited in place"),
			}).toEqual({ outcome: "resolved, left", edited: true });
		});

		for (const { owes, end } of [
			{ owes: "nothing", end: "" },
			{ owes: "only the rewrite its load owes", end: '{"type":"message","id":"torn"' },
		]) {
			it(`is left at once by ${way}, with no whole write, when it owes ${owes}`, async () => {
				const left = await stored(end);
				const before = fs.readFileSync(left.file, "utf8");
				left.storage.full = left.file;
				expect({
					outcome: await tryToLeave(left, leave),
					wholeWrites: left.storage.wholeWrites.filter(written => written === left.file).length,
					unchanged: fs.readFileSync(left.file, "utf8") === before,
				}).toEqual({ outcome: "resolved, left", wholeWrites: 0, unchanged: true });
			});
		}
	}

	it("refuses newSession() again after another edit, which is a new unsaved state", async () => {
		const left = await stored();
		const { leave } = WAYS[0]!;
		await edit(left, "edited in place");
		const first = await tryToLeave(left, leave);
		await edit(left, "edited again");
		const afterEdit = await tryToLeave(left, leave);
		const again = await tryToLeave(left, leave);
		expect({ first, afterEdit, again }).toEqual({
			first: REFUSED,
			afterEdit: REFUSED,
			again: "resolved, left",
		});
	});
});

describe("a session left for another one in a mode", () => {
	const read: AgentTool = {
		name: "read",
		label: "read",
		description: "Fake read",
		parameters: type({}),
		execute: async () => ({ content: [{ type: "text", text: "ok" }] }),
	};

	afterEach(() => vi.restoreAllMocks());

	for (const mode of ["plan", "goal"] as const) {
		it(`is left by a second switchSession() in ${mode} mode when the disk refuses the edit it owes`, async () => {
			const harness = await createModeHarness({
				setup: ({ authStorage }) => {
					cfgStartupQuiet.set(Settings.instance, true);
					authStorage.keys.setRuntime("anthropic", "runtime-key");
				},
				session: ({ modelRegistry }) => ({
					agent: new Agent({
						initialState: {
							model: modelRegistry.find("anthropic", "claude-sonnet-4-5"),
							systemPrompt: ["test"],
							tools: [read],
						},
					}),
					settings: Settings.isolated(),
					toolRegistry: new Map([[read.name, read]]),
					builtInToolNames: new Set([read.name]),
					rebuildSystemPrompt: async () => ({ systemPrompt: ["test"] }),
				}),
			});
			try {
				const { session } = harness;
				const manager = session.sessionManager;
				await harness.mode.init({ suppressWelcomeIntro: true });
				const next = SessionManager.create(harness.dir, path.join(harness.dir, "other"));
				await next.ensureOnDisk();
				await next.close();
				manager.appendMessage({ role: "user", content: "the first question", timestamp: 1 });
				manager.appendMessage(assistant("the first answer"));
				if (mode === "plan") await harness.mode.handlePlanModeCommand();
				if (mode === "goal") await session.goalRuntime.createGoal({ objective: "ship" });
				await manager.flush();
				const file = manager.getSessionFile();
				const other = next.getSessionFile();
				if (!file || !other) throw new Error("expected two session files");

				const { writeLinesAtomic } = FileSessionStorage.prototype;
				vi.spyOn(FileSessionStorage.prototype, "writeLinesAtomic").mockImplementation(async function (
					this: FileSessionStorage,
					...args
				) {
					if (args[0] === file) throw Object.assign(new Error("ENOSPC: the disk is full"), { code: "ENOSPC" });
					await writeLinesAtomic.apply(this, args);
				});
				await refusedEdit(manager, "edited in place");
				const calls: string[] = [];
				for (let call = 0; call < 2; call++) {
					// The goal's clock counts whole seconds: each call then has time of its own to store.
					if (mode === "goal") await Bun.sleep(1_100);
					calls.push(await outcome(manager, file, session.switchSession(other)));
				}
				expect({ calls, now: manager.getSessionFile() }).toEqual({
					calls: [REFUSED, "resolved, left"],
					now: other,
				});
			} finally {
				await harness.dispose();
			}
		}, 30_000);
	}
});
