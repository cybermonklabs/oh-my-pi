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
import { SessionAdvisors } from "@oh-my-pi/pi-coding-agent/session/session-advisors";
import { SessionManager, type SessionPersistenceNotice } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import { FileSessionStorage } from "@oh-my-pi/pi-coding-agent/session/session-storage";
import type { SqlSessionStorageAdapter } from "@oh-my-pi/pi-coding-agent/session/sql-session-storage";
import { TempDir } from "@oh-my-pi/pi-utils";
import type { SQL } from "bun";
import { createInMemoryAuthStorage } from "../helpers/agent-session-setup";
import { assistant, installFullDisk, RefusingSqlClient } from "../helpers/refusing-session-stores";
import { LEASE_BACKENDS, openLeaseDb, reserveWrapped, STILL } from "./sql-session-lease-fixture";

interface Left {
	session: AgentSession;
	manager: SessionManager;
	/** The file of the session that is left. */
	file: string;
	/** Another session's file. */
	other: string;
	/** The entry of the first question. */
	firstQuestion: string;
	/** The entry of the second question. */
	question: string;
	/** Has the store refuse an entry of the session, and every write until {@link accept}. */
	refuseEntry(): void;
	accept(): void;
	/** What the store holds of the session that is left, or of the file `of`. */
	content(of?: string): Promise<string>;
	/** What the store held of the session when it was loaded again, torn last line and all. */
	loaded?: string;
}

type Store = "file" | SqlSessionStorageAdapter;
/** The stores, with the URL of each that needs one. */
const STORES: Array<{ store: Store; url?: string; missing: boolean }> = [
	{ store: "file", missing: false },
	...LEASE_BACKENDS.map(({ adapter, url }) => ({ store: adapter, url, missing: !url })),
];
/** From which entry on the store refuses every write. The load of a session with a torn last line owes a whole write. */
type RefusedFrom = "a later entry" | "the first entry" | "the first entry after a load that owes a whole write";
const REFUSALS = STORES.flatMap(each =>
	(["a later entry", "the first entry", "the first entry after a load that owes a whole write"] as const).map(
		refusedFrom => ({ ...each, refusedFrom }),
	),
);

const WAYS: Array<{ way: string; leave: (left: Left) => Promise<unknown> }> = [
	{ way: "newSession()", leave: ({ session }) => session.newSession() },
	{ way: "switchSession()", leave: ({ session, other }) => session.switchSession(other) },
];
const EVERY_WAY: typeof WAYS = [
	...WAYS,
	{ way: "fork()", leave: ({ session }) => session.fork() },
	{ way: "branch()", leave: ({ session, question }) => session.branch(question) },
];

