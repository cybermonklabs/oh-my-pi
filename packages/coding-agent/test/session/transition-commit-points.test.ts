/**
 * Each session transition commits at one step. A failure before that step leaves the session where it was: no journal
 * deleted, no journal left that the resume picker lists, nothing written into another journal, the manager on the
 * journal it had, and the agent's messages agreeing with the manager's context. A failure after it does not undo the
 * transition: the transition resolves, and the failure is reported once ({@link FailuresAfterCommit}).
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
import type { ExtensionFactory } from "@oh-my-pi/pi-coding-agent/extensibility/extensions";
import { AgentLifecycleManager } from "@oh-my-pi/pi-coding-agent/registry/agent-lifecycle";
import { AgentRegistry } from "@oh-my-pi/pi-coding-agent/registry/agent-registry";
import { createAgentSession } from "@oh-my-pi/pi-coding-agent/sdk";
import type { AgentSession } from "@oh-my-pi/pi-coding-agent/session/agent-session";
import { AuthStorage } from "@oh-my-pi/pi-coding-agent/session/auth-storage";
import { BashRunner } from "@oh-my-pi/pi-coding-agent/session/bash-runner";
import { INTERRUPTED_TURN_ERROR, SESSION_EXIT_CUSTOM_TYPE } from "@oh-my-pi/pi-coding-agent/session/exit-diagnostics";
import { FailuresAfterCommit } from "@oh-my-pi/pi-coding-agent/session/failures-after-commit";
import { SessionAdvisors } from "@oh-my-pi/pi-coding-agent/session/session-advisors";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import { SessionMemory } from "@oh-my-pi/pi-coding-agent/session/session-memory";
import { FileSessionStorage } from "@oh-my-pi/pi-coding-agent/session/session-storage";
import { SessionTools } from "@oh-my-pi/pi-coding-agent/session/session-tools";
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
	journalRecords,
	marksIn,
	outcomeOf,
	writeJournal,
} from "../helpers/transition-journals";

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

/** The journals in `dir`, by name. */
function journalsIn(dir: string): string[] {
	return fs
		.readdirSync(dir)
		.filter(name => name.endsWith(".jsonl"))
		.sort();
}

/** Whether `file` exists and holds `text`. */
function holds(file: string, text: string): boolean {
	return fs.existsSync(file) && fs.readFileSync(file, "utf8").includes(text);
}

/** How often `text` occurs in `value` (text, or anything as JSON). */
function count(value: unknown, text: string): number {
	return (typeof value === "string" ? value : JSON.stringify(value)).split(text).length - 1;
}

/** A failure the test injects. */
function fail(message: string): () => never {
	return () => {
		throw new Error(message);
	};
}

