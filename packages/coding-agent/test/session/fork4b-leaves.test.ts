import { describe, expect, it, spyOn } from "bun:test";
import * as fs from "node:fs";
import * as path from "node:path";
import { Agent } from "@oh-my-pi/pi-agent-core";
import { createMockModel } from "@oh-my-pi/pi-ai/providers/mock";
import { getBundledModel } from "@oh-my-pi/pi-catalog/models";
import { runGcCommand } from "@oh-my-pi/pi-coding-agent/cli/gc-cli";
import { ModelRegistry } from "@oh-my-pi/pi-coding-agent/config/model-registry";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import * as bashExecutor from "@oh-my-pi/pi-coding-agent/exec/bash-executor";
import { AgentSession } from "@oh-my-pi/pi-coding-agent/session/agent-session";
import type { JournalHolderChange } from "@oh-my-pi/pi-coding-agent/session/journal-holder";
import { convertToLlm } from "@oh-my-pi/pi-coding-agent/session/messages";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import {
	FileSessionStorage,
	SessionLeaseLostError,
	type SessionStorage,
} from "@oh-my-pi/pi-coding-agent/session/session-storage";
import * as storageConfig from "@oh-my-pi/pi-coding-agent/session/session-storage-config";
import { getSessionsDir, TempDir } from "@oh-my-pi/pi-utils";
import { createAssistantMessage, createInMemoryAuthStorage } from "../helpers/agent-session-setup";
import { useAgentDir } from "../helpers/settings-test-state";
import { LEASE_BACKENDS, openLeaseDb, STILL, userTurn } from "./sql-session-lease-fixture";

const BEFORE = "SYNTHETIC_REVOKED_LEAVE_NOTE";
const AFTER = "SYNTHETIC_PUBLIC_LEAVE_NOTE_REPLACEMENT";
const OTHER = "SYNTHETIC_UNRELATED_TRANSCRIPT";
const KEEP = "acknowledged the leave-test note";
const EDITED_BEFORE = "SYNTHETIC_LEAVE_EDIT_ORIGINAL";
const EDITED_AFTER = "SYNTHETIC_LEAVE_EDIT_REPLACED";
const FOLLOW_UP = "check the continued journal";
const OPTIONS = { suppressBreadcrumb: true };
const BACKENDS = [{ adapter: "file" as const, url: "file" }, ...LEASE_BACKENDS];

// The base lacks this module. Run its behavioral assertions with no observer and require the observer for census-only rows.
const holderModule = (await Bun.file(new URL("../../src/session/journal-holder.ts", import.meta.url)).exists())
	? await import("@oh-my-pi/pi-coding-agent/session/journal-holder")
	: undefined;

function currentFile(manager: SessionManager): string {
	const file = manager.getSessionFile();
	if (!file) throw new Error("UNKNOWN: the session has no bound journal");
	return file;
}

function stem(file: string): string {
	return file.slice(0, -".jsonl".length);
}

function note(manager: SessionManager, text = BEFORE): string {
	const id = manager.appendMessage(userTurn(text));
	manager.appendMessage(createAssistantMessage(KEEP));
	return id;
}

interface LiveSession {
	session: AgentSession;
	request(): Promise<string>;
}

function liveSession(manager: SessionManager, cleanup: AsyncDisposableStack): LiveSession {
	const model = getBundledModel("anthropic", "claude-sonnet-4-5");
	if (!model) throw new Error("Expected the bundled Anthropic model");
	const auth = createInMemoryAuthStorage();
	cleanup.defer(() => auth.close());
	auth.keys.setRuntime("anthropic", "test-key");
	const mock = createMockModel({ handler: () => ({ content: ["checked"], stopReason: "stop" }) });
	const session = new AgentSession({
		agent: new Agent({
			getApiKey: () => "test-key",
			initialState: { model, systemPrompt: ["Test"], tools: [], messages: manager.buildSessionContext().messages },
			streamFn: mock.stream,
			convertToLlm,
		}),
		sessionManager: manager,
		settings: Settings.isolated({
			"compaction.enabled": false,
			"retry.enabled": false,
			"features.unexpectedStopDetection": "none",
			"todo.enabled": false,
		}),
		modelRegistry: new ModelRegistry(auth),
	});
	cleanup.defer(() => session.dispose());
	return {
		session,
		async request(): Promise<string> {
			await session.prompt(FOLLOW_UP);
			await manager.flush();
			const call = mock.calls.at(-1);
			if (!call) throw new Error("UNKNOWN: the model stream received no request");
			const request = JSON.stringify(call.context.messages);
			expect(request).toContain(FOLLOW_UP);
			return request;
		},
	};
}

