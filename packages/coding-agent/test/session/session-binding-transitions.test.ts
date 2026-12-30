/**
 * A transition that moves a session to another conversation — a switch, a new session, a branch or a fork at an
 * entry, a `/btw` branch — publishes the agent's binding (the journal the registry names for it) only together
 * with that journal's messages. Each moves the manager to the new journal and puts the new messages in the agent
 * at different points, with awaits between, and can fail in between. A reader that runs at any of those awaits (on
 * this thread, or on a worker through its call to this one) must find the path and the messages of one
 * conversation: the old one whole through every step that can still roll the transition back, the new one from the
 * step that commits it, and the old one whole again from the step that restores it on a rollback.
 */
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, spyOn, vi } from "bun:test";
import * as fs from "node:fs";
import * as path from "node:path";
// The SDK first, as the session runtime loads it: the thread services below import it back.
import "@oh-my-pi/pi-coding-agent/sdk";
import { ModelRegistry } from "@oh-my-pi/pi-coding-agent/config/model-registry";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import type { ExtensionFactory } from "@oh-my-pi/pi-coding-agent/extensibility/extensions";
import { AgentLifecycleManager } from "@oh-my-pi/pi-coding-agent/registry/agent-lifecycle";
import { AgentRegistry, MAIN_AGENT_ID } from "@oh-my-pi/pi-coding-agent/registry/agent-registry";
import { createAgentSession } from "@oh-my-pi/pi-coding-agent/sdk";
import type { AgentSession } from "@oh-my-pi/pi-coding-agent/session/agent-session";
import { AuthStorage } from "@oh-my-pi/pi-coding-agent/session/auth-storage";
import { BashRunner } from "@oh-my-pi/pi-coding-agent/session/bash-runner";
import { FailuresAfterCommit } from "@oh-my-pi/pi-coding-agent/session/failures-after-commit";
import { SessionAdvisors } from "@oh-my-pi/pi-coding-agent/session/session-advisors";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import { SessionMemory } from "@oh-my-pi/pi-coding-agent/session/session-memory";
import { FileSessionStorage } from "@oh-my-pi/pi-coding-agent/session/session-storage";
import { SessionTools } from "@oh-my-pi/pi-coding-agent/session/session-tools";
import { RemoteAgentSession } from "@oh-my-pi/pi-coding-agent/thread/remote-agent-session";
import type { SessionMessagesDelta } from "@oh-my-pi/pi-coding-agent/thread/session-mirror";
import { agentsThreadService } from "@oh-my-pi/pi-coding-agent/thread/services/agents";
import { identityThreadService } from "@oh-my-pi/pi-coding-agent/thread/services/identity";
import { THREAD_SERVICES } from "@oh-my-pi/pi-coding-agent/thread/services/index";
import { TempDir } from "@oh-my-pi/pi-utils";
import type { HostedSessionProbe } from "../fixtures/hosted-session-worker";
import type { UrlReadProbe } from "../fixtures/url-read-worker";
import { createAssistantMessage } from "../helpers/agent-session-setup";
import { startServiceWorker } from "../helpers/service-worker";
import {
	A_LATER,
	A_ROOT,
	A_WHOLE,
	B_TEXT,
	BTW_ANSWER,
	BTW_QUESTION,
	type BindingView,
	bindingView as binding,
	C_TEXT,
	type Gate,
	gate,
	marksIn,
	outcomeOf,
	whole,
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

/** What a hook saw: the manager's journal, the session's messages, and the journal the registry named. */
interface HookView {
	manager: string | undefined;
	messages: string[];
	registry: string | null | undefined;
}

describe("a transition publishes the agent's journal only with that journal's messages", () => {
	let sharedDir: TempDir;
	let authStorage: AuthStorage;
	let modelRegistry: ModelRegistry;
	const openSessions: AgentSession[] = [];
	const openManagers: SessionManager[] = [];

	beforeAll(async () => {
		sharedDir = TempDir.createSync("@omp-session-binding-shared-");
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
	 * `extensions` loaded; journal B (B's turn, recorded in `bCwd`) in another root.
	 */
	async function runA(
		tempDir: TempDir,
		options?: { bCwd?: string; extensions?: ExtensionFactory[]; prepareA?: (manager: SessionManager) => void },
	) {
		const a = await writeJournal(tempDir.join("a"), tempDir.path(), A_WHOLE);
		const bCwd = options?.bCwd ?? tempDir.path();
		fs.mkdirSync(bCwd, { recursive: true });
		const b = await writeJournal(tempDir.join("b"), bCwd, [B_TEXT]);
		const sessionManager = await SessionManager.open(a, path.dirname(a), new FileSessionStorage(), {
			suppressBreadcrumb: true,
			throwIfMissing: true,
		});
		openManagers.push(sessionManager);
		if (options?.prepareA) {
			options.prepareA(sessionManager);
			await sessionManager.flush();
		}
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
		return { a, b, session, sessionManager, peer: tempDir.join("peer.jsonl") };
	}

	/** Every journal the registry is told the main agent runs, from now on, in order. */
	function publishedPaths(): (string | null | undefined)[] {
		const registry = AgentRegistry.global();
		const attach = registry.attachSession.bind(registry);
		const paths: (string | null | undefined)[] = [];
		spyOn(registry, "attachSession").mockImplementation((id, session, sessionFile, expected) => {
			if (id === MAIN_AGENT_ID) paths.push(sessionFile);
			return attach(id, session, sessionFile, expected);
		});
		return paths;
	}

	/**
	 * An extension that records what the session in `live` saw at each `event` hook, and passes `held` there
	 * if given. `live.session` is set once the session exists.
	 */
	function hookRecorder(
		live: { session?: AgentSession },
		event: "session_switch" | "session_branch",
		held?: Gate,
	): { extension: ExtensionFactory; seen: HookView[] } {
		const seen: HookView[] = [];
		const record = async (): Promise<void> => {
			const session = live.session;
			if (!session) throw new Error("Expected the session to exist before its hooks run");
			seen.push({
				manager: session.sessionManager.getSessionFile(),
				messages: marksIn(session.messages),
				registry: AgentRegistry.global().get(MAIN_AGENT_ID)?.sessionFile,
			});
			await held?.pass();
		};
		const extension: ExtensionFactory = pi => {
			if (event === "session_switch") pi.on("session_switch", record);
			else pi.on("session_branch", record);
		};
		return { extension, seen };
	}

	/** Hold the session's next manager `method` call at `held`: before it runs, or after it settled. */
	function holdManager(
		session: AgentSession,
		method: "flush" | "newSession" | "withHistory",
		when: "before" | "after",
		held: Gate,
	): void {
		const manager = session.sessionManager as unknown as Record<string, (...args: unknown[]) => Promise<unknown>>;
		const original = manager[method]!.bind(manager);
		let armed = true;
		spyOn(manager, method).mockImplementation(async (...args: unknown[]) => {
			if (!armed) return original(...args);
			armed = false;
			if (when === "before") await held.pass();
			const result = await original(...args);
			if (when === "after") await held.pass();
			return result;
		});
	}

	/** Hold the next memory reset for a new transcript at `held`, then let it run or fail with `failure`. */
	function holdMemoryReset(held: Gate, failure?: string): void {
		const reset = SessionMemory.prototype.resetContextForNewTranscript;
		let armed = true;
		spyOn(SessionMemory.prototype, "resetContextForNewTranscript").mockImplementation(
			async function (this: SessionMemory): Promise<void> {
				if (!armed) return reset.call(this);
				armed = false;
				await held.pass();
				if (failure) throw new Error(failure);
				return reset.call(this);
			},
		);
	}

	/** An ordinary /move after a transition: what it publishes, and what its journal holds. */
	async function moveAfter(tempDir: TempDir, session: AgentSession, peer: string) {
		const movedCwd = tempDir.join("moved-cwd");
		fs.mkdirSync(movedCwd, { recursive: true });
		await session.moveSession(movedCwd, tempDir.join("moved"));
		const moved = session.sessionManager.getSessionFile();
		if (!moved) throw new Error("Expected a moved journal");
		return { moved, view: await binding(peer), disk: marksIn(await Bun.file(moved).text()) };
	}

	describe("switchSession", () => {
		it("names A with A's messages while the switch waits after moving the manager to B, and B with B's once it commits", async () => {
			using tempDir = TempDir.createSync("@omp-binding-switch-");
			const live: { session?: AgentSession } = {};
			const hook = hookRecorder(live, "session_switch");
			const { a, b, session, peer } = await runA(tempDir, { extensions: [hook.extension] });
			live.session = session;
			expect(await binding(peer)).toEqual(whole(a, A_WHOLE));
			const published = publishedPaths();
			// From setSessionFile the manager names B; the switch then loads B's history. Hold it there.
			const held = gate();
			holdManager(session, "withHistory", "before", held);

			const switched = session.switchSession(b);
			await held.reached;
			expect(session.sessionManager.getSessionFile()).toBe(b);
			const during = await binding(peer);
			held.open();
			expect(await switched).toBe(true);
			expect({ during, after: await binding(peer), published, sessionSwitch: hook.seen }).toEqual({
				during: whole(a, A_WHOLE),
				after: whole(b, [B_TEXT]),
				// One publish, at the commit.
				published: [b],
				// The hook sees what it saw before: B's journal in the manager, A's messages; the registry names A.
				sessionSwitch: [{ manager: b, messages: A_WHOLE, registry: a }],
			});
		});

		it("names A with A's messages for a reader on a worker while the switch waits after moving the manager to B", async () => {
			using tempDir = TempDir.createSync("@omp-binding-switch-worker-");
			const { a, b, session, peer } = await runA(tempDir);
			const fixture = await startServiceWorker<UrlReadProbe>(
				new URL("../fixtures/url-read-worker.ts", import.meta.url),
				[identityThreadService, agentsThreadService],
			);
			try {
				const held = gate();
				holdManager(session, "withHistory", "before", held);
				const switched = session.switchSession(b);
				await held.reached;
				const during = await fixture.probe.read(`history://${MAIN_AGENT_ID}`, peer);
				held.open();
				expect(await switched).toBe(true);
				const after = await fixture.probe.read(`history://${MAIN_AGENT_ID}`, peer);
				expect({
					during: { source: during.source, marks: marksIn(during.content ?? during.error) },
					after: { source: after.source, marks: marksIn(after.content ?? after.error) },
				}).toEqual({ during: { source: a, marks: A_WHOLE }, after: { source: b, marks: [B_TEXT] } });
			} finally {
				await fixture.stop();
			}
		});

		it("keeps A whole through a switch cancelled by a rejected cwd change, while it waits and after", async () => {
			using tempDir = TempDir.createSync("@omp-binding-switch-cancel-");
			const { a, b, session, peer } = await runA(tempDir, { bCwd: tempDir.join("b-cwd") });
			const held = gate();
			const switched = session.switchSession(b, {
				// Asked after the manager moved to B: the host refuses B's directory.
				onCwdChange: async () => {
					await held.pass();
					return false;
				},
			});
			await held.reached;
			expect(session.sessionManager.getSessionFile()).toBe(b);
			const during = await binding(peer);
			held.open();
			expect(await switched).toBe(false);
			expect({ during, after: await binding(peer) }).toEqual({
				during: whole(a, A_WHOLE),
				after: whole(a, A_WHOLE),
			});
		});

		it("keeps A whole while the agent already holds B's messages and the reconciler runs, and publishes B at the commit", async () => {
			using tempDir = TempDir.createSync("@omp-binding-switch-staged-");
			const { a, b, session, peer } = await runA(tempDir);
			const held = gate();
			let armed = true;
			let inAgent: string[] = [];
			session.setSessionSwitchReconciler(async () => {
				if (!armed) return;
				armed = false;
				inAgent = marksIn(session.state.messages);
				await held.pass();
			});
			const switched = session.switchSession(b);
			await held.reached;
			const during = await binding(peer);
			held.open();
			expect(await switched).toBe(true);
			expect({ inAgent, during, after: await binding(peer) }).toEqual({
				inAgent: [B_TEXT],
				during: whole(a, A_WHOLE),
				after: whole(b, [B_TEXT]),
			});
		});

		it("keeps A whole through every step of a switch that fails after B's messages are in the agent: at the failure, in the rollback and after", async () => {
			using tempDir = TempDir.createSync("@omp-binding-switch-fail-");
			const { a, b, session, peer } = await runA(tempDir, { bCwd: tempDir.join("b-cwd") });
			const published = publishedPaths();
			const beforeInstall = gate();
			const atFailure = gate();
			const inRollback = gate();
			// After B's messages are in the agent, the switch resets memory for the new transcript: it fails there.
			holdMemoryReset(atFailure, "injected failure after B's messages were installed");
			let rollingBack = false;

			const switched = session.switchSession(b, {
				// Asked first after the manager moved to B, then by the rollback once A's messages are back.
				onCwdChange: async () => {
					const held = rollingBack ? inRollback : beforeInstall;
					rollingBack = true;
					await held.pass();
					return true;
				},
			});
			await beforeInstall.reached;
			const atBeforeInstall = await binding(peer);
			beforeInstall.open();
			await atFailure.reached;
			const inAgent = marksIn(session.state.messages);
			const atAtFailure = await binding(peer);
			atFailure.open();
			await inRollback.reached;
			const atRollback = await binding(peer);
			inRollback.open();
			expect({
				outcome: await outcomeOf(switched),
				inAgent,
				beforeInstall: atBeforeInstall,
				atFailure: atAtFailure,
				inRollback: atRollback,
				after: await binding(peer),
				published,
			}).toEqual({
				outcome: "failed: injected failure after B's messages were installed",
				inAgent: [B_TEXT],
				beforeInstall: whole(a, A_WHOLE),
				atFailure: whole(a, A_WHOLE),
				inRollback: whole(a, A_WHOLE),
				after: whole(a, A_WHOLE),
				// B was never published.
				published: [],
			});
		});

		it("never publishes B for a switch that fails at its last step, the advisor spend hand-over", async () => {
			using tempDir = TempDir.createSync("@omp-binding-switch-last-");
			const { a, b, session, peer } = await runA(tempDir);
			const published = publishedPaths();
			const held = gate();
			spyOn(SessionAdvisors.prototype, "restoreCost").mockImplementationOnce(() => {
				throw new Error("injected failure at the hand-over");
			});
			session.setSessionSwitchReconciler(async () => {
				// The rollback's reconcile: A is back by now.
				if (session.sessionManager.getSessionFile() === a) await held.pass();
			});
			const switched = session.switchSession(b);
			await held.reached;
			const inRollback = await binding(peer);
			held.open();
			expect({
				outcome: await outcomeOf(switched),
				inRollback,
				after: await binding(peer),
				published,
			}).toEqual({
				outcome: "failed: injected failure at the hand-over",
				inRollback: whole(a, A_WHOLE),
				after: whole(a, A_WHOLE),
				published: [],
			});
		});

		it("publishes a /move after a switch at once, with the switched conversation", async () => {
			using tempDir = TempDir.createSync("@omp-binding-switch-move-");
			const { b, session, peer } = await runA(tempDir);
			expect(await session.switchSession(b)).toBe(true);
			const { moved, view, disk } = await moveAfter(tempDir, session, peer);
			expect(moved).not.toBe(b);
			expect({ view, disk }).toEqual({ view: whole(moved, [B_TEXT]), disk: [B_TEXT] });
		});

		it("publishes the sibling the switch moved B's conversation to, with B's messages, once it commits", async () => {
			using tempDir = TempDir.createSync("@omp-binding-switch-sibling-");
			const { a, b, session, peer } = await runA(tempDir);
			const held = gate();
			let managerDuring: string | undefined;
			let bDuring: string | undefined;
			let during: BindingView | undefined;
			let armed = true;
			// The reconciler runs before the commit, when the switch has written nothing to B's journal: the model record
			// it decided is written at the commit.
			session.setSessionSwitchReconciler(async () => {
				if (!armed) return;
				armed = false;
				// Nothing of the switch reaches storage here, so the manager stays on B.
				await session.sessionManager.flush();
				managerDuring = session.sessionManager.getSessionFile();
				bDuring = fs.readFileSync(b, "utf8");
				during = await binding(peer);
				await held.pass();
			});
			// Another writer holds B's journal: the switch goes on with B's conversation in a sibling journal.
			const writer = await SessionManager.open(b, path.dirname(b), new FileSessionStorage(), {
				suppressBreadcrumb: true,
				throwIfMissing: true,
			});
			openManagers.push(writer);
			writer.appendMessage({ role: "user", content: "another writer", timestamp: Date.now() });
			await writer.flush();
			const bBefore = fs.readFileSync(b, "utf8");
			const other = modelRegistry.find("anthropic", "claude-sonnet-4-5");
			if (!other || other.id === session.model?.id) throw new Error("Expected another anthropic model");
			// The explicit model is recorded in B's conversation at the commit: that write finds B held by the other
			// writer, and moves the conversation to a sibling.
			const switched = session.switchSession(b, { model: other });
			await held.reached;
			held.open();
			expect(await switched).toBe(true);
			await session.sessionManager.flush();
			const sibling = session.sessionManager.getSessionFile();
			expect({
				during,
				siblingIsNew: sibling !== a && sibling !== b,
				// Before the commit the manager held B, and B's journal had no write of the switch.
				onBInHold: managerDuring === b,
				bUnwrittenInHold: bDuring === bBefore,
				after: await binding(peer),
			}).toEqual({
				during: whole(a, A_WHOLE),
				siblingIsNew: true,
				onBInHold: true,
				bUnwrittenInHold: true,
				after: whole(sibling, [B_TEXT]),
			});
		});

		it("publishes nothing of B for a switch held when its session is disposed, and the registry lets the agent go", async () => {
			using tempDir = TempDir.createSync("@omp-binding-switch-dispose-");
			const { b, session } = await runA(tempDir);
			const published = publishedPaths();
			const held = gate();
			holdManager(session, "withHistory", "before", held);
			const switched = outcomeOf(session.switchSession(b));
			await held.reached;
			const disposing = session.dispose();
			held.open();
			await disposing;
			await switched;
			expect({
				published: published.filter(file => file === b),
				live: AgentRegistry.global().get(MAIN_AGENT_ID)?.session ?? null,
			}).toEqual({ published: [], live: null });
		});
	});

	describe("newSession", () => {
		it("names A with A's messages while the new session flushes and opens its journal, and the new journal with none once it commits", async () => {
			using tempDir = TempDir.createSync("@omp-binding-new-");
			const { a, session, peer } = await runA(tempDir);
			const inFlush = gate();
			const afterOpen = gate();
			holdManager(session, "flush", "before", inFlush);
			holdManager(session, "newSession", "after", afterOpen);

			const created = session.newSession();
			await inFlush.reached;
			const duringFlush = await binding(peer);
			inFlush.open();
			await afterOpen.reached;
			const opened = session.sessionManager.getSessionFile();
			expect(opened).not.toBe(a);
			const afterManagerMoved = await binding(peer);
			afterOpen.open();
			expect(await created).toBe(true);
			expect({ duringFlush, afterManagerMoved, after: await binding(peer) }).toEqual({
				duringFlush: whole(a, A_WHOLE),
				afterManagerMoved: whole(a, A_WHOLE),
				after: whole(opened, []),
			});
		});

		it("keeps A whole through a new session whose journal fails to open, while it flushes and after", async () => {
			using tempDir = TempDir.createSync("@omp-binding-new-fail-");
			const { a, session, sessionManager, peer } = await runA(tempDir);
			const inFlush = gate();
			holdManager(session, "flush", "before", inFlush);
			spyOn(sessionManager, "newSession").mockImplementation(async () => {
				throw new Error("injected failure opening the new journal");
			});

			const created = session.newSession();
			await inFlush.reached;
			const duringFlush = await binding(peer);
			inFlush.open();
			expect({ outcome: await outcomeOf(created), duringFlush, after: await binding(peer) }).toEqual({
				outcome: "failed: injected failure opening the new journal",
				duringFlush: whole(a, A_WHOLE),
				after: whole(a, A_WHOLE),
			});
		});

		// The failure comes after the commit: the /new resolves on the new journal and reports it. A rejection here, which
		// this row expected before, told the caller the session stayed on A while it ran the new journal.
		it("keeps the new journal with its empty conversation published when a step after the open fails, and resolves: /new commits at the open", async () => {
			using tempDir = TempDir.createSync("@omp-binding-new-late-");
			const { a, session, peer } = await runA(tempDir);
			const held = gate();
			holdMemoryReset(held, "injected failure after the new journal opened");
			const created = session.newSession();
			await held.reached;
			const opened = session.sessionManager.getSessionFile();
			const atFailure = await binding(peer);
			held.open();
			expect({
				outcome: await outcomeOf(created),
				opened: opened !== a,
				atFailure,
				after: await binding(peer),
				manager: session.sessionManager.getSessionFile(),
			}).toEqual({
				outcome: "ran: true",
				opened: true,
				atFailure: whole(opened, []),
				after: whole(opened, []),
				manager: opened,
			});
		});

		it("publishes the new journal of a /delete whose old journal is gone from disk", async () => {
			using tempDir = TempDir.createSync("@omp-binding-delete-missing-");
			const { a, session, peer } = await runA(tempDir);
			fs.rmSync(a);
			expect(await outcomeOf(session.newSession({ drop: true }))).toBe("ran: true");
			const created = session.sessionManager.getSessionFile();
			expect(created).not.toBe(a);
			expect(await binding(peer)).toEqual(whole(created, []));
		});

		it("publishes the new session of a /delete in a session that has no journal", async () => {
			using tempDir = TempDir.createSync("@omp-binding-delete-fileless-");
			const sessionManager = SessionManager.inMemory(tempDir.path());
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
			openSessions.push(session);
			const before = session.sessionManager.getSessionId();
			expect(await outcomeOf(session.newSession({ drop: true }))).toBe("ran: true");
			const ref = AgentRegistry.global().get(MAIN_AGENT_ID);
			expect({
				newId: session.sessionManager.getSessionId() !== before,
				path: ref?.sessionFile ?? null,
				messages: ref?.session?.messages.length,
			}).toEqual({ newId: true, path: null, messages: 0 });
		});
	});

	describe("branch and fork at an entry (#branchIntoNewSession)", () => {
		it.each([
			// A branch at a user turn copies the path before it; a fork at an entry copies the path through it.
			["branch at A's later turn", (session: AgentSession) => session.branch(entryOf(session, A_LATER))],
			["fork at A's first turn", (session: AgentSession) => session.fork(entryOf(session, A_ROOT))],
		])(
			"%s names A with A's messages while session_branch runs on the copy, and the copy with its own once it commits",
			async (_shape, copy) => {
				using tempDir = TempDir.createSync("@omp-binding-branch-");
				const live: { session?: AgentSession } = {};
				const held = gate();
				const hook = hookRecorder(live, "session_branch", held);
				const { a, session, peer } = await runA(tempDir, { extensions: [hook.extension] });
				live.session = session;

				const copying = copy(session);
				await held.reached;
				const copyFile = session.sessionManager.getSessionFile();
				expect(copyFile).not.toBe(a);
				const during = await binding(peer);
				held.open();
				await copying;
				expect({ during, after: await binding(peer), sessionBranch: hook.seen }).toEqual({
					during: whole(a, A_WHOLE),
					after: whole(copyFile, [A_ROOT]),
					// session_branch reads the copy's journal in the manager and A's messages, as before; the
					// registry names A until the install.
					sessionBranch: [{ manager: copyFile, messages: A_WHOLE, registry: a }],
				});
			},
		);

		it("carries A's messages over to the copy for a branch an extension asks to keep its conversation", async () => {
			using tempDir = TempDir.createSync("@omp-binding-branch-skip-");
			const live: { session?: AgentSession } = {};
			const held = gate();
			const hook = hookRecorder(live, "session_branch", held);
			const skip: ExtensionFactory = pi => {
				pi.on("session_before_branch", async () => ({ skipConversationRestore: true }));
			};
			const { a, session, peer } = await runA(tempDir, { extensions: [skip, hook.extension] });
			live.session = session;
			const branching = session.branch(entryOf(session, A_LATER));
			await held.reached;
			const copyFile = session.sessionManager.getSessionFile();
			const during = await binding(peer);
			held.open();
			expect((await branching).cancelled).toBe(false);
			expect({ copied: copyFile !== a, during, after: await binding(peer) }).toEqual({
				copied: true,
				during: whole(a, A_WHOLE),
				// The agent keeps A's messages: they carry over to the copy's journal, and a read of the live agent
				// renders them under it.
				after: whole(copyFile, A_WHOLE),
			});
		});

		it("keeps A whole through a branch that fails after the manager moved to the copy, while it waits and after", async () => {
			using tempDir = TempDir.createSync("@omp-binding-branch-fail-");
			const { a, session, peer } = await runA(tempDir);
			const held = gate();
			holdMemoryReset(held, "injected failure resetting memory for the copy");

			const branching = session.branch(entryOf(session, A_LATER));
			await held.reached;
			expect(session.sessionManager.getSessionFile()).not.toBe(a);
			const during = await binding(peer);
			held.open();
			expect({ outcome: await outcomeOf(branching), during, after: await binding(peer) }).toEqual({
				outcome: "failed: injected failure resetting memory for the copy",
				during: whole(a, A_WHOLE),
				after: whole(a, A_WHOLE),
			});
		});
	});

	describe("branchFromBtw", () => {
		it("names A with A's messages while session_branch runs on the /btw copy, and the copy with its own once it commits", async () => {
			using tempDir = TempDir.createSync("@omp-binding-btw-");
			const live: { session?: AgentSession } = {};
			const held = gate();
			const hook = hookRecorder(live, "session_branch", held);
			const { a, session, peer } = await runA(tempDir, { extensions: [hook.extension] });
			live.session = session;

			const promoting = promoteBtw(session);
			await held.reached;
			const copyFile = session.sessionManager.getSessionFile();
			expect(copyFile).not.toBe(a);
			const during = await binding(peer);
			held.open();
			expect((await promoting).cancelled).toBe(false);
			expect({ during, after: await binding(peer), sessionBranch: hook.seen }).toEqual({
				during: whole(a, A_WHOLE),
				after: whole(copyFile, [A_ROOT, A_LATER, BTW_QUESTION, BTW_ANSWER]),
				sessionBranch: [{ manager: copyFile, messages: A_WHOLE, registry: a }],
			});
		});

		it("keeps A whole through a /btw branch that fails after the manager moved to the copy, while it waits and after", async () => {
			using tempDir = TempDir.createSync("@omp-binding-btw-fail-");
			const { a, session, peer } = await runA(tempDir);
			const held = gate();
			holdMemoryReset(held, "injected failure resetting memory for the /btw copy");

			const promoting = promoteBtw(session);
			await held.reached;
			expect(session.sessionManager.getSessionFile()).not.toBe(a);
			const during = await binding(peer);
			held.open();
			expect({ outcome: await outcomeOf(promoting), during, after: await binding(peer) }).toEqual({
				outcome: "failed: injected failure resetting memory for the /btw copy",
				during: whole(a, A_WHOLE),
				after: whole(a, A_WHOLE),
			});
		});
	});

	describe("a transition that fails after the manager moved leaves the old conversation whole in the manager too", () => {
		it.each([
			["branch at A's later turn", (session: AgentSession) => session.branch(entryOf(session, A_LATER))],
			["fork at A's first turn", (session: AgentSession) => session.fork(entryOf(session, A_ROOT))],
			["/btw promotion", (session: AgentSession) => promoteBtw(session)],
		])("%s that fails in the memory reset, then a /move", async (_shape, transition) => {
			using tempDir = TempDir.createSync("@omp-binding-fail-restore-");
			const { a, session, peer } = await runA(tempDir);
			const passing = gate();
			passing.open();
			holdMemoryReset(passing, "injected failure after the manager moved");
			const outcome = await outcomeOf(transition(session));
			const managerAfterFailure = session.sessionManager.getSessionFile();
			const { moved, view, disk } = await moveAfter(tempDir, session, peer);
			expect({ outcome, managerAfterFailure, view, disk }).toEqual({
				outcome: "failed: injected failure after the manager moved",
				managerAfterFailure: a,
				view: whole(moved, A_WHOLE),
				disk: A_WHOLE,
			});
		});

		it("/new whose new journal fails to write after the manager reset, then a /move", async () => {
			using tempDir = TempDir.createSync("@omp-binding-new-fail-restore-");
			const { a, session, peer } = await runA(tempDir);
			const ensureOnDisk = session.sessionManager.ensureOnDisk.bind(session.sessionManager);
			let failed = false;
			spyOn(session.sessionManager, "ensureOnDisk").mockImplementation(async () => {
				// Only the new journal's first write, after the manager reset to it.
				if (!failed && session.sessionManager.getSessionFile() !== a) {
					failed = true;
					throw new Error("injected failure writing the new journal");
				}
				return ensureOnDisk();
			});
			const outcome = await outcomeOf(session.newSession());
			const managerAfterFailure = session.sessionManager.getSessionFile();
			const { moved, view, disk } = await moveAfter(tempDir, session, peer);
			expect({ outcome, managerAfterFailure, view, disk }).toEqual({
				outcome: "failed: injected failure writing the new journal",
				managerAfterFailure: a,
				view: whole(moved, A_WHOLE),
				disk: A_WHOLE,
			});
		});

		it.each(["replaced by another journal", "appended to"] as const)(
			"a branch fails while A's journal is %s on disk: the manager keeps the conversation the session holds, through a /move and a read",
			async change => {
				using tempDir = TempDir.createSync("@omp-binding-fail-changed-journal-");
				const { a, session, peer } = await runA(tempDir);
				const other = await writeJournal(tempDir.join("other"), tempDir.path(), [C_TEXT]);
				const held = gate();
				holdMemoryReset(held, "injected failure after the manager moved");
				const branching = session.branch(entryOf(session, A_LATER));
				await held.reached;
				if (change === "replaced by another journal") {
					await Bun.write(a, await Bun.file(other).text());
				} else {
					const lines = (await Bun.file(a).text()).trimEnd().split("\n");
					const last = JSON.parse(lines.at(-1) ?? "{}") as { id?: string };
					const entry = {
						type: "message",
						id: "c0ffee01",
						parentId: last.id ?? null,
						timestamp: new Date().toISOString(),
						message: { role: "user", content: C_TEXT, timestamp: Date.now() },
					};
					await fs.promises.appendFile(a, `${JSON.stringify(entry)}\n`);
				}
				held.open();
				const outcome = await outcomeOf(branching);
				const afterFailure = {
					manager: session.sessionManager.getSessionFile(),
					managerEntries: marksIn(session.sessionManager.getEntries()),
					view: await binding(peer),
				};
				// An ordinary /move. Another session's journal at A's path is not this session's to move; an append by
				// another process to this session's journal is the manager's to handle on the move, as it is with no
				// transition at all. Either way the published path and the live messages stay one conversation's.
				const movedCwd = tempDir.join("moved-cwd");
				fs.mkdirSync(movedCwd, { recursive: true });
				const moveOutcome = await session.moveSession(movedCwd, tempDir.join("moved")).then(
					() => "moved",
					(error: unknown) => (error instanceof Error ? error.name : String(error)),
				);
				const afterMove = session.sessionManager.getSessionFile();
				expect({ outcome, afterFailure, moveOutcome, afterMove: await binding(peer) }).toEqual({
					outcome: "failed: injected failure after the manager moved",
					afterFailure: { manager: a, managerEntries: A_WHOLE, view: whole(a, A_WHOLE) },
					moveOutcome: change === "replaced by another journal" ? "SessionMoveRefusedError" : "moved",
					afterMove: whole(change === "replaced by another journal" ? a : afterMove, A_WHOLE),
				});
			},
		);
	});

	describe("session.messages at each transition hook shows what it showed before this change", () => {
		it.each([
			["a switch", "session_switch", A_WHOLE, async (session: AgentSession, b: string) => session.switchSession(b)],
			["/new", "session_switch", [], async (session: AgentSession) => session.newSession()],
			[
				"a branch",
				"session_branch",
				A_WHOLE,
				async (session: AgentSession) => session.branch(entryOf(session, A_LATER)),
			],
			[
				"an entry fork",
				"session_branch",
				A_WHOLE,
				async (session: AgentSession) => session.fork(entryOf(session, A_ROOT)),
			],
			["a /btw promotion", "session_branch", A_WHOLE, async (session: AgentSession) => promoteBtw(session)],
		] as const)("%s: its %s hook", async (_kind, event, expected, transition) => {
			using tempDir = TempDir.createSync("@omp-binding-hook-view-");
			const live: { session?: AgentSession } = {};
			const hook = hookRecorder(live, event);
			const { b, session } = await runA(tempDir, { extensions: [hook.extension] });
			live.session = session;
			expect(await outcomeOf(transition(session, b))).not.toStartWith("failed");
			expect(hook.seen.map(view => view.messages)).toEqual([[...expected]]);
		});
	});

	describe("a failed transition puts back what its hooks and steps changed, and nothing else", () => {
		it.each([
			["with", true],
			["without", false],
		] as const)(
			"a switch that fails after its session_switch hook, %s a note the hook sent: A whole in the manager, the agent and its readers",
			async (_with, send) => {
				using tempDir = TempDir.createSync("@omp-binding-hook-note-");
				const live: { session?: AgentSession } = {};
				let noteInAgent = false;
				const note: ExtensionFactory = pi => {
					pi.on("session_switch", async () => {
						const session = live.session;
						if (!session || !send) return;
						// As pi-envoy sends its notices: a steer with no turn, pushed into the agent's list.
						await session.sendCustomMessage(
							{ customType: "binding-note", content: C_TEXT, display: true },
							{ deliverAs: "steer", triggerTurn: false },
						);
						noteInAgent = marksIn(session.state.messages).includes(C_TEXT);
					});
				};
				const { a, b, session, peer } = await runA(tempDir, { extensions: [note] });
				live.session = session;
				const passing = gate();
				passing.open();
				holdMemoryReset(passing, "injected failure after the hook");
				expect({
					outcome: await outcomeOf(session.switchSession(b)),
					noteInAgent,
					manager: session.sessionManager.getSessionFile(),
					managerMessages: marksIn(session.sessionManager.buildSessionContext().messages),
					agent: marksIn(session.state.messages),
					view: await binding(peer),
				}).toEqual({
					outcome: "failed: injected failure after the hook",
					noteInAgent: send,
					manager: a,
					managerMessages: A_WHOLE,
					agent: A_WHOLE,
					view: whole(a, A_WHOLE),
				});
			},
		);

		/** What a branch's copy would change beside the conversation: each read the same way before and after. */
		function copyEffects(session: AgentSession, observed: { sessionChanges: number; bashSettled: boolean[] }) {
			return {
				advisorCost: session.getAdvisorCost(),
				todos: session.getTodoPhases().map(phase => phase.name),
				checkpoint: session.getCheckpointState()?.startedAt,
				sessionId: session.sessionManager.getSessionId(),
				sessionChanges: observed.sessionChanges,
				// Bash settles a transition as successful only at its commit; that releases A's persistent shells.
				bashSettled: [...observed.bashSettled],
			};
		}

		/** A's journal with a to-do list and an open checkpoint after its later turn, which a copy at that turn lacks. */
		function withTodosAndCheckpoint(manager: SessionManager): void {
			manager.appendCustomEntry("user_todo_edit", {
				phases: [{ name: "MARK_TODO_PHASE", tasks: [{ content: "task", status: "pending" }] }],
			});
			manager.appendMessage({
				role: "toolResult",
				toolCallId: "call_binding_checkpoint",
				toolName: "checkpoint",
				content: [{ type: "text", text: "Checkpoint started" }],
				isError: false,
				details: { startedAt: "2026-01-01T00:00:00.000Z" },
				timestamp: Date.now(),
			});
		}

		it.each([
			["branch at A's later turn", (session: AgentSession) => session.branch(entryOf(session, A_LATER))],
			["fork at A's first turn", (session: AgentSession) => session.fork(entryOf(session, A_ROOT))],
			["/btw promotion", (session: AgentSession) => promoteBtw(session)],
		])(
			"a %s that fails in the memory reset leaves the advisor total, Bash's shells, the session id's observers, todos and checkpoint as before, and one that commits changes them",
			async (_shape, transition) => {
				using tempDir = TempDir.createSync("@omp-binding-copy-effects-");
				const { session } = await runA(tempDir, { prepareA: withTodosAndCheckpoint });
				session.restoreInitialAdvisorCosts(new Map([["", 0.5]]));
				const observed = { sessionChanges: 0, bashSettled: [] as boolean[] };
				session.registerSessionChangeCallback(() => {
					observed.sessionChanges++;
				});
				const finish = BashRunner.prototype.finishSessionTransition;
				spyOn(BashRunner.prototype, "finishSessionTransition").mockImplementation(function (
					this: BashRunner,
					...args: Parameters<BashRunner["finishSessionTransition"]>
				) {
					observed.bashSettled.push(args[1]);
					return finish.apply(this, args);
				});
				const before = copyEffects(session, observed);
				const passing = gate();
				passing.open();
				holdMemoryReset(passing, "injected failure after the manager moved");
				const outcome = await outcomeOf(transition(session));
				const afterFailure = copyEffects(session, observed);
				observed.bashSettled.length = 0;
				const committed = await outcomeOf(transition(session));
				const afterCommit = copyEffects(session, observed);
				expect({ before, outcome, afterFailure }).toEqual({
					before: {
						advisorCost: 0.5,
						todos: ["MARK_TODO_PHASE"],
						checkpoint: "2026-01-01T00:00:00.000Z",
						sessionId: before.sessionId,
						sessionChanges: 0,
						bashSettled: [],
					},
					outcome: "failed: injected failure after the manager moved",
					afterFailure: { ...before, bashSettled: [false] },
				});
				// The control: the same transition, committed, changes each of them.
				expect({
					committed: committed.startsWith("ran"),
					advisorCost: afterCommit.advisorCost,
					newId: afterCommit.sessionId !== before.sessionId,
					sessionChanges: afterCommit.sessionChanges,
					bashSettled: afterCommit.bashSettled,
				}).toEqual({ committed: true, advisorCost: 0, newId: true, sessionChanges: 1, bashSettled: [true] });
			},
		);

		it.each([
			["branch at A's later turn", (session: AgentSession) => session.branch(entryOf(session, A_LATER))],
			["fork at A's first turn", (session: AgentSession) => session.fork(entryOf(session, A_ROOT))],
			["/btw promotion", (session: AgentSession) => promoteBtw(session)],
		])(
			"a %s that fails before its commit keeps A's running job, forced tool choice and permission cache, and one that commits retires them",
			async (_shape, transition) => {
				using tempDir = TempDir.createSync("@omp-binding-copy-jobs-");
				const { a, session } = await runA(tempDir);
				const jobs = session.asyncJobManager;
				if (!jobs) throw new Error("Expected the session's job manager");
				const started = Promise.withResolvers<AbortSignal>();
				const release = Promise.withResolvers<void>();
				const permissionClears = spyOn(SessionTools.prototype, "clearAcpPermissionDecisions");
				try {
					const id = jobs.register(
						"eval",
						"binding rollback job",
						async ({ signal }) => {
							started.resolve(signal);
							await release.promise;
							return "finished";
						},
						{ ownerId: session.getAgentId() },
					);
					const signal = await started.promise;
					session.setForcedToolChoice("read");
					const state = () => ({
						aborted: signal.aborted,
						job: jobs.getJob(id)?.status,
						forced: session.toolChoiceQueue.inspect().includes("user-force"),
						permissionClears: permissionClears.mock.calls.length,
					});
					const before = state();
					const passing = gate();
					passing.open();
					holdMemoryReset(passing, "injected failure before the commit");
					const failure = await outcomeOf(transition(session));
					const afterFailure = { ...state(), path: session.sessionFile };
					const committed = await outcomeOf(transition(session));
					expect({
						before,
						failure,
						afterFailure,
						committed: committed.startsWith("ran"),
						afterCommit: state(),
					}).toEqual({
						before: { aborted: false, job: "running", forced: true, permissionClears: 0 },
						failure: "failed: injected failure before the commit",
						afterFailure: { aborted: false, job: "running", forced: true, permissionClears: 0, path: a },
						committed: true,
						afterCommit: { aborted: true, job: "cancelled", forced: false, permissionClears: 1 },
					});
				} finally {
					release.resolve();
				}
			},
		);

		it("a /btw promotion that fails in its memory reset after /fresh keeps the session's provider session id", async () => {
			using tempDir = TempDir.createSync("@omp-binding-btw-fresh-");
			const { a, session } = await runA(tempDir);
			const fresh = session.freshSession();
			const before = session.sessionId;
			const passing = gate();
			passing.open();
			holdMemoryReset(passing, "injected failure in the /btw memory reset");
			expect({
				freshGiven: fresh !== undefined,
				freshDiffersFromJournalId: before !== session.sessionManager.getSessionId(),
				outcome: await outcomeOf(promoteBtw(session)),
				file: session.sessionManager.getSessionFile(),
				sessionIdKept: session.sessionId === before,
			}).toEqual({
				freshGiven: true,
				freshDiffersFromJournalId: true,
				outcome: "failed: injected failure in the /btw memory reset",
				file: a,
				sessionIdKept: true,
			});
		});

		it("a reload whose journal and messages are unchanged publishes no new conversation and keeps the same message objects", async () => {
			using tempDir = TempDir.createSync("@omp-binding-reload-");
			const { a, session, peer } = await runA(tempDir);
			const seq = session.sessionBindingSeq;
			const objects = [...session.messages];
			await session.reload();
			expect({
				seq: session.sessionBindingSeq,
				sameObjects:
					session.messages.length === objects.length &&
					session.messages.every((message, index) => message === objects[index]),
				view: await binding(peer),
			}).toEqual({ seq, sameObjects: true, view: whole(a, A_WHOLE) });
		});

		/** Fail Bash's settle of the next transition that commits, the first step after the switch's commit. */
		function failBashSettleAtCommit(): void {
			const finish = BashRunner.prototype.finishSessionTransition;
			spyOn(BashRunner.prototype, "finishSessionTransition").mockImplementation(function (
				this: BashRunner,
				...args: Parameters<BashRunner["finishSessionTransition"]>
			) {
				if (args[1]) throw new Error("injected failure after the commit");
				return finish.apply(this, args);
			});
		}

		/** The notices `session` emits from now on, as `<level>: <message>`. */
		function noticesOf(session: AgentSession): string[] {
			const notices: string[] = [];
			session.subscribe(event => {
				if (event.type === "notice") notices.push(`${event.level}: ${event.message}`);
			});
			return notices;
		}

		// The switch committed, so it resolves as committed and the failure is reported beside it: a rejection would
		// tell the caller the session stayed on A, and the callers act on that (no re-render, no registry reset).
		it("a switch whose step after its commit fails stays on B, resolves as committed and reports the failure: the publish is its last step that rolls back", async () => {
			using tempDir = TempDir.createSync("@omp-binding-after-commit-");
			const { b, session, peer } = await runA(tempDir);
			failBashSettleAtCommit();
			const notices = noticesOf(session);
			let sessionChanges = 0;
			session.registerSessionChangeCallback(() => {
				sessionChanges++;
			});
			expect({
				outcome: await outcomeOf(session.switchSession(b)),
				manager: session.sessionManager.getSessionFile(),
				view: await binding(peer),
				// The steps after the one that failed still ran: the session id's observers heard of B.
				sessionChanges,
				notices,
			}).toEqual({
				outcome: "ran: true",
				manager: b,
				view: whole(b, [B_TEXT]),
				sessionChanges: 1,
				notices: [
					`error: Switched to session ${session.sessionManager.getSessionId()}, but finishing the switch failed: injected failure after the commit`,
				],
			});
		});

		// One party shows the failure: the caller that passed a FailuresAfterCommit gets it there, and no notice repeats it.
		it("a switch given a FailuresAfterCommit records the failure after its commit there and emits no notice", async () => {
			using tempDir = TempDir.createSync("@omp-binding-after-commit-owner-");
			const { b, session, peer } = await runA(tempDir);
			failBashSettleAtCommit();
			const notices = noticesOf(session);
			const failures = new FailuresAfterCommit();
			const outcome = await outcomeOf(session.switchSession(b, { failuresAfterCommit: failures }));
			expect({
				outcome,
				manager: session.sessionManager.getSessionFile(),
				view: await binding(peer),
				recorded: failures.messages,
				notices,
			}).toEqual({
				outcome: "ran: true",
				manager: b,
				view: whole(b, [B_TEXT]),
				recorded: [
					`Switched to session ${session.sessionManager.getSessionId()}, but finishing the switch failed: injected failure after the commit`,
				],
				notices: [],
			});
		});

		// Every transition commits at one step and keeps the session where it took it: a step after that which fails is
		// reported beside the commit, and the transition resolves. The injection is a step past each one's commit.
		const injected = () => {
			throw new Error("injected failure after the commit");
		};
		const failAfterCommit =
			(method: "advisor clearCost" | "advisor resetSessionState" | "memory reset") => (): void => {
				if (method === "advisor clearCost")
					spyOn(SessionAdvisors.prototype, "clearCost").mockImplementationOnce(injected);
				else if (method === "advisor resetSessionState")
					spyOn(SessionAdvisors.prototype, "resetSessionState").mockImplementationOnce(injected);
				else spyOn(SessionMemory.prototype, "resetContextForNewTranscript").mockImplementationOnce(injected);
			};
		it.each([
			{
				transition: "/new",
				inject: failAfterCommit("advisor clearCost"),
				run: (session: AgentSession) => session.newSession(),
				moved: (session: AgentSession) => `Started new session ${session.sessionManager.getSessionId()}`,
				what: "new session",
			},
			{
				transition: "branch",
				inject: failAfterCommit("advisor clearCost"),
				run: (session: AgentSession) => session.branch(entryOf(session, A_LATER)),
				moved: (session: AgentSession) => `Branched into session ${session.sessionManager.getSessionId()}`,
				what: "branch",
			},
			{
				transition: "fork at an entry",
				inject: failAfterCommit("advisor clearCost"),
				run: (session: AgentSession) => session.fork(entryOf(session, A_ROOT)),
				moved: (session: AgentSession) => `Forked into session ${session.sessionManager.getSessionId()}`,
				what: "fork",
			},
			{
				transition: "whole-session fork",
				inject: failAfterCommit("memory reset"),
				run: (session: AgentSession) => session.fork(),
				moved: (session: AgentSession) => `Forked into session ${session.sessionManager.getSessionId()}`,
				what: "fork",
			},
			{
				transition: "/btw promotion",
				inject: failAfterCommit("advisor clearCost"),
				run: (session: AgentSession) => promoteBtw(session),
				moved: (session: AgentSession) =>
					`Branched the /btw answer into session ${session.sessionManager.getSessionId()}`,
				what: "branch",
			},
			{
				transition: "context reset",
				inject: failAfterCommit("memory reset"),
				run: (session: AgentSession) => session.resetSessionContext(),
				moved: () => "Cleared the context",
				what: "reset",
			},
			{
				transition: "tree navigation",
				inject: failAfterCommit("advisor resetSessionState"),
				run: (session: AgentSession) => session.navigateTree(entryOf(session, A_LATER)),
				moved: () => "Moved to another point of the session tree",
				what: "navigation",
			},
		])(
			"a $transition whose step after its commit fails stays committed, resolves and reports the failure",
			async ({ inject, run, moved, what }) => {
				using tempDir = TempDir.createSync("@omp-binding-after-commit-each-");
				const { a, session } = await runA(tempDir);
				const before = { file: session.sessionManager.getSessionFile(), leaf: session.sessionManager.getLeafId() };
				const notices = noticesOf(session);
				inject();
				const outcome = await outcomeOf(run(session));
				const after = { file: session.sessionManager.getSessionFile(), leaf: session.sessionManager.getLeafId() };
				expect({
					resolved: outcome.startsWith("ran: "),
					// The session is where the transition took it: another journal, or (a reset, a tree move) A with
					// another conversation or leaf.
					changed: after.file !== before.file || after.leaf !== before.leaf || session.messages.length === 0,
					onA: after.file === a,
					notices,
				}).toEqual({
					resolved: true,
					changed: true,
					onA: what === "reset" || what === "navigation",
					notices: [
						`error: ${moved(session)}, but finishing the ${what} failed: injected failure after the commit`,
					],
				});
			},
		);
	});

	describe("a session homed on a real worker", () => {
		/** A worker hosting the main agent's session, and what main's registry holds for it. */
		async function hosted() {
			const fixture = await startServiceWorker<HostedSessionProbe>(
				new URL("../fixtures/hosted-session-worker.ts", import.meta.url),
				[...THREAD_SERVICES],
			);
			const mainView = () => {
				const ref = AgentRegistry.global().get(MAIN_AGENT_ID);
				return { path: ref?.sessionFile, messages: marksIn(ref?.session?.messages) };
			};
			return { fixture, mainView };
		}

		/** Every message delta main's mirrors receive, by call or by notification, from now on. */
		function mirrorDeltas(): { kind: string; count: number; bytes: number; seq: number | undefined }[] {
			const deltas: { kind: string; count: number; bytes: number; seq: number | undefined }[] = [];
			const applyMessages = RemoteAgentSession.prototype.applyMessages;
			spyOn(RemoteAgentSession.prototype, "applyMessages").mockImplementation(function (
				this: RemoteAgentSession,
				delta: SessionMessagesDelta,
			) {
				deltas.push({
					kind: delta.kind,
					count: delta.messages.length,
					bytes: JSON.stringify(delta.messages).length,
					seq: delta.seq,
				});
				return Reflect.apply(applyMessages, this, [delta]);
			});
			return deltas;
		}

		it.each(["switch", "/new"] as const)(
			"main finds the journal and the messages of one conversation once the %s returns",
			async kind => {
				using tempDir = TempDir.createSync("@omp-binding-hosted-");
				const a = await writeJournal(tempDir.join("a"), tempDir.path(), A_WHOLE);
				const b = await writeJournal(tempDir.join("b"), tempDir.path(), [B_TEXT]);
				const { fixture, mainView } = await hosted();
				try {
					await fixture.probe.open(a, tempDir.path());
					const before = mainView();
					const target = kind === "switch" ? (await fixture.probe.switchTo(b), b) : await fixture.probe.startNew();
					expect({ before, after: mainView() }).toEqual({
						before: { path: a, messages: A_WHOLE },
						after: { path: target, messages: kind === "switch" ? [B_TEXT] : [] },
					});
				} finally {
					await fixture.probe.close();
					await fixture.stop();
				}
			},
		);

		it("sends a session's messages with its path only when it committed another conversation: none for two /moves, one replace for a switch", async () => {
			using tempDir = TempDir.createSync("@omp-binding-hosted-move-");
			const a = await writeJournal(tempDir.join("a"), tempDir.path(), A_WHOLE);
			// B is recorded in the directory the second /move goes to, so the switch to it needs no directory change.
			const secondCwd = tempDir.join("second-cwd");
			fs.mkdirSync(secondCwd, { recursive: true });
			const b = await writeJournal(tempDir.join("b"), secondCwd, [B_TEXT]);
			const { fixture, mainView } = await hosted();
			const deltas = mirrorDeltas();
			try {
				await fixture.probe.open(a, tempDir.path());
				const step = async (run: () => Promise<string | undefined>) => {
					deltas.length = 0;
					const file = await run();
					return { path: file, view: mainView(), deltas: [...deltas] };
				};
				const moves = [];
				for (const name of ["first", "second"]) {
					const cwd = tempDir.join(`${name}-cwd`);
					fs.mkdirSync(cwd, { recursive: true });
					moves.push(await step(() => fixture.probe.move(cwd, tempDir.join(`${name}-moved`))));
				}
				const switched = await step(async () => ((await fixture.probe.switchTo(b)) ? b : undefined));
				expect({
					moves: moves.map(move => ({ view: move.view, bytes: move.deltas.map(delta => delta.bytes) })),
					movedPaths: moves.map(move => move.path === move.view.path),
					switched: { view: switched.view, deltas: switched.deltas.map(({ kind, count }) => ({ kind, count })) },
				}).toEqual({
					moves: moves.map(move => ({ view: { path: move.path, messages: A_WHOLE }, bytes: [] })),
					movedPaths: [true, true],
					switched: { view: { path: b, messages: [B_TEXT] }, deltas: [{ kind: "replace", count: 1 }] },
				});
			} finally {
				await fixture.probe.close();
				await fixture.stop();
			}
		});

		it("a session the worker opens again starts its own delta order, and main drops a delta older than one it applied", async () => {
			using tempDir = TempDir.createSync("@omp-binding-hosted-restart-");
			const a = await writeJournal(tempDir.join("a"), tempDir.path(), A_WHOLE);
			const b = await writeJournal(tempDir.join("b"), tempDir.path(), [B_TEXT]);
			const { fixture, mainView } = await hosted();
			const deltas = mirrorDeltas();
			try {
				await fixture.probe.open(a, tempDir.path());
				expect(await fixture.probe.switchTo(b)).toBe(true);
				const mirror = AgentRegistry.global().get(MAIN_AGENT_ID)?.session;
				if (!(mirror instanceof RemoteAgentSession)) throw new Error("Expected main's mirror of the session");
				const applied = deltas.at(-1)?.seq;
				if (applied === undefined) throw new Error("Expected the switch's replace to carry a sequence number");
				// A delta from before the switch's replace (its number is not newer), arriving late: main keeps B whole.
				mirror.applyMessages({
					kind: "append",
					messages: [{ role: "user", content: C_TEXT, timestamp: 1 }],
					seq: applied,
				});
				const afterStale = mainView();
				await fixture.probe.close();
				deltas.length = 0;
				// The worker opens the session again: a new publisher numbers its deltas from 1, and main's new
				// mirror takes them.
				await fixture.probe.open(a, tempDir.path());
				expect(await fixture.probe.switchTo(b)).toBe(true);
				expect({
					afterStale,
					reopened: mainView(),
					reopenedSeqs: deltas.map(delta => delta.seq),
				}).toEqual({
					afterStale: { path: b, messages: [B_TEXT] },
					reopened: { path: b, messages: [B_TEXT] },
					reopenedSeqs: [1],
				});
			} finally {
				await fixture.probe.close();
				await fixture.stop();
			}
		});

		it("sends an event kept during a same-path reload to main's mirror when the reload returns, before any later message", async () => {
			using tempDir = TempDir.createSync("@omp-binding-hosted-reload-event-");
			const MARK = "MARK_KEPT_DURING_RELOAD";
			const a = await writeJournal(tempDir.join("a"), tempDir.path(), A_WHOLE);
			const { fixture } = await hosted();
			const deltas = mirrorDeltas();
			/** What main's mirror holds, read without `marksIn`: the kept event is not one of its marks. */
			const mirrored = () => {
				const ref = AgentRegistry.global().get(MAIN_AGENT_ID);
				const messages = ref?.session?.messages ?? [];
				return { path: ref?.sessionFile, count: messages.length, kept: JSON.stringify(messages).includes(MARK) };
			};
			try {
				await fixture.probe.open(a, tempDir.path());
				const before = mirrored();
				deltas.length = 0;
				// The reload finds the journal and the messages readers already hold, so it publishes no new
				// conversation: nothing about the binding tells main that the kept event joined the list.
				expect(await fixture.probe.switchWithEvent(a, MARK)).toBe(true);
				expect({
					before,
					after: mirrored(),
					deltas: deltas.map(({ kind, count }) => ({ kind, count })),
				}).toEqual({
					before: { path: a, count: A_WHOLE.length, kept: false },
					after: { path: a, count: A_WHOLE.length + 1, kept: true },
					deltas: [{ kind: "append", count: 1 }],
				});
			} finally {
				await fixture.probe.close();
				await fixture.stop();
			}
		});

		it("gives main's mirrored entry list the entry of an event kept during a same-path reload, with no later event", async () => {
			using tempDir = TempDir.createSync("@omp-binding-hosted-reload-entry-");
			const MARK = "MARK_KEPT_RELOAD_ENTRY";
			const a = await writeJournal(tempDir.join("a"), tempDir.path(), A_WHOLE);
			const { fixture } = await hosted();
			try {
				await fixture.probe.open(a, tempDir.path());
				const mirror = AgentRegistry.global().get(MAIN_AGENT_ID)?.session;
				if (!(mirror instanceof RemoteAgentSession)) throw new Error("Expected main's mirror of the session");
				// Main watches it, as a reader of the entry list does: the publisher sends entries only then.
				const unwatch = mirror.subscribe(() => {});
				try {
					/** Whether the kept event is in main's mirrored messages, its mirrored entries, and the journal. */
					const held = async () => ({
						messages: JSON.stringify(mirror.messages).includes(MARK),
						entries: JSON.stringify(mirror.sessionManager.getEntries()).includes(MARK),
						disk: (await Bun.file(a).text()).includes(MARK),
					});
					expect(await fixture.probe.switchWithEvent(a, MARK)).toBe(true);
					const atReturn = await held();
					// No further event: the entry list must already be current, not waiting for one to carry it.
					await new Promise(resolve => setTimeout(resolve, 200));
					expect({ atReturn, settled: await held() }).toEqual({
						atReturn: { messages: true, entries: true, disk: true },
						settled: { messages: true, entries: true, disk: true },
					});
				} finally {
					unwatch();
				}
			} finally {
				await fixture.probe.close();
				await fixture.stop();
			}
		});

		it("sends no message bytes for a reload whose journal and messages are unchanged, by the attach or by a notification, and only the next message after it", async () => {
			using tempDir = TempDir.createSync("@omp-binding-hosted-reload-");
			const a = await writeJournal(tempDir.join("a"), tempDir.path(), A_WHOLE);
			const { fixture, mainView } = await hosted();
			const deltas = mirrorDeltas();
			try {
				await fixture.probe.open(a, tempDir.path());
				deltas.length = 0;
				// A switch to the journal the session runs is what reload() does.
				expect(await fixture.probe.switchTo(a)).toBe(true);
				const reload = { view: mainView(), deltas: [...deltas] };
				deltas.length = 0;
				// The agent holds the messages it found in another array now: the next message goes alone.
				await fixture.probe.note(C_TEXT);
				expect({
					reload,
					note: deltas.map(({ kind, count }) => ({ kind, count })),
					view: mainView(),
				}).toEqual({
					reload: { view: { path: a, messages: A_WHOLE }, deltas: [] },
					note: [{ kind: "append", count: 1 }],
					view: { path: a, messages: [...A_WHOLE, C_TEXT] },
				});
			} finally {
				await fixture.probe.close();
				await fixture.stop();
			}
		});
	});
});
