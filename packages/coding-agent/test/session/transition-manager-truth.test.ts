/**
 * What a session transition leaves in its manager. A move names the file its journal is in, with the directory and
 * working directory that go with it, also when its undo could not put the journal back; the session's caller reads
 * these fields to learn whether the session moved. A transition that rolls back leaves no session in the manager's
 * history of sessions left, which a stopped work pool writes its discards into; a move whose session another writer
 * moved off its journal keeps that leave, and names the sibling with its id.
 *
 * Every row runs a real session on real journals, and injects one fault at one point of one transition.
 */
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, spyOn, vi } from "bun:test";
import * as fs from "node:fs";
import * as path from "node:path";
// The SDK first, as the session runtime loads it.
import "@oh-my-pi/pi-coding-agent/sdk";
import { ModelRegistry } from "@oh-my-pi/pi-coding-agent/config/model-registry";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { AgentLifecycleManager } from "@oh-my-pi/pi-coding-agent/registry/agent-lifecycle";
import { AgentRegistry } from "@oh-my-pi/pi-coding-agent/registry/agent-registry";
import { createAgentSession } from "@oh-my-pi/pi-coding-agent/sdk";
import type { AgentSession } from "@oh-my-pi/pi-coding-agent/session/agent-session";
import { AuthStorage } from "@oh-my-pi/pi-coding-agent/session/auth-storage";
import { FailuresAfterCommit } from "@oh-my-pi/pi-coding-agent/session/failures-after-commit";
import type { IndexedSessionStorage } from "@oh-my-pi/pi-coding-agent/session/indexed-session-storage";
import { SessionAdvisors } from "@oh-my-pi/pi-coding-agent/session/session-advisors";
import type { SessionHeader } from "@oh-my-pi/pi-coding-agent/session/session-entries";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import { SessionMemory } from "@oh-my-pi/pi-coding-agent/session/session-memory";
import {
	FileSessionStorage,
	sessionLeaseId,
	SessionLeaseLostError,
} from "@oh-my-pi/pi-coding-agent/session/session-storage";
import { TempDir } from "@oh-my-pi/pi-utils";
import { createAssistantMessage } from "../helpers/agent-session-setup";
import {
	A_LATER,
	A_ROOT,
	A_WHOLE,
	B_TEXT,
	BTW_ANSWER,
	BTW_QUESTION,
	C_TEXT,
	marksIn,
	outcomeOf,
	writeJournal,
} from "../helpers/transition-journals";
import {
	LEASE_BACKENDS,
	type LeaseDb,
	openLeaseDb,
	ROW_LEASE_BACKENDS,
	STILL,
	transcript,
	userTurn,
} from "./sql-session-lease-fixture";

/** The main agent's session on journal A, and journal B in another root. */
interface World {
	a: string;
	b: string;
	session: AgentSession;
	manager: SessionManager;
}

/** The entry of the user turn that says `text`. */
function entryOf(session: AgentSession, text: string): string {
	const entry = session.sessionManager
		.getEntries()
		.find(candidate => candidate.type === "message" && JSON.stringify(candidate.message).includes(text));
	if (!entry) throw new Error(`Expected the turn ${text}`);
	return entry.id;
}

/** Promote a /btw answer at the session's leaf into a new journal. */
function promoteBtw(session: AgentSession) {
	const leafId = session.sessionManager.getLeafId();
	if (!leafId) throw new Error("Expected a leaf");
	return session.branchFromBtw(
		BTW_QUESTION,
		{ ...createAssistantMessage(BTW_ANSWER), model: "claude-opus-5-5" },
		leafId,
		session.sessionManager.getSessionId(),
	);
}

/** Whether `file` exists and holds `text`. */
function holds(file: string, text: string): boolean {
	return fs.existsSync(file) && fs.readFileSync(file, "utf8").includes(text);
}

/** The marks the file at `file` holds, none when there is no file. */
function marksAt(file: string): string[] {
	return fs.existsSync(file) ? marksIn(fs.readFileSync(file, "utf8")) : [];
}

/** A failure the test injects. */
function fail(message: string): () => never {
	return () => {
		throw new Error(message);
	};
}

