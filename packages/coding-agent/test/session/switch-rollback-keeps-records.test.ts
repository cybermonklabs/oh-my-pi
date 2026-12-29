/**
 * A `switchSession()` that fails gives the session back with everything written to it while the other session loaded:
 * an extension's record and the usage of a title request, which this process writes, a record of another writer, also
 * one this session took in, and the late output of a shell command that ends in a copy of the session. Each stands in
 * the store once after a new session, after the next message and after the end of the process. So does a record that
 * the store refused. On files and SQLite; also on PostgreSQL and MySQL where `OMP_TEST_SQL_POSTGRES_URL` and
 * `OMP_TEST_SQL_MYSQL_URL` name a server.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "bun:test";
import * as fs from "node:fs";
import * as path from "node:path";
import { Agent } from "@oh-my-pi/pi-agent-core";
import * as ai from "@oh-my-pi/pi-ai";
import { getBundledModel } from "@oh-my-pi/pi-catalog/models";
import { AsyncJobManager } from "@oh-my-pi/pi-coding-agent/async";
import { ModelRegistry } from "@oh-my-pi/pi-coding-agent/config/model-registry";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { ExtensionRuntime, loadExtensionFromFactory } from "@oh-my-pi/pi-coding-agent/extensibility/extensions/loader";
import { ExtensionRunner } from "@oh-my-pi/pi-coding-agent/extensibility/extensions/runner";
import { initializeExtensions } from "@oh-my-pi/pi-coding-agent/modes/runtime-init";
import { AgentRegistry } from "@oh-my-pi/pi-coding-agent/registry/agent-registry";
import { AgentSession } from "@oh-my-pi/pi-coding-agent/session/agent-session";
import type { AuthStorage } from "@oh-my-pi/pi-coding-agent/session/auth-storage";
import {
	SessionManager,
	SessionPersistenceIndeterminateError,
} from "@oh-my-pi/pi-coding-agent/session/session-manager";
import { FileSessionStorage, type SessionStorage } from "@oh-my-pi/pi-coding-agent/session/session-storage";
import type { SqlSessionStorageAdapter } from "@oh-my-pi/pi-coding-agent/session/sql-session-storage";
import { EventBus } from "@oh-my-pi/pi-coding-agent/utils/event-bus";
import { TempDir } from "@oh-my-pi/pi-utils";
import type { SQL } from "bun";
import { createInMemoryAuthStorage } from "../helpers/agent-session-setup";
import { assistant, installFullDisk, RefusingSqlClient } from "../helpers/refusing-session-stores";
import { LEASE_BACKENDS, openLeaseDb, reserveWrapped, STILL, until } from "./sql-session-lease-fixture";

type Store = "file" | SqlSessionStorageAdapter;
const STORES: Array<{ store: Store; url?: string; missing: boolean }> = [
	{ store: "file", missing: false },
	...LEASE_BACKENDS.map(({ adapter, url }) => ({ store: adapter, url, missing: !url })),
];

/** Why the other session is not opened: the first before the manager leaves its own, the others after it. */
const FAILURES = [
	"its header is damaged",
	"its model cannot be restored",
	"the person declines its directory",
] as const;
type Failure = (typeof FAILURES)[number];

/** What each writer leaves in the session's file. */
const MARKS = {
	extension: "THE-RELAY-STATE",
	title: '"purpose":"title"',
	foreign: "ANOTHER-WRITERS-RECORD",
	copy: "THE-COMMANDS-LATE-OUTPUT",
} as const;
type Mark = keyof typeof MARKS;
const WRITERS: Array<{ who: string; writes: Mark[] }> = [
	{ who: "this process", writes: ["extension", "title"] },
	{ who: "another writer", writes: ["foreign"] },
	{ who: "another writer, whose record the session took in,", writes: ["foreign", "extension"] },
	{ who: "a copy of the session", writes: ["copy"] },
];
const NEXTS = ["a new session", "the next message", "the end of the process"] as const;
type Next = (typeof NEXTS)[number];