describe("a session that could not be left", () => {
	let dir: TempDir;
	let authStorage: AuthStorage;
	let session: AgentSession | undefined;
	let db: AsyncDisposable | undefined;

	beforeEach(() => {
		dir = TempDir.createSync("@omp-refused-leave-");
		authStorage = createInMemoryAuthStorage();
		authStorage.keys.setRuntime("anthropic", "runtime-key");
		AgentRegistry.resetGlobalForTests();
	});

	afterEach(async () => {
		vi.restoreAllMocks();
		await session?.dispose().catch(() => {});
		session = undefined;
		await db?.[Symbol.asyncDispose]();
		db = undefined;
		AgentRegistry.resetGlobalForTests();
		AsyncJobManager.resetForTests();
		authStorage.close();
		dir.removeSync();
	});

	/** `store`, with what it holds of a file, and a switch that has it refuse every write of `file` or of its server. */
	async function openStore(store: Store, url = "") {
		if (store === "file") {
			let file: string | undefined;
			// The writer that the first entry opens is the one the full disk refuses later.
			const disk = installFullDisk(target => target === file, false);
			return {
				storage: new FileSessionStorage(),
				content: (from: string) => Bun.file(from).text(),
				refuse(refused: boolean, of: string | undefined) {
					file = of;
					disk.full = refused;
				},
			};
		}
		const opened = await openLeaseDb(store, url);
		db = opened;
		let link: RefusingSqlClient | undefined;
		const storage = await opened.open({
			lease: STILL,
			wrap: client => {
				const refusing = new RefusingSqlClient(client as InstanceType<typeof SQL>);
				link = refusing;
				return Object.assign(
					refusing,
					reserveWrapped(client, connection => ({
						unsafe: (query, values) => refusing.unsafe(query, values, connection),
					})),
				);
			},
		});
		return {
			storage,
			content: async (from: string) => (await opened.row(from))?.content ?? "",
			refuse(refused: boolean) {
				if (link) link.refusal = refused ? "read-only" : undefined;
			},
		};
	}

	/**
	 * A session of two questions and answers whose model has them too, stored unless its store refuses every write
	 * from the first entry on (`refusedFrom`).
	 */
	async function stored(
		streamFn?: AgentOptions["streamFn"],
		jobs?: AsyncJobManager,
		{
			store = "file",
			url,
			refusedFrom = "a later entry",
		}: { store?: Store; url?: string; refusedFrom?: RefusedFrom } = {},
	): Promise<Left> {
		const { storage, content, refuse } = await openStore(store, url);
		const sessions = dir.join("sessions");
		const next = SessionManager.create(dir.path(), sessions, storage, { suppressBreadcrumb: true });
		await next.ensureOnDisk();
		await next.close();
		const other = next.getSessionFile();
		let manager = SessionManager.create(dir.path(), sessions, storage, { suppressBreadcrumb: true });
		const file = manager.getSessionFile();
		refuse(refusedFrom === "the first entry", file);
		const firstQuestion = manager.appendMessage({ role: "user", content: "the first question", timestamp: 1 });
		manager.appendMessage(assistant("the first answer"));
		const question = manager.appendMessage({ role: "user", content: "the second question", timestamp: 2 });
		manager.appendMessage(assistant("the second answer"));
		if (refusedFrom === "the first entry") await expect(manager.flush()).rejects.toThrow();
		else await manager.flush();
		const model = getBundledModel("anthropic", "claude-sonnet-4-5");
		if (!model || !file || !other) throw new Error("expected the bundled model and two session files");
		let loaded: string | undefined;
		if (refusedFrom === "the first entry after a load that owes a whole write") {
			await manager.close();
			loaded = `${await storage.readText(file)}{"type":"message","id":"torn"`;
			await storage.writeText(file, loaded);
			await storage.drain();
			manager = await SessionManager.open(file, sessions, storage, { suppressBreadcrumb: true });
		}
		session = new AgentSession({
			agent: new Agent({ initialState: { model, systemPrompt: ["test"], tools: [] }, streamFn }),
			sessionManager: manager,
			settings: Settings.isolated(),
			modelRegistry: new ModelRegistry(authStorage, path.join(dir.path(), "models.yml")),
			agentId: "Main",
			asyncJobManager: jobs,
		});
		session.agent.replaceMessages(manager.buildSessionContext().messages);
		return {
			session,
			manager,
			file,
			other,
			firstQuestion,
			question,
			refuseEntry() {
				refuse(true, file);
				manager.appendMessage({ role: "user", content: "refused by the store", timestamp: 3 });
			},
			accept: () => refuse(false, file),
			content: (of = file) => content(of),
			loaded,
		};
	}

	/** Leave by `leave`: how the call ended, and whether the manager holds another session after it. */
	async function tryToLeave(left: Left, leave: (left: Left) => Promise<unknown>): Promise<string> {
		const call = await leave(left).then(
			() => "resolved",
			(error: unknown) => (error instanceof Error ? error.message : String(error)),
		);
		return `${call}, ${left.manager.getSessionFile() === left.file ? "stayed" : "left"}`;
	}

	for (const { way, leave } of WAYS) {
		for (const refusedBy of ["the first check", "the last step"] as const) {
			// What a /new that fails after its reset leaves behind is in agent-session-reset-window.test.ts.
			if (way === "newSession()" && refusedBy === "the last step") continue;
			it(`goes on whole after ${refusedBy} of ${way} refused to leave it, and is left later`, async () => {
				const model = createMockModel({ handler: () => ({ content: ["the model goes on"] }) });
				const left = await stored(model.stream);
				const { session, manager } = left;
				const away = new Error("the store is away");
				if (refusedBy === "the first check") left.refuseEntry();
				else vi.spyOn(manager, "setSessionFile").mockRejectedValueOnce(away);
				const refused = await tryToLeave(left, leave);
				left.accept();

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
				await manager.flush();
				const file = fs.readFileSync(left.file, "utf8");
				expect({
					stayed: refused.endsWith(", stayed"),
					modelGot: model.calls.map(({ context }) => context.messages.map(textOf)),
					// A failed save adds a notice of its own.
					shown: shown.filter(text => text.endsWith("goes on")),
					stored: ["the person goes on", "the model goes on"].map(text => file.includes(text)),
					later: await tryToLeave(left, leave),
				}).toEqual({
					stayed: true,
					modelGot: [
						[
							"the first question",
							"the first answer",
							"the second question",
							"the second answer",
							"the person goes on",
						],
					],
					shown: ["the person goes on", "the model goes on"],
					stored: [true, true],
					later: "resolved, left",
				});
			});
		}
	}

	for (const { store, url, missing, refusedFrom } of REFUSALS) {
		for (const { way, leave } of EVERY_WAY) {
			for (const back of ["first", "second"] as const) {
				it.skipIf(missing)(
					`stores every entry when the store (${store}), which refused from ${refusedFrom} on, is back before the ${back} ${way}`,
					async () => {
						const left = await stored(undefined, undefined, { store, url, refusedFrom });
						const notices: SessionPersistenceNotice[] = [];
						left.manager.onPersistenceNotice(notice => notices.push(notice));
						if (refusedFrom !== "the first entry") left.refuseEntry();
						if (back === "second") expect(await tryToLeave(left, leave)).toEndWith(", stayed");
						left.accept();
						const outcome = await tryToLeave(left, leave);
						// A SQL store's load of the torn last line dropped a record, so its pin proves nothing a whole write
						// may replace: the whole write the load owes goes on in a sibling, and the row keeps its bytes.
						const moved =
							store !== "file" && refusedFrom === "the first entry after a load that owes a whole write";
						const at = moved ? notices[0]?.to : left.file;
						const content = at ? await left.content(at) : "";
						const entries = [
							"the first question",
							"the first answer",
							"the second question",
							"the second answer",
							...(refusedFrom === "the first entry" ? [] : ["refused by the store"]),
						];
						expect({
							outcome,
							stored: entries.map(text => content.split(text).length - 1),
							...(moved && {
								notices: notices.map(({ from, reason }) => ({ from, reason })),
								rowAsLoaded: (await left.content()) === left.loaded,
							}),
						}).toEqual({
							outcome: "resolved, left",
							stored: entries.map(() => 1),
							...(moved && { notices: [{ from: left.file, reason: "replaced" }], rowAsLoaded: true }),
						});
					},
				);
			}
		}

		it.skipIf(missing)(
			`loses nothing to a newSession() that the store (${store}) refuses, which it did from ${refusedFrom} on, and is left by the second`,
			async () => {
				const model = createMockModel({ handler: () => ({ content: ["the model goes on"] }) });
				const jobs = new AsyncJobManager({});
				const left = await stored(model.stream, jobs, { store, url, refusedFrom });
				const { session } = left;
				const end = Promise.withResolvers<string>();
				const job = jobs.register("bash", "a running command", () => end.promise, { ownerId: "Main" });
				const closed = vi.fn();
				session.providerSessionState.set("a connection", { close: closed });
				session.agent.followUp({ role: "user", content: "queued by the person", timestamp: 4 });
				if (refusedFrom !== "the first entry") left.refuseEntry();
				const refused = await tryToLeave(left, WAYS[0]!.leave);
				await session.waitForIdle();
				const kept = {
					job: jobs.getJob(job)?.status,
					connectionsClosed: closed.mock.calls.length,
					queued: session.agent.peekFollowUpQueue().length,
					context: session.agent.state.messages.length,
					// The abort of a way out does not send the queued message.
					asked: model.calls.length,
				};
				const again = await tryToLeave(left, WAYS[0]!.leave);
				expect({ first: refused.split(", ").at(-1), kept, second: again.split(", ").at(-1) }).toEqual({
					first: "stayed",
					kept: { job: "running", connectionsClosed: 0, queued: 1, context: 4, asked: 0 },
					second: "left",
				});
				end.resolve("the command ends");
			},
		);
	}

	for (const { store, url, missing } of STORES) {
		/** Has the store refuse one more entry of `left` once `asked` has saved the session, before it is left. */
		const refuseOneMore = (left: Left, asked: "saveBeforeNewSession" | "flushBeforeLeaving"): void => {
			const { manager } = left;
			const save = manager[asked].bind(manager);
			vi.spyOn(manager, asked).mockImplementationOnce(async () => {
				const answer = await save();
				left.refuseEntry();
				return answer;
			});
		};

		it.skipIf(missing)(
			`keeps an entry the store (${store}) refuses while newSession() leaves, also after an earlier refusal`,
			async () => {
				const left = await stored(undefined, undefined, { store, url });
				left.refuseEntry();
				const earlier = await tryToLeave(left, WAYS[0]!.leave);
				left.accept();
				left.manager.appendMessage({ role: "user", content: "the person goes on", timestamp: 4 });
				await left.manager.flush();
				refuseOneMore(left, "saveBeforeNewSession");
				const late = await tryToLeave(left, WAYS[0]!.leave);
				expect([earlier, late].map(call => call.split(", ").at(-1))).toEqual(["stayed", "stayed"]);
			},
		);

		for (const comes of ["while its jobs end", "while an entry that came then is stored"] as const) {
			it.skipIf(missing)(
				`goes on whole when newSession() meets an entry the store (${store}) refuses ${comes}, and is left later`,
				async () => {
					const model = createMockModel({ handler: () => ({ content: ["the model goes on"] }) });
					const jobs = new AsyncJobManager({});
					const left = await stored(model.stream, jobs, { store, url });
					const { session, manager } = left;
					const end = Promise.withResolvers<string>();
					jobs.register("bash", "a running command", () => end.promise, { ownerId: "Main" });
					session.agent.followUp({ role: "user", content: "queued by the person", timestamp: 4 });
					const drain = SessionAdvisors.prototype.drainAndDetachRecorders;
					vi.spyOn(SessionAdvisors.prototype, "drainAndDetachRecorders").mockImplementationOnce(async function (
						this: SessionAdvisors,
					) {
						if (comes === "while its jobs end") left.refuseEntry();
						else {
							manager.appendMessage({ role: "user", content: "recorded as the jobs end", timestamp: 3 });
							refuseOneMore(left, "saveBeforeNewSession");
						}
						await drain.call(this);
					});
					const refused = await tryToLeave(left, WAYS[0]!.leave);
					end.resolve("the command ends");
					left.accept();
					await session.prompt("the person goes on");
					await session.waitForIdle();
					await manager.flush();
					const content = await left.content();
					const asked = JSON.stringify(model.calls.at(-1)?.context.messages);
					expect({
						stayed: refused.endsWith(", stayed"),
						saysJobs: /[.!?] Its background jobs were stopped\./.test(refused),
						modelGot: [
							"the first question",
							"the first answer",
							"the second question",
							"the second answer",
							"the person goes on",
							"queued by the person",
						].map(text => asked.split(text).length - 1),
						stored: content.split("refused by the store").length - 1,
						later: await tryToLeave(left, WAYS[0]!.leave),
					}).toEqual({
						stayed: true,
						saysJobs: true,
						modelGot: [1, 1, 1, 1, 1, 1],
						stored: 1,
						later: "resolved, left",
					});
				},
			);
		}

		it.skipIf(missing)(
			`goes on whole when something records an entry (${store}) each time newSession() has saved, and is left once that ends`,
			async () => {
				const left = await stored(undefined, undefined, { store, url });
				const { session, manager } = left;
				const save = manager.saveBeforeNewSession.bind(manager);
				const writer = vi.spyOn(manager, "saveBeforeNewSession").mockImplementation(async () => {
					await save();
					manager.appendMessage({ role: "user", content: "one more", timestamp: 3 });
				});
				const refused = await tryToLeave(left, WAYS[0]!.leave);
				const context = session.agent.state.messages.length;
				writer.mockRestore();
				expect({ refused, context, later: await tryToLeave(left, WAYS[0]!.leave) }).toEqual({
					refused: "This session was not left, because it is still being written to. Repeat the command., stayed",
					context: 4,
					later: "resolved, left",
				});
			},
		);

		it.skipIf(missing)(
			`keeps a refused entry (${store}) recorded after the manager saves a branch at the first question`,
			async () => {
				const left = await stored(undefined, undefined, { store, url });
				const { session, manager } = left;
				session.agent.followUp({ role: "user", content: "queued by the person", timestamp: 4 });
				const start = manager.newSession.bind(manager);
				const saved = manager.isSavedForNewSession.bind(manager);
				let recorded = false;
				let heldBeforeReset = false;
				vi.spyOn(manager, "newSession").mockImplementationOnce(async (options, reservation) => {
					const leaving = start(options, reservation);
					for (let turn = 0; turn < 1000 && manager.getSessionFile() === left.file; turn++) {
						if (saved()) {
							left.refuseEntry();
							recorded = true;
							heldBeforeReset = JSON.stringify(manager.getEntries()).includes("refused by the store");
							break;
						}
						await Promise.resolve();
					}
					return leaving;
				});
				const outcome = await tryToLeave(left, ({ session, firstQuestion }) => session.branch(firstQuestion));
				expect({
					recorded,
					refused: outcome.endsWith(", stayed"),
					heldBeforeReset,
					heldAfterRefusal: JSON.stringify(manager.getEntries()).includes("refused by the store"),
					context: session.agent.state.messages.length,
					queued: session.agent.peekFollowUpQueue().length,
					stored: (await left.content()).split("refused by the store").length - 1,
				}).toEqual({
					recorded: true,
					refused: true,
					heldBeforeReset: true,
					heldAfterRefusal: true,
					context: 4,
					queued: 1,
					stored: 0,
				});
				left.accept();
				await manager.flush();
				expect((await left.content()).split("refused by the store").length - 1).toBe(1);
				expect(await tryToLeave(left, ({ session, firstQuestion }) => session.branch(firstQuestion))).toBe(
					"resolved, left",
				);
			},
		);

		for (const refusedFrom of ["a later entry", "the first entry after a load that owes a whole write"] as const) {
			it.skipIf(missing)(
				`keeps an entry the store (${store}), which refuses from ${refusedFrom} on, refuses while branch() at the first question leaves`,
				async () => {
					const left = await stored(undefined, undefined, { store, url, refusedFrom });
					refuseOneMore(left, "flushBeforeLeaving");
					const late = await tryToLeave(left, ({ session, firstQuestion }) => session.branch(firstQuestion));
					expect(late).toEndWith(", stayed");
				},
			);
		}

		it.skipIf(missing)(
			`is not left without a word of one more entry, while a second newSession() gives up what the store (${store}) never took`,
			async () => {
				const left = await stored(undefined, undefined, { store, url, refusedFrom: "the first entry" });
				const calls = [await tryToLeave(left, WAYS[0]!.leave)];
				refuseOneMore(left, "saveBeforeNewSession");
				for (let call = 0; call < 2; call++) calls.push(await tryToLeave(left, WAYS[0]!.leave));
				expect(calls.map(call => call.split(", ").at(-1))).toEqual(["stayed", "stayed", "left"]);
			},
		);
	}

	it("stores an entry the disk refused just before a switch that was rolled back", async () => {
		const left = await stored(undefined, undefined, {
			refusedFrom: "the first entry after a load that owes a whole write",
		});
		const { manager } = left;
		const captureState = manager.captureState.bind(manager);
		vi.spyOn(manager, "captureState").mockImplementationOnce(() => {
			left.refuseEntry();
			return captureState();
		});
		vi.spyOn(manager, "setSessionFile").mockRejectedValueOnce(new Error("the other session does not load"));
		const rolledBack = await tryToLeave(left, WAYS[1]!.leave);
		left.accept();
		const outcome = await tryToLeave(left, WAYS[0]!.leave);
		const content = await left.content();
		expect({ rolledBack, outcome, stored: content.includes("refused by the store") }).toEqual({
			rolledBack: "the other session does not load, stayed",
			outcome: "resolved, left",
			stored: true,
		});
	});

	it("writes nothing for newSession() when it owes only the rewrite its load asks for", async () => {
		const { manager: first, file } = await stored();
		await first.close();
		fs.appendFileSync(file, '{"type":"message","id":"torn"');
		const before = fs.readFileSync(file, "utf8");
		const manager = await SessionManager.open(file, dir.join("sessions"), new FileSessionStorage(), {
			suppressBreadcrumb: true,
		});
		await manager.saveBeforeNewSession();
		expect(fs.readFileSync(file, "utf8")).toBe(before);
		await manager.close();
	});

	it("keeps its queued messages when a branch of a side question is refused", async () => {
		const left = await stored();
		const { session, manager } = left;
		session.agent.followUp({ role: "user", content: "queued by the person", timestamp: 4 });
		left.refuseEntry();
		const refused = await tryToLeave(left, () =>
			session.branchFromBtw(
				"a side question",
				assistant("a side answer"),
				manager.getLeafId() ?? "",
				manager.getSessionId(),
			),
		);
		expect({ stayed: refused.endsWith(", stayed"), queued: session.agent.peekFollowUpQueue().length }).toEqual({
			stayed: true,
			queued: 1,
		});
	});
});
