/**
 * `/delete` (`AgentSession.newSession({ drop: true })`) deletes the session and its subagents' transcripts. A subagent of
 * that session, open in this process, writes nothing from the start of the delete: each entry it records is dropped from
 * the store with one warning that names the deleted session and the entry's kind, it keeps no title or artifact there,
 * and the close that ends the process has nothing of it to wait for. A write the store took before the delete lands
 * before the delete removes the tree. A subagent of a session that was left by `/new`, not deleted, still writes its
 * late line, and the close waits for it. A session made at the deleted key after the delete saves as any other.
 *
 * The map-backed cases hold a write in the store, to see what waits for it; the SQL cases run the delete on stores that
 * load each session as it opens, as the program's stores do.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "bun:test";
import { existsSync } from "node:fs";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import * as path from "node:path";
import { Agent } from "@oh-my-pi/pi-agent-core";
import { getBundledModel } from "@oh-my-pi/pi-catalog/models";
import { AsyncJobManager } from "@oh-my-pi/pi-coding-agent/async";
import { ModelRegistry } from "@oh-my-pi/pi-coding-agent/config/model-registry";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { AgentRegistry } from "@oh-my-pi/pi-coding-agent/registry/agent-registry";
import { AgentSession } from "@oh-my-pi/pi-coding-agent/session/agent-session";
import type { AuthStorage } from "@oh-my-pi/pi-coding-agent/session/auth-storage";
import { IndexedSessionStorage } from "@oh-my-pi/pi-coding-agent/session/indexed-session-storage";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import {
	FileSessionStorage,
	type SessionStorage,
	type WriteTextAtomicOptions,
} from "@oh-my-pi/pi-coding-agent/session/session-storage";
import { logger } from "@oh-my-pi/pi-utils";
import { createAssistantMessage, createInMemoryAuthStorage } from "../helpers/agent-session-setup";
import { endsMeanwhile, HeldBackend, heldClient, holdOn } from "./held-session-backend";
import { LEASE_BACKENDS, openLeaseDb, STILL, userTurn } from "./sql-session-lease-fixture";

const LATE = "written by the subagent after its parent went on";
const DROPPED = "Dropped a session entry under a deleted session";
const SUBAGENT_TRANSCRIPTS = ["only opened", "written before"] as const;

/** A parent session that has written a turn, as `session`, in `dir`. */
async function parentSession(
	storage: SessionStorage,
	dir: string,
	authStorage: AuthStorage,
): Promise<{ parent: SessionManager; file: string; project: string; session: AgentSession }> {
	const project = path.join(dir, "project");
	const parent = SessionManager.create(project, path.join(dir, "sessions", "-project-"), storage, {
		suppressBreadcrumb: true,
	});
	parent.appendMessage(userTurn("start a subagent"));
	parent.appendMessage(createAssistantMessage("it runs"));
	await parent.flush();
	const file = parent.getSessionFile();
	const model = getBundledModel("anthropic", "claude-sonnet-4-5");
	if (!file || !model) throw new Error("expected the parent's session file and the bundled model");
	const session = new AgentSession({
		agent: new Agent({ initialState: { model, systemPrompt: ["test"], tools: [] } }),
		sessionManager: parent,
		settings: Settings.isolated(),
		modelRegistry: new ModelRegistry(authStorage, path.join(dir, "models.yml")),
		agentId: "Main",
		asyncJobManager: new AsyncJobManager({}),
	});
	return { parent, file, project, session };
}

/** The transcript file of a subagent of the session at `file`: under its artifacts directory. */
function subagentFile(file: string): string {
	return path.join(file.slice(0, -".jsonl".length), "Worker.jsonl");
}

/**
 * Open a subagent's transcript as the task executor does, under the parent's artifacts directory. The open writes the
 * file's header; with `written`, the subagent also writes its first answer.
 */
async function openSubagent(
	storage: SessionStorage,
	file: string,
	project: string,
	written: boolean,
): Promise<SessionManager> {
	const worker = await SessionManager.open(subagentFile(file), undefined, storage, {
		initialCwd: project,
		parentSession: file,
		suppressBreadcrumb: true,
	});
	if (written) {
		worker.appendMessage(userTurn("the subagent's task"));
		worker.appendMessage(createAssistantMessage("the subagent's first answer"));
	}
	await worker.flush();
	return worker;
}

/** How `step` settles: `closed`, or `rejected: <error name>`. */
function settled(step: Promise<unknown>): Promise<string> {
	return step.then(
		() => "closed",
		(error: Error) => `rejected: ${error.name}`,
	);
}

/** The details of each drop warning `warn` saw. */
function dropWarnings(warn: { mock: { calls: unknown[][] } }): unknown[] {
	return warn.mock.calls.filter(([message]) => message === DROPPED).map(([, details]) => details);
}

