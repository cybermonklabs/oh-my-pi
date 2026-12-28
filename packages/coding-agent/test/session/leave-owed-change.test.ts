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
import { Agent, type AgentOptions } from "@oh-my-pi/pi-agent-core";
import { createMockModel } from "@oh-my-pi/pi-ai/providers/mock";
import { getBundledModel } from "@oh-my-pi/pi-catalog/models";
import { AsyncJobManager } from "@oh-my-pi/pi-coding-agent/async";
import { ModelRegistry } from "@oh-my-pi/pi-coding-agent/config/model-registry";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { AgentRegistry } from "@oh-my-pi/pi-coding-agent/registry/agent-registry";
import { AgentSession } from "@oh-my-pi/pi-coding-agent/session/agent-session";
import type { AuthStorage } from "@oh-my-pi/pi-coding-agent/session/auth-storage";
import { convertToLlm } from "@oh-my-pi/pi-coding-agent/session/messages";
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
	/** Runs as a whole write has landed, before its caller goes on. */
	landed: (() => void) | undefined;

	override async writeLinesAtomic(fpath: string, lines: Iterable<string>, options?: WriteTextAtomicOptions) {
		this.wholeWrites.push(fpath);
		if (fpath === this.full) throw Object.assign(new Error(this.refusal.message), { code: this.refusal.code });
		await super.writeLinesAtomic(fpath, lines, options);
		this.landed?.();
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
	async function stored(end = "", streamFn?: AgentOptions["streamFn"], jobs?: AsyncJobManager): Promise<Left> {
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
			agent: new Agent({ initialState: { model, systemPrompt: ["test"], tools: [] }, convertToLlm, streamFn }),
			sessionManager: manager,
			settings: Settings.isolated(),
			modelRegistry: new ModelRegistry(authStorage, path.join(dir.path(), "models.yml")),
			agentId: "Main",
			asyncJobManager: jobs,
		});
		storage.wholeWrites.length = 0;
		return { session, manager, storage, file, other, question };
	}

	/** Set the first answer to `text`, and write nothing. */
	function changeAnswer(manager: SessionManager, text: string): void {
		const answer = manager.getEntries().find(entry => entry.type === "message" && entry.message.role === "assistant");
		if (!answer) throw new Error("expected an answer");
		manager.updateEntryBody(answer.id, entry => {
			if (entry.type === "message" && entry.message.role === "assistant") {
				entry.message.content = [{ type: "text", text }];
			}
		});
	}

	/** Edit the first answer in place to `text`, its rewrite refused. */
	async function edit({ manager, storage, file }: Left, text: string): Promise<void> {
		changeAnswer(manager, text);
		storage.full = file;
		await expect(manager.rewriteEntries()).rejects.toThrow(storage.refusal.message);
	}

	/** Let the next newSession() refuse at its last step: `meanwhile` runs, and an edit comes up, after its flush. */
	function refuseLastStep(left: Left, meanwhile?: () => void): void {
		const flush = left.manager.flush.bind(left.manager);
		vi.spyOn(left.manager, "flush").mockImplementationOnce(async options => {
			await flush(options);
			meanwhile?.();
			await edit(left, "edited after the flush");
		});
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

	for (const { way, leave } of WAYS.slice(0, 2)) {
		for (const refusedBy of ["an edit it owed before", "the last step"] as const) {
			it(`goes on whole after ${refusedBy} made ${way} refuse to leave it, and is left later`, async () => {
				const model = createMockModel({ handler: () => ({ content: ["the model goes on"] }) });
				const left = await stored("", model.stream);
				const { session, manager } = left;
				session.agent.replaceMessages(manager.buildSessionContext().messages);
				if (refusedBy === "an edit it owed before") await edit(left, "edited in place");
				else if (way === "switchSession()")
					vi.spyOn(manager, "setSessionFile").mockRejectedValueOnce(new Error("the store is away"));
				else refuseLastStep(left);
				const refused = await tryToLeave(left, leave);

				const shown: string[] = [];
				const textOf = (message: object): string => {
					const content = "content" in message ? message.content : undefined;
					if (typeof content === "string") return content;
					return Array.isArray(content) ? content.map(part => part.text ?? "").join("") : "";
				};
				session.subscribe(event => {
					if (event.type === "message_end") shown.push(textOf(event.message));
				});
				await session.prompt("the person goes on");
				await manager.flush({ leavesChange: true });
				const file = fs.readFileSync(left.file, "utf8");
				const out = [await tryToLeave(left, WAYS[0]!.leave), await tryToLeave(left, WAYS[0]!.leave)];
				expect({
					stayed: refused.endsWith(", stayed"),
					// A failed save adds a notice of its own, to the request and to what is shown.
					modelGot: model.calls.map(({ context }) =>
						context.messages.map(textOf).filter(text => !text.startsWith("Session persistence failed.")),
					),
					shown: shown.filter(text => text.endsWith("goes on")),
					stored: ["the person goes on", "the model goes on"].map(text => file.includes(text)),
					out: out.at(-1),
				}).toEqual({
					stayed: true,
					modelGot: [
						[
							"the first question",
							expect.any(String),
							"the second question",
							"the second answer",
							"the person goes on",
						],
					],
					shown: ["the person goes on", "the model goes on"],
					stored: [true, true],
					out: "resolved, left",
				});
			});
		}
	}

	it("is left by the second newSession(), which logs the loss once, when the last step of the first refused it", async () => {
		const left = await stored();
		refuseLastStep(left);
		const warned = vi.spyOn(logger, "warn");
		const { leave } = WAYS[0]!;
		const calls = [await tryToLeave(left, leave), await tryToLeave(left, leave)];
		const losses = warned.mock.calls.filter(([message]) => message.startsWith("Left a session without"));
		expect({ calls, losses: losses.length }).toEqual({ calls: [REFUSED, "resolved, left"], losses: 1 });
	});

	for (const ends of ["while newSession() asks", "after the refusal"] as const) {
		it(`keeps its connection, its queued message and the result of a job that ends ${ends}, when the last step refuses`, async () => {
			const model = createMockModel({ handler: () => ({ content: ["the model goes on"] }) });
			const jobs = new AsyncJobManager({});
			const left = await stored("", model.stream, jobs);
			const { session, manager } = left;
			session.agent.replaceMessages(manager.buildSessionContext().messages);
			const end = Promise.withResolvers<string>();
			const job = jobs.register("bash", "a running command", () => end.promise, { ownerId: "Main" });
			const closed = vi.fn();
			session.providerSessionState.set("a connection", { close: closed });
			session.agent.followUp({ role: "user", content: "queued by the person", timestamp: 3 });
			const finish = () => end.resolve("the command ends");
			refuseLastStep(left, ends === "while newSession() asks" ? finish : undefined);
			const refused = await tryToLeave(left, WAYS[0]!.leave);
			const status = jobs.getJob(job)?.status;
			const askedByAbort = model.calls.length;
			finish();
			await jobs.drainDeliveries({ timeoutMs: 5_000 });
			await session.waitForIdle();
			const sent = JSON.stringify(model.calls.at(-1)?.context.messages ?? []);
			expect({
				refused,
				status,
				askedByAbort,
				closed: closed.mock.calls.length,
				sent: ["the first question", "queued by the person", "the command ends"].map(
					text => sent.split(text).length - 1,
				),
			}).toEqual({
				refused: REFUSED,
				status: ends === "after the refusal" ? "running" : "completed",
				askedByAbort: 0,
				closed: 0,
				sent: [1, 1, 1],
			});
		});
	}

	/** Run `step` in each of the next `count` microtasks. */
	async function eachMicrotask(count: number, step: (index: number) => void): Promise<void> {
		for (let index = 0; index < count; index++) {
			step(index);
			await Promise.resolve();
		}
	}

	it("puts nothing of its jobs into the session newSession() starts, in whichever microtask of the leaving they end", async () => {
		const model = createMockModel({ handler: () => ({ content: ["a fresh answer"] }) });
		const jobs = new AsyncJobManager({ maxRunningJobs: () => 0 });
		const left = await stored("", model.stream, jobs);
		const { session, manager, storage } = left;
		await edit(left, "edited in place");
		storage.full = undefined;
		const endedAborted = new Set<boolean>();
		const ends = Array.from({ length: 60 }, () => Promise.withResolvers<string>());
		for (const end of ends) {
			jobs.register(
				"bash",
				"JOB-TEXT of the label",
				async ({ signal, reportProgress }) => {
					await reportProgress("JOB-TEXT so far");
					const text = await end.promise;
					endedAborted.add(signal.aborted);
					return text;
				},
				{ ownerId: "Main" },
			);
		}
		let sweep: Promise<void> | undefined;
		// The write of the owed edit is the last step that can refuse.
		storage.landed = () => {
			storage.landed = undefined;
			sweep = eachMicrotask(ends.length, index => ends[index]?.resolve("JOB-TEXT of the result"));
		};
		const outcome = await tryToLeave(left, WAYS[0]!.leave);
		await sweep;
		await jobs.waitForAll();
		await jobs.drainDeliveries({ timeoutMs: 5_000 });
		await session.prompt("a fresh turn");
		await session.waitForIdle();
		await manager.flush();
		const file = manager.getSessionFile() ?? "";
		expect({
			outcome,
			endedAborted: [...endedAborted].sort(),
			asked: model.calls.length,
			inFile: fs.readFileSync(file, "utf8").includes("JOB-TEXT"),
			inContext: JSON.stringify(session.agent.state.messages).includes("JOB-TEXT"),
			inRequest: JSON.stringify(model.calls.map(call => call.context)).includes("JOB-TEXT"),
		}).toEqual({
			outcome: "resolved, left",
			endedAborted: [false, true],
			asked: 1,
			inFile: false,
			inContext: false,
			inRequest: false,
		});
	});

	it("leaves out no edit that comes up while newSession() leaves, in whichever microtask", async () => {
		const kept: string[] = [];
		for (let at = 0; at < 24; at++) {
			const left = await stored();
			await edit(left, "edited in place");
			left.storage.full = undefined;
			let edited = false;
			left.storage.landed = () => {
				left.storage.landed = undefined;
				void eachMicrotask(at + 1, index => {
					if (index !== at || left.manager.getSessionFile() !== left.file) return;
					edited = true;
					changeAnswer(left.manager, "edited again");
					left.manager.rewriteEntries().catch(() => {});
				});
			};
			const outcome = await tryToLeave(left, WAYS[0]!.leave);
			const inFile = fs.readFileSync(left.file, "utf8").includes("edited again");
			kept.push(!edited ? "too late" : inFile ? "stored" : outcome === "resolved, left" ? "lost" : "refused");
			await session?.dispose();
		}
		// An edit during the owed write makes the call refuse, and one after it is written too, or meets the next session.
		expect(new Set(kept)).toEqual(new Set(["refused", "stored", "too late"]));
	});

	it("keeps its queued messages when a branch of a side question is refused", async () => {
		const left = await stored();
		const { session, manager } = left;
		await edit(left, "edited in place");
		session.agent.followUp({ role: "user", content: "queued by the person", timestamp: 3 });
		const refused = await tryToLeave(left, () =>
			session.branchFromBtw(
				"a side question",
				assistant("a side answer"),
				manager.getLeafId() ?? "",
				manager.getSessionId(),
			),
		);
		expect({ refused, queued: session.agent.peekFollowUpQueue().length }).toEqual({ refused: REFUSED, queued: 1 });
	});
});