describe("a session transition leaves its manager naming what is true", () => {
	let sharedDir: TempDir;
	let authStorage: AuthStorage;
	let modelRegistry: ModelRegistry;
	const openSessions: AgentSession[] = [];
	const openManagers: SessionManager[] = [];

	beforeAll(async () => {
		sharedDir = TempDir.createSync("@omp-manager-truth-shared-");
		authStorage = await AuthStorage.create(path.join(sharedDir.path(), "auth.db"));
		authStorage.keys.setRuntime("anthropic", "test-key");
		modelRegistry = new ModelRegistry(authStorage, path.join(sharedDir.path(), "models.yml"));
	});

	afterAll(() => {
		authStorage.close();
		sharedDir.removeSync();
	});

	beforeEach(() => {
		AgentRegistry.resetGlobalForTests();
		AgentLifecycleManager.resetGlobalForTests();
	});

	afterEach(async () => {
		vi.restoreAllMocks();
		for (const session of openSessions.splice(0)) await session.dispose();
		for (const manager of openManagers.splice(0)) await manager.close();
		await AgentLifecycleManager.global().dispose();
	});

	/**
	 * The main agent's real session running journal A (both A turns), built as `omp --resume` builds one; journal B
	 * (B's turn) in another root.
	 */
	async function runA(
		tempDir: TempDir,
		olderHeader?: Pick<SessionHeader, "continuationOf" | "timestamp">,
	): Promise<World> {
		const a = await writeJournal(tempDir.join("a"), tempDir.path(), A_WHOLE);
		if (olderHeader) {
			const lines = (await Bun.file(a).text()).split("\n");
			const index = lines.findIndex(line => line.includes('"type":"session"'));
			if (index === -1) throw new Error("Expected A's session header");
			const header = JSON.parse(lines[index]!) as SessionHeader;
			lines[index] = JSON.stringify({ ...header, ...olderHeader });
			await Bun.write(a, lines.join("\n"));
		}
		const b = await writeJournal(tempDir.join("b"), tempDir.path(), [B_TEXT]);
		const sessionManager = await SessionManager.open(a, path.dirname(a), new FileSessionStorage(), {
			suppressBreadcrumb: true,
			throwIfMissing: true,
		});
		openManagers.push(sessionManager);
		const session = await attachSession(tempDir, sessionManager);
		openSessions.push(session);
		return { a, b, session, manager: sessionManager };
	}

	async function attachSession(tempDir: TempDir, sessionManager: SessionManager): Promise<AgentSession> {
		const { session } = await createAgentSession({
			cwd: tempDir.path(),
			agentDir: tempDir.path(),
			authStorage,
			modelRegistry,
			sessionManager,
			settings: Settings.isolated(),
			disableExtensionDiscovery: true,
			skills: [],
			contextFiles: [],
			promptTemplates: [],
			slashCommands: [],
			enableMCP: false,
			enableLsp: false,
			skipPythonPreflight: true,
		});
		return session;
	}

	/** Fail every whole write of a journal other than `keep` with `destination unavailable`. */
	function failWholeWritesExcept(manager: SessionManager, keep: string) {
		const storage = manager.getStorage();
		const write = storage.writeTextAtomic.bind(storage);
		return spyOn(storage, "writeTextAtomic").mockImplementation(async (file, body, options) => {
			if (file.endsWith(".jsonl") && path.resolve(file) !== path.resolve(keep)) {
				throw new Error("destination unavailable");
			}
			return write(file, body, options);
		});
	}

	/** Run `then` right after each rename of the manager's storage from `from` to `to` lands. */
	function afterRename(manager: SessionManager, from: string, to: string, then: () => void) {
		const storage = manager.getStorage();
		const rename = storage.rename.bind(storage);
		return spyOn(storage, "rename").mockImplementation(async (source, destination) => {
			await rename(source, destination);
			if (path.resolve(source) === path.resolve(from) && path.resolve(destination) === path.resolve(to)) then();
		});
	}

	describe("/move: the manager names the file its journal is in", () => {
		/**
		 * A move of A to `moved/` in `moved-cwd/` whose artifacts cannot follow the journal: A has an artifacts
		 * directory, and an ordinary file holds the path of the destination's.
		 */
		function blockedArtifacts(tempDir: TempDir, a: string) {
			const movedCwd = tempDir.join("moved-cwd");
			fs.mkdirSync(movedCwd);
			const movedDir = tempDir.join("moved");
			fs.mkdirSync(movedDir);
			const destination = path.join(movedDir, path.basename(a));
			const sourceArtifacts = a.slice(0, -".jsonl".length);
			const destinationArtifacts = destination.slice(0, -".jsonl".length);
			fs.mkdirSync(sourceArtifacts);
			fs.writeFileSync(path.join(sourceArtifacts, "artifact.txt"), "artifact");
			fs.writeFileSync(destinationArtifacts, "not a directory");
			return { movedCwd, movedDir, destination, sourceArtifacts, destinationArtifacts };
		}

		// The source's directory becomes read-only right after the journal's rename: the move's own undo cannot rename
		// the journal back into it, and neither can the move back.
		it("a move whose undo cannot put the journal back resolves at the destination, where the next append lands, and reports both causes once", async () => {
			using tempDir = TempDir.createSync("@omp-manager-truth-stranded-");
			const { a, session, manager } = await runA(tempDir);
			const { movedCwd, movedDir, destination, sourceArtifacts, destinationArtifacts } = blockedArtifacts(
				tempDir,
				a,
			);
			const sourceDir = path.dirname(a);
			const sourceMode = fs.statSync(sourceDir).mode;
			afterRename(manager, a, destination, () => fs.chmodSync(sourceDir, 0o555));
			const failures = new FailuresAfterCommit();

			const outcome = await outcomeOf(
				session.moveSession(movedCwd, movedDir, { failuresAfterCommit: failures }),
			).finally(() => fs.chmodSync(sourceDir, sourceMode));
			const after = {
				outcome,
				file: manager.getSessionFile(),
				cwd: manager.getCwd(),
				dir: manager.getSessionDir(),
				atDestination: marksAt(destination),
				source: fs.existsSync(a),
				failures: failures.messages.length,
			};
			manager.appendMessage({ role: "user", content: C_TEXT, timestamp: Date.now() });
			await manager.flush();

			expect({ after, nextAtDestination: holds(destination, C_TEXT) }).toEqual({
				after: {
					outcome: "ran: undefined",
					file: destination,
					cwd: path.resolve(movedCwd),
					dir: path.resolve(movedDir),
					atDestination: A_WHOLE,
					source: false,
					failures: 1,
				},
				nextAtDestination: true,
			});
			const [failure] = failures.messages;
			expect(failure).toStartWith(`Moved the session to ${path.resolve(movedCwd)}, but finishing the move failed: `);
			// The move's own cause, the artifacts that could not follow the journal, and the move back's.
			expect(failure).toContain(`rename '${sourceArtifacts}' -> '${destinationArtifacts}'`);
			expect(failure).toContain("moving it back failed too: could not relocate the session back to ");
			expect(failure).toContain(`the session file remains at ${destination}`);
		});

		// A control for the row above: the same blocked artifacts with a writable source, so the undo lands.
		it("a move whose undo puts the journal back rejects on the source, with no journal at the destination, and the next append lands in the source", async () => {
			using tempDir = TempDir.createSync("@omp-manager-truth-undone-");
			const { a, session, manager } = await runA(tempDir);
			const { movedCwd, movedDir, destination } = blockedArtifacts(tempDir, a);
			const before = { cwd: manager.getCwd(), dir: manager.getSessionDir() };

			const outcome = await outcomeOf(session.moveSession(movedCwd, movedDir));
			const after = {
				file: manager.getSessionFile(),
				cwd: manager.getCwd(),
				dir: manager.getSessionDir(),
				source: marksAt(a),
				destination: fs.existsSync(destination),
			};
			manager.appendMessage({ role: "user", content: C_TEXT, timestamp: Date.now() });
			await manager.flush();

			expect(outcome).toStartWith("failed: ENOTDIR");
			expect({ after, nextInSource: holds(a, C_TEXT) }).toEqual({
				after: { ...before, file: a, source: A_WHOLE, destination: false },
				nextInSource: true,
			});
		});

		// The move's rewrite at the destination fails, so the session moves back; the destination's directory becomes
		// read-only right after the move back's journal rename: the artifacts cannot leave it, and the move back's own
		// undo cannot rename the journal into it again.
		it("a move back whose own undo cannot move the journal off the source again rejects on the source, where the next append lands", async () => {
			using tempDir = TempDir.createSync("@omp-manager-truth-back-");
			const { a, session, manager } = await runA(tempDir);
			const movedCwd = tempDir.join("moved-cwd");
			fs.mkdirSync(movedCwd);
			const movedDir = tempDir.join("moved");
			fs.mkdirSync(movedDir);
			const movedMode = fs.statSync(movedDir).mode;
			const destination = path.join(movedDir, path.basename(a));
			const sourceArtifacts = a.slice(0, -".jsonl".length);
			fs.mkdirSync(sourceArtifacts);
			fs.writeFileSync(path.join(sourceArtifacts, "artifact.txt"), "artifact");
			const before = { cwd: manager.getCwd(), dir: manager.getSessionDir() };
			const writes = failWholeWritesExcept(manager, a);
			afterRename(manager, destination, a, () => fs.chmodSync(movedDir, 0o555));

			const outcome = await outcomeOf(session.moveSession(movedCwd, movedDir)).finally(() =>
				fs.chmodSync(movedDir, movedMode),
			);
			writes.mockRestore();
			const after = {
				file: manager.getSessionFile(),
				cwd: manager.getCwd(),
				dir: manager.getSessionDir(),
				source: marksAt(a),
				destination: fs.existsSync(destination),
			};
			manager.appendMessage({ role: "user", content: C_TEXT, timestamp: Date.now() });
			await manager.flush();

			expect(outcome).toStartWith("failed: ");
			expect(outcome).toContain("destination unavailable");
			expect({ after, nextInSource: holds(a, C_TEXT) }).toEqual({
				after: { ...before, file: a, source: A_WHOLE, destination: false },
				nextInSource: true,
			});
		});

		/** The session header in a stored journal. */
		function journalHeader(body: string): SessionHeader | undefined {
			const entries = Bun.JSONL.parse(body) as Array<{ type?: string }>;
			return entries.find((record): record is SessionHeader => record.type === "session");
		}

		/** The id in the header of the journal at `file`, none when there is no file. */
		function headerIdAt(file: string): string | undefined {
			return fs.existsSync(file) ? journalHeader(fs.readFileSync(file, "utf8"))?.id : undefined;
		}

		/**
		 * Fail every whole write of a journal in `dir` other than `destination` with `destination unavailable`, and run
		 * `beforeDestination` before each whole write of `destination`.
		 */
		function failSiblingWritesIn(
			manager: SessionManager,
			dir: string,
			destination: string,
			beforeDestination: () => void,
		) {
			const storage = manager.getStorage();
			const write = storage.writeTextAtomic.bind(storage);
			return spyOn(storage, "writeTextAtomic").mockImplementation(async (file, body, options) => {
				const target = path.resolve(file);
				if (target === path.resolve(destination)) beforeDestination();
				else if (file.endsWith(".jsonl") && path.dirname(target) === path.resolve(dir)) {
					throw new Error("destination unavailable");
				}
				return write(file, body, options);
			});
		}

		/** Another writer the move's rewrite meets at the destination, and the session the destination holds after. */
		interface OtherWriter {
			name: string;
			/** Set the writer up; it returns what the writer does before each whole write of the destination. */
			meet: (world: World, destination: string) => () => void;
			holder: (world: World, idA: string) => string | undefined;
		}
		const otherWriters: OtherWriter[] = [
			{
				name: "another session's journal replaced A's",
				meet: ({ manager, a, b }, destination) => {
					afterRename(manager, a, destination, () => fs.copyFileSync(b, destination));
					return () => {};
				},
				holder: ({ b }) => headerIdAt(b),
			},
			{
				name: "another writer appends to A's journal before each whole write",
				meet: ({ manager }, destination) => {
					const parentId = manager.getLeafId();
					let turn = 0;
					return () => {
						turn++;
						const message = { role: "user", content: `their turn ${turn}`, timestamp: 1 };
						const entry = {
							type: "message",
							id: `their${turn}`,
							parentId,
							timestamp: "2026-01-01T00:00:00.000Z",
							message,
						};
						fs.appendFileSync(destination, `${JSON.stringify(entry)}\n`);
					};
				},
				holder: (_world, idA) => idA,
			},
		];

		// The move's rewrite at the destination leaves A's journal for a sibling with a new id there, as any write does
		// when another writer changed its journal, and the sibling's first publish fails, so the session moves back. The
		// leave is real: A's journal is the other writer's, or holds another session. The manager keeps the sibling's id
		// and names the journal the move back put in the source's directory, the only one there, with A recorded as left
		// at the destination; it brings back neither A's id nor A's file, which would put a second journal of A beside
		// the one left.
		it.each(otherWriters)(
			"a move whose rewrite at the destination finds that $name rejects on the sibling it moved back, with its id, and keeps A left",
			async ({ meet, holder }) => {
				using tempDir = TempDir.createSync("@omp-manager-truth-left-at-destination-");
				const world = await runA(tempDir);
				const { a, session, manager } = world;
				const movedCwd = tempDir.join("moved-cwd");
				fs.mkdirSync(movedCwd);
				const movedDir = tempDir.join("moved");
				fs.mkdirSync(movedDir);
				const destination = path.join(movedDir, path.basename(a));
				const before = {
					id: manager.getSessionId(),
					cwd: manager.getCwd(),
					dir: manager.getSessionDir(),
					mark: manager.getLeftSessionsMark(),
				};
				const writes = failSiblingWritesIn(manager, movedDir, destination, meet(world, destination));

				const outcome = await outcomeOf(session.moveSession(movedCwd, movedDir));
				writes.mockRestore();
				const file = manager.getSessionFile() ?? "";
				const after = {
					sibling: manager.getSessionId() !== before.id,
					named: {
						id: headerIdAt(file) === manager.getSessionId(),
						dir: path.dirname(file),
						marks: marksAt(file),
					},
					cwd: manager.getCwd(),
					dir: manager.getSessionDir(),
					left: manager.getLeftSessions(before.mark),
					inSource: fs
						.readdirSync(path.dirname(a))
						.filter(name => name.endsWith(".jsonl"))
						.map(name => path.join(path.dirname(a), name)),
					source: fs.existsSync(a),
					destination: headerIdAt(destination),
				};
				manager.appendMessage({ role: "user", content: C_TEXT, timestamp: Date.now() });
				await manager.flush();

				expect(outcome).toStartWith("failed: ");
				expect(outcome).toContain("destination unavailable");
				expect({ after, next: holds(file, C_TEXT) }).toEqual({
					after: {
						sibling: true,
						named: { id: true, dir: path.dirname(a), marks: A_WHOLE },
						cwd: before.cwd,
						dir: before.dir,
						left: [{ id: before.id, file: destination }],
						inSource: [file],
						source: false,
						destination: holder(world, before.id),
					},
					next: true,
				});
			},
		);

		it("keeps only the sibling journal the move back published from an assistant turn", async () => {
			using tempDir = TempDir.createSync("@omp-manager-truth-copied-sibling-");
			const { a, b, session, manager } = await runA(tempDir);
			const reply = "A's completed answer";
			manager.appendMessage(createAssistantMessage(reply));
			await manager.flush();
			const movedDir = tempDir.join("moved");
			const movedCwd = tempDir.join("moved-cwd");
			await fs.promises.mkdir(movedCwd);
			const destination = path.join(movedDir, path.basename(a));
			let siblingId: string | undefined;
			manager.onPersistenceNotice(notice => {
				if (notice.from === destination) siblingId = manager.getSessionId();
			});
			afterRename(manager, a, destination, () => fs.copyFileSync(b, destination));
			const writes = failSiblingWritesIn(manager, movedDir, destination, () => {});

			const outcome = await outcomeOf(session.moveSession(movedCwd, movedDir));
			writes.mockRestore();
			const file = manager.getSessionFile() ?? "";
			const siblingJournals = (await fs.promises.readdir(tempDir.path(), { recursive: true }))
				.filter(name => name.endsWith(".jsonl"))
				.map(name => tempDir.join(name))
				.filter(journal => headerIdAt(journal) === siblingId);

			expect(outcome).toBe("failed: destination unavailable");
			expect(siblingId).toBeDefined();
			expect({ siblingJournals, replyAtNamedFile: holds(file, reply) }).toEqual({
				siblingJournals: [file],
				replyAtNamedFile: true,
			});
			manager.appendMessage(userTurn(C_TEXT));
			await manager.flush();
			expect(holds(file, C_TEXT)).toBe(true);
		});

		it.each([
			{ name: "keeps the sibling's identity and drops the pre-move candidate after a move off", moveOff: true },
			{ name: "restores the original identity and candidate when the same session moves back", moveOff: false },
		])("a rolled-back move $name", async ({ moveOff }) => {
			using tempDir = TempDir.createSync("@omp-manager-truth-rollback-identity-");
			const older = {
				continuationOf: "continuation recorded by an older build",
				timestamp: "2001-01-01T00:00:00.000Z",
			};
			const { a, b, session, manager } = await runA(tempDir, older);
			const original = manager.getHeader();
			if (!original) throw new Error("Expected A's loaded header");
			expect(original).toMatchObject(older);
			const candidate = "parent-family-key:Worker";
			manager.setTaskSiblingCandidate(candidate);
			const movedDir = tempDir.join("moved");
			const movedCwd = tempDir.join("moved-cwd");
			await fs.promises.mkdir(movedCwd);
			const destination = path.join(movedDir, path.basename(a));
			if (moveOff) afterRename(manager, a, destination, () => fs.copyFileSync(b, destination));
			const writes = moveOff
				? failSiblingWritesIn(manager, movedDir, destination, () => {})
				: failWholeWritesExcept(manager, a);

			const outcome = await outcomeOf(session.moveSession(movedCwd, movedDir));
			writes.mockRestore();
			expect(outcome).toBe("failed: destination unavailable");
			const file = manager.getSessionFile() ?? "";
			const id = manager.getSessionId();
			const identity = (header: SessionHeader | null | undefined) => ({
				id: header?.id,
				continuationOf: header?.continuationOf,
				parentSession: header?.parentSession,
				providerPromptCacheKey: header?.providerPromptCacheKey,
				timestampMatches: moveOff
					? path.basename(file).startsWith(`${header?.timestamp.replace(/[:.]/g, "-")}_`)
					: header?.timestamp === older.timestamp,
			});
			const expected = {
				id,
				continuationOf: moveOff ? undefined : older.continuationOf,
				parentSession: moveOff ? original.id : original.parentSession,
				providerPromptCacheKey: moveOff ? original.id : original.providerPromptCacheKey,
				timestampMatches: true,
			};
			expect(id !== original.id).toBe(moveOff);
			expect(identity(manager.getHeader())).toEqual(expected);
			expect(identity(journalHeader(await Bun.file(file).text()))).toEqual(expected);
			expect(manager.getTaskSiblingCandidate()).toBe(moveOff ? undefined : candidate);
		});

		function failIndexedSiblingWrites(storage: IndexedSessionStorage, dir: string, destination: string) {
			const refuseSibling = (file: string) => {
				if (file.endsWith(".jsonl") && path.dirname(file) === dir && file !== destination) {
					throw new Error("destination unavailable");
				}
			};
			const write = storage.writeLinesAtomic.bind(storage);
			const atomic = spyOn(storage, "writeLinesAtomic").mockImplementation(async (file, lines, options) => {
				refuseSibling(file);
				await write(file, lines, options);
			});
			const writeSync = storage.writeLinesSync.bind(storage);
			const sync = spyOn(storage, "writeLinesSync").mockImplementation((file, lines, options) => {
				refuseSibling(file);
				writeSync(file, lines, options);
			});
			return () => {
				sync.mockRestore();
				atomic.mockRestore();
			};
		}

		async function loseSqlClaimDuringMove(db: LeaseDb, scope: AsyncDisposableStack, withChild = false) {
			const storage = await db.open({ lease: STILL });
			const cwd = db.dir.path();
			const dir = db.dir.join("source");
			const movedDir = db.dir.join("moved");
			const movedCwd = db.dir.join("moved-cwd");
			await fs.promises.mkdir(movedCwd);
			const manager = SessionManager.create(cwd, dir, storage, { suppressBreadcrumb: true });
			scope.defer(() => manager.close());
			for (const text of A_WHOLE) manager.appendMessage(userTurn(text));
			await manager.ensureOnDisk();
			const a = manager.getSessionFile();
			if (!a) throw new Error("Expected A's stored journal");
			const before = { id: manager.getSessionId(), cwd, dir, mark: manager.getLeftSessionsMark() };
			const destination = path.join(movedDir, path.basename(a));
			if (withChild) {
				await storage.writeText(
					path.join(a.slice(0, -".jsonl".length), "Worker.jsonl"),
					transcript("worker", "Worker's earlier turn", cwd),
				);
				await storage.drain();
			}
			const session = await attachSession(db.dir, manager);
			scope.defer(() => session.dispose());

			const peer = db.adapter === "sqlite" ? undefined : await db.open({ lease: STILL });
			let renamed = false;
			const rename = storage.renameNoReplace.bind(storage);
			const renames = spyOn(storage, "renameNoReplace").mockImplementation(async (from, to) => {
				await rename(from, to);
				if (from !== a || to !== destination) return;
				renamed = true;
				if (!peer) return;
				await db.ageLease(before.id, STILL.expiryMs + 30_000);
				const release = await peer.acquireSessionClaim?.(before.id, destination);
				if (!release) throw new Error("Expected another store to take A's expired lease");
				scope.defer(release);
			});
			scope.defer(() => {
				renames.mockRestore();
			});
			if (!peer) {
				// SQLite's lease is an OS lock. The rewrite reads the injected signal after relocation's fence clears.
				const claimLost = storage.sessionClaimLost?.bind(storage);
				const claims = spyOn(storage, "sessionClaimLost").mockImplementation(
					id => (renamed && id === before.id) || claimLost?.(id) === true,
				);
				scope.defer(() => {
					claims.mockRestore();
				});
			}
			const restoreWrites = failIndexedSiblingWrites(storage, movedDir, destination);
			const outcome = await outcomeOf(session.moveSession(movedCwd, movedDir)).finally(restoreWrites);
			return { a, before, destination, manager, outcome, storage };
		}

		for (const { adapter, url } of LEASE_BACKENDS) {
			it.skipIf(!url)(
				`moves back to a sibling key on ${adapter} when the SQL claim is lost after the rename and the sibling write fails`,
				async () => {
					await using db = await openLeaseDb(adapter, url ?? "");
					await using scope = new AsyncDisposableStack();
					const { a, before, destination, manager, outcome } = await loseSqlClaimDuringMove(db, scope);
					const file = manager.getSessionFile() ?? "";
					const named = (await db.row(file))?.content ?? "";
					const id = manager.getSessionId();
					const after = {
						sibling: id !== before.id,
						ownLease: sessionLeaseId(file) === id,
						named: { id: journalHeader(named)?.id === id, dir: path.dirname(file), marks: marksIn(named) },
						cwd: manager.getCwd(),
						dir: manager.getSessionDir(),
						left: manager.getLeftSessions(before.mark),
						inSource: (await db.paths()).filter(key => path.dirname(key) === before.dir),
						source: (await db.row(a)) !== undefined,
						destination: journalHeader((await db.row(destination))?.content ?? "")?.id,
					};
					manager.appendMessage(userTurn(C_TEXT));
					await manager.flush();

					expect(outcome).toBe("failed: destination unavailable");
					expect({ after, next: (await db.row(file))?.content.includes(C_TEXT) }).toEqual({
						after: {
							sibling: true,
							ownLease: true,
							named: { id: true, dir: before.dir, marks: A_WHOLE },
							cwd: before.cwd,
							dir: before.dir,
							left: [{ id: before.id, file: destination }],
							inSource: [file],
							source: false,
							destination: before.id,
						},
						next: true,
					});
				},
			);
		}

		for (const { adapter, url } of ROW_LEASE_BACKENDS) {
			it.skipIf(!url)(`flush reports a ${adapter} fence refusal without a local lease-loss callback`, async () => {
				await using db = await openLeaseDb(adapter, url ?? "");
				await using scope = new AsyncDisposableStack();
				const storage = await db.open({ lease: STILL });
				const manager = SessionManager.create(db.dir.path(), db.dir.join("sessions"), storage, {
					suppressBreadcrumb: true,
				});
				scope.defer(async () => {
					await manager.close().catch(() => undefined);
				});
				manager.appendMessage(userTurn(A_ROOT));
				await manager.ensureOnDisk();
				const file = manager.getSessionFile();
				if (!file) throw new Error("Expected a journal before transferring its lease");
				const id = manager.getSessionId();
				const before = (await db.row(file))?.content;
				expect(before).toContain(A_ROOT);

				// Model a path the store no longer claims, as can happen after relocating an unpublished sibling.
				// The second store acquires a real database lease and the first store's append runs the real fence.
				await storage.releaseHeldClaims?.();
				const peer = await db.open({ lease: STILL });
				const release = await peer.acquireSessionClaim?.(id, file);
				if (!release) throw new Error("Expected the peer to hold the lease");
				scope.defer(release);
				const refusals: Error[] = [];
				const openWriter = storage.openWriter.bind(storage);
				const writers = spyOn(storage, "openWriter").mockImplementation((key, options) =>
					openWriter(key, {
						...options,
						onError(error) {
							refusals.push(error);
							options?.onError?.(error);
						},
					}),
				);
				scope.defer(() => {
					writers.mockRestore();
				});

				manager.appendMessage(userTurn(C_TEXT));
				const outcome = await outcomeOf(manager.flush());
				const rewrite = await outcomeOf(manager.ensureOnDisk());
				expect(refusals).toContainEqual(expect.objectContaining({ path: file, sessionId: id }));
				expect(refusals[0]).toBeInstanceOf(SessionLeaseLostError);
				expect((await db.row(file))?.content).toBe(before);
				expect(outcome).toStartWith("failed: ");
				expect(rewrite).toStartWith("failed: ");
			});
		}

		it("a late subagent write follows its parent's sibling back to the source directory", async () => {
			await using db = await openLeaseDb("sqlite", "sqlite");
			await using scope = new AsyncDisposableStack();
			const { destination, manager, outcome, storage } = await loseSqlClaimDuringMove(db, scope, true);
			expect(outcome).toBe("failed: destination unavailable");
			const parent = manager.getSessionFile();
			if (!parent) throw new Error("Expected the parent's journal after rollback");
			const childAt = (file: string) => path.join(file.slice(0, -".jsonl".length), "Worker.jsonl");
			const leftChild = childAt(destination);
			const child = await SessionManager.open(leftChild, undefined, storage, {
				suppressBreadcrumb: true,
				throwIfMissing: true,
			});
			scope.defer(() => child.close());
			await child.claimOpenedSession();
			// Let the manager follow the injected lease loss before the late write. SQLite itself can still write
			// at the old key once the manager releases its OS lock.
			child.isOwnedElsewhere();
			await child.flush();
			child.appendMessage(userTurn("Worker's late turn"));
			await child.flush();
			const followed = (await db.row(childAt(parent)))?.content ?? "";

			expect({ file: child.getSessionFile(), id: journalHeader(followed)?.id }).toEqual({
				file: childAt(parent),
				id: "worker",
			});
			expect(followed).toContain("Worker's earlier turn");
			expect(followed).toContain("Worker's late turn");
			expect((await db.row(leftChild))?.content).not.toContain("Worker's late turn");
		});
	});

	describe("a transition that rolls back leaves no session in the history of sessions left", () => {
		/** One transition, the fault that stops it before its commit, and how it runs. */
		interface Row {
			name: string;
			fault: (world: World) => unknown;
			run: (world: World) => Promise<unknown>;
		}
		const resetMemoryFails = () =>
			spyOn(SessionMemory.prototype, "resetContextForNewTranscript").mockRejectedValueOnce(
				new Error("cannot reset memory"),
			);
		const installFails = ({ session }: World) =>
			spyOn(session.agent, "reset").mockImplementationOnce(fail("cannot install the conversation"));
		const rows: Row[] = [
			{ name: "/new", fault: installFails, run: ({ session }) => session.newSession() },
			{ name: "/delete", fault: installFails, run: ({ session }) => session.newSession({ drop: true }) },
			{ name: "branch", fault: resetMemoryFails, run: ({ session }) => session.branch(entryOf(session, A_LATER)) },
			{ name: "entry fork", fault: resetMemoryFails, run: ({ session }) => session.fork(entryOf(session, A_ROOT)) },
			{ name: "/btw promotion", fault: resetMemoryFails, run: ({ session }) => promoteBtw(session) },
			{
				name: "switch",
				fault: () =>
					spyOn(SessionAdvisors.prototype, "restoreCost").mockImplementationOnce(fail("advisor hand-over")),
				run: ({ session, b }) => session.switchSession(b),
			},
			{
				name: "whole fork",
				fault: ({ manager, a }) => failWholeWritesExcept(manager, a),
				run: ({ session }) => session.fork(),
			},
		];

		it.each(rows)(
			"a $name that fails before its commit rejects on A and records no session left",
			async ({ fault, run }) => {
				using tempDir = TempDir.createSync("@omp-manager-truth-left-");
				const world = await runA(tempDir);
				const { a, manager } = world;
				const mark = manager.getLeftSessionsMark();
				fault(world);

				const outcome = await outcomeOf(run(world));

				expect({
					failed: outcome.startsWith("failed: "),
					file: manager.getSessionFile(),
					left: manager.getLeftSessions(mark),
				}).toEqual({ failed: true, file: a, left: [] });
			},
		);

		// The new journal's directory is a directory under an ordinary file: the system refuses it (ENOTDIR), no mock.
		it("a /new into a directory that cannot exist rejects on A and records no session left", async () => {
			using tempDir = TempDir.createSync("@omp-manager-truth-enotdir-");
			const { a, session, manager } = await runA(tempDir);
			const blocker = tempDir.join("ordinary-file");
			fs.writeFileSync(blocker, "not a directory");
			const before = { id: manager.getSessionId(), mark: manager.getLeftSessionsMark() };

			const outcome = await outcomeOf(session.newSession({ sessionDir: path.join(blocker, "journals") }));

			expect(outcome).toContain("ENOTDIR");
			expect({
				id: manager.getSessionId(),
				file: manager.getSessionFile(),
				left: manager.getLeftSessions(before.mark),
			}).toEqual({ id: before.id, file: a, left: [] });
		});

		// A left once before, then came back to: the rolled-back /new leaves A recorded as it was, not as a newer leave.
		it("a /new that fails before its commit keeps the earlier record of A where it was", async () => {
			using tempDir = TempDir.createSync("@omp-manager-truth-earlier-");
			const { a, b, session, manager } = await runA(tempDir);
			const idA = manager.getSessionId();
			const toB = await outcomeOf(session.switchSession(b));
			const idB = manager.getSessionId();
			const backToA = await outcomeOf(session.switchSession(a));
			const history = manager.getLeftSessions();
			installFails({ a, b, session, manager });

			const outcome = await outcomeOf(session.newSession());

			const left = [
				{ id: idA, file: a },
				{ id: idB, file: b },
			];
			const after = {
				toB,
				backToA,
				history,
				outcome,
				file: manager.getSessionFile(),
				left: manager.getLeftSessions(),
			};
			expect(after).toEqual({
				toB: "ran: true",
				backToA: "ran: true",
				history: left,
				outcome: "failed: cannot install the conversation",
				file: a,
				left,
			});
		});

		// A control: a transition that commits keeps its record.
		it("a /new that commits records A once", async () => {
			using tempDir = TempDir.createSync("@omp-manager-truth-committed-");
			const { a, session, manager } = await runA(tempDir);
			const before = { id: manager.getSessionId(), mark: manager.getLeftSessionsMark() };

			const outcome = await outcomeOf(session.newSession());

			expect({
				outcome,
				moved: manager.getSessionFile() !== a,
				left: manager.getLeftSessions(before.mark),
			}).toEqual({ outcome: "ran: true", moved: true, left: [{ id: before.id, file: a }] });
		});
	});
});