/** What a session can owe that no append carries. Each but a load's is made while the store refuses it. */
const DEBTS: Array<{
	debt: string;
	shows?: { answer?: string; title?: string; key?: string };
	make?: (manager: SessionManager, answer: string) => Promise<unknown>;
}> = [
	{
		debt: "an edit in place",
		shows: { answer: "the edited answer" },
		make(manager, answer) {
			manager.updateEntryBody(answer, entry => {
				if (entry.type !== "message" || entry.message.role !== "assistant") throw new Error("expected the answer");
				entry.message.content = [{ type: "text", text: "the edited answer" }];
			});
			return manager.rewriteEntries();
		},
	},
	{
		debt: "a title",
		shows: { title: "The new title" },
		make: manager => manager.setSessionName("The new title", "user"),
	},
	{
		debt: "a header change",
		shows: { key: "the-new-key" },
		make: manager => manager.setTaskPromptCacheKey("the-new-key"),
	},
	{ debt: "the rewrite its load asks for" },
];
const TORN = '{"type":"message","id":"torn';

const WHOLE_WRITES = new Set(["writeLinesAtomic", "writeLinesSync", "writeTextAtomic", "writeTextSync"]);

/** `store`, which runs `reached` once before its first asynchronous call on `target`, and counts the whole writes of a path. */
function watched(store: SessionStorage) {
	const watch: { target?: string; reached?: () => Promise<void> } = {};
	const wholeWrites: string[] = [];
	const storage = new Proxy(store, {
		get(raw, key) {
			const value: unknown = Reflect.get(raw, key, raw);
			if (typeof value !== "function") return value;
			return (...args: unknown[]) => {
				if (WHOLE_WRITES.has(String(key))) wholeWrites.push(String(args[0]));
				const { target, reached } = watch;
				if (value.constructor.name !== "AsyncFunction" || !target || !reached) return value.apply(raw, args);
				if (!JSON.stringify(args[0] ?? "").includes(target)) return value.apply(raw, args);
				watch.reached = undefined;
				return reached().then(() => value.apply(raw, args));
			};
		},
	});
	return { storage, watch, wholeWrites };
}