async function withFixture({ adapter, url }: (typeof BACKENDS)[number], run: (fixture: Fixture) => Promise<void>) {
	using dir = TempDir.createSync("@omp-fork4b-leaves-");
	await using db = adapter === "file" ? undefined : await openLeaseDb(adapter, url ?? "");
	await using cleanup = new AsyncDisposableStack();
	const storage: SessionStorage = db ? await db.open({ lease: STILL }) : new FileSessionStorage();
	const other: SessionStorage = db ? await db.open({ claims: false }) : new FileSessionStorage();
	const cwd = dir.path();
	const sessions = path.join(getSessionsDir(cwd), "--leave-tests--");
	const events: JournalHolderChange[] = [];
	const manage = (manager: SessionManager) => {
		cleanup.defer(() => manager.close());
		return manager;
	};
	const exists = async (file: string) => (db ? (await db.row(file)) !== undefined : other.exists(file));
	const read = async (file: string) => {
		const text = db ? (await db.row(file))?.content : await other.readText(file);
		if (!text) throw new Error(`UNKNOWN: no transcript was read at ${file}`);
		return text;
	};
	const write = async (file: string, text: string) => {
		await other.writeText(file, text);
		await other.drain(file);
		expect(await read(file)).toBe(text);
	};
	const action = () =>
		run({
			storage,
			cwd,
			sessions,
			cleanup,
			events,
			manage,
			create: () => manage(SessionManager.create(cwd, sessions, storage, OPTIONS)),
			exists,
			read,
			write,
			async revoke(file) {
				const original = await read(file);
				expect(original).toContain(BEFORE);
				await write(file, original.replace(BEFORE, AFTER));
			},
		});
	if (!holderModule) {
		await action();
		return;
	}
	await holderModule.withJournalHolderCensusForTests(change => events.push(change), action);
	for (const change of events) {
		const { before, after } = change;
		if (change.method === "leave") {
			if (!before.path || !before.sessionId) throw new Error("UNKNOWN: the leave lacked its prior journal");
			expect(change.debt.source).toEqual({ file: before.path, sessionId: before.sessionId });
		} else if (change.method === "nothingToOwe") {
			expect(["dropped", "moved-with", "replaced", "unpublished-fresh"]).toContain(change.reason);
		} else if (change.method === "startSession") {
			expect(after.sessionId).not.toBe(before.sessionId);
		} else if (change.method === "firstOpen") {
			expect(before.path).toBeUndefined();
		}
	}
}

interface Fixture {
	storage: SessionStorage;
	cwd: string;
	sessions: string;
	cleanup: AsyncDisposableStack;
	events: JournalHolderChange[];
	manage(manager: SessionManager): SessionManager;
	create(): SessionManager;
	exists(file: string): Promise<boolean>;
	read(file: string): Promise<string>;
	write(file: string, text: string): Promise<void>;
	revoke(file: string): Promise<void>;
}

function changesFrom(fixture: Fixture, file: string): JournalHolderChange[] {
	return fixture.events.filter(event => event.before.path === file);
}

function expectLeave(fixture: Fixture, from: string, id: string, manager: SessionManager, mechanism: string): void {
	if (!holderModule) return;
	expect(changesFrom(fixture, from)).toEqual([
		expect.objectContaining({
			method: "leave",
			mechanism,
			before: { path: from, sessionId: id },
			after: { path: currentFile(manager), sessionId: manager.getSessionId() },
			debt: expect.objectContaining({ source: { file: from, sessionId: id } }),
		}),
	]);
}

