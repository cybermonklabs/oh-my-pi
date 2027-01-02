import { afterEach, beforeEach, describe, expect, it, vi } from "bun:test";
import * as path from "node:path";
import { Agent } from "@oh-my-pi/pi-agent-core";
import { getBundledModel } from "@oh-my-pi/pi-catalog/models";
import { ModelRegistry } from "@oh-my-pi/pi-coding-agent/config/model-registry";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { AgentRegistry } from "@oh-my-pi/pi-coding-agent/registry/agent-registry";
import { AgentSession } from "@oh-my-pi/pi-coding-agent/session/agent-session";
import type { AuthStorage } from "@oh-my-pi/pi-coding-agent/session/auth-storage";
import { SessionManager, type SessionPersistenceNotice } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import { FileSessionStorage, type SessionStorage } from "@oh-my-pi/pi-coding-agent/session/session-storage";
import type { SqlSessionStorageTransaction } from "@oh-my-pi/pi-coding-agent/session/sql-session-storage";
import { TempDir } from "@oh-my-pi/pi-utils";
import type { SQL } from "bun";
import { createInMemoryAuthStorage } from "../helpers/agent-session-setup";
import { assistant, installFullDisk, RefusingSqlClient } from "../helpers/refusing-session-stores";
import {
	LEASE_BACKENDS,
	LeaseProcess,
	type LeaseServer,
	openLeaseDb,
	rejection,
	reserveWrapped,
	STILL,
	transcript,
} from "./sql-session-lease-fixture";

type Store = "file" | LeaseServer;
const STORES: Array<{ store: Store; url?: string; missing: boolean }> = [
	{ store: "file", missing: false },
	...LEASE_BACKENDS.map(({ adapter, url }) => ({ store: adapter, url, missing: !url })),
	{ store: "mariadb", url: process.env.OMP_TEST_SQL_MARIADB_URL, missing: !process.env.OMP_TEST_SQL_MARIADB_URL },
];
const FAILURES = ["its header is damaged", "its model cannot be restored"] as const;
type Failure = (typeof FAILURES)[number];
const ARRIVALS = ["is taken", "is refused at first", "follows another writer's record"] as const;
const NEXTS = ["the next message", "the end of the process"] as const;

const RECORD = "THE-RELAY-STATE";
const FOREIGN = "ANOTHER-WRITERS-RECORD";

function pausing(store: SessionStorage) {
	const load: { target?: string; meanwhile?: () => Promise<void> } = {};
	const storage = new Proxy(store, {
		get(raw, key) {
			const value: unknown = Reflect.get(raw, key, raw);
			if (typeof value !== "function") return value;
			if (key !== "readText") return value.bind(raw);
			return (...args: unknown[]) => {
				const { target, meanwhile } = load;
				if (!meanwhile || args[0] !== target) return value.apply(raw, args);
				load.meanwhile = undefined;
				return meanwhile().then(() => value.apply(raw, args));
			};
		},
	});
	return { storage, load };
}

