/**
 * A session left for another one while it owes an in-place edit whose rewrite the store refused: a full disk, or a store
 * that is away. Nothing writes a session once it is left, so each way out tries the whole write once more. When it is
 * refused again the session is not left: a second `newSession()` for the same unsaved state leaves it, and a switch, a
 * fork and a branch refuse until the edit is stored, as each does for entries that cannot be saved. A session that owes
 * nothing, or only the rewrite its load owes, is left at once with no whole write.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "bun:test";
import * as fs from "node:fs";
import * as path from "node:path";
import { Agent } from "@oh-my-pi/pi-agent-core";
import { getBundledModel } from "@oh-my-pi/pi-catalog/models";
import { AsyncJobManager } from "@oh-my-pi/pi-coding-agent/async";
import { ModelRegistry } from "@oh-my-pi/pi-coding-agent/config/model-registry";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { AgentRegistry } from "@oh-my-pi/pi-coding-agent/registry/agent-registry";
import { AgentSession } from "@oh-my-pi/pi-coding-agent/session/agent-session";
import type { AuthStorage } from "@oh-my-pi/pi-coding-agent/session/auth-storage";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import { FileSessionStorage, type WriteTextAtomicOptions } from "@oh-my-pi/pi-coding-agent/session/session-storage";
import { logger, TempDir } from "@oh-my-pi/pi-utils";
import { createInMemoryAuthStorage } from "../helpers/agent-session-setup";
import { assistant } from "../helpers/refusing-session-stores";

const DISK_FULL = { message: "ENOSPC: the disk is full", code: "ENOSPC" };
const STORE_AWAY = { message: "Failed to connect", code: "ERR_POSTGRES_CONNECTION_REFUSED" };

/** File storage that refuses every whole write of `full` with `refusal`, and records the path of each. */
class FullDisk extends FileSessionStorage {
	full: string | undefined;
	refusal = DISK_FULL;
	readonly wholeWrites: string[] = [];

	override async writeLinesAtomic(fpath: string, lines: Iterable<string>, options?: WriteTextAtomicOptions) {
		this.wholeWrites.push(fpath);
		if (fpath === this.full) throw Object.assign(new Error(this.refusal.message), { code: this.refusal.code });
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
	/** The second question's entry. */
	question: string;
}

const WAYS: Array<{ way: string; leave: (left: Left) => Promise<unknown>; secondCallLeaves: boolean }> = [
	{ way: "newSession()", leave: ({ session }) => session.newSession(), secondCallLeaves: true },
	{ way: "switchSession()", leave: ({ session, other }) => session.switchSession(other), secondCallLeaves: false },
	{ way: "fork()", leave: ({ session }) => session.fork(), secondCallLeaves: false },
	{ way: "branch()", leave: ({ session, question }) => session.branch(question), secondCallLeaves: false },
];

/** What a refused way out says: what is not saved, why, and how to leave all the same. */
const refusedFor = ({ message }: typeof DISK_FULL): string =>
	`The session holds an edit that is not saved (${message}), so it was not left. ` +
	"/new leaves it without that edit when it is asked a second time., stayed";
const REFUSED = refusedFor(DISK_FULL);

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
		first.appendMessage({ role: "user", content: "the first question", timestamp: 1 });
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
		return { session, manager, storage, file, other, question };
	}

	/** Edit the first answer in place to `text`, its rewrite refused. */
	async function edit({ manager, storage, file }: Left, text: string): Promise<void> {
		const answer = manager.getEntries().find(entry => entry.type === "message" && entry.message.role === "assistant");
		if (!answer) throw new Error("expected an answer");
		manager.updateEntryBody(answer.id, entry => {
			if (entry.type === "message" && entry.message.role === "assistant") {
				entry.message.content = [{ type: "text", text }];
			}
		});
		storage.full = file;
		await expect(manager.rewriteEntries()).rejects.toThrow(storage.refusal.message);
	}

	/** Leave by `leave`: how the call ended, and whether the manager holds another session after it. */
	async function tryToLeave(left: Left, leave: (left: Left) => Promise<unknown>): Promise<string> {
		const call = await leave(left).then(
			() => "resolved",
			(error: unknown) => (error instanceof Error ? error.message : String(error)),
		);
		return `${call}, ${left.manager.getSessionFile() === left.file ? "stayed" : "left"}`;
	}

	for (const { way, leave, secondCallLeaves } of WAYS) {
		for (const { store, refusal } of [
			{ store: "the disk refuses the edit it owes", refusal: DISK_FULL },
			{ store: "the store of the edit it owes is away", refusal: STORE_AWAY },
		]) {
			it(`is not left by ${way} while ${store}${secondCallLeaves ? ", and is by a second call, which logs the loss once" : ""}`, async () => {
				const left = await stored();
				left.storage.refusal = refusal;
				await edit(left, "edited in place");
				const warned = vi.spyOn(logger, "warn");
				const first = await tryToLeave(left, leave);
				const unsaved = left.manager.holdsUnsavedChange();
				const second = await tryToLeave(left, leave);
				// Whatever refused, /new still gets the user out.
				const out = [];
				if (!secondCallLeaves)
					for (let call = 0; call < 2; call++) out.push(await tryToLeave(left, WAYS[0]!.leave));
				const losses = warned.mock.calls.filter(([message]) => message.startsWith("Left a session without"));
				const refused = refusedFor(refusal);
				expect({ first, unsaved, second, out, losses: losses.map(([, context]) => context) }).toEqual({
					first: refused,
					unsaved: true,
					second: secondCallLeaves ? "resolved, left" : refused,
					out: secondCallLeaves ? [] : [refused, "resolved, left"],
					losses: [expect.objectContaining({ sessionFile: left.file, entries: 0, edit: true })],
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
					owedNothing: left.manager.captureState().owedNothing,
					outcome: await tryToLeave(left, leave),
					wholeWrites: left.storage.wholeWrites.filter(written => written === left.file).length,
					unchanged: fs.readFileSync(left.file, "utf8") === before,
				}).toEqual({ owedNothing: end === "", outcome: "resolved, left", wholeWrites: 0, unchanged: true });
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