async function expectRevocation(fixture: Fixture, manager: SessionManager, live: LiveSession): Promise<void> {
	const request = await live.request();
	const stored = await fixture.read(currentFile(manager));
	for (const observed of [request, stored]) {
		expect(observed).toContain(KEEP);
		expect(observed).toContain(AFTER);
		expect(observed).not.toContain(BEFORE);
	}
}

function stageLoss(storage: SessionStorage, leaseId: string): { lose(): void; observed(): boolean } {
	const claimLost = storage.sessionClaimLost?.bind(storage);
	let lost = false;
	let observed = false;
	storage.sessionClaimLost = id => {
		if (lost && id === leaseId) {
			observed = true;
			return true;
		}
		return claimLost?.(id) ?? false;
	};
	return {
		lose() {
			lost = true;
		},
		observed: () => observed,
	};
}

for (const backend of BACKENDS) {
	describe.skipIf(!backend.url)(`journal leaves on ${backend.adapter}`, () => {
		const row = (name: string, run: (fixture: Fixture) => Promise<void>) =>
			it(name, () => withFixture(backend, run), 60_000);

		row("takes a revocation committed after the last completed contested read", async fixture => {
			const manager = fixture.create();
			const noteId = note(manager);
			await manager.flush();
			const source = currentFile(manager);
			const id = manager.getSessionId();
			const live = liveSession(manager, fixture.cleanup);
			const readChunks = fixture.storage.readChunks?.bind(fixture.storage);
			if (!readChunks) throw new Error("UNKNOWN: the store has no chunked transcript reader");
			let completed = 0;
			let acceptedWhenLeaving: string | undefined;
			manager.onPersistenceNotice(notice => {
				if (notice.reason === "contested" && notice.from === source) {
					acceptedWhenLeaving = JSON.stringify(manager.getEntry(noteId));
				}
			});
			let newest = BEFORE;
			const race = (n: number) =>
				`${JSON.stringify({
					type: "message",
					id: `race${n}`,
					parentId: null,
					timestamp: new Date().toISOString(),
					message: userTurn(`competing write ${n}`),
				})}\n`;
			await fixture.write(source, (await fixture.read(source)) + race(0));
			fixture.storage.readChunks = async function* (file: string, ...options: unknown[]) {
				yield* Reflect.apply(readChunks, fixture.storage, [file, ...options]);
				if (file !== source || manager.getSessionFile() !== source) return;
				completed++;
				const original = await fixture.read(source);
				expect(original).toContain(newest);
				const next = `${AFTER}_${completed}_END`;
				await fixture.write(source, original.replace(newest, next) + race(completed));
				newest = next;
			};
			await manager.rewriteEntries();
			await manager.flush();
			expect(currentFile(manager)).not.toBe(source);
			if (completed < 2) throw new Error(`UNKNOWN: only ${completed} contested reads completed`);
			if (!acceptedWhenLeaving) throw new Error("UNKNOWN: no accepted note was observed at the contested leave");
			expect(acceptedWhenLeaving).not.toContain(newest);
			expect(await fixture.read(source)).toContain(newest);
			for (const observed of [await fixture.read(currentFile(manager)), await live.request()]) {
				expect(observed).toContain(KEEP);
				expect(observed).toContain(newest);
				expect(observed).not.toContain(BEFORE);
			}
			expectLeave(fixture, source, id, manager, "contested");
		});

		row("takes the holder's revocation when the open or first write cannot claim the journal", async fixture => {
			const owner = fixture.create();
			const noteId = note(owner);
			await owner.flush();
			const source = currentFile(owner);
			const id = owner.getSessionId();
			expect(await fixture.read(source)).toContain(BEFORE);
			const manager = fixture.manage(await SessionManager.open(source, fixture.sessions, fixture.storage, OPTIONS));
			expect(JSON.stringify(manager.getEntry(noteId))).toContain(BEFORE);
			owner.updateEntryBody(noteId, entry => {
				if (entry.type !== "message" || entry.message.role !== "user")
					throw new Error("Expected the holder's note");
				entry.message.content = AFTER;
			});
			await owner.rewriteEntries();
			await owner.flush();
			expect(currentFile(owner)).toBe(source);
			expect(await fixture.read(source)).toContain(AFTER);
			const notices: string[] = [];
			manager.onPersistenceNotice(notice => notices.push(notice.reason));
			await manager.claimOpenedSession();
			await manager.rewriteEntries();
			await manager.flush();
			expect(currentFile(manager)).not.toBe(source);
			expect(notices).toEqual(["open-elsewhere"]);
			await expectRevocation(fixture, manager, liveSession(manager, fixture.cleanup));
			expectLeave(
				fixture,
				source,
				id,
				manager,
				fixture.storage.acquireSessionClaim ? "open-elsewhere" : "atomic-rewrite",
			);
		});

		row("takes the revocation committed when the whole write loses its lease", async fixture => {
			const manager = fixture.create();
			const noteId = note(manager);
			await manager.flush();
			const source = currentFile(manager);
			const id = manager.getSessionId();
			const live = liveSession(manager, fixture.cleanup);
			const write = fixture.storage.writeLinesAtomic?.bind(fixture.storage);
			if (!write) throw new Error("UNKNOWN: the store has no atomic transcript writer");
			const loss = stageLoss(fixture.storage, id);
			let refused = false;
			fixture.storage.writeLinesAtomic = async (file, lines, options) => {
				if (file === source && !refused) {
					expect(JSON.stringify(manager.getEntry(noteId))).toContain(BEFORE);
					await fixture.revoke(source);
					loss.lose();
					refused = true;
					throw new SessionLeaseLostError(source, id);
				}
				return write(file, lines, options);
			};
			await manager.rewriteEntries();
			await manager.flush();
			if (!refused || !loss.observed())
				throw new Error("UNKNOWN: the whole write did not observe the staged lease loss");
			expect(currentFile(manager)).not.toBe(source);
			expect(await fixture.read(source)).toContain(AFTER);
			await expectRevocation(fixture, manager, live);
			expectLeave(fixture, source, id, manager, "atomic-rewrite");
		});

		row("keeps an in-place edit its whole write announced when that write loses its lease", async fixture => {
			const manager = fixture.create();
			note(manager);
			const editedId = manager.appendMessage(userTurn(EDITED_BEFORE));
			await manager.flush();
			const source = currentFile(manager);
			const id = manager.getSessionId();
			const write = fixture.storage.writeLinesAtomic?.bind(fixture.storage);
			if (!write) throw new Error("UNKNOWN: the store has no atomic transcript writer");
			const loss = stageLoss(fixture.storage, id);
			let refused = false;
			fixture.storage.writeLinesAtomic = async (file, lines, options) => {
				if (file === source && !refused) {
					await fixture.revoke(source);
					loss.lose();
					refused = true;
					throw new SessionLeaseLostError(source, id);
				}
				return write(file, lines, options);
			};
			// The in-place update `rewriteEntries` documents: the entry changed directly, with no registration.
			const edited = manager.getEntries().find(entry => entry.id === editedId);
			if (edited?.type !== "message" || edited.message.role !== "user") throw new Error("Expected the edited turn");
			edited.message.content = EDITED_AFTER;
			await manager.rewriteEntries();
			await manager.flush();
			if (!refused || !loss.observed())
				throw new Error("UNKNOWN: the whole write did not observe the staged lease loss");
			expect(currentFile(manager)).not.toBe(source);
			const left = await fixture.read(source);
			expect(left).toContain(AFTER);
			expect(left).toContain(EDITED_BEFORE);
			expect(left).not.toContain(EDITED_AFTER);
			const stored = await fixture.read(currentFile(manager));
			const sent = await liveSession(manager, fixture.cleanup).request();
			for (const observed of [stored, sent]) {
				// The journal left still holds the edited turn as this session knew it, so the edit stays; the holder's
				// revocation of the note this session never touched still arrives.
				expect(observed).toContain(EDITED_AFTER);
				expect(observed).not.toContain(EDITED_BEFORE);
				expect(observed).toContain(AFTER);
				expect(observed).not.toContain(BEFORE);
			}
			expectLeave(fixture, source, id, manager, "atomic-rewrite");
		});

		for (const known of [true, false]) {
			row(
				`takes the old child revocation after parent lease loss with ${known ? "a known sibling" : "no known sibling"}`,
				async fixture => {
					const { storage } = fixture;
					// Only SQL exposes parent-lease following. Supply the same claim capability to the file-backed manager;
					// the parent relocation, artifact copy, child read and final writes still use file storage.
					storage.acquireSessionClaim ??= async (id, file, options) =>
						storage.claimSession?.(id, file, options) ?? null;
					const parent = fixture.create();
					note(parent, "parent note");
					await parent.flush();
					const root = currentFile(parent);
					const source = path.join(stem(root), "Worker.jsonl");
					const child = fixture.manage(
						await SessionManager.open(source, undefined, storage, {
							...OPTIONS,
							initialCwd: fixture.cwd,
							parentSession: root,
						}),
					);
					const noteId = note(child);
					await child.flush();
					expect(currentFile(child)).toBe(source);
					const id = child.getSessionId();
					const parentId = parent.getSessionId();
					const initial = await fixture.read(source);
					expect(initial).toContain(BEFORE);
					const live = liveSession(child, fixture.cleanup);
					const loss = stageLoss(storage, parentId);
					loss.lose();
					let copy: string | undefined;
					if (known) {
						await parent.rewriteEntries();
						await parent.flush();
						expect(currentFile(parent)).not.toBe(root);
						copy = path.join(stem(currentFile(parent)), "Worker.jsonl");
						expect(await fixture.read(copy)).toContain(BEFORE);
					}
					expect(currentFile(child)).toBe(source);
					expect(JSON.stringify(child.getEntry(noteId))).toContain(BEFORE);
					await fixture.revoke(source);
					child.appendMessage(createAssistantMessage("child continued after lease loss"));
					await child.flush();
					if (!loss.observed()) throw new Error("UNKNOWN: the parent lease loss was not observed");
					const target = currentFile(child);
					expect(target).not.toBe(source);
					if (copy) {
						expect(target).toBe(copy);
						expect(child.getSessionId()).toBe(id);
					} else {
						expect(path.dirname(target)).toBe(path.dirname(root));
						expect(child.getSessionId()).not.toBe(id);
					}
					const durable = await fixture.read(target);
					expect(durable).toContain("child continued after lease loss");
					expect(durable).toContain(AFTER);
					expect(durable).not.toContain(BEFORE);
					await expectRevocation(fixture, child, live);
					expectLeave(fixture, source, id, child, known ? "parent-copy" : "parent-without-copy");
				},
			);
		}

		row("opens a debt when a load changes the path and keeps the session id", async fixture => {
			const manager = fixture.create();
			const noteId = note(manager);
			await manager.flush();
			const source = currentFile(manager);
			const id = manager.getSessionId();
			const copy = path.join(fixture.cwd, "other-location", path.basename(source));
			const original = await fixture.read(source);
			expect(original).toContain(BEFORE);
			await fixture.write(copy, original);
			expect(JSON.stringify(manager.getEntry(noteId))).toContain(BEFORE);
			await fixture.revoke(source);
			await manager.setSessionFile(copy);
			expect(currentFile(manager)).toBe(copy);
			expect(manager.getSessionId()).toBe(id);
			await manager.rewriteEntries();
			await manager.flush();
			await expectRevocation(fixture, manager, liveSession(manager, fixture.cleanup));
			expectLeave(fixture, source, id, manager, "same-id-load");
		});

		for (const exception of ["unpublished-fresh", "replaced"] as const) {
			row(`leaves a ${exception} collision without reading it as a debt`, async fixture => {
				const rival = fixture.create();
				note(rival, OTHER);
				await rival.flush();
				const foreign = await fixture.read(currentFile(rival));
				expect(foreign).toContain(OTHER);
				const allowFirstWrite = Promise.withResolvers<void>();
				const firstWriteReached = Promise.withResolvers<void>();
				let manager: SessionManager;
				if (exception === "unpublished-fresh") {
					const freshPath = path.join(fixture.sessions, "Fresh.jsonl");
					await fixture.storage.refresh?.({ paths: [freshPath] });
					const publish = fixture.storage.writeLinesAtomic?.bind(fixture.storage);
					if (!publish) throw new Error("UNKNOWN: the store has no atomic line writer");
					const paused = spyOn(fixture.storage, "writeLinesAtomic").mockImplementation(
						async (file, lines, options) => {
							if (file === freshPath) {
								expect(options?.expectedSize).toBeNull();
								firstWriteReached.resolve();
								await allowFirstWrite.promise;
							}
							await publish(file, lines, options);
						},
					);
					fixture.cleanup.defer(() => {
						paused.mockRestore();
					});
					const beforeFresh = SessionManager.freshOpens.fresh;
					manager = fixture.manage(
						await SessionManager.open(freshPath, fixture.sessions, fixture.storage, {
							...OPTIONS,
							fresh: true,
							initialCwd: fixture.cwd,
						}),
					);
					fixture.cleanup.defer(() => allowFirstWrite.resolve());
					expect(SessionManager.freshOpens.fresh - beforeFresh).toBe(1);
					expect(currentFile(manager)).toBe(freshPath);
					await firstWriteReached.promise;
					expect(await fixture.exists(freshPath)).toBe(false);
				} else {
					manager = fixture.create();
					note(manager);
					await manager.flush();
					expect(await fixture.read(currentFile(manager))).toContain(BEFORE);
				}
				const source = currentFile(manager);
				const id = manager.getSessionId();
				await fixture.write(source, foreign);
				const readsAfterLeave: string[] = [];
				let checkReader = false;
				const recordRead = (file: string) => {
					if (file === source && (checkReader || manager.getSessionFile() !== source)) readsAfterLeave.push(file);
				};
				const readChunks = fixture.storage.readChunks?.bind(fixture.storage);
				if (!readChunks) throw new Error("UNKNOWN: the store has no chunked transcript reader");
				fixture.storage.readChunks = async function* (file: string, ...options: unknown[]) {
					recordRead(file);
					yield* Reflect.apply(readChunks, fixture.storage, [file, ...options]);
				};
				// Synchronous file reconciliation opens the physical file. Indexed reconciliation reads its ranges.
				const readRange = fixture.storage.readTextRangeSync?.bind(fixture.storage);
				if (backend.adapter === "file") {
					const openSync = fs.openSync;
					const open = spyOn(fs, "openSync").mockImplementation((file, flags, mode) => {
						if (typeof file === "string" && flags === "r") recordRead(file);
						return openSync(file, flags, mode);
					});
					fixture.cleanup.defer(() => {
						open.mockRestore();
					});
				} else if (readRange) {
					fixture.storage.readTextRangeSync = (file, start, end) => {
						recordRead(file);
						return readRange(file, start, end);
					};
				}
				checkReader = true;
				await fixture.storage.refresh?.({ paths: [source] });
				let sawBytes = false;
				for await (const chunk of fixture.storage.readChunks(source)) {
					if (chunk instanceof Uint8Array && chunk.byteLength > 0) sawBytes = true;
				}
				if (!sawBytes || !readsAfterLeave.includes(source)) {
					throw new Error("UNKNOWN: the read observer missed its control on the collision journal");
				}
				if (backend.adapter === "file") {
					const mark = readsAfterLeave.length;
					fs.closeSync(fs.openSync(source, "r"));
					expect(readsAfterLeave.slice(mark)).toEqual([source]);
				} else if (fixture.storage.readTextRangeSync) {
					const mark = readsAfterLeave.length;
					expect(fixture.storage.readTextRangeSync(source, 0, 1)).toBe(foreign[0]);
					expect(readsAfterLeave.slice(mark)).toEqual([source]);
				}
				readsAfterLeave.length = 0;
				checkReader = exception === "unpublished-fresh";
				if (exception === "unpublished-fresh") {
					note(manager);
					allowFirstWrite.resolve();
				}
				await manager.rewriteEntries();
				await manager.flush();
				const target = currentFile(manager);
				expect(target).not.toBe(source);
				const sent = await liveSession(manager, fixture.cleanup).request();
				for (const observed of [await fixture.read(target), sent]) {
					expect(observed).toContain(BEFORE);
					expect(observed).not.toContain(OTHER);
				}
				expect(await fixture.read(source)).toBe(foreign);
				expect(readsAfterLeave).toEqual([]);
				if (holderModule) {
					expect(changesFrom(fixture, source)).toEqual([
						{
							method: "nothingToOwe",
							reason: exception,
							before: { path: source, sessionId: id },
							after: { path: target, sessionId: manager.getSessionId() },
						},
					]);
				}
			});
		}

		row("move-to carries the current journal and keeps its id", async fixture => {
			const manager = fixture.create();
			note(manager);
			await manager.flush();
			const source = currentFile(manager);
			const id = manager.getSessionId();
			const live = liveSession(manager, fixture.cleanup);
			await fixture.revoke(source);
			const movedCwd = path.join(fixture.cwd, "moved");
			await fs.promises.mkdir(movedCwd);
			await manager.moveTo(movedCwd, path.join(fixture.cwd, "moved-sessions"));
			const target = currentFile(manager);
			expect(target).not.toBe(source);
			expect(manager.getSessionId()).toBe(id);
			expect(await fixture.exists(source)).toBe(false);
			await expectRevocation(fixture, manager, live);
			if (holderModule) {
				expect(changesFrom(fixture, source)).toEqual([
					{
						method: "nothingToOwe",
						reason: "moved-with",
						before: { path: source, sessionId: id },
						after: { path: target, sessionId: id },
					},
				]);
			}
		});

		row("fork starts a new id while preserving the source journal", async fixture => {
			const manager = fixture.create();
			note(manager);
			await manager.flush();
			const source = currentFile(manager);
			const id = manager.getSessionId();
			const live = liveSession(manager, fixture.cleanup);
			await fixture.revoke(source);
			expect(await manager.takeInForeignWrites()).toBe(true);
			const before = await fixture.read(source);
			const fork = await manager.fork();
			const target = currentFile(manager);
			expect(fork).toEqual({ oldSessionFile: source, newSessionFile: target });
			expect(manager.getSessionId()).not.toBe(id);
			await expectRevocation(fixture, manager, live);
			expect(await fixture.read(source)).toBe(before);
			if (holderModule) {
				expect(changesFrom(fixture, source)).toEqual([
					{
						method: "startSession",
						before: { path: source, sessionId: id },
						after: { path: target, sessionId: manager.getSessionId() },
					},
				]);
			}
		});

		row("archive moves a closed file journal and refuses to change an indexed journal", async fixture => {
			useAgentDir(fixture.cleanup, fixture.cwd);
			const manager = fixture.create();
			note(manager);
			await manager.flush();
			const source = currentFile(manager);
			const live = liveSession(manager, fixture.cleanup);
			await fixture.revoke(source);
			await expectRevocation(fixture, manager, live);
			await live.session.dispose();
			await manager.close();
			const before = await fixture.read(source);
			if (backend.adapter === "file") {
				const old = new Date(Date.now() - 30 * 86_400_000);
				await fs.promises.utimes(source, old, old);
			}
			const resolved = spyOn(storageConfig, "resolveSessionStorage").mockResolvedValue(fixture.storage);
			fixture.cleanup.defer(() => {
				resolved.mockRestore();
			});
			const result = await runGcCommand({
				flags: {
					agentDir: fixture.cwd,
					archive: true,
					apply: true,
					json: true,
					coldArchiveAfterDays: 0,
					retainNewestGlobal: 0,
					retainNewestPerCwd: 0,
				},
			});
			if (backend.adapter === "file") {
				expect(result.archive).toMatchObject({ archived: 1, errors: [] });
				expect(await fixture.exists(source)).toBe(false);
				const archived = path.join(
					fixture.cwd,
					"archive",
					"sessions",
					`${path.relative(getSessionsDir(fixture.cwd), source)}.gz`,
				);
				const compressed = await Bun.file(archived).bytes();
				expect(new TextDecoder().decode(Bun.gunzipSync(compressed))).toBe(before);
			} else {
				expect(result.refused).toEqual([expect.objectContaining({ phase: "archive", requested: true })]);
				expect(await fixture.read(source)).toBe(before);
			}
			// The archive command only operates on closed journals; it never retargets a live holder.
			expect(changesFrom(fixture, source)).toEqual([]);
		});

		row("a memory-only clone never binds the original journal", async fixture => {
			const manager = fixture.create();
			note(manager);
			await manager.flush();
			const source = currentFile(manager);
			const original = await fixture.read(source);
			expect(original).toContain(BEFORE);
			const eventCount = fixture.events.length;
			const clone = fixture.manage(manager.cloneCurrentSession({ persist: false }));
			expect(clone.getSessionFile()).toBeUndefined();
			const id = clone.appendMessage(userTurn("memory-only continuation"));
			await clone.flush();
			expect(JSON.stringify(clone.getEntry(id))).toContain("memory-only continuation");
			expect(await fixture.read(source)).toBe(original);
			if (!eventCount) throw new Error("UNKNOWN: the census did not see the persisted manager bind its journal");
			expect(fixture.events.slice(eventCount)).toEqual([]);
		});

		row("a running shell detaches without holding a journal when its source is dropped", async fixture => {
			const manager = fixture.create();
			note(manager);
			await manager.flush();
			const source = currentFile(manager);
			const id = manager.getSessionId();
			expect(await fixture.read(source)).toContain(BEFORE);
			const { session, request } = liveSession(manager, fixture.cleanup);
			const started = Promise.withResolvers<void>();
			const finish = Promise.withResolvers<void>();
			const output = "late shell output from the dropped session";
			const shell = spyOn(bashExecutor, "executeBash").mockImplementation(async () => {
				started.resolve();
				await finish.promise;
				return {
					output,
					exitCode: 0,
					cancelled: false,
					truncated: false,
					totalLines: 1,
					totalBytes: output.length,
					outputLines: 1,
					outputBytes: output.length,
				};
			});
			fixture.cleanup.defer(() => {
				shell.mockRestore();
			});
			const running = session.executeBash("late shell command");
			try {
				await Promise.race([
					started.promise,
					running.then(() => {
						throw new Error("UNKNOWN: the shell returned without reaching its gate");
					}),
				]);
				const eventCount = fixture.events.length;
				expect(await session.newSession({ drop: true })).toBe(true);
				expect(await fixture.exists(source)).toBe(false);
				finish.resolve();
				expect((await running).output).toBe(output);
				const sent = await request();
				const target = currentFile(manager);
				const stored = await fixture.read(target);
				expect(stored).toContain(FOLLOW_UP);
				for (const observed of [stored, sent]) {
					expect(observed).not.toContain(output);
					expect(observed).not.toContain(BEFORE);
				}
				expect(await fixture.exists(source)).toBe(false);
				if (!eventCount) throw new Error("UNKNOWN: the census did not observe the original binding");
				// A `/new` that drops its source opens the new journal first and deletes the source after it (it rolls
				// back to the source when the new journal fails to open): the session goes straight to the new journal.
				expect(fixture.events.slice(eventCount)).toEqual([
					{
						method: "startSession",
						before: { path: source, sessionId: id },
						after: { path: target, sessionId: manager.getSessionId() },
					},
				]);
			} finally {
				finish.resolve();
				await running;
			}
		});

		row("startSession refuses a new journal path under the same session id", async fixture => {
			if (!holderModule) throw new Error("UNKNOWN: the base has no JournalHolder startSession boundary");
			const manager = fixture.create();
			note(manager);
			await manager.flush();
			const source = currentFile(manager);
			const id = manager.getSessionId();
			expect(await fixture.read(source)).toContain(BEFORE);
			const next = path.join(fixture.sessions, "other-journal.jsonl");
			const holder = new holderModule.JournalHolder();
			holder.firstOpen(source, id);
			const eventCount = fixture.events.length;
			expect(() => holder.startSession(next, id)).toThrow(/different session id/);
			expect(holder.path).toBe(source);
			expect(fixture.events).toHaveLength(eventCount);
			holder.startSession(next, Bun.randomUUIDv7());
			expect(holder.path).toBe(next);
			expect(fixture.events.at(-1)).toMatchObject({
				method: "startSession",
				before: { path: source, sessionId: id },
			});
		});
	});
}