describe("a subagent's line recorded after its parent went on", () => {
	let authStorage: AuthStorage;
	let dir: string;

	beforeEach(async () => {
		authStorage = createInMemoryAuthStorage();
		authStorage.keys.setRuntime("anthropic", "runtime-key");
		AgentRegistry.resetGlobalForTests();
		dir = await mkdtemp(path.join(tmpdir(), "drop-late-subagent-line-"));
	});

	afterEach(async () => {
		vi.restoreAllMocks();
		AgentRegistry.resetGlobalForTests();
		AsyncJobManager.resetForTests();
		authStorage.close();
		await rm(dir, { recursive: true, force: true });
	});

	for (const drop of [true, false]) {
		for (const subagent of SUBAGENT_TRANSCRIPTS) {
			it(
				drop
					? `is dropped with one warning naming the deleted session and the entry kind, and the close does not wait, when the parent deleted the session (/delete) and the subagent's transcript was ${subagent}`
					: `is written, and the last close waits for it, when the parent left the session by /new and the subagent's transcript was ${subagent}`,
				async () => {
					const backend = new HeldBackend(LATE);
					const storage = new IndexedSessionStorage(backend);
					await storage.initialize();
					const { parent, file, project, session } = await parentSession(storage, dir, authStorage);
					const worker = await openSubagent(storage, file, project, subagent === "written before");
					const child = subagentFile(file);
					expect(storage.existsSync(child)).toBe(true);

					expect(await session.newSession({ drop })).toBe(true);
					expect(parent.getSessionFile()).not.toBe(file);
					expect({ parent: storage.existsSync(file), child: storage.existsSync(child) }).toEqual({
						parent: !drop,
						child: !drop,
					});
					const warn = vi.spyOn(logger, "warn");
					worker.appendMessage(createAssistantMessage(LATE));
					const lateWriteIssued = await endsMeanwhile(backend.issued.promise);
					const closing = session.dispose();
					const closeEndedMeanwhile = await endsMeanwhile(closing);
					backend.release();
					await closing;
					const workerClose = await settled(worker.close());
					expect({
						lateWriteIssued,
						closeEndedMeanwhile,
						lateLineStored: backend.files.get(child)?.includes(LATE) ?? false,
						dropWarnings: dropWarnings(warn),
						workerClose,
					}).toEqual(
						drop
							? {
									lateWriteIssued: false,
									closeEndedMeanwhile: true,
									lateLineStored: false,
									dropWarnings: [{ deletedSession: file, sessionFile: child, type: "message" }],
									workerClose: "closed",
								}
							: {
									lateWriteIssued: true,
									closeEndedMeanwhile: false,
									lateLineStored: true,
									dropWarnings: [],
									workerClose: "closed",
								},
					);
				},
				30_000,
			);
		}
	}

	for (const held of ["the subagent's entry", "the header its open writes"] as const) {
		it(`lands before the delete removes the tree when the store took it before the delete: ${held}`, async () => {
			const project = path.join(dir, "project");
			let child = "";
			const backend = new HeldBackend((file, body) =>
				held === "the subagent's entry" ? body.includes(LATE) : file === child,
			);
			const storage = new IndexedSessionStorage(backend);
			await storage.initialize();
			const { file, session } = await parentSession(storage, dir, authStorage);
			child = subagentFile(file);
			let opening: Promise<SessionManager>;
			if (held === "the subagent's entry") {
				const worker = await openSubagent(storage, file, project, true);
				worker.appendMessage(createAssistantMessage(LATE));
				opening = Promise.resolve(worker);
			} else opening = openSubagent(storage, file, project, false);
			await backend.issued.promise;
			const deleting = session.newSession({ drop: true });
			const deleteEndedWhileHeld = await endsMeanwhile(deleting);
			backend.release();
			expect(await deleting).toBe(true);
			const worker = await opening;
			const warn = vi.spyOn(logger, "warn");
			worker.appendMessage(createAssistantMessage("recorded after the delete"));
			await session.dispose();
			const workerClose = await settled(worker.close());
			expect({
				deleteEndedWhileHeld,
				childStored: backend.files.has(child),
				dropWarnings: dropWarnings(warn),
				workerClose,
			}).toEqual({
				deleteEndedWhileHeld: false,
				childStored: false,
				dropWarnings: [{ deletedSession: file, sessionFile: child, type: "message" }],
				workerClose: "closed",
			});
		}, 30_000);
	}

	it("waits for a subagent's header write that a file store took before the delete, so the delete leaves nothing", async () => {
		let child = "";
		const held = Promise.withResolvers<void>();
		const release = Promise.withResolvers<void>();
		const removed = Promise.withResolvers<boolean>();
		// The task executor's open of a subagent transcript writes its header; a file store has no queue a drain sees.
		class HeldHeader extends FileSessionStorage {
			override async writeLinesAtomic(
				file: string,
				lines: Iterable<string>,
				options?: WriteTextAtomicOptions,
			): Promise<void> {
				if (file === child) {
					held.resolve();
					await release.promise;
				}
				return super.writeLinesAtomic(file, lines, options);
			}
			override async deleteSessionWithArtifacts(sessionPath: string): Promise<void> {
				await super.deleteSessionWithArtifacts(sessionPath);
				removed.resolve(true);
			}
		}
		const storage = new HeldHeader();
		const { file, project, session } = await parentSession(storage, dir, authStorage);
		child = subagentFile(file);
		const opening = openSubagent(storage, file, project, false);
		await held.promise;
		const deleting = session.newSession({ drop: true });
		const removedWhileHeld = await Promise.race([removed.promise, Bun.sleep(3000).then(() => false)]);
		release.resolve();
		expect(await deleting).toBe(true);
		const worker = await opening;
		const warn = vi.spyOn(logger, "warn");
		worker.appendMessage(createAssistantMessage(LATE));
		await session.dispose();
		const workerClose = await settled(worker.close());
		expect({
			removedWhileHeld,
			childOnDisk: existsSync(child),
			treeOnDisk: existsSync(file.slice(0, -".jsonl".length)),
			dropWarnings: dropWarnings(warn),
			workerClose,
		}).toEqual({
			removedWhileHeld: false,
			childOnDisk: false,
			treeOnDisk: false,
			dropWarnings: [{ deletedSession: file, sessionFile: child, type: "message" }],
			workerClose: "closed",
		});
	}, 30_000);

	it("writes nothing when a task the delete cancelled opens its transcript after the delete ended", async () => {
		const storage = new FileSessionStorage();
		const { file, project, session } = await parentSession(storage, dir, authStorage);
		expect(await session.newSession({ drop: true })).toBe(true);
		const warn = vi.spyOn(logger, "warn");
		// `/delete` cancels the session's tasks without waiting for them: one opens its transcript only now.
		const worker = await openSubagent(storage, file, project, true);
		await session.dispose();
		const workerClose = await settled(worker.close());
		const child = subagentFile(file);
		expect({
			treeOnDisk: existsSync(file.slice(0, -".jsonl".length)),
			dropWarnings: dropWarnings(warn),
			workerClose,
		}).toEqual({
			treeOnDisk: false,
			dropWarnings: [
				{ deletedSession: file, sessionFile: child, type: "message" },
				{ deletedSession: file, sessionFile: child, type: "message" },
			],
			workerClose: "closed",
		});
	}, 30_000);

	it("keeps a title and an artifact the subagent makes after the delete out of the deleted tree, and a session made at the deleted key afterwards saves", async () => {
		const backend = new HeldBackend(LATE);
		const storage = new IndexedSessionStorage(backend);
		await storage.initialize();
		const { file, project, session } = await parentSession(storage, dir, authStorage);
		const worker = await openSubagent(storage, file, project, true);
		const child = subagentFile(file);
		const tree = file.slice(0, -".jsonl".length);
		expect(await session.newSession({ drop: true })).toBe(true);
		const warn = vi.spyOn(logger, "warn");

		const titled = await worker.setSessionName("a title set after the delete", "user");
		const artifact = await worker.saveArtifact("output spilled after the delete", "bash");
		const afterDelete = { titled, artifactSaved: artifact !== undefined, treeOnDisk: existsSync(tree) };
		// A session made at the deleted key, as a session at a path the user names could be, with a subagent of its own.
		const again = await SessionManager.open(file, undefined, storage, {
			initialCwd: project,
			suppressBreadcrumb: true,
		});
		again.appendMessage(userTurn("a session at the deleted key"));
		again.appendMessage(createAssistantMessage("it saves"));
		const newWorker = await openSubagent(storage, file, project, true);
		worker.appendMessage(createAssistantMessage("the old subagent, after the key holds a session again"));
		await again.close();
		await newWorker.close();
		await session.dispose();
		await worker.close();
		const stored = backend.files.get(child) ?? "";
		expect({
			afterDelete,
			newSessionStored: backend.files.get(file)?.includes("it saves") ?? false,
			newSubagentStored: stored.includes("the subagent's first answer"),
			oldSubagentStored: stored.includes("the old subagent"),
			dropWarnings: dropWarnings(warn),
		}).toEqual({
			afterDelete: { titled: false, artifactSaved: true, treeOnDisk: false },
			newSessionStored: true,
			newSubagentStored: true,
			oldSubagentStored: false,
			dropWarnings: [
				{ deletedSession: file, sessionFile: child, type: "title_change" },
				{ deletedSession: file, sessionFile: child, type: "message" },
			],
		});
	}, 30_000);

	it("is dropped when the subagent writes through another file storage than the one that deleted", async () => {
		const deleting = new FileSessionStorage();
		const { file, project, session } = await parentSession(deleting, dir, authStorage);
		const worker = await openSubagent(new FileSessionStorage(), file, project, true);
		const child = subagentFile(file);
		expect(await session.newSession({ drop: true })).toBe(true);
		const warn = vi.spyOn(logger, "warn");
		worker.appendMessage(createAssistantMessage(LATE));
		await session.dispose();
		const workerClose = await settled(worker.close());
		expect({ childOnDisk: existsSync(child), dropWarnings: dropWarnings(warn), workerClose }).toEqual({
			childOnDisk: false,
			dropWarnings: [{ deletedSession: file, sessionFile: child, type: "message" }],
			workerClose: "closed",
		});
	}, 30_000);
});