describe("a session transition commits at one step", () => {
	let sharedDir: TempDir;
	let authStorage: AuthStorage;
	let modelRegistry: ModelRegistry;
	const openSessions: AgentSession[] = [];
	const openManagers: SessionManager[] = [];

	beforeAll(async () => {
		sharedDir = TempDir.createSync("@omp-commit-points-shared-");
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
	 * The main agent's real session running journal A (both A turns), built as `omp --resume` builds one, with
	 * `extensions` loaded; journal B (B's turn) in another root.
	 */
	async function runA(tempDir: TempDir, options?: { extensions?: ExtensionFactory[] }) {
		const a = await writeJournal(tempDir.join("a"), tempDir.path(), A_WHOLE);
		const b = await writeJournal(tempDir.join("b"), tempDir.path(), [B_TEXT]);
		const sessionManager = await SessionManager.open(a, path.dirname(a), new FileSessionStorage(), {
			suppressBreadcrumb: true,
			throwIfMissing: true,
		});
		openManagers.push(sessionManager);
		const { session } = await createAgentSession({
			cwd: tempDir.path(),
			agentDir: tempDir.path(),
			authStorage,
			modelRegistry,
			sessionManager,
			settings: Settings.isolated(),
			disableExtensionDiscovery: true,
			extensions: options?.extensions,
			skills: [],
			contextFiles: [],
			promptTemplates: [],
			slashCommands: [],
			enableMCP: false,
			enableLsp: false,
			skipPythonPreflight: true,
		});
		openSessions.push(session);
		return { a, b, session, manager: sessionManager };
	}

	/** Another anthropic model than the session's. */
	function otherModel(session: AgentSession) {
		const other = modelRegistry.find("anthropic", "claude-sonnet-4-5");
		if (!other || other.id === session.model?.id) throw new Error("Expected another anthropic model");
		return other;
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

	describe("/delete and /new", () => {
		// The new journal's directory is a directory under an ordinary file: the system refuses it (ENOTDIR), no mock.
		it.each([
			{ name: "/delete", drop: true },
			{ name: "/new", drop: false },
		])(
			"$name into a directory that cannot exist rejects and leaves the session on its journal, which a retry leaves",
			async ({ drop }) => {
				using tempDir = TempDir.createSync("@omp-commit-points-enotdir-");
				const { a, session, manager } = await runA(tempDir);
				const blocker = tempDir.join("ordinary-file");
				fs.writeFileSync(blocker, "not a directory");
				const before = {
					dir: manager.getSessionDir(),
					id: manager.getSessionId(),
					journals: journalsIn(path.dirname(a)),
				};

				const outcome = await outcomeOf(session.newSession({ sessionDir: path.join(blocker, "journals"), drop }));
				const after = {
					dir: manager.getSessionDir(),
					id: manager.getSessionId(),
					file: manager.getSessionFile(),
					journals: journalsIn(path.dirname(a)),
					live: marksIn(session.agent.state.messages),
				};
				manager.appendMessage({ role: "user", content: C_TEXT, timestamp: Date.now() });
				await manager.flush();
				const nextInA = holds(a, C_TEXT);
				const retry = await outcomeOf(session.newSession({ drop }));

				expect(outcome).toContain("ENOTDIR");
				expect({ after, nextInA, retry }).toEqual({
					after: { ...before, file: a, live: A_WHOLE },
					nextInA: true,
					retry: "ran: true",
				});
			},
		);

		it("/delete whose delete of the old journal fails resolves on the new session, keeps the old journal, and reports the failure once", async () => {
			using tempDir = TempDir.createSync("@omp-commit-points-delete-fails-");
			const { a, session, manager } = await runA(tempDir);
			spyOn(manager.getStorage(), "deleteSessionWithArtifacts").mockRejectedValueOnce(
				new Error("old journal still locked"),
			);
			const failures = new FailuresAfterCommit();

			const outcome = await outcomeOf(session.newSession({ drop: true, failuresAfterCommit: failures }));
			const id = manager.getSessionId();

			expect({
				outcome,
				onNew: manager.getSessionFile() !== a,
				live: marksIn(session.agent.state.messages),
				oldKept: holds(a, A_LATER),
				failures: failures.messages,
			}).toEqual({
				outcome: "ran: true",
				onNew: true,
				live: [],
				oldKept: true,
				failures: [`Started new session ${id}, but finishing the new session failed: old journal still locked`],
			});
		});

		it("/new whose install of the empty conversation fails rejects and leaves no new journal on disk", async () => {
			using tempDir = TempDir.createSync("@omp-commit-points-new-install-");
			const { a, session, manager } = await runA(tempDir);
			const before = { id: manager.getSessionId(), journals: journalsIn(path.dirname(a)) };
			spyOn(session.agent, "reset").mockImplementationOnce(fail("cannot install the conversation"));

			const outcome = await outcomeOf(session.newSession());

			expect({
				outcome,
				id: manager.getSessionId(),
				file: manager.getSessionFile(),
				journals: journalsIn(path.dirname(a)),
				live: marksIn(session.agent.state.messages),
			}).toEqual({
				outcome: "failed: cannot install the conversation",
				id: before.id,
				file: a,
				journals: before.journals,
				live: A_WHOLE,
			});
		});
	});

	describe("copies of the session: whole fork, branch, entry fork, /btw", () => {
		it("a whole-session fork whose new journal fails to write rejects on the old id and file, and the next append lands there", async () => {
			using tempDir = TempDir.createSync("@omp-commit-points-fork-");
			const { a, session, manager } = await runA(tempDir);
			const before = { id: manager.getSessionId(), journals: journalsIn(path.dirname(a)) };
			const writes = failWholeWritesExcept(manager, a);

			const outcome = await outcomeOf(session.fork());
			writes.mockRestore();
			const after = {
				id: manager.getSessionId(),
				file: manager.getSessionFile(),
				journals: journalsIn(path.dirname(a)),
			};
			manager.appendMessage({ role: "user", content: C_TEXT, timestamp: Date.now() });
			await manager.flush();

			expect(outcome).toContain("destination unavailable");
			expect({ after, nextInA: holds(a, C_TEXT) }).toEqual({
				after: { ...before, file: a },
				nextInA: true,
			});
		});

		it.each([
			{ name: "branch", run: (session: AgentSession) => session.branch(entryOf(session, A_LATER)) },
			{ name: "entry fork", run: (session: AgentSession) => session.fork(entryOf(session, A_ROOT)) },
			{ name: "/btw promotion", run: promoteBtw },
		])(
			"a $name whose memory reset fails before the commit rejects and leaves no copy for the resume picker",
			async ({ run }) => {
				using tempDir = TempDir.createSync("@omp-commit-points-copy-");
				const { a, session, manager } = await runA(tempDir);
				const listed = async () =>
					(await SessionManager.list(tempDir.path(), path.dirname(a), manager.getStorage())).map(info => info.id);
				const before = { listed: await listed(), journals: journalsIn(path.dirname(a)) };
				spyOn(SessionMemory.prototype, "resetContextForNewTranscript").mockRejectedValueOnce(
					new Error("cannot reset memory"),
				);

				const outcome = await outcomeOf(run(session));

				expect(before.listed.length).toBeGreaterThan(0);
				expect({
					outcome,
					file: manager.getSessionFile(),
					listed: await listed(),
					journals: journalsIn(path.dirname(a)),
				}).toEqual({ outcome: "failed: cannot reset memory", file: a, ...before });
			},
		);
	});

	describe("switch and reload", () => {
		it("a switch with an explicit model whose advisor hand-over fails before the commit leaves B byte for byte, and one that commits records the model", async () => {
			using tempDir = TempDir.createSync("@omp-commit-points-switch-model-");
			const { a, b, session } = await runA(tempDir);
			const model = otherModel(session);
			const bBefore = fs.readFileSync(b, "utf8");
			let flushedOnB = 0;
			// Whatever the switch has queued for B by then reaches the disk: the hook runs before the commit.
			session.setSessionSwitchReconciler(async () => {
				if (session.sessionManager.getSessionFile() !== b) return;
				await session.sessionManager.flush();
				flushedOnB++;
			});
			spyOn(SessionAdvisors.prototype, "restoreCost").mockImplementationOnce(fail("advisor hand-over"));

			const failed = await outcomeOf(session.switchSession(b, { model }));
			const afterFailure = { file: session.sessionFile, b: fs.readFileSync(b, "utf8"), flushedOnB };
			// The same switch without the fault: the model is recorded in B, once, at its commit.
			const committed = await outcomeOf(session.switchSession(b, { model }));
			await session.sessionManager.flush();

			expect({ failed, afterFailure, committed, models: (await journalRecords(b)).modelChanges }).toEqual({
				failed: "failed: advisor hand-over",
				afterFailure: { file: a, b: bBefore, flushedOnB: 1 },
				committed: "ran: true",
				models: [`${model.provider}/${model.id}`],
			});
		});

		it("a reload of an interrupted turn that fails before the commit writes no abort, and one that commits writes it once", async () => {
			using tempDir = TempDir.createSync("@omp-commit-points-reload-");
			const { a, session, manager } = await runA(tempDir);
			// The process that wrote A stopped during its last turn: a reload records that turn's abort.
			manager.appendCustomEntry(SESSION_EXIT_CUSTOM_TYPE, {
				reason: "sigterm",
				kind: "signal",
				recordedAt: new Date().toISOString(),
			});
			await manager.flush();
			const aborts = () => ({
				disk: count(fs.readFileSync(a, "utf8"), INTERRUPTED_TURN_ERROR),
				manager: count(manager.getEntries(), INTERRUPTED_TURN_ERROR),
				agent: count(session.agent.state.messages, INTERRUPTED_TURN_ERROR),
			});
			const before = aborts();
			spyOn(SessionTools.prototype, "followBranchDeclarations").mockImplementationOnce(
				fail("cannot restore the tool declarations"),
			);

			const failed = await outcomeOf(session.reload());
			await manager.flush();
			const afterFailure = aborts();
			const committed = await outcomeOf(session.reload());
			await manager.flush();

			expect({ before, failed, afterFailure, committed, afterCommit: aborts() }).toEqual({
				before: { disk: 0, manager: 0, agent: 0 },
				failed: "failed: cannot restore the tool declarations",
				afterFailure: { disk: 0, manager: 0, agent: 0 },
				committed: "ran: undefined",
				afterCommit: { disk: 1, manager: 1, agent: 1 },
			});
		});

		it("a switch whose commit reconciler and session-change observer both throw resolves on B and reports both", async () => {
			using tempDir = TempDir.createSync("@omp-commit-points-switch-observers-");
			const { b, session } = await runA(tempDir);
			session.setSessionBeforeSwitchReconciler(async () => {});
			session.setSessionCommitReconciler(async outcome => {
				if (outcome === "committed") throw new Error("the commit reconciler failed");
			});
			session.registerSessionChangeCallback(fail("the session-change observer failed"));
			const failures = new FailuresAfterCommit();

			const outcome = await outcomeOf(session.switchSession(b, { failuresAfterCommit: failures }));
			const moved = `Switched to session ${session.sessionManager.getSessionId()}, but finishing the switch failed`;

			expect({
				outcome,
				file: session.sessionFile,
				live: marksIn(session.agent.state.messages),
				failures: [...failures.messages].sort(),
			}).toEqual({
				outcome: "ran: true",
				file: b,
				live: [B_TEXT],
				failures: [`${moved}: the commit reconciler failed`, `${moved}: the session-change observer failed`],
			});
		});

		it("a switch whose step after the commit throws a value with no string form resolves on B and reports it once", async () => {
			using tempDir = TempDir.createSync("@omp-commit-points-switch-null-proto-");
			const { b, session } = await runA(tempDir);
			const finish = BashRunner.prototype.finishSessionTransition;
			spyOn(BashRunner.prototype, "finishSessionTransition").mockImplementation(function (
				this: BashRunner,
				...args: Parameters<BashRunner["finishSessionTransition"]>
			) {
				finish.apply(this, args);
				if (args[1]) throw Object.create(null);
			});
			const failures = new FailuresAfterCommit();

			const outcome = await outcomeOf(session.switchSession(b, { failuresAfterCommit: failures }));

			expect({ outcome, file: session.sessionFile, failures: failures.messages }).toEqual({
				outcome: "ran: true",
				file: b,
				failures: [
					`Switched to session ${session.sessionManager.getSessionId()}, but finishing the switch failed: [object Object]`,
				],
			});
		});

		it("a switch whose binding observer throws a value with no string form at the publish resolves on B and reports it once", async () => {
			using tempDir = TempDir.createSync("@omp-commit-points-switch-binding-");
			const { b, session } = await runA(tempDir);
			let armed = true;
			session.onSessionBindingChanged(file => {
				if (!armed || file !== b) return;
				armed = false;
				throw Object.create(null);
			});
			const failures = new FailuresAfterCommit();

			const outcome = await outcomeOf(session.switchSession(b, { failuresAfterCommit: failures }));

			expect({
				outcome,
				thrown: !armed,
				file: session.sessionFile,
				live: marksIn(session.agent.state.messages),
				failures: failures.messages,
			}).toEqual({
				outcome: "ran: true",
				thrown: true,
				file: b,
				live: [B_TEXT],
				failures: [
					`Switched to session ${session.sessionManager.getSessionId()}, but finishing the switch failed: [object Object]`,
				],
			});
		});
	});

	describe("/clear", () => {
		it("a reset whose queue release throws after the messages are gone resolves, the agent and the manager both empty, and reports it once", async () => {
			using tempDir = TempDir.createSync("@omp-commit-points-clear-");
			const { session, manager } = await runA(tempDir);
			const dropped = session.agent.state.messages.length;
			spyOn(session.agent, "clearAllQueues").mockImplementationOnce(fail("cannot release the queues"));
			const failures = new FailuresAfterCommit();

			const outcome = await outcomeOf(session.resetSessionContext({ failuresAfterCommit: failures }));

			expect({
				outcome,
				live: marksIn(session.agent.state.messages),
				manager: marksIn(manager.buildSessionContext().messages),
				failures: failures.messages,
			}).toEqual({
				outcome: `ran: ${JSON.stringify({ droppedCount: dropped })}`,
				live: [],
				manager: [],
				failures: ["Cleared the context, but finishing the reset failed: cannot release the queues"],
			});
		});
	});

	describe("/tree", () => {
		/** Record an `ask` call answered after A's turns, and a turn after the answer. */
		async function answeredAsk(manager: SessionManager): Promise<string> {
			manager.appendMessage({
				...createAssistantMessage("asking"),
				content: [{ type: "toolCall", id: "ask-1", name: "ask", arguments: { questions: [] } }],
			});
			const ask = manager.appendMessage({
				role: "toolResult",
				toolName: "ask",
				toolCallId: "ask-1",
				content: [{ type: "text", text: "the first answer" }],
				isError: false,
				timestamp: Date.now(),
			});
			manager.appendMessage({ role: "user", content: "a turn after the answer", timestamp: Date.now() });
			await manager.flush();
			return ask;
		}
		const NEW_ANSWER = "MARK_NEW_ANSWER";

		it("an ask re-answer whose shell detach fails rejects with nothing recorded and the leaf where it was", async () => {
			using tempDir = TempDir.createSync("@omp-commit-points-tree-detach-");
			const { a, session, manager } = await runA(tempDir);
			const ask = await answeredAsk(manager);
			const before = { leaf: manager.getLeafId(), entries: manager.getEntries().length };
			spyOn(BashRunner.prototype, "beginSessionTransition").mockImplementationOnce(fail("cannot detach the shell"));

			const outcome = await outcomeOf(
				session.navigateTree(ask, {
					allowAskReopen: true,
					reanswerAskResult: { content: [{ type: "text", text: NEW_ANSWER }] },
				}),
			);
			await manager.flush();

			expect({
				outcome,
				leaf: manager.getLeafId(),
				entries: manager.getEntries().length,
				onDisk: holds(a, NEW_ANSWER),
				live: count(session.agent.state.messages, NEW_ANSWER),
			}).toEqual({ outcome: "failed: cannot detach the shell", ...before, onDisk: false, live: 0 });
		});

		// A control for the row above: the re-answer is the commit, so a shell step after it is reported, not rejected.
		it("an ask re-answer whose shell hand-back fails after the commit resolves with the answer recorded and reports it once", async () => {
			using tempDir = TempDir.createSync("@omp-commit-points-tree-finish-");
			const { a, session, manager } = await runA(tempDir);
			const ask = await answeredAsk(manager);
			const finish = BashRunner.prototype.finishSessionTransition;
			spyOn(BashRunner.prototype, "finishSessionTransition").mockImplementation(function (
				this: BashRunner,
				...args: Parameters<BashRunner["finishSessionTransition"]>
			) {
				finish.apply(this, args);
				if (args[1]) throw new Error("cannot hand the shell back");
			});
			const failures = new FailuresAfterCommit();

			const result = await session.navigateTree(ask, {
				allowAskReopen: true,
				reanswerAskResult: { content: [{ type: "text", text: NEW_ANSWER }] },
				failuresAfterCommit: failures,
			});
			await manager.flush();

			expect({
				committed: result.askReanswerCommitted,
				onDisk: holds(a, NEW_ANSWER),
				agentAgrees:
					marksIn(session.agent.state.messages).join() === marksIn(manager.buildSessionContext().messages).join(),
				live: count(session.agent.state.messages, NEW_ANSWER),
				failures: failures.messages,
			}).toEqual({
				committed: true,
				onDisk: true,
				agentAgrees: true,
				live: 1,
				failures: [
					"Moved to another point of the session tree, but finishing the navigation failed: cannot hand the shell back",
				],
			});
		});

		it("a navigation whose summary read-back fails after the summary is on the branch resolves there and reports it once", async () => {
			using tempDir = TempDir.createSync("@omp-commit-points-tree-summary-");
			const SUMMARY = "MARK_TREE_SUMMARY";
			const { a, session, manager } = await runA(tempDir, {
				extensions: [api => api.on("session_before_tree", async () => ({ summary: { summary: SUMMARY } }))],
			});
			const target = entryOf(session, A_ROOT);
			const getEntry = manager.getEntry.bind(manager);
			let armed = true;
			spyOn(manager, "getEntry").mockImplementation(id => {
				const entry = getEntry(id);
				if (armed && entry?.type === "branch_summary") {
					armed = false;
					throw new Error("cannot read the summary back");
				}
				return entry;
			});
			const failures = new FailuresAfterCommit();

			const outcome = await outcomeOf(
				session.navigateTree(target, { summarize: true, failuresAfterCommit: failures }),
			);
			await manager.flush();
			const context = manager.buildSessionContext().messages;

			expect({
				outcome: outcome.startsWith("ran: ") ? "ran" : outcome,
				onDisk: holds(a, SUMMARY),
				live: {
					marks: marksIn(session.agent.state.messages),
					summaries: count(session.agent.state.messages, SUMMARY),
				},
				manager: { marks: marksIn(context), summaries: count(context, SUMMARY) },
				failures: failures.messages,
			}).toEqual({
				outcome: "ran",
				onDisk: true,
				// The root turn goes back to the editor: the branch holds the summary alone.
				live: { marks: [], summaries: 1 },
				manager: { marks: [], summaries: 1 },
				failures: [
					"Moved to another point of the session tree, but finishing the navigation failed: cannot read the summary back",
				],
			});
		});

		it("a navigation whose first context build after the commit fails resolves with the agent on the manager's branch, and reports it once", async () => {
			using tempDir = TempDir.createSync("@omp-commit-points-tree-rebuild-");
			const { session, manager } = await runA(tempDir);
			const leafBefore = manager.getLeafId();
			const build = manager.buildSessionContext.bind(manager);
			let armed = true;
			spyOn(manager, "buildSessionContext").mockImplementation(options => {
				if (armed && manager.getLeafId() !== leafBefore) {
					armed = false;
					throw new Error("cannot build the branch's context");
				}
				return build(options);
			});
			const failures = new FailuresAfterCommit();

			// The later A turn goes back to the editor: the branch is A's root turn alone.
			const result = await session.navigateTree(entryOf(session, A_LATER), { failuresAfterCommit: failures });

			expect({
				thrown: !armed,
				editor: result.editorText,
				live: marksIn(session.agent.state.messages),
				manager: marksIn(manager.buildSessionContext().messages),
				returned: marksIn(result.sessionContext?.messages),
				failures: failures.messages,
			}).toEqual({
				thrown: true,
				editor: A_LATER,
				live: [A_ROOT],
				manager: [A_ROOT],
				returned: [A_ROOT],
				failures: [
					"Moved to another point of the session tree, but finishing the navigation failed: cannot build the branch's context",
				],
			});
		});
	});

	describe("/move", () => {
		it("a move whose rewrite at the destination fails moves back, rejects, and the next append lands in the source", async () => {
			using tempDir = TempDir.createSync("@omp-commit-points-move-");
			const { a, session, manager } = await runA(tempDir);
			const movedCwd = tempDir.join("moved-cwd");
			fs.mkdirSync(movedCwd, { recursive: true });
			const movedDir = tempDir.join("moved");
			const destination = path.join(movedDir, path.basename(a));
			const cwdBefore = manager.getCwd();
			const writes = failWholeWritesExcept(manager, a);

			const outcome = await outcomeOf(session.moveSession(movedCwd, movedDir));
			writes.mockRestore();
			const after = {
				file: manager.getSessionFile(),
				cwd: manager.getCwd(),
				source: holds(a, A_LATER),
				destination: fs.existsSync(destination),
			};
			manager.appendMessage({ role: "user", content: C_TEXT, timestamp: Date.now() });
			await manager.flush();

			expect(outcome).toContain("destination unavailable");
			expect({ after, nextInA: holds(a, C_TEXT) }).toEqual({
				after: { file: a, cwd: cwdBefore, source: true, destination: false },
				nextInA: true,
			});
		});

		it("a move whose move back fails too resolves at the destination and reports both causes once", async () => {
			using tempDir = TempDir.createSync("@omp-commit-points-move-back-");
			const { a, session, manager } = await runA(tempDir);
			const movedCwd = tempDir.join("moved-cwd");
			fs.mkdirSync(movedCwd, { recursive: true });
			const movedDir = tempDir.join("moved");
			const destination = path.join(movedDir, path.basename(a));
			failWholeWritesExcept(manager, a);
			const storage = manager.getStorage();
			const rename = storage.rename.bind(storage);
			spyOn(storage, "rename").mockImplementation(async (from, to) => {
				if (path.resolve(to) === path.resolve(a)) throw new Error("the source is unavailable");
				return rename(from, to);
			});
			const failures = new FailuresAfterCommit();

			const outcome = await outcomeOf(session.moveSession(movedCwd, movedDir, { failuresAfterCommit: failures }));

			expect({
				outcome,
				file: manager.getSessionFile(),
				cwd: manager.getCwd(),
				atDestination: holds(destination, A_LATER),
				source: fs.existsSync(a),
				failures: failures.messages.length,
			}).toEqual({
				outcome: "ran: undefined",
				file: destination,
				cwd: path.resolve(movedCwd),
				atDestination: true,
				source: false,
				failures: 1,
			});
			const [failure] = failures.messages;
			expect(failure).toStartWith(`Moved the session to ${path.resolve(movedCwd)}, but finishing the move failed: `);
			expect(failure).toContain("destination unavailable; moving it back failed too: ");
			expect(failure).toContain("the source is unavailable");
		});
	});
});