describe("a session that a failed switch gives back", () => {
	let dir: TempDir;
	let authStorage: AuthStorage;
	let session: AgentSession | undefined;
	let db: AsyncDisposable | undefined;
	// Automatic titles are off where an earlier file set this for the process.
	let noTitle: string | undefined;

	beforeEach(() => {
		dir = TempDir.createSync("@omp-switch-rollback-");
		authStorage = createInMemoryAuthStorage();
		authStorage.keys.setRuntime("anthropic", "runtime-key");
		AgentRegistry.resetGlobalForTests();
		noTitle = Bun.env.PI_NO_TITLE;
		delete Bun.env.PI_NO_TITLE;
	});

	afterEach(async () => {
		vi.restoreAllMocks();
		await session?.dispose().catch(() => {});
		session = undefined;
		await db?.[Symbol.asyncDispose]();
		db = undefined;
		if (noTitle !== undefined) Bun.env.PI_NO_TITLE = noTitle;
		AgentRegistry.resetGlobalForTests();
		AsyncJobManager.resetForTests();
		authStorage.close();
		dir.removeSync();
	});

	/** `store`, a second store on the same files that claims nothing, what it holds of a file, and a switch that refuses writes. */
	async function openStore(store: Store, url = "") {
		if (store === "file") {
			let file: string | undefined;
			const disk = installFullDisk(target => target === file, false);
			return {
				storage: new FileSessionStorage(),
				unclaimed: async (): Promise<SessionStorage> => new FileSessionStorage(),
				content: (from: string) => Bun.file(from).text(),
				refuse(refused: boolean, of: string) {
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
						unsafe: (query, values) => (refusing.refusal ? refusing : connection).unsafe(query, values),
					})),
				);
			},
		});
		return {
			storage,
			unclaimed: async (): Promise<SessionStorage> => await opened.open({ claims: false }),
			content: async (from: string) => (await opened.row(from))?.content ?? "",
			refuse(refused: boolean) {
				if (link) link.refusal = refused ? "read-only" : undefined;
			},
		};
	}

	/**
	 * A stored session, and the switch to another one that fails by `failure` once `whileLoading` has run. A `torn`
	 * session was loaded from a file whose last line is cut off.
	 */
	async function opened(store: Store, url: string | undefined, failure: Failure, torn = false) {
		const { storage: raw, unclaimed, content, refuse } = await openStore(store, url);
		const { storage, watch, wholeWrites } = watched(raw);
		const sessions = dir.join("sessions");
		const elsewhere = dir.join("elsewhere");
		fs.mkdirSync(elsewhere);
		const cwd = failure === "the person declines its directory" ? elsewhere : dir.path();
		const other = SessionManager.create(cwd, sessions, storage, { suppressBreadcrumb: true });
		other.appendMessage({ role: "user", content: "another question", timestamp: 1 });
		other.appendMessage({ ...assistant("another answer"), provider: "no-such-provider", model: "no-such-model" });
		await other.close();
		let manager = SessionManager.create(dir.path(), sessions, storage, { suppressBreadcrumb: true });
		manager.appendMessage({ role: "user", content: "the first question", timestamp: 1 });
		const answer = manager.appendMessage(assistant("the first answer"));
		await manager.flush();
		const file = manager.getSessionFile();
		const target = other.getSessionFile();
		const model = getBundledModel("anthropic", "claude-sonnet-4-5");
		if (!file || !target || !model) throw new Error("expected two session files and the bundled model");
		if (failure === "its header is damaged") {
			const text = await raw.readText(target);
			await raw.writeText(target, text.replaceAll('"type":"session"', '"type":"damaged"'));
			await raw.drain?.();
		}
		if (torn) {
			await manager.close();
			await raw.writeText(file, `${await raw.readText(file)}${TORN}`);
			await raw.drain?.();
			manager = await SessionManager.open(file, sessions, storage, { suppressBreadcrumb: true });
		}
		const registry = new ModelRegistry(authStorage, path.join(dir.path(), "models.yml"));
		const runtime = new ExtensionRuntime();
		let record = (): void => {};
		const extension = await loadExtensionFromFactory(
			api => {
				record = () => api.appendEntry("relay-state", { resume: MARKS.extension });
			},
			dir.path(),
			new EventBus(),
			runtime,
			"relay",
		);
		const live = new AgentSession({
			agent: new Agent({ initialState: { model, systemPrompt: ["test"], tools: [] } }),
			sessionManager: manager,
			settings: Settings.isolated({ modelRoles: { tiny: `${model.provider}/${model.id}` } }),
			modelRegistry: registry,
			extensionRunner: new ExtensionRunner([extension], runtime, manager.getCwd(), manager, registry),
			agentId: "Main",
		});
		session = live;
		await initializeExtensions(live, { reportSendError: () => {}, reportRuntimeError: () => {} });
		await manager.flush();
		const titled = Promise.withResolvers<ai.AssistantMessage>();
		const asked = Promise.withResolvers<void>();
		vi.spyOn(ai, "completeSimple").mockImplementation((() => {
			asked.resolve();
			return titled.promise;
		}) as never);

		/** Leaves `mark` in the session's file, as its writer does. */
		async function write(mark: Mark): Promise<void> {
			if (mark === "extension") record();
			else if (mark === "title") {
				titled.resolve(assistant('<title nf="nf-md-flask" emoji="x" code="A">A title</title>'));
				await until(() => JSON.stringify(manager.getEntries()).includes(MARKS.title));
			} else if (mark === "copy") {
				copy?.appendMessage({ role: "user", content: MARKS.copy, timestamp: 3 });
				await copy?.close();
			} else {
				const writer = (await unclaimed()).openWriter(file!, { flags: "a" });
				const line = { type: "custom", id: "f0re1gn0", parentId: answer, timestamp: new Date(3).toISOString() };
				await writer.append(`${JSON.stringify({ ...line, customType: "another-writer", data: MARKS.foreign })}\n`);
				await writer.flush();
				await writer.close();
			}
		}
		let title: Promise<unknown> | undefined;
		let copy: SessionManager | undefined;
		return {
			manager,
			live,
			file,
			wholeWrites: () => wholeWrites.filter(written => written === file).length,
			refuse: (refused: boolean) => refuse(refused, file),
			record: () => record(),
			answer,
			content: () => content(file),
			async stored(text: string) {
				return (await content(file)).split(text).length - 1;
			},
			/**
			 * Switches to the other session, which fails: `writes` land while it loads. What this process does not record
			 * itself lands, where a person is asked, while the question is open: the manager has left its session then.
			 */
			async failToSwitch(writes: Mark[], whileLoading = async (): Promise<void> => {}) {
				if (writes.includes("title")) {
					title = live.generateTitle("the first question");
					await asked.promise;
				}
				if (writes.includes("copy")) copy = manager.cloneCurrentSession();
				const asksPerson = failure === "the person declines its directory";
				const whileAsked = asksPerson && !writes.includes("extension") ? writes : [];
				let openThen: string | undefined;
				watch.target = path.basename(target);
				watch.reached = async () => {
					openThen = manager.getSessionFile();
					if (whileAsked.length === 0) for (const mark of writes) await write(mark);
					await whileLoading();
				};
				const onCwdChange = async () => {
					for (const mark of whileAsked) await write(mark);
					return false;
				};
				await live.switchSession(target, asksPerson ? { onCwdChange } : {}).catch(() => {});
				await title;
				expect({ openThen, now: manager.getSessionFile() }).toEqual({ openThen: file, now: file });
			},
			async goOn(next: Next) {
				if (next === "a new session") await live.newSession();
				else if (next === "the next message") {
					manager.appendMessage({ role: "user", content: "the next question", timestamp: 4 });
					await manager.flush();
				} else await live.dispose();
			},
		};
	}

	for (const { store, url, missing } of STORES) {
		for (const failure of FAILURES) {
			for (const { who, writes } of WRITERS) {
				for (const next of NEXTS) {
					it.skipIf(missing)(
						`keeps what ${who} wrote (${store}) while the other session loaded, of which ${failure}, after ${next}`,
						async () => {
							const at = await opened(store, url, failure);
							await at.failToSwitch(writes);
							// A closing session takes in no record of another writer: on SQL, with or without a switch
							// before it, it leaves that record where it is and reports the conflict.
							const reportsConflict = who === "another writer" && next === "the end of the process";
							await at.goOn(next).catch((error: unknown) => {
								if (!reportsConflict || !(error instanceof SessionPersistenceIndeterminateError)) throw error;
							});
							const kept: Record<string, number> = { answer: await at.stored("the first answer") };
							for (const mark of writes) kept[mark] = await at.stored(MARKS[mark]);
							expect(kept).toEqual({ answer: 1, ...Object.fromEntries(writes.map(mark => [mark, 1])) });
						},
					);
				}
			}

			for (const next of ["the next message", "the end of the process"] as const) {
				it.skipIf(missing)(
					`keeps a record the store (${store}) refused while the other session loaded, of which ${failure}, after ${next}`,
					async () => {
						const at = await opened(store, url, failure);
						await at.failToSwitch([], async () => {
							at.refuse(true);
							at.record();
						});
						const refused = await at.stored(MARKS.extension);
						at.refuse(false);
						await at.goOn(next);
						expect({ refused, kept: await at.stored(MARKS.extension) }).toEqual({ refused: 0, kept: 1 });
					},
				);
			}

			for (const { debt, shows, make } of DEBTS) {
				it.skipIf(missing)(
					`still owes (${store}) ${debt} after a switch to a session of which ${failure}`,
					async () => {
						const at = await opened(store, url, failure, !make);
						await at.failToSwitch([], async () => {
							at.refuse(true);
							await make?.(at.manager, at.answer).catch(() => {});
						});
						const before = await at.content();
						at.refuse(false);
						// Closing pays a change; what a load alone asks for waits for the next entry.
						await at.goOn(make ? "the end of the process" : "the next message");
						const read = (text: string) => {
							const lines = text.split("\n").filter(line => line && line !== TORN);
							const entries = lines.map(line => JSON.parse(line));
							const header = entries.find(entry => entry.type === "session");
							const answered = entries.find(entry => entry.id === at.answer);
							return {
								whole: !text.includes(TORN),
								title: header.title,
								key: header.taskPromptCacheKey,
								answer: answered.message.content[0].text,
							};
						};
						const unpaid = { whole: true, title: undefined, key: undefined, answer: "the first answer" };
						expect({ before: read(before), after: read(await at.content()) }).toEqual({
							before: { ...unpaid, whole: !!make },
							after: { ...unpaid, ...shows },
						});
					},
				);
			}

			it.skipIf(missing)(
				`only appends the next message (${store}) after a switch in which nobody wrote, where ${failure}`,
				async () => {
					const at = await opened(store, url, failure);
					const before = at.wholeWrites();
					await at.failToSwitch([]);
					await at.goOn("the next message");
					expect({ whole: at.wholeWrites() - before, next: await at.stored("the next question") }).toEqual({
						whole: 0,
						next: 1,
					});
				},
			);
		}
	}
});
