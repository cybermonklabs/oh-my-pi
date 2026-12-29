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
import {
	FileSessionStorage,
	sessionHeaderIdInPrefix,
	SessionWriteConflictError,
	type SessionStorage,
} from "@oh-my-pi/pi-coding-agent/session/session-storage";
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
	let releaseBlockedAppend: (() => void) | undefined;

	beforeEach(() => {
		dir = TempDir.createSync("@omp-failed-switch-");
		authStorage = createInMemoryAuthStorage();
		authStorage.keys.setRuntime("anthropic", "runtime-key");
		AgentRegistry.resetGlobalForTests();
	});

	afterEach(async () => {
		releaseBlockedAppend?.();
		releaseBlockedAppend = undefined;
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
				loseLease: undefined,
				gate: undefined,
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
		const gate = {
			path: "",
			block: false,
			sealed: false,
			conflicts: 0,
			events: [] as string[],
			entered: Promise.withResolvers<void>(),
			release: Promise.withResolvers<void>(),
		};
		releaseBlockedAppend = gate.release.resolve;
		const raw = await opened.open({
			lease: STILL,
			wrap: client => {
				const refusing = new RefusingSqlClient(client as InstanceType<typeof SQL>);
				link = refusing;
				const wrap = (connection: SqlSessionStorageTransaction): SqlSessionStorageTransaction => ({
					async unsafe(query, values) {
						const append =
							gate.block &&
							values?.includes(gate.path) &&
							(query.startsWith("WITH size AS MATERIALIZED") ||
								(query.startsWith("SELECT byte_len FROM ") &&
									(store === "sqlite" || query.endsWith("FOR UPDATE"))));
						if (append) {
							gate.block = false;
							gate.events.push("append-held");
							gate.entered.resolve();
							await gate.release.promise;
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
			gate,
			loseLease: (id: string) =>
				opened.sql(`UPDATE ${opened.leaseTable} SET holder = @1 WHERE session_id = @2`, [
					"00000000000000000000000000000000",
					id,
				]),
			refuse(refused: boolean) {
				if (link) link.refusal = refused ? "read-only" : undefined;
			},
		};
	}

	async function opened(store: Store, url: string | undefined, failure: Failure) {
		const { raw, unclaimed, probeConfig, content, refuse, refusals, loseLease, gate } = await openStore(store, url);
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
		const setSessionFile = manager.setSessionFile.bind(manager);
		vi.spyOn(manager, "setSessionFile").mockImplementation(async (next, options) => {
			await setSessionFile(next, options);
			loadedTarget = true;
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
			content: (from = file) => content(from),
			loadedTarget: () => loadedTarget,
			refuse: (refused: boolean) => refuse(refused, file),
			refusals,
			loseLease,
			gate,
			async writeForeign(id = "f0re1gn0", verbatim = false) {
				const writer = (await unclaimed()).openWriter(file, { flags: "a" });
				const entry = { type: "custom", id, parentId: answer, timestamp: new Date(3).toISOString() };
				const serialized = JSON.stringify({ ...entry, customType: "another-writer", data: FOREIGN });
				const line = verbatim ? `${serialized.replace('{"type":', '{ "type":')}\r\n` : `${serialized}\n`;
				await writer.append(line);
				await writer.flush();
				await writer.close();
				return line;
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
		it.skipIf(missing)(
			`keeps the recovered outgoing sibling claimed before any later append (${store}) when the target header is damaged`,
			async () => {
				const at = await opened(store, url, "its header is damaged");
				const { manager, raw } = at;
				const originalId = manager.getSessionId();
				const notices: SessionPersistenceNotice[] = [];
				manager.onPersistenceNotice(notice => notices.push(notice));
				const replacement = transcript(Bun.randomUUIDv7(), "the replacement session", dir.path());
				let record = "";
				let sibling = "";
				let siblingId = "";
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
				expect(at.loadedTarget()).toBe(false);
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
				const claim = raw.acquireSessionClaim
					? await raw.acquireSessionClaim(siblingId, sibling, { writer: true, waitMs: 0 })
					: raw.claimSession?.(siblingId, sibling, { writer: true });
				try {
					expect(claim).toBeNull();
				} finally {
					claim?.();
				}
				if (store !== "file") {
					await using contender = await LeaseProcess.start(at.probeConfig, dir.join("contender"));
					const attempted = await contender.run({ op: "claim", sessionId: siblingId, path: sibling, waitMs: 0 });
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

		if (store !== "file") {
			for (const window of ["refresh", "publication"] as const) {
				it.skipIf(missing)(
					`keeps the owed entry when seal overtakes queued conflict ${window} (${store})`,
					async () => {
						const at = await opened(store, url, "its header is damaged");
						const { manager, raw } = at;
						const gate = at.gate;
						const refresh = raw.refresh?.bind(raw);
						const publish = raw.writeLinesAtomic?.bind(raw);
						if (!gate || !refresh || !publish) throw new Error("Expected SQL recovery capabilities");
						const entered = Promise.withResolvers<void>();
						const conflicted = Promise.withResolvers<void>();
						const openWriter = raw.openWriter.bind(raw);
						vi.spyOn(raw, "openWriter").mockImplementation((file, options) =>
							openWriter(file, {
								...options,
								onError(error) {
									if (file === at.file && error instanceof SessionWriteConflictError) {
										gate.events.push("append-conflict");
										conflicted.resolve();
									}
									options?.onError?.(error);
								},
							}),
						);
						let armed = true;
						vi.spyOn(raw, "refresh").mockImplementation(async scope => {
							if (window === "refresh" && armed && scope?.paths?.includes(at.file)) {
								armed = false;
								gate.events.push("recovery-refresh");
								entered.resolve();
								await gate.release.promise;
							}
							await refresh(scope);
						});
						vi.spyOn(raw, "writeLinesAtomic").mockImplementation(async (file, lines, options) => {
							if (window === "publication" && armed && file === at.file) {
								armed = false;
								gate.events.push("recovery-publication");
								entered.resolve();
								await gate.release.promise;
							}
							await publish(file, lines, options);
						});
						await at.failToSwitch(async () => {
							await at.writeForeign("f0re1gn0", true);
							manager.appendCustomEntry("relay-state", { resume: RECORD });
						});
						await conflicted.promise;
						await entered.promise;
						const id = manager.getSessionId();
						if (window === "publication") {
							expect(manager.captureState().entries.some(entry => entry.id === "f0re1gn0")).toBe(true);
							expect(manager.captureState().durable).toBeUndefined();
						}
						manager.appendCustomEntry("accepted-before-seal", { accepted: true });
						manager.seal({ keepEntries: true });
						gate.events.push("seal");
						gate.release.resolve();
						let closeError: unknown;
						try {
							await at.live.dispose({ keepTranscriptAfterFailedClose: true });
						} catch (error) {
							closeError = error;
						} finally {
							gate.release.resolve();
						}
						const content = await at.content();
						expect(gate.events.indexOf("append-conflict")).toBeGreaterThan(-1);
						expect(gate.events.indexOf(`recovery-${window}`)).toBeGreaterThan(
							gate.events.indexOf("append-conflict"),
						);
						expect(gate.events.indexOf("seal")).toBeGreaterThan(gate.events.indexOf(`recovery-${window}`));
						expect({
							error: closeError instanceof Error ? `${closeError.name}: ${closeError.message}` : closeError,
							file: manager.getSessionFile(),
							id: manager.getSessionId(),
							answer: content.split("the first answer").length - 1,
							owed: content.split(RECORD).length - 1,
							accepted: content.split("accepted-before-seal").length - 1,
							foreign: content.split(FOREIGN).length - 1,
						}).toEqual({
							error: undefined,
							file: at.file,
							id,
							answer: 1,
							owed: 1,
							accepted: 1,
							foreign: 1,
						});
						manager.releaseRetainedEntries();
					},
				);
			}
		}

		if (store === "postgres" || store === "mysql" || store === "mariadb") {
			for (const change of [
				"other header",
				"damaged file",
				"empty file",
				"prefix edit",
				"second conflict",
				"lost lease",
			]) {
				it.skipIf(missing)(
					`refuses close reconciliation after ${change} (${store}), keeping the owed entry`,
					async () => {
						const at = await opened(store, url, "its header is damaged");
						const { manager, raw } = at;
						const gate = at.gate;
						if (!gate) throw new Error("Expected the SQL append publication gate");
						const id = manager.getSessionId();
						gate.path = at.file;
						gate.block = true;
						const openWriter = raw.openWriter.bind(raw);
						vi.spyOn(raw, "openWriter").mockImplementation((file, options) =>
							openWriter(file, {
								...options,
								onError(error) {
									if (error instanceof SessionWriteConflictError) {
										gate.conflicts++;
										gate.events.push(gate.sealed ? "conflict-after-seal" : "conflict-before-seal");
									}
									options?.onError?.(error);
								},
							}),
						);
						let record = "";
						await at.failToSwitch(async () => {
							await at.writeForeign();
							record = manager.appendCustomEntry("relay-state", { resume: RECORD });
						});
						await gate.entered.promise;
						expect(gate.conflicts).toBe(0);
						const stored = await at.content();
						expect(sessionHeaderIdInPrefix(stored)).toBe(id);
						expect(stored.includes(RECORD)).toBe(false);
						expect(raw.sessionClaimLost?.(id)).toBe(false);
						let preserved = stored;
						let witnessed = false;
						let armed = false;
						const seal = manager.seal.bind(manager);
						vi.spyOn(manager, "seal").mockImplementation(options => {
							seal(options);
							gate.sealed = true;
							gate.events.push("seal");
							armed = true;
							gate.release.resolve();
						});
						const readChunks = raw.readChunks?.bind(raw);
						if (!readChunks) throw new Error("Expected a chunked SQL transcript read");
						vi.spyOn(raw, "readChunks").mockImplementation(async function* (file: string, ...rest: unknown[]) {
							if (!armed || file !== at.file) {
								yield* Reflect.apply(readChunks, raw, [file, ...rest]);
								return;
							}
							armed = false;
							expect(gate.sealed).toBe(true);
							expect(gate.conflicts).toBeGreaterThan(0);
							gate.events.push("terminal-read");
							witnessed = true;
							if (change === "lost lease") {
								await at.loseLease?.(id);
							} else if (change !== "second conflict") {
								if (change === "other header") preserved = stored.replace(id, Bun.randomUUIDv7());
								else if (change === "damaged file")
									preserved = stored.replace('"type":"session"', '"type":"damaged"');
								else if (change === "empty file") preserved = "";
								else preserved = stored.replace("the first answer", "the other answer");
								const older = await at.unclaimed();
								await older.writeText(at.file, preserved);
								await older.drain(at.file);
							}
							yield* Reflect.apply(readChunks, raw, [file, ...rest]);
							if (change === "second conflict") {
								await at.writeForeign("foreign2", true);
								preserved = await at.content();
							}
						});
						let closeError: unknown;
						try {
							await at.live.dispose({ keepTranscriptAfterFailedClose: true });
						} catch (error) {
							closeError = error;
						} finally {
							gate.release.resolve();
						}
						const content = await at.content();
						expect(witnessed).toBe(true);
						expect(gate.events.indexOf("append-held")).toBeGreaterThan(-1);
						expect(gate.events.indexOf("seal")).toBeGreaterThan(gate.events.indexOf("append-held"));
						expect(gate.events.indexOf("conflict-after-seal")).toBeGreaterThan(gate.events.indexOf("seal"));
						expect(gate.events.indexOf("terminal-read")).toBeGreaterThan(
							gate.events.indexOf("conflict-after-seal"),
						);
						expect(content).toBe(preserved);
						expect(closeError).toBeInstanceOf(Error);
						expect(manager.getSessionId()).toBe(id);
						expect(manager.getSessionFile()).toBe(at.file);
						expect(manager.getBranch().some(entry => entry.id === record)).toBe(true);
						expect(content.includes(RECORD)).toBe(false);
						manager.releaseRetainedEntries();
					},
				);
			}
		}

		for (const failure of FAILURES) {
			for (const arrival of ARRIVALS) {
				for (const next of NEXTS) {
					const foreign = arrival === "follows another writer's record";
					it.skipIf(missing)(
						`keeps an entry that ${arrival} (${store}) while a target with ${failure} loads, after ${next}`,
						async () => {
							const at = await opened(store, url, failure);
							const { live, manager } = at;
							let record = "";
							let foreignLine = "";
							const verbatim =
								foreign &&
								failure === "its header is damaged" &&
								next === "the end of the process" &&
								(store === "postgres" || store === "mysql" || store === "mariadb");
							const held = verbatim ? at.gate : undefined;
							if (verbatim && !held) throw new Error("Expected the SQL append publication gate");
							if (held) {
								held.path = at.file;
								held.block = true;
							}
							const refusedBefore = at.refusals();
							await at.failToSwitch(async () => {
								if (foreign) foreignLine = await at.writeForeign("f0re1gn0", verbatim);
								at.refuse(arrival === "is refused at first");
								record = manager.appendCustomEntry("relay-state", { resume: RECORD });
								if (arrival === "is refused at first") {
									await expect(manager.flush()).rejects.toThrow(
										/ENOSPC: no space left on device, write|cannot execute INSERT in a read-only transaction/,
									);
								}
							}, arrival === "is refused at first");
							if (arrival === "is refused at first") expect(at.refusals()).toBeGreaterThan(refusedBefore);
							if (held) {
								// A recovery that ends before the seal writes the whole transcript, and may change the foreign bytes.
								await held.entered.promise;
								const seal = manager.seal.bind(manager);
								vi.spyOn(manager, "seal").mockImplementation(options => {
									seal(options);
									held.release.resolve();
								});
							}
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
							let closeError: unknown;
							if (next === "the end of the process") {
								try {
									await live.dispose();
								} catch (error) {
									closeError = error;
								} finally {
									held?.release.resolve();
								}
							} else {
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
							expect(closeError).toBeUndefined();
							if (foreign) expect(content).toContain(foreignLine);
						},
					);
				}
			}
		}
	}
});