for (const { adapter, url } of LEASE_BACKENDS) {
	describe.skipIf(!url)(`a subagent's line recorded after its parent went on (${adapter})`, () => {
		let authStorage: AuthStorage;

		beforeEach(() => {
			authStorage = createInMemoryAuthStorage();
			authStorage.keys.setRuntime("anthropic", "runtime-key");
			AgentRegistry.resetGlobalForTests();
		});

		afterEach(() => {
			vi.restoreAllMocks();
			AgentRegistry.resetGlobalForTests();
			AsyncJobManager.resetForTests();
			authStorage.close();
		});

		for (const drop of [true, false]) {
			it(
				drop
					? "is dropped with one warning, and not stored, when the parent deleted the session (/delete)"
					: "is stored by the last close when the parent left the session by /new",
				async () => {
					await using db = await openLeaseDb(adapter, url ?? "");
					// No row loaded at open: each session loads as it opens, as the program's store does.
					const storage = await db.open({ lease: STILL, load: false });
					const { file, project, session } = await parentSession(storage, db.dir.path(), authStorage);
					const worker = await openSubagent(storage, file, project, true);
					const child = subagentFile(file);
					expect(await session.newSession({ drop })).toBe(true);
					const warn = vi.spyOn(logger, "warn");
					worker.appendMessage(createAssistantMessage(LATE));
					await session.dispose();
					const workerClose = await settled(worker.close());
					const stored = await db.row(child);
					expect({
						parentStored: (await db.row(file)) !== undefined,
						lateLineStored: stored?.content.includes(LATE) ?? false,
						dropWarnings: dropWarnings(warn),
						workerClose,
					}).toEqual({
						parentStored: !drop,
						lateLineStored: !drop,
						dropWarnings: drop ? [{ deletedSession: file, sessionFile: child, type: "message" }] : [],
						workerClose: "closed",
					});
				},
				60_000,
			);
		}

		it("writes nothing when a task the delete cancelled opens its transcript after the delete ended", async () => {
			await using db = await openLeaseDb(adapter, url ?? "");
			const storage = await db.open({ lease: STILL, load: false });
			const { file, project, session } = await parentSession(storage, db.dir.path(), authStorage);
			expect(await session.newSession({ drop: true })).toBe(true);
			const warn = vi.spyOn(logger, "warn");
			const worker = await openSubagent(storage, file, project, true);
			await session.dispose();
			const workerClose = await settled(worker.close());
			const child = subagentFile(file);
			expect({
				childStored: (await db.row(child)) !== undefined,
				dropWarnings: dropWarnings(warn).length,
				workerClose,
			}).toEqual({ childStored: false, dropWarnings: 2, workerClose: "closed" });
		}, 60_000);

		it("lands before the delete removes the tree when the store took it before the delete", async () => {
			await using db = await openLeaseDb(adapter, url ?? "");
			const hold = holdOn(LATE);
			const storage = await db.open({ lease: STILL, load: false, wrap: client => heldClient(client, hold) });
			const { file, project, session } = await parentSession(storage, db.dir.path(), authStorage);
			const worker = await openSubagent(storage, file, project, true);
			const child = subagentFile(file);
			worker.appendMessage(createAssistantMessage(LATE));
			await hold.met;
			const deleting = session.newSession({ drop: true });
			const deleteEndedWhileHeld = await endsMeanwhile(deleting);
			hold.open();
			expect(await deleting).toBe(true);
			await session.dispose();
			const workerClose = await settled(worker.close());
			expect({ deleteEndedWhileHeld, childStored: (await db.row(child)) !== undefined, workerClose }).toEqual({
				deleteEndedWhileHeld: false,
				childStored: false,
				workerClose: "closed",
			});
		}, 60_000);
	});
}