describe("a session whose switch to another one fails", () => {
	let dir: TempDir;
	let authStorage: AuthStorage;
	let session: AgentSession | undefined;
	let db: AsyncDisposable | undefined;
	let releaseHeldAppend: (() => void) | undefined;

	beforeEach(() => {
		dir = TempDir.createSync("@omp-failed-switch-");
		authStorage = createInMemoryAuthStorage();
		authStorage.keys.setRuntime("anthropic", "runtime-key");
		AgentRegistry.resetGlobalForTests();
	});

	afterEach(async () => {
		releaseHeldAppend?.();
		releaseHeldAppend = undefined;
		vi.restoreAllMocks();
		await session?.dispose().catch(() => {});
		session = undefined;
		await db?.[Symbol.asyncDispose]();
		db = undefined;
		AgentRegistry.resetGlobalForTests();
		authStorage.close();
		dir.removeSync();
	});

	async function openStore(store: Store, url = "") {
		if (store === "file") {
			let file: string | undefined;
			const disk = installFullDisk(target => target === file, false);
			return {
				raw: new FileSessionStorage(),
				unclaimed: async (): Promise<SessionStorage> => new FileSessionStorage(),
				content: (from: string) => Bun.file(from).text(),
				probeConfig: { dsn: "", table: "", leaseTable: "", storage: "file" as const },
				refusals: () => disk.refused,
				heldAppend: undefined,
				refuse(refused: boolean, of: string) {
					file = of;
					disk.full = refused;
				},
			};
		}
		const opened = await openLeaseDb(store === "mariadb" ? "mysql" : store, url);
		db = opened;
		expect(opened.server).toBe(store);
		let link: RefusingSqlClient | undefined;
		const heldAppend = {
			path: "",
			armed: false,
			entered: Promise.withResolvers<void>(),
			release: Promise.withResolvers<void>(),
		};
		releaseHeldAppend = heldAppend.release.resolve;
		const raw = await opened.open({
			lease: STILL,
			wrap: client => {
				const refusing = new RefusingSqlClient(client as InstanceType<typeof SQL>);
				link = refusing;
				const wrap = (connection: SqlSessionStorageTransaction): SqlSessionStorageTransaction => ({
					async unsafe(query, values) {
						// The first statement of an append on PostgreSQL, and its row lock on MySQL and MariaDB: the size check of
						// an append with no pin, or the revision read (size and tag) of an append whose owner holds a pin, which
						// compares the pin's revision under the lock.
						const append =
							query.startsWith("WITH size AS MATERIALIZED") ||
							(/^SELECT byte_len(, write_id AS tag)? FROM /.test(query) && query.endsWith("FOR UPDATE"));
						if (heldAppend.armed && append && values?.includes(heldAppend.path)) {
							heldAppend.armed = false;
							heldAppend.entered.resolve();
							await heldAppend.release.promise;
						}
						return refusing.unsafe(query, values, connection);
					},
				});
				return {
					options: client.options,
					unsafe: wrap(client).unsafe,
					transaction: callback => client.transaction(connection => callback(wrap(connection))),
					end: () => client.end?.() ?? Promise.resolve(),
					...reserveWrapped(client, wrap),
				};
			},
		});
		return {
			raw,
			unclaimed: async (): Promise<SessionStorage> => await opened.open({ claims: false }),
			content: async (from: string) => (await opened.row(from))?.content ?? "",
			probeConfig: { dsn: opened.dsn, table: opened.table, leaseTable: opened.leaseTable, lease: STILL },
			refusals: () => link?.refused ?? 0,
			heldAppend,
			refuse(refused: boolean) {
				if (link) link.refusal = refused ? "read-only" : undefined;
			},
		};
	}

	async function opened(store: Store, url: string | undefined, failure: Failure) {
		const { raw, unclaimed, probeConfig, content, refuse, refusals, heldAppend } = await openStore(store, url);
		const { storage, load } = pausing(raw);
		const sessions = dir.join("sessions");
		const other = SessionManager.create(dir.path(), sessions, storage, { suppressBreadcrumb: true });
		if (failure === "its model cannot be restored") other.appendModelChange("missing-provider/missing-model");
		other.appendMessage({ role: "user", content: "another question", timestamp: 1 });
		await other.rewriteEntries();
		await other.close();
		const manager = SessionManager.create(dir.path(), sessions, storage, { suppressBreadcrumb: true });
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
			await raw.drain();
		}
		const targetContent = await content(target);
		let loadedTarget = false;
		const handoff: { check?: () => Promise<void> } = {};
		const setSessionFile = manager.setSessionFile.bind(manager);
		vi.spyOn(manager, "setSessionFile").mockImplementation(async (next, options) => {
			await setSessionFile(next, options);
			loadedTarget = true;
			await handoff.check?.();
		});
		const live = new AgentSession({
			agent: new Agent({ initialState: { model, systemPrompt: ["test"], tools: [] } }),
			sessionManager: manager,
			settings: Settings.isolated(),
			modelRegistry: new ModelRegistry(authStorage, path.join(dir.path(), "models.yml")),
			agentId: "Main",
		});
		session = live;
		return {
			live,
			manager,
			raw: raw as SessionStorage,
			unclaimed,
			probeConfig,
			file,
			answer,
			content: (from = file) => content(from),
			loadedTarget: () => loadedTarget,
			/** `check` runs once the manager holds the target, before the switch goes on to fail. */
			handoff,
			refuse: (refused: boolean) => refuse(refused, file),
			refusals,
			heldAppend,
			async writeForeign() {
				const writer = (await unclaimed()).openWriter(file, { flags: "a" });
				const line = { type: "custom", id: "f0re1gn0", parentId: answer, timestamp: new Date(3).toISOString() };
				await writer.append(`${JSON.stringify({ ...line, customType: "another-writer", data: FOREIGN })}\n`);
				await writer.flush();
				await writer.close();
			},
			async failToSwitch(meanwhile: () => Promise<void>, refused = false) {
				load.target = target;
				load.meanwhile = meanwhile;
				const error = await rejection(live.switchSession(target));
				expect(load.meanwhile).toBeUndefined();
				const expected =
					failure === "its header is damaged"
						? `Cannot resume session "${target}": the session header is missing or malformed. The file was not modified.`
						: "Could not restore model missing-provider/missing-model";
				expect(error).toBeInstanceOf(Error);
				if (!(error instanceof Error)) throw error;
				if (refused && !error.message.startsWith(expected)) {
					expect(loadedTarget).toBe(false);
					expect(manager.getPersistenceFailure()).toBe(error);
					expect(error.message).toMatch(
						/ENOSPC: no space left on device, write|cannot execute INSERT in a read-only transaction/,
					);
				} else {
					expect(error.message).toStartWith(expected);
					expect(loadedTarget).toBe(failure === "its model cannot be restored");
				}
				expect(await content(target)).toBe(targetContent);
			},
		};
	}

	for (const { store, url, missing } of STORES) {
		const serverStore = store !== "file" && store !== "sqlite";
		for (const failure of FAILURES) {
			const when =
				failure === "its header is damaged"
					? "the target header is damaged"
					: "the target's model cannot be restored";
			it.skipIf(missing)(
				`keeps the recovered outgoing sibling claimed before any later append (${store}) when ${when}`,
				async () => {
					const at = await opened(store, url, failure);
					const { manager, raw } = at;
					const originalId = manager.getSessionId();
					const notices: SessionPersistenceNotice[] = [];
					manager.onPersistenceNotice(notice => notices.push(notice));
					const replacement = transcript(Bun.randomUUIDv7(), "the replacement session", dir.path());
					let record = "";
					let sibling = "";
					let siblingId = "";
					const claimSibling = async () =>
						raw.acquireSessionClaim
							? await raw.acquireSessionClaim(siblingId, sibling, { writer: true, waitMs: 0 })
							: raw.claimSession?.(siblingId, sibling, { writer: true });
					// A sibling let go at the handoff can be taken there, and the rollback then has none to go back to.
					let freeAtHandoff: boolean | undefined;
					at.handoff.check = async () => {
						const claim = await claimSibling();
						freeAtHandoff = claim !== null;
						claim?.();
					};
					await at.failToSwitch(async () => {
						manager.appendCustomEntry("before-replacement", { loadedTarget: true });
						await manager.flush();
						const older = await at.unclaimed();
						await older.writeText(at.file, replacement);
						await older.drain();
						record = manager.appendCustomEntry("relay-state", { resume: RECORD });
						await manager.flush();
						sibling = manager.getSessionFile() ?? "";
						siblingId = manager.getSessionId();
						expect(sibling).not.toBe(at.file);
						expect(siblingId).not.toBe(originalId);
						expect(notices).toMatchObject([{ reason: "replaced", from: at.file, to: sibling }]);
					});
					const handedOff = failure === "its model cannot be restored";
					expect(at.loadedTarget()).toBe(handedOff);
					expect(freeAtHandoff).toBe(handedOff ? false : undefined);
					expect(manager.getSessionFile()).toBe(sibling);
					expect(at.live.sessionId).toBe(siblingId);
					expect(manager.getBranch().some(entry => entry.id === record)).toBe(true);
					expect(
						manager
							.getEntries()
							.some(
								entry =>
									entry.type === "message" &&
									"content" in entry.message &&
									entry.message.content === "another question",
							),
					).toBe(false);
					// A manager flush or append here could hide the rollback gap by claiming the sibling again.
					await raw.drain();
					const claim = await claimSibling();
					try {
						expect(claim).toBeNull();
					} finally {
						claim?.();
					}
					if (store !== "file") {
						await using contender = await LeaseProcess.start(at.probeConfig, dir.join("contender"));
						const attempted = await contender.run({
							op: "claim",
							sessionId: siblingId,
							path: sibling,
							waitMs: 0,
						});
						expect(attempted.error).toBeUndefined();
						expect(attempted.held).toBe(false);
					}
					expect(await at.content(at.file)).toBe(replacement);
					const saved = await at.content(sibling);
					expect(saved.split(RECORD).length - 1).toBe(1);
					expect(saved).toContain("the first answer");
					expect(saved).not.toContain("another question");
					expect(saved).not.toContain("the replacement session");
				},
			);
		}

		if (serverStore) {
			for (const change of ["no other change", "a title", "an entry patch"] as const) {
				it.skipIf(missing)(
					`refuses the close when the seal overtakes another writer's record, leaving that record as it is and its own entry in memory (${store}, a session with ${change})`,
					async () => {
						const at = await opened(store, url, "its header is damaged");
						const { live, manager, heldAppend } = at;
						if (!heldAppend) throw new Error("expected a server store");
						if (change === "a title") await manager.setSessionName("Named by the first reply", "auto");
						else if (change === "an entry patch") {
							const contextSnapshot = { promptTokens: 1, nonMessageTokens: 1 };
							await manager.patchEntries([{ entryId: at.answer, message: { contextSnapshot } }]);
						}
						await manager.flush();
						const id = manager.getSessionId();
						heldAppend.path = at.file;
						heldAppend.armed = true;
						let record = "";
						await at.failToSwitch(async () => {
							await at.writeForeign();
							record = manager.appendCustomEntry("relay-state", { resume: RECORD });
						});
						await heldAppend.entered.promise;
						const stored = await at.content();
						const seal = manager.seal.bind(manager);
						vi.spyOn(manager, "seal").mockImplementation(options => {
							seal(options);
							heldAppend.release.resolve();
						});
						const closed = await rejection(live.dispose({ keepTranscriptAfterFailedClose: true }));
						const content = await at.content();
						expect(closed).toBeInstanceOf(Error);
						expect(content.split(FOREIGN).length - 1).toBe(1);
						expect(content).toBe(stored);
						expect({
							id: manager.getSessionId(),
							file: manager.getSessionFile(),
							inBranch: manager.getBranch().some(entry => entry.id === record),
						}).toEqual({ id, file: at.file, inBranch: true });
						manager.releaseRetainedEntries();
					},
				);
			}
		}

		for (const failure of FAILURES) {
			for (const arrival of ARRIVALS) {
				for (const next of NEXTS) {
					const foreign = arrival === "follows another writer's record";
					// A server answers the append before or after the close's seal, whichever comes first: the case above
					// fixes that order.
					if (serverStore && foreign && failure === "its header is damaged" && next === "the end of the process")
						continue;
					it.skipIf(missing)(
						`keeps an entry that ${arrival} (${store}) while a target with ${failure} loads, after ${next}`,
						async () => {
							const at = await opened(store, url, failure);
							const { live, manager } = at;
							let record = "";
							const refusedBefore = at.refusals();
							await at.failToSwitch(async () => {
								if (foreign) await at.writeForeign();
								at.refuse(arrival === "is refused at first");
								record = manager.appendCustomEntry("relay-state", { resume: RECORD });
								if (arrival === "is refused at first") {
									await expect(manager.flush()).rejects.toThrow(
										/ENOSPC: no space left on device, write|cannot execute INSERT in a read-only transaction/,
									);
								}
							}, arrival === "is refused at first");
							if (arrival === "is refused at first") expect(at.refusals()).toBeGreaterThan(refusedBefore);
							const kept = {
								file: manager.getSessionFile(),
								inBranch: manager.getBranch().some(entry => entry.id === record),
								targetInEntries: manager
									.getEntries()
									.some(
										entry =>
											entry.type === "message" &&
											"content" in entry.message &&
											entry.message.content === "another question",
									),
							};
							at.refuse(false);
							if (next === "the end of the process") await live.dispose();
							else {
								manager.appendMessage({ role: "user", content: "the next question", timestamp: 4 });
								await manager.flush();
							}
							const content = await at.content();
							expect({
								...kept,
								answer: content.split("the first answer").length - 1,
								record: content.split(RECORD).length - 1,
								foreign: content.split(FOREIGN).length - 1,
							}).toEqual({
								file: at.file,
								inBranch: true,
								targetInEntries: false,
								answer: 1,
								record: 1,
								foreign: foreign ? 1 : 0,
							});
						},
					);
				}
			}
		}
	}
});
